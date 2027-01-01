export * as OpenhiveVoiceStructure from "./voice-structure"

import { User } from "@opencode-ai/core/user"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"
import {
  MAX_INPUT_CHARS,
  建模型调用,
  type ModelCall,
  type 文本生成器,
} from "./voice-proofread"
import {
  从层构造词表读取器,
  合并运行词表,
  记录词表命中,
  整理专名词表,
  目录,
  词表环境变量,
  type 词表读取器,
} from "./voice-glossary-store"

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
  record: "/openhive/voice/record",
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
// 语音整理（031 / T009）：`POST /openhive/voice/record`
// ---------------------------------------------------------------------------

export type RecordMode = "dialogue" | "interrogation"
export type SpeakerRole = "investigator" | "suspect" | "other"

export interface RecordSpeaker {
  readonly id: string
  readonly label: string
  readonly role?: SpeakerRole
  readonly roleLabel?: string
}

export interface RecordTurn {
  readonly id: string
  readonly speakerId: string
  readonly startMs: number
  readonly endMs: number
  readonly text: string
}

export interface QaRecordBlock {
  readonly kind: "qa"
  readonly sourceTurnIds: readonly string[]
  readonly question: string
  readonly answer: string
  readonly confirmations?: readonly string[]
}

export interface DialogueRecordBlock {
  readonly kind: "dialogue"
  readonly sourceTurnIds: readonly string[]
  readonly text: string
}

export interface NoteRecordBlock {
  readonly kind: "note"
  readonly sourceTurnIds: readonly string[]
  readonly text: string
}

export interface FallbackRecordBlock {
  readonly kind: "fallback"
  readonly sourceTurnIds: readonly string[]
  readonly reasons: readonly string[]
}

/** 内部哨兵：无任何存在来源轮次的模型块直接丢弃，不进入响应（不进 VoiceRecordBlock）。 */
export interface RejectedRecordBlock {
  readonly kind: "rejected"
  readonly reasons: readonly string[]
}

export type VoiceRecordBlock = QaRecordBlock | DialogueRecordBlock | NoteRecordBlock | FallbackRecordBlock
export type 校验模型块结果 = VoiceRecordBlock | RejectedRecordBlock
export type RecordStatus = "ok" | "partial" | "failed"

export interface RecordResult {
  readonly status: RecordStatus
  readonly blocks: readonly VoiceRecordBlock[]
}

/** 请求长度上限：超限按 400 拒绝，绝不静默截断事实。 */
export const MAX_RECORD_SPEAKERS = 16
export const MAX_RECORD_TURNS = 400
export const MAX_RECORD_TURN_CHARS = 4_000
export const MAX_RECORD_TOTAL_CHARS = 60_000

function 是整理模式(值: unknown): 值 is RecordMode {
  return 值 === "dialogue" || 值 === "interrogation"
}

function 是角色(值: unknown): 值 is SpeakerRole {
  return 值 === "investigator" || 值 === "suspect" || 值 === "other"
}

export interface 整理请求 {
  readonly mode: RecordMode
  readonly speakers: readonly RecordSpeaker[]
  readonly turns: readonly RecordTurn[]
  readonly providerID: string
  readonly modelID: string
  readonly glossary?: readonly string[]
}

export type 校验结果<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/**
 * 请求 schema 校验：坏字段/空数组/重复 id/未知 speaker/非有限时间/空文本/超限一律 400 语义。
 * 审讯角色缺失不在请求层拒绝（qa 块在后端角色校验中会被拒为 fallback）。
 */
export function 校验整理请求(body: unknown): 校验结果<整理请求> {
  if (!isRecord(body)) return { ok: false, error: "请求体不是 JSON 对象" }

  const mode = body["mode"]
  if (!是整理模式(mode)) return { ok: false, error: "mode 必须是 dialogue 或 interrogation" }

  const providerID = body["providerID"]
  const modelID = body["modelID"]
  if (typeof providerID !== "string" || providerID.trim() === "") return { ok: false, error: "缺少 providerID" }
  if (typeof modelID !== "string" || modelID.trim() === "") return { ok: false, error: "缺少 modelID" }

  const 请求词表 = body["glossary"]
  if (请求词表 !== undefined && !是字符串数组(请求词表)) {
    return { ok: false, error: "glossary 必须是字符串数组" }
  }

  const rawSpeakers = body["speakers"]
  if (!Array.isArray(rawSpeakers) || rawSpeakers.length === 0) {
    return { ok: false, error: "speakers 必须是非空数组" }
  }
  if (rawSpeakers.length > MAX_RECORD_SPEAKERS) {
    return { ok: false, error: `speakers 不能超过 ${MAX_RECORD_SPEAKERS} 个` }
  }
  const speakers: RecordSpeaker[] = []
  const speakerIds = new Set<string>()
  for (let i = 0; i < rawSpeakers.length; i++) {
    const item: unknown = rawSpeakers[i]
    if (!isRecord(item)) return { ok: false, error: `speakers[${i}] 必须是对象` }
    const id = item["id"]
    if (typeof id !== "string" || id.trim() === "") {
      return { ok: false, error: `speakers[${i}].id 必须是非空字符串` }
    }
    if (speakerIds.has(id)) return { ok: false, error: `speakers id 重复：${id}` }
    speakerIds.add(id)
    const label = item["label"]
    if (typeof label !== "string" || label.trim() === "") {
      return { ok: false, error: `speakers[${i}].label 必须是非空字符串` }
    }
    const role = item["role"]
    if (role !== undefined && !是角色(role)) {
      return { ok: false, error: `speakers[${i}].role 必须是 investigator/suspect/other` }
    }
    const roleLabel = item["roleLabel"]
    if (roleLabel !== undefined && typeof roleLabel !== "string") {
      return { ok: false, error: `speakers[${i}].roleLabel 必须是字符串` }
    }
    speakers.push({
      id,
      label,
      ...(role === undefined ? {} : { role }),
      ...(roleLabel === undefined ? {} : { roleLabel }),
    })
  }

  const rawTurns = body["turns"]
  if (!Array.isArray(rawTurns) || rawTurns.length === 0) {
    return { ok: false, error: "turns 必须是非空数组" }
  }
  if (rawTurns.length > MAX_RECORD_TURNS) {
    return { ok: false, error: `turns 不能超过 ${MAX_RECORD_TURNS} 条` }
  }
  const turns: RecordTurn[] = []
  const turnIds = new Set<string>()
  let totalChars = 0
  for (let i = 0; i < rawTurns.length; i++) {
    const item: unknown = rawTurns[i]
    if (!isRecord(item)) return { ok: false, error: `turns[${i}] 必须是对象` }
    const id = item["id"]
    if (typeof id !== "string" || id.trim() === "") {
      return { ok: false, error: `turns[${i}].id 必须是非空字符串` }
    }
    if (turnIds.has(id)) return { ok: false, error: `turns id 重复：${id}` }
    turnIds.add(id)
    const speakerId = item["speakerId"]
    if (typeof speakerId !== "string" || speakerId === "" || !speakerIds.has(speakerId)) {
      return { ok: false, error: `turns[${i}].speakerId 不存在` }
    }
    const startMs = item["startMs"]
    const endMs = item["endMs"]
    if (typeof startMs !== "number" || !Number.isFinite(startMs)) {
      return { ok: false, error: `turns[${i}].startMs 必须是有限数字` }
    }
    if (typeof endMs !== "number" || !Number.isFinite(endMs)) {
      return { ok: false, error: `turns[${i}].endMs 必须是有限数字` }
    }
    if (endMs < startMs) return { ok: false, error: `turns[${i}].endMs 不能小于 startMs` }
    const text = item["text"]
    if (typeof text !== "string" || text.trim() === "") {
      return { ok: false, error: `turns[${i}].text 必须是非空字符串` }
    }
    if (text.length > MAX_RECORD_TURN_CHARS) {
      return { ok: false, error: `turns[${i}].text 超过 ${MAX_RECORD_TURN_CHARS} 字符上限` }
    }
    totalChars += text.length
    if (totalChars > MAX_RECORD_TOTAL_CHARS) {
      return { ok: false, error: `turns 总文本超过 ${MAX_RECORD_TOTAL_CHARS} 字符上限` }
    }
    turns.push({ id, speakerId, startMs, endMs, text })
  }

  return {
    ok: true,
    value: {
      mode,
      speakers,
      turns,
      providerID: providerID.trim(),
      modelID: modelID.trim(),
      ...(请求词表 === undefined ? {} : { glossary: 请求词表 }),
    },
  }
}

