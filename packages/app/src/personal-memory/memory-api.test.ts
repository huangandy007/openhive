/**
 * 个人记忆 HTTP 客户端（T008 / C-API-1..3）：三态、严格解析、可注入 `send`、10 秒超时。
 *
 * 路径与方法一律写**字面量**（`#003-05`：不引实现的 `PATH` 常量，避免自己比自己）。
 * 所有用例用替身 `send`，不碰真实网络。
 */

import { describe, expect, test } from "bun:test"
import {
  createMemoryApi,
  KIND_IDS,
  KIND_LIMITS,
  TIMEOUT_MS,
  type MemoryApi,
  type MemoryFetch,
  type MemoryOutcome,
} from "./memory-api"

function 替身(应答: (call: { input: string; init?: RequestInit }) => Response | Promise<Response>): {
  send: MemoryFetch
  calls: Array<{ readonly input: string; readonly init?: RequestInit }>
} {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = []
  const send: MemoryFetch = async (input, init) => {
    calls.push({ input, init })
    return 应答({ input, init })
  }
  return { send, calls }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

/** 仅用于 GET /overview 的响应（含 truncated_count / scope_distribution）。 */
const 概览 = (overrides: Record<string, unknown> = {}) => ({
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
  pending_count: 3,
  deferred_count: 1,
  conflict_open_count: 1,
  duplicate_title_count: 2,
  overdue_review_count: 1,
  first_remember_explained: false,
  search_budget: { limit: 6000 },
  ...overrides,
})

/**
 * 服务端 409 rules_budget_exceeded 的真实 usage：`UsageSummary`（没有 truncated_count /
 * scope_distribution）。字段与 packages/opencode/test/server/openhive-personal-memory-routes.test.ts
 * 的 409 用例逐字对齐。
 */
const 预算用量 = (overrides: Record<string, unknown> = {}) => ({
  rules_chars: 1608,
  rules_count: 9,
  rules_budget_chars: 1500,
  rules_budget_count: 30,
  rules_truncated_count: 0,
  ...overrides,
})

const 预算超限响应 = (overrides: Record<string, unknown> = {}) =>
  json(
    {
      ok: false,
      code: "rules_budget_exceeded",
      error:
        "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许",
      usage: 预算用量(),
      ...overrides,
    },
    409,
  )

const 条目卡片 = (overrides: Record<string, unknown> = {}) => ({
  id: "pm_abc123def456",
  kind: "iron_rule",
  kind_label: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  excerpt: "引用金额时写明来源文件与页码。",
  updated_at: "2026-12-20T10:00:00.000Z",
  review_at: null,
  overdue: true,
  source_type: "conversation",
  source_label: "来自会话『周例会记录』· 2026-12-20",
  usage_count: 3,
  loaded: false,
  supersedes: null,
  superseded_by: null,
  ...overrides,
})

const 条目详情 = (overrides: Record<string, unknown> = {}) => ({
  id: "pm_abc123def456",
  kind: "iron_rule",
  kind_label: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  body: "引用金额时写明来源文件与页码。",
  source: { type: "conversation", label: "来自会话『周例会记录』· 2026-12-20" },
  confirmed_at: "2026-12-20T10:00:00.000Z",
  created_at: "2026-12-20T09:00:00.000Z",
  updated_at: "2026-12-20T10:00:00.000Z",
  review_at: null,
  supersedes: null,
  superseded_by: null,
  confidence: "CONFIRMED",
  usage_count: 3,
  archive_meta: null,
  ...overrides,
})

const 提议 = (overrides: Record<string, unknown> = {}) => ({
  id: "pr_abc123def456",
  action: "create",
  kind: "preference",
  kind_label: "偏好",
  kind_reason: "用户表达了固定输出偏好",
  scope: "global",
  title: "结论先行",
  body: "先给结论，再给依据。",
  body_excerpt: "先给结论，再给依据。",
  body_truncated: false,
  source_label: "来自会话『周例会记录』· 2026-12-20",
  applicable_when: "写材料时",
  not_applicable_when: "闲聊时",
  confidence: "INFERRED",
  target_entry_id: null,
  created_at: "2026-12-20T10:00:00.000Z",
  state: "pending",
  message_id: "msg_1",
  session_id: "ses_1",
  card_available: true,
  ...overrides,
})

const 冲突 = (overrides: Record<string, unknown> = {}) => ({
  id: "cf_abc123def456",
  proposal_id: "pr_abc123def456",
  target_entry_id: "pm_abc123def456",
  new: {
    title: "新版标题",
    body: "新版正文",
    kind: "experience",
    scope: "global",
    confirmed_at: null,
  },
  old: {
    title: "旧版标题",
    body: "旧版正文",
    kind: "experience",
    scope: "global",
    confirmed_at: "2026-12-01T00:00:00.000Z",
    usage_count: 2,
  },
  created_at: "2026-12-20T10:00:00.000Z",
  ...overrides,
})

describe("memory-api 基本约定", () => {
  test("超时常量是 10 秒", () => {
    expect(TIMEOUT_MS).toBe(10_000)
  })

  test("九类闭集与长度上限与 data-model §2.2 一致", () => {
    expect([...KIND_IDS]).toEqual([
      "persona",
      "conduct",
      "iron_rule",
      "preference",
      "habit",
      "experience",
      "procedure",
      "knowledge",
      "method",
    ])
    for (const kind of ["iron_rule", "conduct", "persona", "preference", "habit"] as const) {
      expect(KIND_LIMITS[kind]).toEqual({ title: 30, body: 150 })
    }
    for (const kind of ["experience", "procedure", "knowledge", "method"] as const) {
      expect(KIND_LIMITS[kind]).toEqual({ title: 50, body: 2000 })
    }
  })

  test("注入 send 时不触真实网络（fetch 被篡改成抛错也照常工作）", async () => {
    const 原 = globalThis.fetch
    globalThis.fetch = (() => {
      throw new Error("不应触网")
    }) as unknown as typeof fetch
    try {
      const { send, calls } = 替身(() => json({ ok: true, state: "ok", pending_count: 3 }))
      const out = await createMemoryApi(send).alerts()
      expect(out.kind).toBe("ok")
      expect(calls[0]?.input).toBe("/openhive/personal-memory/alerts")
    } finally {
      globalThis.fetch = 原
    }
  })
})

describe("memory-api 总览与提醒（C-API-1）", () => {
  test("overview 解析整份响应并映射为 camelCase", async () => {
    const { send, calls } = 替身(() => json(概览()))
    const out = await createMemoryApi(send).overview()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/overview")
    expect(out.kind).toBe("ok")
    if (out.kind !== "ok") return
    expect(out.value.state).toBe("ok")
    expect(out.value.usage).toEqual({
      rulesChars: 1200,
      rulesCount: 12,
      rulesBudgetChars: 1500,
      rulesBudgetCount: 30,
      truncatedCount: 2,
      scopeDistribution: { global: 8, scenario: 3, project: 1 },
    })
    expect(out.value.pendingCount).toBe(3)
    expect(out.value.conflictOpenCount).toBe(1)
    expect(out.value.duplicateTitleCount).toBe(2)
    expect(out.value.overdueReviewCount).toBe(1)
    expect(out.value.firstRememberExplained).toBe(false)
    expect(out.value.searchBudget).toEqual({ limit: 6000 })
  })

  test("overview 带 project 参数进查询串", async () => {
    const { send, calls } = 替身(() => json(概览()))
    await createMemoryApi(send).overview("p-1")
    expect(calls[0]?.input).toBe("/openhive/personal-memory/overview?project=p-1")
  })

  test("overview 形状不对（缺 usage 字段 / state 非法）⇒ failed，不猜默认值", async () => {
    const 缺字段 = 概览()
    delete (缺字段.usage as Record<string, unknown>).truncated_count
    const { send } = 替身(() => json(缺字段))
    const out1 = await createMemoryApi(send).overview()
    expect(out1.kind).toBe("failed")

    const { send: send2 } = 替身(() => json(概览({ state: "weird" })))
    const out2 = await createMemoryApi(send2).overview()
    expect(out2.kind).toBe("failed")
  })

  test("alerts 成功与形状不对", async () => {
    const { send, calls } = 替身(() => json({ ok: true, state: "ok", pending_count: 3 }))
    const out = await createMemoryApi(send).alerts()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/alerts")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") expect(out.value.pendingCount).toBe(3)

    const { send: bad } = 替身(() => json({ ok: true, state: "ok" }))
    expect((await createMemoryApi(bad).alerts()).kind).toBe("failed")
  })

  test("500 read_failed ⇒ failed 且保留 code 与中文 error（页面显示读取失败）", async () => {
    const { send } = 替身(() => json({ ok: false, code: "read_failed", error: "读取失败" }, 500))
    const out = await createMemoryApi(send).overview()
    expect(out.kind).toBe("failed")
    if (out.kind === "failed") {
      expect(out.code).toBe("read_failed")
      expect(out.message).toBe("读取失败")
    }
  })
})

