import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Audit } from "@opencode-ai/auth/audit"
import {
  CORROBORATING_SOURCES_KEY,
  applyProposalAction,
  corroboratingSourcesOf,
} from "../../src/personal-memory/actions"
import { createEntry } from "../../src/personal-memory/entries"
import { normalizeEntry, serializeEntry } from "../../src/personal-memory/frontmatter"
import { confirmProposal, createProposal, readProposal } from "../../src/personal-memory/proposals"
import {
  archiveEntryPath,
  entryPath,
  personalMemoryPaths,
  proposalPath,
} from "../../src/personal-memory/paths"
import { isPlainRecord } from "../../src/personal-memory/proposal-store"
import { readEntry } from "../../src/personal-memory/storage"
import type { Entry, Proposal } from "../../src/personal-memory/types"

const USER_ID = "u_t005_actions"
const T0 = "2026-12-20T11:00:00Z"
const T1 = "2026-12-20T11:01:00Z"
const T2 = "2026-12-20T11:02:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-actions-"))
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

async function readJsonRecord(path: string): Promise<Record<string, unknown>> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"))
  if (!isPlainRecord(raw)) throw new Error(`JSON 不是对象：${path}`)
  return raw
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter(isPlainRecord)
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
      actor: { actorId: "u_actor_actions", actorName: "测试民警", actorPoliceNo: "P000001" },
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
    action: "create",
    kind: "preference",
    kind_reason: "用户表达了固定输出偏好",
    scope: "global",
    title: "结论先行",
    body: "先给结论，再给依据。",
    source: { type: "conversation", ref: "ses_action_001" },
    confidence: "INFERRED",
    applicable_when: "撰写分析结论时",
    not_applicable_when: "用户明确要求先列推理过程时",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: "proj_001",
    pre_approved: false,
    message_id: "msg_001",
    session_id: "ses_action_001",
    ...overrides,
  }
}

async function seedProposal(
  root: string,
  id: string,
  overrides: Record<string, unknown> = {},
  now = T0,
): Promise<Proposal> {
  const created = await createProposal(root, USER_ID, proposalInput({ id, ...overrides }), options(now))
  if (!created.ok || created.deduped) throw new Error("种提议失败")
  const read = await readProposal(root, USER_ID, id, options(now))
  if (!read.ok) throw new Error("读提议失败")
  return read.proposal
}

