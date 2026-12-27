/**
 * 031 语音轮次合并与沉默缺口（data-model §5.2 · FR-009 / FR-018 / FR-024）。
 *
 * 纯函数：按时间排序后把同一说话人的连续段合并为轮次，跨说话人或相邻段间隔
 * >= SILENCE_GAP_MIN_MS 强制拆开；相邻时间段间隔 >= SILENCE_GAP_MIN_MS 记录为仅含时间的
 * SilenceGap（不生成任何文字）。不修改入参，不碰 store / DOM / 网络。
 */

import type {
  SegmentId,
  SilenceGap,
  SpeakerAssignment,
  VoiceSegmentRecord,
  VoiceTurn,
} from "./voice-session-types"

export const SILENCE_GAP_MIN_MS = 10_000

export interface 时间区间 {
  readonly startMs: number
  readonly endMs: number
  readonly id?: string
}

export interface 轮次构建结果 {
  readonly turns: readonly VoiceTurn[]
  readonly silences: readonly SilenceGap[]
}

function 比较时间段(
  a: { startMs: number; endMs: number; id?: string },
  b: { startMs: number; endMs: number; id?: string },
): number {
  if (a.startMs !== b.startMs) return a.startMs - b.startMs
  if (a.endMs !== b.endMs) return a.endMs - b.endMs
  const ai = a.id ?? ""
  const bi = b.id ?? ""
  return ai < bi ? -1 : ai > bi ? 1 : 0
}

function 校验时间段(startMs: number, endMs: number, 名称: string): void {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs < startMs) {
    throw new Error(`${名称}时间非法`)
  }
}

/**
 * 按时间顺序把段合并为轮次：同一说话人连续段合并，说话人切换即拆开；
 * 同一说话人相邻段间隔 >= 沉默阈值时同样拆开（轮次不得跨过沉默区间，保持时间线顺序）。
 * `startMs = min(段.startMs)`、`endMs = max(段.endMs)`、`text` 为段原文直接拼接；
 * 任一段分配为 low 置信则整个轮次标 low。所有段必须恰好被分配一次。
 */
export function 合并为轮次(
  segments: readonly VoiceSegmentRecord[],
  assignments: readonly SpeakerAssignment[],
  沉默阈值: number = SILENCE_GAP_MIN_MS,
): readonly VoiceTurn[] {
  const 有效阈值 = Number.isFinite(沉默阈值) && 沉默阈值 >= 0 ? 沉默阈值 : SILENCE_GAP_MIN_MS
  const 分配表 = new Map<SegmentId, SpeakerAssignment>()
  for (const item of assignments) {
    if (分配表.has(item.segmentId)) throw new Error(`说话人分配重复：${item.segmentId}`)
    分配表.set(item.segmentId, item)
  }

  const 段id集合 = new Set<SegmentId>()
  for (const seg of segments) {
    if (typeof seg.id !== "string" || seg.id === "") throw new Error("语音段 id 非法")
    if (段id集合.has(seg.id)) throw new Error(`语音段 id 重复：${seg.id}`)
    校验时间段(seg.startMs, seg.endMs, "语音段")
    段id集合.add(seg.id)
  }
  for (const segmentId of 分配表.keys()) {
    if (!段id集合.has(segmentId)) throw new Error(`说话人分配引用了不存在的段：${segmentId}`)
  }

  const 排好序 = [...segments].sort(比较时间段)
  const turns: VoiceTurn[] = []
  let 当前: {
    speakerId: string
    startMs: number
    endMs: number
    文本们: string[]
    low: boolean
  } | undefined

  const 收尾 = () => {
    if (!当前) return
    turns.push({
      id: `t${turns.length + 1}`,
      speakerId: 当前.speakerId,
      startMs: 当前.startMs,
      endMs: 当前.endMs,
      text: 当前.文本们.join(""),
      confidence: 当前.low ? "low" : "high",
    })
    当前 = undefined
  }

  for (const seg of 排好序) {
    const 分配 = 分配表.get(seg.id)
    if (!分配) throw new Error(`语音段缺少说话人分配：${seg.id}`)
    if (typeof 分配.speakerId !== "string" || 分配.speakerId === "") {
      throw new Error(`语音段说话人 id 非法：${seg.id}`)
    }
    const low = 分配.confidence !== "high"
    if (
      当前 &&
      当前.speakerId === 分配.speakerId &&
      seg.startMs - 当前.endMs < 有效阈值
    ) {
      当前.startMs = Math.min(当前.startMs, seg.startMs)
      当前.endMs = Math.max(当前.endMs, seg.endMs)
      当前.文本们.push(seg.text)
      当前.low = 当前.low || low
      continue
    }
    收尾()
    当前 = {
      speakerId: 分配.speakerId,
      startMs: seg.startMs,
      endMs: seg.endMs,
      文本们: [seg.text],
      low,
    }
  }
  收尾()

  return turns
}

/**
 * 计算相邻时间区间之间的沉默缺口：仅当 `next.startMs - prevEnd > 0` 且 `>= 阈值` 时记录。
 * 负/NaN（或非有限）阈值回退默认 `SILENCE_GAP_MIN_MS`；输出对象只含 `startMs/endMs`，
 * 不携带/生成任何文本；不修改入参。
 */
export function 计算沉默缺口(
  时间段们: readonly 时间区间[],
  阈值: number = SILENCE_GAP_MIN_MS,
): readonly SilenceGap[] {
  const 有效阈值 = Number.isFinite(阈值) && 阈值 >= 0 ? 阈值 : SILENCE_GAP_MIN_MS
  const 有效 = 时间段们.filter(
    (item) =>
      Number.isFinite(item.startMs) &&
      Number.isFinite(item.endMs) &&
      item.startMs >= 0 &&
      item.endMs >= item.startMs,
  )
  const 排好序 = [...有效].sort(比较时间段)
  const gaps: SilenceGap[] = []
  let 前一结束: number | undefined
  for (const item of 排好序) {
    if (前一结束 !== undefined) {
      const gap = item.startMs - 前一结束
      if (gap > 0 && gap >= 有效阈值) gaps.push({ startMs: 前一结束, endMs: item.startMs })
    }
    前一结束 = 前一结束 === undefined ? item.endMs : Math.max(前一结束, item.endMs)
  }
  return gaps
}

/** 一次性得到轮次与沉默缺口（沉默按相邻段计算，含同说话人长停顿并拆分轮次）。 */
export function 构建轮次(
  segments: readonly VoiceSegmentRecord[],
  assignments: readonly SpeakerAssignment[],
  沉默阈值: number = SILENCE_GAP_MIN_MS,
): 轮次构建结果 {
  return {
    turns: 合并为轮次(segments, assignments, 沉默阈值),
    silences: 计算沉默缺口(segments, 沉默阈值),
  }
}
