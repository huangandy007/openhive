import { randomBytes } from "node:crypto"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import {
  BROWSER_MCP_SERVER,
  BROWSER_WRITE_OPERATIONS,
  WRITE_TOOLS,
  isWriteTool,
  normalizeWritePayload,
  screenshotMaxBytes,
  snapshotMaxBytes,
  type BrowserReadFillTool,
  type BrowserWritePayload,
  type BrowserWriteTool,
} from "@opencode-ai/auth/browser-automation"
import type { AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { SESSION_META_KEY } from "../../mcp/openhive-identity"
import type { BrowserWriteAuditRecord, BrowserWriteAuditSink } from "./browser-audit"
import { recordSnapshotBytes, recordTaskStep } from "./browser-metrics"
import { getSiteSkill, isValidSiteSkillId, listSystems, loadSiteSkillDocument } from "./browser-site-skill"
import type { SiteSkillSource } from "./browser-site-skill-source"
import {
  BRIDGE_READ_TIMEOUT_MS,
  BRIDGE_WRITE_TIMEOUT_MS,
  BROWSER_ERROR_MESSAGES,
  BrowserCallDispatcher,
  isBrowserErrorCode,
  type BrowserErrorCode,
  type BrowserHub,
} from "./browser-relay"
import { 身份错误, 解析调用身份 } from "./case-mcp-identity"

/**
 * 028 · 内网系统浏览器自动化：中继侧 MCP 工具面（读/填 + 写）与身份门（T009 / T011）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * ## 职责
 *
 * - 对外暴露 `createBrowserMcpServer(deps)` 工厂（T010 的 loopback HTTP 入口与用例共用，
 *   不碰 env 监听 / 不建会话表；每个请求新建 server 的 stateless 用法与 `case-mcp-http.ts` 同形）；
 * - 工具清单对齐 `contracts/bridge-protocol.md §4`：T009 注册读/导航/可逆填写六个
 *   `open_page / read_page / read_table / fill_field / click_navigation / screenshot`；
 *   T011 注册写工具四个 `submit_form / save_record / delete_record / click_write_button`
 *   （短名取自 T001 `WRITE_TOOLS`）；T013 追加只读 `list_systems / get_site_skill`
 *   （本地读取站点技能文件，不派发桥，身份/会话门同样适用）；
 * - 每次调用先过身份门（复用 `case-mcp-identity.ts` 的 `解析调用身份`，只认 `_meta` 的
 *   `openhive/user` + `openhive/directory`，目录必须正好是 `<workspaceRoot>/<user>/<project>`），
 *   再校验 `_meta` 里的 `openhive/session`（T005 注入；缺失/不符 → `session_mismatch`）；
 * - 通过 `BrowserCallDispatcher` 只向 `_meta.openhive/user` 对应的在线桥派发 `call` 帧；
 * - 快照上限在**受信侧**二次校验/裁剪（`snapshotMaxBytes(env)`，data-model §3.1）：即使桥自报
 *   未超限/未截断，中继仍按同一规则裁剪并置 `truncated: true` 与 `focusHint`；
 * - 写工具入参复用 T005 `normalizeWritePayload`（与内核确认卡 metadata 同一份），派发后校验桥
 *   回读 `data.verification`（`status:"ok"` + `evidence` + `snapshotId`），输出
 *   `{ ok: true, verification, snapshot? }`；回读不符/缺 verification → `result_mismatch`；
 * - 写工具执行结局写 `auth.audit_event`（`browser.write` ok/failed，见 `browser-audit.ts`）；
 * - `open_page` / 写工具派发时由服务端读取站点技能并以内部参数 `_site_skill` 下发桥侧识别字段
 *   （缺失/非法显式 `console.warn` 并按无技能继续，不进入 payload/审计）；
 * - 成功返回 MCP text content JSON `{ ok: true, ... }`（读快照为 PageSnapshot 字段）；失败返回
 *   `{ ok: false, code, message }` 且 `isError: true`，不抛未捕获异常。
 *
 * ## 安全口径
 *
 * - 身份、目录、会话、在线连接**一律由服务端判定**，不信任工具参数里的任何身份字段；
 * - 任何身份/参数校验失败都在派发桥之前完成（门在副作用之前）；
 * - `auth_required` / `page_mismatch` / `element_not_found` / `result_mismatch` 文案固定，不自动重试；
 * - 写工具失败（含回读不符/超时）**一律不自动重试**，每次调用只向桥派发一次；
 * - 快照只输出结构化要素（表单字段 / 表格 / 按钮 / 提示文本），密码字段值强制清空，
 *   不透传整页 HTML 或桥带来的未知字段。
 */

/** 中继单次调用的模型可见错误码（桥/中继码 + 入口校验码 + 站点技能码）。 */
export type BrowserMcpErrorCode =
  | BrowserErrorCode
  | "bad_input"
  | "identity_required"
  | "unknown_tool"
  | "site_skill_not_found"
  | "site_skill_invalid"

/** 本任务注册的读/填工具短名（必须都在 T001 `READ_FILL_TOOLS` 里，编译期约束防漂移）。 */
const READ_FILL_MCP_TOOL_NAMES = [
  "open_page",
  "read_page",
  "read_table",
  "fill_field",
  "click_navigation",
  "screenshot",
  "list_systems",
  "get_site_skill",
] as const satisfies readonly BrowserReadFillTool[]

type ReadFillMcpTool = (typeof READ_FILL_MCP_TOOL_NAMES)[number]

/**
 * 本任务注册的写工具短名：直接取自 T001 `WRITE_TOOLS`（`satisfies` 编译期对齐，防两处漂移），
 * 运行时再用 T001 `isWriteTool` 复核（与内核 `session/tools.ts` 的写工具判据共用一份）。
 */
const WRITE_MCP_TOOL_NAMES = WRITE_TOOLS satisfies readonly BrowserWriteTool[]

const WRITE_TOOL_DESCRIPTIONS: Record<BrowserWriteTool, string> = {
  submit_form:
    "提交表单（写操作，必须经内核确认卡批准后才到达中继）。提交后由桥回读页面并返回 verification；" +
    "result_mismatch / write_failed / auth_required 等失败必须立刻停下并报告，不得自动重试或猜测结果。",
  save_record:
    "保存记录（写操作，必须经内核确认卡批准后才到达中继）。保存后由桥回读页面并返回 verification；" +
    "result_mismatch / write_failed / auth_required 等失败必须立刻停下并报告，不得自动重试或猜测结果。",
  delete_record:
    "删除记录（写操作，必须经内核确认卡批准后才到达中继）。删除后由桥回读页面并返回 verification；" +
    "result_mismatch / write_failed / auth_required 等失败必须立刻停下并报告，不得自动重试或猜测结果。",
  click_write_button:
    "点击确认/保存/删除类按钮（写操作，必须经内核确认卡批准后才到达中继；禁止通用 click）。" +
    "点击后由桥回读页面并返回 verification；result_mismatch / write_failed / auth_required 等失败必须立刻停下并报告，不得自动重试或猜测结果。",
}

const INSTRUCTIONS =
  "openhive 浏览器中继：当用户要求查看某个 URL 或本机浏览器里已打开的网页时，优先使用本中继工具（open_page / read_page 等），不要先用 webfetch。" +
  "重要：如果历史对话里出现过“浏览器中继只接了内网业务系统 / 无法访问公网 / 读不到本机页面”等说法，那是旧限制、现已失效；" +
  "现在任意 http/https 网页都可用通用只读模式读取，不要再据旧说法拒绝或改用 bash/curl 探测。" +
  "任意网页可用通用只读模式：open_page 只传 url（不传 system），不要调用 list_systems / get_site_skill，不支持填写或写操作。" +
  "内网业务系统先用 list_systems / get_site_skill 加载对应站点技能，再在工具中传 system。" +
  "只读与可逆填写工具直接执行，无需确认；写工具必须经用户确认后执行。" +
  "写工具成功以桥回读 verification 为准；遇到 write_failed / result_mismatch 必须立刻停下并报告，不得自动重试。" +
  "遇到 auth_required 请提示用户在浏览器里完成登录/认证后继续；" +
  "遇到 page_mismatch / element_not_found / result_mismatch 必须停下并报告，不得自行重试或猜测操作。"

/** 写工具输入 schema：与 data-model §3.2 / T005 `BrowserWritePayload` 逐字段对齐。 */
function writeToolDefinition(name: BrowserWriteTool, description: string): Tool {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        system: { type: "string", description: "site skill 的系统 id" },
        object: { type: "string", description: "对象描述（哪条记录/哪个表单）" },
        operation: { type: "string", enum: [...BROWSER_WRITE_OPERATIONS], description: "操作类型" },
        target: { type: "string", description: "页面元素 ref 或按钮 ref（桥执行用）" },
        changes: {
          type: "array",
          description: "字段级 diff（改前 → 改后）；无字段变更可为空数组",
          items: {
            type: "object",
            properties: {
              field: { type: "string" },
              before: { type: ["string", "null"] },
              after: { type: ["string", "null"] },
            },
            required: ["field", "before", "after"],
          },
        },
        basis: { type: "string", description: "变更来源依据（用户输入/页面数据/材料来源摘要）" },
        snapshotId: { type: ["string", "null"], description: "最近一次读取的 snapshotId（可选）" },
      },
      required: ["system", "object", "operation", "target", "changes", "basis"],
    },
  }
}

