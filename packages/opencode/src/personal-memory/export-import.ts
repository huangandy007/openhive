/**
 * 027 · 个人记忆导出 / 导入领域模块（FR-051，C-STORAGE-6/7，data-model §10）。
 *
 * - 导出（zip / markdown）只读、不写审计：zip 含 `manifest.json`（版本/计数/逐文件 sha256）
 *   与 `personal-memory/` 白名单整目录；markdown 为只读阅读版，明确标记不可导入。
 * - 导入两步：validate 全量校验后把待导入包暂存到用户级 token 目录（不碰现有目录）；
 *   commit 再次校验摘要 → 回滚点 → 同父临时目录解压并重建索引 → 同卷 rename 原子替换
 *   → 清理临时备份 → 写 `personal_memory.update`（detail 只含计数与 rollback_id）。
 * - 任一步失败恢复旧目录并清理临时产物，不留半换状态；校验失败/未确认/过期零改动。
 *
 * ZIP 读写在本文件内用 `node:zlib` + 小 CRC32 实现（不新增依赖）：
 * 读取时在解压前检查声明大小/文件数、解压时带输出上限，拒绝 zip slip / 绝对路径 /
 * 反斜杠 / 盘符 / 符号链接 / 加密条目 / 不支持压缩法 / 结构损坏。
 */

import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import {
  buildImportAuditEvent,
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditOptions,
} from "./audit-adapter"
import { isValidConflictRecord } from "./conflicts"
import {
  ARCHIVE_DIRECTORIES,
  IMPORT_UPLOAD_HARD_CAP_BYTES,
  KIND_DIRECTORIES,
  KIND_LABELS,
  FILE_NAMES,
  isRuleKind,
  personalMemoryImportLimits,
  personalMemoryRollbackKeep,
  type PersonalMemoryKind,
} from "./constants"
import { withEntriesMutationLock } from "./entries"
import { parseEntry, formatUtcTimestamp } from "./frontmatter"
import { isValidIndexFileShape, rebuildIndex } from "./index-store"
import { isAllowedPersonalMemoryRelativePath, personalMemoryPaths } from "./paths"
import { isValidProposalRecord, validateProposalContent } from "./proposal-store"
import {
  probePersonalMemoryRoot,
  withPathLock,
  type AtomicFileHandle,
  type DirEntryLike,
  type LogFn,
  type StatLike,
  type StorageDeps,
} from "./storage"

// ── 注入依赖（测试可注入故障/守卫；默认使用真实文件系统） ──────────────

export interface ExportImportDeps {
  readonly readBytes?: (path: string) => Promise<Uint8Array>
  readonly writeBytes?: (path: string, data: Uint8Array) => Promise<void>
  readonly readText?: (path: string) => Promise<string>
  readonly openFile?: (path: string, flags: string) => Promise<AtomicFileHandle>
  readonly rename?: (from: string, to: string) => Promise<void>
  readonly remove?: (path: string) => Promise<void>
  readonly readDir?: (path: string) => Promise<readonly DirEntryLike[]>
  readonly stat?: (path: string) => Promise<StatLike>
  readonly mkdir?: (path: string) => Promise<unknown>
  readonly copyFile?: (from: string, to: string) => Promise<void>
  readonly randomToken?: () => string
  readonly log?: LogFn
}

interface ResolvedDeps {
  readonly readBytes: (path: string) => Promise<Uint8Array>
  readonly writeBytes: (path: string, data: Uint8Array) => Promise<void>
  readonly readText: (path: string) => Promise<string>
  readonly openFile?: (path: string, flags: string) => Promise<AtomicFileHandle>
  readonly rename: (from: string, to: string) => Promise<void>
  readonly remove: (path: string) => Promise<void>
  readonly readDir: (path: string) => Promise<readonly DirEntryLike[]>
  readonly stat: (path: string) => Promise<StatLike>
  readonly mkdir: (path: string) => Promise<unknown>
  readonly copyFile: (from: string, to: string) => Promise<void>
  readonly randomToken: () => string
  readonly log: LogFn
}

function resolveDeps(deps: ExportImportDeps = {}): ResolvedDeps {
  return {
    readBytes:
      deps.readBytes ??
      (async (path) => new Uint8Array(await readFile(path))),
    writeBytes:
      deps.writeBytes ??
      (async (path, data) => {
        await writeFile(path, data)
      }),
    readText: deps.readText ?? ((path) => readFile(path, "utf8")),
    ...(deps.openFile !== undefined ? { openFile: deps.openFile } : {}),
    rename: deps.rename ?? ((from, to) => rename(from, to)),
    remove:
      deps.remove ??
      (async (path) => {
        await rm(path, { recursive: true, force: true })
      }),
    readDir: deps.readDir ?? ((path) => readdir(path, { withFileTypes: true })),
    stat: deps.stat ?? ((path) => stat(path)),
    mkdir:
      deps.mkdir ??
      ((path) => mkdir(path, { recursive: true, mode: 0o700 })),
    copyFile: deps.copyFile ?? ((from, to) => copyFile(from, to)),
    randomToken: deps.randomToken ?? (() => randomUUID()),
    log: deps.log ?? ((message) => console.warn(message)),
  }
}

function storageDepsOf(deps: ResolvedDeps): StorageDeps {
  return {
    readText: deps.readText,
    readDir: deps.readDir,
    statPath: deps.stat,
    mkdirPath: deps.mkdir,
    renameFile: deps.rename,
    removeFile: deps.remove,
    ...(deps.openFile !== undefined ? { openFile: deps.openFile } : {}),
    randomToken: deps.randomToken,
    log: deps.log,
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function compactTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  )
}

function hashUserId(userId: string): string {
  return createHash("sha256").update(userId, "utf8").digest("hex").slice(0, 16)
}

// ── 最小 ZIP 写入器（store / deflate，UTF-8 文件名） ─────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipWriteEntry {
  readonly path: string
  readonly data: Uint8Array
}

function writeZip(entries: readonly ZipWriteEntry[]): Uint8Array {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const raw = Buffer.from(entry.data)
    const name = Buffer.from(entry.path, "utf8")
    const compressed = deflateRawSync(raw)
    const useDeflate = compressed.length < raw.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? compressed : raw
    if (raw.length > 0xffffffff || payload.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error("导出包超过 ZIP 大小上限")
    }
    const crc = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 文件名
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12) // 1980-01-01 固定时间戳（确定性输出）
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, payload)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(payload.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38) // 普通文件，非符号链接
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)

    offset += local.length + name.length + payload.length
  }
  const cdBuffer = Buffer.concat(central)
  if (entries.length > 0xffff || cdBuffer.length > 0xffffffff || offset > 0xffffffff) {
    throw new Error("导出包超过 ZIP 大小上限")
  }
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return new Uint8Array(Buffer.concat([...chunks, cdBuffer, eocd]))
}

// ── 导出 ────────────────────────────────────────────────────────────

export interface ExportManifestFile {
  readonly path: string
  readonly sha256: string
  readonly bytes: number
}

export interface ExportManifestCounts {
  readonly entries: number
  readonly rules: number
  readonly memories: number
  readonly pending: number
  readonly archived: number
  readonly conflicts: number
  readonly promotions: number
}

export interface ExportManifest {
  readonly format: "openhive-personal-memory"
  readonly version: 1
  readonly exported_at: string
  readonly userId: string
  readonly counts: ExportManifestCounts
  readonly files: readonly ExportManifestFile[]
}

export type ExportFormat = "zip" | "markdown"