// --- 提示词 -----------------------------------------------------------------

/** 公共规则：事实/数字/专名/否定/存疑保护、来源引用与输出 JSON 形状（FR-019 / FR-027）。 */
export const 整理公共规则 = `你是中文语音转写的整理助手。你要根据给定的说话人与轮次，按当前模式模板输出结构化整理块。

一、共同事实约束
1. 只依据给出的轮次整理，不得增加来源中没有的事实、人物、地点、时间、金额、关系或结论；不得删掉关键事实，不得改变意思，不得下结论。
2. 数字、日期、金额、账号、电话号码、证件号、编号、数量必须原样保留，不得改写、换算、四舍五入或省略；人名、地名、单位名必须原样保留。
3. 否定与确定性表达（如「没有」「不是」「未曾」「并非」「不能」「不确定」「可能」「也许」「应该」等）必须原样保留，不得删除、增加或反转。
4. 〔?原词〕 存疑标注必须原样保留，不得删除或猜改；拿不准的词不要猜改，保留原样与存疑标注。
5. 若消息里提供了【专名词表】，词表中的词必须原样保留；不得使用来源没有的词表词项。

二、来源引用
6. 每个块必须填写 sourceTurnIds，逐字使用轮次 id，去重、不得编造、不得引用不存在的轮次。
7. sourceTurnIds 只列该块实际依据的轮次；块里的受保护事实必须都能在它引用的来源轮次中找到。

三、输出格式
8. 只输出一个 JSON 对象 {"blocks":[...]}，不要输出 markdown 代码围栏、解释、注释或任何其他字段。
9. 块类型只能是 qa / dialogue / note：
   - {"kind":"qa","sourceTurnIds":[...],"question":"...","answer":"...","confirmations":["..."]}（confirmations 可选）
   - {"kind":"dialogue","sourceTurnIds":[...],"text":"..."}
   - {"kind":"note","sourceTurnIds":[...],"text":"..."}
10. 空块不输出；不要输出 fallback 块（后端校验失败时自行生成）。
11. 输出前自检：每块 sourceTurnIds 非空且真实存在；受保护数字/专名/否定/〔?原词〕均来自并保留自来源；不增事实、不下结论。`

/** 对话模式专属规则（FR-011 / FR-012）。 */
export const 对话整理规则 = `【对话模式（dialogue）专属规则】
1. 生成精简的对话纪要：按话题归并为 dialogue 块（必要时用 note 补必要说明）；不强制问答结构，不得输出 qa 块。
2. 合并重复确认、口语重复、口癖与语气词；必须删除独立的「嗯、啊、哦、额、呃、唉、哎」等语气词与连续重复语气词（如「啊啊啊啊啊」），可缩略重复表述，但必须保留说话人（label/roleLabel）、说话人归属与关键事实，不得改变说话人归属。
3. 简洁但完整：不得删掉关键事实，不得生成来源没有的内容，不得增加来源中没有的事实，不得下结论。
4. 不确定词语必须保留 〔?原词〕 标注，不得猜改。
5. 每个块必须保留真实、非空的 sourceTurnIds（对话允许跨多个相关轮次合并）。`

