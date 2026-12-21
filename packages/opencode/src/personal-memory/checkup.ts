/**
 * 027 · 记忆体检领域模块（FR-049 / data-model §11.2 / C-API-4）。
 *
 * 六类问题固定枚举：
 * - broken_supersedes：supersedes / superseded_by 指向不存在或状态异常的条目；
 * - invalid_scenario_tag：作用域场景标签不在闭集内；
 * - archived_project_ref：project:<id> 指向已归档或不存在的项目；
 * - missing_source：缺少来源或来源记录不完整；
 * - over_budget_rules：常驻规则按当前生效作用域计算超出预算；
 * - duplicate_title：存在重复标题条目。
 *
 * 只报告、不修复、不写盘；无问题时明确返回 `issues: []` 与「没有发现问题」。
 */

import { archiveStatesOf, projectMetaOf, type ProjectMemberTarget } from "@opencode-ai/auth/project-member"
import { readFile } from "node:fs/promises"
import {
  SCENARIO_TAGS,
  isRuleKind,
  personalMemoryConfig,
  type PersonalMemoryConfig,
} from "./constants"
import { isEntrySourceType } from "./frontmatter"
import { isEntryId } from "./paths"
import {
  normalizeResidentTitle,
  computeResidentUsage,
  residentEntryMatchesContext,
  type ResidentContext,
} from "./resident-usage"
import { scenarioPg, scenarioTagsForType } from "./scenario"
import { errorCodeOf, scanEntries, type LogFn, type StorageDeps } from "./storage"
import type { Entry, EntryStatus } from "./types"

export const CHECKUP_ISSUE_TYPES = [
  "broken_supersedes",
  "invalid_scenario_tag",
  "archived_project_ref",
  "missing_source",
  "over_budget_rules",
  "duplicate_title",
] as const

export type CheckupIssueType = (typeof CHECKUP_ISSUE_TYPES)[number]

export const CHECKUP_NO_ISSUES_MESSAGE = "没有发现问题"
export const CHECKUP_PROJECT_STATE_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 体检项目状态读取失败"
export const CHECKUP_SKIPPED_ENTRY_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 体检损坏条目读取失败"

export interface CheckupIssue {
  readonly type: CheckupIssueType
  readonly entry_ids: readonly string[]
  readonly message: string
}

export interface CheckupProjectState {
  readonly archived?: boolean
  readonly exists?: boolean
  /** `auth.project_meta.type`（`private` / `shared`）；用于派生真实注入上下文的场景标签。 */
  readonly type?: string | null
}

export type CheckupProjectReader = (
  projectIds: readonly string[],
) => Promise<Map<string, CheckupProjectState>>

export interface CheckupInput {
  readonly root: string
  readonly userId: string
  readonly env?: Record<string, string | undefined>
  readonly now?: () => Date
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
  /** 项目归档/存在状态读源；省略时走 PG（未配置则视为未知、不误报）。 */
  readonly projectReader?: CheckupProjectReader
}

export type CheckupResult =
  | {
      readonly ok: true
      readonly checked_count: number
      readonly issues: CheckupIssue[]
      readonly message?: string
    }
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

/** 用调用方已有的 PG 句柄构造项目状态读源（归档态 + 项目类型；存在性未提供的不猜）。 */
export function createPgCheckupProjectReader(db: ProjectMemberTarget): CheckupProjectReader {
  return async (projectIds) => {
    const archives = await archiveStatesOf(db, projectIds)
    const meta = await projectMetaOf(db, projectIds)
    const map = new Map<string, CheckupProjectState>()
    for (const [projectId, state] of archives) {
      const projectMeta = meta.get(projectId)
      map.set(projectId, {
        archived: state.archived,
        exists: true,
        ...(projectMeta !== undefined ? { type: projectMeta.type } : {}),
      })
    }
    for (const [projectId, projectMeta] of meta) {
      if (map.has(projectId)) continue
      map.set(projectId, { type: projectMeta.type })
    }
    return map
  }
}

interface LooseEntry {
  readonly id: string
  readonly kind?: string
  readonly scope?: string
  readonly status?: string
  readonly title?: string
  readonly sourcePresent: boolean
  readonly sourceType?: string
  readonly sourceRef?: string
  readonly supersedes?: string | null
  readonly supersededBy?: string | null
}

