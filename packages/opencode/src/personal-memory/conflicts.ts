/**
 * 027 · CORRECT 冲突记录与四选一处理（FR-020 / C-API-3、C-API-7）。
 *
 * - `_conflicts.json` 维护冲突记录（`open` → `new_replaces_old` / `keep_old` / `keep_both` / `deferred`）。
 * - CORRECT 确认只建一条 `open` 冲突、**绝不改旧条目**；四选一无默认（缺/非法 choice 返回 `bad_request`）。
 * - 每条处理分支：
 *   - `new_replaces_old`：新版落盘（`supersedes` 指旧版）+ 旧版归档（`status=superseded`、`superseded_by` 指新版，
 *     可经 `restoreEntry` 找回）；审计 create + update(refine) + confirm。
 *   - `keep_old`：旧条目不动；提议 `rejected`；审计 reject。
 *   - `keep_both`：新版落盘为新条目（scope 可由 body 指定，缺省用冲突/提议 scope）；旧条目不动；审计 create + confirm。
 *   - `defer`：冲突与提议均标 `deferred`，不改条目/索引；C-AUDIT-1 闭集无 defer 动作，不写审计。
 * - 多文件写入使用 `FileJournal` 快照回滚：任一步失败逐字节还原，不留半条/半索引。
 */

import {
  buildConfirmAuditEvent,
  buildCreateAuditEvent,
  buildRejectAuditEvent,
  buildUpdateAuditEvent,
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditEvent,
  type PersonalMemoryAuditOptions,
} from "./audit-adapter"
import { KIND_IDS, isRuleKind, personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import {
  checkResidentBudget,
  isScopeWidened,
  RESIDENT_BUDGET_EXCEEDED_MESSAGE,
} from "./entries"
import { isValidScope, normalizeEntry, validateEntry } from "./frontmatter"
import { rebuildIndex } from "./index-store"
import {
  entryPath,
  isEntryId,
  personalMemoryPaths,
  proposalPath,
} from "./paths"
import {
  domainFailure,
  isPlainRecord,
  readProposalRecord,
  writeProposalRecord,
  type DomainFailure,
} from "./proposal-store"
import {
  atomicWriteFile,
  errorCodeOf,
  readEntry,
  resolveStorageDeps,
  scanEntries,
  writeEntry,
  type LogFn,
  type StorageDeps,
  type WriteEntryResult,
} from "./storage"
import {
  entryPathsForId,
  errorMessageOf,
  FileJournal,
  generateId,
  timestampOfNow,
  withProposalMutationLock,
} from "./transaction"
import type {
  Conflict,
  ConflictFile,
  ConflictResolution,
  ConflictState,
  Entry,
  PersonalMemoryScope,
  Proposal,
} from "./types"

export const CONFLICT_ID_PATTERN = /^cf_[a-z0-9]{12}$/
export const CONFLICT_CHOICES = ["new_replaces_old", "keep_old", "keep_both", "defer"] as const
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number]

