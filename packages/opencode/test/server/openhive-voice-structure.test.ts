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
import { MAX_INPUT_CHARS, type 生成请求 } from "../../src/server/openhive/voice-proofread"
import {
  MAX_RECORD_SPEAKERS,
  MAX_RECORD_TOTAL_CHARS,
  MAX_RECORD_TURNS,
  MAX_RECORD_TURN_CHARS,
  OpenhiveVoiceStructure,
  parseParagraph,
  parseRecordOutput,
  paragraph,
  record,
  受保护否定确定性短语,
  抽取存疑标记,
  抽取否定确定性表达,
  抽取时间令牌,
  抽取数字令牌,
  校验整理请求,
  校验模型块,
  校验模型输出,
  校验段落排版,
  建路由,
  段落系统提示,
  type RecordSpeaker,
  type RecordTurn,
} from "../../src/server/openhive/voice-structure"
import type { 词表读取器 } from "../../src/server/openhive/voice-glossary-store"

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

// ---------------------------------------------------------------------------
// 032 T014：段落出口自动使用数据库词表（FR-017 / FR-019 / FR-021 / FR-022）
// ---------------------------------------------------------------------------

function 成功模型服务(记录: 记录): Provider.Interface {
  const 未用 = () => Effect.die(new Error("假 Provider：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    list: 未用,
    getProvider: 未用,
    getModel: (providerID: ProviderV2.ID, modelID: ModelV2.ID) =>
      Effect.gen(function* () {
        记录.getModel.push([providerID, modelID])
        记录.标记 = Option.isSome(yield* Effect.serviceOption(实例标记)) ? "在" : "缺"
        return {}
      }),
    getLanguage: () => Effect.succeed({}),
    closest: 未用,
    getSmallModel: 未用,
    defaultModel: 未用,
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的方法；其余是 die 桩。
  return 服务 as unknown as Provider.Interface
}

function 词表应用(
  选项: {
    readonly 读取词表?: 词表读取器
    readonly 生成?: (请求: 生成请求) => Promise<{ text: string }>
    readonly 成功?: boolean
  } = {},
) {
  const 记录 = 新记录()
  const provider = 选项.成功 === false ? 假模型服务(记录) : 成功模型服务(记录)
  return HttpRouter.toWebHandler(
    建路由({
      ...(选项.读取词表 === undefined ? {} : { 读取词表: 选项.读取词表 }),
      ...(选项.生成 === undefined ? {} : { 生成: 选项.生成 }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Provider.Service, provider),
          Layer.succeed(InstanceStore.Service, 假实例库(记录)),
          假身份层,
        ),
      ),
    ),
    { disableLogger: true },
  ).handler
}

function 捕获段落生成(输出文本 = 原句) {
  const 提示词: string[] = []
  const 生成 = async (请求: 生成请求) => {
    提示词.push(请求.prompt)
    return { text: JSON.stringify({ text: 输出文本 }) }
  }
  return { 提示词, 生成 }
}

function 提示词表(提示词: string): string[] {
  const 行 = 提示词.split("\n")
  const 位置 = 行.findIndex((项) => 项.startsWith("【专名词表"))
  if (位置 === -1) return []
  const 词行 = 行[位置 + 1] ?? ""
  return 词行 === "" ? [] : 词行.split("、")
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

function 捕获控制台() {
  const 原 = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
    debug: console.debug,
  }
  const 日志: string[] = []
  const 记 = (...args: unknown[]) => {
    日志.push(
      args
        .map((arg) => {
          if (typeof arg === "string") return arg
          if (arg instanceof Error) return `${arg.name}: ${arg.message}`
          try {
            return JSON.stringify(arg) ?? String(arg)
          } catch {
            return String(arg)
          }
        })
        .join(" "),
    )
  }
  console.log = 记
  console.warn = 记
  console.error = 记
  console.info = 记
  console.debug = 记
  return {
    日志,
    恢复: () => {
      console.log = 原.log
      console.warn = 原.warn
      console.error = 原.error
      console.info = 原.info
      console.debug = 原.debug
    },
  }
}

describe("段落出口：自动使用数据库词表（032 T014）", () => {
  test("[032][FR-017][FR-021][FR-022] 合并顺序为项目→全局→请求→环境并去重；读取器收到登录用户与请求", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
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
      const { status, body } = await 回包(handler, { ...合法体(原句), glossary: ["乙全局词", "丙请求词"] })
      expect(status).toBe(200)
      expect(body).toEqual({ status: "unchanged", text: 原句 })
    })

    expect(提示词).toHaveLength(1)
    expect(提示词表(提示词[0])).toEqual(["甲项目词", "共享词", "乙全局词", "丙请求词", "丁环境词"])
    expect(收到).toEqual([{ userId: 假用户.id, 目录: encodeURIComponent("/沙箱/属主/项目") }])
  })

  test("[032][FR-017][FR-022] 前端不传 glossary 时仍自动用项目词与全局词", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
    const handler = 词表应用({
      生成,
      读取词表: {
        read: () => Effect.succeed({ project: ["项目专名"], global: ["全局专名"] }),
      },
    })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 回包(handler, 合法体(原句))
      expect(status).toBe(200)
      expect(body).toEqual({ status: "unchanged", text: 原句 })
    })

    expect(提示词表(提示词[0])).toEqual(["项目专名", "全局专名"])
  })

  test("[032][FR-018] 保存词表后下一次请求立即使用最新词表（无缓存陈旧值）", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
    let 当前 = { project: ["旧项目词"], global: ["旧全局词"] }
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed(当前) },
    })

    await 在环境词表(undefined, async () => {
      expect((await 回包(handler, 合法体(原句))).status).toBe(200)
      当前 = { project: ["新项目词"], global: ["新全局词"] }
      expect((await 回包(handler, 合法体(原句))).status).toBe(200)
    })

    expect(提示词).toHaveLength(2)
    expect(提示词表(提示词[0])).toEqual(["旧项目词", "旧全局词"])
    expect(提示词表(提示词[1])).toEqual(["新项目词", "新全局词"])
  })

  test("[032][FR-017] 项目词优先，合并超过 2000 条按上限截断（请求词补位）", async () => {
    const 项目词 = Array.from({ length: 1000 }, (_, i) => `项目词${String(i).padStart(3, "0")}`)
    const 全局词 = Array.from({ length: 999 }, (_, i) => `全局词${String(i).padStart(3, "0")}`)
    const { 提示词, 生成 } = 捕获段落生成()
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed({ project: 项目词, global: 全局词 }) },
    })

    await 在环境词表("环境被截词", async () => {
      const { status } = await 回包(handler, { ...合法体(原句), glossary: ["请求被截词"] })
      expect(status).toBe(200)
    })

    const 表 = 提示词表(提示词[0])
    expect(表).toHaveLength(2000)
    expect(表.slice(0, 1000)).toEqual(项目词)
    expect(表.slice(1000, 1999)).toEqual(全局词)
    expect(表[1999]).toBe("请求被截词")
    expect(表).not.toContain("环境被截词")
  })

  test("[032][FR-019][FR-021] 词表读取异常 ⇒ 200 不动原文且旧请求/环境词表照常生效（不 500）", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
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
      const { status, body } = await 回包(handler, { ...合法体(原句), glossary: ["请求词甲", "环境词甲"] })
      expect(status).toBe(200)
      expect(body).toEqual({ status: "unchanged", text: 原句 })
    })

    expect(调用).toBe(1)
    expect(提示词表(提示词[0])).toEqual(["请求词甲", "环境词甲", "环境词乙"])
  })

  test("[032][FR-019] 词表读取异常且模型不可用 ⇒ 200 failed + 原文（不 500）", async () => {
    const handler = 词表应用({
      成功: false,
      读取词表: { read: () => Effect.die(new Error("voice_glossary 读取故障")) },
    })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 回包(handler, 合法体(原句))
      expect(status).toBe(200)
      expect(body).toEqual({ status: "failed", text: 原句 })
    })
  })

  test("[032][FR-006] 读取器只给全局词（非成员语义）⇒ 提示词仅含全局词，不含项目词", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed({ project: [], global: ["全局可读词"] }) },
    })

    await 在环境词表(undefined, async () => {
      expect((await 回包(handler, 合法体(原句))).status).toBe(200)
    })

    expect(提示词表(提示词[0])).toEqual(["全局可读词"])
  })

  test("[032][FR-019][FR-021] 无数据库/实例层且未注入读取器 ⇒ 空词表与既有基线一致（提示词就是原文）", async () => {
    const { 提示词, 生成 } = 捕获段落生成()
    const handler = 词表应用({ 生成 })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 回包(handler, 合法体(原句))
      expect(status).toBe(200)
      expect(body).toEqual({ status: "unchanged", text: 原句 })
    })

    expect(提示词).toEqual([原句])
  })

  test("[032][FR-017][FR-025] 空/超长/坏请求体早退时不读取词表（保持既有早退行为）", async () => {
    let 调用 = 0
    const 读取词表: 词表读取器 = {
      read: () => {
        调用++
        return Effect.succeed({ project: ["不该被读"], global: [] })
      },
    }
    const handler = 词表应用({ 读取词表 })

    await 在环境词表(undefined, async () => {
      expect(await 回包(handler, 合法体("   "))).toEqual({ status: 200, body: { status: "unchanged", text: "   " } })
      const 超长 = "字".repeat(MAX_INPUT_CHARS + 1)
      expect(await 回包(handler, 合法体(超长))).toEqual({ status: 200, body: { status: "failed", text: 超长 } })
      expect((await 回包(handler, { text: 1, providerID: "p", modelID: "m" })).status).toBe(400)
    })

    const 无身份handler = HttpRouter.toWebHandler(
      建路由({ 读取词表 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Provider.Service, 成功模型服务(新记录())),
            Layer.succeed(InstanceStore.Service, 假实例库(新记录())),
          ),
        ),
      ),
      { disableLogger: true },
    ).handler
    expect((await 回包(无身份handler, 合法体(原句))).status).toBe(401)
    expect(调用).toBe(0)
  })

  test("[032][FR-007][FR-021] 段落词表（数据库/请求/环境）原文不写入日志", async () => {
    const [项目词, 全局词, 请求词, 环境词] = ["段落项目敏感甲", "段落全局敏感乙", "段落请求敏感丙", "段落环境敏感丁"]
    const { 提示词, 生成 } = 捕获段落生成()
    const handler = 词表应用({
      生成,
      读取词表: { read: () => Effect.succeed({ project: [项目词], global: [全局词] }) },
    })

    const 探针 = 捕获控制台()
    try {
      await 在环境词表(环境词, async () => {
        const { status, body } = await 回包(handler, { ...合法体(原句), glossary: [请求词] })
        expect(status).toBe(200)
        expect(body).toEqual({ status: "unchanged", text: 原句 })
      })
    } finally {
      探针.恢复()
    }

    const 敏感词 = [项目词, 全局词, 请求词, 环境词]
    expect(提示词表(提示词[0])).toEqual(敏感词)
    expect(探针.日志.filter((行) => 敏感词.some((词) => 行.includes(词)))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 语音整理（031 / T009）：请求校验 / 提示前解析 / 块 schema / 角色 / 事实校验 / fallback / 状态
// ---------------------------------------------------------------------------

const 审讯说话人: readonly RecordSpeaker[] = [
  { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
  { id: "s2", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
  { id: "s3", label: "记录员", role: "other", roleLabel: "记录员" },
]

const 审讯轮次: readonly RecordTurn[] = [
  { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
  { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "我叫张三。" },
  { id: "t3", speakerId: "s1", startMs: 2100, endMs: 3000, text: "2024年3月5日你在哪里？" },
  { id: "t4", speakerId: "s2", startMs: 3100, endMs: 4000, text: "没有去过上海。" },
]

const 对话说话人: readonly RecordSpeaker[] = [
  { id: "s1", label: "说话人1" },
  { id: "s2", label: "说话人2" },
]

const 对话轮次: readonly RecordTurn[] = [
  { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "今天下午3点去现场。" },
  { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "好的，3点见。" },
]

const 审讯上下文 = {
  mode: "interrogation" as const,
  speakers: 审讯说话人,
  turns: 审讯轮次,
  glossary: ["张三", "欧文分校"] as readonly string[],
}

const 对话上下文 = {
  mode: "dialogue" as const,
  speakers: 对话说话人,
  turns: 对话轮次,
  glossary: [] as readonly string[],
}

function 合法整理体(额外: Record<string, unknown> = {}) {
  return {
    mode: "interrogation",
    speakers: 审讯说话人,
    turns: 审讯轮次,
    providerID: "deepseek",
    modelID: "deepseek-flash",
    ...额外,
  }
}

describe("校验整理请求：schema 与长度上限 [FR-016][FR-018][FR-019][FR-027][FR-028]", () => {
  test("[FR-016][FR-019] 合法对话 / 审讯请求通过，保留字段并可选词表", () => {
    const 审讯 = 校验整理请求(合法整理体({ glossary: ["张三", "欧文分校"] }))
    expect(审讯.ok).toBe(true)
    if (审讯.ok) {
      expect(审讯.value.mode).toBe("interrogation")
      expect(审讯.value.speakers).toEqual(审讯说话人)
      expect(审讯.value.turns).toEqual(审讯轮次)
      expect(审讯.value.glossary).toEqual(["张三", "欧文分校"])
    }

    const 对话 = 校验整理请求({
      mode: "dialogue",
      speakers: 对话说话人,
      turns: 对话轮次,
      providerID: "deepseek",
      modelID: "deepseek-flash",
    })
    expect(对话.ok).toBe(true)
    if (对话.ok) {
      expect(对话.value.mode).toBe("dialogue")
      expect(对话.value.glossary).toBeUndefined()
    }
  })

  test("[FR-016][FR-019] 空/缺字段、非法模式、重复 id、未知 speaker、时间/文本非法 ⇒ 拒绝", () => {
    const 非法体: unknown[] = [
      null,
      [],
      {},
      { ...合法整理体(), mode: "meeting" },
      { ...合法整理体(), speakers: [] },
      { ...合法整理体(), speakers: "s1" },
      { ...合法整理体(), speakers: [{ id: "s1", label: "甲" }, { id: "s1", label: "乙" }] },
      { ...合法整理体(), speakers: [{ id: "", label: "甲" }] },
      { ...合法整理体(), speakers: [{ id: "s1", label: "" }] },
      { ...合法整理体(), speakers: [{ id: "s1", label: "甲", role: "judge" }] },
      { ...合法整理体(), speakers: [{ id: "s1", label: "甲", roleLabel: 1 }] },
      { ...合法整理体(), turns: [] },
      { ...合法整理体(), turns: "t1" },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], id: "t1" }, { ...审讯轮次[1], id: "t1" }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], id: "" }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], speakerId: "不存在" }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], startMs: Number.NaN }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], endMs: Number.POSITIVE_INFINITY }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], startMs: 10, endMs: 9 }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], text: "" }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], text: "   \n\t" }] },
      { ...合法整理体(), turns: [{ ...审讯轮次[0], text: 123 }] },
      { ...合法整理体(), providerID: "" },
      { ...合法整理体(), providerID: "   " },
      { ...合法整理体(), providerID: undefined },
      { ...合法整理体(), modelID: "" },
      { ...合法整理体(), modelID: " \t " },
      { ...合法整理体(), modelID: undefined },
      { ...合法整理体(), glossary: "张三" },
      { ...合法整理体(), glossary: ["张三", 1] },
    ]
    for (const 体 of 非法体) {
      expect(校验整理请求(体).ok).toBe(false)
    }
  })

  test("[FR-018] 空白/空文本轮次被拒（沉默不能被当成有文字的轮次）", () => {
    const 结果 = 校验整理请求({
      ...合法整理体(),
      turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 10_000, text: "   " }],
    })
    expect(结果.ok).toBe(false)
    if (!结果.ok) expect(结果.error).toContain("text")
  })

  test("[FR-019][FR-027] 长度上限：speakers / turns / 单轮文本 / 总文本超限 ⇒ 400 语义拒绝（不截断）", () => {
    const 多人 = Array.from({ length: MAX_RECORD_SPEAKERS + 1 }, (_, i) => ({ id: `s${i}`, label: `说话人${i}` }))
    expect(校验整理请求({ ...合法整理体(), speakers: 多人, turns: [{ ...审讯轮次[0], speakerId: "s0" }] }).ok).toBe(false)

    const 多轮 = Array.from({ length: MAX_RECORD_TURNS + 1 }, (_, i) => ({
      id: `t${i}`,
      speakerId: "s1",
      startMs: i,
      endMs: i + 1,
      text: "字",
    }))
    expect(校验整理请求({ ...合法整理体(), turns: 多轮 }).ok).toBe(false)

    const 长轮 = 校验整理请求({
      ...合法整理体(),
      turns: [{ ...审讯轮次[0], text: "字".repeat(MAX_RECORD_TURN_CHARS + 1) }],
    })
    expect(长轮.ok).toBe(false)
    if (!长轮.ok) expect(长轮.error).toContain("超过")

    const 每轮 = Math.floor(MAX_RECORD_TOTAL_CHARS / MAX_RECORD_TURN_CHARS) + 1
    const 总超 = Array.from({ length: 每轮 }, (_, i) => ({
      id: `t${i}`,
      speakerId: "s1",
      startMs: i,
      endMs: i + 1,
      text: "字".repeat(MAX_RECORD_TURN_CHARS),
    }))
    const 总结果 = 校验整理请求({ ...合法整理体(), turns: 总超 })
    expect(总结果.ok).toBe(false)
    if (!总结果.ok) expect(总结果.error).toContain("总文本")
  })
})

