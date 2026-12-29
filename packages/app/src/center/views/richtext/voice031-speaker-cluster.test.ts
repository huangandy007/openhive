import { describe, expect, test } from "bun:test"
import {
  对话预设人数,
  审讯默认人数,
  审讯预设人数上限,
  审讯预设人数下限,
  聚类最大有效段数,
  聚类说话人,
  合并说话人,
  拆分说话人,
  解析预设人数,
  type 说话人修正输入,
} from "./voice-speaker-cluster"
import { 合并为轮次, 计算沉默缺口 } from "./voice-turns"
import type {
  SilenceGap,
  SpeakerAssignment,
  SpeakerLabel,
  VoiceSegmentRecord,
  VoiceTurn,
} from "./voice-session-types"

/**
 * 031 说话人聚类与手动合并/拆分纯函数（FR-009 / FR-013 / FR-014 / FR-024）。
 *
 * 确定性余弦平均连接层次聚类；缺失特征/聚类不可用降级不伪造；合并/拆分保持
 * 段与轮次全覆盖无重叠。纯函数，不碰 store / DOM / 网络。
 */

const A = [1, 0, 0, 0] as const
const B = [0, 1, 0, 0] as const
const C = [0, 0, 1, 0] as const
const D = [0, 0, 0, 1] as const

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

function 按段取分配(assignments: readonly SpeakerAssignment[], segmentId: string): SpeakerAssignment {
  const found = assignments.find((a) => a.segmentId === segmentId)
  if (!found) throw new Error(`找不到段 ${segmentId} 的分配`)
  return found
}

type 完整修正输入 = 说话人修正输入 & { readonly silences: readonly SilenceGap[] }

function 由结果构造修正状态(
  segments: readonly VoiceSegmentRecord[],
  speakers: readonly SpeakerLabel[],
  assignments: readonly SpeakerAssignment[],
): 完整修正输入 {
  const turns = 合并为轮次(segments, assignments)
  const silences = 计算沉默缺口(segments)
  return { segments, speakers, turns, silences }
}

function 标记校对(state: 完整修正输入): 完整修正输入 {
  return {
    ...state,
    turns: state.turns.map((turn) => ({
      ...turn,
      correctedText: `校对:${turn.text}`,
      proofreadStatus: "done" as const,
    })),
  }
}

function 断言全覆盖(segments: readonly VoiceSegmentRecord[], turns: readonly VoiceTurn[]): void {
  const sorted = [...segments].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.id < b.id ? -1 : 1))
  expect(turns.map((t) => t.text).join("")).toBe(sorted.map((s) => s.text).join(""))
  for (let i = 1; i < turns.length; i++) {
    expect(turns[i]!.startMs).toBeGreaterThanOrEqual(turns[i - 1]!.endMs)
  }
  // 每个段恰好被一个轮次按时间覆盖，不重不漏
  let turnPos = 0
  for (const seg of sorted) {
    while (turnPos < turns.length && seg.startMs >= turns[turnPos]!.endMs) turnPos++
    expect(turnPos).toBeLessThan(turns.length)
    const turn = turns[turnPos]!
    expect(seg.startMs).toBeGreaterThanOrEqual(turn.startMs)
    expect(seg.endMs).toBeLessThanOrEqual(turn.endMs)
  }
}

