/**
 * 027 · 个人记忆 HTTP 客户端（T008 / C-API-1..3）。
 *
 * 与其他 openhive 客户端一致的三态结果：
 * - `ok`：2xx 且 `{ok:true, ...}` 形状严格通过解析；
 * - `rejected`：业务拒绝（4xx 或 `{ok:false, code, error}`），带 `code`/`error`（可能带 `usage`）；
 * - `failed`：网络失败、超时、5xx、非 JSON、形状漂移（严格解析，不猜默认值）。
 *
 * `send` 可注入：测试一律传替身，不触真实网络。默认发送用 `AbortController` 在 10 秒后中止。
 * 路径、方法与请求体均由本文件集中维护；测试以字面量断言，避免自己比自己（`#003-05`）。
 */

import { API_COPY } from "./memory-copy"

export const PREFIX = "/openhive/personal-memory"

/** 客户端超时（C-API 约定 10 秒）。 */
export const TIMEOUT_MS = 10_000

/** 规矩类（常驻）按界面顺序：人设 / 行为准则 / 铁律 / 我的偏好 / 习惯。 */
export const RESIDENT_KINDS = ["persona", "conduct", "iron_rule", "preference", "habit"] as const
/** 资料类（按需检索）按界面顺序：经验 / 做事流程 / 知识 / 方法。 */
export const LIBRARY_KINDS = ["experience", "procedure", "knowledge", "method"] as const
export const KIND_IDS = [...RESIDENT_KINDS, ...LIBRARY_KINDS] as const

export type MemoryKind = (typeof KIND_IDS)[number]
export type ResidentKind = (typeof RESIDENT_KINDS)[number]
export type LibraryKind = (typeof LIBRARY_KINDS)[number]

const STATES = ["ok", "empty"] as const
const ENTRY_STATUSES = ["active", "disabled", "superseded", "archived"] as const
const SOURCE_TYPES = ["manual", "conversation", "project"] as const
const CONFIDENCES = ["CONFIRMED", "INFERRED"] as const
const PROPOSAL_ACTIONS = ["create", "corroborate", "refine", "correct"] as const
const PROPOSAL_STATES = ["pending", "confirmed", "rejected", "deferred"] as const
const RESOLVE_STATES = ["new_replaces_old", "keep_old", "keep_both", "deferred"] as const
const SCOPE_PATTERN = /^(global|scenario:\S.*|project:\S.*)$/

/** FR-008：长度上限。常驻（规矩类）短，资料类长。 */
export const KIND_LIMITS: Readonly<Record<MemoryKind, { readonly title: number; readonly body: number }>> = {
  persona: { title: 30, body: 150 },
  conduct: { title: 30, body: 150 },
  iron_rule: { title: 30, body: 150 },
  preference: { title: 30, body: 150 },
  habit: { title: 30, body: 150 },
  experience: { title: 50, body: 2000 },
  procedure: { title: 50, body: 2000 },
  knowledge: { title: 50, body: 2000 },
  method: { title: 50, body: 2000 },
}

export function isResidentKind(kind: MemoryKind): kind is ResidentKind {
  return RESIDENT_KINDS.some((item) => item === kind)
}

export type MemoryScope = string

export interface MemoryUsage {
  readonly rulesChars: number
  readonly rulesCount: number
  readonly rulesBudgetChars: number
  readonly rulesBudgetCount: number
  readonly truncatedCount: number
  readonly scopeDistribution: {
    readonly global: number
    readonly scenario: number
    readonly project: number
  }
}

/**
 * 409 `rules_budget_exceeded` 响应里的 `usage`（服务端 `UsageSummary`）：
 * 只有 5 个字段，**没有** overview 的 `truncated_count` / `scope_distribution`。
 * 不复用 `MemoryUsage`，避免两种服务端形状互相冒充。
 */
export interface MemoryBudgetUsage {
  readonly rulesChars: number
  readonly rulesCount: number
  readonly rulesBudgetChars: number
  readonly rulesBudgetCount: number
  readonly rulesTruncatedCount: number
}

export interface MemoryOverview {
  readonly state: "ok" | "empty"
  readonly usage: MemoryUsage
  readonly pendingCount: number
  readonly deferredCount: number
  readonly conflictOpenCount: number
  readonly duplicateTitleCount: number
  readonly overdueReviewCount: number
  readonly firstRememberExplained: boolean
  readonly searchBudget: { readonly limit: number }
}

export interface MemoryAlerts {
  readonly pendingCount: number
}

export type EntryStatus = "active" | "disabled" | "superseded" | "archived"
export type EntrySourceType = "manual" | "conversation" | "project"

export interface MemoryEntryCard {
  readonly id: string
  readonly kind: MemoryKind
  readonly kindLabel: string
  readonly scope: MemoryScope
  readonly status: EntryStatus
  readonly title: string
  readonly excerpt: string
  readonly updatedAt: string
  readonly reviewAt: string | null
  readonly overdue: boolean
  readonly sourceType: EntrySourceType
  readonly sourceLabel: string
  readonly usageCount: number
  readonly loaded: boolean
  readonly supersedes: string | null
  readonly supersededBy: string | null
}

export interface MemoryEntryList {
  readonly entries: readonly MemoryEntryCard[]
  readonly total: number
}