async function seedEntry(root: string, id: string, overrides: Record<string, unknown> = {}): Promise<Entry> {
  const created = await createEntry(
    root,
    USER_ID,
    {
      id,
      kind: "preference",
      scope: "global",
      title: "旧偏好",
      body: "旧正文内容。",
      source: { type: "conversation", ref: "ses_old_001" },
      ...overrides,
    },
    options(T0),
  )
  if (!created.ok) throw new Error(`种条目失败：${created.code}`)
  return created.entry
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

describe("FR-016 / FR-019 四动作落盘：CREATE / CORROBORATE / REFINE / CORRECT", () => {
  test("CREATE 提议确认后落盘为 CONFIRMED 条目，来源与确认人来自提议/操作人", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const proposal = await seedProposal(root, "pr_aaaaaaaaaaaa")
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      audit: ctx.audit,
      decidedBy: "u_actor_actions",
      newEntryId: "pm_aaaaaaaaaaaa",
    })
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      expect(applied.action).toBe("create")
      expect(applied.state).toBe("confirmed")
      expect(applied.entry_id).toBe("pm_aaaaaaaaaaaa")
    } else {
      throw new Error("预期 CREATE 成功")
    }
    const read = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    expect(read.status).toBe("ok")
    if (read.status === "ok") {
      const entry = read.entry
      expect(entry.kind).toBe("preference")
      expect(entry.scope).toBe("global")
      expect(entry.title).toBe("结论先行")
      expect(entry.body).toBe("先给结论，再给依据。")
      expect(entry.source).toEqual({ type: "conversation", ref: "ses_action_001" })
      expect(entry.confidence).toBe("CONFIRMED")
      expect(entry.confirmed_by).toBe("u_actor_actions")
      expect(entry.confirmed_at).toBe(T1)
      expect(entry.created_at).toBe(T1)
      expect(entry.updated_at).toBe(T1)
      expect(entry.supersedes === null).toBe(true)
    }
    const createEvents = ctx.events.filter((event) => event.action === "personal_memory.create")
    expect(createEvents.length).toBe(1)
    expect(createEvents[0].targetId).toBe("pm_aaaaaaaaaaaa")
    expect(createEvents[0].detail?.source_type).toBe("conversation")
  })

  test("无 decidedBy 且无审计操作人时 confirmed_by 回退 userId（本人确认）", async () => {
    const root = await tempDir()
    const proposal = await seedProposal(root, "pr_aaaaaaaaaaaa")
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      newEntryId: "pm_aaaaaaaaaaaa",
    })
    expect(applied.ok).toBe(true)
    const read = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    expect(read.status).toBe("ok")
    if (read.status === "ok") expect(read.entry.confirmed_by).toBe(USER_ID)
  })

  test("CORROBORATE 遇损坏的 corroborating_sources 拒绝覆盖并返回 read_failed", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const target = await seedEntry(root, "pm_aaaaaaaaaaaa")
    const targetFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const corrupted = normalizeEntry({
      ...target,
      extra: { [CORROBORATING_SOURCES_KEY]: "{not-json" },
    })
    await writeFile(targetFile, serializeEntry(corrupted), "utf8")
    const bytesBefore = await readFile(targetFile, "utf8")
    const proposal = await seedProposal(root, "pr_bbbbbbbbbbbb", {
      action: "corroborate",
      kind_reason: "会话中再次出现同一偏好",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "结论先行",
      body: "先给结论，再给依据。",
      source: { type: "conversation", ref: "ses_new_002" },
    })
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      audit: ctx.audit,
      newEntryId: "pm_bbbbbbbbbbbb",
    })
    expect(applied.ok).toBe(false)
    if (!applied.ok) expect(applied.code).toBe("read_failed")
    expect(await readFile(targetFile, "utf8")).toBe(bytesBefore)
    expect(ctx.events.length).toBe(0)
  })

  test("CORROBORATE 仅追加去重来源，正文/标题/主来源不变，updated_at 更新并写 update 审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const target = await seedEntry(root, "pm_aaaaaaaaaaaa")
    const targetFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const beforeText = await readFile(targetFile, "utf8")
    const proposal = await seedProposal(root, "pr_bbbbbbbbbbbb", {
      action: "corroborate",
      kind_reason: "会话中再次出现同一偏好",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "结论先行",
      body: "先给结论，再给依据。",
      source: { type: "conversation", ref: "ses_new_002" },
    })
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      audit: ctx.audit,
      decidedBy: "u_actor_actions",
    })
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      expect(applied.action).toBe("corroborate")
      expect(applied.entry_id).toBe("pm_aaaaaaaaaaaa")
      expect(applied.target_entry_id).toBe("pm_aaaaaaaaaaaa")
    } else {
      throw new Error("预期 CORROBORATE 成功")
    }
    const read = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    expect(read.status).toBe("ok")
    if (read.status === "ok") {
      const entry = read.entry
      expect(entry.title).toBe(target.title)
      expect(entry.body).toBe(target.body)
      expect(entry.kind).toBe(target.kind)
      expect(entry.scope).toBe(target.scope)
      expect(entry.source).toEqual({ type: "conversation", ref: "ses_old_001" })
      expect(entry.confidence).toBe(target.confidence)
      expect(entry.created_at).toBe(target.created_at)
      expect(entry.updated_at).toBe(T1)
      const sources = corroboratingSourcesOf(entry)
      expect(sources.length).toBe(2)
      expect(sources[0]).toEqual({ type: "conversation", ref: "ses_old_001" })
      expect(sources[1]).toEqual({ type: "conversation", ref: "ses_new_002" })
      const rawExtra = entry.extra?.[CORROBORATING_SOURCES_KEY]
      expect(typeof rawExtra).toBe("string")
      if (typeof rawExtra !== "string") throw new Error("预期存在佐证来源 JSON")
      expect(JSON.parse(rawExtra)).toEqual([{ type: "conversation", ref: "ses_new_002" }])
    }
    const afterText = await readFile(targetFile, "utf8")
    expect(afterText.includes("旧正文内容。")).toBe(true)
    expect(afterText === beforeText).toBe(false)

    const updateEvents = ctx.events.filter((event) => event.action === "personal_memory.update")
    expect(updateEvents.length).toBe(1)
    expect(updateEvents[0].targetId).toBe("pm_aaaaaaaaaaaa")
    expect(updateEvents[0].detail?.change_type).toBe("edit")
    expect(Object.keys(updateEvents[0].detail ?? {}).sort()).toEqual(["change_type", "kind", "scope"])
    expect(JSON.stringify(updateEvents[0]).includes("旧正文内容")).toBe(false)

    // 同一来源再次佐证去重，不重复追加
    const proposalDup = await seedProposal(root, "pr_cccccccccccc", {
      action: "corroborate",
      kind_reason: "同一来源重复提及",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "结论先行",
      body: "先给结论，再给依据。",
      source: { type: "conversation", ref: "ses_new_002" },
    })
    const appliedDup = await applyProposalAction(root, USER_ID, proposalDup, options(T2))
    expect(appliedDup.ok).toBe(true)
    const afterDup = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    if (afterDup.status === "ok") {
      expect(corroboratingSourcesOf(afterDup.entry).length).toBe(2)
    } else {
      throw new Error("读条目失败")
    }
  })

  test("REFINE 生成新条目并归档旧条目（superseded + superseded_by），审计 change_type=refine", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const target = await seedEntry(root, "pm_aaaaaaaaaaaa")
    const proposal = await seedProposal(root, "pr_dddddddddddd", {
      action: "refine",
      kind_reason: "用户细化了偏好表述",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "结论先行，依据在后",
      body: "先给结论，再分点给依据。",
      source: { type: "project", ref: "proj_001" },
    })
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      audit: ctx.audit,
      decidedBy: "u_actor_actions",
      newEntryId: "pm_bbbbbbbbbbbb",
    })
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      expect(applied.action).toBe("refine")
      expect(applied.entry_id).toBe("pm_bbbbbbbbbbbb")
    } else {
      throw new Error("预期 REFINE 成功")
    }
    const newRead = await readEntry(root, USER_ID, "preference", "pm_bbbbbbbbbbbb")
    expect(newRead.status).toBe("ok")
    if (newRead.status === "ok") {
      expect(newRead.entry.title).toBe("结论先行，依据在后")
      expect(newRead.entry.body).toBe("先给结论，再分点给依据。")
      expect(newRead.entry.supersedes).toBe("pm_aaaaaaaaaaaa")
      expect(newRead.entry.confidence).toBe("CONFIRMED")
      expect(newRead.entry.source).toEqual({ type: "project", ref: "proj_001" })
      expect(newRead.entry.confirmed_by).toBe("u_actor_actions")
      expect(newRead.entry.confirmed_at).toBe(T1)
    }
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(false)
    expect(await exists(archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(true)
    const oldRead = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa", { archived: true })
    expect(oldRead.status).toBe("ok")
    if (oldRead.status === "ok") {
      expect(oldRead.entry.status).toBe("superseded")
      expect(oldRead.entry.superseded_by).toBe("pm_bbbbbbbbbbbb")
      expect(oldRead.entry.title).toBe(target.title)
      expect(oldRead.entry.body).toBe(target.body)
    }
    const updateEvents = ctx.events.filter((event) => event.action === "personal_memory.update")
    expect(updateEvents.length).toBe(1)
    expect(updateEvents[0].targetId).toBe("pm_bbbbbbbbbbbb")
    expect(updateEvents[0].detail?.change_type).toBe("refine")
    expect(updateEvents[0].detail?.supersedes).toBe("pm_aaaaaaaaaaaa")
  })

  test("CORRECT 只创建冲突记录，绝不改旧条目、不归档、不建新条目；重复确认幂等返回同一 conflict_id", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const target = await seedEntry(root, "pm_aaaaaaaaaaaa", {
      title: "旧规则",
      body: "旧规则正文，保持原样。",
    })
    const oldFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const oldBytesBefore = await readFile(oldFile, "utf8")
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const proposal = await seedProposal(root, "pr_eeeeeeeeeeee", {
      action: "correct",
      kind_reason: "用户指出旧规则与现在相反",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "新规则",
      body: "新规则正文，先给依据再给结论。",
      scope: "scenario:private",
      kind: "conduct",
    })
    const applied = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T1),
      audit: ctx.audit,
      decidedBy: "u_actor_actions",
      newEntryId: "pm_cccccccccccc",
      newConflictId: "cf_aaaaaaaaaaaa",
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) throw new Error("预期 CORRECT 创建冲突")
    if (applied.action !== "correct") throw new Error("预期 CORRECT 创建冲突")
    expect(applied.state).toBe("pending")
    expect(typeof applied.conflict_id).toBe("string")
    expect(applied.conflict_id).toBe("cf_aaaaaaaaaaaa")
    expect(applied.entry_id === null).toBe(true)

    // 旧条目字节完全未变，无归档、无新条目
    expect(await readFile(oldFile, "utf8")).toBe(oldBytesBefore)
    expect(await exists(oldArchive)).toBe(false)
    expect(await exists(entryPath(root, USER_ID, "conduct", "pm_cccccccccccc"))).toBe(false)
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_cccccccccccc"))).toBe(false)

    const paths = personalMemoryPaths(root, USER_ID)
    const conflictFile = await readJsonRecord(paths.conflicts)
    expect(conflictFile.version).toBe(1)
    const conflicts = recordsOf(conflictFile.conflicts)
    expect(conflicts.length).toBe(1)
    const conflict = conflicts[0]
    expect(conflict.id).toBe("cf_aaaaaaaaaaaa")
    expect(conflict.proposal_id).toBe("pr_eeeeeeeeeeee")
    expect(conflict.target_entry_id).toBe("pm_aaaaaaaaaaaa")
    expect(conflict.title_old_snapshot).toBe("旧规则")
    expect(conflict.body_old_snapshot).toBe("旧规则正文，保持原样。")
    expect(conflict.title_new).toBe("新规则")
    expect(conflict.body_new_snapshot).toBe("新规则正文，先给依据再给结论。")
    expect(conflict.old_confirmed_at).toBe(target.confirmed_at)
    expect(conflict.old_usage_count).toBe(0)
    expect(conflict.state).toBe("open")

    // 没有 create/update 审计（旧条目未动）
    expect(ctx.events.some((event) => event.action === "personal_memory.create")).toBe(false)
    expect(ctx.events.some((event) => event.action === "personal_memory.update")).toBe(false)

    // 再次确认同一 CORRECT 提议：复用既有 open 冲突，不重复建记录
    const again = await applyProposalAction(root, USER_ID, proposal, {
      ...options(T2),
      audit: ctx.audit,
      decidedBy: "u_actor_actions",
      newEntryId: "pm_dddddddddddd",
      newConflictId: "cf_bbbbbbbbbbbb",
    })
    expect(again.ok).toBe(true)
    if (again.ok && again.action === "correct") expect(again.conflict_id).toBe("cf_aaaaaaaaaaaa")
    const conflictAgain = await readJsonRecord(paths.conflicts)
    expect(recordsOf(conflictAgain.conflicts).length).toBe(1)
    expect(await readFile(oldFile, "utf8")).toBe(oldBytesBefore)
  })

  test("CORROBORATE / REFINE / CORRECT 目标缺失返回 not_found，目标非 active 返回 invalid_state", async () => {
    const root = await tempDir()
    const missing = await seedProposal(root, "pr_ffffffffffff", {
      action: "corroborate",
      kind_reason: "重复提及",
      target_entry_id: "pm_zzzzzzzzzzzz",
    })
    const missingResult = await applyProposalAction(root, USER_ID, missing, options(T1))
    expect(missingResult.ok).toBe(false)
    if (!missingResult.ok) expect(missingResult.code).toBe("not_found")

    const target = await seedEntry(root, "pm_aaaaaaaaaaaa", {
      title: "已停用",
      body: "已停用正文。",
    })
    const { disableEntry } = await import("../../src/personal-memory/entries")
    const disabled = await disableEntry(
      root,
      USER_ID,
      "pm_aaaaaaaaaaaa",
      {},
      options(T1),
    )
    expect(disabled.ok).toBe(true)
    void target
    const proposal = await seedProposal(root, "pr_gggggggggggg", {
      action: "refine",
      kind_reason: "精炼已停用条目",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "新标题",
      body: "新正文。",
    })
    const disabledResult = await applyProposalAction(root, USER_ID, proposal, options(T2))
    expect(disabledResult.ok).toBe(false)
    if (!disabledResult.ok) expect(disabledResult.code).toBe("invalid_state")
  })
})

