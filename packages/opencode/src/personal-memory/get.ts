/**
 * 027 · memory_get 领域核心（C-TOOL-2 / FR-031 / plan §7.5）。
 *
 * 仅允许读取本人 `memory/{experiences,procedures,knowledge,methods}` 下 `status=active`
 * 且作用域兼容的资料条目（可见性复用 `isVisibleMemoryEntry` / `residentEntryMatchesContext`
 * 单一判定）。`rules/`、停用、被替代、归档、`_inbox`、其他用户、不存在、畸形 id 一律返回
 * 同一 `not_found` 固定响应，不泄露存在性。
 *
 * 输出字段固定 `{ ok, id, title, kind, scope, body, updated_at }`，绝不输出 `source` / `ref`；
 * 序列化后总长 ≤ 2000，超出时保持字段完整、按 Unicode 码点截断 `body` 并置 `truncated: true`。
 * 同会话重复读取同一 id 且 `updated_at` 未变 ⇒ 固定短语「未变化，见前文」+ id。
 *
 * 预算与 C-TOOL-0 一致：所有响应经 `applySessionBudget` 计入单会话检索预算；余量不足时
 * 保持字段完整收缩 `body`（+尾部预算说明），放不下则 `budget_exhausted`。
 */

import { Cause, Effect, Exit } from "effect"
import {
  BUDGET_EXHAUSTED_CODE,
  BUDGET_EXHAUSTED_OUTPUT,
  applySessionBudget,
  readBudgetSnapshot,
  type SessionBudgetResult,
} from "./budget"
import { isMemoryKind, type MemoryKind } from "./constants"
import { charLength } from "./frontmatter"
import { readIndex } from "./index-store"
import { entryRelativePath, isEntryId } from "./paths"
import {
  isVisibleMemoryEntry,
  jsonTextOfBudgetOutput,
  logFixed,
  resolveLibraryContext,
  type LibraryQueryOptions,
} from "./search"
import { errorCodeOf, readEntry } from "./storage"
import type { Entry, PersonalMemoryScope } from "./types"

export const GET_MAX_CHARS = 2000
export const GET_UNCHANGED_MESSAGE = "未变化，见前文" as const
export const GET_NOT_FOUND_CODE = "not_found" as const
export const GET_NOT_FOUND_MESSAGE = "未找到相关内容"
export const GET_READ_FAILED_CODE = "read_failed" as const
export const GET_READ_FAILED_MESSAGE = "读取个人记忆失败，请稍后再试"
export const GET_COMPLETED_LOG_MESSAGE = "[personal-memory] 读取完成"
export const GET_READ_FAILED_LOG_MESSAGE = "[personal-memory] 读取失败"

export interface GetInput {
  readonly id: string
}

export type GetOptions = LibraryQueryOptions

export interface MemoryGetSuccessResponse {
  readonly ok: true
  readonly id: string
  readonly title: string
  readonly kind: MemoryKind
  readonly scope: PersonalMemoryScope
  readonly body: string
  readonly updated_at: string
  /** 仅当正文在 2000 字上限或会话预算内被截断时出现。 */
  readonly truncated?: true
}

export interface MemoryGetUnchangedResponse {
  readonly ok: true
  readonly unchanged: true
  readonly message: typeof GET_UNCHANGED_MESSAGE
  readonly id: string
}

export interface MemoryGetFailureResponse {
  readonly ok: false
  readonly code: "not_found" | "read_failed" | "budget_exhausted"
  readonly message: string
}

export type MemoryGetResponse =
  | MemoryGetSuccessResponse
  | MemoryGetUnchangedResponse
  | MemoryGetFailureResponse

export interface MemoryGetResult {
  /** 逻辑是否成功（响应 `ok`）。 */
  readonly ok: boolean
  /** 与 `output`（去掉尾部预算说明后的 JSON）解析结果同源。 */
  readonly response: MemoryGetResponse
  /** 实际返回给模型的完整字符串（计费口径）。 */
  readonly output: string
  readonly chars: number
  /** 仅表示是否发生预算截断（2000 字上限截断看 `response.truncated`，与 search 口径一致）。 */
  readonly truncated: boolean
  readonly used: number
  readonly budget: number
}

const NOT_FOUND_RESPONSE: MemoryGetFailureResponse = {
  ok: false,
  code: GET_NOT_FOUND_CODE,
  message: GET_NOT_FOUND_MESSAGE,
}

