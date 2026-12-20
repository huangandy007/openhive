import { afterEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { charLength, serializeEntry } from "../../src/personal-memory/frontmatter"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import { suggestTidy } from "../../src/personal-memory/tidy"
import type { Entry } from "../../src/personal-memory/types"
import type { StorageDeps } from "../../src/personal-memory/storage"

/**
 * 027 · 整理建议领域模块（T016 / FR-048 / data-model §11.1 / C-API-4）。
 *
 * 离线确定性：固定时钟 + 文件夹具，不联网、不调用真实模型。
 */

const USER_ID = "u_t016_tidy"
const NOW = new Date("2026-12-20T08:00:00.000Z")
const RECENT = "2026-12-01T00:00:00Z"
const STALE = "2026-01-01T00:00:00Z"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t016-tidy-"))
  tempDirs.push(dir)
  return dir
}

function id(n: number): string {
  return `pm_${String(n).padStart(12, "0")}`
}

function baseEntry(n: number, overrides: Partial<Entry> = {}): Entry {
  return {
    id: id(n),
    kind: "preference",
    scope: "global",
    status: "active",
    title: `条目${n}`,
    body: `正文${n}。`,
    source: { type: "conversation", ref: `ses_${n}` },
    confidence: "CONFIRMED",
    confirmed_by: "user",
    confirmed_at: RECENT,
    created_at: RECENT,
    updated_at: RECENT,
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

async function writeEntries(root: string, entries: readonly Entry[]): Promise<void> {
  for (const entry of entries) {
    const path = entryPath(root, USER_ID, entry.kind, entry.id)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, serializeEntry(entry), "utf8")
  }
}

/** 一条每类都恰好有一个候选的夹具。 */
function allFourKindsFixture(): Entry[] {
  return [
    // merge_similar：同类同作用域，说法相近
    baseEntry(1, { title: "回复先给结论", body: "回答问题时先给结论，再列依据。" }),
    baseEntry(2, { title: "回复先给结论。", body: "回答问题时先给结论，再补充依据。" }),
    // downgrade_scope：非铁律/人设、来源是项目、全局的条目
    baseEntry(3, {
      kind: "conduct",
      scope: "global",
      source: { type: "project", ref: "proj_alpha" },
      title: "项目内先看目录",
      body: "操作项目时先看目录结构。",
    }),
    // archive_disable：长时间未更新的 active 条目
    baseEntry(4, {
      kind: "habit",
      title: "旧习惯",
      body: "以前的工作习惯。",
      created_at: "2025-12-01T00:00:00Z",
      updated_at: STALE,
      confirmed_at: STALE,
    }),
    // fix_contradiction：同类同作用域、结论相反
    baseEntry(5, { title: "回复使用表格", body: "回答问题时使用表格呈现。" }),
    baseEntry(6, { title: "回复使用表格", body: "回答问题时不要使用表格呈现。" }),
  ]
}

describe("FR-048 · 整理建议（tidy.ts）", () => {
  it("四类建议各一条：类型/理由/条目 id/提议动作符合契约，只建议不改内容", async () => {
    const root = await tempRoot()
    const entries = allFourKindsFixture()
    await writeEntries(root, entries)

    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const suggestions = result.suggestions
    expect(suggestions.length).toBeLessThanOrEqual(5)
    expect(suggestions.map((s) => s.type).sort()).toEqual([
      "archive_disable",
      "downgrade_scope",
      "fix_contradiction",
      "merge_similar",
    ])

    for (const suggestion of suggestions) {
      expect(suggestion.id).toMatch(/^tg_[a-z0-9]{12}$/)
      expect(["merge_similar", "downgrade_scope", "archive_disable", "fix_contradiction"]).toContain(
        suggestion.type,
      )
      expect(suggestion.entry_ids.length).toBeGreaterThan(0)
      for (const entryId of suggestion.entry_ids) {
        expect(entries.some((entry) => entry.id === entryId)).toBe(true)
      }
      expect(typeof suggestion.reason).toBe("string")
      expect(charLength(suggestion.reason)).toBeGreaterThan(0)
      expect(charLength(suggestion.reason)).toBeLessThanOrEqual(100)
      // 理由面向用户，不出现内部英文术语
      for (const jargon of ["merge_similar", "downgrade_scope", "archive_disable", "fix_contradiction", "entry_ids", "scope", "iron_rule", "persona"]) {
        expect(suggestion.reason.includes(jargon)).toBe(false)
      }
      expect(suggestion.proposed_changes.target_entry_id).toBeDefined()
      expect(suggestion.entry_ids).toContain(suggestion.proposed_changes.target_entry_id)
      expect(["edit", "disable", "correct"]).toContain(suggestion.proposed_changes.action)
    }

    const byType = (type: string) => suggestions.find((s) => s.type === type)
    expect(byType("merge_similar")?.entry_ids.slice().sort()).toEqual([id(1), id(2)])
    expect(byType("merge_similar")?.proposed_changes).toMatchObject({
      action: "edit",
      target_entry_id: id(1),
    })
    expect(byType("downgrade_scope")?.entry_ids).toEqual([id(3)])
    expect(byType("downgrade_scope")?.proposed_changes).toMatchObject({
      target_entry_id: id(3),
      scope: "project:proj_alpha",
    })
    expect(byType("archive_disable")?.entry_ids).toEqual([id(4)])
    expect(byType("archive_disable")?.proposed_changes).toMatchObject({
      target_entry_id: id(4),
      action: "disable",
    })
    expect(byType("fix_contradiction")?.entry_ids.slice().sort()).toEqual([id(5), id(6)])
  })

  it("候选超过 5 条时最多返回 5 条", async () => {
    const root = await tempRoot()
    const entries: Entry[] = []
    // 3 组近似 = 3 条 merge；3 条旧条目 = 3 条 archive；3 条可降级 = 3 条 downgrade；2 组矛盾 = 2 条 fix
    for (let i = 0; i < 3; i++) {
      const base = 100 + i * 10
      entries.push(
        baseEntry(base, { title: `偏好条目${i}`, body: `偏好正文${i}，先给结论。` }),
        baseEntry(base + 1, { title: `偏好条目${i}`, body: `偏好正文${i}，先给结论。` }),
        baseEntry(base + 2, {
          kind: "habit",
          title: `旧习惯${i}`,
          body: `旧习惯正文${i}。`,
          created_at: "2025-12-01T00:00:00Z",
          updated_at: STALE,
          confirmed_at: STALE,
        }),
        baseEntry(base + 3, {
          kind: "conduct",
          scope: "global",
          source: { type: "project", ref: `proj_${i}` },
          title: `项目习惯${i}`,
          body: `项目工作方式${i}。`,
        }),
        baseEntry(base + 4, { title: `回复用表格${i}`, body: `回答时使用表格${i}。` }),
        baseEntry(base + 5, { title: `回复用表格${i}`, body: `回答时不要使用表格${i}。` }),
      )
    }
    await writeEntries(root, entries)

    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.suggestions.length).toBe(5)
    expect(new Set(result.suggestions.map((s) => s.id)).size).toBe(5)
    // 轮询四类：前 4 条覆盖四类，第 5 条回头补第一类
    expect(new Set(result.suggestions.map((s) => s.type))).toEqual(
      new Set(["merge_similar", "downgrade_scope", "archive_disable", "fix_contradiction"]),
    )
    for (const suggestion of result.suggestions) {
      expect(charLength(suggestion.reason)).toBeLessThanOrEqual(100)
    }
  })

  it("铁律与人设绝不进入降级建议（即使来源是项目且作用域为 global）", async () => {
    const root = await tempRoot()
    const entries = [
      baseEntry(201, {
        kind: "iron_rule",
        scope: "global",
        source: { type: "project", ref: "proj_alpha" },
        title: "不得编造事实",
        body: "不得编造任何事实。",
      }),
      baseEntry(202, {
        kind: "persona",
        scope: "global",
        source: { type: "project", ref: "proj_beta" },
        title: "表达简洁",
        body: "回答保持简洁。",
      }),
      baseEntry(203, {
        kind: "conduct",
        scope: "global",
        source: { type: "project", ref: "proj_gamma" },
        title: "项目内先看目录",
        body: "操作项目时先看目录结构。",
      }),
    ]
    await writeEntries(root, entries)

    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const downgrades = result.suggestions.filter((s) => s.type === "downgrade_scope")
    expect(downgrades.length).toBeGreaterThan(0)
    for (const suggestion of downgrades) {
      expect(suggestion.entry_ids.includes(id(201))).toBe(false)
      expect(suggestion.entry_ids.includes(id(202))).toBe(false)
    }
    expect(downgrades.some((s) => s.entry_ids.includes(id(203)))).toBe(true)

    // 只有铁律/人设时，不产生任何降级建议
    const root2 = await tempRoot()
    await writeEntries(root2, entries.slice(0, 2))
    const result2 = await suggestTidy({
      root: root2,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result2.ok).toBe(true)
    if (!result2.ok) return
    expect(result2.suggestions.some((s) => s.type === "downgrade_scope")).toBe(false)
  })

  it("只读：零写盘原语调用、目录文件与内容不变、不创建索引文件", async () => {
    const root = await tempRoot()
    await writeEntries(root, allFourKindsFixture())
    const paths = personalMemoryPaths(root, USER_ID)

    async function snapshot(): Promise<Record<string, string>> {
      const output: Record<string, string> = {}
      const walk = async (dir: string): Promise<void> => {
        const children = await readdir(dir, { withFileTypes: true })
        for (const child of children) {
          const full = join(dir, child.name)
          if (child.isDirectory()) await walk(full)
          else output[full] = await readFile(full, "utf8")
        }
      }
      await walk(paths.root)
      return output
    }

    const writes: string[] = []
    const deps: StorageDeps = {
      openFile: async () => {
        writes.push("openFile")
        throw new Error("整理建议不应写盘")
      },
      renameFile: async () => {
        writes.push("renameFile")
        throw new Error("整理建议不应写盘")
      },
      removeFile: async () => {
        writes.push("removeFile")
        throw new Error("整理建议不应写盘")
      },
      mkdirPath: async () => {
        writes.push("mkdirPath")
        throw new Error("整理建议不应写盘")
      },
    }

    const before = await snapshot()
    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      deps,
    })
    expect(result.ok).toBe(true)
    expect(writes).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect(before[paths.index]).toBeUndefined()
  })

  it("读取失败返回固定 read_failed（只读、不吞错）", async () => {
    const root = await tempRoot()
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(dirname(paths.root), { recursive: true })
    await writeFile(paths.root, "not a directory", "utf8")

    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result).toEqual({ ok: false, code: "read_failed", message: "读取失败" })
  })

  it("空目录/无条目返回 ok 且 suggestions 为空", async () => {
    const root = await tempRoot()
    const result = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result).toEqual({ ok: true, suggestions: [] })
  })

  it("now() 抛出异常时回退当前时间并记固定字段日志（不泄露异常正文）", async () => {
    const root = await tempRoot()
    await writeEntries(root, [baseEntry(901, { title: "普通条目", body: "普通正文。" })])
    const originalWarn = console.warn
    const calls: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      calls.push(args)
    }
    try {
      const result = await suggestTidy({
        root,
        userId: USER_ID,
        env: {},
        now: () => {
          const error = new Error("整理时钟敏感正文") as Error & { code?: string }
          error.code = "E_CLOCK"
          throw error
        },
      })
      expect(result).toEqual({ ok: true, suggestions: [] })
    } finally {
      console.warn = originalWarn
    }
    const nowCalls = calls.filter((args) => typeof args[0] === "string" && args[0].includes("时间"))
    expect(nowCalls.length).toBeGreaterThan(0)
    const text = JSON.stringify(nowCalls)
    expect(text.includes("整理时钟敏感正文")).toBe(false)
    expect(
      nowCalls.some((args) => {
        const details = args[1]
        return (
          typeof details === "object" &&
          details !== null &&
          "error_code" in details &&
          details.error_code === "E_CLOCK"
        )
      }),
    ).toBe(true)
  })

  it("否定词「别」有界匹配：特别/个别/分别/别的 不误判为矛盾", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(301, { title: "报告格式", body: "特别关注重点章节。" }),
      baseEntry(302, { title: "报告格式说明", body: "关注重点章节。" }),
      baseEntry(303, { title: "上报要求", body: "个别情况要上报。" }),
      baseEntry(304, { title: "上报要求说明", body: "情况要上报。" }),
      baseEntry(305, { title: "台账处理", body: "分别处理两个台账。" }),
      baseEntry(306, { title: "台账处理方式", body: "处理两个台账。" }),
      baseEntry(307, { title: "复核要求", body: "别的项目先复核。" }),
      baseEntry(308, { title: "复核要求说明", body: "项目先复核。" }),
    ])

    const result = await suggestTidy({ root, userId: USER_ID, env: {}, now: () => NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.suggestions.some((s) => s.type === "fix_contradiction")).toBe(false)
    const mergedIds = result.suggestions
      .filter((s) => s.type === "merge_similar")
      .map((s) => s.entry_ids.slice().sort().join(","))
      .sort()
    expect(mergedIds).toEqual(
      [
        [id(301), id(302)].sort().join(","),
        [id(303), id(304)].sort().join(","),
        [id(305), id(306)].sort().join(","),
        [id(307), id(308)].sort().join(","),
      ].sort(),
    )
  })

  it("含 特别 等词的真正否定仍识别为矛盾，且词内的别不被当作否定剥离", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(311, { title: "报告关注", body: "特别关注重点章节。" }),
      baseEntry(312, { title: "报告关注", body: "不要特别关注重点章节。" }),
    ])
    const result = await suggestTidy({ root, userId: USER_ID, env: {}, now: () => NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const contradiction = result.suggestions.find((s) => s.type === "fix_contradiction")
    expect(contradiction?.entry_ids.slice().sort()).toEqual([id(311), id(312)].sort())
  })

  it("铁律与人设也不进入停用归档建议（长期未更新也不建议停用）", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(401, {
        kind: "iron_rule",
        title: "不得编造事实",
        body: "不得编造任何事实。",
        created_at: STALE,
        updated_at: STALE,
        confirmed_at: STALE,
      }),
      baseEntry(402, {
        kind: "persona",
        title: "表达简洁",
        body: "回答保持简洁。",
        created_at: STALE,
        updated_at: STALE,
        confirmed_at: STALE,
      }),
      baseEntry(403, {
        kind: "habit",
        title: "旧习惯",
        body: "以前的工作习惯。",
        created_at: STALE,
        updated_at: STALE,
        confirmed_at: STALE,
      }),
    ])
    const result = await suggestTidy({ root, userId: USER_ID, env: {}, now: () => NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const archive = result.suggestions.filter((s) => s.type === "archive_disable")
    expect(archive.length).toBe(1)
    expect(archive[0]?.entry_ids).toEqual([id(403)])
    for (const suggestion of result.suggestions) {
      expect(suggestion.entry_ids.includes(id(401))).toBe(false)
      expect(suggestion.entry_ids.includes(id(402))).toBe(false)
    }
  })

  it("archive_disable 理由按 review_at 到期与长期未更新区分，review_at 未到期时回退 updated_at", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(501, {
        kind: "habit",
        title: "到期复查习惯",
        body: "按复查时间提醒。",
        updated_at: RECENT,
        confirmed_at: STALE,
        created_at: STALE,
        review_at: "2026-12-10T00:00:00Z",
      }),
      baseEntry(502, {
        kind: "habit",
        title: "未来复查旧习惯",
        body: "复查时间还没到。",
        created_at: STALE,
        updated_at: STALE,
        confirmed_at: STALE,
        review_at: "2027-01-01T00:00:00Z",
      }),
      baseEntry(503, {
        kind: "habit",
        title: "长期未更新习惯",
        body: "很久没有更新了。",
        created_at: STALE,
        updated_at: STALE,
        confirmed_at: STALE,
        review_at: null,
      }),
    ])
    const result = await suggestTidy({ root, userId: USER_ID, env: {}, now: () => NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byId = (entryId: string) =>
      result.suggestions.find(
        (s) => s.type === "archive_disable" && s.entry_ids.includes(entryId),
      )
    const due = byId(id(501))
    const futureReview = byId(id(502))
    const stale = byId(id(503))
    expect(due).toBeDefined()
    expect(futureReview).toBeDefined()
    expect(stale).toBeDefined()
    expect(due?.reason.includes("复查")).toBe(true)
    expect(due?.reason).not.toBe(stale?.reason)
    expect(futureReview?.reason).toBe(stale?.reason)
    for (const suggestion of [due, futureReview, stale]) {
      expect(charLength(suggestion?.reason ?? "")).toBeGreaterThan(0)
      expect(charLength(suggestion?.reason ?? "")).toBeLessThanOrEqual(100)
    }
  })

  it("focus 可选字段不改变离线确定性建议结果", async () => {
    const root = await tempRoot()
    await writeEntries(root, allFourKindsFixture())
    const plain = await suggestTidy({ root, userId: USER_ID, env: {}, now: () => NOW })
    const focused = await suggestTidy({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      focus: "merge_similar",
    })
    expect(plain.ok).toBe(true)
    expect(focused).toEqual(plain)
  })
})
