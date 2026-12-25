import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  currentVoiceModel,
  prewarmVoiceModelSource,
  registerVoiceModelSource,
  清空语音模型来源,
  重置语音模型来源仅测试,
  type VoiceModelRef,
  type VoiceModelSource,
} from "./model-source"

/**
 * 模型来源注册表（030 T004 / 契约 §4）。
 *
 * ## 这一条真正在测什么
 *
 * 共享层只保留「当前模型解析器」这一个入口：
 * - 未登记 ⇒ `currentVoiceModel()` 为 undefined；
 * - 登记后实时调用 source 求值（不缓存结果、不复制 `local.model.current()` 规则）；
 * - 后登记覆盖先登记；注销函数只清理自己那一次登记，旧注销不能误清后来者；
 * - source 返回 undefined 原样透传；
 * - 登记即预热一次、活动来源变化可用 `prewarmVoiceModelSource()` 刷新回退缓存（FR-010）；
 * - `清空语音模型来源()` 生产安全重置，清掉登记与回退（换用户/换项目）。
 *
 * 不读持久化键、不依赖 `local.model` 上下文、不依赖 DOM。
 */

const unregisters: Array<() => void> = []

/** 登记并纳入 afterEach 兜底清理，避免用例中途断言失败污染后续用例。 */
function register(source: VoiceModelSource): () => void {
  const unregister = registerVoiceModelSource(source)
  unregisters.push(unregister)
  return unregister
}

function model(providerID: string, modelID: string): VoiceModelRef {
  return { providerID, modelID }
}

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister()
  重置语音模型来源仅测试()
})

describe("登记与读取", () => {
  test("未登记时 currentVoiceModel() 为 undefined", () => {
    expect(currentVoiceModel()).toBe(undefined)
  })

  test("登记后 currentVoiceModel() 返回 source 解析出的模型", () => {
    const ref = model("openai", "gpt-4o")
    register(() => ref)
    expect(currentVoiceModel()).toEqual(ref)
  })

  test("source 返回 undefined 时 currentVoiceModel() 透传 undefined", () => {
    register(() => undefined)
    expect(currentVoiceModel()).toBe(undefined)
  })
})

describe("注销", () => {
  test("注销后回退最近成功解析；来源未解析时仍为 undefined", () => {
    register(() => model("openai", "gpt-4o"))
    const unregister = register(() => undefined)
    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))

    清空语音模型来源()
    register(() => undefined)
    expect(currentVoiceModel()).toBe(undefined)
  })

  test("注销后不再调用已注销的 source：保留最近解析回退（FR-010）", () => {
    let calls = 0
    const unregister = register(() => {
      calls++
      return model("openai", "gpt-4o")
    })
    // 登记即预热调用一次，显式读取再调用一次。
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    expect(calls).toBe(2)

    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    expect(calls).toBe(2)
  })

  test("重复调用同一个注销函数幂等", () => {
    const unregister = register(() => model("openai", "gpt-4o"))
    unregister()
    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
  })
})

describe("重复登记以后登记者为准", () => {
  test("后登记覆盖先登记", () => {
    const first = model("openai", "gpt-4o")
    const second = model("anthropic", "claude")
    register(() => first)
    register(() => second)
    expect(currentVoiceModel()).toEqual(second)
  })

  test("旧注销不误清后来者", () => {
    const first = model("openai", "gpt-4o")
    const second = model("anthropic", "claude")
    const unregisterFirst = register(() => first)
    register(() => second)

    unregisterFirst()
    expect(currentVoiceModel()).toEqual(second)
  })

  test("新注销后回到最近一次成功解析（而非更早登记）", () => {
    register(() => model("openai", "gpt-4o"))
    const unregisterSecond = register(() => model("anthropic", "claude"))

    unregisterSecond()
    expect(currentVoiceModel()).toEqual(model("anthropic", "claude"))
  })

  test("同一个 source 重新登记：旧注销不误清新登记", () => {
    let ref = model("openai", "gpt-4o")
    const source: VoiceModelSource = () => ref
    const unregisterFirst = register(source)
    register(source)

    ref = model("openai", "gpt-4o-mini")
    unregisterFirst()
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o-mini" })
  })

  test("登记顺序决定当前来源：最后登记的生效", () => {
    const order: string[] = []
    register(() => {
      order.push("a")
      return model("p", "a")
    })
    register(() => {
      order.push("b")
      return model("p", "b")
    })
    register(() => {
      order.push("c")
      return model("p", "c")
    })

    expect(currentVoiceModel()).toEqual({ providerID: "p", modelID: "c" })
    // 登记即预热：每次登记都会调用 source 一次；随后读取当前只调用最后登记的来源。
    expect(order).toEqual(["a", "b", "c", "c"])
  })
})

