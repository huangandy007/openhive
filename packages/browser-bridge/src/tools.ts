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
 *   并停止，不代填/不绕过；有 `page_fingerprint` 且不符 → `page_mismatch`；
 * - `fill_field` 只调用 `driver.fill`（set value/select + input/change，不派发 Enter、不提交）；
 *   `click_navigation` 只接受快照中 `navigate` 类按钮，写/未知按钮一律 `element_not_found`；
 * - 写工具严格校验 `BrowserWritePayload`（与 `auth/browser-automation.ts` 同形），按 `changes`
 *   解析目标字段并填值，再点击 `target` **恰好一次**；写后轮询回读页面，只有预期结果可见才返回
 *   `{ ok:true, verification:{status:"ok",evidence,snapshotId}, snapshot? }`；不符 `result_mismatch`、
 *   页面报错/提交失败 `write_failed`、认证中断 `auth_required`；**任何失败都不自动重试**；
 * - 可选 `snapshot` 只返回通过 `PageSnapshot` 形状校验的对象（非法时丢弃快照但保留 verification）。
 *
 * ## 安全口径
 *
 * - 不暴露通用 `click` / 任意 JS；驱动 `evaluate` 只喂 `PAGE_SNAPSHOT_SCRIPT`；
 * - 桥侧错误码只使用契约/中继可识别集合（+ `bad_input`），固定文案与服务端 `BROWSER_ERROR_MESSAGES` 一致；
 * - `siteSkillProvider` 可注入；缺省由 `index.ts` 读取同机站点技能，失败退化为通用启发式。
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
  isNavigationClickable,
  snapshotMaxBytesFromEnv,
  type ButtonSnapshot,
  type FieldSnapshot,
  type PageSnapshot,
  type RawFormSnapshot,
  type RawPageSnapshot,
} from "./snapshot"
import type { SiteSkillInfo } from "./site-skill"

export type { SiteSkillInfo } from "./site-skill"

/** 与服务端 `BROWSER_ERROR_MESSAGES` 逐字一致（非固定码也保持同口径）。 */
export const PAGE_MISMATCH_MESSAGE = "页面结构与预期不符，请停下并报告，不要自行重试或猜测操作。"
export const WRITE_FAILED_MESSAGE = "写操作执行失败，请停下并报告，不要自动重试。"
export const RESULT_MISMATCH_MESSAGE = "提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。"
export const SNAPSHOT_LIMITED_MESSAGE = "结果超过大小上限，请聚焦更小的范围后重试。"
export const TIMEOUT_MESSAGE = "调用超时，请稍后重试或检查本机助手状态。"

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

export interface WriteSuccessData {
  readonly ok: true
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
  readonly system: string
  readonly url?: string
}
interface ReadPageArgs {
  readonly focus?: string
}
interface ReadTableArgs {
  readonly ref: string
  readonly offset?: number
  readonly limit?: number
}
interface FillFieldArgs {
  readonly ref: string
  readonly value: string
}
interface ClickNavigationArgs {
  readonly ref: string
}
interface ScreenshotArgs {
  readonly reason: string
}

function parseOpenPageArgs(rawArgs: unknown): OpenPageArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["system", "url"])
  const system = requiredNonEmptyString(raw, "system")
  const url = optionalNonEmptyString(raw, "url")
  return url === undefined ? { system } : { system, url }
}

function parseReadPageArgs(rawArgs: unknown): ReadPageArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["focus"])
  const focus = optionalNonEmptyString(raw, "focus")
  return focus === undefined ? {} : { focus }
}

function parseReadTableArgs(rawArgs: unknown): ReadTableArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref", "offset", "limit"])
  const ref = requiredNonEmptyString(raw, "ref")
  const offset = optionalInteger(raw, "offset", 0)
  const limit = optionalInteger(raw, "limit", 1)
  return {
    ref,
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
  }
}

