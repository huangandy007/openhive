/**
 * 028 T018 · 浏览器自动化进程内基础指标（FR-028）。
 *
 * 验证 `browser-metrics.ts` 的零初始状态、计数/派生值，以及三处生产接线：
 * ① `BrowserHub` 在线连接数；② 中继转发请求/任务步数+耗时/单次快照字节（真 MCP + 假桥）；
 * ③ 内核写工具确认询问/拒绝（在 `write-gate.test.ts` 里用真 `SessionTools.resolve` 验）。
 */

import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { BROWSER_AUTOMATION_ENABLED_ENV } from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import type { Config } from "@/config/config"
import { Effect } from "effect"
import { startBrowserRelayHttp } from "@/server/openhive/browser-relay-http"
import {
  recordConfirmationAsk,
  recordConfirmationReject,
  recordForwardedRequest,
  recordSnapshotBytes,
  recordTaskStep,
  resetBrowserMetrics,
  setOnlineConnections,
  snapshotBrowserMetrics,
  type BrowserMetricsSnapshot,
} from "@/server/openhive/browser-metrics"
import { createBrowserMcpServer } from "@/server/openhive/browser-mcp-server"
import { BrowserHub, type BridgeSession, type BridgeTransport } from "@/server/openhive/browser-relay"

