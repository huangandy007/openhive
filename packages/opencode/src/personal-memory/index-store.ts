/**
 * 027 · 个人记忆索引与目录初始化（C-STORAGE-3/4/5，data-model §1/§4.3）。
 *
 * `_index.json` 是可重建缓存：条目真相永远是磁盘上的 Markdown 文件。
 * - 重建：全量扫描条目文件，`version = 旧 version + 1`，`stats` 合并保留已有键。
 * - 读取：目录缺失 ⇒ 空索引（不建目录）；索引缺失/损坏 ⇒ 从文件重建（不影响条目真相）；
 *   索引写失败只记日志并返回 `index_stale: true`。
 * - 统计：`mergeIndexStats` 旁路合并，不改条目文件、不 bump version。
 * - 初始化：创建固定目录树、`使用说明.md`（三条隐私承诺）、`AGENTS.md`（≤800 字）、
 *   `_conflicts.json` / `_promotions.json` 占位与首版 `_index.json`；重复初始化不覆盖已有文件。
 */

import { join, resolve } from "node:path"
import {
  ARCHIVE_DIRECTORIES,
  DIRECTORY_NAMES,
  FILE_NAMES,
  KIND_DIRECTORIES,
  isPersonalMemoryKind,
  personalMemoryConfig,
  type PersonalMemoryConfig,
} from "./constants"
import {
  charLength,
  formatUtcTimestamp,
  isEntrySourceType,
  isEntryStatus,
  isUtcTimestamp,
  isValidScope,
} from "./frontmatter"
import {
  isAllowedPersonalMemoryRelativePath,
  isEntryId,
  personalMemoryPaths,
} from "./paths"
import { computeResidentUsage } from "./resident-usage"
import {
  atomicWriteFile,
  errorCodeOf,
  probeDirectory,
  probePersonalMemoryRoot,
  resolveStorageDeps,
  scanEntries,
  withPathLock,
  type LogFn,
  type ScannedEntry,
  type SkippedEntry,
  type StorageDeps,
} from "./storage"
import type { EntryStats, IndexEntry, IndexFile, UsageSummary } from "./types"

export interface IndexStoreOptions {
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly env?: Record<string, string | undefined>
  readonly config?: PersonalMemoryConfig
  readonly log?: LogFn
  /** 指定目录（供导入提交在临时目录重建索引）；缺省用当前用户个人记忆根。 */
  readonly baseDir?: string
}

export function emptyEntryStats(): EntryStats {
  return {
    search_hits: 0,
    get_hits: 0,
    injected_count: 0,
    last_injected_at: null,
    last_hit_at: null,
  }
}

function emptyUsage(config: PersonalMemoryConfig): UsageSummary {
  return {
    rules_chars: 0,
    rules_count: 0,
    rules_budget_chars: config.rulesBudgetChars,
    rules_budget_count: config.rulesMaxEntries,
    rules_truncated_count: 0,
  }
}

function emptyIndex(config: PersonalMemoryConfig, now: () => Date): IndexFile {
  return {
    version: 1,
    generated_at: formatUtcTimestamp(now()),
    entries: {},
    stats: {},
    usage: emptyUsage(config),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const USAGE_NUMBER_FIELDS = [
  "rules_chars",
  "rules_count",
  "rules_budget_chars",
  "rules_budget_count",
  "rules_truncated_count",
] as const

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isNullableUtcTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && isUtcTimestamp(value))
}

function isNullableEntryId(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && isEntryId(value))
}

function isEntryStatsShape(value: unknown): value is EntryStats {
  if (!isRecord(value)) return false
  if (
    !isNonNegativeNumber(value.search_hits) ||
    !isNonNegativeNumber(value.get_hits) ||
    !isNonNegativeNumber(value.injected_count)
  ) {
    return false
  }
  if (!isNullableUtcTimestamp(value.last_injected_at)) return false
  if (!isNullableUtcTimestamp(value.last_hit_at)) return false
  return true
}

