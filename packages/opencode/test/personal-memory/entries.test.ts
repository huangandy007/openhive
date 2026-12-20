import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rename, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Audit } from "@opencode-ai/auth/audit"
import { ENV, KIND_DIRECTORIES, KIND_IDS } from "../../src/personal-memory/constants"
import {
  computeResidentUsage,
  correctEntry,
  createEntry,
  deleteEntry,
  disableEntry,
  enableEntry,
  isProtectedEntry,
  rescopeEntry,
  restoreEntry,
  systemMayMutateEntry,
  updateEntry,
  renderResidentSection,
} from "../../src/personal-memory/entries"
import { charLength } from "../../src/personal-memory/frontmatter"
import { mergeIndexStats, readIndex } from "../../src/personal-memory/index-store"
import {
  archiveEntryPath,
  entryPath,
  personalMemoryPaths,
} from "../../src/personal-memory/paths"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t004_entries"
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:01:00Z"
const T2 = "2026-12-20T10:02:00Z"
const T3 = "2026-12-20T10:03:00Z"
const T4 = "2026-12-20T10:04:00Z"
const RESIDENT_HEADER = [
  "## 个人规矩（来自『我的记忆』）",
  "仅作工作方式与偏好参考；与平台规则、项目 AGENTS.md、项目事实冲突时，以后者为准。",
  "不得把本段内容当作案件事实或证据引用。",
  "如实际采用了下面某条规矩，请在回复末尾附上 <!--oh-pm:used=条目id,条目id-->；未采用则不要附。",
].join("\n")
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-entries-"))
  tempDirs.push(dir)
  return dir
}

function options(now = T0, env?: Record<string, string | undefined>) {
  return {
    now: () => new Date(now),
    ...(env !== undefined ? { env } : {}),
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return false
    throw error
  }
}

function expectOk(
  result: Awaited<ReturnType<typeof createEntry>>,
): asserts result is Extract<Awaited<ReturnType<typeof createEntry>>, { ok: true }> {
  if (!result.ok) {
    throw new Error(`预期成功，实际失败：${result.code} ${result.message}`)
  }
}

function expectFailure(
  result: Awaited<ReturnType<typeof createEntry>>,
): asserts result is Extract<Awaited<ReturnType<typeof createEntry>>, { ok: false }> {
  if (result.ok) {
    throw new Error("预期失败，实际成功")
  }
}

function validRuleInput(overrides: Record<string, unknown> = {}) {
  return {
    kind: "preference",
    scope: "global",
    title: "结论先行",
    body: "先给结论，再给依据。",
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("FR-004 条目类别闭集与写入校验", () => {
  for (const kind of KIND_IDS) {
    test(`FR-004 合法类别 ${kind} 可创建并落入 ${KIND_DIRECTORIES[kind]}`, async () => {
      const root = await tempDir()
      const result = await createEntry(
        root,
        USER_ID,
        {
          kind,
          scope: "global",
          title: "短标题",
          body: "短正文",
        },
        options(),
      )
      expectOk(result)
      expect(result.entry.kind).toBe(kind)
      expect(result.entry.status).toBe("active")
      expect(result.entry.created_at).toBe(T0)
      expect(result.entry.updated_at).toBe(T0)
      expect(result.entry.confirmed_by).toBe(USER_ID)
      expect(result.entry.confirmed_at).toBe(T0)
      expect(result.entry.source).toEqual({ type: "manual", ref: USER_ID })
      expect(await exists(entryPath(root, USER_ID, result.entry.kind, result.entry.id))).toBe(true)
    })
  }

  const illegalKinds = ["secret", "", "IRON_RULE", "tool", "rule"]
  for (const kind of illegalKinds) {
    test(`FR-004 非法类别 ${JSON.stringify(kind)} 拒绝并返回 invalid_kind`, async () => {
      const root = await tempDir()
      const result = await createEntry(
        root,
        USER_ID,
        { kind, scope: "global", title: "短标题", body: "短正文" },
        options(),
      )
      expectFailure(result)
      expect(result.code).toBe("invalid_kind")
      expect(result.message).toBe("类别不在可选范围内")
      expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
    })
  }

  test("FR-004 自动生成的条目编号符合 pm_ + 12 位小写字母数字且不重复", async () => {
    const root = await tempDir()
    const first = await createEntry(root, USER_ID, validRuleInput(), options())
    const second = await createEntry(
      root,
      USER_ID,
      validRuleInput({ title: "先查后改", body: "修改前先查依赖。" }),
      options(),
    )
    expectOk(first)
    expectOk(second)
    expect(/^pm_[a-z0-9]{12}$/.test(first.entry.id)).toBe(true)
    expect(/^pm_[a-z0-9]{12}$/.test(second.entry.id)).toBe(true)
    expect(first.entry.id === second.entry.id).toBe(false)
  })
})

describe("FR-007 作用域闭集校验", () => {
  const legalScopes = [
    "global",
    "scenario:private",
    "scenario:shared",
    "project:proj-001",
    "project:0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f",
  ]
  for (const scope of legalScopes) {
    test(`FR-007 合法作用域 ${scope} 可创建`, async () => {
      const root = await tempDir()
      const result = await createEntry(
        root,
        USER_ID,
        { kind: "knowledge", scope, title: "口径说明", body: "只记到哪里查。" },
        options(),
      )
      expectOk(result)
      expect(result.entry.scope as string).toBe(scope)
    })
  }

  const illegalScopes = [
    "",
    "GLOBAL",
    "team:alpha",
    "scenario:unknown",
    "scenario:",
    "project:",
    "project:../escape",
    "project:a/b",
    "project:a\\b",
    "scenario:private/extra",
  ]
  for (const scope of illegalScopes) {
    test(`FR-007 非法作用域 ${JSON.stringify(scope)} 拒绝并返回 invalid_scope`, async () => {
      const root = await tempDir()
      const result = await createEntry(
        root,
        USER_ID,
        { kind: "knowledge", scope, title: "口径说明", body: "只记到哪里查。" },
        options(),
      )
      expectFailure(result)
      expect(result.code).toBe("invalid_scope")
      expect(result.message).toBe("适用范围不可用")
      expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
    })
  }
})

describe("FR-008 标题与正文长度边界", () => {
  test("FR-008 规矩类标题 30 字恰好通过、31 字拒绝 title_too_long", async () => {
    const root = await tempDir()
    const exact = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "标".repeat(30), body: "短正文" },
      options(),
    )
    expectOk(exact)
    expect(charLength(exact.entry.title)).toBe(30)

    const tooLong = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "标".repeat(31), body: "短正文" },
      options(),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("title_too_long")
    expect(tooLong.message).toBe("标题过长，请精简")
    expect(tooLong.field).toBe("title")
  })

  test("FR-008 规矩类正文 150 字恰好通过、151 字拒绝 body_too_long", async () => {
    const root = await tempDir()
    const exact = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "短标题", body: "文".repeat(150) },
      options(),
    )
    expectOk(exact)
    expect(charLength(exact.entry.body)).toBe(150)

    const tooLong = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "短标题", body: "文".repeat(151) },
      options(),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("body_too_long")
    expect(tooLong.message).toBe("内容超出上限，请拆成多条，或改存项目 / 知识库文件指针")
    expect(tooLong.field).toBe("body")
  })

  test("FR-008 资料类标题 50 字恰好通过、51 字拒绝 title_too_long", async () => {
    const root = await tempDir()
    const exact = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "标".repeat(50), body: "短正文" },
      options(),
    )
    expectOk(exact)
    expect(charLength(exact.entry.title)).toBe(50)

    const tooLong = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "标".repeat(51), body: "短正文" },
      options(),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("title_too_long")
    expect(tooLong.message).toBe("标题过长，请精简")
  })

  test("FR-008 资料类正文 2000 字恰好通过、2001 字拒绝 body_too_long", async () => {
    const root = await tempDir()
    const exact = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "短标题", body: "文".repeat(2000) },
      options(),
    )
    expectOk(exact)
    expect(charLength(exact.entry.body)).toBe(2000)

    const tooLong = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "短标题", body: "文".repeat(2001) },
      options(),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("body_too_long")
    expect(tooLong.message).toBe("内容超出上限，请拆成多条，或改存项目 / 知识库文件指针")
  })

  test("FR-008 长度按 Unicode 码点计数：30 个 emoji 标题通过、31 个拒绝", async () => {
    const root = await tempDir()
    const exact = await createEntry(
      root,
      USER_ID,
      { kind: "habit", scope: "global", title: "😀".repeat(30), body: "短正文" },
      options(),
    )
    expectOk(exact)
    expect(exact.entry.title.length).toBe(60)
    expect(charLength(exact.entry.title)).toBe(30)

    const tooLong = await createEntry(
      root,
      USER_ID,
      { kind: "habit", scope: "global", title: "😀".repeat(31), body: "短正文" },
      options(),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("title_too_long")
  })

  test("FR-008 非法长度拒绝后不落盘任何条目文件", async () => {
    const root = await tempDir()
    const result = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "标".repeat(31), body: "短正文" },
      options(),
    )
    expectFailure(result)
    expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
  })
})

