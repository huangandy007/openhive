/**
 * 031 说话人聚类与手动合并/拆分（data-model §5.2 · FR-009 / FR-013 / FR-014 / FR-024）。
 *
 * - 确定性余弦平均连接层次聚类（最近邻链，O(n²) 内存上限由 `聚类最大有效段数` 兜底）；
 * - 借鉴 pyannote 的 x-vector 变换/归属思路：聚类与质心归属前先做会话均值中心化
 *   （去共模信道分量）+ 单位化，再算余弦（无预训练 PLDA 文件，用会话自适应均值近似）；
 * - 所有有效主维度 embedding（含不入核心的短段/纯语气词/空白段）按中心化余弦归属最近簇；
 *   仅缺 embedding/非法向量/低能量噪声段回退时间最近；非核心段一律低置信；
 * - dialogue 固定 2 人；interrogation 默认 3 人、可配 2–4；无效配置回退默认并给出标记/提示；
 * - 全缺或不可聚类 → 降级未分离，不伪造说话人标签或归属；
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
/**
 * 单次聚类最多处理的有效 embedding 段数，超出确定性降级。
 * 聚类为 O(n²) 时间（最近邻链）+ n² Float32 相似度矩阵（3000 段约 36MB）；
 * 2 小时录音按 5s/段约 1440 段、密集 2.5s/段约 2880 段，3000 上限覆盖目标长会话并
 * 约束浏览器内存；超限仍安全降级 `too_many_segments`，不 OOM/不伪造。
 */
export const 聚类最大有效段数 = 3000
/** 低于该 RMS 电平（dBFS）的段视为低能量噪声，不参与聚类核心。 */
export const 噪声电平阈值Dbfs = -45
/** 长段子窗 embedding 最小两两余弦低于此值 ⇒ 疑似多人/重叠段，不参与聚类核心。 */
export const 混合段稳定度阈值 = 0.5
/**
 * 短于该时长的段不参与聚类核心（embedding 过短噪声大，如 390ms 的「啊。」尾音）。
 * 400ms 以上的短接话仍可贡献说话人特征（2026-12-29 对照 pyannote 不再一刀切 800ms）。
 */
export const 最小聚类段时长毫秒 = 400
/** 短于该时长的段即使进入聚类核心也一律标低置信（400–800ms embedding 仍有不确定性）。 */
export const 高置信最小段时长毫秒 = 800

/** 低能量噪声段（后端提供 rmsDbfs 时才判定）。 */
export function 是低能量噪声段(seg: VoiceSegmentRecord): boolean {
  return (
    typeof seg.rmsDbfs === "number" &&
    Number.isFinite(seg.rmsDbfs) &&
    seg.rmsDbfs <= 噪声电平阈值Dbfs
  )
}

/** 无任何文字内容（空串/仅空白/仅标点）：不能作为聚类核心证据。 */
export function 是空白文本段(seg: VoiceSegmentRecord): boolean {
  return typeof seg.text !== "string" || !/[\p{L}\p{N}]/u.test(seg.text)
}

const 语气词字符 = new Set("嗯呃额哦噢喔唉哎诶啊呀")

/** 只含语气词+标点（如「啊哎哎。」）：不能作为聚类核心证据，低置信归时间最近簇。 */
export function 是纯语气词文本段(seg: VoiceSegmentRecord): boolean {
  if (typeof seg.text !== "string") return false
  const 去标点 = seg.text.replace(/[\s\p{P}\p{S}]/gu, "")
  return 去标点.length > 0 && [...去标点].every((字) => 语气词字符.has(字))
}

/** 过短段：embedding 不稳定，只低置信归到时间最近簇。 */
export function 是过短段(seg: VoiceSegmentRecord): boolean {
  return seg.endMs - seg.startMs < 最小聚类段时长毫秒
}

/** 疑似多人/重叠段（后端提供 speakerStability 且低于阈值时才判定）。 */
export function 是疑似混合段(seg: VoiceSegmentRecord): boolean {
  return (
    typeof seg.speakerStability === "number" &&
    Number.isFinite(seg.speakerStability) &&
    seg.speakerStability < 混合段稳定度阈值
  )
}

