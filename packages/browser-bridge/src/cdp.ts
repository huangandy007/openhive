/**
 * 【保留的定制 · 同步上游时不要丢】028 T016 · 本机浏览器驱动（最小 CDP 子集，零第三方依赖）。
 *
 * 契约/设计：contracts/bridge-protocol.md §4/§5、research.md「本机助手模块」。
 *
 * ## 两级驱动，同一契约
 *
 * - `AttachCdpDriver`：优先连接本机已开启的 Chrome/Edge 调试端口（`http://127.0.0.1:<port>/json/version`
 *   → 浏览器 WebSocket → `Target.getTargets` → `Target.attachToTarget{flatten:true}`）；
 *   调试端口不可用且 `launchIfNotRunning` 时，经可注入 finder/spawn 拉起本机浏览器；
 * - `OwnedBrowserDriver`：经可注入 finder 找到 Edge/Chrome，用**助手专用 user-data-dir** 启动
 *   独立窗口（用户在该窗口内自己登录，登录态留在专用 profile），再走同一 CDP attach 流程；
 * - `createBrowserDriver` / `selectBrowserDriver`：上层只依赖 `BrowserDriver` 接口，切换驱动实现
 *   不改变工具/快照/协议契约。
 *
 * 最小 CDP 子集：`Target.getTargets`、`Target.createTarget`（无页面时补建）、
 * `Target.attachToTarget`、`Runtime.evaluate`（`returnByValue`）、`Page.navigate`、
 * `Page.captureScreenshot`。传输用 Bun 内置全局 `WebSocket`；单测全部注入 fake socket/fetch/spawn，
 * 不启动真实浏览器、不触网。**真实浏览器/CDP 行为（调试端口策略、老系统页面可读性）属 M0 人工缺口。**
 *
 * ## 安全口径
 *
 * - 驱动不向模型暴露通用 `click`/任意 JS：T017 工具面只按快照 ref 调用 `click`/`fill`，
 *   `fill` 只设值并派发 input/change（不派发 Enter、不提交表单）；
 * - 密码等敏感值由 snapshot/auth-detect 侧清空或阻断，驱动不保存凭据。
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { SNAPSHOT_REF_ATTR, isHttpAbsoluteUrl } from "./snapshot"
import type { BridgeDiagnostics } from "./constants"

/** 与服务端 `BROWSER_ERROR_MESSAGES.browser_unavailable` 一致。 */
export const BROWSER_UNAVAILABLE_MESSAGE = "浏览器不可用，请检查本机助手是否已启动浏览器。"

/** 与服务端 `BROWSER_ERROR_MESSAGES.element_not_found` 一致。 */
export const ELEMENT_NOT_FOUND_MESSAGE = "找不到目标元素，请停下并报告，不要自行重试或猜测操作。"

/** 默认 CDP 调试端口（Attach 与本机调试端口约定一致）。 */
export const DEFAULT_CDP_PORT = 9222

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_POLL_INTERVAL_MS = 100
const READY_POLL_INTERVAL_MS = 50
const DEFAULT_PROFILE_DIR_NAME = "browser-profile"
const APP_DIR_NAME = "openhive-browser-bridge"

export type BrowserDriverErrorCode = "browser_unavailable" | "element_not_found" | "timeout" | "cdp_error"

export class BrowserDriverError extends Error {
  readonly code: BrowserDriverErrorCode

  constructor(code: BrowserDriverErrorCode, message: string) {
    super(message)
    this.name = "BrowserDriverError"
    this.code = code
  }
}

export type BrowserDriverKind = "attach" | "owned" | "auto"

export interface PageInfo {
  readonly url: string
  readonly title: string
}

export interface ScreenshotResult {
  readonly mimeType: string
  readonly data: string
}

/** 上层（T017 工具执行面）唯一依赖的驱动接口；Attach/Owned 可替换。 */
export interface BrowserDriver {
  readonly kind: BrowserDriverKind
  /** 当前连接是否仍存活（供上层在浏览器窗口被关闭后触发重连）。 */
  isConnected?(): boolean
  connect(): Promise<void>
  close(): Promise<void>
  /** 内部页面脚本求值（只由桥自身调用，不暴露为通用工具）。 */
  evaluate(expression: string): Promise<unknown>
  navigate(url: string): Promise<PageInfo>
  currentPage(): Promise<PageInfo>
  /** 按快照 ref 点击（T017 仅对 navigate 按钮/写确认后的目标调用）。 */
  click(ref: string): Promise<void>
  /** 按快照 ref 填/选值：只设值 + input/change，不触发提交/Enter。 */
  fill(ref: string, value: string): Promise<void>
  screenshot(): Promise<ScreenshotResult>
  /** 自检诊断（best-effort，同步）：上报浏览器可执行文件/连接状态（FR-002）。 */
  diagnostics?(): BridgeDiagnostics
}

