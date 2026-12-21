/**
 * 027 · 整理建议领域模块（FR-048 / data-model §11.1 / C-API-4）。
 *
 * - 确定性离线判定（不调真实模型、不联网），只读扫描条目文件；
 * - 最多 5 条建议，覆盖四类闭集：合并近似 / 降级作用域 / 停用归档 / 修正矛盾；
 * - 每条建议带面向用户的理由（≤100 字、不含内部术语）与提议动作；
 * - 铁律 `iron_rule` 与人设 `persona` 绝不进入降级建议；
 * - 只建议不落盘：不写文件、不建索引、不写审计（确认由用户经普通写入接口完成）。
 */

import { createHash } from "node:crypto"
import type { PersonalMemoryConfig } from "./constants"
import { charLength } from "./frontmatter"
import { isSafePathSegment } from "./paths"
import { scanEntries, errorCodeOf, type LogFn, type StorageDeps } from "./storage"
import type { Entry } from "./types"

export const TIDY_SUGGESTION_TYPES = [
  "merge_similar",
  "downgrade_scope",
  "archive_disable",
  "fix_contradiction",
] as const

export type TidySuggestionType = (typeof TIDY_SUGGESTION_TYPES)[number]

export const TIDY_MAX_SUGGESTIONS = 5
export const TIDY_REASON_MAX_CHARS = 100
export const TIDY_NOW_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 整理建议时间获取失败，按当前时间处理"

export interface TidyProposedChanges {
  readonly action: "edit" | "disable" | "correct"
  readonly target_entry_id: string
  readonly title?: string
  readonly body?: string
  readonly scope?: string
}

export interface TidySuggestion {
  readonly id: string
  readonly type: TidySuggestionType
  readonly entry_ids: readonly string[]
  readonly reason: string
  readonly proposed_changes: TidyProposedChanges
}

export interface TidySuggestInput {
  readonly root: string
  readonly userId: string
  readonly env?: Record<string, string | undefined>
  readonly now?: () => Date
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
  /** 可选关注方向（契约 `{focus?}`），仅作接受字段，不改变只读/上限口径。 */
  readonly focus?: string
}

export type TidySuggestResult =
  | { readonly ok: true; readonly suggestions: TidySuggestion[] }
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

const STALE_AFTER_DAYS = 180
const DAY_MS = 24 * 60 * 60 * 1000

const REASON_TEXT: Record<TidySuggestionType, string> = {
  merge_similar: "这两条说法相近，可以合并为一条",
  downgrade_scope: "这条可能只在部分项目中需要，可以缩小生效范围",
  archive_disable: "这条较长时间没有更新，可以考虑停用",
  fix_contradiction: "这两条说法互相冲突，请确认保留哪一条",
}

const ARCHIVE_REVIEW_REASON_TEXT = "这条记录已到复查时间，建议复核后决定是否继续保留"

const NEGATION_TOKENS = ["不要", "不得", "不能", "禁止", "避免", "无需", "不用", "不必", "没有", "勿"] as const

// 单字「别」有界匹配：排除常见词义中的「特别/区别/个别/分别/类别/级别/性别/差别/辨别/识别/告别/离别/道别」
// 以及「别的/别人/别处/别名/别样/别致/别扭/别离/别墅/别称/别字/别号」等非否定用法。
const BI_NEGATION_TEST = /(?<![特区个分类级性差辨识告离道])别(?![的人处名样致扭离墅称字号])/
const BI_NEGATION_GLOBAL = /(?<![特区个分类级性差辨识告离道])别(?![的人处名样致扭离墅称字号])/g

const PUNCTUATION = /[\s，。、；：！？,.!?;:'"“”‘’（）()【】[]\]<>《》—_~`·-]/g

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(PUNCTUATION, "")
}

function stripNegation(value: string): string {
  let output = value.replace(BI_NEGATION_GLOBAL, "")
  for (const token of NEGATION_TOKENS) output = output.split(token).join("")
  return output
}

function hasNegation(value: string): boolean {
  const normalized = normalizeText(value)
  if (BI_NEGATION_TEST.test(normalized)) return true
  return NEGATION_TOKENS.some((token) => normalized.includes(token))
}

function bigrams(value: string): Set<string> {
  const chars = Array.from(value)
  const set = new Set<string>()
  if (chars.length < 2) {
    if (chars.length === 1) set.add(chars[0])
    return set
  }
  for (let index = 0; index < chars.length - 1; index++) {
    set.add(`${chars[index]}${chars[index + 1]}`)
  }
  return set
}