describe("parseRecordOutput：只认 {\"blocks\":[...]} [FR-016][FR-027]", () => {
  test("[FR-016][FR-027] 干净 JSON / 围栏与解释里的 JSON 都能取出 blocks", () => {
    expect(parseRecordOutput('{"blocks":[]}')).toEqual([])
    expect(parseRecordOutput('结果如下：\n```json\n{"blocks":[{"kind":"note","sourceTurnIds":["t1"],"text":"x"}]}\n```')).toEqual([
      { kind: "note", sourceTurnIds: ["t1"], text: "x" },
    ])
  })

  test("[FR-027][FR-025] 非 JSON / 缺 blocks / blocks 非数组 ⇒ undefined", () => {
    expect(parseRecordOutput("整理好了")).toBeUndefined()
    expect(parseRecordOutput("{}")).toBeUndefined()
    expect(parseRecordOutput('{"blocks":"x"}')).toBeUndefined()
    expect(parseRecordOutput('{"blocks":{}}')).toBeUndefined()
    expect(parseRecordOutput('[{"kind":"note"}]')).toBeUndefined()
    expect(parseRecordOutput('{"blocks":[')).toBeUndefined()
  })
})

describe("校验模型块：schema / 来源引用 / 角色 [FR-016][FR-019][FR-027]", () => {
  test("[FR-016][FR-019] 合法 qa 块（含 confirmations）原样通过", () => {
    const 块 = {
      kind: "qa",
      sourceTurnIds: ["t1", "t2"],
      question: "你叫什么名字？",
      answer: "我叫张三。",
      confirmations: ["侦查员复述后，嫌疑人确认姓名张三"],
    } as const
    expect(校验模型块(块, 审讯上下文)).toEqual(块)
  })

  test("[FR-011][FR-027] dialogue 块仅对话模式可用；qa 块仅审讯模式可用；跨模式 ⇒ fallback", () => {
    const 对话块 = { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "今天下午3点去现场，3点见。" } as const
    expect(校验模型块(对话块, 对话上下文)).toEqual(对话块)

    const 对话里的Qa = 校验模型块(
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "几点去现场？", answer: "3点。" },
      对话上下文,
    )
    expect(对话里的Qa.kind).toBe("fallback")
    if (对话里的Qa.kind === "fallback") {
      expect(对话里的Qa.sourceTurnIds).toEqual(["t1", "t2"])
      expect(对话里的Qa.reasons.some((r) => r.includes("qa"))).toBe(true)
    }

    const 审讯里的对话 = 校验模型块(
      { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "我叫张三。" },
      审讯上下文,
    )
    expect(审讯里的对话.kind).toBe("fallback")
    if (审讯里的对话.kind === "fallback") {
      expect(审讯里的对话.reasons.some((r) => r.includes("dialogue"))).toBe(true)
    }

    const note审讯 = { kind: "note", sourceTurnIds: ["t1"], text: "备注：需要补充核实。" } as const
    expect(校验模型块(note审讯, 审讯上下文)).toEqual(note审讯)
    const note对话 = { kind: "note", sourceTurnIds: ["t1"], text: "今天下午3点去现场。" } as const
    expect(校验模型块(note对话, 对话上下文)).toEqual(note对话)
  })

  test("[FR-019][FR-027] 空 question/answer/text、confirmations 非法、非法 kind ⇒ fallback 且不泄露原块；非对象无来源 ⇒ rejected", () => {
    for (const 原始 of ["一段文字", null] as unknown[]) {
      const 结果 = 校验模型块(原始, 审讯上下文)
      expect(结果.kind).toBe("rejected")
    }
    const 坏块: unknown[] = [
      { kind: "unknown", sourceTurnIds: ["t1"], text: "x" },
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "", answer: "我叫张三。" },
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "  " },
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。", confirmations: "确认" },
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。", confirmations: ["ok", ""] },
      { kind: "dialogue", sourceTurnIds: ["t1"], text: "" },
      { kind: "note", sourceTurnIds: ["t1"], text: "   " },
    ]
    for (const 原始 of 坏块) {
      const 结果 = 校验模型块(原始, 审讯上下文)
      expect(结果.kind).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.length).toBeGreaterThan(0)
        expect("question" in 结果).toBe(false)
        expect("answer" in 结果).toBe(false)
      }
    }
  })

  test("[FR-016][FR-019][FR-025] sourceTurnIds：无合法来源 ⇒ rejected（不产空来源 fallback）；混合来源只保留存在 id", () => {
    const 基准 = { kind: "note", text: "备注", sourceTurnIds: ["t1"] } as const
    const 无来源 = [
      { kind: "note", text: "备注" },
      { kind: "note", text: "备注", sourceTurnIds: [] },
      { kind: "note", text: "备注", sourceTurnIds: "t1" },
      { kind: "note", text: "备注", sourceTurnIds: ["t404"] },
      { kind: "note", text: "备注", sourceTurnIds: [1] },
      null,
    ]
    for (const 原始 of 无来源) {
      expect(校验模型块(原始, 审讯上下文).kind).toBe("rejected")
    }
    const 重复 = 校验模型块({ kind: "note", text: "备注", sourceTurnIds: ["t1", "t1"] }, 审讯上下文)
    expect(重复).toEqual({ kind: "fallback", sourceTurnIds: ["t1"], reasons: [expect.stringContaining("重复")] })
    const 混源 = 校验模型块({ kind: "note", text: "备注", sourceTurnIds: ["t1", "t404"] }, 审讯上下文)
    expect(混源).toEqual({
      kind: "fallback",
      sourceTurnIds: ["t1"],
      reasons: [expect.stringContaining("不存在的轮次")],
    })
    const 非法项 = 校验模型块({ kind: "note", text: "备注", sourceTurnIds: ["t1", 1] }, 审讯上下文)
    expect(非法项).toEqual({
      kind: "fallback",
      sourceTurnIds: ["t1"],
      reasons: [expect.stringContaining("非法项")],
    })
    expect(校验模型块(基准, 审讯上下文)).toEqual(基准)
  })

  test("[FR-014][FR-016][FR-019] 审讯 qa 块来源必须同时覆盖 investigator 与 suspect 角色；匿名/other 不够", () => {
    const 角色上下文 = {
      mode: "interrogation" as const,
      speakers: 审讯说话人,
      turns: 审讯轮次.slice(0, 2),
      glossary: [],
    }
    const 缺嫌疑人 = 校验模型块(
      { kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫张三。" },
      角色上下文,
    )
    expect(缺嫌疑人.kind).toBe("fallback")
    if (缺嫌疑人.kind === "fallback") {
      expect(缺嫌疑人.reasons.some((r) => r.includes("角色"))).toBe(true)
    }

    const 缺侦查员 = 校验模型块(
      { kind: "qa", sourceTurnIds: ["t2"], question: "你叫什么名字？", answer: "我叫张三。" },
      角色上下文,
    )
    expect(缺侦查员.kind).toBe("fallback")
    if (缺侦查员.kind === "fallback") {
      expect(缺侦查员.reasons.some((r) => r.includes("角色"))).toBe(true)
    }

    const 仅other上下文 = {
      mode: "interrogation" as const,
      speakers: 审讯说话人,
      turns: [{ id: "o1", speakerId: "s3", startMs: 0, endMs: 1000, text: "嗯。" }],
      glossary: [],
    }
    const 只有other = 校验模型块(
      { kind: "qa", sourceTurnIds: ["o1"], question: "你叫什么名字？", answer: "我叫张三。" },
      仅other上下文,
    )
    expect(只有other.kind).toBe("fallback")

    const 匿名上下文 = {
      mode: "interrogation" as const,
      speakers: [
        { id: "s1", label: "说话人1" },
        { id: "s2", label: "说话人2" },
      ],
      turns: 审讯轮次.slice(0, 2),
      glossary: [],
    }
    const 匿名 = 校验模型块(
      { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。" },
      匿名上下文,
    )
    expect(匿名.kind).toBe("fallback")
  })

  test("[FR-014][FR-019] 自定义角色名保留语义角色（张警官=investigator、王某=suspect）⇒ 审讯 qa 块与 record 通过", async () => {
    const 自定义上下文 = {
      mode: "interrogation" as const,
      speakers: [
        { id: "s1", label: "张警官", role: "investigator" as const, roleLabel: "张警官" },
        { id: "s2", label: "王某", role: "suspect" as const, roleLabel: "王某" },
      ],
      turns: [
        { id: "c1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
        { id: "c2", speakerId: "s2", startMs: 1000, endMs: 2000, text: "我叫张三。" },
      ],
      glossary: ["张三"],
    }
    const 块 = {
      kind: "qa",
      sourceTurnIds: ["c1", "c2"],
      question: "你叫什么名字？",
      answer: "我叫张三。",
    } as const
    expect(校验模型块(块, 自定义上下文)).toEqual(块)
    const 结果 = await record({
      ...自定义上下文,
      call: async () => JSON.stringify({ blocks: [块] }),
    })
    expect(结果).toEqual({ status: "ok", blocks: [块] })
  })

  test("[FR-011][FR-016] 对话块不做问答角色硬校验（无角色也可通过）", () => {
    const 匿名对话 = {
      mode: "dialogue" as const,
      speakers: [{ id: "s1", label: "说话人1" }, { id: "s2", label: "说话人2" }],
      turns: 对话轮次,
      glossary: [],
    }
    const 块 = { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "今天下午3点去现场，3点见。" } as const
    expect(校验模型块(块, 匿名对话)).toEqual(块)
  })

  test("[FR-011][FR-019] 对话块带说话人标签（说话人1/2）不把标签数字当编造数字；真实改数仍被拒", () => {
    const 匿名对话 = {
      mode: "dialogue" as const,
      speakers: 对话说话人,
      turns: 对话轮次,
      glossary: [],
    }
    const 合格块 = {
      kind: "dialogue",
      sourceTurnIds: ["t1", "t2"],
      text: "说话人1：今天下午3点去现场。说话人2：好的，3点见。",
    } as const
    expect(校验模型块(合格块, 匿名对话)).toEqual(合格块)

    const 改数块 = {
      kind: "dialogue",
      sourceTurnIds: ["t1", "t2"],
      text: "说话人1：今天下午4点去现场。说话人2：好的，3点见。",
    } as const
    const 拒 = 校验模型块(改数块, 匿名对话)
    expect(拒.kind).toBe("fallback")
    if (拒.kind === "fallback") {
      expect(拒.reasons.some((原因) => 原因.includes("数字"))).toBe(true)
    }
  })
})

describe("受保护事实校验：数字/日期/金额/账号/电话/证件号/编号/数量/词表/存疑/否定 [FR-019][FR-028]", () => {
  const 事实说话人: readonly RecordSpeaker[] = [
    { id: "p", label: "侦查员甲", role: "investigator" },
    { id: "d", label: "犯罪嫌疑人", role: "suspect" },
  ]
  const 事实轮次: readonly RecordTurn[] = [
    {
      id: "a",
      speakerId: "p",
      startMs: 0,
      endMs: 1000,
      text: "2024年3月5日，你的账户6222021234567890收到1,234.56元吗？",
    },
    {
      id: "b",
      speakerId: "d",
      startMs: 1100,
      endMs: 2000,
      text: "没有收到，我的电话138-0013-8000，身份证110101199001011234X，编号A12345，去过3次，不确定是不是张三，〔?治安线〕。",
    },
  ]
  const 事实上下文 = {
    mode: "interrogation" as const,
    speakers: 事实说话人,
    turns: 事实轮次,
    glossary: ["张三", "欧文分校"] as readonly string[],
  }
  const 合法问题 = "2024-03-05，你的账户6222021234567890收到1234.56元吗？"
  const 合法回答 =
    "没有收到。电话13800138000，身份证110101199001011234X，编号A12345，去过3次，不确定是不是张三，〔?治安线〕。"

  function 试块(问题 = 合法问题, 回答 = 合法回答) {
    return 校验模型块(
      { kind: "qa", sourceTurnIds: ["a", "b"], question: 问题, answer: 回答 },
      事实上下文,
    )
  }

  test("[FR-019] 数字/日期/金额/账号/电话/证件号/编号/数量、词表、存疑标记、否定表达都保留 ⇒ 放行（标点空白归一不改变语义）", () => {
    const 放行 = 试块()
    expect(放行.kind).toBe("qa")
    if (放行.kind === "qa") {
      expect(放行.question).toBe(合法问题)
      expect(放行.answer).toBe(合法回答)
    }
  })

  test("[FR-019] 数字/日期/金额/账号/电话/证件号/编号/数量被改写或删除 ⇒ 拒绝", () => {
    const 坏回答 = [
      合法回答.replace("13800138000", "13800138001"), // 电话
      合法回答.replace("110101199001011234X", "110101199001011235X"), // 证件号
      合法回答.replace("A12345", "A12346"), // 编号
      合法回答.replace("去过3次", "去过4次"), // 数量
      合法回答.replace("去过3次", "去过"), // 删除数量
    ]
    const 坏问题 = [
      合法问题.replace("2024-03-05", "2024-04-05"), // 日期
      合法问题.replace("6222021234567890", "6222021234567891"), // 账号
      合法问题.replace("1234.56元", "1234.50元"), // 金额
      合法问题.replace("1234.56元", "元"), // 删除金额
    ]
    for (const 回答 of 坏回答) {
      const 结果 = 试块(合法问题, 回答)
      expect(结果.kind).toBe("fallback")
      if (结果.kind === "fallback") expect(结果.reasons.some((r) => r.includes("数字/日期/金额/数量"))).toBe(true)
    }
    for (const 问题 of 坏问题) {
      const 结果 = 试块(问题, 合法回答)
      expect(结果.kind).toBe("fallback")
      if (结果.kind === "fallback") expect(结果.reasons.some((r) => r.includes("数字/日期/金额/数量"))).toBe(true)
    }
  })

  test("[FR-019] 块中新增来源不存在的数字 token ⇒ 拒绝", () => {
    const 结果 = 试块(合法问题, `${合法回答}另外收了5000元。`)
    expect(结果.kind).toBe("fallback")
    if (结果.kind === "fallback") {
      expect(结果.reasons.some((r) => r.includes("来源中不存在的数字"))).toBe(true)
    }
  })

  test("[FR-019] 中文金额/数量（五万元/两次）被改写或增删 ⇒ 拒绝", () => {
    const 上下文 = {
      mode: "interrogation" as const,
      speakers: 事实说话人,
      turns: [
        { id: "x", speakerId: "d", startMs: 0, endMs: 1000, text: "他收了五万元，来过两次。" },
        { id: "y", speakerId: "p", startMs: 1000, endMs: 2000, text: "还有别的吗？" },
      ],
      glossary: [],
    }
    const 放行 = 校验模型块({ kind: "note", sourceTurnIds: ["x"], text: "他收了五万元，来过两次。" }, 上下文)
    expect(放行.kind).toBe("note")
    for (const 文本 of ["他收了5万元，来过两次。", "他收了五万元，来过三次。", "他收了五万元。"]) {
      const 结果 = 校验模型块({ kind: "note", sourceTurnIds: ["x"], text: 文本 }, 上下文)
      expect(结果.kind).toBe("fallback")
    }
  })

  test("[FR-028] 专名词表：来源出现的词项必须保留；出现来源没有的词表词项 ⇒ 拒绝", () => {
    const 丢词 = 试块(合法问题, 合法回答.replace("张三", "李四"))
    expect(丢词.kind).toBe("fallback")
    if (丢词.kind === "fallback") {
      expect(丢词.reasons.some((r) => r.includes("专名词表词项未保留"))).toBe(true)
    }

    const 新词 = 试块(合法问题, `${合法回答}在欧文分校。`)
    expect(新词.kind).toBe("fallback")
    if (新词.kind === "fallback") {
      expect(新词.reasons.some((r) => r.includes("来源中不存在的专名词表词项"))).toBe(true)
    }

    // 标点/空白归一仅用于比较：来源含「张三」，块中「张 三」仍视为保留
    const 空白归一词 = 试块(合法问题, 合法回答.replace("张三", "张 三"))
    expect(空白归一词.kind).toBe("qa")
  })

  test("[FR-017][FR-019] 〔?原词〕 标记必须保留：删除或改词 ⇒ 拒绝", () => {
    const 删标记 = 试块(合法问题, 合法回答.replace("〔?治安线〕", "治安线"))
    expect(删标记.kind).toBe("fallback")
    if (删标记.kind === "fallback") {
      expect(删标记.reasons.some((r) => r.includes("存疑标注未保留"))).toBe(true)
    }

    const 改原词 = 试块(合法问题, 合法回答.replace("〔?治安线〕", "〔?治安路〕"))
    expect(改原词.kind).toBe("fallback")
    if (改原词.kind === "fallback") {
      expect(改原词.reasons.some((r) => r.includes("存疑标注未保留"))).toBe(true)
    }
  })

  test("[FR-017][FR-019] 否定/确定性短语被删除或反转 ⇒ 拒绝（固定短语表）", () => {
    const 删否定 = 试块(合法问题, 合法回答.replace("没有收到", "收到"))
    expect(删否定.kind).toBe("fallback")
    if (删否定.kind === "fallback") {
      expect(删否定.reasons.some((r) => r.includes("否定/确定性表达未保留"))).toBe(true)
    }

    const 反转不确定 = 试块(合法问题, 合法回答.replace("不确定是不是张三", "确定是张三"))
    expect(反转不确定.kind).toBe("fallback")
    if (反转不确定.kind === "fallback") {
      expect(反转不确定.reasons.some((r) => r.includes("否定/确定性表达未保留"))).toBe(true)
    }

    expect(受保护否定确定性短语).toContain("没有")
    expect(受保护否定确定性短语).toContain("不确定")
    expect(受保护否定确定性短语).toContain("可能")
  })

  test("[FR-017][FR-019] 否定/确定性高频反转（不一定/不太可能/不可能/没去过/未见过）⇒ 拒绝；A-not-A 问句不误判", () => {
    expect(受保护否定确定性短语).toContain("不一定")
    expect(受保护否定确定性短语).toContain("不太可能")
    expect(受保护否定确定性短语).toContain("不可能")

    function 试否定(源: string, 块: string) {
      const 上下文 = {
        mode: "interrogation" as const,
        speakers: 事实说话人,
        turns: [{ id: "z", speakerId: "d", startMs: 0, endMs: 1000, text: 源 }],
        glossary: [],
      }
      return 校验模型块({ kind: "note", sourceTurnIds: ["z"], text: 块 }, 上下文)
    }

    for (const [源, 块] of [
      ["不一定", "一定"],
      ["不太可能", "可能"],
      ["不可能", "可能"],
      ["没去过", "去过"],
      ["未见过", "见过"],
    ] as const) {
      const 结果 = 试否定(源, 块)
      expect(结果.kind).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.some((r) => r.includes("否定/确定性表达未保留"))).toBe(true)
      }
    }
    expect(试否定("不一定", "不一定").kind).toBe("note")
    expect(试否定("没去过", "没去过").kind).toBe("note")
    // A-not-A 问句不当作否定反转
    expect(试否定("是不是张三？", "是张三。").kind).toBe("note")
    expect(试否定("有没有去过？", "去过。").kind).toBe("note")
  })

  test("[FR-017][FR-019] 事实校验对称：块新增来源不存在的否定/确定性表达 ⇒ 拒绝；没有/没、未曾/未等价归一放行", () => {
    function 试否定(源: string, 块: string) {
      const 上下文 = {
        mode: "interrogation" as const,
        speakers: 事实说话人,
        turns: [{ id: "z", speakerId: "d", startMs: 0, endMs: 1000, text: 源 }],
        glossary: [],
      }
      return 校验模型块({ kind: "note", sourceTurnIds: ["z"], text: 块 }, 上下文)
    }

    for (const [源, 块] of [
      ["他去了现场。", "他没有去现场。"],
      ["他去了现场。", "他没去现场。"],
      ["他是张三。", "他不是张三。"],
      ["他去了现场。", "他可能去了现场。"],
      ["他去了现场。", "他确定去了现场。"],
      ["他去了现场。", "他不一定去了现场。"],
    ] as const) {
      const 结果 = 试否定(源, 块)
      expect(结果.kind, `${源} → ${块}`).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.some((r) => r.includes("来源中不存在的否定/确定性表达"))).toBe(true)
      }
    }

    // 语义不变的常见等价写法（没有/没、未曾/未）不得误拒；原有否定仍被保留。
    for (const [源, 块] of [
      ["他没有去现场。", "他没去现场。"],
      ["他没去现场。", "他没有去现场。"],
      ["他未曾去过现场。", "他未去过现场。"],
      ["他未去过现场。", "他未曾去过现场。"],
      ["他可能去了现场。", "他可能去了现场。"],
      ["他去了现场。", "他去了现场。"],
    ] as const) {
      expect(试否定(源, 块).kind, `${源} → ${块}`).toBe("note")
    }

    // 删除来源否定仍拒绝（原单向保护保留）。
    expect(试否定("他没有去现场。", "他去了现场。").kind).toBe("fallback")
    // A-not-A 问句与「未来」不误判。
    expect(试否定("你是不是张三？", "你是张三。").kind).toBe("note")
    expect(试否定("他未来会去。", "他会去。").kind).toBe("note")
  })

  test("[FR-019] 事实校验只针对块引用的来源轮次：引用缺了含事实的轮次 ⇒ 拒绝", () => {
    const 结果 = 校验模型块(
      { kind: "qa", sourceTurnIds: ["b"], question: 合法问题, answer: 合法回答 },
      事实上下文,
    )
    expect(结果.kind).toBe("fallback")
    if (结果.kind === "fallback") {
      expect(结果.reasons.some((r) => r.includes("来源中不存在的数字"))).toBe(true)
    }
  })

  test("[FR-019] 抽取数字令牌归一：日期格式/千分位/电话分隔符等价，数字值不同不等价", () => {
    expect(new Set(抽取数字令牌("2024年3月5日"))).toEqual(new Set(抽取数字令牌("2024-03-05")))
    expect(new Set(抽取数字令牌("1,234.56元"))).toEqual(new Set(抽取数字令牌("1234.56元")))
    expect(new Set(抽取数字令牌("138-0013-8000"))).toEqual(new Set(抽取数字令牌("13800138000")))
    expect(new Set(抽取数字令牌("138-0013-8000"))).not.toEqual(new Set(抽取数字令牌("13800138001")))
    expect(new Set(抽取数字令牌("超过3亿元"))).not.toEqual(new Set(抽取数字令牌("超过4亿元")))
    expect(new Set(抽取数字令牌("第二天，三次"))).toEqual(new Set(抽取数字令牌("第二天，三次")))
  })

  test("[FR-019] 抽取数字令牌保留语义：负号/区间/空格不折叠，无单位中文金额可识别，不误伤一起/一样", () => {
    expect(抽取数字令牌("余额-500元")).not.toEqual(抽取数字令牌("余额500元"))
    expect(抽取数字令牌("余额-500元").some((t) => t.includes("-500"))).toBe(true)
    expect(抽取数字令牌("3-5次")).not.toEqual(抽取数字令牌("35次"))
    expect(抽取数字令牌("12 34")).not.toEqual(抽取数字令牌("1234"))
    expect(抽取数字令牌("他给了五万")).not.toEqual(抽取数字令牌("他给了十万"))
    expect(抽取数字令牌("他给了五万").some((t) => t.includes("五万"))).toBe(true)
    expect(抽取数字令牌("一起去，一样的")).toEqual([])
    expect(new Set(抽取数字令牌("6222 0212 3456 7890"))).toEqual(new Set(抽取数字令牌("6222021234567890")))
  })

  test("[FR-019] 受保护数字语义被篡改（负号/区间/空格/无单位中文金额）⇒ 拒绝，合法保留放行", () => {
    const 上下文 = {
      mode: "interrogation" as const,
      speakers: 事实说话人,
      turns: [
        {
          id: "z",
          speakerId: "d",
          startMs: 0,
          endMs: 1000,
          text: "余额-500元，去过3-5次，他给了五万。",
        },
      ],
      glossary: [],
    }
    const 放行 = 校验模型块(
      { kind: "note", sourceTurnIds: ["z"], text: "余额-500元，去过3-5次，他给了五万。" },
      上下文,
    )
    expect(放行.kind).toBe("note")
    for (const 文本 of [
      "余额500元，去过3-5次，他给了五万。",
      "余额-500元，去过35次，他给了五万。",
      "余额-500元，去过3-5次，他给了十万。",
    ]) {
      const 结果 = 校验模型块({ kind: "note", sourceTurnIds: ["z"], text: 文本 }, 上下文)
      expect(结果.kind).toBe("fallback")
    }
    const 空格上下文 = {
      ...上下文,
      turns: [{ id: "z2", speakerId: "d", startMs: 0, endMs: 1000, text: "编号12 34。" }],
    }
    expect(
      校验模型块({ kind: "note", sourceTurnIds: ["z2"], text: "编号1234。" }, 空格上下文).kind,
    ).toBe("fallback")
  })

  test("[FR-017] 抽取存疑标记：只认 〔?原词〕 / 〔？原词〕 并归一", () => {
    expect(抽取存疑标记("这是〔?治安线〕和〔？另一个词〕。")).toEqual(["〔?治安线〕", "〔?另一个词〕"])
    expect(抽取存疑标记("没有标记")).toEqual([])
  })
})

