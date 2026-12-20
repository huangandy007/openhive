import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Effect, Layer } from "effect"
import path from "path"
import type { Agent } from "../../src/agent/agent"
import { Provider } from "@/provider/provider"

import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { clearSessionInjectedEntryIds, recordSessionInjectedEntryIds } from "../../src/personal-memory/inject-cache"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemoryApplyHints,
  readPersonalMemorySessionMetadata,
} from "../../src/personal-memory/session-state"
import { writeEntry, type LogFn } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t012_proc"
const ENTRY_A = "pm_aaaaaaaaaaaa"
const ENTRY_B = "pm_bbbbbbbbbbbb"
const ENTRY_C = "pm_cccccccccccc"
const NOW = new Date("2026-12-21T09:00:00.000Z")
const T0 = "2026-12-20T10:00:00Z"

function assistantMetadata(info: SessionV1.Info): Record<string, unknown> | undefined {
  if (info.role !== "assistant") throw new Error("expected assistant message info")
  return info.metadata
}

function captureLog(): { calls: Array<{ message: string; details?: Record<string, unknown> }>; log: LogFn } {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

afterEach(() => {
  clearPersonalMemorySessionMirror()
  clearSessionInjectedEntryIds()
})

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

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

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function agent(): Agent.Info {
  return {
    name: "build",
    mode: "primary",
    options: {},
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  }
}

const user = Effect.fn("TestSession.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const assistant = Effect.fn("TestSession.assistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  root: string,
) {
  const session = yield* Session.Service
  const msg: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: root, root },
    cost: 0,
    tokens: {
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID,
    time: { created: Date.now() },
    finish: "end_turn",
  }
  yield* session.updateMessage(msg)
  return msg
})

const root = LayerNode.group([
  SessionProcessor.node,
  Session.node,
  SessionProjector.node,
  Provider.node,
  Database.node,
  EventV2Bridge.node,
  SessionStatus.node,
  CrossSpawnSpawner.node,
])
const replacements = [
  [SessionSummary.node, summary],
  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
] as const
const env = LayerNode.compile(
  LayerNode.group([root, LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })]),
  replacements,
)

const it = testEffect(env)

const boot = Effect.fn("test.boot")(function* () {
  const processors = yield* SessionProcessor.Service
  const session = yield* Session.Service
  const provider = yield* Provider.Service
  return { processors, session, provider }
})

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: ENTRY_A,
    kind: "iron_rule",
    scope: "global",
    status: "active",
    title: "先查后改",
    body: "改文件前先查清依赖。",
    source: { type: "conversation", ref: "ses_secret_ref_001" },
    confidence: "CONFIRMED",
    confirmed_by: USER_ID,
    confirmed_at: T0,
    created_at: T0,
    updated_at: T0,
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

async function writeFixtures(rootDir: string, entries: readonly Entry[]): Promise<void> {
  for (const item of entries) {
    const written = await writeEntry(rootDir, USER_ID, item, { expectedUpdatedAt: null })
    expect(written.ok).toBe(true)
  }
}

function streamInput(chat: SessionID, parent: SessionV1.User, mdl: Provider.Model, content: string): LLM.StreamInput {
  return {
    user: {
      id: parent.id,
      sessionID: chat,
      role: "user",
      time: parent.time,
      agent: parent.agent,
      model: { providerID: ref.providerID, modelID: ref.modelID },
    } satisfies SessionV1.User,
    sessionID: chat,
    model: mdl,
    agent: agent(),
    system: [],
    messages: [{ role: "user", content }],
    tools: {},
  } satisfies LLM.StreamInput
}

