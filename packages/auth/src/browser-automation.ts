/**
 * 028 内网系统浏览器自动化：共享常量与 env 配置读口（T001）。
 *
 * ## 为什么住在 auth 包
 *
 * 两个消费者在两条互不依赖的边上：内核（opencode）与前端/本机助手共享同一份名字；
 * 两边都依赖 `@opencode-ai/auth`（与 `builtin-mcp.ts` 同理，`LEARNINGS #002-06`：
 * 同一个前提只留一份写法）。
 *
 * ## 工具全名为什么是 `openhive-browser_<short>`
 *
 * 内核 MCP 工具名的真实生成规则是 `McpCatalog.toolName(server, name)` =
 * `sanitize(server) + "_" + sanitize(name)`，其中 `sanitize` 只把
 * `[^a-zA-Z0-9_-]` 换成 `_`——连字符**原样保留**（既有 `openhive-case_query_entities`
 * 同形）。028 的 spec / 契约正文写成 `openhive_browser_<name>`，若照抄那串前缀，
 * capability 的 `askTools` 与 `session/tools.ts` 的 `isWriteTool` 将永远匹配不上运行时
 * 真实工具名（静默不生效）。本模块按真实形态导出唯一一份，见 `BROWSER_TOOL_PREFIX`。
 *
 * ## 合规闸（FR-024）
 *
 * `OPENHIVE_BROWSER_AUTOMATION_ENABLED` 默认关闭：未设或非 `"1"` 都返回 false。
 * 所有 `OPENHIVE_BROWSER_*` 环境变量都只在运行时现读（纯函数入参），不缓存、不新增
 * config schema 字段。
 */

/** 浏览器能力 MCP server 的配置键名（唯一出处）。 */
export const BROWSER_MCP_SERVER = "openhive-browser"

/**
 * 内核侧 MCP 工具名的真实前缀：`sanitize(server) + "_"`。
 *
 * 与 `McpCatalog.toolName` 的 `sanitize` 规则一致（连字符保留），不自己另定分隔符。
 */
export const BROWSER_TOOL_PREFIX = `${BROWSER_MCP_SERVER}_`

/** 读/导航/可逆填写工具短名（capability allow，不弹确认）。 */
export const READ_FILL_TOOLS = [
  "open_page",
  "read_page",
  "read_table",
  "fill_field",
  "click_navigation",
  "screenshot",
  "list_systems",
  "get_site_skill",
] as const

/** 写工具短名（capability 显式 `ask`，必须经内核确认卡）。 */
export const WRITE_TOOLS = ["submit_form", "save_record", "delete_record", "click_write_button"] as const

export type BrowserReadFillTool = (typeof READ_FILL_TOOLS)[number]
export type BrowserWriteTool = (typeof WRITE_TOOLS)[number]

/** 读/填工具的完整内核工具名（`openhive-browser_<short>`）。 */
export function readFillToolNames(): readonly string[] {
  return READ_FILL_TOOLS.map((name) => `${BROWSER_TOOL_PREFIX}${name}`)
}

/** 写工具的完整内核工具名（`openhive-browser_<short>`，供 `askTools` 与确认门禁共用）。 */
export function writeToolNames(): readonly string[] {
  return WRITE_TOOLS.map((name) => `${BROWSER_TOOL_PREFIX}${name}`)
}

/**
 * 是否为写工具。接受短名或完整内核工具名；精确成员判定，不做前缀模糊匹配
 * （`openhive-browser_submit_form_copy` 不算写工具）。
 */
export function isWriteTool(name: string): boolean {
  const short = name.startsWith(BROWSER_TOOL_PREFIX) ? name.slice(BROWSER_TOOL_PREFIX.length) : name
  return (WRITE_TOOLS as readonly string[]).includes(short)
}

// 【保留的定制 · 同步上游时不要丢】028 T005（FR-010 / FR-011）：写工具参数的唯一规范化入口。
// 内核 `session/tools.ts` 的确认卡 metadata 与中继 `browser-mcp-server.ts` 的执行校验共用这一份
// （`#002-06`：同一前提只留一处写法）；形状非法时直接抛错，调用方据此在询问/派发之前失败。
/** 写操作类型闭集（data-model §3.2）。 */
export const BROWSER_WRITE_OPERATIONS = ["create", "update", "delete", "submit", "confirm"] as const
export type BrowserWriteOperation = (typeof BROWSER_WRITE_OPERATIONS)[number]

/** 字段级 diff 的一行（data-model §3.2）：新增时 `before` 为空串或 `null`。 */
export interface BrowserWriteChange {
  readonly field: string
  readonly before: string | null
  readonly after: string | null
}

