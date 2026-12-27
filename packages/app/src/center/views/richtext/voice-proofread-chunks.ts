/**
 * 文档语音长文本校对的分段规划（030 优化 · FR-009 / FR-011）。
 *
 * 短文本（≤ 全文校对字数上限）继续走一次全文请求；长文本按段落/句子边界切成 ≤ 分段字数上限
 * 的小段，每段带前后文交给校对接口并行处理，返回后按段替换。这样：
 * - 单次请求/输出 token 变小，并发后总等待从「各段之和」变成「最慢一段」；
 * - 一段失败只保留该段原文，不拖垮整篇；
 * - 用户编辑某段后，旧结果只会落到仍逐字存在的段（`定位分段`），其它已完成段不受影响。
 *
 * 纯函数，不改 store / DOM / 网络。
 */

/** ≤ 这个长度走全文一次校对（保持短文本的上下文质量与实现简单）。 */
export const 全文校对字数上限 = 600
/** 长文本单段上限（UTF-16 长度，与 textarea 选区口径一致）。 */
export const 分段字数上限 = 500
/** 并行请求上限：按内网模型承载能力保守取 3，避免一堆长请求同时压模型。 */
export const 分段并发上限 = 3
/** 每段附带的前/后文最大长度，只用于模型理解，不参与编辑落点。 */
export const 分段上下文长度 = 120
/**
 * 段落排版单次请求上限（UTF-16 长度）。与内核 `/paragraph` 的 `MAX_INPUT_CHARS=1500`
 * 对齐：超过上限时客户端分块请求并合并，避免长文本恒 `failed`。
 */
export const 段落排版分段上限 = 1500

export interface 段落排版分段 {
  readonly start: number
  readonly end: number
  readonly source: string
}

export interface 校对分段 {
  readonly start: number
  readonly end: number
  readonly source: string
  readonly contextBefore: string
  readonly contextAfter: string
}

/** 已应用的分段替换记录（按原文坐标），用于给后面的分段换算累计偏移。 */
export interface 已应用分段 {
  readonly start: number
  readonly end: number
  readonly 新长度: number
}

const 句末标点 = "。！？!?；;"
const 次级标点 = "，,、"

function 找硬切点(text: string, start: number, 上限: number): number {
  const 候选 = Math.min(text.length, start + 上限)
  if (候选 >= text.length) return text.length
  let 切 = 候选
  // 不在代理对中间切：候选位置前一个码元若为高代理则退一格。
  if (切 > start && text.charCodeAt(切 - 1) >= 0xd800 && text.charCodeAt(切 - 1) <= 0xdbff) 切--
  return 切 > start ? 切 : 候选
}

/** 在 [start, start+上限) 里优先找段落换行，其次句末标点，再其次逗号；找不到就硬切。 */
function 找切点(text: string, start: number, 上限: number): number {
  const 上限终 = Math.min(text.length, start + 上限)
  if (上限终 >= text.length) return text.length
  const 最小切 = Math.max(1, Math.floor(上限 / 2))
  const 可接受 = (位置: number) => 位置 >= start + 最小切 && 位置 < 上限终

  const 换行 = text.lastIndexOf("\n", 上限终 - 1)
  if (可接受(换行)) return 换行 + 1

  for (const 标点集 of [句末标点, 次级标点]) {
    for (let i = 上限终 - 1; i >= start + 最小切; i--) {
      if (标点集.includes(text[i]!)) return i + 1
    }
  }
  return 找硬切点(text, start, 上限)
}

/**
 * 把长文本切成覆盖全部字符的连续排版分段（不跳过空白，保证原文逐字保留）。
 * 优先在换行/句末标点/逗号处切；每段长度不超过 `上限`（硬切也不拆代理对）。
 */
export function 拆分段落排版分段(
  text: string,
  上限: number = 段落排版分段上限,
): 段落排版分段[] {
  if (text === "") return []
  const 有效上限 =
    Number.isFinite(上限) && 上限 >= 1 ? Math.max(1, Math.floor(上限)) : 段落排版分段上限
  const 分段们: 段落排版分段[] = []
  let start = 0
  while (start < text.length) {
    const end = 找切点(text, start, 有效上限)
    分段们.push({ start, end, source: text.slice(start, end) })
    start = end
  }
  return 分段们
}

/**
 * 把长文本切成连续分段。空白段跳过（不请求模型）；每个分段带前后文。
 * 分段边界落在连续原文上：`source === text.slice(start, end)`。
 */
export function 拆分校对分段(text: string): 校对分段[] {
  if (text.trim() === "") return []
  const 分段们: 校对分段[] = []
  let start = 0
  while (start < text.length) {
    const end = 找切点(text, start, 分段字数上限)
    const source = text.slice(start, end)
    if (source.trim() !== "") {
      分段们.push({
        start,
        end,
        source,
        contextBefore: text.slice(Math.max(0, start - 分段上下文长度), start),
        contextAfter: text.slice(end, Math.min(text.length, end + 分段上下文长度)),
      })
    }
    start = end
  }
  return 分段们
}

/**
 * 在**当前文本**里定位某个原始分段。优先按累计替换偏移算原位置；对不上时只有片段在全文
 * 唯一出现才落（用户编辑把偏移挪了但没改这段）；出现多次 / 已不存在一律返回 undefined，
 * 宁可跳过也不改错地方。
 */
export function 定位分段(
  text: string,
  source: string,
  原起点: number,
  已应用: readonly 已应用分段[],
): number | undefined {
  if (source === "") return undefined
  const 偏移 = 已应用
    .filter((项) => 项.end <= 原起点)
    .reduce((累计, 项) => 累计 + 项.新长度 - (项.end - 项.start), 0)
  const 期望 = 原起点 + 偏移
  if (期望 >= 0 && text.startsWith(source, 期望)) return 期望

  const 首 = text.indexOf(source)
  if (首 === -1) return undefined
  if (text.indexOf(source, 首 + 1) !== -1) return undefined
  return 首
}
