/**
 * 027 · 提议触发点（C-INJ-6 / plan §7.6）：
 * 1. 用户说「记住 / 沉淀一下 / 记一下」→ 固定提示行（短语表单一出处：constants.ts）；
 * 2. 每 N 个用户回合检查点（`turnCount - lastCheckpointTurn >= N`）→ 固定提示行；
 * 3. `SessionStatus.Event.Idle` → 单次有界 `BackgroundJob`（超时默认 120s、不重试、不轮询）；
 * 4. 项目归档前 → 同类单次有界检查点（由 archive.ts 投递，不阻断归档）。
 *
 * 无变化时零消息、零文件；后台检查点不置真 `rememberActive`。日志只记固定字段，绝不含正文/标题/来源。
 */

import { Cause, Duration, Effect, Exit, Option, Stream } from "effect"
import type { BackgroundJob } from "@/background/job"
import { InstanceRef } from "@/effect/instance-ref"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { DatabaseConnectionRouting } from "@opencode-ai/core/database/connection-routing"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { OpenhivePg } from "@/server/openhive/pg"
import { createCheckpointWorker } from "./checkpoint-worker"
import {
  DEFAULT_LIMITS,
  REMEMBER_PHRASE_PATTERNS,
  personalMemoryConfig,
  type PersonalMemoryConfig,
} from "./constants"
import { resolveOwnerFromDirectory } from "./identity"
import type { KnownNamesPg } from "./known-names"
import { resolveTaskModelFactory, type PersonalMemoryModelFactory } from "./model"
import {
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type PersonalMemorySessionState,
  type SessionStateOptions,
  type SessionStateStore,
} from "./session-state"
import { errorCodeOf, type LogFn } from "./storage"

/** 记住提示固定行（C-INJ-6，逐字）。 */
export const REMEMBER_HINT_LINE =
  "【平台提示】用户刚要求你记住某条个人偏好或方法。请按 personal-memory skill 的流程调用 memory_propose 交给平台判定；不要在回复里直接声称已保存。"

/** 检查点固定行（C-INJ-6，逐字）。 */
export const CHECKPOINT_HINT_LINE =
  "【平台检查点】本会话已进行若干回合。若之前出现了值得长期记住、且不含案件事实的方法或偏好，可按 personal-memory skill 调用 memory_propose；没有就忽略本提示，不要向用户提及本提示。"

export const CHECKPOINT_TIMEOUT_DEFAULT = "120 seconds" as const
export const CHECKPOINT_FAILED_MESSAGE = "[personal-memory] 检查点任务失败"
export const CHECKPOINT_TIMEOUT_MESSAGE = "[personal-memory] 检查点任务超时"
export const CHECKPOINT_START_FAILED_MESSAGE = "[personal-memory] 检查点任务投递失败"
export const IDLE_LISTENER_FAILED_MESSAGE = "[personal-memory] Idle 检查点监听失败"
export const IDLE_EVENT_FAILED_MESSAGE = "[personal-memory] Idle 检查点事件处理失败"
export const IDLE_CHECKPOINT_JOB_TYPE = "personal-memory.idle-checkpoint"
export const IDLE_CHECKPOINT_JOB_TITLE = "个人记忆检查点"
export const ARCHIVE_CHECKPOINT_JOB_TYPE = "personal-memory.archive-checkpoint"
export const ARCHIVE_CHECKPOINT_JOB_TITLE = "个人记忆归档前检查点"
export const ARCHIVE_CHECKPOINT_UNAVAILABLE_MESSAGE =
  "[personal-memory] 归档前检查点缺少可用的会话状态服务，已跳过"

/** 最后一条用户消息是否命中记住短语表（固定短语表只在 constants.ts 维护）。 */
export function matchesRememberPhrase(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false
  return REMEMBER_PHRASE_PATTERNS.some((pattern) => pattern.test(text))
}

export interface TurnTriggerDecision {
  readonly state: PersonalMemorySessionState
  readonly hintLines: readonly string[]
  readonly rememberMatched: boolean
  readonly checkpointDue: boolean
}

/**
 * 纯函数：根据当前会话状态与最后一条用户消息文本，计算推进后的状态与临时提示行。
 * - `turnCount + 1`；`rememberActive = 命中记住短语`（下一条非记住消息置假）；
 * - `turnCount - lastCheckpointTurn >= checkpointTurns` ⇒ 追加检查点行并把 `lastCheckpointTurn`
 *   推进到新 `turnCount`；无命中时 `hintLines` 为空。
 */
