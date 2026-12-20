/**
 * 027 · 个人记忆文件存储（C-STORAGE-2/3/4）。
 *
 * - 条目真相是磁盘上的 Markdown 文件；索引只是可重建缓存。
 * - 写入：同目录临时文件 → 写入 → fsync → 关闭 → rename 覆盖，失败清理临时文件；
 *   写前比较磁盘当前 `updated_at`（乐观并发），不一致返回 conflict，不落半条。
 * - 读取分类：`empty`（目录/文件不存在）/ `ok` / `read_failed`（permission / corrupt）。
 * - 全部文件系统原语可通过 `StorageDeps` 注入，测试不碰真实权限/磁盘故障。
 */

import { randomUUID } from "node:crypto"
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { DIRECTORY_NAMES } from "./constants"
import {
  normalizeEntry,
  parseEntry,
  serializeEntry,
  validateEntry,
  type FrontmatterErrorCode,
} from "./frontmatter"
import {
  archiveEntryPath,
  archiveEntryRelativePath,
  entryPath,
  entryRelativePath,
  isEntryId,
  personalMemoryPaths,
} from "./paths"
import type { Entry } from "./types"

export type LogFn = (message: string, details?: Record<string, unknown>) => void

export interface AtomicFileHandle {
  writeFile(data: string | Uint8Array): Promise<void>
  sync(): Promise<void>
  close(): Promise<void>
}

export interface DirEntryLike {
  readonly name: string
  isFile(): boolean
  isDirectory(): boolean
}

export interface StatLike {
  isDirectory(): boolean
  isFile(): boolean
  /** 真实 fs.stat 提供；注入桩可省略（指纹摘要按 0 处理）。 */
  readonly mtimeMs?: number
  readonly size?: number
}

/** 可注入的文件系统原语；未提供项使用默认实现。 */
export interface StorageDeps {
  readonly openFile?: (path: string, flags: string) => Promise<AtomicFileHandle>
  readonly renameFile?: (from: string, to: string) => Promise<void>
  readonly removeFile?: (path: string) => Promise<void>
  readonly readText?: (path: string) => Promise<string>
  readonly readDir?: (path: string) => Promise<readonly DirEntryLike[]>
  readonly statPath?: (path: string) => Promise<StatLike>
  readonly mkdirPath?: (path: string) => Promise<unknown>
  readonly randomToken?: () => string
  readonly log?: LogFn
}

type ResolvedDeps = Required<StorageDeps>

const DEFAULT_DEPS: ResolvedDeps = {
  openFile: async (path, flags) => {
    const handle = await open(path, flags)
    return {
      writeFile: (data) => handle.writeFile(data),
      sync: () => handle.sync(),
      close: () => handle.close(),
    }
  },
  renameFile: (from, to) => rename(from, to),
  removeFile: (path) => rm(path, { force: true }),
  readText: (path) => readFile(path, "utf8"),
  readDir: (path) => readdir(path, { withFileTypes: true }),
  statPath: (path) => stat(path),
  mkdirPath: (path) => mkdir(path, { recursive: true, mode: 0o700 }),
  randomToken: () => randomUUID(),
  log: (message) => console.warn(message),
}

function merged(deps: StorageDeps = {}): ResolvedDeps {
  return {
    openFile: deps.openFile ?? DEFAULT_DEPS.openFile,
    renameFile: deps.renameFile ?? DEFAULT_DEPS.renameFile,
    removeFile: deps.removeFile ?? DEFAULT_DEPS.removeFile,
    readText: deps.readText ?? DEFAULT_DEPS.readText,
    readDir: deps.readDir ?? DEFAULT_DEPS.readDir,
    statPath: deps.statPath ?? DEFAULT_DEPS.statPath,
    mkdirPath: deps.mkdirPath ?? DEFAULT_DEPS.mkdirPath,
    randomToken: deps.randomToken ?? DEFAULT_DEPS.randomToken,
    log: deps.log ?? DEFAULT_DEPS.log,
  }
}

