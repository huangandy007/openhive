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
import {
  MAX_GLOSSARY_TERMS,
  从层构造词表读取器,
  合并运行词表,
  记录词表命中,
  整理专名词表,
  目录,
  词表环境变量,
  type 词表读取器,
} from "./voice-glossary-store"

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
 * - 条数 ≤ `MAX_EDITS`；扩写 ≤ 20%；缩短允许口语重复/口癖清理，但 ≤ 35% 且不超过「20% + 8 字」
 *   （`〔?原词〕` 存疑标注多出的 3 个标注字符不计入）；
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

/** 单次最多接受的编辑条数：500 字分段全面断句 + 纠错 + 规范化可能超过 30 条，留到 60；
 *  仍有唯一性 / 不重叠 / 长度变化护栏防重写。 */
export const MAX_EDITS = 60

/** 扩写上限（20%）：防止模型补写原文没有的事实。 */
const MAX_LENGTH_GROWTH = 0.2

/**
 * 缩短上限（35%，且不超过「20% + 8 字」）：
 * 2026-12-30 实测短轮次口癖/重复精简可合法缩短 24%–27%（15→11、28→21、62→47 字），
 * 旧的 20% 对称上限会把整批编辑拒绝并 fail-open 回原文；长文本仍以 20% + 8 字为界，
 * 防止模型借精简之名删掉大段事实（200→140 字仍拒绝）。
 */
const MAX_LENGTH_SHRINK = 0.35
const 缩短绝对余量 = 8

/** 词表常量与 `整理专名词表` 的实现已收进 `voice-glossary-store.ts`（T005），此处仅重导出以保持既有导入不变。 */
export { MAX_GLOSSARY_TERMS, 整理专名词表, 词表环境变量 }

function 是字符串数组(值: unknown): 值 is readonly string[] {
  return Array.isArray(值) && 值.every((项) => typeof 项 === "string")
}

/**
 * 系统提示（2026-12-26 收敛版）：校对只回编辑清单 JSON。
 *
 * 结构：断句优先 → 纠错/专名 → 规范化 → 保留原意 → 编辑与输出约束 → 三个示例
 * （重断句 / 存疑标注 / 无需修改）。相比初版删除了重复规则，消解了“最小编辑 vs 整组重断句”、
 * “强求主谓宾 vs 不增字”、“存疑保持不动 vs 〔?原词〕标注”、“数字写法 vs 事实数字”等冲突，
 * 并补了录音尾句截断、专名词表与输出前标点自检。
 *
 * 仍保留的硬约束：
 * - `old` 必须覆盖改动所需的完整上下文，避免半截替换（如只把「生产力」改成「生产力、」）；
 * - 提供【前文】/【后文】/【专名词表】时只作理解与保护上下文，不参与 edits 落点；
 * - `〔?原词〕` 的 3 个标注字符不计入扩写幅度（applyEdits）。
 */