export function evaluateTurnTriggers(
  state: PersonalMemorySessionState,
  userText: string,
  checkpointTurns: number = DEFAULT_LIMITS.checkpointTurns,
): TurnTriggerDecision {
  const rememberMatched = matchesRememberPhrase(userText)
  const turnCount = state.turnCount + 1
  const checkpointDue = turnCount - state.lastCheckpointTurn >= checkpointTurns
  const next: PersonalMemorySessionState = {
    ...state,
    turnCount,
    rememberActive: rememberMatched,
    lastCheckpointTurn: checkpointDue ? turnCount : state.lastCheckpointTurn,
  }
  const hintLines: string[] = []
  if (rememberMatched) hintLines.push(REMEMBER_HINT_LINE)
  if (checkpointDue) hintLines.push(CHECKPOINT_HINT_LINE)
  return { state: next, hintLines, rememberMatched, checkpointDue }
}

/** 已处理过的最后一条用户消息（同会话按 user message id 去重，防止多 step 重计/重发）。 */
const processedUserMessages = new Map<string, string>()

/** 清空触发去重状态（测试隔离；传 sessionID 只清该会话）。 */
export function clearTriggerState(sessionID?: string): void {
  if (sessionID === undefined) processedUserMessages.clear()
  else processedUserMessages.delete(sessionID)
}

export interface PrepareTurnTriggersInput extends SessionStateOptions {
  readonly sessionID: string
  readonly userMessageID?: string | null
  readonly userText: string
  readonly env?: Record<string, string | undefined>
  readonly config?: PersonalMemoryConfig
}

export interface TurnTriggersResult {
  readonly hintLines: readonly string[]
  readonly rememberMatched: boolean
  readonly checkpointDue: boolean
}

/**
 * 会话回合触发入口（`prompt.ts` 每 step 调用）：同一 `userMessageID` 只评估一次；
 * 新用户消息读-合并-写会话元数据（`turnCount / rememberActive / lastCheckpointTurn`），
 * 返回本回合应追加的固定提示行（无命中为空）。读取/写入失败按 session-state fail-open，不抛错。
 */
export const prepareTurnTriggers = (
  input: PrepareTurnTriggersInput,
): Effect.Effect<TurnTriggersResult> =>
  Effect.gen(function* () {
    const messageID = input.userMessageID ?? null
    if (messageID !== null) {
      if (processedUserMessages.get(input.sessionID) === messageID) {
        return { hintLines: [], rememberMatched: false, checkpointDue: false }
      }
      processedUserMessages.set(input.sessionID, messageID)
    }

    const config = input.config ?? personalMemoryConfig(input.env ?? process.env)
    const decisions: TurnTriggerDecision[] = []
    yield* updatePersonalMemorySessionState(
      input.sessionID,
      (state) => {
        const decision = evaluateTurnTriggers(state, input.userText, config.checkpointTurns)
        decisions.push(decision)
        return decision.state
      },
      input,
    )
    const decision = decisions[0]
    if (decision === undefined) {
      // updater 未执行（异常路径）时不应重复加回合；按无命中处理。
      return { hintLines: [], rememberMatched: false, checkpointDue: false }
    }
    return {
      hintLines: decision.hintLines,
      rememberMatched: decision.rememberMatched,
      checkpointDue: decision.checkpointDue,
    }
  })

/** 读取当前回合是否应提示（只读，不推进状态；供 system contributor / 调试）。 */
export const readTurnTriggerState = (
  sessionID: string,
  options: SessionStateOptions = {},
): Effect.Effect<PersonalMemorySessionState> => readPersonalMemorySessionState(sessionID, options)

// ---------------------------------------------------------------------------
// 有界检查点（Idle / 归档前）
// ---------------------------------------------------------------------------

export type CheckpointReason = "idle" | "archive"

export interface CheckpointWorkerInput {
  readonly sessionID?: string
  readonly projectId?: string
  readonly userId?: string
  readonly root?: string
  readonly members?: readonly { readonly userId: string }[]
  readonly reason: CheckpointReason
}

export interface CheckpointWorkerRuntime {
  readonly signal?: AbortSignal
}

export type CheckpointWorker = (
  input: CheckpointWorkerInput,
  runtime?: CheckpointWorkerRuntime,
) => Effect.Effect<string, unknown>

/**
 * 无副作用 noop 桩（保留给测试与对照；T014b 起默认 worker 已换成真实
 * `createCheckpointWorker`，无模型/无候选时同样安全返回 `"noop"`）。
 */
export const noopCheckpointWorker: CheckpointWorker = () => Effect.succeed("noop")