function looseScalar(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === "string" ? parsed : trimmed
    } catch {
      return trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

/**
 * 宽松 frontmatter 解析：只供体检检查被严格解析器跳过的损坏条目
 * （例如非法场景标签、空来源），不用于任何写入或修复。
 */
function parseLooseEntry(text: string, fallbackId: string): LooseEntry {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/)
  const top: Record<string, string | null> = {}
  let sourcePresent = false
  let sourceType: string | undefined
  let sourceRef: string | undefined
  let sourceRest: string | undefined
  let inSource = false
  let hasFrontmatter = false

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (index === 0) {
      if (line.trimEnd() !== "---") break
      hasFrontmatter = true
      continue
    }
    if (line.trimEnd() === "---") break
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue
    if (/^\s+/.test(line)) {
      if (!inSource) continue
      const body = line.trim()
      const colon = body.indexOf(":")
      if (colon <= 0) continue
      const key = body.slice(0, colon).trim()
      const value = looseScalar(body.slice(colon + 1))
      if (key === "type") sourceType = value ?? undefined
      else if (key === "ref") sourceRef = value ?? undefined
      continue
    }
    inSource = false
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]
    const rawValue = match[2] ?? ""
    if (key === "source") {
      sourcePresent = true
      const trimmed = rawValue.trim()
      if (trimmed === "" || trimmed === "null" || trimmed === "~") {
        inSource = trimmed === ""
      } else {
        sourceRest = trimmed
      }
      continue
    }
    top[key] = looseScalar(rawValue)
  }

  if (!hasFrontmatter) {
    return { id: fallbackId, sourcePresent: false }
  }

  const rawId = top["id"]
  const parsedId = typeof rawId === "string" && isEntryId(rawId) ? rawId : fallbackId
  // 非空 source 行但非块格式（如行内映射）无法拆 type/ref ⇒ 视为来源不完整
  if (sourceRest !== undefined) {
    sourceType = undefined
    sourceRef = undefined
  }
  const kind = top["kind"] ?? undefined
  const scope = top["scope"] ?? undefined
  const status = top["status"] ?? undefined
  const title = top["title"] ?? undefined
  return {
    id: parsedId,
    ...(kind !== undefined ? { kind } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(title !== undefined ? { title } : {}),
    sourcePresent,
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(sourceRef !== undefined ? { sourceRef } : {}),
    supersedes: top["supersedes"] ?? null,
    supersededBy: top["superseded_by"] ?? null,
  }
}

function isLooseSourceValid(entry: LooseEntry): boolean {
  if (!entry.sourcePresent) return false
  if (entry.sourceType === undefined || !isEntrySourceType(entry.sourceType)) return false
  if (entry.sourceRef === undefined) return false
  if (entry.sourceRef.trim().length === 0) return false
  if (/[\r\n]/.test(entry.sourceRef)) return false
  return true
}

function projectIdOfScope(scope: string | undefined): string | undefined {
  if (scope === undefined || !scope.startsWith("project:")) return undefined
  const projectId = scope.slice("project:".length)
  return projectId.length > 0 ? projectId : undefined
}

function scenarioTagOfScope(scope: string | undefined): string | undefined {
  if (scope === undefined || !scope.startsWith("scenario:")) return undefined
  return scope.slice("scenario:".length)
}

function isScenarioTagValid(tag: string): boolean {
  return (SCENARIO_TAGS as readonly string[]).includes(tag)
}

interface OverBudgetFinding {
  readonly ids: string[]
  readonly rulesCount: number
  readonly rulesChars: number
  readonly maxCount: number
  readonly maxChars: number
}

const SCENARIO_ONLY_CONTEXT_PROJECT_ID = "\u0000scenario-only-context"

function findOverBudget(
  activeRules: readonly Entry[],
  config: PersonalMemoryConfig,
  projectStates: ReadonlyMap<string, CheckupProjectState>,
): OverBudgetFinding[] {
  if (activeRules.length === 0) return []
  const projectIds = new Set<string>()
  const scenarioTags = new Set<string>()
  for (const entry of activeRules) {
    const projectId = projectIdOfScope(entry.scope)
    if (projectId !== undefined) projectIds.add(projectId)
    const tag = scenarioTagOfScope(entry.scope)
    if (tag !== undefined && isScenarioTagValid(tag)) scenarioTags.add(tag)
  }

  // 真实注入上下文：无项目（仅全局）、每个项目（全局 + 该项目 + 其类型派生的场景标签），
  // 以及无项目引用时仍可能生效的场景标签上下文；判定一律复用 residentEntryMatchesContext。
  const contexts: ResidentContext[] = [{}]
  for (const projectId of Array.from(projectIds).sort()) {
    const state = projectStates.get(projectId)
    contexts.push({
      projectId,
      scenarioTags: scenarioTagsForType(state?.type),
      ...(state?.archived === true ? { projectArchived: true } : {}),
    })
  }
  for (const tag of Array.from(scenarioTags).sort()) {
    contexts.push({ projectId: SCENARIO_ONLY_CONTEXT_PROJECT_ID, scenarioTags: [tag] })
  }

  const seen = new Set<string>()
  const findings: OverBudgetFinding[] = []
  for (const context of contexts) {
    const subset = activeRules.filter((entry) => residentEntryMatchesContext(entry, context))
    if (subset.length === 0) continue
    const ids = subset.map((entry) => entry.id).sort()
    const key = ids.join(",")
    if (seen.has(key)) continue
    seen.add(key)
    const usage = computeResidentUsage(subset, config)
    if (
      usage.rules_count > usage.rules_budget_count ||
      usage.rules_chars > usage.rules_budget_chars
    ) {
      findings.push({
        ids,
        rulesCount: usage.rules_count,
        rulesChars: usage.rules_chars,
        maxCount: usage.rules_budget_count,
        maxChars: usage.rules_budget_chars,
      })
    }
  }
  return findings
}

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

