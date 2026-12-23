/**
 * 028 本机助手：服务端中继 WebSocket 客户端（T015 / FR-004 / FR-019 / FR-020 / FR-022）。
 *
 * 协议见 `contracts/bridge-protocol.md` §1–3：
 * - 连接建立后首帧 `{type:"auth", token, terminalName, version}`，5s 内等 `auth_ok {connectionId}`，
 *   否则关闭并进入重连；
 * - 认证成功后每 30s 发 `{type:"ping", ts}`（服务端回 `pong`；反向收到 ping 也回同 ts 的 pong）；
 * - 收到的 `call` 按到达顺序串行执行（单用户在途最多一条，但客户端也排队保序），逐条回
 *   `{type:"result", requestId, ok, data?|error?}`；handler 超过 `timeoutMs` 才结束的结果直接丢弃；
 * - 非主动关闭按 1s、2s、4s…上限 60s 退避重连，认证成功后重置退避；`stop()` 干净关闭且不再重连。
 *
 * 传输与定时器均可注入（单测用假 WebSocket / 假定时器，不触网、不真实等待）。
 */

import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_CLOSE_CODES,
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_RECONNECT_INITIAL_MS,
  BRIDGE_RECONNECT_MAX_MS,
  BRIDGE_REPLACED_MESSAGE,
  BRIDGE_VERSION,
  DEFAULT_TERMINAL_NAME,
  type BridgeDiagnostics,
} from "./constants"

/** `timeoutMs` 缺失/非法时的兜底（读/填默认 30s，写工具通常显式给 60s）。 */
const DEFAULT_CALL_TIMEOUT_MS = 30_000

export interface RelayTimers {
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface BridgeSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onOpen?: () => void
  onMessage?: (data: unknown) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: unknown) => void
}

export type BridgeWebSocketFactory = (url: string) => BridgeSocket

export interface ToolCall {
  readonly requestId: string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly timeoutMs: number
}

export type ToolHandler = (call: ToolCall) => unknown
export type ToolHandlerRegistry = Record<string, ToolHandler>

export interface ToolErrorPayload {
  readonly code: string
  readonly message: string
  /** FR-015：失败时附带的有界快照摘要（page_mismatch / element_not_found 等）。 */
  readonly snapshot?: unknown
  /** FR-015：失败时的页面截图（仅在截图上限内才附带）。 */
  readonly screenshot?: { readonly mimeType: string; readonly data: string }
  /** 截图超过上限/不可用时省略并置位标记。 */
  readonly screenshotOmitted?: boolean
}

export interface BridgeToolErrorAttachments {
  readonly snapshot?: unknown
  readonly screenshot?: { readonly mimeType: string; readonly data: string }
  readonly screenshotOmitted?: boolean
}

/** handler 可抛此错误把结构化错误码原样回给中继（T017 工具执行面用）。 */
export class BridgeToolError extends Error {
  readonly code: string
  readonly attachments: BridgeToolErrorAttachments | undefined

  constructor(code: string, message: string, attachments?: BridgeToolErrorAttachments) {
    super(message)
    this.name = "BridgeToolError"
    this.code = code
    this.attachments = attachments
  }
}

export interface RelayClientOptions {
  readonly serverUrl: string
  readonly token: string
  readonly terminalName?: string
  readonly version?: string
  readonly handlers?: ToolHandlerRegistry
  /** 自检诊断（best-effort）：随 auth/ping 帧上报浏览器可用性（FR-002）。 */
  readonly diagnostics?: BridgeDiagnostics | (() => BridgeDiagnostics | undefined)
  /** 服务端手动重检（status?recheck=1）：连接断开时尝试重连浏览器，随后在 recheck_result 中回报诊断。 */
  readonly recheck?: () => Promise<void> | void
  readonly timers?: RelayTimers
  readonly webSocketFactory?: BridgeWebSocketFactory
  readonly now?: () => number
  readonly authTimeoutMs?: number
  readonly pingIntervalMs?: number
  readonly reconnectInitialMs?: number
  readonly reconnectMaxMs?: number
  readonly onAuthenticated?: (info: { readonly connectionId: string }) => void
  readonly onDisconnected?: (info: { readonly code: number; readonly reason: string }) => void
  readonly onAuthFailed?: (info: { readonly reason: string }) => void
  /** 被服务端关闭码 4001 替换（同账号新连接上线）：客户端已终止重连，回调固定中文提示。 */
  readonly onReplaced?: (info: { readonly code: number; readonly reason: string; readonly message: string }) => void
  readonly onError?: (error: unknown) => void
}

