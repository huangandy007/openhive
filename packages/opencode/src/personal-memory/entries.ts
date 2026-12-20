/**
 * 027 · 个人记忆条目生命周期（C-STORAGE-2..5，FR-004..009 / FR-022 / FR-023 / FR-051）。
 *
 * - 条目真相是 Markdown 文件；每次成功写入后重建 `_index.json` 并 bump version
 *   （索引失败只标 `index_stale: true`，不推翻已落盘的条目）。
 * - 校验复用 `frontmatter.ts` 的 `validateEntry`（错误码与文案单一出处，C-STORAGE-5）。
 * - 写入期常驻预算与索引快照共用 `resident-usage.ts` 的唯一计算
 *   （全量 active 常驻条目、所有作用域；超限拒绝新增/扩大，缩小/降级/停用/删除始终允许）。
 * - 本文件只做领域编排：校验、预算、乐观并发、文件移动与回滚、审计挂接（审计不阻断业务）。
 */

import { randomUUID } from "node:crypto"
import {
  buildCreateAuditEvent,
  buildDeleteAuditEvent,
  buildDisableAuditEvent,
  buildUpdateAuditEvent,
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditActor,
  type PersonalMemoryAuditEvent,
  type PersonalMemoryAuditOptions,
  type PersonalMemoryUpdateChangeType,
} from "./audit-adapter"
import {
  KIND_DIRECTORIES,
  KIND_IDS,
  isRuleKind,
  personalMemoryConfig,
  type PersonalMemoryConfig,
} from "./constants"
import {
  formatUtcTimestamp,
  normalizeEntry,
  validateEntry,
  type FrontmatterErrorCode,
} from "./frontmatter"
import { checkWriteNonFactGate } from "./gates"
import { NON_FACT_BLOCKED_MESSAGE } from "./proposal-store"
import { rebuildIndex, removeIndexStats, type IndexStoreOptions } from "./index-store"
import {
  archiveEntryPath,
  entryPath,
  isEntryId,
  personalMemoryPaths,
} from "./paths"
import {
  computeResidentUsage,
  renderResidentSection,
  type ResidentConfig,
} from "./resident-usage"
import {
  readEntry,
  resolveStorageDeps,
  scanEntries,
  writeEntry,
  withPathLock,
  type LogFn,
  type StorageDeps,
  type WriteEntryResult,
} from "./storage"
import type {
  Confidence,
  Entry,
  EntrySource,
  PersonalMemoryScope,
  UsageSummary,
} from "./types"

export { computeResidentUsage, renderResidentSection } from "./resident-usage"

export type EntryErrorCode =
  | FrontmatterErrorCode
  | "non_fact_blocked"
  | "conflict"
  | "not_found"
  | "invalid_state"
  | "confirm_required"
  | "rules_budget_exceeded"
  | "protected_entry"
  | "read_failed"
  | "write_failed"

export interface EntryMutationSuccess {
  readonly ok: true
  readonly entry: Entry
  readonly index_stale: boolean
  readonly warning?: string
  readonly superseded_entry_id?: string
}

export interface EntryMutationFailure {
  readonly ok: false
  readonly code: EntryErrorCode
  readonly message: string
  readonly field?: string
  readonly current_updated_at?: string | null
  readonly usage?: UsageSummary
}

export type EntryMutationResult = EntryMutationSuccess | EntryMutationFailure

export interface EntryServiceOptions {
  readonly now?: () => Date
  readonly deps?: StorageDeps
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
  /** 调用来源：`user`（本人显式操作，默认）/ `system`（系统自动路径，受守卫约束）。 */
  readonly origin?: "user" | "system"
  /** 可选审计挂接：写入成功后尽力记审计，失败 catch + warn 不阻断业务。 */
  readonly audit?: PersonalMemoryAuditOptions
  /** 当前项目/会话已知专名（只做本地确定性比对，不入库、不回显）。 */
  readonly knownNames?: readonly string[]
}

export interface CreateEntryInput {
  readonly kind: string
  readonly scope: string
  readonly title: string
  readonly body: string
  readonly review_at?: string | null
  readonly source?: EntrySource
  readonly confidence?: Confidence
  readonly confirmed_by?: string | null
  readonly confirmed_at?: string | null
  readonly id?: string
}

export interface UpdateEntryInput {
  readonly title?: string
  readonly body?: string
  readonly kind?: string
  readonly scope?: string
  readonly review_at?: string | null
  readonly expected_updated_at: string
}

export interface RescopeEntryInput {
  readonly kind?: string
  readonly scope?: string
  readonly expected_updated_at: string
}

export interface DisableEntryInput {
  readonly reason?: string
  readonly expected_updated_at?: string
}

