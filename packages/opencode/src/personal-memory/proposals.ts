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
  type PersonalMemoryAuditEvent,
} from "./audit-adapter"
import { applyProposalAction, type ActionServiceOptions } from "./actions"
import { isEntryConfidence, isValidScope } from "./frontmatter"
import { checkWriteNonFactGate, validateProposalGateFields } from "./gates"
import { isEntryId, isProposalId, isSafePathSegment } from "./paths"
import {
  computeProposalFingerprint,
  DEDUPE_MESSAGE,
  domainFailure,
  isPlainRecord,
  isProposalAction,
  listProposalRecords,
  NON_FACT_BLOCKED_MESSAGE,
  normalizeCheckResult,
  readProposalRecord,
  validateProposalContent,
  validateProposalSource,
  writeProposalRecord,
  type DomainFailure,
  type ReadProposalResult,
} from "./proposal-store"
import {
  confirmedByOf,
  emitAudit,
  emitCollectedAudits,
  storeOptionsFrom,
  timestampOf as timestampOfShared,
  type PersonalMemoryMutationOptions,
} from "./proposal-support"
import { personalMemoryPaths, proposalPath } from "./paths"
import { resolveStorageDeps, errorCodeOf } from "./storage"
import {
  entryPathsForId,
  FileJournal,
  generateId,
  withProposalMutationLock,
} from "./transaction"
import type { PersonalMemoryJudge, Proposal, ProposalAction, ProposalState } from "./types"

export { computeProposalFingerprint } from "./proposal-store"

export const ONE_TIME_NOTE =
  "以后每个项目里的会话都会按这条来；可在头像菜单 → 我的记忆里改或停用"

export interface ProposalServiceOptions extends PersonalMemoryMutationOptions {
  readonly origin?: "user" | "system"
  /** 锁内 fingerprint 去重抑制的状态集；缺省 `rejected/confirmed`（工具口径）。 */
  readonly dedupeStates?: readonly ProposalState[]
  /** 确认卡改稿/改作用域时重新执行完整非事实闸；缺省按模型不可用 fail-closed。 */
  readonly judge?: PersonalMemoryJudge
  /** 当前项目/会话已知专名（只做本地确定性比对，不入库、不回显）。 */
  readonly knownNames?: readonly string[]
  /** 取消检查：写入前/写入后检查，取消时清理已写入的提议文件且不写审计。 */
  readonly isCancelled?: () => boolean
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
  return timestampOfShared(options)
}

