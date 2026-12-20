/**
 * 027 · 非事实闸的模型判定实现（FR-012）。
 *
 * - 复用 `case-extract-ai.ts` 的 `建调用模型` 作为唯一 generateObject seam（`#002-06`）：
 *   超时、错误详情、json_object 的「json 字样」要求都在那一层维护，不另写第二份调用。
 * - `knownNames` 只用于本地确定性比对，绝不发给模型（隐私：不入库、不出提示）。
 * - 模型不可用/超时/异常/输出不合法一律 fail-closed 为 blocked，且 reason 只用固定文案，
 *   不把模型错误消息或原文拼进结果（FR-032：返回不回显正文）。
 * - 测试不联网：通过注入 `JudgeModelCall` / `LanguageModel` 工厂与可注入超时调度器驱动。
 */

import { Schema } from "effect"
import type { LanguageModel } from "ai"
import { 建调用模型 } from "../server/openhive/case-extract-ai"
import { isPersonalMemoryKind, KIND_LABELS } from "./constants"
import {
  JUDGE_ERROR_REASON,
  JUDGE_INVALID_OUTPUT_REASON,
  JUDGE_TIMEOUT_REASON,
  JUDGE_UNAVAILABLE_REASON,
  normalizeJudgeVerdict,
} from "./judge"
import type { JudgeInput, JudgeVerdict, PersonalMemoryJudge } from "./types"

/** 判定模型调用上限：与既有材料抽取共用 120s 口径。 */
export const JUDGE_TIMEOUT_MS = 120_000

export type JudgeModelCall = (input: {
  readonly 系统: string
  readonly 用户: string
}) => Promise<unknown>

export type JudgeModelCallFactory = () =>
  | JudgeModelCall
  | undefined
  | Promise<JudgeModelCall | undefined>

export type JudgeModelFactory = () =>
  | LanguageModel
  | undefined
  | Promise<LanguageModel | undefined>

export interface AiJudgeOptions {
  readonly timeoutMs?: number
  /** 可注入调度器（测试用）：返回取消函数。默认 setTimeout/clearTimeout。 */
  readonly scheduleTimeout?: (callback: () => void, delayMs: number) => () => void
}

export class JudgeTimeoutError extends Error {
  constructor() {
    super("judge timeout")
    this.name = "JudgeTimeoutError"
  }
}

const 判定输出 = Schema.Struct({
  nonFact: Schema.Literals(["pass", "blocked"]),
  modelFact: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
})

const 判定系统提示 =
  "你是个人记忆的「非事实闸」判定器。判断用户要保存的跨项目记忆是通用方法/偏好，还是具体案件事实、证据或业务数据。"

/** 必须含「json」字样（DeepSeek json_object 硬要求）并逐字给出字段名（provider 不传 schema）。 */
const 判定要求 = `
只输出一个 JSON 对象，键名逐字为 "nonFact"、"modelFact"、"reason"，不要改名、不要加别名或解释：
{"nonFact":"pass"|"blocked","modelFact":true|false,"reason":"一句话判断依据（50 字内，不要复述标题或正文原文）"}
- nonFact：内容不含具体案件事实、证据、业务数据（证件号、手机号、银行卡号、金额、具体项目/会话专名等）时为 "pass"，否则为 "blocked"。
- modelFact：是否判为具体事实（true 表示事实，false 表示通用方法或偏好）。
- reason：简短理由，不得包含任何号码、金额或专名原文。`

function buildUserPrompt(input: JudgeInput): string {
  const payload: Record<string, string> = {
    标题: input.title,
    正文: input.body,
  }
  if (input.kind !== undefined && isPersonalMemoryKind(input.kind)) {
    payload.类别 = KIND_LABELS[input.kind]
  }
  // 刻意不包含 knownNames：项目/会话专名只做本地比对，不出提示、不入库。
  return JSON.stringify(payload)
}

/** 用既有模型出口构造一次结构化的判定调用（不联网直到被调用）。 */
export function createJudgeModelCall(model: LanguageModel): JudgeModelCall {
  const 调用 = 建调用模型(model, { 结构: 判定输出, 系统后缀: 判定要求 })
  return async (input) => await 调用(input)
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

function blockedVerdict(reason: string): JudgeVerdict {
  return { nonFact: "blocked", reason }
}

function errorNameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const name = Reflect.get(error, "name")
  return typeof name === "string" ? name : undefined
}

function failureVerdict(error: unknown): JudgeVerdict {
  if (error instanceof JudgeTimeoutError) return blockedVerdict(JUDGE_TIMEOUT_REASON)
  const name = errorNameOf(error)
  if (name === "TimeoutError") return blockedVerdict(JUDGE_TIMEOUT_REASON)
  if (name === "AI_NoObjectGeneratedError" || name === "AI_TypeValidationError") {
    return blockedVerdict(JUDGE_INVALID_OUTPUT_REASON)
  }
  return blockedVerdict(JUDGE_ERROR_REASON)
}

/**
 * 注入模型调用工厂的真实判定实现。
 * - 工厂返回 undefined ⇒ 未配置模型，blocked + 固定原因；
 * - 外层超时与 `建调用模型` 内部 120s 共同兜底；
 * - 任何异常/非法输出都不外抛，映射为固定原因 blocked。
 */
export function createAiJudge(
  factory: JudgeModelCallFactory,
  options: AiJudgeOptions = {},
): PersonalMemoryJudge {
  const timeoutMs = options.timeoutMs ?? JUDGE_TIMEOUT_MS
  const schedule = options.scheduleTimeout ?? defaultScheduleTimeout

  return {
    async classify(input: JudgeInput): Promise<JudgeVerdict> {
      let cancelTimeout: (() => void) | undefined
      try {
        let rejectTimeout: ((error: unknown) => void) | undefined
        const timeoutPromise = new Promise<never>((_, reject) => {
          rejectTimeout = reject
          cancelTimeout = schedule(() => {
            rejectTimeout?.(new JudgeTimeoutError())
          }, timeoutMs)
        })
        const work = (async (): Promise<unknown> => {
          const call = await factory()
          if (call === undefined) return undefined
          return await call({
            系统: 判定系统提示,
            用户: buildUserPrompt(input),
          })
        })()
        const raw: unknown = await Promise.race([work, timeoutPromise])
        if (raw === undefined) return blockedVerdict(JUDGE_UNAVAILABLE_REASON)
        const normalized = normalizeJudgeVerdict(raw)
        if (normalized === null) return blockedVerdict(JUDGE_INVALID_OUTPUT_REASON)
        return normalized
      } catch (error) {
        return failureVerdict(error)
      } finally {
        cancelTimeout?.()
      }
    },
  }
}

/** 从「解析现有模型配置」的工厂接线：解析不到模型即 fail-closed。 */
export function createAiJudgeFromModel(
  factory: JudgeModelFactory,
  options: AiJudgeOptions = {},
): PersonalMemoryJudge {
  return createAiJudge(async () => {
    const model = await factory()
    if (model === undefined) return undefined
    return createJudgeModelCall(model)
  }, options)
}