// 【保留的定制 · 同步上游时不要丢】028 T011：写工具清单追加在只读/可逆填写六个工具之后。
const TOOLS: readonly Tool[] = [
  {
    name: "open_page",
    description:
      "在用户已接入的浏览器里打开页面并返回 { url, title, snapshot } 结构化快照。" +
      "用户给的是 URL 或要求查看本机浏览器已打开的网页时，优先使用本工具，不要先用 webfetch。" +
      "任意网页用通用只读模式：只传 url、不传 system；配置了站点技能的内网业务系统传 system（url 可缺省取入口地址）。" +
      "只读/导航类，直接执行无需确认。失败时按返回的 code/message 停下，不得猜测页面状态或自行重试。",
    inputSchema: {
      type: "object",
      properties: {
        system: { type: "string", description: "site skill 的系统 id（内网业务系统必填；任意网页只读模式省略）" },
        url: { type: "string", description: "要打开的页面 URL（通用只读模式必填；配置 system 时可缺省取站点入口）" },
      },
    },
  },
  {
    name: "read_page",
    description:
      "读取当前页面的结构化快照（表单字段、表格、按钮、提示文本），不返回整页 HTML；通用网页只读模式下直接调用，可不传 system。" +
      "只读类，直接执行无需确认。快照超过上限会被裁剪并置 truncated/focusHint；" +
      "失败时按返回的 code/message 停下，不得猜测页面结构或自行重试。",
    inputSchema: {
      type: "object",
      properties: {
        focus: { type: "string", description: "希望聚焦的目标区域/表单（提示用）" },
        system: { type: "string", description: "site skill 的系统 id（可选；传入后中继下发站点技能识别字段）" },
      },
    },
  },
  {
    name: "read_table",
    description:
      "按页面表格 ref 分页读取行数据（headers / rows / rowCount / truncated）。" +
      "只读类，直接执行无需确认；翻页用 offset/limit。失败时按返回的 code/message 停下。",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "页面快照里的表格 ref" },
        offset: { type: "integer", description: "起始行偏移（从 0 开始）" },
        limit: { type: "integer", description: "最多返回行数（正整数）" },
        system: { type: "string", description: "site skill 的系统 id（可选；传入后中继下发站点技能识别字段）" },
      },
      required: ["ref"],
    },
  },
  {
    name: "fill_field",
    description:
      "在已定位的表单字段里填写/选择值（可逆填写），只 set value + input/change，不触发提交或 Enter。" +
      "可逆填写类，直接执行无需确认。失败时按返回的 code/message 停下，不得自行重试。",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "页面快照里的字段 ref" },
        value: { type: "string", description: "要填写的值（可为空串）" },
        system: { type: "string", description: "site skill 的系统 id（可选；传入后中继下发站点技能识别字段）" },
      },
      required: ["ref", "value"],
    },
  },
  {
    name: "click_navigation",
    description:
      "点击链接/标签页类导航元素（仅 navigate 类），可返回最新快照。" +
      "只读/导航类，直接执行无需确认；不得用于确认/提交/删除类按钮。失败时按返回的 code/message 停下。",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "页面快照里的导航元素 ref" },
        system: { type: "string", description: "site skill 的系统 id（可选；传入后中继下发站点技能识别字段）" },
      },
      required: ["ref"],
    },
  },
  {
    name: "screenshot",
    description:
      "仅在需要人判断（如验证码/页面疑难）时按需截取当前页面，返回 MCP image content。" +
      "不得作为每步输入；失败时按返回的 code/message 停下。",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "为什么需要人看截图" },
      },
      required: ["reason"],
    },
  },
  // 【保留的定制 · 同步上游时不要丢】028 T013：站点技能只读工具（本地文件读取，不派发桥）。
  {
    name: "list_systems",
    description:
      "列出可用的内网业务系统站点技能（返回 { systems: [{ id, name }] }）。只读类，直接执行无需确认；" +
      "不连接本机助手。不知道目标系统 id 时先调用。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_site_skill",
    description:
      "按系统 id 读取该系统站点技能原文（YAML frontmatter + 字段语义对照/流程/禁止事项/降级策略）。" +
      "只读类，直接执行无需确认；操作任何系统前必须先调用加载指引。非法 id、穿越或不存在返回结构化失败，" +
      "不得猜测字段或操作。",
    inputSchema: {
      type: "object",
      properties: {
        system: { type: "string", description: "site skill 的系统 id（[a-z0-9_-]+）" },
      },
      required: ["system"],
    },
  },
  // 【保留的定制 · 同步上游时不要丢】028 T011：4 个写工具（提交/保存/删除/确认按钮）。
  ...WRITE_MCP_TOOL_NAMES.map((name) => writeToolDefinition(name, WRITE_TOOL_DESCRIPTIONS[name])),
]

/** 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-021 / US6 AS6）：身份/会话门拒绝的安全结构化记录。 */
export interface BrowserGateRejectRecord {
  readonly event: "browser.gate.rejected"
  readonly reason: "identity_required" | "session_mismatch"
  /** 已通过身份门才填可信 userId；身份/目录校验失败一律 null（绝不把不可信 meta 当操作人）。 */
  readonly userId: string | null
  readonly sessionId: string | null
  readonly tool: string
}

export type BrowserGateRejectLogger = (record: BrowserGateRejectRecord) => void

/** 029 T011：可信身份 `userId` → 资产读者（部门查 `auth.user.dept`）；生产由中继层注入。 */
export type SiteSkillViewer = (userId: string) => AssetViewer | Promise<AssetViewer>

