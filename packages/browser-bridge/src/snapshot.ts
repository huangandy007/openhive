/**
 * 【保留的定制 · 同步上游时不要丢】028 T016 · 页面结构化快照抽取、按钮分类与上限裁剪。
 *
 * 契约：contracts/bridge-protocol.md §4/§6、data-model.md §3.1（PageSnapshot）。
 *
 * ## 两条抽取路径共用同一份规范化/裁剪逻辑
 *
 * - 真实浏览器：`PAGE_SNAPSHOT_SCRIPT` 经 `Runtime.evaluate(returnByValue)` 注入页面，
 *   返回 `RawPageSnapshot`（含可见文本，供认证检测使用）；
 * - 单测 fixture：`parseFixtureHtml(html)` 用内置的极简 HTML 解析器产出同形 `RawPageSnapshot`
 *   （零第三方依赖）。
 *
 * 之后统一走 `buildPageSnapshot(raw, options)`：字段类型归一、密码类值清空、按钮分类、
 * `snapshotId` 生成、`bytes` 自指计算与按 `maxBytes` 裁剪。裁剪顺序/默认 focusHint 与
 * 服务端 `browser-mcp-server.ts` 的 `trimSnapshot` 保持一致（受信侧仍会二次校验）。
 *
 * ## 安全口径
 *
 * - 输出只有 PageSnapshot 白名单字段，不回传整页 HTML/脚本/样式/隐藏字段值；
 * - 密码类字段值恒为空串（`password` 与 `unknown` 类型，含大写类型与名称/标签提示密码）；
 * - `unknown` 按钮视为写、不提供直接 `click_navigation`（见 `isNavigationClickable`）。
 */

import { randomBytes } from "node:crypto"
import {
  BROWSER_SCREENSHOT_MAX_BYTES_ENV,
  BROWSER_SNAPSHOT_MAX_BYTES_ENV,
  DEFAULT_SCREENSHOT_MAX_BYTES,
  DEFAULT_SNAPSHOT_MAX_BYTES,
} from "./constants"

export type FieldType =
  | "text"
  | "textarea"
  | "select"
  | "checkbox"
  | "radio"
  | "date"
  | "file"
  | "password"
  | "unknown"

export interface FieldSnapshot {
  readonly ref: string
  readonly label: string
  readonly type: FieldType
  readonly value: string
  readonly readonly: boolean
  readonly required: boolean
}

export interface FormSnapshot {
  readonly ref: string
  readonly name?: string
  readonly fields: readonly FieldSnapshot[]
}

export interface TableSnapshot {
  readonly ref: string
  readonly caption?: string
  readonly headers: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly rowCount: number
  readonly truncated: boolean
}

export type ButtonKind = "navigate" | "write" | "unknown"

export interface ButtonSnapshot {
  readonly ref: string
  readonly label: string
  readonly kind: ButtonKind
}

export interface PageSnapshot {
  readonly snapshotId: string
  readonly url: string
  readonly title: string
  readonly forms: readonly FormSnapshot[]
  readonly tables: readonly TableSnapshot[]
  readonly buttons: readonly ButtonSnapshot[]
  readonly notices: readonly string[]
  readonly truncated: boolean
  readonly focusHint: string | null
  readonly bytes: number
}

export interface RawFieldSnapshot {
  readonly ref?: string
  readonly label?: string
  readonly type?: string
  readonly value?: string
  readonly readonly?: boolean
  readonly required?: boolean
  readonly name?: string
  readonly id?: string
  readonly autocomplete?: string
}

export interface RawFormSnapshot {
  readonly ref?: string
  readonly name?: string
  readonly fields?: readonly RawFieldSnapshot[]
}

export interface RawTableSnapshot {
  readonly ref?: string
  readonly caption?: string
  readonly headers?: readonly string[]
  readonly rows?: readonly (readonly string[])[]
  readonly rowCount?: number
  readonly truncated?: boolean
}

export interface RawButtonSnapshot {
  readonly ref?: string
  readonly label?: string
  readonly kind?: string
  readonly tag?: string
  readonly href?: string
  readonly type?: string
}

export interface RawPageSnapshot {
  readonly url?: string
  readonly title?: string
  /** 页面可见文本（仅用于认证检测，不进入 PageSnapshot）。 */
  readonly text?: string
  /** 页面内可信用户输入（pointerdown/mousedown/keydown）最近时间戳（epoch ms，供接管检测）。 */
  readonly lastUserInputAt?: number
  readonly forms?: readonly RawFormSnapshot[]
  readonly tables?: readonly RawTableSnapshot[]
  readonly buttons?: readonly RawButtonSnapshot[]
  readonly notices?: readonly string[]
}

export interface SnapshotBuildOptions {
  readonly snapshotId?: string
  readonly maxBytes?: number
  readonly url?: string
  readonly title?: string
  readonly env?: Record<string, string | undefined>
  readonly generateSnapshotId?: () => string
  /** read_page 的 focus 提示：优先保留匹配的表单/表格（fix wave1）。 */
  readonly focus?: string
}

/** 与 `browser-mcp-server.ts` 一致的桥可控文本上限（字节）。 */
const FOCUS_HINT_MAX_BYTES = 120
const FOCUS_HINT_LABEL_MAX_BYTES = 32
const DEFAULT_FOCUS_HINT_FALLBACK = "请聚焦页面目标区域后重试"
/** 单条页面提示文本上限（data-model §3.1「notices（截断）」；避免单条大文本挤掉表单字段）。 */
const NOTICE_MAX_BYTES = 512

/** 页面元素 ref 属性名（T017 的 click/fill 按此定位）。 */
export const SNAPSHOT_REF_ATTR = "data-openhive-ref"

/** 可见文本抽取上限（字符），避免把整页大文本塞进桥内存/认证检测。 */
const PAGE_TEXT_MAX_CHARS = 20_000

/** 与 `packages/auth/src/browser-automation.ts` 的 `snapshotMaxBytes` 同口径（非法回落默认）。 */
export function snapshotMaxBytesFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env[BROWSER_SNAPSHOT_MAX_BYTES_ENV]
  if (raw === undefined) return DEFAULT_SNAPSHOT_MAX_BYTES
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_SNAPSHOT_MAX_BYTES
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_SNAPSHOT_MAX_BYTES
  return value
}

/** 单次截图字节上限（与 auth `screenshotMaxBytes` 同口径；非法回落 4 MiB）。 */
export function screenshotMaxBytesFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env[BROWSER_SCREENSHOT_MAX_BYTES_ENV]
  if (raw === undefined) return DEFAULT_SCREENSHOT_MAX_BYTES
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_SCREENSHOT_MAX_BYTES
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_SCREENSHOT_MAX_BYTES
  return value
}

