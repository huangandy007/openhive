/**
 * 027 · 条目 Markdown + frontmatter 读写（C-STORAGE-2 / data-model §2.1）。
 *
 * YAML 子集：固定键序、空值写 `null`、时间一律 UTC ISO 8601 秒精度。
 * 解析失败返回结构化错误（不抛异常），由调用方决定跳过并记日志；
 * 写入前 `serializeEntry` 也会校验，绝不把非法 frontmatter 写到磁盘。
 */

import { SCENARIO_TAGS, isPersonalMemoryKind, isRuleKind, type PersonalMemoryKind } from "./constants"
import { isEntryId, isSafePathSegment } from "./paths"
import type {
  Confidence,
  Entry,
  EntrySource,
  EntrySourceType,
  EntryStatus,
  PersonalMemoryScope,
} from "./types"

/** 固定键序（data-model §2.1 表顺序；`disable_reason` 紧随 `review_at`，仅非空时写入）。 */
export const FRONTMATTER_KEY_ORDER = [
  "id",
  "kind",
  "scope",
  "status",
  "title",
  "source",
  "confidence",
  "confirmed_by",
  "confirmed_at",
  "created_at",
  "updated_at",
  "supersedes",
  "superseded_by",
  "review_at",
  "disable_reason",
] as const

const RESERVED_KEYS = new Set<string>(FRONTMATTER_KEY_ORDER)

const REQUIRED_KEYS = [
  "id",
  "kind",
  "scope",
  "status",
  "title",
  "source",
  "confidence",
  "confirmed_by",
  "confirmed_at",
  "created_at",
  "updated_at",
] as const

export const ENTRY_STATUSES = ["active", "disabled", "superseded", "archived"] as const
export const ENTRY_CONFIDENCES = ["CONFIRMED", "INFERRED"] as const
export const ENTRY_SOURCE_TYPES = ["manual", "conversation", "project"] as const

export type FrontmatterErrorCode =
  | "bad_frontmatter"
  | "invalid_id"
  | "invalid_kind"
  | "invalid_scope"
  | "invalid_status"
  | "invalid_confidence"
  | "invalid_source"
  | "invalid_time"
  | "title_too_long"
  | "body_too_long"
  | "bad_request"

export interface FrontmatterError {
  readonly code: FrontmatterErrorCode
  readonly message: string
  readonly field?: string
}

export type EntryParseResult =
  | { readonly ok: true; readonly value: Entry }
  | { readonly ok: false; readonly error: FrontmatterError }

export interface ParseEntryOptions {
  /** 文件名推导出的 id；提供时校验 frontmatter id 与文件名一致（C-STORAGE-2）。 */
  readonly expectedId?: string
}

function fail(code: FrontmatterErrorCode, message: string, field?: string): FrontmatterError {
  return field === undefined ? { code, message } : { code, message, field }
}

/** 按 Unicode 码点计数（data-model §2.1：「按 Unicode 字符数计」）。 */
export function charLength(value: string): number {
  return Array.from(value).length
}

export function entryTitleLimit(kind: PersonalMemoryKind): number {
  return isRuleKind(kind) ? 30 : 50
}

export function entryBodyLimit(kind: PersonalMemoryKind): number {
  return isRuleKind(kind) ? 150 : 2000
}

const UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return days[month - 1] ?? 0
}

function isValidDateTimeParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (month < 1 || month > 12) return false
  if (day < 1 || day > daysInMonth(year, month)) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  return true
}

/** 严格匹配 `YYYY-MM-DDTHH:mm:ssZ` 且日期真实存在（UTC）。 */
export function isUtcTimestamp(value: string): boolean {
  const match = UTC_TIMESTAMP.exec(value)
  if (!match) return false
  return isValidDateTimeParts(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
}

/** 序列化为 UTC ISO 8601 秒精度（`YYYY-MM-DDTHH:mm:ssZ`，丢弃毫秒）。 */
export function formatUtcTimestamp(value: Date | number | string = new Date()): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error("非法时间")
  return date.toISOString().replace(/\.\d{3}Z$/, "Z")
}