describe("评审探针：裸没/未+动作动词、中文时刻、有+一个存在量词 [FR-017][FR-019][FR-028]", () => {
  const 探针说话人: readonly RecordSpeaker[] = [
    { id: "p", label: "侦查员甲", role: "investigator" },
    { id: "d", label: "犯罪嫌疑人", role: "suspect" },
  ]
  function 试块(源: string, 块: string, glossary: readonly string[] = []) {
    return 校验模型块(
      { kind: "note", sourceTurnIds: ["z"], text: 块 },
      {
        mode: "interrogation",
        speakers: 探针说话人,
        turns: [{ id: "z", speakerId: "d", startMs: 0, endMs: 1000, text: 源 }],
        glossary,
      },
    )
  }

  test("[FR-019] 否定动词表覆盖裸没/没有/未曾/未 + 常见动作动词（基础形与过形最长优先）", () => {
    expect(抽取否定确定性表达("他没说去过现场")).toContain("否:没说")
    expect(抽取否定确定性表达("他没拿钱")).toContain("否:没拿")
    expect(抽取否定确定性表达("他没有说")).toEqual(抽取否定确定性表达("他没说"))
    expect(抽取否定确定性表达("他未曾拿")).toEqual(抽取否定确定性表达("他未拿"))
    expect(抽取否定确定性表达("没给、没带、没看、没听、没做、没讲、没买、没卖、没签")).toEqual(
      expect.arrayContaining([
        "否:没给",
        "否:没带",
        "否:没看",
        "否:没听",
        "否:没做",
        "否:没讲",
        "否:没买",
        "否:没卖",
        "否:没签",
      ]),
    )
    // 屈折形优先于基础形，避免「没去过」被截成「没去」而与「没去」混同
    expect(抽取否定确定性表达("没去过")).toContain("否:没去过")
    expect(抽取否定确定性表达("没去")).toContain("否:没去")
    expect(抽取否定确定性表达("没去过")).not.toContain("否:没去")
    expect(抽取否定确定性表达("没看见")).toContain("否:没看见")
    expect(抽取否定确定性表达("没看见")).not.toContain("否:没看")
  })

  test("[FR-019] A-not-A、未来与常见固定短语（没关系/没办法/没问题/未成年）不误判为否定动作", () => {
    expect(抽取否定确定性表达("你拿不拿钱？")).toEqual([])
    expect(抽取否定确定性表达("是不是张三？")).toEqual([])
    expect(抽取否定确定性表达("未来会去")).toEqual([])
    expect(抽取否定确定性表达("没关系，没办法，没问题，未成年")).toEqual([])
  })

  test("[FR-019] 评审探针：他没说/他没拿被删否定 ⇒ fallback；没有说↔没说 仍等价", () => {
    for (const [源, 块] of [
      ["他没说去过现场。", "他说去过现场。"],
      ["他没拿钱。", "他拿了钱。"],
      ["他没有说。", "他说了。"],
    ] as const) {
      const 结果 = 试块(源, 块)
      expect(结果.kind, `${源} → ${块}`).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.some((r) => r.includes("否定/确定性表达未保留"))).toBe(true)
      }
    }
    for (const [源, 块] of [
      ["他没有说。", "他没说。"],
      ["他没说。", "他没有说。"],
      ["他没拿钱。", "他没拿钱。"],
      ["他没说去过现场。", "他没说去过现场。"],
    ] as const) {
      expect(试块(源, 块).kind, `${源} → ${块}`).toBe("note")
    }
  })

  test("[FR-019] 抽取时间令牌：中文时刻含时段归一，固定日期词单列；非时间「一点也不」不误抽", () => {
    expect(抽取时间令牌("下午三点开会")).toEqual(["TM:下午三点"])
    expect(抽取时间令牌("三点开会")).toEqual(["TM:三点"])
    expect(抽取时间令牌("下午3点开会")).toEqual([]) // 阿拉伯时刻由数字令牌保护
    expect(new Set(抽取时间令牌("三点钟"))).toEqual(new Set(["TM:三点"]))
    expect(new Set(抽取时间令牌("上午十时十分"))).toEqual(new Set(["TM:上午十点十分"]))
    expect(new Set(抽取时间令牌("下午三点半"))).toEqual(new Set(["TM:下午三点半"]))
    expect(new Set(抽取时间令牌("凌晨一点"))).toEqual(new Set(["TM:凌晨一点"]))
    expect(new Set(抽取时间令牌("一点半"))).toEqual(new Set(["TM:一点半"]))
    expect(new Set(抽取时间令牌("一点钟"))).toEqual(new Set(["TM:一点"]))
    expect(抽取时间令牌("今天下午三点在湖州")).toEqual(expect.arrayContaining(["TW:今天", "TM:下午三点"]))
    expect(抽取时间令牌("次日再来")).toEqual(["TW:次日"])
    expect(抽取时间令牌("他一点也不担心")).toEqual([])
    expect(抽取时间令牌("有一点担心")).toEqual([])
    expect(抽取时间令牌("快一点走")).toEqual([])
  })

  test("[FR-019] 评审探针：下午三点→下午四点 / 三点→四点 / 次日→当日 / 今天→明天 ⇒ fallback", () => {
    for (const [源, 块] of [
      ["下午三点在湖州见到了张三。", "下午四点在湖州见到了张三。"],
      ["三点见。", "四点见。"],
      ["下午三点开会。", "三点开会。"],
      ["次日再来。", "当日再来。"],
      ["今天去现场。", "明天去现场。"],
      ["他上午十时十分到的。", "他上午十一点到的。"],
    ] as const) {
      const 结果 = 试块(源, 块)
      expect(结果.kind, `${源} → ${块}`).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.some((r) => /时间/.test(r))).toBe(true)
      }
    }
    for (const 文本 of [
      "下午三点在湖州见到了张三。",
      "三点见。",
      "他上午十时十分到的。",
      "他一点也不担心。",
      "今天去现场。",
    ]) {
      expect(试块(文本, 文本).kind, 文本).toBe("note")
    }
  })

  test("[FR-019] 有+一个存在量词不保护、有人等价放行；五万/十万与三个/四个等数值仍保护", () => {
    expect(抽取数字令牌("现场有一个人")).toEqual([])
    expect(抽取数字令牌("现场有人")).toEqual([])
    expect(抽取数字令牌("他给了五万")).toContain("C:五万")
    expect(抽取数字令牌("他给了十万")).toContain("C:十万")
    expect(抽取数字令牌("来了三个")).toContain("C:三个")
    expect(抽取数字令牌("只有一个人")).toContain("C:一个")
    expect(抽取数字令牌("共有一个人")).toContain("C:一个")

    expect(试块("现场有一个人。", "现场有人。").kind).toBe("note")
    expect(试块("他给了五万。", "他给了十万。").kind).toBe("fallback")
    expect(试块("现场只有一个人。", "现场只有人。").kind).toBe("fallback")
    expect(试块("现场有一个人。", "现场有两个人。").kind).toBe("fallback")
  })

  test("[FR-028] 专名/地名/单位名经 glossary 显式保护：丢词或引入来源没有的词表词项 ⇒ fallback", () => {
    const 源 = "湖州市公安局城南派出所民警张三在德清县见到了李四。"
    const 词表 = ["张三", "李四", "湖州市公安局", "城南派出所", "德清县", "杭州市公安局", "余杭区"] as const
    expect(试块(源, 源, 词表).kind).toBe("note")
    for (const [块, 期望] of [
      ["湖州市公安局城南派出所民警张四在德清县见到了李四。", "专名词表词项未保留"],
      ["湖州市公安局城北派出所民警张三在德清县见到了李四。", "专名词表词项未保留"],
      ["湖州市公安局城南派出所民警张三在余杭区见到了李四。", "专名词表词项未保留"],
      ["杭州市公安局城南派出所民警张三在德清县见到了李四。", "来源中不存在的专名词表词项"],
    ] as const) {
      const 结果 = 试块(源, 块, 词表)
      expect(结果.kind, `${源} → ${块}`).toBe("fallback")
      if (结果.kind === "fallback") {
        expect(结果.reasons.some((r) => /专名词表/.test(r))).toBe(true)
        // 保留至少一条具体原因，避免误命中无关词
        expect(结果.reasons.some((r) => r.includes(期望))).toBe(true)
      }
    }
  })
})

