/**
 * 027 · 提议创建共享流程（`memory_propose` 工具与后台检查点 worker 共用单一出处，#002-06）。
 *
 * 固定顺序（C-TOOL-3）：
 * 1. 读 `proposeCalls`；达上限直接拒绝且不计次；未达上限立即 +1 并持久化；
 * 2. fingerprint 去重（默认抑制 rejected/confirmed；后台检查点额外抑制 pending/deferred）；
 * 3. 严格字段校验（动作 / 三问字段 / 来源 / 置信度 / 内容 / target）；
 * 4. 确定性事实闸优先，命中即拒（不调 judge）；再走模型判定（异常/非法输出 fail-closed）；
 * 5. `createProposal` 落 `_inbox/` + 审计，平台字段由调用方补齐；
 * 6. 卡片公式单一出处 `decideProposeCard`，仅当 `cardsShownAfter > cardsShown` 时 +1；
 * 7. 只回传结果码与固定文案，不回显标题/正文/来源 ref。
 *
 * 校验与闸都在落盘/审计副作用之前；`loadAudit` 延迟到通过全部闸后才解析（#004-09）。
 */

import { Effect } from "effect"
import type { DatabaseConnectionRouting } from "@opencode-ai/core/database/connection-routing"
import type { PersonalMemoryAuditOptions } from "./audit-adapter"
import type { PersonalMemoryConfig } from "./constants"
import { evaluateNonFactGate, validateProposalGateFields } from "./gates"
import { isEntryId, proposalPath } from "./paths"
import {
  computeProposalFingerprint,
  DEDUPE_MESSAGE,
  isPlainRecord,
  isProposalAction,
  listProposalRecords,
  NON_FACT_BLOCKED_MESSAGE,
  validateProposalContent,
  validateProposalSource,
} from "./proposal-store"
import { locateActiveEntry } from "./proposal-support"
import { createProposal } from "./proposals"
import { decideProposeCard } from "./propose-policy"
import {
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type PersonalMemorySessionState,
  type SessionStateStore,
} from "./session-state"
import { errorCodeOf, resolveStorageDeps, type LogFn, type StorageDeps } from "./storage"
import type {
  CheckResult,
  Confidence,
  PersonalMemoryJudge,
  ProposalAction,
  ProposalSource,
  ProposalState,
} from "./types"

const SOURCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const READ_FAILED_MESSAGE = "读取个人记忆失败，请稍后再试"

function isStrictProposalSource(value: unknown): value is ProposalSource {
  if (!validateProposalSource(value)) return false
  return SOURCE_REF_PATTERN.test(value.ref)
}

export interface ProposeFlowGateContext {
  readonly knownNames: readonly string[]
  readonly judge: PersonalMemoryJudge
}

export interface ProposeFlowOptions {
  readonly root: string
  readonly userId: string
  readonly sessionID: string
  readonly messageID: string | null
  readonly projectId: string | null
  readonly input: unknown
  readonly env: Record<string, string | undefined>
  readonly config: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly now?: () => Date
  readonly log?: LogFn
  readonly sessions?: SessionStateStore
  /** 构造期捕获的取连接钩子（后台路径用来把会话状态读写路由到 `userId` 的库）。 */
  readonly routing?: DatabaseConnectionRouting.Interface
  /** 通过全部闸后才解析审计配置（无服务/无 PG 时返回 undefined）。 */
  readonly loadAudit?: () => Promise<PersonalMemoryAuditOptions | undefined>
  /** 通过字段校验后才收集已知专名与判定器（失败/拦截路径不产生额外副作用）。 */
  readonly loadGateContext: () => Promise<ProposeFlowGateContext>
  /** 显式预批准（后台检查点恒为 false）；缺省按会话 `rememberActive === true`。 */
  readonly preApproved?: boolean
  /** fingerprint 去重抑制的状态集；缺省为工具口径 `rejected/confirmed`。 */
  readonly dedupeStates?: readonly ProposalState[]
  /** read_failed 时的固定文案（工具与 worker 共用默认值）。 */
  readonly readFailedMessage?: string
  /** worker 路径：先做字段校验再自增 `proposeCalls`，畸形模型输出不消耗会话上限。 */
  readonly validateBeforeCount?: boolean
  /** 超时/取消检查：返回 true 时在副作用前安全退出。 */
  readonly isCancelled?: () => boolean
  /** 取消/超时信号：透传到判定器并参与取消检查，中止后不留提议/计次。 */
  readonly signal?: AbortSignal
}

