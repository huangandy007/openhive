import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import { Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 英文词典 } from "@/i18n/en"
import { dict as 中文词典 } from "@/i18n/zh"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { DiarizationApi } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi } from "@/voice/proofread-api"
import type { RecordOutcome, RecordRequest, StructureApi } from "@/voice/structure-api"
import type { VoicePhase, VoiceState } from "@/voice/types"
import { VoiceButton } from "@/voice/voice-button"
import { 创建文档语音控制器, type 文档语音控制器 } from "./voice-draft-controller"
import {
  取语音会话,
  取语音模式,
  清空全部语音草稿,
  设语音会话,
  设语音草稿文本,
  设语音模式,
} from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"
import { DocumentVoice } from "./voice-panel"
import { VoiceSessionView } from "./voice-session-view"
import { 构建轮次 } from "./voice-turns"
import type {
  SpeakerClusterResult,
  SpeakerLabel,
  VoiceRecordBlock,
  VoiceSegmentRecord,
  VoiceSessionDraft,
  VoiceTurn,
} from "./voice-session-types"

/**
 * 031 T014 · 审讯原始层视图、手动角色映射与说话人修正
 * （FR-002 / FR-010 / FR-013 / FR-014 / FR-015 / FR-016 / FR-018 / FR-021 / FR-024 / FR-026）。
 *
 * 全部用真实控制器 + 真实内存 store + 替身接口；不碰真实麦克风/网络/模型。
 * DOM「不存在」断言一律布尔比较（LEARNINGS #013-12）。
 */

const 路径 = "docs/session-view.md"

const 挂过的: Array<() => void> = []

beforeEach(() => {
  清空全部语音草稿()
  重置语音面板偏好仅测试()
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  toaster.clear()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
})

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

function 挂到(内容: () => JSX.Element, locale: "zh" | "en" = "zh") {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale={locale}>
          <DialogProvider>{内容()}</DialogProvider>
        </LanguageProvider>
      </PlatformProvider>
    ),
    宿主,
  )
  const 卸载 = () => {
    if (已卸) return
    已卸 = true
    停()
    宿主.remove()
  }
  挂过的.push(卸载)
  return { 宿主, 卸载 }
}

const 歇两拍 = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

async function 等微任务() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await 歇两拍()
}

async function 准备中文() {
  await loadLocaleDict("zh")
}

function 点(元素: Element) {
  元素.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
}

