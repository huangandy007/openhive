import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { createVoiceCaptureCoordinator, type VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { DiarizationApi, DiarizationOutcome } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadRequest } from "@/voice/proofread-api"
import type { ParagraphOutcome, ParagraphRequest, RecordRequest, StructureApi } from "@/voice/structure-api"
import type { VoicePhase, VoiceState } from "@/voice/types"
import { VoiceButton } from "@/voice/voice-button"
import { 创建文档语音控制器, type 文档语音控制器 } from "./voice-draft-controller"
import {
  取语音会话,
  取语音模式,
  取语音段落状态,
  取语音草稿,
  清空全部语音草稿,
  设语音会话,
  设语音模式,
  设语音草稿校对,
  设语音草稿文本,
  type VoiceMode,
} from "./voice-draft-store"
import type { VoiceSegmentRecord, VoiceSessionDraft } from "./voice-session-types"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"
import { DocumentVoice, type DocumentVoiceProps } from "./voice-panel"

/**
 * 031 T011 · 文档语音三模式选择与录音中只读 UI（FR-001 / FR-002 / FR-003 / FR-004 / FR-013 / FR-014 / FR-023 / FR-026 / FR-030）。
 *
 * 用真实 `创建文档语音控制器` + 假底层 `VoiceController` + 真实内存草稿 store 驱动
 * `DocumentVoice`；不碰真实麦克风 / 网络 / 模型。右栏隔离用真实 `VoiceButton` 证明
 * 025 入口不出现任何模式选择。DOM「不存在」一律布尔比较（`LEARNINGS #013-12`）。
 */

const 路径 = "docs/note.md"

/** 挂过的卸载函数，`afterEach` 统一收（`LEARNINGS #005-03`：先 dispose、再摘节点）。 */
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

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

/** 渲染进 body，统一套 Platform + Language 两层 provider（DialogProvider 供语音面板弹窗入口）。 */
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

/** 让 Solid 的渲染队列跑完（同 `voice-panel.test.tsx` 的等法）。 */
const 歇两拍 = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

async function 准备中文() {
  await loadLocaleDict("zh")
}

interface 假底层语音 extends VoiceController {
  deps: VoiceControllerDeps
  enterPhase(phase: VoicePhase): void
  final(text: string): void
  preview(stable: string, volatile: string): void
}

/** 最小假底层 VoiceController：只驱动相位、final 与预览事件，不碰音频/网络。 */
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
    preview(stable, volatile) {
      deps.onPreview(stable, volatile)
    },
  }
}

let 控制器序号 = 0

const 测试模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }

interface 假段落接口 {
  api: StructureApi
  requests: ParagraphRequest[]
  resolve(index: number, outcome: ParagraphOutcome): void
  reject(index: number, reason?: unknown): void
}

