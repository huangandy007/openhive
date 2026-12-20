/**
 * 027 · 个人记忆审计适配（C-AUDIT-1 / FR-022）。
 *
 * - 7 个动作闭集与 detail 字段白名单单一出处（本文件）；任何事件在构造与写入前都经
 *   `sanitizeAuditDetail` 双重净化，正文、标题与 `source.ref` 原值不可能进入 detail。
 * - 写审计复用 `@opencode-ai/auth/audit` 的 `recordAuditEvent`；调用方以
 *   `recordPersonalMemoryAudit` 统一 catch + warn，**审计失败不阻断业务**。
 * - 缺少操作人（空 actorId）或闭集外动作不写库，记 warn 后返回 false。
 */

import { Audit } from "@opencode-ai/auth/audit"
import { charLength } from "./frontmatter"

export type PersonalMemoryAuditAction =
  | "personal_memory.propose"
  | "personal_memory.confirm"
  | "personal_memory.reject"
  | "personal_memory.create"
  | "personal_memory.update"
  | "personal_memory.disable"
  | "personal_memory.delete"

/** C-AUDIT-1 7 个审计动作闭集（与 `Audit.AUDIT_ACTIONS` 成员对齐，编译期校验）。 */
export const PERSONAL_MEMORY_AUDIT_ACTIONS = [
  "personal_memory.propose",
  "personal_memory.confirm",
  "personal_memory.reject",
  "personal_memory.create",
  "personal_memory.update",
  "personal_memory.disable",
  "personal_memory.delete",
] as const satisfies readonly Audit.AuditAction[]

export type PersonalMemoryAuditTargetType =
  | "personal_memory_proposal"
  | "personal_memory_entry"
  | "personal_memory_import"

/** 各动作 detail 允许字段（C-AUDIT-1；顺序即文档顺序，不含 body/title/source.ref）。 */
export const PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST: Readonly<
  Record<PersonalMemoryAuditAction, readonly string[]>
> = {
  "personal_memory.propose": ["action", "kind", "kind_reason", "scope", "fingerprint", "session_id"],
  "personal_memory.confirm": ["action", "kind", "scope", "target_entry_id", "entry_id"],
  "personal_memory.reject": ["action", "fingerprint", "reason"],
  "personal_memory.create": ["kind", "scope", "title_len", "body_len", "source_type"],
  "personal_memory.update": ["kind", "scope", "change_type", "supersedes", "counts", "rollback_id"],
  "personal_memory.disable": ["kind", "scope", "reason"],
  "personal_memory.delete": ["kind", "scope", "mode", "tombstone"],
}

/** 导入提交 counts 的字段闭集（storage-format C-STORAGE-? / data-model §10 manifest.counts）。 */
export const IMPORT_COUNT_KEYS = [
  "entries",
  "rules",
  "memories",
  "pending",
  "archived",
  "conflicts",
  "promotions",
] as const

export interface PersonalMemoryAuditActor {
  readonly actorId: string
  readonly actorName: string
  readonly actorPoliceNo: string
}

export type AuditWarnFn = (message: string, error?: unknown) => void

export type AuditRecordFn = (
  target: Audit.AuditTarget,
  event: Audit.AuditEventInput,
) => Promise<void>

export interface PersonalMemoryAuditEvent {
  readonly actor: PersonalMemoryAuditActor
  readonly action: PersonalMemoryAuditAction
  readonly targetType: PersonalMemoryAuditTargetType
  readonly targetId: string
  readonly result: Audit.AuditResult
  readonly detail: Record<string, unknown>
  readonly occurredAt?: number
}

export interface PersonalMemoryAuditOptions {
  readonly target: Audit.AuditTarget
  readonly actor: PersonalMemoryAuditActor
  readonly occurredAt?: number
  readonly warn?: AuditWarnFn
  readonly record?: AuditRecordFn
}

