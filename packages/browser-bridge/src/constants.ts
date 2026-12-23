/**
 * 028 本机助手（browser-bridge）协议常量。
 *
 * ## 为什么是本地镜像而不是 import
 *
 * 本包会被 `bun build --compile` 编译成单文件可执行程序，在民警终端独立运行；
 * 不能依赖 `@opencode-ai/auth` 或 `packages/opencode` 的运行期模块。因此下面这些
 * 与协议/服务端共享的字面量在这里**镜像一份**，值与下面两处逐字一致：
 *
 * - `packages/auth/src/browser-automation.ts`：`BROWSER_MCP_SERVER` / `BROWSER_TOOL_PREFIX` /
 *   `READ_FILL_TOOLS` / `WRITE_TOOLS` / `BROWSER_SNAPSHOT_MAX_BYTES_ENV` / `DEFAULT_SNAPSHOT_MAX_BYTES`；
 * - `packages/opencode/src/server/openhive/browser-automation.ts`：`PREFIX` / `PATH.pair` / `PATH.bridgeWs`；
 * - `contracts/bridge-protocol.md`、`contracts/http-api.md`、`data-model.md §3.3`：路径、信封、时限、
 *   配对码来源与固定中文指引。
 *
 * `test/pair.test.ts` 锁定这些字面量；改动服务端口径时必须同步改这里（`#002-06`：同一前提单一出处，
 * 独立可执行文件无法共享模块时以测试钉住镜像一致性）。
 */

/** 浏览器能力 MCP server 配置键名（与 auth/browser-automation.ts 一致）。 */
export const BROWSER_MCP_SERVER = "openhive-browser"

/** 内核侧工具名真实前缀（sanitize 保留连字符；与 auth/browser-automation.ts 一致）。 */
export const BROWSER_TOOL_PREFIX = `${BROWSER_MCP_SERVER}_`

/** 读/导航/可逆填写工具短名（capability allow；与 auth 一致）。 */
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

/** 写工具短名（capability 显式 ask；与 auth 一致）。 */
export const WRITE_TOOLS = ["submit_form", "save_record", "delete_record", "click_write_button"] as const

/** 浏览器可用性诊断（FR-002；auth/browser-automation.ts 镜像同一枚举）。 */
export const BRIDGE_BROWSER_STATUSES = ["available", "unavailable", "busy", "not_found", "unknown"] as const
export type BridgeBrowserStatus = (typeof BRIDGE_BROWSER_STATUSES)[number]
export interface BridgeDiagnostics {
  readonly browser?: BridgeBrowserStatus
}

/** 页面快照字节上限 env（与 auth 一致；T016 裁剪用）。 */
export const BROWSER_SNAPSHOT_MAX_BYTES_ENV = "OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES"

/** 页面快照默认字节上限（与 auth 一致）。 */
export const DEFAULT_SNAPSHOT_MAX_BYTES = 32768

/** 单次截图字节上限 env（与 auth 一致；独立于快照上限）。 */
export const BROWSER_SCREENSHOT_MAX_BYTES_ENV = "OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES"

/** 单次截图默认字节上限（与 auth 一致：4 MiB）。 */
export const DEFAULT_SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024

/** HTTP/WS 路由前缀（contracts/http-api.md；与 opencode 路由一致）。 */
export const BROWSER_AUTOMATION_PREFIX = "/openhive/browser-automation"

/** 一次性配对端点（contracts/http-api.md §4）。 */
export const BRIDGE_PAIR_PATH = `${BROWSER_AUTOMATION_PREFIX}/bridge/pair`

/** 中继 WebSocket 路径（contracts/http-api.md §5）。 */
export const BRIDGE_WS_PATH = `${BROWSER_AUTOMATION_PREFIX}/bridge/ws`

/** 配对码参数名（contracts/bridge-protocol.md §7）。 */
export const PAIR_CODE_ARG = "--pair"

/** 配对码环境变量名（contracts/bridge-protocol.md §7）。 */
export const PAIR_CODE_ENV = "OPENHIVE_BRIDGE_PAIR_CODE"

/** 服务端基地址参数名（远端终端显式指定；优先级低于显式注入、高于 env/文件名 origin）。 */
export const SERVER_URL_ARG = "--server"

