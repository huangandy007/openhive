import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Audit } from "@opencode-ai/auth/audit"
import {
  ONE_TIME_NOTE,
  computeProposalFingerprint,
  confirmProposal,
  createProposal,
  deferProposal,
  hasConfirmedProposal,
  keepProposalInProject,
  listProposals,
  readProposal,
  rejectProposal,
} from "../../src/personal-memory/proposals"
import { KIND_IDS } from "../../src/personal-memory/constants"
import { createStubJudge } from "../../src/personal-memory/judge"
import { isPlainRecord } from "../../src/personal-memory/proposal-store"
import { readEntry } from "../../src/personal-memory/storage"
import { entryPath, personalMemoryPaths, proposalPath } from "../../src/personal-memory/paths"

const USER_ID = "u_t005_proposals"
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:01:00Z"
const T2 = "2026-12-20T10:02:00Z"
const T3 = "2026-12-20T10:03:00Z"
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-proposals-"))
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

async function readJsonRecord(path: string): Promise<Record<string, unknown>> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"))
  if (!isPlainRecord(raw)) throw new Error(`JSON 不是对象：${path}`)
  return raw
}

function options(now = T0, extra: Record<string, unknown> = {}) {
  return { now: () => new Date(now), judge: createStubJudge(), ...extra }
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
      actor: { actorId: "u_audit_proposals", actorName: "测试民警", actorPoliceNo: "P000000" },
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
    source: { type: "conversation", ref: "ses_abc123" },
    confidence: "INFERRED",
    applicable_when: "撰写分析结论时",
    not_applicable_when: "用户明确要求先列推理过程时",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: "proj_001",
    pre_approved: false,
    message_id: "msg_001",
    session_id: "ses_abc123",
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("FR-014 / C-TOOL-3 提议落盘 schema 与 fingerprint 去重", () => {
  test("FR-014 新提议写入 _inbox/<pr_xxx>.json，包含全部字段且 state=pending", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), {
      ...options(T0),
      audit: ctx.audit,
    })
    expect(created.ok).toBe(true)
    if (!created.ok || created.deduped) return
    const file = proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa")
    expect(await exists(file)).toBe(true)
    const raw = await readJsonRecord(file)
    expect(raw.id).toBe("pr_aaaaaaaaaaaa")
    const rawFingerprint = raw.fingerprint
    expect(typeof rawFingerprint === "string" && rawFingerprint.length === 64).toBe(true)
    if (typeof rawFingerprint !== "string") throw new Error("预期 fingerprint 为字符串")
    expect(raw.action).toBe("create")
    expect(raw.kind).toBe("preference")
    expect(raw.kind_reason).toBe("用户表达了固定输出偏好")
    expect(raw.scope).toBe("global")
    expect(raw.title).toBe("结论先行")
    expect(raw.body).toBe("先给结论，再给依据。")
    expect(raw.source).toEqual({ type: "conversation", ref: "ses_abc123" })
    expect(raw.confidence).toBe("INFERRED")
    expect(raw.applicable_when).toBe("撰写分析结论时")
    expect(raw.not_applicable_when).toBe("用户明确要求先列推理过程时")
    expect(raw.target_entry_id === null).toBe(true)
    expect(raw.check_result).toEqual({ nonFact: "pass", deterministicHits: [] })
    expect(raw.created_at).toBe(T0)
    expect(raw.state).toBe("pending")
    expect(raw.decided_at === null).toBe(true)
    expect(raw.decided_by === null).toBe(true)
    expect(raw.message_id).toBe("msg_001")
    expect(raw.session_id).toBe("ses_abc123")
    expect(raw.project_id).toBe("proj_001")
    expect(raw.pre_approved).toBe(false)

    const read = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T0))
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.proposal.id).toBe("pr_aaaaaaaaaaaa")
      expect(read.proposal.state).toBe("pending")
      expect(read.proposal.fingerprint).toBe(rawFingerprint)
    }

    // 写审计 propose：detail 仅白名单且不含正文/标题/source.ref 原值
    expect(ctx.events.length).toBe(1)
    expect(ctx.events[0].action).toBe("personal_memory.propose")
    expect(ctx.events[0].targetType).toBe("personal_memory_proposal")
    expect(ctx.events[0].targetId).toBe("pr_aaaaaaaaaaaa")
    expect(Object.keys(ctx.events[0].detail ?? {}).sort()).toEqual([
      "action",
      "fingerprint",
      "kind",
      "kind_reason",
      "scope",
      "session_id",
    ])
    const auditText = JSON.stringify(ctx.events[0])
    expect(auditText.includes("先给结论")).toBe(false)
    expect(auditText.includes("结论先行")).toBe(false)
  })

  test("FR-014 fingerprint 按规范化 kind/scope/title/body 计算：空白差异同指纹，内容差异不同指纹", () => {
    const a = computeProposalFingerprint({
      kind: "preference",
      scope: "global",
      title: "  结论先行 ",
      body: "先给结论，\n再给依据。",
    })
    const b = computeProposalFingerprint({
      kind: "preference",
      scope: "global",
      title: "结论先行",
      body: "先给结论， 再给依据。",
    })
    const c = computeProposalFingerprint({
      kind: "preference",
      scope: "global",
      title: "结论先行",
      body: "先给依据，再给结论。",
    })
    const d = computeProposalFingerprint({
      kind: "persona",
      scope: "global",
      title: "结论先行",
      body: "先给结论，再给依据。",
    })
    expect(a).toBe(b)
    expect(a === c).toBe(false)
    expect(a === d).toBe(false)
    expect(/^[0-9a-f]{64}$/.test(a)).toBe(true)
  })

  test("FR-018 同 fingerprint 已被 rejected/confirmed 时去重不新增文件、不写审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const first = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), {
      ...options(T0),
      audit: ctx.audit,
    })
    expect(first.ok).toBe(true)
    const pendingDup = await createProposal(root, USER_ID, proposalInput({ id: "pr_bbbbbbbbbbbb" }), {
      ...options(T1),
      audit: ctx.audit,
    })
    expect(pendingDup.ok).toBe(true)
    if (pendingDup.ok) expect(pendingDup.deduped).toBe(false)

    const rejected = await rejectProposal(root, USER_ID, "pr_aaaaaaaaaaaa", {
      ...options(T1),
      audit: ctx.audit,
    })
    expect(rejected.ok).toBe(true)
    const eventsBefore = ctx.events.length
    const dup = await createProposal(root, USER_ID, proposalInput({ id: "pr_cccccccccccc" }), {
      ...options(T2),
      audit: ctx.audit,
    })
    expect(dup.ok).toBe(true)
    if (dup.ok && dup.deduped) {
      expect(dup.state).toBe("rejected")
      expect(dup.message).toBe("已有相同的提议")
    } else {
      throw new Error("预期被去重")
    }
    expect(await exists(proposalPath(root, USER_ID, "pr_cccccccccccc"))).toBe(false)
    expect(ctx.events.length).toBe(eventsBefore)
  })

  test("C-TOOL-3 入参校验：缺 kind_reason / 空 applicable_when / 非补来源缺 target / 非法 action 拒绝", async () => {
    const root = await tempDir()
    const badKindReason = await createProposal(root, USER_ID, proposalInput({ kind_reason: " " }), options(T0))
    expect(badKindReason.ok).toBe(false)
    if (!badKindReason.ok) expect(badKindReason.code).toBe("bad_request")

    const badApplicable = await createProposal(root, USER_ID, proposalInput({ applicable_when: "" }), options(T0))
    expect(badApplicable.ok).toBe(false)

    const missingTarget = await createProposal(
      root,
      USER_ID,
      proposalInput({ action: "correct", target_entry_id: null }),
      options(T0),
    )
    expect(missingTarget.ok).toBe(false)
    if (!missingTarget.ok) expect(missingTarget.code).toBe("bad_request")

    const badAction = await createProposal(root, USER_ID, proposalInput({ action: "merge" }), options(T0))
    expect(badAction.ok).toBe(false)
    if (!badAction.ok) expect(badAction.code).toBe("bad_request")

    const badScope = await createProposal(root, USER_ID, proposalInput({ scope: "scenario:nope" }), options(T0))
    expect(badScope.ok).toBe(false)
    if (!badScope.ok) expect(badScope.code).toBe("invalid_scope")

    const longTitle = await createProposal(root, USER_ID, proposalInput({ title: "字".repeat(31) }), options(T0))
    expect(longTitle.ok).toBe(false)
    if (!longTitle.ok) expect(longTitle.code).toBe("title_too_long")

    const listed = await listProposals(root, USER_ID, options(T0))
    expect(listed.ok).toBe(true)
    if (listed.ok) expect(listed.proposals.length).toBe(0)
  })

  test("FR-013 三问必填字段超过 100 字 ⇒ bad_request 且不落盘（委托 gates 校验）", async () => {
    const root = await tempDir()
    for (const field of ["kind_reason", "applicable_when", "not_applicable_when"] as const) {
      const created = await createProposal(
        root,
        USER_ID,
        proposalInput({ [field]: "字".repeat(101) }),
        options(T0),
      )
      expect(created.ok).toBe(false)
      if (!created.ok) {
        expect(created.code).toBe("bad_request")
        expect(created.field).toBe(field)
      }
    }
    const listed = await listProposals(root, USER_ID, options(T0))
    expect(listed.ok).toBe(true)
    if (listed.ok) expect(listed.proposals.length).toBe(0)
  })
})