export interface ConflictServiceOptions {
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

export interface CreateConflictSuccess {
  readonly ok: true
  readonly conflict: Conflict
  readonly existing: boolean
}

export type CreateConflictResult = CreateConflictSuccess | DomainFailure

export interface ResolveConflictInput {
  readonly choice?: string
  readonly scope?: string
}

export interface ResolveConflictSuccess {
  readonly ok: true
  readonly conflict_id: string
  readonly state: Exclude<ConflictState, "open">
  readonly entry_id?: string
  readonly archived_entry_id?: string
  readonly index_stale?: boolean
  readonly warning?: string
}

export type ResolveConflictResult = ResolveConflictSuccess | DomainFailure

export type ListOpenConflictsResult =
  | { readonly ok: true; readonly conflicts: Conflict[] }
  | DomainFailure

export function isConflictId(value: string): boolean {
  return value.length === 15 && CONFLICT_ID_PATTERN.test(value)
}

function isConflictChoice(value: string): value is ConflictChoice {
  return (CONFLICT_CHOICES as readonly string[]).includes(value)
}

function isConflictState(value: string): value is ConflictState {
  return (
    value === "open" ||
    value === "new_replaces_old" ||
    value === "keep_old" ||
    value === "keep_both" ||
    value === "deferred"
  )
}

function decidedByOf(options: ConflictServiceOptions): string {
  if (options.decidedBy !== undefined && options.decidedBy.trim().length > 0) {
    return options.decidedBy
  }
  const actorId = options.audit?.actor.actorId
  if (actorId !== undefined && actorId.trim().length > 0) return actorId
  return ""
}

function timestampOf(options: ConflictServiceOptions): string {
  return timestampOfNow(options.now)
}

function configOf(options: ConflictServiceOptions): PersonalMemoryConfig {
  return options.config ?? personalMemoryConfig(options.env ?? process.env)
}

function storeOptionsFrom(options: ConflictServiceOptions) {
  return {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
}

function auditBaseOf(options: ConflictServiceOptions): { actor: PersonalMemoryAuditOptions["actor"]; occurredAt?: number } | null {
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
  options: ConflictServiceOptions,
  build: (base: {
    actor: PersonalMemoryAuditOptions["actor"]
    occurredAt?: number
  }) => PersonalMemoryAuditEvent,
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

function isValidConflictShape(value: unknown): value is Conflict {
  if (!isPlainRecord(value)) return false
  if (typeof value.id !== "string" || !isConflictId(value.id)) return false
  if (typeof value.proposal_id !== "string" || typeof value.target_entry_id !== "string") return false
  if (typeof value.kind !== "string" || typeof value.scope !== "string") return false
  if (
    typeof value.title_new !== "string" ||
    typeof value.body_new_snapshot !== "string" ||
    typeof value.title_old_snapshot !== "string" ||
    typeof value.body_old_snapshot !== "string"
  ) {
    return false
  }
  if (value.old_confirmed_at !== null && typeof value.old_confirmed_at !== "string") return false
  if (typeof value.old_usage_count !== "number" || !Number.isFinite(value.old_usage_count)) return false
  if (typeof value.state !== "string" || !isConflictState(value.state)) return false
  if (value.resolution !== undefined && value.resolution !== null) {
    if (!isPlainRecord(value.resolution)) return false
    if (typeof value.resolution.chosen !== "string") return false
    if (typeof value.resolution.by !== "string") return false
    if (typeof value.resolution.at !== "string") return false
  }
  if (typeof value.created_at !== "string") return false
  return true
}

type ReadConflictFileResult =
  | { readonly ok: true; readonly file: ConflictFile }
  | DomainFailure

async function readConflictFile(
  root: string,
  userId: string,
  options: ConflictServiceOptions,
): Promise<ReadConflictFileResult> {
  const d = resolveStorageDeps(options.deps)
  const path = personalMemoryPaths(root, userId).conflicts
  let text: string
  try {
    text = await d.readText(path)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") {
      return { ok: true, file: { version: 1, conflicts: [] } }
    }
    return domainFailure("read_failed", "读取冲突记录失败，请稍后再试")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return domainFailure("read_failed", "冲突记录损坏")
  }
  if (!isPlainRecord(parsed) || typeof parsed.version !== "number" || !Array.isArray(parsed.conflicts)) {
    return domainFailure("read_failed", "冲突记录损坏")
  }
  for (const item of parsed.conflicts) {
    if (!isValidConflictShape(item)) return domainFailure("read_failed", "冲突记录损坏")
  }
  return {
    ok: true,
    file: { version: parsed.version, conflicts: parsed.conflicts as Conflict[] },
  }
}

async function writeConflictFile(
  root: string,
  userId: string,
  file: ConflictFile,
  options: ConflictServiceOptions,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const path = personalMemoryPaths(root, userId).conflicts
  const written = await atomicWriteFile(
    path,
    `${JSON.stringify({ version: file.version, conflicts: file.conflicts }, null, 2)}\n`,
    options.deps,
  )
  if (!written.ok) return { ok: false, message: written.message }
  return { ok: true }
}

async function readOldUsageCount(
  root: string,
  userId: string,
  entryId: string,
  options: ConflictServiceOptions,
): Promise<number> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const path = personalMemoryPaths(root, userId).index
  let text: string
  try {
    text = await d.readText(path)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "ENOENT") {
      log(`[personal-memory] 读取索引统计失败，引用次数按 0 处理：${errorMessageOf(error)}`)
    }
    return 0
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    log("[personal-memory] 索引文件损坏，冲突引用次数按 0 处理")
    return 0
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.stats)) return 0
  const stats = parsed.stats[entryId]
  if (!isPlainRecord(stats)) return 0
  const count = stats.injected_count
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return 0
  return count
}

