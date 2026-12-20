import { describe, expect, test } from "bun:test"
import {
  entryBodyLimit,
  entryTitleLimit,
  formatUtcTimestamp,
  isUtcTimestamp,
  normalizeUtcTimestamp,
  parseEntry,
  serializeEntry,
  validateEntry,
} from "../../src/personal-memory/frontmatter"
import { KIND_IDS } from "../../src/personal-memory/constants"
import type { Entry } from "../../src/personal-memory/types"

const ENTRY_ID = "pm_a1b2c3d4e5f6"

function baseEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: ENTRY_ID,
    kind: "preference",
    scope: "global",
    status: "active",
    title: "结论先行",
    body: "先给结论，再给依据。",
    source: { type: "conversation", ref: "ses_xxx" },
    confidence: "CONFIRMED",
    confirmed_by: "u_xxx",
    confirmed_at: "2026-12-20T10:00:00Z",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

function parseOk(text: string, expectedId?: string) {
  const result = parseEntry(text, expectedId ? { expectedId } : {})
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`解析应成功：${result.error.code} ${result.error.message}`)
  return result.value
}

describe("FR-006 frontmatter 固定键序、ISO 8601 UTC 与 round-trip", () => {
  test("FR-006 固定键序序列化、空值写 null、UTC 秒精度规范化", () => {
    const entry = baseEntry({
      title: "  结论先行  ",
      body: "  先给结论，再给依据。\n\n",
      confirmed_at: "2026-12-20T18:00:00+08:00",
      created_at: "2026-12-20T10:00:00.789Z",
    })
    const expected = [
      "---",
      `id: ${ENTRY_ID}`,
      "kind: preference",
      "scope: global",
      "status: active",
      "title: 结论先行",
      "source:",
      "  type: conversation",
      "  ref: ses_xxx",
      "confidence: CONFIRMED",
      "confirmed_by: u_xxx",
      "confirmed_at: 2026-12-20T10:00:00Z",
      "created_at: 2026-12-20T10:00:00Z",
      "updated_at: 2026-12-20T10:00:00Z",
      "supersedes: null",
      "superseded_by: null",
      "review_at: null",
      "---",
      "",
      "先给结论，再给依据。",
      "",
    ].join("\n")
    expect(serializeEntry(entry)).toBe(expected)
  })

  test("FR-006 serializeEntry → parseEntry round-trip 保留可选字段与额外键", () => {
    const entry = baseEntry({
      scope: "scenario:private",
      title: '规则: "先查后改" #1',
      body: "第一行\n\n第二行 `---` 不是另一份 frontmatter",
      source: { type: "project", ref: "proj-123" },
      confirmed_by: "u_confirm",
      confirmed_at: "2026-12-20T10:05:00Z",
      created_at: "2026-12-20T10:00:00Z",
      updated_at: "2026-12-20T10:06:00Z",
      supersedes: "pm_bbbbbbbbbbbb",
      superseded_by: null,
      review_at: "2027-01-01T00:00:00Z",
      disable_reason: "manual",
      extra: { custom_note: "含: 冒号与 # 井号", legacy_flag: true, legacy_count: 3 },
    })
    const text = serializeEntry(entry)
    const parsed = parseOk(text)
    expect(parsed).toEqual(entry)
    // 再次序列化字节稳定。
    expect(serializeEntry(parsed)).toBe(text)
  })

  test("FR-006 支持 global / scenario:<标签> / project:<安全段> 三种作用域", () => {
    expect(parseOk(serializeEntry(baseEntry({ scope: "global" }))).scope).toBe("global")
    expect(parseOk(serializeEntry(baseEntry({ scope: "scenario:shared" }))).scope).toBe(
      "scenario:shared",
    )
    expect(parseOk(serializeEntry(baseEntry({ scope: "project:0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f" }))).scope).toBe(
      "project:0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f",
    )
  })

  test("FR-006 解析时校验 id 与文件名一致（expectedId）", () => {
    const text = serializeEntry(baseEntry())
    const result = parseEntry(text, { expectedId: "pm_ffffffffffff" })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe("invalid_id")
    expect(parseOk(text, ENTRY_ID).id).toBe(ENTRY_ID)
  })
})

