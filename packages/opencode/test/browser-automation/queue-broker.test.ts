import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  BROKER_LOCAL,
  BROKER_PG,
  BROWSER_BROKER_ENV,
  BROWSER_QUEUE_TIMEOUT_MS_ENV,
} from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { createBrowserMcpServer } from "@/server/openhive/browser-mcp-server"
import {
  BROKER_CHUNK_MAX_DATA_BYTES,
  BROKER_PAYLOAD_MAX_BYTES,
  BROKER_TRANSFER_MAX_BYTES,
  BROWSER_BROKER_CHANNEL,
  BrowserBrokerError,
  BrowserBrokerPayloadError,
  LocalBroker,
  PgNotifyBroker,
  brokerModeOf,
  createBrowserBroker,
  decodePgBrokerPayload,
  decodePgBrokerTransportChunks,
  encodePgBrokerPayload,
  encodePgBrokerTransport,
  parsePgBrokerChunkMessage,
  type BrowserBroker,
  type BrowserBrokerEnvelope,
  type PgBrokerNotification,
  type PgNotifyClient,
} from "@/server/openhive/browser-broker"
import {
  BRIDGE_WRITE_TIMEOUT_MS,
  BrowserCallDispatcher,
  BrowserHub,
  type BridgeSession,
  type BridgeTransport,
  type BrowserCallOutcome,
  type BrowserCallRequest,
} from "@/server/openhive/browser-relay"

/**
 * 028 T014 · 单用户 FIFO 串行队列、会话绑定与 broker 缝（FR-020 / FR-021 / FR-026 / FR-027）。
 *
 * 直接驱动真 `BrowserHub` + 假桥传输 + `BrowserCallDispatcher`，并补一条真 MCP in-memory
 * 生产路径用例；broker codec / env 选择全部纯函数验证，不连真 PG（多副本真 PG 缺口在报告登记）。
 */

setDefaultTimeout(20_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-queue-broker-"))
const USER_A = "user-a"
const USER_B = "user-b"
const PROJECT = "project-1"
const SESSION_A = "ses_a"
const SESSION_B = "ses_b"

const hubs: BrowserHub[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const hub of hubs.splice(0)) hub.closeAll()
})

