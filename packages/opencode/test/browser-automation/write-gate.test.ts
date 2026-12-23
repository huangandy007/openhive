/**
 * 028 T005 · 内核写门禁接线（FR-010 / FR-011 / FR-019 / FR-025）。
 *
 * 判据（全走生产 `SessionTools.resolve` + 生产 `Permission.Service`，不是复刻判定）：
 * ① 写工具调用前必进 `ctx.ask`，`metadata.openhive_browser` 是规范化 payload、`always: []`；
 * ② 合规 payload 确认（once）后下游 MCP stub 恰好被调 1 次；
 * ③ 畸形 payload 直接失败：不进询问、不派发；
 * ④ 用户拒绝（RejectedError）：下游 0 次，且写一行 `browser.write` / `denied` 审计；
 * ⑤ 读/填工具不弹确认（capability allow 直接执行）；
 * ⑥ 回复 `always` 不产生持久 allow（第二次写仍重新询问，钉住 `always: []`）；
 * ⑦ 出站 MCP `_meta` 带 `openhive/session`（中继会话绑定）。
 *
 * 真库（PGlite）只为 ④ 的审计行起一次；审计模块按 `OPENHIVE_WORKSPACE_ROOT/<userId>/...`
 * 推操作人，所以所有用例的 `InstanceRef.directory` 都落在该临时根下的 `ALICE.id` 目录内。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { Tool as MCPToolDef } from "@modelcontextprotocol/sdk/types.js"
import { sql } from "drizzle-orm"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { User } from "@opencode-ai/core/user"
import { BROWSER_TOOL_PREFIX, writeToolNames } from "@opencode-ai/auth/browser-automation"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { Agent } from "@/agent/agent"
import { InstanceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import type { InstanceContext } from "@/project/instance-context"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { SessionProcessor } from "@/session/processor"
import { SessionTools } from "@/session/tools"
import { snapshotBrowserMetrics } from "@/server/openhive/browser-metrics"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { testEffect } from "../lib/effect"

setDefaultTimeout(30_000)

const ALICE: User.Info = {
  id: "22222222-2222-4222-8222-222222222222",
  policeNo: "930101",
  name: "浏览器民警",
  isAdmin: false,
}

const ROOT = mkdtempSync(join(tmpdir(), "openhive-browser-write-gate-"))
mkdirSync(join(ROOT, ALICE.id), { recursive: true })
const restoreRoot = restorePoint({ OPENHIVE_WORKSPACE_ROOT: ROOT })

const WRITE_KEY = writeToolNames()[0]
const READ_KEY = `${BROWSER_TOOL_PREFIX}read_page`
const FILL_KEY = `${BROWSER_TOOL_PREFIX}fill_field`

/** capability 投影后的会话规则集：server allow + 写工具逐条 ask（与生产 `access.ts` 同形）。 */
const capabilityRules: PermissionV1.Ruleset = [
  { permission: `${BROWSER_TOOL_PREFIX}*`, pattern: "*", action: "allow" },
  ...writeToolNames().map((name) => ({ permission: name, pattern: "*", action: "ask" as const })),
]

const basePayload = {
  system: "pilot-system",
  object: "表单：新增线索登记",
  operation: "create",
  target: "form.lines",
  changes: [{ field: "姓名", before: null, after: "张三" }],
  basis: "用户提供的线索信息",
  snapshotId: "snap_abc123",
}

const agent: Agent.Info = {
  name: "build",
  mode: "primary",
  options: {},
  permission: [],
}

const model = {
  providerID: ProviderV2.ID.make("test"),
  api: { id: "test-model" },
} as Provider.Model

interface RecordedCall {
  readonly name: string
  readonly args: unknown
  readonly meta: unknown
  readonly hasMeta: boolean
}

let calls: RecordedCall[] = []
let entries: Record<string, MCP.McpTool> = {}

function recordingClient(): Client {
  return {
    callTool: async (params: { name: string; arguments?: unknown; _meta?: unknown }) => {
      calls.push({ name: params.name, args: params.arguments, meta: params._meta, hasMeta: "_meta" in params })
      return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }] }
    },
  } as unknown as Client
}

function useTools(defs: readonly { readonly key: string; readonly name: string }[]) {
  entries = Object.fromEntries(
    defs.map(({ key, name }) => {
      const def: MCPToolDef = { name, description: name, inputSchema: { type: "object", properties: {} } }
      return [key, { def, client: recordingClient() }]
    }),
  )
}

