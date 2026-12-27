export * as OpenhiveVoiceStructure from "./voice-structure"

import { User } from "@opencode-ai/core/user"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"
import { MAX_INPUT_CHARS, 建模型调用, 整理专名词表, 词表环境变量, type ModelCall } from "./voice-proofread"

/**
 * 语音结构能力（031）：单人口述段落排版（`POST /openhive/voice/paragraph`）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 为什么单开一步「只插换行」
 *
 * 校对与排版混在一个提示词里会互相打架（「保留原空格与换行」vs「改段」）。
 * 段落排版只允许在原文中插入 `\n`，模型输出 `{"text":"..."}` 后由程序按双指针
 * 严格比对：结果中额外的 `\n` 可跳过，其余字符必须与原文逐字一致（包括原有换行）；
 * 任何删除/改写/新增/调序非换行字符都整份拒绝，返回 `failed` + 原文（FR-007）。
 *
 * ## fail-open 与复用
 *
 * 模型解析、deepseek 关思考、abort 超时、重试上限全部复用 `voice-proofread.ts`
 * 的 `建模型调用`；词表复用 `整理专名词表` / `词表环境变量`。模型不可用、调用失败、
 * 超时、输出非 JSON/形状非法、校验不通过一律返回 200 `{status:"failed", text:原文}`，
 * 不丢原文、不无限重试（FR-025）。
 *
 * ## 不记转写文字
 *
 * 本模块不写任何日志，也不把 `text` 拼进错误信息。
 */

/** 客户端契约（前端 `structure-api.ts` 另写一份字面量，刻意不共享）。 */
export const PATH = {
  paragraph: "/openhive/voice/paragraph",
} as const

export type ParagraphStatus = "formatted" | "unchanged" | "failed"

export interface ParagraphResult {
  readonly status: ParagraphStatus
  readonly text: string
}

/**
 * 段落排版系统提示：只允许插段落换行，不得改/删/增任何非换行字符。
 * 专名词表只作理解与保护；输出只认 JSON `{"text":"..."}`（FR-007 / FR-027）。
 */
export const 段落系统提示 = `你负责给中文语音转写文本做段落排版。你唯一能做的操作是在原文中插入段落分隔符（换行符 \\n）。

一、唯一允许的变化
1. 只允许在原文的字符之间插入 \\n（可用两个连续 \\n 表示段落间空行），把全文切分成语义自然的段落。
2. 不得修改、删除、增加任何非换行字符：每一个汉字、字母、数字、标点、空格、符号、〔?原词〕存疑标注、原有换行都必须逐字保留，顺序不变。
3. 不得改写、润色、纠错、改标点、合并或拆分句子、删减口癖与重复；原文即使有错字或用词不当也原样保留。
4. 不要增加原文没有的内容，不要下结论。

二、分段原则
5. 按语义与话题转换分段：一个完整意思或一个话题讲完处换段；长段落可按明显转折或层次处分段，避免切得过碎。
6. 不要把一个词、数字、日期、证件号、电话号码、编号拆到两段；尽量在句末标点后换段。
7. 如果原文已经有换行，必须保留原有换行，只能在此基础上新增换行。

三、专名词表
8. 若消息里提供了【专名词表】，词表中的词只用于帮助理解语义与确认专名边界，必须原样逐字保留，不得改写、拆分或增删。

四、输出格式
- 只输出一个 JSON 对象 {"text":"..."}，text 是插入段落换行后的完整文本。
- 不要输出 markdown 代码围栏、解释、注释或任何其他字段。
- 输出前自检：把结果中新增的 \\n 去掉后，必须与原文逐字完全一致；若有任何非换行字符不同，宁可输出原文。
- 示例：原文「今天上午我们开了会。会上决定下午去现场。现场情况比较复杂。我们先查看了台账。」→ 输出 {"text":"今天上午我们开了会。会上决定下午去现场。\\n\\n现场情况比较复杂。我们先查看了台账。"}`

/** 用户提示：无词表时就是原文；有词表时附上只用于理解与保护的专名词表。 */
export function 建段落提示(text: string, glossary: readonly string[] = []): string {
  const 词表 = 整理专名词表(glossary)
  if (词表.length === 0) return text
  return [
    "【专名词表（只用于理解与保护，不得改写、拆分或增删；必须原样保留）】",
    词表.join("、"),
    "【待分段文本】（只在这段原文中插入段落换行，其余字符逐字保留）",
    text,
  ].join("\n")
}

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

/** 解析模型输出里的 `{"text":"..."}`；形状不对一律 undefined，不做猜测修补。 */
export function parseParagraph(输出: string): string | undefined {
  const 对象 = 取第一个对象(输出)
  if (!isRecord(对象)) return undefined
  const text = 对象["text"]
  if (typeof text !== "string") return undefined
  return text
}

