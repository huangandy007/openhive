/**
 * 027 · 提议/行动/冲突共享支撑（T005，抽取自 actions/proposals/conflicts 的重复实现，#002-06）。
 *
 * - 单一出处：操作人回退（decidedBy → 审计 actor → userId）、时间戳、配置解析、存储选项、
 *   审计事件构造/写入/延迟收集、生效条目定位。
 * - 确认类流程用 `auditCollector` 收集条目事件，待最终提议落盘成功后再统一发出，避免回滚后残留审计。
 */

import {
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditEvent,
  type PersonalMemoryAuditOptions,
} from "./audit-adapter"
import { KIND_IDS, personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { isEntryId } from "./paths"
import { domainFailure, type DomainFailure } from "./proposal-store"
import { readEntry, resolveStorageDeps, type LogFn, type StorageDeps } from "./storage"
import { errorMessageOf, timestampOfNow } from "./transaction"
import type { Entry } from "./types"

export interface PersonalMemoryMutationOptions {
  readonly now?: () => Date
  readonly deps?: StorageDeps
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
  readonly audit?: PersonalMemoryAuditOptions
  readonly decidedBy?: string
  readonly newEntryId?: string
  readonly newConflictId?: string
}

export interface AuditCapableOptions extends PersonalMemoryMutationOptions {
  readonly auditCollector?: PersonalMemoryAuditEvent[]
}

export interface AuditEventBase {
  readonly actor: PersonalMemoryAuditOptions["actor"]
  readonly occurredAt?: number
}

export interface StoreOptions {
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
}

export function timestampOf(options: Pick<PersonalMemoryMutationOptions, "now">): string {
  return timestampOfNow(options.now)
}

export function configOf(options: Pick<PersonalMemoryMutationOptions, "config" | "env">): PersonalMemoryConfig {
  return options.config ?? personalMemoryConfig(options.env ?? process.env)
}

/**
 * 操作人单一出处：显式 decidedBy → 审计 actor.actorId → 本人 userId（确认/处理者就是本人）。
 * 返回值永不为 null，保证条目 `confirmed_by` 与提议/冲突 `decided_by` / `by` 不落 null。
 */
export function confirmedByOf(
  options: Pick<PersonalMemoryMutationOptions, "decidedBy" | "audit">,
  userId: string,
): string {
  if (options.decidedBy !== undefined && options.decidedBy.trim().length > 0) {
    return options.decidedBy
  }
  const actorId = options.audit?.actor.actorId
  if (actorId !== undefined && actorId.trim().length > 0) return actorId
  return userId
}

export function storeOptionsFrom(options: PersonalMemoryMutationOptions): StoreOptions {
  return {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
}

export function auditBaseOf(
  options: Pick<PersonalMemoryMutationOptions, "audit" | "now">,
): AuditEventBase | null {
  const audit = options.audit
  if (audit === undefined) return null
  const occurredAt =
    audit.occurredAt ??
    (options.now !== undefined ? Math.floor(options.now().getTime() / 1000) : undefined)
  return {
    actor: audit.actor,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  }
}

function logOf(options: PersonalMemoryMutationOptions): LogFn {
  return options.log ?? resolveStorageDeps(options.deps).log
}

async function writeAuditEvent(
  options: PersonalMemoryMutationOptions,
  event: PersonalMemoryAuditEvent,
): Promise<void> {
  const audit = options.audit
  if (audit === undefined) return
  const log = logOf(options)
  try {
    await recordPersonalMemoryAudit(audit.target, event, {
      ...(audit.warn !== undefined ? { warn: audit.warn } : {}),
      ...(audit.record !== undefined ? { record: audit.record } : {}),
    })
  } catch (error) {
    log(`[personal-memory] 审计事件构造或写入失败，已忽略（不阻断业务）：${errorMessageOf(error)}`)
  }
}

/** 构造并派发一条审计；若调用方带 `auditCollector` 则仅收集，不立即写入。 */
export async function emitAudit(
  options: AuditCapableOptions,
  build: (base: AuditEventBase) => PersonalMemoryAuditEvent,
): Promise<void> {
  const audit = options.audit
  const base = auditBaseOf(options)
  if (audit === undefined || base === null) return
  let event: PersonalMemoryAuditEvent
  try {
    event = build(base)
  } catch (error) {
    logOf(options)(`[personal-memory] 审计事件构造失败，已忽略（不阻断业务）：${errorMessageOf(error)}`)
    return
  }
  if (options.auditCollector !== undefined) {
    options.auditCollector.push(event)
    return
  }
  await writeAuditEvent(options, event)
}

/** 在业务全部落盘成功后，统一写出确认流程中延迟收集的条目审计事件。 */
export async function emitCollectedAudits(
  options: PersonalMemoryMutationOptions,
  events: readonly PersonalMemoryAuditEvent[],
): Promise<void> {
  for (const event of events) {
    await writeAuditEvent(options, event)
  }
}

export interface LocateActiveMessages {
  /** 编号缺失/非法时的错误码：actions 走 bad_request，conflicts 走 not_found（沿用既有语义）。 */
  readonly unknownId?: "bad_request" | "not_found"
  readonly unknownIdMessage?: string
  readonly inactiveMessage?: string
  readonly notFoundMessage?: string
}

type LocateActiveResult = { readonly ok: true; readonly entry: Entry } | DomainFailure

/** 按全部类别查找生效中的条目（活跃优先，归档/停用/已取代返回 invalid_state）。 */
export async function locateActiveEntry(
  root: string,
  userId: string,
  entryId: string | null,
  options: Pick<PersonalMemoryMutationOptions, "deps">,
  messages: LocateActiveMessages = {},
): Promise<LocateActiveResult> {
  if (entryId === null || !isEntryId(entryId)) {
    if (messages.unknownId === "not_found") {
      return domainFailure("not_found", messages.unknownIdMessage ?? "未找到这条记忆")
    }
    return domainFailure("bad_request", messages.unknownIdMessage ?? "缺少目标条目", {
      field: "target_entry_id",
    })
  }
  const readOpts = options.deps !== undefined ? { deps: options.deps } : {}
  const inactiveMessage = messages.inactiveMessage ?? "只有生效中的记忆可以执行该动作"
  for (const kind of KIND_IDS) {
    const active = await readEntry(root, userId, kind, entryId, readOpts)
    if (active.status === "read_failed") {
      return domainFailure("read_failed", active.message)
    }
    if (active.status === "ok") {
      if (active.entry.status !== "active") {
        return domainFailure("invalid_state", inactiveMessage)
      }
      return { ok: true, entry: active.entry }
    }
  }
  for (const kind of KIND_IDS) {
    const archived = await readEntry(root, userId, kind, entryId, { ...readOpts, archived: true })
    if (archived.status === "read_failed") {
      return domainFailure("read_failed", archived.message)
    }
    if (archived.status === "ok") {
      return domainFailure("invalid_state", inactiveMessage)
    }
  }
  return domainFailure("not_found", messages.notFoundMessage ?? "未找到这条记忆")
}