function isIndexEntryShape(key: string, value: unknown): value is IndexEntry {
  if (!isEntryId(key)) return false
  if (!isRecord(value)) return false
  if (value.id !== key) return false
  if (typeof value.kind !== "string" || !isPersonalMemoryKind(value.kind)) return false
  if (typeof value.scope !== "string" || !isValidScope(value.scope)) return false
  if (typeof value.status !== "string" || !isEntryStatus(value.status)) return false
  if (typeof value.title !== "string" || value.title.trim().length === 0) return false
  if (typeof value.path !== "string" || !isAllowedPersonalMemoryRelativePath(value.path)) {
    return false
  }
  const activePath = `${KIND_DIRECTORIES[value.kind]}/${key}.md`
  const archivePath = `${DIRECTORY_NAMES.archive}/${ARCHIVE_DIRECTORIES[value.kind]}/${key}.md`
  if (value.path !== activePath && value.path !== archivePath) return false
  if (!isNonNegativeNumber(value.title_len) || !isNonNegativeNumber(value.body_len)) return false
  if (typeof value.updated_at !== "string" || !isUtcTimestamp(value.updated_at)) return false
  if (!isNullableUtcTimestamp(value.review_at)) return false
  if (!isNullableEntryId(value.supersedes) || !isNullableEntryId(value.superseded_by)) return false
  if (typeof value.source_type !== "string" || !isEntrySourceType(value.source_type)) return false
  return true
}

function isIndexFileShape(value: unknown): value is IndexFile {
  if (!isRecord(value)) return false
  if (typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 1) {
    return false
  }
  if (typeof value.generated_at !== "string" || !isUtcTimestamp(value.generated_at)) return false
  if (!isRecord(value.entries) || !isRecord(value.stats) || !isRecord(value.usage)) return false
  for (const field of USAGE_NUMBER_FIELDS) {
    if (!isNonNegativeNumber(value.usage[field])) return false
  }
  for (const [key, item] of Object.entries(value.entries)) {
    if (!isIndexEntryShape(key, item)) return false
  }
  for (const item of Object.values(value.stats)) {
    if (!isEntryStatsShape(item)) return false
  }
  return true
}

/** 供导入校验复用同一份索引结构判定（单一出处，避免两处各写一套形状检查）。 */
export function isValidIndexFileShape(value: unknown): value is IndexFile {
  return isIndexFileShape(value)
}

function parseIndexText(text: string): IndexFile | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  return isIndexFileShape(parsed) ? parsed : null
}