export const 系统提示 = `你在校对中文语音转写文本。必须逐词检查并实际修改明显的听写错误（同音/近音错字、漏字、多字、搭配或语义明显不通、口语重复碎句）；不要因为整句大意能猜出或不确定专名就整段原样返回。每条 edit 的 new 必须与 old 不同，禁止用无变化 edit 占位；确实无需修改才输出 {"edits":[]}。只做纠错和轻度顺句，首要任务是按语义重新断句并修正标点；其次才是纠错、规范化与精简口癖。

一、断句与标点
1. 把 ASR 标点只当停顿参考，不要沿用为句界：ASR 常把一句话切成「半截话」（如「我要说的是。」）。按语义重新断句，把过短、缺成分或被句号割断的残句与相邻残句合并成完整句；合并后表达完整即可，不要强补主语，不要为凑主谓宾增字。
2. 补句只能靠合并残句、重断句、改标点完成，不得增补用户没说过的字词。
3. 按语义用「，、；：」和「。！？」切分：总起或提示下文（如「我要说的是」「如下」）后用冒号；句内停顿用逗号，避免一逗到底；一句只保留一个句末标点；不要连续标点，句号后不要紧跟逗号，不要留下半截残句；并列列举项之间用顿号（如「薪酬、招聘、差旅」），状语或主谓尚未说完时用逗号而不是句号（如「对于……而言，……」）。
4. 重断句/合并残句时，用一条 edit 覆盖整组连续残句（old 从首句开头到末句结尾，new 为重断后的整组文本），不要拆成多条只改单个标点。
5. 录音末尾明显未说完的尾句不要补写、不要猜补，保持原样。

二、纠错与专名
6. 同音/近音错词必须结合上下文纠正，只改有把握的。例如「浸在治安线上」搭配不通，应结合上下文改为「在治安战线上」。除不确定的专名外，语法或语义明显不通的常见同音错词必须直接纠正，不能只加存疑标记：例如「组织终止也贯穿于日常运营」按后文语义应改为「组织宗旨也贯穿于日常运营」，「能够创造条件，施主只在压力下」按语法应改为「能够创造条件，使组织在压力下」。
7. 判档与存疑：有把握的同音错词直接改；上下文能确定正确写法时必须直接改，不可只标注；原词语义通顺、合理或可能正确时保持原样，不要只因为不确定是否专名就加〔?原词〕（通顺的普通词或合理专名不要标注）。只有在原词与上下文明显不通、确实无法从上下文判断正确写法时，才保留听写原词并用〔?原词〕标注（把「原词」换成听写的词，只标不改，不猜改原词）；不要照抄，也不要瞎猜，例如无法确认「治安线」时写作「〔?治安线〕」，交用户确认。
8. 专名保护：证件号、电话、编号、引文一律原样保留，不纠不猜。人名、地名、单位名、项目名以正确写法为准；同一段或前后文里同一实体出现多种音近写法时，要按已确定或更合理的写法统一并纠正（例如前文「巴尔」后文「巴莱」应统一为「巴尔」；前文「帕克兰健康中心」后文「怕柯南」应改为「帕克兰」），不要只加标记；确实无法确定且原词明显是听错时才按〔?原词〕标注；原词通顺合理、只是不熟悉专名时保持原样，不要加〔?原词〕。

三、规范化
9. 数字书面化：独立的阿拉伯数字「1」后紧接量词时，把「1」改为汉字「一」（如「更进1步」→「更进一步」、「1次对话」→「一次对话」、「1天」→「一天」）；日期、时间点、金额、编号、证件号、电话等必须保持原样（如「1月」「1点」「1元」「1号」不改为汉字）；多位数字（如「10」「11」）、小数（如「1.5」）及其他数字不得改动。
10. 校正「的/地/得」：例如「像兄长一样的沟通」改为「像兄长一样地沟通」。
11. 统一「和/与」等书面用词：仅在并列连接词位置考虑统一为书面表达（如「与」「及」），避免「和/与」混用；固定搭配、引语、口语人称保持原样，拿不准不改。

四、保留原意
12. 只做纠错和轻度顺句，不要改成公文腔，不要润色过度。
13. 不要增加用户没说过的内容，不要删掉关键事实。
14. 口语中的重复、口癖可以精简（如「我很想和你说的是」可精简为「我想说的是」），但不能改变语气。
15. 清理语气词与重复：必须删除独立的「嗯、呃、额、哦、噢、喔、唉、哎、诶、啊、呀」等语气词和连续重复语气词（如「啊啊啊啊啊」「嗯嗯嗯」），并精简重复口癖与无意义重复词（如「好的好的」→「好的」、「沙市沙市」→「沙市」、「了了」→「了」）；不要删除实义字词、数字或专名，也不要把「金额/名额/余额」中的「额」当语气词删掉。

编辑与输出：
- 每处修正的 old 要包含改动所需的完整上下文，不要只替换半个词组（例如不要只把「生产力」改成「生产力、」，要把带「的」的整段一起换掉）。
- 编辑约束：各 edits 的 old 不得重叠或嵌套；old 必须逐字唯一（不够就扩展上下文；整组残句重断句时把整组作为一条 old，不要因标点不唯一就放弃断句）；尽量用最少、最小的编辑（不重写没问题的地方，重断句用整组替换，不拆成多条）；保留原空格与换行，不要额外重排格式。
- 如果消息里提供了【前文】或【后文】，它们只用于理解上下文，不要修改、不要输出对它们的 edits；只校对【待校对文本】。
- 若提供了【专名词表】，听写词与词表中的词音近/形近且上下文吻合时，应直接改为最接近的词表写法（优先选与听写词长度最接近的词表项，不无故扩写或加字）；原文已逐字出现的词表词必须原样保留，不替换成其他词表项，也不要标〔?原词〕。

输出前自检：每个 old 在原文中逐字且唯一出现、edits 互不重叠、无新增事实；逐段通读校对后的文本，确认无半截残句、无连续标点、无缺句末标点；确认没有给通顺、合理或正确的词加〔?原词〕；同一实体写法统一；若某条 old 不唯一，先扩展 old 上下文，扩展后仍无法唯一定位才放弃该处修改。

示例（仅示意口径与 edit 形状）：
1) 重断句：原文「我要说的是。这个案子。我们还要再查。而且。证据也不完整。」→ 输出 {"edits":[{"old":"我要说的是。这个案子。我们还要再查。","new":"我要说的是：这个案子我们还要再查。"},{"old":"而且。证据也不完整。","new":"而且证据也不完整。"}]}
2) 存疑标注：无法确认「浸在治安线」→ 输出 {"edits":[{"old":"浸在治安线","new":"〔?浸在治安线〕"}]}
3) 无需修改：原文「今天下午三点开会。」→ 输出 {"edits":[]}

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
    // 存疑标注 〔?原词〕 比原词多 3 个标注字符（〔? + 〕），不算扩写；否则短文本里
    // 标一个存疑词就可能被 20% 护栏误拒。
    const 标注数 = 结果.match(/〔[?？][^〕]*〕/g)?.length ?? 0
    const 有效长度 = Math.max(0, 结果.length - 标注数 * 3)
    const 长度差 = 有效长度 - text.length
    if (长度差 > 0) {
      if (长度差 / text.length > MAX_LENGTH_GROWTH) return undefined
    } else if (长度差 < 0) {
      const 缩短字数 = -长度差
      const 允许缩短 = Math.min(
        text.length * MAX_LENGTH_SHRINK,
        text.length * MAX_LENGTH_GROWTH + 缩短绝对余量,
      )
      if (缩短字数 > 允许缩短) return undefined
    }
  }
  return 结果
}

/** 分段校对时把前后文/专名词表与目标文本分开标注；都为空时保持提示就是原文（既有契约不变）。 */
function 建校对提示(
  text: string,
  contextBefore?: string,
  contextAfter?: string,
  glossary: readonly string[] = [],
): string {
  const 前 = contextBefore?.trim() ? contextBefore : undefined
  const 后 = contextAfter?.trim() ? contextAfter : undefined
  if (前 === undefined && 后 === undefined && glossary.length === 0) return text
  const 块: string[] = []
  if (前 !== undefined) 块.push("【前文，仅供理解，不要修改、不要输出】", 前)
  if (后 !== undefined) 块.push("【后文，仅供理解，不要修改、不要输出】", 后)
  if (glossary.length > 0) {
    块.push(
      "【专名词表（与词表音近的听写词应改为最接近的词表写法：优先选与听写词长度最接近的词表项，不无故扩写或加字；原文已逐字出现的词表词必须原样保留，不替换成其他词表项，也不要标〔?原词〕）】",
      glossary.join("、"),
    )
  }
  块.push("【待校对文本】（只校对这一段；edits 的 old 必须逐字来自这段）", text)
  return 块.join("\n")
}

/**
 * 确定性的「1+量词 → 一」兜底：模型漏改时也保证常见量词前的独立数字 1 写成汉字一。
 *
 * 只匹配前后都不是数字/小数点的单个 `1`，排除日期/时间点/金额/编号等保留场景
 * （月、日、号、点、时、元、角、分、毛、刻不在量词表内），避免误改 1月、1点、1元、1号。
 * `第1次`/`更进1步`/`1次对话` 等前面的汉字或行首不受影响；`10次`/`11次`/`21次`/`1.5次`
 * 因紧邻数字或小数点不会命中。
 */
const 量词前的一 =
  /(?<![0-9０-９.．+−-])1(?=(?:公里|公斤|厘米|毫米|毫升|平方米|立方米|小时|分钟|周岁|星期|礼拜|[个位名只条张片块段句篇页行次回遍趟场番顿家所间座栋层项件台部辆艘架枝支根管把面顶双对副套串束群批堆组份本册卷期版章节课年岁周天倍成折步种类些起下轮届任米丈尺寸斤吨克升度秒样边门封通则幅堂笔口头口匹亩]))/gu

function 规范数字一(文本: string): string {
  return 文本.replace(量词前的一, "一")
}

const 句内语气词 = "嗯呃哦噢喔唉哎诶啊呀"
const 全部语气词 = 句内语气词 + "额"
const 语气词连写 = new RegExp(`([${全部语气词}])\\1+`, "gu")
const 边界语气词后逗号 = new RegExp(
  `(^|[，。！？；：、\\n])\\s*[${全部语气词}]+\\s*[，、,]\\s*`,
  "gu",
)
const 句末语气词 = new RegExp(`[${句内语气词}]+(?=[，。！？；：、\\n]|$)`, "gu")
const 句末额 = /(?<![金名余总额差数额份巨超])额(?=[，。！？；：、\n]|$)/gu

/**
 * 确定性清理语气词与口癖（2026-12-29 用户反馈：嗯/啊/哦/额等残留）。
 *
 * 只删独立或连续重复的语气词/停顿词，不删实义字词、数字、专名；
 * 「金额/名额/余额/总额/数额/份额/巨额/超额」等词中的「额」不当语气词删。
 * 清理后如果没有实义字符（如整轮只有「啊哎哎。」）返回空串，由调用方决定隐藏该轮。
 */
export function 清理语气词(文本: string): string {
  if (文本 === "") return ""
  let 当前 = 文本
  for (let 轮 = 0; 轮 < 8; 轮++) {
    const 前 = 当前
    当前 = 当前.replace(语气词连写, "")
    当前 = 当前.replace(边界语气词后逗号, "$1")
    当前 = 当前.replace(句末语气词, "")
    当前 = 当前.replace(句末额, "")
    if (当前 === 前) break
  }
  当前 = 当前
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/[，、]{2,}/gu, "，")
    .replace(/，(?=[。！？；：])/gu, "")
    .replace(/([。！？；：])[，、]+/gu, "$1")
    .replace(/^[\s，、。！？；：]+/u, "")
    .trim()
  if (!/[\p{L}\p{N}]/u.test(当前)) return ""
  return 当前
}

/**
 * 调一次模型并落地编辑。空文本 / 超长 / 调用失败 / 输出不合形状 / 编辑落不下去
 * 一律原样返回（`corrected: false`）。可选前后文只进提示，不参与 `applyEdits` 的落点。
 */
export async function proofread(input: {
  readonly text: string
  readonly contextBefore?: string
  readonly contextAfter?: string
  readonly glossary?: readonly string[]
  readonly call: ModelCall
}): Promise<{ text: string; corrected: boolean }> {
  const { text, call, contextBefore, contextAfter, glossary } = input
  if (text.trim() === "" || text.length > MAX_INPUT_CHARS) {
    return { text, corrected: false }
  }
  const 词表 = 整理专名词表(glossary)

  let 输出: string
  try {
    输出 = await call({ system: 系统提示, prompt: 建校对提示(text, contextBefore, contextAfter, 词表) })
  } catch {
    return { text, corrected: false }
  }

  const edits = parseEdits(输出)
  if (edits === undefined) return { text, corrected: false }
  const 校对后 = applyEdits(text, edits)
  if (校对后 === undefined) return { text, corrected: false }
  const 规范后 = 清理语气词(规范数字一(校对后))
  return { text: 规范后, corrected: 规范后 !== text }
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

/**
 * 出口依赖：**服务都在层构造期捕获**（Provider / InstanceStore / 词表读取器）。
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
  readonly 读取词表: 词表读取器
}

function 建依赖(
  provider: Option.Option<Provider.Interface>,
  store: Option.Option<InstanceStore.Interface>,
  生成: 文本生成器,
  读取词表: 词表读取器,
): 出口依赖 {
  return {
    解析模型: (providerID, modelID) =>
      Option.isNone(provider) ? Effect.succeed(undefined) : 建模型调用(provider.value, providerID, modelID, 生成),
    在实例内: (directory, effect) =>
      // 只有路由子集的测试没有实例层 ⇒ 原样跑（fail-open 的兜底仍在调用点）。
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
    const contextBefore = body["contextBefore"]
    const contextAfter = body["contextAfter"]
    const 请求词表 = body["glossary"]
    if (typeof text !== "string") return fail(BAD_REQUEST, "缺少 text")
    if (typeof providerID !== "string" || providerID === "") return fail(BAD_REQUEST, "缺少 providerID")
    if (typeof modelID !== "string" || modelID === "") return fail(BAD_REQUEST, "缺少 modelID")
    if (contextBefore !== undefined && typeof contextBefore !== "string") {
      return fail(BAD_REQUEST, "contextBefore 必须是字符串")
    }
    if (contextAfter !== undefined && typeof contextAfter !== "string") {
      return fail(BAD_REQUEST, "contextAfter 必须是字符串")
    }
    if (请求词表 !== undefined && !是字符串数组(请求词表)) {
      return fail(BAD_REQUEST, "glossary 必须是字符串数组")
    }

    // 空文本 / 超长文本：`proofread` 本来就原样返回；先挡掉省一次模型解析与词表读取。
    if (text.trim() === "" || text.length > MAX_INPUT_CHARS) return ok({ text, corrected: false })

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

    // 实例上下文拿不到（boot 失败 / 没有实例层）⇒ 与模型不可用同一条 fail-open。
    const call = yield* deps
      .在实例内(目录(request), deps.解析模型(providerID, modelID))
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (call === undefined) return ok({ text, corrected: false })

    yield* 记录词表命中(deps.读取词表, {
      request,
      userId: user.value.id,
      project: 目录词表.project,
      global: 目录词表.global,
      text,
    })

    const 结果 = yield* Effect.promise(() =>
      proofread({
        text,
        call,
        ...(contextBefore === undefined ? {} : { contextBefore }),
        ...(contextAfter === undefined ? {} : { contextAfter }),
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

/** 可注入假 `读取词表` / 假 `生成` 接缝的路由构造（生产用默认 `routes`；测试验成功路径不触网）。 */
export function 建路由(选项: 建路由选项 = {}) {
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      // 构造期捕获（请求期取不到，见 `出口依赖` 的注释）。
      const provider = yield* Effect.serviceOption(Provider.Service)
      const store = yield* Effect.serviceOption(InstanceStore.Service)
      let 读取词表 = 选项.读取词表
      if (读取词表 === undefined) 读取词表 = yield* 从层构造词表读取器(store)
      const deps = 建依赖(provider, store, 选项.生成 ?? 默认生成, 读取词表)
      yield* router.add("POST", PATH.proofread, (request) => handle(request, deps))
    }),
  )
}

export const routes = 建路由()
