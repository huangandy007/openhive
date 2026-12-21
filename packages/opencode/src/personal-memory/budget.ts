/**
 * 027 · 单会话检索预算（C-TOOL-0 / FR-034 / plan §7.5）。
 *
 * 三个读取工具（memory_search / memory_get / work_footprint_summary）共享按 `sessionID` 累计的
 * 实际返回字符数，上限取自 `OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET`（默认 6000）。
 *
 * 规则：
 * - 调用前 `remaining <= 0` ⇒ 立即 `budget_exhausted`（不返回正文、不增计数、不写元数据）；
 * - 候选长度 <= remaining ⇒ 全文返回并累加实际返回字符数；
 * - 候选超 remaining ⇒ 通过 `shrink`（默认按 Unicode 码点前缀）收缩到
 *   `remaining - 预算说明长度`，正文 + 尾部预算说明总长 <= remaining，并令 `used = budget`
 *   （截断即耗尽）；放不下（`shrink` 返回 null 或连预算说明都放不下）⇒ `budget_exhausted`；
 * - 计数只写会话元数据 `oh_personal_memory.searchBudgetChars`（经 session-state 读-合并-写），
 *   绝不写会话消息；读写失败按 session-state fail-open，不抛出。
 */

import { Effect } from "effect"
import { personalMemoryConfig, type PersonalMemoryConfig } from "./constants"
import { charLength } from "./frontmatter"
import {
  readPersonalMemorySessionState,
  updatePersonalMemorySessionState,
  type PersonalMemorySessionState,
  type SessionStateOptions,
} from "./session-state"

export const BUDGET_EXHAUSTED_CODE = "budget_exhausted" as const
export const BUDGET_EXHAUSTED_MESSAGE =
  "本次会话的查询额度已用完。可到「我的记忆」页查看，或新开一个会话再查。"
/** 预算截断时附在返回末尾的固定说明（其字符数计入本次预算）。 */
export const BUDGET_TRUNCATED_NOTE = "\n（本次返回已按会话检索额度截断）"
export const BUDGET_EXHAUSTED_OUTPUT = JSON.stringify({
  ok: false,
  code: BUDGET_EXHAUSTED_CODE,
  message: BUDGET_EXHAUSTED_MESSAGE,
})

export interface BudgetOptions extends SessionStateOptions {
  readonly config?: PersonalMemoryConfig
  readonly env?: Record<string, string | undefined>
}

export interface BudgetSnapshot {
  readonly state: PersonalMemorySessionState
  readonly used: number
  readonly budget: number
  readonly remaining: number
}

function resolveConfig(options: BudgetOptions): PersonalMemoryConfig {
  return options.config ?? personalMemoryConfig(options.env ?? process.env)
}

/** 读取当前会话预算快照（只读；用于工具入口的预检查与读取缓存）。 */
export const readBudgetSnapshot = (
  sessionID: string,
  options: BudgetOptions = {},
): Effect.Effect<BudgetSnapshot> =>
  Effect.gen(function* () {
    const budget = resolveConfig(options).sessionSearchBudget
    const state = yield* readPersonalMemorySessionState(sessionID, options)
    const used = state.searchBudgetChars
    return { state, used, budget, remaining: budget - used }
  })

export interface BudgetCharge {
  readonly chars: number
  readonly truncated: boolean
  readonly usedBefore: number
  readonly usedAfter: number
  readonly budget: number
}

export interface BudgetApplyOptions extends BudgetOptions {
  /**
   * 与预算计数在同一次会话状态写入里更新缓存（如 `lastSearchCache / lastGetCache`）。
   * 收到的是已写入本次 `searchBudgetChars` 的状态；截断成功时也会调用。
   */
  readonly mutate?: (state: PersonalMemorySessionState, charge: BudgetCharge) => PersonalMemorySessionState
  /**
   * 候选超 remaining 时按整条内容收缩，返回长度 <= `maxContentChars` 的内容；放不下返回 null。
   * 缺省按 Unicode 码点截取候选前缀。
   */
  readonly shrink?: (maxContentChars: number) => string | null
}

