/**
 * 027 · 提议文件存储与内容校验（data-model §3，C-TOOL-3）。
 *
 * - 提议真相是 `_inbox/<pr_xxx>.json`；本模块只负责 JSON 形状校验、字段内容校验、
 *   规范化 fingerprint 与原子读写，不做状态迁移与动作执行（见 proposals.ts/actions.ts）。
 * - 内容校验复用 `frontmatter.ts` 的 `validateEntry`（字段闭集、长度、作用域、来源单一出处）。
 * - fingerprint = sha256(规范化 kind + scope + 归一化标题 + 归一化正文)：
 *   空白折叠为单空格、去首尾空白、Unicode NFC。
 */

import { createHash } from "node:crypto"
import {
  isPersonalMemoryKind,
  type PersonalMemoryKind,
} from "./constants"
import {
  isEntryConfidence,
  isUtcTimestamp,
  isValidScope,
  normalizeEntry,
  validateEntry,
  type FrontmatterErrorCode,
} from "./frontmatter"
import { isEntryId, isProposalId, personalMemoryPaths, proposalPath } from "./paths"
import {
  atomicWriteFile,
  errorCodeOf,
  resolveStorageDeps,
  type LogFn,
  type StorageDeps,
} from "./storage"
import type {
  CheckResult,
  Confidence,
  Entry,
  PersonalMemoryScope,
  Proposal,
  ProposalAction,
  ProposalSource,
  ProposalState,
  UsageSummary,
} from "./types"

export const PROPOSAL_ACTIONS = ["create", "corroborate", "refine", "correct"] as const
export const PROPOSAL_STATES = ["pending", "confirmed", "rejected", "deferred"] as const
export const DEDUPE_MESSAGE = "已有相同的提议"
export const NON_FACT_BLOCKED_MESSAGE =
  "这条内容涉及具体事实信息，不能存为跨项目记忆。可改写为不含事实的方法或偏好后再试，或在项目知识库中记录。"

export type DomainErrorCode =
  | FrontmatterErrorCode
  | "non_fact_blocked"
  | "conflict"
  | "not_found"
  | "invalid_state"
  | "no_project_context"
  | "rules_budget_exceeded"
  | "protected_entry"
  | "confirm_required"
  | "read_failed"
  | "write_failed"
  | "cancelled"

export interface DomainFailure {
  readonly ok: false
  readonly code: DomainErrorCode
  readonly message: string
  readonly field?: string
  readonly current_updated_at?: string | null
  readonly usage?: UsageSummary
}