describe("FR-016 / FR-017 / FR-020 确认、拒绝、只留本项目、延后与首次说明", () => {
  test("FR-016 / FR-043 确认 CREATE 落盘条目，首次确认返回 one_time_note，第二次确认不再返回", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const first = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), {
      ...options(T0),
      audit: ctx.audit,
    })
    expect(first.ok).toBe(true)
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T1), audit: ctx.audit, newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok && confirmed.state === "confirmed") {
      expect(confirmed.entry_id).toBe("pm_aaaaaaaaaaaa")
      expect(confirmed.one_time_note).toBe(ONE_TIME_NOTE)
    } else {
      throw new Error("预期确认成功")
    }
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(true)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    expect(stored.ok).toBe(true)
    if (stored.ok) {
      expect(stored.proposal.state).toBe("confirmed")
      expect(stored.proposal.decided_at).toBe(T1)
      expect(stored.proposal.decided_by).toBe("u_audit_proposals")
    }
    const actions = ctx.events.map((event) => event.action)
    expect(actions.includes("personal_memory.confirm")).toBe(true)
    expect(actions.includes("personal_memory.create")).toBe(true)

    // 第二次确认（另一条提议）不再返回 one_time_note
    const second = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_bbbbbbbbbbbb", title: "另一条偏好", body: "正文不同。" }),
      { ...options(T1), audit: ctx.audit },
    )
    expect(second.ok).toBe(true)
    const secondConfirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_bbbbbbbbbbbb",
      {},
      { ...options(T2), audit: ctx.audit, newEntryId: "pm_bbbbbbbbbbbb" },
    )
    expect(secondConfirmed.ok).toBe(true)
    if (secondConfirmed.ok && secondConfirmed.state === "confirmed") {
      expect(secondConfirmed.one_time_note === undefined).toBe(true)
    } else {
      throw new Error("预期第二次确认成功")
    }

    // 已确认提议再次确认 → invalid_state
    const again = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T3), audit: ctx.audit, newEntryId: "pm_cccccccccccc" },
    )
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.code).toBe("invalid_state")
    expect(await hasConfirmedProposal(root, USER_ID, options(T3))).toBe(true)
  })

  test("FR-016 改一改保存：edits 生效并重新校验；不合法保持 pending 不落条目", async () => {
    const root = await tempDir()
    const created = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), options(T0))
    expect(created.ok).toBe(true)

    const invalid = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      { edits: { title: "字".repeat(31) } },
      { ...options(T1), newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.code).toBe("title_too_long")
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(false)
    const stillPending = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stillPending.ok) expect(stillPending.proposal.state).toBe("pending")

    const invalidScope = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      { edits: { scope: "bogus" } },
      { ...options(T1), newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(invalidScope.ok).toBe(false)
    if (!invalidScope.ok) expect(invalidScope.code).toBe("invalid_scope")

    const edited = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      { edits: { title: "先结论", body: "先给结论再解释。", kind: "conduct", scope: "scenario:private" } },
      { ...options(T2), newEntryId: "pm_dddddddddddd" },
    )
    expect(edited.ok).toBe(true)
    if (edited.ok && edited.state === "confirmed") {
      expect(edited.entry_id).toBe("pm_dddddddddddd")
    } else {
      throw new Error("预期编辑后确认成功")
    }
    expect(await exists(entryPath(root, USER_ID, "conduct", "pm_dddddddddddd"))).toBe(true)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T2))
    if (stored.ok) {
      expect(stored.proposal.title).toBe("先结论")
      expect(stored.proposal.kind).toBe("conduct")
      expect(stored.proposal.scope).toBe("scenario:private")
    }
  })

  test("FR-012 非事实闸 blocked 的提议在创建阶段拒绝且不写 _inbox", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const created = await createProposal(
      root,
      USER_ID,
      proposalInput({
        id: "pr_aaaaaaaaaaaa",
        check_result: { nonFact: "blocked", deterministicHits: ["id_card"] },
      }),
      { ...options(T0), audit: ctx.audit },
    )
    expect(created.ok).toBe(false)
    if (!created.ok) {
      expect(created.code).toBe("non_fact_blocked")
      expect(created.message).toBe(
        "这条内容涉及具体事实信息，不能存为跨项目记忆。可改写为不含事实的方法或偏好后再试，或在项目知识库中记录。",
      )
    }
    expect(await exists(proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa"))).toBe(false)
    expect(ctx.events.length).toBe(0)
    const listed = await listProposals(root, USER_ID, options(T0))
    expect(listed.ok).toBe(true)
    if (listed.ok) expect(listed.proposals.length).toBe(0)
  })

  test("FR-012 缺 check_result 拒绝创建（fail-closed，无默认 pass，不写 _inbox）", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const withoutCheckResult = proposalInput({ id: "pr_aaaaaaaaaaaa" })
    delete (withoutCheckResult as Record<string, unknown>).check_result
    const created = await createProposal(root, USER_ID, withoutCheckResult, {
      ...options(T0),
      audit: ctx.audit,
    })
    expect(created.ok).toBe(false)
    if (!created.ok) {
      expect(created.code).toBe("bad_request")
      expect(created.field).toBe("check_result")
    }
    expect(await exists(proposalPath(root, USER_ID, "pr_aaaaaaaaaaaa"))).toBe(false)
    expect(ctx.events.length).toBe(0)
  })

  test("FR-018 state=confirmed 的同指纹提议命中去重，不写新文件与新审计", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const first = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), {
      ...options(T0),
      audit: ctx.audit,
    })
    expect(first.ok).toBe(true)
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T1), audit: ctx.audit, newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(true)
    const eventsBefore = ctx.events.length
    const dup = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_bbbbbbbbbbbb", title: " 结论先行 ", body: "  先给结论，再给依据。  " }),
      { ...options(T2), audit: ctx.audit },
    )
    expect(dup.ok).toBe(true)
    if (dup.ok && dup.deduped) {
      expect(dup.state).toBe("confirmed")
      expect(dup.proposal_id).toBe("pr_aaaaaaaaaaaa")
      expect(dup.message).toBe("已有相同的提议")
    } else {
      throw new Error("预期命中 confirmed 去重")
    }
    expect(await exists(proposalPath(root, USER_ID, "pr_bbbbbbbbbbbb"))).toBe(false)
    expect(ctx.events.length).toBe(eventsBefore)
  })

  test("无操作人时确认回退 userId（decided_by 与条目 confirmed_by 不为 null）", async () => {
    const root = await tempDir()
    const created = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), options(T0))
    expect(created.ok).toBe(true)
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T1), newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(true)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    expect(stored.ok).toBe(true)
    if (stored.ok) expect(stored.proposal.decided_by).toBe(USER_ID)
    const entry = await readEntry(root, USER_ID, "preference", "pm_aaaaaaaaaaaa")
    expect(entry.status).toBe("ok")
    if (entry.status === "ok") expect(entry.entry.confirmed_by).toBe(USER_ID)
  })

  test("读取待确认区失败时确认返回 read_failed，不落条目且提议保持 pending", async () => {
    const root = await tempDir()
    const created = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), options(T0))
    expect(created.ok).toBe(true)
    const inboxPath = personalMemoryPaths(root, USER_ID).inbox
    const deps = {
      readDir: async (path: string) => {
        if (path === inboxPath) {
          throw Object.assign(new Error("目录无权限"), { code: "EACCES" })
        }
        return readdir(path, { withFileTypes: true })
      },
    }
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T1), deps, newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(false)
    if (!confirmed.ok) expect(confirmed.code).toBe("read_failed")
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(false)
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stored.ok) expect(stored.proposal.state).toBe("pending")
  })

  test("FR-018 拒绝：仅 pending 可拒；rejectStreak 仅 pre_approved=false 累加；幂等重试不重复累加", async () => {
    const root = await tempDir()
    const ctx = auditContext()
    const aiCreated = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_aaaaaaaaaaaa", pre_approved: false }),
      options(T0),
    )
    expect(aiCreated.ok).toBe(true)
    const rejected = await rejectProposal(root, USER_ID, "pr_aaaaaaaaaaaa", {
      ...options(T1),
      audit: ctx.audit,
    })
    expect(rejected.ok).toBe(true)
    if (rejected.ok) {
      expect(rejected.state).toBe("rejected")
      expect(rejected.rejectStreakIncremented).toBe(true)
    }
    const reRejected = await rejectProposal(root, USER_ID, "pr_aaaaaaaaaaaa", {
      ...options(T2),
      audit: ctx.audit,
    })
    expect(reRejected.ok).toBe(true)
    if (reRejected.ok) {
      expect(reRejected.state).toBe("rejected")
      expect(reRejected.rejectStreakIncremented).toBe(false)
    }
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stored.ok) {
      expect(stored.proposal.state).toBe("rejected")
      expect(stored.proposal.decided_at).toBe(T1)
      expect(stored.proposal.decided_by).toBe("u_audit_proposals")
    }
    const rejectEvents = ctx.events.filter((event) => event.action === "personal_memory.reject")
    expect(rejectEvents.length).toBe(1)
    expect(rejectEvents[0].detail?.fingerprint).toBe(stored.ok ? stored.proposal.fingerprint : "")

    const userCreated = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_bbbbbbbbbbbb", pre_approved: true, title: "用户主动", body: "用户主动正文" }),
      options(T1),
    )
    expect(userCreated.ok).toBe(true)
    const userRejected = await rejectProposal(root, USER_ID, "pr_bbbbbbbbbbbb", options(T2))
    expect(userRejected.ok).toBe(true)
    if (userRejected.ok) expect(userRejected.rejectStreakIncremented).toBe(false)

    const deferred = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_cccccccccccc", title: "待定", body: "待定正文" }),
      options(T1),
    )
    expect(deferred.ok).toBe(true)
    expect((await deferProposal(root, USER_ID, "pr_cccccccccccc", options(T2))).ok).toBe(true)
    const rejectDeferred = await rejectProposal(root, USER_ID, "pr_cccccccccccc", options(T3))
    expect(rejectDeferred.ok).toBe(false)
    if (!rejectDeferred.ok) expect(rejectDeferred.code).toBe("invalid_state")
  })

  test("FR-017 只留本项目：优先提议 project_id，其次当前会话项目，无项目返回 no_project_context", async () => {
    const root = await tempDir()
    const withStored = await createProposal(
      root,
      USER_ID,
      proposalInput({ id: "pr_aaaaaaaaaaaa", project_id: "proj_stored", scope: "global" }),
      options(T0),
    )
    expect(withStored.ok).toBe(true)
    const keptStored = await keepProposalInProject(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      { projectId: "proj_current" },
      { ...options(T1), newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(keptStored.ok).toBe(true)
    if (keptStored.ok && keptStored.state === "confirmed") {
      expect(keptStored.entry_id).toBe("pm_aaaaaaaaaaaa")
      expect(keptStored.one_time_note).toBe(ONE_TIME_NOTE)
    } else {
      throw new Error("预期只留本项目成功")
    }
    const storedEntry = await readProposalEntryScope(root, "pm_aaaaaaaaaaaa")
    expect(storedEntry).toBe("project:proj_stored")

    const fallback = await createProposal(
      root,
      USER_ID,
      proposalInput({
        id: "pr_bbbbbbbbbbbb",
        project_id: null,
        scope: "global",
        title: "第二个偏好",
        body: "第二个正文。",
      }),
      options(T1),
    )
    expect(fallback.ok).toBe(true)
    const keptFallback = await keepProposalInProject(
      root,
      USER_ID,
      "pr_bbbbbbbbbbbb",
      { projectId: "proj_current" },
      { ...options(T2), newEntryId: "pm_bbbbbbbbbbbb" },
    )
    expect(keptFallback.ok).toBe(true)
    expect(await readProposalEntryScope(root, "pm_bbbbbbbbbbbb")).toBe("project:proj_current")

    const noProject = await createProposal(
      root,
      USER_ID,
      proposalInput({
        id: "pr_cccccccccccc",
        project_id: null,
        scope: "global",
        title: "第三个偏好",
        body: "第三个正文。",
      }),
      options(T1),
    )
    expect(noProject.ok).toBe(true)
    const failed = await keepProposalInProject(root, USER_ID, "pr_cccccccccccc", {}, options(T2))
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.code).toBe("no_project_context")
  })

  test("FR-020 延后：pending → deferred 不执行动作；非法迁移返回 invalid_state", async () => {
    const root = await tempDir()
    const created = await createProposal(root, USER_ID, proposalInput({ id: "pr_aaaaaaaaaaaa" }), options(T0))
    expect(created.ok).toBe(true)
    const deferred = await deferProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    expect(deferred.ok).toBe(true)
    if (deferred.ok) expect(deferred.state).toBe("deferred")
    const stored = await readProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T1))
    if (stored.ok) {
      expect(stored.proposal.state).toBe("deferred")
      expect(stored.proposal.decided_at).toBe(T1)
    }
    expect(await exists(entryPath(root, USER_ID, "preference", "pm_aaaaaaaaaaaa"))).toBe(false)

    const deferAgain = await deferProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T2))
    expect(deferAgain.ok).toBe(false)
    if (!deferAgain.ok) expect(deferAgain.code).toBe("invalid_state")

    // 待定提议可在待确认区再次确认
    const confirmed = await confirmProposal(
      root,
      USER_ID,
      "pr_aaaaaaaaaaaa",
      {},
      { ...options(T3), newEntryId: "pm_aaaaaaaaaaaa" },
    )
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok && confirmed.state === "confirmed") {
      expect(confirmed.entry_id).toBe("pm_aaaaaaaaaaaa")
      expect(confirmed.one_time_note).toBe(ONE_TIME_NOTE)
    } else {
      throw new Error("预期待定提议确认成功")
    }
    const deferConfirmed = await deferProposal(root, USER_ID, "pr_aaaaaaaaaaaa", options(T3))
    expect(deferConfirmed.ok).toBe(false)
    if (!deferConfirmed.ok) expect(deferConfirmed.code).toBe("invalid_state")
  })

  test("C-API-3 不存在的提议返回 not_found；损坏的提议文件返回 read_failed", async () => {
    const root = await tempDir()
    const missing = await readProposal(root, USER_ID, "pr_zzzzzzzzzzzz", options(T0))
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe("not_found")
    const confirmMissing = await confirmProposal(root, USER_ID, "pr_zzzzzzzzzzzz", {}, options(T0))
    expect(confirmMissing.ok).toBe(false)
    if (!confirmMissing.ok) expect(confirmMissing.code).toBe("not_found")

    const paths = personalMemoryPaths(root, USER_ID)
    const { mkdir, writeFile } = await import("node:fs/promises")
    await mkdir(paths.inbox, { recursive: true })
    await writeFile(join(paths.inbox, "pr_badbadbadbad.json"), "{not json", "utf8")
    const corrupt = await readProposal(root, USER_ID, "pr_badbadbadbad", options(T0))
    expect(corrupt.ok).toBe(false)
    if (!corrupt.ok) expect(corrupt.code).toBe("read_failed")
  })
})

async function readProposalEntryScope(root: string, entryId: string): Promise<string | null> {
  for (const kind of KIND_IDS) {
    const result = await readEntry(root, USER_ID, kind, entryId)
    if (result.status === "ok") return result.entry.scope
  }
  return null
}