export interface SessionBudgetResult {
  readonly ok: boolean
  /** 实际返回给模型的完整字符串（成功为正文/JSON；失败为 budget_exhausted JSON）。 */
  readonly output: string
  /** 实际计入预算的字符数；budget_exhausted 为 0。 */
  readonly chars: number
  readonly truncated: boolean
  readonly used: number
  readonly budget: number
}

function truncateCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  return chars.slice(0, maxChars).join("")
}

/**
 * 对一份候选返回内容应用单会话预算：
 * 未超限 ⇒ 计字符数；超限 ⇒ `shrink` 后拼预算说明并耗尽；放不下 ⇒ `budget_exhausted`。
 * 并发安全：剩余额度在 session-state 的按会话互斥锁内重新读取并写回。
 */
export const applySessionBudget = (
  sessionID: string,
  candidate: string,
  options: BudgetApplyOptions = {},
): Effect.Effect<SessionBudgetResult> =>
  Effect.gen(function* () {
    const config = resolveConfig(options)
    const budget = config.sessionSearchBudget
    const snapshot = yield* readBudgetSnapshot(sessionID, options)
    if (snapshot.remaining <= 0) {
      return {
        ok: false,
        output: BUDGET_EXHAUSTED_OUTPUT,
        chars: 0,
        truncated: false,
        used: snapshot.used,
        budget,
      }
    }

    let result: SessionBudgetResult | undefined
    yield* updatePersonalMemorySessionState(
      sessionID,
      (state) => {
        const used = state.searchBudgetChars
        const remaining = budget - used
        if (remaining <= 0) {
          result = {
            ok: false,
            output: BUDGET_EXHAUSTED_OUTPUT,
            chars: 0,
            truncated: false,
            used,
            budget,
          }
          return state
        }

        const candidateChars = charLength(candidate)
        if (candidateChars <= remaining) {
          const charge: BudgetCharge = {
            chars: candidateChars,
            truncated: false,
            usedBefore: used,
            usedAfter: used + candidateChars,
            budget,
          }
          const charged: PersonalMemorySessionState = {
            ...state,
            searchBudgetChars: charge.usedAfter,
          }
          const next = options.mutate ? options.mutate(charged, charge) : charged
          result = {
            ok: true,
            output: candidate,
            chars: candidateChars,
            truncated: false,
            used: charge.usedAfter,
            budget,
          }
          return next
        }

        const maxContentChars = remaining - charLength(BUDGET_TRUNCATED_NOTE)
        let content: string | null = null
        if (maxContentChars > 0) {
          content = options.shrink
            ? options.shrink(maxContentChars)
            : truncateCodePoints(candidate, maxContentChars)
          if (content !== null && charLength(content) > maxContentChars) content = null
        }
        if (content === null) {
          result = {
            ok: false,
            output: BUDGET_EXHAUSTED_OUTPUT,
            chars: 0,
            truncated: false,
            used,
            budget,
          }
          return state
        }

        const output = `${content}${BUDGET_TRUNCATED_NOTE}`
        const chars = charLength(output)
        const charge: BudgetCharge = {
          chars,
          truncated: true,
          usedBefore: used,
          usedAfter: budget,
          budget,
        }
        const charged: PersonalMemorySessionState = {
          ...state,
          searchBudgetChars: budget,
        }
        const next = options.mutate ? options.mutate(charged, charge) : charged
        result = {
          ok: true,
          output,
          chars,
          truncated: true,
          used: budget,
          budget,
        }
        return next
      },
      options,
    )

    return (
      result ?? {
        ok: false,
        output: BUDGET_EXHAUSTED_OUTPUT,
        chars: 0,
        truncated: false,
        used: snapshot.used,
        budget,
      }
    )
  })