type LocateActiveResult = { readonly ok: true; readonly entry: Entry } | DomainFailure

async function locateActiveEntry(
  root: string,
  userId: string,
  entryId: string,
  options: ConflictServiceOptions,
): Promise<LocateActiveResult> {
  if (!isEntryId(entryId)) return domainFailure("not_found", "未找到这条记忆")
  const readOpts = options.deps !== undefined ? { deps: options.deps } : {}
  for (const kind of KIND_IDS) {
    const active = await readEntry(root, userId, kind, entryId, readOpts)
    if (active.status === "read_failed") return domainFailure("read_failed", active.message)
    if (active.status === "ok") {
      if (active.entry.status !== "active") {
        return domainFailure("invalid_state", "旧条目当前状态不支持该处理")
      }
      return { ok: true, entry: active.entry }
    }
  }
  for (const kind of KIND_IDS) {
    const archived = await readEntry(root, userId, kind, entryId, { ...readOpts, archived: true })
    if (archived.status === "read_failed") return domainFailure("read_failed", archived.message)
    if (archived.status === "ok") {
      return domainFailure("invalid_state", "旧条目当前状态不支持该处理")
    }
  }
  return domainFailure("not_found", "未找到这条记忆")
}

function fromWriteEntryFailure(
  result: Extract<WriteEntryResult, { ok: false }>,
): DomainFailure {
  if (result.code === "conflict") {
    return domainFailure("conflict", result.message, { current_updated_at: result.currentUpdatedAt })
  }
  return domainFailure(
    result.code,
    result.message,
    "field" in result && result.field !== undefined ? { field: result.field } : {},
  )
}

function fromProposalWriteFailure(message: string): DomainFailure {
  return domainFailure("write_failed", message)
}

type JournalCapture =
  | { readonly ok: true; readonly journal: FileJournal }
  | DomainFailure

