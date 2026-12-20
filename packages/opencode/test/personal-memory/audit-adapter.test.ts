import { describe, expect, test } from "bun:test"
import { Audit } from "@opencode-ai/auth/audit"
import {
  PERSONAL_MEMORY_AUDIT_ACTIONS,
  PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST,
  buildConfirmAuditEvent,
  buildCreateAuditEvent,
  buildDeleteAuditEvent,
  buildDisableAuditEvent,
  buildImportAuditEvent,
  buildProposeAuditEvent,
  buildRejectAuditEvent,
  buildUpdateAuditEvent,
  recordPersonalMemoryAudit,
  sanitizeAuditDetail,
  sanitizeImportCounts,
  type PersonalMemoryAuditActor,
  type PersonalMemoryAuditEvent,
} from "../../src/personal-memory/audit-adapter"
import { charLength } from "../../src/personal-memory/frontmatter"

const ACTOR: PersonalMemoryAuditActor = {
  actorId: "u_audit_001",
  actorName: "测试民警",
  actorPoliceNo: "P000000",
}

const BODY_SENTINEL = "BODY_SENTINEL_绝密正文不得进审计"
const REF_SENTINEL = "REF_SENTINEL_原始会话_不得进审计"
const TITLE_SENTINEL = "标题内容也不得进审计"

function keysOf(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort()
}

function assertJsonFree(event: PersonalMemoryAuditEvent, forbidden: readonly string[]): void {
  const text = JSON.stringify(event)
  for (const item of forbidden) {
    expect(text.includes(item)).toBe(false)
  }
}

describe("FR-022 / C-AUDIT-1 审计动作闭集与 detail 白名单", () => {
  test("FR-022 7 个审计动作全在闭集内且一一对应", () => {
    const expected: Array<(typeof PERSONAL_MEMORY_AUDIT_ACTIONS)[number]> = [
      "personal_memory.propose",
      "personal_memory.confirm",
      "personal_memory.reject",
      "personal_memory.create",
      "personal_memory.update",
      "personal_memory.disable",
      "personal_memory.delete",
    ]
    expect([...PERSONAL_MEMORY_AUDIT_ACTIONS]).toEqual(expected)
    expect(new Set(PERSONAL_MEMORY_AUDIT_ACTIONS).size).toBe(7)
    for (const action of PERSONAL_MEMORY_AUDIT_ACTIONS) {
      expect((Audit.AUDIT_ACTIONS as readonly string[]).includes(action)).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST, action)).toBe(true)
    }
    expect(Object.keys(PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST).sort()).toEqual([...expected].sort())
  })

  test("FR-022 白名单绝不包含正文、标题与 source.ref 原值字段", () => {
    const forbidden = ["body", "title", "source", "source_ref", "ref", "raw_body", "content"]
    for (const action of PERSONAL_MEMORY_AUDIT_ACTIONS) {
      const allowed = PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST[action]
      for (const key of forbidden) {
        expect(allowed.includes(key)).toBe(false)
      }
    }
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.propose"]]).toEqual([
      "action",
      "kind",
      "kind_reason",
      "scope",
      "fingerprint",
      "session_id",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.confirm"]]).toEqual([
      "action",
      "kind",
      "scope",
      "target_entry_id",
      "entry_id",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.reject"]]).toEqual([
      "action",
      "fingerprint",
      "reason",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.create"]]).toEqual([
      "kind",
      "scope",
      "title_len",
      "body_len",
      "source_type",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.update"]]).toEqual([
      "kind",
      "scope",
      "change_type",
      "supersedes",
      "counts",
      "rollback_id",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.disable"]]).toEqual([
      "kind",
      "scope",
      "reason",
    ])
    expect([...PERSONAL_MEMORY_AUDIT_DETAIL_WHITELIST["personal_memory.delete"]]).toEqual([
      "kind",
      "scope",
      "mode",
      "tombstone",
    ])
  })

  test("FR-022 sanitizeAuditDetail 只保留白名单标量，剔除正文/来源原值与嵌套对象", () => {
    const sanitized = sanitizeAuditDetail("personal_memory.create", {
      kind: "preference",
      scope: "global",
      title_len: 3,
      body_len: 5,
      source_type: "conversation",
      body: BODY_SENTINEL,
      title: TITLE_SENTINEL,
      source_ref: REF_SENTINEL,
      source: { ref: REF_SENTINEL },
      content: BODY_SENTINEL,
      extra: "x",
    })
    expect(keysOf(sanitized)).toEqual(["body_len", "kind", "scope", "source_type", "title_len"])
    const text = JSON.stringify(sanitized)
    expect(text.includes(BODY_SENTINEL)).toBe(false)
    expect(text.includes(REF_SENTINEL)).toBe(false)
    expect(text.includes(TITLE_SENTINEL)).toBe(false)

    const droppedNested = sanitizeAuditDetail("personal_memory.disable", {
      kind: { raw: BODY_SENTINEL },
      scope: "global",
      reason: ["x"],
      mode: "soft",
    })
    expect(keysOf(droppedNested)).toEqual(["scope"])
  })

  test("FR-022 sanitizeImportCounts 只保留 7 个计数字段中的非负数值，剔除正文等夹带", () => {
    const counts = sanitizeImportCounts({
      entries: 12,
      rules: 4,
      memories: 8,
      pending: 1,
      archived: 2,
      conflicts: 0,
      promotions: 3,
      body: BODY_SENTINEL,
      source_ref: REF_SENTINEL,
      negative: -1,
      nested: { entries: 1 },
    })
    expect(counts).toEqual({
      entries: 12,
      rules: 4,
      memories: 8,
      pending: 1,
      archived: 2,
      conflicts: 0,
      promotions: 3,
    })
    const text = JSON.stringify(sanitizeAuditDetail("personal_memory.update", {
      change_type: "import",
      counts: { entries: 1, body: BODY_SENTINEL, source_ref: REF_SENTINEL },
      rollback_id: "rb_001",
    }))
    expect(text.includes(BODY_SENTINEL)).toBe(false)
    expect(text.includes(REF_SENTINEL)).toBe(false)
  })
})