/** 供同层模块（如 index-store）复用同一套默认文件系统原语与日志出口。 */
export function resolveStorageDeps(deps: StorageDeps = {}): Required<StorageDeps> {
  return merged(deps)
}

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  if (!("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function isPermissionError(error: unknown): boolean {
  const code = errorCodeOf(error)
  return code === "EACCES" || code === "EPERM"
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type AtomicWriteResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string; readonly reason?: string }

async function closeHandle(handle: AtomicFileHandle, log: LogFn): Promise<void> {
  try {
    await handle.close()
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== "EBADF" && code !== "ENOENT") {
      log(`[personal-memory] 关闭临时文件失败${code ? `（${code}）` : ""}`)
    }
  }
}

/**
 * 原子写：同目录临时文件 `<target>.tmp-<random>` → 写入 → fsync → 关闭 → rename 覆盖目标。
 * 任一步失败清理临时文件并返回 `write_failed`，原目标文件保持原样（不会写一半）。
 */
export async function atomicWriteFile(
  target: string,
  data: string,
  deps?: StorageDeps,
): Promise<AtomicWriteResult> {
  const d = merged(deps)
  const temp = `${target}.tmp-${d.randomToken()}`
  let handle: AtomicFileHandle | null = null
  let tempCreated = false
  try {
    await d.mkdirPath(dirname(target))
    handle = await d.openFile(temp, "wx")
    tempCreated = true
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    handle = null
    await d.renameFile(temp, target)
    return { ok: true, path: target }
  } catch (error) {
    if (handle !== null) await closeHandle(handle, d.log)
    if (tempCreated) {
      try {
        await d.removeFile(temp)
      } catch (cleanupError) {
        const cleanupCode = errorCodeOf(cleanupError)
        if (cleanupCode !== "ENOENT") {
          d.log(`[personal-memory] 清理临时文件失败：${basename(temp)}${cleanupCode ? `（${cleanupCode}）` : ""}`)
        }
      }
    }
    const code = errorCodeOf(error)
    return {
      ok: false,
      code: "write_failed",
      message: `写入文件失败${code ? `（${code}）` : ""}：${errorMessageOf(error)}`,
      ...(code !== undefined ? { reason: code } : {}),
    }
  }
}

export type ReadFailureReason = "permission" | "corrupt"

export type RootProbeResult =
  | { readonly status: "empty" }
  | { readonly status: "ok" }
  | { readonly status: "read_failed"; readonly reason: ReadFailureReason; readonly message: string }

/** 探测指定个人记忆目录：目录缺失 ⇒ `empty`；存在且可读 ⇒ `ok`；不可读/不是目录 ⇒ `read_failed`。 */
export async function probeDirectory(directory: string, deps?: StorageDeps): Promise<RootProbeResult> {
  const d = merged(deps)
  let info: StatLike
  try {
    info = await d.statPath(directory)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") return { status: "empty" }
    if (isPermissionError(error)) {
      return { status: "read_failed", reason: "permission", message: "无权访问个人记忆目录" }
    }
    return {
      status: "read_failed",
      reason: "corrupt",
      message: `访问个人记忆目录失败${code ? `（${code}）` : ""}`,
    }
  }
  if (!info.isDirectory()) {
    return { status: "read_failed", reason: "corrupt", message: "个人记忆目录不可用" }
  }
  try {
    await d.readDir(directory)
  } catch (error) {
    if (isPermissionError(error)) {
      return { status: "read_failed", reason: "permission", message: "无权读取个人记忆目录" }
    }
    const code = errorCodeOf(error)
    return {
      status: "read_failed",
      reason: "corrupt",
      message: `读取个人记忆目录失败${code ? `（${code}）` : ""}`,
    }
  }
  return { status: "ok" }
}

/** 探测个人记忆根：目录缺失 ⇒ `empty`；存在且可读 ⇒ `ok`；不可读/不是目录 ⇒ `read_failed`。 */
export async function probePersonalMemoryRoot(
  root: string,
  userId: string,
  deps?: StorageDeps,
): Promise<RootProbeResult> {
  return probeDirectory(personalMemoryPaths(root, userId).root, deps)
}

export interface ReadEntryOptions {
  readonly expectedId?: string
  readonly deps?: StorageDeps
}