export interface EnableEntryInput {
  readonly expected_updated_at?: string
}

export interface DeleteEntryInput {
  readonly hard?: boolean
  readonly confirm?: boolean
  readonly expected_updated_at?: string
}

export interface RestoreEntryInput {
  readonly expected_updated_at?: string
}

export interface CorrectEntryInput {
  readonly title: string
  readonly body: string
  readonly kind?: string
  readonly scope?: string
  readonly review_at?: string | null
  readonly source?: EntrySource
  readonly confirmed_by?: string | null
  readonly confirmed_at?: string | null
  readonly id?: string
  readonly expected_updated_at: string
  /** 审计 change_type：默认 `correct`；REFINE 确认等精炼路径可传 `refine`。 */
  readonly changeType?: "correct" | "refine"
}

export const RESIDENT_BUDGET_EXCEEDED_MESSAGE =
  "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许"

export const PROTECTED_ENTRY_MESSAGE = "该条目受保护，系统不能自动停用或改动，请本人操作"

const NOT_FOUND_MESSAGE = "未找到这条记忆"
const CONFLICT_MESSAGE = "这条记忆已被修改，请刷新后再试"
const MISSING_EXPECTED_MESSAGE = "缺少更新时间，请刷新后再试"
const MOVE_FAILED_MESSAGE = "写入文件失败，请稍后再试"

interface AuditBase {
  readonly actor: PersonalMemoryAuditActor
  readonly occurredAt?: number
}

function auditBaseOf(options: EntryServiceOptions): AuditBase | undefined {
  const audit = options.audit
  if (audit === undefined) return undefined
  const occurredAt =
    audit.occurredAt ??
    (options.now !== undefined ? Math.floor(options.now().getTime() / 1000) : undefined)
  return {
    actor: audit.actor,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  }
}