export interface MemoryEntryDetail {
  readonly id: string
  readonly kind: MemoryKind
  readonly kindLabel: string
  readonly scope: MemoryScope
  readonly status: EntryStatus
  readonly title: string
  readonly body: string
  readonly source: { readonly type: EntrySourceType; readonly label: string }
  readonly confirmedAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly reviewAt: string | null
  readonly supersedes: string | null
  readonly supersededBy: string | null
  readonly confidence: "CONFIRMED" | "INFERRED"
  readonly usageCount: number
  readonly archiveMeta: unknown
}

export interface EntryQuery {
  readonly group?: "rules" | "memory" | "all"
  readonly kind?: MemoryKind
  readonly scope?: MemoryScope
  readonly status?: EntryStatus
  readonly q?: string
  readonly includeTruncated?: boolean
}

export interface EntryInput {
  readonly kind: MemoryKind
  readonly scope: MemoryScope
  readonly title: string
  readonly body: string
  readonly reviewAt?: string | null
}

export interface EntryPatch {
  readonly title?: string
  readonly body?: string
  readonly kind?: MemoryKind
  readonly scope?: MemoryScope
  readonly reviewAt?: string | null
  readonly expectedUpdatedAt: string
}

export interface EntryCorrectInput extends EntryPatch {
  readonly title: string
  readonly body: string
}

export interface MemoryProposal {
  readonly id: string
  readonly action: "create" | "corroborate" | "refine" | "correct"
  readonly kind: MemoryKind
  readonly kindLabel: string
  readonly kindReason: string
  readonly scope: MemoryScope
  readonly title: string
  readonly body: string
  readonly bodyExcerpt: string
  readonly bodyTruncated: boolean
  readonly sourceLabel: string
  readonly applicableWhen: string
  readonly notApplicableWhen: string
  readonly confidence: "CONFIRMED" | "INFERRED"
  readonly targetEntryId: string | null
  readonly createdAt: string
  readonly state: "pending" | "confirmed" | "rejected" | "deferred"
  readonly messageId: string | null
  readonly sessionId: string | null
  readonly cardAvailable: boolean
}

export interface PendingList {
  readonly pending: readonly MemoryProposal[]
  readonly pendingCount: number
  readonly tidyHint: boolean
}

export type ConfirmResult =
  | { readonly state: "confirmed"; readonly entryId: string; readonly oneTimeNote?: string }
  | { readonly state: "pending"; readonly conflictId: string }

export interface MemoryConflictSide {
  readonly title: string
  readonly body: string
  readonly kind: MemoryKind
  readonly scope: MemoryScope
  readonly confirmedAt: string | null
}

export interface MemoryConflict {
  readonly id: string
  readonly proposalId: string
  readonly targetEntryId: string
  readonly new: MemoryConflictSide
  readonly old: MemoryConflictSide & { readonly usageCount: number }
  readonly createdAt: string
}

export interface ConflictList {
  readonly conflicts: readonly MemoryConflict[]
}

export type ConflictChoice = "new_replaces_old" | "keep_old" | "keep_both" | "defer"

export interface ConflictResolveInput {
  readonly choice: ConflictChoice
  readonly scope?: MemoryScope
}

export interface ConflictResolveResult {
  readonly conflictId: string
  readonly state: Exclude<ConflictChoice, "keep_old" | "defer"> | "keep_old" | "deferred"
  readonly entryId: string | null
  readonly archivedEntryId: string | null
  readonly warning: string | null
}

export const FOOTPRINT_PROJECT_TYPES = ["private", "shared", "未知"] as const
export type FootprintProjectType = (typeof FOOTPRINT_PROJECT_TYPES)[number]

export interface FootprintMonthDoc {
  readonly type: string
  readonly count: number
}

export interface FootprintMonth {
  readonly month: string
  readonly projectType: FootprintProjectType
  readonly range: string
  readonly docs: readonly FootprintMonthDoc[]
}

export interface FootprintYearlyRollup {
  readonly year: number
  readonly projectCount: number
  readonly sessionCount: number
  readonly artifactCount: number
}

export type FootprintView =
  | {
      readonly enabled: true
      readonly summaryLine: string
      readonly months: readonly FootprintMonth[]
      readonly yearlyRollup: readonly FootprintYearlyRollup[]
    }
  | {
      readonly enabled: false
      readonly months: readonly []
      readonly yearlyRollup: readonly []
    }

export const TIDY_SUGGESTION_TYPES = [
  "merge_similar",
  "downgrade_scope",
  "archive_disable",
  "fix_contradiction",
] as const
export type TidySuggestionType = (typeof TIDY_SUGGESTION_TYPES)[number]

export type TidyProposedAction = "edit" | "disable" | "correct"

export interface TidyProposedChanges {
  readonly action: TidyProposedAction
  readonly targetEntryId: string
  readonly title?: string
  readonly body?: string
  readonly scope?: string
}

export interface TidySuggestion {
  readonly id: string
  readonly type: TidySuggestionType
  readonly entryIds: readonly string[]
  readonly reason: string
  readonly proposedChanges: TidyProposedChanges
}

export interface TidySuggestionList {
  readonly suggestions: readonly TidySuggestion[]
}

export const CHECKUP_ISSUE_TYPES = [
  "broken_supersedes",
  "invalid_scenario_tag",
  "archived_project_ref",
  "missing_source",
  "over_budget_rules",
  "duplicate_title",
] as const
export type CheckupIssueType = (typeof CHECKUP_ISSUE_TYPES)[number]

export interface CheckupIssue {
  readonly type: CheckupIssueType
  readonly entryIds: readonly string[]
  readonly message: string
}

