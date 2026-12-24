/**
 * 【保留的定制 · 同步上游时不要丢】028 · 浏览器自动化站点技能安全读取（T013 / FR-017 / FR-018）。
 *
 * 职责（单一出处）：
 * - 从 `systemSkillsRoot(env)/browser-automation/sites/<id>.md` 只读加载站点技能；
 * - `<id>` 只允许 `[a-z0-9_-]`，拒绝空值、路径穿越、绝对路径与符号链接越界；
 * - 校验固定 YAML frontmatter 字段（`id/name/entry_urls/page_fingerprint/auth_signals/forbidden/writes`），
 *   正文自由，原样返回（不裁剪、不改写）；
 * - 单一大小上限 `SITE_SKILL_MAX_BYTES`（64KiB，029 FR-004），在 `parseSiteSkill` 唯一入口按 UTF-8 字节校验；
 * - `listSystems` 列出目录内可用系统（仅 `{ id, name }`；缺失目录 fail-safe 为空列表）；
 * - 全部失败以结构化 `{ ok: false, code, message }` 返回，不抛未捕获异常（缺文件/非法输入/格式损坏）。
 *
 * 新增系统只加 `<id>.md` 文件，不改代码；本模块不写盘、不缓存。
 */

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import matter from "gray-matter"
import { systemSkillsRoot } from "@/personal-memory/constants"

/** 站点系统 id 合法字符集（data-model §4）：仅小写字母、数字、下划线和连字符。 */
export const SITE_SKILL_ID_PATTERN = /^[a-z0-9_-]+$/

/** 站点技能文件单一大小上限（FR-004 / data-model §1.2）：草稿、提交、发布、迭代共用。 */
export const SITE_SKILL_MAX_BYTES = 64 * 1024

/**
 * 读取前按文件大小预检超限时的通用错误（不暴露实际体积 / 绝对路径）。
 * `parseSiteSkill` 内的字节校验仍保留为读取后的最终防线（TOCTOU）。
 */
export const SITE_SKILL_TOO_LARGE_MESSAGE = `站点技能内容超过大小上限（上限 ${SITE_SKILL_MAX_BYTES} 字节）`

/** 站点技能 frontmatter 固定字段（data-model §4，顺序即校验顺序）。 */
export const SITE_SKILL_FIELDS = [
  "id",
  "name",
  "entry_urls",
  "page_fingerprint",
  "auth_signals",
  "forbidden",
  "writes",
] as const

export type SiteSkillField = (typeof SITE_SKILL_FIELDS)[number]

const LIST_FIELDS = [
  "entry_urls",
  "page_fingerprint",
  "auth_signals",
  "forbidden",
  "writes",
] as const satisfies readonly SiteSkillField[]

export type SiteSkillErrorCode =
  | "bad_input"
  | "site_skill_not_found"
  | "site_skill_invalid"
  | "browser_unavailable"

export type SiteSkillResult<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: SiteSkillErrorCode; readonly message: string }

export interface SiteSkillSummary {
  readonly id: string
  readonly name: string
}

export interface SiteSkillDocument extends SiteSkillSummary {
  readonly entry_urls: readonly string[]
  readonly page_fingerprint: readonly string[]
  readonly auth_signals: readonly string[]
  readonly forbidden: readonly string[]
  readonly writes: readonly string[]
}

export interface SiteSkillListData {
  readonly systems: readonly SiteSkillSummary[]
}

export interface SiteSkillContentData {
  readonly system: string
  readonly content: string
}

