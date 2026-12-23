export * as BrowserBrokerModule from "./browser-broker"

/**
 * 028 · 内网系统浏览器自动化：broker 可替换缝（T014；FR-027 / research §6）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * - 单机 M1 默认 `LocalBroker`（进程内直接派发，不经任何网络/数据库）；
 * - 未来多副本时 `PgNotifyBroker` 复用 `@opencode-ai/auth/db` 的 `connect(env)` 与
 *   PostgreSQL `LISTEN/NOTIFY`（频道 `openhive_browser_relay`，载荷含
 *   `instanceId / requestId / userId`，单条 JSON ≤ 8000 字节），仅当
 *   `OPENHIVE_BROWSER_BROKER=pg` 时启用；
 * - **懒连接**：`PgNotifyBroker` 构造期不调 `connect`、不碰网络，首次 `dispatch/listen/publish`
 *   才惰性建连（测试可注入 `connectDb` 假实现，全部单测不联网）；
 * - 真实多副本 PG `LISTEN/NOTIFY` 行为（跨实例通知延迟 / 断线重连 / 大结果超 8000 字节）
 *   属部署期验证缺口（PGlite 无 NOTIFY），不在单测里伪造。
 */

import { randomBytes } from "node:crypto"
import { BROKER_LOCAL, BROKER_PG, BROWSER_BROKER_ENV } from "@opencode-ai/auth/browser-automation"
import { connect } from "@opencode-ai/auth/db"
import type { BrowserCallOutcome, BrowserErrorCode } from "./browser-relay"

export type BrokerMode = typeof BROKER_LOCAL | typeof BROKER_PG

/** PG NOTIFY 频道名（≤ 63 字节标识符上限；多副本各实例监听同一频道）。 */
export const BROWSER_BROKER_CHANNEL = "openhive_browser_relay"
/** 单条通知载荷上限（PostgreSQL NOTIFY 8000 字节硬上限）。 */
export const BROKER_PAYLOAD_MAX_BYTES = 8000

/** broker 选择：缺省/非法一律 `local`（fail-safe）；仅精确 `pg` 启用 PG 通知。 */
export function brokerModeOf(env: Record<string, string | undefined> = process.env): BrokerMode {
  return env[BROWSER_BROKER_ENV] === BROKER_PG ? BROKER_PG : BROKER_LOCAL
}

export interface BrowserBrokerEnvelope {
  readonly requestId: string
  readonly sessionId: string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly timeoutMs: number
}

export type PgBrokerNotificationKind = "dispatch" | "result"

/** 经 PG NOTIFY 传输的通知形状：必需字段 + dispatch 信封 / result 结局。 */
export interface PgBrokerNotification {
  readonly kind: PgBrokerNotificationKind
  readonly instanceId: string
  readonly requestId: string
  readonly userId: string
  readonly envelope?: BrowserBrokerEnvelope
  readonly outcome?: BrowserCallOutcome
}

/** broker 派发/广播缝（`dispatch(userId, envelope)` + `publish`）。 */
export interface BrowserBroker {
  readonly kind: BrokerMode
  /** 将一次调用派发给该用户在线助手所在实例，等待其结局。 */
  dispatch(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome>
  /** 向远端频道广播一条通知（本地 broker 为无操作）。 */
  publish(notification: PgBrokerNotification): Promise<void>
  /** PG 模式下开始监听频道（本地 broker 无需）。 */
  listen?(): Promise<void>
  /** 释放连接/订阅（幂等友好；本地 broker 无需）。 */
  close?(): Promise<void>
}

export type LocalDispatchFn = (userId: string, envelope: BrowserBrokerEnvelope) => Promise<BrowserCallOutcome>

export interface LocalBrokerBridge {
  /** 本实例是否拥有该用户的在线助手连接。 */
  owns(userId: string): boolean
  /**
   * 本实例已进入 FIFO 队列头部的条目落到本地桥执行。
   * 仅由 dispatcher 排队后的活跃条目调用，不应用于远端入站通知（见 `accept`）。
   */
  dispatch: LocalDispatchFn
  /**
   * 远端经 NOTIFY 到达的调用进入本实例队列：复用同一 FIFO/会话绑定入口后执行并返回结局，
   * 保证远端调用与本地调用不会并发抢占同一浏览器（FR-021 / FR-026）。
   */
  accept(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome>
}

/** 进程内默认 broker：直接调用本实例派发函数，不经网络。 */
export class LocalBroker implements BrowserBroker {
  readonly kind = BROKER_LOCAL

