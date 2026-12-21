import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { Audit } from "@opencode-ai/auth/audit"
import { Effect } from "effect"
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createCheckpointWorker,
  type CheckpointCandidate,
  type CheckpointCandidateExtractor,
  type CheckpointMessage,
  type CheckpointSessionRef,
  type CheckpointSessionSource,
} from "../../src/personal-memory/checkpoint-worker"
import type { PersonalMemoryAuditOptions } from "../../src/personal-memory/audit-adapter"
import { createStubJudge, type StubJudge } from "../../src/personal-memory/judge"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import type { LogFn } from "../../src/personal-memory/storage"

const USER_ID = "u_t014b_cp"
const OTHER_USER_ID = "u_t014b_cp_other"
const PROJECT_ID = "proj_t014b_cp"
const SESSION_ID = "ses_t014b_cp_1"

const tempDirs: string[] = []

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t014b-cp-"))
  tempDirs.push(dir)
  return dir
}

function captureLog(): {
  readonly calls: Array<{ message: string; details?: Record<string, unknown> }>
  readonly log: LogFn
} {
  const calls: Array<{ message: string; details?: Record<string, unknown> }> = []
  const log: LogFn = (message, details) => {
    calls.push(details === undefined ? { message } : { message, details })
  }
  return { calls, log }
}