describe("最近成功解析值回退 [FR-010]", () => {
  test("解析成功后注销：回退保留最近模型，且不再调用已注销 getter", () => {
    let calls = 0
    const unregister = register(() => {
      calls++
      return model("openai", "gpt-4o")
    })

    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    expect(calls).toBe(2) // 登记预热 + 第一次显式读取
  })

  test("从未解析成功：注销后仍为 undefined", () => {
    const unregister = register(() => undefined)
    expect(currentVoiceModel()).toBe(undefined)
    unregister()
    expect(currentVoiceModel()).toBe(undefined)
  })

  test("登记即预热：未显式读取 currentVoiceModel 就注销，仍保留最近模型（FR-010）", () => {
    const unregister = register(() => model("openai", "gpt-4o"))
    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
  })

  test("活动模型变化后 prewarm 刷新回退；注销沿用最新模型（FR-010）", () => {
    let ref: VoiceModelRef | undefined = model("openai", "gpt-4o")
    const unregister = register(() => ref)
    ref = model("anthropic", "claude")
    prewarmVoiceModelSource()
    expect(currentVoiceModel()).toEqual(model("anthropic", "claude"))
    unregister()
    expect(currentVoiceModel()).toEqual(model("anthropic", "claude"))
  })

  test("模型切换为未选（undefined）时 prewarm 不擦除已预热回退", () => {
    let ref: VoiceModelRef | undefined = model("openai", "gpt-4o")
    const unregister = register(() => ref)
    ref = undefined
    prewarmVoiceModelSource()
    expect(currentVoiceModel()).toBe(undefined)
    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
  })

  test("无活动登记时 prewarm 无操作；从未解析成功始终为 undefined", () => {
    prewarmVoiceModelSource()
    expect(currentVoiceModel()).toBe(undefined)

    const 未选 = register(() => undefined)
    prewarmVoiceModelSource()
    未选()
    expect(currentVoiceModel()).toBe(undefined)
  })

  test("生产安全重置：清空登记与回退缓存", () => {
    register(() => model("openai", "gpt-4o"))
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))

    清空语音模型来源()
    expect(currentVoiceModel()).toBe(undefined)

    // 重置后旧来源不再被查询；重新登记/注销才不会带回旧用户模型。
    let calls = 0
    const unregister = register(() => {
      calls++
      return model("anthropic", "claude")
    })
    expect(calls).toBe(1)
    unregister()
    expect(currentVoiceModel()).toEqual(model("anthropic", "claude"))
  })

  test("新登记覆盖旧回退：活动来源实时优先，解析成功后更新回退", () => {
    const 旧 = register(() => model("openai", "gpt-4o"))
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
    旧()
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })

    const 新 = register(() => model("anthropic", "claude"))
    expect(currentVoiceModel()).toEqual({ providerID: "anthropic", modelID: "claude" })
    新()
    expect(currentVoiceModel()).toEqual({ providerID: "anthropic", modelID: "claude" })
  })

  test("活动来源返回 undefined：按未解析透传，不回落旧缓存也不擦除旧缓存", () => {
    const 旧 = register(() => model("openai", "gpt-4o"))
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
    旧()

    const 新 = register(() => undefined)
    expect(currentVoiceModel()).toBe(undefined)
    新()
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
  })

  test("活动来源抛错：按未解析返回 undefined，不擦除旧缓存", () => {
    const 旧 = register(() => model("openai", "gpt-4o"))
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
    旧()

    const 坏 = register(() => {
      throw new Error("model getter boom")
    })
    expect(() => currentVoiceModel()).not.toThrow()
    expect(currentVoiceModel()).toBe(undefined)
    坏()
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
  })

  test("同一来源重新解析成新值后覆盖旧缓存；随后返回 undefined 不擦除最近的合法值", () => {
    let ref: VoiceModelRef | undefined = model("openai", "gpt-4o")
    const unregister = register(() => ref)

    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o"))
    ref = model("openai", "gpt-4o-mini")
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o-mini"))
    ref = undefined
    expect(currentVoiceModel()).toBe(undefined)

    unregister()
    expect(currentVoiceModel()).toEqual(model("openai", "gpt-4o-mini"))
  })
})

describe("每次读取实时求值", () => {
  test("source 每次读取都会重新调用，不缓存结果", () => {
    let current: VoiceModelRef | undefined = model("openai", "gpt-4o")
    let calls = 0
    register(() => {
      calls++
      return current
    })

    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
    expect(calls).toBe(2) // 登记预热一次 + 本次读取一次

    current = model("anthropic", "claude")
    expect(currentVoiceModel()).toEqual({ providerID: "anthropic", modelID: "claude" })
    expect(calls).toBe(3)

    current = undefined
    expect(currentVoiceModel()).toBe(undefined)
    expect(calls).toBe(4)
  })

  test("source 返回 undefined 后再次返回模型也能即时反映", () => {
    let ref: VoiceModelRef | undefined
    register(() => ref)

    expect(currentVoiceModel()).toBe(undefined)
    ref = model("openai", "gpt-4o")
    expect(currentVoiceModel()).toEqual({ providerID: "openai", modelID: "gpt-4o" })
  })
})

describe("生产接线（静态守卫：删掉接线必须红）", () => {
  const 读 = (相对路径: string) => readFileSync(new URL(相对路径, import.meta.url), "utf8")

  test("ai-session-slot：登记当前模型来源，并在活动模型变化时重新登记/预热", () => {
    const 源 = 读("../ai-session/ai-session-slot.tsx")
    // 模型来源在 effect 里随 `现在认的模型` 重新登记（登记即预热，换项目清空后也能重新接上）。
    expect(源.includes("registerVoiceModelSource(现在认的模型)")).toBe(true)
    expect(源.includes("createEffect(() => {")).toBe(true)
    expect(源.includes("现在认的模型()")).toBe(true)
    expect(源.includes("注销语音模型来源?.()")).toBe(true)
  })

  test("workspace-entry：工作区卸载与换项目都清空语音模型来源", () => {
    const 源 = 读("../workspace/workspace-entry.tsx")
    const 调用 = 源.match(/清空语音模型来源\(\)/g) ?? []
    expect(调用.length).toBeGreaterThanOrEqual(2)
  })
})