/** 审讯模式专属规则（FR-014 / FR-016 / FR-017 / FR-018 / FR-019）。 */
export const 审讯整理规则 = `【审讯模式（interrogation）专属规则】
1. 按手动映射的角色生成结构化问答笔录：以 qa 块为主，必要时用 note 写必要备注；问题来自侦查员（investigator），回答来自嫌疑人（suspect）。
2. 每个 qa 块的 sourceTurnIds 至少包含一个 investigator 轮次，并且至少包含一个 suspect 轮次；不得自动推断角色、不得自动实名，角色只认消息里给出的映射。
3. 合并侦查员反复确认、换说法复述与嫌疑人确认到同一 qa 块：在 confirmations 数组中保留「已复述确认」事实与确认关系（例如「侦查员复述后，嫌疑人确认……」），不重复堆叠原话；精简嫌疑人重复回答、语气词与口癖。
4. 不要求逐字原文，但必须保留关键事实、不得改变意思、不下结论、不判断有罪或无罪、不得增加未说内容。
5. 沉默、空档或没有发言不是回答：不得把沉默整理成回答或 note，不得把沉默写成 confirmations 或补写内容；只有轮次里有文字才可整理。
6. 不确定词语必须保留 〔?原词〕 存疑标注，不得猜改。
7. 每个块必须保留真实、非空的 sourceTurnIds。`

/** 按模式拼系统提示：公共规则 + 对话/审讯专属规则（互不混入）。 */
export function 建整理系统提示(mode: RecordMode): string {
  return [整理公共规则, mode === "dialogue" ? 对话整理规则 : 审讯整理规则].join("\n\n")
}

/** 用户提示：模式 + 说话人（含手动角色映射）+ 可选专名词表 + 待整理轮次。 */
export function 建整理提示(input: {
  readonly mode: RecordMode
  readonly speakers: readonly RecordSpeaker[]
  readonly turns: readonly RecordTurn[]
  readonly glossary?: readonly string[]
}): string {
  const 词表 = 整理专名词表(input.glossary)
  const 说话人表 = new Map(input.speakers.map((项) => [项.id, 项]))
  const 说话人行 = input.speakers.map((项) => {
    const 段 = [`${项.id}：${项.label}`]
    if (项.role !== undefined) 段.push(`role=${项.role}`)
    if (项.roleLabel !== undefined) 段.push(`roleLabel=${项.roleLabel}`)
    return 段.join("｜")
  })
  const 轮次行 = input.turns.map((项) => {
    const 说话人 = 说话人表.get(项.speakerId)
    const 标签 =
      说话人 === undefined
        ? 项.speakerId
        : `${项.speakerId}（${说话人.label}${说话人.role === undefined ? "" : `/${说话人.role}`}）`
    return `[${项.id}] ${标签}｜${项.startMs}-${项.endMs}ms｜${项.text}`
  })
  const 块: string[] = [
    `【整理模式】${input.mode === "dialogue" ? "对话整理（dialogue）" : "审讯笔录（interrogation）"}`,
    "【说话人】",
    ...说话人行,
  ]
  if (词表.length > 0) {
    块.push("【专名词表（原样保留；不得使用来源没有的词表词项）】", 词表.join("、"))
  }
  块.push("【待整理轮次】（sourceTurnIds 必须逐字取自行首方括号内的轮次 id）", ...轮次行)
  return 块.join("\n")
}

// --- 受保护事实校验 ---------------------------------------------------------

/** 否定/确定性固定短语表（来源与块双向比对：来源有则块须保留，块新增则拒绝）。 */
export const 受保护否定确定性短语: readonly string[] = [
  "没有",
  "不是",
  "未曾",
  "并非",
  "不能",
  "不会",
  "不要",
  "不得",
  "不敢",
  "不知道",
  "不认识",
  "没见过",
  "不确定",
  "不一定",
  "不太可能",
  "不太会",
  "不可能",
  "未必",
  "未经",
  "未能",
  "无法",
  "从未",
  "绝不",
  "绝非",
  "不存在",
  "肯定",
  "确定",
  "一定",
  "必须",
  "确实",
  "可能",
  "也许",
  "大概",
  "或许",
  "应该",
  "似乎",
  "好像",
]

function 去重<T>(项: readonly T[]): T[] {
  return [...new Set(项)]
}

function 列举(项: readonly string[], 上限 = 5): string {
  const 前 = 项.slice(0, 上限).join("、")
  return 项.length > 上限 ? `${前} 等 ${项.length} 项` : 前
}

const 中文数字字 = "零〇一二两三四五六七八九十百千万亿"
const 数量单位 = "个月|小时|分钟|公里|公斤|毫升|万元|亿元|元|块|角|年|月|日|号|岁|次|个|人|件|笔|条|张|份|台|辆|套|天|周|秒|米|克|吨|升|%"

/**
 * 抽取数字/日期/金额/账号/电话/证件号/编号/数量 token（用于确定性比较）。
 *
 * 只做不改变语义的归一：日期格式（`2024年3月5日` ↔ `2024-03-05`）、
 * 千分位（`1,234.56` ↔ `1234.56`）、已知电话/账号分组（3–4 位数字成组
 * 的 `138-0013-8000` / `6222 0212 3456 7890` ↔ 连续数字）等价。
 * 负号/正号保留；`3-5` 不与 `35` 折叠，`12 34` 不与 `1234` 折叠；
 * 无单位中文金额/数量（五万、十万、三千等含十百千万亿的 ≥2 字组合）也抽取；
 * 单个「一/两/…」不抽，避免误伤「一起/一样」等常见词；
 * 例外：`有 + 一个` 是存在量词（「现场有一个人」↔「现场有人」），不抽作数值 token；
 * 「只有/共有/各有/均有/都有 + 一个」仍是计数，保留保护。
 */