function captureAudit(): {
  readonly events: Audit.AuditEventInput[]
  readonly audit: PersonalMemoryAuditOptions
} {
  const events: Audit.AuditEventInput[] = []
  return {
    events,
    audit: {
      target: { execute: async () => [] } as Audit.AuditTarget,
      actor: { actorId: USER_ID, actorName: "测试民警", actorPoliceNo: "" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: () => {},
    },
  }
}

function makeSessionStore(initial?: {
  readonly title?: string
  readonly metadata?: Record<string, unknown>
}) {
  const sessions = new Map<
    string,
    { id: string; title: string; metadata: Record<string, unknown> | undefined }
  >()
  const operations: string[] = []
  const writes: string[] = []
  const store = {
    get: (id: string) => {
      operations.push(`get:${id}`)
      const existing = sessions.get(id)
      if (existing !== undefined) return Effect.succeed({ ...existing })
      return Effect.succeed({
        id,
        title: initial?.title ?? "普通会话",
        metadata: initial?.metadata,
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
          title: previous?.title ?? initial?.title ?? "普通会话",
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
      readPersonalMemorySessionMetadata(sessions.get(sessionID)?.metadata ?? initial?.metadata).state,
    metadataOf: (sessionID: string) =>
      sessions.get(sessionID)?.metadata ?? initial?.metadata,
  }
}

interface SourceEntry {
  readonly ref: CheckpointSessionRef
  readonly messages?:
    | readonly CheckpointMessage[]
    | (() => readonly CheckpointMessage[] | Promise<readonly CheckpointMessage[]>)
}

function memorySessionSource(
  entries: readonly SourceEntry[],
  options: {
    readonly listErrorUsers?: readonly string[]
    readonly readErrorSessions?: readonly string[]
  } = {},
): CheckpointSessionSource & { readonly listCalls: number; readonly readCalls: number } {
  const stats = {
    listCalls: 0,
    readCalls: 0,
    async listSessions(query: Parameters<CheckpointSessionSource["listSessions"]>[0]) {
      stats.listCalls += 1
      if (options.listErrorUsers?.includes(query.userId)) {
        throw new Error("secret-list-failure")
      }
      return entries
        .filter((entry) => {
          if (entry.ref.userId !== query.userId) return false
          if (query.reason === "idle") {
            return entry.ref.sessionID === query.sessionID
          }
          return entry.ref.projectId === query.projectId
        })
        .map((entry) => entry.ref)
    },
    async readMessages(ref: CheckpointSessionRef) {
      stats.readCalls += 1
      if (options.readErrorSessions?.includes(ref.sessionID)) {
        throw new Error("secret-read-failure")
      }
      const entry = entries.find((item) => item.ref.sessionID === ref.sessionID)
      if (entry === undefined) return []
      const value = entry.messages
      if (value === undefined) return []
      return typeof value === "function" ? await value() : value
    },
  }
  return stats
}

function validCandidate(sessionID: string, overrides: Record<string, unknown> = {}): CheckpointCandidate {
  return {
    action: "create",
    kind: "method",
    kind_reason: "可复用的分析方法",
    scope: "global",
    title: "先列清单再分析",
    body: "分析前先列出材料清单，再逐项核对。",
    source: { type: "conversation", ref: sessionID },
    confidence: "INFERRED",
    applicable_when: "处理结构化材料时",
    not_applicable_when: "用户只要口头结论时",
    ...overrides,
  }
}

async function inboxFiles(root: string, userId = USER_ID): Promise<string[]> {
  try {
    const entries = await readdir(personalMemoryPaths(root, userId).inbox)
    return entries.filter((name) => name.endsWith(".json")).sort()
  } catch {
    return []
  }
}

async function readInboxRecord(
  root: string,
  name: string,
  userId = USER_ID,
): Promise<Record<string, any>> {
  return JSON.parse(
    await readFile(join(personalMemoryPaths(root, userId).inbox, name), "utf8"),
  ) as Record<string, any>
}

function makeWorker(input: {
  readonly root: string
  readonly source: CheckpointSessionSource
  readonly sessions: ReturnType<typeof makeSessionStore>
  readonly judge?: StubJudge
  readonly audit?: ReturnType<typeof captureAudit>
  readonly log?: ReturnType<typeof captureLog>
  readonly extractCandidates: CheckpointCandidateExtractor
}) {
  const judge = input.judge ?? createStubJudge()
  const audit = input.audit ?? captureAudit()
  const log = input.log ?? captureLog()
  const worker = createCheckpointWorker({
    root: input.root,
    env: {},
    sessions: input.sessions.store,
    judge,
    audit: audit.audit,
    log: log.log,
    sessionSource: input.source,
    extractCandidates: input.extractCandidates,
  })
  return { worker, judge, audit, log }
}

function runIdle(
  worker: ReturnType<typeof createCheckpointWorker>,
  input: {
    readonly root: string
    readonly sessionID?: string
    readonly userId?: string
    readonly projectId?: string
  },
) {
  return Effect.runPromise(
    worker({
      sessionID: input.sessionID ?? SESSION_ID,
      userId: input.userId ?? USER_ID,
      projectId: input.projectId ?? PROJECT_ID,
      root: input.root,
      reason: "idle",
    }),
  )
}

function runArchive(
  worker: ReturnType<typeof createCheckpointWorker>,
  input: {
    readonly root: string
    readonly projectId?: string
    readonly members: readonly { readonly userId: string }[]
  },
) {
  return Effect.runPromise(
    worker({
      projectId: input.projectId ?? PROJECT_ID,
      members: input.members,
      root: input.root,
      reason: "archive",
    }),
  )
}

describe("T014b 检查点 worker · 单会话（微步骤 1）", () => {
  test("无候选/无变化 → noop，零文件、零审计、零提议计数，仅持久化检查点 cursor 且不置 rememberActive", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const messages: CheckpointMessage[] = [{ id: "msg_cp_1", role: "user", text: "帮我分析材料" }]
    const source = memorySessionSource([
      { ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID }, messages },
    ])
    let extractorCalls = 0
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => {
        extractorCalls += 1
        return []
      },
    })

    const result = await runIdle(worker, { root })

    expect(result).toBe("noop")
    expect(extractorCalls).toBe(1)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(sessions.writes.length).toBe(1)
    expect(sessions.stateOf(SESSION_ID).checkpointMessageCount).toBe(1)
    expect(sessions.stateOf(SESSION_ID).checkpointLastMessageID).toBe("msg_cp_1")
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(messages.length).toBe(1)
  })

  test("候选命中确定性事实 → 被拒、不调 judge、不落盘、不审计", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_cp_1", role: "user", text: "联系方法" }],
      },
    ])
    const log = captureLog()
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      log,
      extractCandidates: () => [
        validCandidate(SESSION_ID, {
          title: "联系方法",
          body: "遇到情况可拨打 13800138000。",
          kind_reason: "经验",
        }),
      ],
    })

    const result = await runIdle(worker, { root })

    expect(result).toBe("noop")
    expect(judge.calls.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(1)
    expect(sessions.stateOf(SESSION_ID).cardsShown).toBe(0)
    expect(JSON.stringify(log.calls).includes("13800138000")).toBe(false)
  })

  test("通过闸的候选 → _inbox 新增 1 条、audit 只记固定字段、不置 rememberActive、不追加会话消息", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const messages: CheckpointMessage[] = [
      { id: "msg_cp_1", role: "user", text: "以后先列清单" },
      { id: "msg_cp_2", role: "assistant", text: "好的，记住了方法" },
    ]
    const source = memorySessionSource([
      { ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID }, messages },
    ])
    const { worker, judge, audit, log } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })

    const result = await runIdle(worker, { root })

    expect(result).toBe("proposed")
    const files = await inboxFiles(root)
    expect(files.length).toBe(1)
    const record = await readInboxRecord(root, files[0]!)
    expect(record.state).toBe("pending")
    expect(record.action).toBe("create")
    expect(record.kind).toBe("method")
    expect(record.scope).toBe("global")
    expect(record.title).toBe("先列清单再分析")
    expect(record.body).toBe("分析前先列出材料清单，再逐项核对。")
    expect(record.source).toEqual({ type: "conversation", ref: SESSION_ID })
    expect(record.project_id).toBe(PROJECT_ID)
    expect(record.pre_approved).toBe(false)
    expect(record.message_id).toBe("msg_cp_2")
    expect(record.session_id).toBe(SESSION_ID)

    expect(judge.calls.length).toBe(1)
    expect(judge.calls[0]?.title).toBe("先列清单再分析")
    expect(audit.events.length).toBe(1)
    const event = audit.events[0]!
    expect(event.action).toBe("personal_memory.propose")
    expect(event.targetId).toBe(record.id)
    expect(event.detail).toBeDefined()
    const detail = event.detail as Record<string, unknown>
    expect(Object.keys(detail).sort()).toEqual([
      "action",
      "fingerprint",
      "kind",
      "kind_reason",
      "scope",
      "session_id",
    ])
    expect(detail["session_id"]).toBe(SESSION_ID)
    const auditText = JSON.stringify(event)
    expect(auditText.includes("先列清单再分析")).toBe(false)
    expect(auditText.includes("分析前先列出材料清单")).toBe(false)
    expect(auditText.includes("conversation")).toBe(false)

    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(1)
    expect(sessions.stateOf(SESSION_ID).cardsShown).toBe(1)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
    expect(messages).toEqual([
      { id: "msg_cp_1", role: "user", text: "以后先列清单" },
      { id: "msg_cp_2", role: "assistant", text: "好的，记住了方法" },
    ])
    expect(JSON.stringify(log.calls).includes("先列清单再分析")).toBe(false)
    expect(JSON.stringify(log.calls).includes("分析前先列出材料清单")).toBe(false)
  })

  test("同一候选第二次扫描按 fingerprint/created 去重：不再新增文件/审计/不调 judge", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const messages: CheckpointMessage[] = [
      { id: "msg_cp_1", role: "user", text: "以后先列清单" },
    ]
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages,
      },
    ])
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })

    const first = await runIdle(worker, { root })
    expect(first).toBe("proposed")
    expect((await inboxFiles(root)).length).toBe(1)
    expect(audit.events.length).toBe(1)
    expect(judge.calls.length).toBe(1)

    messages.push({ id: "msg_cp_2", role: "user", text: "再补充一条方法" })
    const second = await runIdle(worker, { root })
    expect(second).toBe("noop")
    expect((await inboxFiles(root)).length).toBe(1)
    expect(audit.events.length).toBe(1)
    expect(judge.calls.length).toBe(1)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(2)
    expect(sessions.stateOf(SESSION_ID).cardsShown).toBe(1)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
  })

  test("judge 异常与 judge 判 blocked 均 fail-closed：不落盘、不审计、日志不含异常正文", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_cp_1", role: "user", text: "帮我总结方法" }],
      },
    ])
    const log = captureLog()
    const throwingJudge = createStubJudge({
      classify: () => {
        throw new Error("secret-judge-body")
      },
    })
    const { worker, audit } = makeWorker({
      root,
      source,
      sessions,
      judge: throwingJudge,
      log,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })

    const result = await runIdle(worker, { root })
    expect(result).toBe("noop")
    expect(throwingJudge.calls.length).toBe(1)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(1)
    expect(JSON.stringify(log.calls).includes("secret-judge-body")).toBe(false)

    const blockedRoot = await tempDir()
    const blockedSessions = makeSessionStore()
    const blockedJudge = createStubJudge({
      verdict: { nonFact: "blocked", reason: "具体事实" },
    })
    const blocked = makeWorker({
      root: blockedRoot,
      source: memorySessionSource([
        {
          ref: { sessionID: "ses_t014b_blocked", userId: USER_ID, projectId: PROJECT_ID },
          messages: [{ id: "msg_blocked", role: "user", text: "某方法" }],
        },
      ]),
      sessions: blockedSessions,
      judge: blockedJudge,
      extractCandidates: () => [validCandidate("ses_t014b_blocked", { title: "某方法", body: "某方法正文内容。" })],
    })
    const blockedResult = await runIdle(blocked.worker, {
      root: blockedRoot,
      sessionID: "ses_t014b_blocked",
    })
    expect(blockedResult).toBe("noop")
    expect(blockedJudge.calls.length).toBe(1)
    expect((await inboxFiles(blockedRoot)).length).toBe(0)
    expect(blocked.audit.events.length).toBe(0)
    expect(blockedSessions.stateOf("ses_t014b_blocked").rememberActive).toBe(false)
  })
})

