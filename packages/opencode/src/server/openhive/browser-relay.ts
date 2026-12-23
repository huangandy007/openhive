export * as BrowserRelay from "./browser-relay"

/**
 * 028 · 内网系统浏览器自动化：在线连接表与中继 Hub 骨架（T007）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * 本模块只负责「本机助手 ↔ 服务端」的在线态（contracts/bridge-protocol.md §1–2、
 * data-model §2.2）：首帧 auth（5s 内）、响应桥的 ping→pong 与 90s 无消息离线判定、
 * 同用户 M1 至多一条 online 连接（新连接认证成功替换旧连接）、服务关闭收尾。
 * 心跳由**桥主动发 ping**（每 30s）；服务端不主动下发 ping（契约 §2 只规定桥→服务）。
 *
 * ## 与后续任务的分工
 *
 * - 调用请求/响应关联（`call` → `result`，按 `requestId` 回填、超时与断线结构化失败）
 *   由本模块的 `BrowserCallDispatcher` 提供（T009 中继工具面消费）；
 * - 【保留的定制 · 同步上游时不要丢】028 T014：单用户 FIFO 串行队列、active sessionId 绑定
 *   （不同 session → `session_mismatch`）、排队超时 `session_busy`、写超时不重试，均在同一
 *   `BrowserCallDispatcher` 内完成（T010 的生产派发器即它，不另挂第二个 handler）；
 * - 断开时通过 `onDisconnect` 通知（在途与排队中未开始调用都以 `bridge_offline` 失败）。
 *
 * ## 时间源与超时
 *
 * 生产默认值固定为契约里的 5s / 30s / 90s；构造参数可注入短超时（单测用），
 * 不在模块里读环境变量——env 开关与配置统一走 T001。
 */

import { randomBytes } from "node:crypto"
import {
  BROKER_PG,
  parseBridgeDiagnostics,
  queueTimeoutMs as queueTimeoutMsOf,
  type BridgeDiagnostics,
} from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import {
  BrowserBrokerError,
  createBrowserBroker,
  type BrowserBroker,
  type BrowserBrokerEnvelope,
  type LocalBrokerBridge,
} from "./browser-broker"
import { recordForwardedRequest, setOnlineConnections } from "./browser-metrics"

/** 首帧 `auth` 等待上限（contracts/http-api.md §5）。 */
export const BRIDGE_AUTH_TIMEOUT_MS = 5_000
/** 90s 未收到任何消息判离线（contracts/bridge-protocol.md §2；桥每 30s 主动发 ping）。 */
export const BRIDGE_HEARTBEAT_TIMEOUT_MS = 90_000
/** `last_seen_at` 节流写入的最小间隔（认证成功时总写一次）。 */
export const BRIDGE_LAST_SEEN_WRITE_INTERVAL_MS = 60_000

/** 关闭码（契约明确 4401/4408；替换与服务关闭为内部约定）。 */
export const BRIDGE_CLOSE = {
  authFailed: 4401,
  heartbeatTimeout: 4408,
  /** 同用户新连接认证成功替换旧连接。 */
  replaced: 4001,
  /** 服务关闭/收尾。 */
  serverClosing: 1001,
} as const

export type BridgeCloseCode = (typeof BRIDGE_CLOSE)[keyof typeof BRIDGE_CLOSE]

export type BridgeState = "authenticating" | "online"

/** 连接传输面：路由把 Effect Socket 适配成入队写入/关闭，测试可直接用假实现。 */
export interface BridgeTransport {
  /** 发送一条 JSON 文本帧（入队，不阻塞）。 */
  send(text: string): void
  /** 关闭底层连接。 */
  close(code: number, reason: string): void
}

/** 在线连接只读视图 + 发送/关闭缝（供 T009/T014 消费）。 */
export interface OnlineBridgeConnection {
  readonly connectionId: string
  readonly userId: string
  readonly bridgeId: string
  readonly terminalName: string
  readonly version: string | null
  readonly connectedAt: number
  readonly lastHeartbeatAt: number
  readonly state: "online"
  /** 桥最近一次 auth/ping 上报自检诊断（FR-002；缺省未知）。 */
  readonly diagnostics?: BridgeDiagnostics
  send(frame: Record<string, unknown>): boolean
  close(code?: number, reason?: string): void
}

/** 单条 WS 连接的生命周期句柄（路由持有；读循环喂 `receive`，收尾调用 `disconnect`/`forceClose`）。 */
export interface BridgeSession {
  readonly connectionId: string
  /** 喂入一条原始帧（文本或二进制）；返回不等待异步 token 校验。 */
  readonly receive: (raw: string | Uint8Array) => void
  /** 底层连接已断开：清理在线表与定时器（不重复关闭传输）。 */
  readonly disconnect: () => void
  /** 服务关闭：清理在线表与定时器（底层关闭帧由 WebSocketTracker 直接写）。 */
  readonly forceClose: (reason?: string) => void
}