function similarity(left: string, right: string): number {
  if (left === right) return left.length === 0 ? 0 : 1
  if (left.length === 0 || right.length === 0) return 0
  const a = bigrams(left)
  const b = bigrams(right)
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function titlesSimilar(leftTitle: string, rightTitle: string): boolean {
  const left = normalizeText(leftTitle)
  const right = normalizeText(rightTitle)
  if (left === "" || right === "") return false
  if (left === right) return true
  if (left.includes(right) || right.includes(left)) return true
  return similarity(left, right) >= 0.6
}

function isContradictionPair(left: Entry, right: Entry): boolean {
  if (left.kind !== right.kind || left.scope !== right.scope) return false
  if (!titlesSimilar(left.title, right.title)) return false
  const leftBody = normalizeText(left.body)
  const rightBody = normalizeText(right.body)
  const leftNegated = hasNegation(left.body)
  const rightNegated = hasNegation(right.body)
  if (leftNegated === rightNegated) return false
  const leftCore = stripNegation(leftBody)
  const rightCore = stripNegation(rightBody)
  if (leftCore === "" || rightCore === "") return false
  if (leftCore === rightCore) return true
  if (leftCore.includes(rightCore) || rightCore.includes(leftCore)) return true
  return similarity(leftCore, rightCore) >= 0.6
}

function isMergePair(left: Entry, right: Entry): boolean {
  if (left.kind !== right.kind || left.scope !== right.scope) return false
  if (hasNegation(left.body) !== hasNegation(right.body)) return false
  return titlesSimilar(left.title, right.title)
}

/** 铁律与人设受保护：既不进入降级建议，也不进入停用归档建议（data-model §2.4 / §11.1）。 */
function isProtectedKind(kind: Entry["kind"]): boolean {
  return kind === "iron_rule" || kind === "persona"
}

/** 可降级条目：全局、非铁律、非人设、来源为项目且 ref 可作为安全路径段。 */
function downgradeTargetOf(entry: Entry): string | undefined {
  if (entry.scope !== "global") return undefined
  if (isProtectedKind(entry.kind)) return undefined
  if (entry.source.type !== "project") return undefined
  const ref = entry.source.ref.trim()
  if (!isSafePathSegment(ref)) return undefined
  return `project:${ref}`
}

type StaleReason = "review_due" | "stale"

/** review_at 到期优先标记为复查到期；否则回退按 updated_at 判断长期未更新。 */
function staleReasonOf(entry: Entry, now: Date): StaleReason | undefined {
  const nowMs = now.getTime()
  if (entry.review_at !== null) {
    const reviewMs = Date.parse(entry.review_at)
    if (Number.isFinite(reviewMs) && reviewMs <= nowMs) return "review_due"
  }
  const updatedMs = Date.parse(entry.updated_at)
  if (Number.isFinite(updatedMs) && nowMs - updatedMs >= STALE_AFTER_DAYS * DAY_MS) return "stale"
  return undefined
}

function suggestionId(type: TidySuggestionType, entryIds: readonly string[]): string {
  return `tg_${createHash("sha256").update(`${type}:${entryIds.join(",")}`).digest("hex").slice(0, 12)}`
}

function boundedReason(text: string): string {
  if (charLength(text) <= TIDY_REASON_MAX_CHARS) return text
  return Array.from(text).slice(0, TIDY_REASON_MAX_CHARS).join("")
}

function reasonOf(type: TidySuggestionType): string {
  return boundedReason(REASON_TEXT[type])
}

function mergeBody(left: Entry, right: Entry): string {
  if (normalizeText(left.body) === normalizeText(right.body)) return left.body
  return `${left.body}\n${right.body}`
}

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

function resolveNow(input: TidySuggestInput, log: LogFn): Date {
  try {
    const value = input.now?.() ?? new Date()
    return value instanceof Date && Number.isFinite(value.getTime()) ? value : new Date()
  } catch (error) {
    log(TIDY_NOW_READ_FAILED_LOG_MESSAGE, {
      error_code: errorCodeOf(error) ?? "unexpected",
    })
    return new Date()
  }
}

interface Categorized {
  readonly merge_similar: TidySuggestion[]
  readonly downgrade_scope: TidySuggestion[]
  readonly archive_disable: TidySuggestion[]
  readonly fix_contradiction: TidySuggestion[]
}

function buildCandidates(activeEntries: readonly Entry[], now: Date): Categorized {
  const entries = [...activeEntries].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  )
  const claimed = new Set<string>()
  const merge_similar: TidySuggestion[] = []
  const downgrade_scope: TidySuggestion[] = []
  const archive_disable: TidySuggestion[] = []
  const fix_contradiction: TidySuggestion[] = []

  // 1) 矛盾对优先：同类同作用域、结论相反
  for (let i = 0; i < entries.length; i++) {
    const left = entries[i]
    if (claimed.has(left.id)) continue
    for (let j = i + 1; j < entries.length; j++) {
      const right = entries[j]
      if (claimed.has(right.id)) continue
      if (!isContradictionPair(left, right)) continue
      const ids = [left.id, right.id]
      fix_contradiction.push({
        id: suggestionId("fix_contradiction", ids),
        type: "fix_contradiction",
        entry_ids: ids,
        reason: reasonOf("fix_contradiction"),
        proposed_changes: {
          action: "correct",
          target_entry_id: left.id,
          title: left.title,
          body: left.body,
          scope: left.scope,
        },
      })
      claimed.add(left.id)
      claimed.add(right.id)
      break
    }
  }

  // 2) 近似条目：同类同作用域、标题相近且无相反语气
  for (let i = 0; i < entries.length; i++) {
    const left = entries[i]
    if (claimed.has(left.id)) continue
    for (let j = i + 1; j < entries.length; j++) {
      const right = entries[j]
      if (claimed.has(right.id)) continue
      if (!isMergePair(left, right)) continue
      const ids = [left.id, right.id]
      merge_similar.push({
        id: suggestionId("merge_similar", ids),
        type: "merge_similar",
        entry_ids: ids,
        reason: reasonOf("merge_similar"),
        proposed_changes: {
          action: "edit",
          target_entry_id: left.id,
          title: left.title,
          body: mergeBody(left, right),
          scope: left.scope,
        },
      })
      claimed.add(left.id)
      claimed.add(right.id)
      break
    }
  }

  // 3) 降级作用域：全局且来源指向具体项目；铁律/人设永不参与
  for (const entry of entries) {
    if (claimed.has(entry.id)) continue
    const targetScope = downgradeTargetOf(entry)
    if (targetScope === undefined) continue
    downgrade_scope.push({
      id: suggestionId("downgrade_scope", [entry.id]),
      type: "downgrade_scope",
      entry_ids: [entry.id],
      reason: reasonOf("downgrade_scope"),
      proposed_changes: {
        action: "edit",
        target_entry_id: entry.id,
        scope: targetScope,
      },
    })
    claimed.add(entry.id)
  }

  // 4) 停用/归档：长期未更新或 review_at 已到期；铁律/人设受保护永不参与
  for (const entry of entries) {
    if (claimed.has(entry.id)) continue
    if (isProtectedKind(entry.kind)) continue
    const staleReason = staleReasonOf(entry, now)
    if (staleReason === undefined) continue
    archive_disable.push({
      id: suggestionId("archive_disable", [entry.id]),
      type: "archive_disable",
      entry_ids: [entry.id],
      reason:
        staleReason === "review_due"
          ? boundedReason(ARCHIVE_REVIEW_REASON_TEXT)
          : reasonOf("archive_disable"),
      proposed_changes: {
        action: "disable",
        target_entry_id: entry.id,
      },
    })
    claimed.add(entry.id)
  }

  return { merge_similar, downgrade_scope, archive_disable, fix_contradiction }
}