/** 手动落定的假段落排版接口：请求挂起直到 resolve/reject。 */
function 建假段落接口(): 假段落接口 {
  const requests: ParagraphRequest[] = []
  const 待决: Array<{
    resolve: (outcome: ParagraphOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    requests,
    api: {
      paragraph(input) {
        requests.push(input)
        return new Promise<ParagraphOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
      async record() {
        return { kind: "failed" as const }
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决段落请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("paragraph boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决段落请求`)
      项.reject(reason)
    },
  }
}

async function 等微任务() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await 歇两拍()
}

interface 真环境 {
  controller: 文档语音控制器
  coordinator: VoiceCaptureCoordinator
  voice: () => 假底层语音 | undefined
}

/** 真实文档语音控制器 + 假底层语音；草稿走真实模块级内存 store。 */
function 建真环境(
  选项: {
    mode?: VoiceMode
    path?: string
    proofreadApi?: ProofreadApi
    currentModel?: () => VoiceModelRef | undefined
    structureApi?: StructureApi
  } = {},
): 真环境 {
  const 路径值 = 选项.path ?? 路径
  let voice: 假底层语音 | undefined
  const coordinator = createVoiceCaptureCoordinator()
  const controller = 创建文档语音控制器({
    path: 路径值,
    ownerId: `document:${路径值}#panel031-${++控制器序号}`,
    coordinator,
    createVoiceController: (deps) => {
      voice = 建假底层语音(deps)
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
    ...(选项.mode === undefined ? {} : { mode: 选项.mode }),
    ...(选项.structureApi === undefined ? {} : { structureApi: 选项.structureApi }),
  })
  return { controller, coordinator, voice: () => voice }
}

function 挂面板(env: 真环境) {
  const props: DocumentVoiceProps = { path: 路径, controller: env.controller }
  const { 宿主, 卸载 } = 挂到(() => <DocumentVoice {...props} />, "zh")
  return { 宿主, 卸载 }
}

const 槽 = (宿主: HTMLElement, 名: string) => 宿主.querySelector<HTMLElement>(`[data-slot='${名}']`)
const 有槽 = (宿主: HTMLElement, 名: string) => 槽(宿主, 名) !== null

function 取槽(宿主: HTMLElement, 名: string): HTMLElement {
  expect(有槽(宿主, 名)).toBe(true)
  const 元素 = 槽(宿主, 名)
  if (元素 === null) throw new Error(`缺少 [data-slot='${名}']`)
  return 元素
}

function 取按钮(宿主: HTMLElement, 名: string): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>(`button[data-slot='${名}']`)
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error(`缺少 button[data-slot='${名}']`)
  return 钮
}

function 取语音框(宿主: HTMLElement): HTMLTextAreaElement {
  const 框 = 宿主.querySelector<HTMLTextAreaElement>("[data-slot='document-voice-text']")
  expect(框 !== null).toBe(true)
  if (框 === null) throw new Error("缺少 textarea[data-slot='document-voice-text']")
  return 框
}

/** 模式选择里指定模式的按钮（`data-mode`）。 */
function 取模式按钮(宿主: HTMLElement, 模式: VoiceMode): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>(
    `[data-slot='document-voice-mode-select'] [data-mode='${模式}']`,
  )
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error(`缺少 [data-mode='${模式}']`)
  return 钮
}

/** 点击入口展开面板；无草稿时入口会自动开始录音，这里立即取消回到 idle 便于观察/切换模式。 */
async function 展开面板(宿主: HTMLElement, env: 真环境) {
  const 入口 = 取按钮(宿主, "document-voice-entry")
  入口.click()
  await 歇两拍()
  if (env.controller.state().phase !== "idle") {
    env.controller.cancelRecording()
    await 歇两拍()
  }
  expect(有槽(宿主, "document-voice-panel")).toBe(true)
}

function 点(元素: HTMLElement) {
  元素.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
}

/** 面板已展开且有草稿：点话筒开始 → recording → finalizing → idle 触发单人口述校对/段落流程。 */
async function 触发口述自然收尾(宿主: HTMLElement, env: { voice: () => 假底层语音 | undefined }) {
  取按钮(宿主, "document-voice-mic").click()
  await 歇两拍()
  env.voice()!.enterPhase("recording")
  env.voice()!.enterPhase("finalizing")
  env.voice()!.enterPhase("idle")
  await 等微任务()
}

/** 给 Storage 挂写入探针（happy-dom 的 Storage Proxy 不能靠原型 spy）。 */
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

async function 等到(条件: () => boolean, 超时毫秒 = 1500) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** IndexedDB 写入探针（happy-dom 默认没有 indexedDB，装上假实现并自检，避免假绿）。 */
function 挂IndexedDB探针() {
  const 调用: string[] = []
  const 假 = {
    open(name: string) {
      调用.push(`open:${name}`)
      return {}
    },
    deleteDatabase(name: string) {
      调用.push(`delete:${name}`)
      return {}
    },
    databases() {
      调用.push("databases")
      return Promise.resolve([])
    },
  }
  const 原 = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
  Object.defineProperty(globalThis, "indexedDB", { value: 假, configurable: true, writable: true })
  return {
    调用,
    还原() {
      if (原 === undefined) delete (globalThis as { indexedDB?: unknown }).indexedDB
      else Object.defineProperty(globalThis, "indexedDB", 原)
    },
  }
}

interface 假面板分离接口 {
  api: DiarizationApi
  calls: string[]
  resolve(index: number, outcome: DiarizationOutcome): void
  reject(index: number, reason?: unknown): void
}

function 建可控面板分离接口(): 假面板分离接口 {
  const calls: string[] = []
  const 待决: Array<{
    resolve: (outcome: DiarizationOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    calls,
    api: {
      session(sessionId) {
        calls.push(sessionId)
        return new Promise<DiarizationOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决分离请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("diarization boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决分离请求`)
      项.reject(reason)
    },
  }
}

interface 自建面板选项 {
  path?: () => string
  diarizationApi?: DiarizationApi
  structureApi?: StructureApi
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  applyInsert?: (text: string) => boolean
  split?: () => boolean | undefined
  paneVisible?: () => boolean | undefined
  glossary?: readonly string[]
}

/** 不注入 controller：让 DocumentVoice 自建控制器，验证生产接线（diarizationApi 等）确实透传。 */
function 挂自建面板(选项: 自建面板选项 = {}) {
  let voice: 假底层语音 | undefined
  const coordinator = createVoiceCaptureCoordinator()
  const 当前路径 = () => (选项.path ? 选项.path() : 路径)
  const { 宿主, 卸载 } = 挂到(
    () => (
      <DocumentVoice
        path={当前路径()}
        coordinator={coordinator}
        createVoiceController={(deps) => {
          voice = 建假底层语音(deps)
          return voice
        }}
        proofreadApi={
          选项.proofreadApi ?? {
            async proofread() {
              return { kind: "failed" as const }
            },
          }
        }
        currentModel={选项.currentModel ?? (() => undefined)}
        applyInsert={选项.applyInsert ?? (() => true)}
        diarizationApi={选项.diarizationApi}
        structureApi={选项.structureApi}
        glossary={选项.glossary}
        split={选项.split?.()}
        paneVisible={选项.paneVisible?.()}
      />
    ),
    "zh",
  )
  return { 宿主, 卸载, voice: () => voice, coordinator }
}

const 面板会话取消提示 = "处理已取消，已保留原始转写"

const 对话两段: VoiceSegmentRecord[] = [
  { id: "seg-1", startMs: 0, endMs: 30000, text: "甲话", embedding: [1, 0, 0, 0] },
  { id: "seg-2", startMs: 30000, endMs: 60000, text: "乙话", embedding: [0, 1, 0, 0] },
]

const 面板会话夹具: VoiceSessionDraft = {
  mode: "interrogation",
  segments: [{ id: "seg-1", startMs: 0, endMs: 1000, text: "你好" }],
  speakers: [{ id: "s1", label: "说话人1" }],
  turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你好" }],
  silences: [],
  rawStatus: "ready",
}

describe("[FR-001] 文档语音模式选择与默认值", () => {
  test("[FR-001][FR-013][FR-014] 编辑态收起与展开均出现三模式选择：单人口述/双人对话/多人审讯，默认单人口述", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)

    // 收起态即可先选模式（数据入口旁直接展示三模式选择）。
    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    const 收起模式组 = 取槽(宿主, "document-voice-mode-select")
    expect(收起模式组.getAttribute("role")).toBe("group")
    expect(收起模式组.getAttribute("aria-label")).toBe(中文词典["voice.mode.label"])
    const 收起按钮们 = [...收起模式组.querySelectorAll<HTMLButtonElement>("[data-mode]")]
    expect(收起按钮们.map((钮) => 钮.getAttribute("data-mode"))).toEqual([
      "dictation",
      "dialogue",
      "interrogation",
    ])
    expect(收起按钮们.map((钮) => 钮.textContent)).toEqual([
      中文词典["voice.mode.dictation"],
      中文词典["voice.mode.dialogue"],
      中文词典["voice.mode.interrogation"],
    ])
    expect(收起按钮们.map((钮) => 钮.textContent)).toEqual(["单人口述", "双人对话", "多人审讯"])
    for (const 钮 of 收起按钮们) {
      expect(钮.tagName).toBe("BUTTON")
      expect(钮.type).toBe("button")
    }
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("true")
    expect(取模式按钮(宿主, "dialogue").getAttribute("aria-pressed")).toBe("false")
    expect(取模式按钮(宿主, "interrogation").getAttribute("aria-pressed")).toBe("false")
    expect(取语音模式(路径)).toBe("dictation")
    expect(env.controller.mode()).toBe("dictation")

    await 展开面板(宿主, env)

    const 面板 = 取槽(宿主, "document-voice-panel")
    const 模式组 = 取槽(宿主, "document-voice-mode-select")
    expect(面板.contains(模式组)).toBe(true)
    expect([...模式组.querySelectorAll<HTMLButtonElement>("[data-mode]")].map((钮) => 钮.getAttribute("data-mode"))).toEqual([
      "dictation",
      "dialogue",
      "interrogation",
    ])
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("true")
  })

  test("[FR-001][视觉] 选中模式使用深色实底与高对比前景，悬停不回退成淡叠层；切换后选中态移动", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)

    const 单人口述 = 取模式按钮(宿主, "dictation")
    const 双人对话 = 取模式按钮(宿主, "dialogue")
    expect(单人口述.className.includes("rounded-lg")).toBe(true)
    expect(双人对话.className.includes("rounded-lg")).toBe(true)
    expect(单人口述.className.includes("bg-v2-background-bg-contrast")).toBe(true)
    expect(单人口述.className.includes("text-v2-text-text-contrast")).toBe(true)
    expect(单人口述.className.includes("hover:bg-v2-background-bg-contrast")).toBe(true)
    expect(单人口述.className.includes("hover:bg-v2-overlay-simple-overlay-hover")).toBe(false)
    expect(单人口述.className.includes("bg-black")).toBe(false)
    expect(双人对话.className.includes("bg-v2-background-bg-contrast")).toBe(false)
    expect(双人对话.className.includes("hover:bg-v2-overlay-simple-overlay-hover")).toBe(true)

    点(双人对话)
    await 歇两拍()

    const 新选中 = 取模式按钮(宿主, "dialogue")
    const 原选中 = 取模式按钮(宿主, "dictation")
    expect(新选中.getAttribute("aria-pressed")).toBe("true")
    expect(新选中.className.includes("bg-v2-background-bg-contrast")).toBe(true)
    expect(新选中.className.includes("text-v2-text-text-contrast")).toBe(true)
    expect(新选中.className.includes("hover:bg-v2-overlay-simple-overlay-hover")).toBe(false)
    expect(原选中.getAttribute("aria-pressed")).toBe("false")
    expect(原选中.className.includes("bg-v2-background-bg-contrast")).toBe(false)
    expect(原选中.className.includes("hover:bg-v2-overlay-simple-overlay-hover")).toBe(true)
  })

  test("[FR-002] 右栏语音按钮不出现模式选择/模式入口（右栏维持 025 单人口述）", async () => {
    await 准备中文()
    let 切换 = 0
    const { 宿主 } = 挂到(
      () => <VoiceButton state={{ phase: "idle" }} available onToggle={() => 切换++} />,
      "zh",
    )

    expect(宿主.querySelector("[data-slot='document-voice-mode-select']") === null).toBe(true)
    expect(宿主.querySelectorAll("[data-mode]").length).toBe(0)
    expect(宿主.querySelector("[data-slot='document-voice-panel']") === null).toBe(true)
    const 文案 = 宿主.textContent ?? ""
    for (const 键 of ["voice.mode.label", "voice.mode.dictation", "voice.mode.dialogue", "voice.mode.interrogation"] as const) {
      expect(文案.includes(中文词典[键])).toBe(false)
    }
    expect(切换).toBe(0)
  })
})

describe("[FR-001][FR-003] 编辑态收起即可先选模式再点语音输入开始录音", () => {
  test("[FR-001][FR-003] 收起态先选双人对话不自动起录；再点语音输入才以对话模式开始录音", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)

    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("true")

    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()

    // 仅切换模式，不开始录音、不展开面板。
    expect(取语音模式(路径)).toBe("dialogue")
    expect(env.controller.mode()).toBe("dialogue")
    expect(env.controller.state().phase).toBe("idle")
    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    expect(取模式按钮(宿主, "dialogue").getAttribute("aria-pressed")).toBe("true")
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("false")

    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    expect(env.controller.state().phase).toBe("requesting_permission")
    expect(env.controller.mode()).toBe("dialogue")
    const 会话ID = env.controller.sessionId()
    expect(typeof 会话ID === "string" && 会话ID !== "").toBe(true)
    expect(env.voice()?.deps.diarizationSessionId?.()).toBe(会话ID)
    env.controller.cancelRecording()
    await 歇两拍()
  })

  test("[FR-003] 收起态有未插入草稿：切换模式被拒并显示提示，草稿与模式不变", async () => {
    await 准备中文()
    设语音草稿文本(路径, "已识别草稿")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)

    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    点(取模式按钮(宿主, "interrogation"))
    await 歇两拍()

    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音草稿(路径)?.text).toBe("已识别草稿")
    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    expect(取槽(宿主, "document-voice-mode-hint").textContent).toBe(
      中文词典["voice.document.modeSwitchBlocked"],
    )
  })
})

