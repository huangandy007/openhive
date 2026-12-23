import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
  BROKER_LOCAL,
  BROKER_PG,
  BROWSER_AUTOMATION_ENABLED_ENV,
  BROWSER_BROKER_ENV,
  BROWSER_MCP_SERVER,
} from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Npm } from "@opencode-ai/core/npm"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Exit, Layer, Scope } from "effect"
import { HttpClient } from "effect/unstable/http"
import { Config } from "@/config/config"
import { Account } from "../../src/account/account"
import { Auth } from "../../src/auth"
import { Env } from "../../src/env"
import { AuthTest } from "../fake/auth"
import { AccountTest } from "../fake/account"
import { NpmTest } from "../fake/npm"
import { TestConfig } from "../fixture/config"
import { InstanceRuntime } from "@/project/instance-runtime"
import { testEffect } from "../lib/effect"
import { OpenhivePg } from "@/server/openhive/pg"
import {
  PgNotifyBroker,
  type BrowserBroker,
  type PgNotifyClient,
} from "@/server/openhive/browser-broker"
import {
  BrowserHub,
  type BridgeSession,
  type BridgeTransport,
} from "@/server/openhive/browser-relay"
import {
  LOOPBACK_HOSTNAME,
  MCP_PATH,
  PORT_ENV,
  createLayer,
  relayPortOf,
  startBrowserRelayHttp,
  type BrowserRelayHttpHandle,
} from "@/server/openhive/browser-relay-http"
import { 串行写 } from "@/server/openhive/mcp-config-writer"

/**
 * 028 T010 · 中继进程内启动与配置写入（FR-022 / FR-024 / FR-027）。
 *
 * 判据：
 * ① 开关关闭（缺省 / 非 "1"）：不监听、不写配置；
 * ② 开关开启：只绑 127.0.0.1、MCP 真端口握手并可调只读工具（经 fake 桥）、
 *    `mcp["openhive-browser"]` 指向 loopback `/mcp`，关闭时释放端口并移除配置项；
 * ③ 写入走 `mcp-config-writer` 串行写者（与其它全局配置写不交错）；
 * ④ 写入后 `Config.replaceGlobalMcp` 原样保留 `openhive-browser`（含重启场景）；
 * ⑤ 作用域层随服务生命周期启动/收尾。
 *
 * 变异：把 `Bun.serve` 的 hostname 改成 `0.0.0.0` ⇒ 绑 loopback 断言红。
 */

setDefaultTimeout(30_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-relay-http-"))
const USER_A = "user-a"
const USER_B = "user-b"
const PROJECT = "project-1"
const SESSION_A = "ses_a"
const ENABLED = { [BROWSER_AUTOMATION_ENABLED_ENV]: "1" }

const handles: BrowserRelayHttpHandle[] = []
const hubs: BrowserHub[] = []

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.stop()
  }
  for (const hub of hubs.splice(0)) {
    hub.closeAll()
  }
})

