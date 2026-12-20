import { afterEach, describe, expect } from "bun:test"
import { User } from "@opencode-ai/core/user"
import { Audit } from "@opencode-ai/auth/audit"
import { Effect, Layer } from "effect"
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { ENV } from "../../src/personal-memory/constants"
import { createStubJudge } from "../../src/personal-memory/judge"
import { NON_FACT_BLOCKED_MESSAGE, DEDUPE_MESSAGE } from "../../src/personal-memory/proposal-store"
import { createProposal, rejectProposal } from "../../src/personal-memory/proposals"
import { personalMemoryPaths, proposalPath } from "../../src/personal-memory/paths"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import { writeEntry } from "../../src/personal-memory/storage"
import type { Entry } from "../../src/personal-memory/types"
import { createPersonalMemoryTools, type PersonalMemoryToolOptions } from "../../src/tool/personal-memory"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"
import { testEffect } from "../lib/effect"

const USER_ID = "u_t014_propose"
const ALICE: User.Info = { id: USER_ID, policeNo: "0451", name: "测试民警", isAdmin: false }
const T0 = "2026-12-20T10:00:00Z"
const tempDirs: string[] = []

const toolLayer = Layer.mergeAll(
  Layer.mock(Truncate.Service, {
    output: (text: string) => Effect.succeed({ content: text, truncated: false as const }),
  }),
  Layer.mock(Agent.Service, {
    get: () => Effect.succeed({ name: "build", permission: [] } as any),
  }),
)
const it = testEffect(toolLayer)

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

const pm = (n: number): string => `pm_${String(n).padStart(12, "0")}`

function baseProposal(overrides: Record<string, unknown> = {}) {
  return {
    action: "create",
    kind: "method",
    kind_reason: "可复用的分析方法",
    scope: "global",
    title: "先列清单再分析",
    body: "分析前先列出材料清单，再逐项核对。",
    source: { type: "conversation", ref: "ses_abc123" },
    confidence: "INFERRED",
    applicable_when: "处理结构化材料时",
    not_applicable_when: "用户只要口头结论时",
    target_entry_id: null,
    ...overrides,
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t014-propose-"))
  tempDirs.push(dir)
  return dir
}

function makeSessionStore(options: { readonly title?: string; readonly metadata?: Record<string, unknown> } = {}) {
  const sessions = new Map<string, { id: string; title: string; metadata: Record<string, unknown> | undefined }>()
  const operations: string[] = []
  const writes: string[] = []
  const store = {
    get: (id: string) => {
      operations.push(`get:${id}`)
      const existing = sessions.get(id)
      if (existing !== undefined) return Effect.succeed({ ...existing })
      return Effect.succeed({
        id,
        title: options.title ?? "普通会话",
        metadata: options.metadata,
      })
    },
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) => {
      operations.push(`setMetadata:${input.sessionID ?? "?"}`)
      writes.push(input.sessionID ?? "?")
      return Effect.sync(() => {
        if (input.sessionID === undefined) return
        const previous = sessions.get(input.sessionID)
        sessions.set(input.sessionID, {
          id: input.sessionID,
          title: previous?.title ?? options.title ?? "普通会话",
          metadata: input.metadata,
        })
      })
    },
  } as unknown as SessionStateStore
  return {
    store,
    operations,
    writes,
    stateOf: (sessionID: string) =>
      readPersonalMemorySessionMetadata(sessions.get(sessionID)?.metadata ?? options.metadata).state,
    metadataOf: (sessionID: string) =>
      sessions.get(sessionID)?.metadata ?? options.metadata,
  }
}

function captureAudit() {
  const events: Audit.AuditEventInput[] = []
  const warnings: string[] = []
  return {
    events,
    warnings,
    audit: {
      target: { execute: async () => [] } as Audit.AuditTarget,
      record: async (_target: Audit.AuditTarget, event: Audit.AuditEventInput) => {
        events.push(event)
      },
      warn: (message: string) => {
        warnings.push(message)
      },
    },
  }
}

