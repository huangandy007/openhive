/**
 * T015 · 中继长连接客户端（FR-004 / FR-019 / FR-020 / FR-022）。
 *
 * 全部用假 WebSocket 与假定时器，不触网、不真实等待：
 * ① 首帧 auth → auth_ok 顺序、5s 认证超时、认证前不心跳；
 * ② 30s ping / 双向 ping-pong、stop 清理；
 * ③ call/result 信封、requestId 关联、串行顺序、超时丢弃迟到结果；
 * ④ 断线退避 1s→2s→4s…上限 60s、认证成功后重置、在途结果不落到新连接。
 */

import { describe, expect, test } from "bun:test"
import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_CLOSE_CODES,
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_RECONNECT_INITIAL_MS,
  BRIDGE_RECONNECT_MAX_MS,
  BRIDGE_REPLACED_MESSAGE,
  BRIDGE_VERSION,
  DEFAULT_TERMINAL_NAME,
} from "../src/constants"
import {
  BridgeToolError,
  RelayClient,
  backoffDelay,
  normalizeRelayServerUrl,
  type BridgeSocket,
  type RelayClientOptions,
  type RelayTimers,
  type ToolCall,
} from "../src/relay-client"

const SERVER_URL = "wss://openhive.example/openhive/browser-automation/bridge/ws"
const TOKEN = "bridge-token-1"
const BASE_NOW = 1_700_000_000_000

class FakeTimers implements RelayTimers {
  now = 0
  private nextId = 1
  private tasks = new Map<number, { at: number; fn: () => void }>()

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++
    this.tasks.set(id, { at: this.now + Math.max(0, ms), fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.tasks.delete(handle)
  }

  advance(ms: number): void {
    const target = this.now + Math.max(0, ms)
    for (;;) {
      let nextId: number | undefined
      let nextAt = Number.POSITIVE_INFINITY
      for (const [id, task] of this.tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextId = id
          nextAt = task.at
        }
      }
      if (nextId === undefined) break
      const task = this.tasks.get(nextId)!
      this.tasks.delete(nextId)
      this.now = task.at
      task.fn()
    }
    this.now = target
  }

  pendingDelays(): number[] {
    return [...this.tasks.values()].map((task) => task.at - this.now).sort((a, b) => a - b)
  }

  nextDelay(): number | undefined {
    return this.pendingDelays()[0]
  }
}

