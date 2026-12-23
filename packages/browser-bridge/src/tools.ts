/**
 * 【保留的定制 · 同步上游时不要丢】028 T017 · 桥工具执行面与写后回读。
 *
 * 契约：contracts/bridge-protocol.md §4–5、data-model.md §3.1/§3.2/§3.4、FR-007/009/012/013/014/015/016。
 *
 * ## 职责
 *
 * - 只实现桥执行的 10 个工具：`open_page / read_page / read_table / fill_field / click_navigation /
 *   screenshot` + 4 个写工具（`submit_form / save_record / delete_record / click_write_button`）；
 *   `list_systems / get_site_skill` 由中继本地读取站点技能，不在此注册；
 * - 每次页面操作前用快照 + site skill `auth_signals` 做认证检测：命中即 `auth_required`/`user_takeover`
 *   并停止，不代填/不绕过；`page_fingerprint` **只在 `open_page` 入口识别时校验**（后续子页/回读页
 *   不再要求入口指纹，否则导航/提交成功落到结果页会被误判 `page_mismatch`）；
 * - `fill_field` 只调用 `driver.fill`（set value/select + input/change，不派发 Enter、不提交）；
 *   `click_navigation` 只接受快照中 `navigate` 类按钮，写/未知按钮一律 `element_not_found`；
 * - 写工具严格校验 `BrowserWritePayload`（与 `auth/browser-automation.ts` 同形），按 `changes`
 *   解析目标字段（只读字段拒填 `bad_input`）并填值、取 `afterFill` 基线，再点击 `target` **恰好一次**；
 *   写后轮询回读，只有预期结果相对写前已改变且点击后相对 `afterFill` 有可观察结果（新提示/URL/标题/
 *   列表/表单变化，或值落到只读/结果区）才返回 `{ ok:true, verification:{...}, snapshot? }`；
 *   不符 `result_mismatch`、页面报错/提交失败 `write_failed`、认证中断 `auth_required`；**任何失败都不自动重试**；
 * - 可选 `snapshot` 只返回通过 `PageSnapshot` 形状校验的对象（非法时丢弃快照但保留 verification）；
 * - 中继随 `open_page`/写工具下发的内部参数 `_site_skill` 会与本地站点技能合并并缓存，供后续调用复用。
 *
 * ## 安全口径
 *
 * - 不暴露通用 `click` / 任意 JS；驱动 `evaluate` 只喂 `PAGE_SNAPSHOT_SCRIPT`；
 * - `open_page` 目标地址与可导航链接只允许 http/https（相对链接继承当前页协议）；
 * - 桥侧错误码只使用契约/中继可识别集合（+ `bad_input`），固定文案与服务端 `BROWSER_ERROR_MESSAGES` 一致；
 * - `siteSkillProvider` 可注入；缺省由 `index.ts` 读取同机站点技能，失败退化为通用启发式；
 * - 用户接管默认来源是 `PAGE_SNAPSHOT_SCRIPT` 捕获的页面可信输入时间戳（`lastUserInputAt`），
 *   可叠加注入 `userActivity` provider（取较近者）。
 */

import { randomBytes } from "node:crypto"
import {
  AUTH_REQUIRED_MESSAGE,
  USER_TAKEOVER_MESSAGE,
  detectAuth,
  type AuthDetectionResult,
  type UserActivity,
} from "./auth-detect"
import {
  BROWSER_UNAVAILABLE_MESSAGE,
  ELEMENT_NOT_FOUND_MESSAGE,
  BrowserDriverError,
  type BrowserDriver,
  type PageInfo,
  type ScreenshotResult,
} from "./cdp"
import { WRITE_TOOLS } from "./constants"
import { BridgeToolError, type ToolHandlerRegistry } from "./relay-client"
import {
  PAGE_SNAPSHOT_SCRIPT,
  boundText,
  buildPageSnapshot,
  isHttpAbsoluteUrl,
  isNavigationClickable,
  rawTablesFromPage,
  screenshotMaxBytesFromEnv,
  stripUrlControlChars,
  type ButtonSnapshot,
  type FieldSnapshot,
  type PageSnapshot,
  type RawFormSnapshot,
  type RawPageSnapshot,
} from "./snapshot"
import { SITE_SKILL_ID_PATTERN, type SiteSkillInfo } from "./site-skill"

export type { SiteSkillInfo } from "./site-skill"

/** 与服务端 `BROWSER_ERROR_MESSAGES` 逐字一致（非固定码也保持同口径）。 */
export const PAGE_MISMATCH_MESSAGE = "页面结构与预期不符，请停下并报告，不要自行重试或猜测操作。"
export const WRITE_FAILED_MESSAGE = "写操作执行失败，请停下并报告，不要自动重试。"
export const RESULT_MISMATCH_MESSAGE = "提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。"
export const SNAPSHOT_LIMITED_MESSAGE = "结果超过大小上限，请聚焦更小的范围后重试。"
export const TIMEOUT_MESSAGE = "调用超时，请稍后重试或检查本机助手状态。"

/** 中继随 open_page/写工具下发的站点技能内部参数（不来自用户入参，桥校验后剥离）。 */
export const SITE_SKILL_ARG = "_site_skill"

/** 桥执行面工具清单（`list_systems` / `get_site_skill` 由中继本地执行，不在此列）。 */
export const BRIDGE_TOOL_NAMES = [
  "open_page",
  "read_page",
  "read_table",
  "fill_field",
  "click_navigation",
  "screenshot",
  "submit_form",
  "save_record",
  "delete_record",
  "click_write_button",
] as const

export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number]

const WRITE_TOOL_SET: ReadonlySet<string> = new Set(WRITE_TOOLS)

/** 写操作类型闭集（镜像 `auth/browser-automation.ts` 的 `BROWSER_WRITE_OPERATIONS`）。 */
export const BROWSER_WRITE_OPERATIONS = ["create", "update", "delete", "submit", "confirm"] as const
export type BridgeWriteOperation = (typeof BROWSER_WRITE_OPERATIONS)[number]

export interface BridgeWriteChange {
  readonly field: string
  readonly before: string | null
  readonly after: string | null
}

/** `BrowserWritePayload`（data-model §3.2；字段与 `auth/browser-automation.ts` 同形）。 */
export interface BridgeWritePayload {
  readonly system: string
  readonly object: string
  readonly operation: BridgeWriteOperation
  readonly target: string
  readonly changes: readonly BridgeWriteChange[]
  readonly basis: string
  readonly snapshotId: string | null
}

export interface WriteVerification {
  readonly status: "ok"
  readonly evidence: string
  readonly snapshotId: string
}

/**
 * 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-012）：写成功结果的确定性「做了什么 + 结果」摘要。
 * 字段只来自已校验的 payload 与回读 verification，不由模型自由生成；SKILL 要求按此汇报。
 */
export interface WriteSummary {
  readonly system: string
  readonly object: string
  readonly operation: BridgeWriteOperation
  readonly target: string
  readonly verification: "ok"
  readonly evidence: string
  readonly snapshotId: string
}

export function buildWriteSummary(payload: BridgeWritePayload, verification: WriteVerification): WriteSummary {
  return {
    system: payload.system,
    object: payload.object,
    operation: payload.operation,
    target: payload.target,
    verification: "ok",
    evidence: verification.evidence,
    snapshotId: verification.snapshotId,
  }
}

export interface WriteSuccessData {
  readonly ok: true
  readonly summary?: WriteSummary
  readonly verification: WriteVerification
  readonly snapshot?: PageSnapshot
}

export type SiteSkillProvider = (
  system: string,
) => SiteSkillInfo | null | undefined | Promise<SiteSkillInfo | null | undefined>

export type UserActivityProvider = () => UserActivity | undefined | Promise<UserActivity | undefined>

export interface BridgeToolsOptions {
  readonly driver: BrowserDriver
  readonly env?: Record<string, string | undefined>
  readonly siteSkillProvider?: SiteSkillProvider
  readonly userActivity?: UserActivityProvider
  readonly writeSettleTimeoutMs?: number
  readonly writePollIntervalMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly screenshotMaxBytes?: number
  readonly generateSnapshotId?: () => string
}

interface PageState {
  readonly raw: Record<string, unknown>
  readonly snapshot: PageSnapshot
}

const DEFAULT_WRITE_SETTLE_TIMEOUT_MS = 5_000
const DEFAULT_WRITE_POLL_INTERVAL_MS = 200
const MAX_WRITE_POLL_ATTEMPTS = 1_000
const EVIDENCE_MAX_BYTES = 512

