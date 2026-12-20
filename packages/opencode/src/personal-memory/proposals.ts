/**
 * 027 · 待确认提议状态机（FR-014 / FR-016 / FR-017 / FR-018 / FR-020，C-TOOL-3 / C-API-3）。
 *
 * - 提议落盘于 `_inbox/<pr_xxx>.json`；`pending` 可确认/改一改/只留本项目/不要/延后；
 *   `deferred` 可在待确认区再次确认；`confirmed` / `rejected` 为终态（`rejected` 幂等重试不再累加）。
 * - 确认执行四动作（委托 actions.ts）；CORRECT 只建冲突记录并返回 `state:"pending"` + `conflict_id`。
 * - 首次「记住」说明由 `_inbox/` 中确认前是否存在 `state=confirmed` 推导（无单独用户级标记）。
 * - `rejectStreak` 只对 `pre_approved=false`（AI 主动提议）的「不要」+1；
 *   幂等重试与冲突选「保留旧的」不累加。
 * - 多文件写入（提议 + 条目 + 索引/冲突）用 `FileJournal` 快照回滚，失败逐字节还原。
 */

import {
  buildConfirmAuditEvent,
  buildProposeAuditEvent,
  buildRejectAuditEvent,
  recordPersonalMemoryAudit,
  type PersonalMemoryAuditEvent,
  type PersonalMemoryAuditOptions,
} from "./audit-adapter"
import { applyProposalAction, type ActionServiceOptions } from "./actions"
import type { PersonalMemoryConfig } from "./constants"
import { isEntryConfidence, isValidScope } from "./frontmatter"
import { isEntryId, isProposalId, isSafePathSegment } from "./paths"
import {
  computeProposalFingerprint,
  DEDUPE_MESSAGE,
  domainFailure,
  isPlainRecord,
  isProposalAction,
  listProposalRecords,
  normalizeCheckResult,
  readProposalRecord,
  validateProposalContent,
  validateProposalSource,
  writeProposalRecord,
  type DomainFailure,
  type ReadProposalResult,
} from "./proposal-store"
import { personalMemoryPaths, proposalPath } from "./paths"
import { resolveStorageDeps, type LogFn, type StorageDeps } from "./storage"
import {
  entryPathsForId,
  errorMessageOf,
  FileJournal,
  generateId,
  timestampOfNow,
  withProposalMutationLock,
} from "./transaction"
import type { Proposal, ProposalAction, ProposalState } from "./types"

export { computeProposalFingerprint } from "./proposal-store"

export const ONE_TIME_NOTE =
  "以后每个项目里的会话都会按这条来；可在头像菜单 → 我的记忆里改或停用"

export interface ProposalServiceOptions {
  readonly now?: () => Date
  readonly deps?: StorageDeps
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
  readonly audit?: PersonalMemoryAuditOptions
  readonly decidedBy?: string
  readonly newEntryId?: string
  readonly newConflictId?: string
  readonly origin?: "user" | "system"
}

export interface CreateProposalInput {
  readonly id?: unknown
  readonly action?: unknown
  readonly kind?: unknown
  readonly kind_reason?: unknown
  readonly scope?: unknown
  readonly title?: unknown
  readonly body?: unknown
  readonly source?: unknown
  readonly confidence?: unknown
  readonly applicable_when?: unknown
  readonly not_applicable_when?: unknown
  readonly target_entry_id?: unknown
  readonly check_result?: unknown
  readonly project_id?: unknown
  readonly pre_approved?: unknown
  readonly message_id?: unknown
  readonly session_id?: unknown
}

export interface CreateProposalSuccess {
  readonly ok: true
  readonly deduped: false
  readonly proposal_id: string
  readonly state: "pending"
  readonly proposal: Proposal
}

export interface CreateProposalDeduped {
  readonly ok: true
  readonly deduped: true
  readonly proposal_id: string
  readonly state: ProposalState
  readonly message: string
}

export type CreateProposalResult = CreateProposalSuccess | CreateProposalDeduped | DomainFailure

export interface ProposalEdits {
  readonly title?: unknown
  readonly body?: unknown
  readonly kind?: unknown
  readonly scope?: unknown
}

export interface ConfirmProposalInput {
  readonly edits?: unknown
}

export interface KeepProposalInProjectInput extends ConfirmProposalInput {
  readonly projectId?: string | null
}