export function 抽取数字令牌(文本: string): string[] {
  const 令牌: string[] = []
  let 工作 = 文本.normalize("NFKC")

  工作 = 工作.replace(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/g, (_整, 年, 月, 日) => {
    令牌.push(`D:${Number(年)}-${Number(月)}-${Number(日)}`)
    return " "
  })
  工作 = 工作.replace(/(?<!\d)(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/g, (_整, 时, 分, 秒) => {
    令牌.push(`T:${Number(时)}:${Number(分)}${秒 === undefined ? "" : `:${Number(秒)}`}`)
    return " "
  })
  工作 = 工作.replace(/(?<![A-Za-z0-9])(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{2,}(?![A-Za-z0-9])/g, (整) => {
    令牌.push(`A:${整}`)
    return " "
  })
  const 计数限定前字 = new Set(["只", "共", "各", "均", "都"])
  工作 = 工作.replace(
    new RegExp(`百分之[${中文数字字}]+|负?[${中文数字字}]+(?:${数量单位})`, "g"),
    (整: string, 偏移: number, 源串: string) => {
      if (整 === "一个") {
        const 前一字 = 偏移 > 0 ? 源串[偏移 - 1] : ""
        const 限定字 = 偏移 > 1 ? 源串[偏移 - 2] : ""
        if (前一字 === "有" && !计数限定前字.has(限定字 ?? "")) return " "
      }
      令牌.push(`C:${整}`)
      return " "
    },
  )

  // 已知电话/账号分组：仅 3–4 位数字成组、总位数 ≥7 时合并；普通区间/空格不折叠。
  const 电话账号分组正则 = new RegExp(
    `(?<!\\d)(\\d{3,4}(?:[ -]\\d{3,4}){1,})(?!\\d)(?:\\s*(${数量单位}))?`,
    "g",
  )
  工作 = 工作.replace(电话账号分组正则, (整: string, 数字组: string, 单位: string | undefined) => {
    const 数字 = 数字组.replace(/[ -]/g, "")
    if (数字.length >= 7) {
      令牌.push(`N:${数字}${单位 ?? ""}`)
      return " "
    }
    return 整
  })

  // 无单位中文数字组合（含十百千万亿的 ≥2 字组合）；先遮蔽常见非数量词。
  const 无单位工作 = 工作
    .replace(/(?<![零〇一二两三四五六七八九十百千万亿])千万(?:别|不要|不能|要|记得)/g, " ")
    .replace(/(?<![零〇一二两三四五六七八九十百千万亿])万一(?![零〇一二两三四五六七八九十百千万亿])/g, " ")
  for (const 匹配 of 无单位工作.matchAll(new RegExp(`负?[${中文数字字}]{2,}`, "g"))) {
    令牌.push(`C:${匹配[0]}`)
  }

  // 普通数字：保留正负号；千分位逗号归一；不把 -/空格当千分位。
  const 有符号数字正则 = new RegExp(
    `(?:(?<!\\d)(?<!\\d\\s)[+\\-−]\\s*|(?<![${中文数字字}\\d])负\\s*)?(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+)(?:\\s*(?:${数量单位}))?`,
    "g",
  )
  for (const 匹配 of 工作.matchAll(有符号数字正则)) {
    let 整 = 匹配[0]
    let 符号 = ""
    if (整.startsWith("负")) {
      符号 = "-"
      整 = 整.slice(1).trimStart()
    } else if (整.startsWith("+") || 整.startsWith("-") || 整.startsWith("−")) {
      符号 = 整.startsWith("+") ? "+" : "-"
      整 = 整.slice(1).trimStart()
    }
    if (整.startsWith(".")) 整 = `0${整}`
    整 = 整.replace(/\s+/g, "").replace(/,/g, "")
    令牌.push(`N:${符号}${整}`)
  }
  return 去重(令牌)
}

/** 抽取并存疑标注归一为 `〔?原词〕`（支持全角问号与空白）。 */
export function 抽取存疑标记(文本: string): string[] {
  const 归一 = 文本.normalize("NFKC")
  const 结果: string[] = []
  for (const 匹配 of 归一.matchAll(/〔\s*[?？]\s*([^〕]+?)\s*〕/g)) {
    const 内 = 匹配[1].trim()
    if (内 !== "") 结果.push(`〔?${内}〕`)
  }
  return 去重(结果)
}

/** 比较归一：全半角/空白/标点归一，仅用于字面包含比较，不用于数字令牌。 */
function 比较归一(文本: string): string {
  return 文本.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "")
}

/** 分词比较归一：空白/标点变空格，避免跨句拼接造成误判。 */
function 比较分隔归一(文本: string): string {
  return 文本.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, " ")
}

/** 常见相对日期/时间固定词（与中文时刻分开抽取，双向比对）。 */
export const 受保护时间词: readonly string[] = [
  "今天",
  "昨天",
  "前天",
  "明天",
  "后天",
  "当天",
  "次日",
  "今晚",
  "明晚",
  "昨晚",
  "前晚",
  "今早",
  "明早",
  "昨夜",
  "今夜",
  "明夜",
  "今晨",
  "明晨",
  "今日",
  "昨日",
  "明日",
  "当日",
  "当晚",
]

const 中文时段 = "(?:凌晨|早上|上午|中午|下午|傍晚|晚上|夜里|半夜)"
const 中文数字串 = "[零〇一二两三四五六七八九十百]+"

/**
 * 抽取中文时刻与相对日期词（受保护事实）。
 *
 * - 中文时刻：`(时段)?数字+(点|点钟|时)(半|数字+分(钟)?|一/二/三刻)?`，
 *   规范为 `TM:时段数字点后缀`（`点钟`/`时` 与 `点` 等价；时段前缀保留，
 *   因此「下午三点」≠「三点」、「下午三点」≠「下午四点」）。
 * - 固定时间词（今天/昨天/次日/当晚…）抽为 `TW:词`，避免「次日→当日」等改写。
 * - 阿拉伯时刻（`下午3点`）不在本函数抽取，仍由 `抽取数字令牌` 保护。
 * - 避免非时间误判：不带时段前缀、无分钟后缀的单字「一点」「一时」不抽
 *   （「一点也不」「有一点」「一时冲动」），「一点钟」「一点半」「下午一点」正常抽。
 */
export function 抽取时间令牌(文本: string): string[] {
  const 归一 = 文本.normalize("NFKC")
  const 令牌: string[] = []
  const 时刻正则 = new RegExp(
    `(${中文时段})?\\s*(${中文数字串})\\s*(点钟|点|时)(?:\\s*(半|${中文数字串}分(?:钟)?|[一二三]刻))?`,
    "g",
  )
  for (const 匹配 of 归一.matchAll(时刻正则)) {
    const 时段 = 匹配[1] ?? ""
    const 时 = 匹配[2] ?? ""
    const 单位 = 匹配[3] ?? ""
    const 后缀 = (匹配[4] ?? "").replace(/\s+/g, "")
    if (时段 === "" && 时 === "一" && 单位 === "时") continue
    if (时段 === "" && 时 === "一" && 单位 === "点" && 后缀 === "") continue
    const 规范 = `${时段}${时}点${后缀}`.replace(/\s+/g, "")
    令牌.push(`TM:${规范}`)
  }
  const 去空白 = 归一.replace(/\s+/g, "")
  const 词们 = [...受保护时间词].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
  for (const 词 of 词们) {
    let 位置 = 去空白.indexOf(词)
    while (位置 !== -1) {
      令牌.push(`TW:${词}`)
      位置 = 去空白.indexOf(词, 位置 + 词.length)
    }
  }
  return 去重(令牌)
}