describe("预设说话人数解析", () => {
  test("[FR-009][FR-013] dialogue 固定 2；interrogation 默认 3、可配 2–4；dictation 不启用", () => {
    expect(对话预设人数).toBe(2)
    expect(审讯默认人数).toBe(3)
    expect(审讯预设人数下限).toBe(2)
    expect(审讯预设人数上限).toBe(4)

    expect(解析预设人数("dialogue")).toMatchObject({ count: 2, fallback: false })
    expect(解析预设人数("interrogation")).toMatchObject({ count: 3, fallback: false })
    expect(解析预设人数("interrogation", 2)).toMatchObject({ count: 2, fallback: false })
    expect(解析预设人数("interrogation", 3)).toMatchObject({ count: 3, fallback: false })
    expect(解析预设人数("interrogation", 4)).toMatchObject({ count: 4, fallback: false })
    expect(解析预设人数("dictation").count).toBe(0)
    expect(解析预设人数("dictation").notice).toBeTruthy()
  })

  test("[FR-013] 无效配置回退默认并给出标记/提示", () => {
    for (const invalid of [0, 1, 5, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const resolved = 解析预设人数("interrogation", invalid)
      expect(resolved).toMatchObject({ count: 3, fallback: true, requested: invalid })
      expect(resolved.notice).toBeTruthy()
    }
    expect(解析预设人数("interrogation", 1)).toMatchObject({ count: 3, fallback: true })
    expect(解析预设人数("interrogation", 5)).toMatchObject({ count: 3, fallback: true })
    // 双人对话配置非 2 也回退固定 2 并提示
    expect(解析预设人数("dialogue", 3)).toMatchObject({ count: 2, fallback: true })
    expect(解析预设人数("dialogue", 3).notice).toBeTruthy()
  })
})

describe("聚类说话人", () => {
  test("[FR-009] 双人对话 2 人夹具：2 簇、匿名标签、无自动角色、确定性可复现", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "你好", A),
      段("seg-2", 1000, 2000, "收到", B),
      段("seg-3", 2000, 3000, "在吗", A),
      段("seg-4", 3000, 4000, "我说", A),
      段("seg-5", 4000, 5000, "在的", B),
      段("seg-6", 5000, 6000, "好", A),
    ]
    const before = JSON.parse(JSON.stringify(segments))
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.presetSpeakers).toBe(2)
    expect(result.presetFallback).toBe(false)
    expect(result.speakerCount).toBe(2)
    expect(result.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
    ])
    for (const speaker of result.speakers) {
      expect(speaker.role).toBeUndefined()
      expect(speaker.roleLabel).toBeUndefined()
    }
    expect(result.assignments.map((a) => a.segmentId)).toEqual([
      "seg-1", "seg-2", "seg-3", "seg-4", "seg-5", "seg-6",
    ])
    expect(result.assignments.every((a) => a.confidence === "high")).toBe(true)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    for (const id of ["seg-1", "seg-3", "seg-4", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(aId)
    }
    for (const id of ["seg-2", "seg-5"]) {
      expect(按段取分配(result.assignments, id).speakerId).not.toBe(aId)
    }
    // 不改入参
    expect(segments).toEqual(before)
    // 重复调用 + 乱序输入结果一致（确定性）
    expect(聚类说话人(segments, 2)).toEqual(result)
    expect(聚类说话人([...segments].reverse(), 2)).toEqual(result)
  })

  test("[FR-013] 审讯默认 3 人：3 簇匿名标签 说话人1/2/3，无自动实名", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "一", A),
      段("seg-2", 1000, 2000, "二", B),
      段("seg-3", 2000, 3000, "三", C),
      段("seg-4", 3000, 4000, "四", A),
      段("seg-5", 4000, 5000, "五", B),
      段("seg-6", 5000, 6000, "六", C),
      段("seg-7", 6000, 7000, "七", A),
      段("seg-8", 7000, 8000, "八", B),
      段("seg-9", 8000, 9000, "九", C),
    ]
    const result = 聚类说话人(segments, 解析预设人数("interrogation").count)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(3)
    expect(result.speakers.map((s) => s.label)).toEqual(["说话人1", "说话人2", "说话人3"])
    expect(result.speakers.map((s) => s.id)).toEqual(["s1", "s2", "s3"])
    for (const speaker of result.speakers) {
      expect(speaker.role).toBeUndefined()
      expect(speaker.roleLabel).toBeUndefined()
    }
    for (let i = 0; i < 3; i++) {
      const ids = [0, 1, 2].map((j) => `seg-${i + 1 + j * 3}`)
      const speakerIds = new Set(ids.map((id) => 按段取分配(result.assignments, id).speakerId))
      expect(speakerIds.size).toBe(1)
    }
    expect(new Set(result.assignments.map((a) => a.speakerId)).size).toBe(3)
  })

  test("[FR-013] 审讯可配 4 人；配置无效（5）回退默认 3 并带标记/提示", () => {
    const segments4: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "一", A),
      段("seg-2", 1000, 2000, "二", B),
      段("seg-3", 2000, 3000, "三", C),
      段("seg-4", 3000, 4000, "四", D),
      段("seg-5", 4000, 5000, "五", A),
    ]
    const four = 聚类说话人(segments4, 解析预设人数("interrogation", 4).count)
    expect(four.status).toBe("clustered")
    expect(four.speakerCount).toBe(4)
    expect(four.speakers.map((s) => s.label)).toEqual(["说话人1", "说话人2", "说话人3", "说话人4"])
    expect(new Set(four.assignments.map((a) => a.speakerId)).size).toBe(4)

    const fallback = 聚类说话人(segments4, 5)
    expect(fallback.status).toBe("clustered")
    expect(fallback.presetFallback).toBe(true)
    expect(fallback.presetSpeakers).toBe(3)
    expect(fallback.notice).toBeTruthy()
    expect(fallback.speakerCount).toBe(3)
    expect(fallback.assignments).toHaveLength(5)
  })

  test("[FR-024] 全部缺少 embedding → 降级未分离，不伪造标签/归属", () => {
    const segments = [段("seg-1", 0, 1000, "一"), 段("seg-2", 1000, 2000, "二")]
    const result = 聚类说话人(segments, 3)
    expect(result.status).toBe("degraded")
    expect(result.degradedReason).toBe("no_embeddings")
    expect(result.speakerCount).toBe(0)
    expect(result.speakers).toEqual([])
    expect(result.assignments).toEqual([])
    expect(result.notice).toBeTruthy()
    expect(JSON.stringify(result)).not.toContain("说话人1")
  })

  test("[FR-024] 空段 / 全是非法特征 / 段 id 重复 → 降级且无伪造标签", () => {
    const empty = 聚类说话人([], 3)
    expect(empty).toMatchObject({ status: "degraded", degradedReason: "no_segments", speakerCount: 0 })
    expect(empty.speakers).toEqual([])
    expect(empty.assignments).toEqual([])

    const invalidVectors = [
      段("seg-1", 0, 1000, "一", [Number.NaN, 1]),
      段("seg-2", 1000, 2000, "二", []),
      段("seg-3", 2000, 3000, "三", [0, 0, 0]),
    ]
    const invalid = 聚类说话人(invalidVectors, 2)
    expect(invalid).toMatchObject({ status: "degraded", degradedReason: "no_embeddings" })
    expect(invalid.speakers).toEqual([])

    const dup = 聚类说话人([段("seg-1", 0, 1000, "一", A), 段("seg-1", 1000, 2000, "二", B)], 2)
    expect(dup).toMatchObject({ status: "degraded", degradedReason: "invalid_segments" })
    expect(dup.speakers).toEqual([])
    expect(dup.assignments).toEqual([])
  })

  test("[FR-013][FR-024] 长会话 1500 段 × 192 维（5s/段）真实分布：线性规模聚类在宽松时限内完成且确定性", () => {
    const 段数 = 1500
    const 维数 = 192
    const 段们: VoiceSegmentRecord[] = Array.from({ length: 段数 }, (_, 索引) => {
      const 簇 = 索引 % 3
      const 向量 = new Array<number>(维数).fill(0)
      向量[簇 * 8] = 1
      for (let d = 1; d <= 7; d++) 向量[簇 * 8 + d] = ((索引 * 7 + d * 13) % 17) / 100
      向量[24 + ((索引 * 3) % 168)] = 0.05
      return {
        id: `seg-${String(索引 + 1).padStart(4, "0")}`,
        startMs: 索引 * 5000,
        endMs: (索引 + 1) * 5000,
        text: `第${索引 + 1}段`,
        embedding: 向量,
      }
    })
    const 开始 = Date.now()
    const 结果 = 聚类说话人(段们, 3)
    const 耗时 = Date.now() - 开始
    expect(结果.status).toBe("clustered")
    expect(结果.speakerCount).toBe(3)
    expect(结果.assignments).toHaveLength(段数)
    for (let 簇 = 0; 簇 < 3; 簇++) {
      const 归属 = new Set(
        结果.assignments
          .filter((_, 索引) => 索引 % 3 === 簇)
          .map((分配项) => 分配项.speakerId),
      )
      expect(归属.size).toBe(1)
    }
    expect(结果.assignments.every((分配项) => 分配项.confidence === "high")).toBe(true)
    console.log(`[cluster-bench] 1500×192 耗时 ${耗时}ms`)
    expect(耗时).toBeLessThan(30_000)
    // 确定性：重复调用结果完全一致。
    expect(聚类说话人(段们, 3)).toEqual(结果)
  })

  test("[FR-013] 优化后可处理上限内 3000 有效段（不再 O(n³) 退化），簇归属正确且可复现", () => {
    const 段数 = 聚类最大有效段数
    const 段们: VoiceSegmentRecord[] = Array.from({ length: 段数 }, (_, 索引) => ({
      id: `seg-${索引}`,
      startMs: 索引 * 5000,
      endMs: (索引 + 1) * 5000,
      text: `第${索引}段`,
      embedding: 索引 % 2 === 0 ? A : B,
    }))
    const 开始 = Date.now()
    const 结果 = 聚类说话人(段们, 2)
    const 耗时 = Date.now() - 开始
    expect(结果.status).toBe("clustered")
    expect(结果.speakerCount).toBe(2)
    expect(结果.assignments).toHaveLength(段数)
    const 偶 = 结果.assignments[0]?.speakerId
    const 奇 = 结果.assignments[1]?.speakerId
    expect(偶).not.toBe(奇)
    expect(
      结果.assignments.every((分配项, 索引) => 分配项.speakerId === (索引 % 2 === 0 ? 偶 : 奇)),
    ).toBe(true)
    console.log(`[cluster-bench] 3000×4 耗时 ${耗时}ms`)
    expect(耗时).toBeLessThan(30_000)
    expect(聚类说话人(段们, 2)).toEqual(结果)
  })

  test("[FR-024] 有效段过多时确定性降级（有界，不分配 n² 矩阵）", () => {
    expect(聚类最大有效段数).toBeGreaterThan(0)
    const many = Array.from({ length: 聚类最大有效段数 + 1 }, (_, i) =>
      段(`seg-${i}`, i * 1000, i * 1000 + 900, "字", [1, i % 2]),
    )
    const result = 聚类说话人(many, 2)
    expect(result).toMatchObject({ status: "degraded", degradedReason: "too_many_segments" })
    expect(result.speakers).toEqual([])
    expect(result.assignments).toEqual([])
  })

  test("[FR-024] 部分缺 embedding：归到时间最近簇并标低置信，不丢段不伪造新增说话人", () => {
    const segments: VoiceSegmentRecord[] = [
      段("a1", 0, 1000, "甲", A),
      段("a2", 1000, 2000, "乙"),
      段("b1", 2000, 3000, "丙", B),
      段("b2", 3000, 4000, "丁"),
    ]
    const before = JSON.parse(JSON.stringify(segments))
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    expect(result.assignments.map((a) => a.segmentId)).toEqual(["a1", "a2", "b1", "b2"])
    expect(result.assignments.find((a) => a.segmentId === "a2")).toMatchObject({ confidence: "low" })
    expect(result.assignments.find((a) => a.segmentId === "b2")).toMatchObject({ confidence: "low" })
    expect(按段取分配(result.assignments, "a1").confidence).toBe("high")
    expect(按段取分配(result.assignments, "b1").confidence).toBe("high")
    // 时间最近归属
    expect(按段取分配(result.assignments, "a2").speakerId).toBe(按段取分配(result.assignments, "a1").speakerId)
    expect(按段取分配(result.assignments, "b2").speakerId).toBe(按段取分配(result.assignments, "b1").speakerId)
    // 含低置信分配的簇标 low
    for (const speaker of result.speakers) expect(speaker.confidence).toBe("low")
    expect(new Set(result.assignments.map((a) => a.speakerId)).size).toBe(2)
    expect(segments).toEqual(before)
    expect(聚类说话人(segments, 2)).toEqual(result)
  })

  test("[FR-024] 仅 1 个有效 embedding 时聚类为 1 簇，其余缺特征段标低置信且不丢", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "唯一特征", A),
      段("seg-2", 1000, 2000, "无特征"),
    ]
    const result = 聚类说话人(segments, 3)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(1)
    expect(result.speakers).toEqual([{ id: "s1", label: "说话人1", confidence: "low" }])
    expect(result.assignments).toEqual([
      { segmentId: "seg-1", speakerId: "s1", confidence: "high" },
      { segmentId: "seg-2", speakerId: "s1", confidence: "low" },
    ])
  })
})