describe("memory-api 条目（C-API-2）", () => {
  test("GET entries 查询串与严格解析", async () => {
    const { send, calls } = 替身(() => json({ ok: true, entries: [条目卡片()], total: 1 }))
    const out = await createMemoryApi(send).listEntries({
      group: "rules",
      kind: "iron_rule",
      scope: "global",
      status: "active",
      q: "  来源  ",
      includeTruncated: true,
    })
    expect(calls[0]?.input).toBe(
      "/openhive/personal-memory/entries?group=rules&kind=iron_rule&scope=global&status=active&q=%E6%9D%A5%E6%BA%90&include_truncated=true",
    )
    expect(out.kind).toBe("ok")
    if (out.kind !== "ok") return
    expect(out.value.total).toBe(1)
    expect(out.value.entries[0]).toEqual({
      id: "pm_abc123def456",
      kind: "iron_rule",
      kindLabel: "铁律",
      scope: "global",
      status: "active",
      title: "数字必须标注来源",
      excerpt: "引用金额时写明来源文件与页码。",
      updatedAt: "2026-12-20T10:00:00.000Z",
      reviewAt: null,
      overdue: true,
      sourceType: "conversation",
      sourceLabel: "来自会话『周例会记录』· 2026-12-20",
      usageCount: 3,
      loaded: false,
      supersedes: null,
      supersededBy: null,
    })
  })

  test("GET entries 无参数只发裸路径", async () => {
    const { send, calls } = 替身(() => json({ ok: true, entries: [], total: 0 }))
    await createMemoryApi(send).listEntries()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/entries")
  })

  test("条目行坏掉任一列 ⇒ 整份 failed（不静默当成空列表或缺列）", async () => {
    for (const 坏行 of [
      条目卡片({ kind: "unknown_kind" }),
      条目卡片({ kind_label: undefined }),
      条目卡片({ scope: "everywhere" }),
      条目卡片({ loaded: "true" }),
      条目卡片({ usage_count: null }),
    ]) {
      const { send } = 替身(() => json({ ok: true, entries: [坏行], total: 1 }))
      expect((await createMemoryApi(send).listEntries()).kind).toBe("failed")
    }
  })

  test("createEntry：POST JSON 用 snake_case，201 解析返回条目", async () => {
    const { send, calls } = 替身(() => json({ ok: true, entry: 条目详情() }, 201))
    const out = await createMemoryApi(send).createEntry({
      kind: "iron_rule",
      scope: "global",
      title: "数字必须标注来源",
      body: "引用金额时写明来源文件与页码。",
      reviewAt: null,
    })
    expect(calls[0]?.input).toBe("/openhive/personal-memory/entries")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      kind: "iron_rule",
      scope: "global",
      title: "数字必须标注来源",
      body: "引用金额时写明来源文件与页码。",
      review_at: null,
    })
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.id).toBe("pm_abc123def456")
      expect(out.value.body).toBe("引用金额时写明来源文件与页码。")
      expect(out.value.source.label).toBe("来自会话『周例会记录』· 2026-12-20")
    }
  })

  test("400 title_too_long ⇒ rejected 带 code/error；409 预算超限保留服务端真实 UsageSummary", async () => {
    const { send } = 替身(() =>
      json({ ok: false, code: "title_too_long", error: "标题过长：最多 30 字" }, 400),
    )
    const out = await createMemoryApi(send).createEntry({
      kind: "iron_rule",
      scope: "global",
      title: "x".repeat(31),
      body: "正文",
    })
    expect(out.kind).toBe("rejected")
    if (out.kind === "rejected") {
      expect(out.code).toBe("title_too_long")
      expect(out.error).toBe("标题过长：最多 30 字")
    }

    const { send: budget } = 替身(() => 预算超限响应())
    const out2 = await createMemoryApi(budget).createEntry({
      kind: "preference",
      scope: "global",
      title: "标题",
      body: "正文",
    })
    expect(out2.kind).toBe("rejected")
    if (out2.kind === "rejected") {
      expect(out2.code).toBe("rules_budget_exceeded")
      expect(out2.error).toBe(
        "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许",
      )
      expect(out2.usage).toEqual({
        rulesChars: 1608,
        rulesCount: 9,
        rulesBudgetChars: 1500,
        rulesBudgetCount: 30,
        rulesTruncatedCount: 0,
      })
    }
  })

  test("409 预算超限在所有写入/确认/解决路径都按真实 UsageSummary 解析为 rejected", async () => {
    const 路径: ReadonlyArray<readonly [string, (api: MemoryApi) => Promise<MemoryOutcome<unknown>>]> = [
      [
        "createEntry",
        (api) => api.createEntry({ kind: "preference", scope: "global", title: "标题", body: "正文" }),
      ],
      [
        "updateEntry(edit)",
        (api) =>
          api.updateEntry("pm_abc123def456", {
            title: "新标题",
            expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
          }),
      ],
      [
        "updateEntry(rescope)",
        (api) =>
          api.updateEntry("pm_abc123def456", {
            scope: "project:p-9",
            expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
          }),
      ],
      [
        "correctEntry",
        (api) =>
          api.correctEntry("pm_abc123def456", {
            title: "更正",
            body: "正文",
            expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
          }),
      ],
      ["enableEntry", (api) => api.enableEntry("pm_abc123def456")],
      ["restoreEntry", (api) => api.restoreEntry("pm_abc123def456")],
      ["confirmPending", (api) => api.confirmPending("pr_abc123def456")],
      ["keepInProject", (api) => api.keepInProject("pr_abc123def456")],
      [
        "resolveConflict",
        (api) => api.resolveConflict("cf_abc123def456", { choice: "new_replaces_old" }),
      ],
    ]
    for (const [名称, 执行] of 路径) {
      const { send } = 替身(() => 预算超限响应())
      const out = await 执行(createMemoryApi(send))
      expect(out.kind, 名称).toBe("rejected")
      if (out.kind !== "rejected") continue
      expect(out.code, 名称).toBe("rules_budget_exceeded")
      expect(out.error, 名称).toBe(
        "常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许",
      )
      expect(out.usage, 名称).toEqual({
        rulesChars: 1608,
        rulesCount: 9,
        rulesBudgetChars: 1500,
        rulesBudgetCount: 30,
        rulesTruncatedCount: 0,
      })
    }
  })

  test("409 usage 仍是 overview 自造形状（缺 rules_truncated_count）⇒ failed，不静默混用解析器", async () => {
    const { send } = 替身(() => 预算超限响应({ usage: 概览().usage }))
    const out = await createMemoryApi(send).createEntry({
      kind: "preference",
      scope: "global",
      title: "标题",
      body: "正文",
    })
    expect(out.kind).toBe("failed")
    if (out.kind === "failed") expect(out.message).toBe("服务返回的数据格式不对")
  })

  test("与服务端路由测试同形：review_at 发 UTC 秒精度字面量，409 usage 字段集为 UsageSummary", async () => {
    const { send, calls } = 替身(() => json({ ok: true, entry: 条目详情({ review_at: "2027-01-01T00:00:00Z" }) }, 201))
    const out = await createMemoryApi(send).createEntry({
      kind: "experience",
      scope: "global",
      title: "参考文件",
      body: "见平台知识库对应规范。",
      reviewAt: "2027-01-01T00:00:00Z",
    })
    expect(out.kind).toBe("ok")
    // 字面量与 packages/opencode/test/personal-memory/frontmatter.test.ts / 路由测试一致
    expect(JSON.parse(String(calls[0]?.init?.body)).review_at).toBe("2027-01-01T00:00:00Z")
    expect(Object.keys(预算用量()).sort()).toEqual([
      "rules_budget_chars",
      "rules_budget_count",
      "rules_chars",
      "rules_count",
      "rules_truncated_count",
    ])
  })

  test("401 ⇒ rejected unauthenticated（无 body 也能给中文提示）", async () => {
    const { send } = 替身(() => new Response("", { status: 401 }))
    const out = await createMemoryApi(send).overview()
    expect(out.kind).toBe("rejected")
    if (out.kind === "rejected") {
      expect(out.code).toBe("unauthenticated")
      expect(out.error).toBe("登录状态已失效，请重新登录")
    }
  })

  test("非 JSON 响应 / 缺字段的 ok:true ⇒ failed", async () => {
    const { send } = 替身(() => new Response("<html>502</html>", { status: 200 }))
    const out = await createMemoryApi(send).overview()
    expect(out.kind).toBe("failed")
    if (out.kind === "failed") expect(out.message).toBe("服务返回的数据格式不对")

    const { send: 缺字段 } = 替身(() => json({ ok: true }))
    expect((await createMemoryApi(缺字段).overview()).kind).toBe("failed")
  })

  test("网络异常 ⇒ failed 中文提示", async () => {
    const send: MemoryFetch = async () => {
      throw new Error("ECONNREFUSED")
    }
    const out = await createMemoryApi(send).overview()
    expect(out.kind).toBe("failed")
    if (out.kind === "failed") expect(out.message).toBe("连接服务失败，请检查网络后重试")
  })

  test("默认 send 给 fetch 传 AbortSignal（10 秒超时载体）", async () => {
    const 调用: Array<{ url: string; signal: unknown }> = []
    const 原 = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      调用.push({ url: String(input), signal: init?.signal })
      return json({ ok: true, state: "ok", pending_count: 0 })
    }) as unknown as typeof fetch
    try {
      const out = await createMemoryApi().alerts()
      expect(out.kind).toBe("ok")
      expect(调用[0]?.url).toBe("/openhive/personal-memory/alerts")
      expect(调用[0]?.signal instanceof AbortSignal).toBe(true)
    } finally {
      globalThis.fetch = 原
    }
  })

  test("默认 send 遇 AbortError ⇒ failed", async () => {
    const 原 = globalThis.fetch
    globalThis.fetch = (async () => {
      const 错 = new Error("aborted")
      错.name = "AbortError"
      throw 错
    }) as unknown as typeof fetch
    try {
      const out = await createMemoryApi().alerts()
      expect(out.kind).toBe("failed")
    } finally {
      globalThis.fetch = 原
    }
  })

  test("详情 / 编辑 / 更正 / 停用 / 启用 / 删除 / 找回的路径、方法与请求体", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input.endsWith("/correct")) {
        return json({ ok: true, entry: 条目详情({ id: "pm_new" }), superseded_entry_id: "pm_old" })
      }
      return json({ ok: true, entry: 条目详情() })
    })
    const api = createMemoryApi(send)

    const 详情 = await api.getEntry("pm_abc123def456")
    expect(详情.kind).toBe("ok")
    expect(calls[0]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456")

    await api.updateEntry("pm_abc123def456", {
      title: "新标题",
      expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
    })
    expect(calls[1]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456")
    expect(calls[1]?.init?.method).toBe("PATCH")
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      title: "新标题",
      expected_updated_at: "2026-12-20T10:00:00.000Z",
    })

    const 更正 = await api.correctEntry("pm_abc123def456", {
      title: "更正后",
      body: "正文",
      expectedUpdatedAt: "2026-12-20T10:00:00.000Z",
    })
    expect(calls[2]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456/correct")
    expect(calls[2]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      title: "更正后",
      body: "正文",
      expected_updated_at: "2026-12-20T10:00:00.000Z",
    })
    expect(更正.kind).toBe("ok")
    if (更正.kind === "ok") {
      expect(更正.value.entry.id).toBe("pm_new")
      expect(更正.value.supersededEntryId).toBe("pm_old")
    }

    await api.disableEntry("pm_abc123def456")
    expect(calls[3]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456/disable")
    expect(calls[3]?.init?.method).toBe("POST")

    await api.enableEntry("pm_abc123def456")
    expect(calls[4]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456/enable")
    expect(calls[4]?.init?.method).toBe("POST")

    await api.deleteEntry("pm_abc123def456", { hard: true, confirm: true })
    expect(calls[5]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456/delete")
    expect(calls[5]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[5]?.init?.body))).toEqual({ hard: true, confirm: true })

    await api.restoreEntry("pm_abc123def456")
    expect(calls[6]?.input).toBe("/openhive/personal-memory/entries/pm_abc123def456/restore")
    expect(calls[6]?.init?.method).toBe("POST")
  })
})