const WRITE_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "system",
  "object",
  "operation",
  "target",
  "changes",
  "basis",
  "snapshotId",
])
const WRITE_CHANGE_KEYS: ReadonlySet<string> = new Set(["field", "before", "after"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonNegativeMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function randomSnapshotId(): string {
  return `snap_${randomBytes(8).toString("hex")}`
}

// ---------------------------------------------------------------------------
// 错误映射（只产出契约/中继可识别错误码 + bad_input）
// ---------------------------------------------------------------------------

function mapDriverFailure(error: unknown, fallback: "browser_unavailable" | "write_failed"): BridgeToolError {
  if (error instanceof BridgeToolError) return error
  if (error instanceof BrowserDriverError) {
    switch (error.code) {
      case "element_not_found":
        return new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
      case "timeout":
        return new BridgeToolError("timeout", error.message.trim() !== "" ? error.message : TIMEOUT_MESSAGE)
      case "browser_unavailable":
        return new BridgeToolError(
          "browser_unavailable",
          error.message.trim() !== "" ? error.message : BROWSER_UNAVAILABLE_MESSAGE,
        )
      case "cdp_error":
        if (fallback === "write_failed") return new BridgeToolError("write_failed", WRITE_FAILED_MESSAGE)
        return new BridgeToolError(
          "browser_unavailable",
          error.message.trim() !== "" ? error.message : BROWSER_UNAVAILABLE_MESSAGE,
        )
    }
  }
  if (fallback === "write_failed") return new BridgeToolError("write_failed", WRITE_FAILED_MESSAGE)
  const message = error instanceof Error && error.message.trim() !== "" ? error.message : BROWSER_UNAVAILABLE_MESSAGE
  return new BridgeToolError("browser_unavailable", message)
}

function badInput(message: string): BridgeToolError {
  return new BridgeToolError("bad_input", message)
}

// ---------------------------------------------------------------------------
// 参数校验（读/填工具严格同服务端 normalizeArgs；写工具严格同 normalizeWritePayload）
// ---------------------------------------------------------------------------

function assertOnlyKeys(raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw badInput(`不认识的参数：${key}；可用参数：${allowed.join("、")}`)
  }
}

function requiredNonEmptyString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key]
  if (typeof value !== "string") throw badInput(`参数「${key}」必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw badInput(`参数「${key}」不能为空`)
  return trimmed
}

function optionalNonEmptyString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw badInput(`参数「${key}」必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw badInput(`参数「${key}」不能为空`)
  return trimmed
}

function optionalInteger(raw: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value)) throw badInput(`参数「${key}」必须是整数`)
  if (value < min) throw badInput(`参数「${key}」必须是不小于 ${min} 的整数`)
  return value
}

function readArgsObject(rawArgs: unknown): Record<string, unknown> {
  if (!isRecord(rawArgs)) throw badInput("工具参数必须是对象")
  return rawArgs
}

interface OpenPageArgs {
  readonly system?: string
  readonly url?: string
}
interface ReadPageArgs {
  readonly focus?: string
  readonly system?: string
}
interface ReadTableArgs {
  readonly ref: string
  readonly offset?: number
  readonly limit?: number
  readonly system?: string
}
interface FillFieldArgs {
  readonly ref: string
  readonly value: string
  readonly system?: string
}
interface ClickNavigationArgs {
  readonly ref: string
  readonly system?: string
}
interface ScreenshotArgs {
  readonly reason: string
}

/** 可选 `system` 参数：必须满足站点技能 id 格式 `[a-z0-9_-]+`（data-model §4）。 */
function optionalSystem(raw: Record<string, unknown>): string | undefined {
  const value = raw.system
  if (value === undefined) return undefined
  if (typeof value !== "string") throw badInput("参数「system」必须是字符串")
  const trimmed = value.trim()
  if (trimmed === "" || !SITE_SKILL_ID_PATTERN.test(trimmed)) {
    throw badInput("参数「system」只允许小写字母、数字、下划线和连字符")
  }
  return trimmed
}

function parseOpenPageArgs(rawArgs: unknown): OpenPageArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["system", "url", SITE_SKILL_ARG])
  const system = optionalSystem(raw)
  const url = optionalNonEmptyString(raw, "url")
  if (system === undefined && url === undefined) {
    throw badInput("缺少页面地址：通用网页请提供 url；配置站点技能的系统可传 system")
  }
  return {
    ...(system === undefined ? {} : { system }),
    ...(url === undefined ? {} : { url }),
  }
}

const SKILL_SCOPED_KEYS = ["system", SITE_SKILL_ARG] as const

function parseReadPageArgs(rawArgs: unknown): ReadPageArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["focus", ...SKILL_SCOPED_KEYS])
  const focus = optionalNonEmptyString(raw, "focus")
  const system = optionalSystem(raw)
  return {
    ...(focus === undefined ? {} : { focus }),
    ...(system === undefined ? {} : { system }),
  }
}

function parseReadTableArgs(rawArgs: unknown): ReadTableArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref", "offset", "limit", ...SKILL_SCOPED_KEYS])
  const ref = requiredNonEmptyString(raw, "ref")
  const offset = optionalInteger(raw, "offset", 0)
  const limit = optionalInteger(raw, "limit", 1)
  const system = optionalSystem(raw)
  return {
    ref,
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
    ...(system === undefined ? {} : { system }),
  }
}

function parseFillFieldArgs(rawArgs: unknown): FillFieldArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref", "value", ...SKILL_SCOPED_KEYS])
  const ref = requiredNonEmptyString(raw, "ref")
  if (typeof raw.value !== "string") throw badInput("参数「value」必须是字符串")
  const system = optionalSystem(raw)
  return { ref, value: raw.value, ...(system === undefined ? {} : { system }) }
}

function parseClickNavigationArgs(rawArgs: unknown): ClickNavigationArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref", ...SKILL_SCOPED_KEYS])
  const ref = requiredNonEmptyString(raw, "ref")
  const system = optionalSystem(raw)
  return { ref, ...(system === undefined ? {} : { system }) }
}

function parseScreenshotArgs(rawArgs: unknown): ScreenshotArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["reason"])
  return { reason: requiredNonEmptyString(raw, "reason") }
}

function isWriteOperation(value: unknown): value is BridgeWriteOperation {
  return typeof value === "string" && (BROWSER_WRITE_OPERATIONS as readonly string[]).includes(value)
}