async function emitAudit(
  options: EntryServiceOptions,
  build: (base: AuditBase) => PersonalMemoryAuditEvent,
): Promise<void> {
  const audit = options.audit
  const base = auditBaseOf(options)
  if (audit === undefined || base === undefined) return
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

/** 系统自动路径守卫：受保护条目（全局铁律 / 手填来源）一律拒绝并留 denied 审计，改用本人显式操作。 */
async function guardSystemMutation(
  entry: Pick<Entry, "kind" | "scope" | "source">,
  options: EntryServiceOptions,
  deniedAudit?: (base: AuditBase) => PersonalMemoryAuditEvent,
): Promise<EntryMutationFailure | null> {
  if (options.origin !== "system" || systemMayMutateEntry(entry)) return null
  if (deniedAudit !== undefined) await emitAudit(options, deniedAudit)
  return failure("protected_entry", PROTECTED_ENTRY_MESSAGE)
}

function updateChangeType(input: UpdateEntryInput): PersonalMemoryUpdateChangeType {
  const scopeOnly =
    (input.kind !== undefined || input.scope !== undefined) &&
    input.title === undefined &&
    input.body === undefined &&
    input.review_at === undefined
  return scopeOnly ? "rescope" : "edit"
}

/** 全局铁律与用户手填条目：系统永不自动停用 / 删除 / 改动，只能本人显式操作。 */
export function isProtectedEntry(entry: Pick<Entry, "kind" | "scope" | "source">): boolean {
  return (entry.kind === "iron_rule" && entry.scope === "global") || entry.source.type === "manual"
}

export function systemMayMutateEntry(entry: Pick<Entry, "kind" | "scope" | "source">): boolean {
  return !isProtectedEntry(entry)
}

/** 作用域可适用范围序：项目 < 场景 < 全局（数值越大范围越窄；`isScopeWidened` 以新值更小判定扩大）。 */
function scopeSpecificity(scope: string): number {
  if (scope.startsWith("project:")) return 3
  if (scope.startsWith("scenario:")) return 2
  return 1
}

/** 新作用域是否比旧作用域更宽（例：project → scenario/global、scenario → global）。 */
export function isScopeWidened(oldScope: string, newScope: string): boolean {
  return scopeSpecificity(newScope) < scopeSpecificity(oldScope)
}

export interface ResidentBudgetInput {
  readonly before: readonly Entry[]
  readonly after: readonly Entry[]
  readonly config: ResidentConfig
  /** `add`：新增/启用/找回（只能在上限内通过）；`replace`：编辑/更正（不增反降且未扩大范围时允许）。 */
  readonly mode: "add" | "replace"
  readonly scopeWidened?: boolean
}

export interface ResidentBudgetDecision {
  readonly ok: boolean
  /** 写入后的全量 active 常驻使用量（超限时也返回，供接口附 usage）。 */
  readonly usage: UsageSummary
}

/**
 * 内容足迹：把所有条目作用域归一为 global 后按渲染契约计字，用于比较「仅作用域调整」之外
 * 的条目内容增减（降级作用域导致的组标题变化不算内容增长）。
 */
function contentFootprint(entries: readonly Entry[], config: ResidentConfig): number {
  const normalized = entries.map((entry) => ({ ...entry, scope: "global" as const }))
  return computeResidentUsage(normalized, config).rules_chars
}

/**
 * 写入期常驻预算唯一判定函数（C-STORAGE-5 / data-model §5）：
 * 写入后渲染字数或条数超出上限即拒绝；`replace` 模式下若未扩大作用域、条数未增、
 * 内容足迹未增（编辑缩小 / 降级作用域 / 同长度修订）则允许。
 */
export function checkResidentBudget(input: ResidentBudgetInput): ResidentBudgetDecision {
  const before = computeResidentUsage(input.before, input.config)
  const after = computeResidentUsage(input.after, input.config)
  const exceeds =
    after.rules_chars > after.rules_budget_chars || after.rules_count > after.rules_budget_count
  if (!exceeds) return { ok: true, usage: after }
  if (input.mode === "replace" && input.scopeWidened !== true) {
    const beforeContent = contentFootprint(input.before, input.config)
    const afterContent = contentFootprint(input.after, input.config)
    if (after.rules_count <= before.rules_count && afterContent <= beforeContent) {
      return { ok: true, usage: after }
    }
  }
  return { ok: false, usage: after }
}

function generateEntryId(): string {
  return `pm_${randomUUID().replace(/-/g, "").slice(0, 12)}`
}

function entriesLockKey(root: string, userId: string): string {
  return `${personalMemoryPaths(root, userId).root}::entries`
}

function withEntriesLock<T>(root: string, userId: string, task: () => Promise<T>): Promise<T> {
  return withPathLock(entriesLockKey(root, userId), task)
}

/** 供冲突处理等跨模块编排持有条目写锁（与 entries 写入同一把锁，避免并发改写被覆盖）。 */
export function withEntriesMutationLock<T>(
  root: string,
  userId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withEntriesLock(root, userId, task)
}

function storeOptions(options: EntryServiceOptions): IndexStoreOptions {
  return {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
}

function configOf(options: EntryServiceOptions): PersonalMemoryConfig {
  return options.config ?? personalMemoryConfig(options.env ?? process.env)
}

function failure(
  code: EntryErrorCode,
  message: string,
  extra: Partial<EntryMutationFailure> = {},
): EntryMutationFailure {
  return { ok: false, code, message, ...extra }
}

function fromValidationError(
  error: NonNullable<ReturnType<typeof validateEntry>>,
): EntryMutationFailure {
  return failure(error.code, error.message, error.field !== undefined ? { field: error.field } : {})
}

/** 手动写入（create/update/correct）的统一写入前非事实确定性扫描（#004-09 副作用之前）。 */
async function checkEntryWriteGate(
  candidate: Entry,
  options: EntryServiceOptions,
): Promise<EntryMutationFailure | null> {
  const result = await checkWriteNonFactGate({
    title: candidate.title,
    body: candidate.body,
    ...(options.knownNames !== undefined ? { knownNames: options.knownNames } : {}),
  })
  if (result.nonFact !== "blocked") return null
  return failure("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
}

function fromWriteFailure(result: Extract<WriteEntryResult, { ok: false }>): EntryMutationFailure {
  if (result.code === "conflict") {
    return failure("conflict", result.message, { current_updated_at: result.currentUpdatedAt })
  }
  return failure(
    result.code,
    result.message,
    "field" in result && result.field !== undefined ? { field: result.field } : {},
  )
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function refreshIndex(
  root: string,
  userId: string,
  options: EntryServiceOptions,
): Promise<{ index_stale: boolean; warning?: string }> {
  const rebuilt = await rebuildIndex(root, userId, storeOptions(options))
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

function timestampOf(now: (() => Date) | undefined): string {
  return formatUtcTimestamp((now ?? (() => new Date()))())
}

interface LocatedEntry {
  readonly entry: Entry
  readonly archived: boolean
}

type LocateResult =
  | { readonly ok: true; readonly located: LocatedEntry }
  | { readonly ok: false; readonly failure: EntryMutationFailure }

async function locateEntry(
  root: string,
  userId: string,
  entryId: string,
  options: EntryServiceOptions,
): Promise<LocateResult> {
  if (!isEntryId(entryId)) return { ok: false, failure: failure("not_found", NOT_FOUND_MESSAGE) }
  for (const archived of [false, true]) {
    for (const kind of KIND_IDS) {
      const result = await readEntry(root, userId, kind, entryId, {
        archived,
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
      })
      if (result.status === "ok") {
        return { ok: true, located: { entry: result.entry, archived } }
      }
      if (result.status === "read_failed") {
        return { ok: false, failure: failure("read_failed", result.message) }
      }
    }
  }
  return { ok: false, failure: failure("not_found", NOT_FOUND_MESSAGE) }
}

type LoadActiveResult =
  | { readonly ok: true; readonly entries: readonly Entry[] }
  | { readonly ok: false; readonly failure: EntryMutationFailure }

async function loadActiveEntries(
  root: string,
  userId: string,
  options: EntryServiceOptions,
): Promise<LoadActiveResult> {
  const scan = await scanEntries(root, userId, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (scan.status === "read_failed") {
    return { ok: false, failure: failure("read_failed", scan.message) }
  }
  if (scan.status === "empty") return { ok: true, entries: [] }
  return {
    ok: true,
    entries: scan.entries.filter((item) => !item.archived).map((item) => item.entry),
  }
}

function checkExpectedUpdatedAt(
  entry: Entry,
  expected: string | undefined | null,
  required: boolean,
): EntryMutationFailure | null {
  if (expected === undefined || expected === null) {
    return required ? failure("bad_request", MISSING_EXPECTED_MESSAGE) : null
  }
  if (typeof expected !== "string") return failure("bad_request", MISSING_EXPECTED_MESSAGE)
  if (expected !== entry.updated_at) {
    return failure("conflict", CONFLICT_MESSAGE, { current_updated_at: entry.updated_at })
  }
  return null
}

function replaceEntry(
  entries: readonly Entry[],
  entryId: string,
  replacement: Entry,
): Entry[] {
  let found = false
  const next = entries.map((entry) => {
    if (entry.id !== entryId) return entry
    found = true
    return replacement
  })
  if (!found) next.push(replacement)
  return next
}

interface MoveEntryInput {
  readonly root: string
  readonly userId: string
  readonly sourceEntry: Entry
  readonly targetEntry: Entry
  readonly fromArchived: boolean
  readonly toArchived: boolean
  readonly options: EntryServiceOptions
}

type MoveEntryResult =
  | { readonly ok: true; readonly entry: Entry }
  | { readonly ok: false; readonly failure: EntryMutationFailure }

/**
 * 跨位置移动条目：先把目标新版本写到新位置（不覆盖已有文件），成功后删除旧位置；
 * 删除旧位置失败时回滚新位置，旧位置保持原样。条目内容与路径由调用方计算。
 */
async function moveEntryFile(input: MoveEntryInput): Promise<MoveEntryResult> {
  const { root, userId, sourceEntry, targetEntry, options } = input
  const written = await writeEntry(root, userId, targetEntry, {
    expectedUpdatedAt: null,
    archived: input.toArchived,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  if (!written.ok) return { ok: false, failure: fromWriteFailure(written) }

  const sourcePath = input.fromArchived
    ? archiveEntryPath(root, userId, sourceEntry.kind, sourceEntry.id)
    : entryPath(root, userId, sourceEntry.kind, sourceEntry.id)
  const targetPath = input.toArchived
    ? archiveEntryPath(root, userId, targetEntry.kind, targetEntry.id)
    : entryPath(root, userId, targetEntry.kind, targetEntry.id)
  if (sourcePath === targetPath) return { ok: true, entry: written.entry }

  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  try {
    await d.removeFile(sourcePath)
  } catch (error) {
    log(`[personal-memory] 删除旧位置条目失败，回滚新位置 (move_rollback)：${errorMessageOf(error)}`)
    try {
      await d.removeFile(targetPath)
    } catch (cleanupError) {
      log(`[personal-memory] 回滚新位置失败 (rollback_cleanup)：${errorMessageOf(cleanupError)}`)
    }
    return { ok: false, failure: failure("write_failed", MOVE_FAILED_MESSAGE) }
  }
  return { ok: true, entry: written.entry }
}

export async function createEntry(
  root: string,
  userId: string,
  input: CreateEntryInput,
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      id: input.id ?? generateEntryId(),
      kind: input.kind as Entry["kind"],
      scope: input.scope as PersonalMemoryScope,
      status: "active",
      title: input.title,
      body: input.body,
      source: input.source ?? { type: "manual", ref: userId },
      confidence: input.confidence ?? "CONFIRMED",
      confirmed_by: input.confirmed_by !== undefined ? input.confirmed_by : userId,
      confirmed_at: input.confirmed_at !== undefined ? input.confirmed_at : nowTs,
      created_at: nowTs,
      updated_at: nowTs,
      supersedes: null,
      superseded_by: null,
      review_at: input.review_at ?? null,
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)
    const gateFailure = await checkEntryWriteGate(candidate, options)
    if (gateFailure !== null) return gateFailure

    if (candidate.status === "active" && isRuleKind(candidate.kind)) {
      const loaded = await loadActiveEntries(root, userId, options)
      if (!loaded.ok) return loaded.failure
      const decision = checkResidentBudget({
        before: loaded.entries,
        after: [...loaded.entries, candidate],
        config: configOf(options),
        mode: "add",
      })
      if (!decision.ok) {
        return failure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
          usage: decision.usage,
        })
      }
    }

    const written = await writeEntry(root, userId, candidate, {
      expectedUpdatedAt: null,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!written.ok) return fromWriteFailure(written)

    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildCreateAuditEvent({
        ...base,
        entryId: written.entry.id,
        kind: written.entry.kind,
        scope: written.entry.scope,
        title: written.entry.title,
        body: written.entry.body,
        sourceType: written.entry.source.type,
      }),
    )
    return {
      ok: true,
      entry: written.entry,
      index_stale: index.index_stale,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}

export async function updateEntry(
  root: string,
  userId: string,
  entryId: string,
  input: UpdateEntryInput,
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        changeType: updateChangeType(input),
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    if (existing.archived || (existing.entry.status !== "active" && existing.entry.status !== "disabled")) {
      return failure("invalid_state", "这条记忆当前状态不支持编辑")
    }
    const expectedError = checkExpectedUpdatedAt(existing.entry, input.expected_updated_at, true)
    if (expectedError !== null) return expectedError

    const hasChange =
      input.title !== undefined ||
      input.body !== undefined ||
      input.kind !== undefined ||
      input.scope !== undefined ||
      input.review_at !== undefined
    if (!hasChange) return failure("bad_request", "没有需要修改的内容")

    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      ...existing.entry,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.kind !== undefined ? { kind: input.kind as Entry["kind"] } : {}),
      ...(input.scope !== undefined ? { scope: input.scope as PersonalMemoryScope } : {}),
      ...(input.review_at !== undefined ? { review_at: input.review_at } : {}),
      updated_at: nowTs,
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)
    const gateFailure = await checkEntryWriteGate(candidate, options)
    if (gateFailure !== null) return gateFailure

    if (isRuleKind(existing.entry.kind) || isRuleKind(candidate.kind)) {
      const loaded = await loadActiveEntries(root, userId, options)
      if (!loaded.ok) return loaded.failure
      const decision = checkResidentBudget({
        before: loaded.entries,
        after: replaceEntry(loaded.entries, existing.entry.id, candidate),
        config: configOf(options),
        mode: "replace",
        scopeWidened: isScopeWidened(existing.entry.scope, candidate.scope),
      })
      if (!decision.ok) {
        return failure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
          usage: decision.usage,
        })
      }
    }

    const pathChanged =
      KIND_DIRECTORIES[existing.entry.kind] !== KIND_DIRECTORIES[candidate.kind]
    let updatedEntry: Entry
    if (pathChanged) {
      const moved = await moveEntryFile({
        root,
        userId,
        sourceEntry: existing.entry,
        targetEntry: candidate,
        fromArchived: false,
        toArchived: false,
        options,
      })
      if (!moved.ok) return moved.failure
      updatedEntry = moved.entry
    } else {
      const written = await writeEntry(root, userId, candidate, {
        expectedUpdatedAt: existing.entry.updated_at,
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
        ...(options.log !== undefined ? { log: options.log } : {}),
      })
      if (!written.ok) return fromWriteFailure(written)
      updatedEntry = written.entry
    }

    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: updatedEntry.id,
        kind: updatedEntry.kind,
        scope: updatedEntry.scope,
        changeType: updateChangeType(input),
      }),
    )
    return {
      ok: true,
      entry: updatedEntry,
      index_stale: index.index_stale,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}

