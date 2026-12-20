/**
 * 027 · 后台检查点真实 worker（Idle / 归档前，T014b）。
 *
 * - 只读扫描会话内容（默认从每用户只读 SQLite；测试可注入 `CheckpointSessionSource`）；
 * - 候选提取与 judge 均可注入确定性桩；生产路径复用 `resolveModel("task")` + `Provider.Service`
 *   的模型工厂，模型/服务/凭证缺失一律安全 noop，不抛错、不重试；
 * - 每个候选走与 `memory_propose` 同一共享流程（`propose-flow.ts`）：确定性事实闸优先 →
 *   judge fail-closed → 字段校验 → `_inbox/` + 审计 → 卡片公式；
 * - 后台口径：`preApproved=false`，fingerprint 去重覆盖 pending/deferred/rejected/confirmed；
 *   会话 `rejectStreak >= 2` 时静默（不提取、不写文件）；`proposeCalls` 达上限时跳过提取；
 * - 永不向会话追加消息、永不写会话消息历史、永不置真 `rememberActive`；日志只含固定字段
 *   （reason / project_id / session_id / user_id / error_code），绝不记正文、标题、来源、query。
 */

import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { Effect, Schema } from "effect"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { dataRoot, userDatabasePath } from "@opencode-ai/core/database/router"
import { Session } from "@/session/session"
import { 建调用模型 } from "@/server/openhive/case-extract-ai"
import type { PersonalMemoryAuditOptions } from "./audit-adapter"
import { personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { createAiJudgeFromModel } from "./judge-ai"
import type { PersonalMemoryModelFactory } from "./model"
import { isSafePathSegment } from "./paths"
import { isPlainRecord } from "./proposal-store"
import { runProposeFlow } from "./propose-flow"
import { MAX_AI_REJECT_STREAK } from "./propose-policy"
import { scenarioPg } from "./scenario"
import {
  readPersonalMemorySessionState,
  type SessionStateStore,
} from "./session-state"
import { errorCodeOf, type LogFn, type StorageDeps } from "./storage"
import type { PersonalMemoryJudge, ProposalState } from "./types"
import type { CheckpointReason, CheckpointWorker, CheckpointWorkerInput } from "./triggers"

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
}

export type CheckpointCandidateExtractor = (
  input: CheckpointCandidateExtractionInput,
) =>
  | readonly CheckpointCandidate[]
  | Promise<readonly CheckpointCandidate[]>

export interface CheckpointWorkerOptions {
  readonly env?: Record<string, string | undefined>
  /** 未在输入里给出 root 时的回落路径（默认 `workspaceRoot(env)`）。 */
  readonly root?: string
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly log?: LogFn
  readonly sessions?: SessionStateStore
  readonly audit?: PersonalMemoryAuditOptions
  readonly judge?: PersonalMemoryJudge
  /** 生产模型工厂（`resolveTaskModelFactory()`）；省略且未注入提取器 ⇒ 安全 noop。 */
  readonly modelFactory?: PersonalMemoryModelFactory
  /** 确定性测试桩：直接提供候选，不调真实模型。 */
  readonly extractCandidates?: CheckpointCandidateExtractor
  /** 确定性测试桩：会话数据源；省略时读每用户只读 SQLite。 */
  readonly sessionSource?: CheckpointSessionSource
  readonly knownNames?: readonly string[]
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
  if (typeof raw !== "string") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    onInvalid()
    return undefined
  }
  return isPlainRecord(parsed) ? parsed : undefined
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