export interface CdpSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onOpen?: () => void
  onMessage?: (data: unknown) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: unknown) => void
}

export type CdpSocketFactory = (url: string) => CdpSocket

export type CdpFetch = (url: string, init?: { readonly method?: string }) => Promise<Response>

export interface BrowserProcess {
  readonly pid?: number
  readonly exited?: Promise<unknown>
  kill(): void
}

export type BrowserSpawn = (command: string, args: readonly string[]) => BrowserProcess

export type BrowserFinder = () => string | readonly string[] | null | undefined

type Env = Record<string, string | undefined>

export interface BrowserLaunchOptions {
  readonly port?: number
  readonly host?: string
  /** 助手专用 profile 目录（Owned 缺省用用户数据目录下 `openhive-browser-bridge/browser-profile`）。 */
  readonly profileDir?: string
  /** 显式指定浏览器可执行文件（优先于 finder）。 */
  readonly executable?: string
  /** 可注入的浏览器查找器；缺省按平台枚举 Edge/Chrome 常见路径。 */
  readonly finder?: BrowserFinder
  readonly spawn?: BrowserSpawn
  readonly fetch?: CdpFetch
  readonly socketFactory?: CdpSocketFactory
  readonly commandTimeoutMs?: number
  readonly connectTimeoutMs?: number
  readonly navigationTimeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** Attach 专用：连不上调试端口时是否尝试拉起本机浏览器（默认 true）。 */
  readonly launchIfNotRunning?: boolean
  readonly env?: Env
}

// ---------------------------------------------------------------------------
// 默认实现（可全部注入）
// ---------------------------------------------------------------------------

function defaultCdpSocketFactory(url: string): CdpSocket {
  const ws = new WebSocket(url)
  const socket: CdpSocket = {
    send: (data) => ws.send(data),
    close: (code, reason) => {
      if (code === undefined) ws.close()
      else ws.close(code, reason)
    },
  }
  ws.onopen = () => socket.onOpen?.()
  ws.onmessage = (event) => socket.onMessage?.(event.data)
  ws.onclose = (event) => socket.onClose?.(event.code, event.reason)
  ws.onerror = (event) => socket.onError?.(event)
  return socket
}

const defaultFetch: CdpFetch = async (url, init) => fetch(url, init === undefined ? undefined : { method: init.method })

const defaultSpawn: BrowserSpawn = (command, args) => {
  const proc = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  return {
    pid: proc.pid,
    exited: proc.exited,
    kill: () => {
      try {
        proc.kill()
      } catch {}
    },
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const defaultNow = (): number => Date.now()

// ---------------------------------------------------------------------------
// 浏览器可执行文件查找（门控可注入）
// ---------------------------------------------------------------------------

/** 按平台/环境给出 Edge/Chrome 候选路径（顺序：Edge → Chrome）。 */
export function browserCandidatePaths(
  platform: string = process.platform,
  env: Env = process.env,
): string[] {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files"
    const programFilesX86 = env["ProgramFiles(x86)"] ?? env.PROGRAMFILES_X86 ?? "C:\\Program Files (x86)"
    const localAppData = env.LOCALAPPDATA ?? ""
    return [
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData !== ""
        ? [join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
        : []),
    ]
  }
  if (platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
  }
  return [
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]
}

/** 默认浏览器查找器：按平台候选路径逐个 exists；无命中返回 null（由调用方报 browser_unavailable）。 */
export function defaultBrowserFinder(
  platform: string = process.platform,
  env: Env = process.env,
  exists: (path: string) => boolean = existsSync,
): BrowserFinder {
  return () => {
    for (const candidate of browserCandidatePaths(platform, env)) {
      if (exists(candidate)) return candidate
    }
    return null
  }
}

function resolveBrowserExecutable(finder?: BrowserFinder): string | null {
  const found = (finder ?? defaultBrowserFinder())()
  if (typeof found === "string") {
    const trimmed = found.trim()
    return trimmed === "" ? null : trimmed
  }
  if (Array.isArray(found)) {
    for (const item of found) {
      if (typeof item === "string" && item.trim() !== "") return item.trim()
    }
  }
  return null
}

/** Owned 驱动缺省 profile 目录：用户数据目录下 `openhive-browser-bridge/browser-profile`。 */
export function defaultOwnedProfileDir(env: Env = process.env, home: string = homedir()): string {
  if (process.platform === "win32" || env.LOCALAPPDATA !== undefined || env.APPDATA !== undefined) {
    const base = env.LOCALAPPDATA ?? (env.APPDATA !== undefined ? env.APPDATA : join(home, "AppData", "Local"))
    return join(base, APP_DIR_NAME, DEFAULT_PROFILE_DIR_NAME)
  }
  const base = env.XDG_DATA_HOME ?? join(home, ".local", "share")
  return join(base, APP_DIR_NAME, DEFAULT_PROFILE_DIR_NAME)
}

function browserLaunchArgs(port: number, profileDir?: string): string[] {
  const args = [`--remote-debugging-port=${port}`]
  if (profileDir !== undefined && profileDir.trim() !== "") args.push(`--user-data-dir=${profileDir.trim()}`)
  args.push("--no-first-run", "--no-default-browser-check")
  return args
}

// ---------------------------------------------------------------------------
// CDP 传输客户端（最小子集）
// ---------------------------------------------------------------------------

export interface CdpClientOptions {
  readonly wsUrl: string
  readonly socketFactory?: CdpSocketFactory
  readonly commandTimeoutMs?: number
  readonly connectTimeoutMs?: number
}

interface PendingCommand {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly method: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function positiveIntOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function decodeSocketData(data: unknown): string | null {
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (ArrayBuffer.isView(data)) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    return new TextDecoder().decode(bytes)
  }
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data)
  return null
}

