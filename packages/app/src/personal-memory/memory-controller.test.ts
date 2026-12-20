/**
 * 027 · 个人记忆控制器单测（T009b / C-API-1..3 / C-UI-9）。
 *
 * 用注入的 `send` 替身驱动真实 `createMemoryApi`（不触网络），钉住：
 * - 首载并行拉概览与条目，任一读失败 → read_failed，计数/用量不显示 0（C-UI-9）；
 * - 分段/类别筛选；
 * - 新增被拒显示服务端错误（含预算超限原文）并保留原数据；成功刷新并重挂表单；
 * - 编辑/更正/改作用域先取详情，再带 expected_updated_at 提交并刷新；
 * - 停用/启用/删除/恢复调用对应端点并刷新，拒绝时显示错误、不刷新。
 *
 * 断言纪律：文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）；不写静默 catch（`#006-28`）。
 */

import { describe, expect, test } from "bun:test"
import type { MemoryEntryCard, MemoryFetch } from "./memory-api"
import { createMemoryController, memoryScopeOptionsFor } from "./memory-controller"
import type { MemoryFormValues } from "./memory-form"

const 概览响应 = (over: Record<string, unknown> = {}) => ({
  ok: true,
  state: "ok",
  usage: {
    rules_chars: 1200,
    rules_count: 12,
    rules_budget_chars: 1500,
    rules_budget_count: 30,
    truncated_count: 2,
    scope_distribution: { global: 8, scenario: 3, project: 1 },
  },
  pending_count: 5,
  deferred_count: 1,
  conflict_open_count: 2,
  duplicate_title_count: 4,
  overdue_review_count: 1,
  first_remember_explained: false,
  search_budget: { limit: 6000 },
  ...over,
})

const 卡片响应 = (over: Record<string, unknown> = {}) => ({
  id: "pm_1",
  kind: "iron_rule",
  kind_label: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  excerpt: "引用金额时写明来源文件与页码。",
  updated_at: "2026-12-20T10:00:00.000Z",
  review_at: null,
  overdue: false,
  source_type: "conversation",
  source_label: "来自会话『周例会』· 2026-12-20",
  usage_count: 3,
  loaded: true,
  supersedes: null,
  superseded_by: null,
  ...over,
})

const 详情响应 = (over: Record<string, unknown> = {}) => ({
  id: "pm_1",
  kind: "iron_rule",
  kind_label: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  body: "引用金额时写明来源文件与页码。",
  source: { type: "conversation", label: "来自会话『周例会』· 2026-12-20" },
  confirmed_at: "2026-12-20T10:00:00.000Z",
  created_at: "2026-12-20T09:00:00.000Z",
  updated_at: "2026-12-20T10:00:00.000Z",
  review_at: null,
  supersedes: null,
  superseded_by: null,
  confidence: "CONFIRMED",
  usage_count: 3,
  archive_meta: null,
  ...over,
})

const 列表响应 = (entries: readonly unknown[], over: Record<string, unknown> = {}) => ({
  ok: true,
  entries,
  total: entries.length,
  ...over,
})

const 预算超限 = {
  ok: false,
  code: "rules_budget_exceeded",
  error: "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许",
  usage: {
    rules_chars: 1500,
    rules_count: 30,
    rules_budget_chars: 1500,
    rules_budget_count: 30,
    rules_truncated_count: 0,
  },
}

const 卡片 = (over: Partial<MemoryEntryCard> = {}): MemoryEntryCard => ({
  id: "pm_1",
  kind: "iron_rule",
  kindLabel: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  excerpt: "引用金额时写明来源文件与页码。",
  updatedAt: "2026-12-20T10:00:00.000Z",
  reviewAt: null,
  overdue: false,
  sourceType: "conversation",
  sourceLabel: "来自会话『周例会』· 2026-12-20",
  usageCount: 3,
  loaded: true,
  supersedes: null,
  supersededBy: null,
  ...over,
})