async function prepareJournal(
  root: string,
  userId: string,
  paths: readonly string[],
  options: ConflictServiceOptions,
): Promise<JournalCapture> {
  const journal = new FileJournal(root, userId, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  const captured = await journal.capture(paths)
  if (!captured.ok) {
    return domainFailure("read_failed", captured.message ?? "读取文件失败，请稍后再试")
  }
  return { ok: true, journal }
}

function replaceConflict(
  file: ConflictFile,
  conflictId: string,
  patch: { readonly state: ConflictState; readonly resolution: ConflictResolution | null },
): ConflictFile {
  return {
    version: file.version,
    conflicts: file.conflicts.map((item) =>
      item.id === conflictId
        ? { ...item, state: patch.state, resolution: patch.resolution }
        : item,
    ),
  }
}

function replaceActiveEntry(entries: readonly Entry[], entryId: string, replacement: Entry): Entry[] {
  let found = false
  const next = entries.map((entry) => {
    if (entry.id !== entryId) return entry
    found = true
    return replacement
  })
  if (!found) next.push(replacement)
  return next
}

async function loadActiveEntriesForBudget(
  root: string,
  userId: string,
  options: ConflictServiceOptions,
): Promise<{ readonly ok: true; readonly entries: readonly Entry[] } | DomainFailure> {
  const scan = await scanEntries(root, userId, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (scan.status === "read_failed") return domainFailure("read_failed", scan.message)
  if (scan.status === "empty") return { ok: true, entries: [] }
  return { ok: true, entries: scan.entries.filter((item) => !item.archived).map((item) => item.entry) }
}

async function rebuildIndexForResolution(
  root: string,
  userId: string,
  options: ConflictServiceOptions,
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

/**
 * 创建 CORRECT 冲突记录（幂等：同一提议已有 open 冲突时返回既有记录）。
 * 不修改旧条目，不写审计（C-AUDIT-1 无「创建冲突」动作；确认/拒绝审计在四选一后写入）。
 */
export async function createConflict(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ConflictServiceOptions = {},
): Promise<CreateConflictResult> {
  if (proposal.action !== "correct") {
    return domainFailure("bad_request", "只有 CORRECT 提议会创建冲突")
  }
  const fileRead = await readConflictFile(root, userId, options)
  if (!fileRead.ok) return fileRead
  const existing = fileRead.file.conflicts.find(
    (item) => item.proposal_id === proposal.id && item.state === "open",
  )
  if (existing !== undefined) return { ok: true, conflict: existing, existing: true }

  const targetId = proposal.target_entry_id
  if (targetId === null || !isEntryId(targetId)) {
    return domainFailure("bad_request", "缺少目标条目", { field: "target_entry_id" })
  }
  const located = await locateActiveEntry(root, userId, targetId, options)
  if (!located.ok) return located
  const target = located.entry

  const conflictId = options.newConflictId ?? generateId("cf", options.deps)
  if (!isConflictId(conflictId)) {
    return domainFailure("invalid_id", "冲突编号不合法", { field: "id" })
  }
  const conflict: Conflict = {
    id: conflictId,
    proposal_id: proposal.id,
    target_entry_id: target.id,
    kind: proposal.kind,
    scope: proposal.scope,
    title_new: proposal.title,
    body_new_snapshot: proposal.body,
    title_old_snapshot: target.title,
    body_old_snapshot: target.body,
    old_confirmed_at: target.confirmed_at,
    old_usage_count: await readOldUsageCount(root, userId, target.id, options),
    state: "open",
    resolution: null,
    created_at: timestampOf(options),
  }
  const written = await writeConflictFile(
    root,
    userId,
    { version: fileRead.file.version, conflicts: [...fileRead.file.conflicts, conflict] },
    options,
  )
  if (!written.ok) return fromProposalWriteFailure(written.message)
  return { ok: true, conflict, existing: false }
}

export async function listOpenConflicts(
  root: string,
  userId: string,
  options: ConflictServiceOptions = {},
): Promise<ListOpenConflictsResult> {
  const fileRead = await readConflictFile(root, userId, options)
  if (!fileRead.ok) return fileRead
  return {
    ok: true,
    conflicts: fileRead.file.conflicts.filter((item) => item.state === "open"),
  }
}

async function resolveKeepOld(
  root: string,
  userId: string,
  conflict: Conflict,
  file: ConflictFile,
  proposal: Proposal,
  by: string,
  nowTs: string,
  options: ConflictServiceOptions,
): Promise<ResolveConflictResult> {
  const journal = await prepareJournal(
    root,
    userId,
    [proposalPath(root, userId, proposal.id), personalMemoryPaths(root, userId).conflicts],
    options,
  )
  if (!journal.ok) return journal
  const nextConflictFile = replaceConflict(file, conflict.id, {
    state: "keep_old",
    resolution: { chosen: "keep_old", by, at: nowTs },
  })
  const wroteConflict = await writeConflictFile(root, userId, nextConflictFile, options)
  if (!wroteConflict.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteConflict.message)
  }
  const nextProposal: Proposal = {
    ...proposal,
    state: "rejected",
    decided_at: nowTs,
    decided_by: by,
  }
  const wroteProposal = await writeProposalRecord(root, userId, nextProposal, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!wroteProposal.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteProposal.message)
  }
  await emitAudit(options, (base) =>
    buildRejectAuditEvent({
      ...base,
      proposalId: proposal.id,
      action: proposal.action.toUpperCase(),
      fingerprint: proposal.fingerprint,
      reason: "冲突处理：保留旧的",
    }),
  )
  return { ok: true, conflict_id: conflict.id, state: "keep_old" }
}

async function resolveDefer(
  root: string,
  userId: string,
  conflict: Conflict,
  file: ConflictFile,
  proposal: Proposal,
  by: string,
  nowTs: string,
  options: ConflictServiceOptions,
): Promise<ResolveConflictResult> {
  const journal = await prepareJournal(
    root,
    userId,
    [proposalPath(root, userId, proposal.id), personalMemoryPaths(root, userId).conflicts],
    options,
  )
  if (!journal.ok) return journal
  const nextConflictFile = replaceConflict(file, conflict.id, {
    state: "deferred",
    resolution: { chosen: "defer", by, at: nowTs },
  })
  const wroteConflict = await writeConflictFile(root, userId, nextConflictFile, options)
  if (!wroteConflict.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteConflict.message)
  }
  const nextProposal: Proposal = {
    ...proposal,
    state: "deferred",
    decided_at: nowTs,
    decided_by: by,
  }
  const wroteProposal = await writeProposalRecord(root, userId, nextProposal, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!wroteProposal.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteProposal.message)
  }
  return { ok: true, conflict_id: conflict.id, state: "deferred" }
}