/** 写工具参数 & 确认卡 metadata `openhive_browser`（data-model §3.2）。 */
export interface BrowserWritePayload {
  readonly system: string
  readonly object: string
  readonly operation: BrowserWriteOperation
  readonly target: string
  readonly changes: BrowserWriteChange[]
  readonly basis: string
  readonly snapshotId: string | null
}

const WRITE_PAYLOAD_KEYS = new Set(["system", "object", "operation", "target", "changes", "basis", "snapshotId"])
const WRITE_CHANGE_KEYS = new Set(["field", "before", "after"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${where}必须是对象`)
  return value
}

function isWriteOperation(value: unknown): value is BrowserWriteOperation {
  return typeof value === "string" && BROWSER_WRITE_OPERATIONS.some((item) => item === value)
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`写工具参数 ${name} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw new Error(`写工具参数 ${name} 不能为空`)
  return trimmed
}

function nullableText(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== "string") throw new Error(`写工具参数 ${name} 必须是字符串或 null`)
  return value
}

/**
 * 校验并规范化写工具参数（data-model §3.2）。
 *
 * - 必填：`system` / `object` / `operation` / `target` / `changes` / `basis`；`snapshotId` 缺省归一为 `null`。
 * - 多余顶层/change 字段一律拒绝：权限 metadata 与后面派发的入参必须是**同一份**对象，
 *   多出来的字段会让确认卡展示与实际执行不一致。
 * - 返回新对象，不在调用方入参上做原地修改。
 */
export function normalizeWritePayload(args: unknown): BrowserWritePayload {
  const raw = recordOf(args, "浏览器写工具参数")
  for (const key of Object.keys(raw)) {
    if (!WRITE_PAYLOAD_KEYS.has(key)) throw new Error(`浏览器写工具参数含未知字段：${key}`)
  }

  const operationRaw = raw.operation
  if (!isWriteOperation(operationRaw)) {
    throw new Error(`写工具参数 operation 非法：${String(operationRaw)}`)
  }
  if (!Array.isArray(raw.changes)) throw new Error("写工具参数 changes 必须是数组")
  const changes = raw.changes.map((item, index): BrowserWriteChange => {
    const change = recordOf(item, `changes[${index}]`)
    for (const key of Object.keys(change)) {
      if (!WRITE_CHANGE_KEYS.has(key)) throw new Error(`changes[${index}] 含未知字段：${key}`)
    }
    return {
      field: requiredText(change.field, `changes[${index}].field`),
      before: nullableText(change.before, `changes[${index}].before`),
      after: nullableText(change.after, `changes[${index}].after`),
    }
  })

  const snapshotRaw = raw.snapshotId
  return {
    system: requiredText(raw.system, "system"),
    object: requiredText(raw.object, "object"),
    operation: operationRaw,
    target: requiredText(raw.target, "target"),
    changes,
    basis: requiredText(raw.basis, "basis"),
    snapshotId: snapshotRaw === undefined || snapshotRaw === null ? null : requiredText(snapshotRaw, "snapshotId"),
  }
}

/** 功能启用开关（FR-024）：未设 / 非 `"1"` 一律关闭（fail-closed）。 */
export const BROWSER_AUTOMATION_ENABLED_ENV = "OPENHIVE_BROWSER_AUTOMATION_ENABLED"
/** 单次页面快照字节上限（FR-008）。 */
export const BROWSER_SNAPSHOT_MAX_BYTES_ENV = "OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES"
/** 单次截图字节上限（FR-002/015/FR-008 独立于快照上限；默认 4 MiB）。 */
export const BROWSER_SCREENSHOT_MAX_BYTES_ENV = "OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES"
/** 配对码有效期（秒）。 */
export const BROWSER_PAIRING_TTL_SECONDS_ENV = "OPENHIVE_BROWSER_PAIRING_TTL_SECONDS"
/** 单用户排队等待上限（毫秒）。 */
export const BROWSER_QUEUE_TIMEOUT_MS_ENV = "OPENHIVE_BROWSER_QUEUE_TIMEOUT_MS"
/** 多副本 broker 选择（M1 默认本地）。 */
export const BROWSER_BROKER_ENV = "OPENHIVE_BROWSER_BROKER"
/** 服务端下发下载的本机助手可执行文件路径。 */
export const BROWSER_BRIDGE_BIN_ENV = "OPENHIVE_BROWSER_BRIDGE_BIN"
/** 进程内指标周期日志间隔（毫秒；FR-028 fix wave2；重启归零、不持久化）。 */
export const BROWSER_METRICS_INTERVAL_MS_ENV = "OPENHIVE_BROWSER_METRICS_INTERVAL_MS"

