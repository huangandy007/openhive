import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Audit } from "@opencode-ai/auth/audit"
import {
  createConflict,
  listOpenConflicts,
  resolveConflict,
  type ResolveConflictInput,
} from "../../src/personal-memory/conflicts"
import { createEntry, restoreEntry } from "../../src/personal-memory/entries"
import { normalizeEntry, serializeEntry } from "../../src/personal-memory/frontmatter"
import { readIndex, mergeIndexStats } from "../../src/personal-memory/index-store"
import { createProposal, readProposal } from "../../src/personal-memory/proposals"
import { isPlainRecord } from "../../src/personal-memory/proposal-store"
import {
  archiveEntryPath,
  entryPath,
  personalMemoryPaths,
  proposalPath,
} from "../../src/personal-memory/paths"
import { readEntry } from "../../src/personal-memory/storage"
import type { Conflict, Entry, Proposal } from "../../src/personal-memory/types"

const USER_ID = "u_t005_conflicts"
const T0 = "2026-12-20T12:00:00Z"
const T1 = "2026-12-20T12:01:00Z"
const T2 = "2026-12-20T12:02:00Z"
const T3 = "2026-12-20T12:03:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-conflicts-"))
  tempDirs.push(dir)
  return dir
}

function errorCode(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return error.code
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return false
    throw error
  }
}

async function readBytes(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return null
    throw error
  }
}

function options(now = T0, extra: Record<string, unknown> = {}) {
  return { now: () => new Date(now), ...extra }
}

type AuditContext = {
  events: Audit.AuditEventInput[]
  warnings: string[]
  audit: {
    target: Audit.AuditTarget
    actor: { actorId: string; actorName: string; actorPoliceNo: string }
    record: (target: Audit.AuditTarget, event: Audit.AuditEventInput) => Promise<void>
    warn: (message: string, error?: unknown) => void
  }
}

