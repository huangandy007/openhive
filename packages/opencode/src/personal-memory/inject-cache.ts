/**
 * 027 · 常驻注入缓存（C-INJ-3）：userId + 磁盘指纹缓存、规则/索引变化失效、
 * 指纹读取失败不缓存、按 sessionID 进程内旁路记录最近一次注入的 entryIds。
 */

import { createHash } from "node:crypto"
import { join, resolve } from "node:path"
import { personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { charLength } from "./frontmatter"
import {
  emptyInjectionResult,
  logInjectionEvent,
  logInjectionReadFailure,
  renderPersonalMemoryInjection,
  type PersonalMemoryInjectionOptions,
  type PersonalMemoryInjectionResult,
} from "./inject"
import { personalMemoryPaths } from "./paths"
import {
  errorCodeOf,
  resolveStorageDeps,
  type DirEntryLike,
  type StatLike,
  type StorageDeps,
} from "./storage"

export interface InjectionFingerprintIndex {
  readonly version: number | null
  readonly mtimeMs: number
  readonly size: number
}

export interface InjectionFingerprintRule {
  readonly name: string
  readonly mtimeMs: number
  readonly size: number
}

export type InjectionFingerprintResult =
  | {
      readonly ok: true
      readonly fingerprint: string
      readonly index: InjectionFingerprintIndex | null
      readonly rules: readonly InjectionFingerprintRule[]
    }
  | {
      readonly ok: false
      readonly code: "read_failed" | "corrupt"
      readonly message: string
    }

function numberOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function statTimestamp(stat: StatLike): number {
  return numberOf(stat.mtimeMs)
}

function statSize(stat: StatLike): number {
  return numberOf(stat.size)
}

function failure(code: "read_failed" | "corrupt", message: string): InjectionFingerprintResult {
  return { ok: false, code, message }
}

function parseIndexVersion(text: string): number | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const version = (parsed as { readonly version?: unknown }).version
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null
  return version
}

/**
 * 计算注入指纹：`_index.json` 的 `version + mtimeMs + size` 与 `rules/` 下所有文件
 * `name + mtimeMs + size`（按 name 升序）的 sha256 摘要。
 * 索引缺失/目录缺失按空处理；权限/IO 失败返回 `read_failed`，索引内容损坏返回 `corrupt`。
 */
export async function computeInjectionFingerprint(
  root: string,
  userId: string,
  options: { readonly deps?: StorageDeps } = {},
): Promise<InjectionFingerprintResult> {
  const d = resolveStorageDeps(options.deps)
  const paths = personalMemoryPaths(root, userId)

  let indexPart: InjectionFingerprintIndex | null = null
  let indexExists = false
  try {
    await d.statPath(paths.index)
    indexExists = true
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "ENOENT") {
      return failure("read_failed", `读取索引指纹失败${code ? `（${code}）` : ""}`)
    }
  }

  if (indexExists) {
    let indexText: string | null = null
    try {
      indexText = await d.readText(paths.index)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== "ENOENT") {
        return failure("read_failed", `读取索引内容失败${code ? `（${code}）` : ""}`)
      }
    }
    if (indexText !== null) {
      const version = parseIndexVersion(indexText)
      if (version === null) return failure("corrupt", "索引内容损坏，无法计算指纹")
      let indexStat: StatLike | null = null
      try {
        indexStat = await d.statPath(paths.index)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code !== "ENOENT") {
          return failure("read_failed", `读取索引 stat 失败${code ? `（${code}）` : ""}`)
        }
      }
      if (indexStat !== null) {
        indexPart = {
          version,
          mtimeMs: statTimestamp(indexStat),
          size: statSize(indexStat),
        }
      }
    }
  }

  let children: readonly DirEntryLike[] = []
  try {
    children = await d.readDir(paths.rules)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "ENOENT") {
      return failure("read_failed", `读取规则目录指纹失败${code ? `（${code}）` : ""}`)
    }
  }

  const names = children
    .filter((child) => child.isFile())
    .map((child) => child.name)
    .sort()
  const rules: InjectionFingerprintRule[] = []
  for (const name of names) {
    let stat: StatLike
    try {
      stat = await d.statPath(join(paths.rules, name))
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === "ENOENT") continue
      return failure("read_failed", `读取规则文件 stat 失败${code ? `（${code}）` : ""}`)
    }
    if (!stat.isFile()) continue
    rules.push({
      name,
      mtimeMs: statTimestamp(stat),
      size: statSize(stat),
    })
  }

  const payload = JSON.stringify({ index: indexPart, rules })
  const fingerprint = createHash("sha256").update(payload, "utf8").digest("hex")
  return { ok: true, fingerprint, index: indexPart, rules }
}

