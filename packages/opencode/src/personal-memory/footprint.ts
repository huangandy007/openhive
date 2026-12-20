/**
 * 027 · 工作足迹领域模块（C-API-6 / C-TOOL-4 / FR-046、FR-047；data-model §9）。
 *
 * 约束：
 * - 只读派生：不落条目、不进索引、不进注入、不写磁盘；
 * - 输出**严格字段投影**：只有月份 / 项目类型 / 时间范围 / 文档类型与计数 / 年度聚合计数；
 *   项目名、案件名、人名、金额、路径、会话标题、文件名等一律不进入结果；
 * - 近 12 个月按 (月, 项目类型) 聚合；更早的年份折叠为年度计数；
 * - 偏好键 `personalMemory.workFootprint` 默认 `on`，仅显式 `"off"` / `false` 关闭；
 *   关闭时立即停止派生（不调用数据源、不读盘）；
 * - 偏好读取失败 fail-open 按开启处理并记固定日志（只记固定字段与错误码）；
 * - 数据源读取失败返回固定 `read_failed`，不泄露异常正文。
 */

import {
  archiveStatesOf,
  membershipsOf,
  ownersOf,
  projectMetaOf,
  type ProjectMemberTarget,
} from "@opencode-ai/auth/project-member"
import { readPreferences, type PreferenceTarget } from "@opencode-ai/auth/preference"
import { projectDirectory } from "@opencode-ai/auth/workspace"
import { dataRoot, userDatabasePath } from "@opencode-ai/core/database/router"
import { Database } from "bun:sqlite"
import { existsSync, type Dir, type Stats } from "node:fs"
import { opendir, realpath, stat } from "node:fs/promises"
import { extname, join, relative } from "node:path"
import type { PersonalMemoryConfig } from "./constants"
import { charLength } from "./frontmatter"
import { isSafePathSegment } from "./paths"
import { scenarioPg } from "./scenario"
import { errorCodeOf, type LogFn, type StorageDeps } from "./storage"

export const WORK_FOOTPRINT_PREFERENCE_KEY = "personalMemory.workFootprint" as const
export const WORK_FOOTPRINT_DISABLED_CODE = "disabled" as const
export const WORK_FOOTPRINT_DISABLED_MESSAGE = "工作足迹已关闭"
export const WORK_FOOTPRINT_READ_FAILED_CODE = "read_failed" as const
export const WORK_FOOTPRINT_READ_FAILED_MESSAGE = "读取工作足迹失败，请稍后再试"
export const WORK_FOOTPRINT_PREFERENCE_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 工作足迹偏好读取失败，按开启处理"
export const WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE = "[personal-memory] 工作足迹读取失败"
export const WORK_FOOTPRINT_NOW_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 工作足迹时间获取失败，按当前时间处理"
export const WORK_FOOTPRINT_UNSAFE_PROJECT_LOG_MESSAGE =
  "[personal-memory] 工作足迹项目路径不安全，已跳过"

/**
 * 文档扫描边界（防止超大/超深目录拖挂请求）：
 * - 深度：项目目录为 0；深度 8 的目录内文件仍计入，深度 9 起不再进入；
 * - 条目：单次派生跨所有项目最多检查 1000 个目录项（隐藏项/目录也占额度），达到即停止。
 */
export const WORK_FOOTPRINT_MAX_DOCUMENT_DEPTH = 8
export const WORK_FOOTPRINT_MAX_DOCUMENT_ENTRIES = 1000

/** 含外层 JSON 的输出上限（C-TOOL-4）。 */
export const WORK_FOOTPRINT_MAX_CHARS = 300

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

function logOf(input: {
  readonly log?: LogFn
  readonly deps?: StorageDeps
}): LogFn {
  return input.log ?? input.deps?.log ?? defaultLog
}

export const WORK_FOOTPRINT_EMPTY_SUMMARY = "近 12 个月暂无工作足迹。"

export type WorkFootprintPreference = "on" | "off"

export interface WorkFootprintPreferenceInput {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
  /** 测试或调用方注入的读写句柄；省略时按 `PG_*` 环境变量建连（未配置视为默认开启）。 */
  readonly target?: PreferenceTarget
}

