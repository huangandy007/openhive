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
} from "./audit-adapter"
import { isPersonalMemoryKind, isRuleKind } from "./constants"
import {
  checkResidentBudget,
  isScopeWidened,
  RESIDENT_BUDGET_EXCEEDED_MESSAGE,
  withEntriesMutationLock,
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
  configOf,
  confirmedByOf,
  emitAudit,
  locateActiveEntry,
  storeOptionsFrom,
  timestampOf,
  type PersonalMemoryMutationOptions,
} from "./proposal-support"
import {
  atomicWriteFile,
  errorCodeOf,
  readEntry,
  resolveStorageDeps,
  scanEntries,
  writeEntry,
  type WriteEntryResult,
} from "./storage"
import {
  entryPathsForId,
  FileJournal,
  generateId,
  withProposalMutationLock,
} from "./transaction"
import type {
  Conflict,
  ConflictFile,
  ConflictResolution,
  ConflictState,
  Entry,
  Proposal,
} from "./types"

export const CONFLICT_ID_PATTERN = /^cf_[a-z0-9]{12}$/
export const CONFLICT_CHOICES = ["new_replaces_old", "keep_old", "keep_both", "defer"] as const
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number]

export interface ConflictServiceOptions extends PersonalMemoryMutationOptions {}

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

/** 冲突记录形状单一出处（供读取与导入校验共用）。 */
export function isValidConflictRecord(value: unknown): value is Conflict {
  return isValidConflictShape(value)
}

