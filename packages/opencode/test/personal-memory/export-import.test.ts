/**
 * T015 [US8] 导出/导入领域模块测试（FR-051）。
 *
 * 微步骤 1：导出 zip / markdown。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Audit } from "@opencode-ai/auth/audit"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rename as fsRename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  IMPORT_ENV,
  IMPORT_UPLOAD_HARD_CAP_BYTES,
  personalMemoryImportLimits,
  personalMemoryRollbackKeep,
} from "../../src/personal-memory/constants"
import { createEntry } from "../../src/personal-memory/entries"
import { commitImport, exportPersonalMemory, validateImport } from "../../src/personal-memory/export-import"
import { serializeEntry } from "../../src/personal-memory/frontmatter"
import {
  ARCHIVED_ID,
  CONFLICT_ID,
  MEMORY_ID,
  PROPOSAL_ID,
  RULE_ID,
  makeZip,
  readZipIndependently,
  sampleConflict,
  sampleEntry,
  sampleProposal,
  seedMemory,
  sha256Hex,
} from "./export-import-fixture"

const USER_ID = "u_t015_export"
const NOW = new Date("2026-12-21T10:30:00Z")
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-export-"))
  tempDirs.push(dir)
  return dir
}

async function snapshotTree(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const walk = async (current: string, prefix: string): Promise<void> => {
    const children = await readdir(current, { withFileTypes: true })
    for (const child of children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const relative = prefix === "" ? child.name : `${prefix}/${child.name}`
      const absolute = join(current, child.name)
      if (child.isDirectory()) {
        await walk(absolute, relative)
      } else if (child.isFile()) {
        const bytes = await readFile(absolute)
        result.set(relative, createHash("sha256").update(bytes).digest("hex"))
      }
    }
  }
  const info = await stat(root).catch(() => undefined)
  if (info !== undefined && info.isDirectory()) await walk(root, "")
  return result
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe("微步骤 1 · 导出 zip", () => {
  test("导出 zip 结构、manifest 版本/计数与逐文件 sha256 可独立校验，排除白名单外文件与回滚点", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)

    const result = await exportPersonalMemory({ root, userId: USER_ID, format: "zip", now: NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.contentType).toBe("application/zip")
    expect(result.filename).toBe(`personal-memory-${USER_ID}-20261221-103000.zip`)

    const entries = readZipIndependently(result.bytes)
    const manifestEntry = entries.get("manifest.json")
    expect(manifestEntry !== undefined).toBe(true)
    if (manifestEntry === undefined) return

    const manifest = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8")) as {
      format: string
      version: number
      exported_at: string
      userId: string
      counts: Record<string, number>
      files: { path: string; sha256: string; bytes: number }[]
    }
    expect(manifest.format).toBe("openhive-personal-memory")
    expect(manifest.version).toBe(1)
    expect(manifest.exported_at).toBe("2026-12-21T10:30:00Z")
    expect(typeof manifest.userId).toBe("string")
    expect(manifest.userId.length > 0).toBe(true)
    expect(manifest.userId === USER_ID).toBe(false)
    expect(manifest.counts).toEqual(seeded.counts)

    const expectedPaths = [...seeded.relativeFiles.keys()]
      .filter((relative) => relative !== "notes.txt")
      .map((relative) => `personal-memory/${relative}`)
      .sort()
    expect([...entries.keys()].sort()).toEqual(["manifest.json", ...expectedPaths])
    expect([...entries.keys()].some((name) => name.includes("rollback"))).toBe(false)
    expect(entries.has("personal-memory/notes.txt")).toBe(false)

    expect(manifest.files.map((file) => file.path)).toEqual(expectedPaths)
    for (const file of manifest.files) {
      const entry = entries.get(file.path)
      expect(entry !== undefined).toBe(true)
      if (entry === undefined) continue
      expect(entry.data.length).toBe(file.bytes)
      expect(sha256Hex(entry.data)).toBe(file.sha256)
    }

    const ruleEntry = entries.get(`personal-memory/rules/${RULE_ID}.md`)
    expect(ruleEntry !== undefined).toBe(true)
    if (ruleEntry !== undefined) {
      expect(Buffer.from(ruleEntry.data).equals(Buffer.from(seeded.relativeFiles.get(`rules/${RULE_ID}.md`)!))).toBe(true)
    }
  })

  test("导出空目录只含 manifest.json，计数全 0，且不创建目录", async () => {
    const root = await tempDir()
    const result = await exportPersonalMemory({ root, userId: "u_t015_empty", format: "zip", now: NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const entries = readZipIndependently(result.bytes)
    expect([...entries.keys()]).toEqual(["manifest.json"])
    const manifest = JSON.parse(Buffer.from(entries.get("manifest.json")!.data).toString("utf8")) as {
      counts: Record<string, number>
      files: unknown[]
    }
    expect(manifest.counts).toEqual({
      entries: 0,
      rules: 0,
      memories: 0,
      pending: 0,
      archived: 0,
      conflicts: 0,
      promotions: 0,
    })
    expect(manifest.files).toEqual([])
    const dirInfo = await stat(join(root, "u_t015_empty", ".openhive", "personal-memory")).catch(() => undefined)
    expect(dirInfo === undefined).toBe(true)
  })

  test("非法格式返回 bad_request", async () => {
    const root = await tempDir()
    const result = await exportPersonalMemory({ root, userId: USER_ID, format: "pdf", now: NOW })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("bad_request")
    expect(result.message).toBe("导出格式不合法")
  })
})

describe("微步骤 1 · 导出 markdown（只读、不写审计）", () => {
  test("合并阅读文档含标题/类别/作用域/更新时间/条目 id/正文，排除内部文件与归档，标记不可导入", async () => {
    const root = await tempDir()
    await seedMemory(root, USER_ID)
    const before = await snapshotTree(root)

    const touched: string[] = []
    const guard = {
      writeBytes: async (path: string) => {
        touched.push(`write:${path}`)
      },
      rename: async (from: string, to: string) => {
        touched.push(`rename:${from}:${to}`)
      },
      remove: async (path: string) => {
        touched.push(`remove:${path}`)
      },
      mkdir: async (path: string) => {
        touched.push(`mkdir:${path}`)
      },
      copyFile: async (from: string, to: string) => {
        touched.push(`copy:${from}:${to}`)
      },
    }

    const result = await exportPersonalMemory({
      root,
      userId: USER_ID,
      format: "markdown",
      now: NOW,
      deps: guard,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.contentType.startsWith("text/markdown")).toBe(true)
    expect(result.filename).toBe(`personal-memory-${USER_ID}-20261221-103000.md`)

    const text = Buffer.from(result.bytes).toString("utf8")
    expect(text.includes("不能用于导入")).toBe(true)
    // 两条非归档条目字段齐全
    expect(text.includes(RULE_ID)).toBe(true)
    expect(text.includes(MEMORY_ID)).toBe(true)
    expect(text.includes("先核实再下结论")).toBe(true)
    expect(text.includes("涉及具体事实先核实来源。")).toBe(true)
    expect(text.includes("铁律")).toBe(true)
    expect(text.includes("查账先看流水")).toBe(true)
    expect(text.includes("先按时间排序，再核对大额支出。")).toBe(true)
    expect(text.includes("经验")).toBe(true)
    expect(text.includes("scenario:shared")).toBe(true)
    expect(text.includes("2026-12-20T10:05:00Z")).toBe(true)
    // 不含归档条目与内部文件内容
    expect(text.includes(ARCHIVED_ID)).toBe(false)
    expect(text.includes("归档方法")).toBe(false)
    expect(text.includes("归档正文。")).toBe(false)
    expect(text.includes(PROPOSAL_ID)).toBe(false)
    expect(text.includes(CONFLICT_ID)).toBe(false)
    expect(text.includes("回答使用中文")).toBe(false)
    expect(text.includes("新正文快照")).toBe(false)
    expect(text.includes("promo_fixture")).toBe(false)
    expect(text.includes("_inbox")).toBe(false)
    expect(text.includes("_archive")).toBe(false)
    expect(text.includes("_conflicts.json")).toBe(false)
    expect(text.includes("_promotions.json")).toBe(false)
    expect(text.includes("_index.json")).toBe(false)

    expect(touched).toEqual([])
    expect(await snapshotTree(root)).toEqual(before)
  })
})

describe("微步骤 1 · 导出读失败", () => {
  test("元数据损坏时返回 read_failed", async () => {
    const root = await tempDir()
    await seedMemory(root, USER_ID)
    const conflicts = join(root, USER_ID, ".openhive", "personal-memory", "_conflicts.json")
    await writeFile(conflicts, "{not json")

    const zip = await exportPersonalMemory({ root, userId: USER_ID, format: "zip", now: NOW })
    expect(zip.ok).toBe(false)
    if (!zip.ok) expect(zip.code).toBe("read_failed")

    const markdown = await exportPersonalMemory({ root, userId: USER_ID, format: "markdown", now: NOW })
    expect(markdown.ok).toBe(false)
    if (!markdown.ok) expect(markdown.code).toBe("read_failed")
  })

  test("单条损坏条目按 C-STORAGE-2 跳过：markdown 与 zip 均导出其余内容，zip 可再次校验，日志不含正文", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const corruptId = "pm_deadbeef0001"
    const corruptBody = "损坏条目正文不应出现"
    await writeFile(join(seeded.dir, "rules", `${corruptId}.md`), `没有 frontmatter：${corruptBody}`)
    const logs: string[] = []

    const markdown = await exportPersonalMemory({
      root,
      userId: USER_ID,
      format: "markdown",
      now: NOW,
      deps: { log: (line) => logs.push(line) },
    })
    expect(markdown.ok).toBe(true)
    if (markdown.ok) {
      const text = Buffer.from(markdown.bytes).toString("utf8")
      expect(text.includes("先核实再下结论")).toBe(true)
      expect(text.includes("查账先看流水")).toBe(true)
      expect(text.includes(corruptId)).toBe(false)
      expect(text.includes(corruptBody)).toBe(false)
    }
    expect(logs.some((line) => line.includes(corruptId) && line.includes("error_code="))).toBe(true)
    expect(logs.every((line) => !line.includes(corruptBody) && !line.includes("损坏条目正文"))).toBe(true)

    const zip = await exportPersonalMemory({
      root,
      userId: USER_ID,
      format: "zip",
      now: NOW,
      deps: { log: (line) => logs.push(line) },
    })
    expect(zip.ok).toBe(true)
    if (zip.ok) {
      const entries = readZipIndependently(zip.bytes)
      expect(entries.has(`personal-memory/rules/${corruptId}.md`)).toBe(false)
      expect(entries.has(`personal-memory/rules/${RULE_ID}.md`)).toBe(true)
      expect(zip.manifest?.counts.entries).toBe(seeded.counts.entries)
      const validated = await validateImport({ root, userId: USER_ID, bytes: zip.bytes, now: NOW })
      expect(validated.ok).toBe(true)
    }
  })
})

// ── 微步骤 2 · validate ─────────────────────────────────────────────

describe("微步骤 2 · 导入校验（validate）", () => {
  const VALID_NOW = new Date("2026-12-21T10:30:00Z")

  function bytesOf(value: string | Uint8Array): Uint8Array {
    return typeof value === "string" ? new Uint8Array(Buffer.from(value, "utf8")) : value
  }

  function computeCounts(files: Map<string, string | Uint8Array>) {
    const counts = {
      entries: 0,
      rules: 0,
      memories: 0,
      pending: 0,
      archived: 0,
      conflicts: 0,
      promotions: 0,
    }
    for (const [path, value] of files) {
      if (path.startsWith("rules/") && path.endsWith(".md")) counts.rules += 1
      else if (path.startsWith("memory/") && path.endsWith(".md")) counts.memories += 1
      else if (path.startsWith("_archive/") && path.endsWith(".md") && !path.startsWith("_archive/_inbox/")) {
        counts.archived += 1
      } else if (path.startsWith("_inbox/") && path.endsWith(".json")) {
        try {
          const parsed = JSON.parse(Buffer.from(bytesOf(value)).toString("utf8")) as { state?: string }
          if (parsed.state === "pending") counts.pending += 1
        } catch {
          // 损坏内容由内容校验报告
        }
      } else if (path === "_conflicts.json") {
        try {
          const parsed = JSON.parse(Buffer.from(bytesOf(value)).toString("utf8")) as { conflicts?: unknown[] }
          if (Array.isArray(parsed.conflicts)) counts.conflicts = parsed.conflicts.length
        } catch {
          // ignore
        }
      } else if (path === "_promotions.json") {
        try {
          const parsed = JSON.parse(Buffer.from(bytesOf(value)).toString("utf8")) as { promotions?: unknown[] }
          if (Array.isArray(parsed.promotions)) counts.promotions = parsed.promotions.length
        } catch {
          // ignore
        }
      }
    }
    counts.entries = counts.rules + counts.memories
    return counts
  }

  interface PackageOptions {
    readonly prefix?: string
    readonly version?: unknown
    readonly format?: unknown
    readonly counts?: Record<string, number>
    readonly files?: { path: string; sha256: string; bytes: number }[]
    readonly omitManifest?: boolean
    readonly extraEntries?: Parameters<typeof makeZip>[0]
    readonly manifestPath?: string
  }

  function buildPackage(files: Map<string, string | Uint8Array>, options: PackageOptions = {}): Uint8Array {
    const prefix = options.prefix ?? "personal-memory/"
    const manifestFiles =
      options.files ??
      [...files.entries()].map(([path, value]) => {
        const bytes = bytesOf(value)
        return { path: `${prefix}${path}`, sha256: sha256Hex(bytes), bytes: bytes.length }
      })
    const manifest = {
      format: options.format ?? "openhive-personal-memory",
      version: options.version ?? 1,
      exported_at: "2026-12-21T10:00:00Z",
      userId: "fixturehash000001",
      counts: options.counts ?? computeCounts(files),
      files: manifestFiles,
    }
    const entries: Parameters<typeof makeZip>[0][number][] = []
    if (!options.omitManifest) {
      const manifestPath = options.manifestPath ?? `${prefix}manifest.json`
      entries.push({
        name: manifestPath,
        data: `${JSON.stringify(manifest, null, 2)}\n`,
        method: 8,
      })
    }
    for (const [path, value] of files) {
      entries.push({ name: `${prefix}${path}`, data: bytesOf(value), method: 8 })
    }
    if (options.extraEntries !== undefined) entries.push(...options.extraEntries)
    return makeZip(entries)
  }

  function sampleFiles(): Map<string, string | Uint8Array> {
    const files = new Map<string, string | Uint8Array>()
    files.set("使用说明.md", "# 说明\n")
    files.set(`rules/${RULE_ID}.md`, serializeEntry(sampleEntry()))
    files.set(
      `memory/experiences/${MEMORY_ID}.md`,
      serializeEntry(
        sampleEntry({
          id: MEMORY_ID,
          kind: "experience",
          scope: "scenario:shared",
          title: "查账先看流水",
          body: "先按时间排序。",
        }),
      ),
    )
    files.set(`_inbox/${PROPOSAL_ID}.json`, JSON.stringify(sampleProposal()))
    files.set("_conflicts.json", JSON.stringify({ version: 1, conflicts: [sampleConflict()] }))
    files.set("_promotions.json", JSON.stringify({ version: 1, promotions: [] }))
    return files
  }

  function errorsOf(result: Awaited<ReturnType<typeof validateImport>>) {
    if (result.ok) return []
    if (result.code !== "invalid_export") return []
    return result.errors
  }

  test("合法导出包校验通过：返回 importId/summary/warnings/expiresAt，暂存 token，不动现有目录", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const before = await snapshotTree(seeded.dir)
    const exported = await exportPersonalMemory({ root, userId: USER_ID, format: "zip", now: VALID_NOW })
    expect(exported.ok).toBe(true)
    if (!exported.ok) return

    const result = await validateImport({
      root,
      userId: USER_ID,
      bytes: exported.bytes,
      now: VALID_NOW,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(/^im_[a-z0-9]{12}$/.test(result.importId)).toBe(true)
    expect(result.summary).toEqual({
      entries: 2,
      rules: 1,
      memories: 1,
      pending: 1,
      archived: 1,
      conflicts: 1,
    })
    expect(Array.isArray(result.warnings)).toBe(true)
    expect(result.warnings.every((item) => typeof item === "string")).toBe(true)
    expect(result.warnings.some((item) => item.includes("索引"))).toBe(true)
    expect(result.expiresAt).toBe("2026-12-21T11:30:00Z")

    expect(await snapshotTree(seeded.dir)).toEqual(before)
    const storeDir = join(dirname(seeded.dir), "personal-memory-import")
    const listing = await readdir(storeDir)
    expect(listing.includes(`${result.importId}.zip`)).toBe(true)
    expect(listing.includes(`${result.importId}.meta.json`)).toBe(true)
    const storedZip = await readFile(join(storeDir, `${result.importId}.zip`))
    expect(Buffer.from(exported.bytes).equals(storedZip)).toBe(true)
  })

  test("接受 data-model §10 的单根目录布局（personal-memory-export/）与 store 方式条目", async () => {
    const root = await tempDir()
    const files = new Map<string, string | Uint8Array>()
    files.set(`rules/${RULE_ID}.md`, serializeEntry(sampleEntry()))
    const prefix = "personal-memory-export/"
    const ruleBytes = bytesOf(files.get(`rules/${RULE_ID}.md`)!)
    const manifest = {
      format: "openhive-personal-memory",
      version: 1,
      exported_at: "2026-12-21T10:00:00Z",
      userId: "hash",
      counts: { entries: 1, rules: 1, memories: 0, pending: 0, archived: 0, conflicts: 0, promotions: 0 },
      files: [{ path: `rules/${RULE_ID}.md`, sha256: sha256Hex(ruleBytes), bytes: ruleBytes.length }],
    }
    const zip = makeZip([
      { name: `${prefix}manifest.json`, data: JSON.stringify(manifest), method: 0 },
      { name: `${prefix}rules/${RULE_ID}.md`, data: ruleBytes, method: 0 },
    ])
    const result = await validateImport({ root, userId: USER_ID, bytes: zip, now: VALID_NOW })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary).toEqual({ entries: 1, rules: 1, memories: 0, pending: 0, archived: 0, conflicts: 0 })
  })

  test("单根目录布局与条目顺序无关：manifest 在后、目录条目按安全路径零字节跳过，坏目录路径仍拒绝", async () => {
    const root = await tempDir()
    const prefix = "personal-memory-export/"
    const ruleBytes = bytesOf(serializeEntry(sampleEntry()))
    const manifest = {
      format: "openhive-personal-memory",
      version: 1,
      exported_at: "2026-12-21T10:00:00Z",
      userId: "hash",
      counts: { entries: 1, rules: 1, memories: 0, pending: 0, archived: 0, conflicts: 0, promotions: 0 },
      files: [{ path: `rules/${RULE_ID}.md`, sha256: sha256Hex(ruleBytes), bytes: ruleBytes.length }],
    }
    const dirAttrs = (0o040755 << 16) >>> 0
    const zip = makeZip([
      { name: prefix, data: "", externalAttrs: dirAttrs },
      { name: `${prefix}rules/`, data: "", externalAttrs: dirAttrs },
      { name: `${prefix}rules/${RULE_ID}.md`, data: ruleBytes },
      { name: `${prefix}manifest.json`, data: JSON.stringify(manifest), method: 8 },
    ])
    const result = await validateImport({ root, userId: USER_ID, bytes: zip, now: VALID_NOW })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.summary).toEqual({
        entries: 1,
        rules: 1,
        memories: 0,
        pending: 0,
        archived: 0,
        conflicts: 0,
      })
    }

    const badDirZip = makeZip([
      { name: `${prefix}manifest.json`, data: JSON.stringify(manifest), method: 8 },
      { name: `${prefix}rules/${RULE_ID}.md`, data: ruleBytes },
      { name: `${prefix}../evil/`, data: "", externalAttrs: dirAttrs },
    ])
    const badDir = await validateImport({ root, userId: USER_ID, bytes: badDirZip, now: VALID_NOW })
    expect(badDir.ok).toBe(false)
    if (!badDir.ok && badDir.code === "invalid_export") {
      expect(badDir.errors.some((error) => error.code === "bad_path")).toBe(true)
      expect(badDir.errors.some((error) => error.message === "导出包包含非法路径")).toBe(true)
    }
  })

  test("非法路径：zip slip（..）、绝对路径、反斜杠、盘符、符号链接、白名单外文件一律拒绝", async () => {
    const root = await tempDir()
    const cases: {
      name: string
      entry: Parameters<typeof makeZip>[0][number]
      expectedMessage: string
    }[] = [
      {
        name: "zip slip",
        entry: { name: "personal-memory/../evil.md", data: "x" },
        expectedMessage: "导出包包含非法路径",
      },
      { name: "绝对路径", entry: { name: "/etc/passwd", data: "x" }, expectedMessage: "导出包包含非法路径" },
      {
        name: "反斜杠",
        entry: { name: "personal-memory\\evil.md", data: "x" },
        expectedMessage: "导出包包含非法路径",
      },
      { name: "盘符", entry: { name: "C:/evil.md", data: "x" }, expectedMessage: "导出包包含非法路径" },
      {
        name: "符号链接",
        entry: {
          name: `personal-memory/rules/${RULE_ID}.md`,
          data: serializeEntry(sampleEntry()),
          externalAttrs: (0o120777 << 16) >>> 0,
        },
        expectedMessage: "导出包包含符号链接或不支持的条目类型",
      },
      {
        name: "白名单外文件",
        entry: { name: "personal-memory/notes.txt", data: "x" },
        expectedMessage: "路径不在个人记忆白名单内",
      },
    ]
    for (const item of cases) {
      const files = new Map<string, string | Uint8Array>()
      const zip = buildPackage(files, { extraEntries: [item.entry] })
      const result = await validateImport({ root, userId: USER_ID, bytes: zip, now: VALID_NOW })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe("invalid_export")
      if (result.code !== "invalid_export") continue
      expect(result.errors.some((error) => error.code === "bad_path")).toBe(true)
      expect(result.errors.some((error) => error.message === item.expectedMessage)).toBe(true)
    }
  })

  test("加密条目与不支持的压缩方式返回 invalid_export", async () => {
    const root = await tempDir()
    const files = new Map<string, string | Uint8Array>()
    files.set("使用说明.md", "# 说明\n")
    const base = buildPackage(files)
    // 加密：在合法包上增加一个 flags bit0 的条目
    const encrypted = buildPackage(files, {
      extraEntries: [{ name: "personal-memory/AGENTS.md", data: "加密内容", flags: 1 }],
    })
    const encryptedResult = await validateImport({ root, userId: USER_ID, bytes: encrypted, now: VALID_NOW })
    expect(encryptedResult.ok).toBe(false)
    if (!encryptedResult.ok) {
      expect(encryptedResult.code).toBe("invalid_export")
      expect(errorsOf(encryptedResult).length > 0).toBe(true)
    }
    expect(base.byteLength > 0).toBe(true)

    const localEncrypted = buildPackage(files, {
      extraEntries: [{ name: "personal-memory/AGENTS.md", data: "加密内容", flags: 0, localFlags: 0x40 }],
    })
    const localEncryptedResult = await validateImport({
      root,
      userId: USER_ID,
      bytes: localEncrypted,
      now: VALID_NOW,
    })
    expect(localEncryptedResult.ok).toBe(false)
    if (!localEncryptedResult.ok && localEncryptedResult.code === "invalid_export") {
      expect(localEncryptedResult.errors.some((error) => error.message.includes("不支持加密条目"))).toBe(true)
    }

    const unsupported = buildPackage(files, {
      extraEntries: [{ name: "personal-memory/AGENTS.md", data: "内容", method: 99 }],
    })
    const unsupportedResult = await validateImport({ root, userId: USER_ID, bytes: unsupported, now: VALID_NOW })
    expect(unsupportedResult.ok).toBe(false)
    if (!unsupportedResult.ok) {
      expect(unsupportedResult.code).toBe("invalid_export")
      const codes = errorsOf(unsupportedResult).map((error) => error.code)
      expect(codes.includes("unsupported_version")).toBe(true)
    }
  })

  test("超限：上传硬上限 too_large、解压总大小、文件数、单文件、条目数（环境变量可配）", async () => {
    const root = await tempDir()
    const big = new Uint8Array(IMPORT_UPLOAD_HARD_CAP_BYTES + 1)
    const tooLarge = await validateImport({ root, userId: USER_ID, bytes: big, now: VALID_NOW })
    expect(tooLarge.ok).toBe(false)
    if (!tooLarge.ok) {
      expect(tooLarge.code).toBe("too_large")
      if (tooLarge.code === "too_large") expect(tooLarge.message).toBe("导出包过大")
    }

    const files = sampleFiles()
    // 让使用说明 > 200 字节，触发总大小/单文件限制
    files.set("使用说明.md", "说".repeat(120))
    const zip = buildPackage(files)

    const totalResult = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: VALID_NOW,
      env: { [IMPORT_ENV.MAX_TOTAL_BYTES]: "200" },
    })
    expect(totalResult.ok).toBe(false)
    if (!totalResult.ok) {
      expect(totalResult.code).toBe("invalid_export")
      expect(errorsOf(totalResult).some((error) => error.code === "too_large")).toBe(true)
    }

    const singleResult = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: VALID_NOW,
      env: { [IMPORT_ENV.MAX_FILE_BYTES]: "100" },
    })
    expect(singleResult.ok).toBe(false)
    if (!singleResult.ok) {
      expect(singleResult.code).toBe("invalid_export")
      expect(errorsOf(singleResult).some((error) => error.code === "too_large")).toBe(true)
    }

    const filesResult = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: VALID_NOW,
      env: { [IMPORT_ENV.MAX_FILES]: "2" },
    })
    expect(filesResult.ok).toBe(false)
    if (!filesResult.ok) {
      expect(filesResult.code).toBe("invalid_export")
      expect(errorsOf(filesResult).some((error) => error.code === "limit_exceeded")).toBe(true)
    }

    const entriesResult = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: VALID_NOW,
      env: { [IMPORT_ENV.MAX_ENTRIES]: "1" },
    })
    expect(entriesResult.ok).toBe(false)
    if (!entriesResult.ok) {
      expect(entriesResult.code).toBe("invalid_export")
      expect(errorsOf(entriesResult).some((error) => error.code === "limit_exceeded")).toBe(true)
    }
  })

  test("限额默认值与环境变量覆盖来自 constants 单一出处", () => {
    expect(personalMemoryImportLimits({})).toEqual({
      maxTotalBytes: 50 * 1024 * 1024,
      maxFileBytes: 2 * 1024 * 1024,
      maxFiles: 5000,
      maxEntries: 5000,
    })
    expect(
      personalMemoryImportLimits({
        [IMPORT_ENV.MAX_TOTAL_BYTES]: "12345",
        [IMPORT_ENV.MAX_FILE_BYTES]: "678",
        [IMPORT_ENV.MAX_FILES]: "9",
        [IMPORT_ENV.MAX_ENTRIES]: "3",
      }),
    ).toEqual({ maxTotalBytes: 12345, maxFileBytes: 678, maxFiles: 9, maxEntries: 3 })
    expect(personalMemoryRollbackKeep({})).toBe(3)
    expect(personalMemoryRollbackKeep({ [IMPORT_ENV.ROLLBACK_KEEP]: "5" })).toBe(5)
    expect(personalMemoryRollbackKeep({ [IMPORT_ENV.ROLLBACK_KEEP]: "0" })).toBe(3)
  })

  test("manifest 不匹配：sha256/大小、缺文件、多文件、计数、版本均返回 invalid_export", async () => {
    const root = await tempDir()
    const files = new Map<string, string | Uint8Array>()
    const ruleBytes = bytesOf(serializeEntry(sampleEntry()))
    files.set(`rules/${RULE_ID}.md`, ruleBytes)

    const badSha = buildPackage(files, {
      files: [{ path: `personal-memory/rules/${RULE_ID}.md`, sha256: "0".repeat(64), bytes: ruleBytes.length }],
    })
    const badShaResult = await validateImport({ root, userId: USER_ID, bytes: badSha, now: VALID_NOW })
    expect(badShaResult.ok).toBe(false)
    if (!badShaResult.ok) {
      expect(badShaResult.code).toBe("invalid_export")
      expect(errorsOf(badShaResult).some((error) => error.code === "sha_mismatch")).toBe(true)
    }

    const badSize = buildPackage(files, {
      files: [{ path: `personal-memory/rules/${RULE_ID}.md`, sha256: sha256Hex(ruleBytes), bytes: 1 }],
    })
    const badSizeResult = await validateImport({ root, userId: USER_ID, bytes: badSize, now: VALID_NOW })
    expect(badSizeResult.ok).toBe(false)
    if (!badSizeResult.ok) {
      expect(badSizeResult.code).toBe("invalid_export")
      expect(errorsOf(badSizeResult).some((error) => error.code === "sha_mismatch")).toBe(true)
    }

    const missingFile = buildPackage(files, {
      files: [
        { path: `personal-memory/rules/${RULE_ID}.md`, sha256: sha256Hex(ruleBytes), bytes: ruleBytes.length },
        { path: "personal-memory/AGENTS.md", sha256: "1".repeat(64), bytes: 1 },
      ],
    })
    const missingResult = await validateImport({ root, userId: USER_ID, bytes: missingFile, now: VALID_NOW })
    expect(missingResult.ok).toBe(false)
    if (!missingResult.ok) {
      expect(missingResult.code).toBe("invalid_export")
      expect(errorsOf(missingResult).some((error) => error.code === "sha_mismatch")).toBe(true)
    }

    const extraFile = buildPackage(files, {
      files: [],
      counts: { entries: 0, rules: 0, memories: 0, pending: 0, archived: 0, conflicts: 0, promotions: 0 },
    })
    const extraResult = await validateImport({ root, userId: USER_ID, bytes: extraFile, now: VALID_NOW })
    expect(extraResult.ok).toBe(false)
    if (!extraResult.ok) {
      expect(extraResult.code).toBe("invalid_export")
      expect(errorsOf(extraResult).some((error) => error.code === "sha_mismatch")).toBe(true)
    }

    const badCounts = buildPackage(files, {
      counts: { entries: 2, rules: 2, memories: 0, pending: 0, archived: 0, conflicts: 0, promotions: 0 },
    })
    const badCountsResult = await validateImport({ root, userId: USER_ID, bytes: badCounts, now: VALID_NOW })
    expect(badCountsResult.ok).toBe(false)
    if (!badCountsResult.ok) {
      expect(badCountsResult.code).toBe("invalid_export")
      expect(errorsOf(badCountsResult).some((error) => error.code === "sha_mismatch")).toBe(true)
    }

    const badVersion = buildPackage(files, { version: 2 })
    const badVersionResult = await validateImport({ root, userId: USER_ID, bytes: badVersion, now: VALID_NOW })
    expect(badVersionResult.ok).toBe(false)
    if (!badVersionResult.ok) {
      expect(badVersionResult.code).toBe("invalid_export")
      expect(errorsOf(badVersionResult).some((error) => error.code === "unsupported_version")).toBe(true)
    }

    const badFormat = buildPackage(files, { format: "other-format" })
    const badFormatResult = await validateImport({ root, userId: USER_ID, bytes: badFormat, now: VALID_NOW })
    expect(badFormatResult.ok).toBe(false)
    if (!badFormatResult.ok) {
      expect(badFormatResult.code).toBe("invalid_export")
      expect(errorsOf(badFormatResult).some((error) => error.code === "unsupported_version")).toBe(true)
    }

    const noManifest = buildPackage(files, { omitManifest: true })
    const noManifestResult = await validateImport({ root, userId: USER_ID, bytes: noManifest, now: VALID_NOW })
    expect(noManifestResult.ok).toBe(false)
    if (!noManifestResult.ok) {
      expect(noManifestResult.code).toBe("invalid_export")
      expect(errorsOf(noManifestResult).some((error) => error.code === "unsupported_version")).toBe(true)
    }
    const malformed = await validateImport({
      root,
      userId: USER_ID,
      bytes: new Uint8Array([1, 2, 3, 4]),
      now: VALID_NOW,
    })
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) {
      expect(malformed.code).toBe("invalid_export")
      expect(errorsOf(malformed).length > 0).toBe(true)
    }
  })

  test("非法 frontmatter / 未知 kind / 超长 / id 与文件名不一致 / 非法提议与冲突文件", async () => {
    const root = await tempDir()
    const cases: { name: string; files: Map<string, string | Uint8Array> }[] = []

    const missingFrontmatter = new Map<string, string | Uint8Array>()
    missingFrontmatter.set(`rules/${RULE_ID}.md`, "没有 frontmatter 的内容")
    cases.push({ name: "frontmatter 缺失", files: missingFrontmatter })

    const unknownKind = new Map<string, string | Uint8Array>()
    unknownKind.set(
      `rules/${RULE_ID}.md`,
      serializeEntry(sampleEntry()).replace("kind: iron_rule", "kind: unknown_kind"),
    )
    cases.push({ name: "未知 kind", files: unknownKind })

    const tooLong = new Map<string, string | Uint8Array>()
    tooLong.set(
      `rules/${RULE_ID}.md`,
      serializeEntry(sampleEntry()).replace("title: 先核实再下结论", `title: ${"标".repeat(31)}`),
    )
    cases.push({ name: "标题超长", files: tooLong })

    const idMismatch = new Map<string, string | Uint8Array>()
    idMismatch.set(`rules/${RULE_ID}.md`, serializeEntry(sampleEntry({ id: MEMORY_ID })))
    cases.push({ name: "id 与文件名不一致", files: idMismatch })

    const kindDirMismatch = new Map<string, string | Uint8Array>()
    kindDirMismatch.set(
      `memory/experiences/${MEMORY_ID}.md`,
      serializeEntry(sampleEntry({ id: MEMORY_ID, kind: "knowledge" })),
    )
    cases.push({ name: "类别与目录不一致", files: kindDirMismatch })

    const badProposal = new Map<string, string | Uint8Array>()
    badProposal.set(`_inbox/${PROPOSAL_ID}.json`, JSON.stringify({ id: PROPOSAL_ID, state: "pending" }))
    cases.push({ name: "提议结构不合法", files: badProposal })

    const badConflict = new Map<string, string | Uint8Array>()
    badConflict.set("_conflicts.json", JSON.stringify({ version: 1, conflicts: [{ id: "broken" }] }))
    cases.push({ name: "冲突记录不合法", files: badConflict })

    const badPromotions = new Map<string, string | Uint8Array>()
    badPromotions.set("_promotions.json", JSON.stringify({ version: "1", promotions: [] }))
    cases.push({ name: "提升记录版本不合法", files: badPromotions })

    const badIndex = new Map<string, string | Uint8Array>()
    badIndex.set("_index.json", JSON.stringify({ version: 1, entries: [] }))
    cases.push({ name: "索引结构不合法", files: badIndex })

    for (const item of cases) {
      const zip = buildPackage(item.files)
      const result = await validateImport({ root, userId: USER_ID, bytes: zip, now: VALID_NOW })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe("invalid_export")
      if (result.code !== "invalid_export") continue
      expect(result.errors.some((error) => error.code === "bad_frontmatter")).toBe(true)
    }
  })

  test("校验失败现有目录零改动且不留下 token", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const before = await snapshotTree(seeded.dir)
    const files = new Map<string, string | Uint8Array>()
    files.set("使用说明.md", "ok\n")
    const zip = buildPackage(files, { extraEntries: [{ name: "personal-memory/../evil.md", data: "x" }] })
    const result = await validateImport({ root, userId: USER_ID, bytes: zip, now: VALID_NOW })
    expect(result.ok).toBe(false)
    expect(await snapshotTree(seeded.dir)).toEqual(before)
    const storeDir = join(dirname(seeded.dir), "personal-memory-import")
    const exists = await stat(storeDir).then(() => true).catch(() => false)
    if (exists) {
      const listing = await readdir(storeDir)
      expect(listing.some((name) => name.endsWith(".zip"))).toBe(false)
    }
  })
})

// ── 微步骤 3 · 提交导入（commit） ───────────────────────────────────

describe("微步骤 3 · 提交导入（commit）", () => {
  const COMMIT_NOW = new Date("2026-12-21T10:30:00Z")
  const ACTOR = { actorId: "u_t015_actor", actorName: "测试民警", actorPoliceNo: "P015000" }

  function countFiles(files: Map<string, string | Uint8Array>) {
    const counts = {
      entries: 0,
      rules: 0,
      memories: 0,
      pending: 0,
      archived: 0,
      conflicts: 0,
      promotions: 0,
    }
    for (const [path, value] of files) {
      const text = typeof value === "string" ? value : Buffer.from(value).toString("utf8")
      if (path.startsWith("rules/") && path.endsWith(".md")) counts.rules += 1
      else if (path.startsWith("memory/") && path.endsWith(".md")) counts.memories += 1
      else if (path.startsWith("_archive/") && path.endsWith(".md") && !path.startsWith("_archive/_inbox/")) {
        counts.archived += 1
      } else if (path.startsWith("_inbox/") && path.endsWith(".json")) {
        const parsed = JSON.parse(text) as { state?: string }
        if (parsed.state === "pending") counts.pending += 1
      } else if (path === "_conflicts.json") {
        const parsed = JSON.parse(text) as { conflicts?: unknown[] }
        counts.conflicts = parsed.conflicts?.length ?? 0
      } else if (path === "_promotions.json") {
        const parsed = JSON.parse(text) as { promotions?: unknown[] }
        counts.promotions = parsed.promotions?.length ?? 0
      }
    }
    counts.entries = counts.rules + counts.memories
    return counts
  }

  function buildImportZip(files: Map<string, string | Uint8Array>): Uint8Array {
    const prefix = "personal-memory/"
    const manifest = {
      format: "openhive-personal-memory",
      version: 1,
      exported_at: "2026-12-21T10:00:00Z",
      userId: "fixture-hash",
      counts: countFiles(files),
      files: [...files.entries()].map(([path, value]) => {
        const bytes = typeof value === "string" ? new Uint8Array(Buffer.from(value, "utf8")) : value
        return { path: `${prefix}${path}`, sha256: sha256Hex(bytes), bytes: bytes.length }
      }),
    }
    return makeZip([
      { name: "manifest.json", data: `${JSON.stringify(manifest, null, 2)}\n`, method: 8 },
      ...[...files.entries()].map(([path, value]) => ({
        name: `${prefix}${path}`,
        data: typeof value === "string" ? new Uint8Array(Buffer.from(value, "utf8")) : value,
        method: 8,
      })),
    ])
  }

  function newMemoryFiles(): Map<string, string | Uint8Array> {
    const files = new Map<string, string | Uint8Array>()
    files.set("使用说明.md", "# 新说明\n")
    files.set(
      `rules/${RULE_ID}.md`,
      serializeEntry(
        sampleEntry({
          title: "导入后的规则",
          body: "NEW_BODY_SENTINEL_新正文",
          updated_at: "2026-12-21T09:00:00Z",
        }),
      ),
    )
    files.set(
      `memory/experiences/${MEMORY_ID}.md`,
      serializeEntry(
        sampleEntry({
          id: MEMORY_ID,
          kind: "experience",
          scope: "scenario:shared",
          title: "导入后的经验",
          body: "NEW_MEMORY_BODY_SENTINEL_经验正文",
          source: { type: "conversation", ref: "ses_new" },
          updated_at: "2026-12-21T09:05:00Z",
        }),
      ),
    )
    files.set(`_inbox/${PROPOSAL_ID}.json`, `${JSON.stringify(sampleProposal(), null, 2)}\n`)
    files.set("_conflicts.json", `${JSON.stringify({ version: 1, conflicts: [sampleConflict()] }, null, 2)}\n`)
    files.set("_promotions.json", `${JSON.stringify({ version: 1, promotions: [] }, null, 2)}\n`)
    return files
  }

  function captureAudit() {
    const events: Audit.AuditEventInput[] = []
    const audit = {
      target: { execute: async () => [] } as unknown as Audit.AuditTarget,
      actor: ACTOR,
      record: async (_target: Audit.AuditTarget, event: Audit.AuditEventInput) => {
        events.push(event)
      },
      warn: () => {},
    }
    return { events, audit }
  }

  async function exists(path: string): Promise<boolean> {
    return stat(path)
      .then(() => true)
      .catch(() => false)
  }

  test("commit 成功：回滚点完整复制并保留最近 3 份、同父临时目录换入、索引重建、审计白名单、token 消费", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const rollbackRoot = join(root, USER_ID, ".openhive", "personal-memory-rollback")
    await mkdir(join(rollbackRoot, "20261218-100000"), { recursive: true })
    await mkdir(join(rollbackRoot, "20261219-100000"), { recursive: true })
    const beforeOld = await snapshotTree(seeded.dir)

    const zip = buildImportZip(newMemoryFiles())
    const validated = await validateImport({ root, userId: USER_ID, bytes: zip, now: COMMIT_NOW })
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    expect(validated.summary).toEqual({
      entries: 2,
      rules: 1,
      memories: 1,
      pending: 1,
      archived: 0,
      conflicts: 1,
    })

    const renameCalls: Array<[string, string]> = []
    const capture = captureAudit()
    const committed = await commitImport({
      root,
      userId: USER_ID,
      importId: validated.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        rename: async (from, to) => {
          renameCalls.push([from, to])
          await fsRename(from, to)
        },
      },
      audit: capture.audit,
    })
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.importId).toBe(validated.importId)
    expect(committed.rollbackId).toBe("20261221-103000")
    expect(committed.summary).toEqual({
      entries: 2,
      rules: 1,
      memories: 1,
      pending: 1,
      archived: 0,
      conflicts: 1,
    })

    // 回滚点：完整复制旧目录；最近 3 份，最旧一份被清理
    const rollbackNames = (await readdir(rollbackRoot)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
    expect(rollbackNames).toEqual(["20261219-100000", "20261220-100000", "20261221-103000"])
    expect(await snapshotTree(join(rollbackRoot, "20261221-103000"))).toEqual(beforeOld)

    // 整目录替换 + 索引重建
    expect(await readFile(join(seeded.dir, "使用说明.md"), "utf8")).toBe("# 新说明\n")
    expect(await readFile(join(seeded.dir, "rules", `${RULE_ID}.md`), "utf8")).toContain("导入后的规则")
    expect(await exists(join(seeded.dir, "_archive", "methods", `${ARCHIVED_ID}.md`))).toBe(false)
    expect(await exists(join(seeded.dir, "notes.txt"))).toBe(false)
    const index = JSON.parse(await readFile(join(seeded.dir, "_index.json"), "utf8")) as {
      version: number
      generated_at: string
      entries: Record<string, unknown>
    }
    expect(Object.keys(index.entries).sort()).toEqual([MEMORY_ID, RULE_ID].sort())
    expect(index.generated_at).toBe("2026-12-21T10:30:00Z")
    expect(index.version >= 1).toBe(true)

    // 同父临时目录：旧目录改名到同父临时备份，再改名新目录到 personalMemoryDir
    // （索引原子写入的临时文件 rename 也走同一依赖，故只按换入两步定位）
    const oldToBackup = renameCalls.find(([from]) => from === seeded.dir)
    const newToLive = renameCalls.find(([, to]) => to === seeded.dir)
    expect(oldToBackup !== undefined).toBe(true)
    expect(newToLive !== undefined).toBe(true)
    if (oldToBackup !== undefined && newToLive !== undefined) {
      expect(dirname(oldToBackup[1])).toBe(dirname(seeded.dir))
      expect(oldToBackup[1].startsWith(join(dirname(seeded.dir), ".personal-memory-import"))).toBe(true)
      expect(dirname(newToLive[0])).toBe(dirname(seeded.dir))
      expect(newToLive[0].startsWith(join(dirname(seeded.dir), ".personal-memory-import"))).toBe(true)
    }
    const parentListing = await readdir(dirname(seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(parentListing).toContain("personal-memory-rollback")

    // 临时上传 token 消费后删除
    const storeDir = join(dirname(seeded.dir), "personal-memory-import")
    const storeListing = (await exists(storeDir)) ? await readdir(storeDir) : []
    expect(storeListing.includes(`${validated.importId}.zip`)).toBe(false)
    expect(storeListing.includes(`${validated.importId}.meta.json`)).toBe(false)

    // 审计：动作/目标/detail 只含白名单字段，不含正文与标题
    expect(capture.events.length).toBe(1)
    const event = capture.events[0]
    expect(event.action).toBe("personal_memory.update")
    expect(event.targetType).toBe("personal_memory_import")
    expect(event.targetId).toBe(validated.importId)
    const detail = event.detail as Record<string, unknown>
    expect(Object.keys(detail).sort()).toEqual(["change_type", "counts", "rollback_id"])
    expect(detail.change_type).toBe("import")
    expect(detail.rollback_id).toBe("20261221-103000")
    expect(detail.counts).toEqual({
      entries: 2,
      rules: 1,
      memories: 1,
      pending: 1,
      archived: 0,
      conflicts: 1,
      promotions: 0,
    })
    const serialized = JSON.stringify(event)
    expect(serialized.includes("NEW_BODY_SENTINEL")).toBe(false)
    expect(serialized.includes("NEW_MEMORY_BODY_SENTINEL")).toBe(false)
    expect(serialized.includes("导入后的规则")).toBe(false)
    expect(serialized.includes("先核实再下结论")).toBe(false)
  })

  test("confirm !== true 返回 confirm_required 且零改动、不消费 token、不写审计", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const before = await snapshotTree(seeded.dir)
    const rollbackRoot = join(root, USER_ID, ".openhive", "personal-memory-rollback")
    const rollbackBefore = await snapshotTree(rollbackRoot)
    const zip = buildImportZip(newMemoryFiles())
    const validated = await validateImport({ root, userId: USER_ID, bytes: zip, now: COMMIT_NOW })
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const capture = captureAudit()

    for (const confirm of [false, undefined]) {
      const result = await commitImport({
        root,
        userId: USER_ID,
        importId: validated.importId,
        ...(confirm !== undefined ? { confirm } : {}),
        now: COMMIT_NOW,
        audit: capture.audit,
      })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe("confirm_required")
      if (result.code === "confirm_required") expect(result.message.length > 0).toBe(true)
    }

    expect(await snapshotTree(seeded.dir)).toEqual(before)
    expect(await snapshotTree(rollbackRoot)).toEqual(rollbackBefore)
    expect(capture.events.length).toBe(0)
    const storeDir = join(dirname(seeded.dir), "personal-memory-import")
    const listing = await readdir(storeDir)
    expect(listing.includes(`${validated.importId}.zip`)).toBe(true)
    expect(listing.includes(`${validated.importId}.meta.json`)).toBe(true)
  })

  test("importId 不存在或已过期返回 import_expired 且零改动", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const before = await snapshotTree(seeded.dir)
    const rollbackRoot = join(root, USER_ID, ".openhive", "personal-memory-rollback")
    const rollbackBefore = await snapshotTree(rollbackRoot)
    const zip = buildImportZip(newMemoryFiles())
    const validated = await validateImport({ root, userId: USER_ID, bytes: zip, now: COMMIT_NOW })
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const capture = captureAudit()

    const unknown = await commitImport({
      root,
      userId: USER_ID,
      importId: "im_zzzzzzzzzzzz",
      confirm: true,
      now: COMMIT_NOW,
      audit: capture.audit,
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.code).toBe("import_expired")
      if (unknown.code === "import_expired") expect(unknown.message.length > 0).toBe(true)
    }

    const expired = await commitImport({
      root,
      userId: USER_ID,
      importId: validated.importId,
      confirm: true,
      now: new Date("2026-12-21T11:30:01Z"),
      audit: capture.audit,
    })
    expect(expired.ok).toBe(false)
    if (!expired.ok) {
      expect(expired.code).toBe("import_expired")
      if (expired.code === "import_expired") expect(expired.message.length > 0).toBe(true)
    }

    expect(await snapshotTree(seeded.dir)).toEqual(before)
    expect(await snapshotTree(rollbackRoot)).toEqual(rollbackBefore)
    expect(capture.events.length).toBe(0)
  })

  // ── 微步骤 4 · 故障注入与零改动 ───────────────────────────────────

  async function prepareCommitCase() {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const rollbackRoot = join(root, USER_ID, ".openhive", "personal-memory-rollback")
    const beforeLive = await snapshotTree(seeded.dir)
    const beforeRollback = await snapshotTree(rollbackRoot)
    const zip = buildImportZip(newMemoryFiles())
    const validated = await validateImport({ root, userId: USER_ID, bytes: zip, now: COMMIT_NOW })
    expect(validated.ok).toBe(true)
    if (!validated.ok) throw new Error("夹具校验失败")
    return {
      root,
      seeded,
      rollbackRoot,
      beforeLive,
      beforeRollback,
      importId: validated.importId,
      storeDir: join(dirname(seeded.dir), "personal-memory-import"),
    }
  }

  test("故障注入：换入 rename 失败 → 旧目录恢复、临时目录与本次回滚点清理、无半成品", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    const parent = dirname(c.seeded.dir)
    let injected = false
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        rename: async (from, to) => {
          if (
            !injected &&
            to === c.seeded.dir &&
            from.startsWith(join(parent, ".personal-memory-import")) &&
            from.endsWith("-new")
          ) {
            injected = true
            throw Object.assign(new Error("mock rename failure"), { code: "EIO" })
          }
          await fsRename(from, to)
        },
      },
      audit: capture.audit,
    })
    expect(injected).toBe(true)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") expect(result.message.length > 0).toBe(true)
    }
    expect(await snapshotTree(c.seeded.dir)).toEqual(c.beforeLive)
    expect(await snapshotTree(c.rollbackRoot)).toEqual(c.beforeRollback)
    const parentListing = await readdir(dirname(c.seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(capture.events.length).toBe(0)
    const listing = await readdir(c.storeDir)
    expect(listing.includes(`${c.importId}.zip`)).toBe(true)
  })

  test("故障注入：索引重建失败 → 不换入旧目录、清理临时目录与回滚点、零改动", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    let openAttempts = 0
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        openFile: async () => {
          openAttempts += 1
          throw Object.assign(new Error("mock index write failure"), { code: "ENOSPC" })
        },
      },
      audit: capture.audit,
    })
    expect(openAttempts).toBe(1)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") expect(result.message.length > 0).toBe(true)
    }
    expect(await snapshotTree(c.seeded.dir)).toEqual(c.beforeLive)
    expect(await snapshotTree(c.rollbackRoot)).toEqual(c.beforeRollback)
    const parentListing = await readdir(dirname(c.seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(capture.events.length).toBe(0)
    const listing = await readdir(c.storeDir)
    expect(listing.includes(`${c.importId}.zip`)).toBe(true)
  })

  test("故障注入：解压写盘中途失败 → 旧目录恢复、临时目录清理、无半成品", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    let written = 0
    let sawInterruption = false
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        writeBytes: async (path, data) => {
          if (path.replace(/\\/g, "/").endsWith(`rules/${RULE_ID}.md`)) {
            sawInterruption = true
            throw Object.assign(new Error("mock interrupted"), { code: "EIO" })
          }
          await writeFile(path, data)
          written += 1
        },
      },
      audit: capture.audit,
    })
    expect(sawInterruption).toBe(true)
    expect(written > 0).toBe(true)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") expect(result.message.length > 0).toBe(true)
    }
    expect(await snapshotTree(c.seeded.dir)).toEqual(c.beforeLive)
    expect(await snapshotTree(c.rollbackRoot)).toEqual(c.beforeRollback)
    const parentListing = await readdir(dirname(c.seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(capture.events.length).toBe(0)
    const listing = await readdir(c.storeDir)
    expect(listing.includes(`${c.importId}.zip`)).toBe(true)
  })

  test("故障注入：已有 3 份回滚点时失败不裁剪旧回滚点，也不保留本次新回滚点", async () => {
    const c = await prepareCommitCase()
    for (const name of ["20261218-100000", "20261219-100000"]) {
      await mkdir(join(c.rollbackRoot, name), { recursive: true })
      await writeFile(join(c.rollbackRoot, name, "marker.txt"), name)
    }
    const beforeNames = (await readdir(c.rollbackRoot)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
    expect(beforeNames.length).toBe(3)
    const capture = captureAudit()
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        openFile: async () => {
          throw Object.assign(new Error("mock index write failure"), { code: "ENOSPC" })
        },
      },
      audit: capture.audit,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") expect(result.message).toBe("导入写入失败，已恢复原个人记忆目录")
    }
    const afterNames = (await readdir(c.rollbackRoot)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
    expect(afterNames).toEqual(beforeNames)
    expect(afterNames.includes("20261221-103000")).toBe(false)
    expect(capture.events.length).toBe(0)
  })

  test("回滚点保留份数可通过环境变量配置（默认 3）", async () => {
    const c = await prepareCommitCase()
    for (const name of ["20261217-100000", "20261218-100000", "20261219-100000"]) {
      await mkdir(join(c.rollbackRoot, name), { recursive: true })
    }
    const capture = captureAudit()
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      env: { [IMPORT_ENV.ROLLBACK_KEEP]: "2" },
      audit: capture.audit,
    })
    expect(result.ok).toBe(true)
    const afterNames = (await readdir(c.rollbackRoot)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
    expect(afterNames).toEqual(["20261220-100000", "20261221-103000"])
  })

  test("故障注入：换入后删备份失败且恢复 rename 失败 → 不谎称已恢复，保留备份与回滚点并记录固定字段", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    const logs: string[] = []
    let backupPath: string | undefined
    let restoreRenameAttempts = 0
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        log: (line) => logs.push(line),
        rename: async (from, to) => {
          if (from === c.seeded.dir) {
            await fsRename(from, to)
            backupPath = to
            return
          }
          if (backupPath !== undefined && from === backupPath && to === c.seeded.dir) {
            restoreRenameAttempts += 1
            throw Object.assign(new Error("mock restore failure"), { code: "EIO" })
          }
          await fsRename(from, to)
        },
        remove: async (path) => {
          if (backupPath !== undefined && path === backupPath) {
            throw Object.assign(new Error("mock backup cleanup failure"), { code: "EIO" })
          }
          await rm(path, { recursive: true, force: true })
        },
      },
      audit: capture.audit,
    })
    expect(backupPath !== undefined).toBe(true)
    expect(restoreRenameAttempts > 0).toBe(true)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") {
        expect(result.message.includes("已恢复原个人记忆目录")).toBe(false)
        expect(result.message.includes("自动恢复旧目录失败")).toBe(true)
        expect(result.message.includes("人工恢复")).toBe(true)
      }
    }
    const liveInfo = await stat(c.seeded.dir).catch(() => undefined)
    expect(liveInfo === undefined).toBe(true)
    expect(backupPath !== undefined && (await stat(backupPath)).isDirectory()).toBe(true)
    if (backupPath !== undefined) {
      expect(await snapshotTree(backupPath)).toEqual(c.beforeLive)
    }
    const rollbackPoint = join(c.rollbackRoot, "20261221-103000")
    expect((await stat(rollbackPoint)).isDirectory()).toBe(true)
    expect(logs.some((line) => line.includes(`backup_dir=${backupPath}`) && line.includes("error_code=EIO"))).toBe(true)
    expect(
      logs.every(
        (line) => !line.includes("NEW_BODY_SENTINEL") && !line.includes("导入后的规则") && !line.includes("先核实再下结论"),
      ),
    ).toBe(true)
    expect(capture.events.length).toBe(0)
  })

  test("故障注入：换入后 remove(liveDir) 失败 → restored=false，不谎称已恢复，保留备份与回滚点", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    const logs: string[] = []
    let backupPath: string | undefined
    let removeLiveAttempts = 0
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        log: (line) => logs.push(line),
        rename: async (from, to) => {
          if (from === c.seeded.dir) {
            if (backupPath !== undefined) {
              throw Object.assign(new Error("mock retry move SECRET_RENAME"), { code: "EIO" })
            }
            await fsRename(from, to)
            backupPath = to
            return
          }
          if (backupPath !== undefined && from === backupPath && to === c.seeded.dir) {
            throw Object.assign(new Error("mock restore SECRET_RESTORE"), { code: "EACCES" })
          }
          await fsRename(from, to)
        },
        remove: async (path) => {
          if (path === c.seeded.dir) {
            removeLiveAttempts += 1
            throw Object.assign(new Error("mock remove live SECRET_REMOVE"), { code: "EBUSY" })
          }
          if (backupPath !== undefined && path === backupPath) {
            throw Object.assign(new Error("mock backup cleanup SECRET_BACKUP"), { code: "EIO" })
          }
          await rm(path, { recursive: true, force: true })
        },
      },
      audit: capture.audit,
    })
    expect(removeLiveAttempts > 0).toBe(true)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") {
        expect(result.message.includes("已恢复原个人记忆目录")).toBe(false)
        expect(result.message.includes("人工恢复")).toBe(true)
      }
    }
    expect(await exists(c.seeded.dir)).toBe(true)
    expect(backupPath !== undefined && (await exists(backupPath))).toBe(true)
    if (backupPath !== undefined) {
      expect(await snapshotTree(backupPath)).toEqual(c.beforeLive)
    }
    const rollbackPoint = join(c.rollbackRoot, "20261221-103000")
    expect((await stat(rollbackPoint)).isDirectory()).toBe(true)
    expect(
      logs.some((line) => line.includes("移除未完成的新目录失败") && line.includes("error_code=EBUSY")),
    ).toBe(true)
    expect(
      logs.every(
        (line) =>
          !line.includes("SECRET_") &&
          !line.includes("NEW_BODY_SENTINEL") &&
          !line.includes("NEW_MEMORY_BODY_SENTINEL"),
      ),
    ).toBe(true)
    expect(capture.events.length).toBe(0)
  })

  test("日志固定字段：清理过期暂存 readDir 失败只记 error_code，不回显异常原文", async () => {
    const root = await tempDir()
    const logs: string[] = []
    const zip = buildImportZip(newMemoryFiles())
    const result = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: COMMIT_NOW,
      deps: {
        log: (line) => logs.push(line),
        readDir: async (path) => {
          if (path.replace(/\\/g, "/").endsWith("/personal-memory-import")) {
            throw Object.assign(new Error("SECRET_PRUNE_DETAIL /敏感/路径"), { code: "EACCES" })
          }
          return await readdir(path, { withFileTypes: true })
        },
      },
    })
    expect(result.ok).toBe(true)
    expect(logs).toContain("[personal-memory] 清理过期导入暂存失败 (error_code=EACCES)")
    expect(logs.every((line) => !line.includes("SECRET_PRUNE_DETAIL") && !line.includes("敏感/路径"))).toBe(true)
  })

  test("日志固定字段：导入暂存元数据损坏只记 reason=parse_failed，不回显内容", async () => {
    const root = await tempDir()
    const storeDir = join(root, USER_ID, ".openhive", "personal-memory-import")
    await mkdir(storeDir, { recursive: true })
    await writeFile(join(storeDir, "im_expired000001.meta.json"), "{SECRET_META_CONTENT not-json")
    const logs: string[] = []
    const zip = buildImportZip(newMemoryFiles())
    const result = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: COMMIT_NOW,
      deps: { log: (line) => logs.push(line) },
    })
    expect(result.ok).toBe(true)
    expect(logs).toContain("[personal-memory] 导入暂存元数据损坏 (reason=parse_failed)")
    expect(logs.every((line) => !line.includes("SECRET_META_CONTENT"))).toBe(true)
  })

  test("日志固定字段：暂存导入包失败与清理失败只记 error_code，不回显异常原文", async () => {
    const root = await tempDir()
    const logs: string[] = []
    const zip = buildImportZip(newMemoryFiles())
    const result = await validateImport({
      root,
      userId: USER_ID,
      bytes: zip,
      now: COMMIT_NOW,
      deps: {
        log: (line) => logs.push(line),
        writeBytes: async () => {
          throw Object.assign(new Error("SECRET_WRITE_DETAIL"), { code: "ENOSPC" })
        },
        remove: async (path) => {
          if (path.includes("personal-memory-import")) {
            throw Object.assign(new Error("SECRET_REMOVE_DETAIL"), { code: "EACCES" })
          }
          await rm(path, { recursive: true, force: true })
        },
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("write_failed")
    expect(logs).toContain("[personal-memory] 暂存导入包失败 (error_code=ENOSPC)")
    expect(logs).toContain("[personal-memory] 清理失败的导入暂存文件失败 (error_code=EACCES)")
    expect(logs.every((line) => !line.includes("SECRET_"))).toBe(true)
  })

  test("故障注入：本次新建回滚根目录且恢复成功后，不留空回滚根目录", async () => {
    const root = await tempDir()
    const userId = "u_t015_rollback_root"
    const zip = buildImportZip(newMemoryFiles())
    const validated = await validateImport({ root, userId, bytes: zip, now: COMMIT_NOW })
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const result = await commitImport({
      root,
      userId,
      importId: validated.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        openFile: async () => {
          throw Object.assign(new Error("mock index write failure"), { code: "ENOSPC" })
        },
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("write_failed")
      if (result.code === "write_failed") expect(result.message).toBe("导入写入失败，已恢复原个人记忆目录")
    }
    const rollbackRootInfo = await stat(join(root, userId, ".openhive", "personal-memory-rollback")).catch(() => undefined)
    expect(rollbackRootInfo === undefined).toBe(true)
  })

  test("并发提交互斥：同一 importId 只成功一次、并发条目写不丢、无临时目录残留", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    let releasePause: (() => void) | undefined
    const pause = new Promise<void>((resolve) => {
      releasePause = resolve
    })
    let resolvePaused: (() => void) | undefined
    const paused = new Promise<void>((resolve) => {
      resolvePaused = resolve
    })
    let pausedStarted = false
    const commit1 = commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        rename: async (from, to) => {
          if (!pausedStarted && from === c.seeded.dir) {
            pausedStarted = true
            resolvePaused?.()
            await pause
          }
          await fsRename(from, to)
        },
      },
      audit: capture.audit,
    })
    await paused
    let secondEntered = false
    const commit2 = commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      deps: {
        writeBytes: async (path, data) => {
          secondEntered = true
          await writeFile(path, data)
        },
      },
      audit: capture.audit,
    })
    let entryEntered = false
    const entryPromise = createEntry(
      c.root,
      USER_ID,
      { kind: "preference", scope: "global", title: "并发新增", body: "并发写入正文" },
      {
        now: () => COMMIT_NOW,
        deps: {
          renameFile: async (from, to) => {
            entryEntered = true
            await fsRename(from, to)
          },
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(secondEntered).toBe(false)
    expect(entryEntered).toBe(false)
    releasePause?.()
    const [r1, r2, entry] = await Promise.all([commit1, commit2, entryPromise])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(false)
    if (!r2.ok && r2.code === "import_expired") {
      expect(r2.message).toBe("导入批次不存在或已过期，请重新上传导出包")
    } else {
      expect(r2.ok).toBe(false)
    }
    expect(entry.ok).toBe(true)
    if (entry.ok) {
      const entryFile = join(c.seeded.dir, "rules", `${entry.entry.id}.md`)
      expect(await readFile(entryFile, "utf8")).toContain("并发新增")
    }
    expect(await readFile(join(c.seeded.dir, "rules", `${RULE_ID}.md`), "utf8")).toContain("导入后的规则")
    const parsedIndex: unknown = JSON.parse(await readFile(join(c.seeded.dir, "_index.json"), "utf8"))
    const indexEntries =
      typeof parsedIndex === "object" && parsedIndex !== null && "entries" in parsedIndex
        ? (parsedIndex as { entries?: unknown }).entries
        : undefined
    const indexKeys = typeof indexEntries === "object" && indexEntries !== null ? Object.keys(indexEntries) : []
    expect(indexKeys.includes(RULE_ID)).toBe(true)
    if (entry.ok) expect(indexKeys.includes(entry.entry.id)).toBe(true)
    const parentListing = await readdir(dirname(c.seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(capture.events.length).toBe(1)
  })

  test("每次提交尝试的临时目录名唯一（同 importId 两次提交不复用目录）", async () => {
    const root = await tempDir()
    const seeded = await seedMemory(root, USER_ID)
    const zip = buildImportZip(newMemoryFiles())
    const fixedToken = () => "same"
    const oldTempPaths: string[] = []
    const newTempPaths: string[] = []
    for (let round = 0; round < 2; round++) {
      const validated = await validateImport({
        root,
        userId: USER_ID,
        bytes: zip,
        now: COMMIT_NOW,
        deps: { randomToken: fixedToken },
      })
      expect(validated.ok).toBe(true)
      if (!validated.ok) return
      expect(validated.importId).toBe("im_same00000000")
      const committed = await commitImport({
        root,
        userId: USER_ID,
        importId: validated.importId,
        confirm: true,
        now: COMMIT_NOW,
        deps: {
          randomToken: fixedToken,
          rename: async (from, to) => {
            if (from === seeded.dir && to.includes(".personal-memory-import")) oldTempPaths.push(to)
            if (to === seeded.dir && from.includes(".personal-memory-import")) newTempPaths.push(from)
            await fsRename(from, to)
          },
        },
      })
      expect(committed.ok).toBe(true)
    }
    expect(oldTempPaths.length).toBe(2)
    expect(newTempPaths.length).toBe(2)
    expect(oldTempPaths[0] === oldTempPaths[1]).toBe(false)
    expect(newTempPaths[0] === newTempPaths[1]).toBe(false)
  })

  test("提交前再次校验失败（暂存包被篡改）→ invalid_export、零改动、不写审计", async () => {
    const c = await prepareCommitCase()
    const capture = captureAudit()
    await writeFile(join(c.storeDir, `${c.importId}.zip`), new Uint8Array([1, 2, 3, 4]))
    const result = await commitImport({
      root: c.root,
      userId: USER_ID,
      importId: c.importId,
      confirm: true,
      now: COMMIT_NOW,
      audit: capture.audit,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("invalid_export")
      if (result.code === "invalid_export") {
        expect(result.errors.length > 0).toBe(true)
      }
    }
    expect(await snapshotTree(c.seeded.dir)).toEqual(c.beforeLive)
    expect(await snapshotTree(c.rollbackRoot)).toEqual(c.beforeRollback)
    const parentListing = await readdir(dirname(c.seeded.dir))
    expect(parentListing.some((name) => name.startsWith(".personal-memory-import"))).toBe(false)
    expect(capture.events.length).toBe(0)
  })
})