describe("T014b 检查点 worker · 会话节制与安全 noop（微步骤 2）", () => {
  test("proposeCalls 达上限 → 不调用提取器/judge、不落盘、不写状态", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore({
      metadata: { oh_personal_memory: { proposeCalls: 3, cardsShown: 0 } },
    })
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_cp_1", role: "user", text: "帮我总结方法" }],
      },
    ])
    let extractorCalls = 0
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => {
        extractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })

    const result = await runIdle(worker, { root })
    expect(result).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(sessions.writes.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(3)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
  })

  test("连续 2 次拒绝（rejectStreak>=2）静默：不提取、不调 judge、不落盘", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore({
      metadata: { oh_personal_memory: { rejectStreak: 2, cardsShown: 0 } },
    })
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_cp_1", role: "user", text: "帮我总结方法" }],
      },
    ])
    let extractorCalls = 0
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => {
        extractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })

    const result = await runIdle(worker, { root })
    expect(result).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(sessions.writes.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(sessions.stateOf(SESSION_ID).rejectStreak).toBe(2)
    expect(sessions.stateOf(SESSION_ID).rememberActive).toBe(false)
  })

  test("session 找不到 / 消息为空 / 数据源抛错 → 安全 noop 不抛错", async () => {
    const root = await tempDir()
    const missingSessions = makeSessionStore()
    let missingExtractorCalls = 0
    const missing = makeWorker({
      root,
      source: memorySessionSource([]),
      sessions: missingSessions,
      extractCandidates: () => {
        missingExtractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })
    const missingResult = await runIdle(missing.worker, { root })
    expect(missingResult).toBe("noop")
    expect(missingExtractorCalls).toBe(0)
    expect(missingSessions.writes.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)

    const emptySessions = makeSessionStore()
    let emptyExtractorCalls = 0
    const empty = makeWorker({
      root,
      source: memorySessionSource([
        { ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID }, messages: [] },
      ]),
      sessions: emptySessions,
      extractCandidates: () => {
        emptyExtractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })
    const emptyResult = await runIdle(empty.worker, { root })
    expect(emptyResult).toBe("noop")
    expect(emptyExtractorCalls).toBe(0)
    expect(emptySessions.writes.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)

    const errorRoot = await tempDir()
    const errorSessions = makeSessionStore()
    const log = captureLog()
    const failingSource: CheckpointSessionSource = {
      listSessions: async () => {
        throw new Error("secret-source-list-body")
      },
      readMessages: async () => [],
    }
    const failing = makeWorker({
      root: errorRoot,
      source: failingSource,
      sessions: errorSessions,
      log,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })
    const failingResult = await runIdle(failing.worker, { root: errorRoot })
    expect(failingResult).toBe("noop")
    expect((await inboxFiles(errorRoot)).length).toBe(0)
    expect(JSON.stringify(log.calls).includes("secret-source-list-body")).toBe(false)
    expect(log.calls.length).toBeGreaterThan(0)
    expect(
      log.calls.some(
        (call) =>
          typeof call.details?.["error_code"] === "string" &&
          call.details?.["session_id"] === SESSION_ID,
      ),
    ).toBe(true)
  })
})