/** 认证/刷新依赖：生产路由接 `verifyBridgeToken` / `touchLastSeen`，测试传入桩。 */
export interface BridgeAuthHandlers {
  verifyToken(token: string): Promise<VerifiedBrowserBridge | null>
  /**
   * 刷新 `auth.browser_bridge.last_seen_at`。
   *
   * `nowSeconds` 是 **Unix 秒**（与 T002 `touchLastSeen` / int4 列一致）；Hub 内部计时用
   * 毫秒，只在调用边界 `Math.floor(nowMs / 1000)` 转换一次。
   */
  touchLastSeen?(token: string, nowSeconds: number): Promise<boolean>
}

export interface BrowserHubDisconnectInfo {
  readonly connectionId: string
  readonly userId: string
  readonly bridgeId: string
  readonly code: number
  readonly reason: string
}

export interface BrowserHubOptions {
  /** 首帧 auth 超时，默认 5s。 */
  readonly authTimeoutMs?: number
  /** 任意消息间隔超时，默认 90s。 */
  readonly heartbeatTimeoutMs?: number
  /** `last_seen_at` 节流写入间隔，默认 60s。 */
  readonly lastSeenWriteIntervalMs?: number
  /** 时间源（Unix 毫秒），默认 `Date.now`。 */
  readonly now?: () => number
  /** 在线连接收到非 ping/pong/auth 帧时的回调（T014 用）。 */
  readonly onFrame?: (connection: OnlineBridgeConnection, frame: Record<string, unknown>) => void
  /** 在线连接关闭时的回调（T014 用来失败未完成调用）。 */
  readonly onDisconnect?: (info: BrowserHubDisconnectInfo) => void
}

interface ResolvedOptions {
  readonly authTimeoutMs: number
  readonly heartbeatTimeoutMs: number
  readonly lastSeenWriteIntervalMs: number
  readonly now: () => number
  /** 可由 `BrowserHub.setHandlers` 在构造后替换（生产单例启动时注册中继派发器）。 */
  onFrame?: (connection: OnlineBridgeConnection, frame: Record<string, unknown>) => void
  /** 可由 `BrowserHub.setHandlers` 在构造后替换（测试/生产均可在建 Hub 后再挂）。 */
  onDisconnect?: (info: BrowserHubDisconnectInfo) => void
}

interface ConnectionCallbacks {
  onAuthenticated(connection: BridgeConnection): void
  onClosed(connection: BridgeConnection, code: number, reason: string): void
  onRecheckResult?(
    connectionId: string,
    userId: string | undefined,
    requestId: string,
    diagnostics: BridgeDiagnostics | undefined,
  ): void
}

const decoder = new TextDecoder()

