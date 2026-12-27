import type { SpeakerLabel, VoiceRecordBlock, VoiceSessionDraft, VoiceTurn } from "./voice-session-types"

/**
 * 031 T016 · 多模式语音会话按层插入内容（纯函数，无 DOM/网络/store 依赖）。
 *
 * 稳定格式：
 * - `raw`：按会话轮次顺序逐行 `[mm:ss–mm:ss] 显示名：文本`，显示名取最新
 *   `roleLabel ?? label`，文本取 `correctedText ?? text`；空白轮次跳过；沉默缺口不输出任何文字。
 * - `record`：按整理块顺序以空行分隔：
 *   - `qa`：`问：…` / `答：…` / `确认说明：` + `- …`（空字段跳过，不伪造问答）；
 *   - `note`：`备注：…`；`dialogue`：原样 `text`；
 *   - `fallback`：`【该整理块未通过校验，已回退原始转写】` + 可选 `原因：…`（`；` 连接）+
 *     可选 `来源原始转写：`（按 sourceTurnIds 列出现存轮次原文；失效来源跳过）。
 */
export type 插入层 = "raw" | "record"

/** 毫秒 → `mm:ss`（≥1h 时 `h:mm:ss`）；非法/负值按 0。 */
export function 格式化时间(ms: number): string {
  const 总秒 = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  const 时 = Math.floor(总秒 / 3600)
  const 分 = Math.floor((总秒 % 3600) / 60)
  const 秒 = 总秒 % 60
  const 补 = (值: number) => String(值).padStart(2, "0")
  return 时 > 0 ? `${时}:${补(分)}:${补(秒)}` : `${补(分)}:${补(秒)}`
}

/** 原始层/插入文本显示名：已映射显示 `roleLabel`，否则匿名 `label`；缺失回退说话人 id（不伪造）。 */
export function 说话人显示名(说话人: SpeakerLabel | undefined, 回退id: string): string {
  if (说话人 === undefined) return 回退id
  const 角色名 = 说话人.roleLabel?.trim() ?? ""
  if (角色名 !== "") return 角色名
  return 说话人.label !== "" ? 说话人.label : 回退id
}

function 说话人表(会话: VoiceSessionDraft): Map<string, SpeakerLabel> {
  return new Map(会话.speakers.map((说话人) => [说话人.id, 说话人] as const))
}

function 轮次插入行(说话人们: Map<string, SpeakerLabel>, 轮次: VoiceTurn): string {
  const 文本 = 轮次.correctedText ?? 轮次.text
  if (文本.trim() === "") return ""
  const 显示名 = 说话人显示名(说话人们.get(轮次.speakerId), 轮次.speakerId)
  return `[${格式化时间(轮次.startMs)}–${格式化时间(轮次.endMs)}] ${显示名}：${文本}`
}

/** 原始转写插入文本：全部轮次按序，无沉默文字、不编造内容；全空白返回空串。 */
export function 原始层插入文本(会话: VoiceSessionDraft): string {
  const 说话人们 = 说话人表(会话)
  return 会话.turns
    .map((轮次) => 轮次插入行(说话人们, 轮次))
    .filter((行) => 行 !== "")
    .join("\n")
}

function 整理块插入文本(
  块: VoiceRecordBlock,
  说话人们: Map<string, SpeakerLabel>,
  轮次表: Map<string, VoiceTurn>,
): string {
  if (块.kind === "qa") {
    const 段们: string[] = []
    const 问 = 块.question ?? ""
    if (问.trim() !== "") 段们.push(`问：${问}`)
    const 答 = 块.answer ?? ""
    if (答.trim() !== "") 段们.push(`答：${答}`)
    const 确认们 = (块.confirmations ?? []).filter((确认) => 确认.trim() !== "")
    if (确认们.length > 0) {
      段们.push(`确认说明：\n${确认们.map((确认) => `- ${确认}`).join("\n")}`)
    }
    return 段们.join("\n")
  }
  if (块.kind === "note") {
    const 文本 = 块.text ?? ""
    return 文本.trim() === "" ? "" : `备注：${文本}`
  }
  if (块.kind === "dialogue") {
    const 文本 = 块.text ?? ""
    return 文本.trim() === "" ? "" : 文本
  }
  if (块.kind === "fallback") {
    const 原因们 = (块.reasons ?? []).filter((原因) => 原因.trim() !== "")
    const 来源行们: string[] = []
    for (const turnId of 块.sourceTurnIds) {
      const 轮次 = 轮次表.get(turnId)
      if (轮次 === undefined) continue
      const 行 = 轮次插入行(说话人们, 轮次)
      if (行 !== "") 来源行们.push(行)
    }
    const 段们 = ["【该整理块未通过校验，已回退原始转写】"]
    if (原因们.length > 0) 段们.push(`原因：${原因们.join("；")}`)
    if (来源行们.length > 0) 段们.push(`来源原始转写：\n${来源行们.join("\n")}`)
    return 段们.join("\n")
  }
  return ""
}

/** 整理稿插入文本：仅当会话带 `record` 块；块间空行分隔；全空返回空串。 */
export function 整理层插入文本(会话: VoiceSessionDraft): string {
  if (会话.record === undefined) return ""
  const 说话人们 = 说话人表(会话)
  const 轮次表 = new Map(会话.turns.map((轮次) => [轮次.id, 轮次] as const))
  return 会话.record
    .map((块) => 整理块插入文本(块, 说话人们, 轮次表))
    .filter((文本) => 文本 !== "")
    .join("\n\n")
}

/** 指定层当前是否可插入（单人口述不适用；raw 需 rawStatus ready 且有内容；record 需 ready 且有块）。 */
export function 层可插入(会话: VoiceSessionDraft | undefined, 层: 插入层): boolean {
  if (会话 === undefined || 会话.mode === "dictation") return false
  if (层 === "raw") return 会话.rawStatus === "ready" && 原始层插入文本(会话) !== ""
  if (层 === "record") {
    return (
      会话.recordStatus === "ready" &&
      会话.record !== undefined &&
      会话.record.length > 0 &&
      整理层插入文本(会话) !== ""
    )
  }
  return false
}
