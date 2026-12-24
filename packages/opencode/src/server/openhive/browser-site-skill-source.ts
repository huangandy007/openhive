/**
 * 【保留的定制 · 同步上游时不要丢】029 · 站点技能资产来源（T009 / FR-012~FR-017）。
 *
 * 运行时站点技能解析的**单一入口**：把「哪些站点技能对当前用户可见」（`auth.asset` 查询 +
 * `readableAssetCondition`）与「发布文件怎么读、怎么复核」（`publishDirectory` + `parseSiteSkill`）
 * 收在一处，供 `list_systems` / `get_site_skill` / `_site_skill` 下发共用（`#002-06`）。
 *
 * 口径：
 * - 只查 `type='site_skill' AND status IN ('published','iterating')`；`iterating` 仍读发布目录
 *   （旧发布版本），`draft / in_review / pending_tech / offline / archived` 一律不可见；
 * - 可见性判据直接内嵌 `readableAssetCondition(viewer)`（`#004-02`），不另写第二套规则；
 * - 发布目录复用 `publishDirectory(root, 'site_skill', { visibility, department }, assetId)`；
 *   读出 `<dir>/SKILL.md` 后用 `parseSiteSkill(content, site_id)` 复核，正文原样返回；
 * - 发布文件缺失 / 非法 / frontmatter `id` 与资产 `site_id` 不一致：告警并隔离——列表跳过、
 *   读取返回 `site_skill_invalid`、`loadSiteSkillDocument` 返回失败（派发方 fail-open）；
 * - 不做长期缓存：每次调用都按当前库状态与磁盘文件解析，发布 / 迭代 / 下线 / 归档下一次
 *   调用即生效；全封装不抛未捕获的解析/读取异常，统一以 `SiteSkillResult` 返回。
 *
 * T009 只实现资产来源；legacy 文件回退由 T010 在本文追加。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { sql, type SQL } from "drizzle-orm"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { readableAssetCondition, type AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { assetsRoot as defaultAssetsRoot, publishDirectory } from "@opencode-ai/asset-service/storage"
import {
  isValidSiteSkillId,
  parseSiteSkill,
  type SiteSkillContentData,
  type SiteSkillDocument,
  type SiteSkillErrorCode,
  type SiteSkillListData,
  type SiteSkillResult,
  type SiteSkillSummary,
} from "./browser-site-skill"

/** 能跑 SQL 的句柄（形状同 `AssetTarget` / `McpAvailabilityTarget`）。 */
export interface SiteSkillSourceTarget {
  execute(query: SQL): PromiseLike<unknown>
}

export type SiteSkillSourceWarningCode =
  | "site_skill_asset_invalid"
  | "site_skill_file_missing"
  | "site_skill_file_unreadable"
  | "site_skill_content_invalid"

/** 发布文件不可用时的结构化告警（不含正文；默认 `console.warn`，测试可注入）。 */
export interface SiteSkillSourceWarning {
  readonly code: SiteSkillSourceWarningCode
  readonly assetId: string
  readonly siteId: string | null
  readonly message: string
}

export interface SiteSkillDocumentData {
  readonly system: string
  readonly skill: SiteSkillDocument
}

/** 资产来源解析接口（与 `contracts/runtime-site-skill.md` §1 一致）。 */
export interface SiteSkillSource {
  listSystems(viewer: AssetViewer): Promise<SiteSkillResult<SiteSkillListData>>
  getSiteSkill(viewer: AssetViewer, system: unknown): Promise<SiteSkillResult<SiteSkillContentData>>
  loadSiteSkillDocument(viewer: AssetViewer, system: unknown): Promise<SiteSkillResult<SiteSkillDocumentData>>
}

export interface SiteSkillSourceOptions {
  readonly db: SiteSkillSourceTarget
  /** 未显式给 `assetsRoot` 时用它取 `OPENHIVE_ASSETS_ROOT`；省略取 `process.env`。 */
  readonly env?: Record<string, string | undefined>
  readonly assetsRoot?: string
  /** 告警记录器；缺省 `console.warn`。记录器抛错不影响隔离结果。 */
  readonly log?: (warning: SiteSkillSourceWarning) => void
}

