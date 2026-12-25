import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { charLength, serializeEntry } from "../../src/personal-memory/frontmatter"
import {
  initPersonalMemoryDirectory,
  mergeIndexStats,
  readIndex,
  rebuildIndex,
} from "../../src/personal-memory/index-store"
import {
  DIRECTORY_NAMES,
  ENV,
  FILE_NAMES,
} from "../../src/personal-memory/constants"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import { writeEntry, type StorageDeps } from "../../src/personal-memory/storage"
import type { Entry, IndexFile } from "../../src/personal-memory/types"

const USER_ID = "u_t003_index"
const PREF_ID = "pm_a1b2c3d4e5f6"
const RULE_ID = "pm_bbbbbbbbbbbb"
const DISABLED_ID = "pm_cccccccccccc"
const ARCHIVED_ID = "pm_dddddddddddd"
const KNOWLEDGE_ID = "pm_eeeeeeeeeeee"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-index-"))
  tempDirs.push(dir)
  return dir
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: PREF_ID,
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

function options(now = "2026-12-20T11:00:00Z", env: Record<string, string | undefined> = {}) {
  return { now: () => new Date(now), env }
}

function parseIndex(text: string): IndexFile {
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试读取自己写入的索引 JSON
  return JSON.parse(text) as IndexFile
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("测试夹具应为对象")
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试内已校验为普通对象
  return value as Record<string, unknown>
}

function errno(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe("FR-003 / FR-009 目录初始化", () => {
  test("FR-003 初始化创建固定目录树、说明文件、冲突/提升占位与首版索引", async () => {
    const root = await tempDir()
    const result = await initPersonalMemoryDirectory(root, USER_ID, options())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const paths = personalMemoryPaths(root, USER_ID)
    expect(result.root).toBe(paths.root)

    const expectedDirs = [
      paths.root,
      paths.rules,
      paths.memory,
      join(paths.memory, DIRECTORY_NAMES.experiences),
      join(paths.memory, DIRECTORY_NAMES.procedures),
      join(paths.memory, DIRECTORY_NAMES.knowledge),
      join(paths.memory, DIRECTORY_NAMES.methods),
      paths.inbox,
      paths.archive,
    ]
    for (const dir of expectedDirs) {
      const info = await stat(dir)
      expect(info.isDirectory()).toBe(true)
    }

    const rootEntries = await readdir(paths.root)
    expect(rootEntries.includes(FILE_NAMES.readme)).toBe(true)
    expect(rootEntries.includes(FILE_NAMES.agents)).toBe(true)
    expect(rootEntries.includes(FILE_NAMES.conflicts)).toBe(true)
    expect(rootEntries.includes(FILE_NAMES.promotions)).toBe(true)
    expect(rootEntries.includes(FILE_NAMES.index)).toBe(true)

    const index = parseIndex(await readFile(paths.index, "utf8"))
    expect(index.version).toBe(1)
    expect(index.generated_at).toBe("2026-12-20T11:00:00Z")
    expect(index.entries).toEqual({})
    expect(index.stats).toEqual({})
    expect(index.usage).toEqual({
      rules_chars: 0,
      rules_count: 0,
      rules_budget_chars: 5000,
      rules_budget_count: 50,
      rules_truncated_count: 0,
    })

    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试读取自己写入的占位 JSON
    const conflicts = JSON.parse(await readFile(paths.conflicts, "utf8")) as {
      version: number
      conflicts: unknown[]
    }
    expect(conflicts).toEqual({ version: 1, conflicts: [] })
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试读取自己写入的占位 JSON
    const promotions = JSON.parse(await readFile(paths.promotions, "utf8")) as {
      version: number
      promotions: unknown[]
    }
    expect(promotions).toEqual({ version: 1, promotions: [] })
  })

  test("FR-052 使用说明.md 含定位语与三条隐私承诺、导出导入删除入口，且无内部术语", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const paths = personalMemoryPaths(root, USER_ID)
    const readme = await readFile(paths.readme, "utf8")

    expect(readme).toContain("项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走")
    expect(readme).toContain("仅本人可见")
    expect(readme).toContain("管理员默认只看元数据")
    expect(readme).toContain("管理员不能改删")
    expect(readme).toContain("案件事实、证据、业务数据永不进入")
    expect(readme).toContain("随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存")
    expect(readme).toContain("导出")
    expect(readme).toContain("导入")
    expect(readme).toContain("彻底删除")

    const lower = readme.toLowerCase()
    for (const term of ["frontmatter", "scope", "proposal", "fingerprint"]) {
      expect(lower.includes(term)).toBe(false)
    }
  })

  test("FR-035 AGENTS.md ≤800 字且说明目录用途；重复初始化不覆盖已有说明与索引版本", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const paths = personalMemoryPaths(root, USER_ID)
    const agents = await readFile(paths.agents, "utf8")
    expect(charLength(agents)).toBeLessThanOrEqual(800)
    expect(agents.length).toBeGreaterThan(0)
    expect(agents).toContain("案件事实")

    await writeFile(paths.readme, "# 用户自定义说明\n", "utf8")
    const second = await initPersonalMemoryDirectory(root, USER_ID, options("2026-12-20T12:00:00Z"))
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(await readFile(paths.readme, "utf8")).toBe("# 用户自定义说明\n")
    const indexAfterSecond = parseIndex(await readFile(paths.index, "utf8"))
    expect(indexAfterSecond.version).toBe(1)
    expect(indexAfterSecond.generated_at).toBe("2026-12-20T11:00:00Z")
  })
})