function requiredPayloadText(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`写工具参数 ${name} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw new Error(`写工具参数 ${name} 不能为空`)
  return trimmed
}

function nullablePayloadText(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== "string") throw new Error(`写工具参数 ${name} 必须是字符串或 null`)
  return value
}

/** 严格校验 `BrowserWritePayload`（与 `auth/browser-automation.ts` 的 `normalizeWritePayload` 同形）。 */
export function parseWritePayload(rawArgs: unknown): BridgeWritePayload {
  try {
    if (!isRecord(rawArgs)) throw new Error("浏览器写工具参数必须是对象")
    for (const key of Object.keys(rawArgs)) {
      if (key === SITE_SKILL_ARG) continue
      if (!WRITE_PAYLOAD_KEYS.has(key)) throw new Error(`浏览器写工具参数含未知字段：${key}`)
    }
    const operationRaw = rawArgs.operation
    if (!isWriteOperation(operationRaw)) throw new Error(`写工具参数 operation 非法：${String(operationRaw)}`)
    if (!Array.isArray(rawArgs.changes)) throw new Error("写工具参数 changes 必须是数组")
    const changes = rawArgs.changes.map((item, index): BridgeWriteChange => {
      if (!isRecord(item)) throw new Error(`changes[${index}]必须是对象`)
      for (const key of Object.keys(item)) {
        if (!WRITE_CHANGE_KEYS.has(key)) throw new Error(`changes[${index}] 含未知字段：${key}`)
      }
      return {
        field: requiredPayloadText(item.field, `changes[${index}].field`),
        before: nullablePayloadText(item.before, `changes[${index}].before`),
        after: nullablePayloadText(item.after, `changes[${index}].after`),
      }
    })
    const snapshotRaw = rawArgs.snapshotId
    const system = requiredPayloadText(rawArgs.system, "system")
    if (!SITE_SKILL_ID_PATTERN.test(system)) {
      throw new Error("写工具参数 system 只允许小写字母、数字、下划线和连字符")
    }
    return {
      system,
      object: requiredPayloadText(rawArgs.object, "object"),
      operation: operationRaw,
      target: requiredPayloadText(rawArgs.target, "target"),
      changes,
      basis: requiredPayloadText(rawArgs.basis, "basis"),
      snapshotId:
        snapshotRaw === undefined || snapshotRaw === null ? null : requiredPayloadText(snapshotRaw, "snapshotId"),
    }
  } catch (error) {
    throw badInput(error instanceof Error ? error.message : "写工具参数不合法")
  }
}

// ---------------------------------------------------------------------------
// 站点技能规范化 / 页面指纹匹配
// ---------------------------------------------------------------------------

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (trimmed !== "") result.push(trimmed)
  }
  return result
}

function normalizeSiteSkill(value: unknown): SiteSkillInfo | undefined {
  if (!isRecord(value)) return undefined
  const entryUrls = normalizeStringList(value.entry_urls)
  const pageFingerprint = normalizeStringList(value.page_fingerprint)
  const authSignals = normalizeStringList(value.auth_signals)
  const forbidden = normalizeStringList(value.forbidden)
  const writes = normalizeStringList(value.writes)
  if (
    entryUrls === undefined &&
    pageFingerprint === undefined &&
    authSignals === undefined &&
    forbidden === undefined &&
    writes === undefined
  ) {
    return undefined
  }
  return {
    ...(entryUrls === undefined ? {} : { entry_urls: entryUrls }),
    ...(pageFingerprint === undefined ? {} : { page_fingerprint: pageFingerprint }),
    ...(authSignals === undefined ? {} : { auth_signals: authSignals }),
    ...(forbidden === undefined ? {} : { forbidden }),
    ...(writes === undefined ? {} : { writes }),
  }
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "")
}

/** FR-023：open_page 目标地址只允许绝对 http/https（剥离控制字符后判定）。 */
function isHttpUrl(value: string): boolean {
  return isHttpAbsoluteUrl(value)
}

/** 锚点 href 解析后是否为 http/https（相对路径按当前页 URL 解析；file/javascript/data 等拒绝）。 */
function resolvedAnchorIsHttp(href: string, baseUrl: string): boolean {
  const cleaned = stripUrlControlChars(href)
  if (cleaned === "") return true
  try {
    const base = isHttpAbsoluteUrl(baseUrl) ? baseUrl : undefined
    const resolved = base === undefined ? new URL(cleaned) : new URL(cleaned, base)
    return resolved.protocol === "http:" || resolved.protocol === "https:"
  } catch {
    return false
  }
}

function rawButtonByRef(raw: Record<string, unknown>, ref: string): Record<string, unknown> | undefined {
  const list = Array.isArray(raw.buttons) ? raw.buttons : []
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (!isRecord(item)) continue
    const itemRef = typeof item.ref === "string" && item.ref.trim() !== "" ? item.ref.trim() : `button_${index + 1}`
    if (itemRef === ref) return item
  }
  return undefined
}

/** 合并本地与服务端下发的站点技能：服务端非空字段优先，本地补齐缺失字段。 */
function mergeSiteSkill(
  local: SiteSkillInfo | undefined,
  server: SiteSkillInfo | undefined,
): SiteSkillInfo | undefined {
  if (local === undefined) return server
  if (server === undefined) return local
  const pick = (serverValue: readonly string[] | undefined, localValue: readonly string[] | undefined) =>
    serverValue !== undefined && serverValue.length > 0 ? serverValue : localValue
  const entryUrls = pick(server.entry_urls, local.entry_urls)
  const pageFingerprint = pick(server.page_fingerprint, local.page_fingerprint)
  const authSignals = pick(server.auth_signals, local.auth_signals)
  const forbidden = pick(server.forbidden, local.forbidden)
  const writes = pick(server.writes, local.writes)
  const id = server.id ?? local.id
  const name = server.name ?? local.name
  return {
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(entryUrls === undefined ? {} : { entry_urls: entryUrls }),
    ...(pageFingerprint === undefined ? {} : { page_fingerprint: pageFingerprint }),
    ...(authSignals === undefined ? {} : { auth_signals: authSignals }),
    ...(forbidden === undefined ? {} : { forbidden }),
    ...(writes === undefined ? {} : { writes }),
  }
}

function collapseText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase()
}

function fingerprintHaystacks(state: PageState): Record<string, string> {
  const raw = state.raw as RawPageSnapshot
  const snapshot = state.snapshot
  const fields = snapshot.forms.flatMap((form) => form.fields)
  const rawFields = Array.isArray(raw.forms)
    ? raw.forms.flatMap((form) => (Array.isArray(form.fields) ? form.fields : []))
    : []
  const fieldText = [
    ...fields.map((field) => `${field.label} ${field.ref}`),
    ...rawFields.map((field) => [field.label, field.name, field.id].filter(Boolean).join(" ")),
  ].join(" ")
  const buttonText = snapshot.buttons.map((button) => button.label).join(" ")
  const tableText = snapshot.tables
    .map((table) => [table.caption ?? "", ...table.headers, ...table.rows.flat()].join(" "))
    .join(" ")
  const noticeText = snapshot.notices.join(" ")
  const text = typeof raw.text === "string" ? raw.text : ""
  const url = typeof raw.url === "string" && raw.url.trim() !== "" ? raw.url : snapshot.url
  const title = typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title : snapshot.title
  return {
    url,
    title,
    text: `${text} ${noticeText}`,
    notice: noticeText,
    field: fieldText,
    button: buttonText,
    table: tableText,
    all: [url, title, text, noticeText, fieldText, buttonText, tableText].join("\n"),
  }
}

const QUOTED_TERM_PATTERN = /[「『《"'`]([^」』》"'`]+)[」』》"'`]/g

/**
 * 从一条 page_fingerprint 特征提取要匹配的词：
 * - 有引号（「」『』《》""''``）→ 取全部引号词；
 * - 无引号 → 去掉「页面…含/包含/出现/显示/为/是」这类描述性引导，再按空白/逗号/顿号/分号/竖线拆成简单词列表；
 * - 仍为空则退回整条。
 * 这样 `列表表头含编号、名称`、`页面标题含记录查询`、`记录查询` 都不需要额外加引号也能匹配。
 */
function fingerprintNeedles(entry: string): { scope: string; needles: string[] } {
  const prefixed = entry.match(/^(url|title|text|field|button|table|notice|all):(.*)$/i)
  const scope = prefixed === null ? "all" : prefixed[1]!.toLowerCase()
  const body = (prefixed === null ? entry : prefixed[2]!).trim()
  const needles: string[] = []
  QUOTED_TERM_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = QUOTED_TERM_PATTERN.exec(body)) !== null) {
    const term = match[1]!.trim()
    if (term !== "") needles.push(term)
  }
  if (needles.length > 0) return { scope, needles }

  const cue = body.match(/^(?:.*?)(?:包含|含|出现|显示|为|是)(.+)$/)
  const target = (cue === null ? body : cue[1] ?? body).trim()
  const parts = target
    .split(/[\s,，、;；|]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
  if (parts.length > 0) return { scope, needles: parts }
  return { scope, needles: body === "" ? [] : [body] }
}

const ASCII_WORD_NEEDLE = /^[a-z0-9]+$/i

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 单个检索词是否命中文本：纯 ASCII 短词按词边界匹配（`back` 不命中 `Backup`），
 * 中文/混合词按去空白小写子串匹配（容忍中文词间空白）。
 */
function haystackMatchesNeedle(rawHaystack: string, needle: string): boolean {
  const trimmed = needle.trim()
  if (ASCII_WORD_NEEDLE.test(trimmed)) {
    const body = escapeRegExp(trimmed)
    return new RegExp(`(?:^|[^a-z0-9])${body}(?:[^a-z0-9]|$)`, "i").test(rawHaystack)
  }
  const normalized = normalizeForMatch(needle)
  if (normalized === "") return true
  return normalizeForMatch(rawHaystack).includes(normalized)
}

/**
 * 保守的 page_fingerprint 判定（仅用于 `open_page` 入口页识别）：
 * 每条特征抽取到的词（引号词或简单词列表）必须全部出现在对应页面区域（默认全页可见要素）。
 * 命中条件不足时返回 false → 桥停下报 `page_mismatch`（fail-closed）。
 */
export function matchesPageFingerprint(entries: readonly string[], state: PageState): boolean {
  if (entries.length === 0) return true
  const stacks = fingerprintHaystacks(state)
  for (const entry of entries) {
    const { scope, needles } = fingerprintNeedles(entry)
    if (needles.length === 0) continue
    const haystack = stacks[scope] ?? stacks.all ?? ""
    for (const needle of needles) {
      if (normalizeForMatch(needle) === "") continue
      if (!haystackMatchesNeedle(haystack, needle)) return false
    }
  }
  return true
}

// ---------------------------------------------------------------------------
// 站点技能 forbidden 运行时硬拦（FR-017 / FR-018）
// ---------------------------------------------------------------------------

/**
 * forbidden 条目匹配形状（在 `skills/browser-automation/sites/pilot-system.md` 与 SKILL.md 文档化）：
 * - 可选作用域前缀 `url:` / `title:` / `text:` / `button:` / `field:` / `page:` / `all:`；
 * - 引号词（「」『』《》""''）逐个作为禁止词；
 * - 括号列表（任何认证控件（账号口令、验证码、UKey））取括号内按顿号/逗号拆分；
 * - 普通句按 `、，,/；` 与「与/和」拆词，去掉尾部「入口/按钮/控件/页面/区域/功能/操作」后缀。
 * 任一词命中即拒绝执行（`forbidden_action`），不触碰驱动（open_page 的 URL 预检在导航前）。
 */
const FORBIDDEN_SCOPE_PATTERN = /^(url|title|text|button|field|page|all):(.*)$/i

type ForbiddenScope = "url" | "title" | "text" | "button" | "field" | "page" | "all" | "target"

interface ForbiddenRule {
  readonly scope: ForbiddenScope
  readonly needles: string[]
}

function stripForbiddenQualifier(part: string): string {
  return part.trim().replace(/^(?:任何|所有|禁止|不要|不得|严禁)/u, "").trim()
}

function stripForbiddenSuffix(part: string): string {
  return part.replace(/(?:入口|按钮|控件|页面|区域|功能|操作|场景|选项)$/u, "").trim()
}

function needleLength(needle: string): number {
  return Array.from(needle).length
}

function pushForbiddenNeedle(out: string[], needle: string, allowShort: boolean): void {
  const trimmed = needle.trim()
  if (trimmed === "") return
  if (!allowShort && needleLength(trimmed) < 2) return
  if (!out.includes(trimmed)) out.push(trimmed)
}

/**
 * 短语安全展开：仅在两侧片段都 ≥2 字时才按「与/和」拆分连词（避免把「参与」拆成单字「参」）；
 * 硬分隔符（顿号/逗号/斜杠/分号/竖线/或）先拆；保留整段与去后缀短语。
 */
function expandForbiddenSegment(segment: string): string[] {
  const cleaned = stripForbiddenQualifier(segment)
  if (cleaned === "") return []
  const phrases: string[] = []
  const addWithSuffix = (phrase: string) => {
    const trimmed = phrase.trim()
    if (trimmed === "") return
    phrases.push(trimmed)
    const stripped = stripForbiddenSuffix(trimmed)
    if (stripped !== "" && stripped !== trimmed) phrases.push(stripped)
  }
  const conjunctionParts = cleaned.split(/[与和]/u).map((part) => part.trim())
  if (conjunctionParts.length > 1 && conjunctionParts.every((part) => needleLength(part) >= 2)) {
    for (const part of conjunctionParts) addWithSuffix(part)
  }
  addWithSuffix(cleaned)
  return phrases
}

/**
 * forbidden 条目匹配形状（在 `skills/browser-automation/sites/pilot-system.md` 与 SKILL.md 文档化）：
 * - 可选作用域前缀 `url:` / `title:` / `text:` / `button:` / `field:` / `page:` / `all:`；
 * - **无前缀默认只匹配本次操作目标**（按钮标签 / 字段标签 / target ref；不匹配整页正文），
 *   避免页面导航里出现禁止按钮文案时把所有允许操作都误杀；
 * - 页面级禁止必须显式写 `page:` / `title:` / `url:` / `text:` 前缀；
 * - 引号词（「」『』《》""''）逐个作为禁止词（允许单字）；非引号短语 <2 字丢弃；
 * - 括号列表取括号内按顿号/逗号/斜杠/分号/或拆分；普通句先按硬分隔符拆，再仅在两侧片段都 ≥2 字时
 *   按「与/和」拆（短语安全，不产生「参」这类单字词）；去掉尾部「入口/按钮/控件/页面/区域/功能/操作」后缀。
 * 任一词命中即拒绝执行（forbidden_action），不触碰驱动（open_page 的 URL 预检在导航前）。
 */
function forbiddenNeedles(entry: string): ForbiddenRule {
  const prefixed = entry.match(FORBIDDEN_SCOPE_PATTERN)
  const scope: ForbiddenScope = prefixed === null ? "target" : (prefixed[1]!.toLowerCase() as ForbiddenScope)
  const body = (prefixed === null ? entry : prefixed[2]!).trim()
  const quoted: string[] = []
  QUOTED_TERM_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = QUOTED_TERM_PATTERN.exec(body)) !== null) {
    const term = match[1]!.trim()
    if (term !== "" && !quoted.includes(term)) quoted.push(term)
  }
  if (quoted.length > 0) return { scope, needles: quoted }

  const paren = body.match(/[（(]([^）)]+)[）)]/)
  const target = paren !== null ? paren[1]! : body
  const needles: string[] = []
  const segments = target
    .split(/[、,，/;；|]|或/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "")
  for (const segment of segments) {
    for (const phrase of expandForbiddenSegment(segment)) pushForbiddenNeedle(needles, phrase, false)
  }
  return { scope, needles }
}