export type ReadEntryResult =
  | { readonly status: "ok"; readonly entry: Entry; readonly path: string }
  | { readonly status: "empty"; readonly path: string }
  | {
      readonly status: "read_failed"
      readonly reason: ReadFailureReason
      readonly message: string
      readonly path: string
    }

function expectedIdFromPath(filePath: string): string | undefined {
  const name = basename(filePath)
  if (!name.endsWith(".md")) return undefined
  const id = name.slice(0, -".md".length)
  return isEntryId(id) ? id : undefined
}

/** 读取单个条目文件并分类：`empty` / `ok` / `read_failed`（permission / corrupt，含 frontmatter 非法）。 */
export async function readEntryFile(
  filePath: string,
  options: ReadEntryOptions = {},
): Promise<ReadEntryResult> {
  const d = merged(options.deps)
  let text: string
  try {
    text = await d.readText(filePath)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") return { status: "empty", path: filePath }
    if (isPermissionError(error)) {
      return { status: "read_failed", reason: "permission", message: "无权读取个人记忆文件", path: filePath }
    }
    return {
      status: "read_failed",
      reason: "corrupt",
      message: `读取个人记忆文件失败${code ? `（${code}）` : ""}`,
      path: filePath,
    }
  }
  const expectedId = options.expectedId ?? expectedIdFromPath(filePath)
  const parsed = parseEntry(text, expectedId !== undefined ? { expectedId } : {})
  if (!parsed.ok) {
    return {
      status: "read_failed",
      reason: "corrupt",
      message: `条目格式不合法：${parsed.error.code}`,
      path: filePath,
    }
  }
  return { status: "ok", entry: parsed.value, path: filePath }
}

export interface ReadEntryAtOptions {
  readonly archived?: boolean
  readonly expectedId?: string
  readonly deps?: StorageDeps
}

/** 按类别 + 条目 id 读取（活跃区或归档区）。 */
export async function readEntry(
  root: string,
  userId: string,
  kind: Entry["kind"],
  entryId: string,
  options: ReadEntryAtOptions = {},
): Promise<ReadEntryResult> {
  const filePath = options.archived
    ? archiveEntryPath(root, userId, kind, entryId)
    : entryPath(root, userId, kind, entryId)
  return readEntryFile(filePath, {
    expectedId: options.expectedId ?? entryId,
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
  })
}

export interface ScannedEntry {
  readonly entry: Entry
  readonly relativePath: string
  readonly absolutePath: string
  readonly archived: boolean
}

export interface SkippedEntry {
  readonly relativePath: string
  readonly absolutePath: string
  readonly code: string
  readonly message: string
}

export type ScanResult =
  | { readonly status: "empty" }
  | {
      readonly status: "ok"
      readonly entries: readonly ScannedEntry[]
      readonly skipped: readonly SkippedEntry[]
    }
  | { readonly status: "read_failed"; readonly reason: ReadFailureReason; readonly message: string }

const ACTIVE_SCAN_DIRS = [
  DIRECTORY_NAMES.rules,
  `${DIRECTORY_NAMES.memory}/${DIRECTORY_NAMES.experiences}`,
  `${DIRECTORY_NAMES.memory}/${DIRECTORY_NAMES.procedures}`,
  `${DIRECTORY_NAMES.memory}/${DIRECTORY_NAMES.knowledge}`,
  `${DIRECTORY_NAMES.memory}/${DIRECTORY_NAMES.methods}`,
] as const

const ARCHIVE_SCAN_DIRS = [
  `${DIRECTORY_NAMES.archive}/${DIRECTORY_NAMES.rules}`,
  `${DIRECTORY_NAMES.archive}/${DIRECTORY_NAMES.experiences}`,
  `${DIRECTORY_NAMES.archive}/${DIRECTORY_NAMES.procedures}`,
  `${DIRECTORY_NAMES.archive}/${DIRECTORY_NAMES.knowledge}`,
  `${DIRECTORY_NAMES.archive}/${DIRECTORY_NAMES.methods}`,
] as const