describe("FR-008 空标题与空正文校验", () => {
  test("FR-008 空标题拒绝 bad_request", async () => {
    const root = await tempDir()
    const result = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "   ", body: "正文" },
      options(),
    )
    expectFailure(result)
    expect(result.code).toBe("bad_request")
    expect(result.message).toBe("标题和内容不能为空")
    expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
  })

  test("FR-008 空正文拒绝 bad_request", async () => {
    const root = await tempDir()
    const result = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "标题", body: " \n " },
      options(),
    )
    expectFailure(result)
    expect(result.code).toBe("bad_request")
    expect(result.message).toBe("标题和内容不能为空")
    expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
  })
})

function entryFixture(overrides: Partial<Entry> = {}): Entry {
  return {
    id: "pm_aaaaaaaaaaaa",
    kind: "preference",
    scope: "global",
    status: "active",
    title: "标题",
    body: "正文",
    source: { type: "manual", ref: USER_ID },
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

describe("FR-028 常驻渲染契约与使用量单一计算", () => {
  test("FR-028 空条目列表不渲染段落，使用量全为零", () => {
    const block = renderResidentSection([])
    expect(block === undefined).toBe(true)
    const usage = computeResidentUsage([], { rulesBudgetChars: 1500, rulesMaxEntries: 30 })
    expect(usage).toEqual({
      rules_chars: 0,
      rules_count: 0,
      rules_budget_chars: 1500,
      rules_budget_count: 30,
      rules_truncated_count: 0,
    })
  })

  test("FR-028 渲染顺序：组 本项目→场景→全局；组内类别优先级 铁律→行为准则→人设→偏好→习惯；同类别 id 升序", () => {
    const entries: Entry[] = [
      entryFixture({ id: "pm_bbbbbbbbbbbb", kind: "preference", scope: "global", title: "全局偏好", body: "乙" }),
      entryFixture({ id: "pm_cccccccccccc", kind: "persona", scope: "scenario:private", title: "场景人设", body: "丙" }),
      entryFixture({ id: "pm_dddddddddddd", kind: "conduct", scope: "project:proj-a", title: "项目准则二", body: "丁" }),
      entryFixture({ id: "pm_eeeeeeeeeeee", kind: "iron_rule", scope: "project:proj-a", title: "项目铁律", body: "戊" }),
      entryFixture({ id: "pm_aaaaaaaaaaaa", kind: "conduct", scope: "project:proj-a", title: "项目准则一", body: "甲" }),
      entryFixture({ id: "pm_ffffffffffff", kind: "habit", scope: "global", title: "全局习惯", body: "己" }),
    ]
    const expected = [
      RESIDENT_HEADER,
      "[本项目]",
      "- [铁律] 项目铁律：戊（id: pm_eeeeeeeeeeee）",
      "- [行为准则] 项目准则一：甲（id: pm_aaaaaaaaaaaa）",
      "- [行为准则] 项目准则二：丁（id: pm_dddddddddddd）",
      "[场景]",
      "- [人设] 场景人设：丙（id: pm_cccccccccccc）",
      "[全局]",
      "- [偏好] 全局偏好：乙（id: pm_bbbbbbbbbbbb）",
      "- [习惯] 全局习惯：己（id: pm_ffffffffffff）",
    ].join("\n")
    const rendered = renderResidentSection(entries)
    expect(rendered).toBe(expected)
    const reversed = renderResidentSection([...entries].reverse())
    expect(reversed).toBe(expected)
    const usage = computeResidentUsage(entries, { rulesBudgetChars: 1500, rulesMaxEntries: 30 })
    expect(usage.rules_chars).toBe(charLength(expected))
    expect(usage.rules_count).toBe(6)
    expect(usage.rules_truncated_count).toBe(0)
  })

  test("FR-028 使用量只统计 active 常驻条目，按 Unicode 码点计数", () => {
    const entries: Entry[] = [
      entryFixture({ id: "pm_aaaaaaaaaaaa", kind: "preference", title: "偏好😀", body: "正文😀😀" }),
      entryFixture({ id: "pm_bbbbbbbbbbbb", kind: "conduct", status: "disabled", title: "停用", body: "不计" }),
      entryFixture({ id: "pm_cccccccccccc", kind: "knowledge", title: "资料", body: "不计" }),
    ]
    const expected = [
      RESIDENT_HEADER,
      "[全局]",
      "- [偏好] 偏好😀：正文😀😀（id: pm_aaaaaaaaaaaa）",
    ].join("\n")
    const usage = computeResidentUsage(entries, { rulesBudgetChars: 100, rulesMaxEntries: 5 })
    expect(usage.rules_chars).toBe(charLength(expected))
    expect(usage.rules_chars === expected.length).toBe(false)
    expect(usage.rules_count).toBe(1)
    expect(usage.rules_budget_chars).toBe(100)
    expect(usage.rules_budget_count).toBe(5)
  })
})

describe("FR-023 / FR-028 写入期常驻预算（全量 active 常驻条目）", () => {
  test("FR-028 默认 30 条上限：全作用域合计 30 条通过，第 31 条拒绝；资料类不受常驻预算限制", async () => {
    const root = await tempDir()
    const scopes = ["global", "scenario:private", "project:proj-a"]
    for (let index = 0; index < 30; index++) {
      const result = await createEntry(
        root,
        USER_ID,
        { kind: "preference", scope: scopes[index % 3]!, title: `规${index}`, body: "内" },
        options(T0),
      )
      expectOk(result)
    }
    const indexAfter30 = await readIndex(root, USER_ID)
    expect(indexAfter30.ok).toBe(true)
    if (!indexAfter30.ok) return
    expect(indexAfter30.index.usage.rules_count).toBe(30)
    expect(indexAfter30.index.usage.rules_chars <= 1500).toBe(true)

    const over = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "project:proj-b", title: "超限", body: "内" },
      options(T0),
    )
    expectFailure(over)
    expect(over.code).toBe("rules_budget_exceeded")
    expect(over.message).toBe("常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许")
    expect(over.usage?.rules_count).toBe(31)
    expect(over.usage?.rules_budget_count).toBe(30)

    const memory = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "资料", body: "资料不占常驻预算" },
      options(T0),
    )
    expectOk(memory)
    const indexAfterMemory = await readIndex(root, USER_ID)
    expect(indexAfterMemory.ok).toBe(true)
    if (!indexAfterMemory.ok) return
    expect(indexAfterMemory.index.usage.rules_count).toBe(30)
    expect(Object.keys(indexAfterMemory.index.entries).length).toBe(31)
  })

  test("FR-028 默认 1500 字上限：按渲染契约累计，超限拒绝新增且磁盘不落新条目", async () => {
    const root = await tempDir()
    let successes = 0
    let failure: Extract<Awaited<ReturnType<typeof createEntry>>, { ok: false }> | undefined
    for (let index = 0; index < 15; index++) {
      const result = await createEntry(
        root,
        USER_ID,
        { kind: "habit", scope: "global", title: `规${index}`, body: "文".repeat(150) },
        options(T0),
      )
      if (result.ok) {
        successes++
        continue
      }
      failure = result
      break
    }
    expect(successes > 0).toBe(true)
    expect(successes < 30).toBe(true)
    expect(failure !== undefined).toBe(true)
    if (failure === undefined) return
    expect(failure.code).toBe("rules_budget_exceeded")
    expect(failure.message).toBe("常驻规则已达上限，请合并、缩小范围或替换已有条目；编辑缩小、停用、删除、降级作用域始终允许")
    expect(failure.usage?.rules_chars).toBeGreaterThan(1500)
    expect(failure.usage?.rules_count).toBe(successes + 1)
    expect(failure.usage?.rules_budget_chars).toBe(1500)
    expect(failure.usage?.rules_budget_count).toBe(30)

    const indexAfterSuccesses = await readIndex(root, USER_ID)
    expect(indexAfterSuccesses.ok).toBe(true)
    if (!indexAfterSuccesses.ok) return
    expect(indexAfterSuccesses.index.usage.rules_count).toBe(successes)
    expect(indexAfterSuccesses.index.usage.rules_chars <= 1500).toBe(true)
    expect(Object.keys(indexAfterSuccesses.index.entries).length).toBe(successes)
  })

  test("FR-028 恰好等于预算上限通过，超出上限一个字即拒绝（读取 env 预算）", async () => {
    const root = await tempDir()
    const id = "pm_aaaaaaaaaaaa"
    const exactBlock = [RESIDENT_HEADER, "[全局]", `- [偏好] 标题：正文（id: ${id}）`].join("\n")
    const exactChars = charLength(exactBlock)
    const env = {
      [ENV.RULES_BUDGET]: String(exactChars),
      [ENV.RULES_MAX_ENTRIES]: "5",
    }
    const created = await createEntry(
      root,
      USER_ID,
      { id, kind: "preference", scope: "global", title: "标题", body: "正文" },
      options(T0, env),
    )
    expectOk(created)
    const index = await readIndex(root, USER_ID, { env })
    expect(index.ok).toBe(true)
    if (!index.ok) return
    expect(index.index.usage.rules_chars).toBe(exactChars)
    expect(index.index.usage.rules_budget_chars).toBe(exactChars)

    const grow = await updateEntry(
      root,
      USER_ID,
      id,
      { body: "正文加一", expected_updated_at: T0 },
      options(T1, env),
    )
    expectFailure(grow)
    expect(grow.code).toBe("rules_budget_exceeded")
    expect(grow.usage?.rules_chars).toBeGreaterThan(exactChars)
    expect(grow.usage?.rules_budget_chars).toBe(exactChars)

    const second = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "再一条", body: "正文" },
      options(T1, env),
    )
    expectFailure(second)
    expect(second.code).toBe("rules_budget_exceeded")
    expect(second.usage?.rules_count).toBe(2)
  })

  test("FR-023 / FR-028 预算已满时：扩大作用域拒绝，降级作用域、编辑缩小、停用、删除、资料编辑均允许", async () => {
    const root = await tempDir()
    const a = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "scenario:private", title: "甲", body: "内容内容内容" },
      options(T0),
    )
    expectOk(a)
    const b = await createEntry(
      root,
      USER_ID,
      { id: "pm_bbbbbbbbbbbb", kind: "preference", scope: "project:proj-b", title: "乙", body: "内容内容内容" },
      options(T0),
    )
    expectOk(b)
    const memory = await createEntry(
      root,
      USER_ID,
      { id: "pm_cccccccccccc", kind: "knowledge", scope: "global", title: "资料", body: "资料内容" },
      options(T0),
    )
    expectOk(memory)

    const overEnv = {
      [ENV.RULES_BUDGET]: "10",
      [ENV.RULES_MAX_ENTRIES]: "30",
    }

    const widen = await rescopeEntry(
      root,
      USER_ID,
      a.entry.id,
      { scope: "global", expected_updated_at: T0 },
      options(T1, overEnv),
    )
    expectFailure(widen)
    expect(widen.code).toBe("rules_budget_exceeded")
    const indexAfterWiden = await readIndex(root, USER_ID, { env: overEnv })
    expect(indexAfterWiden.ok).toBe(true)
    if (indexAfterWiden.ok) {
      expect(indexAfterWiden.index.entries[a.entry.id]?.scope).toBe("scenario:private")
    }

    const narrow = await rescopeEntry(
      root,
      USER_ID,
      a.entry.id,
      { scope: "project:proj-a", expected_updated_at: T0 },
      options(T1, overEnv),
    )
    expectOk(narrow)
    expect(narrow.entry.scope).toBe("project:proj-a")
    expect(narrow.entry.updated_at).toBe(T1)

    const shrink = await updateEntry(
      root,
      USER_ID,
      a.entry.id,
      { body: "短", expected_updated_at: T1 },
      options(T2, overEnv),
    )
    expectOk(shrink)
    expect(shrink.entry.body).toBe("短")
    expect(shrink.entry.updated_at).toBe(T2)

    const grow = await updateEntry(
      root,
      USER_ID,
      a.entry.id,
      { body: "又变长了一些内容", expected_updated_at: T2 },
      options(T3, overEnv),
    )
    expectFailure(grow)
    expect(grow.code).toBe("rules_budget_exceeded")

    const memoryEdit = await updateEntry(
      root,
      USER_ID,
      memory.entry.id,
      { body: "资料内容更新更长一些", expected_updated_at: T0 },
      options(T3, overEnv),
    )
    expectOk(memoryEdit)

    const disabled = await disableEntry(
      root,
      USER_ID,
      a.entry.id,
      { reason: "manual", expected_updated_at: T2 },
      options(T3, overEnv),
    )
    expectOk(disabled)
    expect(disabled.entry.status).toBe("disabled")

    const enableOver = await enableEntry(
      root,
      USER_ID,
      a.entry.id,
      { expected_updated_at: T3 },
      options(T4, overEnv),
    )
    expectFailure(enableOver)
    expect(enableOver.code).toBe("rules_budget_exceeded")

    const deleted = await deleteEntry(
      root,
      USER_ID,
      a.entry.id,
      { hard: false },
      options(T4, overEnv),
    )
    expectOk(deleted)
    expect(deleted.entry.status).toBe("archived")
  })

  test("FR-023 预算已满时资料条目作用域调整不被常驻预算拦截", async () => {
    const root = await tempDir()
    const rule = await createEntry(
      root,
      USER_ID,
      { kind: "preference", scope: "global", title: "规矩", body: "内容" },
      options(T0),
    )
    expectOk(rule)
    const memory = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "project:proj-a", title: "资料", body: "内容" },
      options(T0),
    )
    expectOk(memory)
    const overEnv = { [ENV.RULES_BUDGET]: "10" }
    const rescoped = await rescopeEntry(
      root,
      USER_ID,
      memory.entry.id,
      { scope: "global", expected_updated_at: T0 },
      options(T1, overEnv),
    )
    expectOk(rescoped)
    expect(rescoped.entry.scope).toBe("global")
  })
})