function failure<T>(code: SiteSkillErrorCode, message: string): SiteSkillResult<T> {
  return { ok: false, code, message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 站点系统 id 是否合法（非字符串/空/含非法字符均为 false）。 */
export function isValidSiteSkillId(id: unknown): id is string {
  return typeof id === "string" && SITE_SKILL_ID_PATTERN.test(id)
}

/** 站点技能目录：`systemSkillsRoot(env)/browser-automation/sites`。 */
export function siteSkillsDir(env: Record<string, string | undefined> = process.env): string {
  return join(systemSkillsRoot(env), "browser-automation", "sites")
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function isMissingFsError(error: unknown): boolean {
  const code = fsErrorCode(error)
  return code === "ENOENT" || code === "ENOTDIR"
}

/** `target` 是否逃出 `root`（含等于 root 本身）。用 `relative` 比较，跨盘符 `isAbsolute` 也拒。 */
function escapesRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  if (rel === "" || isAbsolute(rel)) return true
  return rel.split(/[\\/]+/).includes("..")
}

/** 符号链接解析后是否仍落在目录内；无法 realpath（如文件不存在）时不在此处判越界。 */
function linkEscapesRoot(root: string, target: string): boolean {
  try {
    return escapesRoot(realpathSync(root), realpathSync(target))
  } catch {
    return false
  }
}

function normalizeListField(data: Record<string, unknown>, field: (typeof LIST_FIELDS)[number]): string[] | string {
  const raw = data[field]
  if (!Array.isArray(raw)) return `字段 ${field} 必须是字符串数组`
  const values: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      return `字段 ${field} 的每一项必须是非空字符串`
    }
    values.push(item.trim())
  }
  return values
}

/** 入口 URL 只允许 http/https：桥侧浏览与站点指纹匹配只对这两类 scheme 有意义。 */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * 解析并校验站点技能文件（大小上限 + frontmatter 固定 7 字段 + 自由正文）。
 * `expectedId` 给出时同时校验 `id` 与文件名一致。
 *
 * 大小上限（FR-004）放在唯一校验入口：草稿/提交/发布闸通过 `SiteSkillGate` 调用它，
 * legacy 读取也经由它，因此各条链路对「超 64KiB」的判定只有这一份。
 */
export function parseSiteSkill(
  content: string,
  expectedId?: string,
): SiteSkillResult<{ readonly skill: SiteSkillDocument; readonly body: string }> {
  const bytes = Buffer.byteLength(content, "utf8")
  if (bytes > SITE_SKILL_MAX_BYTES) {
    return failure(
      "site_skill_invalid",
      `站点技能内容超过大小上限：${bytes} 字节（上限 ${SITE_SKILL_MAX_BYTES} 字节）`,
    )
  }

  let parsed: ReturnType<typeof matter>
  try {
    parsed = matter(content)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return failure("site_skill_invalid", `frontmatter YAML 解析失败：${reason}`)
  }

  const data: unknown = parsed.data
  if (!isRecord(data) || Object.keys(data).length === 0) {
    return failure("site_skill_invalid", "缺少 YAML frontmatter")
  }

  const allowed = new Set<string>(SITE_SKILL_FIELDS)
  const unknown = Object.keys(data).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    return failure("site_skill_invalid", `frontmatter 含未知字段：${unknown.join("、")}`)
  }
  const missing = SITE_SKILL_FIELDS.filter((field) => !(field in data))
  if (missing.length > 0) {
    return failure("site_skill_invalid", `frontmatter 缺少字段：${missing.join("、")}`)
  }

  const id = data.id
  if (!isValidSiteSkillId(id)) {
    return failure("site_skill_invalid", "字段 id 必须匹配 [a-z0-9_-]+")
  }
  if (expectedId !== undefined && id !== expectedId) {
    return failure("site_skill_invalid", `字段 id 与文件名不一致：${id} ≠ ${expectedId}`)
  }
  const name = typeof data.name === "string" ? data.name.trim() : ""
  if (name === "") {
    return failure("site_skill_invalid", "字段 name 必须是非空字符串")
  }

  const lists: Record<(typeof LIST_FIELDS)[number], string[]> = {
    entry_urls: [],
    page_fingerprint: [],
    auth_signals: [],
    forbidden: [],
    writes: [],
  }
  for (const field of LIST_FIELDS) {
    const normalized = normalizeListField(data, field)
    if (typeof normalized === "string") return failure("site_skill_invalid", normalized)
    lists[field] = normalized
  }
  // 029 FR-002：entry_urls 只接受 http/https 绝对 URL；其他列表字段保持现有规则（允许空数组）。
  for (const entry of lists.entry_urls) {
    if (!isHttpUrl(entry)) {
      return failure("site_skill_invalid", `字段 entry_urls 的每一项必须是 http/https URL：${entry}`)
    }
  }

  const skill: SiteSkillDocument = {
    id,
    name,
    entry_urls: lists.entry_urls,
    page_fingerprint: lists.page_fingerprint,
    auth_signals: lists.auth_signals,
    forbidden: lists.forbidden,
    writes: lists.writes,
  }
  return { ok: true, skill, body: parsed.content }
}