function readFailedResponse(): MemoryGetFailureResponse {
  return {
    ok: false,
    code: GET_READ_FAILED_CODE,
    message: GET_READ_FAILED_MESSAGE,
  }
}

function budgetApplyBase(options: GetOptions) {
  return {
    sessions: options.sessions,
    config: options.config,
    env: options.env,
    log: options.log,
  }
}

function resultFromOutput(
  output: string,
  meta: {
    readonly chars: number
    readonly truncated: boolean
    readonly used: number
    readonly budget: number
  },
): MemoryGetResult {
  const response = JSON.parse(jsonTextOfBudgetOutput(output)) as MemoryGetResponse
  return {
    ok: response.ok,
    response,
    output,
    chars: meta.chars,
    truncated: meta.truncated,
    used: meta.used,
    budget: meta.budget,
  }
}

function exhaustedResult(used: number, budget: number): MemoryGetResult {
  return resultFromOutput(BUDGET_EXHAUSTED_OUTPUT, {
    chars: 0,
    truncated: false,
    used,
    budget,
  })
}

function resultFromBudget(budgetResult: SessionBudgetResult): MemoryGetResult {
  return resultFromOutput(budgetResult.output, {
    chars: budgetResult.chars,
    truncated: budgetResult.truncated,
    used: budgetResult.used,
    budget: budgetResult.budget,
  })
}

/** 固定形状响应（not_found / read_failed / 未变短语）不可截半：放不下即 budget_exhausted。 */
function finalizeFixed(
  options: GetOptions,
  response: MemoryGetFailureResponse | MemoryGetUnchangedResponse,
): Effect.Effect<MemoryGetResult> {
  const candidate = JSON.stringify(response)
  return applySessionBudget(options.sessionID, candidate, {
    ...budgetApplyBase(options),
    shrink: () => null,
  }).pipe(Effect.map(resultFromBudget))
}

function serializeGetSuccess(entry: Entry, body: string, truncated: boolean): string {
  const object: Record<string, unknown> = {
    ok: true,
    id: entry.id,
    title: entry.title,
    kind: entry.kind,
    scope: entry.scope,
    body,
    updated_at: entry.updated_at,
  }
  if (truncated) object["truncated"] = true
  return JSON.stringify(object)
}

interface FittedGetBody {
  readonly body: string
  readonly candidate: string
  readonly truncated: boolean
}

/**
 * 在 `maxChars` 序列化总长预算内拟合正文：
 * 先尝试全文（`forceTruncated=false` 时）；放不下则在码点前缀上二分找最长可容纳正文，
 * 置 `truncated: true`。连空正文都放不下返回 null（由调用方转 budget_exhausted / 失败）。
 */