export interface ScanEntriesOptions {
  readonly deps?: StorageDeps
  readonly log?: LogFn
  /** 扫描指定目录（供导入提交在临时目录重建索引）；缺省用当前用户个人记忆根。 */
  readonly baseDir?: string
}

/**
 * 全量扫描条目文件（只读，不改任何文件、不创建目录）：
 * 活跃区 `rules/` + `memory/<资料子目录>/`，归档区 `_archive/<子目录>/`。
 * 损坏条目记日志并跳过（不阻断其它条目），目录权限/IO 错误按 `read_failed` 上抛。
 */
export async function scanEntries(
  root: string,
  userId: string,
  options: ScanEntriesOptions = {},
): Promise<ScanResult> {
  const d = merged(options.deps)
  const log = options.log ?? d.log
  const probe =
    options.baseDir !== undefined
      ? await probeDirectory(options.baseDir, options.deps)
      : await probePersonalMemoryRoot(root, userId, options.deps)
  if (probe.status === "empty") return { status: "empty" }
  if (probe.status === "read_failed") {
    return { status: "read_failed", reason: probe.reason, message: probe.message }
  }

  const base = options.baseDir ?? personalMemoryPaths(root, userId).root
  const entries: ScannedEntry[] = []
  const skipped: SkippedEntry[] = []

  const scanDirectory = async (relativeDir: string, archived: boolean): Promise<RootProbeResult> => {
    const absoluteDir = join(base, ...relativeDir.split("/"))
    let children: readonly DirEntryLike[]
    try {
      children = await d.readDir(absoluteDir)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === "ENOENT") return { status: "ok" }
      if (isPermissionError(error)) {
        return { status: "read_failed", reason: "permission", message: `无权读取目录：${relativeDir}` }
      }
      return {
        status: "read_failed",
        reason: "corrupt",
        message: `读取目录失败：${relativeDir}${code ? `（${code}）` : ""}`,
      }
    }

    const fileNames: string[] = []
    for (const child of children) {
      if (!child.isFile()) continue
      const name = child.name
      if (!name.endsWith(".md")) continue
      const id = name.slice(0, -".md".length)
      if (!isEntryId(id)) continue
      fileNames.push(name)
    }
    fileNames.sort()

    for (const name of fileNames) {
      const id = name.slice(0, -".md".length)
      const relativePath = `${relativeDir}/${name}`
      const absolutePath = join(absoluteDir, name)
      const read = await readEntryFile(absolutePath, {
        expectedId: id,
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
      })
      if (read.status === "ok") {
        entries.push({ entry: read.entry, relativePath, absolutePath, archived })
        continue
      }
      if (read.status === "empty") continue
      if (read.reason === "permission") {
        return { status: "read_failed", reason: "permission", message: `无权读取条目：${relativePath}` }
      }
      skipped.push({
        relativePath,
        absolutePath,
        code: "corrupt",
        message: read.message,
      })
      log(`[personal-memory] 条目解析失败，跳过索引: ${relativePath} (corrupt)`)
    }
    return { status: "ok" }
  }

  for (const relativeDir of ACTIVE_SCAN_DIRS) {
    const result = await scanDirectory(relativeDir, false)
    if (result.status === "read_failed") {
      return { status: "read_failed", reason: result.reason, message: result.message }
    }
  }
  for (const relativeDir of ARCHIVE_SCAN_DIRS) {
    const result = await scanDirectory(relativeDir, true)
    if (result.status === "read_failed") {
      return { status: "read_failed", reason: result.reason, message: result.message }
    }
  }

  entries.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  )
  skipped.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  )
  return { status: "ok", entries, skipped }
}

const PATH_LOCKS = new Map<string, Promise<unknown>>()

/** 同路径操作串行化（进程内锁）；供写条目与索引读改写等跨模块复用。 */
export async function withPathLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = PATH_LOCKS.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(task)
  PATH_LOCKS.set(key, run)
  try {
    return await run
  } finally {
    if (PATH_LOCKS.get(key) === run) PATH_LOCKS.delete(key)
  }
}