export interface ExportPersonalMemoryInput {
  readonly root: string
  readonly userId: string
  readonly format?: string
  readonly now?: Date
  readonly deps?: ExportImportDeps
  readonly env?: Record<string, string | undefined>
}

export type ExportPersonalMemoryResult =
  | {
      readonly ok: true
      readonly format: ExportFormat
      readonly bytes: Uint8Array
      readonly contentType: string
      readonly filename: string
      readonly manifest?: ExportManifest
    }
  | { readonly ok: false; readonly code: "bad_request" | "read_failed"; readonly message: string }

interface CollectedFile {
  readonly relativePath: string
  readonly bytes: Uint8Array
}

interface CollectedMemory {
  readonly files: readonly CollectedFile[]
  readonly counts: ExportManifestCounts
}

type CollectResult =
  | { readonly ok: true; readonly data: CollectedMemory }
  | { readonly ok: false; readonly message: string }

function isEntryMarkdownPath(relativePath: string): boolean {
  if (!relativePath.endsWith(".md")) return false
  if (relativePath.startsWith("rules/") || relativePath.startsWith("memory/")) return true
  return relativePath.startsWith("_archive/") && !relativePath.startsWith("_archive/_inbox/")
}

function logFixed(deps: ResolvedDeps, message: string, fields: Record<string, string>): void {
  const suffix = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ")
  deps.log(suffix === "" ? `[personal-memory] ${message}` : `[personal-memory] ${message} (${suffix})`)
}

async function collectMemoryFiles(
  root: string,
  userId: string,
  deps: ResolvedDeps,
): Promise<CollectResult> {
  const probe = await probePersonalMemoryRoot(root, userId, storageDepsOf(deps))
  if (probe.status === "read_failed") return { ok: false, message: probe.message }
  if (probe.status === "empty") {
    return {
      ok: true,
      data: {
        files: [],
        counts: { entries: 0, rules: 0, memories: 0, pending: 0, archived: 0, conflicts: 0, promotions: 0 },
      },
    }
  }
  const base = personalMemoryPaths(root, userId).root
  const collected: CollectedFile[] = []

  const walk = async (directory: string, prefix: string): Promise<boolean> => {
    let children: readonly DirEntryLike[]
    try {
      children = await deps.readDir(directory)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === "ENOENT") return true
      logFixed(deps, "读取导出目录失败", {
        path: prefix === "" ? "." : prefix,
        error_code: code ?? "unknown",
      })
      return false
    }
    const sorted = [...children].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const child of sorted) {
      if (child.isDirectory()) {
        if (!(await walk(join(directory, child.name), prefix === "" ? child.name : `${prefix}/${child.name}`))) {
          return false
        }
        continue
      }
      if (!child.isFile()) continue
      const relativePath = prefix === "" ? child.name : `${prefix}/${child.name}`
      if (!isAllowedPersonalMemoryRelativePath(relativePath)) continue
      try {
        const bytes = await deps.readBytes(join(directory, child.name))
        collected.push({ relativePath, bytes })
      } catch (error) {
        logFixed(deps, "读取导出文件失败", {
          path: relativePath,
          error_code: errorCodeOf(error) ?? "unknown",
        })
        return false
      }
    }
    return true
  }
  if (!(await walk(base, ""))) return { ok: false, message: "读取失败" }
  collected.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  )

  // C-STORAGE-2：单条条目 frontmatter 损坏时跳过该条目并记日志，不阻断其余内容导出；
  // zip 与 markdown 共用同一份过滤结果，保证两种导出件一致。
  const exported: CollectedFile[] = []
  for (const file of collected) {
    if (!isEntryMarkdownPath(file.relativePath)) {
      exported.push(file)
      continue
    }
    const fileName = file.relativePath.slice(file.relativePath.lastIndexOf("/") + 1)
    const expectedId = fileName.slice(0, -3)
    const parsed = parseEntry(Buffer.from(file.bytes).toString("utf8"), { expectedId })
    if (!parsed.ok) {
      logFixed(deps, "导出跳过损坏条目", { path: file.relativePath, error_code: "bad_frontmatter" })
      continue
    }
    exported.push(file)
  }

  const counts = {
    entries: 0,
    rules: 0,
    memories: 0,
    pending: 0,
    archived: 0,
    conflicts: 0,
    promotions: 0,
  }
  const jsonParseFailed = (path: string, error: unknown): CollectResult => {
    logFixed(deps, "导出解析 JSON 失败", { path, error_code: errorCodeOf(error) ?? "json_parse_failed" })
    return { ok: false, message: "读取失败" }
  }
  for (const file of exported) {
    const path = file.relativePath
    if (path.startsWith("rules/")) {
      counts.rules += 1
    } else if (path.startsWith("memory/")) {
      counts.memories += 1
    } else if (path.startsWith("_archive/") && path.endsWith(".md") && !path.startsWith("_archive/_inbox/")) {
      counts.archived += 1
    } else if (path.startsWith("_inbox/") && path.endsWith(".json")) {
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(file.bytes).toString("utf8"))
      } catch (error) {
        return jsonParseFailed(path, error)
      }
      if (!isRecord(parsed)) return { ok: false, message: "读取失败" }
      if (parsed.state === "pending") counts.pending += 1
    } else if (path === FILE_NAMES.conflicts) {
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(file.bytes).toString("utf8"))
      } catch (error) {
        return jsonParseFailed(path, error)
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.conflicts)) return { ok: false, message: "读取失败" }
      counts.conflicts = parsed.conflicts.length
    } else if (path === FILE_NAMES.promotions) {
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(file.bytes).toString("utf8"))
      } catch (error) {
        return jsonParseFailed(path, error)
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.promotions)) return { ok: false, message: "读取失败" }
      counts.promotions = parsed.promotions.length
    }
  }
  counts.entries = counts.rules + counts.memories
  return { ok: true, data: { files: exported, counts } }
}