export async function rescopeEntry(
  root: string,
  userId: string,
  entryId: string,
  input: RescopeEntryInput,
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  if (input.kind === undefined && input.scope === undefined) {
    return failure("bad_request", "缺少要调整的作用域或类别")
  }
  return updateEntry(
    root,
    userId,
    entryId,
    {
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      expected_updated_at: input.expected_updated_at,
    },
    options,
  )
}

export async function disableEntry(
  root: string,
  userId: string,
  entryId: string,
  input: DisableEntryInput = {},
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildDisableAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        reason: input.reason ?? "system",
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    if (existing.archived) return failure("invalid_state", "已归档的记忆不能停用，请先找回")
    if (existing.entry.status !== "active") return failure("invalid_state", "只有生效中的记忆可以停用")
    const expectedError = checkExpectedUpdatedAt(
      existing.entry,
      input.expected_updated_at,
      false,
    )
    if (expectedError !== null) return expectedError

    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      ...existing.entry,
      status: "disabled",
      disable_reason: input.reason ?? "manual",
      updated_at: nowTs,
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)

    const written = await writeEntry(root, userId, candidate, {
      expectedUpdatedAt: existing.entry.updated_at,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!written.ok) return fromWriteFailure(written)

    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildDisableAuditEvent({
        ...base,
        entryId: written.entry.id,
        kind: written.entry.kind,
        scope: written.entry.scope,
        reason: input.reason ?? "manual",
      }),
    )
    return {
      ok: true,
      entry: written.entry,
      index_stale: index.index_stale,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}

