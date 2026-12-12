import type { Message } from "@opencode-ai/sdk/v2/client"
import { getSessionContext } from "@/components/session/session-context-metrics"

/**
 * 右栏「上下文用量」的**唯一口径**（纯函数，无 Solid 依赖）。
 *
 * ## 为什么分母不是 `limit.context`
 *
 * 服务端在上下文用满时**自动压缩**，判定在 `packages/opencode/src/session/overflow.ts`
 * 的 `isOverflow()`：它拿 `usable()` 当阈值，而不是模型原始的 `limit.context`。
 * 环的 100% 必须是**压缩那一点**，否则用户看到 97% 却突然被压缩，百分比就是谎话。
 *
 * 公式逐行照抄上游（`usable()` / `ProviderTransform.maxOutputTokens()`）：
 *
 * ```
 * maxOutput = min(limit.output, 32_000) || 32_000
 * reserved  = min(20_000, maxOutput)
 * usable    = limit.input ? max(0, limit.input - reserved)
 *                         : max(0, limit.context - maxOutput)
 * ```
 *
 * ⚠️ **这是估算，不是保证**：服务端还能被 `cfg.compaction.reserved` 与
 * `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` 覆盖，前端读不到这两项。默认配置下逐位相等
 * （deepseek-flash：1,048,576 − 32,000 = 1,016,576）；被覆盖时环会偏一点，工具气泡里
 * **不承诺**「100% 一定压缩」（`#002-02`：验不了的别写成已覆盖）。
 *
 * ## 为什么用「当前模型」的窗口
 *
 * 服务端下一次判溢出用的是**这次请求的模型**（`compaction.ts` 把当前 model 交给
 * `isOverflow`）。所以「上一轮量到的 token」配「当前模型的可用窗口」才是下一轮的真实处境；
 * 用户切换模型后环会按新窗口重算，与即将发出的请求一致。
 *
 * ## 已用 token 的来源
 *
 * 复用上游 `getSessionContext()`（不另写一份「最后一条有 token 的 assistant」，
 * `LEARNINGS #002-06`）。流式中的半截消息 token 为 0，会被它跳过 ⇒ 环不会闪。
 *
 * ## 与中栏「上下文」面板的口径差异（刻意，不是 bug）
 *
 * 中栏 `SessionContextTab` / `SessionContextUsage` 仍按上游口径拿**原始
 * `limit.context`** 当分母（`session-context-metrics.ts`），右栏这颗环拿**压缩阈值**。
 * 同一时刻两处百分比会有几个点差异（deepseek-flash：分母 1,048,576 vs 1,016,576）。
 * 不把中栏改成同一口径：那是上游文件，改它就是给后续同步埋冲突；右栏的产品问题
 * （「忘了上下文用了多少」）只需要**离压缩点有多远**这一个口径。
 */

/** 与 `packages/opencode/src/provider/transform.ts` 的 `OUTPUT_TOKEN_MAX` 对齐。 */
export const OUTPUT_TOKEN_MAX = 32_000
/** 与 `packages/opencode/src/session/overflow.ts` 的 `COMPACTION_BUFFER` 对齐。 */
export const COMPACTION_BUFFER = 20_000

export type ContextLimit = { context: number; input?: number; output: number }

export type UsageLevel = "normal" | "warning" | "danger"

export type ContextUsage = {
  /** 最后一条完整回复的上下文 token 数（input＋output＋reasoning＋cache）。 */
  total: number
  /** 当前模型的可用窗口（自动压缩阈值）。 */
  usable: number
  /** `total / usable` 的整数百分比；超过 100 照实报。 */
  percent: number
  level: UsageLevel
}

export function usableContext(limit: ContextLimit): number {
  if (limit.context === 0) return 0
  const maxOutput = Math.min(limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
  const reserved = Math.min(COMPACTION_BUFFER, maxOutput)
  return limit.input
    ? Math.max(0, limit.input - reserved)
    : Math.max(0, limit.context - maxOutput)
}

/** 阈值：<80 中性，≥80 警示，≥90 危险（用户 2026-12-12 裁定的 80/90 两档）。 */
export function usageLevel(percent: number): UsageLevel {
  if (percent >= 90) return "danger"
  if (percent >= 80) return "warning"
  return "normal"
}

export function contextUsage(
  messages: Message[],
  model: { limit: ContextLimit } | undefined,
): ContextUsage | undefined {
  if (!model) return undefined
  const usable = usableContext(model.limit)
  if (usable <= 0) return undefined

  const total = getSessionContext(messages)?.total ?? 0
  const percent = Math.round((total / usable) * 100)
  return { total, usable, percent, level: usageLevel(percent) }
}