function buildExportZip(
  userId: string,
  collected: CollectedMemory,
  timestamp: string,
): { readonly zip: Uint8Array; readonly manifest: ExportManifest } {
  const manifestFiles: ExportManifestFile[] = collected.files.map((file) => ({
    path: `personal-memory/${file.relativePath}`,
    sha256: sha256Hex(file.bytes),
    bytes: file.bytes.length,
  }))
  const manifest: ExportManifest = {
    format: "openhive-personal-memory",
    version: 1,
    exported_at: timestamp,
    userId: hashUserId(userId),
    counts: collected.counts,
    files: manifestFiles,
  }
  const zip = writeZip([
    { path: "manifest.json", data: new Uint8Array(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")) },
    ...collected.files.map((file) => ({
      path: `personal-memory/${file.relativePath}`,
      data: file.bytes,
    })),
  ])
  return { zip, manifest }
}

const 状态标签: Readonly<Record<string, string>> = {
  active: "生效中",
  disabled: "已停用",
  superseded: "已被取代",
  archived: "已归档",
}

function buildExportMarkdown(collected: CollectedMemory): Uint8Array {
  const lines: string[] = [
    "# 个人记忆导出（仅供阅读）",
    "",
    "> 本文件仅供阅读，不能用于导入。如需恢复或迁移，请使用 zip 导出包。",
    "",
  ]
  for (const file of collected.files) {
    if (!file.relativePath.startsWith("rules/") && !file.relativePath.startsWith("memory/")) continue
    const text = Buffer.from(file.bytes).toString("utf8")
    const fileName = file.relativePath.slice(file.relativePath.lastIndexOf("/") + 1)
    const expectedId = fileName.endsWith(".md") ? fileName.slice(0, -3) : undefined
    const parsed = parseEntry(text, expectedId !== undefined ? { expectedId } : {})
    if (!parsed.ok) throw new Error(parsed.error.message)
    const entry = parsed.value
    lines.push(`## ${entry.title}`, "")
    lines.push(`- 类别：${KIND_LABELS[entry.kind]}（${entry.kind}）`)
    lines.push(`- 作用域：${entry.scope}`)
    lines.push(`- 更新时间：${entry.updated_at}`)
    lines.push(`- 条目 id：${entry.id}`)
    lines.push(`- 状态：${状态标签[entry.status] ?? entry.status}`)
    lines.push("", entry.body, "", "---", "")
  }
  return new Uint8Array(Buffer.from(lines.join("\n"), "utf8"))
}

/**
 * 导出个人记忆（只读）：`format=zip`（默认）或 `format=markdown`；不写审计、不改目录。
 * `now` 由调用方传入（纯函数便于测试）。
 */
export async function exportPersonalMemory(
  input: ExportPersonalMemoryInput,
): Promise<ExportPersonalMemoryResult> {
  const rawFormat = input.format === undefined || input.format === "" ? "zip" : input.format
  if (rawFormat !== "zip" && rawFormat !== "markdown") {
    return { ok: false, code: "bad_request", message: "导出格式不合法" }
  }
  const format: ExportFormat = rawFormat
  const now = input.now ?? new Date()
  const timestamp = formatUtcTimestamp(now)
  const compact = compactTimestamp(now)
  const deps = resolveDeps(input.deps)
  const collected = await collectMemoryFiles(input.root, input.userId, deps)
  if (!collected.ok) return { ok: false, code: "read_failed", message: "读取失败" }

  if (format === "markdown") {
    try {
      const bytes = buildExportMarkdown(collected.data)
      return {
        ok: true,
        format,
        bytes,
        contentType: "text/markdown; charset=utf-8",
        filename: `personal-memory-${input.userId}-${compact}.md`,
      }
    } catch (error) {
      logFixed(deps, "导出生成 markdown 失败", { error_code: errorCodeOf(error) ?? "markdown_failed" })
      return { ok: false, code: "read_failed", message: "读取失败" }
    }
  }

  try {
    const built = buildExportZip(input.userId, collected.data, timestamp)
    return {
      ok: true,
      format,
      bytes: built.zip,
      contentType: "application/zip",
      filename: `personal-memory-${input.userId}-${compact}.zip`,
      manifest: built.manifest,
    }
  } catch (error) {
    logFixed(deps, "导出打包失败", { error_code: errorCodeOf(error) ?? "pack_failed" })
    return { ok: false, code: "read_failed", message: "读取失败" }
  }
}

// ── 导入校验（validate） ────────────────────────────────────────────

/** 校验通过后的暂存有效期（毫秒）。 */
export const IMPORT_TOKEN_TTL_MS = 60 * 60 * 1000

export type ImportErrorCode =
  | "bad_frontmatter"
  | "too_large"
  | "bad_path"
  | "sha_mismatch"
  | "unsupported_version"
  | "limit_exceeded"

export interface ImportValidationError {
  readonly path: string
  readonly code: ImportErrorCode
  readonly message: string
}

export interface ImportSummary {
  readonly entries: number
  readonly rules: number
  readonly memories: number
  readonly pending: number
  readonly archived: number
  readonly conflicts: number
}

export interface ValidateImportInput {
  readonly root: string
  readonly userId: string
  readonly bytes: Uint8Array
  readonly now?: Date
  readonly env?: Record<string, string | undefined>
  readonly deps?: ExportImportDeps
}

export type ValidateImportResult =
  | {
      readonly ok: true
      readonly importId: string
      readonly summary: ImportSummary
      readonly warnings: readonly string[]
      readonly expiresAt: string
    }
  | { readonly ok: false; readonly code: "too_large"; readonly message: string }
  | { readonly ok: false; readonly code: "invalid_export"; readonly errors: readonly ImportValidationError[] }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string }

interface ZipCentralEntry {
  readonly name: string
  readonly flags: number
  readonly method: number
  readonly crc: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly externalAttrs: number
  readonly localOffset: number
}

type CentralParseResult =
  | { readonly ok: true; readonly entries: readonly ZipCentralEntry[] }
  | { readonly ok: false; readonly message: string }

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function readCentralDirectory(bytes: Uint8Array): CentralParseResult {
  const buffer = asBuffer(bytes)
  if (buffer.length < 22) return { ok: false, message: "导出包结构不完整" }
  let eocd = -1
  const stop = Math.max(0, buffer.length - 22 - 65535)
  for (let index = buffer.length - 22; index >= stop; index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) return { ok: false, message: "导出包不是合法 zip 文件" }
  const commentLength = buffer.readUInt16LE(eocd + 20)
  if (eocd + 22 + commentLength !== buffer.length) return { ok: false, message: "导出包结构不完整" }
  const diskNumber = buffer.readUInt16LE(eocd + 4)
  const cdDisk = buffer.readUInt16LE(eocd + 6)
  const totalOnDisk = buffer.readUInt16LE(eocd + 8)
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  const cdSize = buffer.readUInt32LE(eocd + 12)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, message: "不支持 zip64 格式" }
  }
  if (diskNumber !== 0 || cdDisk !== 0 || totalOnDisk !== totalEntries) {
    return { ok: false, message: "不支持分卷 zip" }
  }
  if (cdOffset + cdSize > eocd) return { ok: false, message: "中央目录越界" }
  const entries: ZipCentralEntry[] = []
  let cursor = cdOffset
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > buffer.length) return { ok: false, message: "中央目录损坏" }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) return { ok: false, message: "中央目录签名错误" }
    const flags = buffer.readUInt16LE(cursor + 8)
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLen = buffer.readUInt16LE(cursor + 32)
    const diskStart = buffer.readUInt16LE(cursor + 34)
    const externalAttrs = buffer.readUInt32LE(cursor + 38)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLen
    if (next > buffer.length) return { ok: false, message: "中央目录条目越界" }
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8")
    cursor = next
    if (diskStart !== 0) return { ok: false, message: "不支持分卷 zip" }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      return { ok: false, message: "不支持 zip64 格式" }
    }
    entries.push({ name, flags, method, crc, compressedSize, uncompressedSize, externalAttrs, localOffset })
  }
  if (cursor !== cdOffset + cdSize) return { ok: false, message: "中央目录长度不一致" }
  return { ok: true, entries }
}

function isSafeZipEntryName(name: string): boolean {
  const check = name.endsWith("/") ? name.slice(0, -1) : name
  if (check.length === 0 || check.endsWith("/")) return false
  if (check.startsWith("/") || check.includes("\\") || check.includes("\0")) return false
  if (/^[A-Za-z]:/.test(check)) return false
  if (/[\u0000-\u001f\u007f]/.test(check)) return false
  const segments = check.split("/")
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== ".." && !segment.includes(":"))
}

function isUnsupportedZipEntryType(externalAttrs: number, isDirectory: boolean): boolean {
  const mode = (externalAttrs >>> 16) & 0xffff
  const fileType = mode & 0o170000
  if (fileType === 0) return false
  return isDirectory ? fileType !== 0o040000 : fileType !== 0o100000
}

type ExtractResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string }