/** 从损坏的索引文本中尽量找回旧 version，用于保持单调递增；找不到返回 null。 */
function salvageVersion(text: string): number | null {
  const match = /"version"\s*:\s*([0-9]+)/.exec(text)
  if (!match) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

function indexEntryOf(item: ScannedEntry): IndexEntry {
  const entry = item.entry
  return {
    id: entry.id,
    kind: entry.kind,
    scope: entry.scope,
    status: entry.status,
    title: entry.title,
    path: item.relativePath,
    title_len: charLength(entry.title),
    body_len: charLength(entry.body),
    updated_at: entry.updated_at,
    review_at: entry.review_at,
    supersedes: entry.supersedes,
    superseded_by: entry.superseded_by,
    source_type: entry.source.type,
  }
}

/**
 * 预算快照：与写入期预算共用 `resident-usage.ts` 的单一计算
 * （全量 active 常驻条目的渲染契约字数 / 条数；`_index.json.usage` 只是只读缓存）。
 */
function computeUsage(
  scanned: readonly ScannedEntry[],
  config: PersonalMemoryConfig,
): UsageSummary {
  return computeResidentUsage(
    scanned.filter((item) => !item.archived).map((item) => item.entry),
    config,
  )
}

function toNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function toNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

/** 归一化旧统计（保留已有计数值，缺失字段补零），不信任损坏 JSON 中的形状。 */
function toEntryStats(value: unknown): EntryStats {
  if (!isRecord(value)) return emptyEntryStats()
  return {
    search_hits: toNumberOr(value.search_hits, 0),
    get_hits: toNumberOr(value.get_hits, 0),
    injected_count: toNumberOr(value.injected_count, 0),
    last_injected_at: toNullableString(value.last_injected_at),
    last_hit_at: toNullableString(value.last_hit_at),
  }
}

function applyStatsPatch(base: EntryStats, patch: Partial<EntryStats>): EntryStats {
  return {
    search_hits: patch.search_hits ?? base.search_hits,
    get_hits: patch.get_hits ?? base.get_hits,
    injected_count: patch.injected_count ?? base.injected_count,
    last_injected_at:
      patch.last_injected_at !== undefined ? patch.last_injected_at : base.last_injected_at,
    last_hit_at: patch.last_hit_at !== undefined ? patch.last_hit_at : base.last_hit_at,
  }
}

function mergeStats(
  previous: Readonly<Record<string, EntryStats>> | undefined,
  entries: Readonly<Record<string, IndexEntry>>,
): Record<string, EntryStats> {
  const ids = new Set<string>([...Object.keys(previous ?? {}), ...Object.keys(entries)])
  const merged: Record<string, EntryStats> = {}
  for (const id of [...ids].sort()) {
    merged[id] = toEntryStats(previous?.[id])
  }
  return merged
}

export interface RebuildIndexSuccess {
  readonly ok: true
  readonly index: IndexFile
  readonly index_stale: boolean
  readonly warning?: string
  readonly skipped: readonly SkippedEntry[]
}

export type RebuildIndexResult =
  | RebuildIndexSuccess
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

function indexFileOf(root: string, userId: string, baseDir?: string): string {
  return baseDir !== undefined ? join(baseDir, FILE_NAMES.index) : personalMemoryPaths(root, userId).index
}

function indexLockKey(root: string, userId: string, baseDir?: string): string {
  return resolve(indexFileOf(root, userId, baseDir))
}

async function rebuildIndexUnlocked(
  root: string,
  userId: string,
  options: IndexStoreOptions = {},
): Promise<RebuildIndexResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const config = options.config ?? personalMemoryConfig(options.env ?? process.env)
  const now = options.now ?? (() => new Date())
  const indexFile = indexFileOf(root, userId, options.baseDir)

  const scan = await scanEntries(root, userId, {
    deps: options.deps,
    log,
    ...(options.baseDir !== undefined ? { baseDir: options.baseDir } : {}),
  })
  if (scan.status === "read_failed") {
    return { ok: false, code: "read_failed", message: scan.message }
  }
  const scanned = scan.status === "ok" ? scan.entries : []
  const skipped = scan.status === "ok" ? scan.skipped : []

  let previous: IndexFile | null = null
  let salvaged: number | null = null
  try {
    const oldText = await d.readText(indexFile)
    const parsed = parseIndexText(oldText)
    if (parsed !== null) {
      previous = parsed
    } else {
      salvaged = salvageVersion(oldText)
      log("[personal-memory] 索引内容损坏，将从条目文件重建")
    }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "ENOENT") {
      log(`[personal-memory] 读取索引失败，将从条目文件重建${code ? `（${code}）` : ""}`)
    }
  }

  const version = (previous?.version ?? salvaged ?? 0) + 1

  const entryMap: Record<string, IndexEntry> = {}
  for (const item of scanned) {
    if (item.archived) {
      if (entryMap[item.entry.id] === undefined) entryMap[item.entry.id] = indexEntryOf(item)
    } else {
      entryMap[item.entry.id] = indexEntryOf(item)
    }
  }
  const entries: Record<string, IndexEntry> = {}
  for (const id of Object.keys(entryMap).sort()) entries[id] = entryMap[id]!

  const stats = mergeStats(previous?.stats, entries)
  const index: IndexFile = {
    version,
    generated_at: formatUtcTimestamp(now()),
    entries,
    stats,
    usage: computeUsage(scanned, config),
  }

  const written = await atomicWriteFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, options.deps)
  if (!written.ok) {
    log(`[personal-memory] 索引写入失败，标记索引待重建：${written.message}`)
    return { ok: true, index, index_stale: true, warning: written.message, skipped }
  }
  return { ok: true, index, index_stale: false, skipped }
}

/**
 * 全量重建索引并原子写入 `_index.json`（不修改任何条目文件）。
 * 损坏的条目文件跳过并记日志；旧索引损坏尽量沿用其 version 数字以保持单调；
 * 索引写入失败不影响条目真相，返回 `index_stale: true`。
 */
export async function rebuildIndex(
  root: string,
  userId: string,
  options: IndexStoreOptions = {},
): Promise<RebuildIndexResult> {
  return withPathLock(indexLockKey(root, userId, options.baseDir), () =>
    rebuildIndexUnlocked(root, userId, options),
  )
}

export type ReadIndexResult =
  | {
      readonly ok: true
      readonly index: IndexFile
      readonly rebuilt: boolean
      readonly index_stale: boolean
      readonly directoryMissing: boolean
      readonly skipped: readonly SkippedEntry[]
    }
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