function auditContext(): AuditContext {
  const events: Audit.AuditEventInput[] = []
  const warnings: string[] = []
  return {
    events,
    warnings,
    audit: {
      target: { execute: async () => [] },
      actor: { actorId: "u_actor_conflicts", actorName: "测试民警", actorPoliceNo: "P000002" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: (message) => {
        warnings.push(message)
      },
    },
  }
}

function proposalInput(overrides: Record<string, unknown> = {}) {
  return {
    action: "correct",
    kind: "preference",
    kind_reason: "用户指出旧偏好已变化",
    scope: "global",
    title: "新偏好标题",
    body: "新偏好正文内容。",
    source: { type: "conversation", ref: "ses_conflict_001" },
    confidence: "INFERRED",
    applicable_when: "撰写结论时",
    not_applicable_when: "用户明确要求先推理时",
    target_entry_id: "pm_aaaaaaaaaaaa",
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: "proj_001",
    pre_approved: false,
    message_id: "msg_001",
    session_id: "ses_conflict_001",
    ...overrides,
  }
}

async function seedOpenConflict(
  root: string,
  input: {
    proposalId?: string
    conflictId?: string
    newEntryId?: string
    usageCount?: number
    targetOverrides?: Record<string, unknown>
    proposalOverrides?: Record<string, unknown>
  } = {},
): Promise<{ target: Entry; proposal: Proposal; conflict: Conflict }> {
  const overrideId = input.targetOverrides?.id
  const targetId = typeof overrideId === "string" ? overrideId : "pm_aaaaaaaaaaaa"
  const createdTarget = await createEntry(
    root,
    USER_ID,
    {
      id: targetId,
      kind: "preference",
      scope: "global",
      title: "旧偏好标题",
      body: "旧偏好正文内容。",
      source: { type: "conversation", ref: "ses_old_conflict" },
      ...input.targetOverrides,
    },
    options(T0),
  )
  if (!createdTarget.ok) throw new Error(`种旧条目失败：${createdTarget.code}`)
  if (input.usageCount !== undefined) {
    const merged = await mergeIndexStats(
      root,
      USER_ID,
      { [targetId]: { injected_count: input.usageCount } },
      options(T1),
    )
    if (!merged.ok) throw new Error("种引用统计失败")
  }
  const proposalId = input.proposalId ?? "pr_aaaaaaaaaaaa"
  const createdProposal = await createProposal(
    root,
    USER_ID,
    proposalInput({ id: proposalId, target_entry_id: targetId, ...input.proposalOverrides }),
    options(T1),
  )
  if (!createdProposal.ok || createdProposal.deduped) throw new Error("种提议失败")
  const read = await readProposal(root, USER_ID, proposalId, options(T1))
  if (!read.ok) throw new Error("读提议失败")
  const createdConflict = await createConflict(root, USER_ID, read.proposal, {
    ...options(T1),
    ...(input.conflictId !== undefined ? { newConflictId: input.conflictId } : {}),
  })
  if (!createdConflict.ok) throw new Error(`建冲突失败：${createdConflict.code}`)
  return { target: createdTarget.entry, proposal: read.proposal, conflict: createdConflict.conflict }
}

async function readConflictsRaw(root: string): Promise<{
  version: number
  conflicts: Array<Record<string, unknown>>
}> {
  const paths = personalMemoryPaths(root, USER_ID)
  const raw: unknown = JSON.parse(await readFile(paths.conflicts, "utf8"))
  if (!isPlainRecord(raw) || typeof raw.version !== "number" || !Array.isArray(raw.conflicts)) {
    throw new Error("冲突文件格式异常")
  }
  const conflicts: Record<string, unknown>[] = []
  for (const item of raw.conflicts) {
    if (!isPlainRecord(item)) throw new Error("冲突记录格式异常")
    conflicts.push(item)
  }
  return { version: raw.version, conflicts }
}

function inputFrom(value: unknown): ResolveConflictInput {
  const result: { choice?: string; scope?: string } = {}
  if (typeof value === "object" && value !== null) {
    const choice = Reflect.get(value, "choice")
    if (choice !== undefined) Object.assign(result, { choice })
    const scope = Reflect.get(value, "scope")
    if (scope !== undefined) Object.assign(result, { scope })
  }
  return result
}

function oneShotRenameFailure(targetPath: string) {
  let fired = false
  return {
    get fired() {
      return fired
    },
    deps: {
      renameFile: async (from: string, to: string) => {
        if (!fired && to === targetPath) {
          fired = true
          throw Object.assign(new Error("注入磁盘故障"), { code: "EIO" })
        }
        await rename(from, to)
      },
    },
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("FR-020 冲突记录与四选一（无默认、不自动覆盖）", () => {
  test("FR-020 缺 choice 或非法 choice 返回 bad_request，不默认任何选项、不改任何文件", async () => {
    const root = await tempDir()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
    })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldFile = entryPath(root, USER_ID, "preference", target.id)
    const oldBytes = await readFile(oldFile, "utf8")
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const proposalFile = proposalPath(root, USER_ID, proposal.id)
    const proposalBytes = await readFile(proposalFile, "utf8")
    const indexBytes = await readBytes(paths.index)

    for (const bad of [{}, { choice: "" }, { choice: "overwrite" }, { choice: "keep_new" }, { choice: 123 }]) {
      const result = await resolveConflict(root, USER_ID, conflict.id, inputFrom(bad), options(T2))
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe("bad_request")
    }

    expect(await readFile(oldFile, "utf8")).toBe(oldBytes)
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytes)
    expect(await readBytes(paths.index)).toBe(indexBytes)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", target.id))).toBe(false)
  })

  test("FR-020 冲突记录字段完整：双方快照、旧确认日期、引用次数来自 _index.json.stats", async () => {
    const root = await tempDir()
    const { target, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
      usageCount: 3,
      proposalOverrides: { scope: "scenario:private", kind: "conduct", title: "新版标题", body: "新版正文。" },
    })
    const second = await seedOpenConflict(root, {
      proposalId: "pr_bbbbbbbbbbbb",
      conflictId: "cf_bbbbbbbbbbbb",
      targetOverrides: { id: "pm_bbbbbbbbbbbb", title: "旧二标题", body: "旧二正文。" },
      proposalOverrides: { target_entry_id: "pm_bbbbbbbbbbbb", title: "新二标题", body: "新二正文。" },
    })
    expect(second.target.id).toBe("pm_bbbbbbbbbbbb")
    const raw = await readConflictsRaw(root)
    expect(raw.version).toBe(1)
    expect(raw.conflicts.length).toBe(2)
    const record = raw.conflicts.find((item) => item.id === conflict.id)
    expect(record !== undefined).toBe(true)
    if (record !== undefined) {
      expect(record.proposal_id).toBe("pr_aaaaaaaaaaaa")
      expect(record.target_entry_id).toBe(target.id)
      expect(record.kind).toBe("conduct")
      expect(record.scope).toBe("scenario:private")
      expect(record.title_new).toBe("新版标题")
      expect(record.body_new_snapshot).toBe("新版正文。")
      expect(record.title_old_snapshot).toBe("旧偏好标题")
      expect(record.body_old_snapshot).toBe("旧偏好正文内容。")
      expect(record.old_confirmed_at).toBe(target.confirmed_at)
      expect(record.old_usage_count).toBe(3)
      expect(record.state).toBe("open")
    }
    const secondRecord = raw.conflicts.find((item) => item.id === "cf_bbbbbbbbbbbb")
    expect(secondRecord !== undefined).toBe(true)
    if (secondRecord !== undefined) expect(secondRecord.old_usage_count).toBe(0)
    expect(await exists(personalMemoryPaths(root, USER_ID).conflicts)).toBe(true)

    const list = await listOpenConflicts(root, USER_ID, options(T2))
    expect(list.ok).toBe(true)
    if (list.ok) expect(list.conflicts.length).toBe(2)
  })

  test("FR-020 new_replaces_old：新版落盘 supersedes 旧版，旧版归档可找回，审计 create+update+confirm", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
    })
    const oldActive = entryPath(root, USER_ID, "preference", target.id)
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", target.id)
    const newActive = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2),
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.state).toBe("new_replaces_old")
      expect(resolved.entry_id).toBe("pm_bbbbbbbbbbbb")
      expect(resolved.archived_entry_id).toBe("pm_aaaaaaaaaaaa")
    } else {
      throw new Error("预期 new_replaces_old 成功")
    }

    expect(await exists(newActive)).toBe(true)
    expect(await exists(oldActive)).toBe(false)
    expect(await exists(oldArchive)).toBe(true)
    const newRead = await readEntry(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    expect(newRead.status).toBe("ok")
    if (newRead.status === "ok") {
      expect(newRead.entry.title).toBe("新偏好标题")
      expect(newRead.entry.body).toBe("新偏好正文内容。")
      expect(newRead.entry.supersedes).toBe("pm_aaaaaaaaaaaa")
      expect(newRead.entry.confidence).toBe("CONFIRMED")
      expect(newRead.entry.source).toEqual({ type: "conversation", ref: "ses_conflict_001" })
      expect(newRead.entry.confirmed_by).toBe("u_actor_conflicts")
      expect(newRead.entry.confirmed_at).toBe(T2)
      expect(newRead.entry.status).toBe("active")
    }
    const archivedOld = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa", { archived: true })
    expect(archivedOld.status).toBe("ok")
    if (archivedOld.status === "ok") {
      expect(archivedOld.entry.status).toBe("superseded")
      expect(archivedOld.entry.superseded_by).toBe("pm_bbbbbbbbbbbb")
      expect(archivedOld.entry.title).toBe("旧偏好标题")
      expect(archivedOld.entry.body).toBe("旧偏好正文内容。")
    }
    const raw = await readConflictsRaw(root)
    const record = raw.conflicts.find((item) => item.id === conflict.id)!
    expect(record.state).toBe("new_replaces_old")
    expect(record.resolution).toEqual({
      chosen: "new_replaces_old",
      by: "u_actor_conflicts",
      at: T2,
      archived_entry_id: "pm_aaaaaaaaaaaa",
    })
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    expect(proposalRead.ok).toBe(true)
    if (proposalRead.ok) {
      expect(proposalRead.proposal.state).toBe("confirmed")
      expect(proposalRead.proposal.decided_at).toBe(T2)
      expect(proposalRead.proposal.decided_by).toBe("u_actor_conflicts")
    }
    const indexRead = await readIndex(root, USER_ID, options(T2))
    expect(indexRead.ok).toBe(true)
    if (indexRead.ok) {
      expect(indexRead.index.entries["pm_bbbbbbbbbbbb"]?.status).toBe("active")
      expect(indexRead.index.entries["pm_bbbbbbbbbbbb"]?.supersedes).toBe("pm_aaaaaaaaaaaa")
      expect(indexRead.index.entries["pm_aaaaaaaaaaaa"]?.status).toBe("superseded")
    }

    const actions = ctx.events.map((event) => event.action).sort()
    expect(actions).toEqual([
      "personal_memory.confirm",
      "personal_memory.create",
      "personal_memory.update",
    ])
    const createEvent = ctx.events.find((event) => event.action === "personal_memory.create")!
    expect(createEvent.targetId).toBe("pm_bbbbbbbbbbbb")
    expect(Object.keys(createEvent.detail ?? {}).sort()).toEqual([
      "body_len",
      "kind",
      "scope",
      "source_type",
      "title_len",
    ])
    const updateEvent = ctx.events.find((event) => event.action === "personal_memory.update")!
    expect(updateEvent.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(updateEvent.detail?.change_type).toBe("refine")
    expect(Object.keys(updateEvent.detail ?? {}).sort()).toEqual(["change_type", "kind", "scope"])
    const confirmEvent = ctx.events.find((event) => event.action === "personal_memory.confirm")!
    expect(confirmEvent.targetId).toBe(proposal.id)
    expect(confirmEvent.detail?.target_entry_id).toBe("pm_aaaaaaaaaaaa")
    expect(confirmEvent.detail?.entry_id).toBe("pm_bbbbbbbbbbbb")
    const auditText = JSON.stringify(ctx.events)
    expect(auditText.includes("旧偏好正文")).toBe(false)
    expect(auditText.includes("新偏好正文")).toBe(false)
    expect(auditText.includes("旧偏好标题")).toBe(false)
    expect(auditText.includes("新偏好标题")).toBe(false)

    // 归档旧版可经 restore 找回
    const restored = await restoreEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      { expected_updated_at: archivedOld.status === "ok" ? archivedOld.entry.updated_at : undefined },
      options(T3),
    )
    expect(restored.ok).toBe(true)
    if (restored.ok) {
      expect(restored.entry.status).toBe("active")
      expect(restored.entry.superseded_by === null).toBe(true)
    }
    expect(await exists(oldActive)).toBe(true)
    expect(await exists(oldArchive)).toBe(false)
    expect(await exists(newActive)).toBe(true)
  })

  test("FR-020 keep_old：旧条目不动、提议 rejected、写 reject 审计，不写 create/update", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
    })
    const oldFile = entryPath(root, USER_ID, "preference", target.id)
    const oldBytes = await readFile(oldFile, "utf8")
    const paths = personalMemoryPaths(root, USER_ID)
    const indexBytes = await readBytes(paths.index)

    const resolved = await resolveConflict(root, USER_ID, conflict.id, { choice: "keep_old" }, {
      ...options(T2),
      audit: ctx.audit,
      decidedBy: "u_actor_conflicts",
      newEntryId: "pm_bbbbbbbbbbbb",
    })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.state).toBe("keep_old")
      expect(resolved.entry_id === undefined).toBe(true)
    } else {
      throw new Error("预期 keep_old 成功")
    }
    expect(await readFile(oldFile, "utf8")).toBe(oldBytes)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", target.id))).toBe(false)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await readBytes(paths.index)).toBe(indexBytes)

    const raw = await readConflictsRaw(root)
    const record = raw.conflicts.find((item) => item.id === conflict.id)!
    expect(record.state).toBe("keep_old")
    expect(isPlainRecord(record.resolution) ? record.resolution.chosen : undefined).toBe("keep_old")
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) {
      expect(proposalRead.proposal.state).toBe("rejected")
      expect(proposalRead.proposal.decided_at).toBe(T2)
      expect(proposalRead.proposal.decided_by).toBe("u_actor_conflicts")
    } else {
      throw new Error("读提议失败")
    }
    expect(ctx.events.length).toBe(1)
    const rejectEvent = ctx.events[0]
    expect(rejectEvent.action).toBe("personal_memory.reject")
    expect(rejectEvent.targetId).toBe(proposal.id)
    expect(rejectEvent.detail?.fingerprint).toBe(proposal.fingerprint)
    const rejectReason = rejectEvent.detail?.reason
    expect(typeof rejectReason === "string" && rejectReason.length > 0).toBe(true)
    expect(JSON.stringify(rejectEvent).includes("旧偏好正文")).toBe(false)
    expect(JSON.stringify(rejectEvent).includes("新偏好正文")).toBe(false)
  })

  test("FR-020 keep_both：新版按指定 scope 落盘新条目，旧条目不动；缺省用提议 scope；非法 scope 不改数据", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
      proposalOverrides: { scope: "scenario:private" },
    })
    const oldFile = entryPath(root, USER_ID, "preference", target.id)
    const oldBytes = await readFile(oldFile, "utf8")
    const paths = personalMemoryPaths(root, USER_ID)
    const conflictBytes = await readFile(paths.conflicts, "utf8")

    const invalidScope = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "keep_both", scope: "bogus" },
      { ...options(T2), audit: ctx.audit, newEntryId: "pm_bbbbbbbbbbbb" },
    )
    expect(invalidScope.ok).toBe(false)
    if (!invalidScope.ok) expect(invalidScope.code).toBe("invalid_scope")
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "keep_both", scope: "project:proj_xyz" },
      {
        ...options(T2),
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.state).toBe("keep_both")
      expect(resolved.entry_id).toBe("pm_bbbbbbbbbbbb")
    } else {
      throw new Error("预期 keep_both 成功")
    }
    expect(await readFile(oldFile, "utf8")).toBe(oldBytes)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", target.id))).toBe(false)
    const newRead = await readEntry(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    expect(newRead.status).toBe("ok")
    if (newRead.status === "ok") {
      expect(newRead.entry.scope).toBe("project:proj_xyz")
      expect(newRead.entry.supersedes === null).toBe(true)
      expect(newRead.entry.title).toBe("新偏好标题")
      expect(newRead.entry.confirmed_by).toBe("u_actor_conflicts")
    }
    const raw = await readConflictsRaw(root)
    const record = raw.conflicts.find((item) => item.id === conflict.id)!
    expect(record.state).toBe("keep_both")
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) expect(proposalRead.proposal.state).toBe("confirmed")

    const actions = ctx.events.map((event) => event.action).sort()
    expect(actions).toEqual(["personal_memory.confirm", "personal_memory.create"])
    expect(await exists(personalMemoryPaths(root, USER_ID).conflicts)).toBe(true)

    // 第二个冲突 keep_both 不传 scope：沿用提议自身 scope
    const second = await seedOpenConflict(root, {
      proposalId: "pr_bbbbbbbbbbbb",
      conflictId: "cf_bbbbbbbbbbbb",
      targetOverrides: { id: "pm_cccccccccccc", title: "旧二标题", body: "旧二正文。" },
      proposalOverrides: {
        target_entry_id: "pm_cccccccccccc",
        scope: "scenario:private",
        title: "新二标题",
        body: "新二正文。",
      },
    })
    const resolvedSecond = await resolveConflict(
      root,
      USER_ID,
      second.conflict.id,
      { choice: "keep_both" },
      { ...options(T3), newEntryId: "pm_dddddddddddd" },
    )
    expect(resolvedSecond.ok).toBe(true)
    const newSecond = await readEntry(root, USER_ID, "preference", "pm_dddddddddddd")
    expect(newSecond.status).toBe("ok")
    if (newSecond.status === "ok") expect(newSecond.entry.scope).toBe("scenario:private")
  })

  test("FR-020 defer：冲突与提议都标 deferred，不改任何条目/索引，无审计动作", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
    })
    const oldFile = entryPath(root, USER_ID, "preference", target.id)
    const oldBytes = await readFile(oldFile, "utf8")
    const paths = personalMemoryPaths(root, USER_ID)
    const indexBytes = await readBytes(paths.index)

    const resolved = await resolveConflict(root, USER_ID, conflict.id, { choice: "defer" }, {
      ...options(T2),
      audit: ctx.audit,
      decidedBy: "u_actor_conflicts",
    })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.state).toBe("deferred")
      expect(resolved.entry_id === undefined).toBe(true)
    } else {
      throw new Error("预期 defer 成功")
    }
    expect(await readFile(oldFile, "utf8")).toBe(oldBytes)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", target.id))).toBe(false)
    expect(await readBytes(paths.index)).toBe(indexBytes)

    const raw = await readConflictsRaw(root)
    const record = raw.conflicts.find((item) => item.id === conflict.id)!
    expect(record.state).toBe("deferred")
    expect(record.resolution).toEqual({ chosen: "defer", by: "u_actor_conflicts", at: T2 })
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) {
      expect(proposalRead.proposal.state).toBe("deferred")
      expect(proposalRead.proposal.decided_at).toBe(T2)
      expect(proposalRead.proposal.decided_by).toBe("u_actor_conflicts")
    } else {
      throw new Error("读提议失败")
    }
    expect(ctx.events.length).toBe(0)
    const openList = await listOpenConflicts(root, USER_ID, options(T2))
    expect(openList.ok).toBe(true)
    if (openList.ok) expect(openList.conflicts.length).toBe(0)
  })

  test("FR-020 已处理冲突再次处理返回 invalid_state；不存在返回 not_found", async () => {
    const root = await tempDir()
    const { conflict } = await seedOpenConflict(root, { conflictId: "cf_aaaaaaaaaaaa" })
    const first = await resolveConflict(root, USER_ID, conflict.id, { choice: "defer" }, options(T2))
    expect(first.ok).toBe(true)
    const again = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "new_replaces_old" },
      options(T3),
    )
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.code).toBe("invalid_state")

    const missing = await resolveConflict(
      root,
      USER_ID,
      "cf_zzzzzzzzzzzz",
      { choice: "keep_old" },
      options(T3),
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe("not_found")

    const badId = await resolveConflict(root, USER_ID, "not-an-id", { choice: "keep_old" }, options(T3))
    expect(badId.ok).toBe(false)
    if (!badId.ok) expect(badId.code).toBe("not_found")
  })
})

