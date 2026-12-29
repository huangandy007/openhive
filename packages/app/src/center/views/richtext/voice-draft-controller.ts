import { createSignal } from "solid-js"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import {
  createVoiceController as 创建语音控制器,
  type VoiceController,
  type VoiceControllerDeps,
} from "@/voice/controller"
import type { DiarizationApi, DiarizationOutcome } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome } from "@/voice/proofread-api"
import type {
  ParagraphOutcome,
  RecordOutcome,
  RecordRequest,
  RecordSpeakerInput,
  RecordTurnInput,
  StructureApi,
} from "@/voice/structure-api"
import { 浏览器语音依赖, type VoiceRuntimeDeps } from "@/voice/support"
import type { VoicePhase, VoiceProofreadStatus, VoiceState } from "@/voice/types"
import {
  取会话代次,
  取校对代次,
  取语音会话,
  取语音段落状态,
  取语音模式,
  取语音草稿,
  推进会话代次,
  推进校对代次,
  清空语音草稿,
  设语音会话,
  设语音段落状态,
  设语音模式,
  设语音草稿校对,
  设语音草稿文本,
  type VoiceDraft,
  type VoiceProofreadProgress,
} from "./voice-draft-store"
import {
  解析预设人数,
  合并说话人 as 纯函数合并说话人,
  拆分说话人 as 纯函数拆分说话人,
  聚类说话人,
  type 拆分说话人选项,
} from "./voice-speaker-cluster"
import type {
  SpeakerClusterResult,
  SpeakerLabel,
  SpeakerLabelId,
  SpeakerRole,
  TurnId,
  VoiceMode,
  VoiceParagraphState,
  VoiceRecordBlock,
  VoiceSegmentRecord,
  VoiceSessionDraft,
  VoiceTurn,
} from "./voice-session-types"
import { 构建轮次 } from "./voice-turns"
import {
  整理层插入文本,
  原始层插入文本,
  层可插入,
  type 插入层,
} from "./voice-insert-content"
export type { 插入层 } from "./voice-insert-content"
import {
  全文校对字数上限,
  分段并发上限,
  定位分段,
  拆分校对分段,
  拆分段落排版分段,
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
  /** 031 可选扩展；旧替身不实现时回退到模块级 `voice-draft-store`。 */
  getMode?(path: string): VoiceMode
  setMode?(path: string, mode: VoiceMode): void
  getSession?(path: string): VoiceSessionDraft | undefined
  setSession?(path: string, session: VoiceSessionDraft | undefined): void
  getParagraph?(path: string): VoiceParagraphState | undefined
  setParagraph?(path: string, state: VoiceParagraphState | undefined): void
  sessionToken?(path: string): number
  bumpSessionToken?(path: string): number
}

const 默认草稿存储: 文档语音草稿存储 = {
  get: 取语音草稿,
  setText: 设语音草稿文本,
  setProofread: 设语音草稿校对,
  clear: 清空语音草稿,
  proofreadToken: 取校对代次,
  bumpProofreadToken: 推进校对代次,
  getMode: 取语音模式,
  setMode: 设语音模式,
  getSession: 取语音会话,
  setSession: 设语音会话,
  getParagraph: 取语音段落状态,
  setParagraph: 设语音段落状态,
  sessionToken: 取会话代次,
  bumpSessionToken: 推进会话代次,
}

/** 模式切换结果（FR-003）：拒绝时保持当前模式与草稿不变，`reason` 供 UI 提示。 */
export type 模式切换原因 = "draft_pending" | "recording"
export interface 模式切换结果 {
  readonly ok: boolean
  readonly mode: VoiceMode
  readonly reason?: 模式切换原因
}

/** 031 I6 / FR-003：开始录音结果；多模式存在未插入草稿/会话时拒绝并提示先插入或清空。 */
export type 录音启动原因 = "draft_pending"
export interface 录音启动结果 {
  readonly ok: boolean
  readonly reason?: 录音启动原因
}

/** 会话任务令牌（FR-021）：停止后异步流水线按此校验；过期回包丢弃、不写回新状态。 */
export interface 会话任务令牌 {
  readonly token: number
  readonly sessionId: string
}

/** 031 T014：单个说话人的手动角色映射项（审讯问答校验用 `role`，展示用 `roleLabel`）。 */
export interface 角色指派 {
  readonly role: SpeakerRole
  readonly roleLabel: string
}

/** 031 T014：按说话人 id 的完整角色映射（必须覆盖会话内全部说话人）。 */
export type 角色映射输入 = Readonly<Record<SpeakerLabelId, 角色指派>>

/** 031 T014：角色映射/说话人修正命令结果；失败时携带中文短原因，会话保持不变。 */
export interface 会话修正结果 {
  readonly ok: boolean
  readonly reason?: string
  readonly session?: VoiceSessionDraft
}

/** 031 T016：按层插入结果；未就绪/空内容拒绝时 ok=false + reason（无副作用、无 toast）。 */
export interface 按层插入结果 {
  readonly ok: boolean
  readonly reason?: string
}

/**
 * 031 T016 / FR-023：整理块可编辑字段（按块类型生效；`kind` 与 `sourceTurnIds` 不可改）。
 * - `qa`：`question`/`answer` 必填非空，`confirmations` 可选（逐项 trim、空白项丢弃）；
 * - `dialogue`/`note`：`text` 必填非空；
 * - `fallback`：不可编辑（保留 `reasons`）。
 */
export interface 整理块更新 {
  readonly question?: string
  readonly answer?: string
  readonly confirmations?: readonly string[]
  readonly text?: string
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
  /** 031 可选：固定模式覆盖；不传时读取 store 按路径模式（默认 dictation）。 */
  mode?: VoiceMode
  /** 031 可选：仅 dialogue/interrogation 开始录音时取用的会话 ID 来源；不传/空值自动生成。 */
  sessionId?: () => string | undefined
  /** 031 可选：说话人分离会话查询客户端（T013 使用）。 */
  diarizationApi?: DiarizationApi
  /** 031 可选：段落排版/整理客户端（T012/T015 使用）。 */
  structureApi?: StructureApi
  /** 031 可选：说话人聚类纯函数（T013 使用；默认 `聚类说话人`）。 */
  cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
  /** 031 可选：审讯预设说话人数（仅 interrogation 生效，2–4；dialogue 固定 2；无效回退默认 3）。 */
  configuredSpeakers?: number
  /** 031 可选：会话草稿变化回调（T011/T013 视图/面板消费）。 */
  onSessionChange?: (session: VoiceSessionDraft | undefined) => void
  /**
   * 031 I1 后续 / FR-028：显式专名词表（人名/地名/单位名等，确定性保护路径）。
   * 非空时透传给校对/段落/整理请求的 `glossary`；缺省或空数组不发送该键，
   * 内核仍会合并环境词表 `OPENHIVE_VOICE_GLOSSARY`。
   */
  glossary?: readonly string[]
}