async function readIndexUnlocked(
  root: string,
  userId: string,
  options: IndexStoreOptions = {},
): Promise<ReadIndexResult> {
  const d = resolveStorageDeps(options.deps)
  const config = options.config ?? personalMemoryConfig(options.env ?? process.env)
  const now = options.now ?? (() => new Date())
  const probe =
    options.baseDir !== undefined
      ? await probeDirectory(options.baseDir, options.deps)
      : await probePersonalMemoryRoot(root, userId, options.deps)
  if (probe.status === "empty") {
    return {
      ok: true,
      index: emptyIndex(config, now),
      rebuilt: false,
      index_stale: false,
      directoryMissing: true,
      skipped: [],
    }
  }
  if (probe.status === "read_failed") {
    return { ok: false, code: "read_failed", message: probe.message }
  }

  const indexFile = indexFileOf(root, userId, options.baseDir)
  try {
    const text = await d.readText(indexFile)
    const parsed = parseIndexText(text)
    if (parsed !== null) {
      return {
        ok: true,
        index: parsed,
        rebuilt: false,
        index_stale: false,
        directoryMissing: false,
        skipped: [],
      }
    }
  } catch {
    // 索引缺失/不可读都按缓存失效处理：从条目文件重建（重建内部会记日志）。
  }

  const rebuilt = await rebuildIndexUnlocked(root, userId, options)
  if (!rebuilt.ok) return rebuilt
  return {
    ok: true,
    index: rebuilt.index,
    rebuilt: true,
    index_stale: rebuilt.index_stale,
    directoryMissing: false,
    skipped: rebuilt.skipped,
  }
}

/**
 * 读取索引：目录缺失返回空索引（不创建目录）；索引缺失/损坏则重建并落盘。
 * 正常读取不主动扫描条目文件（条目真相仍以文件为准，异常由重建与写入路径修复）。
 */
export async function readIndex(
  root: string,
  userId: string,
  options: IndexStoreOptions = {},
): Promise<ReadIndexResult> {
  return withPathLock(indexLockKey(root, userId, options.baseDir), () =>
    readIndexUnlocked(root, userId, options),
  )
}

export type MergeIndexStatsResult =
  | {
      readonly ok: true
      readonly index: IndexFile
      readonly index_stale: boolean
      readonly directoryMissing: boolean
      readonly updated: readonly string[]
    }
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

async function mergeIndexStatsUnlocked(
  root: string,
  userId: string,
  updates: Readonly<Record<string, Partial<EntryStats>>>,
  options: IndexStoreOptions = {},
): Promise<MergeIndexStatsResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const read = await readIndexUnlocked(root, userId, options)
  if (!read.ok) return read
  if (read.directoryMissing) {
    return {
      ok: true,
      index: read.index,
      index_stale: read.index_stale,
      directoryMissing: true,
      updated: [],
    }
  }

  const stats: Record<string, EntryStats> = { ...read.index.stats }
  const updated: string[] = []
  for (const id of Object.keys(updates).sort()) {
    if (!Object.prototype.hasOwnProperty.call(read.index.entries, id)) continue
    const patch = updates[id]
    if (patch === undefined) continue
    const existing = stats[id]
    stats[id] = applyStatsPatch(existing !== undefined ? toEntryStats(existing) : emptyEntryStats(), patch)
    updated.push(id)
  }

  if (updated.length === 0) {
    return {
      ok: true,
      index: read.index,
      index_stale: read.index_stale,
      directoryMissing: false,
      updated,
    }
  }

  const sortedStats: Record<string, EntryStats> = {}
  for (const id of Object.keys(stats).sort()) sortedStats[id] = stats[id]!
  const index: IndexFile = { ...read.index, stats: sortedStats }
  const indexFile = indexFileOf(root, userId, options.baseDir)
  const written = await atomicWriteFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, options.deps)
  if (!written.ok) {
    log(`[personal-memory] 索引统计写入失败，标记索引待重建：${written.message}`)
    return {
      ok: true,
      index,
      index_stale: true,
      directoryMissing: false,
      updated,
    }
  }
  return {
    ok: true,
    index,
    index_stale: false,
    directoryMissing: false,
    updated,
  }
}

/**
 * 旁路合并使用统计到 `_index.json`（不改条目文件、不 bump version、不改变 generated_at）。
 * 只更新索引里仍存在的条目 id；目录缺失时不创建目录；与重建/其他合并按索引路径串行化。
 */
export async function mergeIndexStats(
  root: string,
  userId: string,
  updates: Readonly<Record<string, Partial<EntryStats>>>,
  options: IndexStoreOptions = {},
): Promise<MergeIndexStatsResult> {
  return withPathLock(indexLockKey(root, userId, options.baseDir), () =>
    mergeIndexStatsUnlocked(root, userId, updates, options),
  )
}

