import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createInjectionCache,
  computeInjectionFingerprint,
  deleteSessionInjectedEntryIds,
  getPersonalMemoryInjection,
  getSessionInjectedEntryIds,
  clearSessionInjectedEntryIds,
  recordSessionInjectedEntryIds,
  type CachedInjection,
  type InjectionCache,
} from "../../src/personal-memory/inject-cache"
import { readIndex, rebuildIndex } from "../../src/personal-memory/index-store"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import {
  resolveStorageDeps,
  writeEntry,
  type LogFn,
  type StorageDeps,
} from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"

const USER_ID = "u_t011_cache"
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:01:00Z"
const T_INJECT = "2026-12-20T11:00:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-cache-"))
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
    source: { type: "conversation", ref: "ses_cache_ref" },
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

async function writeFixtures(root: string, entries: readonly Entry[], userId = USER_ID): Promise<void> {
  for (const item of entries) {
    const written = await writeEntry(root, userId, item, { expectedUpdatedAt: null })
    expect(written.ok).toBe(true)
  }
  const rebuilt = await rebuildIndex(root, userId, { now: () => new Date(T0) })
  expect(rebuilt.ok).toBe(true)
}

function spyDeps(): { deps: StorageDeps; ruleReads: string[] } {
  const base = resolveStorageDeps()
  const ruleReads: string[] = []
  const deps: StorageDeps = {
    ...base,
    readText: async (path: string) => {
      if (path.endsWith(".md") && path.includes("rules")) ruleReads.push(path)
      return base.readText(path)
    },
  }
  return { deps, ruleReads }
}

function baseOptions(overrides: Record<string, unknown> = {}) {
  return {
    env: {},
    now: () => new Date(T_INJECT),
    sessionID: "ses_cache_1",
    projectId: "proj-a",
    scenarioTags: ["private"],
    ...overrides,
  }
}