const 新增值: MemoryFormValues = {
  kind: "preference",
  scope: "global",
  title: "结论先行",
  body: "先给结论，再给依据。",
  reviewAt: null,
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

interface 请求记录 {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

type 应答器 = (记录: 请求记录, 序号: number) => Response | Promise<Response>

function 造替身(应答: 应答器) {
  const calls: 请求记录[] = []
  const send: MemoryFetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    const 记录: 请求记录 = { url: input, method: init?.method ?? "GET", body }
    calls.push(记录)
    return 应答(记录, calls.length)
  }
  return { send, calls }
}

const 调用数 = (calls: readonly 请求记录[], url: string, method = "GET") =>
  calls.filter((call) => call.url === url && call.method === method).length

const 取条目 = (calls: readonly 请求记录[], url: string, method: string) =>
  calls.filter((call) => call.url === url && call.method === method)

describe("memory-controller 首载与派生", () => {
  test("首载并行拉 overview + entries（includeTruncated），推导计数 / 用量 / 合并建议", async () => {
    const { send, calls } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(
          列表响应([
            卡片响应(),
            卡片响应({ id: "pm_2", kind: "experience", kind_label: "经验", title: "先列提纲" }),
            卡片响应({ id: "pm_3", kind: "experience", kind_label: "经验", title: "样本要脱敏" }),
          ]),
        )
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    expect(c.loadState()).toBe("loading")

    await c.load()

    expect(c.loadState()).toBe("ok")
    expect(c.readFailed()).toBe(false)
    expect(c.overview()?.pendingCount).toBe(5)
    expect(c.entries().map((entry) => entry.id)).toEqual(["pm_1", "pm_2", "pm_3"])
    expect(c.counts()).toEqual({ pending: 5, kinds: { iron_rule: 1, experience: 2 } })
    expect(c.usage()).toEqual({
      rulesChars: 1200,
      rulesCount: 12,
      rulesBudgetChars: 1500,
      rulesBudgetCount: 30,
      truncatedCount: 2,
      scopeDistribution: { global: 8, scenario: 3, project: 1 },
    })
    expect(c.mergeSuggestionCount()).toBe(4)
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_1"])
    expect(c.scopeOptions()).toEqual([{ value: "global", label: "全局（所有项目）" }])
    expect(calls.map((call) => call.url).sort()).toEqual([
      "/openhive/personal-memory/entries?include_truncated=true",
      "/openhive/personal-memory/overview",
    ])
  })

  test("空记忆：ok 且真实为 0；counts 有值但不是读取失败", async () => {
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") {
        return json(
          概览响应({
            state: "empty",
            pending_count: 0,
            duplicate_title_count: 0,
            usage: {
              rules_chars: 0,
              rules_count: 0,
              rules_budget_chars: 1500,
              rules_budget_count: 30,
              truncated_count: 0,
              scope_distribution: { global: 0, scenario: 0, project: 0 },
            },
          }),
        )
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([]))
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    expect(c.loadState()).toBe("ok")
    expect(c.readFailed()).toBe(false)
    expect(c.overview()?.state).toBe("empty")
    expect(c.entries()).toEqual([])
    expect(c.counts()).toEqual({ pending: 0, kinds: {} })
    expect(c.usage()?.rulesChars).toBe(0)
    expect(c.mergeSuggestionCount()).toBe(0)
  })

  test("带当前项目：overview 带 project 查询参数，作用域选项含当前项目", async () => {
    const { send, calls } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview?project=p-77") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send, project: () => "p-77" })
    await c.load()

    expect(c.loadState()).toBe("ok")
    expect(calls.some((call) => call.url === "/openhive/personal-memory/overview?project=p-77")).toBe(
      true,
    )
    expect(c.scopeOptions()).toEqual([
      { value: "global", label: "全局（所有项目）" },
      { value: "project:p-77", label: "具体项目" },
    ])
  })
})