export interface CheckupReport {
  readonly checkedCount: number
  readonly issues: readonly CheckupIssue[]
  readonly message?: string
}

export interface ImportValidationError {
  readonly path: string
  readonly code: string
  readonly message: string
}

export interface ImportSummary {
  readonly entries: number
  readonly rules: number
  readonly memories: number
  readonly pending: number
  readonly archived: number
  readonly conflicts: number
}

export interface ImportValidation {
  readonly importId: string
  readonly summary: ImportSummary
  readonly warnings: readonly string[]
  readonly expiresAt: string
}

export interface ImportCommitResult {
  readonly importId: string
  readonly rollbackId: string
  readonly summary: ImportSummary
}

export type MemoryExportFormat = "zip" | "markdown"

export interface MemoryExportFile {
  readonly format: MemoryExportFormat
  readonly filename: string
  readonly contentType: string
  readonly bytes: Uint8Array
}

export type MemoryOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | {
      readonly kind: "rejected"
      readonly code: string
      readonly error: string
      readonly usage?: MemoryBudgetUsage
      readonly errors?: readonly ImportValidationError[]
    }
  | { readonly kind: "failed"; readonly message: string; readonly code?: string }

export type MemoryFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface MemoryApi {
  overview(project?: string): Promise<MemoryOutcome<MemoryOverview>>
  alerts(): Promise<MemoryOutcome<MemoryAlerts>>
  listEntries(query?: EntryQuery): Promise<MemoryOutcome<MemoryEntryList>>
  getEntry(id: string): Promise<MemoryOutcome<MemoryEntryDetail>>
  createEntry(input: EntryInput): Promise<MemoryOutcome<MemoryEntryDetail>>
  updateEntry(id: string, input: EntryPatch): Promise<MemoryOutcome<MemoryEntryDetail>>
  correctEntry(
    id: string,
    input: EntryCorrectInput,
  ): Promise<MemoryOutcome<{ readonly entry: MemoryEntryDetail; readonly supersededEntryId: string | null }>>
  disableEntry(id: string): Promise<MemoryOutcome<MemoryEntryDetail>>
  enableEntry(id: string): Promise<MemoryOutcome<MemoryEntryDetail>>
  deleteEntry(id: string, input?: { readonly hard?: boolean; readonly confirm?: boolean }): Promise<MemoryOutcome<MemoryEntryDetail>>
  restoreEntry(id: string): Promise<MemoryOutcome<MemoryEntryDetail>>
  listPending(): Promise<MemoryOutcome<PendingList>>
  getPending(id: string): Promise<MemoryOutcome<MemoryProposal>>
  confirmPending(id: string, edits?: PendingEdits): Promise<MemoryOutcome<ConfirmResult>>
  keepInProject(id: string, edits?: PendingEdits): Promise<MemoryOutcome<ConfirmResult>>
  rejectPending(id: string): Promise<MemoryOutcome<{ readonly state: "rejected" }>>
  deferPending(id: string): Promise<MemoryOutcome<{ readonly state: "deferred" }>>
  listConflicts(): Promise<MemoryOutcome<ConflictList>>
  resolveConflict(id: string, input: ConflictResolveInput): Promise<MemoryOutcome<ConflictResolveResult>>
  footprint(): Promise<MemoryOutcome<FootprintView>>
  tidySuggest(input?: { readonly focus?: string }): Promise<MemoryOutcome<TidySuggestionList>>
  checkup(): Promise<MemoryOutcome<CheckupReport>>
  validateImport(file: File): Promise<MemoryOutcome<ImportValidation>>
  commitImport(importId: string): Promise<MemoryOutcome<ImportCommitResult>>
  exportArchive(format?: MemoryExportFormat): Promise<MemoryOutcome<MemoryExportFile>>
}

export interface PendingEdits {
  readonly title?: string
  readonly body?: string
  readonly kind?: MemoryKind
  readonly scope?: MemoryScope
  readonly reviewAt?: string | null
  readonly expectedUpdatedAt?: string
}

const defaultSend: MemoryFetch = async (input, init) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// 严格解析
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

class ShapeError extends Error {}

const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new ShapeError(`${what} 不是对象`)
  return value
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new ShapeError(`${what} 不是字符串`)
  return value
}

const nonEmptyStr = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new ShapeError(`${what} 不是非空字符串`)
  return value
}

const nullableStr = (value: unknown, what: string): string | null => {
  if (value === null) return null
  if (typeof value !== "string") throw new ShapeError(`${what} 不是字符串或 null`)
  return value
}

const optNullableStr = (value: unknown, what: string): string | null =>
  value === undefined ? null : nullableStr(value, what)

const num = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ShapeError(`${what} 不是有限数字`)
  return value
}

const bool = (value: unknown, what: string): boolean => {
  if (typeof value !== "boolean") throw new ShapeError(`${what} 不是布尔值`)
  return value
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== "string") throw new ShapeError(`${what} 不是字符串`)
  for (const item of allowed) {
    if (item === value) return item
  }
  throw new ShapeError(`${what} 不在允许集合内`)
}

const kindOf = (value: unknown, what = "kind"): MemoryKind => oneOf(value, KIND_IDS, what)

const scopeOf = (value: unknown, what = "scope"): MemoryScope => {
  if (typeof value !== "string" || !SCOPE_PATTERN.test(value)) throw new ShapeError(`${what} 形状不对`)
  return value
}