type Phase = "idle" | "connecting" | "authenticating" | "online" | "waiting" | "stopped"

interface PendingCall {
  readonly call: ToolCall
  readonly epoch: number
  canceled: boolean
  settled: boolean
  timer: unknown
  resolve?: () => void
}

type CallOutcome = { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: ToolErrorPayload }

const defaultTimers: RelayTimers = (() => {
  const scheduled = new Map<unknown, ReturnType<typeof setTimeout>>()
  let nextToken = 1
  return {
    setTimeout: (handler, ms) => {
      const token = nextToken++
      const timer = setTimeout(() => {
        scheduled.delete(token)
        handler()
      }, ms)
      scheduled.set(token, timer)
      return token
    },
    clearTimeout: (handle) => {
      const timer = scheduled.get(handle)
      if (timer === undefined) return
      scheduled.delete(handle)
      clearTimeout(timer)
    },
  }
})()

/**
 * 规范化中继 WS 地址（FR-001/003/022）：
 * 服务端配对响应按部署协议返回 `ws://` / `wss://`；若上游/代理误给成 `http://` / `https://`
 * 也按同源协议转成 `ws://` / `wss://`，避免 WebSocket 构造器直接失败。无法解析时原样保留。
 */
export function normalizeRelayServerUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") return trimmed
    if (parsed.protocol === "http:") parsed.protocol = "ws:"
    else if (parsed.protocol === "https:") parsed.protocol = "wss:"
    else return trimmed
    return parsed.toString()
  } catch {
    return trimmed
  }
}