export const DEFAULT_SNAPSHOT_MAX_BYTES = 32768
export const DEFAULT_SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024
export const DEFAULT_PAIRING_TTL_SECONDS = 600
export const DEFAULT_QUEUE_TIMEOUT_MS = 60000
export const DEFAULT_METRICS_INTERVAL_MS = 60000
export const BROKER_LOCAL = "local"
export const BROKER_PG = "pg"
export const DEFAULT_BROWSER_BROKER = BROKER_LOCAL

type Env = Record<string, string | undefined>

/** 正整数 env 解析：非法（非十进制非负整数 / 0 / 空白 / 溢出）一律回落默认值。 */
function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) return fallback
  return value
}

/** 功能开关是否开启：仅 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 返回 true（FR-024）。 */
export function browserAutomationEnabled(env: Env = process.env): boolean {
  return env[BROWSER_AUTOMATION_ENABLED_ENV] === "1"
}

/** 页面快照字节上限（FR-008）：默认 32768，非法值回落默认。 */
export function snapshotMaxBytes(env: Env = process.env): number {
  return positiveInt(env, BROWSER_SNAPSHOT_MAX_BYTES_ENV, DEFAULT_SNAPSHOT_MAX_BYTES)
}

/** 单次截图字节上限（默认 4 MiB，非法值回落默认）；独立于 32KiB 快照上限。 */
export function screenshotMaxBytes(env: Env = process.env): number {
  return positiveInt(env, BROWSER_SCREENSHOT_MAX_BYTES_ENV, DEFAULT_SCREENSHOT_MAX_BYTES)
}

/** 配对码有效期（秒）：默认 600，非法值回落默认。 */
export function pairingTtlSeconds(env: Env = process.env): number {
  return positiveInt(env, BROWSER_PAIRING_TTL_SECONDS_ENV, DEFAULT_PAIRING_TTL_SECONDS)
}

/** 单用户排队超时（毫秒）：默认 60000，非法值回落默认。 */
export function queueTimeoutMs(env: Env = process.env): number {
  return positiveInt(env, BROWSER_QUEUE_TIMEOUT_MS_ENV, DEFAULT_QUEUE_TIMEOUT_MS)
}

/** 进程内指标周期日志间隔（毫秒）：默认 60000，非法值回落默认（FR-028 fix wave2）。 */
export function metricsIntervalMs(env: Env = process.env): number {
  return positiveInt(env, BROWSER_METRICS_INTERVAL_MS_ENV, DEFAULT_METRICS_INTERVAL_MS)
}

// ---------------------------------------------------------------------------
// 【保留的定制 · 同步上游时不要丢】028 fix wave1 · FR-002 桥自检诊断
// ---------------------------------------------------------------------------

/** 桥上报的浏览器可用性候选值（桥侧 `constants.ts` 镜像同一集合）。 */
export const BRIDGE_BROWSER_STATUSES = ["available", "unavailable", "busy", "not_found", "unknown"] as const
export type BridgeBrowserStatus = (typeof BRIDGE_BROWSER_STATUSES)[number]

/** 桥在 auth/ping 帧里附带的自检诊断（best-effort，字段缺省视为未知）。 */
export interface BridgeDiagnostics {
  readonly browser?: BridgeBrowserStatus
}

/** `/status` 暴露给前端的结构化诊断码（app `browser-api.ts` 镜像同一集合）。 */
export const BROWSER_DIAGNOSTIC_CODES = ["browser_unavailable", "browser_busy", "browser_not_found"] as const
export type BrowserDiagnosticCode = (typeof BROWSER_DIAGNOSTIC_CODES)[number]

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 校验桥上报的诊断形状；非法/缺省返回 undefined（不因诊断字段阻断认证/心跳）。 */
export function parseBridgeDiagnostics(value: unknown): BridgeDiagnostics | undefined {
  if (!isRecordValue(value)) return undefined
  const browser = value.browser
  if (typeof browser !== "string" || !(BRIDGE_BROWSER_STATUSES as readonly string[]).includes(browser)) {
    return undefined
  }
  return { browser: browser as BridgeBrowserStatus }
}

/** 浏览器状态 → `/status.diagnostic` 码；available/unknown 不暴露诊断。 */
export function browserDiagnosticCode(diagnostics: BridgeDiagnostics | undefined): BrowserDiagnosticCode | undefined {
  switch (diagnostics?.browser) {
    case "unavailable":
      return "browser_unavailable"
    case "busy":
      return "browser_busy"
    case "not_found":
      return "browser_not_found"
    default:
      return undefined
  }
}
