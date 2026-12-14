export * as OpenhiveVoiceProofread from "./voice-proofread"

import { User } from "@opencode-ai/core/user"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SharedV2ProviderOptions } from "@ai-sdk/provider"
import { generateText, type LanguageModel } from "ai"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"

/**
 * 语音定稿的 LLM 校对（025 扩展，2026-12-13）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 为什么只收「编辑清单」而不是校对后的全文
 *
 * 2026-12-13 离线评测（75 秒样本，deepseek-flash / v4-pro）：整段校对能把 5 处真错全改对，
 * 但同一个输入跑三次会出三种结果，其中一次把「几乎」改成了「基于」——**全文重写的误改无边界**。
 * 收编辑清单把改动限制在「原文里逐字且唯一出现的一段」上，重写、调序、增删段落都进不来。
 *
 * ## 护栏（任何一条不过 ⇒ 整批拒绝、保留原文）
 *
 * - 单条 `old` 必须在原文里**恰好出现一次**（出现两次就不知道该改哪一处）；
 * - 多条编辑的范围不得重叠；
 * - 条数 ≤ `MAX_EDITS`，总长变化 ≤ 20%；
 * - 模型输出解析不出来、调用失败、超时 ⇒ 原样返回（fail-open）。
 *
 * ## 不记转写文字
 *
 * 审计口径只记元数据。本模块不写任何日志，也不把 `text` 拼进错误信息。
 *
 * ## 为什么对 deepseek 关思考（2026-12-14）
 *
 * 实测 75 秒录音的 245 字转写：`deepseek-flash` 默认开思考，校对一次产出
 * 2748–3871 个 reasoning token，墙钟 9.1–14.5 秒；同一文本 `thinking disabled`
 * 后 0.47–0.68 秒，编辑清单质量不降（真实转写 4/4 合格、25 例回归 24/25）。
 * 慢的是思考 token（随文本长度增长），不是网络或路由（开销 22–45ms）。
 * 只对 `providerID === "deepseek"` 发这个键：其他 provider 不认识的字段可能被拒。
 */

/** 客户端契约（前端 `proofread-api.ts` 另写一份字面量，刻意不共享）。 */
export const PATH = {
  proofread: "/openhive/voice/proofread",
} as const

/** 超过这个长度不校对：延迟随字数线性涨，长口述等不起（评测：600 字约 8–19 秒）。 */
export const MAX_INPUT_CHARS = 1_500

/** 单次最多接受的编辑条数：再多就不是「校对」而是「重写」。 */
export const MAX_EDITS = 30

/** 结果相对原文的长度变化上限（20%）：重写、扩写、缩写都会撞到这条。 */
const MAX_LENGTH_DELTA = 0.2

/**
 * 系统提示：只要三类修正，且必须回编辑清单 JSON。
 *
 * 两条口径是实测补的（2026-12-14）：
 * - **数字保持阿拉伯写法**：只写「禁止改动数字写法」时，关思考后 3/3 次把「1份」改成
 *   「一份」，正好撤销「转写里的数字一律用阿拉伯数字」这条要求；
 * - **old 覆盖完整上下文**：不写时会出现「生产力」→「生产力、」这种把
 *   「生产力的认知」改成「生产力、的认知」的半截替换。
 */
export const 系统提示 = `你在校对一段中文语音转写文本。只允许修正下面三类问题：
1. 同音/近音错别字；
2. 标点与断句；
3. 明显的漏字或多字。
禁止改写句式、润色、增删信息、调整语序、替换同义词。
数字必须保持原文的阿拉伯数字写法（例如 1份、1个、47秒、23分钟），不得改成汉字数字（一份、一个）。
每处修正的 old 要包含改动所需的完整上下文，不要只替换半个词组（例如不要只把「生产力」改成「生产力、」，要把带「的」的整段一起换掉）。
不确定的地方保留原文。

严格按下面的 JSON 输出，不要输出任何其他文字：
{"edits":[{"old":"原文中一段逐字连续的文字","new":"替换后的文字"}]}
规则：old 必须在原文中逐字出现且只出现一次；没有需要修改的就输出 {"edits":[]}。`

