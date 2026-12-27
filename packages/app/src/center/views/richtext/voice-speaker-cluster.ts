/**
 * 031 说话人聚类与手动合并/拆分（data-model §5.2 · FR-009 / FR-013 / FR-014 / FR-024）。
 *
 * - 确定性余弦平均连接层次聚类（最近邻链，O(n²) 内存上限由 `聚类最大有效段数` 兜底）；
 * - dialogue 固定 2 人；interrogation 默认 3 人、可配 2–4；无效配置回退默认并给出标记/提示；
 * - 缺 embedding / 非法 feature 的段标低置信并归到时间最近簇；全缺或不可聚类 → 降级未分离，
 *   不伪造说话人标签或归属；
 * - 合并/拆分说话人纯函数：引用必须存在，输出保持段/轮次全覆盖且无重叠，非法输入原样返回。
 *
 * 纯函数，不修改入参，不碰 store / DOM / 网络。
 */

import type {
  PresetSpeakersResolution,
  SegmentId,
  SilenceGap,
  SpeakerAssignment,
  SpeakerClusterDegradeReason,
  SpeakerClusterResult,
  SpeakerLabel,
  SpeakerLabelId,
  TurnId,
  VoiceMode,
  VoiceSegmentRecord,
  VoiceTurn,
} from "./voice-session-types"
import { 合并为轮次, 计算沉默缺口 } from "./voice-turns"

export const 对话预设人数 = 2
export const 审讯默认人数 = 3
export const 审讯预设人数下限 = 2
export const 审讯预设人数上限 = 4
/** 段到簇质心余弦低于此值（或缺失特征）标低置信。 */
export const 聚类低置信阈值 = 0.5
/** 单次聚类最多处理的有效 embedding 段数，超出确定性降级，避免 n² 矩阵 OOM。 */
export const 聚类最大有效段数 = 3000

export interface 说话人修正输入 {
  readonly segments: readonly VoiceSegmentRecord[]
  readonly speakers: readonly SpeakerLabel[]
  readonly turns: readonly VoiceTurn[]
  readonly silences?: readonly SilenceGap[]
}

export interface 说话人修正结果 {
  readonly ok: boolean
  readonly reason?: string
  readonly speakers: readonly SpeakerLabel[]
  readonly turns: readonly VoiceTurn[]
  readonly silences: readonly SilenceGap[]
}

export interface 拆分说话人选项 {
  /** 指定已有目标说话人（移动轮次到已有说话人）；缺省则新建说话人。 */
  readonly targetSpeakerId?: SpeakerLabelId
  /** 新建说话人时的展示标签；缺省 `说话人N`。 */
  readonly label?: string
}

/** 解析模式对应的预设聚类人数：dialogue 固定 2；interrogation 默认 3、可配 2–4。 */
export function 解析预设人数(mode: VoiceMode, configured?: number): PresetSpeakersResolution {
  if (mode === "dictation") {
    return { count: 0, fallback: false, notice: "单人口述不启用说话人分离" }
  }
  if (mode === "dialogue") {
    if (configured === undefined || configured === 对话预设人数) {
      return configured === undefined
        ? { count: 对话预设人数, fallback: false }
        : { count: 对话预设人数, requested: configured, fallback: false }
    }
    return {
      count: 对话预设人数,
      requested: configured,
      fallback: true,
      notice: `双人对话固定按 ${对话预设人数} 人分离，已忽略配置 ${configured}`,
    }
  }
  if (configured === undefined) return { count: 审讯默认人数, fallback: false }
  const 合法 =
    Number.isInteger(configured) && configured >= 审讯预设人数下限 && configured <= 审讯预设人数上限
  if (合法) return { count: configured, requested: configured, fallback: false }
  return {
    count: 审讯默认人数,
    requested: configured,
    fallback: true,
    notice: `多人审讯说话人数配置无效，已回退默认 ${审讯默认人数} 人`,
  }
}