interface SiteSkillFileResult {
  readonly content: string
  readonly skill: SiteSkillDocument
}

function readSiteSkillFile(dir: string, id: string): SiteSkillResult<SiteSkillFileResult> {
  const file = join(dir, `${id}.md`)
  if (escapesRoot(dir, file)) {
    return failure("bad_input", "系统 id 不合法：路径越界")
  }
  if (linkEscapesRoot(dir, file)) {
    return failure("bad_input", "系统 id 不合法：链接指向目录外")
  }

  try {
    const info = statSync(file)
    if (info.size > SITE_SKILL_MAX_BYTES) {
      return failure("site_skill_invalid", `站点技能 ${id} 不合法：${SITE_SKILL_TOO_LARGE_MESSAGE}`)
    }
  } catch (error) {
    if (isMissingFsError(error)) return failure("site_skill_not_found", `未找到系统站点技能：${id}`)
    return failure("site_skill_invalid", `读取系统站点技能失败：${id}`)
  }

  let content: string
  try {
    content = readFileSync(file, "utf8")
  } catch (error) {
    if (isMissingFsError(error)) return failure("site_skill_not_found", `未找到系统站点技能：${id}`)
    return failure("site_skill_invalid", `读取系统站点技能失败：${id}`)
  }

  const parsed = parseSiteSkill(content, id)
  if (!parsed.ok) {
    return failure("site_skill_invalid", `站点技能 ${id} 不合法：${parsed.message}`)
  }
  return { ok: true, content, skill: parsed.skill }
}

/** 列出可用 site skill（仅 id/name，按 id 排序）；目录缺失 fail-safe 返回空列表。 */
export function listSystems(
  env: Record<string, string | undefined> = process.env,
): SiteSkillResult<SiteSkillListData> {
  const dir = siteSkillsDir(env)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (error) {
    if (isMissingFsError(error)) return { ok: true, systems: [] }
    return failure("browser_unavailable", "读取站点技能目录失败")
  }

  const systems: SiteSkillSummary[] = []
  for (const entry of entries) {
    if (!entry.endsWith(".md") || entry.length <= 3) continue
    const id = entry.slice(0, -3)
    if (!isValidSiteSkillId(id)) continue
    const result = readSiteSkillFile(dir, id)
    if (result.ok) systems.push({ id: result.skill.id, name: result.skill.name })
  }
  systems.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { ok: true, systems }
}

/**
 * 按系统 id 读取并解析 site skill（供中继下发桥侧识别字段用）。
 * 失败码同 `getSiteSkill`。
 */
export function loadSiteSkillDocument(
  system: unknown,
  env: Record<string, string | undefined> = process.env,
): SiteSkillResult<{ readonly system: string; readonly skill: SiteSkillDocument }> {
  if (typeof system !== "string") {
    return failure("bad_input", "参数 system 必须是字符串")
  }
  const id = system.trim()
  if (!isValidSiteSkillId(id)) {
    return failure("bad_input", "系统 id 不合法：只允许小写字母、数字、下划线和连字符")
  }
  const result = readSiteSkillFile(siteSkillsDir(env), id)
  if (!result.ok) return result
  return { ok: true, system: id, skill: result.skill }
}

/**
 * 按系统 id 读取 site skill 原文（只读）。
 *
 * 失败码：非法/空/穿越 → `bad_input`；合法但不存在 → `site_skill_not_found`；
 * frontmatter 不合规/读取失败 → `site_skill_invalid`。
 */
export function getSiteSkill(
  system: unknown,
  env: Record<string, string | undefined> = process.env,
): SiteSkillResult<SiteSkillContentData> {
  if (typeof system !== "string") {
    return failure("bad_input", "参数 system 必须是字符串")
  }
  const id = system.trim()
  if (!isValidSiteSkillId(id)) {
    return failure("bad_input", "系统 id 不合法：只允许小写字母、数字、下划线和连字符")
  }
  const result = readSiteSkillFile(siteSkillsDir(env), id)
  if (!result.ok) return result
  return { ok: true, system: id, content: result.content }
}