describe("[FR-003] 模式切换与未插入草稿保护", () => {
  test("[FR-003] 无草稿切换模式成功：选中态与 store 更新，下一次录音按新模式生成会话", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)

    expect(取语音模式(路径)).toBe("dictation")
    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()

    expect(取语音模式(路径)).toBe("dialogue")
    expect(env.controller.mode()).toBe("dialogue")
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("false")
    expect(取模式按钮(宿主, "dialogue").getAttribute("aria-pressed")).toBe("true")
    expect(取模式按钮(宿主, "interrogation").getAttribute("aria-pressed")).toBe("false")
    expect(宿主.querySelector("[data-slot='document-voice-mode-hint']") === null).toBe(true)

    // 切换只影响下一次录音：开始录音后多模式会话 ID 生效（单人口述不生成）。
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    expect(env.controller.state().phase).toBe("requesting_permission")
    const 会话ID = env.controller.sessionId()
    expect(typeof 会话ID === "string" && 会话ID !== "").toBe(true)
    expect(env.voice()?.deps.diarizationSessionId?.()).toBe(会话ID)
  })

  test("[FR-003] 存在未插入草稿切换被拒：提示 modeSwitchBlocked，模式和草稿均不变；清空后可切换", async () => {
    await 准备中文()
    设语音草稿文本(路径, "已识别草稿")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)

    expect(取语音框(宿主).value).toBe("已识别草稿")
    expect(取语音模式(路径)).toBe("dictation")

    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()

    // 保持当前草稿模式与内容，不静默覆盖/混用。
    expect(取语音模式(路径)).toBe("dictation")
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("true")
    expect(取模式按钮(宿主, "dialogue").getAttribute("aria-pressed")).toBe("false")
    expect(取语音草稿(路径)?.text).toBe("已识别草稿")
    expect(取语音框(宿主).value).toBe("已识别草稿")
    const 提示 = 取槽(宿主, "document-voice-mode-hint")
    expect(提示.textContent).toBe(中文词典["voice.document.modeSwitchBlocked"])
    expect(提示.getAttribute("role")).toBe("status")

    // 用户先清空草稿后即可切换，提示随之消失。
    取按钮(宿主, "document-voice-clear").click()
    await 歇两拍()
    expect(取语音草稿(路径)).toBe(undefined)
    expect(宿主.querySelector("[data-slot='document-voice-mode-hint']") === null).toBe(true)

    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取模式按钮(宿主, "dialogue").getAttribute("aria-pressed")).toBe("true")
    expect(宿主.querySelector("[data-slot='document-voice-mode-hint']") === null).toBe(true)
  })

  test("[FR-003][FR-021] 多模式未插入草稿时点话筒拒绝开始新录音并提示，清空后可重新开始", async () => {
    await 准备中文()
    const 对话会话: VoiceSessionDraft = { ...面板会话夹具, mode: "dialogue" }
    设语音模式(路径, "dialogue")
    设语音会话(路径, 对话会话)
    设语音草稿文本(路径, "实时转写")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)
    expect(env.controller.state().phase).toBe("idle")
    expect(取语音草稿(路径)?.text).toBe("实时转写")

    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()

    // 拒绝开始：不启动录音、不清会话/文本、不改模式，面板给出明确提示。
    expect(env.controller.state().phase).toBe("idle")
    expect(env.controller.sessionId()).toBe(undefined)
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音会话(路径)).toEqual(对话会话)
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    const 提示 = 取槽(宿主, "document-voice-recording-hint")
    expect(提示.textContent).toBe(中文词典["voice.document.newRecordingBlocked"])
    expect(提示.getAttribute("role")).toBe("status")

    // 程序化 toggleRecording 同样受守卫（不只是按钮禁用）且无副作用。
    expect(env.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
    expect(env.controller.state().phase).toBe("idle")
    expect(取语音会话(路径)).toEqual(对话会话)
    expect(取语音草稿(路径)?.text).toBe("实时转写")

    // 清空后提示消失、可重新选多模式并正常开始新录音。
    取按钮(宿主, "document-voice-clear").click()
    await 歇两拍()
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(宿主.querySelector("[data-slot='document-voice-recording-hint']") === null).toBe(true)
    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    expect(env.controller.state().phase).toBe("requesting_permission")
    expect(typeof env.controller.sessionId()).toBe("string")
    expect(宿主.querySelector("[data-slot='document-voice-recording-hint']") === null).toBe(true)
    env.controller.cancelRecording()
  })

  test("[FR-003][FR-004] 录音忙碌阶段模式选择禁用并提示先停止；绕过 disabled 也不改变模式", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    // 入口无草稿自动开始录音：requesting_permission 已属采集忙碌。
    expect(env.controller.state().phase).toBe("requesting_permission")
    for (const 相位 of ["requesting_permission", "connecting", "recording", "finalizing"] as const) {
      env.voice()!.enterPhase(相位)
      await 歇两拍()
      for (const 模式 of ["dictation", "dialogue", "interrogation"] as const) {
        expect(取模式按钮(宿主, 模式).disabled, `${相位} 时 ${模式} 应禁用`).toBe(true)
      }
      expect(取槽(宿主, "document-voice-mode-hint").textContent).toBe(
        中文词典["voice.document.modeRecordingLocked"],
      )
    }

    // 程序化绕过 disabled 点击模式按钮：不得切换模式或改写草稿。
    点(取模式按钮(宿主, "dialogue"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dictation")
    expect(取模式按钮(宿主, "dictation").getAttribute("aria-pressed")).toBe("true")
    expect(取语音草稿(路径)).toBe(undefined)

    // 停止后恢复可选，提示消失。
    env.controller.cancelRecording()
    await 歇两拍()
    expect(取模式按钮(宿主, "dialogue").disabled).toBe(false)
    expect(宿主.querySelector("[data-slot='document-voice-mode-hint']") === null).toBe(true)
  })
})