async function resolveNewReplacesOld(
  root: string,
  userId: string,
  conflict: Conflict,
  file: ConflictFile,
  proposal: Proposal,
  by: string,
  nowTs: string,
  scopeOverride: string | undefined,
  options: ConflictServiceOptions,
): Promise<ResolveConflictResult> {
  const located = await locateActiveEntry(root, userId, conflict.target_entry_id, options)
  if (!located.ok) return located
  const old = located.entry
  const newId = options.newEntryId ?? generateId("pm", options.deps)
  if (!isEntryId(newId)) return domainFailure("invalid_id", "条目编号不合法", { field: "id" })
  if (newId === old.id) {
    return domainFailure("bad_request", "新条目编号不能与旧条目相同")
  }
  const newScope = (scopeOverride ?? conflict.scope) as PersonalMemoryScope
  const candidate = normalizeEntry({
    id: newId,
    kind: conflict.kind,
    scope: newScope,
    status: "active",
    title: conflict.title_new,
    body: conflict.body_new_snapshot,
    source: proposal.source,
    confidence: "CONFIRMED",
    confirmed_by: by.length > 0 ? by : null,
    confirmed_at: nowTs,
    created_at: nowTs,
    updated_at: nowTs,
    supersedes: old.id,
    superseded_by: null,
    review_at: null,
  })
  const candidateError = validateEntry(candidate)
  if (candidateError !== null) {
    return domainFailure(
      candidateError.code,
      candidateError.message,
      candidateError.field !== undefined ? { field: candidateError.field } : {},
    )
  }
  const archivedOld = normalizeEntry({
    ...old,
    status: "superseded",
    superseded_by: newId,
    updated_at: nowTs,
  })
  const archivedError = validateEntry(archivedOld)
  if (archivedError !== null) {
    return domainFailure(
      archivedError.code,
      archivedError.message,
      archivedError.field !== undefined ? { field: archivedError.field } : {},
    )
  }
  if (isRuleKind(old.kind) || isRuleKind(candidate.kind)) {
    const loaded = await loadActiveEntriesForBudget(root, userId, options)
    if (!loaded.ok) return loaded
    const decision = checkResidentBudget({
      before: loaded.entries,
      after: replaceActiveEntry(loaded.entries, old.id, candidate),
      config: configOf(options),
      mode: "replace",
      scopeWidened: isScopeWidened(old.scope, candidate.scope),
    })
    if (!decision.ok) {
      return domainFailure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
        usage: decision.usage,
      })
    }
  }

  const paths = personalMemoryPaths(root, userId)
  const journal = await prepareJournal(
    root,
    userId,
    [
      paths.conflicts,
      proposalPath(root, userId, proposal.id),
      paths.index,
      ...entryPathsForId(root, userId, newId),
      ...entryPathsForId(root, userId, old.id),
    ],
    options,
  )
  if (!journal.ok) return journal

  const writtenNew = await writeEntry(root, userId, candidate, {
    expectedUpdatedAt: null,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!writtenNew.ok) {
    await journal.journal.rollback()
    return fromWriteEntryFailure(writtenNew)
  }
  const writtenArchive = await writeEntry(root, userId, archivedOld, {
    expectedUpdatedAt: null,
    archived: true,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!writtenArchive.ok) {
    await journal.journal.rollback()
    return fromWriteEntryFailure(writtenArchive)
  }
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  try {
    await d.removeFile(entryPath(root, userId, old.kind, old.id))
  } catch (error) {
    log(`[personal-memory] 冲突新替旧删除旧条目失败，回滚 (conflict_rollback)：${errorMessageOf(error)}`)
    await journal.journal.rollback()
    return domainFailure("write_failed", "写入文件失败，请稍后再试")
  }
  const index = await rebuildIndexForResolution(root, userId, options)

  const nextConflictFile = replaceConflict(file, conflict.id, {
    state: "new_replaces_old",
    resolution: {
      chosen: "new_replaces_old",
      by,
      at: nowTs,
      archived_entry_id: old.id,
    },
  })
  const wroteConflict = await writeConflictFile(root, userId, nextConflictFile, options)
  if (!wroteConflict.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteConflict.message)
  }
  const nextProposal: Proposal = {
    ...proposal,
    state: "confirmed",
    decided_at: nowTs,
    decided_by: by,
  }
  const wroteProposal = await writeProposalRecord(root, userId, nextProposal, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!wroteProposal.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteProposal.message)
  }

  await emitAudit(options, (base) =>
    buildCreateAuditEvent({
      ...base,
      entryId: writtenNew.entry.id,
      kind: writtenNew.entry.kind,
      scope: writtenNew.entry.scope,
      title: writtenNew.entry.title,
      body: writtenNew.entry.body,
      sourceType: writtenNew.entry.source.type,
    }),
  )
  await emitAudit(options, (base) =>
    buildUpdateAuditEvent({
      ...base,
      entryId: old.id,
      kind: old.kind,
      scope: old.scope,
      changeType: "refine",
    }),
  )
  await emitAudit(options, (base) =>
    buildConfirmAuditEvent({
      ...base,
      proposalId: proposal.id,
      action: proposal.action.toUpperCase(),
      kind: candidate.kind,
      scope: candidate.scope,
      targetEntryId: old.id,
      entryId: candidate.id,
    }),
  )
  return {
    ok: true,
    conflict_id: conflict.id,
    state: "new_replaces_old",
    entry_id: candidate.id,
    archived_entry_id: old.id,
    index_stale: index.index_stale,
    ...(index.warning !== undefined ? { warning: index.warning } : {}),
  }
}