afterAll(() => {
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseFrame(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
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
    return this.sent.map(parseFrame)
  }

  calls(): Array<Record<string, unknown>> {
    return this.frames().filter((frame) => frame.type === "call")
  }
}

const bindingOf = (userId: string): VerifiedBrowserBridge => ({
  bridgeId: `bbr_${userId}`,
  userId,
  terminalName: "办公室电脑",
  createdAt: 1,
  lastSeenAt: 1,
})

async function newHub(): Promise<BrowserHub> {
  const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
  hubs.push(hub)
  return hub
}

async function attachBridge(hub: BrowserHub, userId: string) {
  const transport = new FakeTransport()
  const session: BridgeSession = hub.attach(transport, {
    verifyToken: async (token) => (token === `token-${userId}` ? bindingOf(userId) : null),
  })
  session.receive(
    JSON.stringify({ type: "auth", token: `token-${userId}`, terminalName: "办公室电脑", version: "0.1.0" }),
  )
  await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"), "auth_ok 未返回")
  return { transport, session }
}

function request(
  userId: string,
  sessionId: string,
  tool: string,
  args: Record<string, unknown> = {},
  timeoutMs = 5000,
): BrowserCallRequest {
  return { userId, sessionId, tool, args, timeoutMs }
}

function respond(session: BridgeSession, call: Record<string, unknown>, data: unknown): void {
  session.receive(JSON.stringify({ type: "result", requestId: call.requestId, ok: true, data }))
}

function fixtureSnapshot(): Record<string, unknown> {
  return {
    snapshotId: "snap_queue_1",
    url: "https://pilot.example/records",
    title: "记录查询",
    forms: [],
    tables: [],
    buttons: [],
    notices: [],
    truncated: false,
    focusHint: null,
    bytes: 1,
  }
}

function envelope(requestId: string): BrowserBrokerEnvelope {
  return {
    requestId,
    sessionId: SESSION_A,
    tool: "read_page",
    args: { focus: "姓名" },
    timeoutMs: 5000,
  }
}

describe("028 T014 · 单用户 FIFO 队列与会话绑定", () => {
  test("FR-026 同用户同会话并发调用按到达顺序串行执行，绝不并发进入桥", async () => {
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const dispatcher = new BrowserCallDispatcher(hub, { queueTimeoutMs: 5000 })

    const first = dispatcher.call(request(USER_A, SESSION_A, "open_page", { system: "one" }))
    const second = dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "two" }))
    const third = dispatcher.call(request(USER_A, SESSION_A, "read_table", { ref: "table_1" }))

    await waitFor(() => bridge.transport.calls().length === 1, "第一条未到达桥")
    expect(bridge.transport.calls().map((call) => call.tool)).toEqual(["open_page"])

    respond(bridge.session, bridge.transport.calls()[0], { order: 1 })
    expect(await first).toEqual({ ok: true, data: { order: 1 } })
    await waitFor(() => bridge.transport.calls().length === 2, "第二条未按 FIFO 派发")
    expect(bridge.transport.calls().map((call) => call.tool)).toEqual(["open_page", "read_page"])

    respond(bridge.session, bridge.transport.calls()[1], { order: 2 })
    expect(await second).toEqual({ ok: true, data: { order: 2 } })
    await waitFor(() => bridge.transport.calls().length === 3, "第三条未按 FIFO 派发")
    expect(bridge.transport.calls().map((call) => call.tool)).toEqual(["open_page", "read_page", "read_table"])

    respond(bridge.session, bridge.transport.calls()[2], { order: 3 })
    expect(await third).toEqual({ ok: true, data: { order: 3 } })

    const ids = bridge.transport.calls().map((call) => call.requestId)
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
  })

  test("FR-021 活跃/排队链内不同 session 立即 session_mismatch、不排队；链清空后释放绑定", async () => {
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const dispatcher = new BrowserCallDispatcher(hub, { queueTimeoutMs: 5000 })

    const first = dispatcher.call(request(USER_A, SESSION_A, "read_page"))
    await waitFor(() => bridge.transport.calls().length === 1, "第一条未到达桥")
    const second = dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "queued" }))

    const mismatchWhileActive = await dispatcher.call(request(USER_A, SESSION_B, "read_page"))
    expect(mismatchWhileActive).toMatchObject({ ok: false, code: "session_mismatch" })
    expect(bridge.transport.calls()).toHaveLength(1)

    respond(bridge.session, bridge.transport.calls()[0], { first: true })
    expect(await first).toEqual({ ok: true, data: { first: true } })
    await waitFor(() => bridge.transport.calls().length === 2, "排队的同会话调用未开始")

    const mismatchWhileQueuedChain = await dispatcher.call(request(USER_A, SESSION_B, "read_page"))
    expect(mismatchWhileQueuedChain).toMatchObject({ ok: false, code: "session_mismatch" })
    expect(bridge.transport.calls()).toHaveLength(2)

    respond(bridge.session, bridge.transport.calls()[1], { second: true })
    expect(await second).toEqual({ ok: true, data: { second: true } })

    const afterDrain = dispatcher.call(request(USER_A, SESSION_B, "read_page"))
    await waitFor(() => bridge.transport.calls().length === 3, "队列清空后新会话仍被拒绝")
    expect(bridge.transport.calls()[2]?.requestId).toEqual(expect.any(String))
    respond(bridge.session, bridge.transport.calls()[2], { released: true })
    expect(await afterDrain).toEqual({ ok: true, data: { released: true } })
  })

  test("FR-021/FR-020 不同用户相互独立并行，只路由到本人对应在线助手", async () => {
    const hub = await newHub()
    const bridgeA = await attachBridge(hub, USER_A)
    const bridgeB = await attachBridge(hub, USER_B)
    const dispatcher = new BrowserCallDispatcher(hub, { queueTimeoutMs: 5000 })

    const a1 = dispatcher.call(request(USER_A, SESSION_A, "open_page", { system: "a-one" }))
    const a2 = dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "a-two" }))
    const b1 = dispatcher.call(request(USER_B, SESSION_B, "read_page", { focus: "b-one" }))

    await waitFor(
      () => bridgeA.transport.calls().length === 1 && bridgeB.transport.calls().length === 1,
      "两用户应各自立即派发首条",
    )
    expect(bridgeA.transport.calls()[0]).toMatchObject({ tool: "open_page", args: { system: "a-one" } })
    expect(bridgeB.transport.calls()[0]).toMatchObject({ tool: "read_page", args: { focus: "b-one" } })
    expect(bridgeA.transport.calls()).toHaveLength(1)

    respond(bridgeB.session, bridgeB.transport.calls()[0], { user: "b" })
    expect(await b1).toEqual({ ok: true, data: { user: "b" } })
    expect(bridgeA.transport.calls()).toHaveLength(1)

    respond(bridgeA.session, bridgeA.transport.calls()[0], { user: "a1" })
    expect(await a1).toEqual({ ok: true, data: { user: "a1" } })
    await waitFor(() => bridgeA.transport.calls().length === 2, "A 队列第二条未派发")
    expect(bridgeA.transport.calls()[1]).toMatchObject({ tool: "read_page", args: { focus: "a-two" } })
    respond(bridgeA.session, bridgeA.transport.calls()[1], { user: "a2" })
    expect(await a2).toEqual({ ok: true, data: { user: "a2" } })

    expect(bridgeB.transport.calls()).toHaveLength(1)
    expect(bridgeA.transport.calls().every((call) => call.args && typeof call.args === "object")).toBe(true)
    expect(JSON.stringify(bridgeA.transport.calls())).not.toContain("b-one")
    expect(JSON.stringify(bridgeB.transport.calls())).not.toContain("a-one")
  })

  test("FR-026 排队等待超时（T001 env）返回 session_busy，且不影响在途调用", async () => {
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const dispatcher = new BrowserCallDispatcher(hub, {
      env: { [BROWSER_QUEUE_TIMEOUT_MS_ENV]: "40" },
    })

    const active = dispatcher.call(request(USER_A, SESSION_A, "read_page", {}, 5000))
    await waitFor(() => bridge.transport.calls().length === 1, "在途调用未到达桥")
    const waiting = dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "wait" }, 5000))

    const waitingOutcome = await waiting
    expect(waitingOutcome).toMatchObject({ ok: false, code: "session_busy" })
    expect(bridge.transport.calls()).toHaveLength(1)

    await delay(50)
    expect(bridge.transport.calls()).toHaveLength(1)
    respond(bridge.session, bridge.transport.calls()[0], { active: true })
    expect(await active).toEqual({ ok: true, data: { active: true } })
    expect(bridge.transport.calls()).toHaveLength(1)
  })

  test("FR-021 桥在排队期间离线：在途与排队调用均 bridge_offline，状态释放", async () => {
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const dispatcher = new BrowserCallDispatcher(hub, { queueTimeoutMs: 5000 })

    const active = dispatcher.call(request(USER_A, SESSION_A, "read_page", {}, 5000))
    const waiting = dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "wait" }, 5000))
    await waitFor(() => bridge.transport.calls().length === 1, "在途调用未到达桥")

    bridge.session.disconnect()
    const [activeOutcome, waitingOutcome] = await Promise.all([active, waiting])
    expect(activeOutcome).toMatchObject({ ok: false, code: "bridge_offline" })
    expect(waitingOutcome).toMatchObject({ ok: false, code: "bridge_offline" })
    expect(bridge.transport.calls()).toHaveLength(1)

    const reconnected = await attachBridge(hub, USER_A)
    const after = dispatcher.call(request(USER_A, SESSION_B, "read_page", {}, 5000))
    await waitFor(() => reconnected.transport.calls().length === 1, "重连后新调用未派发")
    respond(reconnected.session, reconnected.transport.calls()[0], { reconnected: true })
    expect(await after).toEqual({ ok: true, data: { reconnected: true } })
  })

  test("FR-013 写工具超时在队列上下文不自动重试，超时后释放队列给后续调用", async () => {
    expect(BRIDGE_WRITE_TIMEOUT_MS).toBe(60_000)
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const dispatcher = new BrowserCallDispatcher(hub, { queueTimeoutMs: 5000 })

    const write = dispatcher.call(
      request(USER_A, SESSION_A, "submit_form", { system: "pilot-system" }, 40),
    )
    const next = dispatcher.call(request(USER_A, SESSION_A, "read_page", {}, 5000))

    const writeOutcome = await write
    expect(writeOutcome).toMatchObject({ ok: false, code: "timeout" })
    await waitFor(() => bridge.transport.calls().length === 2, "超时后后续调用未派发")
    const calls = bridge.transport.calls()
    expect(calls.map((call) => call.tool)).toEqual(["submit_form", "read_page"])
    const writeRequestId = calls[0]?.requestId
    expect(typeof writeRequestId).toBe("string")

    bridge.session.receive(
      JSON.stringify({ type: "result", requestId: writeRequestId, ok: true, data: { late: true } }),
    )
    await delay(20)
    expect(bridge.transport.calls()).toHaveLength(2)
    expect(bridge.transport.calls().filter((call) => call.requestId === writeRequestId)).toHaveLength(1)

    respond(bridge.session, calls[1], { ok: true })
    expect(await next).toEqual({ ok: true, data: { ok: true } })
    expect(bridge.transport.calls()).toHaveLength(2)
  })

  test("FR-026 MCP 中继生产路径：并发同会话调用经队列串行抵达桥", async () => {
    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const server = createBrowserMcpServer({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: {},
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "queue-broker-test", version: "0.0.0" })
    await client.connect(clientSide)
    cleanups.push(async () => {
      await client.close()
      await server.close()
    })

    const meta = {
      "openhive/user": USER_A,
      "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
      "openhive/session": SESSION_A,
    }
    const call = (focus: string) =>
      client.callTool({ name: "read_page", arguments: { focus }, _meta: meta })

    const first = call("第一条")
    const second = call("第二条")
    await waitFor(() => bridge.transport.calls().length === 1, "第一条 MCP 调用未到达桥")
    expect(bridge.transport.calls()).toHaveLength(1)

    respond(bridge.session, bridge.transport.calls()[0], fixtureSnapshot())
    const firstRaw = await first
    expect(firstRaw.isError).not.toBe(true)
    await waitFor(() => bridge.transport.calls().length === 2, "第二条 MCP 调用未按 FIFO 派发")

    respond(bridge.session, bridge.transport.calls()[1], fixtureSnapshot())
    const secondRaw = await second
    expect(secondRaw.isError).not.toBe(true)
    const textOf = (raw: Awaited<ReturnType<Client["callTool"]>>) => {
      const content = Array.isArray(raw.content) ? raw.content : []
      const textItem = content.find((item) => isRecord(item) && item.type === "text")
      return isRecord(textItem) && typeof textItem.text === "string" ? textItem.text : ""
    }
    expect(JSON.parse(textOf(firstRaw))).toMatchObject({ ok: true })
    expect(JSON.parse(textOf(secondRaw))).toMatchObject({ ok: true })
  })
})