export type WorkFootprintPreferenceReader = (input: {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
}) => Promise<WorkFootprintPreference | boolean>

/** 仅显式 `"off"` / `false` 视为关闭；其余（`"on"` / `true` / 缺省）都默认开启。 */
export function isWorkFootprintPreferenceOff(value: unknown): boolean {
  return value === "off" || value === false
}

/**
 * 读取账号的 `personalMemory.workFootprint` 偏好（默认 `on`）。
 * PG 未配置 ⇒ 不查库，按默认 `on`；查询异常向上抛出，由调用方捕获后 fail-open 记固定日志。
 */
export async function readWorkFootprintPreference(
  input: WorkFootprintPreferenceInput,
): Promise<WorkFootprintPreference> {
  const target = input.target ?? scenarioPg(input.env)
  if (target === undefined) return "on"
  const preferences = await readPreferences(target, input.userId)
  return isWorkFootprintPreferenceOff(preferences[WORK_FOOTPRINT_PREFERENCE_KEY]) ? "off" : "on"
}

/* -------------------------------------------------------------------------- */
/* 可注入数据源（离线确定性测试 + 路由复用共享 PG 句柄）                         */
/* -------------------------------------------------------------------------- */

export interface WorkFootprintProjectRecord {
  readonly projectId: string
  readonly type?: string | null
  /** Date / ISO 字符串 / Unix 秒或毫秒。 */
  readonly joinedAt?: Date | string | number | null
  readonly [extra: string]: unknown
}

export interface WorkFootprintSessionRecord {
  readonly projectId: string
  readonly at?: Date | string | number | null
  readonly [extra: string]: unknown
}

export interface WorkFootprintDocumentRecord {
  readonly projectId: string
  readonly at?: Date | string | number | null
  readonly extension?: string | null
  readonly [extra: string]: unknown
}

export interface WorkFootprintSourceData {
  readonly projects: readonly WorkFootprintProjectRecord[]
  readonly sessions: readonly WorkFootprintSessionRecord[]
  readonly documents: readonly WorkFootprintDocumentRecord[]
}

export interface WorkFootprintSourceContext {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
  readonly now: Date
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
}

export type WorkFootprintSource = (
  context: WorkFootprintSourceContext,
) => Promise<WorkFootprintSourceData>

const EMPTY_SOURCE_DATA: WorkFootprintSourceData = {
  projects: [],
  sessions: [],
  documents: [],
}

/** 用调用方已有的 PG 句柄构造数据源（避免与路由再开第二个 PGlite 客户端）。 */
export function createPgWorkFootprintSource(db: ProjectMemberTarget): WorkFootprintSource {
  return async (context) => loadPgWorkFootprintSource(db, context.userId, context)
}

const FOOTPRINT_DOC_EXTENSIONS = new Set([
  "xlsx",
  "xls",
  "csv",
  "doc",
  "docx",
  "md",
  "txt",
  "rtf",
  "pdf",
  "ppt",
  "pptx",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
])

function isFootprintDocumentExtension(extension: string): boolean {
  return FOOTPRINT_DOC_EXTENSIONS.has(extension.trim().toLowerCase().replace(/^\./, ""))
}

/** 读当前用户自己的 SQLite 会话元数据：只取 project_id 与 time_created 两列。 */
function loadUserSessionRecords(
  context: WorkFootprintSourceContext,
  userId: string,
  projectIds: ReadonlySet<string>,
): WorkFootprintSessionRecord[] {
  const path = userDatabasePath(dataRoot(context.env), userId)
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true })
  try {
    const hasSessionTable = db
      .query("select name from sqlite_master where type = 'table' and name = 'session'")
      .get()
    if (hasSessionTable === null) return []
    const rows = db
      .query<{ project_id: string; time_created: number }, []>(
        "select project_id, time_created from session",
      )
      .all()
    const output: WorkFootprintSessionRecord[] = []
    for (const row of rows) {
      const projectId = typeof row.project_id === "string" ? row.project_id : ""
      const createdAt = row.time_created
      if (projectId === "" || !projectIds.has(projectId)) continue
      if (!Number.isFinite(createdAt) || createdAt <= 0) continue
      output.push({ projectId, at: createdAt })
    }
    return output
  } finally {
    db.close()
  }
}