export async function enableEntry(
  root: string,
  userId: string,
  entryId: string,
  input: EnableEntryInput = {},
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        changeType: "enable",
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    if (existing.archived) return failure("invalid_state", "已归档的记忆不能启用，请先找回")
    if (existing.entry.status !== "disabled") {
      return failure("invalid_state", "只有已停用的记忆可以启用")
    }
    const expectedError = checkExpectedUpdatedAt(
      existing.entry,
      input.expected_updated_at,
      false,
    )
    if (expectedError !== null) return expectedError

    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      id: existing.entry.id,
      kind: existing.entry.kind,
      scope: existing.entry.scope,
      status: "active",
      title: existing.entry.title,
      body: existing.entry.body,
      source: existing.entry.source,
      confidence: existing.entry.confidence,
      confirmed_by: existing.entry.confirmed_by,
      confirmed_at: existing.entry.confirmed_at,
      created_at: existing.entry.created_at,
      updated_at: nowTs,
      supersedes: existing.entry.supersedes,
      superseded_by: existing.entry.superseded_by,
      review_at: existing.entry.review_at,
      ...(existing.entry.extra !== undefined ? { extra: existing.entry.extra } : {}),
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)

    if (isRuleKind(candidate.kind)) {
      const loaded = await loadActiveEntries(root, userId, options)
      if (!loaded.ok) return loaded.failure
      const decision = checkResidentBudget({
        before: loaded.entries,
        after: replaceEntry(loaded.entries, existing.entry.id, candidate),
        config: configOf(options),
        mode: "add",
      })
      if (!decision.ok) {
        return failure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
          usage: decision.usage,
        })
      }
    }

    const written = await writeEntry(root, userId, candidate, {
      expectedUpdatedAt: existing.entry.updated_at,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!written.ok) return fromWriteFailure(written)

    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: written.entry.id,
        kind: written.entry.kind,
        scope: written.entry.scope,
        changeType: "enable",
      }),
    )
    return {
      ok: true,
      entry: written.entry,
      index_stale: index.index_stale,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}