export type BoundedCheckpointResult = "completed" | "timeout" | "failed"

export interface RunBoundedCheckpointOptions {
  readonly worker: CheckpointWorker
  readonly input: CheckpointWorkerInput
  readonly timeout?: Duration.Input
  readonly log?: LogFn
}

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

function checkpointLog(log: LogFn, message: string, fields: Record<string, unknown>): void {
  log(message, fields)
}

/**
 * 单次有界执行：worker 只调用一次；超时或失败记固定字段日志并返回 `"failed"/"timeout"`，
 * **不重试**（Effect 只跑一次，不使用 retry/repeat/schedule）。
 * 未传 `log` 时使用默认 logger（console.warn），保证失败/超时永远留下固定字段记录。
 */
export const runBoundedCheckpoint = (
  options: RunBoundedCheckpointOptions,
): Effect.Effect<BoundedCheckpointResult, never> =>
  Effect.gen(function* () {
    const log = options.log ?? defaultLog
    const timeout = options.timeout ?? CHECKPOINT_TIMEOUT_DEFAULT
    let timedOut = false
    const controller = new AbortController()
    const abort = (): void => {
      if (!controller.signal.aborted) controller.abort()
    }
    const run = Effect.suspend(() =>
      options.worker(options.input, { signal: controller.signal }),
    ).pipe(
      Effect.as("completed" as const),
      Effect.onInterrupt(() => Effect.sync(abort)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => {
          timedOut = true
          abort()
          return Effect.fail("checkpoint_timeout" as const)
        },
      }),
      Effect.catchCause((cause) => {
        abort()
        const fields = {
          reason: options.input.reason,
          ...(options.input.sessionID !== undefined ? { session_id: options.input.sessionID } : {}),
          ...(options.input.projectId !== undefined ? { project_id: options.input.projectId } : {}),
          error_code: timedOut ? "timeout" : "failed",
        }
        checkpointLog(log, timedOut ? CHECKPOINT_TIMEOUT_MESSAGE : CHECKPOINT_FAILED_MESSAGE, fields)
        const squashed = Cause.squash(cause)
        return Effect.succeed(
          timedOut || squashed === "checkpoint_timeout" ? ("timeout" as const) : ("failed" as const),
        )
      }),
    )
    return yield* run
  })

export interface IdleCheckpointJobOptions {
  readonly background: Pick<BackgroundJob.Interface, "start">
  readonly worker?: CheckpointWorker
  readonly timeout?: Duration.Input
  readonly log?: LogFn
  /** 默认真实 worker 的沙箱根/环境（测试可显式注入；缺省读 env 与 workspaceRoot）。 */
  readonly env?: Record<string, string | undefined>
  readonly root?: string
  /** 同一会话的 job id（默认按 session 固定，重复 Idle 并发时由 BackgroundJob 去重）。 */
  readonly jobID?: (sessionID: string) => string
  /** 业务 PG 句柄 getter（已知专名/审计与工具同一来源）；缺省按 env 或上下文服务。 */
  readonly pg?: () => KnownNamesPg | undefined
  /** 构造期捕获的取连接钩子；缺省尝试从当前 Effect 上下文解析。 */
  readonly routing?: DatabaseConnectionRouting.Interface
}

function resolveOptionalSessions(): Effect.Effect<SessionStateStore | undefined> {
  return Effect.serviceOption(Session.Service).pipe(
    Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
  )
}

function resolveOptionalPg(): Effect.Effect<(() => KnownNamesPg | undefined) | undefined> {
  return Effect.serviceOption(OpenhivePg.Service).pipe(
    Effect.map((option) => (Option.isSome(option) ? () => option.value.pg() : undefined)),
  )
}

function resolveOptionalRouting(): Effect.Effect<DatabaseConnectionRouting.Interface | undefined> {
  return Effect.serviceOption(DatabaseConnectionRouting.Hook).pipe(
    Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
  )
}

/**
 * 为一次 Idle 事件投递单次有界 `BackgroundJob`：
 * - 超时默认 120s、失败/超时只记日志、不重试、不轮询；
 * - 投递本身失败也只记日志（不向调用方抛出）；
 * - 默认真实 worker：从当前 Effect 上下文解析 `task` 模型工厂（缺模型/服务 ⇒ 安全 noop），
 *   从 `Session.directory`（回落 `InstanceRef.directory`）解析目录归属身份；
 * - 无变化时 worker 返回 `"noop"` ⇒ 零消息零文件。
 */