export interface ConfirmProposalSuccess {
  readonly ok: true
  readonly state: "confirmed"
  readonly proposal_id: string
  readonly entry_id: string
  readonly target_entry_id: string | null
  readonly one_time_note?: string
  readonly index_stale: boolean
  readonly warning?: string
}

export interface ConfirmProposalConflictPending {
  readonly ok: true
  readonly state: "pending"
  readonly proposal_id: string
  readonly conflict_id: string
  readonly target_entry_id: string
}

export type ConfirmProposalResult =
  | ConfirmProposalSuccess
  | ConfirmProposalConflictPending
  | DomainFailure

export interface RejectProposalSuccess {
  readonly ok: true
  readonly state: "rejected"
  readonly proposal_id: string
  readonly rejectStreakIncremented: boolean
}

export type RejectProposalResult = RejectProposalSuccess | DomainFailure

export interface DeferProposalSuccess {
  readonly ok: true
  readonly state: "deferred"
  readonly proposal_id: string
}

export type DeferProposalResult = DeferProposalSuccess | DomainFailure

export type ListProposalsResult =
  | { readonly ok: true; readonly proposals: Proposal[]; readonly skipped: number }
  | DomainFailure

export type ReadProposalResultPublic = ReadProposalResult

function timestampOf(options: ProposalServiceOptions): string {
  return timestampOfNow(options.now)
}

function decidedByOf(options: ProposalServiceOptions): string | null {
  if (options.decidedBy !== undefined && options.decidedBy.trim().length > 0) {
    return options.decidedBy
  }
  const actorId = options.audit?.actor.actorId
  if (actorId !== undefined && actorId.trim().length > 0) return actorId
  return null
}

function storeOptionsFrom(options: ProposalServiceOptions) {
  return {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
}

function actionOptionsFrom(
  options: ProposalServiceOptions,
  extra: { readonly newEntryId?: string } = {},
): ActionServiceOptions {
  return {
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.audit !== undefined ? { audit: options.audit } : {}),
    ...(options.decidedBy !== undefined ? { decidedBy: options.decidedBy } : {}),
    ...(options.newConflictId !== undefined ? { newConflictId: options.newConflictId } : {}),
    ...(extra.newEntryId !== undefined ? { newEntryId: extra.newEntryId } : {}),
    ...(options.origin !== undefined ? { origin: options.origin } : { origin: "user" as const }),
  }
}

function auditBaseOf(options: ProposalServiceOptions): {
  actor: PersonalMemoryAuditOptions["actor"]
  occurredAt?: number
} | null {
  const audit = options.audit
  if (audit === undefined) return null
  const occurredAt =
    audit.occurredAt ??
    (options.now !== undefined ? Math.floor(options.now().getTime() / 1000) : undefined)
  return {
    actor: audit.actor,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  }
}

async function emitAudit(
  options: ProposalServiceOptions,
  build: (base: {
    actor: PersonalMemoryAuditOptions["actor"]
    occurredAt?: number
  }) => PersonalMemoryAuditEvent,
): Promise<void> {
  const audit = options.audit
  const base = auditBaseOf(options)
  if (audit === undefined || base === null) return
  try {
    const event = build(base)
    await recordPersonalMemoryAudit(audit.target, event, {
      ...(audit.warn !== undefined ? { warn: audit.warn } : {}),
      ...(audit.record !== undefined ? { record: audit.record } : {}),
    })
  } catch (error) {
    const log = options.log ?? resolveStorageDeps(options.deps).log
    log(`[personal-memory] 审计事件构造或写入失败，已忽略（不阻断业务）：${errorMessageOf(error)}`)
  }
}

function mapProposalReadFailure(read: Exclude<ReadProposalResult, { ok: true }>): DomainFailure {
  return domainFailure(read.code, read.message)
}