/** 常见固定短语（含动词字但并非「否定+动作」），先遮蔽避免误判。 */
function 掩码固定短语(文本: string): string {
  return 文本.replace(/(?:没有|没)(?:关系|办法|问题|成想|来由|出息)|未成年/g, (整) => " ".repeat(整.length))
}

/** 遮蔽固定短语、A-not-A 问句（是不是/有没有/能不能…）与「未来」，避免当成否定反转。 */
function 掩码A不A与未来(文本: string): string {
  return 掩码固定短语(文本)
    .replace(/([\u4e00-\u9fff])[没不]\1/g, (整) => " ".repeat(整.length))
    .replace(/未来/g, (整) => " ".repeat(整.length))
}

/** 裸 `没/未` 后可接的常见动作动词（含基础形与 过 屈折形，按最长优先匹配）。 */
const 否定基础动词: readonly string[] = [
  "说",
  "讲",
  "拿",
  "给",
  "带",
  "看",
  "听",
  "做",
  "去",
  "来",
  "回",
  "见",
  "想",
  "要",
  "肯",
  "敢",
  "能",
  "会",
  "让",
  "叫",
  "找",
  "写",
  "读",
  "买",
  "卖",
  "打",
  "骂",
  "吃",
  "喝",
  "走",
  "进",
  "出",
  "开",
  "关",
  "住",
  "睡",
  "坐",
  "站",
  "放",
  "送",
  "接",
  "收",
  "付",
  "借",
  "还",
  "签",
  "交",
  "办",
  "干",
  "弄",
  "用",
  "动",
  "碰",
  "问",
  "答",
  "认",
  "承",
  "同",
  "允",
  "准",
  "知",
  "记",
  "忘",
  "变",
  "改",
  "加",
  "减",
  "成",
  "当",
  "选",
  "定",
  "考",
  "试",
  "学",
  "教",
  "玩",
  "抽",
  "提",
  "帮",
]

/** 既有复合/屈折动作词（与基础形合并后按长度降序，保证「去过」先于「去」）。 */
const 否定复合动词: readonly string[] = [
  "去过",
  "到过",
  "见过",
  "看见",
  "看到",
  "听过",
  "听到",
  "听见",
  "说过",
  "做过",
  "收到",
  "拿过",
  "取过",
  "给过",
  "知道",
  "记得",
  "认识",
  "想到",
  "同意",
  "同意过",
  "承认",
  "承认过",
  "签字",
  "签过",
  "参加",
  "参加过",
  "参与",
  "联系",
  "联系过",
  "拨打",
  "拨打过",
  "打电话",
  "打过电话",
  "打过",
  "转账",
  "支付",
  "还过",
  "归还",
  "买过",
  "卖过",
  "使用",
  "离开",
  "离开过",
  "碰过",
  "摸过",
  "动过",
  "吃过",
  "喝过",
  "看过",
  "读过",
  "写过",
  "讲过",
  "提过",
  "问过",
  "回答",
  "回答过",
  "确认过",
  "交代",
  "交代过",
  "供述",
  "供述过",
  "举报",
  "报过",
  "报警",
  "通话",
  "通过话",
  "通过",
  "来过",
  "上班",
  "工作",
  "结婚",
  "离婚",
  "回家",
  "开门",
  "关门",
  "开车",
  "坐车",
  "骑车",
  "喝酒",
  "抽烟",
  "吸毒",
  "打架",
  "找到",
  "拿到",
  "买到",
  "见到",
  "说到",
  "做到",
  "送到",
  "接到",
  "碰到",
  "问到",
  "提供",
  "提到",
]

const 否定动词表: readonly string[] = 去重([
  ...否定复合动词,
  ...否定基础动词,
  ...否定基础动词.filter((动词) => 动词.length === 1).map((动词) => `${动词}过`),
]).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))

/**
 * 抽取否定/确定性表达：`没/没有/未/未曾 + 常见动作动词` 前缀（如「没说」「没去过」
 * 「未见过」）优先，再用固定短语表的**最长匹配**并从剩余文本遮蔽，避免「不确定」
 * 同时命中「确定」、「不太可能」同时命中「可能」。
 *
 * 等价归一：`没有 + 动词` ↔ `没 + 动词`，`未曾 + 动词` ↔ `未 + 动词`（其余按原词比较）。
 * 动词表按长度降序匹配（屈折/复合形先于基础形，避免「没去过」被截成「没去」）。
 * A-not-A 问句（是不是/有没有）、「未来」与「没关系/没办法/没问题/未成年」等固定短语
 * 不当作否定动作，避免误判。
 */
export function 抽取否定确定性表达(文本: string): string[] {
  const 掩码 = 掩码A不A与未来(比较分隔归一(文本))
  const 结果: string[] = []
  const 正则 = new RegExp(`(?:未曾|没有|没|未)(?:${否定动词表.join("|")})`, "g")
  let 剩余 = 掩码
  for (const 匹配 of 掩码.matchAll(正则)) {
    const 原 = 匹配[0]
    const 规范 =
      原.startsWith("没有")
        ? `没${原.slice(2)}`
        : 原.startsWith("未曾")
          ? `未${原.slice(2)}`
          : 原
    结果.push(`否:${规范}`)
    const 起 = 匹配.index ?? 0
    剩余 = 剩余.slice(0, 起) + " ".repeat(原.length) + 剩余.slice(起 + 原.length)
  }
  const 短语们 = [...受保护否定确定性短语].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  )
  let 剩余短语 = 剩余
  for (const 短语 of 短语们) {
    let 位置 = 剩余短语.indexOf(短语)
    while (位置 !== -1) {
      结果.push(`短:${短语}`)
      剩余短语 =
        剩余短语.slice(0, 位置) + " ".repeat(短语.length) + 剩余短语.slice(位置 + 短语.length)
      位置 = 剩余短语.indexOf(短语)
    }
  }
  return 去重(结果)
}

