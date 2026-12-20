/**
 * 027 · 四个个人记忆内置工具（C-TOOL-0..5 / FR-030..034 / FR-047）。
 *
 * 工具只做边界适配与编排：
 * - 身份只取 `User.Service` + 实例目录（`InstanceRef.directory`），绝不接受模型传入的 userId/路径，
 *   也绝不读 `session.metadata` 当身份；无身份一律固定 `unauthenticated` 且不写文件/元数据；
 * - 检索/读取委托 `personal-memory/search.ts` / `get.ts`（预算、截断、未变短语、固定字段日志同源）；
 * - 所有失败均为结构化 `{ ok:false, code, message }`，工具本身不抛出；日志只记固定字段，不记正文；
 * - 参数模式使用 `Schema.Unknown` + 显式 JSON Schema，畸形参数由工具内部归一为结构化失败，
 *   不落到 `Tool.define` 的解码异常（`Effect.orDie` 会把未捕获错误变成缺陷）。
 */

import { Cause, Effect, Exit, Option, Schema } from "effect"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { Audit } from "@opencode-ai/auth/audit"
import { archiveStatesOf, projectMetaOf } from "@opencode-ai/auth/project-member"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { User } from "@opencode-ai/core/user"
import type { LanguageModel } from "ai"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { resolveModel } from "@/server/openhive/model-resolve"
import { OpenhivePg } from "@/server/openhive/pg"
import type {
  AuditRecordFn,
  AuditWarnFn,
  PersonalMemoryAuditOptions,
} from "../personal-memory/audit-adapter"
import {
  BUDGET_EXHAUSTED_OUTPUT,
  applySessionBudget,
  readBudgetSnapshot,
} from "../personal-memory/budget"
import { MEMORY_KINDS, personalMemoryConfig, type PersonalMemoryConfig } from "../personal-memory/constants"
import {
  getWorkFootprintSummary,
  isWorkFootprintPreferenceOff,
  readWorkFootprintPreference,
  WORK_FOOTPRINT_DISABLED_CODE,
  WORK_FOOTPRINT_DISABLED_MESSAGE,
  WORK_FOOTPRINT_MAX_CHARS,
  WORK_FOOTPRINT_PREFERENCE_READ_FAILED_LOG_MESSAGE,
  WORK_FOOTPRINT_READ_FAILED_CODE,
  WORK_FOOTPRINT_READ_FAILED_MESSAGE,
  type WorkFootprintPreferenceReader,
  type WorkFootprintSummaryInput,
  type WorkFootprintSummaryReader,
} from "../personal-memory/footprint"
import { charLength } from "../personal-memory/frontmatter"
import { evaluateNonFactGate, validateProposalGateFields } from "../personal-memory/gates"
import { getMemory, type MemoryGetResult } from "../personal-memory/get"
import { resolveIdentity, type PersonalMemoryIdentity } from "../personal-memory/identity"
import { createAiJudgeFromModel } from "../personal-memory/judge-ai"
import { isEntryId } from "../personal-memory/paths"
import {
  computeProposalFingerprint,
  DEDUPE_MESSAGE,
  isProposalAction,
  listProposalRecords,
  NON_FACT_BLOCKED_MESSAGE,
  validateProposalContent,
  validateProposalSource,
} from "../personal-memory/proposal-store"
import { locateActiveEntry } from "../personal-memory/proposal-support"
import { createProposal } from "../personal-memory/proposals"
import { decideProposeCard } from "../personal-memory/propose-policy"
import { scenarioPg, type ScenarioOptions } from "../personal-memory/scenario"
import { searchMemory, type MemorySearchResult, type SearchInput } from "../personal-memory/search"
import {
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type SessionStateStore,
} from "../personal-memory/session-state"
import { errorCodeOf, type LogFn, type StorageDeps } from "../personal-memory/storage"
import type { CheckResult, Confidence, Judge, ProposalSource } from "../personal-memory/types"
import * as Tool from "./tool"
import * as Truncate from "./truncate"

export const UNAUTHENTICATED_CODE = "unauthenticated" as const
export const UNAUTHENTICATED_MESSAGE = "未登录"
export const TOOL_READ_FAILED_CODE = "read_failed" as const
export const TOOL_READ_FAILED_MESSAGE = "读取个人记忆失败，请稍后再试"
export const TOOL_WRITE_FAILED_CODE = "write_failed" as const
export const TOOL_WRITE_FAILED_MESSAGE = "处理个人记忆提议失败，请稍后再试"

