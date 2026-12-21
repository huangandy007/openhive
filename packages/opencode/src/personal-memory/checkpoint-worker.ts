/**
 * 027 · 后台检查点真实 worker（Idle / 归档前，T014b）。
 *
 * - 只读扫描会话内容（默认从每用户只读 SQLite；测试可注入 `CheckpointSessionSource`）；
 * - 候选提取与 judge 均可注入确定性桩；生产路径复用 `resolveModel("task")` + `Provider.Service`
 *   的模型工厂，模型/服务/凭证缺失一律安全 noop，不抛错、不重试；
 * - 模型调用前先做确定性事实扫描与有界转录截断；无新消息（cursor）不重复调用模型；
 * - 每个候选走与 `memory_propose` 同一共享流程（`propose-flow.ts`）：确定性事实闸优先 →
 *   judge fail-closed → 字段校验 → `_inbox/` + 审计 → 卡片公式；
 * - 后台口径：`preApproved=false`，fingerprint 去重覆盖 pending/deferred/rejected/confirmed；
 *   会话 `rejectStreak >= 2` 时静默（不提取、不写文件）；`proposeCalls` 达上限时跳过提取；
 * - 永不向会话追加消息、永不写会话消息历史、永不置真 `rememberActive`；日志只含固定字段
 *   （reason / project_id / session_id / user_id / error_code），绝不记正文、标题、来源、query。
 */