export const startIdleCheckpointJob = (
  sessionID: string,
  options: IdleCheckpointJobOptions,
): Effect.Effect<BackgroundJob.Info | undefined> =>
  Effect.gen(function* () {
    const log = options.log ?? defaultLog
    let worker = options.worker
    let input: CheckpointWorkerInput
    if (worker === undefined) {
      const env = options.env ?? process.env
      const root = options.root ?? workspaceRoot(env)
      const modelFactory = yield* resolveTaskModelFactory()
      const sessions = yield* resolveOptionalSessions()
      const pg = options.pg ?? (yield* resolveOptionalPg())
      const routing = options.routing ?? (yield* resolveOptionalRouting())
      const instance = yield* InstanceRef
      let directory: string | null = instance?.directory ?? null
      const sessionOption = yield* Effect.serviceOption(Session.Service)
      if (Option.isSome(sessionOption)) {
        const sessionExit = yield* sessionOption.value.get(sessionID as any).pipe(Effect.exit)
        if (Exit.isSuccess(sessionExit)) {
          const sessionDirectory = (sessionExit.value as { readonly directory?: unknown }).directory
          if (typeof sessionDirectory === "string" && sessionDirectory.length > 0) {
            directory = sessionDirectory
          }
        }
      }
      const owner = resolveOwnerFromDirectory(directory, root)
      input = {
        sessionID,
        root,
        reason: "idle",
        ...(owner !== null
          ? {
              userId: owner.userId,
              ...(owner.projectId !== null ? { projectId: owner.projectId } : {}),
            }
          : {}),
      }
      worker = createCheckpointWorker({
        env,
        root,
        log,
        ...(sessions !== undefined ? { sessions } : {}),
        ...(modelFactory !== undefined ? { modelFactory } : {}),
        ...(pg !== undefined ? { pg } : {}),
        ...(routing !== undefined ? { routing } : {}),
      })
    } else {
      input = { sessionID, reason: "idle" }
    }
    const run = runBoundedCheckpoint({
      worker,
      input,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      log,
    })
    const started = yield* options.background
      .start({
        id: options.jobID ? options.jobID(sessionID) : `personal-memory-idle-${sessionID}`,
        type: IDLE_CHECKPOINT_JOB_TYPE,
        title: IDLE_CHECKPOINT_JOB_TITLE,
        metadata: { session_id: sessionID },
        run,
      })
      .pipe(
        Effect.catchCause((cause) => {
          checkpointLog(log, CHECKPOINT_START_FAILED_MESSAGE, {
            session_id: sessionID,
            error_code: "start_failed",
          })
          void cause
          return Effect.succeed(undefined)
        }),
      )
    return started
  })

export interface IdleListenerOptions extends IdleCheckpointJobOptions {
  readonly onError?: (error: unknown) => void
}

/**
 * 订阅 `SessionStatus.Event.Idle`，每条 Idle 事件投递一次有界检查点任务（事件驱动，不轮询）。
 * 返回的 Stream 在 scope 内持续运行；调用方用 `forkIn(scope)` 挂载。
 */
export const listenIdleCheckpoints = (
  events: { readonly subscribe: (definition: typeof SessionStatus.Event.Idle) => Stream.Stream<{ readonly data: { readonly sessionID: string } }> },
  options: IdleListenerOptions,
): Effect.Effect<void, never> => {
  const log = options.log ?? defaultLog
  return events
    .subscribe(SessionStatus.Event.Idle)
    .pipe(
      Stream.runForEach((event) =>
        startIdleCheckpointJob(event.data.sessionID, options).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause)
            checkpointLog(log, IDLE_EVENT_FAILED_MESSAGE, {
              session_id: event.data.sessionID,
              error_code: errorCodeOf(error) ?? "event_handler_failed",
            })
            options.onError?.(error)
            return Effect.void
          }),
        ),
      ),
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause)
        checkpointLog(log, IDLE_LISTENER_FAILED_MESSAGE, {
          error_code: errorCodeOf(error) ?? "listener_failed",
        })
        options.onError?.(error)
        return Effect.void
      }),
    )
}

export interface ArchiveCheckpointOptions {
  readonly projectId: string
  readonly members: readonly { readonly userId: string }[]
  readonly root: string
  readonly worker?: CheckpointWorker
  readonly timeout?: Duration.Input
  readonly log?: LogFn
  /** 默认真实 worker 的环境 / 预捕获模型工厂 / 会话状态存储（测试可注入）。 */
  readonly env?: Record<string, string | undefined>
  readonly modelFactory?: PersonalMemoryModelFactory
  readonly sessions?: SessionStateStore
  readonly pg?: () => KnownNamesPg | undefined
  readonly routing?: DatabaseConnectionRouting.Interface
}