describe("028 T014 · BrowserBroker 缝与 PgNotifyBroker 编解码", () => {
  test("FR-027 brokerModeOf：缺省 / local → local，pg → pg，非法值回落 local", () => {
    expect(brokerModeOf({})).toBe(BROKER_LOCAL)
    expect(brokerModeOf({ [BROWSER_BROKER_ENV]: "" })).toBe(BROKER_LOCAL)
    expect(brokerModeOf({ [BROWSER_BROKER_ENV]: "local" })).toBe(BROKER_LOCAL)
    expect(brokerModeOf({ [BROWSER_BROKER_ENV]: "pg" })).toBe(BROKER_PG)
    for (const raw of ["PG", " pg ", "redis", "notify"]) {
      expect(brokerModeOf({ [BROWSER_BROKER_ENV]: raw })).toBe(BROKER_LOCAL)
    }
  })

  test("FR-027 createBrowserBroker：默认 LocalBroker；pg 才构造 PgNotifyBroker 且不预连库", () => {
    let connects = 0
    const fakeConnect = (): PgNotifyClient => {
      connects += 1
      throw new Error("构造期不应连接 PG")
    }
    const localBridge = {
      owns: () => true,
      dispatch: async (): Promise<BrowserCallOutcome> => ({ ok: true, data: null }),
      accept: async (): Promise<BrowserCallOutcome> => ({ ok: true, data: null }),
    }

    const local = createBrowserBroker({}, localBridge, { connectDb: fakeConnect })
    expect(local).toBeInstanceOf(LocalBroker)
    expect(local.kind).toBe(BROKER_LOCAL)

    const pg = createBrowserBroker(
      { [BROWSER_BROKER_ENV]: "pg" },
      localBridge,
      { instanceId: "inst_test", connectDb: fakeConnect },
    )
    expect(pg).toBeInstanceOf(PgNotifyBroker)
    expect(pg.kind).toBe(BROKER_PG)
    if (pg instanceof PgNotifyBroker) expect(pg.instanceId).toBe("inst_test")
    expect(connects).toBe(0)
  })

  test("FR-026 LocalBroker 委托本地派发；BrowserCallDispatcher 走注入 broker 缝", async () => {
    const seen: Array<{ userId: string; envelope: BrowserBrokerEnvelope }> = []
    const local = new LocalBroker(async (userId, item) => {
      seen.push({ userId, envelope: item })
      return { ok: true, data: { from: "local-broker" } }
    })
    const direct = await local.dispatch(USER_A, envelope("req_local_1"))
    expect(direct).toEqual({ ok: true, data: { from: "local-broker" } })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.userId).toBe(USER_A)
    expect(seen[0]?.envelope.tool).toBe("read_page")

    const hub = await newHub()
    const bridge = await attachBridge(hub, USER_A)
    const brokerSeen: Array<{ userId: string; envelope: BrowserBrokerEnvelope }> = []
    const broker: BrowserBroker = {
      kind: BROKER_LOCAL,
      dispatch: async (userId, item) => {
        brokerSeen.push({ userId, envelope: item })
        return { ok: true, data: { from: "injected" } }
      },
      publish: async () => undefined,
    }
    const dispatcher = new BrowserCallDispatcher(hub, { broker, queueTimeoutMs: 5000 })
    const outcome = await dispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "注入" }))
    expect(outcome).toEqual({ ok: true, data: { from: "injected" } })
    expect(brokerSeen).toHaveLength(1)
    expect(brokerSeen[0]?.userId).toBe(USER_A)
    expect(brokerSeen[0]?.envelope).toMatchObject({
      sessionId: SESSION_A,
      tool: "read_page",
      args: { focus: "注入" },
      timeoutMs: 5000,
    })
    expect(bridge.transport.calls()).toHaveLength(0)
  })

  test("FR-027 PgNotifyBroker 纯函数编解码：频道常量、必需字段、往返与 ≤8000 字节上限", () => {
    expect(BROWSER_BROKER_CHANNEL).toBe("openhive_browser_relay")
    expect(Buffer.byteLength(BROWSER_BROKER_CHANNEL, "utf8")).toBeLessThanOrEqual(63)
    expect(BROKER_PAYLOAD_MAX_BYTES).toBe(8000)

    const notification: PgBrokerNotification = {
      kind: "dispatch",
      instanceId: "inst_a",
      requestId: "req_1",
      userId: USER_A,
      envelope: envelope("req_1"),
    }
    const encoded = encodePgBrokerPayload(notification)
    const decoded = decodePgBrokerPayload(encoded)
    expect(decoded).toEqual(notification)
    expect(decoded?.envelope?.sessionId).toBe(SESSION_A)
    expect(encoded).toContain(SESSION_A)

    const resultNotification: PgBrokerNotification = {
      kind: "result",
      instanceId: "inst_b",
      requestId: "req_1",
      userId: USER_A,
      outcome: { ok: true, data: { rows: 1 } },
    }
    expect(decodePgBrokerPayload(encodePgBrokerPayload(resultNotification))).toEqual(resultNotification)

    for (const field of ["instanceId", "requestId", "userId"] as const) {
      expect(() =>
        encodePgBrokerPayload({ ...notification, [field]: "   " } as PgBrokerNotification),
      ).toThrow()
    }

    const base = encodePgBrokerPayload({
      ...notification,
      envelope: { ...envelope("req_1"), args: { blob: "" } },
    })
    const maxBlob = BROKER_PAYLOAD_MAX_BYTES - Buffer.byteLength(base, "utf8")
    const atLimit = encodePgBrokerPayload({
      ...notification,
      envelope: { ...envelope("req_1"), args: { blob: "x".repeat(maxBlob) } },
    })
    expect(Buffer.byteLength(atLimit, "utf8")).toBe(BROKER_PAYLOAD_MAX_BYTES)
    expect(decodePgBrokerPayload(atLimit)).not.toBeNull()

    const overNotification: PgBrokerNotification = {
      ...notification,
      envelope: { ...envelope("req_1"), args: { blob: "x".repeat(maxBlob + 1) } },
    }
    expect(() => encodePgBrokerPayload(overNotification)).toThrow()
    expect(decodePgBrokerPayload(JSON.stringify(overNotification))).toBeNull()

    for (const invalid of [
      "",
      "null",
      "[]",
      "{not-json",
      JSON.stringify({ instanceId: "inst", requestId: "req", userId: "u", kind: "unknown" }),
      JSON.stringify({ instanceId: "inst", requestId: "req", userId: "", kind: "dispatch" }),
      JSON.stringify({ instanceId: "inst", requestId: "req", userId: "u", kind: "dispatch", envelope: { tool: 1 } }),
      JSON.stringify({ instanceId: "inst", requestId: "req", userId: "u", kind: "result", outcome: { ok: "yes" } }),
    ]) {
      expect(decodePgBrokerPayload(invalid)).toBeNull()
    }
  })

  test("FR-027 PgNotifyBroker 惰性连接：publish 才建连一次，走频道并发送合法载荷", async () => {
    let connects = 0
    const notified: Array<{ channel: string; payload: string }> = []
    const fakeConnect = (): PgNotifyClient => {
      connects += 1
      return {
        $client: {
          listen: async () => ({ unlisten: async () => undefined }),
          notify: async (channel, payload = "") => {
            notified.push({ channel, payload })
          },
        },
      }
    }
    const bridge = {
      owns: () => false,
      dispatch: async (): Promise<BrowserCallOutcome> => ({ ok: true, data: null }),
      accept: async (): Promise<BrowserCallOutcome> => ({ ok: true, data: null }),
    }
    const broker = new PgNotifyBroker({
      env: {},
      instanceId: "inst_sender",
      local: bridge,
      connectDb: fakeConnect,
    })
    expect(connects).toBe(0)

    const first: PgBrokerNotification = {
      kind: "dispatch",
      instanceId: "inst_sender",
      requestId: "req_pg_1",
      userId: USER_A,
      envelope: envelope("req_pg_1"),
    }
    const second: PgBrokerNotification = {
      kind: "result",
      instanceId: "inst_receiver",
      requestId: "req_pg_1",
      userId: USER_A,
      outcome: { ok: true, data: null },
    }
    await broker.publish(first)
    await broker.publish(second)

    expect(connects).toBe(1)
    expect(notified).toHaveLength(2)
    expect(notified[0]?.channel).toBe(BROWSER_BROKER_CHANNEL)
    expect(decodePgBrokerPayload(notified[0]?.payload ?? "")).toEqual(first)
    expect(decodePgBrokerPayload(notified[1]?.payload ?? "")).toEqual(second)

    // fix wave2 FR-027：>8000 字节不再抛错，而是拆成多片（每片 ≤8000）并可重组。
    const big = {
      ...first,
      envelope: { ...envelope("req_pg_big"), args: { blob: "x".repeat(BROKER_PAYLOAD_MAX_BYTES) } },
    }
    await broker.publish(big)
    const chunkMessages = notified.slice(2).map((item) => item.payload)
    expect(chunkMessages.length).toBeGreaterThan(1)
    for (const message of chunkMessages) {
      expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(BROKER_PAYLOAD_MAX_BYTES)
      expect(parsePgBrokerChunkMessage(message)).not.toBeNull()
    }
    expect(decodePgBrokerTransportChunks(chunkMessages)).toEqual(big)

    // 超过整条传输上限（8MiB）显式拒绝，不静默截断/超时。
    const overNotification = {
      ...first,
      envelope: { ...envelope("req_pg_over"), args: { blob: "x".repeat(BROKER_TRANSFER_MAX_BYTES) } },
    }
    const overFailure = broker.publish(overNotification).then(
      () => null,
      (error: unknown) => error,
    )
    expect(await overFailure).toBeInstanceOf(BrowserBrokerPayloadError)
    expect(notified).toHaveLength(2 + chunkMessages.length)
    await broker.close()
  })

  test("FR-027 PgNotifyBroker 远端 dispatch 结果回传（假客户端 LISTEN/NOTIFY 回路）", async () => {
    const listeners = new Set<{ channel: string; onnotify: (payload: string) => void }>()
    const fakeConnect = (): PgNotifyClient => ({
      $client: {
        listen: async (channel, onnotify) => {
          const entry = { channel, onnotify }
          listeners.add(entry)
          return { unlisten: async () => void listeners.delete(entry) }
        },
        notify: async (channel, payload = "") => {
          for (const listener of Array.from(listeners)) {
            if (listener.channel === channel) listener.onnotify(payload)
          }
        },
      },
    })
    const owner = new PgNotifyBroker({
      env: {},
      instanceId: "inst_remote_owner",
      local: {
        owns: (userId) => userId === USER_A,
        dispatch: async () => ({ ok: true, data: { remote: "handled" } }),
        accept: async () => ({ ok: true, data: { remote: "handled" } }),
      },
      connectDb: fakeConnect,
    })
    await owner.listen()

    const localOwner = await owner.dispatch(USER_A, envelope("req_owned"))
    expect(localOwner).toEqual({ ok: true, data: { remote: "handled" } })

    const caller = new PgNotifyBroker({
      env: {},
      instanceId: "inst_remote_caller",
      local: {
        owns: () => false,
        dispatch: async () => ({ ok: true, data: null }),
        accept: async () => ({ ok: true, data: null }),
      },
      connectDb: fakeConnect,
    })
    const remoteResult = await caller.dispatch(USER_A, { ...envelope("req_cross"), timeoutMs: 200 })
    expect(remoteResult).toEqual({ ok: true, data: { remote: "handled" } })
    await caller.close()
    await owner.close()
  })

  test("FR-027 PgNotifyBroker 无接收方回传时超时抛 BrowserBrokerError(timeout)，关闭拒绝未决调用", async () => {
    const fakeConnect = (): PgNotifyClient => ({
      $client: {
        listen: async () => ({ unlisten: async () => undefined }),
        notify: async () => undefined,
      },
    })
    const broker = new PgNotifyBroker({
      env: {},
      instanceId: "inst_timeout",
      local: {
        owns: () => false,
        dispatch: async () => ({ ok: true, data: null }),
        accept: async () => ({ ok: true, data: null }),
      },
      connectDb: fakeConnect,
    })
    const timeoutFailure = broker
      .dispatch(USER_A, { ...envelope("req_timeout"), timeoutMs: 30 })
      .then(
        () => null,
        (error: unknown) => error,
      )
    expect(await timeoutFailure).toBeInstanceOf(BrowserBrokerError)
    const pendingFailure = broker
      .dispatch(USER_A, { ...envelope("req_timeout_2"), timeoutMs: 500 })
      .then(
        () => null,
        (error: unknown) => error,
      )
    await delay(5)
    await broker.close()
    expect(await pendingFailure).toMatchObject({ code: "bridge_offline" })
  })
})

