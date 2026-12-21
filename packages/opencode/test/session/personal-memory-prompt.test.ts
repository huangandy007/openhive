import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { User } from "@opencode-ai/core/user"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Layer } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { Database } from "@opencode-ai/core/database/database"
import { Env } from "../../src/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "../../src/format"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { Instruction } from "../../src/session/instruction"
import { LLM } from "../../src/session/llm"
import { LSP } from "../../src/lsp/lsp"
import { MCP } from "../../src/mcp"
import { MessageV2 } from "../../src/session/message-v2"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Question } from "../../src/question"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Session } from "@/session/session"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { SystemPrompt } from "../../src/session/system"
import { Todo } from "../../src/session/todo"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import { clearPersonalMemorySessionMirror } from "../../src/personal-memory/session-state"
import {
  clearTriggerState,
  CHECKPOINT_HINT_LINE,
  REMEMBER_HINT_LINE,
} from "../../src/personal-memory/triggers"
import { clearSessionInjectedEntryIds } from "../../src/personal-memory/inject-cache"
import { clearScenarioTagCache } from "../../src/personal-memory/scenario"

const ALICE: User.Info = { id: "u_alice", policeNo: "0451", name: "爱丽丝", isAdmin: false }
const tempDirs: string[] = []
const capture: { systems: string[][] } = { systems: [] }

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
  clearPersonalMemorySessionMirror()
  clearTriggerState()
  clearSessionInjectedEntryIds()
  clearScenarioTagCache()
  capture.systems.length = 0
  delete process.env.OPENHIVE_WORKSPACE_ROOT
  delete process.env.OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t012-prompt-"))
  tempDirs.push(dir)
  return dir
}

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

function makeMcp() {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      instructions: () => Effect.succeed([]),
      tools: () => Effect.succeed({}),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const captureProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: (input) =>
      Effect.sync(() => {
        const message = input.assistantMessage
        return {
          message,
          updateToolCall: () => Effect.succeed(undefined),
          completeToolCall: () => Effect.void,
          process: (streamInput: LLM.StreamInput) =>
            Effect.sync(() => {
              capture.systems.push([...streamInput.system])
              message.finish = "stop"
              return "stop" as const
            }),
        }
      }),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

const promptLayer = LayerNode.compile(promptRoot, [
  [SessionSummary.node, summary],
  [LSP.node, lsp],
  [MCP.node, makeMcp()],
  [RuntimeFlags.node, runtimeFlags],
  [SessionProcessor.node, captureProcessor],
])

const it = testEffect(promptLayer)

function runTurn(
  sessionID: SessionPrompt.LoopInput["sessionID"],
  text: string,
  format?: SessionV1.OutputFormatJsonSchema,
) {
  return Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    yield* prompt.prompt({
      sessionID,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text }],
      ...(format !== undefined ? { format } : {}),
    })
    yield* prompt.loop({ sessionID })
  }).pipe(Effect.provideService(User.Service, ALICE))
}

function readState(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined
  const block = metadata["oh_personal_memory"]
  return typeof block === "object" && block !== null && !Array.isArray(block)
    ? (block as Record<string, unknown>)
    : undefined
}

describe("T012 prompt 触发接线", () => {
  it.instance(
    "记住短语命中追加固定提示行并写 rememberActive=true，下一条普通消息置假",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => tempDir())
        process.env.OPENHIVE_WORKSPACE_ROOT = root
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Pinned" })

        yield* runTurn(session.id, "记住：以后先给结论")

        expect(capture.systems.length).toBe(1)
        const first = capture.systems[0] ?? []
        const firstJoined = first.join("\n")
        expect(firstJoined.includes(REMEMBER_HINT_LINE)).toBe(true)
        const firstState = readState((yield* sessions.get(session.id)).metadata)
        expect(firstState !== undefined).toBe(true)
        expect(firstState?.["rememberActive"]).toBe(true)
        expect(firstState?.["turnCount"]).toBe(1)

        yield* runTurn(session.id, "帮我看看这个表")

        expect(capture.systems.length).toBe(2)
        const second = capture.systems[1] ?? []
        expect(second.join("\n").includes(REMEMBER_HINT_LINE)).toBe(false)
        const secondState = readState((yield* sessions.get(session.id)).metadata)
        expect(secondState?.["rememberActive"]).toBe(false)
        expect(secondState?.["turnCount"]).toBe(2)
      }),
    { config: cfg },
  )

  it.instance(
    "每 N 回合检查点追加一次提示行并推进 lastCheckpointTurn",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => tempDir())
        process.env.OPENHIVE_WORKSPACE_ROOT = root
        process.env.OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS = "2"
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Pinned" })

        yield* runTurn(session.id, "第一回合")
        expect((capture.systems[0] ?? []).join("\n").includes(CHECKPOINT_HINT_LINE)).toBe(false)
        const state1 = readState((yield* sessions.get(session.id)).metadata)
        expect(state1?.["turnCount"]).toBe(1)
        expect(state1?.["lastCheckpointTurn"]).toBe(0)

        yield* runTurn(session.id, "第二回合")
        expect((capture.systems[1] ?? []).join("\n").includes(CHECKPOINT_HINT_LINE)).toBe(true)
        const state2 = readState((yield* sessions.get(session.id)).metadata)
        expect(state2?.["turnCount"]).toBe(2)
        expect(state2?.["lastCheckpointTurn"]).toBe(2)

        yield* runTurn(session.id, "第三回合")
        expect((capture.systems[2] ?? []).join("\n").includes(CHECKPOINT_HINT_LINE)).toBe(false)
        const state3 = readState((yield* sessions.get(session.id)).metadata)
        expect(state3?.["turnCount"]).toBe(3)
        expect(state3?.["lastCheckpointTurn"]).toBe(2)
      }),
    { config: cfg },
  )

  it.instance(
    "system 数组位置固定：skills 之后、STRUCTURED_OUTPUT_SYSTEM_PROMPT 之前",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => tempDir())
        process.env.OPENHIVE_WORKSPACE_ROOT = root
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Pinned" })

        yield* runTurn(
          session.id,
          "记住：输出顺序测试",
          new SessionV1.OutputFormatJsonSchema({
            type: "json_schema",
            schema: { type: "object", properties: { ok: { type: "boolean" } } },
            retryCount: 0,
          }),
        )

        const system = capture.systems[0] ?? []
        const joined = system.join("\n")
        const skillsIndex = system.findIndex((item) => item.includes("Skills provide specialized instructions"))
        const hintIndex = system.findIndex((item) => item.includes(REMEMBER_HINT_LINE))
        const structuredIndex = system.findIndex((item) =>
          item.includes("IMPORTANT: The user has requested structured output."),
        )
        expect(skillsIndex >= 0).toBe(true)
        expect(hintIndex >= 0).toBe(true)
        expect(structuredIndex >= 0).toBe(true)
        expect(hintIndex).toBeGreaterThan(skillsIndex)
        expect(structuredIndex).toBeGreaterThan(hintIndex)
        expect(joined.includes(REMEMBER_HINT_LINE)).toBe(true)
      }),
    { config: cfg },
  )
})
