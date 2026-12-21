/**
 * T015 导出/导入测试夹具：
 * - 独立于生产实现的 ZIP 读写器（仅用于测试：校验生产导出件、构造恶意/越界导出包）。
 * - 样例条目/提议/冲突与种子目录写入。
 */

import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { serializeEntry } from "../../src/personal-memory/frontmatter"
import type { Conflict, Entry, Proposal } from "../../src/personal-memory/types"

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

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

export interface ZipFixtureEntry {
  readonly name: string
  readonly data: Uint8Array | string
  readonly method?: number
  readonly flags?: number
  readonly localFlags?: number
  readonly externalAttrs?: number
  readonly declaredUncompressed?: number
  readonly declaredCrc?: number
  readonly localName?: string
}

/**
 * 测试用 ZIP 写入器（独立实现，不经过生产代码）。
 * 默认 store（method 0），可按条目指定 method/flags/externalAttrs 构造恶意包。
 */
export function makeZip(entries: readonly ZipFixtureEntry[]): Uint8Array {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const raw = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data)
    const method = entry.method ?? 0
    const payload = method === 8 ? deflateRawSync(raw) : raw
    const name = Buffer.from(entry.name, "utf8")
    const localName = entry.localName !== undefined ? Buffer.from(entry.localName, "utf8") : name
    const flags = 0x0800 | (entry.flags ?? 0)
    const localFlags = 0x0800 | (entry.localFlags ?? entry.flags ?? 0)
    const crc = entry.declaredCrc ?? crc32(raw)
    const uncompressed = entry.declaredUncompressed ?? raw.length

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(localFlags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc >>> 0, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(uncompressed >>> 0, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, localName, payload)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc >>> 0, 16)
    cd.writeUInt32LE(payload.length, 20)
    cd.writeUInt32LE(uncompressed >>> 0, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(entry.externalAttrs ?? 0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)

    offset += local.length + localName.length + payload.length
  }
  const cdBuffer = Buffer.concat(central)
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

export interface ParsedZipEntry {
  readonly name: string
  readonly data: Uint8Array
  readonly method: number
}

/** 测试用独立 ZIP 解析器：读中央目录、核对本地头/CRC/大小，返回条目（名称 → 字节）。 */
export function readZipIndependently(bytes: Uint8Array): Map<string, ParsedZipEntry> {
  const buffer = Buffer.from(bytes)
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 22 - 65535); index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new Error("未找到 EOCD")
  const total = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  const result = new Map<string, ParsedZipEntry>()
  let cursor = cdOffset
  for (let index = 0; index < total; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("中央目录签名错误")
    const flags = buffer.readUInt16LE(cursor + 8)
    if ((flags & 0x0800) === 0) throw new Error("缺少 UTF-8 标记")
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8")
    cursor += 46 + nameLength + extraLength + commentLength

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("本地文件头签名错误")
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const localName = buffer
      .subarray(localOffset + 30, localOffset + 30 + localNameLength)
      .toString("utf8")
    if (localName !== name) throw new Error("本地头文件名与中央目录不一致")
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const payload = buffer.subarray(dataStart, dataStart + compressedSize)
    const data = method === 8 ? inflateRawSync(payload) : method === 0 ? payload : null
    if (data === null) throw new Error(`不支持的压缩方式：${method}`)
    if (data.length !== uncompressedSize) throw new Error("解压大小与声明不一致")
    if (crc32(data) !== crc) throw new Error("CRC 校验失败")
    result.set(name, { name, data: new Uint8Array(data), method })
  }
  return result
}

export const RULE_ID = "pm_a1b2c3d4e5f6"
export const MEMORY_ID = "pm_b1c2d3e4f5a6"
export const ARCHIVED_ID = "pm_c1d2e3f4a5b6"
export const PROPOSAL_ID = "pr_a1b2c3d4e5f6"
export const CONFLICT_ID = "cf_a1b2c3d4e5f6"

export function sampleEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: RULE_ID,
    kind: "iron_rule",
    scope: "global",
    status: "active",
    title: "先核实再下结论",
    body: "涉及具体事实先核实来源。",
    source: { type: "manual", ref: "manual" },
    confidence: "CONFIRMED",
    confirmed_by: "u_fixture",
    confirmed_at: "2026-12-20T09:00:00Z",
    created_at: "2026-12-20T09:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

