import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BUDGET_EXHAUSTED_CODE,
  BUDGET_EXHAUSTED_MESSAGE,
  BUDGET_EXHAUSTED_OUTPUT,
  BUDGET_TRUNCATED_NOTE,
} from "../../src/personal-memory/budget"
import { ENV } from "../../src/personal-memory/constants"
import { charLength } from "../../src/personal-memory/frontmatter"
import {
  GET_COMPLETED_LOG_MESSAGE,
  GET_MAX_CHARS,
  GET_NOT_FOUND_CODE,
  GET_NOT_FOUND_MESSAGE,
  GET_READ_FAILED_LOG_MESSAGE,
  GET_READ_FAILED_MESSAGE,
  GET_UNCHANGED_MESSAGE,
  getMemory,
  type GetOptions,
} from "../../src/personal-memory/get"
import { rebuildIndex } from "../../src/personal-memory/index-store"
import { entryRelativePath, personalMemoryPaths } from "../../src/personal-memory/paths"
import { jsonTextOfBudgetOutput, searchMemory } from "../../src/personal-memory/search"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { writeEntry } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t013_get"
const OTHER_USER = "u_t013_get_other"
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:00:01Z"
const T2 = "2026-12-20T10:00:02Z"
const NOT_FOUND_OUTPUT = JSON.stringify({
  ok: false,
  code: GET_NOT_FOUND_CODE,
  message: GET_NOT_FOUND_MESSAGE,
})
const tempDirs: string[] = []
let sessionSeq = 0

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

const pm = (n: number): string => `pm_${String(n).padStart(12, "0")}`

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: pm(1),
    kind: "method",
    scope: "global",
    status: "active",
    title: "占位标题",
    body: "占位正文",
    source: { type: "conversation", ref: "ses_secret_ref_t013_get" },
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

function makeSessionStore() {
  const metadataBySession = new Map<string, Record<string, unknown> | undefined>()
  const operations: string[] = []
  const store = {
    get: (id: string) => {
      operations.push(`get:${id}`)
      return Effect.succeed({ id, metadata: metadataBySession.get(id) })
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
  }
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

interface Harness {
  readonly root: string
  readonly fake: ReturnType<typeof makeSessionStore>
  readonly capture: ReturnType<typeof captureLog>
  readonly sessionID: string
  readonly options: GetOptions
}

async function makeHarness(overrides: Partial<GetOptions> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "oh-pm-t013-get-"))
  tempDirs.push(root)
  const fake = makeSessionStore()
  const capture = captureLog()
  const sessionID = `ses_t013_get_${++sessionSeq}`
  const options: GetOptions = {
    root,
    userId: USER_ID,
    sessionID,
    sessions: fake.store,
    env: {},
    log: capture.log,
    projectId: null,
    scenarioTags: [],
    ...overrides,
  }
  return { root, fake, capture, sessionID, options }
}

const callGet = (h: Harness, id: string, overrides: Partial<GetOptions> = {}) =>
  Effect.runPromise(getMemory({ id }, { ...h.options, ...overrides, sessionID: overrides.sessionID ?? h.sessionID }))

const prettyResponse = (response: unknown): Record<string, unknown> => {
  if (typeof response !== "object" || response === null) throw new Error("期望响应对象")
  return response as Record<string, unknown>
}

