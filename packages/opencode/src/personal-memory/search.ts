/**
 * 027 · memory_search 领域核心（C-TOOL-1 / FR-030 / plan §7.5）。
 *
 * 数据来源仅 `memory/{experiences,procedures,knowledge,methods}` 下 `status=active` 且作用域
 * 兼容的资料条目（复用 `residentEntryMatchesContext` 单一判定）；索引取当前 `_index.json`
 * （缺失由 `readIndex` 重建），条目正文从磁盘文件读取。
 *
 * 匹配：query 去空白按空白拆词（去重、小写），标题/正文不区分大小写子串包含，任一命中；
 * 排序：命中词数降序 → 标题命中词数降序 → `updated_at` 降序 → `id` 升序；
 * K 默认 5、硬上限 10；输出字段仅 id/title/kind/scope/summary/updated_at；
 * 摘要 ≤150 字（超出取开头 149 字加「…」）。
 *
 * 预算与截断见 `budget.ts` / C-TOOL-0；本文件产出候选响应并统一经 `applySessionBudget`
 * 计数（实际返回字符数计入单会话预算）。
 */

import { Cause, Effect, Exit } from "effect"
import { BUDGET_EXHAUSTED_CODE, BUDGET_EXHAUSTED_MESSAGE, BUDGET_EXHAUSTED_OUTPUT, BUDGET_TRUNCATED_NOTE, applySessionBudget, readBudgetSnapshot, type BudgetOptions, type SessionBudgetResult } from "./budget"
import { isMemoryKind, type MemoryKind, type ScenarioTag } from "./constants"
import { charLength, isValidScope } from "./frontmatter"
import { readIndex } from "./index-store"
import { entryRelativePath, isEntryId } from "./paths"
import { residentEntryMatchesContext, type ResidentContext } from "./resident-usage"
import { scenarioTagsOf, type ScenarioOptions } from "./scenario"
import { errorCodeOf, readEntry, type LogFn, type StorageDeps } from "./storage"
import type { Entry, PersonalMemoryScope } from "./types"

export const SEARCH_DEFAULT_K = 5
export const SEARCH_MAX_K = 10
export const SEARCH_MAX_CHARS = 1000
export const SEARCH_QUERY_MAX_CHARS = 200
export const SEARCH_SUMMARY_MAX_CHARS = 150
export const SEARCH_UNCHANGED_MESSAGE = "结果未变，见前次" as const
export const SEARCH_BAD_REQUEST_CODE = "bad_request" as const
export const SEARCH_BAD_REQUEST_MESSAGE = "查询参数不合法"
export const SEARCH_READ_FAILED_CODE = "read_failed" as const
export const SEARCH_READ_FAILED_MESSAGE = "读取个人记忆失败，请稍后再试"
export const SEARCH_READ_FAILED_LOG_MESSAGE = "[personal-memory] 检索读取失败"
export const SEARCH_COMPLETED_LOG_MESSAGE = "[personal-memory] 检索完成"

export interface SearchInput {
  readonly query: string
  readonly kind?: string
  readonly scope?: string
  /** 领域层 K（C-TOOL-1 无 limit 参数；仅供内部/测试，硬上限 10）。 */
  readonly k?: number
}

export interface LibraryQueryOptions extends BudgetOptions {
  readonly root: string
  readonly userId: string
  readonly sessionID: string
  readonly projectId?: string | null
  readonly scenarioTags?: readonly ScenarioTag[] | readonly string[]
  readonly projectArchived?: boolean
  readonly deps?: StorageDeps
  readonly log?: LogFn
  readonly now?: () => Date
  readonly scenario?: ScenarioOptions
}

export type SearchOptions = LibraryQueryOptions

export interface MemorySearchItem {
  readonly id: string
  readonly title: string
  readonly kind: MemoryKind
  readonly scope: PersonalMemoryScope
  readonly summary: string
  readonly updated_at: string
}

export interface MemorySearchSuccessResponse {
  readonly ok: true
  readonly query: string
  readonly total: number
  readonly returned: number
  readonly truncated: boolean
  readonly items: readonly MemorySearchItem[]
}

export interface MemorySearchEmptyResponse {
  readonly ok: true
  readonly total: 0
  readonly returned: 0
  readonly items: readonly []
}

export interface MemorySearchUnchangedResponse {
  readonly ok: true
  readonly unchanged: true
  readonly message: typeof SEARCH_UNCHANGED_MESSAGE
  readonly ids: readonly string[]
}

