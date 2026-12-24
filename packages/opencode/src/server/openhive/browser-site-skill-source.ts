/**
 * 【保留的定制 · 同步上游时不要丢】029 · 站点技能资产来源（T009 / FR-012~FR-017 + T010 / FR-022）。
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
 * - legacy 过渡回退（T010 / FR-022）：`OPENHIVE_SITE_SKILL_LEGACY_FILES` 默认开启（仅显式
 *   `"0"` 关闭）；资产库存在同 `site_id` 的 published/iterating/offline/archived 记录时资产权威
 *   （坏文件 / 不可见 / 下线 / 归档都不回落旧文件），仅 draft/in_review/pending_tech 未发布资产
 *   允许旧文件兜底；库中无阻断记录且开关开启时复用 `browser-site-skill.ts` 的 legacy 读取函数
 *   （`systemSkillsRoot(env)/browser-automation/sites/<id>.md`），列表合并旧文件里未在阻断集合的
 *   id，legacy 读取 / 冲突告警经同一可注入 logger 记录。
 */

import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { sql, type SQL } from "drizzle-orm"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { readableAssetCondition, type AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { assetsRoot as defaultAssetsRoot, publishDirectory } from "@opencode-ai/asset-service/storage"
import {
  getSiteSkill as readLegacySiteSkill,
  isValidSiteSkillId,
  listSystems as listLegacySystems,
  loadSiteSkillDocument as readLegacySiteSkillDocument,
  parseSiteSkill,
  SITE_SKILL_MAX_BYTES,
  SITE_SKILL_TOO_LARGE_MESSAGE,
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
  | "site_skill_legacy_fallback"
  | "site_skill_legacy_conflict"
  | "site_skill_legacy_invalid"

/** 站点技能来源告警（不含正文；默认 `console.warn`，测试可注入）。legacy 告警 `assetId` 为 null。 */
export interface SiteSkillSourceWarning {
  readonly code: SiteSkillSourceWarningCode
  readonly assetId: string | null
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

const LEGACY_FILES_ENV = "OPENHIVE_SITE_SKILL_LEGACY_FILES"

function defaultWarningLog(warning: SiteSkillSourceWarning): void {
  console.warn("[openhive-browser] 站点技能来源告警", warning)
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

/** legacy 旧文件开关：MVP 默认开，仅显式 `"0"` 关闭（未设 / 其它值均视为开）。 */
function legacyFilesEnabled(options: ResolvedOptions): boolean {
  const env = options.env ?? process.env
  return env[LEGACY_FILES_ENV]?.trim() !== "0"
}

/**
 * legacy 读取使用的 env：显式 `OPENHIVE_SYSTEM_SKILLS_ROOT` 永远优先；否则在显式给了
 * `assetsRoot` 时让它同时作为默认旧目录的资产根（`<assetsRoot>/system/skills`）。
 */
function resolveLegacyEnv(options: ResolvedOptions): Record<string, string | undefined> {
  const env = options.env ?? process.env
  if ((env.OPENHIVE_SYSTEM_SKILLS_ROOT ?? "").trim() !== "") return env
  if (options.assetsRoot !== undefined) return { ...env, OPENHIVE_ASSETS_ROOT: options.assetsRoot }
  return env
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

interface LegacyBlockingRecord {
  readonly assetId: string
  readonly active: boolean
}

/**
 * 会阻断 legacy 旧文件回退的资产记录：`site_id → { assetId, active }`（**不**按读者可见性过滤）。
 *
 * - 阻断集合 = `published / iterating / offline / archived`：已发布过的站点即使下线 / 归档，
 *   同 id 旧文件也不得把它重新顶出来（FR-012 / FR-016 / SC-002 / SC-004）；
 * - `draft / in_review / pending_tech` **不**阻断：存量导入尚未发布前仍由旧文件服务
 *   （spec.md Edge Cases「草稿/审核中未发布则回退旧文件」）；
 * - 排序让 published / iterating 优先成为冲突告警里的实际命中资产 id，其次 offline / archived。
 */
async function queryLegacyBlockedSites(
  db: SiteSkillSourceTarget,
  siteId?: string,
): Promise<Map<string, LegacyBlockingRecord>> {
  const siteFilter = siteId === undefined ? sql`` : sql`and auth.asset.site_id = ${siteId}`
  const result = await db.execute(sql`
    select auth.asset.id, auth.asset.site_id, auth.asset.status
      from auth.asset
     where auth.asset.type = 'site_skill'
       and auth.asset.status in ('published', 'iterating', 'offline', 'archived')
       ${siteFilter}
     order by auth.asset.site_id,
       case when auth.asset.status in ('published', 'iterating') then 0 else 1 end,
       auth.asset.id
  `)
  const index = new Map<string, LegacyBlockingRecord>()
  for (const row of rowsOf(result)) {
    const id = rowNullableText(row.site_id)
    if (!isValidSiteSkillId(id)) continue
    if (!index.has(id)) {
      const status = rowText(row.status)
      index.set(id, {
        assetId: rowText(row.id),
        active: status === "published" || status === "iterating",
      })
    }
  }
  return index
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
    const file = join(directory, "SKILL.md")
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) {
      warn("site_skill_file_unreadable", `发布文件不是普通文件：${file}`)
      return failure("site_skill_invalid", `站点技能 ${siteId} 的发布文件不可用`)
    }
    if (info.size > SITE_SKILL_MAX_BYTES) {
      warn("site_skill_content_invalid", SITE_SKILL_TOO_LARGE_MESSAGE)
      return failure("site_skill_invalid", `站点技能 ${siteId} 不合法：${SITE_SKILL_TOO_LARGE_MESSAGE}`)
    }
    content = await readFile(file, "utf8")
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

function warnLegacyFallback(options: ResolvedOptions, siteId: string): void {
  emitWarning(options.log, {
    code: "site_skill_legacy_fallback",
    assetId: null,
    siteId,
    message: `资产库无站点技能 ${siteId} 的已发布记录，回退读取旧文件`,
  })
}

function warnLegacyInvalid(options: ResolvedOptions, siteId: string | null, message: string): void {
  emitWarning(options.log, {
    code: "site_skill_legacy_invalid",
    assetId: null,
    siteId,
    message,
  })
}

/**
 * 资产库已有同 `site_id` 记录时，若旧文件也存在则记冲突告警（资产优先）。
 * 只在开关开启时探测旧文件；探测失败（不存在）不告警，避免无旧文件时污染 T009 用例。
 */
function warnLegacyConflict(options: ResolvedOptions, siteId: string, assetId: string | null): void {
  if (!legacyFilesEnabled(options)) return
  const legacy = readLegacySiteSkill(siteId, resolveLegacyEnv(options))
  if (legacy.ok || legacy.code === "site_skill_invalid") {
    emitWarning(options.log, {
      code: "site_skill_legacy_conflict",
      assetId,
      siteId,
      message: `资产库与旧文件同时存在站点技能 ${siteId}，以资产库为准`,
    })
  }
}

type OneBase =
  | { readonly kind: "asset"; readonly loaded: LoadedSiteSkill }
  | { readonly kind: "legacy" }
  | { readonly kind: "failure"; readonly code: SiteSkillErrorCode; readonly message: string }

/**
 * 单个站点的来源判定（资产优先；资产库无阻断记录且开关开启才走 legacy）。
 *
 * - 有可读资产命中：资产权威（坏文件不回落旧文件），并按实际命中行 assetId 探测旧文件记冲突告警；
 * - 无可见资产但资产库存在同 site_id 阻断记录（published/iterating 不可见，或 offline/archived）：
 *   统一 not_found，不回落旧文件（下线/归档不得被旧文件复活）；
 * - 资产库无阻断记录（不存在或仅 draft/in_review/pending_tech）且开关开：走 legacy 读取；
 * - 开关关或不存在：`site_skill_not_found`（不泄露资产存在性，FR-013）。
 */
async function resolveBase(
  options: ResolvedOptions,
  viewer: AssetViewer,
  id: string,
): Promise<OneBase> {
  const root = resolveRoot(options)
  const rows = await queryCandidateRows(options.db, viewer, id)
  if (rows.length > 0) {
    let matchedAssetId: string | null = rows[0]?.assetId ?? null
    let lastFailure: { readonly code: SiteSkillErrorCode; readonly message: string } | undefined
    for (const row of rows) {
      const loaded = await loadCandidate(options, root, row, id)
      if (loaded.ok) {
        matchedAssetId = row.assetId
        warnLegacyConflict(options, id, matchedAssetId)
        return { kind: "asset", loaded }
      }
      lastFailure = loaded
    }
    warnLegacyConflict(options, id, matchedAssetId)
    if (lastFailure !== undefined) {
      return { kind: "failure", code: lastFailure.code, message: lastFailure.message }
    }
    return { kind: "failure", code: "site_skill_invalid", message: `站点技能 ${id} 不合法` }
  }

  if (!legacyFilesEnabled(options)) {
    return { kind: "failure", code: "site_skill_not_found", message: `未找到系统站点技能：${id}` }
  }
  const blockedSites = await queryLegacyBlockedSites(options.db, id)
  if (blockedSites.has(id)) {
    return { kind: "failure", code: "site_skill_not_found", message: `未找到系统站点技能：${id}` }
  }
  return { kind: "legacy" }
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

      if (legacyFilesEnabled(resolved)) {
        const legacyEnv = resolveLegacyEnv(resolved)
        // 资产库阻断集合（含坏资产 / 不可见资产 / 下线 / 归档）优先：旧文件同 id 不得再入列。
        const blockedSites = await queryLegacyBlockedSites(resolved.db)
        const legacy = listLegacySystems(legacyEnv)
        if (!legacy.ok) {
          warnLegacyInvalid(resolved, null, `读取旧站点技能目录失败：${legacy.message}`)
        } else {
          for (const item of legacy.systems) {
            const blocked = blockedSites.get(item.id)
            if (blocked !== undefined) {
              if (blocked.active) {
                emitWarning(resolved.log, {
                  code: "site_skill_legacy_conflict",
                  assetId: blocked.assetId,
                  siteId: item.id,
                  message: `资产库与旧文件同时存在站点技能 ${item.id}，以资产库为准`,
                })
              }
              continue
            }
            if (seen.has(item.id)) continue
            seen.add(item.id)
            systems.push({ id: item.id, name: item.name })
            warnLegacyFallback(resolved, item.id)
          }
        }
      }

      systems.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return { ok: true, systems }
    },

    async getSiteSkill(viewer, system) {
      const normalized = normalizeSystemInput(system)
      if (!normalized.ok) return normalized
      const base = await resolveBase(resolved, viewer, normalized.id)
      if (base.kind === "failure") return failure(base.code, base.message)
      if (base.kind === "asset") {
        return { ok: true, system: normalized.id, content: base.loaded.content }
      }
      const legacy = readLegacySiteSkill(normalized.id, resolveLegacyEnv(resolved))
      if (!legacy.ok) {
        if (legacy.code === "site_skill_invalid") warnLegacyInvalid(resolved, normalized.id, legacy.message)
        return legacy
      }
      warnLegacyFallback(resolved, normalized.id)
      return { ok: true, system: normalized.id, content: legacy.content }
    },

    async loadSiteSkillDocument(viewer, system) {
      const normalized = normalizeSystemInput(system)
      if (!normalized.ok) return normalized
      const base = await resolveBase(resolved, viewer, normalized.id)
      if (base.kind === "failure") return failure(base.code, base.message)
      if (base.kind === "asset") {
        return { ok: true, system: normalized.id, skill: base.loaded.skill }
      }
      const legacy = readLegacySiteSkillDocument(normalized.id, resolveLegacyEnv(resolved))
      if (!legacy.ok) {
        if (legacy.code === "site_skill_invalid") warnLegacyInvalid(resolved, normalized.id, legacy.message)
        return legacy
      }
      warnLegacyFallback(resolved, normalized.id)
      return { ok: true, system: normalized.id, skill: legacy.skill }
    },
  }
}
