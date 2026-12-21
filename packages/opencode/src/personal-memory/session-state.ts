/**
 * 027 · 会话级 / 消息级个人记忆元数据单一出处（C-META-1）。
 *
 * - 会话级：`session.metadata["oh_personal_memory"]`，经 `Session.Service.setMetadata`
 *   读-合并-写（保留其它键），并维护进程内同构镜像护栏：客户端可写该列，镜像合并取较大值
 *   防止整列覆写清零计数（护栏，不是安全边界）。
 * - 消息级：`assistant.info.metadata["oh_personal_memory"].applyHints`，只保存
 *   `entryId/kind/title/shown/at` 快照，不含正文，不回流模型。
 * - 所有读写失败只记固定字段日志（`session_id / error_code`，绝不含正文/标题/来源）并 fail-open。
 */

import { DatabaseConnectionRouting } from "@opencode-ai/core/database/connection-routing"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { User } from "@opencode-ai/core/user"
import { Cause, Effect, Exit, Option } from "effect"
import { Session } from "@/session/session"
import type { SessionID } from "@/session/schema"
import { errorCodeOf, type LogFn } from "./storage"

/** 会话与消息共用的元数据命名空间键（C-META-1）。 */
export const PERSONAL_MEMORY_METADATA_KEY = "oh_personal_memory" as const
export const PERSONAL_MEMORY_MESSAGE_METADATA_KEY = PERSONAL_MEMORY_METADATA_KEY

export const SESSION_STATE_READ_FAILED_MESSAGE = "[personal-memory] 会话状态读取失败"
export const SESSION_STATE_WRITE_FAILED_MESSAGE = "[personal-memory] 会话状态写入失败"

export interface PersonalMemorySearchCache {
  readonly query: string
  readonly kind?: string
  readonly scope?: string
  readonly indexVersion: number
  readonly ids: readonly string[]
  readonly chars: number
}

export interface PersonalMemoryGetCache {
  readonly id: string
  readonly updatedAt: string
  readonly indexVersion: number
  readonly chars: number
}

/** C-META-1 会话级字段全量（无 `firstRememberExplained`）。 */
export interface PersonalMemorySessionState {
  readonly searchBudgetChars: number
  readonly lastSearchCache: PersonalMemorySearchCache | null
  readonly lastGetCache: PersonalMemoryGetCache | null
  readonly proposeCalls: number
  readonly cardsShown: number
  readonly rejectStreak: number
  readonly rememberActive: boolean
  readonly turnCount: number
  readonly lastCheckpointTurn: number
  readonly applyHintsShown: number
  readonly applyHintByEntry: Readonly<Record<string, string>>
  /** 后台检查点上次成功处理到的消息数（宽容读，旧元数据缺失按 0）。 */
  readonly checkpointMessageCount: number
  /** 后台检查点上次处理到的最后一条用户消息 id（无用户消息时为 null）。 */
  readonly checkpointLastMessageID: string | null
}

/** C-META-1 消息级 applyHints 单项。 */
export interface PersonalMemoryApplyHintRecord {
  readonly entryId: string
  readonly kind: string
  readonly title: string
  readonly shown: boolean
  readonly at: number
}

export interface PersonalMemoryMessageMetadata {
  readonly applyHints: readonly PersonalMemoryApplyHintRecord[]
}