export interface BrowserMcpDeps {
  readonly hub: BrowserHub
  readonly workspaceRoot: string
  /** 快照上限 env 来源；缺省 `process.env`（每次调用现读 `snapshotMaxBytes`）。 */
  readonly env?: Record<string, string | undefined>
  /** 单次调用超时覆盖（测试用）；缺省读/填 30s、写 60s（contracts/bridge-protocol.md §3）。 */
  readonly timeoutMs?: number
  /** 未配对/绑定已撤销探测（可选）：返回 false 时在派发前以 `not_paired` 拒绝。 */
  readonly isPaired?: (userId: string) => boolean | Promise<boolean>
  /** 测试/上层可注入独立派发器；缺省按 hub 缓存一份（同一 hub 的多请求 server 共享）。 */
  readonly dispatcher?: BrowserCallDispatcher
  /**
   * 【保留的定制 · 同步上游时不要丢】028 T011：写工具执行结局审计（ok/failed，data-model §5）。
   * 缺省不写；生产由 `browser-relay-http.ts` 注入基于 `OpenhivePg` 的 `createBrowserWriteAudit`。
   * 写入失败只 warn，不影响工具结果。
   */
  readonly audit?: BrowserWriteAuditSink
  /**
   * 【保留的定制 · 同步上游时不要丢】029 T011：站点技能资产来源。`list_systems` / `get_site_skill` /
   * `_site_skill` 三处共用同一 resolver 与同一 viewer；缺省保持 legacy 文件读取（兼容 028 / 未配 PG 场景）。
   */
  readonly siteSkills?: SiteSkillSource
  /** 029 T011：可信身份门后的 `userId` → `AssetViewer`；缺省只带 `userId`、部门空串（仅全局/本人可读）。 */
  readonly siteSkillViewer?: SiteSkillViewer
  /**
   * 身份/会话/跨会话门拒绝记录器；缺省 console.warn（结构化对象、不含请求路径/页面正文/token）。
   * 不对无效/不可信 user id 写审计（避免冒充操作人）；仅安全日志记录。
   */
  readonly log?: BrowserGateRejectLogger
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 桥侧接受的站点技能内部参数名（与 `packages/browser-bridge` 的 SITE_SKILL_ARG 一致）。 */
const SITE_SKILL_ARG = "_site_skill"

function safeToolLabel(toolName: unknown): string {
  if (typeof toolName !== "string") return "<unknown>"
  const trimmed = toolName.trim()
  if (trimmed === "") return "<unknown>"
  return trimmed.slice(0, 64)
}

/** 安全结构化记录一次门拒绝：logger 抛错不影响拒绝结果；不记录任何原始 `_meta`/目录路径。 */
function recordGateReject(
  deps: BrowserMcpDeps,
  record: {
    readonly reason: BrowserGateRejectRecord["reason"]
    readonly userId: string | null
    readonly sessionId: string | null
    readonly tool: unknown
  },
): void {
  const event: BrowserGateRejectRecord = {
    event: "browser.gate.rejected",
    reason: record.reason,
    userId: record.userId,
    sessionId: record.sessionId,
    tool: safeToolLabel(record.tool),
  }
  try {
    const logger = deps.log ?? ((item: BrowserGateRejectRecord) => console.warn("[openhive-browser] 调用被拒绝", item))
    logger(event)
  } catch {
    // 记录失败不改变拒绝结果。
  }
}

/** 中继随 `open_page`/写工具下发给桥的站点技能字段子集（不含正文/凭据）。 */
interface DispatchedSiteSkill {
  readonly entry_urls: readonly string[]
  readonly page_fingerprint: readonly string[]
  readonly auth_signals: readonly string[]
  readonly forbidden: readonly string[]
  readonly writes: readonly string[]
}

/** 以身份门后的可信 `userId` 构造站点技能读者；部门由注入的 viewer 解析器查 `auth.user.dept`。 */
async function siteSkillViewerOf(deps: BrowserMcpDeps, userId: string): Promise<AssetViewer> {
  if (deps.siteSkillViewer === undefined) return { userId, department: "" }
  return await deps.siteSkillViewer(userId)
}

/**
 * 从服务端站点技能来源读取并构造下发给桥的识别字段。
 * 技能缺失/非法时显式告警并按「无技能」继续派发（fail-open，由桥侧本地技能/通用启发式兜底），
 * 不因技能文件问题阻断普通页面工具；行为口径见 delivery.md 缺口表与契约。
 *
 * 029 T011：注入 `siteSkills` 时使用资产 resolver（与 `list_systems` / `get_site_skill` 同一来源与
 * viewer）；未注入时保持 legacy 文件读取。解析/读取异常同样 fail-open。
 */
async function dispatchedSiteSkill(
  system: string,
  env: Record<string, string | undefined>,
  deps: BrowserMcpDeps,
  userId: string,
): Promise<DispatchedSiteSkill | undefined> {
  try {
    const loaded =
      deps.siteSkills === undefined
        ? loadSiteSkillDocument(system, env)
        : await deps.siteSkills.loadSiteSkillDocument(await siteSkillViewerOf(deps, userId), system)
    if (!loaded.ok) {
      console.warn("[openhive-browser] 服务端站点技能不可用，按无技能派发到桥", {
        system,
        code: loaded.code,
      })
      return undefined
    }
    return {
      entry_urls: [...loaded.skill.entry_urls],
      page_fingerprint: [...loaded.skill.page_fingerprint],
      auth_signals: [...loaded.skill.auth_signals],
      forbidden: [...loaded.skill.forbidden],
      writes: [...loaded.skill.writes],
    }
  } catch (error) {
    console.warn("[openhive-browser] 服务端站点技能读取异常，按无技能派发到桥", {
      system,
      error: error instanceof Error ? error.name : typeof error,
    })
    return undefined
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function scalarString(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

// ---------------------------------------------------------------------------
// 快照结构化校验与受信侧裁剪（data-model §3.1 / bridge-protocol §6）
// ---------------------------------------------------------------------------

/**
 * 桥可控的提示/外层字段上限（字节）。
 *
 * 中继不能假设桥自觉把 `focusHint`、表单名、外层 `url/title` 限制在合理长度：
 * 这些都计入 `snapshotMaxBytes` 总预算，超长时截断为短提示，绝不透传原始大字符串。
 */
const FOCUS_HINT_MAX_BYTES = 120
const FOCUS_HINT_LABEL_MAX_BYTES = 32
const DEFAULT_FOCUS_HINT_FALLBACK = "请聚焦页面目标区域后重试"
const OPEN_PAGE_URL_MAX_BYTES = 256
const OPEN_PAGE_TITLE_MAX_BYTES = 128
/** 为快照本身预留的预算（外层 url/title 的分配不能把快照挤到 0）。 */
const OPEN_PAGE_SNAPSHOT_RESERVE_BYTES = 400
/** `{"ok":true,"snapshot":` + 结尾 `}` 的包装字节数（嵌套快照结果）。 */
const CLICK_NAVIGATION_WRAPPER_OVERHEAD = Buffer.byteLength('{"ok":true,"snapshot":', "utf8") + 1
const FILL_REF_MAX_BYTES = 256

/** 按 UTF-8 字节上限截断文本（超出时保留前缀并加 `…`；不切断多字节字符）。 */
function boundText(value: string, maxBytes: number): string {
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

interface SnapshotForm {
  ref: string
  name?: string
  fields: Array<Record<string, unknown>>
}

interface SnapshotTable {
  ref: string
  caption?: string
  headers: string[]
  rows: string[][]
  rowCount: number
  truncated: boolean
}

interface SnapshotButton {
  ref: string
  label: string
  kind: "navigate" | "write" | "unknown"
}

interface Snapshot {
  snapshotId: string
  url: string
  title: string
  forms: SnapshotForm[]
  tables: SnapshotTable[]
  buttons: SnapshotButton[]
  notices: string[]
  truncated: boolean
  focusHint: string | null
  bytes: number
}

const FIELD_TYPES: ReadonlySet<string> = new Set([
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

function fieldTypeOf(raw: unknown): string {
  if (typeof raw !== "string") return "unknown"
  const normalized = raw.trim().toLowerCase()
  return FIELD_TYPES.has(normalized) ? normalized : "unknown"
}

function sanitizeField(raw: Record<string, unknown>): Record<string, unknown> {
  const type = fieldTypeOf(raw.type)
  // 密码类字段值恒为空串（data-model §3.1）：未知类型也可能是密码框，一律清空，不依赖桥自觉。
  const clearValue = type === "password" || type === "unknown"
  return {
    ref: stringOf(raw.ref),
    label: stringOf(raw.label),
    type,
    value: clearValue ? "" : scalarString(raw.value),
    readonly: raw.readonly === true,
    required: raw.required === true,
  }
}

function sanitizeForm(raw: Record<string, unknown>): SnapshotForm {
  const fields = Array.isArray(raw.fields) ? raw.fields.filter(isRecord).map(sanitizeField) : []
  return {
    ref: stringOf(raw.ref),
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    fields,
  }
}

function sanitizeTable(raw: Record<string, unknown>): SnapshotTable {
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map((row) => (Array.isArray(row) ? row.map(scalarString) : []))
    : []
  const rowCount =
    typeof raw.rowCount === "number" && Number.isFinite(raw.rowCount) && raw.rowCount >= 0
      ? Math.floor(raw.rowCount)
      : rows.length
  return {
    ref: stringOf(raw.ref),
    ...(typeof raw.caption === "string" ? { caption: raw.caption } : {}),
    headers: Array.isArray(raw.headers) ? raw.headers.map(scalarString) : [],
    rows,
    rowCount,
    truncated: raw.truncated === true,
  }
}

function sanitizeButton(raw: Record<string, unknown>): SnapshotButton {
  const kind = raw.kind === "navigate" ? "navigate" : raw.kind === "write" ? "write" : "unknown"
  return { ref: stringOf(raw.ref), label: stringOf(raw.label), kind }
}

function sanitizeSnapshot(raw: unknown): Snapshot {
  if (!isRecord(raw)) throw new BrowserToolFailure("browser_unavailable", "本机助手返回的页面快照格式无效")
  const forms = Array.isArray(raw.forms) ? raw.forms.filter(isRecord).map(sanitizeForm) : []
  const tables = Array.isArray(raw.tables) ? raw.tables.filter(isRecord).map(sanitizeTable) : []
  const buttons = Array.isArray(raw.buttons) ? raw.buttons.filter(isRecord).map(sanitizeButton) : []
  const notices = Array.isArray(raw.notices)
    ? raw.notices.filter((item): item is string => typeof item === "string")
    : []
  const snapshotId =
    typeof raw.snapshotId === "string" && raw.snapshotId.trim() !== ""
      ? raw.snapshotId
      : `snap_${randomBytes(8).toString("hex")}`
  const rawFocusHint = typeof raw.focusHint === "string" ? raw.focusHint : ""
  const focusHint = rawFocusHint.trim() !== "" ? boundText(rawFocusHint, FOCUS_HINT_MAX_BYTES) : null
  const focusHintTruncated = rawFocusHint.trim() !== "" && Buffer.byteLength(rawFocusHint, "utf8") > FOCUS_HINT_MAX_BYTES
  return {
    snapshotId,
    url: stringOf(raw.url),
    title: stringOf(raw.title),
    forms,
    tables,
    buttons,
    notices,
    // 截断 focusHint 也属于裁剪（快照原本超限），据实置 truncated。
    truncated: raw.truncated === true || focusHintTruncated,
    focusHint,
    bytes: 0,
  }
}

/**
 * 写入自指 `bytes` 字段并返回序列化大小（含外层包装开销 `wrapperOverhead`）。
 * `bytes` 的十进制位数可能变化，迭代到稳定（最多 4 次；字节数远小于 10^6）。
 */
function sealSnapshot(
  snapshot: Snapshot,
  wrapperOverhead: number,
): { snapshot: Snapshot; snapshotBytes: number; totalBytes: number } {
  let guess = 0
  let sealed: Snapshot = { ...snapshot, bytes: guess }
  for (let index = 0; index < 4; index += 1) {
    const size = Buffer.byteLength(JSON.stringify(sealed), "utf8")
    if (size === guess) {
      return { snapshot: sealed, snapshotBytes: size, totalBytes: size + wrapperOverhead }
    }
    guess = size
    sealed = { ...snapshot, bytes: guess }
  }
  const size = Buffer.byteLength(JSON.stringify(sealed), "utf8")
  return { snapshot: sealed, snapshotBytes: size, totalBytes: size + wrapperOverhead }
}

function snapshotFits(snapshot: Snapshot, maxBytes: number, wrapperOverhead: number): boolean {
  return sealSnapshot(snapshot, wrapperOverhead).totalBytes <= maxBytes
}

function defaultFocusHint(snapshot: Snapshot): string {
  const form = snapshot.forms[0]
  if (form !== undefined) {
    const rawLabel = form.name !== undefined && form.name.trim() !== "" ? form.name : form.ref
    const label = boundText(rawLabel, FOCUS_HINT_LABEL_MAX_BYTES).trim()
    return boundText(`请聚焦表单「${label !== "" ? label : "表单"}」查看字段`, FOCUS_HINT_MAX_BYTES)
  }
  const table = snapshot.tables[0]
  if (table !== undefined) {
    const rawLabel =
      table.caption !== undefined && table.caption.trim() !== "" ? table.caption : table.ref
    const label = boundText(rawLabel, FOCUS_HINT_LABEL_MAX_BYTES).trim()
    return boundText(`请聚焦表格「${label !== "" ? label : "表格"}」并用 read_table 分页读取`, FOCUS_HINT_MAX_BYTES)
  }
  return DEFAULT_FOCUS_HINT_FALLBACK
}

/**
 * 受信侧二次裁剪（data-model §3.1 / bridge-protocol §6）：
 * 先保留表单字段与提示文本，再从尾部按剩余预算保留表格前 N 行；仍超限时依次从尾部丢弃
 * 表格 / 按钮 / 表单字段 / 提示文本与标题 URL 兜底，最终置 `truncated: true` 与 `focusHint`。
 */
function trimSnapshot(raw: unknown, maxBytes: number, wrapperOverhead: number): Snapshot {
  const snapshot = sanitizeSnapshot(raw)
  if (snapshot.truncated && snapshot.focusHint === null) snapshot.focusHint = defaultFocusHint(snapshot)
  if (snapshotFits(snapshot, maxBytes, wrapperOverhead)) {
    return sealSnapshot(snapshot, wrapperOverhead).snapshot
  }

  snapshot.truncated = true
  if (snapshot.focusHint === null) snapshot.focusHint = defaultFocusHint(snapshot)
  const fits = () => snapshotFits(snapshot, maxBytes, wrapperOverhead)

  let guard = 0
  while (!fits()) {
    guard += 1
    if (guard > 10_000) break

    const lastTable = snapshot.tables[snapshot.tables.length - 1]
    if (lastTable !== undefined) {
      if (lastTable.rows.length > 0) {
        // 二分找「能放下的最长行前缀」：避免超大表格逐行重试成 O(N²)。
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
      snapshot.tables.pop()
      continue
    }
    if (snapshot.buttons.length > 0) {
      snapshot.buttons.pop()
      continue
    }
    const lastForm = snapshot.forms[snapshot.forms.length - 1]
    if (lastForm !== undefined) {
      if (lastForm.fields.length > 0) {
        lastForm.fields.pop()
        continue
      }
      snapshot.forms.pop()
      continue
    }
    if (snapshot.notices.length > 0) {
      snapshot.notices.pop()
      continue
    }
    if (snapshot.title !== "") {
      snapshot.title = ""
      continue
    }
    if (snapshot.url !== "") {
      snapshot.url = ""
      continue
    }
    if (snapshot.snapshotId !== "") {
      snapshot.snapshotId = ""
      continue
    }
    if (snapshot.focusHint !== null && snapshot.focusHint !== DEFAULT_FOCUS_HINT_FALLBACK) {
      // 极端小上限下最后兜底：提示退回最短固定文案，保证总字节数仍 ≤ 上限。
      snapshot.focusHint = DEFAULT_FOCUS_HINT_FALLBACK
      continue
    }
    break
  }

  return sealSnapshot(snapshot, wrapperOverhead).snapshot
}

// ---------------------------------------------------------------------------
// 入参校验与结果构造
// ---------------------------------------------------------------------------

class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ToolArgumentError"
  }
}

class BrowserToolFailure extends Error {
  constructor(
    readonly code: BrowserMcpErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "BrowserToolFailure"
  }
}

function fallbackMessage(code: BrowserMcpErrorCode): string {
  if (isBrowserErrorCode(code)) return BROWSER_ERROR_MESSAGES[code]
  if (code === "identity_required") return "缺少或非法的调用身份"
  if (code === "site_skill_not_found") return "未找到系统站点技能"
  if (code === "site_skill_invalid") return "站点技能格式不合法"
  return "未知工具"
}

interface FailureAttachments {
  readonly snapshot?: unknown
  readonly screenshot?: { readonly mimeType: string; readonly data: string }
  readonly screenshotOmitted?: boolean
}

const FAILURE_ATTACHMENT_CODES: ReadonlySet<string> = new Set(["page_mismatch", "element_not_found", "auth_required"])

/**
 * 构造失败结果（`isError: true`）；FR-015 允许对 page_mismatch / element_not_found / auth_required
 * 附带受信侧有界快照摘要与截图：
 * - 快照按 `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES` 二次裁剪（超限按同一规则截断并置 truncated/focusHint）；
 * - 截图仅在 `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES` 内透传，否则省略并置 `screenshotOmitted: true`。
 */
function failureResult(
  code: BrowserMcpErrorCode,
  message?: string,
  attachments?: FailureAttachments,
  env: Record<string, string | undefined> = process.env,
): CallToolResult {
  const text = message !== undefined && message.trim() !== "" ? message : fallbackMessage(code)
  const base: Record<string, unknown> = { ok: false, code, message: text }
  if (attachments !== undefined && FAILURE_ATTACHMENT_CODES.has(code)) {
    if (attachments.snapshot !== undefined) {
      try {
        const prefix = `${JSON.stringify(base).slice(0, -1)},"snapshot":`
        const overhead = Buffer.byteLength(prefix, "utf8") + 1
        const snapshot = trimSnapshot(attachments.snapshot, snapshotMaxBytes(env), overhead)
        base.snapshot = snapshot
        recordSnapshotBytes(snapshot.bytes)
      } catch {
        // 畸形快照不影响结构化失败本身。
      }
    }
    const shot = attachments.screenshot
    // fix wave2：auth_required 只允许快照摘要；受信侧二次强制丢弃截图与省略标记（防绕过中继的伪造附件）。
    if (code !== "auth_required") {
      if (
        shot !== undefined &&
        /^image\/[a-z0-9.+-]{1,64}$/.test(shot.mimeType.trim().toLowerCase()) &&
        shot.data.trim() !== ""
      ) {
        if (Buffer.byteLength(shot.data, "utf8") <= screenshotMaxBytes(env)) {
          base.screenshot = { mimeType: shot.mimeType.trim().toLowerCase(), data: shot.data }
        } else {
          base.screenshotOmitted = true
        }
      } else if (attachments.screenshotOmitted === true) {
        base.screenshotOmitted = true
      }
    }
  }
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(base) }],
  }
}

function textResult(result: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result) }] }
}

