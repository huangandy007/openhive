import { afterEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ENV, type PersonalMemoryKind } from "../../src/personal-memory/constants"
import { serializeEntry } from "../../src/personal-memory/frontmatter"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import { runCheckup } from "../../src/personal-memory/checkup"
import type { Entry } from "../../src/personal-memory/types"
import type { StorageDeps } from "../../src/personal-memory/storage"

/**
 * 027 · 记忆体检领域模块（T016 / FR-049 / data-model §11.2 / C-API-4）。
 *
 * 六类问题固定枚举：broken_supersedes / invalid_scenario_tag / archived_project_ref /
 * missing_source / over_budget_rules / duplicate_title；只报告、不修复、不改盘。
 */

const USER_ID = "u_t016_checkup"
const NOW = new Date("2026-12-20T08:00:00.000Z")
const RECENT = "2026-12-01T00:00:00Z"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t016-checkup-"))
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

async function writeRaw(root: string, kind: PersonalMemoryKind, entryId: string, content: string): Promise<void> {
  const path = entryPath(root, USER_ID, kind, entryId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, "utf8")
}

function rawEntry(entryId: string, scope: string, sourceBlock: string): string {
  return [
    "---",
    `id: ${entryId}`,
    "kind: preference",
    `scope: ${scope}`,
    "status: active",
    `title: 原始条目${entryId}`,
    ...sourceBlock.split("\n"),
    "confidence: CONFIRMED",
    "confirmed_by: user",
    `confirmed_at: ${RECENT}`,
    `created_at: ${RECENT}`,
    `updated_at: ${RECENT}`,
    "supersedes: null",
    "superseded_by: null",
    "review_at: null",
    "---",
    "原始正文。",
    "",
  ].join("\n")
}

const INVALID_SCOPE_ID = "pm_invalidscope"
const MISSING_SOURCE_ID = "pm_missingsourc"

/** 六类问题各一份的夹具（5 个合法文件 + 2 个解析失败但可宽松检查的文件 = 7 个条目）。 */
async function sixIssuesFixture(root: string): Promise<void> {
  await writeEntries(root, [
    // 1: 断链 supersedes + 与 2 重复标题
    baseEntry(1, { title: "结论先行", supersedes: "pm_missing00000" }),
    // 2: 与 1 重复标题
    baseEntry(2, { title: "结论先行" }),
    // 3: 指向已归档项目（资料类，不计入常驻预算）
    baseEntry(3, {
      kind: "knowledge",
      scope: "project:proj_archived",
      title: "已归档项目知识",
    }),
    // 4: 指向不存在项目
    baseEntry(4, {
      kind: "knowledge",
      scope: "project:proj_missing",
      title: "不存在项目知识",
    }),
    // 5: 第三条常驻规则（环境把条数上限调成 2 触发超预算）
    baseEntry(5, { kind: "conduct", title: "常用准则" }),
  ])
  // 6: 无效场景标签（parseEntry 会以 invalid_scope 跳过，体检需宽松检出）
  await writeRaw(
    root,
    "preference",
    INVALID_SCOPE_ID,
    rawEntry(INVALID_SCOPE_ID, "scenario:unknown_tag", "source:\n  type: conversation\n  ref: ses_bad_scope"),
  )
  // 7: 缺少来源（parseEntry 会以 invalid_source 跳过，体检需宽松检出）
  await writeRaw(
    root,
    "preference",
    MISSING_SOURCE_ID,
    rawEntry(MISSING_SOURCE_ID, "global", 'source:\n  type: conversation\n  ref: ""'),
  )
}

const PROJECT_READER = async (projectIds: readonly string[]) => {
  const map = new Map<string, { archived?: boolean; exists?: boolean }>()
  for (const projectId of projectIds) {
    if (projectId === "proj_archived") map.set(projectId, { archived: true, exists: true })
    else if (projectId === "proj_missing") map.set(projectId, { archived: false, exists: false })
    else map.set(projectId, { archived: false, exists: true })
  }
  return map
}