describe("FR-031 T013 get 可见性与统一 not_found", () => {
  test("可读条目输出且仅含固定字段：id/title/kind/scope/body/updated_at，不含 source/ref/confidence", async () => {
    const h = await makeHarness()
    const id = pm(1)
    await writeFixtures(h.root, [
      entry({
        id,
        kind: "procedure",
        scope: "global",
        title: "读取白名单",
        body: "完整正文内容",
        source: { type: "conversation", ref: "ses_secret_ref_t013_get_fields" },
        confidence: "INFERRED",
        updated_at: T1,
      }),
    ])

    const result = await callGet(h, id)
    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(false)
    expect(result.chars).toBe(charLength(result.output))
    expect(result.used).toBe(charLength(result.output))
    const parsed = JSON.parse(result.output) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(["body", "id", "kind", "ok", "scope", "title", "updated_at"])
    expect(parsed).toEqual({
      ok: true,
      id,
      title: "读取白名单",
      kind: "procedure",
      scope: "global",
      body: "完整正文内容",
      updated_at: T1,
    })
    expect(JSON.parse(result.output)).toEqual(result.response)
    expect(result.output.includes("ses_secret_ref_t013_get_fields")).toBe(false)
    expect(result.output.includes("source")).toBe(false)
    expect(result.output.includes("ref")).toBe(false)
    expect(result.output.includes("confidence")).toBe(false)
    expect(result.output.includes("INFERRED")).toBe(false)
    expect(result.output.includes("created_at")).toBe(false)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(charLength(result.output))
  })

  test("rules/、停用、被替代、归档、待确认、其他用户、不存在、畸形 id 一律同一 not_found", async () => {
    const h = await makeHarness()
    const secrets: string[] = []
    await writeFixtures(h.root, [
      entry({ id: pm(101), kind: "preference", title: "规则标题机密", body: "规则正文机密" }),
      entry({
        id: pm(102),
        kind: "method",
        status: "disabled",
        title: "停用标题机密",
        body: "停用正文机密",
      }),
      entry({
        id: pm(103),
        kind: "method",
        status: "superseded",
        title: "旧版标题机密",
        body: "旧版正文机密",
      }),
      entry({
        id: pm(104),
        kind: "knowledge",
        status: "archived",
        title: "归档标题机密",
        body: "归档正文机密",
      }),
    ])
    secrets.push("规则标题机密", "规则正文机密", "停用标题机密", "停用正文机密")
    secrets.push("旧版标题机密", "旧版正文机密", "归档标题机密", "归档正文机密")

    await writeFixtures(
      h.root,
      [
        entry({
          id: pm(201),
          kind: "method",
          title: "他户标题机密",
          body: "他户正文机密",
        }),
      ],
      OTHER_USER,
    )
    secrets.push("他户标题机密", "他户正文机密")

    // 待确认提议（_inbox）
    const paths = personalMemoryPaths(h.root, USER_ID)
    await mkdir(paths.inbox, { recursive: true })
    await writeFile(
      join(paths.inbox, "pr_aaaaaaaaaaaa.json"),
      JSON.stringify({ title: "待确认标题机密", body: "待确认正文机密", state: "pending" }),
    )
    secrets.push("待确认标题机密", "待确认正文机密")

    const invalidInputs: readonly string[] = [
      pm(101), // rules
      pm(102), // disabled
      pm(103), // superseded
      pm(104), // archived
      pm(201), // 其他用户
      pm(999), // 不存在
      "pr_aaaaaaaaaaaa", // 待确认 / 非 pm
      "",
      "pm_short",
      "pm_ABCDEF123456",
      "../pm_aaaaaaaaaaaa",
      "pm_aaaaaaaaaaaa\n",
      "pm_aaaaaaaaaaa!",
    ]

    let expectedUsed = 0
    for (const id of invalidInputs) {
      const result = await callGet(h, id)
      expect(result.ok).toBe(false)
      expect(result.output).toBe(NOT_FOUND_OUTPUT)
      expect(result.response).toEqual({
        ok: false,
        code: GET_NOT_FOUND_CODE,
        message: GET_NOT_FOUND_MESSAGE,
      })
      expect(result.chars).toBe(charLength(NOT_FOUND_OUTPUT))
      expectedUsed += charLength(NOT_FOUND_OUTPUT)
      expect(result.used).toBe(expectedUsed)
      for (const secret of secrets) {
        expect(result.output.includes(secret)).toBe(false)
      }
    }

    // 非字符串 id 运行时也走同一 not_found
    const bogus = await Effect.runPromise(
      getMemory({ id: 123 as unknown as string }, h.options),
    )
    expect(bogus.ok).toBe(false)
    expect(bogus.output).toBe(NOT_FOUND_OUTPUT)
    expectedUsed += charLength(NOT_FOUND_OUTPUT)
    expect(bogus.used).toBe(expectedUsed)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(expectedUsed)
  })

  test("作用域兼容：按当前项目/标签/归档判断；无项目仅 global；未给标签走 scenarioTagsOf", async () => {
    const h = await makeHarness()
    await writeFixtures(h.root, [
      entry({ id: pm(1), scope: "global", title: "全局", body: "全局正文" }),
      entry({ id: pm(2), scope: "scenario:private", title: "私有", body: "私有正文" }),
      entry({ id: pm(3), scope: "scenario:shared", title: "共享", body: "共享正文" }),
      entry({ id: pm(4), scope: "project:proj_a", title: "项目甲", body: "项目甲正文" }),
      entry({ id: pm(5), scope: "project:proj_b", title: "项目乙", body: "项目乙正文" }),
    ])

    const statusFor = async (
      id: string,
      overrides: Partial<GetOptions>,
    ): Promise<boolean> => {
      const result = await callGet(h, id, {
        ...overrides,
        sessionID: `ses_t013_get_ctx_${++sessionSeq}`,
      })
      if (result.ok) return true
      expect(result.output).toBe(NOT_FOUND_OUTPUT)
      return false
    }

    // 当前项目 proj_a，标签 private
    const ctxA = { projectId: "proj_a", scenarioTags: ["private"], projectArchived: false }
    expect(await statusFor(pm(1), ctxA)).toBe(true)
    expect(await statusFor(pm(2), ctxA)).toBe(true)
    expect(await statusFor(pm(3), ctxA)).toBe(false)
    expect(await statusFor(pm(4), ctxA)).toBe(true)
    expect(await statusFor(pm(5), ctxA)).toBe(false)

    // 当前项目 proj_a，标签 shared
    const ctxShared = { projectId: "proj_a", scenarioTags: ["shared"], projectArchived: false }
    expect(await statusFor(pm(2), ctxShared)).toBe(false)
    expect(await statusFor(pm(3), ctxShared)).toBe(true)

    // 无当前项目：只兼容 global（即便给了 scenarioTags）
    const noProject = { projectId: null, scenarioTags: ["private"] }
    expect(await statusFor(pm(1), noProject)).toBe(true)
    expect(await statusFor(pm(2), noProject)).toBe(false)
    expect(await statusFor(pm(3), noProject)).toBe(false)
    expect(await statusFor(pm(4), noProject)).toBe(false)

    // 项目归档：project: 条目不兼容
    const archivedProject = { projectId: "proj_a", scenarioTags: ["private"], projectArchived: true }
    expect(await statusFor(pm(4), archivedProject)).toBe(false)
    expect(await statusFor(pm(1), archivedProject)).toBe(true)

    // 未显式给 scenarioTags 时经 scenarioTagsOf 注入读取（private）
    const { scenarioTags: _omitted, ...withoutTags } = h.options
    const viaScenario = await Effect.runPromise(
      getMemory(
        { id: pm(2) },
        {
          ...withoutTags,
          sessionID: `ses_t013_get_ctx_${++sessionSeq}`,
          projectId: "proj_a",
          scenario: {
            readProjectType: async () => "private",
            cache: new Map(),
            env: {},
          },
        },
      ),
    )
    expect(viaScenario.ok).toBe(true)
    const viaScenarioParsed = JSON.parse(viaScenario.output) as Record<string, unknown>
    expect(viaScenarioParsed["body"]).toBe("私有正文")
  })
})

