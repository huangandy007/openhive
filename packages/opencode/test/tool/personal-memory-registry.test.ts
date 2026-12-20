import { afterEach, describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { User } from "@opencode-ai/core/user"
import { ToolRegistry } from "@/tool/registry"
import { Tool } from "@/tool/tool"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MessageID, SessionID } from "@/session/schema"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import type { SessionStateStore } from "../../src/personal-memory/session-state"
import { createPersonalMemoryTools } from "../../src/tool/personal-memory"
import { Truncate } from "@/tool/truncate"

const configLayer = TestConfig.layer({
  directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
})

const root = LayerNode.group([ToolRegistry.node, Agent.node])
const it = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer()],
  ]),
)

const PERSONAL_MEMORY_TOOL_IDS = [
  "memory_search",
  "memory_get",
  "memory_propose",
  "work_footprint_summary",
] as const
const SENTINEL = "星河专案敏感正文_T014"
const ALICE: User.Info = { id: "u_t014_registry", policeNo: "0451", name: "测试民警", isAdmin: false }

afterEach(async () => {
  await disposeAllInstances()
})

describe("T014 个人记忆工具注册", () => {
  it.instance("registry 列出并默认暴露四个本人自助工具（不新增 RBAC 资源）", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const visibleIds = tools.map((tool) => tool.id)

      for (const id of PERSONAL_MEMORY_TOOL_IDS) {
        expect(ids).toContain(id)
        expect(visibleIds).toContain(id)
      }
      expect(tools.filter((tool) => (PERSONAL_MEMORY_TOOL_IDS as readonly string[]).includes(tool.id))).toHaveLength(4)
    }),
  )

  it.instance("四个工具描述包含用途、按需调用、不保存案件事实、只返回聚合等固定要点", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const all = yield* registry.all()
      const byId = new Map(all.map((tool) => [tool.id, tool]))

      const search = byId.get("memory_search")
      const get = byId.get("memory_get")
      const propose = byId.get("memory_propose")
      const footprint = byId.get("work_footprint_summary")
      expect(search).toBeDefined()
      expect(get).toBeDefined()
      expect(propose).toBeDefined()
      expect(footprint).toBeDefined()

      for (const desc of [search!.description, get!.description]) {
        expect(desc.includes("按需")).toBe(true)
        expect(desc.includes("不要每轮调用")).toBe(true)
        expect(desc.includes("不要一次列举全部")).toBe(true)
      }
      expect(search!.description.includes("个人记忆")).toBe(true)
      expect(get!.description.includes("个人记忆")).toBe(true)

      expect(propose!.description.includes("按需")).toBe(true)
      expect(propose!.description.includes("不用于保存案件事实")).toBe(true)
      expect(propose!.description.includes("个人记忆提议")).toBe(true)

      expect(footprint!.description.includes("按需")).toBe(true)
      expect(footprint!.description.includes("只返回聚合")).toBe(true)
      expect(footprint!.description.includes("工作足迹")).toBe(true)
    }),
  )

  it.instance("registry 暴露的四个工具遇到畸形入参与无身份时返回结构化 JSON、不抛异常、不回显正文", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      if (!build) throw new Error("build agent not found")
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: build,
      })
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_t014_registry_malformed"),
        messageID: MessageID.make("msg_t014_registry_malformed"),
        agent: build.name,
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      for (const id of PERSONAL_MEMORY_TOOL_IDS) {
        const tool = tools.find((item) => item.id === id)
        expect(tool).toBeDefined()
        for (const args of [
          null,
          "not-an-object",
          { query: SENTINEL, title: SENTINEL, body: SENTINEL, userId: SENTINEL, path: SENTINEL },
        ]) {
          const result = yield* tool!.execute(args as never, ctx)
          expect(result.output.includes(SENTINEL)).toBe(false)
          const parsed = JSON.parse(result.output) as Record<string, unknown>
          expect(parsed.ok).toBe(false)
          expect(typeof parsed.code).toBe("string")
          expect(typeof parsed.message).toBe("string")
        }
      }
    }),
  )

  it.instance("工具日志只记固定字段与错误码，不记录正文/路径/摘要", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const metadataBySession = new Map<string, Record<string, unknown>>()
      const sessions = {
        get: (id: string) =>
          Effect.succeed({ id, metadata: metadataBySession.get(id) }),
        setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) =>
          Effect.sync(() => {
            if (input.sessionID !== undefined) metadataBySession.set(input.sessionID, input.metadata ?? {})
          }),
      } as unknown as SessionStateStore
      const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
      const tools = createPersonalMemoryTools({
        root: test.directory,
        env: {},
        sessions,
        log: (message, details) => {
          logs.push(details === undefined ? { message } : { message, details })
        },
        readWorkFootprintPreference: async () => {
          throw new Error(`偏好读取失败 ${SENTINEL}`)
        },
        footprint: async () => ({ ok: true, summary: `聚合摘要 ${SENTINEL}` }),
      })
      const directToolLayer = Layer.mergeAll(
        Layer.mock(Truncate.Service, {
          output: (text: string) => Effect.succeed({ content: text, truncated: false as const }),
        }),
        Layer.mock(Agent.Service, {
          get: () => Effect.succeed({ name: "build", permission: [] } as any),
        }),
      )
      const info = yield* tools.work_footprint_summary.pipe(Effect.provide(directToolLayer))
      const def = yield* Tool.init(info).pipe(Effect.provide(directToolLayer))
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_t014_registry_log"),
        messageID: MessageID.make("msg_t014_registry_log"),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      const result = yield* def.execute({} as never, ctx).pipe(
        Effect.provideService(User.Service, ALICE),
      )
      const parsed = JSON.parse(result.output) as Record<string, unknown>
      expect(parsed.ok).toBe(true)
      const logText = JSON.stringify(logs)
      expect(logs.length).toBeGreaterThan(0)
      expect(logText.includes(SENTINEL)).toBe(false)
      expect(logText.includes(test.directory)).toBe(false)
      const failedLogs = logs.filter((call) => call.message.includes("偏好读取失败"))
      expect(failedLogs.length).toBe(1)
      expect(failedLogs[0]?.details?.["error_code"]).toBeDefined()
      expect(failedLogs[0]?.details?.["user_id"]).toBe(ALICE.id)
    }),
  )
})