function captureLog() {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  return {
    calls,
    log: (message: string, details?: Record<string, unknown>) => {
      calls.push(details === undefined ? { message } : { message, details })
    },
  }
}

interface InvokeInput {
  readonly args: unknown
  readonly root: string
  readonly env?: Record<string, string | undefined>
  readonly sessions?: ReturnType<typeof makeSessionStore>
  readonly log?: PersonalMemoryToolOptions["log"]
  readonly config?: PersonalMemoryToolOptions["config"]
  readonly judge?: PersonalMemoryToolOptions["judge"]
  readonly audit?: PersonalMemoryToolOptions["audit"]
  readonly knownNames?: readonly string[]
  readonly now?: () => Date
  readonly user?: User.Info | null
  readonly directory?: string | null
  readonly sessionID?: string
  readonly messageID?: string
}

function invoke(input: InvokeInput) {
  return Effect.gen(function* () {
    const options: PersonalMemoryToolOptions = {
      root: input.root,
      env: input.env ?? {},
      now: input.now ?? (() => new Date(T0)),
      ...(input.sessions !== undefined ? { sessions: input.sessions.store } : {}),
      ...(input.log !== undefined ? { log: input.log } : {}),
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.judge !== undefined ? { judge: input.judge } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
      ...(input.knownNames !== undefined ? { knownNames: input.knownNames } : {}),
    }
    const tools = createPersonalMemoryTools(options)
    const info = yield* tools.memory_propose
    const def = yield* Tool.init(info)
    const sessionID = input.sessionID ?? "ses_t014_propose_default"
    const messageID = input.messageID ?? "msg_t014_propose_default"
    const ctx: Tool.Context = {
      sessionID: sessionID as any,
      messageID: messageID as any,
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    }
    return yield* def.execute(input.args as never, ctx)
  }).pipe(
    Effect.provideService(InstanceRef, {
      directory: input.directory !== undefined ? input.directory : join(input.root, USER_ID, "proj_a"),
    } as any),
    (effect) =>
      input.user === null ? effect : Effect.provideService(effect, User.Service, input.user ?? ALICE),
  )
}

function parseOutput(output: string): Record<string, any> {
  return JSON.parse(output) as Record<string, any>
}

async function inboxFiles(root: string, userId = USER_ID): Promise<string[]> {
  const dir = personalMemoryPaths(root, userId).inbox
  try {
    const entries = await readdir(dir)
    return entries.filter((name) => name.endsWith(".json")).sort()
  } catch {
    return []
  }
}

async function readInboxRecord(root: string, name: string, userId = USER_ID): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(personalMemoryPaths(root, userId).inbox, name), "utf8"))
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  )
}