function parseProposalFields(
  input: CreateProposalInput,
  options: ProposalServiceOptions,
): { readonly ok: true; readonly proposal: Proposal } | DomainFailure {
  const rawAction = input.action
  if (typeof rawAction !== "string") {
    return domainFailure("bad_request", "缺少提议动作", { field: "action" })
  }
  const action = rawAction.trim().toLowerCase()
  if (!isProposalAction(action)) {
    return domainFailure("bad_request", "提议动作不合法", { field: "action" })
  }
  if (typeof input.kind_reason !== "string" || input.kind_reason.trim().length === 0) {
    return domainFailure("bad_request", "缺少类别依据", { field: "kind_reason" })
  }
  if (typeof input.applicable_when !== "string" || input.applicable_when.trim().length === 0) {
    return domainFailure("bad_request", "缺少适用情形", { field: "applicable_when" })
  }
  if (
    typeof input.not_applicable_when !== "string" ||
    input.not_applicable_when.trim().length === 0
  ) {
    return domainFailure("bad_request", "缺少不适用情形", { field: "not_applicable_when" })
  }
  if (!validateProposalSource(input.source)) {
    return domainFailure("invalid_source", "来源字段不合法", { field: "source" })
  }
  const confidence =
    input.confidence === undefined ? "INFERRED" : input.confidence
  if (typeof confidence !== "string" || !isEntryConfidence(confidence)) {
    return domainFailure("invalid_confidence", "确认状态不合法", { field: "confidence" })
  }
  let targetEntryId: string | null = null
  if (input.target_entry_id !== undefined && input.target_entry_id !== null) {
    if (typeof input.target_entry_id !== "string" || !isEntryId(input.target_entry_id)) {
      return domainFailure("bad_request", "目标条目编号不合法", { field: "target_entry_id" })
    }
    targetEntryId = input.target_entry_id
  }
  if (action !== "create" && targetEntryId === null) {
    return domainFailure("bad_request", "缺少目标条目", { field: "target_entry_id" })
  }
  let projectId: string | null = null
  if (input.project_id !== undefined && input.project_id !== null) {
    if (
      typeof input.project_id !== "string" ||
      input.project_id.trim().length === 0 ||
      !isSafePathSegment(input.project_id)
    ) {
      return domainFailure("bad_request", "项目编号不合法", { field: "project_id" })
    }
    projectId = input.project_id
  }
  let messageId: string | null = null
  if (input.message_id !== undefined && input.message_id !== null) {
    if (typeof input.message_id !== "string") {
      return domainFailure("bad_request", "消息编号不合法", { field: "message_id" })
    }
    messageId = input.message_id
  }
  let sessionId: string | null = null
  if (input.session_id !== undefined && input.session_id !== null) {
    if (typeof input.session_id !== "string") {
      return domainFailure("bad_request", "会话编号不合法", { field: "session_id" })
    }
    sessionId = input.session_id
  }
  let preApproved = false
  if (input.pre_approved !== undefined) {
    if (typeof input.pre_approved !== "boolean") {
      return domainFailure("bad_request", "预批准标记不合法", { field: "pre_approved" })
    }
    preApproved = input.pre_approved
  }
  let checkResult = normalizeCheckResult({ nonFact: "pass", deterministicHits: [] })
  if (input.check_result !== undefined) {
    checkResult = normalizeCheckResult(input.check_result)
  }
  if (checkResult === null) {
    return domainFailure("bad_request", "非事实校验结果不合法", { field: "check_result" })
  }
  const content = validateProposalContent({
    kind: input.kind as string,
    scope: input.scope as string,
    title: input.title as string,
    body: input.body as string,
    source: input.source,
    confidence,
  })
  if (!content.ok) return content

  let id: string
  if (input.id === undefined) {
    id = generateId("pr", options.deps)
  } else if (typeof input.id !== "string" || !isProposalId(input.id)) {
    return domainFailure("invalid_id", "提议编号不合法", { field: "id" })
  } else {
    id = input.id
  }
  const fingerprint = computeProposalFingerprint({
    kind: content.kind,
    scope: content.scope,
    title: content.title,
    body: content.body,
  })
  const proposal: Proposal = {
    id,
    fingerprint,
    action: action as ProposalAction,
    kind: content.kind,
    kind_reason: input.kind_reason.trim(),
    scope: content.scope,
    title: content.title,
    body: content.body,
    source: { type: input.source.type, ref: input.source.ref },
    confidence,
    applicable_when: input.applicable_when.trim(),
    not_applicable_when: input.not_applicable_when.trim(),
    target_entry_id: targetEntryId,
    check_result: checkResult,
    created_at: timestampOf(options),
    state: "pending",
    decided_at: null,
    decided_by: null,
    message_id: messageId,
    session_id: sessionId,
    project_id: projectId,
    pre_approved: preApproved,
  }
  return { ok: true, proposal }
}