interface ResolvedOptions {
  readonly db: SiteSkillSourceTarget
  readonly env?: Record<string, string | undefined>
  readonly assetsRoot?: string
  readonly log: (warning: SiteSkillSourceWarning) => void
}

interface CandidateRow {
  readonly assetId: string
  readonly siteId: string | null
  readonly visibility: string
  readonly department: string
}

interface LoadedSiteSkill {
  readonly content: string
  readonly skill: SiteSkillDocument
}

function failure<T>(code: SiteSkillErrorCode, message: string): SiteSkillResult<T> {
  return { ok: false, code, message }
}

function defaultWarningLog(warning: SiteSkillSourceWarning): void {
  console.warn("[openhive-browser] 站点技能发布文件不可用，已隔离", warning)
}

function emitWarning(log: (warning: SiteSkillSourceWarning) => void, warning: SiteSkillSourceWarning): void {
  try {
    log(warning)
  } catch {
    // 告警记录失败不改变隔离结果（同 `browser-mcp-server` 的门拒绝记录器）。
  }
}

function resolveRoot(options: ResolvedOptions): string {
  return options.assetsRoot ?? defaultAssetsRoot(options.env ?? process.env)
}

function rowText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function rowNullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function toCandidateRow(row: Record<string, unknown>): CandidateRow {
  return {
    assetId: rowText(row.id),
    siteId: rowNullableText(row.site_id),
    visibility: rowText(row.visibility),
    department: rowText(row.department),
  }
}

/** 共享发布目录只认这三档；`personal` 对站点技能不可发布（落盘层也会拒绝）。 */
function isPublishVisibility(value: string): value is "global" | "department" | "targeted" {
  return value === "global" || value === "department" || value === "targeted"
}

function isMissingFsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false
  const code = (error as { code?: unknown }).code
  return code === "ENOENT" || code === "ENOTDIR"
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function queryCandidateRows(
  db: SiteSkillSourceTarget,
  viewer: AssetViewer,
  siteId?: string,
): Promise<CandidateRow[]> {
  // `readableAssetCondition` 的契约：`from auth.asset` 且**不给表起别名**，别改成 join/alias。
  const siteFilter = siteId === undefined ? sql`` : sql`and auth.asset.site_id = ${siteId}`
  const result = await db.execute(sql`
    select auth.asset.id, auth.asset.site_id, auth.asset.visibility, auth.asset.department
      from auth.asset
     where auth.asset.type = 'site_skill'
       and auth.asset.status in ('published', 'iterating')
       and ${readableAssetCondition(viewer)}
       ${siteFilter}
     order by auth.asset.site_id, auth.asset.id
  `)
  return rowsOf(result).map(toCandidateRow)
}

/**
 * 读取并复核单个候选资产的发布目录。
 *
 * 任一失败都先告警、再返回 `site_skill_invalid`：对「可见但文件坏了」的资产，调用方拿到
 * 的是可读错误而不是「未找到」，避免把发布事故伪装成权限不可见。
 */