/** 单位化合法向量；空/含非有限/零向量视为缺失。 */
function 单位向量(embedding: readonly number[] | undefined): number[] | undefined {
  if (!Array.isArray(embedding) || embedding.length === 0) return undefined
  let norm = 0
  const 原 = new Array<number>(embedding.length)
  for (let i = 0; i < embedding.length; i++) {
    const v = embedding[i]
    if (typeof v !== "number" || !Number.isFinite(v)) return undefined
    原[i] = v
    norm += v * v
  }
  if (!(norm > 0) || !Number.isFinite(norm)) return undefined
  const inv = 1 / Math.sqrt(norm)
  const 单位 = new Array<number>(embedding.length)
  for (let i = 0; i < embedding.length; i++) 单位[i] = 原[i]! * inv
  return 单位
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

function 校验聚类段(segments: readonly VoiceSegmentRecord[]): string | undefined {
  const ids = new Set<string>()
  for (const seg of segments) {
    if (!seg || typeof seg.id !== "string" || seg.id === "" || ids.has(seg.id)) {
      return "语音段 id 重复或非法"
    }
    if (
      !Number.isFinite(seg.startMs) ||
      !Number.isFinite(seg.endMs) ||
      seg.startMs < 0 ||
      seg.endMs < seg.startMs
    ) {
      return "语音段时间非法"
    }
    ids.add(seg.id)
  }
  return undefined
}

function 求主维度(向量们: readonly (number[] | undefined)[]): number {
  const 计数 = new Map<number, number>()
  for (const vec of 向量们) {
    if (!vec) continue
    计数.set(vec.length, (计数.get(vec.length) ?? 0) + 1)
  }
  let 主维度 = -1
  let 最多 = 0
  for (const dim of [...计数.keys()].sort((a, b) => a - b)) {
    const n = 计数.get(dim)!
    if (n > 最多) {
      最多 = n
      主维度 = dim
    }
  }
  return 主维度
}

function 区间距离(
  a: { startMs: number; endMs: number },
  b: { startMs: number; endMs: number },
): number {
  if (a.endMs <= b.startMs) return b.startMs - a.endMs
  if (b.endMs <= a.startMs) return a.startMs - b.endMs
  return 0
}

function 降级结果(
  presetSpeakers: number,
  presetFallback: boolean,
  presetNotice: string | undefined,
  reason: SpeakerClusterDegradeReason,
  message: string,
): SpeakerClusterResult {
  const notices = [presetNotice, message].filter((x): x is string => Boolean(x))
  return {
    status: "degraded",
    presetSpeakers,
    presetFallback,
    speakerCount: 0,
    speakers: [],
    assignments: [],
    degradedReason: reason,
    notice: notices.join("；"),
  }
}

interface 有效项 {
  readonly slot: number
  readonly vec: number[]
  readonly seg: VoiceSegmentRecord
}

/**
 * 确定性余弦平均连接层次聚类。
 * @param segments 原始段（不要求已排序；内部按 startMs/endMs/id 排序，不改入参）
 * @param presetSpeakers 预设说话人数（合法整数 2–4；非法时回退默认 3 并置 presetFallback/notice）
 */
export function 聚类说话人(
  segments: readonly VoiceSegmentRecord[],
  presetSpeakers: number,
): SpeakerClusterResult {
  let 解析人数 = presetSpeakers
  let presetFallback = false
  let presetNotice: string | undefined
  if (
    !Number.isInteger(解析人数) ||
    解析人数 < 审讯预设人数下限 ||
    解析人数 > 审讯预设人数上限
  ) {
    presetFallback = true
    解析人数 = 审讯默认人数
    presetNotice = `预设说话人数无效，已回退默认 ${审讯默认人数} 人`
  }

  const 校验错误 = 校验聚类段(segments)
  if (校验错误) {
    return 降级结果(解析人数, presetFallback, presetNotice, "invalid_segments", "语音段数据非法，未进行说话人分离")
  }
  if (segments.length === 0) {
    return 降级结果(解析人数, presetFallback, presetNotice, "no_segments", "无语音段，说话人分离不可用")
  }

  const 排好序 = [...segments].sort(比较时间段)
  const 原始向量们 = 排好序.map((seg) => 单位向量(seg.embedding))
  const 主维度 = 求主维度(原始向量们)

  const 有效: 有效项[] = []
  const 缺失槽: number[] = []
  排好序.forEach((seg, slot) => {
    const vec = 原始向量们[slot]
    if (vec && vec.length === 主维度) 有效.push({ slot, vec, seg })
    else 缺失槽.push(slot)
  })

  if (有效.length === 0) {
    return 降级结果(
      解析人数,
      presetFallback,
      presetNotice,
      "no_embeddings",
      "缺少说话人特征，未进行说话人分离",
    )
  }
  if (有效.length > 聚类最大有效段数) {
    return 降级结果(
      解析人数,
      presetFallback,
      presetNotice,
      "too_many_segments",
      "有效语音段过多，未进行说话人分离",
    )
  }

  const n = 有效.length
  const 目标簇数 = Math.min(解析人数, n)
  const 相似度 = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    相似度[i * n + i] = 1
    const vi = 有效[i]!.vec
    for (let j = i + 1; j < n; j++) {
      const vj = 有效[j]!.vec
      let dot = 0
      for (let d = 0; d < 主维度; d++) dot += vi[d]! * vj[d]!
      if (!Number.isFinite(dot)) dot = 0
      相似度[i * n + j] = dot
      相似度[j * n + i] = dot
    }
  }

  const parent = new Int32Array(n)
  const 簇大小 = new Int32Array(n)
  const active: number[] = []
  for (let i = 0; i < n; i++) {
    parent[i] = i
    簇大小[i] = 1
    active.push(i)
  }

  const 找根 = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]!
    let cur = x
    while (parent[cur] !== cur) {
      const next = parent[cur]!
      parent[cur] = r
      cur = next
    }
    return r
  }

  const 合并簇 = (a: number, b: number): void => {
    const keep = Math.min(a, b)
    const gone = Math.max(a, b)
    const sa = 簇大小[keep]!
    const sb = 簇大小[gone]!
    const total = sa + sb
    for (const c of active) {
      if (c === keep || c === gone) continue
      const merged = (sa * 相似度[keep * n + c]! + sb * 相似度[gone * n + c]!) / total
      相似度[keep * n + c] = merged
      相似度[c * n + keep] = merged
    }
    相似度[keep * n + keep] = 1
    簇大小[keep] = total
    parent[gone] = keep
    const idx = active.indexOf(gone)
    if (idx !== -1) active.splice(idx, 1)
  }

  // 平均连接层次聚类：每轮取全局最大平均相似度簇对合并（平局取最小根 id 对，确定性）。
  // 合并次数有界：最多 n - 目标簇数 轮，无死循环。
  while (active.length > 目标簇数) {
    let 最优相似 = Number.NEGATIVE_INFINITY
    let 最优a = -1
    let 最优b = -1
    for (let ai = 0; ai < active.length; ai++) {
      const a = active[ai]!
      const row = a * n
      for (let bi = ai + 1; bi < active.length; bi++) {
        const b = active[bi]!
        const s = 相似度[row + b]!
        // active 按根 id 升序，严格 > 让平局保留最小 (a,b)。
        if (s > 最优相似) {
          最优相似 = s
          最优a = a
          最优b = b
        }
      }
    }
    if (最优a === -1) break
    合并簇(最优a, 最优b)
  }

  interface 簇信息 {
    readonly root: number
    readonly members: number[]
    readonly minStartMs: number
    readonly minEndMs: number
    readonly minId: string
  }
  const 分组 = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const root = 找根(i)
    const list = 分组.get(root)
    if (list) list.push(i)
    else 分组.set(root, [i])
  }
  const 簇们: 簇信息[] = []
  for (const [root, members] of 分组) {
    members.sort((a, b) => a - b)
    const first = 有效[members[0]!]!.seg
    let minStartMs = first.startMs
    let minEndMs = first.endMs
    let minId = first.id
    for (const m of members) {
      const seg = 有效[m]!.seg
      if (seg.startMs < minStartMs) minStartMs = seg.startMs
      if (seg.endMs < minEndMs) minEndMs = seg.endMs
      if (seg.id < minId) minId = seg.id
    }
    簇们.push({ root, members, minStartMs, minEndMs, minId })
  }
  // 确定性排序：按簇大小降序、最小 startMs、最小 endMs、最小 id、最早成员。
  簇们.sort((a, b) => {
    if (b.members.length !== a.members.length) return b.members.length - a.members.length
    if (a.minStartMs !== b.minStartMs) return a.minStartMs - b.minStartMs
    if (a.minEndMs !== b.minEndMs) return a.minEndMs - b.minEndMs
    if (a.minId !== b.minId) return a.minId < b.minId ? -1 : 1
    return a.members[0]! - b.members[0]!
  })

  const 槽分配: (SpeakerAssignment | undefined)[] = new Array(排好序.length)
  const 簇低置信 = 簇们.map(() => false)

  簇们.forEach((簇, pos) => {
    const speakerId = `s${pos + 1}`
    const centroid = new Float64Array(主维度)
    for (const m of 簇.members) {
      const vec = 有效[m]!.vec
      for (let d = 0; d < 主维度; d++) centroid[d] = centroid[d]! + vec[d]!
    }
    let norm = 0
    for (let d = 0; d < 主维度; d++) norm += centroid[d]! * centroid[d]!
    const 质心有效 = norm > 0 && Number.isFinite(norm)
    if (质心有效) {
      const inv = 1 / Math.sqrt(norm)
      for (let d = 0; d < 主维度; d++) centroid[d] = centroid[d]! * inv
    }
    for (const m of 簇.members) {
      const item = 有效[m]!
      let 余弦 = 0
      if (质心有效) {
        for (let d = 0; d < 主维度; d++) 余弦 += item.vec[d]! * centroid[d]!
      }
      const confidence = Number.isFinite(余弦) && 余弦 >= 聚类低置信阈值 ? "high" : "low"
      if (confidence === "low") 簇低置信[pos] = true
      槽分配[item.slot] = { segmentId: item.seg.id, speakerId, confidence }
    }
  })

  // 缺特征段：归到时间上最近的簇（按已嵌入段区间距离，平局取排序靠前的簇），固定低置信。
  for (const slot of 缺失槽) {
    const seg = 排好序[slot]!
    let bestCluster = 0
    let bestDist = Number.POSITIVE_INFINITY
    簇们.forEach((簇, pos) => {
      for (const m of 簇.members) {
        const dist = 区间距离(seg, 有效[m]!.seg)
        if (dist < bestDist) {
          bestDist = dist
          bestCluster = pos
        }
      }
    })
    簇低置信[bestCluster] = true
    槽分配[slot] = {
      segmentId: seg.id,
      speakerId: `s${bestCluster + 1}`,
      confidence: "low",
    }
  }

  const speakers: SpeakerLabel[] = 簇们.map((_, pos) => ({
    id: `s${pos + 1}`,
    label: `说话人${pos + 1}`,
    confidence: 簇低置信[pos] ? "low" : "high",
  }))
  const assignments = 槽分配.filter((a): a is SpeakerAssignment => a !== undefined)

  return {
    status: "clustered",
    presetSpeakers: 解析人数,
    presetFallback,
    speakerCount: speakers.length,
    speakers,
    assignments,
    ...(presetNotice ? { notice: presetNotice } : {}),
  }
}