async function resolveKeepBoth(
  root: string,
  userId: string,
  conflict: Conflict,
  file: ConflictFile,
  proposal: Proposal,
  by: string,
  nowTs: string,
  scopeOverride: string | undefined,
  options: ConflictServiceOptions,
): Promise<ResolveConflictResult> {
  const located = await locateActiveEntry(root, userId, conflict.target_entry_id, options)
  if (!located.ok) return located
  const old = located.entry
  const newId = options.newEntryId ?? generateId("pm", options.deps)
  if (!isEntryId(newId)) return domainFailure("invalid_id", "条目编号不合法", { field: "id" })
  if (newId === old.id) {
    return domainFailure("bad_request", "新条目编号不能与旧条目相同")
  }
  const newScope = (scopeOverride ?? conflict.scope) as PersonalMemoryScope
  const candidate = normalizeEntry({
    id: newId,
    kind: conflict.kind,
    scope: newScope,
    status: "active",
    title: conflict.title_new,
    body: conflict.body_new_snapshot,
    source: proposal.source,
    confidence: "CONFIRMED",
    confirmed_by: by.length > 0 ? by : null,
    confirmed_at: nowTs,
    created_at: nowTs,
    updated_at: nowTs,
    supersedes: null,
    superseded_by: null,
    review_at: null,
  })
  const candidateError = validateEntry(candidate)
  if (candidateError !== null) {
    return domainFailure(
      candidateError.code,
      candidateError.message,
      candidateError.field !== undefined ? { field: candidateError.field } : {},
    )
  }
  if (isRuleKind(candidate.kind)) {
    const loaded = await loadActiveEntriesForBudget(root, userId, options)
    if (!loaded.ok) return loaded
    const decision = checkResidentBudget({
      before: loaded.entries,
      after: [...loaded.entries, candidate],
      config: configOf(options),
      mode: "add",
    })
    if (!decision.ok) {
      return domainFailure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
        usage: decision.usage,
      })
    }
  }

  const paths = personalMemoryPaths(root, userId)
  const journal = await prepareJournal(
    root,
    userId,
    [
      paths.conflicts,
      proposalPath(root, userId, proposal.id),
      paths.index,
      ...entryPathsForId(root, userId, newId),
      ...entryPathsForId(root, userId, old.id),
    ],
    options,
  )
  if (!journal.ok) return journal

  const writtenNew = await writeEntry(root, userId, candidate, {
    expectedUpdatedAt: null,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!writtenNew.ok) {
    await journal.journal.rollback()
    return fromWriteEntryFailure(writtenNew)
  }
  const index = await rebuildIndexForResolution(root, userId, options)

  const nextConflictFile = replaceConflict(file, conflict.id, {
    state: "keep_both",
    resolution: { chosen: "keep_both", by, at: nowTs },
  })
  const wroteConflict = await writeConflictFile(root, userId, nextConflictFile, options)
  if (!wroteConflict.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteConflict.message)
  }
  const nextProposal: Proposal = {
    ...proposal,
    state: "confirmed",
    decided_at: nowTs,
    decided_by: by,
  }
  const wroteProposal = await writeProposalRecord(root, userId, nextProposal, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!wroteProposal.ok) {
    await journal.journal.rollback()
    return fromProposalWriteFailure(wroteProposal.message)
  }

  await emitAudit(options, (base) =>
    buildCreateAuditEvent({
      ...base,
      entryId: writtenNew.entry.id,
      kind: writtenNew.entry.kind,
      scope: writtenNew.entry.scope,
      title: writtenNew.entry.title,
      body: writtenNew.entry.body,
      sourceType: writtenNew.entry.source.type,
    }),
  )
  await emitAudit(options, (base) =>
    buildConfirmAuditEvent({
      ...base,
      proposalId: proposal.id,
      action: proposal.action.toUpperCase(),
      kind: candidate.kind,
      scope: candidate.scope,
      targetEntryId: old.id,
      entryId: candidate.id,
    }),
  )
  return {
    ok: true,
    conflict_id: conflict.id,
    state: "keep_both",
    entry_id: candidate.id,
    index_stale: index.index_stale,
    ...(index.warning !== undefined ? { warning: index.warning } : {}),
  }
}

