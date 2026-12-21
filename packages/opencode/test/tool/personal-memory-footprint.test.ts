import { afterEach, describe, expect } from "bun:test"
import { User } from "@opencode-ai/core/user"
import { Effect, Layer } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { BUDGET_EXHAUSTED_OUTPUT } from "../../src/personal-memory/budget"
import { ENV } from "../../src/personal-memory/constants"
import { charLength } from "../../src/personal-memory/frontmatter"
import {
  WORK_FOOTPRINT_DISABLED_CODE,
  WORK_FOOTPRINT_DISABLED_MESSAGE,
  WORK_FOOTPRINT_MAX_CHARS,
  type WorkFootprintSummaryInput,
  type WorkFootprintSummaryResult,
} from "../../src/personal-memory/footprint"
import { clearScenarioTagCache } from "../../src/personal-memory/scenario"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { createPersonalMemoryTools, type PersonalMemoryToolOptions } from "../../src/tool/personal-memory"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"
import { testEffect } from "../lib/effect"

const USER_ID = "u_t014_footprint"
const ALICE: User.Info = { id: USER_ID, policeNo: "0451", name: "测试民警", isAdmin: false }
const tempDirs: string[] = []

const toolLayer = Layer.mergeAll(
  Layer.mock(Truncate.Service, {
    output: (text: string) => Effect.succeed({ content: text, truncated: false as const }),
  }),
  Layer.mock(Agent.Service, {
    get: () => Effect.succeed({ name: "build", permission: [] } as any),
  }),
)
const it = testEffect(toolLayer)

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  clearScenarioTagCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function captureLog() {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  return {
    calls,
    log: (message: string, details?: Record<string, unknown>) => {
      calls.push(details === undefined ? { message } : { message, details })
    },
  }
}

function makeSessionStore(initialMetadata?: Record<string, unknown>) {
  const metadataBySession = new Map<string, Record<string, unknown> | undefined>()
  const operations: string[] = []
  const store = {
    get: (id: string) => {
      operations.push(`get:${id}`)
      return Effect.succeed({
        id,
        metadata: metadataBySession.has(id) ? metadataBySession.get(id) : initialMetadata,
      })
    },
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) => {
      operations.push(`setMetadata:${input.sessionID ?? "?"}`)
      return Effect.sync(() => {
        if (input.sessionID !== undefined) metadataBySession.set(input.sessionID, input.metadata)
      })
    },
  } as unknown as SessionStateStore
  return {
    store,
    operations,
    metadataOf: (sessionID: string) => metadataBySession.get(sessionID),
    stateOf: (sessionID: string) =>
      readPersonalMemorySessionMetadata(metadataBySession.get(sessionID)).state,
    writes: () => operations.filter((op) => op.startsWith("setMetadata:")).length,
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t014-footprint-"))
  tempDirs.push(dir)
  return dir
}

interface InvokeInput {
  readonly root: string
  readonly args?: unknown
  readonly env?: Record<string, string | undefined>
  readonly sessions?: SessionStateStore
  readonly log?: PersonalMemoryToolOptions["log"]
  readonly config?: PersonalMemoryToolOptions["config"]
  readonly footprint?: (input: WorkFootprintSummaryInput) => Promise<WorkFootprintSummaryResult>
  readonly readWorkFootprintPreference?: (
    input: {
      readonly root: string
      readonly userId: string
      readonly env: Record<string, string | undefined>
    },
  ) => Promise<"on" | "off" | boolean>
  readonly now?: () => Date
  readonly sessionID?: string
  readonly user?: User.Info | null
}

function invoke(input: InvokeInput) {
  return Effect.gen(function* () {
    const options: PersonalMemoryToolOptions = {
      root: input.root,
      env: input.env ?? {},
      ...(input.sessions !== undefined ? { sessions: input.sessions } : {}),
      ...(input.log !== undefined ? { log: input.log } : {}),
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.footprint !== undefined ? { footprint: input.footprint } : {}),
      ...(input.readWorkFootprintPreference !== undefined
        ? { readWorkFootprintPreference: input.readWorkFootprintPreference }
        : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    }
    const tools = createPersonalMemoryTools(options)
    const info = yield* tools.work_footprint_summary
    const def = yield* Tool.init(info)
    const ctx: Tool.Context = {
      sessionID: (input.sessionID ?? "ses_t014_footprint") as any,
      messageID: "msg_t014_footprint" as any,
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    }
    return yield* def.execute((input.args ?? {}) as never, ctx)
  }).pipe(
    Effect.provideService(InstanceRef, {
      directory: join(input.root, USER_ID, "proj_a"),
    } as any),
    (effect) =>
      input.user === null ? effect : Effect.provideService(effect, User.Service, input.user ?? ALICE),
  )
}