const parseUsage = (value: unknown): MemoryUsage => {
  const r = record(value, "usage")
  const dist = record(r.scope_distribution, "usage.scope_distribution")
  return {
    rulesChars: num(r.rules_chars, "usage.rules_chars"),
    rulesCount: num(r.rules_count, "usage.rules_count"),
    rulesBudgetChars: num(r.rules_budget_chars, "usage.rules_budget_chars"),
    rulesBudgetCount: num(r.rules_budget_count, "usage.rules_budget_count"),
    truncatedCount: num(r.truncated_count, "usage.truncated_count"),
    scopeDistribution: {
      global: num(dist.global, "usage.scope_distribution.global"),
      scenario: num(dist.scenario, "usage.scope_distribution.scenario"),
      project: num(dist.project, "usage.scope_distribution.project"),
    },
  }
}

/** 409 拒绝响应专用：只接受服务端真实 `UsageSummary` 五字段，缺一即形状漂移。 */
const parseBudgetUsage = (value: unknown): MemoryBudgetUsage => {
  const r = record(value, "usage")
  return {
    rulesChars: num(r.rules_chars, "usage.rules_chars"),
    rulesCount: num(r.rules_count, "usage.rules_count"),
    rulesBudgetChars: num(r.rules_budget_chars, "usage.rules_budget_chars"),
    rulesBudgetCount: num(r.rules_budget_count, "usage.rules_budget_count"),
    rulesTruncatedCount: num(r.rules_truncated_count, "usage.rules_truncated_count"),
  }
}

const parseOverview = (data: Record<string, unknown>): MemoryOverview => {
  const state = oneOf(data.state, STATES, "state")
  const searchBudget = record(data.search_budget, "search_budget")
  return {
    state,
    usage: parseUsage(data.usage),
    pendingCount: num(data.pending_count, "pending_count"),
    deferredCount: num(data.deferred_count, "deferred_count"),
    conflictOpenCount: num(data.conflict_open_count, "conflict_open_count"),
    duplicateTitleCount: num(data.duplicate_title_count, "duplicate_title_count"),
    overdueReviewCount: num(data.overdue_review_count, "overdue_review_count"),
    firstRememberExplained: bool(data.first_remember_explained, "first_remember_explained"),
    searchBudget: { limit: num(searchBudget.limit, "search_budget.limit") },
  }
}

const parseAlerts = (data: Record<string, unknown>): MemoryAlerts => {
  if (data.state !== "ok") throw new ShapeError("state 非法")
  return { pendingCount: num(data.pending_count, "pending_count") }
}

const parseEntryCard = (value: unknown): MemoryEntryCard => {
  const r = record(value, "entry")
  return {
    id: nonEmptyStr(r.id, "entry.id"),
    kind: kindOf(r.kind, "entry.kind"),
    kindLabel: str(r.kind_label, "entry.kind_label"),
    scope: scopeOf(r.scope, "entry.scope"),
    status: oneOf(r.status, ENTRY_STATUSES, "entry.status"),
    title: str(r.title, "entry.title"),
    excerpt: str(r.excerpt, "entry.excerpt"),
    updatedAt: str(r.updated_at, "entry.updated_at"),
    reviewAt: nullableStr(r.review_at, "entry.review_at"),
    overdue: bool(r.overdue, "entry.overdue"),
    sourceType: oneOf(r.source_type, SOURCE_TYPES, "entry.source_type"),
    sourceLabel: str(r.source_label, "entry.source_label"),
    usageCount: num(r.usage_count, "entry.usage_count"),
    loaded: bool(r.loaded, "entry.loaded"),
    supersedes: optNullableStr(r.supersedes, "entry.supersedes"),
    supersededBy: optNullableStr(r.superseded_by, "entry.superseded_by"),
  }
}

const parseEntryList = (data: Record<string, unknown>): MemoryEntryList => {
  if (!Array.isArray(data.entries)) throw new ShapeError("entries 不是数组")
  return {
    entries: data.entries.map(parseEntryCard),
    total: num(data.total, "total"),
  }
}

const parseEntryDetail = (value: unknown): MemoryEntryDetail => {
  const r = record(value, "entry")
  const source = record(r.source, "entry.source")
  return {
    id: nonEmptyStr(r.id, "entry.id"),
    kind: kindOf(r.kind, "entry.kind"),
    kindLabel: str(r.kind_label, "entry.kind_label"),
    scope: scopeOf(r.scope, "entry.scope"),
    status: oneOf(r.status, ENTRY_STATUSES, "entry.status"),
    title: str(r.title, "entry.title"),
    body: str(r.body, "entry.body"),
    source: {
      type: oneOf(source.type, SOURCE_TYPES, "entry.source.type"),
      label: str(source.label, "entry.source.label"),
    },
    confirmedAt: nullableStr(r.confirmed_at, "entry.confirmed_at"),
    createdAt: str(r.created_at, "entry.created_at"),
    updatedAt: str(r.updated_at, "entry.updated_at"),
    reviewAt: nullableStr(r.review_at, "entry.review_at"),
    supersedes: optNullableStr(r.supersedes, "entry.supersedes"),
    supersededBy: optNullableStr(r.superseded_by, "entry.superseded_by"),
    confidence: oneOf(r.confidence, CONFIDENCES, "entry.confidence"),
    usageCount: num(r.usage_count, "entry.usage_count"),
    archiveMeta: r.archive_meta ?? null,
  }
}

