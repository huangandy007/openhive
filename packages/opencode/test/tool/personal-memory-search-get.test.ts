import { afterEach, describe, expect } from "bun:test"
import { User } from "@opencode-ai/core/user"
import { Effect, Layer } from "effect"
import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { BUDGET_EXHAUSTED_CODE, BUDGET_EXHAUSTED_MESSAGE, BUDGET_EXHAUSTED_OUTPUT } from "../../src/personal-memory/budget"
import { ENV } from "../../src/personal-memory/constants"
import { charLength } from "../../src/personal-memory/frontmatter"
import { rebuildIndex } from "../../src/personal-memory/index-store"
import { clearScenarioTagCache } from "../../src/personal-memory/scenario"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { writeEntry } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"
import { createPersonalMemoryTools, type PersonalMemoryToolOptions } from "../../src/tool/personal-memory"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"
import { testEffect } from "../lib/effect"

const USER_ID = "u_t014_tools"
const ALICE: User.Info = { id: USER_ID, policeNo: "0451", name: "测试民警", isAdmin: false }
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:00:01Z"
const T2 = "2026-12-20T10:00:02Z"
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

const pm = (n: number): string => `pm_${String(n).padStart(12, "0")}`

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: pm(1),
    kind: "method",
    scope: "global",
    status: "active",
    title: "占位标题",
    body: "占位正文",
    source: { type: "conversation", ref: "ses_secret_ref_t014" },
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
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t014-search-"))
  tempDirs.push(dir)
  return dir
}

async function writeFixtures(root: string, entries: readonly Entry[], userId = USER_ID): Promise<void> {
  for (const item of entries) {
    const archived = item.status === "archived" || item.status === "superseded"
    const written = await writeEntry(root, userId, item, {
      expectedUpdatedAt: null,
      ...(archived ? { archived: true } : {}),
    })
    expect(written.ok).toBe(true)
  }
  const rebuilt = await rebuildIndex(root, userId, { now: () => new Date(T0) })
  expect(rebuilt.ok).toBe(true)
}

type ToolName = "memory_search" | "memory_get" | "memory_propose" | "work_footprint_summary"

interface InvokeInput {
  readonly tool: ToolName
  readonly args: unknown
  readonly root: string
  readonly env?: Record<string, string | undefined>
  readonly sessions?: SessionStateStore
  readonly log?: PersonalMemoryToolOptions["log"]
  readonly config?: PersonalMemoryToolOptions["config"]
  readonly scenario?: PersonalMemoryToolOptions["scenario"]
  readonly readProjectArchived?: PersonalMemoryToolOptions["readProjectArchived"]
  readonly knownNames?: PersonalMemoryToolOptions["knownNames"]
  readonly judge?: PersonalMemoryToolOptions["judge"]
  readonly audit?: PersonalMemoryToolOptions["audit"]
  readonly footprint?: PersonalMemoryToolOptions["footprint"]
  readonly readWorkFootprintPreference?: PersonalMemoryToolOptions["readWorkFootprintPreference"]
  readonly now?: PersonalMemoryToolOptions["now"]
  readonly directory?: string | null
  readonly user?: User.Info | null
  readonly sessionID?: string
  readonly messageID?: string
}