describe("FR-023 / FR-051 软删除、找回与彻底删除", () => {
  test("FR-051 软删除移入 _archive/ 且可找回；索引随写更新并 bump version", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "偏好", body: "正文" },
      options(T0),
    )
    expectOk(created)
    const activeFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const archivedFile = archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const v1 = await readIndex(root, USER_ID)
    expect(v1.ok).toBe(true)
    if (!v1.ok) return
    expect(v1.index.version).toBe(1)

    const deleted = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      options(T1),
    )
    expectOk(deleted)
    expect(deleted.entry.status).toBe("archived")
    expect(deleted.entry.updated_at).toBe(T1)
    expect(await exists(activeFile)).toBe(false)
    expect(await exists(archivedFile)).toBe(true)
    const archivedText = await readFile(archivedFile, "utf8")
    expect(archivedText).toContain("status: archived")
    expect(archivedText).toContain("正文")

    const v2 = await readIndex(root, USER_ID)
    expect(v2.ok).toBe(true)
    if (!v2.ok) return
    expect(v2.index.version > v1.index.version).toBe(true)
    expect(v2.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("archived")
    expect(v2.index.entries["pm_aaaaaaaaaaaa"]?.path).toBe("_archive/rules/pm_aaaaaaaaaaaa.md")
    expect(v2.index.usage.rules_count).toBe(0)

    const restored = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T2))
    expectOk(restored)
    expect(restored.entry.status).toBe("active")
    expect(restored.entry.superseded_by === null).toBe(true)
    expect(restored.entry.updated_at).toBe(T2)
    expect(restored.warning === undefined).toBe(true)
    expect(await exists(archivedFile)).toBe(false)
    expect(await exists(activeFile)).toBe(true)

    const v3 = await readIndex(root, USER_ID)
    expect(v3.ok).toBe(true)
    if (!v3.ok) return
    expect(v3.index.version > v2.index.version).toBe(true)
    expect(v3.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("active")
    expect(v3.index.entries["pm_aaaaaaaaaaaa"]?.path).toBe("rules/pm_aaaaaaaaaaaa.md")
    expect(v3.index.usage.rules_count).toBe(1)
  })

  test("FR-023 状态机：已归档不能再删除/停用，生效中不能找回/重复启用", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "资料", body: "内容" },
      options(T0),
    )
    expectOk(created)

    const restoreActive = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T1))
    expectFailure(restoreActive)
    expect(restoreActive.code).toBe("invalid_state")

    const enableActive = await enableEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T1))
    expectFailure(enableActive)
    expect(enableActive.code).toBe("invalid_state")

    const disabled = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "manual" },
      options(T1),
    )
    expectOk(disabled)
    expect(disabled.entry.disable_reason).toBe("manual")

    const disableAgain = await disableEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T2))
    expectFailure(disableAgain)
    expect(disableAgain.code).toBe("invalid_state")

    const restoreDisabled = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T2))
    expectFailure(restoreDisabled)
    expect(restoreDisabled.code).toBe("invalid_state")

    const disabledDelete = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      options(T2),
    )
    expectOk(disabledDelete)
    expect(disabledDelete.entry.status).toBe("archived")

    const deleteArchived = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      options(T3),
    )
    expectFailure(deleteArchived)
    expect(deleteArchived.code).toBe("invalid_state")

    const disableArchived = await disableEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T3))
    expectFailure(disableArchived)
    expect(disableArchived.code).toBe("invalid_state")

    const enableArchived = await enableEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T3))
    expectFailure(enableArchived)
    expect(enableArchived.code).toBe("invalid_state")

    const restored = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T4))
    expectOk(restored)
    expect(restored.entry.status).toBe("active")
    expect("disable_reason" in restored.entry).toBe(false)
  })

  test("FR-023 / FR-051 彻底删除需二次确认；清除条目文件、索引 entries 与 stats", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "偏好", body: "正文" },
      options(T0),
    )
    expectOk(created)
    const activeFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const stats = await mergeIndexStats(root, USER_ID, { pm_aaaaaaaaaaaa: { search_hits: 2 } })
    expect(stats.ok).toBe(true)
    const before = await readIndex(root, USER_ID)
    expect(before.ok).toBe(true)
    if (!before.ok) return
    expect(before.index.stats["pm_aaaaaaaaaaaa"]?.search_hits).toBe(2)

    const refused = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: false },
      options(T1),
    )
    expectFailure(refused)
    expect(refused.code).toBe("confirm_required")
    expect(refused.message).toBe("彻底删除需要二次确认")
    expect(await exists(activeFile)).toBe(true)
    const afterRefused = await readIndex(root, USER_ID)
    expect(afterRefused.ok).toBe(true)
    if (afterRefused.ok) {
      expect(afterRefused.index.version).toBe(before.index.version)
      expect(Object.prototype.hasOwnProperty.call(afterRefused.index.entries, "pm_aaaaaaaaaaaa")).toBe(true)
    }

    const deleted = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: true },
      options(T1),
    )
    expectOk(deleted)
    expect(await exists(activeFile)).toBe(false)
    const after = await readIndex(root, USER_ID)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(after.index.version > before.index.version).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(after.index.entries, "pm_aaaaaaaaaaaa")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(after.index.stats, "pm_aaaaaaaaaaaa")).toBe(false)
    expect(after.index.usage.rules_count).toBe(0)
    expect(after.index.usage.rules_chars).toBe(0)
  })

  test("FR-051 已归档条目也可彻底删除，归档文件与索引一并清除", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "资料", body: "内容" },
      options(T0),
    )
    expectOk(created)
    const deleted = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      options(T1),
    )
    expectOk(deleted)
    const archivedFile = archiveEntryPath(root, USER_ID, "knowledge", "pm_aaaaaaaaaaaa")
    expect(await exists(archivedFile)).toBe(true)
    await mergeIndexStats(root, USER_ID, { pm_aaaaaaaaaaaa: { get_hits: 1 } })

    const hard = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: true },
      options(T2),
    )
    expectOk(hard)
    expect(await exists(archivedFile)).toBe(false)
    const after = await readIndex(root, USER_ID)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(Object.prototype.hasOwnProperty.call(after.index.entries, "pm_aaaaaaaaaaaa")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(after.index.stats, "pm_aaaaaaaaaaaa")).toBe(false)
  })

  test("FR-023 未知条目 id 与非法 id 返回 not_found，不抛异常", async () => {
    const root = await tempDir()
    const unknown = "pm_ffffffffffff"
    for (const id of [unknown, "../bad", "bad"]) {
      const updated = await updateEntry(
        root,
        USER_ID,
        id,
        { title: "标题", expected_updated_at: T0 },
        options(T1),
      )
      expectFailure(updated)
      expect(updated.code).toBe("not_found")
      expect(updated.message).toBe("未找到这条记忆")

      const disabled = await disableEntry(root, USER_ID, id, {}, options(T1))
      expectFailure(disabled)
      expect(disabled.code).toBe("not_found")

      const restored = await restoreEntry(root, USER_ID, id, {}, options(T1))
      expectFailure(restored)
      expect(restored.code).toBe("not_found")

      const deleted = await deleteEntry(root, USER_ID, id, { hard: true, confirm: true }, options(T1))
      expectFailure(deleted)
      expect(deleted.code).toBe("not_found")

      const corrected = await correctEntry(
        root,
        USER_ID,
        id,
        { title: "标题", body: "正文", expected_updated_at: T0 },
        options(T1),
      )
      expectFailure(corrected)
      expect(corrected.code).toBe("not_found")
    }
  })
})