/** 服务端基地址覆盖环境变量（部署/本机联调用；显式注入优先级更高）。 */
export const SERVER_URL_ENV = "OPENHIVE_BRIDGE_SERVER_URL"

/** 无配对码时的固定中文指引（contracts/bridge-protocol.md §7，逐字一致）。 */
export const PAIR_GUIDANCE =
  "请在 openhive 右侧卡片复制配对码，重新运行本程序：openhive-browser-bridge.exe --pair <配对码>"

/** 下载文件名前缀；完整约定 `openhive-browser-bridge-<code>-s-<b64url(origin)>.exe`（旧无 -s- 兼容）。 */
export const BRIDGE_BINARY_PREFIX = "openhive-browser-bridge"

/** 自身可执行文件名里的配对码/服务端 origin 正则：`<code>` + 可选 `-s-<base64url(origin)>` + 可选 `.exe`。 */
export const PAIR_CODE_FILENAME_REGEX =
  /^openhive-browser-bridge-([A-Z0-9]{8})(?:-s-([A-Za-z0-9_-]+))?(?:\.exe)?$/i

/** 用户目录下的配置目录/文件名（contracts/bridge-protocol.md §7）。 */
export const CONFIG_DIR_NAME = "openhive-browser-bridge"
export const CONFIG_FILE_NAME = "bridge.json"

/** 开机自启 opt-out 参数（FR-004）。 */
export const AUTOSTART_NO_FLAG = "--no-autostart"

/** 开机自启 opt-out 环境变量（FR-004；设 1/true/yes/on 时不注册并清理已有启动项）。 */
export const AUTOSTART_OPT_OUT_ENV = "OPENHIVE_BRIDGE_NO_AUTOSTART"

/** 当前用户 Run 启动项（普通用户即可写，无需管理员权限）。 */
export const AUTOSTART_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"
export const AUTOSTART_VALUE_NAME = "OpenHiveBrowserBridge"

/** 终端名缺省值（与 auth/browser-bridge.ts `DEFAULT_TERMINAL_NAME` 一致）。 */
export const DEFAULT_TERMINAL_NAME = "本机助手"

/** 本机助手协议版本（contracts 示例 `0.1.0`；与 package.json version 一致）。 */
export const BRIDGE_VERSION = "0.1.0"

/** 首帧 auth 后等待 auth_ok 的上限（contracts/http-api.md §5）。 */
export const BRIDGE_AUTH_TIMEOUT_MS = 5_000

/** 心跳间隔：桥每 30s 发 ping（contracts/bridge-protocol.md §2）。 */
export const BRIDGE_PING_INTERVAL_MS = 30_000

/** 断线重连退避起点与上限（contracts；1s、2s、4s…max 60s）。 */
export const BRIDGE_RECONNECT_INITIAL_MS = 1_000
export const BRIDGE_RECONNECT_MAX_MS = 60_000

/** 未配置服务端地址时的本机缺省（opencode 默认端口；部署用 SERVER_URL_ENV/配置覆盖）。 */
export const DEFAULT_SERVER_BASE_URL = "http://127.0.0.1:4096"

/**
 * WebSocket 关闭码镜像（独立 exe 无法 import 服务端内部）：
 * 与 `packages/opencode/src/server/openhive/browser-relay.ts` 的 `BRIDGE_CLOSE` 一致
 * （authFailed 4401 / heartbeatTimeout 4408 / replaced 4001 / serverClosing 1001）；
 * 桥另用 normal 1000 与 internalError 1011。
 *
 * 1004–1006 / 1015 是保留码，不能作为发送码：Bun 1.4.4 对 1004–1006 调用 `ws.close()` 会抛
 * `InvalidAccessError`，导致断线路径关闭失败、socket 泄漏到服务端 90s 超时；传输故障统一用 1011。
 */
export const BRIDGE_CLOSE_CODES = {
  normal: 1000,
  serverClosing: 1001,
  internalError: 1011,
  replaced: 4001,
  authFailed: 4401,
  heartbeatTimeout: 4408,
} as const

/**
 * 被同用户新连接替换（服务端关闭码 4001）时的固定中文提示。
 * 契约 §1 一用户至多一条在线连接：旧桥收到后**终止重连**，避免两个同 token 实例互相踢成死循环。
 */
export const BRIDGE_REPLACED_MESSAGE = "本机助手已在另一处上线（被新连接替换），本终端已停止重连。"
