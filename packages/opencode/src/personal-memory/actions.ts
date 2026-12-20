/**
 * 027 · 提议四动作落盘（FR-016 / C-API-3 / C-TOOL-3）。
 *
 * - CREATE：新建条目（CONFIRMED；来源取提议 `source`；确认人取操作人）。
 * - CORROBORATE：目标条目正文/标题/类别/作用域/主来源全不变，仅向 `extra.corroborating_sources`
 *   追加去重后的来源（`source.type + ref`）；`updated_at` 更新；审计走 `update/edit`
 *   （C-AUDIT-1 闭集无单独 corroborate change_type）。
 * - REFINE：生成新条目（`supersedes` 指向旧条目）并把旧条目归档为 `superseded`。
 * - CORRECT：**只创建 `_conflicts.json` 里的 open 冲突记录**，绝不改旧条目、不归档、不建新条目。
 *
 * 本模块不做提议状态迁移与确认审计（由 proposals.ts / conflicts.ts 编排），
 * 动作自身写 entries 时携带审计挂接；审计失败永不阻断业务。
 */

import {
  buildCreateAuditEvent,
  buildUpdateAuditEvent,
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditEvent,
  type PersonalMemoryAuditOptions,
} from "./audit-adapter"
import { KIND_IDS, type PersonalMemoryConfig } from "./constants"
import { createConflict } from "./conflicts"
import {
  correctEntry,
  createEntry,
  type EntryMutationFailure,
  type EntryServiceOptions,
} from "./entries"
import { isEntrySourceType, normalizeEntry } from "./frontmatter"
import { rebuildIndex } from "./index-store"
import { isEntryId } from "./paths"
import {
  domainFailure,
  validateProposalContent,
  type DomainErrorCode,
  type DomainFailure,
} from "./proposal-store"
import { readEntry, resolveStorageDeps, writeEntry, type LogFn, type StorageDeps } from "./storage"
import { errorMessageOf, generateId, timestampOfNow } from "./transaction"
import type { Entry, EntrySource, Proposal, ProposalAction } from "./types"

export const CORROBORATING_SOURCES_KEY = "corroborating_sources"

export interface ActionServiceOptions {
  readonly now?: () => Date
  readonly deps?: StorageDeps
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
  readonly audit?: PersonalMemoryAuditOptions
  readonly decidedBy?: string
  readonly newEntryId?: string
  readonly newConflictId?: string
  readonly origin?: "user" | "system"
}

export interface ActionSuccessConfirmed {
  readonly ok: true
  readonly action: Exclude<ProposalAction, "correct">
  readonly state: "confirmed"
  readonly entry_id: string
  readonly target_entry_id: string | null
  readonly index_stale: boolean
  readonly warning?: string
}

export interface ActionSuccessConflict {
  readonly ok: true
  readonly action: "correct"
  readonly state: "pending"
  readonly entry_id: null
  readonly target_entry_id: string
  readonly conflict_id: string
}

export type ApplyProposalActionSuccess = ActionSuccessConfirmed | ActionSuccessConflict

export type ApplyProposalActionResult = ApplyProposalActionSuccess | DomainFailure

function fromEntryFailure(failure: EntryMutationFailure): DomainFailure {
  return {
    ok: false,
    code: failure.code as DomainErrorCode,
    message: failure.message,
    ...(failure.field !== undefined ? { field: failure.field } : {}),
    ...(failure.usage !== undefined ? { usage: failure.usage } : {}),
    ...(failure.current_updated_at !== undefined
      ? { current_updated_at: failure.current_updated_at }
      : {}),
  }
}

function entryOptionsFrom(
  userId: string,
  options: ActionServiceOptions,
  withAudit: boolean,
): EntryServiceOptions {
  return {
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.origin !== undefined ? { origin: options.origin } : { origin: "user" as const }),
    ...(withAudit && options.audit !== undefined ? { audit: options.audit } : {}),
  }
}

function decidedByOf(options: ActionServiceOptions): string | null {
  if (options.decidedBy !== undefined && options.decidedBy.trim().length > 0) {
    return options.decidedBy
  }
  const actorId = options.audit?.actor.actorId
  if (actorId !== undefined && actorId.trim().length > 0) return actorId
  return null
}

function timestampOf(options: ActionServiceOptions): string {
  return timestampOfNow(options.now)
}