interface FakePgBus {
  readonly connectDb: () => PgNotifyClient
  readonly published: PgBrokerNotification[]
  readonly rawPublished: string[]
}

function createFakePgBus(): FakePgBus {
  type Listener = { channel: string; onnotify: (payload: string) => void; active: boolean }
  const listeners = new Set<Listener>()
  const published: PgBrokerNotification[] = []
  const rawPublished: string[] = []
  const chunkParts = new Map<string, { total: number; parts: Map<number, string> }>()
  const recordPublished = (payload: string) => {
    const decoded = decodePgBrokerPayload(payload)
    if (decoded !== null) {
      published.push(decoded)
      return
    }
    const chunk = parsePgBrokerChunkMessage(payload)
    if (chunk === null) return
    let entry = chunkParts.get(chunk.transferId)
    if (entry === undefined) {
      entry = { total: chunk.total, parts: new Map() }
      chunkParts.set(chunk.transferId, entry)
    }
    entry.parts.set(chunk.seq, payload)
    if (entry.parts.size !== entry.total) return
    const ordered: string[] = []
    for (let seq = 0; seq < entry.total; seq += 1) {
      const part = entry.parts.get(seq)
      if (part === undefined) return
      ordered.push(part)
    }
    const reassembled = decodePgBrokerTransportChunks(ordered)
    if (reassembled !== null) {
      chunkParts.delete(chunk.transferId)
      published.push(reassembled)
    }
  }
  return {
    published,
    rawPublished,
    connectDb: () => ({
      $client: {
        listen: async (channel, onnotify) => {
          const entry: Listener = { channel, onnotify, active: true }
          listeners.add(entry)
          return {
            unlisten: async () => {
              entry.active = false
              listeners.delete(entry)
            },
          }
        },
        notify: async (channel, payload = "") => {
          if (Buffer.byteLength(payload, "utf8") > BROKER_PAYLOAD_MAX_BYTES) {
            throw new Error("PG NOTIFY 单条载荷超过 8000 字节")
          }
          rawPublished.push(payload)
          recordPublished(payload)
          for (const listener of Array.from(listeners)) {
            if (listener.channel !== channel) continue
            queueMicrotask(() => {
              if (listener.active) listener.onnotify(payload)
            })
          }
        },
      },
    }),
  }
}

