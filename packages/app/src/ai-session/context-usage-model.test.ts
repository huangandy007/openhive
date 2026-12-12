import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode-ai/sdk/v2/client"
import { contextUsage, usableContext, usageLevel } from "./context-usage-model"

/**
 * 右栏上下文用量：**口径**由本文件钉住。
 *
 * 分母不是模型原始的 `limit.context`，而是 `overflow.ts` 的 `usable()`——
 * 服务端在「可用上下文」用满时自动压缩，环到 100% 必须正好是那个点。
 * 每条用例的期望值都能在 `packages/opencode/src/session/overflow.ts` 里逐行对上。
 */

const assistant = (
  tokens: { input: number; output: number; reasoning: number; read: number; write: number },
  id = "msg_1",
) =>
  ({
    id,
    role: "assistant",
    providerID: "deepseek",
    modelID: "deepseek-flash",
    cost: 0,
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cache: { read: tokens.read, write: tokens.write },
    },
    time: { created: 1 },
  }) as unknown as Message

const user = (id = "msg_u") =>
  ({
    id,
    role: "user",
    cost: 0,
    time: { created: 1 },
  }) as unknown as Message

describe("usableContext", () => {
  test("没有 limit.input ⇒ 扣掉输出预留（deepseek-flash 实测 1,048,576 − 32,000）", () => {
    expect(usableContext({ context: 1_048_576, output: 393_216 })).toBe(1_016_576)
  })

  test("有 limit.input ⇒ 只扣 min(20k, maxOutput)", () => {
    expect(usableContext({ context: 1_000_000, input: 900_000, output: 100_000 })).toBe(880_000)
  })

  test("output 小于 32k ⇒ 预留跟着缩小", () => {
    expect(usableContext({ context: 100_000, output: 8_000 })).toBe(92_000)
  })

  test("output 为 0 ⇒ 退回 32k（上游是 `Math.min(...) || OUTPUT_TOKEN_MAX`）", () => {
    expect(usableContext({ context: 100_000, output: 0 })).toBe(68_000)
  })

  test("input 为 0 ⇒ 按「没有 input」处理（上游是**真值**判断，不是 `!== undefined`）", () => {
    expect(usableContext({ context: 100_000, input: 0, output: 8_000 })).toBe(92_000)
  })

  test("context 为 0 ⇒ 0（上游直接短路）", () => {
    expect(usableContext({ context: 0, output: 8_000 })).toBe(0)
  })

  test("预算不够扣 ⇒ 夹到 0，不给负数", () => {
    expect(usableContext({ context: 10_000, output: 32_000 })).toBe(0)
  })
})

describe("usageLevel", () => {
  test("79 中性、80 警示、89 仍警示、90 危险", () => {
    expect(usageLevel(0)).toBe("normal")
    expect(usageLevel(79)).toBe("normal")
    expect(usageLevel(80)).toBe("warning")
    expect(usageLevel(89)).toBe("warning")
    expect(usageLevel(90)).toBe("danger")
  })

  test("超过 100 仍是危险（不夹断——环自己夹，数字照实报）", () => {
    expect(usageLevel(108)).toBe("danger")
  })
})

describe("contextUsage", () => {
  const 模型 = { limit: { context: 1_048_576, output: 393_216 } }

  test("没有模型 / 窗口未知 ⇒ undefined（不摆 0% 冒充）", () => {
    expect(contextUsage([], undefined)).toBeUndefined()
    expect(contextUsage([], { limit: { context: 0, output: 32_000 } })).toBeUndefined()
  })

  test("还没回复 ⇒ 0%，环要常驻", () => {
    expect(contextUsage([], 模型)).toEqual({
      total: 0,
      usable: 1_016_576,
      percent: 0,
      level: "normal",
    })
  })

  test("取最后一条**有 token** 的回复；四类 token 全算", () => {
    const 消息 = [
      user(),
      assistant({ input: 400_000, output: 50_000, reasoning: 10_000, read: 40_000, write: 0 }, "msg_a"),
      // 流式中的半截消息 token 全 0 ⇒ 跳过，用量停在上一轮完整回复
      assistant({ input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, "msg_b"),
    ]
    expect(contextUsage(消息, 模型)).toEqual({
      total: 500_000,
      usable: 1_016_576,
      percent: 49,
      level: "normal",
    })
  })

  test("用量超过可用窗口 ⇒ 百分比照实报（环的夹断由组件做）", () => {
    const 消息 = [assistant({ input: 1_100_000, output: 0, reasoning: 0, read: 0, write: 0 })]
    const 用量 = contextUsage(消息, 模型)
    expect(用量?.percent).toBe(108)
    expect(用量?.level).toBe("danger")
  })

  test("80% 边界：75 万 / 1,016,576 ⇒ 74 中性；81 万 ⇒ 80 警示", () => {
    expect(contextUsage([assistant({ input: 750_000, output: 0, reasoning: 0, read: 0, write: 0 })], 模型)?.level).toBe(
      "normal",
    )
    expect(contextUsage([assistant({ input: 810_000, output: 0, reasoning: 0, read: 0, write: 0 })], 模型)?.level).toBe(
      "warning",
    )
  })
})