function 不参与聚类核心(seg: VoiceSegmentRecord): boolean {
  return 是低能量噪声段(seg) || 是过短段(seg) || 是疑似混合段(seg)
}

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
  /** 修正后的语音段（仅段内 textOffset 拆分会新增/改写段；其它操作原样返回）。 */
  readonly segments: readonly VoiceSegmentRecord[]
}

export interface 拆分说话人选项 {
  /** 指定已有目标说话人（移动轮次/选中语音段到已有说话人）；缺省则新建说话人。 */
  readonly targetSpeakerId?: SpeakerLabelId
  /** 新建说话人时的展示标签；缺省 `说话人N`。 */
  readonly label?: string
  /**
   * 仅移动目标轮次内的这些语音段（必须均属于该轮次且为真子集，至少保留一段给原说话人）；
   * 缺省且未设 `fromMs`/`textOffset` 时移动整轮（向后兼容）。与 `fromMs`/`textOffset` 互斥。
   */
  readonly segmentIds?: readonly SegmentId[]
  /**
   * 从该时间（含）起的目标轮次内语音段移到目标说话人（按段 `startMs` 取首个 >= 该值的段，
   * 必须产生真子集）；缺省且未设 `segmentIds`/`textOffset` 时移动整轮。与 `segmentIds` 互斥。
   */
  readonly fromMs?: number
  /**
   * 段内按字符位置拆分：值必须是该轮次原始文本（`turn.text`）的字符偏移（1..len-1）。
   * 若偏移落在某个语音段内部，会按字符占比估算时间把该段切成两段，右半段归目标/新说话人；
   * 若恰好落在段边界，等价于按该边界拆分。与 `segmentIds`/`fromMs` 互斥。
   */
  readonly textOffset?: number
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
  /** 会话均值中心化并单位化后的向量（pyannote 式变换；用于聚类与质心归属）。 */
  readonly cvec: readonly number[]
}