/** 按 UTF-8 字节上限截断文本（超出保留前缀并加 `…`，不切断多字节字符；与中继 `boundText` 同形）。 */
export function boundText(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  const ellipsis = "…"
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8")
  if (maxBytes <= ellipsisBytes) return ""
  let used = 0
  let result = ""
  const budget = maxBytes - ellipsisBytes
  for (const char of value) {
    const bytes = Buffer.byteLength(char, "utf8")
    if (used + bytes > budget) break
    result += char
    used += bytes
  }
  return `${result}${ellipsis}`
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function scalarString(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  return ""
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "")
}

// ---------------------------------------------------------------------------
// 字段类型与密码清空
// ---------------------------------------------------------------------------

const PASSWORD_TYPE_HINTS: ReadonlySet<string> = new Set(["password", "passwd", "pwd", "pass", "passcode"])

function isPasswordLikeHint(raw: Record<string, unknown>): boolean {
  const hints = [raw.name, raw.id, raw.autocomplete, raw.label].map(scalarString).join(" ").toLowerCase()
  return /(password|passwd|pwd|passcode|密码|口令)/i.test(hints)
}

/**
 * 归一字段类型并强制清空密码类值：
 * - `PASSWORD`/`passwd` 等大小写变形都归为 `password`；
 * - 非白名单类型归为 `unknown`（值同样清空，避免未知控件泄露敏感值）；
 * - 名称/标签/autocomplete 带密码语义的文本类控件也按 `password` 处理。
 */
function normalizeFieldType(raw: Record<string, unknown>): FieldType {
  const rawType = scalarString(raw.type).trim().toLowerCase()
  if (PASSWORD_TYPE_HINTS.has(rawType)) return "password"
  switch (rawType) {
    case "text":
    case "email":
    case "number":
    case "search":
    case "tel":
    case "url":
    case "string":
      return isPasswordLikeHint(raw) ? "password" : "text"
    case "textarea":
      return isPasswordLikeHint(raw) ? "password" : "textarea"
    case "select":
    case "select-one":
    case "select-multiple":
      return "select"
    case "checkbox":
      return "checkbox"
    case "radio":
      return "radio"
    case "date":
    case "datetime-local":
    case "month":
    case "week":
    case "time":
      return "date"
    case "file":
      return "file"
    case "":
      return isPasswordLikeHint(raw) ? "password" : "unknown"
    default:
      return "unknown"
  }
}

function normalizeField(raw: Record<string, unknown>, fallbackRef: string): FieldSnapshot {
  const type = normalizeFieldType(raw)
  const clearValue = type === "password" || type === "unknown"
  return {
    ref: nonEmptyString(raw.ref) ?? fallbackRef,
    label: scalarString(raw.label),
    type,
    value: clearValue ? "" : scalarString(raw.value),
    readonly: raw.readonly === true || raw.readonly === "true",
    required: raw.required === true || raw.required === "true",
  }
}

// ---------------------------------------------------------------------------
// 按钮分类（unknown 按写处理）
// ---------------------------------------------------------------------------

const WRITE_BUTTON_KEYWORDS = [
  "提交",
  "保存",
  "删除",
  "移除",
  "确认",
  "确定",
  "新增",
  "添加",
  "新建",
  "修改",
  "编辑",
  "更新",
  "撤销",
  "作废",
  "审核",
  "审批",
  "注销",
  "启用",
  "停用",
  "导入",
  "上传",
  "清空",
  "重置",
  "submit",
  "save",
  "delete",
  "remove",
  "confirm",
  "create",
  "add",
  "update",
  "edit",
  "apply",
  "approve",
  "reject",
  "upload",
  "import",
  "reset",
  "backup",
  "restore",
] as const

const NAVIGATE_BUTTON_KEYWORDS = [
  "下一页",
  "上一页",
  "首页",
  "尾页",
  "返回",
  "跳转",
  "翻页",
  "查看",
  "详情",
  "预览",
  "查询",
  "搜索",
  "筛选",
  "检索",
  "刷新",
  "next page",
  "previous page",
  "prev page",
  "first page",
  "last page",
  "back to list",
  "go back",
  "next",
  "previous",
  "prev",
  "back",
  "view",
  "detail",
  "details",
] as const

const ASCII_KEYWORD = /^[a-z0-9 ]+$/

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 关键词匹配：中文按紧凑子串；英文按 ASCII 词边界（`Backup` 不命中 `back`、
 * `Review` 不命中 `view`、`Page Setup` 不命中已移除的裸 `page`）。
 */
function matchesButtonKeyword(label: string, compact: string, keyword: string): boolean {
  if (!ASCII_KEYWORD.test(keyword)) return compact.includes(keyword)
  const body = keyword
    .trim()
    .split(/\s+/)
    .map((part) => escapeRegExp(part))
    .join("\\s+")
  return new RegExp(`(?:^|[^a-z0-9])${body}(?:[^a-z0-9]|$)`, "i").test(label)
}

/** 判断按钮种类；写关键词优先于导航关键词，`unknown` 不得被标成 `navigate`。 */
export function classifyButtonKind(raw: Pick<RawButtonSnapshot, "label" | "tag" | "href" | "type" | "kind">): ButtonKind {
  const label = collapse(raw.label ?? "").toLowerCase()
  const compact = label.replace(/\s+/g, "")
  if (WRITE_BUTTON_KEYWORDS.some((keyword) => matchesButtonKeyword(label, compact, keyword))) return "write"

  const tag = (raw.tag ?? "").trim().toLowerCase()
  const href = (raw.href ?? "").trim()
  const type = (raw.type ?? "").trim().toLowerCase()
  // FR-023：锚点带非 http/https 协议（file:/data:/blob:/about:/javascript: 等）一律不视为可导航，
  // 即使文案含导航关键词也不得走 click_navigation（防止把本地文件/脚本地址点开）。
  if (tag === "a" && href !== "" && !isNavigableHref(href)) return "unknown"
  if (NAVIGATE_BUTTON_KEYWORDS.some((keyword) => matchesButtonKeyword(label, compact, keyword))) return "navigate"
  if (tag === "a" && isNavigableHref(href)) return "navigate"
  if (tag === "input" && (type === "submit" || type === "image" || type === "reset")) return "write"
  if (tag === "button" && type === "submit") return "write"
  if (raw.kind === "write" || raw.kind === "unknown" || raw.kind === "navigate") return raw.kind
  return "unknown"
}

/**
 * 去掉 URL 里的 ASCII 控制字符（`\t`/`\n`/`\r`/NUL 等）再判协议：
 * WHATWG URL 会静默剥离这些字符，`java\nscript:` / `java\tscript:` / `da\nta:` 必须按
 * 真实协议拒绝（fix wave1：控制字符协议绕过）。
 */
export function stripUrlControlChars(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]+/g, "").trim()
}