export type RemoveIndexStatsResult =
  | {
      readonly ok: true
      readonly index: IndexFile
      readonly index_stale: boolean
      readonly directoryMissing: boolean
      readonly removed: readonly string[]
      readonly warning?: string
    }
  | { readonly ok: false; readonly code: "read_failed"; readonly message: string }

async function removeIndexStatsUnlocked(
  root: string,
  userId: string,
  ids: readonly string[],
  options: IndexStoreOptions = {},
): Promise<RemoveIndexStatsResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const read = await readIndexUnlocked(root, userId, options)
  if (!read.ok) return read
  if (read.directoryMissing) {
    return {
      ok: true,
      index: read.index,
      index_stale: read.index_stale,
      directoryMissing: true,
      removed: [],
    }
  }

  const stats: Record<string, EntryStats> = { ...read.index.stats }
  const removed: string[] = []
  for (const id of [...new Set(ids)].sort()) {
    if (!Object.prototype.hasOwnProperty.call(stats, id)) continue
    delete stats[id]
    removed.push(id)
  }
  if (removed.length === 0) {
    return {
      ok: true,
      index: read.index,
      index_stale: read.index_stale,
      directoryMissing: false,
      removed,
    }
  }

  const index: IndexFile = { ...read.index, stats }
  const indexFile = indexFileOf(root, userId, options.baseDir)
  const written = await atomicWriteFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, options.deps)
  if (!written.ok) {
    log(`[personal-memory] 清理索引统计失败，标记索引待重建：${written.message}`)
    return {
      ok: true,
      index,
      index_stale: true,
      directoryMissing: false,
      removed,
      warning: written.message,
    }
  }
  return {
    ok: true,
    index,
    index_stale: false,
    directoryMissing: false,
    removed,
  }
}

/**
 * 彻底删除条目后清理 `_index.json.stats` 中对应键（重建会保留旧 stats，需显式清除）。
 * 不改变 version 与 generated_at，与重建/合并按索引路径串行化。
 */
export async function removeIndexStats(
  root: string,
  userId: string,
  ids: readonly string[],
  options: IndexStoreOptions = {},
): Promise<RemoveIndexStatsResult> {
  return withPathLock(indexLockKey(root, userId, options.baseDir), () =>
    removeIndexStatsUnlocked(root, userId, ids, options),
  )
}

const README_CONTENT = [
  "# 我的记忆使用说明",
  "",
  "项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走",
  "",
  "「我的记忆」是你个人的跨项目记忆，用来保存工作方式、偏好、常用流程与方法。它只属于你本人，不随项目归档移动。",
  "",
  "## 三条隐私承诺",
  "",
  "1. 仅本人可见——管理员默认只看元数据，看正文须填理由、二次确认并留痕，且管理员不能改删。",
  "2. 案件事实、证据、业务数据永不进入。",
  "3. 随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存。",
  "",
  "## 可以记什么",
  "",
  "- 常驻规矩：铁律、行为准则、人设、偏好、习惯，每次对话都会按需使用。",
  "- 按需资料：经验、做事流程、知识、方法，需要时再查找。",
  "- 知识和方法只记「到哪里查、按什么口径」，不要抄录案件内容、证据或业务数据。",
  "",
  "## 导出、导入与删除",
  "",
  "- 导出：在「我的记忆」页面选择导出，可备份整份内容（压缩包或阅读版）。",
  "- 导入：选择之前导出的压缩包，二次确认后整份替换；替换前会自动保留最近的备份。",
  "- 停用：暂时不想使用某条记忆时，可以随时停用并在需要时重新启用。",
  "- 删除：删除默认移入归档区，可以找回；彻底删除需要二次确认，确认后会清除条目、索引与检索缓存。",
  "",
].join("\n")

const AGENTS_CONTENT = [
  "# 我的记忆目录说明",
  "",
  "本目录保存用户个人的跨项目记忆，只放非事实的工作方式与偏好，由「我的记忆」功能维护。",
  "",
  "## 目录与文件",
  "- rules/：常驻规矩条目（铁律、行为准则、人设、偏好、习惯）。",
  "- memory/experiences/、memory/procedures/、memory/knowledge/、memory/methods/：按需检索的资料条目。",
  "- _inbox/：待确认的记忆提议，不是正式内容。",
  "- _archive/：软删除或被替换的旧条目，可找回。",
  "- _conflicts.json、_promotions.json：冲突与提升记录。",
  "- _index.json：可重建的索引与使用统计，不是真相来源。",
  "- 使用说明.md：给用户的说明。",
  "",
  "## 维护约定",
  "- 每个条目是一个 Markdown 文件，文件名为「条目编号.md」，开头元数据记录编号、类别、适用范围等字段。",
  "- 文件内容是唯一真相；索引缺失或损坏时可随时从条目文件重建。",
  "- 案件事实、证据、业务数据与原始对话内容不得写入本目录。",
  "- 本目录不属于任何项目，不随项目归档移动，也不进入项目知识库或资产扫描。",
  "- 内核不会自动加载本文件，它只用于说明目录用途。",
  "",
].join("\n")

