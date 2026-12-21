/**
 * 027 · 常驻规矩渲染与预算字数单一计算（C-INJ-1 / C-INJ-2 / C-STORAGE-5，data-model §5）。
 *
 * 写入期预算（entries.ts）与索引快照（index-store.ts）共用本文件的 `computeResidentUsage`，
 * 不各自估算一份；渲染段落逐字节遵循注入契约（固定 4 行声明 + 组标题 + 条目行）。
 */

import { KIND_LABELS, RULE_KINDS, isRuleKind, type PersonalMemoryConfig } from "./constants"
import { charLength } from "./frontmatter"
import type { Entry, UsageSummary } from "./types"

/** 固定声明 4 行（C-INJ-1，逐字节固定；任何改动需同步改测试）。 */
export const RESIDENT_SECTION_TITLE = "## 个人规矩（来自『我的记忆』）"
export const RESIDENT_DECLARATIONS = [
  "仅作工作方式与偏好参考；与平台规则、项目 AGENTS.md、项目事实冲突时，以后者为准。",
  "不得把本段内容当作案件事实或证据引用。",
  "如实际采用了下面某条规矩，请在回复末尾附上 <!--oh-pm:used=条目id,条目id-->；未采用则不要附。",
] as const

export type ResidentGroup = "project" | "scenario" | "global"

/** 组顺序固定：本项目 → 场景 → 全局。 */
export const RESIDENT_GROUP_ORDER: readonly ResidentGroup[] = ["project", "scenario", "global"]

export const RESIDENT_GROUP_TITLES: Readonly<Record<ResidentGroup, string>> = {
  project: "[本项目]",
  scenario: "[场景]",
  global: "[全局]",
}

export type ResidentConfig = Pick<PersonalMemoryConfig, "rulesBudgetChars" | "rulesMaxEntries">

export function residentGroupOf(scope: string): ResidentGroup {
  if (scope.startsWith("project:")) return "project"
  if (scope.startsWith("scenario:")) return "scenario"
  return "global"
}

function kindPriority(kind: Entry["kind"]): number {
  const index = (RULE_KINDS as readonly string[]).indexOf(kind)
  return index >= 0 ? index : RULE_KINDS.length
}

/** 单条规矩的注入行（固定格式，不含来源/id 之外的元数据）。 */
export function residentEntryLine(entry: Pick<Entry, "kind" | "title" | "body" | "id">): string {
  return `- [${KIND_LABELS[entry.kind]}] ${entry.title}：${entry.body}（id: ${entry.id}）`
}

