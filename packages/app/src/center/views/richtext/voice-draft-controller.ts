import { createSignal } from "solid-js"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import {
  createVoiceController as 创建语音控制器,
  type VoiceController,
  type VoiceControllerDeps,
} from "@/voice/controller"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome } from "@/voice/proofread-api"
import { 浏览器语音依赖, type VoiceRuntimeDeps } from "@/voice/support"
import type { VoicePhase, VoiceProofreadStatus, VoiceState } from "@/voice/types"
import {
  取校对代次,
  取语音草稿,
  推进校对代次,
  清空语音草稿,
  设语音草稿校对,
  设语音草稿文本,
  type VoiceDraft,
  type VoiceProofreadProgress,
} from "./voice-draft-store"
import {
  全文校对字数上限,
  分段并发上限,
  定位分段,
  拆分校对分段,
  type 已应用分段,
  type 校对分段,
} from "./voice-proofread-chunks"

/**
 * 文档语音草稿控制器核心（030 T008 + T011 / 契约 §5 / data-model §5）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 文档编辑语音输入。
 *
 * 本文件只负责「采集会话 + 语音文本框草稿 + 自动校对编排」：
 * - 话筒乒乓与单路采集权（`coordinator`）：开始前 `blocked()` 检查、`tryAcquire(ownerId)`，
 *   回到 idle/error、取消、生命周期与失败时释放；
 * - final 只追加到 `voice-draft-store` 文本框末尾，绝不直接写正文（正文插入归 T014）；
 * - 输入法组合期间暂存 final，`compositionend` 按到达顺序 flush；
 * - 手动编辑/清空/重新开始录音把校对状态归位 idle；
 * - 自然收尾 `finalizing→idle`（未被抑制、未出错）触发校对：≤600 字全文单次（代次 + 快照保护）；
 *   >600 字按语义分段并发（每段执行独立、自动校验的 LLM 编辑清单），逐段落回并显示进度；
 *   分段校对中用户只编辑某段时，仅该段旧回包丢弃，未改段仍可落地；清空/重录/取消/生命周期/
 *   插入/卸载仍递增代次并作废全部在途结果（T011）。
 * - `insert()`（T014）：采集忙碌阶段（申请权限/连接/录音/定稿）或空文本拒绝；`checking` 时先
 *   取消在途校对（作废代次、`checking→idle`，已完成状态保留）；`applyInsert` 成功才清草稿，
 *   失败/抛错保留并 toast。正文写入配方归视图（`applyInsert`），本控制器不直接碰正文。
 *   申请权限/连接也算忙碌：此阶段插入会清草稿/收起面板，而麦克风随即启动造成隐藏录音。
 *
 * 状态同步走 T002 的 `onStateChange`；T002 约定它可能早于 `release()` / `onError()` 触发，
 * 所以回调里只更新本地 signal、释放采集权与安排校对，**不重新进入 controller、不抛错**。
 * 自然收尾的校对触发延到微任务，让同一轮同步的 `onError` 先把 `suppressProofread` 置上。
 */

export interface 文档语音草稿存储 {
  get(path: string): VoiceDraft | undefined
  setText(path: string, text: string): void
  setProofread(path: string, status: VoiceProofreadStatus, progress?: VoiceProofreadProgress): void
  clear(path: string): void
  /** 按路径校对代次：共享 store 级，跨控制器实例（同路径分屏）共同失效旧回包。 */
  proofreadToken(path: string): number
  bumpProofreadToken(path: string): number
}