describe("合并说话人（FR-014 手动修正）", () => {
  function 双人状态() {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲", A),
      段("seg-2", 2000, 3000, "乙", B),
      段("seg-3", 4000, 5000, "丙", A),
    ]
    const cluster = 聚类说话人(segments, 2)
    expect(cluster.status).toBe("clustered")
    const state = 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
    expect(state.turns.map((t) => t.speakerId)).toEqual(["s1", "s2", "s1"])
    return state
  }

  test("[FR-014][FR-010] 合并两个说话人：标签移除、轮次重算合并、段全覆盖无重叠", () => {
    const state = 双人状态()
    const before = JSON.parse(JSON.stringify(state))
    const result = 合并说话人(state, "s2", "s1")
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([{ id: "s1", label: "说话人1", confidence: "high" }])
    expect(result.turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 5000, text: "甲乙丙", confidence: "high" },
    ])
    expect(result.silences).toEqual([])
    断言全覆盖(state.segments, result.turns)
    expect(state).toEqual(before)
  })

  test("[FR-014] 合并低置信与高置信说话人：合并后说话人与轮次均标 low", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲", A),
      段("seg-2", 1000, 2000, "乙"),
      段("seg-3", 2000, 3000, "丙", B),
    ]
    const cluster = 聚类说话人(segments, 2)
    expect(cluster.speakers.find((s) => s.id === "s1")?.confidence).toBe("low")
    expect(cluster.speakers.find((s) => s.id === "s2")?.confidence).toBe("high")
    const state = 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
    expect(state.turns.map((t) => t.confidence)).toEqual(["low", "high"])
    const result = 合并说话人(state, "s2", "s1")
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([{ id: "s1", label: "说话人1", confidence: "low" }])
    expect(result.turns).toHaveLength(1)
    expect(result.turns[0]).toMatchObject({ speakerId: "s1", text: "甲乙丙", confidence: "low" })
  })

  test("[FR-014][FR-010] 合并后：未受影响轮次保留 correctedText/proofreadStatus，受影响轮次重置", () => {
    // A(seg1) / B(seg2, seg4) / C(seg3)；把 A 并入 B：seg1 与 seg2 相邻合并为新轮次（受影响），
    // seg3(C) 与 seg4(B) 轮次边界/说话人/文本不变（未受影响）。
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲", A),
      段("seg-2", 1000, 2000, "乙", B),
      段("seg-3", 2000, 3000, "丙", C),
      段("seg-4", 3000, 4000, "丁", B),
    ]
    const cluster = 聚类说话人(segments, 3)
    expect(cluster.status).toBe("clustered")
    const base = 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
    const state = 标记校对(base)
    const aSpeaker = state.turns[0]!.speakerId
    const bSpeaker = state.turns[1]!.speakerId
    expect(state.turns.map((t) => t.text)).toEqual(["甲", "乙", "丙", "丁"])
    expect(aSpeaker).not.toBe(bSpeaker)

    const result = 合并说话人(state, aSpeaker, bSpeaker)
    expect(result.ok).toBe(true)
    expect(result.speakers.some((s) => s.id === aSpeaker)).toBe(false)
    expect(result.turns.map((t) => ({ speakerId: t.speakerId, text: t.text }))).toEqual([
      { speakerId: bSpeaker, text: "甲乙" },
      { speakerId: state.turns[2]!.speakerId, text: "丙" },
      { speakerId: bSpeaker, text: "丁" },
    ])
    // 受影响轮次（边界/说话人/文本已变）重置校对字段
    const merged = result.turns[0]!
    expect(merged.correctedText).toBeUndefined()
    expect(merged.proofreadStatus).toBeUndefined()
    expect("correctedText" in merged).toBe(false)
    // 未受影响轮次保留校对字段
    expect(result.turns[1]).toMatchObject({ text: "丙", correctedText: "校对:丙", proofreadStatus: "done" })
    expect(result.turns[2]).toMatchObject({ text: "丁", correctedText: "校对:丁", proofreadStatus: "done" })
    // 入参未被修改
    expect(state.turns.map((t) => t.correctedText)).toEqual(["校对:甲", "校对:乙", "校对:丙", "校对:丁"])
  })

  test("[FR-014] 无效引用/非法输入安全拒绝并原样返回（不修改、不丢段）", () => {
    const state = 双人状态()
    const cases = [
      合并说话人(state, "s1", "s1"),
      合并说话人(state, "nope", "s1"),
      合并说话人(state, "s1", "nope"),
    ]
    for (const result of cases) {
      expect(result.ok).toBe(false)
      expect(result.reason).toBeTruthy()
      expect(result.speakers).toBe(state.speakers)
      expect(result.turns).toBe(state.turns)
      expect(result.silences).toBe(state.silences)
    }
    // 状态不一致（轮次引用了不存在的说话人）也拒绝并原样返回
    const broken: 完整修正输入 = {
      ...state,
      turns: state.turns.map((t, i) => (i === 1 ? { ...t, speakerId: "ghost" } : t)),
    }
    const brokenResult = 合并说话人(broken, "s2", "s1")
    expect(brokenResult.ok).toBe(false)
    expect(brokenResult.speakers).toBe(broken.speakers)
    expect(brokenResult.turns).toBe(broken.turns)
    expect(brokenResult.silences).toBe(broken.silences)

    // 轮次时间与段边界不一致也拒绝
    const shifted: 完整修正输入 = {
      ...state,
      turns: state.turns.map((t, i) => (i === 0 ? { ...t, endMs: t.endMs + 500 } : t)),
    }
    expect(合并说话人(shifted, "s2", "s1").ok).toBe(false)
  })
})

