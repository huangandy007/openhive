/**
 * 027 · 个人记忆实体与结果类型（data-model §2/§3/§4）。
 *
 * 这里只定义形状，不做校验；校验与持久化在 storage / entries / proposals 等领域模块。
 */

import type { PersonalMemoryKind } from "./constants"

/** 条目作用域：`global` / `scenario:<标签>` / `project:<projectId>`。 */
export type PersonalMemoryScope = "global" | `scenario:${string}` | `project:${string}`

export type EntryStatus = "active" | "disabled" | "superseded" | "archived"
export type EntrySourceType = "manual" | "conversation" | "project"
export type Confidence = "CONFIRMED" | "INFERRED"

export interface EntrySource {
  readonly type: EntrySourceType
  /** 只存 ID（项目 id / 会话 id / 导入批次 id）；不进检索、不进注入、不进摘要。 */
  readonly ref: string
}

/** 条目（Markdown + frontmatter 的字段；正文 `body` 为 frontmatter 之后的正文区）。 */
export interface Entry {
  readonly id: string
  readonly kind: PersonalMemoryKind
  readonly scope: PersonalMemoryScope
  readonly status: EntryStatus
  readonly title: string
  readonly body: string
  readonly source: EntrySource
  readonly confidence: Confidence
  readonly confirmed_by: string | null
  readonly confirmed_at: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly supersedes: string | null
  readonly superseded_by: string | null
  readonly review_at: string | null
  readonly disable_reason?: string | null
  /** 未知键（前向兼容导入件）读回时原样保留。 */
  readonly extra?: Readonly<Record<string, unknown>>
}

export type ProposalAction = "create" | "corroborate" | "refine" | "correct"
export type ProposalState = "pending" | "confirmed" | "rejected" | "deferred"

export interface ThreeQuestions {
  readonly notFact: boolean
  readonly notStated: boolean
  readonly longLived: boolean
}

/** 非事实闸的检查结果（`deterministicHits` 只记类型名，绝不记原值）。 */
export interface CheckResult {
  readonly nonFact: "pass" | "blocked"
  readonly deterministicHits: readonly string[]
  readonly modelFact?: boolean
  readonly threeQuestions?: ThreeQuestions
  readonly reason?: string
}

export interface ProposalSource {
  readonly type: "conversation" | "project"
  readonly ref: string
}

/** 待确认提议（`_inbox/<proposalId>.json`，data-model §3）。 */
export interface Proposal {
  readonly id: string
  readonly fingerprint: string
  readonly action: ProposalAction
  readonly kind: PersonalMemoryKind
  readonly kind_reason: string
  readonly scope: PersonalMemoryScope
  readonly title: string
  readonly body: string
  readonly source: ProposalSource
  readonly confidence: Confidence
  readonly applicable_when: string
  readonly not_applicable_when: string
  readonly target_entry_id: string | null
  readonly check_result: CheckResult
  readonly created_at: string
  readonly state: ProposalState
  readonly decided_at: string | null
  readonly decided_by: string | null
  readonly message_id: string | null
  readonly session_id: string | null
  readonly project_id: string | null
  readonly pre_approved: boolean
}

export type ConflictState = "open" | "new_replaces_old" | "keep_old" | "keep_both" | "deferred"

export interface ConflictResolution {
  readonly chosen: string
  readonly by: string
  readonly at: string
  readonly archived_entry_id?: string
}

/** 冲突记录（`_conflicts.json`，data-model §4.1）。 */
export interface Conflict {
  readonly id: string
  readonly proposal_id: string
  readonly target_entry_id: string
  /** 新侧（提议）的 kind/scope；兼容旧记录时也作为旧侧的回退值。 */
  readonly kind: PersonalMemoryKind
  readonly scope: PersonalMemoryScope
  /** 旧侧（被更正条目）的 kind/scope 快照；旧记录缺省时按 kind/scope 回退。 */
  readonly old_kind?: PersonalMemoryKind
  readonly old_scope?: PersonalMemoryScope
  readonly title_new: string
  readonly body_new_snapshot: string
  readonly title_old_snapshot: string
  readonly body_old_snapshot: string
  readonly old_confirmed_at: string | null
  readonly old_usage_count: number
  readonly state: ConflictState
  readonly resolution?: ConflictResolution | null
  readonly created_at: string
}

export interface ConflictFile {
  readonly version: number
  readonly conflicts: readonly Conflict[]
}

/** 提升记录（`_promotions.json`，第二期占位；MVP 始终为空数组）。 */
export interface PromotionsFile {
  readonly version: number
  readonly promotions: readonly Record<string, unknown>[]
}

export interface EntryStats {
  search_hits: number
  get_hits: number
  injected_count: number
  last_injected_at: string | null
  last_hit_at: string | null
}

export interface UsageSummary {
  rules_chars: number
  rules_count: number
  rules_budget_chars: number
  rules_budget_count: number
  rules_truncated_count: number
}

export interface IndexEntry {
  readonly id: string
  readonly kind: PersonalMemoryKind
  readonly scope: PersonalMemoryScope
  readonly status: EntryStatus
  readonly title: string
  readonly path: string
  readonly title_len: number
  readonly body_len: number
  readonly updated_at: string
  readonly review_at: string | null
  readonly supersedes: string | null
  readonly superseded_by: string | null
  readonly source_type: EntrySourceType
}

/** 可重建索引 + 旁路使用统计（`_index.json`，data-model §4.3）。 */
export interface IndexFile {
  version: number
  generated_at: string
  entries: Record<string, IndexEntry>
  stats: Record<string, EntryStats>
  usage: UsageSummary
}

/** 模型判定输入/结果；测试用确定性桩实现（不联网、不调真实模型）。 */
export interface JudgeInput {
  readonly title: string
  readonly body: string
  readonly kind?: PersonalMemoryKind
  readonly knownNames?: readonly string[]
  /** 取消/超时信号：底层模型调用必须立即可取消。 */
  readonly signal?: AbortSignal
}

export interface JudgeVerdict {
  readonly nonFact: "pass" | "blocked"
  readonly modelFact?: boolean
  readonly threeQuestions?: ThreeQuestions
  readonly reason?: string
}

export interface Judge {
  classify(input: JudgeInput): Promise<JudgeVerdict>
}

export type PersonalMemoryJudge = Judge
export type JudgeResult = JudgeVerdict
export type ProposalCheckResult = CheckResult