/** 接受 UTC 秒精度或带毫秒/时区偏移的 ISO 时间，规范为 UTC 秒精度；非法返回 null。 */
export function normalizeUtcTimestamp(value: string): string | null {
  if (typeof value !== "string") return null
  if (isUtcTimestamp(value)) return value
  const match = ISO_DATE_TIME.exec(value)
  if (match === null) return null
  if (
    !isValidDateTimeParts(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    )
  ) {
    return null
  }
  if (match[7] !== undefined && (Number(match[8]) > 23 || Number(match[9]) > 59)) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const formatted = formatUtcTimestamp(date)
  return isUtcTimestamp(formatted) ? formatted : null
}

export function isEntryStatus(value: string): value is EntryStatus {
  return (ENTRY_STATUSES as readonly string[]).includes(value)
}

export function isEntryConfidence(value: string): value is Confidence {
  return (ENTRY_CONFIDENCES as readonly string[]).includes(value)
}

export function isEntrySourceType(value: string): value is EntrySourceType {
  return (ENTRY_SOURCE_TYPES as readonly string[]).includes(value)
}

/** `global` / `scenario:<闭集标签>` / `project:<安全路径段>`（data-model §2.3）。 */
export function isValidScope(value: string): value is PersonalMemoryScope {
  if (value === "global") return true
  if (value.startsWith("scenario:")) {
    const tag = value.slice("scenario:".length)
    return (SCENARIO_TAGS as readonly string[]).includes(tag)
  }
  if (value.startsWith("project:")) {
    const projectId = value.slice("project:".length)
    return isSafePathSegment(projectId)
  }
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isValidSource(value: unknown): value is EntrySource {
  if (!isPlainObject(value)) return false
  const type = value.type
  const ref = value.ref
  if (typeof type !== "string" || !isEntrySourceType(type)) return false
  if (typeof ref !== "string") return false
  if (ref.trim().length === 0) return false
  if (/[\r\n]/.test(ref)) return false
  return true
}

function normalizeNullableTime(value: string | null): string | null {
  if (value === null) return null
  if (typeof value !== "string") return value
  return normalizeUtcTimestamp(value) ?? value
}

function normalizeTime(value: string): string {
  if (typeof value !== "string") return value
  return normalizeUtcTimestamp(value) ?? value
}

/** 规范化条目（标题/正文去首尾空白；可解析的时间规范为 UTC 秒精度）。不校验，校验见 `validateEntry`。 */
export function normalizeEntry(entry: Entry): Entry {
  const normalized: Entry = {
    id: entry.id,
    kind: entry.kind,
    scope: entry.scope,
    status: entry.status,
    title: typeof entry.title === "string" ? entry.title.trim() : entry.title,
    body: typeof entry.body === "string" ? entry.body.trim() : entry.body,
    source: entry.source,
    confidence: entry.confidence,
    confirmed_by: entry.confirmed_by,
    confirmed_at: normalizeNullableTime(entry.confirmed_at ?? null),
    created_at: normalizeTime(entry.created_at),
    updated_at: normalizeTime(entry.updated_at),
    supersedes: entry.supersedes ?? null,
    superseded_by: entry.superseded_by ?? null,
    review_at: normalizeNullableTime(entry.review_at ?? null),
  }
  if (entry.disable_reason !== undefined) {
    return { ...normalized, disable_reason: entry.disable_reason, ...(entry.extra !== undefined ? { extra: entry.extra } : {}) }
  }
  return entry.extra !== undefined ? { ...normalized, extra: entry.extra } : normalized
}

function validateExtra(extra: unknown): FrontmatterError | null {
  if (extra === undefined) return null
  if (!isPlainObject(extra)) return fail("bad_frontmatter", "额外键必须是对象", "extra")
  for (const [key, value] of Object.entries(extra)) {
    if (RESERVED_KEYS.has(key)) return fail("bad_frontmatter", `额外键不能覆盖保留字段：${key}`, key)
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      return fail("bad_frontmatter", `额外键名不合法：${key}`, key)
    }
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      if (typeof value === "number" && !Number.isFinite(value)) {
        return fail("bad_frontmatter", `额外键值不合法：${key}`, key)
      }
      continue
    }
    if (isPlainObject(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(childKey)) {
          return fail("bad_frontmatter", `额外键名不合法：${childKey}`, key)
        }
        const scalar =
          childValue === null ||
          typeof childValue === "string" ||
          typeof childValue === "boolean" ||
          (typeof childValue === "number" && Number.isFinite(childValue))
        if (!scalar) return fail("bad_frontmatter", `额外键值不合法：${key}.${childKey}`, key)
      }
      continue
    }
    return fail("bad_frontmatter", `额外键值不合法：${key}`, key)
  }
  return null
}