  constructor(private readonly execute: LocalDispatchFn) {}

  dispatch(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome> {
    return this.execute(userId, envelope)
  }

  publish(_notification: PgBrokerNotification): Promise<void> {
    return Promise.resolve()
  }
}

/** `@opencode-ai/auth/db.connect` 的最小结构化形状（可注入假实现做单测）。 */
export interface PgNotifyClient {
  readonly $client: {
    listen(
      channel: string,
      onnotify: (payload: string) => void,
    ): Promise<{ unlisten(): Promise<void> }>
    notify(channel: string, payload?: string): Promise<void>
    close?(): Promise<void>
  }
}

/** broker 层错误（不再是 Outcome 的失败路径）：dispatcher 统一映射为结构化错误。 */
export class BrowserBrokerError extends Error {
  readonly code: BrowserErrorCode

  constructor(code: BrowserErrorCode) {
    super(`browser broker: ${code}`)
    this.name = "BrowserBrokerError"
    this.code = code
  }
}

export class BrowserBrokerPayloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BrowserBrokerPayloadError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function isEnvelope(value: unknown): value is BrowserBrokerEnvelope {
  if (!isRecord(value)) return false
  if (nonEmptyString(value.requestId) === null) return false
  if (nonEmptyString(value.sessionId) === null) return false
  if (nonEmptyString(value.tool) === null) return false
  if (!isRecord(value.args)) return false
  return typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
}

function isOutcome(value: unknown): value is BrowserCallOutcome {
  if (!isRecord(value)) return false
  if (value.ok === true) return "data" in value
  if (value.ok === false) {
    return nonEmptyString(value.code) !== null && typeof value.message === "string"
  }
  return false
}

/** 编码 PG 通知载荷：必需字段非空、可选 envelope/outcome 合法、UTF-8 ≤ 8000 字节。 */
export function encodePgBrokerPayload(notification: PgBrokerNotification): string {
  if (notification.kind !== "dispatch" && notification.kind !== "result") {
    throw new BrowserBrokerPayloadError("通知 kind 必须是 dispatch 或 result")
  }
  const instanceId = nonEmptyString(notification.instanceId)
  const requestId = nonEmptyString(notification.requestId)
  const userId = nonEmptyString(notification.userId)
  if (instanceId === null) throw new BrowserBrokerPayloadError("通知缺少 instanceId")
  if (requestId === null) throw new BrowserBrokerPayloadError("通知缺少 requestId")
  if (userId === null) throw new BrowserBrokerPayloadError("通知缺少 userId")

  const envelope = notification.envelope
  if (envelope !== undefined && !isEnvelope(envelope)) {
    throw new BrowserBrokerPayloadError("通知 envelope 非法")
  }
  const outcome = notification.outcome
  if (outcome !== undefined && !isOutcome(outcome)) {
    throw new BrowserBrokerPayloadError("通知 outcome 非法")
  }

  const body: Record<string, unknown> = {
    kind: notification.kind,
    instanceId,
    requestId,
    userId,
    ...(envelope === undefined ? {} : { envelope }),
    ...(outcome === undefined ? {} : { outcome }),
  }
  const text = JSON.stringify(body)
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > BROKER_PAYLOAD_MAX_BYTES) {
    throw new BrowserBrokerPayloadError(
      `通知载荷 ${bytes} 字节超过上限 ${BROKER_PAYLOAD_MAX_BYTES} 字节`,
    )
  }
  return text
}

/** 解码并校验 PG 通知载荷；畸形/缺字段/超限一律返回 `null`（不抛）。 */
export function decodePgBrokerPayload(text: string): PgBrokerNotification | null {
  if (typeof text !== "string") return null
  if (Buffer.byteLength(text, "utf8") > BROKER_PAYLOAD_MAX_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.kind !== "dispatch" && parsed.kind !== "result") return null
  const instanceId = nonEmptyString(parsed.instanceId)
  const requestId = nonEmptyString(parsed.requestId)
  const userId = nonEmptyString(parsed.userId)
  if (instanceId === null || requestId === null || userId === null) return null

  let envelope: BrowserBrokerEnvelope | undefined
  if ("envelope" in parsed && parsed.envelope !== undefined) {
    if (!isEnvelope(parsed.envelope)) return null
    envelope = parsed.envelope
  }
  let outcome: BrowserCallOutcome | undefined
  if ("outcome" in parsed && parsed.outcome !== undefined) {
    if (!isOutcome(parsed.outcome)) return null
    outcome = parsed.outcome
  }

  return {
    kind: parsed.kind,
    instanceId,
    requestId,
    userId,
    ...(envelope === undefined ? {} : { envelope }),
    ...(outcome === undefined ? {} : { outcome }),
  }
}

function unref(timer: { unref?: () => void }) {
  timer.unref?.()
}

export interface PgNotifyBrokerOptions {
  readonly env?: Record<string, string | undefined>
  readonly instanceId?: string
  readonly local: LocalBrokerBridge
  readonly channel?: string
  readonly connectDb?: (env: Record<string, string | undefined>) => PgNotifyClient
  /**
   * 远端 owner 排队等待上限（毫秒），加到 dispatch 等待计时上：调用超时从 owner 队首
   * 真正派发时才开始（与本地语义一致，排队超时由 owner 以 `session_busy` 返回）。
   */
  readonly queueTimeoutMs?: number
}

interface PendingRemote {
  readonly userId: string
  readonly resolve: (outcome: BrowserCallOutcome) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * PG `LISTEN/NOTIFY` broker（仅 `OPENHIVE_BROWSER_BROKER=pg` 启用；M1 默认不用）。
 *
 * - 本实例拥有用户在线助手时直接本地派发，省一次 NOTIFY 往返；
 * - 否则把 dispatch 通知广播到频道，拥有连接的实例监听后本地执行并广播 result；
 * - 构造期不建连，`connectDb` 在首次 `listen/publish/dispatch` 才调用。
 */
export class PgNotifyBroker implements BrowserBroker {
  readonly kind = BROKER_PG
  readonly instanceId: string

