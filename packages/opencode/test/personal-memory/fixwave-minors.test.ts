/**
 * 027 fix wave · Minors 2/3/6（领域层）。
 *
 * - Minor 2：冲突相关日志只带固定字段（error_code），不回显异常原文/正文。
 * - Minor 3：冲突记录保存旧侧 kind/scope 快照，旧记录缺字段时兼容读取。
 * - Minor 6：inject-cache 会话 entryIds 旁路缓存有界 LRU 与会话清理。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  createConflict,
  isValidConflictRecord,
  listOpenConflicts,
  resolveConflict,
} from "../../src/personal-memory/conflicts"
import { createEntry } from "../../src/personal-memory/entries"
import {
  createInjectionCache,
  MAX_SESSION_ENTRY_CACHE_SIZE,
} from "../../src/personal-memory/inject-cache"
import { personalMemoryPaths, entryPath } from "../../src/personal-memory/paths"
import { createProposal, readProposal } from "../../src/personal-memory/proposals"
import type { Proposal } from "../../src/personal-memory/types"

const USER_ID = "u_fixwave_minors"
const T0 = "2026-12-20T12:00:00Z"
const T1 = "2026-12-20T12:01:00Z"
const T2 = "2026-12-20T12:02:00Z"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-fixwave-minors-"))
  tempDirs.push(dir)
  return dir
}

function options(now: string, extra: Record<string, unknown> = {}) {
  return { now: () => new Date(now), ...extra }
}

async function seedTarget(
  root: string,
  overrides: { id?: string; kind?: string; scope?: string } = {},
) {
  const id = overrides.id ?? "pm_aaaaaaaaaaaa"
  const result = await createEntry(
    root,
    USER_ID,
    {
      id,
      kind: (overrides.kind ?? "preference") as "preference",
      scope: overrides.scope ?? "global",
      title: "旧条目标题",
      body: "旧条目正文。",
      source: { type: "manual", ref: "manual" },
    },
    options(T0),
  )
  if (!result.ok) throw new Error(`seed target failed: ${result.code} ${result.message}`)
  return result.entry
}

async function seedCorrectProposal(
  root: string,
  targetId: string,
  overrides: Record<string, unknown> = {},
): Promise<Proposal> {
  const proposalId = typeof overrides.id === "string" ? overrides.id : "pr_aaaaaaaaaaaa"
  const created = await createProposal(
    root,
    USER_ID,
    {
      id: proposalId,
      action: "correct",
      kind: "preference",
      kind_reason: "用户指出旧条目已变化",
      scope: "global",
      title: "新条目标题",
      body: "新条目正文。",
      source: { type: "conversation", ref: "ses_minor_ref" },
      confidence: "INFERRED",
      applicable_when: "处理材料时",
      not_applicable_when: "仅口头确认时",
      target_entry_id: targetId,
      check_result: { nonFact: "pass", deterministicHits: [] },
      project_id: null,
      pre_approved: false,
      message_id: "msg_minor_1",
      session_id: "ses_minor_ref",
      ...overrides,
    },
    options(T1),
  )
  if (!created.ok || created.deduped) throw new Error("seed proposal failed")
  const read = await readProposal(root, USER_ID, proposalId, options(T1))
  if (!read.ok) throw new Error("read proposal failed")
  return read.proposal
}

describe("Minor 2 · 冲突日志固定字段", () => {
  test("读取索引统计失败：日志只记 error_code，不回显异常原文", async () => {
    const root = await tempDir()
    const target = await seedTarget(root)
    const proposal = await seedCorrectProposal(root, target.id)
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const result = await createConflict(root, USER_ID, proposal, {
      ...options(T1, { newConflictId: "cf_aaaaaaaaaaaa" }),
      log: (message, details) => logs.push({ message, ...(details !== undefined ? { details } : {}) }),
      deps: {
        readText: async (path) => {
          if (path.replace(/\\/g, "/").endsWith("/_index.json")) {
            throw Object.assign(new Error("SECRET_INDEX_READ_DETAIL"), { code: "EACCES" })
          }
          return await readFile(path, "utf8")
        },
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.conflict.old_usage_count).toBe(0)
    expect(
      logs.some(
        (entry) =>
          entry.message === "[personal-memory] 读取索引统计失败，引用次数按 0 处理" &&
          entry.details?.error_code === "EACCES",
      ),
    ).toBe(true)
    expect(JSON.stringify(logs).includes("SECRET_INDEX_READ_DETAIL")).toBe(false)
  })

  test("索引重建失败：日志只记 error_code，不回显异常原文或新旧正文", async () => {
    const root = await tempDir()
    const target = await seedTarget(root, { kind: "method", scope: "global" })
    const proposal = await seedCorrectProposal(root, target.id, { kind: "method", scope: "global" })
    const created = await createConflict(root, USER_ID, proposal, {
      ...options(T1, { newConflictId: "cf_aaaaaaaaaaaa" }),
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const userRoot = personalMemoryPaths(root, USER_ID).root
    const result = await resolveConflict(
      root,
      USER_ID,
      created.conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2, { newEntryId: "pm_bbbbbbbbbbbb" }),
        log: (message, details) => logs.push({ message, ...(details !== undefined ? { details } : {}) }),
        deps: {
          statPath: async (path) => {
            if (path === userRoot) {
              throw Object.assign(new Error("SECRET_INDEX_READ_DETAIL"), { code: "EACCES" })
            }
            const { stat } = await import("node:fs/promises")
            return await stat(path)
          },
        },
      },
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.index_stale).toBe(true)
    expect(
      logs.some(
        (entry) =>
          entry.message === "[personal-memory] 索引重建失败，条目已写入" &&
          entry.details?.error_code === "read_failed",
      ),
    ).toBe(true)
    const serialized = JSON.stringify(logs)
    expect(serialized.includes("SECRET_INDEX_READ_DETAIL")).toBe(false)
    expect(serialized.includes("旧条目正文")).toBe(false)
    expect(serialized.includes("新条目正文")).toBe(false)
  })

  test("新替旧删除旧条目失败：回滚日志只记 error_code，不回显异常原文", async () => {
    const root = await tempDir()
    const target = await seedTarget(root)
    const proposal = await seedCorrectProposal(root, target.id)
    const created = await createConflict(root, USER_ID, proposal, {
      ...options(T1, { newConflictId: "cf_aaaaaaaaaaaa" }),
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const oldPath = entryPath(root, USER_ID, target.kind, target.id)
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const result = await resolveConflict(
      root,
      USER_ID,
      created.conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2, { newEntryId: "pm_bbbbbbbbbbbb" }),
        log: (message, details) => logs.push({ message, ...(details !== undefined ? { details } : {}) }),
        deps: {
          removeFile: async (path) => {
            if (path === oldPath) {
              throw Object.assign(new Error("SECRET_REMOVE_OLD_DETAIL"), { code: "EIO" })
            }
            await rm(path, { force: true })
          },
        },
      },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("write_failed")
    expect(
      logs.some(
        (entry) =>
          entry.message === "[personal-memory] 冲突新替旧删除旧条目失败，回滚 (conflict_rollback)" &&
          entry.details?.error_code === "EIO",
      ),
    ).toBe(true)
    expect(JSON.stringify(logs).includes("SECRET_REMOVE_OLD_DETAIL")).toBe(false)
  })
})

describe("Minor 3 · 冲突旧侧 kind/scope 快照与旧记录兼容", () => {
  test("CORRECT 新旧类别/作用域不同时，冲突记录保存旧侧快照", async () => {
    const root = await tempDir()
    const target = await seedTarget(root, { id: "pm_cccccccccccc", kind: "preference", scope: "global" })
    const proposal = await seedCorrectProposal(root, target.id, {
      kind: "conduct",
      scope: "project:p-minor-old",
      project_id: "p-minor-old",
    })
    const result = await createConflict(root, USER_ID, proposal, {
      ...options(T1, { newConflictId: "cf_aaaaaaaaaaaa" }),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.conflict.kind).toBe("conduct")
    expect(result.conflict.scope).toBe("project:p-minor-old")
    expect(result.conflict.old_kind).toBe("preference")
    expect(result.conflict.old_scope).toBe("global")

    const listed = await listOpenConflicts(root, USER_ID)
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    expect(listed.conflicts[0]!.old_kind).toBe("preference")
    expect(listed.conflicts[0]!.old_scope).toBe("global")
  })

  test("旧冲突记录缺 old_kind/old_scope 仍按兼容形状读取；非法旧字段拒绝", async () => {
    const root = await tempDir()
    const legacy = {
      id: "cf_bbbbbbbbbbbb",
      proposal_id: "pr_aaaaaaaaaaaa",
      target_entry_id: "pm_aaaaaaaaaaaa",
      kind: "conduct",
      scope: "project:p-legacy",
      title_new: "新标题",
      body_new_snapshot: "新正文",
      title_old_snapshot: "旧标题",
      body_old_snapshot: "旧正文",
      old_confirmed_at: null,
      old_usage_count: 0,
      state: "open",
      resolution: null,
      created_at: T0,
    }
    expect(isValidConflictRecord(legacy)).toBe(true)
    expect(isValidConflictRecord({ ...legacy, old_kind: "bogus" })).toBe(false)
    expect(isValidConflictRecord({ ...legacy, old_scope: "everywhere" })).toBe(false)

    const file = personalMemoryPaths(root, USER_ID).conflicts
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify({ version: 1, conflicts: [legacy] }, null, 2)}\n`)
    const listed = await listOpenConflicts(root, USER_ID)
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    expect(listed.conflicts.length).toBe(1)
    expect(listed.conflicts[0]!.old_kind === undefined).toBe(true)
    expect(listed.conflicts[0]!.old_scope === undefined).toBe(true)
  })
})

describe("Minor 6 · inject-cache 会话 entryIds 有界 LRU 与会话清理", () => {
  test("上限内只增不溢：超过 MAX_SESSION_ENTRY_CACHE_SIZE 逐出最旧，读取命中刷新 LRU", () => {
    const cache = createInjectionCache()
    expect(MAX_SESSION_ENTRY_CACHE_SIZE > 0).toBe(true)
    const total = MAX_SESSION_ENTRY_CACHE_SIZE + 300
    for (let i = 0; i < total; i += 1) {
      cache.recordSessionEntryIds(`s${i}`, [`e${i}`])
    }
    // 最旧 300 条已被逐出；最后 256 条仍在。
    expect(cache.getSessionEntryIds("s0")).toEqual([])
    expect(cache.getSessionEntryIds("s299")).toEqual([])
    expect(cache.getSessionEntryIds("s300")).toEqual(["e300"])
    expect(cache.getSessionEntryIds(`s${total - 1}`)).toEqual([`e${total - 1}`])

    // 读取命中把 s300 刷新为最新，再写入新 key 时逐出 s301（而不是 s300）。
    expect(cache.getSessionEntryIds("s300")).toEqual(["e300"])
    cache.recordSessionEntryIds("fresh", ["e-fresh"])
    expect(cache.getSessionEntryIds("s300")).toEqual(["e300"])
    expect(cache.getSessionEntryIds("s301")).toEqual([])
    expect(cache.getSessionEntryIds("fresh")).toEqual(["e-fresh"])

    // 同 key 更新不增长容量：更新 s300 后最旧仍是 s302。
    cache.recordSessionEntryIds("s300", ["e300-updated"])
    expect(cache.getSessionEntryIds("s300")).toEqual(["e300-updated"])
    cache.recordSessionEntryIds("fresh2", ["e-fresh2"])
    expect(cache.getSessionEntryIds("s302")).toEqual([])
    expect(cache.getSessionEntryIds("fresh")).toEqual(["e-fresh"])
  })

  test("会话清理：deleteSessionEntryIds 只删目标，clearSessionEntryIds 清空全部旁路缓存", () => {
    const cache = createInjectionCache()
    cache.recordSessionEntryIds("a", ["e1"])
    cache.recordSessionEntryIds("b", ["e2"])
    expect(cache.getSessionEntryIds("a")).toEqual(["e1"])
    cache.deleteSessionEntryIds("a")
    expect(cache.getSessionEntryIds("a")).toEqual([])
    expect(cache.getSessionEntryIds("b")).toEqual(["e2"])
    cache.clearSessionEntryIds()
    expect(cache.getSessionEntryIds("b")).toEqual([])
  })
})