/**
 * 校验条目全部字段（写入与解析共用的一套规则，C-STORAGE-2 / C-STORAGE-5）。
 * 通过返回 `null`，否则返回第一个错误。
 */
export function validateEntry(entry: Entry | Record<string, unknown>): FrontmatterError | null {
  const raw: Record<string, unknown> = isPlainObject(entry) ? { ...entry } : {}

  for (const key of REQUIRED_KEYS) {
    if (!(key in raw) || raw[key] === undefined) {
      return fail("bad_frontmatter", `缺少必填字段：${key}`, key)
    }
  }

  if (typeof raw.id !== "string" || !isEntryId(raw.id)) {
    return fail("invalid_id", "条目编号不合法", "id")
  }
  if (typeof raw.kind !== "string" || !isPersonalMemoryKind(raw.kind)) {
    return fail("invalid_kind", "类别不在可选范围内", "kind")
  }
  const kind = raw.kind
  if (typeof raw.scope !== "string" || !isValidScope(raw.scope)) {
    return fail("invalid_scope", "适用范围不可用", "scope")
  }
  if (typeof raw.status !== "string" || !isEntryStatus(raw.status)) {
    return fail("invalid_status", "条目状态不合法", "status")
  }
  if (typeof raw.title !== "string") {
    return fail("bad_request", "标题和内容不能为空", "title")
  }
  if (/[\r\n]/.test(raw.title)) {
    return fail("bad_request", "标题不能包含换行", "title")
  }
  const title = raw.title.trim()
  if (title.length === 0) return fail("bad_request", "标题和内容不能为空", "title")
  if (charLength(title) > entryTitleLimit(kind)) {
    return fail("title_too_long", "标题过长，请精简", "title")
  }

  if (typeof raw.body !== "string") return fail("bad_request", "标题和内容不能为空", "body")
  const body = raw.body.trim()
  if (body.length === 0) return fail("bad_request", "标题和内容不能为空", "body")
  if (/^---(?:\r?\n|$)/.test(body)) {
    return fail("bad_frontmatter", "正文不能以 --- 开头", "body")
  }
  if (charLength(body) > entryBodyLimit(kind)) {
    return fail("body_too_long", "内容超出上限，请拆成多条，或改存项目 / 知识库文件指针", "body")
  }

  if (!isValidSource(raw.source)) return fail("invalid_source", "来源字段不合法", "source")

  if (typeof raw.confidence !== "string" || !isEntryConfidence(raw.confidence)) {
    return fail("invalid_confidence", "确认状态不合法", "confidence")
  }

  const confirmedBy = raw.confirmed_by
  if (
    confirmedBy !== null &&
    (typeof confirmedBy !== "string" || confirmedBy.trim().length === 0 || /[\r\n]/.test(confirmedBy))
  ) {
    return fail("bad_frontmatter", "确认人不合法", "confirmed_by")
  }

  const confirmedAt = raw.confirmed_at
  if (confirmedAt !== null) {
    if (typeof confirmedAt !== "string" || !isUtcTimestamp(confirmedAt)) {
      return fail("invalid_time", "确认时间为空或不是 UTC 时间", "confirmed_at")
    }
  }

  if (typeof raw.created_at !== "string" || !isUtcTimestamp(raw.created_at)) {
    return fail("invalid_time", "创建时间不是 UTC 时间", "created_at")
  }
  if (typeof raw.updated_at !== "string" || !isUtcTimestamp(raw.updated_at)) {
    return fail("invalid_time", "更新时间为空或不是 UTC 时间", "updated_at")
  }
  if (confirmedAt !== null) {
    if (Date.parse(confirmedAt) < Date.parse(raw.created_at)) {
      return fail("invalid_time", "确认时间不能早于创建时间", "confirmed_at")
    }
  }

  const supersedes = raw.supersedes ?? null
  if (supersedes !== null && (typeof supersedes !== "string" || !isEntryId(supersedes))) {
    return fail("invalid_id", "被替换条目编号不合法", "supersedes")
  }
  const supersededBy = raw.superseded_by ?? null
  if (supersededBy !== null && (typeof supersededBy !== "string" || !isEntryId(supersededBy))) {
    return fail("invalid_id", "替换条目编号不合法", "superseded_by")
  }

  const reviewAt = raw.review_at ?? null
  if (reviewAt !== null && (typeof reviewAt !== "string" || !isUtcTimestamp(reviewAt))) {
    return fail("invalid_time", "复核时间不是 UTC 时间", "review_at")
  }

  const disableReason = raw.disable_reason
  if (
    disableReason !== undefined &&
    disableReason !== null &&
    (typeof disableReason !== "string" || disableReason.trim().length === 0 || /[\r\n]/.test(disableReason))
  ) {
    return fail("bad_frontmatter", "停用原因不合法", "disable_reason")
  }

  const extraError = validateExtra(raw.extra)
  if (extraError) return extraError

  return null
}