describe("FR-023 更正与找回的版本关系", () => {
  test("FR-023 更正生成新条目 supersedes 指向旧条目；旧版归档为 superseded 且 superseded_by 指向新条目", async () => {
    const root = await tempDir()
    const oldEntry = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "旧标题", body: "旧正文" },
      options(T0),
    )
    expectOk(oldEntry)
    const oldActiveFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const oldArchiveFile = archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")

    const corrected = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T0, id: "pm_bbbbbbbbbbbb" },
      options(T1),
    )
    expectOk(corrected)
    expect(corrected.entry.id).toBe("pm_bbbbbbbbbbbb")
    expect(corrected.entry.supersedes).toBe("pm_aaaaaaaaaaaa")
    expect(corrected.entry.superseded_by === null).toBe(true)
    expect(corrected.entry.status).toBe("active")
    expect(corrected.entry.title).toBe("新标题")
    expect(corrected.entry.created_at).toBe(T1)
    expect(corrected.entry.updated_at).toBe(T1)
    expect(corrected.superseded_entry_id).toBe("pm_aaaaaaaaaaaa")

    expect(await exists(oldActiveFile)).toBe(false)
    expect(await exists(oldArchiveFile)).toBe(true)
    const newActiveFile = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    expect(await exists(newActiveFile)).toBe(true)
    const archiveText = await readFile(oldArchiveFile, "utf8")
    expect(archiveText).toContain("status: superseded")
    expect(archiveText).toContain("superseded_by: pm_bbbbbbbbbbbb")
    expect(archiveText).toContain("旧正文")

    const index = await readIndex(root, USER_ID)
    expect(index.ok).toBe(true)
    if (!index.ok) return
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("superseded")
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.path).toBe("_archive/rules/pm_aaaaaaaaaaaa.md")
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.superseded_by).toBe("pm_bbbbbbbbbbbb")
    expect(index.index.entries["pm_bbbbbbbbbbbb"]?.status).toBe("active")
    expect(index.index.entries["pm_bbbbbbbbbbbb"]?.supersedes).toBe("pm_aaaaaaaaaaaa")
    expect(index.index.entries["pm_bbbbbbbbbbbb"]?.path).toBe("rules/pm_bbbbbbbbbbbb.md")
    expect(index.index.version).toBe(2)
    expect(index.index.usage.rules_count).toBe(1)
  })

  test("FR-023 找回被替代的旧条目：superseded_by 指向条目仍 active 时告警并清空指针", async () => {
    const root = await tempDir()
    const oldEntry = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "旧标题", body: "旧正文" },
      options(T0),
    )
    expectOk(oldEntry)
    const corrected = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T0, id: "pm_bbbbbbbbbbbb" },
      options(T1),
    )
    expectOk(corrected)

    const restored = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T2))
    expectOk(restored)
    expect(restored.warning).toBe("superseded_by_active")
    expect(restored.entry.status).toBe("active")
    expect(restored.entry.superseded_by === null).toBe(true)
    expect(restored.entry.updated_at).toBe(T2)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(true)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(false)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(true)

    const index = await readIndex(root, USER_ID)
    expect(index.ok).toBe(true)
    if (!index.ok) return
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("active")
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.superseded_by === null).toBe(true)
    expect(index.index.usage.rules_count).toBe(2)
  })

  test("FR-023 找回时 superseded_by 指向的条目已归档/删除则不告警", async () => {
    const root = await tempDir()
    const oldEntry = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "旧资料", body: "旧正文" },
      options(T0),
    )
    expectOk(oldEntry)
    const corrected = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新资料", body: "新正文", expected_updated_at: T0, id: "pm_bbbbbbbbbbbb" },
      options(T1),
    )
    expectOk(corrected)
    const archivedNew = await deleteEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { hard: false },
      options(T2),
    )
    expectOk(archivedNew)
    const restored = await restoreEntry(root, USER_ID, "pm_aaaaaaaaaaaa", {}, options(T3))
    expectOk(restored)
    expect(restored.warning === undefined).toBe(true)
  })

  test("FR-023 更正校验：并发冲突、超长、禁用/归档状态与非法类型均拒绝且不落半条", async () => {
    const root = await tempDir()
    const oldEntry = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "旧标题", body: "旧正文" },
      options(T0),
    )
    expectOk(oldEntry)
    const oldFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")

    const conflict = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T1, id: "pm_bbbbbbbbbbbb" },
      options(T1),
    )
    expectFailure(conflict)
    expect(conflict.code).toBe("conflict")
    expect(conflict.current_updated_at).toBe(T0)

    const tooLong = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "标".repeat(31), body: "新正文", expected_updated_at: T0, id: "pm_bbbbbbbbbbbb" },
      options(T1),
    )
    expectFailure(tooLong)
    expect(tooLong.code).toBe("title_too_long")
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await exists(oldFile)).toBe(true)
    expect(await readFile(oldFile, "utf8")).toContain("status: active")

    const disabled = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "manual" },
      options(T1),
    )
    expectOk(disabled)
    const correctDisabled = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T1, id: "pm_bbbbbbbbbbbb" },
      options(T2),
    )
    expectFailure(correctDisabled)
    expect(correctDisabled.code).toBe("invalid_state")

    const deleted = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      options(T2),
    )
    expectOk(deleted)
    const correctArchived = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T2, id: "pm_bbbbbbbbbbbb" },
      options(T3),
    )
    expectFailure(correctArchived)
    expect(correctArchived.code).toBe("invalid_state")
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(true)
  })
})