export interface 文档语音控制器 {
  state(): VoiceState
  elapsedMs(): number
  preview(): { stable: string; volatile: string }
  blocked(): boolean
  /**
   * 话筒乒乓：idle/error 开始（error 先 dismiss 再试）；recording 结束定稿；其余阶段忽略。
   * 031 I6：多模式（dialogue/interrogation）存在未插入草稿/会话时拒绝开始并返回
   * `{ok:false, reason:"draft_pending"}`，不清会话派生状态/旧文本；单人口述保持 030 行为。
   */
  toggleRecording(): 录音启动结果
  /** 预览条取消：取消当前录音/定稿、丢弃组合队列、不触发校对；保留已入文本框 final。 */
  cancelRecording(): void
  /**
   * 文本框人工编辑：写 store。全文单次校对 / 已完成状态 ⇒ 归位 idle；
   * 长文本分段校对进行中 ⇒ 保留其它段的校对，被改段旧回包按内容匹配自动丢弃。
   * 031：双人/审讯录音阶段只读，直接忽略（不静默覆盖转写）。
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
  /**
   * 031 T016：按层插入多模式会话内容（raw=原始转写 / record=整理稿），经既有 `applyInsert`
   * 复用正文自动保存/冲突/撤销。成功清草稿/会话/段落并收起；写入失败保留草稿/会话并 toast；
   * 未就绪/空内容/单人口述/录音或 IME 中拒绝（ok=false + reason，无副作用）。
   */
  insertLayer(layer: 插入层): 按层插入结果
  /** 切换文档/切预览/卸载：取消录音与组合队列、取消在途校对、保留已入草稿、释放采集权。 */
  cancelForLifecycle(): void
  dispose(): void
  /** 031：当前语音模式（默认 dictation；读取 store 时响应式）。 */
  mode(): VoiceMode
  /**
   * 031：切换模式（FR-003）。存在未插入草稿时拒绝并保持当前模式（reason=draft_pending）；
   * 采集忙碌时拒绝（reason=recording）；成功仅影响下一次录音/停止流程。
   */
  setMode(mode: VoiceMode): 模式切换结果
  /** 031：双人/审讯采集阶段转写文本框只读守卫（FR-023）；单人口述恒 false。 */
  transcriptReadOnly(): boolean
  /** 031：当前录音的活动会话 ID（开始录音生成；停止即清）；未录音/单人口述为 undefined。 */
  sessionId(): string | undefined
  /** 031：当前路径会话草稿（响应式，读 store）。 */
  session(): VoiceSessionDraft | undefined
  /** 031：当前路径段落排版状态（响应式，读 store）。 */
  paragraphState(): VoiceParagraphState | undefined
  /**
   * 031：取得会话任务令牌（停止后流水线入口）。多模式且存在刚结束/进行中的会话 ID 时
   * 递增代次并返回 `{token, sessionId}`；单人口述/无会话 ID 返回 undefined。
   */
  beginSessionTask(): 会话任务令牌 | undefined
  /** 031：令牌是否仍有效（路径会话代次未变、会话 ID 未换、模式未变回 dictation）。 */
  isSessionTaskCurrent(token: 会话任务令牌 | undefined): boolean
  /**
   * 031：仅在令牌有效时写入会话草稿并触发 `onSessionChange`；过期回包丢弃并返回 false。
   * 有效时可用同一令牌多次提交阶段更新（separating → proofreading → ready）。
   */
  commitSession(token: 会话任务令牌, session: VoiceSessionDraft | undefined): boolean
  /**
   * 031 T014/T015：手动角色映射（仅 interrogation 就绪会话）。更新 speakers 的 `role`/`roleLabel`
   * 并置 `roleMappingConfirmed=true`；确认成功后自动触发一次 `structureApi.record`（T015）。
   * 映射不完整/空角色名/非就绪/非审讯一律拒绝，会话不变。
   */
  applyRoleMapping(mapping: 角色映射输入): 会话修正结果
  /** 031 T014：说话人改名（仅改显示名 label/roleLabel，不改文本/时间/轮次）；空名拒绝。 */
  renameSpeaker(speakerId: SpeakerLabelId, label: string): 会话修正结果
  /**
   * 031 T014：合并说话人（复用 T006 纯函数）；重算 speakers/turns/silences，标记整理过期，
   * 审讯模式按最新说话人重算 `roleMappingConfirmed`。
   */
  mergeSpeakers(fromSpeakerId: SpeakerLabelId, intoSpeakerId: SpeakerLabelId): 会话修正结果
  /**
   * 031 T014：拆分某轮次到新/已有说话人（复用 T006 纯函数）；重算 speakers/turns/silences，
   * 新说话人无角色时 `roleMappingConfirmed` 归 false，标记整理过期。
   */
  splitSpeaker(turnId: TurnId, options?: 拆分说话人选项): 会话修正结果
  /**
   * 031 T015/T016：编辑原始轮次文本（写入 `correctedText`，并标 `proofreadStatus="done"`）。
   * 仅就绪会话；轮次不存在/空文本拒绝；已有整理稿清空并置 `recordStatus="idle"`，作废在途整理回包。
   */
  editTurn(turnId: TurnId, text: string): 会话修正结果
  /**
   * 031 T016 / FR-023：编辑整理层块（仅 `recordStatus="ready"` 且块非 fallback）。
   * 保留 `kind`/`sourceTurnIds`，校验必填文本非空，不调用后端，`recordStatus` 保持 ready；
   * 作废会话/整理代次，防止旧回包覆盖手工编辑。
   */
  editRecordBlock(index: number, update: 整理块更新): 会话修正结果
  /**
   * 031 T018 / FR-018：在整理层追加手动备注块（仅 `recordStatus="ready"`）。
   * `sourceTurnIds` 缺省 `[]`（本地手工备注，允许空来源）；传入时须均指向现有轮次并去重。
   * 空文本拒绝；不调用后端，`recordStatus` 保持 ready；作废会话/整理代次。
   */
  addRecordNote(text: string, sourceTurnIds?: readonly TurnId[]): 会话修正结果
  /**
   * 031 T015/T020：显式生成/重试整理稿。
   * 审讯需就绪且已完成角色映射；对话需就绪（无需角色映射，由用户显式触发）。
   * 未就绪/审讯未映射均拒绝且不调用；同步置 `recordStatus="processing"`（或立即标 failed 提示），
   * 异步结果经 `session()`/`onSessionChange` 反映。
   */
  generateRecord(): 会话修正结果
  /** 031 T014/T016：当前高亮来源轮次 id（仅内存 UI 状态，不写入草稿/session）。 */
  highlightedTurnId(): string | undefined
  /** 031 T014/T016：高亮来源轮次；undefined 清空；轮次不存在时忽略并返回 false。 */
  highlightTurn(turnId: TurnId | undefined): boolean
}

let 会话ID序号 = 0

const 段落失败提示 = "voice.document.paragraphFailed"

const 会话分离失败提示 = "说话人分离不可用，已保留原始转写"
const 会话无语音段提示 = "未获取到语音段，说话人分离未完成，已保留原始转写"
const 会话聚类失败提示 = "说话人分离不可用（聚类失败），已保留原始转写"
const 会话合并失败提示 = "说话人分离结果无法合并为轮次，已保留原始转写"
const 会话取消提示 = "处理已取消，已保留原始转写"
const 会话编辑取消提示 = "原文已编辑，处理已取消，已保留原始转写"
const 整理失败提示 = "整理未完成，已保留原始转写"
const 整理无模型提示 = "未选择模型，整理未完成，已保留原始转写"
const 整理接口缺失提示 = "整理接口不可用，已保留原始转写"
const 整理空内容提示 = "没有可整理的转写内容，已保留原始转写"
/**
 * 031 长会话整理分批上限：后台上限为 400 轮 / 60000 字；前端留余量按 350 轮 / 50000 字
 * 分批连续请求，结果按批次顺序合并（任一批次失败即整体 failed 保留原始转写）。
 */
const 整理批次最大轮次数 = 350
const 整理批次最大总字数 = 50_000
/**
 * 031 I7 / FR-022：原始层逐轮校对并行上限（2 小时 1440 轮由串行 1440 次往返变为约
 * ceil(1440 / 3) = 480 批）。长轮次内部再按 `分段并发上限`(3) 拆段，最坏同时在途请求 ≤ 3×3 = 9。
 */
export const 轮次校对并发上限 = 3

type 轮次校对结果 =
  | { readonly kind: "stale" }
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "failed" }

function 失败会话草稿(
  mode: VoiceMode,
  rawError: string,
  segments: readonly VoiceSegmentRecord[] = [],
): VoiceSessionDraft {
  return {
    mode,
    segments,
    speakers: [],
    turns: [],
    silences: [],
    rawStatus: "failed",
    rawError,
  }
}

/** 031 FR-028：规范显式专名词表；未提供/全空白视为未配置（不发送 glossary 键）。 */
function 归一专名词表(词表: readonly string[] | undefined): readonly string[] | undefined {
  if (词表 === undefined) return undefined
  const 清洗 = 词表
    .map((项) => (typeof 项 === "string" ? 项.trim() : ""))
    .filter((项) => 项 !== "")
  return 清洗.length > 0 ? 清洗 : undefined
}

/**
 * 031 FR-007 / data-model §5.4：段落结果只允许在原校对文本上插入 `\n`。
 * 跳过结果中多出的换行后，其余字符必须与原文逐字一致（含原文换行，不得删除/改写）。
 */
function 仅插入换行(原文: string, 结果: string): boolean {
  let i = 0
  for (let j = 0; j < 结果.length; j++) {
    if (结果[j] === "\n" && (i >= 原文.length || 原文[i] !== "\n")) continue
    if (i >= 原文.length || 结果[j] !== 原文[i]) return false
    i++
  }
  return i === 原文.length
}