function 查元素(宿主: HTMLElement, 选择器: string): HTMLElement {
  const 元素 = 宿主.querySelector<HTMLElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查按钮(宿主: HTMLElement, 选择器: string): HTMLButtonElement {
  const 元素 = 宿主.querySelector<HTMLButtonElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查下拉(宿主: HTMLElement, 选择器: string): HTMLSelectElement {
  const 元素 = 宿主.querySelector<HTMLSelectElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查输入(宿主: HTMLElement, 选择器: string): HTMLInputElement {
  const 元素 = 宿主.querySelector<HTMLInputElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查文本域(宿主: HTMLElement, 选择器: string): HTMLTextAreaElement {
  const 元素 = 宿主.querySelector<HTMLTextAreaElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

const 有 = (宿主: HTMLElement, 选择器: string) => 宿主.querySelector(选择器) !== null

function 点按钮(宿主: HTMLElement, 选择器: string) {
  const 元素 = 查按钮(宿主, 选择器)
  expect(元素.disabled, `按钮 ${选择器} 不应禁用`).toBe(false)
  元素.click()
}

function 选下拉(宿主: HTMLElement, 选择器: string, 值: string) {
  const 元素 = 查下拉(宿主, 选择器)
  元素.value = 值
  元素.dispatchEvent(new Event("change", { bubbles: true }))
}

function 填输入(宿主: HTMLElement, 选择器: string, 值: string) {
  const 元素 = 查输入(宿主, 选择器)
  元素.value = 值
  元素.dispatchEvent(new Event("input", { bubbles: true }))
}

function 填文本域(宿主: HTMLElement, 选择器: string, 值: string) {
  const 元素 = 查文本域(宿主, 选择器)
  元素.value = 值
  元素.dispatchEvent(new Event("input", { bubbles: true }))
}

interface 假底层语音 extends VoiceController {
  deps: VoiceControllerDeps
  enterPhase(phase: VoicePhase): void
  final(text: string): void
}

function 建假底层语音(deps: VoiceControllerDeps): 假底层语音 {
  let phase: VoicePhase = "idle"
  const 状态 = (): VoiceState => ({ phase })
  const 写相位 = (next: VoicePhase) => {
    phase = next
    deps.onStateChange?.(状态())
  }
  return {
    deps,
    state: 状态,
    elapsedMs: () => 0,
    droppedFrames: () => 0,
    toggle() {
      if (phase === "idle" || phase === "error") 写相位("requesting_permission")
      else if (phase === "recording") 写相位("finalizing")
    },
    cancel() {
      if (phase !== "idle") 写相位("idle")
    },
    dispose() {
      写相位("idle")
    },
    enterPhase(next) {
      写相位(next)
    },
    final(text) {
      deps.onFinal(text)
    },
  }
}

let 控制器序号 = 0

interface 控制器环境 {
  controller: 文档语音控制器
  recordRequests: RecordRequest[]
  inserted: string[]
}

interface 控制器环境选项 {
  diarizationApi?: DiarizationApi
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
  onVoice?: (voice: 假底层语音) => void
  recordHandler?: (input: RecordRequest) => RecordOutcome | Promise<RecordOutcome>
  applyInsert?: (text: string) => boolean
}

function 建控制器环境(选项: 控制器环境选项 = {}): 控制器环境 {
  const recordRequests: RecordRequest[] = []
  const inserted: string[] = []
  const structureApi: StructureApi = {
    async paragraph() {
      return { kind: "failed" }
    },
    async record(input) {
      recordRequests.push(input)
      if (选项.recordHandler !== undefined) return await 选项.recordHandler(input)
      return { kind: "failed" }
    },
  }
  const coordinator = createVoiceCaptureCoordinator()
  const controller = 创建文档语音控制器({
    path: 路径,
    ownerId: `document:${路径}#view-${++控制器序号}`,
    coordinator,
    createVoiceController: (deps) => {
      const voice = 建假底层语音(deps)
      选项.onVoice?.(voice)
      return voice
    },
    proofreadApi: 选项.proofreadApi ?? {
      async proofread() {
        return { kind: "failed" }
      },
    },
    currentModel: 选项.currentModel ?? (() => undefined),
    toast: () => {},
    applyInsert: (text) => {
      inserted.push(text)
      return 选项.applyInsert ? 选项.applyInsert(text) : true
    },
    structureApi,
    ...(选项.diarizationApi === undefined ? {} : { diarizationApi: 选项.diarizationApi }),
    ...(选项.cluster === undefined ? {} : { cluster: 选项.cluster }),
  })
  return { controller, recordRequests, inserted }
}

/** 走真实停止后流水线得到 ready 会话（保留待处理会话 ID，可 `beginSessionTask()`）。 */
async function 建流水线就绪环境(): Promise<控制器环境 & { voice: 假底层语音 }> {
  设语音模式(路径, "interrogation")
  const 模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }
  const 段们: VoiceSegmentRecord[] = [
    { id: "seg1", startMs: 0, endMs: 2000, text: "甲" },
    { id: "seg2", startMs: 2000, endMs: 4000, text: "乙" },
    { id: "seg3", startMs: 4000, endMs: 6000, text: "丙" },
  ]
  const 聚类结果: SpeakerClusterResult = {
    status: "clustered",
    presetSpeakers: 3,
    presetFallback: false,
    speakerCount: 3,
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
      { id: "s3", label: "说话人3", confidence: "high" },
    ],
    assignments: [
      { segmentId: "seg1", speakerId: "s1", confidence: "high" },
      { segmentId: "seg2", speakerId: "s2", confidence: "high" },
      { segmentId: "seg3", speakerId: "s3", confidence: "high" },
    ],
  }
  let voice: 假底层语音 | undefined
  const env = 建控制器环境({
    diarizationApi: {
      async session(sessionId) {
        return { kind: "ok", sessionId, segments: 段们 }
      },
    },
    proofreadApi: {
      async proofread(input) {
        return { kind: "ok", text: `${input.text}校对`, corrected: true }
      },
    },
    currentModel: () => 模型,
    cluster: () => 聚类结果,
    onVoice: (value) => {
      voice = value
    },
  })
  env.controller.toggleRecording()
  if (voice === undefined) throw new Error("未创建假底层语音")
  voice.enterPhase("recording")
  voice.enterPhase("finalizing")
  voice.enterPhase("idle")
  await 等微任务()
  expect(env.controller.session()?.rawStatus).toBe("ready")
  return { ...env, voice }
}

function 装载会话(会话: VoiceSessionDraft, 文本 = "实时转写") {
  设语音模式(路径, 会话.mode)
  设语音会话(路径, 会话)
  if (文本 !== "") 设语音草稿文本(路径, 文本)
}

/** 审讯就绪会话（3 人；匿名或已映射）。 */
function 建审讯就绪会话(选项: { anonymous?: boolean; lowTurn?: boolean } = {}): VoiceSessionDraft {
  const speakers: SpeakerLabel[] = 选项.anonymous
    ? [
        { id: "s1", label: "说话人1", confidence: "high" },
        { id: "s2", label: "说话人2", confidence: "high" },
        { id: "s3", label: "说话人3", confidence: "high" },
      ]
    : [
        { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
        { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "high" },
        { id: "s3", label: "说话人3", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
      ]
  const segments: VoiceSegmentRecord[] = [
    { id: "seg1", startMs: 0, endMs: 5000, text: "甲原话" },
    { id: "seg2", startMs: 16000, endMs: 21000, text: "乙原话" },
    { id: "seg3", startMs: 21000, endMs: 26000, text: "丙原话" },
  ]
  const turns: VoiceTurn[] = [
    {
      id: "t1",
      speakerId: "s1",
      startMs: 0,
      endMs: 5000,
      text: "甲原话",
      correctedText: "甲校对",
      proofreadStatus: "done",
      confidence: "high",
    },
    {
      id: "t2",
      speakerId: "s2",
      startMs: 16000,
      endMs: 21000,
      text: "乙原话",
      proofreadStatus: "failed",
      confidence: 选项.lowTurn ? "low" : "high",
    },
    {
      id: "t3",
      speakerId: "s3",
      startMs: 21000,
      endMs: 26000,
      text: "丙原话",
      correctedText: "丙校对",
      proofreadStatus: "done",
      confidence: "high",
    },
  ]
  return {
    mode: "interrogation",
    segments,
    speakers,
    turns,
    silences: [{ startMs: 5000, endMs: 16000 }],
    rawStatus: "ready",
    ...(选项.anonymous ? {} : { roleMappingConfirmed: true }),
  }
}

/** 对话就绪会话（2 人匿名）。 */
function 建对话就绪会话(): VoiceSessionDraft {
  return {
    mode: "dialogue",
    segments: [
      { id: "seg1", startMs: 0, endMs: 4000, text: "医生原话" },
      { id: "seg2", startMs: 14000, endMs: 18000, text: "患者原话" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "医生原话",
        correctedText: "医生校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 14000,
        endMs: 18000,
        text: "患者原话",
        correctedText: "患者校对",
        proofreadStatus: "done",
        confidence: "high",
      },
    ],
    silences: [{ startMs: 4000, endMs: 14000 }],
    rawStatus: "ready",
  }
}

/** 供合并/拆分校验的审讯会话：4 轮次、3 说话人，含低置信 s2 与 3 个沉默缺口。 */
function 建修正会话(): VoiceSessionDraft {
  return {
    mode: "interrogation",
    segments: [
      { id: "seg1", startMs: 0, endMs: 2000, text: "甲一" },
      { id: "seg2", startMs: 2000, endMs: 4000, text: "甲二" },
      { id: "seg3", startMs: 14000, endMs: 16000, text: "乙一" },
      { id: "seg4", startMs: 16000, endMs: 18000, text: "乙二" },
      { id: "seg5", startMs: 28000, endMs: 30000, text: "丙一" },
      { id: "seg6", startMs: 40000, endMs: 42000, text: "甲三" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
      { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "low" },
      { id: "s3", label: "说话人3", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲一甲二",
        correctedText: "甲一甲二校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 14000,
        endMs: 18000,
        text: "乙一乙二",
        correctedText: "乙一乙二校对",
        proofreadStatus: "done",
        confidence: "low",
      },
      {
        id: "t3",
        speakerId: "s3",
        startMs: 28000,
        endMs: 30000,
        text: "丙一",
        correctedText: "丙一校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t4",
        speakerId: "s1",
        startMs: 40000,
        endMs: 42000,
        text: "甲三",
        correctedText: "甲三校对",
        proofreadStatus: "done",
        confidence: "high",
      },
    ],
    silences: [
      { startMs: 4000, endMs: 14000 },
      { startMs: 18000, endMs: 28000 },
      { startMs: 30000, endMs: 40000 },
    ],
    rawStatus: "ready",
    roleMappingConfirmed: true,
    recordStatus: "ready",
    record: [{ kind: "qa", sourceTurnIds: ["t1"], question: "问", answer: "答" }],
  }
}

const 视图模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }

function 造完整整理块(): readonly VoiceRecordBlock[] {
  return [
    {
      kind: "qa",
      sourceTurnIds: ["t1", "t3"],
      question: "你叫什么？",
      answer: "我叫张三。",
      confirmations: ["侦查员复述后，嫌疑人确认姓名"],
    },
    { kind: "note", sourceTurnIds: ["t2"], text: "侦查员提醒如实回答" },
    { kind: "fallback", sourceTurnIds: ["t2", "t3"], reasons: ["关键事实未保留"] },
  ]
}

function 造整理就绪会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return {
    ...建审讯就绪会话(),
    recordStatus: "ready",
    record: 造完整整理块(),
    ...覆盖,
  }
}

function 挂会话视图(控制器: 文档语音控制器) {
  return 挂到(
    () => (
      <Show when={取语音会话(路径)}>
        {(会话) => (
          <VoiceSessionView
            session={会话()}
            highlightedTurnId={控制器.highlightedTurnId()}
            onHighlightTurn={(turnId) => 控制器.highlightTurn(turnId)}
            onApplyRoleMapping={(mapping) => 控制器.applyRoleMapping(mapping)}
            onRenameSpeaker={(speakerId, label) => 控制器.renameSpeaker(speakerId, label)}
            onMergeSpeakers={(fromId, intoId) => 控制器.mergeSpeakers(fromId, intoId)}
            onSplitSpeaker={(turnId, options) => 控制器.splitSpeaker(turnId, options)}
            onGenerateRecord={() => 控制器.generateRecord()}
            onEditTurn={(turnId, text) => 控制器.editTurn(turnId, text)}
            onEditRecordBlock={(index, update) => 控制器.editRecordBlock(index, update)}
            onAddRecordNote={(text) => 控制器.addRecordNote(text)}
            onInsertRaw={() => 控制器.insertLayer("raw")}
            onInsertRecord={() => 控制器.insertLayer("record")}
          />
        )}
      </Show>
    ),
    "zh",
  )
}

async function 展开面板(宿主: HTMLElement) {
  const 入口 = 查按钮(宿主, "[data-slot='document-voice-entry']")
  入口.click()
  await 歇两拍()
  expect(有(宿主, "[data-slot='document-voice-panel']")).toBe(true)
}

function 挂存储探针(存储: Storage) {
  const 原写 = 存储.setItem.bind(存储)
  const 原删 = 存储.removeItem.bind(存储)
  const 原清 = 存储.clear.bind(存储)
  const 写 = mock((name: string, value: string) => 原写(name, value))
  const 删 = mock((name: string) => 原删(name))
  const 清 = mock(() => 原清())
  const 定义 = (键: "setItem" | "removeItem" | "clear", 值: unknown) =>
    Object.defineProperty(存储, 键, { value: 值, configurable: true, writable: true })
  定义("setItem", 写)
  定义("removeItem", 删)
  定义("clear", 清)
  return {
    写,
    删,
    清,
    还原() {
      定义("setItem", 原写)
      定义("removeItem", 原删)
      定义("clear", 原清)
    },
  }
}

const 映射选择 = (id: string) => `[data-slot='voice-role-mapping-select'][data-speaker-id='${id}']`
const 映射自定义 = (id: string) => `[data-slot='voice-role-mapping-custom'][data-speaker-id='${id}']`
const 映射自定义角色 = (id: string) =>
  `[data-slot='voice-role-mapping-custom-role'][data-speaker-id='${id}']`
const 改名输入 = (id: string) => `input[data-slot='voice-speaker-rename-input'][data-speaker-id='${id}']`
const 改名按钮 = (id: string) => `button[data-slot='voice-speaker-rename'][data-speaker-id='${id}']`

describe("[FR-010][FR-016] 原始/整理层垂直滚动浏览", () => {
  test("[FR-010][FR-016] 原始转写层与整理层均为带最大高度的垂直滚动容器，长内容可滚动查看", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(造整理就绪会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 审讯整理就绪默认整理层：整理层先可见；切回原始层验证原始转写列表。
    const 整理层 = 查元素(宿主, "[data-slot='document-voice-record-view']")
    const 整理类 = 整理层.getAttribute("class") ?? ""
    expect(整理类.includes("overflow-y-auto")).toBe(true)
    expect(整理类.includes("max-h-[40vh]")).toBe(true)

    const 切原始 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    expect(切原始.disabled).toBe(false)
    点(切原始)
    await 歇两拍()

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 原始类 = 原始层.getAttribute("class") ?? ""
    expect(原始类.includes("overflow-y-auto")).toBe(true)
    expect(原始类.includes("max-h-[40vh]")).toBe(true)
  })
})

describe("[FR-010][FR-013][FR-014][FR-015][FR-016][FR-018][FR-024] 原始转写层渲染", () => {
  test("[FR-010][FR-013][FR-014][FR-015][FR-016][FR-018][FR-024] 原始层展示角色/起止时间/校对文本回退/失败标记/沉默缺口/低置信提示/来源高亮", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话 = 建审讯就绪会话({ lowTurn: true })
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    const 子槽 = [...原始层.children].map((元素) => 元素.getAttribute("data-slot"))
    expect(子槽).toEqual([
      "voice-turn",
      "voice-silence-gap",
      "voice-turn",
      "voice-turn",
    ])

    const 轮次 = [...原始层.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次.map((轮) => 轮.getAttribute("data-turn-id"))).toEqual(["t1", "t2", "t3"])

    const t1 = 轮次[0]
    expect(查元素(t1, "[data-slot='voice-turn-speaker']").textContent).toBe("侦查员甲")
    expect(查元素(t1, "[data-slot='voice-turn-speaker']").getAttribute("data-role")).toBe(
      "investigator",
    )
    expect(查元素(t1, "[data-slot='voice-turn-time']").textContent).toBe("00:00–00:05")
    expect(查元素(t1, "[data-slot='voice-turn-text']").textContent).toBe("甲校对")
    expect(有(t1, "[data-slot='voice-turn-proofread-failed']")).toBe(false)
    expect(有(t1, "[data-slot='voice-turn-low-confidence']")).toBe(false)

    const 沉默 = 查元素(原始层, "[data-slot='voice-silence-gap']")
    expect(沉默.textContent).toBe(
      中文词典["voice.document.silenceGap"].replace("{{duration}}", "00:11"),
    )
    expect(沉默.getAttribute("data-start-ms")).toBe("5000")
    expect(沉默.getAttribute("data-end-ms")).toBe("16000")

    const t2 = 轮次[1]
    expect(查元素(t2, "[data-slot='voice-turn-speaker']").textContent).toBe("侦查员乙")
    expect(查元素(t2, "[data-slot='voice-turn-time']").textContent).toBe("00:16–00:21")
    expect(查元素(t2, "[data-slot='voice-turn-text']").textContent).toBe("乙原话")
    expect(
      查元素(t2, "[data-slot='voice-turn-proofread-failed']").textContent,
    ).toBe(中文词典["voice.document.turnProofreadFailed"])
    expect(
      查元素(t2, "[data-slot='voice-turn-low-confidence']").textContent,
    ).toBe(中文词典["voice.document.lowConfidence"])
    expect(t2.getAttribute("data-confidence")).toBe("low")

    const t3 = 轮次[2]
    expect(查元素(t3, "[data-slot='voice-turn-speaker']").textContent).toBe("犯罪嫌疑人")
    expect(查元素(t3, "[data-slot='voice-turn-speaker']").getAttribute("data-role")).toBe(
      "suspect",
    )
    expect(查元素(t3, "[data-slot='voice-turn-time']").textContent).toBe("00:21–00:26")
    expect(查元素(t3, "[data-slot='voice-turn-text']").textContent).toBe("丙校对")
    expect(有(t3, "[data-slot='voice-turn-low-confidence']")).toBe(false)

    // 来源轮次高亮：控制器 API 定位 + 点击轮次切换。
    for (const 轮 of 轮次) expect(轮.getAttribute("data-highlighted")).toBe("false")
    expect(env.controller.highlightTurn("t2")).toBe(true)
    await 歇两拍()
    expect(t2.getAttribute("data-highlighted")).toBe("true")
    expect(t1.getAttribute("data-highlighted")).toBe("false")
    expect(env.controller.highlightedTurnId()).toBe("t2")

    点(t1)
    await 歇两拍()
    expect(t1.getAttribute("data-highlighted")).toBe("true")
    expect(t2.getAttribute("data-highlighted")).toBe("false")
    expect(env.controller.highlightedTurnId()).toBe("t1")
    expect(env.controller.highlightTurn("不存在")).toBe(false)
    expect(env.controller.highlightedTurnId()).toBe("t1")
  })

  test("[FR-009][FR-018] 同说话人长沉默拆分轮次：原始层 DOM 时间线顺序为 轮次→沉默→轮次，起止时间正确", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const segments: VoiceSegmentRecord[] = [
      { id: "seg-a", startMs: 0, endMs: 1000, text: "前" },
      { id: "seg-b", startMs: 16000, endMs: 17000, text: "后" },
    ]
    const { turns, silences } = 构建轮次(segments, [
      { segmentId: "seg-a", speakerId: "s1", confidence: "high" },
      { segmentId: "seg-b", speakerId: "s1", confidence: "high" },
    ])
    const 会话: VoiceSessionDraft = {
      mode: "interrogation",
      segments,
      speakers: [{ id: "s1", label: "说话人1", confidence: "high" }],
      turns,
      silences,
      rawStatus: "ready",
    }
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 子们 = [...原始层.children]
    expect(子们.map((元素) => 元素.getAttribute("data-slot"))).toEqual([
      "voice-turn",
      "voice-silence-gap",
      "voice-turn",
    ])
    expect(
      子们.map((元素) => [
        元素.getAttribute("data-slot"),
        元素.getAttribute("data-start-ms"),
        元素.getAttribute("data-end-ms"),
       ]),
    ).toEqual([
      ["voice-turn", "0", "1000"],
      ["voice-silence-gap", "1000", "16000"],
      ["voice-turn", "16000", "17000"],
    ])
    expect(子们[0]?.getAttribute("data-turn-id")).toBe("t1")
    expect(子们[2]?.getAttribute("data-turn-id")).toBe("t2")
  })
})

describe("[FR-013][FR-014][FR-024] 未映射审讯只出原始层", () => {
  test("[FR-013][FR-014][FR-024] 匿名聚类不自动推断角色/不自动实名、未映射只出原始转写、无整理层且不调用 record", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话 = 建审讯就绪会话({ anonymous: true })
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 原始文案 = 原始层.textContent ?? ""
    expect(原始文案).toContain("说话人1")
    expect(原始文案).toContain("说话人2")
    expect(原始文案).toContain("说话人3")
    for (const 角色 of ["侦查员甲", "侦查员乙", "犯罪嫌疑人"]) {
      expect(原始文案.includes(角色)).toBe(false)
    }
    expect([...原始层.querySelectorAll("[data-slot='voice-turn']")].length).toBe(3)

    const 映射区 = 查元素(宿主, "[data-slot='document-voice-role-mapping']")
    const 选择们 = [...映射区.querySelectorAll<HTMLSelectElement>("[data-slot='voice-role-mapping-select']")]
    expect(选择们.length).toBe(3)
    for (const 选择 of 选择们) expect(选择.value).toBe("")
    const 自定义们 = [...映射区.querySelectorAll<HTMLInputElement>("[data-slot='voice-role-mapping-custom']")]
    expect(自定义们.length).toBe(3)
    for (const 输入 of 自定义们) expect(输入.value).toBe("")

    const 确认 = 查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    expect(确认.disabled).toBe(true)
    expect(查元素(宿主, "[data-slot='document-voice-role-mapping-pending']").textContent).toBe(
      中文词典["voice.document.roleMappingPending"],
    )
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    // 控制器/存储未被自动改写：仍是匿名、未确认。
    const 当前 = 取语音会话(路径)
    expect(当前?.speakers.every((说话人) => 说话人.role === undefined)).toBe(true)
    expect(当前?.speakers.every((说话人) => 说话人.roleLabel === undefined)).toBe(true)
    expect(当前?.roleMappingConfirmed).toBe(undefined)
    expect(env.recordRequests).toEqual([])

    // 等若干微任务，确认没有任何自动整理调用。
    for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(env.recordRequests).toEqual([])
  })
})

describe("[FR-010][FR-013][FR-014] 手动角色映射", () => {
  test("[FR-010][FR-013][FR-014] 默认选项+自定义+显式确认：更新 role/roleLabel 与原始层标签、触发整理请求、改名不重发、重名重确认重新生成", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(建审讯就绪会话({ anonymous: true }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 选择 = 查下拉(宿主, 映射选择("s1"))
    const 选项文本 = [...选择.options].map((选项) => 选项.textContent)
    expect(选项文本).toContain(中文词典["voice.document.roleInvestigatorA"])
    expect(选项文本).toContain(中文词典["voice.document.roleInvestigatorB"])
    expect(选项文本).toContain(中文词典["voice.document.roleSuspect"])
    expect(选项文本).toContain(中文词典["voice.document.roleCustomPlaceholder"])

    选下拉(宿主, 映射选择("s1"), "investigator_a")
    选下拉(宿主, 映射选择("s2"), "suspect")
    填输入(宿主, 映射自定义("s3"), "记录员")
    await 歇两拍()
    选下拉(宿主, 映射自定义角色("s3"), "other")
    await 歇两拍()

    expect(查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']").disabled).toBe(
      false,
    )
    expect(env.recordRequests).toEqual([])
    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()

    const 映射后 = 取语音会话(路径)!
    expect(映射后.speakers).toEqual([
      { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
      { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
      { id: "s3", label: "说话人3", role: "other", roleLabel: "记录员", confidence: "high" },
    ])
    expect(映射后.roleMappingConfirmed).toBe(true)
    expect(映射后.turns).toEqual(建审讯就绪会话({ anonymous: true }).turns)
    expect(env.recordRequests).toHaveLength(1)
    const 首次请求 = env.recordRequests[0]
    expect(首次请求.mode).toBe("interrogation")
    expect(
      首次请求.speakers.map((说话人) => ({
        id: 说话人.id,
        label: 说话人.label,
        role: 说话人.role,
        roleLabel: 说话人.roleLabel,
      })),
    ).toEqual([
      { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
      { id: "s2", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
      { id: "s3", label: "记录员", role: "other", roleLabel: "记录员" },
    ])
    expect(首次请求.turns.map((轮次) => 轮次.text)).toEqual(["甲校对", "乙原话", "丙校对"])
    expect(首次请求.providerID).toBe("provider-a")
    expect(首次请求.modelID).toBe("model-a")
    expect(映射后.recordStatus).toBe("failed")
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    const 轮次们 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(
      轮次们.map((轮) => 查元素(轮, "[data-slot='voice-turn-speaker']").textContent),
    ).toEqual(["侦查员甲", "犯罪嫌疑人", "记录员"])
    expect(有(宿主, "[data-slot='document-voice-role-mapping-pending']")).toBe(false)

    // 映射后改名：显示名同步、角色语义保持、文本/轮次不变。
    const 原轮次 = 映射后.turns.map((轮) => ({ ...轮 }))
    填输入(宿主, 改名输入("s1"), "张警官")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()
    const 改名后 = 取语音会话(路径)!
    expect(改名后.speakers[0]).toEqual({
      id: "s1",
      label: "张警官",
      role: "investigator",
      roleLabel: "张警官",
      confidence: "high",
    })
    expect(改名后.turns).toEqual(原轮次)
    expect(改名后.roleMappingConfirmed).toBe(true)
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("张警官")
    // 改名保留整理状态、不重发整理请求。
    expect(改名后.recordStatus).toBe("failed")
    expect(env.recordRequests).toHaveLength(1)

    // 重名自定义角色允许并保持可读；未改动的映射语义不被覆盖（s1 仍是 investigator）。
    填输入(宿主, 映射自定义("s3"), "张警官")
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()
    const 重名后 = 取语音会话(路径)!
    expect(重名后.speakers.map((说话人) => 说话人.roleLabel)).toEqual([
      "张警官",
      "犯罪嫌疑人",
      "张警官",
    ])
    expect(重名后.speakers[0]?.role).toBe("investigator")
    expect(重名后.speakers[1]?.role).toBe("suspect")
    expect(重名后.speakers[2]?.role).toBe("other")
    expect(重名后.roleMappingConfirmed).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-role-mapping-error']")).toBe(false)
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("张警官")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t3'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("张警官")
    // 重新确认映射会再次调用整理接口。
    expect(env.recordRequests).toHaveLength(2)
    expect(env.recordRequests[1]?.speakers.map((说话人) => [说话人.label, 说话人.role])).toEqual([
      ["张警官", "investigator"],
      ["犯罪嫌疑人", "suspect"],
      ["张警官", "other"],
    ])
  })

  test("[FR-014][FR-019] 自定义角色名保留已选语义角色：张警官=investigator、王某=suspect，请求角色正确且不按文本推断", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(建审讯就绪会话({ anonymous: true }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 先选默认语义角色，再改写为自定义姓名：语义角色必须保留（不再按文本名称落回 other）。
    选下拉(宿主, 映射选择("s1"), "investigator_a")
    填输入(宿主, 映射自定义("s1"), "张警官")
    选下拉(宿主, 映射选择("s2"), "suspect")
    填输入(宿主, 映射自定义("s2"), "王某")
    // 直接输入自定义名后必须显式选择语义角色（不按文本推断）；选「其他」保持 other。
    填输入(宿主, 映射自定义("s3"), "记录员")
    await 歇两拍()
    选下拉(宿主, 映射自定义角色("s3"), "other")
    await 歇两拍()

    expect(查下拉(宿主, 映射选择("s1")).value).toBe("custom")
    expect(查下拉(宿主, 映射选择("s2")).value).toBe("custom")
    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()

    const 映射后 = 取语音会话(路径)!
    expect(映射后.roleMappingConfirmed).toBe(true)
    expect(映射后.speakers.map((说话人) => [说话人.role, 说话人.roleLabel])).toEqual([
      ["investigator", "张警官"],
      ["suspect", "王某"],
      ["other", "记录员"],
    ])
    expect(env.recordRequests).toHaveLength(1)
    expect(
      env.recordRequests[0]?.speakers.map((说话人) => [说话人.label, 说话人.role, 说话人.roleLabel]),
    ).toEqual([
      ["张警官", "investigator", "张警官"],
      ["王某", "suspect", "王某"],
      ["记录员", "other", "记录员"],
    ])
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .getAttribute("data-role"),
    ).toBe("investigator")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t2'] [data-slot='voice-turn-speaker']")
        .getAttribute("data-role"),
    ).toBe("suspect")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t3'] [data-slot='voice-turn-speaker']")
        .getAttribute("data-role"),
    ).toBe("other")
  })

  test("[FR-014] 映射不完整时确认按钮禁用且缺失角色不落库；重复点击不会部分写入", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建审讯就绪会话({ anonymous: true }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    选下拉(宿主, 映射选择("s1"), "investigator_a")
    await 歇两拍()
    const 确认 = 查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    expect(确认.disabled).toBe(true)
    确认.click()
    await 歇两拍()

    const 当前 = 取语音会话(路径)!
    expect(当前.speakers.every((说话人) => 说话人.role === undefined)).toBe(true)
    expect(当前.roleMappingConfirmed).toBe(undefined)
    expect(查元素(宿主, "[data-slot='document-voice-role-mapping-pending']").textContent).toBe(
      中文词典["voice.document.roleMappingPending"],
    )
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-014] 直接自定义角色名+显式语义选择：侦查员张警官/嫌疑人王某 映射成功，会话与请求角色正确且不按文本推断", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(建审讯就绪会话({ anonymous: true }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 直接输入自定义名（不先选默认角色）：语义角色选择器出现且初始未选，确认仍禁用（不按文本推断）。
    填输入(宿主, 映射自定义("s1"), "张警官")
    await 歇两拍()
    expect(查下拉(宿主, 映射选择("s1")).value).toBe("custom")
    expect(查下拉(宿主, 映射自定义角色("s1")).value).toBe("")
    const 角色选项 = [...查下拉(宿主, 映射自定义角色("s1")).options].map((项) => 项.textContent)
    expect(角色选项).toContain(中文词典["voice.document.roleInvestigator"])
    expect(角色选项).toContain(中文词典["voice.document.roleSuspect"])
    expect(角色选项).toContain(中文词典["voice.document.roleOther"])
    选下拉(宿主, 映射自定义角色("s1"), "investigator")

    填输入(宿主, 映射自定义("s2"), "嫌疑人王某")
    await 歇两拍()
    expect(查下拉(宿主, 映射自定义角色("s2")).value).toBe("")
    expect(查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']").disabled).toBe(true)
    选下拉(宿主, 映射自定义角色("s2"), "suspect")

    填输入(宿主, 映射自定义("s3"), "记录员")
    await 歇两拍()
    选下拉(宿主, 映射自定义角色("s3"), "other")
    await 歇两拍()
    expect(查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']").disabled).toBe(false)

    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()

    const 映射后 = 取语音会话(路径)!
    expect(映射后.roleMappingConfirmed).toBe(true)
    expect(映射后.speakers.map((人) => [人.role, 人.roleLabel])).toEqual([
      ["investigator", "张警官"],
      ["suspect", "嫌疑人王某"],
      ["other", "记录员"],
    ])
    expect(env.recordRequests).toHaveLength(1)
    const 请求 = env.recordRequests[0]!
    expect(请求.speakers.map((人) => [人.label, 人.role, 人.roleLabel])).toEqual([
      ["张警官", "investigator", "张警官"],
      ["嫌疑人王某", "suspect", "嫌疑人王某"],
      ["记录员", "other", "记录员"],
    ])
    // 后端同款 Q/A 闸门：请求角色集合须同时包含侦查员与嫌疑人。
    const 角色集 = new Set(请求.speakers.map((人) => 人.role))
    expect(角色集.has("investigator")).toBe(true)
    expect(角色集.has("suspect")).toBe(true)
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("张警官")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t2'] [data-slot='voice-turn-speaker']")
        .getAttribute("data-role"),
    ).toBe("suspect")
  })

  test("[FR-014] 全 other 或缺嫌疑人时确认按钮禁用并提示必要角色：不调用 record、不写会话；补齐后启用", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(建审讯就绪会话({ anonymous: true }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    for (const [id, 名] of [["s1", "甲"], ["s2", "乙"], ["s3", "丙"]] as const) {
      填输入(宿主, 映射自定义(id), 名)
      await 歇两拍()
      选下拉(宿主, 映射自定义角色(id), "other")
      await 歇两拍()
    }
    const 待确认 = () => 查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    expect(待确认().disabled).toBe(true)
    expect(
      查元素(宿主, "[data-slot='document-voice-role-mapping-needs-roles']").textContent,
    ).toBe(中文词典["voice.document.roleMappingNeedsRoles"])
    expect(env.recordRequests).toEqual([])
    expect(取语音会话(路径)?.roleMappingConfirmed).toBe(undefined)

    选下拉(宿主, 映射选择("s1"), "investigator_a")
    选下拉(宿主, 映射选择("s2"), "suspect")
    await 歇两拍()
    expect(待确认().disabled).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping-needs-roles']")).toBe(false)
    expect(env.recordRequests).toEqual([])

    选下拉(宿主, 映射选择("s2"), "investigator_b")
    await 歇两拍()
    expect(待确认().disabled).toBe(true)
    expect(
      查元素(宿主, "[data-slot='document-voice-role-mapping-needs-roles']").textContent,
    ).toBe(中文词典["voice.document.roleMappingNeedsRoles"])
    待确认().click()
    await 歇两拍()
    expect(env.recordRequests).toEqual([])
    expect(取语音会话(路径)?.roleMappingConfirmed).toBe(undefined)
    expect(取语音会话(路径)?.speakers.every((人) => 人.role === undefined)).toBe(true)
  })
})

describe("[FR-010][FR-014] 对话模式与说话人改名", () => {
  test("[FR-010][FR-014] 双人对话不出现角色映射；改名只改标签不改文本/时间/轮次，空名拒绝、重名允许", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话 = 建对话就绪会话()
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping-confirm']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-speaker-actions']")).toBe(true)
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["说话人1", "说话人2"])

    const 原轮次 = 会话.turns.map((轮次) => ({ ...轮次 }))
    const 原沉默 = 会话.silences.map((缺口) => ({ ...缺口 }))
    const 原段 = 会话.segments.map((段) => ({ ...段 }))

    填输入(宿主, 改名输入("s1"), "医生")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()

    const 改名后 = 取语音会话(路径)!
    expect(改名后.speakers.map((说话人) => 说话人.label)).toEqual(["医生", "说话人2"])
    expect(改名后.turns).toEqual(原轮次)
    expect(改名后.silences).toEqual(原沉默)
    expect(改名后.segments).toEqual(原段)
    expect(改名后.roleMappingConfirmed).toBe(undefined)
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("医生")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-text']")
        .textContent,
    ).toBe("医生校对")

    // 空名被拒绝并提示，会话不变。
    填输入(宿主, 改名输入("s1"), "   ")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-speaker-error']")).toBe(true)
    expect(取语音会话(路径)?.speakers.map((说话人) => 说话人.label)).toEqual(["医生", "说话人2"])
    expect(取语音会话(路径)?.turns).toEqual(原轮次)

    // 重名标签允许且显示一致，不改变文本/轮次。
    填输入(宿主, 改名输入("s2"), "医生")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s2"))
    await 歇两拍()
    const 重名后 = 取语音会话(路径)!
    expect(重名后.speakers.map((说话人) => 说话人.label)).toEqual(["医生", "医生"])
    expect(重名后.turns).toEqual(原轮次)
    expect(有(宿主, "[data-slot='document-voice-speaker-error']")).toBe(false)
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["医生", "医生"])
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-009][FR-010][FR-014] 双人对话支持合并/拆分说话人（无角色映射区），重算轮次/沉默且不触发整理调用", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建对话就绪会话())
    const { 宿主, 卸载 } = 挂会话视图(env.controller)
    await 歇两拍()

    选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s2")
    选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-merge']")
    await 歇两拍()

    const 合并后 = 取语音会话(路径)!
    expect(合并后.mode).toBe("dialogue")
    expect(合并后.speakers.map((说话人) => 说话人.id)).toEqual(["s1"])
    expect(合并后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text])).toEqual([
      ["s1", 0, 4000, "医生原话"],
      ["s1", 14000, 18000, "患者原话"],
    ])
    expect(合并后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(合并后.roleMappingConfirmed).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["说话人1", "说话人1"])
    expect(env.recordRequests).toEqual([])

    卸载()
    await 歇两拍()
    清空全部语音草稿()

    const env2 = 建控制器环境()
    装载会话(建对话就绪会话())
    const { 宿主: 宿主2 } = 挂会话视图(env2.controller)
    await 歇两拍()

    选下拉(宿主2, "select[data-slot='voice-speaker-split-turn']", "t1")
    填输入(宿主2, "input[data-slot='voice-speaker-split-label']", "新说话人")
    await 歇两拍()
    点按钮(宿主2, "button[data-slot='voice-speaker-split']")
    await 歇两拍()

    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.speakers.map((说话人) => 说话人.id)).toEqual(["s2", "s3"])
    expect(拆分后.speakers[1]).toEqual({ id: "s3", label: "新说话人", confidence: "high" })
    expect(拆分后.turns.map((轮次) => 轮次.speakerId)).toEqual(["s3", "s2"])
    expect(拆分后.turns.map((轮次) => 轮次.text)).toEqual(["医生原话", "患者原话"])
    expect(拆分后.turns[0]?.correctedText).toBe(undefined)
    expect(拆分后.turns[1]?.correctedText).toBe("患者校对")
    expect(拆分后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(拆分后.roleMappingConfirmed).toBe(undefined)
    expect(有(宿主2, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(
      [...宿主2.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["新说话人", "说话人2"])
    expect(env2.recordRequests).toEqual([])
  })
})