function describeException(details: unknown): string {
  if (!isRecord(details)) return ""
  const exception = details.exception
  if (isRecord(exception)) {
    const description = exception.description ?? exception.value
    if (typeof description === "string" && description.trim() !== "") return description
  }
  const text = details.text
  return typeof text === "string" ? text : ""
}

/** 浏览器级 WebSocket 上的 JSON-RPC 风格 CDP 客户端（同连接内按 id 关联）。 */
export class CdpClient {
  private readonly wsUrl: string
  private readonly socketFactory: CdpSocketFactory
  private readonly commandTimeoutMs: number
  private readonly connectTimeoutMs: number
  private socket: CdpSocket | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCommand>()
  private openPromise: Promise<void> | null = null
  private connected = false
  private closed = false

  constructor(options: CdpClientOptions) {
    this.wsUrl = options.wsUrl
    this.socketFactory = options.socketFactory ?? defaultCdpSocketFactory
    this.commandTimeoutMs = positiveIntOr(options.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS)
    this.connectTimeoutMs = positiveIntOr(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  }

  isConnected(): boolean {
    return this.connected
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve()
    if (this.openPromise !== null) return this.openPromise
    if (this.closed) return Promise.reject(new BrowserDriverError("browser_unavailable", "浏览器调试客户端已关闭。"))

    let socket: CdpSocket
    try {
      socket = this.socketFactory(this.wsUrl)
    } catch {
      return Promise.reject(new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE))
    }
    this.socket = socket

    this.openPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error === undefined) {
          resolve()
        } else {
          this.openPromise = null
          reject(error)
        }
      }
      const timer = setTimeout(() => {
        settle(new BrowserDriverError("browser_unavailable", "浏览器调试连接超时。"))
        try {
          socket.close(1000, "connect timeout")
        } catch {}
      }, this.connectTimeoutMs)

      socket.onOpen = () => {
        this.connected = true
        settle()
      }
      socket.onMessage = (data) => this.handleMessage(data)
      socket.onClose = (code, reason) => {
        this.connected = false
        this.openPromise = null
        const error = new BrowserDriverError(
          "browser_unavailable",
          `浏览器调试连接已断开（${code}${reason !== "" ? `：${reason}` : ""}）。`,
        )
        settle(error)
        this.failPending(error)
      }
      socket.onError = () => {
        const error = new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
        settle(error)
        this.failPending(error)
        try {
          socket.close(1000, "socket error")
        } catch {}
      }
    })
    return this.openPromise
  }

  private handleMessage(data: unknown): void {
    const text = decodeSocketData(data)
    if (text === null) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    const id = parsed.id
    if (typeof id !== "number") return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (isRecord(parsed.error)) {
      const message = typeof parsed.error.message === "string" ? parsed.error.message : "未知 CDP 错误"
      pending.reject(new BrowserDriverError("cdp_error", `CDP 命令失败（${pending.method}）：${message}`))
      return
    }
    pending.resolve(parsed.result ?? {})
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    if (!this.connected || this.socket === null) {
      return Promise.reject(new BrowserDriverError("browser_unavailable", "浏览器尚未连接。"))
    }
    const id = this.nextId
    this.nextId += 1
    const frame: Record<string, unknown> = { id, method, params }
    if (sessionId !== undefined) frame.sessionId = sessionId
    const socket = this.socket
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(new BrowserDriverError("timeout", `CDP 命令超时：${method}`))
      }, this.commandTimeoutMs)
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
      })
      try {
        socket.send(JSON.stringify(frame))
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new BrowserDriverError("browser_unavailable", `发送 CDP 命令失败：${method}`))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.openPromise = null
    const error = new BrowserDriverError("browser_unavailable", "浏览器调试连接已关闭。")
    this.failPending(error)
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      try {
        socket.close(1000, "closed")
      } catch {}
    }
  }

  private failPending(error: unknown): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }
}