function isPlainScalarSafe(value: string): boolean {
  if (value.length === 0) return false
  if (value !== value.trim()) return false
  if (/[\r\n\t]/.test(value)) return false
  if (value.includes(": ") || value.includes(" #")) return false
  if (/^[:#\-?,&*!|>'"%@`[\]{}]/.test(value)) return false
  if (/^(?:null|~|true|false|yes|no|on|off)$/i.test(value)) return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return false
  return true
}

function serializeScalar(value: string): string {
  return isPlainScalarSafe(value) ? value : JSON.stringify(value)
}

function serializeExtraValue(key: string, value: unknown, lines: string[], indent: string): void {
  if (value === null) {
    lines.push(`${indent}${key}: null`)
    return
  }
  if (typeof value === "string") {
    lines.push(`${indent}${key}: ${serializeScalar(value)}`)
    return
  }
  if (typeof value === "number" || typeof value === "boolean") {
    lines.push(`${indent}${key}: ${String(value)}`)
    return
  }
  if (isPlainObject(value)) {
    lines.push(`${indent}${key}:`)
    for (const [childKey, childValue] of Object.entries(value)) {
      serializeExtraValue(childKey, childValue, lines, `${indent}  `)
    }
  }
}

/**
 * 序列化完整条目文件（fixed key order + 空行 + 正文 + 末尾换行）。
 * 非法条目直接抛错（写入路径应先校验并拒绝，不落半条）。
 */
export function serializeEntry(entry: Entry): string {
  const normalized = normalizeEntry(entry)
  const error = validateEntry(normalized)
  if (error) throw new Error(`${error.code}: ${error.message}`)

  const lines: string[] = ["---"]
  lines.push(`id: ${serializeScalar(normalized.id)}`)
  lines.push(`kind: ${serializeScalar(normalized.kind)}`)
  lines.push(`scope: ${serializeScalar(normalized.scope)}`)
  lines.push(`status: ${serializeScalar(normalized.status)}`)
  lines.push(`title: ${serializeScalar(normalized.title)}`)
  lines.push("source:")
  lines.push(`  type: ${serializeScalar(normalized.source.type)}`)
  lines.push(`  ref: ${serializeScalar(normalized.source.ref)}`)
  lines.push(`confidence: ${serializeScalar(normalized.confidence)}`)
  lines.push(
    normalized.confirmed_by === null ? "confirmed_by: null" : `confirmed_by: ${serializeScalar(normalized.confirmed_by)}`,
  )
  lines.push(
    normalized.confirmed_at === null ? "confirmed_at: null" : `confirmed_at: ${serializeScalar(normalized.confirmed_at)}`,
  )
  lines.push(`created_at: ${serializeScalar(normalized.created_at)}`)
  lines.push(`updated_at: ${serializeScalar(normalized.updated_at)}`)
  lines.push(normalized.supersedes === null ? "supersedes: null" : `supersedes: ${serializeScalar(normalized.supersedes)}`)
  lines.push(
    normalized.superseded_by === null
      ? "superseded_by: null"
      : `superseded_by: ${serializeScalar(normalized.superseded_by)}`,
  )
  lines.push(normalized.review_at === null ? "review_at: null" : `review_at: ${serializeScalar(normalized.review_at)}`)
  if (normalized.disable_reason !== undefined && normalized.disable_reason !== null) {
    lines.push(`disable_reason: ${serializeScalar(normalized.disable_reason)}`)
  }
  if (normalized.extra !== undefined) {
    for (const [key, value] of Object.entries(normalized.extra)) {
      if (RESERVED_KEYS.has(key)) continue
      serializeExtraValue(key, value, lines, "")
    }
  }
  lines.push("---")
  lines.push("")
  lines.push(normalized.body)
  lines.push("")
  return lines.join("\n")
}

type ParseScalarResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false }

function parseScalar(raw: string): ParseScalarResult {
  const value = raw.trim()
  if (value === "" || value === "null" || value === "~") return { ok: true, value: null }
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) return { ok: false }
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed !== "string") return { ok: false }
      return { ok: true, value: parsed }
    } catch {
      return { ok: false }
    }
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) return { ok: false }
    return { ok: true, value: value.slice(1, -1).replace(/''/g, "'") }
  }
  const commentIndex = value.search(/\s#/)
  const plain = (commentIndex >= 0 ? value.slice(0, commentIndex) : value).trimEnd()
  if (plain === "") return { ok: true, value: null }
  if (plain === "true") return { ok: true, value: true }
  if (plain === "false") return { ok: true, value: false }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(plain)) return { ok: true, value: Number(plain) }
  return { ok: true, value: plain }
}