describe("FR-031 T013 get 总长 ≤2000 与未变短语", () => {
  test("正文超长时保持字段完整、按码点安全截断 body、置 truncated:true 且总长≤2000", async () => {
    const h = await makeHarness()
    const chineseId = pm(1)
    const emojiId = pm(2)
    const chineseBody = "甲".repeat(2000)
    const emojiBody = "😀".repeat(2000)
    await writeFixtures(h.root, [
      entry({
        id: chineseId,
        kind: "method",
        title: "超长中文标题",
        body: chineseBody,
        updated_at: T1,
      }),
      entry({
        id: emojiId,
        kind: "knowledge",
        title: "超长表情标题",
        body: emojiBody,
        updated_at: T2,
      }),
    ])

    for (const [id, body, updatedAt, title] of [
      [chineseId, chineseBody, T1, "超长中文标题"],
      [emojiId, emojiBody, T2, "超长表情标题"],
    ] as const) {
      const result = await callGet(h, id)
      expect(result.ok).toBe(true)
      // 2000 上限截断不是预算截断：result.truncated 只标预算截断（与 search 一致）
      expect(result.truncated).toBe(false)
      expect(charLength(result.output)).toBeLessThanOrEqual(GET_MAX_CHARS)
      expect(hasLoneSurrogate(result.output)).toBe(false)
      const parsed = JSON.parse(result.output) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual([
        "body",
        "id",
        "kind",
        "ok",
        "scope",
        "title",
        "truncated",
        "updated_at",
      ])
      expect(parsed["ok"]).toBe(true)
      expect(parsed["id"]).toBe(id)
      expect(parsed["title"]).toBe(title)
      expect(parsed["truncated"]).toBe(true)
      expect(parsed["updated_at"]).toBe(updatedAt)
      const parsedBody = parsed["body"] as string
      expect(parsedBody.length > 0).toBe(true)
      expect(charLength(parsedBody) < 2000).toBe(true)
      expect(body.startsWith(parsedBody)).toBe(true)
      expect(hasLoneSurrogate(parsedBody)).toBe(false)
      expect(result.chars).toBe(charLength(result.output))
      expect(result.output.includes("ses_secret_ref_t013_get")).toBe(false)
    }
  })

  test("同会话重复同 id 且 updated_at 未变 → 未变化，见前文；更新或换会话/换 id 重新返回", async () => {
    const h = await makeHarness()
    const id = pm(1)
    await writeFixtures(h.root, [
      entry({ id, title: "未变标题", body: "首版正文", updated_at: T1 }),
    ])

    const first = await callGet(h, id)
    expect(first.ok).toBe(true)
    const firstParsed = JSON.parse(first.output) as Record<string, unknown>
    expect(firstParsed["body"]).toBe("首版正文")

    const second = await callGet(h, id)
    expect(second.ok).toBe(true)
    const secondParsed = JSON.parse(second.output) as Record<string, unknown>
    expect(secondParsed).toEqual({
      ok: true,
      unchanged: true,
      message: GET_UNCHANGED_MESSAGE,
      id,
    })
    expect(Object.keys(secondParsed).sort()).toEqual(["id", "message", "ok", "unchanged"])
    expect(second.output.includes("首版正文")).toBe(false)
    expect(second.chars).toBe(charLength(second.output))
    expect(second.used).toBe(first.used + second.chars)
    expect(second.truncated).toBe(false)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.id).toBe(id)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.updatedAt).toBe(T1)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.chars).toBe(second.chars)

    // 更新条目（updated_at 变化）后重建索引：同会话重新返回新正文并覆盖缓存
    const updated = await writeEntry(
      h.root,
      USER_ID,
      entry({ id, title: "未变标题", body: "新版正文", updated_at: T2 }),
      { expectedUpdatedAt: T1 },
    )
    expect(updated.ok).toBe(true)
    const rebuilt = await rebuildIndex(h.root, USER_ID, { now: () => new Date(T2) })
    expect(rebuilt.ok).toBe(true)

    const third = await callGet(h, id)
    expect(third.ok).toBe(true)
    const thirdParsed = JSON.parse(third.output) as Record<string, unknown>
    expect(thirdParsed["body"]).toBe("新版正文")
    expect(thirdParsed["updated_at"]).toBe(T2)
    expect("unchanged" in thirdParsed).toBe(false)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.updatedAt).toBe(T2)

    const fourth = await callGet(h, id)
    const fourthParsed = JSON.parse(fourth.output) as Record<string, unknown>
    expect(fourthParsed).toEqual({
      ok: true,
      unchanged: true,
      message: GET_UNCHANGED_MESSAGE,
      id,
    })

    // 换会话 → 重新返回
    const otherSession = await callGet(h, id, {
      sessionID: `ses_t013_get_other_${++sessionSeq}`,
    })
    const otherParsed = JSON.parse(otherSession.output) as Record<string, unknown>
    expect(otherParsed["body"]).toBe("新版正文")

    // 同会话读完另一个 id 后再读原 id → 重新返回（lastGetCache 已被覆盖）
    const id2 = pm(2)
    await writeFixtures(h.root, [
      entry({ id: id2, title: "第二条", body: "第二条正文", updated_at: T2 }),
    ])
    const readOther = await callGet(h, id2)
    expect(readOther.ok).toBe(true)
    const reread = await callGet(h, id)
    const rereadParsed = JSON.parse(reread.output) as Record<string, unknown>
    expect(rereadParsed["body"]).toBe("新版正文")
    expect("unchanged" in rereadParsed).toBe(false)
  })
})