function storeOptionsFrom(options: ActionServiceOptions) {
  return {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
}

async function refreshIndex(
  root: string,
  userId: string,
  options: ActionServiceOptions,
): Promise<{ index_stale: boolean; warning?: string }> {
  const rebuilt = await rebuildIndex(root, userId, storeOptionsFrom(options))
  if (!rebuilt.ok) {
    const log = options.log ?? resolveStorageDeps(options.deps).log
    log(`[personal-memory] 索引重建失败，条目已写入：${rebuilt.message}`)
    return { index_stale: true, warning: rebuilt.message }
  }
  return {
    index_stale: rebuilt.index_stale,
    ...(rebuilt.warning !== undefined ? { warning: rebuilt.warning } : {}),
  }
}

function auditBaseOf(options: ActionServiceOptions): { actor: PersonalMemoryAuditOptions["actor"]; occurredAt?: number } | null {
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

async function emitAudit(
  options: ActionServiceOptions,
  build: (base: { actor: PersonalMemoryAuditOptions["actor"]; occurredAt?: number }) => PersonalMemoryAuditEvent,
): Promise<void> {
  const audit = options.audit
  const base = auditBaseOf(options)
  if (audit === undefined || base === null) return
  try {
    const event = build(base)
    await recordPersonalMemoryAudit(audit.target, event, {
      ...(audit.warn !== undefined ? { warn: audit.warn } : {}),
      ...(audit.record !== undefined ? { record: audit.record } : {}),
    })
  } catch (error) {
    const log = options.log ?? resolveStorageDeps(options.deps).log
    log(`[personal-memory] 审计事件构造或写入失败，已忽略（不阻断业务）：${errorMessageOf(error)}`)
  }
}

type LocateActiveResult =
  | { readonly ok: true; readonly entry: Entry }
  | DomainFailure

async function locateActiveEntry(
  root: string,
  userId: string,
  entryId: string | null,
  options: ActionServiceOptions,
): Promise<LocateActiveResult> {
  if (entryId === null || !isEntryId(entryId)) {
    return domainFailure("bad_request", "缺少目标条目", { field: "target_entry_id" })
  }
  const readOpts = options.deps !== undefined ? { deps: options.deps } : {}
  for (const kind of KIND_IDS) {
    const active = await readEntry(root, userId, kind, entryId, readOpts)
    if (active.status === "read_failed") {
      return domainFailure("read_failed", active.message)
    }
    if (active.status === "ok") {
      if (active.entry.status !== "active") {
        return domainFailure("invalid_state", "只有生效中的记忆可以执行该动作")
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
      return domainFailure("invalid_state", "只有生效中的记忆可以执行该动作")
    }
  }
  return domainFailure("not_found", "未找到这条记忆")
}

function sameSource(left: EntrySource, right: EntrySource): boolean {
  return left.type === right.type && left.ref === right.ref
}

/** 解析 `extra.corroborating_sources` 里已追加的来源（忽略损坏内容，绝不跳过校验导致的半条）。 */
function parseAppendedSources(entry: Entry): EntrySource[] {
  const raw = entry.extra?.[CORROBORATING_SOURCES_KEY]
  if (typeof raw !== "string") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const sources: EntrySource[] = []
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const type = record.type
    const ref = record.ref
    if (typeof type !== "string" || !isEntrySourceType(type)) continue
    if (typeof ref !== "string" || ref.trim().length === 0 || /[\r\n]/.test(ref)) continue
    const source: EntrySource = { type, ref }
    if (!sources.some((existing) => sameSource(existing, source))) sources.push(source)
  }
  return sources
}

/**
 * 条目全部来源（主来源在前，随后是去重后的佐证来源）。供检索/详情呈现复用同一读法，
 * 避免各模块各自解析 `extra.corroborating_sources`（#002-06 单一出处）。
 */
export function corroboratingSourcesOf(entry: Entry): EntrySource[] {
  const sources: EntrySource[] = [entry.source]
  for (const appended of parseAppendedSources(entry)) {
    if (sources.some((existing) => sameSource(existing, appended))) continue
    sources.push(appended)
  }
  return sources
}

async function applyCreate(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ActionServiceOptions,
): Promise<ApplyProposalActionResult> {
  const nowTs = timestampOf(options)
  const id = options.newEntryId ?? generateId("pm", options.deps)
  const created = await createEntry(
    root,
    userId,
    {
      id,
      kind: proposal.kind,
      scope: proposal.scope,
      title: proposal.title,
      body: proposal.body,
      source: proposal.source,
      confidence: "CONFIRMED",
      confirmed_by: decidedByOf(options),
      confirmed_at: nowTs,
    },
    entryOptionsFrom(userId, options, true),
  )
  if (!created.ok) return fromEntryFailure(created)
  return {
    ok: true,
    action: "create",
    state: "confirmed",
    entry_id: created.entry.id,
    target_entry_id: null,
    index_stale: created.index_stale,
    ...(created.warning !== undefined ? { warning: created.warning } : {}),
  }
}

async function applyRefine(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ActionServiceOptions,
): Promise<ApplyProposalActionResult> {
  const located = await locateActiveEntry(root, userId, proposal.target_entry_id, options)
  if (!located.ok) return located
  const target = located.entry
  const nowTs = timestampOf(options)
  const id = options.newEntryId ?? generateId("pm", options.deps)
  if (id === target.id) {
    return domainFailure("bad_request", "精炼后的条目编号不能与旧条目相同")
  }
  const corrected = await correctEntry(
    root,
    userId,
    target.id,
    {
      id,
      title: proposal.title,
      body: proposal.body,
      kind: proposal.kind,
      scope: proposal.scope,
      source: proposal.source,
      confirmed_by: decidedByOf(options),
      confirmed_at: nowTs,
      expected_updated_at: target.updated_at,
      changeType: "refine",
    },
    entryOptionsFrom(userId, options, true),
  )
  if (!corrected.ok) return fromEntryFailure(corrected)
  return {
    ok: true,
    action: "refine",
    state: "confirmed",
    entry_id: corrected.entry.id,
    target_entry_id: target.id,
    index_stale: corrected.index_stale,
    ...(corrected.warning !== undefined ? { warning: corrected.warning } : {}),
  }
}

async function applyCorroborate(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ActionServiceOptions,
): Promise<ApplyProposalActionResult> {
  const located = await locateActiveEntry(root, userId, proposal.target_entry_id, options)
  if (!located.ok) return located
  const target = located.entry
  const existingExtras = parseAppendedSources(target)
  const alreadyKnown =
    sameSource(target.source, proposal.source) ||
    existingExtras.some((existing) => sameSource(existing, proposal.source))
  if (alreadyKnown) {
    return {
      ok: true,
      action: "corroborate",
      state: "confirmed",
      entry_id: target.id,
      target_entry_id: target.id,
      index_stale: false,
    }
  }
  const nowTs = timestampOf(options)
  const appended = [...existingExtras, { type: proposal.source.type, ref: proposal.source.ref }]
  const updated = normalizeEntry({
    ...target,
    updated_at: nowTs,
    extra: {
      ...(target.extra ?? {}),
      [CORROBORATING_SOURCES_KEY]: JSON.stringify(appended),
    },
  })
  const content = validateProposalContent({
    kind: proposal.kind,
    scope: proposal.scope,
    title: proposal.title,
    body: proposal.body,
    source: proposal.source,
    confidence: proposal.confidence,
  })
  if (!content.ok) return content
  const written = await writeEntry(root, userId, updated, {
    expectedUpdatedAt: target.updated_at,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!written.ok) {
    if (written.code === "conflict") {
      return domainFailure("conflict", written.message, {
        current_updated_at: written.currentUpdatedAt,
      })
    }
    return domainFailure(
      written.code,
      written.message,
      "field" in written && written.field !== undefined ? { field: written.field } : {},
    )
  }
  const index = await refreshIndex(root, userId, options)
  await emitAudit(options, (base) =>
    buildUpdateAuditEvent({
      ...base,
      entryId: written.entry.id,
      kind: written.entry.kind,
      scope: written.entry.scope,
      changeType: "edit",
    }),
  )
  return {
    ok: true,
    action: "corroborate",
    state: "confirmed",
    entry_id: written.entry.id,
    target_entry_id: written.entry.id,
    index_stale: index.index_stale,
    ...(index.warning !== undefined ? { warning: index.warning } : {}),
  }
}

async function applyCorrect(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ActionServiceOptions,
): Promise<ApplyProposalActionResult> {
  const created = await createConflict(root, userId, proposal, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.newConflictId !== undefined ? { newConflictId: options.newConflictId } : {}),
  })
  if (!created.ok) return created
  return {
    ok: true,
    action: "correct",
    state: "pending",
    entry_id: null,
    target_entry_id: created.conflict.target_entry_id,
    conflict_id: created.conflict.id,
  }
}

export async function applyProposalAction(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ActionServiceOptions = {},
): Promise<ApplyProposalActionResult> {
  const content = validateProposalContent({
    kind: proposal.kind,
    scope: proposal.scope,
    title: proposal.title,
    body: proposal.body,
    source: proposal.source,
    confidence: proposal.confidence,
  })
  if (!content.ok) return content
  if (proposal.action === "create") return applyCreate(root, userId, proposal, options)
  if (proposal.action === "refine") return applyRefine(root, userId, proposal, options)
  if (proposal.action === "corroborate") return applyCorroborate(root, userId, proposal, options)
  if (proposal.action === "correct") return applyCorrect(root, userId, proposal, options)
  return domainFailure("bad_request", "未知的提议动作")
}