const ARCHIVE_STATE_READ_FAILED_LOG_MESSAGE = "[personal-memory] 项目归档状态读取失败，按未归档处理"
const TOOL_EXECUTION_FAILED_LOG_MESSAGE = "[personal-memory] 工具执行失败"
const PROJECT_NAME_READ_FAILED_LOG_MESSAGE = "[personal-memory] 项目名称读取失败，已跳过"
const WORK_FOOTPRINT_COMPLETED_LOG_MESSAGE = "[personal-memory] 工作足迹查询完成"
const WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE = "[personal-memory] 工作足迹聚合读取失败"
const SESSION_LIMIT_REACHED_CODE = "session_limit_reached" as const
const SESSION_LIMIT_REACHED_MESSAGE = "本次会话的提议次数已达上限，不再记录这条提议。"
const SOURCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

export const MEMORY_SEARCH_DESCRIPTION =
  "按需检索本人的个人记忆资料（经验、做事流程、知识、方法），返回匹配摘要。仅在用户提到个人习惯/常用口径、或需要的资料不在项目上下文里时按需调用；不要每轮调用、不要一次列举全部。"

export const MEMORY_GET_DESCRIPTION =
  "按需读取本人的一条个人记忆资料正文。仅在用户提到个人习惯/常用口径、或需要的资料不在项目上下文里时按需调用；不要每轮调用、不要一次列举全部。"

export const MEMORY_PROPOSE_DESCRIPTION =
  "按需提交一条个人记忆提议（长期有效的方法或偏好），由平台校验并进入确认流程。不用于保存案件事实、证据或业务数据；仅在用户明确要求记住、或确有可长期复用的方法/偏好时调用。"

export const WORK_FOOTPRINT_SUMMARY_DESCRIPTION =
  "按需查询本人近 12 个月的工作足迹聚合摘要；只返回聚合文字，不返回项目明细、案件信息或文件路径。"

export interface PersonalMemoryToolAuditOptions {
  readonly target?: Audit.AuditTarget
  readonly record?: AuditRecordFn
  readonly warn?: AuditWarnFn
  readonly occurredAt?: number
}

export interface PersonalMemoryToolOptions {
  readonly env?: Record<string, string | undefined>
  readonly root?: string
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly log?: LogFn
  readonly sessions?: SessionStateStore
  readonly scenario?: ScenarioOptions
  readonly scenarioTags?: readonly string[]
  readonly projectArchived?: boolean
  readonly readProjectArchived?: (projectId: string) => Promise<boolean>
  readonly judge?: Judge
  readonly audit?: PersonalMemoryToolAuditOptions
  readonly knownNames?: readonly string[]
  readonly footprint?: WorkFootprintSummaryReader
  readonly readWorkFootprintPreference?: WorkFootprintPreferenceReader
}

export interface PersonalMemoryToolExecution {
  readonly identity: PersonalMemoryIdentity
  readonly user: User.Info
  readonly directory: string | null
  readonly env: Record<string, string | undefined>
  readonly root: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isToolFailure(value: unknown): value is { ok: false; code: string; message: string } {
  return isRecord(value) && value.ok === false && typeof value.code === "string" && typeof value.message === "string"
}

/** 固定失败 JSON（只含 ok/code/message，不回显任何模型输入）。 */
export function toolFailure(code: string, message: string): string {
  return JSON.stringify({ ok: false, code, message })
}

export function toolResult(title: string, output: string): Tool.ExecuteResult & { metadata: { truncated: false } } {
  return { title, output, metadata: { truncated: false } }
}

function resolveToolIdentity(
  options: PersonalMemoryToolOptions,
): Effect.Effect<PersonalMemoryToolExecution | null> {
  return Effect.gen(function* () {
    const userOption = yield* Effect.serviceOption(User.Service)
    const user = Option.isSome(userOption) ? userOption.value : null
    const directory = (yield* InstanceRef)?.directory ?? null
    const env = options.env ?? process.env
    const root = options.root ?? workspaceRoot(env)
    const identity = resolveIdentity({
      user: user === null ? null : { id: user.id },
      directory,
      root,
      env,
    })
    if (identity === null || user === null) return null
    return { identity, user, directory, env, root }
  })
}

function unauthenticatedResult(): Tool.ExecuteResult {
  return toolResult("个人记忆未登录", toolFailure(UNAUTHENTICATED_CODE, UNAUTHENTICATED_MESSAGE))
}

function logToolFailure(
  options: PersonalMemoryToolOptions,
  tool: string,
  sessionID: string,
  errorCode: string,
  userId?: string,
): void {
  const log = options.log
  if (log === undefined) return
  log(TOOL_EXECUTION_FAILED_LOG_MESSAGE, {
    tool,
    session_id: sessionID,
    error_code: errorCode,
    ...(userId !== undefined ? { user_id: userId } : {}),
  })
}

function resolveProjectArchived(
  options: PersonalMemoryToolOptions,
  execution: PersonalMemoryToolExecution,
  sessionID: string,
): Effect.Effect<boolean> {
  const projectId = execution.identity.projectId
  if (projectId === null) return Effect.succeed(false)
  if (options.projectArchived !== undefined) return Effect.succeed(options.projectArchived)
  const reader = options.readProjectArchived
  const read = Effect.promise(async () => {
    if (reader !== undefined) return reader(projectId)
    const pg = scenarioPg(execution.env)
    if (pg === undefined) return false
    const states = await archiveStatesOf(pg, [projectId])
    return states.get(projectId)?.archived === true
  })
  return read.pipe(
    Effect.exit,
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) return exit.value
      if (options.log !== undefined) {
        options.log(ARCHIVE_STATE_READ_FAILED_LOG_MESSAGE, {
          user_id: execution.identity.userId,
          session_id: sessionID,
          project_id: projectId,
          error_code: errorCodeOf(Cause.squash(exit.cause)) ?? "unexpected",
        })
      }
      return false
    }),
  )
}