/** 绝对 http/https 地址判定（open_page / Page.navigate 用；不接受相对路径）。 */
export function isHttpAbsoluteUrl(value: string): boolean {
  try {
    const parsed = new URL(stripUrlControlChars(value))
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * 可导航地址限制（FR-023）：绝对地址只接受 http/https；相对路径与 `//host` 继承当前页协议，
 * 视为可导航；`#` 锚点与 `file:`/`data:`/`blob:`/`about:`/`javascript:` 等协议一律拒绝。
 * 先剥离控制字符，防止 `java\nscript:` 之类绕过协议检查。
 */
export function isNavigableHref(href: string): boolean {
  const value = stripUrlControlChars(href)
  if (value === "" || value.startsWith("#")) return false
  if (value.startsWith("//")) return true
  const scheme = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)
  if (scheme === null) return true
  const name = scheme[1]!.toLowerCase()
  return name === "http" || name === "https"
}

/** 是否允许走 `click_navigation`：只有明确 `navigate` 的按钮；`unknown` 按写处理。 */
export function isNavigationClickable(button: Pick<ButtonSnapshot, "kind">): boolean {
  return button.kind === "navigate"
}

// ---------------------------------------------------------------------------
// 规范化 + 裁剪
// ---------------------------------------------------------------------------

function normalizeForm(raw: Record<string, unknown>, index: number): DraftForm {
  const ref = nonEmptyString(raw.ref) ?? `form_${index + 1}`
  const fields = asArray(raw.fields)
    .filter(isRecord)
    .map((field, fieldIndex) => normalizeField(field, `field_${index + 1}_${fieldIndex + 1}`))
  const name = typeof raw.name === "string" ? raw.name : undefined
  return name === undefined ? { ref, fields } : { ref, name, fields }
}

function normalizeTable(raw: Record<string, unknown>, index: number): DraftTable {
  const rows = asArray(raw.rows).map((row) =>
    Array.isArray(row) ? row.map((cell) => scalarString(cell)) : [],
  )
  const rowCountRaw = raw.rowCount
  const rowCount =
    typeof rowCountRaw === "number" && Number.isFinite(rowCountRaw) && rowCountRaw >= 0
      ? Math.floor(rowCountRaw)
      : rows.length
  const headers = asArray(raw.headers).map((header) => scalarString(header))
  const caption = typeof raw.caption === "string" ? raw.caption : undefined
  return {
    ref: nonEmptyString(raw.ref) ?? `table_${index + 1}`,
    ...(caption === undefined ? {} : { caption }),
    headers,
    rows,
    rowCount,
    truncated: raw.truncated === true,
  }
}

/**
 * 从原始页面抽取结果取**未裁剪**的全部表格（与 `buildPageSnapshot` 的规范化同源）。
 * `read_table` 用它按 ref 分页，避免大表在快照裁剪时丢行/整表弹出后读不到（US2 / FR-006/007）。
 */
export function rawTablesFromPage(raw: unknown): TableSnapshot[] {
  if (!isRecord(raw)) return []
  return asArray(raw.tables).filter(isRecord).map((table, index) => normalizeTable(table, index))
}

function normalizeButton(raw: Record<string, unknown>, index: number): ButtonSnapshot {
  return {
    ref: nonEmptyString(raw.ref) ?? `button_${index + 1}`,
    label: scalarString(raw.label),
    kind: classifyButtonKind({
      label: scalarString(raw.label),
      tag: scalarString(raw.tag),
      href: scalarString(raw.href),
      type: scalarString(raw.type),
      kind: scalarString(raw.kind),
    }),
  }
}

interface DraftForm {
  ref: string
  name?: string
  fields: FieldSnapshot[]
}

interface DraftTable {
  ref: string
  caption?: string
  headers: string[]
  rows: string[][]
  rowCount: number
  truncated: boolean
}

interface SnapshotDraft {
  snapshotId: string
  url: string
  title: string
  forms: DraftForm[]
  tables: DraftTable[]
  buttons: ButtonSnapshot[]
  notices: string[]
  truncated: boolean
  focusHint: string | null
  bytes: number
}

function defaultSnapshotId(generate?: () => string): string {
  if (generate !== undefined) {
    const generated = nonEmptyString(generate())
    if (generated !== null) return generated
  }
  return `snap_${randomBytes(8).toString("hex")}`
}

/** 写入自指 `bytes` 字段并返回序列化后的快照（收敛到 `bytes === JSON 字节数`）。 */
export function sealSnapshot(snapshot: Omit<PageSnapshot, "bytes">): PageSnapshot {
  let guess = 0
  let sealed: PageSnapshot = { ...snapshot, bytes: guess }
  for (let index = 0; index < 10; index += 1) {
    const size = byteLength(sealed)
    if (size === guess) return sealed
    guess = size
    sealed = { ...snapshot, bytes: guess }
  }
  let size = byteLength(sealed)
  for (let index = 0; index < 4; index += 1) {
    const next = { ...snapshot, bytes: size }
    const nextSize = byteLength(next)
    sealed = next
    if (nextSize === size) break
    size = nextSize
  }
  return sealed
}

function defaultFocusHint(snapshot: Pick<PageSnapshot, "forms" | "tables">, focus?: string): string {
  if (focus !== undefined && focus.trim() !== "") {
    const label = boundText(focus.trim(), FOCUS_HINT_LABEL_MAX_BYTES).trim()
    return boundText(`请聚焦「${label !== "" ? label : "目标区域"}」查看内容`, FOCUS_HINT_MAX_BYTES)
  }
  const form = snapshot.forms[0]
  if (form !== undefined) {
    const rawLabel = form.name !== undefined && form.name.trim() !== "" ? form.name : form.ref
    const label = boundText(rawLabel, FOCUS_HINT_LABEL_MAX_BYTES).trim()
    return boundText(`请聚焦表单「${label !== "" ? label : "表单"}」查看字段`, FOCUS_HINT_MAX_BYTES)
  }
  const table = snapshot.tables[0]
  if (table !== undefined) {
    const rawLabel = table.caption !== undefined && table.caption.trim() !== "" ? table.caption : table.ref
    const label = boundText(rawLabel, FOCUS_HINT_LABEL_MAX_BYTES).trim()
    return boundText(`请聚焦表格「${label !== "" ? label : "表格"}」并用 read_table 分页读取`, FOCUS_HINT_MAX_BYTES)
  }
  return DEFAULT_FOCUS_HINT_FALLBACK
}

function draftFits(snapshot: SnapshotDraft, maxBytes: number): boolean {
  return sealSnapshot(snapshot).bytes <= maxBytes
}

/**
 * 按上限裁剪（与中继 `trimSnapshot` 同序）：
 * 保留表单字段/提示文本 → 先裁最后一张表的行（二分找最长可放前缀）→ 依次从尾部弹表格、
 * 按钮、表单字段、表单、提示文本、标题/URL/snapshotId → 最后退到最短 focusHint。
 */
function trimDraft(draft: SnapshotDraft, maxBytes: number, focus?: string): PageSnapshot {
  if (draft.truncated && draft.focusHint === null) draft.focusHint = defaultFocusHint(draft, focus)
  if (draftFits(draft, maxBytes)) return sealSnapshot(draft)

  draft.truncated = true
  if (draft.focusHint === null) draft.focusHint = defaultFocusHint(draft, focus)
  const fits = () => draftFits(draft, maxBytes)

  let guard = 0
  while (!fits()) {
    guard += 1
    if (guard > 10_000) break

    const lastTable = draft.tables[draft.tables.length - 1]
    if (lastTable !== undefined) {
      if (lastTable.rows.length > 0) {
        const original = lastTable.rows
        let best = 0
        let low = 0
        let high = original.length - 1
        while (low <= high) {
          const mid = Math.floor((low + high) / 2)
          lastTable.rows = original.slice(0, mid)
          if (fits()) {
            best = mid
            low = mid + 1
          } else {
            high = mid - 1
          }
        }
        lastTable.rows = original.slice(0, best)
        lastTable.truncated = true
        continue
      }
      draft.tables.pop()
      continue
    }
    if (draft.buttons.length > 0) {
      draft.buttons.pop()
      continue
    }
    const lastForm = draft.forms[draft.forms.length - 1]
    if (lastForm !== undefined) {
      if (lastForm.fields.length > 0) {
        lastForm.fields.pop()
        continue
      }
      draft.forms.pop()
      continue
    }
    if (draft.notices.length > 0) {
      draft.notices.pop()
      continue
    }
    if (draft.title !== "") {
      draft.title = ""
      continue
    }
    if (draft.url !== "") {
      draft.url = ""
      continue
    }
    if (draft.snapshotId !== "") {
      draft.snapshotId = ""
      continue
    }
    if (draft.focusHint !== null && draft.focusHint !== DEFAULT_FOCUS_HINT_FALLBACK) {
      draft.focusHint = DEFAULT_FOCUS_HINT_FALLBACK
      continue
    }
    break
  }
  return sealSnapshot(draft)
}

/**
 * 把原始抽取结果规范化为 `PageSnapshot` 并按 `maxBytes` 裁剪。
 * `maxBytes` 缺省取 env（`OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES`，非法回落 32768）。
 */
export function buildPageSnapshot(raw: unknown, options: SnapshotBuildOptions = {}): PageSnapshot {
  if (!isRecord(raw)) throw new Error("页面快照数据格式无效")
  const env = options.env ?? process.env
  const maxBytesRaw = options.maxBytes ?? snapshotMaxBytesFromEnv(env)
  const maxBytes =
    typeof maxBytesRaw === "number" && Number.isFinite(maxBytesRaw) && maxBytesRaw > 0
      ? Math.floor(maxBytesRaw)
      : snapshotMaxBytesFromEnv(env)

  const focusRaw = typeof options.focus === "string" ? options.focus.trim() : ""
  let forms = asArray(raw.forms).filter(isRecord).map((form, index) => normalizeForm(form, index))
  let tables = asArray(raw.tables).filter(isRecord).map((table, index) => normalizeTable(table, index))
  if (focusRaw !== "") {
    const focusNeedle = normalizeForMatch(focusRaw)
    const formMatches = (form: DraftForm) =>
      [form.name ?? "", form.ref, ...form.fields.map((field) => field.label)]
        .some((text) => normalizeForMatch(text).includes(focusNeedle))
    const tableMatches = (table: DraftTable) =>
      [table.caption ?? "", table.ref, ...table.headers].some((text) => normalizeForMatch(text).includes(focusNeedle))
    forms = [...forms.filter(formMatches), ...forms.filter((form) => !formMatches(form))]
    tables = [...tables.filter(tableMatches), ...tables.filter((table) => !tableMatches(table))]
  }
  const buttons = asArray(raw.buttons).filter(isRecord).map((button, index) => normalizeButton(button, index))
  let noticeTruncated = false
  const notices = asArray(raw.notices)
    .map((item) => scalarString(item))
    .filter((item) => item.trim() !== "")
    .map((item) => {
      if (Buffer.byteLength(item, "utf8") <= NOTICE_MAX_BYTES) return item
      noticeTruncated = true
      return boundText(item, NOTICE_MAX_BYTES)
    })

  const rawFocusHint = typeof raw.focusHint === "string" ? raw.focusHint : ""
  const focusHintTruncated =
    rawFocusHint.trim() !== "" && Buffer.byteLength(rawFocusHint, "utf8") > FOCUS_HINT_MAX_BYTES
  const focusHint = rawFocusHint.trim() !== "" ? boundText(rawFocusHint, FOCUS_HINT_MAX_BYTES) : null

  const draft: SnapshotDraft = {
    snapshotId:
      nonEmptyString(options.snapshotId) ??
      nonEmptyString(raw.snapshotId) ??
      defaultSnapshotId(options.generateSnapshotId),
    url: options.url !== undefined ? options.url : scalarString(raw.url),
    title: options.title !== undefined ? options.title : scalarString(raw.title),
    forms,
    tables,
    buttons,
    notices,
    truncated: raw.truncated === true || focusHintTruncated || noticeTruncated,
    focusHint,
    bytes: 0,
  }
  return trimDraft(draft, maxBytes, focusRaw === "" ? undefined : focusRaw)
}

/** 从 fixture HTML 抽取快照（测试/离线校验用；真实浏览器走 `PAGE_SNAPSHOT_SCRIPT`）。 */
export function extractSnapshotFromHtml(html: string, options: SnapshotBuildOptions = {}): PageSnapshot {
  const raw = parseFixtureHtml(html, { url: options.url, title: options.title })
  return buildPageSnapshot(raw, options)
}

// ---------------------------------------------------------------------------
// 极简 HTML 解析（fixture 用；零依赖）
// ---------------------------------------------------------------------------

interface HtmlNode {
  readonly tag: string
  readonly attrs: Record<string, string>
  readonly children: HtmlNode[]
  readonly parent: HtmlNode | null
  readonly text?: string
}

const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const RAW_TEXT_TAGS: ReadonlySet<string> = new Set(["script", "style", "title", "textarea"])

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, code: string) => {
    if (code.startsWith("#")) {
      const hex = code[1]?.toLowerCase() === "x"
      const parsed = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0x10ffff) return match
      try {
        return String.fromCodePoint(parsed)
      } catch {
        return match
      }
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match
  })
}