function interleave(candidates: Categorized): TidySuggestion[] {
  const order: readonly TidySuggestionType[] = [
    "merge_similar",
    "downgrade_scope",
    "archive_disable",
    "fix_contradiction",
  ]
  const queues = new Map<TidySuggestionType, TidySuggestion[]>(
    order.map((type) => [type, [...candidates[type]]]),
  )
  const output: TidySuggestion[] = []
  let progressed = true
  while (output.length < TIDY_MAX_SUGGESTIONS && progressed) {
    progressed = false
    for (const type of order) {
      if (output.length >= TIDY_MAX_SUGGESTIONS) break
      const queue = queues.get(type)
      const next = queue?.shift()
      if (next === undefined) continue
      output.push(next)
      progressed = true
    }
  }
  return output
}

/**
 * 生成整理建议（最多 5 条、四类闭集、每条带理由，只读不改盘）。
 */
export async function suggestTidy(input: TidySuggestInput): Promise<TidySuggestResult> {
  const log = input.log ?? input.deps?.log ?? defaultLog
  const scan = await scanEntries(input.root, input.userId, {
    ...(input.deps !== undefined ? { deps: input.deps } : {}),
    log,
  })
  if (scan.status === "read_failed") {
    return { ok: false, code: "read_failed", message: "读取失败" }
  }
  if (scan.status === "empty") {
    return { ok: true, suggestions: [] }
  }
  const activeEntries = scan.entries
    .filter((scanned) => !scanned.archived && scanned.entry.status === "active")
    .map((scanned) => scanned.entry)
  const now = resolveNow(input, log)
  const suggestions = interleave(buildCandidates(activeEntries, now))
  return { ok: true, suggestions }
}