describe("[FR-023] 录音中文本框只读规则", () => {
  test("[FR-023] 双人/审讯录音中文本框只读 + 明确提示 + 人工输入不生效；停止后解除只读", async () => {
    await 准备中文()
    for (const 模式 of ["dialogue", "interrogation"] as const) {
      清空全部语音草稿()
      const env = 建真环境()
      const { 宿主, 卸载 } = 挂面板(env)
      await 展开面板(宿主, env)

      点(取模式按钮(宿主, 模式))
      await 歇两拍()
      expect(取语音模式(路径)).toBe(模式)

      取按钮(宿主, "document-voice-mic").click()
      await 歇两拍()
      env.voice()!.enterPhase("recording")
      await 歇两拍()
      env.voice()!.final("实时转写")
      await 歇两拍()

      const 框 = 取语音框(宿主)
      expect(框.value).toBe("实时转写")
      expect(框.readOnly, `${模式} 录音中应只读`).toBe(true)
      expect(框.getAttribute("aria-readonly")).toBe("true")
      const 提示 = 取槽(宿主, "document-voice-readonly-hint")
      expect(提示.textContent).toBe(中文词典["voice.document.recordingReadonly"])
      expect(框.getAttribute("aria-describedby") === 提示.id).toBe(true)

      // 人工编辑被拒绝：草稿保持实时转写，不静默覆盖。
      框.value = "人工篡改"
      框.dispatchEvent(new Event("input", { bubbles: true }))
      await 歇两拍()
      expect(取语音草稿(路径)?.text).toBe("实时转写")

      // 停止（recording → finalizing → idle）后解除只读并恢复可编辑提示位。
      取按钮(宿主, "document-voice-mic").click()
      await 歇两拍()
      expect(env.controller.state().phase).toBe("finalizing")
      expect(框.readOnly).toBe(true)
      env.voice()!.enterPhase("idle")
      await 歇两拍()
      expect(env.controller.state().phase).toBe("idle")
      expect(框.readOnly).toBe(false)
      expect(框.getAttribute("aria-readonly") === null).toBe(true)
      expect(有槽(宿主, "document-voice-readonly-hint")).toBe(false)

      卸载()
      await 歇两拍()
    }
  })

  test("[FR-023][FR-030] 单人口述录音中文本框保持可编辑（既有 030 行为不回归）", async () => {
    await 准备中文()
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)

    // 无草稿入口点击：展开 + 开始单人口述录音。
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    env.voice()!.enterPhase("recording")
    await 歇两拍()
    expect(env.controller.state().phase).toBe("recording")
    expect(取语音模式(路径)).toBe("dictation")

    env.voice()!.final("实时")
    await 歇两拍()

    const 框 = 取语音框(宿主)
    expect(框.value).toBe("实时")
    expect(框.readOnly).toBe(false)
    expect(框.getAttribute("aria-readonly") === null).toBe(true)
    expect(有槽(宿主, "document-voice-readonly-hint")).toBe(false)

    框.value = "人工修改"
    框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("人工修改")
  })
})