export async function runCheckup(input: CheckupInput): Promise<CheckupResult> {
  const env = input.env ?? process.env
  const log = input.log ?? input.deps?.log ?? defaultLog
  const scan = await scanEntries(input.root, input.userId, {
    ...(input.deps !== undefined ? { deps: input.deps } : {}),
    log,
  })
  if (scan.status === "read_failed") {
    return { ok: false, code: "read_failed", message: "读取失败" }
  }
  if (scan.status === "empty") {
    return { ok: true, checked_count: 0, issues: [], message: CHECKUP_NO_ISSUES_MESSAGE }
  }

  const entries = scan.entries
  const looseEntries: LooseEntry[] = []
  for (const skipped of scan.skipped) {
    const fallbackId = skipped.relativePath
      .slice(skipped.relativePath.lastIndexOf("/") + 1)
      .replace(/\.md$/, "")
    let text: string
    try {
      text =
        input.deps?.readText !== undefined
          ? await input.deps.readText(skipped.absolutePath)
          : await readFile(skipped.absolutePath, "utf8")
    } catch (error) {
      log(CHECKUP_SKIPPED_ENTRY_READ_FAILED_LOG_MESSAGE, {
        error_code: errorCodeOf(error) ?? "read_failed",
      })
      return { ok: false, code: "read_failed", message: "读取失败" }
    }
    looseEntries.push(parseLooseEntry(text, isEntryId(fallbackId) ? fallbackId : skipped.relativePath))
  }

  const issues: CheckupIssue[] = []

  // 1) 断链 supersedes / superseded_by
  const knownStatus = new Map<string, EntryStatus | undefined>()
  const knownIds = new Set<string>()
  for (const scanned of entries) {
    knownIds.add(scanned.entry.id)
    knownStatus.set(scanned.entry.id, scanned.entry.status)
  }
  for (const loose of looseEntries) {
    if (!knownIds.has(loose.id)) {
      knownIds.add(loose.id)
      knownStatus.set(loose.id, undefined)
    }
  }
  const brokenTargets = (sourceId: string, target: string | null | undefined): boolean => {
    if (typeof target !== "string" || target.trim() === "") return false
    if (target === sourceId) return true
    if (!knownIds.has(target)) return true
    const status = knownStatus.get(target)
    return status === "disabled"
  }
  const brokenIssues: CheckupIssue[] = []
  for (const scanned of entries) {
    const { entry } = scanned
    if (brokenTargets(entry.id, entry.supersedes) || brokenTargets(entry.id, entry.superseded_by)) {
      brokenIssues.push({
        type: "broken_supersedes",
        entry_ids: [entry.id],
        message: "这条记录的前后版本关联已断开，请核对归档区",
      })
    }
  }
  for (const loose of looseEntries) {
    if (brokenTargets(loose.id, loose.supersedes) || brokenTargets(loose.id, loose.supersededBy)) {
      brokenIssues.push({
        type: "broken_supersedes",
        entry_ids: [loose.id],
        message: "这条记录的前后版本关联已断开，请核对归档区",
      })
    }
  }
  brokenIssues.sort((a, b) => a.entry_ids[0].localeCompare(b.entry_ids[0]))
  issues.push(...brokenIssues)

  // 2) 无效场景标签（合法条目由解析器保证；宽松检查损坏文件）
  for (const loose of looseEntries) {
    const tag = scenarioTagOfScope(loose.scope)
    if (tag !== undefined && !isScenarioTagValid(tag)) {
      issues.push({
        type: "invalid_scenario_tag",
        entry_ids: [loose.id],
        message: "场景标签无效或不可用，请重新选择适用范围",
      })
    }
  }

  // 3) 指向已归档 / 不存在项目
  const projectRefs = new Map<string, string[]>()
  const addProjectRef = (projectId: string, entryId: string): void => {
    const existing = projectRefs.get(projectId)
    if (existing === undefined) projectRefs.set(projectId, [entryId])
    else existing.push(entryId)
  }
  for (const scanned of entries) {
    const projectId = projectIdOfScope(scanned.entry.scope)
    if (projectId !== undefined) addProjectRef(projectId, scanned.entry.id)
  }
  for (const loose of looseEntries) {
    const projectId = projectIdOfScope(loose.scope)
    if (projectId !== undefined) addProjectRef(projectId, loose.id)
  }
  let projectStates = new Map<string, CheckupProjectState>()
  if (projectRefs.size > 0) {
    const projectIds = Array.from(projectRefs.keys()).sort()
    let states: Map<string, CheckupProjectState>
    try {
      if (input.projectReader !== undefined) {
        states = await input.projectReader(projectIds)
      } else {
        const db = scenarioPg(env)
        states = db === undefined ? new Map() : await createPgCheckupProjectReader(db)(projectIds)
      }
    } catch (error) {
      log(CHECKUP_PROJECT_STATE_READ_FAILED_LOG_MESSAGE, {
        error_code: errorCodeOf(error) ?? "read_failed",
      })
      return { ok: false, code: "read_failed", message: "读取失败" }
    }
    projectStates = states
    for (const projectId of projectIds) {
      const state = states.get(projectId)
      if (state === undefined) continue
      const entryIds = Array.from(new Set(projectRefs.get(projectId) ?? [])).sort()
      if (state.archived === true) {
        issues.push({
          type: "archived_project_ref",
          entry_ids: entryIds,
          message: "这条记录指向的项目已归档，可找回项目或调整适用范围",
        })
      } else if (state.exists === false) {
        issues.push({
          type: "archived_project_ref",
          entry_ids: entryIds,
          message: "这条记录指向的项目不存在，请调整适用范围",
        })
      }
    }
  }

  // 4) 缺少来源 / 来源不完整（合法条目由解析器保证；宽松检查损坏文件）
  for (const loose of looseEntries) {
    if (!isLooseSourceValid(loose)) {
      issues.push({
        type: "missing_source",
        entry_ids: [loose.id],
        message: "这条记录缺少来源信息或来源不完整，建议补全",
      })
    }
  }

  // 5) 常驻规则超预算（按当前生效作用域计算，不拿全库总量冒充）
  const config = input.config ?? personalMemoryConfig(env)
  const activeRules = entries
    .filter(
      (scanned) =>
        !scanned.archived && scanned.entry.status === "active" && isRuleKind(scanned.entry.kind),
    )
    .map((scanned) => scanned.entry)
  for (const finding of findOverBudget(activeRules, config, projectStates)) {
    issues.push({
      type: "over_budget_rules",
      entry_ids: finding.ids,
      message: `常驻规则超出上限（${finding.rulesCount} 条、${finding.rulesChars} 字），建议合并、缩小生效范围或停用部分条目`,
    })
  }

  // 6) 重复标题（活跃条目 + 可读取的损坏条目中的活跃条目）
  const titleGroups = new Map<string, { title: string; ids: string[] }>()
  const addTitle = (entryId: string, title: string | undefined): void => {
    if (title === undefined || title.trim() === "") return
    const key = normalizeResidentTitle(title)
    if (key === "") return
    const existing = titleGroups.get(key)
    if (existing === undefined) titleGroups.set(key, { title, ids: [entryId] })
    else existing.ids.push(entryId)
  }
  for (const scanned of entries) {
    if (!scanned.archived && scanned.entry.status === "active") {
      addTitle(scanned.entry.id, scanned.entry.title)
    }
  }
  for (const loose of looseEntries) {
    if (loose.status === undefined || loose.status === "active") {
      addTitle(loose.id, loose.title)
    }
  }
  const duplicateGroups = Array.from(titleGroups.values())
    .filter((group) => group.ids.length > 1)
    .map((group) => ({ ids: Array.from(new Set(group.ids)).sort() }))
    .filter((group) => group.ids.length > 1)
    .sort((a, b) => a.ids.join(",").localeCompare(b.ids.join(",")))
  for (const group of duplicateGroups) {
    issues.push({
      type: "duplicate_title",
      entry_ids: group.ids,
      message: "存在重复标题条目，请核对是否重复创建或合并",
    })
  }

  const checked_count = entries.length + looseEntries.length
  if (issues.length === 0) {
    return {
      ok: true,
      checked_count,
      issues: [],
      message: CHECKUP_NO_ISSUES_MESSAGE,
    }
  }
  return { ok: true, checked_count, issues }
}