export type InitPersonalMemoryResult =
  | {
      readonly ok: true
      readonly root: string
      readonly writtenFiles: readonly string[]
      readonly index: IndexFile
      readonly index_stale: boolean
    }
  | {
      readonly ok: false
      readonly code: "write_failed" | "read_failed"
      readonly message: string
    }

async function ensureFile(
  filePath: string,
  content: string,
  deps: Required<StorageDeps>,
): Promise<
  | { readonly ok: true; readonly written: boolean }
  | { readonly ok: false; readonly code: "read_failed" | "write_failed"; readonly message: string }
> {
  try {
    await deps.readText(filePath)
    return { ok: true, written: false }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "ENOENT") {
      return {
        ok: false,
        code: "read_failed",
        message: `读取初始化文件失败${code ? `（${code}）` : ""}`,
      }
    }
  }
  const written = await atomicWriteFile(filePath, content, deps)
  if (!written.ok) {
    return { ok: false, code: "write_failed", message: written.message }
  }
  return { ok: true, written: true }
}

/**
 * 初始化用户个人记忆目录（幂等）：
 * 创建 `rules/`、`memory/{experiences,procedures,knowledge,methods}/`、`_inbox/`、`_archive/`；
 * 写入 `使用说明.md`、`AGENTS.md`、`_conflicts.json`、`_promotions.json`（已存在则不覆盖）；
 * 通过 `readIndex` 确保 `_index.json` 存在（首次生成 version=1）。
 */
export async function initPersonalMemoryDirectory(
  root: string,
  userId: string,
  options: IndexStoreOptions = {},
): Promise<InitPersonalMemoryResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const paths = personalMemoryPaths(root, userId)

  const directories = [
    paths.root,
    paths.rules,
    paths.memory,
    join(paths.memory, DIRECTORY_NAMES.experiences),
    join(paths.memory, DIRECTORY_NAMES.procedures),
    join(paths.memory, DIRECTORY_NAMES.knowledge),
    join(paths.memory, DIRECTORY_NAMES.methods),
    paths.inbox,
    paths.archive,
  ]
  try {
    for (const directory of directories) {
      await d.mkdirPath(directory)
    }
  } catch (error) {
    const code = errorCodeOf(error)
    log(`[personal-memory] 初始化目录失败${code ? `（${code}）` : ""}`)
    return {
      ok: false,
      code: "write_failed",
      message: `初始化个人记忆目录失败${code ? `（${code}）` : ""}`,
    }
  }

  const files: ReadonlyArray<{ readonly name: string; readonly path: string; readonly content: string }> = [
    { name: FILE_NAMES.readme, path: paths.readme, content: README_CONTENT },
    { name: FILE_NAMES.agents, path: paths.agents, content: AGENTS_CONTENT },
    {
      name: FILE_NAMES.conflicts,
      path: paths.conflicts,
      content: `${JSON.stringify({ version: 1, conflicts: [] }, null, 2)}\n`,
    },
    {
      name: FILE_NAMES.promotions,
      path: paths.promotions,
      content: `${JSON.stringify({ version: 1, promotions: [] }, null, 2)}\n`,
    },
  ]

  const writtenFiles: string[] = []
  for (const file of files) {
    const ensured = await ensureFile(file.path, file.content, d)
    if (!ensured.ok) {
      log(`[personal-memory] 初始化文件失败：${file.name} (${ensured.code})`)
      return { ok: false, code: ensured.code, message: ensured.message }
    }
    if (ensured.written) writtenFiles.push(file.name)
  }

  const read = await readIndex(root, userId, options)
  if (!read.ok) {
    return { ok: false, code: "read_failed", message: read.message }
  }
  if (read.rebuilt) writtenFiles.push(FILE_NAMES.index)
  return {
    ok: true,
    root: paths.root,
    writtenFiles,
    index: read.index,
    index_stale: read.index_stale,
  }
}