export function domainFailure(
  code: DomainErrorCode,
  message: string,
  extra: Partial<DomainFailure> = {},
): DomainFailure {
  return { ok: false, code, message, ...extra }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isProposalAction(value: string): value is ProposalAction {
  return (PROPOSAL_ACTIONS as readonly string[]).includes(value)
}

export function isProposalState(value: string): value is ProposalState {
  return (PROPOSAL_STATES as readonly string[]).includes(value)
}

function normalizeFingerprintText(value: string): string {
  return value.normalize("NFC").replace(/\s+/g, " ").trim()
}

/** 规范化字段 fingerprint（data-model §3）：同字段空白差异指纹相同，内容不同则不同。 */
export function computeProposalFingerprint(input: {
  readonly kind: string
  readonly scope: string
  readonly title: string
  readonly body: string
}): string {
  const payload = JSON.stringify([
    input.kind.normalize("NFC").trim(),
    input.scope.normalize("NFC").trim(),
    normalizeFingerprintText(input.title),
    normalizeFingerprintText(input.body),
  ])
  return createHash("sha256").update(payload, "utf8").digest("hex")
}

export function validateProposalSource(value: unknown): value is ProposalSource {
  if (!isPlainRecord(value)) return false
  const type = value.type
  const ref = value.ref
  if (type !== "conversation" && type !== "project") return false
  if (typeof ref !== "string") return false
  if (ref.trim().length === 0) return false
  if (/[\r\n]/.test(ref)) return false
  return true
}

export function normalizeCheckResult(value: unknown): CheckResult | null {
  if (!isPlainRecord(value)) return null
  const nonFact = value.nonFact
  if (nonFact !== "pass" && nonFact !== "blocked") return null
  const hits = value.deterministicHits
  let deterministicHits: string[] = []
  if (hits !== undefined) {
    if (!Array.isArray(hits)) return null
    for (const item of hits) {
      if (typeof item !== "string") return null
      deterministicHits.push(item)
    }
  }
  const normalized: {
    nonFact: "pass" | "blocked"
    deterministicHits: string[]
    modelFact?: boolean
    threeQuestions?: { notFact: boolean; notStated: boolean; longLived: boolean }
    reason?: string
  } = { nonFact, deterministicHits }
  if (value.modelFact !== undefined) {
    if (typeof value.modelFact !== "boolean") return null
    normalized.modelFact = value.modelFact
  }
  if (value.threeQuestions !== undefined) {
    const q = value.threeQuestions
    if (
      !isPlainRecord(q) ||
      typeof q.notFact !== "boolean" ||
      typeof q.notStated !== "boolean" ||
      typeof q.longLived !== "boolean"
    ) {
      return null
    }
    normalized.threeQuestions = {
      notFact: q.notFact,
      notStated: q.notStated,
      longLived: q.longLived,
    }
  }
  if (value.reason !== undefined) {
    if (typeof value.reason !== "string") return null
    normalized.reason = value.reason
  }
  return normalized
}

export interface ProposalContentInput {
  readonly kind: unknown
  readonly scope: unknown
  readonly title: unknown
  readonly body: unknown
  readonly source: ProposalSource
  readonly confidence: Confidence
}

export type ProposalContentResult =
  | {
      readonly ok: true
      readonly kind: PersonalMemoryKind
      readonly scope: PersonalMemoryScope
      readonly title: string
      readonly body: string
    }
  | DomainFailure

/**
 * 提议可落盘内容校验：复用 validateEntry（kind 闭集 / scope / 标题与正文长度、空值、换行），
 * 额外要求提议来源只能是 conversation / project（不接受 manual），置信度必须是 CONFIRMED/INFERRED。
 */
export function validateProposalContent(input: ProposalContentInput): ProposalContentResult {
  if (!validateProposalSource(input.source)) {
    return domainFailure("invalid_source", "来源字段不合法", { field: "source" })
  }
  if (typeof input.confidence !== "string" || !isEntryConfidence(input.confidence)) {
    return domainFailure("invalid_confidence", "确认状态不合法", { field: "confidence" })
  }
  const raw = {
    id: "pm_000000000000",
    kind: input.kind,
    scope: input.scope,
    status: "active",
    title: input.title,
    body: input.body,
    source: { type: input.source.type, ref: input.source.ref },
    confidence: input.confidence,
    confirmed_by: "validation",
    confirmed_at: "2026-01-01T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    supersedes: null,
    superseded_by: null,
    review_at: null,
  }
  const error = validateEntry(raw)
  if (error !== null) {
    return domainFailure(error.code, error.message, error.field !== undefined ? { field: error.field } : {})
  }
  const { kind, scope, title, body } = input
  if (
    typeof kind !== "string" ||
    !isPersonalMemoryKind(kind) ||
    typeof scope !== "string" ||
    !isValidScope(scope) ||
    typeof title !== "string" ||
    typeof body !== "string"
  ) {
    return domainFailure("bad_request", "提议内容不合法")
  }
  const dummy: Entry = normalizeEntry({
    id: "pm_000000000000",
    kind,
    scope,
    status: "active",
    title,
    body,
    source: { type: input.source.type, ref: input.source.ref },
    confidence: input.confidence,
    confirmed_by: "validation",
    confirmed_at: "2026-01-01T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    supersedes: null,
    superseded_by: null,
    review_at: null,
  })
  return {
    ok: true,
    kind: dummy.kind,
    scope: dummy.scope,
    title: dummy.title,
    body: dummy.body,
  }
}

/** 提议文件形状单一出处（供读取与导入校验共用）。 */
export function isValidProposalRecord(value: unknown): value is Proposal {
  return isValidProposalShape(value)
}

function isValidProposalShape(value: unknown): value is Proposal {
  if (!isPlainRecord(value)) return false
  if (typeof value.id !== "string" || !isProposalId(value.id)) return false
  if (typeof value.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(value.fingerprint)) return false
  if (typeof value.action !== "string" || !isProposalAction(value.action)) return false
  if (typeof value.kind !== "string" || !isPersonalMemoryKind(value.kind)) return false
  if (typeof value.kind_reason !== "string") return false
  if (typeof value.scope !== "string" || !isValidScope(value.scope)) return false
  if (typeof value.title !== "string" || typeof value.body !== "string") return false
  if (!validateProposalSource(value.source)) return false
  if (typeof value.confidence !== "string" || !isEntryConfidence(value.confidence)) return false
  if (typeof value.applicable_when !== "string" || typeof value.not_applicable_when !== "string") {
    return false
  }
  if (value.target_entry_id !== null && (typeof value.target_entry_id !== "string" || !isEntryId(value.target_entry_id))) {
    return false
  }
  if (normalizeCheckResult(value.check_result) === null) return false
  if (typeof value.created_at !== "string" || !isUtcTimestamp(value.created_at)) return false
  if (typeof value.state !== "string" || !isProposalState(value.state)) return false
  if (value.decided_at !== null && (typeof value.decided_at !== "string" || !isUtcTimestamp(value.decided_at))) {
    return false
  }
  if (value.decided_by !== null && typeof value.decided_by !== "string") return false
  if (value.message_id !== null && typeof value.message_id !== "string") return false
  if (value.session_id !== null && typeof value.session_id !== "string") return false
  if (value.project_id !== null && typeof value.project_id !== "string") return false
  if (typeof value.pre_approved !== "boolean") return false
  return true
}

export type ReadProposalResult =
  | { readonly ok: true; readonly proposal: Proposal }
  | { readonly ok: false; readonly code: "not_found" | "read_failed"; readonly message: string }

export interface ProposalStoreOptions {
  readonly deps?: StorageDeps
  readonly log?: LogFn
}

export async function readProposalRecord(
  root: string,
  userId: string,
  proposalId: string,
  options: ProposalStoreOptions = {},
): Promise<ReadProposalResult> {
  if (!isProposalId(proposalId)) {
    return { ok: false, code: "not_found", message: "未找到这条提议" }
  }
  const d = resolveStorageDeps(options.deps)
  const path = proposalPath(root, userId, proposalId)
  let text: string
  try {
    text = await d.readText(path)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") {
      return { ok: false, code: "not_found", message: "未找到这条提议" }
    }
    return { ok: false, code: "read_failed", message: "读取提议失败，请稍后再试" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: "read_failed", message: "提议文件损坏" }
  }
  if (!isValidProposalShape(parsed) || parsed.id !== proposalId) {
    return { ok: false, code: "read_failed", message: "提议文件损坏" }
  }
  const normalizedCheck = normalizeCheckResult(parsed.check_result)
  if (normalizedCheck === null) {
    return { ok: false, code: "read_failed", message: "提议文件损坏" }
  }
  return { ok: true, proposal: { ...parsed, check_result: normalizedCheck } }
}