export async function resolveConflict(
  root: string,
  userId: string,
  conflictId: string,
  input: ResolveConflictInput,
  options: ConflictServiceOptions = {},
): Promise<ResolveConflictResult> {
  return withProposalMutationLock(root, userId, async () => {
    if (!isConflictId(conflictId)) return domainFailure("not_found", "未找到这条冲突记录")
    const rawChoice = input.choice
    if (rawChoice === undefined || rawChoice === "") {
      return domainFailure("bad_request", "缺少冲突处理选项", { field: "choice" })
    }
    if (typeof rawChoice !== "string" || !isConflictChoice(rawChoice)) {
      return domainFailure("bad_request", "冲突处理选项不合法", { field: "choice" })
    }
    const choice = rawChoice
    const fileRead = await readConflictFile(root, userId, options)
    if (!fileRead.ok) return fileRead
    const conflict = fileRead.file.conflicts.find((item) => item.id === conflictId)
    if (conflict === undefined) return domainFailure("not_found", "未找到这条冲突记录")
    if (conflict.state !== "open") {
      return domainFailure("invalid_state", "这条冲突已处理，不能重复处理")
    }

    let scopeOverride: string | undefined
    if (input.scope !== undefined && (choice === "new_replaces_old" || choice === "keep_both")) {
      if (typeof input.scope !== "string" || !isValidScope(input.scope)) {
        return domainFailure("invalid_scope", "适用范围不可用", { field: "scope" })
      }
      scopeOverride = input.scope
    }

    const proposalRead = await readProposalRecord(root, userId, conflict.proposal_id, {
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!proposalRead.ok) {
      if (proposalRead.code === "not_found") {
        return domainFailure("not_found", proposalRead.message)
      }
      return domainFailure("read_failed", proposalRead.message)
    }
    const proposal = proposalRead.proposal
    const by = decidedByOf(options)
    const nowTs = timestampOf(options)

    if (choice === "keep_old") {
      return resolveKeepOld(root, userId, conflict, fileRead.file, proposal, by, nowTs, options)
    }
    if (choice === "defer") {
      return resolveDefer(root, userId, conflict, fileRead.file, proposal, by, nowTs, options)
    }
    if (choice === "new_replaces_old") {
      return resolveNewReplacesOld(
        root,
        userId,
        conflict,
        fileRead.file,
        proposal,
        by,
        nowTs,
        scopeOverride,
        options,
      )
    }
    return resolveKeepBoth(
      root,
      userId,
      conflict,
      fileRead.file,
      proposal,
      by,
      nowTs,
      scopeOverride,
      options,
    )
  })
}