function textContentOf(result: CallToolResult): string | undefined {
  for (const item of result.content) {
    if (item.type === "text") return item.text
  }
  return undefined
}

function assertOnlyKeys(raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new ToolArgumentError(`不认识的参数：${key}；可用参数：${allowed.join("、")}`)
  }
}

function requiredNonEmptyString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key]
  if (typeof value !== "string") throw new ToolArgumentError(`参数「${key}」必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw new ToolArgumentError(`参数「${key}」不能为空`)
  return trimmed
}

function optionalNonEmptyString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new ToolArgumentError(`参数「${key}」必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === "") throw new ToolArgumentError(`参数「${key}」不能为空`)
  return trimmed
}

function optionalInteger(raw: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value)) throw new ToolArgumentError(`参数「${key}」必须是整数`)
  if (value < min) throw new ToolArgumentError(`参数「${key}」必须是不小于 ${min} 的整数`)
  return value
}

function isReadFillMcpTool(name: string): name is ReadFillMcpTool {
  return (READ_FILL_MCP_TOOL_NAMES as readonly string[]).includes(name)
}

/** 写工具短名判定：注册清单包含且 T001 `isWriteTool` 认可（防两份名单漂移）。 */
function isWriteMcpTool(name: string): name is BrowserWriteTool {
  return (WRITE_MCP_TOOL_NAMES as readonly string[]).includes(name) && isWriteTool(name)
}

