/**
 * 语音转写的共享字面量与状态类型（025 T002）。
 *
 * 这里**只放类型与字面量，不放实现**：引擎在 T004、按钮 / 预览带 / 错误提示在 T005–T007。
 * 三处都引用这一份，避免各自写一套 phase 字符串。
 */

/** 一次语音输入的阶段。`error` 是终止态，具体原因看 `VoiceState.error` 指向的 i18n key。 */
export type VoicePhase = "idle" | "requesting_permission" | "connecting" | "recording" | "finalizing" | "error"

export interface VoiceState {
  phase: VoicePhase
  /** 失败时的 i18n key（`voice.error.*`）；界面负责翻译，引擎不产出成品文案。 */
  error?: string /* i18n key */
}

/** 服务端下发的语音功能开关（见 `Identity.features`）。只有显式 `true` 才算开。 */
export interface VoiceFeatures {
  voice?: boolean
}

/** 语音定稿校对的相位词表（025 扩展，2026-12-13）。`undefined` 表示清掉状态带。 */
export type ProofreadPhase = "checking" | "corrected" | "skipped" | "failed"

/**
 * 文档侧校对状态全集（030 扩展）：`idle` 无状态带，`unavailable` 表示未选模型、
 * 已保留原文；四相位与 025 的 `ProofreadPhase` 一致。
 */
export type VoiceProofreadStatus = "idle" | "checking" | "corrected" | "skipped" | "failed" | "unavailable"