const parseProposal = (value: unknown): MemoryProposal => {
  const r = record(value, "proposal")
  return {
    id: nonEmptyStr(r.id, "proposal.id"),
    action: oneOf(r.action, PROPOSAL_ACTIONS, "proposal.action"),
    kind: kindOf(r.kind, "proposal.kind"),
    kindLabel: str(r.kind_label, "proposal.kind_label"),
    kindReason: str(r.kind_reason, "proposal.kind_reason"),
    scope: scopeOf(r.scope, "proposal.scope"),
    title: str(r.title, "proposal.title"),
    body: str(r.body, "proposal.body"),
    bodyExcerpt: str(r.body_excerpt, "proposal.body_excerpt"),
    bodyTruncated: bool(r.body_truncated, "proposal.body_truncated"),
    sourceLabel: str(r.source_label, "proposal.source_label"),
    applicableWhen: str(r.applicable_when, "proposal.applicable_when"),
    notApplicableWhen: str(r.not_applicable_when, "proposal.not_applicable_when"),
    confidence: oneOf(r.confidence, CONFIDENCES, "proposal.confidence"),
    targetEntryId: nullableStr(r.target_entry_id, "proposal.target_entry_id"),
    createdAt: str(r.created_at, "proposal.created_at"),
    state: oneOf(r.state, PROPOSAL_STATES, "proposal.state"),
    messageId: nullableStr(r.message_id, "proposal.message_id"),
    sessionId: nullableStr(r.session_id, "proposal.session_id"),
    cardAvailable: bool(r.card_available, "proposal.card_available"),
  }
}

const parsePendingList = (data: Record<string, unknown>): PendingList => {
  if (!Array.isArray(data.pending)) throw new ShapeError("pending 不是数组")
  return {
    pending: data.pending.map(parseProposal),
    pendingCount: num(data.pending_count, "pending_count"),
    tidyHint: bool(data.tidy_hint, "tidy_hint"),
  }
}

const parseConfirmResult = (data: Record<string, unknown>): ConfirmResult => {
  if (data.state === "confirmed") {
    const entryId = nonEmptyStr(data.entry_id, "entry_id")
    const note = optNullableStr(data.one_time_note, "one_time_note")
    return note === null ? { state: "confirmed", entryId } : { state: "confirmed", entryId, oneTimeNote: note }
  }
  if (data.state === "pending") {
    return { state: "pending", conflictId: nonEmptyStr(data.conflict_id, "conflict_id") }
  }
  throw new ShapeError("confirm state 非法")
}

const parseFootprintMonth = (value: unknown): FootprintMonth => {
  const r = record(value, "footprint.month")
  if (!Array.isArray(r.docs)) throw new ShapeError("footprint.month.docs 不是数组")
  return {
    month: nonEmptyStr(r.month, "footprint.month.month"),
    projectType: oneOf(r.project_type, FOOTPRINT_PROJECT_TYPES, "footprint.month.project_type"),
    range: str(r.range, "footprint.month.range"),
    docs: r.docs.map((item) => {
      const d = record(item, "footprint.month.doc")
      return {
        type: nonEmptyStr(d.type, "footprint.month.doc.type"),
        count: num(d.count, "footprint.month.doc.count"),
      }
    }),
  }
}

const parseFootprintYearly = (value: unknown): FootprintYearlyRollup => {
  const r = record(value, "footprint.yearly")
  return {
    year: num(r.year, "footprint.yearly.year"),
    projectCount: num(r.project_count, "footprint.yearly.project_count"),
    sessionCount: num(r.session_count, "footprint.yearly.session_count"),
    artifactCount: num(r.artifact_count, "footprint.yearly.artifact_count"),
  }
}

const parseFootprint = (data: Record<string, unknown>): FootprintView => {
  const enabled = bool(data.enabled, "enabled")
  if (!Array.isArray(data.months)) throw new ShapeError("months 不是数组")
  if (!Array.isArray(data.yearly_rollup)) throw new ShapeError("yearly_rollup 不是数组")
  if (!enabled) {
    if (data.months.length > 0 || data.yearly_rollup.length > 0) {
      throw new ShapeError("已关闭的工作足迹不应返回明细")
    }
    return { enabled: false, months: [], yearlyRollup: [] }
  }
  return {
    enabled: true,
    summaryLine: str(data.summary_line, "summary_line"),
    months: data.months.map(parseFootprintMonth),
    yearlyRollup: data.yearly_rollup.map(parseFootprintYearly),
  }
}

const parseStringArray = (value: unknown, what: string): readonly string[] => {
  if (!Array.isArray(value)) throw new ShapeError(`${what} 不是数组`)
  return value.map((item, index) => str(item, `${what}[${index}]`))
}

const parseImportSummary = (value: unknown): ImportSummary => {
  const r = record(value, "summary")
  return {
    entries: num(r.entries, "summary.entries"),
    rules: num(r.rules, "summary.rules"),
    memories: num(r.memories, "summary.memories"),
    pending: num(r.pending, "summary.pending"),
    archived: num(r.archived, "summary.archived"),
    conflicts: num(r.conflicts, "summary.conflicts"),
  }
}

const parseImportErrors = (value: unknown): readonly ImportValidationError[] => {
  if (!Array.isArray(value)) throw new ShapeError("errors 不是数组")
  return value.map((item) => {
    const r = record(item, "error")
    return {
      path: str(r.path, "error.path"),
      code: nonEmptyStr(r.code, "error.code"),
      message: str(r.message, "error.message"),
    }
  })
}

