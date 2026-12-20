/**
 * 027 · 提议确认卡判定单一出处（C-TOOL-3 第 5 步 / FR-018）。
 *
 * 工具（`src/tool/personal-memory.ts`）与 HTTP 确认路径共用同一公式（`#002-06`）：
 *   card = (proposeCallsAfter <= 2)
 *       && (preApproved || (cardsShown < cardsPerSession && rejectStreak < 2))
 * 仅当 `card === true && !preApproved` 时 `cardsShown += 1`；用户主动「记住」
 * （`preApproved=true`）的确认卡不受 2 张卡上限与连续拒绝静默约束，也不计入 `cardsShown`、
 * 不累加 `rejectStreak`。`rejectStreak` 的递增由拒绝确认流程负责，本函数只原样返回。
 */

export const MAX_CARD_PROPOSE_CALLS = 2
export const MAX_AI_REJECT_STREAK = 2

export interface ProposeCardDecisionInput {
  /** 本调用计入后的 `proposeCalls`（第 1 步已 +1）。 */
  readonly proposeCallsAfter: number
  /** `session.metadata["oh_personal_memory"].rememberActive === true`。 */
  readonly preApproved: boolean
  readonly cardsShown: number
  readonly rejectStreak: number
  readonly cardsPerSession: number
}

export interface ProposeCardDecision {
  readonly card: boolean
  readonly cardsShownAfter: number
  readonly rejectStreakAfter: number
}

export function decideProposeCard(input: ProposeCardDecisionInput): ProposeCardDecision {
  const card =
    input.proposeCallsAfter <= MAX_CARD_PROPOSE_CALLS &&
    (input.preApproved ||
      (input.cardsShown < input.cardsPerSession && input.rejectStreak < MAX_AI_REJECT_STREAK))
  const increment = card && !input.preApproved
  return {
    card,
    cardsShownAfter: input.cardsShown + (increment ? 1 : 0),
    rejectStreakAfter: input.rejectStreak,
  }
}