export async function createProposal(
  root: string,
  userId: string,
  input: CreateProposalInput,
  options: ProposalServiceOptions = {},
): Promise<CreateProposalResult> {
  return withProposalMutationLock(root, userId, async () => {
    const parsed = parseProposalFields(input, options)
    if (!parsed.ok) return parsed
    const proposal = parsed.proposal

    const listed = await listProposalRecords(root, userId, storeOptionsFrom(options))
    if (!listed.ok) return domainFailure("read_failed", listed.message)
    const duplicate = listed.proposals.find(
      (item) =>
        item.fingerprint === proposal.fingerprint &&
        (item.state === "rejected" || item.state === "confirmed"),
    )
    if (duplicate !== undefined) {
      return {
        ok: true,
        deduped: true,
        proposal_id: duplicate.id,
        state: duplicate.state,
        message: DEDUPE_MESSAGE,
      }
    }
    if (listed.proposals.some((item) => item.id === proposal.id)) {
      return domainFailure("conflict", "提议编号已存在", { field: "id" })
    }
    const written = await writeProposalRecord(root, userId, proposal, storeOptionsFrom(options))
    if (!written.ok) return domainFailure("write_failed", written.message)

    await emitAudit(options, (base) =>
      buildProposeAuditEvent({
        ...base,
        proposalId: proposal.id,
        action: proposal.action.toUpperCase(),
        kind: proposal.kind,
        kindReason: proposal.kind_reason,
        scope: proposal.scope,
        fingerprint: proposal.fingerprint,
        sessionId: proposal.session_id ?? "",
      }),
    )
    return {
      ok: true,
      deduped: false,
      proposal_id: proposal.id,
      state: "pending",
      proposal,
    }
  })
}

export async function readProposal(
  root: string,
  userId: string,
  proposalId: string,
  options: ProposalServiceOptions = {},
): Promise<ReadProposalResult> {
  return readProposalRecord(root, userId, proposalId, storeOptionsFrom(options))
}

export async function listProposals(
  root: string,
  userId: string,
  options: ProposalServiceOptions = {},
): Promise<ListProposalsResult> {
  const listed = await listProposalRecords(root, userId, storeOptionsFrom(options))
  if (!listed.ok) return domainFailure("read_failed", listed.message)
  return { ok: true, proposals: listed.proposals, skipped: listed.skipped }
}

/** 本次确认前 `_inbox/` 是否已有 `state=confirmed` 的提议（首次「记住」说明与 overview 共用口径）。 */
export async function hasConfirmedProposal(
  root: string,
  userId: string,
  options: ProposalServiceOptions = {},
): Promise<boolean> {
  const listed = await listProposalRecords(root, userId, storeOptionsFrom(options))
  if (!listed.ok) {
    const log = options.log ?? resolveStorageDeps(options.deps).log
    log(`[personal-memory] 读取待确认区失败，首次说明按未确认处理：${listed.message}`)
    return false
  }
  return listed.proposals.some((item) => item.state === "confirmed")
}

interface EffectiveProposalResult {
  readonly ok: true
  readonly proposal: Proposal
  readonly changed: boolean
}

function resolveEditedProposal(
  proposal: Proposal,
  edits: unknown,
  forcedScope: string | undefined,
): EffectiveProposalResult | DomainFailure {
  let title: unknown = proposal.title
  let body: unknown = proposal.body
  let kind: unknown = proposal.kind
  let scope: unknown = proposal.scope
  let changed = false
  if (forcedScope !== undefined) {
    scope = forcedScope
    changed = true
  }
  if (edits !== undefined) {
    if (!isPlainRecord(edits)) {
      return domainFailure("bad_request", "修改内容不合法", { field: "edits" })
    }
    if (edits.title !== undefined) {
      title = edits.title
      changed = true
    }
    if (edits.body !== undefined) {
      body = edits.body
      changed = true
    }
    if (edits.kind !== undefined) {
      kind = edits.kind
      changed = true
    }
    if (edits.scope !== undefined && forcedScope === undefined) {
      scope = edits.scope
      changed = true
    }
  }
  const validated = validateProposalContent({
    kind: kind as string,
    scope: scope as string,
    title: title as string,
    body: body as string,
    source: proposal.source,
    confidence: proposal.confidence,
  })
  if (!validated.ok) return validated
  const fingerprint = changed
    ? computeProposalFingerprint({
        kind: validated.kind,
        scope: validated.scope,
        title: validated.title,
        body: validated.body,
      })
    : proposal.fingerprint
  return {
    ok: true,
    changed,
    proposal: {
      ...proposal,
      kind: validated.kind,
      scope: validated.scope,
      title: validated.title,
      body: validated.body,
      fingerprint,
    },
  }
}

interface ConfirmOverrides {
  readonly forcedScope?: string
}