type FrontmatterMappingResult =
  | { readonly ok: true; readonly map: Record<string, unknown> }
  | { readonly ok: false; readonly error: FrontmatterError }

function parseFrontmatterMapping(lines: readonly string[]): FrontmatterMappingResult {
  const map: Record<string, unknown> = {}
  let activeNestedKey: string | undefined

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue
    if (line.startsWith("\t")) {
      return { ok: false, error: fail("bad_frontmatter", "frontmatter 缩进不合法") }
    }

    const nested = /^\s+/.test(line)
    if (nested) {
      if (activeNestedKey === undefined) {
        return { ok: false, error: fail("bad_frontmatter", "frontmatter 嵌套结构不合法") }
      }
      const body = line.trim()
      const colon = body.indexOf(":")
      if (colon <= 0) {
        return { ok: false, error: fail("bad_frontmatter", "frontmatter 嵌套键格式不合法") }
      }
      const key = body.slice(0, colon).trim()
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
        return { ok: false, error: fail("bad_frontmatter", `frontmatter 键名不合法：${key}`) }
      }
      const parsed = parseScalar(body.slice(colon + 1))
      if (!parsed.ok) {
        return { ok: false, error: fail("bad_frontmatter", `frontmatter 值不合法：${key}`, key) }
      }
      const current = map[activeNestedKey]
      const target = current === null ? {} : current
      if (!isPlainObject(target)) {
        return {
          ok: false,
          error: fail("bad_frontmatter", `frontmatter 字段不是嵌套对象：${activeNestedKey}`, activeNestedKey),
        }
      }
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        return { ok: false, error: fail("bad_frontmatter", `frontmatter 键重复：${key}`, key) }
      }
      target[key] = parsed.value
      map[activeNestedKey] = target
      continue
    }

    const colon = line.indexOf(":")
    if (colon <= 0) {
      return { ok: false, error: fail("bad_frontmatter", "frontmatter 行格式不合法") }
    }
    const key = line.slice(0, colon).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      return { ok: false, error: fail("bad_frontmatter", `frontmatter 键名不合法：${key}`) }
    }
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return { ok: false, error: fail("bad_frontmatter", `frontmatter 键重复：${key}`, key) }
    }
    const rawValue = line.slice(colon + 1)
    if (rawValue.trim() === "") {
      map[key] = null
      activeNestedKey = key
      continue
    }
    const parsed = parseScalar(rawValue)
    if (!parsed.ok) {
      return { ok: false, error: fail("bad_frontmatter", `frontmatter 值不合法：${key}`, key) }
    }
    map[key] = parsed.value
    activeNestedKey = undefined
  }

  return { ok: true, map }
}