export async function deleteEntry(
  root: string,
  userId: string,
  entryId: string,
  input: DeleteEntryInput = {},
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const hard = input.hard === true
    if (hard && input.confirm !== true) {
      return failure("confirm_required", "彻底删除需要二次确认")
    }
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildDeleteAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        mode: hard ? "hard" : "soft",
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    const expectedError = checkExpectedUpdatedAt(
      existing.entry,
      input.expected_updated_at,
      false,
    )
    if (expectedError !== null) return expectedError

    if (hard) {
      const d = resolveStorageDeps(options.deps)
      const log = options.log ?? d.log
      const targetPath = existing.archived
        ? archiveEntryPath(root, userId, existing.entry.kind, existing.entry.id)
        : entryPath(root, userId, existing.entry.kind, existing.entry.id)
      try {
        await d.removeFile(targetPath)
      } catch (error) {
        log(`[personal-memory] 彻底删除条目文件失败：${errorMessageOf(error)}`)
        return failure("write_failed", "删除条目文件失败，请稍后再试")
      }
      const index = await refreshIndex(root, userId, options)
      const stats = await removeIndexStats(root, userId, [existing.entry.id], storeOptions(options))
      await emitAudit(options, (base) =>
        buildDeleteAuditEvent({
          ...base,
          entryId: existing.entry.id,
          kind: existing.entry.kind,
          scope: existing.entry.scope,
          mode: "hard",
        }),
      )
      if (!stats.ok) {
        log(`[personal-memory] 清理索引统计失败（read_failed）：${stats.message}`)
        return {
          ok: true,
          entry: existing.entry,
          index_stale: true,
          warning: index.warning ?? stats.message,
        }
      }
      const warning = index.warning ?? stats.warning
      return {
        ok: true,
        entry: existing.entry,
        index_stale: index.index_stale || stats.index_stale,
        ...(warning !== undefined ? { warning } : {}),
      }
    }

    if (existing.archived) return failure("invalid_state", "这条记忆已在归档中")
    if (existing.entry.status !== "active" && existing.entry.status !== "disabled") {
      return failure("invalid_state", "这条记忆当前状态不支持删除")
    }
    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      ...existing.entry,
      status: "archived",
      updated_at: nowTs,
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)

    const moved = await moveEntryFile({
      root,
      userId,
      sourceEntry: existing.entry,
      targetEntry: candidate,
      fromArchived: false,
      toArchived: true,
      options,
    })
    if (!moved.ok) return moved.failure
    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildDeleteAuditEvent({
        ...base,
        entryId: moved.entry.id,
        kind: moved.entry.kind,
        scope: moved.entry.scope,
        mode: "soft",
      }),
    )
    return {
      ok: true,
      entry: moved.entry,
      index_stale: index.index_stale,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}

