/**
 * 语音结构：单人口述段落排版（031 / T008）。
 *
 * 这里钉的是：
 * 1. 纯校验：结果只允许在原文基础上插入 `\n`；任何非换行字符被删/改/增/调序 ⇒ failed 保原文（FR-007）；
 * 2. 模型输出解析与 fail-open：坏 JSON / 形状非法 / 抛错 / 超时 / 校验失败 ⇒ failed 保原文（FR-025）；
 * 3. 提示词上下文：原文与专名词表送达模型（FR-007 / FR-027）；
 * 4. HTTP 出口接线：鉴权 401、入参 400、空/超长不碰模型、实例上下文与 provider/model 解析复用、
 *    模型不可用 fail-open（FR-025）。
 *
 * 不碰真模型、不发网络请求；所有模型调用都是假 `call` 或失败桩。
 */

import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { User } from "@opencode-ai/core/user"
import { Context, Effect, Layer, Option } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { InstanceStore } from "../../src/project/instance-store"
import { ModelNotFoundError, Provider } from "../../src/provider/provider"
import { MAX_INPUT_CHARS } from "../../src/server/openhive/voice-proofread"
import {
  OpenhiveVoiceStructure,
  parseParagraph,
  paragraph,
  校验段落排版,
  段落系统提示,
} from "../../src/server/openhive/voice-structure"

const 原句 = "今天上午我们开了会。会上决定下午去现场。现场情况比较复杂。"

// ---------------------------------------------------------------------------
// 纯校验：只允许插入换行
// ---------------------------------------------------------------------------

describe("校验段落排版：只允许插入换行 [FR-007]", () => {
  test("[FR-007] 原样返回 ⇒ unchanged + 原文", () => {
    expect(校验段落排版(原句, 原句)).toEqual({ status: "unchanged", text: 原句 })
  })

  test("[FR-007] 只插入单个或连续换行（段落分隔/空行）⇒ formatted + 新文本", () => {
    const 单换行 = "今天上午我们开了会。\n会上决定下午去现场。现场情况比较复杂。"
    const 空行 = "今天上午我们开了会。\n\n会上决定下午去现场。\n\n现场情况比较复杂。"
    expect(校验段落排版(原句, 单换行)).toEqual({ status: "formatted", text: 单换行 })
    expect(校验段落排版(原句, 空行)).toEqual({ status: "formatted", text: 空行 })
  })

  test("[FR-007] 原文已有换行：保留原换行并追加新换行 ⇒ formatted", () => {
    const 原文 = "第一段。\n第二段。"
    const 结果 = "第一段。\n\n第二段。\n"
    expect(校验段落排版(原文, 结果)).toEqual({ status: "formatted", text: 结果 })
  })

  test("[FR-007] 在任何位置插入换行都合法（开头/词间/结尾）", () => {
    for (const 结果 of [`\n${原句}`, "今天上午\n我们开了会。会上决定下午去现场。现场情况比较复杂。", `${原句}\n`]) {
      expect(校验段落排版(原句, 结果)).toEqual({ status: "formatted", text: 结果 })
    }
  })

  test("[FR-007] 删除 / 改写 / 新增 / 调序任何非换行字符 ⇒ failed 且保留原文", () => {
    const 原文 = "今天开会。明天出发。"
    const 非法 = [
      "今天开会。明天出。", // 删除
      "今天开会。明日出发。", // 改写
      "今天开会。明天就出发。", // 新增
      "明天出发。今天开会。", // 调序
      "附：今天开会。明天出发。", // 前缀新增
      "今天开会。明天出发。附", // 后缀新增
      "今天开会。明天出发。\r\n", // 插入非 \n 控制符
      "今天开会。明天出发", // 末尾删除标点
    ]
    for (const 候选 of 非法) {
      expect(校验段落排版(原文, 候选)).toEqual({ status: "failed", text: 原文 })
    }
  })

  test("[FR-007] 原文已有换行：删除或挪动原换行 ⇒ failed 且保留原文", () => {
    const 原文 = "第一段。\n第二段。"
    expect(校验段落排版(原文, "第一段。第二段。")).toEqual({ status: "failed", text: 原文 })
    expect(校验段落排版(原文, "第一段。第二段。\n")).toEqual({ status: "failed", text: 原文 })
    expect(校验段落排版(原文, "第一段。\n第二段。\n")).toEqual({ status: "formatted", text: "第一段。\n第二段。\n" })
  })

  test("[FR-007] 候选结果为空串而原文非空 ⇒ failed 且保留原文", () => {
    expect(校验段落排版(原句, "")).toEqual({ status: "failed", text: 原句 })
  })
})