/**
 * 解析完整条目文件。失败返回 `{ ok: false, error }`（结构化错误，不抛）。
 * 校验：必填字段、闭集枚举、时间格式、长度上限、id 与文件名一致（提供 `expectedId` 时）、
 * 正文内嵌 frontmatter。
 */
export function parseEntry(text: string, options: ParseEntryOptions = {}): EntryParseResult {
  if (typeof text !== "string") return { ok: false, error: fail("bad_frontmatter", "条目内容不是文本") }
  const normalizedText = text.startsWith("﻿") ? text.slice(1) : text
  const lines = normalizedText.split(/\r?\n/)
  if (lines[0].trimEnd() !== "---") {
    return { ok: false, error: fail("bad_frontmatter", "条目缺少 frontmatter 起始分隔线") }
  }
  let closingIndex = -1
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].trimEnd() === "---") {
      closingIndex = index
      break
    }
  }
  if (closingIndex < 0) {
    return { ok: false, error: fail("bad_frontmatter", "条目缺少 frontmatter 结束分隔线") }
  }

  const mappingResult = parseFrontmatterMapping(lines.slice(1, closingIndex))
  if (!mappingResult.ok) return { ok: false, error: mappingResult.error }
  const mapping = mappingResult.map

  const body = lines.slice(closingIndex + 1).join("\n").trim()
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(mapping)) {
    if (!RESERVED_KEYS.has(key)) extra[key] = value
  }

  const candidate: Record<string, unknown> = {
    id: mapping.id,
    kind: mapping.kind,
    scope: mapping.scope,
    status: mapping.status,
    title: mapping.title,
    body,
    source: mapping.source,
    confidence: mapping.confidence,
    confirmed_by: mapping.confirmed_by,
    confirmed_at: mapping.confirmed_at,
    created_at: mapping.created_at,
    updated_at: mapping.updated_at,
    supersedes: mapping.supersedes ?? null,
    superseded_by: mapping.superseded_by ?? null,
    review_at: mapping.review_at ?? null,
    ...(mapping.disable_reason !== undefined && mapping.disable_reason !== null
      ? { disable_reason: mapping.disable_reason }
      : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  }

  const error = validateEntry(candidate)
  if (error) return { ok: false, error }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 已由 validateEntry 逐字段校验
  const entry = candidate as unknown as Entry

  if (options.expectedId !== undefined && entry.id !== options.expectedId) {
    return {
      ok: false,
      error: fail("invalid_id", "条目编号与文件名不一致", "id"),
    }
  }

  return { ok: true, value: normalizeEntry(entry) }
}
