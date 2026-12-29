import { createEffect, createMemo, createSignal, For, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import type { 拆分说话人选项 } from "./voice-speaker-cluster"
import type {
  按层插入结果,
  会话修正结果,
  角色指派,
  角色映射输入,
  插入层,
  整理块更新,
} from "./voice-draft-controller"
import { 层可插入, 格式化时间, 说话人显示名 } from "./voice-insert-content"
import type {
  SpeakerLabel,
  SpeakerLabelId,
  SpeakerRole,
  TurnId,
  VoiceRecordBlock,
  VoiceSessionDraft,
  VoiceTurn,
} from "./voice-session-types"

/**
 * 031 T014/T015/T016/T020 · 原始转写层 / 整理层 / 手动角色映射 / 说话人修正 / 原始轮次编辑 / 插入出口
 * （FR-010 / FR-011 / FR-012 / FR-013 / FR-014 / FR-015 / FR-016 / FR-017 / FR-018 /
 * FR-019 / FR-020 / FR-024 / FR-025 / FR-027 / FR-028）。
 *
 * 纯展示 + 命令回调：会话读写与过期保护全部由控制器负责（`applyRoleMapping` /
 * `renameSpeaker` / `mergeSpeakers` / `splitSpeaker` / `editTurn` / `generateRecord` /
 * `insertLayer` / `highlightTurn`），本组件不碰网络、不调用 `/record`、不写本地存储。
 *
 * 稳定槽位：
 * - `document-voice-raw-view`：轮次（`data-turn-id` / `data-highlighted` / 说话人 / 时间 /
 *   校对文本回退 / 校对失败标记 / 低置信提示 / 行内编辑）与沉默缺口（仅时间，不生成文字）；
 * - `document-voice-insert-record` / `document-voice-insert-raw`：按层插入整理稿/原始转写
 *   （未就绪禁用；错误显示在 `document-voice-insert-error`）；
 * - `document-voice-record-view`：整理层（`voice-record-block`：审讯 `qa` 问/答/确认说明、
 *   对话 `dialogue` 纪要正文 `voice-record-dialogue-text`、`note` 备注、`fallback` 拒绝原因与来源；
 *   每块来源 `voice-record-source` 可点击跳原始层）；
 * - `document-voice-organize-dialogue`：对话就绪后的显式「整理对话」入口（不自动调用 `/record`）；
 * - `document-voice-view-switch`：原始/整理双层切换（`data-view="raw"|"record"`）；
 * - `document-voice-record-status`：整理失败/过期提示与 `document-voice-record-retry`；
 * - `document-voice-role-mapping`：仅审讯就绪会话；匿名说话人手动映射角色（默认选项 +
 *   自定义输入）。未映射时只展示提示与原始层，不自动推断/不自动实名；
 * - `document-voice-speaker-actions`：说话人改名、合并、拆分与错误提示。
 */

export interface VoiceSessionViewProps {
  /** 当前会话草稿（响应式传入；本组件不直接读写 store）。 */
  session: VoiceSessionDraft
  /** 受控的来源轮次高亮 id；省略时内部自管本地高亮。 */
  highlightedTurnId?: TurnId
  /** 点击轮次切换高亮（父层可接到控制器 `highlightTurn`）。 */
  onHighlightTurn?: (turnId: TurnId | undefined) => void
  /** 手动角色映射确认（控制器 `applyRoleMapping`；T015 确认成功会自动触发整理）。 */
  onApplyRoleMapping: (mapping: 角色映射输入) => 会话修正结果
  /** 说话人改名（控制器 `renameSpeaker`）。 */
  onRenameSpeaker: (speakerId: SpeakerLabelId, label: string) => 会话修正结果
  /** 合并说话人（控制器 `mergeSpeakers`）。 */
  onMergeSpeakers: (fromSpeakerId: SpeakerLabelId, intoSpeakerId: SpeakerLabelId) => 会话修正结果
  /** 拆分轮次到新/已有说话人（控制器 `splitSpeaker`）。 */
  onSplitSpeaker: (turnId: TurnId, options?: 拆分说话人选项) => 会话修正结果
  /** 031 T015/T020：显式生成/重试整理稿（控制器 `generateRecord`；对话「整理对话」也走此回调）。 */
  onGenerateRecord?: () => 会话修正结果
  /** 031 T016：编辑原始轮次文本（控制器 `editTurn`）。 */
  onEditTurn: (turnId: TurnId, text: string) => 会话修正结果
  /** 031 T016/FR-023：编辑整理层块（控制器 `editRecordBlock`）。 */
  onEditRecordBlock?: (index: number, update: 整理块更新) => 会话修正结果
  /** 031 T018/FR-018：在整理层追加手动备注块（控制器 `addRecordNote`）。 */
  onAddRecordNote?: (text: string) => 会话修正结果
  /** 031 T016：插入原始转写（控制器 `insertLayer("raw")`；成功由父层收起面板）。 */
  onInsertRaw?: () => 按层插入结果
  /** 031 T016：插入整理稿（控制器 `insertLayer("record")`；成功由父层收起面板）。 */
  onInsertRecord?: () => 按层插入结果
}

type 默认角色选择 = "" | "investigator_a" | "investigator_b" | "suspect" | "custom"

interface 映射草稿项 {
  readonly choice: 默认角色选择
  readonly custom: string
  /** 自定义名称对应的语义角色；"" 表示尚未显式选择（不从文本推断）。 */
  readonly role: SpeakerRole | ""
}

interface 角色文案 {
  readonly investigatorA: string
  readonly investigatorB: string
  readonly suspect: string
  readonly customPlaceholder: string
}

const 空草稿项: 映射草稿项 = { choice: "", custom: "", role: "" }

const 钮类 =
  "flex h-7 cursor-pointer items-center rounded px-2 text-[13px] text-v2-text-text-base transition-colors hover:bg-v2-overlay-simple-overlay-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"

const 输入类 =
  "h-7 w-40 rounded border border-v2-border-border-strong bg-v2-background-bg-base px-2 text-[12px] text-v2-text-text-base"

const 选择类 =
  "h-7 rounded border border-v2-border-border-strong bg-v2-background-bg-base px-1 text-[12px] text-v2-text-text-base"

function 解析选择值(值: string): 默认角色选择 {
  if (值 === "investigator_a" || 值 === "investigator_b" || 值 === "suspect" || 值 === "custom") {
    return 值
  }
  return ""
}

function 从会话生成映射草稿(
  说话人们: readonly SpeakerLabel[],
  文案: 角色文案,
): Record<string, 映射草稿项> {
  const 表: Record<string, 映射草稿项> = {}
  for (const 说话人 of 说话人们) {
    const 角色名 = 说话人.roleLabel?.trim() ?? ""
    if (角色名 === "") {
      表[说话人.id] = { choice: "", custom: "", role: 说话人.role ?? "" }
      continue
    }
    if (角色名 === 文案.investigatorA && 说话人.role !== "suspect") {
      表[说话人.id] = { choice: "investigator_a", custom: "", role: "investigator" }
    } else if (角色名 === 文案.investigatorB && 说话人.role !== "suspect") {
      表[说话人.id] = { choice: "investigator_b", custom: "", role: "investigator" }
    } else if (角色名 === 文案.suspect && 说话人.role !== "investigator") {
      表[说话人.id] = { choice: "suspect", custom: "", role: "suspect" }
    } else {
      表[说话人.id] = { choice: "custom", custom: 角色名, role: 说话人.role ?? "" }
    }
  }
  return 表
}

function 有效指派(项: 映射草稿项 | undefined, 文案: 角色文案): 角色指派 | undefined {
  if (项 === undefined) return undefined
  if (项.choice === "investigator_a") {
    return { role: "investigator", roleLabel: 文案.investigatorA }
  }
  if (项.choice === "investigator_b") {
    return { role: "investigator", roleLabel: 文案.investigatorB }
  }
  if (项.choice === "suspect") return { role: "suspect", roleLabel: 文案.suspect }
  const 名 = 项.custom.trim()
  if (项.choice !== "custom" || 名 === "") return undefined
  // 自定义名称不改写语义角色：必须由用户显式选择 investigator/suspect/other，不按文本推断。
  if (项.role !== "investigator" && 项.role !== "suspect" && 项.role !== "other") {
    return undefined
  }
  return { role: 项.role, roleLabel: 名 }
}

interface 时间线轮次 {
  readonly kind: "turn"
  readonly startMs: number
  readonly order: number
  readonly turn: VoiceTurn
}

interface 时间线沉默 {
  readonly kind: "silence"
  readonly startMs: number
  readonly order: number
  readonly gap: { readonly startMs: number; readonly endMs: number }
}

type 时间线条目 = 时间线轮次 | 时间线沉默

export function VoiceSessionView(props: VoiceSessionViewProps): JSX.Element {
  const language = useLanguage()

  const 角色文案 = (): 角色文案 => ({
    investigatorA: language.t("voice.document.roleInvestigatorA"),
    investigatorB: language.t("voice.document.roleInvestigatorB"),
    suspect: language.t("voice.document.roleSuspect"),
    customPlaceholder: language.t("voice.document.roleCustomPlaceholder"),
  })

  const 说话人表 = createMemo(
    () => new Map(props.session.speakers.map((说话人) => [说话人.id, 说话人] as const)),
  )
  const 轮次表 = createMemo(
    () => new Map(props.session.turns.map((轮次) => [轮次.id, 轮次] as const)),
  )

  // 031 T015/T020：双层视图状态。审讯整理层就绪且角色映射已确认时默认整理层；对话整理
  // 就绪后仍默认原始层（用户可切换）。整理层不可显示时强制原始层。
  // 用户手动切层后保持其选择（除非当前不可用而被迫落回原始层）。
  const [用户层, 设用户层] = createSignal<"raw" | "record" | undefined>(undefined)
  const 整理层可显示 = () =>
    (props.session.mode === "interrogation" || props.session.mode === "dialogue") &&
    props.session.rawStatus === "ready" &&
    (props.session.mode !== "interrogation" || props.session.roleMappingConfirmed === true) &&
    (props.session.recordStatus === "ready" || props.session.recordStatus === "failed") &&
    props.session.record !== undefined
  const 当前层 = (): "raw" | "record" => {
    if (!整理层可显示()) return "raw"
    if (props.session.mode === "dialogue") return 用户层() ?? "raw"
    if (props.session.recordStatus !== "ready") return 用户层() ?? "raw"
    return 用户层() ?? "record"
  }
  const 显示层切换 = () =>
    props.session.rawStatus === "ready" &&
    props.session.speakers.length > 0 &&
    (props.session.mode === "interrogation" || 整理层可显示())
  const 切层 = (view: "raw" | "record") => {
    if (view === "record" && !整理层可显示()) return
    设用户层(view)
  }

  // 高亮（来源轮次）：受控 prop 优先；点击时同时更新本地与回调。
  const [本地高亮, 设本地高亮] = createSignal<TurnId | undefined>(undefined)
  createEffect(() => {
    设本地高亮(props.highlightedTurnId)
  })
  const 当前高亮 = () => props.highlightedTurnId ?? 本地高亮()
  function 切换高亮(turnId: TurnId) {
    const 下一个 = 当前高亮() === turnId ? undefined : turnId
    设本地高亮(下一个)
    props.onHighlightTurn?.(下一个)
  }

  /** 从整理块来源跳回原始层并高亮对应轮次；失效来源不跳转。 */
  function 跳到来源(turnId: TurnId) {
    if (!轮次表().has(turnId)) return
    设用户层("raw")
    设本地高亮(turnId)
    props.onHighlightTurn?.(turnId)
  }

  // 031 T016：原始轮次行内编辑（仅就绪会话可编辑；写入/过期由控制器 editTurn 负责）。
  const [编辑轮次id, 设编辑轮次id] = createSignal<TurnId | undefined>(undefined)
  const [编辑草稿, 设编辑草稿] = createSignal("")
  const [编辑错误, 设编辑错误] = createSignal<string | undefined>(undefined)
  createEffect(() => {
    const id = 编辑轮次id()
    if (id === undefined) return
    if (props.session.rawStatus !== "ready" || !轮次表().has(id)) {
      设编辑轮次id(undefined)
      设编辑草稿("")
      设编辑错误(undefined)
    }
  })
  function 开始编辑轮次(轮次: VoiceTurn) {
    if (props.session.rawStatus !== "ready") return
    设编辑轮次id(轮次.id)
    设编辑草稿(轮次.correctedText ?? 轮次.text)
    设编辑错误(undefined)
  }
  /** 控制器短原因（T013–T015 为中文）仅中文 locale 直接展示；其它 locale 统一走 i18n 兜底。 */
  function 本地化错误(
    原因: string | undefined,
    兜底键: "common.requestFailed" | "voice.error.insertFailed",
  ): string {
    const 文案 = 原因?.trim() ?? ""
    if (文案 === "") return language.t(兜底键)
    if (language.locale().startsWith("zh")) return 文案
    return /[\u4e00-\u9fff]/.test(文案) ? language.t(兜底键) : 文案
  }
  function 保存编辑轮次(turnId: TurnId) {
    const 结果 = props.onEditTurn(turnId, 编辑草稿())
    if (!结果.ok) {
      设编辑错误(本地化错误(结果.reason, "common.requestFailed"))
      return
    }
    设编辑轮次id(undefined)
    设编辑草稿("")
    设编辑错误(undefined)
  }
  function 取消编辑轮次() {
    设编辑轮次id(undefined)
    设编辑草稿("")
    设编辑错误(undefined)
  }

  // 031 I5 / FR-023：整理层块行内编辑与手动备注（写入/校验由控制器负责）。
  const [编辑块索引, 设编辑块索引] = createSignal<number | undefined>(undefined)
  const [编辑块问题, 设编辑块问题] = createSignal("")
  const [编辑块回答, 设编辑块回答] = createSignal("")
  const [编辑块确认, 设编辑块确认] = createSignal("")
  const [编辑块文本, 设编辑块文本] = createSignal("")
  const [编辑块错误, 设编辑块错误] = createSignal<string | undefined>(undefined)

  function 取消编辑整理块() {
    设编辑块索引(undefined)
    设编辑块问题("")
    设编辑块回答("")
    设编辑块确认("")
    设编辑块文本("")
    设编辑块错误(undefined)
  }
  createEffect(() => {
    const 索引 = 编辑块索引()
    if (索引 === undefined) return
    const 块们 = props.session.record
    if (
      props.session.recordStatus !== "ready" ||
      块们 === undefined ||
      索引 < 0 ||
      索引 >= 块们.length ||
      块们[索引]?.kind === "fallback"
    ) {
      取消编辑整理块()
    }
  })
  function 开始编辑整理块(索引: number, 块: VoiceRecordBlock) {
    if (props.session.recordStatus !== "ready" || 块.kind === "fallback") return
    设编辑块索引(索引)
    设编辑块问题(块.question ?? "")
    设编辑块回答(块.answer ?? "")
    设编辑块确认((块.confirmations ?? []).join("\n"))
    设编辑块文本(块.text ?? "")
    设编辑块错误(undefined)
  }
  function 保存编辑整理块(索引: number, 块: VoiceRecordBlock) {
    const 回调 = props.onEditRecordBlock
    if (回调 === undefined) return
    const 更新: 整理块更新 =
      块.kind === "qa"
        ? {
            question: 编辑块问题(),
            answer: 编辑块回答(),
            confirmations: 编辑块确认()
              .split(/\r?\n/)
              .map((项) => 项.trim())
              .filter((项) => 项 !== ""),
          }
        : { text: 编辑块文本() }
    const 结果 = 回调(索引, 更新)
    if (!结果.ok) {
      设编辑块错误(本地化错误(结果.reason, "common.requestFailed"))
      return
    }
    取消编辑整理块()
  }

  const [备注表单开, 设备注表单开] = createSignal(false)
  const [备注草稿, 设备注草稿] = createSignal("")
  const [备注错误, 设备注错误] = createSignal<string | undefined>(undefined)
  createEffect(() => {
    if (props.session.recordStatus !== "ready") {
      设备注表单开(false)
      设备注草稿("")
      设备注错误(undefined)
    }
  })
  function 开始添加备注() {
    if (props.session.recordStatus !== "ready") return
    设备注表单开(true)
    设备注草稿("")
    设备注错误(undefined)
  }
  function 取消添加备注() {
    设备注表单开(false)
    设备注草稿("")
    设备注错误(undefined)
  }
  function 保存手动备注() {
    const 回调 = props.onAddRecordNote
    if (回调 === undefined) return
    const 结果 = 回调(备注草稿())
    if (!结果.ok) {
      设备注错误(本地化错误(结果.reason, "common.requestFailed"))
      return
    }
    取消添加备注()
  }

  // 031 T016：按层插入出口（就绪判定与控制器共用 voice-insert-content 单一出处）。
  const 可插原始 = () => 层可插入(props.session, "raw")
  const 可插整理 = () => 层可插入(props.session, "record")
  const [插入错误, 设插入错误] = createSignal<string | undefined>(undefined)
  createEffect(() => {
    void props.session
    设插入错误(undefined)
  })
  function 执行按层插入(层: 插入层) {
    const 回调 = 层 === "raw" ? props.onInsertRaw : props.onInsertRecord
    if (回调 === undefined || !层可插入(props.session, 层)) return
    const 结果 = 回调()
    if (!结果.ok) {
      设插入错误(本地化错误(结果.reason, "voice.error.insertFailed"))
      return
    }
    设插入错误(undefined)
  }

  // 角色映射草稿：随会话说话人（id/label/role/roleLabel）变化同步；用户输入不回写会话。
  const [映射草稿, 设映射草稿] = createSignal<Record<string, 映射草稿项>>({})
  const 说话人签名 = () =>
    props.session.speakers
      .map((说话人) => `${说话人.id}\u0000${说话人.label}\u0000${说话人.role ?? ""}\u0000${说话人.roleLabel ?? ""}`)
      .join("\u0001")
  createEffect(() => {
    void 说话人签名()
    设映射草稿(从会话生成映射草稿(props.session.speakers, 角色文案()))
  })

  // 改名草稿：随会话说话人显示名同步。
  const [改名草稿, 设改名草稿] = createSignal<Record<string, string>>({})
  createEffect(() => {
    const 下: Record<string, string> = {}
    for (const 说话人 of props.session.speakers) {
      下[说话人.id] = 说话人显示名(说话人, 说话人.id)
    }
    设改名草稿(下)
  })

  // 合并/拆分选择：说话人/轮次变化后丢弃已失效的选项。
  const [合并来源, 设合并来源] = createSignal("")
  const [合并目标, 设合并目标] = createSignal("")
  createEffect(() => {
    const ids = new Set(props.session.speakers.map((说话人) => 说话人.id))
    if (!ids.has(合并来源())) 设合并来源("")
    if (!ids.has(合并目标())) 设合并目标("")
  })
  const [拆分轮次, 设拆分轮次] = createSignal("")
  const [拆分新标签, 设拆分新标签] = createSignal("")
  createEffect(() => {
    const ids = new Set(props.session.turns.map((轮次) => 轮次.id))
    if (!ids.has(拆分轮次())) 设拆分轮次("")
  })
  // 031 I4 + 2026-12-28：拆分位置。多段轮次给段边界；轮次原文带标点时额外给
  // 段内文本切分点（value="text:<charOffset>"，用于两人同时说话落在同一 VAD 段）。
  const [拆分位置, 设拆分位置] = createSignal("")
  const 拆分轮次语音段 = createMemo(() => {
    const 轮次 = 轮次表().get(拆分轮次())
    if (轮次 === undefined) return []
    return props.session.segments
      .filter((段) => 段.startMs >= 轮次.startMs && 段.endMs <= 轮次.endMs)
      .slice()
      .sort(
        (甲, 乙) =>
          甲.startMs - 乙.startMs ||
          甲.endMs - 乙.endMs ||
          (甲.id < 乙.id ? -1 : 甲.id > 乙.id ? 1 : 0),
      )
  })
  const 拆分候选位置 = createMemo(() => {
    const 轮次 = 轮次表().get(拆分轮次())
    if (轮次 === undefined) return []
    const 候选: Array<{ readonly value: string; readonly label: string }> = []
    for (const 段 of 拆分轮次语音段().slice(1)) {
      候选.push({
        value: String(段.startMs),
        label: `${格式化时间(段.startMs)} · ${段.text.trim().slice(0, 16)}`,
      })
    }
    const 文本 = 轮次.text
    for (let i = 0; i < 文本.length; i++) {
      if (!"。！？；，、!?;,".includes(文本[i])) continue
      const offset = i + 1
      if (offset <= 0 || offset >= 文本.length) continue
      候选.push({
        value: `text:${offset}`,
        label: `段内第${offset}字 · ${文本.slice(Math.max(0, offset - 8), offset)}｜${文本.slice(offset, offset + 8)}`,
      })
    }
    return 候选
  })
  createEffect(() => {
    const 可选 = 拆分候选位置().map((项) => 项.value)
    if (!可选.includes(拆分位置())) 设拆分位置("")
  })

  const [映射错误, 设映射错误] = createSignal<string | undefined>(undefined)
  const [说话人错误, 设说话人错误] = createSignal<string | undefined>(undefined)
  const [整理命令错误, 设整理命令错误] = createSignal<string | undefined>(undefined)

  /** 031 T015/T020：整理失败 / 过期 / 未映射提示（使用既有 i18n key 或控制器中文提示）。 */
  const 整理状态 = (): { kind: "failed" | "idle" | "unavailable"; text: string } | undefined => {
    if (
      (props.session.mode !== "interrogation" && props.session.mode !== "dialogue") ||
      props.session.rawStatus !== "ready"
    ) {
      return undefined
    }
    const 状态 = props.session.recordStatus
    if (状态 === "failed") {
      const 错误 = props.session.recordError?.trim() ?? ""
      return {
        kind: "failed",
        text: 错误 !== "" ? 错误 : language.t("voice.document.recordFailed"),
      }
    }
    if (状态 === "idle") return { kind: "idle", text: language.t("voice.document.recordExpired") }
    if (状态 === "unavailable" && props.session.mode === "interrogation") {
      return { kind: "unavailable", text: language.t("voice.document.recordUnavailable") }
    }
    return undefined
  }

  const 整理可重试 = () =>
    props.session.rawStatus === "ready" &&
    props.session.speakers.length > 0 &&
    (props.session.mode === "interrogation"
      ? props.session.roleMappingConfirmed === true
      : props.session.mode === "dialogue")

  const 显示整理对话 = () =>
    props.session.mode === "dialogue" &&
    props.session.rawStatus === "ready" &&
    props.session.speakers.length > 0

  function 执行重试() {
    if (props.onGenerateRecord === undefined) return
    const 结果 = props.onGenerateRecord()
    if (!结果.ok) {
      设整理命令错误(结果.reason ?? language.t("voice.document.recordFailed"))
      return
    }
    设整理命令错误(undefined)
  }

  const 显示角色映射 = () =>
    props.session.mode === "interrogation" &&
    props.session.rawStatus === "ready" &&
    props.session.speakers.length > 0
  const 显示说话人操作 = () =>
    props.session.rawStatus === "ready" && props.session.speakers.length > 0

  const 映射角色集 = (): Set<SpeakerRole> | undefined => {
    if (props.session.speakers.length === 0) return undefined
    const 草稿表 = 映射草稿()
    const 文案 = 角色文案()
    const 角色们 = new Set<SpeakerRole>()
    for (const 说话人 of props.session.speakers) {
      const 指派 = 有效指派(草稿表[说话人.id], 文案)
      if (指派 === undefined) return undefined
      角色们.add(指派.role)
    }
    return 角色们
  }

  const 映射可提交 = () => {
    const 集合 = 映射角色集()
    if (集合 === undefined) return false
    return 集合.has("investigator") && 集合.has("suspect")
  }

  const 映射缺必要角色 = () => {
    const 集合 = 映射角色集()
    return 集合 !== undefined && !(集合.has("investigator") && 集合.has("suspect"))
  }

  function 设选择(speakerId: string, 原始值: string) {
    const 值 = 解析选择值(原始值)
    设映射草稿((旧) => {
      const 当前 = 旧[speakerId] ?? 空草稿项
      if (值 === "custom") {
        return { ...旧, [speakerId]: { choice: "custom", custom: 当前.custom, role: 当前.role } }
      }
      const role: SpeakerRole | "" =
        值 === "suspect" ? "suspect" : 值 === "" ? "" : "investigator"
      return { ...旧, [speakerId]: { choice: 值, custom: "", role } }
    })
  }

  function 设自定义(speakerId: string, 值: string) {
    设映射草稿((旧) => {
      const 当前 = 旧[speakerId] ?? 空草稿项
      if (值.trim() === "") {
        return {
          ...旧,
          [speakerId]: {
            choice: 当前.choice === "custom" ? "" : 当前.choice,
            custom: "",
            role: 当前.role,
          },
        }
      }
      // 自定义输入只替换显示名，保留已显式选的语义角色（未选则保持空，等待用户选择）；
      // 不从姓名文本推断角色（FR-014：不自动推断/不自动实名）。
      return {
        ...旧,
        [speakerId]: { choice: "custom", custom: 值, role: 当前.role },
      }
    })
  }

  function 设自定义语义(speakerId: string, 原始值: string) {
    const role: SpeakerRole | "" =
      原始值 === "investigator" || 原始值 === "suspect" || 原始值 === "other"
        ? 原始值
        : ""
    设映射草稿((旧) => {
      const 当前 = 旧[speakerId] ?? 空草稿项
      return { ...旧, [speakerId]: { ...当前, role } }
    })
  }

  function 确认映射() {
    const 文案 = 角色文案()
    const 草稿表 = 映射草稿()
    const 映射: Record<string, 角色指派> = {}
    const 角色们 = new Set<SpeakerRole>()
    for (const 说话人 of props.session.speakers) {
      const 指派 = 有效指派(草稿表[说话人.id], 文案)
      if (指派 === undefined) {
        设映射错误(language.t("voice.document.roleMappingPending"))
        return
      }
      映射[说话人.id] = 指派
      角色们.add(指派.role)
    }
    if (!角色们.has("investigator") || !角色们.has("suspect")) {
      设映射错误(language.t("voice.document.roleMappingNeedsRoles"))
      return
    }
    const 结果 = props.onApplyRoleMapping(映射)
    if (!结果.ok) {
      设映射错误(结果.reason ?? language.t("voice.document.roleMappingPending"))
      return
    }
    设映射错误(undefined)
  }

  function 执行改名(speakerId: string) {
    const 结果 = props.onRenameSpeaker(speakerId, 改名草稿()[speakerId] ?? "")
    if (!结果.ok) {
      设说话人错误(结果.reason ?? "说话人名称不能为空")
      return
    }
    设说话人错误(undefined)
  }

  function 执行合并() {
    const 结果 = props.onMergeSpeakers(合并来源(), 合并目标())
    if (!结果.ok) {
      设说话人错误(结果.reason ?? "无法合并说话人")
      return
    }
    设说话人错误(undefined)
  }

  function 执行拆分() {
    const 标签 = 拆分新标签().trim()
    const 位置 = 拆分位置()
    const 选项: { label?: string; fromMs?: number; textOffset?: number } = {}
    if (标签 !== "") 选项.label = 标签
    if (位置 !== "") {
      if (位置.startsWith("text:")) {
        const 偏移 = Number(位置.slice(5))
        if (!Number.isInteger(偏移)) {
          设说话人错误("拆分位置非法")
          return
        }
        选项.textOffset = 偏移
      } else {
        const 边界 = Number(位置)
        if (!Number.isFinite(边界)) {
          设说话人错误("拆分位置非法")
          return
        }
        选项.fromMs = 边界
      }
    }
    const 结果 = props.onSplitSpeaker(
      拆分轮次(),
      Object.keys(选项).length === 0 ? undefined : 选项,
    )
    if (!结果.ok) {
      设说话人错误(结果.reason ?? "无法拆分说话人")
      return
    }
    设说话人错误(undefined)
    设拆分新标签("")
    设拆分位置("")
  }

  const 时间线 = createMemo<readonly 时间线条目[]>(() => {
    const 轮次事件: 时间线轮次[] = props.session.turns.map((turn, 索引) => ({
      kind: "turn",
      startMs: turn.startMs,
      order: 索引,
      turn,
    }))
    const 沉默事件: 时间线沉默[] = props.session.silences.map((缺口, 索引) => ({
      kind: "silence",
      startMs: 缺口.startMs,
      order: props.session.turns.length + 索引,
      gap: 缺口,
    }))
    return [...轮次事件, ...沉默事件].sort(
      (甲, 乙) => 甲.startMs - 乙.startMs || 甲.order - 乙.order,
    )
  })

  /** 整理块来源轮次列表：展示最新说话人显示名，可点击跳原始层；失效来源降级提示；无来源（手动备注）不渲染。 */
  function 来源轮次列表(块: VoiceRecordBlock): JSX.Element {
    if (块.sourceTurnIds.length === 0) return <></>
    return (
      <div
        data-slot="voice-record-sources"
        class="flex flex-wrap items-center gap-1 text-[12px]"
      >
        <span class="text-v2-text-text-muted">
          {language.t("voice.document.sourceTurns")}
        </span>
        <For each={块.sourceTurnIds}>
          {(turnId) => (
            <Show
              when={轮次表().get(turnId)}
              fallback={
                <span
                  data-slot="voice-record-source-stale"
                  data-turn-id={turnId}
                  class="text-v2-text-text-muted"
                >
                  {language.t("voice.document.sourceStale")}
                </span>
              }
            >
              {(轮次) => {
                const 说话人 = () => 说话人表().get(轮次().speakerId)
                return (
                  <button
                    type="button"
                    data-slot="voice-record-source"
                    data-turn-id={turnId}
                    onMouseDown={(事件) => 事件.preventDefault()}
                    onClick={() => 跳到来源(turnId)}
                    class="cursor-pointer rounded border border-v2-border-border-strong px-1 text-[12px] text-v2-text-text-base transition-colors hover:bg-v2-overlay-simple-overlay-hover"
                  >
                    {`${说话人显示名(说话人(), 轮次().speakerId)} · ${格式化时间(轮次().startMs)}`}
                  </button>
                )
              }}
            </Show>
          )}
        </For>
      </div>
    )
  }

  return (
    <div class="flex flex-col gap-2">
      <Show when={显示整理对话()}>
        <div class="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-slot="document-voice-organize-dialogue"
            disabled={
              props.session.recordStatus === "processing" || props.onGenerateRecord === undefined
            }
            onMouseDown={(事件) => 事件.preventDefault()}
            onClick={执行重试}
            class={钮类}
          >
            {language.t("voice.document.organizeDialogue")}
          </button>
        </div>
      </Show>

      <Show when={显示层切换()}>
        <div
          data-slot="document-voice-view-switch"
          role="group"
          aria-label={`${language.t("voice.document.rawView")} / ${language.t("voice.document.recordView")}`}
          class="flex flex-wrap items-center gap-1"
        >
          <button
            type="button"
            data-view="raw"
            aria-pressed={当前层() === "raw"}
            onMouseDown={(事件) => 事件.preventDefault()}
            onClick={() => 切层("raw")}
            class={`${钮类} ${
              当前层() === "raw" ? "bg-v2-overlay-simple-overlay-hover text-v2-text-text-base" : ""
            }`}
          >
            {language.t("voice.document.rawView")}
          </button>
          <button
            type="button"
            data-view="record"
            aria-pressed={当前层() === "record"}
            disabled={!整理层可显示()}
            onMouseDown={(事件) => 事件.preventDefault()}
            onClick={() => 切层("record")}
            class={`${钮类} ${
              当前层() === "record"
                ? "bg-v2-overlay-simple-overlay-hover text-v2-text-text-base"
                : ""
            }`}
          >
            {language.t("voice.document.recordView")}
          </button>
        </div>
      </Show>

      <div data-slot="document-voice-session-inserts" class="flex flex-wrap items-center gap-1">
        <button
          type="button"
          data-slot="document-voice-insert-record"
          disabled={!可插整理() || props.onInsertRecord === undefined}
          onMouseDown={(事件) => 事件.preventDefault()}
          onClick={() => 执行按层插入("record")}
          class={钮类}
        >
          {language.t("voice.document.insertRecord")}
        </button>
        <button
          type="button"
          data-slot="document-voice-insert-raw"
          disabled={!可插原始() || props.onInsertRaw === undefined}
          onMouseDown={(事件) => 事件.preventDefault()}
          onClick={() => 执行按层插入("raw")}
          class={钮类}
        >
          {language.t("voice.document.insertRaw")}
        </button>
        <Show when={插入错误()}>
          {(错误) => (
            <span
              data-slot="document-voice-insert-error"
              role="alert"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {错误()}
            </span>
          )}
        </Show>
      </div>

      <Show when={整理状态()}>
        {(状态) => (
          <div class="flex flex-wrap items-center gap-2">
            <span
              data-slot="document-voice-record-status"
              data-status={状态().kind}
              role={状态().kind === "failed" ? "alert" : "status"}
              aria-live="polite"
              class={`text-[12px] ${
                状态().kind === "failed"
                  ? "text-v2-state-fg-danger"
                  : "text-v2-text-text-muted"
              }`}
            >
              {状态().text}
            </span>
            <Show
              when={
                (状态().kind === "failed" || 状态().kind === "idle") &&
                整理可重试() &&
                props.onGenerateRecord !== undefined
              }
            >
              <button
                type="button"
                data-slot="document-voice-record-retry"
                onMouseDown={(事件) => 事件.preventDefault()}
                onClick={执行重试}
                class={钮类}
              >
                {language.t("voice.document.recordRetry")}
              </button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={整理命令错误()}>
        {(错误) => (
          <span
            data-slot="document-voice-record-command-error"
            role="alert"
            class="text-[12px] text-v2-state-fg-danger"
          >
            {错误()}
          </span>
        )}
      </Show>

      <Show when={当前层() === "raw"}>
        <div data-slot="document-voice-raw-view" class="flex max-h-[40vh] flex-col gap-2 overflow-y-auto pr-1">
          <Show when={props.session.rawStatus === "failed"}>
            <div
              data-slot="document-voice-raw-error"
              role="status"
              aria-live="polite"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {props.session.rawError !== undefined && props.session.rawError.trim() !== ""
                ? props.session.rawError
                : language.t("voice.document.separateUnavailable")}
            </div>
          </Show>
          <For each={时间线()}>
            {(项) => {
              if (项.kind === "silence") {
                return (
                  <div
                    data-slot="voice-silence-gap"
                    data-start-ms={项.gap.startMs}
                    data-end-ms={项.gap.endMs}
                    class="px-2 py-1 text-[12px] text-v2-text-text-muted"
                  >
                    {language.t("voice.document.silenceGap", {
                      duration: 格式化时间(项.gap.endMs - 项.gap.startMs),
                    })}
                  </div>
                )
              }
              const 轮次 = 项.turn
              const 高亮 = () => 当前高亮() === 轮次.id
              const 说话人 = () => 说话人表().get(轮次.speakerId)
              const 低置信 = () =>
                轮次.confidence === "low" || 说话人()?.confidence === "low"
              return (
                <article
                  data-slot="voice-turn"
                  data-turn-id={轮次.id}
                  data-speaker-id={轮次.speakerId}
                  data-start-ms={轮次.startMs}
                  data-end-ms={轮次.endMs}
                  data-confidence={轮次.confidence ?? "high"}
                  data-proofread-status={轮次.proofreadStatus ?? "idle"}
                  data-highlighted={高亮() ? "true" : "false"}
                  onClick={() => 切换高亮(轮次.id)}
                  class={`flex cursor-pointer flex-col gap-1 rounded-md border border-v2-border-border-strong p-2 ${
                    高亮() ? "bg-v2-overlay-simple-overlay-hover" : ""
                  }`}
                >
                  <div class="flex flex-wrap items-center gap-2 text-[12px] text-v2-text-text-muted">
                    <span
                      data-slot="voice-turn-speaker"
                      data-role={说话人()?.role ?? ""}
                      class="font-medium text-v2-text-text-base"
                    >
                      {说话人显示名(说话人(), 轮次.speakerId)}
                    </span>
                    <span data-slot="voice-turn-time">
                      {格式化时间(轮次.startMs)}–{格式化时间(轮次.endMs)}
                    </span>
                  </div>
                  <Show
                    when={编辑轮次id() === 轮次.id}
                    fallback={
                      <p
                        data-slot="voice-turn-text"
                        class="whitespace-pre-wrap text-[13px] text-v2-text-text-base"
                      >
                        {轮次.correctedText ?? 轮次.text}
                      </p>
                    }
                  >
                    <div
                      class="flex flex-col gap-1"
                      onClick={(事件) => 事件.stopPropagation()}
                    >
                      <textarea
                        data-slot="voice-turn-edit-input"
                        data-turn-id={轮次.id}
                        rows={3}
                        value={编辑草稿()}
                        aria-label={`${language.t("voice.document.rawView")} ${轮次.id}`}
                        onInput={(事件) => 设编辑草稿(事件.currentTarget.value)}
                        class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                      />
                      <Show when={编辑错误()}>
                        {(错误) => (
                          <span
                            data-slot="voice-turn-edit-error"
                            role="alert"
                            class="text-[12px] text-v2-state-fg-danger"
                          >
                            {错误()}
                          </span>
                        )}
                      </Show>
                      <div class="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          data-slot="voice-turn-edit-save"
                          data-turn-id={轮次.id}
                          onMouseDown={(事件) => 事件.preventDefault()}
                          onClick={(事件) => {
                            事件.stopPropagation()
                            保存编辑轮次(轮次.id)
                          }}
                          class={钮类}
                        >
                          {language.t("common.save")}
                        </button>
                        <button
                          type="button"
                          data-slot="voice-turn-edit-cancel"
                          data-turn-id={轮次.id}
                          onMouseDown={(事件) => 事件.preventDefault()}
                          onClick={(事件) => {
                            事件.stopPropagation()
                            取消编辑轮次()
                          }}
                          class={钮类}
                        >
                          {language.t("common.cancel")}
                        </button>
                      </div>
                    </div>
                  </Show>
                  <Show when={轮次.proofreadStatus === "failed"}>
                    <span
                      data-slot="voice-turn-proofread-failed"
                      class="text-[12px] text-v2-state-fg-danger"
                    >
                      {language.t("voice.document.turnProofreadFailed")}
                    </span>
                  </Show>
                  <Show when={低置信()}>
                    <span
                      data-slot="voice-turn-low-confidence"
                      class="text-[12px] text-v2-state-fg-danger"
                    >
                      {language.t("voice.document.lowConfidence")}
                    </span>
                  </Show>
                  <Show when={props.session.rawStatus === "ready" && 编辑轮次id() !== 轮次.id}>
                    <div class="flex justify-end">
                      <button
                        type="button"
                        data-slot="voice-turn-edit"
                        data-turn-id={轮次.id}
                        onMouseDown={(事件) => 事件.preventDefault()}
                        onClick={(事件) => {
                          事件.stopPropagation()
                          开始编辑轮次(轮次)
                        }}
                        class={钮类}
                      >
                        {language.t("common.edit")}
                      </button>
                    </div>
                  </Show>
                </article>
              )
            }}
          </For>
        </div>
      </Show>

      <Show when={当前层() === "record"}>
        <div data-slot="document-voice-record-view" class="flex max-h-[40vh] flex-col gap-2 overflow-y-auto pr-1">
          <Show when={(props.session.record ?? []).some((块) => 块.kind === "fallback")}>
            <div
              data-slot="document-voice-record-partial"
              role="status"
              aria-live="polite"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {language.t("voice.document.recordPartial")}
            </div>
          </Show>
          <Show when={props.session.recordStatus === "ready" && props.onAddRecordNote !== undefined}>
            <div class="flex flex-col gap-1">
              <div class="flex justify-end">
                <button
                  type="button"
                  data-slot="document-voice-add-note"
                  onMouseDown={(事件) => 事件.preventDefault()}
                  onClick={开始添加备注}
                  class={钮类}
                >
                  {language.t("voice.document.addNote")}
                </button>
              </div>
              <Show when={备注表单开()}>
                <div class="flex flex-col gap-1 rounded-md border border-v2-border-border-strong p-2">
                  <textarea
                    data-slot="voice-record-note-input"
                    rows={2}
                    value={备注草稿()}
                    aria-label={language.t("voice.document.addNote")}
                    onInput={(事件) => 设备注草稿(事件.currentTarget.value)}
                    class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                  />
                  <Show when={备注错误()}>
                    {(错误) => (
                      <span
                        data-slot="voice-record-note-error"
                        role="alert"
                        class="text-[12px] text-v2-state-fg-danger"
                      >
                        {错误()}
                      </span>
                    )}
                  </Show>
                  <div class="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      data-slot="voice-record-note-save"
                      onMouseDown={(事件) => 事件.preventDefault()}
                      onClick={保存手动备注}
                      class={钮类}
                    >
                      {language.t("common.save")}
                    </button>
                    <button
                      type="button"
                      data-slot="voice-record-note-cancel"
                      onMouseDown={(事件) => 事件.preventDefault()}
                      onClick={取消添加备注}
                      class={钮类}
                    >
                      {language.t("common.cancel")}
                    </button>
                  </div>
                </div>
              </Show>
            </div>
          </Show>
          <For each={props.session.record ?? []}>
            {(块, 索引) => {
              const 序号 = 索引()
              const 正在编辑 = () => 编辑块索引() === 序号
              const 可编辑 = () =>
                块.kind !== "fallback" &&
                props.session.recordStatus === "ready" &&
                props.onEditRecordBlock !== undefined
              return (
                <article
                  data-slot="voice-record-block"
                  data-kind={块.kind}
                  data-block-index={序号}
                  data-source-turn-ids={块.sourceTurnIds.join(",")}
                  class={`flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2 ${
                    块.kind === "fallback" ? "bg-v2-overlay-simple-overlay-hover" : ""
                  }`}
                >
                  <Show when={块.kind === "qa"}>
                    <Show
                      when={正在编辑()}
                      fallback={
                        <div class="flex flex-col gap-1">
                          <div class="flex flex-col gap-0.5">
                            <span class="text-[12px] text-v2-text-text-muted">
                              {language.t("voice.document.blockQuestion")}
                            </span>
                            <p
                              data-slot="voice-record-question"
                              class="whitespace-pre-wrap text-[13px] text-v2-text-text-base"
                            >
                              {块.question}
                            </p>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <span class="text-[12px] text-v2-text-text-muted">
                              {language.t("voice.document.blockAnswer")}
                            </span>
                            <p
                              data-slot="voice-record-answer"
                              class="whitespace-pre-wrap text-[13px] text-v2-text-text-base"
                            >
                              {块.answer}
                            </p>
                          </div>
                          <Show when={(块.confirmations?.length ?? 0) > 0}>
                            <div
                              data-slot="voice-record-confirmations"
                              class="flex flex-col gap-0.5"
                            >
                              <span class="text-[12px] text-v2-text-text-muted">
                                {language.t("voice.document.blockConfirmation")}
                              </span>
                              <ul class="list-disc pl-4">
                                <For each={块.confirmations ?? []}>
                                  {(确认) => (
                                    <li
                                      data-slot="voice-record-confirmation"
                                      class="text-[13px] text-v2-text-text-base"
                                    >
                                      {确认}
                                    </li>
                                  )}
                                </For>
                              </ul>
                            </div>
                          </Show>
                        </div>
                      }
                    >
                      <div class="flex flex-col gap-1">
                        <label class="flex flex-col gap-0.5">
                          <span class="text-[12px] text-v2-text-text-muted">
                            {language.t("voice.document.blockQuestion")}
                          </span>
                          <textarea
                            data-slot="voice-record-edit-question"
                            rows={2}
                            value={编辑块问题()}
                            aria-label={language.t("voice.document.blockQuestion")}
                            onInput={(事件) => 设编辑块问题(事件.currentTarget.value)}
                            class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                          />
                        </label>
                        <label class="flex flex-col gap-0.5">
                          <span class="text-[12px] text-v2-text-text-muted">
                            {language.t("voice.document.blockAnswer")}
                          </span>
                          <textarea
                            data-slot="voice-record-edit-answer"
                            rows={3}
                            value={编辑块回答()}
                            aria-label={language.t("voice.document.blockAnswer")}
                            onInput={(事件) => 设编辑块回答(事件.currentTarget.value)}
                            class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                          />
                        </label>
                        <label class="flex flex-col gap-0.5">
                          <span class="text-[12px] text-v2-text-text-muted">
                            {language.t("voice.document.blockConfirmation")}
                          </span>
                          <textarea
                            data-slot="voice-record-edit-confirmations"
                            rows={2}
                            value={编辑块确认()}
                            aria-label={language.t("voice.document.blockConfirmation")}
                            onInput={(事件) => 设编辑块确认(事件.currentTarget.value)}
                            class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                          />
                        </label>
                      </div>
                    </Show>
                  </Show>
                  <Show when={块.kind === "dialogue"}>
                    <Show
                      when={正在编辑()}
                      fallback={
                        <div class="flex flex-col gap-0.5">
                          <span class="text-[12px] text-v2-text-text-muted">
                            {language.t("voice.document.dialogueSummary")}
                          </span>
                          <p
                            data-slot="voice-record-dialogue-text"
                            class="whitespace-pre-wrap text-[13px] text-v2-text-text-base"
                          >
                            {块.text}
                          </p>
                        </div>
                      }
                    >
                      <div class="flex flex-col gap-0.5">
                        <span class="text-[12px] text-v2-text-text-muted">
                          {language.t("voice.document.dialogueSummary")}
                        </span>
                        <textarea
                          data-slot="voice-record-edit-text"
                          rows={3}
                          value={编辑块文本()}
                          aria-label={language.t("voice.document.dialogueSummary")}
                          onInput={(事件) => 设编辑块文本(事件.currentTarget.value)}
                          class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                        />
                      </div>
                    </Show>
                  </Show>
                  <Show when={块.kind === "note"}>
                    <Show
                      when={正在编辑()}
                      fallback={
                        <div class="flex flex-col gap-0.5">
                          <span class="text-[12px] text-v2-text-text-muted">
                            {language.t("voice.document.blockNote")}
                          </span>
                          <p
                            data-slot="voice-record-note-text"
                            class="whitespace-pre-wrap text-[13px] text-v2-text-text-base"
                          >
                            {块.text}
                          </p>
                        </div>
                      }
                    >
                      <div class="flex flex-col gap-0.5">
                        <span class="text-[12px] text-v2-text-text-muted">
                          {language.t("voice.document.blockNote")}
                        </span>
                        <textarea
                          data-slot="voice-record-edit-text"
                          rows={3}
                          value={编辑块文本()}
                          aria-label={language.t("voice.document.blockNote")}
                          onInput={(事件) => 设编辑块文本(事件.currentTarget.value)}
                          class="w-full resize-y rounded border border-v2-border-border-strong bg-v2-background-bg-base p-2 text-[13px] text-v2-text-text-base"
                        />
                      </div>
                    </Show>
                  </Show>
                  <Show when={块.kind === "fallback"}>
                    <div data-slot="voice-record-fallback" class="flex flex-col gap-0.5">
                      <span
                        data-slot="voice-record-fallback-label"
                        class="text-[12px] text-v2-state-fg-danger"
                      >
                        {language.t("voice.document.recordFallback")}
                      </span>
                      <ul
                        data-slot="voice-record-fallback-reasons"
                        class="list-disc pl-4"
                      >
                        <For each={块.reasons ?? []}>
                          {(原因) => (
                            <li
                              data-slot="voice-record-fallback-reason"
                              class="text-[13px] text-v2-state-fg-danger"
                            >
                              {原因}
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                  </Show>
                  <Show when={正在编辑()}>
                    <div class="flex flex-col gap-1">
                      <Show when={编辑块错误()}>
                        {(错误) => (
                          <span
                            data-slot="voice-record-edit-error"
                            data-block-index={序号}
                            role="alert"
                            class="text-[12px] text-v2-state-fg-danger"
                          >
                            {错误()}
                          </span>
                        )}
                      </Show>
                      <div class="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          data-slot="voice-record-edit-save"
                          data-block-index={序号}
                          onMouseDown={(事件) => 事件.preventDefault()}
                          onClick={() => 保存编辑整理块(序号, 块)}
                          class={钮类}
                        >
                          {language.t("common.save")}
                        </button>
                        <button
                          type="button"
                          data-slot="voice-record-edit-cancel"
                          data-block-index={序号}
                          onMouseDown={(事件) => 事件.preventDefault()}
                          onClick={取消编辑整理块}
                          class={钮类}
                        >
                          {language.t("common.cancel")}
                        </button>
                      </div>
                    </div>
                  </Show>
                  <Show when={可编辑() && !正在编辑()}>
                    <div class="flex justify-end">
                      <button
                        type="button"
                        data-slot="voice-record-edit"
                        data-block-index={序号}
                        onMouseDown={(事件) => 事件.preventDefault()}
                        onClick={() => 开始编辑整理块(序号, 块)}
                        class={钮类}
                      >
                        {language.t("common.edit")}
                      </button>
                    </div>
                  </Show>
                  {来源轮次列表(块)}
                </article>
              )
            }}
          </For>
        </div>
      </Show>

      <Show when={显示角色映射()}>
        <section
          data-slot="document-voice-role-mapping"
          role="group"
          aria-label={language.t("voice.document.roleMapping")}
          class="flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-[13px] text-v2-text-text-base">
              {language.t("voice.document.roleMapping")}
            </span>
            <span class="text-[12px] text-v2-text-text-muted">
              {language.t("voice.document.roleMappingHint")}
            </span>
          </div>
          <Show when={!props.session.roleMappingConfirmed}>
            <span
              data-slot="document-voice-role-mapping-pending"
              role="status"
              aria-live="polite"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {language.t("voice.document.roleMappingPending")}
            </span>
          </Show>
          <Show when={映射缺必要角色()}>
            <span
              data-slot="document-voice-role-mapping-needs-roles"
              role="status"
              aria-live="polite"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {language.t("voice.document.roleMappingNeedsRoles")}
            </span>
          </Show>
          <div class="flex flex-col gap-2">
            <For each={props.session.speakers}>
              {(说话人) => (
                <div
                  data-slot="voice-role-mapping-row"
                  data-speaker-id={说话人.id}
                  class="flex flex-wrap items-center gap-2"
                >
                  <span data-slot="voice-role-mapping-speaker" class="text-[12px] text-v2-text-text-base">
                    {说话人.label}
                  </span>
                  <select
                    data-slot="voice-role-mapping-select"
                    data-speaker-id={说话人.id}
                    aria-label={`${说话人.label} ${language.t("voice.document.roleMapping")}`}
                    value={映射草稿()[说话人.id]?.choice ?? ""}
                    onChange={(事件) => 设选择(说话人.id, 事件.currentTarget.value)}
                    class={选择类}
                  >
                    <option value="">—</option>
                    <option value="investigator_a">{角色文案().investigatorA}</option>
                    <option value="investigator_b">{角色文案().investigatorB}</option>
                    <option value="suspect">{角色文案().suspect}</option>
                    <option value="custom">{角色文案().customPlaceholder}</option>
                  </select>
                  <input
                    type="text"
                    data-slot="voice-role-mapping-custom"
                    data-speaker-id={说话人.id}
                    value={映射草稿()[说话人.id]?.custom ?? ""}
                    placeholder={角色文案().customPlaceholder}
                    aria-label={`${说话人.label} ${角色文案().customPlaceholder}`}
                    onInput={(事件) => 设自定义(说话人.id, 事件.currentTarget.value)}
                    class={输入类}
                  />
                  <Show when={映射草稿()[说话人.id]?.choice === "custom"}>
                    <select
                      data-slot="voice-role-mapping-custom-role"
                      data-speaker-id={说话人.id}
                      aria-label={`${说话人.label} ${language.t("voice.document.roleMapping")}`}
                      value={映射草稿()[说话人.id]?.role ?? ""}
                      onChange={(事件) => 设自定义语义(说话人.id, 事件.currentTarget.value)}
                      class={选择类}
                    >
                      <option value="">—</option>
                      <option value="investigator">
                        {language.t("voice.document.roleInvestigator")}
                      </option>
                      <option value="suspect">{language.t("voice.document.roleSuspect")}</option>
                      <option value="other">{language.t("voice.document.roleOther")}</option>
                    </select>
                  </Show>
                </div>
              )}
            </For>
          </div>
          <Show when={映射错误()}>
            {(错误) => (
              <span
                data-slot="document-voice-role-mapping-error"
                role="alert"
                class="text-[12px] text-v2-state-fg-danger"
              >
                {错误()}
              </span>
            )}
          </Show>
          <div class="flex items-center gap-2">
            <button
              type="button"
              data-slot="document-voice-role-mapping-confirm"
              disabled={!映射可提交()}
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={确认映射}
              class={钮类}
            >
              {language.t("voice.document.roleMappingConfirm")}
            </button>
          </div>
        </section>
      </Show>

      <Show when={显示说话人操作()}>
        <section
          data-slot="document-voice-speaker-actions"
          class="flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2"
        >
          <div class="flex flex-col gap-2">
            <For each={props.session.speakers}>
              {(说话人) => (
                <div
                  data-slot="voice-speaker-row"
                  data-speaker-id={说话人.id}
                  class="flex flex-wrap items-center gap-2"
                >
                  <span data-slot="voice-speaker-current" class="text-[12px] text-v2-text-text-base">
                    {说话人显示名(说话人, 说话人.id)}
                  </span>
                  <Show when={说话人.confidence === "low"}>
                    <span
                      data-slot="voice-speaker-low-confidence"
                      data-speaker-id={说话人.id}
                      class="text-[12px] text-v2-state-fg-danger"
                    >
                      {language.t("voice.document.lowConfidence")}
                    </span>
                  </Show>
                  <input
                    type="text"
                    data-slot="voice-speaker-rename-input"
                    data-speaker-id={说话人.id}
                    value={改名草稿()[说话人.id] ?? 说话人显示名(说话人, 说话人.id)}
                    placeholder={language.t("voice.document.speakerRenamePlaceholder")}
                    aria-label={`${language.t("voice.document.speakerRename")} ${说话人显示名(说话人, 说话人.id)}`}
                    onInput={(事件) =>
                      设改名草稿((旧) => ({ ...旧, [说话人.id]: 事件.currentTarget.value }))
                    }
                    class={输入类}
                  />
                  <button
                    type="button"
                    data-slot="voice-speaker-rename"
                    data-speaker-id={说话人.id}
                    onMouseDown={(事件) => 事件.preventDefault()}
                    onClick={() => 执行改名(说话人.id)}
                    class={钮类}
                  >
                    {language.t("voice.document.speakerRename")}
                  </button>
                </div>
              )}
            </For>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <select
              data-slot="voice-speaker-merge-from"
              aria-label={language.t("voice.document.speakerMerge")}
              value={合并来源()}
              onChange={(事件) => 设合并来源(事件.currentTarget.value)}
              class={选择类}
            >
              <option value="">{language.t("voice.document.speakerMerge")}</option>
              <For each={props.session.speakers}>
                {(说话人) => (
                  <option value={说话人.id}>{说话人显示名(说话人, 说话人.id)}</option>
                )}
              </For>
            </select>
            <select
              data-slot="voice-speaker-merge-target"
              aria-label={language.t("voice.document.speakerMergeTarget")}
              value={合并目标()}
              onChange={(事件) => 设合并目标(事件.currentTarget.value)}
              class={选择类}
            >
              <option value="">{language.t("voice.document.speakerMergeTarget")}</option>
              <For each={props.session.speakers}>
                {(说话人) => (
                  <option value={说话人.id}>{说话人显示名(说话人, 说话人.id)}</option>
                )}
              </For>
            </select>
            <button
              type="button"
              data-slot="voice-speaker-merge"
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={执行合并}
              class={钮类}
            >
              {language.t("voice.document.speakerMerge")}
            </button>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <select
              data-slot="voice-speaker-split-turn"
              aria-label={language.t("voice.document.speakerSplit")}
              value={拆分轮次()}
              onChange={(事件) => 设拆分轮次(事件.currentTarget.value)}
              class={选择类}
            >
              <option value="">{language.t("voice.document.speakerSplit")}</option>
              <For each={props.session.turns}>
                {(轮次) => (
                  <option value={轮次.id}>
                    {`${轮次.id} · ${说话人显示名(说话人表().get(轮次.speakerId), 轮次.speakerId)} · ${格式化时间(轮次.startMs)}`}
                  </option>
                )}
              </For>
            </select>
            <Show when={拆分候选位置().length > 0}>
              <select
                data-slot="voice-speaker-split-point"
                aria-label={language.t("voice.document.speakerSplitPoint")}
                value={拆分位置()}
                onChange={(事件) => 设拆分位置(事件.currentTarget.value)}
                class={选择类}
              >
                <option value="">{language.t("voice.document.speakerSplitWhole")}</option>
                <For each={拆分候选位置()}>
                  {(项) => <option value={项.value}>{项.label}</option>}
                </For>
              </select>
            </Show>
            <input
              type="text"
              data-slot="voice-speaker-split-label"
              value={拆分新标签()}
              placeholder={language.t("voice.document.speakerRenamePlaceholder")}
              aria-label={language.t("voice.document.speakerSplit")}
              onInput={(事件) => 设拆分新标签(事件.currentTarget.value)}
              class={输入类}
            />
            <button
              type="button"
              data-slot="voice-speaker-split"
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={执行拆分}
              class={钮类}
            >
              {language.t("voice.document.speakerSplit")}
            </button>
          </div>

          <Show when={说话人错误()}>
            {(错误) => (
              <span
                data-slot="document-voice-speaker-error"
                role="alert"
                class="text-[12px] text-v2-state-fg-danger"
              >
                {错误()}
              </span>
            )}
          </Show>
        </section>
      </Show>
    </div>
  )
}