describe("FR-003 / FR-009 索引重建、版本号与统计合并", () => {
  test("FR-003 重建写入条目索引并 version+1，usage 按渲染契约记录全量 active 常驻条数与预算快照", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry({
      id: PREF_ID,
      review_at: "2027-01-01T00:00:00Z",
      supersedes: RULE_ID,
    })
    const rule = entry({
      id: RULE_ID,
      kind: "iron_rule",
      scope: "project:0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f",
      title: "先查后改",
      body: "改文件前先查清依赖",
      source: { type: "manual", ref: "u_xxx" },
    })
    const disabled = entry({
      id: DISABLED_ID,
      kind: "conduct",
      status: "disabled",
      title: "语气克制",
      body: "不评价",
    })
    const archived = entry({
      id: ARCHIVED_ID,
      status: "archived",
      title: "旧偏好",
      body: "旧内容",
    })
    const knowledge = entry({
      id: KNOWLEDGE_ID,
      kind: "knowledge",
      title: "口径",
      body: "知识",
      source: { type: "project", ref: "proj-123" },
    })

    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    expect((await writeEntry(root, USER_ID, rule, { expectedUpdatedAt: null })).ok).toBe(true)
    expect((await writeEntry(root, USER_ID, disabled, { expectedUpdatedAt: null })).ok).toBe(true)
    expect((await writeEntry(root, USER_ID, archived, { expectedUpdatedAt: null, archived: true })).ok).toBe(true)
    expect((await writeEntry(root, USER_ID, knowledge, { expectedUpdatedAt: null })).ok).toBe(true)

    const prefPath = entryPath(root, USER_ID, pref.kind, pref.id)
    const rulePath = entryPath(root, USER_ID, rule.kind, rule.id)
    const bytesBefore = new Map<string, string>()
    for (const file of [prefPath, rulePath]) bytesBefore.set(file, await readFile(file, "utf8"))

    const env = {
      [ENV.RULES_BUDGET]: "1234",
      [ENV.RULES_MAX_ENTRIES]: "20",
    }
    const rebuilt = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z", env))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.index_stale).toBe(false)
    expect(rebuilt.index.version).toBe(2)
    expect(rebuilt.index.generated_at).toBe("2026-12-20T11:30:00Z")
    expect(Object.keys(rebuilt.index.entries).sort()).toEqual(
      [PREF_ID, RULE_ID, DISABLED_ID, ARCHIVED_ID, KNOWLEDGE_ID].sort(),
    )

    const prefIndex = rebuilt.index.entries[PREF_ID]
    expect(prefIndex).toEqual({
      id: PREF_ID,
      kind: "preference",
      scope: "global",
      status: "active",
      title: pref.title,
      path: `rules/${PREF_ID}.md`,
      title_len: charLength(pref.title),
      body_len: charLength(pref.body),
      updated_at: pref.updated_at,
      review_at: "2027-01-01T00:00:00Z",
      supersedes: RULE_ID,
      superseded_by: null,
      source_type: "conversation",
    })
    expect(rebuilt.index.entries[ARCHIVED_ID].path).toBe(
      `_archive/rules/${ARCHIVED_ID}.md`,
    )
    expect(rebuilt.index.entries[KNOWLEDGE_ID].path).toBe(
      `memory/knowledge/${KNOWLEDGE_ID}.md`,
    )

    const expectedResidentSection = [
      "## 个人规矩（来自『我的记忆』）",
      "仅作工作方式与偏好参考；与平台规则、项目 AGENTS.md、项目事实冲突时，以后者为准。",
      "不得把本段内容当作案件事实或证据引用。",
      "如实际采用了下面某条规矩，请在回复末尾附上 <!--oh-pm:used=条目id,条目id-->；未采用则不要附。",
      "[本项目]",
      `- [铁律] 先查后改：改文件前先查清依赖（id: ${RULE_ID}）`,
      "[全局]",
      `- [偏好] 结论先行：先给结论，再给依据。（id: ${PREF_ID}）`,
    ].join("\n")
    expect(rebuilt.index.usage).toEqual({
      rules_chars: charLength(expectedResidentSection),
      rules_count: 2,
      rules_budget_chars: 1234,
      rules_budget_count: 20,
      rules_truncated_count: 0,
    })
    for (const id of [PREF_ID, RULE_ID, DISABLED_ID, ARCHIVED_ID, KNOWLEDGE_ID]) {
      expect(rebuilt.index.stats[id]).toEqual({
        search_hits: 0,
        get_hits: 0,
        injected_count: 0,
        last_injected_at: null,
        last_hit_at: null,
      })
    }

    // 索引落盘且不残留临时文件；条目文件字节未改。
    const paths = personalMemoryPaths(root, USER_ID)
    expect(parseIndex(await readFile(paths.index, "utf8"))).toEqual(rebuilt.index)
    expect((await readdir(paths.root)).filter((name) => name.includes(".tmp-")).length).toBe(0)
    for (const [file, bytes] of bytesBefore) {
      expect(await readFile(file, "utf8")).toBe(bytes)
    }

    // 同一磁盘状态再次重建：version 再 +1，除 generated_at 与 version 外一致。
    const again = await rebuildIndex(root, USER_ID, options("2026-12-20T12:00:00Z", env))
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.index.version).toBe(3)
    expect(again.index.generated_at).toBe("2026-12-20T12:00:00Z")
    expect(again.index.entries).toEqual(rebuilt.index.entries)
    expect(again.index.stats).toEqual(rebuilt.index.stats)
    expect(again.index.usage).toEqual(rebuilt.index.usage)
  })

  test("FR-003 同一 id 同时存在于活跃区与归档区时索引保留活跃条目", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const active = entry()
    const archived = entry({
      status: "archived",
      title: "归档旧版",
      updated_at: "2026-12-20T10:05:00Z",
    })
    expect((await writeEntry(root, USER_ID, active, { expectedUpdatedAt: null })).ok).toBe(true)
    expect(
      (await writeEntry(root, USER_ID, archived, { expectedUpdatedAt: null, archived: true })).ok,
    ).toBe(true)

    const rebuilt = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z"))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.index.entries[active.id]).toEqual({
      id: active.id,
      kind: active.kind,
      scope: active.scope,
      status: active.status,
      title: active.title,
      path: `rules/${active.id}.md`,
      title_len: charLength(active.title),
      body_len: charLength(active.body),
      updated_at: active.updated_at,
      review_at: active.review_at,
      supersedes: active.supersedes,
      superseded_by: active.superseded_by,
      source_type: active.source.type,
    })
  })

  test("FR-003 并发 mergeIndexStats 串行化，不互相覆盖统计", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const items = [
      entry(),
      entry({ id: RULE_ID, kind: "iron_rule", title: "规矩", body: "正文" }),
      entry({ id: KNOWLEDGE_ID, kind: "knowledge", title: "知识", body: "内容" }),
      entry({ id: "pm_ffffffffffff", kind: "method", title: "方法", body: "步骤" }),
    ]
    for (const item of items) {
      expect((await writeEntry(root, USER_ID, item, { expectedUpdatedAt: null })).ok).toBe(true)
    }
    const rebuilt = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z"))
    expect(rebuilt.ok).toBe(true)

    const results = await Promise.all(
      items.map((item, index) =>
        mergeIndexStats(
          root,
          USER_ID,
          { [item.id]: { search_hits: index + 1 } },
          options("2026-12-20T12:00:00Z"),
        ),
      ),
    )
    for (const result of results) expect(result.ok).toBe(true)

    const paths = personalMemoryPaths(root, USER_ID)
    const final = parseIndex(await readFile(paths.index, "utf8"))
    for (const [index, item] of items.entries()) {
      expect(final.stats[item.id].search_hits).toBe(index + 1)
    }
  })

  test("FR-003 merge 与 rebuild 并发交错：version 不回退、新条目与统计不丢", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry()
    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    const initialRebuild = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z"))
    expect(initialRebuild.ok).toBe(true)

    const rule = entry({ id: RULE_ID, kind: "iron_rule", title: "新规矩", body: "新正文" })
    expect((await writeEntry(root, USER_ID, rule, { expectedUpdatedAt: null })).ok).toBe(true)

    const paths = personalMemoryPaths(root, USER_ID)
    let indexRenames = 0
    const deps: StorageDeps = {
      renameFile: async (from, to) => {
        if (to === paths.index) {
          indexRenames += 1
          if (indexRenames === 1) await new Promise((resolve) => setTimeout(resolve, 100))
        }
        await rename(from, to)
      },
    }

    const mergePromise = mergeIndexStats(
      root,
      USER_ID,
      { [PREF_ID]: { search_hits: 7 } },
      { ...options("2026-12-20T12:00:00Z"), deps },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    const rebuildPromise = rebuildIndex(root, USER_ID, {
      ...options("2026-12-20T12:01:00Z"),
      deps,
    })
    const [merged, rebuilt] = await Promise.all([mergePromise, rebuildPromise])
    expect(merged.ok).toBe(true)
    expect(rebuilt.ok).toBe(true)

    const final = parseIndex(await readFile(paths.index, "utf8"))
    expect(final.version).toBeGreaterThanOrEqual(3)
    expect(final.entries[PREF_ID].id).toBe(PREF_ID)
    expect(final.entries[RULE_ID].id).toBe(RULE_ID)
    expect(final.stats[PREF_ID].search_hits).toBe(7)
  })

  test("FR-003 stats 旁路合并：保留已有键、不 bump version、重建后仍保留", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry()
    const rule = entry({ id: RULE_ID, kind: "iron_rule", title: "规矩", body: "正文" })
    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    expect((await writeEntry(root, USER_ID, rule, { expectedUpdatedAt: null })).ok).toBe(true)
    const rebuilt = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z"))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.index.version).toBe(2)

    const merged = await mergeIndexStats(
      root,
      USER_ID,
      {
        [PREF_ID]: {
          search_hits: 3,
          get_hits: 1,
          injected_count: 2,
          last_injected_at: "2026-12-20T11:40:00Z",
          last_hit_at: "2026-12-20T11:45:00Z",
        },
        [RULE_ID]: { injected_count: 5, last_injected_at: "2026-12-20T11:50:00Z" },
        pm_ffffffffffff: { search_hits: 99 },
      },
      options("2026-12-20T13:00:00Z"),
    )
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.index_stale).toBe(false)
    expect([...merged.updated].sort()).toEqual([PREF_ID, RULE_ID].sort())
    expect(merged.index.version).toBe(2)
    expect(merged.index.generated_at).toBe("2026-12-20T11:30:00Z")
    expect(merged.index.stats[PREF_ID]).toEqual({
      search_hits: 3,
      get_hits: 1,
      injected_count: 2,
      last_injected_at: "2026-12-20T11:40:00Z",
      last_hit_at: "2026-12-20T11:45:00Z",
    })
    expect(merged.index.stats[RULE_ID]).toEqual({
      search_hits: 0,
      get_hits: 0,
      injected_count: 5,
      last_injected_at: "2026-12-20T11:50:00Z",
      last_hit_at: null,
    })
    expect(Object.prototype.hasOwnProperty.call(merged.index.stats, "pm_ffffffffffff")).toBe(false)

    const paths = personalMemoryPaths(root, USER_ID)
    expect(parseIndex(await readFile(paths.index, "utf8")).stats).toEqual(merged.index.stats)

    // 重建后 stats 仍保留。
    const afterRebuild = await rebuildIndex(root, USER_ID, options("2026-12-20T12:00:00Z"))
    expect(afterRebuild.ok).toBe(true)
    if (!afterRebuild.ok) return
    expect(afterRebuild.index.version).toBe(3)
    expect(afterRebuild.index.stats[PREF_ID].search_hits).toBe(3)
    expect(afterRebuild.index.stats[RULE_ID].injected_count).toBe(5)
  })

  test("FR-003 目录缺失时 readIndex 返回空索引不建目录；mergeIndexStats 不建目录", async () => {
    const root = await tempDir()
    const read = await readIndex(root, USER_ID, options())
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.directoryMissing).toBe(true)
    expect(read.rebuilt).toBe(false)
    expect(read.index.version).toBe(1)
    expect(read.index.entries).toEqual({})
    const paths = personalMemoryPaths(root, USER_ID)
    expect((await stat(paths.root).catch(() => null)) === null).toBe(true)

    const merged = await mergeIndexStats(root, USER_ID, { [PREF_ID]: { search_hits: 1 } }, options())
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.directoryMissing).toBe(true)
    expect(merged.updated).toEqual([])
    expect((await stat(paths.root).catch(() => null)) === null).toBe(true)
  })
})