describe("拆分说话人（FR-014 手动修正）", () => {
  function 双人状态() {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲", A),
      段("seg-2", 1000, 2000, "乙", B),
      段("seg-3", 2000, 3000, "丙", A),
    ]
    const cluster = 聚类说话人(segments, 2)
    expect(cluster.status).toBe("clustered")
    return 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
  }

  test("[FR-014] 拆分某轮次到新说话人：稳定新 id/标签、原说话人保留、全覆盖", () => {
    const state = 双人状态()
    const before = JSON.parse(JSON.stringify(state))
    expect(state.turns.map((t) => t.id)).toEqual(["t1", "t2", "t3"])
    const result = 拆分说话人(state, "t3")
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
      { id: "s3", label: "说话人3", confidence: "high" },
    ])
    expect(result.turns.map((t) => ({ id: t.id, speakerId: t.speakerId, text: t.text }))).toEqual([
      { id: "t1", speakerId: "s1", text: "甲" },
      { id: "t2", speakerId: "s2", text: "乙" },
      { id: "t3", speakerId: "s3", text: "丙" },
    ])
    断言全覆盖(state.segments, result.turns)
    expect(state).toEqual(before)
  })

  test("[FR-014][FR-013] 拆分时可自定义新标签，但不自动赋予角色", () => {
    const state = 双人状态()
    const result = 拆分说话人(state, "t2", { label: "侦查员甲" })
    expect(result.ok).toBe(true)
    const created = result.speakers.find((s) => s.id === "s3")
    expect(created).toEqual({ id: "s3", label: "侦查员甲", confidence: "high" })
    expect(created?.role).toBeUndefined()
    expect(result.turns.find((t) => t.text === "乙")?.speakerId).toBe("s3")
  })

  test("[FR-014] 移动某轮次到已有说话人：相邻同说话人轮次合并、空说话人移除", () => {
    const state = 双人状态()
    const result = 拆分说话人(state, "t2", { targetSpeakerId: "s1" })
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([{ id: "s1", label: "说话人1", confidence: "high" }])
    expect(result.turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 3000, text: "甲乙丙", confidence: "high" },
    ])
    断言全覆盖(state.segments, result.turns)
  })

  test("[FR-014][FR-010] 拆分后：未受影响轮次保留 correctedText/proofreadStatus，受影响轮次重置", () => {
    const base = 双人状态() // 轮次：t1 s1 甲 / t2 s2 乙 / t3 s1 丙
    const state = 标记校对(base)
    expect(state.turns.map((t) => t.correctedText)).toEqual(["校对:甲", "校对:乙", "校对:丙"])

    // 新建说话人：t2 的说话人改变 → 重置；t1/t3 不变 → 保留
    const toNew = 拆分说话人(state, "t2")
    expect(toNew.ok).toBe(true)
    expect(toNew.turns.map((t) => t.text)).toEqual(["甲", "乙", "丙"])
    expect(toNew.turns[0]).toMatchObject({ speakerId: "s1", correctedText: "校对:甲", proofreadStatus: "done" })
    expect(toNew.turns[1]!.speakerId).toBe("s3")
    expect(toNew.turns[1]!.correctedText).toBeUndefined()
    expect(toNew.turns[1]!.proofreadStatus).toBeUndefined()
    expect("correctedText" in toNew.turns[1]!).toBe(false)
    expect(toNew.turns[2]).toMatchObject({ speakerId: "s1", correctedText: "校对:丙", proofreadStatus: "done" })

    // 移动到已有说话人：三段时间合并成 t1，边界/文本改变 → 全部重置
    const toExisting = 拆分说话人(state, "t2", { targetSpeakerId: "s1" })
    expect(toExisting.ok).toBe(true)
    expect(toExisting.turns).toHaveLength(1)
    expect(toExisting.turns[0]).toMatchObject({ speakerId: "s1", text: "甲乙丙" })
    expect(toExisting.turns[0]!.correctedText).toBeUndefined()
    expect(toExisting.turns[0]!.proofreadStatus).toBeUndefined()
    expect("correctedText" in toExisting.turns[0]!).toBe(false)
    // 入参未被修改
    expect(state.turns.map((t) => t.correctedText)).toEqual(["校对:甲", "校对:乙", "校对:丙"])
  })

  test("[FR-014][FR-024] 拆分低置信轮次：新说话人继承 low，剩余说话人按剩余段重算", () => {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲"),
      段("seg-2", 1000, 2000, "乙", B),
      段("seg-3", 2000, 3000, "丙", A),
    ]
    const assignments: SpeakerAssignment[] = [分配("seg-1", "s1", "low"), 分配("seg-2", "s2"), 分配("seg-3", "s1")]
    const state: 完整修正输入 = {
      segments,
      speakers: [
        { id: "s1", label: "说话人1", confidence: "low" },
        { id: "s2", label: "说话人2", confidence: "high" },
      ],
      turns: 合并为轮次(segments, assignments),
      silences: 计算沉默缺口(segments),
    }
    expect(state.turns[0]).toMatchObject({ id: "t1", speakerId: "s1", confidence: "low" })
    const result = 拆分说话人(state, "t1")
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
      { id: "s3", label: "说话人3", confidence: "low" },
    ])
    expect(result.turns[0]).toMatchObject({ speakerId: "s3", confidence: "low" })
    expect(result.turns.find((t) => t.text === "丙")?.speakerId).toBe("s1")
  })

  test("[FR-014] 无效轮次/目标/标签安全拒绝并原样返回", () => {
    const state = 双人状态()
    const cases = [
      拆分说话人(state, "t99"),
      拆分说话人(state, "t1", { targetSpeakerId: "nope" }),
      拆分说话人(state, "t1", { targetSpeakerId: "s1" }),
      拆分说话人(state, "t1", { label: "   " }),
    ]
    for (const result of cases) {
      expect(result.ok).toBe(false)
      expect(result.reason).toBeTruthy()
      expect(result.speakers).toBe(state.speakers)
      expect(result.turns).toBe(state.turns)
      expect(result.silences).toBe(state.silences)
    }
  })

  /** 同说话人连续两段合并成一个轮次（混合说话人场景），后接另一说话人的轮次与沉默。 */
  function 混合状态(): 完整修正输入 {
    const segments: VoiceSegmentRecord[] = [
      段("seg-1", 0, 1000, "甲一", A),
      段("seg-2", 1000, 2000, "甲二", A),
      段("seg-3", 14000, 15000, "乙一", B),
    ]
    const assignments: SpeakerAssignment[] = [
      分配("seg-1", "s1"),
      分配("seg-2", "s1"),
      分配("seg-3", "s2", "low"),
    ]
    const state: 完整修正输入 = {
      segments,
      speakers: [
        { id: "s1", label: "说话人1", confidence: "high" },
        { id: "s2", label: "说话人2", confidence: "low" },
      ],
      turns: 合并为轮次(segments, assignments),
      silences: 计算沉默缺口(segments),
    }
    return 标记校对(state)
  }

  test("[FR-014] 混合轮次按时间边界拆分（fromMs）：仅后段移到新说话人，两轮次文本/时间正确、无丢段、校对重置规则保留", () => {
    const state = 混合状态()
    const before = JSON.parse(JSON.stringify(state))
    expect(state.turns.map((t) => [t.id, t.speakerId, t.startMs, t.endMs, t.text])).toEqual([
      ["t1", "s1", 0, 2000, "甲一甲二"],
      ["t2", "s2", 14000, 15000, "乙一"],
    ])
    const result = 拆分说话人(state, "t1", { fromMs: 1000 })
    expect(result.ok).toBe(true)
    expect(result.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "low" },
      { id: "s3", label: "说话人3", confidence: "high" },
    ])
    expect(
      result.turns.map((t) => [t.speakerId, t.startMs, t.endMs, t.text, t.correctedText]),
    ).toEqual([
      ["s1", 0, 1000, "甲一", undefined],
      ["s3", 1000, 2000, "甲二", undefined],
      ["s2", 14000, 15000, "乙一", "校对:乙一"],
    ])
    expect(result.silences).toEqual([{ startMs: 2000, endMs: 14000 }])
    断言全覆盖(state.segments, result.turns)
    expect(state).toEqual(before)
  })

  test("[FR-014] 混合轮次按 segmentIds 拆分：等价于边界拆分，可移到已有说话人且不新建说话人", () => {
    const state = 混合状态()
    const byIds = 拆分说话人(state, "t1", { segmentIds: ["seg-2"] })
    expect(byIds.ok).toBe(true)
    expect(byIds.turns.map((t) => [t.speakerId, t.startMs, t.endMs, t.text])).toEqual([
      ["s1", 0, 1000, "甲一"],
      ["s3", 1000, 2000, "甲二"],
      ["s2", 14000, 15000, "乙一"],
    ])
    断言全覆盖(state.segments, byIds.turns)

    const toExisting = 拆分说话人(state, "t1", {
      segmentIds: ["seg-2"],
      targetSpeakerId: "s2",
    })
    expect(toExisting.ok).toBe(true)
    expect(toExisting.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "low" },
    ])
    expect(toExisting.turns.map((t) => [t.speakerId, t.startMs, t.endMs, t.text])).toEqual([
      ["s1", 0, 1000, "甲一"],
      ["s2", 1000, 2000, "甲二"],
      ["s2", 14000, 15000, "乙一"],
    ])
    断言全覆盖(state.segments, toExisting.turns)
  })

  test("[FR-014] 非法分段拆分（空/重复/不存在/跨轮次/全选/位置无效/冲突）安全拒绝并原样返回", () => {
    const state = 混合状态()
    const cases = [
      拆分说话人(state, "t1", { segmentIds: [] }),
      拆分说话人(state, "t1", { segmentIds: ["seg-2", "seg-2"] }),
      拆分说话人(state, "t1", { segmentIds: ["seg-9"] }),
      拆分说话人(state, "t1", { segmentIds: ["seg-3"] }),
      拆分说话人(state, "t1", { segmentIds: ["seg-1", "seg-2"] }),
      拆分说话人(state, "t1", { fromMs: 0 }),
      拆分说话人(state, "t1", { fromMs: 1500 }),
      拆分说话人(state, "t1", { fromMs: Number.NaN }),
      拆分说话人(state, "t1", { fromMs: 1000, segmentIds: ["seg-2"] }),
      拆分说话人(state, "t1", { segmentIds: ["seg-2"], targetSpeakerId: "s1" }),
    ]
    for (const result of cases) {
      expect(result.ok).toBe(false)
      expect(result.reason).toBeTruthy()
      expect(result.speakers).toBe(state.speakers)
      expect(result.turns).toBe(state.turns)
      expect(result.silences).toBe(state.silences)
    }
  })
})