async function startOwnerQueue(options: { queueTimeoutMs?: number } = {}) {
  const hub = await newHub()
  const bridge = await attachBridge(hub, USER_A)
  const bus = createFakePgBus()
  const dispatcher = new BrowserCallDispatcher(hub, {
    queueTimeoutMs: options.queueTimeoutMs ?? 5000,
    env: { [BROWSER_BROKER_ENV]: BROKER_PG },
    brokerFactory: (env, local) =>
      new PgNotifyBroker({ env, instanceId: "inst_owner", local, connectDb: bus.connectDb }),
  })
  await dispatcher.listen()
  cleanups.push(() => dispatcher.close())
  return { hub, bridge, bus, dispatcher }
}

function createRemoteSender(bus: FakePgBus, options: { queueTimeoutMs?: number } = {}): PgNotifyBroker {
  const sender = new PgNotifyBroker({
    env: {},
    instanceId: "inst_sender",
    ...(options.queueTimeoutMs === undefined ? {} : { queueTimeoutMs: options.queueTimeoutMs }),
    local: {
      owns: () => false,
      dispatch: async () => {
        throw new Error("sender 不应本地执行派发")
      },
      accept: async () => {
        throw new Error("sender 不应接收远端请求")
      },
    },
    connectDb: bus.connectDb,
  })
  cleanups.push(() => sender.close())
  return sender
}

