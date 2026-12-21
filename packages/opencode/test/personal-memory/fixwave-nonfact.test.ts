/**
 * 027 fix wave · Critical 1：手动写入与确认卡改稿的非事实硬边界。
 *
 * - 手动 create / update / correct 与项目内作用域：确定性扫描（含已知专名），拒绝零落盘。
 * - 确认卡改稿 / 改作用域：完整闸（确定性 + 语义 judge，无 judge fail-closed）。
 * - 三问字段（kind_reason / applicable_when / not_applicable_when）同样被扫描。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Audit } from "@opencode-ai/auth/audit"
import { createEntry, correctEntry, updateEntry, type EntryServiceOptions } from "../../src/personal-memory/entries"
import { createStubJudge } from "../../src/personal-memory/judge"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import { confirmProposal, createProposal, keepProposalInProject, readProposal } from "../../src/personal-memory/proposals"
import type { PersonalMemoryAuditOptions } from "../../src/personal-memory/audit-adapter"

const USER_ID = "u_fixwave_gate"
const T0 = "2026-12-20T10:00:00Z"
const T1 = "2026-12-20T10:01:00Z"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-fixwave-gate-"))
  tempDirs.push(dir)
  return dir
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return false
      throw error
    },
  )
}

async function treeFiles(root: string, userId = USER_ID): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let children
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return
      throw error
    }
    for (const child of children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix === "" ? child.name : `${prefix}/${child.name}`
      const abs = join(dir, child.name)
      if (child.isDirectory()) await walk(abs, rel)
      else files.push(rel)
    }
  }
  await walk(join(root, userId), "")
  return files
}

async function snapshotBytes(root: string, userId = USER_ID): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  for (const rel of await treeFiles(root, userId)) {
    result.set(rel, await readFile(join(root, userId, rel), "utf8"))
  }
  return result
}

function captureAudit(): {
  readonly events: Audit.AuditEventInput[]
  readonly audit: PersonalMemoryAuditOptions
} {
  const events: Audit.AuditEventInput[] = []
  return {
    events,
    audit: {
      target: { execute: async () => [] } as unknown as Audit.AuditTarget,
      actor: { actorId: USER_ID, actorName: "测试民警", actorPoliceNo: "" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: () => {},
    },
  }
}

const SENSITIVE_CASES: readonly {
  readonly name: string
  readonly body: string
  readonly knownNames?: readonly string[]
}[] = [
  { name: "证件号", body: "证件号码 110101199001011234 需要记住。" },
  { name: "手机号", body: "联系电话 13912345678 需要记住。" },
  { name: "银行卡号", body: "收款账户 6222021234567890123 需要记住。" },
  { name: "金额", body: "本次预算 5000元 需要记住。" },
  { name: "项目专名", body: "按合成项目甲的既有口径处理。", knownNames: ["合成项目甲"] },
]

function optionsOf(knownNames?: readonly string[]): EntryServiceOptions {
  return {
    now: () => new Date(T0),
    ...(knownNames !== undefined ? { knownNames } : {}),
  }
}

function baseProposal(overrides: Record<string, unknown> = {}) {
  return {
    action: "create",
    kind: "preference",
    kind_reason: "用户明确表达了固定输出偏好",
    scope: "global",
    title: "偏好提议",
    body: "回答时先给结论，再给依据。",
    source: { type: "conversation", ref: "ses_fixwave_ref" },
    confidence: "INFERRED",
    applicable_when: "任何分析任务",
    not_applicable_when: "用户要求仅列事实时",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: null,
    pre_approved: false,
    message_id: "msg_fixwave_1",
    session_id: "ses_fixwave_1",
    ...overrides,
  }
}

async function seedLegal(root: string, id = "pm_lgl000000001") {
  const seeded = await createEntry(
    root,
    USER_ID,
    {
      id,
      kind: "preference",
      scope: "global",
      title: "先给结论",
      body: "回答时先给结论，再列依据。",
      source: { type: "conversation", ref: "ses_original_ref" },
    },
    optionsOf(),
  )
  if (!seeded.ok) throw new Error(`seed failed: ${seeded.code} ${seeded.message}`)
  return seeded.entry
}

async function seedProposal(root: string, overrides: Record<string, unknown> = {}) {
  const created = await createProposal(root, USER_ID, baseProposal(overrides))
  if (!created.ok || created.deduped) throw new Error("seed proposal failed")
  return created.proposal_id
}

describe("Critical 1 · 手动写入确定性非事实闸", () => {
  for (const item of SENSITIVE_CASES) {
    test(`create 拒绝${item.name}且零落盘`, async () => {
      const root = await tempDir()
      const audit = captureAudit()
      const result = await createEntry(
        root,
        USER_ID,
        {
          id: "pm_blk000000001",
          kind: "preference",
          scope: "global",
          title: `敏感${item.name}`,
          body: item.body,
        },
        { ...optionsOf(item.knownNames), audit: audit.audit },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
      expect(audit.events.length).toBe(0)
    })

    test(`update 拒绝${item.name}且原条目与磁盘不变、零审计`, async () => {
      const root = await tempDir()
      const created = await seedLegal(root)
      const before = await snapshotBytes(root)
      const audit = captureAudit()
      const result = await updateEntry(
        root,
        USER_ID,
        created.id,
        {
          title: `敏感${item.name}`,
          body: item.body,
          expected_updated_at: created.updated_at,
        },
        { ...optionsOf(item.knownNames), now: () => new Date(T1), audit: audit.audit },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      expect(await snapshotBytes(root)).toEqual(before)
      expect(audit.events.length).toBe(0)
    })

    test(`correct 拒绝${item.name}且零新增/零审计`, async () => {
      const root = await tempDir()
      const created = await seedLegal(root)
      const before = await snapshotBytes(root)
      const audit = captureAudit()
      const result = await correctEntry(
        root,
        USER_ID,
        created.id,
        {
          id: "pm_blk000000002",
          title: `敏感${item.name}`,
          body: item.body,
          expected_updated_at: created.updated_at,
        },
        { ...optionsOf(item.knownNames), now: () => new Date(T1), audit: audit.audit },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      expect(await snapshotBytes(root)).toEqual(before)
      expect(audit.events.length).toBe(0)
    })

    test(`项目内作用域 create 拒绝${item.name}且零落盘`, async () => {
      const root = await tempDir()
      const audit = captureAudit()
      const result = await createEntry(
        root,
        USER_ID,
        {
          id: "pm_blk000000003",
          kind: "preference",
          scope: "project:p-fixwave",
          title: "项目内敏感内容",
          body: item.body,
        },
        { ...optionsOf(item.knownNames), audit: audit.audit },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      expect(await exists(personalMemoryPaths(root, USER_ID).root)).toBe(false)
      expect(audit.events.length).toBe(0)
    })
  }

  test("合法条目正常创建（不被误杀）", async () => {
    const root = await tempDir()
    const result = await createEntry(
      root,
      USER_ID,
      {
        id: "pm_lgl000000002",
        kind: "preference",
        scope: "global",
        title: "先列提纲",
        body: "回答前先列提纲，再分段展开。",
      },
      optionsOf(["合成项目甲"]),
    )
    expect(result.ok).toBe(true)
  })

  test("correct 不传 source 时沿用旧条目来源（不再回落 manual）", async () => {
    const root = await tempDir()
    const created = await seedLegal(root)
    const corrected = await correctEntry(
      root,
      USER_ID,
      created.id,
      {
        id: "pm_lgl000000003",
        title: "更正后的标题",
        body: "更正后的合法正文。",
        expected_updated_at: created.updated_at,
      },
      { now: () => new Date(T1) },
    )
    expect(corrected.ok).toBe(true)
    if (!corrected.ok) return
    expect(corrected.entry.source).toEqual({ type: "conversation", ref: "ses_original_ref" })
  })
})

describe("Critical 1 · 确认卡改稿/改作用域完整闸", () => {
  for (const item of SENSITIVE_CASES) {
    test(`confirm edits 拒绝${item.name}且提议仍 pending、零落盘、零审计`, async () => {
      const root = await tempDir()
      const proposalId = await seedProposal(root, { title: "改前安全", body: "改前安全正文。" })
      const before = await snapshotBytes(root)
      const audit = captureAudit()
      const judge = createStubJudge()
      const result = await confirmProposal(
        root,
        USER_ID,
        proposalId,
        { edits: { title: `敏感${item.name}`, body: item.body } },
        {
          now: () => new Date(T1),
          audit: audit.audit,
          judge,
          ...(item.knownNames !== undefined ? { knownNames: item.knownNames } : {}),
        },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      // 确定性扫描命中时不调用语义判定。
      expect(judge.calls.length).toBe(0)
      expect(await snapshotBytes(root)).toEqual(before)
      expect(audit.events.length).toBe(0)
      const still = await readProposal(root, USER_ID, proposalId)
      expect(still.ok && still.proposal.state === "pending").toBe(true)
    })
  }

  for (const field of ["kind_reason", "applicable_when", "not_applicable_when"] as const) {
    test(`confirm 扫描三问字段 ${field} 命中敏感内容`, async () => {
      const root = await tempDir()
      const proposalId = await seedProposal(root, { [field]: "联系人电话 13912345678" })
      const before = await snapshotBytes(root)
      const audit = captureAudit()
      const judge = createStubJudge()
      const result = await confirmProposal(
        root,
        USER_ID,
        proposalId,
        {},
        { now: () => new Date(T1), audit: audit.audit, judge },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("non_fact_blocked")
      expect(judge.calls.length).toBe(0)
      expect(await snapshotBytes(root)).toEqual(before)
      expect(audit.events.length).toBe(0)
    })
  }

  test("confirm edits 安全内容：有 judge 走完整闸通过；无 judge fail-closed；judge 拒绝则不落盘", async () => {
    const root = await tempDir()
    const proposalId = await seedProposal(root)
    const before = await snapshotBytes(root)

    const noJudge = await confirmProposal(
      root,
      USER_ID,
      proposalId,
      { edits: { title: "改后标题", body: "改后安全正文。" } },
      { now: () => new Date(T1) },
    )
    expect(noJudge.ok).toBe(false)
    if (!noJudge.ok) expect(noJudge.code).toBe("non_fact_blocked")
    expect(await snapshotBytes(root)).toEqual(before)

    const blockedJudge = createStubJudge({ verdict: { nonFact: "blocked", modelFact: true } })
    const blocked = await confirmProposal(
      root,
      USER_ID,
      proposalId,
      { edits: { title: "改后标题", body: "改后安全正文。" } },
      { now: () => new Date(T1), judge: blockedJudge },
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe("non_fact_blocked")
    expect(blockedJudge.calls.length).toBe(1)
    expect(await snapshotBytes(root)).toEqual(before)

    const passJudge = createStubJudge()
    const audit = captureAudit()
    const passed = await confirmProposal(
      root,
      USER_ID,
      proposalId,
      { edits: { title: "改后标题", body: "改后安全正文。" } },
      { now: () => new Date(T1), judge: passJudge, audit: audit.audit },
    )
    expect(passed.ok).toBe(true)
    if (!passed.ok) return
    expect(passed.state).toBe("confirmed")
    expect(passJudge.calls.length).toBe(1)
    expect(audit.events.length).toBeGreaterThan(0)
  })

  test("confirm 不改稿：只走确定性扫描，不调用 judge", async () => {
    const root = await tempDir()
    const proposalId = await seedProposal(root)
    const judge = createStubJudge()
    const result = await confirmProposal(
      root,
      USER_ID,
      proposalId,
      {},
      { now: () => new Date(T1), judge },
    )
    expect(result.ok).toBe(true)
    expect(judge.calls.length).toBe(0)
  })

  test("keep-in-project 改变作用域：强制完整闸（无 judge fail-closed；有 judge 通过/拒绝）", async () => {
    const root = await tempDir()
    const proposalId = await seedProposal(root, { scope: "global", project_id: "p-keep" })
    const before = await snapshotBytes(root)

    const noJudge = await keepProposalInProject(
      root,
      USER_ID,
      proposalId,
      {},
      { now: () => new Date(T1) },
    )
    expect(noJudge.ok).toBe(false)
    if (!noJudge.ok) expect(noJudge.code).toBe("non_fact_blocked")
    expect(await snapshotBytes(root)).toEqual(before)

    const blockedJudge = createStubJudge({ verdict: { nonFact: "blocked", modelFact: true } })
    const blocked = await keepProposalInProject(
      root,
      USER_ID,
      proposalId,
      {},
      { now: () => new Date(T1), judge: blockedJudge },
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe("non_fact_blocked")
    expect(blockedJudge.calls.length).toBe(1)
    expect(await snapshotBytes(root)).toEqual(before)

    const passJudge = createStubJudge()
    const passed = await keepProposalInProject(
      root,
      USER_ID,
      proposalId,
      {},
      { now: () => new Date(T1), judge: passJudge },
    )
    expect(passed.ok).toBe(true)
    if (!passed.ok) return
    expect(passed.state).toBe("confirmed")
    expect(passJudge.calls.length).toBe(1)
  })

  test("keep-in-project 作用域未变且不改稿：只走确定性扫描，不调用 judge", async () => {
    const root = await tempDir()
    const proposalId = await seedProposal(root, { scope: "project:p-keep", project_id: "p-keep" })
    const judge = createStubJudge()
    const result = await keepProposalInProject(
      root,
      USER_ID,
      proposalId,
      {},
      { now: () => new Date(T1), judge },
    )
    expect(result.ok).toBe(true)
    expect(judge.calls.length).toBe(0)
  })
})