export interface MemorySearchFailureResponse {
  readonly ok: false
  readonly code: "bad_request" | "read_failed" | "budget_exhausted"
  readonly message: string
}

export type MemorySearchResponse =
  | MemorySearchSuccessResponse
  | MemorySearchEmptyResponse
  | MemorySearchUnchangedResponse
  | MemorySearchFailureResponse

export interface MemorySearchResult {
  /** 逻辑是否成功（响应 `ok`）。 */
  readonly ok: boolean
  /** 与 `output`（JSON 字符串）解析结果同源。 */
  readonly response: MemorySearchResponse
  /** 实际返回给模型的完整字符串（计费口径）。 */
  readonly output: string
  readonly chars: number
  readonly truncated: boolean
  readonly used: number
  readonly budget: number
}

// ---------------------------------------------------------------------------
// 纯函数：校验 / 匹配 / 排序 / 摘要
// ---------------------------------------------------------------------------

export interface ValidatedSearchInput {
  readonly query: string
  readonly kind?: MemoryKind
  readonly scope?: PersonalMemoryScope
}

export type SearchInputValidation =
  | { readonly ok: true; readonly value: ValidatedSearchInput }
  | { readonly ok: false; readonly message: string }

export function validateSearchInput(input: SearchInput): SearchInputValidation {
  const rawQuery = typeof input.query === "string" ? input.query : ""
  const query = rawQuery.trim()
  const queryChars = charLength(query)
  if (queryChars < 1 || queryChars > SEARCH_QUERY_MAX_CHARS) {
    return { ok: false, message: SEARCH_BAD_REQUEST_MESSAGE }
  }
  let kind: MemoryKind | undefined
  if (input.kind !== undefined && input.kind !== null) {
    if (typeof input.kind !== "string" || !isMemoryKind(input.kind)) {
      return { ok: false, message: SEARCH_BAD_REQUEST_MESSAGE }
    }
    kind = input.kind
  }
  let scope: PersonalMemoryScope | undefined
  if (input.scope !== undefined && input.scope !== null) {
    if (typeof input.scope !== "string" || !isValidScope(input.scope)) {
      return { ok: false, message: SEARCH_BAD_REQUEST_MESSAGE }
    }
    scope = input.scope
  }
  return {
    ok: true,
    value: {
      query,
      ...(kind !== undefined ? { kind } : {}),
      ...(scope !== undefined ? { scope } : {}),
    },
  }
}

/** 按空白拆词并去重、转小写（多词 ANY 匹配的最小单位）。 */
export function tokenizeSearchQuery(query: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of query.trim().split(/\s+/)) {
    const token = part.toLowerCase()
    if (token.length === 0 || seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
  }
  return tokens
}

export interface SearchEntryScore {
  readonly entry: Entry
  readonly hits: number
  readonly titleHits: number
}

function compareSearchScores(left: SearchEntryScore, right: SearchEntryScore): number {
  if (left.hits !== right.hits) return right.hits - left.hits
  if (left.titleHits !== right.titleHits) return right.titleHits - left.titleHits
  if (left.entry.updated_at !== right.entry.updated_at) {
    return left.entry.updated_at < right.entry.updated_at ? 1 : -1
  }
  return left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0
}

/** 关键词不区分大小写包含匹配，返回命中条目及确定性排序。 */
export function scoreSearchEntries(entries: readonly Entry[], query: string): SearchEntryScore[] {
  const tokens = tokenizeSearchQuery(query)
  if (tokens.length === 0) return []
  const scored: SearchEntryScore[] = []
  for (const entry of entries) {
    const title = entry.title.toLowerCase()
    const body = entry.body.toLowerCase()
    let hits = 0
    let titleHits = 0
    for (const token of tokens) {
      const inTitle = title.includes(token)
      const inBody = body.includes(token)
      if (inTitle) titleHits += 1
      if (inTitle || inBody) hits += 1
    }
    if (hits > 0) scored.push({ entry, hits, titleHits })
  }
  scored.sort(compareSearchScores)
  return scored
}

export function matchSearchEntries(entries: readonly Entry[], query: string): Entry[] {
  return scoreSearchEntries(entries, query).map((item) => item.entry)
}

/** K 默认 5，硬上限 10（非法值回落默认；低于 1 取 1）。 */
export function resolveSearchK(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return SEARCH_DEFAULT_K
  return Math.min(SEARCH_MAX_K, Math.max(1, Math.floor(requested)))
}