const parseTidyProposedChanges = (value: unknown): TidyProposedChanges => {
  const r = record(value, "proposed_changes")
  const action = oneOf(r.action, ["edit", "disable", "correct"] as const, "proposed_changes.action")
  const base: {
    action: TidyProposedAction
    targetEntryId: string
    title?: string
    body?: string
    scope?: string
  } = {
    action,
    targetEntryId: nonEmptyStr(r.target_entry_id, "proposed_changes.target_entry_id"),
  }
  if (r.title !== undefined) base.title = str(r.title, "proposed_changes.title")
  if (r.body !== undefined) base.body = str(r.body, "proposed_changes.body")
  if (r.scope !== undefined) base.scope = scopeOf(r.scope, "proposed_changes.scope")
  return base
}

const parseTidySuggestion = (value: unknown): TidySuggestion => {
  const r = record(value, "suggestion")
  return {
    id: nonEmptyStr(r.id, "suggestion.id"),
    type: oneOf(r.type, TIDY_SUGGESTION_TYPES, "suggestion.type"),
    entryIds: parseStringArray(r.entry_ids, "suggestion.entry_ids").map((id, index) =>
      nonEmptyStr(id, `suggestion.entry_ids[${index}]`),
    ),
    reason: str(r.reason, "suggestion.reason"),
    proposedChanges: parseTidyProposedChanges(r.proposed_changes),
  }
}

const parseTidyList = (data: Record<string, unknown>): TidySuggestionList => {
  if (!Array.isArray(data.suggestions)) throw new ShapeError("suggestions 不是数组")
  return { suggestions: data.suggestions.map(parseTidySuggestion) }
}

const parseCheckupIssue = (value: unknown): CheckupIssue => {
  const r = record(value, "issue")
  return {
    type: oneOf(r.type, CHECKUP_ISSUE_TYPES, "issue.type"),
    entryIds: parseStringArray(r.entry_ids, "issue.entry_ids"),
    message: str(r.message, "issue.message"),
  }
}

const parseCheckup = (data: Record<string, unknown>): CheckupReport => {
  if (!Array.isArray(data.issues)) throw new ShapeError("issues 不是数组")
  const report: {
    checkedCount: number
    issues: readonly CheckupIssue[]
    message?: string
  } = {
    checkedCount: num(data.checked_count, "checked_count"),
    issues: data.issues.map(parseCheckupIssue),
  }
  if (data.message !== undefined) report.message = str(data.message, "message")
  return report
}

const parseImportValidation = (data: Record<string, unknown>): ImportValidation => {
  if (!Array.isArray(data.warnings)) throw new ShapeError("warnings 不是数组")
  return {
    importId: nonEmptyStr(data.importId, "importId"),
    summary: parseImportSummary(data.summary),
    warnings: data.warnings.map((item, index) => str(item, `warnings[${index}]`)),
    expiresAt: str(data.expiresAt, "expiresAt"),
  }
}

const parseImportCommit = (data: Record<string, unknown>): ImportCommitResult => ({
  importId: nonEmptyStr(data.importId, "importId"),
  rollbackId: nonEmptyStr(data.rollbackId, "rollbackId"),
  summary: parseImportSummary(data.summary),
})

const parseConflictSide = (value: unknown, what: string): MemoryConflictSide => {
  const r = record(value, what)
  return {
    title: str(r.title, `${what}.title`),
    body: str(r.body, `${what}.body`),
    kind: kindOf(r.kind, `${what}.kind`),
    scope: scopeOf(r.scope, `${what}.scope`),
    confirmedAt: nullableStr(r.confirmed_at, `${what}.confirmed_at`),
  }
}

const parseConflict = (value: unknown): MemoryConflict => {
  const r = record(value, "conflict")
  const oldSide = record(r.old, "conflict.old")
  const parsedOld = parseConflictSide(oldSide, "conflict.old")
  return {
    id: nonEmptyStr(r.id, "conflict.id"),
    proposalId: nonEmptyStr(r.proposal_id, "conflict.proposal_id"),
    targetEntryId: nonEmptyStr(r.target_entry_id, "conflict.target_entry_id"),
    new: parseConflictSide(r.new, "conflict.new"),
    old: { ...parsedOld, usageCount: num(oldSide.usage_count, "conflict.old.usage_count") },
    createdAt: str(r.created_at, "conflict.created_at"),
  }
}

const parseConflictList = (data: Record<string, unknown>): ConflictList => {
  if (!Array.isArray(data.conflicts)) throw new ShapeError("conflicts 不是数组")
  return { conflicts: data.conflicts.map(parseConflict) }
}

const parseResolveResult = (data: Record<string, unknown>): ConflictResolveResult => ({
  conflictId: nonEmptyStr(data.conflict_id, "conflict_id"),
  state: oneOf(data.state, RESOLVE_STATES, "state"),
  entryId: optNullableStr(data.entry_id, "entry_id"),
  archivedEntryId: optNullableStr(data.archived_entry_id, "archived_entry_id"),
  warning: optNullableStr(data.warning, "warning"),
})

// ---------------------------------------------------------------------------
// 请求与三态
// ---------------------------------------------------------------------------

function fallbackErrorFor(code: string): string {
  if (code === "unauthenticated") return API_COPY.unauthorized
  if (code === "read_failed") return API_COPY.readFailed
  return API_COPY.requestFailed
}