setDefaultTimeout(30_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-browser-metrics-"))
const USER_A = "metrics-user"
const PROJECT = "project-1"
const SESSION_A = "ses_metrics"

afterAll(() => {
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

afterEach(() => {
  resetBrowserMetrics()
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

class FakeTransport implements BridgeTransport {
  readonly sent: string[] = []
  send(text: string) {
    this.sent.push(text)
  }
  close() {}
  frames(): Array<Record<string, unknown>> {
    return this.sent.map(parseFrame)
  }
  calls(): Array<Record<string, unknown>> {
    return this.frames().filter((frame) => frame.type === "call")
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

function metaFor(): Record<string, unknown> {
  return {
    "openhive/user": USER_A,
    "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    "openhive/session": SESSION_A,
  }
}

function fixtureSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshotId: "snap_metrics_1",
    url: "https://pilot.example/records",
    title: "记录查询",
    forms: [],
    tables: [
      {
        ref: "table_records",
        caption: "记录列表",
        headers: ["编号", "名称"],
        rows: [
          ["1", "甲"],
          ["2", "乙"],
        ],
        rowCount: 2,
        truncated: false,
      },
    ],
    buttons: [],
    notices: ["查询成功"],
    truncated: false,
    focusHint: null,
    bytes: 999,
    ...overrides,
  }
}

const bindingOf: VerifiedBrowserBridge = {
  bridgeId: "bbr_metrics",
  userId: USER_A,
  terminalName: "办公室电脑",
  createdAt: 1,
  lastSeenAt: 1,
}

async function attachBridge(hub: BrowserHub): Promise<{ transport: FakeTransport; session: BridgeSession }> {
  const transport = new FakeTransport()
  const session = hub.attach(transport, {
    verifyToken: async (token) => (token === "token-metrics" ? bindingOf : null),
  })
  session.receive(
    JSON.stringify({ type: "auth", token: "token-metrics", terminalName: "办公室电脑", version: "0.1.0" }),
  )
  await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"), "auth_ok 未返回")
  return { transport, session }
}

async function callRead(
  client: Client,
  transport: FakeTransport,
  session: BridgeSession,
  snapshot: Record<string, unknown>,
) {
  const before = transport.calls().length
  const pending = client.callTool({
    name: "read_page",
    arguments: {},
    _meta: metaFor(),
  })
  await waitFor(() => transport.calls().length === before + 1, "桥未收到 call")
  const call = transport.calls()[before]
  const requestId = typeof call.requestId === "string" ? call.requestId : ""
  session.receive(JSON.stringify({ type: "result", requestId, ok: true, data: snapshot }))
  const raw = await pending
  const content = (raw.content ?? []) as Array<Record<string, unknown>>
  const text = typeof content[0]?.text === "string" ? content[0].text : ""
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

describe("028 T018 · 浏览器自动化指标（FR-028）", () => {
  test("FR-028 指标初始全零，单项计数与拒绝率派生正确", () => {
    resetBrowserMetrics()
    expect(snapshotBrowserMetrics()).toEqual({
      onlineConnections: 0,
      forwardedRequests: 0,
      taskSteps: 0,
      taskDurationTotalMs: 0,
      taskDurationMaxMs: 0,
      taskDurationLastMs: null,
      taskDurationSamples: 0,
      snapshotCount: 0,
      snapshotBytesTotal: 0,
      snapshotBytesMax: 0,
      snapshotBytesLast: 0,
      confirmationAsks: 0,
      confirmationRejects: 0,
      confirmationRejectRate: 0,
      tasks: [],
    })

    setOnlineConnections(2)
    recordForwardedRequest()
    recordTaskStep(12, "ses_metric_a")
    recordTaskStep(30, "ses_metric_a")
    recordTaskStep(7, "ses_metric_b")
    recordSnapshotBytes(100)
    recordSnapshotBytes(250)
    recordConfirmationAsk()
    recordConfirmationAsk()
    recordConfirmationReject()

    const populated = snapshotBrowserMetrics()
    expect(populated).toEqual({
      onlineConnections: 2,
      forwardedRequests: 1,
      taskSteps: 3,
      taskDurationTotalMs: 49,
      taskDurationMaxMs: 30,
      taskDurationLastMs: 7,
      taskDurationSamples: 3,
      snapshotCount: 2,
      snapshotBytesTotal: 350,
      snapshotBytesMax: 250,
      snapshotBytesLast: 250,
      confirmationAsks: 2,
      confirmationRejects: 1,
      confirmationRejectRate: 0.5,
      tasks: [
        { sessionId: "ses_metric_a", steps: 2, durationTotalMs: 42, durationMaxMs: 30, durationAvgMs: 21 },
        { sessionId: "ses_metric_b", steps: 1, durationTotalMs: 7, durationMaxMs: 7, durationAvgMs: 7 },
      ],
    })

    resetBrowserMetrics()
    expect(snapshotBrowserMetrics().confirmationRejectRate).toBe(0)
  })

  test("FR-028 任务步数只统计通过身份/会话/工具名/参数门之后的工具执行（门失败不计数）", async () => {
    resetBrowserMetrics()
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const server = createBrowserMcpServer({ hub, workspaceRoot: WORKSPACE_ROOT, timeoutMs: 50 })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "metrics-gates-test", version: "0.0.0" })
    await client.connect(clientSide)
    try {
      const directory = join(WORKSPACE_ROOT, USER_A, PROJECT)

      const noIdentity = await client.callTool({ name: "read_page", arguments: {} })
      expect(noIdentity.isError).toBe(true)
      const noSession = await client.callTool({
        name: "read_page",
        arguments: {},
        _meta: { "openhive/user": USER_A, "openhive/directory": directory },
      })
      expect(noSession.isError).toBe(true)
      const unknown = await client.callTool({ name: "click", arguments: {}, _meta: metaFor() })
      expect(unknown.isError).toBe(true)
      const badArgs = await client.callTool({
        name: "read_page",
        arguments: { focus: "x", extra: 1 },
        _meta: metaFor(),
      })
      expect(badArgs.isError).toBe(true)
      expect(snapshotBrowserMetrics().taskSteps).toBe(0)
      expect(snapshotBrowserMetrics().taskDurationSamples).toBe(0)

      const valid = await client.callTool({ name: "read_page", arguments: {}, _meta: metaFor() })
      expect(valid.isError).toBe(true) // 无在线桥 → bridge_offline，但已通过各道门，计为一次工具步。
      const after = snapshotBrowserMetrics()
      expect(after.taskSteps).toBe(1)
      expect(after.taskDurationSamples).toBe(1)
      expect(after.taskDurationLastMs).toBeGreaterThanOrEqual(0)
    } finally {
      hub.closeAll()
      await client.close()
      await server.close()
    }
  })

  test("FR-028 中继接线：在线连接数、转发请求、任务步数与耗时、快照字节随真实调用递增", async () => {
    resetBrowserMetrics()
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const { transport, session } = await attachBridge(hub)
    expect(snapshotBrowserMetrics()).toMatchObject({
      onlineConnections: 1,
      forwardedRequests: 0,
      taskSteps: 0,
      snapshotCount: 0,
    })

    const server = createBrowserMcpServer({ hub, workspaceRoot: WORKSPACE_ROOT, timeoutMs: 5000 })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "metrics-test", version: "0.0.0" })
    await client.connect(clientSide)

    const first = await callRead(client, transport, session, fixtureSnapshot())
    const firstBytes = typeof first.bytes === "number" ? first.bytes : -1
    expect(firstBytes).toBeGreaterThan(0)
    const afterFirst = snapshotBrowserMetrics()
    expect(afterFirst.onlineConnections).toBe(1)
    expect(afterFirst.forwardedRequests).toBe(1)
    expect(afterFirst.taskSteps).toBe(1)
    expect(afterFirst.taskDurationSamples).toBe(1)
    expect(afterFirst.taskDurationLastMs).toBe(afterFirst.taskDurationTotalMs)
    expect(afterFirst.taskDurationMaxMs).toBe(afterFirst.taskDurationTotalMs)
    expect(afterFirst.taskDurationTotalMs).toBeGreaterThanOrEqual(0)
    expect(afterFirst.snapshotCount).toBe(1)
    expect(afterFirst.snapshotBytesLast).toBe(firstBytes)
    expect(afterFirst.snapshotBytesMax).toBe(firstBytes)
    expect(afterFirst.snapshotBytesTotal).toBe(firstBytes)

    const second = await callRead(client, transport, session, fixtureSnapshot({ snapshotId: "snap_metrics_2" }))
    const secondBytes = typeof second.bytes === "number" ? second.bytes : -1
    expect(secondBytes).toBeGreaterThan(0)
    const afterSecond = snapshotBrowserMetrics()
    expect(afterSecond.forwardedRequests).toBe(2)
    expect(afterSecond.taskSteps).toBe(2)
    expect(afterSecond.taskDurationSamples).toBe(2)
    expect(afterSecond.taskDurationTotalMs).toBeGreaterThanOrEqual(afterFirst.taskDurationTotalMs)
    expect(afterSecond.snapshotCount).toBe(2)
    expect(afterSecond.snapshotBytesLast).toBe(secondBytes)
    expect(afterSecond.snapshotBytesTotal).toBe(firstBytes + secondBytes)
    expect(afterSecond.snapshotBytesMax).toBe(Math.max(firstBytes, secondBytes))
    // 任务级聚合（任务 = sessionId）：两次调用都归到 SESSION_A。
    expect(afterSecond.tasks).toHaveLength(1)
    expect(afterSecond.tasks[0]).toMatchObject({ sessionId: SESSION_A, steps: 2 })
    expect(afterSecond.tasks[0]?.durationTotalMs).toBe(afterSecond.taskDurationTotalMs)

    session.disconnect()
    expect(snapshotBrowserMetrics().onlineConnections).toBe(0)

    hub.closeAll()
    await client.close()
    await server.close()
  })

  test("FR-028 生产中继指标导出：startBrowserRelayHttp 周期日志 + stop 最终快照交给注入 logger", async () => {
    resetBrowserMetrics()
    setOnlineConnections(3)
    recordTaskStep(25, "ses_metrics_export")
    recordSnapshotBytes(777)
    const received: Array<{ readonly snapshot: BrowserMetricsSnapshot; readonly reason: string }> = []
    const writes: unknown[] = []
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const config = {
      updateGlobal: (patch: unknown) => {
        writes.push(patch)
        return Effect.succeed({ info: patch as Config.Info, changed: true })
      },
    } as unknown as Pick<Config.Interface, "updateGlobal">
    const handle = await startBrowserRelayHttp({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: { [BROWSER_AUTOMATION_ENABLED_ENV]: "1" },
      config,
      isPaired: async () => true,
      metricsIntervalMs: 20,
      metricsLogger: (snapshot, reason) => received.push({ snapshot, reason }),
    })
    try {
      expect(handle.enabled).toBe(true)
      await waitFor(() => received.some((item) => item.reason === "interval"), "周期指标日志未触发", 2000)
      const periodic = received.find((item) => item.reason === "interval")
      expect(periodic?.snapshot).toMatchObject({
        onlineConnections: 3,
        taskSteps: 1,
        snapshotBytesLast: 777,
      })
      expect(periodic?.snapshot.tasks).toEqual([
        expect.objectContaining({ sessionId: "ses_metrics_export", steps: 1, durationTotalMs: 25 }),
      ])
      await handle.stop()
      const finalLogs = received.filter((item) => item.reason === "stop")
      expect(finalLogs).toHaveLength(1)
      expect(finalLogs[0]?.snapshot).toMatchObject({ onlineConnections: 3, taskSteps: 1 })
      // 再次 stop 幂等，不再重复输出。
      await handle.stop()
      expect(received.filter((item) => item.reason === "stop")).toHaveLength(1)
      expect(writes.length).toBeGreaterThanOrEqual(2)
    } finally {
      hub.closeAll()
      if (handle.enabled) await handle.stop()
    }
  })
})