export function selectSearchEntries(
  entries: readonly Entry[],
  query: string,
  requestedK?: number,
): { readonly total: number; readonly entries: Entry[] } {
  const matched = matchSearchEntries(entries, query)
  const k = resolveSearchK(requestedK)
  return { total: matched.length, entries: matched.slice(0, k) }
}

/** 正文摘要 ≤150 字；超出取开头 149 字加「…」（按 Unicode 码点，不劈开代理对）。 */
export function summaryOf(body: string): string {
  const chars = Array.from(body)
  if (chars.length <= SEARCH_SUMMARY_MAX_CHARS) return body
  return `${chars.slice(0, SEARCH_SUMMARY_MAX_CHARS - 1).join("")}…`
}

export type SearchableMemoryEntry = Pick<Entry, "kind" | "status" | "scope">

/** 资料类可见性单一判定：active + 仅资料 4 类 + 作用域兼容（与注入共用同一函数）。 */
export function isVisibleMemoryEntry(entry: SearchableMemoryEntry, context: ResidentContext): boolean {
  return (
    entry.status === "active" &&
    isMemoryKind(entry.kind) &&
    residentEntryMatchesContext(entry, context)
  )
}

// ---------------------------------------------------------------------------
// 共享：上下文解析 / 索引读取 / 固定字段日志 / 预算收口
// ---------------------------------------------------------------------------

const defaultLog: LogFn = (message, details) => {
  if (details === undefined) console.warn(message)
  else console.warn(message, details)
}

export function logFixed(
  options: Pick<LibraryQueryOptions, "log">,
  message: string,
  fields: Record<string, unknown>,
): void {
  ;(options.log ?? defaultLog)(message, fields)
}

/** 当前作用域上下文：无项目仅兼容 global；有项目时按需经 `scenarioTagsOf` 解析标签。 */
export async function resolveLibraryContext(options: LibraryQueryOptions): Promise<ResidentContext> {
  const projectId =
    typeof options.projectId === "string" && options.projectId.length > 0 ? options.projectId : null
  let scenarioTags: readonly string[]
  if (options.scenarioTags !== undefined) {
    scenarioTags = options.scenarioTags
  } else if (projectId === null) {
    scenarioTags = []
  } else {
    const scenarioOptions: ScenarioOptions = {
      ...(options.scenario ?? {}),
      env: options.scenario?.env ?? options.env,
    }
    scenarioTags = await scenarioTagsOf(projectId, scenarioOptions)
  }
  return {
    projectId,
    scenarioTags,
    ...(options.projectArchived !== undefined ? { projectArchived: options.projectArchived } : {}),
  }
}

function budgetApplyBase(options: LibraryQueryOptions) {
  return {
    sessions: options.sessions,
    config: options.config,
    env: options.env,
    log: options.log,
  }
}

function failureResponse(
  code: MemorySearchFailureResponse["code"],
  message: string,
): MemorySearchFailureResponse {
  return { ok: false, code, message }
}

export function budgetExhaustedResponse(): MemorySearchFailureResponse {
  return failureResponse(BUDGET_EXHAUSTED_CODE, BUDGET_EXHAUSTED_MESSAGE)
}

/** 预算截断时 `output` 是「JSON 正文 + 尾部预算说明」；解析响应时去掉固定说明后缀。 */
export function jsonTextOfBudgetOutput(output: string): string {
  return output.endsWith(BUDGET_TRUNCATED_NOTE)
    ? output.slice(0, output.length - BUDGET_TRUNCATED_NOTE.length)
    : output
}

