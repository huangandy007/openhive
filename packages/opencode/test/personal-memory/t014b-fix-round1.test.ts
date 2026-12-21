import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { Audit } from "@opencode-ai/auth/audit"
import { User } from "@opencode-ai/core/user"
import { Effect, Fiber, Option } from "effect"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModel } from "ai"
import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider"
import { Config } from "../../src/config/config"
import { Provider } from "../../src/provider/provider"
import {
  CHECKPOINT_DB_ROW_SKIPPED_MESSAGE,
  CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE,
  CHECKPOINT_EXTRACT_INVALID_OUTPUT_MESSAGE,
  CHECKPOINT_PROJECT_MISMATCH_MESSAGE,
  CHECKPOINT_PROMPT_MAX_CHARS,
  CHECKPOINT_PROMPT_MAX_MESSAGES,
  createCheckpointWorker,
  createModelCandidateExtractor,
  createSqliteCheckpointSessionSource,
  type CheckpointCandidate,
  type CheckpointCandidateExtractor,
  type CheckpointMessage,
  type CheckpointModelCallInput,
  type CheckpointSessionRef,
  type CheckpointSessionSource,
} from "../../src/personal-memory/checkpoint-worker"
import type { PersonalMemoryAuditOptions } from "../../src/personal-memory/audit-adapter"
import { resolveOwnerFromDirectory } from "../../src/personal-memory/identity"
import { createStubJudge, type StubJudge } from "../../src/personal-memory/judge"
import { resolveTaskModelFactory } from "../../src/personal-memory/model"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"
import type { LogFn } from "../../src/personal-memory/storage"
import {
  ARCHIVE_CHECKPOINT_UNAVAILABLE_MESSAGE,
  createPreArchiveCheckpoint,
  defaultPreArchiveCheckpoint,
  runBoundedCheckpoint,
} from "../../src/personal-memory/triggers"
import { archiveProject, type ArchiveProjectDeps } from "../../src/server/openhive/archive"

const OWNER_ID = "u_fix1_owner"
const MEMBER_ID = "u_fix1_member"
const PROJECT_ID = "proj_fix1_shared"
const OTHER_PROJECT_ID = "proj_fix1_other"
const SESSION_ID = "ses_fix1_1"
const MINIO = {
  endpoint: "127.0.0.1:9000",
  bucket: "openhive",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
  useSSL: false,
} as const

const tempDirs: string[] = []