interface ForbiddenHaystacks {
  readonly url: string
  readonly title: string
  /** 页面可见文本 + 提示文本（仅显式 page:/text: 规则使用）。 */
  readonly text: string
  readonly page: string
  readonly button: string
  readonly field: string
  /** 本次操作目标上下文（默认无前缀规则唯一匹配区；也含目标 ref）。 */
  readonly target: string
  /** 仅显式 all: 规则使用（页面 + 目标）。 */
  readonly all: string
}

/** 页面级上下文（open_page 用；默认无前缀规则 target 为空，不会因整页正文误拒打开）。 */
function pageForbiddenHaystacks(state: PageState, urlOverride?: string): ForbiddenHaystacks {
  const raw = state.raw as RawPageSnapshot
  const url = urlOverride ?? (typeof raw.url === "string" && raw.url.trim() !== "" ? raw.url : state.snapshot.url)
  const title = typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title : state.snapshot.title
  const notices = state.snapshot.notices.join(" ")
  const text = `${typeof raw.text === "string" ? raw.text : ""} ${notices}`.trim()
  const page = [url, title, text].join("\n")
  return { url, title, text, page, button: "", field: "", target: "", all: page }
}

/** 目标级上下文（click/fill/write 用：页面字段供显式 page:/url:/title:/text:，target 供无前缀/button:/field:）。 */
function targetForbiddenHaystacks(
  state: PageState,
  extra: { readonly buttonLabel?: string; readonly fieldLabels?: readonly string[]; readonly target?: string } = {},
): ForbiddenHaystacks {
  const raw = state.raw as RawPageSnapshot
  const snapshot = state.snapshot
  const button = (extra.buttonLabel ?? "").trim()
  const field = (extra.fieldLabels ?? [])
    .map((label) => label.trim())
    .filter((label) => label !== "")
    .join(" ")
  const target = [button, field, (extra.target ?? "").trim()].filter((item) => item !== "").join(" ")
  const notices = snapshot.notices.join(" ")
  const text = `${typeof raw.text === "string" ? raw.text : ""} ${notices}`.trim()
  const url = typeof raw.url === "string" && raw.url.trim() !== "" ? raw.url : snapshot.url
  const title = typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title : snapshot.title
  const page = [url, title, text].join("\n")
  return {
    url,
    title,
    text,
    page,
    button,
    field,
    target,
    all: [page, target].filter((item) => item !== "").join("\n"),
  }
}

const FORBIDDEN_ACTION_MESSAGE = "该操作命中站点技能禁止事项，已拒绝执行；请停下并报告。"

/** 返回命中的 forbidden 条目（未命中 undefined）。无前缀默认只对 target 上下文生效。 */
function matchesForbiddenRules(
  entries: readonly string[] | undefined,
  haystacks: ForbiddenHaystacks,
): string | undefined {
  if (entries === undefined || entries.length === 0) return undefined
  for (const entry of entries) {
    const rule = forbiddenNeedles(entry)
    const stack = rule.scope === "target" ? haystacks.target : haystacks[rule.scope]
    if (stack === undefined || stack === "") continue
    for (const needle of rule.needles) {
      if (normalizeForMatch(needle) === "") continue
      if (haystackMatchesNeedle(stack, needle)) return entry
    }
  }
  return undefined
}

function forbiddenError(entry: string): BridgeToolError {
  return new BridgeToolError(
    "forbidden_action",
    `${FORBIDDEN_ACTION_MESSAGE}（命中：${boundText(entry, 64)}）`,
  )
}

// ---------------------------------------------------------------------------
// 快照字段 / 写后回读匹配
// ---------------------------------------------------------------------------

function allFields(snapshot: PageSnapshot): FieldSnapshot[] {
  return snapshot.forms.flatMap((form) => form.fields)
}

/**
 * 一条 changes 是否需要在写前真正 fill 字段（FR-009/FR-012）：
 * - `operation === "delete"` 或 `after === null`：只作确认卡/回读的描述性 diff，**不填/不清**字段；
 * - 仅当 `after` 是非空意图变更的字符串（与 `before` 不同，或新增时非空）才 fill。
 */
export function isFillChange(
  operation: BridgeWriteOperation,
  change: { readonly before: string | null; readonly after: string | null },
): boolean {
  if (operation === "delete") return false
  if (typeof change.after !== "string") return false
  if (change.before === null) return change.after !== ""
  return change.after !== change.before
}

function resolveChangeField(snapshot: PageSnapshot, name: string): FieldSnapshot | undefined {
  const fields = allFields(snapshot)
  const byRef = fields.filter((field) => field.ref === name)
  if (byRef.length === 1) return byRef[0]
  if (byRef.length > 1) return undefined
  const trimmed = name.trim()
  if (trimmed === "") return undefined
  const byLabel = fields.filter((field) => field.label.trim() === trimmed)
  return byLabel.length === 1 ? byLabel[0] : undefined
}

function findWriteTarget(snapshot: PageSnapshot, target: string): ButtonSnapshot | undefined {
  const button = snapshot.buttons.find((item) => item.ref === target)
  if (button === undefined) return undefined
  return button.kind === "navigate" ? undefined : button
}

const BENIGN_NOTICE_PATTERN =
  /(?:暂无|没有|无|未发现|未出现|零|0\s*(?:个|条)?)\s*(?:错误|异常|失败|问题|报错)/gi

const FAILURE_NOTICE_PATTERN =
  /(?:失败|出错|(?:发生|出现|系统|服务|网络|页面|数据|操作|保存|提交|删除|更新|修改|校验|验证|查询|加载|请求|输入|参数|服务器|数据库)错误|(?:发生|出现|系统|服务|网络|页面|数据|操作|保存|提交|删除|更新|修改|校验|验证|查询|加载|请求|输入|参数|服务器|数据库)异常|错误[:：]|异常[:：]|拒绝|无权|不允许|无法(?:提交|保存|删除|更新|修改|操作|继续|连接|加载|查询|获取)|不可(?:提交|保存|删除|更新|修改|操作|继续)|(?:记录|数据|用户|字段|目标|文件|页面|结果)不存在|已存在|重复|校验未通过|\berror\b|\bfailed?\b|\bfailure\b|\bdenied\b|\binvalid\b|\brejected\b)/i

const SUCCESS_NOTICE_PATTERN =
  /(?:成功|已保存|已提交|已删除|已更新|已完成|已创建|已新增|已添加|\bsaved\b|\bsuccess(?:ful|fully)?\b|\bsucceeded\b|\bcreated\b|\bupdated\b|\bdeleted\b|\bcompleted\b)/i

