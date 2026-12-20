/**
 * 027 · 轻量生效提示标记协议（C-INJ-7 / FR-029）：
 * - 只识别回复文本末尾的 `<!--oh-pm:used=pm_xxx,pm_yyy-->`（其后仅允许空白/换行）；
 * - 最多 5 个 id，每个必须匹配 `pm_[a-z0-9]{12}`；不合法时不提示、不报错，但标记仍被剥离；
 * - 提示过滤：与本次注入 entryIds 取交集、偏好 off 丢弃、每会话默认 ≤2、同条目当天（本地时区）一次。
 */

import { personalMemoryConfig } from "./constants"
import { isEntryId } from "./paths"

export const APPLY_HINT_PREFERENCE_KEY = "personalMemory.applyHint"
export const APPLY_HINT_MARKER_MAX_IDS = 5

const TAIL_USED_MARKER = /<!--oh-pm:used=((?:(?!-->)[\s\S])*)-->\s*$/

export interface StripApplyHintMarkerResult {
  /** 剥离标记后的回复文本；未命中时与输入逐字节一致。 */
  readonly text: string
  /** 是否命中文末标记（即使 id 列表不合法也会剥离）。 */
  readonly matched: boolean
  /** 通过格式与数量校验的 id 列表（按出现顺序去重）；不合法时为空数组。 */
  readonly ids: readonly string[]
}

function parseUsedIds(raw: string): string[] {
  const tokens = raw.split(",").map((token) => token.trim())
  if (tokens.length === 0 || tokens.length > APPLY_HINT_MARKER_MAX_IDS) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (!isEntryId(token)) return []
    if (seen.has(token)) continue
    seen.add(token)
    ids.push(token)
  }
  return ids
}

/**
 * 剥离文末生效提示标记并解析 id。
 * 未命中（无标记或标记后仍有非空白内容）⇒ 原文不变；命中但 id 非法/超过 5 个 ⇒ 仍剥离，ids 为空。
 */
export function stripApplyHintMarker(replyText: string): StripApplyHintMarkerResult {
  const match = TAIL_USED_MARKER.exec(replyText)
  if (match === null) return { text: replyText, matched: false, ids: [] }
  const ids = parseUsedIds(match[1] ?? "")
  return {
    text: replyText.slice(0, match.index).trimEnd(),
    matched: true,
    ids,
  }
}

/** 部署本地时区的 `YYYY-MM-DD`（用于「同条目当天只提示一次」）。 */
export function localDateStamp(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function isApplyHintPreferenceOff(value: string | null | undefined): boolean {
  return value === "off"
}

export type ApplyHintDropReason =
  | "not_injected"
  | "preference_off"
  | "same_day"
  | "session_limit"
  | "duplicate"

export interface ApplyHintDecision {
  readonly entryId: string
  readonly accepted: boolean
  readonly reason?: ApplyHintDropReason
}

export interface ApplyHintFilterInput {
  /** `stripApplyHintMarker` 解析出的 id 列表（保持回复中的顺序）。 */
  readonly ids: readonly string[]
  /** 本次请求实际注入的 entryIds（旁路；缺失视为空集）。 */
  readonly injectedEntryIds?: readonly string[]
  /** 账号偏好 `personalMemory.applyHint` 的值。 */
  readonly applyHint?: string | null
  /** 本会话已提示次数。 */
  readonly applyHintsShown?: number
  /** 本会话各条目最近一次提示的本地日期 `YYYY-MM-DD`。 */
  readonly applyHintByEntry?: Readonly<Record<string, string>>
  /** 覆盖每会话上限（默认读 `OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION`，默认 2）。 */
  readonly limit?: number
  readonly now?: Date
  readonly env?: Record<string, string | undefined>
}

export interface ApplyHintFilterResult {
  readonly acceptedEntryIds: readonly string[]
  readonly decisions: readonly ApplyHintDecision[]
  readonly applyHintsShown: number
  readonly applyHintByEntry: Readonly<Record<string, string>>
  readonly today: string
}

/**
 * 纯函数过滤：不修改入参状态。按契约顺序判定并给出每条 id 的去向：
 * 不在注入集合 → not_injected；偏好 off → preference_off；达会话上限 → session_limit；
 * 当天已提示 → same_day；否则接受并累加计数/写入当天日期。
 */
export function filterApplyHints(input: ApplyHintFilterInput): ApplyHintFilterResult {
  const now = input.now ?? new Date()
  const today = localDateStamp(now)
  const injected = new Set(input.injectedEntryIds ?? [])
  const preferenceOff = isApplyHintPreferenceOff(input.applyHint)
  const limit = input.limit ?? personalMemoryConfig(input.env ?? process.env).applyHintsPerSession
  const initialShown = input.applyHintsShown
  let shown =
    typeof initialShown === "number" && Number.isFinite(initialShown) && initialShown > 0
      ? Math.floor(initialShown)
      : 0
  const byEntry: Record<string, string> = { ...input.applyHintByEntry }
  const acceptedEntryIds: string[] = []
  const decisions: ApplyHintDecision[] = []
  const seen = new Set<string>()

  for (const entryId of input.ids) {
    if (seen.has(entryId)) {
      decisions.push({ entryId, accepted: false, reason: "duplicate" })
      continue
    }
    seen.add(entryId)
    if (!injected.has(entryId)) {
      decisions.push({ entryId, accepted: false, reason: "not_injected" })
      continue
    }
    if (preferenceOff) {
      decisions.push({ entryId, accepted: false, reason: "preference_off" })
      continue
    }
    if (shown >= limit) {
      decisions.push({ entryId, accepted: false, reason: "session_limit" })
      continue
    }
    if (byEntry[entryId] === today) {
      decisions.push({ entryId, accepted: false, reason: "same_day" })
      continue
    }
    acceptedEntryIds.push(entryId)
    shown += 1
    byEntry[entryId] = today
    decisions.push({ entryId, accepted: true })
  }

  return {
    acceptedEntryIds,
    decisions,
    applyHintsShown: shown,
    applyHintByEntry: byEntry,
    today,
  }
}