function searchInputOf(args: unknown): SearchInput {
  if (!isRecord(args)) return { query: "" }
  return {
    query: args.query as string,
    ...(args.kind !== undefined ? { kind: args.kind as string } : {}),
    ...(args.scope !== undefined ? { scope: args.scope as string } : {}),
  }
}

function libraryOptions(
  options: PersonalMemoryToolOptions,
  execution: PersonalMemoryToolExecution,
  sessionID: string,
  projectArchived: boolean,
) {
  return {
    root: execution.root,
    userId: execution.identity.userId,
    sessionID,
    projectId: execution.identity.projectId,
    projectArchived,
    env: execution.env,
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.scenario !== undefined ? { scenario: options.scenario } : {}),
    ...(options.scenarioTags !== undefined ? { scenarioTags: options.scenarioTags } : {}),
  }
}

function safeOutputOfFailure(tool: string, options: PersonalMemoryToolOptions, sessionID: string, userId: string, error: unknown): string {
  let code = "unexpected"
  if (isToolFailure(error)) code = error.code
  else {
    const fromError = errorCodeOf(error)
    code = fromError ?? (error instanceof Error ? error.name : "unexpected")
  }
  logToolFailure(options, tool, sessionID, code, userId)
  return toolFailure(TOOL_READ_FAILED_CODE, TOOL_READ_FAILED_MESSAGE)
}

function safeOutputOfProposeFailure(
  options: PersonalMemoryToolOptions,
  sessionID: string,
  userId: string,
  error: unknown,
): string {
  let code = "unexpected"
  if (isToolFailure(error)) code = error.code
  else {
    const fromError = errorCodeOf(error)
    code = fromError ?? (error instanceof Error ? error.name : "unexpected")
  }
  logToolFailure(options, "memory_propose", sessionID, code, userId)
  return toolFailure(TOOL_WRITE_FAILED_CODE, TOOL_WRITE_FAILED_MESSAGE)
}

function safeOutputOfFootprintFailure(
  options: PersonalMemoryToolOptions,
  sessionID: string,
  userId: string | undefined,
  error: unknown,
): string {
  let code = "unexpected"
  if (isToolFailure(error)) code = error.code
  else {
    const fromError = errorCodeOf(error)
    code = fromError ?? (error instanceof Error ? error.name : "unexpected")
  }
  logToolFailure(options, "work_footprint_summary", sessionID, code, userId)
  return toolFailure(WORK_FOOTPRINT_READ_FAILED_CODE, WORK_FOOTPRINT_READ_FAILED_MESSAGE)
}

function resolveFootprintPreference(
  options: PersonalMemoryToolOptions,
  execution: PersonalMemoryToolExecution,
  sessionID: string,
): Effect.Effect<"on" | "off"> {
  return Effect.gen(function* () {
    const input = {
      root: execution.root,
      userId: execution.identity.userId,
      env: execution.env,
    }
    const reader = options.readWorkFootprintPreference
    const exit = yield* Effect.promise(async () =>
      reader !== undefined ? reader(input) : readWorkFootprintPreference(input),
    ).pipe(Effect.exit)
    if (Exit.isFailure(exit)) {
      if (options.log !== undefined) {
        options.log(WORK_FOOTPRINT_PREFERENCE_READ_FAILED_LOG_MESSAGE, {
          session_id: sessionID,
          user_id: execution.identity.userId,
          error_code: errorCodeOf(Cause.squash(exit.cause)) ?? "read_failed",
        })
      }
      return "on" as const
    }
    return isWorkFootprintPreferenceOff(exit.value) ? ("off" as const) : ("on" as const)
  })
}

/**
 * 把聚合摘要拟合进 `maxChars` 的外层 JSON `{"ok":true,"summary":"..."}`：
 * 放得下全文则原样返回；否则按 Unicode 码点前缀二分并补 `…`，始终保证合法 JSON。
 * 连空摘要都放不下返回 null（调用方按预算/读取失败处理）。
 */