export function defaultPersonalMemorySessionState(): PersonalMemorySessionState {
  return {
    searchBudgetChars: 0,
    lastSearchCache: null,
    lastGetCache: null,
    proposeCalls: 0,
    cardsShown: 0,
    rejectStreak: 0,
    rememberActive: false,
    turnCount: 0,
    lastCheckpointTurn: 0,
    applyHintsShown: 0,
    applyHintByEntry: {},
    checkpointMessageCount: 0,
    checkpointLastMessageID: null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function countOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function parseSearchCache(value: unknown): PersonalMemorySearchCache | null {
  if (!isRecord(value)) return null
  const query = value["query"]
  const indexVersion = value["indexVersion"]
  const ids = value["ids"]
  const chars = value["chars"]
  if (typeof query !== "string") return null
  if (typeof indexVersion !== "number" || !Number.isFinite(indexVersion)) return null
  if (!Array.isArray(ids)) return null
  if (typeof chars !== "number" || !Number.isFinite(chars)) return null
  const kind = nonEmptyString(value["kind"])
  const scope = nonEmptyString(value["scope"])
  return {
    query,
    ...(kind !== undefined ? { kind } : {}),
    ...(scope !== undefined ? { scope } : {}),
    indexVersion,
    ids: ids.filter((id): id is string => typeof id === "string"),
    chars,
  }
}

function parseGetCache(value: unknown): PersonalMemoryGetCache | null {
  if (!isRecord(value)) return null
  const id = value["id"]
  const updatedAt = value["updatedAt"]
  const indexVersion = value["indexVersion"]
  const chars = value["chars"]
  if (typeof id !== "string" || id.length === 0) return null
  if (typeof updatedAt !== "string") return null
  if (typeof indexVersion !== "number" || !Number.isFinite(indexVersion)) return null
  if (typeof chars !== "number" || !Number.isFinite(chars)) return null
  return { id, updatedAt, indexVersion, chars }
}

function parseApplyHintByEntry(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const result: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") result[key] = raw
  }
  return result
}

/** 解析会话元数据里的 `oh_personal_memory` 区块（缺失/畸形字段按默认值处理）。 */
export function parsePersonalMemorySessionState(block: unknown): PersonalMemorySessionState {
  if (!isRecord(block)) return defaultPersonalMemorySessionState()
  return {
    searchBudgetChars: countOf(block["searchBudgetChars"]),
    lastSearchCache: parseSearchCache(block["lastSearchCache"]),
    lastGetCache: parseGetCache(block["lastGetCache"]),
    proposeCalls: countOf(block["proposeCalls"]),
    cardsShown: countOf(block["cardsShown"]),
    rejectStreak: countOf(block["rejectStreak"]),
    rememberActive: block["rememberActive"] === true,
    turnCount: countOf(block["turnCount"]),
    lastCheckpointTurn: countOf(block["lastCheckpointTurn"]),
    applyHintsShown: countOf(block["applyHintsShown"]),
    applyHintByEntry: parseApplyHintByEntry(block["applyHintByEntry"]),
    checkpointMessageCount: countOf(block["checkpointMessageCount"]),
    checkpointLastMessageID: nonEmptyString(block["checkpointLastMessageID"]) ?? null,
  }
}

export interface SessionMetadataRead {
  /** 会话元数据里是否存在 `oh_personal_memory` 对象块。 */
  readonly present: boolean
  readonly state: PersonalMemorySessionState
}

/** 从整列 `session.metadata` 读出本命名空间状态与「区块是否存在」。 */
export function readPersonalMemorySessionMetadata(metadata: unknown): SessionMetadataRead {
  if (!isRecord(metadata)) return { present: false, state: defaultPersonalMemorySessionState() }
  const block = metadata[PERSONAL_MEMORY_METADATA_KEY]
  if (!isRecord(block)) return { present: false, state: defaultPersonalMemorySessionState() }
  return { present: true, state: parsePersonalMemorySessionState(block) }
}

function mergeDates(
  mirror: Readonly<Record<string, string>> | undefined,
  persisted: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = { ...(mirror ?? {}) }
  for (const [entryId, date] of Object.entries(persisted)) {
    const previous = result[entryId]
    if (previous === undefined || date > previous) result[entryId] = date
  }
  return result
}

/**
 * 元数据与进程内镜像合并护栏：
 * - 计数类取较大值（`searchBudgetChars / proposeCalls / cardsShown / rejectStreak / turnCount / applyHintsShown`）；
 * - `rememberActive` 以最近一次写入的元数据为准（非计数）；元数据无区块时回落镜像；
 * - 缓存（`lastSearchCache / lastGetCache`）优先元数据非空值；
 * - `applyHintByEntry` 取并集（同 id 取较晚日期）。
 */
export function mergePersonalMemorySessionStates(
  persisted: PersonalMemorySessionState,
  mirror: PersonalMemorySessionState | undefined,
  options: { readonly persistedPresent?: boolean } = {},
): PersonalMemorySessionState {
  const max = (field: keyof Pick<
    PersonalMemorySessionState,
    "searchBudgetChars" | "proposeCalls" | "cardsShown" | "rejectStreak" | "turnCount" | "lastCheckpointTurn" | "applyHintsShown" | "checkpointMessageCount"
  >) => Math.max(persisted[field], mirror?.[field] ?? 0)
  const persistedPresent = options.persistedPresent ?? true
  const mirrorCount = mirror?.checkpointMessageCount ?? 0
  const checkpointLastMessageID =
    persisted.checkpointMessageCount > mirrorCount
      ? persisted.checkpointLastMessageID
      : usableCheckpointCursor(mirror?.checkpointLastMessageID, mirrorCount)
        ? (mirror?.checkpointLastMessageID ?? null)
        : persisted.checkpointLastMessageID
  return {
    searchBudgetChars: max("searchBudgetChars"),
    lastSearchCache: persisted.lastSearchCache ?? mirror?.lastSearchCache ?? null,
    lastGetCache: persisted.lastGetCache ?? mirror?.lastGetCache ?? null,
    proposeCalls: max("proposeCalls"),
    cardsShown: max("cardsShown"),
    rejectStreak: max("rejectStreak"),
    rememberActive: persistedPresent ? persisted.rememberActive : (mirror?.rememberActive ?? false),
    turnCount: max("turnCount"),
    lastCheckpointTurn: max("lastCheckpointTurn"),
    applyHintsShown: max("applyHintsShown"),
    applyHintByEntry: mergeDates(mirror?.applyHintByEntry, persisted.applyHintByEntry),
    checkpointMessageCount: max("checkpointMessageCount"),
    checkpointLastMessageID,
  }
}

function usableCheckpointCursor(value: unknown, count: number): boolean {
  return count > 0 && typeof value === "string" && value.length > 0
}

/** 转换为可写回 `session.metadata` 的纯 JSON 对象。 */
export function serializePersonalMemorySessionState(state: PersonalMemorySessionState): Record<string, unknown> {
  return {
    searchBudgetChars: state.searchBudgetChars,
    lastSearchCache:
      state.lastSearchCache === null
        ? null
        : {
            query: state.lastSearchCache.query,
            ...(state.lastSearchCache.kind !== undefined ? { kind: state.lastSearchCache.kind } : {}),
            ...(state.lastSearchCache.scope !== undefined ? { scope: state.lastSearchCache.scope } : {}),
            indexVersion: state.lastSearchCache.indexVersion,
            ids: [...state.lastSearchCache.ids],
            chars: state.lastSearchCache.chars,
          },
    lastGetCache:
      state.lastGetCache === null
        ? null
        : {
            id: state.lastGetCache.id,
            updatedAt: state.lastGetCache.updatedAt,
            indexVersion: state.lastGetCache.indexVersion,
            chars: state.lastGetCache.chars,
          },
    proposeCalls: state.proposeCalls,
    cardsShown: state.cardsShown,
    rejectStreak: state.rejectStreak,
    rememberActive: state.rememberActive,
    turnCount: state.turnCount,
    lastCheckpointTurn: state.lastCheckpointTurn,
    applyHintsShown: state.applyHintsShown,
    applyHintByEntry: { ...state.applyHintByEntry },
    checkpointMessageCount: state.checkpointMessageCount,
    checkpointLastMessageID: state.checkpointLastMessageID,
  }
}

const mirrorStates = new Map<string, PersonalMemorySessionState>()
const sessionStateMutex = KeyedMutex.makeUnsafe<string>()

/** 读取进程内镜像（护栏 / 测试隔离）。 */
export function getPersonalMemorySessionMirror(sessionID: string): PersonalMemorySessionState | undefined {
  return mirrorStates.get(sessionID)
}

/** 直接设置进程内镜像（供后台检查点等无 Session 服务的调用点）。 */
export function setPersonalMemorySessionMirror(sessionID: string, state: PersonalMemorySessionState): void {
  mirrorStates.set(sessionID, parsePersonalMemorySessionState(serializePersonalMemorySessionState(state)))
}

/** 清空镜像；传 sessionID 只清该会话。 */
export function clearPersonalMemorySessionMirror(sessionID?: string): void {
  if (sessionID === undefined) mirrorStates.clear()
  else mirrorStates.delete(sessionID)
}

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

export type SessionStateStore = Pick<Session.Interface, "get" | "setMetadata">

export interface SessionStateOptions {
  readonly log?: LogFn
  /** 测试 / 调用方显式传入的 Session 服务；省略时从 Effect 上下文取 `Session.Service`。 */
  readonly sessions?: SessionStateStore
  /** 后台 worker 的会话归属用户；提供后 Session 查询 fiber 带 `User.Service` 以便按用户路由 DB。 */
  readonly userId?: string
  /** 构造期捕获的取连接钩子；与 `userId` 同源注入，确保 Session 查询真正路由到该用户库。 */
  readonly routing?: DatabaseConnectionRouting.Interface
}

const resolveSessions = (options: SessionStateOptions): Effect.Effect<SessionStateStore | undefined> => {
  if (options.sessions !== undefined) return Effect.succeed(options.sessions)
  return Effect.serviceOption(Session.Service).pipe(
    Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
  )
}

function logFailure(log: LogFn, message: string, sessionID: string, errorCode: string): void {
  log(message, { session_id: sessionID, error_code: errorCode })
}

/**
 * 为 Session 查询补上用户路由上下文（缺 userId 时保持原行为；无 Hook 时由数据库层回退）。
 * 供本模块与 `known-names.ts` 共用，避免两处各自拼一套 `User.Service`（`#002-06`）。
 */
export function withSessionRouting<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: Pick<SessionStateOptions, "userId" | "routing">,
): Effect.Effect<A, E, R> {
  const userId = options.userId
  if (typeof userId !== "string" || !User.isSafePathSegment(userId)) return effect
  const withUser = Effect.provideService(effect, User.Service, {
    id: userId,
    policeNo: "",
    name: "",
    isAdmin: false,
  })
  return options.routing === undefined
    ? withUser
    : Effect.provideService(withUser, DatabaseConnectionRouting.Hook, options.routing)
}