const TEXT_TOKEN_SPLIT_PATTERN = /[\s,，。；;:：!！?？、|()[\]{}（）【】「」『』"'`]+/

function isFailureNotice(text: string): boolean {
  return FAILURE_NOTICE_PATTERN.test(text.replace(BENIGN_NOTICE_PATTERN, ""))
}

function isSuccessNotice(text: string): boolean {
  return SUCCESS_NOTICE_PATTERN.test(text) && !isFailureNotice(text)
}

function textHasToken(text: string, normalizedNeedle: string): boolean {
  if (normalizedNeedle === "") return false
  for (const token of text.split(TEXT_TOKEN_SPLIT_PATTERN)) {
    if (collapseText(token) === normalizedNeedle) return true
  }
  return false
}

/**
 * 从页面可见文本中按「整词」剔除 title/URL/表单名与字段标签/ref/表头/表题/按钮/提示语等元数据，
 * 只留「值文本」供写后回读匹配；不做子串删除（避免值 `新备注` 被标签 `备注` 误删）。
 */
function stripNonValueText(rawText: string, snapshot: PageSnapshot): string {
  const nonValue = new Set<string>()
  const remember = (token: string) => {
    const normalized = collapseText(token)
    if (normalized !== "") nonValue.add(normalized)
  }
  remember(snapshot.title)
  remember(snapshot.url)
  for (const form of snapshot.forms) {
    remember(form.ref)
    if (form.name !== undefined) remember(form.name)
    for (const field of form.fields) {
      remember(field.label)
      remember(field.ref)
    }
  }
  for (const table of snapshot.tables) {
    remember(table.ref)
    if (table.caption !== undefined) remember(table.caption)
    for (const header of table.headers) remember(header)
  }
  for (const button of snapshot.buttons) {
    remember(button.label)
    remember(button.ref)
  }
  for (const notice of snapshot.notices) remember(notice)
  return rawText
    .split(TEXT_TOKEN_SPLIT_PATTERN)
    .filter((token) => {
      const normalized = collapseText(token)
      return normalized !== "" && !nonValue.has(normalized)
    })
    .join(" ")
}

/**
 * 窄面值匹配：只认「值承载区」——字段值（精确）、表格单元格（精确）、剔除标签/表头/按钮/提示后的
 * 可见值文本（按词）、成功提示（按词）；不再把 label/ref/header/button/普通 notice 当预期值证据。
 */
function pageContainsValue(state: PageState, value: string): boolean {
  const needle = collapseText(value)
  if (needle === "") return false
  const snapshot = state.snapshot
  for (const form of snapshot.forms) {
    for (const field of form.fields) {
      if (field.value.trim() !== "" && collapseText(field.value) === needle) return true
    }
  }
  for (const table of snapshot.tables) {
    for (const row of table.rows) {
      for (const cell of row) {
        if (cell.trim() !== "" && collapseText(cell) === needle) return true
      }
    }
  }
  const rawText = state.raw.text
  if (typeof rawText === "string" && rawText.trim() !== "") {
    if (textHasToken(stripNonValueText(rawText, snapshot), needle)) return true
  }
  for (const notice of snapshot.notices) {
    if (isSuccessNotice(notice) && textHasToken(notice, needle)) return true
  }
  return false
}

/**
 * 写回读（FR-012/FR-013）：期望值是否在「非可编辑承载区」可见——只读字段、表格单元格、
 * 剔除标签/表头/提示后的可见值文本、成功提示。用于识别点击后真正落到结果区/新页面的值，
 * 避免把 fill 刚写进可编辑输入框的值当成写操作成果。
 */
function pageContainsValueOutsideEditable(state: PageState, value: string): boolean {
  const needle = collapseText(value)
  if (needle === "") return false
  const snapshot = state.snapshot
  for (const form of snapshot.forms) {
    for (const field of form.fields) {
      if (field.readonly && field.value.trim() !== "" && collapseText(field.value) === needle) return true
    }
  }
  for (const table of snapshot.tables) {
    for (const row of table.rows) {
      for (const cell of row) {
        if (cell.trim() !== "" && collapseText(cell) === needle) return true
      }
    }
  }
  const rawText = state.raw.text
  if (typeof rawText === "string" && rawText.trim() !== "") {
    if (textHasToken(stripNonValueText(rawText, snapshot), needle)) return true
  }
  for (const notice of snapshot.notices) {
    if (isSuccessNotice(notice) && textHasToken(notice, needle)) return true
  }
  return false
}

/**
 * 点击后是否有相对 **fill 之后基线** 的可观察结果：
 * 成功提示/失败提示/页面 URL/标题/表单/列表/按钮变化，或预期值新出现在只读/结果/文本区
 *（写前已存在的值不算新出现）。点击静默无效果时 fill 已改的值不会让这里为真。
 */
function postClickObservable(
  pre: PageState,
  afterFill: PageState,
  post: PageState,
  expectedChanges: readonly ExpectedChange[],
): boolean {
  if (pageChanged(afterFill.snapshot, post.snapshot)) return true
  for (const change of expectedChanges) {
    const afterNorm = collapseText(change.after)
    if (afterNorm === "") continue
    if (
      pageContainsValueOutsideEditable(post, change.after) &&
      !pageContainsValueOutsideEditable(afterFill, change.after) &&
      !pageContainsValue(pre, change.after)
    ) {
      return true
    }
  }
  return false
}

function pageChanged(before: PageSnapshot, after: PageSnapshot): boolean {
  return (
    before.url !== after.url ||
    before.title !== after.title ||
    JSON.stringify(before.forms) !== JSON.stringify(after.forms) ||
    JSON.stringify(before.tables) !== JSON.stringify(after.tables) ||
    JSON.stringify(before.buttons) !== JSON.stringify(after.buttons) ||
    JSON.stringify(before.notices) !== JSON.stringify(after.notices)
  )
}

function buildEvidence(
  pre: PageSnapshot,
  post: PageSnapshot,
  expectedValues: readonly string[],
  successNotices: readonly string[],
): string {
  if (successNotices.length > 0) return boundText(`成功提示「${successNotices[0]}」`, EVIDENCE_MAX_BYTES)
  if (expectedValues.length > 0) {
    return boundText(`回读页面可见「${expectedValues.join("」「")}」`, EVIDENCE_MAX_BYTES)
  }
  const parts: string[] = []
  const tableCount = Math.max(pre.tables.length, post.tables.length)
  for (let index = 0; index < tableCount; index += 1) {
    const before = pre.tables[index]
    const after = post.tables[index]
    if (before === undefined && after !== undefined) {
      parts.push(`页面出现列表「${after.caption ?? after.ref}」`)
      continue
    }
    if (before !== undefined && after === undefined) {
      parts.push(`列表「${before.caption ?? before.ref}」已移除`)
      continue
    }
    if (before === undefined || after === undefined) continue
    const label = after.caption ?? after.ref
    if (before.rowCount !== after.rowCount) {
      parts.push(`列表「${label}」行数由 ${before.rowCount} 变为 ${after.rowCount}`)
    } else if (
      JSON.stringify(before.rows) !== JSON.stringify(after.rows) ||
      JSON.stringify(before.headers) !== JSON.stringify(after.headers)
    ) {
      parts.push(`列表「${label}」内容已更新`)
    }
  }
  if (pre.url !== post.url || pre.title !== post.title) {
    const label = post.title.trim() !== "" ? `标题「${post.title.trim()}」` : "页面地址"
    parts.push(`页面已更新（${label}）`)
  }
  if (parts.length === 0) {
    if (JSON.stringify(pre.notices) !== JSON.stringify(post.notices)) parts.push("页面提示已更新")
    else if (JSON.stringify(pre.forms) !== JSON.stringify(post.forms)) parts.push("表单内容已更新")
    else if (JSON.stringify(pre.buttons) !== JSON.stringify(post.buttons)) parts.push("页面按钮已更新")
    else parts.push("回读页面已更新")
  }
  return boundText(parts.join("；"), EVIDENCE_MAX_BYTES)
}

type ReadbackOutcome =
  | { readonly kind: "success"; readonly evidence: string }
  | { readonly kind: "write_failed"; readonly message: string }
  | { readonly kind: "result_mismatch"; readonly message: string }
  | { readonly kind: "pending" }

interface ExpectedChange {
  readonly field: string
  readonly after: string
}

/**
 * 每条非空 `changes[].after` 是否相对写前真正达成（避免「值写前已存在」导致的假成功）：
 * ① 目标字段写后值等于 after 且写前不等于 after（字段真实改值）；或
 * ② after 值写后在窄面值承载区可见、且写前不可见（新增出现）。
 */
function expectedChangeSatisfied(pre: PageState, post: PageState, change: ExpectedChange): boolean {
  const afterNorm = collapseText(change.after)
  if (afterNorm === "") return true
  const preField = resolveChangeField(pre.snapshot, change.field)
  const postField = resolveChangeField(post.snapshot, change.field)
  if (
    preField !== undefined &&
    postField !== undefined &&
    collapseText(postField.value) === afterNorm &&
    collapseText(preField.value) !== afterNorm
  ) {
    return true
  }
  return pageContainsValue(post, change.after) && !pageContainsValue(pre, change.after)
}

/**
 * 写后回读判定（以 fill 后快照 `afterFill` 为点击基线，`pre` 仅用于排除写前已存在的值）：
 * - 有非空 `changes[].after` 时，每条 expected change 必须相对写前达成，且点击后相对 `afterFill`
 *   出现可观察结果（成功提示/页面标题 URL/列表/表单变化，或值落到只读/结果区/新页面），
 *   填值已改 DOM 而点击无效果不算成功；
 * - 出现失败提示且预期未达成 → `write_failed`；预期达成但同页出现失败提示（冲突）→ `result_mismatch`；
 * - 无 after 值时，相对 `afterFill` 的成功提示或页面结构变化视为成功；失败提示 → `write_failed`；
 * - 什么都没出现 → `pending`（等待页面 settle 再读，超时判 `result_mismatch`）。
 */
function evaluateWriteReadback(
  pre: PageState,
  afterFill: PageState,
  post: PageState,
  expectedChanges: readonly ExpectedChange[],
): ReadbackOutcome {
  const snapshot = post.snapshot
  const failureNotices = snapshot.notices.filter(isFailureNotice)
  const successNotices = snapshot.notices
    .filter(isSuccessNotice)
    .filter((notice) => !afterFill.snapshot.notices.includes(notice))
  const expectedValues = expectedChanges.map((change) => change.after)
  const expectedVisible =
    expectedChanges.length > 0 && expectedChanges.every((change) => expectedChangeSatisfied(pre, post, change))
  const observable = postClickObservable(pre, afterFill, post, expectedChanges)
  const conflict = failureNotices.length > 0 && (expectedVisible || successNotices.length > 0)
  if (conflict) return { kind: "result_mismatch", message: RESULT_MISMATCH_MESSAGE }
  if (expectedChanges.length > 0) {
    if (expectedVisible && observable) {
      return {
        kind: "success",
        evidence: buildEvidence(afterFill.snapshot, snapshot, expectedValues, successNotices),
      }
    }
    if (failureNotices.length > 0) {
      return { kind: "write_failed", message: boundText(`写操作执行失败：${failureNotices[0]}`, EVIDENCE_MAX_BYTES) }
    }
    return { kind: "pending" }
  }
  if (failureNotices.length > 0) {
    return { kind: "write_failed", message: boundText(`写操作执行失败：${failureNotices[0]}`, EVIDENCE_MAX_BYTES) }
  }
  if (observable) {
    return {
      kind: "success",
      evidence:
        successNotices.length > 0
          ? boundText(`成功提示「${successNotices[0]}」`, EVIDENCE_MAX_BYTES)
          : buildEvidence(afterFill.snapshot, snapshot, [], []),
    }
  }
  return { kind: "pending" }
}

// ---------------------------------------------------------------------------
// 可选写快照形状校验（T011：绝不向服务端回传畸形可选 snapshot）
// ---------------------------------------------------------------------------

const FIELD_TYPES = new Set([
  "text",
  "textarea",
  "select",
  "checkbox",
  "radio",
  "date",
  "file",
  "password",
  "unknown",
])
const BUTTON_KINDS = new Set(["navigate", "write", "unknown"])

function isValidFieldSnapshot(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    typeof value.ref === "string" &&
    typeof value.label === "string" &&
    typeof value.type === "string" &&
    FIELD_TYPES.has(value.type) &&
    typeof value.value === "string" &&
    typeof value.readonly === "boolean" &&
    typeof value.required === "boolean"
  )
}

