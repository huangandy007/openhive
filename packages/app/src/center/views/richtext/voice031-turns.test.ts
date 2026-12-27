import { describe, expect, test } from "bun:test"
import {
  SILENCE_GAP_MIN_MS,
  合并为轮次,
  构建轮次,
  计算沉默缺口,
} from "./voice-turns"
import type { SpeakerAssignment, VoiceSegmentRecord } from "./voice-session-types"

/**
 * 031 说话人轮次与沉默缺口纯函数（FR-009 / FR-018 / FR-024）。
 *
 * 只做「段 → 轮次/沉默」的确定性重组，不碰 store / DOM / 网络，不伪造任何文本。
 */

function 段(
  id: string,
  startMs: number,
  endMs: number,
  text: string,
  embedding?: readonly number[],
): VoiceSegmentRecord {
  return embedding === undefined ? { id, startMs, endMs, text } : { id, startMs, endMs, text, embedding }
}

function 分配(
  segmentId: string,
  speakerId: string,
  confidence: "high" | "low" = "high",
): SpeakerAssignment {
  return { segmentId, speakerId, confidence }
}

describe("沉默缺口常量", () => {
  test("[FR-018] SILENCE_GAP_MIN_MS 固定为 10_000ms", () => {
    expect(SILENCE_GAP_MIN_MS).toBe(10_000)
  })
})

describe("合并为轮次", () => {
  test("[FR-009] 同一说话人连续段合并为同一轮次，跨说话人强制拆分", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "你好"),
      段("seg-2", 1000, 2000, "我是"),
      段("seg-3", 2500, 3000, "嗯"),
      段("seg-4", 4000, 5000, "再见"),
    ]
    const assignments: SpeakerAssignment[] = [
      分配("seg-1", "s1"),
      分配("seg-2", "s1"),
      分配("seg-3", "s2"),
      分配("seg-4", "s1"),
    ]
    const turns = 合并为轮次(segments, assignments)
    expect(turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 2000, text: "你好我是", confidence: "high" },
      { id: "t2", speakerId: "s2", startMs: 2500, endMs: 3000, text: "嗯", confidence: "high" },
      { id: "t3", speakerId: "s1", startMs: 4000, endMs: 5000, text: "再见", confidence: "high" },
    ])
  })

  test("[FR-009] startMs=min / endMs=max，所有段全覆盖且轮次不重叠", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲"),
      段("seg-2", 800, 1500, "乙"),
      段("seg-3", 1500, 2000, "丙"),
      段("seg-4", 3000, 3500, "丁"),
    ]
    const assignments: SpeakerAssignment[] = [
      分配("seg-1", "s1"),
      分配("seg-2", "s1"),
      分配("seg-3", "s2"),
      分配("seg-4", "s2"),
    ]
    const turns = 合并为轮次(segments, assignments)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({ speakerId: "s1", startMs: 0, endMs: 1500, text: "甲乙" })
    expect(turns[1]).toMatchObject({ speakerId: "s2", startMs: 1500, endMs: 3500, text: "丙丁" })
    for (let i = 1; i < turns.length; i++) {
      expect(turns[i]!.startMs).toBeGreaterThanOrEqual(turns[i - 1]!.endMs)
    }
    expect(turns.map((t) => t.text).join("")).toBe(segments.map((s) => s.text).join(""))
  })

  test("[FR-009] 输入乱序时按时间排序重建，且不修改入参", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-3", 2000, 3000, "后"),
      段("seg-1", 0, 1000, "前"),
      段("seg-2", 1000, 2000, "中"),
    ]
    const assignments: SpeakerAssignment[] = [
      分配("seg-3", "s1"),
      分配("seg-1", "s1"),
      分配("seg-2", "s1"),
    ]
    const segmentsBefore = JSON.parse(JSON.stringify(segments))
    const assignmentsBefore = JSON.parse(JSON.stringify(assignments))
    const turns = 合并为轮次(segments, assignments)
    expect(turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 3000, text: "前中后", confidence: "high" },
    ])
    expect(segments).toEqual(segmentsBefore)
    expect(assignments).toEqual(assignmentsBefore)
    expect(segments.map((s) => s.id)).toEqual(["seg-3", "seg-1", "seg-2"])
  })

  test("[FR-009][FR-018] 同说话人短间隔仍合并；间隔达到 SILENCE_GAP_MIN_MS 时拆分轮次", () => {
    const segments = [
      段("a", 0, 1000, "甲"),
      段("b", 10_999, 11_000, "乙"), // gap 9999 < 10000 ⇒ 合并
      段("c", 21_000, 22_000, "丙"), // gap 10000 ⇒ 拆分
      段("d", 22_000, 23_000, "丁"), // 相邻 ⇒ 合并
    ]
    const assignments = ["a", "b", "c", "d"].map((id) => 分配(id, "s1"))
    const turns = 合并为轮次(segments, assignments)
    expect(turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 11_000, text: "甲乙", confidence: "high" },
      { id: "t2", speakerId: "s1", startMs: 21_000, endMs: 23_000, text: "丙丁", confidence: "high" },
    ])
  })

  test("[FR-009] 空段与单段边界", () => {
    expect(合并为轮次([], [])).toEqual([])
    const segments = [段("seg-1", 0, 1200, "单段")]
    expect(合并为轮次(segments, [分配("seg-1", "s1")])).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 1200, text: "单段", confidence: "high" },
    ])
  })

  test("[FR-024] 缺 embedding 的段低置信分配传播到轮次", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "无特征"),
      段("seg-2", 1000, 2000, "有特征", [1, 0, 0]),
    ]
    const turns = 合并为轮次(segments, [分配("seg-1", "s1", "low"), 分配("seg-2", "s1", "high")])
    expect(turns).toHaveLength(1)
    expect(turns[0]!.confidence).toBe("low")

    const allHigh = 合并为轮次(
      [段("seg-1", 0, 1000, "一"), 段("seg-2", 1000, 2000, "二")],
      [分配("seg-1", "s1", "high"), 分配("seg-2", "s1", "high")],
    )
    expect(allHigh[0]!.confidence).toBe("high")
  })

  test("[FR-009] 非法分配 fail-closed：缺分配、重复段 id、引用不存在均抛错", () => {
    const segments = [段("seg-1", 0, 1000, "一"), 段("seg-2", 1000, 2000, "二")]
    expect(() => 合并为轮次(segments, [分配("seg-1", "s1")])).toThrow()
    expect(() =>
      合并为轮次(segments, [分配("seg-1", "s1"), 分配("seg-1", "s1"), 分配("seg-2", "s1")]),
    ).toThrow()
    expect(() =>
      合并为轮次(segments, [分配("seg-1", "s1"), 分配("seg-2", "s1"), 分配("seg-x", "s1")]),
    ).toThrow()
    expect(() =>
      合并为轮次([段("seg-1", 0, 1000, "一"), 段("seg-1", 1000, 2000, "二")], [分配("seg-1", "s1")]),
    ).toThrow()
  })
})