describe("T014b 检查点 worker · archive 分支（微步骤 3）", () => {
  test("archive 按 members 扫描各成员项目会话并生成提议", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const messagesA: CheckpointMessage[] = [{ id: "msg_a_1", role: "user", text: "成员 A 的方法" }]
    const messagesB: CheckpointMessage[] = [{ id: "msg_b_1", role: "user", text: "成员 B 的方法" }]
    const source = memorySessionSource([
      {
        ref: { sessionID: "ses_archive_a", userId: USER_ID, projectId: PROJECT_ID },
        messages: messagesA,
      },
      {
        ref: { sessionID: "ses_archive_b", userId: OTHER_USER_ID, projectId: PROJECT_ID },
        messages: messagesB,
      },
    ])
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: ({ session }) => [validCandidate(session.sessionID)],
    })

    const result = await runArchive(worker, {
      root,
      members: [{ userId: USER_ID }, { userId: OTHER_USER_ID }],
    })

    expect(result).toBe("proposed")
    const filesA = await inboxFiles(root, USER_ID)
    const filesB = await inboxFiles(root, OTHER_USER_ID)
    expect(filesA.length).toBe(1)
    expect(filesB.length).toBe(1)
    const recordA = await readInboxRecord(root, filesA[0]!, USER_ID)
    const recordB = await readInboxRecord(root, filesB[0]!, OTHER_USER_ID)
    expect(recordA.project_id).toBe(PROJECT_ID)
    expect(recordB.project_id).toBe(PROJECT_ID)
    expect(recordA.session_id).toBe("ses_archive_a")
    expect(recordB.session_id).toBe("ses_archive_b")
    expect(recordA.pre_approved).toBe(false)
    expect(recordB.pre_approved).toBe(false)
    expect(judge.calls.length).toBe(2)
    expect(audit.events.length).toBe(2)
    expect(sessions.stateOf("ses_archive_a").rememberActive).toBe(false)
    expect(sessions.stateOf("ses_archive_b").rememberActive).toBe(false)
    expect(sessions.stateOf("ses_archive_a").proposeCalls).toBe(1)
    expect(sessions.stateOf("ses_archive_b").proposeCalls).toBe(1)
    expect(messagesA.length).toBe(1)
    expect(messagesB.length).toBe(1)
  })

  test("archive 单成员/单会话失败隔离：坏成员和坏会话不拖垮其余，日志只记固定字段", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const okMessages: CheckpointMessage[] = [{ id: "msg_ok", role: "user", text: "可复用方法" }]
    const source = memorySessionSource(
      [
        {
          ref: { sessionID: "ses_bad_read", userId: USER_ID, projectId: PROJECT_ID },
          messages: [{ id: "msg_bad", role: "user", text: "坏会话" }],
        },
        {
          ref: { sessionID: "ses_ok", userId: USER_ID, projectId: PROJECT_ID },
          messages: okMessages,
        },
        {
          ref: { sessionID: "ses_bad_member", userId: OTHER_USER_ID, projectId: PROJECT_ID },
          messages: [{ id: "msg_bad_member", role: "user", text: "坏成员" }],
        },
      ],
      { listErrorUsers: [OTHER_USER_ID], readErrorSessions: ["ses_bad_read"] },
    )
    const log = captureLog()
    const { worker, judge } = makeWorker({
      root,
      source,
      sessions,
      log,
      extractCandidates: ({ session }) => [validCandidate(session.sessionID)],
    })

    const result = await runArchive(worker, {
      root,
      members: [{ userId: USER_ID }, { userId: OTHER_USER_ID }],
    })

    expect(result).toBe("proposed")
    const files = await inboxFiles(root, USER_ID)
    expect(files.length).toBe(1)
    const record = await readInboxRecord(root, files[0]!, USER_ID)
    expect(record.session_id).toBe("ses_ok")
    expect((await inboxFiles(root, OTHER_USER_ID)).length).toBe(0)
    expect(judge.calls.length).toBe(1)
    expect(okMessages.length).toBe(1)
    expect(sessions.stateOf("ses_ok").proposeCalls).toBe(1)
    expect(sessions.stateOf("ses_ok").rememberActive).toBe(false)

    const serialized = JSON.stringify(log.calls)
    expect(serialized.includes("secret-list-failure")).toBe(false)
    expect(serialized.includes("secret-read-failure")).toBe(false)
    expect(serialized.includes("可复用方法")).toBe(false)
    expect(log.calls.length).toBeGreaterThanOrEqual(2)
    expect(
      log.calls.some((call) => call.details?.["user_id"] === OTHER_USER_ID && typeof call.details?.["error_code"] === "string"),
    ).toBe(true)
    expect(
      log.calls.some((call) => call.details?.["session_id"] === "ses_bad_read" && typeof call.details?.["error_code"] === "string"),
    ).toBe(true)
  })

  test("单会话多候选：第一条达上限后停止，不再读取/调用后续候选", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore({
      metadata: { oh_personal_memory: { proposeCalls: 2 } },
    })
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_cp_1", role: "user", text: "方法" }],
      },
    ])
    const judge = createStubJudge()
    const { worker, audit } = makeWorker({
      root,
      source,
      sessions,
      judge,
      extractCandidates: () => [
        validCandidate(SESSION_ID, { title: "方法一", body: "方法一正文。" }),
        validCandidate(SESSION_ID, { title: "方法二", body: "方法二正文。" }),
      ],
    })

    const result = await runIdle(worker, { root })
    expect(result).toBe("proposed")
    expect((await inboxFiles(root)).length).toBe(1)
    expect(audit.events.length).toBe(1)
    expect(judge.calls.length).toBe(1)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(3)
  })
})