describe("memory-api 待确认与冲突（C-API-3）", () => {
  test("pending 列表与详情解析", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input.endsWith("/pending/pr_abc123def456")) {
        return json({ ok: true, proposal: 提议() })
      }
      return json({ ok: true, pending: [提议()], pending_count: 1, tidy_hint: false })
    })
    const api = createMemoryApi(send)
    const 列表 = await api.listPending()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/pending")
    expect(列表.kind).toBe("ok")
    if (列表.kind === "ok") {
      expect(列表.value.pendingCount).toBe(1)
      expect(列表.value.tidyHint).toBe(false)
      expect(列表.value.pending[0]?.kindLabel).toBe("偏好")
      expect(列表.value.pending[0]?.bodyExcerpt).toBe("先给结论，再给依据。")
      expect(列表.value.pending[0]?.messageId).toBe("msg_1")
    }
    const 详情 = await api.getPending("pr_abc123def456")
    expect(calls[1]?.input).toBe("/openhive/personal-memory/pending/pr_abc123def456")
    expect(详情.kind).toBe("ok")
  })

  test("pending 形状漂移 ⇒ failed", async () => {
    const { send } = 替身(() => json({ ok: true, pending: [提议({ action: "mystery" })], pending_count: 1, tidy_hint: false }))
    expect((await createMemoryApi(send).listPending()).kind).toBe("failed")
  })

  test("confirm / reject / keep-in-project / defer 路径与响应解析", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input.endsWith("/confirm") || input.endsWith("/keep-in-project")) {
        return json({ ok: true, state: "confirmed", entry_id: "pm_abc123def456", one_time_note: "只出现一次" })
      }
      if (input.endsWith("/reject")) return json({ ok: true, state: "rejected" })
      return json({ ok: true, state: "deferred" })
    })
    const api = createMemoryApi(send)
    const 确认 = await api.confirmPending("pr_abc123def456")
    expect(calls[0]?.input).toBe("/openhive/personal-memory/pending/pr_abc123def456/confirm")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({})
    expect(确认.kind).toBe("ok")
    if (确认.kind === "ok") {
      expect(确认.value.state).toBe("confirmed")
      if (确认.value.state === "confirmed") {
        expect(确认.value.entryId).toBe("pm_abc123def456")
        expect(确认.value.oneTimeNote).toBe("只出现一次")
      }
    }

    await api.confirmPending("pr_abc123def456", {
      title: "改后标题",
      body: "改后正文",
      kind: "iron_rule",
      scope: "project:p1",
    })
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      edits: { title: "改后标题", body: "改后正文", kind: "iron_rule", scope: "project:p1" },
    })

    const 不留 = await api.keepInProject("pr_abc123def456")
    expect(calls[2]?.input).toBe("/openhive/personal-memory/pending/pr_abc123def456/keep-in-project")
    expect(不留.kind).toBe("ok")

    const 拒绝 = await api.rejectPending("pr_abc123def456")
    expect(calls[3]?.input).toBe("/openhive/personal-memory/pending/pr_abc123def456/reject")
    expect(拒绝.kind).toBe("ok")
    if (拒绝.kind === "ok") expect(拒绝.value.state).toBe("rejected")

    const 待定 = await api.deferPending("pr_abc123def456")
    expect(calls[4]?.input).toBe("/openhive/personal-memory/pending/pr_abc123def456/defer")
    expect(待定.kind).toBe("ok")
    if (待定.kind === "ok") expect(待定.value.state).toBe("deferred")
  })

  test("confirm 返回冲突态（state=pending）解析出 conflictId", async () => {
    const { send } = 替身(() => json({ ok: true, state: "pending", conflict_id: "cf_abc123def456" }))
    const out = await createMemoryApi(send).confirmPending("pr_abc123def456")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok" && out.value.state === "pending") {
      expect(out.value.conflictId).toBe("cf_abc123def456")
    } else {
      throw new Error("应解析为 pending 冲突态")
    }
  })

  test("conflicts 列表与 resolve 解析", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input.endsWith("/resolve")) {
        return json({ ok: true, conflict_id: "cf_abc123def456", state: "new_replaces_old", entry_id: "pm_new" })
      }
      return json({ ok: true, conflicts: [冲突()] })
    })
    const api = createMemoryApi(send)
    const 列表 = await api.listConflicts()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/conflicts")
    expect(列表.kind).toBe("ok")
    if (列表.kind === "ok") {
      expect(列表.value.conflicts[0]?.old.usageCount).toBe(2)
      expect(列表.value.conflicts[0]?.new.confirmedAt === null).toBe(true)
    }

    const 解决 = await api.resolveConflict("cf_abc123def456", { choice: "new_replaces_old" })
    expect(calls[1]?.input).toBe("/openhive/personal-memory/conflicts/cf_abc123def456/resolve")
    expect(calls[1]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ choice: "new_replaces_old" })
    expect(解决.kind).toBe("ok")
    if (解决.kind === "ok") {
      expect(解决.value.state).toBe("new_replaces_old")
      expect(解决.value.entryId).toBe("pm_new")
    }
  })

  test("conflict 形状漂移 ⇒ failed", async () => {
    const { send } = 替身(() => json({ ok: true, conflicts: [冲突({ id: 123 })] }))
    expect((await createMemoryApi(send).listConflicts()).kind).toBe("failed")
  })
})