afterEach(async () => {
  clearPersonalMemorySessionMirror()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t014b-fix1-"))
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

function captureAudit(actorId = OWNER_ID): {
  readonly events: Audit.AuditEventInput[]
  readonly audit: PersonalMemoryAuditOptions
} {
  const events: Audit.AuditEventInput[] = []
  return {
    events,
    audit: {
      target: { execute: async () => [] } as unknown as Audit.AuditTarget,
      actor: { actorId, actorName: "测试民警", actorPoliceNo: "" },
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
  const seenUsers: string[] = []
  const writes: string[] = []
  const readUser = () =>
    Effect.gen(function* () {
      const option = yield* Effect.serviceOption(User.Service)
      if (Option.isSome(option)) seenUsers.push(option.value.id)
      return option
    })
  const store = {
    get: (id: string) =>
      Effect.gen(function* () {
        yield* readUser()
        const existing = sessions.get(id)
        if (existing !== undefined) return { ...existing }
        return {
          id,
          title: initial?.title ?? "普通会话",
          metadata: initial?.metadata,
        }
      }),
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) =>
      Effect.gen(function* () {
        yield* readUser()
        if (input.sessionID === undefined) return
        writes.push(input.sessionID)
        const previous = sessions.get(input.sessionID)
        sessions.set(input.sessionID, {
          id: input.sessionID,
          title: previous?.title ?? initial?.title ?? "普通会话",
          metadata: input.metadata,
        })
      }),
  } as unknown as SessionStateStore
  return {
    store,
    seenUsers,
    writes,
    stateOf: (sessionID: string) =>
      readPersonalMemorySessionMetadata(sessions.get(sessionID)?.metadata).state,
    metadataOf: (sessionID: string) => sessions.get(sessionID)?.metadata,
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
  options: { readonly ignoreQuery?: boolean } = {},
): CheckpointSessionSource & { readonly listCalls: number; readonly readCalls: number } {
  const stats = {
    listCalls: 0,
    readCalls: 0,
    async listSessions(query: Parameters<CheckpointSessionSource["listSessions"]>[0]) {
      stats.listCalls += 1
      if (options.ignoreQuery === true) return entries.map((entry) => entry.ref)
      return entries
        .filter((entry) => {
          if (entry.ref.userId !== query.userId) return false
          if (query.reason === "idle") return entry.ref.sessionID === query.sessionID
          return entry.ref.projectId === query.projectId
        })
        .map((entry) => entry.ref)
    },
    async readMessages(ref: CheckpointSessionRef) {
      stats.readCalls += 1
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

async function inboxFiles(root: string, userId = OWNER_ID): Promise<string[]> {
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
  userId = OWNER_ID,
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
  readonly pg?: () => { execute: (query: unknown) => Promise<unknown> } | undefined
}) {
  const judge = input.judge ?? createStubJudge()
  const audit = input.audit ?? captureAudit()
  const log = input.log ?? captureLog()
  const worker = createCheckpointWorker({
    root: input.root,
    env: {},
    sessions: input.sessions.store,
    ...(input.pg !== undefined ? { pg: input.pg as never } : {}),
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
      userId: input.userId ?? OWNER_ID,
      projectId: input.projectId ?? PROJECT_ID,
      root: input.root,
      reason: "idle",
    }),
  )
}

function runArchiveWorker(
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

async function makeUserDb(
  dataRootDir: string,
  userId: string,
  options: {
    readonly sessionID: string
    readonly projectId: string
    readonly title?: string
    readonly messages: readonly { readonly id: string; readonly role: string; readonly text: string }[]
  },
): Promise<string> {
  const dir = join(dataRootDir, userId)
  await mkdir(dir, { recursive: true })
  const dbPath = join(dir, "opencode.db")
  const db = new Database(dbPath)
  try {
    db.exec(`
      CREATE TABLE session (id text primary key, project_id text not null, title text not null, time_created integer not null);
      CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, time_created integer not null, data text not null);
    `)
    db.query("insert into session (id, project_id, title, time_created) values (?, ?, ?, ?)").run(
      options.sessionID,
      options.projectId,
      options.title ?? "普通会话",
      1,
    )
    const insertMessage = db.query(
      "insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)",
    )
    const insertPart = db.query(
      "insert into part (id, message_id, session_id, time_created, data) values (?, ?, ?, ?, ?)",
    )
    options.messages.forEach((message, index) => {
      insertMessage.run(message.id, options.sessionID, index + 1, JSON.stringify({ role: message.role }))
      insertPart.run(
        `part_${message.id}`,
        message.id,
        options.sessionID,
        index + 1,
        JSON.stringify({ type: "text", text: message.text }),
      )
    })
  } finally {
    db.close()
  }
  return dbPath
}

function mockModel(
  respond: (prompt: string) => string,
  seen: string[] = [],
): LanguageModel {
  const resultOf = (text: string): LanguageModelV3GenerateResult => ({
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  })
  return new MockLanguageModelV3({
    doGenerate: async (options) => {
      const prompt = JSON.stringify(options.prompt)
      seen.push(prompt)
      return resultOf(respond(prompt))
    },
  })
}

describe("T014b fix round 1 · fix1 归档会话状态持久化与默认检查点", () => {
  test("createPreArchiveCheckpoint 注入 modelFactory/sessions：经 archiveProject 持久化到会话 metadata（非仅 mirror）", async () => {
    const root = await tempDir()
    const dataRootDir = await tempDir()
    await makeUserDb(dataRootDir, MEMBER_ID, {
      sessionID: SESSION_ID,
      projectId: PROJECT_ID,
      messages: [{ id: "msg_fix1_1", role: "user", text: "以后先列清单" }],
    })
    const sessions = makeSessionStore()
    const seenPrompts: string[] = []
    const model = mockModel(() => JSON.stringify({ candidates: [] }), seenPrompts)
    let modelCalls = 0
    const checkpoint = createPreArchiveCheckpoint({
      env: { OPENHIVE_DATA_ROOT: dataRootDir },
      modelFactory: () => {
        modelCalls += 1
        return model
      },
    })
    const order: string[] = []
    const pg = {
      execute: async (query: unknown) => {
        const text = JSON.stringify(query)
        if (text.includes("project_member") && text.includes("select")) {
          order.push("members")
          return [{ user_id: MEMBER_ID, role: "owner" }]
        }
        if (text.includes("project_archive")) order.push("markArchived")
        return []
      },
    }

    await archiveProject(
      {
        root,
        minio: MINIO,
        pg: pg as unknown as ArchiveProjectDeps["pg"],
        sessions: sessions.store,
        preArchiveCheckpoint: checkpoint,
      },
      PROJECT_ID,
    )
    const deadline = Date.now() + 1_000
    while (sessions.writes.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    expect(order).toEqual(["members", "markArchived"])
    expect(sessions.writes.length).toBeGreaterThanOrEqual(1)
    expect(modelCalls).toBe(1)
    expect(seenPrompts.length).toBe(1)
    clearPersonalMemorySessionMirror()
    const persisted = sessions.stateOf(SESSION_ID)
    expect(persisted.checkpointMessageCount).toBe(1)
    expect(persisted.checkpointLastMessageID).toBe("msg_fix1_1")
    expect(persisted.rememberActive).toBe(false)
    expect(persisted.proposeCalls).toBe(0)
    expect((await inboxFiles(root, MEMBER_ID)).length).toBe(0)
  })

  test("defaultPreArchiveCheckpoint 不再创建空 context 实例，只记固定字段日志并安全返回", async () => {
    const root = await tempDir()
    const calls: Array<{ message: unknown; details?: unknown }> = []
    const original = console.warn
    console.warn = (message: unknown, ...rest: unknown[]) => {
      calls.push(rest.length > 0 ? { message, details: rest[0] } : { message })
    }
    try {
      const result = defaultPreArchiveCheckpoint({
        projectId: PROJECT_ID,
        members: [{ userId: OWNER_ID }],
        root,
      })
      if (result !== undefined) await result
    } finally {
      console.warn = original
    }
    const logged = calls.find((call) => call.message === ARCHIVE_CHECKPOINT_UNAVAILABLE_MESSAGE)
    expect(logged !== undefined).toBe(true)
    expect((logged?.details as Record<string, unknown> | undefined)?.["project_id"]).toBe(PROJECT_ID)
    expect((logged?.details as Record<string, unknown> | undefined)?.["error_code"]).toBe(
      "checkpoint_unavailable",
    )
    expect(calls.length).toBe(1)
  })
})

describe("T014b fix round 1 · fix2 模型调用前确定性闸、有界 prompt、cursor 与输出校验", () => {
  const config = {
    checkpointTurns: 10,
    cardsPerSession: 3,
    proposeCallLimit: 3,
    searchBudgetChars: 1000,
    searchMaxResults: 10,
  } as never
  const snapshot = {
    sessionID: SESSION_ID,
    userId: OWNER_ID,
    projectId: PROJECT_ID,
    messages: [{ id: "msg_fix1_1", role: "user", text: "以后先列清单" }],
  }

  test("含确定性事实的转录在模型调用前被拦：call stub 零调用、固定字段日志且不含正文", async () => {
    const calls: string[] = []
    const log = captureLog()
    const extractor = createModelCandidateExtractor({
      call: async (input: CheckpointModelCallInput) => {
        calls.push(input.用户)
        return JSON.stringify({ candidates: [] })
      },
      log: log.log,
    })
    const result = await extractor({
      session: {
        ...snapshot,
        messages: [{ id: "msg_fact", role: "user", text: "请联系 13800138000 处理" }],
      },
      knownNames: [],
      config,
      reason: "idle",
    })
    expect(Array.isArray(result)).toBe(true)
    expect(result.length).toBe(0)
    expect(calls.length).toBe(0)
    const blocked = log.calls.find(
      (call) => call.message === CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE,
    )
    expect(blocked !== undefined).toBe(true)
    expect(blocked?.details?.["error_code"]).toBe("deterministic_fact")
    const serialized = JSON.stringify(log.calls)
    expect(serialized.includes("13800138000")).toBe(false)
    expect(serialized.includes("联系")).toBe(false)
  })

  test("真实 createModelCandidateExtractor + modelFactory：含事实转录时 mock 模型零调用", async () => {
    const seen: string[] = []
    const model = mockModel(() => JSON.stringify({ candidates: [] }), seen)
    let factoryCalls = 0
    const extractor = createModelCandidateExtractor({
      modelFactory: () => {
        factoryCalls += 1
        return model
      },
      log: captureLog().log,
    })
    const result = await extractor({
      session: { ...snapshot, messages: [{ id: "m1", role: "user", text: "银行卡 6222021234567890123" }] },
      knownNames: [],
      config,
      reason: "idle",
    })
    expect(result.length).toBe(0)
    expect(factoryCalls).toBe(0)
    expect(seen.length).toBe(0)
  })

  test("worker 层：含事实转录在提取器前即 noop，零写入零审计，固定字段日志不含正文", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_fact_worker", role: "user", text: "请联系 13800138000 处理" }],
      },
    ])
    let extractorCalls = 0
    const log = captureLog()
    const { worker, judge, audit } = makeWorker({
      root,
      source,
      sessions,
      log,
      extractCandidates: () => {
        extractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })
    expect(await runIdle(worker, { root })).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect(sessions.writes.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(sessions.stateOf(SESSION_ID).checkpointMessageCount).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    const blocked = log.calls.find(
      (call) => call.message === CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE,
    )
    expect(blocked !== undefined).toBe(true)
    expect(blocked?.details?.["error_code"]).toBe("deterministic_fact")
    expect(JSON.stringify(log.calls).includes("13800138000")).toBe(false)
    expect(JSON.stringify(log.calls).includes("联系")).toBe(false)
  })

  test("createModelCandidateExtractor 对 malformed JSON / 非对象 / 数组 / 超大输出记固定日志并返回空", async () => {
    const outputs: unknown[] = [
      "not-json-secret",
      "[]",
      42,
      JSON.stringify({ candidates: [] }) + " ".repeat(70_000),
      JSON.stringify({ candidates: "bad" }),
      JSON.stringify({ candidates: [{ title: "缺字段" }] }),
      JSON.stringify({ candidates: Array.from({ length: 21 }, () => validCandidate(SESSION_ID)) }),
    ]
    for (const output of outputs) {
      const log = captureLog()
      const extractor = createModelCandidateExtractor({
        call: async () => output,
        log: log.log,
      })
      const result = await extractor({
        session: snapshot,
        knownNames: [],
        config,
        reason: "idle",
      })
      expect(result.length).toBe(0)
      const invalid = log.calls.find((call) => call.message === CHECKPOINT_EXTRACT_INVALID_OUTPUT_MESSAGE)
      expect(invalid !== undefined).toBe(true)
      expect(invalid?.details?.["error_code"]).toBe("invalid_model_output")
      expect(JSON.stringify(log.calls).includes("not-json-secret")).toBe(false)
    }

    const output = {
      candidates: [
        {
          action: "create",
          kind: "method",
          kind_reason: "可复用的分析方法",
          scope: "global",
          title: "先列清单再分析",
          body: "分析前先列出材料清单。",
          confidence: "INFERRED",
          applicable_when: "处理结构化材料时",
          not_applicable_when: "用户只要口头结论时",
        },
      ],
    }
    const validExtractor = createModelCandidateExtractor({
      call: async () => JSON.stringify(output),
      log: captureLog().log,
    })
    const valid = await validExtractor({ session: snapshot, knownNames: [], config, reason: "idle" })
    expect(valid.length).toBe(1)
    expect(valid[0]?.source).toEqual({ type: "conversation", ref: SESSION_ID })
  })

  test("有界 prompt：最多 20 条 / 8000 字符，只保留最近内容，绝不含过旧或超限内容", async () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: `msg_prompt_${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `${index === 0 ? "OLD_MARKER_" : ""}第 ${index} 条 ${"长".repeat(index === 1 ? 20_000 : 20)}`,
    }))
    messages[29] = { id: "msg_prompt_29", role: "user", text: "NEWEST_MARKER_最后内容" }
    let userPrompt = ""
    const extractor = createModelCandidateExtractor({
      call: async (input: CheckpointModelCallInput) => {
        userPrompt = input.用户
        return JSON.stringify({ candidates: [] })
      },
      log: captureLog().log,
    })
    await extractor({
      session: { ...snapshot, messages },
      knownNames: [],
      config,
      reason: "idle",
    })
    expect(userPrompt.length <= CHECKPOINT_PROMPT_MAX_CHARS).toBe(true)
    expect(userPrompt.includes("NEWEST_MARKER_最后内容")).toBe(true)
    expect(userPrompt.includes("OLD_MARKER_")).toBe(false)
    const parsed = JSON.parse(userPrompt) as { 会话: Array<{ 内容: string }> }
    expect(parsed.会话.length <= CHECKPOINT_PROMPT_MAX_MESSAGES).toBe(true)
    expect(parsed.会话.length).toBeGreaterThan(0)
    expect(parsed.会话.some((item) => item.内容.includes("长".repeat(1_000)))).toBe(false)
  })

  test("cursor：同一会话无新消息重复 Idle ⇒ 只调用一次提取器，第二次零模型调用零文件", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const messages: CheckpointMessage[] = [{ id: "msg_cursor_1", role: "user", text: "以后先列清单" }]
    const source = memorySessionSource([
      { ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID }, messages },
    ])
    let extractorCalls = 0
    const { worker, audit } = makeWorker({
      root,
      source,
      sessions,
      extractCandidates: () => {
        extractorCalls += 1
        return []
      },
    })
    expect(await runIdle(worker, { root })).toBe("noop")
    expect(extractorCalls).toBe(1)
    expect(sessions.writes.length).toBe(1)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(await runIdle(worker, { root })).toBe("noop")
    expect(extractorCalls).toBe(1)
    expect(sessions.writes.length).toBe(1)
    expect(audit.events.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    messages.push({ id: "msg_cursor_2", role: "user", text: "再补充一条方法" })
    expect(await runIdle(worker, { root })).toBe("noop")
    expect(extractorCalls).toBe(2)
    expect(sessions.writes.length).toBe(2)
    expect(sessions.stateOf(SESSION_ID).checkpointMessageCount).toBe(2)
    expect(sessions.stateOf(SESSION_ID).checkpointLastMessageID).toBe("msg_cursor_2")
  })

  test("worker 路径畸形候选（缺字段）在 proposeCalls 自增前被拒，不消耗会话上限", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_malformed_1", role: "user", text: "普通方法" }],
      },
    ])
    const judge = createStubJudge()
    const { worker, audit } = makeWorker({
      root,
      source,
      sessions,
      judge,
      extractCandidates: () => [{}],
    })
    expect(await runIdle(worker, { root })).toBe("noop")
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).checkpointMessageCount).toBe(1)
  })
})

describe("T014b fix round 1 · fix3 成员会话归属与 archive 跨项目隔离", () => {
  test("默认 SQLite 源：owner 目录提示下定位成员库会话，以 member 身份提议且会话上下文注入 member 用户", async () => {
    const root = await tempDir()
    const dataRootDir = await tempDir()
    await makeUserDb(dataRootDir, MEMBER_ID, {
      sessionID: SESSION_ID,
      projectId: PROJECT_ID,
      messages: [{ id: "msg_member_1", role: "user", text: "成员可复用方法" }],
    })
    const sessions = makeSessionStore()
    const seenSessions: Array<{ userId: string; sessionID: string }> = []
    const judge = createStubJudge()
    const audit = captureAudit()
    const seen: string[] = []
    const worker = createCheckpointWorker({
      root,
      env: { OPENHIVE_DATA_ROOT: dataRootDir },
      sessions: sessions.store,
      judge,
      audit: audit.audit,
      log: captureLog().log,
      extractCandidates: ({ session }) => {
        seen.push(session.userId)
        return [validCandidate(session.sessionID)]
      },
    })
    const result = await Effect.runPromise(
      worker({
        sessionID: SESSION_ID,
        userId: OWNER_ID,
        projectId: PROJECT_ID,
        root,
        reason: "idle",
      }),
    )
    expect(result).toBe("proposed")
    expect(seen).toEqual([MEMBER_ID])
    expect((await inboxFiles(root, MEMBER_ID)).length).toBe(1)
    expect((await inboxFiles(root, OWNER_ID)).length).toBe(0)
    const files = await inboxFiles(root, MEMBER_ID)
    const record = await readInboxRecord(root, files[0]!, MEMBER_ID)
    expect(record.session_id).toBe(SESSION_ID)
    expect(sessions.seenUsers.length).toBeGreaterThan(0)
    expect(sessions.seenUsers.every((userId) => userId === MEMBER_ID)).toBe(true)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(1)
    expect(seenSessions.length).toBe(0)
  })

  test("Idle 分支优先使用 ref.projectId 而非 input.projectId（不因目录提示不一致跳过）", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource(
      [
        {
          ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: OTHER_PROJECT_ID },
          messages: [{ id: "msg_ref_proj", role: "user", text: "普通方法" }],
        },
      ],
      { ignoreQuery: true },
    )
    const log = captureLog()
    const { worker, judge } = makeWorker({
      root,
      source,
      sessions,
      log,
      extractCandidates: ({ session }) => {
        expect(session.projectId).toBe(OTHER_PROJECT_ID)
        return [validCandidate(session.sessionID)]
      },
    })
    const result = await runIdle(worker, { root, projectId: PROJECT_ID })
    expect(result).toBe("proposed")
    const files = await inboxFiles(root)
    expect(files.length).toBe(1)
    const record = await readInboxRecord(root, files[0]!)
    expect(record.project_id).toBe(OTHER_PROJECT_ID)
    expect(judge.calls.length).toBe(1)
    expect(log.calls.some((call) => call.message === CHECKPOINT_PROJECT_MISMATCH_MESSAGE)).toBe(false)
  })

  test("成员 store 损坏打不开时安全 noop：不把成员候选归到 owner", async () => {
    const root = await tempDir()
    const dataRootDir = await tempDir()
    await makeUserDb(dataRootDir, OWNER_ID, {
      sessionID: "ses_owner_unrelated",
      projectId: PROJECT_ID,
      messages: [{ id: "msg_owner_1", role: "user", text: "owner 自己的会话" }],
    })
    const memberDir = join(dataRootDir, MEMBER_ID)
    await mkdir(memberDir, { recursive: true })
    await writeFile(join(memberDir, "opencode.db"), "not-a-sqlite-database")
    const sessions = makeSessionStore()
    const log = captureLog()
    let extractorCalls = 0
    const worker = createCheckpointWorker({
      root,
      env: { OPENHIVE_DATA_ROOT: dataRootDir },
      sessions: sessions.store,
      judge: createStubJudge(),
      audit: captureAudit().audit,
      log: log.log,
      extractCandidates: () => {
        extractorCalls += 1
        return [validCandidate(SESSION_ID)]
      },
    })
    const result = await Effect.runPromise(
      worker({
        sessionID: SESSION_ID,
        userId: MEMBER_ID,
        projectId: PROJECT_ID,
        root,
        reason: "idle",
      }),
    )
    expect(result).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect((await inboxFiles(root, OWNER_ID)).length).toBe(0)
    expect((await inboxFiles(root, MEMBER_ID)).length).toBe(0)
    expect(sessions.writes.length).toBe(0)
    expect(log.calls.length).toBeGreaterThan(0)
  })

  test("archive 自定义 source 忽略 projectId 不一致的会话引用（跨项目泄漏防线）", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const log = captureLog()
    let extractorCalls = 0
    const source = memorySessionSource(
      [
        {
          ref: { sessionID: "ses_cross_project", userId: MEMBER_ID, projectId: OTHER_PROJECT_ID },
          messages: [{ id: "msg_cross", role: "user", text: "别的项目会话" }],
        },
      ],
      { ignoreQuery: true },
    )
    const { worker, judge } = makeWorker({
      root,
      source,
      sessions,
      log,
      extractCandidates: () => {
        extractorCalls += 1
        return [validCandidate("ses_cross_project")]
      },
    })
    const result = await runArchiveWorker(worker, {
      root,
      projectId: PROJECT_ID,
      members: [{ userId: MEMBER_ID }],
    })
    expect(result).toBe("noop")
    expect(extractorCalls).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect((await inboxFiles(root, MEMBER_ID)).length).toBe(0)
    expect(log.calls.some((call) => call.message === CHECKPOINT_PROJECT_MISMATCH_MESSAGE)).toBe(true)
  })
})

describe("T014b fix round 1 · fix4 后台已知专名包含项目名（与工具同源）", () => {
  test("后台路径候选含项目名被确定性拒绝且不调 judge", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_known_1", role: "user", text: "以后先列清单" }],
      },
    ])
    const judge = createStubJudge()
    const log = captureLog()
    const pg = {
      execute: async () => [
        { project_id: PROJECT_ID, name: "机密项目甲", type: "shared" },
      ],
    }
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      pg: (() => pg) as never,
      judge,
      audit: captureAudit().audit,
      log: log.log,
      sessionSource: source,
      extractCandidates: () => [
        validCandidate(SESSION_ID, {
          title: "机密项目甲分析方法",
          body: "在机密项目甲中先列清单再核对。",
        }),
      ],
    })
    const result = await runIdle(worker, { root })
    expect(result).toBe("noop")
    expect(judge.calls.length).toBe(0)
    expect((await inboxFiles(root)).length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(1)
    expect(sessions.stateOf(SESSION_ID).cardsShown).toBe(0)
    expect(JSON.stringify(log.calls).includes("机密项目甲")).toBe(false)
  })

  test("项目名读取失败只记固定字段日志，不阻断流程且不泄漏查询/错误正文", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore({ title: "会话标题甲" })
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_meta_fail", role: "user", text: "普通方法" }],
      },
    ])
    const log = captureLog()
    const judge = createStubJudge()
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      pg: (() => ({
        execute: async () => {
          throw new Error("secret-pg-error-body")
        },
      })) as never,
      judge,
      audit: captureAudit().audit,
      log: log.log,
      sessionSource: source,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })
    const result = await runIdle(worker, { root })
    expect(result).toBe("proposed")
    expect(judge.calls.length).toBe(1)
    expect(judge.calls[0]?.knownNames?.includes("会话标题甲")).toBe(true)
    expect(JSON.stringify(log.calls).includes("secret-pg-error-body")).toBe(false)
    expect(
      log.calls.some(
        (call) =>
          call.message.includes("项目名称读取失败") &&
          typeof call.details?.["error_code"] === "string" &&
          call.details?.["session_id"] === SESSION_ID,
      ),
    ).toBe(true)
  })
})

describe("T014b fix round 1 · fix5 超时取消与并发去重", () => {
  test("超时后模型提取迟到 resolve：零文件、零审计、零状态写入，signal 已 abort", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_timeout_1", role: "user", text: "普通方法" }],
      },
    ])
    let release: (() => void) | undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let observedSignal: AbortSignal | undefined
    const judge = createStubJudge()
    const audit = captureAudit()
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      judge,
      audit: audit.audit,
      log: captureLog().log,
      sessionSource: source,
      extractCandidates: async ({ signal }) => {
        observedSignal = signal
        await pending
        return [validCandidate(SESSION_ID)]
      },
    })
    const result = await Effect.runPromise(
      runBoundedCheckpoint({
        worker,
        input: {
          sessionID: SESSION_ID,
          userId: OWNER_ID,
          projectId: PROJECT_ID,
          root,
          reason: "idle",
        },
        timeout: "30 millis",
        log: captureLog().log,
      }),
    )
    expect(result).toBe("timeout")
    release?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect((await inboxFiles(root)).length).toBe(0)
    expect(audit.events.length).toBe(0)
    expect(judge.calls.length).toBe(0)
    expect(sessions.writes.length).toBe(0)
    expect(sessions.stateOf(SESSION_ID).proposeCalls).toBe(0)
    expect(sessions.stateOf(SESSION_ID).checkpointMessageCount).toBe(0)
    expect(observedSignal?.aborted).toBe(true)
  })

  test("父 fiber 中断会 abort 传递给 worker 的 signal", async () => {
    let observedSignal: AbortSignal | undefined
    const wait = new Promise<void>((resolve) => {
      setTimeout(resolve, 100)
    })
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runBoundedCheckpoint({
          worker: (_input, runtime) =>
            Effect.promise(async () => {
              observedSignal = runtime?.signal
              await wait
              return "noop"
            }),
          input: { sessionID: "ses_interrupt", reason: "idle" },
          timeout: "5 seconds",
          log: captureLog().log,
        }),
      )
      yield* Effect.sleep("20 millis")
      yield* Fiber.interrupt(fiber)
    })
    await Effect.runPromise(program)
    expect(observedSignal?.aborted).toBe(true)
  })

  test("两个并发检查点同时到 judge/create：同 fingerprint 只落一条 pending、一次审计", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: MEMBER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_race_1", role: "user", text: "以后先列清单" }],
      },
    ])
    let arrivals = 0
    let releaseBarrier: (() => void) | undefined
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const judge = createStubJudge({
      classify: async () => {
        arrivals += 1
        if (arrivals === 2) releaseBarrier?.()
        await barrier
        return { nonFact: "pass", modelFact: false }
      },
    })
    const audit = captureAudit(MEMBER_ID)
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      judge,
      audit: audit.audit,
      log: captureLog().log,
      sessionSource: source,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })
    const [first, second] = await Promise.all([
      runArchiveWorker(worker, { root, members: [{ userId: MEMBER_ID }] }),
      runArchiveWorker(worker, { root, members: [{ userId: MEMBER_ID }] }),
    ])
    expect([first, second].filter((item) => item === "proposed").length).toBe(1)
    expect((await inboxFiles(root, MEMBER_ID)).length).toBe(1)
    expect(audit.events.length).toBe(1)
    expect(judge.calls.length).toBe(2)
  })
})

describe("T014b fix round 1 · minors", () => {
  test("默认 SQLite 源：非对象 JSON（数组）记录被跳过并记固定字段日志 invalid_json", async () => {
    const dataRootDir = await tempDir()
    await makeUserDb(dataRootDir, OWNER_ID, {
      sessionID: SESSION_ID,
      projectId: PROJECT_ID,
      messages: [],
    })
    const dbPath = join(dataRootDir, OWNER_ID, "opencode.db")
    const db = new Database(dbPath)
    db.query("insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)").run(
      "msg_bad_json",
      SESSION_ID,
      1,
      JSON.stringify({ role: "user" }),
    )
    db.query(
      "insert into part (id, message_id, session_id, time_created, data) values (?, ?, ?, ?, ?)",
    ).run("part_bad_json", "msg_bad_json", SESSION_ID, 1, "[]")
    db.query(
      "insert into part (id, message_id, session_id, time_created, data) values (?, ?, ?, ?, ?)",
    ).run("part_malformed_json", "msg_bad_json", SESSION_ID, 2, "{broken")
    db.close()
    const log = captureLog()
    const source = createSqliteCheckpointSessionSource({ log: log.log })
    const messages = await source.readMessages(
      { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
      { reason: "idle", root: "", env: { OPENHIVE_DATA_ROOT: dataRootDir }, userId: OWNER_ID, sessionID: SESSION_ID },
    )
    expect(messages.length).toBe(0)
    const skipped = log.calls.find((call) => call.message === CHECKPOINT_DB_ROW_SKIPPED_MESSAGE)
    expect(skipped !== undefined).toBe(true)
    expect(skipped?.details?.["error_code"]).toBe("invalid_json")
    expect(
      log.calls.filter((call) => call.message === CHECKPOINT_DB_ROW_SKIPPED_MESSAGE).length,
    ).toBe(2)
  })

  test("只读 SQLite 源设置 busy_timeout：瞬时排他锁释放后读取成功而非立即 SQLITE_BUSY", async () => {
    const dataRootDir = await tempDir()
    const markerDir = await tempDir()
    const markerPath = join(markerDir, "lock-ready")
    const dbPath = await makeUserDb(dataRootDir, OWNER_ID, {
      sessionID: SESSION_ID,
      projectId: PROJECT_ID,
      messages: [{ id: "msg_busy_1", role: "user", text: "普通方法" }],
    })
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
const db = new Database(process.env.DB_PATH);
db.exec("BEGIN EXCLUSIVE");
await Bun.write(process.env.MARKER_PATH, "ready");
await new Promise((resolve) => setTimeout(resolve, 150));
db.exec("COMMIT");
db.close();`,
      ],
      env: { ...process.env, DB_PATH: dbPath, MARKER_PATH: markerPath },
      stdout: "ignore",
      stderr: "pipe",
    })
    try {
      const markerDeadline = Date.now() + 5_000
      while (!(await Bun.file(markerPath).exists()) && Date.now() < markerDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(await Bun.file(markerPath).exists()).toBe(true)
      const source = createSqliteCheckpointSessionSource({ log: captureLog().log })
      const started = Date.now()
      const refs = await source.listSessions({
        reason: "idle",
        root: "",
        env: { OPENHIVE_DATA_ROOT: dataRootDir },
        userId: OWNER_ID,
        sessionID: SESSION_ID,
        projectId: PROJECT_ID,
      })
      expect(refs.length).toBe(1)
      expect(refs[0]?.sessionID).toBe(SESSION_ID)
      expect(Date.now() - started >= 100).toBe(true)
    } finally {
      await child.exited
    }
  })

  test("worker 默认审计使用注入的 pg getter（与工具路径同一句柄），不再回落 scenarioPg(env)", async () => {
    const root = await tempDir()
    const sessions = makeSessionStore()
    const source = memorySessionSource([
      {
        ref: { sessionID: SESSION_ID, userId: OWNER_ID, projectId: PROJECT_ID },
        messages: [{ id: "msg_audit_1", role: "user", text: "普通方法" }],
      },
    ])
    let pgCalls = 0
    const pg = {
      execute: async (query: unknown) => {
        pgCalls += 1
        const text = JSON.stringify(query)
        if (text.includes("project_meta")) {
          return [{ project_id: PROJECT_ID, name: "项目甲", type: "shared" }]
        }
        return []
      },
    }
    const worker = createCheckpointWorker({
      root,
      env: {},
      sessions: sessions.store,
      pg: (() => pg) as never,
      judge: createStubJudge(),
      log: captureLog().log,
      sessionSource: source,
      extractCandidates: () => [validCandidate(SESSION_ID)],
    })
    const result = await runIdle(worker, { root })
    expect(result).toBe("proposed")
    expect(pgCalls).toBeGreaterThanOrEqual(2)
    expect((await inboxFiles(root)).length).toBe(1)
  })

  test("resolveOwnerFromDirectory 只认根下 1~2 层安全路径段", () => {
    expect(resolveOwnerFromDirectory("/workspaces/u1", "/workspaces")).toEqual({
      userId: "u1",
      projectId: null,
    })
    expect(resolveOwnerFromDirectory("/workspaces/u1/p1", "/workspaces")).toEqual({
      userId: "u1",
      projectId: "p1",
    })
    expect(resolveOwnerFromDirectory("/workspaces/u1/p1/sub", "/workspaces")).toBeNull()
    expect(resolveOwnerFromDirectory("/workspaces/../escape", "/workspaces")).toBeNull()
    expect(resolveOwnerFromDirectory("/workspaces/bad:id", "/workspaces")).toBeNull()
    expect(resolveOwnerFromDirectory("/workspaces", "/workspaces")).toBeNull()
    expect(resolveOwnerFromDirectory(null, "/workspaces")).toBeNull()
    expect(resolveOwnerFromDirectory("/workspaces/u1/bad:id", "/workspaces")).toBeNull()
  })

  test("resolveTaskModelFactory：无服务/缺模型返回 undefined，有服务时每次解析 task 模型", async () => {
    expect(await Effect.runPromise(resolveTaskModelFactory())).toBeUndefined()

    const model = mockModel(() => JSON.stringify({ candidates: [] }))
    const configService = Config.Service.of({
      get: () => Effect.succeed({ task_model: "test-provider/test-model" }),
    } as never)
    let getLanguageCalls = 0
    let resolveCalls = 0
    const providerService = Provider.Service.of({
      getModel: (providerID: string, modelID: string) =>
        Effect.sync(() => {
          resolveCalls += 1
          if (providerID !== "test-provider" || modelID !== "test-model") {
            throw new Error("unexpected model")
          }
          return { id: modelID, providerID }
        }),
      getLanguage: () =>
        Effect.sync(() => {
          getLanguageCalls += 1
          return model
        }),
      defaultModel: () => Effect.fail(new Error("should not call default")),
    } as never)
    const factory = await Effect.runPromise(
      resolveTaskModelFactory().pipe(
        Effect.provideService(Config.Service, configService),
        Effect.provideService(Provider.Service, providerService),
      ),
    )
    expect(factory !== undefined).toBe(true)
    expect(await factory?.()).toBe(model)
    expect(await factory?.()).toBe(model)
    expect(resolveCalls).toBe(2)
    expect(getLanguageCalls).toBe(2)

    const failingProvider = Provider.Service.of({
      getModel: () => Effect.fail(new Error("no provider")),
      getLanguage: () => Effect.fail(new Error("no provider")),
      defaultModel: () => Effect.fail(new Error("no provider")),
    } as never)
    const failingFactory = await Effect.runPromise(
      resolveTaskModelFactory().pipe(
        Effect.provideService(Config.Service, configService),
        Effect.provideService(Provider.Service, failingProvider),
      ),
    )
    expect(await failingFactory?.()).toBeUndefined()
  })
})