describe("FR-020 冲突处理故障回滚到操作前字节", () => {
  test("new_replaces_old 写提议失败时回滚：冲突文件/索引/旧条目/提议逐字节还原，无半条新条目", async () => {
    const root = await tempDir()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
    })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldActive = entryPath(root, USER_ID, "preference", target.id)
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", target.id)
    const newActive = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    const oldBytes = await readFile(oldActive, "utf8")
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const indexBytes = await readBytes(paths.index)
    const proposalFile = proposalPath(root, USER_ID, proposal.id)
    const proposalBytes = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2),
        deps: fault.deps,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(fault.fired).toBe(true)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe("write_failed")

    expect(await exists(newActive)).toBe(false)
    expect(await exists(oldArchive)).toBe(false)
    expect(await readFile(oldActive, "utf8")).toBe(oldBytes)
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readBytes(paths.index)).toBe(indexBytes)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytes)
    const oldRead = await readEntry(root, USER_ID, "preference", target.id)
    expect(oldRead.status).toBe("ok")
    if (oldRead.status === "ok") {
      expect(oldRead.entry.status).toBe("active")
      expect(oldRead.entry.superseded_by === null).toBe(true)
    }
    const raw = await readConflictsRaw(root)
    expect(raw.conflicts[0].state).toBe("open")
    expect(raw.conflicts[0].resolution === undefined || raw.conflicts[0].resolution === null).toBe(true)
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) expect(proposalRead.proposal.state).toBe("pending")
  })
})