function parseFillFieldArgs(rawArgs: unknown): FillFieldArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref", "value"])
  const ref = requiredNonEmptyString(raw, "ref")
  if (typeof raw.value !== "string") throw badInput("参数「value」必须是字符串")
  return { ref, value: raw.value }
}

function parseClickNavigationArgs(rawArgs: unknown): ClickNavigationArgs {
  const raw = readArgsObject(rawArgs)
  assertOnlyKeys(raw, ["ref"])
  return { ref: requiredNonEmptyString(raw, "ref") }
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
    return {
      system: requiredPayloadText(rawArgs.system, "system"),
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
  if (entryUrls === undefined && pageFingerprint === undefined && authSignals === undefined) return undefined
  return {
    ...(entryUrls === undefined ? {} : { entry_urls: entryUrls }),
    ...(pageFingerprint === undefined ? {} : { page_fingerprint: pageFingerprint }),
    ...(authSignals === undefined ? {} : { auth_signals: authSignals }),
  }
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "")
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

const QUOTED_TERM_PATTERN = /[「『"'`]([^」』"'`]+)[」』"'`]/g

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
  if (needles.length === 0 && body !== "") needles.push(body)
  return { scope, needles }
}

/**
 * 保守的 page_fingerprint 判定：每条特征里的全部「引号词」（无引号则整条）必须出现在对应
 * 页面区域（默认全页可见要素）。命中条件不足时返回 false → 桥停下报 `page_mismatch`（fail-closed）。
 */
export function matchesPageFingerprint(entries: readonly string[], state: PageState): boolean {
  if (entries.length === 0) return true
  const stacks = fingerprintHaystacks(state)
  for (const entry of entries) {
    const { scope, needles } = fingerprintNeedles(entry)
    if (needles.length === 0) continue
    const haystack = normalizeForMatch(stacks[scope] ?? stacks.all ?? "")
    for (const needle of needles) {
      const normalized = normalizeForMatch(needle)
      if (normalized === "") continue
      if (!haystack.includes(normalized)) return false
    }
  }
  return true
}

// ---------------------------------------------------------------------------
// 快照字段 / 写后回读匹配
// ---------------------------------------------------------------------------

function allFields(snapshot: PageSnapshot): FieldSnapshot[] {
  return snapshot.forms.flatMap((form) => form.fields)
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

const FAILURE_NOTICE_PATTERN =
  /(?:失败|错误|异常|出错|拒绝|无权|不允许|无法|不可|不存在|已存在|重复|校验未通过|\berror\b|\bfailed?\b|\bfailure\b|\bdenied\b|\binvalid\b|\brejected\b)/i

const SUCCESS_NOTICE_PATTERN =
  /(?:成功|已保存|已提交|已删除|已更新|已完成|已创建|\bsaved\b|\bsuccess(?:ful|fully)?\b|\bsucceeded\b|\bcreated\b|\bupdated\b|\bdeleted\b|\bcompleted\b)/i

function isFailureNotice(text: string): boolean {
  return FAILURE_NOTICE_PATTERN.test(text)
}

function isSuccessNotice(text: string): boolean {
  return SUCCESS_NOTICE_PATTERN.test(text) && !isFailureNotice(text)
}

function pageContainsValue(state: PageState, value: string): boolean {
  const needle = collapseText(value)
  if (needle === "") return false
  const snapshot = state.snapshot
  const candidates: string[] = [snapshot.url, snapshot.title]
  for (const form of snapshot.forms) {
    for (const field of form.fields) candidates.push(field.value, field.label, field.ref)
  }
  for (const table of snapshot.tables) {
    if (table.caption !== undefined) candidates.push(table.caption)
    candidates.push(...table.headers)
    for (const row of table.rows) candidates.push(...row)
  }
  candidates.push(...snapshot.notices, ...snapshot.buttons.map((button) => button.label))
  const rawText = state.raw.text
  if (typeof rawText === "string") candidates.push(rawText)
  return candidates.some((candidate) => collapseText(candidate).includes(needle))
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

/**
 * 写后回读判定：
 * - 有 `changes[].after` 时，全部非空 after 值必须在回读页面可见；同时出现失败提示 → 冲突 `result_mismatch`；
 * - 无 after 值时，成功提示或页面结构变化视为成功；失败提示 → `write_failed`；
 * - 什么都没出现 → `pending`（由调用方等待页面 settle 再读，超时判 `result_mismatch`）。
 */
function evaluateWriteReadback(
  pre: PageSnapshot,
  post: PageState,
  expectedValues: readonly string[],
): ReadbackOutcome {
  const snapshot = post.snapshot
  const failureNotices = snapshot.notices.filter(isFailureNotice)
  const successNotices = snapshot.notices.filter(isSuccessNotice)
  const expectedVisible =
    expectedValues.length > 0 && expectedValues.every((value) => pageContainsValue(post, value))
  const conflict = failureNotices.length > 0 && (expectedVisible || successNotices.length > 0)
  if (conflict) return { kind: "result_mismatch", message: RESULT_MISMATCH_MESSAGE }
  if (expectedValues.length > 0) {
    if (expectedVisible) {
      return { kind: "success", evidence: buildEvidence(pre, snapshot, expectedValues, successNotices) }
    }
    if (failureNotices.length > 0) {
      return { kind: "write_failed", message: boundText(`写操作执行失败：${failureNotices[0]}`, EVIDENCE_MAX_BYTES) }
    }
    return { kind: "pending" }
  }
  if (failureNotices.length > 0) {
    return { kind: "write_failed", message: boundText(`写操作执行失败：${failureNotices[0]}`, EVIDENCE_MAX_BYTES) }
  }
  if (successNotices.length > 0) {
    return { kind: "success", evidence: boundText(`成功提示「${successNotices[0]}」`, EVIDENCE_MAX_BYTES) }
  }
  if (pageChanged(pre, snapshot)) {
    return { kind: "success", evidence: buildEvidence(pre, snapshot, [], []) }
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
): WriteSuccessData {
  if (isValidPageSnapshot(snapshotCandidate)) {
    return { ok: true, verification, snapshot: snapshotCandidate }
  }
  return { ok: true, verification }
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
      nonNegativeMs(options.screenshotMaxBytes, snapshotMaxBytesFromEnv(this.env)),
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
      return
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

  private async loadSiteSkill(system: string | undefined): Promise<SiteSkillInfo | undefined> {
    if (system === undefined || this.siteSkillProvider === undefined) return undefined
    try {
      return normalizeSiteSkill(await this.siteSkillProvider(system))
    } catch {
      return undefined
    }
  }

  private async readUserActivity(): Promise<UserActivity | undefined> {
    if (this.userActivity === undefined) return undefined
    try {
      return await this.userActivity()
    } catch {
      return undefined
    }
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

  private async readPageState(): Promise<PageState> {
    const raw = await this.readRawPage()
    let snapshot: PageSnapshot
    try {
      snapshot = buildPageSnapshot(raw, {
        env: this.env,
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

  private async guardPage(state: PageState, skill: SiteSkillInfo | undefined): Promise<void> {
    const raw = state.raw as RawPageSnapshot
    const activity = await this.readUserActivity()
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
    })
    if (auth.status === "auth_required") throw new BridgeToolError("auth_required", AUTH_REQUIRED_MESSAGE)
    if (auth.status === "user_takeover") throw new BridgeToolError("user_takeover", USER_TAKEOVER_MESSAGE)
    if (skill?.page_fingerprint !== undefined && !matchesPageFingerprint(skill.page_fingerprint, state)) {
      throw new BridgeToolError("page_mismatch", PAGE_MISMATCH_MESSAGE)
    }
  }

  // ---- 读 / 填 / 导航 / 截图 --------------------------------------------

  private async openPage(rawArgs: unknown): Promise<{ url: string; title: string; snapshot: PageSnapshot }> {
    const args = parseOpenPageArgs(rawArgs)
    const system = args.system
    const skill = await this.loadSiteSkill(system)
    this.currentSystem = system

    let targetUrl = args.url
    if (targetUrl === undefined) {
      targetUrl = skill?.entry_urls?.find((entry) => entry.trim() !== "")?.trim()
      if (targetUrl === undefined) throw badInput("缺少页面地址，且未找到该系统的入口地址")
    }

    await this.ensureConnected()
    let page: PageInfo
    try {
      page = await this.driver.navigate(targetUrl)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    const state = await this.readPageState()
    await this.guardPage(state, skill)
    return {
      url: state.snapshot.url || page.url || targetUrl,
      title: state.snapshot.title || page.title || "",
      snapshot: state.snapshot,
    }
  }

  private async readPage(rawArgs: unknown): Promise<PageSnapshot> {
    parseReadPageArgs(rawArgs)
    const state = await this.readPageState()
    const skill = await this.loadSiteSkill(this.currentSystem)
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
    const state = await this.readPageState()
    const skill = await this.loadSiteSkill(this.currentSystem)
    await this.guardPage(state, skill)
    const table = state.snapshot.tables.find((item) => item.ref === args.ref)
    if (table === undefined) throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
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
    const state = await this.readPageState()
    const skill = await this.loadSiteSkill(this.currentSystem)
    await this.guardPage(state, skill)
    const field = allFields(state.snapshot).find((item) => item.ref === ref)
    if (field === undefined) throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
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
    const pre = await this.readPageState()
    const skill = await this.loadSiteSkill(this.currentSystem)
    await this.guardPage(pre, skill)
    const button = pre.snapshot.buttons.find((item) => item.ref === ref)
    if (button === undefined || !isNavigationClickable(button)) {
      throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
    }
    try {
      await this.driver.click(ref)
    } catch (error) {
      throw mapDriverFailure(error, "browser_unavailable")
    }
    let post: PageState | undefined
    try {
      post = await this.readPageState()
    } catch {
      post = undefined
    }
    if (post === undefined) return { ok: true }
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
    const payload = parseWritePayload(rawArgs)
    this.currentSystem = payload.system
    const skill = await this.loadSiteSkill(payload.system)
    await this.ensureConnected()
    const pre = await this.readPageState()
    await this.guardPage(pre, skill)

    if (findWriteTarget(pre.snapshot, payload.target) === undefined) {
      throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
    }
    const fillPlan: { ref: string; value: string }[] = []
    for (const change of payload.changes) {
      const field = resolveChangeField(pre.snapshot, change.field)
      if (field === undefined) throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
      fillPlan.push({ ref: field.ref, value: change.after ?? "" })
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

    // 写动作只执行一次：无论后续回读成功/不符/失败，都不自动重试。
    try {
      await this.driver.click(payload.target)
    } catch (error) {
      if (error instanceof BrowserDriverError && error.code === "element_not_found") {
        throw new BridgeToolError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
      }
      throw new BridgeToolError("write_failed", WRITE_FAILED_MESSAGE)
    }

    return await this.waitForVerification(pre, payload, skill)
  }

  private async waitForVerification(
    pre: PageState,
    payload: BridgeWritePayload,
    skill: SiteSkillInfo | undefined,
  ): Promise<WriteSuccessData> {
    const expectedValues: string[] = []
    for (const change of payload.changes) {
      const after = change.after
      if (typeof after !== "string") continue
      const trimmed = after.trim()
      if (trimmed === "" || expectedValues.includes(after)) continue
      expectedValues.push(after)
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
        const outcome = evaluateWriteReadback(pre.snapshot, post, expectedValues)
        if (outcome.kind === "success") {
          const rawId = post.snapshot.snapshotId
          const snapshotId = rawId.trim() !== "" ? rawId : randomSnapshotId()
          const verification: WriteVerification = {
            status: "ok",
            evidence: boundText(outcome.evidence, EVIDENCE_MAX_BYTES) || "回读页面已更新",
            snapshotId,
          }
          return buildWriteVerificationResult(verification, post.snapshot)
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