function fitFootprintOutput(summary: string, maxChars: number): string | null {
  const serialize = (value: string): string => JSON.stringify({ ok: true, summary: value })
  const full = serialize(summary)
  if (charLength(full) <= maxChars) return full
  const empty = serialize("")
  if (charLength(empty) > maxChars) return null
  const chars = Array.from(summary)
  let low = 0
  let high = chars.length - 1
  let best = empty
  while (low <= high) {
    const mid = (low + high) >> 1
    const candidate = serialize(`${chars.slice(0, mid).join("")}…`)
    if (charLength(candidate) <= maxChars) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

function isStrictProposalSource(value: unknown): value is ProposalSource {
  if (!validateProposalSource(value)) return false
  return SOURCE_REF_PATTERN.test(value.ref)
}

function resolveToolSessions(options: PersonalMemoryToolOptions): Effect.Effect<SessionStateStore | undefined> {
  if (options.sessions !== undefined) return Effect.succeed(options.sessions)
  return Effect.serviceOption(Session.Service).pipe(
    Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
  )
}

function collectKnownNames(
  options: PersonalMemoryToolOptions,
  execution: PersonalMemoryToolExecution,
  sessionID: string,
): Effect.Effect<readonly string[]> {
  return Effect.gen(function* () {
    const names = new Set<string>()
    const add = (value: unknown): void => {
      if (typeof value !== "string") return
      const trimmed = value.trim()
      if (trimmed.length > 0) names.add(trimmed)
    }
    for (const name of options.knownNames ?? []) add(name)

    const sessions = yield* resolveToolSessions(options)
    if (sessions !== undefined) {
      const sessionExit = yield* sessions.get(sessionID as any).pipe(Effect.exit)
      if (Exit.isSuccess(sessionExit)) {
        const title = (sessionExit.value as { readonly title?: unknown }).title
        if (typeof title === "string" && !Session.isDefaultTitle(title)) add(title)
      }
    }

    const projectId = execution.identity.projectId
    if (projectId !== null) {
      const read = Effect.promise(async () => {
        const pg = scenarioPg(execution.env)
        if (pg === undefined) return null
        const meta = await projectMetaOf(pg, [projectId])
        return meta.get(projectId)?.name ?? null
      })
      const projectExit = yield* read.pipe(Effect.exit)
      if (Exit.isSuccess(projectExit)) {
        add(projectExit.value)
      } else if (options.log !== undefined) {
        options.log(PROJECT_NAME_READ_FAILED_LOG_MESSAGE, {
          user_id: execution.identity.userId,
          session_id: sessionID,
          project_id: projectId,
          error_code: errorCodeOf(Cause.squash(projectExit.cause)) ?? "unexpected",
        })
      }
    }
    return [...names]
  })
}

function resolveAuditOptions(
  options: PersonalMemoryToolOptions,
  execution: PersonalMemoryToolExecution,
): Effect.Effect<PersonalMemoryAuditOptions | undefined> {
  return Effect.gen(function* () {
    const configured = options.audit
    let target: Audit.AuditTarget | undefined = configured?.target
    if (target === undefined) {
      if (configured?.record !== undefined) {
        target = { execute: async () => [] }
      } else {
        const pgOption = yield* Effect.serviceOption(OpenhivePg.Service)
        if (Option.isSome(pgOption)) {
          const pgService = pgOption.value
          target = { execute: (query) => Promise.resolve().then(() => pgService.pg().execute(query)) }
        } else {
          const pg = scenarioPg(execution.env)
          if (pg !== undefined) {
            target = { execute: (query) => Promise.resolve().then(() => pg.execute(query)) }
          }
        }
      }
    }
    if (target === undefined) return undefined
    const actor = {
      actorId: execution.user.id,
      actorName: execution.user.name ?? "",
      actorPoliceNo: execution.user.policeNo ?? "",
    }
    return {
      target,
      actor,
      ...(configured?.occurredAt !== undefined ? { occurredAt: configured.occurredAt } : {}),
      ...(configured?.warn !== undefined ? { warn: configured.warn } : {}),
      ...(configured?.record !== undefined ? { record: configured.record } : {}),
    }
  })
}

function resolveJudge(options: PersonalMemoryToolOptions): Effect.Effect<Judge> {
  if (options.judge !== undefined) return Effect.succeed(options.judge)
  return Effect.gen(function* () {
    const configOption = yield* Effect.serviceOption(Config.Service)
    const providerOption = yield* Effect.serviceOption(Provider.Service)
    if (Option.isNone(configOption) || Option.isNone(providerOption)) {
      return createAiJudgeFromModel(() => undefined)
    }
    const configService = configOption.value
    const providerService = providerOption.value
    return createAiJudgeFromModel(async () => {
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const resolved = yield* resolveModel("task")
          const provider = yield* Provider.Service
          const model = yield* provider.getModel(resolved.providerID, resolved.modelID)
          return yield* provider.getLanguage(model)
        }).pipe(
          Effect.provideService(Config.Service, configService),
          Effect.provideService(Provider.Service, providerService),
        ),
      )
      if (Exit.isFailure(exit)) return undefined
      return exit.value as unknown as LanguageModel
    })
  })
}