function isValidFormSnapshot(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.ref !== "string") return false
  if (value.name !== undefined && typeof value.name !== "string") return false
  return Array.isArray(value.fields) && value.fields.every(isValidFieldSnapshot)
}

function isValidTableSnapshot(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.ref !== "string") return false
  if (value.caption !== undefined && typeof value.caption !== "string") return false
  if (!Array.isArray(value.headers) || !value.headers.every((item) => typeof item === "string")) return false
  if (
    !Array.isArray(value.rows) ||
    !value.rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === "string"))
  ) {
    return false
  }
  return (
    typeof value.rowCount === "number" &&
    Number.isFinite(value.rowCount) &&
    value.rowCount >= 0 &&
    typeof value.truncated === "boolean"
  )
}

function isValidButtonSnapshot(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    typeof value.ref === "string" &&
    typeof value.label === "string" &&
    typeof value.kind === "string" &&
    BUTTON_KINDS.has(value.kind)
  )
}

/** 严格校验 `PageSnapshot` 白名单形状（用于写后可选 snapshot 返回前把关）。 */
export function isValidPageSnapshot(value: unknown): value is PageSnapshot {
  if (!isRecord(value)) return false
  if (typeof value.snapshotId !== "string" || value.snapshotId.trim() === "") return false
  if (typeof value.url !== "string" || typeof value.title !== "string") return false
  if (!Array.isArray(value.forms) || !value.forms.every(isValidFormSnapshot)) return false
  if (!Array.isArray(value.tables) || !value.tables.every(isValidTableSnapshot)) return false
  if (!Array.isArray(value.buttons) || !value.buttons.every(isValidButtonSnapshot)) return false
  if (!Array.isArray(value.notices) || !value.notices.every((item) => typeof item === "string")) return false
  if (typeof value.truncated !== "boolean") return false
  if (value.focusHint !== null && typeof value.focusHint !== "string") return false
  return typeof value.bytes === "number" && Number.isFinite(value.bytes) && value.bytes >= 0
}

/**
 * 构造写成功结果：`verification` 永远保留；可选 `snapshot` 仅在形状合法时附上
 *（畸形候选快照被丢弃，不把已完成的写操作改判为失败）。
 */
export function buildWriteVerificationResult(
  verification: WriteVerification,
  snapshotCandidate: unknown,
  summary?: WriteSummary,
): WriteSuccessData {
  const base = summary === undefined ? { ok: true as const, verification } : { ok: true as const, summary, verification }
  if (isValidPageSnapshot(snapshotCandidate)) {
    return { ...base, snapshot: snapshotCandidate }
  }
  return base
}

// ---------------------------------------------------------------------------
// 工具执行器
// ---------------------------------------------------------------------------

export class BridgeTools {
  private readonly driver: BrowserDriver
  private readonly env: Record<string, string | undefined>
  private readonly siteSkillProvider: SiteSkillProvider | undefined
  private readonly userActivity: UserActivityProvider | undefined
  private readonly writeSettleTimeoutMs: number
  private readonly writePollIntervalMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly screenshotMaxBytes: number
  private readonly generateSnapshotId: (() => string) | undefined

  private driverReady: Promise<void> | undefined
  private currentSystem: string | undefined
  /** 通用网页只读模式（open_page 未传 system 时置位；禁止 fill_field，写工具本就需要 system）。 */
  private genericPage = false
  /** 中继随调用下发的站点技能缓存（按 system；供后续 read/click 等无 system 参数的工具复用）。 */
  private readonly serverSkills = new Map<string, SiteSkillInfo>()

  constructor(options: BridgeToolsOptions) {
    this.driver = options.driver
    this.env = options.env ?? process.env
    this.siteSkillProvider = options.siteSkillProvider
    this.userActivity = options.userActivity
    this.writeSettleTimeoutMs = nonNegativeMs(options.writeSettleTimeoutMs, DEFAULT_WRITE_SETTLE_TIMEOUT_MS)
    this.writePollIntervalMs = Math.max(
      1,
      nonNegativeMs(options.writePollIntervalMs, DEFAULT_WRITE_POLL_INTERVAL_MS),
    )
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? Date.now
    this.screenshotMaxBytes = Math.max(
      1,
      nonNegativeMs(options.screenshotMaxBytes, screenshotMaxBytesFromEnv(this.env)),
    )
    this.generateSnapshotId = options.generateSnapshotId
  }

  /** 供 RelayClient 直接注册的 handler 表（仅桥执行的 10 个工具）。 */
  handlers(): ToolHandlerRegistry {
    const registry: ToolHandlerRegistry = {}
    for (const tool of BRIDGE_TOOL_NAMES) {
      registry[tool] = (call) => this.execute(tool, call.args)
    }
    return registry
  }

  async execute(tool: string, args: unknown): Promise<unknown> {
    if (WRITE_TOOL_SET.has(tool)) return await this.executeWrite(args)
    switch (tool) {
      case "open_page":
        return await this.openPage(args)
      case "read_page":
        return await this.readPage(args)
      case "read_table":
        return await this.readTable(args)
      case "fill_field":
        return await this.fillField(args)
      case "click_navigation":
        return await this.clickNavigation(args)
      case "screenshot":
        return await this.screenshot(args)
      default:
        throw badInput(`未知工具：${tool}`)
    }
  }

  // ---- 基础设施 ----------------------------------------------------------