interface DocumentScanBudget {
  remaining: number
}

interface ProjectDocumentTarget {
  readonly projectId: string
  readonly ownerId: string
}

async function walkProjectDocuments(
  directory: string,
  projectId: string,
  output: WorkFootprintDocumentRecord[],
  budget: DocumentScanBudget,
  depth: number,
): Promise<void> {
  const directoryHandle: Dir | undefined = await opendir(directory).catch((error: unknown) => {
    if (errorCodeOf(error) === "ENOENT") return undefined
    throw error
  })
  if (directoryHandle === undefined) return
  for await (const entry of directoryHandle) {
    if (budget.remaining <= 0) return
    budget.remaining -= 1
    // 跳过隐藏目录/文件与依赖目录：只统计项目产出文档，不把仓库内部文件算进来
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (depth < WORK_FOOTPRINT_MAX_DOCUMENT_DEPTH) {
        await walkProjectDocuments(full, projectId, output, budget, depth + 1)
      }
      continue
    }
    if (!entry.isFile()) continue
    const extension = extname(entry.name)
    if (!isFootprintDocumentExtension(extension)) continue
    let info: Stats
    try {
      info = await stat(full)
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT") continue
      throw error
    }
    if (!info.isFile()) continue
    output.push({ projectId, at: info.mtimeMs, extension })
  }
}

/**
 * 解析项目目录归属（`#009-03`）：先按安全路径段守卫，再用 realpath 确认解析结果
 * 恰好落在 `<root>/<ownerId>/<projectId>` 两层内（防穿越与符号链接/junction 越界）。
 */
async function resolveProjectDirectory(
  log: LogFn,
  root: string,
  rootReal: string,
  target: ProjectDocumentTarget,
): Promise<string | undefined> {
  if (!isSafePathSegment(target.ownerId) || !isSafePathSegment(target.projectId)) {
    log(WORK_FOOTPRINT_UNSAFE_PROJECT_LOG_MESSAGE, { error_code: "invalid_path_segment" })
    return undefined
  }
  let resolved: string
  try {
    resolved = await realpath(projectDirectory(root, target.ownerId, target.projectId))
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return undefined
    throw error
  }
  const segments = relative(rootReal, resolved).split(/[\\/]+/)
  if (
    segments.length !== 2 ||
    segments[0] !== target.ownerId ||
    segments[1] !== target.projectId
  ) {
    log(WORK_FOOTPRINT_UNSAFE_PROJECT_LOG_MESSAGE, { error_code: "unsafe_project_directory" })
    return undefined
  }
  return resolved
}

/** 读项目目录里的产出文档类型与数量（只留 projectId / mtime / extension）。 */
async function loadProjectDocumentRecords(
  context: WorkFootprintSourceContext,
  log: LogFn,
  targets: readonly ProjectDocumentTarget[],
): Promise<WorkFootprintDocumentRecord[]> {
  if (targets.length === 0) return []
  let rootReal: string
  try {
    rootReal = await realpath(context.root)
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return []
    throw error
  }
  const output: WorkFootprintDocumentRecord[] = []
  const budget: DocumentScanBudget = { remaining: WORK_FOOTPRINT_MAX_DOCUMENT_ENTRIES }
  for (const target of targets) {
    if (budget.remaining <= 0) break
    const directory = await resolveProjectDirectory(log, context.root, rootReal, target)
    if (directory === undefined) continue
    await walkProjectDocuments(directory, target.projectId, output, budget, 0)
  }
  return output
}