// ---------------------------------------------------------------------------
// 发现 / 附加 / 页面操作
// ---------------------------------------------------------------------------

async function discoverBrowserWsUrl(baseUrl: string, fetchImpl: CdpFetch): Promise<string> {
  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}/json/version`, { method: "GET" })
  } catch {
    throw new BrowserDriverError("browser_unavailable", `无法连接浏览器调试端口（${baseUrl}）。`)
  }
  if (!response.ok) {
    throw new BrowserDriverError("browser_unavailable", `浏览器调试端口返回 HTTP ${response.status}。`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new BrowserDriverError("browser_unavailable", "浏览器调试端口响应不是合法 JSON。")
  }
  if (!isRecord(payload)) {
    throw new BrowserDriverError("browser_unavailable", "浏览器调试端口响应格式无效。")
  }
  const wsUrl = typeof payload.webSocketDebuggerUrl === "string" ? payload.webSocketDebuggerUrl.trim() : ""
  if (wsUrl === "") {
    throw new BrowserDriverError("browser_unavailable", "浏览器调试端口未返回 webSocketDebuggerUrl。")
  }
  return wsUrl
}

async function attachToPage(client: CdpClient): Promise<string> {
  const targets = await client.send("Target.getTargets")
  const targetInfos = isRecord(targets) && Array.isArray(targets.targetInfos) ? targets.targetInfos : []
  const infos = targetInfos.filter(isRecord)
  const pages = infos.filter((info) => info.type === "page" && typeof info.targetId === "string")
  const candidate =
    pages.find((info) => typeof info.url === "string" && !info.url.startsWith("devtools://")) ?? pages[0]
  let targetId: string | null =
    candidate !== undefined && typeof candidate.targetId === "string" ? candidate.targetId : null
  if (targetId === null) {
    const created = await client.send("Target.createTarget", { url: "about:blank" })
    const createdId = isRecord(created) ? created.targetId : undefined
    if (typeof createdId !== "string" || createdId === "") {
      throw new BrowserDriverError("cdp_error", "无法创建浏览器页面目标。")
    }
    targetId = createdId
  }
  const attached = await client.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  })
  const sessionId = isRecord(attached) ? attached.sessionId : undefined
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new BrowserDriverError("cdp_error", "无法附加到浏览器页面目标。")
  }
  return sessionId
}

/** FR-023：页面导航只允许绝对 http/https 地址（拒 file:/data:/blob:/about:/javascript: 等）。 */
function isHttpNavigationUrl(raw: string): boolean {
  return isHttpAbsoluteUrl(raw)
}

const REF_LOOKUP_JS = `var ref = REF_JSON;
var nodes = document.querySelectorAll("[${SNAPSHOT_REF_ATTR}]");
var el = null;
for (var i = 0; i < nodes.length; i++) {
  if (nodes[i].getAttribute("${SNAPSHOT_REF_ATTR}") === ref) { el = nodes[i]; break; }
}
if (!el) return false;`

function refLookupSnippet(ref: string): string {
  return REF_LOOKUP_JS.replace("REF_JSON", JSON.stringify(ref))
}

function clickExpression(ref: string): string {
  return `(function () { ${refLookupSnippet(ref)}
if (typeof el.click === "function") el.click();
else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
return true;
})()`
}

function fillExpression(ref: string, value: string): string {
  return `(function () { ${refLookupSnippet(ref)}
var value = ${JSON.stringify(value)};
var tag = el.tagName ? el.tagName.toLowerCase() : "";
if (tag === "select") {
  el.value = value;
  if (el.value !== value) {
    var options = el.options || [];
    for (var j = 0; j < options.length; j++) {
      var text = String(options[j].textContent || "").replace(/\\s+/g, " ").trim();
      if (text === value) { options[j].selected = true; el.value = options[j].value; break; }
    }
  }
} else if (tag === "input" && (el.type === "checkbox" || el.type === "radio")) {
  el.checked = value === "true" || value === "1" || value === "on" || value === el.value;
} else {
  var descriptor = null;
  try { descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value"); } catch (e) {}
  if (descriptor && typeof descriptor.set === "function") descriptor.set.call(el, value);
  else el.value = value;
}
el.dispatchEvent(new Event("input", { bubbles: true }));
el.dispatchEvent(new Event("change", { bubbles: true }));
return true;
})()`
}

async function evaluateInSession(client: CdpClient, sessionId: string, expression: string): Promise<unknown> {
  const response = await client.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (!isRecord(response)) return undefined
  if (response.exceptionDetails !== undefined && response.exceptionDetails !== null) {
    const detail = describeException(response.exceptionDetails)
    throw new BrowserDriverError("cdp_error", `页面脚本执行失败${detail !== "" ? `：${detail}` : ""}`)
  }
  return isRecord(response.result) ? response.result.value : undefined
}

interface TimingOptions {
  readonly commandTimeoutMs: number
  readonly connectTimeoutMs: number
  readonly navigationTimeoutMs: number
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly socketFactory: CdpSocketFactory
}

abstract class CdpDriverBase implements BrowserDriver {
  abstract readonly kind: BrowserDriverKind
  protected readonly timing: TimingOptions
  protected session: { readonly client: CdpClient; readonly sessionId: string } | null = null

  protected constructor(options: BrowserLaunchOptions) {
    this.timing = {
      commandTimeoutMs: positiveIntOr(options.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS),
      connectTimeoutMs: positiveIntOr(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
      navigationTimeoutMs: positiveIntOr(options.navigationTimeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS),
      now: options.now ?? defaultNow,
      sleep: options.sleep ?? defaultSleep,
      socketFactory: options.socketFactory ?? defaultCdpSocketFactory,
    }
  }

  abstract connect(): Promise<void>

  isConnected(): boolean {
    return this.session !== null && this.session.client.isConnected()
  }

  diagnostics(): BridgeDiagnostics {
    if (this.session !== null) return { browser: this.isConnected() ? "available" : "unavailable" }
    return { browser: "unknown" }
  }

  protected requireSession(): { readonly client: CdpClient; readonly sessionId: string } {
    if (this.session === null) {
      throw new BrowserDriverError("browser_unavailable", "浏览器尚未连接。")
    }
    return this.session
  }

  protected async openSession(wsUrl: string): Promise<void> {
    const client = new CdpClient({
      wsUrl,
      socketFactory: this.timing.socketFactory,
      commandTimeoutMs: this.timing.commandTimeoutMs,
      connectTimeoutMs: this.timing.connectTimeoutMs,
    })
    try {
      await client.connect()
      const sessionId = await attachToPage(client)
      this.session = { client, sessionId }
    } catch (error) {
      client.close()
      if (error instanceof BrowserDriverError) throw error
      throw new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
    }
  }

  protected async waitForReady(): Promise<void> {
    const deadline = this.timing.now() + this.timing.navigationTimeoutMs
    const maxAttempts = Math.max(
      1,
      Math.ceil(this.timing.navigationTimeoutMs / READY_POLL_INTERVAL_MS),
    )
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const state = await this.evaluate("document.readyState")
      if (state === "complete") return
      if (attempt + 1 >= maxAttempts || this.timing.now() >= deadline) {
        throw new BrowserDriverError("timeout", "页面加载超时。")
      }
      await this.timing.sleep(READY_POLL_INTERVAL_MS)
    }
    throw new BrowserDriverError("timeout", "页面加载超时。")
  }

  async evaluate(expression: string): Promise<unknown> {
    const { client, sessionId } = this.requireSession()
    return await evaluateInSession(client, sessionId, expression)
  }

  async currentPage(): Promise<PageInfo> {
    const value = await this.evaluate(
      "({ url: String(location.href || \"\"), title: String(document.title || \"\") })",
    )
    if (!isRecord(value)) return { url: "", title: "" }
    return {
      url: typeof value.url === "string" ? value.url : "",
      title: typeof value.title === "string" ? value.title : "",
    }
  }

  async navigate(url: string): Promise<PageInfo> {
    const { client, sessionId } = this.requireSession()
    if (url.trim() === "") {
      throw new BrowserDriverError("cdp_error", "导航地址不能为空。")
    }
    if (!isHttpNavigationUrl(url)) {
      throw new BrowserDriverError("cdp_error", "页面导航只允许 http/https 地址。")
    }
    const result = await client.send("Page.navigate", { url }, sessionId)
    const errorText = isRecord(result) ? result.errorText : undefined
    if (typeof errorText === "string" && errorText.trim() !== "") {
      throw new BrowserDriverError("cdp_error", `页面导航失败：${errorText}`)
    }
    await this.waitForReady()
    return await this.currentPage()
  }

  async click(ref: string): Promise<void> {
    if (ref.trim() === "") throw new BrowserDriverError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
    const done = await this.evaluate(clickExpression(ref))
    if (done !== true) throw new BrowserDriverError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
  }

  async fill(ref: string, value: string): Promise<void> {
    if (ref.trim() === "") throw new BrowserDriverError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
    if (typeof value !== "string") throw new BrowserDriverError("cdp_error", "填值必须是字符串。")
    const done = await this.evaluate(fillExpression(ref, value))
    if (done !== true) throw new BrowserDriverError("element_not_found", ELEMENT_NOT_FOUND_MESSAGE)
  }

  async screenshot(): Promise<ScreenshotResult> {
    const { client, sessionId } = this.requireSession()
    const result = await client.send(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true },
      sessionId,
    )
    const data = isRecord(result) && typeof result.data === "string" ? result.data : ""
    if (data === "") throw new BrowserDriverError("cdp_error", "截图失败：未返回图像数据。")
    return { mimeType: "image/png", data }
  }

  async close(): Promise<void> {
    const session = this.session
    this.session = null
    if (session !== null) session.client.close()
  }
}

function resolvePort(port: number | undefined): number {
  if (port === undefined) return DEFAULT_CDP_PORT
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new BrowserDriverError("browser_unavailable", "浏览器调试端口无效。")
  }
  return port
}

function resolveHost(host: string | undefined): string {
  const trimmed = host?.trim() ?? ""
  return trimmed === "" ? "127.0.0.1" : trimmed
}

interface StartupConfig {
  readonly startupTimeoutMs: number
  readonly pollIntervalMs: number
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
}

function startupConfigOf(options: BrowserLaunchOptions): StartupConfig {
  return {
    startupTimeoutMs: positiveIntOr(options.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS),
    pollIntervalMs: positiveIntOr(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
    now: options.now ?? defaultNow,
    sleep: options.sleep ?? defaultSleep,
  }
}

async function waitForBrowserWs(baseUrl: string, fetchImpl: CdpFetch, config: StartupConfig): Promise<string> {
  const deadline = config.now() + config.startupTimeoutMs
  const maxAttempts = Math.max(1, Math.ceil(config.startupTimeoutMs / config.pollIntervalMs))
  let lastError: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await discoverBrowserWsUrl(baseUrl, fetchImpl)
    } catch (error) {
      lastError = error
    }
    if (config.now() >= deadline) break
    await config.sleep(config.pollIntervalMs)
  }
  const detail = lastError instanceof Error ? lastError.message : ""
  throw new BrowserDriverError(
    "browser_unavailable",
    `浏览器启动超时，未能连接调试端口（${baseUrl}）${detail !== "" ? `：${detail}` : ""}`,
  )
}

function spawnBrowser(
  spawnImpl: BrowserSpawn,
  executable: string,
  port: number,
  profileDir: string | undefined,
): BrowserProcess {
  try {
    return spawnImpl(executable, browserLaunchArgs(port, profileDir))
  } catch {
    throw new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
  }
}

function toBrowserUnavailable(error: unknown): BrowserDriverError {
  if (error instanceof BrowserDriverError) return error
  return new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
}

/**
 * Attach 驱动：优先连本机已开启的 Chrome/Edge 调试端口；连不上且 `launchIfNotRunning`（默认 true）
 * 时用注入的 finder/spawn 拉起浏览器后重试发现。
 */
export class AttachCdpDriver extends CdpDriverBase {
  readonly kind = "attach" as const
  private readonly options: BrowserLaunchOptions
  private child: BrowserProcess | null = null

  constructor(options: BrowserLaunchOptions = {}) {
    super(options)
    this.options = options
  }

  async connect(): Promise<void> {
    if (this.session !== null) {
      if (this.isConnected()) return
      await this.close()
    }
    const port = resolvePort(this.options.port)
    const host = resolveHost(this.options.host)
    const baseUrl = `http://${host}:${port}`
    const fetchImpl = this.options.fetch ?? defaultFetch
    const launchEnabled = this.options.launchIfNotRunning ?? true

    let wsUrl: string | null = null
    try {
      wsUrl = await discoverBrowserWsUrl(baseUrl, fetchImpl)
    } catch (discoveryError) {
      if (!launchEnabled) throw toBrowserUnavailable(discoveryError)
      const executable = this.options.executable?.trim() || resolveBrowserExecutable(this.options.finder)
      if (executable === null) {
        throw new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
      }
      const spawnImpl = this.options.spawn ?? defaultSpawn
      this.child = spawnBrowser(spawnImpl, executable, port, this.options.profileDir)
      try {
        wsUrl = await waitForBrowserWs(baseUrl, fetchImpl, startupConfigOf(this.options))
      } catch (error) {
        this.killChild()
        throw toBrowserUnavailable(error)
      }
    }

    try {
      await this.openSession(wsUrl)
    } catch (error) {
      this.killChild()
      throw toBrowserUnavailable(error)
    }
  }

  override async close(): Promise<void> {
    await super.close()
    this.killChild()
  }

  override diagnostics(): BridgeDiagnostics {
    if (this.session !== null) return { browser: "available" }
    if (this.child !== null) return { browser: "busy" }
    return super.diagnostics()
  }

  private killChild(): void {
    const child = this.child
    this.child = null
    if (child === null) return
    try {
      child.kill()
    } catch {}
  }
}