function resultFromOutput(
  output: string,
  meta: {
    readonly chars: number
    readonly truncated: boolean
    readonly used: number
    readonly budget: number
  },
): MemorySearchResult {
  const response = JSON.parse(jsonTextOfBudgetOutput(output)) as MemorySearchResponse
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

function exhaustedResult(used: number, budget: number): MemorySearchResult {
  return resultFromOutput(BUDGET_EXHAUSTED_OUTPUT, {
    chars: 0,
    truncated: false,
    used,
    budget,
  })
}

export function resultFromBudget(budgetResult: SessionBudgetResult): MemorySearchResult {
  return resultFromOutput(budgetResult.output, {
    chars: budgetResult.chars,
    truncated: budgetResult.truncated,
    used: budgetResult.used,
    budget: budgetResult.budget,
  })
}

/** 固定形状响应（错误/空结果/未变短语）不可截半：放不下即 budget_exhausted。 */
function finalizeFixed(
  options: LibraryQueryOptions,
  response: MemorySearchResponse,
): Effect.Effect<MemorySearchResult> {
  const candidate = JSON.stringify(response)
  return applySessionBudget(options.sessionID, candidate, {
    ...budgetApplyBase(options),
    shrink: () => null,
  }).pipe(Effect.map(resultFromBudget))
}

function readFailedResponse(): MemorySearchFailureResponse {
  return failureResponse(SEARCH_READ_FAILED_CODE, SEARCH_READ_FAILED_MESSAGE)
}

// ---------------------------------------------------------------------------
// memory_search 主入口（Effect 版，支持 T014 在 Effect 上下文内 yield*）
// ---------------------------------------------------------------------------

function toSearchItem(entry: Entry): MemorySearchItem {
  return {
    id: entry.id,
    title: entry.title,
    kind: entry.kind as MemoryKind,
    scope: entry.scope,
    summary: summaryOf(entry.body),
    updated_at: entry.updated_at,
  }
}

/** 1000 字硬上限：超出时从尾部整条截断并附 `total` / `truncated: true`。 */
function serializeSearchSuccess(
  query: string,
  total: number,
  items: readonly MemorySearchItem[],
): string {
  const full = JSON.stringify({
    ok: true,
    query,
    total,
    returned: items.length,
    truncated: false,
    items,
  })
  if (charLength(full) <= SEARCH_MAX_CHARS) return full
  for (let count = items.length - 1; count >= 1; count -= 1) {
    const candidate = JSON.stringify({
      ok: true,
      query,
      total,
      returned: count,
      truncated: true,
      items: items.slice(0, count),
    })
    if (charLength(candidate) <= SEARCH_MAX_CHARS) return candidate
  }
  return JSON.stringify({ ok: true, query, total, returned: 0, truncated: true, items: [] })
}

function searchCacheOf(
  query: string,
  kind: MemoryKind | undefined,
  scope: PersonalMemoryScope | undefined,
  indexVersion: number,
  ids: readonly string[],
  chars: number,
) {
  return {
    query,
    ...(kind !== undefined ? { kind } : {}),
    ...(scope !== undefined ? { scope } : {}),
    indexVersion,
    ids: [...ids],
    chars,
  }
}

function returnedCountOf(result: MemorySearchResult): number {
  const response = result.response
  if (!response.ok) return 0
  if ("items" in response) return response.items.length
  if ("ids" in response) return response.ids.length
  return 0
}

function logSearchResult(options: SearchOptions, result: MemorySearchResult): void {
  const response = result.response
  const budgetExhausted = !response.ok && response.code === "budget_exhausted"
  const unchanged = response.ok && "unchanged" in response
  const errorCode = !response.ok && response.code !== "budget_exhausted" ? response.code : undefined
  logFixed(options, SEARCH_COMPLETED_LOG_MESSAGE, {
    session_id: options.sessionID,
    returned_chars: result.chars,
    returned_count: returnedCountOf(result),
    unchanged,
    truncated: result.truncated,
    budget_exhausted: budgetExhausted,
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
  })
}

export const searchMemory = (
  input: SearchInput,
  options: SearchOptions,
): Effect.Effect<MemorySearchResult> => {
  const run = Effect.gen(function* () {
    const snapshot = yield* readBudgetSnapshot(options.sessionID, options)
    if (snapshot.remaining <= 0) {
      return exhaustedResult(snapshot.used, snapshot.budget)
    }

    const validated = validateSearchInput(input)
    if (!validated.ok) {
      return yield* finalizeFixed(options, failureResponse(SEARCH_BAD_REQUEST_CODE, validated.message))
    }
    const { query, kind, scope } = validated.value

    const contextExit = yield* Effect.promise(() => resolveLibraryContext(options)).pipe(Effect.exit)
    if (Exit.isFailure(contextExit)) {
      logFixed(options, SEARCH_READ_FAILED_LOG_MESSAGE, {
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
      logFixed(options, SEARCH_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: errorCodeOf(Cause.squash(indexExit.cause)) ?? "index_failed",
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const indexResult = indexExit.value
    if (!indexResult.ok) {
      logFixed(options, SEARCH_READ_FAILED_LOG_MESSAGE, {
        session_id: options.sessionID,
        error_code: indexResult.code,
      })
      return yield* finalizeFixed(options, readFailedResponse())
    }
    const index = indexResult.index

    // 同会话同条件且索引版本未变 → 固定短语 + 上次实际返回的 ids（仍计字符数）
    const cached = snapshot.state.lastSearchCache
    if (
      cached !== null &&
      cached.query === query &&
      (cached.kind ?? undefined) === kind &&
      (cached.scope ?? undefined) === scope &&
      cached.indexVersion === index.version
    ) {
      const unchanged: MemorySearchUnchangedResponse = {
        ok: true,
        unchanged: true,
        message: SEARCH_UNCHANGED_MESSAGE,
        ids: [...cached.ids],
      }
      const candidate = JSON.stringify(unchanged)
      const budgetResult = yield* applySessionBudget(options.sessionID, candidate, {
        ...budgetApplyBase(options),
        shrink: () => null,
        mutate: (state, charge) => ({
          ...state,
          lastSearchCache: searchCacheOf(
            cached.query,
            cached.kind as MemoryKind | undefined,
            cached.scope as PersonalMemoryScope | undefined,
            cached.indexVersion,
            cached.ids,
            charge.chars,
          ),
        }),
      })
      return resultFromBudget(budgetResult)
    }

    const candidates = Object.values(index.entries)
      .filter((indexEntry) => {
        if (indexEntry.status !== "active") return false
        if (!isMemoryKind(indexEntry.kind)) return false
        if (!isEntryId(indexEntry.id)) return false
        if (indexEntry.path !== entryRelativePath(indexEntry.kind as MemoryKind, indexEntry.id)) {
          return false
        }
        if (!isVisibleMemoryEntry(indexEntry, context)) return false
        if (kind !== undefined && indexEntry.kind !== kind) return false
        if (scope !== undefined && indexEntry.scope !== scope) return false
        return true
      })
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))

    const entries: Entry[] = []
    for (const indexEntry of candidates) {
      const read = yield* Effect.promise(() =>
        readEntry(options.root, options.userId, indexEntry.kind, indexEntry.id, {
          ...(options.deps !== undefined ? { deps: options.deps } : {}),
          ...(options.log !== undefined ? { log: options.log } : {}),
        }),
      )
      if (read.status === "empty") continue
      if (read.status === "read_failed") {
        logFixed(options, SEARCH_READ_FAILED_LOG_MESSAGE, {
          session_id: options.sessionID,
          error_code: read.reason,
        })
        continue
      }
      const entry = read.entry
      if (entry.id !== indexEntry.id) continue
      if (!isVisibleMemoryEntry(entry, context)) continue
      if (kind !== undefined && entry.kind !== kind) continue
      if (scope !== undefined && entry.scope !== scope) continue
      entries.push(entry)
    }

    const selected = selectSearchEntries(entries, query, input.k)
    if (selected.total === 0) {
      const empty: MemorySearchEmptyResponse = { ok: true, total: 0, returned: 0, items: [] }
      const candidate = JSON.stringify(empty)
      const budgetResult = yield* applySessionBudget(options.sessionID, candidate, {
        ...budgetApplyBase(options),
        shrink: () => null,
        mutate: (state, charge) => ({
          ...state,
          lastSearchCache: searchCacheOf(query, kind, scope, index.version, [], charge.chars),
        }),
      })
      return resultFromBudget(budgetResult)
    }

    const items = selected.entries.map(toSearchItem)
    const logicalCandidate = serializeSearchSuccess(query, selected.total, items)
    const logical = JSON.parse(logicalCandidate) as MemorySearchSuccessResponse
    const logicalItems = logical.items
    let finalIds: readonly string[] = logicalItems.map((item) => item.id)
    const budgetResult = yield* applySessionBudget(options.sessionID, logicalCandidate, {
      ...budgetApplyBase(options),
      shrink: (maxContentChars) => {
        for (let count = logicalItems.length - 1; count >= 1; count -= 1) {
          const candidate = JSON.stringify({
            ok: true,
            query,
            total: selected.total,
            returned: count,
            truncated: true,
            items: logicalItems.slice(0, count),
          })
          if (charLength(candidate) <= maxContentChars) {
            finalIds = logicalItems.slice(0, count).map((item) => item.id)
            return candidate
          }
        }
        return null
      },
      mutate: (state, charge) => ({
        ...state,
        lastSearchCache: searchCacheOf(query, kind, scope, index.version, finalIds, charge.chars),
      }),
    })
    return resultFromBudget(budgetResult)
  })

  return Effect.gen(function* () {
    const result = yield* run
    logSearchResult(options, result)
    return result
  })
}