/**
 * 掩蔽块文本中的说话人标记（`说话人1：…` / `[说话人2]: …` 等），仅用于数字校验。
 *
 * 对话模式匿名说话人标签固定含数字（`说话人1` / `说话人2`），提示词又要求保留说话人归属，
 * 模型按格式输出「说话人1：…」时，标签里的编号会被 `抽取数字令牌` 当成来源中没有的数字
 * ⇒ 整块 fallback（2026-12-30 实测对话整理全量失败）。只掩蔽「标签 + 冒号」这种说话人标记，
 * 不动正文里的真实数字；也不影响专名词表/否定/时间校验。
 */
function 掩蔽说话人标记(文本: string, speakers: readonly RecordSpeaker[]): string {
  const 标签们 = 去重(
    speakers
      .flatMap((项) => [项.id, 项.label, 项.roleLabel ?? ""])
      .filter((项) => 项 !== ""),
  ).sort((a, b) => b.length - a.length)
  let 结果 = 文本
  for (const 标签 of 标签们) {
    const 转义 = 标签.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const 正则 = new RegExp(`[\\[【（(]?${转义}[\\]】）)]?\\s*[：:]`, "g")
    结果 = 结果.replace(正则, (整) => " ".repeat(整.length))
  }
  return 结果
}

function 校验受保护事实(
  源文本: string,
  块文本: string,
  词表: readonly string[],
  speakers: readonly RecordSpeaker[] = [],
): string[] {
  const 原因: string[] = []

  const 源数 = new Set(抽取数字令牌(源文本))
  const 块数 = new Set(抽取数字令牌(掩蔽说话人标记(块文本, speakers)))
  const 缺数 = [...源数].filter((项) => !块数.has(项))
  const 多数 = [...块数].filter((项) => !源数.has(项))
  if (缺数.length > 0) 原因.push(`关键数字/日期/金额/数量未保留：${列举(缺数)}`)
  if (多数.length > 0) 原因.push(`出现来源中不存在的数字/日期/金额/数量：${列举(多数)}`)

  const 源时 = new Set(抽取时间令牌(源文本))
  const 块时 = new Set(抽取时间令牌(块文本))
  const 缺时 = [...源时].filter((项) => !块时.has(项))
  const 多时 = [...块时].filter((项) => !源时.has(项))
  if (缺时.length > 0) 原因.push(`关键时间表达未保留：${列举(缺时)}`)
  if (多时.length > 0) 原因.push(`出现来源中不存在的时间表达：${列举(多时)}`)

  const 源标 = new Set(抽取存疑标记(源文本))
  const 块标 = new Set(抽取存疑标记(块文本))
  const 缺标 = [...源标].filter((项) => !块标.has(项))
  if (缺标.length > 0) 原因.push(`存疑标注未保留：${列举(缺标)}`)

  const 源归 = 比较归一(源文本)
  const 块归 = 比较归一(块文本)
  const 缺词 = 词表.filter((词) => {
    const 归一词 = 比较归一(词)
    return 归一词 !== "" && 源归.includes(归一词) && !块归.includes(归一词)
  })
  if (缺词.length > 0) 原因.push(`专名词表词项未保留：${列举(缺词)}`)
  const 新词 = 词表.filter((词) => {
    const 归一词 = 比较归一(词)
    return 归一词 !== "" && !源归.includes(归一词) && 块归.includes(归一词)
  })
  if (新词.length > 0) 原因.push(`出现来源中不存在的专名词表词项：${列举(新词)}`)

  const 源否列表 = 抽取否定确定性表达(源文本)
  const 块否列表 = 抽取否定确定性表达(块文本)
  const 源否 = new Set(源否列表)
  const 块否 = new Set(块否列表)
  const 缺否定 = 源否列表.filter((项) => !块否.has(项))
  if (缺否定.length > 0) 原因.push(`否定/确定性表达未保留：${列举(缺否定)}`)
  const 多否定 = 块否列表.filter((项) => !源否.has(项))
  if (多否定.length > 0) 原因.push(`出现来源中不存在的否定/确定性表达：${列举(多否定)}`)

  return 原因
}

// --- 模型输出解析 / 块校验 / 整体状态 ---------------------------------------

/** 解析模型输出里的 `{"blocks":[...]}`；形状不对一律 undefined，不做猜测修补。 */
export function parseRecordOutput(输出: string): readonly unknown[] | undefined {
  const 对象 = 取第一个对象(输出)
  if (!isRecord(对象)) return undefined
  const blocks = 对象["blocks"]
  if (!Array.isArray(blocks)) return undefined
  return blocks
}

export interface 校验上下文 {
  readonly mode: RecordMode
  readonly speakers: readonly RecordSpeaker[]
  readonly turns: readonly RecordTurn[]
  readonly glossary?: readonly string[]
}

function 原始来源ids(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const 结果: string[] = []
  const 见过 = new Set<string>()
  for (const 项 of raw) {
    if (typeof 项 !== "string" || 项 === "" || 见过.has(项)) continue
    见过.add(项)
    结果.push(项)
  }
  return 结果
}

/**
 * 校验单个模型块：schema + sourceTurnIds 存在/去重/非空 + 审讯 qa 角色 +
 * 受保护事实。不通过时：若仍有 ≥1 个存在于请求 turns 的来源 id ⇒ `fallback`
 * （保留过滤后的来源 + 中文原因）；否则返回 `rejected`（由整体状态层丢弃，
 * 绝不产出空/不存在来源的 fallback）。不返回未校验的模型块。
 */