describe("[FR-005][FR-006][FR-007][FR-008][FR-021][FR-025] 单人口述段落排版面板反馈", () => {
  test("[FR-005][FR-006][FR-007][FR-021] 面板真实控制器透传 structureApi：口述校对后复用校对状态条显示 processing，完成后更新文本与 done", async () => {
    await 准备中文()
    const 段落 = 建假段落接口()
    const 校对: ProofreadApi = {
      async proofread() {
        return { kind: "ok", text: "校对稿", corrected: true }
      },
    }
    let voice: 假底层语音 | undefined
    const coordinator = createVoiceCaptureCoordinator()
    设语音草稿文本(路径, "原识别")
    const { 宿主 } = 挂到(
      () => (
        <DocumentVoice
          path={路径}
          coordinator={coordinator}
          createVoiceController={(deps) => {
            voice = 建假底层语音(deps)
            return voice
          }}
          proofreadApi={校对}
          currentModel={() => 测试模型}
          structureApi={段落.api}
        />
      ),
      "zh",
    )

    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(voice !== undefined).toBe(true)

    await 触发口述自然收尾(宿主, { voice: () => voice })

    expect(段落.requests).toEqual([
      { text: "校对稿", providerID: 测试模型.providerID, modelID: 测试模型.modelID },
    ])
    expect(取语音框(宿主).value).toBe("校对稿")
    expect(取槽(宿主, "voice-proofread-strip").textContent).toBe(
      中文词典["voice.document.paragraphProcessing"],
    )
    expect(有槽(宿主, "document-voice-mode-select")).toBe(true)

    段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 等微任务()

    expect(取语音框(宿主).value).toBe("校对\n稿")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(中文词典["voice.document.paragraphDone"])
    expect(取语音段落状态(路径)).toEqual({ status: "done" })
    expect(取语音框(宿主).readOnly).toBe(false)
  })

  test("[FR-007][FR-025] 段落失败复用校对状态条提示并保留校对文本；编辑后提示消失且可继续编辑", async () => {
    await 准备中文()
    const 段落 = 建假段落接口()
    const 校对: ProofreadApi = {
      async proofread() {
        return { kind: "ok", text: "校对稿", corrected: true }
      },
    }
    const env = 建真环境({
      proofreadApi: 校对,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
    })
    设语音草稿文本(路径, "原识别")
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)
    await 触发口述自然收尾(宿主, env)
    expect(段落.requests).toHaveLength(1)

    段落.resolve(0, { kind: "failed" })
    await 等微任务()

    expect(取语音框(宿主).value).toBe("校对稿")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(
      中文词典["voice.document.paragraphFailed"],
    )
    expect(取语音段落状态(路径)).toEqual({
      status: "failed",
      message: "voice.document.paragraphFailed",
    })
    expect(取语音框(宿主).readOnly).toBe(false)

    const 框 = 取语音框(宿主)
    框.value = "人工改"
    框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("人工改")
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
  })

  test("[FR-007] 段落 unchanged 保留校对文本并复用状态条显示跳过提示", async () => {
    await 准备中文()
    const 段落 = 建假段落接口()
    const 校对: ProofreadApi = {
      async proofread() {
        return { kind: "ok", text: "别本", corrected: false }
      },
    }
    const env = 建真环境({
      proofreadApi: 校对,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
    })
    设语音草稿文本(路径, "原稿")
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)
    await 触发口述自然收尾(宿主, env)

    expect(段落.requests).toEqual([
      { text: "原稿", providerID: 测试模型.providerID, modelID: 测试模型.modelID },
    ])
    段落.resolve(0, { kind: "ok", status: "unchanged", text: "原稿" })
    await 等微任务()

    expect(取语音框(宿主).value).toBe("原稿")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(
      中文词典["voice.document.paragraphSkipped"],
    )
    expect(取语音段落状态(路径)).toEqual({ status: "skipped" })
  })

  test("[FR-005][FR-008][FR-021] 双人/审讯不触发段落排版、不显示段落状态条；右栏无段落状态/槽位", async () => {
    await 准备中文()
    const { 宿主: 右栏 } = 挂到(() => <VoiceButton state={{ phase: "idle" }} available onToggle={() => {}} />, "zh")
    expect(有槽(右栏, "voice-proofread-strip")).toBe(false)
    expect(有槽(右栏, "voice-proofread-status")).toBe(false)
    expect((右栏.textContent ?? "").includes(中文词典["voice.document.paragraphProcessing"])).toBe(false)
    expect((右栏.textContent ?? "").includes(中文词典["voice.document.paragraphFailed"])).toBe(false)

    const 段落 = 建假段落接口()
    const env = 建真环境({
      mode: "dialogue",
      proofreadApi: {
        async proofread() {
          return { kind: "failed" }
        },
      },
      currentModel: () => 测试模型,
      structureApi: 段落.api,
    })
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    env.voice()!.enterPhase("recording")
    env.voice()!.final("实时转写")
    env.voice()!.enterPhase("finalizing")
    env.voice()!.enterPhase("idle")
    await 等微任务()

    expect(段落.requests).toEqual([])
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
    expect(有槽(宿主, "voice-proofread-status")).toBe(false)
    expect((宿主.textContent ?? "").includes(中文词典["voice.document.paragraphProcessing"])).toBe(false)
  })

  test("[FR-028] DocumentVoice glossary 透传到控制器校对请求；缺省不发送 glossary 键", async () => {
    await 准备中文()
    for (const 场景 of [
      { glossary: ["张三", "湖州市公安局"] as readonly string[], 发送: true },
      { glossary: undefined, 发送: false },
    ] as const) {
      清空全部语音草稿()
      const 请求们: ProofreadRequest[] = []
      const 面板 = 挂自建面板({
        ...(场景.glossary === undefined ? {} : { glossary: 场景.glossary }),
        proofreadApi: {
          async proofread(input) {
            请求们.push(input)
            return { kind: "failed" as const }
          },
        },
        currentModel: () => 测试模型,
      })
      取按钮(面板.宿主, "document-voice-entry").click()
      await 歇两拍()
      const 底层 = 面板.voice()
      expect(底层 !== undefined).toBe(true)
      底层!.enterPhase("recording")
      底层!.final("你好")
      取按钮(面板.宿主, "document-voice-mic").click()
      await 歇两拍()
      底层!.enterPhase("idle")
      await 等微任务()

      expect(请求们).toHaveLength(1)
      expect("glossary" in 请求们[0]!).toBe(场景.发送)
      if (场景.发送) expect(请求们[0]?.glossary).toEqual(["张三", "湖州市公安局"])
      面板.卸载()
      await 歇两拍()
    }
  })

  test("[FR-026] 单人口述段落排版流程不写本地存储、不发网络请求", async () => {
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
      throw new Error("段落排版流程不应发起网络请求")
    }) as unknown as typeof fetch

    try {
      const 段落 = 建假段落接口()
      const 校对: ProofreadApi = {
        async proofread() {
          return { kind: "ok", text: "校对稿", corrected: true }
        },
      }
      const env = 建真环境({
        proofreadApi: 校对,
        currentModel: () => 测试模型,
        structureApi: 段落.api,
      })
      设语音草稿文本(路径, "原识别")
      const { 宿主 } = 挂面板(env)
      await 展开面板(宿主, env)
      await 触发口述自然收尾(宿主, env)
      段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
      await 等微任务()

      expect(取语音框(宿主).value).toBe("校对\n稿")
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

describe("[FR-004][FR-030] 既有 030 槽位/状态条保留", () => {
  test("[FR-004][FR-030] 展开面板保留既有全部槽位、字号按钮、预览条/校对条互斥与占用提示", async () => {
    await 准备中文()
    设语音草稿文本(路径, "保留草稿")
    设语音草稿校对(路径, "corrected")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)

    for (const 名 of [
      "document-voice-panel",
      "document-voice-mode-select",
      "document-voice-text",
      "document-voice-actions",
      "document-voice-mic",
      "document-voice-clear",
      "document-voice-insert",
    ]) {
      expect(有槽(宿主, 名), `缺少 ${名}`).toBe(true)
    }
    expect(宿主.querySelector("[data-action='voice-font-smaller']") !== null).toBe(true)
    expect(宿主.querySelector("[data-action='voice-font-larger']") !== null).toBe(true)
    expect(取语音框(宿主).value).toBe("保留草稿")

    // 非录音 + corrected ⇒ 校对条显示，预览条隐藏。
    expect(有槽(宿主, "voice-proofread-strip")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)

    // 被其他入口占用 ⇒ 操作栏内出现既有 voice-capture-busy 且话筒禁用。
    expect(env.coordinator.tryAcquire("other-owner")).toBe(true)
    await 歇两拍()
    expect(有槽(宿主, "voice-capture-busy")).toBe(true)
    expect(取按钮(宿主, "document-voice-mic").disabled).toBe(true)
    env.coordinator.release("other-owner")
    await 歇两拍()
    expect(有槽(宿主, "voice-capture-busy")).toBe(false)

    // 录音阶段 ⇒ 预览条占槽、校对条让位；模式选择仍在面板内（禁用）。
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    env.voice()!.enterPhase("recording")
    env.voice()!.preview("稳定句", "波动句")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
    expect(有槽(宿主, "document-voice-mode-select")).toBe(true)
    expect(取模式按钮(宿主, "dictation").disabled).toBe(true)
  })
})