describe("[FR-014][FR-024] 合并与拆分说话人", () => {
  test("[FR-014][FR-024] 合并说话人：非法合并不改会话并提示；合法合并重算 speakers/turns/silences、低置信可见、整理过期", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建修正会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s1")
    选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-merge']")
    await 歇两拍()
    expect(查元素(宿主, "[data-slot='document-voice-speaker-error']").textContent).toBe(
      "不能合并同一个说话人",
    )
    expect(取语音会话(路径)?.turns.length).toBe(4)
    expect(取语音会话(路径)?.speakers.length).toBe(3)
    expect(取语音会话(路径)?.recordStatus).toBe("ready")

    选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s2")
    选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-merge']")
    await 歇两拍()

    const 合并后 = 取语音会话(路径)!
    expect(合并后.speakers.map((说话人) => 说话人.id)).toEqual(["s1", "s3"])
    expect(合并后.speakers[0]?.confidence).toBe("low")
    expect(合并后.speakers[1]?.confidence).toBe("high")
    expect(合并后.speakers[0]?.roleLabel).toBe("侦查员甲")
    expect(合并后.turns).toHaveLength(4)
    expect(合并后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text])).toEqual([
      ["s1", 0, 4000, "甲一甲二"],
      ["s1", 14000, 18000, "乙一乙二"],
      ["s3", 28000, 30000, "丙一"],
      ["s1", 40000, 42000, "甲三"],
    ])
    expect(合并后.turns[0]?.confidence).toBe("high")
    expect(合并后.turns[0]?.correctedText).toBe("甲一甲二校对")
    expect(合并后.turns[1]?.confidence).toBe("low")
    expect(合并后.turns[1]?.correctedText).toBe(undefined)
    expect(合并后.turns[2]?.correctedText).toBe("丙一校对")
    expect(合并后.turns[3]?.correctedText).toBe("甲三校对")
    expect(合并后.silences).toEqual([
      { startMs: 4000, endMs: 14000 },
      { startMs: 18000, endMs: 28000 },
      { startMs: 30000, endMs: 40000 },
    ])
    expect(合并后.roleMappingConfirmed).toBe(true)
    expect(合并后.recordStatus).toBe("idle")
    expect(合并后.record).toBe(undefined)

    expect(有(宿主, "[data-slot='document-voice-speaker-error']")).toBe(false)
    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 轮次们 = [...原始层.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次们).toHaveLength(4)
    expect(查元素(轮次们[0], "[data-slot='voice-turn-speaker']").textContent).toBe("侦查员甲")
    expect(查元素(轮次们[0], "[data-slot='voice-turn-text']").textContent).toBe("甲一甲二校对")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-text']").textContent).toBe("乙一乙二")
    expect(有(轮次们[0], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(轮次们[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(轮次们[2], "[data-slot='voice-turn-low-confidence']")).toBe(false)
    expect(原始层.querySelectorAll("[data-slot='voice-silence-gap']").length).toBe(3)
    expect(
      有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s1']"),
    ).toBe(true)
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-014][FR-024] 拆分说话人：非法拆分被拒绝；合法拆分新建说话人、重算轮次/沉默、角色映射回到未确认、低置信仍可见", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建修正会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 非法轮次（下拉无此值 -> 空串）被 T006 校验拒绝。
    const 轮次下拉 = 查下拉(宿主, "select[data-slot='voice-speaker-split-turn']")
    轮次下拉.value = "t99"
    轮次下拉.dispatchEvent(new Event("change", { bubbles: true }))
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-split']")
    await 歇两拍()
    expect(查元素(宿主, "[data-slot='document-voice-speaker-error']").textContent).toBe(
      "轮次不存在",
    )
    expect(取语音会话(路径)?.turns.length).toBe(4)
    expect(取语音会话(路径)?.speakers.length).toBe(3)
    expect(取语音会话(路径)?.roleMappingConfirmed).toBe(true)

    选下拉(宿主, "select[data-slot='voice-speaker-split-turn']", "t4")
    填输入(宿主, "input[data-slot='voice-speaker-split-label']", "记录员")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-split']")
    await 歇两拍()

    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.speakers.map((说话人) => 说话人.id)).toEqual(["s1", "s2", "s3", "s4"])
    expect(拆分后.speakers[3]).toEqual({
      id: "s4",
      label: "记录员",
      confidence: "high",
    })
    expect(拆分后.speakers[0]?.roleLabel).toBe("侦查员甲")
    expect(拆分后.turns).toHaveLength(4)
    expect(拆分后.turns.map((轮次) => 轮次.speakerId)).toEqual(["s1", "s2", "s3", "s4"])
    expect(拆分后.turns.map((轮次) => 轮次.text)).toEqual(["甲一甲二", "乙一乙二", "丙一", "甲三"])
    expect(拆分后.turns.map((轮次) => [轮次.startMs, 轮次.endMs])).toEqual([
      [0, 4000],
      [14000, 18000],
      [28000, 30000],
      [40000, 42000],
    ])
    expect(拆分后.turns[3]?.correctedText).toBe(undefined)
    expect(拆分后.turns[0]?.correctedText).toBe("甲一甲二校对")
    expect(拆分后.turns[2]?.correctedText).toBe("丙一校对")
    expect(拆分后.silences).toEqual([
      { startMs: 4000, endMs: 14000 },
      { startMs: 18000, endMs: 28000 },
      { startMs: 30000, endMs: 40000 },
    ])
    expect(拆分后.roleMappingConfirmed).toBe(false)
    expect(拆分后.recordStatus).toBe("idle")
    expect(拆分后.record).toBe(undefined)

    expect(有(宿主, "[data-slot='document-voice-speaker-error']")).toBe(false)
    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 轮次们 = [...原始层.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次们).toHaveLength(4)
    expect(查元素(轮次们[3], "[data-slot='voice-turn-speaker']").textContent).toBe("记录员")
    expect(原始层.querySelectorAll("[data-slot='voice-silence-gap']").length).toBe(3)
    // 低置信 s2 的轮次仍可见低置信提示。
    expect(有(轮次们[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(轮次们[0], "[data-slot='voice-turn-low-confidence']")).toBe(false)

    // 新说话人未映射 -> 待映射提示回来，确认按钮禁用。
    expect(查元素(宿主, "[data-slot='document-voice-role-mapping-pending']").textContent).toBe(
      中文词典["voice.document.roleMappingPending"],
    )
    expect(
      查按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']").disabled,
    ).toBe(true)
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-014][FR-012][FR-024] 混合轮次按拆分位置拆段：选择第二段起点拆成两轮次、保留/重置校对正确、整理稿过期；单段轮次无拆分位置", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建修正会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 单段轮次（t3 仅 seg5）：不显示拆分位置选择器。
    选下拉(宿主, "select[data-slot='voice-speaker-split-turn']", "t3")
    await 歇两拍()
    expect(有(宿主, "[data-slot='voice-speaker-split-point']")).toBe(false)

    // 多段轮次（t1 = seg1 甲一 00:00 + seg2 甲二 00:02）：显示整轮 + 第二段起点选项。
    选下拉(宿主, "select[data-slot='voice-speaker-split-turn']", "t1")
    await 歇两拍()
    const 位置选择 = 查下拉(宿主, "select[data-slot='voice-speaker-split-point']")
    expect(位置选择.value).toBe("")
    const 选项们 = [...位置选择.options]
    expect(选项们.map((项) => 项.value)).toEqual(["", "2000"])
    expect(选项们[0]?.textContent).toBe(中文词典["voice.document.speakerSplitWhole"])
    expect(选项们[1]?.textContent ?? "").toContain("00:02")
    expect(选项们[1]?.textContent ?? "").toContain("甲二")

    选下拉(宿主, "select[data-slot='voice-speaker-split-point']", "2000")
    填输入(宿主, "input[data-slot='voice-speaker-split-label']", "记录员")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-split']")
    await 歇两拍()

    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.speakers.map((人) => [人.id, 人.label])).toEqual([
      ["s1", "说话人1"],
      ["s2", "说话人2"],
      ["s3", "说话人3"],
      ["s4", "记录员"],
    ])
    expect(
      拆分后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text]),
    ).toEqual([
      ["s1", 0, 2000, "甲一"],
      ["s4", 2000, 4000, "甲二"],
      ["s2", 14000, 18000, "乙一乙二"],
      ["s3", 28000, 30000, "丙一"],
      ["s1", 40000, 42000, "甲三"],
    ])
    expect(拆分后.turns[0]?.correctedText).toBe(undefined)
    expect(拆分后.turns[1]?.correctedText).toBe(undefined)
    expect(拆分后.turns[2]?.correctedText).toBe("乙一乙二校对")
    expect(拆分后.turns[3]?.correctedText).toBe("丙一校对")
    expect(拆分后.turns[4]?.correctedText).toBe("甲三校对")
    expect(拆分后.silences).toEqual([
      { startMs: 4000, endMs: 14000 },
      { startMs: 18000, endMs: 28000 },
      { startMs: 30000, endMs: 40000 },
    ])
    expect(拆分后.roleMappingConfirmed).toBe(false)
    expect(拆分后.recordStatus).toBe("idle")
    expect(拆分后.record).toBe(undefined)
    expect(env.recordRequests).toEqual([])

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 轮次们 = [...原始层.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次们).toHaveLength(5)
    expect(查元素(轮次们[1], "[data-slot='voice-turn-speaker']").textContent).toBe("记录员")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-text']").textContent).toBe("甲二")
  })
})

