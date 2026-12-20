/**
 * 027 · 非事实闸的模型判定契约与确定性测试桩（FR-012）。
 *
 * - `PersonalMemoryJudge` 是判定接口；真实模型实现见 `judge-ai.ts`。
 * - `createStubJudge` 供测试注入固定/顺序结论，不联网、不调模型。
 * - `normalizeJudgeVerdict` 是模型输出与桩输出共用的形状校验与保守归一
 *   （`#002-06`：同一判定前提只写一处）：自相矛盾或三问任一不通过一律归为 blocked，
 *   宁可多拦一条，也不让事实进个人层（FR-012/FR-013）。
 */

import { charLength } from "./frontmatter"
import { isPlainRecord } from "./proposal-store"
import type { JudgeInput, JudgeVerdict, PersonalMemoryJudge, ThreeQuestions } from "./types"

export type { JudgeInput, JudgeVerdict, PersonalMemoryJudge, ThreeQuestions } from "./types"

/** 判定不可用（未配置模型）时的固定原因：不含任何正文，避免回显。 */
export const JUDGE_UNAVAILABLE_REASON = "模型判定不可用，已按事实拦截"
/** 判定超时时的固定原因。 */
export const JUDGE_TIMEOUT_REASON = "模型判定超时，已按事实拦截"
/** 判定异常（工厂/调用抛错）时的固定原因。 */
export const JUDGE_ERROR_REASON = "模型判定异常，已按事实拦截"
/** 模型输出不合形状时的固定原因。 */
export const JUDGE_INVALID_OUTPUT_REASON = "模型判定结果不合法，已按事实拦截"
/** 模型 reason 复扫命中敏感信息时的固定替换文案（绝不带原文）。 */
export const JUDGE_REASON_REDACTED_REASON = "模型判定理由含敏感信息，已替换为固定原因"

/** 模型 reason 最多保留 100 个 Unicode 码点（超限按非法结构 fail-closed）。 */
export const MAX_JUDGE_REASON_CHARS = 100

function errorNameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const name = Reflect.get(error, "name")
  return typeof name === "string" ? name : undefined
}

/** 判定异常名 → 固定原因的唯一映射（gates 与 judge-ai 共用，`#002-06`）。 */
export function judgeFailureReason(error: unknown): string {
  const name = errorNameOf(error)
  if (name === "TimeoutError" || name === "JudgeTimeoutError") return JUDGE_TIMEOUT_REASON
  if (name === "AI_NoObjectGeneratedError" || name === "AI_TypeValidationError") {
    return JUDGE_INVALID_OUTPUT_REASON
  }
  return JUDGE_ERROR_REASON
}

/** 测试桩默认结论：通用方法/偏好，不含事实。 */
export const STUB_DEFAULT_VERDICT: JudgeVerdict = Object.freeze({
  nonFact: "pass",
  modelFact: false,
})

function cloneThreeQuestions(value: ThreeQuestions): ThreeQuestions {
  return { notFact: value.notFact, notStated: value.notStated, longLived: value.longLived }
}

function cloneVerdict(value: JudgeVerdict): JudgeVerdict {
  return {
    nonFact: value.nonFact,
    ...(value.modelFact !== undefined ? { modelFact: value.modelFact } : {}),
    ...(value.threeQuestions !== undefined
      ? { threeQuestions: cloneThreeQuestions(value.threeQuestions) }
      : {}),
    ...(value.reason !== undefined ? { reason: value.reason } : {}),
  }
}

function cloneJudgeInput(input: JudgeInput): JudgeInput {
  return {
    title: input.title,
    body: input.body,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.knownNames !== undefined ? { knownNames: [...input.knownNames] } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  }
}

/**
 * 校验并保守归一判定结论：
 * - 形状不合法 ⇒ `null`（调用方按 fail-closed 拦截）；
 * - `nonFact === "blocked"`、`modelFact === true`、或三问任一为 `false` ⇒ 归为 blocked。
 */
export function normalizeJudgeVerdict(value: unknown): JudgeVerdict | null {
  if (!isPlainRecord(value)) return null
  const nonFact = value.nonFact
  if (nonFact !== "pass" && nonFact !== "blocked") return null

  let modelFact: boolean | undefined
  if (value.modelFact !== undefined) {
    if (typeof value.modelFact !== "boolean") return null
    modelFact = value.modelFact
  }

  let threeQuestions: ThreeQuestions | undefined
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
    threeQuestions = {
      notFact: q.notFact,
      notStated: q.notStated,
      longLived: q.longLived,
    }
  }

  let reason: string | undefined
  if (value.reason !== undefined) {
    if (typeof value.reason !== "string") return null
    if (charLength(value.reason) > MAX_JUDGE_REASON_CHARS) return null
    reason = value.reason
  }

  const questionsFailed =
    threeQuestions !== undefined &&
    (!threeQuestions.notFact || !threeQuestions.notStated || !threeQuestions.longLived)
  const conservativeBlocked = nonFact === "blocked" || modelFact === true || questionsFailed

  return {
    nonFact: conservativeBlocked ? "blocked" : "pass",
    ...(modelFact !== undefined ? { modelFact } : {}),
    ...(threeQuestions !== undefined ? { threeQuestions } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

export interface StubJudgeOptions {
  /** 固定结论（每次返回克隆）。 */
  readonly verdict?: JudgeVerdict
  /** 按调用顺序依次返回；超出后重复最后一条。 */
  readonly verdicts?: readonly JudgeVerdict[]
  /** 自定义注入（可抛错模拟模型异常），优先级最高。 */
  readonly classify?: (input: JudgeInput) => JudgeVerdict | Promise<JudgeVerdict>
}

export interface StubJudge extends PersonalMemoryJudge {
  /** 每次 classify 收到的输入副本，供断言调用次数与参数。 */
  readonly calls: readonly JudgeInput[]
}

/** 测试用确定性判定桩：固定输入 ⇒ 固定结论，不联网、不调真实模型。 */
export function createStubJudge(options: StubJudgeOptions = {}): StubJudge {
  const calls: JudgeInput[] = []
  const stub: StubJudge = {
    calls,
    async classify(input: JudgeInput): Promise<JudgeVerdict> {
      calls.push(cloneJudgeInput(input))
      if (options.classify !== undefined) {
        return cloneVerdict(await options.classify(input))
      }
      if (options.verdicts !== undefined && options.verdicts.length > 0) {
        const index = Math.min(calls.length - 1, options.verdicts.length - 1)
        return cloneVerdict(options.verdicts[index])
      }
      if (options.verdict !== undefined) {
        return cloneVerdict(options.verdict)
      }
      return cloneVerdict(STUB_DEFAULT_VERDICT)
    },
  }
  return stub
}