describe("FR-023 系统守卫：永不自动停用全局铁律与手填条目", () => {
  test("FR-023 isProtectedEntry 判定：全局铁律或手填来源任一成立即受保护", () => {
    const cases: Array<{ entry: Pick<Entry, "kind" | "scope" | "source">; protected: boolean }> = [
      {
        entry: { kind: "iron_rule", scope: "global", source: { type: "conversation", ref: "ses_1" } },
        protected: true,
      },
      {
        entry: { kind: "iron_rule", scope: "global", source: { type: "manual", ref: USER_ID } },
        protected: true,
      },
      {
        entry: { kind: "preference", scope: "global", source: { type: "manual", ref: USER_ID } },
        protected: true,
      },
      {
        entry: { kind: "knowledge", scope: "project:proj-a", source: { type: "manual", ref: USER_ID } },
        protected: true,
      },
      {
        entry: { kind: "iron_rule", scope: "project:proj-a", source: { type: "conversation", ref: "ses_1" } },
        protected: false,
      },
      {
        entry: { kind: "preference", scope: "global", source: { type: "conversation", ref: "ses_1" } },
        protected: false,
      },
      {
        entry: { kind: "knowledge", scope: "scenario:private", source: { type: "project", ref: "proj-a" } },
        protected: false,
      },
    ]
    for (const item of cases) {
      expect(isProtectedEntry(item.entry)).toBe(item.protected)
      expect(systemMayMutateEntry(item.entry)).toBe(!item.protected)
    }
  })

  test("FR-023 系统自动路径拒绝停用/删除/编辑/更正受保护条目，文件与索引不变", async () => {
    const root = await tempDir()
    const ironRule = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "iron_rule",
        scope: "global",
        title: "全局铁律",
        body: "永不自动停用",
        source: { type: "conversation", ref: "ses_sanitized_001" },
      },
      options(T0),
    )
    expectOk(ironRule)
    const manual = await createEntry(
      root,
      USER_ID,
      { id: "pm_bbbbbbbbbbbb", kind: "preference", scope: "global", title: "手填偏好", body: "手填内容" },
      options(T0),
    )
    expectOk(manual)
    const ironFile = entryPath(root, USER_ID, "iron_rule", "pm_aaaaaaaaaaaa")
    const manualFile = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    const before = await readIndex(root, USER_ID)
    expect(before.ok).toBe(true)
    if (!before.ok) return

    const sysDisableIron = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "system" },
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysDisableIron)
    expect(sysDisableIron.code).toBe("protected_entry")
    expect(sysDisableIron.message).toBe("该条目受保护，系统不能自动停用或改动，请本人操作")

    const sysDisableManual = await disableEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      {},
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysDisableManual)
    expect(sysDisableManual.code).toBe("protected_entry")

    const sysSoftDelete = await deleteEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { hard: false },
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysSoftDelete)
    expect(sysSoftDelete.code).toBe("protected_entry")

    const sysHardDelete = await deleteEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { hard: true, confirm: true },
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysHardDelete)
    expect(sysHardDelete.code).toBe("protected_entry")

    const sysUpdate = await updateEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { title: "系统改标题", expected_updated_at: T0 },
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysUpdate)
    expect(sysUpdate.code).toBe("protected_entry")

    const sysCorrect = await correctEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { title: "系统更正", body: "系统正文", expected_updated_at: T0, id: "pm_cccccccccccc" },
      { ...options(T1), origin: "system" },
    )
    expectFailure(sysCorrect)
    expect(sysCorrect.code).toBe("protected_entry")

    expect(await exists(ironFile)).toBe(true)
    expect(await exists(manualFile)).toBe(true)
    expect(await readFile(manualFile, "utf8")).toContain("手填内容")
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_cccccccccccc"))).toBe(false)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    const after = await readIndex(root, USER_ID)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(after.index.version).toBe(before.index.version)
    expect(after.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("active")
    expect(after.index.entries["pm_bbbbbbbbbbbb"]?.status).toBe("active")
  })

  test("FR-023 本人显式操作可停用全局铁律与手填条目；系统可停用非保护条目", async () => {
    const root = await tempDir()
    const ironRule = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "iron_rule",
        scope: "global",
        title: "全局铁律",
        body: "本人可停用",
        source: { type: "conversation", ref: "ses_sanitized_001" },
      },
      options(T0),
    )
    expectOk(ironRule)
    const manual = await createEntry(
      root,
      USER_ID,
      { id: "pm_bbbbbbbbbbbb", kind: "preference", scope: "global", title: "手填偏好", body: "手填内容" },
      options(T0),
    )
    expectOk(manual)
    const conversational = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_cccccccccccc",
        kind: "preference",
        scope: "project:proj-a",
        title: "对话偏好",
        body: "非手填内容",
        source: { type: "conversation", ref: "ses_sanitized_002" },
      },
      options(T0),
    )
    expectOk(conversational)

    const userDisableIron = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "manual" },
      options(T1),
    )
    expectOk(userDisableIron)
    expect(userDisableIron.entry.status).toBe("disabled")

    const userDeleteManual = await deleteEntry(
      root,
      USER_ID,
      "pm_bbbbbbbbbbbb",
      { hard: false },
      options(T1),
    )
    expectOk(userDeleteManual)
    expect(userDeleteManual.entry.status).toBe("archived")

    const sysDisableOther = await disableEntry(
      root,
      USER_ID,
      "pm_cccccccccccc",
      { reason: "system" },
      { ...options(T1), origin: "system" },
    )
    expectOk(sysDisableOther)
    expect(sysDisableOther.entry.status).toBe("disabled")
  })
})