/**
 * Owned 驱动：用助手专用 user-data-dir 启动 Edge/Chrome 独立窗口（用户在窗口内自己登录），
 * 再走同一 CDP attach 流程。启动前必须经注入 finder（或显式 executable）找到浏览器。
 */
export class OwnedBrowserDriver extends CdpDriverBase {
  readonly kind = "owned" as const
  private readonly options: BrowserLaunchOptions
  private child: BrowserProcess | null = null

  constructor(options: BrowserLaunchOptions = {}) {
    super(options)
    this.options = options
  }

  async connect(): Promise<void> {
    if (this.session !== null) {
      if (this.isConnected()) return
      await this.close()
    }
    const port = resolvePort(this.options.port)
    const host = resolveHost(this.options.host)
    const executable = this.options.executable?.trim() || resolveBrowserExecutable(this.options.finder)
    if (executable === null) {
      throw new BrowserDriverError("browser_unavailable", BROWSER_UNAVAILABLE_MESSAGE)
    }
    const profileDir =
      this.options.profileDir?.trim() || defaultOwnedProfileDir(this.options.env ?? process.env)
    const spawnImpl = this.options.spawn ?? defaultSpawn
    this.child = spawnBrowser(spawnImpl, executable, port, profileDir)

    const baseUrl = `http://${host}:${port}`
    const fetchImpl = this.options.fetch ?? defaultFetch
    try {
      const wsUrl = await waitForBrowserWs(baseUrl, fetchImpl, startupConfigOf(this.options))
      await this.openSession(wsUrl)
    } catch (error) {
      this.killChild()
      throw toBrowserUnavailable(error)
    }
  }