async function loadPgWorkFootprintSource(
  db: ProjectMemberTarget,
  userId: string,
  context: WorkFootprintSourceContext,
): Promise<WorkFootprintSourceData> {
  const log = logOf(context)
  const memberships = await membershipsOf(db, userId)
  const projectIds = memberships.map((membership) => membership.projectId)
  const meta = await projectMetaOf(db, projectIds)
  const owners = await ownersOf(db, projectIds)
  const archives = await archiveStatesOf(db, projectIds)
  const projectIdSet = new Set(projectIds)
  // 共享项目文档在属主沙箱中（与 project.ts 同口径：无 owner 行回退调用者本人）。
  // 已归档项目：沙箱随归档清理，不再扫描文档；项目元数据仍参与月份/年度聚合。
  const documentTargets: ProjectDocumentTarget[] = projectIds
    .filter((projectId) => archives.get(projectId)?.archived !== true)
    .map((projectId) => ({ projectId, ownerId: owners.get(projectId) ?? userId }))
  return {
    projects: memberships.map((membership) => ({
      projectId: membership.projectId,
      type: meta.get(membership.projectId)?.type ?? null,
      joinedAt: membership.timeCreated,
    })),
    sessions: loadUserSessionRecords(context, userId, projectIdSet),
    documents: await loadProjectDocumentRecords(context, log, documentTargets),
  }
}

/** 默认数据源：PG 已配置时读账号的项目元数据；未配置返回空数据（离线/测试）。 */
const defaultWorkFootprintSource: WorkFootprintSource = async (context) => {
  const db = scenarioPg(context.env)
  if (db === undefined) return EMPTY_SOURCE_DATA
  return loadPgWorkFootprintSource(db, context.userId, context)
}

/* -------------------------------------------------------------------------- */
/* 输出投影与聚合                                                               */
/* -------------------------------------------------------------------------- */

export type WorkFootprintProjectType = "private" | "shared" | "未知"

export interface WorkFootprintMonthDoc {
  readonly type: string
  readonly count: number
}

export interface WorkFootprintMonth {
  readonly month: string
  readonly project_type: WorkFootprintProjectType
  readonly range: string
  readonly docs: readonly WorkFootprintMonthDoc[]
}

export interface WorkFootprintYearlyRollup {
  readonly year: number
  readonly project_count: number
  readonly session_count: number
  readonly artifact_count: number
}

export type WorkFootprintViewResult =
  | {
      readonly ok: true
      readonly enabled: true
      readonly summary_line: string
      readonly months: WorkFootprintMonth[]
      readonly yearly_rollup: WorkFootprintYearlyRollup[]
    }
  | {
      readonly ok: true
      readonly enabled: false
      readonly months: []
      readonly yearly_rollup: []
    }
  | {
      readonly ok: false
      readonly code: typeof WORK_FOOTPRINT_READ_FAILED_CODE
      readonly message: string
    }

export interface WorkFootprintSummaryInput {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
  readonly now?: () => Date
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
  /** 测试/调用方注入的数据源；省略时走默认 PG 源（未配置则空）。 */
  readonly source?: WorkFootprintSource
  /** 测试/调用方注入的偏好读取器；省略时读 PG（未配置则默认开启）。 */
  readonly readPreference?: WorkFootprintPreferenceReader
}

export type WorkFootprintSummaryResult =
  | { readonly ok: true; readonly summary: string }
  | {
      readonly ok: false
      readonly code: typeof WORK_FOOTPRINT_DISABLED_CODE | typeof WORK_FOOTPRINT_READ_FAILED_CODE
      readonly message: string
    }

export type WorkFootprintSummaryReader = (
  input: WorkFootprintSummaryInput,
) => Promise<WorkFootprintSummaryResult>

const DOC_TYPE_ORDER = ["表格", "文档", "PDF", "演示文稿", "图片", "其他"] as const

function docTypeOf(extension: unknown): string {
  if (typeof extension !== "string") return "其他"
  const normalized = extension.trim().toLowerCase().replace(/^\./, "")
  if (normalized === "xlsx" || normalized === "xls" || normalized === "csv") return "表格"
  if (normalized === "doc" || normalized === "docx" || normalized === "md" || normalized === "txt" || normalized === "rtf")
    return "文档"
  if (normalized === "pdf") return "PDF"
  if (normalized === "ppt" || normalized === "pptx") return "演示文稿"
  if (
    normalized === "png" ||
    normalized === "jpg" ||
    normalized === "jpeg" ||
    normalized === "gif" ||
    normalized === "webp" ||
    normalized === "svg"
  )
    return "图片"
  return "其他"
}

function toMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : undefined
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined
    return Math.abs(value) < 1e12 ? value * 1000 : value
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed === "") return undefined
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}

function monthOf(ms: number): string {
  const date = new Date(ms)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`
}

function dateOf(ms: number): string {
  const date = new Date(ms)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`
}

function projectTypeOf(type: unknown): WorkFootprintProjectType {
  return type === "private" || type === "shared" ? type : "未知"
}

function typeRank(type: WorkFootprintProjectType): number {
  return type === "private" ? 0 : type === "shared" ? 1 : 2
}

function docTypeRank(type: string): number {
  const index = (DOC_TYPE_ORDER as readonly string[]).indexOf(type)
  return index === -1 ? DOC_TYPE_ORDER.length : index
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function arrayOf(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function validId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

interface MonthAccumulator {
  readonly month: string
  readonly projectType: WorkFootprintProjectType
  minMs: number
  maxMs: number
  readonly projectIds: Set<string>
  readonly docCounts: Map<string, number>
}

interface YearAccumulator {
  readonly projectIds: Set<string>
  sessionCount: number
  artifactCount: number
}

function truncateSummary(value: string, max: number): string {
  if (charLength(value) <= max) return value
  const chars = Array.from(value)
  return chars.slice(0, max).join("")
}

/**
 * 纯聚合：输入原始可注入数据，输出**只含契约字段**的视图。
 * 任何额外字段（名字/标题/金额/路径等）在此函数内不会被读取。
 */
export function aggregateWorkFootprint(
  raw: unknown,
  nowInput: Date,
): {
  readonly summary_line: string
  readonly months: WorkFootprintMonth[]
  readonly yearly_rollup: WorkFootprintYearlyRollup[]
  readonly project_count: number
  readonly session_count: number
  readonly artifact_count: number
} {
  const now = Number.isFinite(nowInput.getTime()) ? nowInput : new Date()
  const currentYear = now.getUTCFullYear()
  const currentMonth = now.getUTCMonth()
  const windowStart = new Date(Date.UTC(currentYear, currentMonth - 11, 1)).getTime()
  const windowStartMonth = monthOf(windowStart)

  const data: Record<string, unknown> = isRecord(raw) ? raw : {}
  const projectRecords = arrayOf(data["projects"])
  const sessionRecords = arrayOf(data["sessions"])
  const documentRecords = arrayOf(data["documents"])

  const projectTypes = new Map<string, WorkFootprintProjectType>()
  for (const record of projectRecords) {
    const projectId = validId(record["projectId"])
    if (projectId === undefined || projectTypes.has(projectId)) continue
    projectTypes.set(projectId, projectTypeOf(record["type"]))
  }

  const monthBuckets = new Map<string, MonthAccumulator>()
  const yearBuckets = new Map<number, YearAccumulator>()
  const windowProjectIds = new Set<string>()
  const windowSessionIds: string[] = []
  const windowDocTypes: string[] = []

  function bucketForMonth(projectId: string, ms: number): void {
    const month = monthOf(ms)
    const projectType = projectTypes.get(projectId) ?? "未知"
    const key = `${month}|${projectType}`
    let bucket = monthBuckets.get(key)
    if (bucket === undefined) {
      bucket = {
        month,
        projectType,
        minMs: ms,
        maxMs: ms,
        projectIds: new Set<string>(),
        docCounts: new Map<string, number>(),
      }
      monthBuckets.set(key, bucket)
    }
    if (ms < bucket.minMs) bucket.minMs = ms
    if (ms > bucket.maxMs) bucket.maxMs = ms
    bucket.projectIds.add(projectId)
    windowProjectIds.add(projectId)
  }

  function bucketForYear(projectId: string, ms: number): YearAccumulator {
    const year = new Date(ms).getUTCFullYear()
    let bucket = yearBuckets.get(year)
    if (bucket === undefined) {
      bucket = { projectIds: new Set<string>(), sessionCount: 0, artifactCount: 0 }
      yearBuckets.set(year, bucket)
    }
    bucket.projectIds.add(projectId)
    return bucket
  }

  for (const record of projectRecords) {
    const projectId = validId(record["projectId"])
    const ms = toMs(record["joinedAt"])
    if (projectId === undefined || ms === undefined) continue
    if (ms >= windowStart) bucketForMonth(projectId, ms)
    else bucketForYear(projectId, ms)
  }

  for (const record of sessionRecords) {
    const projectId = validId(record["projectId"])
    const ms = toMs(record["at"])
    if (projectId === undefined || ms === undefined) continue
    if (ms >= windowStart) {
      bucketForMonth(projectId, ms)
      windowSessionIds.push(projectId)
    } else {
      bucketForYear(projectId, ms).sessionCount += 1
    }
  }

  for (const record of documentRecords) {
    const projectId = validId(record["projectId"])
    const ms = toMs(record["at"])
    if (projectId === undefined || ms === undefined) continue
    const docType = docTypeOf(record["extension"])
    if (ms >= windowStart) {
      const month = monthOf(ms)
      const projectType = projectTypes.get(projectId) ?? "未知"
      bucketForMonth(projectId, ms)
      const bucket = monthBuckets.get(`${month}|${projectType}`)
      if (bucket !== undefined) {
        bucket.docCounts.set(docType, (bucket.docCounts.get(docType) ?? 0) + 1)
      }
      windowDocTypes.push(docType)
    } else {
      bucketForYear(projectId, ms).artifactCount += 1
    }
  }

  // 窗口内只保留 12 个月窗口的月份（窗口起点之前同年的数据按年度折；窗口起点按当月 1 日）
  const months: WorkFootprintMonth[] = Array.from(monthBuckets.values())
    .filter((bucket) => bucket.month >= windowStartMonth && monthOf(bucket.minMs) <= monthOf(now.getTime()))
    .sort((a, b) => {
      if (a.month !== b.month) return a.month < b.month ? 1 : -1
      return typeRank(a.projectType) - typeRank(b.projectType)
    })
    .map((bucket) => ({
      month: bucket.month,
      project_type: bucket.projectType,
      range: `${dateOf(bucket.minMs)} ~ ${dateOf(bucket.maxMs)}`,
      docs: Array.from(bucket.docCounts.entries())
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => {
          if (a.count !== b.count) return b.count - a.count
          return docTypeRank(a.type) - docTypeRank(b.type)
        }),
    }))

  const yearly_rollup: WorkFootprintYearlyRollup[] = Array.from(yearBuckets.entries())
    .map(([year, bucket]) => ({
      year,
      project_count: bucket.projectIds.size,
      session_count: bucket.sessionCount,
      artifact_count: bucket.artifactCount,
    }))
    .filter((row) => row.project_count > 0 || row.session_count > 0 || row.artifact_count > 0)
    .sort((a, b) => b.year - a.year)

  const projectCount = windowProjectIds.size
  const sessionCount = windowSessionIds.length
  const artifactCount = windowDocTypes.length
  const summary_line = `${projectCount} 个项目 · ${sessionCount} 次会话 · ${artifactCount} 份成果`

  return {
    summary_line,
    months,
    yearly_rollup,
    project_count: projectCount,
    session_count: sessionCount,
    artifact_count: artifactCount,
  }
}

function buildSummaryText(aggregate: ReturnType<typeof aggregateWorkFootprint>): string {
  const { project_count, session_count, artifact_count } = aggregate
  if (project_count === 0 && session_count === 0 && artifact_count === 0) {
    return WORK_FOOTPRINT_EMPTY_SUMMARY
  }
  const docTypeCounts = new Map<string, number>()
  for (const month of aggregate.months) {
    for (const doc of month.docs) {
      docTypeCounts.set(doc.type, (docTypeCounts.get(doc.type) ?? 0) + doc.count)
    }
  }
  const topTypes = Array.from(docTypeCounts.entries())
    .sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1]
      return docTypeRank(a[0]) - docTypeRank(b[0])
    })
    .slice(0, 2)
    .map(([type]) => `${type}类`)
  const suffix = topTypes.length > 0 ? `（多为${topTypes.join("与")}）` : ""
  return truncateSummary(
    `近 12 个月：${project_count} 个项目、${session_count} 次会话、${artifact_count} 份产出文档${suffix}。`,
    WORK_FOOTPRINT_MAX_CHARS,
  )
}