type OkInjectionFingerprint = Extract<InjectionFingerprintResult, { readonly ok: true }>

/** 渲染结果只依赖 rules/* 与索引 version；统计合并导致索引 mtime/size 变化不算源变化。 */
function sameRenderSource(before: OkInjectionFingerprint, after: OkInjectionFingerprint): boolean {
  if ((before.index === null) !== (after.index === null)) return false
  if (before.index !== null && after.index !== null && before.index.version !== after.index.version) {
    return false
  }
  if (before.rules.length !== after.rules.length) return false
  for (let index = 0; index < before.rules.length; index++) {
    const left = before.rules[index]
    const right = after.rules[index]
    if (left.name !== right.name || left.mtimeMs !== right.mtimeMs || left.size !== right.size) {
      return false
    }
  }
  return true
}

/** 缓存值（C-INJ-3 契约形状）。 */
export interface CachedInjection {
  readonly fingerprint: string
  readonly rendered: string
  readonly injectedCount: number
  readonly truncatedCount: number
  readonly entryIds: readonly string[]
}

export interface InjectionCache {
  get(userId: string, scopeKey: string): CachedInjection | undefined
  set(userId: string, scopeKey: string, value: CachedInjection): void
  clear(): void
  size(): number
  recordSessionEntryIds(sessionID: string, entryIds: readonly string[]): void
  getSessionEntryIds(sessionID: string): readonly string[]
  deleteSessionEntryIds(sessionID: string): void
  clearSessionEntryIds(): void
}

/** 外层键：userId + scopeKey；指纹保存在缓存值内，用新指纹覆盖旧值回收旧渲染。 */
export function injectionCacheKey(userId: string, scopeKey: string): string {
  return `${userId}\u0000${scopeKey}`
}

/** 会话 entryIds 旁路缓存上限：防止长进程里会话只增不减导致内存无界增长。 */
export const MAX_SESSION_ENTRY_CACHE_SIZE = 256

export function createInjectionCache(): InjectionCache {
  const entries = new Map<string, CachedInjection>()
  const sessionEntries = new Map<string, readonly string[]>()
  const touchSessionEntry = (sessionID: string, entryIds: readonly string[]): void => {
    // Map 保持插入顺序：先删后插 = LRU 最热置尾；超限时逐出最旧 key。
    sessionEntries.delete(sessionID)
    sessionEntries.set(sessionID, [...entryIds])
    while (sessionEntries.size > MAX_SESSION_ENTRY_CACHE_SIZE) {
      const oldest = sessionEntries.keys().next()
      if (oldest.done === true) break
      sessionEntries.delete(oldest.value)
    }
  }
  return {
    get(userId, scopeKey) {
      return entries.get(injectionCacheKey(userId, scopeKey))
    },
    set(userId, scopeKey, value) {
      entries.set(injectionCacheKey(userId, scopeKey), {
        ...value,
        entryIds: [...value.entryIds],
      })
    },
    clear() {
      entries.clear()
      sessionEntries.clear()
    },
    size() {
      return entries.size
    },
    recordSessionEntryIds(sessionID, entryIds) {
      touchSessionEntry(sessionID, entryIds)
    },
    getSessionEntryIds(sessionID) {
      const found = sessionEntries.get(sessionID)
      if (found === undefined) return []
      touchSessionEntry(sessionID, found)
      return found
    },
    deleteSessionEntryIds(sessionID) {
      sessionEntries.delete(sessionID)
    },
    clearSessionEntryIds() {
      sessionEntries.clear()
    },
  }
}

/** 默认进程内缓存（测试可用 `createInjectionCache()` 注入隔离实例）。 */
export const defaultInjectionCache = createInjectionCache()

export function recordSessionInjectedEntryIds(
  sessionID: string | null | undefined,
  entryIds: readonly string[],
  cache: InjectionCache = defaultInjectionCache,
): void {
  if (typeof sessionID !== "string" || sessionID.length === 0) return
  cache.recordSessionEntryIds(sessionID, entryIds)
}

/** 读取该会话最近一次请求注入的 entryIds；缺失/读取失败/无条目返回空集。 */
export function getSessionInjectedEntryIds(
  sessionID: string | null | undefined,
  cache: InjectionCache = defaultInjectionCache,
): readonly string[] {
  if (typeof sessionID !== "string" || sessionID.length === 0) return []
  return cache.getSessionEntryIds(sessionID)
}

