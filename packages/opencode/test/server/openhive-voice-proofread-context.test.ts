/**
 * 语音校对出口的**实例上下文接线**（025 扩展，2026-12-13）。
 *
 * ## 这条用例钉的是什么
 *
 * `POST /openhive/voice/proofread` 是**普通 `HttpRouter` 出口**（不是 HttpApi 端点）。
 * 实测（最小复现，见下方 `构造期在、请求期缺`）：层里供上的服务在**构造期**取得到，
 * 在**请求期**取不到——所以处理函数里 `yield* Provider.Service` 一定死于
 * `Service not found: @opencode/Provider`，再被 fail-open 吞成「原文返回」。
 * 真栈里这条出口因此永远不校对（76ms 返回、`corrected:false`）——这就是本用例要钉的 bug。
 *
 * 正确接法（与 `project-assets.ts` 同一个先例）：
 * 1. `Provider.Service` 在**层构造期**捕获，请求期只用捕获到的对象；
 * 2. 请求期用 `InstanceStore.provide({ directory })` 把 `InstanceRef` 补进上下文——
 *    `Provider` 的状态是 `InstanceState.make` 的，缺 `InstanceRef` 一样 die；
 * 3. 目录取锚定层写好的 `x-opencode-directory`（没有则 `process.cwd()`，同上游 `defaultDirectory`）。
 *
 * 本文件**不碰真模型**：假 Provider 在 `getModel` 处就失败（`ModelNotFoundError`），
 * 只验证「调到了它、且跑在实例上下文里」。模型能不能改对是真栈验收的事。
 */

import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { User } from "@opencode-ai/core/user"
import { Context, Effect, Layer, Option } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { InstanceStore } from "../../src/project/instance-store"
import { ModelNotFoundError, Provider } from "../../src/provider/provider"
import { OpenhiveVoiceProofread, type 生成请求 } from "../../src/server/openhive/voice-proofread"
import type { 词表读取器 } from "../../src/server/openhive/voice-glossary-store"

/** 客户端契约：**写字面量，不 import 生产常量**（`#003-05`）。 */
const PROOFREAD = "/openhive/voice/proofread"

const 原句 = "现代工作的特点是肌肤持续不断的上下文切换。"

/** 实例上下文里才有的标记：假 InstanceStore 的 `provide` 把它塞进去，假 Provider 读它。 */
class 实例标记 extends Context.Service<实例标记, "在实例里">()("@test/实例标记") {}

interface 记录 {
  readonly getModel: Array<readonly [string, string]>
  readonly 目录: string[]
  /** 假 Provider 调 `getModel` 时能不能看见 `实例标记`（`undefined` = 根本没调到）。 */
  标记: "在" | "缺" | undefined
}

function 新记录(): 记录 {
  return { getModel: [], 目录: [], 标记: undefined }
}

/**
 * 假 Provider：只实现被用到的两个方法，其余在调用时直接 die
 * （真被调到了就说明接线跑偏，测试会立刻炸出来）。
 */