const 默认草稿存储: 文档语音草稿存储 = {
  get: 取语音草稿,
  setText: 设语音草稿文本,
  setProofread: 设语音草稿校对,
  clear: 清空语音草稿,
  proofreadToken: 取校对代次,
  bumpProofreadToken: 推进校对代次,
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
  /**
   * 文本框人工编辑：写 store。全文单次校对 / 已完成状态 ⇒ 归位 idle；
   * 长文本分段校对进行中 ⇒ 保留其它段的校对，被改段旧回包按内容匹配自动丢弃。
   */
  userEditedText(text: string): void
  /** 输入法组合态：true 暂存 final，false 按序 flush。 */
  setComposing(composing: boolean): void
  /** 当前是否处于输入法组合中（响应式）。 */
  composing(): boolean
  /**
   * 此刻能否插入：采集非忙碌、草稿非空、且不处于输入法组合/待定稿队列中。
   * 组合中/有待定稿时禁止插入，避免丢弃已识别 final（FR-015 复审修复）。
   */
  canInsert(): boolean
  /** 清空当前文档草稿与校对状态；录音中继续且不释放采集权；不动正文。 */
  clear(): void
  /**
   * 插入当前草稿全文：成功清草稿并返回 true；失败保留并 toast；
   * 采集忙碌阶段（requesting_permission/connecting/recording/finalizing）、空文本，
   * 或输入法组合中/待定稿未冲刷时返回 false（不丢已识别文字、不 toast）。
   */
  insert(): boolean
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

  // IME 组合与待定稿队列：两者都会让「插入」暂不可用（FR-015 / 复审修复），因此做成信号
  // 让面板能及时禁用按钮；非组合态下行为与之前一致。
  let 待定稿: string[] = []
  const [待定稿数, 写待定稿数] = createSignal(0)
  const [输入法组合中, 写输入法组合中] = createSignal(false)
  const 设待定稿 = (列表: string[]) => {
    待定稿 = 列表
    写待定稿数(列表.length)
  }
  const 追加待定稿 = (text: string) => {
    待定稿 = [...待定稿, text]
    写待定稿数(待定稿.length)
  }

  // 校对编排（T011 / data-model §5）：抑制标记、快照、IME 刷后待校对。
  // 代次不在这里：它必须按路径存在共享 store（`voice-draft-store`），否则同路径分屏的
  // 另一个控制器实例改了草稿却作废不了本实例的在途回包。
  let suppressProofread = false
  let proofreadSnapshot = ""
  let needProofread = false
  let 上一相位: VoicePhase = "idle"

  interface 分段校对任务 {
    readonly 代: number
    readonly 分段们: readonly 校对分段[]
    done: number
    corrected: number
    failed: number
    skipped: number
    edited: number
    readonly 应用记录: 已应用分段[]
  }

  /** 长文本分段校对任务；清空 / 取消 / 重录 / 插入 / 卸载 / 失败时置空，回包按任务身份 + 路径代次丢弃。 */
  let 分段任务: 分段校对任务 | undefined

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
    分段任务 = undefined
    const 草稿 = store.get(path)
    if (!草稿 || 草稿.proofread.status !== "checking") return
    if (草稿.text === "") store.clear(path)
    else store.setProofread(path, "idle")
  }

  /**
   * 作废在途 / 已排队的校对：递增代次让旧回包与排队微任务丢弃，并把 `checking` 归位 `idle`。
   * 已完成状态（corrected/skipped/failed/unavailable）保留（data-model §2.3）。
   */
  function 作废在途校对() {
    分段任务 = undefined
    store.bumpProofreadToken(path)
    proofreadSnapshot = ""
    取消在途校对()
  }

  /**
   * 自然收尾触发校对：延到微任务，等同一轮同步的 `onError`（T002：失败落点先
   * `setPhase("idle")` 再 `onError`）置上抑制，避免失败被误当自然收尾。
   */
  function 安排校对() {
    const 期望代 = store.proofreadToken(path)
    void Promise.resolve().then(() => {
      if (store.proofreadToken(path) !== 期望代) return
      if (suppressProofread) return
      if (待定稿数() > 0) {
        needProofread = true
        return
      }
      void startProofread()
    })
  }

  /** 把一段校对结果落回当前文本：失败保留原文；用户已改掉这段就丢弃旧回包。 */
  function 落定分段(job: 分段校对任务, 段: 校对分段, 结果: ProofreadOutcome) {
    job.done++
    if (结果.kind === "failed" || 结果.text.trim() === "") {
      job.failed++
    } else if (!结果.corrected || 结果.text === 段.source) {
      job.skipped++
    } else {
      const 当前 = 当前文本()
      const 位置 = 定位分段(当前, 段.source, 段.start, job.应用记录)
      if (位置 === undefined) {
        // 用户改掉了这一段（或该片段已不唯一）：保留用户当前文字。
        job.edited++
      } else {
        const 新文本 = 当前.slice(0, 位置) + 结果.text + 当前.slice(位置 + 段.source.length)
        job.应用记录.push({ start: 段.start, end: 段.end, 新长度: 结果.text.length })
        job.corrected++
        store.setText(path, 新文本)
      }
    }
    if (job.done < job.分段们.length) {
      store.setProofread(path, "checking", { done: job.done, total: job.分段们.length })
    }
  }

  function 落定分段任务(job: 分段校对任务) {
    if (分段任务 === job) 分段任务 = undefined
    const 状态: VoiceProofreadStatus =
      job.corrected > 0
        ? "corrected"
        : job.failed > 0
          ? "failed"
          : job.skipped > 0
            ? "skipped"
            : job.edited > 0
              ? "idle"
              : "skipped"
    if (状态 === "idle" && 当前文本() === "") store.clear(path)
    else store.setProofread(path, 状态)
  }

  /** 长文本按段并发；每段独立超时/失败回退，先返回的段先落。 */
  async function 运行分段任务(job: 分段校对任务, 模型: VoiceModelRef): Promise<void> {
    const 有效 = () => 分段任务 === job && store.proofreadToken(path) === job.代
    let 下一个 = 0
    const 工人数 = Math.min(分段并发上限, job.分段们.length)
    const 工人 = Array.from({ length: 工人数 }, async () => {
      for (;;) {
        if (!有效()) return
        const 序号 = 下一个++
        if (序号 >= job.分段们.length) return
        const 段 = job.分段们[序号]!
        let 结果: ProofreadOutcome
        try {
          结果 = await deps.proofreadApi.proofread({
            text: 段.source,
            ...(段.contextBefore.trim() === "" ? {} : { contextBefore: 段.contextBefore }),
            ...(段.contextAfter.trim() === "" ? {} : { contextAfter: 段.contextAfter }),
            providerID: 模型.providerID,
            modelID: 模型.modelID,
          })
        } catch {
          结果 = { kind: "failed" }
        }
        if (!有效()) return
        落定分段(job, 段, 结果)
      }
    })
    await Promise.all(工人)
    if (!有效()) return
    落定分段任务(job)
  }

  function 发起分段校对(文本: string, 模型: VoiceModelRef) {
    const 分段们 = 拆分校对分段(文本)
    if (分段们.length === 0) {
      校对归位()
      return
    }
    const 代 = store.bumpProofreadToken(path)
    proofreadSnapshot = ""
    const job: 分段校对任务 = {
      代,
      分段们,
      done: 0,
      corrected: 0,
      failed: 0,
      skipped: 0,
      edited: 0,
      应用记录: [],
    }
    分段任务 = job
    store.setProofread(path, "checking", { done: 0, total: 分段们.length })
    void 运行分段任务(job, 模型)
  }

  /**
   * 对当前草稿全文发起一次校对（契约 §5 / FR-009/010/011）。
   * 空白文本不请求不显状态；无模型置 unavailable；≤600 字走全文单次（代次 + 快照），
   * >600 字走分段并发（`发起分段校对`）。所有失败都在内部收口（不抛错、保留原文）。
   */
  async function startProofread(): Promise<void> {
    const 文本 = 当前文本()
    if (文本.trim() === "") {
      // 空/仅空白：不请求、不改文本、不显示校对状态；残留的非 idle 状态一并归位。
      校对归位()
      return
    }

    let 模型: VoiceModelRef | undefined
    try {
      模型 = deps.currentModel()
    } catch {
      模型 = undefined
    }
    if (模型 === undefined) {
      // 未选模型：不请求、保留原文；store 无条目时 setProofread 为 no-op。
      store.setProofread(path, "unavailable")
      return
    }
    if (文本.length > 全文校对字数上限) {
      发起分段校对(文本, 模型)
      return
    }
    分段任务 = undefined

    const 本次代 = store.bumpProofreadToken(path)
    proofreadSnapshot = 文本
    store.setProofread(path, "checking")

    let 结果: ProofreadOutcome
    try {
      结果 = await deps.proofreadApi.proofread({
        text: 文本,
        providerID: 模型.providerID,
        modelID: 模型.modelID,
      })
    } catch {
      结果 = { kind: "failed" }
    }

    // 代次变了（同实例或同路径另一实例的编辑/清空/重录/取消/生命周期/卸载/新一轮校对）
    // ⇒ 旧回包丢弃，不碰文本与状态。
    if (store.proofreadToken(path) !== 本次代) return

    // 快照被绕过本控制器改动（如同路径另一视图）：同样丢弃；仍在途的 checking 归位。
    if (当前文本() !== proofreadSnapshot) {
      取消在途校对()
      return
    }

    if (结果.kind === "failed") {
      store.setProofread(path, "failed")
      return
    }
    const 校文 = 结果.text
    if (校文.trim() === "") {
      // 空/仅空白结果按失败处理，保护原文（FR-011）。
      store.setProofread(path, "failed")
      return
    }
    if (!结果.corrected || 校文 === proofreadSnapshot) {
      store.setProofread(path, "skipped")
      return
    }

    store.setText(path, 校文)
    store.setProofread(path, "corrected")
  }

  function onStateChange(next: VoiceState) {
    const 前一相位 = 上一相位
    上一相位 = next.phase
    const 快照: VoiceState = next.error === undefined ? { phase: next.phase } : { phase: next.phase, error: next.error }
    写状态(快照)
    if (next.phase === "idle" || next.phase === "error") {
      // 只有 requesting_permission / connecting / recording / finalizing 占用采集权。
      coordinator.release(ownerId)
      清空预览()
    }
    if (next.phase === "error") {
      suppressProofread = true
      needProofread = false
    }
    if (前一相位 === "finalizing" && next.phase === "idle" && next.error === undefined && !suppressProofread) {
      if (待定稿数() > 0) {
        needProofread = true
      } else {
        安排校对()
      }
    }
  }

  function onPreview(stable: string, volatile: string) {
    写预览({ stable, volatile })
  }

  function onError(key: string) {
    // 失败路径抑制自然收尾触发的校对（含 onStateChange 已先见到 idle 的竞态），并作废在途结果。
    suppressProofread = true
    needProofread = false
    store.bumpProofreadToken(path)
    coordinator.release(ownerId)
    清空预览()
    取消在途校对()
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
    if (输入法组合中()) {
      追加待定稿(text)
      return
    }
    追加文本(text)
  }

  function 生命周期清理(方式: "cancel" | "dispose") {
    // 切走/卸载抑制自然收尾触发，并作废在途校对（checking→idle，已完成状态保留）。
    suppressProofread = true
    needProofread = false
    store.bumpProofreadToken(path)
    设待定稿([])
    // 生命周期即取消本次组合会话（面板收起/控制器换文档）；复用注入控制器时若仍留着组合态，
    // 后续 final 会被挂进已被清空的待定稿队列，直到一次永不到来的 compositionend。
    写输入法组合中(false)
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
  上一相位 = 初始.phase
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
    // 先拿采集权再重置校对状态与代次：拿不到（竞态）时什么都没发生，已有校对结果不被误清（T008 裁定）。
    if (!coordinator.tryAcquire(ownerId)) return
    分段任务 = undefined
    校对归位()
    store.bumpProofreadToken(path)
    proofreadSnapshot = ""
    suppressProofread = false
    needProofread = false
    清空预览()
    语音控制器.toggle()
  }

  function cancelRecording() {
    // 预览条取消：抑制自然收尾、作废在途校对；保留已入文本框 final。
    分段任务 = undefined
    suppressProofread = true
    needProofread = false
    store.bumpProofreadToken(path)
    设待定稿([])
    语音控制器.cancel()
    coordinator.release(ownerId)
    取消在途校对()
    清空预览()
  }

  function userEditedText(text: string) {
    if (分段任务) {
      // 长文本分段校对中：编辑不清空整个任务，未改动的段仍可落地；被改段由 定位分段 丢弃。
      if (text.trim() === "") {
        分段任务 = undefined
        store.bumpProofreadToken(path)
        校对归位()
        store.setText(path, text)
        return
      }
      store.setText(path, text)
      return
    }
    // 全文单次校对 / 已完成状态：人工编辑使旧结果作废并归位 idle。
    store.bumpProofreadToken(path)
    校对归位()
    store.setText(path, text)
  }

  function setComposing(composing: boolean) {
    写输入法组合中(composing)
    if (composing) return
    const 队列 = 待定稿
    设待定稿([])
    for (const text of 队列) 追加文本(text)
    if (needProofread) {
      needProofread = false
      if (!suppressProofread) void startProofread()
    }
  }

  function clear() {
    // 清空只作废在途/已排队的校对（代次递增 + 取消待校对）；不抑制后续自然收尾，
    // 录音中清空后继续追加的 final 仍按 FR-009 在自然收尾时校对。录音中不释放采集权。
    分段任务 = undefined
    needProofread = false
    store.bumpProofreadToken(path)
    store.clear(path)
    设待定稿([])
  }

  function 采集忙碌阶段(): boolean {
    const phase = 状态().phase
    return (
      phase === "requesting_permission" ||
      phase === "connecting" ||
      phase === "recording" ||
      phase === "finalizing"
    )
  }

  function composing(): boolean {
    return 输入法组合中()
  }

  function canInsert(): boolean {
    if (采集忙碌阶段()) return false
    if (当前文本() === "") return false
    if (输入法组合中()) return false
    if (待定稿数() > 0) return false
    return true
  }

  function insert(): boolean {
    // 组合中 / 有待定稿时直接拒绝：那些是尚未进入当前草稿快照的已识别 final，
    // 以前在这里清空队列会静默丢字。现在改为禁用插入（面板按钮同步禁用），
    // 等 compositionend 按序 flush 后再插入即可，行为与「非组合态」一致。
    if (!canInsert()) return false
    const 文本 = 当前文本()
    if (文本 === "") return false

    // 作废在途 / 已排队的校对（代次++ + checking→idle；已完成状态保留）：
    // 无论插入成功或失败，旧回包都不得再改草稿；失败时也不会在插入后突然开始校对。
    作废在途校对()

    let 成功 = false
    try {
      成功 = deps.applyInsert(文本)
    } catch {
      成功 = false
    }
    if (成功) {
      store.clear(path)
      return true
    }
    deps.toast("voice.error.insertFailed")
    return false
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
    composing,
    canInsert,
    clear,
    insert,
    cancelForLifecycle,
    dispose,
  }
}