describe("FR-003 / FR-009 损坏索引重建与条目真相不受影响", () => {
  test("FR-003 索引 JSON 结构损坏 / 完全乱码 / 缺失时读取触发重建", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry()
    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    const prefPath = entryPath(root, USER_ID, pref.kind, pref.id)
    const entryBytes = await readFile(prefPath, "utf8")
    const paths = personalMemoryPaths(root, USER_ID)

    // 结构损坏但还能看出旧 version=5。
    await writeFile(paths.index, JSON.stringify({ version: 5 }), "utf8")
    const rebuilt = await readIndex(root, USER_ID, options("2026-12-20T11:00:00Z"))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.rebuilt).toBe(true)
    expect(rebuilt.index.version).toBe(6)
    expect(rebuilt.index.entries[PREF_ID].title).toBe(pref.title)
    expect(await readFile(prefPath, "utf8")).toBe(entryBytes)
    expect(parseIndex(await readFile(paths.index, "utf8")).version).toBe(6)

    // 完全乱码：无法取旧版本，从 1 起重建。
    await writeFile(paths.index, "不是 JSON", "utf8")
    const garbage = await readIndex(root, USER_ID, options("2026-12-20T11:05:00Z"))
    expect(garbage.ok).toBe(true)
    if (!garbage.ok) return
    expect(garbage.rebuilt).toBe(true)
    expect(garbage.index.version).toBe(1)
    expect(garbage.index.entries[PREF_ID].id).toBe(PREF_ID)

    // 索引缺失：读取触发重建并落盘。
    await rm(paths.index, { force: true })
    const missing = await readIndex(root, USER_ID, options("2026-12-20T11:10:00Z"))
    expect(missing.ok).toBe(true)
    if (!missing.ok) return
    expect(missing.rebuilt).toBe(true)
    expect(missing.index.version).toBe(1)
    expect(parseIndex(await readFile(paths.index, "utf8")).entries[PREF_ID].id).toBe(PREF_ID)
    expect(await readFile(prefPath, "utf8")).toBe(entryBytes)
  })

  test("FR-003 索引缓存条目结构损坏 / 路径非法 / 键不一致时读取触发重建", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry()
    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    const rebuilt = await rebuildIndex(root, USER_ID, options("2026-12-20T11:30:00Z"))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    const baseline = JSON.stringify(rebuilt.index)
    const paths = personalMemoryPaths(root, USER_ID)

    const corruptions: ReadonlyArray<readonly [string, (doc: Record<string, unknown>) => void]> = [
      [
        "缺 title",
        (doc) => {
          delete asRecord(asRecord(doc.entries)[PREF_ID]).title
        },
      ],
      [
        "entries 键与 id 不一致",
        (doc) => {
          const entries = asRecord(doc.entries)
          entries["pm_ffffffffffff"] = entries[PREF_ID]
          delete entries[PREF_ID]
        },
      ],
      [
        "条目 id 不合法",
        (doc) => {
          const entries = asRecord(doc.entries)
          const item = asRecord(entries[PREF_ID])
          item.id = "not-an-entry-id"
          delete entries[PREF_ID]
          entries["not-an-entry-id"] = item
        },
      ],
      [
        "path 越界",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).path = "../../etc/passwd"
        },
      ],
      [
        "path 与类别/编号不一致",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).path = `memory/knowledge/${PREF_ID}.md`
        },
      ],
      [
        "kind 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).kind = "secret"
        },
      ],
      [
        "status 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).status = "pending"
        },
      ],
      [
        "scope 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).scope = "team:abc"
        },
      ],
      [
        "updated_at 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).updated_at = "2026-12-20 11:00:00"
        },
      ],
      [
        "review_at 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).review_at = "not-a-time"
        },
      ],
      [
        "supersedes 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).supersedes = "pm_bad"
        },
      ],
      [
        "source_type 非法",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).source_type = "other"
        },
      ],
      [
        "title_len 非数字",
        (doc) => {
          asRecord(asRecord(doc.entries)[PREF_ID]).title_len = "4"
        },
      ],
      [
        "stats 数值非法",
        (doc) => {
          asRecord(asRecord(doc.stats)[PREF_ID]).search_hits = "3"
        },
      ],
      [
        "stats 时间非法",
        (doc) => {
          asRecord(asRecord(doc.stats)[PREF_ID]).last_hit_at = "not-a-time"
        },
      ],
      [
        "generated_at 非法",
        (doc) => {
          doc.generated_at = "2026-12-20 11:30:00"
        },
      ],
    ]

    for (const [name, mutate] of corruptions) {
      const doc = asRecord(JSON.parse(baseline))
      mutate(doc)
      await writeFile(paths.index, JSON.stringify(doc), "utf8")
      const read = await readIndex(root, USER_ID, options("2026-12-20T12:00:00Z"))
      if (!read.ok) throw new Error(`用例「${name}」应成功读取`)
      if (!read.rebuilt) throw new Error(`用例「${name}」应触发重建`)
      expect(read.index.entries[PREF_ID].title).toBe(pref.title)
      expect(read.index.generated_at).toBe("2026-12-20T12:00:00Z")
    }
  })

  test("FR-003 损坏条目跳过并记日志，不影响其它条目与索引；不删除/不改写原文件", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const good = entry()
    expect((await writeEntry(root, USER_ID, good, { expectedUpdatedAt: null })).ok).toBe(true)
    const badPath = entryPath(root, USER_ID, "iron_rule", RULE_ID)
    const badText = "---\nid: pm_bbbbbbbbbbbb\nkind: secret\n---\n坏条目\n"
    await writeFile(badPath, badText, "utf8")
    const logs: string[] = []
    const read = await rebuildIndex(root, USER_ID, {
      ...options("2026-12-20T11:00:00Z"),
      log: (message) => logs.push(message),
    })
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(Object.keys(read.index.entries)).toEqual([PREF_ID])
    expect(read.skipped.length).toBe(1)
    expect(read.skipped[0].relativePath).toBe(`rules/${RULE_ID}.md`)
    expect(logs.some((message) => message.includes(`rules/${RULE_ID}.md`))).toBe(true)
    expect(await readFile(badPath, "utf8")).toBe(badText)
  })

  test("FR-003 索引写失败只记日志并返回 index_stale，条目真相可读", async () => {
    const root = await tempDir()
    expect((await initPersonalMemoryDirectory(root, USER_ID, options())).ok).toBe(true)
    const pref = entry()
    expect((await writeEntry(root, USER_ID, pref, { expectedUpdatedAt: null })).ok).toBe(true)
    const paths = personalMemoryPaths(root, USER_ID)
    const before = await readFile(paths.index, "utf8")
    const logs: string[] = []
    const failingDeps: StorageDeps = {
      renameFile: async () => {
        throw errno("EIO", "rename failed")
      },
    }
    const rebuilt = await rebuildIndex(root, USER_ID, {
      ...options("2026-12-20T11:30:00Z"),
      deps: failingDeps,
      log: (message) => logs.push(message),
    })
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.index_stale).toBe(true)
    expect(rebuilt.index.version).toBe(2)
    expect(rebuilt.index.entries[PREF_ID].id).toBe(PREF_ID)
    expect(logs.length).toBeGreaterThan(0)
    expect(await readFile(paths.index, "utf8")).toBe(before)
    expect((await readdir(paths.root)).filter((name) => name.includes(".tmp-")).length).toBe(0)

    // 条目真相仍可直接读取。
    const disk = await readFile(entryPath(root, USER_ID, pref.kind, pref.id), "utf8")
    expect(disk).toBe(serializeEntry(pref))
  })

  test("FR-003 根目录不可读（不是目录）时 readIndex 返回 read_failed", async () => {
    const root = await tempDir()
    const paths = personalMemoryPaths(root, USER_ID)
    await mkdir(join(root, USER_ID, ".openhive"), { recursive: true })
    await writeFile(paths.root, "不是目录", "utf8")
    const result = await readIndex(root, USER_ID, options())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("read_failed")
  })
})