afterEach(async () => {
  clearSessionInjectedEntryIds()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("C-INJ-3 注入缓存：指纹、命中不重渲染、失效重建、旁路 entryIds", () => {
  test("C-INJ-3 未改盘面命中缓存：不重新读取 rules 文件，返回字节一致、cache=hit，日志记 hit，统计不重复累加", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_aaaaaaaaaaaa", kind: "iron_rule", scope: "global", title: "全局铁律", body: "甲" }),
      entry({ id: "pm_bbbbbbbbbbbb", kind: "conduct", scope: "project:proj-a", title: "项目准则", body: "乙" }),
    ])
    const { deps, ruleReads } = spyDeps()
    const cache = createInjectionCache()
    const capture = captureLog()

    const first = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions(),
      deps,
      log: capture.log,
      cache,
    })
    expect(first.cache).toBe("miss")
    expect(first.rendered).toBeDefined()
    expect(ruleReads.length).toBeGreaterThan(0)
    const readsAfterFirst = ruleReads.length
    expect(capture.calls.length).toBe(1)
    expect(capture.calls[0]!.details!["cache"]).toBe("miss")

    const second = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions(),
      deps,
      log: capture.log,
      cache,
    })
    expect(second.cache).toBe("hit")
    expect(second.rendered).toBe(first.rendered)
    expect(second.injectedCount).toBe(first.injectedCount)
    expect(second.injectedChars).toBe(first.injectedChars)
    expect(second.truncatedCount).toBe(first.truncatedCount)
    expect(second.entryIds).toEqual(first.entryIds)
    expect(ruleReads.length).toBe(readsAfterFirst)
    expect(capture.calls.length).toBe(2)
    const hitDetails = capture.calls[1]!.details!
    expect(hitDetails["cache"]).toBe("hit")
    expect(hitDetails["injected_chars"]).toBe(first.injectedChars)
    expect(hitDetails["injected_count"]).toBe(first.injectedCount)
    expect(hitDetails["truncated_count"]).toBe(first.truncatedCount)
    expect(hitDetails["session_id"]).toBe("ses_cache_1")

    const index = await readIndex(root, USER_ID)
    expect(index.ok).toBe(true)
    if (!index.ok) throw new Error("index read failed")
    expect(index.index.stats["pm_aaaaaaaaaaaa"]?.injected_count).toBe(1)
    expect(index.index.stats["pm_bbbbbbbbbbbb"]?.injected_count).toBe(1)
  })

  test("C-INJ-3 改 rules/* 后指纹失效重建（下一回合生效），重建索引 version 变化也失效", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "旧标题", body: "旧正文" })])
    const cache = createInjectionCache()
    const capture = captureLog()
    const options = baseOptions({ scenarioTags: [], projectId: null })

    const first = await getPersonalMemoryInjection(root, USER_ID, { ...options, log: capture.log, cache })
    expect(first.cache).toBe("miss")
    expect(first.rendered!.includes("旧标题")).toBe(true)
    expect(cache.size()).toBe(1)

    const hit = await getPersonalMemoryInjection(root, USER_ID, { ...options, log: capture.log, cache })
    expect(hit.cache).toBe("hit")

    const updated = await writeEntry(
      root,
      USER_ID,
      entry({
        id: "pm_aaaaaaaaaaaa",
        title: "新标题",
        body: "新正文内容更长一些",
        updated_at: T1,
      }),
      { expectedUpdatedAt: T0 },
    )
    expect(updated.ok).toBe(true)

    const afterRuleChange = await getPersonalMemoryInjection(root, USER_ID, {
      ...options,
      log: capture.log,
      cache,
    })
    expect(afterRuleChange.cache).toBe("miss")
    expect(afterRuleChange.rendered!.includes("新标题")).toBe(true)
    expect(afterRuleChange.rendered!.includes("旧标题")).toBe(false)
    expect(cache.size()).toBe(1)

    const afterChangeHit = await getPersonalMemoryInjection(root, USER_ID, {
      ...options,
      log: capture.log,
      cache,
    })
    expect(afterChangeHit.cache).toBe("hit")
    expect(afterChangeHit.rendered).toBe(afterRuleChange.rendered)

    const rebuilt = await rebuildIndex(root, USER_ID, { now: () => new Date(T1) })
    expect(rebuilt.ok).toBe(true)
    const afterRebuild = await getPersonalMemoryInjection(root, USER_ID, {
      ...options,
      log: capture.log,
      cache,
    })
    expect(afterRebuild.cache).toBe("miss")
    expect(afterRebuild.rendered).toBe(afterRuleChange.rendered)
    expect(cache.size()).toBe(1)
    const afterRebuildHit = await getPersonalMemoryInjection(root, USER_ID, {
      ...options,
      log: capture.log,
      cache,
    })
    expect(afterRebuildHit.cache).toBe("hit")
  })

  test("C-INJ-3 渲染期间 rules 变更（TOCTOU）：不把旧渲染缓存到写后指纹下，下一回合重新渲染新内容", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "旧标题", body: "旧正文" })])
    const base = resolveStorageDeps()
    let indexReads = 0
    let mutated = false
    const deps: StorageDeps = {
      ...base,
      readText: async (path: string) => {
        const text = await base.readText(path)
        if (path.endsWith("_index.json")) {
          indexReads += 1
          if (indexReads === 2 && !mutated) {
            mutated = true
            const written = await writeEntry(
              root,
              USER_ID,
              entry({
                id: "pm_aaaaaaaaaaaa",
                title: "并发新标题",
                body: "并发后新正文",
                updated_at: T1,
              }),
              { expectedUpdatedAt: T0 },
            )
            expect(written.ok).toBe(true)
          }
        }
        return text
      },
    }
    const cache = createInjectionCache()
    const capture = captureLog()
    const options = {
      ...baseOptions({ projectId: null, scenarioTags: [] }),
      deps,
      log: capture.log,
      cache,
    }

    const first = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(mutated).toBe(true)
    expect(first.cache).toBe("miss")
    expect(first.rendered!.includes("旧标题")).toBe(true)
    expect(cache.size()).toBe(0)

    const second = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(second.cache).toBe("miss")
    expect(second.rendered!.includes("并发新标题")).toBe(true)
    expect(second.rendered!.includes("旧标题")).toBe(false)
    expect(cache.size()).toBe(1)

    const third = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(third.cache).toBe("hit")
    expect(third.rendered).toBe(second.rendered)
  })

  test("C-INJ-3 索引第二次 stat 遇 ENOENT：index 部分保持 null（不伪造 {version,0,0}）", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "索引消失", body: "甲" })])
    const base = resolveStorageDeps()
    let indexStats = 0
    const deps: StorageDeps = {
      ...base,
      statPath: async (path: string) => {
        if (path.endsWith("_index.json")) {
          indexStats += 1
          if (indexStats === 2) {
            const error = new Error("gone") as Error & { code: string }
            error.code = "ENOENT"
            throw error
          }
        }
        return base.statPath(path)
      },
    }
    const fp = await computeInjectionFingerprint(root, USER_ID, { deps })
    expect(indexStats).toBe(2)
    expect(fp.ok).toBe(true)
    if (!fp.ok) throw new Error("fingerprint failed")
    expect(fp.index === null).toBe(true)
  })

  test("C-INJ-3 指纹由 _index.json（version+mtimeMs+size）与 rules/* 排序 stat 摘要组成：同盘稳定，改 rules 或索引即变", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_bbbbbbbbbbbb", title: "乙规矩", body: "乙" }),
      entry({ id: "pm_aaaaaaaaaaaa", title: "甲规矩", body: "甲" }),
    ])
    const first = await computeInjectionFingerprint(root, USER_ID)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("fingerprint failed")
    expect(first.fingerprint.length).toBeGreaterThan(0)
    expect(first.rules.map((item) => item.name)).toEqual([
      "pm_aaaaaaaaaaaa.md",
      "pm_bbbbbbbbbbbb.md",
    ])
    expect(first.index?.version).toBe(1)

    const second = await computeInjectionFingerprint(root, USER_ID)
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("fingerprint failed")
    expect(second.fingerprint).toBe(first.fingerprint)

    const updated = await writeEntry(
      root,
      USER_ID,
      entry({ id: "pm_aaaaaaaaaaaa", title: "甲规矩", body: "甲内容加长", updated_at: T1 }),
      { expectedUpdatedAt: T0 },
    )
    expect(updated.ok).toBe(true)
    const afterRulesChange = await computeInjectionFingerprint(root, USER_ID)
    expect(afterRulesChange.ok).toBe(true)
    if (!afterRulesChange.ok) throw new Error("fingerprint failed")
    expect(afterRulesChange.fingerprint === first.fingerprint).toBe(false)

    const rebuilt = await rebuildIndex(root, USER_ID, { now: () => new Date(T1) })
    expect(rebuilt.ok).toBe(true)
    const afterIndexChange = await computeInjectionFingerprint(root, USER_ID)
    expect(afterIndexChange.ok).toBe(true)
    if (!afterIndexChange.ok) throw new Error("fingerprint failed")
    expect(afterIndexChange.fingerprint === afterRulesChange.fingerprint).toBe(false)
    expect(afterIndexChange.index?.version).toBe(2)
  })

  test("C-INJ-3 同盘不同项目/场景上下文不串缓存（userId+scopeKey 桶）；统计重写索引导致交替访问指纹抖动为 miss 且桶不增长", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_111111111111", scope: "project:proj-a", title: "A 项目规矩", body: "甲" }),
      entry({ id: "pm_222222222222", scope: "project:proj-b", title: "B 项目规矩", body: "乙" }),
      entry({ id: "pm_333333333333", scope: "global", title: "全局规矩", body: "丙" }),
    ])
    const cache = createInjectionCache()
    const capture = captureLog()

    const a = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ projectId: "proj-a", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(a.cache).toBe("miss")
    expect(a.entryIds).toEqual(["pm_111111111111", "pm_333333333333"])

    const b = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ projectId: "proj-b", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(b.cache).toBe("miss")
    expect(b.entryIds).toEqual(["pm_222222222222", "pm_333333333333"])
    expect(b.rendered!.includes("A 项目规矩")).toBe(false)

    const aAgain = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ projectId: "proj-a", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(aAgain.cache).toBe("miss")
    expect(aAgain.rendered).toBe(a.rendered)
    expect(aAgain.entryIds).toEqual(["pm_111111111111", "pm_333333333333"])
    expect(cache.size()).toBe(2)

    const bAgain = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ projectId: "proj-b", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(bAgain.cache).toBe("miss")
    expect(bAgain.rendered).toBe(b.rendered)
    expect(bAgain.entryIds).toEqual(["pm_222222222222", "pm_333333333333"])
    expect(cache.size()).toBe(2)
  })

  test("C-INJ-3 缓存值严格符合契约形状；同 userId+scopeKey 新指纹覆盖旧值且不增长", async () => {
    const cache = createInjectionCache()
    const firstValue: CachedInjection = {
      fingerprint: "fp-1",
      rendered: "甲",
      injectedCount: 1,
      truncatedCount: 0,
      entryIds: ["pm_aaaaaaaaaaaa"],
    }
    cache.set(USER_ID, "scope-test", firstValue)
    expect(cache.size()).toBe(1)
    expect(cache.get(USER_ID, "scope-test")).toEqual(firstValue)
    expect(Object.keys(cache.get(USER_ID, "scope-test")!).sort()).toEqual([
      "entryIds",
      "fingerprint",
      "injectedCount",
      "rendered",
      "truncatedCount",
    ])

    const secondValue: CachedInjection = {
      ...firstValue,
      fingerprint: "fp-2",
      rendered: "乙",
      entryIds: ["pm_bbbbbbbbbbbb"],
    }
    cache.set(USER_ID, "scope-test", secondValue)
    expect(cache.size()).toBe(1)
    expect(cache.get(USER_ID, "scope-test")).toEqual(secondValue)
    expect(cache.get(USER_ID, "scope-test")!.fingerprint).toBe("fp-2")
  })

  test("C-INJ-3 注入入口写入缓存的值形状符合契约", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "形状规矩", body: "甲" })])
    const real = createInjectionCache()
    const cachedValues: CachedInjection[] = []
    const cache: InjectionCache = {
      ...real,
      set(userId, scopeKey, value) {
        cachedValues.push({ ...value, entryIds: [...value.entryIds] })
        real.set(userId, scopeKey, value)
      },
    }
    const capture = captureLog()
    const options = {
      ...baseOptions({ projectId: null, scenarioTags: [] }),
      log: capture.log,
      cache,
    }
    await getPersonalMemoryInjection(root, USER_ID, options)
    expect(cachedValues.length).toBe(1)
    const stored = cachedValues[0]
    expect(Object.keys(stored).sort()).toEqual([
      "entryIds",
      "fingerprint",
      "injectedCount",
      "rendered",
      "truncatedCount",
    ])
    expect(stored.rendered.includes("形状规矩")).toBe(true)
    expect(stored.entryIds).toEqual(["pm_aaaaaaaaaaaa"])
    expect(stored.fingerprint.length).toBeGreaterThan(0)
    expect(real.size()).toBe(1)
  })

  test("C-INJ-3 按 sessionID 进程内旁路记录最近一次注入 entryIds：命中/重建更新，读取失败/无条目视为空集", async () => {
    const root = await tempDir()
    await writeFixtures(root, [
      entry({ id: "pm_111111111111", scope: "project:proj-a", title: "A 项目规矩", body: "甲" }),
      entry({ id: "pm_222222222222", scope: "project:proj-b", title: "B 项目规矩", body: "乙" }),
      entry({ id: "pm_333333333333", scope: "global", title: "全局规矩", body: "丙" }),
    ])
    const cache = createInjectionCache()
    const capture = captureLog()

    const first = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ sessionID: "ses_1", projectId: "proj-a", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(cache.getSessionEntryIds("ses_1")).toEqual(first.entryIds)
    expect(cache.getSessionEntryIds("ses_1")).toEqual(["pm_111111111111", "pm_333333333333"])

    await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ sessionID: "ses_2", projectId: "proj-b", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(cache.getSessionEntryIds("ses_2")).toEqual(["pm_222222222222", "pm_333333333333"])
    expect(cache.getSessionEntryIds("ses_1")).toEqual(["pm_111111111111", "pm_333333333333"])

    cache.recordSessionEntryIds("ses_temp", ["pm_aaaaaaaaaaaa"])
    expect(cache.getSessionEntryIds("ses_temp")).toEqual(["pm_aaaaaaaaaaaa"])
    cache.deleteSessionEntryIds("ses_temp")
    expect(cache.getSessionEntryIds("ses_temp")).toEqual([])
    expect(cache.getSessionEntryIds("ses_1")).toEqual(["pm_111111111111", "pm_333333333333"])

    // 同会话切换上下文（命中 proj-b 缓存）⇒ 记录替换为本次注入集合
    const switched = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ sessionID: "ses_1", projectId: "proj-b", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(switched.cache).toBe("hit")
    expect(cache.getSessionEntryIds("ses_1")).toEqual(["pm_222222222222", "pm_333333333333"])

    // 清空后命中缓存仍会记录
    cache.clearSessionEntryIds()
    expect(cache.getSessionEntryIds("ses_1")).toEqual([])
    const hit = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ sessionID: "ses_1", projectId: "proj-b", scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(hit.cache).toBe("hit")
    expect(cache.getSessionEntryIds("ses_1")).toEqual(["pm_222222222222", "pm_333333333333"])

    // 读取失败清空为该会话空集
    const failingDeps: StorageDeps = {
      ...resolveStorageDeps(),
      readDir: async (): Promise<never> => {
        const error = new Error("denied") as Error & { code: string }
        error.code = "EACCES"
        throw error
      },
    }
    const failed = await getPersonalMemoryInjection(root, USER_ID, {
      ...baseOptions({ sessionID: "ses_1", projectId: "proj-b", scenarioTags: [] }),
      deps: failingDeps,
      log: capture.log,
      cache,
    })
    expect(failed.rendered).toBeUndefined()
    expect(failed.errorCode).toBe("read_failed")
    expect(cache.getSessionEntryIds("ses_1")).toEqual([])

    const emptyRoot = await tempDir()
    const empty = await getPersonalMemoryInjection(emptyRoot, "u_t011_empty", {
      ...baseOptions({ sessionID: "ses_empty", projectId: null, scenarioTags: [] }),
      log: capture.log,
      cache,
    })
    expect(empty.rendered).toBeUndefined()
    expect(cache.getSessionEntryIds("ses_empty")).toEqual([])
  })

  test("C-INJ-3 模块级旁路读取（默认缓存的 sessionID→entryIds）", async () => {
    const root = await tempDir()
    const userId = "u_t011_module"
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "模块规矩", body: "甲" })], userId)
    const capture = captureLog()
    const sessionID = "ses_module_side_channel_001"
    const result = await getPersonalMemoryInjection(root, userId, {
      ...baseOptions({ sessionID, projectId: null, scenarioTags: [] }),
      log: capture.log,
    })
    expect(result.entryIds).toEqual(["pm_aaaaaaaaaaaa"])
    expect(getSessionInjectedEntryIds(sessionID)).toEqual(["pm_aaaaaaaaaaaa"])
    recordSessionInjectedEntryIds("ses_module_delete_001", ["pm_bbbbbbbbbbbb"])
    expect(getSessionInjectedEntryIds("ses_module_delete_001")).toEqual(["pm_bbbbbbbbbbbb"])
    deleteSessionInjectedEntryIds("ses_module_delete_001")
    expect(getSessionInjectedEntryIds("ses_module_delete_001")).toEqual([])
    clearSessionInjectedEntryIds()
    expect(getSessionInjectedEntryIds(sessionID)).toEqual([])
  })

  test("C-INJ-3 指纹读取失败不缓存：index stat EACCES 每次 miss 并重渲染", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "权限规矩", body: "甲" })])
    const base = resolveStorageDeps()
    const ruleReads: string[] = []
    const deps: StorageDeps = {
      ...base,
      readText: async (path: string) => {
        if (path.endsWith(".md")) ruleReads.push(path)
        return base.readText(path)
      },
      statPath: async (path: string) => {
        if (path.endsWith("_index.json")) {
          const error = new Error("denied") as Error & { code: string }
          error.code = "EACCES"
          throw error
        }
        return base.statPath(path)
      },
    }
    const cache = createInjectionCache()
    const capture = captureLog()
    const fp = await computeInjectionFingerprint(root, USER_ID, { deps })
    expect(fp.ok).toBe(false)
    if (fp.ok) throw new Error("fingerprint should fail")
    expect(fp.code).toBe("read_failed")

    const options = {
      ...baseOptions({ projectId: null, scenarioTags: [] }),
      deps,
      log: capture.log,
      cache,
    }
    const first = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(first.cache).toBe("miss")
    expect(first.rendered!.includes("权限规矩")).toBe(true)
    const readsAfterFirst = ruleReads.length
    expect(readsAfterFirst).toBeGreaterThan(0)
    expect(cache.size()).toBe(0)

    const second = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(second.cache).toBe("miss")
    expect(second.rendered).toBe(first.rendered)
    expect(ruleReads.length).toBeGreaterThan(readsAfterFirst)
    expect(cache.size()).toBe(0)
  })

  test("C-INJ-3 索引损坏导致指纹读取失败：首回合不缓存，即使渲染触发索引重建也不写入缓存", async () => {
    const root = await tempDir()
    await writeFixtures(root, [entry({ id: "pm_aaaaaaaaaaaa", title: "损坏索引", body: "甲" })])
    const paths = personalMemoryPaths(root, USER_ID)
    await writeFile(paths.index, "{ not valid json", "utf8")
    const fp = await computeInjectionFingerprint(root, USER_ID)
    expect(fp.ok).toBe(false)
    if (fp.ok) throw new Error("fingerprint should fail")
    expect(fp.code).toBe("corrupt")

    const cache = createInjectionCache()
    const capture = captureLog()
    const options = {
      ...baseOptions({ projectId: null, scenarioTags: [] }),
      log: capture.log,
      cache,
    }
    const first = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(first.cache).toBe("miss")
    expect(first.rendered!.includes("损坏索引")).toBe(true)
    expect(cache.size()).toBe(0)

    // 索引已被渲染中的统计读取重建，此时指纹恢复；下一回合仍为 miss 并写入缓存
    const second = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(second.cache).toBe("miss")
    expect(second.rendered).toBe(first.rendered)
    expect(cache.size()).toBe(1)
    const third = await getPersonalMemoryInjection(root, USER_ID, options)
    expect(third.cache).toBe("hit")
  })
})