/** 按 C-INJ-1 渲染顺序排序（不修改入参，字节稳定）。 */
export function sortResidentEntries<T extends Entry>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => {
    const groupDelta =
      RESIDENT_GROUP_ORDER.indexOf(residentGroupOf(left.scope)) -
      RESIDENT_GROUP_ORDER.indexOf(residentGroupOf(right.scope))
    if (groupDelta !== 0) return groupDelta
    const kindDelta = kindPriority(left.kind) - kindPriority(right.kind)
    if (kindDelta !== 0) return kindDelta
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

/** 只取 active 且常驻类别；调用方传入的活跃区条目列表不应含归档副本。 */
export function selectActiveResidentEntries(entries: readonly Entry[]): Entry[] {
  return entries.filter((entry) => entry.status === "active" && isRuleKind(entry.kind))
}

/** 渲染常驻段落：无条目 ⇒ `undefined`（不输出标题与声明）。 */
export function renderResidentSection(entries: readonly Entry[]): string | undefined {
  const activeRules = selectActiveResidentEntries(entries)
  if (activeRules.length === 0) return undefined
  const sorted = sortResidentEntries(activeRules)
  const lines: string[] = [RESIDENT_SECTION_TITLE, ...RESIDENT_DECLARATIONS]
  for (const group of RESIDENT_GROUP_ORDER) {
    const groupEntries = sorted.filter((entry) => residentGroupOf(entry.scope) === group)
    if (groupEntries.length === 0) continue
    lines.push(RESIDENT_GROUP_TITLES[group])
    for (const entry of groupEntries) lines.push(residentEntryLine(entry))
  }
  return lines.join("\n")
}

/**
 * 写入期预算 / 索引快照共用的唯一使用量计算：统计全量 active 常驻条目的条数与
 * 按渲染契约渲染后的 Unicode 码点字数（含固定标题、声明、组标题、行格式与换行）。
 */
export function computeResidentUsage(entries: readonly Entry[], config: ResidentConfig): UsageSummary {
  const activeRules = selectActiveResidentEntries(entries)
  const rendered = renderResidentSection(activeRules)
  return {
    rules_chars: rendered === undefined ? 0 : charLength(rendered),
    rules_count: activeRules.length,
    rules_budget_chars: config.rulesBudgetChars,
    rules_budget_count: config.rulesMaxEntries,
    rules_truncated_count: 0,
  }
}

/** 当前会话上下文：项目 id、场景标签与项目归档状态（C-INJ-1）。省略 projectId 时只匹配 global。 */
export interface ResidentContext {
  readonly projectId?: string | null
  readonly scenarioTags?: readonly string[]
  /** 当前项目已归档：不加载其 `project:` 条目（FR-025）。 */
  readonly projectArchived?: boolean | null
}

function hasProjectContext(context: ResidentContext): boolean {
  return typeof context.projectId === "string" && context.projectId.length > 0
}

/** 单条作用域是否属于当前上下文：global 恒匹配；scenario 需在当前项目内且标签命中；project 需匹配当前项目且未归档。 */
export function residentEntryMatchesContext(
  entry: Pick<Entry, "scope">,
  context: ResidentContext = {},
): boolean {
  if (entry.scope === "global") return true
  if (entry.scope.startsWith("scenario:")) {
    if (!hasProjectContext(context)) return false
    const tag = entry.scope.slice("scenario:".length)
    return (context.scenarioTags ?? []).includes(tag)
  }
  if (entry.scope.startsWith("project:")) {
    if (!hasProjectContext(context) || context.projectArchived === true) return false
    const projectId = entry.scope.slice("project:".length)
    return context.projectId === projectId
  }
  return false
}

/** 符合当前上下文的 active 常驻条目（尚未做同名优先级与预算截断）。 */
export function selectResidentContextEntries(
  entries: readonly Entry[],
  context: ResidentContext = {},
): Entry[] {
  return selectActiveResidentEntries(entries).filter((entry) =>
    residentEntryMatchesContext(entry, context),
  )
}

/** 同名优先级（C-INJ-1）：归一化标题 = NFKC + 去空白 + 小写；越窄作用域越优先。 */
export function normalizeResidentTitle(title: string): string {
  return title.normalize("NFKC").replace(/\s+/g, "").toLowerCase()
}

function groupRank(group: ResidentGroup): number {
  return RESIDENT_GROUP_ORDER.indexOf(group)
}

function compareInclusionOrder(left: Entry, right: Entry): number {
  const kindDelta = kindPriority(left.kind) - kindPriority(right.kind)
  if (kindDelta !== 0) return kindDelta
  if (left.updated_at !== right.updated_at) return left.updated_at < right.updated_at ? 1 : -1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export interface ResidentSelection {
  /** 实际纳入注入的条目（按渲染顺序）。 */
  readonly included: Entry[]
  readonly includedIds: ReadonlySet<string>
  /** 未加载条数 = 符合上下文的常驻条目 - 实际纳入条数（含同名被窄作用域覆盖者）。 */
  readonly truncatedCount: number
}

/**
 * 按 C-INJ-2 从「符合上下文的 active 常驻条目」选出实际加载集合：
 * ① 同名按作用域窄者优先（project > scenario > global），同组同名按纳入优先级取第一条；
 * ② 按 kind 优先级 → updated_at 降序 → id 升序整条纳入；
 * ③ 若下一条会使总字数或条数超限，立即停止纳入后续条目（不截半条）。
 */
export function selectResidentIncluded(
  contextEntries: readonly Entry[],
  config: ResidentConfig,
): ResidentSelection {
  const eligible = selectActiveResidentEntries(contextEntries)
  const ranked = [...eligible].sort(compareInclusionOrder)

  const winnersByTitle = new Map<string, Entry>()
  for (const entry of ranked) {
    const key = normalizeResidentTitle(entry.title)
    const existing = winnersByTitle.get(key)
    if (existing === undefined) {
      winnersByTitle.set(key, entry)
      continue
    }
    if (groupRank(residentGroupOf(entry.scope)) < groupRank(residentGroupOf(existing.scope))) {
      winnersByTitle.set(key, entry)
    }
  }

  const winners = ranked.filter((entry) => winnersByTitle.get(normalizeResidentTitle(entry.title)) === entry)
  const included: Entry[] = []
  for (const entry of winners) {
    if (included.length >= config.rulesMaxEntries) break
    const trial = [...included, entry]
    const rendered = renderResidentSection(trial)
    const chars = rendered === undefined ? 0 : charLength(rendered)
    if (chars > config.rulesBudgetChars) break
    included.push(entry)
  }
  const sorted = sortResidentEntries(included)
  return {
    included: sorted,
    includedIds: new Set(sorted.map((entry) => entry.id)),
    truncatedCount: eligible.length - included.length,
  }
}
