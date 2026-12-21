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
import { 建调用模型, 单片超时ms } from "../server/openhive/case-extract-ai"
import { isPersonalMemoryKind, KIND_LABELS } from "./constants"
import { sanitizeJudgeReason } from "./gates"
import {
  JUDGE_ERROR_REASON,
  JUDGE_INVALID_OUTPUT_REASON,
  JUDGE_UNAVAILABLE_REASON,
  judgeFailureReason,
  normalizeJudgeVerdict,
} from "./judge"
import type { JudgeInput, JudgeVerdict, PersonalMemoryJudge } from "./types"

/** 判定模型调用上限：直接复用既有材料抽取的 120s 常量，避免两处漂移（`#002-06`）。 */
export const JUDGE_TIMEOUT_MS = 单片超时ms

export type JudgeModelCall = (input: {
  readonly 系统: string
  readonly 用户: string
  /** 取消/超时信号：透传到 `建调用模型` 的 `abortSignal`，立即中止底层模型请求。 */
  readonly signal?: AbortSignal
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

/** 外部取消触发的固定错误（映射到 fail-closed 原因，不回显正文）。 */
export class JudgeAbortError extends Error {
  constructor() {
    super("judge aborted")
    this.name = "AbortError"
  }
}

const 判定三问 = Schema.Struct({
  notFact: Schema.Boolean,
  notStated: Schema.Boolean,
  longLived: Schema.Boolean,
})

const 判定输出 = Schema.Struct({
  nonFact: Schema.Literals(["pass", "blocked"]),
  modelFact: Schema.optional(Schema.Boolean),
  threeQuestions: 判定三问,
  reason: Schema.optional(Schema.String),
})

const 判定系统提示 =
  "你是个人记忆的「非事实闸」判定器。判断用户要保存的跨项目记忆是通用方法/偏好，还是具体案件事实、证据或业务数据。"

/** 必须含「json」字样（DeepSeek json_object 硬要求）并逐字给出字段名（provider 不传 schema）。 */
const 判定要求 = `
只输出一个 JSON 对象，键名逐字为 "nonFact"、"modelFact"、"threeQuestions"、"reason"，不要改名、不要加别名或解释：
{"nonFact":"pass"|"blocked","modelFact":true|false,"threeQuestions":{"notFact":true|false,"notStated":true|false,"longLived":true|false},"reason":"一句话判断依据（50 字内，不要复述标题或正文原文）"}
- nonFact：内容不含具体案件事实、证据、业务数据（证件号、手机号、银行卡号、金额、具体项目/会话专名等）时为 "pass"，否则为 "blocked"。
- modelFact：是否判为具体事实（true 表示事实，false 表示通用方法或偏好）。
- threeQuestions（三项都必须给出布尔值，任一为 false 都不会保存为个人记忆）：
  - notFact：不是具体案件事实、证据或业务数据为 true，否则 false。
  - notStated：平台规则、项目文档或已有个人记忆没有写明该方法/偏好为 true，否则 false。
  - longLived：长期有效、下次还会用到为 true，仅本次临时有效为 false。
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
  return async (input) =>
    await 调用({
      系统: input.系统,
      用户: input.用户,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

function blockedVerdict(reason: string): JudgeVerdict {
  return { nonFact: "blocked", reason }
}

function failureVerdict(error: unknown): JudgeVerdict {
  return blockedVerdict(judgeFailureReason(error))
}

const NO_MODEL = Symbol("personal-memory-judge-no-model")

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
      // 已取消的请求不再启动工厂/底层模型调用。
      if (input.signal?.aborted === true) return blockedVerdict(JUDGE_ERROR_REASON)
      const controller = new AbortController()
      let cancelTimeout: (() => void) | undefined
      let onExternalAbort: (() => void) | undefined
      try {
        // 超时与外部取消共用一个 AbortController：任一触发都立即中止底层模型调用，
        // 并用 race 尽快返回 fail-closed（不等待底层 promise 自行结束）。
        const racePromise = new Promise<never>((_, reject) => {
          cancelTimeout = schedule(() => {
            controller.abort()
            reject(new JudgeTimeoutError())
          }, timeoutMs)
          if (input.signal !== undefined) {
            onExternalAbort = () => {
              controller.abort()
              reject(new JudgeAbortError())
            }
            if (input.signal.aborted) {
              onExternalAbort()
              return
            }
            input.signal.addEventListener("abort", onExternalAbort, { once: true })
          }
        })
        const work = (async (): Promise<unknown> => {
          const call = await factory()
          if (call === undefined) return NO_MODEL
          if (controller.signal.aborted) return NO_MODEL
          return await call({
            系统: 判定系统提示,
            用户: buildUserPrompt(input),
            signal: controller.signal,
          })
        })()
        const raw: unknown = await Promise.race([work, racePromise])
        if (raw === NO_MODEL) return blockedVerdict(JUDGE_UNAVAILABLE_REASON)
        const normalized = normalizeJudgeVerdict(raw)
        if (normalized === null || normalized.threeQuestions === undefined) {
          return blockedVerdict(JUDGE_INVALID_OUTPUT_REASON)
        }
        const reason =
          normalized.reason !== undefined
            ? sanitizeJudgeReason(normalized.reason, input.knownNames)
            : undefined
        return {
          ...normalized,
          ...(reason !== undefined ? { reason } : {}),
        }
      } catch (error) {
        return failureVerdict(error)
      } finally {
        cancelTimeout?.()
        if (input.signal !== undefined && onExternalAbort !== undefined) {
          input.signal.removeEventListener("abort", onExternalAbort)
        }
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