function extractZipEntry(buffer: Buffer, entry: ZipCentralEntry): ExtractResult {
  if ((entry.flags & 0x0001) !== 0 || (entry.flags & 0x0040) !== 0) {
    return { ok: false, message: "不支持加密条目" }
  }
  if (entry.method !== 0 && entry.method !== 8) {
    return { ok: false, message: `不支持的压缩方式：${entry.method}` }
  }
  if (entry.localOffset + 30 > buffer.length) return { ok: false, message: "本地文件头越界" }
  if (buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) return { ok: false, message: "本地文件头签名错误" }
  const localFlags = buffer.readUInt16LE(entry.localOffset + 6)
  if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0040) !== 0) {
    return { ok: false, message: "不支持加密条目" }
  }
  const localMethod = buffer.readUInt16LE(entry.localOffset + 8)
  if (localMethod !== entry.method) return { ok: false, message: "本地头压缩方式与中央目录不一致" }
  const localNameLength = buffer.readUInt16LE(entry.localOffset + 26)
  const localExtraLength = buffer.readUInt16LE(entry.localOffset + 28)
  const nameStart = entry.localOffset + 30
  const localName = buffer.subarray(nameStart, nameStart + localNameLength).toString("utf8")
  if (localName !== entry.name) return { ok: false, message: "本地头文件名与中央目录不一致" }
  const dataStart = nameStart + localNameLength + localExtraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > buffer.length) return { ok: false, message: "压缩数据越界" }
  const payload = buffer.subarray(dataStart, dataEnd)
  let raw: Buffer
  if (entry.method === 0) {
    raw = payload
  } else {
    try {
      raw = inflateRawSync(payload, { maxOutputLength: Math.max(1, entry.uncompressedSize) })
    } catch (error) {
      return {
        ok: false,
        message: `解压失败：${error instanceof Error ? error.message : "未知错误"}`,
      }
    }
  }
  if (raw.length !== entry.uncompressedSize) return { ok: false, message: "解压大小与声明不一致" }
  if (crc32(raw) !== entry.crc) return { ok: false, message: "CRC 校验失败" }
  return { ok: true, bytes: new Uint8Array(raw) }
}

function kindMatchesRelativePath(kind: PersonalMemoryKind, relativePath: string): boolean {
  if (relativePath.startsWith("rules/")) return isRuleKind(kind)
  if (relativePath.startsWith("memory/")) {
    const directory = relativePath.split("/").slice(0, 2).join("/")
    return KIND_DIRECTORIES[kind] === directory
  }
  if (relativePath.startsWith("_archive/")) {
    const archiveDir = relativePath.split("/")[1]
    if (archiveDir === "rules") return isRuleKind(kind)
    return ARCHIVE_DIRECTORIES[kind] === archiveDir
  }
  return true
}

function fileNameId(fileName: string, suffix: ".md" | ".json"): string {
  return fileName.slice(0, -suffix.length)
}

function addContentErrors(
  relativePath: string,
  bytes: Uint8Array,
  errors: ImportValidationError[],
): void {
  const text = Buffer.from(bytes).toString("utf8")
  const fileName = relativePath.slice(relativePath.lastIndexOf("/") + 1)

  const isActiveEntry = relativePath.startsWith("rules/") || relativePath.startsWith("memory/")
  const isArchiveEntry =
    relativePath.startsWith("_archive/") &&
    relativePath.endsWith(".md") &&
    !relativePath.startsWith("_archive/_inbox/")
  if (isActiveEntry || isArchiveEntry) {
    if (!fileName.endsWith(".md")) return
    const expectedId = fileNameId(fileName, ".md")
    const parsed = parseEntry(text, { expectedId })
    if (!parsed.ok) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: parsed.error.message })
      return
    }
    if (!kindMatchesRelativePath(parsed.value.kind, relativePath)) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: "条目类别与目录不一致" })
    }
    return
  }

  const isProposal =
    (relativePath.startsWith("_inbox/") && relativePath.endsWith(".json")) ||
    (relativePath.startsWith("_archive/_inbox/") && relativePath.endsWith(".json"))
  if (isProposal) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      errors.push({
        path: relativePath,
        code: "bad_frontmatter",
        message: `提议文件损坏：${error instanceof Error ? error.message : "JSON 解析失败"}`,
      })
      return
    }
    const expectedId = fileNameId(fileName, ".json")
    if (!isValidProposalRecord(parsed) || parsed.id !== expectedId) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: "提议文件结构不合法" })
      return
    }
    const content = validateProposalContent({
      kind: parsed.kind,
      scope: parsed.scope,
      title: parsed.title,
      body: parsed.body,
      source: parsed.source,
      confidence: parsed.confidence,
    })
    if (!content.ok) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: content.message })
    }
    return
  }

  if (relativePath === FILE_NAMES.conflicts) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      errors.push({
        path: relativePath,
        code: "bad_frontmatter",
        message: `冲突记录文件损坏：${error instanceof Error ? error.message : "JSON 解析失败"}`,
      })
      return
    }
    if (
      !isRecord(parsed) ||
      !Array.isArray(parsed.conflicts) ||
      !parsed.conflicts.every((item) => isValidConflictRecord(item))
    ) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: "冲突记录结构不合法" })
    }
    return
  }

  if (relativePath === FILE_NAMES.promotions) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      errors.push({
        path: relativePath,
        code: "bad_frontmatter",
        message: `提升记录文件损坏：${error instanceof Error ? error.message : "JSON 解析失败"}`,
      })
      return
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.version !== "number" ||
      !Number.isSafeInteger(parsed.version) ||
      parsed.version < 1 ||
      !Array.isArray(parsed.promotions) ||
      !parsed.promotions.every((item) => isRecord(item))
    ) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: "提升记录结构不合法" })
    }
    return
  }

  if (relativePath === FILE_NAMES.index) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      errors.push({
        path: relativePath,
        code: "bad_frontmatter",
        message: `索引文件损坏：${error instanceof Error ? error.message : "JSON 解析失败"}`,
      })
      return
    }
    if (!isValidIndexFileShape(parsed)) {
      errors.push({ path: relativePath, code: "bad_frontmatter", message: "索引文件结构不合法" })
    }
  }
}

function countFromFiles(files: ReadonlyMap<string, Uint8Array>, log: LogFn): ExportManifestCounts {
  const counts = {
    entries: 0,
    rules: 0,
    memories: 0,
    pending: 0,
    archived: 0,
    conflicts: 0,
    promotions: 0,
  }
  const logParseFailure = (path: string, error: unknown) => {
    log(
      `[personal-memory] 导入统计解析 JSON 失败 (path=${path}, error_code=${errorCodeOf(error) ?? "json_parse_failed"})`,
    )
  }
  for (const [path, bytes] of files) {
    if (path.startsWith("rules/")) {
      counts.rules += 1
    } else if (path.startsWith("memory/")) {
      counts.memories += 1
    } else if (path.startsWith("_archive/") && path.endsWith(".md") && !path.startsWith("_archive/_inbox/")) {
      counts.archived += 1
    } else if (path.startsWith("_inbox/") && path.endsWith(".json")) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"))
        if (isRecord(parsed) && parsed.state === "pending") counts.pending += 1
      } catch (error) {
        // 内容错误已由 addContentErrors 报告；计数按未匹配处理，但保留固定字段日志
        logParseFailure(path, error)
      }
    } else if (path === FILE_NAMES.conflicts) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"))
        if (isRecord(parsed) && Array.isArray(parsed.conflicts)) counts.conflicts = parsed.conflicts.length
      } catch (error) {
        logParseFailure(path, error)
      }
    } else if (path === FILE_NAMES.promotions) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"))
        if (isRecord(parsed) && Array.isArray(parsed.promotions)) counts.promotions = parsed.promotions.length
      } catch (error) {
        logParseFailure(path, error)
      }
    }
  }
  counts.entries = counts.rules + counts.memories
  return counts
}