async function confirmUnlocked(
  root: string,
  userId: string,
  proposalId: string,
  input: ConfirmProposalInput,
  options: ProposalServiceOptions,
  overrides: ConfirmOverrides,
): Promise<ConfirmProposalResult> {
  const read = await readProposalRecord(root, userId, proposalId, storeOptionsFrom(options))
  if (!read.ok) return mapProposalReadFailure(read)
  const original = read.proposal
  if (original.state !== "pending" && original.state !== "deferred") {
    return domainFailure("invalid_state", "该提议当前状态不支持确认")
  }
  if (original.check_result.nonFact !== "pass") {
    return domainFailure("invalid_state", "提议未通过非事实校验，无法确认")
  }
  if (input.edits !== undefined && !isPlainRecord(input.edits)) {
    return domainFailure("bad_request", "修改内容不合法", { field: "edits" })
  }
  const effectiveResult = resolveEditedProposal(original, input.edits, overrides.forcedScope)
  if (!effectiveResult.ok) return effectiveResult
  const effective = effectiveResult.proposal
  const nowTs = timestampOf(options)
  const by = decidedByOf(options)
  const paths = personalMemoryPaths(root, userId)

  if (effective.action === "correct") {
    const journal = new FileJournal(root, userId, {
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    const captured = await journal.capture([proposalPath(root, userId, original.id), paths.conflicts])
    if (!captured.ok) {
      return domainFailure("read_failed", captured.message ?? "读取文件失败，请稍后再试")
    }
    const applied = await applyProposalAction(root, userId, effective, actionOptionsFrom(options))
    if (!applied.ok) {
      await journal.rollback()
      return applied
    }
    if (applied.action !== "correct") {
      await journal.rollback()
      return domainFailure("invalid_state", "提议动作状态不一致")
    }
    if (effectiveResult.changed || original.state !== "pending") {
      const nextProposal: Proposal = {
        ...effective,
        state: "pending",
        decided_at: null,
        decided_by: null,
      }
      const wrote = await writeProposalRecord(root, userId, nextProposal, storeOptionsFrom(options))
      if (!wrote.ok) {
        await journal.rollback()
        return domainFailure("write_failed", wrote.message)
      }
    }
    return {
      ok: true,
      state: "pending",
      proposal_id: original.id,
      conflict_id: applied.conflict_id,
      target_entry_id: applied.target_entry_id,
    }
  }

  const firstRemember = !(await hasConfirmedProposal(root, userId, options))
  const newEntryId = options.newEntryId ?? generateId("pm", options.deps)
  if (!isEntryId(newEntryId)) {
    return domainFailure("invalid_id", "条目编号不合法", { field: "entry_id" })
  }
  const targetId = effective.target_entry_id
  const journal = new FileJournal(root, userId, {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  })
  const journalPaths = [
    proposalPath(root, userId, original.id),
    paths.index,
    ...entryPathsForId(root, userId, newEntryId),
    ...(targetId !== null ? entryPathsForId(root, userId, targetId) : []),
  ]
  const captured = await journal.capture(journalPaths)
  if (!captured.ok) {
    return domainFailure("read_failed", captured.message ?? "读取文件失败，请稍后再试")
  }

  const applied = await applyProposalAction(
    root,
    userId,
    effective,
    actionOptionsFrom(options, { newEntryId }),
  )
  if (!applied.ok) {
    await journal.rollback()
    return applied
  }
  if (applied.action === "correct") {
    await journal.rollback()
    return domainFailure("invalid_state", "提议动作状态不一致")
  }

  const nextProposal: Proposal = {
    ...effective,
    state: "confirmed",
    decided_at: nowTs,
    decided_by: by,
  }
  const wrote = await writeProposalRecord(root, userId, nextProposal, storeOptionsFrom(options))
  if (!wrote.ok) {
    await journal.rollback()
    return domainFailure("write_failed", wrote.message)
  }

  await emitAudit(options, (base) =>
    buildConfirmAuditEvent({
      ...base,
      proposalId: original.id,
      action: effective.action.toUpperCase(),
      kind: effective.kind,
      scope: effective.scope,
      ...(targetId !== null ? { targetEntryId: targetId } : {}),
      entryId: applied.entry_id,
    }),
  )
  return {
    ok: true,
    state: "confirmed",
    proposal_id: original.id,
    entry_id: applied.entry_id,
    target_entry_id: targetId,
    ...(firstRemember ? { one_time_note: ONE_TIME_NOTE } : {}),
    index_stale: applied.index_stale,
    ...(applied.warning !== undefined ? { warning: applied.warning } : {}),
  }
}

export async function confirmProposal(
  root: string,
  userId: string,
  proposalId: string,
  input: ConfirmProposalInput = {},
  options: ProposalServiceOptions = {},
): Promise<ConfirmProposalResult> {
  return withProposalMutationLock(root, userId, () =>
    confirmUnlocked(root, userId, proposalId, input, options, {}),
  )
}

function safeProjectId(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null
  if (!isSafePathSegment(value)) return null
  if (!isValidScope(`project:${value}`)) return null
  return value
}

export async function keepProposalInProject(
  root: string,
  userId: string,
  proposalId: string,
  input: KeepProposalInProjectInput = {},
  options: ProposalServiceOptions = {},
): Promise<ConfirmProposalResult> {
  return withProposalMutationLock(root, userId, async () => {
    const read = await readProposalRecord(root, userId, proposalId, storeOptionsFrom(options))
    if (!read.ok) return mapProposalReadFailure(read)
    const projectId = safeProjectId(read.proposal.project_id) ?? safeProjectId(input.projectId)
    if (projectId === null) {
      return domainFailure("no_project_context", "当前会话没有可用项目，无法只留本项目")
    }
    const edits = input.edits !== undefined ? { edits: input.edits } : {}
    return confirmUnlocked(root, userId, proposalId, edits, options, {
      forcedScope: `project:${projectId}`,
    })
  })
}

export async function rejectProposal(
  root: string,
  userId: string,
  proposalId: string,
  options: ProposalServiceOptions = {},
): Promise<RejectProposalResult> {
  return withProposalMutationLock(root, userId, async () => {
    const read = await readProposalRecord(root, userId, proposalId, storeOptionsFrom(options))
    if (!read.ok) return mapProposalReadFailure(read)
    const proposal = read.proposal
    if (proposal.state === "rejected") {
      return {
        ok: true,
        state: "rejected",
        proposal_id: proposal.id,
        rejectStreakIncremented: false,
      }
    }
    if (proposal.state !== "pending") {
      return domainFailure("invalid_state", "该提议当前状态不能拒绝")
    }
    const journal = new FileJournal(root, userId, {
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    const captured = await journal.capture([proposalPath(root, userId, proposal.id)])
    if (!captured.ok) {
      return domainFailure("read_failed", captured.message ?? "读取文件失败，请稍后再试")
    }
    const nowTs = timestampOf(options)
    const next: Proposal = {
      ...proposal,
      state: "rejected",
      decided_at: nowTs,
      decided_by: decidedByOf(options),
    }
    const wrote = await writeProposalRecord(root, userId, next, storeOptionsFrom(options))
    if (!wrote.ok) {
      await journal.rollback()
      return domainFailure("write_failed", wrote.message)
    }
    await emitAudit(options, (base) =>
      buildRejectAuditEvent({
        ...base,
        proposalId: proposal.id,
        action: proposal.action.toUpperCase(),
        fingerprint: proposal.fingerprint,
        reason: "用户选择不要",
      }),
    )
    return {
      ok: true,
      state: "rejected",
      proposal_id: proposal.id,
      rejectStreakIncremented: !proposal.pre_approved,
    }
  })
}

export async function deferProposal(
  root: string,
  userId: string,
  proposalId: string,
  options: ProposalServiceOptions = {},
): Promise<DeferProposalResult> {
  return withProposalMutationLock(root, userId, async () => {
    const read = await readProposalRecord(root, userId, proposalId, storeOptionsFrom(options))
    if (!read.ok) return mapProposalReadFailure(read)
    const proposal = read.proposal
    if (proposal.state !== "pending") {
      return domainFailure("invalid_state", "只有待确认的提议可以延后")
    }
    const journal = new FileJournal(root, userId, {
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    })
    const captured = await journal.capture([proposalPath(root, userId, proposal.id)])
    if (!captured.ok) {
      return domainFailure("read_failed", captured.message ?? "读取文件失败，请稍后再试")
    }
    const nowTs = timestampOf(options)
    const next: Proposal = {
      ...proposal,
      state: "deferred",
      decided_at: nowTs,
      decided_by: decidedByOf(options),
    }
    const wrote = await writeProposalRecord(root, userId, next, storeOptionsFrom(options))
    if (!wrote.ok) {
      await journal.rollback()
      return domainFailure("write_failed", wrote.message)
    }
    return { ok: true, state: "deferred", proposal_id: proposal.id }
  })
}