  override async close(): Promise<void> {
    await super.close()
    this.killChild()
  }

  override diagnostics(): BridgeDiagnostics {
    if (this.session !== null) return { browser: "available" }
    if (this.child !== null) return { browser: "busy" }
    const executable = this.options.executable?.trim() || resolveBrowserExecutable(this.options.finder)
    if (executable === null) return { browser: "not_found" }
    return { browser: "unknown" }
  }

  private killChild(): void {
    const child = this.child
    this.child = null
    if (child === null) return
    try {
      child.kill()
    } catch {}
  }
}

export interface AutoBrowserDriverOptions {
  readonly attach?: BrowserLaunchOptions
  readonly owned?: BrowserLaunchOptions
}

/**
 * Auto 驱动：优先接管本机已开启 CDP 调试端口的浏览器（复用用户已登录的标签页），
 * 端口不可用（如 9222 被普通浏览器占用/未开调试端口）时回退 Owned 专用浏览器。
 * attach 阶段不自动拉起默认 profile 浏览器，避免 Chrome 已运行时启动参数不生效而卡超时。
 */
export class AutoBrowserDriver implements BrowserDriver {
  private readonly attach: AttachCdpDriver
  private readonly owned: OwnedBrowserDriver
  private active: BrowserDriver | null = null