/**
 * 严格校验：结果只允许在原文基础上插入 `\n`。
 *
 * 双指针从左到右扫描：结果里额外的 `\n` 可跳过，其余每个字符必须与原文逐字匹配；
 * 原文已有的 `\n` 也必须被匹配（不能被删除或挪位）。任何不匹配 ⇒ `failed` + 原文。
 * 完全一致 ⇒ `unchanged`；合法新增了换行 ⇒ `formatted`。
 */
export function 校验段落排版(原文: string, 结果: string): ParagraphResult {
  let i = 0
  let j = 0
  while (i < 原文.length) {
    if (j >= 结果.length) return { status: "failed", text: 原文 }
    if (结果[j] === 原文[i]) {
      i++
      j++
      continue
    }
    if (结果[j] === "\n") {
      j++
      continue
    }
    return { status: "failed", text: 原文 }
  }
  while (j < 结果.length) {
    if (结果[j] !== "\n") return { status: "failed", text: 原文 }
    j++
  }
  if (结果 === 原文) return { status: "unchanged", text: 原文 }
  return { status: "formatted", text: 结果 }
}

/**
 * 调一次模型并严格校验段落结果。空/仅空白 ⇒ unchanged；超长（沿用校对上限）
 * 不调模型直接 failed；模型抛错/超时/输出非法/校验失败一律 failed + 原文（fail-open）。
 */
export async function paragraph(input: {
  readonly text: string
  readonly glossary?: readonly string[]
  readonly call: ModelCall
}): Promise<ParagraphResult> {
  const { text, call, glossary } = input
  if (text.trim() === "") return { status: "unchanged", text }
  if (text.length > MAX_INPUT_CHARS) return { status: "failed", text }
  const 词表 = 整理专名词表(glossary)

  let 输出: string
  try {
    输出 = await call({ system: 段落系统提示, prompt: 建段落提示(text, 词表) })
  } catch {
    return { status: "failed", text }
  }

  const 候选 = parseParagraph(输出)
  if (候选 === undefined) return { status: "failed", text }
  return 校验段落排版(text, 候选)
}

// ---------------------------------------------------------------------------
// HTTP 出口：`POST /openhive/voice/paragraph`
// ---------------------------------------------------------------------------

const BAD_REQUEST = 400
const UNAUTHORIZED = 401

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

function 是字符串数组(值: unknown): 值 is readonly string[] {
  return Array.isArray(值) && 值.every((项) => typeof 项 === "string")
}

function 读取体(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (value: unknown) => value,
    }),
  )
}

/** 请求落在哪个目录。锚定/项目定位中间件已把 `x-opencode-directory` 改写成目标目录。 */
function 目录(request: HttpServerRequest.HttpServerRequest): string {
  const raw = request.headers["x-opencode-directory"]
  if (raw === undefined || raw === "") return process.cwd()
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * 出口依赖：与 `voice-proofread.ts` 同一先例——两个服务都在层构造期捕获，
 * 请求期取不到层服务；`在实例内` 补 `InstanceRef`。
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
    const 请求词表 = body["glossary"]
    if (typeof text !== "string") return fail(BAD_REQUEST, "缺少 text")
    if (typeof providerID !== "string" || providerID === "") return fail(BAD_REQUEST, "缺少 providerID")
    if (typeof modelID !== "string" || modelID === "") return fail(BAD_REQUEST, "缺少 modelID")
    if (请求词表 !== undefined && !是字符串数组(请求词表)) {
      return fail(BAD_REQUEST, "glossary 必须是字符串数组")
    }
    const 词表 = 整理专名词表(请求词表, process.env[词表环境变量])

    // 空/仅空白：直接 unchanged；超长：不碰模型、不截断，fail-open 保留原文。
    if (text.trim() === "") return ok({ status: "unchanged", text })
    if (text.length > MAX_INPUT_CHARS) return ok({ status: "failed", text })

    // 实例上下文拿不到 / 模型不可用 ⇒ 与模型调用失败同一条 fail-open。
    const call = yield* deps
      .在实例内(目录(request), deps.解析模型(providerID, modelID))
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (call === undefined) return ok({ status: "failed", text })

    const 结果 = yield* Effect.promise(() =>
      paragraph({
        text,
        call,
        ...(词表.length === 0 ? {} : { glossary: 词表 }),
      }),
    )
    return ok(结果)
  })
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // 构造期捕获（请求期取不到，见 `出口依赖` 的注释）。
    const provider = yield* Effect.serviceOption(Provider.Service)
    const store = yield* Effect.serviceOption(InstanceStore.Service)
    const deps = 建依赖(provider, store)
    yield* router.add("POST", PATH.paragraph, (request) => handle(request, deps))
  }),
)
