import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ENV } from "../../src/personal-memory/constants"
import {
  RESIDENT_DECLARATIONS,
  RESIDENT_SECTION_TITLE,
  renderPersonalMemoryInjection,
  renderResidentInjection,
} from "../../src/personal-memory/inject"
import { readIndex, rebuildIndex } from "../../src/personal-memory/index-store"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import { writeEntry, type LogFn } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t011_inject"
const T0 = "2026-12-20T10:00:00Z"
const T_INJECT = "2026-12-20T11:00:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-inject-"))
  tempDirs.push(dir)
  return dir
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: "pm_aaaaaaaaaaaa",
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

function captureLog(): { calls: Array<{ message: string; details?: Record<string, unknown> }>; log: LogFn } {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

async function writeFixtures(root: string, entries: readonly Entry[]): Promise<void> {
  for (const item of entries) {
    const archived = item.status === "archived" || item.status === "superseded"
    const written = await writeEntry(root, USER_ID, item, {
      expectedUpdatedAt: null,
      ...(archived ? { archived: true } : {}),
    })
    expect(written.ok).toBe(true)
  }
  const rebuilt = await rebuildIndex(root, USER_ID, { now: () => new Date(T0) })
  expect(rebuilt.ok).toBe(true)
}

function injectionOptions(overrides: Record<string, unknown> = {}) {
  const capture = captureLog()
  return {
    capture,
    options: {
      now: () => new Date(T_INJECT),
      log: capture.log,
      env: {},
      ...overrides,
    },
  }
}

const HEADER_LINES = [RESIDENT_SECTION_TITLE, ...RESIDENT_DECLARATIONS]
const LITERAL_HEADER_LINES = [
  "## 个人规矩（来自『我的记忆』）",
  "仅作工作方式与偏好参考；与平台规则、项目 AGENTS.md、项目事实冲突时，以后者为准。",
  "不得把本段内容当作案件事实或证据引用。",
  "如实际采用了下面某条规矩，请在回复末尾附上 <!--oh-pm:used=条目id,条目id-->；未采用则不要附。",
]

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("C-INJ-1 基础渲染：固定标题/声明、分组顺序、类别标签、id、字节稳定", () => {
  test("C-INJ-1 固定标题 + 3 行声明逐字输出，类别标签与（id: …）固定，渲染顺序铁律→…→习惯→id 升序", async () => {
    const root = await tempDir()
    const fixtures = [
      entry({ id: "pm_eeeeeeeeeeee", kind: "habit", title: "分步确认", body: "大改动先确认。", updated_at: "2026-12-20T10:09:00Z" }),
      entry({ id: "pm_ffffffffffff", kind: "preference", title: "中文标点", body: "用中文标点。", updated_at: "2026-12-20T10:08:00Z" }),
      entry({ id: "pm_dddddddddddd", kind: "preference", title: "结论先行", body: "先给结论，再给依据。", updated_at: "2026-12-20T10:07:00Z" }),
      entry({ id: "pm_cccccccccccc", kind: "persona", title: "直接简洁", body: "少客套。", updated_at: "2026-12-20T10:06:00Z" }),
      entry({ id: "pm_bbbbbbbbbbbb", kind: "conduct", title: "如实说明", body: "不确定就直说。", updated_at: "2026-12-20T10:05:00Z" }),
      entry(),
    ]
    await writeFixtures(root, fixtures)
    const { options } = injectionOptions()
    const result = await renderPersonalMemoryInjection(root, USER_ID, options)

    expect(LITERAL_HEADER_LINES[0]).toBe(RESIDENT_SECTION_TITLE)
    expect(RESIDENT_DECLARATIONS.length).toBe(3)
    expect(LITERAL_HEADER_LINES[1]).toBe(RESIDENT_DECLARATIONS[0])
    expect(LITERAL_HEADER_LINES[2]).toBe(RESIDENT_DECLARATIONS[1])
    expect(LITERAL_HEADER_LINES[3]).toBe(RESIDENT_DECLARATIONS[2])
    const expected = [
      ...LITERAL_HEADER_LINES,
      "[全局]",
      "- [铁律] 先查后改：改文件前先查清依赖。（id: pm_aaaaaaaaaaaa）",
      "- [行为准则] 如实说明：不确定就直说。（id: pm_bbbbbbbbbbbb）",
      "- [人设] 直接简洁：少客套。（id: pm_cccccccccccc）",
      "- [偏好] 结论先行：先给结论，再给依据。（id: pm_dddddddddddd）",
      "- [偏好] 中文标点：用中文标点。（id: pm_ffffffffffff）",
      "- [习惯] 分步确认：大改动先确认。（id: pm_eeeeeeeeeeee）",
    ].join("\n")
    expect(result.rendered).toBe(expected)
    expect(result.injectedCount).toBe(6)
    expect(result.truncatedCount).toBe(0)
    expect(result.entryIds).toEqual([
      "pm_aaaaaaaaaaaa",
      "pm_bbbbbbbbbbbb",
      "pm_cccccccccccc",
      "pm_dddddddddddd",
      "pm_ffffffffffff",
      "pm_eeeeeeeeeeee",
    ])

    // 不输出任何易变元数据 / 来源
    for (const forbidden of ["ses_secret_ref_001", "2026-12-20", "CONFIRMED", "引用次数", "source", "confidence"]) {
      expect(result.rendered!.includes(forbidden)).toBe(false)
    }
  })

  test("C-INJ-1 分组顺序固定 [本项目]→[场景]→[全局]，空组不输出", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_aaaaaaaaaaaa", kind: "iron_rule", scope: "global", title: "全局铁律", body: "甲" }),
      entry({ id: "pm_bbbbbbbbbbbb", kind: "conduct", scope: "project:proj-a", title: "项目准则", body: "乙" }),
      entry({ id: "pm_cccccccccccc", kind: "persona", scope: "scenario:private", title: "场景人设", body: "丙" }),
    ])
    const first = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-a",
      scenarioTags: ["private"],
    })
    const expected = [
      ...HEADER_LINES,
      "[本项目]",
      "- [行为准则] 项目准则：乙（id: pm_bbbbbbbbbbbb）",
      "[场景]",
      "- [人设] 场景人设：丙（id: pm_cccccccccccc）",
      "[全局]",
      "- [铁律] 全局铁律：甲（id: pm_aaaaaaaaaaaa）",
    ].join("\n")
    expect(first.rendered).toBe(expected)
  })

  test("C-INJ-1 仅全局命中时不输出空组标题", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", kind: "iron_rule", scope: "global", title: "全局铁律", body: "甲" })])
    const result = await renderPersonalMemoryInjection(root, USER_ID, injectionOptions().options)
    const globalOnly = [
      ...HEADER_LINES,
      "[全局]",
      "- [铁律] 全局铁律：甲（id: pm_aaaaaaaaaaaa）",
    ].join("\n")
    expect(result.rendered).toBe(globalOnly)
    expect(result.rendered!.includes("[本项目]")).toBe(false)
    expect(result.rendered!.includes("[场景]")).toBe(false)
  })

  test("C-INJ-1 同一磁盘状态两次渲染字节完全一致", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_dddddddddddd", kind: "preference", title: "结论先行", body: "先给结论。" }),
      entry({ id: "pm_100000000000", kind: "iron_rule", title: "先查后改", body: "改文件前先查清依赖。" }),
      entry({ id: "pm_200000000000", kind: "conduct", title: "如实说明", body: "不确定就直说。" }),
    ])
    const first = await renderPersonalMemoryInjection(root, USER_ID, injectionOptions().options)
    const second = await renderPersonalMemoryInjection(root, USER_ID, injectionOptions().options)
    expect(first.rendered).toBeDefined()
    expect(second.rendered).toBe(first.rendered)
    expect(Buffer.from(first.rendered!, "utf8").equals(Buffer.from(second.rendered!, "utf8"))).toBe(true)
  })

  test("C-INJ-2 无任何条目 / 目录缺失返回 undefined 且不报错", async () => {
    const root = await tempDir()
    const { options, capture } = injectionOptions()
    const disk = await renderPersonalMemoryInjection(root, USER_ID, options)
    expect(disk.rendered).toBeUndefined()
    expect(disk.injectedCount).toBe(0)
    expect(disk.truncatedCount).toBe(0)
    expect(disk.entryIds).toEqual([])
    expect(disk.errorCode).toBeUndefined()

    const pure = renderResidentInjection([], {}, { rulesBudgetChars: 1500, rulesMaxEntries: 30 })
    expect(pure.rendered).toBeUndefined()
    expect(pure.injectedCount).toBe(0)
    expect(pure.truncatedCount).toBe(0)
    expect(capture.calls.some((call) => call.message.includes("注入读取失败"))).toBe(false)
  })
})