interface AuditBuildCommon {
  readonly actor: PersonalMemoryAuditActor
  readonly result?: Audit.AuditResult
  readonly occurredAt?: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 只保留 7 个计数字段中的非负有限数值；夹带的正文/来源原值/嵌套对象一律丢弃。 */
export function sanitizeImportCounts(value: unknown): Record<string, number> {
  const counts: Record<string, number> = {}
  if (!isPlainRecord(value)) return counts
  for (const key of IMPORT_COUNT_KEYS) {
    const item = value[key]
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) counts[key] = item
  }
  return counts
}

/**
 * 按动作白名单净化 detail：只保留该动作允许的字段，且只接受字符串/有限数字/布尔标量；
 * `counts` 另经 `sanitizeImportCounts` 收敛。未知动作返回空对象。
 */
export function sanitizeAuditDetail(
  action: PersonalMemoryAuditAction,
  detail: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  const allowed = PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST[action]
  if (allowed === undefined || !isPlainRecord(detail)) return {}
  const sanitized: Record<string, unknown> = {}
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(detail, key)) continue
    const value = detail[key]
    if (key === "counts") {
      sanitized.counts = sanitizeImportCounts(value)
      continue
    }
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      sanitized[key] = value
    }
  }
  return sanitized
}

function makeEvent(
  common: AuditBuildCommon,
  action: PersonalMemoryAuditAction,
  targetType: PersonalMemoryAuditTargetType,
  targetId: string,
  detail: Record<string, unknown>,
): PersonalMemoryAuditEvent {
  return {
    actor: common.actor,
    action,
    targetType,
    targetId,
    result: common.result ?? "ok",
    detail: sanitizeAuditDetail(action, detail),
    ...(common.occurredAt !== undefined ? { occurredAt: common.occurredAt } : {}),
  }
}

export interface ProposeAuditInput extends AuditBuildCommon {
  readonly proposalId: string
  readonly action: string
  readonly kind: string
  readonly kindReason?: string
  readonly scope: string
  readonly fingerprint: string
  readonly sessionId: string
}

export function buildProposeAuditEvent(input: ProposeAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(
    input,
    "personal_memory.propose",
    "personal_memory_proposal",
    input.proposalId,
    {
      action: input.action,
      kind: input.kind,
      ...(input.kindReason !== undefined ? { kind_reason: input.kindReason } : {}),
      scope: input.scope,
      fingerprint: input.fingerprint,
      session_id: input.sessionId,
    },
  )
}

export interface ConfirmAuditInput extends AuditBuildCommon {
  readonly proposalId: string
  readonly action: string
  readonly kind: string
  readonly scope: string
  readonly targetEntryId?: string
  readonly entryId?: string
}

export function buildConfirmAuditEvent(input: ConfirmAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(
    input,
    "personal_memory.confirm",
    "personal_memory_proposal",
    input.proposalId,
    {
      action: input.action,
      kind: input.kind,
      scope: input.scope,
      ...(input.targetEntryId !== undefined ? { target_entry_id: input.targetEntryId } : {}),
      ...(input.entryId !== undefined ? { entry_id: input.entryId } : {}),
    },
  )
}

export interface RejectAuditInput extends AuditBuildCommon {
  readonly proposalId: string
  readonly action: string
  readonly fingerprint: string
  readonly reason: string
}

export function buildRejectAuditEvent(input: RejectAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.reject", "personal_memory_proposal", input.proposalId, {
    action: input.action,
    fingerprint: input.fingerprint,
    reason: input.reason,
  })
}

export interface CreateAuditInput extends AuditBuildCommon {
  readonly entryId: string
  readonly kind: string
  readonly scope: string
  readonly title: string
  readonly body: string
  readonly sourceType: string
}

export function buildCreateAuditEvent(input: CreateAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.create", "personal_memory_entry", input.entryId, {
    kind: input.kind,
    scope: input.scope,
    title_len: charLength(input.title.trim()),
    body_len: charLength(input.body.trim()),
    source_type: input.sourceType,
  })
}