describe("memory-controller 读取失败（C-UI-9）", () => {
  test("overview 500：仍并行发出 entries 请求；read_failed 且 counts / usage 为 undefined（不是 0）", async () => {
    const { send, calls } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") {
        return json({ ok: false, code: "read_failed", error: "读取失败" }, 500)
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    expect(c.loadState()).toBe("read_failed")
    expect(c.readFailed()).toBe(true)
    expect(c.overview() === undefined).toBe(true)
    expect(c.entries()).toEqual([])
    expect(c.counts() === undefined).toBe(true)
    expect(c.usage() === undefined).toBe(true)
    expect(c.mergeSuggestionCount()).toBe(0)
    expect(calls.length).toBe(2)
  })

  test("entries 401：read_failed，不把概览里的 0 当成真实数据显示", async () => {
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") {
        return json(概览响应({ pending_count: 0 }))
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json({ ok: false, code: "unauthenticated" }, 401)
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    expect(c.loadState()).toBe("read_failed")
    expect(c.readFailed()).toBe(true)
    expect(c.overview() === undefined).toBe(true)
    expect(c.counts() === undefined).toBe(true)
    expect(c.usage() === undefined).toBe(true)
  })

  test("网络抛错：read_failed 且不显示 0", async () => {
    const { send } = 造替身(() => {
      throw new Error("断网")
    })
    const c = createMemoryController({ send })
    await c.load()

    expect(c.loadState()).toBe("read_failed")
    expect(c.readFailed()).toBe(true)
    expect(c.counts() === undefined).toBe(true)
    expect(c.usage() === undefined).toBe(true)
    expect(c.entries()).toEqual([])
  })

  test("成功后再刷新失败：回落 read_failed 并清空旧数据（不把旧数据装成成功）", async () => {
    let 第几次 = 0
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") {
        第几次 += 1
        if (第几次 > 1) return json({ ok: false, code: "read_failed", error: "读取失败" }, 500)
        return json(概览响应())
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    expect(c.loadState()).toBe("ok")

    const ok = await c.refresh()

    expect(ok).toBe(false)
    expect(c.loadState()).toBe("read_failed")
    expect(c.readFailed()).toBe(true)
    expect(c.overview() === undefined).toBe(true)
    expect(c.entries()).toEqual([])
    expect(c.counts() === undefined).toBe(true)
    expect(c.usage() === undefined).toBe(true)
  })
})