describe("C-API-3 / data-model §3 确认流程与故障回滚", () => {
  test("确认写提议失败时整体回滚：新条目不落盘、索引回到操作前字节、零 create/confirm 审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const baseline = await seedEntry(root, "pm_000000000001", {
      title: "基线条目",
      body: "基线正文。",
    })
    expect(baseline.id).toBe("pm_000000000001")
    const paths = personalMemoryPaths(root, USER_ID)
    const indexBefore = await readBytes(paths.index)
    expect(indexBefore === null).toBe(false)
    const proposalBefore = await seedProposal(root, "pr_aaaaaaaaaaaa")
    const proposalFile = proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa")
    const proposalBytesBefore = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      {
        ...options(T1),
        deps: fault.deps,
        audit: ctx.audit,
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(fault.fired).toBe(true)
    expect(confirmed.ok).toBe(false)
    if (!confirmed.ok) expect(confirmed.code).toBe("write_failed")

    // 新条目被回滚清理，索引与提议文件逐字节还原，且零审计事件
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await readBytes(paths.index)).toBe(indexBefore)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytesBefore)
    expect(ctx.events.length).toBe(0)
    const read = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    expect(read.ok).toBe(true)
    if (!read.ok) throw new Error("读提议失败")
    expect(read.proposal.state).toBe("pending")
    expect(read.proposal).toEqual(proposalBefore)
  })

  test("REFINE 确认写提议失败时整体回滚：旧条目原样在活跃区、无归档无新条目、索引逐字节还原、零 update/confirm 审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const target = await seedEntry(root, "pm_aaaaaaaaaaaa", {
      title: "旧偏好",
      body: "旧正文内容。",
    })
    const paths = personalMemoryPaths(root, USER_ID)
    const oldActive = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const oldArchive = archiveEntryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const oldBytes = await readFile(oldActive, "utf8")
    const indexBefore = await readBytes(paths.index)
    const proposal = await seedProposal(root, "pr_aaaaaaaaaaaa", {
      action: "refine",
      kind_reason: "细化偏好",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "新偏好",
      body: "新正文内容。",
    })
    const proposalFile = proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa")
    const proposalBytesBefore = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const confirmed = await confirmProposal(
      root,
      USER_ID,
      proposal.id,
      {},
      {
        ...options(T1),
        deps: fault.deps,
        audit: ctx.audit,
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(fault.fired).toBe(true)
    expect(confirmed.ok).toBe(false)
    if (!confirmed.ok) expect(confirmed.code).toBe("write_failed")

    expect(await exists(entryPath(root, USER_ID, "preference", "pm_bbbbbbbbbbbb"))).toBe(false)
    expect(await exists(oldArchive)).toBe(false)
    expect(await readFile(oldActive, "utf8")).toBe(oldBytes)
    const oldRead = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    expect(oldRead.status).toBe("ok")
    if (oldRead.status === "ok") {
      expect(oldRead.entry.status).toBe("active")
      expect(oldRead.entry.superseded_by === null).toBe(true)
      expect(oldRead.entry.title).toBe(target.title)
    }
    expect(await readBytes(paths.index)).toBe(indexBefore)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytesBefore)
    expect(ctx.events.length).toBe(0)
  })

  test("CORROBORATE 确认写提议失败时整体回滚：条目与索引逐字节还原、零 update/confirm 审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    await seedEntry(root, "pm_aaaaaaaaaaaa")
    const targetFile = entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    const targetBytes = await readFile(targetFile, "utf8")
    const paths = personalMemoryPaths(root, USER_ID)
    const indexBefore = await readBytes(paths.index)
    await seedProposal(root, "pr_aaaaaaaaaaaa", {
      action: "corroborate",
      kind_reason: "再次出现同一偏好",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "结论先行",
      body: "先给结论，再给依据。",
      source: { type: "conversation", ref: "ses_corroborate_rollback" },
    })
    const proposalFile = proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa")
    const proposalBytesBefore = await readFile(proposalFile, "utf8")
    const fault = oneShotRenameFailure(proposalFile)

    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      {
        ...options(T1),
        deps: fault.deps,
        audit: ctx.audit,
        newEntryId: "pm_bbbbbbbbbbbb",
      },
    )
    expect(fault.fired).toBe(true)
    expect(confirmed.ok).toBe(false)
    if (!confirmed.ok) expect(confirmed.code).toBe("write_failed")
    expect(await readFile(targetFile, "utf8")).toBe(targetBytes)
    expect(await readBytes(paths.index)).toBe(indexBefore)
    expect(await readFile(proposalFile, "utf8")).toBe(proposalBytesBefore)
    expect(ctx.events.length).toBe(0)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stored.ok) expect(stored.proposal.state).toBe("pending")
  })

  test("审计 record 抛错不阻断确认，条目与提议照常落盘", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const brokenAudit = {
      ...ctx.audit,
      record: async (): Promise<void> => {
        throw new Error("审计库不可用")
      },
    }
    await seedProposal(root, "pr_aaaaaaaaaaaa")
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      {
        ...options(T1),
        audit: brokenAudit,
        newEntryId: "pm_aaaaaaaaaaaa",
      },
    )
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok && confirmed.state === "confirmed") {
      expect(confirmed.entry_id).toBe("pm_aaaaaaaaaaaa")
    } else {
      throw new Error("审计失败不应阻断确认")
    }
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(true)
    expect(ctx.warnings.length > 0).toBe(true)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stored.ok) expect(stored.proposal.state).toBe("confirmed")
  })

  test("首次确认为 CORRECT 时提议保持 pending 并返回 conflict_id，不附首次说明", async () => {
    const root = await tempDir()
    await seedEntry(root, "pm_aaaaaaaaaaaa", { title: "旧规则", body: "旧规则正文。" })
    await seedProposal(root, "pr_aaaaaaaaaaaa", {
      action: "correct",
      kind_reason: "更正旧规则",
      target_entry_id: "pm_aaaaaaaaaaaa",
      title: "新规则",
      body: "新规则正文。",
    })
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T1), newEntryId: "pm_bbbbbbbbbbbb", newConflictId: "cf_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok) {
      expect(confirmed.state).toBe("pending")
      if (confirmed.state === "pending") {
        expect(confirmed.conflict_id).toBe("cf_aaaaaaaaaaaa")
        expect("one_time_note" in confirmed).toBe(false)
      }
    } else {
      throw new Error("预期 CORRECT 确认成功")
    }
    const read = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (read.ok) expect(read.proposal.state).toBe("pending")
    else throw new Error("读提议失败")
  })
})