export type PersonalMemoryUpdateChangeType = "edit" | "refine" | "rescope" | "correct" | "enable"

export interface UpdateAuditInput extends AuditBuildCommon {
  readonly entryId: string
  readonly kind: string
  readonly scope: string
  readonly changeType: PersonalMemoryUpdateChangeType
  readonly supersedes?: string
}

export function buildUpdateAuditEvent(input: UpdateAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.update", "personal_memory_entry", input.entryId, {
    kind: input.kind,
    scope: input.scope,
    change_type: input.changeType,
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
  })
}

export interface ImportAuditInput extends AuditBuildCommon {
  readonly importId: string
  readonly counts: Readonly<Record<string, unknown>>
  readonly rollbackId: string
}

export function buildImportAuditEvent(input: ImportAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.update", "personal_memory_import", input.importId, {
    change_type: "import",
    counts: input.counts,
    rollback_id: input.rollbackId,
  })
}

export interface DisableAuditInput extends AuditBuildCommon {
  readonly entryId: string
  readonly kind: string
  readonly scope: string
  readonly reason: string
}

export function buildDisableAuditEvent(input: DisableAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.disable", "personal_memory_entry", input.entryId, {
    kind: input.kind,
    scope: input.scope,
    reason: input.reason,
  })
}

export type PersonalMemoryDeleteMode = "soft" | "hard" | "restore"

export interface DeleteAuditInput extends AuditBuildCommon {
  readonly entryId: string
  readonly kind: string
  readonly scope: string
  readonly mode: PersonalMemoryDeleteMode
}

export function buildDeleteAuditEvent(input: DeleteAuditInput): PersonalMemoryAuditEvent {
  return makeEvent(input, "personal_memory.delete", "personal_memory_entry", input.entryId, {
    kind: input.kind,
    scope: input.scope,
    mode: input.mode,
    ...(input.mode === "hard" ? { tombstone: true } : {}),
  })
}

export interface RecordPersonalMemoryAuditOptions {
  readonly warn?: AuditWarnFn
  readonly record?: AuditRecordFn
}

function defaultWarn(message: string, error?: unknown): void {
  if (error === undefined) {
    console.warn(`[personal-memory-audit] ${message}`)
    return
  }
  console.warn(`[personal-memory-audit] ${message}`, error)
}

function isAuditAction(value: string): value is PersonalMemoryAuditAction {
  return (PERSONAL_MEMORY_AUDIT_ACTIONS as readonly string[]).includes(value)
}

/**
 * 尽力写一条个人记忆审计：**永不抛出**。审计库抛错/缺操作人/闭集外动作时记 warn 并返回 false，
 * 调用方业务照常继续。detail 写入前按动作白名单再净化一次。
 */
export async function recordPersonalMemoryAudit(
  target: Audit.AuditTarget,
  event: PersonalMemoryAuditEvent,
  options: RecordPersonalMemoryAuditOptions = {},
): Promise<boolean> {
  const warn = options.warn ?? defaultWarn
  const record = options.record ?? Audit.recordAuditEvent
  if (!isAuditAction(event.action)) {
    warn("个人记忆审计动作不在闭集内，已忽略")
    return false
  }
  const actorId = typeof event.actor?.actorId === "string" ? event.actor.actorId.trim() : ""
  if (actorId === "") {
    warn("个人记忆审计缺少操作人，已忽略")
    return false
  }
  const payload: Audit.AuditEventInput = {
    actorId,
    actorName: event.actor.actorName,
    actorPoliceNo: event.actor.actorPoliceNo,
    action: event.action,
    targetType: event.targetType,
    targetId: event.targetId,
    result: event.result,
    detail: sanitizeAuditDetail(event.action, event.detail),
    ...(event.occurredAt !== undefined ? { occurredAt: event.occurredAt } : {}),
  }
  try {
    await record(target, payload)
    return true
  } catch (error) {
    warn("个人记忆审计写入失败，已忽略（不阻断业务）", error)
    return false
  }
}