afterAll(() => {
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

function track(handle: BrowserRelayHttpHandle, hub: BrowserHub): BrowserRelayHttpHandle {
  handles.push(handle)
  hubs.push(hub)
  return handle
}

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

function metaFor(user = USER_A): Record<string, unknown> {
  return {
    "openhive/user": user,
    "openhive/directory": join(WORKSPACE_ROOT, user, PROJECT),
    "openhive/session": SESSION_A,
  }
}

function fixtureSnapshot(): Record<string, unknown> {
  return {
    snapshotId: "snap_relay_http_1",
    url: "https://pilot.example/records",
    title: "记录查询",
    forms: [],
    tables: [
      {
        ref: "table_records",
        caption: "记录列表",
        headers: ["编号", "名称"],
        rows: [["1", "甲"]],
        rowCount: 1,
        truncated: false,
      },
    ],
    buttons: [],
    notices: [],
    truncated: false,
    focusHint: null,
    bytes: 1,
  }
}

function configStub(writes: unknown[]) {
  return {
    updateGlobal: (patch: unknown) => {
      writes.push(patch)
      return Effect.succeed({ info: patch as Config.Info, changed: true })
    },
  } as unknown as Pick<Config.Interface, "updateGlobal">
}

interface ToolReply {
  readonly isError: boolean
  readonly body: Record<string, unknown>
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<ToolReply> {
  const raw = await client.callTool({
    name,
    arguments: args,
    ...(meta === undefined ? {} : { _meta: meta }),
  })
  const content = (raw.content ?? []) as Array<Record<string, unknown>>
  const textItem = content.find((item) => item.type === "text")
  const text = typeof textItem?.text === "string" ? textItem.text : ""
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return { isError: raw.isError === true, body: isRecord(parsed) ? parsed : {} }
}

describe("028 T010 · 中继进程内启动与配置写入", () => {
  test("FR-024 开关关闭：不监听、不写全局配置", async () => {
    for (const env of [{}, { [BROWSER_AUTOMATION_ENABLED_ENV]: "0" }, { [BROWSER_AUTOMATION_ENABLED_ENV]: "true" }, { [BROWSER_AUTOMATION_ENABLED_ENV]: "" }]) {
      const hub = new BrowserHub()
      const writes: unknown[] = []
      const handle = track(
        await startBrowserRelayHttp({
          hub,
          workspaceRoot: WORKSPACE_ROOT,
          env,
          config: configStub(writes),
          isPaired: async () => true,
        }),
        hub,
      )
      expect(handle.enabled).toBe(false)
      expect(handle.hostname).toBeNull()
      expect(handle.port).toBe(0)
      expect(handle.url).toBeNull()
      expect(writes).toHaveLength(0)
    }
  })

  test("FR-022/FR-027 开关开启：只绑 loopback、MCP 握手调只读工具、写入配置并在关闭时清理", async () => {
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const bridge = await attachBridge(hub, USER_A)
    const writes: unknown[] = []
    const handle = track(
      await startBrowserRelayHttp({
        hub,
        workspaceRoot: WORKSPACE_ROOT,
        env: ENABLED,
        config: configStub(writes),
        isPaired: async (userId) => userId === USER_A,
      }),
      hub,
    )

    expect(handle.enabled).toBe(true)
    expect(handle.hostname).toBe(LOOPBACK_HOSTNAME)
    expect(handle.hostname).toBe("127.0.0.1")
    expect(handle.port).toBeGreaterThan(0)
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}${MCP_PATH}`)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toEqual({ mcp: { [BROWSER_MCP_SERVER]: { type: "remote", url: handle.url } } })

    const url = handle.url!
    const client = new Client({ name: "relay-http-test", version: "0.0.0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name)
      expect(tools).toContain("read_page")

      const pending = callTool(client, "read_page", {}, metaFor(USER_A))
      await waitFor(() => bridge.transport.calls().length === 1, "桥未收到 call")
      const call = bridge.transport.calls()[0]!
      expect(call).toMatchObject({ type: "call", tool: "read_page" })
      bridge.session.receive(
        JSON.stringify({ type: "result", requestId: call.requestId, ok: true, data: fixtureSnapshot() }),
      )
      const reply = await pending
      expect(reply.isError).toBe(false)
      expect(reply.body).toMatchObject({ ok: true, snapshotId: "snap_relay_http_1" })

      // 注入的 isPaired（生产接 T002 getActiveBridgeByUser）在派发前区分 not_paired。
      const notPaired = await callTool(client, "read_page", {}, metaFor(USER_B))
      expect(notPaired.isError).toBe(true)
      expect(notPaired.body).toMatchObject({ ok: false, code: "not_paired" })
      expect(bridge.transport.calls()).toHaveLength(1)

      // 无状态模式 GET 回 405（SDK 客户端靠它不挂 SSE）；未声明路径 404。
      const getResponse = await fetch(url, { method: "GET" })
      expect(getResponse.status).toBe(405)
      const unknown = await fetch(`http://127.0.0.1:${handle.port}/nope`)
      expect(unknown.status).toBe(404)
    } finally {
      await client.close()
    }

    await handle.stop()
    expect(writes).toHaveLength(2)
    expect(writes[1]).toEqual({ mcp: { [BROWSER_MCP_SERVER]: undefined } })
    let reachable = true
    try {
      await fetch(url, { method: "POST" })
    } catch {
      reachable = false
    }
    expect(reachable).toBe(false)
  })

  test("FR-027 配置写入走串行写者：与其它全局配置写不交错", async () => {
    const hub = new BrowserHub()
    const events: string[] = []
    let active = 0
    let maxActive = 0
    const config = {
      updateGlobal: () =>
        Effect.promise(async () => {
          active += 1
          maxActive = Math.max(maxActive, active)
          events.push("config-begin")
          await delay(40)
          events.push("config-end")
          active -= 1
          return { info: {} as Config.Info, changed: true }
        }),
    } as unknown as Pick<Config.Interface, "updateGlobal">

    const queued = 串行写(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push("queue-begin")
      await delay(40)
      events.push("queue-end")
      active -= 1
    })

    const handle = track(
      await startBrowserRelayHttp({
        hub,
        workspaceRoot: WORKSPACE_ROOT,
        env: ENABLED,
        config,
        isPaired: async () => true,
      }),
      hub,
    )
    await queued

    expect(handle.enabled).toBe(true)
    expect(maxActive).toBe(1)
    expect(events).toEqual(["queue-begin", "queue-end", "config-begin", "config-end"])
  })

  test("FR-022/FR-027 端口：缺省或非法 OPENHIVE_BROWSER_RELAY_PORT 回落 0，合法值原样采用", async () => {
    expect(PORT_ENV).toBe("OPENHIVE_BROWSER_RELAY_PORT")
    expect(relayPortOf({})).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "" })).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "0" })).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "abc" })).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "-1" })).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "70000" })).toBe(0)
    expect(relayPortOf({ [PORT_ENV]: "41234" })).toBe(41234)

    const hub = new BrowserHub()
    const writes: unknown[] = []
    const handle = track(
      await startBrowserRelayHttp({
        hub,
        workspaceRoot: WORKSPACE_ROOT,
        env: { ...ENABLED, [PORT_ENV]: "not-a-port" },
        config: configStub(writes),
        isPaired: async () => true,
      }),
      hub,
    )
    expect(handle.enabled).toBe(true)
    expect(handle.port).toBeGreaterThan(0)
    expect(handle.port).not.toBe(0)
  })

  test("FR-024 作用域层：开关关闭时不监听、不写配置", async () => {
    const hub = new BrowserHub()
    const writes: unknown[] = []
    const fakeConfig = TestConfig.make({
      updateGlobal: (patch) => {
        writes.push(patch)
        return Effect.succeed({ info: patch, changed: true })
      },
    })
    const layer = createLayer({ env: {}, hub, workspaceRoot: WORKSPACE_ROOT, isPaired: async () => true }).pipe(
      Layer.provide(Layer.succeed(Config.Service, fakeConfig)),
      Layer.provide(
        Layer.succeed(OpenhivePg.Service, { pg: () => { throw new Error("unused") } } as unknown as OpenhivePg.Interface),
      ),
    )
    await Effect.runPromise(Effect.scoped(Layer.build(layer)))
    expect(writes).toHaveLength(0)
  })

  test("FR-027 作用域层：开启时随生命周期启动、作用域关闭后释放端口并清理配置", async () => {
    const hub = new BrowserHub()
    const writes: unknown[] = []
    const fakeConfig = TestConfig.make({
      updateGlobal: (patch) => {
        writes.push(patch)
        return Effect.succeed({ info: patch, changed: true })
      },
    })
    const layer = createLayer({
      env: ENABLED,
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      isPaired: async () => true,
    }).pipe(
      Layer.provide(Layer.succeed(Config.Service, fakeConfig)),
      Layer.provide(
        Layer.succeed(OpenhivePg.Service, { pg: () => { throw new Error("unused") } } as unknown as OpenhivePg.Interface),
      ),
    )
    await Effect.runPromise(Effect.scoped(Layer.build(layer)))

    expect(writes).toHaveLength(2)
    const startPatch = writes[0] as { mcp: Record<string, { type: string; url: string }> }
    const entry = startPatch.mcp[BROWSER_MCP_SERVER]!
    expect(entry.type).toBe("remote")
    const url = new URL(entry.url)
    expect(url.protocol).toBe("http:")
    expect(url.hostname).toBe("127.0.0.1")
    expect(url.pathname).toBe(MCP_PATH)
    expect(writes[1]).toEqual({ mcp: { [BROWSER_MCP_SERVER]: undefined } })

    let reachable = true
    try {
      await fetch(entry.url, { method: "POST" })
    } catch {
      reachable = false
    }
    expect(reachable).toBe(false)
  })

  test("FR-027 作用域层：同进程重复挂载只启动一份中继（作用域收尾后允许再挂）", async () => {
    const hub = new BrowserHub()
    const writes: unknown[] = []
    const fakeConfig = TestConfig.make({
      updateGlobal: (patch) => {
        writes.push(patch)
        return Effect.succeed({ info: patch, changed: true })
      },
    })
    const makeLayer = () =>
      createLayer({ env: ENABLED, hub, workspaceRoot: WORKSPACE_ROOT, isPaired: async () => true }).pipe(
        Layer.provide(Layer.succeed(Config.Service, fakeConfig)),
        Layer.provide(
          Layer.succeed(OpenhivePg.Service, { pg: () => { throw new Error("unused") } } as unknown as OpenhivePg.Interface),
        ),
      )

    const during = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        return yield* Effect.gen(function* () {
          yield* Layer.buildWithScope(makeLayer(), scope)
          yield* Layer.buildWithScope(makeLayer(), scope)
          return writes.length
        }).pipe(Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.ignore)))
      }),
    )
    expect(during).toBe(1)
    expect(writes).toHaveLength(2)
    expect(writes[1]).toEqual({ mcp: { [BROWSER_MCP_SERVER]: undefined } })

    // 作用域收尾后标记复位：再次挂载能正常启动并收尾。
    await Effect.runPromise(Effect.scoped(Layer.build(makeLayer())))
    expect(writes).toHaveLength(4)
  })

  test("FR-027 T014 修复：pg broker 生产启动调用 listen 一次、stop 调用 close 并释放监听", async () => {
    const hub = new BrowserHub()
    let connects = 0
    let listenCalls = 0
    let unlistenCalls = 0
    let sqlCloseCalls = 0
    const connectDb = (): PgNotifyClient => {
      connects += 1
      return {
        $client: {
          listen: async () => {
            listenCalls += 1
            return {
              unlisten: async () => {
                unlistenCalls += 1
              },
            }
          },
          notify: async () => undefined,
          close: async () => {
            sqlCloseCalls += 1
          },
        },
      }
    }
    const writes: unknown[] = []
    const handle = await startBrowserRelayHttp({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: { ...ENABLED, [BROWSER_BROKER_ENV]: BROKER_PG },
      config: configStub(writes),
      isPaired: async () => true,
      brokerFactory: (env, local) =>
        new PgNotifyBroker({ env, instanceId: "inst_relay_pg", local, connectDb }),
    })
    try {
      expect(handle.enabled).toBe(true)
      expect(connects).toBe(1)
      expect(listenCalls).toBe(1)
      expect(unlistenCalls).toBe(0)

      await handle.stop()
      expect(unlistenCalls).toBe(1)
      expect(sqlCloseCalls).toBe(1)

      await handle.stop()
      expect(unlistenCalls).toBe(1)
      expect(sqlCloseCalls).toBe(1)
    } finally {
      await handle.stop()
      hub.closeAll()
    }
  })

  test("FR-027 T014 修复：local 模式生产启动/收尾不调用 listen/close（保持零网络）", async () => {
    const hub = new BrowserHub()
    let factoryCalls = 0
    let listenCalls = 0
    let closeCalls = 0
    const fakeLocalBroker: BrowserBroker = {
      kind: BROKER_LOCAL,
      dispatch: async () => ({ ok: true, data: null }),
      publish: async () => undefined,
      listen: async () => {
        listenCalls += 1
      },
      close: async () => {
        closeCalls += 1
      },
    }
    const writes: unknown[] = []
    const handle = await startBrowserRelayHttp({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: ENABLED,
      config: configStub(writes),
      isPaired: async () => true,
      brokerFactory: () => {
        factoryCalls += 1
        return fakeLocalBroker
      },
    })
    try {
      expect(handle.enabled).toBe(true)
      expect(factoryCalls).toBe(1)
      expect(listenCalls).toBe(0)
      await handle.stop()
      expect(closeCalls).toBe(0)
    } finally {
      await handle.stop()
      hub.closeAll()
    }
  })
})

