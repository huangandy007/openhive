import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { toaster } from "@opencode-ai/ui/toast"
import { Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { DiarizationApi } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi } from "@/voice/proofread-api"
import type { RecordRequest, StructureApi } from "@/voice/structure-api"
import type { VoicePhase, VoiceState } from "@/voice/types"
import { VoiceButton } from "@/voice/voice-button"
import { 创建文档语音控制器, type 文档语音控制器 } from "./voice-draft-controller"
import {
  取语音会话,
  清空全部语音草稿,
  设语音会话,
  设语音草稿文本,
  设语音模式,
} from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"
import { DocumentVoice } from "./voice-panel"
import { VoiceSessionView } from "./voice-session-view"
import type {
  SpeakerClusterResult,
  SpeakerLabel,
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
        <LanguageProvider locale={locale}>{内容()}</LanguageProvider>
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
}

interface 控制器环境选项 {
  diarizationApi?: DiarizationApi
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
  onVoice?: (voice: 假底层语音) => void
}

function 建控制器环境(选项: 控制器环境选项 = {}): 控制器环境 {
  const recordRequests: RecordRequest[] = []
  const structureApi: StructureApi = {
    async paragraph() {
      return { kind: "failed" }
    },
    async record(input) {
      recordRequests.push(input)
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
    applyInsert: () => true,
    structureApi,
    ...(选项.diarizationApi === undefined ? {} : { diarizationApi: 选项.diarizationApi }),
    ...(选项.cluster === undefined ? {} : { cluster: 选项.cluster }),
  })
  return { controller, recordRequests }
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
const 改名输入 = (id: string) => `input[data-slot='voice-speaker-rename-input'][data-speaker-id='${id}']`
const 改名按钮 = (id: string) => `button[data-slot='voice-speaker-rename'][data-speaker-id='${id}']`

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
  test("[FR-010][FR-013][FR-014] 默认选项+自定义+显式确认：更新 role/roleLabel 与原始层标签、自定义/重名容错、不调用 record", async () => {
    await 准备中文()
    const env = 建控制器环境()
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
    选下拉(宿主, 映射选择("s2"), "investigator_b")
    填输入(宿主, 映射自定义("s3"), "记录员")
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
      { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "high" },
      { id: "s3", label: "说话人3", role: "other", roleLabel: "记录员", confidence: "high" },
    ])
    expect(映射后.roleMappingConfirmed).toBe(true)
    expect(映射后.turns).toEqual(建审讯就绪会话({ anonymous: true }).turns)
    expect(env.recordRequests).toEqual([])
    expect(有(宿主, "[data-slot='document-voice-record-view']")).toBe(false)

    const 轮次们 = [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn']")]
    expect(
      轮次们.map((轮) => 查元素(轮, "[data-slot='voice-turn-speaker']").textContent),
    ).toEqual(["侦查员甲", "侦查员乙", "记录员"])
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
    expect(env.recordRequests).toEqual([])

    // 重名自定义角色允许并保持可读；未改动的映射语义不被覆盖（s1 仍是 investigator）。
    填输入(宿主, 映射自定义("s3"), "张警官")
    await 歇两拍()
    点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()
    const 重名后 = 取语音会话(路径)!
    expect(重名后.speakers.map((说话人) => 说话人.roleLabel)).toEqual([
      "张警官",
      "侦查员乙",
      "张警官",
    ])
    expect(重名后.speakers[0]?.role).toBe("investigator")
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
    expect(env.recordRequests).toEqual([])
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
    expect(合并后.turns).toHaveLength(1)
    expect(合并后.turns[0]?.speakerId).toBe("s1")
    expect(合并后.turns[0]?.text).toBe("医生原话患者原话")
    expect(合并后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(合并后.roleMappingConfirmed).toBe(undefined)
    expect(有(宿主, "[data-slot='document-voice-role-mapping']")).toBe(false)
    expect(
      [...宿主.querySelectorAll<HTMLElement>("[data-slot='voice-turn-speaker']")].map(
        (元素) => 元素.textContent,
      ),
    ).toEqual(["说话人1"])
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
    expect(合并后.turns).toHaveLength(3)
    expect(合并后.turns.map((轮次) => 轮次.speakerId)).toEqual(["s1", "s3", "s1"])
    expect(合并后.turns.map((轮次) => 轮次.text)).toEqual(["甲一甲二乙一乙二", "丙一", "甲三"])
    expect(合并后.turns[0]?.startMs).toBe(0)
    expect(合并后.turns[0]?.endMs).toBe(18000)
    expect(合并后.turns[0]?.confidence).toBe("low")
    expect(合并后.turns[0]?.correctedText).toBe(undefined)
    expect(合并后.turns[1]?.correctedText).toBe("丙一校对")
    expect(合并后.turns[2]?.correctedText).toBe("甲三校对")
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
    expect(轮次们).toHaveLength(3)
    expect(查元素(轮次们[0], "[data-slot='voice-turn-speaker']").textContent).toBe("侦查员甲")
    expect(查元素(轮次们[0], "[data-slot='voice-turn-text']").textContent).toBe(
      "甲一甲二乙一乙二",
    )
    expect(有(轮次们[0], "[data-slot='voice-turn-low-confidence']")).toBe(true)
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
    expect(env.recordRequests).toEqual([])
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
    选下拉(第一次.宿主, 映射选择("s2"), "investigator_b")
    填输入(第一次.宿主, 映射自定义("s3"), "记录员")
    await 歇两拍()
    点按钮(第一次.宿主, "[data-slot='document-voice-role-mapping-confirm']")
    await 歇两拍()
    const 快照 = 取语音会话(路径)!
    expect(快照.roleMappingConfirmed).toBe(true)
    expect(快照.speakers.map((说话人) => 说话人.roleLabel)).toEqual([
      "侦查员甲",
      "侦查员乙",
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
    ).toEqual(["侦查员甲", "侦查员乙", "记录员"])
    const 选择们 = [
      ...宿主2.querySelectorAll<HTMLSelectElement>("[data-slot='voice-role-mapping-select']"),
    ]
    expect(选择们.map((选择) => 选择.value)).toEqual([
      "investigator_a",
      "investigator_b",
      "custom",
    ])
    const 自定义们 = [
      ...宿主2.querySelectorAll<HTMLInputElement>("[data-slot='voice-role-mapping-custom']"),
    ]
    expect(自定义们.map((输入) => 输入.value)).toEqual(["", "", "记录员"])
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

describe("[FR-014][FR-024][FR-026] 无存储/网络副作用", () => {
  test("[FR-014][FR-024][FR-026] 角色映射、改名、合并拆分全程不调用 record、不写本地存储、不发网络请求", async () => {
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
      const env = 建控制器环境()
      装载会话(建修正会话())
      const { 宿主 } = 挂会话视图(env.controller)
      await 歇两拍()

      // 改名 + 合并 + 角色映射（已是已映射会话，重赋值同样走 applyRoleMapping）。
      填输入(宿主, 改名输入("s1"), "张警官")
      await 歇两拍()
      点按钮(宿主, 改名按钮("s1"))
      await 歇两拍()

      选下拉(宿主, "select[data-slot='voice-speaker-merge-from']", "s2")
      选下拉(宿主, "select[data-slot='voice-speaker-merge-target']", "s1")
      await 歇两拍()
      点按钮(宿主, "button[data-slot='voice-speaker-merge']")
      await 歇两拍()

      点按钮(宿主, "[data-slot='document-voice-role-mapping-confirm']")
      await 歇两拍()

      expect(取语音会话(路径)?.turns.length).toBe(3)
      expect(env.recordRequests).toEqual([])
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
