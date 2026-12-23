/**
 * 【保留的定制 · 同步上游时不要丢】028 T017 · 桥侧站点技能只读读取（auth_signals / page_fingerprint / entry_urls）。
 *
 * 独立可执行文件不能 import 服务端 `browser-site-skill.ts`（依赖 gray-matter / opencode 路径别名），
 * 因此这里用零依赖的极简 frontmatter 解析器只取桥需要的字段：
 * - 路径口径与服务端一致：`OPENHIVE_SYSTEM_SKILLS_ROOT/browser-automation/sites/<id>.md`
 *   （缺省 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills/...`）；
 * - `<id>` 仅 `[a-z0-9_-]+`，并做 resolve/realpath 越界检查（防符号链接穿越）；
 * - 文件缺失、格式损坏、id 不一致一律安全返回 null（桥退化为通用启发式，不阻断工具）。
 *
 * ## 桥侧字段口径（T017 审查修订）
 *
 * - `auth_signals`：原样交给 auth-detect（支持 `url:/title:/text:/field:/button:/notice:` 前缀）；
 * - `page_fingerprint`：**仅用于 `open_page` 入口页识别**，后续子页/写回读结果页不要求入口指纹；
 *   每条特征支持三种写法：带引号词（如 `列表表头含「编号」「名称」`）、无引号自然句
 *   （如 `页面标题含记录查询` → 取「含」后的词）、或简单词列表（`记录查询` / `编号、名称`）。
 *
 * 只读、不缓存、不写盘。站点技能数据也可由上层通过 `siteSkillProvider` 直接注入。
 */

import { readFileSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"

export interface SiteSkillInfo {
  readonly id?: string
  readonly name?: string
  readonly entry_urls?: readonly string[]
  readonly page_fingerprint?: readonly string[]
  readonly auth_signals?: readonly string[]
  /** 禁止自动操作的对象/按钮/页面（FR-017/018；运行时硬拦 forbidden_action）。 */
  readonly forbidden?: readonly string[]
  /** 写操作按钮/表单映射说明（透传展示/校验用）。 */
  readonly writes?: readonly string[]
}

export const SITE_SKILL_ID_PATTERN = /^[a-z0-9_-]+$/
const LIST_KEYS = ["entry_urls", "page_fingerprint", "auth_signals", "forbidden", "writes"] as const
type ListKey = (typeof LIST_KEYS)[number]

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed.charAt(0)
    const last = trimmed.charAt(trimmed.length - 1)
    if ((first === '"' || first === "'") && last === first) return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseInlineList(value: string): string[] {
  const body = value.slice(1, -1)
  return body
    .split(",")
    .map((item) => unquote(item))
    .filter((item) => item !== "")
}

/**
 * 解析最小 YAML frontmatter（只为桥需要的 id/name + 三个字符串数组字段）。
 * 非字符串数组项忽略/视为损坏；不认识的 frontmatter 字段按服务端规则不影响桥只读用途。
 */
export function parseSiteSkillFrontmatter(content: string): SiteSkillInfo | null {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const lines = text.split("\n")
  if (lines[0]?.trim() !== "---") return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      end = index
      break
    }
  }
  if (end === -1) return null

  const lists: Record<ListKey, string[]> = {
    entry_urls: [],
    page_fingerprint: [],
    auth_signals: [],
    forbidden: [],
    writes: [],
  }
  let currentList: ListKey | null = null
  let id: string | undefined
  let name: string | undefined

  for (let index = 1; index < end; index += 1) {
    const line = lines[index] ?? ""
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    if (trimmed.startsWith("-")) {
      if (currentList !== null) {
        const item = unquote(trimmed.slice(1))
        if (item !== "") lists[currentList].push(item)
      }
      continue
    }
    const colon = line.indexOf(":")
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    currentList = null
    const listKey = LIST_KEYS.find((item) => item === key)
    if (listKey !== undefined) {
      if (value === "") {
        currentList = listKey
      } else if (value.startsWith("[") && value.endsWith("]")) {
        lists[listKey].push(...parseInlineList(value))
      } else {
        const item = unquote(value)
        if (item !== "") lists[listKey].push(item)
      }
      continue
    }
    if (key === "id") {
      id = unquote(value)
    } else if (key === "name") {
      name = unquote(value)
    }
  }

  return {
    ...(id !== undefined && id !== "" ? { id } : {}),
    ...(name !== undefined && name !== "" ? { name } : {}),
    entry_urls: lists.entry_urls,
    page_fingerprint: lists.page_fingerprint,
    auth_signals: lists.auth_signals,
    forbidden: lists.forbidden,
    writes: lists.writes,
  }
}

/** 与服务端 `systemSkillsRoot(env)/browser-automation/sites` 同口径。 */
export function siteSkillsDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env["OPENHIVE_SYSTEM_SKILLS_ROOT"]?.trim()
  if (explicit !== undefined && explicit !== "") return join(explicit, "browser-automation", "sites")
  const assets = env["OPENHIVE_ASSETS_ROOT"]?.trim() || "/assets"
  const base = assets.replace(/[\\/]+$/, "")
  const root = base === "" ? "/system/skills" : join(base, "system", "skills")
  return join(root, "browser-automation", "sites")
}

function escapesRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  if (rel === "" || isAbsolute(rel)) return true
  return rel.split(/[\\/]+/).includes("..")
}

function linkEscapesRoot(root: string, target: string): boolean {
  try {
    return escapesRoot(realpathSync(root), realpathSync(target))
  } catch {
    return false
  }
}

/** 读取本地站点技能；任何失败返回 null（fail-safe，不抛错、不阻断工具）。 */
export function loadLocalSiteSkill(
  system: string,
  env: Record<string, string | undefined> = process.env,
): SiteSkillInfo | null {
  if (typeof system !== "string" || !SITE_SKILL_ID_PATTERN.test(system)) return null
  const root = siteSkillsDir(env)
  const file = join(root, `${system}.md`)
  if (escapesRoot(root, file) || linkEscapesRoot(root, file)) return null
  let content: string
  try {
    content = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const parsed = parseSiteSkillFrontmatter(content)
  if (parsed === null) return null
  if (parsed.id !== system) return null
  return parsed
}