  constructor(options: AutoBrowserDriverOptions = {}) {
    this.attach = new AttachCdpDriver({ launchIfNotRunning: false, ...options.attach })
    this.owned = new OwnedBrowserDriver(options.owned)
  }

  get kind(): BrowserDriverKind {
    return this.active?.kind ?? "auto"
  }

  isConnected(): boolean {
    return this.active?.isConnected?.() === true
  }

  async connect(): Promise<void> {
    if (this.active !== null) {
      if (this.active.isConnected?.() !== false) return
      await this.active.close().catch(() => {})
      this.active = null
    }
    try {
      await this.attach.connect()
      this.active = this.attach
      return
    } catch {
      await this.attach.close().catch(() => {})
    }
    await this.owned.connect()
    this.active = this.owned
  }

  async close(): Promise<void> {
    const active = this.active
    this.active = null
    if (active !== null) {
      await active.close()
      return
    }
    await this.attach.close().catch(() => {})
    await this.owned.close().catch(() => {})
  }

  private requireActive(): BrowserDriver {
    if (this.active === null) {
      throw new BrowserDriverError("browser_unavailable", "浏览器尚未连接。")
    }
    return this.active
  }

  async evaluate(expression: string): Promise<unknown> {
    return await this.requireActive().evaluate(expression)
  }