export interface Edit {
  readonly old: string
  readonly new: string
}

export interface ModelCallInput {
  readonly system: string
  readonly prompt: string
}

/** 模型调用的唯一接缝：路由层注入真调用，测试注入假调用。 */
export type ModelCall = (input: ModelCallInput) => Promise<string>

/** 从模型输出里取出第一个**配平**的 JSON 对象（允许围栏与前后解释）。 */
function 取第一个对象(输出: string): unknown {
  const 开始 = 输出.indexOf("{")
  if (开始 === -1) return undefined
  let 深度 = 0
  let 在串里 = false
  let 转义 = false
  for (let i = 开始; i < 输出.length; i++) {
    const c = 输出[i]
    if (在串里) {
      if (转义) 转义 = false
      else if (c === "\\") 转义 = true
      else if (c === '"') 在串里 = false
      continue
    }
    if (c === '"') {
      在串里 = true
      continue
    }
    if (c === "{") 深度++
    else if (c === "}") {
      深度--
      if (深度 === 0) {
        try {
          return JSON.parse(输出.slice(开始, i + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 解析模型输出里的编辑清单。任何形状不对都是 `undefined`——调用方据此保留原文，
 * 不做「尽量修一修」的猜测。
 */
export function parseEdits(输出: string): readonly Edit[] | undefined {
  const 对象 = 取第一个对象(输出)
  if (!isRecord(对象)) return undefined
  const edits = 对象["edits"]
  if (!Array.isArray(edits)) return undefined
  if (edits.length > MAX_EDITS) return undefined

  const parsed: Edit[] = []
  for (const item of edits) {
    if (!isRecord(item)) return undefined
    const old = item["old"]
    const replacement = item["new"]
    if (typeof old !== "string" || old === "") return undefined
    if (typeof replacement !== "string") return undefined
    parsed.push({ old, new: replacement })
  }
  return parsed
}

/** 返回 `old` 在 `text` 里出现的次数与第一次的位置。 */
function 定位(text: string, old: string): { count: number; at: number } {
  let count = 0
  let at = -1
  let from = 0
  for (;;) {
    const p = text.indexOf(old, from)
    if (p === -1) break
    count++
    if (at === -1) at = p
    from = p + 1
  }
  return { count, at }
}

/**
 * 把编辑清单落到原文上。任何一条不合格就整批拒绝（返回 `undefined`）。
 *
 * 空清单返回原文——那不是失败，是「模型认为无需改动」；是否算「校对过」由 `proofread`
 * 按条数决定。
 */
export function applyEdits(text: string, edits: readonly Edit[]): string | undefined {
  if (edits.length === 0) return text
  if (edits.length > MAX_EDITS) return undefined

  const 落点: Array<{ start: number; end: number; next: string }> = []
  for (const edit of edits) {
    const { count, at } = 定位(text, edit.old)
    if (count !== 1) return undefined
    落点.push({ start: at, end: at + edit.old.length, next: edit.new })
  }
  落点.sort((a, b) => a.start - b.start)
  for (let i = 1; i < 落点.length; i++) {
    // 相邻（前一个 end === 后一个 start）允许；真正重叠才拒绝。
    if (落点[i].start < 落点[i - 1].end) return undefined
  }

  let 结果 = ""
  let 游标 = 0
  for (const 点 of 落点) {
    结果 += text.slice(游标, 点.start) + 点.next
    游标 = 点.end
  }
  结果 += text.slice(游标)

  if (text.length > 0) {
    const 变化 = Math.abs(结果.length - text.length) / text.length
    if (变化 > MAX_LENGTH_DELTA) return undefined
  }
  return 结果
}

/**
 * 调一次模型并落地编辑。空文本 / 超长 / 调用失败 / 输出不合形状 / 编辑落不下去
 * 一律原样返回（`corrected: false`）。
 */
export async function proofread(input: {
  readonly text: string
  readonly call: ModelCall
}): Promise<{ text: string; corrected: boolean }> {
  const { text, call } = input
  if (text.trim() === "" || text.length > MAX_INPUT_CHARS) {
    return { text, corrected: false }
  }

  let 输出: string
  try {
    输出 = await call({ system: 系统提示, prompt: text })
  } catch {
    return { text, corrected: false }
  }

  const edits = parseEdits(输出)
  if (edits === undefined) return { text, corrected: false }
  const 校对后 = applyEdits(text, edits)
  if (校对后 === undefined) return { text, corrected: false }
  return { text: 校对后, corrected: edits.length > 0 && 校对后 !== text }
}

// ---------------------------------------------------------------------------
// HTTP 出口：`POST /openhive/voice/proofread`
// ---------------------------------------------------------------------------

const BAD_REQUEST = 400
const UNAUTHORIZED = 401

/** 模型调用自己的上限。客户端超时 35 秒（`proofread-api.ts`），两头一致，别一边等另一边。 */
const 模型超时ms = 35_000

function ok(value: unknown) {
  return HttpServerResponse.jsonUnsafe(value, { status: 200 })
}

function fail(status: number, message: string) {
  return HttpServerResponse.jsonUnsafe({ error: message }, { status })
}

function unauthorized() {
  return HttpServerResponse.empty({ status: UNAUTHORIZED })
}

/** 请求期取身份（`Option.none` = 无凭证）。 */
const 身份 = Effect.serviceOption(User.Service)

function 读取体(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (value: unknown) => value,
    }),
  )
}

/** 生成器的接线子集：测试注入假生成器用，不照抄 `generateText` 的完整类型。 */
export interface 生成请求 {
  readonly model: unknown
  readonly system: string
  readonly prompt: string
  readonly temperature: number
  readonly abortSignal: AbortSignal
  readonly maxRetries: number
  readonly providerOptions?: SharedV2ProviderOptions
}

export type 文本生成器 = (请求: 生成请求) => Promise<{ text: string }>

/** 真生成器：把接线子集交给 AI SDK。 */
const 默认生成: 文本生成器 = async (请求) => {
  const 结果 = await generateText({
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 语言模型由 Provider 解析，接缝只透传。
    model: 请求.model as LanguageModel,
    system: 请求.system,
    prompt: 请求.prompt,
    temperature: 请求.temperature,
    abortSignal: 请求.abortSignal,
    maxRetries: 请求.maxRetries,
    ...(请求.providerOptions === undefined ? {} : { providerOptions: 请求.providerOptions }),
  })
  return { text: 结果.text }
}

/**
 * deepseek 系列默认开思考。校对是逐字比对，思考 token 会随文本长度涨到几千
 * （245 字实测 2748–3871 个，墙钟 9–15 秒）；关掉后同一文本 0.47–0.68 秒。
 * 只对 `deepseek` 发这个键：其他 provider 不认识的字段可能被上游拒绝。
 */
function 推理选项(providerID: string): SharedV2ProviderOptions | undefined {
  if (providerID !== "deepseek") return undefined
  return { deepseek: { thinking: { type: "disabled" } } }
}

/**
 * 按请求带来的 `providerID/modelID` 取语言模型，并包成 `ModelCall`。
 *
 * `provider` 由**层构造期**捕获后传进来（见 `出口依赖`）；这里不 `yield* Provider.Service`。
 *
 * **任何失败都返回 `undefined`**（包括解析期缺陷）：校对是增强，模型没配好不该让
 * 用户的口述报错。`catchCause` 而不是 `catch`——`InstanceState` 缺实例时是 die，
 * typed `catch` 接不住。
 *
 * `生成` 是测试接缝（默认即 AI SDK）；`maxRetries: 1`：默认 2 会让失败重试把最坏墙钟放大三倍。
 */
export function 建模型调用(
  provider: Provider.Interface,
  providerID: string,
  modelID: string,
  生成: 文本生成器 = 默认生成,
): Effect.Effect<ModelCall | undefined> {
  const 选项 = 推理选项(providerID)
  return Effect.gen(function* () {
    const resolved = yield* provider.getModel(ProviderV2.ID.make(providerID), ModelV2.ID.make(modelID))
    return yield* provider.getLanguage(resolved)
  }).pipe(
    Effect.map(
      (语言): ModelCall =>
        async (input) => {
          const 结果 = await 生成({
            model: 语言,
            system: input.system,
            prompt: input.prompt,
            temperature: 0,
            abortSignal: AbortSignal.timeout(模型超时ms),
            maxRetries: 1,
            ...(选项 === undefined ? {} : { providerOptions: 选项 }),
          })
          return 结果.text
        },
    ),
    Effect.catchCause(() => Effect.succeed(undefined)),
  )
}

/** 请求落在哪个目录。锚定/项目定位中间件已把 `x-opencode-directory` 改写成目标目录。 */
function 目录(request: HttpServerRequest.HttpServerRequest): string {
  const raw = request.headers["x-opencode-directory"]
  // 没有头 = 不在任何项目里的请求（与上游 `workspace-routing.ts` 的 `defaultDirectory` 同口径）。
  if (raw === undefined || raw === "") return process.cwd()
  // 头只能放 ASCII，客户端可能按上游口径编码；解不开就原样用（同 `instance-context.ts` 的 `decode`）。
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * 出口依赖：**两个服务都在层构造期捕获**。
 *
 * ⚠️ 普通 `HttpRouter` 出口（不是 HttpApi 端点）的**请求期上下文里没有层服务**——
 * 实测 `yield* Provider.Service` 会死于 `Service not found: @opencode/Provider`，
 * 再被 fail-open 吞成「原文返回」，于是真栈里校对永远不生效（2026-12-13 修）。
 * 与 `project-assets.ts` 同一个先例：服务构造期取、请求期用。
 *
 * `在实例内` 补的是 `InstanceRef`：`Provider` 的状态是 `InstanceState.make` 的，
 * 缺它一律 die。`InstanceStore.provide()` 只补这一个服务（不补实例服务，见
 * `project-assets.ts:223`），对本出口正好够。
 */
interface 出口依赖 {
  readonly 解析模型: (providerID: string, modelID: string) => Effect.Effect<ModelCall | undefined>
  readonly 在实例内: <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

function 建依赖(
  provider: Option.Option<Provider.Interface>,
  store: Option.Option<InstanceStore.Interface>,
): 出口依赖 {
  return {
    解析模型: (providerID, modelID) =>
      Option.isNone(provider) ? Effect.succeed(undefined) : 建模型调用(provider.value, providerID, modelID),
    在实例内: (directory, effect) =>
      // 只有路由子集的测试没有实例层 ⇒ 原样跑（fail-open 的兜底仍在调用点）。
      Option.isNone(store) ? effect : store.value.provide({ directory }, effect),
  }
}

function handle(request: HttpServerRequest.HttpServerRequest, deps: 出口依赖) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()

    const body = yield* 读取体(request)
    if (!isRecord(body)) return fail(BAD_REQUEST, "请求体不是 JSON 对象")

    const text = body["text"]
    const providerID = body["providerID"]
    const modelID = body["modelID"]
    if (typeof text !== "string") return fail(BAD_REQUEST, "缺少 text")
    if (typeof providerID !== "string" || providerID === "") return fail(BAD_REQUEST, "缺少 providerID")
    if (typeof modelID !== "string" || modelID === "") return fail(BAD_REQUEST, "缺少 modelID")

    // 空文本 / 超长文本：`proofread` 本来就原样返回；先挡掉省一次模型解析。
    if (text.trim() === "" || text.length > MAX_INPUT_CHARS) return ok({ text, corrected: false })

    // 实例上下文拿不到（boot 失败 / 没有实例层）⇒ 与模型不可用同一条 fail-open。
    const call = yield* deps
      .在实例内(目录(request), deps.解析模型(providerID, modelID))
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (call === undefined) return ok({ text, corrected: false })

    const 结果 = yield* Effect.promise(() => proofread({ text, call }))
    return ok(结果)
  })
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // 构造期捕获（请求期取不到，见 `出口依赖` 的注释）。
    const provider = yield* Effect.serviceOption(Provider.Service)
    const store = yield* Effect.serviceOption(InstanceStore.Service)
    const deps = 建依赖(provider, store)
    yield* router.add("POST", PATH.proofread, (request) => handle(request, deps))
  }),
)