class FakeSocket implements BridgeSocket {
  sent: string[] = []
  closes: { code?: number; reason?: string }[] = []
  sendError: Error | undefined
  closeError: Error | undefined
  onOpen?: () => void
  onMessage?: (data: unknown) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: unknown) => void

  send(data: string): void {
    if (this.sendError !== undefined) throw this.sendError
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason })
    if (this.closeError !== undefined) throw this.closeError
  }

  open(): void {
    this.onOpen?.()
  }

  message(frame: unknown): void {
    this.onMessage?.(typeof frame === "string" ? frame : JSON.stringify(frame))
  }

  serverClose(code = 1006, reason = ""): void {
    this.onClose?.(code, reason)
  }

  serverError(error: unknown): void {
    this.onError?.(error)
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((text) => {
      const value: unknown = JSON.parse(text)
      if (!isRecord(value)) throw new Error(`帧不是 JSON 对象：${text}`)
      return value
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

class SocketFactory {
  sockets: FakeSocket[] = []
  urls: string[] = []

  create = (url: string): BridgeSocket => {
    this.urls.push(url)
    const socket = new FakeSocket()
    this.sockets.push(socket)
    return socket
  }

  get last(): FakeSocket {
    const socket = this.sockets[this.sockets.length - 1]
    if (socket === undefined) throw new Error("尚未创建 WebSocket")
    return socket
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createClient(options: Partial<RelayClientOptions> = {}) {
  const timers = new FakeTimers()
  const sockets = new SocketFactory()
  const authenticated: { connectionId: string }[] = []
  const disconnected: { code: number; reason: string }[] = []
  const authFailed: { reason: string }[] = []
  const replaced: { code: number; reason: string; message: string }[] = []
  const errors: unknown[] = []
  const client = new RelayClient({
    serverUrl: SERVER_URL,
    token: TOKEN,
    terminalName: "办公室电脑",
    version: BRIDGE_VERSION,
    timers,
    webSocketFactory: sockets.create,
    now: () => BASE_NOW + timers.now,
    onAuthenticated: (info) => authenticated.push(info),
    onDisconnected: (info) => disconnected.push(info),
    onAuthFailed: (info) => authFailed.push(info),
    onReplaced: (info) => replaced.push(info),
    onError: (error) => errors.push(error),
    ...options,
  })
  return { client, timers, sockets, authenticated, disconnected, authFailed, replaced, errors }
}

async function goOnline(harness: ReturnType<typeof createClient>, connectionId = "bcon_1"): Promise<FakeSocket> {
  harness.client.start()
  const socket = harness.sockets.last
  socket.open()
  socket.message({ type: "auth_ok", connectionId })
  await flush()
  return socket
}

function resultFrames(socket: FakeSocket): Record<string, unknown>[] {
  return socket.frames().filter((frame) => frame.type === "result")
}

describe("中继连接握手与心跳（FR-004 / FR-019 / FR-022）", () => {
  test("FR-022 主动外连 serverUrl，open 后首帧必须是 auth（含 token/terminalName/version）", () => {
    const harness = createClient()
    harness.client.start()
    expect(harness.sockets.urls).toEqual([SERVER_URL])
    const socket = harness.sockets.last
    expect(socket.sent).toEqual([])

    socket.open()
    expect(socket.frames()).toEqual([
      { type: "auth", token: TOKEN, terminalName: "办公室电脑", version: BRIDGE_VERSION },
    ])
  })

  test("FR-004 auth 帧缺省终端名/版本取本地常量（不硬编码进服务端）", () => {
    const harness = createClient({ terminalName: undefined, version: undefined })
    harness.client.start()
    const socket = harness.sockets.last
    socket.open()
    expect(socket.frames()[0]).toEqual({
      type: "auth",
      token: TOKEN,
      terminalName: DEFAULT_TERMINAL_NAME,
      version: BRIDGE_VERSION,
    })
  })

  test("FR-019 首帧认证：auth_ok 前不启动心跳，auth_ok 后记录 connectionId 并每 30s ping", async () => {
    const harness = createClient()
    harness.client.start()
    const socket = harness.sockets.last
    socket.open()
    expect(socket.frames()).toHaveLength(1)

    socket.message({ type: "auth_ok", connectionId: "bcon_9" })
    await flush()
    expect(harness.authenticated).toEqual([{ connectionId: "bcon_9" }])
    expect(harness.client.connectionId).toBe("bcon_9")
    expect(BRIDGE_PING_INTERVAL_MS).toBe(30000)

    // auth 超时计时在 auth_ok 后清除：过 5s 不关连接。
    harness.timers.advance(BRIDGE_AUTH_TIMEOUT_MS)
    expect(socket.closes).toHaveLength(0)
    expect(socket.frames()).toHaveLength(1)

    harness.timers.advance(25000)
    expect(socket.frames()).toEqual([
      { type: "auth", token: TOKEN, terminalName: "办公室电脑", version: BRIDGE_VERSION },
      { type: "ping", ts: BASE_NOW + 30000 },
    ])

    harness.timers.advance(30000)
    expect(socket.frames()[2]).toEqual({ type: "ping", ts: BASE_NOW + 60000 })

    // 双向 ping：服务端发 ping 时回同 ts 的 pong。
    socket.message({ type: "ping", ts: 777 })
    expect(socket.frames()[3]).toEqual({ type: "pong", ts: 777 })
  })

  test("FR-019 认证超时：5s 内没有 auth_ok → 关闭连接（4401）并按退避重连", () => {
    const harness = createClient()
    harness.client.start()
    const socket = harness.sockets.last
    socket.open()

    harness.timers.advance(BRIDGE_AUTH_TIMEOUT_MS - 1)
    expect(socket.closes).toHaveLength(0)
    harness.timers.advance(1)

    expect(socket.closes).toEqual([{ code: 4401, reason: "auth_timeout" }])
    expect(harness.authFailed).toEqual([{ reason: "auth_timeout" }])
    expect(harness.disconnected).toHaveLength(0)
    expect(harness.timers.nextDelay()).toBe(1000)
  })

  test("FR-019 auth_ok 之前收到非 auth_ok 帧或空 connectionId 视为认证失败并关闭", async () => {
    for (const badFrame of [
      { type: "call", requestId: "req_early", tool: "read_page", args: {}, timeoutMs: 1000 },
      { type: "auth_ok", connectionId: "" },
      { type: "auth_ok" },
      { type: "unexpected" },
    ]) {
      const harness = createClient()
      harness.client.start()
      const socket = harness.sockets.last
      socket.open()
      socket.message(badFrame)
      await flush()

      expect(socket.closes).toHaveLength(1)
      expect(socket.closes[0]!.code).toBe(4401)
      expect(harness.authFailed).toHaveLength(1)
      expect(harness.authenticated).toHaveLength(0)
      expect(harness.timers.nextDelay()).toBe(1000)
    }
  })
})

describe("call / result 信封与顺序（FR-022）", () => {
  test("已注册 handler：requestId 对应、成功信封含 data 且无 error", async () => {
    const seen: ToolCall[] = []
    const harness = createClient({
      handlers: {
        read_page: (call) => {
          seen.push(call)
          return { snapshotId: "snap_1", title: "线索列表" }
        },
      },
    })
    const socket = await goOnline(harness)

    socket.message({
      type: "call",
      requestId: "req_1",
      tool: "read_page",
      args: { focus: "表单A" },
      timeoutMs: 30000,
    })
    await flush()

    expect(seen).toEqual([
      { requestId: "req_1", tool: "read_page", args: { focus: "表单A" }, timeoutMs: 30000 },
    ])
    const results = resultFrames(socket)
    expect(results).toEqual([
      {
        type: "result",
        requestId: "req_1",
        ok: true,
        data: { snapshotId: "snap_1", title: "线索列表" },
      },
    ])
    expect("error" in results[0]!).toBe(false)
  })

  test("未注册工具默认返回结构化 error；handler 抛 BridgeToolError 保留 code/message，普通异常归一 internal_error", async () => {
    const harness = createClient({
      handlers: {
        need_login: () => {
          throw new BridgeToolError("auth_required", "请先在浏览器完成登录")
        },
        crash: () => {
          throw new Error("page crashed")
        },
      },
    })
    const socket = await goOnline(harness)

    socket.message({ type: "call", requestId: "req_unknown", tool: "nope", args: {}, timeoutMs: 30000 })
    await flush()
    socket.message({ type: "call", requestId: "req_auth", tool: "need_login", args: {}, timeoutMs: 30000 })
    await flush()
    socket.message({ type: "call", requestId: "req_crash", tool: "crash", args: {}, timeoutMs: 30000 })
    await flush()

    const results = resultFrames(socket)
    expect(results).toEqual([
      {
        type: "result",
        requestId: "req_unknown",
        ok: false,
        error: { code: "unknown_tool", message: "未注册的工具：nope" },
      },
      {
        type: "result",
        requestId: "req_auth",
        ok: false,
        error: { code: "auth_required", message: "请先在浏览器完成登录" },
      },
      {
        type: "result",
        requestId: "req_crash",
        ok: false,
        error: { code: "internal_error", message: "page crashed" },
      },
    ])
    for (const result of results) {
      expect("data" in result).toBe(false)
    }
  })

  test("FR-022 串行顺序：多个 call 同时到达时按到达顺序执行，结果按 requestId 逐个返回", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<{ n: number }>>>()
    const started: string[] = []
    const harness = createClient({
      handlers: {
        read_page: async (call) => {
          started.push(call.requestId)
          const gate = gates.get(call.requestId)!
          return await gate.promise
        },
      },
    })
    const socket = await goOnline(harness)
    gates.set("req_1", deferred<{ n: number }>())
    gates.set("req_2", deferred<{ n: number }>())

    socket.message({ type: "call", requestId: "req_1", tool: "read_page", args: { focus: "甲" }, timeoutMs: 500 })
    socket.message({ type: "call", requestId: "req_2", tool: "read_page", args: { focus: "乙" }, timeoutMs: 500 })
    await flush()

    expect(started).toEqual(["req_1"])
    expect(resultFrames(socket)).toEqual([])

    gates.get("req_1")!.resolve({ n: 1 })
    await flush()
    expect(started).toEqual(["req_1", "req_2"])
    expect(resultFrames(socket)).toEqual([
      { type: "result", requestId: "req_1", ok: true, data: { n: 1 } },
    ])

    gates.get("req_2")!.resolve({ n: 2 })
    await flush()
    expect(resultFrames(socket)).toEqual([
      { type: "result", requestId: "req_1", ok: true, data: { n: 1 } },
      { type: "result", requestId: "req_2", ok: true, data: { n: 2 } },
    ])
  })

  test("FR-022 调用超时：到期回 timeout 错误并丢弃迟到结果（幂等），下一次调用正常返回", async () => {
    const slow = deferred<{ late: boolean }>()
    const harness = createClient({
      handlers: {
        slow_tool: () => slow.promise,
        quick_tool: () => ({ fresh: true }),
      },
    })
    const socket = await goOnline(harness)

    socket.message({ type: "call", requestId: "req_slow", tool: "slow_tool", args: {}, timeoutMs: 100 })
    await flush()
    harness.timers.advance(100)
    await flush()
    const timeoutResult = {
      type: "result",
      requestId: "req_slow",
      ok: false,
      error: { code: "timeout", message: "工具执行超时" },
    }
    expect(resultFrames(socket)).toEqual([timeoutResult])

    slow.resolve({ late: true })
    await flush()
    expect(resultFrames(socket)).toEqual([timeoutResult])

    socket.message({ type: "call", requestId: "req_quick", tool: "quick_tool", args: {}, timeoutMs: 500 })
    await flush()
    expect(resultFrames(socket)).toEqual([
      timeoutResult,
      { type: "result", requestId: "req_quick", ok: true, data: { fresh: true } },
    ])
  })

  test("FR-022 handler 永不 settle：超时后任务收敛并推进队列，后续排队调用继续执行", async () => {
    const order: string[] = []
    const harness = createClient({
      handlers: {
        stuck_tool: (call) => {
          order.push(`start:${call.requestId}`)
          return new Promise(() => {})
        },
        quick_tool: (call) => {
          order.push(`start:${call.requestId}`)
          return { done: true }
        },
      },
    })
    const socket = await goOnline(harness)

    socket.message({ type: "call", requestId: "req_stuck", tool: "stuck_tool", args: {}, timeoutMs: 100 })
    socket.message({ type: "call", requestId: "req_next", tool: "quick_tool", args: {}, timeoutMs: 500 })
    await flush()
    expect(order).toEqual(["start:req_stuck"])
    expect(resultFrames(socket)).toEqual([])

    harness.timers.advance(100)
    await flush()
    expect(order).toEqual(["start:req_stuck", "start:req_next"])
    expect(resultFrames(socket)).toEqual([
      {
        type: "result",
        requestId: "req_stuck",
        ok: false,
        error: { code: "timeout", message: "工具执行超时" },
      },
      { type: "result", requestId: "req_next", ok: true, data: { done: true } },
    ])
    harness.client.stop()
  })

  test("handler 成功结果无法 JSON 序列化时回结构化 internal_error（不炸连接）", async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const harness = createClient({
      handlers: {
        bad_result: () => circular,
      },
    })
    const socket = await goOnline(harness)

    socket.message({ type: "call", requestId: "req_bad", tool: "bad_result", args: {}, timeoutMs: 500 })
    await flush()

    expect(resultFrames(socket)).toEqual([
      {
        type: "result",
        requestId: "req_bad",
        ok: false,
        error: { code: "internal_error", message: "工具结果无法序列化" },
      },
    ])
    expect(harness.client.connectionId).toBe("bcon_1")
  })
})

describe("断线重连与关闭（FR-020 / FR-022）", () => {
  test("退避序列 1s→2s→4s→…→上限 60s；连接工厂抛错同样进入重连", () => {
    expect(backoffDelay(0)).toBe(BRIDGE_RECONNECT_INITIAL_MS)
    expect(backoffDelay(1)).toBe(2000)
    expect(backoffDelay(2)).toBe(4000)
    expect(backoffDelay(20)).toBe(BRIDGE_RECONNECT_MAX_MS)

    const harness = createClient()
    harness.client.start()
    const delays: number[] = []
    for (let index = 0; index < 8; index += 1) {
      const socket = harness.sockets.last
      socket.serverClose(1006, "dropped")
      const delay = harness.timers.nextDelay()
      expect(delay).toBeDefined()
      delays.push(delay!)
      harness.timers.advance(delay!)
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])

    const throwing = createClient({
      webSocketFactory: () => {
        throw new Error("cannot create socket")
      },
    })
    throwing.client.start()
    expect(throwing.sockets.sockets).toHaveLength(0)
    expect(throwing.errors).toHaveLength(1)
    expect(throwing.timers.nextDelay()).toBe(1000)
    throwing.timers.advance(1000)
    expect(throwing.timers.nextDelay()).toBe(2000)
  })

  test("连接认证成功后重置退避：下次断线从 1000ms 重新开始", async () => {
    const harness = createClient()
    harness.client.start()
    harness.sockets.last.serverClose(1006, "drop-1")
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.timers.advance(1000)
    harness.sockets.last.serverClose(1006, "drop-2")
    expect(harness.timers.nextDelay()).toBe(2000)
    harness.timers.advance(2000)

    const socket = harness.sockets.last
    socket.open()
    socket.message({ type: "auth_ok", connectionId: "bcon_ok" })
    await flush()
    expect(harness.authenticated).toEqual([{ connectionId: "bcon_ok" }])

    socket.serverClose(1006, "drop-3")
    expect(harness.timers.nextDelay()).toBe(1000)
  })

  test("FR-020 断线时在途结果丢弃，不落到重连后的新连接；新连接可继续处理新调用", async () => {
    const slow = deferred<{ stale: boolean }>()
    const harness = createClient({
      handlers: {
        slow_tool: () => slow.promise,
        quick_tool: () => ({ fresh: true }),
      },
    })
    const oldSocket = await goOnline(harness, "bcon_old")
    oldSocket.message({ type: "call", requestId: "req_old", tool: "slow_tool", args: {}, timeoutMs: 30000 })
    await flush()

    oldSocket.serverClose(1006, "gone")
    await flush()
    expect(harness.disconnected).toEqual([{ code: 1006, reason: "gone" }])
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.timers.advance(1000)

    const newSocket = harness.sockets.last
    expect(newSocket).not.toBe(oldSocket)
    newSocket.open()
    newSocket.message({ type: "auth_ok", connectionId: "bcon_new" })
    await flush()
    expect(harness.authenticated.map((info) => info.connectionId)).toEqual(["bcon_old", "bcon_new"])

    newSocket.message({ type: "call", requestId: "req_new", tool: "quick_tool", args: {}, timeoutMs: 30000 })
    await flush()
    slow.resolve({ stale: true })
    await flush()

    expect(resultFrames(newSocket)).toEqual([
      { type: "result", requestId: "req_new", ok: true, data: { fresh: true } },
    ])
    expect(resultFrames(newSocket).some((frame) => frame.requestId === "req_old")).toBe(false)
  })

  test("FR-020 断线重连：永不 settle 的旧 handler 不阻塞新连接的调用（epoch 重置队列）", async () => {
    const order: string[] = []
    const harness = createClient({
      handlers: {
        stuck_tool: (call) => {
          order.push(`start:${call.requestId}`)
          return new Promise(() => {})
        },
        quick_tool: (call) => {
          order.push(`start:${call.requestId}`)
          return { fresh: true }
        },
      },
    })
    const oldSocket = await goOnline(harness, "bcon_old")
    oldSocket.message({ type: "call", requestId: "req_old", tool: "stuck_tool", args: {}, timeoutMs: 30000 })
    await flush()
    expect(order).toEqual(["start:req_old"])

    oldSocket.serverClose(1006, "gone")
    await flush()
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.timers.advance(1000)
    await flush()

    const newSocket = harness.sockets.last
    expect(newSocket).not.toBe(oldSocket)
    newSocket.open()
    newSocket.message({ type: "auth_ok", connectionId: "bcon_new" })
    await flush()

    newSocket.message({ type: "call", requestId: "req_new", tool: "quick_tool", args: {}, timeoutMs: 500 })
    await flush()
    expect(order).toEqual(["start:req_old", "start:req_new"])
    expect(resultFrames(newSocket)).toEqual([
      { type: "result", requestId: "req_new", ok: true, data: { fresh: true } },
    ])
    expect(resultFrames(oldSocket)).toEqual([])
    harness.client.stop()
  })

  test("FR-019/020 被新连接替换（4001）：终止重连并回调固定中文提示，避免同 token 双实例互踢", async () => {
    const harness = createClient()
    const socket = await goOnline(harness)

    socket.serverClose(BRIDGE_CLOSE_CODES.replaced, "replaced by new connection")
    await flush()

    expect(harness.replaced).toEqual([
      {
        code: BRIDGE_CLOSE_CODES.replaced,
        reason: "replaced by new connection",
        message: BRIDGE_REPLACED_MESSAGE,
      },
    ])
    expect(harness.disconnected).toEqual([
      { code: BRIDGE_CLOSE_CODES.replaced, reason: "replaced by new connection" },
    ])
    expect(harness.authFailed).toEqual([])
    expect(harness.timers.pendingDelays()).toEqual([])

    harness.timers.advance(120000)
    harness.client.start()
    expect(harness.sockets.sockets).toHaveLength(1)
    harness.client.stop()
    expect(socket.closes).toHaveLength(0)
  })

  test("保留 4401/4408/1001 语义：4401 回调认证失败并可重连，4408 心跳超时按退避重连，1001 不误判替换", async () => {
    const harness = createClient()
    const first = await goOnline(harness, "bcon_1")
    first.serverClose(BRIDGE_CLOSE_CODES.authFailed, "binding revoked")
    await flush()
    expect(harness.authFailed).toEqual([{ reason: "closed_4401" }])
    expect(harness.replaced).toEqual([])
    expect(harness.timers.nextDelay()).toBe(1000)

    harness.timers.advance(1000)
    const second = harness.sockets.last
    second.open()
    second.message({ type: "auth_ok", connectionId: "bcon_2" })
    await flush()
    second.serverClose(BRIDGE_CLOSE_CODES.heartbeatTimeout, "heartbeat timeout")
    await flush()
    expect(harness.authFailed).toHaveLength(1)
    expect(harness.replaced).toEqual([])
    expect(harness.timers.nextDelay()).toBe(1000)

    harness.timers.advance(1000)
    const third = harness.sockets.last
    third.open()
    third.message({ type: "auth_ok", connectionId: "bcon_3" })
    await flush()
    third.serverClose(BRIDGE_CLOSE_CODES.serverClosing, "server closing")
    await flush()
    expect(harness.replaced).toEqual([])
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.client.stop()
  })

  test("FR-022 socket.onError：用合法关闭码 1011 关闭、只 emit 一次错误并进入重连（不泄漏）", async () => {
    const harness = createClient()
    const socket = await goOnline(harness)
    const failure = new Error("network reset")

    socket.serverError(failure)
    await flush()

    expect(socket.closes).toEqual([{ code: BRIDGE_CLOSE_CODES.internalError, reason: "socket error" }])
    expect([1004, 1005, 1006, 1015]).not.toContain(socket.closes[0]!.code)
    expect(harness.errors).toEqual([failure])
    expect(harness.client.connectionId).toBeUndefined()
    expect(harness.disconnected).toEqual([
      { code: BRIDGE_CLOSE_CODES.internalError, reason: "socket error" },
    ])
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.client.stop()
  })

  test("FR-022 socket.send 抛错：用合法关闭码 1011 关闭、只 emit 一次错误并重连（不泄漏）", async () => {
    const harness = createClient()
    const socket = await goOnline(harness)
    const failure = new Error("write EPIPE")
    socket.sendError = failure

    harness.timers.advance(BRIDGE_PING_INTERVAL_MS)
    await flush()

    expect(socket.closes).toEqual([{ code: BRIDGE_CLOSE_CODES.internalError, reason: "send failed" }])
    expect([1004, 1005, 1006, 1015]).not.toContain(socket.closes[0]!.code)
    expect(harness.errors).toEqual([failure])
    expect(harness.client.connectionId).toBeUndefined()
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.client.stop()
  })

  test("FR-022 close 自身抛错时也只 emit 一次原始错误，状态照常清理并重连", async () => {
    const harness = createClient()
    const socket = await goOnline(harness)
    const failure = new Error("boom")
    socket.closeError = new Error("close failed")

    socket.serverError(failure)
    await flush()

    expect(socket.closes).toEqual([{ code: BRIDGE_CLOSE_CODES.internalError, reason: "socket error" }])
    expect(harness.errors).toEqual([failure])
    expect(harness.client.connectionId).toBeUndefined()
    expect(harness.timers.nextDelay()).toBe(1000)
    harness.client.stop()
  })

  test("stop() 干净关闭：关闭码 1000、清掉心跳/重连定时器、幂等且不再重连", async () => {
    const harness = createClient()
    const socket = await goOnline(harness)

    harness.client.stop()
    expect(socket.closes).toEqual([{ code: 1000, reason: "stopped" }])
    harness.client.stop()
    expect(socket.closes).toHaveLength(1)

    harness.timers.advance(120000)
    expect(socket.frames()).toHaveLength(1)
    expect(harness.sockets.sockets).toHaveLength(1)

    const waiting = createClient()
    waiting.client.start()
    waiting.sockets.last.serverClose(1006, "down")
    expect(waiting.timers.nextDelay()).toBe(1000)
    waiting.client.stop()
    waiting.timers.advance(120000)
    expect(waiting.sockets.sockets).toHaveLength(1)
    expect(waiting.timers.pendingDelays()).toEqual([])
  })

  test("stop() 后迟到 handler 结果不发送", async () => {
    const gate = deferred<{ late: boolean }>()
    const harness = createClient({ handlers: { slow_tool: () => gate.promise } })
    const socket = await goOnline(harness)

    socket.message({ type: "call", requestId: "req_stop", tool: "slow_tool", args: {}, timeoutMs: 30000 })
    await flush()
    harness.client.stop()
    gate.resolve({ late: true })
    await flush()

    expect(resultFrames(socket)).toEqual([])
  })
})

describe("FR-001/FR-003/FR-022 serverUrl 协议派生与归一", () => {
  test("FR-022 http→ws、https→wss，ws/wss 原样透传；RelayClient 按归一后地址外连", () => {
    expect(normalizeRelayServerUrl("http://127.0.0.1:4096/openhive/browser-automation/bridge/ws")).toBe(
      "ws://127.0.0.1:4096/openhive/browser-automation/bridge/ws",
    )
    expect(normalizeRelayServerUrl("https://remote.example:9443/openhive/browser-automation/bridge/ws")).toBe(
      "wss://remote.example:9443/openhive/browser-automation/bridge/ws",
    )
    expect(normalizeRelayServerUrl("ws://localhost/openhive/browser-automation/bridge/ws")).toBe(
      "ws://localhost/openhive/browser-automation/bridge/ws",
    )
    expect(normalizeRelayServerUrl("wss://remote.example/ws")).toBe("wss://remote.example/ws")

    const sockets: FakeSocket[] = []
    const client = new RelayClient({
      serverUrl: "http://127.0.0.1:4096/openhive/browser-automation/bridge/ws",
      token: TOKEN,
      webSocketFactory: (url) => {
        expect(url).toBe("ws://127.0.0.1:4096/openhive/browser-automation/bridge/ws")
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
    })
    client.start()
    expect(sockets.length).toBe(1)
    client.stop()
  })
})

describe("FR-002 桥自检诊断随 auth/ping 上报", () => {
  test("FR-002 auth 帧与 ping 帧携带 diagnostics.browser；仅可用/未知时省略", async () => {
    let 当前: "not_found" | "busy" | "available" | undefined = "not_found"
    const harness = createClient({ diagnostics: () => (当前 === undefined ? undefined : { browser: 当前 }) })
    harness.client.start()
    const socket = harness.sockets.last
    socket.open()
    expect(socket.frames()[0]).toEqual({
      type: "auth",
      token: TOKEN,
      terminalName: "办公室电脑",
      version: BRIDGE_VERSION,
      diagnostics: { browser: "not_found" },
    })
    socket.message({ type: "auth_ok", connectionId: "bcon_diag" })
    await flush()

    当前 = "busy"
    harness.timers.advance(BRIDGE_PING_INTERVAL_MS)
    const ping = socket.frames().find((frame) => frame.type === "ping")
    expect(ping).toEqual({ type: "ping", ts: expect.any(Number), diagnostics: { browser: "busy" } })

    当前 = undefined
    harness.timers.advance(BRIDGE_PING_INTERVAL_MS)
    const pings = socket.frames().filter((frame) => frame.type === "ping")
    expect("diagnostics" in pings[pings.length - 1]!).toBe(false)
    harness.client.stop()
  })
})

describe("FR-002 服务端 recheck 帧触发浏览器重连", () => {
  test("FR-002 recheck → 调用重连回调并回 recheck_result（附最新诊断）", async () => {
    let rechecks = 0
    const harness = createClient({
      diagnostics: () => ({ browser: "unavailable" }),
      recheck: async () => {
        rechecks += 1
      },
    })
    harness.client.start()
    const socket = harness.sockets.last
    socket.open()
    socket.message({ type: "auth_ok", connectionId: "bcon_recheck" })
    await flush()

    socket.message({ type: "recheck", requestId: "r_1" })
    await flush()
    expect(rechecks).toBe(1)
    expect(socket.frames().find((frame) => frame.type === "recheck_result")).toEqual({
      type: "recheck_result",
      requestId: "r_1",
      diagnostics: { browser: "unavailable" },
    })
    harness.client.stop()
  })
})

describe("FR-015 错误帧附带快照/截图字段", () => {
  test("FR-015 handler 抛 BridgeToolError(attachments) 时 result.error 透传 snapshot/screenshot/screenshotOmitted", async () => {
    const snapshot = { snapshotId: "snap_1", url: "https://x", title: "t", forms: [], tables: [], buttons: [], notices: [], truncated: false, focusHint: null, bytes: 10 }
    const harness = createClient({
      handlers: {
        read_page: () => {
          throw new BridgeToolError("page_mismatch", "页面不符", {
            snapshot,
            screenshotOmitted: true,
          })
        },
        read_table: () => {
          throw new BridgeToolError("element_not_found", "找不到", {
            snapshot,
            screenshot: { mimeType: "image/png", data: "QUJD" },
          })
        },
      },
    })
    const socket = await goOnline(harness)
    socket.message({ type: "call", requestId: "req_1", tool: "read_page", args: {}, timeoutMs: 1000 })
    socket.message({ type: "call", requestId: "req_2", tool: "read_table", args: {}, timeoutMs: 1000 })
    await flush()
    const results = socket.frames().filter((frame) => frame.type === "result")
    expect(results[0]).toEqual({
      type: "result",
      requestId: "req_1",
      ok: false,
      error: { code: "page_mismatch", message: "页面不符", snapshot, screenshotOmitted: true },
    })
    expect(results[1]).toEqual({
      type: "result",
      requestId: "req_2",
      ok: false,
      error: {
        code: "element_not_found",
        message: "找不到",
        snapshot,
        screenshot: { mimeType: "image/png", data: "QUJD" },
      },
    })
    harness.client.stop()
  })
})