function appendTextNode(parent: HtmlNode, rawText: string): void {
  if (rawText === "") return
  parent.children.push({ tag: "#text", attrs: {}, children: [], parent, text: decodeEntities(rawText) })
}

function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: "#root", attrs: {}, children: [], parent: null }
  const stack: HtmlNode[] = [root]
  const lower = html.toLowerCase()
  const length = html.length
  let index = 0

  while (index < length) {
    const lt = html.indexOf("<", index)
    if (lt === -1) {
      appendTextNode(stack[stack.length - 1]!, html.slice(index))
      break
    }
    if (lt > index) appendTextNode(stack[stack.length - 1]!, html.slice(index, lt))

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      index = end === -1 ? length : end + 3
      continue
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9)
      index = end === -1 ? length : end + 3
      continue
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2)
      index = end === -1 ? length : end + 1
      continue
    }
    if (html.startsWith("</", lt)) {
      const end = html.indexOf(">", lt + 2)
      const rawName = (end === -1 ? html.slice(lt + 2) : html.slice(lt + 2, end)).trim().toLowerCase()
      const name = rawName.split(/\s+/)[0] ?? ""
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]!.tag === name) {
          stack.length = depth
          break
        }
      }
      index = end === -1 ? length : end + 1
      continue
    }

    let cursor = lt + 1
    let name = ""
    while (cursor < length && /[a-zA-Z0-9:_-]/.test(html.charAt(cursor))) {
      name += html[cursor]
      cursor += 1
    }
    if (name === "") {
      appendTextNode(stack[stack.length - 1]!, "<")
      index = lt + 1
      continue
    }
    const tag = name.toLowerCase()
    const attrs: Record<string, string> = {}
    let selfClosing = false
    while (cursor < length) {
      while (cursor < length && /\s/.test(html.charAt(cursor))) cursor += 1
      if (cursor >= length) break
      if (html.charAt(cursor) === ">") {
        cursor += 1
        break
      }
      if (html.charAt(cursor) === "/" && html.charAt(cursor + 1) === ">") {
        selfClosing = true
        cursor += 2
        break
      }
      let attrName = ""
      while (cursor < length && !/[\s=/>]/.test(html.charAt(cursor))) {
        attrName += html[cursor]
        cursor += 1
      }
      if (attrName === "") {
        cursor += 1
        continue
      }
      while (cursor < length && /\s/.test(html.charAt(cursor))) cursor += 1
      let attrValue = ""
      if (html.charAt(cursor) === "=") {
        cursor += 1
        while (cursor < length && /\s/.test(html.charAt(cursor))) cursor += 1
        if (html.charAt(cursor) === '"' || html.charAt(cursor) === "'") {
          const quote = html.charAt(cursor)
          cursor += 1
          const start = cursor
          while (cursor < length && html.charAt(cursor) !== quote) cursor += 1
          attrValue = html.slice(start, cursor)
          if (cursor < length) cursor += 1
        } else {
          const start = cursor
          while (cursor < length && !/[\s>]/.test(html.charAt(cursor))) cursor += 1
          attrValue = html.slice(start, cursor)
        }
      }
      attrs[attrName.toLowerCase()] = decodeEntities(attrValue)
    }
    index = cursor

    if (RAW_TEXT_TAGS.has(tag)) {
      const closeToken = `</${tag}`
      let closeIndex = lower.indexOf(closeToken, index)
      let content = ""
      if (closeIndex === -1) {
        content = html.slice(index)
        index = length
      } else {
        content = html.slice(index, closeIndex)
        const gt = html.indexOf(">", closeIndex)
        index = gt === -1 ? length : gt + 1
      }
      if (tag === "script" || tag === "style") continue
      const parent = stack[stack.length - 1]!
      const node: HtmlNode = { tag, attrs, children: [], parent }
      parent.children.push(node)
      appendTextNode(node, content)
      continue
    }

    const parent = stack[stack.length - 1]!
    const node: HtmlNode = { tag, attrs, children: [], parent }
    parent.children.push(node)
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(node)
  }
  return root
}

