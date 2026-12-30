import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import type { dict as en } from "@/i18n/en"
import { currentProject } from "@/project/current-project"
import { showToast } from "@/utils/toast"
import { voiceCaptureCoordinator, type VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import { currentVoiceModel, type VoiceModelRef } from "@/voice/model-source"
import { createDiarizationApi, type DiarizationApi } from "@/voice/diarization-api"
import type { GlossaryApi } from "@/voice/glossary-api"
import { createProofreadApi, type ProofreadApi } from "@/voice/proofread-api"
import { createStructureApi, type StructureApi } from "@/voice/structure-api"
import type { VoiceRuntimeDeps } from "@/voice/support"
import type { ProofreadPhase, VoiceProofreadStatus } from "@/voice/types"
import { VoicePreviewStrip } from "@/voice/voice-preview-strip"
import { VoiceProofreadStrip } from "@/voice/voice-proofread-strip"
import {
  创建文档语音控制器,
  type 模式切换原因,
  type 按层插入结果,
  type 文档语音控制器,
  type 文档语音草稿存储,
  type 插入层,
} from "./voice-draft-controller"
import { 取语音草稿, 语音草稿字数, type VoiceMode, type VoiceParagraphState } from "./voice-draft-store"
import { VoiceGlossaryDialog } from "./voice-glossary-dialog"
import { VoiceSessionView } from "./voice-session-view"
import { 层可插入 } from "./voice-insert-content"
import {
  语音框最大字号,
  语音框最大高度比例,
  语音框最小字号,
  语音框最小高度,
  语音框字号,
  语音框高度,
  步进语音框字号,
  设语音框高度,
  设语音框字号,
} from "./voice-panel-prefs"

/**
 * 文档编辑语音面板（030 T009 / 契约 §6 / FR-003、FR-004、FR-008、FR-022）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 文档编辑语音输入。
 *
 * ## 结构
 *
 * - 收起态：`document-voice-entry` 入口（无草稿「🎤 语音输入」；有草稿「语音草稿待插入 · N 字」）
 *   与 `document-voice-mode-select` 三模式选择同处展示，用户可先选模式再点入口；
 *   无草稿点击入口 = 展开 + 按当前所选模式开始录音；有草稿点击入口 = 只展开（不自动录音）。
 * - 展开态：`document-voice-panel`，自上而下 状态槽（预览条 / 校对条互斥）、语音文本框、
 *   操作栏（话筒、A-/A+、清空、插入；全部原生 button + `onMouseDown preventDefault`，单行
 *   `flex-nowrap` + 横向滚动）。校对状态条文案取 T006 i18n key（单一来源，T012）。
 * - 被占用（协调器）时入口/话筒禁用并显示 `voice-capture-busy`，`title`/`aria-describedby` 指向它。
 *
 * ## 插入（T014）
 *
 * 插入统一走控制器 `insert()`（清草稿/失败 toast 都由控制器负责，`applyInsert` 转发给视图的
 * 正文写入）；采集忙碌阶段（申请权限/连接/录音/定稿）按钮禁用；本组件只在返回 `true` 时收起
 * 面板，失败保留面板与草稿。
 *
 * ## 计时
 *
 * T008 的 `elapsedMs()` 不是响应式信号，而 `VoicePreviewStrip` 需要持续刷新计时。这里在
 * 阶段为 `recording` / `finalizing` 时每 100ms 递增一个本地节拍信号驱动重读；离开阶段或
 * 卸载时清理间隔计时器（`#005-03`：cleanup 必须挂在 effect owner 上）。
 *
 * 真几何（拖动高度、50vh 上限、字体实际渲染）归真浏览器 e2e；happy-dom 只钉 style/类名。
 */

export interface DocumentVoiceProps {
  /** 文档路径，同时也是语音草稿 store 的键。 */
  path: string
  /** 注入控制器（测试/集成）；省略时按下方依赖创建真实控制器。 */
  controller?: 文档语音控制器
  /** 注入草稿存储（测试替身）；省略时读写模块级 `voice-draft-store`。 */
  store?: 文档语音草稿存储
  /** 以下四项仅在未注入 `controller` 时用于创建真实控制器。 */
  runtime?: VoiceRuntimeDeps
  createVoiceController?: (deps: VoiceControllerDeps) => VoiceController
  proofreadApi?: ProofreadApi
  /** 031：段落排版/整理客户端（测试注入；默认 `createStructureApi()`）。 */
  structureApi?: StructureApi
  /** 031：说话人分离会话查询客户端（测试注入；默认 `createDiarizationApi()`）。 */
  diarizationApi?: DiarizationApi
  /**
   * 031 I1 后续 / FR-028：显式专名词表（人名/地名/单位名等），透传控制器到校对/段落/整理请求；
   * 缺省或空数组不发送，内核仍合并环境词表 `OPENHIVE_VOICE_GLOSSARY`。
   */
  glossary?: readonly string[]
  /** 032：专有名词表客户端（测试/集成注入）；省略时弹窗按默认 `createGlossaryApi()` 创建。 */
  glossaryApi?: GlossaryApi
  /** 032：当前项目 ID（测试/集成注入）；省略时读取既有 `currentProject()?.id`。 */
  projectId?: string
  currentModel?: () => VoiceModelRef | undefined
  coordinator?: VoiceCaptureCoordinator
  /** 转发给控制器 `applyInsert`（T010/T014 接正文插入）。 */
  applyInsert?: (text: string) => boolean
  /** 中栏当前是否分屏；省略 = 裸挂（无分屏概念）。分屏变化会取消录音/在途校对并收起面板。 */
  split?: boolean
  /** 所在栏此刻是否可见（右栏收起为 false）；省略 = 可见。变为隐藏时取消录音/在途校对。 */
  paneVisible?: boolean
}

/** 校对状态 → i18n key（T006 单一来源；`idle` 不渲染状态条）。 */
const 校对文案键 = {
  checking: "voice.document.proofreadChecking",
  corrected: "voice.document.proofreadCorrected",
  skipped: "voice.document.proofreadSkipped",
  failed: "voice.proofread.failed",
  unavailable: "voice.document.proofreadUnavailable",
} as const satisfies Record<Exclude<VoiceProofreadStatus, "idle">, keyof typeof en>

/** 031 单人口述段落状态 → 既有校对状态条相位/文案（复用 `voice-proofread-strip` 槽）。 */
const 段落条相位 = {
  processing: "checking",
  done: "corrected",
  skipped: "skipped",
  failed: "failed",
} as const satisfies Record<Exclude<VoiceParagraphState["status"], "idle">, ProofreadPhase>

const 段落文案键 = {
  processing: "voice.document.paragraphProcessing",
  done: "voice.document.paragraphDone",
  skipped: "voice.document.paragraphSkipped",
  failed: "voice.document.paragraphFailed",
} as const satisfies Record<Exclude<VoiceParagraphState["status"], "idle">, keyof typeof en>

const 钮类 =
  "flex h-7 cursor-pointer items-center rounded px-2 text-[13px] text-v2-text-text-muted transition-colors hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-v2-text-text-muted"

/** 操作栏按钮：单行不折行（FR-004 同一行）。 */
const 动作钮类 = `${钮类} shrink-0 whitespace-nowrap`

/** 031 模式选择项：选中为深色实底 + 高对比前景（非纯黑）；未选中保持静音文字与悬停叠层。 */
const 模式钮类 = (选中: boolean) =>
  `flex h-7 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg px-2 text-[13px] transition-colors disabled:cursor-default disabled:opacity-40 ${
    选中
      ? "bg-v2-background-bg-contrast font-medium text-v2-text-text-contrast hover:bg-v2-background-bg-contrast"
      : "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base disabled:hover:bg-transparent disabled:hover:text-v2-text-text-muted"
  }`

/** 031 三模式选择项（仅文档编辑态语音面板；文案取既有 i18n key）。 */
const 语音模式项 = [
  { mode: "dictation", 文案键: "voice.mode.dictation" },
  { mode: "dialogue", 文案键: "voice.mode.dialogue" },
  { mode: "interrogation", 文案键: "voice.mode.interrogation" },
] as const satisfies ReadonlyArray<{ mode: VoiceMode; 文案键: keyof typeof en }>

/** 每实例唯一的采集 owner 序号（data-model §4；同路径分屏也不可同时持有）。 */
let 实例序号 = 0
const 取ownerId = (path: string) => `document:${path}#${++实例序号}`

export function DocumentVoice(props: DocumentVoiceProps): JSX.Element {
  const language = useLanguage()
  // 032 T010：专有名词弹窗走既有 `useDialog()`（生产根节点 `app.tsx` 有 `DialogProvider`；
  // 缺 provider 时与仓库其余弹窗一致当场抛错，不静默降级）。
  const 词表对话框 = useDialog()
  const 项目ID = () => props.projectId ?? currentProject()?.id
  // 032 修复：弹窗挂在 DialogProvider 自己的 root 上，不随本组件 owner 自动销毁；
  // 这里显式持有句柄，在卸载/切文档/隐藏/收起面板时关闭，避免残留弹窗误写旧项目词表。
  const 词表弹窗: { 当前: { close: () => void } | undefined } = { 当前: undefined }
  const 关词表弹窗 = () => {
    const 句柄 = 词表弹窗.当前
    词表弹窗.当前 = undefined
    句柄?.close()
  }
  const 点专有名词 = () => {
    关词表弹窗()
    const 项目 = 项目ID()
    词表弹窗.当前 = 词表对话框.show(() => <VoiceGlossaryDialog api={props.glossaryApi} projectId={项目} />)
  }
  const [展开, 设展开] = createSignal(false)
  const [模式提示, 设模式提示] = createSignal<模式切换原因 | undefined>(undefined)
  const [录音提示, 设录音提示] = createSignal<"draft_pending" | undefined>(undefined)

  let 语音框: HTMLTextAreaElement | undefined

  /** 交给控制器的语音文本框选区/滚动适配器（T008 `draftView`）。 */
  const 草稿视图 = {
    getSelection: () =>
      语音框 ? { start: 语音框.selectionStart, end: 语音框.selectionEnd } : undefined,
    setSelection: (范围: { start: number; end: number }) => {
      const 框 = 语音框
      if (!框) return
      const 长 = 框.value.length
      const start = Math.max(0, Math.min(长, 范围.start))
      const end = Math.max(start, Math.min(长, 范围.end))
      框.setSelectionRange(start, end)
    },
    scrollToEnd: () => {
      const 框 = 语音框
      if (!框) return
      框.scrollTop = 框.scrollHeight
    },
  }

  /**
   * 拖动高度写回偏好（FR-008 / research D8）。
   *
   * 原生 `resize-y` 只改 DOM 的即时高度；没有 ResizeObserver 时偏好信号仍是旧值，重挂/切换
   * 文档就丢。这里观察文本框尺寸，把**用户拖动后的边框盒高度**写回 `语音框高度` 信号
   * （setter 自己钳到 64–50vh）。判据：
   * - 零/非法高度忽略（隐藏或未布局，不把偏好写成 0）；
   * - 实测等于当前偏好（初始 observe / 程序化改高度 / 我们刚写回后再次回调）直接忽略，
   *   避免信号 → style → 观察器 的反馈回路；
   * - 读 border-box（`borderBoxSize`，回退 `offsetHeight`），不用 `contentRect` 以免把
   *   padding/border 扣掉后越写越小（textarea 有 `p-3` 与边框）。
   */
  let 高度观察器: ResizeObserver | undefined

  const 断开高度观察器 = () => {
    高度观察器?.disconnect()
    高度观察器 = undefined
  }

  const 读实测高度 = (条目: ResizeObserverEntry, 框: HTMLTextAreaElement): number => {
    const 边框盒 = 条目.borderBoxSize?.[0]
    if (边框盒 && Number.isFinite(边框盒.blockSize) && 边框盒.blockSize > 0) return Math.round(边框盒.blockSize)
    if (框.offsetHeight > 0) return Math.round(框.offsetHeight)
    const 内容高 = 条目.contentRect?.height
    return typeof 内容高 === "number" && Number.isFinite(内容高) && 内容高 > 0 ? Math.round(内容高) : 0
  }

  const 绑定高度观察器 = (框: HTMLTextAreaElement) => {
    断开高度观察器()
    if (typeof ResizeObserver === "undefined") return
    const 观察器 = new ResizeObserver((条目们) => {
      const 条目 = 条目们.find((项) => 项.target === 框) ?? 条目们[条目们.length - 1]
      if (!条目) return
      const 实测 = 读实测高度(条目, 框)
      if (实测 <= 0) return
      const 偏好 = 语音框高度()
      if (实测 === 偏好) return
      // 视口缩小导致 CSS `max-h-[50vh]` 把实际高度钳到 50vh 时，不能把这个「被钳后的高度」
      // 当成用户拖动写回偏好（否则窗口恢复后偏好永久变小）。判据：实测顶在视口上限，且
      // 已存偏好比它大 ⇒ 视口引起，保留偏好。用户真拖到上限时偏好 <= 实测，仍正常写回。
      const 视口上限 = Math.max(
        语音框最小高度,
        Math.floor((typeof window === "undefined" ? 0 : window.innerHeight) * 语音框最大高度比例),
      )
      if (实测 >= 视口上限 - 1 && 偏好 > 实测) return
      设语音框高度(实测)
    })
    观察器.observe(框)
    高度观察器 = 观察器
  }

  const 控制器 = createMemo<文档语音控制器>(() => {
    const 注入 = props.controller
    if (注入) return 注入
    const 路径 = props.path
    return 创建文档语音控制器({
      path: 路径,
      ownerId: 取ownerId(路径),
      coordinator: props.coordinator ?? voiceCaptureCoordinator,
      runtime: props.runtime,
      createVoiceController: props.createVoiceController,
      proofreadApi: props.proofreadApi ?? createProofreadApi(),
      structureApi: props.structureApi ?? createStructureApi(),
      diarizationApi: props.diarizationApi ?? createDiarizationApi(),
      currentModel: props.currentModel ?? currentVoiceModel,
      toast: (key) => showToast(language.t(key as Parameters<typeof language.t>[0])),
      applyInsert: (text) => (props.applyInsert ? props.applyInsert(text) : false),
      store: props.store,
      draftView: 草稿视图,
      ...(props.glossary === undefined ? {} : { glossary: props.glossary }),
    })
  })

  /** 031 I6：统一走控制器 toggleRecording 返回值；多模式有未插入草稿时显示拒绝提示。 */
  const 启动录音 = () => {
    const 结果 = 控制器().toggleRecording()
    if (结果.ok) {
      设录音提示(undefined)
      return
    }
    if (结果.reason === "draft_pending") 设录音提示("draft_pending")
  }

  // 生命周期：切换文档 / 路径变化 / 卸载时取消录音与在途校对并释放采集权（草稿保留）。
  createEffect(() => {
    const 当前 = 控制器()
    onCleanup(() => 当前.cancelForLifecycle())
  })

  // FR-016：分屏变化或所在栏被隐藏（右栏收起 display:none，节点不摘）时，同样必须取消当前
  // 录音/在途校对、收起面板并释放采集权，草稿保留。裸挂（未传 split/paneVisible）不触发。
  const 栏状态键 = () => `${props.split === undefined ? "无" : props.split ? "分" : "合"}|${props.paneVisible === false ? "隐" : "显"}`
  createEffect(
    on(
      栏状态键,
      (当前, 之前) => {
        const 分屏变了 = 当前.split("|")[0] !== 之前?.split("|")[0]
        const 被隐藏 = 当前.endsWith("|隐")
        if (!分屏变了 && !被隐藏) return
        控制器().cancelForLifecycle()
        设展开(false)
        关词表弹窗()
      },
      { defer: true },
    ),
  )

  // 切换文档：面板收起（本地展开状态不跨文档保留），清掉上一文档的模式提示。
  createEffect(
    on(
      () => props.path,
      () => {
        设展开(false)
        设模式提示(undefined)
        关词表弹窗()
      },
      { defer: true },
    ),
  )

  // 面板收起 / 组件卸载时断开高度观察器（重新展开会由 ref 重新绑定）。
  createEffect(() => {
    if (!展开()) {
      断开高度观察器()
      关词表弹窗()
    }
  })
  onCleanup(断开高度观察器)
  onCleanup(关词表弹窗)

  // T008 elapsedMs 非响应式：录音/定稿期间每 100ms 滴答一次驱动重读，离开阶段或卸载即清理。
  const [计时滴, 设计时滴] = createSignal(0)
  const 计时中 = createMemo(() => {
    const phase = 控制器().state().phase
    return phase === "recording" || phase === "finalizing"
  })
  createEffect(() => {
    if (!计时中()) return
    const id = setInterval(() => 设计时滴((n) => n + 1), 100)
    onCleanup(() => clearInterval(id))
  })
  const 耗时 = () => {
    计时滴()
    return 控制器().elapsedMs()
  }

  const 入口提示id = `document-voice-entry-busy-${createUniqueId()}`
  const 面板提示id = `document-voice-panel-busy-${createUniqueId()}`
  const 只读提示id = `document-voice-readonly-${createUniqueId()}`

  const 草稿 = () => (props.store ? props.store.get(props.path) : 取语音草稿(props.path))
  const 草稿文本 = () => 草稿()?.text ?? ""
  const 阶段 = () => 控制器().state().phase
  const 录音阶段 = () => {
    const phase = 阶段()
    return phase === "recording" || phase === "finalizing"
  }
  const 占用 = () => 控制器().blocked()
  const 占用提示 = () => language.t("voice.capture.busy")

  const 入口文案 = () => {
    const 文本 = 草稿文本()
    if (文本 !== "") return language.t("voice.document.pending", { n: 语音草稿字数(文本) })
    return `🎤 ${language.t("voice.button.label")}`
  }

  const 点入口 = () => {
    if (占用()) return
    const 有草稿 = 草稿文本() !== ""
    设展开(true)
    if (!有草稿) 启动录音()
  }

  const 话筒禁用 = () => 阶段() === "finalizing" || 占用()
  const 话筒文案 = () => {
    const phase = 阶段()
    if (phase === "finalizing") return language.t("voice.preview.finalizing")
    if (phase === "recording") return language.t("voice.document.stop")
    return language.t("voice.document.start")
  }
  const 点话筒 = () => {
    if (话筒禁用()) return
    启动录音()
  }

  const 缩小字号 = () => 设语音框字号(步进语音框字号(语音框字号(), -1))
  const 放大字号 = () => 设语音框字号(步进语音框字号(语音框字号(), 1))

  const 点清空 = () => 控制器().clear()

  const 采集忙碌 = () => {
    const phase = 阶段()
    return (
      phase === "requesting_permission" ||
      phase === "connecting" ||
      phase === "recording" ||
      phase === "finalizing"
    )
  }

  // 031 模式选择（FR-001/FR-003）：读 controller().mode()；切换结果拒绝时保持原模式与草稿。
  const 当前模式 = () => 控制器().mode()
  const 转写只读 = () => 控制器().transcriptReadOnly()
  const 有未插入草稿 = () => 草稿文本() !== "" || 控制器().session() !== undefined

  const 点模式 = (next: VoiceMode) => {
    if (采集忙碌()) return
    const 结果 = 控制器().setMode(next)
    if (结果.ok) {
      设模式提示(undefined)
      return
    }
    设模式提示(结果.reason)
  }

  const 模式提示文案 = () => {
    if (采集忙碌()) return language.t("voice.document.modeRecordingLocked")
    const 原因 = 模式提示()
    if (原因 === "draft_pending") return language.t("voice.document.modeSwitchBlocked")
    if (原因 === "recording") return language.t("voice.document.modeRecordingLocked")
    return undefined
  }

  // 提示只在原因仍成立时保留：草稿被清空/插入或离开录音态后自动清除，避免残留假提示。
  createEffect(() => {
    const 原因 = 模式提示()
    if (原因 === undefined) return
    if (原因 === "draft_pending" && !有未插入草稿()) 设模式提示(undefined)
    if (原因 === "recording" && !采集忙碌()) 设模式提示(undefined)
  })

  // 031 I6：新录音拒绝提示同样随草稿插入/清空自动消失。
  createEffect(() => {
    if (录音提示() !== undefined && !有未插入草稿()) 设录音提示(undefined)
  })

  // 组合中 / 待定稿未冲刷时不允许插入（控制器 `canInsert()` 的同一判据；不丢已识别 final）。
  const 插入禁用 = () => 草稿文本() === "" || 采集忙碌() || !控制器().canInsert()
  const 点插入 = () => {
    if (插入禁用()) return
    if (控制器().insert()) 设展开(false)
  }

  /** 031 T016：按层插入（raw/record）；成功由控制器清草稿/会话，面板按既有流程收起。 */
  const 点插入层 = (层: 插入层): 按层插入结果 => {
    const 结果 = 控制器().insertLayer(层)
    if (结果.ok) 设展开(false)
    return 结果
  }

  const 校对显示 = () => {
    const 校对 = 草稿()?.proofread
    const 状态 = 校对?.status ?? "idle"
    if (状态 === "idle") return undefined
    if (状态 === "checking" && 校对?.progress) {
      const { done, total } = 校对.progress
      return {
        phase: 状态,
        text: language.t("voice.document.proofreadProgress", { done, total }),
      }
    }
    return { phase: 状态, text: language.t(校对文案键[状态]) }
  }

  // 031：单人口述段落进度/失败提示复用既有校对状态条；多模式不显示段落状态。
  const 段落显示 = () => {
    if (当前模式() !== "dictation") return undefined
    const 状态 = 控制器().paragraphState()?.status ?? "idle"
    if (状态 === "idle") return undefined
    return { phase: 段落条相位[状态], text: language.t(段落文案键[状态]) }
  }

  /** 状态槽互斥：段落阶段优先于校对完成态，均复用同一个校对状态条槽位。 */
  const 状态条显示 = () => 段落显示() ?? 校对显示()

  /** 031 T014：多模式会话视图（dictation/无会话不显示；右栏无此组件）。 */
  const 会话视图 = () => {
    const 当前会话 = 控制器().session()
    if (当前会话 === undefined || 当前会话.mode === "dictation") return undefined
    return 当前会话
  }

  /**
   * 031 T016 修复：通用插入槽在多模式会话下仅在两个按层出口均不可插时保留。
   * 例：分离失败降级保留实时文本（rawStatus=failed、无 turns），按层出口全禁用，
   * 仍有单人口述风格「插入」出口把降级实时文本写入正文（FR-019/FR-021）。
   */
  const 显示通用插入 = () => {
    const 当前会话 = 会话视图()
    if (当前会话 === undefined) return true
    return !层可插入(当前会话, "raw") && !层可插入(当前会话, "record")
  }

  /** 031 T014/T015：分离/校对/整理阶段状态（既有 i18n key）。 */
  const 会话阶段文案 = () => {
    const 当前会话 = 会话视图()
    if (当前会话 === undefined) return undefined
    if (当前会话.rawStatus === "separating") return language.t("voice.document.separating")
    if (当前会话.rawStatus === "proofreading") {
      const 总数 = 当前会话.turns.length
      const 完成 = 当前会话.turns.filter(
        (轮次) => 轮次.proofreadStatus === "done" || 轮次.proofreadStatus === "failed",
      ).length
      return 总数 > 0
        ? language.t("voice.document.proofreadProgress", { done: 完成, total: 总数 })
        : language.t("voice.document.proofreadChecking")
    }
    if (当前会话.recordStatus === "processing") {
      return language.t(
        当前会话.mode === "interrogation"
          ? "voice.document.structuringInterrogation"
          : "voice.document.structuringDialogue",
      )
    }
    return undefined
  }

  /** 031 三模式选择（收起态入口区与展开面板共用；仅文档编辑态 DocumentVoice 内使用）。 */
  const 模式选择区 = () => (
    <div
      data-slot="document-voice-mode-select"
      role="group"
      aria-label={language.t("voice.mode.label")}
      class="flex flex-nowrap items-center gap-1 overflow-x-auto"
    >
      <For each={语音模式项}>
        {(项) => (
          <button
            type="button"
            data-mode={项.mode}
            aria-pressed={当前模式() === 项.mode}
            disabled={采集忙碌()}
            onMouseDown={(事件) => 事件.preventDefault()}
            onClick={() => 点模式(项.mode)}
            class={模式钮类(当前模式() === 项.mode)}
          >
            {language.t(项.文案键)}
          </button>
        )}
      </For>
    </div>
  )

  const 模式提示区 = () => (
    <Show when={模式提示文案()}>
      {(文案) => (
        <span
          data-slot="document-voice-mode-hint"
          role="status"
          aria-live="polite"
          class="text-[12px] text-v2-state-fg-danger"
        >
          {文案()}
        </span>
      )}
    </Show>
  )

  return (
    <>
      <Show when={!展开()}>
        <div class="flex flex-col gap-1 py-2">
          <div class="flex flex-wrap items-center gap-2">
            {模式选择区()}
            <button
              type="button"
              data-slot="document-voice-entry"
              aria-label={入口文案()}
              title={占用() ? 占用提示() : undefined}
              aria-describedby={占用() ? 入口提示id : undefined}
              disabled={占用()}
              onClick={点入口}
              class={钮类}
            >
              {入口文案()}
            </button>
            <Show when={占用()}>
              <span id={入口提示id} data-slot="voice-capture-busy" class="text-[12px] text-v2-state-fg-danger">
                {占用提示()}
              </span>
            </Show>
          </div>
          {模式提示区()}
        </div>
      </Show>

      <Show when={展开()}>
        <div
          data-slot="document-voice-panel"
          class="flex w-full shrink-0 flex-col gap-2 rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-2"
        >
          {/* 031 模式选择：仅文档编辑态语音面板；录音忙碌阶段禁用并提示先停止。 */}
          {模式选择区()}
          {模式提示区()}
          <Show when={录音提示() === "draft_pending"}>
            <span
              data-slot="document-voice-recording-hint"
              role="status"
              aria-live="polite"
              class="text-[12px] text-v2-state-fg-danger"
            >
              {language.t("voice.document.newRecordingBlocked")}
            </span>
          </Show>

          {/* 状态槽互斥：录音/定稿只显示预览条；其余阶段才按校对态显示校对条。 */}
          <Show when={录音阶段()}>
            <VoicePreviewStrip
              phase={阶段() === "finalizing" ? "finalizing" : "recording"}
              stable={控制器().preview().stable}
              volatile={控制器().preview().volatile}
              elapsedMs={耗时()}
              onCancel={() => 控制器().cancelRecording()}
            />
          </Show>
          <Show when={!录音阶段() && 状态条显示()}>
            {(信息) => <VoiceProofreadStrip phase={信息().phase} text={信息().text} />}
          </Show>
          <Show when={!录音阶段() && 会话阶段文案()}>
            {(文案) => (
              <span
                data-slot="document-voice-session-status"
                role="status"
                aria-live="polite"
                class="text-[12px] text-v2-text-text-muted"
              >
                {文案()}
              </span>
            )}
          </Show>

          <textarea
            data-slot="document-voice-text"
            ref={(el) => {
              语音框 = el
              绑定高度观察器(el)
            }}
            value={草稿文本()}
            placeholder={language.t("voice.document.placeholder")}
            readOnly={转写只读()}
            aria-readonly={转写只读() ? "true" : undefined}
            aria-describedby={转写只读() ? 只读提示id : undefined}
            style={{ height: `${语音框高度()}px`, "font-size": `${语音框字号()}px` }}
            class="w-full resize-y min-h-16 max-h-[50vh] rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-3 font-sans text-v2-text-text-base outline-none"
            onInput={(事件) => {
              // 031 FR-023：双人/审讯录音中只读；控制器同样有守卫，这里不把人工输入送进去。
              if (转写只读()) return
              控制器().userEditedText(事件.currentTarget.value)
            }}
            onCompositionStart={() => 控制器().setComposing(true)}
            onCompositionEnd={(事件) => {
              // Chromium 在 compositionend 时 DOM 已是提交后的文本（组合中间态留在了 store 里
              // 的上一笔 input）：先把提交文本同步进 store，再 flush 组合期间暂存的 final；
              // 否则最终稿会基于旧组合中间态拼接（「ni」+ final 而不是「你」+ final）。
              const 提交文本 = 事件.currentTarget.value
              if (提交文本 !== 草稿文本()) 控制器().userEditedText(提交文本)
              控制器().setComposing(false)
            }}
          />
          <Show when={转写只读()}>
            <span
              id={只读提示id}
              data-slot="document-voice-readonly-hint"
              class="text-[12px] text-v2-text-text-muted"
            >
              {language.t("voice.document.recordingReadonly")}
            </span>
          </Show>

          <div data-slot="document-voice-actions" class="flex flex-nowrap items-center gap-2 overflow-x-auto">
            <button
              type="button"
              data-slot="document-voice-mic"
              aria-pressed={阶段() === "recording"}
              aria-label={话筒文案()}
              title={占用() ? 占用提示() : undefined}
              aria-describedby={占用() ? 面板提示id : undefined}
              disabled={话筒禁用()}
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={点话筒}
              class={动作钮类}
            >
              {话筒文案()}
            </button>
            <button
              type="button"
              data-action="voice-font-smaller"
              aria-label={language.t("voice.document.fontSmaller")}
              disabled={语音框字号() <= 语音框最小字号}
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={缩小字号}
              class={动作钮类}
            >
              A-
            </button>
            <button
              type="button"
              data-action="voice-font-larger"
              aria-label={language.t("voice.document.fontLarger")}
              disabled={语音框字号() >= 语音框最大字号}
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={放大字号}
              class={动作钮类}
            >
              A+
            </button>
            <button
              type="button"
              data-slot="document-voice-clear"
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={点清空}
              class={动作钮类}
            >
              {language.t("voice.document.clear")}
            </button>
            <Show when={显示通用插入()}>
              <button
                type="button"
                data-slot="document-voice-insert"
                disabled={插入禁用()}
                onMouseDown={(事件) => 事件.preventDefault()}
                onClick={点插入}
                class={动作钮类}
              >
                {language.t("voice.document.insert")}
              </button>
            </Show>
            <button
              type="button"
              data-slot="document-voice-glossary-open"
              onMouseDown={(事件) => 事件.preventDefault()}
              onClick={点专有名词}
              class={动作钮类}
            >
              {language.t("voice.glossary.open")}
            </button>
            <Show when={占用()}>
              <span
                id={面板提示id}
                data-slot="voice-capture-busy"
                class="shrink-0 whitespace-nowrap text-[12px] text-v2-state-fg-danger"
              >
                {占用提示()}
              </span>
            </Show>
          </div>
          <Show when={会话视图()}>
            {(当前会话) => (
              <VoiceSessionView
                session={当前会话()}
                highlightedTurnId={控制器().highlightedTurnId()}
                onHighlightTurn={(turnId) => 控制器().highlightTurn(turnId)}
                onApplyRoleMapping={(mapping) => 控制器().applyRoleMapping(mapping)}
                onRenameSpeaker={(speakerId, label) => 控制器().renameSpeaker(speakerId, label)}
                onMergeSpeakers={(fromId, intoId) => 控制器().mergeSpeakers(fromId, intoId)}
                onSplitSpeaker={(turnId, options) => 控制器().splitSpeaker(turnId, options)}
                onGenerateRecord={() => 控制器().generateRecord()}
                onEditTurn={(turnId, text) => 控制器().editTurn(turnId, text)}
                onEditRecordBlock={(index, update) => 控制器().editRecordBlock(index, update)}
                onAddRecordNote={(text) => 控制器().addRecordNote(text)}
                onInsertRaw={() => 点插入层("raw")}
                onInsertRecord={() => 点插入层("record")}
              />
            )}
          </Show>
        </div>
      </Show>
    </>
  )
}