function actionOptionsFrom(
  options: ProposalServiceOptions,
  extra: {
    readonly newEntryId?: string
    readonly auditCollector?: PersonalMemoryAuditEvent[]
  } = {},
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
    ...(extra.auditCollector !== undefined ? { auditCollector: extra.auditCollector } : {}),
    ...(options.origin !== undefined ? { origin: options.origin } : { origin: "user" as const }),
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
  const gateFields = validateProposalGateFields(input)
  if (!gateFields.ok) {
    return domainFailure(gateFields.code, gateFields.message, { field: gateFields.field })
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
  if (input.check_result === undefined) {
    return domainFailure("bad_request", "缺少非事实校验结果", { field: "check_result" })
  }
  const checkResult = normalizeCheckResult(input.check_result)
  if (checkResult === null) {
    return domainFailure("bad_request", "非事实校验结果不合法", { field: "check_result" })
  }
  if (checkResult.nonFact === "blocked") {
    return domainFailure("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
  }
  const content = validateProposalContent({
    kind: input.kind,
    scope: input.scope,
    title: input.title,
    body: input.body,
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
    kind_reason: gateFields.kind_reason,
    scope: content.scope,
    title: content.title,
    body: content.body,
    source: { type: input.source.type, ref: input.source.ref },
    confidence,
    applicable_when: gateFields.applicable_when,
    not_applicable_when: gateFields.not_applicable_when,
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
    const cancelled = (): boolean => options.isCancelled?.() === true
    if (cancelled()) return domainFailure("cancelled", "已取消")
    const parsed = parseProposalFields(input, options)
    if (!parsed.ok) return parsed
    const proposal = parsed.proposal

    const listed = await listProposalRecords(root, userId, storeOptionsFrom(options))
    if (!listed.ok) return domainFailure("read_failed", listed.message)
    const dedupeStates = options.dedupeStates ?? (["rejected", "confirmed"] as const)
    const duplicate = listed.proposals.find(
      (item) => item.fingerprint === proposal.fingerprint && dedupeStates.includes(item.state),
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
    if (cancelled()) return domainFailure("cancelled", "已取消")
    const written = await writeProposalRecord(root, userId, proposal, storeOptionsFrom(options))
    if (!written.ok) return domainFailure("write_failed", written.message)

    // 写入期间被取消：删除刚落盘的提议文件，不写审计，避免取消后残留提议。
    if (cancelled()) {
      const deps = resolveStorageDeps(options.deps)
      const log = options.log ?? deps.log
      try {
        await deps.removeFile(proposalPath(root, userId, proposal.id))
      } catch (error) {
        log("[personal-memory] 取消后清理提议文件失败", {
          error_code: errorCodeOf(error) ?? "unknown",
        })
        return domainFailure("write_failed", "已取消，但清理未完成，请稍后再试")
      }
      return domainFailure("cancelled", "已取消")
    }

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

async function probeConfirmedProposal(
  root: string,
  userId: string,
  options: ProposalServiceOptions,
): Promise<{ readonly ok: true; readonly exists: boolean } | DomainFailure> {
  const listed = await listProposalRecords(root, userId, storeOptionsFrom(options))
  if (!listed.ok) return domainFailure("read_failed", listed.message)
  return { ok: true, exists: listed.proposals.some((item) => item.state === "confirmed") }
}

/** 本次确认前 `_inbox/` 是否已有 `state=confirmed` 的提议（首次「记住」说明与 overview 共用口径）。 */
export async function hasConfirmedProposal(
  root: string,
  userId: string,
  options: ProposalServiceOptions = {},
): Promise<boolean> {
  const probed = await probeConfirmedProposal(root, userId, options)
  if (!probed.ok) {
    const log = options.log ?? resolveStorageDeps(options.deps).log
    log(`[personal-memory] 读取待确认区失败，首次说明按未确认处理：${probed.message}`)
    return false
  }
  return probed.exists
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
    if (forcedScope !== proposal.scope) changed = true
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
    kind,
    scope,
    title,
    body,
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
  // 写入/确认前重新执行非事实硬边界：始终做确定性扫描；有改稿或作用域变化时
  // 重新走完整语义闸（无模型 fail-closed）。必须在任何文件/审计副作用之前（#004-09）。
  const writeGate = await checkWriteNonFactGate({
    title: effective.title,
    body: effective.body,
    kind: effective.kind,
    kind_reason: effective.kind_reason,
    applicable_when: effective.applicable_when,
    not_applicable_when: effective.not_applicable_when,
    ...(options.knownNames !== undefined ? { knownNames: options.knownNames } : {}),
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    requireFullGate: input.edits !== undefined || effectiveResult.changed,
  })
  if (writeGate.nonFact === "blocked") {
    return domainFailure("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
  }
  const nowTs = timestampOf(options)
  const by = confirmedByOf(options, userId)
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

  const confirmedProbe = await probeConfirmedProposal(root, userId, options)
  if (!confirmedProbe.ok) return confirmedProbe
  const firstRemember = !confirmedProbe.exists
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

  const collected: PersonalMemoryAuditEvent[] = []
  const applied = await applyProposalAction(
    root,
    userId,
    effective,
    actionOptionsFrom(options, { newEntryId, auditCollector: collected }),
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

  await emitCollectedAudits(options, collected)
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
      decided_by: confirmedByOf(options, userId),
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
      decided_by: confirmedByOf(options, userId),
    }
    const wrote = await writeProposalRecord(root, userId, next, storeOptionsFrom(options))
    if (!wrote.ok) {
      await journal.rollback()
      return domainFailure("write_failed", wrote.message)
    }
    return { ok: true, state: "deferred", proposal_id: proposal.id }
  })
}