describe("计算沉默缺口", () => {
  test("[FR-018] 缺口 >= 10_000ms 才记录，边界 10_000 含、9_999 不含", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "一"),
      段("seg-2", 10_999, 11_000, "二"), // gap 9999 → 不记
      段("seg-3", 21_000, 22_000, "三"), // gap 10_000 → 记
      段("seg-4", 32_001, 33_000, "四"), // gap 10_001 → 记
    ]
    const silences = 计算沉默缺口(segments)
    expect(silences).toEqual([
      { startMs: 11_000, endMs: 21_000 },
      { startMs: 22_000, endMs: 32_001 },
    ])
  })

  test("[FR-018] 沉默缺口只含时间，不生成任何文本或问答字段", () => {
    const silences = 计算沉默缺口([段("a", 0, 1000, "说了"), 段("b", 20_000, 21_000, "又说")])
    expect(silences).toEqual([{ startMs: 1000, endMs: 20_000 }])
    const gap = silences[0]!
    expect(Object.keys(gap).sort()).toEqual(["endMs", "startMs"])
    expect("text" in gap).toBe(false)
    expect("question" in gap).toBe(false)
    expect("answer" in gap).toBe(false)
    expect(JSON.stringify(gap)).not.toContain("沉默")
  })

  test("[FR-018] 空/单段无缺口；支持轮次输入；重叠区间不产生负缺口", () => {
    expect(计算沉默缺口([])).toEqual([])
    expect(计算沉默缺口([段("a", 0, 1000, "一")])).toEqual([])
    // 轮次（有 id 也可）同样适用
    const turns = 合并为轮次(
      [段("a", 0, 1000, "问"), 段("b", 12_000, 13_000, "答")],
      [分配("a", "s1"), 分配("b", "s2")],
    )
    expect(计算沉默缺口(turns)).toEqual([{ startMs: 1000, endMs: 12_000 }])
    // 区间相互重叠：以当前最大结束时间为前缀
    expect(
      计算沉默缺口([
        { startMs: 0, endMs: 5000 },
        { startMs: 2000, endMs: 4000 },
        { startMs: 20_000, endMs: 21_000 },
      ]),
    ).toEqual([{ startMs: 5000, endMs: 20_000 }])
  })

  test("[FR-018] 阈值可配置", () => {
    const items = [{ startMs: 0, endMs: 1000 }, { startMs: 6000, endMs: 7000 }]
    expect(计算沉默缺口(items, 5000)).toEqual([{ startMs: 1000, endMs: 6000 }])
    expect(计算沉默缺口(items, 5001)).toEqual([])
  })

  test("[FR-018] 非正缺口不记录；负/NaN 阈值回退默认 10_000ms", () => {
    // 相接/重叠区间 gap <= 0：即使阈值 0 也不产生零长度或负缺口
    expect(
      计算沉默缺口(
        [
          { startMs: 0, endMs: 5000 },
          { startMs: 5000, endMs: 6000 },
          { startMs: 1000, endMs: 2000 },
        ],
        0,
      ),
    ).toEqual([])
    // 阈值 0 时正缺口仍记录
    expect(计算沉默缺口([{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 3000 }], 0)).toEqual([
      { startMs: 1000, endMs: 2000 },
    ])
    // 负阈值 / NaN 阈值回退默认 10_000ms
    const shortGap = [{ startMs: 0, endMs: 1000 }, { startMs: 6000, endMs: 7000 }]
    expect(计算沉默缺口(shortGap, -1)).toEqual([])
    expect(计算沉默缺口(shortGap, Number.NaN)).toEqual([])
    const longGap = [{ startMs: 0, endMs: 1000 }, { startMs: 12_000, endMs: 13_000 }]
    expect(计算沉默缺口(longGap, Number.NaN)).toEqual([{ startMs: 1000, endMs: 12_000 }])
  })
})