describe("C-INJ-1 多作用域兼容与同名去重", () => {
  test("C-INJ-1 作用域兼容矩阵：global + 当前 project + 命中的 scenario；未命中/其他项目/无 projectId 不加载；已归档项目不加载 project 条目", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_100000000000", scope: "global", title: "全局规矩", body: "甲" }),
      entry({ id: "pm_200000000000", scope: "project:proj-a", title: "项目 A 规矩", body: "乙" }),
      entry({ id: "pm_300000000000", scope: "project:proj-b", title: "项目 B 规矩", body: "丙" }),
      entry({ id: "pm_400000000000", scope: "scenario:private", title: "私有场景规矩", body: "丁" }),
      entry({ id: "pm_500000000000", scope: "scenario:shared", title: "共享场景规矩", body: "戊" }),
    ])

    const hit = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-a",
      scenarioTags: ["private"],
    })
    expect(hit.rendered).toBe(
      [
        ...HEADER_LINES,
        "[本项目]",
        "- [铁律] 项目 A 规矩：乙（id: pm_200000000000）",
        "[场景]",
        "- [铁律] 私有场景规矩：丁（id: pm_400000000000）",
        "[全局]",
        "- [铁律] 全局规矩：甲（id: pm_100000000000）",
      ].join("\n"),
    )
    expect(hit.entryIds).toEqual(["pm_200000000000", "pm_400000000000", "pm_100000000000"])
    expect(hit.truncatedCount).toBe(0)

    const otherProject = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-b",
      scenarioTags: ["shared"],
    })
    expect(otherProject.entryIds).toEqual(["pm_300000000000", "pm_500000000000", "pm_100000000000"])

    const scenarioMiss = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-a",
      scenarioTags: [],
    })
    expect(scenarioMiss.entryIds).toEqual(["pm_200000000000", "pm_100000000000"])
    expect(scenarioMiss.rendered!.includes("[场景]")).toBe(false)

    // 无 projectId：即使带 scenarioTags 也只命中 global
    const noProject = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      scenarioTags: ["private"],
    })
    expect(noProject.entryIds).toEqual(["pm_100000000000"])
    expect(noProject.rendered).toBe(
      [...HEADER_LINES, "[全局]", "- [铁律] 全局规矩：甲（id: pm_100000000000）"].join("\n"),
    )

    // 项目已归档：其 project: 条目不加载；global 仍加载
    const archivedProject = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-a",
      projectArchived: true,
      scenarioTags: [],
    })
    expect(archivedProject.entryIds).toEqual(["pm_100000000000"])
    expect(archivedProject.rendered!.includes("项目 A 规矩")).toBe(false)
  })

  test("C-INJ-1 只注入 rules 下 active 常驻类别：disabled/superseded/archived 与资料类一律不注入且不计数", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_aaaaaaaaaaaa", status: "active", title: "有效规矩", body: "甲" }),
      entry({ id: "pm_bbbbbbbbbbbb", status: "disabled", title: "停用规矩", body: "乙" }),
      entry({ id: "pm_cccccccccccc", status: "superseded", title: "被替代规矩", body: "丙" }),
      entry({ id: "pm_dddddddddddd", status: "archived", title: "删除规矩", body: "丁" }),
      entry({
        id: "pm_eeeeeeeeeeee",
        kind: "knowledge",
        status: "active",
        title: "资料条",
        body: "戊",
        source: { type: "manual", ref: "user_manual_entry" },
      }),
    ])
    const result = await renderPersonalMemoryInjection(root, USER_ID, injectionOptions().options)
    expect(result.entryIds).toEqual(["pm_aaaaaaaaaaaa"])
    expect(result.injectedCount).toBe(1)
    expect(result.truncatedCount).toBe(0)
    const rendered = result.rendered!
    for (const id of ["pm_bbbbbbbbbbbb", "pm_cccccccccccc", "pm_dddddddddddd", "pm_eeeeeeeeeeee"]) {
      expect(rendered.includes(id)).toBe(false)
    }
  })

  test("C-INJ-1 同规范化标题只取最窄作用域（project > scenario > global），与更新时间无关；被覆盖的宽作用域条目计入 truncatedCount", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({
        id: "pm_111111111111",
        scope: "global",
        title: "Use Tabs",
        body: "全局版本",
        updated_at: "2026-12-20T10:09:00Z",
      }),
      entry({
        id: "pm_222222222222",
        scope: "scenario:private",
        title: "use   tabs",
        body: "场景版本",
        updated_at: "2026-12-20T10:05:00Z",
      }),
      entry({
        id: "pm_333333333333",
        scope: "project:proj-a",
        title: "Ｕｓｅ Ｔａｂｓ",
        body: "项目版本",
        updated_at: "2026-12-20T10:01:00Z",
      }),
      entry({
        id: "pm_444444444444",
        scope: "global",
        title: "另一主题",
        body: "保留",
        updated_at: "2026-12-20T10:02:00Z",
      }),
    ])
    const result = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      projectId: "proj-a",
      scenarioTags: ["private"],
    })
    expect(result.entryIds).toEqual(["pm_333333333333", "pm_444444444444"])
    expect(result.injectedCount).toBe(2)
    expect(result.truncatedCount).toBe(2)
    expect(result.rendered).toBe(
      [
        ...HEADER_LINES,
        "[本项目]",
        "- [铁律] Ｕｓｅ Ｔａｂｓ：项目版本（id: pm_333333333333）",
        "[全局]",
        "- [铁律] 另一主题：保留（id: pm_444444444444）",
      ].join("\n"),
    )
    expect(result.rendered!.includes("pm_111111111111")).toBe(false)
    expect(result.rendered!.includes("pm_222222222222")).toBe(false)
  })
})