  private readonly env: Record<string, string | undefined>
  private readonly local: LocalBrokerBridge
  private readonly channel: string
  private readonly connectDb: (env: Record<string, string | undefined>) => PgNotifyClient
  private readonly queueWaitAllowanceMs: number
  private db: PgNotifyClient | undefined
  private listening: Promise<void> | undefined
  private subscription: { unlisten(): Promise<void> } | undefined
  private readonly pending = new Map<string, PendingRemote>()

  constructor(options: PgNotifyBrokerOptions) {
    this.env = options.env ?? process.env
    this.instanceId = options.instanceId ?? `inst_${randomBytes(8).toString("hex")}`
    this.local = options.local
    this.channel = options.channel ?? BROWSER_BROKER_CHANNEL
    this.connectDb = options.connectDb ?? ((env) => connect(env))
    const queueWait = options.queueTimeoutMs
    this.queueWaitAllowanceMs =
      queueWait !== undefined && Number.isFinite(queueWait) && queueWait > 0 ? Math.floor(queueWait) : 0
  }

  private client(): PgNotifyClient {
    if (this.db === undefined) this.db = this.connectDb(this.env)
    return this.db
  }

  listen(): Promise<void> {
    return this.ensureListening()
  }

  private ensureListening(): Promise<void> {
    if (this.listening !== undefined) return this.listening
    this.listening = (async () => {
      const subscription = await this.client().$client.listen(this.channel, (payload) =>
        this.handleNotification(payload),
      )
      this.subscription = subscription
    })().catch((error: unknown) => {
      this.listening = undefined
      throw error
    })
    return this.listening
  }