describe("校验模型输出 / record：状态 ok/partial/failed 与 fallback [FR-011][FR-012][FR-019][FR-025]", () => {
  const 合法Qa = {
    kind: "qa",
    sourceTurnIds: ["t1", "t2"],
    question: "你叫什么名字？",
    answer: "我叫张三。",
    confirmations: ["侦查员复述后，嫌疑人确认姓名张三"],
  } as const

  test("[FR-011] 对话模式：全部合法 dialogue 块 ⇒ ok", async () => {
    const 输出 = JSON.stringify({
      blocks: [{ kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "今天下午3点去现场，3点见。" }],
    })
    const 结果 = await record({
      mode: "dialogue",
      speakers: 对话说话人,
      turns: 对话轮次,
      call: async () => 输出,
    })
    expect(结果).toEqual({
      status: "ok",
      blocks: [{ kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "今天下午3点去现场，3点见。" }],
    })
  })

  test("[FR-016][FR-017] 审讯模式：全部合法 qa/note 块 ⇒ ok，保留 confirmations 与来源", async () => {
    const 结果 = await record({
      mode: "interrogation",
      speakers: 审讯说话人,
      turns: 审讯轮次,
      glossary: ["张三"],
      call: async () =>
        JSON.stringify({
          blocks: [合法Qa, { kind: "note", sourceTurnIds: ["t3"], text: "待核实2024年3月5日行程。" }],
        }),
    })
    expect(结果.status).toBe("ok")
    expect(结果.blocks).toEqual([
      合法Qa,
      { kind: "note", sourceTurnIds: ["t3"], text: "待核实2024年3月5日行程。" },
    ])
  })

  test("[FR-012][FR-019] 至少一个合法块、另有块被拒 ⇒ partial，被拒块转 fallback 保留来源与中文原因", () => {
    const 结果 = 校验模型输出(
      JSON.stringify({
        blocks: [
          合法Qa,
          { kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫张三。" },
        ],
      }),
      审讯上下文,
    )
    expect(结果.status).toBe("partial")
    expect(结果.blocks.length).toBe(2)
    expect(结果.blocks[0]).toEqual(合法Qa)
    const 兜底 = 结果.blocks[1]
    expect(兜底.kind).toBe("fallback")
    if (兜底.kind === "fallback") {
      expect(兜底.sourceTurnIds).toEqual(["t1"])
      expect(兜底.reasons.length).toBeGreaterThan(0)
      expect(兜底.reasons.every((r) => /[\u4e00-\u9fff]/.test(r))).toBe(true)
      expect("question" in 兜底).toBe(false)
    }
  })

  test("[FR-019][FR-027] 模型输出非 JSON / 无 blocks / 空 blocks / blocks 非数组 ⇒ failed + 空 blocks", () => {
    for (const 输出 of ["整理好了", "{}", '{"blocks":[]}', '{"blocks":"x"}', '{"blocks":[1,2]}']) {
      const 结果 = 校验模型输出(输出, 审讯上下文)
      if (输出 === '{"blocks":[1,2]}') {
        // 非对象块无来源 ⇒ rejected，不输出空来源 fallback
        expect(结果).toEqual({ status: "failed", blocks: [] })
      } else {
        expect(结果).toEqual({ status: "failed", blocks: [] })
      }
    }
  })

  test("[FR-019] 所有块都被拒（无合法块，但来源存在）⇒ failed，保留 fallback 块", () => {
    const 结果 = 校验模型输出(
      JSON.stringify({
        blocks: [
          { kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫张三。" },
          { kind: "dialogue", sourceTurnIds: ["t1"], text: "x" },
        ],
      }),
      审讯上下文,
    )
    expect(结果.status).toBe("failed")
    expect(结果.blocks.length).toBe(2)
    expect(结果.blocks.every((b) => b.kind === "fallback")).toBe(true)
  })

  test("[FR-012][FR-025] 非法/缺失/空 sourceTurnIds 不产空来源 fallback：混合合法块 partial，全无效 failed", () => {
    const 部分 = 校验模型输出(
      JSON.stringify({
        blocks: [合法Qa, { kind: "note", sourceTurnIds: ["t404"], text: "x" }],
      }),
      审讯上下文,
    )
    expect(部分).toEqual({ status: "partial", blocks: [合法Qa] })

    const 混合拒 = 校验模型输出(
      JSON.stringify({
        blocks: [
          合法Qa,
          { kind: "note", sourceTurnIds: ["t404"], text: "x" },
          { kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫李四。" },
        ],
      }),
      审讯上下文,
    )
    expect(混合拒).toEqual({
      status: "partial",
      blocks: [
        合法Qa,
        { kind: "fallback", sourceTurnIds: ["t1"], reasons: [expect.stringContaining("角色")] },
      ],
    })

    const 全无效源 = 校验模型输出(
      JSON.stringify({
        blocks: [
          { kind: "note", sourceTurnIds: ["t404"], text: "x" },
          { kind: "note", sourceTurnIds: [], text: "y" },
          { kind: "note", text: "z" },
        ],
      }),
      审讯上下文,
    )
    expect(全无效源).toEqual({ status: "failed", blocks: [] })
  })

  test("[FR-025] record：模型抛错 / 超时中止 ⇒ failed + 空 blocks，只调用一次不重试", async () => {
    for (const 错误 of [
      new Error("ECONNRESET"),
      new DOMException("The operation was aborted.", "AbortError"),
    ]) {
      let 调用次数 = 0
      const 结果 = await record({
        mode: "interrogation",
        speakers: 审讯说话人,
        turns: 审讯轮次,
        call: async () => {
          调用次数++
          throw 错误
        },
      })
      expect(结果).toEqual({ status: "failed", blocks: [] })
      expect(调用次数).toBe(1)
    }
  })

  test("[FR-011][FR-017][FR-027][FR-028] record：按模式选提示词，用户提示含说话人/轮次/词表并合并去重", async () => {
    let 收到 = { system: "", prompt: "" }
    const 结果 = await record({
      mode: "interrogation",
      speakers: 审讯说话人,
      turns: 审讯轮次,
      glossary: [" 张三 ", "", "张三", "欧文分校"],
      call: async (input) => {
        收到 = input
        return JSON.stringify({ blocks: [合法Qa] })
      },
    })
    expect(结果.status).toBe("ok")
    expect(收到.system).toContain("审讯")
    expect(收到.prompt).toContain("interrogation")
    expect(收到.prompt).toContain("s1")
    expect(收到.prompt).toContain("侦查员甲")
    expect(收到.prompt).toContain("[t1]")
    expect(收到.prompt).toContain("你叫什么名字？")
    expect(收到.prompt).toContain("张三")
    expect(收到.prompt).toContain("欧文分校")
    expect(收到.prompt).toContain("专名词表")
    expect(收到.prompt.match(/张三/g)?.length).toBe(2) // 词表一次 + t2 文本一次
  })

  test("[FR-025] record：空 speakers/turns 直接 failed，不调模型", async () => {
    let 调用次数 = 0
    const 结果 = await record({
      mode: "interrogation",
      speakers: 审讯说话人,
      turns: [],
      call: async () => {
        调用次数++
        return '{"blocks":[]}'
      },
    })
    expect(结果).toEqual({ status: "failed", blocks: [] })
    expect(调用次数).toBe(0)
  })

  test("[FR-019] record 评审探针：中文时刻与裸没删否定同时出现 ⇒ failed + fallback（保留两条原因）", async () => {
    const 结果 = await record({
      mode: "interrogation",
      speakers: 审讯说话人,
      turns: [
        { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "他下午三点在湖州见到了谁？" },
        { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "他没说去过现场。" },
      ],
      call: async () =>
        JSON.stringify({
          blocks: [
            {
              kind: "qa",
              sourceTurnIds: ["t1", "t2"],
              question: "他下午四点在湖州见到了谁？",
              answer: "他说去过现场。",
            },
          ],
        }),
    })
    expect(结果.status).toBe("failed")
    expect(结果.blocks.length).toBe(1)
    const 块 = 结果.blocks[0]
    expect(块?.kind).toBe("fallback")
    if (块?.kind === "fallback") {
      expect(块.reasons.some((r) => /时间/.test(r))).toBe(true)
      expect(块.reasons.some((r) => r.includes("否定/确定性表达未保留"))).toBe(true)
    }
  })

  test("[FR-019] record 评审探针：来源「现场有一个人」→ 块「现场有人」不误拒", async () => {
    const 结果 = await record({
      mode: "dialogue",
      speakers: [{ id: "s1", label: "说话人1" }],
      turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "现场有一个人。" }],
      call: async () =>
        JSON.stringify({ blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "现场有人。" }] }),
    })
    expect(结果).toEqual({
      status: "ok",
      blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "现场有人。" }],
    })
  })
})