async function writeEntryFixture(root: string, entry: Entry, userId = USER_ID): Promise<void> {
  const archived = entry.status === "archived" || entry.status === "superseded"
  const written = await writeEntry(root, userId, entry, {
    expectedUpdatedAt: null,
    ...(archived ? { archived: true } : {}),
  })
  expect(written.ok).toBe(true)
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: pm(1),
    kind: "method",
    scope: "global",
    status: "active",
    title: "用于 corroborate 的条目",
    body: "条目正文内容",
    source: { type: "conversation", ref: "ses_entry" },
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

describe("T014 memory_propose 工具", () => {
  it.effect("成功写入 _inbox，自动补 project_id/pre_approved/message_id/session_id/state/created_at/check_result，写审计且不回显标题正文", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const judge = createStubJudge()
      const audit = captureAudit()
      const log = captureLog()
      const fake = makeSessionStore()
      const sessionID = "ses_t014_success"
      const messageID = "msg_t014_success"
      const secretTitle = "秘密方法标题XYZ"
      const secretBody = "秘密方法正文内容ABC"
      const secretRef = "ses_secret_ref_999"
      const args = baseProposal({
        title: secretTitle,
        body: secretBody,
        source: { type: "conversation", ref: secretRef },
      })
      const result = yield* invoke({
        args,
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        log: log.log,
        sessionID,
        messageID,
      })

      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.state).toBe("pending")
      expect(parsed.card).toBe(true)
      expect(parsed.proposal_id).toMatch(/^pr_[a-z0-9]{12}$/)
      expect(Object.keys(parsed).sort()).toEqual(["card", "ok", "proposal_id", "state"])
      expect(result.output.includes(secretTitle)).toBe(false)
      expect(result.output.includes(secretBody)).toBe(false)
      expect(result.output.includes(secretRef)).toBe(false)
      expect(result.title.includes(secretTitle)).toBe(false)
      expect(result.metadata).toEqual({ truncated: false })
      expect(JSON.stringify(log.calls).includes(secretBody)).toBe(false)
      expect(JSON.stringify(log.calls).includes(secretTitle)).toBe(false)
      expect(JSON.stringify(log.calls).includes(secretRef)).toBe(false)

      const files = yield* Effect.promise(() => inboxFiles(root))
      expect(files).toEqual([`${parsed.proposal_id}.json`])
      const record = yield* Effect.promise(() => readInboxRecord(root, files[0]!))
      expect(record.id).toBe(parsed.proposal_id)
      expect(record.state).toBe("pending")
      expect(record.action).toBe("create")
      expect(record.kind).toBe("method")
      expect(record.scope).toBe("global")
      expect(record.title).toBe(secretTitle)
      expect(record.body).toBe(secretBody)
      expect(record.source).toEqual({ type: "conversation", ref: secretRef })
      expect(record.project_id).toBe("proj_a")
      expect(record.pre_approved).toBe(false)
      expect(record.message_id).toBe(messageID)
      expect(record.session_id).toBe(sessionID)
      expect(record.created_at).toBe(T0)
      expect(record.check_result.nonFact).toBe("pass")
      expect(record.check_result.deterministicHits).toEqual([])
      expect(typeof record.fingerprint === "string" && record.fingerprint.length === 64).toBe(true)

      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(fake.stateOf(sessionID).cardsShown).toBe(1)
      expect(fake.stateOf(sessionID).rejectStreak).toBe(0)
      expect(judge.calls.length).toBe(1)
      expect(judge.calls[0]?.title).toBe(secretTitle)
      expect(judge.calls[0]?.body).toBe(secretBody)

      expect(audit.events.length).toBe(1)
      const event = audit.events[0]!
      expect(event.action).toBe("personal_memory.propose")
      expect(event.actorId).toBe(ALICE.id)
      expect(event.actorName).toBe(ALICE.name)
      expect(event.actorPoliceNo).toBe(ALICE.policeNo)
      expect(event.targetId).toBe(parsed.proposal_id)
      expect(JSON.stringify(event)).not.toContain(secretTitle)
      expect(JSON.stringify(event)).not.toContain(secretBody)
      expect(JSON.stringify(event)).not.toContain(secretRef)
    }),
  )

  it.effect("调用上限：前 3 次按公式计卡，第 3 次仍入 _inbox 但 card=false，第 4 次 session_limit_reached 且不写文件/元数据/审计", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const judge = createStubJudge()
      const audit = captureAudit()
      const fake = makeSessionStore()
      const sessionID = "ses_t014_limit"
      const makeArgs = (n: number) =>
        baseProposal({ title: `方法${n}`, body: `第${n}条可复用方法。` })

      const results = []
      for (let n = 1; n <= 3; n += 1) {
        const result = yield* invoke({
          args: makeArgs(n),
          root,
          sessions: fake,
          judge,
          audit: audit.audit,
          sessionID,
        })
        results.push(parseOutput(result.output))
      }
      expect(results.map((item) => item.ok)).toEqual([true, true, true])
      expect(results.map((item) => item.state)).toEqual(["pending", "pending", "pending"])
      expect(results.map((item) => item.card)).toEqual([true, true, false])
      expect(new Set(results.map((item) => item.proposal_id)).size).toBe(3)
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(3)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(3)
      expect(fake.stateOf(sessionID).cardsShown).toBe(2)
      expect(audit.events.length).toBe(3)

      const writesBefore = fake.writes.length
      const fourth = yield* invoke({
        args: makeArgs(4),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        sessionID,
      })
      expect(parseOutput(fourth.output)).toEqual({
        ok: false,
        code: "session_limit_reached",
        message: "本次会话的提议次数已达上限，不再记录这条提议。",
      })
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(3)
      expect(fake.writes.length).toBe(writesBefore)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(3)
      expect(audit.events.length).toBe(3)
      expect(judge.calls.length).toBe(3)
    }),
  )

  it.effect("调用上限可配置：limit=1 时第 2 次立即拒绝", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const judge = createStubJudge()
      const first = yield* invoke({
        args: baseProposal(),
        root,
        sessions: fake,
        judge,
        env: { [ENV.PROPOSE_CALL_LIMIT]: "1" },
        sessionID: "ses_t014_limit_env",
      })
      expect(parseOutput(first.output).ok).toBe(true)
      const second = yield* invoke({
        args: baseProposal({ title: "第二条方法", body: "第二条正文内容。" }),
        root,
        sessions: fake,
        judge,
        env: { [ENV.PROPOSE_CALL_LIMIT]: "1" },
        sessionID: "ses_t014_limit_env",
      })
      expect(parseOutput(second.output).code).toBe("session_limit_reached")
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(1)
      expect(fake.stateOf("ses_t014_limit_env").proposeCalls).toBe(1)
    }),
  )

  it.effect("通过上限检查后立即计入 proposesCalls：非事实拦截/模型拒/异常/必填缺失/去重/目标不存在都仍计数", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const sessionID = "ses_t014_count_failures"
      const judge = createStubJudge()
      const audit = captureAudit()

      const deterministic = yield* invoke({
        args: baseProposal({
          title: "联系 13800138000 的方法",
          body: "遇到情况可拨打 13800138000。",
          check_result: { nonFact: "pass", deterministicHits: [] },
        }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        sessionID,
      })
      expect(parseOutput(deterministic.output)).toEqual({
        ok: false,
        code: "non_fact_blocked",
        message: NON_FACT_BLOCKED_MESSAGE,
      })
      expect(judge.calls.length).toBe(0)
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(0)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(fake.stateOf(sessionID).cardsShown).toBe(0)
      expect(audit.events.length).toBe(0)

      const blockedJudge = createStubJudge({ verdict: { nonFact: "blocked", reason: "具体事实" } })
      const modelBlocked = yield* invoke({
        args: baseProposal({ title: "某条方法", body: "某条方法正文。" }),
        root,
        sessions: fake,
        judge: blockedJudge,
        audit: audit.audit,
        sessionID,
      })
      expect(parseOutput(modelBlocked.output)).toEqual({
        ok: false,
        code: "non_fact_blocked",
        message: NON_FACT_BLOCKED_MESSAGE,
      })
      expect(blockedJudge.calls.length).toBe(1)
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(0)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(2)
      expect(fake.stateOf(sessionID).cardsShown).toBe(0)
      expect(audit.events.length).toBe(0)

      const throwingJudge = createStubJudge({
        classify: () => {
          throw new Error("judge network down")
        },
      })
      const judgeThrow = yield* invoke({
        args: baseProposal({ title: "异常方法", body: "异常方法正文。" }),
        root,
        sessions: fake,
        judge: throwingJudge,
        audit: audit.audit,
        sessionID,
      })
      expect(parseOutput(judgeThrow.output)).toEqual({
        ok: false,
        code: "non_fact_blocked",
        message: NON_FACT_BLOCKED_MESSAGE,
      })
      expect(throwingJudge.calls.length).toBe(1)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(3)
      expect(audit.events.length).toBe(0)

      // 默认上限 3 已到，第 4 次拒绝不再计数
      const limited = yield* invoke({
        args: baseProposal({ title: "超限方法", body: "超限方法正文。" }),
        root,
        sessions: fake,
        judge,
        sessionID,
      })
      expect(parseOutput(limited.output).code).toBe("session_limit_reached")
      expect(fake.stateOf(sessionID).proposeCalls).toBe(3)
    }),
  )

  it.effect("失败路径同样计数：三问必填/源字段/内容长度/target 校验各自 bad_request 等且不入 _inbox、不调模型", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() =>
        writeEntryFixture(root, entry({ id: pm(1), status: "active" })),
      )
      yield* Effect.promise(() =>
        writeEntryFixture(root, entry({ id: pm(2), status: "disabled" })),
      )
      yield* Effect.promise(() =>
        writeEntryFixture(root, entry({ id: pm(3), status: "active" }), "u_t014_other"),
      )
      const cases: Array<{
        readonly args: Record<string, unknown>
        readonly code: string
        readonly message?: string
      }> = [
        { args: baseProposal({ kind_reason: undefined }), code: "bad_request", message: "缺少类别依据" },
        { args: baseProposal({ kind_reason: "   " }), code: "bad_request", message: "缺少类别依据" },
        { args: baseProposal({ applicable_when: undefined }), code: "bad_request", message: "缺少适用情形" },
        { args: baseProposal({ not_applicable_when: "  " }), code: "bad_request", message: "缺少不适用情形" },
        {
          args: baseProposal({ kind_reason: "字".repeat(101) }),
          code: "bad_request",
          message: "类别依据不能超过 100 字",
        },
        { args: baseProposal({ confidence: undefined }), code: "bad_request" },
        { args: baseProposal({ confidence: "WRONG" }), code: "invalid_confidence" },
        { args: baseProposal({ source: { type: "conversation", ref: "a".repeat(129) } }), code: "invalid_source" },
        { args: baseProposal({ source: { type: "manual", ref: "ses_abc" } }), code: "invalid_source" },
        { args: baseProposal({ source: { type: "conversation", ref: "张三转账五十万" } }), code: "invalid_source" },
        { args: baseProposal({ source: undefined }), code: "invalid_source" },
        { args: baseProposal({ kind: "nope" }), code: "invalid_kind" },
        { args: baseProposal({ scope: "nope" }), code: "invalid_scope" },
        { args: baseProposal({ title: "字".repeat(51) }), code: "title_too_long" },
        { args: baseProposal({ body: "字".repeat(2001) }), code: "body_too_long" },
        { args: baseProposal({ action: "nope" }), code: "bad_request" },
        { args: baseProposal({ action: "corroborate", target_entry_id: null }), code: "bad_request" },
        { args: baseProposal({ action: "corroborate", target_entry_id: "bad-id" }), code: "bad_request" },
        { args: baseProposal({ action: "refine", target_entry_id: pm(99) }), code: "not_found", message: "未找到相关内容" },
        { args: baseProposal({ action: "correct", target_entry_id: pm(2) }), code: "not_found", message: "未找到相关内容" },
        { args: baseProposal({ action: "corroborate", target_entry_id: pm(3) }), code: "not_found", message: "未找到相关内容" },
      ]
      for (const [index, item] of cases.entries()) {
        const fake = makeSessionStore()
        const judge = createStubJudge()
        const sessionID = `ses_t014_validation_${index}`
        const result = yield* invoke({
          args: item.args,
          root,
          sessions: fake,
          judge,
          sessionID,
        })
        const parsed = parseOutput(result.output)
        expect(parsed.ok).toBe(false)
        expect(parsed.code).toBe(item.code)
        if (item.message !== undefined) expect(parsed.message).toBe(item.message)
        else expect(typeof parsed.message).toBe("string")
        expect(parsed.proposal_id).toBeUndefined()
        expect(judge.calls.length).toBe(0)
        expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(0)
        expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      }
    }),
  )

  it.effect("非事实闸：会话标题命中已知专名即拦截；模型提供的 check_result 不能绕过；拦截原因不记原值", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore({ title: "星河专案" })
      const judge = createStubJudge()
      const audit = captureAudit()
      const log = captureLog()
      const sessionID = "ses_t014_known_name"
      const result = yield* invoke({
        args: baseProposal({
          title: "处理星河专案材料的方法",
          body: "先梳理材料再汇总。",
          check_result: { nonFact: "pass", deterministicHits: [] },
        }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        log: log.log,
        sessionID,
      })
      expect(parseOutput(result.output)).toEqual({
        ok: false,
        code: "non_fact_blocked",
        message: NON_FACT_BLOCKED_MESSAGE,
      })
      expect(result.output.includes("星河专案")).toBe(false)
      expect(judge.calls.length).toBe(0)
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(0)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(audit.events.length).toBe(0)

      const injectedFake = makeSessionStore()
      const injected = yield* invoke({
        args: baseProposal({ title: "方法标题", body: "方法正文。" }),
        root,
        sessions: injectedFake,
        judge,
        knownNames: ["内部专项甲"],
        sessionID: "ses_t014_known_injected",
      })
      // 未命中注入专名 → 正常进入_judge；换一个命中注入专名的再验
      expect(parseOutput(injected.output).ok).toBe(true)
      const hitInjected = yield* invoke({
        args: baseProposal({ title: "内部专项甲的分析流程", body: "方法正文。" }),
        root,
        sessions: makeSessionStore(),
        judge,
        knownNames: ["内部专项甲"],
        sessionID: "ses_t014_known_injected_hit",
      })
      expect(parseOutput(hitInjected.output).code).toBe("non_fact_blocked")
    }),
  )

  it.effect("fingerprint 去重：已 rejected/confirmed 时返回固定形状，不新增文件/审计/不弹卡/不调模型，但已计数；pending 不去重", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const identityArgs = baseProposal({
        title: "去重方法标题",
        body: "去重方法正文内容。",
        source: { type: "conversation", ref: "ses_abc123" },
      })
      const created = yield* Effect.promise(() =>
        createProposal(root, USER_ID, {
          ...identityArgs,
          id: "pr_dedupe000001",
          check_result: { nonFact: "pass", deterministicHits: [] },
          project_id: "proj_a",
          pre_approved: false,
          message_id: "msg_old",
          session_id: "ses_old",
        }, { now: () => new Date(T0) }),
      )
      expect(created.ok).toBe(true)
      if (!created.ok || created.deduped) throw new Error("预置提议失败")
      const rejected = yield* Effect.promise(() =>
        rejectProposal(root, USER_ID, "pr_dedupe000001", { now: () => new Date(T0) }),
      )
      expect(rejected.ok).toBe(true)

      const fake = makeSessionStore()
      const judge = createStubJudge()
      const audit = captureAudit()
      const log = captureLog()
      const sessionID = "ses_t014_dedupe_rejected"
      const deduped = yield* invoke({
        args: baseProposal({
          title: "  去重方法标题  ",
          body: "去重方法正文内容。  ",
          source: { type: "conversation", ref: "ses_abc123" },
        }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        log: log.log,
        sessionID,
      })
      expect(parseOutput(deduped.output)).toEqual({
        ok: true,
        deduped: true,
        state: "rejected",
        message: DEDUPE_MESSAGE,
      })
      expect(deduped.output.includes("去重方法正文内容")).toBe(false)
      expect(yield* Effect.promise(() => inboxFiles(root))).toEqual(["pr_dedupe000001.json"])
      expect(judge.calls.length).toBe(0)
      expect(audit.events.length).toBe(0)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(fake.stateOf(sessionID).cardsShown).toBe(0)
      expect(JSON.stringify(log.calls).includes("去重方法正文内容")).toBe(false)

      // 改成 confirmed 后同样去重并返回 confirmed
      const raw = yield* Effect.promise(() =>
        readInboxRecord(root, "pr_dedupe000001.json"),
      )
      raw.state = "confirmed"
      yield* Effect.promise(() =>
        writeFile(proposalPath(root, USER_ID, "pr_dedupe000001"), `${JSON.stringify(raw, null, 2)}\n`),
      )
      const confirmedFake = makeSessionStore()
      const confirmed = yield* invoke({
        args: baseProposal({
          title: "去重方法标题",
          body: "去重方法正文内容。",
          source: { type: "conversation", ref: "ses_abc123" },
        }),
        root,
        sessions: confirmedFake,
        judge,
        audit: audit.audit,
        sessionID: "ses_t014_dedupe_confirmed",
      })
      expect(parseOutput(confirmed.output)).toEqual({
        ok: true,
        deduped: true,
        state: "confirmed",
        message: DEDUPE_MESSAGE,
      })
      expect(yield* Effect.promise(() => inboxFiles(root))).toEqual(["pr_dedupe000001.json"])
      expect(judge.calls.length).toBe(0)
      expect(audit.events.length).toBe(0)
      expect(confirmedFake.stateOf("ses_t014_dedupe_confirmed").proposeCalls).toBe(1)

      // pending 不去重：允许再建一条
      const pendingRoot = yield* Effect.promise(tempDir)
      const pendingCreated = yield* Effect.promise(() =>
        createProposal(pendingRoot, USER_ID, {
          ...identityArgs,
          id: "pr_pending00001",
          check_result: { nonFact: "pass", deterministicHits: [] },
          project_id: "proj_a",
          pre_approved: false,
          message_id: "msg_old",
          session_id: "ses_old",
        }, { now: () => new Date(T0) }),
      )
      expect(pendingCreated.ok).toBe(true)
      const pendingFake = makeSessionStore()
      const pendingJudge = createStubJudge()
      const pendingAudit = captureAudit()
      const pendingResult = yield* invoke({
        args: baseProposal({
          title: "去重方法标题",
          body: "去重方法正文内容。",
          source: { type: "conversation", ref: "ses_abc123" },
        }),
        root: pendingRoot,
        sessions: pendingFake,
        judge: pendingJudge,
        audit: pendingAudit.audit,
        sessionID: "ses_t014_dedupe_pending",
      })
      const pendingParsed = parseOutput(pendingResult.output)
      expect(pendingParsed.ok).toBe(true)
      expect(pendingParsed.state).toBe("pending")
      expect(pendingParsed.proposal_id).not.toBe("pr_pending00001")
      expect(yield* Effect.promise(() => inboxFiles(pendingRoot))).toHaveLength(2)
      expect(pendingJudge.calls.length).toBe(1)
      expect(pendingAudit.events.length).toBe(1)
      expect(pendingFake.stateOf("ses_t014_dedupe_pending").proposeCalls).toBe(1)
    }),
  )

  it.effect("自动补齐覆盖模型传入的 project_id/pre_approved/message_id/session_id/id/check_result", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const judge = createStubJudge()
      const audit = captureAudit()
      const sessionID = "ses_t014_override"
      const messageID = "msg_t014_override"
      const result = yield* invoke({
        args: baseProposal({
          id: "pr_evil00000001",
          project_id: "proj_evil",
          pre_approved: true,
          message_id: "msg_evil",
          session_id: "ses_evil",
          check_result: { nonFact: "blocked", deterministicHits: ["手机号"] },
        }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        sessionID,
        messageID,
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.proposal_id).not.toBe("pr_evil00000001")
      expect(parsed.card).toBe(true)
      const files = yield* Effect.promise(() => inboxFiles(root))
      expect(files).toEqual([`${parsed.proposal_id}.json`])
      const record = yield* Effect.promise(() => readInboxRecord(root, files[0]!))
      expect(record.id).toBe(parsed.proposal_id)
      expect(record.project_id).toBe("proj_a")
      expect(record.pre_approved).toBe(false)
      expect(record.message_id).toBe(messageID)
      expect(record.session_id).toBe(sessionID)
      expect(record.check_result.nonFact).toBe("pass")
    }),
  )

  it.effect("连续 2 次「不要」（rejectStreak=2）后 AI 主动提议仍入 _inbox 但 card=false，不增 cardsShown、rejectStreak 原样保留", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore({
        metadata: { oh_personal_memory: { rejectStreak: 2, cardsShown: 0 } },
      })
      const judge = createStubJudge()
      const audit = captureAudit()
      const sessionID = "ses_t014_silenced"
      const result = yield* invoke({
        args: baseProposal({ title: "静默后的方法", body: "静默后的方法正文。" }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        sessionID,
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.state).toBe("pending")
      expect(parsed.card).toBe(false)
      expect(yield* Effect.promise(() => inboxFiles(root))).toHaveLength(1)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(fake.stateOf(sessionID).cardsShown).toBe(0)
      expect(fake.stateOf(sessionID).rejectStreak).toBe(2)
      expect(audit.events.length).toBe(1)
    }),
  )

  it.effect("用户主动「记住」（rememberActive=true）自动 pre_approved=true，card=true 且不累加 cardsShown/rejectStreak", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore({
        metadata: { oh_personal_memory: { rememberActive: true, cardsShown: 2, rejectStreak: 2 } },
      })
      const judge = createStubJudge()
      const audit = captureAudit()
      const sessionID = "ses_t014_remember"
      const result = yield* invoke({
        args: baseProposal({ title: "用户记住的方法", body: "记住这条方法正文。" }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        sessionID,
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.card).toBe(true)
      const files = yield* Effect.promise(() => inboxFiles(root))
      expect(files).toHaveLength(1)
      const record = yield* Effect.promise(() => readInboxRecord(root, files[0]!))
      expect(record.pre_approved).toBe(true)
      expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      expect(fake.stateOf(sessionID).cardsShown).toBe(2)
      expect(fake.stateOf(sessionID).rejectStreak).toBe(2)
    }),
  )

  it.effect("有效 target_entry_id 的 corroborate 提议可入库", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      yield* Effect.promise(() => writeEntryFixture(root, entry({ id: pm(1), status: "active" })))
      const fake = makeSessionStore()
      const judge = createStubJudge()
      const result = yield* invoke({
        args: baseProposal({
          action: "corroborate",
          target_entry_id: pm(1),
          title: "补充印证方法",
          body: "补充一条佐证经验。",
        }),
        root,
        sessions: fake,
        judge,
        sessionID: "ses_t014_target_ok",
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(true)
      expect(parsed.state).toBe("pending")
      const files = yield* Effect.promise(() => inboxFiles(root))
      const record = yield* Effect.promise(() => readInboxRecord(root, files[0]!))
      expect(record.action).toBe("corroborate")
      expect(record.target_entry_id).toBe(pm(1))
    }),
  )

  it.effect("无身份时返回 unauthenticated 且不写文件/元数据、不调模型；模型伪造 userId/目录无效", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const judge = createStubJudge()
      const audit = captureAudit()
      const result = yield* invoke({
        args: baseProposal({
          userId: USER_ID,
          project_id: "proj_a",
          title: "无身份提议",
          body: "无身份正文。",
        }),
        root,
        sessions: fake,
        judge,
        audit: audit.audit,
        user: null,
        sessionID: "ses_t014_unauth",
      })
      const parsed = parseOutput(result.output)
      expect(parsed.ok).toBe(false)
      expect(parsed.code).toBe("unauthenticated")
      expect(result.output.includes("无身份提议")).toBe(false)
      expect(fake.operations.length).toBe(0)
      expect(judge.calls.length).toBe(0)
      expect(audit.events.length).toBe(0)
      expect(yield* Effect.promise(() => exists(join(root, USER_ID)))).toBe(false)
    }),
  )

  it.effect("畸形/空入参走结构化 bad_request，不抛异常且已计数", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(tempDir)
      const fake = makeSessionStore()
      const judge = createStubJudge()
      const malformedArgs = [null, {}, "not-an-object", undefined]
      for (const [index, args] of malformedArgs.entries()) {
        const sessionID = `ses_t014_malformed_${index}`
        const result = yield* invoke({
          args,
          root,
          sessions: fake,
          judge,
          sessionID,
        })
        const parsed = parseOutput(result.output)
        expect(parsed.ok).toBe(false)
        expect(parsed.code).toBe("bad_request")
        expect(fake.stateOf(sessionID).proposeCalls).toBe(1)
      }
      expect(judge.calls.length).toBe(0)
    }),
  )
})