function parseOutput(output: string): Record<string, any> {
  return JSON.parse(output) as Record<string, any>
}

describe("T014 work_footprint_summary 工具", () => {
  it.effect("偏好为 off（或 false）返回 disabled，不读预算元数据、不扣预算、不调用 footprint", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const disabled = JSON.stringify({
        ok: false,
        code: WORK_FOOTPRINT_DISABLED_CODE,
        message: WORK_FOOTPRINT_DISABLED_MESSAGE,
      })

      for (const preference of ["off", false] as const) {
        const fake = makeSessionStore()
        const log = captureLog()
        let preferenceCalls = 0
        let footprintCalls = 0
        const result = yield* invoke({
          root,
          sessionID: `ses_footprint_off_${String(preference)}`,
          sessions: fake.store,
          log: log.log,
          readWorkFootprintPreference: async () => {
            preferenceCalls += 1
            return preference
          },
          footprint: async () => {
            footprintCalls += 1
            return { ok: true, summary: "不应被调用" }
          },
        })

        expect(result.output).toBe(disabled)
        expect(parseOutput(result.output)).toEqual({
          ok: false,
          code: "disabled",
          message: "工作足迹已关闭",
        })
        expect(preferenceCalls).toBe(1)
        expect(footprintCalls).toBe(0)
        expect(fake.operations.length).toBe(0)
        expect(fake.writes()).toBe(0)
        expect(log.calls.length).toBe(0)
      }
    }),
  )

  it.effect("偏好 on 返回 {ok,summary} 聚合，≤300 字、无明细，实际字符数计入会话预算", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const summary = "近12个月：4个项目、37次会话、12份产出文档（多为说明类与表格类）。"
      const fake = makeSessionStore({ unrelated_key: "keep-me" })
      const log = captureLog()
      const calls: WorkFootprintSummaryInput[] = []
      const sessionID = "ses_footprint_on"

      const first = yield* invoke({
        root,
        sessionID,
        sessions: fake.store,
        log: log.log,
        readWorkFootprintPreference: async () => "on",
        footprint: async (input) => {
          calls.push(input)
          return { ok: true, summary }
        },
      })

      expect(parseOutput(first.output)).toEqual({ ok: true, summary })
      expect(Object.keys(parseOutput(first.output)).sort()).toEqual(["ok", "summary"])
      expect(charLength(first.output)).toBeLessThanOrEqual(WORK_FOOTPRINT_MAX_CHARS)
      expect(first.output.includes(root)).toBe(false)
      expect(first.output.includes("proj_a")).toBe(false)
      expect(first.output.includes("案件")).toBe(false)
      expect(first.output.includes("金额")).toBe(false)
      expect(first.output.includes("路径")).toBe(false)
      expect(calls.length).toBe(1)
      expect(calls[0]?.root).toBe(root)
      expect(calls[0]?.userId).toBe(USER_ID)
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(first.output))
      expect(fake.metadataOf(sessionID)?.["unrelated_key"]).toBe("keep-me")

      const logText = JSON.stringify(log.calls)
      expect(logText.includes(summary)).toBe(false)
      expect(logText.includes(root)).toBe(false)
      expect(logText.includes("proj_a")).toBe(false)

      const firstChars = fake.stateOf(sessionID).searchBudgetChars
      const second = yield* invoke({
        root,
        sessionID,
        sessions: fake.store,
        log: log.log,
        readWorkFootprintPreference: async () => "on",
        footprint: async () => ({ ok: true, summary }),
      })
      expect(parseOutput(second.output)).toEqual({ ok: true, summary })
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(
        firstChars + charLength(second.output),
      )
    }),
  )

  it.effect("超 300 字聚合摘要被按码点截断并保持合法 JSON，外层 JSON ≤300 字", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const summary = `近12个月：${"项目类型与文档数量聚合".repeat(40)}`
      const fake = makeSessionStore()
      const sessionID = "ses_footprint_long"

      const result = yield* invoke({
        root,
        sessionID,
        sessions: fake.store,
        readWorkFootprintPreference: async () => "on",
        footprint: async () => ({ ok: true, summary }),
      })

      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(typeof parsed.summary).toBe("string")
      expect(parsed.summary.length).toBeLessThan(summary.length)
      expect(charLength(result.output)).toBeLessThanOrEqual(WORK_FOOTPRINT_MAX_CHARS)
      expect(Object.keys(parsed).sort()).toEqual(["ok", "summary"])
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(result.output))
    }),
  )

  it.effect("预算已耗尽时先返回固定 budget_exhausted，不调用 footprint、不写元数据", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore({ oh_personal_memory: { searchBudgetChars: 20 } })
      const log = captureLog()
      let footprintCalls = 0
      const sessionID = "ses_footprint_exhausted"

      const result = yield* invoke({
        root,
        sessionID,
        env: { [ENV.SESSION_SEARCH_BUDGET]: "20" },
        sessions: fake.store,
        log: log.log,
        readWorkFootprintPreference: async () => "on",
        footprint: async () => {
          footprintCalls += 1
          return { ok: true, summary: "不应被调用" }
        },
      })

      expect(result.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
      expect(parseOutput(result.output)).toEqual({
        ok: false,
        code: "budget_exhausted",
        message: "本次会话的查询额度已用完。可到「我的记忆」页查看，或新开一个会话再查。",
      })
      expect(footprintCalls).toBe(0)
      expect(fake.writes()).toBe(0)
      expect(fake.metadataOf(sessionID)).toBeUndefined()
      expect(JSON.stringify(log.calls).includes("不应被调用")).toBe(false)
    }),
  )

  it.effect("偏好读取失败按默认开启处理，日志只记固定字段与错误码且不记正文", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const summary = "近12个月：2个项目、8次会话、3份产出文档。"
      const fake = makeSessionStore()
      const log = captureLog()
      const sessionID = "ses_footprint_pref_fail"

      const result = yield* invoke({
        root,
        sessionID,
        sessions: fake.store,
        log: log.log,
        readWorkFootprintPreference: async () => {
          throw new Error("读取偏好失败：星河专案敏感正文")
        },
        footprint: async () => ({ ok: true, summary }),
      })

      expect(parseOutput(result.output)).toEqual({ ok: true, summary })
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(result.output))
      const failedLogs = log.calls.filter((call) => call.message.includes("偏好读取失败"))
      expect(failedLogs.length).toBe(1)
      expect(failedLogs[0]?.details?.["error_code"]).toBeDefined()
      expect(JSON.stringify(log.calls).includes("星河专案")).toBe(false)
      expect(JSON.stringify(log.calls).includes(summary)).toBe(false)
    }),
  )

  it.effect("未提供 footprint 注入时使用默认最小桩接口，返回合法聚合 JSON 且计入预算", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const sessionID = "ses_footprint_default"

      const result = yield* invoke({
        root,
        sessionID,
        sessions: fake.store,
        readWorkFootprintPreference: async () => "on",
      })

      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(typeof parsed.summary).toBe("string")
      expect(parsed.summary.length).toBeGreaterThan(0)
      expect(charLength(result.output)).toBeLessThanOrEqual(WORK_FOOTPRINT_MAX_CHARS)
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(result.output))
    }),
  )

  it.effect("无身份返回固定 unauthenticated，不读偏好、不读预算、不写元数据", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      let preferenceCalls = 0
      let footprintCalls = 0

      const result = yield* invoke({
        root,
        user: null,
        sessions: fake.store,
        readWorkFootprintPreference: async () => {
          preferenceCalls += 1
          return "on"
        },
        footprint: async () => {
          footprintCalls += 1
          return { ok: true, summary: "不应被调用" }
        },
      })

      expect(parseOutput(result.output)).toEqual({
        ok: false,
        code: "unauthenticated",
        message: "未登录",
      })
      expect(preferenceCalls).toBe(0)
      expect(footprintCalls).toBe(0)
      expect(fake.operations.length).toBe(0)
      expect(fake.writes()).toBe(0)
    }),
  )
})