export async function restoreEntry(
  root: string,
  userId: string,
  entryId: string,
  input: RestoreEntryInput = {},
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildDeleteAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        mode: "restore",
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    if (!existing.archived) return failure("invalid_state", "这条记忆不在归档中，无需找回")
    if (existing.entry.status !== "archived" && existing.entry.status !== "superseded") {
      return failure("invalid_state", "只有归档中的记忆可以找回")
    }
    const expectedError = checkExpectedUpdatedAt(
      existing.entry,
      input.expected_updated_at,
      false,
    )
    if (expectedError !== null) return expectedError

    let warning: string | undefined
    if (existing.entry.superseded_by !== null) {
      const target = await locateEntry(root, userId, existing.entry.superseded_by, options)
      if (!target.ok && target.failure.code === "read_failed") return target.failure
      if (target.ok && !target.located.archived && target.located.entry.status === "active") {
        warning = "superseded_by_active"
      }
    }

    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      id: existing.entry.id,
      kind: existing.entry.kind,
      scope: existing.entry.scope,
      status: "active",
      title: existing.entry.title,
      body: existing.entry.body,
      source: existing.entry.source,
      confidence: existing.entry.confidence,
      confirmed_by: existing.entry.confirmed_by,
      confirmed_at: existing.entry.confirmed_at,
      created_at: existing.entry.created_at,
      updated_at: nowTs,
      supersedes: existing.entry.supersedes,
      superseded_by: null,
      review_at: existing.entry.review_at,
      ...(existing.entry.extra !== undefined ? { extra: existing.entry.extra } : {}),
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)

    if (isRuleKind(candidate.kind)) {
      const loaded = await loadActiveEntries(root, userId, options)
      if (!loaded.ok) return loaded.failure
      const decision = checkResidentBudget({
        before: loaded.entries,
        after: [...loaded.entries, candidate],
        config: configOf(options),
        mode: "add",
      })
      if (!decision.ok) {
        return failure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
          usage: decision.usage,
        })
      }
    }

    const moved = await moveEntryFile({
      root,
      userId,
      sourceEntry: existing.entry,
      targetEntry: candidate,
      fromArchived: true,
      toArchived: false,
      options,
    })
    if (!moved.ok) return moved.failure
    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildDeleteAuditEvent({
        ...base,
        entryId: moved.entry.id,
        kind: moved.entry.kind,
        scope: moved.entry.scope,
        mode: "restore",
      }),
    )
    const notice = [warning, index.warning].filter((item): item is string => item !== undefined)
    return {
      ok: true,
      entry: moved.entry,
      index_stale: index.index_stale,
      ...(notice.length > 0 ? { warning: notice.join("；") } : {}),
    }
  })
}

/**
 * 更正/精炼：生成新条目（`supersedes` 指向旧条目），旧条目归档为 `superseded`
 * 且 `superseded_by` 指向新条目；任一步失败回滚已写文件，不留半条。
 */