describe("T005 Fix Round 1 回归", () => {
  test("keep_old 写提议失败时回滚冲突文件与提议，零 reject 审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { proposal, conflict } = await seedOpenConflict(root, { conflictId: "cf_aaaaaaaaaaaa" })
    const paths = personalMemoryPaths(root, USER_ID)
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const proposalFile = proposalPath(root, USER_ID, proposal.id)
    const proposalBytes = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "keep_old" },
      {
        ...options(T2),
        deps: fault.deps,
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
      },
    )
    expect(fault.fired).toBe(true)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe("write_failed")
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytes)
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) expect(proposalRead.proposal.state).toBe("pending")
    expect(ctx.events.length).toBe(0)
  })

  test("keep_both 写提议失败时回滚新条目/索引/冲突/提议，零审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, { conflictId: "cf_aaaaaaaaaaaa" })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldActive = entryPath(root, USER_ID, "preference", target.id)
    const oldBytes = await readFile(oldActive, "utf8")
    const newActive = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const indexBytes = await readBytes(paths.index)
    const proposalFile = proposalPath(root, USER_ID, proposal.id)
    const proposalBytes = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "keep_both" },
      {
        ...options(T2),
        deps: fault.deps,
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(fault.fired).toBe(true)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe("write_failed")
    expect(await exists(newActive)).toBe(false)
    expect(await readFile(oldActive, "utf8")).toBe(oldBytes)
    expect(await readBytes(paths.index)).toBe(indexBytes)
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytes)
    const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
    if (proposalRead.ok) expect(proposalRead.proposal.state).toBe("pending")
    expect(ctx.events.length).toBe(0)
  })

  test("new_replaces_old 常驻预算超限拒绝，不落任何文件、不写审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, {
      conflictId: "cf_aaaaaaaaaaaa",
      targetOverrides: { title: "旧标题", body: "旧正文。" },
      proposalOverrides: {
        title: "新偏好标题比较长",
        body: "新偏好正文内容明显比旧正文长很多很多。",
      },
    })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldActive = entryPath(root, USER_ID, "preference", target.id)
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", target.id)
    const newActive = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    const oldBytes = await readFile(oldActive, "utf8")
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const indexBytes = await readBytes(paths.index)
    const proposalBytes = await readFile(proposalPath(root, USER_ID, proposal.id), "utf8")

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2),
        env: { OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET: "20" },
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.code).toBe("rules_budget_exceeded")
      expect(resolved.usage === undefined).toBe(false)
    }
    expect(await exists(newActive)).toBe(false)
    expect(await exists(oldArchive)).toBe(false)
    expect(await readFile(oldActive, "utf8")).toBe(oldBytes)
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readBytes(paths.index)).toBe(indexBytes)
    expect(await readFile(proposalPath(root, USER_ID, proposal.id), "utf8")).toBe(proposalBytes)
    expect(ctx.events.length).toBe(0)
  })

  test("new_replaces_old / keep_both 无操作人时 confirmed_by 与 resolution.by 回退 userId", async () => {
    for (const choice of ["new_replaces_old", "keep_both"] as const) {
      const root = await tempDir()
      const { proposal, conflict } = await seedOpenConflict(root, { conflictId: "cf_aaaaaaaaaaaa" })
      const newEntryId = choice === "new_replaces_old" ? "pm_bbbbbbbbbbbb" : "pm_cccccccccccc"
      const resolved = await resolveConflict(
        root,
        USER_ID,
        conflict.id,
        { choice },
        { ...options(T2), newEntryId },
      )
      expect(resolved.ok).toBe(true)
      const newRead = await readEntry(root, USER_ID, "preference", newEntryId)
      expect(newRead.status).toBe("ok")
      if (newRead.status === "ok") expect(newRead.entry.confirmed_by).toBe(USER_ID)
      const raw = await readConflictsRaw(root)
      const record = raw.conflicts.find((item) => item.id === conflict.id)!
      expect(isPlainRecord(record.resolution) ? record.resolution.by : undefined).toBe(USER_ID)
      const proposalRead = await readProposal(root, USER_ID, proposal.id, options(T2))
      if (proposalRead.ok) {
        expect(proposalRead.proposal.decided_by).toBe(USER_ID)
        expect(proposalRead.proposal.state).toBe("confirmed")
      }
    }
  })

  test("new_replaces_old 删除旧条目前复核 updated_at，发现并发改写则回滚并返回 conflict", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const { target, proposal, conflict } = await seedOpenConflict(root, { conflictId: "cf_aaaaaaaaaaaa" })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldActive = entryPath(root, USER_ID, "preference", target.id)
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", target.id)
    const newActive = entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    const oldBytes = await readFile(oldActive, "utf8")
    const conflictBytes = await readFile(paths.conflicts, "utf8")
    const proposalBytes = await readFile(proposalPath(root, USER_ID, proposal.id), "utf8")
    const concurrentUpdatedAt = "2026-12-20T12:05:00Z"
    let injected = false
    const deps = {
      renameFile: async (from: string, to: string) => {
        await rename(from, to)
        if (!injected && to === oldArchive) {
          injected = true
          const changed = normalizeEntry({
            ...target,
            title: "并发改写标题",
            body: "并发改写正文。",
            updated_at: concurrentUpdatedAt,
          })
          await writeFile(oldActive, serializeEntry(changed), "utf8")
        }
      },
    }

    const resolved = await resolveConflict(
      root,
      USER_ID,
      conflict.id,
      { choice: "new_replaces_old" },
      {
        ...options(T2),
        deps,
        audit: ctx.audit,
        decidedBy: "u_actor_conflicts",
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(injected).toBe(true)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.code).toBe("conflict")
      expect(resolved.current_updated_at).toBe(concurrentUpdatedAt)
    }
    expect(await exists(newActive)).toBe(false)
    expect(await exists(oldArchive)).toBe(false)
    expect(await readFile(oldActive, "utf8")).toBe(oldBytes)
    expect(await readFile(paths.conflicts, "utf8")).toBe(conflictBytes)
    expect(await readFile(proposalPath(root, USER_ID, proposal.id), "utf8")).toBe(proposalBytes)
    expect(ctx.events.length).toBe(0)
  })
})