export type WriteProposalResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string }

export async function writeProposalRecord(
  root: string,
  userId: string,
  proposal: Proposal,
  options: ProposalStoreOptions = {},
): Promise<WriteProposalResult> {
  if (!isProposalId(proposal.id)) {
    return { ok: false, code: "write_failed", message: "提议编号不合法" }
  }
  const written = await atomicWriteFile(
    proposalPath(root, userId, proposal.id),
    `${JSON.stringify(proposal, null, 2)}\n`,
    options.deps,
  )
  if (!written.ok) return { ok: false, code: "write_failed", message: written.message }
  return { ok: true, path: written.path }
}

export interface ProposalListFailure {
  readonly ok: false
  readonly code: "read_failed"
  readonly message: string
}

export type ListProposalsResult =
  | {
      readonly ok: true
      readonly proposals: Proposal[]
      readonly skipped: number
    }
  | ProposalListFailure

export async function listProposalRecords(
  root: string,
  userId: string,
  options: ProposalStoreOptions = {},
): Promise<ListProposalsResult> {
  const d = resolveStorageDeps(options.deps)
  const log = options.log ?? d.log
  const paths = personalMemoryPaths(root, userId)
  let children: Awaited<ReturnType<typeof d.readDir>>
  try {
    children = await d.readDir(paths.inbox)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === "ENOENT") return { ok: true, proposals: [], skipped: 0 }
    return { ok: false, code: "read_failed", message: "读取待确认区失败，请稍后再试" }
  }
  const ids: string[] = []
  for (const child of children) {
    if (!child.isFile()) continue
    if (!child.name.endsWith(".json")) continue
    const id = child.name.slice(0, -".json".length)
    if (isProposalId(id)) ids.push(id)
  }
  ids.sort()
  const proposals: Proposal[] = []
  let skipped = 0
  for (const id of ids) {
    const read = await readProposalRecord(root, userId, id, options)
    if (read.ok) {
      proposals.push(read.proposal)
      continue
    }
    if (read.code === "read_failed") {
      skipped += 1
      log(`[personal-memory] 提议文件损坏，已跳过：_inbox/${id}.json`)
    }
  }
  return { ok: true, proposals, skipped }
}