export async function correctEntry(
  root: string,
  userId: string,
  entryId: string,
  input: CorrectEntryInput,
  options: EntryServiceOptions = {},
): Promise<EntryMutationResult> {
  return withEntriesLock(root, userId, async () => {
    const located = await locateEntry(root, userId, entryId, options)
    if (!located.ok) return located.failure
    const existing = located.located
    const guard = await guardSystemMutation(existing.entry, options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: existing.entry.id,
        kind: existing.entry.kind,
        scope: existing.entry.scope,
        changeType: input.changeType ?? "correct",
        result: "denied",
      }),
    )
    if (guard !== null) return guard
    if (existing.archived || existing.entry.status !== "active") {
      return failure("invalid_state", "只有生效中的记忆可以更正")
    }
    const expectedError = checkExpectedUpdatedAt(existing.entry, input.expected_updated_at, true)
    if (expectedError !== null) return expectedError

    const newId = input.id ?? generateEntryId()
    if (newId === existing.entry.id) {
      return failure("bad_request", "更正后的条目编号不能与旧条目相同")
    }

    const nowTs = timestampOf(options.now)
    const candidate = normalizeEntry({
      id: newId,
      kind: (input.kind ?? existing.entry.kind) as Entry["kind"],
      scope: (input.scope ?? existing.entry.scope) as PersonalMemoryScope,
      status: "active",
      title: input.title,
      body: input.body,
      source: input.source ?? { type: "manual", ref: userId },
      confidence: "CONFIRMED",
      confirmed_by: input.confirmed_by !== undefined ? input.confirmed_by : userId,
      confirmed_at: input.confirmed_at !== undefined ? input.confirmed_at : nowTs,
      created_at: nowTs,
      updated_at: nowTs,
      supersedes: existing.entry.id,
      superseded_by: null,
      review_at: input.review_at !== undefined ? input.review_at : existing.entry.review_at,
    })
    const validation = validateEntry(candidate)
    if (validation !== null) return fromValidationError(validation)
    const gateFailure = await checkEntryWriteGate(candidate, options)
    if (gateFailure !== null) return gateFailure

    if (isRuleKind(existing.entry.kind) || isRuleKind(candidate.kind)) {
      const loaded = await loadActiveEntries(root, userId, options)
      if (!loaded.ok) return loaded.failure
      const decision = checkResidentBudget({
        before: loaded.entries,
        after: replaceEntry(loaded.entries, existing.entry.id, candidate),
        config: configOf(options),
        mode: "replace",
        scopeWidened: isScopeWidened(existing.entry.scope, candidate.scope),
      })
      if (!decision.ok) {
        return failure("rules_budget_exceeded", RESIDENT_BUDGET_EXCEEDED_MESSAGE, {
          usage: decision.usage,
        })
      }
    }

    const d = resolveStorageDeps(options.deps)
    const log = options.log ?? d.log
    const newActivePath = entryPath(root, userId, candidate.kind, candidate.id)
    const oldActivePath = entryPath(root, userId, existing.entry.kind, existing.entry.id)
    const oldArchivePath = archiveEntryPath(root, userId, existing.entry.kind, existing.entry.id)

    const writtenNew = await writeEntry(root, userId, candidate, {
      expectedUpdatedAt: null,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!writtenNew.ok) return fromWriteFailure(writtenNew)

    const archivedOld = normalizeEntry({
      ...existing.entry,
      status: "superseded",
      superseded_by: candidate.id,
      updated_at: nowTs,
    })
    const archivedValidation = validateEntry(archivedOld)
    if (archivedValidation !== null) {
      try {
        await d.removeFile(newActivePath)
      } catch (cleanupError) {
        log(`[personal-memory] 更正回滚新条目失败 (rollback_cleanup)：${errorMessageOf(cleanupError)}`)
      }
      return fromValidationError(archivedValidation)
    }
    const writtenArchive = await writeEntry(root, userId, archivedOld, {
      expectedUpdatedAt: null,
      archived: true,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    if (!writtenArchive.ok) {
      try {
        await d.removeFile(newActivePath)
      } catch (cleanupError) {
        log(`[personal-memory] 更正回滚新条目失败 (rollback_cleanup)：${errorMessageOf(cleanupError)}`)
      }
      return fromWriteFailure(writtenArchive)
    }

    try {
      await d.removeFile(oldActivePath)
    } catch (error) {
      log(`[personal-memory] 更正删除旧条目失败，回滚新旧文件 (correct_rollback)：${errorMessageOf(error)}`)
      try {
        await d.removeFile(newActivePath)
        await d.removeFile(oldArchivePath)
      } catch (cleanupError) {
        log(`[personal-memory] 更正回滚失败 (rollback_cleanup)：${errorMessageOf(cleanupError)}`)
      }
      return failure("write_failed", MOVE_FAILED_MESSAGE)
    }

    const index = await refreshIndex(root, userId, options)
    await emitAudit(options, (base) =>
      buildUpdateAuditEvent({
        ...base,
        entryId: writtenNew.entry.id,
        kind: writtenNew.entry.kind,
        scope: writtenNew.entry.scope,
        changeType: input.changeType ?? "correct",
        supersedes: existing.entry.id,
      }),
    )
    return {
      ok: true,
      entry: writtenNew.entry,
      index_stale: index.index_stale,
      superseded_entry_id: existing.entry.id,
      ...(index.warning !== undefined ? { warning: index.warning } : {}),
    }
  })
}