describe("memory-controller 分段与类别筛选", () => {
  async function 载入四类() {
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应({ pending_count: 2 }))
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(
          列表响应([
            卡片响应({ id: "pm_rule", kind: "iron_rule", kind_label: "铁律", title: "铁律一" }),
            卡片响应({ id: "pm_pref", kind: "preference", kind_label: "我的偏好", title: "偏好一" }),
            卡片响应({ id: "pm_exp", kind: "experience", kind_label: "经验", title: "经验一" }),
            卡片响应({ id: "pm_know", kind: "knowledge", kind_label: "知识", title: "知识一" }),
          ]),
        )
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    return c
  }

  test("默认规矩类；切资料类；选类别同步分段；待确认不崩；足迹置空", async () => {
    const c = await 载入四类()

    expect(c.segment()).toBe("rules")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_rule", "pm_pref"])
    // counts 是所有已载条目的分类计数，不随分段变化
    expect(c.counts()?.kinds).toEqual({ iron_rule: 1, preference: 1, experience: 1, knowledge: 1 })

    c.setSegment("memory")
    expect(c.segment()).toBe("memory")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_exp", "pm_know"])

    c.selectSection("iron_rule")
    expect(c.segment()).toBe("rules")
    expect(c.activeSection()).toBe("iron_rule")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_rule"])

    c.selectSection("knowledge")
    expect(c.segment()).toBe("memory")
    expect(c.activeSection()).toBe("knowledge")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_know"])

    // 待确认区由 T017 接手：此处只记录选中，不崩、不丢当前资料筛选。
    c.setSegment("memory")
    c.selectSection("pending")
    expect(c.activeSection()).toBe("pending")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_exp", "pm_know"])

    // 足迹分段由 T017 接手：不崩、列表为空。
    c.setSegment("footprint")
    expect(c.activeSection() === undefined).toBe(true)
    expect(c.visibleEntries()).toEqual([])

    c.setSegment("rules")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_rule", "pm_pref"])
  })

  test("作用域选项提取成唯一出处：无项目仅全局，有项目追加当前项目（#002-06）", () => {
    expect(memoryScopeOptionsFor()).toEqual([{ value: "global", label: "全局（所有项目）" }])
    expect(memoryScopeOptionsFor("")).toEqual([{ value: "global", label: "全局（所有项目）" }])
    expect(memoryScopeOptionsFor("p-77")).toEqual([
      { value: "global", label: "全局（所有项目）" },
      { value: "project:p-77", label: "具体项目" },
    ])
  })

  test("requestFocusEntry：加载后定位条目的分段+类别并高亮；切换分段/类别/动作清焦点", async () => {
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(
          列表响应([
            卡片响应({ id: "pm_rule", kind: "iron_rule", kind_label: "铁律", title: "铁律一" }),
            卡片响应({ id: "pm_exp", kind: "experience", kind_label: "经验", title: "经验一" }),
            卡片响应({ id: "pm_know", kind: "knowledge", kind_label: "知识", title: "知识一" }),
          ]),
        )
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    c.requestFocusEntry("pm_exp")
    await c.load()

    expect(c.segment()).toBe("memory")
    expect(c.activeSection()).toBe("experience")
    expect(c.highlightedEntryId()).toBe("pm_exp")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_exp"])

    c.setSegment("rules")
    expect(c.highlightedEntryId() === null).toBe(true)

    c.requestFocusEntry("pm_know")
    expect(c.segment()).toBe("memory")
    expect(c.activeSection()).toBe("knowledge")
    expect(c.highlightedEntryId()).toBe("pm_know")
    expect(c.visibleEntries().map((entry) => entry.id)).toEqual(["pm_know"])

    c.requestAdd()
    expect(c.highlightedEntryId() === null).toBe(true)
  })

  test("requestFocusEntry 目标不在条目中：刷新后清掉焦点，不残留高亮", async () => {
    const { send } = 造替身(({ url }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    c.requestFocusEntry("pm_missing")
    await c.load()
    expect(c.highlightedEntryId() === null).toBe(true)
    expect(c.activeSection() === undefined).toBe(true)

    c.requestFocusEntry("pm_missing_again")
    await c.refresh()
    expect(c.highlightedEntryId() === null).toBe(true)
  })
})

describe("memory-controller 新增", () => {
  test("新增被拒（409 预算超限）：显示服务端原文、保留原数据、不刷新、不重挂表单", async () => {
    const { send, calls } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (url === "/openhive/personal-memory/entries" && method === "POST") {
        return json(预算超限, 409)
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    const 原条目 = c.entries()
    const 原概览 = c.overview()

    const 提交 = c.saveAdd(新增值)
    expect(c.saving()).toBe(true)
    expect(c.saveError() === null).toBe(true)
    await 提交

    expect(c.saving()).toBe(false)
    expect(c.saveError()).toBe(
      "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许",
    )
    expect(c.entries()).toEqual(原条目)
    expect(c.overview()).toEqual(原概览)
    expect(c.centerKey()).toBe(1)
    expect(calls.filter((call) => call.url === "/openhive/personal-memory/entries").length).toBe(1)
    expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(1)
  })

  test("新增成功：POST 正确请求体 → 刷新 overview + entries，清错误并重挂表单（centerKey 递增）", async () => {
    let 条目集 = [卡片响应()]
    let 概览次数 = 0
    let 第几次新增 = 0
    const { send, calls } = 造替身(({ url, method, body }) => {
      if (url === "/openhive/personal-memory/overview") {
        概览次数 += 1
        return json(概览响应({ pending_count: 概览次数 === 1 ? 5 : 6 }))
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应(条目集))
      }
      if (url === "/openhive/personal-memory/entries" && method === "POST") {
        第几次新增 += 1
        if (第几次新增 === 1) return json(预算超限, 409)
        条目集 = [
          ...条目集,
          卡片响应({
            id: "pm_new",
            kind: "preference",
            kind_label: "我的偏好",
            title: "结论先行",
            excerpt: "先给结论，再给依据。",
          }),
        ]
        expect(body).toEqual({
          kind: "preference",
          scope: "global",
          title: "结论先行",
          body: "先给结论，再给依据。",
          review_at: null,
        })
        return json({ ok: true, entry: 详情响应({ id: "pm_new", kind: "preference" }) }, 201)
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    await c.saveAdd(新增值)
    expect(c.saveError()).not.toBe(null)
    expect(c.centerKey()).toBe(1)

    await c.saveAdd(新增值)

    expect(c.saving()).toBe(false)
    expect(c.saveError() === null).toBe(true)
    expect(c.centerKey()).toBe(2)
    expect(c.entries().map((entry) => entry.id)).toEqual(["pm_1", "pm_new"])
    expect(c.overview()?.pendingCount).toBe(6)
    // 初载 1 次 + 新增成功刷新 1 次；被拒那次不刷新。
    expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(2)
    expect(
      调用数(calls, "/openhive/personal-memory/entries?include_truncated=true"),
    ).toBe(2)
    expect(调用数(calls, "/openhive/personal-memory/entries", "POST")).toBe(2)
  })

  test("新增成功但随后刷新失败：转为 read_failed 并清空数据", async () => {
    let 概览次数 = 0
    const { send } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") {
        概览次数 += 1
        if (概览次数 > 1) return json({ ok: false, code: "read_failed", error: "读取失败" }, 500)
        return json(概览响应())
      }
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (url === "/openhive/personal-memory/entries" && method === "POST") {
        return json({ ok: true, entry: 详情响应({ id: "pm_new" }) }, 201)
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    await c.saveAdd(新增值)

    expect(c.loadState()).toBe("read_failed")
    expect(c.counts() === undefined).toBe(true)
    expect(c.usage() === undefined).toBe(true)
    expect(c.entries()).toEqual([])
    expect(c.centerKey()).toBe(2)
  })
})

describe("memory-controller 编辑 / 更正 / 改作用域", () => {
  const 模式表 = [
    {
      mode: "edit" as const,
      url: "/openhive/personal-memory/entries/pm_1",
      method: "PATCH",
      submitTitle: "保存",
    },
    {
      mode: "correct" as const,
      url: "/openhive/personal-memory/entries/pm_1/correct",
      method: "POST",
      submitTitle: "保存更正",
    },
    {
      mode: "rescope" as const,
      url: "/openhive/personal-memory/entries/pm_1",
      method: "PATCH",
      submitTitle: "保存作用域",
    },
  ]

  test("先取详情再提交，带 expected_updated_at；成功后刷新并关闭表单", async () => {
    for (const 项 of 模式表) {
      const { send, calls } = 造替身(({ url, method }) => {
        if (url === "/openhive/personal-memory/overview") return json(概览响应())
        if (url === "/openhive/personal-memory/entries?include_truncated=true") {
          return json(列表响应([卡片响应()]))
        }
        if (url === "/openhive/personal-memory/entries/pm_1" && method === "GET") {
          return json({ ok: true, entry: 详情响应() })
        }
        if (url === 项.url && method === 项.method) {
          return json({
            ok: true,
            entry: 详情响应({
              title: 项.mode === "rescope" ? "数字必须标注来源" : "改后标题",
              body: 项.mode === "rescope" ? "引用金额时写明来源文件与页码。" : "改后正文。",
              scope: 项.mode === "rescope" ? "project:p-1" : "global",
              superseded_entry_id: null,
            }),
          })
        }
        return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
      })
      const c = createMemoryController({ send })
      await c.load()

      await c.openForm(卡片(), 项.mode)
      expect(c.form()?.mode).toBe(项.mode)
      expect(c.form()?.entry.id).toBe("pm_1")
      expect(c.form()?.entry.body).toBe("引用金额时写明来源文件与页码。")
      expect(c.formError() === null).toBe(true)
      expect(调用数(calls, "/openhive/personal-memory/entries/pm_1")).toBe(1)

      const 提交值: MemoryFormValues = {
        kind: "iron_rule",
        scope: 项.mode === "rescope" ? "project:p-1" : "global",
        title: 项.mode === "rescope" ? "数字必须标注来源" : "改后标题",
        body: 项.mode === "rescope" ? "引用金额时写明来源文件与页码。" : "改后正文。",
        reviewAt: null,
      }
      const 提交 = c.submitForm(提交值)
      expect(c.formBusy()).toBe(true)
      await 提交

      expect(c.formBusy()).toBe(false)
      expect(c.form() === undefined).toBe(true)
      expect(c.formError() === null).toBe(true)
      const 写请求 = 取条目(calls, 项.url, 项.method)
      expect(写请求.length).toBe(1)
      expect(写请求[0]?.body).toEqual({
        kind: "iron_rule",
        scope: 提交值.scope,
        title: 提交值.title,
        body: 提交值.body,
        review_at: null,
        expected_updated_at: "2026-12-20T10:00:00.000Z",
      })
      expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(2)
      expect(
        调用数(calls, "/openhive/personal-memory/entries?include_truncated=true"),
      ).toBe(2)
    }
  })

  test("提交被拒：保留输入（表单不关），显示服务端错误，不刷新", async () => {
    const { send, calls } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (url === "/openhive/personal-memory/entries/pm_1" && method === "GET") {
        return json({ ok: true, entry: 详情响应() })
      }
      if (url === "/openhive/personal-memory/entries/pm_1" && method === "PATCH") {
        return json(
          { ok: false, code: "conflict", error: "条目已被修改，请刷新后重试" },
          409,
        )
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    await c.openForm(卡片(), "edit")
    const 原标题 = c.form()?.entry.title

    await c.submitForm({
      kind: "iron_rule",
      scope: "global",
      title: "改后标题",
      body: "改后正文。",
      reviewAt: null,
    })

    expect(c.form()?.entry.title).toBe(原标题)
    expect(c.formError()).toBe("条目已被修改，请刷新后重试")
    expect(c.formBusy()).toBe(false)
    expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(1)
  })

  test("取详情失败：不打开表单，显示服务端错误", async () => {
    const { send } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (url === "/openhive/personal-memory/entries/pm_1" && method === "GET") {
        return json({ ok: false, code: "not_found", error: "未找到该记忆" }, 404)
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()

    await c.openForm(卡片(), "edit")

    expect(c.form() === undefined).toBe(true)
    expect(c.actionError()).toBe("未找到该记忆")
  })

  test("取消表单：关闭并清空错误", async () => {
    const { send } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (url === "/openhive/personal-memory/entries/pm_1" && method === "GET") {
        return json({ ok: true, entry: 详情响应() })
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    await c.openForm(卡片(), "correct")
    expect(c.form() !== undefined).toBe(true)

    c.cancelForm()

    expect(c.form() === undefined).toBe(true)
    expect(c.formError() === null).toBe(true)
  })
})

describe("memory-controller 停用 / 启用 / 删除 / 恢复", () => {
  test("调用对应端点（默认软删）并刷新", async () => {
    const { send, calls } = 造替身(({ url, method }) => {
      if (url === "/openhive/personal-memory/overview") return json(概览响应())
      if (url === "/openhive/personal-memory/entries?include_truncated=true") {
        return json(列表响应([卡片响应()]))
      }
      if (method === "POST") {
        return json({ ok: true, entry: 详情响应({ status: "disabled" }) })
      }
      return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
    })
    const c = createMemoryController({ send })
    await c.load()
    const 条目 = 卡片()

    await c.disable(条目)
    expect(取条目(calls, "/openhive/personal-memory/entries/pm_1/disable", "POST").length).toBe(1)
    expect(c.actionError() === null).toBe(true)

    await c.enable(条目)
    expect(取条目(calls, "/openhive/personal-memory/entries/pm_1/enable", "POST").length).toBe(1)

    await c.remove(条目)
    const 删除请求 = 取条目(calls, "/openhive/personal-memory/entries/pm_1/delete", "POST")
    expect(删除请求.length).toBe(1)
    expect(删除请求[0]?.body).toEqual({})

    await c.restore(条目)
    expect(取条目(calls, "/openhive/personal-memory/entries/pm_1/restore", "POST").length).toBe(1)

    // 4 次动作各刷新一次：初载 1 + 4 = 5
    expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(5)
    expect(
      调用数(calls, "/openhive/personal-memory/entries?include_truncated=true"),
    ).toBe(5)
  })

  test("动作被拒：显示服务端错误且不刷新", async () => {
    for (const [动作, 路径] of [
      ["disable", "/openhive/personal-memory/entries/pm_1/disable"],
      ["enable", "/openhive/personal-memory/entries/pm_1/enable"],
      ["remove", "/openhive/personal-memory/entries/pm_1/delete"],
    ] as const) {
      const { send, calls } = 造替身(({ url, method }) => {
        if (url === "/openhive/personal-memory/overview") return json(概览响应())
        if (url === "/openhive/personal-memory/entries?include_truncated=true") {
          return json(列表响应([卡片响应()]))
        }
        if (url === 路径 && method === "POST") {
          return json({ ok: false, code: "invalid_state", error: "当前状态不允许该操作" }, 409)
        }
        return json({ ok: false, code: "not_found", error: `意外请求 ${method} ${url}` }, 404)
      })
      const c = createMemoryController({ send })
      await c.load()

      if (动作 === "disable") await c.disable(卡片())
      else if (动作 === "enable") await c.enable(卡片())
      else await c.remove(卡片())

      expect(c.actionError()).toBe("当前状态不允许该操作")
      expect(调用数(calls, "/openhive/personal-memory/overview")).toBe(1)
      expect(
        调用数(calls, "/openhive/personal-memory/entries?include_truncated=true"),
      ).toBe(1)
    }
  })
})

describe("memory-controller 新增入口请求计数", () => {
  test("requestAdd 每次递增，供左栏「＋」唤起中栏新增表单", () => {
    const { send } = 造替身(() =>
      json({ ok: false, code: "not_found", error: "不应发请求" }, 404),
    )
    const c = createMemoryController({ send })
    expect(c.addRequest()).toBe(0)
    c.requestAdd()
    expect(c.addRequest()).toBe(1)
    c.requestAdd()
    expect(c.addRequest()).toBe(2)
  })
})