interface 归一化修正状态 {
  readonly 排序段: readonly VoiceSegmentRecord[]
  readonly 排序轮次: readonly VoiceTurn[]
  readonly 段索引表: ReadonlyMap<TurnId, readonly number[]>
  readonly 段说话人: ReadonlyMap<SegmentId, SpeakerLabelId>
  readonly 段置信: ReadonlyMap<SegmentId, "high" | "low">
}

function 解析修正状态(state: 说话人修正输入): 归一化修正状态 | string {
  const 说话人id = new Set<string>()
  for (const sp of state.speakers) {
    if (!sp || typeof sp.id !== "string" || sp.id === "" || 说话人id.has(sp.id)) {
      return "说话人 id 重复或非法"
    }
    说话人id.add(sp.id)
  }

  const 段id = new Set<string>()
  const 排序段: VoiceSegmentRecord[] = []
  for (const seg of state.segments) {
    if (!seg || typeof seg.id !== "string" || seg.id === "" || 段id.has(seg.id)) {
      return "语音段 id 重复或非法"
    }
    if (
      !Number.isFinite(seg.startMs) ||
      !Number.isFinite(seg.endMs) ||
      seg.startMs < 0 ||
      seg.endMs < seg.startMs
    ) {
      return "语音段时间非法"
    }
    段id.add(seg.id)
    排序段.push(seg)
  }
  排序段.sort(比较时间段)

  const 轮次id = new Set<string>()
  const 排序轮次 = [...state.turns].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  for (const turn of 排序轮次) {
    if (!turn || typeof turn.id !== "string" || turn.id === "" || 轮次id.has(turn.id)) {
      return "轮次 id 重复或非法"
    }
    轮次id.add(turn.id)
    if (!说话人id.has(turn.speakerId)) return `轮次 ${turn.id} 引用了不存在的说话人`
    if (
      !Number.isFinite(turn.startMs) ||
      !Number.isFinite(turn.endMs) ||
      turn.startMs < 0 ||
      turn.endMs < turn.startMs
    ) {
      return `轮次 ${turn.id} 时间非法`
    }
  }
  for (let i = 1; i < 排序轮次.length; i++) {
    if (排序轮次[i]!.startMs < 排序轮次[i - 1]!.endMs) return "轮次存在重叠"
  }

  const 段索引表 = new Map<TurnId, number[]>()
  for (const turn of 排序轮次) 段索引表.set(turn.id, [])
  let turnPos = 0
  for (let i = 0; i < 排序段.length; i++) {
    const seg = 排序段[i]!
    while (turnPos < 排序轮次.length && seg.startMs >= 排序轮次[turnPos]!.endMs) turnPos++
    if (turnPos >= 排序轮次.length) return "语音段未被轮次覆盖"
    const turn = 排序轮次[turnPos]!
    if (seg.startMs < turn.startMs || seg.endMs > turn.endMs) return "语音段与轮次边界不一致"
    段索引表.get(turn.id)!.push(i)
  }

  const 段说话人 = new Map<SegmentId, SpeakerLabelId>()
  const 段置信 = new Map<SegmentId, "high" | "low">()
  for (const turn of 排序轮次) {
    const indices = 段索引表.get(turn.id)!
    if (indices.length === 0) return `轮次 ${turn.id} 没有覆盖任何语音段`
    let minStart = Number.POSITIVE_INFINITY
    let maxEnd = Number.NEGATIVE_INFINITY
    for (const i of indices) {
      const seg = 排序段[i]!
      minStart = Math.min(minStart, seg.startMs)
      maxEnd = Math.max(maxEnd, seg.endMs)
    }
    if (turn.startMs !== minStart || turn.endMs !== maxEnd) return `轮次 ${turn.id} 时间与语音段不一致`
    const confidence: "high" | "low" = turn.confidence === "low" ? "low" : "high"
    for (const i of indices) {
      const seg = 排序段[i]!
      段说话人.set(seg.id, turn.speakerId)
      段置信.set(seg.id, confidence)
    }
  }

  return { 排序段, 排序轮次, 段索引表, 段说话人, 段置信 }
}