describe("[FR-013][FR-014][FR-021] 控制器命令校验", () => {
  test("[FR-013][FR-014][FR-021] 说话人/角色命令仅在就绪会话生效，非法输入拒绝且不改会话", async () => {
    await 准备中文()
    const env = 建控制器环境()
    expect(env.controller.renameSpeaker("s1", "甲").ok).toBe(false)

    const 对话 = 建对话就绪会话()
    装载会话(对话)
    expect(env.controller.applyRoleMapping({}).ok).toBe(false)
    expect(env.controller.renameSpeaker("不存在", "甲").ok).toBe(false)
    expect(env.controller.renameSpeaker("s1", "   ").ok).toBe(false)
    expect(env.controller.mergeSpeakers("s1", "s1").ok).toBe(false)
    expect(env.controller.mergeSpeakers("不存在", "s1").ok).toBe(false)
    expect(env.controller.splitSpeaker("不存在").ok).toBe(false)
    expect(取语音会话(路径)).toEqual(对话)

    // 非就绪（separating）时拒绝任何修改。
    清空全部语音草稿()
    const 分离中: VoiceSessionDraft = {
      mode: "interrogation",
      segments: [],
      speakers: [],
      turns: [],
      silences: [],
      rawStatus: "separating",
    }
    装载会话(分离中)
    expect(env.controller.renameSpeaker("s1", "甲").ok).toBe(false)
    expect(env.controller.mergeSpeakers("s1", "s2").ok).toBe(false)
    expect(env.controller.splitSpeaker("t1").ok).toBe(false)
    expect(env.controller.applyRoleMapping({}).ok).toBe(false)
    expect(取语音会话(路径)).toEqual(分离中)
    expect(env.recordRequests).toEqual([])
  })
})

describe("[FR-014][FR-021][FR-025] 在途令牌作废与重挂持久化", () => {
  test("[FR-014][FR-021] ready 状态下角色映射/改名/合并/拆分均作废已取令牌：旧 commitSession 返回 false 且不覆盖会话", async () => {
    await 准备中文()
    const env = await 建流水线就绪环境()
    const 覆盖 = (当前: VoiceSessionDraft): VoiceSessionDraft => ({
      ...当前,
      rawError: "旧令牌覆盖",
    })

    const token1 = env.controller.beginSessionTask()
    expect(token1 !== undefined).toBe(true)
    expect(
      env.controller.applyRoleMapping({
        s1: { role: "investigator", roleLabel: "侦查员甲" },
        s2: { role: "investigator", roleLabel: "侦查员乙" },
        s3: { role: "suspect", roleLabel: "犯罪嫌疑人" },
      }).ok,
    ).toBe(true)
    const 映射后 = env.controller.session()!
    expect(env.controller.commitSession(token1!, 覆盖(映射后))).toBe(false)
    expect(取语音会话(路径)).toEqual(映射后)
    expect(取语音会话(路径)?.rawError).toBe(undefined)

    const token2 = env.controller.beginSessionTask()
    expect(token2 !== undefined).toBe(true)
    expect(env.controller.renameSpeaker("s1", "张警官").ok).toBe(true)
    const 改名后 = env.controller.session()!
    expect(env.controller.commitSession(token2!, 覆盖(改名后))).toBe(false)
    expect(取语音会话(路径)).toEqual(改名后)

    const token3 = env.controller.beginSessionTask()
    expect(token3 !== undefined).toBe(true)
    expect(env.controller.mergeSpeakers("s2", "s1").ok).toBe(true)
    const 合并后 = env.controller.session()!
    expect(合并后.turns).toHaveLength(2)
    expect(env.controller.commitSession(token3!, 覆盖(合并后))).toBe(false)
    expect(取语音会话(路径)).toEqual(合并后)

    const token4 = env.controller.beginSessionTask()
    expect(token4 !== undefined).toBe(true)
    expect(env.controller.splitSpeaker("t2", { label: "记录员" }).ok).toBe(true)
    const 拆分后 = env.controller.session()!
    expect(拆分后.speakers.some((说话人) => 说话人.label === "记录员")).toBe(true)
    expect(env.controller.commitSession(token4!, 覆盖(拆分后))).toBe(false)
    expect(取语音会话(路径)).toEqual(拆分后)
    // 仅首次角色映射确认触发一次整理请求；改名/合并/拆分不自动重发。
    expect(env.recordRequests).toHaveLength(1)
  })

  test("[FR-014][FR-021] 角色映射跨视图重挂持久化：卸载后重挂仍显示已确认映射、原始层角色标签与选择", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建审讯就绪会话({ anonymous: true }), "实时转写")
    const 第一次 = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(第一次.宿主)
    选下拉(第一次.宿主, 映射选择("s1"), "investigator_a")
    选下拉(第一次.宿主, 映射选择("s2"), "suspect")
    填输入(第一次.宿主, 映射自定义("s3"), "记录员")
    await 歇两拍()
    选下拉(第一次.宿主, 映射自定义角色("s3"), "other")
    await 歇两拍()
    点按钮(第一次.宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()
    const 快照 = 取语音会话(路径)!
    expect(快照.roleMappingConfirmed).toBe(true)
    expect(快照.speakers.map((说话人) => 说话人.roleLabel)).toEqual([
      "侦查员甲",
      "犯罪嫌疑人",
      "记录员",
    ])

    第一次.卸载()
    await 歇两拍()
    expect(取语音会话(路径)).toEqual(快照)

    const env2 = 建控制器环境()
    const { 宿主: 宿主2 } = 挂到(
      () => <DocumentVoice path={路径} controller={env2.controller} />,
      "zh",
    )
    await 展开面板(宿主2)
    expect(取语音会话(路径)).toEqual(快照)
    expect(
      [...宿主2.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["侦查员甲", "犯罪嫌疑人", "记录员"])
    const 选择们 = [
      ...宿主2.querySelectorAll<HTMLSelectElement>("[data-slot='voice-role-mapping-select']"),
    ]
    expect(选择们.map((选择) => 选择.value)).toEqual(["investigator_a", "suspect", "custom"])
    const 自定义们 = [
      ...宿主2.querySelectorAll<HTMLInputElement>("[data-slot='voice-role-mapping-custom']"),
    ]
    expect(自定义们.map((输入) => 输入.value)).toEqual(["", "", "记录员"])
    const 自定义角色们 = [
      ...宿主2.querySelectorAll<HTMLSelectElement>("[data-slot='voice-role-mapping-custom-role']"),
    ]
    expect(自定义角色们.map((选择) => 选择.value)).toEqual(["other"])
    expect(有(宿主2, "[data-slot='document-voice-role-mapping-pending']")).toBe(false)
    expect(查按钮(宿主2, "[data-slot='document-voice-role-mapping-confirm']").disabled).toBe(false)
  })

  test("[FR-014] 拆分说话人控制器命令裁剪自定义标签首尾空白，纯空白仍拒绝", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建修正会话())
    const 结果 = env.controller.splitSpeaker("t4", { label: "  记录员  " })
    expect(结果.ok).toBe(true)
    const 当前 = 取语音会话(路径)!
    expect(当前.speakers.find((说话人) => 说话人.id === "s4")?.label).toBe("记录员")
    const 拒绝 = env.controller.splitSpeaker("t1", { label: "   " })
    expect(拒绝.ok).toBe(false)
    expect(拒绝.reason).toBe("新说话人标签不能为空")
    expect(取语音会话(路径)).toEqual(当前)
  })
})