// ---------------------------------------------------------------------------
// 真 Config：写入后 replaceGlobalMcp 保留 openhive-browser，关闭时移除该键
// ---------------------------------------------------------------------------

const unexpectedHttp = HttpClient.make((request) =>
  Effect.die(`unexpected http request: ${request.method} ${request.url}`),
)

const realConfigLayer = LayerNode.compile(
  LayerNode.group([Config.node, FSUtil.node, Env.node, CrossSpawnSpawner.node]),
  [
    [Auth.node, AuthTest.empty],
    [Account.node, AccountTest.empty],
    [Npm.node, NpmTest.noop],
    [httpClient, Layer.succeed(HttpClient.HttpClient, unexpectedHttp)],
  ],
)

const it = testEffect(realConfigLayer)

const clearEffect = (wait = false) =>
  Config.use.invalidate().pipe(
    Effect.scoped,
    Effect.provide(realConfigLayer),
    Effect.andThen(wait ? Effect.promise(() => InstanceRuntime.disposeAllInstances()) : Effect.void),
  )

const withGlobalConfigDir = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const previous = Global.Path.config
      ;(Global.Path as { config: string }).config = dir
      yield* clearEffect(true)
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.gen(function* () {
        ;(Global.Path as { config: string }).config = previous
        yield* clearEffect(true)
      }),
  )