function summaryOf(counts: ExportManifestCounts): ImportSummary {
  return {
    entries: counts.entries,
    rules: counts.rules,
    memories: counts.memories,
    pending: counts.pending,
    archived: counts.archived,
    conflicts: counts.conflicts,
  }
}

function normalizeManifestFilePaths(
  rawPath: string,
  rootPrefix: string | undefined,
): string | null {
  if (rawPath.startsWith("personal-memory/")) {
    const rel = rawPath.slice("personal-memory/".length)
    return isAllowedPersonalMemoryRelativePath(rel) ? rel : null
  }
  if (rootPrefix && rawPath.startsWith(rootPrefix)) {
    const rel = rawPath.slice(rootPrefix.length)
    return isAllowedPersonalMemoryRelativePath(rel) ? rel : null
  }
  return isAllowedPersonalMemoryRelativePath(rawPath) ? rawPath : null
}

function normalizeContentName(name: string, rootPrefix: string | undefined): string | null {
  if (name.startsWith("personal-memory/")) {
    const rel = name.slice("personal-memory/".length)
    return isAllowedPersonalMemoryRelativePath(rel) ? rel : null
  }
  if (rootPrefix && name.startsWith(rootPrefix)) {
    const rel = name.slice(rootPrefix.length)
    return isAllowedPersonalMemoryRelativePath(rel) ? rel : null
  }
  return isAllowedPersonalMemoryRelativePath(name) ? name : null
}

function importStoreDirectory(root: string, userId: string): string {
  return join(dirname(personalMemoryPaths(root, userId).root), "personal-memory-import")
}

interface ImportTokenMeta {
  readonly importId: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly summary: ImportSummary
  readonly counts: ExportManifestCounts
  readonly warnings: readonly string[]
}

export function importIdOf(meta: unknown): string | null {
  if (!isRecord(meta)) return null
  return typeof meta.importId === "string" ? meta.importId : null
}

async function pruneExpiredTokens(storeDir: string, nowIso: string, deps: ResolvedDeps): Promise<void> {
  let children: readonly DirEntryLike[]
  try {
    children = await deps.readDir(storeDir)
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return
    deps.log(`[personal-memory] 清理过期导入暂存失败：${error instanceof Error ? error.message : "unknown"}`)
    return
  }
  for (const child of children) {
    if (!child.isFile() || !child.name.endsWith(".meta.json")) continue
    const metaPath = join(storeDir, child.name)
    let text: string
    try {
      text = await deps.readText(metaPath)
    } catch (error) {
      deps.log(`[personal-memory] 读取导入暂存元数据失败：${error instanceof Error ? error.message : "unknown"}`)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      deps.log(`[personal-memory] 导入暂存元数据损坏：${error instanceof Error ? error.message : "unknown"}`)
      continue
    }
    if (!isRecord(parsed) || typeof parsed.expiresAt !== "string") continue
    if (parsed.expiresAt > nowIso) continue
    const base = child.name.slice(0, -".meta.json".length)
    try {
      await deps.remove(metaPath)
      await deps.remove(join(storeDir, `${base}.zip`))
    } catch (error) {
      deps.log(`[personal-memory] 删除过期导入暂存失败：${error instanceof Error ? error.message : "unknown"}`)
    }
  }
}

function tokenIdFromRandom(randomToken: string): string {
  const cleaned = randomToken.toLowerCase().replace(/[^a-z0-9]/g, "")
  return `im_${(cleaned + "000000000000").slice(0, 12)}`
}

interface ValidatedArchive {
  readonly files: Map<string, Uint8Array>
  readonly counts: ExportManifestCounts
  readonly summary: ImportSummary
  readonly warnings: readonly string[]
}

type ValidateArchiveResult =
  | ({ readonly ok: true } & ValidatedArchive)
  | { readonly ok: false; readonly code: "too_large"; readonly message: string }
  | { readonly ok: false; readonly code: "invalid_export"; readonly errors: readonly ImportValidationError[] }