  async navigate(url: string): Promise<PageInfo> {
    return await this.requireActive().navigate(url)
  }

  async currentPage(): Promise<PageInfo> {
    return await this.requireActive().currentPage()
  }

  async click(ref: string): Promise<void> {
    return await this.requireActive().click(ref)
  }

  async fill(ref: string, value: string): Promise<void> {
    return await this.requireActive().fill(ref, value)
  }

  async screenshot(): Promise<ScreenshotResult> {
    return await this.requireActive().screenshot()
  }

  diagnostics(): BridgeDiagnostics {
    const active = this.active
    if (active !== null && active.isConnected?.() === false) return { browser: "unavailable" }
    return active?.diagnostics?.() ?? { browser: "unknown" }
  }
}

export interface CreateBrowserDriverOptions {
  readonly mode?: BrowserDriverKind
  readonly attach?: BrowserLaunchOptions
  readonly owned?: BrowserLaunchOptions
}

/** Bridge-side runtime overrides for the browser driver (M0 可切换 attach/owned 与调试端口，无需改源码)。 */
export const DRIVER_ENV = "OPENHIVE_BRIDGE_DRIVER"
export const CDP_PORT_ENV = "OPENHIVE_BRIDGE_CDP_PORT"
export const BROWSER_EXEC_ENV = "OPENHIVE_BRIDGE_BROWSER_EXEC"

/** 自动模式下回退 Owned 的默认调试端口（避开 9222 常被用户普通 Chrome 占用）。 */
export const DEFAULT_AUTO_OWNED_CDP_PORT = 9333

function portFromEnv(env: Env, fallback: number = DEFAULT_CDP_PORT): number {
  const raw = (env[CDP_PORT_ENV] ?? "").trim()
  if (!/^\d+$/.test(raw)) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : fallback
}

function modeFromEnv(env: Env): BrowserDriverKind {
  const raw = (env[DRIVER_ENV] ?? "").trim().toLowerCase()
  if (raw === "owned" || raw === "attach") return raw
  return "auto"
}

export function browserDriverOptionsFromEnv(env: Env = process.env): CreateBrowserDriverOptions {
  const mode = modeFromEnv(env)
  const explicitPort = /^\d+$/.test((env[CDP_PORT_ENV] ?? "").trim()) ? portFromEnv(env, 0) : 0
  const attachPort = explicitPort > 0 && explicitPort <= 65535 ? explicitPort : DEFAULT_CDP_PORT
  const ownedFallback = mode === "owned" ? DEFAULT_CDP_PORT : DEFAULT_AUTO_OWNED_CDP_PORT
  const ownedPort = explicitPort > 0 && explicitPort <= 65535 ? explicitPort : ownedFallback
  const executableRaw = (env[BROWSER_EXEC_ENV] ?? "").trim()
  const executable = executableRaw === "" ? undefined : executableRaw
  return {
    mode,
    attach: { port: attachPort, ...(executable === undefined ? {} : { executable }) },
    owned: { port: ownedPort, env, ...(executable === undefined ? {} : { executable }) },
  }
}

/**
 * 按模式构造驱动；上层只拿 `BrowserDriver` 接口，切换 Attach/Owned/Auto 不改变工具/快照/协议契约。
 * 缺省 Auto：优先接管本机已开启调试端口的浏览器，不可用时回退 Owned 专用浏览器。
 */
export function createBrowserDriver(options: CreateBrowserDriverOptions = {}): BrowserDriver {
  const mode = options.mode ?? "auto"
  if (mode === "attach") return new AttachCdpDriver(options.attach)
  if (mode === "owned") return new OwnedBrowserDriver(options.owned)
  if (mode === "auto") {
    return new AutoBrowserDriver({
      ...(options.attach === undefined ? {} : { attach: options.attach }),
      ...(options.owned === undefined ? {} : { owned: options.owned }),
    })
  }
  throw new Error(`不支持的浏览器驱动模式：${String(mode)}`)
}

/** `createBrowserDriver` 的语义别名（显式选择驱动）。 */
export const selectBrowserDriver = createBrowserDriver
