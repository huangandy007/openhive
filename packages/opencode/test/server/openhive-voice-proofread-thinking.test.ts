/**
 * 语音校对的**提速接线**（025 扩展，2026-12-14）。
 *
 * ## 为什么要有这条用例
 *
 * 真栈实测（2026-12-14，75 秒录音的 245 字转写）：`deepseek-flash` 默认开思考，
 * 校对一次要产出 2748–3871 个 reasoning token，墙钟 **9.1–14.5 秒**；同一文本关掉
 * 思考后 **0.47–0.68 秒**。慢的不是网络、不是路由（开销 22–45ms），是思考 token。
 *
 * ## 钉的是什么
 *
 * 1. `providerID === "deepseek"` 时，`generateText` 必须收到
 *    `providerOptions: { deepseek: { thinking: { type: "disabled" } } }`
 *    （`@ai-sdk/openai-compatible` 会把 providerOptions 里不认识的键原样展开进请求体，
 *    provider 名就是 providerID——见 `provider.ts` 里 `createOpenAICompatible({ name: model.providerID })`）；
 * 2. 其他 provider **不带**这个键（不认识的字段可能被上游拒绝）；
 * 3. `maxRetries: 1`（AI SDK 默认 2）：失败重试会把最坏墙钟放大三倍。
 *
 * 这里注入假 `生成` 接缝，不碰真模型：只验证**接线**，模型快不快是真栈验收的事。
 */

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Provider } from "../../src/provider/provider"
import { 建模型调用, type 生成请求 } from "../../src/server/openhive/voice-proofread"

/** 假 Provider：`getModel`/`getLanguage` 都直接成功；其余方法本用例不用。 */
function 假Provider(): Provider.Interface {
  const 未用 = () => Effect.die(new Error("假 Provider：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    list: 未用,
    getProvider: 未用,
    getModel: () => Effect.succeed({}),
    getLanguage: () => Effect.succeed({}),
    closest: 未用,
    getSmallModel: 未用,
    defaultModel: 未用,
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的方法；其余是 die 桩。
  return 服务 as unknown as Provider.Interface
}

/** 调一次 `建模型调用`，返回假生成器收到的请求。 */
async function 取请求(providerID: string): Promise<生成请求> {
  const 记录: 生成请求[] = []
  const 效果 = 建模型调用(假Provider(), providerID, "deepseek-flash", async (请求) => {
    记录.push(请求)
    return { text: '{"edits":[]}' }
  })
  const call = await Effect.runPromise(效果)
  expect(call).toBeDefined()
  const 输出 = await call!({ system: "s", prompt: "p" })
  expect(输出).toBe('{"edits":[]}')
  expect(记录.length).toBe(1)
  return 记录[0]
}

describe("校对调用：deepseek 关思考", () => {
  test("deepseek ⇒ 请求里带 thinking disabled", async () => {
    const 请求 = await 取请求("deepseek")
    expect(请求.providerOptions).toEqual({ deepseek: { thinking: { type: "disabled" } } })
  })

  test("deepseek ⇒ maxRetries 收到 1（默认 2 会把最坏墙钟放大三倍）", async () => {
    const 请求 = await 取请求("deepseek")
    expect(请求.maxRetries).toBe(1)
  })

  test("其他 provider ⇒ 不带 providerOptions（不认识的字段可能被上游拒绝）", async () => {
    const 请求 = await 取请求("openai")
    expect(请求.providerOptions).toBeUndefined()
  })

  test("system / prompt / temperature 照原样交给生成器", async () => {
    const 请求 = await 取请求("deepseek")
    expect(请求.system).toBe("s")
    expect(请求.prompt).toBe("p")
    expect(请求.temperature).toBe(0)
  })
})
