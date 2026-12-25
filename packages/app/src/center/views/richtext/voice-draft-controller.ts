import { createSignal } from "solid-js"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import {
  createVoiceController as 创建语音控制器,
  type VoiceController,
  type VoiceControllerDeps,
} from "@/voice/controller"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi } from "@/voice/proofread-api"
import { 浏览器语音依赖, type VoiceRuntimeDeps } from "@/voice/support"
import type { VoiceProofreadStatus, VoiceState } from "@/voice/types"
import {
  取语音草稿,
  清空语音草稿,
  设语音草稿校对,
  设语音草稿文本,
  type VoiceDraft,
} from "./voice-draft-store"

/**
 * 文档语音草稿控制器核心（030 T008 / 契约 §5 / data-model §5）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 文档编辑语音输入。
 *
 * 本文件只负责「采集会话 + 语音文本框草稿」：
 * - 话筒乒乓与单路采集权（`coordinator`）：开始前 `blocked()` 检查、`tryAcquire(ownerId)`，
 *   回到 idle/error、取消、生命周期与失败时释放；
 * - final 只追加到 `voice-draft-store` 文本框末尾，绝不直接写正文（正文插入归 T014）；
 * - 输入法组合期间暂存 final，`compositionend` 按到达顺序 flush；
 * - 手动编辑/清空/重新开始录音把校对状态归位 idle。
 *
 * 校对编排（自然收尾触发、请求、代次/快照竞态）由 T011 在本文件补齐；`insert()` 由 T014 补齐。
 * 因此 `proofreadApi` / `currentModel` / `applyInsert` 在本任务只作为契约依赖保留、暂未调用。
 *
 * 状态同步走 T002 的 `onStateChange`；T002 约定它可能早于 `release()` / `onError()` 触发，
 * 所以回调里只更新本地 signal 与释放采集权，**不重新进入 controller、不抛错**。
 */

export interface 文档语音草稿存储 {
  get(path: string): VoiceDraft | undefined
  setText(path: string, text: string): void
  setProofread(path: string, status: VoiceProofreadStatus): void
  clear(path: string): void
}

const 默认草稿存储: 文档语音草稿存储 = {
  get: 取语音草稿,
  setText: 设语音草稿文本,
  setProofread: 设语音草稿校对,
  clear: 清空语音草稿,
}

export interface 文档语音控制器依赖 {
  path: string
  ownerId: string
  coordinator: VoiceCaptureCoordinator
  runtime?: VoiceRuntimeDeps
  /** 测试可注入假 controller；默认 `createVoiceController`。 */
  createVoiceController?: (deps: VoiceControllerDeps) => VoiceController
  proofreadApi: ProofreadApi
  currentModel: () => VoiceModelRef | undefined
  /** 传 i18n key（如 `voice.error.*`），由 UI 翻译/提示。 */
  toast: (key: string) => void
  applyInsert: (text: string) => boolean
  /** 语音文本框选区/滚动回调（测试注入假实现）。 */
  draftView?: {
    getSelection(): { start: number; end: number } | undefined
    setSelection(range: { start: number; end: number }): void
    scrollToEnd(): void
  }
  /** 可选草稿存储替身；默认读写 `voice-draft-store`。 */
  store?: 文档语音草稿存储
}

export interface 文档语音控制器 {
  state(): VoiceState
  elapsedMs(): number
  preview(): { stable: string; volatile: string }
  blocked(): boolean
  /** 话筒乒乓：idle/error 开始（error 先 dismiss 再试）；recording 结束定稿；其余阶段忽略。 */
  toggleRecording(): void
  /** 预览条取消：取消当前录音/定稿、丢弃组合队列、不触发校对；保留已入文本框 final。 */
  cancelRecording(): void
  /** 文本框人工编辑：写 store；校对状态归位 idle（旧校正状态失效）。 */
  userEditedText(text: string): void
  /** 输入法组合态：true 暂存 final，false 按序 flush。 */
  setComposing(composing: boolean): void
  /** 清空当前文档草稿与校对状态；录音中继续且不释放采集权；不动正文。 */
  clear(): void
  /** 切换文档/切预览/卸载：取消录音与组合队列、取消在途校对、保留已入草稿、释放采集权。 */
  cancelForLifecycle(): void
  dispose(): void
}

