/**
 * 031 语音说话人分离与三模式的规范契约类型（data-model.md §1–§5.2 / contracts）。
 *
 * 纯类型模块：无运行时依赖，不碰 store / DOM / 网络 / 持久化。
 */

export type VoiceMode = "dictation" | "dialogue" | "interrogation"

export type SpeakerLabelId = string
export type TurnId = string
export type SegmentId = string

export interface VoiceSegmentRecord {
  readonly id: SegmentId
  readonly startMs: number
  readonly endMs: number
  readonly text: string
  /** 仅双人/审讯模式由 STT 启动层返回；192 维 cam++ embedding；不持久化。 */
  readonly embedding?: readonly number[]
  /** STT 段 PCM 的 RMS 电平（dBFS）：低能量噪声段不参与聚类，只低置信归属。 */
  readonly rmsDbfs?: number
  /** 长段内 3 个子窗 embedding 的最小两两余弦；低于阈值视为疑似多人/重叠段。 */
  readonly speakerStability?: number
}

export type SpeakerRole = "investigator" | "suspect" | "other"

export interface SpeakerLabel {
  readonly id: SpeakerLabelId
  /** 匿名默认标签：说话人1 / 说话人2 / 说话人3 */
  readonly label: string
  /** 审讯手动映射的语义角色（问答校验用）；未映射/对话为空 */
  readonly role?: SpeakerRole
  /** 展示名：侦查员甲 / 侦查员乙 / 犯罪嫌疑人 / 自定义（缺省显示 label） */
  readonly roleLabel?: string
  /** 低置信聚类标记（供 UI 提示） */
  readonly confidence?: "high" | "low"
}

export interface VoiceTurn {
  readonly id: TurnId
  readonly speakerId: SpeakerLabelId
  readonly startMs: number
  readonly endMs: number
  /** ASR/段原始文本 */
  readonly text: string
  /** 校对后文本；失败时回退为 text */
  readonly correctedText?: string
  readonly proofreadStatus?: "idle" | "checking" | "done" | "failed"
  readonly confidence?: "high" | "low"
}

export interface SilenceGap {
  readonly startMs: number
  readonly endMs: number
}

export type VoiceRecordBlockKind = "qa" | "dialogue" | "note" | "fallback"

export interface VoiceRecordBlock {
  readonly kind: VoiceRecordBlockKind
  readonly sourceTurnIds: readonly TurnId[]
  /** kind=qa */
  readonly question?: string
  readonly answer?: string
  readonly confirmations?: readonly string[]
  /** kind=dialogue/note */
  readonly text?: string
  /** kind=fallback：拒绝原因（中文短原因/i18n key） */
  readonly reasons?: readonly string[]
}

export interface VoiceParagraphState {
  readonly status: "idle" | "processing" | "done" | "failed" | "skipped"
  readonly message?: string
}

export interface VoiceSessionDraft {
  readonly mode: VoiceMode
  readonly segments: readonly VoiceSegmentRecord[]
  readonly speakers: readonly SpeakerLabel[]
  readonly turns: readonly VoiceTurn[]
  readonly silences: readonly SilenceGap[]
  readonly rawStatus: "idle" | "separating" | "proofreading" | "ready" | "failed"
  readonly rawError?: string
  readonly recordStatus?: "idle" | "processing" | "ready" | "failed" | "unavailable"
  readonly recordError?: string
  readonly record?: readonly VoiceRecordBlock[]
  readonly roleMappingConfirmed?: boolean
}

export type SpeakerAssignmentConfidence = "high" | "low"

export interface SpeakerAssignment {
  readonly segmentId: SegmentId
  readonly speakerId: SpeakerLabelId
  readonly confidence: SpeakerAssignmentConfidence
}

export type SpeakerClusterStatus = "clustered" | "degraded"

export type SpeakerClusterDegradeReason =
  | "no_segments"
  | "invalid_segments"
  | "no_embeddings"
  | "too_many_segments"

export interface SpeakerClusterResult {
  readonly status: SpeakerClusterStatus
  /** 实际采用的聚类人数（无效配置回退后的值）。 */
  readonly presetSpeakers: number
  /** 预设人数配置无效并回退默认时置 true（配合 notice 提示）。 */
  readonly presetFallback: boolean
  readonly speakerCount: number
  /** 匿名说话人标签，顺序确定（按簇大小、最小 startMs 等）。 */
  readonly speakers: readonly SpeakerLabel[]
  /** 按时间顺序（startMs, endMs, id）排列；降级时为空，不伪造归属。 */
  readonly assignments: readonly SpeakerAssignment[]
  readonly degradedReason?: SpeakerClusterDegradeReason
  readonly notice?: string
}

export interface PresetSpeakersResolution {
  readonly count: number
  readonly requested?: number
  readonly fallback: boolean
  readonly notice?: string
}