describe("FR-031 T013 get 预算与日志", () => {
  test("余量不足时按保持字段完整截断 body + 预算说明≤remaining 并耗尽，之后 get/search 都 budget_exhausted", async () => {
    const budget = 300
    const h = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: String(budget) } })
    const id = pm(1)
    const body = "正".repeat(1000)
    await writeFixtures(h.root, [
      entry({ id, kind: "method", title: "预算读取", body, updated_at: T1 }),
    ])

    const result = await callGet(h, id)
    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.output.endsWith(BUDGET_TRUNCATED_NOTE)).toBe(true)
    expect(charLength(result.output)).toBeLessThanOrEqual(budget)
    expect(result.chars).toBe(charLength(result.output))
    expect(result.used).toBe(budget)
    expect(result.budget).toBe(budget)
    const parsed = JSON.parse(jsonTextOfBudgetOutput(result.output)) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual([
      "body",
      "id",
      "kind",
      "ok",
      "scope",
      "title",
      "truncated",
      "updated_at",
    ])
    expect(parsed["ok"]).toBe(true)
    expect(parsed["id"]).toBe(id)
    expect(parsed["title"]).toBe("预算读取")
    expect(parsed["truncated"]).toBe(true)
    const parsedBody = parsed["body"] as string
    expect(parsedBody.length > 0).toBe(true)
    expect(body.startsWith(parsedBody)).toBe(true)
    expect(hasLoneSurrogate(parsedBody)).toBe(false)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(budget)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.id).toBe(id)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.updatedAt).toBe(T1)
    expect(h.fake.stateOf(h.sessionID).lastGetCache?.chars).toBe(result.chars)

    const nextGet = await callGet(h, id)
    expect(nextGet.ok).toBe(false)
    expect(nextGet.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    const nextParsed = JSON.parse(nextGet.output) as { ok: boolean; code: string; message: string }
    expect(nextParsed.ok).toBe(false)
    expect(nextParsed.code).toBe(BUDGET_EXHAUSTED_CODE)
    expect(nextParsed.message).toBe(BUDGET_EXHAUSTED_MESSAGE)
    expect(nextGet.chars).toBe(0)
    expect(nextGet.used).toBe(budget)
    expect(nextGet.output.includes("正")).toBe(false)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(budget)

    // 与 memory_search 共享同一会话预算：已耗尽 → search 也立即 budget_exhausted
    const nextSearch = await Effect.runPromise(searchMemory({ query: "预算读取" }, h.options))
    expect(nextSearch.ok).toBe(false)
    expect(nextSearch.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(nextSearch.chars).toBe(0)
    expect(nextSearch.used).toBe(budget)
  })

  test("剩余额度连最小 get 响应加说明都放不下 → 直接 budget_exhausted，不返回正文不增计数", async () => {
    const h = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: "80" } })
    const id = pm(1)
    await writeFixtures(h.root, [
      entry({ id, title: "极小预算", body: "机密极小预算正文", updated_at: T1 }),
    ])

    const result = await callGet(h, id)
    expect(result.ok).toBe(false)
    expect(result.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(result.chars).toBe(0)
    expect(result.used).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.output.includes("机密极小预算正文")).toBe(false)
    expect(result.output.includes("极小预算")).toBe(false)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(0)
    expect(h.fake.stateOf(h.sessionID).lastGetCache === null).toBe(true)
  })

  test("search 与 get 累计同一会话预算（实际返回字符数相加）", async () => {
    const h = await makeHarness()
    const id = pm(1)
    const keyword = "共享预算词"
    await writeFixtures(h.root, [
      entry({ id, kind: "method", title: keyword, body: "共享预算正文", updated_at: T1 }),
    ])

    const got = await callGet(h, id)
    expect(got.ok).toBe(true)
    const searched = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(searched.ok).toBe(true)
    expect(h.fake.stateOf(h.sessionID).searchBudgetChars).toBe(got.chars + searched.chars)
    expect(searched.used).toBe(got.chars + searched.chars)
  })

  test("日志只含固定字段：不泄露正文/标题/来源；记录 unchanged/error_code/budget_exhausted", async () => {
    const h = await makeHarness()
    const id = pm(1)
    const title = "日志安全标题"
    const bodySecret = "日志不得出现的读取正文"
    const refSecret = "ses_secret_ref_t013_get_log"
    await writeFixtures(h.root, [
      entry({
        id,
        kind: "method",
        title,
        body: bodySecret,
        source: { type: "conversation", ref: refSecret },
        updated_at: T1,
      }),
    ])

    const first = await callGet(h, id)
    expect(first.ok).toBe(true)
    const firstLog = h.capture.calls.find((call) => call.message === GET_COMPLETED_LOG_MESSAGE)
    expect(firstLog !== undefined).toBe(true)
    expect(firstLog?.details).toEqual({
      session_id: h.sessionID,
      returned_chars: first.chars,
      returned_count: 1,
      unchanged: false,
      truncated: false,
      budget_exhausted: false,
    })

    const second = await callGet(h, id)
    const secondLogs = h.capture.calls.filter((call) => call.message === GET_COMPLETED_LOG_MESSAGE)
    const secondLog = secondLogs[secondLogs.length - 1]
    expect(secondLog?.details).toEqual({
      session_id: h.sessionID,
      returned_chars: second.chars,
      returned_count: 1,
      unchanged: true,
      truncated: false,
      budget_exhausted: false,
    })

    const missing = await callGet(h, pm(999))
    const missingLogs = h.capture.calls.filter((call) => call.message === GET_COMPLETED_LOG_MESSAGE)
    const missingLog = missingLogs[missingLogs.length - 1]
    expect(missing.ok).toBe(false)
    expect(missingLog?.details).toEqual({
      session_id: h.sessionID,
      returned_chars: missing.chars,
      returned_count: 0,
      unchanged: false,
      truncated: false,
      budget_exhausted: false,
      error_code: "not_found",
    })

    // 预算耗尽
    const small = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: "80" } })
    await writeFixtures(small.root, [entry({ id, title, body: bodySecret, updated_at: T1 })])
    const exhausted = await callGet(small, id)
    expect(exhausted.ok).toBe(false)
    const exhaustedLog = small.capture.calls.find((call) => call.message === GET_COMPLETED_LOG_MESSAGE)
    expect(exhaustedLog?.details).toEqual({
      session_id: small.sessionID,
      returned_chars: 0,
      returned_count: 0,
      unchanged: false,
      truncated: false,
      budget_exhausted: true,
    })

    // 损坏文件 → 结构化 read_failed，不抛未捕获
    const corruptHarness = await makeHarness()
    await writeFixtures(corruptHarness.root, [
      entry({ id, title, body: bodySecret, updated_at: T1 }),
    ])
    const corruptPath = join(
      personalMemoryPaths(corruptHarness.root, USER_ID).root,
      entryRelativePath("method", id),
    )
    await writeFile(corruptPath, "这不是合法的条目文件")
    const corrupt = await callGet(corruptHarness, id)
    expect(corrupt.ok).toBe(false)
    const corruptResponse = prettyResponse(corrupt.response)
    expect(corruptResponse).toEqual({
      ok: false,
      code: "read_failed",
      message: GET_READ_FAILED_MESSAGE,
    })
    const corruptLogs = corruptHarness.capture.calls
    const readFailedLog = corruptLogs.find((call) => call.message === GET_READ_FAILED_LOG_MESSAGE)
    expect(readFailedLog?.details).toEqual({
      session_id: corruptHarness.sessionID,
      error_code: "corrupt",
    })
    const corruptCompleted = corruptLogs.find((call) => call.message === GET_COMPLETED_LOG_MESSAGE)
    expect(corruptCompleted?.details).toEqual({
      session_id: corruptHarness.sessionID,
      returned_chars: corrupt.chars,
      returned_count: 0,
      unchanged: false,
      truncated: false,
      budget_exhausted: false,
      error_code: "read_failed",
    })

    for (const capture of [h.capture.calls, small.capture.calls, corruptHarness.capture.calls]) {
      const serialized = JSON.stringify(capture)
      expect(serialized.includes(bodySecret)).toBe(false)
      expect(serialized.includes(title)).toBe(false)
      expect(serialized.includes(refSecret)).toBe(false)
      expect(serialized.includes("source")).toBe(false)
    }
  })
})