function 重建轮次(
  排序段: readonly VoiceSegmentRecord[],
  assignments: readonly SpeakerAssignment[],
  旧轮次: readonly VoiceTurn[],
): readonly VoiceTurn[] {
  return 合并为轮次(排序段, assignments).map((turn) => {
    const old = 旧轮次.find(
      (item) =>
        item.speakerId === turn.speakerId &&
        item.startMs === turn.startMs &&
        item.endMs === turn.endMs &&
        item.text === turn.text,
    )
    if (!old) return turn
    return {
      ...turn,
      ...(old.correctedText !== undefined ? { correctedText: old.correctedText } : {}),
      ...(old.proofreadStatus !== undefined ? { proofreadStatus: old.proofreadStatus } : {}),
    }
  })
}

function 下一个说话人编号(speakers: readonly SpeakerLabel[]): number {
  const used = new Set(speakers.map((s) => s.id))
  let max = 0
  for (const sp of speakers) {
    const m = /^s(\d+)$/.exec(sp.id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  let next = max + 1
  while (used.has(`s${next}`)) next++
  return next
}

/**
 * 合并两个说话人（把 `fromSpeakerId` 的所有轮次/段并入 `intoSpeakerId`）。
 * 校验说话人/段/轮次引用一致性；任何无效引用或状态不一致都返回 `ok:false` 且数组原样返回。
 */
export function 合并说话人(
  state: 说话人修正输入,
  fromSpeakerId: SpeakerLabelId,
  intoSpeakerId: SpeakerLabelId,
): 说话人修正结果 {
  const 拒绝 = (reason: string): 说话人修正结果 => ({
    ok: false,
    reason,
    speakers: state.speakers,
    turns: state.turns,
    silences: state.silences ?? [],
  })
  if (fromSpeakerId === intoSpeakerId) return 拒绝("不能合并同一个说话人")
  if (!state.speakers.some((sp) => sp.id === fromSpeakerId)) return 拒绝("来源说话人不存在")
  if (!state.speakers.some((sp) => sp.id === intoSpeakerId)) return 拒绝("目标说话人不存在")
  const 解析 = 解析修正状态(state)
  if (typeof 解析 === "string") return 拒绝(解析)

  const assignments: SpeakerAssignment[] = 解析.排序段.map((seg) => {
    const 原说话人 = 解析.段说话人.get(seg.id)!
    return {
      segmentId: seg.id,
      speakerId: 原说话人 === fromSpeakerId ? intoSpeakerId : 原说话人,
      confidence: 解析.段置信.get(seg.id)!,
    }
  })
  const turns = 重建轮次(解析.排序段, assignments, 解析.排序轮次)
  const silences = 计算沉默缺口(解析.排序段)
  const 目标低置信 = assignments.some((a) => a.speakerId === intoSpeakerId && a.confidence !== "high")
  const speakers = state.speakers
    .filter((sp) => sp.id !== fromSpeakerId)
    .map((sp): SpeakerLabel =>
      sp.id === intoSpeakerId ? { ...sp, confidence: 目标低置信 ? "low" : "high" } : sp,
    )
  return { ok: true, speakers, turns, silences }
}

/**
 * 拆分某轮次：缺省为新建说话人（编号/标签确定，如 `s3`/`说话人3`）；
 * 指定 `targetSpeakerId` 时移动该轮次到已有说话人。输入必须引用存在的轮次/说话人；
 * 无效输入返回 `ok:false` 且数组原样返回；输出保持段/轮次全覆盖且无重叠。
 */
export function 拆分说话人(
  state: 说话人修正输入,
  turnId: TurnId,
  options: 拆分说话人选项 = {},
): 说话人修正结果 {
  const 拒绝 = (reason: string): 说话人修正结果 => ({
    ok: false,
    reason,
    speakers: state.speakers,
    turns: state.turns,
    silences: state.silences ?? [],
  })
  if (options.targetSpeakerId !== undefined && options.label !== undefined) {
    return 拒绝("指定目标说话人时不能同时设置新标签")
  }
  if (options.label !== undefined && options.label.trim() === "") return 拒绝("新说话人标签不能为空")
  const 解析 = 解析修正状态(state)
  if (typeof 解析 === "string") return 拒绝(解析)
  const 目标轮次 = 解析.排序轮次.find((t) => t.id === turnId)
  if (!目标轮次) return 拒绝("轮次不存在")
  const 原说话人id = 目标轮次.speakerId
  const 轮次段索引 = 解析.段索引表.get(turnId)!
  const movedIds = new Set(轮次段索引.map((i) => 解析.排序段[i]!.id))

  let 新说话人: SpeakerLabel | undefined
  let 目标说话人id: SpeakerLabelId
  if (options.targetSpeakerId !== undefined) {
    if (options.targetSpeakerId === 原说话人id) return 拒绝("目标说话人与当前说话人相同")
    if (!state.speakers.some((sp) => sp.id === options.targetSpeakerId)) return 拒绝("目标说话人不存在")
    目标说话人id = options.targetSpeakerId
  } else {
    const 编号 = 下一个说话人编号(state.speakers)
    目标说话人id = `s${编号}`
    新说话人 = {
      id: 目标说话人id,
      label: options.label ?? `说话人${编号}`,
      confidence: "high",
    }
  }

  const assignments: SpeakerAssignment[] = 解析.排序段.map((seg) => {
    const 说话人 = movedIds.has(seg.id) ? 目标说话人id : 解析.段说话人.get(seg.id)!
    return {
      segmentId: seg.id,
      speakerId: 说话人,
      confidence: 解析.段置信.get(seg.id)!,
    }
  })
  const turns = 重建轮次(解析.排序段, assignments, 解析.排序轮次)
  const silences = 计算沉默缺口(解析.排序段)

  const 仍有段 = new Set(assignments.map((a) => a.speakerId))
  const 低置信 = (id: string) => assignments.some((a) => a.speakerId === id && a.confidence !== "high")
  const speakers: SpeakerLabel[] = []
  for (const sp of state.speakers) {
    if (sp.id === 原说话人id && !仍有段.has(sp.id)) continue
    if (sp.id === 原说话人id || sp.id === 目标说话人id) {
      speakers.push({ ...sp, confidence: 低置信(sp.id) ? "low" : "high" })
      continue
    }
    speakers.push(sp)
  }
  if (新说话人) {
    speakers.push({ ...新说话人, confidence: 低置信(新说话人.id) ? "low" : "high" })
  }
  return { ok: true, speakers, turns, silences }
}