/** 减去会话均值后单位化；结果退化（零向量/非有限）时回退原始单位向量。 */
function 中心化单位向量(vec: readonly number[], 均值: Float64Array): readonly number[] {
  const dim = vec.length
  const out = new Array<number>(dim)
  let norm = 0
  for (let d = 0; d < dim; d++) {
    const value = vec[d]! - 均值[d]!
    out[d] = value
    norm += value * value
  }
  if (!(norm > 0) || !Number.isFinite(norm)) return vec
  const inv = 1 / Math.sqrt(norm)
  for (let d = 0; d < dim; d++) out[d] = out[d]! * inv
  return out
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

  const 全有效向量数 = 原始向量们.filter((vec) => vec !== undefined && vec.length === 主维度).length
  if (全有效向量数 > 聚类最大有效段数) {
    return 降级结果(
      解析人数,
      presetFallback,
      presetNotice,
      "too_many_segments",
      "有效语音段过多，未进行说话人分离",
    )
  }
  // pyannote 式会话均值中心化：全体有效主维度 embedding（低能量噪声除外）先减均值再单位化，
  // 去掉同一录音/麦克风的共模分量；均值退化（全同向量）时中心化函数回退原始单位向量。
  let 均值计数 = 0
  const 会话均值 = 主维度 > 0 ? new Float64Array(主维度) : undefined
  if (会话均值) {
    排好序.forEach((seg, slot) => {
      const vec = 原始向量们[slot]
      if (!vec || vec.length !== 主维度 || 是低能量噪声段(seg)) return
      均值计数++
      for (let d = 0; d < 主维度; d++) 会话均值[d] = 会话均值[d]! + vec[d]!
    })
    if (均值计数 > 0) {
      for (let d = 0; d < 主维度; d++) 会话均值[d] = 会话均值[d]! / 均值计数
    }
  }
  const 居中向量们: (readonly number[] | undefined)[] = 原始向量们.map((vec, slot) => {
    const seg = 排好序[slot]!
    if (!vec || vec.length !== 主维度 || 主维度 <= 0 || 是低能量噪声段(seg)) return undefined
    return 会话均值 && 均值计数 > 0 ? 中心化单位向量(vec, 会话均值) : vec
  })

  const 候选: 有效项[] = []
  排好序.forEach((seg, slot) => {
    const vec = 原始向量们[slot]
    const cvec = 居中向量们[slot]
    if (vec && vec.length === 主维度 && cvec && !不参与聚类核心(seg)) {
      候选.push({ slot, vec, seg, cvec })
    }
  })
  const 文本候选 = 候选.filter((项) => !是空白文本段(项.seg) && !是纯语气词文本段(项.seg))
  const 有效 = 文本候选.length > 0 ? 文本候选 : 候选
  const 有效槽 = new Set(有效.map((项) => 项.slot))
  const 缺失槽: number[] = []
  排好序.forEach((_, slot) => {
    if (!有效槽.has(slot)) 缺失槽.push(slot)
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

  const n = 有效.length
  const 目标簇数 = Math.min(解析人数, n)
  const 相似度 = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    相似度[i * n + i] = 1
    const vi = 有效[i]!.cvec
    for (let j = i + 1; j < n; j++) {
      const vj = 有效[j]!.cvec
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

  // 精确全局平均连接合并（与旧实现选择顺序逐位一致），但用「每簇最近邻 + 索引堆」
  // 代替每轮 O(n²) 全对扫描：堆键为 (相似度 desc, 规范簇对 (a,b) 字典序 asc)，
  // 与「严格 > + active 升序」的平局规则等价；相似度更新/行重算为 O(n² log n) 级别。
  const 最佳他簇 = new Int32Array(n).fill(-1)
  const 最佳相似 = new Float32Array(n).fill(Number.NEGATIVE_INFINITY)
  const 堆: number[] = []
  const 堆位 = new Int32Array(n).fill(-1)

  const 重算最佳 = (行: number): void => {
    let 优 = -1
    let 优相似 = Number.NEGATIVE_INFINITY
    const 基 = 行 * n
    for (const c of active) {
      if (c === 行) continue
      const s = 相似度[基 + c]!
      // active 按根 id 升序：严格 > 让平局保留最小邻簇 id。
      if (s > 优相似 || (s === 优相似 && (优 === -1 || c < 优))) {
        优相似 = s
        优 = c
      }
    }
    最佳他簇[行] = 优
    最佳相似[行] = 优相似
  }
  for (let i = 0; i < n; i++) 重算最佳(i)

  const 行更优 = (甲: number, 乙: number): boolean => {
    const sa = 最佳相似[甲]!
    const sb = 最佳相似[乙]!
    if (sa !== sb) return sa > sb
    const oa = 最佳他簇[甲]!
    const ob = 最佳他簇[乙]!
    if (oa < 0 || ob < 0) return oa >= 0
    const a1 = 甲 < oa ? 甲 : oa
    const a2 = 甲 < oa ? oa : 甲
    const b1 = 乙 < ob ? 乙 : ob
    const b2 = 乙 < ob ? ob : 乙
    if (a1 !== b1) return a1 < b1
    if (a2 !== b2) return a2 < b2
    return 甲 < 乙
  }
  const 交换堆 = (i: number, j: number): void => {
    const a = 堆[i]!
    const b = 堆[j]!
    堆[i] = b
    堆[j] = a
    堆位[b] = i
    堆位[a] = j
  }
  const 上浮 = (idx: number): number => {
    let i = idx
    while (i > 0) {
      const p = (i - 1) >> 1
      if (行更优(堆[p]!, 堆[i]!)) break
      交换堆(p, i)
      i = p
    }
    return i
  }
  const 下沉 = (idx: number): number => {
    let i = idx
    const len = 堆.length
    for (;;) {
      const l = 2 * i + 1
      const r = l + 1
      let 优 = i
      if (l < len && 行更优(堆[l]!, 堆[优]!)) 优 = l
      if (r < len && 行更优(堆[r]!, 堆[优]!)) 优 = r
      if (优 === i) break
      交换堆(i, 优)
      i = 优
    }
    return i
  }
  for (let i = 0; i < n; i++) {
    堆.push(i)
    堆位[i] = i
  }
  for (let i = (堆.length >> 1) - 1; i >= 0; i--) 下沉(i)

  const 更新堆行 = (行: number): void => {
    const idx = 堆位[行]!
    if (idx < 0) return
    const ni = 上浮(idx)
    下沉(ni)
  }
  const 移除堆行 = (行: number): void => {
    const idx = 堆位[行]!
    if (idx < 0) return
    const lastIdx = 堆.length - 1
    const last = 堆[lastIdx]!
    堆位[行] = -1
    堆.pop()
    if (idx < lastIdx) {
      堆[idx] = last
      堆位[last] = idx
      const ni = 上浮(idx)
      下沉(ni)
    }
  }

  // 合并次数有界：最多 n - 目标簇数 次，无死循环。
  while (active.length > 目标簇数 && 堆.length > 0) {
    const 甲 = 堆[0]!
    const 乙 = 最佳他簇[甲]!
    if (乙 < 0) break
    const keep = Math.min(甲, 乙)
    const gone = Math.max(甲, 乙)
    if (keep === gone) break
    移除堆行(gone)

    const sa = 簇大小[keep]!
    const sb = 簇大小[gone]!
    const total = sa + sb
    const keepBase = keep * n
    const goneBase = gone * n
    for (const c of active) {
      if (c === keep || c === gone) continue
      const merged = (sa * 相似度[keepBase + c]! + sb * 相似度[goneBase + c]!) / total
      相似度[keepBase + c] = merged
      相似度[c * n + keep] = merged
    }
    相似度[keepBase + keep] = 1
    簇大小[keep] = total
    parent[gone] = keep
    const gonePos = active.indexOf(gone)
    if (gonePos !== -1) active.splice(gonePos, 1)

    // keep 行最近邻需整体重算；其他行仅在旧最近邻 gone / 相似度下降时重算。
    重算最佳(keep)
    更新堆行(keep)
    for (const c of active) {
      if (c === keep) continue
      const oldOther = 最佳他簇[c]!
      const oldSim = 最佳相似[c]!
      const newKeepSim = 相似度[keepBase + c]!
      if (oldOther === gone) {
        重算最佳(c)
        更新堆行(c)
      } else if (oldOther === keep) {
        if (newKeepSim >= oldSim) {
          if (newKeepSim !== oldSim) {
            最佳相似[c] = newKeepSim
            更新堆行(c)
          }
        } else {
          重算最佳(c)
          更新堆行(c)
        }
      } else if (
        newKeepSim > oldSim ||
        (newKeepSim === oldSim && keep < oldOther)
      ) {
        最佳他簇[c] = keep
        最佳相似[c] = newKeepSim
        更新堆行(c)
      }
    }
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
  // 各簇的中心化质心（用于所有有效 embedding 的最近簇归属，对应 pyannote assign_embeddings）。
  const 簇居中质心: Float64Array[] = []

  簇们.forEach((簇, pos) => {
    const speakerId = `s${pos + 1}`
    const centroid = new Float64Array(主维度)
    const 居中质心 = new Float64Array(主维度)
    for (const m of 簇.members) {
      const item = 有效[m]!
      for (let d = 0; d < 主维度; d++) {
        centroid[d] = centroid[d]! + item.vec[d]!
        居中质心[d] = 居中质心[d]! + item.cvec[d]!
      }
    }
    let norm = 0
    let 居中范数 = 0
    for (let d = 0; d < 主维度; d++) {
      norm += centroid[d]! * centroid[d]!
      居中范数 += 居中质心[d]! * 居中质心[d]!
    }
    const 质心有效 = norm > 0 && Number.isFinite(norm)
    if (质心有效) {
      const inv = 1 / Math.sqrt(norm)
      for (let d = 0; d < 主维度; d++) centroid[d] = centroid[d]! * inv
    }
    const 居中质心有效 = 居中范数 > 0 && Number.isFinite(居中范数)
    if (居中质心有效) {
      const inv = 1 / Math.sqrt(居中范数)
      for (let d = 0; d < 主维度; d++) 居中质心[d] = 居中质心[d]! * inv
    } else if (质心有效) {
      for (let d = 0; d < 主维度; d++) 居中质心[d] = centroid[d]!
    }
    簇居中质心.push(居中质心)
    for (const m of 簇.members) {
      const item = 有效[m]!
      let 余弦 = 0
      if (质心有效) {
        for (let d = 0; d < 主维度; d++) 余弦 += item.vec[d]! * centroid[d]!
      }
      const 段时长 = item.seg.endMs - item.seg.startMs
      const confidence =
        Number.isFinite(余弦) && 余弦 >= 聚类低置信阈值 && 段时长 >= 高置信最小段时长毫秒 ? "high" : "low"
      if (confidence === "low") 簇低置信[pos] = true
      槽分配[item.slot] = { segmentId: item.seg.id, speakerId, confidence }
    }
  })

  // 非聚类核心段归属：
  // - 有有效主维度 embedding（短段/空白/纯语气词/疑似混合）：按中心化余弦归最近簇（pyannote
  //   assign_embeddings 思路），不再按时间最近——短接话紧邻另一说话人时也不会被误归；
  // - 缺 embedding / 非法向量 / 低能量噪声段：embedding 不可用，回退时间最近簇。
  // 两类都固定低置信。
  for (const slot of 缺失槽) {
    const seg = 排好序[slot]!
    const cvec = 居中向量们[slot]
    if (cvec) {
      let bestCluster = 0
      let bestScore = Number.NEGATIVE_INFINITY
      簇居中质心.forEach((cent, pos) => {
        let dot = 0
        for (let d = 0; d < 主维度; d++) dot += cvec[d]! * cent[d]!
        if (!Number.isFinite(dot)) dot = 0
        if (dot > bestScore) {
          bestScore = dot
          bestCluster = pos
        }
      })
      簇低置信[bestCluster] = true
      槽分配[slot] = {
        segmentId: seg.id,
        speakerId: `s${bestCluster + 1}`,
        confidence: "low",
      }
      continue
    }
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
    segments: state.segments,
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
  return { ok: true, speakers, turns, silences, segments: state.segments }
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
    segments: state.segments,
  })
  if (options.targetSpeakerId !== undefined && options.label !== undefined) {
    return 拒绝("指定目标说话人时不能同时设置新标签")
  }
  if (options.label !== undefined && options.label.trim() === "") return 拒绝("新说话人标签不能为空")
  if (options.segmentIds !== undefined && options.fromMs !== undefined) {
    return 拒绝("不能同时指定拆分语音段与拆分位置")
  }
  if (options.textOffset !== undefined) {
    if (options.segmentIds !== undefined || options.fromMs !== undefined) {
      return 拒绝("不能同时指定段内文本拆分位置与其它拆分方式")
    }
    if (
      typeof options.textOffset !== "number" ||
      !Number.isInteger(options.textOffset) ||
      options.textOffset <= 0
    ) {
      return 拒绝("段内拆分位置非法")
    }
  }
  const 解析 = 解析修正状态(state)
  if (typeof 解析 === "string") return 拒绝(解析)
  const 目标轮次 = 解析.排序轮次.find((t) => t.id === turnId)
  if (!目标轮次) return 拒绝("轮次不存在")
  const 原说话人id = 目标轮次.speakerId
  const 轮次段索引 = 解析.段索引表.get(turnId)!
  const 轮次段们 = 轮次段索引.map((i) => 解析.排序段[i]!)
  const 整轮ids = 轮次段们.map((seg) => seg.id)
  let movedIds: Set<SegmentId>
  let 新段们: readonly VoiceSegmentRecord[] = 解析.排序段
  let 新段置信表 = new Map(解析.段置信)
  if (options.textOffset !== undefined) {
    const turnText = 轮次段们.map((seg) => seg.text).join("")
    const offset = options.textOffset
    if (offset >= turnText.length) return 拒绝("段内拆分位置越界")
    let cumulative = 0
    let boundaryIndex = -1
    let split: { readonly seg: VoiceSegmentRecord; readonly inner: number } | undefined
    for (let i = 0; i < 轮次段们.length; i++) {
      const seg = 轮次段们[i]!
      if (offset === cumulative && i > 0) {
        boundaryIndex = i
        break
      }
      if (offset < cumulative + seg.text.length) {
        const inner = offset - cumulative
        if (inner <= 0 || inner >= seg.text.length) return 拒绝("段内拆分位置非法")
        split = { seg, inner }
        break
      }
      cumulative += seg.text.length
      if (offset === cumulative && i + 1 < 轮次段们.length) {
        boundaryIndex = i + 1
        break
      }
    }
    if (boundaryIndex > 0) {
      movedIds = new Set(轮次段们.slice(boundaryIndex).map((seg) => seg.id))
    } else if (split !== undefined) {
      const { seg, inner } = split
      const ratio = inner / seg.text.length
      const mid = Math.round(seg.startMs + (seg.endMs - seg.startMs) * ratio)
      const 已用id = new Set(解析.排序段.map((item) => item.id))
      let 新id = `${seg.id}-b`
      let 序号 = 2
      while (已用id.has(新id)) 新id = `${seg.id}-b${序号++}`
      const left: VoiceSegmentRecord = {
        ...seg,
        endMs: mid,
        text: seg.text.slice(0, inner),
      }
      const right: VoiceSegmentRecord = {
        id: 新id,
        startMs: mid,
        endMs: seg.endMs,
        text: seg.text.slice(inner),
        ...(seg.rmsDbfs === undefined ? {} : { rmsDbfs: seg.rmsDbfs }),
        ...(seg.speakerStability === undefined ? {} : { speakerStability: seg.speakerStability }),
      }
      新段们 = 解析.排序段.flatMap((item) => (item.id === seg.id ? [left, right] : [item]))
      新段置信表 = new Map(解析.段置信)
      新段置信表.set(left.id, 解析.段置信.get(seg.id)!)
      新段置信表.set(right.id, 解析.段置信.get(seg.id)!)
      movedIds = new Set([right.id])
    } else {
      return 拒绝("段内拆分位置无效")
    }
  } else if (options.segmentIds !== undefined) {
    const 指定 = options.segmentIds
    if (!Array.isArray(指定) || 指定.length === 0) return 拒绝("拆分语音段不能为空")
    if (指定.some((id) => typeof id !== "string" || id === "")) return 拒绝("拆分语音段非法")
    const 去重 = new Set(指定)
    if (去重.size !== 指定.length) return 拒绝("拆分语音段重复")
    const 轮次id集 = new Set(整轮ids)
    for (const id of 去重) {
      if (!轮次id集.has(id)) return 拒绝("拆分语音段不存在或不属于该轮次")
    }
    if (去重.size >= 整轮ids.length) return 拒绝("拆分必须至少保留一个语音段")
    movedIds = 去重
  } else if (options.fromMs !== undefined) {
    if (typeof options.fromMs !== "number" || !Number.isFinite(options.fromMs)) {
      return 拒绝("拆分位置非法")
    }
    const 起点 = 轮次段们.findIndex((seg) => seg.startMs >= options.fromMs!)
    if (起点 <= 0) return 拒绝("拆分位置无效")
    movedIds = new Set(轮次段们.slice(起点).map((seg) => seg.id))
  } else {
    movedIds = new Set(整轮ids)
  }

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

  const 原轮次说话人 = 解析.段说话人.get(整轮ids[0])!
  const assignments: SpeakerAssignment[] = 新段们.map((seg) => {
    const 说话人 = movedIds.has(seg.id)
      ? 目标说话人id
      : (解析.段说话人.get(seg.id) ?? 原轮次说话人)
    return {
      segmentId: seg.id,
      speakerId: 说话人,
      confidence: 新段置信表.get(seg.id) ?? "high",
    }
  })
  const turns = 重建轮次(新段们, assignments, 解析.排序轮次)
  const silences = 计算沉默缺口(新段们)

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
  return { ok: true, speakers, turns, silences, segments: 新段们 }
}