async function resolvePreferenceOff(input: WorkFootprintSummaryInput, log: LogFn): Promise<boolean> {
  const reader = input.readPreference ?? readWorkFootprintPreference
  try {
    const value = await reader({ root: input.root, userId: input.userId, env: input.env })
    return isWorkFootprintPreferenceOff(value)
  } catch (error) {
    log(WORK_FOOTPRINT_PREFERENCE_READ_FAILED_LOG_MESSAGE, {
      error_code: errorCodeOf(error) ?? WORK_FOOTPRINT_READ_FAILED_CODE,
    })
    return false
  }
}

function nowDateOf(input: WorkFootprintSummaryInput, log: LogFn): Date {
  try {
    const value = input.now?.() ?? new Date()
    return value instanceof Date && Number.isFinite(value.getTime()) ? value : new Date()
  } catch (error) {
    log(WORK_FOOTPRINT_NOW_READ_FAILED_LOG_MESSAGE, {
      error_code: errorCodeOf(error) ?? "unexpected",
    })
    return new Date()
  }
}

/**
 * 路由用视图：读取偏好 → off 早退（不调用数据源）→ 读取数据源并严格投影聚合。
 * 偏好读取失败 fail-open 按开启处理；数据源读取失败返回固定 `read_failed`。
 */