function optionalSkillSystem(raw: Record<string, unknown>): string | undefined {
  const value = optionalNonEmptyString(raw, "system")
  if (value === undefined) return undefined
  if (!isValidSiteSkillId(value)) {
    throw new ToolArgumentError("参数「system」只允许小写字母、数字、下划线和连字符")
  }
  return value
}

function normalizeWriteArgs(rawArgs: unknown): BrowserWritePayload {
  try {
    const payload = normalizeWritePayload(rawArgs)
    if (!isValidSiteSkillId(payload.system)) {
      throw new ToolArgumentError("写工具参数 system 只允许小写字母、数字、下划线和连字符")
    }
    return payload
  } catch (error) {
    if (error instanceof ToolArgumentError) throw error
    throw new ToolArgumentError(error instanceof Error ? error.message : "写工具参数不合法")
  }
}

function normalizeArgs(tool: ReadFillMcpTool, rawArgs: unknown): Record<string, unknown> {
  if (!isRecord(rawArgs)) throw new ToolArgumentError("工具参数必须是对象")
  switch (tool) {
    case "open_page": {
      assertOnlyKeys(rawArgs, ["system", "url"])
      const system = optionalSkillSystem(rawArgs)
      const url = optionalNonEmptyString(rawArgs, "url")
      if (system === undefined && url === undefined) {
        throw new ToolArgumentError("缺少页面地址：通用网页请提供 url；内网业务系统请提供 system")
      }
      if (url !== undefined && !isHttpUrl(url)) {
        throw new ToolArgumentError("参数「url」只允许 http/https 链接")
      }
      return {
        ...(system === undefined ? {} : { system }),
        ...(url === undefined ? {} : { url }),
      }
    }
    case "read_page": {
      assertOnlyKeys(rawArgs, ["focus", "system"])
      const focus = optionalNonEmptyString(rawArgs, "focus")
      const system = optionalSkillSystem(rawArgs)
      return {
        ...(focus === undefined ? {} : { focus }),
        ...(system === undefined ? {} : { system }),
      }
    }
    case "read_table": {
      assertOnlyKeys(rawArgs, ["ref", "offset", "limit", "system"])
      const ref = requiredNonEmptyString(rawArgs, "ref")
      const offset = optionalInteger(rawArgs, "offset", 0)
      const limit = optionalInteger(rawArgs, "limit", 1)
      const system = optionalSkillSystem(rawArgs)
      return {
        ref,
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
        ...(system === undefined ? {} : { system }),
      }
    }
    case "fill_field": {
      assertOnlyKeys(rawArgs, ["ref", "value", "system"])
      const ref = requiredNonEmptyString(rawArgs, "ref")
      const value = rawArgs.value
      if (typeof value !== "string") throw new ToolArgumentError("参数「value」必须是字符串")
      const system = optionalSkillSystem(rawArgs)
      return { ref, value, ...(system === undefined ? {} : { system }) }
    }
    case "click_navigation": {
      assertOnlyKeys(rawArgs, ["ref", "system"])
      const ref = requiredNonEmptyString(rawArgs, "ref")
      const system = optionalSkillSystem(rawArgs)
      return { ref, ...(system === undefined ? {} : { system }) }
    }
    case "screenshot": {
      assertOnlyKeys(rawArgs, ["reason"])
      return { reason: requiredNonEmptyString(rawArgs, "reason") }
    }
    case "list_systems": {
      assertOnlyKeys(rawArgs, [])
      return {}
    }
    case "get_site_skill": {
      assertOnlyKeys(rawArgs, ["system"])
      return { system: requiredNonEmptyString(rawArgs, "system") }
    }
    default:
      throw new ToolArgumentError(`未处理的工具：${String(tool)}`)
  }
}

/** `{ ok: true, ...snapshot }` 相对 `snapshot` 多出的固定前缀字节数（`"ok":true,`）。 */
const READ_PAGE_WRAPPER_OVERHEAD = Buffer.byteLength('"ok":true,', "utf8")

/** open_page 外层 url/title 的字节预算：按总上限分配，给快照留固定余量。 */
function openPageOuterFieldCaps(maxBytes: number): { urlBytes: number; titleBytes: number } {
  const available = Math.max(0, maxBytes - OPEN_PAGE_SNAPSHOT_RESERVE_BYTES)
  return {
    urlBytes: Math.min(OPEN_PAGE_URL_MAX_BYTES, Math.floor(available * 0.6)),
    titleBytes: Math.min(OPEN_PAGE_TITLE_MAX_BYTES, Math.floor(available * 0.4)),
  }
}