function validateArchive(input: {
  readonly userId: string
  readonly bytes: Uint8Array
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
}): ValidateArchiveResult {
  const log: LogFn = input.log ?? ((message) => console.warn(message))
  if (input.bytes.length > IMPORT_UPLOAD_HARD_CAP_BYTES) {
    return { ok: false, code: "too_large", message: "导出包过大" }
  }
  const limits = personalMemoryImportLimits(input.env)
  const errors: ImportValidationError[] = []

  const parsedCentral = readCentralDirectory(input.bytes)
  if (!parsedCentral.ok) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: "", code: "unsupported_version", message: parsedCentral.message }],
    }
  }
  const entries = parsedCentral.entries
  const buffer = asBuffer(input.bytes)

  let manifestEntry: ZipCentralEntry | undefined
  let manifestPrefix: string | undefined
  let manifestCandidates = 0
  const validatedEntries: ZipCentralEntry[] = []
  const contentDescriptors: ZipCentralEntry[] = []

  // 第一遍：只校验路径与条目类型，定位 manifest 并确定唯一根前缀；
  // 不依赖条目顺序（manifest 可以出现在任意位置），目录条目按安全路径零字节跳过。
  for (const entry of entries) {
    if (!isSafeZipEntryName(entry.name)) {
      errors.push({ path: entry.name, code: "bad_path", message: "导出包包含非法路径" })
      continue
    }
    const isDirectory = entry.name.endsWith("/")
    if (isUnsupportedZipEntryType(entry.externalAttrs, isDirectory)) {
      errors.push({ path: entry.name, code: "bad_path", message: "导出包包含符号链接或不支持的条目类型" })
      continue
    }
    if (isDirectory) {
      if (entry.uncompressedSize !== 0 || entry.compressedSize !== 0) {
        errors.push({ path: entry.name, code: "bad_path", message: "目录条目大小必须为零" })
        continue
      }
      validatedEntries.push(entry)
      continue
    }
    validatedEntries.push(entry)
    const segments = entry.name.split("/")
    if (entry.name === "manifest.json") {
      manifestCandidates += 1
      manifestEntry = entry
      continue
    }
    if (segments.length === 2 && segments[1] === "manifest.json") {
      manifestCandidates += 1
      manifestEntry = entry
      const prefix = `${segments[0]}/`
      if (manifestPrefix === undefined) manifestPrefix = prefix
      else if (manifestPrefix !== prefix) {
        errors.push({ path: entry.name, code: "bad_path", message: "导出包包含多个根目录" })
      }
      continue
    }
    contentDescriptors.push(entry)
  }

  const rootPrefix = manifestPrefix
  if (rootPrefix !== undefined) {
    for (const entry of validatedEntries) {
      if (entry.name === rootPrefix || entry.name.startsWith(rootPrefix)) continue
      errors.push({ path: entry.name, code: "bad_path", message: "导出包包含多个根目录" })
    }
  }

  // 第二遍：所有条目统一按根前缀归一化到个人记忆相对路径
  const contentEntries: { entry: ZipCentralEntry; relativePath: string }[] = []
  const contentRelativePaths = new Map<string, ZipCentralEntry>()
  for (const entry of contentDescriptors) {
    const relativePath = normalizeContentName(entry.name, rootPrefix)
    if (relativePath === null) {
      errors.push({ path: entry.name, code: "bad_path", message: "路径不在个人记忆白名单内" })
      continue
    }
    if (contentRelativePaths.has(relativePath)) {
      errors.push({ path: entry.name, code: "sha_mismatch", message: "导出包包含重复文件" })
      continue
    }
    contentRelativePaths.set(relativePath, entry)
    contentEntries.push({ entry, relativePath })
  }

  if (manifestCandidates > 1) {
    errors.push({ path: "manifest.json", code: "unsupported_version", message: "导出包包含多个 manifest.json" })
  } else if (manifestCandidates === 0) {
    errors.push({ path: "manifest.json", code: "unsupported_version", message: "缺少 manifest.json" })
  }

  // 限额（先按声明大小/路径计数，解压前就拒绝）
  let declaredTotal = 0
  for (const entry of entries) {
    declaredTotal += entry.uncompressedSize
    if (entry.uncompressedSize > limits.maxFileBytes) {
      errors.push({ path: entry.name, code: "too_large", message: "单个文件解压后超过大小上限" })
    }
  }
  if (declaredTotal > limits.maxTotalBytes) {
    errors.push({ path: "", code: "too_large", message: "导出包解压后总大小超过上限" })
  }
  if (contentEntries.length > limits.maxFiles) {
    errors.push({ path: "", code: "limit_exceeded", message: "导出包文件数超过上限" })
  }
  const estimatedEntryCount = contentEntries.filter(({ relativePath }) => {
    if (relativePath.startsWith("rules/") || relativePath.startsWith("memory/")) return true
    return (
      relativePath.startsWith("_archive/") &&
      relativePath.endsWith(".md") &&
      !relativePath.startsWith("_archive/_inbox/")
    )
  }).length
  if (estimatedEntryCount > limits.maxEntries) {
    errors.push({ path: "", code: "limit_exceeded", message: "导出包条目数超过上限" })
  }

  if (errors.length > 0) return { ok: false, code: "invalid_export", errors }

  if (manifestEntry === undefined) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: "manifest.json", code: "unsupported_version", message: "缺少 manifest.json" }],
    }
  }
  const manifestExtract = extractZipEntry(buffer, manifestEntry)
  if (!manifestExtract.ok) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: manifestEntry.name, code: "unsupported_version", message: manifestExtract.message }],
    }
  }
  let manifestRaw: unknown
  try {
    manifestRaw = JSON.parse(Buffer.from(manifestExtract.bytes).toString("utf8"))
  } catch (error) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [
        {
          path: manifestEntry.name,
          code: "unsupported_version",
          message: `manifest.json 无法解析：${error instanceof Error ? error.message : "JSON 解析失败"}`,
        },
      ],
    }
  }
  if (!isRecord(manifestRaw)) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: manifestEntry.name, code: "unsupported_version", message: "manifest.json 结构不合法" }],
    }
  }
  if (manifestRaw.format !== "openhive-personal-memory" || manifestRaw.version !== 1) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: manifestEntry.name, code: "unsupported_version", message: "不支持的导出包格式或版本" }],
    }
  }

  const manifestErrors: ImportValidationError[] = []
  const manifestFiles: { path: string; sha256: string; bytes: number }[] = []
  if (Array.isArray(manifestRaw.files)) {
    for (const item of manifestRaw.files) {
      if (
        !isRecord(item) ||
        typeof item.path !== "string" ||
        typeof item.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(item.sha256) ||
        typeof item.bytes !== "number" ||
        !Number.isSafeInteger(item.bytes) ||
        item.bytes < 0
      ) {
        manifestErrors.push({ path: manifestEntry.name, code: "sha_mismatch", message: "manifest.files 条目不合法" })
        continue
      }
      const normalized = normalizeManifestFilePaths(item.path, rootPrefix)
      if (normalized === null) {
        manifestErrors.push({ path: item.path, code: "bad_path", message: "manifest.files 路径不在白名单内" })
        continue
      }
      if (manifestFiles.some((existing) => existing.path === normalized)) {
        manifestErrors.push({ path: item.path, code: "sha_mismatch", message: "manifest.files 路径重复" })
        continue
      }
      manifestFiles.push({ path: normalized, sha256: item.sha256, bytes: item.bytes })
    }
  } else {
    manifestErrors.push({ path: manifestEntry.name, code: "sha_mismatch", message: "manifest.files 缺失" })
  }
  if (manifestErrors.length > 0) return { ok: false, code: "invalid_export", errors: manifestErrors }

  const manifestByPath = new Map(manifestFiles.map((item) => [item.path, item]))
  const filesByPath = new Map<string, Uint8Array>()
  const contentErrors: ImportValidationError[] = []

  for (const { entry, relativePath } of contentEntries) {
    const extracted = extractZipEntry(buffer, entry)
    if (!extracted.ok) {
      contentErrors.push({ path: entry.name, code: "unsupported_version", message: extracted.message })
      continue
    }
    filesByPath.set(relativePath, extracted.bytes)
    const listed = manifestByPath.get(relativePath)
    if (listed === undefined) {
      contentErrors.push({ path: entry.name, code: "sha_mismatch", message: "导出包包含 manifest 未列出的文件" })
      continue
    }
    if (extracted.bytes.length !== listed.bytes || sha256Hex(extracted.bytes) !== listed.sha256) {
      contentErrors.push({ path: relativePath, code: "sha_mismatch", message: "文件摘要或大小与 manifest 不一致" })
    }
    addContentErrors(relativePath, extracted.bytes, contentErrors)
  }
  for (const listed of manifestFiles) {
    if (!filesByPath.has(listed.path)) {
      contentErrors.push({ path: listed.path, code: "sha_mismatch", message: "manifest 列出的文件在导出包中缺失" })
    }
  }
  if (contentErrors.length > 0) return { ok: false, code: "invalid_export", errors: contentErrors }

  const computedCounts = countFromFiles(filesByPath, log)
  const manifestCounts = manifestRaw.counts
  const countKeys = ["entries", "rules", "memories", "pending", "archived", "conflicts", "promotions"] as const
  let countsValid = isRecord(manifestCounts)
  if (countsValid && isRecord(manifestCounts)) {
    for (const key of countKeys) {
      const value = manifestCounts[key]
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        countsValid = false
        break
      }
    }
  }
  if (
    !countsValid ||
    !isRecord(manifestCounts) ||
    countKeys.some((key) => manifestCounts[key] !== computedCounts[key])
  ) {
    return {
      ok: false,
      code: "invalid_export",
      errors: [{ path: manifestEntry.name, code: "sha_mismatch", message: "manifest 计数与实际内容不一致" }],
    }
  }

  const summary = summaryOf(computedCounts)
  const warnings: string[] = [
    "导入时会重建索引文件（_index.json），原索引不会被采用。",
    "导入提交将整体替换当前个人记忆目录，提交前会自动创建回滚点。",
  ]
  if (typeof manifestRaw.userId === "string" && manifestRaw.userId !== hashUserId(input.userId)) {
    warnings.push("导出包用户标识与当前用户不一致；导入只写入当前登录用户自己的目录。")
  }
  return { ok: true, files: filesByPath, counts: computedCounts, summary, warnings }
}

/**
 * 导入第一步：全量校验上传 zip，通过后把原始字节暂存到用户级 token 目录（不动现有目录）。
 */