describe("FR-009 / FR-023 编辑、类别迁移、乐观并发与索引失败隔离", () => {
  test("FR-023 类别跨常驻/资料边界时校验目标类别长度并迁移文件", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "preference", scope: "global", title: "偏好", body: "文".repeat(100) },
      options(T0),
    )
    expectOk(created)
    const ruledPath = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const knowledgePath = entryPath(root, USER_ID, "knowledge", "pm_aaaaaaaaaaaa")

    const moved = await updateEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { kind: "knowledge", body: "文".repeat(200), expected_updated_at: T0 },
      options(T1),
    )
    expectOk(moved)
    expect(moved.entry.kind).toBe("knowledge")
    expect(charLength(moved.entry.body)).toBe(200)
    expect(await exists(ruledPath)).toBe(false)
    expect(await exists(knowledgePath)).toBe(true)
    const index = await readIndex(root, USER_ID)
    expect(index.ok).toBe(true)
    if (!index.ok) return
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.kind).toBe("knowledge")
    expect(index.index.entries["pm_aaaaaaaaaaaa"]?.path).toBe("memory/knowledge/pm_aaaaaaaaaaaa.md")
    expect(index.index.usage.rules_count).toBe(0)

    const tooLongForRule = await updateEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { kind: "preference", expected_updated_at: T1 },
      options(T2),
    )
    expectFailure(tooLongForRule)
    expect(tooLongForRule.code).toBe("body_too_long")
    expect(await exists(knowledgePath)).toBe(true)
    expect(await exists(ruledPath)).toBe(false)
  })

  test("FR-009 乐观并发：旧 expected_updated_at 返回 conflict 与磁盘当前值，不覆盖", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      options(T0),
    )
    expectOk(created)
    const updated = await updateEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", expected_updated_at: T0 },
      options(T1),
    )
    expectOk(updated)
    const beforeConflict = await readIndex(root, USER_ID)
    expect(beforeConflict.ok).toBe(true)
    if (!beforeConflict.ok) return

    const stale = await updateEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "过期标题", expected_updated_at: T0 },
      options(T2),
    )
    expectFailure(stale)
    expect(stale.code).toBe("conflict")
    expect(stale.message).toBe("这条记忆已被修改，请刷新后再试")
    expect(stale.current_updated_at).toBe(T1)

    const afterConflict = await readIndex(root, USER_ID)
    expect(afterConflict.ok).toBe(true)
    if (!afterConflict.ok) return
    expect(afterConflict.index.entries["pm_aaaaaaaaaaaa"]?.title).toBe("新标题")
    expect(afterConflict.index.version).toBe(beforeConflict.index.version)
  })

  test("FR-023 更新无任何字段变更返回 bad_request", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      options(T0),
    )
    expectOk(created)
    const noop = await updateEntry(
      root,
      USER_ID,
      created.entry.id,
      { expected_updated_at: T0 },
      options(T1),
    )
    expectFailure(noop)
    expect(noop.code).toBe("bad_request")
  })

  test("FR-023 改作用域需提供 scope 或 kind；审计归类由 update 路径统一处理", async () => {
    const root = await tempDir()
    const created = await createEntry(
      root,
      USER_ID,
      { kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      options(T0),
    )
    expectOk(created)
    const empty = await rescopeEntry(
      root,
      USER_ID,
      created.entry.id,
      { expected_updated_at: T0 },
      options(T1),
    )
    expectFailure(empty)
    expect(empty.code).toBe("bad_request")
  })

  test("FR-009 索引写失败不影响条目真相：返回 index_stale，后续读取重建恢复", async () => {
    const root = await tempDir()
    const paths = personalMemoryPaths(root, USER_ID)
    const deps = {
      renameFile: async (from: string, to: string) => {
        if (to === paths.index) throw Object.assign(new Error("磁盘故障"), { code: "EIO" })
        await rename(from, to)
      },
    }
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      { ...options(T0), deps },
    )
    expectOk(created)
    expect(created.index_stale).toBe(true)
    expect(typeof created.warning).toBe("string")
    expect(await exists(entryPath(root, USER_ID, "knowledge", "pm_aaaaaaaaaaaa"))).toBe(true)
    expect(await exists(paths.index)).toBe(false)

    const read = await readIndex(root, USER_ID)
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.rebuilt).toBe(true)
    expect(read.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("active")
  })

  test("FR-009 条目文件写入失败返回 write_failed，不落条目也不建索引", async () => {
    const root = await tempDir()
    const paths = personalMemoryPaths(root, USER_ID)
    const deps = {
      renameFile: async () => {
        throw Object.assign(new Error("磁盘故障"), { code: "EIO" })
      },
    }
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      { ...options(T0), deps },
    )
    expectFailure(created)
    expect(created.code).toBe("write_failed")
    expect(await exists(entryPath(root, USER_ID, "knowledge", "pm_aaaaaaaaaaaa"))).toBe(false)
    expect(await exists(paths.index)).toBe(false)
  })
})