export function 创建文档语音控制器(deps: 文档语音控制器依赖): 文档语音控制器 {
  const store = deps.store ?? 默认草稿存储
  const { path, ownerId, coordinator } = deps
  const draftView = deps.draftView

  const [状态, 写状态] = createSignal<VoiceState>({ phase: "idle" })
  const [预览, 写预览] = createSignal({ stable: "", volatile: "" })

  let 待定稿: string[] = []
  let 输入法组合中 = false

  function 清空预览() {
    const 当前 = 预览()
    if (当前.stable === "" && 当前.volatile === "") return
    写预览({ stable: "", volatile: "" })
  }

  /** 当前草稿文本（没有条目按空串）。 */
  function 当前文本(): string {
    return store.get(path)?.text ?? ""
  }

  /**
   * 把校对状态归位 idle（重新开始录音 / 人工编辑）：空文本条目直接删除，
   * 避免留下 `{text:"", proofread:{status:"idle"}}` 残影（T005 评审裁定）。
   */
  function 校对归位() {
    const 草稿 = store.get(path)
    if (!草稿 || 草稿.proofread.status === "idle") return
    if (草稿.text === "") store.clear(path)
    else store.setProofread(path, "idle")
  }

  /** 生命周期只取消在途校对（checking→idle）；已完成状态随草稿保留。 */
  function 取消在途校对() {
    const 草稿 = store.get(path)
    if (!草稿 || 草稿.proofread.status !== "checking") return
    if (草稿.text === "") store.clear(path)
    else store.setProofread(path, "idle")
  }

  function onStateChange(next: VoiceState) {
    const 快照: VoiceState = next.error === undefined ? { phase: next.phase } : { phase: next.phase, error: next.error }
    写状态(快照)
    if (next.phase === "idle" || next.phase === "error") {
      // 只有 requesting_permission / connecting / recording / finalizing 占用采集权。
      coordinator.release(ownerId)
      清空预览()
    }
  }

  function onPreview(stable: string, volatile: string) {
    写预览({ stable, volatile })
  }

  function onError(key: string) {
    coordinator.release(ownerId)
    清空预览()
    deps.toast(key)
  }

  /** 追加一段 final：只写 store 末尾，不碰正文；选区仅在折叠于旧末尾时跟随新末尾。 */
  function 追加文本(text: string) {
    const 旧文本 = 当前文本()
    const 选区 = draftView?.getSelection()
    const 新文本 = 旧文本 + text
    store.setText(path, 新文本)
    if (draftView && 选区) {
      const 折叠于旧末尾 = 选区.start === 选区.end && 选区.start === 旧文本.length
      const 新选区 = 折叠于旧末尾
        ? { start: 新文本.length, end: 新文本.length }
        : { start: 选区.start, end: 选区.end }
      draftView.setSelection(新选区)
    }
    draftView?.scrollToEnd()
  }

  function onFinal(text: string) {
    if (输入法组合中) {
      待定稿.push(text)
      return
    }
    追加文本(text)
  }

  function 生命周期清理(方式: "cancel" | "dispose") {
    待定稿 = []
    if (方式 === "dispose") 语音控制器.dispose()
    else 语音控制器.cancel()
    coordinator.release(ownerId)
    取消在途校对()
    清空预览()
  }

  const 运行时 = deps.runtime ?? 浏览器语音依赖()
  const 创建 = deps.createVoiceController ?? 创建语音控制器
  const 语音控制器 = 创建({
    ...运行时,
    onFinal,
    onPreview,
    onError,
    onStateChange,
  })

  const 初始 = 语音控制器.state()
  if (初始.phase !== "idle" || 初始.error !== undefined) {
    写状态(初始.error === undefined ? { phase: 初始.phase } : { phase: 初始.phase, error: 初始.error })
  }

  function toggleRecording() {
    if (coordinator.isBlocked(ownerId)) return
    const phase = 状态().phase
    if (phase === "recording") {
      语音控制器.toggle()
      return
    }
    if (phase !== "idle" && phase !== "error") return
    if (phase === "error") {
      // error 上 toggle 只做 dismiss（回 idle）；需要再 toggle 一次才开始新会话。
      语音控制器.toggle()
    }
    // 先拿采集权再重置校对状态：拿不到（竞态）时什么都没发生，已有校对结果不被误清。
    if (!coordinator.tryAcquire(ownerId)) return
    校对归位()
    清空预览()
    语音控制器.toggle()
  }

  function cancelRecording() {
    待定稿 = []
    语音控制器.cancel()
    coordinator.release(ownerId)
    清空预览()
  }

  function userEditedText(text: string) {
    校对归位()
    store.setText(path, text)
  }

  function setComposing(composing: boolean) {
    输入法组合中 = composing
    if (composing) return
    const 队列 = 待定稿
    待定稿 = []
    for (const text of 队列) 追加文本(text)
  }

  function clear() {
    store.clear(path)
    待定稿 = []
  }

  function cancelForLifecycle() {
    生命周期清理("cancel")
  }

  function dispose() {
    生命周期清理("dispose")
  }

  return {
    state: () => 状态(),
    elapsedMs: () => 语音控制器.elapsedMs(),
    preview: () => 预览(),
    blocked: () => coordinator.isBlocked(ownerId),
    toggleRecording,
    cancelRecording,
    userEditedText,
    setComposing,
    clear,
    cancelForLifecycle,
    dispose,
  }
}