type GateFields = Extract<ReturnType<typeof validateProposalGateFields>, { readonly ok: true }>
type ContentFields = Extract<ReturnType<typeof validateProposalContent>, { readonly ok: true }>

interface ValidatedInput {
  readonly action: ProposalAction
  readonly gateFields: GateFields
  readonly content: ContentFields
  readonly source: ProposalSource
  readonly confidence: Confidence
  readonly targetId: string | null
}

export type ProposeFlowResult =
  | { readonly kind: "limit_reached" }
  | { readonly kind: "deduped"; readonly state: ProposalState; readonly message: string }
  | { readonly kind: "rejected"; readonly code: string; readonly message: string }
  | { readonly kind: "created"; readonly proposalID: string; readonly state: "pending"; readonly card: boolean }

export async function runProposeFlow(options: ProposeFlowOptions): Promise<ProposeFlowResult> {
  const sessionOptions = {
    ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.routing !== undefined ? { routing: options.routing } : {}),
    userId: options.userId,
  }
  const readFailedMessage = options.readFailedMessage ?? READ_FAILED_MESSAGE
  const reject = (code: string, message: string): ProposeFlowResult => ({ kind: "rejected", code, message })
  const cancel = (): ProposeFlowResult => reject("cancelled", "已取消")
  const cancelled = (): boolean => options.isCancelled?.() === true || options.signal?.aborted === true
  const storeOptions = {
    ...(options.deps !== undefined ? { deps: options.deps } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
  }
  const dedupeStates = options.dedupeStates ?? (["rejected", "confirmed"] as const)
  let countIncremented = false
  const incrementCalls = async (): Promise<PersonalMemorySessionState> => {
    const next = await Effect.runPromise(
      updatePersonalMemorySessionState(
        options.sessionID,
        (state) => ({ ...state, proposeCalls: state.proposeCalls + 1 }),
        sessionOptions,
      ),
    )
    countIncremented = true
    return next
  }
  const compensateCall = async (): Promise<void> => {
    if (!countIncremented) return
    countIncremented = false
    try {
      await Effect.runPromise(
        updatePersonalMemorySessionState(
          options.sessionID,
          (state) => ({ ...state, proposeCalls: Math.max(0, state.proposeCalls - 1) }),
          sessionOptions,
        ),
      )
    } catch (error) {
      options.log?.("[personal-memory] 取消后回滚提议计次失败", {
        error_code: errorCodeOf(error) ?? "unknown",
      })
    }
  }
  const cancelAfterCount = async (): Promise<ProposeFlowResult> => {
    await compensateCall()
    return cancel()
  }
  const cleanupProposal = async (proposalId: string): Promise<void> => {
    const deps = resolveStorageDeps(options.deps)
    const log = options.log ?? deps.log
    try {
      await deps.removeFile(proposalPath(options.root, options.userId, proposalId))
    } catch (error) {
      log("[personal-memory] 取消后清理提议文件失败", {
        error_code: errorCodeOf(error) ?? "unknown",
      })
    }
  }

  if (cancelled()) return cancel()

  // ① 调用上限：达上限不接收、不写文件、不写元数据、不计次；通过后立即计次。
  const current = await Effect.runPromise(
    readPersonalMemorySessionState(options.sessionID, sessionOptions),
  )
  if (current.proposeCalls >= options.config.proposeCallLimit) {
    return { kind: "limit_reached" }
  }
  if (cancelled()) return cancel()

  const record = isPlainRecord(options.input) ? options.input : null

  const checkDedupe = async (): Promise<ProposeFlowResult | null> => {
    if (
      record === null ||
      typeof record.kind !== "string" ||
      typeof record.scope !== "string" ||
      typeof record.title !== "string" ||
      typeof record.body !== "string"
    ) {
      return null
    }
    const fingerprint = computeProposalFingerprint({
      kind: record.kind,
      scope: record.scope,
      title: record.title,
      body: record.body,
    })
    const listed = await listProposalRecords(options.root, options.userId, storeOptions)
    if (!listed.ok) return reject("read_failed", readFailedMessage)
    const duplicate = listed.proposals.find(
      (item) => item.fingerprint === fingerprint && dedupeStates.includes(item.state),
    )
    if (duplicate !== undefined) {
      return { kind: "deduped", state: duplicate.state, message: DEDUPE_MESSAGE }
    }
    return null
  }

  const validate = async (): Promise<
    { readonly ok: true; readonly value: ValidatedInput } | { readonly ok: false; readonly result: ProposeFlowResult }
  > => {
    // ② 字段校验（全部在副作用前）。
    if (record === null) return { ok: false, result: reject("bad_request", "缺少提议动作") }
    const rawAction = record.action
    if (typeof rawAction !== "string") return { ok: false, result: reject("bad_request", "缺少提议动作") }
    const action = rawAction.trim().toLowerCase()
    if (!isProposalAction(action)) return { ok: false, result: reject("bad_request", "提议动作不合法") }

    const gateFields = validateProposalGateFields({
      kind_reason: record.kind_reason,
      applicable_when: record.applicable_when,
      not_applicable_when: record.not_applicable_when,
    })
    if (!gateFields.ok) return { ok: false, result: reject(gateFields.code, gateFields.message) }

    const sourceValue = record.source
    if (!isStrictProposalSource(sourceValue)) {
      return { ok: false, result: reject("invalid_source", "来源字段不合法") }
    }

    const rawConfidence = record.confidence
    if (rawConfidence === undefined || rawConfidence === null) {
      return { ok: false, result: reject("bad_request", "缺少确认状态") }
    }
    if (rawConfidence !== "CONFIRMED" && rawConfidence !== "INFERRED") {
      return { ok: false, result: reject("invalid_confidence", "确认状态不合法") }
    }
    const confidence: Confidence = rawConfidence

    const content = validateProposalContent({
      kind: record.kind,
      scope: record.scope,
      title: record.title,
      body: record.body,
      source: sourceValue,
      confidence,
    })
    if (!content.ok) return { ok: false, result: reject(content.code, content.message) }
    const source: ProposalSource = { type: sourceValue.type, ref: sourceValue.ref }

    const rawTarget = record.target_entry_id
    let targetId: string | null = null
    if (rawTarget !== undefined && rawTarget !== null) {
      if (typeof rawTarget !== "string" || !isEntryId(rawTarget)) {
        return { ok: false, result: reject("bad_request", "目标条目编号不合法") }
      }
      targetId = rawTarget
    }
    if (action !== "create" && targetId === null) {
      return { ok: false, result: reject("bad_request", "缺少目标条目") }
    }
    if (targetId !== null) {
      const located = await locateActiveEntry(
        options.root,
        options.userId,
        targetId,
        options.deps !== undefined ? { deps: options.deps } : {},
        {
          unknownId: "bad_request",
          unknownIdMessage: "目标条目编号不合法",
          inactiveMessage: "未找到相关内容",
          notFoundMessage: "未找到相关内容",
        },
      )
      if (!located.ok) {
        if (located.code === "invalid_state" || located.code === "not_found") {
          return { ok: false, result: reject("not_found", "未找到相关内容") }
        }
        if (located.code === "read_failed") {
          return { ok: false, result: reject("read_failed", readFailedMessage) }
        }
        return { ok: false, result: reject(located.code, located.message) }
      }
    }
    return {
      ok: true,
      value: { action, gateFields, content, source, confidence, targetId },
    }
  }

  let stateAfter: PersonalMemorySessionState
  let validated: ValidatedInput
  if (options.validateBeforeCount === true) {
    const checked = await validate()
    if (!checked.ok) return checked.result
    if (cancelled()) return cancel()
    stateAfter = await incrementCalls()
    if (cancelled()) return await cancelAfterCount()
    const deduped = await checkDedupe()
    if (deduped !== null) {
      if (cancelled()) return await cancelAfterCount()
      return deduped
    }
    validated = checked.value
  } else {
    stateAfter = await incrementCalls()
    if (cancelled()) return await cancelAfterCount()
    // ② fingerprint 去重（本次调用次数已计入）。
    const deduped = await checkDedupe()
    if (deduped !== null) {
      if (cancelled()) return await cancelAfterCount()
      return deduped
    }
    const checked = await validate()
    if (!checked.ok) {
      if (cancelled()) return await cancelAfterCount()
      return checked.result
    }
    validated = checked.value
  }

  const { action, gateFields, content, source, confidence, targetId } = validated

  // ④ 非事实闸：确定性事实命中直接拒绝（不调 judge）；模型判定异常/不合法 fail-closed。
  const gateContext = await options.loadGateContext()
  if (cancelled()) return await cancelAfterCount()
  const checkResult: CheckResult = await evaluateNonFactGate(
    {
      title: content.title,
      body: content.body,
      kind: content.kind,
      kind_reason: gateFields.kind_reason,
      applicable_when: gateFields.applicable_when,
      not_applicable_when: gateFields.not_applicable_when,
      knownNames: gateContext.knownNames,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    },
    gateContext.judge,
  )
  if (cancelled()) return await cancelAfterCount()
  if (checkResult.nonFact === "blocked") {
    return reject("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
  }

  // ⑤ 落盘 + 审计：project_id / pre_approved / message_id / session_id / check_result
  //    一律由平台补齐，忽略输入同名字段。
  const preApproved = options.preApproved ?? stateAfter.rememberActive === true
  const audit = options.loadAudit !== undefined ? await options.loadAudit() : undefined
  if (cancelled()) return await cancelAfterCount()
  const created = await createProposal(
    options.root,
    options.userId,
    {
      action,
      kind: content.kind,
      kind_reason: gateFields.kind_reason,
      scope: content.scope,
      title: content.title,
      body: content.body,
      source,
      confidence,
      applicable_when: gateFields.applicable_when,
      not_applicable_when: gateFields.not_applicable_when,
      target_entry_id: targetId,
      check_result: checkResult,
      project_id: options.projectId,
      pre_approved: preApproved,
      message_id: options.messageID,
      session_id: options.sessionID,
    },
    {
      env: options.env,
      config: options.config,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
      ...(audit !== undefined ? { audit } : {}),
      dedupeStates,
      isCancelled: cancelled,
    },
  )
  if (!created.ok) {
    if (created.code === "cancelled") return await cancelAfterCount()
    if (cancelled()) {
      await compensateCall()
      return reject(created.code, created.message)
    }
    if (created.code === "non_fact_blocked") {
      return reject("non_fact_blocked", NON_FACT_BLOCKED_MESSAGE)
    }
    if (created.code === "not_found") return reject("not_found", "未找到相关内容")
    if (created.code === "read_failed") return reject("read_failed", readFailedMessage)
    return reject(created.code, created.message)
  }
  if (created.deduped) {
    if (cancelled()) return await cancelAfterCount()
    return { kind: "deduped", state: created.state, message: DEDUPE_MESSAGE }
  }
  if (cancelled()) {
    await cleanupProposal(created.proposal_id)
    return await cancelAfterCount()
  }

  // ⑥ 弹卡公式单一出处；仅当 cardsShown 实际增加时写回会话状态。
  const decision = decideProposeCard({
    proposeCallsAfter: stateAfter.proposeCalls,
    preApproved,
    cardsShown: stateAfter.cardsShown,
    rejectStreak: stateAfter.rejectStreak,
    cardsPerSession: options.config.cardsPerSession,
  })
  if (decision.cardsShownAfter > stateAfter.cardsShown) {
    await Effect.runPromise(
      updatePersonalMemorySessionState(
        options.sessionID,
        (state) => ({ ...state, cardsShown: state.cardsShown + 1 }),
        sessionOptions,
      ),
    )
  }

  // ⑦ 只返回 proposal_id / state / card，不回显标题、正文、来源 ref。
  return { kind: "created", proposalID: created.proposal_id, state: "pending", card: decision.card }
}