describe("T014b 检查点 worker · 默认/生产安全边界", () => {
  test("未注入模型/提取器时默认 worker 安全 noop：不读会话源、不写文件、不抛错", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    let listCalls = 0
    const source: CheckpointSessionSource = {
      listSessions: async () => {
        listCalls += 1
        return [{ sessionID: SESSION_ID, userId: USER_ID, projectId: PROJECT_ID }]
      },
      readMessages: async () => [],
    }
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      sessionSource: source,
    })
    const result = await runIdle(worker, { root })
    expect(result).toBe("noop")
    expect(listCalls).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(sessions.writes.length).toBe(0)
  })

  test("缺少 userId/sessionID 的 idle 输入安全 noop", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    let extractorCalls = 0
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      sessionSource: memorySessionSource([]),
      extractCandidates: () => {
        extractorCalls += 1
        return []
      },
    })
    const result = await Effect.runPromise(
      worker({ sessionID: "ses_missing_user", root, reason: "idle" }),
    )
    expect(result).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect(sessions.writes.length).toBe(0)
  })

  test("默认会话源只读扫描每用户 SQLite：生成提议且不改消息历史", async () => {
    const root = await tempDir()
    const dataRootDir = await tempDir()
    await mkdir(join(dataRootDir, USER_ID), { recursive: true })
    const dbPath = join(dataRootDir, USER_ID, "opencode.db")
    const db = new Database(dbPath)
    db.exec(`
      CREATE TABLE session (id text primary key, project_id text not null, title text not null, time_created integer not null);
      CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, time_created integer not null, data text not null);
    `)
    db.query("insert into session (id, project_id, title, time_created) values (?, ?, ?, ?)").run(
      SESSION_ID,
      PROJECT_ID,
      "普通会话",
      1,
    )
    const insertMessage = db.query(
      "insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)",
    )
    insertMessage.run("msg_cp_1", SESSION_ID, 1, JSON.stringify({ role: "user" }))
    insertMessage.run("msg_cp_2", SESSION_ID, 2, JSON.stringify({ role: "assistant" }))
    const insertPart = db.query(
      "insert into part (id, message_id, session_id, time_created, data) values (?, ?, ?, ?, ?)",
    )
    insertPart.run("part_cp_1", "msg_cp_1", SESSION_ID, 1, JSON.stringify({ type: "text", text: "以后先列清单" }))
    insertPart.run("part_cp_2", "msg_cp_2", SESSION_ID, 2, JSON.stringify({ type: "text", text: "好的，记住了方法" }))
    db.close()

    const sessions = makeSessionStore()
    const judge = createStubJudge()
    const audit = captureAudit()
    const { log } = captureLog()
    const worker = createCheckpointWorker({
      root,
      env: { OPENHIVE_DATA_ROOT: dataRootDir },
      sessions: sessions.store,
      judge,
      audit: audit.audit,
      log,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })

    const result = await runIdle(worker, { root })
    expect(result).toBe("proposed")
    const files = await inboxFiles(root)
    expect(files.length).toBe(1)
    const record = await readInboxRecord(root, files[0]!)
    expect(record.session_id).toBe(SESSION_ID)
    expect(record.message_id).toBe("msg_cp_2")
    expect(judge.calls.length).toBe(1)
    expect(audit.events.length).toBe(1)

    const check = new Database(dbPath, { readonly: true })
    try {
      const messageCount = (
        check.query("select count(*) as n from message where session_id = ?").get(SESSION_ID) as {
          n: number
        }
      ).n
      const partRows = check
        .query("select data from part where session_id = ? order by time_created asc")
        .all(SESSION_ID) as Array<{ data: string }>
      expect(messageCount).toBe(2)
      expect(partRows.length).toBe(2)
      expect(partRows.map((row) => JSON.parse(row.data).text)).toEqual([
        "以后先列清单",
        "好的，记住了方法",
      ])
    } finally {
      check.close()
    }
  })
})
