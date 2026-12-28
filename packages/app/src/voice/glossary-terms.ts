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
    .split(/[,\n\r，、]+/)
    .map((词) => 词.trim())
    .filter((词) => 词.length > 0)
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