describe("028 T014 修复 · PG 远端调用经 owner 队列与会话绑定（FR-021 / FR-026 / FR-027）", () => {
  test("FR-026/FR-027 远端两条同会话调用经 owner 队列 FIFO 串行，不并发进入桥", async () => {
    const owner = await startOwnerQueue()
    const sender = createRemoteSender(owner.bus)

    const p1 = sender.dispatch(USER_A, {
      ...envelope("req_remote_1"),
      tool: "open_page",
      args: { system: "one" },
    })
    const p2 = sender.dispatch(USER_A, {
      ...envelope("req_remote_2"),
      tool: "read_page",
      args: { focus: "two" },
    })

    await waitFor(() => owner.bridge.transport.calls().length >= 1, "远端调用未到达 owner 桥", 1500)
    expect(owner.bridge.transport.calls()).toHaveLength(1)
    expect(owner.bridge.transport.calls()[0]).toMatchObject({
      tool: "open_page",
      requestId: "req_remote_1",
    })

    respond(owner.bridge.session, owner.bridge.transport.calls()[0], { order: 1 })
    expect(await p1).toEqual({ ok: true, data: { order: 1 } })
    await waitFor(() => owner.bridge.transport.calls().length === 2, "远端第二条未按 FIFO 派发", 1500)
    expect(owner.bridge.transport.calls()[1]).toMatchObject({
      tool: "read_page",
      requestId: "req_remote_2",
    })

    respond(owner.bridge.session, owner.bridge.transport.calls()[1], { order: 2 })
    expect(await p2).toEqual({ ok: true, data: { order: 2 } })
  })

  test("FR-021/FR-027 远端调用活跃时不同 session 立即 session_mismatch，不进入 owner 桥", async () => {
    const owner = await startOwnerQueue()
    const sender = createRemoteSender(owner.bus)

    const active = sender.dispatch(USER_A, { ...envelope("req_remote_active"), timeoutMs: 3000 })
    await waitFor(() => owner.bridge.transport.calls().length === 1, "远端活跃调用未到达桥", 1500)
    expect(owner.bridge.transport.calls()[0]).toMatchObject({ requestId: "req_remote_active" })

    const conflict = await sender.dispatch(USER_A, {
      ...envelope("req_remote_conflict"),
      sessionId: SESSION_B,
      timeoutMs: 500,
    })
    expect(conflict).toMatchObject({ ok: false, code: "session_mismatch" })
    expect(owner.bridge.transport.calls()).toHaveLength(1)

    respond(owner.bridge.session, owner.bridge.transport.calls()[0], { active: true })
    expect(await active).toEqual({ ok: true, data: { active: true } })
  })

  test("FR-026/FR-027 本地调用与远端入站调用同会话串行（远端不绕过 owner 队列）", async () => {
    const owner = await startOwnerQueue()
    const sender = createRemoteSender(owner.bus)

    const local = owner.dispatcher.call(request(USER_A, SESSION_A, "open_page", { system: "local" }))
    await waitFor(() => owner.bridge.transport.calls().length === 1, "本地调用未到达桥", 1500)
    expect(owner.bridge.transport.calls()[0]).toMatchObject({ tool: "open_page", args: { system: "local" } })

    const remote = sender.dispatch(USER_A, {
      ...envelope("req_remote_mixed"),
      tool: "read_page",
      args: { focus: "remote" },
    })
    await delay(30)
    expect(owner.bridge.transport.calls()).toHaveLength(1)

    respond(owner.bridge.session, owner.bridge.transport.calls()[0], { local: true })
    expect(await local).toEqual({ ok: true, data: { local: true } })
    await waitFor(() => owner.bridge.transport.calls().length === 2, "远端调用未在本地调用结束后派发", 1500)
    expect(owner.bridge.transport.calls()[1]).toMatchObject({
      tool: "read_page",
      args: { focus: "remote" },
    })

    respond(owner.bridge.session, owner.bridge.transport.calls()[1], { remote: true })
    expect(await remote).toEqual({ ok: true, data: { remote: true } })
  })

  test("FR-027 PG 模式跨实例派发走 BrowserCallDispatcher：sender 无在线桥、owner 有桥，经假 PG 总线端到端", async () => {
    const bus = createFakePgBus()
    const ownerHub = await newHub()
    const senderHub = await newHub()
    const ownerBridge = await attachBridge(ownerHub, USER_A)
    expect(senderHub.onlineUserIds()).toEqual([])
    expect(ownerHub.onlineUserIds()).toEqual([USER_A])

    const pgEnv = { [BROWSER_BROKER_ENV]: BROKER_PG }
    const ownerDispatcher = new BrowserCallDispatcher(ownerHub, {
      env: pgEnv,
      queueTimeoutMs: 200,
      brokerFactory: (env, local) =>
        new PgNotifyBroker({
          env,
          instanceId: "inst_dispatch_owner",
          local,
          connectDb: bus.connectDb,
          queueTimeoutMs: 200,
        }),
    })
    const senderDispatcher = new BrowserCallDispatcher(senderHub, {
      env: pgEnv,
      queueTimeoutMs: 200,
      brokerFactory: (env, local) =>
        new PgNotifyBroker({
          env,
          instanceId: "inst_dispatch_sender",
          local,
          connectDb: bus.connectDb,
          queueTimeoutMs: 200,
        }),
    })
    cleanups.push(() => ownerDispatcher.close(), () => senderDispatcher.close())
    await ownerDispatcher.listen()
    await senderDispatcher.listen()

    // 调用方实例没有在线桥：不得在 enqueue/startEntry 处直接判 bridge_offline。
    const pending = senderDispatcher.call(request(USER_A, SESSION_A, "read_page", { focus: "跨实例" }, 1000))
    await waitFor(() => ownerBridge.transport.calls().length === 1, "跨实例调用未到达 owner 桥", 1500)
    const call = ownerBridge.transport.calls()[0]!
    expect(call).toMatchObject({ type: "call", tool: "read_page", args: { focus: "跨实例" } })
    const requestId = String(call.requestId)
    expect(bus.published.some((item) => item.kind === "dispatch" && item.requestId === requestId)).toBe(true)

    respond(ownerBridge.session, call, { cross: "ok" })
    expect(await pending).toEqual({ ok: true, data: { cross: "ok" } })
    expect(bus.published.some((item) => item.kind === "result" && item.requestId === requestId)).toBe(true)
    expect(ownerBridge.transport.calls()).toHaveLength(1)
    expect(senderHub.onlineUserIds()).toEqual([])
  })

  test("FR-026/FR-027 远端同会话排队超时按本地语义返回 session_busy", async () => {
    const owner = await startOwnerQueue({ queueTimeoutMs: 40 })
    const sender = createRemoteSender(owner.bus, { queueTimeoutMs: 200 })

    const active = owner.dispatcher.call(request(USER_A, SESSION_A, "open_page", { system: "hold" }))
    await waitFor(() => owner.bridge.transport.calls().length === 1, "本地调用未到达桥", 1500)

    // envelope.timeoutMs=10 远小于 owner 排队超时；sender 的排队宽限（queueTimeoutMs）保证
    // 先由 owner 在 40ms 处返回 session_busy，而不是 sender 在 10ms 处提前 timeout。
    const outcome = await sender.dispatch(USER_A, { ...envelope("req_remote_busy"), timeoutMs: 10 })
    expect(outcome).toMatchObject({ ok: false, code: "session_busy" })
    expect(owner.bridge.transport.calls()).toHaveLength(1)

    respond(owner.bridge.session, owner.bridge.transport.calls()[0], { hold: true })
    expect(await active).toEqual({ ok: true, data: { hold: true } })
  })

  test("FR-027 大载荷分片传输：>8000 字节请求与 32KiB 快照结果经多片 NOTIFY 跨实例重组（每片 ≤8000）", async () => {
    const owner = await startOwnerQueue()
    const sender = createRemoteSender(owner.bus)
    const largeArgs = { focus: "大表", blob: "甲".repeat(9000) }
    const pending = sender.dispatch(USER_A, {
      ...envelope("req_chunked_dispatch"),
      tool: "read_page",
      args: largeArgs,
      timeoutMs: 3000,
    })
    await waitFor(() => owner.bridge.transport.calls().length === 1, "分片请求未到达 owner 桥", 2000)
    const call = owner.bridge.transport.calls()[0]!
    expect(call.args).toEqual(largeArgs)
    expect(owner.bus.rawPublished.length).toBeGreaterThan(1)
    for (const raw of owner.bus.rawPublished) {
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(BROKER_PAYLOAD_MAX_BYTES)
    }

    const bigRows = Array.from({ length: 60 }, (_, index) => [
      String(index + 1),
      `第${index}行${"数据".repeat(120)}`,
    ])
    const largeResult = {
      snapshotId: "snap_chunked",
      url: "https://pilot.example/records",
      title: "大表",
      forms: [],
      tables: [
        { ref: "table_big", caption: "大表", headers: ["编号", "内容"], rows: bigRows, rowCount: 60, truncated: false },
      ],
      buttons: [],
      notices: [],
      truncated: false,
      focusHint: null,
      bytes: 32_000,
    }
    expect(Buffer.byteLength(JSON.stringify(largeResult), "utf8")).toBeGreaterThan(BROKER_PAYLOAD_MAX_BYTES)
    respond(owner.bridge.session, call, largeResult)
    const outcome = await pending
    expect(outcome).toEqual({ ok: true, data: largeResult })
    expect(owner.bus.published.some((item) => item.kind === "dispatch" && item.requestId === "req_chunked_dispatch")).toBe(true)
    expect(owner.bus.published.some((item) => item.kind === "result" && item.requestId === "req_chunked_dispatch")).toBe(true)
    for (const raw of owner.bus.rawPublished) {
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(BROKER_PAYLOAD_MAX_BYTES)
    }
    expect(sender.pendingTransferCount()).toBe(0)
    expect(owner.dispatcher).toBeDefined()
    const ownerBroker = (owner.dispatcher as unknown as { broker?: PgNotifyBroker }).broker
    if (ownerBroker instanceof PgNotifyBroker) expect(ownerBroker.pendingTransferCount()).toBe(0)
  })

  test("FR-027 分片传输超时：未收齐的半成品在 transferTimeoutMs 后丢弃（不发 accept、不占内存）", async () => {
    const listeners = new Set<(payload: string) => void>()
    const accepted: string[] = []
    const broker = new PgNotifyBroker({
      env: {},
      instanceId: "inst_transfer_timeout",
      transferTimeoutMs: 30,
      local: {
        owns: () => true,
        dispatch: async () => ({ ok: true, data: null }),
        accept: async (_userId, item) => {
          accepted.push(item.requestId)
          return { ok: true, data: null }
        },
      },
      connectDb: () => ({
        $client: {
          listen: async (_channel, onnotify) => {
            listeners.add(onnotify)
            return { unlisten: async () => void listeners.delete(onnotify) }
          },
          notify: async () => undefined,
        },
      }),
    })
    cleanups.push(() => broker.close())
    await broker.listen()
    const bigNotification: PgBrokerNotification = {
      kind: "dispatch",
      instanceId: "inst_other",
      requestId: "req_transfer_timeout",
      userId: USER_A,
      envelope: { ...envelope("req_transfer_timeout"), args: { blob: "x".repeat(12_000) } },
    }
    const messages = encodePgBrokerTransport(bigNotification)
    expect(messages.length).toBeGreaterThan(1)
    const deliver = (payload: string) => {
      for (const listener of listeners) listener(payload)
    }
    deliver(messages[0]!)
    expect(broker.pendingTransferCount()).toBe(1)
    await delay(70)
    expect(broker.pendingTransferCount()).toBe(0)
    // 超时后补发剩余分片不能拼成完整通知（缺 seq=0，不会 accept）。
    for (const message of messages.slice(1)) deliver(message)
    expect(accepted).toEqual([])
    expect(broker.pendingTransferCount()).toBeLessThanOrEqual(1)
  })

  test("FR-027 publish 任一分片失败立即 reject bridge_offline（不静默等超时）；分片大小不超单条上限", async () => {
    let notifyCalls = 0
    const broker = new PgNotifyBroker({
      env: {},
      instanceId: "inst_publish_fail",
      local: {
        owns: () => false,
        dispatch: async () => ({ ok: true, data: null }),
        accept: async () => ({ ok: true, data: null }),
      },
      connectDb: () => ({
        $client: {
          listen: async () => ({ unlisten: async () => undefined }),
          notify: async () => {
            notifyCalls += 1
            if (notifyCalls >= 2) throw new Error("pg down")
          },
        },
      }),
    })
    cleanups.push(() => broker.close())
    const startedAt = Date.now()
    const failure = await broker
      .dispatch(USER_A, {
        ...envelope("req_publish_fail"),
        args: { blob: "x".repeat(12_000) },
        timeoutMs: 2000,
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    const elapsed = Date.now() - startedAt
    expect(failure).toBeInstanceOf(BrowserBrokerError)
    expect((failure as BrowserBrokerError).code).toBe("bridge_offline")
    expect(notifyCalls).toBe(2)
    expect(elapsed).toBeLessThan(800)
  })

  test("FR-027 分片编码边界：小载荷保持单条；分片数据 ≤ 5500 原始字节；畸形分片丢弃", () => {
    const small: PgBrokerNotification = {
      kind: "dispatch",
      instanceId: "inst_codec",
      requestId: "req_small",
      userId: USER_A,
      envelope: envelope("req_small"),
    }
    expect(encodePgBrokerTransport(small)).toHaveLength(1)
    const large = {
      ...small,
      envelope: { ...envelope("req_large"), args: { blob: "z".repeat(BROKER_CHUNK_MAX_DATA_BYTES * 2 + 10) } },
    }
    const messages = encodePgBrokerTransport(large)
    expect(messages.length).toBe(3)
    for (const message of messages) {
      expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(BROKER_PAYLOAD_MAX_BYTES)
      const chunk = parsePgBrokerChunkMessage(message)
      expect(chunk).not.toBeNull()
      expect(Buffer.from(chunk?.data ?? "", "base64url").length).toBeLessThanOrEqual(BROKER_CHUNK_MAX_DATA_BYTES)
    }
    expect(decodePgBrokerTransportChunks(messages.slice(0, 2))).toBeNull()
    expect(decodePgBrokerTransportChunks([messages[0]!, messages[1]!, messages[2]!, messages[2]!])).toBeNull()
    expect(parsePgBrokerChunkMessage("x".repeat(BROKER_PAYLOAD_MAX_BYTES + 1))).toBeNull()
    expect(parsePgBrokerChunkMessage(JSON.stringify({ __openhive_broker_chunk: 1, transferId: "t", seq: 2, total: 2, data: "" }))).toBeNull()
    expect(parsePgBrokerChunkMessage(JSON.stringify({ __openhive_broker_chunk: 1, transferId: "t", seq: 0, total: 99999, data: "" }))).toBeNull()
  })
})