  async publish(notification: PgBrokerNotification): Promise<void> {
    const payload = encodePgBrokerPayload(notification)
    await this.client().$client.notify(this.channel, payload)
  }

  async dispatch(userId: string, envelope: BrowserBrokerEnvelope): Promise<BrowserCallOutcome> {
    if (this.local.owns(userId)) return this.local.dispatch(userId, envelope)
    try {
      await this.ensureListening()
    } catch (error) {
      void error
      throw new BrowserBrokerError("bridge_offline")
    }
    return new Promise<BrowserCallOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(envelope.requestId)
        reject(new BrowserBrokerError("timeout"))
      }, envelope.timeoutMs + this.queueWaitAllowanceMs)
      unref(timer)
      this.pending.set(envelope.requestId, { userId, resolve, reject, timer })
      void this.publish({
        kind: "dispatch",
        instanceId: this.instanceId,
        requestId: envelope.requestId,
        userId,
        envelope,
      }).catch((error: unknown) => {
        void error
        const current = this.pending.get(envelope.requestId)
        if (current === undefined) return
        this.pending.delete(envelope.requestId)
        clearTimeout(current.timer)
        reject(new BrowserBrokerError("bridge_offline"))
      })
    })
  }

  private handleNotification(raw: string): void {
    const notification = decodePgBrokerPayload(raw)
    if (notification === null) return
    if (notification.kind === "result") {
      const pending = this.pending.get(notification.requestId)
      if (pending === undefined || notification.outcome === undefined) return
      if (pending.userId !== notification.userId) return
      this.pending.delete(notification.requestId)
      clearTimeout(pending.timer)
      pending.resolve(notification.outcome)
      return
    }
    if (notification.instanceId === this.instanceId) return
    if (notification.envelope === undefined) return
    if (!this.local.owns(notification.userId)) return
    const envelope = notification.envelope
    // 远端入站必须经 owner 的队列/会话绑定入口 `accept`，不得直接调本地派发绕过 FIFO（FR-026/021）。
    void this.local
      .accept(notification.userId, envelope)
      .then((outcome) =>
        this.publish({
          kind: "result",
          instanceId: this.instanceId,
          requestId: notification.requestId,
          userId: notification.userId,
          outcome,
        }),
      )
      .catch(() => undefined)
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new BrowserBrokerError("bridge_offline"))
    }
    this.pending.clear()
    if (this.listening !== undefined) {
      try {
        await this.listening
      } catch (error) {
        void error
      }
    }
    const subscription = this.subscription
    this.subscription = undefined
    this.listening = undefined
    if (subscription !== undefined) {
      try {
        await subscription.unlisten()
      } catch (error) {
        void error
      }
    }
    const db = this.db
    this.db = undefined
    if (db !== undefined && typeof db.$client.close === "function") {
      try {
        await db.$client.close()
      } catch (error) {
        void error
      }
    }
  }
}

export interface CreateBrowserBrokerOptions {
  readonly instanceId?: string
  readonly connectDb?: (env: Record<string, string | undefined>) => PgNotifyClient
  readonly queueTimeoutMs?: number
}

/** 按 env 选 broker：缺省/非法 → `LocalBroker`；精确 `pg` → `PgNotifyBroker`（不预连库）。 */
export function createBrowserBroker(
  env: Record<string, string | undefined>,
  local: LocalBrokerBridge,
  options: CreateBrowserBrokerOptions = {},
): BrowserBroker {
  if (brokerModeOf(env) === BROKER_PG) {
    return new PgNotifyBroker({
      env,
      local,
      ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
      ...(options.connectDb === undefined ? {} : { connectDb: options.connectDb }),
      ...(options.queueTimeoutMs === undefined ? {} : { queueTimeoutMs: options.queueTimeoutMs }),
    })
  }
  return new LocalBroker(local.dispatch)
}
