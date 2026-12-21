import { describe, expect, test } from "bun:test"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider"
import {
  createStubJudge,
  JUDGE_ERROR_REASON,
  JUDGE_INVALID_OUTPUT_REASON,
  JUDGE_TIMEOUT_REASON,
  JUDGE_UNAVAILABLE_REASON,
  normalizeJudgeVerdict,
  STUB_DEFAULT_VERDICT,
} from "../../src/personal-memory/judge"
import {
  createAiJudge,
  createAiJudgeFromModel,
  createJudgeModelCall,
  JUDGE_TIMEOUT_MS,
} from "../../src/personal-memory/judge-ai"
import type { JudgeInput, JudgeVerdict } from "../../src/personal-memory/types"

const INPUT: JudgeInput = {
  title: "先给结论",
  body: "回复时先给结论，再列依据，避免大段铺垫。",
  kind: "preference",
  knownNames: ["合成项目甲", "合成会话标题"],
}

const THREE_ALL_TRUE = { notFact: true, notStated: true, longLived: true } as const
const REDACTED_REASON = "模型判定理由含敏感信息，已替换为固定原因"

function makeModel(text: string) {
  const seen: string[] = []
  const result: LanguageModelV3GenerateResult = {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  }
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      seen.push(JSON.stringify(options.prompt))
      return result
    },
  })
  return { model, seen }
}

describe("judge · 确定性桩（FR-012）", () => {
  test("FR-012 默认桩对同一输入给出确定性的 pass 结果并记录调用", async () => {
    const judge = createStubJudge()
    const first = await judge.classify(INPUT)
    const second = await judge.classify(INPUT)
    expect(first).toEqual(STUB_DEFAULT_VERDICT)
    expect(second).toEqual(STUB_DEFAULT_VERDICT)
    expect(judge.calls.length).toBe(2)
    expect(judge.calls[0]).toEqual({
      title: INPUT.title,
      body: INPUT.body,
      kind: "preference",
      knownNames: ["合成项目甲", "合成会话标题"],
    })
  })

  test("FR-012 固定 verdict 每次返回克隆（调用方改结果不污染桩）", async () => {
    const verdict: JudgeVerdict = {
      nonFact: "blocked",
      modelFact: true,
      threeQuestions: { notFact: false, notStated: true, longLived: true },
      reason: "合成原因",
    }
    const judge = createStubJudge({ verdict })
    const first = await judge.classify(INPUT)
    if (first.threeQuestions === undefined) throw new Error("expected threeQuestions")
    Object.assign(first.threeQuestions, { longLived: false })
    const second = await judge.classify(INPUT)
    expect(second).toEqual(verdict)
    expect(first === second).toBe(false)
  })

  test("FR-012 verdicts 按调用顺序返回，超出后重复最后一条", async () => {
    const judge = createStubJudge({
      verdicts: [
        { nonFact: "pass", modelFact: false },
        { nonFact: "blocked", modelFact: true, reason: "合成第二条" },
      ],
    })
    expect(await judge.classify(INPUT)).toEqual({ nonFact: "pass", modelFact: false })
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "blocked",
      modelFact: true,
      reason: "合成第二条",
    })
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "blocked",
      modelFact: true,
      reason: "合成第二条",
    })
  })

  test("FR-012 自定义 classify 可注入结果与异常，优先于 verdict/verdicts", async () => {
    const calls: JudgeInput[] = []
    const judge = createStubJudge({
      verdict: { nonFact: "pass" },
      verdicts: [{ nonFact: "pass" }],
      classify: async (input) => {
        calls.push(input)
        return { nonFact: "blocked", modelFact: true, reason: "合成注入" }
      },
    })
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "blocked",
      modelFact: true,
      reason: "合成注入",
    })
    expect(calls.length).toBe(1)
    expect(judge.calls.length).toBe(1)

    const failing = createStubJudge({
      classify: () => {
        throw new Error("合成异常")
      },
    })
    const thrown = await failing.classify(INPUT).catch((error: unknown) => error)
    expect(thrown instanceof Error && thrown.message === "合成异常").toBe(true)
  })

  test("FR-012 normalizeJudgeVerdict 拒绝非法结构，并对矛盾/三问不通过保守判 blocked", () => {
    expect(normalizeJudgeVerdict(undefined)).toBe(null)
    expect(normalizeJudgeVerdict(null)).toBe(null)
    expect(normalizeJudgeVerdict([])).toBe(null)
    expect(normalizeJudgeVerdict({ nonFact: "maybe" })).toBe(null)
    expect(normalizeJudgeVerdict({ nonFact: "pass", modelFact: "false" })).toBe(null)
    expect(normalizeJudgeVerdict({ nonFact: "pass", reason: 1 })).toBe(null)
    expect(
      normalizeJudgeVerdict({
        nonFact: "pass",
        threeQuestions: { notFact: true, notStated: true },
      }),
    ).toBe(null)

    expect(normalizeJudgeVerdict({ nonFact: "pass", modelFact: false, reason: "方法" })).toEqual({
      nonFact: "pass",
      modelFact: false,
      reason: "方法",
    })
    expect(
      normalizeJudgeVerdict({ nonFact: "pass", reason: "字".repeat(100) })?.reason?.length,
    ).toBe(100)
    expect(normalizeJudgeVerdict({ nonFact: "pass", reason: "字".repeat(101) })).toBe(null)
    expect(normalizeJudgeVerdict({ nonFact: "blocked", modelFact: true })).toEqual({
      nonFact: "blocked",
      modelFact: true,
    })
    expect(normalizeJudgeVerdict({ nonFact: "pass", modelFact: true })).toEqual({
      nonFact: "blocked",
      modelFact: true,
    })
    expect(
      normalizeJudgeVerdict({
        nonFact: "pass",
        threeQuestions: { notFact: true, notStated: false, longLived: true },
        reason: "文档已写明",
      }),
    ).toEqual({
      nonFact: "blocked",
      threeQuestions: { notFact: true, notStated: false, longLived: true },
      reason: "文档已写明",
    })
  })
})