export function 校验模型块(原始: unknown, 上下文: 校验上下文): 校验模型块结果 {
  if (!isRecord(原始)) {
    return { kind: "rejected", reasons: ["模型块不是对象"] }
  }
  const 原ids = 原始["sourceTurnIds"]
  const 轮次表 = new Map(上下文.turns.map((项) => [项.id, 项]))
  const 候选ids = 原始来源ids(原ids).filter((id) => 轮次表.has(id))
  const 拒 = (原因: readonly string[]): 校验模型块结果 => {
    const 最终原因 = 原因.length > 0 ? 去重(原因) : ["块校验失败"]
    if (候选ids.length === 0) return { kind: "rejected", reasons: 最终原因 }
    return { kind: "fallback", sourceTurnIds: 候选ids, reasons: 最终原因 }
  }

  const 形状原因: string[] = []
  let ids: string[] = []
  if (!Array.isArray(原ids)) {
    形状原因.push("sourceTurnIds 缺失或不是数组")
  } else if (原ids.length === 0) {
    形状原因.push("sourceTurnIds 为空")
  } else {
    const 见过 = new Set<string>()
    let 合法 = true
    for (const 项 of 原ids) {
      if (typeof 项 !== "string" || 项 === "") {
        形状原因.push("sourceTurnIds 含非法项")
        合法 = false
        break
      }
      if (见过.has(项)) {
        形状原因.push("sourceTurnIds 重复")
        合法 = false
        break
      }
      见过.add(项)
      ids.push(项)
    }
    if (!合法) ids = []
  }
  if (ids.length > 0) {
    const 缺失 = ids.filter((id) => !轮次表.has(id))
    if (缺失.length > 0) 形状原因.push(`sourceTurnIds 引用了不存在的轮次：${列举(缺失)}`)
  }

  type 候选块 =
    | { kind: "qa"; question: string; answer: string; confirmations?: string[] }
    | { kind: "dialogue"; text: string }
    | { kind: "note"; text: string }
  let 模型块: 候选块 | undefined
  const kind = 原始["kind"]
  if (kind === "qa") {
    if (上下文.mode !== "interrogation") 形状原因.push("对话模式不允许 qa 块")
    const question = 原始["question"]
    const answer = 原始["answer"]
    if (typeof question !== "string" || question.trim() === "") 形状原因.push("qa 块缺少 question")
    if (typeof answer !== "string" || answer.trim() === "") 形状原因.push("qa 块缺少 answer")
    // confirmations 可选；若提供必须是非空字符串数组（空串/空白项视为非法块）。
    let confirmations: string[] | undefined
    const rawConf = 原始["confirmations"]
    if (rawConf !== undefined) {
      if (!Array.isArray(rawConf) || rawConf.some((项) => typeof 项 !== "string" || 项.trim() === "")) {
        形状原因.push("confirmations 必须是字符串数组")
      } else {
        confirmations = rawConf.filter((项): 项 is string => typeof 项 === "string")
      }
    }
    if (
      typeof question === "string" &&
      typeof answer === "string" &&
      question.trim() !== "" &&
      answer.trim() !== ""
    ) {
      模型块 = { kind: "qa", question, answer, ...(confirmations === undefined ? {} : { confirmations }) }
    }
  } else if (kind === "dialogue") {
    if (上下文.mode !== "dialogue") 形状原因.push("审讯模式不允许 dialogue 块")
    const text = 原始["text"]
    if (typeof text !== "string" || text.trim() === "") 形状原因.push("dialogue 块缺少 text")
    if (typeof text === "string" && text.trim() !== "") 模型块 = { kind: "dialogue", text }
  } else if (kind === "note") {
    const text = 原始["text"]
    if (typeof text !== "string" || text.trim() === "") 形状原因.push("note 块缺少 text")
    if (typeof text === "string" && text.trim() !== "") 模型块 = { kind: "note", text }
  } else {
    形状原因.push("块类型非法：只能是 qa / dialogue / note")
  }

  if (形状原因.length > 0) return 拒(去重(形状原因))
  if (模型块 === undefined || ids.length === 0) return 拒(["模型块结构非法"])

  const 理由: string[] = []
  if (模型块.kind === "qa") {
    const 说话人表 = new Map(上下文.speakers.map((项) => [项.id, 项]))
    const 角色 = new Set<SpeakerRole>()
    for (const id of ids) {
      const 轮次 = 轮次表.get(id)
      const 说话人 = 轮次 === undefined ? undefined : 说话人表.get(轮次.speakerId)
      if (说话人?.role !== undefined) 角色.add(说话人.role)
    }
    if (!角色.has("investigator") || !角色.has("suspect")) {
      理由.push("qa 块来源缺少侦查员或嫌疑人角色")
    }
  }

  const 源文本 = ids
    .map((id) => 轮次表.get(id)?.text ?? "")
    .filter((文本) => 文本 !== "")
    .join("\n")
  const 块文本 =
    模型块.kind === "qa"
      ? [模型块.question, 模型块.answer, ...(模型块.confirmations ?? [])].join("\n")
      : 模型块.text
  理由.push(...校验受保护事实(源文本, 块文本, 上下文.glossary ?? [], 上下文.speakers))
  if (理由.length > 0) return 拒(去重(理由))

  if (模型块.kind === "qa") {
    return {
      kind: "qa",
      sourceTurnIds: ids,
      question: 模型块.question,
      answer: 模型块.answer,
      ...(模型块.confirmations === undefined ? {} : { confirmations: 模型块.confirmations }),
    }
  }
  if (模型块.kind === "dialogue") {
    return { kind: "dialogue", sourceTurnIds: ids, text: 模型块.text }
  }
  return { kind: "note", sourceTurnIds: ids, text: 模型块.text }
}

/**
 * 解析 + 逐块校验整体模型输出：
 * - 非 JSON / 无 blocks / 空 blocks → failed + 空 blocks；
 * - 全部合法 → ok；部分合法 → partial（被拒块为 fallback）；无合法块 → failed（保留 fallback）。
 */
export function 校验模型输出(输出: string, 上下文: 校验上下文): RecordResult {
  const 原始块 = parseRecordOutput(输出)
  if (原始块 === undefined || 原始块.length === 0) return { status: "failed", blocks: [] }
  const blocks = 原始块
    .map((项) => 校验模型块(项, 上下文))
    .filter((项): 项 is VoiceRecordBlock => 项.kind !== "rejected")
  const 合法数 = blocks.filter((项) => 项.kind !== "fallback").length
  if (合法数 === 0) return { status: "failed", blocks }
  if (合法数 === 原始块.length) return { status: "ok", blocks }
  return { status: "partial", blocks }
}