function failureOutcome(
  raw: Record<string, unknown>,
  resOk: boolean,
  status: number,
): MemoryOutcome<never> | undefined {
  if (raw.ok !== false) return undefined
  const code = typeof raw.code === "string" && raw.code.length > 0 ? raw.code : "request_failed"
  const error =
    typeof raw.error === "string" && raw.error.length > 0 ? raw.error : fallbackErrorFor(code)
  let usage: MemoryBudgetUsage | undefined
  if (raw.usage !== undefined) {
    try {
      usage = parseBudgetUsage(raw.usage)
    } catch {
      return { kind: "failed", message: API_COPY.badResponse }
    }
  }
  let errors: readonly ImportValidationError[] | undefined
  if (raw.errors !== undefined) {
    try {
      errors = parseImportErrors(raw.errors)
    } catch {
      return { kind: "failed", message: API_COPY.badResponse }
    }
  }
  if (!resOk && status >= 500) {
    return { kind: "failed", message: error, code }
  }
  const rejected: {
    kind: "rejected"
    code: string
    error: string
    usage?: MemoryBudgetUsage
    errors?: readonly ImportValidationError[]
  } = { kind: "rejected", code, error }
  if (usage !== undefined) rejected.usage = usage
  if (errors !== undefined) rejected.errors = errors
  return rejected
}

async function request<T>(
  send: MemoryFetch,
  input: string,
  init: RequestInit | undefined,
  parse: (data: Record<string, unknown>) => T,
): Promise<MemoryOutcome<T>> {
  let res: Response
  try {
    res = await send(input, init)
  } catch {
    return { kind: "failed", message: API_COPY.networkFailed }
  }

  if (res.status === 401) {
    return { kind: "rejected", code: "unauthenticated", error: API_COPY.unauthorized }
  }

  let raw: unknown
  try {
    raw = await res.json()
  } catch {
    return { kind: "failed", message: res.ok ? API_COPY.badResponse : API_COPY.requestFailed }
  }

  if (!isRecord(raw)) {
    return { kind: "failed", message: res.ok ? API_COPY.badResponse : API_COPY.requestFailed }
  }

  if (raw.ok === false) {
    return failureOutcome(raw, res.ok, res.status) ?? { kind: "failed", message: API_COPY.requestFailed }
  }

  if (!res.ok) {
    return { kind: "failed", message: API_COPY.requestFailed }
  }
  if (raw.ok !== true) {
    return { kind: "failed", message: API_COPY.badResponse }
  }

  try {
    return { kind: "ok", value: parse(raw) }
  } catch {
    return { kind: "failed", message: API_COPY.badResponse }
  }
}

function filenameFromDisposition(header: string | null): string | undefined {
  if (header === null) return undefined
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star?.[1] !== undefined) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      return undefined
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header)
  return plain?.[1]
}

async function downloadExport(
  send: MemoryFetch,
  format: MemoryExportFormat,
): Promise<MemoryOutcome<MemoryExportFile>> {
  const input = `${PREFIX}/export?format=${encodeURIComponent(format)}`
  let res: Response
  try {
    res = await send(input)
  } catch {
    return { kind: "failed", message: API_COPY.networkFailed }
  }
  if (res.status === 401) {
    return { kind: "rejected", code: "unauthenticated", error: API_COPY.unauthorized }
  }
  if (!res.ok) {
    let raw: unknown
    try {
      raw = await res.json()
    } catch {
      return { kind: "failed", message: API_COPY.requestFailed }
    }
    if (isRecord(raw)) {
      const failure = failureOutcome(raw, false, res.status)
      if (failure !== undefined) return failure
    }
    return { kind: "failed", message: API_COPY.requestFailed }
  }
  const filename = filenameFromDisposition(res.headers.get("content-disposition"))
  const contentType = res.headers.get("content-type")
  if (filename === undefined || contentType === null || contentType.length === 0) {
    return { kind: "failed", message: API_COPY.badResponse }
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await res.arrayBuffer())
  } catch {
    return { kind: "failed", message: API_COPY.badResponse }
  }
  return { kind: "ok", value: { format, filename, contentType, bytes } }
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const withQuery = (path: string, params: ReadonlyArray<readonly [string, string]>): string => {
  if (params.length === 0) return path
  const search = new URLSearchParams()
  for (const [key, value] of params) search.append(key, value)
  return `${path}?${search.toString()}`
}

function serializeEdits(edits: PendingEdits): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (edits.title !== undefined) out.title = edits.title
  if (edits.body !== undefined) out.body = edits.body
  if (edits.kind !== undefined) out.kind = edits.kind
  if (edits.scope !== undefined) out.scope = edits.scope
  if (edits.reviewAt !== undefined) out.review_at = edits.reviewAt
  if (edits.expectedUpdatedAt !== undefined) out.expected_updated_at = edits.expectedUpdatedAt
  return out
}

function serializePatch(input: EntryPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (input.title !== undefined) out.title = input.title
  if (input.body !== undefined) out.body = input.body
  if (input.kind !== undefined) out.kind = input.kind
  if (input.scope !== undefined) out.scope = input.scope
  if (input.reviewAt !== undefined) out.review_at = input.reviewAt
  out.expected_updated_at = input.expectedUpdatedAt
  return out
}