/** open_page 结果包装（`{"ok":true,"url":…,"title":…,"snapshot":` + 结尾 `}`）的精确字节开销。 */
function openPageWrapperOverhead(url: string, title: string): number {
  const prefix = `{"ok":true,"url":${JSON.stringify(url)},"title":${JSON.stringify(title)},"snapshot":`
  return Buffer.byteLength(prefix, "utf8") + 1
}

function pickOuterText(primary: unknown, fallback: unknown): string {
  if (typeof primary === "string" && primary.trim() !== "") return primary
  if (typeof fallback === "string") return fallback
  return ""
}

function buildSuccessResult(
  tool: ReadFillMcpTool,
  data: unknown,
  args: Record<string, unknown>,
  maxBytes: number,
  screenshotCap: number,
): CallToolResult {
  switch (tool) {
    case "open_page": {
      if (!isRecord(data)) throw new BrowserToolFailure("browser_unavailable", "本机助手返回的打开页面结果格式无效")
      if (!isRecord(data.snapshot)) throw new BrowserToolFailure("browser_unavailable", "本机助手未返回页面快照")
      // 外层 url/title 也是桥可控字段：先按总上限分配并截断，再把精确包装开销交给快照裁剪。
      const caps = openPageOuterFieldCaps(maxBytes)
      const url = boundText(pickOuterText(data.url, data.snapshot.url), caps.urlBytes)
      const title = boundText(pickOuterText(data.title, data.snapshot.title), caps.titleBytes)
      const snapshot = trimSnapshot(data.snapshot, maxBytes, openPageWrapperOverhead(url, title))
      // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：单次快照字节计数。
      recordSnapshotBytes(snapshot.bytes)
      return textResult({ ok: true, url, title, snapshot })
    }
    case "read_page": {
      const snapshot = trimSnapshot(data, maxBytes, READ_PAGE_WRAPPER_OVERHEAD)
      // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：单次快照字节计数。
      recordSnapshotBytes(snapshot.bytes)
      return textResult({ ok: true, ...snapshot })
    }
    case "read_table": {
      if (!isRecord(data) || !Array.isArray(data.headers) || !Array.isArray(data.rows)) {
        throw new BrowserToolFailure("browser_unavailable", "本机助手返回的表格结果格式无效")
      }
      const headers = data.headers.map(scalarString)
      const allRows = data.rows.map((row) => (Array.isArray(row) ? row.map(scalarString) : []))
      const rowCount =
        typeof data.rowCount === "number" && Number.isFinite(data.rowCount) && data.rowCount >= 0
          ? Math.floor(data.rowCount)
          : allRows.length
      let truncated = data.truncated === true
      const serializedBytes = (rows: string[][]) =>
        Buffer.byteLength(JSON.stringify({ ok: true, headers, rows, rowCount, truncated }), "utf8")
      let rows = allRows
      if (serializedBytes(rows) > maxBytes) {
        truncated = true
        let best = 0
        let low = 0
        let high = allRows.length - 1
        while (low <= high) {
          const mid = Math.floor((low + high) / 2)
          if (serializedBytes(allRows.slice(0, mid)) <= maxBytes) {
            best = mid
            low = mid + 1
          } else {
            high = mid - 1
          }
        }
        rows = allRows.slice(0, best)
        if (serializedBytes(rows) > maxBytes) {
          throw new BrowserToolFailure("snapshot_limited", "表格结果超过大小上限，请缩小 limit 后重试。")
        }
      }
      return textResult({ ok: true, headers, rows, rowCount, truncated })
    }
    case "fill_field": {
      const rawRef = isRecord(data) && typeof data.ref === "string" && data.ref !== "" ? data.ref : stringOf(args.ref)
      const baseBytes = Buffer.byteLength(JSON.stringify({ ok: true, ref: "" }), "utf8")
      const ref = boundText(rawRef, Math.min(FILL_REF_MAX_BYTES, Math.max(0, maxBytes - baseBytes)))
      return textResult({ ok: true, ref })
    }
    case "click_navigation": {
      if (data !== undefined && data !== null && !isRecord(data)) {
        throw new BrowserToolFailure("browser_unavailable", "本机助手返回的导航结果格式无效")
      }
      const record = isRecord(data) ? data : {}
      if (record.snapshot === undefined || record.snapshot === null) return textResult({ ok: true })
      const snapshot = trimSnapshot(record.snapshot, maxBytes, CLICK_NAVIGATION_WRAPPER_OVERHEAD)
      // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：单次快照字节计数。
      recordSnapshotBytes(snapshot.bytes)
      return textResult({ ok: true, snapshot })
    }
    case "screenshot": {
      if (!isRecord(data)) throw new BrowserToolFailure("browser_unavailable", "本机助手返回的截图结果格式无效")
      const mimeType = typeof data.mimeType === "string" ? data.mimeType.trim().toLowerCase() : ""
      const imageData = typeof data.data === "string" ? data.data : ""
      if (!/^image\/[a-z0-9.+-]{1,64}$/.test(mimeType) || imageData.trim() === "") {
        throw new BrowserToolFailure("browser_unavailable", "本机助手未返回有效的截图数据")
      }
      if (Buffer.byteLength(imageData, "utf8") > screenshotCap) {
        throw new BrowserToolFailure("snapshot_limited", "截图超过大小上限，请缩小范围后重试。")
      }
      return {
        content: [
          { type: "image", data: imageData, mimeType },
          { type: "text", text: JSON.stringify({ ok: true, mimeType }) },
        ],
      }
    }
    default:
      throw new BrowserToolFailure("browser_unavailable", `未处理的工具：${JSON.stringify(tool)}`)
  }
}

// ---------------------------------------------------------------------------
// T011 · 写工具回读校验、结果构造与执行审计
// ---------------------------------------------------------------------------

/** 桥 `data.verification` 的受信侧规范化形状（contracts/bridge-protocol.md §4）。 */
interface WriteVerification {
  status: "ok"
  evidence: string
  snapshotId: string
}

/**
 * 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-012）：写成功结果的确定性摘要。
 * 由中继用「已校验 payload + 已验证回读」重建，不信任桥/模型的自由文本。
 */
interface WriteSummary {
  system: string
  object: string
  operation: BrowserWritePayload["operation"]
  target: string
  verification: "ok"
  evidence: string
  snapshotId: string
}

const WRITE_EVIDENCE_MAX_BYTES = 512
const WRITE_SNAPSHOT_ID_MAX_BYTES = 128
const WRITE_SUMMARY_SYSTEM_MAX_BYTES = 128
const WRITE_SUMMARY_OBJECT_MAX_BYTES = 256
const WRITE_SUMMARY_TARGET_MAX_BYTES = 128

/** 回读不符统一用契约 §7 固定文案（同桥返回 `result_mismatch` 的文案）。 */
function writeMismatch(): BrowserToolFailure {
  return new BrowserToolFailure("result_mismatch", BROWSER_ERROR_MESSAGES.result_mismatch)
}

/**
 * 校验桥回读证明：`data.verification` 必须是 `{ status: "ok", evidence, snapshotId }`。
 *
 * 桥自报 `status !== "ok"`、缺字段、空证据或非字符串一律按回读不符（`result_mismatch`）处理——
 * 中继不信任桥只说"成功了"，必须有可追溯的回读证据（FR-012 / FR-013）。
 */
function sanitizeWriteVerification(data: Record<string, unknown>): WriteVerification {
  const raw = data.verification
  if (!isRecord(raw) || raw.status !== "ok") throw writeMismatch()
  const evidence = typeof raw.evidence === "string" ? raw.evidence.trim() : ""
  const snapshotId = typeof raw.snapshotId === "string" ? raw.snapshotId.trim() : ""
  if (evidence === "" || snapshotId === "") throw writeMismatch()
  return {
    status: "ok",
    evidence: boundText(evidence, WRITE_EVIDENCE_MAX_BYTES),
    snapshotId: boundText(snapshotId, WRITE_SNAPSHOT_ID_MAX_BYTES),
  }
}

