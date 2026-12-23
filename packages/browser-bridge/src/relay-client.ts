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
  BRIDGE_VERSION,
  DEFAULT_TERMINAL_NAME,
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
}

/** handler 可抛此错误把结构化错误码原样回给中继（T017 工具执行面用）。 */
export class BridgeToolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "BridgeToolError"
    this.code = code
  }
}

export interface RelayClientOptions {
  readonly serverUrl: string
  readonly token: string
  readonly terminalName?: string
  readonly version?: string
  readonly handlers?: ToolHandlerRegistry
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
  readonly onError?: (error: unknown) => void
}

type Phase = "idle" | "connecting" | "authenticating" | "online" | "waiting" | "stopped"

interface PendingCall {
  readonly call: ToolCall
  readonly epoch: number
  canceled: boolean
  timedOut: boolean
  timer: unknown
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
  if (error instanceof BridgeToolError) return { code: error.code, message: error.message }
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
  private readonly onAuthenticated?: (info: { readonly connectionId: string }) => void
  private readonly onDisconnected?: (info: { readonly code: number; readonly reason: string }) => void
  private readonly onAuthFailed?: (info: { readonly reason: string }) => void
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
  private processing = false

  constructor(options: RelayClientOptions) {
    this.serverUrl = options.serverUrl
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
    this.onError = options.onError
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
      this.emitError(error)
      this.failConnection(socket, BRIDGE_CLOSE_CODES.abnormal, "socket error", false)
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
    if (frame.type === "call") this.enqueueCall(frame)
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
      timedOut: false,
      timer: undefined,
    })
    if (!this.processing) void this.processQueue()
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return
    this.processing = true
    try {
      while (this.phase === "online" && this.queue.length > 0) {
        const task = this.queue.shift()
        if (task === undefined) break
        if (task.canceled || task.epoch !== this.epoch) continue
        this.active = task
        await this.runCall(task)
      }
    } finally {
      this.processing = false
    }
  }

  private async runCall(task: PendingCall): Promise<void> {
    const socket = this.socket
    const epoch = this.epoch
    if (socket === undefined || this.phase !== "online" || task.epoch !== epoch) {
      if (this.active === task) this.active = undefined
      return
    }

    task.timer = this.timers.setTimeout(() => {
      task.timedOut = true
      task.timer = undefined
    }, task.call.timeoutMs)

    const handler = this.handlers.get(task.call.tool)
    try {
      if (handler === undefined) {
        this.deliver(task, socket, epoch, {
          ok: false,
          error: { code: "unknown_tool", message: `未注册的工具：${task.call.tool || "(空)"}` },
        })
        return
      }
      let data: unknown
      try {
        data = await handler(task.call)
      } catch (error) {
        this.deliver(task, socket, epoch, { ok: false, error: toToolError(error) })
        return
      }
      this.deliver(task, socket, epoch, { ok: true, data })
    } finally {
      if (task.timer !== undefined) {
        this.timers.clearTimeout(task.timer)
        task.timer = undefined
      }
      if (this.active === task) this.active = undefined
    }
  }

  private deliver(task: PendingCall, socket: BridgeSocket, epoch: number, outcome: CallOutcome): void {
    if (
      task.timedOut ||
      task.canceled ||
      this.socket !== socket ||
      this.phase !== "online" ||
      task.epoch !== epoch ||
      epoch !== this.epoch
    ) {
      return
    }
    const requestId = task.call.requestId
    if (outcome.ok) {
      const frame: Record<string, unknown> =
        outcome.data === undefined
          ? { type: "result", requestId, ok: true }
          : { type: "result", requestId, ok: true, data: outcome.data }
      if (!this.sendFrame(socket, frame)) {
        // 序列化失败不炸连接：回结构化错误（传输失败时 failConnection 已摘掉 socket，不会进这里）。
        if (this.socket === socket && this.phase === "online" && task.epoch === this.epoch) {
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
      this.emitError(error)
      this.failConnection(socket, BRIDGE_CLOSE_CODES.abnormal, "send failed", false)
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

  private startPingTimer(socket: BridgeSocket): void {
    this.clearPingTimer()
    this.pingTimer = this.timers.setTimeout(() => {
      this.pingTimer = undefined
      if (this.socket !== socket || this.phase !== "online") return
      this.sendFrame(socket, { type: "ping", ts: this.now() })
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
    if (wasOnline) this.notify(() => this.onDisconnected?.({ code, reason }))
    if ((wasOnline || wasAuthenticating) && code === BRIDGE_CLOSE_CODES.authFailed) {
      this.notify(() => this.onAuthFailed?.({ reason: `closed_${code}` }))
    }
    if (this.isStopped()) return
    this.scheduleReconnect()
  }

  private failConnection(socket: BridgeSocket, code: number, reason: string, authFailed: boolean): void {
    if (this.socket !== socket || this.phase === "stopped") return
    const wasOnline = this.phase === "online"
    this.socket = undefined
    this.currentConnectionId = undefined
    this.epoch += 1
    this.clearAuthTimer()
    this.clearPingTimer()
    this.cancelCalls()
    this.phase = "idle"
    try {
      socket.close(code, reason)
    } catch (error) {
      this.emitError(error)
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
    for (const task of this.queue) task.canceled = true
    this.queue = []
    if (this.active !== undefined) {
      this.active.canceled = true
      if (this.active.timer !== undefined) {
        this.timers.clearTimeout(this.active.timer)
        this.active.timer = undefined
      }
    }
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