async function loadCandidate(
  options: ResolvedOptions,
  root: string,
  row: CandidateRow,
  expectedSiteId: string | null,
): Promise<SiteSkillResult<LoadedSiteSkill>> {
  const warn = (code: SiteSkillSourceWarningCode, message: string) =>
    emitWarning(options.log, { code, assetId: row.assetId, siteId: row.siteId, message })

  if (row.siteId === null || !isValidSiteSkillId(row.siteId)) {
    warn("site_skill_asset_invalid", `资产 site_id 缺失或不合法：${String(row.siteId)}`)
    return failure("site_skill_invalid", "站点技能资产记录不合法")
  }
  const siteId = row.siteId
  if (expectedSiteId !== null && siteId !== expectedSiteId) {
    warn("site_skill_asset_invalid", `资产 site_id 与请求不一致：${siteId} ≠ ${expectedSiteId}`)
    return failure("site_skill_invalid", "站点技能资产记录不合法")
  }
  if (!isPublishVisibility(row.visibility)) {
    warn("site_skill_asset_invalid", `资产可见范围不可发布到共享目录：${row.visibility}`)
    return failure("site_skill_invalid", "站点技能资产记录不合法")
  }

  let directory: string
  try {
    directory = publishDirectory(
      root,
      "site_skill",
      { visibility: row.visibility, department: row.department },
      row.assetId,
    )
  } catch (error) {
    // 细节（含路径）只进告警日志；返回给 MCP 调用方的消息保持通用，不泄露内部落盘路径。
    warn("site_skill_asset_invalid", `构造发布目录失败：${errorMessage(error)}`)
    return failure("site_skill_invalid", `站点技能 ${siteId} 的发布目录不可用`)
  }

  let content: string
  try {
    content = await readFile(join(directory, "SKILL.md"), "utf8")
  } catch (error) {
    const missing = isMissingFsError(error)
    // 细节（含绝对路径 / ENOENT）只进告警日志；调用方只拿到不泄露磁盘结构的通用错误。
    warn(
      missing ? "site_skill_file_missing" : "site_skill_file_unreadable",
      `读取发布文件 SKILL.md 失败：${errorMessage(error)}`,
    )
    return failure("site_skill_invalid", `站点技能 ${siteId} 的发布文件不可用`)
  }

  const parsed = parseSiteSkill(content, siteId)
  if (!parsed.ok) {
    warn("site_skill_content_invalid", parsed.message)
    return failure("site_skill_invalid", `站点技能 ${siteId} 不合法：${parsed.message}`)
  }
  return { ok: true, content, skill: parsed.skill }
}

function normalizeSystemInput(system: unknown): SiteSkillResult<{ readonly id: string }> {
  if (typeof system !== "string") {
    return failure("bad_input", "参数 system 必须是字符串")
  }
  const id = system.trim()
  if (!isValidSiteSkillId(id)) {
    return failure("bad_input", "系统 id 不合法：只允许小写字母、数字、下划线和连字符")
  }
  return { ok: true, id }
}

async function resolveOne(
  options: ResolvedOptions,
  viewer: AssetViewer,
  id: string,
): Promise<SiteSkillResult<LoadedSiteSkill>> {
  const root = resolveRoot(options)
  const rows = await queryCandidateRows(options.db, viewer, id)
  if (rows.length === 0) {
    // 不存在 / 不可见 / 状态不允许统一返回未找到，不泄露资产存在性（FR-013）。
    return failure("site_skill_not_found", `未找到系统站点技能：${id}`)
  }

  let lastFailure: SiteSkillResult<LoadedSiteSkill> | undefined
  for (const row of rows) {
    const loaded = await loadCandidate(options, root, row, id)
    if (loaded.ok) return loaded
    lastFailure = loaded
  }
  return lastFailure ?? failure("site_skill_invalid", `站点技能 ${id} 不合法`)
}

/** 创建资产来源 resolver（只在构造时固化依赖，不缓存查询结果或文件内容）。 */
export function createSiteSkillSource(options: SiteSkillSourceOptions): SiteSkillSource {
  const resolved: ResolvedOptions = {
    ...options,
    log: options.log ?? defaultWarningLog,
  }

  return {
    async listSystems(viewer) {
      const root = resolveRoot(resolved)
      const rows = await queryCandidateRows(resolved.db, viewer)
      const systems: SiteSkillSummary[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        const loaded = await loadCandidate(resolved, root, row, null)
        if (!loaded.ok) continue
        const id = loaded.skill.id
        if (seen.has(id)) continue
        seen.add(id)
        systems.push({ id, name: loaded.skill.name })
      }
      systems.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return { ok: true, systems }
    },

    async getSiteSkill(viewer, system) {
      const normalized = normalizeSystemInput(system)
      if (!normalized.ok) return normalized
      const resolvedSkill = await resolveOne(resolved, viewer, normalized.id)
      if (!resolvedSkill.ok) return resolvedSkill
      return { ok: true, system: normalized.id, content: resolvedSkill.content }
    },

    async loadSiteSkillDocument(viewer, system) {
      const normalized = normalizeSystemInput(system)
      if (!normalized.ok) return normalized
      const resolvedSkill = await resolveOne(resolved, viewer, normalized.id)
      if (!resolvedSkill.ok) return resolvedSkill
      return { ok: true, system: normalized.id, skill: resolvedSkill.skill }
    },
  }
}