export interface ArchiveCheckpointInput {
  readonly projectId: string
  readonly members: readonly { readonly userId: string }[]
  readonly root: string
  readonly sessions?: SessionStateStore
  readonly pg?: () => KnownNamesPg | undefined
  readonly routing?: DatabaseConnectionRouting.Interface
}

function archiveInputOf(
  options: Pick<
    ArchiveCheckpointOptions,
    "projectId" | "members" | "root" | "sessions" | "pg" | "routing"
  >,
  input?: ArchiveCheckpointInput,
): CheckpointWorkerInput & {
  readonly sessions?: SessionStateStore
  readonly pg?: () => KnownNamesPg | undefined
  readonly routing?: DatabaseConnectionRouting.Interface
} {
  const sessions = input?.sessions ?? options.sessions
  const pg = input?.pg ?? options.pg
  const routing = input?.routing ?? options.routing
  return {
    projectId: options.projectId,
    members: options.members,
    root: options.root,
    reason: "archive",
    ...(sessions !== undefined ? { sessions } : {}),
    ...(pg !== undefined ? { pg } : {}),
    ...(routing !== undefined ? { routing } : {}),
  }
}

/** 归档前单次有界检查点（默认 worker 无变化零消息零文件；失败/超时只记日志，不抛出）。 */
export const runArchiveCheckpoint = (
  options: ArchiveCheckpointOptions,
): Effect.Effect<BoundedCheckpointResult, never> => {
  if (options.worker !== undefined) {
    return runBoundedCheckpoint({
      worker: options.worker,
      input: archiveInputOf(options),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
  }
  return Effect.gen(function* () {
    const env = options.env ?? process.env
    const log = options.log ?? defaultLog
    let modelFactory = options.modelFactory
    if (modelFactory === undefined) modelFactory = yield* resolveTaskModelFactory()
    const sessions = options.sessions ?? (yield* resolveOptionalSessions())
    const pg = options.pg ?? (yield* resolveOptionalPg())
    const routing = options.routing ?? (yield* resolveOptionalRouting())
    const worker = createCheckpointWorker({
      env,
      root: options.root,
      log,
      ...(sessions !== undefined ? { sessions } : {}),
      ...(modelFactory !== undefined ? { modelFactory } : {}),
      ...(pg !== undefined ? { pg } : {}),
      ...(routing !== undefined ? { routing } : {}),
    })
    return yield* runBoundedCheckpoint({
      worker,
      input: archiveInputOf({ ...options, sessions, pg, routing }),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      log,
    })
  })
}

/**
 * 构造归档前检查点接缝：路由层在层构造期捕获模型工厂后传入（请求期拿不到 app 服务，
 * `#010-07` 同类问题）；未捕获到模型 ⇒ worker 内部安全 noop。
 */
export function createPreArchiveCheckpoint(
  options: {
    readonly env?: Record<string, string | undefined>
    readonly modelFactory?: PersonalMemoryModelFactory
    readonly sessions?: SessionStateStore
    readonly pg?: () => KnownNamesPg | undefined
    readonly routing?: DatabaseConnectionRouting.Interface
    readonly log?: LogFn
  } = {},
): PreArchiveCheckpoint {
  return (input) =>
    Effect.runPromise(
      runArchiveCheckpoint({
        ...input,
        ...(input.sessions === undefined && options.sessions !== undefined
          ? { sessions: options.sessions }
          : {}),
        ...(input.pg === undefined && options.pg !== undefined ? { pg: options.pg } : {}),
        ...(input.routing === undefined && options.routing !== undefined
          ? { routing: options.routing }
          : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.modelFactory !== undefined ? { modelFactory: options.modelFactory } : {}),
        log: options.log ?? defaultLog,
      }),
    ).then(() => undefined)
}

/** 归档前检查点默认接缝：无显式上下文时不创建空 context worker，安全 noop 并记固定字段日志。 */
export const defaultPreArchiveCheckpoint: PreArchiveCheckpoint = (input) => {
  defaultLog(ARCHIVE_CHECKPOINT_UNAVAILABLE_MESSAGE, {
    reason: "archive",
    project_id: input.projectId,
    error_code: "checkpoint_unavailable",
  })
}

/** 归档前有界任务可注入 runner（测试 / 调用方替换 worker）。 */
export type PreArchiveCheckpoint = (input: ArchiveCheckpointInput) => Promise<void> | void
