/**
 * 027 · 常驻规矩注入渲染与结构化日志（C-INJ-1 / C-INJ-2 / C-INJ-4 / C-INJ-5）。
 */

import { personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { charLength, formatUtcTimestamp } from "./frontmatter"
import { mergeIndexStats, readIndex } from "./index-store"
import {
  renderResidentSection,
  selectResidentContextEntries,
  selectResidentIncluded,
  type ResidentConfig,
  type ResidentContext,
} from "./resident-usage"
import {
  errorCodeOf,
  resolveStorageDeps,
  scanEntries,
  type LogFn,
  type StorageDeps,
} from "./storage"
import type { Entry, EntryStats } from "./types"

export { RESIDENT_DECLARATIONS, RESIDENT_SECTION_TITLE, type ResidentContext } from "./resident-usage"

export const INJECTION_LOG_MESSAGE = "[personal-memory] 注入渲染"
export const INJECTION_READ_FAILED_MESSAGE = "[personal-memory] 注入读取失败"
export const INJECTION_SKIPPED_MESSAGE = "[personal-memory] 注入跳过损坏条目"
export const INJECTION_STATS_FAILED_MESSAGE = "[personal-memory] 注入统计写入失败"

export interface InjectionRenderResult {
  readonly rendered: string | undefined
  readonly injectedCount: number
  readonly injectedChars: number
  readonly truncatedCount: number
  readonly entryIds: readonly string[]
}

/** 按上下文过滤 + 同名最窄作用域去重 + 预算整条截取后的注入渲染。 */
export function renderResidentInjection(
  entries: readonly Entry[],
  context: ResidentContext = {},
  config: ResidentConfig = personalMemoryConfig(),
): InjectionRenderResult {
  const contextEntries = selectResidentContextEntries(entries, context)
  const selection = selectResidentIncluded(contextEntries, config)
  const rendered = selection.included.length > 0 ? renderResidentSection(selection.included) : undefined
  const entryIds = selection.included.map((item) => item.id)
  return {
    rendered,
    injectedCount: entryIds.length,
    injectedChars: rendered === undefined ? 0 : charLength(rendered),
    truncatedCount: selection.truncatedCount,
    entryIds,
  }
}

export interface InjectionLogFields {
  readonly user_id: string
  readonly session_id: string | null
  readonly injected_chars: number
  readonly injected_count: number
  readonly truncated_count: number
  readonly cache: "hit" | "miss"
  readonly project_id?: string
  readonly scenario_tags: readonly string[]
}

export interface InjectionLogInput {
  readonly userId: string
  readonly sessionID?: string | null
  readonly injectedChars: number
  readonly injectedCount: number
  readonly truncatedCount: number
  readonly cache: "hit" | "miss"
  readonly projectId?: string | null
  readonly scenarioTags?: readonly string[]
}

/**
 * 固定字段结构化日志（C-INJ-5）：只含约定字段，绝不带正文、标题、来源。
 * 字段顺序固定：user_id → session_id → injected_chars → injected_count → truncated_count →
 * cache → project_id（有则记）→ scenario_tags。
 */
export function buildInjectionLogFields(input: InjectionLogInput): InjectionLogFields {
  const projectId =
    typeof input.projectId === "string" && input.projectId.length > 0 ? input.projectId : undefined
  return {
    user_id: input.userId,
    session_id: input.sessionID ?? null,
    injected_chars: input.injectedChars,
    injected_count: input.injectedCount,
    truncated_count: input.truncatedCount,
    cache: input.cache,
    ...(projectId !== undefined ? { project_id: projectId } : {}),
    scenario_tags: [...(input.scenarioTags ?? [])],
  }
}

export function logInjectionEvent(log: LogFn, input: InjectionLogInput): InjectionLogFields {
  const fields = buildInjectionLogFields(input)
  const details: Record<string, unknown> = { ...fields }
  log(INJECTION_LOG_MESSAGE, details)
  return fields
}

export function logInjectionReadFailure(
  log: LogFn,
  input: { readonly userId: string; readonly sessionID?: string | null; readonly errorCode: string },
): void {
  log(INJECTION_READ_FAILED_MESSAGE, {
    user_id: input.userId,
    session_id: input.sessionID ?? null,
    error_code: input.errorCode,
  })
}

function logInjectionSkipped(
  log: LogFn,
  input: { readonly userId: string; readonly sessionID?: string | null; readonly skippedCount: number },
): void {
  log(INJECTION_SKIPPED_MESSAGE, {
    user_id: input.userId,
    session_id: input.sessionID ?? null,
    skipped_count: input.skippedCount,
  })
}

function logStatsFailure(
  log: LogFn,
  input: { readonly userId: string; readonly sessionID?: string | null; readonly errorCode: string },
): void {
  log(INJECTION_STATS_FAILED_MESSAGE, {
    user_id: input.userId,
    session_id: input.sessionID ?? null,
    error_code: input.errorCode,
  })
}

export interface PersonalMemoryInjectionOptions extends ResidentContext {
  readonly sessionID?: string | null
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly deps?: StorageDeps
  readonly log?: LogFn
  readonly now?: () => Date
}

export interface PersonalMemoryInjectionResult {
  readonly rendered: string | undefined
  readonly injectedCount: number
  readonly injectedChars: number
  readonly truncatedCount: number
  readonly entryIds: readonly string[]
  readonly cache: "hit" | "miss"
  readonly skippedCount: number
  readonly errorCode?: string
}

export function emptyInjectionResult(
  cache: "hit" | "miss",
  errorCode?: string,
  skippedCount = 0,
): PersonalMemoryInjectionResult {
  return {
    rendered: undefined,
    injectedCount: 0,
    injectedChars: 0,
    truncatedCount: 0,
    entryIds: [],
    cache,
    skippedCount,
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** 旁路累加 `_index.json.stats[entryId].injected_count / last_injected_at`（不改条目文件）。失败只记日志不抛出。 */
async function recordInjectionStats(
  root: string,
  userId: string,
  entryIds: readonly string[],
  options: PersonalMemoryInjectionOptions,
  log: LogFn,
  timestamp: string,
): Promise<void> {
  if (entryIds.length === 0) return
  const indexOptions = {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    log,
    ...(options.now !== undefined ? { now: options.now } : {}),
  }
  const read = await readIndex(root, userId, indexOptions)
  if (!read.ok) {
    logStatsFailure(log, { userId, sessionID: options.sessionID, errorCode: read.code })
    return
  }
  if (read.directoryMissing) return
  const updates: Record<string, Partial<EntryStats>> = {}
  for (const id of entryIds) {
    const existing = read.index.stats[id]
    updates[id] = {
      injected_count: (existing?.injected_count ?? 0) + 1,
      last_injected_at: timestamp,
    }
  }
  const merged = await mergeIndexStats(root, userId, updates, indexOptions)
  if (!merged.ok) {
    logStatsFailure(log, { userId, sessionID: options.sessionID, errorCode: merged.code })
  }
}

/**
 * 扫描磁盘 → 按上下文渲染 → 记固定字段日志 → 旁路合并注入统计。
 * 读取失败/任何异常都不抛出（C-INJ-4），本回合返回 `rendered: undefined`。
 */
export async function renderPersonalMemoryInjection(
  root: string,
  userId: string,
  options: PersonalMemoryInjectionOptions = {},
): Promise<PersonalMemoryInjectionResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const config = options.config ?? personalMemoryConfig(options.env ?? process.env)
  const scenarioTags = options.scenarioTags ?? []
  const scanOptions = {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    log,
  }
  try {
    const scan = await scanEntries(root, userId, scanOptions)
    if (scan.status === "read_failed") {
      logInjectionReadFailure(log, {
        userId,
        sessionID: options.sessionID,
        errorCode: scan.reason,
      })
      return emptyInjectionResult("miss", "read_failed")
    }
    if (scan.status === "empty") {
      logInjectionEvent(log, {
        userId,
        sessionID: options.sessionID,
        injectedChars: 0,
        injectedCount: 0,
        truncatedCount: 0,
        cache: "miss",
        projectId: options.projectId,
        scenarioTags,
      })
      return emptyInjectionResult("miss")
    }
    if (scan.skipped.length > 0) {
      logInjectionSkipped(log, {
        userId,
        sessionID: options.sessionID,
        skippedCount: scan.skipped.length,
      })
    }
    const entries = scan.entries.filter((item) => !item.archived).map((item) => item.entry)
    const context: ResidentContext = {
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options.scenarioTags !== undefined ? { scenarioTags: options.scenarioTags } : {}),
      ...(options.projectArchived !== undefined ? { projectArchived: options.projectArchived } : {}),
    }
    const render = renderResidentInjection(entries, context, config)
    logInjectionEvent(log, {
      userId,
      sessionID: options.sessionID,
      injectedChars: render.injectedChars,
      injectedCount: render.injectedCount,
      truncatedCount: render.truncatedCount,
      cache: "miss",
      projectId: options.projectId,
      scenarioTags,
    })
    try {
      const now = options.now ?? (() => new Date())
      await recordInjectionStats(root, userId, render.entryIds, options, log, formatUtcTimestamp(now()))
    } catch (error) {
      const code = errorCodeOf(error) ?? "unexpected"
      logStatsFailure(log, { userId, sessionID: options.sessionID, errorCode: code })
    }
    return { ...render, cache: "miss", skippedCount: scan.skipped.length }
  } catch (error) {
    const code = errorCodeOf(error) ?? "unexpected"
    logInjectionReadFailure(log, { userId, sessionID: options.sessionID, errorCode: code })
    return emptyInjectionResult("miss", "read_failed")
  }
}