describe("[FR-015][FR-024] 降级与阶段状态", () => {
  test("[FR-015][FR-024] 分离失败：显示 rawError 或 separateUnavailable 兜底，保留实时文本，不伪造说话人/轮次", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 失败: VoiceSessionDraft = {
      mode: "interrogation",
      segments: [],
      speakers: [],
      turns: [],
      silences: [],
      rawStatus: "failed",
      rawError: "说话人分离不可用，已保留原始转写",
    }
    装载会话(失败, "实时转写内容")
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe(
      "实时转写内容",
    )
    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    expect(查元素(原始层, "[data-slot='document-voice-raw-error']").textContent).toBe(
      "说话人分离不可用，已保留原始转写",
    )
    expect(原始层.querySelectorAll("[data-slot='voice-turn']").length).toBe(0)
    expect([...原始层.querySelectorAll("[data-slot='voice-silence-gap']")].length).toBe(0)
    expect((原始层.textContent ?? "").includes("说话人1")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-speaker-actions']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    卸载()
    await 歇两拍()
    清空全部语音草稿()

    // rawError 缺失时用既有 i18n 兜底文案。
    const env2 = 建控制器环境()
    装载会话({ ...失败, rawError: undefined }, "保留原文")
    const { 宿主: 宿主2 } = 挂会话视图(env2.controller)
    await 歇两拍()
    expect(
      查元素(宿主2, "[data-slot='document-voice-raw-error']").textContent,
    ).toBe(中文词典["voice.document.separateUnavailable"])
    expect(宿主2.querySelectorAll("[data-slot='voice-turn']").length).toBe(0)
  })

  test("[FR-021][FR-024] 分离中/校对中显示阶段状态（不复刻到右栏），原始层按阶段渲染且未就绪不显示角色映射", async () => {
    await 准备中文()
    const { 宿主: 右栏 } = 挂到(
      () => <VoiceButton state={{ phase: "idle" }} available onToggle={() => {}} />,
      "zh",
    )
    for (const 名 of [
      "document-voice-raw-view",
      "document-voice-role-mapping",
      "document-voice-speaker-actions",
      "document-voice-session-status",
      "document-voice-record-view",
    ]) {
      expect(有(右栏, `[data-slot='${名}']`), `右栏不应出现 ${名}`).toBe(false)
    }

    const env = 建控制器环境()
    装载会话(
      {
        mode: "interrogation",
        segments: [],
        speakers: [],
        turns: [],
        silences: [],
        rawStatus: "separating",
      },
      "实时转写",
    )
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)
    expect(查元素(宿主, "[data-slot='document-voice-session-status']").textContent).toBe(
      中文词典["voice.document.separating"],
    )
    expect(查元素(宿主, "[data-slot='document-voice-raw-view']")).toBeDefined()
    expect(宿主.querySelectorAll("[data-slot='voice-turn']").length).toBe(0)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-speaker-actions']")).toBe(false)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("实时转写")

    卸载()
    await 歇两拍()
    清空全部语音草稿()

    const env2 = 建控制器环境()
    const 校对中: VoiceSessionDraft = {
      mode: "interrogation",
      segments: [
        { id: "seg1", startMs: 0, endMs: 2000, text: "甲" },
        { id: "seg2", startMs: 2000, endMs: 4000, text: "乙" },
        { id: "seg3", startMs: 4000, endMs: 6000, text: "丙" },
      ],
      speakers: [
        { id: "s1", label: "说话人1", confidence: "high" },
        { id: "s2", label: "说话人2", confidence: "high" },
        { id: "s3", label: "说话人3", confidence: "high" },
      ],
      turns: [
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 2000,
          text: "甲",
          correctedText: "甲校对",
          proofreadStatus: "done",
          confidence: "high",
        },
        {
          id: "t2",
          speakerId: "s2",
          startMs: 2000,
          endMs: 4000,
          text: "乙",
          proofreadStatus: "checking",
          confidence: "high",
        },
        {
          id: "t3",
          speakerId: "s3",
          startMs: 4000,
          endMs: 6000,
          text: "丙",
          proofreadStatus: "checking",
          confidence: "high",
        },
      ],
      silences: [],
      rawStatus: "proofreading",
    }
    装载会话(校对中, "甲乙丙")
    const { 宿主: 宿主2 } = 挂到(
      () => <DocumentVoice path={路径} controller={env2.controller} />,
      "zh",
    )
    await 展开面板(宿主2)
    expect(
      查元素(宿主2, "[data-slot='document-voice-session-status']").textContent,
    ).toBe(中文词典["voice.document.proofreadProgress"].replace("{{done}}", "1").replace("{{total}}", "3"))
    const 原始层 = 查元素(宿主2, "[data-slot='document-voice-raw-view']")
    expect(原始层.querySelectorAll("[data-slot='voice-turn']").length).toBe(3)
    expect(有(宿主2, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主2, "[data-slot='document-voice-speaker-actions']")).toBe(false)
  })
})

describe("[FR-002][FR-010][FR-013][FR-014] 面板接入与槽位稳定", () => {
  test("[FR-002][FR-010][FR-013][FR-014] DocumentVoice 接入原始层/角色映射/说话人操作；对话无角色映射；单人口述与右栏无会话槽", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建审讯就绪会话())
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    const 面板 = 查元素(宿主, "[data-slot='document-voice-panel']")
    for (const 名 of [
      "document-voice-raw-view",
      "document-voice-role-mapping",
      "document-voice-speaker-actions",
    ]) {
      const 元素 = 查元素(宿主, `[data-slot='${名}']`)
      expect(面板.contains(元素), `${名} 应在面板内`).toBe(true)
    }
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-session-status']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-mode-select']")).toBe(true)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("实时转写")

    卸载()
    await 歇两拍()
    清空全部语音草稿()

    const env2 = 建控制器环境()
    装载会话(建对话就绪会话())
    const { 宿主: 宿主2, 卸载: 卸载2 } = 挂到(
      () => <DocumentVoice path={路径} controller={env2.controller} />,
      "zh",
    )
    await 展开面板(宿主2)
    expect(有(宿主2, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主2, "[data-slot='document-voice-speaker-actions']")).toBe(true)
    expect(有(宿主2, "[data-slot='document-voice-role-mapping']")).toBe(false)

    卸载2()
    await 歇两拍()
    清空全部语音草稿()

    // 单人口述（无会话）不出现任何会话槽。
    const env3 = 建控制器环境()
    const { 宿主: 宿主3 } = 挂到(
      () => <DocumentVoice path={路径} controller={env3.controller} />,
      "zh",
    )
    await 展开面板(宿主3)
    for (const 名 of [
      "document-voice-raw-view",
      "document-voice-role-mapping",
      "document-voice-speaker-actions",
      "document-voice-session-status",
      "document-voice-record-view",
    ]) {
      expect(有(宿主3, `[data-slot='${名}']`), `单人口述不应出现 ${名}`).toBe(false)
    }
  })
})