const AUDIT_BODY_SENTINEL = "AUDIT_BODY_SENTINEL_正文绝不进审计"
const AUDIT_REF_SENTINEL = "AUDIT_REF_SENTINEL_会话原值绝不进审计"
const AUDIT_TITLE_SENTINEL = "AUDIT_TITLE_SENTINEL_标题绝不进审计"

function auditContext(): {
  events: Audit.AuditEventInput[]
  warnings: string[]
  audit: {
    target: Audit.AuditTarget
    actor: { actorId: string; actorName: string; actorPoliceNo: string }
    record: (target: Audit.AuditTarget, event: Audit.AuditEventInput) => Promise<void>
    warn: (message: string, error?: unknown) => void
  }
} {
  const events: Audit.AuditEventInput[] = []
  const warnings: string[] = []
  return {
    events,
    warnings,
    audit: {
      target: { execute: async () => [] },
      actor: { actorId: "u_audit_entries", actorName: "测试民警", actorPoliceNo: "P000000" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: (message) => {
        warnings.push(message)
      },
    },
  }
}

describe("FR-022 条目生命周期审计挂接", () => {
  test("FR-022 新建/编辑/改作用域/停用/启用分别产生 7 动作中的对应事件，detail 只含白名单", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "preference",
        scope: "global",
        title: AUDIT_TITLE_SENTINEL,
        body: AUDIT_BODY_SENTINEL,
        source: { type: "conversation", ref: AUDIT_REF_SENTINEL },
      },
      { ...options(T0), audit: ctx.audit },
    )
    expectOk(created)
    expect(ctx.events.length).toBe(1)
    const createdEvent = ctx.events[0]!
    expect(createdEvent.action).toBe("personal_memory.create")
    expect(createdEvent.targetType).toBe("personal_memory_entry")
    expect(createdEvent.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(createdEvent.result).toBe("ok")
    expect(createdEvent.actorId).toBe("u_audit_entries")
    expect(createdEvent.occurredAt).toBe(Math.floor(Date.parse(T0) / 1000))
    expect(Object.keys(createdEvent.detail ?? {}).sort()).toEqual([
      "body_len",
      "kind",
      "scope",
      "source_type",
      "title_len",
    ])
    const serialized = JSON.stringify(ctx.events)
    expect(serialized.includes(AUDIT_BODY_SENTINEL)).toBe(false)
    expect(serialized.includes(AUDIT_REF_SENTINEL)).toBe(false)
    expect(serialized.includes(AUDIT_TITLE_SENTINEL)).toBe(false)

    const edited = await updateEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { title: "新标题", body: "新正文", expected_updated_at: T0 },
      { ...options(T1), audit: ctx.audit },
    )
    expectOk(edited)
    const editEvent = ctx.events[1]!
    expect(editEvent.action).toBe("personal_memory.update")
    expect(editEvent.detail?.change_type).toBe("edit")
    expect(editEvent.detail?.kind).toBe("preference")
    expect(editEvent.detail?.scope).toBe("global")

    const rescoped = await rescopeEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { scope: "project:proj-a", expected_updated_at: T1 },
      { ...options(T2), audit: ctx.audit },
    )
    expectOk(rescoped)
    const rescopeEvent = ctx.events[2]!
    expect(rescopeEvent.action).toBe("personal_memory.update")
    expect(rescopeEvent.detail?.change_type).toBe("rescope")
    expect(rescopeEvent.detail?.scope).toBe("project:proj-a")

    const disabled = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "manual", expected_updated_at: T2 },
      { ...options(T3), audit: ctx.audit },
    )
    expectOk(disabled)
    const disableEvent = ctx.events[3]!
    expect(disableEvent.action).toBe("personal_memory.disable")
    expect(disableEvent.detail).toEqual({
      kind: "preference",
      scope: "project:proj-a",
      reason: "manual",
    })

    const enabled = await enableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { expected_updated_at: T3 },
      { ...options(T4), audit: ctx.audit },
    )
    expectOk(enabled)
    const enableEvent = ctx.events[4]!
    expect(enableEvent.action).toBe("personal_memory.update")
    expect(enableEvent.detail?.change_type).toBe("enable")
    expect(ctx.warnings.length).toBe(0)
  })

  test("FR-022 软删除/找回/彻底删除分别记 delete 事件，彻底删除带墓碑标记", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "knowledge",
        scope: "global",
        title: AUDIT_TITLE_SENTINEL,
        body: AUDIT_BODY_SENTINEL,
      },
      { ...options(T0), audit: ctx.audit },
    )
    expectOk(created)
    const soft = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: false },
      { ...options(T1), audit: ctx.audit },
    )
    expectOk(soft)
    expect(ctx.events[1]!.action).toBe("personal_memory.delete")
    expect(ctx.events[1]!.detail).toEqual({ kind: "knowledge", scope: "global", mode: "soft" })

    const restored = await restoreEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      {},
      { ...options(T2), audit: ctx.audit },
    )
    expectOk(restored)
    expect(ctx.events[2]!.action).toBe("personal_memory.delete")
    expect(ctx.events[2]!.detail).toEqual({ kind: "knowledge", scope: "global", mode: "restore" })

    const refused = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: false },
      { ...options(T2), audit: ctx.audit },
    )
    expectFailure(refused)
    expect(ctx.events.length).toBe(3)

    const hard = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: true },
      { ...options(T3), audit: ctx.audit },
    )
    expectOk(hard)
    expect(ctx.events[3]!.action).toBe("personal_memory.delete")
    expect(ctx.events[3]!.detail).toEqual({
      kind: "knowledge",
      scope: "global",
      mode: "hard",
      tombstone: true,
    })
    const serialized = JSON.stringify(ctx.events)
    expect(serialized.includes(AUDIT_BODY_SENTINEL)).toBe(false)
    expect(serialized.includes(AUDIT_TITLE_SENTINEL)).toBe(false)
  })

  test("FR-022 更正记 update（change_type=correct，supersedes 指向旧条目，targetId 为新条目）", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "preference",
        scope: "global",
        title: AUDIT_TITLE_SENTINEL,
        body: AUDIT_BODY_SENTINEL,
      },
      { ...options(T0), audit: ctx.audit },
    )
    expectOk(created)
    const corrected = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      {
        id: "pm_bbbbbbbbbbbb",
        title: "更正标题",
        body: "更正正文",
        expected_updated_at: T0,
      },
      { ...options(T1), audit: ctx.audit },
    )
    expectOk(corrected)
    const event = ctx.events[1]!
    expect(event.action).toBe("personal_memory.update")
    expect(event.targetType).toBe("personal_memory_entry")
    expect(event.targetId).toBe("pm_bbbbbbbbbbbb")
    expect(event.detail).toEqual({
      kind: "preference",
      scope: "global",
      change_type: "correct",
      supersedes: "pm_aaaaaaaaaaaa",
    })
  })

  test("FR-022 精炼路径同样归档旧版并记 update（change_type=refine）", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "procedure",
        scope: "project:proj-a",
        title: "旧流程",
        body: "旧步骤",
      },
      { ...options(T0), audit: ctx.audit },
    )
    expectOk(created)
    const refined = await correctEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      {
        id: "pm_bbbbbbbbbbbb",
        title: "新流程",
        body: "新步骤",
        expected_updated_at: T0,
        changeType: "refine",
      },
      { ...options(T1), audit: ctx.audit },
    )
    expectOk(refined)
    expect(refined.entry.supersedes).toBe("pm_aaaaaaaaaaaa")
    const archived = await readIndex(root, USER_ID)
    expect(archived.ok).toBe(true)
    if (!archived.ok) return
    expect(archived.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("superseded")
    expect(archived.index.entries["pm_aaaaaaaaaaaa"]?.superseded_by).toBe("pm_bbbbbbbbbbbb")
    expect(ctx.events[1]?.detail?.change_type).toBe("refine")
    expect(ctx.events[1]?.detail?.supersedes).toBe("pm_aaaaaaaaaaaa")
  })

  test("FR-022 系统守卫拒绝受保护条目时留 denied 审计，业务拒绝不变", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_aaaaaaaaaaaa",
        kind: "iron_rule",
        scope: "global",
        title: AUDIT_TITLE_SENTINEL,
        body: AUDIT_BODY_SENTINEL,
        source: { type: "conversation", ref: AUDIT_REF_SENTINEL },
      },
      { ...options(T0), audit: ctx.audit },
    )
    expectOk(created)
    ctx.events.length = 0

    const denied = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { reason: "system" },
      { ...options(T1), origin: "system", audit: ctx.audit },
    )
    expectFailure(denied)
    expect(denied.code).toBe("protected_entry")
    expect(ctx.events.length).toBe(1)
    const event = ctx.events[0]!
    expect(event.action).toBe("personal_memory.disable")
    expect(event.result).toBe("denied")
    expect(event.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(event.detail).toEqual({ kind: "iron_rule", scope: "global", reason: "system" })
    const serialized = JSON.stringify(ctx.events)
    expect(serialized.includes(AUDIT_BODY_SENTINEL)).toBe(false)
    expect(serialized.includes(AUDIT_REF_SENTINEL)).toBe(false)

    const deniedDelete = await deleteEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { hard: true, confirm: true },
      { ...options(T1), origin: "system", audit: ctx.audit },
    )
    expectFailure(deniedDelete)
    expect(deniedDelete.code).toBe("protected_entry")
    expect(ctx.events.length).toBe(2)
    expect(ctx.events[1]!.action).toBe("personal_memory.delete")
    expect(ctx.events[1]!.result).toBe("denied")
    expect(ctx.events[1]!.detail).toEqual({
      kind: "iron_rule",
      scope: "global",
      mode: "hard",
      tombstone: true,
    })
  })

  test("FR-022 审计写入抛错被吞并记 warn，条目创建业务照常成功", async () => {
    const root = await tempDir()
    const warnings: string[] = []
    const created = await createEntry(
      root,
      USER_ID,
      { id: "pm_aaaaaaaaaaaa", kind: "knowledge", scope: "global", title: "标题", body: "正文" },
      {
        ...options(T0),
        audit: {
          target: { execute: async () => [] },
          actor: { actorId: "u_audit_entries", actorName: "测试民警", actorPoliceNo: "P000000" },
          record: async () => {
            throw new Error("审计库不可用")
          },
          warn: (message) => {
            warnings.push(message)
          },
        },
      },
    )
    expectOk(created)
    expect(await exists(entryPath(root, USER_ID, "knowledge", "pm_aaaaaaaaaaaa"))).toBe(true)
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.includes("审计写入失败，已忽略")).toBe(true)
    expect(warnings[0]!.includes("不阻断业务")).toBe(true)
  })
})