/**
 * 读取会话状态（元数据 + 镜像护栏合并）。会话不存在或读取失败 ⇒ 记固定日志并回落镜像/默认值，
 * 绝不抛出、不阻塞会话。
 */
export const readPersonalMemorySessionState = (
  sessionID: SessionID | string,
  options: SessionStateOptions = {},
): Effect.Effect<PersonalMemorySessionState> =>
  withSessionRouting(Effect.gen(function* () {
    const key = String(sessionID)
    const log = options.log ?? defaultLog
    const mirrored = mirrorStates.get(key)
    const sessions = yield* resolveSessions(options)
    if (sessions === undefined) return mirrored ?? defaultPersonalMemorySessionState()
    const exit = yield* sessions.get(sessionID as SessionID).pipe(Effect.exit)
    if (Exit.isFailure(exit)) {
      const code = errorCodeOf(Cause.squash(exit.cause)) ?? "read_failed"
      logFailure(log, SESSION_STATE_READ_FAILED_MESSAGE, key, code)
      return mirrored ?? defaultPersonalMemorySessionState()
    }
    const parsed = readPersonalMemorySessionMetadata(exit.value.metadata)
    const merged = mergePersonalMemorySessionStates(parsed.state, mirrored, { persistedPresent: parsed.present })
    mirrorStates.set(key, merged)
    return merged
  }), options)