export async function validateImport(input: ValidateImportInput): Promise<ValidateImportResult> {
  const deps = resolveDeps(input.deps)
  const validated = validateArchive({
    userId: input.userId,
    bytes: input.bytes,
    ...(input.env !== undefined ? { env: input.env } : {}),
    log: deps.log,
  })
  if (!validated.ok) return validated

  const now = input.now ?? new Date()
  const nowIso = formatUtcTimestamp(now)
  const expiresAt = formatUtcTimestamp(new Date(now.getTime() + IMPORT_TOKEN_TTL_MS))
  const importId = tokenIdFromRandom(deps.randomToken())
  const storeDir = importStoreDirectory(input.root, input.userId)
  const zipPath = join(storeDir, `${importId}.zip`)
  const metaPath = join(storeDir, `${importId}.meta.json`)
  const meta: ImportTokenMeta = {
    importId,
    createdAt: nowIso,
    expiresAt,
    summary: validated.summary,
    counts: validated.counts,
    warnings: validated.warnings,
  }
  try {
    await deps.mkdir(storeDir)
    await pruneExpiredTokens(storeDir, nowIso, deps)
    await deps.writeBytes(zipPath, input.bytes)
    await deps.writeBytes(metaPath, new Uint8Array(Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, "utf8")))
  } catch (error) {
    deps.log(`[personal-memory] 暂存导入包失败：${error instanceof Error ? error.message : "unknown"}`)
    try {
      await deps.remove(zipPath)
      await deps.remove(metaPath)
    } catch (cleanupError) {
      deps.log(
        `[personal-memory] 清理失败的导入暂存文件失败：${cleanupError instanceof Error ? cleanupError.message : "unknown"}`,
      )
    }
    return { ok: false, code: "write_failed", message: "暂存导入包失败" }
  }

  return { ok: true, importId, summary: validated.summary, warnings: validated.warnings, expiresAt }
}

// ── 导入提交（commit） ──────────────────────────────────────────────

export interface CommitImportInput {
  readonly root: string
  readonly userId: string
  readonly importId: string
  readonly confirm?: unknown
  readonly now?: Date
  readonly env?: Record<string, string | undefined>
  readonly deps?: ExportImportDeps
  readonly audit?: PersonalMemoryAuditOptions
}

export type CommitImportResult =
  | {
      readonly ok: true
      readonly importId: string
      readonly rollbackId: string
      readonly summary: ImportSummary
    }
  | { readonly ok: false; readonly code: "import_expired"; readonly message: string }
  | { readonly ok: false; readonly code: "confirm_required"; readonly message: string }
  | {
      readonly ok: false
      readonly code: "invalid_export"
      readonly errors: readonly ImportValidationError[]
    }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string }

const IMPORT_ID_PATTERN = /^im_[a-z0-9]{12}$/

async function pathExists(path: string, deps: ResolvedDeps): Promise<boolean> {
  try {
    await deps.stat(path)
    return true
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return false
    throw error
  }
}

async function copyDirectory(from: string, to: string, deps: ResolvedDeps): Promise<void> {
  await deps.mkdir(to)
  let children: readonly DirEntryLike[]
  try {
    children = await deps.readDir(from)
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return
    throw error
  }
  const sorted = [...children].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )
  for (const child of sorted) {
    const source = join(from, child.name)
    const target = join(to, child.name)
    if (child.isDirectory()) {
      await copyDirectory(source, target, deps)
    } else if (child.isFile()) {
      await deps.copyFile(source, target)
    }
  }
}

async function pruneRollbackPoints(
  rollbackRoot: string,
  keepId: string,
  keep: number,
  deps: ResolvedDeps,
): Promise<void> {
  let children: readonly DirEntryLike[]
  try {
    children = await deps.readDir(rollbackRoot)
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return
    logFixed(deps, "读取回滚点目录失败", { error_code: errorCodeOf(error) ?? "unknown" })
    return
  }
  const others = children
    .filter((child) => child.isDirectory() && /^\d{8}-\d{6}$/.test(child.name) && child.name !== keepId)
    .map((child) => child.name)
    .sort()
  while (others.length + 1 > keep) {
    const oldest = others.shift()
    if (oldest === undefined) break
    try {
      await deps.remove(join(rollbackRoot, oldest))
    } catch (error) {
      logFixed(deps, "清理旧回滚点失败", { rollback_id: oldest, error_code: errorCodeOf(error) ?? "unknown" })
    }
  }
}

async function bestEffortRemove(path: string, label: string, deps: ResolvedDeps): Promise<void> {
  try {
    await deps.remove(path)
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      logFixed(deps, `清理${label}失败`, { error_code: errorCodeOf(error) ?? "unknown" })
    }
  }
}

async function removeEmptyDirIfEmpty(path: string, deps: ResolvedDeps): Promise<void> {
  let children: readonly DirEntryLike[]
  try {
    children = await deps.readDir(path)
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      logFixed(deps, "检查空目录失败", { error_code: errorCodeOf(error) ?? "unknown" })
    }
    return
  }
  if (children.length > 0) return
  try {
    await deps.remove(path)
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      logFixed(deps, "删除空回滚根目录失败", { error_code: errorCodeOf(error) ?? "unknown" })
    }
  }
}

let commitAttemptSequence = 0

function commitAttemptSuffix(deps: ResolvedDeps): string {
  commitAttemptSequence += 1
  const token = deps.randomToken().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "token"
  return `${token}-${commitAttemptSequence}`
}

/**
 * 导入第二步：确认后再次校验暂存包 → 建回滚点 → 解压到同父临时目录并重建索引 →
 * 旧目录改名临时备份 → 新目录 rename 为 personalMemoryDir → 清理临时备份 → 写审计。
 * 任一步失败恢复旧目录并清理临时目录/本次回滚点，返回 `write_failed`，不留半换状态。
 */
export async function commitImport(input: CommitImportInput): Promise<CommitImportResult> {
  const importId = input.importId
  if (typeof importId !== "string" || !IMPORT_ID_PATTERN.test(importId)) {
    return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
  }
  const deps = resolveDeps(input.deps)
  const paths = personalMemoryPaths(input.root, input.userId)
  return withPathLock(resolve(paths.root), () =>
    withEntriesMutationLock(input.root, input.userId, () => commitImportLocked(input, importId, deps)),
  )
}

