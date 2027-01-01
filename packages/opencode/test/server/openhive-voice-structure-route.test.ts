/**
 * 语音整理 HTTP 出口（031 / T009）：`POST /openhive/voice/record`。
 *
 * 这里钉的是**入口契约**：
 * 1. 没身份 401（空体）；请求体缺字段 / 类型错 / 超限 400；
 * 2. 复用 `建模型调用` 的 provider/model 解析、实例上下文与超时/fail-open；
 * 3. 模型不可用 / 抛错 / 非 JSON ⇒ 200 `{status:"failed",blocks:[]}`（不丢原文、不无限重试）；
 * 4. 合法模型输出经后端校验后返回 ok/partial（被拒块转 fallback，不返回未校验原块）；
 * 5. 请求词表与环境词表合并后进入提示与事实校验。
 *
 * 不碰真模型、不发网络请求：成功路径注入假 `生成` 接缝。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { User } from "@opencode-ai/core/user"
import { migrate } from "@opencode-ai/auth/migrate"
import { restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { Context, Effect, Layer, Option } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { InstanceRef } from "../../src/effect/instance-ref"
import type { InstanceContext } from "../../src/project/instance-context"
import { InstanceStore } from "../../src/project/instance-store"
import { ModelNotFoundError, Provider } from "../../src/provider/provider"
import { OpenhivePg } from "../../src/server/openhive/pg"
import type { 词表读取器 } from "../../src/server/openhive/voice-glossary-store"
import type { 生成请求 } from "../../src/server/openhive/voice-proofread"
import {
  MAX_RECORD_TOTAL_CHARS,
  MAX_RECORD_TURNS,
  MAX_RECORD_TURN_CHARS,
  建路由,
} from "../../src/server/openhive/voice-structure"

/** 客户端契约：**写字面量，不 import 生产常量**（`#003-05`）。 */
const RECORD = "/openhive/voice/record"
const 环境词表变量 = "OPENHIVE_VOICE_GLOSSARY"

/** 实例上下文里才有的标记：假 InstanceStore 的 `provide` 把它塞进去，假 Provider 读它。 */
class 实例标记 extends Context.Service<实例标记, "在实例里">()("@test/record实例标记") {}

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

/** 能解析到语言模型的假 Provider：真实生成由注入的假 `生成` 接缝接管，不触网。 */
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

const 假用户 = { id: "aaaaaaaa-4444-4444-8444-444444444444" }
const 假身份层 = HttpRouter.middleware<{ requires: never; handles: never }>()(
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 本出口只读 `User` 的「在不在」，不读字段。
  Effect.succeed((effect) => Effect.provideService(effect, User.Service, 假用户 as User.Info)),
).layer