// ---------------------------------------------------------------------------
// 模型输出 JSON 解析
// ---------------------------------------------------------------------------

describe("parseParagraph：只认 {\"text\":\"...\"} [FR-007][FR-027]", () => {
  test("[FR-007][FR-027] 干净 JSON 解析出 text", () => {
    expect(parseParagraph('{"text":"第一段。\\n\\n第二段。"}')).toBe("第一段。\n\n第二段。")
  })

  test("[FR-007] 代码围栏与前后解释里夹着的 JSON 仍能取出", () => {
    const 输出 = '排版结果如下：\n```json\n{"text":"第一段。\\n第二段。"}\n```\n以上。'
    expect(parseParagraph(输出)).toBe("第一段。\n第二段。")
  })

  test("[FR-007] text 里含花括号/引号也能正确解析", () => {
    expect(parseParagraph('{"text":"含 } 和 \\" 的原文"}')).toBe('含 } 和 " 的原文')
  })

  test("[FR-007][FR-025] 非 JSON / 缺 text / text 非字符串 / 数组 ⇒ undefined", () => {
    expect(parseParagraph("已经排好版了。")).toBeUndefined()
    expect(parseParagraph("{}")).toBeUndefined()
    expect(parseParagraph('{"text":1}')).toBeUndefined()
    expect(parseParagraph('{"text":null}')).toBeUndefined()
    expect(parseParagraph('["第一段"]')).toBeUndefined()
    expect(parseParagraph('{"text":"没闭合"')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// paragraph 纯函数：模型调用 + 严格校验 + fail-open
// ---------------------------------------------------------------------------

describe("paragraph：模型调用与 fail-open [FR-007][FR-025][FR-027]", () => {
  test("[FR-007] 合法插入换行 ⇒ formatted + 新文本", async () => {
    const 结果 = await paragraph({
      text: 原句,
      call: async () => '{"text":"今天上午我们开了会。\\n\\n会上决定下午去现场。现场情况比较复杂。"}',
    })
    expect(结果).toEqual({
      status: "formatted",
      text: "今天上午我们开了会。\n\n会上决定下午去现场。现场情况比较复杂。",
    })
  })

  test("[FR-007] 模型原样返回（未插入换行）⇒ unchanged + 原文", async () => {
    const 结果 = await paragraph({ text: 原句, call: async () => JSON.stringify({ text: 原句 }) })
    expect(结果).toEqual({ status: "unchanged", text: 原句 })
  })

  test("[FR-007] 模型改写 / 删除 / 新增非换行字符 ⇒ failed + 原文", async () => {
    const 坏输出 = [
      '{"text":"今天上午我们开了会。\\n会上决定下午去现场。现场情况比较简单。"}', // 改写
      '{"text":"今天上午我们开了会。\\n会上决定下午去现场。"}', // 删除
      '{"text":"今天上午我们开了会。\\n\\n会上决定下午去现场。现场情况非常复杂。"}', // 新增
    ]
    for (const 输出 of 坏输出) {
      expect(await paragraph({ text: 原句, call: async () => 输出 })).toEqual({ status: "failed", text: 原句 })
    }
  })

  test("[FR-027] 模型改变段落结构模板（返回非 text 数组/别名字段）⇒ failed + 原文", async () => {
    for (const 输出 of ['{"paragraphs":["今天上午我们开了会。"]}', '{"content":"今天上午我们开了会。"}', "今天上午我们开了会。"]) {
      expect(await paragraph({ text: 原句, call: async () => 输出 })).toEqual({ status: "failed", text: 原句 })
    }
  })

  test("[FR-025] 模型抛错 / 超时中止 ⇒ failed + 原文", async () => {
    const 抛错 = await paragraph({
      text: 原句,
      call: async () => {
        throw new Error("ECONNRESET")
      },
    })
    expect(抛错).toEqual({ status: "failed", text: 原句 })

    const 超时 = await paragraph({
      text: 原句,
      call: async () => {
        throw new DOMException("The operation was aborted.", "AbortError")
      },
    })
    expect(超时).toEqual({ status: "failed", text: 原句 })
  })

  test("[FR-025] 空 / 仅空白文本不调模型 ⇒ unchanged + 原文", async () => {
    for (const text of ["", "   ", "\n\n \t"]) {
      let 调用次数 = 0
      const 结果 = await paragraph({
        text,
        call: async () => {
          调用次数++
          return JSON.stringify({ text })
        },
      })
      expect(结果).toEqual({ status: "unchanged", text })
      expect(调用次数).toBe(0)
    }
  })

  test(`[FR-025] 超长文本（沿用校对上限 ${MAX_INPUT_CHARS}）不调模型、不截断 ⇒ failed + 原文`, async () => {
    let 调用次数 = 0
    const 超长 = "字".repeat(MAX_INPUT_CHARS + 1)
    const 结果 = await paragraph({
      text: 超长,
      call: async () => {
        调用次数++
        return JSON.stringify({ text: 超长 })
      },
    })
    expect(结果).toEqual({ status: "failed", text: 超长 })
    expect(调用次数).toBe(0)
    expect(结果.text.length).toBe(MAX_INPUT_CHARS + 1)
  })

  test("[FR-007][FR-027] 使用段落系统提示；无词表时用户提示就是原文", async () => {
    let 收到 = { system: "", prompt: "" }
    await paragraph({
      text: 原句,
      call: async (input) => {
        收到 = input
        return JSON.stringify({ text: 原句 })
      },
    })
    expect(收到.system).toBe(段落系统提示)
    expect(收到.prompt).toBe(原句)
    expect(收到.system).toContain("只允许在原文的字符之间插入")
    expect(收到.system).toContain('{"text":"..."}')
  })

  test("[FR-007] 专名词表合并去重后进提示并保护原文（请求词表）", async () => {
    let 提示 = ""
    const 结果 = await paragraph({
      text: "今天在欧文分校开会。",
      glossary: [" 欧文分校 ", "", "格洛丽亚", "欧文分校"],
      call: async (input) => {
        提示 = input.prompt
        return '{"text":"今天在欧文分校开会。"}'
      },
    })
    expect(结果).toEqual({ status: "unchanged", text: "今天在欧文分校开会。" })
    expect(提示).toContain("专名词表")
    expect(提示).toContain("欧文分校")
    expect(提示).toContain("格洛丽亚")
    expect(提示).toContain("今天在欧文分校开会。")
    expect(提示).not.toContain("、、")
  })

  test("[FR-007] 存疑标注 〔?原词〕 与原有换行都必须逐字保留", async () => {
    const 原文 = "这是〔?治安线〕。\n那天下午。"
    const 合法 = "这是〔?治安线〕。\n\n那天下午。"
    expect(
      await paragraph({
        text: 原文,
        call: async () => JSON.stringify({ text: 合法 }),
      }),
    ).toEqual({ status: "formatted", text: 合法 })
    expect(
      await paragraph({
        text: 原文,
        call: async () => JSON.stringify({ text: "这是治安线。\n\n那天下午。" }),
      }),
    ).toEqual({ status: "failed", text: 原文 })
  })
})

// ---------------------------------------------------------------------------
// HTTP 出口：鉴权 / 400 / 空与超长 / 实例上下文 / 模型不可用 fail-open
// ---------------------------------------------------------------------------

/** 客户端契约：**写字面量，不 import 生产常量**（`#003-05`）。 */
const PARAGRAPH = "/openhive/voice/paragraph"

/** 实例上下文里才有的标记：假 InstanceStore 的 `provide` 把它塞进去，假 Provider 读它。 */
class 实例标记 extends Context.Service<实例标记, "在实例里">()("@test/structure实例标记") {}

interface 记录 {
  readonly getModel: Array<readonly [string, string]>
  readonly 目录: string[]
  标记: "在" | "缺" | undefined
}

function 新记录(): 记录 {
  return { getModel: [], 目录: [], 标记: undefined }
}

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

const 假用户 = { id: "aaaaaaaa-3333-4333-8333-333333333333" }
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
  return HttpRouter.toWebHandler(OpenhiveVoiceStructure.routes.pipe(Layer.provide(层)), {
    disableLogger: true,
  }).handler
}

function 应用(记录: 记录) {
  return 构建(
    Layer.mergeAll(
      Layer.succeed(Provider.Service, 假模型服务(记录)),
      Layer.succeed(InstanceStore.Service, 假实例库(记录)),
      假身份层,
    ),
  )
}

function 无实例库(记录: 记录) {
  return 构建(Layer.mergeAll(Layer.succeed(Provider.Service, 假模型服务(记录)), 假身份层))
}

function 无模型(记录: 记录) {
  return 构建(Layer.mergeAll(Layer.succeed(InstanceStore.Service, 假实例库(记录)), 假身份层))
}

function 无身份(记录: 记录) {
  return 构建(
    Layer.mergeAll(
      Layer.succeed(Provider.Service, 假模型服务(记录)),
      Layer.succeed(InstanceStore.Service, 假实例库(记录)),
    ),
  )
}

function 请求(体: unknown, 目录?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (目录 !== undefined) headers["x-opencode-directory"] = encodeURIComponent(目录)
  return new Request(new URL(PARAGRAPH, "http://localhost"), {
    method: "POST",
    headers,
    body: JSON.stringify(体),
  })
}

const 合法体 = (text: string) => ({ text, providerID: "deepseek", modelID: "deepseek-flash" })

type 处理器 = Awaited<ReturnType<typeof 应用>>

async function 回包(handler: 处理器, 体: unknown, 目录 = "/沙箱/属主/项目") {
  const response = await handler(请求(体, 目录), Context.empty())
  const text = await response.text()
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) }
}

describe("段落出口：鉴权 / 校验 / 上下文 / fail-open [FR-007][FR-025]", () => {
  test("[FR-007][FR-025] 按请求头目录补实例上下文并解析 provider/model；模型不可用 ⇒ 200 failed + 原文", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(应用(记录), 合法体(原句))

    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", text: 原句 })
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
    expect(记录.目录).toEqual(["/沙箱/属主/项目"])
    expect(记录.标记).toBe("在")
  })

  test("[FR-025] 请求没带目录头 ⇒ 用 process.cwd()（同 proofread / 上游 defaultDirectory）", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录)
    const response = await handler(请求(合法体(原句)), Context.empty())
    expect(response.status).toBe(200)
    expect(记录.目录).toEqual([process.cwd()])
  })

  test("[FR-025] 没有 InstanceStore（只挂路由子集）⇒ 照常解析，不补上下文也不炸", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(无实例库(记录), 合法体(原句))

    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", text: 原句 })
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
    expect(记录.标记).toBe("缺")
    expect(记录.目录).toEqual([])
  })

  test("[FR-025] 没有 Provider ⇒ 200 failed + 原文（fail-open，不炸）", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(无模型(记录), 合法体(原句))

    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", text: 原句 })
    expect(记录.目录).toEqual(["/沙箱/属主/项目"])
  })

  test("[FR-025] 没有身份 ⇒ 401（空体），且连 Provider 都不碰", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(无身份(记录), 合法体(原句))

    expect(status).toBe(401)
    expect(body).toBeUndefined()
    expect(记录.getModel).toEqual([])
    expect(记录.目录).toEqual([])
  })

  test("[FR-007][FR-025] 请求体非对象 / 缺 text / 缺或空 provider/model / glossary 类型错 ⇒ 400", async () => {
    const handler = 应用(新记录())
    const 非法体 = [
      [],
      { providerID: "p", modelID: "m" },
      { text: 1, providerID: "p", modelID: "m" },
      { text: 原句, modelID: "m" },
      { text: 原句, providerID: "", modelID: "m" },
      { text: 原句, providerID: "p" },
      { text: 原句, providerID: "p", modelID: "" },
      { ...合法体(原句), glossary: "欧文分校" },
      { ...合法体(原句), glossary: ["欧文分校", 1] },
    ]
    for (const 体 of 非法体) {
      const { status } = await 回包(handler, 体)
      expect(status).toBe(400)
    }

    const { status, body } = await 回包(handler, { providerID: "p", modelID: "m" })
    expect(status).toBe(400)
    expect(body).toEqual({ error: expect.stringContaining("text") })
  })

  test("[FR-025] 坏 JSON 请求体 ⇒ 400", async () => {
    const handler = 应用(新记录())
    const response = await handler(
      new Request(new URL(PARAGRAPH, "http://localhost"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{坏",
      }),
      Context.empty(),
    )
    expect(response.status).toBe(400)
  })

  test("[FR-007][FR-025] 空/仅空白 ⇒ 200 unchanged；超长 ⇒ 200 failed；均不解析模型、不截断", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录)

    for (const text of ["", "   ", "\n\t "]) {
      const { status, body } = await 回包(handler, 合法体(text))
      expect(status).toBe(200)
      expect(body).toEqual({ status: "unchanged", text })
    }
    const 超长 = "字".repeat(MAX_INPUT_CHARS + 1)
    const { status, body } = await 回包(handler, 合法体(超长))
    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", text: 超长 })
    expect(记录.getModel).toEqual([])
    expect(记录.目录).toEqual([])
  })

  test("[FR-007][FR-025] 合法 glossary 字符串数组可接受（模型不可用仍 200 failed + 原文）", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(应用(记录), { ...合法体(原句), glossary: ["欧文分校"] })
    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", text: 原句 })
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
  })
})