export function createPersonalMemoryTools(options: PersonalMemoryToolOptions = {}) {
  const memorySearch = Tool.define(
    "memory_search",
    Effect.succeed({
      description: MEMORY_SEARCH_DESCRIPTION,
      parameters: Schema.Unknown,
      jsonSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词（1–200 字）" },
          kind: { type: "string", enum: [...MEMORY_KINDS], description: "可选：限定资料类别" },
          scope: {
            type: "string",
            description: "可选：限定作用域（global / scenario:<标签> / project:<项目 id>）",
          },
        },
        required: ["query"],
      } as JSONSchema7,
      execute: (args: unknown, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const execution = yield* resolveToolIdentity(options)
          if (execution === null) return unauthenticatedResult()
          const sessionID = String(ctx.sessionID)
          return yield* Effect.gen(function* () {
            const projectArchived = yield* resolveProjectArchived(options, execution, sessionID)
            const queryOptions = libraryOptions(options, execution, sessionID, projectArchived)
            const exit = yield* Effect.exit(searchMemory(searchInputOf(args), queryOptions))
            if (Exit.isFailure(exit)) {
              return toolResult(
                "检索个人记忆失败",
                safeOutputOfFailure(
                  "memory_search",
                  options,
                  sessionID,
                  execution.identity.userId,
                  Cause.squash(exit.cause),
                ),
              )
            }
            const result: MemorySearchResult = exit.value
            return toolResult("检索个人记忆完成", result.output)
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(
                toolResult(
                  "检索个人记忆失败",
                  safeOutputOfFailure(
                    "memory_search",
                    options,
                    sessionID,
                    execution.identity.userId,
                    Cause.squash(cause),
                  ),
                ),
              ),
            ),
          )
        }).pipe(Effect.orDie),
    }),
  )

  const memoryGet = Tool.define(
    "memory_get",
    Effect.succeed({
      description: MEMORY_GET_DESCRIPTION,
      parameters: Schema.Unknown,
      jsonSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "资料条目 id（pm_ 开头）" },
        },
        required: ["id"],
      } as JSONSchema7,
      execute: (args: unknown, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const execution = yield* resolveToolIdentity(options)
          if (execution === null) return unauthenticatedResult()
          const sessionID = String(ctx.sessionID)
          return yield* Effect.gen(function* () {
            const projectArchived = yield* resolveProjectArchived(options, execution, sessionID)
            const queryOptions = libraryOptions(options, execution, sessionID, projectArchived)
            const exit = yield* Effect.exit(getMemory((isRecord(args) ? args : { id: "" }) as { id: string }, queryOptions))
            if (Exit.isFailure(exit)) {
              return toolResult(
                "读取个人记忆失败",
                safeOutputOfFailure(
                  "memory_get",
                  options,
                  sessionID,
                  execution.identity.userId,
                  Cause.squash(exit.cause),
                ),
              )
            }
            const result: MemoryGetResult = exit.value
            return toolResult("读取个人记忆完成", result.output)
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(
                toolResult(
                  "读取个人记忆失败",
                  safeOutputOfFailure(
                    "memory_get",
                    options,
                    sessionID,
                    execution.identity.userId,
                    Cause.squash(cause),
                  ),
                ),
              ),
            ),
          )
        }).pipe(Effect.orDie),
    }),
  )

  const memoryPropose = Tool.define(
    "memory_propose",
    Effect.succeed({
      description: MEMORY_PROPOSE_DESCRIPTION,
      parameters: Schema.Unknown,
      jsonSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["create", "corroborate", "refine", "correct"] },
          kind: { type: "string" },
          kind_reason: { type: "string" },
          scope: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
          source: {
            type: "object",
            properties: { type: { type: "string", enum: ["conversation", "project"] }, ref: { type: "string" } },
            required: ["type", "ref"],
          },
          confidence: { type: "string", enum: ["CONFIRMED", "INFERRED"] },
          applicable_when: { type: "string" },
          not_applicable_when: { type: "string" },
          target_entry_id: { type: "string" },
        },
      } as JSONSchema7,
      execute: (args: unknown, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const execution = yield* resolveToolIdentity(options)
          if (execution === null) return unauthenticatedResult()
          const sessionID = String(ctx.sessionID)
          const messageID = String(ctx.messageID)
          return yield* Effect.gen(function* () {
            const userId = execution.identity.userId
            const config = options.config ?? personalMemoryConfig(execution.env)
            const sessionOptions = {
              ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
              ...(options.log !== undefined ? { log: options.log } : {}),
            }
            const fail = (code: string, message: string) =>
              toolResult("提交个人记忆提议失败", toolFailure(code, message))

            // ① 会话调用上限：达到上限不接收、不写文件、不写元数据、不计次。
            const current = yield* readPersonalMemorySessionState(sessionID, sessionOptions)
            if (current.proposeCalls >= config.proposeCallLimit) {
              return fail(SESSION_LIMIT_REACHED_CODE, SESSION_LIMIT_REACHED_MESSAGE)
            }
            // 通过上限检查后立即计次，后续任何失败/去重/拦截都保留本次计数。
            const stateAfter = yield* updatePersonalMemorySessionState(
              sessionID,
              (state) => ({ ...state, proposeCalls: state.proposeCalls + 1 }),
              sessionOptions,
            )

            const record = isRecord(args) ? args : null

            // ② fingerprint 去重：已 rejected/confirmed 的同 fingerprint 提议直接返回，
            //    不调模型、不写新文件/审计、不弹卡（本次调用次数已计入）。
            if (
              record !== null &&
              typeof record.kind === "string" &&
              typeof record.scope === "string" &&
              typeof record.title === "string" &&
              typeof record.body === "string"
            ) {
              const fingerprint = computeProposalFingerprint({
                kind: record.kind,
                scope: record.scope,
                title: record.title,
                body: record.body,
              })
              const listed = yield* Effect.promise(() =>
                listProposalRecords(execution.root, userId, {
                  ...(options.deps !== undefined ? { deps: options.deps } : {}),
                  ...(options.log !== undefined ? { log: options.log } : {}),
                }),
              )
              if (!listed.ok) return fail("read_failed", TOOL_READ_FAILED_MESSAGE)
              const duplicate = listed.proposals.find(
                (item) =>
                  item.fingerprint === fingerprint &&
                  (item.state === "rejected" || item.state === "confirmed"),
              )
              if (duplicate !== undefined) {
                return toolResult(
                  "个人记忆提议已存在",
                  JSON.stringify({
                    ok: true,
                    deduped: true,
                    state: duplicate.state,
                    message: DEDUPE_MESSAGE,
                  }),
                )
              }
            }

            if (record === null) return fail("bad_request", "缺少提议动作")
            const rawAction = record.action
            if (typeof rawAction !== "string") return fail("bad_request", "缺少提议动作")
            const action = rawAction.trim().toLowerCase()
            if (!isProposalAction(action)) return fail("bad_request", "提议动作不合法")

            const gateFields = validateProposalGateFields({
              kind_reason: record.kind_reason,
              applicable_when: record.applicable_when,
              not_applicable_when: record.not_applicable_when,
            })
            if (!gateFields.ok) return fail(gateFields.code, gateFields.message)

            const sourceValue = record.source
            if (!isStrictProposalSource(sourceValue)) {
              return fail("invalid_source", "来源字段不合法")
            }

            const rawConfidence = record.confidence
            if (rawConfidence === undefined || rawConfidence === null) {
              return fail("bad_request", "缺少确认状态")
            }
            if (rawConfidence !== "CONFIRMED" && rawConfidence !== "INFERRED") {
              return fail("invalid_confidence", "确认状态不合法")
            }
            const confidence: Confidence = rawConfidence

            const content = validateProposalContent({
              kind: record.kind,
              scope: record.scope,
              title: record.title,
              body: record.body,
              source: sourceValue,
              confidence,
            })
            if (!content.ok) return fail(content.code, content.message)
            const source: ProposalSource = { type: sourceValue.type, ref: sourceValue.ref }

            const rawTarget = record.target_entry_id
            let targetId: string | null = null
            if (rawTarget !== undefined && rawTarget !== null) {
              if (typeof rawTarget !== "string" || !isEntryId(rawTarget)) {
                return fail("bad_request", "目标条目编号不合法")
              }
              targetId = rawTarget
            }
            if (action !== "create" && targetId === null) {
              return fail("bad_request", "缺少目标条目")
            }
            if (targetId !== null) {
              const located = yield* Effect.promise(() =>
                locateActiveEntry(
                  execution.root,
                  userId,
                  targetId,
                  options.deps !== undefined ? { deps: options.deps } : {},
                  {
                    unknownId: "bad_request",
                    unknownIdMessage: "目标条目编号不合法",
                    inactiveMessage: "未找到相关内容",
                    notFoundMessage: "未找到相关内容",
                  },
                ),
              )
              if (!located.ok) {
                if (located.code === "invalid_state" || located.code === "not_found") {
                  return fail("not_found", "未找到相关内容")
                }
                if (located.code === "read_failed") {
                  return fail("read_failed", TOOL_READ_FAILED_MESSAGE)
                }
                return fail(located.code, located.message)
              }
            }

            // ③ 非事实前置闸：确定性扫描（含本地专名）+ 模型判定（测试注入桩）；拦截不落盘。
            const knownNames = yield* collectKnownNames(options, execution, sessionID)
            const judge = yield* resolveJudge(options)
            const checkResult: CheckResult = yield* Effect.promise(() =>
              evaluateNonFactGate(
                {
                  title: content.title,
                  body: content.body,
                  kind: content.kind,
                  kind_reason: gateFields.kind_reason,
                  applicable_when: gateFields.applicable_when,
                  not_applicable_when: gateFields.not_applicable_when,
                  knownNames,
                },
                judge,
              ),
            )
            if (checkResult.nonFact === "blocked") {
              return fail("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
            }

            // ④ 入库与审计：project_id / pre_approved / message_id / session_id / check_result
            //    一律由平台补齐，忽略模型传入的同名字段。
            const audit = yield* resolveAuditOptions(options, execution)
            const created = yield* Effect.promise(() =>
              createProposal(
                execution.root,
                userId,
                {
                  action,
                  kind: content.kind,
                  kind_reason: gateFields.kind_reason,
                  scope: content.scope,
                  title: content.title,
                  body: content.body,
                  source,
                  confidence,
                  applicable_when: gateFields.applicable_when,
                  not_applicable_when: gateFields.not_applicable_when,
                  target_entry_id: targetId,
                  check_result: checkResult,
                  project_id: execution.identity.projectId,
                  pre_approved: stateAfter.rememberActive === true,
                  message_id: messageID,
                  session_id: sessionID,
                },
                {
                  env: execution.env,
                  config,
                  ...(options.now !== undefined ? { now: options.now } : {}),
                  ...(options.deps !== undefined ? { deps: options.deps } : {}),
                  ...(options.log !== undefined ? { log: options.log } : {}),
                  ...(audit !== undefined ? { audit } : {}),
                },
              ),
            )
            if (!created.ok) {
              if (created.code === "non_fact_blocked") {
                return fail("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
              }
              if (created.code === "not_found") return fail("not_found", "未找到相关内容")
              if (created.code === "read_failed") {
                return fail("read_failed", TOOL_READ_FAILED_MESSAGE)
              }
              return fail(created.code, created.message)
            }
            if (created.deduped) {
              return toolResult(
                "个人记忆提议已存在",
                JSON.stringify({
                  ok: true,
                  deduped: true,
                  state: created.state,
                  message: DEDUPE_MESSAGE,
                }),
              )
            }

            // ⑤ 是否弹卡：领域库单一公式（工具与 HTTP 确认路径共用，`#002-06`）。
            const preApproved = stateAfter.rememberActive === true
            const decision = decideProposeCard({
              proposeCallsAfter: stateAfter.proposeCalls,
              preApproved,
              cardsShown: stateAfter.cardsShown,
              rejectStreak: stateAfter.rejectStreak,
              cardsPerSession: config.cardsPerSession,
            })
            const card = decision.card
            if (decision.cardsShownAfter > stateAfter.cardsShown) {
              yield* updatePersonalMemorySessionState(
                sessionID,
                (state) => ({ ...state, cardsShown: state.cardsShown + 1 }),
                sessionOptions,
              )
            }

            // ⑥ 只返回 proposal_id / state / card，绝不回显标题、正文、来源 ref。
            return toolResult(
              "提交个人记忆提议完成",
              JSON.stringify({
                ok: true,
                proposal_id: created.proposal_id,
                state: "pending",
                card,
              }),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(
                toolResult(
                  "提交个人记忆提议失败",
                  safeOutputOfProposeFailure(
                    options,
                    sessionID,
                    execution.identity.userId,
                    Cause.squash(cause),
                  ),
                ),
              ),
            ),
          )
        }).pipe(Effect.orDie),
    }),
  )

  const workFootprintSummary = Tool.define(
    "work_footprint_summary",
    Effect.succeed({
      description: WORK_FOOTPRINT_SUMMARY_DESCRIPTION,
      parameters: Schema.Unknown,
      jsonSchema: {
        type: "object",
        properties: {},
      } as JSONSchema7,
      execute: (_args: unknown, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const execution = yield* resolveToolIdentity(options)
          if (execution === null) return unauthenticatedResult()
          const sessionID = String(ctx.sessionID)

          // ① 偏好先于预算读取：off 直接 disabled，不读/不扣预算、不派生。
          const preference = yield* resolveFootprintPreference(options, execution, sessionID)
          if (preference === "off") {
            return toolResult(
              WORK_FOOTPRINT_DISABLED_MESSAGE,
              toolFailure(WORK_FOOTPRINT_DISABLED_CODE, WORK_FOOTPRINT_DISABLED_MESSAGE),
            )
          }

          const budgetBase = {
            ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
            ...(options.config !== undefined ? { config: options.config } : {}),
            env: execution.env,
            ...(options.log !== undefined ? { log: options.log } : {}),
          }

          // ② 先检查预算上限，达上限不派生、不增计数。
          const snapshot = yield* readBudgetSnapshot(sessionID, budgetBase)
          if (snapshot.remaining <= 0) {
            return toolResult("工作足迹查询失败", BUDGET_EXHAUSTED_OUTPUT)
          }

          // ③ 委托 footprint 领域接口（T016 替换实现；当前为最小桩）。
          const reader = options.footprint ?? getWorkFootprintSummary
          const footprintInput: WorkFootprintSummaryInput = {
            root: execution.root,
            userId: execution.identity.userId,
            env: execution.env,
            ...(options.now !== undefined ? { now: options.now } : {}),
            ...(options.config !== undefined ? { config: options.config } : {}),
            ...(options.deps !== undefined ? { deps: options.deps } : {}),
            ...(options.log !== undefined ? { log: options.log } : {}),
          }
          const derivedExit = yield* Effect.promise(() => reader(footprintInput)).pipe(Effect.exit)
          if (Exit.isFailure(derivedExit)) {
            if (options.log !== undefined) {
              options.log(WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE, {
                session_id: sessionID,
                user_id: execution.identity.userId,
                error_code: errorCodeOf(Cause.squash(derivedExit.cause)) ?? "read_failed",
              })
            }
            return toolResult(
              "工作足迹查询失败",
              toolFailure(WORK_FOOTPRINT_READ_FAILED_CODE, WORK_FOOTPRINT_READ_FAILED_MESSAGE),
            )
          }
          const derived = derivedExit.value
          if (!derived.ok) {
            if (derived.code === WORK_FOOTPRINT_DISABLED_CODE) {
              return toolResult(
                WORK_FOOTPRINT_DISABLED_MESSAGE,
                toolFailure(WORK_FOOTPRINT_DISABLED_CODE, WORK_FOOTPRINT_DISABLED_MESSAGE),
              )
            }
            if (options.log !== undefined) {
              options.log(WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE, {
                session_id: sessionID,
                user_id: execution.identity.userId,
                error_code: derived.code,
              })
            }
            return toolResult(
              "工作足迹查询失败",
              toolFailure(WORK_FOOTPRINT_READ_FAILED_CODE, WORK_FOOTPRINT_READ_FAILED_MESSAGE),
            )
          }

          const summary = typeof derived.summary === "string" ? derived.summary : ""
          const candidate = fitFootprintOutput(summary, WORK_FOOTPRINT_MAX_CHARS)
          if (candidate === null) {
            if (options.log !== undefined) {
              options.log(WORK_FOOTPRINT_READ_FAILED_LOG_MESSAGE, {
                session_id: sessionID,
                user_id: execution.identity.userId,
                error_code: "summary_too_large",
              })
            }
            return toolResult(
              "工作足迹查询失败",
              toolFailure(WORK_FOOTPRINT_READ_FAILED_CODE, WORK_FOOTPRINT_READ_FAILED_MESSAGE),
            )
          }

          // ④ 计入单会话预算；预算内截断时仍保持合法 JSON 且总长 ≤300。
          const budgetResult = yield* applySessionBudget(sessionID, candidate, {
            ...budgetBase,
            shrink: (maxContentChars) =>
              fitFootprintOutput(summary, Math.min(WORK_FOOTPRINT_MAX_CHARS, maxContentChars)),
          })
          if (options.log !== undefined) {
            options.log(WORK_FOOTPRINT_COMPLETED_LOG_MESSAGE, {
              session_id: sessionID,
              user_id: execution.identity.userId,
              returned_chars: budgetResult.chars,
              truncated: budgetResult.truncated,
              budget_exhausted: !budgetResult.ok,
            })
          }
          return toolResult(
            budgetResult.ok ? "工作足迹汇总完成" : "工作足迹查询失败",
            budgetResult.output,
          )
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(
              toolResult(
                "工作足迹查询失败",
                safeOutputOfFootprintFailure(options, String(ctx.sessionID), undefined, Cause.squash(cause)),
              ),
            ),
          ),
          Effect.orDie,
        ),
    }),
  )

  return {
    memory_search: memorySearch,
    memory_get: memoryGet,
    memory_propose: memoryPropose,
    work_footprint_summary: workFootprintSummary,
  }
}

const defaults = createPersonalMemoryTools()

export const MemorySearchTool = defaults.memory_search
export const MemoryGetTool = defaults.memory_get
export const MemoryProposeTool = defaults.memory_propose
export const WorkFootprintSummaryTool = defaults.work_footprint_summary

export const PersonalMemoryTools = {
  memory_search: MemorySearchTool,
  memory_get: MemoryGetTool,
  memory_propose: MemoryProposeTool,
  work_footprint_summary: WorkFootprintSummaryTool,
} as const