function unref(timer: { unref?: () => void }) {
  timer.unref?.()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseFrame(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

class BridgeConnection {
  readonly connectionId = `bcon_${randomBytes(12).toString("hex")}`
  state: BridgeState = "authenticating"
  userId: string | undefined
  bridgeId: string | undefined
  terminalName = ""
  version: string | null = null
  diagnostics: BridgeDiagnostics | undefined = undefined
  connectedAt = 0
  lastHeartbeatAt = 0

  private closed = false
  private authPending = false
  private token = ""
  private lastMessageAt = 0
  private lastSeenWrittenAt = Number.NEGATIVE_INFINITY
  private authTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly transport: BridgeTransport,
    private readonly auth: BridgeAuthHandlers,
    private readonly options: ResolvedOptions,
    private readonly callbacks: ConnectionCallbacks,
  ) {}

  startAuthTimer() {
    this.authTimer = setTimeout(() => {
      this.close(BRIDGE_CLOSE.authFailed, "auth timeout")
    }, this.options.authTimeoutMs)
    unref(this.authTimer)
  }

  receive(raw: string | Uint8Array) {
    if (this.closed) return
    const text = typeof raw === "string" ? raw : decoder.decode(raw)
    if (this.state === "authenticating") {
      this.handleAuthFrame(text)
      return
    }

    const now = this.options.now()
    this.lastMessageAt = now
    this.lastHeartbeatAt = now
    this.resetHeartbeatTimer()
    this.maybeTouchLastSeen(now)

    const frame = parseFrame(text)
    if (frame === null) return
    const parsedDiagnostics =
      frame.diagnostics === undefined ? undefined : parseBridgeDiagnostics(frame.diagnostics)
    if (parsedDiagnostics !== undefined) this.diagnostics = parsedDiagnostics
    if (frame.type === "recheck_result") {
      const requestId = typeof frame.requestId === "string" ? frame.requestId : ""
      this.callbacks.onRecheckResult?.(this.connectionId, this.userId, requestId, parsedDiagnostics)
      return
    }
    if (frame.type === "ping") {
      const ts = typeof frame.ts === "number" ? frame.ts : now
      this.send({ type: "pong", ts })
      return
    }
    if (frame.type === "pong" || frame.type === "auth") return
    this.options.onFrame?.(this.toOnline(), frame)
  }

  send(frame: Record<string, unknown>): boolean {
    if (this.closed) return false
    try {
      this.transport.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  /** 主动关闭：清理状态并通知传输层（用于 4401/4408/替换/closeAll）。 */
  close(code: number, reason: string) {
    if (!this.finish(code, reason)) return
    try {
      this.transport.close(code, reason)
    } catch {
      // 传输层已坏时仍保持清理结果。
    }
  }

  /** 只清理状态，不再写关闭帧（客户端断开 / 服务关闭已由 tracker 直接写关闭帧）。 */
  quietClose(code: number, reason: string) {
    this.finish(code, reason)
  }

  private finish(code: number, reason: string): boolean {
    if (this.closed) return false
    this.closed = true
    this.clearTimers()
    const wasOnline = this.state === "online"
    this.state = "authenticating"
    this.callbacks.onClosed(this, code, reason)
    if (wasOnline) {
      this.options.onDisconnect?.({
        connectionId: this.connectionId,
        userId: this.userId ?? "",
        bridgeId: this.bridgeId ?? "",
        code,
        reason,
      })
    }
    return true
  }

  private handleAuthFrame(text: string) {
    if (this.authPending) return
    const frame = parseFrame(text)
    const token = frame !== null && frame.type === "auth" ? nonEmptyString(frame.token) : null
    if (frame === null || frame.type !== "auth" || token === null) {
      this.close(BRIDGE_CLOSE.authFailed, "invalid auth frame")
      return
    }
    this.authPending = true
    void this.verifyAndComplete(token, frame)
  }

  private async verifyAndComplete(token: string, frame: Record<string, unknown>) {
    let binding: VerifiedBrowserBridge | null = null
    try {
      binding = await this.auth.verifyToken(token)
    } catch {
      binding = null
    }
    if (this.closed) return
    if (binding === null) {
      this.close(BRIDGE_CLOSE.authFailed, "invalid token")
      return
    }
    this.completeAuth(token, frame, binding)
  }

  private completeAuth(token: string, frame: Record<string, unknown>, binding: VerifiedBrowserBridge) {
    this.authPending = false
    if (this.authTimer !== undefined) {
      clearTimeout(this.authTimer)
      this.authTimer = undefined
    }

    const now = this.options.now()
    this.token = token
    this.state = "online"
    this.userId = binding.userId
    this.bridgeId = binding.bridgeId
    this.terminalName = nonEmptyString(frame.terminalName) ?? binding.terminalName
    this.version = nonEmptyString(frame.version)
    this.diagnostics = parseBridgeDiagnostics(frame.diagnostics)
    this.connectedAt = now
    this.lastHeartbeatAt = now
    this.lastMessageAt = now

    // 先登入在线表再关闭旧连接：旧连接清理按 map 身份判定，不会把新连接摘掉。
    this.callbacks.onAuthenticated(this)
    this.send({ type: "auth_ok", connectionId: this.connectionId })
    this.resetHeartbeatTimer()
    this.maybeTouchLastSeen(now)
  }

  private resetHeartbeatTimer() {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = setTimeout(() => {
      this.close(BRIDGE_CLOSE.heartbeatTimeout, "heartbeat timeout")
    }, this.options.heartbeatTimeoutMs)
    unref(this.heartbeatTimer)
  }

  private maybeTouchLastSeen(now: number) {
    if (this.auth.touchLastSeen === undefined) return
    // 节流比较用内部毫秒；写入 T002 必须换回 Unix 秒（int4 列，毫秒会溢出被吞）。
    if (now - this.lastSeenWrittenAt < this.options.lastSeenWriteIntervalMs) return
    this.lastSeenWrittenAt = now
    void this.auth.touchLastSeen(this.token, Math.floor(now / 1000)).then(
      (touched) => {
        if (!touched && !this.closed && this.state === "online") {
          this.close(BRIDGE_CLOSE.authFailed, "binding revoked")
        }
      },
      () => undefined,
    )
  }

  private clearTimers() {
    if (this.authTimer !== undefined) {
      clearTimeout(this.authTimer)
      this.authTimer = undefined
    }
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  toOnline(): OnlineBridgeConnection {
    return {
      connectionId: this.connectionId,
      userId: this.userId ?? "",
      bridgeId: this.bridgeId ?? "",
      terminalName: this.terminalName,
      version: this.version,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      state: "online",
      ...(this.diagnostics === undefined ? {} : { diagnostics: this.diagnostics }),
      send: (frame) => this.send(frame),
      close: (code, reason) => this.close(code ?? BRIDGE_CLOSE.serverClosing, reason ?? "closed"),
    }
  }
}

/**
 * 进程内在线连接表（随主服务生命周期；`browserHub` 是生产单例）。
 *
 * 每个用户 M1 至多一条 `online` 连接；认证中的连接只进 `sessions`，auth 成功后才进
 * `onlineByUser`。所有关闭路径都走 `finish`（幂等），保证定时器清理、表删除、
 * `onDisconnect` 只触发一次。
 */
export class BrowserHub {
  private readonly sessions = new Map<string, BridgeConnection>()
  private readonly onlineByUser = new Map<string, BridgeConnection>()
  private readonly recheckWaiters = new Map<
    string,
    {
      readonly connectionId: string
      readonly resolve: (diagnostics: BridgeDiagnostics | undefined) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly options: ResolvedOptions

  constructor(options: BrowserHubOptions = {}) {
    this.options = {
      authTimeoutMs: options.authTimeoutMs ?? BRIDGE_AUTH_TIMEOUT_MS,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? BRIDGE_HEARTBEAT_TIMEOUT_MS,
      lastSeenWriteIntervalMs: options.lastSeenWriteIntervalMs ?? BRIDGE_LAST_SEEN_WRITE_INTERVAL_MS,
      now: options.now ?? Date.now,
      onFrame: options.onFrame,
      onDisconnect: options.onDisconnect,
    }
  }

  /** 接入一条新 WS 连接；返回句柄供路由读循环与收尾调用。 */
  attach(transport: BridgeTransport, auth: BridgeAuthHandlers): BridgeSession {
    const connection = new BridgeConnection(transport, auth, this.options, {
      onAuthenticated: (current) => this.claimOnline(current),
      onClosed: (current, code, reason) => this.handleClosed(current, code, reason),
      onRecheckResult: (connectionId, userId, requestId, diagnostics) =>
        this.settleRecheck(connectionId, userId, requestId, diagnostics),
    })
    this.sessions.set(connection.connectionId, connection)
    connection.startAuthTimer()
    return {
      connectionId: connection.connectionId,
      receive: (raw) => connection.receive(raw),
      disconnect: () => connection.quietClose(1006, "disconnected"),
      forceClose: (reason) => connection.quietClose(BRIDGE_CLOSE.serverClosing, reason ?? "server closing"),
    }
  }

  /** 是否有在线助手。 */
  isOnline(userId: string): boolean {
    return this.onlineByUser.has(userId)
  }

  /** 取用户当前在线连接（无则 `undefined`）；T009/T014 按用户路由到此。 */
  getOnline(userId: string): OnlineBridgeConnection | undefined {
    return this.onlineByUser.get(userId)?.toOnline()
  }

  /** 直接向用户的在线助手发一帧；离线返回 false（绝不落到别人的连接）。 */
  send(userId: string, frame: Record<string, unknown>): boolean {
    const connection = this.onlineByUser.get(userId)
    if (connection === undefined) return false
    return connection.send(frame)
  }

  /**
   * 【保留的定制 · 同步上游时不要丢】028：主动请求本机助手重检浏览器（status?recheck=1）。
   * 桥收到 `recheck` 后在连接断开时尝试重连浏览器，并回 `recheck_result`（附最新诊断）。
   * 等待期间连接断开/超时返回 undefined；不阻塞状态查询以外的路径。
   */
  recheckDiagnostics(userId: string, timeoutMs = 8_000): Promise<BridgeDiagnostics | undefined> {
    const connection = this.onlineByUser.get(userId)
    if (connection === undefined) return Promise.resolve(undefined)
    const requestId = `recheck_${randomBytes(6).toString("hex")}`
    return new Promise((resolve) => {
      const finish = (diagnostics: BridgeDiagnostics | undefined) => {
        const waiter = this.recheckWaiters.get(requestId)
        if (waiter === undefined) return
        this.recheckWaiters.delete(requestId)
        clearTimeout(waiter.timer)
        resolve(diagnostics)
      }
      const timer = setTimeout(() => finish(undefined), Math.max(1, timeoutMs))
      unref(timer)
      this.recheckWaiters.set(requestId, {
        connectionId: connection.connectionId,
        resolve: finish,
        timer,
      })
      if (!connection.send({ type: "recheck", requestId })) finish(undefined)
    })
  }

  private settleRecheck(
    connectionId: string,
    userId: string | undefined,
    requestId: string,
    diagnostics: BridgeDiagnostics | undefined,
  ): void {
    if (requestId === "") return
    const connection = this.onlineByUser.get(userId ?? "")
    // 即使等待已超时，迟到的 recheck_result 也更新诊断，下一次状态轮询即可恢复健康。
    if (connection !== undefined && connection.connectionId === connectionId && diagnostics !== undefined) {
      connection.diagnostics = diagnostics
    }
    const waiter = this.recheckWaiters.get(requestId)
    if (waiter === undefined || waiter.connectionId !== connectionId) return
    waiter.resolve(diagnostics)
  }

  /**
   * 注册/替换 Hub 级回调（T009 中继派发器用）。
   *
   * 生产单例 `browserHub` 在模块加载时创建，无法经构造参数注入回调；启动中继时在这里挂上
   * 派发器。同一 Hub 同时只保留一份回调，后注册为准（T009 的派发器按 Hub 缓存，不会重复挂）。
   */
  setHandlers(handlers: {
    onFrame?: (connection: OnlineBridgeConnection, frame: Record<string, unknown>) => void
    onDisconnect?: (info: BrowserHubDisconnectInfo) => void
  }): void {
    this.options.onFrame = handlers.onFrame
    this.options.onDisconnect = handlers.onDisconnect
  }

  /** 当前在线用户 id 列表（测试/诊断用）。 */
  onlineUserIds(): string[] {
    return Array.from(this.onlineByUser.keys())
  }

  /**
   * 关闭用户当前在线连接（绑定撤销/重配对时调用）；返回是否真的关了一条。
   * 同步从在线表移除，`getOnline/send` 立即不可路由到已撤销绑定。
   */
  closeOnline(userId: string, code: number = BRIDGE_CLOSE.authFailed, reason = "binding revoked"): boolean {
    const connection = this.onlineByUser.get(userId)
    if (connection === undefined) return false
    connection.close(code, reason)
    return true
  }

  /** 服务关闭收尾：关闭所有在线与认证中连接并清空表。 */
  closeAll(code: number = BRIDGE_CLOSE.serverClosing, reason = "server closing") {
    for (const connection of Array.from(this.sessions.values())) {
      connection.close(code, reason)
    }
  }

  private claimOnline(connection: BridgeConnection) {
    const userId = connection.userId
    if (userId === undefined) return
    const previous = this.onlineByUser.get(userId)
    this.onlineByUser.set(userId, connection)
    // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：在线连接数推送进进程内指标。
    setOnlineConnections(this.onlineByUser.size)
    if (previous !== undefined && previous !== connection) {
      previous.close(BRIDGE_CLOSE.replaced, "replaced by new connection")
    }
  }

  private handleClosed(connection: BridgeConnection, _code: number, _reason: string) {
    for (const [requestId, waiter] of Array.from(this.recheckWaiters.entries())) {
      if (waiter.connectionId !== connection.connectionId) continue
      clearTimeout(waiter.timer)
      this.recheckWaiters.delete(requestId)
      waiter.resolve(undefined)
    }
    this.sessions.delete(connection.connectionId)
    if (connection.userId !== undefined && this.onlineByUser.get(connection.userId) === connection) {
      this.onlineByUser.delete(connection.userId)
    }
    // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：在线连接数推送进进程内指标。
    setOnlineConnections(this.onlineByUser.size)
  }
}

// ---------------------------------------------------------------------------
// T009 · 调用/结果关联与结构化错误（contracts/bridge-protocol.md §3–§5）
// ---------------------------------------------------------------------------

/** 读/填/导航类调用默认超时（contracts/bridge-protocol.md §3，可被调用方覆盖）。 */
export const BRIDGE_READ_TIMEOUT_MS = 30_000
/** 写工具默认超时（contracts/bridge-protocol.md §3）；写超时不自动重试。 */
export const BRIDGE_WRITE_TIMEOUT_MS = 60_000

/** 中继/桥结构化错误码（data-model §3.4 + §5 的 user_takeover）。 */
export const BROWSER_ERROR_CODES = [
  "bad_input",
  "bridge_offline",
  "not_paired",
  "session_mismatch",
  "session_busy",
  "auth_required",
  "page_mismatch",
  "element_not_found",
  "write_failed",
  "result_mismatch",
  "snapshot_limited",
  "timeout",
  "browser_unavailable",
  "user_takeover",
  "forbidden_action",
] as const

export type BrowserErrorCode = (typeof BROWSER_ERROR_CODES)[number]

/** 面向模型的固定中文提示（一处定义；`auth_required` 为契约 §7 固定原文）。 */
export const BROWSER_ERROR_MESSAGES: Record<BrowserErrorCode, string> = {
  bad_input: "工具参数不合法",
  bridge_offline: "本机助手未在线，请先完成接入后再试。",
  not_paired: "本机助手尚未配对或绑定已失效，请重新配对。",
  session_mismatch: "本次调用不属于当前浏览器任务的会话，已拒绝。",
  session_busy: "浏览器任务正在执行，请稍后重试。",
  auth_required: "请先在浏览器中完成登录/认证，完成后告诉我继续",
  page_mismatch: "页面结构与预期不符，请停下并报告，不要自行重试或猜测操作。",
  element_not_found: "找不到目标元素，请停下并报告，不要自行重试或猜测操作。",
  write_failed: "写操作执行失败，请停下并报告，不要自动重试。",
  result_mismatch: "提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。",
  snapshot_limited: "结果超过大小上限，请聚焦更小的范围后重试。",
  timeout: "调用超时，请稍后重试或检查本机助手状态。",
  browser_unavailable: "浏览器不可用，请检查本机助手是否已启动浏览器。",
  user_takeover: "用户已接管浏览器，请等待用户操作完成后再继续。",
  forbidden_action: "该操作命中站点技能禁止事项，已拒绝执行；请停下并报告。",
}

/** 契约 §7 固定文案：这些码不采用桥自带的 message（避免模型自由改写）。 */
const FIXED_MESSAGE_CODES: ReadonlySet<BrowserErrorCode> = new Set([
  "auth_required",
  "page_mismatch",
  "element_not_found",
  "result_mismatch",
  "forbidden_action",
])

/** 判定一个字符串是否属于已知错误码（桥返回未知码时回落 `browser_unavailable`）。 */
export function isBrowserErrorCode(value: unknown): value is BrowserErrorCode {
  return typeof value === "string" && (BROWSER_ERROR_CODES as readonly string[]).includes(value)
}

/** 构造结构化失败结果（不抛异常；调用方直接返回给模型）。 */
export function browserFailure(code: BrowserErrorCode, message?: string): BrowserCallFailure {
  return {
    ok: false,
    code,
    message: message !== undefined && message.trim() !== "" ? message : BROWSER_ERROR_MESSAGES[code],
  }
}

/** 允许附带快照/截图附件的错误码（FR-015：结构不符/找不到元素/认证中断）；其余错误不透传附件。 */
const ATTACHMENT_CODES: ReadonlySet<BrowserErrorCode> = new Set(["page_mismatch", "element_not_found", "auth_required"])

function bridgeAttachments(error: Record<string, unknown>, code: BrowserErrorCode): Partial<BrowserCallFailure> {
  if (!ATTACHMENT_CODES.has(code)) return {}
  const result: { snapshot?: unknown; screenshot?: BrowserFailureScreenshot; screenshotOmitted?: boolean } = {}
  if (error.snapshot !== undefined) result.snapshot = error.snapshot
  // fix wave2：auth_required 只允许快照摘要，截图（含省略标记）一律不透传——
  // 即使桥被篡改/出错附带截图，中继受信侧也必须按码抹掉（不信任桥自报）。
  if (code !== "auth_required") {
    const shot = error.screenshot
    if (isRecord(shot) && typeof shot.mimeType === "string" && typeof shot.data === "string") {
      result.screenshot = { mimeType: shot.mimeType, data: shot.data }
    }
    if (error.screenshotOmitted === true) result.screenshotOmitted = true
  }
  return result
}

/** 桥错误帧 → 规范化结构化错误：固定码用固定文案，其余优先桥的 message；受控透传附件。 */
function normalizeBridgeFailure(
  rawCode: unknown,
  rawMessage: unknown,
  rawError: Record<string, unknown> = {},
): BrowserCallFailure {
  const code = isBrowserErrorCode(rawCode) ? rawCode : "browser_unavailable"
  const attachments = bridgeAttachments(rawError, code)
  if (FIXED_MESSAGE_CODES.has(code)) return { ...browserFailure(code), ...attachments }
  const message = typeof rawMessage === "string" ? rawMessage.trim() : ""
  return { ...browserFailure(code, message === "" ? undefined : message), ...attachments }
}

export interface BrowserCallRequest {
  readonly userId: string
  readonly sessionId: string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly timeoutMs: number
}

export interface BrowserCallSuccess {
  readonly ok: true
  readonly data: unknown
}

export interface BrowserFailureScreenshot {
  readonly mimeType: string
  readonly data: string
}

export interface BrowserCallFailure {
  readonly ok: false
  readonly code: BrowserErrorCode
  readonly message: string
  /** FR-015：页面与预期不符/找不到元素时附带的受信侧有界快照摘要。 */
  readonly snapshot?: unknown
  /** FR-015：失败截图（仅在截图上限内由桥附带）。 */
  readonly screenshot?: BrowserFailureScreenshot
  /** 截图超限/不可用被省略的标记。 */
  readonly screenshotOmitted?: boolean
}

export type BrowserCallOutcome = BrowserCallSuccess | BrowserCallFailure

interface PendingCall {
  readonly requestId: string
  readonly userId: string
  readonly sessionId: string
  readonly connectionId: string
  settled: boolean
  readonly resolve: (outcome: BrowserCallOutcome) => void
}

type QueueExecution = "broker" | "local"

interface QueueEntry {
  readonly requestId: string
  readonly userId: string
  readonly sessionId: string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly timeoutMs: number
  /** 本地 MCP 入口经 broker 派发；远端入站通知在 owner 本机桥执行（仍走同一队列/绑定）。 */
  readonly execution: QueueExecution
  readonly resolve: (outcome: BrowserCallOutcome) => void
  settled: boolean
  waitTimer?: ReturnType<typeof setTimeout>
}

interface UserQueue {
  readonly userId: string
  readonly sessionId: string
  active: QueueEntry | undefined
  readonly waiting: QueueEntry[]
}

export interface BrowserCallDispatcherOptions {
  /** 排队等待上限（毫秒）；缺省读 T001 `queueTimeoutMs(env)`（默认 60000）。 */
  readonly queueTimeoutMs?: number
  /** env 来源（排队超时 + broker 选择）；缺省 `process.env`。 */
  readonly env?: Record<string, string | undefined>
  /** 测试/上层可注入 broker；缺省按 env 选 `LocalBroker` / `PgNotifyBroker`。 */
  readonly broker?: BrowserBroker
  /** 测试/上层可注入 broker 工厂（需要把 owner 队列入口 `local.accept` 接进 Pg broker 时用）。 */
  readonly brokerFactory?: (
    env: Record<string, string | undefined>,
    local: LocalBrokerBridge,
  ) => BrowserBroker
}

function normalizeCallTimeout(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : BRIDGE_READ_TIMEOUT_MS
}

/**
 * 调用/结果关联器 + 单用户 FIFO 串行队列 + active session 绑定（T009 + T014）。
 *
 * - 同用户并发调用按到达顺序排队，严格一次只有一个在途调用进入桥；不同用户互不影响；
 * - 队列链（在途 + 等待中）绑定一个 `sessionId`：期间不同 `sessionId` 的调用立即
 *   `session_mismatch`（不排队）；链清空后释放绑定，下一会话可接入；
 * - 排队等待超过 `queueTimeoutMs`（T001 env，默认 60s）→ `session_busy`；
 * - 在途调用超时（读/填 30s、写 60s）→ `timeout`，**不自动重试**；迟到结果按 `requestId` 丢弃；
 * - 断线：在途调用与排队中未开始调用都返回 `bridge_offline`（不漂移到重连后的新连接）；
 * - 实际派发经 `BrowserBroker`（默认 `LocalBroker`，env=pg 时为 `PgNotifyBroker`）；
 * - `pg` 模式下调用实例无本机在线桥时不直接判 `bridge_offline`：经 broker 广播到 owner，
 *   owner 由 `acceptRemote` 送入同一 FIFO/会话队列执行并回传结果（本地在线仍可短路）；
 * - 每个 `BrowserHub` 只挂一份派发器（`setHandlers` 后注册为准），队列与回调同一处接线。
 */
export class BrowserCallDispatcher {
  private readonly pending = new Map<string, PendingCall>()
  private readonly queues = new Map<string, UserQueue>()
  private readonly queueTimeoutMs: number
  private readonly broker: BrowserBroker

  constructor(
    private readonly hub: BrowserHub,
    options: BrowserCallDispatcherOptions = {},
  ) {
    const env = options.env ?? process.env
    this.queueTimeoutMs = options.queueTimeoutMs ?? queueTimeoutMsOf(env)
    const localBridge: LocalBrokerBridge = {
      owns: (userId) => this.hub.isOnline(userId),
      dispatch: (userId, envelope) => this.dispatchLocal(userId, envelope),
      accept: (userId, envelope) => this.acceptRemote(userId, envelope),
    }
    this.broker =
      options.broker ??
      (options.brokerFactory !== undefined
        ? options.brokerFactory(env, localBridge)
        : createBrowserBroker(env, localBridge, { queueTimeoutMs: this.queueTimeoutMs }))
    hub.setHandlers({
      onFrame: (connection, frame) => this.handleFrame(connection, frame),
      onDisconnect: (info) => this.handleDisconnect(info),
    })
  }

  /** 生产启动：pg broker 开始监听频道；local broker 无操作（保持零网络/懒连接）。 */
  async listen(): Promise<void> {
    if (this.broker.kind !== BROKER_PG) return
    await this.broker.listen?.()
  }

  /** 生产收尾：关闭 broker（释放 LISTEN 订阅/连接与未决远程调用）；local 无操作。 */
  async close(): Promise<void> {
    if (this.broker.kind !== BROKER_PG) return
    await this.broker.close?.()
  }

  call(request: BrowserCallRequest): Promise<BrowserCallOutcome> {
    return this.enqueue(request, "broker", `req_${randomBytes(12).toString("hex")}`)
  }

  /**
   * 远端通知入站（owner 实例）：以同一队列/会话绑定语义接纳远端调用，
   * 到达队首时直接在本机桥执行（不再经 broker 转发），结局由 broker 回传请求实例。
   */
  acceptRemote(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome> {
    return this.enqueue(
      {
        userId,
        sessionId: envelope.sessionId,
        tool: envelope.tool,
        args: envelope.args,
        timeoutMs: envelope.timeoutMs,
      },
      "local",
      envelope.requestId,
    )
  }

  private enqueue(
    request: BrowserCallRequest,
    execution: QueueExecution,
    requestId: string,
  ): Promise<BrowserCallOutcome> {
    const { userId, sessionId } = request
    const existing = this.queues.get(userId)
    if (existing !== undefined && existing.sessionId !== sessionId) {
      return Promise.resolve(browserFailure("session_mismatch"))
    }
    // pg 模式下调用方实例可能没有本机在线桥：调用要经 PG 通知由 owner 实例执行，
    // 不能在入队处直接判 bridge_offline；本地 broker 或远端入站执行（execution=local）仍需本机在线桥。
    const needsLocalBridge = execution === "local" || this.broker.kind !== BROKER_PG
    if (existing === undefined && needsLocalBridge && !this.hub.isOnline(userId)) {
      return Promise.resolve(browserFailure("bridge_offline"))
    }

    const timeoutMs = normalizeCallTimeout(request.timeoutMs)
    return new Promise<BrowserCallOutcome>((resolve) => {
      const entry: QueueEntry = {
        requestId,
        userId,
        sessionId,
        tool: request.tool,
        args: request.args,
        timeoutMs,
        execution,
        resolve,
        settled: false,
      }
      if (existing === undefined) {
        const state: UserQueue = { userId, sessionId, active: undefined, waiting: [] }
        this.queues.set(userId, state)
        this.startEntry(state, entry)
        return
      }
      // 防御：状态在但队列空（正常路径 active 必在）时直接启动，避免永久排队。
      if (existing.active === undefined && existing.waiting.length === 0) {
        this.startEntry(existing, entry)
        return
      }
      entry.waitTimer = setTimeout(() => this.expireWaiting(existing, entry), this.queueTimeoutMs)
      unref(entry.waitTimer)
      existing.waiting.push(entry)
    })
  }

  private startEntry(state: UserQueue, entry: QueueEntry): void {
    if (entry.waitTimer !== undefined) {
      clearTimeout(entry.waitTimer)
      entry.waitTimer = undefined
    }
    if (entry.settled) return
    state.active = entry
    // pg 模式：调用方实例无在线桥时交给 broker 广播到 owner（owner 经 acceptRemote 入队执行）；
    // 本地在线时仍可短路（PgNotifyBroker.dispatch 内 local.owns → local.dispatch）。
    const canRemoteDispatch = entry.execution === "broker" && this.broker.kind === BROKER_PG
    if (!this.hub.isOnline(entry.userId) && !canRemoteDispatch) {
      this.completeActive(state, entry, browserFailure("bridge_offline"))
      return
    }
    const envelope: BrowserBrokerEnvelope = {
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      tool: entry.tool,
      args: entry.args,
      timeoutMs: entry.timeoutMs,
    }
    const execution =
      entry.execution === "local"
        ? this.dispatchLocal(entry.userId, envelope)
        : this.broker.dispatch(entry.userId, envelope)
    void execution.then(
      (outcome) => this.completeActive(state, entry, outcome),
      (error: unknown) => this.completeActive(state, entry, this.brokerFailureOf(error)),
    )
  }

  private brokerFailureOf(error: unknown): BrowserCallFailure {
    if (error instanceof BrowserBrokerError && isBrowserErrorCode(error.code)) {
      return browserFailure(error.code)
    }
    return browserFailure("bridge_offline")
  }

  private completeActive(state: UserQueue, entry: QueueEntry, outcome: BrowserCallOutcome): void {
    if (entry.settled) return
    entry.settled = true
    if (entry.waitTimer !== undefined) {
      clearTimeout(entry.waitTimer)
      entry.waitTimer = undefined
    }
    if (state.active === entry) state.active = undefined
    const next = state.waiting.shift()
    if (next === undefined && this.queues.get(state.userId) === state) {
      // 队列清空：释放 active session 绑定，此后不同 session 可接入。
      this.queues.delete(state.userId)
    }
    entry.resolve(outcome)
    if (next !== undefined) this.startEntry(state, next)
  }

  private expireWaiting(state: UserQueue, entry: QueueEntry): void {
    if (entry.settled) return
    const index = state.waiting.indexOf(entry)
    if (index === -1) return
    state.waiting.splice(index, 1)
    entry.settled = true
    entry.waitTimer = undefined
    if (state.active === undefined && state.waiting.length === 0 && this.queues.get(state.userId) === state) {
      this.queues.delete(state.userId)
    }
    entry.resolve(browserFailure("session_busy"))
  }

  /** 本实例内直接向用户在线助手发 `call` 帧并等待 `result`/超时/断线（LocalBroker 使用）。 */
  private dispatchLocal(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome> {
    const connection = this.hub.getOnline(userId)
    if (connection === undefined) return Promise.resolve(browserFailure("bridge_offline"))

    return new Promise<BrowserCallOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const pending: PendingCall = {
        requestId: envelope.requestId,
        userId,
        sessionId: envelope.sessionId,
        connectionId: connection.connectionId,
        settled: false,
        resolve: (outcome) => {
          if (pending.settled) return
          pending.settled = true
          if (timer !== undefined) clearTimeout(timer)
          this.pending.delete(envelope.requestId)
          resolve(outcome)
        },
      }
      this.pending.set(envelope.requestId, pending)
      timer = setTimeout(() => pending.resolve(browserFailure("timeout")), envelope.timeoutMs)
      unref(timer)

      const sent = connection.send({
        type: "call",
        requestId: envelope.requestId,
        tool: envelope.tool,
        args: envelope.args,
        timeoutMs: envelope.timeoutMs,
      })
      if (!sent) {
        pending.resolve(browserFailure("bridge_offline"))
        return
      }
      // 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：成功转发给桥的请求量计数。
      recordForwardedRequest()
    })
  }

  private handleFrame(connection: OnlineBridgeConnection, frame: Record<string, unknown>): void {
    if (frame.type !== "result") return
    const requestId = typeof frame.requestId === "string" ? frame.requestId : ""
    const pending = this.pending.get(requestId)
    if (pending === undefined) return // 迟到/未知 requestId：丢弃，不等待迟到结果。
    // 结果必须来自发起的同一条连接、同一个用户（路由不跨人）。
    if (pending.connectionId !== connection.connectionId || pending.userId !== connection.userId) return

    if (frame.ok === true) {
      pending.resolve({ ok: true, data: frame.data })
      return
    }
    const error = isRecord(frame.error) ? frame.error : {}
    pending.resolve(normalizeBridgeFailure(error.code, error.message, error))
  }

  private handleDisconnect(info: BrowserHubDisconnectInfo): void {
    const state = this.queues.get(info.userId)
    if (state !== undefined) {
      const queued = state.waiting.splice(0)
      if (state.active !== undefined) {
        // 先按 FIFO 结算在途，再结算排队；不启动后续排队（避免漂移到重连后的新连接）。
        this.completeActive(state, state.active, browserFailure("bridge_offline"))
      } else if (this.queues.get(state.userId) === state) {
        this.queues.delete(state.userId)
      }
      for (const entry of queued) {
        if (entry.settled) continue
        if (entry.waitTimer !== undefined) {
          clearTimeout(entry.waitTimer)
          entry.waitTimer = undefined
        }
        entry.settled = true
        entry.resolve(browserFailure("bridge_offline"))
      }
    }
    for (const pending of Array.from(this.pending.values())) {
      if (pending.connectionId !== info.connectionId) continue
      pending.resolve(browserFailure("bridge_offline"))
    }
  }
}

/** 主进程内共享单例（路由模块挂载与后续中继任务共用同一份连接表）。 */
export const browserHub = new BrowserHub()