/**
 * 读-合并-写会话状态（同一会话进程内串行）：
 * 1. 读 `session.metadata` 与镜像按护栏合并；
 * 2. 调用 `updater` 得到新状态并更新镜像；
 * 3. 保留其它元数据键，仅替换 `oh_personal_memory` 区块后 `setMetadata`；
 * 4. 读写失败只记固定字段日志并 fail-open（返回已更新的镜像状态）。
 */
export const updatePersonalMemorySessionState = (
  sessionID: SessionID | string,
  updater: (state: PersonalMemorySessionState) => PersonalMemorySessionState,
  options: SessionStateOptions = {},
): Effect.Effect<PersonalMemorySessionState> =>
  withSessionRouting(sessionStateMutex.withLock(String(sessionID))(
    Effect.gen(function* () {
      const key = String(sessionID)
      const log = options.log ?? defaultLog
      const sessions = yield* resolveSessions(options)
      const mirrored = mirrorStates.get(key)

      let rawMetadata: Record<string, unknown> = {}
      let persisted = defaultPersonalMemorySessionState()
      let persistedPresent = false
      let canPersist = sessions !== undefined
      if (sessions !== undefined) {
        const exit = yield* sessions.get(sessionID as SessionID).pipe(Effect.exit)
        if (Exit.isSuccess(exit)) {
          const metadata = exit.value.metadata
          if (isRecord(metadata)) rawMetadata = { ...metadata }
          const parsed = readPersonalMemorySessionMetadata(metadata)
          persisted = parsed.state
          persistedPresent = parsed.present
        } else {
          canPersist = false
          const code = errorCodeOf(Cause.squash(exit.cause)) ?? "read_failed"
          logFailure(log, SESSION_STATE_READ_FAILED_MESSAGE, key, code)
        }
      }

      const base = mergePersonalMemorySessionStates(persisted, mirrored, { persistedPresent })
      const next = parsePersonalMemorySessionState(serializePersonalMemorySessionState(updater(base)))
      mirrorStates.set(key, next)

      if (sessions !== undefined && canPersist) {
        const metadata = {
          ...rawMetadata,
          [PERSONAL_MEMORY_METADATA_KEY]: serializePersonalMemorySessionState(next),
        }
        const writeExit = yield* sessions
          .setMetadata({ sessionID: sessionID as SessionID, metadata })
          .pipe(Effect.exit)
        if (Exit.isFailure(writeExit)) {
          const code = errorCodeOf(Cause.squash(writeExit.cause)) ?? "write_failed"
          logFailure(log, SESSION_STATE_WRITE_FAILED_MESSAGE, key, code)
        }
      }
      return next
    }),
  ), options)