function defaultWebSocketFactory(url: string): BridgeSocket {
  const ws = new WebSocket(url)
  const socket: BridgeSocket = {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function parseFrame(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

const decoder = new TextDecoder()

function decodeFrameData(data: unknown): string | null {
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return decoder.decode(data)
  if (data instanceof ArrayBuffer) return decoder.decode(new Uint8Array(data))
  return null
}

/** 退避延迟：`initial * 2^attempt`，封顶 `max`（默认 1s、2s、4s…max 60s）。 */
export function backoffDelay(
  attempt: number,
  initialMs: number = BRIDGE_RECONNECT_INITIAL_MS,
  maxMs: number = BRIDGE_RECONNECT_MAX_MS,
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  const delay = initialMs * 2 ** Math.min(safeAttempt, 30)
  return Math.min(maxMs, delay)
}

function toToolError(error: unknown): ToolErrorPayload {
  if (error instanceof BridgeToolError) {
    const attachments = error.attachments
    return {
      code: error.code,
      message: error.message,
      ...(attachments?.snapshot === undefined ? {} : { snapshot: attachments.snapshot }),
      ...(attachments?.screenshot === undefined ? {} : { screenshot: attachments.screenshot }),
      ...(attachments?.screenshotOmitted === undefined
        ? {}
        : { screenshotOmitted: attachments.screenshotOmitted }),
    }
  }
  if (isRecord(error)) {
    const code = nonEmptyString(error.code)
    const message = nonEmptyString(error.message)
    if (code !== null && message !== null) return { code, message }
  }
  if (error instanceof Error) {
    return { code: "internal_error", message: error.message || "工具执行失败" }
  }
  return { code: "internal_error", message: String(error) }
}

export class RelayClient {
  private readonly serverUrl: string
  private readonly token: string
  private readonly terminalName: string
  private readonly version: string
  private readonly timers: RelayTimers
  private readonly webSocketFactory: BridgeWebSocketFactory
  private readonly now: () => number
  private readonly authTimeoutMs: number
  private readonly pingIntervalMs: number
  private readonly reconnectInitialMs: number
  private readonly reconnectMaxMs: number
  private readonly handlers = new Map<string, ToolHandler>()
  private readonly diagnostics: BridgeDiagnostics | (() => BridgeDiagnostics | undefined) | undefined
  private readonly recheck?: () => Promise<void> | void
  private readonly onAuthenticated?: (info: { readonly connectionId: string }) => void
  private readonly onDisconnected?: (info: { readonly code: number; readonly reason: string }) => void
  private readonly onAuthFailed?: (info: { readonly reason: string }) => void
  private readonly onReplaced?: (info: { readonly code: number; readonly reason: string; readonly message: string }) => void
  private readonly onError?: (error: unknown) => void

  private phase: Phase = "idle"
  private socket: BridgeSocket | undefined
  private currentConnectionId: string | undefined
  private epoch = 0
  private reconnectAttempt = 0
  private authTimer: unknown
  private pingTimer: unknown
  private reconnectTimer: unknown
  private queue: PendingCall[] = []
  private active: PendingCall | undefined
  /** 当前正在跑队列的连接世代；断线/重连/停止时清空，避免旧世代卡住新连接。 */
  private processingEpoch: number | undefined

  constructor(options: RelayClientOptions) {
    this.serverUrl = normalizeRelayServerUrl(options.serverUrl)
    this.token = options.token
    this.terminalName = nonEmptyString(options.terminalName) ?? DEFAULT_TERMINAL_NAME
    this.version = nonEmptyString(options.version) ?? BRIDGE_VERSION
    this.timers = options.timers ?? defaultTimers
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory
    this.now = options.now ?? Date.now
    this.authTimeoutMs = options.authTimeoutMs ?? BRIDGE_AUTH_TIMEOUT_MS
    this.pingIntervalMs = options.pingIntervalMs ?? BRIDGE_PING_INTERVAL_MS
    this.reconnectInitialMs = options.reconnectInitialMs ?? BRIDGE_RECONNECT_INITIAL_MS
    this.reconnectMaxMs = options.reconnectMaxMs ?? BRIDGE_RECONNECT_MAX_MS
    this.onAuthenticated = options.onAuthenticated
    this.onDisconnected = options.onDisconnected
    this.onAuthFailed = options.onAuthFailed
    this.onReplaced = options.onReplaced
    this.onError = options.onError
    this.diagnostics = options.diagnostics
    this.recheck = options.recheck
    for (const [tool, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(tool, handler)
    }
  }

  get connectionId(): string | undefined {
    return this.currentConnectionId
  }

  /** 注册/替换工具 handler（T016/T017 接线用）。 */
  setHandler(tool: string, handler: ToolHandler): void {
    this.handlers.set(tool, handler)
  }

  /** 启动外连（幂等）；stop 之后不可再次启动。 */
  start(): void {
    if (this.phase !== "idle") return
    this.connect()
  }

  /** 主动停止：关闭连接（1000）、清理全部定时器与排队调用，不再重连。幂等。 */
  stop(): void {
    if (this.phase === "stopped") return
    this.phase = "stopped"
    this.clearAuthTimer()
    this.clearPingTimer()
    this.clearReconnectTimer()
    this.epoch += 1
    this.cancelCalls()
    this.currentConnectionId = undefined
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined) {
      try {
        socket.close(BRIDGE_CLOSE_CODES.normal, "stopped")
      } catch (error) {
        this.emitError(error)
      }
    }
  }

  private connect(): void {
    if (this.phase === "stopped") return
    this.clearReconnectTimer()
    this.phase = "connecting"
    this.currentConnectionId = undefined
    this.epoch += 1
    const epoch = this.epoch

    let socket: BridgeSocket
    try {
      socket = this.webSocketFactory(this.serverUrl)
    } catch (error) {
      this.emitError(error)
      this.scheduleReconnect()
      return
    }
    this.socket = socket

    socket.onOpen = () => {
      if (this.socket !== socket || this.phase !== "connecting") return
      this.phase = "authenticating"
      this.startAuthTimer(socket)
      this.sendFrame(socket, {
        type: "auth",
        token: this.token,
        terminalName: this.terminalName,
        version: this.version,
        ...this.diagnosticsField(),
      })
    }

    socket.onMessage = (data) => {
      if (this.socket !== socket || this.phase === "stopped" || epoch !== this.epoch) return
      const text = decodeFrameData(data)
      if (text === null) return
      const frame = parseFrame(text)
      if (frame === null) return
      this.handleFrame(socket, frame)
    }

    socket.onClose = (code, reason) => {
      if (this.socket !== socket || this.phase === "stopped") return
      this.handleClosed(socket, code, reason)
    }

    socket.onError = (error) => {
      if (this.socket !== socket || this.phase === "stopped") return
      this.failConnection(socket, BRIDGE_CLOSE_CODES.internalError, "socket error", false, error)
    }
  }

  private handleFrame(socket: BridgeSocket, frame: Record<string, unknown>): void {
    if (this.phase === "authenticating") {
      if (frame.type !== "auth_ok") {
        this.failConnection(socket, BRIDGE_CLOSE_CODES.authFailed, "unexpected_frame", true)
        return
      }
      const connectionId = nonEmptyString(frame.connectionId)
      if (connectionId === null) {
        this.failConnection(socket, BRIDGE_CLOSE_CODES.authFailed, "invalid_auth_ok", true)
        return
      }
      this.clearAuthTimer()
      this.phase = "online"
      this.currentConnectionId = connectionId
      this.reconnectAttempt = 0
      this.startPingTimer(socket)
      this.notify(() => this.onAuthenticated?.({ connectionId }))
      return
    }

    if (this.phase !== "online") return
    if (frame.type === "ping") {
      const ts = typeof frame.ts === "number" ? frame.ts : this.now()
      this.sendFrame(socket, { type: "pong", ts })
      return
    }
    if (frame.type === "pong" || frame.type === "auth_ok") return
    if (frame.type === "recheck") {
      const requestId = nonEmptyString(frame.requestId)
      if (requestId !== null) void this.answerRecheck(socket, requestId)
      return
    }
    if (frame.type === "call") this.enqueueCall(frame)
  }

  private async answerRecheck(socket: BridgeSocket, requestId: string): Promise<void> {
    try {
      await this.recheck?.()
    } catch {
      // 重连失败也只回报当前诊断，不破坏在线长连接。
    }
    if (this.socket !== socket || this.phase === "stopped") return
    this.sendFrame(socket, { type: "recheck_result", requestId, ...this.diagnosticsField() })
  }

  private enqueueCall(frame: Record<string, unknown>): void {
    const requestId = nonEmptyString(frame.requestId)
    if (requestId === null) return
    const tool = typeof frame.tool === "string" ? frame.tool : ""
    const args = isRecord(frame.args) ? frame.args : {}
    const rawTimeout = frame.timeoutMs
    const timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_CALL_TIMEOUT_MS
    this.queue.push({
      call: { requestId, tool, args, timeoutMs },
      epoch: this.epoch,
      canceled: false,
      settled: false,
      timer: undefined,
    })
    this.scheduleDrain()
  }

  /**
   * 每个连接世代（epoch）至多一个 drain 循环。
   * 断线/重连会清空 `processingEpoch` 并让旧任务立即 settle，新世代调用无需等旧 handler。
   */
  private scheduleDrain(): void {
    if (this.processingEpoch === this.epoch) return
    const runEpoch = this.epoch
    this.processingEpoch = runEpoch
    void this.drainQueue(runEpoch)
  }

  private async drainQueue(runEpoch: number): Promise<void> {
    try {
      while (this.epoch === runEpoch && this.phase === "online") {
        const task = this.queue.shift()
        if (task === undefined) break
        if (task.epoch !== runEpoch || task.canceled || task.settled) continue
        this.active = task
        await this.runCall(task)
        if (this.active === task) this.active = undefined
      }
    } finally {
      if (this.processingEpoch === runEpoch) this.processingEpoch = undefined
    }
  }

  /**
   * 执行单个调用：handler 与超时计时赛跑。
   *
   * 超时到达即 `settleTask` 回 `timeout` 错误并推进队列，**不等待永不 settle 的 handler**；
   * handler 若迟到返回/抛错，因 `task.settled` 已置位而丢弃（幂等、不会重复回包）。
   * 返回值在任务 settle（结果/错误/超时/取消）时 resolve，供 drain 推进下一条。
   */
  private runCall(task: PendingCall): Promise<void> {
    return new Promise<void>((resolve) => {
      task.resolve = resolve
      const socket = this.socket
      const epoch = this.epoch
      if (socket === undefined || this.phase !== "online" || task.epoch !== epoch) {
        this.abortTask(task)
        return
      }

      task.timer = this.timers.setTimeout(() => {
        task.timer = undefined
        this.settleTask(task, socket, epoch, {
          ok: false,
          error: { code: "timeout", message: "工具执行超时" },
        })
      }, task.call.timeoutMs)

      const handler = this.handlers.get(task.call.tool)
      if (handler === undefined) {
        this.settleTask(task, socket, epoch, {
          ok: false,
          error: { code: "unknown_tool", message: `未注册的工具：${task.call.tool || "(空)"}` },
        })
        return
      }

      let returned: unknown
      try {
        returned = handler(task.call)
      } catch (error) {
        this.settleTask(task, socket, epoch, { ok: false, error: toToolError(error) })
        return
      }
      Promise.resolve(returned).then(
        (data) => this.settleTask(task, socket, epoch, { ok: true, data }),
        (error: unknown) => this.settleTask(task, socket, epoch, { ok: false, error: toToolError(error) }),
      )
    })
  }

  private settleTask(task: PendingCall, socket: BridgeSocket, epoch: number, outcome: CallOutcome): void {
    if (task.settled) return
    task.settled = true
    if (task.timer !== undefined) {
      this.timers.clearTimeout(task.timer)
      task.timer = undefined
    }
    if (
      !task.canceled &&
      task.epoch === epoch &&
      epoch === this.epoch &&
      this.socket === socket &&
      this.phase === "online"
    ) {
      this.sendResult(task.call.requestId, socket, outcome)
    }
    this.finishTask(task)
  }

  /** 取消/失效任务：标记 settled 并立即 resolve 队列等待（不发送任何结果）。 */
  private abortTask(task: PendingCall): void {
    task.canceled = true
    if (task.settled) return
    task.settled = true
    if (task.timer !== undefined) {
      this.timers.clearTimeout(task.timer)
      task.timer = undefined
    }
    this.finishTask(task)
  }

  private finishTask(task: PendingCall): void {
    const resolve = task.resolve
    task.resolve = undefined
    resolve?.()
  }

  private sendResult(requestId: string, socket: BridgeSocket, outcome: CallOutcome): void {
    if (outcome.ok) {
      const frame: Record<string, unknown> =
        outcome.data === undefined
          ? { type: "result", requestId, ok: true }
          : { type: "result", requestId, ok: true, data: outcome.data }
      if (!this.sendFrame(socket, frame)) {
        // 序列化失败不炸连接：回结构化错误（传输失败时 failConnection 已摘掉 socket，不会进这里）。
        if (this.socket === socket && this.phase === "online") {
          this.sendFrame(socket, {
            type: "result",
            requestId,
            ok: false,
            error: { code: "internal_error", message: "工具结果无法序列化" },
          })
        }
      }
      return
    }
    this.sendFrame(socket, { type: "result", requestId, ok: false, error: outcome.error })
  }

  private sendFrame(socket: BridgeSocket, frame: Record<string, unknown>): boolean {
    if (this.socket !== socket || this.phase === "stopped") return false
    let text: string
    try {
      text = JSON.stringify(frame)
    } catch (error) {
      this.emitError(error)
      return false
    }
    try {
      socket.send(text)
      return true
    } catch (error) {
      this.failConnection(socket, BRIDGE_CLOSE_CODES.internalError, "send failed", false, error)
      return false
    }
  }

  private startAuthTimer(socket: BridgeSocket): void {
    this.clearAuthTimer()
    this.authTimer = this.timers.setTimeout(() => {
      this.authTimer = undefined
      if (this.socket !== socket || this.phase !== "authenticating") return
      this.failConnection(socket, BRIDGE_CLOSE_CODES.authFailed, "auth_timeout", true)
    }, this.authTimeoutMs)
  }

  /** 读取当前诊断字段（异常/缺省时省略，不阻断 auth/ping）。 */
  private diagnosticsField(): { diagnostics?: BridgeDiagnostics } {
    if (this.diagnostics === undefined) return {}
    try {
      const value = typeof this.diagnostics === "function" ? this.diagnostics() : this.diagnostics
      if (value === undefined || typeof value !== "object" || value.browser === undefined) return {}
      return { diagnostics: { browser: value.browser } }
    } catch {
      return {}
    }
  }

  private startPingTimer(socket: BridgeSocket): void {
    this.clearPingTimer()
    this.pingTimer = this.timers.setTimeout(() => {
      this.pingTimer = undefined
      if (this.socket !== socket || this.phase !== "online") return
      this.sendFrame(socket, { type: "ping", ts: this.now(), ...this.diagnosticsField() })
      if (this.socket === socket && this.phase === "online") this.startPingTimer(socket)
    }, this.pingIntervalMs)
  }

  private handleClosed(socket: BridgeSocket, code: number, reason: string): void {
    if (this.socket !== socket) return
    const wasOnline = this.phase === "online"
    const wasAuthenticating = this.phase === "authenticating"
    this.socket = undefined
    this.currentConnectionId = undefined
    this.epoch += 1
    this.clearAuthTimer()
    this.clearPingTimer()
    this.cancelCalls()
    this.phase = "idle"

    // 4001 = 同账号新连接已上线替换本连接：必须终止而不是回踢重连，否则两个同 token 实例会互踢成死循环。
    if (code === BRIDGE_CLOSE_CODES.replaced) {
      this.phase = "stopped"
      if (wasOnline) this.notify(() => this.onDisconnected?.({ code, reason }))
      this.notify(() =>
        this.onReplaced?.({
          code,
          reason,
          message: BRIDGE_REPLACED_MESSAGE,
        }),
      )
      return
    }

    if (wasOnline) this.notify(() => this.onDisconnected?.({ code, reason }))
    if ((wasOnline || wasAuthenticating) && code === BRIDGE_CLOSE_CODES.authFailed) {
      this.notify(() => this.onAuthFailed?.({ reason: `closed_${code}` }))
    }
    if (this.isStopped()) return
    this.scheduleReconnect()
  }

  private failConnection(
    socket: BridgeSocket,
    code: number,
    reason: string,
    authFailed: boolean,
    error?: unknown,
  ): void {
    if (this.socket !== socket || this.phase === "stopped") return
    const wasOnline = this.phase === "online"
    this.socket = undefined
    this.currentConnectionId = undefined
    this.epoch += 1
    this.clearAuthTimer()
    this.clearPingTimer()
    this.cancelCalls()
    this.phase = "idle"
    if (error !== undefined) this.emitError(error)
    try {
      socket.close(code, reason)
    } catch {
      // 关闭是 best-effort：状态与定时器已清理；不重复 emit onError（一次故障只报一次）。
    }
    if (wasOnline) this.notify(() => this.onDisconnected?.({ code, reason }))
    if (authFailed) this.notify(() => this.onAuthFailed?.({ reason }))
    if (this.isStopped()) return
    this.scheduleReconnect()
  }

  private isStopped(): boolean {
    return this.phase === "stopped"
  }

  private scheduleReconnect(): void {
    if (this.phase === "stopped") return
    this.phase = "waiting"
    this.clearReconnectTimer()
    const delay = backoffDelay(this.reconnectAttempt, this.reconnectInitialMs, this.reconnectMaxMs)
    this.reconnectAttempt += 1
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.phase === "stopped") return
      this.connect()
    }, delay)
  }

  private cancelCalls(): void {
    // 断线/停止：旧世代的排队与在途调用立即失效并 settle，drain 立刻可退出/让位给新世代。
    this.processingEpoch = undefined
    for (const task of this.queue) this.abortTask(task)
    this.queue = []
    const active = this.active
    this.active = undefined
    if (active !== undefined) this.abortTask(active)
  }

  private clearAuthTimer(): void {
    if (this.authTimer !== undefined) {
      this.timers.clearTimeout(this.authTimer)
      this.authTimer = undefined
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== undefined) {
      this.timers.clearTimeout(this.pingTimer)
      this.pingTimer = undefined
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      this.timers.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private emitError(error: unknown): void {
    try {
      this.onError?.(error)
    } catch {
      // 观测回调自身异常不影响连接状态机。
    }
  }

  private notify(callback: (() => void) | undefined): void {
    if (callback === undefined) return
    try {
      callback()
    } catch (error) {
      this.emitError(error)
    }
  }
}