function 假模型服务(记录: 记录): Provider.Interface {
  const 未用 = () => Effect.die(new Error("假 Provider：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    list: 未用,
    getProvider: 未用,
    getModel: (providerID: ProviderV2.ID, modelID: ModelV2.ID) =>
      Effect.gen(function* () {
        记录.getModel.push([providerID, modelID])
        记录.标记 = Option.isSome(yield* Effect.serviceOption(实例标记)) ? "在" : "缺"
        return yield* new ModelNotFoundError({ providerID, modelID })
      }),
    getLanguage: 未用,
    closest: 未用,
    getSmallModel: 未用,
    defaultModel: 未用,
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的方法；其余是 die 桩。
  return 服务 as unknown as Provider.Interface
}

/** 假 InstanceStore：`provide` 记录目录并把 `实例标记` 补进上下文；其余方法不在本用例覆盖范围。 */
function 假实例库(记录: 记录): InstanceStore.Interface {
  const 未用 = () => Effect.die(new Error("假 InstanceStore：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    load: 未用,
    reload: 未用,
    dispose: 未用,
    disposeDirectory: 未用,
    disposeAll: 未用,
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      记录.目录.push(input.directory)
      return effect.pipe(Effect.provideService(实例标记, "在实例里"))
    },
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现 `provide`；其余是 die 桩。
  return 服务 as unknown as InstanceStore.Interface
}

/** 请求期的身份（真身份门就是请求期中间件；这里只放一个固定用户）。 */
const 假用户 = { id: "aaaaaaaa-2222-4222-8222-222222222222" }
const 假身份层 = HttpRouter.middleware<{ requires: never; handles: never }>()(
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 本出口只读 `User` 的「在不在」，不读字段。
  Effect.succeed((effect) => Effect.provideService(effect, User.Service, 假用户 as User.Info)),
).layer

type 路由要求 =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

function 构建<A, E, R extends 路由要求>(层: Layer.Layer<A, E, R>) {
  return HttpRouter.toWebHandler(OpenhiveVoiceProofread.routes.pipe(Layer.provide(层)), {
    disableLogger: true,
  }).handler
}

/** 正常形态：Provider ＋ 实例库 ＋ 身份。 */
function 应用(记录: 记录) {
  return 构建(
    Layer.mergeAll(
      Layer.succeed(Provider.Service, 假模型服务(记录)),
      Layer.succeed(InstanceStore.Service, 假实例库(记录)),
      假身份层,
    ),
  )
}

/** 只挂路由子集的测试：没有实例库层（`serviceOption` 取不到 ⇒ 不补上下文）。 */
function 无实例库(记录: 记录) {
  return 构建(Layer.mergeAll(Layer.succeed(Provider.Service, 假模型服务(记录)), 假身份层))
}

/** 没有 Provider 层（`serviceOption` 取不到 ⇒ 模型不可用）。 */
function 无模型(记录: 记录) {
  return 构建(Layer.mergeAll(Layer.succeed(InstanceStore.Service, 假实例库(记录)), 假身份层))
}

/** 没有身份中间件（`User.Service` 缺席 ⇒ 401）。 */
function 无身份(记录: 记录) {
  return 构建(
    Layer.mergeAll(
      Layer.succeed(Provider.Service, 假模型服务(记录)),
      Layer.succeed(InstanceStore.Service, 假实例库(记录)),
    ),
  )
}

function 请求(目录?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  // 头只能放 ASCII：目录按上游口径编码后发（`instance-context.ts` 也这样解码）。
  if (目录 !== undefined) headers["x-opencode-directory"] = encodeURIComponent(目录)
  return new Request(new URL(PROOFREAD, "http://localhost"), {
    method: "POST",
    headers,
    body: JSON.stringify({ text: 原句, providerID: "deepseek", modelID: "deepseek-flash" }),
  })
}

/** `toWebHandler` 的处理器形参（第二个参数是请求上下文，本文件不需要内容，给空上下文）。 */
type 处理器 = Awaited<ReturnType<typeof 应用>>

async function 回包(handler: 处理器) {
  const response = await handler(请求("/沙箱/属主/项目"), Context.empty())
  const text = await response.text()
  // 401 是空体（不拿 JSON 冒充错误），所以只在有体时解析。
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) }
}

describe("语音校对出口：实例上下文", () => {
  test("按请求头的目录补实例上下文，并在里面解析模型（真 bug：请求期取不到层服务）", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(应用(记录))

    expect(status).toBe(200)
    expect(body).toEqual({ text: 原句, corrected: false })
    // ① Provider 是**构造期捕获**的：请求期 `yield* Provider.Service` 在普通出口里必然缺。
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
    // ② 目录来自请求头；③ 解析**跑在** `InstanceStore.provide` 的作用域里（标记可见）。
    expect(记录.目录).toEqual(["/沙箱/属主/项目"])
    expect(记录.标记).toBe("在")
  })

  test("请求没带目录头 ⇒ 用 process.cwd()（同上游 defaultDirectory 的兜底）", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录)

    const response = await handler(
      new Request(new URL(PROOFREAD, "http://localhost"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: 原句, providerID: "deepseek", modelID: "deepseek-flash" }),
      }),
      Context.empty(),
    )

    expect(response.status).toBe(200)
    expect(记录.目录).toEqual([process.cwd()])
  })

  test("没有 InstanceStore（只挂路由子集的测试）⇒ 照常解析，不补上下文也不炸", async () => {
    const 记录 = 新记录()
    const { status } = await 回包(无实例库(记录))

    expect(status).toBe(200)
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
    expect(记录.标记).toBe("缺")
    expect(记录.目录).toEqual([])
  })

  test("没有 Provider ⇒ 200 + 原文（fail-open，不炸）", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(无模型(记录))

    expect(status).toBe(200)
    expect(body).toEqual({ text: 原句, corrected: false })
    // 实例上下文照进（`在实例内` 与「有没有 Provider」是两件事），但解析结果必是 undefined。
    expect(记录.目录).toEqual(["/沙箱/属主/项目"])
  })

  test("没有身份 ⇒ 401，且连 Provider 都不碰", async () => {
    const 记录 = 新记录()
    const { status } = await 回包(无身份(记录))

    expect(status).toBe(401)
    expect(记录.getModel).toEqual([])
    expect(记录.目录).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 032 T013 · 校对自动使用数据库词表（项目 → 全局 → 请求 → 环境）
// ---------------------------------------------------------------------------

/** 能解析到语言模型的假 Provider：真正返回的文本由注入的假 `生成` 接缝接管，不触网。 */
function 成功模型服务(): Provider.Interface {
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

interface 词表应用选项 {
  readonly 读取词表?: 词表读取器
  readonly 生成: (请求: 生成请求) => Promise<{ text: string }>
}

/** 带可注入 `读取词表` 与假 `生成` 的路由（层里只有 Provider / InstanceStore / 身份，没有 DB）。 */
function 词表应用(选项: 词表应用选项) {
  const 记录 = 新记录()
  return HttpRouter.toWebHandler(
    OpenhiveVoiceProofread.建路由({
      ...(选项.读取词表 === undefined ? {} : { 读取词表: 选项.读取词表 }),
      生成: 选项.生成,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Provider.Service, 成功模型服务()),
          Layer.succeed(InstanceStore.Service, 假实例库(记录)),
          假身份层,
        ),
      ),
    ),
    { disableLogger: true },
  ).handler
}

function 捕获生成() {
  const 提示词: string[] = []
  const 生成 = async (请求: 生成请求) => {
    提示词.push(请求.prompt)
    return { text: '{"edits":[]}' }
  }
  return { 提示词, 生成 }
}

function 校对请求(体: Record<string, unknown>, 目录 = "/沙箱/属主/项目") {
  return new Request(new URL(PROOFREAD, "http://localhost"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-opencode-directory": encodeURIComponent(目录),
    },
    body: JSON.stringify({ providerID: "deepseek", modelID: "deepseek-flash", ...体 }),
  })
}