/** 默认会话源：只读打开每用户 SQLite（缺库/缺表 ⇒ 空结果），绝不写库。 */
export function createSqliteCheckpointSessionSource(
  options: { readonly log?: LogFn } = {},
): CheckpointSessionSource {
  const log = options.log ?? defaultLog
  return {
    async listSessions(query): Promise<readonly CheckpointSessionRef[]> {
      if (!isSafePathSegment(query.userId)) return []
      const dbPath = userDatabasePath(dataRoot(query.env), query.userId)
      if (!existsSync(dbPath)) return []
      const db = new Database(dbPath, { readonly: true })
      try {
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
            userId: query.userId,
            projectId,
            ...(title !== undefined ? { title } : {}),
          })
        }
        return refs
      } finally {
        closeDatabase(db, log, query.userId)
      }
    },

    async readMessages(ref, query): Promise<readonly CheckpointMessage[]> {
      if (!isSafePathSegment(ref.userId)) return []
      const dbPath = userDatabasePath(dataRoot(query.env), ref.userId)
      if (!existsSync(dbPath)) return []
      const db = new Database(dbPath, { readonly: true })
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

function buildExtractionUserPrompt(session: CheckpointSessionSnapshot): string {
  return JSON.stringify({
    项目编号: session.projectId ?? "",
    会话: session.messages.map((message) => ({
      角色: message.role,
      内容: message.text,
    })),
  })
}

function createModelCandidateExtractor(
  modelFactory: PersonalMemoryModelFactory,
): CheckpointCandidateExtractor {
  return async ({ session }) => {
    const model = await modelFactory()
    if (model === undefined) return []
    const call = 建调用模型(model, { 结构: 提取输出结构, 系统后缀: 提取要求 })
    const raw = await call({
      系统: 提取系统提示,
      用户: buildExtractionUserPrompt(session),
    })
    const candidates = Array.isArray(raw.candidates) ? raw.candidates : []
    return candidates.map((candidate) => ({
      action: candidate.action ?? "create",
      kind: candidate.kind,
      kind_reason: candidate.kind_reason,
      scope: candidate.scope,
      title: candidate.title,
      body: candidate.body,
      confidence: candidate.confidence,
      applicable_when: candidate.applicable_when,
      not_applicable_when: candidate.not_applicable_when,
      ...(candidate.target_entry_id !== undefined
        ? { target_entry_id: candidate.target_entry_id }
        : {}),
      source: { type: "conversation", ref: session.sessionID },
    }))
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
): PersonalMemoryAuditOptions | undefined {
  const pg = scenarioPg(env)
  if (pg === undefined) return undefined
  return {
    target: { execute: (query) => Promise.resolve().then(() => pg.execute(query)) },
    actor: { actorId: userId, actorName: "", actorPoliceNo: "" },
  }
}

function resolveRefUserId(ref: CheckpointSessionRef, fallback: string): string | null {
  const raw = (ref as { readonly userId?: unknown }).userId
  if (raw === undefined) return fallback
  if (typeof raw !== "string" || !isSafePathSegment(raw)) return null
  if (raw !== fallback) return null
  return raw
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
      ? createModelCandidateExtractor(options.modelFactory)
      : undefined)
  const judge = options.judge ?? createAiJudgeFromModel(options.modelFactory ?? (() => undefined))
  const sessionOptions = {
    ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
    log,
  }
  const baseKnownNames = options.knownNames ?? []

  const processSession = async (
    ref: CheckpointSessionRef,
    projectId: string | null,
    query: CheckpointSessionQuery,
    activeExtractor: CheckpointCandidateExtractor,
  ): Promise<boolean> => {
    const root = query.root
    if (!isSafePathSegment(ref.userId)) {
      log(CHECKPOINT_UNSAFE_MEMBER_MESSAGE, fixedFields({ reason: query.reason, sessionID: ref.sessionID }))
      return false
    }
    let messages: readonly CheckpointMessage[]
    try {
      messages = await source.readMessages(ref, query)
    } catch (error) {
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
    if (!Array.isArray(messages) || messages.length === 0) return false

    const state = await Effect.runPromise(
      readPersonalMemorySessionState(ref.sessionID, sessionOptions),
    )
    // 连续 2 次拒绝后静默；上限已达也跳过提取（零副作用）。
    if (state.rejectStreak >= MAX_AI_REJECT_STREAK) return false
    if (state.proposeCalls >= config.proposeCallLimit) return false

    const snapshot: CheckpointSessionSnapshot = {
      sessionID: ref.sessionID,
      userId: ref.userId,
      projectId,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      messages,
    }
    const knownNames = [...baseKnownNames]
    const title = ref.title
    if (typeof title === "string" && title.trim().length > 0 && !Session.isDefaultTitle(title)) {
      if (!knownNames.includes(title)) knownNames.push(title)
    }

    let candidates: readonly CheckpointCandidate[]
    try {
      const extracted = await activeExtractor({ session: snapshot, knownNames, config })
      candidates = Array.isArray(extracted) ? extracted : []
    } catch (error) {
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
    if (candidates.length === 0) return false

    const lastMessage = messages[messages.length - 1]
    const messageID =
      lastMessage !== undefined &&
      typeof lastMessage.id === "string" &&
      lastMessage.id.length > 0
        ? lastMessage.id
        : null
    const audit = options.audit ?? defaultAuditOptions(ref.userId, env)

    let createdAny = false
    for (const rawCandidate of candidates) {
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
          log,
          preApproved: false,
          dedupeStates: WORKER_DEDUPE_STATES,
          loadGateContext: async () => ({ knownNames, judge }),
          loadAudit: async () => audit,
        })
        if (result.kind === "created") {
          createdAny = true
          continue
        }
        if (result.kind === "limit_reached") break
      } catch (error) {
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
    return createdAny
  }

  return (input: CheckpointWorkerInput) =>
    Effect.promise(async () => {
      if (extractor === undefined) return "noop"
      const activeExtractor = extractor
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
          let proposed = false
          for (const ref of refs) {
            if (ref.sessionID !== sessionID) continue
            const resolvedUserId = resolveRefUserId(ref, userId)
            if (resolvedUserId === null) {
              log(
                CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
                fixedFields({ reason: "idle", projectId, sessionID }),
              )
              continue
            }
            const effectiveRef: CheckpointSessionRef =
              ref.userId === resolvedUserId ? ref : { ...ref, userId: resolvedUserId }
            try {
              if (await processSession(effectiveRef, input.projectId ?? effectiveRef.projectId ?? null, query, activeExtractor)) {
                proposed = true
              }
            } catch (error) {
              log(
                CHECKPOINT_SESSION_FAILED_MESSAGE,
                fixedFields({
                  reason: "idle",
                  userId: resolvedUserId,
                  projectId: input.projectId ?? effectiveRef.projectId ?? null,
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
          for (const ref of refs) {
            const resolvedUserId = resolveRefUserId(ref, userId)
            if (resolvedUserId === null) {
              log(
                CHECKPOINT_UNSAFE_MEMBER_MESSAGE,
                fixedFields({ reason: "archive", userId, projectId, sessionID: ref.sessionID }),
              )
              continue
            }
            const effectiveRef: CheckpointSessionRef =
              ref.userId === resolvedUserId ? ref : { ...ref, userId: resolvedUserId }
            try {
              if (await processSession(effectiveRef, projectId, query, activeExtractor)) {
                proposed = true
              }
            } catch (error) {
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

export type { CheckpointWorker, CheckpointWorkerInput } from "./triggers"