describe("FR-004 / FR-006 frontmatter 解析失败返回结构化错误", () => {
  test("FR-004 9 类闭集均可解析，闭集外 kind 以 invalid_kind 拒绝", () => {
    for (const kind of KIND_IDS) {
      const entry = baseEntry({
        kind,
        title: "条目",
        body: "正文",
        source: { type: "manual", ref: "u_xxx" },
      })
      expect(parseOk(serializeEntry(entry)).kind).toBe(kind)
    }
    const bad = parseEntry(serializeEntry(baseEntry()).replace("kind: preference", "kind: secret"))
    expect(bad.ok).toBe(false)
    if (bad.ok) return
    expect(bad.error.code).toBe("invalid_kind")
    expect(bad.error.field).toBe("kind")
  })

  test("FR-006 缺必填字段 / 非法 status / confidence / source 均解析失败", () => {
    const missing = parseEntry(serializeEntry(baseEntry()).replace(/created_at: .*\n/, ""))
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error.code).toBe("bad_frontmatter")
      expect(missing.error.field).toBe("created_at")
    }

    const badStatus = parseEntry(serializeEntry(baseEntry()).replace("status: active", "status: pending"))
    expect(badStatus.ok).toBe(false)
    if (!badStatus.ok) expect(badStatus.error.code).toBe("invalid_status")

    const badConfidence = parseEntry(
      serializeEntry(baseEntry()).replace("confidence: CONFIRMED", "confidence: MAYBE"),
    )
    expect(badConfidence.ok).toBe(false)
    if (!badConfidence.ok) expect(badConfidence.error.code).toBe("invalid_confidence")

    const badSourceType = parseEntry(
      serializeEntry(baseEntry()).replace("  type: conversation", "  type: unknown"),
    )
    expect(badSourceType.ok).toBe(false)
    if (!badSourceType.ok) expect(badSourceType.error.code).toBe("invalid_source")

    const badSourceRef = parseEntry(serializeEntry(baseEntry()).replace("  ref: ses_xxx", "  ref: \"\""))
    expect(badSourceRef.ok).toBe(false)
    if (!badSourceRef.ok) expect(badSourceRef.error.code).toBe("invalid_source")
  })

  test("FR-006 非法 scope 一律以 invalid_scope 拒绝", () => {
    for (const scope of ["", "scenario:", "scenario:unknown", "scenario:../x", "project:", "project:../x", "team:abc"]) {
      const text = serializeEntry(baseEntry()).replace("scope: global", `scope: ${JSON.stringify(scope)}`)
      const result = parseEntry(text)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe("invalid_scope")
    }
  })

  test("FR-006 时间非 UTC 秒精度或非真实日期以 invalid_time 拒绝", () => {
    for (const value of [
      "2026-12-20 10:00:00",
      "2026-12-20T10:00:00.000Z",
      "2026-12-20T10:00:00+08:00",
      "2026-02-30T10:00:00Z",
      "not-a-time",
    ]) {
      const text = serializeEntry(baseEntry()).replace("updated_at: 2026-12-20T10:00:00Z", `updated_at: ${JSON.stringify(value)}`)
      const result = parseEntry(text)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe("invalid_time")
    }
    // confirmed_at 早于 created_at 拒绝。
    const early = parseEntry(
      serializeEntry(baseEntry()).replace(
        "confirmed_at: 2026-12-20T10:00:00Z",
        "confirmed_at: 2026-12-20T09:59:59Z",
      ),
    )
    expect(early.ok).toBe(false)
    if (!early.ok) expect(early.error.code).toBe("invalid_time")
  })

  test("FR-006 缺少分隔线 / 未闭合 / 重复键 / 非法 YAML 结构解析失败", () => {
    const text = serializeEntry(baseEntry())
    for (const bad of [
      "没有 frontmatter",
      "---\nid: x\n没有结束行",
      text.replace("kind: preference", "kind: preference\nkind: conduct"),
      text.replace("source:\n  type: conversation\n  ref: ses_xxx", "source: not-an-object"),
      text.replace("title: 结论先行", 'title: "未闭合引用'),
    ]) {
      const result = parseEntry(bad)
      expect(result.ok).toBe(false)
    }
  })
})

