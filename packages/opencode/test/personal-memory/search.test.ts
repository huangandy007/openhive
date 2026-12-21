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
import { rebuildIndex } from "../../src/personal-memory/index-store"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import {
  SEARCH_BAD_REQUEST_MESSAGE,
  SEARCH_COMPLETED_LOG_MESSAGE,
  SEARCH_UNCHANGED_MESSAGE,
  matchSearchEntries,
  resolveSearchK,
  searchMemory,
  selectSearchEntries,
  summaryOf,
  type SearchOptions,
} from "../../src/personal-memory/search"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { writeEntry } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t013_search"
const OTHER_USER = "u_t013_search_other"
const T0 = "2026-12-20T10:00:00Z"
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

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: pm(1),
    kind: "method",
    scope: "global",
    status: "active",
    title: "占位标题",
    body: "占位正文",
    source: { type: "conversation", ref: "ses_secret_ref_t013_search" },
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
    stateOf: (sessionID: string) => {
      const raw = metadataBySession.get(sessionID)
      return raw?.["oh_personal_memory"]
    },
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
  readonly options: SearchOptions
}

async function makeHarness(overrides: Partial<SearchOptions> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "oh-pm-t013-search-"))
  tempDirs.push(root)
  const fake = makeSessionStore()
  const capture = captureLog()
  const sessionID = `ses_t013_search_${++sessionSeq}`
  const options: SearchOptions = {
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

describe("FR-030 T013 search 数据来源：仅资料 4 类 active 兼容条目", () => {
  test("只返回 memory/ 下 4 类 active；排除 rules/、停用、被替代、归档、待确认、其他用户", async () => {
    const h = await makeHarness()
    const keyword = "星河检索"
    await writeFixtures(h.root, [
      entry({ id: pm(1), kind: "experience", title: `${keyword}经验`, body: "资料正文一" }),
      entry({ id: pm(2), kind: "procedure", title: `${keyword}流程`, body: "资料正文二" }),
      entry({ id: pm(3), kind: "knowledge", title: `${keyword}知识`, body: "资料正文三" }),
      entry({ id: pm(4), kind: "method", title: `${keyword}方法`, body: "资料正文四" }),
      // 规则区（常驻类）
      entry({ id: pm(101), kind: "preference", title: `${keyword}偏好`, body: "规则正文" }),
      // 停用
      entry({ id: pm(102), kind: "method", status: "disabled", title: `${keyword}停用`, body: "停用正文" }),
      // 被替代（归档区）
      entry({ id: pm(103), kind: "method", status: "superseded", title: `${keyword}旧版`, body: "旧版正文" }),
      // 归档
      entry({ id: pm(104), kind: "knowledge", status: "archived", title: `${keyword}归档`, body: "归档正文" }),
    ])
    // 其他用户的资料条目
    await writeFixtures(
      h.root,
      [entry({ id: pm(201), kind: "method", title: `${keyword}他户`, body: "他户正文" })],
      OTHER_USER,
    )
    // 待确认提议（_inbox）
    const paths = personalMemoryPaths(h.root, USER_ID)
    await mkdir(paths.inbox, { recursive: true })
    await writeFile(
      join(paths.inbox, "pr_aaaaaaaaaaaa.json"),
      JSON.stringify({ title: `${keyword}待确认`, body: "待确认正文", state: "pending" }),
    )

    const result = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(result.ok).toBe(true)
    const response = result.response
    if (!response.ok || "unchanged" in response) throw new Error("期望普通搜索结果")
    expect(response.total).toBe(4)
    expect(response.returned).toBe(4)
    expect(response.items.map((item) => item.id)).toEqual([pm(1), pm(2), pm(3), pm(4)])
    expect(response.items.map((item) => item.kind)).toEqual([
      "experience",
      "procedure",
      "knowledge",
      "method",
    ])
    expect(result.output.includes(`${keyword}偏好`)).toBe(false)
    expect(result.output.includes(`${keyword}停用`)).toBe(false)
    expect(result.output.includes(`${keyword}旧版`)).toBe(false)
    expect(result.output.includes(`${keyword}归档`)).toBe(false)
    expect(result.output.includes(`${keyword}他户`)).toBe(false)
    expect(result.output.includes(`${keyword}待确认`)).toBe(false)
    expect(result.output.includes(pm(101))).toBe(false)
    expect(result.output.includes(pm(102))).toBe(false)
    expect(result.output.includes(pm(103))).toBe(false)
    expect(result.output.includes(pm(104))).toBe(false)
    expect(result.output.includes(pm(201))).toBe(false)
  })

  test("作用域兼容：global / scenario 命中当前标签 / project 命中当前项目；无项目只兼容 global", async () => {
    const h = await makeHarness()
    const keyword = "星河作用域"
    await writeFixtures(h.root, [
      entry({ id: pm(1), scope: "global", title: `${keyword}全局`, body: "一" }),
      entry({ id: pm(2), scope: "scenario:private", title: `${keyword}私有`, body: "二" }),
      entry({ id: pm(3), scope: "scenario:shared", title: `${keyword}共享`, body: "三" }),
      entry({ id: pm(4), scope: "project:proj_a", title: `${keyword}项目甲`, body: "四" }),
      entry({ id: pm(5), scope: "project:proj_b", title: `${keyword}项目乙`, body: "五" }),
    ])

    const idsFor = async (overrides: Partial<SearchOptions>): Promise<string[]> => {
      // 真实会话绑定固定项目上下文；这里按场景各用独立会话避免命中「结果未变」缓存
      const result = await Effect.runPromise(
        searchMemory(
          { query: keyword },
          {
            ...h.options,
            ...overrides,
            sessionID: `ses_t013_search_ctx_${++sessionSeq}`,
          },
        ),
      )
      const response = result.response
      if (!response.ok || "unchanged" in response) throw new Error("期望普通搜索结果")
      return response.items.map((item) => item.id).sort()
    }

    // 当前项目 proj_a，标签 private
    expect(
      await idsFor({ projectId: "proj_a", scenarioTags: ["private"], projectArchived: false }),
    ).toEqual([pm(1), pm(2), pm(4)].sort())
    // 当前项目 proj_a，标签 shared
    expect(
      await idsFor({ projectId: "proj_a", scenarioTags: ["shared"], projectArchived: false }),
    ).toEqual([pm(1), pm(3), pm(4)].sort())
    // 无当前项目：只兼容 global（即便给了 scenarioTags）
    expect(await idsFor({ projectId: null, scenarioTags: ["private"] })).toEqual([pm(1)])
    // 项目归档：project: 条目不兼容
    expect(
      await idsFor({ projectId: "proj_a", scenarioTags: ["private"], projectArchived: true }),
    ).toEqual([pm(1), pm(2)].sort())
    // 未显式给 scenarioTags 时经 scenarioTagsOf 注入读取
    const { scenarioTags: _omitted, ...withoutTags } = h.options
    const viaScenario = await Effect.runPromise(
      searchMemory(
        { query: keyword },
        {
          ...withoutTags,
          sessionID: `ses_t013_search_ctx_${++sessionSeq}`,
          projectId: "proj_a",
          scenario: {
            readProjectType: async () => "private",
            cache: new Map(),
            env: {},
          },
        },
      ),
    )
    const viaScenarioResponse = viaScenario.response
    if (!viaScenarioResponse.ok || "unchanged" in viaScenarioResponse) {
      throw new Error("期望普通搜索结果")
    }
    expect(viaScenarioResponse.items.map((item) => item.id).sort()).toEqual([pm(1), pm(2), pm(4)].sort())
  })
})

describe("FR-030 T013 search 匹配与排序", () => {
  test("关键词不区分大小写包含匹配；多词任一命中；命中数与标题命中优先排序", () => {
    const entries: Entry[] = [
      entry({ id: pm(1), title: "SQL 优化心法", body: "用 EXPLAIN 看计划" }),
      entry({ id: pm(2), title: "资金快筛方法", body: "按账户聚合" }),
      entry({ id: pm(3), title: "其他方法", body: "explain 写在这里" }),
    ]
    const ranked = matchSearchEntries(entries, "sql explain")
    expect(ranked.map((item) => item.id)).toEqual([pm(1), pm(3)])

    // ANY：两个词只命中一个也要返回
    const any = matchSearchEntries(entries, "资金 不存在的词")
    expect(any.map((item) => item.id)).toEqual([pm(2)])
    expect(matchSearchEntries(entries, "   ").length).toBe(0)
  })

  test("排序确定性：得分降序→标题命中优先→updated_at 降序→id 升序", () => {
    const entries: Entry[] = [
      entry({
        id: pm(1),
        title: "资金快筛方法",
        body: "无",
        updated_at: "2026-12-20T10:00:05Z",
      }),
      entry({
        id: pm(2),
        title: "普通经验",
        body: "资金快筛都包含",
        updated_at: "2026-12-20T10:00:04Z",
      }),
      entry({
        id: pm(3),
        title: "资金记录",
        body: "只看快筛",
        updated_at: "2026-12-20T10:00:02Z",
      }),
      entry({
        id: pm(4),
        title: "快筛",
        body: "资金",
        updated_at: "2026-12-20T10:00:03Z",
      }),
      entry({
        id: pm(5),
        title: "快筛方法",
        body: "资金",
        updated_at: "2026-12-20T10:00:01Z",
      }),
      entry({
        id: pm(6),
        title: "快筛方法",
        body: "资金",
        updated_at: "2026-12-20T10:00:01Z",
      }),
    ]
    expect(matchSearchEntries(entries, "资金 快筛").map((item) => item.id)).toEqual([
      pm(1),
      pm(4),
      pm(3),
      pm(5),
      pm(6),
      pm(2),
    ])
  })

  test("K 默认 5、硬上限 10；选择结果保持排序前缀", () => {
    const entries: Entry[] = Array.from({ length: 12 }, (_, index) =>
      entry({
        id: pm(index + 1),
        title: "检索词条目",
        body: "正文",
        updated_at: `2026-12-20T10:00:${String(index + 1).padStart(2, "0")}Z`,
      }),
    )
    expect(resolveSearchK()).toBe(5)
    expect(resolveSearchK(3)).toBe(3)
    expect(resolveSearchK(10)).toBe(10)
    expect(resolveSearchK(99)).toBe(10)
    expect(resolveSearchK(0)).toBe(1)

    const descendingIds = entries.map((item) => item.id).reverse()

    const defaultTop = selectSearchEntries(entries, "检索词")
    expect(defaultTop.total).toBe(12)
    expect(defaultTop.entries.map((item) => item.id)).toEqual(descendingIds.slice(0, 5))

    const customTop = selectSearchEntries(entries, "检索词", 3)
    expect(customTop.total).toBe(12)
    expect(customTop.entries.map((item) => item.id)).toEqual(descendingIds.slice(0, 3))

    const cappedTop = selectSearchEntries(entries, "检索词", 99)
    expect(cappedTop.total).toBe(12)
    expect(cappedTop.entries.length).toBe(10)
    expect(cappedTop.entries.map((item) => item.id)).toEqual(descendingIds.slice(0, 10))
  })

  test("searchMemory 默认返回 top 5 且 total 为命中总数", async () => {
    const h = await makeHarness()
    await writeFixtures(
      h.root,
      Array.from({ length: 12 }, (_, index) =>
        entry({
          id: pm(index + 1),
          title: "批量条目",
          body: "正文",
          updated_at: `2026-12-20T10:00:${String(index + 1).padStart(2, "0")}Z`,
        }),
      ),
    )
    const result = await Effect.runPromise(searchMemory({ query: "批量条目" }, h.options))
    const response = result.response
    if (!response.ok || "unchanged" in response) throw new Error("期望普通搜索结果")
    expect(response.total).toBe(12)
    expect(response.returned).toBe(5)
    expect(response.items.length).toBe(5)
    expect(response.items.map((item) => item.id)).toEqual([12, 11, 10, 9, 8].map(pm))
  })

  test("摘要 ≤150 字：未超原样返回，超出取开头 149 字加「…」且不劈开代理对", async () => {
    expect(summaryOf("短正文")).toBe("短正文")
    const exact = "甲".repeat(150)
    expect(summaryOf(exact)).toBe(exact)
    expect(charLength(summaryOf(exact))).toBe(150)

    const long = "乙".repeat(200)
    const cut = summaryOf(long)
    expect(charLength(cut)).toBe(150)
    expect(cut).toBe(`${"乙".repeat(149)}…`)

    const emoji = summaryOf("😀".repeat(200))
    expect(charLength(emoji)).toBe(150)
    expect(emoji).toBe(`${"😀".repeat(149)}…`)

    const h = await makeHarness()
    await writeFixtures(h.root, [
      entry({ id: pm(1), title: "摘要边界", body: "甲".repeat(150) }),
      entry({ id: pm(2), title: "摘要边界", body: "乙".repeat(200) }),
    ])
    const result = await Effect.runPromise(searchMemory({ query: "摘要边界" }, h.options))
    const response = result.response
    if (!response.ok || "unchanged" in response) throw new Error("期望普通搜索结果")
    const item1 = response.items.find((item) => item.id === pm(1))
    const item2 = response.items.find((item) => item.id === pm(2))
    expect(item1?.summary).toBe("甲".repeat(150))
    expect(item2?.summary).toBe(`${"乙".repeat(149)}…`)
    expect(response.items.every((item) => charLength(item.summary) <= 150)).toBe(true)
  })

  test("输出字段白名单：仅 id/title/kind/scope/summary/updated_at，不含 source/ref/confidence", async () => {
    const h = await makeHarness()
    await writeFixtures(h.root, [
      entry({
        id: pm(1),
        kind: "procedure",
        scope: "global",
        title: "字段白名单",
        body: "正文不泄密",
        source: { type: "conversation", ref: "ses_secret_ref_t013_fields" },
        confidence: "INFERRED",
        updated_at: "2026-12-20T10:11:12Z",
      }),
    ])
    const result = await Effect.runPromise(searchMemory({ query: "字段白名单" }, h.options))
    const parsed = JSON.parse(result.output) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(["items", "ok", "query", "returned", "total", "truncated"])
    const items = parsed["items"] as Array<Record<string, unknown>>
    expect(items.length).toBe(1)
    const item = items[0]!
    expect(Object.keys(item).sort()).toEqual(["id", "kind", "scope", "summary", "title", "updated_at"])
    expect(item["id"]).toBe(pm(1))
    expect(item["title"]).toBe("字段白名单")
    expect(item["kind"]).toBe("procedure")
    expect(item["scope"]).toBe("global")
    expect(item["summary"]).toBe("正文不泄密")
    expect(item["updated_at"]).toBe("2026-12-20T10:11:12Z")
    expect(result.output.includes("ses_secret_ref_t013_fields")).toBe(false)
    expect(result.output.includes("source")).toBe(false)
    expect(result.output.includes("confidence")).toBe(false)
    expect(result.output.includes("created_at")).toBe(false)
  })

  test("入参校验：query 去空白 1–200 字，kind 仅资料 4 类，scope 必须合法", async () => {
    const h = await makeHarness()
    for (const query of ["", "   ", "\n\t ", "字".repeat(201)]) {
      const result = await Effect.runPromise(searchMemory({ query }, h.options))
      expect(result.ok).toBe(false)
      expect(result.response.ok).toBe(false)
      if (result.response.ok) throw new Error("期望 bad_request")
      expect(result.response.code).toBe("bad_request")
      expect(result.response.message).toBe(SEARCH_BAD_REQUEST_MESSAGE)
    }
    for (const kind of ["iron_rule", "experiencex", ""]) {
      const result = await Effect.runPromise(searchMemory({ query: "合法查询词", kind }, h.options))
      expect(result.ok).toBe(false)
      if (result.response.ok) throw new Error("期望 bad_request")
      expect(result.response.code).toBe("bad_request")
    }
    for (const scope of ["bogus", "scenario:unknown", "project:", "project:../escape"]) {
      const result = await Effect.runPromise(searchMemory({ query: "合法查询词", scope }, h.options))
      expect(result.ok).toBe(false)
      if (result.response.ok) throw new Error("期望 bad_request")
      expect(result.response.code).toBe("bad_request")
    }

    // 边界合法值：200 字 query、合法 kind/scope 不报 bad_request（空结果）
    const edge = await Effect.runPromise(
      searchMemory(
        { query: "字".repeat(200), kind: "method", scope: "global" },
        { ...h.options },
      ),
    )
    expect(edge.ok).toBe(true)
    const response = edge.response
    if (!response.ok || "unchanged" in response) throw new Error("期望空结果")
    expect(response.total).toBe(0)
  })
})

describe("FR-030 T013 search 返回总长 ≤1000 与空结果", () => {
  test("超出 1000 字从尾部整条截断：保持排序前缀、每条完整、附 total/truncated", async () => {
    const h = await makeHarness()
    const keyword = "长摘要检索"
    await writeFixtures(
      h.root,
      Array.from({ length: 5 }, (_, index) =>
        entry({
          id: pm(index + 1),
          title: keyword,
          body: "长".repeat(200),
          updated_at: `2026-12-20T10:00:0${index + 1}Z`,
        }),
      ),
    )
    const result = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(result.ok).toBe(true)
    expect(charLength(result.output)).toBeLessThanOrEqual(1000)
    const parsed = JSON.parse(result.output) as {
      ok: boolean
      query: string
      total: number
      returned: number
      truncated: boolean
      items: Array<Record<string, unknown>>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.query).toBe(keyword)
    expect(parsed.total).toBe(5)
    expect(parsed.truncated).toBe(true)
    expect(parsed.items.length).toBe(3)
    expect(parsed.returned).toBe(3)
    expect(parsed.items.map((item) => item["id"])).toEqual([pm(5), pm(4), pm(3)])
    for (const item of parsed.items) {
      expect(Object.keys(item).sort()).toEqual(["id", "kind", "scope", "summary", "title", "updated_at"])
      expect(item["summary"]).toBe(`${"长".repeat(149)}…`)
      expect(charLength(item["summary"] as string)).toBe(150)
    }
    expect(parsed.returned).toBe(parsed.items.length)
    expect(result.truncated).toBe(false)
  })

  test("空结果固定形状 0 条不泄密，仍计字符数；重复同条件返回结果未变+空 ids", async () => {
    const h = await makeHarness()
    await writeFixtures(h.root, [
      entry({ id: pm(1), kind: "iron_rule", title: "秘密规则星河", body: "不得泄密" }),
    ])
    const query = "完全不命中的查询词"
    const first = await Effect.runPromise(searchMemory({ query }, h.options))
    expect(first.ok).toBe(true)
    expect(first.output).toBe(JSON.stringify({ ok: true, total: 0, returned: 0, items: [] }))
    expect(first.response).toEqual({ ok: true, total: 0, returned: 0, items: [] })
    expect(first.output.includes("秘密规则星河")).toBe(false)
    expect(first.output.includes("不得泄密")).toBe(false)
    expect(first.output.includes(pm(1))).toBe(false)
    expect(first.chars).toBe(charLength(first.output))
    expect(first.used).toBe(charLength(first.output))
    const state1 = readPersonalMemorySessionMetadata(h.fake.metadataOf(h.sessionID)).state
    expect(state1.searchBudgetChars).toBe(charLength(first.output))
    expect(state1.lastSearchCache !== null).toBe(true)
    expect(state1.lastSearchCache?.ids).toEqual([])

    const second = await Effect.runPromise(searchMemory({ query }, h.options))
    expect(second.ok).toBe(true)
    const unchanged = second.response
    if (!unchanged.ok || !("unchanged" in unchanged)) throw new Error("期望结果未变响应")
    expect(unchanged.unchanged).toBe(true)
    expect(unchanged.message).toBe(SEARCH_UNCHANGED_MESSAGE)
    expect(unchanged.ids).toEqual([])
    expect(Object.keys(JSON.parse(second.output)).sort()).toEqual(["ids", "message", "ok", "unchanged"])
    expect(second.used).toBe(first.used + charLength(second.output))
  })
})

describe("FR-030 T013 search 同会话未变检测与索引版本", () => {
  test("同会话同 query/kind/scope 且版本未变 → 结果未变，见前次 + ids；变体/换会话重新返回", async () => {
    const h = await makeHarness()
    const keyword = "差异缓存词"
    await writeFixtures(h.root, [
      entry({ id: pm(1), kind: "method", scope: "global", title: keyword, body: "方法正文" }),
      entry({ id: pm(2), kind: "knowledge", scope: "global", title: keyword, body: "知识正文" }),
      entry({ id: pm(3), kind: "method", scope: "project:proj_a", title: keyword, body: "项目正文" }),
    ])

    const first = await Effect.runPromise(
      searchMemory({ query: keyword, kind: "method", scope: "global" }, h.options),
    )
    const firstResponse = first.response
    if (!firstResponse.ok || "unchanged" in firstResponse) throw new Error("期望普通搜索结果")
    expect(firstResponse.items.map((item) => item.id)).toEqual([pm(1)])

    const second = await Effect.runPromise(
      searchMemory({ query: keyword, kind: "method", scope: "global" }, h.options),
    )
    const secondResponse = second.response
    if (!secondResponse.ok || !("unchanged" in secondResponse)) throw new Error("期望结果未变响应")
    expect(secondResponse).toEqual({
      ok: true,
      unchanged: true,
      message: "结果未变，见前次",
      ids: [pm(1)],
    })
    expect(second.output.includes("方法正文")).toBe(false)
    expect(Object.keys(JSON.parse(second.output)).sort()).toEqual(["ids", "message", "ok", "unchanged"])
    expect(second.truncated).toBe(false)
    expect(second.used).toBe(first.used + charLength(second.output))

    // kind 不同 → 正常重新搜索
    const differentKind = await Effect.runPromise(
      searchMemory({ query: keyword, kind: "knowledge", scope: "global" }, h.options),
    )
    const differentKindResponse = differentKind.response
    if (!differentKindResponse.ok || "unchanged" in differentKindResponse) {
      throw new Error("期望普通搜索结果")
    }
    expect(differentKindResponse.items.map((item) => item.id)).toEqual([pm(2)])

    // scope 不同 → 正常重新搜索（当前项目 proj_a）
    const differentScope = await Effect.runPromise(
      searchMemory(
        { query: keyword, kind: "method", scope: "project:proj_a" },
        { ...h.options, projectId: "proj_a", scenarioTags: [] },
      ),
    )
    const differentScopeResponse = differentScope.response
    if (!differentScopeResponse.ok || "unchanged" in differentScopeResponse) {
      throw new Error("期望普通搜索结果")
    }
    expect(differentScopeResponse.items.map((item) => item.id)).toEqual([pm(3)])

    // 换会话 → 正常重新搜索
    const otherSession = await Effect.runPromise(
      searchMemory({ query: keyword, kind: "method", scope: "global" }, {
        ...h.options,
        sessionID: "ses_t013_search_other_session",
      }),
    )
    const otherSessionResponse = otherSession.response
    if (!otherSessionResponse.ok || "unchanged" in otherSessionResponse) {
      throw new Error("期望普通搜索结果")
    }
    expect(otherSessionResponse.items.map((item) => item.id)).toEqual([pm(1)])
  })

  test("索引版本变化后重新正常返回并更新缓存", async () => {
    const h = await makeHarness()
    const keyword = "版本变化词"
    await writeFixtures(h.root, [
      entry({ id: pm(1), title: keyword, body: "首条正文", updated_at: "2026-12-20T10:00:01Z" }),
    ])
    const first = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    const firstResponse = first.response
    if (!firstResponse.ok || "unchanged" in firstResponse) throw new Error("期望普通搜索结果")
    expect(firstResponse.items.map((item) => item.id)).toEqual([pm(1)])

    const second = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    if (!second.response.ok || !("unchanged" in second.response)) throw new Error("期望结果未变响应")
    expect(second.response.ids).toEqual([pm(1)])

    // 新增匹配条目并重建索引（version +1）
    const written = await writeEntry(
      h.root,
      USER_ID,
      entry({ id: pm(2), title: keyword, body: "第二条正文", updated_at: "2026-12-20T10:00:02Z" }),
      { expectedUpdatedAt: null },
    )
    expect(written.ok).toBe(true)
    const rebuilt = await rebuildIndex(h.root, USER_ID, { now: () => new Date("2026-12-20T10:00:03Z") })
    expect(rebuilt.ok).toBe(true)

    const third = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    const thirdResponse = third.response
    if (!thirdResponse.ok || "unchanged" in thirdResponse) throw new Error("期望版本变化后重新返回")
    expect(thirdResponse.total).toBe(2)
    expect(thirdResponse.items.map((item) => item.id)).toEqual([pm(2), pm(1)])

    const fourth = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    if (!fourth.response.ok || !("unchanged" in fourth.response)) throw new Error("期望结果未变响应")
    expect(fourth.response.ids).toEqual([pm(2), pm(1)])
  })
})

describe("FR-030 T013 search 预算截断与耗尽", () => {
  test("预算剩余不足整份响应时按整条收缩、拼预算说明≤remaining、截断即耗尽", async () => {
    const budget = 400
    const h = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: String(budget) } })
    const keyword = "预算检索"
    await writeFixtures(
      h.root,
      Array.from({ length: 5 }, (_, index) =>
        entry({
          id: pm(index + 1),
          title: keyword,
          body: "正文",
          updated_at: `2026-12-20T10:00:0${index + 1}Z`,
        }),
      ),
    )
    const result = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.output.endsWith(BUDGET_TRUNCATED_NOTE)).toBe(true)
    expect(charLength(result.output)).toBeLessThanOrEqual(budget)
    expect(result.chars).toBe(charLength(result.output))
    expect(result.used).toBe(budget)
    expect(result.budget).toBe(budget)
    const parsed = JSON.parse(result.output.slice(0, -BUDGET_TRUNCATED_NOTE.length)) as {
      ok: boolean
      total: number
      returned: number
      truncated: boolean
      items: Array<{ id: string }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.total).toBe(5)
    expect(parsed.truncated).toBe(true)
    expect(parsed.items.length).toBe(2)
    expect(parsed.returned).toBe(2)
    expect(parsed.items.map((item) => item.id)).toEqual([pm(5), pm(4)])
    expect(readPersonalMemorySessionMetadata(h.fake.metadataOf(h.sessionID)).state.searchBudgetChars).toBe(
      budget,
    )
    const cache = readPersonalMemorySessionMetadata(h.fake.metadataOf(h.sessionID)).state.lastSearchCache
    expect(cache?.ids).toEqual([pm(5), pm(4)])

    // 截断即耗尽：之后调用立即 budget_exhausted，不返回正文不增计数
    const next = await Effect.runPromise(searchMemory({ query: "另一个查询词" }, h.options))
    expect(next.ok).toBe(false)
    expect(next.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    const nextParsed = JSON.parse(next.output) as { ok: boolean; code: string; message: string }
    expect(nextParsed.ok).toBe(false)
    expect(nextParsed.code).toBe(BUDGET_EXHAUSTED_CODE)
    expect(nextParsed.message).toBe(BUDGET_EXHAUSTED_MESSAGE)
    expect(next.chars).toBe(0)
    expect(next.used).toBe(budget)
    expect(next.output.includes("正文")).toBe(false)
    expect(readPersonalMemorySessionMetadata(h.fake.metadataOf(h.sessionID)).state.searchBudgetChars).toBe(
      budget,
    )
  })

  test("预算连一条完整条目加说明都放不下 → 直接 budget_exhausted，不返回正文不增计数", async () => {
    const h = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: "60" } })
    const keyword = "预算过小词"
    await writeFixtures(h.root, [
      entry({ id: pm(1), title: keyword, body: "机密预算正文" }),
    ])
    const result = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(result.ok).toBe(false)
    expect(result.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(result.chars).toBe(0)
    expect(result.used).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.output.includes("机密预算正文")).toBe(false)
    expect(result.output.includes(keyword)).toBe(false)
    expect(readPersonalMemorySessionMetadata(h.fake.metadataOf(h.sessionID)).state.searchBudgetChars).toBe(0)
  })

  test("1000 字上限与会话余量叠加：先整条截到 1000 内，再按剩余预算整条收缩", async () => {
    const budget = 700
    const h = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: String(budget) } })
    const keyword = "长摘要检索"
    await writeFixtures(
      h.root,
      Array.from({ length: 5 }, (_, index) =>
        entry({
          id: pm(index + 1),
          title: keyword,
          body: "长".repeat(200),
          updated_at: `2026-12-20T10:00:0${index + 1}Z`,
        }),
      ),
    )
    const result = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.output.endsWith(BUDGET_TRUNCATED_NOTE)).toBe(true)
    expect(charLength(result.output)).toBeLessThanOrEqual(budget)
    expect(result.used).toBe(budget)
    const parsed = JSON.parse(result.output.slice(0, -BUDGET_TRUNCATED_NOTE.length)) as {
      ok: boolean
      total: number
      returned: number
      truncated: boolean
      items: Array<{ id: string }>
    }
    expect(parsed.total).toBe(5)
    expect(parsed.truncated).toBe(true)
    expect(parsed.items.length).toBe(2)
    expect(parsed.returned).toBe(2)
    expect(parsed.items.map((item) => item.id)).toEqual([pm(5), pm(4)])
  })

  test("日志只含固定字段：不泄露正文/标题/来源/查询词，记录返回字符数与 budget_exhausted", async () => {
    const h = await makeHarness()
    const keyword = "日志安全词"
    const bodySecret = "日志不得出现的正文"
    const refSecret = "ses_secret_ref_log_t013"
    await writeFixtures(h.root, [
      entry({
        id: pm(1),
        title: keyword,
        body: bodySecret,
        source: { type: "conversation", ref: refSecret },
      }),
    ])
    const first = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(first.ok).toBe(true)
    const firstLog = h.capture.calls.find((call) => call.message === SEARCH_COMPLETED_LOG_MESSAGE)
    expect(firstLog !== undefined).toBe(true)
    expect(firstLog?.details).toEqual({
      session_id: h.sessionID,
      returned_chars: first.chars,
      returned_count: 1,
      unchanged: false,
      truncated: false,
      budget_exhausted: false,
    })

    const second = await Effect.runPromise(searchMemory({ query: keyword }, h.options))
    expect(second.ok).toBe(true)
    const logsAfterSecond = h.capture.calls.filter((call) => call.message === SEARCH_COMPLETED_LOG_MESSAGE)
    const secondLog = logsAfterSecond[logsAfterSecond.length - 1]
    expect(secondLog?.details).toEqual({
      session_id: h.sessionID,
      returned_chars: second.chars,
      returned_count: 1,
      unchanged: true,
      truncated: false,
      budget_exhausted: false,
    })

    const serializedLogs = JSON.stringify(h.capture.calls)
    expect(serializedLogs.includes(bodySecret)).toBe(false)
    expect(serializedLogs.includes(keyword)).toBe(false)
    expect(serializedLogs.includes(refSecret)).toBe(false)
    expect(serializedLogs.includes("source")).toBe(false)

    // 预算耗尽时固定字段记录 budget_exhausted=true
    const small = await makeHarness({ env: { [ENV.SESSION_SEARCH_BUDGET]: "60" } })
    await writeFixtures(small.root, [entry({ id: pm(1), title: keyword, body: bodySecret })])
    const exhausted = await Effect.runPromise(searchMemory({ query: keyword }, small.options))
    expect(exhausted.ok).toBe(false)
    const exhaustedLog = small.capture.calls.find((call) => call.message === SEARCH_COMPLETED_LOG_MESSAGE)
    expect(exhaustedLog?.details).toEqual({
      session_id: small.sessionID,
      returned_chars: 0,
      returned_count: 0,
      unchanged: false,
      truncated: false,
      budget_exhausted: true,
    })
    const smallSerialized = JSON.stringify(small.capture.calls)
    expect(smallSerialized.includes(bodySecret)).toBe(false)
    expect(smallSerialized.includes(keyword)).toBe(false)
  })
})