/**
 * 纯函数：调一次模型并解析 + 校验整理块。模型抛错/超时/输出非法一律 fail-open
 * 返回 `{status:"failed",blocks:[]}`；只调用一次，不自动重试。
 */
export async function record(input: {
  readonly mode: RecordMode
  readonly speakers: readonly RecordSpeaker[]
  readonly turns: readonly RecordTurn[]
  readonly glossary?: readonly string[]
  readonly call: ModelCall
}): Promise<RecordResult> {
  const { mode, speakers, turns, call } = input
  if (speakers.length === 0 || turns.length === 0) return { status: "failed", blocks: [] }
  const 词表 = 整理专名词表(input.glossary)

  let 输出: string
  try {
    输出 = await call({
      system: 建整理系统提示(mode),
      prompt: 建整理提示({ mode, speakers, turns, glossary: 词表 }),
    })
  } catch {
    return { status: "failed", blocks: [] }
  }
  return 校验模型输出(输出, { mode, speakers, turns, glossary: 词表 })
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

/**
 * 出口依赖：与 `voice-proofread.ts` 同一先例——服务都在层构造期捕获，
 * 请求期取不到层服务；`在实例内` 补 `InstanceRef`，`读取词表` 在请求 fiber 里使用。
 */
interface 出口依赖 {
  readonly 解析模型: (providerID: string, modelID: string) => Effect.Effect<ModelCall | undefined>
  readonly 在实例内: <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly 读取词表: 词表读取器
}

function 建依赖(
  provider: Option.Option<Provider.Interface>,
  store: Option.Option<InstanceStore.Interface>,
  生成: 文本生成器 | undefined,
  读取词表: 词表读取器,
): 出口依赖 {
  return {
    解析模型: (providerID, modelID) =>
      Option.isNone(provider)
        ? Effect.succeed(undefined)
        : 建模型调用(provider.value, providerID, modelID, 生成),
    在实例内: (directory, effect) =>
      Option.isNone(store) ? effect : store.value.provide({ directory }, effect),
    读取词表,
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

    // 空/仅空白：直接 unchanged；超长：不碰模型、不截断，fail-open 保留原文。
    if (text.trim() === "") return ok({ status: "unchanged", text })
    if (text.length > MAX_INPUT_CHARS) return ok({ status: "failed", text })

    // 数据库词表读取必须在请求 fiber 里 `yield*`（每用户库路由依赖身份上下文，LEARNINGS #010-07）。
    // 读取器内部已 fail-open；这里再 catchCause 兜一层，任何缺陷都退化为空词表（FR-019）。
    const 目录词表 = yield* deps.读取词表.read(request, user.value.id).pipe(
      Effect.catchCause(() => Effect.succeed({ project: [], global: [] })),
    )
    const 词表 = 合并运行词表({
      project: 目录词表.project,
      global: 目录词表.global,
      ...(请求词表 === undefined ? {} : { request: 请求词表 }),
      env: process.env[词表环境变量],
    })

    // 实例上下文拿不到 / 模型不可用 ⇒ 与模型调用失败同一条 fail-open。
    const call = yield* deps
      .在实例内(目录(request), deps.解析模型(providerID, modelID))
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (call === undefined) return ok({ status: "failed", text })

    yield* 记录词表命中(deps.读取词表, {
      request,
      userId: user.value.id,
      project: 目录词表.project,
      global: 目录词表.global,
      text,
    })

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

function 处理整理(request: HttpServerRequest.HttpServerRequest, deps: 出口依赖) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()

    const body = yield* 读取体(request)
    const 校验 = 校验整理请求(body)
    if (!校验.ok) return fail(BAD_REQUEST, 校验.error)
    const 请求 = 校验.value

    // 数据库词表读取必须在请求 fiber 里 `yield*`（同 `handle`；LEARNINGS #010-07）。
    const 目录词表 = yield* deps.读取词表.read(request, user.value.id).pipe(
      Effect.catchCause(() => Effect.succeed({ project: [], global: [] })),
    )
    const 词表 = 合并运行词表({
      project: 目录词表.project,
      global: 目录词表.global,
      ...(请求.glossary === undefined ? {} : { request: 请求.glossary }),
      env: process.env[词表环境变量],
    })

    const call = yield* deps
      .在实例内(目录(request), deps.解析模型(请求.providerID, 请求.modelID))
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (call === undefined) return ok({ status: "failed", blocks: [] })

    yield* 记录词表命中(deps.读取词表, {
      request,
      userId: user.value.id,
      project: 目录词表.project,
      global: 目录词表.global,
      text: 请求.turns.map((轮) => 轮.text).join("\n"),
    })

    const 结果 = yield* Effect.promise(() =>
      record({
        mode: 请求.mode,
        speakers: 请求.speakers,
        turns: 请求.turns,
        call,
        ...(词表.length === 0 ? {} : { glossary: 词表 }),
      }),
    )
    return ok(结果)
  })
}

export interface 建路由选项 {
  readonly 读取词表?: 词表读取器
  readonly 生成?: 文本生成器
}

/**
 * 可注入假 `读取词表` / 假 `生成` 接缝的路由构造（生产用默认 `routes`；测试验成功路径不触网）。
 * 兼容旧调用：`建路由()` 与 `建路由(生成)` 仍按原语义工作。
 */
export function 建路由(生成Or选项?: 文本生成器 | 建路由选项) {
  const 选项: 建路由选项 = typeof 生成Or选项 === "function" ? { 生成: 生成Or选项 } : (生成Or选项 ?? {})
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      // 构造期捕获（请求期取不到，见 `出口依赖` 的注释）。
      const provider = yield* Effect.serviceOption(Provider.Service)
      const store = yield* Effect.serviceOption(InstanceStore.Service)
      let 读取词表 = 选项.读取词表
      if (读取词表 === undefined) 读取词表 = yield* 从层构造词表读取器(store)
      const deps = 建依赖(provider, store, 选项.生成, 读取词表)
      yield* router.add("POST", PATH.paragraph, (request) => handle(request, deps))
      yield* router.add("POST", PATH.record, (request) => 处理整理(request, deps))
    }),
  )
}

export const routes = 建路由()