describe("构建轮次（轮次 + 沉默）", () => {
  test("[FR-018] 同说话人跨长沉默拆分为两轮次，沉默仅时间不编造文字且时间线顺序正确", () => {
    const segments = [段("a", 0, 1000, "前"), 段("b", 16_000, 17_000, "后")]
    const result = 构建轮次(segments, [分配("a", "s1"), 分配("b", "s1")])
    expect(result.turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "前", confidence: "high" },
      { id: "t2", speakerId: "s1", startMs: 16_000, endMs: 17_000, text: "后", confidence: "high" },
    ])
    expect(result.silences).toEqual([{ startMs: 1000, endMs: 16_000 }])
    // 不伪造沉默文字：轮次文本严格等于来源段文本拼接；轮次不跨沉默区间。
    expect(result.turns.map((t) => t.text).join("")).toBe(segments.map((s) => s.text).join(""))
    expect(result.turns[0]!.endMs).toBeLessThanOrEqual(result.silences[0]!.startMs)
    expect(result.turns[1]!.startMs).toBeGreaterThanOrEqual(result.silences[0]!.endMs)
  })

  test("[FR-018] 跨说话人长沉默：不因沉默多出轮次或文字", () => {
    const segments = [段("a", 0, 1000, "问"), 段("b", 15_000, 16_000, "答")]
    const result = 构建轮次(segments, [分配("a", "s1"), 分配("b", "s2")])
    expect(result.turns).toHaveLength(2)
    expect(result.turns.map((t) => t.text)).toEqual(["问", "答"])
    expect(result.silences).toEqual([{ startMs: 1000, endMs: 15_000 }])
  })

  test("[FR-018] 空段无轮次无沉默；不改入参", () => {
    const segments: VoiceSegmentRecord[] = []
    const assignments: SpeakerAssignment[] = []
    expect(构建轮次(segments, assignments)).toEqual({ turns: [], silences: [] })

    const segs = [段("a", 0, 1000, "一"), 段("b", 12_000, 13_000, "二")]
    const assigns = [分配("a", "s1"), 分配("b", "s1")]
    const before = JSON.parse(JSON.stringify({ segs, assigns }))
    构建轮次(segs, assigns)
    expect({ segs, assigns }).toEqual(before)
  })
})