const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
afterAll(restorePoolMax)

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${假用户.id}, '940014', '结构路由民警', 'x', 'x', '基座单位', '甲部门', '基座科室', 1, 0, 'h', 0)
  `)
})

afterAll(async () => {
  await pg?.stop()
})

type 路由要求 =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

function 构建<A, E, R extends 路由要求>(层: Layer.Layer<A, E, R>) {
  return HttpRouter.toWebHandler(层, { disableLogger: true }).handler
}

type 生成器 = (请求: 生成请求) => Promise<{ text: string }>

function 路由层(记录: 记录, 选项: { 成功?: boolean; 生成?: 生成器 } = {}) {
  const provider = 选项.成功 ? 成功模型服务(记录) : 假模型服务(记录)
  return Layer.mergeAll(
    Layer.succeed(Provider.Service, provider),
    Layer.succeed(InstanceStore.Service, 假实例库(记录)),
    假身份层,
  )
}

function 应用(
  记录: 记录,
  选项: { 成功?: boolean; 生成?: 生成器; 读取词表?: 词表读取器 } = {},
) {
  const 结构路由 =
    选项.读取词表 === undefined
      ? 建路由(选项.生成)
      : 建路由({
          ...(选项.生成 === undefined ? {} : { 生成: 选项.生成 }),
          读取词表: 选项.读取词表,
        })
  return 构建(结构路由.pipe(Layer.provide(路由层(记录, 选项))))
}

function 无身份(记录: 记录) {
  return 构建(
    建路由().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Provider.Service, 假模型服务(记录)),
          Layer.succeed(InstanceStore.Service, 假实例库(记录)),
        ),
      ),
    ),
  )
}

function 无模型(记录: 记录) {
  return 构建(建路由().pipe(Layer.provide(Layer.mergeAll(Layer.succeed(InstanceStore.Service, 假实例库(记录)), 假身份层))))
}

function 请求(体: unknown, 目录?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (目录 !== undefined) headers["x-opencode-directory"] = encodeURIComponent(目录)
  return new Request(new URL(RECORD, "http://localhost"), {
    method: "POST",
    headers,
    body: JSON.stringify(体),
  })
}

const 合法说话人 = [
  { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
  { id: "s2", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
]
const 合法轮次 = [
  { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
  { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "我叫张三。" },
]
const 合法体 = (额外: Record<string, unknown> = {}) => ({
  mode: "interrogation",
  speakers: 合法说话人,
  turns: 合法轮次,
  providerID: "deepseek",
  modelID: "deepseek-flash",
  ...额外,
})
const 假成功输出 = async () => ({
  text: JSON.stringify({
    blocks: [
      {
        kind: "qa",
        sourceTurnIds: ["t1", "t2"],
        question: "你叫什么名字？",
        answer: "我叫张三。",
        confirmations: ["侦查员复述后，嫌疑人确认姓名张三"],
      },
    ],
  }),
})

type 处理器 = Awaited<ReturnType<typeof 应用>>

async function 回包(handler: 处理器, 体: unknown, 目录 = "/沙箱/属主/项目") {
  const response = await handler(请求(体, 目录), Context.empty())
  const text = await response.text()
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) }
}

async function 原始回包(handler: 处理器, body: string) {
  const response = await handler(
    new Request(new URL(RECORD, "http://localhost"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    Context.empty(),
  )
  const text = await response.text()
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) }
}

describe("整理出口：鉴权 / 400 / 上下文 / fail-open [FR-016][FR-018][FR-019][FR-025][FR-027]", () => {
  test("[FR-019][FR-025] 没有身份 ⇒ 401（空体），且连 Provider 都不碰", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(无身份(记录), 合法体())
    expect(status).toBe(401)
    expect(body).toBeUndefined()
    expect(记录.getModel).toEqual([])
    expect(记录.目录).toEqual([])
  })

  test("[FR-016][FR-019][FR-027] 请求体缺字段 / 类型错 / 非法模式 / 非法轮次 / 空文本沉默 / 词表类型错 ⇒ 400", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录)
    const 非法体: unknown[] = [
      [],
      { ...合法体(), mode: "meeting" },
      { ...合法体(), speakers: [] },
      { ...合法体(), speakers: [{ id: "s1", label: "甲" }, { id: "s1", label: "乙" }] },
      { ...合法体(), speakers: [{ id: "s1", label: "甲", role: "judge" }] },
      { ...合法体(), turns: [] },
      { ...合法体(), turns: [{ ...合法轮次[0], speakerId: "不存在" }] },
      { ...合法体(), turns: [{ ...合法轮次[0], startMs: Number.NaN }] },
      { ...合法体(), turns: [{ ...合法轮次[0], endMs: Number.POSITIVE_INFINITY }] },
      { ...合法体(), turns: [{ ...合法轮次[0], startMs: 2, endMs: 1 }] },
      { ...合法体(), turns: [{ ...合法轮次[0], text: "  " }] },
      { ...合法体(), providerID: "" },
      { ...合法体(), providerID: "   " },
      { ...合法体(), modelID: " \t " },
      { ...合法体(), modelID: undefined },
      { ...合法体(), glossary: "张三" },
      { ...合法体(), glossary: ["张三", 1] },
    ]
    for (const 体 of 非法体) {
      const { status } = await 回包(handler, 体)
      expect(status).toBe(400)
    }
    expect(记录.getModel).toEqual([])
    expect(记录.目录).toEqual([])

    const { status, body } = await 回包(handler, { ...合法体(), mode: "meeting" })
    expect(status).toBe(400)
    expect(body).toEqual({ error: expect.stringContaining("mode") })

    const 坏JSON = await 原始回包(handler, "{坏")
    expect(坏JSON.status).toBe(400)
  })

  test("[FR-019][FR-027] 长度超限（turns / 单轮 / 总长）⇒ 400 且不截断、不碰模型", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录)

    const 多轮 = Array.from({ length: MAX_RECORD_TURNS + 1 }, (_, i) => ({
      id: `t${i}`,
      speakerId: "s1",
      startMs: i,
      endMs: i + 1,
      text: "字",
    }))
    expect((await 回包(handler, 合法体({ turns: 多轮 }))).status).toBe(400)

    expect(
      (await 回包(handler, 合法体({ turns: [{ ...合法轮次[0], text: "字".repeat(MAX_RECORD_TURN_CHARS + 1) }] }))).status,
    ).toBe(400)

    const 每轮 = Math.floor(MAX_RECORD_TOTAL_CHARS / MAX_RECORD_TURN_CHARS) + 1
    const 总超 = Array.from({ length: 每轮 }, (_, i) => ({
      id: `t${i}`,
      speakerId: "s1",
      startMs: i,
      endMs: i + 1,
      text: "字".repeat(MAX_RECORD_TURN_CHARS),
    }))
    expect((await 回包(handler, 合法体({ turns: 总超 }))).status).toBe(400)
    expect(记录.getModel).toEqual([])
  })

  test("[FR-025] 按请求头目录补实例上下文并解析 provider/model；模型不可用 ⇒ 200 failed + 空 blocks", async () => {
    const 记录 = 新记录()
    const { status, body } = await 回包(应用(记录), 合法体())
    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", blocks: [] })
    expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
    expect(记录.目录).toEqual(["/沙箱/属主/项目"])
    expect(记录.标记).toBe("在")
  })

  test("[FR-025] 请求没带目录头 ⇒ 用 process.cwd()；没有 Provider ⇒ 200 failed（fail-open）", async () => {
    const 记录1 = 新记录()
    const handler = 应用(记录1)
    const response = await handler(请求(合法体()), Context.empty())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: "failed", blocks: [] })
    expect(记录1.目录).toEqual([process.cwd()])

    const 记录2 = 新记录()
    const { status, body } = await 回包(无模型(记录2), 合法体())
    expect(status).toBe(200)
    expect(body).toEqual({ status: "failed", blocks: [] })
    expect(记录2.目录).toEqual(["/沙箱/属主/项目"])
  })
})

describe("整理出口：模型成功 / partial / 失败 [FR-011][FR-016][FR-017][FR-019][FR-025][FR-027][FR-028]", () => {
  test("[FR-016][FR-017][FR-019][FR-028] 审讯成功：假生成器合法块 ⇒ 200 ok；请求+环境词表合并进提示与校验", async () => {
    const 记录 = 新记录()
    const 生成记录: 生成请求[] = []
    const 旧环境 = process.env[环境词表变量]
    process.env[环境词表变量] = "张三,环境词"
    try {
      const handler = 应用(记录, {
        成功: true,
        生成: async (req) => {
          生成记录.push(req)
          return 假成功输出()
        },
      })
      const { status, body } = await 回包(handler, 合法体({ glossary: ["张三", "欧文分校"] }))

      expect(status).toBe(200)
      expect(body).toEqual({
        status: "ok",
        blocks: [
          {
            kind: "qa",
            sourceTurnIds: ["t1", "t2"],
            question: "你叫什么名字？",
            answer: "我叫张三。",
            confirmations: ["侦查员复述后，嫌疑人确认姓名张三"],
          },
        ],
      })
      expect(记录.getModel).toEqual([["deepseek", "deepseek-flash"]])
      expect(记录.目录).toEqual(["/沙箱/属主/项目"])
      expect(记录.标记).toBe("在")
    } finally {
      if (旧环境 === undefined) delete process.env[环境词表变量]
      else process.env[环境词表变量] = 旧环境
    }

    expect(生成记录.length).toBe(1)
    expect(生成记录[0].temperature).toBe(0)
    expect(生成记录[0].maxRetries).toBe(1)
    expect(生成记录[0].system).toContain("审讯")
    expect(生成记录[0].prompt).toContain("张三")
    expect(生成记录[0].prompt).toContain("欧文分校")
    expect(生成记录[0].prompt).toContain("环境词")
    expect(生成记录[0].prompt).not.toContain("、、")
  })

  test("[FR-011][FR-027] 对话成功：dialogue 块 ⇒ 200 ok，使用对话提示词", async () => {
    const 记录 = 新记录()
    const 生成记录: 生成请求[] = []
    const 对话体 = {
      mode: "dialogue",
      speakers: [
        { id: "s1", label: "说话人1" },
        { id: "s2", label: "说话人2" },
      ],
      turns: [
        { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "今天下午3点去现场。" },
        { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "好的，3点见。" },
      ],
      providerID: "deepseek",
      modelID: "deepseek-flash",
    }
    const 块 = { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "今天下午3点去现场，3点见。" }
    const handler = 应用(记录, {
      成功: true,
      生成: async (req) => {
        生成记录.push(req)
        return { text: JSON.stringify({ blocks: [块] }) }
      },
    })
    const { status, body } = await 回包(handler, 对话体)
    expect(status).toBe(200)
    expect(body).toEqual({ status: "ok", blocks: [块] })
    expect(生成记录.length).toBe(1)
    expect(生成记录[0].system).toContain("对话")
    expect(生成记录[0].system).not.toContain("沉默")
  })

  test("[FR-019][FR-028] 环境词表也参与事实校验：来源含环境词项而块未保留 ⇒ 200 failed + fallback", async () => {
    const 记录 = 新记录()
    const 旧环境 = process.env[环境词表变量]
    process.env[环境词表变量] = "张三"
    try {
      const handler = 应用(记录, {
        成功: true,
        生成: async () => ({
          text: JSON.stringify({
            blocks: [{ kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫李四。" }],
          }),
        }),
      })
      const { status, body } = await 回包(handler, 合法体())
      expect(status).toBe(200)
      expect(body).toEqual({
        status: "failed",
        blocks: [
          {
            kind: "fallback",
            sourceTurnIds: ["t1", "t2"],
            reasons: [expect.stringContaining("专名词表词项未保留")],
          },
        ],
      })
    } finally {
      if (旧环境 === undefined) delete process.env[环境词表变量]
      else process.env[环境词表变量] = 旧环境
    }
  })

  test("[FR-019] 评审探针成功路径：中文时刻/裸没改写经 POST /record 被拒为 fallback", async () => {
    const 记录 = 新记录()
    const handler = 应用(记录, {
      成功: true,
      生成: async () => ({
        text: JSON.stringify({
          blocks: [
            {
              kind: "qa",
              sourceTurnIds: ["t1", "t2"],
              question: "他下午四点在湖州见到了谁？",
              answer: "他说去过现场。",
            },
          ],
        }),
      }),
    })
    const 体 = 合法体({
      turns: [
        { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "他下午三点在湖州见到了谁？" },
        { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "他没说去过现场。" },
      ],
    })
    const { status, body } = await 回包(handler, 体)
    expect(status).toBe(200)
    expect(body).toEqual({
      status: "failed",
      blocks: [
        {
          kind: "fallback",
          sourceTurnIds: ["t1", "t2"],
          reasons: expect.arrayContaining([
            expect.stringContaining("时间"),
            expect.stringContaining("否定/确定性表达未保留"),
          ]),
        },
      ],
    })
  })

  test("[FR-012][FR-019][FR-025] 至少一块被拒 ⇒ 200 partial，被拒块为 fallback（保留来源与原因）", async () => {
    const 记录 = 新记录()
    const 生成器: 生成器 = async () => ({
      text: JSON.stringify({
        blocks: [
          { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。" },
          { kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫张三。" },
        ],
      }),
    })
    const handler = 应用(记录, { 成功: true, 生成: 生成器 })
    const { status, body } = await 回包(handler, 合法体())
    expect(status).toBe(200)
    expect(body).toEqual({
      status: "partial",
      blocks: [
        { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。" },
        { kind: "fallback", sourceTurnIds: ["t1"], reasons: [expect.stringContaining("角色")] },
      ],
    })
  })

  test("[FR-012][FR-025] 非法/缺失源码不产空来源 fallback：混合合法块 ⇒ 200 partial 仅合法块；全无效 ⇒ 200 failed 空 blocks", async () => {
    const 记录 = 新记录()
    const 合法Qa = { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。" }
    const 部分Handler = 应用(记录, {
      成功: true,
      生成: async () => ({
        text: JSON.stringify({
          blocks: [合法Qa, { kind: "note", sourceTurnIds: ["t404"], text: "x" }],
        }),
      }),
    })
    expect(await 回包(部分Handler, 合法体())).toEqual({ status: 200, body: { status: "partial", blocks: [合法Qa] } })

    const 全无效Handler = 应用(记录, {
      成功: true,
      生成: async () => ({
        text: JSON.stringify({
          blocks: [
            { kind: "note", sourceTurnIds: ["t404"], text: "x" },
            { kind: "note", sourceTurnIds: [], text: "y" },
          ],
        }),
      }),
    })
    expect(await 回包(全无效Handler, 合法体())).toEqual({ status: 200, body: { status: "failed", blocks: [] } })
  })

  test("[FR-012][FR-019][FR-025] 整批被拒 / 非 JSON / 生成器抛错 ⇒ 200 failed，不返回未校验块", async () => {
    const 记录 = 新记录()

    const 整批拒 = 应用(记录, {
      成功: true,
      生成: async () => ({
        text: JSON.stringify({
          blocks: [{ kind: "qa", sourceTurnIds: ["t1"], question: "你叫什么名字？", answer: "我叫张三。" }],
        }),
      }),
    })
    const 整批结果 = await 回包(整批拒, 合法体())
    expect(整批结果.status).toBe(200)
    expect(整批结果.body).toEqual({
      status: "failed",
      blocks: [
        {
          kind: "fallback",
          sourceTurnIds: ["t1"],
          reasons: [expect.stringContaining("角色")],
        },
      ],
    })

    const 非JSON = 应用(记录, { 成功: true, 生成: async () => ({ text: "整理好了" }) })
    expect(await 回包(非JSON, 合法体())).toEqual({ status: 200, body: { status: "failed", blocks: [] } })

    let 调用次数 = 0
    const 抛错 = 应用(记录, {
      成功: true,
      生成: async () => {
        调用次数++
        throw new Error("ECONNRESET")
      },
    })
    expect(await 回包(抛错, 合法体())).toEqual({ status: 200, body: { status: "failed", blocks: [] } })
    expect(调用次数).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 032 T014：整理出口自动使用数据库词表（FR-017 / FR-019 / FR-021 / FR-022）
// ---------------------------------------------------------------------------

function 捕获整理生成() {
  const 提示词: string[] = []
  const 生成 = async (请求: 生成请求) => {
    提示词.push(请求.prompt)
    return 假成功输出()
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

const 成功块 = {
  kind: "qa",
  sourceTurnIds: ["t1", "t2"],
  question: "你叫什么名字？",
  answer: "我叫张三。",
  confirmations: ["侦查员复述后，嫌疑人确认姓名张三"],
}

describe("整理出口：自动使用数据库词表（032 T014）", () => {
  test("[032][FR-017][FR-021][FR-022] 合并顺序为项目→全局→请求→环境并去重；读取器收到登录用户与请求", async () => {
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    const 收到: Array<{ userId: string; 目录: string | undefined }> = []
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: {
        read: (request, userId) => {
          收到.push({ userId, 目录: request.headers["x-opencode-directory"] })
          return Effect.succeed({ project: ["甲项目词", "共享词"], global: ["共享词", "乙全局词"] })
        },
      },
    })

    await 在环境词表("丙请求词，丁环境词", async () => {
      const { status, body } = await 回包(handler, 合法体({ glossary: ["乙全局词", "丙请求词"] }))
      expect(status).toBe(200)
      expect(body).toEqual({ status: "ok", blocks: [成功块] })
    })

    expect(提示词).toHaveLength(1)
    expect(提示词表(提示词[0])).toEqual(["甲项目词", "共享词", "乙全局词", "丙请求词", "丁环境词"])
    expect(收到).toEqual([{ userId: 假用户.id, 目录: encodeURIComponent("/沙箱/属主/项目") }])
  })

  test("[032][FR-017][FR-022] 数据库项目词进入整理提示与事实校验：来源含项目词而模型块缺失 ⇒ fallback", async () => {
    const 记录 = 新记录()
    const 提示词: string[] = []
    const handler = 应用(记录, {
      成功: true,
      读取词表: { read: () => Effect.succeed({ project: ["循证行动"], global: [] }) },
      生成: async (请求) => {
        提示词.push(请求.prompt)
        return {
          text: JSON.stringify({
            blocks: [{ kind: "qa", sourceTurnIds: ["t1", "t2"], question: "你叫什么名字？", answer: "我叫张三。" }],
          }),
        }
      },
    })

    const { status, body } = await 回包(
      handler,
      合法体({
        turns: [
          { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
          { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "我叫循证行动。" },
        ],
      }),
    )

    expect(status).toBe(200)
    expect(body).toEqual({
      status: "failed",
      blocks: [
        {
          kind: "fallback",
          sourceTurnIds: ["t1", "t2"],
          reasons: [expect.stringContaining("专名词表词项未保留")],
        },
      ],
    })
    expect(提示词表(提示词[0])).toEqual(["循证行动"])
  })

  test("[032][FR-018] 保存词表后下一次请求立即使用最新词表（无缓存陈旧值）", async () => {
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    let 当前 = { project: ["旧项目词"], global: ["旧全局词"] }
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: { read: () => Effect.succeed(当前) },
    })

    await 在环境词表(undefined, async () => {
      expect((await 回包(handler, 合法体())).status).toBe(200)
      当前 = { project: ["新项目词"], global: ["新全局词"] }
      expect((await 回包(handler, 合法体())).status).toBe(200)
    })

    expect(提示词).toHaveLength(2)
    expect(提示词表(提示词[0])).toEqual(["旧项目词", "旧全局词"])
    expect(提示词表(提示词[1])).toEqual(["新项目词", "新全局词"])
  })

  test("[032][FR-017] 项目词优先，合并超过 2000 条按上限截断（请求词补位）", async () => {
    const 记录 = 新记录()
    const 项目词 = Array.from({ length: 1000 }, (_, i) => `项目词${String(i).padStart(3, "0")}`)
    const 全局词 = Array.from({ length: 999 }, (_, i) => `全局词${String(i).padStart(3, "0")}`)
    const { 提示词, 生成 } = 捕获整理生成()
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: { read: () => Effect.succeed({ project: 项目词, global: 全局词 }) },
    })

    await 在环境词表("环境被截词", async () => {
      const { status } = await 回包(handler, 合法体({ glossary: ["请求被截词"] }))
      expect(status).toBe(200)
    })

    const 表 = 提示词表(提示词[0])
    expect(表).toHaveLength(2000)
    expect(表.slice(0, 1000)).toEqual(项目词)
    expect(表.slice(1000, 1999)).toEqual(全局词)
    expect(表[1999]).toBe("请求被截词")
    expect(表).not.toContain("环境被截词")
  })

  test("[032][FR-019] 词表读取异常且模型不可用 ⇒ 200 failed 空 blocks（不 500）", async () => {
    const 记录 = 新记录()
    let 调用 = 0
    const handler = 应用(记录, {
      读取词表: {
        read: () => {
          调用++
          return Effect.die(new Error("voice_glossary 读取故障"))
        },
      },
    })

    await 在环境词表(undefined, async () => {
      const { status, body } = await 回包(handler, 合法体())
      expect(status).toBe(200)
      expect(body).toEqual({ status: "failed", blocks: [] })
    })
    expect(调用).toBe(1)
  })

  test("[032][FR-019][FR-021] 词表读取异常 ⇒ 旧请求 glossary/环境词表照常生效（不 500）", async () => {
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    let 调用 = 0
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: {
        read: () => {
          调用++
          return Effect.die(new Error("voice_glossary 读取故障"))
        },
      },
    })

    await 在环境词表("环境词甲，环境词乙", async () => {
      const { status } = await 回包(handler, 合法体({ glossary: ["请求词甲", "环境词甲"] }))
      expect(status).toBe(200)
    })

    expect(调用).toBe(1)
    expect(提示词表(提示词[0])).toEqual(["请求词甲", "环境词甲", "环境词乙"])
  })

  test("[032][FR-006] 读取器只给全局词（非成员语义）⇒ 提示词仅含全局词，不含项目词", async () => {
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: { read: () => Effect.succeed({ project: [], global: ["全局可读词"] }) },
    })

    await 在环境词表(undefined, async () => {
      expect((await 回包(handler, 合法体())).status).toBe(200)
    })

    expect(提示词表(提示词[0])).toEqual(["全局可读词"])
  })

  test("[032][FR-019][FR-021] 无数据库/实例层且未注入读取器 ⇒ 空词表与既有基线一致", async () => {
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    const handler = 应用(记录, { 成功: true, 生成 })

    await 在环境词表(undefined, async () => {
      const { status } = await 回包(handler, 合法体())
      expect(status).toBe(200)
    })

    expect(提示词表(提示词[0])).toEqual([])
    expect(提示词[0]).not.toContain("【专名词表")
  })

  test("[032][FR-017] 401/400 请求在读取词表前返回（不触发词表读取器）", async () => {
    const 记录 = 新记录()
    let 调用 = 0
    const 读取词表: 词表读取器 = {
      read: () => {
        调用++
        return Effect.succeed({ project: ["不该被读"], global: [] })
      },
    }

    const 无身份handler = 构建(
      建路由({ 读取词表 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Provider.Service, 成功模型服务(记录)),
            Layer.succeed(InstanceStore.Service, 假实例库(记录)),
          ),
        ),
      ),
    )
    expect((await 回包(无身份handler, 合法体())).status).toBe(401)

    const handler = 应用(记录, { 读取词表 })
    expect((await 回包(handler, { ...合法体(), mode: "meeting" })).status).toBe(400)
    expect(调用).toBe(0)
  })

  test("[032][FR-007][FR-021] 整理词表（数据库/请求/环境）原文不写入日志", async () => {
    const [项目词, 全局词, 请求词, 环境词] = ["整理项目敏感甲", "整理全局敏感乙", "整理请求敏感丙", "整理环境敏感丁"]
    const 记录 = 新记录()
    const { 提示词, 生成 } = 捕获整理生成()
    const handler = 应用(记录, {
      成功: true,
      生成,
      读取词表: { read: () => Effect.succeed({ project: [项目词], global: [全局词] }) },
    })

    const 探针 = 捕获控制台()
    try {
      await 在环境词表(环境词, async () => {
        const { status, body } = await 回包(handler, 合法体({ glossary: [请求词] }))
        expect(status).toBe(200)
        expect(body).toEqual({ status: "ok", blocks: [成功块] })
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
// 032 T014 · 生产正线接线：OpenhivePg/Database/InstanceStore 层存在时的真实读取
// ---------------------------------------------------------------------------

function 项目实例库(项目ID: string, 目录记录: string[]): InstanceStore.Interface {
  const 未用 = () => Effect.die(new Error("假 InstanceStore：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    load: 未用,
    reload: 未用,
    dispose: 未用,
    disposeDirectory: 未用,
    disposeAll: 未用,
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      目录记录.push(input.directory)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只补 resolver 会读的 project.id。
      const ctx = {
        directory: input.directory,
        worktree: input.directory,
        project: { id: 项目ID },
      } as unknown as InstanceContext
      return effect.pipe(Effect.provideService(InstanceRef, ctx))
    },
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的 provide。
  return 服务 as unknown as InstanceStore.Interface
}

/** 成员角色命中 PG 行后不应再访问每用户库；真被访问就炸成 fail-open 空词表，断言立刻变红。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只用于断言「不会被访问」。
const 不可访问的每用户库 = {
  get db(): never {
    throw new Error("词表正线：成员角色命中 PG 时不应访问每用户库")
  },
} as unknown as Database.Interface

describe("[FR-017][FR-019][FR-022] 032 T014 段落与整理路由正线读取数据库词表", () => {
  test("[032][FR-017][FR-022] 层齐备且不注入读取器 ⇒ 项目词与全局词按序进入整理与段落提示词", async () => {
    const DB = pg?.db
    if (DB === undefined) throw new Error("PGlite 夹具尚未启动")

    const 项目ID = "t014-proj-positive"
    const 项目词 = "正线结构项目词"
    const 全局词 = "正线结构全局词"

    await DB.execute(sql`
      insert into auth.project_member (project_id, user_id, role, time_created)
      values (${项目ID}, ${假用户.id}, 'member', 0)
    `)
    await DB.execute(sql`
      insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
      values
        ('t014-gl-positive-project', 'project', ${项目ID}, ${项目词}, null, 1, 1),
        ('t014-gl-positive-global', 'global', null, ${全局词}, null, 1, 1)
    `)

    const 目录记录: string[] = []
    const 层 = Layer.mergeAll(
      Layer.succeed(Provider.Service, 成功模型服务(新记录())),
      Layer.succeed(InstanceStore.Service, 项目实例库(项目ID, 目录记录)),
      Layer.succeed(OpenhivePg.Service, { pg: () => DB }),
      Layer.succeed(Database.Service, 不可访问的每用户库),
      假身份层,
    )

    const 整理提示词: string[] = []
    const 整理路由 = 建路由({
      生成: async (请求) => {
        整理提示词.push(请求.prompt)
        return 假成功输出()
      },
    })
    const 整理handler = HttpRouter.toWebHandler(整理路由.pipe(Layer.provide(层)), { disableLogger: true }).handler
    const 整理响应 = await 整理handler(请求(合法体(), "/沙箱/属主/项目"), Context.empty())
    const 整理文本 = await 整理响应.text()
    expect(整理响应.status).toBe(200)
    expect(JSON.parse(整理文本)).toEqual({ status: "ok", blocks: [成功块] })
    expect(整理提示词).toHaveLength(1)
    const 整理表 = 提示词表(整理提示词[0])
    expect(整理表).toContain(项目词)
    expect(整理表).toContain(全局词)
    expect(整理表.indexOf(项目词)).toBeLessThan(整理表.indexOf(全局词))

    const 段落提示词: string[] = []
    const 段落原文 = "今天上午我们开了会。会上决定下午去现场。"
    const 段落路由 = 建路由({
      生成: async (请求) => {
        段落提示词.push(请求.prompt)
        return { text: JSON.stringify({ text: 段落原文 }) }
      },
    })
    const 段落handler = HttpRouter.toWebHandler(段落路由.pipe(Layer.provide(层)), { disableLogger: true }).handler
    const 段落响应 = await 段落handler(
      new Request(new URL("/openhive/voice/paragraph", "http://localhost"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencode-directory": encodeURIComponent("/沙箱/属主/项目"),
        },
        body: JSON.stringify({ text: 段落原文, providerID: "deepseek", modelID: "deepseek-flash" }),
      }),
      Context.empty(),
    )
    const 段落文本 = await 段落响应.text()
    expect(段落响应.status).toBe(200)
    expect(JSON.parse(段落文本)).toEqual({ status: "unchanged", text: 段落原文 })
    expect(段落提示词).toHaveLength(1)
    const 段落表 = 提示词表(段落提示词[0])
    expect(段落表).toContain(项目词)
    expect(段落表).toContain(全局词)
    expect(段落表.indexOf(项目词)).toBeLessThan(段落表.indexOf(全局词))

    expect(目录记录.length).toBeGreaterThanOrEqual(2)
    expect(目录记录.every((项) => 项 === "/沙箱/属主/项目")).toBe(true)
  })
})