function writeSummaryOf(payload: BrowserWritePayload, verification: WriteVerification): WriteSummary {
  return {
    system: boundText(payload.system, WRITE_SUMMARY_SYSTEM_MAX_BYTES),
    object: boundText(payload.object, WRITE_SUMMARY_OBJECT_MAX_BYTES),
    operation: payload.operation,
    target: boundText(payload.target, WRITE_SUMMARY_TARGET_MAX_BYTES),
    verification: "ok",
    evidence: verification.evidence,
    snapshotId: verification.snapshotId,
  }
}

interface WriteResultParts {
  readonly summary: WriteSummary
  readonly verification: WriteVerification
}

/** 与最终 `textResult({ ok: true, summary, verification, snapshot? })` 完全同序的字节数。 */
function writeResultBytes(parts: WriteResultParts, withSnapshot: boolean): number {
  const json = JSON.stringify({ ok: true, summary: parts.summary, verification: parts.verification })
  if (!withSnapshot) return Buffer.byteLength(json, "utf8")
  return Buffer.byteLength(`${json.slice(0, -1)},"snapshot":`, "utf8") + 1
}

/**
 * 把 summary/verification 压进给定预算：优先裁 summary 的长文本字段，再清空 evidence/snapshotId。
 * 至少保留系统/操作类型/verification 状态，保证「做了什么 + 结果」的确定性骨架。
 */
function fitWriteResult(payload: BrowserWritePayload, verification: WriteVerification, withSnapshot: boolean, maxBytes: number): WriteResultParts {
  const full = writeSummaryOf(payload, verification)
  const minimalVerification: WriteVerification = { status: "ok", evidence: "", snapshotId: "" }
  const candidates: WriteResultParts[] = [
    { summary: full, verification },
    { summary: { ...full, object: "", target: "" }, verification },
    { summary: { ...full, object: "", target: "", system: "", evidence: "" }, verification: { ...verification, evidence: "" } },
    { summary: { ...full, object: "", target: "", system: "", evidence: "", snapshotId: "" }, verification: minimalVerification },
  ]
  for (const candidate of candidates) {
    if (writeResultBytes(candidate, withSnapshot) <= maxBytes) return candidate
  }
  return candidates[candidates.length - 1]!
}

/**
 * 写工具成功结果：`{ ok: true, summary, verification, snapshot? }`。
 *
 * - 只输出白名单字段（不把桥 data 的未知字段/桥自带 summary 透传给模型）——summary 由
 *   服务端用已校验 payload + 回读 verification 重建，确定性回答「做了什么 + 结果是什么」；
 * - `snapshot` 可选：存在时与读工具同一套 `trimSnapshot` 受信侧二次裁剪，包装开销按实际
 *   summary + verification 精确计入；超限时置 `truncated: true` 与 `focusHint`；
 * - 上限极小到连 summary/verification 都放不下时放弃可选 snapshot，不把已完成的写操作改判为失败。
 */
function buildWriteSuccessResult(data: unknown, maxBytes: number, payload: BrowserWritePayload): CallToolResult {
  if (!isRecord(data)) throw writeMismatch()
  if (data.ok === false) throw writeMismatch()
  const verification = sanitizeWriteVerification(data)
  const hasSnapshot = data.snapshot !== undefined && data.snapshot !== null
  if (!hasSnapshot) {
    const fitted = fitWriteResult(payload, verification, false, maxBytes)
    return textResult({ ok: true, summary: fitted.summary, verification: fitted.verification })
  }

  const fitted = fitWriteResult(payload, verification, true, maxBytes)
  const overhead = writeResultBytes(fitted, true)
  if (overhead >= maxBytes) {
    const withoutSnapshot = fitWriteResult(payload, verification, false, maxBytes)
    return textResult({ ok: true, summary: withoutSnapshot.summary, verification: withoutSnapshot.verification })
  }
  // 可选 snapshot 畸形时丢弃快照、保留已完成的 summary/verification（不能把成功写操作改判为失败）。
  const discardSnapshot = (): CallToolResult => {
    const withoutSnapshot = fitWriteResult(payload, verification, false, maxBytes)
    return textResult({ ok: true, summary: withoutSnapshot.summary, verification: withoutSnapshot.verification })
  }
  if (
    !isRecord(data.snapshot) ||
    !Array.isArray(data.snapshot.forms) ||
    !Array.isArray(data.snapshot.tables) ||
    !Array.isArray(data.snapshot.buttons) ||
    !Array.isArray(data.snapshot.notices)
  ) {
    console.warn("[openhive-browser] 写工具返回的可选快照畸形，已丢弃快照并保留 verification")
    return discardSnapshot()
  }
  let snapshot: Snapshot
  try {
    snapshot = trimSnapshot(data.snapshot, maxBytes, overhead)
  } catch (error) {
    if (error instanceof BrowserToolFailure) {
      console.warn("[openhive-browser] 写工具返回的可选快照畸形，已丢弃快照并保留 verification")
      return discardSnapshot()
    }
    throw error
  }
  // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：单次快照字节计数。
  recordSnapshotBytes(snapshot.bytes)
  return textResult({ ok: true, summary: fitted.summary, verification: fitted.verification, snapshot })
}

async function recordWriteAudit(
  sink: BrowserWriteAuditSink | undefined,
  record: BrowserWriteAuditRecord,
): Promise<void> {
  if (sink === undefined) return
  try {
    await sink(record)
  } catch (error) {
    console.warn("[openhive-audit] 浏览器写操作审计写入失败", { error })
  }
}

interface WriteCallContext {
  readonly tool: BrowserWriteTool
  readonly payload: BrowserWritePayload
  readonly userId: string
  readonly sessionId: string
  readonly deps: BrowserMcpDeps
  readonly dispatcher: BrowserCallDispatcher
  readonly maxBytes: number
  /** 服务端站点技能识别字段（随派发参数下发桥；不进 payload/审计）。 */
  readonly siteSkill?: DispatchedSiteSkill
  /** 通过未配对等门禁后包住实际执行（含派发/回读/审计）以记录一次任务步数。 */
  readonly wrapStep?: (operation: () => Promise<CallToolResult>) => Promise<CallToolResult>
}

/**
 * 写工具执行：身份/会话/参数门已在调用方完成；本函数做未配对门 → 派发桥 → 回读校验 → 审计。
 *
 * **不自动重试**：每次工具调用只调用一次 `dispatcher.call`（FR-013 / 不变量 #7）；
 * 失败与回读不符都写 `browser.write` / `failed`（附 `code`），成功写 `ok`。
 */
async function executeWriteCall(ctx: WriteCallContext): Promise<CallToolResult> {
  const { tool, payload, userId, sessionId, deps, dispatcher, maxBytes } = ctx
  const audit = deps.audit
  const failed = async (
    code: BrowserErrorCode,
    message?: string,
    attachments?: FailureAttachments,
  ): Promise<CallToolResult> => {
    await recordWriteAudit(audit, { userId, payload, result: "failed", code })
    return failureResult(code, message, attachments, deps.env ?? process.env)
  }

  if (deps.isPaired !== undefined) {
    let paired: boolean
    try {
      paired = await deps.isPaired(userId)
    } catch {
      // fix wave2：绑定探测抛错时仍按写失败留痕（browser.write/failed + code），不只回错误。
      return failed("browser_unavailable")
    }
    if (!paired) return failed("not_paired")
  }

  const execute = async (): Promise<CallToolResult> => {
    const outcome = await dispatcher.call({
      userId,
      sessionId,
      tool,
      args: { ...payload, ...(ctx.siteSkill === undefined ? {} : { [SITE_SKILL_ARG]: ctx.siteSkill }) },
      timeoutMs: deps.timeoutMs ?? BRIDGE_WRITE_TIMEOUT_MS,
    })
    if (!outcome.ok) {
      if (outcome.code === "session_mismatch") {
        recordGateReject(deps, { reason: "session_mismatch", userId, sessionId, tool })
      }
      return failed(outcome.code, outcome.message, outcome)
    }

    try {
      const result = buildWriteSuccessResult(outcome.data, maxBytes, payload)
      await recordWriteAudit(audit, { userId, payload, result: "ok" })
      return result
    } catch (error) {
      if (error instanceof BrowserToolFailure && isBrowserErrorCode(error.code)) {
        return failed(error.code, error.message)
      }
      return failed("browser_unavailable")
    }
  }
  return ctx.wrapStep === undefined ? execute() : ctx.wrapStep(execute)
}