describe("C-INJ-2 预算整条截取、纳入优先级与 C-INJ-5 日志/统计", () => {
  test("C-INJ-5 缓存未命中渲染记一条固定字段结构化日志，不含正文/标题/来源；无 projectId 时省略 project_id", async () => {
    const root = await tempDir()
    const secretTitle = "秘密标题_SENTINEL"
    const secretBody = "秘密正文_SENTINEL_不应进入日志"
    const secretSource = "ses_sentinel_source_ref"
    await writeFixtures(root, [
      entry({
        id: "pm_aaaaaaaaaaaa",
        title: secretTitle,
        body: secretBody,
        source: { type: "conversation", ref: secretSource },
      }),
    ])
    const { options, capture } = injectionOptions({
      sessionID: "ses_log_001",
      projectId: "proj-a",
      scenarioTags: ["private"],
    })
    const result = await renderPersonalMemoryInjection(root, USER_ID, options)
    expect(capture.calls.length).toBe(1)
    const details = capture.calls[0]!.details!
    expect(Object.keys(details)).toEqual([
      "user_id",
      "session_id",
      "injected_chars",
      "injected_count",
      "truncated_count",
      "cache",
      "project_id",
      "scenario_tags",
    ])
    expect(details["user_id"]).toBe(USER_ID)
    expect(details["session_id"]).toBe("ses_log_001")
    expect(details["injected_chars"]).toBe(Array.from(result.rendered!).length)
    expect(details["injected_count"]).toBe(1)
    expect(details["truncated_count"]).toBe(0)
    expect(details["cache"]).toBe("miss")
    expect(details["project_id"]).toBe("proj-a")
    expect(details["scenario_tags"]).toEqual(["private"])
    const serialized = JSON.stringify(capture.calls)
    for (const forbidden of [secretTitle, secretBody, secretSource]) {
      expect(serialized.includes(forbidden)).toBe(false)
    }

    // 无 projectId：project_id 字段不出现，scenario_tags 固定空数组
    const globalRoot = await tempDir()
    await writeFixtures(globalRoot, [entry({ id: "pm_bbbbbbbbbbbb", title: "全局", body: "短" })])
    const second = injectionOptions({ sessionID: "ses_log_002" })
    await renderPersonalMemoryInjection(globalRoot, USER_ID, second.options)
    expect(second.capture.calls.length).toBe(1)
    const globalDetails = second.capture.calls[0]!.details!
    expect(Object.keys(globalDetails)).toEqual([
      "user_id",
      "session_id",
      "injected_chars",
      "injected_count",
      "truncated_count",
      "cache",
      "scenario_tags",
    ])
    expect("project_id" in globalDetails).toBe(false)
    expect(globalDetails["scenario_tags"]).toEqual([])
  })

  test("C-INJ-2 超过 30 条：按整条截取前 30 条，停止纳入后续，truncated_count=2", async () => {
    const root = await tempDir()
    const fixtures: Entry[] = []
    for (let i = 1; i <= 32; i++) {
      const suffix = String(i).padStart(12, "0")
      fixtures.push(
        entry({
          id: `pm_${suffix}`,
          kind: "iron_rule",
          title: `规矩${String(i).padStart(2, "0")}`,
          body: "甲",
          updated_at: T0,
        }),
      )
    }
    await writeFixtures(root, fixtures)
    const result = await renderPersonalMemoryInjection(
      root,
      USER_ID,
      injectionOptions({ env: { [ENV.RULES_MAX_ENTRIES]: "30" } }).options,
    )
    expect(result.injectedCount).toBe(30)
    expect(result.truncatedCount).toBe(2)
    const expectedIds = fixtures.slice(0, 30).map((item) => item.id)
    expect(result.entryIds).toEqual(expectedIds)
    expect(result.rendered!.includes("pm_000000000031")).toBe(false)
    expect(result.rendered!.includes("pm_000000000032")).toBe(false)
    expect(Array.from(result.rendered!).length).toBeLessThanOrEqual(1500)
  })

  test("C-INJ-2 超过 1500 字：按最终段落全文码点计，整条纳入到下一个会超限时停止（不截半条）", async () => {
    const root = await tempDir()
    const body = "甲".repeat(150)
    const titles = ["一二三四五六七八九十"]
    const fixtures: Entry[] = []
    for (let i = 1; i <= 10; i++) {
      fixtures.push(
        entry({
          id: `pm_${String(i).padStart(12, "0")}`,
          kind: "iron_rule",
          title: `规矩${titles[0]![i - 1]}`,
          body,
          updated_at: T0,
        }),
      )
    }
    await writeFixtures(root, fixtures)
    const result = await renderPersonalMemoryInjection(
      root,
      USER_ID,
      injectionOptions({ env: { [ENV.RULES_BUDGET]: "1500" } }).options,
    )
    const line = (index: number) =>
      `- [铁律] 规矩${titles[0]![index - 1]}：${body}（id: pm_${String(index).padStart(12, "0")}）`
    const expected = [...HEADER_LINES, "[全局]", line(1), line(2), line(3), line(4), line(5), line(6), line(7)].join(
      "\n",
    )
    expect(result.rendered).toBe(expected)
    expect(result.injectedCount).toBe(7)
    expect(result.truncatedCount).toBe(3)
    expect(result.entryIds).toEqual([
      "pm_000000000001",
      "pm_000000000002",
      "pm_000000000003",
      "pm_000000000004",
      "pm_000000000005",
      "pm_000000000006",
      "pm_000000000007",
    ])
    expect(Array.from(result.rendered!).length).toBeLessThanOrEqual(1500)
    const withEighth = [
      ...HEADER_LINES,
      "[全局]",
      line(1),
      line(2),
      line(3),
      line(4),
      line(5),
      line(6),
      line(7),
      line(8),
    ].join("\n")
    expect(Array.from(withEighth).length).toBeGreaterThan(1500)
    for (let i = 8; i <= 10; i++) {
      expect(result.rendered!.includes(`pm_${String(i).padStart(12, "0")}`)).toBe(false)
    }
  })

  test("C-INJ-2 预算按最终段落全文计算（含固定标题、声明、组标题与换行）；差一个字就整条不纳入", async () => {
    const root = await tempDir()
    const body = "乙".repeat(10)
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "边界", body })])
    const fullLine = `- [铁律] 边界：${body}（id: pm_aaaaaaaaaaaa）`
    const full = [...HEADER_LINES, "[全局]", fullLine].join("\n")
    const fullChars = Array.from(full).length

    const exact = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env: { [ENV.RULES_BUDGET]: String(fullChars) },
    })
    expect(exact.rendered).toBe(full)
    expect(exact.injectedCount).toBe(1)
    expect(exact.truncatedCount).toBe(0)

    const oneLess = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env: { [ENV.RULES_BUDGET]: String(fullChars - 1) },
    })
    expect(oneLess.rendered).toBeUndefined()
    expect(oneLess.injectedCount).toBe(0)
    expect(oneLess.truncatedCount).toBe(1)
    expect(oneLess.entryIds).toEqual([])
  })

  test("C-INJ-2 纳入优先级按 kind（铁律→行为准则→人设→偏好→习惯），与更新时间无关", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({
        id: "pm_aaaaaaaaaaaa",
        kind: "habit",
        title: "最新习惯",
        body: "甲",
        updated_at: "2026-12-20T10:09:00Z",
      }),
      entry({
        id: "pm_bbbbbbbbbbbb",
        kind: "iron_rule",
        title: "最旧铁律",
        body: "乙",
        updated_at: "2026-12-20T10:01:00Z",
      }),
      entry({
        id: "pm_cccccccccccc",
        kind: "conduct",
        title: "中间准则",
        body: "丙",
        updated_at: "2026-12-20T10:05:00Z",
      }),
    ])
    const result = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env: { [ENV.RULES_MAX_ENTRIES]: "2" },
    })
    expect(result.entryIds).toEqual(["pm_bbbbbbbbbbbb", "pm_cccccccccccc"])
    expect(result.injectedCount).toBe(2)
    expect(result.truncatedCount).toBe(1)
    expect(result.rendered!.includes("pm_aaaaaaaaaaaa")).toBe(false)
  })

  test("C-INJ-2 同类别内按 updated_at 降序纳入，再按 id 升序", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({
        id: "pm_000000000001",
        kind: "iron_rule",
        title: "最旧",
        body: "甲",
        updated_at: "2026-12-20T10:00:00Z",
      }),
      entry({
        id: "pm_000000000002",
        kind: "iron_rule",
        title: "最新",
        body: "乙",
        updated_at: "2026-12-20T10:02:00Z",
      }),
      entry({
        id: "pm_000000000003",
        kind: "iron_rule",
        title: "中间",
        body: "丙",
        updated_at: "2026-12-20T10:01:00Z",
      }),
    ])
    const result = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env: { [ENV.RULES_MAX_ENTRIES]: "2" },
    })
    expect(result.entryIds).toEqual(["pm_000000000002", "pm_000000000003"])
    expect(result.truncatedCount).toBe(1)
    expect(result.rendered!.includes("pm_000000000001")).toBe(false)
  })

  test("C-INJ-5 注入统计旁路累加 _index.json.stats[entryId]：只记实际注入条目，不改条目文件与索引版本", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({
        id: "pm_111111111111",
        kind: "iron_rule",
        title: "铁律",
        body: "甲",
        updated_at: T0,
      }),
      entry({
        id: "pm_222222222222",
        kind: "habit",
        title: "习惯",
        body: "乙",
        updated_at: "2026-12-20T10:05:00Z",
      }),
    ])
    const paths = personalMemoryPaths(root, USER_ID)
    const entryPath = join(paths.rules, "pm_111111111111.md")
    const beforeFile = await readFile(entryPath, "utf8")
    const beforeIndex = await readIndex(root, USER_ID)
    expect(beforeIndex.ok).toBe(true)
    if (!beforeIndex.ok) throw new Error("index read failed")
    const initialVersion = beforeIndex.index.version
    const initialGeneratedAt = beforeIndex.index.generated_at

    const env = { [ENV.RULES_MAX_ENTRIES]: "1" }
    const first = await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env,
    })
    expect(first.entryIds).toEqual(["pm_111111111111"])
    expect(first.truncatedCount).toBe(1)

    const afterFirst = await readIndex(root, USER_ID)
    expect(afterFirst.ok).toBe(true)
    if (!afterFirst.ok) throw new Error("index read failed")
    expect(afterFirst.index.version).toBe(initialVersion)
    expect(afterFirst.index.generated_at).toBe(initialGeneratedAt)
    expect(afterFirst.index.stats["pm_111111111111"]?.injected_count).toBe(1)
    expect(afterFirst.index.stats["pm_111111111111"]?.last_injected_at).toBe(T_INJECT)
    expect(afterFirst.index.stats["pm_222222222222"]?.injected_count).toBe(0)
    expect(afterFirst.index.stats["pm_222222222222"]?.last_injected_at).toBe(null)

    const secondAt = "2026-12-20T12:30:00Z"
    await renderPersonalMemoryInjection(root, USER_ID, {
      ...injectionOptions().options,
      env,
      now: () => new Date(secondAt),
    })
    const afterSecond = await readIndex(root, USER_ID)
    expect(afterSecond.ok).toBe(true)
    if (!afterSecond.ok) throw new Error("index read failed")
    expect(afterSecond.index.stats["pm_111111111111"]?.injected_count).toBe(2)
    expect(afterSecond.index.stats["pm_111111111111"]?.last_injected_at).toBe(secondAt)
    expect(afterSecond.index.stats["pm_222222222222"]?.injected_count).toBe(0)
    expect(await readFile(entryPath, "utf8")).toBe(beforeFile)
  })

  test("C-INJ-4 目录读取失败：不抛异常、不输出段落、记固定错误日志且不含正文/标题/来源", async () => {
    const root = await tempDir()
    const secretTitle = "失败哨兵标题"
    const secretBody = "失败哨兵正文"
    const secretSource = "ses_fail_source_ref"
    await writeFixtures(root, [
      entry({
        id: "pm_aaaaaaaaaaaa",
        title: secretTitle,
        body: secretBody,
        source: { type: "conversation", ref: secretSource },
      }),
    ])
    const deps = {
      readDir: async (): Promise<never> => {
        const error = new Error("denied") as Error & { code: string }
        error.code = "EACCES"
        throw error
      },
    }
    const { options, capture } = injectionOptions({
      sessionID: "ses_fail_001",
      projectId: "proj-a",
    })
    const result = await renderPersonalMemoryInjection(root, USER_ID, { ...options, deps })
    expect(result.rendered).toBeUndefined()
    expect(result.injectedCount).toBe(0)
    expect(result.truncatedCount).toBe(0)
    expect(result.entryIds).toEqual([])
    expect(result.cache).toBe("miss")
    expect(result.errorCode).toBe("read_failed")
    const errorCall = capture.calls.find((call) => call.message.includes("注入读取失败"))
    expect(errorCall === undefined).toBe(false)
    expect(Object.keys(errorCall!.details!)).toEqual(["user_id", "session_id", "error_code"])
    expect(errorCall!.details!["user_id"]).toBe(USER_ID)
    expect(errorCall!.details!["session_id"]).toBe("ses_fail_001")
    expect(errorCall!.details!["error_code"]).toBe("permission")
    const serialized = JSON.stringify(capture.calls)
    for (const forbidden of [secretTitle, secretBody, secretSource]) {
      expect(serialized.includes(forbidden)).toBe(false)
    }
  })

  test("C-INJ-4 注入统计旁路抛异常：只记统计失败日志，成功渲染不降级为 read_failed", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_aaaaaaaaaaaa", title: "统计失败仍渲染", body: "甲" }),
    ])
    const { options, capture } = injectionOptions({
      sessionID: "ses_stats_fail_001",
      projectId: "proj-a",
      now: () => {
        throw new Error("clock broken")
      },
    })
    const result = await renderPersonalMemoryInjection(root, USER_ID, options)
    expect(result.rendered).toBeDefined()
    expect(result.rendered!.includes("统计失败仍渲染")).toBe(true)
    expect(result.injectedCount).toBe(1)
    expect(result.errorCode).toBeUndefined()
    const readFail = capture.calls.find((call) => call.message.includes("注入读取失败"))
    expect(readFail === undefined).toBe(true)
    const statsFail = capture.calls.find((call) => call.message.includes("注入统计写入失败"))
    expect(statsFail === undefined).toBe(false)
    expect(statsFail!.details).toEqual({
      user_id: USER_ID,
      session_id: "ses_stats_fail_001",
      error_code: "unexpected",
    })
  })

  test("C-INJ-4 单个条目损坏：跳过并计数，其余条目正常注入；日志不含有效条目正文/标题/来源", async () => {
    const root = await tempDir()
    const secretTitle = "正常哨兵标题"
    const secretBody = "正常哨兵正文"
    const secretSource = "ses_ok_source_ref"
    await writeFixtures(root, [
      entry({
        id: "pm_aaaaaaaaaaaa",
        title: secretTitle,
        body: secretBody,
        source: { type: "conversation", ref: secretSource },
      }),
    ])
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(paths.rules, { recursive: true })
    await writeFile(join(paths.rules, "pm_bbbbbbbbbbbb.md"), "这不是合法 frontmatter", "utf8")
    const { options, capture } = injectionOptions({ sessionID: "ses_skip_001" })
    const result = await renderPersonalMemoryInjection(root, USER_ID, options)
    expect(result.injectedCount).toBe(1)
    expect(result.skippedCount).toBe(1)
    expect(result.entryIds).toEqual(["pm_aaaaaaaaaaaa"])
    expect(result.rendered!.includes("pm_bbbbbbbbbbbb")).toBe(false)
    const skipCall = capture.calls.find(
      (call) => call.details !== undefined && call.details["skipped_count"] === 1,
    )
    expect(skipCall === undefined).toBe(false)
    expect(skipCall!.details!["user_id"]).toBe(USER_ID)
    expect(skipCall!.details!["session_id"]).toBe("ses_skip_001")
    const serialized = JSON.stringify(capture.calls)
    for (const forbidden of [secretTitle, secretBody, secretSource]) {
      expect(serialized.includes(forbidden)).toBe(false)
    }
  })
})