describe("memory-api 辅助视图与导入导出（T015/T016/T017）", () => {
  test("footprint：路径、字段解析与关闭态空明细", async () => {
    const { send, calls } = 替身(() =>
      json({
        ok: true,
        enabled: true,
        summary_line: "4 个项目 · 37 次会话 · 12 份成果",
        months: [
          {
            month: "2026-12",
            project_type: "private",
            range: "12-01 至 12-20",
            docs: [{ type: "分析报告", count: 3 }],
          },
        ],
        yearly_rollup: [{ year: 2025, project_count: 2, session_count: 9, artifact_count: 4 }],
      }),
    )
    const api = createMemoryApi(send)
    const out = await api.footprint()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/footprint")
    expect(calls[0]?.init?.method ?? "GET").toBe("GET")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.enabled).toBe(true)
      if (out.value.enabled) {
        expect(out.value.summaryLine).toBe("4 个项目 · 37 次会话 · 12 份成果")
        expect(out.value.months[0]?.projectType).toBe("private")
        expect(out.value.months[0]?.docs[0]?.count).toBe(3)
        expect(out.value.yearlyRollup[0]?.sessionCount).toBe(9)
      }
    }

    const closed = 替身(() => json({ ok: true, enabled: false, months: [], yearly_rollup: [] }))
    const 关闭 = await createMemoryApi(closed.send).footprint()
    expect(关闭.kind).toBe("ok")
    if (关闭.kind === "ok") {
      expect(关闭.value.enabled).toBe(false)
      expect(关闭.value.months).toEqual([])
    }
  })

  test("footprint 形状漂移 ⇒ failed（关闭态仍带明细 / 非法项目类型）", async () => {
    const 带明细 = 替身(() =>
      json({
        ok: true,
        enabled: false,
        months: [{ month: "2026-12", project_type: "private", range: "", docs: [] }],
        yearly_rollup: [],
      }),
    )
    expect((await createMemoryApi(带明细.send).footprint()).kind).toBe("failed")
    const 非法类型 = 替身(() =>
      json({
        ok: true,
        enabled: true,
        summary_line: "x",
        months: [{ month: "2026-12", project_type: "secret", range: "", docs: [] }],
        yearly_rollup: [],
      }),
    )
    expect((await createMemoryApi(非法类型.send).footprint()).kind).toBe("failed")
  })

  test("tidySuggest：POST 空对象 / focus、解析四类建议与 proposed_changes", async () => {
    const { send, calls } = 替身(() =>
      json({
        ok: true,
        suggestions: [
          {
            id: "ts_1",
            type: "merge_similar",
            entry_ids: ["pm_a", "pm_b"],
            reason: "两条标题相近",
            proposed_changes: {
              action: "edit",
              target_entry_id: "pm_a",
              title: "合并后的标题",
              body: "合并后的正文",
              scope: "global",
            },
          },
        ],
      }),
    )
    const api = createMemoryApi(send)
    const out = await api.tidySuggest()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/tidy/suggest")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({})
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.suggestions[0]?.type).toBe("merge_similar")
      expect(out.value.suggestions[0]?.entryIds).toEqual(["pm_a", "pm_b"])
      expect(out.value.suggestions[0]?.proposedChanges.action).toBe("edit")
      expect(out.value.suggestions[0]?.proposedChanges.targetEntryId).toBe("pm_a")
    }

    await api.tidySuggest({ focus: "合并" })
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ focus: "合并" })
  })

  test("tidySuggest 形状漂移 ⇒ failed", async () => {
    const { send } = 替身(() =>
      json({
        ok: true,
        suggestions: [
          {
            id: "ts_1",
            type: "mystery",
            entry_ids: ["pm_a"],
            reason: "x",
            proposed_changes: { action: "edit", target_entry_id: "pm_a" },
          },
        ],
      }),
    )
    expect((await createMemoryApi(send).tidySuggest()).kind).toBe("failed")
  })

  test("checkup：解析 checked_count / issues / message", async () => {
    const { send, calls } = 替身(() =>
      json({
        ok: true,
        checked_count: 42,
        issues: [{ type: "duplicate_title", entry_ids: ["pm_1", "pm_2"], message: "标题重复" }],
        message: "检查完成",
      }),
    )
    const out = await createMemoryApi(send).checkup()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/checkup")
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.checkedCount).toBe(42)
      expect(out.value.issues[0]?.type).toBe("duplicate_title")
      expect(out.value.message).toBe("检查完成")
    }
  })

  test("checkup 形状漂移 ⇒ failed", async () => {
    const { send } = 替身(() =>
      json({ ok: true, checked_count: 42, issues: [{ type: "whatever", entry_ids: [], message: "x" }] }),
    )
    expect((await createMemoryApi(send).checkup()).kind).toBe("failed")
  })

  test("validateImport：FormData 上传 file、不手工设 content-type，解析摘要与警告", async () => {
    const { send, calls } = 替身(() =>
      json({
        ok: true,
        importId: "imp_batch_001",
        summary: { entries: 12, rules: 5, memories: 7, pending: 3, archived: 2, conflicts: 1 },
        warnings: ["有 1 条旧版本记录会被归档"],
        expiresAt: "2026-12-21T12:00:00.000Z",
      }),
    )
    const file = new File(["PK-导出包"], "记忆导出.zip", { type: "application/zip" })
    const out = await createMemoryApi(send).validateImport(file)
    expect(calls[0]?.input).toBe("/openhive/personal-memory/import/validate")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.body instanceof FormData).toBe(true)
    expect((calls[0]?.init?.body as FormData).get("file")).toBe(file)
    const headers = calls[0]?.init?.headers as Record<string, string> | undefined
    expect(headers?.["content-type"] === undefined).toBe(true)
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.importId).toBe("imp_batch_001")
      expect(out.value.summary.entries).toBe(12)
      expect(out.value.warnings).toEqual(["有 1 条旧版本记录会被归档"])
    }
  })

  test("invalid_export：rejected 带可定位 errors 列表", async () => {
    const { send } = 替身(() =>
      json(
        {
          ok: false,
          code: "invalid_export",
          error: "导出包校验失败",
          errors: [{ path: "rules/iron_rule.md", code: "bad_frontmatter", message: "开头信息缺失" }],
        },
        400,
      ),
    )
    const out = await createMemoryApi(send).validateImport(new File(["x"], "坏包.zip"))
    expect(out.kind).toBe("rejected")
    if (out.kind === "rejected") {
      expect(out.code).toBe("invalid_export")
      expect(out.error).toBe("导出包校验失败")
      expect(out.errors).toEqual([
        { path: "rules/iron_rule.md", code: "bad_frontmatter", message: "开头信息缺失" },
      ])
    }
  })

  test("invalid_export 的 errors 形状漂移 ⇒ failed badResponse", async () => {
    const { send } = 替身(() =>
      json({ ok: false, code: "invalid_export", error: "导出包校验失败", errors: "oops" }, 400),
    )
    const out = await createMemoryApi(send).validateImport(new File(["x"], "坏包.zip"))
    expect(out.kind).toBe("failed")
  })

  test("commitImport：POST {importId, confirm:true}，解析回滚点与摘要", async () => {
    const { send, calls } = 替身(() =>
      json({
        ok: true,
        importId: "imp_batch_001",
        rollbackId: "rb_20261220_0001",
        summary: { entries: 12, rules: 5, memories: 7, pending: 3, archived: 2, conflicts: 1 },
      }),
    )
    const out = await createMemoryApi(send).commitImport("imp_batch_001")
    expect(calls[0]?.input).toBe("/openhive/personal-memory/import/commit")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ importId: "imp_batch_001", confirm: true })
    expect(out.kind).toBe("ok")
    if (out.kind === "ok") {
      expect(out.value.rollbackId).toBe("rb_20261220_0001")
      expect(out.value.summary.memories).toBe(7)
    }
  })

  test("exportArchive：zip / markdown 路径、二进制与文件名解析", async () => {
    const { send, calls } = 替身(({ input }) => {
      if (input.includes("format=markdown")) {
        return new Response(new TextEncoder().encode("# 我的记忆"), {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition":
              "attachment; filename=\"personal-memory-u1-20261221.md\"; filename*=UTF-8''%E5%AF%BC%E5%87%BA.md",
          },
        })
      }
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-disposition": "attachment; filename=\"personal-memory-u1-20261221.zip\"",
        },
      })
    })
    const api = createMemoryApi(send)
    const zip = await api.exportArchive()
    expect(calls[0]?.input).toBe("/openhive/personal-memory/export?format=zip")
    expect(zip.kind).toBe("ok")
    if (zip.kind === "ok") {
      expect(zip.value.format).toBe("zip")
      expect(zip.value.filename).toBe("personal-memory-u1-20261221.zip")
      expect(zip.value.contentType).toBe("application/zip")
      expect([...zip.value.bytes]).toEqual([0x50, 0x4b, 0x03, 0x04])
    }

    const md = await api.exportArchive("markdown")
    expect(calls[1]?.input).toBe("/openhive/personal-memory/export?format=markdown")
    expect(md.kind).toBe("ok")
    if (md.kind === "ok") {
      expect(md.value.format).toBe("markdown")
      expect(md.value.filename).toBe("导出.md")
      expect(md.value.contentType).toContain("text/markdown")
      expect(new TextDecoder().decode(md.value.bytes)).toBe("# 我的记忆")
    }
  })

  test("exportArchive 失败：缺响应头、401、业务拒绝、网络错误均不返回 ok", async () => {
    const 缺头 = 替身(() => new Response(new Uint8Array([1]), { status: 200 }))
    const 缺头出 = await createMemoryApi(缺头.send).exportArchive("zip")
    expect(缺头出.kind).toBe("failed")

    const 未登录 = 替身(() => json({ ok: false, code: "unauthenticated", error: "未登录" }, 401))
    const 未登录出 = await createMemoryApi(未登录.send).exportArchive("zip")
    expect(未登录出.kind).toBe("rejected")

    const 失败 = 替身(() => json({ ok: false, code: "read_failed", error: "读取失败" }, 500))
    const 失败出 = await createMemoryApi(失败.send).exportArchive("zip")
    expect(失败出.kind).toBe("failed")

    const 断网 = 替身(() => {
      throw new Error("offline")
    })
    expect((await createMemoryApi(断网.send).exportArchive("zip")).kind).toBe("failed")
  })
})