const fakeMcp = MCP.Service.of({
  tools: () => Effect.succeed(entries),
  clients: () => Effect.succeed({}),
} as Partial<MCP.Interface> as MCP.Interface)

const fakePlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () => Effect.succeed([]),
  trigger: (_name, _input, output) => Effect.succeed(output),
} satisfies Plugin.Interface)

const fakeTruncate = Truncate.Service.of({
  cleanup: () => Effect.void,
  write: () => Effect.succeed("output.txt"),
  output: (text: string) => Effect.succeed({ content: text, truncated: false }),
  limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
} satisfies Truncate.Interface)

const fakeRegistry = Layer.succeed(
  ToolRegistry.Service,
  ToolRegistry.Service.of({
    ids: () => Effect.succeed([]),
    all: () => Effect.succeed([]),
    named: () => Effect.die("unused"),
    tools: () => Effect.succeed([]),
  }),
)

const permissionLayer = AppNodeBuilder.build(LayerNode.group([Permission.node, EventV2Bridge.node]))
const layer = Layer.mergeAll(
  permissionLayer,
  Layer.succeed(Plugin.Service, fakePlugin),
  Layer.succeed(MCP.Service, fakeMcp),
  Layer.succeed(Truncate.Service, fakeTruncate),
  RuntimeFlags.layer(),
  fakeRegistry,
)

const it = testEffect(layer)

const messageID = MessageID.ascending()
const processed = {
  message: {
    id: messageID,
    sessionID: SessionID.make("ses_t005_placeholder"),
    role: "assistant",
    parentID: MessageID.ascending(),
    agent: "build",
    mode: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ModelV2.ID.make("test-model"),
    providerID: ProviderV2.ID.make("test"),
    time: { created: 1 },
  } satisfies SessionV1.Assistant,
  updateToolCall: () => Effect.die("unused"),
  completeToolCall: () => Effect.void,
} satisfies Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">

function resolveTools(sessionID: SessionID) {
  return SessionTools.resolve({
    agent,
    model,
    session: { id: sessionID, permission: capabilityRules } as unknown as Session.Info,
    processor: processed,
    bypassAgentCheck: false,
    messages: [],
    promptOps: {} as never,
  })
}

function runTool(sessionID: SessionID, key: string, args: Record<string, unknown>) {
  return Effect.gen(function* () {
    const tools = yield* resolveTools(sessionID)
    const execute = tools[key]?.execute
    if (!execute) throw new Error(`工具没注册：${key}`)
    return yield* Effect.exit(
      Effect.promise(() =>
        execute(args, {
          toolCallId: "call_t005",
          abortSignal: new AbortController().signal,
          messages: [],
        }),
      ),
    )
  })
}

function startTool(sessionID: SessionID, key: string, args: Record<string, unknown>) {
  return Effect.gen(function* () {
    const tools = yield* resolveTools(sessionID)
    const execute = tools[key]?.execute
    if (!execute) throw new Error(`工具没注册：${key}`)
    return yield* Effect.forkChild(
      Effect.promise(() =>
        execute(args, {
          toolCallId: "call_t005",
          abortSignal: new AbortController().signal,
          messages: [],
        }),
      ),
    )
  })
}

function waitPending(permission: Permission.Interface) {
  return Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      const pending = yield* permission.list()
      if (pending.length > 0) return pending
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.die(new Error("2s 内没有挂起任何待确认请求"))
  })
}

let instanceSeq = 0
function instanceDir() {
  instanceSeq += 1
  const dir = join(ROOT, ALICE.id, `proj_${instanceSeq}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function contextFor(directory: string): InstanceContext {
  return {
    directory,
    worktree: directory,
    project: {
      id: ProjectV2.ID.global,
      worktree: directory,
      time: { created: 0, updated: 0 },
      sandboxes: [],
    },
  }
}

function withIdentity<A, E, R>(effect: Effect.Effect<A, E, R>, directory: string) {
  return effect.pipe(
    Effect.provideService(InstanceRef, contextFor(directory)),
    Effect.provideService(User.Service, ALICE),
  )
}

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${ALICE.id}, ${ALICE.policeNo}, ${ALICE.name}, 'x', 'x', '测试单位', '测试部门', '测试科室', 1, 0, 'h', 0)
  `)
})

afterAll(async () => {
  await pg?.stop()
  restoreRoot()
  rmSync(ROOT, { recursive: true, force: true })
})