describe("[FR-014][FR-025][FR-026] 无存储/网络副作用", () => {
  test("[FR-014][FR-025][FR-026] 改名/合并不触发整理请求，角色映射确认仅经注入结构接口调用一次；不写本地存储、不发 fetch", async () => {
    await 准备中文()
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话 = 挂存储探针(sessionStorage)
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("会话视图交互不应发起网络请求")
    }) as unknown as typeof fetch

    try {
      const env = 建控制器环境({ currentModel: () => 视图模型 })
      装载会话(建修正会话())
      const { 宿主 } = 挂会话视图(env.controller)
      await 歇两拍()

      // 改名 + 合并：不触发整理请求（原整理稿过期）。
      填输入(宿主, 改名输入("s1"), "张警官")
      await 歇两拍()
      点按钮(宿主, 改名按钮("s1"))
      await 歇两拍()
      expect(env.recordRequests).toEqual([])

      选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s2")
      选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
      await 歇两拍()
      点按钮(宿主, "button[data-slot='voice-speaker-merge']")
      await 歇两拍()
      expect(env.recordRequests).toEqual([])
      expect(取语音会话(路径)?.recordStatus).toBe("idle")

      // 角色映射确认：经注入的 structureApi 替身调用一次 record（不走真实 fetch）。
      点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
      await 歇两拍()

      expect(取语音会话(路径)?.turns.length).toBe(4)
      expect(env.recordRequests).toHaveLength(1)
      expect(env.recordRequests[0]?.mode).toBe("interrogation")
      expect(fetchCalls).toBe(0)
      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话.写.mock.calls).toEqual([])
      expect(会话.删.mock.calls).toEqual([])
      expect(会话.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检，避免假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话.写.mock.calls.length).toBe(1)
    } finally {
      本地.还原()
      会话.还原()
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T015 · 审讯整理层视图、双层切换与来源跳转                                   */
/* -------------------------------------------------------------------------- */

describe("[FR-011][FR-012][FR-016][FR-017][FR-018][FR-019][FR-025][FR-027][FR-028] 审讯整理层视图（T015）", () => {
  test("[FR-011][FR-016][FR-017][FR-018][FR-019][FR-027] 整理层默认主视图渲染问答/确认说明/备注/fallback 来源，沉默不编造", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(造整理就绪会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(false)

    const 切换 = 查元素(宿主, "[data-slot='document-voice-view-switch']")
    const 原始按钮 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    const 整理按钮 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    expect(切换.contains(原始按钮)).toBe(true)
    expect(切换.contains(整理按钮)).toBe(true)
    expect(原始按钮.getAttribute("aria-pressed")).toBe("false")
    expect(整理按钮.getAttribute("aria-pressed")).toBe("true")
    expect(整理按钮.disabled).toBe(false)

    const 整理层 = 查元素(宿主, "[data-slot='document-voice-record-view']")
    expect(查元素(整理层, "[data-slot='document-voice-record-partial']").textContent).toBe(
      中文词典["voice.document.recordPartial"],
    )

    const 块们 = [...整理层.querySelectorAll<HTMLElement>("[data-slot='voice-record-block']")]
    expect(块们.map((块) => 块.getAttribute("data-kind"))).toEqual(["qa", "note", "fallback"])
    expect(块们.map((块) => 块.getAttribute("data-source-turn-ids"))).toEqual([
      "t1,t3",
      "t2",
      "t2,t3",
    ])

    const qa = 块们[0]
    expect(qa.textContent).toContain(中文词典["voice.document.blockQuestion"])
    expect(qa.textContent).toContain(中文词典["voice.document.blockAnswer"])
    expect(查元素(qa, "[data-slot='voice-record-question']").textContent).toBe("你叫什么？")
    expect(查元素(qa, "[data-slot='voice-record-answer']").textContent).toBe("我叫张三。")
    expect(查元素(qa, "[data-slot='voice-record-confirmations']").textContent).toContain(
      中文词典["voice.document.blockConfirmation"],
    )
    expect(查元素(qa, "[data-slot='voice-record-confirmation']").textContent).toBe(
      "侦查员复述后，嫌疑人确认姓名",
    )

    const note = 块们[1]
    expect(note.textContent).toContain(中文词典["voice.document.blockNote"])
    expect(查元素(note, "[data-slot='voice-record-note-text']").textContent).toBe(
      "侦查员提醒如实回答",
    )

    const fallback = 块们[2]
    expect(fallback.textContent).toContain(中文词典["voice.document.recordFallback"])
    expect(查元素(fallback, "[data-slot='voice-record-fallback-reason']").textContent).toBe(
      "关键事实未保留",
    )
    expect(fallback.querySelector("[data-slot='voice-record-question']") === null).toBe(true)
    expect(fallback.querySelector("[data-slot='voice-record-answer']") === null).toBe(true)
    expect(fallback.querySelector("[data-slot='voice-record-note-text']") === null).toBe(true)
    expect(fallback.classList.contains("bg-v2-overlay-simple-overlay-hover")).toBe(true)

    const qa来源 = [...qa.querySelectorAll<HTMLElement>("[data-slot='voice-record-source']")]
    expect(qa来源.map((源) => 源.getAttribute("data-turn-id"))).toEqual(["t1", "t3"])
    expect(qa来源[0]?.textContent ?? "").toContain("侦查员甲")
    expect(qa来源[1]?.textContent ?? "").toContain("犯罪嫌疑人")

    // 沉默缺口只在原始层展示，整理层不生成沉默文字或块。
    const 沉默文案 = 中文词典["voice.document.silenceGap"].replace("{{duration}}", "00:11")
    expect((整理层.textContent ?? "").includes(沉默文案)).toBe(false)
    expect(整理层.querySelectorAll("[data-slot='voice-silence-gap']").length).toBe(0)
  })

  test("[FR-012][FR-019][FR-025] 全部合法块不显示 partial 提示；部分块包含 fallback 才显示", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 全部合法 = 造完整整理块().filter((块) => 块.kind !== "fallback")
    装载会话(造整理就绪会话({ record: 全部合法 }))
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-partial']")).toBe(false)
    expect(宿主.querySelectorAll("[data-slot='voice-record-block']").length).toBe(2)
  })

  test("[FR-011][FR-016][FR-018][FR-019][FR-025] 点击整理块来源轮次切回原始层并高亮；失效来源降级提示", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话 = 造整理就绪会话({
      record: [...造完整整理块(), { kind: "note", sourceTurnIds: ["t99"], text: "失效来源备注" }],
    })
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 来源 = 查按钮(
      宿主,
      "[data-slot='voice-record-block'][data-kind='qa'] [data-slot='voice-record-source'][data-turn-id='t3']",
    )
    来源.click()
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(env.controller.highlightedTurnId()).toBe("t3")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t3']").getAttribute("data-highlighted"),
    ).toBe("true")
    expect(
      查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']").getAttribute(
        "aria-pressed",
      ),
    ).toBe("true")

    // 切回整理层，失效来源不可点击并显示降级文案。
    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    const 失效源 = 查元素(
      宿主,
      "[data-slot='voice-record-block'][data-source-turn-ids='t99'] [data-slot='voice-record-source-stale']",
    )
    expect(失效源.textContent).toBe(中文词典["voice.document.sourceStale"])
    expect(失效源.getAttribute("data-turn-id")).toBe("t99")
    点(失效源)
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(env.controller.highlightedTurnId()).toBe("t3")
  })

  test("[FR-010][FR-011][FR-014][FR-028] 整理完成后改名：原始层与整理层来源标签同步更新且整理稿保留", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话 = 造整理就绪会话()
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(
      查元素(
        宿主,
        "[data-slot='voice-record-block'][data-kind='qa'] [data-slot='voice-record-source'][data-turn-id='t1']",
      ).textContent ?? "",
    ).toContain("侦查员甲")

    填输入(宿主, 改名输入("s1"), "张警官")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()

    const 改名后 = 取语音会话(路径)!
    expect(改名后.recordStatus).toBe("ready")
    expect(改名后.record).toEqual(会话.record)
    expect(改名后.speakers[0]?.label).toBe("张警官")
    expect(改名后.speakers[0]?.roleLabel).toBe("张警官")

    // 整理层来源标签同步为最新名称，且整理稿仍然 ready。
    const 整理层 = 查元素(宿主, "[data-slot='document-voice-record-view']")
    expect(
      查元素(
        宿主,
        "[data-slot='voice-record-block'][data-kind='qa'] [data-slot='voice-record-source'][data-turn-id='t1']",
      ).textContent ?? "",
    ).toContain("张警官")
    expect((整理层.textContent ?? "").includes("侦查员甲")).toBe(false)

    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    await 歇两拍()
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("张警官")
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-011][FR-013][FR-014][FR-021] 双层默认与切换：未映射默认原始层且整理层不可用，整理就绪默认整理层并保留用户切换", async () => {
    await 准备中文()
    // 未映射：默认原始层，整理层按钮禁用。
    const env1 = 建控制器环境()
    装载会话(建审讯就绪会话({ anonymous: true }))
    const 第一次 = 挂会话视图(env1.controller)
    await 歇两拍()
    expect(有(第一次.宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(第一次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(
      查按钮(第一次.宿主, "[data-slot='document-voice-view-switch'] [data-view='record']").disabled,
    ).toBe(true)
    第一次.卸载()
    await 歇两拍()
    清空全部语音草稿()

    // 整理就绪：默认整理层；用户切到原始层后保持，不被重命名等会话更新拉回。
    const env2 = 建控制器环境()
    装载会话(造整理就绪会话())
    const 第二次 = 挂会话视图(env2.controller)
    await 歇两拍()
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(第二次.宿主, "[data-slot='document-voice-raw-view']")).toBe(false)

    点按钮(第二次.宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    await 歇两拍()
    expect(有(第二次.宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    expect(env2.controller.renameSpeaker("s2", "李警官").ok).toBe(true)
    await 歇两拍()
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(
      查元素(第二次.宿主, "[data-slot='voice-turn'][data-turn-id='t2'] [data-slot='voice-turn-speaker']")
        .textContent,
    ).toBe("李警官")

    点按钮(第二次.宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    await 歇两拍()
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(第二次.宿主, "[data-slot='document-voice-raw-view']")).toBe(false)
  })

  test("[FR-012][FR-019][FR-025] 整理失败但带 fallback 块：默认原始层显示失败提示，可切换查看每个 fallback 原因/来源，插入整理稿禁用", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 回退块们: readonly VoiceRecordBlock[] = [
      { kind: "fallback", sourceTurnIds: ["t1", "t2"], reasons: ["数字被改写", "否定词被删除"] },
      { kind: "fallback", sourceTurnIds: ["t3"], reasons: ["引入来源中不存在的事实"] },
    ]
    装载会话(
      造整理就绪会话({
        record: 回退块们,
        recordStatus: "failed",
        recordError: "整理未完成，已保留原始转写",
      }),
    )
    const { 宿主 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)
    await 歇两拍()

    // 失败态默认仍为原始层，失败提示保留；整理稿带 fallback 块故允许切换查看。
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    const 状态 = 查元素(宿主, "[data-slot='document-voice-record-status']")
    expect(状态.textContent).toBe("整理未完成，已保留原始转写")
    expect(状态.getAttribute("data-status")).toBe("failed")
    expect(查按钮(宿主, "[data-slot='document-voice-insert-record']").disabled).toBe(true)
    const 整理按钮 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    expect(整理按钮.disabled).toBe(false)

    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(false)

    const 块节点们 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-record-block']")]
    expect(块节点们.map((块) => 块.getAttribute("data-kind"))).toEqual(["fallback", "fallback"])
    expect(
      块节点们.map((块) =>
        [...块.querySelectorAll<HTMLElement>("[data-slot='voice-record-fallback-reason']")].map(
          (原因) => 原因.textContent,
        ),
      ),
    ).toEqual([["数字被改写", "否定词被删除"], ["引入来源中不存在的事实"]])
    expect(
      块节点们.map((块) =>
        [...块.querySelectorAll<HTMLElement>("[data-slot='voice-record-source']")].map(
          (源) => 源.getAttribute("data-turn-id"),
        ),
      ),
    ).toEqual([
      ["t1", "t2"],
      ["t3"],
    ])
    expect(查元素(宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      "整理未完成，已保留原始转写",
    )
    expect(查按钮(宿主, "[data-slot='document-voice-insert-record']").disabled).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-add-note']")).toBe(false)
    // fallback 块只读，无编辑入口。
    expect(有(宿主, "[data-slot='voice-record-edit']")).toBe(false)
  })

  test("[FR-012][FR-021][FR-025] 整理失败显示提示与重试入口，点击重新整理后进入整理层", async () => {
    await 准备中文()
    const env = 建控制器环境({
      currentModel: () => 视图模型,
      recordHandler: async () => ({
        kind: "ok",
        status: "ok",
        blocks: 造完整整理块().filter((块) => 块.kind !== "fallback"),
      }),
    })
    装载会话(
      造整理就绪会话({
        record: undefined,
        recordStatus: "failed",
        recordError: "整理超时，已保留原始转写",
      }),
    )
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    const 状态 = 查元素(宿主, "[data-slot='document-voice-record-status']")
    expect(状态.textContent).toBe("整理超时，已保留原始转写")
    expect(状态.getAttribute("data-status")).toBe("failed")
    expect(有(宿主, "[data-slot='document-voice-record-retry']")).toBe(true)

    点按钮(宿主, "[data-slot='document-voice-record-retry']")
    await 歇两拍()
    expect(env.recordRequests).toHaveLength(1)
    expect(env.recordRequests[0]?.mode).toBe("interrogation")
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(false)
  })

  test("[FR-014][FR-021][FR-025] 整理稿过期提示：已确认映射可重试，新说话人未确认映射不显示重试", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(造整理就绪会话({ record: undefined, recordStatus: "idle" }))
    const 第一次 = 挂会话视图(env.controller)
    await 歇两拍()
    expect(查元素(第一次.宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      中文词典["voice.document.recordExpired"],
    )
    expect(有(第一次.宿主, "[data-slot='document-voice-record-retry']")).toBe(true)
    expect(有(第一次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(第一次.宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    第一次.卸载()
    await 歇两拍()
    清空全部语音草稿()

    const env2 = 建控制器环境()
    装载会话(
      造整理就绪会话({ record: undefined, recordStatus: "idle", roleMappingConfirmed: false }),
    )
    const 第二次 = 挂会话视图(env2.controller)
    await 歇两拍()
    expect(有(第二次.宿主, "[data-slot='document-voice-role-mapping-pending']")).toBe(true)
    expect(有(第二次.宿主, "[data-slot='document-voice-record-retry']")).toBe(false)
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)
  })

  test("[FR-011][FR-014][FR-016][FR-021][FR-025] DocumentVoice 串联：角色映射确认→处理中状态→整理层就绪/失败保留原始层", async () => {
    await 准备中文()
    let 解决记录: ((结果: RecordOutcome) => void) | undefined
    const env = 建控制器环境({
      currentModel: () => 视图模型,
      recordHandler: () =>
        new Promise<RecordOutcome>((resolve) => {
          解决记录 = resolve
        }),
    })
    装载会话(建审讯就绪会话({ anonymous: true }), "实时转写")
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    选下拉(宿主, 映射选择("s1"), "investigator_a")
    选下拉(宿主, 映射选择("s2"), "investigator_b")
    选下拉(宿主, 映射选择("s3"), "suspect")
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()

    expect(env.recordRequests).toHaveLength(1)
    expect(取语音会话(路径)?.recordStatus).toBe("processing")
    expect(查元素(宿主, "[data-slot='document-voice-session-status']").textContent).toBe(
      中文词典["voice.document.structuringInterrogation"],
    )
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("实时转写")

    解决记录?.({ kind: "ok", status: "ok", blocks: 造完整整理块().filter((块) => 块.kind !== "fallback") })
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-session-status']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-partial']")).toBe(false)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("实时转写")

    卸载()
    await 歇两拍()
    清空全部语音草稿()

    // 失败路径：保留原始层、显示提示、可重试，不伪造整理层。
    let 解决失败: ((结果: RecordOutcome) => void) | undefined
    const env2 = 建控制器环境({
      currentModel: () => 视图模型,
      recordHandler: () =>
        new Promise<RecordOutcome>((resolve) => {
          解决失败 = resolve
        }),
    })
    装载会话(建审讯就绪会话({ anonymous: true }), "保留原文")
    const 第二次 = 挂到(
      () => <DocumentVoice path={路径} controller={env2.controller} />,
      "zh",
    )
    await 展开面板(第二次.宿主)
    选下拉(第二次.宿主, 映射选择("s1"), "investigator_a")
    选下拉(第二次.宿主, 映射选择("s2"), "investigator_b")
    选下拉(第二次.宿主, 映射选择("s3"), "suspect")
    await 歇两拍()
    点按钮(第二次.宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()
    解决失败?.({ kind: "failed" })
    await 歇两拍()

    expect(env2.recordRequests).toHaveLength(1)
    expect(取语音会话(路径)?.recordStatus).toBe("failed")
    expect(有(第二次.宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(第二次.宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(第二次.宿主.querySelectorAll("[data-slot='voice-turn']").length).toBe(3)
    expect(查元素(第二次.宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      中文词典["voice.document.recordFailed"],
    )
    expect(有(第二次.宿主, "[data-slot='document-voice-record-retry']")).toBe(true)
    expect(查文本域(第二次.宿主, "[data-slot='document-voice-text']").value).toBe("保留原文")
  })
})

describe("[FR-016][FR-020][FR-028] 英文 locale 文案走 i18n", () => {
  test("[FR-016][FR-020][FR-028] 编辑/保存/取消按钮与编辑/插入错误兜底在英文 locale 不显示中文", async () => {
    const 会话 = 造整理就绪会话()
    const { 宿主 } = 挂到(
      () => (
        <VoiceSessionView
          session={会话}
          onApplyRoleMapping={() => ({ ok: false })}
          onRenameSpeaker={() => ({ ok: false })}
          onMergeSpeakers={() => ({ ok: false })}
          onSplitSpeaker={() => ({ ok: false })}
          onEditTurn={() => ({ ok: false, reason: "轮次文本不能为空" })}
          onInsertRaw={() => ({ ok: false, reason: "插入失败" })}
          onInsertRecord={() => ({ ok: false })}
        />
      ),
      "en",
    )
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    await 歇两拍()

    const 编辑 = 查按钮(宿主, "[data-slot='voice-turn-edit'][data-turn-id='t1']")
    expect(编辑.textContent).toBe(英文词典["common.edit"])
    编辑.click()
    await 歇两拍()
    expect(
      查按钮(宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t1']").textContent,
    ).toBe(英文词典["common.save"])
    expect(
      查按钮(宿主, "[data-slot='voice-turn-edit-cancel'][data-turn-id='t1']").textContent,
    ).toBe(英文词典["common.cancel"])

    查按钮(宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t1']").click()
    await 歇两拍()
    const 编辑错误 = 查元素(宿主, "[data-slot='voice-turn-edit-error']")
    expect(编辑错误.textContent).toBe(英文词典["common.requestFailed"])
    expect((编辑错误.textContent ?? "").match(/[\u4e00-\u9fff]/) === null).toBe(true)

    查按钮(宿主, "[data-slot='voice-turn-edit-cancel'][data-turn-id='t1']").click()
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-insert-raw']")
    await 歇两拍()
    const 插入错误 = 查元素(宿主, "[data-slot='document-voice-insert-error']")
    expect(插入错误.textContent).toBe(英文词典["voice.error.insertFailed"])
    expect((插入错误.textContent ?? "").match(/[\u4e00-\u9fff]/) === null).toBe(true)
  })
})

describe("[FR-023][FR-018][FR-016][FR-020] 整理层编辑与手动备注（视图）", () => {
  test("[FR-023][FR-016] 整理层 qa/note 块行内编辑：保存后显示新文本、保留来源/类型、recordStatus 仍 ready、不调用 record；空值与 fallback 拒绝", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(造整理就绪会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    const 编辑按钮们 = [...宿主.querySelectorAll<HTMLButtonElement>("[data-slot='voice-record-edit']")]
    expect(编辑按钮们.map((按钮) => 按钮.getAttribute("data-block-index"))).toEqual(["0", "1"])
    expect(编辑按钮们[0]?.textContent).toBe(中文词典["common.edit"])
    expect(有(宿主, "[data-slot='voice-record-edit'][data-block-index='2']")).toBe(false)

    点按钮(宿主, "[data-slot='voice-record-edit'][data-block-index='0']")
    await 歇两拍()
    expect(查文本域(宿主, "[data-slot='voice-record-edit-question']").value).toBe("你叫什么？")
    expect(查文本域(宿主, "[data-slot='voice-record-edit-answer']").value).toBe("我叫张三。")
    expect(查文本域(宿主, "[data-slot='voice-record-edit-confirmations']").value).toBe(
      "侦查员复述后，嫌疑人确认姓名",
    )
    填文本域(宿主, "[data-slot='voice-record-edit-question']", "你叫什么名字？")
    填文本域(宿主, "[data-slot='voice-record-edit-answer']", "我叫李四。")
    填文本域(宿主, "[data-slot='voice-record-edit-confirmations']", "确认一\n确认二")
    点按钮(宿主, "[data-slot='voice-record-edit-save'][data-block-index='0']")
    await 歇两拍()

    let 会话 = 取语音会话(路径)!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.record?.[0]).toEqual({
      kind: "qa",
      sourceTurnIds: ["t1", "t3"],
      question: "你叫什么名字？",
      answer: "我叫李四。",
      confirmations: ["确认一", "确认二"],
    })
    expect(env.recordRequests).toEqual([])
    expect(查元素(宿主, "[data-slot='voice-record-question']").textContent).toBe("你叫什么名字？")
    expect(查元素(宿主, "[data-slot='voice-record-answer']").textContent).toBe("我叫李四。")
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-record-confirmation']")].map(
        (项) => 项.textContent,
      ),
    ).toEqual(["确认一", "确认二"])

    点按钮(宿主, "[data-slot='voice-record-edit'][data-block-index='1']")
    await 歇两拍()
    填文本域(宿主, "[data-slot='voice-record-edit-text']", "不保存的备注")
    点按钮(宿主, "[data-slot='voice-record-edit-cancel'][data-block-index='1']")
    await 歇两拍()
    expect(取语音会话(路径)?.record?.[1]).toEqual(造完整整理块()[1])
    expect(有(宿主, "[data-slot='voice-record-edit-text']")).toBe(false)

    点按钮(宿主, "[data-slot='voice-record-edit'][data-block-index='1']")
    await 歇两拍()
    填文本域(宿主, "[data-slot='voice-record-edit-text']", "   ")
    点按钮(宿主, "[data-slot='voice-record-edit-save'][data-block-index='1']")
    await 歇两拍()
    const 编辑错误 = 查元素(宿主, "[data-slot='voice-record-edit-error']")
    expect(编辑错误.textContent).toBe("文本不能为空")
    expect(取语音会话(路径)?.record?.[1]).toEqual(造完整整理块()[1])
    expect(取语音会话(路径)?.recordStatus).toBe("ready")
    填文本域(宿主, "[data-slot='voice-record-edit-text']", "侦查员提醒如实回答（已核对）")
    点按钮(宿主, "[data-slot='voice-record-edit-save'][data-block-index='1']")
    await 歇两拍()
    expect(取语音会话(路径)?.record?.[1]).toEqual({
      kind: "note",
      sourceTurnIds: ["t2"],
      text: "侦查员提醒如实回答（已核对）",
    })
    expect(查元素(宿主, "[data-slot='voice-record-note-text']").textContent).toBe(
      "侦查员提醒如实回答（已核对）",
    )
    expect(env.recordRequests).toEqual([])
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-record-fallback-reason']")].map(
        (项) => 项.textContent,
      ),
    ).toEqual(["关键事实未保留"])
    expect(有(宿主, "[data-slot='voice-record-edit'][data-block-index='2']")).toBe(false)
  })

  test("[FR-018][FR-016] 手动添加备注：空文本拒绝并提示、合法添加 sourceTurnIds=[] 且无来源时不显示来源槽、可取消", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(造整理就绪会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    const 添加按钮 = 查按钮(宿主, "[data-slot='document-voice-add-note']")
    expect(添加按钮.textContent).toBe(中文词典["voice.document.addNote"])
    点按钮(宿主, "[data-slot='document-voice-add-note']")
    await 歇两拍()
    点按钮(宿主, "[data-slot='voice-record-note-save']")
    await 歇两拍()
    const 错误 = 查元素(宿主, "[data-slot='voice-record-note-error']")
    expect(错误.textContent).toBe("备注文本不能为空")
    expect(取语音会话(路径)?.record?.length).toBe(造完整整理块().length)

    填文本域(宿主, "[data-slot='voice-record-note-input']", "补充：嫌疑人沉默十分钟")
    点按钮(宿主, "[data-slot='voice-record-note-save']")
    await 歇两拍()
    const 会话 = 取语音会话(路径)!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.record?.length).toBe(造完整整理块().length + 1)
    expect(会话.record?.at(-1)).toEqual({
      kind: "note",
      sourceTurnIds: [],
      text: "补充：嫌疑人沉默十分钟",
    })
    expect(env.recordRequests).toEqual([])
    const 块们 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-record-block']")]
    const 手动备注块 = 块们.at(-1)!
    expect(手动备注块.getAttribute("data-kind")).toBe("note")
    expect(手动备注块.getAttribute("data-source-turn-ids")).toBe("")
    expect(查元素(手动备注块, "[data-slot='voice-record-note-text']").textContent).toBe(
      "补充：嫌疑人沉默十分钟",
    )
    expect(手动备注块.querySelector("[data-slot='voice-record-sources']") === null).toBe(true)
    expect((手动备注块.textContent ?? "").includes(中文词典["voice.document.sourceTurns"])).toBe(false)

    点按钮(宿主, "[data-slot='document-voice-add-note']")
    await 歇两拍()
    填文本域(宿主, "[data-slot='voice-record-note-input']", "丢弃的备注")
    点按钮(宿主, "[data-slot='voice-record-note-cancel']")
    await 歇两拍()
    expect(取语音会话(路径)?.record?.length).toBe(造完整整理块().length + 1)
  })

  test("[FR-020][FR-023][FR-018] DocumentVoice 串联：编辑整理块并添加手动备注后插入整理稿，正文含最新文本与备注且无来源槽异常", async () => {
    await 准备中文()
    const env = 建控制器环境({ currentModel: () => 视图模型 })
    装载会话(造整理就绪会话(), "实时转写")
    const { 宿主 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    点按钮(宿主, "[data-slot='voice-record-edit'][data-block-index='0']")
    await 歇两拍()
    填文本域(宿主, "[data-slot='voice-record-edit-question']", "最终问题？")
    填文本域(宿主, "[data-slot='voice-record-edit-answer']", "最终回答。")
    点按钮(宿主, "[data-slot='voice-record-edit-save'][data-block-index='0']")
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-add-note']")
    await 歇两拍()
    填文本域(宿主, "[data-slot='voice-record-note-input']", "补充备注：已核对身份")
    点按钮(宿主, "[data-slot='voice-record-note-save']")
    await 歇两拍()

    expect(env.recordRequests).toEqual([])
    expect(宿主.querySelectorAll("[data-slot='voice-record-block']").length).toBe(
      造完整整理块().length + 1,
    )
    点按钮(宿主, "[data-slot='document-voice-insert-record']")
    await 歇两拍()

    expect(env.inserted).toHaveLength(1)
    const 文本 = env.inserted[0]!
    expect(文本).toContain("问：最终问题？")
    expect(文本).toContain("答：最终回答。")
    expect(文本).toContain("备注：补充备注：已核对身份")
    expect(文本.includes("你叫什么？")).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
  })
})

/* -------------------------------------------------------------------------- */
/* T019 · 双人对话原始层与说话人修正                                           */
/* -------------------------------------------------------------------------- */

/** 双人对话低置信就绪会话（2 人匿名；s2/t2 低置信；含 10s 沉默）。 */
function 建对话低置信会话(): VoiceSessionDraft {
  return {
    mode: "dialogue",
    segments: [
      { id: "seg1", startMs: 0, endMs: 4000, text: "甲原话" },
      { id: "seg2", startMs: 14000, endMs: 18000, text: "乙原话" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "low" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲原话",
        correctedText: "甲校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 14000,
        endMs: 18000,
        text: "乙原话",
        correctedText: "乙校对",
        proofreadStatus: "done",
        confidence: "low",
      },
    ],
    silences: [{ startMs: 4000, endMs: 14000 }],
    rawStatus: "ready",
  }
}

/** 走真实双人对话自然收尾流水线得到 ready/failed 会话（缺特征低置信 + 长沉默）。 */
async function 建对话流水线环境(选项: { 分离失败?: boolean } = {}) {
  const 模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }
  const 段们: VoiceSegmentRecord[] = [
    { id: "seg-1", startMs: 0, endMs: 1000, text: "甲一", embedding: [1, 0, 0, 0] },
    { id: "seg-2", startMs: 1000, endMs: 2000, text: "甲二", embedding: [1, 0, 0, 0] },
    { id: "seg-3", startMs: 2000, endMs: 3000, text: "乙一", embedding: [0, 1, 0, 0] },
    { id: "seg-4", startMs: 15000, endMs: 16000, text: "乙二" },
  ]
  const 分离调用: string[] = []
  const diarizationApi: DiarizationApi = {
    async session(sessionId) {
      分离调用.push(sessionId)
      if (选项.分离失败) return { kind: "failed" }
      return { kind: "ok", sessionId, segments: 段们 }
    },
  }
  let voice: 假底层语音 | undefined
  设语音模式(路径, "dialogue")
  const env = 建控制器环境({
    diarizationApi,
    proofreadApi: {
      async proofread(input) {
        return { kind: "ok", text: `校：${input.text}`, corrected: true }
      },
    },
    currentModel: () => 模型,
    onVoice: (值) => {
      voice = 值
    },
  })
  env.controller.toggleRecording()
  if (voice === undefined) throw new Error("未创建假底层语音")
  voice.enterPhase("recording")
  voice.final("对话实时文本")
  voice.enterPhase("finalizing")
  voice.enterPhase("idle")
  await 等微任务()
  return { ...env, voice, 分离调用 }
}

describe("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-024] T019 双人对话原始层与说话人修正", () => {
  test("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-024] 双人对话默认原始层：2 人标签/时间/轮次/沉默/校对/低置信，无角色映射/整理层/整理状态，原始插入可用整理禁用", async () => {
    await 准备中文()
    const env = await 建对话流水线环境()
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    expect(有(宿主, "[data-slot='document-voice-panel']")).toBe(true)
    expect(
      查按钮(宿主, "[data-slot='document-voice-mode-select'] [data-mode='dialogue']").getAttribute(
        "aria-pressed",
      ),
    ).toBe("true")
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-retry']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-session-status']")).toBe(false)
    expect(宿主.querySelectorAll("[data-slot='voice-record-block']").length).toBe(0)

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 原始文案 = 原始层.textContent ?? ""
    for (const 角色 of ["侦查员甲", "侦查员乙", "犯罪嫌疑人"]) {
      expect(原始文案.includes(角色), `不应出现审讯角色 ${角色}`).toBe(false)
    }
    const 轮次们 = [...原始层.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次们.map((轮) => 轮.getAttribute("data-turn-id"))).toEqual(["t1", "t2", "t3"])
    expect(查元素(轮次们[0], "[data-slot='voice-turn-speaker']").textContent).toBe("说话人1")
    expect(查元素(轮次们[0], "[data-slot='voice-turn-time']").textContent).toBe("00:00–00:02")
    expect(查元素(轮次们[0], "[data-slot='voice-turn-text']").textContent).toBe("校：甲一甲二")
    expect(有(轮次们[0], "[data-slot='voice-turn-low-confidence']")).toBe(false)
    expect(查元素(轮次们[1], "[data-slot='voice-turn-speaker']").textContent).toBe("说话人2")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-time']").textContent).toBe("00:02–00:03")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-text']").textContent).toBe("校：乙一")
    expect(有(轮次们[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(轮次们[1].getAttribute("data-confidence")).toBe("high")
    expect(查元素(轮次们[2], "[data-slot='voice-turn-speaker']").textContent).toBe("说话人2")
    expect(查元素(轮次们[2], "[data-slot='voice-turn-time']").textContent).toBe("00:15–00:16")
    expect(查元素(轮次们[2], "[data-slot='voice-turn-text']").textContent).toBe("校：乙二")
    expect(查元素(轮次们[2], "[data-slot='voice-turn-low-confidence']").textContent).toBe(
      中文词典["voice.document.lowConfidence"],
    )
    expect(轮次们[2].getAttribute("data-confidence")).toBe("low")

    const 沉默 = 查元素(原始层, "[data-slot='voice-silence-gap']")
    expect(沉默.getAttribute("data-start-ms")).toBe("3000")
    expect(沉默.getAttribute("data-end-ms")).toBe("15000")
    expect(沉默.textContent).toBe(
      中文词典["voice.document.silenceGap"].replace("{{duration}}", "00:12"),
    )
    expect(有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s2']")).toBe(true)
    expect(有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s1']")).toBe(
      false,
    )

    const 插原始 = 查按钮(宿主, "[data-slot='document-voice-insert-raw']")
    const 插整理 = 查按钮(宿主, "[data-slot='document-voice-insert-record']")
    expect(插原始.disabled).toBe(false)
    expect(插整理.disabled).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-insert']")).toBe(false)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("对话实时文本")
    expect(查文本域(宿主, "[data-slot='document-voice-text']").readOnly).toBe(false)

    // 默认不做整理：禁用按钮点击无副作用；显式「整理对话」入口可见（点击行为见 T020）。
    插整理.click()
    await 等微任务()
    expect(env.recordRequests).toEqual([])
    expect(取语音会话(路径)?.recordStatus).toBe(undefined)
    expect(取语音会话(路径)?.record).toBe(undefined)
    expect(取语音会话(路径)?.roleMappingConfirmed).toBe(undefined)
    const 整理对话 = 查按钮(宿主, "[data-slot='document-voice-organize-dialogue']")
    expect(整理对话.textContent).toBe(中文词典["voice.document.organizeDialogue"])
    expect(整理对话.disabled).toBe(false)
    await 等微任务()
    expect(env.recordRequests).toEqual([])

    // 原始插入出口可用：点击写入后清空会话/草稿并收起面板。
    插原始.click()
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-panel']")).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
    卸载()
    await 歇两拍()
  })

  test("[FR-009][FR-010][FR-014][FR-024] 双人对话改名与合并：原始层标签同步、文本/时间不变；合并重算轮次/沉默且低置信可见、不强制角色映射、不触发整理", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建对话低置信会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s2']")).toBe(true)

    const 原轮次 = 取语音会话(路径)!.turns.map((轮) => ({ ...轮 }))
    const 原沉默 = 取语音会话(路径)!.silences.map((缺) => ({ ...缺 }))
    填输入(宿主, 改名输入("s1"), "张医生")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()

    const 改名后 = 取语音会话(路径)!
    expect(改名后.speakers.map((人) => [人.id, 人.label])).toEqual([
      ["s1", "张医生"],
      ["s2", "说话人2"],
    ])
    expect(改名后.turns).toEqual(原轮次)
    expect(改名后.silences).toEqual(原沉默)
    expect(改名后.roleMappingConfirmed).toBe(undefined)
    expect(改名后.recordStatus).toBe(undefined)
    const 改后轮次 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(查元素(改后轮次[0], "[data-slot='voice-turn-speaker']").textContent).toBe("张医生")
    expect(查元素(改后轮次[0], "[data-slot='voice-turn-text']").textContent).toBe("甲校对")
    expect(查元素(改后轮次[0], "[data-slot='voice-turn-time']").textContent).toBe("00:00–00:04")
    expect(查元素(改后轮次[1], "[data-slot='voice-turn-speaker']").textContent).toBe("说话人2")
    expect(有(改后轮次[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(env.recordRequests).toEqual([])

    选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s2")
    选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-merge']")
    await 歇两拍()

    const 合并后 = 取语音会话(路径)!
    expect(合并后.speakers).toEqual([{ id: "s1", label: "张医生", confidence: "low" }])
    expect(合并后.turns).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲原话",
        correctedText: "甲校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s1",
        startMs: 14000,
        endMs: 18000,
        text: "乙原话",
        confidence: "low",
      },
    ])
    expect(合并后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(合并后.roleMappingConfirmed).toBe(undefined)
    expect(合并后.recordStatus).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    const 合并轮次 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(合并轮次).toHaveLength(2)
    expect(合并轮次.map((轮) => 查元素(轮, "[data-slot='voice-turn-speaker']").textContent)).toEqual([
      "张医生",
      "张医生",
    ])
    expect(合并轮次.map((轮) => 查元素(轮, "[data-slot='voice-turn-text']").textContent)).toEqual([
      "甲校对",
      "乙原话",
    ])
    expect(有(合并轮次[0], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(合并轮次[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s1']")).toBe(true)
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-009][FR-010][FR-014][FR-024] 双人对话拆分说话人：新建低置信说话人、重算轮次/时间/沉默，原始层低置信可见、无角色映射且不触发整理", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(建对话低置信会话())
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    选下拉(宿主, "select[data-slot='voice-speaker-split-turn']", "t2")
    填输入(宿主, "input[data-slot='voice-speaker-split-label']", "患者")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-split']")
    await 歇两拍()

    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s3", label: "患者", confidence: "low" },
    ])
    expect(拆分后.turns).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲原话",
        correctedText: "甲校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s3",
        startMs: 14000,
        endMs: 18000,
        text: "乙原话",
        confidence: "low",
      },
    ])
    expect(拆分后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(拆分后.roleMappingConfirmed).toBe(undefined)
    expect(拆分后.recordStatus).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    const 轮次们 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(轮次们.map((轮) => 轮.getAttribute("data-turn-id"))).toEqual(["t1", "t2"])
    expect(查元素(轮次们[0], "[data-slot='voice-turn-speaker']").textContent).toBe("说话人1")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-speaker']").textContent).toBe("患者")
    expect(查元素(轮次们[1], "[data-slot='voice-turn-time']").textContent).toBe("00:14–00:18")
    expect(有(轮次们[1], "[data-slot='voice-turn-low-confidence']")).toBe(true)
    expect(有(宿主, "[data-slot='voice-speaker-low-confidence'][data-speaker-id='s3']")).toBe(true)
    expect(env.recordRequests).toEqual([])
  })

  test("[FR-009][FR-013][FR-014][FR-024][FR-025] 双人对话降级：原始层显示 rawError 且不伪造轮次/说话人/角色映射；保留实时文本；原始/整理出口禁用", async () => {
    await 准备中文()
    const env = await 建对话流水线环境({ 分离失败: true })
    const 会话 = 取语音会话(路径)!
    expect(会话.rawStatus).toBe("failed")
    const { 宿主 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    const 原始层 = 查元素(宿主, "[data-slot='document-voice-raw-view']")
    const 原始错误 = 会话.rawError ?? ""
    expect(原始错误.length).toBeGreaterThan(0)
    expect(查元素(原始层, "[data-slot='document-voice-raw-error']").textContent).toBe(原始错误)
    expect(原始层.querySelectorAll("[data-slot='voice-turn']").length).toBe(0)
    expect(原始层.querySelectorAll("[data-slot='voice-silence-gap']").length).toBe(0)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-speaker-actions']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(false)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-raw']").disabled).toBe(true)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-record']").disabled).toBe(true)
    expect(查按钮(宿主, "[data-slot='document-voice-insert']").disabled).toBe(false)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("对话实时文本")
    expect(env.recordRequests).toEqual([])
    expect(env.controller.generateRecord().ok).toBe(false)
    await 等微任务()
    expect(env.recordRequests).toEqual([])
    expect(取语音会话(路径)?.speakers).toEqual([])
    expect(取语音会话(路径)?.turns).toEqual([])
  })
})

/* -------------------------------------------------------------------------- */
/* T020 · 双人对话可选整理与插入视图                                           */
/* -------------------------------------------------------------------------- */

function 造对话纪要块(): readonly VoiceRecordBlock[] {
  return [
    {
      kind: "dialogue",
      sourceTurnIds: ["t1", "t2"],
      text: "说话人1：明天上午九点复查。\n说话人2：好的。",
    },
    { kind: "note", sourceTurnIds: ["t2"], text: "约定上午九点复查" },
    { kind: "fallback", sourceTurnIds: ["t2"], reasons: ["关键事实未保留"] },
  ]
}

function 造对话整理就绪会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return {
    ...建对话就绪会话(),
    recordStatus: "ready",
    record: 造对话纪要块(),
    ...覆盖,
  }
}

describe("[FR-011][FR-012][FR-016][FR-018][FR-020][FR-025][FR-027][FR-028] T020 双人对话可选整理与插入视图", () => {
  test("[FR-011][FR-012][FR-020][FR-025][FR-027][FR-028] 双人对话显式整理：默认原始层且不自动调用 record，点击「整理对话」→处理中→失败保留原始层并可重试，成功后原始层仍默认", async () => {
    await 准备中文()
    const 决议们: Array<(结果: RecordOutcome) => void> = []
    const env = 建控制器环境({
      currentModel: () => 视图模型,
      recordHandler: () =>
        new Promise<RecordOutcome>((resolve) => {
          决议们.push(resolve)
        }),
    })
    装载会话(建对话就绪会话(), "对话实时文本")
    const { 宿主, 卸载 } = 挂到(
      () => <DocumentVoice path={路径} controller={env.controller} />,
      "zh",
    )
    await 展开面板(宿主)

    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-retry']")).toBe(false)
    const 整理按钮 = 查按钮(宿主, "[data-slot='document-voice-organize-dialogue']")
    expect(整理按钮.textContent).toBe(中文词典["voice.document.organizeDialogue"])
    expect(整理按钮.disabled).toBe(false)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-raw']").disabled).toBe(false)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-record']").disabled).toBe(true)
    expect(env.recordRequests).toEqual([])

    整理按钮.click()
    await 歇两拍()
    expect(env.recordRequests).toHaveLength(1)
    const 请求 = env.recordRequests[0]
    expect(请求.mode).toBe("dialogue")
    expect(请求.speakers).toEqual([
      { id: "s1", label: "说话人1" },
      { id: "s2", label: "说话人2" },
    ])
    expect(请求.turns).toEqual([
      { id: "t1", speakerId: "s1", startMs: 0, endMs: 4000, text: "医生校对" },
      { id: "t2", speakerId: "s2", startMs: 14000, endMs: 18000, text: "患者校对" },
    ])
    expect(请求.providerID).toBe("provider-a")
    expect(请求.modelID).toBe("model-a")
    expect(查元素(宿主, "[data-slot='document-voice-session-status']").textContent).toBe(
      中文词典["voice.document.structuringDialogue"],
    )
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(查按钮(宿主, "[data-slot='document-voice-organize-dialogue']").disabled).toBe(true)
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("对话实时文本")

    // 失败：保留原始层与实时文本，明确提示 + 重试，不自动重试。
    决议们[0]?.({ kind: "failed" })
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(宿主.querySelectorAll("[data-slot='voice-turn']").length).toBe(2)
    const 失败状态 = 查元素(宿主, "[data-slot='document-voice-record-status']")
    expect(失败状态.textContent).toBe(中文词典["voice.document.recordFailed"])
    expect(失败状态.getAttribute("data-status")).toBe("failed")
    const 重试 = 查按钮(宿主, "[data-slot='document-voice-record-retry']")
    expect(重试.textContent).toBe(中文词典["voice.document.recordRetry"])
    expect(查文本域(宿主, "[data-slot='document-voice-text']").value).toBe("对话实时文本")
    expect(取语音会话(路径)?.rawStatus).toBe("ready")
    expect(取语音会话(路径)?.turns).toHaveLength(2)
    expect(取语音会话(路径)?.roleMappingConfirmed).toBe(undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(env.recordRequests).toHaveLength(1)
    expect(查按钮(宿主, "[data-slot='document-voice-organize-dialogue']").disabled).toBe(false)

    重试.click()
    await 歇两拍()
    expect(env.recordRequests).toHaveLength(2)
    expect(env.recordRequests[1]?.mode).toBe("dialogue")
    expect(查元素(宿主, "[data-slot='document-voice-session-status']").textContent).toBe(
      中文词典["voice.document.structuringDialogue"],
    )
    决议们[1]?.({ kind: "ok", status: "ok", blocks: 造对话纪要块().filter((块) => 块.kind !== "fallback") })
    await 歇两拍()

    expect(取语音会话(路径)?.recordStatus).toBe("ready")
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-session-status']")).toBe(false)
    // 对话整理成功后仍默认原始层；切换后可查看整理层。
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(true)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-record']").disabled).toBe(false)
    expect(查按钮(宿主, "[data-slot='document-voice-insert-raw']").disabled).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    卸载()
    await 歇两拍()
  })

  test("[FR-011][FR-016][FR-018][FR-020][FR-027][FR-028] 双人对话整理层：默认原始层可切换，对话/备注/fallback 块不强制问答，来源点击高亮原始轮次且改名同步最新标签", async () => {
    await 准备中文()
    const env = 建控制器环境()
    装载会话(造对话整理就绪会话(), "实时转写")
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    // 对话整理就绪仍默认原始层；对话无角色映射。
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-organize-dialogue']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    const 切换 = 查元素(宿主, "[data-slot='document-voice-view-switch']")
    const 原始钮 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    const 整理钮 = 查按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    expect(切换.contains(原始钮)).toBe(true)
    expect(原始钮.getAttribute("aria-pressed")).toBe("true")
    expect(整理钮.getAttribute("aria-pressed")).toBe("false")
    expect(整理钮.disabled).toBe(false)

    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(false)
    const 整理层 = 查元素(宿主, "[data-slot='document-voice-record-view']")
    expect(查元素(整理层, "[data-slot='document-voice-record-partial']").textContent).toBe(
      中文词典["voice.document.recordPartial"],
    )
    const 块们 = [...整理层.querySelectorAll<HTMLElement>("[data-slot='voice-record-block']")]
    expect(块们.map((块) => 块.getAttribute("data-kind"))).toEqual(["dialogue", "note", "fallback"])
    expect(查元素(块们[0], "[data-slot='voice-record-dialogue-text']").textContent).toBe(
      "说话人1：明天上午九点复查。\n说话人2：好的。",
    )
    expect(块们[0].querySelector("[data-slot='voice-record-question']") === null).toBe(true)
    expect(块们[0].querySelector("[data-slot='voice-record-answer']") === null).toBe(true)
    expect(块们[0].querySelector("[data-slot='voice-record-confirmations']") === null).toBe(true)
    expect(查元素(块们[1], "[data-slot='voice-record-note-text']").textContent).toBe("约定上午九点复查")
    expect(块们[2].classList.contains("bg-v2-overlay-simple-overlay-hover")).toBe(true)
    expect(查元素(块们[2], "[data-slot='voice-record-fallback-reason']").textContent).toBe("关键事实未保留")
    expect(
      整理层.querySelectorAll(
        "[data-slot='voice-record-question'], [data-slot='voice-record-answer'], [data-slot='voice-record-confirmations']",
      ).length,
    ).toBe(0)
    expect(整理层.querySelectorAll("[data-slot='voice-silence-gap']").length).toBe(0)
    expect((整理层.textContent ?? "").includes("问")).toBe(false)
    expect((整理层.textContent ?? "").includes("答")).toBe(false)
    expect((整理层.textContent ?? "").includes("沉默")).toBe(false)

    // 来源点击：切回原始层并高亮对应轮次。
    const 来源 = 查按钮(
      整理层,
      "[data-slot='voice-record-block'][data-kind='dialogue'] [data-slot='voice-record-source'][data-turn-id='t2']",
    )
    expect(来源.textContent ?? "").toContain("说话人2")
    来源.click()
    await 歇两拍()
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(env.controller.highlightedTurnId()).toBe("t2")
    expect(
      查元素(宿主, "[data-slot='voice-turn'][data-turn-id='t2']").getAttribute("data-highlighted"),
    ).toBe("true")

    // 改名：整理稿保留，来源标签与原始层同步最新名称，不重发 /record。
    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    await 歇两拍()
    填输入(宿主, 改名输入("s1"), "张医生")
    await 歇两拍()
    点按钮(宿主, 改名按钮("s1"))
    await 歇两拍()
    const 改名后 = 取语音会话(路径)!
    expect(改名后.recordStatus).toBe("ready")
    expect(改名后.record).toEqual(造对话纪要块())
    expect(改名后.speakers[0]?.label).toBe("张医生")
    expect(改名后.roleMappingConfirmed).toBe(undefined)
    expect(env.recordRequests).toEqual([])
    expect(
      查元素(
        宿主,
        "[data-slot='voice-record-block'][data-kind='dialogue'] [data-slot='voice-record-source'][data-turn-id='t1']",
      ).textContent ?? "",
    ).toContain("张医生")
    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    await 歇两拍()
    expect(
      查元素(
        宿主,
        "[data-slot='voice-turn'][data-turn-id='t1'] [data-slot='voice-turn-speaker']",
      ).textContent,
    ).toBe("张医生")
  })

  test("[FR-011][FR-012][FR-021][FR-025] 双人对话整理过期与迟到回包：编辑原始轮次使处理中/已完成整理稿失效为 idle 并提示重试，迟到回包不覆盖", async () => {
    await 准备中文()
    const 决议们: Array<(结果: RecordOutcome) => void> = []
    const env = 建控制器环境({
      currentModel: () => 视图模型,
      recordHandler: () =>
        new Promise<RecordOutcome>((resolve) => {
          决议们.push(resolve)
        }),
    })
    装载会话(建对话就绪会话(), "实时转写")
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    点按钮(宿主, "[data-slot='document-voice-organize-dialogue']")
    await 歇两拍()
    expect(env.recordRequests).toHaveLength(1)
    expect(取语音会话(路径)?.recordStatus).toBe("processing")

    // 处理中编辑轮次：整理稿过期、记录代作废，迟到回包丢弃。
    查按钮(宿主, "[data-slot='voice-turn-edit'][data-turn-id='t1']").click()
    await 歇两拍()
    const 输入 = 查文本域(宿主, "[data-slot='voice-turn-edit-input'][data-turn-id='t1']")
    输入.value = "人工修订"
    输入.dispatchEvent(new Event("input", { bubbles: true }))
    查按钮(宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t1']").click()
    await 歇两拍()

    expect(取语音会话(路径)?.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("人工修订")
    expect(取语音会话(路径)?.recordStatus).toBe("idle")
    expect(取语音会话(路径)?.record).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(查元素(宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      中文词典["voice.document.recordExpired"],
    )
    expect(有(宿主, "[data-slot='document-voice-record-retry']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(false)

    决议们[0]?.({ kind: "ok", status: "ok", blocks: 造对话纪要块() })
    await 歇两拍()
    expect(取语音会话(路径)?.recordStatus).toBe("idle")
    expect(取语音会话(路径)?.record).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)
    expect(有(宿主, "[data-slot='document-voice-record-status']")).toBe(true)

    // 重试：新请求带最新编辑文本，成功后仍默认原始层并可切换。
    点按钮(宿主, "[data-slot='document-voice-record-retry']")
    await 歇两拍()
    expect(env.recordRequests).toHaveLength(2)
    expect(env.recordRequests[1]?.turns.find((轮次) => 轮次.id === "t1")?.text).toBe("人工修订")
    决议们[1]?.({ kind: "ok", status: "ok", blocks: 造对话纪要块() })
    await 歇两拍()
    expect(取语音会话(路径)?.recordStatus).toBe("ready")
    expect(有(宿主, "[data-slot='document-voice-view-switch']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-raw-view']")).toBe(true)
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    // 已完成整理稿后再次编辑：同样过期并提示重试。
    点按钮(宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    await 歇两拍()
    查按钮(宿主, "[data-slot='voice-turn-edit'][data-turn-id='t2']").click()
    await 歇两拍()
    const 输入2 = 查文本域(宿主, "[data-slot='voice-turn-edit-input'][data-turn-id='t2']")
    输入2.value = "第二次修订"
    输入2.dispatchEvent(new Event("input", { bubbles: true }))
    查按钮(宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t2']").click()
    await 歇两拍()

    expect(取语音会话(路径)?.recordStatus).toBe("idle")
    expect(取语音会话(路径)?.record).toBe(undefined)
    expect(查元素(宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      中文词典["voice.document.recordExpired"],
    )
    expect(有(宿主, "[data-slot='document-voice-record-retry']")).toBe(true)
  })
})


describe("[FR-014] 单段轮次段内文本拆分入口（2026-12-28 同时说话）", () => {
  test("单段多句轮次显示标点切分点，选择 textOffset 拆成两个说话人且低置信保留", async () => {
    await 准备中文()
    const env = 建控制器环境()
    const 会话: VoiceSessionDraft = {
      mode: "dialogue",
      segments: [{ id: "seg1", startMs: 0, endMs: 4000, text: "甲一。甲二" }],
      speakers: [{ id: "s1", label: "说话人1", confidence: "high" }],
      turns: [
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 4000,
          text: "甲一。甲二",
          confidence: "high",
        },
      ],
      silences: [],
      rawStatus: "ready",
    }
    装载会话(会话)
    const { 宿主 } = 挂会话视图(env.controller)
    await 歇两拍()

    选下拉(宿主, "select[data-slot='voice-speaker-split-turn']", "t1")
    await 歇两拍()
    const 位置选择 = 查下拉(宿主, "select[data-slot='voice-speaker-split-point']")
    const 值们 = [...位置选择.options].map((项) => 项.value)
    expect(值们).toEqual(["", "text:3"])
    选下拉(宿主, "select[data-slot='voice-speaker-split-point']", "text:3")
    填输入(宿主, "input[data-slot='voice-speaker-split-label']", "对话方")
    await 歇两拍()
    点按钮(宿主, "button[data-slot='voice-speaker-split']")
    await 歇两拍()

    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.segments.map((段) => [段.id, 段.startMs, 段.endMs, 段.text])).toEqual([
      ["seg1", 0, 2400, "甲一。"],
      [拆分后.segments[1]!.id, 2400, 4000, "甲二"],
    ])
    expect(拆分后.speakers.map((人) => [人.id, 人.label])).toEqual([
      ["s1", "说话人1"],
      ["s2", "对话方"],
    ])
    expect(拆分后.turns.map((轮次) => [轮次.speakerId, 轮次.text, 轮次.startMs, 轮次.endMs])).toEqual([
      ["s1", "甲一。", 0, 2400],
      ["s2", "甲二", 2400, 4000],
    ])
  })
})