describe("T012 processor 生效提示处理", () => {
  it.live("text-end 剥离标记、写 assistant 消息级 applyHints 与会话状态，且不回流下一轮模型请求", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() => writeFixtures(dir, [entry({ id: ENTRY_A })]))
          yield* llm.text(`结论如下。<!--oh-pm:used=${ENTRY_A}-->`)

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_A])
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const handle = yield* processors.create({
            assistantMessage: msg,
            sessionID: chat.id,
            model: mdl,
            personalMemory: {
              userId: USER_ID,
              root: dir,
              env: {},
              now: () => NOW,
            },
          })

          yield* handle.process(streamInput(chat.id, parent, mdl, "hi"))

          const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
          const textPart = stored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(textPart !== undefined).toBe(true)
          expect(textPart?.text).toBe("结论如下。")
          expect(textPart?.text.includes("oh-pm")).toBe(false)
          expect(JSON.stringify(textPart?.metadata ?? null).includes("oh_personal_memory")).toBe(false)

          const hints = readPersonalMemoryApplyHints(assistantMetadata(stored.info))
          expect(hints.length).toBe(1)
          expect(hints[0]?.entryId).toBe(ENTRY_A)
          expect(hints[0]?.kind).toBe("iron_rule")
          expect(hints[0]?.title).toBe("先查后改")
          expect(hints[0]?.shown).toBe(true)
          expect(hints[0]?.at).toBe(NOW.getTime())

          const sessionInfo = yield* session.get(chat.id)
          const state = readPersonalMemorySessionMetadata(sessionInfo.metadata).state
          expect(state.applyHintsShown).toBe(1)
          expect(state.applyHintByEntry[ENTRY_A]).toBe("2026-12-21")

          const modelMessages = yield* MessageV2.toModelMessagesEffect([stored], mdl)
          const serialized = JSON.stringify(modelMessages)
          expect(serialized.includes("oh_personal_memory")).toBe(false)
          expect(serialized.includes("<!--oh-pm:")).toBe(false)
          expect(serialized.includes("结论如下。")).toBe(true)
        }),
      { config: (url) => providerCfg(url) },
    ),
  )

  it.live("偏好 off 时仍剥离标记但不写 applyHints、不递增会话计数", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() => writeFixtures(dir, [entry({ id: ENTRY_A })]))
          yield* llm.text(`结论。<!--oh-pm:used=${ENTRY_A}-->`)

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_A])
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const handle = yield* processors.create({
            assistantMessage: msg,
            sessionID: chat.id,
            model: mdl,
            personalMemory: {
              userId: USER_ID,
              root: dir,
              env: {},
              now: () => NOW,
              readApplyHint: async () => "off",
            },
          })

          yield* handle.process(streamInput(chat.id, parent, mdl, "hi"))

          const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
          const textPart = stored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(textPart?.text).toBe("结论。")
          expect(readPersonalMemoryApplyHints(assistantMetadata(stored.info)).length).toBe(0)

          const sessionInfo = yield* session.get(chat.id)
          const state = readPersonalMemorySessionMetadata(sessionInfo.metadata).state
          expect(state.applyHintsShown).toBe(0)
          expect(state.applyHintByEntry[ENTRY_A] === undefined).toBe(true)
        }),
      { config: (url) => providerCfg(url) },
    ),
  )

  it.live("每会话 applyHints 上限为 1（env 覆盖默认 2）：后续条目被过滤", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() =>
            writeFixtures(dir, [
              entry({ id: ENTRY_A, title: "铁律甲" }),
              entry({ id: ENTRY_B, title: "铁律乙" }),
              entry({ id: ENTRY_C, title: "铁律丙" }),
            ]),
          )
          yield* llm.text(`三条结论。<!--oh-pm:used=${ENTRY_A},${ENTRY_B},${ENTRY_C}-->`)

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_A, ENTRY_B, ENTRY_C])
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const handle = yield* processors.create({
            assistantMessage: msg,
            sessionID: chat.id,
            model: mdl,
            personalMemory: {
              userId: USER_ID,
              root: dir,
              env: { OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION: "1" },
              now: () => NOW,
              applyHint: "on",
            },
          })

          yield* handle.process(streamInput(chat.id, parent, mdl, "hi"))

          const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
          const textPart = stored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(textPart?.text).toBe("三条结论。")
          const hints = readPersonalMemoryApplyHints(assistantMetadata(stored.info))
          expect(hints.map((item) => item.entryId)).toStrictEqual([ENTRY_A])

          const sessionInfo = yield* session.get(chat.id)
          const state = readPersonalMemorySessionMetadata(sessionInfo.metadata).state
          expect(state.applyHintsShown).toBe(1)
          expect(state.applyHintByEntry[ENTRY_A]).toBe("2026-12-21")
          expect(state.applyHintByEntry[ENTRY_B] === undefined).toBe(true)
          expect(state.applyHintByEntry[ENTRY_C] === undefined).toBe(true)
        }),
      { config: (url) => providerCfg(url) },
    ),
  )

  it.live("同条目当天只提示一次：第二次被过滤但仍剥离标记", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() => writeFixtures(dir, [entry({ id: ENTRY_A })]))
          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_A])
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const personalMemory = {
            userId: USER_ID,
            root: dir,
            env: { OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION: "5" },
            now: () => NOW,
            applyHint: "on",
          }

          yield* llm.text(`第一次。<!--oh-pm:used=${ENTRY_A}-->`)
          const firstMsg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const first = yield* processors.create({
            assistantMessage: firstMsg,
            sessionID: chat.id,
            model: mdl,
            personalMemory,
          })
          yield* first.process(streamInput(chat.id, parent, mdl, "hi"))
          const firstStored = yield* MessageV2.get({ sessionID: chat.id, messageID: firstMsg.id })
          expect(readPersonalMemoryApplyHints(assistantMetadata(firstStored.info)).length).toBe(1)

          yield* llm.text(`第二次。<!--oh-pm:used=${ENTRY_A}-->`)
          const secondMsg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const second = yield* processors.create({
            assistantMessage: secondMsg,
            sessionID: chat.id,
            model: mdl,
            personalMemory,
          })
          yield* second.process(streamInput(chat.id, parent, mdl, "hi"))
          const secondStored = yield* MessageV2.get({ sessionID: chat.id, messageID: secondMsg.id })
          const secondText = secondStored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(secondText?.text).toBe("第二次。")
          expect(readPersonalMemoryApplyHints(assistantMetadata(secondStored.info)).length).toBe(0)

          const sessionInfo = yield* session.get(chat.id)
          const state = readPersonalMemorySessionMetadata(sessionInfo.metadata).state
          expect(state.applyHintsShown).toBe(1)
          expect(state.applyHintByEntry[ENTRY_A]).toBe("2026-12-21")
        }),
      { config: (url) => providerCfg(url) },
    ),
  )

  it.live("未注入的条目 id 被过滤但仍剥离标记", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() => writeFixtures(dir, [entry({ id: ENTRY_A })]))
          yield* llm.text(`未注入。<!--oh-pm:used=${ENTRY_A}-->`)

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_B])
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const handle = yield* processors.create({
            assistantMessage: msg,
            sessionID: chat.id,
            model: mdl,
            personalMemory: {
              userId: USER_ID,
              root: dir,
              env: {},
              now: () => NOW,
              applyHint: "on",
            },
          })

          yield* handle.process(streamInput(chat.id, parent, mdl, "hi"))

          const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
          const textPart = stored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(textPart?.text).toBe("未注入。")
          expect(readPersonalMemoryApplyHints(assistantMetadata(stored.info)).length).toBe(0)
        }),
      { config: (url) => providerCfg(url) },
    ),
  )

  it.live("偏好库构造抛错（非法 PG_POOL_MAX）：text-end 仍剥离标记并落盘、不失败、记固定字段日志", () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
          yield* Effect.promise(() => writeFixtures(dir, [entry({ id: ENTRY_A })]))
          yield* llm.text(`结论。<!--oh-pm:used=${ENTRY_A}-->`)

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "hi")
          recordSessionInjectedEntryIds(chat.id, [ENTRY_A])
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const capture = captureLog()
          const handle = yield* processors.create({
            assistantMessage: msg,
            sessionID: chat.id,
            model: mdl,
            personalMemory: {
              userId: USER_ID,
              root: dir,
              env: {
                PG_HOST: "127.0.0.1",
                PG_PORT: "5432",
                PG_USER: "u_t012_proc",
                PG_PASSWORD: "secret-pg-password",
                PG_DATABASE: "db_t012",
                PG_POOL_MAX: "abc",
              },
              now: () => NOW,
              log: capture.log,
            },
          })

          yield* handle.process(streamInput(chat.id, parent, mdl, "hi"))

          const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
          const textPart = stored.parts.find((part): part is SessionV1.TextPart => part.type === "text")
          expect(textPart !== undefined).toBe(true)
          expect(textPart?.text).toBe("结论。")
          expect(textPart?.text.includes("oh-pm")).toBe(false)

          const failure = capture.calls.find((call) => call.details?.["error_code"] === "read_failed")
          expect(failure !== undefined).toBe(true)
          expect(failure?.details?.["session_id"]).toBe(chat.id)
          expect(failure?.details?.["user_id"]).toBe(USER_ID)
          const serialized = JSON.stringify(capture.calls)
          expect(serialized.includes("secret-pg-password")).toBe(false)
          expect(serialized.includes("先查后改")).toBe(false)
          expect(serialized.includes("改文件前先查清依赖")).toBe(false)
          expect(serialized.includes("ses_secret_ref_001")).toBe(false)
        }),
      { config: (url) => providerCfg(url) },
    ),
  )
})