describe("FR-049 · 记忆体检（checkup.ts）", () => {
  it("六类问题逐类检出（固定枚举），返回 checked_count 与问题条目 id", async () => {
    const root = await tempRoot()
    await sixIssuesFixture(root)

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: { [ENV.RULES_MAX_ENTRIES]: "2" },
      now: () => NOW,
      projectReader: PROJECT_READER,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.checked_count).toBe(7)
    expect(result.message).toBeUndefined()

    const types = new Set(result.issues.map((issue) => issue.type))
    expect(types).toEqual(
      new Set([
        "broken_supersedes",
        "invalid_scenario_tag",
        "archived_project_ref",
        "missing_source",
        "over_budget_rules",
        "duplicate_title",
      ]),
    )

    for (const issue of result.issues) {
      expect(typeof issue.message).toBe("string")
      expect(issue.message.length).toBeGreaterThan(0)
      expect(issue.entry_ids.length).toBeGreaterThan(0)
    }

    const idsOf = (type: string): string[] =>
      result.issues
        .filter((issue) => issue.type === type)
        .flatMap((issue) => issue.entry_ids)
    expect(idsOf("broken_supersedes")).toContain(id(1))
    expect(idsOf("invalid_scenario_tag")).toContain(INVALID_SCOPE_ID)
    expect(idsOf("archived_project_ref").sort()).toEqual([id(3), id(4)].sort())
    expect(idsOf("missing_source")).toContain(MISSING_SOURCE_ID)
    expect(idsOf("over_budget_rules").sort()).toEqual([id(1), id(2), id(5)].sort())
    expect(idsOf("duplicate_title").sort()).toEqual([id(1), id(2)].sort())
  })

  it("合法数据（无问题）返回明确空报告与「没有发现问题」", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(11, { title: "唯一标题甲" }),
      baseEntry(12, { kind: "knowledge", scope: "project:proj_ok", title: "唯一标题乙" }),
    ])

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      projectReader: async () => new Map([["proj_ok", { archived: false, exists: true }]]),
    })
    expect(result).toEqual({
      ok: true,
      checked_count: 2,
      issues: [],
      message: "没有发现问题",
    })
  })

  it("只报告不修复：零写盘原语调用、文件与内容原样保留、不创建索引", async () => {
    const root = await tempRoot()
    await sixIssuesFixture(root)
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
        throw new Error("体检不应写盘")
      },
      renameFile: async () => {
        writes.push("renameFile")
        throw new Error("体检不应写盘")
      },
      removeFile: async () => {
        writes.push("removeFile")
        throw new Error("体检不应写盘")
      },
      mkdirPath: async () => {
        writes.push("mkdirPath")
        throw new Error("体检不应写盘")
      },
    }

    const before = await snapshot()
    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: { [ENV.RULES_MAX_ENTRIES]: "2" },
      now: () => NOW,
      deps,
      projectReader: PROJECT_READER,
    })
    expect(result.ok).toBe(true)
    expect(writes).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect(before[paths.index]).toBeUndefined()
    // 损坏文件未被修复/删除
    expect(before[entryPath(root, USER_ID, "preference", INVALID_SCOPE_ID)]).toContain("unknown_tag")
    expect(before[entryPath(root, USER_ID, "preference", MISSING_SOURCE_ID)]).toContain('ref: ""')
  })

  it("over_budget_rules 按当前生效作用域计算：分属不同项目的规则合计超限但单项目未超时不误报", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(21, { kind: "conduct", scope: "project:proj_a", title: "项目甲规则" }),
      baseEntry(22, { kind: "conduct", scope: "project:proj_b", title: "项目乙规则" }),
    ])

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: { [ENV.RULES_MAX_ENTRIES]: "1" },
      now: () => NOW,
      projectReader: async () =>
        new Map([
          ["proj_a", { archived: false, exists: true }],
          ["proj_b", { archived: false, exists: true }],
        ]),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // 每个项目生效作用域各自只有 1 条，不超上限；全库总量 2 条不得冒充超预算
    expect(result.issues.some((issue) => issue.type === "over_budget_rules")).toBe(false)
  })

  it("读取失败返回固定 read_failed（不吞错）", async () => {
    const root = await tempRoot()
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(dirname(paths.root), { recursive: true })
    await writeFile(paths.root, "not a directory", "utf8")

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result).toEqual({ ok: false, code: "read_failed", message: "读取失败" })
  })

  it("项目状态读源失败返回固定 read_failed", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(31, { kind: "knowledge", scope: "project:proj_x", title: "项目知识" }),
    ])
    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      projectReader: async () => {
        throw new Error("星河专案敏感读取失败")
      },
    })
    expect(result).toEqual({ ok: false, code: "read_failed", message: "读取失败" })
  })

  it("空目录返回 checked_count: 0 与无问题报告", async () => {
    const root = await tempRoot()
    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result).toEqual({
      ok: true,
      checked_count: 0,
      issues: [],
      message: "没有发现问题",
    })
  })

  it("项目状态读源失败时即使未注入 log 也记固定字段默认日志（不泄露异常正文）", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(32, { kind: "knowledge", scope: "project:proj_x", title: "项目知识" }),
    ])
    const originalWarn = console.warn
    const calls: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      calls.push(args)
    }
    try {
      const result = await runCheckup({
        root,
        userId: USER_ID,
        env: {},
        now: () => NOW,
        projectReader: async () => {
          const error = new Error("体检状态敏感读取失败") as Error & { code?: string }
          error.code = "ECONNRESET"
          throw error
        },
      })
      expect(result).toEqual({ ok: false, code: "read_failed", message: "读取失败" })
    } finally {
      console.warn = originalWarn
    }
    const failureCalls = calls.filter(
      (args) => typeof args[0] === "string" && args[0].includes("体检项目状态读取失败"),
    )
    expect(failureCalls.length).toBeGreaterThan(0)
    const text = JSON.stringify(failureCalls)
    expect(text.includes("敏感读取失败")).toBe(false)
    for (const args of failureCalls) {
      expect(args[1]).toEqual({ error_code: "ECONNRESET" })
    }
  })

  it("损坏条目二次读取失败按 fail-closed 返回 read_failed 并记固定字段日志", async () => {
    const root = await tempRoot()
    await writeEntries(root, [baseEntry(33, { title: "合法条目" })])
    await writeRaw(
      root,
      "preference",
      INVALID_SCOPE_ID,
      rawEntry(INVALID_SCOPE_ID, "scenario:unknown_tag", "source:\n  type: conversation\n  ref: ses_bad_scope"),
    )
    let rawReads = 0
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const deps: StorageDeps = {
      readText: async (path) => {
        if (path.endsWith(`${INVALID_SCOPE_ID}.md`)) {
          rawReads += 1
          if (rawReads > 1) {
            const error = new Error("损坏条目敏感错误正文") as Error & { code?: string }
            error.code = "EACCES"
            throw error
          }
        }
        return readFile(path, "utf8")
      },
    }
    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      deps,
      log: (message: string, details?: Record<string, unknown>) => {
        logs.push(details === undefined ? { message } : { message, details })
      },
    })
    expect(result).toEqual({ ok: false, code: "read_failed", message: "读取失败" })
    const text = JSON.stringify(logs)
    expect(text.includes("损坏条目敏感错误正文")).toBe(false)
    expect(logs.some((entry) => entry.details?.["error_code"] === "EACCES")).toBe(true)
  })

  it("over_budget_rules 按真实生效上下文计算：全局 + 项目 + 派生场景标签合并超限时报告", async () => {
    const root = await tempRoot()
    const entries: Entry[] = [
      baseEntry(100, { kind: "conduct", scope: "global", title: "全局规则" }),
    ]
    for (let i = 0; i < 16; i++) {
      entries.push(
        baseEntry(101 + i, {
          kind: "conduct",
          scope: "project:proj_shared_ctx",
          title: `项目规则${i}`,
        }),
      )
    }
    for (let i = 0; i < 14; i++) {
      entries.push(
        baseEntry(117 + i, {
          kind: "conduct",
          scope: "scenario:shared",
          title: `场景规则${i}`,
        }),
      )
    }
    await writeEntries(root, entries)

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: { [ENV.RULES_MAX_ENTRIES]: "30" },
      now: () => NOW,
      projectReader: async () =>
        new Map([["proj_shared_ctx", { archived: false, exists: true, type: "shared" }]]),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const over = result.issues.filter((issue) => issue.type === "over_budget_rules")
    expect(over.length).toBeGreaterThan(0)
    expect(over.flatMap((issue) => issue.entry_ids).sort()).toEqual(
      entries.map((entry) => entry.id).sort(),
    )
    expect(over.some((issue) => issue.message.includes("31 条"))).toBe(true)
  })

  it("over_budget_rules 排除已归档项目的 project 条目（注入时不加载，不得计入超预算）", async () => {
    const root = await tempRoot()
    await writeEntries(root, [
      baseEntry(140, { kind: "conduct", scope: "global", title: "全局规则归档场景" }),
      baseEntry(141, { kind: "conduct", scope: "project:proj_arch_ctx", title: "归档项目规则" }),
    ])

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: { [ENV.RULES_MAX_ENTRIES]: "1" },
      now: () => NOW,
      projectReader: async () =>
        new Map([["proj_arch_ctx", { archived: true, exists: true, type: "private" }]]),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.issues.some((issue) => issue.type === "over_budget_rules")).toBe(false)
    expect(result.issues.some((issue) => issue.type === "archived_project_ref")).toBe(true)
  })

  it("over_budget_rules 按 5000 字预算报告超限（条数未超也检出）", async () => {
    const root = await tempRoot()
    const longBody = "规".repeat(140)
    const entries: Entry[] = []
    for (let i = 0; i < 40; i++) {
      entries.push(
        baseEntry(150 + i, { kind: "conduct", title: `字数预算规则${i}`, body: longBody }),
      )
    }
    await writeEntries(root, entries)

    const result = await runCheckup({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const over = result.issues.filter((issue) => issue.type === "over_budget_rules")
    expect(over.length).toBeGreaterThan(0)
    const issue = over[0]
    expect(issue.entry_ids.slice().sort()).toEqual(entries.map((entry) => entry.id).sort())
    const match = /^常驻规则超出上限（40 条、(\d+) 字）/.exec(issue.message)
    expect(match !== null).toBe(true)
    if (match !== null) expect(Number(match[1])).toBeGreaterThan(5000)
  })
})