export interface WriteEntryOptions {
  /** `null` 表示新建；非 `null` 必须与磁盘当前 `updated_at` 完全一致，否则 `conflict`。 */
  readonly expectedUpdatedAt: string | null
  /** 默认写活跃区；`true` 写归档区 `_archive/...`。 */
  readonly archived?: boolean
  readonly deps?: StorageDeps
  readonly log?: LogFn
}

export type WriteEntryResult =
  | {
      readonly ok: true
      readonly entry: Entry
      readonly relativePath: string
      readonly absolutePath: string
      readonly created: boolean
    }
  | {
      readonly ok: false
      readonly code: "conflict"
      readonly message: string
      readonly currentUpdatedAt: string | null
    }
  | { readonly ok: false; readonly code: "read_failed" | "write_failed"; readonly message: string }
  | {
      readonly ok: false
      readonly code: FrontmatterErrorCode
      readonly message: string
      readonly field?: string
    }

/** 写入前校验错误文案（C-STORAGE-5，中文、不含内部术语）。 */
const WRITE_ERROR_MESSAGES: Record<FrontmatterErrorCode, string> = {
  bad_frontmatter: "条目格式不合法",
  invalid_id: "条目编号不合法",
  invalid_kind: "类别不在可选范围内",
  invalid_scope: "适用范围不可用",
  invalid_status: "条目状态不合法",
  invalid_confidence: "确认状态不合法",
  invalid_source: "来源字段不合法",
  invalid_time: "时间不合法",
  title_too_long: "标题过长，请精简",
  body_too_long: "内容超出上限，请拆成多条，或改存项目 / 知识库文件指针",
  bad_request: "标题和内容不能为空",
}

/**
 * 写单个条目：校验 → 按绝对路径串行加锁 → 读磁盘当前值比较 `expected_updated_at` →
 * 原子写。冲突返回 `conflict`（带磁盘当前 `updated_at`），不落半条。
 */
export async function writeEntry(
  root: string,
  userId: string,
  input: Entry,
  options: WriteEntryOptions,
): Promise<WriteEntryResult> {
  const normalized = normalizeEntry(input)
  const validation = validateEntry(normalized)
  if (validation) {
    return {
      ok: false,
      code: validation.code,
      message: WRITE_ERROR_MESSAGES[validation.code],
      ...(validation.field !== undefined ? { field: validation.field } : {}),
    }
  }

  const archived = options.archived === true
  const relativePath = archived
    ? archiveEntryRelativePath(normalized.kind, normalized.id)
    : entryRelativePath(normalized.kind, normalized.id)
  const absolutePath = archived
    ? archiveEntryPath(root, userId, normalized.kind, normalized.id)
    : entryPath(root, userId, normalized.kind, normalized.id)
  const serialized = serializeEntry(normalized)
  const d = merged(options.deps)
  const log = options.log ?? d.log

  return withPathLock(resolve(absolutePath), async (): Promise<WriteEntryResult> => {
    const current = await readEntryFile(absolutePath, {
      expectedId: normalized.id,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
    })
    if (current.status === "read_failed") {
      log(`[personal-memory] 读取条目失败，拒绝覆盖: ${relativePath} (${current.reason})`)
      return { ok: false, code: "read_failed", message: "读取条目失败，请刷新后再试" }
    }
    const exists = current.status === "ok"
    const currentUpdatedAt = exists ? current.entry.updated_at : null

    if (options.expectedUpdatedAt === null) {
      if (exists) {
        return {
          ok: false,
          code: "conflict",
          message: "这条记忆已被修改，请刷新后再试",
          currentUpdatedAt,
        }
      }
    } else if (!exists || currentUpdatedAt !== options.expectedUpdatedAt) {
      return {
        ok: false,
        code: "conflict",
        message: "这条记忆已被修改，请刷新后再试",
        currentUpdatedAt,
      }
    }

    const written = await atomicWriteFile(absolutePath, serialized, options.deps)
    if (!written.ok) {
      return { ok: false, code: "write_failed", message: written.message }
    }
    return {
      ok: true,
      entry: normalized,
      relativePath,
      absolutePath,
      created: !exists,
    }
  })
}