  private async ensureConnected(): Promise<void> {
    if (this.driverReady !== undefined) {
      await this.driverReady
      if (this.driver.isConnected === undefined || this.driver.isConnected()) return
      this.driverReady = undefined
    }
    let connectPromise: Promise<void>
    try {
      connectPromise = Promise.resolve(this.driver.connect())
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    let pending: Promise<void>
    pending = connectPromise.then(
      () => {},
      (error: unknown) => {
        if (this.driverReady === pending) this.driverReady = undefined
        throw mapDriverFailure(error, "browser_unavailable")
      },
    )
    this.driverReady = pending
    await pending
  }

  private async loadSiteSkill(
    system: string | undefined,
    serverSkillRaw?: unknown,
  ): Promise<SiteSkillInfo | undefined> {
    if (system === undefined) return undefined
    const providedServer = normalizeSiteSkill(serverSkillRaw)
    if (providedServer !== undefined) this.serverSkills.set(system, providedServer)
    const serverSkill = providedServer ?? this.serverSkills.get(system)
    let localSkill: SiteSkillInfo | undefined
    if (this.siteSkillProvider !== undefined) {
      try {
        localSkill = normalizeSiteSkill(await this.siteSkillProvider(system))
      } catch {
        localSkill = undefined
      }
    }
    return mergeSiteSkill(localSkill, serverSkill)
  }

  /** 读/填/导航直连时解析站点技能：优先显式 system 参数，其次当前系统；带 `_site_skill` 时合并缓存。 */
  private async resolveSkill(rawArgs: unknown, explicitSystem?: string): Promise<SiteSkillInfo | undefined> {
    const raw = isRecord(rawArgs) ? rawArgs : {}
    const systemFromArg = typeof raw.system === "string" ? raw.system.trim() : undefined
    const system = explicitSystem ?? systemFromArg ?? this.currentSystem
    if (system === undefined) return undefined
    if (explicitSystem !== undefined || systemFromArg !== undefined) this.currentSystem = system
    return await this.loadSiteSkill(system, raw[SITE_SKILL_ARG])
  }

  /**
   * 用户活动来源（FR-016）：显式注入 provider（测试/上层）与页面级可信输入监听时间戳合并，
   * 取较近者；页面时间戳由 `PAGE_SNAPSHOT_SCRIPT` 捕获 trusted pointerdown/mousedown/keydown，
   * 程序化 fill/click 不产生这些可信事件，不会误报接管。
   */
  private async readUserActivity(rawPage?: Record<string, unknown>): Promise<UserActivity | undefined> {
    let activity: UserActivity | undefined
    if (this.userActivity !== undefined) {
      try {
        activity = await this.userActivity()
      } catch {
        activity = undefined
      }
    }
    const rawAt =
      rawPage !== undefined &&
      typeof rawPage.lastUserInputAt === "number" &&
      Number.isFinite(rawPage.lastUserInputAt) &&
      rawPage.lastUserInputAt > 0
        ? rawPage.lastUserInputAt
        : undefined
    if (rawAt === undefined) return activity
    if (activity === undefined) return { lastUserInputAt: rawAt }
    if (activity.recentUserInput === true || activity.manualTakeover === true) return activity
    const providerAt =
      typeof activity.lastUserInputAt === "number" && Number.isFinite(activity.lastUserInputAt)
        ? activity.lastUserInputAt
        : undefined
    return { ...activity, lastUserInputAt: providerAt === undefined ? rawAt : Math.max(providerAt, rawAt) }
  }

  private async readRawPage(): Promise<Record<string, unknown>> {
    await this.ensureConnected()
    let raw: unknown
    try {
      raw = await this.driver.evaluate(PAGE_SNAPSHOT_SCRIPT)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    if (!isRecord(raw)) {
      throw new BridgeToolError("browser_unavailable", "本机助手返回的页面快照格式无效")
    }
    return raw
  }

  private async readPageState(focus?: string): Promise<PageState> {
    const raw = await this.readRawPage()
    let snapshot: PageSnapshot
    try {
      snapshot = buildPageSnapshot(raw, {
        env: this.env,
        ...(focus === undefined || focus.trim() === "" ? {} : { focus }),
        ...(this.generateSnapshotId === undefined ? {} : { generateSnapshotId: this.generateSnapshotId }),
      })
    } catch (error) {
      throw new BridgeToolError(
        "browser_unavailable",
        error instanceof Error && error.message.trim() !== "" ? error.message : "本机助手返回的页面快照格式无效",
      )
    }
    return { raw, snapshot }
  }

  /**
   * FR-015：把有界快照摘要 + 可选截图（仅在截图上限内；超限/不可用省略并标记）附到失败错误上。
   * 仅用于 `page_mismatch` / `element_not_found`（`auth_required` 只附快照，不截认证页）。
   */
  private async failureWithAttachments(
    code: "page_mismatch" | "element_not_found" | "auth_required",
    message: string,
    state: PageState,
    options: { readonly screenshot?: boolean } = {},
  ): Promise<BridgeToolError> {
    const attachments: {
      snapshot?: unknown
      screenshot?: { readonly mimeType: string; readonly data: string }
      screenshotOmitted?: boolean
    } = { snapshot: state.snapshot }
    if (options.screenshot !== false) {
      try {
        const shot = await this.driver.screenshot()
        const mimeType = typeof shot?.mimeType === "string" ? shot.mimeType.trim().toLowerCase() : ""
        const data = typeof shot?.data === "string" ? shot.data : ""
        if (
          /^image\/[a-z0-9.+-]{1,64}$/.test(mimeType) &&
          data.trim() !== "" &&
          Buffer.byteLength(data, "utf8") <= this.screenshotMaxBytes
        ) {
          attachments.screenshot = { mimeType, data }
        } else {
          attachments.screenshotOmitted = true
        }
      } catch {
        attachments.screenshotOmitted = true
      }
    }
    return new BridgeToolError(code, message, attachments)
  }

  private async guardPage(state: PageState, skill: SiteSkillInfo | undefined): Promise<void> {
    const raw = state.raw as RawPageSnapshot
    const activity = await this.readUserActivity(state.raw)
    const rawForms: readonly RawFormSnapshot[] | undefined = Array.isArray(raw.forms) ? raw.forms : undefined
    const rawButtons = Array.isArray(raw.buttons) ? raw.buttons : undefined
    const rawNotices = Array.isArray(raw.notices)
      ? raw.notices.filter((item): item is string => typeof item === "string")
      : undefined
    const auth: AuthDetectionResult = detectAuth({
      url: typeof raw.url === "string" ? raw.url : state.snapshot.url,
      title: typeof raw.title === "string" ? raw.title : state.snapshot.title,
      text: typeof raw.text === "string" ? raw.text : undefined,
      ...(rawNotices === undefined ? {} : { notices: rawNotices }),
      ...(rawForms === undefined ? {} : { forms: rawForms }),
      ...(rawButtons === undefined ? {} : { buttons: rawButtons }),
      snapshot: state.snapshot,
      ...(skill?.auth_signals === undefined ? {} : { authSignals: skill.auth_signals }),
      ...(activity === undefined ? {} : { userActivity: activity }),
      now: this.now(),
    })
    if (auth.status === "auth_required") {
      throw await this.failureWithAttachments("auth_required", AUTH_REQUIRED_MESSAGE, state, { screenshot: false })
    }
    if (auth.status === "user_takeover") throw new BridgeToolError("user_takeover", USER_TAKEOVER_MESSAGE)
  }

  // ---- 读 / 填 / 导航 / 截图 --------------------------------------------

  private async openPage(rawArgs: unknown): Promise<{ url: string; title: string; snapshot: PageSnapshot }> {
    const args = parseOpenPageArgs(rawArgs)
    const system = args.system
    const rawObject = readArgsObject(rawArgs)
    const skill = system === undefined ? undefined : await this.loadSiteSkill(system, rawObject[SITE_SKILL_ARG])
    this.currentSystem = system
    this.genericPage = system === undefined

    let targetUrl = args.url
    if (targetUrl === undefined) {
      targetUrl = skill?.entry_urls?.find((entry) => entry.trim() !== "")?.trim()
      if (targetUrl === undefined) throw badInput("缺少页面地址，且未找到该系统的入口地址")
    }
    if (!isHttpUrl(targetUrl)) throw badInput("页面地址只允许 http/https 链接")
    targetUrl = targetUrl.trim()
    // FR-018：禁止页面在导航前按目标 URL 预检（命中即拒绝，不触碰驱动/不导航）。
    const preForbidden = matchesForbiddenRules(skill?.forbidden, {
      url: targetUrl,
      title: "",
      text: "",
      page: targetUrl,
      button: "",
      field: "",
      target: "",
      all: targetUrl,
    })
    if (preForbidden !== undefined) throw forbiddenError(preForbidden)

    await this.ensureConnected()
    let page: PageInfo
    try {
      page = await this.driver.navigate(targetUrl)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    const state = await this.readPageState()
    await this.guardPage(state, skill)
    const pageForbidden = matchesForbiddenRules(skill?.forbidden, pageForbiddenHaystacks(state))
    if (pageForbidden !== undefined) throw forbiddenError(pageForbidden)
    // 入口页识别：只在 open_page 校验 page_fingerprint；后续子页/回读页只做认证/接管与元素/结果校验。
    if (skill?.page_fingerprint !== undefined && !matchesPageFingerprint(skill.page_fingerprint, state)) {
      throw await this.failureWithAttachments("page_mismatch", PAGE_MISMATCH_MESSAGE, state)
    }
    return {
      url: state.snapshot.url || page.url || targetUrl,
      title: state.snapshot.title || page.title || "",
      snapshot: state.snapshot,
    }
  }

  private async readPage(rawArgs: unknown): Promise<PageSnapshot> {
    const args = parseReadPageArgs(rawArgs)
    const skill = await this.resolveSkill(rawArgs, args.system)
    const state = await this.readPageState(args.focus)
    await this.guardPage(state, skill)
    return state.snapshot
  }

  private async readTable(rawArgs: unknown): Promise<{
    headers: string[]
    rows: string[][]
    rowCount: number
    truncated: boolean
  }> {
    const args = parseReadTableArgs(rawArgs)
    const skill = await this.resolveSkill(rawArgs, args.system)
    const state = await this.readPageState()
    await this.guardPage(state, skill)
    // 从**未裁剪的原始页面快照**取表：read_page 快照可能按上限只保留前几行甚至弹出整表，
    // read_table 必须拿到完整 rows/rowCount 才能分页（US2 / FR-006/007/008）。
    const table = rawTablesFromPage(state.raw).find((item) => item.ref === args.ref)
    if (table === undefined) {
      throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, state)
    }
    const offset = args.offset ?? 0
    const limit = args.limit
    const end = limit === undefined ? table.rows.length : Math.min(table.rows.length, offset + limit)
    const rows = table.rows.slice(offset, end).map((row) => [...row])
    const truncated =
      table.truncated || offset > 0 || end < table.rows.length || table.rowCount > rows.length
    return {
      headers: [...table.headers],
      rows,
      rowCount: table.rowCount,
      truncated,
    }
  }

  private async fillField(rawArgs: unknown): Promise<{ ok: true; ref: string }> {
    const args = parseFillFieldArgs(rawArgs)
    const ref = args.ref
    const value = args.value
    if (args.system === undefined && this.genericPage) {
      throw badInput("通用网页为只读模式，不支持填写字段；如需填写请使用配置了站点技能的内网业务系统")
    }
    const skill = await this.resolveSkill(rawArgs, args.system)
    const state = await this.readPageState()
    await this.guardPage(state, skill)
    const pageForbidden = matchesForbiddenRules(skill?.forbidden, pageForbiddenHaystacks(state))
    if (pageForbidden !== undefined) throw forbiddenError(pageForbidden)
    const field = allFields(state.snapshot).find((item) => item.ref === ref)
    if (field === undefined) {
      throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, state)
    }
    const targetForbidden = matchesForbiddenRules(
      skill?.forbidden,
      targetForbiddenHaystacks(state, { fieldLabels: [field.label, field.ref], target: ref }),
    )
    if (targetForbidden !== undefined) throw forbiddenError(targetForbidden)
    if (field.readonly) throw badInput("目标字段为只读，不能填写")
    try {
      await this.driver.fill(ref, value)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    return { ok: true, ref }
  }

  private async clickNavigation(rawArgs: unknown): Promise<{ ok: true; snapshot?: PageSnapshot }> {
    const args = parseClickNavigationArgs(rawArgs)
    const ref = args.ref
    const skill = await this.resolveSkill(rawArgs, args.system)
    const pre = await this.readPageState()
    await this.guardPage(pre, skill)
    const pageForbidden = matchesForbiddenRules(skill?.forbidden, pageForbiddenHaystacks(pre))
    if (pageForbidden !== undefined) throw forbiddenError(pageForbidden)
    const button = pre.snapshot.buttons.find((item) => item.ref === ref)
    if (button === undefined || !isNavigationClickable(button)) {
      throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, pre)
    }
    const targetForbidden = matchesForbiddenRules(
      skill?.forbidden,
      targetForbiddenHaystacks(pre, { buttonLabel: button.label, target: ref }),
    )
    if (targetForbidden !== undefined) throw forbiddenError(targetForbidden)
    try {
      await this.driver.click(ref)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    let post: PageState
    try {
      post = await this.readPageState()
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    await this.guardPage(post, skill)
    return { ok: true, snapshot: post.snapshot }
  }

  private async screenshot(rawArgs: unknown): Promise<ScreenshotResult> {
    parseScreenshotArgs(rawArgs)
    const state = await this.readPageState()
    const skill = await this.loadSiteSkill(this.currentSystem)
    await this.guardPage(state, skill)
    let shot: ScreenshotResult
    try {
      shot = await this.driver.screenshot()
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    const mimeType = typeof shot?.mimeType === "string" ? shot.mimeType.trim().toLowerCase() : ""
    const data = typeof shot?.data === "string" ? shot.data : ""
    if (!/^image\/[a-z0-9.+-]{1,64}$/.test(mimeType) || data.trim() === "") {
      throw new BridgeToolError("browser_unavailable", "本机助手未返回有效的截图数据")
    }
    if (Buffer.byteLength(data, "utf8") > this.screenshotMaxBytes) {
      throw new BridgeToolError("snapshot_limited", SNAPSHOT_LIMITED_MESSAGE)
    }
    return { mimeType, data }
  }

  // ---- 写工具：填 changes → 点击 target 一次 → 等待并回读验证 ------------

  private async executeWrite(rawArgs: unknown): Promise<WriteSuccessData> {
    const rawObject = isRecord(rawArgs) ? rawArgs : undefined
    const payload = parseWritePayload(rawArgs)
    this.currentSystem = payload.system
    this.genericPage = false
    const skill = await this.loadSiteSkill(payload.system, rawObject?.[SITE_SKILL_ARG])
    await this.ensureConnected()
    const pre = await this.readPageState()
    await this.guardPage(pre, skill)
    const pageForbidden = matchesForbiddenRules(skill?.forbidden, pageForbiddenHaystacks(pre))
    if (pageForbidden !== undefined) throw forbiddenError(pageForbidden)

    const targetButton = findWriteTarget(pre.snapshot, payload.target)
    if (targetButton === undefined) {
      throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, pre)
    }
    // FR-023：写目标若是锚点，其解析后的 href 必须是 http(s)；file/javascript/data 等一律拒绝。
    const rawTarget = rawButtonByRef(pre.raw, payload.target)
    if (rawTarget !== undefined) {
      const tag = typeof rawTarget.tag === "string" ? rawTarget.tag.trim().toLowerCase() : ""
      const href = typeof rawTarget.href === "string" ? rawTarget.href : ""
      if (tag === "a" && href.trim() !== "" && !resolvedAnchorIsHttp(href, pre.snapshot.url)) {
        throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, pre)
      }
    }
    const targetForbidden = matchesForbiddenRules(
      skill?.forbidden,
      targetForbiddenHaystacks(pre, {
        buttonLabel: targetButton.label,
        fieldLabels: payload.changes.map((change) => change.field),
        target: payload.target,
      }),
    )
    if (targetForbidden !== undefined) throw forbiddenError(targetForbidden)
    const fillPlan: { ref: string; value: string }[] = []
    for (const change of payload.changes) {
      // delete / after:null / 无变化：仅描述性 diff（不填不清字段），也不要求字段可编辑。
      if (!isFillChange(payload.operation, change)) continue
      const field = resolveChangeField(pre.snapshot, change.field)
      if (field === undefined) {
        throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, pre)
      }
      if (field.readonly) throw badInput("目标字段为只读，不能修改")
      fillPlan.push({ ref: field.ref, value: change.after as string })
    }

    for (const step of fillPlan) {
      try {
        await this.driver.fill(step.ref, step.value)
      } catch (error) {
        if (error instanceof BrowserDriverError && error.code === "element_not_found") {
          throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
        }
        throw new BridgeToolError("write_failed", WRITE_FAILED_MESSAGE)
      }
    }

    // FR-012/FR-013：fill 之后、点击之前取基线快照；点击后必须有相对该基线的可观察结果，
    // 否则「填值已改 DOM 但点击无效」会被误判成功。无字段变更时基线就是 pre。
    let afterFill: PageState
    if (fillPlan.length > 0) {
      afterFill = await this.readPageState()
      await this.guardPage(afterFill, skill)
    } else {
      afterFill = pre
    }

    // 写动作只执行一次：无论后续回读成功/不符/失败，都不自动重试。
    try {
      await this.driver.click(payload.target)
    } catch (error) {
      if (error instanceof BrowserDriverError && error.code === "element_not_found") {
        throw await this.failureWithAttachments("element_not_found", ELEMENT_NOT_FOUND_MESSAGE, afterFill)
      }
      throw new BridgeToolError("write_failed", WRITE_FAILED_MESSAGE)
    }

    return await this.waitForVerification(pre, afterFill, payload, skill)
  }

  private async waitForVerification(
    pre: PageState,
    afterFill: PageState,
    payload: BridgeWritePayload,
    skill: SiteSkillInfo | undefined,
  ): Promise<WriteSuccessData> {
    const expectedChanges: ExpectedChange[] = []
    const seenChanges = new Set<string>()
    for (const change of payload.changes) {
      if (!isFillChange(payload.operation, change)) continue
      const after = change.after
      if (typeof after !== "string") continue
      const trimmed = after.trim()
      if (trimmed === "") continue
      const key = `${change.field}\u0000${after}`
      if (seenChanges.has(key)) continue
      seenChanges.add(key)
      expectedChanges.push({ field: change.field, after })
    }
    const timeoutMs = this.writeSettleTimeoutMs
    const pollMs = this.writePollIntervalMs
    const maxAttempts =
      timeoutMs <= 0 ? 1 : Math.min(MAX_WRITE_POLL_ATTEMPTS, Math.ceil(timeoutMs / pollMs) + 1)
    const deadline = this.now() + timeoutMs
    let lastReadError: unknown

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let post: PageState | undefined
      try {
        post = await this.readPageState()
      } catch (error) {
        lastReadError = error
        post = undefined
      }
      if (post !== undefined) {
        lastReadError = undefined
        await this.guardPage(post, skill)
        const outcome = evaluateWriteReadback(pre, afterFill, post, expectedChanges)
        if (outcome.kind === "success") {
          const rawId = post.snapshot.snapshotId
          const snapshotId = rawId.trim() !== "" ? rawId : randomSnapshotId()
          const verification: WriteVerification = {
            status: "ok",
            evidence: boundText(outcome.evidence, EVIDENCE_MAX_BYTES) || "回读页面已更新",
            snapshotId,
          }
          return buildWriteVerificationResult(verification, post.snapshot, buildWriteSummary(payload, verification))
        }
        if (outcome.kind === "write_failed") throw new BridgeToolError("write_failed", outcome.message)
        if (outcome.kind === "result_mismatch") throw new BridgeToolError("result_mismatch", outcome.message)
      }
      const isLast = attempt + 1 >= maxAttempts
      if (isLast || this.now() >= deadline) break
      await this.sleep(pollMs)
    }

    if (lastReadError !== undefined) {
      if (lastReadError instanceof BridgeToolError) throw lastReadError
      throw mapDriverFailure(lastReadError, "browser_unavailable")
    }
    throw new BridgeToolError("result_mismatch", RESULT_MISMATCH_MESSAGE)
  }
}

export function createBridgeTools(options: BridgeToolsOptions): BridgeTools {
  return new BridgeTools(options)
}