export function sampleProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: PROPOSAL_ID,
    fingerprint: "a".repeat(64),
    action: "create",
    kind: "preference",
    kind_reason: "用户明确偏好",
    scope: "global",
    title: "回答使用中文",
    body: "回答统一使用中文。",
    source: { type: "conversation", ref: "ses_fixture" },
    confidence: "CONFIRMED",
    applicable_when: "始终适用",
    not_applicable_when: "无",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    created_at: "2026-12-20T09:10:00Z",
    state: "pending",
    decided_at: null,
    decided_by: null,
    message_id: null,
    session_id: null,
    project_id: null,
    pre_approved: false,
    ...overrides,
  }
}

export function sampleConflict(overrides: Partial<Conflict> = {}): Conflict {
  return {
    id: CONFLICT_ID,
    proposal_id: PROPOSAL_ID,
    target_entry_id: RULE_ID,
    kind: "iron_rule",
    scope: "global",
    title_new: "新标题",
    body_new_snapshot: "新正文快照",
    title_old_snapshot: "旧标题",
    body_old_snapshot: "旧正文快照",
    old_confirmed_at: "2026-12-19T09:00:00Z",
    old_usage_count: 0,
    state: "open",
    resolution: null,
    created_at: "2026-12-20T09:20:00Z",
    ...overrides,
  }
}

export interface SeedResult {
  readonly dir: string
  readonly relativeFiles: Map<string, Uint8Array>
  readonly counts: {
    entries: number
    rules: number
    memories: number
    pending: number
    archived: number
    conflicts: number
    promotions: number
  }
}

/** 在真实临时目录里写入一份完整样例个人记忆目录（供导出/导入测试使用）。 */
export async function seedMemory(root: string, userId: string): Promise<SeedResult> {
  const dir = join(root, userId, ".openhive", "personal-memory")
  const files = new Map<string, string | Uint8Array>()
  files.set("使用说明.md", "# 个人记忆\n\n这里是你自己的记忆目录。\n")
  files.set("AGENTS.md", "# 个人记忆使用约定\n\n只记录长期有效的信息。\n")
  files.set(
    `rules/${RULE_ID}.md`,
    serializeEntry(sampleEntry()),
  )
  files.set(
    `memory/experiences/${MEMORY_ID}.md`,
    serializeEntry(
      sampleEntry({
        id: MEMORY_ID,
        kind: "experience",
        scope: "scenario:shared",
        title: "查账先看流水",
        body: "先按时间排序，再核对大额支出。",
        source: { type: "conversation", ref: "ses_fixture_2" },
        updated_at: "2026-12-20T10:05:00Z",
      }),
    ),
  )
  files.set(
    `_archive/methods/${ARCHIVED_ID}.md`,
    serializeEntry(
      sampleEntry({
        id: ARCHIVED_ID,
        kind: "method",
        scope: "project:p1",
        status: "archived",
        title: "归档方法",
        body: "归档正文。",
        updated_at: "2026-12-18T08:00:00Z",
      }),
    ),
  )
  files.set(`_inbox/${PROPOSAL_ID}.json`, `${JSON.stringify(sampleProposal(), null, 2)}\n`)
  files.set("_conflicts.json", `${JSON.stringify({ version: 1, conflicts: [sampleConflict()] }, null, 2)}\n`)
  files.set(
    "_promotions.json",
    `${JSON.stringify({ version: 1, promotions: [{ id: "promo_fixture", state: "draft" }] }, null, 2)}\n`,
  )
  files.set(
    "_index.json",
    `${JSON.stringify(
      {
        version: 7,
        generated_at: "2026-12-20T10:00:00Z",
        entries: {},
        stats: {},
        usage: {
          rules_chars: 0,
          rules_count: 0,
          rules_budget_chars: 1500,
          rules_budget_count: 30,
          rules_truncated_count: 0,
        },
      },
      null,
      2,
    )}\n`,
  )
  // 白名单外的文件不应被导出；同级回滚点也不应进入导出件。
  files.set("notes.txt", "不应导出")

  const relativeFiles = new Map<string, Uint8Array>()
  for (const [relative, content] of files) {
    const absolute = join(dir, ...relative.split("/"))
    await mkdir(dirname(absolute), { recursive: true })
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content)
    await writeFile(absolute, bytes)
    relativeFiles.set(relative, new Uint8Array(bytes))
  }
  const rollbackFile = join(root, userId, ".openhive", "personal-memory-rollback", "20261220-100000", "使用说明.md")
  await mkdir(dirname(rollbackFile), { recursive: true })
  await writeFile(rollbackFile, "回滚点内容")

  return {
    dir,
    relativeFiles,
    counts: {
      entries: 2,
      rules: 1,
      memories: 1,
      pending: 1,
      archived: 1,
      conflicts: 1,
      promotions: 1,
    },
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}