describe("FR-022 7 个动作事件构造", () => {
  test("FR-022 propose / confirm / reject 事件：targetType 为提议，detail 仅白名单字段", () => {
    const propose = buildProposeAuditEvent({
      actor: ACTOR,
      proposalId: "prop_0001",
      action: "CREATE",
      kind: "preference",
      kindReason: "用户偏好",
      scope: "global",
      fingerprint: "fp_abc123",
      sessionId: "ses_sanitized_001",
      occurredAt: 1797847200,
    })
    expect(propose.action).toBe("personal_memory.propose")
    expect(propose.targetType).toBe("personal_memory_proposal")
    expect(propose.targetId).toBe("prop_0001")
    expect(propose.result).toBe("ok")
    expect(propose.occurredAt).toBe(1797847200)
    expect(keysOf(propose.detail)).toEqual([
      "action",
      "fingerprint",
      "kind",
      "kind_reason",
      "scope",
      "session_id",
    ])
    expect(propose.detail.action).toBe("CREATE")
    // session_id 仅用于排查，但不得混入 source.ref 原值
    assertJsonFree(propose, [REF_SENTINEL, BODY_SENTINEL])

    const confirm = buildConfirmAuditEvent({
      actor: ACTOR,
      proposalId: "prop_0001",
      action: "CREATE",
      kind: "preference",
      scope: "scenario:private",
      targetEntryId: "pm_aaaaaaaaaaaa",
      entryId: "pm_aaaaaaaaaaaa",
    })
    expect(confirm.action).toBe("personal_memory.confirm")
    expect(confirm.targetType).toBe("personal_memory_proposal")
    expect(confirm.targetId).toBe("prop_0001")
    expect(keysOf(confirm.detail)).toEqual([
      "action",
      "entry_id",
      "kind",
      "scope",
      "target_entry_id",
    ])
    expect(confirm.occurredAt).toBe(undefined)

    const reject = buildRejectAuditEvent({
      actor: ACTOR,
      proposalId: "prop_0001",
      action: "CREATE",
      fingerprint: "fp_abc123",
      reason: "用户选择不要",
      result: "ok",
    })
    expect(reject.action).toBe("personal_memory.reject")
    expect(reject.targetType).toBe("personal_memory_proposal")
    expect(reject.targetId).toBe("prop_0001")
    expect(keysOf(reject.detail)).toEqual(["action", "fingerprint", "reason"])
  })

  test("FR-022 create 事件：只记长度与来源类型，正文/标题/source.ref 原值绝不出现", () => {
    const event = buildCreateAuditEvent({
      actor: ACTOR,
      entryId: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      title: TITLE_SENTINEL,
      body: BODY_SENTINEL,
      sourceType: "conversation",
    })
    expect(event.action).toBe("personal_memory.create")
    expect(event.targetType).toBe("personal_memory_entry")
    expect(event.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(keysOf(event.detail)).toEqual(["body_len", "kind", "scope", "source_type", "title_len"])
    expect(event.detail.title_len).toBe(charLength(TITLE_SENTINEL))
    expect(event.detail.body_len).toBe(charLength(BODY_SENTINEL))
    expect(event.detail.source_type).toBe("conversation")
    assertJsonFree(event, [TITLE_SENTINEL, BODY_SENTINEL, REF_SENTINEL])
  })

  test("FR-022 update 事件覆盖 edit/refine/rescope/correct/enable 与 supersedes，导入走 import targetType", () => {
    const changes = ["edit", "refine", "rescope", "correct", "enable"] as const
    for (const changeType of changes) {
      const event = buildUpdateAuditEvent({
        actor: ACTOR,
        entryId: "pm_aaaaaaaaaaaa",
        kind: "preference",
        scope: "global",
        changeType,
      })
      expect(event.action).toBe("personal_memory.update")
      expect(event.targetType).toBe("personal_memory_entry")
      expect(event.targetId).toBe("pm_aaaaaaaaaaaa")
      expect(event.detail.change_type).toBe(changeType)
      expect(keysOf(event.detail)).toEqual(["change_type", "kind", "scope"])
    }

    const corrected = buildUpdateAuditEvent({
      actor: ACTOR,
      entryId: "pm_bbbbbbbbbbbb",
      kind: "preference",
      scope: "global",
      changeType: "correct",
      supersedes: "pm_aaaaaaaaaaaa",
    })
    expect(corrected.detail.supersedes).toBe("pm_aaaaaaaaaaaa")
    expect(keysOf(corrected.detail)).toEqual(["change_type", "kind", "scope", "supersedes"])

    const imported = buildImportAuditEvent({
      actor: ACTOR,
      importId: "import_0001",
      counts: { entries: 5, rules: 2, memories: 3, body: BODY_SENTINEL, source_ref: REF_SENTINEL },
      rollbackId: "rb_20261220_100000",
    })
    expect(imported.action).toBe("personal_memory.update")
    expect(imported.targetType).toBe("personal_memory_import")
    expect(imported.targetId).toBe("import_0001")
    expect(imported.detail.change_type).toBe("import")
    expect(imported.detail.rollback_id).toBe("rb_20261220_100000")
    expect(keysOf(imported.detail)).toEqual(["change_type", "counts", "rollback_id"])
    expect(imported.detail.counts).toEqual({ entries: 5, rules: 2, memories: 3 })
    assertJsonFree(imported, [BODY_SENTINEL, REF_SENTINEL])
  })

  test("FR-022 disable 与 delete（soft/hard/restore）事件：墓碑标记只在彻底删除出现", () => {
    const disabled = buildDisableAuditEvent({
      actor: ACTOR,
      entryId: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      reason: "manual",
    })
    expect(disabled.action).toBe("personal_memory.disable")
    expect(disabled.targetType).toBe("personal_memory_entry")
    expect(disabled.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(keysOf(disabled.detail)).toEqual(["kind", "reason", "scope"])
    expect(disabled.detail.reason).toBe("manual")

    const soft = buildDeleteAuditEvent({
      actor: ACTOR,
      entryId: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      mode: "soft",
    })
    expect(soft.action).toBe("personal_memory.delete")
    expect(soft.targetType).toBe("personal_memory_entry")
    expect(soft.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(keysOf(soft.detail)).toEqual(["kind", "mode", "scope"])
    expect(soft.detail.mode).toBe("soft")

    const hard = buildDeleteAuditEvent({
      actor: ACTOR,
      entryId: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      mode: "hard",
    })
    expect(keysOf(hard.detail)).toEqual(["kind", "mode", "scope", "tombstone"])
    expect(hard.detail.tombstone).toBe(true)
    assertJsonFree(hard, [BODY_SENTINEL, REF_SENTINEL, TITLE_SENTINEL])

    const restore = buildDeleteAuditEvent({
      actor: ACTOR,
      entryId: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      mode: "restore",
    })
    expect(keysOf(restore.detail)).toEqual(["kind", "mode", "scope"])
    expect(restore.detail.mode).toBe("restore")
  })
})

describe("FR-022 审计写入失败吞并记 warn，不阻断业务", () => {
  function fakeTarget(): Audit.AuditTarget {
    return { execute: async () => [] }
  }

  test("FR-022 成功写入：再次净化 detail，操作人快照与结局完整传给 recordAuditEvent 入参", async () => {
    const calls: Array<Audit.AuditEventInput> = []
    const event: PersonalMemoryAuditEvent = {
      actor: ACTOR,
      action: "personal_memory.create",
      targetType: "personal_memory_entry",
      targetId: "pm_aaaaaaaaaaaa",
      result: "ok",
      detail: {
        kind: "preference",
        scope: "global",
        title_len: 4,
        body_len: 6,
        source_type: "manual",
        body: BODY_SENTINEL,
        source_ref: REF_SENTINEL,
      },
      occurredAt: 1797847200,
    }
    const saved = await recordPersonalMemoryAudit(fakeTarget(), event, {
      record: async (_target, input) => {
        calls.push(input)
      },
    })
    expect(saved).toBe(true)
    expect(calls.length).toBe(1)
    const sent = calls[0]!
    expect(sent.actorId).toBe(ACTOR.actorId)
    expect(sent.actorName).toBe(ACTOR.actorName)
    expect(sent.actorPoliceNo).toBe(ACTOR.actorPoliceNo)
    expect(sent.action).toBe("personal_memory.create")
    expect(sent.targetType).toBe("personal_memory_entry")
    expect(sent.targetId).toBe("pm_aaaaaaaaaaaa")
    expect(sent.result).toBe("ok")
    expect(sent.occurredAt).toBe(1797847200)
    expect(sent.board === undefined).toBe(true)
    expect(keysOf(sent.detail ?? {})).toEqual(["body_len", "kind", "scope", "source_type", "title_len"])
    const text = JSON.stringify(sent)
    expect(text.includes(BODY_SENTINEL)).toBe(false)
    expect(text.includes(REF_SENTINEL)).toBe(false)
  })

  test("FR-022 写审计抛错：catch + warn，返回 false 且绝不抛出，detail 错误只传错误对象不做正文回显", async () => {
    const warnings: Array<{ message: string; error: unknown }> = []
    let called = 0
    const saved = await recordPersonalMemoryAudit(
      fakeTarget(),
      buildDisableAuditEvent({
        actor: ACTOR,
        entryId: "pm_aaaaaaaaaaaa",
        kind: "preference",
        scope: "global",
        reason: "manual",
      }),
      {
        record: async () => {
          called += 1
          throw new Error("审计库不可用")
        },
        warn: (message, error) => {
          warnings.push({ message, error })
        },
      },
    )
    expect(saved).toBe(false)
    expect(called).toBe(1)
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.message.includes("审计写入失败，已忽略")).toBe(true)
    expect(warnings[0]!.message.includes("不阻断业务")).toBe(true)
    expect(warnings[0]!.error instanceof Error).toBe(true)
    expect(JSON.stringify(warnings).includes(BODY_SENTINEL)).toBe(false)
  })

  test("FR-022 缺少操作人：跳过写入并 warn，不调用 recordAuditEvent", async () => {
    for (const actorId of ["", "   "]) {
      const warnings: string[] = []
      let called = 0
      const saved = await recordPersonalMemoryAudit(
        fakeTarget(),
        buildDisableAuditEvent({
          actor: { actorId, actorName: "匿名", actorPoliceNo: "" },
          entryId: "pm_aaaaaaaaaaaa",
          kind: "preference",
          scope: "global",
          reason: "manual",
        }),
        {
          record: async () => {
            called += 1
          },
          warn: (message) => {
            warnings.push(message)
          },
        },
      )
      expect(saved).toBe(false)
      expect(called).toBe(0)
      expect(warnings.length).toBe(1)
      expect(warnings[0]!.includes("缺少操作人")).toBe(true)
    }
  })

  test("FR-022 闭集外动作运行时也被拒绝并 warn，不调用 recordAuditEvent", async () => {
    const warnings: string[] = []
    let called = 0
    const event: PersonalMemoryAuditEvent = {
      ...buildDisableAuditEvent({
        actor: ACTOR,
        entryId: "pm_aaaaaaaaaaaa",
        kind: "preference",
        scope: "global",
        reason: "manual",
      }),
      action: "personal_memory.admin_view" as PersonalMemoryAuditEvent["action"],
    }
    const saved = await recordPersonalMemoryAudit(fakeTarget(), event, {
      record: async () => {
        called += 1
      },
      warn: (message) => {
        warnings.push(message)
      },
    })
    expect(saved).toBe(false)
    expect(called).toBe(0)
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.includes("闭集")).toBe(true)
  })
})