function walk(node: HtmlNode, visit: (node: HtmlNode) => void): void {
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function findAll(root: HtmlNode, tag: string): HtmlNode[] {
  const result: HtmlNode[] = []
  walk(root, (node) => {
    if (node.tag === tag) result.push(node)
  })
  return result
}

function rawTextOf(node: HtmlNode): string {
  if (node.tag === "#text") return node.text ?? ""
  if (node.tag === "script" || node.tag === "style") return ""
  return node.children.map(rawTextOf).join("")
}

function textOf(node: HtmlNode): string {
  return collapse(rawTextOf(node))
}

function hasAttr(node: HtmlNode, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(node.attrs, name)
}

function attr(node: HtmlNode, name: string): string {
  return node.attrs[name] ?? ""
}

function nearestAncestor(node: HtmlNode, tag: string): HtmlNode | null {
  let current: HtmlNode | null = node.parent
  while (current !== null) {
    if (current.tag === tag) return current
    current = current.parent
  }
  return null
}

function isHiddenNode(node: HtmlNode): boolean {
  if (hasAttr(node, "hidden")) return true
  if (attr(node, "aria-hidden").trim().toLowerCase() === "true") return true
  const style = attr(node, "style").toLowerCase().replace(/\s+/g, "")
  if (style.includes("display:none") || style.includes("visibility:hidden")) return true
  return false
}

function isHiddenInTree(node: HtmlNode): boolean {
  let current: HtmlNode | null = node
  while (current !== null) {
    if (isHiddenNode(current)) return true
    current = current.parent
  }
  return false
}

/** 标签文本：排除控件自身与选项/脚本/样式文本。 */
function labelTextOf(node: HtmlNode): string {
  const parts: string[] = []
  const visit = (current: HtmlNode): void => {
    if (current.tag === "#text") {
      parts.push(current.text ?? "")
      return
    }
    if (current.tag === "input" || current.tag === "select" || current.tag === "textarea" || current.tag === "button") return
    if (current.tag === "script" || current.tag === "style") return
    for (const child of current.children) visit(child)
  }
  for (const child of node.children) visit(child)
  return collapse(parts.join(" "))
}

function resolveLabel(root: HtmlNode, node: HtmlNode): string {
  const aria = collapse(attr(node, "aria-label"))
  if (aria !== "") return aria

  const id = attr(node, "id").trim()
  if (id !== "") {
    const labels = findAll(root, "label")
    const matched = labels.find((label) => attr(label, "for").trim() === id)
    if (matched !== undefined) {
      const text = labelTextOf(matched)
      if (text !== "") return text
    }
  }
  const implicit = nearestAncestor(node, "label")
  if (implicit !== null) {
    const text = labelTextOf(implicit)
    if (text !== "") return text
  }
  for (const key of ["title", "placeholder", "name", "id"] as const) {
    const value = collapse(attr(node, key))
    if (value !== "") return value
  }
  return ""
}

function controlToRawField(root: HtmlNode, node: HtmlNode, ref: string): RawFieldSnapshot | null {
  const tag = node.tag
  let rawType = tag
  let value = ""
  if (tag === "input") {
    rawType = attr(node, "type").trim() || "text"
    const lowerType = rawType.toLowerCase()
    if (lowerType === "hidden" || lowerType === "submit" || lowerType === "button" || lowerType === "reset" || lowerType === "image") {
      return null
    }
    const valueAttr = hasAttr(node, "value") ? attr(node, "value") : undefined
    if (valueAttr !== undefined) value = valueAttr
    else if (lowerType === "checkbox" || lowerType === "radio") value = "on"
    else value = ""
  } else if (tag === "textarea") {
    rawType = "textarea"
    value = rawTextOf(node).trim()
  } else if (tag === "select") {
    rawType = "select"
    const options = findAll(node, "option").filter((option) => nearestAncestor(option, "select") === node)
    const selected = options.find((option) => hasAttr(option, "selected")) ?? options[0]
    if (selected !== undefined) {
      value = hasAttr(selected, "value") ? attr(selected, "value") : textOf(selected)
    }
  } else {
    return null
  }
  return {
    ref,
    label: resolveLabel(root, node),
    type: rawType,
    value,
    readonly:
      hasAttr(node, "readonly") || attr(node, "aria-readonly").trim().toLowerCase() === "true",
    required:
      hasAttr(node, "required") || attr(node, "aria-required").trim().toLowerCase() === "true",
    name: attr(node, "name"),
    id: attr(node, "id"),
    autocomplete: attr(node, "autocomplete"),
  }
}

function extractRawForms(root: HtmlNode): RawFormSnapshot[] {
  const forms: RawFormSnapshot[] = []
  const formNodes = findAll(root, "form")
  const controls: HtmlNode[] = []
  walk(root, (node) => {
    if (node.tag === "input" || node.tag === "textarea" || node.tag === "select") {
      if (!isHiddenInTree(node)) controls.push(node)
    }
  })

  const assigned = new Set<HtmlNode>()
  formNodes.forEach((formNode, formIndex) => {
    const formRef = nonEmptyString(attr(formNode, "data-openhive-ref")) ?? `form_${formIndex + 1}`
    const fields: RawFieldSnapshot[] = []
    for (const control of controls) {
      if (assigned.has(control)) continue
      if (nearestAncestor(control, "form") !== formNode) continue
      assigned.add(control)
      const field = controlToRawField(root, control, `field_${formIndex + 1}_${fields.length + 1}`)
      if (field !== null) fields.push(field)
    }
    const name = hasAttr(formNode, "name") ? attr(formNode, "name") : undefined
    forms.push(name === undefined ? { ref: formRef, fields } : { ref: formRef, name, fields })
  })

  const orphans = controls.filter((control) => !assigned.has(control))
  if (orphans.length > 0) {
    const orphanIndex = forms.length
    const fields: RawFieldSnapshot[] = []
    for (const control of orphans) {
      const field = controlToRawField(root, control, `field_${orphanIndex + 1}_${fields.length + 1}`)
      if (field !== null) fields.push(field)
    }
    if (fields.length > 0) forms.push({ ref: `form_${orphanIndex + 1}`, fields })
  }
  return forms
}

function extractRawTables(root: HtmlNode): RawTableSnapshot[] {
  const tableNodes = findAll(root, "table")
  return tableNodes.map((tableNode, tableIndex) => {
    const captionNode = findAll(tableNode, "caption").find((node) => nearestAncestor(node, "table") === tableNode)
    const rows = findAll(tableNode, "tr").filter((row) => nearestAncestor(row, "table") === tableNode)
    const cellNodesOf = (row: HtmlNode) => row.children.filter((child) => child.tag === "td" || child.tag === "th")
    const firstRow = rows[0]
    const firstRowIsHeader =
      firstRow !== undefined &&
      (cellNodesOf(firstRow).some((cell) => cell.tag === "th") ||
        nearestAncestor(firstRow, "thead") !== null)
    const headers = firstRowIsHeader ? cellNodesOf(firstRow).map((cell) => textOf(cell)) : []
    const dataRows = (firstRowIsHeader ? rows.slice(1) : rows).map((row) =>
      cellNodesOf(row).map((cell) => textOf(cell)),
    )
    return {
      ref: nonEmptyString(attr(tableNode, "data-openhive-ref")) ?? `table_${tableIndex + 1}`,
      ...(captionNode === undefined ? {} : { caption: textOf(captionNode) }),
      headers,
      rows: dataRows,
      rowCount: dataRows.length,
      truncated: false,
    }
  })
}

const NOTICE_CLASS_TOKEN = /(^|[\s_-])(alert|error|errors|notice|message|toast|warning|tips?)([\s_-]|$)/i

function isNoticeCandidate(node: HtmlNode): boolean {
  if (node.tag === "#root" || node.tag === "#text" || node.tag === "script" || node.tag === "style") return false
  if (["html", "head", "body", "title", "form", "table", "select", "option"].includes(node.tag)) return false
  if (attr(node, "role").trim().toLowerCase() === "alert") return true
  const live = attr(node, "aria-live").trim().toLowerCase()
  if (live !== "" && live !== "off") return true
  const marker = `${attr(node, "class")} ${attr(node, "id")}`
  return NOTICE_CLASS_TOKEN.test(marker)
}

function extractRawNotices(root: HtmlNode): string[] {
  const notices: string[] = []
  const seen = new Set<string>()
  const selected = new Set<HtmlNode>()
  const visit = (node: HtmlNode): void => {
    if (node.tag === "#text") return
    if (isHiddenInTree(node) && node.tag !== "#root") return
    if (isNoticeCandidate(node) && !hasSelectedAncestor(node, selected)) {
      const text = textOf(node)
      if (text !== "") {
        selected.add(node)
        if (!seen.has(text)) {
          seen.add(text)
          notices.push(text)
        }
        return
      }
    }
    for (const child of node.children) visit(child)
  }
  visit(root)
  return notices
}

function hasSelectedAncestor(node: HtmlNode, selected: Set<HtmlNode>): boolean {
  let current: HtmlNode | null = node.parent
  while (current !== null) {
    if (selected.has(current)) return true
    current = current.parent
  }
  return false
}

function extractRawButtons(root: HtmlNode): RawButtonSnapshot[] {
  const buttons: RawButtonSnapshot[] = []
  const visit = (node: HtmlNode): void => {
    if (node.tag === "#text") return
    if (node.tag !== "#root" && isHiddenInTree(node)) return
    const tag = node.tag
    const inputType = tag === "input" ? attr(node, "type").trim().toLowerCase() : ""
    const isButtonLike =
      tag === "a" ||
      tag === "button" ||
      (tag === "input" && ["submit", "button", "reset", "image"].includes(inputType)) ||
      attr(node, "role").trim().toLowerCase() === "button"
    if (isButtonLike && node.tag !== "#root") {
      const aria = collapse(attr(node, "aria-label"))
      const text = tag === "input" ? collapse(attr(node, "value")) : textOf(node)
      const label = aria !== "" ? aria : text !== "" ? text : collapse(attr(node, "title")) || attr(node, "value")
      buttons.push({
        ref: nonEmptyString(attr(node, "data-openhive-ref")) ?? `button_${buttons.length + 1}`,
        label,
        tag,
        href: attr(node, "href"),
        type: tag === "input" ? inputType : attr(node, "type"),
      })
    }
    for (const child of node.children) visit(child)
  }
  visit(root)
  return buttons
}

const VISIBLE_TEXT_SKIP_TAGS: ReadonlySet<string> = new Set(["script", "style", "title", "head", "noscript"])

function extractVisibleText(root: HtmlNode): string {
  const parts: string[] = []
  let length = 0
  const visit = (node: HtmlNode): void => {
    if (length >= PAGE_TEXT_MAX_CHARS) return
    if (node.tag === "#text") {
      const piece = collapse(node.text ?? "")
      if (piece !== "") {
        parts.push(piece)
        length += piece.length + 1
      }
      return
    }
    if (VISIBLE_TEXT_SKIP_TAGS.has(node.tag)) return
    if (node.tag !== "#root" && isHiddenInTree(node)) return
    for (const child of node.children) visit(child)
  }
  visit(root)
  return collapse(parts.join(" ")).slice(0, PAGE_TEXT_MAX_CHARS)
}

/** 解析 fixture HTML 为原始页面结构（与 `PAGE_SNAPSHOT_SCRIPT` 同形，供规范化/认证检测）。 */
export function parseFixtureHtml(
  html: string,
  meta: { readonly url?: string; readonly title?: string } = {},
): RawPageSnapshot {
  const root = parseHtml(html)
  const titleNode = findAll(root, "title")[0]
  const title = meta.title ?? (titleNode === undefined ? "" : textOf(titleNode))
  return {
    url: meta.url ?? "",
    title,
    text: extractVisibleText(root),
    forms: extractRawForms(root),
    tables: extractRawTables(root),
    buttons: extractRawButtons(root),
    notices: extractRawNotices(root),
  }
}

// ---------------------------------------------------------------------------
// 注入浏览器的页面抽取脚本（真实 CDP 路径）
// ---------------------------------------------------------------------------

/**
 * 自包含页面脚本：返回 `RawPageSnapshot` JSON（url/title/text/forms/tables/buttons/notices）。
 * 会为表单控件/表格/按钮补 `data-openhive-ref`，供 T017 的 click/fill 按 ref 定位。
 * 纯 DOM 读取，不提交表单、不填值、不发网络请求。
 */
export const PAGE_SNAPSHOT_SCRIPT = `(function () {
  var REF_ATTR = "${SNAPSHOT_REF_ATTR}";
  var MAX_TEXT = ${PAGE_TEXT_MAX_CHARS};
  var USER_INPUT_KEY = "__openhiveUserInputActivity";
  var userInputActivity = null;
  try {
    if (!window[USER_INPUT_KEY]) {
      var activityState = { installed: true, lastUserInputAt: 0 };
      var recordUserInput = function (ev) {
        try {
          if (!ev || ev.isTrusted !== true) return;
          activityState.lastUserInputAt = Date.now();
        } catch (e) {}
      };
      var inputEvents = ["pointerdown", "mousedown", "keydown"];
      for (var ie = 0; ie < inputEvents.length; ie++) {
        document.addEventListener(inputEvents[ie], recordUserInput, true);
      }
      window[USER_INPUT_KEY] = activityState;
    }
    userInputActivity = window[USER_INPUT_KEY];
  } catch (e) {}
  function clean(value) {
    return String(value == null ? "" : value).replace(/\\s+/g, " ").trim();
  }
  function refOf(el, fallback) {
    var existing = el.getAttribute(REF_ATTR);
    if (existing) return existing;
    try { el.setAttribute(REF_ATTR, fallback); } catch (e) {}
    return fallback;
  }
  function isHidden(el) {
    if (!el) return false;
    if (el.hidden) return true;
    var ariaHidden = el.getAttribute && el.getAttribute("aria-hidden");
    if (ariaHidden && ariaHidden.trim().toLowerCase() === "true") return true;
    try {
      var style = window.getComputedStyle(el);
      if (style && (style.display === "none" || style.visibility === "hidden")) return true;
    } catch (e) {}
    return false;
  }
  function hiddenInTree(el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (isHidden(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function labelTextOf(el) {
    if (!el) return "";
    var out = [];
    function visit(node) {
      for (var child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          out.push(child.nodeValue || "");
        } else if (child.nodeType === 1) {
          var tag = child.tagName.toLowerCase();
          if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button" || tag === "script" || tag === "style") continue;
          visit(child);
        }
      }
    }
    visit(el);
    return clean(out.join(" "));
  }
  function resolveLabel(el) {
    var aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    var labels = el.labels;
    if (labels && labels.length > 0) {
      var text = labelTextOf(labels[0]);
      if (text) return text;
    }
    if (el.id) {
      var all = document.getElementsByTagName("label");
      for (var i = 0; i < all.length; i++) {
        if (all[i].htmlFor === el.id) {
          var forText = labelTextOf(all[i]);
          if (forText) return forText;
        }
      }
    }
    if (el.closest) {
      var wrapper = el.closest("label");
      if (wrapper) {
        var wrapText = labelTextOf(wrapper);
        if (wrapText) return wrapText;
      }
    }
    var keys = ["title", "placeholder", "name", "id"];
    for (var k = 0; k < keys.length; k++) {
      var value = clean(el.getAttribute(keys[k]));
      if (value) return value;
    }
    return "";
  }
  function rawField(el, ref) {
    var tag = el.tagName.toLowerCase();
    var rawType = tag;
    var value = "";
    if (tag === "input") {
      rawType = (el.getAttribute("type") || "text").trim();
      var lower = rawType.toLowerCase();
      if (lower === "hidden" || lower === "submit" || lower === "button" || lower === "reset" || lower === "image") return null;
      // 密码值不离开页面（与 fixture 抽取/buildPageSnapshot 的「密码类字段值恒为空」同口径）。
      value = lower === "password" ? "" : (el.value == null ? "" : String(el.value));
    } else if (tag === "textarea") {
      rawType = "textarea";
      value = el.value == null ? "" : String(el.value);
    } else if (tag === "select") {
      rawType = "select";
      value = el.value == null ? "" : String(el.value);
    } else {
      return null;
    }
    return {
      ref: ref,
      label: resolveLabel(el),
      type: rawType,
      value: value,
      readonly: el.readOnly === true || clean(el.getAttribute("aria-readonly")).toLowerCase() === "true",
      required: el.required === true || clean(el.getAttribute("aria-required")).toLowerCase() === "true",
      name: el.getAttribute("name") || "",
      id: el.getAttribute("id") || "",
      autocomplete: el.getAttribute("autocomplete") || ""
    };
  }
  function extractForms() {
    var forms = [];
    var assigned = [];
    var controls = document.querySelectorAll("input, textarea, select");
    var formEls = document.getElementsByTagName("form");
    function pushFields(formEl, formIndex) {
      var fields = [];
      var elements = formEl.elements || [];
      for (var j = 0; j < elements.length; j++) {
        var el = elements[j];
        var tag = el.tagName.toLowerCase();
        if (tag !== "input" && tag !== "textarea" && tag !== "select") continue;
        if (hiddenInTree(el)) continue;
        assigned.push(el);
        var field = rawField(el, refOf(el, "field_" + (formIndex + 1) + "_" + (fields.length + 1)));
        if (field) fields.push(field);
      }
      var name = formEl.getAttribute("name");
      var formRef = refOf(formEl, "form_" + (formIndex + 1));
      var raw = { ref: formRef, fields: fields };
      if (name !== null) raw.name = name;
      forms.push(raw);
    }
    for (var i = 0; i < formEls.length; i++) pushFields(formEls[i], i);
    var orphans = [];
    for (var c = 0; c < controls.length; c++) {
      var control = controls[c];
      if (assigned.indexOf(control) >= 0) continue;
      if (hiddenInTree(control)) continue;
      if (control.form) continue;
      var field = rawField(control, refOf(control, "field_" + (formEls.length + 1) + "_" + (orphans.length + 1)));
      if (field) orphans.push(field);
    }
    if (orphans.length > 0) forms.push({ ref: "form_" + (formEls.length + 1), fields: orphans });
    return forms;
  }
  function cellText(cell) {
    return clean(cell.innerText || cell.textContent || "");
  }
  function ownerTable(el) {
    var parent = el ? el.parentElement : null;
    while (parent) {
      if (parent.tagName && parent.tagName.toLowerCase() === "table") return parent;
      parent = parent.parentElement;
    }
    return null;
  }
  function extractTables() {
    var tables = [];
    var nodes = document.getElementsByTagName("table");
    for (var i = 0; i < nodes.length; i++) {
      var table = nodes[i];
      // 只认「最近的 table 就是本表」的 caption，避免嵌套表继承内层 caption（与 fixture 同口径）。
      var captionEl = null;
      var captions = table.getElementsByTagName("caption");
      for (var ci = 0; ci < captions.length; ci++) {
        if (ownerTable(captions[ci]) === table) { captionEl = captions[ci]; break; }
      }
      var caption = captionEl ? cellText(captionEl) : "";
      var trs = table.getElementsByTagName("tr");
      var rows = [];
      for (var r = 0; r < trs.length; r++) {
        if (ownerTable(trs[r]) !== table) continue;
        rows.push(trs[r]);
      }
      function cellsOf(tr) {
        var out = [];
        for (var c = 0; c < tr.children.length; c++) {
          var child = tr.children[c];
          var tag = child.tagName.toLowerCase();
          if (tag === "td" || tag === "th") out.push(child);
        }
        return out;
      }
      function rowTexts(tr) {
        return cellsOf(tr).map(cellText);
      }
      var first = rows[0];
      var firstIsHeader = false;
      if (first) {
        var firstCells = cellsOf(first);
        for (var h = 0; h < firstCells.length; h++) {
          if (firstCells[h].tagName.toLowerCase() === "th") firstIsHeader = true;
        }
        var parent = first.parentElement;
        while (parent && parent !== table) {
          if (parent.tagName.toLowerCase() === "thead") firstIsHeader = true;
          parent = parent.parentElement;
        }
      }
      var headers = firstIsHeader ? rowTexts(first) : [];
      var dataRows = [];
      for (var d = firstIsHeader ? 1 : 0; d < rows.length; d++) dataRows.push(rowTexts(rows[d]));
      var rawTable = {
        ref: refOf(table, "table_" + (i + 1)),
        headers: headers,
        rows: dataRows,
        rowCount: dataRows.length,
        truncated: false
      };
      if (caption) rawTable.caption = caption;
      tables.push(rawTable);
    }
    return tables;
  }
  function extractButtons() {
    var buttons = [];
    var nodes = document.querySelectorAll("a, button, input[type=submit], input[type=button], input[type=reset], input[type=image], [role=button]");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (hiddenInTree(el)) continue;
      var tag = el.tagName.toLowerCase();
      var inputType = tag === "input" ? clean(el.getAttribute("type")).toLowerCase() : "";
      var aria = clean(el.getAttribute("aria-label"));
      var text = tag === "input" ? clean(el.value) : clean(el.innerText || el.textContent || "");
      var label = aria || text || clean(el.getAttribute("title")) || clean(el.getAttribute("value"));
      buttons.push({
        ref: refOf(el, "button_" + (i + 1)),
        label: label,
        tag: tag,
        href: el.getAttribute("href") || "",
        type: tag === "input" ? inputType : (el.getAttribute("type") || "")
      });
    }
    return buttons;
  }
  var NOTICE_TOKEN_RE = /(^|[\\s_-])(alert|error|errors|notice|message|toast|warning|tips?)([\\s_-]|$)/i;
  function isNoticeCandidate(el) {
    var tag = (el.tagName || "").toLowerCase();
    if (tag === "script" || tag === "style" || tag === "html" || tag === "head" || tag === "body" || tag === "title" || tag === "form" || tag === "table" || tag === "select" || tag === "option") return false;
    if (clean(el.getAttribute("role")).toLowerCase() === "alert") return true;
    var live = clean(el.getAttribute("aria-live")).toLowerCase();
    if (live !== "" && live !== "off") return true;
    var marker = (el.getAttribute("class") || "") + " " + (el.getAttribute("id") || "");
    return NOTICE_TOKEN_RE.test(marker);
  }
  function extractNotices() {
    var nodes = document.getElementsByTagName("*");
    var notices = [];
    var seen = {};
    var selected = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!isNoticeCandidate(el)) continue;
      if (hiddenInTree(el)) continue;
      var nested = false;
      var parent = el.parentElement;
      while (parent) {
        if (selected.indexOf(parent) >= 0) { nested = true; break; }
        parent = parent.parentElement;
      }
      if (nested) continue;
      var text = clean(el.innerText || el.textContent || "");
      if (!text) continue;
      selected.push(el);
      if (!seen[text]) {
        seen[text] = true;
        notices.push(text);
      }
    }
    return notices;
  }
  var bodyText = "";
  try {
    bodyText = clean(document.body ? (document.body.innerText || document.body.textContent || "") : "");
  } catch (e) {}
  return {
    url: String(location.href || ""),
    title: clean(document.title || ""),
    text: bodyText.slice(0, MAX_TEXT),
    lastUserInputAt: userInputActivity && typeof userInputActivity.lastUserInputAt === "number" ? userInputActivity.lastUserInputAt : 0,
    forms: extractForms(),
    tables: extractTables(),
    buttons: extractButtons(),
    notices: extractNotices()
  };
})()`