describe("[FR-026] 无存储/网络副作用", () => {
  test("[FR-026] 模式选择、草稿保护与只读交互全程不写本地存储、不发网络请求", async () => {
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
      throw new Error("模式面板不应发起网络请求")
    }) as unknown as typeof fetch

    try {
      const env = 建真环境()
      const { 宿主 } = 挂面板(env)
      await 展开面板(宿主, env)
      点(取模式按钮(宿主, "dialogue"))
      await 歇两拍()
      点(取模式按钮(宿主, "interrogation"))
      await 歇两拍()
      设语音草稿文本(路径, "保护草稿")
      await 歇两拍()
      点(取模式按钮(宿主, "dictation"))
      await 歇两拍()
      expect(取槽(宿主, "document-voice-mode-hint").textContent).toBe(
        中文词典["voice.document.modeSwitchBlocked"],
      )
      取按钮(宿主, "document-voice-clear").click()
      await 歇两拍()

      expect(fetchCalls).toBe(0)
      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话.写.mock.calls).toEqual([])
      expect(会话.删.mock.calls).toEqual([])
      expect(会话.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检：确认包装确实接在真实 Storage 上（避免假绿）。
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

describe("[FR-021][FR-022][FR-024][FR-026] T017 长时/生命周期/隐私与降级集成（面板）", () => {
  test("[FR-021][FR-024][FR-026] DocumentVoice 自建控制器透传 diarizationApi：双人自然收尾与插入全流程，无存储/IndexedDB/额外网络，仅插入写正文", async () => {
    await 准备中文()
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话存储 = 挂存储探针(sessionStorage)
    const idb = 挂IndexedDB探针()
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("双人完整流程不应发起额外网络请求")
    }) as unknown as typeof fetch

    try {
      设语音模式(路径, "dialogue")
      const 分离calls: string[] = []
      const 分离接口: DiarizationApi = {
        async session(sessionId) {
          分离calls.push(sessionId)
          return { kind: "ok", sessionId, segments: 对话两段 }
        },
      }
      const 校对请求: ProofreadRequest[] = []
      const 校对接口: ProofreadApi = {
        async proofread(input) {
          校对请求.push(input)
          return { kind: "ok", text: `校：${input.text}`, corrected: true }
        },
      }
      const 插入记录: string[] = []
      const 面板 = 挂自建面板({
        diarizationApi: 分离接口,
        proofreadApi: 校对接口,
        currentModel: () => 测试模型,
        applyInsert: (text) => {
          插入记录.push(text)
          return true
        },
      })

      取按钮(面板.宿主, "document-voice-entry").click()
      await 歇两拍()
      const 底层 = 面板.voice()
      expect(底层 !== undefined).toBe(true)
      const 会话ID = 底层!.deps.diarizationSessionId?.()
      expect(typeof 会话ID).toBe("string")
      expect((会话ID ?? "").trim().length).toBeGreaterThan(0)
      底层!.enterPhase("recording")
      await 歇两拍()
      expect(底层!.deps.diarizationSessionId?.()).toBe(会话ID!)
      底层!.final("实时转写")
      await 歇两拍()

      // 录音中：只追加实时文本；不查询分离、不校对、不写存储/IndexedDB/网络、不写正文。
      expect(分离calls).toEqual([])
      expect(校对请求).toEqual([])
      expect(插入记录).toEqual([])
      expect(取语音草稿(路径)?.text).toBe("实时转写")

      取按钮(面板.宿主, "document-voice-mic").click()
      await 歇两拍()
      底层!.enterPhase("idle")
      await 等到(() => 取语音会话(路径)?.rawStatus === "ready")

      expect(分离calls).toEqual([会话ID!])
      expect(校对请求).toHaveLength(2)
      for (const 请求 of 校对请求) {
        const 键 = Object.keys(请求).sort()
        expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
      }
      const 会话 = 取语音会话(路径)!
      expect(会话.mode).toBe("dialogue")
      expect(会话.speakers.map((人) => 人.label)).toEqual(["说话人1", "说话人2"])
      expect(会话.turns.map((轮) => 轮.speakerId)).toEqual(["s1", "s2"])
      expect(会话.turns.map((轮) => 轮.correctedText)).toEqual(["校：甲话", "校：乙话"])
      expect(取语音段落状态(路径)).toBe(undefined)
      expect(会话.recordStatus).toBe(undefined)
      expect(有槽(面板.宿主, "document-voice-raw-view")).toBe(true)

      // 就绪后仍未插入：不写正文、不触碰存储/IndexedDB、无额外网络。
      expect(插入记录).toEqual([])
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(会话存储.删.mock.calls).toEqual([])
      expect(会话存储.清.mock.calls).toEqual([])
      expect(idb.调用).toEqual([])
      expect(fetchCalls).toBe(0)
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 只有用户点插入，才进入正文写入。
      const 插原始 = 取按钮(面板.宿主, "document-voice-insert-raw")
      expect(插原始.disabled).toBe(false)
      插原始.click()
      await 歇两拍()

      expect(插入记录).toHaveLength(1)
      expect(插入记录[0]).toContain("校：甲话")
      expect(插入记录[0]).toContain("校：乙话")
      expect(取语音草稿(路径)).toBe(undefined)
      expect(取语音会话(路径)).toBe(undefined)
      expect(取语音模式(路径)).toBe("dictation")
      expect(本地.写.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(idb.调用).toEqual([])
      expect(fetchCalls).toBe(0)

      // 探针自检，避免假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话存储.写.mock.calls.length).toBe(1)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针自检
      ;(globalThis.indexedDB as unknown as { open: (name: string) => unknown }).open("probe")
      expect(idb.调用).toEqual(["open:probe"])
      await globalThis.fetch("/probe").catch(() => {})
      expect(fetchCalls).toBe(1)
    } finally {
      idb.还原()
      本地.还原()
      会话存储.还原()
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })

  test("[FR-021][FR-024][FR-025] 分屏切换/栏隐藏/切文档/卸载均取消在途分离，迟到回包不写回新状态", async () => {
    await 准备中文()
    const 动作们 = ["split", "hide", "path", "unmount"] as const
    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const 初始路径 = `/p/031-t017-${动作}-a.md`
      const 目标路径 = `/p/031-t017-${动作}-b.md`
      const 分离 = 建可控面板分离接口()
      const 校对请求: ProofreadRequest[] = []
      const 校对接口: ProofreadApi = {
        async proofread(input) {
          校对请求.push(input)
          return { kind: "ok", text: input.text, corrected: false }
        },
      }
      const [路径信号, 设路径] = createSignal(初始路径)
      const [分屏, 设分屏] = createSignal(false)
      const [隐藏, 设隐藏] = createSignal(false)
      设语音模式(初始路径, "dialogue")
      const 面板 = 挂自建面板({
        path: () => 路径信号(),
        diarizationApi: 分离.api,
        proofreadApi: 校对接口,
        currentModel: () => 测试模型,
        split: () => 分屏(),
        paneVisible: () => !隐藏(),
      })

      取按钮(面板.宿主, "document-voice-entry").click()
      await 歇两拍()
      const 底层 = 面板.voice()
      expect(底层 !== undefined, 动作).toBe(true)
      底层!.enterPhase("recording")
      await 歇两拍()
      底层!.final("保留文本")
      await 歇两拍()
      取按钮(面板.宿主, "document-voice-mic").click()
      await 歇两拍()
      底层!.enterPhase("idle")
      await 等到(() => 取语音会话(初始路径)?.rawStatus === "separating")
      expect(分离.calls, 动作).toHaveLength(1)

      if (动作 === "split") 设分屏(true)
      else if (动作 === "hide") 设隐藏(true)
      else if (动作 === "path") 设路径(目标路径)
      else 面板.卸载()

      await 等到(() => 取语音会话(初始路径)?.rawStatus === "failed")
      const 收口 = 取语音会话(初始路径)!
      expect(收口.rawError, 动作).toBe(面板会话取消提示)
      expect(收口.segments, 动作).toEqual([])
      expect(收口.speakers, 动作).toEqual([])
      expect(收口.turns, 动作).toEqual([])
      expect(收口.silences, 动作).toEqual([])
      expect(取语音草稿(初始路径)?.text, 动作).toBe("保留文本")
      expect(取语音会话(目标路径), 动作).toBe(undefined)

      分离.resolve(0, { kind: "ok", sessionId: 分离.calls[0], segments: 对话两段 })
      await 等微任务()

      expect(校对请求, 动作).toEqual([])
      expect(取语音会话(初始路径), 动作).toEqual(收口)
      expect(取语音草稿(初始路径)?.text, 动作).toBe("保留文本")
      expect(取语音会话(目标路径), 动作).toBe(undefined)
      if (动作 === "path") expect(取语音模式(目标路径), 动作).toBe("dictation")
      if (动作 !== "unmount") 面板.卸载()
    }
  })

  test("[FR-003][FR-021][FR-023][FR-029] 双人录音只读守卫与模式切换草稿保护集成：人工输入不覆盖实时转写、模式不丢草稿；单人口述仍可编辑", async () => {
    await 准备中文()
    设语音模式(路径, "dialogue")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)

    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    env.voice()!.enterPhase("recording")
    await 歇两拍()
    env.voice()!.final("实时转写")
    await 歇两拍()

    const 框 = 取语音框(宿主)
    expect(框.readOnly).toBe(true)
    框.value = "人工篡改"
    框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("实时转写")

    // 录音中绕过 disabled 切模式：拒绝且不丢实时转写、不改模式。
    点(取模式按钮(宿主, "dictation"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    expect(取模式按钮(宿主, "dictation").disabled).toBe(true)

    // 停止后解除只读；实时文本与会话保留。
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    env.voice()!.enterPhase("idle")
    await 等微任务()
    expect(取语音框(宿主).readOnly).toBe(false)
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    expect(取语音模式(路径)).toBe("dialogue")

    // 有未插入草稿（文本+会话）时切换被拒，会话/文本不变并显示提示。
    点(取模式按钮(宿主, "dictation"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    expect(取语音会话(路径)?.mode).toBe("dialogue")
    expect(取槽(宿主, "document-voice-mode-hint").textContent).toBe(
      中文词典["voice.document.modeSwitchBlocked"],
    )

    // 清空后可切回单人口述；单人口述录音中仍可编辑（030 行为不回归）。
    取按钮(宿主, "document-voice-clear").click()
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dictation")
    取按钮(宿主, "document-voice-mic").click()
    await 歇两拍()
    env.voice()!.enterPhase("recording")
    await 歇两拍()
    const 口述框 = 取语音框(宿主)
    expect(口述框.readOnly).toBe(false)
    env.voice()!.final("口述")
    await 歇两拍()
    口述框.value = "口述人工改"
    口述框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("口述人工改")
    env.controller.cancelRecording()
    await 歇两拍()
  })

  test("[FR-003][FR-021] 已有多模式会话+文本草稿时面板切换模式被拒：会话/文本均保留，清空后才可切换", async () => {
    await 准备中文()
    设语音模式(路径, "interrogation")
    设语音会话(路径, 面板会话夹具)
    设语音草稿文本(路径, "实时转写")
    const env = 建真环境()
    const { 宿主 } = 挂面板(env)
    await 展开面板(宿主, env)

    expect(取语音草稿(路径)?.text).toBe("实时转写")
    点(取模式按钮(宿主, "dictation"))
    await 歇两拍()

    expect(取语音模式(路径)).toBe("interrogation")
    expect(取语音按钮模式(宿主, "interrogation")).toBe("true")
    expect(取语音会话(路径)).toEqual(面板会话夹具)
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    expect(取槽(宿主, "document-voice-mode-hint").textContent).toBe(
      中文词典["voice.document.modeSwitchBlocked"],
    )
    expect(有槽(宿主, "document-voice-raw-view")).toBe(true)

    取按钮(宿主, "document-voice-clear").click()
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(宿主.querySelector("[data-slot='document-voice-mode-hint']") === null).toBe(true)
  })
})

function 取语音按钮模式(宿主: HTMLElement, 模式: VoiceMode): string | null {
  return 取模式按钮(宿主, 模式).getAttribute("aria-pressed")
}

/* -------------------------------------------------------------------------- */
/* T019 · 双人对话原始层与说话人修正（面板）                                    */
/* -------------------------------------------------------------------------- */

const 面板对话段: VoiceSegmentRecord[] = [
  { id: "seg-1", startMs: 0, endMs: 1000, text: "甲话", embedding: [1, 0, 0, 0] },
  { id: "seg-2", startMs: 1000, endMs: 2000, text: "甲续", embedding: [1, 0, 0, 0] },
  { id: "seg-3", startMs: 2000, endMs: 3000, text: "乙话", embedding: [0, 1, 0, 0] },
  { id: "seg-4", startMs: 15000, endMs: 16000, text: "乙续" },
]

describe("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-023][FR-024] T019 双人对话面板流程", () => {
  test("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-023][FR-024] 双人对话面板：模式选中/录音只读与模式锁/停止后原始层 2 人无映射无整理/未插入切换被拒/原始插入", async () => {
    await 准备中文()
    设语音模式(路径, "dialogue")
    const 分离calls: string[] = []
    const 分离接口: DiarizationApi = {
      async session(sessionId) {
        分离calls.push(sessionId)
        return { kind: "ok", sessionId, segments: 面板对话段 }
      },
    }
    const 校对请求: ProofreadRequest[] = []
    const 校对接口: ProofreadApi = {
      async proofread(input) {
        校对请求.push(input)
        return { kind: "ok", text: `校：${input.text}`, corrected: true }
      },
    }
    const 段落请求: ParagraphRequest[] = []
    const 记录请求: RecordRequest[] = []
    const 结构接口: StructureApi = {
      async paragraph(input) {
        段落请求.push(input)
        return { kind: "failed" }
      },
      async record(input) {
        记录请求.push(input)
        return { kind: "failed" }
      },
    }
    const 插入记录: string[] = []
    const 面板 = 挂自建面板({
      diarizationApi: 分离接口,
      proofreadApi: 校对接口,
      structureApi: 结构接口,
      currentModel: () => 测试模型,
      applyInsert: (text) => {
        插入记录.push(text)
        return true
      },
    })

    取按钮(面板.宿主, "document-voice-entry").click()
    await 歇两拍()
    expect(取模式按钮(面板.宿主, "dialogue").getAttribute("aria-pressed")).toBe("true")
    const 底层 = 面板.voice()
    expect(底层 !== undefined).toBe(true)
    const 会话ID = 底层!.deps.diarizationSessionId?.()
    expect(typeof 会话ID).toBe("string")
    expect((会话ID ?? "").trim().length).toBeGreaterThan(0)
    底层!.enterPhase("recording")
    await 歇两拍()
    底层!.final("甲话")
    底层!.final("乙话")
    await 歇两拍()

    // 录音中：只读展示、人工输入不覆盖实时转写、模式选择禁用且绕过点击不改模式/草稿。
    const 框 = 取语音框(面板.宿主)
    expect(框.readOnly).toBe(true)
    expect(框.value).toBe("甲话乙话")
    框.value = "人工篡改"
    框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("甲话乙话")
    expect(取模式按钮(面板.宿主, "dictation").disabled).toBe(true)
    点(取模式按钮(面板.宿主, "dictation"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音草稿(路径)?.text).toBe("甲话乙话")

    // 停止并自然收尾：原始层 2 人 + 沉默 + 低置信；无角色映射/整理层/整理请求。
    取按钮(面板.宿主, "document-voice-mic").click()
    await 歇两拍()
    底层!.enterPhase("idle")
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready")
    await 歇两拍()

    expect(分离calls).toEqual([会话ID!])
    expect(校对请求.map((请求) => 请求.text)).toEqual(["甲话甲续", "乙话", "乙续"])
    expect(段落请求).toEqual([])
    expect(记录请求).toEqual([])
    const 会话 = 取语音会话(路径)!
    expect(会话.mode).toBe("dialogue")
    expect(会话.speakers.map((人) => 人.label)).toEqual(["说话人1", "说话人2"])
    expect(会话.roleMappingConfirmed).toBe(undefined)
    expect(会话.recordStatus).toBe(undefined)
    expect(会话.silences).toEqual([{ startMs: 3000, endMs: 15000 }])
    expect(
      会话.turns.map((轮) => [
        轮.speakerId,
        轮.startMs,
        轮.endMs,
        轮.correctedText,
        轮.confidence,
      ]),
    ).toEqual([
      ["s1", 0, 2000, "校：甲话甲续", "high"],
      ["s2", 2000, 3000, "校：乙话", "high"],
      ["s2", 15000, 16000, "校：乙续", "low"],
    ])
    expect(有槽(面板.宿主, "document-voice-raw-view")).toBe(true)
    expect(有槽(面板.宿主, "document-voice-record-view")).toBe(false)
    expect(有槽(面板.宿主, "document-voice-view-switch")).toBe(false)
    expect(有槽(面板.宿主, "document-voice-role-mapping")).toBe(false)
    expect(有槽(面板.宿主, "document-voice-record-status")).toBe(false)
    expect(面板.宿主.querySelectorAll("[data-slot='voice-turn']").length).toBe(3)
    expect(有槽(面板.宿主, "voice-turn-low-confidence")).toBe(true)
    expect(取按钮(面板.宿主, "document-voice-insert-raw").disabled).toBe(false)
    expect(取按钮(面板.宿主, "document-voice-insert-record").disabled).toBe(true)
    expect(取语音框(面板.宿主).readOnly).toBe(false)

    // 有未插入会话/文本时切模式被拒；保留模式、会话与文本。
    点(取模式按钮(面板.宿主, "dictation"))
    await 歇两拍()
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音会话(路径)?.mode).toBe("dialogue")
    expect(取语音草稿(路径)?.text).toBe("甲话乙话")
    expect(取槽(面板.宿主, "document-voice-mode-hint").textContent).toBe(
      中文词典["voice.document.modeSwitchBlocked"],
    )

    // 原始插入出口：写入最新标签/时间/校对文本，随后清草稿/会话并归位单人口述。
    取按钮(面板.宿主, "document-voice-insert-raw").click()
    await 歇两拍()
    expect(插入记录).toEqual([
      "[00:00–00:02] 说话人1：校：甲话甲续\n[00:02–00:03] 说话人2：校：乙话\n[00:15–00:16] 说话人2：校：乙续",
    ])
    expect(记录请求).toEqual([])
    expect(段落请求).toEqual([])
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
  })
})