export function deleteSessionInjectedEntryIds(
  sessionID: string | null | undefined,
  cache: InjectionCache = defaultInjectionCache,
): void {
  if (typeof sessionID !== "string" || sessionID.length === 0) return
  cache.deleteSessionEntryIds(sessionID)
}

export function clearSessionInjectedEntryIds(cache: InjectionCache = defaultInjectionCache): void {
  cache.clearSessionEntryIds()
}

export interface PersonalMemoryInjectionCacheOptions extends PersonalMemoryInjectionOptions {
  readonly cache?: InjectionCache
}

function scopeKeyOf(
  root: string,
  options: PersonalMemoryInjectionOptions,
  config: PersonalMemoryConfig,
): string {
  const scenarioTags = [...new Set(options.scenarioTags ?? [])].sort()
  return JSON.stringify({
    root: resolve(root),
    projectId: typeof options.projectId === "string" ? options.projectId : null,
    projectArchived: options.projectArchived === true,
    scenarioTags,
    rulesBudgetChars: config.rulesBudgetChars,
    rulesMaxEntries: config.rulesMaxEntries,
  })
}

async function getPersonalMemoryInjectionInner(
  root: string,
  userId: string,
  options: PersonalMemoryInjectionCacheOptions,
  cache: InjectionCache,
  log: NonNullable<PersonalMemoryInjectionOptions["log"]>,
): Promise<PersonalMemoryInjectionResult> {
  const config = options.config ?? personalMemoryConfig(options.env ?? process.env)
  const scopeKey = scopeKeyOf(root, options, config)
  const depsOption = options.deps !== undefined ? { deps: options.deps } : {}
  const fingerprint = await computeInjectionFingerprint(root, userId, depsOption)

  if (!fingerprint.ok) {
    // 指纹读取失败：不缓存，按当下扫描结果渲染（渲染层自身处理失败降级）。
    const result = await renderPersonalMemoryInjection(root, userId, options)
    recordSessionInjectedEntryIds(options.sessionID, result.entryIds, cache)
    return result
  }

  const cached = cache.get(userId, scopeKey)
  if (cached !== undefined && cached.fingerprint === fingerprint.fingerprint) {
    const injectedChars = charLength(cached.rendered)
    logInjectionEvent(log, {
      userId,
      sessionID: options.sessionID,
      injectedChars,
      injectedCount: cached.injectedCount,
      truncatedCount: cached.truncatedCount,
      cache: "hit",
      projectId: options.projectId,
      scenarioTags: options.scenarioTags ?? [],
    })
    recordSessionInjectedEntryIds(options.sessionID, cached.entryIds, cache)
    return {
      rendered: cached.rendered,
      injectedCount: cached.injectedCount,
      injectedChars,
      truncatedCount: cached.truncatedCount,
      entryIds: [...cached.entryIds],
      cache: "hit",
      skippedCount: 0,
    }
  }

  const result = await renderPersonalMemoryInjection(root, userId, options)
  recordSessionInjectedEntryIds(options.sessionID, result.entryIds, cache)
  if (result.rendered !== undefined && result.errorCode === undefined) {
    // 渲染时旁路合并统计会重写 `_index.json`；按写后指纹入缓存，保证下一回合命中原样字节。
    // 若渲染期间 rules 或索引 version 被并发改动（TOCTOU），本次旧渲染不入缓存。
    const after = await computeInjectionFingerprint(root, userId, depsOption)
    if (after.ok && sameRenderSource(fingerprint, after)) {
      cache.set(userId, scopeKey, {
        fingerprint: after.fingerprint,
        rendered: result.rendered,
        injectedCount: result.injectedCount,
        truncatedCount: result.truncatedCount,
        entryIds: [...result.entryIds],
      })
    }
  }
  return result
}

/**
 * 带缓存的注入入口：命中直接返回缓存字节并记 hit 日志；未命中委托 `renderPersonalMemoryInjection`
 * 并旁路记录会话 entryIds。任何异常都不向会话抛出。
 */
export async function getPersonalMemoryInjection(
  root: string,
  userId: string,
  options: PersonalMemoryInjectionCacheOptions = {},
): Promise<PersonalMemoryInjectionResult> {
  const cache = options.cache ?? defaultInjectionCache
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  try {
    return await getPersonalMemoryInjectionInner(root, userId, options, cache, log)
  } catch (error) {
    const code = errorCodeOf(error) ?? "unexpected"
    logInjectionReadFailure(log, { userId, sessionID: options.sessionID, errorCode: code })
    recordSessionInjectedEntryIds(options.sessionID, [], cache)
    return emptyInjectionResult("miss", "read_failed")
  }
}