/** 031 生成唯一非空会话 ID（UUID 优先；宿主无 crypto 时回退本地唯一串）。 */
export function 生成会话ID(): string {
  const 全局 = globalThis as { crypto?: { randomUUID?: () => string } }
  try {
    const id = 全局.crypto?.randomUUID?.()
    if (typeof id === "string" && id !== "") return id
  } catch {
    // 宿主 crypto 不可用时回退。
  }
  会话ID序号++
  return `voice-session-${Date.now().toString(36)}-${会话ID序号.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function 创建文档语音控制器(deps: 文档语音控制器依赖): 文档语音控制器 {
  const store = deps.store ?? 默认草稿存储
  const { path, ownerId, coordinator } = deps
  const draftView = deps.draftView
  const 专名词表 = 归一专名词表(deps.glossary)

  const [状态, 写状态] = createSignal<VoiceState>({ phase: "idle" })
  const [预览, 写预览] = createSignal({ stable: "", volatile: "" })

  // 031：模式与会话基础状态。
  // - 模式：deps.mode 只作初始值（无未插入草稿且 store 仍为默认 dictation 时写入一次）；
  //   之后 mode() 只读 store，使 clear/insert/清空全部/同路径其它实例始终与 store 一致。
  // - 会话 ID：活动 ID 仅在多模式录音会话存在；停止按钮（recording→finalizing）即清活动 ID，
  //   并把 ID 转入 `待处理会话ID` 供停止后流水线通过 `beginSessionTask()` 取用。
  // - 本次录音模式：录音开始时的模式快照；录音中即使清空草稿导致 store 模式归位默认，
  //   只读守卫与停止分支仍按本次录音模式判定。
  const [活动会话ID, 设活动会话ID] = createSignal<string | undefined>(undefined)
  const [本次录音模式, 设本次录音模式] = createSignal<VoiceMode | undefined>(undefined)
  const [高亮轮次, 设高亮轮次] = createSignal<TurnId | undefined>(undefined)
  let 待处理会话ID: string | undefined
  /** 031 T015：整理请求代次；每次显式/自动生成递增，过期（编辑/合并/拆分/重映射/生命周期）递增作废旧回包。 */
  let 记录代 = 0
  /** 031：当前会话任务对应的录音模式快照（不依赖随时可能被外部改写的 store.mode）。 */
  let 活动任务模式: VoiceMode | undefined

  const 读存储模式 = (): VoiceMode => (store.getMode ? store.getMode(path) : 取语音模式(path))
  const 写存储模式 = (mode: VoiceMode): void => {
    if (store.setMode) store.setMode(path, mode)
    else 设语音模式(path, mode)
  }
  const 读存储会话 = (): VoiceSessionDraft | undefined =>
    store.getSession ? store.getSession(path) : 取语音会话(path)
  const 写存储会话 = (session: VoiceSessionDraft | undefined): void => {
    if (store.setSession) store.setSession(path, session)
    else 设语音会话(path, session)
  }
  const 读存储段落 = (): VoiceParagraphState | undefined =>
    store.getParagraph ? store.getParagraph(path) : 取语音段落状态(path)
  const 写存储段落 = (state: VoiceParagraphState | undefined): void => {
    if (store.setParagraph) store.setParagraph(path, state)
    else 设语音段落状态(path, state)
  }
  const 读会话代次 = (): number => (store.sessionToken ? store.sessionToken(path) : 取会话代次(path))
  const 推进存储会话代次 = (): number =>
    store.bumpSessionToken ? store.bumpSessionToken(path) : 推进会话代次(path)

  function 存在未插入草稿(): boolean {
    if (读存储会话() !== undefined) return true
    const 草稿 = store.get(path)
    return 草稿 !== undefined && (草稿.text !== "" || 草稿.session !== undefined)
  }

  // deps.mode 仅作初始值：store 仍为默认 dictation 且无未插入草稿时种入一次；
  // 已有草稿/已有非默认模式选择时以 store 为准（不覆盖草稿模式，也不形成永久覆盖）。
  if (deps.mode !== undefined && deps.mode !== "dictation" && 读存储模式() === "dictation" && !存在未插入草稿()) {
    写存储模式(deps.mode)
  }

  // 录音/定稿期间以本次录音开始时的模式快照为准：外部实例误改 store.mode 不得让本次
  // 录音悄悄变成单人口述（FR-003/FR-021）。
  const 当前模式 = (): VoiceMode => 本次录音模式() ?? 读存储模式()

  function 通知会话(session: VoiceSessionDraft | undefined): void {
    deps.onSessionChange?.(session)
  }

  /** 清除会话/段落派生状态（文本/校对/模式不动）；曾存在会话时通知 UI。 */
  function 清全部派生状态(): void {
    const 曾有会话 = 读存储会话() !== undefined
    写存储会话(undefined)
    if (读存储段落() !== undefined) 写存储段落(undefined)
    if (曾有会话) 通知会话(undefined)
  }

  /**
   * 031 T013：令牌作废/取消/编辑时，把仍在途的 separating/proofreading 会话立即收口为终态，
   * 保留已有段/说话人/轮次内容，不留下无在途任务的进度态（FR-021）。
   * `checking` 轮次按 030 取消语义归位 `idle`；已完成 done/failed 保持不变。
   */
  function 收口在途会话(rawError: string): void {
    const 当前 = 读存储会话()
    if (当前 === undefined) return
    const 原始在途 = 当前.rawStatus === "separating" || 当前.rawStatus === "proofreading"
    const 整理在途 = 当前.recordStatus === "processing"
    if (!原始在途 && !整理在途) return
    const 收口: VoiceSessionDraft = {
      ...当前,
      ...(原始在途
        ? {
            rawStatus: "failed" as const,
            rawError,
            turns: 当前.turns.map((轮次) =>
              轮次.proofreadStatus === "checking" ? { ...轮次, proofreadStatus: "idle" as const } : 轮次,
            ),
          }
        : {}),
      ...(整理在途 ? { recordStatus: "failed" as const, recordError: rawError } : {}),
    }
    写存储会话(收口)
    通知会话(收口)
  }

  function 作废会话任务(): void {
    推进存储会话代次()
  }

  function 作废记录任务(): void {
    记录代++
  }

  function 清会话运行态(): void {
    设活动会话ID(undefined)
    设高亮轮次(undefined)
    待处理会话ID = undefined
    活动任务模式 = undefined
    作废记录任务()
  }

  function 丢弃会话运行态(): void {
    清会话运行态()
    作废会话任务()
  }

  /** 停止录音（recording→finalizing）：活动会话 ID 转入待处理，并作废在途任务。 */
  function 停止时会话清理(): void {
    const id = 活动会话ID()
    if (id !== undefined) {
      待处理会话ID = id
      设活动会话ID(undefined)
    }
    作废会话任务()
  }

  function 会话流程ID(): string | undefined {
    return 活动会话ID() ?? 待处理会话ID
  }

  /** 开始新录音：清理上一轮派生状态/任务，按当前模式生成新会话 ID（模式已由 store 统一持有）。 */
  function 开始新会话(): void {
    清全部派生状态()
    清会话运行态()
    作废会话任务()
    const mode = 当前模式()
    设本次录音模式(mode)
    if (mode === "dictation") return
    let 外部ID: string | undefined
    try {
      const 值 = deps.sessionId?.()
      外部ID = typeof 值 === "string" && 值.trim() !== "" ? 值 : undefined
    } catch {
      外部ID = undefined
    }
    设活动会话ID(外部ID ?? 生成会话ID())
  }

  function 设置模式(next: VoiceMode): 模式切换结果 {
    const 当前 = 当前模式()
    if (next === 当前) return { ok: true, mode: 当前 }
    // 采集忙碌（本实例录音/定稿，或同路径分屏另一实例持有采集权）一律拒绝改模式，
    // 避免录音期间的 store.mode 与本次录音快照漂移（FR-003）。
    if (采集忙碌阶段() || coordinator.isBlocked(ownerId)) {
      return { ok: false, mode: 当前, reason: "recording" }
    }
    if (存在未插入草稿()) return { ok: false, mode: 当前, reason: "draft_pending" }
    丢弃会话运行态()
    清全部派生状态()
    写存储模式(next)
    return { ok: true, mode: next }
  }

  function 转写只读(): boolean {
    const mode = 本次录音模式() ?? 当前模式()
    return mode !== "dictation" && 采集忙碌阶段()
  }

  function 开始会话任务(): 会话任务令牌 | undefined {
    const mode = 当前模式()
    if (mode === "dictation") return undefined
    const sessionId = 会话流程ID()
    if (sessionId === undefined || sessionId.trim() === "") return undefined
    const token = 推进存储会话代次()
    活动任务模式 = mode
    return { token, sessionId }
  }

  function 会话任务仍有效(token: 会话任务令牌 | undefined): boolean {
    if (token === undefined) return false
    if (活动任务模式 === undefined || 活动任务模式 === "dictation") return false
    if (读会话代次() !== token.token) return false
    return 会话流程ID() === token.sessionId
  }

  function 提交会话(token: 会话任务令牌, session: VoiceSessionDraft | undefined): boolean {
    if (!会话任务仍有效(token)) return false
    写存储会话(session)
    通知会话(session)
    return true
  }

  /** 031 T014：角色映射/说话人修正失败结果（会话保持不变）。 */
  function 修正失败(reason: string): 会话修正结果 {
    return { ok: false, reason }
  }

  function 全部已角色映射(speakers: readonly SpeakerLabel[]): boolean {
    if (
      speakers.length === 0 ||
      !speakers.every(
        (说话人) =>
          (说话人.role === "investigator" ||
            说话人.role === "suspect" ||
            说话人.role === "other") &&
          typeof 说话人.roleLabel === "string" &&
          说话人.roleLabel.trim() !== "",
      )
    ) {
      return false
    }
    // FR-014：审讯问答整理至少需要一名侦查员与一名犯罪嫌疑人（后端 /record 同样拒绝全 other）。
    const 角色集 = new Set(speakers.map((说话人) => 说话人.role))
    return 角色集.has("investigator") && 角色集.has("suspect")
  }

  function 有整理结果(当前: VoiceSessionDraft): boolean {
    return (
      当前.record !== undefined ||
      当前.recordStatus !== undefined ||
      当前.recordError !== undefined
    )
  }

  /** 原始文字/说话人变化后标记整理稿过期（MVP：recordStatus=idle），避免旧块引用错说话人。 */
  function 标记整理过期(当前: VoiceSessionDraft): VoiceSessionDraft {
    const { record: _记录, recordError: _记录错误, recordStatus: _记录状态, ...余 } = 当前
    return { ...余, recordStatus: "idle" }
  }

  /** 031 T015：去掉既有整理块/错误字段，作为写入 processing/ready/failed 的基线。 */
  function 去除整理字段(当前: VoiceSessionDraft): VoiceSessionDraft {
    const { record: _记录, recordError: _记录错误, ...余 } = 当前
    return 余
  }

  function 整理处理中会话(当前: VoiceSessionDraft): VoiceSessionDraft {
    return { ...去除整理字段(当前), recordStatus: "processing" }
  }

  function 整理完成会话(
    当前: VoiceSessionDraft,
    块们: readonly VoiceRecordBlock[],
  ): VoiceSessionDraft {
    return { ...去除整理字段(当前), recordStatus: "ready", record: 块们 }
  }

  function 整理失败会话(
    当前: VoiceSessionDraft,
    提示: string,
    块们?: readonly VoiceRecordBlock[],
  ): VoiceSessionDraft {
    return {
      ...去除整理字段(当前),
      recordStatus: "failed",
      recordError: 提示,
      ...(块们 !== undefined && 块们.length > 0 ? { record: 块们 } : {}),
    }
  }

  function 整理显示标签(说话人: SpeakerLabel): string {
    const 角色名 = 说话人.roleLabel?.trim() ?? ""
    return 角色名 !== "" ? 角色名 : 说话人.label
  }

  /**
   * 031 T015/T020：构造 `/record` 请求。mode 取会话模式（dialogue/interrogation）；
   * 展示名取 `roleLabel ?? label`、`role`/`roleLabel` 仅在存在时透传（对话匿名标签可省略）；
   * 轮次文本取 `correctedText ?? text`（T007 只转发 `text`）；空白/沉默轮次不送后端（避免伪造/400）。
   * 显式 `glossary` 非空时透传（后端仍合并环境词表 `OPENHIVE_VOICE_GLOSSARY`）。
   */
  function 构造整理请求(会话: VoiceSessionDraft, 模型: VoiceModelRef): RecordRequest | undefined {
    const 轮次们 = 会话.turns
      .map((轮次) => ({
        id: 轮次.id,
        speakerId: 轮次.speakerId,
        startMs: 轮次.startMs,
        endMs: 轮次.endMs,
        text: 轮次.correctedText ?? 轮次.text,
      }))
      .filter((轮次) => 轮次.text.trim() !== "")
    if (轮次们.length === 0) return undefined
    const 说话人们: RecordSpeakerInput[] = 会话.speakers.map((说话人) => ({
      id: 说话人.id,
      label: 整理显示标签(说话人),
      ...(说话人.role === undefined ? {} : { role: 说话人.role }),
      ...(说话人.roleLabel !== undefined && 说话人.roleLabel.trim() !== ""
        ? { roleLabel: 说话人.roleLabel }
        : {}),
    }))
    return {
      mode: 会话.mode === "dialogue" ? "dialogue" : "interrogation",
      speakers: 说话人们,
      turns: 轮次们,
      providerID: 模型.providerID,
      modelID: 模型.modelID,
      ...(专名词表 === undefined ? {} : { glossary: 专名词表 }),
    }
  }

  /**
   * 031 T015/T020：发起一次整理（审讯：手动映射确认后自动调用 / 显式 `generateRecord`；
   * 对话：仅用户显式 `generateRecord`，不自动触发）。先作废旧整理回包与旧会话令牌，
   * 写 processing（或立即 failed 提示），再异步调用 `/record`。不自动重试；失败/超时保留原始层。
   * >400 轮 / >60000 字由 `拆分整理请求` 分批连续请求并按批次合并。
   */
  function 启动整理记录(当前: VoiceSessionDraft): 会话修正结果 {
    if (当前.mode !== "interrogation" && 当前.mode !== "dialogue") {
      return 修正失败("当前模式不支持生成整理稿")
    }
    if (当前.rawStatus !== "ready") return 修正失败("会话尚未就绪")
    if (当前.mode === "interrogation") {
      if (当前.roleMappingConfirmed !== true || !全部已角色映射(当前.speakers)) {
        return 修正失败("请先完成角色映射")
      }
      if (当前.speakers.length === 0) return 修正失败("没有可映射的说话人")
    } else if (当前.speakers.length === 0) {
      return 修正失败("没有可整理的说话人")
    }

    const 本次代 = ++记录代
    作废会话任务()

    let 模型: VoiceModelRef | undefined
    try {
      模型 = deps.currentModel()
    } catch {
      模型 = undefined
    }
    const 接口 = deps.structureApi
    const 请求 = 模型 === undefined ? undefined : 构造整理请求(当前, 模型)
    if (模型 === undefined || 接口 === undefined || 请求 === undefined) {
      const 提示 =
        模型 === undefined
          ? 整理无模型提示
          : 接口 === undefined
            ? 整理接口缺失提示
            : 整理空内容提示
      const 失败 = 整理失败会话(当前, 提示)
      写存储会话(失败)
      通知会话(失败)
      return { ok: true, session: 失败 }
    }

    const 处理中 = 整理处理中会话(当前)
    写存储会话(处理中)
    通知会话(处理中)
    void 运行整理请求(拆分整理请求(请求), 本次代)
    return { ok: true, session: 处理中 }
  }

  /** 031 长会话：按 ≤350 轮 / ≤50000 字切分 `/record` 请求，保持轮次顺序与来源不变。 */
  function 拆分整理请求(请求: RecordRequest): RecordRequest[] {
    const 总字数 = 请求.turns.reduce((合计, 轮次) => 合计 + 轮次.text.length, 0)
    if (请求.turns.length <= 整理批次最大轮次数 && 总字数 <= 整理批次最大总字数) return [请求]
    const 批次们: RecordRequest[] = []
    let 当前批次: RecordTurnInput[] = []
    let 当前字数 = 0
    const 提交 = () => {
      if (当前批次.length === 0) return
      批次们.push({ ...请求, turns: 当前批次 })
      当前批次 = []
      当前字数 = 0
    }
    for (const 轮次 of 请求.turns) {
      if (
        当前批次.length >= 整理批次最大轮次数 ||
        (当前批次.length > 0 && 当前字数 + 轮次.text.length > 整理批次最大总字数)
      ) {
        提交()
      }
      当前批次.push(轮次)
      当前字数 += 轮次.text.length
    }
    提交()
    return 批次们
  }

  /** 会话仍处于可落定整理结果的同一次处理中（模式/就绪/角色映射/processing 全一致）。 */
  function 整理仍可落地(当前: VoiceSessionDraft | undefined): 当前 is VoiceSessionDraft {
    if (当前 === undefined) return false
    if (当前.mode !== "interrogation" && 当前.mode !== "dialogue") return false
    if (当前.rawStatus !== "ready") return false
    if (当前.recordStatus !== "processing") return false
    if (当前.mode === "interrogation" && 当前.roleMappingConfirmed !== true) return false
    return true
  }

  async function 运行整理请求(批次们: readonly RecordRequest[], 代: number): Promise<void> {
    const 接口 = deps.structureApi
    if (接口 === undefined) return
    const 合并块们: VoiceRecordBlock[] = []
    let 批次失败 = false
    /** status=failed 但后端仍返回合法块（全部块被拒时是 fallback 块）：保留供审阅，不当作就绪。 */
    let 失败带块: readonly VoiceRecordBlock[] | undefined
    for (const 请求 of 批次们) {
      // 过期（重映射/编辑/合并/拆分/清空/生命周期/新录音/新整理）：停止后续批次，不落地。
      if (代 !== 记录代) return
      let 结果: RecordOutcome
      try {
        结果 = await 接口.record(请求)
      } catch {
        结果 = { kind: "failed" }
      }
      if (代 !== 记录代) return
      if (!整理仍可落地(读存储会话())) return
      if (结果.kind !== "ok") {
        批次失败 = true
        break
      }
      if (结果.status === "failed") {
        批次失败 = true
        if (结果.blocks.length > 0) 失败带块 = [...合并块们, ...结果.blocks]
        break
      }
      if (结果.blocks.length === 0) {
        批次失败 = true
        break
      }
      合并块们.push(...结果.blocks)
    }
    if (代 !== 记录代) return
    const 当前 = 读存储会话()
    if (!整理仍可落地(当前)) return

    const 下一: VoiceSessionDraft = 批次失败
      ? 整理失败会话(当前, 整理失败提示, 失败带块)
      : 整理完成会话(当前, 合并块们)
    写存储会话(下一)
    通知会话(下一)
  }

  /**
   * 031 T014：仅允许就绪会话（rawStatus=ready）的同步修正；写入前读取当前 store 会话，
   * 写入时作废在途会话任务（防止在途整理回包覆盖修正），复用既有 store/通知机制。
   */
  function 修改就绪会话(改: (当前: VoiceSessionDraft) => 会话修正结果): 会话修正结果 {
    const 当前 = 读存储会话()
    if (当前 === undefined) return 修正失败("会话不存在")
    if (当前.rawStatus !== "ready") return 修正失败("会话尚未就绪")
    const 结果 = 改(当前)
    if (!结果.ok || 结果.session === undefined) return 结果
    const 下一 = 结果.session
    if (下一 === 当前) return 结果
    作废会话任务()
    写存储会话(下一)
    通知会话(下一)
    const 高亮 = 高亮轮次()
    if (高亮 !== undefined && !下一.turns.some((轮次) => 轮次.id === 高亮)) 设高亮轮次(undefined)
    return { ok: true, session: 下一 }
  }

  function 应用角色映射(mapping: 角色映射输入): 会话修正结果 {
    const 结果 = 修改就绪会话((当前) => {
      if (当前.mode !== "interrogation") return 修正失败("仅多人审讯模式需要角色映射")
      if (当前.speakers.length === 0) return 修正失败("没有可映射的说话人")
      const 新说话人: SpeakerLabel[] = []
      for (const 说话人 of 当前.speakers) {
        const 项 = mapping[说话人.id]
        if (项 === undefined) return 修正失败(`请为${说话人.label}选择角色`)
        const 角色名 = typeof 项.roleLabel === "string" ? 项.roleLabel.trim() : ""
        if (角色名 === "") return 修正失败("角色名称不能为空")
        if (项.role !== "investigator" && 项.role !== "suspect" && 项.role !== "other") {
          return 修正失败("角色类型非法")
        }
        新说话人.push({ ...说话人, role: 项.role, roleLabel: 角色名 })
      }
      if (!全部已角色映射(新说话人)) {
        return 修正失败("至少需要一名侦查员和一名犯罪嫌疑人")
      }
      const 映射变化 = 新说话人.some((说话人, 索引) => {
        const 旧 = 当前.speakers[索引]
        return 旧 === undefined || 说话人.role !== 旧.role || 说话人.roleLabel !== 旧.roleLabel
      })
      const 基线 = 映射变化 && 有整理结果(当前) ? 标记整理过期(当前) : 当前
      return {
        ok: true,
        session: { ...基线, speakers: 新说话人, roleMappingConfirmed: true },
      }
    })
    if (!结果.ok || 结果.session === undefined) return 结果
    if (结果.session.mode !== "interrogation") return 结果

    // 031 T015：手动映射确认成功后自动触发整理（再次确认同样重新生成）。
    const 整理结果 = 启动整理记录(结果.session)
    if (整理结果.ok && 整理结果.session !== undefined) {
      return { ok: true, session: 整理结果.session }
    }
    return 结果
  }

  function 编辑轮次(turnId: TurnId, text: string): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 新文本 = typeof text === "string" ? text : ""
      if (新文本.trim() === "") return 修正失败("轮次文本不能为空")
      const 目标 = 当前.turns.find((轮次) => 轮次.id === turnId)
      if (目标 === undefined) return 修正失败("轮次不存在")
      if (目标.correctedText === 新文本 && 目标.proofreadStatus === "done") {
        return { ok: true, session: 当前 }
      }
      const 新轮次 = 当前.turns.map((轮次) =>
        轮次.id === turnId
          ? { ...轮次, correctedText: 新文本, proofreadStatus: "done" as const }
          : 轮次,
      )
      const 基线 = 有整理结果(当前) ? 标记整理过期(当前) : 当前
      作废记录任务()
      return { ok: true, session: { ...基线, turns: 新轮次 } }
    })
  }

  function 生成整理稿(): 会话修正结果 {
    const 当前 = 读存储会话()
    if (当前 === undefined) return 修正失败("会话不存在")
    return 启动整理记录(当前)
  }

  /** 整理层可编辑前置校验：多模式 + raw ready + record ready 且有块。 */
  function 整理层可编辑(当前: VoiceSessionDraft): string | undefined {
    if (当前.mode !== "interrogation" && 当前.mode !== "dialogue") {
      return "当前模式不支持编辑整理稿"
    }
    if (当前.recordStatus !== "ready" || 当前.record === undefined) {
      return "整理稿尚未就绪"
    }
    return undefined
  }

  function 编辑整理块(index: number, update: 整理块更新): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 预备错误 = 整理层可编辑(当前)
      if (预备错误 !== undefined) return 修正失败(预备错误)
      const 记录 = 当前.record!
      if (!Number.isInteger(index) || index < 0 || index >= 记录.length) {
        return 修正失败("整理块不存在")
      }
      const 块 = 记录[index]!
      if (块.kind === "fallback") return 修正失败("回退块不可编辑")
      let 新块: VoiceRecordBlock
      if (块.kind === "qa") {
        if (update.question !== undefined && typeof update.question !== "string") {
          return 修正失败("问题文本非法")
        }
        if (update.answer !== undefined && typeof update.answer !== "string") {
          return 修正失败("回答文本非法")
        }
        const 问题 = update.question ?? 块.question ?? ""
        const 回答 = update.answer ?? 块.answer ?? ""
        if (问题.trim() === "") return 修正失败("问题不能为空")
        if (回答.trim() === "") return 修正失败("回答不能为空")
        let 确认们: readonly string[] | undefined = 块.confirmations
        if (update.confirmations !== undefined) {
          if (
            !Array.isArray(update.confirmations) ||
            update.confirmations.some((确认) => typeof 确认 !== "string")
          ) {
            return 修正失败("确认说明非法")
          }
          确认们 = update.confirmations
            .map((确认) => 确认.trim())
            .filter((确认) => 确认 !== "")
        }
        const 规范化确认 = (确认们 ?? [])
          .map((确认) => 确认.trim())
          .filter((确认) => 确认 !== "")
        新块 = {
          kind: "qa",
          sourceTurnIds: 块.sourceTurnIds,
          question: 问题,
          answer: 回答,
          ...(规范化确认.length > 0 ? { confirmations: 规范化确认 } : {}),
        }
      } else {
        if (update.text !== undefined && typeof update.text !== "string") {
          return 修正失败("文本非法")
        }
        const 文本 = update.text ?? 块.text ?? ""
        if (文本.trim() === "") return 修正失败("文本不能为空")
        新块 = { ...块, text: 文本 }
      }
      作废记录任务()
      const 新记录 = 记录.map((旧, 位置) => (位置 === index ? 新块 : 旧))
      return { ok: true, session: { ...当前, record: 新记录 } }
    })
  }

  function 添加整理备注(text: string, sourceTurnIds?: readonly TurnId[]): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 预备错误 = 整理层可编辑(当前)
      if (预备错误 !== undefined) return 修正失败(预备错误)
      const 文本 = typeof text === "string" ? text : ""
      if (文本.trim() === "") return 修正失败("备注文本不能为空")
      let 来源: TurnId[] = []
      if (sourceTurnIds !== undefined) {
        if (
          !Array.isArray(sourceTurnIds) ||
          sourceTurnIds.some((id) => typeof id !== "string" || id === "")
        ) {
          return 修正失败("来源轮次非法")
        }
        const 存在 = new Set(当前.turns.map((轮次) => 轮次.id))
        for (const id of sourceTurnIds) {
          if (!存在.has(id)) return 修正失败("来源轮次不存在")
          if (!来源.includes(id)) 来源.push(id)
        }
      }
      const 新块: VoiceRecordBlock = { kind: "note", sourceTurnIds: 来源, text: 文本 }
      作废记录任务()
      return { ok: true, session: { ...当前, record: [...当前.record!, 新块] } }
    })
  }

  function 重命名说话人(speakerId: SpeakerLabelId, label: string): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 新名 = typeof label === "string" ? label.trim() : ""
      if (新名 === "") return 修正失败("说话人名称不能为空")
      const 目标 = 当前.speakers.find((说话人) => 说话人.id === speakerId)
      if (目标 === undefined) return 修正失败("说话人不存在")
      const 说话人们 = 当前.speakers.map((说话人) => {
        if (说话人.id !== speakerId) return 说话人
        if (说话人.roleLabel !== undefined && 说话人.roleLabel.trim() !== "") {
          return { ...说话人, label: 新名, roleLabel: 新名 }
        }
        return { ...说话人, label: 新名 }
      })
      return { ok: true, session: { ...当前, speakers: 说话人们 } }
    })
  }

  function 合并说话人命令(
    fromSpeakerId: SpeakerLabelId,
    intoSpeakerId: SpeakerLabelId,
  ): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 结果 = 纯函数合并说话人(当前, fromSpeakerId, intoSpeakerId)
      if (!结果.ok) return 修正失败(结果.reason ?? "无法合并说话人")
      设高亮轮次(undefined)
      作废记录任务()
      const 基线 = 有整理结果(当前) ? 标记整理过期(当前) : 当前
      const 会话: VoiceSessionDraft = {
        ...基线,
        segments: 结果.segments,
        speakers: 结果.speakers,
        turns: 结果.turns,
        silences: 结果.silences,
      }
      if (当前.mode === "interrogation") {
        return { ok: true, session: { ...会话, roleMappingConfirmed: 全部已角色映射(结果.speakers) } }
      }
      return { ok: true, session: 会话 }
    })
  }

  function 拆分说话人命令(turnId: TurnId, options?: 拆分说话人选项): 会话修正结果 {
    return 修改就绪会话((当前) => {
      const 规范选项: 拆分说话人选项 | undefined =
        options?.label === undefined ? options : { ...options, label: options.label.trim() }
      const 结果 = 纯函数拆分说话人(当前, turnId, 规范选项)
      if (!结果.ok) return 修正失败(结果.reason ?? "无法拆分说话人")
      设高亮轮次(undefined)
      作废记录任务()
      const 基线 = 有整理结果(当前) ? 标记整理过期(当前) : 当前
      const 会话: VoiceSessionDraft = {
        ...基线,
        segments: 结果.segments,
        speakers: 结果.speakers,
        turns: 结果.turns,
        silences: 结果.silences,
      }
      if (当前.mode === "interrogation") {
        return { ok: true, session: { ...会话, roleMappingConfirmed: 全部已角色映射(结果.speakers) } }
      }
      return { ok: true, session: 会话 }
    })
  }

  function 高亮来源轮次(turnId: TurnId | undefined): boolean {
    if (turnId === undefined || turnId === "") {
      设高亮轮次(undefined)
      return true
    }
    const 当前 = 读存储会话()
    if (当前 === undefined) return false
    if (!当前.turns.some((轮次) => 轮次.id === turnId)) return false
    设高亮轮次(turnId)
    return true
  }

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

  /** 生命周期只取消在途校对（checking→idle）与在途段落（processing→清除）；已完成状态随草稿保留。 */
  function 取消在途校对() {
    分段任务 = undefined
    取消在途段落()
    const 草稿 = store.get(path)
    if (!草稿 || 草稿.proofread.status !== "checking") return
    if (草稿.text === "") store.clear(path)
    else store.setProofread(path, "idle")
  }

  /** 作废在途段落状态（仅 processing）；已完成 done/skipped/failed 按调用方决定是否保留。 */
  function 取消在途段落() {
    if (读存储段落()?.status === "processing") 写存储段落(undefined)
  }

  /** 用户编辑：段落结果基于旧文本，连同已完成/失败提示一并清除（不写回过期状态）。 */
  function 清理段落状态() {
    if (读存储段落() !== undefined) 写存储段落(undefined)
  }

  /**
   * 031 单人口述段落排版 pass（FR-007 / FR-025 / data-model §4.1）。
   * >1500 字按 `拆分段落排版分段` 分块并发（上限复用 `分段并发上限`）逐块请求并校验
   * 只插入换行，再按原文顺序合并；任一块失败/校验失败整体 failed 保留校对文本并提示；
   * 全部 unchanged ⇒ skipped；任一块 formatted ⇒ done 更新文本。
   * 复用路径校对代次 + 文本快照作废回包；不抛错、不重试。
   */
  async function 运行段落排版(校对文本: string, 模型: VoiceModelRef, 代: number): Promise<void> {
    const 接口 = deps.structureApi
    if (接口 === undefined) return
    if (store.proofreadToken(path) !== 代 || 当前文本() !== 校对文本) return
    写存储段落({ status: "processing" })

    const 分段们 = 拆分段落排版分段(校对文本)
    const 结果们: Array<string | undefined> = Array.from({ length: 分段们.length }, () => undefined)
    let 失败 = false
    let 陈旧 = false
    let 已格式化 = false
    let 下一个 = 0
    const 工人 = Array.from({ length: Math.min(分段并发上限, 分段们.length) }, async () => {
      for (;;) {
        if (失败 || 陈旧) return
        if (store.proofreadToken(path) !== 代) {
          陈旧 = true
          return
        }
        const 序号 = 下一个++
        if (序号 >= 分段们.length) return
        const 段 = 分段们[序号]!
        let 结果: ParagraphOutcome
        try {
          结果 = await 接口.paragraph({
            text: 段.source,
            providerID: 模型.providerID,
            modelID: 模型.modelID,
            ...(专名词表 === undefined ? {} : { glossary: 专名词表 }),
          })
        } catch {
          结果 = { kind: "failed" }
        }
        if (store.proofreadToken(path) !== 代) {
          陈旧 = true
          return
        }
        if (结果.kind === "failed") {
          失败 = true
          return
        }
        if (结果.status === "unchanged") {
          结果们[序号] = 段.source
          continue
        }
        if (!仅插入换行(段.source, 结果.text)) {
          失败 = true
          return
        }
        已格式化 = true
        结果们[序号] = 结果.text
      }
    })
    await Promise.all(工人)

    // 代次变了（编辑/清空/重录/取消/生命周期/卸载/插入/新一轮校对）⇒ 旧回包丢弃，
    // 不动文本与状态（也不能清掉新流程可能已写入的段落状态）。
    if (陈旧 || store.proofreadToken(path) !== 代) return
    if (当前文本() !== 校对文本) {
      // 同路径绕过控制器改了文本（未推进代次）：取消处理中状态，旧回包不落地。
      取消在途段落()
      return
    }
    if (失败 || 结果们.some((项) => 项 === undefined)) {
      写存储段落({ status: "failed", message: 段落失败提示 })
      return
    }
    const 合并 = 结果们.map((项) => 项 ?? "").join("")
    if (!仅插入换行(校对文本, 合并)) {
      写存储段落({ status: "failed", message: 段落失败提示 })
      return
    }
    // 保留旧语义：以各块后端状态为准；全部 unchanged 才 skipped，任一 formatted 即 done
    //（即使 formatted 结果恰好与原文逐字相同，也按后端「已整理」落状态）。
    if (!已格式化) {
      写存储段落({ status: "skipped" })
      return
    }
    if (合并 !== 校对文本) store.setText(path, 合并)
    写存储段落({ status: "done" })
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

  function 落定分段任务(job: 分段校对任务): VoiceProofreadStatus {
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
    return 状态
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
            ...(专名词表 === undefined ? {} : { glossary: 专名词表 }),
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
    const 状态 = 落定分段任务(job)
    // 校对成功/跳过且未被用户编辑 ⇒ 段落排版；失败或用户编辑过则保留现状不触发。
    if ((状态 === "corrected" || 状态 === "skipped") && job.edited === 0) {
      void 运行段落排版(当前文本(), 模型, job.代)
    }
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
        ...(专名词表 === undefined ? {} : { glossary: 专名词表 }),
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
      // 校对跳过（未改写）同样视为校对完成，进入段落排版；输入是当前保留的校对文本。
      void 运行段落排版(当前文本(), 模型, 本次代)
      return
    }

    store.setText(path, 校文)
    store.setProofread(path, "corrected")
    void 运行段落排版(校文, 模型, 本次代)
  }

  /** 031 T013：单次校对请求（捕获异常为 failed，不重试）；可附前后文但只发文本，不发结构。 */
  async function 校对一段文本(
    文本: string,
    模型: VoiceModelRef,
    上下文?: { readonly contextBefore: string; readonly contextAfter: string },
  ): Promise<ProofreadOutcome> {
    try {
      return await deps.proofreadApi.proofread({
        text: 文本,
        ...(上下文 === undefined || 上下文.contextBefore.trim() === ""
          ? {}
          : { contextBefore: 上下文.contextBefore }),
        ...(上下文 === undefined || 上下文.contextAfter.trim() === ""
          ? {}
          : { contextAfter: 上下文.contextAfter }),
        providerID: 模型.providerID,
        modelID: 模型.modelID,
        ...(专名词表 === undefined ? {} : { glossary: 专名词表 }),
      })
    } catch {
      return { kind: "failed" }
    }
  }

  /**
   * 031 T013：单个轮次的原文校对。只发送 turn.text 作为待校对文本
   *（说话人/时间/角色/轮次边界留在客户端）；2026-12-28 起附带相邻轮次原文作为
   * contextBefore/contextAfter（各截断到 300 字）以保留问答上下文。
   * 长轮次复用 `拆分校对分段` 按段并发、按原文顺序拼回；任一段失败/空响应则整轮 failed。
   * 每次 await 后检查会话令牌，过期返回 stale 由调用方丢弃；不自动重试。
   */
  async function 校对轮次文本(
    文本: string,
    模型: VoiceModelRef,
    仍有效: () => boolean,
    上下文?: { readonly contextBefore?: string; readonly contextAfter?: string },
  ): Promise<轮次校对结果> {
    if (文本.length <= 全文校对字数上限) {
      const 请求上下文 =
        上下文 === undefined ||
        ((上下文.contextBefore ?? "").trim() === "" && (上下文.contextAfter ?? "").trim() === "")
          ? undefined
          : {
              contextBefore: 上下文.contextBefore ?? "",
              contextAfter: 上下文.contextAfter ?? "",
            }
      const 结果 = await 校对一段文本(文本, 模型, 请求上下文)
      if (!仍有效()) return { kind: "stale" }
      if (结果.kind === "failed") return { kind: "failed" }
      if (结果.text === "") {
        // 整轮只有语气词/重复词：校对清理后可合法变为空文本；仅有 corrected=true 才认。
        return 结果.corrected ? { kind: "ok", text: "" } : { kind: "failed" }
      }
      if (结果.text.trim() === "") return { kind: "failed" }
      return { kind: "ok", text: 结果.corrected && 结果.text !== 文本 ? 结果.text : 文本 }
    }
    const 分段们 = 拆分校对分段(文本)
    if (分段们.length === 0) return { kind: "ok", text: 文本 }
    const 结果们: Array<string | undefined> = Array.from({ length: 分段们.length }, () => undefined)
    let 失败 = false
    let 陈旧 = false
    let 下一个 = 0
    const 工人 = Array.from({ length: Math.min(分段并发上限, 分段们.length) }, async () => {
      for (;;) {
        if (失败 || 陈旧) return
        if (!仍有效()) {
          陈旧 = true
          return
        }
        const 序号 = 下一个++
        if (序号 >= 分段们.length) return
        const 段 = 分段们[序号]
        const 段上下文 = {
          contextBefore:
            段.contextBefore.trim() !== ""
              ? 段.contextBefore
              : 序号 === 0
                ? (上下文?.contextBefore ?? "")
                : "",
          contextAfter:
            段.contextAfter.trim() !== ""
              ? 段.contextAfter
              : 序号 === 分段们.length - 1
                ? (上下文?.contextAfter ?? "")
                : "",
        }
        const 结果 = await 校对一段文本(段.source, 模型, 段上下文)
        if (!仍有效()) {
          陈旧 = true
          return
        }
        if (结果.kind === "failed" || 结果.text.trim() === "") {
          失败 = true
          return
        }
        结果们[序号] = 结果.corrected && 结果.text !== 段.source ? 结果.text : 段.source
      }
    })
    await Promise.all(工人)
    if (陈旧 || !仍有效()) return { kind: "stale" }
    if (失败 || 结果们.some((项) => 项 === undefined)) return { kind: "failed" }
    // 按原文本位置拼回：`拆分校对分段` 会跳过纯空白片段，这里用原文切片保留这些空白。
    let 拼回 = ""
    let 游标 = 0
    for (let 序号 = 0; 序号 < 分段们.length; 序号++) {
      const 段 = 分段们[序号]
      拼回 += 文本.slice(游标, 段.start)
      拼回 += 结果们[序号] ?? 段.source
      游标 = 段.end
    }
    拼回 += 文本.slice(游标)
    return { kind: "ok", text: 拼回 }
  }

  /** 相邻轮次上下文截断：前文取尾部、后文取头部，有界 ≤300 字。 */
  function 取轮次上下文(文本: string | undefined, 方向: "before" | "after"): string | undefined {
    if (文本 === undefined || 文本 === "") return undefined
    const 上限 = 300
    if (文本.length <= 上限) return 文本
    return 方向 === "before" ? 文本.slice(-上限) : 文本.slice(0, 上限)
  }

  /**
   * 031 T013：双人/审讯自然收尾后的原始转写流水线（仅 dialogue/interrogation）。
   * separating → diarization 会话查询 → 聚类 → 轮次/沉默 → 逐轮 proofreading → ready。
   * 失败降级保留实时文本、不伪造说话人/轮次；所有阶段写入经令牌校验，过期直接丢弃。
   * 本轮只做原始层；整理层（structureApi.record）由 T015（审讯映射确认）或 T020（对话显式整理）调用。
   */
  async function 运行会话流水线(mode: VoiceMode): Promise<void> {
    if (mode === "dictation") return
    const task = 开始会话任务()
    if (task === undefined) return
    const 仍有效 = () => 会话任务仍有效(task)
    const 提交阶段 = (draft: VoiceSessionDraft): boolean => 提交会话(task, draft)

    // 阶段 1：separating（保留实时文本；不伪造说话人/轮次）。
    const 初始分离: VoiceSessionDraft = {
      mode,
      segments: [],
      speakers: [],
      turns: [],
      silences: [],
      rawStatus: "separating",
    }
    if (!提交阶段(初始分离)) return

    const 分离接口 = deps.diarizationApi
    if (分离接口 === undefined) {
      提交阶段(失败会话草稿(mode, 会话分离失败提示))
      return
    }
    const preset = 解析预设人数(mode, deps.configuredSpeakers)
    let 分离结果: DiarizationOutcome
    try {
      分离结果 = await 分离接口.session(task.sessionId, { speakers: preset.count })
    } catch {
      分离结果 = { kind: "failed" }
    }
    if (!仍有效()) return
    if (分离结果.kind !== "ok") {
      提交阶段(失败会话草稿(mode, 会话分离失败提示))
      return
    }
    if (分离结果.segments.length === 0) {
      提交阶段(失败会话草稿(mode, 会话无语音段提示))
      return
    }

    // 缺失/非字符串段文本按空串处理：保留段与时间，不把 undefined 拼进文本。
    const 段们: VoiceSegmentRecord[] = 分离结果.segments.map((段) => ({
      ...段,
      text: typeof 段.text === "string" ? 段.text : "",
    }))

    const 聚类 = deps.cluster ?? 聚类说话人
    let 聚类结果: SpeakerClusterResult | undefined
    const 后端分离 = 分离结果.speakerDiarization
    if (后端分离 !== undefined) {
      const 说话人id集 = new Set(后端分离.speakers.map((说话人) => 说话人.id))
      const 段id集 = new Set(段们.map((段) => 段.id))
      const 分配段id集 = new Set(后端分离.assignments.map((分配) => 分配.segmentId))
      const 覆盖完整 =
        后端分离.assignments.length === 段们.length &&
        分配段id集.size === 后端分离.assignments.length &&
        后端分离.assignments.every(
          (分配) => 段id集.has(分配.segmentId) && 说话人id集.has(分配.speakerId),
        )
      if (覆盖完整) {
        const 低置信说话人 = new Set(
          后端分离.assignments
            .filter((分配) => 分配.confidence === "low")
            .map((分配) => 分配.speakerId),
        )
        const speakers: SpeakerLabel[] = 后端分离.speakers.map((说话人, 索引) => {
          const 匹配 = /^s(\d+)$/.exec(说话人.id)
          const 编号 = 匹配 ? Number(匹配[1]) : 索引 + 1
          return {
            id: 说话人.id,
            label: `说话人${编号}`,
            confidence: 低置信说话人.has(说话人.id) ? "low" : "high",
          }
        })
        const assignments = 后端分离.assignments.map((分配) => ({
          segmentId: 分配.segmentId,
          speakerId: 分配.speakerId,
          confidence: 分配.confidence,
        }))
        聚类结果 = {
          status: "clustered",
          presetSpeakers: preset.count,
          presetFallback: preset.fallback,
          speakerCount: speakers.length,
          speakers,
          assignments,
          ...(preset.notice === undefined ? {} : { notice: preset.notice }),
        }
      }
    }
    if (聚类结果 === undefined) {
      try {
        聚类结果 = 聚类(段们, preset.count)
      } catch {
        聚类结果 = undefined
      }
    }
    if (聚类结果 === undefined) {
      提交阶段(失败会话草稿(mode, 会话聚类失败提示, 段们))
      return
    }
    if (聚类结果.status !== "clustered") {
      const 提示 =
        聚类结果.notice !== undefined && 聚类结果.notice.trim() !== "" ? 聚类结果.notice : 会话分离失败提示
      提交阶段(失败会话草稿(mode, 提示, 段们))
      return
    }

    let 轮次们: VoiceSessionDraft["turns"]
    let 沉默们: VoiceSessionDraft["silences"]
    try {
      const 构建 = 构建轮次(段们, 聚类结果.assignments)
      轮次们 = 构建.turns
      沉默们 = 构建.silences
    } catch {
      提交阶段(失败会话草稿(mode, 会话合并失败提示, 段们))
      return
    }

    // 阶段 2：proofreading（先标 checking 提交，再逐轮落定，单轮失败不影响其他轮）。
    if (!仍有效()) return
    let 当前轮次: readonly VoiceTurn[] = 轮次们.map((轮次) => ({
      ...轮次,
      proofreadStatus: "checking" as const,
    }))
    if (
      !提交阶段({
        mode,
        segments: 段们,
        speakers: 聚类结果.speakers,
        turns: 当前轮次,
        silences: 沉默们,
        rawStatus: "proofreading",
      })
    ) {
      return
    }

    let 模型: VoiceModelRef | undefined
    try {
      模型 = deps.currentModel()
    } catch {
      模型 = undefined
    }

    // 031 I7 / FR-022：逐轮校对有界并发（最多 `轮次校对并发上限` 轮同时在途）。
    // 单轮失败隔离、按索引写回乱序回包、每完成一轮提交一次进度；令牌过期/取消后立即
    // 停止派发新轮并忽略在途回包（不写入、不重试）。
    let 陈旧 = false
    const 有效 = () => !陈旧 && 仍有效()
    let 下一个 = 0
    const 校对一轮 = async (序号: number): Promise<void> => {
      const 轮次 = 当前轮次[序号]!
      let 新轮次: VoiceTurn
      if (轮次.text.trim() === "") {
        // 空/纯空白轮次无可校对内容：不请求模型，原样保留并标完成。
        新轮次 = { ...轮次, correctedText: 轮次.text, proofreadStatus: "done" }
      } else if (模型 === undefined) {
        新轮次 = { ...轮次, proofreadStatus: "failed" }
      } else {
        const 前文 = 取轮次上下文(当前轮次[序号 - 1]?.text, "before")
        const 后文 = 取轮次上下文(当前轮次[序号 + 1]?.text, "after")
        const 上下文 = {
          ...(前文 === undefined ? {} : { contextBefore: 前文 }),
          ...(后文 === undefined ? {} : { contextAfter: 后文 }),
        }
        const 结果 = await 校对轮次文本(轮次.text, 模型, 有效, 上下文)
        if (结果.kind === "stale" || !有效()) {
          陈旧 = true
          return
        }
        新轮次 =
          结果.kind === "ok"
            ? { ...轮次, correctedText: 结果.text, proofreadStatus: "done" }
            : { ...轮次, proofreadStatus: "failed" }
      }
      if (!有效()) {
        陈旧 = true
        return
      }
      当前轮次 = 当前轮次.map((旧轮次, 索引) => (索引 === 序号 ? 新轮次 : 旧轮次))
      const 已提交 = 提交阶段({
        mode,
        segments: 段们,
        speakers: 聚类结果.speakers,
        turns: 当前轮次,
        silences: 沉默们,
        rawStatus: "proofreading",
      })
      if (!已提交) 陈旧 = true
    }
    const 工人数 = Math.min(轮次校对并发上限, 当前轮次.length)
    const 工人 = Array.from({ length: 工人数 }, async () => {
      for (;;) {
        if (!有效()) {
          陈旧 = true
          return
        }
        const 序号 = 下一个++
        if (序号 >= 当前轮次.length) return
        await 校对一轮(序号)
        if (陈旧) return
      }
    })
    await Promise.all(工人)
    if (陈旧 || !仍有效()) return

    if (!仍有效()) return
    提交阶段({
      mode,
      segments: 段们,
      speakers: 聚类结果.speakers,
      turns: 当前轮次,
      silences: 沉默们,
      rawStatus: "ready",
    })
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
    if (前一相位 === "recording" && next.phase === "finalizing") {
      // 停止按钮：活动会话 ID 立即清掉，并作废在途会话任务；ID 转入待处理供停止后流水线。
      停止时会话清理()
    }
    if (next.phase === "error") {
      suppressProofread = true
      needProofread = false
      设本次录音模式(undefined)
      丢弃会话运行态()
      清全部派生状态()
    }
    if (前一相位 === "finalizing" && next.phase === "idle" && next.error === undefined && !suppressProofread) {
      const 录音模式 = 本次录音模式() ?? 当前模式()
      if (录音模式 === "dictation") {
        if (待定稿数() > 0) {
          needProofread = true
        } else {
          安排校对()
        }
      } else {
        // 双人/审讯：不自动触发单人口述校对；停止后启动会话流水线（T013）。
        // 令牌携带刚结束的 sessionId → diarizationApi → cluster → 轮次校对 → commitSession；
        // 任何过期回包由令牌丢弃。
        needProofread = false
        停止时会话清理()
        // 若 store.mode 在录音期间被外部/分屏实例改写，停止时按本次录音模式恢复，避免
        // 界面模式与刚生成的会话模式不一致（FR-003/FR-021）。
        if (读存储模式() !== 录音模式) 写存储模式(录音模式)
        void 运行会话流水线(录音模式)
      }
      设本次录音模式(undefined)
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
    设本次录音模式(undefined)
    丢弃会话运行态()
    清全部派生状态()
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
    设本次录音模式(undefined)
    // 031：取消在途会话任务并清会话 ID；已完成数据按既有规则保留。
    丢弃会话运行态()
    收口在途会话(会话取消提示)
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
    // 031：仅多模式录音提供活动 sessionId；单人口述/停止后返回 undefined ⇒ URL 逐字不变。
    diarizationSessionId: () => 活动会话ID(),
  })

  const 初始 = 语音控制器.state()
  上一相位 = 初始.phase
  if (初始.phase !== "idle" || 初始.error !== undefined) {
    写状态(初始.error === undefined ? { phase: 初始.phase } : { phase: 初始.phase, error: 初始.error })
  }

  function toggleRecording(): 录音启动结果 {
    if (coordinator.isBlocked(ownerId)) return { ok: false }
    const phase = 状态().phase
    if (phase === "recording") {
      语音控制器.toggle()
      return { ok: true }
    }
    if (phase !== "idle" && phase !== "error") return { ok: false }
    // 031 I6 / FR-003/FR-021：多模式存在未插入草稿/会话时禁止开始新录音，
    // 不清会话派生状态、不混入旧文本；用户插入或清空后才可重新开始。
    if (当前模式() !== "dictation" && 存在未插入草稿()) {
      return { ok: false, reason: "draft_pending" }
    }
    if (phase === "error") {
      // error 上 toggle 只做 dismiss（回 idle）；需要再 toggle 一次才开始新会话。
      语音控制器.toggle()
    }
    // 先拿采集权再重置校对状态与代次：拿不到（竞态）时什么都没发生，已有校对结果不被误清（T008 裁定）。
    if (!coordinator.tryAcquire(ownerId)) return { ok: false }
    分段任务 = undefined
    校对归位()
    store.bumpProofreadToken(path)
    proofreadSnapshot = ""
    suppressProofread = false
    needProofread = false
    清空预览()
    开始新会话()
    语音控制器.toggle()
    return { ok: true }
  }

  function cancelRecording() {
    // 预览条取消：抑制自然收尾、作废在途校对；保留已入文本框 final。
    分段任务 = undefined
    suppressProofread = true
    needProofread = false
    store.bumpProofreadToken(path)
    设本次录音模式(undefined)
    丢弃会话运行态()
    清全部派生状态()
    设待定稿([])
    语音控制器.cancel()
    coordinator.release(ownerId)
    取消在途校对()
    清空预览()
  }

  function userEditedText(text: string) {
    // 031 FR-023：双人/审讯录音（含定稿）期间转写只读，忽略人工编辑，不静默覆盖实时转写。
    if (转写只读()) return
    // 人工编辑使在途/待处理的会话任务回包作废，不得覆盖用户编辑；在途会话收口为终态。
    丢弃会话运行态()
    收口在途会话(会话编辑取消提示)
    // 031：段落结果基于旧文本，人工编辑后清除旧段落状态（在途回包随下方代次推进作废）。
    清理段落状态()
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
    if (采集忙碌阶段()) {
      // 031：录音/定稿进行中清空只清草稿文本与派生状态（FR-021），保留本次录音模式、
      // 活动/待处理会话 ID 与只读守卫：继续录音后停止仍按开始时模式进入分离/校对流水线。
      作废记录任务()
      作废会话任务()
      活动任务模式 = undefined
      设高亮轮次(undefined)
      清全部派生状态()
      store.clear(path)
      写存储模式(本次录音模式() ?? 读存储模式())
      设待定稿([])
      return
    }
    // 031：空闲清空：清会话/段落派生状态与任务；模式及其他运行态归位默认单人口述。
    丢弃会话运行态()
    清全部派生状态()
    store.clear(path)
    写存储模式("dictation")
    设待定稿([])
    设本次录音模式(undefined)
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
    // 031：插入尝试使在途会话任务作废；成功则连会话/段落状态一起清掉。
    作废会话任务()
    作废记录任务()

    let 成功 = false
    try {
      成功 = deps.applyInsert(文本)
    } catch {
      成功 = false
    }
    if (成功) {
      丢弃会话运行态()
      清全部派生状态()
      store.clear(path)
      写存储模式("dictation")
      设本次录音模式(undefined)
      return true
    }
    收口在途会话(会话取消提示)
    deps.toast("voice.error.insertFailed")
    return false
  }

  /**
   * 031 T016：按层插入多模式会话。文本由当前会话生成（voice-insert-content），
   * 成果仍走 `applyInsert`（RichtextView 既有 `改草稿` 自动保存/冲突/撤销）。
   * 未就绪/空内容/单人口述/忙碌/IME 拒绝且无任何副作用（不清草稿、不 toast、不作废在途）。
   */
  function 执行按层插入(层: 插入层): 按层插入结果 {
    if (层 !== "raw" && 层 !== "record") return { ok: false, reason: "未知插入层" }
    if (采集忙碌阶段()) return { ok: false, reason: "录音中不能插入" }
    if (输入法组合中() || 待定稿数() > 0) return { ok: false, reason: "输入法组合中不能插入" }
    const 会话 = 读存储会话()
    if (会话 === undefined) return { ok: false, reason: "没有可插入的语音会话" }
    if (会话.mode === "dictation") return { ok: false, reason: "单人口述请使用普通插入" }
    if (!层可插入(会话, 层)) {
      return {
        ok: false,
        reason: 层 === "raw" ? "原始转写尚未就绪或为空" : "整理稿尚未就绪或为空",
      }
    }
    const 文本 = 层 === "raw" ? 原始层插入文本(会话) : 整理层插入文本(会话)
    if (文本 === "") {
      return { ok: false, reason: 层 === "raw" ? "没有可插入的原始转写" : "没有可插入的整理稿" }
    }

    // 插入尝试作废在途校对/会话/整理回包：失败也不得让旧回包覆盖已保留状态。
    作废在途校对()
    作废会话任务()
    作废记录任务()

    let 成功 = false
    try {
      成功 = deps.applyInsert(文本)
    } catch {
      成功 = false
    }
    if (成功) {
      丢弃会话运行态()
      清全部派生状态()
      store.clear(path)
      写存储模式("dictation")
      设本次录音模式(undefined)
      return { ok: true }
    }
    收口在途会话(会话取消提示)
    deps.toast("voice.error.insertFailed")
    return { ok: false, reason: "插入失败" }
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
    insertLayer: 执行按层插入,
    cancelForLifecycle,
    dispose,
    mode: () => 当前模式(),
    setMode: 设置模式,
    transcriptReadOnly: 转写只读,
    sessionId: () => 活动会话ID(),
    session: () => 读存储会话(),
    paragraphState: () => 读存储段落(),
    beginSessionTask: 开始会话任务,
    isSessionTaskCurrent: 会话任务仍有效,
    commitSession: 提交会话,
    applyRoleMapping: 应用角色映射,
    renameSpeaker: 重命名说话人,
    mergeSpeakers: 合并说话人命令,
    splitSpeaker: 拆分说话人命令,
    editTurn: 编辑轮次,
    editRecordBlock: 编辑整理块,
    addRecordNote: 添加整理备注,
    generateRecord: 生成整理稿,
    highlightedTurnId: () => 高亮轮次(),
    highlightTurn: 高亮来源轮次,
  }
}
