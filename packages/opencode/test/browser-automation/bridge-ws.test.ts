import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { DatabaseRouter } from "@opencode-ai/core/database/router"
import { BROWSER_AUTOMATION_ENABLED_ENV } from "@opencode-ai/auth/browser-automation"
import { pairBrowserBridge, revokeBridge, type VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { BrowserHub, BRIDGE_CLOSE, type BridgeTransport, type OnlineBridgeConnection } from "@/server/openhive/browser-relay"
import { OpenhiveBrowserAutomation } from "@/server/openhive/browser-automation"
import { OpenhivePg } from "@/server/openhive/pg"
import { UserIdentity } from "@/server/user-identity"
import { userIdentityLayer } from "@/server/routes/instance/httpapi/middleware/user-identity"
import { WebSocketTracker } from "@/server/routes/instance/httpapi/websocket-tracker"
import { testEffect } from "../lib/effect"

/**
 * 028 T007 · 桥长连接接入（FR-020 / FR-021 / FR-022）。
 *
 * 两层判据：
 * ① `BrowserHub` 单元（可注入短超时、假 transport）：首帧 auth 校验/超时、ping/pong、
 *    心脏超时离线、同用户替换旧连接、中继缝 `send/onFrame/onDisconnect`、服务关闭收尾；
 * ② 路由真栈（`createRoutes` + Cookie 身份门 + 真 PGlite + 真 Node HTTP/WS）：
 *    `GET /bridge/ws` 精确豁免、status 的 offline/ready 推导、无效/撤销 token 4401、
 *    替换旧连接、心跳超时 4408、`WebSocketTracker.closeAll` 收尾、功能关闭 404。
 *
 * 测试中的 `BrowserHub` 只把心跳超时压短（400ms）避免等待生产默认 90s；auth 超时保持
 * 生产 5s（首帧超时的快速验证在 Hub 单元层用 40ms 注入），这样「无效 token 立即 4401」的
 * 断言不会因 auth 超时兜底而假绿（拆掉 auth 校验 → 用例红）。
 */

setDefaultTimeout(30_000)

const SECRET = "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3"

const 我: TokenSubject = { id: "u-ws-auth", policeNo: "983101", name: "甲民警", isAdmin: false }
const 乙: TokenSubject = { id: "u-ws-invalid", policeNo: "983102", name: "乙民警", isAdmin: false }
const 丙: TokenSubject = { id: "u-ws-revoked", policeNo: "983103", name: "丙民警", isAdmin: false }
const 丁: TokenSubject = { id: "u-ws-replace", policeNo: "983104", name: "丁民警", isAdmin: false }
const 戊: TokenSubject = { id: "u-ws-heartbeat", policeNo: "983105", name: "戊民警", isAdmin: false }
const 己: TokenSubject = { id: "u-ws-shutdown", policeNo: "983106", name: "己民警", isAdmin: false }
const 庚: TokenSubject = { id: "u-ws-gate", policeNo: "983107", name: "庚民警", isAdmin: false }
const 壬: TokenSubject = { id: "u-ws-disabled", policeNo: "983109", name: "壬民警", isAdmin: false }
const 子: TokenSubject = { id: "u-ws-lastseen", policeNo: "983110", name: "子民警", isAdmin: false }
const 丑: TokenSubject = { id: "u-ws-revoke", policeNo: "983111", name: "丑民警", isAdmin: false }
const 寅: TokenSubject = { id: "u-ws-repair", policeNo: "983112", name: "寅民警", isAdmin: false }

const 用户们 = [我, 乙, 丙, 丁, 戊, 己, 庚, 壬, 子, 丑, 寅]

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-ba-ws-"))
const restoreWs = restorePoint({
  OPENHIVE_WORKSPACE_ROOT: 沙箱根,
  OPENHIVE_DATA_ROOT: join(沙箱根, "data"),
})
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

const OPEN = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
}

// 路由层共用一个可注入的 Hub；`lastSeenWriteIntervalMs: 0` 让每次消息都尝试刷新
// `last_seen_at`（真库推进用例需要）；每个用例用独立用户 + afterEach closeAll 隔离。
const hub = new BrowserHub({
  authTimeoutMs: 5000,
  heartbeatTimeoutMs: 400,
  lastSeenWriteIntervalMs: 0,
})

// 极简路由只挂浏览器自动化出口 + 兜底路由；兜底路由让「相邻路径仍需身份门」可观测
// （与生产完整路由树的 uiRoute 兜底同形：未匹配的业务路径会先过全局中间件，否则直接 404）。
const catchAllRoute = HttpRouter.use((router) =>
  router.add("*", "/*", () => Effect.succeed(HttpServerResponse.text("fallback"))),
)

const appRoutes = Layer.mergeAll(OpenhiveBrowserAutomation.createRoutes({ hub }), catchAllRoute).pipe(
  Layer.provide(OpenhivePg.layer),
  Layer.provide(
    userIdentityLayer.pipe(
      Layer.provide(UserIdentity.Config.layer),
      Layer.provide(DatabaseRouter.layer()),
    ),
  ),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(OPEN))),
)