function invoke(input: InvokeInput) {
  return Effect.gen(function* () {
    const options: PersonalMemoryToolOptions = {
      root: input.root,
      env: input.env ?? {},
      ...(input.sessions !== undefined ? { sessions: input.sessions } : {}),
      ...(input.log !== undefined ? { log: input.log } : {}),
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.scenario !== undefined ? { scenario: input.scenario } : {}),
      ...(input.readProjectArchived !== undefined ? { readProjectArchived: input.readProjectArchived } : {}),
      ...(input.knownNames !== undefined ? { knownNames: input.knownNames } : {}),
      ...(input.judge !== undefined ? { judge: input.judge } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
      ...(input.footprint !== undefined ? { footprint: input.footprint } : {}),
      ...(input.readWorkFootprintPreference !== undefined
        ? { readWorkFootprintPreference: input.readWorkFootprintPreference }
        : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    }
    const tools = createPersonalMemoryTools(options)
    const info = yield* tools[input.tool]
    const def = yield* Tool.init(info)
    const sessionID = input.sessionID ?? "ses_t014_default"
    const messageID = input.messageID ?? "msg_t014_default"
    const ctx: Tool.Context = {
      sessionID: sessionID as any,
      messageID: messageID as any,
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    }
    const result = yield* def.execute(input.args as never, ctx)
    return result
  }).pipe(
    Effect.provideService(InstanceRef, {
      directory:
        input.directory !== undefined ? input.directory : join(input.root, USER_ID, "proj_a"),
    } as any),
    (effect) =>
      input.user === null
        ? effect
        : Effect.provideService(effect, User.Service, input.user ?? ALICE),
  )
}

function parseOutput(output: string): Record<string, any> {
  return JSON.parse(output) as Record<string, any>
}

async function loadToolDef(tool: ToolName, root: string) {
  const effect = Effect.gen(function* () {
    const tools = createPersonalMemoryTools({ root, env: {} })
    const info = yield* tools[tool]
    return yield* Tool.init(info)
  }).pipe(
    Effect.provideService(InstanceRef, { directory: join(root, USER_ID, "proj_a") } as any),
  )
  return Effect.runPromise(effect.pipe(Effect.provide(toolLayer)))
}

describe("T014 memory_search / memory_get 工具", () => {
  it.effect("工具描述含用途与按需调用提示（禁止每轮、禁止一次列举全部）", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const search = yield* Effect.promise(() => loadToolDef("memory_search", root))
      const get = yield* Effect.promise(() => loadToolDef("memory_get", root))
      const searchText = `${search.description} ${JSON.stringify(search.jsonSchema ?? {})}`
      const getText = `${get.description} ${JSON.stringify(get.jsonSchema ?? {})}`

      expect(search.id).toBe("memory_search")
      expect(get.id).toBe("memory_get")
      expect(search.description.includes("按需")).toBe(true)
      expect(search.description.includes("不要每轮调用")).toBe(true)
      expect(search.description.includes("不要一次列举全部")).toBe(true)
      expect(searchText.includes("仅在用户提到个人习惯/常用口径、或需要的资料不在项目上下文里时按需调用")).toBe(
        true,
      )
      expect(get.description.includes("按需")).toBe(true)
      expect(get.description.includes("不要每轮调用")).toBe(true)
      expect(get.description.includes("不要一次列举全部")).toBe(true)
      expect(getText.includes("个人记忆")).toBe(true)
    }),
  )

  it.effect("memory_search 返回固定字段、作用域兼容、排除规则/停用/他户，并计入预算", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const keyword = "星河检索"
      yield* Effect.promise(() =>
        writeFixtures(root, [
          entry({ id: pm(1), kind: "method", scope: "global", title: `${keyword}方法`, body: "方法正文甲", updated_at: T0 }),
          entry({ id: pm(2), kind: "procedure", scope: "scenario:private", title: `${keyword}流程`, body: "流程正文乙", updated_at: T1 }),
          entry({ id: pm(3), kind: "knowledge", scope: "project:proj_a", title: `${keyword}知识`, body: "知识正文丙", updated_at: T2 }),
          entry({ id: pm(4), kind: "experience", scope: "project:proj_b", title: `${keyword}他项`, body: "他项正文" }),
          entry({ id: pm(5), kind: "method", scope: "scenario:shared", title: `${keyword}共享`, body: "共享正文" }),
          entry({ id: pm(6), kind: "preference", scope: "global", title: `${keyword}规则`, body: "规则正文" }),
          entry({ id: pm(7), kind: "method", status: "disabled", scope: "global", title: `${keyword}停用`, body: "停用正文" }),
          entry({ id: pm(8), kind: "knowledge", status: "archived", scope: "global", title: `${keyword}归档`, body: "归档正文" }),
        ]),
      )
      yield* Effect.promise(() =>
        writeFixtures(
          root,
          [entry({ id: pm(9), kind: "method", scope: "global", title: `${keyword}他户`, body: "他户正文" })],
          "u_t014_other",
        ),
      )
      const fake = makeSessionStore({ unrelated_key: "keep-me" })
      const capture = captureLog()
      const sessionID = "ses_t014_search_fields"
      const result = yield* invoke({
        tool: "memory_search",
        args: { query: `  ${keyword}  ` },
        root,
        sessions: fake.store,
        log: capture.log,
        scenario: { readProjectType: async () => "private", cache: new Map() },
        sessionID,
      })

      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.query).toBe(keyword)
      expect(parsed.total).toBe(3)
      expect(parsed.returned).toBe(3)
      expect(parsed.truncated).toBe(false)
      expect(parsed.items.map((item: any) => item.id)).toEqual([pm(3), pm(2), pm(1)])
      for (const item of parsed.items) {
        expect(Object.keys(item).sort()).toEqual(["id", "kind", "scope", "summary", "title", "updated_at"])
      }
      expect(result.output.includes("ses_secret_ref_t014")).toBe(false)
      expect(result.output.includes(`${keyword}规则`)).toBe(false)
      expect(result.output.includes(`${keyword}停用`)).toBe(false)
      expect(result.output.includes(`${keyword}归档`)).toBe(false)
      expect(result.output.includes(`${keyword}他户`)).toBe(false)
      expect(result.output.includes(`${keyword}共享`)).toBe(false)
      expect(result.output.includes(`${keyword}他项`)).toBe(false)
      expect(result.metadata.truncated).toBe(false)

      // 计费口径 = 实际返回字符数；保留其它元数据键
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(result.output))
      expect(fake.metadataOf(sessionID)?.["unrelated_key"]).toBe("keep-me")
      // 日志不记正文/标题/source.ref
      const logged = JSON.stringify(capture.calls)
      expect(logged.includes("方法正文甲")).toBe(false)
      expect(logged.includes("ses_secret_ref_t014")).toBe(false)
    }),
  )

  it.effect("memory_search 默认 K=5、最多返回 10 条内，空结果返回固定空形状", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const keyword = "批量检索"
      yield* Effect.promise(() =>
        writeFixtures(
          root,
          Array.from({ length: 7 }, (_, index) =>
            entry({
              id: pm(index + 1),
              kind: "method",
              scope: "global",
              title: `${keyword}${index + 1}`,
              body: `正文${index + 1}`,
            }),
          ),
        ),
      )
      const fake = makeSessionStore()
      const result = yield* invoke({
        tool: "memory_search",
        args: { query: keyword },
        root,
        sessions: fake.store,
        sessionID: "ses_t014_search_k",
      })
      const parsed = parseOutput(result.output)
      expect(parsed.total).toBe(7)
      expect(parsed.returned).toBe(5)
      expect(parsed.items.length).toBe(5)
      expect(charLength(result.output) <= 1000).toBe(true)

      const empty = yield* invoke({
        tool: "memory_search",
        args: { query: "绝对没有这个关键词" },
        root,
        sessions: fake.store,
        sessionID: "ses_t014_search_empty",
      })
      const emptyParsed = parseOutput(empty.output)
      expect(emptyParsed.ok).toBe(true)
      expect(emptyParsed.total).toBe(0)
      expect(emptyParsed.returned).toBe(0)
      expect(emptyParsed.items).toEqual([])
    }),
  )

  it.effect("memory_search 校验 query 1–200 字 / kind 仅资料类 / scope 合法，失败返回 bad_request", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const cases: unknown[] = [
        {},
        { query: "" },
        { query: "   " },
        { query: "字".repeat(201) },
        { query: "测试", kind: "preference" },
        { query: "测试", kind: "unknown" },
        { query: "测试", scope: "not-a-scope" },
        { query: 123 },
      ]
      for (const args of cases) {
        const result = yield* invoke({
          tool: "memory_search",
          args,
          root,
          sessions: fake.store,
          sessionID: `ses_t014_bad_${JSON.stringify(args).length}`,
        })
        const parsed = parseOutput(result.output)
        expect(parsed.ok).toBe(false)
        expect(parsed.code).toBe("bad_request")
        expect(parsed.message).toBe("查询参数不合法")
      }
    }),
  )

  it.effect("memory_search 同条件且索引未变返回固定未变短语（仍计预算）", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(root, [
          entry({ id: pm(1), kind: "method", scope: "global", title: "未变检索方法", body: "未变正文" }),
        ]),
      )
      const fake = makeSessionStore()
      const sessionID = "ses_t014_search_unchanged"
      const first = yield* invoke({
        tool: "memory_search",
        args: { query: "未变检索" },
        root,
        sessions: fake.store,
        sessionID,
      })
      const firstParsed = parseOutput(first.output)
      expect(firstParsed.ok).toBe(true)
      expect(firstParsed.items.map((item: any) => item.id)).toEqual([pm(1)])
      const usedAfterFirst = fake.stateOf(sessionID).searchBudgetChars

      const second = yield* invoke({
        tool: "memory_search",
        args: { query: "未变检索" },
        root,
        sessions: fake.store,
        sessionID,
      })
      const secondParsed = parseOutput(second.output)
      expect(secondParsed).toEqual({
        ok: true,
        unchanged: true,
        message: "结果未变，见前次",
        ids: [pm(1)],
      })
      expect(second.output.includes("未变正文")).toBe(false)
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(
        usedAfterFirst + charLength(second.output),
      )
    }),
  )

  it.effect("memory_search 在剩余预算为 0 时返回固定 budget_exhausted，不写元数据", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(root, [entry({ id: pm(1), kind: "method", title: "预算检索", body: "预算正文" })]),
      )
      const fake = makeSessionStore({
        oh_personal_memory: { searchBudgetChars: 20 },
      })
      const result = yield* invoke({
        tool: "memory_search",
        args: { query: "预算" },
        root,
        env: { [ENV.SESSION_SEARCH_BUDGET]: "20" },
        sessions: fake.store,
        sessionID: "ses_t014_search_budget",
      })
      expect(result.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
      const parsed = parseOutput(result.output)
      expect(parsed.code).toBe(BUDGET_EXHAUSTED_CODE)
      expect(parsed.message).toBe(BUDGET_EXHAUSTED_MESSAGE)
      expect(result.output.includes("预算正文")).toBe(false)
      expect(fake.writes()).toBe(0)
    }),
  )

  it.effect("项目归档态由实例目录+归档读取决定：归档项目不兼容 project: 条目", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(root, [
          entry({ id: pm(1), kind: "method", scope: "global", title: "归档检索全局", body: "全局正文" }),
          entry({ id: pm(2), kind: "method", scope: "project:proj_a", title: "归档检索项目", body: "项目正文" }),
        ]),
      )
      const fake = makeSessionStore()
      const result = yield* invoke({
        tool: "memory_search",
        args: { query: "归档检索" },
        root,
        sessions: fake.store,
        readProjectArchived: async () => true,
        scenario: { readProjectType: async () => "private", cache: new Map() },
        sessionID: "ses_t014_search_archived",
      })
      const parsed = parseOutput(result.output)
      expect(parsed.items.map((item: any) => item.id)).toEqual([pm(1)])
      expect(result.output.includes("项目正文")).toBe(false)
    }),
  )

  it.effect("memory_search 无 User.Service 返回 unauthenticated 且不写文件/元数据，模型伪造身份参数无效", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(
          root,
          [entry({ id: pm(1), kind: "method", title: "无身份检索", body: "无身份正文" })],
          "u_t014_other",
        ),
      )
      const fake = makeSessionStore()
      const result = yield* invoke({
        tool: "memory_search",
        args: {
          query: "无身份",
          userId: "u_t014_other",
          directory: join(root, "u_t014_other", "proj_a"),
        },
        root,
        sessions: fake.store,
        user: null,
        sessionID: "ses_t014_search_unauth",
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(false)
      expect(parsed.code).toBe("unauthenticated")
      expect(result.output.includes("无身份正文")).toBe(false)
      expect(fake.writes()).toBe(0)
      expect(fake.operations.length).toBe(0)
      // 目录未被创建/写入
      const dirExists = yield* Effect.promise(() =>
        access(join(root, USER_ID)).then(
          () => true,
          () => false,
        ),
      )
      expect(dirExists).toBe(false)
    }),
  )

  it.effect("memory_get 返回固定字段、无 source/ref，规则/他户/停用/畸形 id 统一 not_found", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(root, [
          entry({ id: pm(1), kind: "method", scope: "global", title: "读取方法", body: "读取正文内容" }),
          entry({ id: pm(2), kind: "preference", scope: "global", title: "读取规则", body: "规则正文" }),
          entry({ id: pm(3), kind: "method", status: "disabled", scope: "global", title: "读取停用", body: "停用正文" }),
          entry({ id: pm(4), kind: "knowledge", status: "archived", scope: "global", title: "读取归档", body: "归档正文" }),
          entry({ id: pm(5), kind: "method", scope: "project:proj_b", title: "读取他项", body: "他项正文" }),
        ]),
      )
      yield* Effect.promise(() =>
        writeFixtures(
          root,
          [entry({ id: pm(6), kind: "method", scope: "global", title: "读取他户", body: "他户正文" })],
          "u_t014_other",
        ),
      )
      const fake = makeSessionStore()
      const capture = captureLog()
      const sessionID = "ses_t014_get_fields"
      const result = yield* invoke({
        tool: "memory_get",
        args: { id: pm(1) },
        root,
        sessions: fake.store,
        log: capture.log,
        sessionID,
      })
      const parsed = parseOutput(result.output)
      expect(parsed).toEqual({
        ok: true,
        id: pm(1),
        title: "读取方法",
        kind: "method",
        scope: "global",
        body: "读取正文内容",
        updated_at: T0,
      })
      expect(result.output.includes("ses_secret_ref_t014")).toBe(false)
      expect(result.metadata.truncated).toBe(false)
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(charLength(result.output))
      expect(JSON.stringify(capture.calls).includes("读取正文内容")).toBe(false)

      const notFoundFixed = { ok: false, code: "not_found", message: "未找到相关内容" }
      for (const id of [pm(2), pm(3), pm(4), pm(5), pm(6), "pm_bad", "", "pm_000000000000"]) {
        const missing = yield* invoke({
          tool: "memory_get",
          args: { id },
          root,
          sessions: fake.store,
          sessionID: `ses_t014_get_missing_${String(id)}`,
        })
        expect(parseOutput(missing.output)).toEqual(notFoundFixed)
      }
      const malformedArgs = yield* invoke({
        tool: "memory_get",
        args: { id: 12345 },
        root,
        sessions: fake.store,
        sessionID: "ses_t014_get_malformed",
      })
      expect(parseOutput(malformedArgs.output)).toEqual(notFoundFixed)
    }),
  )

  it.effect("memory_get 同 id 未变返回固定短语；预算耗尽返回 budget_exhausted；无身份拒绝", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeFixtures(root, [entry({ id: pm(1), kind: "method", title: "读取未变", body: "未变正文" })]),
      )
      const fake = makeSessionStore()
      const sessionID = "ses_t014_get_unchanged"
      const first = yield* invoke({
        tool: "memory_get",
        args: { id: pm(1) },
        root,
        sessions: fake.store,
        sessionID,
      })
      expect(parseOutput(first.output).ok).toBe(true)
      const usedAfterFirst = fake.stateOf(sessionID).searchBudgetChars

      const second = yield* invoke({
        tool: "memory_get",
        args: { id: pm(1) },
        root,
        sessions: fake.store,
        sessionID,
      })
      expect(parseOutput(second.output)).toEqual({
        ok: true,
        unchanged: true,
        message: "未变化，见前文",
        id: pm(1),
      })
      expect(fake.stateOf(sessionID).searchBudgetChars).toBe(
        usedAfterFirst + charLength(second.output),
      )

      const exhaustedStore = makeSessionStore({ oh_personal_memory: { searchBudgetChars: 20 } })
      const exhausted = yield* invoke({
        tool: "memory_get",
        args: { id: pm(1) },
        root,
        env: { [ENV.SESSION_SEARCH_BUDGET]: "20" },
        sessions: exhaustedStore.store,
        sessionID: "ses_t014_get_budget",
      })
      expect(exhausted.output).toBe(BUDGET_EXHAUSTED_OUTPUT)

      const unauthFake = makeSessionStore()
      const unauth = yield* invoke({
        tool: "memory_get",
        args: { id: pm(1), userId: USER_ID },
        root,
        sessions: unauthFake.store,
        user: null,
        sessionID: "ses_t014_get_unauth",
      })
      expect(parseOutput(unauth.output).ok).toBe(false)
      expect(parseOutput(unauth.output).code).toBe("unauthenticated")
      expect(unauthFake.operations.length).toBe(0)
    }),
  )
})