describe("2026-12-28 噪声段 / 混合段 / 段内文本拆分", () => {
  // 6 维合成夹具复现本次刘承录音的真实相似度结构：
  // A 簇 {seg-1, seg-4} 组内 0.646；B 簇 {seg-2,3,5,6} 组内 0.93-0.97；
  // A↔B 0.55；噪声段 seg-7 为独立正交方向。
  const A1 = [1, 0, 0, 0, 0, 0] as const
  const A4 = [0.646, 0.7634, 0, 0, 0, 0] as const
  const B2 = [0.5511, 0.2556, 0.7743, 0.1771, 0, 0] as const
  const B3 = [0.5499, 0.255, 0.7726, -0.1178, 0.1473, 0] as const
  const B5 = [0.5478, 0.254, 0.7697, 0.0489, -0.1761, 0.0978] as const
  const B6 = [0.5493, 0.2547, 0.7717, -0.1471, -0.049, -0.1177] as const
  const NOISE = [0, 0, 0, 0, 0, 1] as const

  function 本次夹具(): VoiceSegmentRecord[] {
    return [
      { id: "seg-1", startMs: 0, endMs: 5880, text: "那个唉唉那个哪里又发生了火灾啊？", embedding: A1, rmsDbfs: -22.4 },
      { id: "seg-2", startMs: 5880, endMs: 9180, text: "呃，沙市沙市1个民房集火。", embedding: B2, rmsDbfs: -23.0 },
      { id: "seg-3", startMs: 9204, endMs: 20964, text: "没问题吧，没有人员被困。", embedding: B3, rmsDbfs: -24.6 },
      { id: "seg-4", startMs: 21094, endMs: 23494, text: "什么原因？起火的？", embedding: A4, rmsDbfs: -24.1 },
      { id: "seg-5", startMs: 23494, endMs: 43894, text: "原因暂时还搞不明清。", embedding: B5, rmsDbfs: -26.1 },
      { id: "seg-6", startMs: 44250, endMs: 55680, text: "火势是减小了。", embedding: B6, rmsDbfs: -25.9 },
      { id: "seg-7", startMs: 56532, endMs: 57942, text: "啊。", embedding: NOISE, rmsDbfs: -65.1 },
    ]
  }

  test("[FR-024] 低能量噪声段不参与聚类：两个主簇正确，噪声段低置信归最近簇、不成为第二说话人", () => {
    const segments = 本次夹具()
    const before = JSON.parse(JSON.stringify(segments))
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    expect(result.speakers).toHaveLength(2)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    expect(按段取分配(result.assignments, "seg-4").speakerId).toBe(aId)
    const bId = 按段取分配(result.assignments, "seg-2").speakerId
    expect(bId).not.toBe(aId)
    for (const id of ["seg-3", "seg-5", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(bId)
    }
    // 噪声段：低置信、归到时间最近的簇（seg-6 所在 B），不额外造出说话人。
    expect(["seg-1", "seg-2", "seg-3", "seg-4", "seg-5", "seg-6", "seg-7"].every((id) =>
      result.assignments.some((a) => a.segmentId === id),
    )).toBe(true)
    expect(按段取分配(result.assignments, "seg-7")).toMatchObject({ speakerId: bId, confidence: "low" })
    // 含低置信分配的簇标 low
    expect(result.speakers.find((s) => s.id === bId)?.confidence).toBe("low")
    expect(segments).toEqual(before)
  })

  test("[FR-024] 空文本噪声段不抢第二说话人簇（今天 08:12 会话 seg-8 形态）", () => {
    const base = 本次夹具().filter((seg) => seg.id !== "seg-7")
    const 空段: VoiceSegmentRecord = {
      id: "seg-empty",
      startMs: 56200,
      endMs: 58200,
      text: "",
      embedding: NOISE,
      rmsDbfs: -36.3,
    }
    const result = 聚类说话人([...base, 空段], 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    expect(按段取分配(result.assignments, "seg-4").speakerId).toBe(aId)
    const bId = 按段取分配(result.assignments, "seg-2").speakerId
    expect(bId).not.toBe(aId)
    for (const id of ["seg-3", "seg-5", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(bId)
    }
    expect(按段取分配(result.assignments, "seg-empty").confidence).toBe("low")
    expect(new Set(result.assignments.map((a) => a.speakerId)).size).toBe(2)
  })

  test("[FR-024] 过短段（<800ms，哪怕电平不算低）不参与聚类核心，低置信归最近簇", () => {
    const base = 本次夹具().filter((seg) => seg.id !== "seg-7")
    const 短段: VoiceSegmentRecord = {
      id: "seg-short",
      startMs: 58000,
      endMs: 58390,
      text: "啊。",
      embedding: NOISE,
      rmsDbfs: -38.2,
    }
    const result = 聚类说话人([...base, 短段], 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    expect(按段取分配(result.assignments, "seg-4").speakerId).toBe(aId)
    const bId = 按段取分配(result.assignments, "seg-2").speakerId
    expect(bId).not.toBe(aId)
    for (const id of ["seg-3", "seg-5", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(bId)
    }
    expect(按段取分配(result.assignments, "seg-short").confidence).toBe("low")
    expect(new Set(result.assignments.map((a) => a.speakerId)).size).toBe(2)
  })

  test("[FR-024] 纯语气词段不参与聚类核心，但有有效 embedding 时按相似度归属（不再按时间最近）", () => {
    const base = 本次夹具().filter((seg) => seg.id !== "seg-7")
    const 纯语气: VoiceSegmentRecord = {
      id: "seg-filler",
      startMs: 56000,
      endMs: 58640,
      text: "啊哎哎。",
      embedding: A1,
      rmsDbfs: -18,
    }
    const result = 聚类说话人([...base, 纯语气], 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    expect(按段取分配(result.assignments, "seg-4").speakerId).toBe(aId)
    const bId = 按段取分配(result.assignments, "seg-2").speakerId
    expect(bId).not.toBe(aId)
    for (const id of ["seg-3", "seg-5", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(bId)
    }
    // 不进入核心质心，但 embedding 指向 A 簇：按相似度归属 A，低置信（不再因时间紧邻 B 误归）
    expect(按段取分配(result.assignments, "seg-filler")).toMatchObject({ speakerId: aId, confidence: "low" })
  })

  test("[FR-024] speakerStability 低于阈值的疑似混合段不污染两个主簇，低置信归属", () => {
    const base = 本次夹具().filter((seg) => seg.id !== "seg-7")
    const mixed: VoiceSegmentRecord = {
      id: "seg-mixed",
      startMs: 56000,
      endMs: 59000,
      text: "哦，好的。火现在还没灭。",
      embedding: A1,
      rmsDbfs: -25,
      speakerStability: 0.2,
    }
    const result = 聚类说话人([...base, mixed], 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "seg-1").speakerId
    const bId = 按段取分配(result.assignments, "seg-2").speakerId
    expect(按段取分配(result.assignments, "seg-4").speakerId).toBe(aId)
    for (const id of ["seg-3", "seg-5", "seg-6"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(bId)
    }
    // 混合段虽向量接近 A1，但不参与聚类质心/规模统计
    expect(按段取分配(result.assignments, "seg-mixed").confidence).toBe("low")
  })

  test("[FR-014] 单段混合轮次按 textOffset 在段内拆分：切分文本/估算时间/新建说话人/全覆盖", () => {
    const text = "问候一下。对方向我说明情况。"
    const segments: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 4000, text, embedding: A1, rmsDbfs: -25 },
      { id: "seg-2", startMs: 4000, endMs: 5000, text: "好的", embedding: B2, rmsDbfs: -25 },
    ]
    const cluster = 聚类说话人(segments, 2)
    expect(cluster.status).toBe("clustered")
    // 单段轮次包含两人对话文本：按段内文本偏移拆成两半
    const base = 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
    const turn = base.turns.find((t) => t.text === text)!
    const offset = text.indexOf("对方") // 左："问候一下。"（5 字），右："对方向我说明情况。"
    const result = 拆分说话人(base, turn.id, { textOffset: offset, label: "对话方" })
    expect(result.ok).toBe(true)
    expect(result.segments).toHaveLength(3)
    const left = result.segments.find((seg) => seg.id === "seg-1")!
    expect(left.text).toBe("问候一下。")
    expect(left.endMs).toBeLessThan(4000)
    expect(left.endMs).toBeGreaterThan(0)
    const right = result.segments.find((seg) => seg.text === "对方向我说明情况。")!
    expect(right.startMs).toBe(left.endMs)
    expect(right.endMs).toBe(4000)
    expect(right.id).not.toBe("seg-1")
    expect(result.turns.map((t) => t.text).join("")).toBe(text + "好的")
    expect(result.turns[0]?.speakerId).toBe(turn.speakerId)
    expect(result.turns[1]?.speakerId).not.toBe(turn.speakerId)
    expect(result.turns[1]?.speakerId).not.toBe("seg-2".length ? result.turns[2]?.speakerId : "")
    expect(result.speakers.some((s) => s.label === "对话方")).toBe(true)
    // 全覆盖、无重叠
    for (let i = 1; i < result.turns.length; i++) {
      expect(result.turns[i]!.startMs).toBeGreaterThanOrEqual(result.turns[i - 1]!.endMs)
    }
  })

  test("[FR-014] textOffset 非法（越界/非整数/与其它拆分选项互斥）安全拒绝并保持原状态", () => {
    const segments: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 4000, text: "甲乙丙丁", embedding: A1, rmsDbfs: -25 },
      { id: "seg-2", startMs: 4000, endMs: 5000, text: "戊", embedding: B2, rmsDbfs: -25 },
    ]
    const cluster = 聚类说话人(segments, 2)
    const state = 由结果构造修正状态(segments, cluster.speakers, cluster.assignments)
    const turn = state.turns[0]!
    for (const bad of [
      { textOffset: 0 },
      { textOffset: 4 },
      { textOffset: 5 },
      { textOffset: -1 },
      { textOffset: 1.5 },
      { textOffset: Number.NaN },
      { textOffset: 2, fromMs: 2000 },
      { textOffset: 2, segmentIds: ["seg-1"] },
    ]) {
      const result = 拆分说话人(state, turn.id, bad)
      expect(result.ok).toBe(false)
      expect(result.segments).toBe(state.segments)
      expect(result.turns).toBe(state.turns)
    }
  })
})


describe("2026-12-29 pyannote 借鉴：会话中心化 / 低置信相似度归属 / 短段核心", () => {
  test("[FR-009] 会话均值中心化：强共模噪声下仍按说话人分组（原始余弦平均连接会把 B 混入 A）", () => {
    // 7 个 6 维合成 embedding：4 个 A（前 4 行）与 3 个 B（后 3 行），带很强共模分量，
    // 原始余弦下 A/B 差异小且平均连接把第 5 段（B）并入 A；减去会话均值后按方向清晰分开。
    const 共模A1 = [0.573, 0.508, 0.459, 0.45, 0.005, 0.001] as const
    const 共模A2 = [0.567, 0.491, 0.474, 0.461, -0.003, -0.019] as const
    const 共模A3 = [0.532, 0.493, 0.482, 0.491, -0.019, -0.013] as const
    const 共模A4 = [0.553, 0.473, 0.494, 0.475, 0.007, 0.007] as const
    const 共模B1 = [0.511, 0.525, 0.49, 0.471, -0.0, -0.027] as const
    const 共模B2 = [0.468, 0.571, 0.475, 0.478, -0.006, 0.022] as const
    const 共模B3 = [0.501, 0.541, 0.488, 0.462, -0.065, -0.011] as const
    const segments: VoiceSegmentRecord[] = [
      段("a1", 0, 1000, "甲", 共模A1),
      段("b1", 1000, 2000, "乙", 共模B1),
      段("a2", 2000, 3000, "丙", 共模A2),
      段("b2", 3000, 4000, "丁", 共模B2),
      段("a3", 4000, 5000, "戊", 共模A3),
      段("b3", 5000, 6000, "己", 共模B3),
      段("a4", 6000, 7000, "庚", 共模A4),
    ]
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const a1 = 按段取分配(result.assignments, "a1").speakerId
    for (const id of ["a2", "a3", "a4"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(a1)
    }
    const b1 = 按段取分配(result.assignments, "b1").speakerId
    expect(b1).not.toBe(a1)
    for (const id of ["b2", "b3"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(b1)
    }
  })

  test("[FR-024] 短接话（<最小聚类核心时长但有效 embedding）按中心化相似度归属，不按时间最近误归前一说话人", () => {
    const X = [1, 0, 0, 0] as const
    const Y = [0, 1, 0, 0] as const
    const segments: VoiceSegmentRecord[] = [
      段("a1", 0, 5000, "甲说", X),
      { id: "short-b", startMs: 6000, endMs: 6300, text: "好的", embedding: Y, rmsDbfs: -25 },
      段("a2", 20000, 25000, "甲又说", X),
      段("b1", 30000, 35000, "乙说", Y),
      段("b2", 36000, 41000, "乙又说", Y),
    ]
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "a1").speakerId
    const bId = 按段取分配(result.assignments, "b1").speakerId
    expect(aId).not.toBe(bId)
    expect(按段取分配(result.assignments, "a2").speakerId).toBe(aId)
    expect(按段取分配(result.assignments, "b2").speakerId).toBe(bId)
    // 时间上 short-b 紧邻 a1/a2（间隔 1s），但 embedding 指向 B：必须归 B、低置信
    expect(按段取分配(result.assignments, "short-b")).toMatchObject({ speakerId: bId, confidence: "low" })
  })

  test("[FR-024] 600ms 短句参与聚类核心（不再被 800ms 切掉），单独说话人可成簇但标低置信", () => {
    const X = [1, 0, 0, 0] as const
    const Y = [0, 1, 0, 0] as const
    const segments: VoiceSegmentRecord[] = [
      段("a1", 0, 4000, "甲一", X),
      段("a2", 4000, 8000, "甲二", X),
      段("a3", 8000, 12000, "甲三", X),
      { id: "b-short", startMs: 13000, endMs: 13600, text: "好的", embedding: Y, rmsDbfs: -25 },
    ]
    const result = 聚类说话人(segments, 2)
    expect(result.status).toBe("clustered")
    expect(result.speakerCount).toBe(2)
    const aId = 按段取分配(result.assignments, "a1").speakerId
    for (const id of ["a2", "a3"]) {
      expect(按段取分配(result.assignments, id).speakerId).toBe(aId)
      expect(按段取分配(result.assignments, id).confidence).toBe("high")
    }
    const b = 按段取分配(result.assignments, "b-short")
    expect(b.speakerId).not.toBe(aId)
    expect(b.confidence).toBe("low")
    expect(result.speakers.find((s) => s.id === b.speakerId)?.confidence).toBe("low")
    expect(result.speakers.find((s) => s.id === aId)?.confidence).toBe("high")
  })
})