const servedRoutes = HttpRouter.serve(appRoutes, { disableListenLog: true, disableLogger: true }).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
  Layer.provideMerge(AppNodeBuilder.build(WebSocketTracker.node)),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)

const it = testEffect(servedRoutes)

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined
const 绑定 = new Map<string, { token: string; bridgeId: string }>()

const 环境键 = [BROWSER_AUTOMATION_ENABLED_ENV] as const
let 环境原值: Array<readonly [string, string | undefined]> = []

beforeEach(() => {
  环境原值 = 环境键.map((key) => [key, process.env[key]] as const)
  process.env[BROWSER_AUTOMATION_ENABLED_ENV] = "1"
})

afterEach(() => {
  hub.closeAll()
  for (const [key, value] of 环境原值) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of 用户们) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
    `)
    const paired = await pairBrowserBridge(pg.db, {
      userId: subject.id,
      code: `code-${subject.id}`,
      terminalName: "办公室电脑",
    })
    绑定.set(subject.id, paired)
  }
})

afterAll(async () => {
  restoreWs()
  restoreDefaultPassword()
  restoreWorker()
  rmSync(沙箱根, { recursive: true, force: true })
  await pg?.stop()
})

function tokenOf(subject: TokenSubject): string {
  const paired = 绑定.get(subject.id)
  if (!paired) throw new Error(`测试夹具缺少配对：${subject.id}`)
  return paired.token
}

// ---------------------------------------------------------------------------
// ① BrowserHub 单元
// ---------------------------------------------------------------------------

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJsonRecord(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecordValue(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function connectionIdOf(frame: Record<string, unknown>): string {
  return typeof frame.connectionId === "string" ? frame.connectionId : ""
}

const 绑定信息 = (userId: string, bridgeId = `bbr_${userId}`): VerifiedBrowserBridge => ({
  bridgeId,
  userId,
  terminalName: "办公室电脑",
  createdAt: 1,
  lastSeenAt: 1,
})

interface AuthStub {
  verifyToken: (token: string) => Promise<VerifiedBrowserBridge | null>
  touchLastSeen?: (token: string, now: number) => Promise<boolean>
}

function authStub(
  bindings: Record<string, VerifiedBrowserBridge>,
  touch?: (token: string, now: number) => void,
): AuthStub {
  return {
    verifyToken: async (token) => bindings[token] ?? null,
    touchLastSeen: async (token, now) => {
      touch?.(token, now)
      return true
    },
  }
}

class FakeTransport implements BridgeTransport {
  readonly sent: string[] = []
  closed: { code: number; reason: string } | null = null

  send(text: string) {
    this.sent.push(text)
  }

  close(code: number, reason = "") {
    this.closed = { code, reason }
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map(parseJsonRecord)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, message = "条件未满足", timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await delay(5)
  }
}

function 长超时Hub(options: Partial<ConstructorParameters<typeof BrowserHub>[0]> = {}) {
  return new BrowserHub({
    authTimeoutMs: 5000,
    heartbeatTimeoutMs: 5000,
    ...options,
  })
}

describe("028 T007 · BrowserHub 在线连接表", () => {
  test("FR-021/FR-022 首帧 auth：有效 token 回 auth_ok 入在线表并刷新 last_seen；无效 token 4401 不入表", async () => {
    const touches: Array<{ token: string; now: number }> = []
    const local = 长超时Hub()
    const okTransport = new FakeTransport()
    const ok = local.attach(
      okTransport,
      authStub({ good: 绑定信息("u1") }, (token, now) => touches.push({ token, now })),
    )
    ok.receive(JSON.stringify({ type: "auth", token: "good", terminalName: "办公室电脑", version: "0.1.0" }))
    await waitFor(() => okTransport.sent.length > 0, "未收到 auth_ok")

    const authOk = okTransport.frames()[0]
    expect(authOk?.type).toBe("auth_ok")
    const authOkId = connectionIdOf(authOk ?? {})
    expect(authOkId.startsWith("bcon_")).toBe(true)
    expect(ok.connectionId).toBe(authOkId)
    expect(local.isOnline("u1")).toBe(true)
    expect(local.getOnline("u1")?.connectionId).toBe(authOkId)
    await waitFor(() => touches.length === 1, "认证成功未刷新 last_seen")
    expect(touches[0]?.token).toBe("good")

    const badTransport = new FakeTransport()
    const bad = local.attach(badTransport, authStub({ good: 绑定信息("u1") }))
    bad.receive(JSON.stringify({ type: "auth", token: "wrong-token" }))
    await waitFor(() => badTransport.closed !== null, "无效 token 未关闭")
    expect(badTransport.closed?.code).toBe(4401)
    expect(local.onlineUserIds()).toEqual(["u1"])

    const nonAuth = new FakeTransport()
    const firstNotAuth = local.attach(nonAuth, authStub({ good: 绑定信息("u2") }))
    firstNotAuth.receive(JSON.stringify({ type: "ping", ts: 1 }))
    await waitFor(() => nonAuth.closed !== null, "首帧非 auth 未关闭")
    expect(nonAuth.closed?.code).toBe(4401)
    expect(local.isOnline("u2")).toBe(false)

    local.closeAll()
  })

  test("FR-022 首帧 auth 超时：无 auth 帧按配置超时关闭 4401；已认证连接不误关", async () => {
    const local = 长超时Hub({ authTimeoutMs: 40, heartbeatTimeoutMs: 5000 })
    const silent = new FakeTransport()
    local.attach(silent, authStub({ good: 绑定信息("u1") }))
    await waitFor(() => silent.closed !== null, "auth 超时未关闭", 1000)
    expect(silent.closed?.code).toBe(4401)
    expect(local.onlineUserIds()).toEqual([])

    const okTransport = new FakeTransport()
    const ok = local.attach(okTransport, authStub({ good: 绑定信息("u2") }))
    ok.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => okTransport.sent.length > 0)
    await delay(80)
    expect(okTransport.closed === null).toBe(true)
    expect(local.isOnline("u2")).toBe(true)

    local.closeAll()
  })

  test("FR-021 心跳：ping 回同 ts pong、任意消息续命、超时关闭 4408 并离线", async () => {
    const local = 长超时Hub({ heartbeatTimeoutMs: 120 })
    const transport = new FakeTransport()
    const session = local.attach(transport, authStub({ good: 绑定信息("u1") }))
    session.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"))

    session.receive(JSON.stringify({ type: "ping", ts: 111 }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "pong"))
    expect(transport.frames().find((frame) => frame.type === "pong")).toEqual({ type: "pong", ts: 111 })

    await delay(60)
    session.receive(JSON.stringify({ type: "ping", ts: 222 }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "pong" && frame.ts === 222))
    await delay(60)
    expect(transport.closed === null).toBe(true)

    await waitFor(() => transport.closed !== null, "心跳超时未关闭", 1500)
    expect(transport.closed?.code).toBe(BRIDGE_CLOSE.heartbeatTimeout)
    expect(local.isOnline("u1")).toBe(false)
    expect(local.getOnline("u1") === undefined).toBe(true)

    local.closeAll()
  })

  test("FR-021 last_seen 边界：touchLastSeen 收到 Unix 秒（毫秒只在内部节流）", async () => {
    let nowMs = 1_798_000_123_456
    const touches: Array<{ token: string; now: number }> = []
    const local = 长超时Hub({
      now: () => nowMs,
      lastSeenWriteIntervalMs: 60_000,
    })
    const transport = new FakeTransport()
    const session = local.attach(transport, authStub({ good: 绑定信息("u1") }, (token, now) => touches.push({ token, now })))
    session.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"))
    await waitFor(() => touches.length === 1, "认证成功未刷新 last_seen")
    expect(touches[0]?.now).toBe(1_798_000_123)
    expect((touches[0]?.now ?? 0) < 10_000_000_000).toBe(true)

    // 30s 后：节流用毫秒（未到 60s）⇒ 不再写。
    nowMs += 30_000
    session.receive(JSON.stringify({ type: "ping", ts: 1 }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "pong"))
    expect(touches.length).toBe(1)

    // 再 31s（累计 61s）⇒ 刷新一次，仍是秒级。
    nowMs += 31_000
    session.receive(JSON.stringify({ type: "ping", ts: 2 }))
    await waitFor(() => touches.length === 2, "心跳后未刷新 last_seen")
    expect(touches[1]?.now).toBe(Math.floor(nowMs / 1000))

    local.closeAll()
  })

  test("FR-021 touchLastSeen 返回 false（绑定已撤销）→ 关闭 4401、清空在线表且不可路由", async () => {
    const local = 长超时Hub()
    const transport = new FakeTransport()
    const session = local.attach(transport, {
      verifyToken: async () => 绑定信息("u1"),
      touchLastSeen: async () => false,
    })
    session.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"))
    await waitFor(() => transport.closed !== null, "touchLastSeen 返回 false 未关闭", 1000)
    expect(transport.closed?.code).toBe(BRIDGE_CLOSE.authFailed)
    expect(local.isOnline("u1")).toBe(false)
    expect(local.getOnline("u1") === undefined).toBe(true)
    expect(local.send("u1", { type: "call", requestId: "req_x" })).toBe(false)
    local.closeAll()
  })

  test("FR-020 同用户新连接替换旧连接：关闭旧连接，在线表指向新连接且不被旧断开误删", async () => {
    const local = 长超时Hub()
    const firstTransport = new FakeTransport()
    const first = local.attach(firstTransport, authStub({ good: 绑定信息("u1") }))
    first.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => firstTransport.sent.length > 0)
    const firstId = connectionIdOf(firstTransport.frames()[0] ?? {})

    const secondTransport = new FakeTransport()
    const second = local.attach(secondTransport, authStub({ good: 绑定信息("u1") }))
    second.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => secondTransport.sent.length > 0)
    const secondId = connectionIdOf(secondTransport.frames()[0] ?? {})

    expect(secondId === firstId).toBe(false)
    expect(firstTransport.closed?.code).toBe(BRIDGE_CLOSE.replaced)
    expect(local.getOnline("u1")?.connectionId).toBe(secondId)

    // 旧连接迟到的断开不得把新连接摘掉（按 map 身份守卫）。
    first.disconnect()
    expect(local.isOnline("u1")).toBe(true)
    expect(local.getOnline("u1")?.connectionId).toBe(secondId)

    local.closeAll()
  })

  test("FR-021/FR-022 中继缝：send 只达本人连接，结果帧回 onFrame，断开通知 onDisconnect", async () => {
    const received: Array<{ userId: string; frame: Record<string, unknown> }> = []
    const disconnects: Array<{ userId: string; connectionId: string; code: number }> = []
    const local = 长超时Hub({
      onFrame: (connection: OnlineBridgeConnection, frame) =>
        received.push({ userId: connection.userId, frame }),
      onDisconnect: (info) =>
        disconnects.push({ userId: info.userId, connectionId: info.connectionId, code: info.code }),
    })
    const transport = new FakeTransport()
    const session = local.attach(transport, authStub({ good: 绑定信息("u1"), other: 绑定信息("u2") }))
    session.receive(JSON.stringify({ type: "auth", token: "good" }))
    await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"))

    expect(
      local.send("u1", { type: "call", requestId: "req_1", tool: "read_page", args: {}, timeoutMs: 1000 }),
    ).toBe(true)
    expect(local.send("u2", { type: "call", requestId: "req_2", tool: "read_page", args: {}, timeoutMs: 1000 })).toBe(
      false,
    )
    expect(transport.frames().some((frame) => frame.type === "call" && frame.requestId === "req_1")).toBe(true)
    expect(transport.frames().some((frame) => frame.requestId === "req_2")).toBe(false)

    session.receive(JSON.stringify({ type: "result", requestId: "req_1", ok: true, data: { title: "首页" } }))
    expect(received).toEqual([
      { userId: "u1", frame: { type: "result", requestId: "req_1", ok: true, data: { title: "首页" } } },
    ])

    local.closeAll()
    expect(disconnects).toEqual([
      { userId: "u1", connectionId: session.connectionId, code: BRIDGE_CLOSE.serverClosing },
    ])
  })

  test("FR-021 服务关闭收尾：closeAll 关闭在线与认证中连接并清空表", async () => {
    const local = 长超时Hub()
    const t1 = new FakeTransport()
    const t2 = new FakeTransport()
    const pending = new FakeTransport()
    const s1 = local.attach(t1, authStub({ good: 绑定信息("u1"), second: 绑定信息("u2") }))
    const s2 = local.attach(t2, authStub({ good: 绑定信息("u1"), second: 绑定信息("u2") }))
    local.attach(pending, authStub({ good: 绑定信息("u3") }))
    s1.receive(JSON.stringify({ type: "auth", token: "good" }))
    s2.receive(JSON.stringify({ type: "auth", token: "second" }))
    await waitFor(() => t1.sent.length > 0 && t2.sent.length > 0)
    expect(local.onlineUserIds().sort()).toEqual(["u1", "u2"])

    local.closeAll()
    expect(t1.closed?.code).toBe(BRIDGE_CLOSE.serverClosing)
    expect(t2.closed?.code).toBe(BRIDGE_CLOSE.serverClosing)
    expect(pending.closed?.code).toBe(BRIDGE_CLOSE.serverClosing)
    expect(local.onlineUserIds()).toEqual([])
    expect(local.isOnline("u1")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// ② 路由真栈
// ---------------------------------------------------------------------------

function serverBase() {
  return HttpServer.HttpServer.use((server) => Effect.succeed(HttpServer.formatAddress(server.address)))
}

function wsUrl(base: string): string {
  return `${base.replace(/^http/, "ws")}${OpenhiveBrowserAutomation.PATH.bridgeWs}`
}

interface StatusBody {
  enabled: boolean
  state: string
  terminalName?: string
  lastSeenAt?: number
  diagnostic?: string
}

function statusBodyOf(value: unknown): StatusBody {
  if (!isRecordValue(value)) return { enabled: false, state: "unknown" }
  return {
    enabled: value.enabled === true,
    state: typeof value.state === "string" ? value.state : "unknown",
    ...(typeof value.terminalName === "string" ? { terminalName: value.terminalName } : {}),
    ...(typeof value.lastSeenAt === "number" ? { lastSeenAt: value.lastSeenAt } : {}),
    ...(typeof value.diagnostic === "string" ? { diagnostic: value.diagnostic } : {}),
  }
}

async function getStatus(
  base: string,
  subject: TokenSubject,
  query = "",
): Promise<{ status: number; body: StatusBody }> {
  const token = await signToken(subject, SECRET)
  const response = await fetch(new URL(`/openhive/browser-automation/status${query}`, base), {
    headers: { Cookie: `${UserIdentity.COOKIE_NAME}=${token}` },
  })
  return { status: response.status, body: statusBodyOf(await response.json()) }
}

async function waitForLastSeen(
  userId: string,
  predicate: (value: number) => boolean,
  timeoutMs = 2000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await pg!.db.execute(sql`
      select last_seen_at
        from auth.browser_bridge
       where user_id = ${userId}
         and revoked_at is null
    `)
    const value = Number(rowsOf(result)[0]?.["last_seen_at"] ?? -1)
    if (predicate(value)) return value
    if (Date.now() > deadline) throw new Error(`last_seen_at 未推进：${value}`)
    await delay(10)
  }
}

function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

interface WsFrame {
  [key: string]: unknown
  type?: string
}

interface CloseInfo {
  code: number
  reason: string
}

class BrowserWs {
  private readonly ws: WebSocket
  private readonly opened: Promise<void>
  private readonly queue: WsFrame[] = []
  private readonly notify: Array<() => void> = []
  private readonly closeWaiters: Array<(info: CloseInfo) => void> = []
  private closeInfo: CloseInfo | null = null

  private constructor(url: string) {
    this.ws = new WebSocket(url)
    this.opened = new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true })
      this.ws.addEventListener("error", () => reject(new Error("websocket 打开前失败")), { once: true })
    })
    this.ws.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data)
      let parsed: WsFrame
      try {
        const value: unknown = JSON.parse(raw)
        parsed = isRecordValue(value) ? value : { raw }
      } catch {
        parsed = { raw }
      }
      this.queue.push(parsed)
      this.wake()
    })
    this.ws.addEventListener("close", (event: CloseEvent) => {
      this.closeInfo = { code: event.code, reason: event.reason }
      this.wake()
      const waiters = this.closeWaiters.splice(0)
      for (const waiter of waiters) waiter(this.closeInfo)
    })
  }

  static async connect(url: string, timeoutMs = 3000): Promise<BrowserWs> {
    const client = new BrowserWs(url)
    await bounded(client.opened, timeoutMs, "等待 bridge ws 打开超时")
    return client
  }

  private wake() {
    const callbacks = this.notify.splice(0)
    for (const callback of callbacks) callback()
  }

  send(frame: WsFrame) {
    this.ws.send(JSON.stringify(frame))
  }

  async nextMessage(predicate: (frame: WsFrame) => boolean = () => true, timeoutMs = 3000): Promise<WsFrame> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = this.queue.findIndex(predicate)
      if (index !== -1) return this.queue.splice(index, 1)[0]
      if (this.closeInfo) throw new Error(`ws 已关闭(${this.closeInfo.code})，未等到目标消息`)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("等待 ws 消息超时")
      await bounded(
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const index = this.notify.indexOf(wake)
            if (index !== -1) this.notify.splice(index, 1)
            resolve()
          }, remaining)
          const wake = () => {
            clearTimeout(timer)
            resolve()
          }
          this.notify.push(wake)
        }),
        remaining + 100,
        "等待 ws 消息超时",
      )
    }
  }

  async waitClose(timeoutMs = 3000): Promise<CloseInfo> {
    if (this.closeInfo) return this.closeInfo
    return bounded(
      new Promise<CloseInfo>((resolve) => this.closeWaiters.push(resolve)),
      timeoutMs,
      "等待 ws 关闭超时",
    )
  }

  close(code = 1000) {
    if (this.closeInfo) return
    this.ws.close(code)
  }
}

describe("028 T007 · 桥长连接路由（真 HTTP/WS）", () => {
  it.live("FR-001/FR-022 状态与长连接：配对未连为 offline，WS auth 后 ready，ping/pong，断开回 offline", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const before = yield* Effect.promise(() => getStatus(base, 我))
      expect(before.status).toBe(200)
      expect(before.body).toEqual({
        enabled: true,
        state: "offline",
        terminalName: "办公室电脑",
        lastSeenAt: expect.any(Number),
      })

      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: tokenOf(我), terminalName: "办公室电脑", version: "0.1.0" })
      const authOk = yield* Effect.promise(() => ws.nextMessage())
      expect(authOk.type).toBe("auth_ok")
      const authOkId = connectionIdOf(authOk)
      expect(authOkId.startsWith("bcon_")).toBe(true)
      expect(hub.isOnline(我.id)).toBe(true)
      expect(hub.getOnline(我.id)?.connectionId).toBe(authOkId)

      const ready = yield* Effect.promise(() => getStatus(base, 我))
      expect(ready.body.state).toBe("ready")

      ws.send({ type: "ping", ts: 12345 })
      const pong = yield* Effect.promise(() => ws.nextMessage((frame) => frame.type === "pong"))
      expect(pong).toEqual({ type: "pong", ts: 12345 })

      yield* Effect.promise(() => {
        ws.close()
        return ws.waitClose()
      })
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(我.id), "断开后在线表未清理"))
      const offline = yield* Effect.promise(() => getStatus(base, 我))
      expect(offline.body.state).toBe("offline")
    }),
  )

  it.live("FR-022 认证与心跳刷新 last_seen_at：按 Unix 秒写入并真实推进（非毫秒）", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      yield* Effect.promise(async () => {
        await pg!.db.execute(sql`
          update auth.browser_bridge
             set last_seen_at = 100
           where user_id = ${子.id} and revoked_at is null
        `)
      })

      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: tokenOf(子), terminalName: "办公室电脑", version: "0.1.0" })
      expect((yield* Effect.promise(() => ws.nextMessage())).type).toBe("auth_ok")
      const afterAuth = yield* Effect.promise(() => waitForLastSeen(子.id, (value) => value > 100))
      expect(afterAuth).toBeGreaterThan(100)
      expect(afterAuth).toBeLessThan(10_000_000_000)

      yield* Effect.promise(async () => {
        await pg!.db.execute(sql`
          update auth.browser_bridge
             set last_seen_at = 200
           where user_id = ${子.id} and revoked_at is null
        `)
      })
      ws.send({ type: "ping", ts: 7 })
      const pong = yield* Effect.promise(() => ws.nextMessage((frame) => frame.type === "pong"))
      expect(pong).toEqual({ type: "pong", ts: 7 })
      const afterHeartbeat = yield* Effect.promise(() => waitForLastSeen(子.id, (value) => value > 200))
      expect(afterHeartbeat).toBeGreaterThan(200)
      expect(afterHeartbeat).toBeLessThan(10_000_000_000)

      ws.close()
      yield* Effect.promise(() => ws.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(子.id)))
    }),
  )

  it.live("FR-021 绑定被撤销后心跳刷新失败：连接关闭 4401、Hub 清空且不可路由", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      yield* Effect.promise(async () => {
        await pg!.db.execute(sql`
          update auth.browser_bridge
             set last_seen_at = 100
           where user_id = ${丑.id} and revoked_at is null
        `)
      })
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: tokenOf(丑), terminalName: "办公室电脑", version: "0.1.0" })
      expect((yield* Effect.promise(() => ws.nextMessage())).type).toBe("auth_ok")
      yield* Effect.promise(() => waitForLastSeen(丑.id, (value) => value > 100))

      yield* Effect.promise(() => revokeBridge(pg!.db, { token: tokenOf(丑) }))
      ws.send({ type: "ping", ts: 8 })
      const closed = yield* Effect.promise(() => ws.waitClose(3000))
      expect(closed.code).toBe(BRIDGE_CLOSE.authFailed)
      expect(hub.isOnline(丑.id)).toBe(false)
      expect(hub.getOnline(丑.id) === undefined).toBe(true)
      expect(hub.send(丑.id, { type: "call", requestId: "revoked" })).toBe(false)
    }),
  )

  it.live("FR-020/FR-021 重配对：旧在线连接关闭 4401、Hub 清空不可路由；新 token 认证后 ready", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const oldWs = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      oldWs.send({ type: "auth", token: tokenOf(寅), terminalName: "旧电脑", version: "0.1.0" })
      expect((yield* Effect.promise(() => oldWs.nextMessage())).type).toBe("auth_ok")
      expect(hub.isOnline(寅.id)).toBe(true)

      const cookie = yield* Effect.promise(() => signToken(寅, SECRET))
      const codeResponse = yield* Effect.promise(() =>
        fetch(new URL(OpenhiveBrowserAutomation.PATH.pairingCodes, base), {
          method: "POST",
          headers: { Cookie: `${UserIdentity.COOKIE_NAME}=${cookie}` },
        }),
      )
      expect(codeResponse.status).toBe(200)
      const codeBody: unknown = yield* Effect.promise(() => codeResponse.json())
      const code = isRecordValue(codeBody) && typeof codeBody.code === "string" ? codeBody.code : ""
      expect(code.length).toBeGreaterThan(0)

      const pairResponse = yield* Effect.promise(() =>
        fetch(new URL(OpenhiveBrowserAutomation.PATH.pair, base), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, terminalName: "新电脑", version: "0.1.0" }),
        }),
      )
      expect(pairResponse.status).toBe(200)
      const pairBody: unknown = yield* Effect.promise(() => pairResponse.json())
      expect(pairBody).toMatchObject({ ok: true })
      const newToken = isRecordValue(pairBody) && typeof pairBody.token === "string" ? pairBody.token : ""
      const newBridgeId = isRecordValue(pairBody) && typeof pairBody.bridgeId === "string" ? pairBody.bridgeId : ""
      expect(newToken.length).toBeGreaterThan(0)
      expect(newBridgeId.startsWith("bbr_")).toBe(true)

      const oldClosed = yield* Effect.promise(() => oldWs.waitClose(3000))
      expect(oldClosed.code).toBe(BRIDGE_CLOSE.authFailed)
      expect(hub.isOnline(寅.id)).toBe(false)
      expect(hub.getOnline(寅.id) === undefined).toBe(true)
      expect(hub.send(寅.id, { type: "call", requestId: "revoked" })).toBe(false)
      expect((yield* Effect.promise(() => getStatus(base, 寅))).body.state).toBe("offline")

      const newWs = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      newWs.send({ type: "auth", token: newToken, terminalName: "新电脑", version: "0.1.0" })
      expect((yield* Effect.promise(() => newWs.nextMessage())).type).toBe("auth_ok")
      expect(hub.getOnline(寅.id)?.bridgeId).toBe(newBridgeId)
      expect((yield* Effect.promise(() => getStatus(base, 寅))).body.state).toBe("ready")

      newWs.close()
      yield* Effect.promise(() => newWs.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(寅.id)))
      expect((yield* Effect.promise(() => getStatus(base, 寅))).body.state).toBe("offline")
    }),
  )

  it.live("FR-003/FR-022 身份门：仅精确豁免 GET bridge/ws，邻近路径与错误方法仍需 cookie", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const path = OpenhiveBrowserAutomation.PATH.bridgeWs

      // 无 cookie 的普通 GET 到豁免路径进入业务处理（非升级 → 400 JSON）；若被门拦下应是 401 空体。
      const exempt = yield* Effect.promise(() => fetch(new URL(path, base)))
      expect(exempt.status).toBe(400)
      const exemptBody: unknown = yield* Effect.promise(() => exempt.json())
      expect(exemptBody).toMatchObject({
        ok: false,
        code: "bad_request",
      })

      const sibling = yield* Effect.promise(() => fetch(new URL(`${path}/extra`, base)))
      expect(sibling.status).toBe(401)
      expect(yield* Effect.promise(() => sibling.text())).toBe("")

      const wrongMethod = yield* Effect.promise(() => fetch(new URL(path, base), { method: "POST" }))
      expect(wrongMethod.status).toBe(401)
      expect(yield* Effect.promise(() => wrongMethod.text())).toBe("")

      const cookie = yield* Effect.promise(() => signToken(庚, SECRET))
      const withCookie = yield* Effect.promise(() =>
        fetch(new URL(path, base), { headers: { Cookie: `${UserIdentity.COOKIE_NAME}=${cookie}` } }),
      )
      expect(withCookie.status).toBe(400)
    }),
  )

  it.live("FR-021 WS 首帧认证失败：无效或已撤销 token 关闭 4401，不入在线表、状态仍 offline", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: "not-a-valid-token", terminalName: "办公室电脑", version: "0.1.0" })
      const closed = yield* Effect.promise(() => ws.waitClose())
      expect(closed.code).toBe(BRIDGE_CLOSE.authFailed)
      expect(hub.isOnline(乙.id)).toBe(false)
      expect((yield* Effect.promise(() => getStatus(base, 乙))).body.state).toBe("offline")

      // 重配对撤销旧绑定：旧 token 必须被拒。
      const oldToken = tokenOf(丙)
      const fresh = yield* Effect.promise(() =>
        pairBrowserBridge(pg!.db, { userId: 丙.id, code: "repair", terminalName: "新终端" }),
      )
      const revoked = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      revoked.send({ type: "auth", token: oldToken, terminalName: "旧终端", version: "0.1.0" })
      const revokedClose = yield* Effect.promise(() => revoked.waitClose())
      expect(revokedClose.code).toBe(BRIDGE_CLOSE.authFailed)
      expect(hub.isOnline(丙.id)).toBe(false)

      const accepted = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      accepted.send({ type: "auth", token: fresh.token, terminalName: "新终端", version: "0.1.0" })
      const authOk = yield* Effect.promise(() => accepted.nextMessage())
      expect(authOk.type).toBe("auth_ok")
      accepted.close()
      yield* Effect.promise(() => accepted.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(丙.id)))
    }),
  )

  it.live("FR-020 同用户新连接替换旧连接：旧连接收到关闭，在线表与 status 指向新连接", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const first = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      first.send({ type: "auth", token: tokenOf(丁), terminalName: "办公室电脑", version: "0.1.0" })
      const firstAuth = yield* Effect.promise(() => first.nextMessage())
      expect(firstAuth.type).toBe("auth_ok")

      const second = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      second.send({ type: "auth", token: tokenOf(丁), terminalName: "办公室电脑", version: "0.2.0" })
      const secondAuth = yield* Effect.promise(() => second.nextMessage())
      expect(secondAuth.type).toBe("auth_ok")
      const firstAuthId = connectionIdOf(firstAuth)
      const secondAuthId = connectionIdOf(secondAuth)
      expect(secondAuthId === firstAuthId).toBe(false)

      const firstClosed = yield* Effect.promise(() => first.waitClose())
      expect(firstClosed.code).toBe(BRIDGE_CLOSE.replaced)
      expect(hub.getOnline(丁.id)?.connectionId).toBe(secondAuthId)
      expect((yield* Effect.promise(() => getStatus(base, 丁))).body.state).toBe("ready")

      second.close()
      yield* Effect.promise(() => second.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(丁.id)))
      expect((yield* Effect.promise(() => getStatus(base, 丁))).body.state).toBe("offline")
    }),
  )

  it.live("FR-021 心跳超时：连接空闲超过阈值关闭 4408、判离线且 status 回 offline", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: tokenOf(戊), terminalName: "办公室电脑", version: "0.1.0" })
      const authOk = yield* Effect.promise(() => ws.nextMessage())
      expect(authOk.type).toBe("auth_ok")
      expect(hub.isOnline(戊.id)).toBe(true)

      const closed = yield* Effect.promise(() => ws.waitClose(3000))
      expect(closed.code).toBe(BRIDGE_CLOSE.heartbeatTimeout)
      expect(hub.isOnline(戊.id)).toBe(false)
      expect((yield* Effect.promise(() => getStatus(base, 戊))).body.state).toBe("offline")
    }),
  )

  it.live("FR-021 服务关闭收尾：WebSocketTracker.closeAll 关闭桥连接并清空在线表", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const tracker = yield* WebSocketTracker.Service
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({ type: "auth", token: tokenOf(己), terminalName: "办公室电脑", version: "0.1.0" })
      const authOk = yield* Effect.promise(() => ws.nextMessage())
      expect(authOk.type).toBe("auth_ok")
      expect(hub.isOnline(己.id)).toBe(true)

      yield* tracker.closeAll
      const closed = yield* Effect.promise(() => ws.waitClose(3000))
      expect(closed.code).toBe(1001)
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(己.id), "服务关闭后在线表未清理"))
    }),
  )

  it.live("FR-024 功能关闭：WS 端点 404", () =>
    Effect.gen(function* () {
      process.env[BROWSER_AUTOMATION_ENABLED_ENV] = "0"
      const base = yield* serverBase()
      const cookie = yield* Effect.promise(() => signToken(壬, SECRET))
      const response = yield* Effect.promise(() =>
        fetch(new URL(OpenhiveBrowserAutomation.PATH.bridgeWs, base), {
          headers: { Cookie: `${UserIdentity.COOKIE_NAME}=${cookie}` },
        }),
      )
      expect(response.status).toBe(404)
      const responseBody: unknown = yield* Effect.promise(() => response.json())
      expect(responseBody).toMatchObject({
        ok: false,
        code: "not_found",
      })
    }),
  )
})

describe("028 fix wave1 · FR-002 桥自检诊断经 status 暴露", () => {
  it.live("FR-002 auth/ping 上报的浏览器可用性诊断映射为 status.diagnostic；available 时省略", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({
        type: "auth",
        token: tokenOf(乙),
        terminalName: "办公室电脑",
        version: "0.1.0",
        diagnostics: { browser: "not_found" },
      })
      expect((yield* Effect.promise(() => ws.nextMessage())).type).toBe("auth_ok")

      const notFound = yield* Effect.promise(() => getStatus(base, 乙))
      expect(notFound.body.state).toBe("ready")
      expect(notFound.body.diagnostic).toBe("browser_not_found")

      ws.send({ type: "ping", ts: 1, diagnostics: { browser: "busy" } })
      yield* Effect.promise(() => ws.nextMessage((frame) => frame.type === "pong"))
      const busy = yield* Effect.promise(() => getStatus(base, 乙))
      expect(busy.body.diagnostic).toBe("browser_busy")

      ws.send({ type: "ping", ts: 2, diagnostics: { browser: "unavailable" } })
      yield* Effect.promise(() => ws.nextMessage((frame) => frame.type === "pong"))
      const unavailable = yield* Effect.promise(() => getStatus(base, 乙))
      expect(unavailable.body.diagnostic).toBe("browser_unavailable")

      ws.send({ type: "ping", ts: 3, diagnostics: { browser: "available" } })
      yield* Effect.promise(() => ws.nextMessage((frame) => frame.type === "pong"))
      const healthy = yield* Effect.promise(() => getStatus(base, 乙))
      expect("diagnostic" in healthy.body).toBe(false)

      ws.close()
      yield* Effect.promise(() => ws.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(乙.id)))
    }),
  )

  it.live("FR-002 status?recheck=1 发送 recheck 帧并采用 recheck_result 返回的新诊断", () =>
    Effect.gen(function* () {
      const base = yield* serverBase()
      const ws = yield* Effect.promise(() => BrowserWs.connect(wsUrl(base)))
      ws.send({
        type: "auth",
        token: tokenOf(乙),
        terminalName: "办公室电脑",
        version: "0.1.0",
        diagnostics: { browser: "unavailable" },
      })
      expect((yield* Effect.promise(() => ws.nextMessage())).type).toBe("auth_ok")

      const pending = getStatus(base, 乙, "?recheck=1")
      const frame = yield* Effect.promise(() => ws.nextMessage((item) => item.type === "recheck"))
      expect(frame.type).toBe("recheck")
      expect(typeof frame.requestId).toBe("string")
      ws.send({
        type: "recheck_result",
        requestId: frame.requestId,
        diagnostics: { browser: "available" },
      })
      const status = yield* Effect.promise(() => pending)
      expect(status.body.state).toBe("ready")
      expect("diagnostic" in status.body).toBe(false)

      ws.close()
      yield* Effect.promise(() => ws.waitClose())
      yield* Effect.promise(() => waitFor(() => !hub.isOnline(乙.id)))
    }),
  )
})