describe("FR-008 长度与正文约束（frontmatter 层）", () => {
  test("FR-008 规矩类标题 30 / 正文 150；资料类标题 50 / 正文 2000；超限拒绝", () => {
    expect(entryTitleLimit("preference")).toBe(30)
    expect(entryTitleLimit("knowledge")).toBe(50)
    expect(entryBodyLimit("iron_rule")).toBe(150)
    expect(entryBodyLimit("method")).toBe(2000)

    const exactRule = baseEntry({ title: "字".repeat(30), body: "文".repeat(150) })
    expect(validateEntry(exactRule) === null).toBe(true)
    expect(parseOk(serializeEntry(exactRule)).title.length).toBe(30)

    const longRuleTitle = parseEntry(
      serializeEntry(baseEntry()).replace("title: 结论先行", `title: ${"字".repeat(31)}`),
    )
    expect(longRuleTitle.ok).toBe(false)
    if (!longRuleTitle.ok) expect(longRuleTitle.error.code).toBe("title_too_long")

    // serializeEntry 本身拒绝非法条目（不静默写到磁盘）。
    expect(() => serializeEntry(baseEntry({ title: "字".repeat(31) }))).toThrow()

    const exactMemory = baseEntry({ kind: "experience", title: "字".repeat(50), body: "文".repeat(2000) })
    expect(validateEntry(exactMemory) === null).toBe(true)

    const longMemoryBody = parseEntry(
      serializeEntry(baseEntry({ kind: "experience", title: "正常标题", body: "短正文" })).replace(
        "短正文",
        "文".repeat(2001),
      ),
    )
    expect(longMemoryBody.ok).toBe(false)
    if (!longMemoryBody.ok) expect(longMemoryBody.error.code).toBe("body_too_long")

    const longRuleBody = parseEntry(
      serializeEntry(baseEntry({ body: "短正文" })).replace("短正文", "文".repeat(151)),
    )
    expect(longRuleBody.ok).toBe(false)
    if (!longRuleBody.ok) expect(longRuleBody.error.code).toBe("body_too_long")
  })

  test("FR-006 空标题 / 空正文 / 标题含换行 / 正文内嵌 frontmatter 一律拒绝", () => {
    const emptyTitle = parseEntry(serializeEntry(baseEntry()).replace("title: 结论先行", 'title: "   "'))
    expect(emptyTitle.ok).toBe(false)
    if (!emptyTitle.ok) expect(emptyTitle.error.code).toBe("bad_request")

    const emptyBody = parseEntry(`${serializeEntry(baseEntry())}\n`.replace("先给结论，再给依据。\n", "   \n  "))
    expect(emptyBody.ok).toBe(false)
    if (!emptyBody.ok) expect(emptyBody.error.code).toBe("bad_request")

    const newlineTitle = validateEntry(baseEntry({ title: "第一行\n第二行" }))
    expect(newlineTitle === null).toBe(false)
    if (newlineTitle) expect(newlineTitle.code).toBe("bad_request")

    const embedded = validateEntry(baseEntry({ body: "---\nid: pm_ffffffffffff\n---\n正文" }))
    expect(embedded === null).toBe(false)
    if (embedded) expect(embedded.code).toBe("bad_frontmatter")

    // 正文中间出现 --- 不当作 frontmatter，允许。
    expect(validateEntry(baseEntry({ body: "第一段\n\n---\n\n第二段" })) === null).toBe(true)
  })

  test("FR-006 额外键不得覆盖保留字段", () => {
    const conflict = validateEntry(baseEntry({ extra: { id: "pm_ffffffffffff" } }))
    expect(conflict === null).toBe(false)
    if (conflict) expect(conflict.code).toBe("bad_frontmatter")
  })
})

describe("FR-006 ISO 8601 UTC 时间工具", () => {
  test("FR-006 formatUtcTimestamp 输出秒精度 UTC，isUtcTimestamp 严格校验", () => {
    expect(formatUtcTimestamp(new Date("2026-12-20T10:00:00.987Z"))).toBe("2026-12-20T10:00:00Z")
    expect(formatUtcTimestamp(new Date("2026-12-20T18:00:00+08:00"))).toBe("2026-12-20T10:00:00Z")
    expect(isUtcTimestamp("2026-12-20T10:00:00Z")).toBe(true)
    expect(isUtcTimestamp("2026-12-20T10:00:00.000Z")).toBe(false)
    expect(isUtcTimestamp("2026-12-20T10:00:00+00:00")).toBe(false)
    expect(isUtcTimestamp("2026-02-30T10:00:00Z")).toBe(false)
    expect(isUtcTimestamp("2026-12-20 10:00:00")).toBe(false)
    expect(isUtcTimestamp("")).toBe(false)
  })

  test("FR-006 normalizeUtcTimestamp 拒绝不存在的日历日期（带毫秒/偏移也不得顺延）", () => {
    expect(normalizeUtcTimestamp("2026-02-30T10:00:00.500Z") === null).toBe(true)
    expect(normalizeUtcTimestamp("2026-02-29T10:00:00+08:00") === null).toBe(true)
    expect(normalizeUtcTimestamp("2026-12-20T18:00:00+08:00")).toBe("2026-12-20T10:00:00Z")
    expect(normalizeUtcTimestamp("2024-02-29T10:00:00.750Z")).toBe("2024-02-29T10:00:00Z")
    expect(() =>
      serializeEntry(baseEntry({ updated_at: "2026-02-30T10:00:00.500Z" })),
    ).toThrow()
  })
})