async function commitImportLocked(
  input: CommitImportInput,
  importId: string,
  deps: ResolvedDeps,
): Promise<CommitImportResult> {
  const now = input.now ?? new Date()
  const nowIso = formatUtcTimestamp(now)
  const storeDir = importStoreDirectory(input.root, input.userId)
  const metaPath = join(storeDir, `${importId}.meta.json`)
  const zipPath = join(storeDir, `${importId}.zip`)

  let metaText: string
  try {
    metaText = await deps.readText(metaPath)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") {
      return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
    }
    logFixed(deps, "读取导入暂存元数据失败", { error_code: code ?? "unknown" })
    return { ok: false, code: "write_failed", message: "读取导入暂存文件失败" }
  }
  let metaRaw: unknown
  try {
    metaRaw = JSON.parse(metaText)
  } catch (error) {
    logFixed(deps, "导入暂存元数据损坏", { error_code: errorCodeOf(error) ?? "json_parse_failed" })
    return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
  }
  if (!isRecord(metaRaw) || metaRaw.importId !== importId || typeof metaRaw.expiresAt !== "string") {
    return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
  }
  if (metaRaw.expiresAt <= nowIso) {
    return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
  }
  if (input.confirm !== true) {
    return { ok: false, code: "confirm_required", message: "导入需要二次确认后才能提交" }
  }

  let zipBytes: Uint8Array
  try {
    zipBytes = await deps.readBytes(zipPath)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") {
      return { ok: false, code: "import_expired", message: "导入批次不存在或已过期，请重新上传导出包" }
    }
    logFixed(deps, "读取导入暂存包失败", { error_code: code ?? "unknown" })
    return { ok: false, code: "write_failed", message: "读取导入暂存文件失败" }
  }
  const validated = validateArchive({
    userId: input.userId,
    bytes: zipBytes,
    ...(input.env !== undefined ? { env: input.env } : {}),
    log: deps.log,
  })
  if (!validated.ok) {
    if (validated.code === "too_large") {
      return {
        ok: false,
        code: "invalid_export",
        errors: [{ path: "", code: "too_large", message: validated.message }],
      }
    }
    return validated
  }

  const paths = personalMemoryPaths(input.root, input.userId)
  const liveDir = paths.root
  const parent = dirname(liveDir)
  const rollbackRoot = join(parent, "personal-memory-rollback")
  const attemptSuffix = commitAttemptSuffix(deps)
  const tempNewDir = join(parent, `.personal-memory-import-${importId}-${attemptSuffix}-new`)
  const tempBackupDir = join(parent, `.personal-memory-import-${importId}-${attemptSuffix}-old`)

  let rollbackId = compactTimestamp(now)
  let rollbackRootCreated = false
  let rollbackPointCreated = false
  let oldMoved = false
  let newMoved = false

  try {
    // 回滚点目录名冲突时按秒顺延，保持 <YYYYMMDD-HHmmss> 形状
    let offset = 0
    while (true) {
      const candidate = compactTimestamp(new Date(now.getTime() + offset * 1000))
      if (!(await pathExists(join(rollbackRoot, candidate), deps))) {
        rollbackId = candidate
        break
      }
      offset += 1
      if (offset > 86400) {
        throw new Error("回滚点目录名持续冲突")
      }
    }
    const rollbackDir = join(rollbackRoot, rollbackId)
    const liveExists = await pathExists(liveDir, deps)

    await deps.remove(tempNewDir)
    await deps.remove(tempBackupDir)

    // 1) 复制现有目录到回滚点（现有目录不存在时创建空回滚点）
    const rollbackRootExisted = await pathExists(rollbackRoot, deps)
    await deps.mkdir(rollbackRoot)
    if (!rollbackRootExisted) rollbackRootCreated = true
    rollbackPointCreated = true
    await copyDirectory(liveDir, rollbackDir, deps)

    // 2) 新内容解压到 personalMemoryDir 同父临时目录
    await deps.mkdir(tempNewDir)
    const tempBase = resolve(tempNewDir)
    for (const relativePath of [...validated.files.keys()].sort()) {
      if (!isAllowedPersonalMemoryRelativePath(relativePath)) {
        throw new Error(`非法导入条目路径：${JSON.stringify(relativePath)}`)
      }
      const target = resolve(tempBase, ...relativePath.split("/"))
      if (!target.startsWith(tempBase + sep)) {
        throw new Error(`导入条目越出临时目录：${JSON.stringify(relativePath)}`)
      }
      await deps.mkdir(dirname(target))
      await deps.writeBytes(target, validated.files.get(relativePath)!)
    }

    // 3) 在临时目录内重建索引
    const rebuilt = await rebuildIndex(input.root, input.userId, {
      deps: storageDepsOf(deps),
      baseDir: tempNewDir,
      now: () => now,
      ...(input.env !== undefined ? { env: input.env } : {}),
      log: deps.log,
    })
    if (!rebuilt.ok) throw new Error(rebuilt.message)
    if (rebuilt.index_stale) throw new Error(rebuilt.warning ?? "索引重建失败")

    // 4) 原子换入：旧目录 → 临时备份；新目录 → personalMemoryDir
    if (liveExists) {
      await deps.rename(liveDir, tempBackupDir)
      oldMoved = true
    }
    await deps.rename(tempNewDir, liveDir)
    newMoved = true

    // 5) 清理临时备份
    if (oldMoved) {
      await deps.remove(tempBackupDir)
      oldMoved = false
    }
  } catch (error) {
    logFixed(deps, "导入提交失败，尝试恢复旧目录", { error_code: errorCodeOf(error) ?? "unknown" })
    let restored = true
    if (newMoved) {
      try {
        await deps.remove(liveDir)
      } catch (cleanupError) {
        logFixed(deps, "移除未完成的新目录失败", { error_code: errorCodeOf(cleanupError) ?? "unknown" })
      }
    }
    if (oldMoved) {
      restored = false
      try {
        await deps.rename(tempBackupDir, liveDir)
        restored = true
      } catch (restoreError) {
        logFixed(deps, "恢复旧目录失败", {
          error_code: errorCodeOf(restoreError) ?? "unknown",
          backup_dir: tempBackupDir,
          live_dir: liveDir,
        })
        // 尽力恢复：若 liveDir 仍有半成品/残留，先移开再重试一次 rename
        let liveStillExists = false
        try {
          liveStillExists = await pathExists(liveDir, deps)
        } catch (probeError) {
          logFixed(deps, "检查 live 目录状态失败", { error_code: errorCodeOf(probeError) ?? "unknown" })
        }
        if (liveStillExists) {
          try {
            await deps.rename(liveDir, tempNewDir)
            await deps.rename(tempBackupDir, liveDir)
            restored = true
          } catch (retryError) {
            logFixed(deps, "再次恢复旧目录失败", {
              error_code: errorCodeOf(retryError) ?? "unknown",
              backup_dir: tempBackupDir,
              live_dir: liveDir,
            })
          }
        }
      }
    }
    if (restored) {
      await bestEffortRemove(tempNewDir, "临时解压目录", deps)
      if (oldMoved) {
        await bestEffortRemove(tempBackupDir, "临时备份目录", deps)
      }
      if (rollbackPointCreated) {
        await bestEffortRemove(join(rollbackRoot, rollbackId), "本次回滚点", deps)
      }
      if (rollbackRootCreated) {
        await removeEmptyDirIfEmpty(rollbackRoot, deps)
      }
      return { ok: false, code: "write_failed", message: "导入写入失败，已恢复原个人记忆目录" }
    }
    logFixed(deps, "旧目录恢复失败，保留备份与回滚点待人工恢复", {
      backup_dir: tempBackupDir,
      live_dir: liveDir,
      rollback_id: rollbackId,
      temp_dir: tempNewDir,
    })
    return {
      ok: false,
      code: "write_failed",
      message: "导入写入失败，自动恢复旧目录失败，请保留回滚点并联系管理员人工恢复",
    }
  }

  // 仅在提交成功后裁剪旧回滚点，失败路径不得删掉既有回滚点
  await pruneRollbackPoints(rollbackRoot, rollbackId, personalMemoryRollbackKeep(input.env), deps)

  // 成功后清理本次上传 token（失败只记日志，不影响已完成的导入）
  await bestEffortRemove(zipPath, "导入暂存包", deps)
  await bestEffortRemove(metaPath, "导入暂存元数据", deps)

  const audit = input.audit
  if (audit !== undefined) {
    try {
      const event = buildImportAuditEvent({
        actor: audit.actor,
        result: "ok",
        occurredAt: audit.occurredAt ?? Math.floor(now.getTime() / 1000),
        importId,
        counts: { ...validated.counts },
        rollbackId,
      })
      await recordPersonalMemoryAudit(audit.target, event, {
        ...(audit.warn !== undefined ? { warn: audit.warn } : {}),
        ...(audit.record !== undefined ? { record: audit.record } : {}),
      })
    } catch (error) {
      logFixed(deps, "导入提交审计写入失败，已忽略（不阻断业务）", {
        error_code: errorCodeOf(error) ?? "unknown",
      })
    }
  }

  return { ok: true, importId, rollbackId, summary: validated.summary }
}