async function 发校对(
  handler: Awaited<ReturnType<typeof 词表应用>>,
  体: Record<string, unknown>,
) {
  const response = await handler(校对请求(体), Context.empty())
  const text = await response.text()
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) }
}

async function 在环境词表(值: string | undefined, 跑: () => Promise<void>) {
  const 键 = "OPENHIVE_VOICE_GLOSSARY"
  const 原 = process.env[键]
  if (值 === undefined) delete process.env[键]
  else process.env[键] = 值
  try {
    await 跑()
  } finally {
    if (原 === undefined) delete process.env[键]
    else process.env[键] = 原
  }
}

/** 从捕获的提示词里取出【专名词表】那一行的词条（空表时提示词里没有该块）。 */
function 提示词表(提示词: string): string[] {
  const 行 = 提示词.split("\n")
  const 位置 = 行.findIndex((项) => 项.startsWith("【专名词表"))
  if (位置 === -1) return []
  const 词行 = 行[位置 + 1] ?? ""
  return 词行 === "" ? [] : 词行.split("、")
}

describe("语音校对出口：自动使用数据库词表（032 T013）", () => {
  test("[032][FR-017][FR-021] 合并顺序为项目→全局→请求→环境并去重；读取器收到登录用户与请求", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const 收到: Array<{ userId: string; 目录: string | undefined }> = []
    const handler = 词表应用({
      生成,
      读取词表: {
        read: (request, userId) => {
          收到.push({ userId, 目录: request.headers["x-opencode-directory"] })
          return Effect.succeed({ project: ["甲项目词", "共享词"], global: ["共享词", "乙全局词"] })
        },
      },
    })

    await 在环境词表("丙请求词，丁环境词", async () => {
      const { status, body } = await 发校对(handler, { text: 原句, glossary: ["乙全局词", "丙请求词"] })
      expect(status).toBe(200)
      expect(body).toEqual({ text: 原句, corrected: false })
    })

    expect(提示词).toHaveLength(1)
    expect(提示词表(提示词[0])).toEqual(["甲项目词", "共享词", "乙全局词", "丙请求词", "丁环境词"])
    expect(收到).toEqual([{ userId: 假用户.id, 目录: encodeURIComponent("/沙箱/属主/项目") }])
  })

  test("[032][FR-017] 前端不传 glossary 时仍自动用项目词与全局词", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({
      生成,
      读取词表: {
        read: () => Effect.succeed({ project: ["项目专名"], global: ["全局专名"] }),
      },
    })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 发校对(handler, { text: 原句 })
      expect(status).toBe(200)
      expect(body).toEqual({ text: 原句, corrected: false })
    })

    expect(提示词表(提示词[0])).toEqual(["项目专名", "全局专名"])
  })

  test("[032][FR-018] 词表变化后下一次请求立即使用最新词表（无缓存陈旧值）", async () => {
    const { 提示词, 生成 } = 捕获生成()
    let 当前 = { project: ["旧项目词"], global: ["旧全局词"] }
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed(当前) },
    })

    await 在环境词表(undefined, async () => {
      const 第1次 = await 发校对(handler, { text: 原句 })
      expect(第1次.status).toBe(200)
      当前 = { project: ["新项目词"], global: ["新全局词"] }
      const 第2次 = await 发校对(handler, { text: 原句 })
      expect(第2次.status).toBe(200)
    })

    expect(提示词).toHaveLength(2)
    expect(提示词表(提示词[0])).toEqual(["旧项目词", "旧全局词"])
    expect(提示词表(提示词[1])).toEqual(["新项目词", "新全局词"])
  })

  test("[032][FR-017] 项目词优先，合并超过 2000 条按上限截断（请求词补位）", async () => {
    const 项目词 = Array.from({ length: 1000 }, (_, i) => `项目词${String(i).padStart(3, "0")}`)
    const 全局词 = Array.from({ length: 999 }, (_, i) => `全局词${String(i).padStart(3, "0")}`)
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed({ project: 项目词, global: 全局词 }) },
    })

    await 在环境词表("环境被截词", async () => {
      const { status } = await 发校对(handler, { text: 原句, glossary: ["请求被截词"] })
      expect(status).toBe(200)
    })

    const 表 = 提示词表(提示词[0])
    expect(表).toHaveLength(2000)
    expect(表.slice(0, 1000)).toEqual(项目词)
    expect(表.slice(1000, 1999)).toEqual(全局词)
    expect(表[1999]).toBe("请求被截词")
    expect(表).not.toContain("环境被截词")
  })

  test("[032][FR-019][FR-021] 词表读取异常 ⇒ 200 原文且旧请求/环境词表照常生效（不 500）", async () => {
    const { 提示词, 生成 } = 捕获生成()
    let 调用 = 0
    const handler = 词表应用({
      生成,
      读取词表: {
        read: () => {
          调用++
          return Effect.die(new Error("voice_glossary 读取故障"))
        },
      },
    })

    await 在环境词表("环境词甲，环境词乙", async () => {
      const { status, body } = await 发校对(handler, { text: 原句, glossary: ["请求词甲", "环境词甲"] })
      expect(status).toBe(200)
      expect(body).toEqual({ text: 原句, corrected: false })
    })

    expect(调用).toBe(1)
    expect(提示词表(提示词[0])).toEqual(["请求词甲", "环境词甲", "环境词乙"])
  })

  test("[032][FR-006] 读取器只给全局词（非成员语义）⇒ 提示词仅含全局词，不含项目词", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({
      生成,
      读取词表: {
        read: () => Effect.succeed({ project: [], global: ["全局可读词"] }),
      },
    })

    await 在环境词表(undefined, async () => {
      const { status } = await 发校对(handler, { text: 原句 })
      expect(status).toBe(200)
    })

    expect(提示词表(提示词[0])).toEqual(["全局可读词"])
  })

  test("[032][FR-019][FR-021] 无数据库/实例层且未注入读取器 ⇒ 空词表与既有基线一致", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({ 生成 })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 发校对(handler, { text: 原句 })
      expect(status).toBe(200)
      expect(body).toEqual({ text: 原句, corrected: false })
    })

    expect(提示词).toEqual([原句])
  })

  test("[032][FR-020] 数据库词表沿用既有校对提示词护栏（专名词表保护说明与待校对文本分隔）", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({
      生成,
      读取词表: {
        read: () => Effect.succeed({ project: ["项目专名"], global: [] }),
      },
    })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 发校对(handler, { text: 原句 })
      expect(status).toBe(200)
      expect(body).toEqual({ text: 原句, corrected: false })
    })

    const 提示 = 提示词[0]
    expect(提示).toContain(
      "【专名词表（与词表音近的听写词应改为最接近的词表写法：优先选与听写词长度最接近的词表项，不无故扩写或加字；原文已逐字出现的词表词必须原样保留，不替换成其他词表项，也不要标〔?原词〕）】",
    )
    expect(提示).toContain("【待校对文本】")
    expect(提示).toContain("项目专名")
    expect(提示).toContain(原句)
  })

  test("[032][FR-021] 旧请求 glossary 与环境变量兼容（无数据库词表时行为不变）", async () => {
    const { 提示词, 生成 } = 捕获生成()
    const handler = 词表应用({ 生成 })

    await 在环境词表("环境词甲，环境词乙", async () => {
      const { status } = await 发校对(handler, {
        text: 原句,
        glossary: [" 请求词甲 ", "环境词甲", "请求词甲"],
      })
      expect(status).toBe(200)
    })

    expect(提示词表(提示词[0])).toEqual(["请求词甲", "环境词甲", "环境词乙"])
  })
})