function fitGetBody(
  entry: Entry,
  sourceBody: string,
  maxChars: number,
  forceTruncated: boolean,
): FittedGetBody | null {
  if (!forceTruncated) {
    const full = serializeGetSuccess(entry, sourceBody, false)
    if (charLength(full) <= maxChars) {
      return { body: sourceBody, candidate: full, truncated: false }
    }
  }
  const chars = Array.from(sourceBody)
  let low = 0
  let high = chars.length
  let best: FittedGetBody | null = null
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const body = chars.slice(0, mid).join("")
    const candidate = serializeGetSuccess(entry, body, true)
    if (charLength(candidate) <= maxChars) {
      best = { body, candidate, truncated: true }
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

function returnedCountOf(result: MemoryGetResult): number {
  return result.response.ok ? 1 : 0
}

function logGetResult(options: GetOptions, result: MemoryGetResult): void {
  const response = result.response
  const budgetExhausted = !response.ok && response.code === BUDGET_EXHAUSTED_CODE
  const unchanged = response.ok && "unchanged" in response
  const errorCode = !response.ok && response.code !== BUDGET_EXHAUSTED_CODE ? response.code : undefined
  logFixed(options, GET_COMPLETED_LOG_MESSAGE, {
    session_id: options.sessionID,
    returned_chars: result.chars,
    returned_count: returnedCountOf(result),
    unchanged,
    truncated: result.truncated,
    budget_exhausted: budgetExhausted,
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
  })
}

function normalizeRequestedId(input: GetInput): string | null {
  const raw = (input as { readonly id?: unknown } | undefined)?.id
  return typeof raw === "string" && isEntryId(raw) ? raw : null
}

export const getMemory = (
  input: GetInput,
  options: GetOptions,
): Effect.Effect<MemoryGetResult> => {
  const run = Effect.gen(function* () {
    const snapshot = yield* readBudgetSnapshot(options.sessionID, options)
    if (snapshot.remaining <= 0) {
      return exhaustedResult(snapshot.used, snapshot.budget)
    }

    const id = normalizeRequestedId(input)
    if (id === null) {
      return yield* finalizeFixed(options, NOT_FOUND_RESPONSE)
    }

    const contextExit = yield* Effect.promise(() => resolveLibraryContext(options)).pipe(Effect.exit)
    if (Exit.isFailure(contextExit)) {
      logFixed(options, GET_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: errorCodeOf(Cause.squash(contextExit.cause)) ?? "context_failed",
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const context = contextExit.value

    const indexExit = yield* Effect.promise(() =>
      readIndex(options.root, options.userId, {
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.config !== undefined ? { config: options.config } : {}),
        ...(options.log !== undefined ? { log: options.log } : {}),
      }),
    ).pipe(Effect.exit)
    if (Exit.isFailure(indexExit)) {
      logFixed(options, GET_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: errorCodeOf(Cause.squash(indexExit.cause)) ?? "index_failed",
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const indexResult = indexExit.value
    if (!indexResult.ok) {
      logFixed(options, GET_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: indexResult.code,
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const index = indexResult.index

    const indexed = Object.prototype.hasOwnProperty.call(index.entries, id)
      ? index.entries[id]
      : undefined
    if (
      indexed === undefined ||
      indexed.id !== id ||
      !isMemoryKind(indexed.kind) ||
      indexed.status !== "active" ||
      indexed.path !== entryRelativePath(indexed.kind as MemoryKind, id) ||
      !isVisibleMemoryEntry(indexed, context)
    ) {
      return yield* finalizeFixed(options, NOT_FOUND_RESPONSE)
    }

    const read = yield* Effect.promise(() =>
      readEntry(options.root, options.userId, indexed.kind, id, {
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
        ...(options.log !== undefined ? { log: options.log } : {}),
      }),
    )
    if (read.status === "empty") {
      return yield* finalizeFixed(options, NOT_FOUND_RESPONSE)
    }
    if (read.status === "read_failed") {
      logFixed(options, GET_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: read.reason,
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const entry = read.entry
    if (entry.id !== id || !isVisibleMemoryEntry(entry, context)) {
      return yield* finalizeFixed(options, NOT_FOUND_RESPONSE)
    }

    // 同会话重复读取同一 id 且 updated_at 未变 → 固定短语「未变化，见前文」+ id（仍计字符数）
    const cached = snapshot.state.lastGetCache
    if (cached !== null && cached.id === entry.id && cached.updatedAt === entry.updated_at) {
      const unchanged: MemoryGetUnchangedResponse = {
        ok: true,
        unchanged: true,
        message: GET_UNCHANGED_MESSAGE,
        id: entry.id,
      }
      const budgetResult = yield* applySessionBudget(
        options.sessionID,
        JSON.stringify(unchanged),
        {
          ...budgetApplyBase(options),
          shrink: () => null,
          mutate: (state, charge) => ({
            ...state,
            lastGetCache: {
              id: entry.id,
              updatedAt: entry.updated_at,
              indexVersion: index.version,
              chars: charge.chars,
            },
          }),
        },
      )
      return resultFromBudget(budgetResult)
    }

    const logical = fitGetBody(entry, entry.body, GET_MAX_CHARS, false)
    if (logical === null) {
      logFixed(options, GET_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: "entry_too_large",
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }

    const budgetResult = yield* applySessionBudget(options.sessionID, logical.candidate, {
      ...budgetApplyBase(options),
      shrink: (maxContentChars) => {
        const fitted = fitGetBody(entry, logical.body, maxContentChars, true)
        return fitted === null ? null : fitted.candidate
      },
      mutate: (state, charge) => ({
        ...state,
        lastGetCache: {
          id: entry.id,
          updatedAt: entry.updated_at,
          indexVersion: index.version,
          chars: charge.chars,
        },
      }),
    })
    return resultFromBudget(budgetResult)
  })

  return Effect.gen(function* () {
    const result = yield* run
    logGetResult(options, result)
    return result
  })
}