const 治理 = { type: "remote", url: "http://127.0.0.1:4010/mcp" } as const

const 初稿 = `{
  "$schema": "https://opencode.ai/config.json",
  "model": "test/model",
  "mcp": {
    "openhive-governance": { "type": "remote", "url": "http://127.0.0.1:4010/mcp" },
    "asset_old": { "type": "local", "command": ["old"] }
  }
}`

function 临时全局目录(内容: string): string {
  const dir = mkdtempSync(join(tmpdir(), "openhive-relay-http-config-"))
  writeFileSync(join(dir, "opencode.jsonc"), 内容)
  return dir
}

const 读文件 = (dir: string) => readFileSync(join(dir, "opencode.jsonc"), "utf8")

describe("028 T010 · 真 Config 保留与清理", () => {
  beforeEach(() => Effect.runPromise(clearEffect(true)))
  afterEach(() => Effect.runPromise(clearEffect(true)))

  it.effect("FR-022/FR-027 写入 openhive-browser 后 replaceGlobalMcp 原样保留，关闭时只移除该键", () =>
    Effect.gen(function* () {
      const dir = 临时全局目录(初稿)
      try {
        yield* withGlobalConfigDir(
          dir,
          Effect.gen(function* () {
            const config = yield* Config.Service
            const hub = new BrowserHub()
            const handle = yield* Effect.promise(() =>
              startBrowserRelayHttp({
                hub,
                workspaceRoot: WORKSPACE_ROOT,
                env: ENABLED,
                config,
                isPaired: async () => true,
              }),
            )
            handles.push(handle)
            hubs.push(hub)

            const afterStart = JSON.parse(读文件(dir))
            const entry = afterStart.mcp[BROWSER_MCP_SERVER]
            expect(entry).toEqual({ type: "remote", url: handle.url })
            expect(entry.url).toBe(`http://127.0.0.1:${handle.port}${MCP_PATH}`)

            // 同步器整段替换 mcp：受保护键 openhive-browser 原样保留（重启后配置仍在）。
            const replaced = yield* config.replaceGlobalMcp({
              asset_new: { type: "remote", url: "https://new.example/mcp" },
            })
            expect(replaced.changed).toBe(true)
            const afterReplace = JSON.parse(读文件(dir))
            expect(afterReplace.mcp).toEqual({
              asset_new: { type: "remote", url: "https://new.example/mcp" },
              "openhive-governance": 治理,
              [BROWSER_MCP_SERVER]: entry,
            })
            expect(afterReplace.mcp.asset_old).toBeUndefined()

            yield* Effect.promise(() => handle.stop())
            const afterStop = JSON.parse(读文件(dir))
            expect(afterStop.mcp[BROWSER_MCP_SERVER]).toBeUndefined()
            expect(afterStop.mcp["openhive-governance"]).toEqual(治理)
            expect(afterStop.mcp.asset_new).toEqual({ type: "remote", url: "https://new.example/mcp" })
          }),
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }),
  )
})