export function createMemoryApi(send: MemoryFetch = defaultSend): MemoryApi {
  const entryPath = (id: string) => `${PREFIX}/entries/${encodeURIComponent(id)}`
  const pendingPath = (id: string) => `${PREFIX}/pending/${encodeURIComponent(id)}`

  return {
    overview(project) {
      const params: Array<readonly [string, string]> = []
      if (project !== undefined && project.length > 0) params.push(["project", project])
      return request(send, withQuery(`${PREFIX}/overview`, params), undefined, parseOverview)
    },

    alerts() {
      return request(send, `${PREFIX}/alerts`, undefined, parseAlerts)
    },

    listEntries(query) {
      const params: Array<readonly [string, string]> = []
      if (query?.group !== undefined) params.push(["group", query.group])
      if (query?.kind !== undefined) params.push(["kind", query.kind])
      if (query?.scope !== undefined) params.push(["scope", query.scope])
      if (query?.status !== undefined) params.push(["status", query.status])
      if (query?.q !== undefined) {
        const trimmed = query.q.trim()
        if (trimmed.length > 0) params.push(["q", trimmed])
      }
      if (query?.includeTruncated === true) params.push(["include_truncated", "true"])
      return request(send, withQuery(`${PREFIX}/entries`, params), undefined, parseEntryList)
    },

    getEntry(id) {
      return request(send, entryPath(id), undefined, (data) => parseEntryDetail(data.entry))
    },

    createEntry(input) {
      const body: Record<string, unknown> = {
        kind: input.kind,
        scope: input.scope,
        title: input.title,
        body: input.body,
      }
      if (input.reviewAt !== undefined) body.review_at = input.reviewAt
      return request(
        send,
        `${PREFIX}/entries`,
        jsonInit("POST", body),
        (data) => parseEntryDetail(data.entry),
      )
    },

    updateEntry(id, input) {
      return request(
        send,
        entryPath(id),
        jsonInit("PATCH", serializePatch(input)),
        (data) => parseEntryDetail(data.entry),
      )
    },

    correctEntry(id, input) {
      return request(send, `${entryPath(id)}/correct`, jsonInit("POST", serializePatch(input)), (data) => ({
        entry: parseEntryDetail(data.entry),
        supersededEntryId: optNullableStr(data.superseded_entry_id, "superseded_entry_id"),
      }))
    },

    disableEntry(id) {
      return request(send, `${entryPath(id)}/disable`, { method: "POST" }, (data) =>
        parseEntryDetail(data.entry),
      )
    },

    enableEntry(id) {
      return request(send, `${entryPath(id)}/enable`, { method: "POST" }, (data) =>
        parseEntryDetail(data.entry),
      )
    },

    deleteEntry(id, input) {
      const body: Record<string, unknown> = {}
      if (input?.hard !== undefined) body.hard = input.hard
      if (input?.confirm !== undefined) body.confirm = input.confirm
      return request(send, `${entryPath(id)}/delete`, jsonInit("POST", body), (data) =>
        parseEntryDetail(data.entry),
      )
    },

    restoreEntry(id) {
      return request(send, `${entryPath(id)}/restore`, { method: "POST" }, (data) =>
        parseEntryDetail(data.entry),
      )
    },

    listPending() {
      return request(send, `${PREFIX}/pending`, undefined, parsePendingList)
    },

    getPending(id) {
      return request(send, pendingPath(id), undefined, (data) => parseProposal(data.proposal))
    },

    confirmPending(id, edits) {
      const body = edits === undefined ? {} : { edits: serializeEdits(edits) }
      return request(send, `${pendingPath(id)}/confirm`, jsonInit("POST", body), parseConfirmResult)
    },

    keepInProject(id, edits) {
      const body = edits === undefined ? {} : { edits: serializeEdits(edits) }
      return request(
        send,
        `${pendingPath(id)}/keep-in-project`,
        jsonInit("POST", body),
        parseConfirmResult,
      )
    },

    rejectPending(id) {
      return request(send, `${pendingPath(id)}/reject`, { method: "POST" }, (data) => {
        if (data.state !== "rejected") throw new ShapeError("reject state 非法")
        return { state: "rejected" as const }
      })
    },

    deferPending(id) {
      return request(send, `${pendingPath(id)}/defer`, { method: "POST" }, (data) => {
        if (data.state !== "deferred") throw new ShapeError("defer state 非法")
        return { state: "deferred" as const }
      })
    },

    listConflicts() {
      return request(send, `${PREFIX}/conflicts`, undefined, parseConflictList)
    },

    resolveConflict(id, input) {
      const body: Record<string, unknown> = { choice: input.choice }
      if (input.scope !== undefined) body.scope = input.scope
      return request(
        send,
        `${PREFIX}/conflicts/${encodeURIComponent(id)}/resolve`,
        jsonInit("POST", body),
        parseResolveResult,
      )
    },

    footprint() {
      return request(send, `${PREFIX}/footprint`, undefined, parseFootprint)
    },

    tidySuggest(input) {
      const body: Record<string, unknown> = {}
      if (input?.focus !== undefined) body.focus = input.focus
      return request(send, `${PREFIX}/tidy/suggest`, jsonInit("POST", body), parseTidyList)
    },

    checkup() {
      return request(send, `${PREFIX}/checkup`, undefined, parseCheckup)
    },

    validateImport(file) {
      const form = new FormData()
      form.append("file", file)
      return request(send, `${PREFIX}/import/validate`, { method: "POST", body: form }, parseImportValidation)
    },

    commitImport(importId) {
      return request(
        send,
        `${PREFIX}/import/commit`,
        jsonInit("POST", { importId, confirm: true }),
        parseImportCommit,
      )
    },

    exportArchive(format = "zip") {
      return downloadExport(send, format)
    },
  }
}