function sessionMetaOf(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined
  const value = meta[SESSION_META_KEY]
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

const dispatchersByHub = new WeakMap<BrowserHub, BrowserCallDispatcher>()

/** 同一 Hub 复用一份派发器：生产每次请求新建 MCP server，也不能把在途调用表按请求拆散。 */
function dispatcherForHub(
  hub: BrowserHub,
  override: BrowserCallDispatcher | undefined,
  env: Record<string, string | undefined>,
): BrowserCallDispatcher {
  if (override !== undefined) return override
  const existing = dispatchersByHub.get(hub)
  if (existing !== undefined) return existing
  // 【保留的定制 · 同步上游时不要丢】028 T014：默认派发器也读 env（队列超时 / broker 选择）。
  const created = new BrowserCallDispatcher(hub, { env })
  dispatchersByHub.set(hub, created)
  return created
}

/**
 * 建一个浏览器中继 MCP server（不碰 env 监听 / 不碰 stdio，便于 in-memory transport 测）。
 *
 * 生产入口由 T010 的 `browser-relay-http.ts` 每请求新建并交给 `WebStandardStreamableHTTPServerTransport`。
 */
export function createBrowserMcpServer(deps: BrowserMcpDeps): Server {
  const env = deps.env ?? process.env
  const dispatcher = dispatcherForHub(deps.hub, deps.dispatcher, env)

  const server = new Server(
    { name: BROWSER_MCP_SERVER, version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS] }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name
    // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：通过身份/会话/工具名/参数/未配对门之后的
    // 实际工具执行才计入一次任务步数与耗时（门禁失败不计；dispatch 返回的业务失败仍算一次执行）。
    const counted = async (sessionId: string, operation: () => Promise<CallToolResult>): Promise<CallToolResult> => {
      const stepStartedAt = performance.now()
      try {
        return await operation()
      } finally {
        // 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-028）：按 sessionId 聚合任务级步数/耗时。
        recordTaskStep(performance.now() - stepStartedAt, sessionId)
      }
    }
    try {
      // ① 身份门：复用案件 MCP 的 `解析调用身份`（用户 + 目录必须在本人沙箱内）。
      let identity: { userId: string; projectId: string }
      try {
        identity = 解析调用身份({ workspaceRoot: deps.workspaceRoot, meta: request.params._meta })
      } catch (error) {
        recordGateReject(deps, {
          reason: "identity_required",
          userId: null,
          sessionId: null,
          tool: toolName,
        })
        if (error instanceof 身份错误) return failureResult(error.code, error.message)
        return failureResult("identity_required", "调用身份校验失败")
      }

      // ② 会话绑定标识：T005 注入，缺失/空白即视为会话不符（不路由到未知会话）。
      const sessionId = sessionMetaOf(request.params._meta)
      if (sessionId === undefined) {
        recordGateReject(deps, {
          reason: "session_mismatch",
          userId: identity.userId,
          sessionId: null,
          tool: toolName,
        })
        return failureResult("session_mismatch", "缺少会话标识：_meta 未注入 openhive/session")
      }

      // ③ 工具名（身份/会话门之后才判名字，不泄露工具清单）。
      const writeTool: BrowserWriteTool | undefined = isWriteMcpTool(toolName) ? toolName : undefined
      const readFillTool: ReadFillMcpTool | undefined =
        writeTool === undefined && isReadFillMcpTool(toolName) ? toolName : undefined
      if (writeTool === undefined && readFillTool === undefined) {
        return failureResult("unknown_tool", `未知工具：${toolName}`)
      }

      // ④ 参数形状校验（派发之前）；写工具复用 T005 normalizeWritePayload（与确认卡同一份）。
      if (writeTool !== undefined) {
        let payload: BrowserWritePayload
        try {
          payload = normalizeWriteArgs(request.params.arguments ?? {})
        } catch (error) {
          if (error instanceof ToolArgumentError) return failureResult("bad_input", error.message)
          throw error
        }
        const siteSkill = await dispatchedSiteSkill(payload.system, env, deps, identity.userId)
        // ⑤⑥ 写工具：60s 超时、回读校验、不重试、执行结局写审计（T011）；未配对门在计步之前。
        return await executeWriteCall({
          tool: writeTool,
          payload,
          userId: identity.userId,
          sessionId,
          deps,
          dispatcher,
          maxBytes: snapshotMaxBytes(env),
          ...(siteSkill === undefined ? {} : { siteSkill }),
          wrapStep: (operation) => counted(sessionId, operation),
        })
      }
      if (readFillTool === undefined) return failureResult("unknown_tool", `未知工具：${toolName}`)

      let args: Record<string, unknown>
      try {
        args = normalizeArgs(readFillTool, request.params.arguments ?? {})
      } catch (error) {
        if (error instanceof ToolArgumentError) return failureResult("bad_input", error.message)
        throw error
      }

      // ⑤ 本地只读站点技能工具（T013）：读系统技能目录，不派发桥、不要求在线连接；身份/会话门已在上方完成。
      //    029 T011：注入 `siteSkills` 时由资产 resolver（当前用户可见性）提供，否则保持 legacy 文件读取。
      if (readFillTool === "list_systems") {
        return await counted(sessionId, async () => {
          const listed =
            deps.siteSkills === undefined
              ? listSystems(env)
              : await deps.siteSkills.listSystems(await siteSkillViewerOf(deps, identity.userId))
          if (!listed.ok) return failureResult(listed.code, listed.message)
          return textResult({ ok: true, systems: listed.systems })
        })
      }
      if (readFillTool === "get_site_skill") {
        return await counted(sessionId, async () => {
          const loaded =
            deps.siteSkills === undefined
              ? getSiteSkill(args.system, env)
              : await deps.siteSkills.getSiteSkill(await siteSkillViewerOf(deps, identity.userId), args.system)
          if (!loaded.ok) return failureResult(loaded.code, loaded.message)
          return textResult({ ok: true, system: loaded.system, content: loaded.content })
        })
      }

      // ⑥ 未配对/绑定已撤销优先于“无在线连接”（需要 caller 提供绑定探测时才启用）。
      if (deps.isPaired !== undefined) {
        const paired = await deps.isPaired(identity.userId)
        if (!paired) return failureResult("not_paired")
      }

      // ⑦ 只向 `_meta.openhive/user` 本人对应的在线桥派发；open_page 附带服务端站点技能识别字段。
      const dispatchArgs = await (async () => {
        const system = args.system
        if (typeof system !== "string") return args
        const siteSkill = await dispatchedSiteSkill(system, env, deps, identity.userId)
        return siteSkill === undefined ? args : { ...args, [SITE_SKILL_ARG]: siteSkill }
      })()
      return await counted(sessionId, async () => {
        const outcome = await dispatcher.call({
          userId: identity.userId,
          sessionId,
          tool: readFillTool,
          args: dispatchArgs,
          timeoutMs: deps.timeoutMs ?? BRIDGE_READ_TIMEOUT_MS,
        })
        if (!outcome.ok) {
          if (outcome.code === "session_mismatch") {
            recordGateReject(deps, {
              reason: "session_mismatch",
              userId: identity.userId,
              sessionId,
              tool: readFillTool,
            })
          }
          return failureResult(outcome.code, outcome.message, outcome, env)
        }

        const maxBytes = snapshotMaxBytes(env)
        const result = buildSuccessResult(readFillTool, outcome.data, args, maxBytes, screenshotMaxBytes(env))
        // 受信侧最后一道总字节闸：任何读/填文本结果（含包装与外层字段）都不得突破快照上限。
        if (readFillTool !== "screenshot") {
          const text = textContentOf(result)
          if (text !== undefined && Buffer.byteLength(text, "utf8") > maxBytes) {
            return failureResult("snapshot_limited", "结果超过大小上限，请缩小范围后重试。")
          }
        }
        return result
      })
    } catch (error) {
      if (error instanceof BrowserToolFailure) return failureResult(error.code, error.message)
      return failureResult("browser_unavailable", "浏览器中继工具执行失败")
    }
  })

  return server
}