beforeEach(() => {
  calls = []
  entries = {}
})

describe("028 T005 内核写门禁", () => {
  it.live(
    "FR-010/FR-011 合规写 payload ⇒ 确认卡 metadata 完整、always:[]；确认 once 后下游执行一次",
    () => {
      const sessionID = SessionID.make("ses_t005_once")
      const directory = instanceDir()
      useTools([{ key: WRITE_KEY, name: "submit_form" }])
      return withIdentity(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          const fiber = yield* startTool(sessionID, WRITE_KEY, basePayload)

          const pending = yield* waitPending(permission)
          expect(calls).toHaveLength(0)

          yield* permission.reply({ requestID: pending[0].id, reply: "once" })
          const exit = yield* Fiber.await(fiber)

          expect(Exit.isSuccess(exit)).toBe(true)
          expect(calls).toHaveLength(1)
          expect(calls[0].name).toBe("submit_form")
          expect(calls[0].args).toEqual(basePayload)
          expect({
            permission: pending[0].permission,
            patterns: [...pending[0].patterns],
            always: [...pending[0].always],
            metadata: pending[0].metadata,
          }).toEqual({
            permission: WRITE_KEY,
            patterns: ["*"],
            always: [],
            metadata: { openhive_browser: basePayload },
          })
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-010 畸形 write payload ⇒ 直接失败，不进询问、不派发",
    () => {
      const sessionID = SessionID.make("ses_t005_malformed")
      const directory = instanceDir()
      useTools([{ key: WRITE_KEY, name: "submit_form" }])
      const invalid = [
        { ...basePayload, operation: "bulk" },
        { ...basePayload, basis: "" },
        { ...basePayload, changes: "not-an-array" },
        { ...basePayload, system: 123 },
        { ...basePayload, unexpected: true },
      ]
      return withIdentity(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          for (const args of invalid) {
            const exit = yield* runTool(sessionID, WRITE_KEY, args).pipe(
              Effect.timeoutOrElse({
                duration: "1 second",
                orElse: () => Effect.die(new Error("畸形 payload 被送进了权限询问并挂起")),
              }),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            expect(yield* permission.list()).toEqual([])
            expect(calls).toHaveLength(0)
          }
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-011/FR-025 用户拒绝 ⇒ RejectedError、下游 0 次、写 browser.write denied 审计",
    () => {
      const sessionID = SessionID.make("ses_t005_reject")
      const directory = instanceDir()
      useTools([{ key: WRITE_KEY, name: "submit_form" }])
      return withIdentity(
        Effect.gen(function* () {
          if (!pg) throw new Error("真库没起来")
          const database = pg
          const permission = yield* Permission.Service
          const auditRows = () =>
            Effect.promise(async () =>
              rowsOf(
                await database.db.execute(
                  sql`select actor_id, actor_name, actor_police_no, board, action, target_type, target_id, result, detail
                        from auth.audit_event order by id asc`,
                ),
              ),
            )
          const before = (yield* auditRows()).length

          const fiber = yield* startTool(sessionID, WRITE_KEY, basePayload)
          const pending = yield* waitPending(permission)
          yield* permission.reply({ requestID: pending[0].id, reply: "reject" })
          const exit = yield* Fiber.await(fiber)

          expect(calls).toHaveLength(0)
          expect(Exit.isFailure(exit)).toBe(true)
          expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(
            PermissionV1.RejectedError,
          )

          const rows = yield* auditRows()
          expect(rows).toHaveLength(before + 1)
          const row = rows[rows.length - 1]
          expect(row).toMatchObject({
            actor_id: ALICE.id,
            actor_name: ALICE.name,
            actor_police_no: ALICE.policeNo,
            board: "browser-automation",
            action: "browser.write",
            target_type: "browser_system",
            target_id: basePayload.system,
            result: "denied",
          })
          expect(JSON.parse(String(row.detail))).toEqual({
            object: basePayload.object,
            operation: basePayload.operation,
            changes: basePayload.changes,
            snapshotId: basePayload.snapshotId,
            basis: basePayload.basis,
          })
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-009/FR-011 读/填工具不弹确认，直接执行",
    () => {
      const sessionID = SessionID.make("ses_t005_read_fill")
      const directory = instanceDir()
      useTools([
        { key: READ_KEY, name: "read_page" },
        { key: FILL_KEY, name: "fill_field" },
      ])
      return withIdentity(
        Effect.gen(function* () {
          const permission = yield* Permission.Service

          const readExit = yield* runTool(sessionID, READ_KEY, { system: basePayload.system })
          const fillExit = yield* runTool(sessionID, FILL_KEY, {
            system: basePayload.system,
            ref: "field_1",
            value: "张三",
          })

          expect(Exit.isSuccess(readExit)).toBe(true)
          expect(Exit.isSuccess(fillExit)).toBe(true)
          expect(yield* permission.list()).toEqual([])
          expect(calls.map((call) => call.name)).toEqual(["read_page", "fill_field"])
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-010/FR-011 回复 always 不产生持久 allow：第二次写仍重新询问",
    () => {
      const sessionID = SessionID.make("ses_t005_always")
      const directory = instanceDir()
      useTools([{ key: WRITE_KEY, name: "submit_form" }])
      return withIdentity(
        Effect.gen(function* () {
          const permission = yield* Permission.Service

          const firstFiber = yield* startTool(sessionID, WRITE_KEY, basePayload)
          const firstPending = yield* waitPending(permission)
          expect(firstPending[0].always).toEqual([])
          yield* permission.reply({ requestID: firstPending[0].id, reply: "always" })
          const firstExit = yield* Fiber.await(firstFiber)
          expect(Exit.isSuccess(firstExit)).toBe(true)

          const secondFiber = yield* startTool(sessionID, WRITE_KEY, basePayload)
          const secondPending = yield* waitPending(permission)
          expect(secondPending[0].permission).toBe(WRITE_KEY)
          yield* permission.reply({ requestID: secondPending[0].id, reply: "reject" })
          yield* Fiber.await(secondFiber)
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-028 写工具确认询问/拒绝计数：两次询问一次拒绝，拒绝率可由指标快照导出",
    () => {
      const sessionID = SessionID.make("ses_t005_metrics")
      const directory = instanceDir()
      useTools([{ key: WRITE_KEY, name: "submit_form" }])
      return withIdentity(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          const before = snapshotBrowserMetrics()

          const first = yield* startTool(sessionID, WRITE_KEY, basePayload)
          const firstPending = yield* waitPending(permission)
          yield* permission.reply({ requestID: firstPending[0].id, reply: "once" })
          yield* Fiber.await(first)

          const second = yield* startTool(sessionID, WRITE_KEY, basePayload)
          const secondPending = yield* waitPending(permission)
          yield* permission.reply({ requestID: secondPending[0].id, reply: "reject" })
          yield* Fiber.await(second)

          const after = snapshotBrowserMetrics()
          expect(after.confirmationAsks - before.confirmationAsks).toBe(2)
          expect(after.confirmationRejects - before.confirmationRejects).toBe(1)
          expect(after.confirmationAsks).toBeGreaterThan(0)
          expect(after.confirmationRejectRate).toBe(after.confirmationRejects / after.confirmationAsks)
        }),
        directory,
      )
    },
  )

  it.live(
    "FR-019 出站 MCP _meta 追加 openhive/session（与用户、目录同一份）",
    () => {
      const sessionID = SessionID.make("ses_t005_session_meta")
      const directory = instanceDir()
      useTools([{ key: READ_KEY, name: "read_page" }])
      return withIdentity(
        Effect.gen(function* () {
          const exit = yield* runTool(sessionID, READ_KEY, {})
          expect(Exit.isSuccess(exit)).toBe(true)
          expect(calls).toHaveLength(1)
          expect(calls[0].hasMeta).toBe(true)
          expect(calls[0].meta).toEqual({
            "openhive/user": ALICE.id,
            "openhive/directory": directory,
            "openhive/session": sessionID,
          })
        }),
        directory,
      )
    },
  )
})

describe("028 fix wave1 · 配置 permission allow 不能绕过写确认", () => {
  test("FR-011 config permission=allow 排在 capability 之前 ⇒ 写工具仍 ask、读工具 allow", () => {
    const configAllow = Permission.fromConfig({ "*": "allow" } as Parameters<typeof Permission.fromConfig>[0])
    const merged = Permission.merge(configAllow, capabilityRules)
    expect(Permission.evaluate(WRITE_KEY, "*", merged).action).toBe("ask")
    expect(Permission.evaluate(READ_KEY, "*", merged).action).toBe("allow")
    // 对照：没有 capability 时配置 allow 才生效（证明上面的 ask 确实来自 capability 写工具规则）。
    expect(Permission.evaluate(WRITE_KEY, "*", configAllow).action).toBe("allow")
  })
})
