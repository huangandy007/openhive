/**
 * 032-voice-glossary · 语音专有名词表的词条规则与限额（**唯一权威**，T002）。
 *
 * 本文件只放纯函数/常量；PG 模型、读写与原子整表替换由 T003 追加在本文件。
 *
 * 规则与 `data-model.md` §3 一一对应：
 * ① 入参必须是字符串数组（数组项非字符串 → `bad_request`）；
 * ② 每项 trim，trim 后空串剔除；
 * ③ 长度按 `Array.from` 计 Unicode 码点（与 PG `char_length` 一致），有效 2–30；
 * ④ 不允许任何空白（含全角空格/制表/换行/CR）、中英文逗号、顿号；
 * ⑤ 同层精确去重，保留首次出现顺序；
 * ⑥ 去重后超过作用域上限 → `too_many_terms`（整次拒绝，不截断）；
 * ⑦ 错误对象**绝不携带词条原文**，只可含安全 `index`（原始入参下标）。
 *
 * 错误码对应 HTTP 状态由路由层映射（400 `bad_request`/`invalid_term`、409 `too_many_terms`）。
 */

/** 词表限额（唯一权威；迁移不写死条数上限，由服务层校验）。 */
export const VOICE_GLOSSARY_LIMITS = {
  /** 全局默认表最多条数。 */
  global: 100,
  /** 项目/案件词表最多条数。 */
  project: 200,
  /** 项目 + 全局合并后的生效上限。 */
  effective: 200,
  /** 词条有效最小字符数（Unicode 码点）。 */
  termMin: 2,
  /** 词条有效最大字符数（Unicode 码点）。 */
  termMax: 30,
} as const

export type VoiceGlossaryNormalizeErrorCode = "bad_request" | "invalid_term" | "too_many_terms"

export type VoiceGlossaryNormalizeResult =
  | { readonly ok: true; readonly terms: string[] }
  | {
      readonly ok: false
      readonly code: VoiceGlossaryNormalizeErrorCode
      /** 仅用于排查的原始入参下标；不携带词条文本。 */
      readonly index?: number
    }

/**
 * 禁用字符：`\s` 覆盖半角/全角空格、制表、换行、CR 等所有 Unicode 空白；
 * 另加中英文逗号与顿号（批量粘贴的分隔符，落库词条内不允许出现）。
 */
const FORBIDDEN_TERM_CHARS = /[\s,，、]/u

/**
 * 规范化并校验一批原始词条。
 *
 * `limit` 为调用方作用域上限（`VOICE_GLOSSARY_LIMITS.global` / `.project`）；
 * 省略时按生效上限 `effective`（200）。
 *
 * 设计取舍：
 * - 参数类型写成 `unknown` 而不是 `readonly string[]`：接口层拿到的是 JSON 值，
 *   「字符串数组校验」本身是本函数的职责之一；调用方传 `readonly string[]` 完全兼容。
 * - 先整数组做类型校验，再逐项校验/去重，最后判断上限：非法词条永远不会因超限被吞掉，
 *   且上限按**去重后**条数计（201 项含 1 个重复仍合法）。
 * - 错误对象只含 `ok`/`code`/`index`，从构造上不把词条文本带出去（FR-007）。
 */
export function normalizeVoiceGlossaryTerms(
  raw: unknown,
  limit: number = VOICE_GLOSSARY_LIMITS.effective,
): VoiceGlossaryNormalizeResult {
  if (!Array.isArray(raw)) return { ok: false, code: "bad_request" }
  for (let index = 0; index < raw.length; index++) {
    if (typeof raw[index] !== "string") return { ok: false, code: "bad_request", index }
  }

  const seen = new Set<string>()
  const terms: string[] = []
  for (let index = 0; index < raw.length; index++) {
    const term = (raw[index] as string).trim()
    if (term === "") continue

    const length = Array.from(term).length
    if (
      length < VOICE_GLOSSARY_LIMITS.termMin ||
      length > VOICE_GLOSSARY_LIMITS.termMax ||
      FORBIDDEN_TERM_CHARS.test(term)
    ) {
      return { ok: false, code: "invalid_term", index }
    }

    if (seen.has(term)) continue
    seen.add(term)
    terms.push(term)
  }

  if (terms.length > limit) return { ok: false, code: "too_many_terms" }
  return { ok: true, terms }
}

/** 可按稳定顺序排序的词条行形状（`timeCreated` 对应表列 `time_created`，Unix 秒）。 */
export interface VoiceGlossarySortable {
  readonly term: string
  readonly timeCreated: number
}

/**
 * 稳定排序辅助：`time_created ASC, term ASC`。
 *
 * 同秒写入的新行必须靠 `term` 作确定性次级键，否则顺序随 PG 返回漂；
 * `term` 用码元序（`<`/`>`）而不是 `localeCompare`，不依赖运行环境的 locale/ICU。
 * 返回新数组，不修改入参；完全同键的项保持原相对顺序（JS 稳定排序）。
 */
export function sortVoiceGlossaryEntries<T extends VoiceGlossarySortable>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    if (a.timeCreated !== b.timeCreated) return a.timeCreated - b.timeCreated
    if (a.term === b.term) return 0
    return a.term < b.term ? -1 : 1
  })
}