import { Database } from "bun:sqlite"
import { existsSync, readdirSync } from "node:fs"
import { Effect, Schema } from "effect"
import type { DatabaseConnectionRouting } from "@opencode-ai/core/database/connection-routing"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { dataRoot, userDatabasePath } from "@opencode-ai/core/database/router"
import { Session } from "@/session/session"
import { 建调用模型 } from "@/server/openhive/case-extract-ai"
import type { PersonalMemoryAuditOptions } from "./audit-adapter"
import { personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { scanDeterministicFacts } from "./gates"
import { createAiJudgeFromModel } from "./judge-ai"
import { collectPersonalMemoryKnownNames, type KnownNamesPg } from "./known-names"
import type { PersonalMemoryModelFactory } from "./model"
import { isSafePathSegment } from "./paths"
import { isPlainRecord } from "./proposal-store"
import { runProposeFlow } from "./propose-flow"
import { MAX_AI_REJECT_STREAK } from "./propose-policy"
import { scenarioPg } from "./scenario"
import {
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type SessionStateStore,
} from "./session-state"
import { errorCodeOf, type LogFn, type StorageDeps } from "./storage"
import type { PersonalMemoryJudge, ProposalState } from "./types"
import type {
  CheckpointReason,
  CheckpointWorker,
  CheckpointWorkerInput,
  CheckpointWorkerRuntime,
} from "./triggers"

export const CHECKPOINT_SESSION_SOURCE_FAILED_MESSAGE =
  "[personal-memory] 检查点会话源读取失败，已跳过"
export const CHECKPOINT_SESSION_READ_FAILED_MESSAGE =
  "[personal-memory] 检查点会话消息读取失败，已跳过"
export const CHECKPOINT_EXTRACT_FAILED_MESSAGE =
  "[personal-memory] 检查点候选提取失败，已跳过"
export const CHECKPOINT_PROPOSE_FAILED_MESSAGE =
  "[personal-memory] 检查点提议创建失败，已跳过"
export const CHECKPOINT_SESSION_FAILED_MESSAGE =
  "[personal-memory] 检查点会话处理失败，已跳过"
export const CHECKPOINT_UNSAFE_MEMBER_MESSAGE =
  "[personal-memory] 检查点跳过非法成员或会话标识"
export const CHECKPOINT_WORKER_FAILED_MESSAGE =
  "[personal-memory] 检查点 worker 执行失败"
export const CHECKPOINT_DB_CLOSE_FAILED_MESSAGE =
  "[personal-memory] 检查点关闭会话库失败"
export const CHECKPOINT_DB_ROW_SKIPPED_MESSAGE =
  "[personal-memory] 检查点跳过畸形会话记录"
export const CHECKPOINT_DB_OPEN_FAILED_MESSAGE =
  "[personal-memory] 检查点打开会话库失败，已跳过"
export const CHECKPOINT_SESSION_AMBIGUOUS_MESSAGE =
  "[personal-memory] 检查点发现多个用户会话匹配，已跳过"
export const CHECKPOINT_PROJECT_MISMATCH_MESSAGE =
  "[personal-memory] 检查点跳过项目不一致的会话"
export const CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE =
  "[personal-memory] 检查点会话转录命中确定性事实，跳过模型提取"
export const CHECKPOINT_EXTRACT_INVALID_OUTPUT_MESSAGE =
  "[personal-memory] 检查点模型输出不合法，已跳过"

/** 传给模型的会话转录上限（文档化常量；确定性截断只保留最近内容）。 */
export const CHECKPOINT_PROMPT_MAX_MESSAGES = 20
export const CHECKPOINT_PROMPT_MAX_CHARS = 8_000
/** 单次模型输出上限（字符数）；超过按不合法输出处理，不落盘。 */
export const CHECKPOINT_MODEL_OUTPUT_MAX_CHARS = 65_536
/** 单次提取候选上限；超过按不合法输出处理。 */
export const CHECKPOINT_MAX_CANDIDATES = 20
/** 只读 SQLite 连接等待瞬时锁的上限（毫秒）。 */
export const CHECKPOINT_DB_BUSY_TIMEOUT_MS = 5_000

export interface CheckpointMessage {
  readonly id?: string
  readonly role: string
  readonly text: string
}

export interface CheckpointSessionRef {
  readonly sessionID: string
  readonly userId: string
  readonly projectId: string | null
  readonly title?: string
}

export interface CheckpointSessionSnapshot extends CheckpointSessionRef {
  readonly messages: readonly CheckpointMessage[]
}

export interface CheckpointSessionQuery {
  readonly reason: CheckpointReason
  readonly root: string
  readonly env: Record<string, string | undefined>
  readonly userId: string
  readonly sessionID?: string
  readonly projectId?: string | null
}

/** 只读会话数据源：`listSessions` 列出候选会话；`readMessages` 读取单个会话消息（不写入）。 */
export interface CheckpointSessionSource {
  listSessions(query: CheckpointSessionQuery): Promise<readonly CheckpointSessionRef[]>
  readMessages(
    ref: CheckpointSessionRef,
    query: CheckpointSessionQuery,
  ): Promise<readonly CheckpointMessage[]>
}

export interface CheckpointCandidate {
  readonly action?: unknown
  readonly kind?: unknown
  readonly kind_reason?: unknown
  readonly scope?: unknown
  readonly title?: unknown
  readonly body?: unknown
  readonly source?: unknown
  readonly confidence?: unknown
  readonly applicable_when?: unknown
  readonly not_applicable_when?: unknown
  readonly target_entry_id?: unknown
}

export interface CheckpointCandidateExtractionInput {
  readonly session: CheckpointSessionSnapshot
  readonly knownNames: readonly string[]
  readonly config: PersonalMemoryConfig
  readonly signal?: AbortSignal
  readonly reason?: CheckpointReason
}

export type CheckpointCandidateExtractor = (
  input: CheckpointCandidateExtractionInput,
) =>
  | readonly CheckpointCandidate[]
  | Promise<readonly CheckpointCandidate[]>

export interface CheckpointModelCallInput {
  readonly 系统: string
  readonly 用户: string
  readonly signal?: AbortSignal
}

export type CheckpointModelCall = (input: CheckpointModelCallInput) => Promise<unknown>

export interface CheckpointExtractorOptions {
  readonly modelFactory?: PersonalMemoryModelFactory
  /** 测试 / 生产单测注入的模型调用桩（替代真实 `generateObject`）。 */
  readonly call?: CheckpointModelCall
  readonly log?: LogFn
}

export interface CheckpointWorkerOptions {
  readonly env?: Record<string, string | undefined>
  /** 未在输入里给出 root 时的回落路径（默认 `workspaceRoot(env)`）。 */
  readonly root?: string
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly log?: LogFn
  readonly sessions?: SessionStateStore
  /** 构造期捕获的取连接钩子（把会话状态读写路由到成员自己的库）。 */
  readonly routing?: DatabaseConnectionRouting.Interface
  readonly audit?: PersonalMemoryAuditOptions
  readonly judge?: PersonalMemoryJudge
  /** 生产模型工厂（`resolveTaskModelFactory()`）；省略且未注入提取器 ⇒ 安全 noop。 */
  readonly modelFactory?: PersonalMemoryModelFactory
  /** 确定性测试桩：直接提供候选，不调真实模型。 */
  readonly extractCandidates?: CheckpointCandidateExtractor
  /** 确定性测试桩：会话数据源；省略时读每用户只读 SQLite。 */
  readonly sessionSource?: CheckpointSessionSource
  readonly knownNames?: readonly string[]
  /** 业务 PG 句柄 getter（已知专名 + 审计与工具同一来源）。 */
  readonly pg?: () => KnownNamesPg | undefined
}

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

function fixedFields(input: {
  readonly reason: CheckpointReason
  readonly userId?: string
  readonly projectId?: string | null
  readonly sessionID?: string
  readonly errorCode?: string
  readonly error?: unknown
}): Record<string, unknown> {
  return {
    reason: input.reason,
    ...(input.projectId !== undefined && input.projectId !== null
      ? { project_id: input.projectId }
      : {}),
    ...(input.sessionID !== undefined ? { session_id: input.sessionID } : {}),
    ...(input.userId !== undefined ? { user_id: input.userId } : {}),
    ...(input.errorCode !== undefined
      ? { error_code: input.errorCode }
      : input.error !== undefined
        ? { error_code: errorCodeOf(input.error) ?? "failed" }
        : {}),
  }
}

/* -------------------------------------------------------------------------- */
/* 默认只读 SQLite 会话源                                                      */
/* -------------------------------------------------------------------------- */

function tableExists(db: Database, table: string): boolean {
  const row = db
    .query("select name from sqlite_master where type = 'table' and name = ?")
    .get(table) as { name?: unknown } | null | undefined
  return row !== null && row !== undefined && row.name === table
}

function parseJsonRecord(
  raw: unknown,
  onInvalid: () => void,
): Record<string, unknown> | undefined {
  if (typeof raw !== "string") {
    onInvalid()
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    onInvalid()
    return undefined
  }
  if (!isPlainRecord(parsed)) {
    onInvalid()
    return undefined
  }
  return parsed
}

function closeDatabase(db: Database, log: LogFn, userId: string): void {
  try {
    db.close()
  } catch (error) {
    log(CHECKPOINT_DB_CLOSE_FAILED_MESSAGE, {
      user_id: userId,
      error_code: errorCodeOf(error) ?? "close_failed",
    })
  }
}

function openReadonlyDatabase(dbPath: string): Database {
  const db = new Database(dbPath, { readonly: true })
  db.exec(`PRAGMA busy_timeout = ${CHECKPOINT_DB_BUSY_TIMEOUT_MS}`)
  return db
}

function sessionRefsFromRows(
  db: Database,
  query: CheckpointSessionQuery,
  actualUserId: string,
): readonly CheckpointSessionRef[] {
  if (!tableExists(db, "session")) return []
  let rows: unknown[]
  if (query.reason === "idle") {
    if (typeof query.sessionID !== "string" || query.sessionID.length === 0) return []
    rows = db
      .query("select id, project_id, title from session where id = ? limit 1")
      .all(query.sessionID)
  } else {
    if (
      typeof query.projectId !== "string" ||
      query.projectId.length === 0 ||
      !isSafePathSegment(query.projectId)
    ) {
      return []
    }
    rows = db
      .query(
        "select id, project_id, title from session where project_id = ? order by time_created desc, id desc",
      )
      .all(query.projectId)
  }
  const refs: CheckpointSessionRef[] = []
  for (const row of rows) {
    if (!isPlainRecord(row)) continue
    const sessionID = row["id"]
    if (typeof sessionID !== "string" || sessionID.length === 0) continue
    const rawProjectId = row["project_id"]
    const projectId =
      typeof rawProjectId === "string" && isSafePathSegment(rawProjectId)
        ? rawProjectId
        : null
    const rawTitle = row["title"]
    const title = typeof rawTitle === "string" && rawTitle.length > 0 ? rawTitle : undefined
    refs.push({
      sessionID,
      userId: actualUserId,
      projectId,
      ...(title !== undefined ? { title } : {}),
    })
  }
  return refs
}

/** 默认会话源：只读打开每用户 SQLite（缺库/缺表 ⇒ 空结果），绝不写库。 */
export function createSqliteCheckpointSessionSource(
  options: { readonly log?: LogFn } = {},
): CheckpointSessionSource {
  const log = options.log ?? defaultLog
  return {
    async listSessions(query): Promise<readonly CheckpointSessionRef[]> {
      if (!isSafePathSegment(query.userId)) return []
      const dataRootDir = dataRoot(query.env)
      if (query.reason === "idle") {
        if (typeof query.sessionID !== "string" || query.sessionID.length === 0) return []
        const tryReadUser = (userId: string): readonly CheckpointSessionRef[] => {
          if (!isSafePathSegment(userId)) return []
          const dbPath = userDatabasePath(dataRootDir, userId)
          if (!existsSync(dbPath)) return []
          let db: Database | undefined
          try {
            db = openReadonlyDatabase(dbPath)
            return sessionRefsFromRows(db, query, userId)
          } catch (error) {
            log(CHECKPOINT_DB_OPEN_FAILED_MESSAGE, {
              reason: "idle",
              user_id: userId,
              ...(query.projectId !== undefined && query.projectId !== null
                ? { project_id: query.projectId }
                : {}),
              ...(query.sessionID !== undefined ? { session_id: query.sessionID } : {}),
              error_code: errorCodeOf(error) ?? "db_open_failed",
            })
            return []
          } finally {
            if (db !== undefined) closeDatabase(db, log, userId)
          }
        }
        const hintUserId = query.userId
        const hinted = tryReadUser(hintUserId)
        if (hinted.length > 0) return hinted
        if (!existsSync(dataRootDir)) return []
        const entries = readdirSync(dataRootDir, { withFileTypes: true })
        const matches: CheckpointSessionRef[] = []
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          if (entry.name === hintUserId) continue
          if (!isSafePathSegment(entry.name)) continue
          for (const ref of tryReadUser(entry.name)) matches.push(ref)
        }
        if (matches.length > 1) {
          log(CHECKPOINT_SESSION_AMBIGUOUS_MESSAGE, {
            reason: "idle",
            ...(query.projectId !== undefined && query.projectId !== null
              ? { project_id: query.projectId }
              : {}),
            ...(query.sessionID !== undefined ? { session_id: query.sessionID } : {}),
            error_code: "ambiguous_session",
          })
          return []
        }
        return matches
      }

      const dbPath = userDatabasePath(dataRootDir, query.userId)
      if (!existsSync(dbPath)) return []
      const db = openReadonlyDatabase(dbPath)
      try {
        return sessionRefsFromRows(db, query, query.userId)
      } finally {
        closeDatabase(db, log, query.userId)
      }
    },

    async readMessages(ref, query): Promise<readonly CheckpointMessage[]> {
      if (!isSafePathSegment(ref.userId)) return []
      const dbPath = userDatabasePath(dataRoot(query.env), ref.userId)
      if (!existsSync(dbPath)) return []
      const db = openReadonlyDatabase(dbPath)
      try {
        if (!tableExists(db, "message")) return []
        const onInvalid = () => {
          log(CHECKPOINT_DB_ROW_SKIPPED_MESSAGE, {
            reason: query.reason,
            user_id: ref.userId,
            session_id: ref.sessionID,
            ...(ref.projectId !== null ? { project_id: ref.projectId } : {}),
            error_code: "invalid_json",
          })
        }
        const messageRows = db
          .query(
            "select id, data from message where session_id = ? order by time_created asc, id asc",
          )
          .all(ref.sessionID) as Array<Record<string, unknown>>

        const partsByMessage = new Map<string, string[]>()
        if (tableExists(db, "part")) {
          const partRows = db
            .query(
              "select message_id, data from part where session_id = ? order by time_created asc, id asc",
            )
            .all(ref.sessionID) as Array<Record<string, unknown>>
          for (const partRow of partRows) {
            const messageID = partRow["message_id"]
            if (typeof messageID !== "string") continue
            const partData = parseJsonRecord(partRow["data"], onInvalid)
            if (partData === undefined) continue
            const partType = partData["type"]
            const text = partData["text"]
            if (partType !== "text" || typeof text !== "string" || text.length === 0) continue
            const existing = partsByMessage.get(messageID)
            if (existing === undefined) partsByMessage.set(messageID, [text])
            else existing.push(text)
          }
        }

        const messages: CheckpointMessage[] = []
        for (const messageRow of messageRows) {
          const messageID = messageRow["id"]
          if (typeof messageID !== "string" || messageID.length === 0) continue
          const messageData = parseJsonRecord(messageRow["data"], onInvalid)
          if (messageData === undefined) continue
          const role =
            typeof messageData["role"] === "string" && messageData["role"].length > 0
              ? messageData["role"]
              : "unknown"
          const texts = partsByMessage.get(messageID) ?? []
          const text = texts.join("\n")
          if (text.length === 0) continue
          messages.push({ id: messageID, role, text })
        }
        return messages
      } finally {
        closeDatabase(db, log, ref.userId)
      }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* 生产模型候选提取（复用 `建调用模型` 单一 seam）                               */
/* -------------------------------------------------------------------------- */

const 提取候选结构 = Schema.Struct({
  action: Schema.optional(Schema.Literals(["create", "corroborate", "refine", "correct"])),
  kind: Schema.String,
  kind_reason: Schema.String,
  scope: Schema.String,
  title: Schema.String,
  body: Schema.String,
  confidence: Schema.Literals(["CONFIRMED", "INFERRED"]),
  applicable_when: Schema.String,
  not_applicable_when: Schema.String,
  target_entry_id: Schema.optional(Schema.String),
})

const 提取输出结构 = Schema.Struct({
  candidates: Schema.Array(提取候选结构),
})

const 提取系统提示 =
  "你是个人记忆检查点候选提取器。检查一段会话，只提取长期有效、可复用的通用方法或偏好；绝不提取具体案件事实、证据、业务数据、金额、号码、证件号、项目/案件专名或一次性结论。没有值得沉淀的内容时就返回空数组。"

const 提取要求 = `
只输出一个 JSON 对象，顶层键名逐字为 "candidates"，值为数组（无候选时 []）。每项键名逐字为 "action"、"kind"、"kind_reason"、"scope"、"title"、"body"、"confidence"、"applicable_when"、"not_applicable_when"、"target_entry_id"（可选），不要改名或加解释：
{"candidates":[{"action":"create","kind":"method","kind_reason":"类别依据（100 字内）","scope":"global","title":"标题（50 字内）","body":"正文（不含具体事实）","confidence":"INFERRED","applicable_when":"适用情形（100 字内）","not_applicable_when":"不适用情形（100 字内）"}]}
- action：只填 "create"（检查点只新增提议）。
- kind：iron_rule|conduct|persona|preference|habit|experience|procedure|knowledge|method。
- scope：通常填 "global"；若给了合法项目编号，可填 "project:<项目编号>"；不要编造其它作用域。
- confidence：用户明确确认时填 "CONFIRMED"，其余 "INFERRED"。
- source 不要输出（平台按会话自动补齐）；不要复述标题或正文原文到 kind_reason。`

function boundedPromptMessages(
  session: CheckpointSessionSnapshot,
): Array<{ 角色: string; 内容: string }> {
  const picked: Array<{ 角色: string; 内容: string }> = []
  let remainingChars = CHECKPOINT_PROMPT_MAX_CHARS
  for (
    let index = session.messages.length - 1;
    index >= 0 && picked.length < CHECKPOINT_PROMPT_MAX_MESSAGES && remainingChars > 0;
    index -= 1
  ) {
    const message = session.messages[index]
    if (message === undefined) continue
    const text = typeof message.text === "string" ? message.text : ""
    if (text.length === 0) continue
    const content =
      text.length > remainingChars ? text.slice(text.length - remainingChars) : text
    picked.push({ 角色: message.role, 内容: content })
    remainingChars -= content.length
  }
  picked.reverse()
  return picked
}

function buildExtractionUserPrompt(session: CheckpointSessionSnapshot): string {
  const 会话 = boundedPromptMessages(session)
  const payload: { 项目编号: string; 会话: Array<{ 角色: string; 内容: string }> } = {
    项目编号: session.projectId ?? "",
    会话,
  }
  let serialized = JSON.stringify(payload)
  while (serialized.length > CHECKPOINT_PROMPT_MAX_CHARS && payload.会话.length > 0) {
    const overflow = serialized.length - CHECKPOINT_PROMPT_MAX_CHARS
    if (payload.会话.length > 1) {
      payload.会话.shift()
    } else {
      const only = payload.会话[0]
      if (only === undefined || only.内容.length === 0) break
      only.内容 = only.内容.slice(Math.max(1, overflow))
    }
    serialized = JSON.stringify(payload)
  }
  return serialized
}

function sessionTranscriptText(session: CheckpointSessionSnapshot): string {
  return session.messages
    .map((message) => (typeof message.text === "string" ? message.text : ""))
    .filter((text) => text.length > 0)
    .join("\n")
}

function sessionHasDeterministicFacts(
  session: CheckpointSessionSnapshot,
  knownNames: readonly string[],
): boolean {
  const body = sessionTranscriptText(session)
  if (body.length === 0) return false
  return scanDeterministicFacts({ body, knownNames }).nonFact === "blocked"
}

function extractorLogFields(
  session: CheckpointSessionSnapshot,
  reason: CheckpointReason | undefined,
  errorCode: string,
): Record<string, unknown> {
  return {
    ...(reason !== undefined ? { reason } : {}),
    user_id: session.userId,
    ...(session.projectId !== null ? { project_id: session.projectId } : {}),
    session_id: session.sessionID,
    error_code: errorCode,
  }
}

function candidatesFromModelOutput(
  raw: unknown,
  session: CheckpointSessionSnapshot,
  log: LogFn,
  reason: CheckpointReason | undefined,
): readonly CheckpointCandidate[] {
  const invalid = (): readonly CheckpointCandidate[] => {
    log(
      CHECKPOINT_EXTRACT_INVALID_OUTPUT_MESSAGE,
      extractorLogFields(session, reason, "invalid_model_output"),
    )
    return []
  }
  let parsed: unknown = raw
  if (typeof raw === "string") {
    if (raw.length > CHECKPOINT_MODEL_OUTPUT_MAX_CHARS) return invalid()
    try {
      parsed = JSON.parse(raw)
    } catch {
      return invalid()
    }
  }
  if (!isPlainRecord(parsed)) return invalid()
  let serialized: string
  try {
    serialized = JSON.stringify(parsed)
  } catch {
    return invalid()
  }
  if (serialized.length > CHECKPOINT_MODEL_OUTPUT_MAX_CHARS) return invalid()
  const rawCandidates = parsed["candidates"]
  if (!Array.isArray(rawCandidates) || rawCandidates.length > CHECKPOINT_MAX_CANDIDATES) {
    return invalid()
  }
  const candidates: CheckpointCandidate[] = []
  const requiredStrings = [
    "kind",
    "kind_reason",
    "scope",
    "title",
    "body",
    "applicable_when",
    "not_applicable_when",
  ] as const
  for (const rawCandidate of rawCandidates) {
    if (!isPlainRecord(rawCandidate)) return invalid()
    for (const field of requiredStrings) {
      if (typeof rawCandidate[field] !== "string") return invalid()
    }
    const action = rawCandidate["action"]
    if (
      action !== undefined &&
      action !== "create" &&
      action !== "corroborate" &&
      action !== "refine" &&
      action !== "correct"
    ) {
      return invalid()
    }
    const confidence = rawCandidate["confidence"]
    if (confidence !== "CONFIRMED" && confidence !== "INFERRED") return invalid()
    const targetEntryID = rawCandidate["target_entry_id"]
    if (targetEntryID !== undefined && typeof targetEntryID !== "string") return invalid()
    candidates.push({
      action: action === undefined ? "create" : action,
      kind: rawCandidate["kind"],
      kind_reason: rawCandidate["kind_reason"],
      scope: rawCandidate["scope"],
      title: rawCandidate["title"],
      body: rawCandidate["body"],
      confidence,
      applicable_when: rawCandidate["applicable_when"],
      not_applicable_when: rawCandidate["not_applicable_when"],
      ...(targetEntryID !== undefined ? { target_entry_id: targetEntryID } : {}),
      source: { type: "conversation", ref: session.sessionID },
    })
  }
  return candidates
}

/**
 * 生产候选提取器：模型调用前先本地确定性扫描（命中即零模型调用、零写入），
 * 传给模型的转录按 `CHECKPOINT_PROMPT_MAX_MESSAGES / CHARS` 截断（只留最近内容），
 * 模型输出严格校验并限制大小；取消/超时后不再产生候选。
 */
export function createModelCandidateExtractor(
  source: PersonalMemoryModelFactory | CheckpointExtractorOptions,
  extra: { readonly log?: LogFn; readonly call?: CheckpointModelCall } = {},
): CheckpointCandidateExtractor {
  const options: CheckpointExtractorOptions =
    typeof source === "function" ? { modelFactory: source, ...extra } : { ...source, ...extra }
  const modelFactory = options.modelFactory
  const log = options.log ?? defaultLog
  const injectedCall = options.call
  return async ({ session, knownNames, signal, reason }) => {
    const aborted = (): boolean => signal?.aborted === true
    if (aborted()) return []
    if (sessionHasDeterministicFacts(session, knownNames)) {
      log(
        CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE,
        extractorLogFields(session, reason, "deterministic_fact"),
      )
      return []
    }
    let call = injectedCall
    if (call === undefined) {
      if (modelFactory === undefined) return []
      const model = await modelFactory()
      if (aborted()) return []
      if (model === undefined) return []
      call = 建调用模型(model, {
        结构: 提取输出结构,
        系统后缀: 提取要求,
      }) as CheckpointModelCall
    }
    if (aborted()) return []
    let raw: unknown
    try {
      raw = await call({
        系统: 提取系统提示,
        用户: buildExtractionUserPrompt(session),
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      if (aborted()) return []
      throw error
    }
    if (aborted()) return []
    return candidatesFromModelOutput(raw, session, log, reason)
  }
}

/* -------------------------------------------------------------------------- */
/* Worker                                                                     */
/* -------------------------------------------------------------------------- */

const WORKER_DEDUPE_STATES: readonly ProposalState[] = [
  "pending",
  "deferred",
  "rejected",
  "confirmed",
]

function defaultAuditOptions(
  userId: string,
  env: Record<string, string | undefined>,
  pgGetter?: () => KnownNamesPg | undefined,
): PersonalMemoryAuditOptions | undefined {
  const pg = pgGetter !== undefined ? pgGetter() : scenarioPg(env)
  if (pg === undefined) return undefined
  return {
    target: { execute: (query) => Promise.resolve().then(() => pg.execute(query)) },
    actor: { actorId: userId, actorName: "", actorPoliceNo: "" },
  }
}

function resolveIdleRefUserId(ref: CheckpointSessionRef): string | null {
  const raw = (ref as { readonly userId?: unknown }).userId
  if (typeof raw !== "string" || !isSafePathSegment(raw)) return null
  return raw
}

function resolveArchiveRefUserId(
  ref: CheckpointSessionRef,
  memberUserId: string,
): string | null {
  const raw = (ref as { readonly userId?: unknown }).userId
  if (raw === undefined) return memberUserId
  if (typeof raw !== "string" || !isSafePathSegment(raw)) return null
  if (raw !== memberUserId) return null
  return raw
}

function cursorOf(messages: readonly CheckpointMessage[]): {
  readonly count: number
  readonly lastUserMessageID: string | null
} {
  let lastUserMessageID: string | null = null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== "user") continue
    const id = (message as { readonly id?: unknown }).id
    lastUserMessageID = typeof id === "string" && id.length > 0 ? id : null
    break
  }
  return { count: messages.length, lastUserMessageID }
}

export function createCheckpointWorker(
  options: CheckpointWorkerOptions = {},
): CheckpointWorker {
  const env = options.env ?? process.env
  const fallbackRoot = options.root ?? workspaceRoot(env)
  const config = options.config ?? personalMemoryConfig(env)
  const log = options.log ?? defaultLog
  const source = options.sessionSource ?? createSqliteCheckpointSessionSource({ log })
  const extractor =
    options.extractCandidates ??
    (options.modelFactory !== undefined
      ? createModelCandidateExtractor(options.modelFactory, { log })
      : undefined)
  const judge = options.judge ?? createAiJudgeFromModel(options.modelFactory ?? (() => undefined))
  const sessionOptions = {
    ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
    ...(options.routing !== undefined ? { routing: options.routing } : {}),
    log,
  }
  const baseKnownNames = options.knownNames ?? []

  const processSession = async (
    ref: CheckpointSessionRef,
    projectId: string | null,
    query: CheckpointSessionQuery,
    activeExtractor: CheckpointCandidateExtractor,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    const aborted = (): boolean => signal?.aborted === true
    const root = query.root
    if (aborted()) return false
    if (!isSafePathSegment(ref.userId)) {
      log(
        CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
        fixedFields({ reason: query.reason, sessionID: ref.sessionID }),
      )
      return false
    }
    let messages: readonly CheckpointMessage[]
    try {
      messages = await source.readMessages(ref, query)
    } catch (error) {
      if (aborted()) return false
      log(
        CHECKPOINT_SESSION_READ_FAILED_MESSAGE,
        fixedFields({
          reason: query.reason,
          userId: ref.userId,
          projectId,
          sessionID: ref.sessionID,
          error,
        }),
      )
      return false
    }
    if (aborted()) return false
    if (!Array.isArray(messages) || messages.length === 0) return false

    const stateSessionOptions = { ...sessionOptions, userId: ref.userId }
    const state = await Effect.runPromise(
      readPersonalMemorySessionState(ref.sessionID, stateSessionOptions),
    )
    if (aborted()) return false
    // 连续 2 次拒绝后静默；上限已达也跳过提取（零副作用）。
    if (state.rejectStreak >= MAX_AI_REJECT_STREAK) return false
    if (state.proposeCalls >= config.proposeCallLimit) return false

    const cursor = cursorOf(messages)
    if (
      state.checkpointMessageCount === cursor.count &&
      state.checkpointLastMessageID === cursor.lastUserMessageID
    ) {
      return false
    }

    const snapshot: CheckpointSessionSnapshot = {
      sessionID: ref.sessionID,
      userId: ref.userId,
      projectId,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      messages,
    }
    const baseNames = [...baseKnownNames]
    const title = ref.title
    if (typeof title === "string" && title.trim().length > 0 && !Session.isDefaultTitle(title)) {
      if (!baseNames.includes(title)) baseNames.push(title)
    }
    let knownNames: readonly string[]
    try {
      knownNames = await Effect.runPromise(
        collectPersonalMemoryKnownNames({
          baseNames,
          sessionID: ref.sessionID,
          userId: ref.userId,
          projectId,
          ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
          ...(options.routing !== undefined ? { routing: options.routing } : {}),
          ...(options.pg !== undefined ? { pg: options.pg } : {}),
          env,
          log,
        }),
      )
    } catch (error) {
      if (aborted()) return false
      log(
        CHECKPOINT_SESSION_FAILED_MESSAGE,
        fixedFields({
          reason: query.reason,
          userId: ref.userId,
          projectId,
          sessionID: ref.sessionID,
          error,
        }),
      )
      return false
    }
    if (aborted()) return false

    if (sessionHasDeterministicFacts(snapshot, knownNames)) {
      log(
        CHECKPOINT_DETERMINISTIC_FACT_BLOCKED_MESSAGE,
        fixedFields({
          reason: query.reason,
          userId: ref.userId,
          projectId,
          sessionID: ref.sessionID,
          errorCode: "deterministic_fact",
        }),
      )
      return false
    }

    let candidates: readonly CheckpointCandidate[]
    try {
      const extracted = await activeExtractor({
        session: snapshot,
        knownNames,
        config,
        ...(signal !== undefined ? { signal } : {}),
        reason: query.reason,
      })
      candidates = Array.isArray(extracted) ? extracted : []
    } catch (error) {
      if (aborted()) return false
      log(
        CHECKPOINT_EXTRACT_FAILED_MESSAGE,
        fixedFields({
          reason: query.reason,
          userId: ref.userId,
          projectId,
          sessionID: ref.sessionID,
          error,
        }),
      )
      return false
    }
    if (aborted()) return false

    const advanceCursor = async (): Promise<void> => {
      if (aborted()) return
      await Effect.runPromise(
        updatePersonalMemorySessionState(
          ref.sessionID,
          (current) => ({
            ...current,
            checkpointMessageCount: cursor.count,
            checkpointLastMessageID: cursor.lastUserMessageID,
          }),
          stateSessionOptions,
        ),
      )
    }

    if (candidates.length === 0) {
      await advanceCursor()
      return false
    }

    const lastMessage = messages[messages.length - 1]
    const messageID =
      lastMessage !== undefined &&
      typeof lastMessage.id === "string" &&
      lastMessage.id.length > 0
        ? lastMessage.id
        : null
    const audit = options.audit ?? defaultAuditOptions(ref.userId, env, options.pg)

    let createdAny = false
    for (const rawCandidate of candidates) {
      if (aborted()) break
      if (!isPlainRecord(rawCandidate)) continue
      const candidate = rawCandidate
      const inputCandidate: Record<string, unknown> = {
        ...candidate,
        ...(candidate["action"] === undefined ? { action: "create" } : {}),
        ...(candidate["source"] === undefined || candidate["source"] === null
          ? { source: { type: "conversation", ref: ref.sessionID } }
          : {}),
      }
      try {
        const result = await runProposeFlow({
          root,
          userId: ref.userId,
          sessionID: ref.sessionID,
          messageID,
          projectId,
          input: inputCandidate,
          env,
          config,
          ...(options.deps !== undefined ? { deps: options.deps } : {}),
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
          ...(options.routing !== undefined ? { routing: options.routing } : {}),
          log,
          preApproved: false,
          dedupeStates: WORKER_DEDUPE_STATES,
          validateBeforeCount: true,
          isCancelled: aborted,
          ...(signal !== undefined ? { signal } : {}),
          loadGateContext: async () => ({ knownNames, judge }),
          loadAudit: async () => audit,
        })
        if (result.kind === "created") {
          createdAny = true
          continue
        }
        if (result.kind === "limit_reached") break
      } catch (error) {
        if (aborted()) break
        log(
          CHECKPOINT_PROPOSE_FAILED_MESSAGE,
          fixedFields({
            reason: query.reason,
            userId: ref.userId,
            projectId,
            sessionID: ref.sessionID,
            error,
          }),
        )
      }
    }
    await advanceCursor()
    return createdAny
  }

  return (input: CheckpointWorkerInput, runtime?: CheckpointWorkerRuntime) => {
    const signal = runtime?.signal
    return Effect.promise(async () => {
      if (extractor === undefined || signal?.aborted === true) return "noop"
      const activeExtractor = extractor
      const aborted = (): boolean => signal?.aborted === true
      const root = input.root ?? fallbackRoot
      try {
        if (input.reason === "idle") {
          const userId = input.userId
          const sessionID = input.sessionID
          if (
            typeof userId !== "string" ||
            !isSafePathSegment(userId) ||
            typeof sessionID !== "string" ||
            sessionID.length === 0
          ) {
            return "noop"
          }
          const projectId = input.projectId ?? null
          const query: CheckpointSessionQuery = {
            reason: "idle",
            root,
            env,
            userId,
            sessionID,
            projectId,
          }
          let refs: readonly CheckpointSessionRef[]
          try {
            refs = await source.listSessions(query)
          } catch (error) {
            if (aborted()) return "noop"
            log(
              CHECKPOINT_SESSION_SOURCE_FAILED_MESSAGE,
              fixedFields({
                reason: "idle",
                userId,
                projectId,
                sessionID,
                error,
              }),
            )
            return "noop"
          }
          if (aborted()) return "noop"
          let proposed = false
          for (const ref of refs) {
            if (aborted()) break
            if (ref.sessionID !== sessionID) continue
            const resolvedUserId = resolveIdleRefUserId(ref)
            if (resolvedUserId === null) {
              log(
                CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
                fixedFields({ reason: "idle", projectId, sessionID }),
              )
              continue
            }
            const hasRefProject = ref.projectId !== null && ref.projectId !== undefined
            // Idle 分支以会话记录里的 project_id 为准（目录推导的 input.projectId 只是提示）。
            const effectiveProjectId = hasRefProject ? ref.projectId : projectId
            if (effectiveProjectId !== null && !isSafePathSegment(effectiveProjectId)) {
              log(
                CHECKPOINT_PROJECT_MISMATCH_MESSAGE,
                fixedFields({
                  reason: "idle",
                  userId: resolvedUserId,
                  projectId: effectiveProjectId,
                  sessionID,
                  errorCode: "project_mismatch",
                }),
              )
              continue
            }
            const effectiveRef: CheckpointSessionRef = {
              ...ref,
              userId: resolvedUserId,
              projectId: effectiveProjectId,
            }
            try {
              if (
                await processSession(
                  effectiveRef,
                  effectiveProjectId,
                  { ...query, projectId: effectiveProjectId },
                  activeExtractor,
                  signal,
                )
              ) {
                proposed = true
              }
            } catch (error) {
              if (aborted()) break
              log(
                CHECKPOINT_SESSION_FAILED_MESSAGE,
                fixedFields({
                  reason: "idle",
                  userId: resolvedUserId,
                  projectId: effectiveProjectId,
                  sessionID: effectiveRef.sessionID,
                  error,
                }),
              )
            }
          }
          return proposed ? "proposed" : "noop"
        }

        // archive 分支：按 projectId + members 扫描各成员的项目会话；单成员/单会话失败隔离。
        const projectId = input.projectId
        if (
          typeof projectId !== "string" ||
          projectId.length === 0 ||
          !isSafePathSegment(projectId)
        ) {
          return "noop"
        }
        const members = Array.isArray(input.members) ? input.members : []
        let proposed = false
        for (const member of members) {
          if (aborted()) break
          const userId = typeof member?.userId === "string" ? member.userId : ""
          if (!isSafePathSegment(userId)) {
            log(
              CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
              fixedFields({ reason: "archive", projectId }),
            )
            continue
          }
          const query: CheckpointSessionQuery = {
            reason: "archive",
            root,
            env,
            userId,
            projectId,
          }
          let refs: readonly CheckpointSessionRef[]
          try {
            refs = await source.listSessions(query)
          } catch (error) {
            if (aborted()) break
            log(
              CHECKPOINT_SESSION_SOURCE_FAILED_MESSAGE,
              fixedFields({
                reason: "archive",
                userId,
                projectId,
                error,
              }),
            )
            continue
          }
          if (aborted()) break
          for (const ref of refs) {
            if (aborted()) break
            const resolvedUserId = resolveArchiveRefUserId(ref, userId)
            if (resolvedUserId === null) {
              log(
                CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
                fixedFields({ reason: "archive", userId, projectId, sessionID: ref.sessionID }),
              )
              continue
            }
            if (ref.projectId !== projectId) {
              log(
                CHECKPOINT_PROJECT_MISMATCH_MESSAGE,
                fixedFields({
                  reason: "archive",
                  userId: resolvedUserId,
                  projectId,
                  sessionID: ref.sessionID,
                  errorCode: "project_mismatch",
                }),
              )
              continue
            }
            const effectiveRef: CheckpointSessionRef = {
              ...ref,
              userId: resolvedUserId,
              projectId,
            }
            try {
              if (await processSession(effectiveRef, projectId, query, activeExtractor, signal)) {
                proposed = true
              }
            } catch (error) {
              if (aborted()) break
              log(
                CHECKPOINT_SESSION_FAILED_MESSAGE,
                fixedFields({
                  reason: "archive",
                  userId: resolvedUserId,
                  projectId,
                  sessionID: effectiveRef.sessionID,
                  error,
                }),
              )
            }
          }
        }
        return proposed ? "proposed" : "noop"
      } catch (error) {
        if (aborted()) return "noop"
        log(
          CHECKPOINT_WORKER_FAILED_MESSAGE,
          fixedFields({
            reason: input.reason,
            userId: input.userId,
            projectId: input.projectId ?? null,
            sessionID: input.sessionID,
            error,
          }),
        )
        return "noop"
      }
    })
  }
}

export type { CheckpointWorker, CheckpointWorkerInput } from "./triggers"