function isValidConflictShape(value: unknown): value is Conflict {
  if (!isPlainRecord(value)) return false
  if (typeof value.id !== "string" || !isConflictId(value.id)) return false
  if (typeof value.proposal_id !== "string" || typeof value.target_entry_id !== "string") return false
  if (typeof value.kind !== "string" || typeof value.scope !== "string") return false
  if (value.old_kind !== undefined && (typeof value.old_kind !== "string" || !isPersonalMemoryKind(value.old_kind))) {
    return false
  }
  if (value.old_scope !== undefined && (typeof value.old_scope !== "string" || !isValidScope(value.old_scope))) {
    return false
  }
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
  const conflicts: Conflict[] = []
  for (const item of parsed.conflicts) {
    if (!isValidConflictShape(item)) return domainFailure("read_failed", "冲突记录损坏")
    conflicts.push(item)
  }
  return {
    ok: true,
    file: { version: parsed.version, conflicts },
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
      log("[personal-memory] 读取索引统计失败，引用次数按 0 处理", {
        error_code: errorCodeOf(error) ?? "unknown",
      })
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

function locateConflictTarget(
  root: string,
  userId: string,
  entryId: string | null,
  options: ConflictServiceOptions,
) {
  return locateActiveEntry(root, userId, entryId, options, {
    unknownId: "not_found",
    unknownIdMessage: "未找到这条记忆",
    inactiveMessage: "旧条目当前状态不支持该处理",
    notFoundMessage: "未找到这条记忆",
  })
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
    log("[personal-memory] 索引重建失败，条目已写入", { error_code: rebuilt.code })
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
  const located = await locateConflictTarget(root, userId, targetId, options)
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
    old_kind: target.kind,
    old_scope: target.scope,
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

/**
 * `new_replaces_old` 与 `keep_both` 的共享落盘流程（#002-06 单一出处）：
 * 相同部分（定位旧条目、校验新条目、预算、日志快照、写新条目/索引/冲突/提议、审计）只写一次，
 * 差异仅在是否取代旧条目（归档旧版 + 复核 updated_at 后删除活跃文件 + update(refine) 审计）。
 */
async function resolveReplacement(
  root: string,
  userId: string,
  conflict: Conflict,
  file: ConflictFile,
  proposal: Proposal,
  by: string,
  nowTs: string,
  scopeOverride: string | undefined,
  replaceOld: boolean,
  options: ConflictServiceOptions,
): Promise<ResolveConflictResult> {
  const located = await locateConflictTarget(root, userId, conflict.target_entry_id, options)
  if (!located.ok) return located
  const old = located.entry
  const newId = options.newEntryId ?? generateId("pm", options.deps)
  if (!isEntryId(newId)) return domainFailure("invalid_id", "条目编号不合法", { field: "id" })
  if (newId === old.id) {
    return domainFailure("bad_request", "新条目编号不能与旧条目相同")
  }
  const newScope = scopeOverride ?? conflict.scope
  if (!isValidScope(newScope)) {
    return domainFailure("invalid_scope", "适用范围不可用", { field: "scope" })
  }
  const candidate = normalizeEntry({
    id: newId,
    kind: conflict.kind,
    scope: newScope,
    status: "active",
    title: conflict.title_new,
    body: conflict.body_new_snapshot,
    source: proposal.source,
    confidence: "CONFIRMED",
    confirmed_by: by,
    confirmed_at: nowTs,
    created_at: nowTs,
    updated_at: nowTs,
    supersedes: replaceOld ? old.id : null,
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
  let archivedOld: Entry | null = null
  if (replaceOld) {
    const archived = normalizeEntry({
      ...old,
      status: "superseded",
      superseded_by: newId,
      updated_at: nowTs,
    })
    const archivedError = validateEntry(archived)
    if (archivedError !== null) {
      return domainFailure(
        archivedError.code,
        archivedError.message,
        archivedError.field !== undefined ? { field: archivedError.field } : {},
      )
    }
    archivedOld = archived
  }
  if (replaceOld ? isRuleKind(old.kind) || isRuleKind(candidate.kind) : isRuleKind(candidate.kind)) {
    const loaded = await loadActiveEntriesForBudget(root, userId, options)
    if (!loaded.ok) return loaded
    const decision = checkResidentBudget({
      before: loaded.entries,
      after: replaceOld
        ? replaceActiveEntry(loaded.entries, old.id, candidate)
        : [...loaded.entries, candidate],
      config: configOf(options),
      mode: replaceOld ? "replace" : "add",
      ...(replaceOld ? { scopeWidened: isScopeWidened(old.scope, candidate.scope) } : {}),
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
  if (replaceOld && archivedOld !== null) {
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
    // 写入归档期间可能已有并发改写落盘：删除活跃旧条目之前重读核对 updated_at，绝不无条件 remove。
    const recheck = await readEntry(
      root,
      userId,
      old.kind,
      old.id,
      options.deps !== undefined ? { deps: options.deps } : {},
    )
    if (recheck.status === "read_failed") {
      await journal.journal.rollback()
      return domainFailure("read_failed", recheck.message)
    }
    if (recheck.status !== "ok" || recheck.entry.updated_at !== old.updated_at) {
      const currentUpdatedAt = recheck.status === "ok" ? recheck.entry.updated_at : null
      await journal.journal.rollback()
      return domainFailure("conflict", "这条记忆已被修改，请刷新后再试", {
        current_updated_at: currentUpdatedAt,
      })
    }
    const d = resolveStorageDeps(options.deps)
    const log = options.log ?? d.log
    try {
      await d.removeFile(entryPath(root, userId, old.kind, old.id))
    } catch (error) {
      log("[personal-memory] 冲突新替旧删除旧条目失败，回滚 (conflict_rollback)", {
        error_code: errorCodeOf(error) ?? "unknown",
      })
      await journal.journal.rollback()
      return domainFailure("write_failed", "写入文件失败，请稍后再试")
    }
  }
  const index = await rebuildIndexForResolution(root, userId, options)

  const nextConflictFile = replaceConflict(file, conflict.id, {
    state: replaceOld ? "new_replaces_old" : "keep_both",
    resolution: replaceOld
      ? { chosen: "new_replaces_old", by, at: nowTs, archived_entry_id: old.id }
      : { chosen: "keep_both", by, at: nowTs },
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
  if (replaceOld) {
    await emitAudit(options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: old.id,
        kind: old.kind,
        scope: old.scope,
        changeType: "refine",
      }),
    )
  }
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
    state: replaceOld ? "new_replaces_old" : "keep_both",
    entry_id: candidate.id,
    ...(replaceOld ? { archived_entry_id: old.id } : {}),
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
  return withProposalMutationLock(root, userId, () =>
    withEntriesMutationLock(root, userId, async () => {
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
      const by = confirmedByOf(options, userId)
      const nowTs = timestampOf(options)

      if (choice === "keep_old") {
        return resolveKeepOld(root, userId, conflict, fileRead.file, proposal, by, nowTs, options)
      }
      if (choice === "defer") {
        return resolveDefer(root, userId, conflict, fileRead.file, proposal, by, nowTs, options)
      }
      return resolveReplacement(
        root,
        userId,
        conflict,
        fileRead.file,
        proposal,
        by,
        nowTs,
        scopeOverride,
        choice === "new_replaces_old",
        options,
      )
    }),
  )
}