// ---------------------------------------------------------------------------
// 消息级元数据（仅 assistant 消息；applyHints）
// ---------------------------------------------------------------------------

function parseApplyHintRecord(value: unknown): PersonalMemoryApplyHintRecord | null {
  if (!isRecord(value)) return null
  const entryId = value["entryId"]
  const kind = value["kind"]
  const title = value["title"]
  const shown = value["shown"]
  const at = value["at"]
  if (typeof entryId !== "string" || entryId.length === 0) return null
  if (typeof kind !== "string" || kind.length === 0) return null
  if (typeof title !== "string" || title.length === 0) return null
  if (typeof shown !== "boolean") return null
  if (typeof at !== "number" || !Number.isFinite(at)) return null
  return { entryId, kind, title, shown, at }
}

/** 解析消息级 `metadata["oh_personal_memory"].applyHints`（畸形项丢弃）。 */
export function readPersonalMemoryApplyHints(messageMetadata: unknown): readonly PersonalMemoryApplyHintRecord[] {
  if (!isRecord(messageMetadata)) return []
  const block = messageMetadata[PERSONAL_MEMORY_MESSAGE_METADATA_KEY]
  if (!isRecord(block)) return []
  const hints = block["applyHints"]
  if (!Array.isArray(hints)) return []
  const parsed: PersonalMemoryApplyHintRecord[] = []
  for (const item of hints) {
    const record = parseApplyHintRecord(item)
    if (record !== null) parsed.push(record)
  }
  return parsed
}

/** 合并写消息级 applyHints（保留其它 metadata 键与已有 hints，追加新项）。 */
export function mergePersonalMemoryMessageMetadata(
  messageMetadata: unknown,
  hints: readonly PersonalMemoryApplyHintRecord[],
): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(messageMetadata) ? { ...messageMetadata } : {}
  const existing = readPersonalMemoryApplyHints(base)
  return {
    ...base,
    [PERSONAL_MEMORY_MESSAGE_METADATA_KEY]: {
      applyHints: [...existing, ...hints.map((hint) => ({ ...hint }))],
    },
  }
}