describe("judge-ai · 模型判定适配器（FR-012）", () => {
  test("FR-012 调用参数包含标题/正文/类别标签，不发送 knownNames", async () => {
    const received: { 系统: string; 用户: string }[] = []
    const judge = createAiJudge(() => async (input) => {
      received.push(input)
      return {
        nonFact: "pass",
        modelFact: false,
        threeQuestions: THREE_ALL_TRUE,
        reason: "合成模型结论",
      }
    })
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "pass",
      modelFact: false,
      threeQuestions: THREE_ALL_TRUE,
      reason: "合成模型结论",
    })
    expect(received.length).toBe(1)
    expect(received[0]?.系统.length > 0).toBe(true)
    expect(received[0]?.用户).toContain(JSON.stringify(INPUT.title))
    expect(received[0]?.用户).toContain(JSON.stringify(INPUT.body))
    expect(received[0]?.用户).toContain("偏好")
    expect(received[0]?.用户.includes("合成项目甲")).toBe(false)
    expect(received[0]?.用户.includes("合成会话标题")).toBe(false)
  })

  test("FR-012 createJudgeModelCall 复用既有模型出口：请求含 json 与字段名、解析输出", async () => {
    const { model, seen } = makeModel(
      JSON.stringify({
        nonFact: "pass",
        modelFact: false,
        threeQuestions: THREE_ALL_TRUE,
        reason: "通用方法偏好，不含事实",
      }),
    )
    const call = createJudgeModelCall(model)
    const raw = await call({ 系统: "系统提示", 用户: "用户提示" })
    expect(raw).toEqual({
      nonFact: "pass",
      modelFact: false,
      threeQuestions: THREE_ALL_TRUE,
      reason: "通用方法偏好，不含事实",
    })
    const prompt = seen[0] ?? ""
    expect(prompt.toLowerCase()).toContain("json")
    for (const key of [
      '\\"nonFact\\"',
      '\\"modelFact\\"',
      '\\"threeQuestions\\"',
      '\\"notFact\\"',
      '\\"notStated\\"',
      '\\"longLived\\"',
      '\\"reason\\"',
    ]) {
      expect(prompt).toContain(key)
    }
    expect(prompt).toContain("系统提示")
    expect(prompt).toContain("用户提示")
  })

  test("FR-012 createAiJudgeFromModel 端到端：模型输出 blocked 原样保留", async () => {
    const { model, seen } = makeModel(
      JSON.stringify({
        nonFact: "blocked",
        modelFact: true,
        threeQuestions: { notFact: false, notStated: true, longLived: true },
        reason: "涉及具体案件事实",
      }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "blocked",
      modelFact: true,
      threeQuestions: { notFact: false, notStated: true, longLived: true },
      reason: "涉及具体案件事实",
    })
    const prompt = seen[0] ?? ""
    expect(prompt).toContain(INPUT.title)
    expect(prompt).toContain(INPUT.body)
    expect(prompt.includes("合成项目甲")).toBe(false)
  })

  test("FR-012 模型输出字段缺失 ⇒ 固定原因 blocked（不泄漏正文）", async () => {
    const secret = "合成正文-SECRET-9191"
    const { model } = makeModel(JSON.stringify({ nonFact: "maybe", reason: secret }))
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify({ title: "标题", body: secret })
    expect(verdict).toEqual({
      nonFact: "blocked",
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
    expect(JSON.stringify(verdict).includes(secret)).toBe(false)
  })

  test("FR-013 模型返回 threeQuestions 任一 false ⇒ blocked 且保留三问", async () => {
    const threeQuestions = { notFact: true, notStated: false, longLived: true }
    const { model } = makeModel(
      JSON.stringify({
        nonFact: "pass",
        modelFact: false,
        threeQuestions,
        reason: "合成原因：平台已写明",
      }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "blocked",
      modelFact: false,
      threeQuestions,
      reason: "合成原因：平台已写明",
    })
  })

  test("FR-013 模型输出缺 threeQuestions ⇒ fail-closed blocked（非法结构）", async () => {
    const { model } = makeModel(
      JSON.stringify({ nonFact: "pass", modelFact: false, reason: "合成原因" }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "blocked",
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
  })

  test("FR-012 模型 reason 超 100 码点 ⇒ fail-closed blocked（非法结构）", async () => {
    const { model } = makeModel(
      JSON.stringify({
        nonFact: "pass",
        modelFact: false,
        threeQuestions: THREE_ALL_TRUE,
        reason: "字".repeat(101),
      }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "blocked",
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
  })

  test("FR-012 模型 reason 含敏感号码 ⇒ 固定原因替换且不泄漏原值", async () => {
    const phone = "13912345678"
    const { model } = makeModel(
      JSON.stringify({
        nonFact: "pass",
        modelFact: false,
        threeQuestions: THREE_ALL_TRUE,
        reason: `可参考联系人 ${phone}`,
      }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify({ title: "标题", body: "先给结论，再列依据。" })
    expect(verdict).toEqual({
      nonFact: "pass",
      modelFact: false,
      threeQuestions: THREE_ALL_TRUE,
      reason: REDACTED_REASON,
    })
    expect(JSON.stringify(verdict).includes(phone)).toBe(false)
  })

  test("FR-012 模型调用返回 undefined ⇒ 非法输出固定原因（区别于未配置模型）", async () => {
    const judge = createAiJudge(() => async () => undefined)
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "blocked",
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
  })

  test("FR-012 模型输出自相矛盾（pass + modelFact true）⇒ 保守 blocked", async () => {
    const { model } = makeModel(
      JSON.stringify({
        nonFact: "pass",
        modelFact: true,
        threeQuestions: THREE_ALL_TRUE,
      }),
    )
    const judge = createAiJudgeFromModel(() => model)
    const verdict = await judge.classify(INPUT)
    expect(verdict).toEqual({
      nonFact: "blocked",
      modelFact: true,
      threeQuestions: THREE_ALL_TRUE,
    })
  })

  test("FR-012 模型工厂返回 undefined（未配置模型）⇒ fail-closed blocked", async () => {
    const judge = createAiJudge(() => undefined)
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "blocked",
      reason: JUDGE_UNAVAILABLE_REASON,
    })
  })

  test("FR-012 模型工厂/调用抛错 ⇒ fail-closed blocked（固定原因、不泄漏敏感信息）", async () => {
    const secret = "合成异常-SECRET-7373"
    const factoryThrows = createAiJudge(() => {
      throw new Error(secret)
    })
    const a = await factoryThrows.classify({ title: "标题", body: secret })
    expect(a).toEqual({ nonFact: "blocked", reason: JUDGE_ERROR_REASON })
    expect(JSON.stringify(a).includes(secret)).toBe(false)

    const callRejects = createAiJudge(() => async () => {
      throw new Error(secret)
    })
    const b = await callRejects.classify({ title: "标题", body: secret })
    expect(b).toEqual({ nonFact: "blocked", reason: JUDGE_ERROR_REASON })
    expect(JSON.stringify(b).includes(secret)).toBe(false)

    const factoryAsyncRejects = createAiJudge(async () => {
      throw new Error(secret)
    })
    const c = await factoryAsyncRejects.classify({ title: "标题", body: secret })
    expect(c).toEqual({ nonFact: "blocked", reason: JUDGE_ERROR_REASON })
    expect(JSON.stringify(c).includes(secret)).toBe(false)
  })

  test("FR-012 判定超时默认 120s，且可注入调度器：触发后立即降级 blocked", async () => {
    expect(JUDGE_TIMEOUT_MS).toBe(120_000)
    let scheduledDelay = -1
    let scheduled = false
    let trigger: (() => void) | undefined
    const cancelCalls: number[] = []
    const judge = createAiJudge(
      () => () => new Promise(() => {}),
      {
        scheduleTimeout: (callback, delayMs) => {
          scheduled = true
          scheduledDelay = delayMs
          trigger = callback
          return () => {
            cancelCalls.push(1)
          }
        },
      },
    )
    const pending = judge.classify(INPUT)
    expect(scheduled).toBe(true)
    expect(scheduledDelay).toBe(120_000)
    expect(trigger !== undefined).toBe(true)
    trigger?.()
    expect(await pending).toEqual({
      nonFact: "blocked",
      reason: JUDGE_TIMEOUT_REASON,
    })
    expect(cancelCalls.length).toBe(1)
  })

  test("FR-012 正常返回后取消超时定时器；可自定义 timeoutMs", async () => {
    let delay = -1
    let cancelled = false
    const judge = createAiJudge(
      () => async () => ({
        nonFact: "pass",
        modelFact: false,
        threeQuestions: THREE_ALL_TRUE,
      }),
      {
        timeoutMs: 500,
        scheduleTimeout: (_callback, delayMs) => {
          delay = delayMs
          return () => {
            cancelled = true
          }
        },
      },
    )
    expect(await judge.classify(INPUT)).toEqual({
      nonFact: "pass",
      modelFact: false,
      threeQuestions: THREE_ALL_TRUE,
    })
    expect(delay).toBe(500)
    expect(cancelled).toBe(true)
  })

  test("FR-012 判定超时立即 abort 底层模型调用信号", async () => {
    let received: AbortSignal | undefined
    let trigger: (() => void) | undefined
    const judge = createAiJudge(
      () => async (input) => {
        received = input.signal
        return await new Promise((_, reject) => {
          input.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
        })
      },
      {
        scheduleTimeout: (callback) => {
          trigger = callback
          return () => {}
        },
      },
    )
    const pending = judge.classify(INPUT)
    await Promise.resolve()
    await Promise.resolve()
    expect(received !== undefined).toBe(true)
    expect(received?.aborted).toBe(false)
    trigger?.()
    expect(await pending).toEqual({ nonFact: "blocked", reason: JUDGE_TIMEOUT_REASON })
    expect(received?.aborted).toBe(true)
  })

  test("FR-012 外部取消进行中的判定：立即 abort 底层调用并快速返回 blocked", async () => {
    let received: AbortSignal | undefined
    let startedResolve: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const judge = createAiJudge(() => async (input) => {
      received = input.signal
      startedResolve?.()
      return await new Promise((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      })
    })
    const controller = new AbortController()
    const pending = judge.classify({ ...INPUT, signal: controller.signal })
    await started
    expect(received?.aborted).toBe(false)
    controller.abort()
    expect(await pending).toEqual({ nonFact: "blocked", reason: JUDGE_ERROR_REASON })
    expect(received?.aborted).toBe(true)
  })

  test("FR-012 已取消的 signal 不再启动 factory/底层模型调用", async () => {
    let factoryCalls = 0
    let callCalls = 0
    const judge = createAiJudge(() => {
      factoryCalls += 1
      return async () => {
        callCalls += 1
        return { nonFact: "pass", modelFact: false, threeQuestions: THREE_ALL_TRUE }
      }
    })
    const controller = new AbortController()
    controller.abort()
    expect(await judge.classify({ ...INPUT, signal: controller.signal })).toEqual({
      nonFact: "blocked",
      reason: JUDGE_ERROR_REASON,
    })
    expect(factoryCalls).toBe(0)
    expect(callCalls).toBe(0)
  })

  test("FR-012 createJudgeModelCall 将 signal 透传进底层 generateObject abortSignal 并随取消中止", async () => {
    let captured: AbortSignal | undefined
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        captured = options.abortSignal
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                nonFact: "pass",
                modelFact: false,
                threeQuestions: THREE_ALL_TRUE,
              }),
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        } satisfies LanguageModelV3GenerateResult
      },
    })
    const controller = new AbortController()
    const call = createJudgeModelCall(model)
    const result = await call({ 系统: "系统", 用户: "用户", signal: controller.signal })
    expect(captured !== undefined).toBe(true)
    expect(captured?.aborted).toBe(false)
    controller.abort()
    expect(captured?.aborted).toBe(true)
    expect((result as { nonFact?: unknown }).nonFact).toBe("pass")
  })
})