export async function getWorkFootprintView(input: WorkFootprintSummaryInput): Promise<WorkFootprintViewResult> {
  const log = logOf(input)
  const off = await resolvePreferenceOff(input, log)
  if (off) {
    return { ok: true, enabled: false, months: [], yearly_rollup: [] }
  }
  const now = nowDateOf(input, log)
  const source = input.source ?? defaultWorkFootprintSource
  try {
    const data = await source({
      root: input.root,
      userId: input.userId,
      env: input.env,
      now,
      log,
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.deps !== undefined ? { deps: input.deps } : {}),
    })
    const aggregate = aggregateWorkFootprint(data, now)
    return {
      ok: true,
      enabled: true,
      summary_line: aggregate.summary_line,
      months: aggregate.months,
      yearly_rollup: aggregate.yearly_rollup,
    }
  } catch (error) {
    log(WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE, {
      error_code: errorCodeOf(error) ?? WORK_FOOTPRINT_READ_FAILED_CODE,
    })
    return {
      ok: false,
      code: WORK_FOOTPRINT_READ_FAILED_CODE,
      message: WORK_FOOTPRINT_READ_FAILED_MESSAGE,
    }
  }
}

/**
 * 工具侧汇总接口：偏好 off 返回固定 disabled；读取失败返回固定 read_failed；
 * 成功时只返回聚合文字（≤300 字），不含任何专名/金额/路径。
 */
export const getWorkFootprintSummary: WorkFootprintSummaryReader = async (input) => {
  const log = logOf(input)
  const off = await resolvePreferenceOff(input, log)
  if (off) {
    return {
      ok: false,
      code: WORK_FOOTPRINT_DISABLED_CODE,
      message: WORK_FOOTPRINT_DISABLED_MESSAGE,
    }
  }
  const now = nowDateOf(input, log)
  const source = input.source ?? defaultWorkFootprintSource
  try {
    const data = await source({
      root: input.root,
      userId: input.userId,
      env: input.env,
      now,
      log,
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.deps !== undefined ? { deps: input.deps } : {}),
    })
    const aggregate = aggregateWorkFootprint(data, now)
    return { ok: true, summary: buildSummaryText(aggregate) }
  } catch (error) {
    log(WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE, {
      error_code: errorCodeOf(error) ?? WORK_FOOTPRINT_READ_FAILED_CODE,
    })
    return {
      ok: false,
      code: WORK_FOOTPRINT_READ_FAILED_CODE,
      message: WORK_FOOTPRINT_READ_FAILED_MESSAGE,
    }
  }
}
