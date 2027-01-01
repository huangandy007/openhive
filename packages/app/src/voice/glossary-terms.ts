/**
 * 032 语音专有名词表的纯前端词条工具：切分、相等比较、保存前覆盖判定。
 *
 * 抽到一处是为了让「文档语音弹窗」与「管理员设置页」共用同一份逻辑（`LEARNINGS #002-06`），
 * 不在两个组件里各养一份迟早会漂的实现。只做批量粘贴切分（换行 / 中英文逗号 / 顿号）与
 * trim、丢弃空项；长度 / 字符 / 数量校验仍由服务端权威，前端不复制规则。
 */

/** 批量粘贴切分：换行 / 中英文逗号 / 顿号；逐项 trim，丢弃空项（不在此处校验或去重，服务端权威）。 */
export function 解析词条(文本: string): string[] {
  return 文本
    .replace(/^\uFEFF/, "")
    .split(/[,\n\r，、]+/)
    .map((词) => 词.trim())
    .filter((词) => 词.length > 0)
}

/** 保序去重（保留首次出现）。 */
export function 去重词条(词: readonly string[]): string[] {
  const 见过 = new Set<string>()
  const 结果: string[] = []
  for (const 项 of 词) {
    if (见过.has(项)) continue
    见过.add(项)
    结果.push(项)
  }
  return 结果
}

export interface 词条校验限制 {
  readonly termMin: number
  readonly termMax: number
}

export interface 导入预览限制 extends 词条校验限制 {
  readonly limit: number
}

export interface 导入预览 {
  /** 解析后的非空条目总数（含重复/非法）。 */
  readonly rawCount: number
  /** 合法且去重后的词条（按首次出现顺序）。 */
  readonly valid: string[]
  /** 非法条目在解析后列表中的下标（安全：不携带词条文本）。 */
  readonly invalid: number[]
  /** 合法词条中的重复次数（同词再次出现计数）。 */
  readonly duplicates: number
  readonly overLimit: boolean
  readonly limit: number
}

const 禁用词条字符 = /[\s,，、\p{Cc}]/u

/**
 * 词条是否合法：按 Unicode 码点计长，禁用空白/逗号/顿号/控制字符；与服务端规则一致。
 * 仅用于导入预览与前端即时提示；保存仍以服务端校验为权威。
 */
export function 词条合法(词: string, 限制: 词条校验限制): boolean {
  const 长度 = Array.from(词).length
  if (长度 < 限制.termMin || 长度 > 限制.termMax) return false
  if (禁用词条字符.test(词) || !词.isWellFormed()) return false
  return true
}

/** 生成导入预览：解析 → 逐条校验 → 合法去重 → 上限判定。 */
export function 生成导入预览(文本: string, 限制: 导入预览限制): 导入预览 {
  const 解析 = 解析词条(文本)
  const 见过 = new Set<string>()
  const valid: string[] = []
  const invalid: number[] = []
  let duplicates = 0
  for (let index = 0; index < 解析.length; index++) {
    const 词 = 解析[index]
    if (词 === undefined) continue
    if (!词条合法(词, 限制)) {
      invalid.push(index)
      continue
    }
    if (见过.has(词)) {
      duplicates++
      continue
    }
    见过.add(词)
    valid.push(词)
  }
  return {
    rawCount: 解析.length,
    valid,
    invalid,
    duplicates,
    overLimit: valid.length > 限制.limit,
    limit: 限制.limit,
  }
}

/** 导出词条文本（UTF-8 纯文本，每行一个；空表导出空串）。 */
export function 导出词条文本(词: readonly string[]): string {
  if (词.length === 0) return ""
  return `${词.join("\n")}\n`
}

/** 词表顺序与内容完全相等（用于保存前基线与最新快照比较）。 */
export function 词表相等(左: readonly string[], 右: readonly string[]): boolean {
  return 左.length === 右.length && 左.every((词, 索引) => 词 === 右[索引])
}

/**
 * 保存前是否必须弹出覆盖确认：他处已改动（最新 ≠ 基线），且当前提交词也不等于最新快照。
 * 若提交词恰好等于最新快照，覆盖是幂等的，无需确认。
 */
export function 需覆盖确认(
  基线: readonly string[],
  提交: readonly string[],
  最新: readonly string[],
): boolean {
  return !词表相等(最新, 基线) && !词表相等(提交, 最新)
}
