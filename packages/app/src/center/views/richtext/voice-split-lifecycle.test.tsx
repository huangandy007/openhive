import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome, ProofreadRequest } from "@/voice/proofread-api"
import type { VoiceRuntimeDeps } from "@/voice/support"
import { CenterSplit } from "../../center-split"
import { PaneVisibilityContext } from "../../pane-visibility"
import { CenterTabsProvider, useCenterTabs } from "../../tab-context"
import { createViewRegistry } from "../../view-registry"
import { 创建RichtextView } from "../richtext-view"
import { 清空草稿 } from "./draft-store"
import { 取语音草稿, 清空全部语音草稿 } from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"

/**
 * 030 FR-016 · 中栏分屏变化与栏隐藏时的文档语音生命周期（Critical 1）。
 *
 * 真实 `CenterTabsProvider` + `CenterSplit` + 真实 `RichtextView` + 真实 `draft-store` +
 * 真实 `DocumentVoice` 控制器；浏览器能力（getUserMedia / WebSocket / AudioContext /
 * AudioWorkletNode）全部用可观测替身。钉住：
 * - 栏 0 录音中分屏（split false→true）⇒ 取消录音、关 WS、释放 owner、收起面板、保留草稿；
 * - 栏 1 录音中收起右栏（split true→false，节点仍在但 display:none）⇒ 同样取消，不得隐藏录音；
 * - 分屏变化时在途校对（checking）⇒ 取消回 idle、旧回包不落库、草稿保留。
 *
 * 不靠几何（happy-dom 无 CSS 引擎）：这里只认 owner/WS/面板/草稿这些可观察结果。
 */

const 路径0 = "卷宗/甲.md"
const 路径1 = "卷宗/乙.md"
const 文本表: Record<string, string> = {
  [路径0]: "甲正文",
  [路径1]: "乙正文",
}

/** 与 `controller.test.ts` 同形的最小假件：只实现 controller 会调用的口。 */
class 假轨道 {
  stopCalls = 0
  stop() {
    this.stopCalls++
  }
  addEventListener() {}
  removeEventListener() {}
}

class 假WebSocket {
  readyState = 0
  sent: Array<string | ArrayBuffer> = []
  bufferedAmount = 0
  closeCalls = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null

  send(data: string | ArrayBuffer) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls++
    this.readyState = 3
  }

  开启() {
    this.readyState = 1
    this.onopen?.()
  }

  下行(事件: unknown) {
    this.onmessage?.({ data: JSON.stringify(事件) })
  }
}

class 假AudioContext {
  destination = {}
  state = "running"
  audioWorklet = { addModule: async (_url: string) => {} }

  createMediaStreamSource(_stream: MediaStream) {
    return { connect(_node: unknown) {}, disconnect() {} }
  }

  async close() {}
}

class 假WorkletNode {
  port = { onmessage: null as ((event: { data: unknown }) => void) | null }
  connect(_destination: unknown) {}
  disconnect() {}
}

const 全局 = globalThis as unknown as { AudioWorkletNode?: unknown }
let 原Worklet节点: PropertyDescriptor | undefined

beforeEach(() => {
  原Worklet节点 = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode")
  // 捕获到的异步音频帧本用例不需要；只让 `startCapture` 走通并进入真实 recording 相位。
  Object.defineProperty(globalThis, "AudioWorkletNode", { value: 假WorkletNode, configurable: true })
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  if (原Worklet节点 === undefined) delete 全局.AudioWorkletNode
  else Object.defineProperty(globalThis, "AudioWorkletNode", 原Worklet节点)
})

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

const 挂过的: Array<() => void> = []

/** 轮询等待条件成立（异步 loader / 微任务用；避免写死 sleep）。 */
async function 等到(条件: () => boolean, 超时毫秒 = 2000) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface 假运行时结果 {
  runtime: VoiceRuntimeDeps
  sockets: 假WebSocket[]
  gumCalls: () => number
}

/** 到 recording 的运行时：getUserMedia 立即成功；WS 创建后下一微任务自动 open。 */
function 建运行时(): 假运行时结果 {
  const sockets: 假WebSocket[] = []
  let gum = 0
  const runtime: VoiceRuntimeDeps = {
    getUserMedia: async () => {
      gum++
      return { getTracks: () => [new 假轨道()] } as unknown as MediaStream
    },
    createWebSocket: () => {
      const socket = new 假WebSocket()
      sockets.push(socket)
      queueMicrotask(() => socket.开启())
      return socket as unknown as WebSocket
    },
    createAudioContext: () => new 假AudioContext() as unknown as AudioContext,
  }
  return { runtime, sockets, gumCalls: () => gum }
}

interface 挂分屏选项 {
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
}

const 栏 = (宿主: HTMLElement, pane: 0 | 1) =>
  宿主.querySelector<HTMLElement>(`[data-slot='center-pane'][data-pane='${pane}']`)

function 挂分屏(
  协调器: ReturnType<typeof createVoiceCaptureCoordinator>,
  runtime: VoiceRuntimeDeps,
  选项: 挂分屏选项 = {},
) {
  const registry = createViewRegistry()
  const View = 创建RichtextView({
    available: () => true,
    coordinator: 协调器,
    runtime,
    proofreadApi: 选项.proofreadApi ?? { async proofread() { return { kind: "failed" } } },
    currentModel: 选项.currentModel ?? (() => undefined),
  })
  registry.register({ extensions: [".md"], load: async () => View })

  let center!: ReturnType<typeof useCenterTabs>
  function 探针() {
    center = useCenterTabs()
    return null
  }
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale="zh">
          <DialogProvider>
            <CenterTabsProvider initialModule="project">
              <探针 />
              <CenterSplit
                registry={registry}
                load={async (path) => ({ type: "text", content: 文本表[path] ?? "" })}
                save={async (_path, content) => ({ ok: true, base: content })}
              />
            </CenterTabsProvider>
          </DialogProvider>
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
  return { 宿主, center: () => center }
}

/** 在左栏（pane 0）打开文档并进入编辑态，等语音入口出现。 */
async function 打开并编辑(宿主: HTMLElement, center: () => ReturnType<typeof useCenterTabs>, 路径: string) {
  center().open({ module: "project", title: 路径.split("/").pop() ?? 路径, path: 路径 }, 0)
  await 等到(() => 栏(宿主, 0)?.querySelector("[data-action='edit']") !== null)
  const 编辑 = 栏(宿主, 0)!.querySelector<HTMLButtonElement>("[data-action='edit']")
  expect(编辑 !== null).toBe(true)
  编辑!.click()
  await 等到(() => 栏(宿主, 0)?.querySelector("[data-slot='document-voice-entry']") !== null)
}

/** 开始录音并等到 WS 已 open、进入 recording 相位（预览条出现）。 */
async function 开始录音(宿主: HTMLElement, pane: 0 | 1, 运行时: 假运行时结果) {
  const 入口 = 栏(宿主, pane)!.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
  expect(入口 !== null).toBe(true)
  入口!.click()
  await 等到(() => 运行时.sockets.length >= 1 && 运行时.sockets[运行时.sockets.length - 1].readyState === 1)
  await 等到(() => 栏(宿主, pane)?.querySelector("[data-slot='voice-preview-strip']") !== null)
  return 运行时.sockets[运行时.sockets.length - 1]
}

describe("[FR-016] 分屏变化与栏隐藏取消文档语音", () => {
  test("栏 0 录音中分屏：取消录音、关 WS、释放 owner、收起面板、保留草稿", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 运行时 = 建运行时()
    const { 宿主, center } = 挂分屏(协调器, 运行时.runtime)
    await 打开并编辑(宿主, center, 路径0)

    const ws = await 开始录音(宿主, 0, 运行时)
    ws.下行({ type: "final", text: "草稿保留" })
    await 等到(() => 取语音草稿(路径0)?.text === "草稿保留")
    expect(协调器.activeOwner()?.startsWith(`document:${路径0}#`)).toBe(true)

    // 分屏：栏 0 没卸载、也没隐藏，但 FR-016 明确把「分屏变化」列为必须取消的时机。
    center().splitPane("左右")
    await 等到(() => 协调器.activeOwner() === undefined)
    await 等到(() => 栏(宿主, 0)?.querySelector("[data-slot='document-voice-panel']") === null)

    expect(ws.closeCalls).toBeGreaterThanOrEqual(1)
    expect(ws.readyState).toBe(3)
    expect(宿主.querySelectorAll("[data-slot='voice-preview-strip']").length).toBe(0)
    expect(取语音草稿(路径0)).toEqual({ text: "草稿保留", proofread: { status: "idle" } })
    const 入口 = 栏(宿主, 0)?.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
    expect(入口 !== null).toBe(true)
    expect(入口!.textContent).toBe("语音草稿待插入 · 4 字")
  })

  test("栏 1 录音中收起右栏（隐藏）：取消隐藏录音、关 WS、释放 owner、保留草稿", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 运行时 = 建运行时()
    const { 宿主, center } = 挂分屏(协调器, 运行时.runtime)
    await 打开并编辑(宿主, center, 路径0)

    center().splitPane("左右")
    await 等到(() => 栏(宿主, 1) !== null)
    center().open({ module: "project", title: "乙.md", path: 路径1 }, 1)
    await 等到(() => 栏(宿主, 1)?.querySelector("[data-action='edit']") !== null)
    const 编辑 = 栏(宿主, 1)!.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑!.click()
    await 等到(() => 栏(宿主, 1)?.querySelector("[data-slot='document-voice-entry']") !== null)

    const ws = await 开始录音(宿主, 1, 运行时)
    ws.下行({ type: "final", text: "右栏草稿" })
    await 等到(() => 取语音草稿(路径1)?.text === "右栏草稿")
    expect(协调器.activeOwner()?.startsWith(`document:${路径1}#`)).toBe(true)

    // 收起右栏：节点不摘，只是 display:none；隐藏中的录音必须被取消。
    center().unsplitPane()
    await 等到(() => 协调器.activeOwner() === undefined)
    await 等到(() => 栏(宿主, 1)?.querySelector("[data-slot='document-voice-panel']") === null)

    expect(栏(宿主, 1)!.style.display).toBe("none")
    expect(ws.closeCalls).toBeGreaterThanOrEqual(1)
    expect(ws.readyState).toBe(3)
    expect(宿主.querySelectorAll("[data-slot='voice-preview-strip']").length).toBe(0)
    expect(取语音草稿(路径1)).toEqual({ text: "右栏草稿", proofread: { status: "idle" } })
    const 入口 = 栏(宿主, 1)?.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
    expect(入口 !== null).toBe(true)
    expect(入口!.textContent).toBe("语音草稿待插入 · 4 字")
  })

  test("栏被隐藏（paneVisible=false）但未分屏：同样取消录音/关 WS/释放 owner/收起面板/保留草稿", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 运行时 = 建运行时()
    const [可见, 设可见] = createSignal(true)
    const View = 创建RichtextView({
      available: () => true,
      coordinator: 协调器,
      runtime: 运行时.runtime,
      proofreadApi: { async proofread() { return { kind: "failed" } } },
      currentModel: () => undefined,
    })
    const 宿主 = document.createElement("div")
    document.body.appendChild(宿主)
    let 已卸 = false
    const 停 = render(
      () => (
        <PlatformProvider value={假平台}>
          <LanguageProvider locale="zh">
            <DialogProvider>
              <PaneVisibilityContext.Provider
                value={{ pane: () => 1, split: () => false, visible: 可见 }}
              >
                <View
                  path={路径1}
                  load={async () => ({ type: "text", content: 文本表[路径1] ?? "" })}
                  save={async (_path, content) => ({ ok: true, base: content })}
                />
              </PaneVisibilityContext.Provider>
            </DialogProvider>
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
    await 等到(() => 宿主.querySelector("[data-action='edit']") !== null)
    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑!.click()
    await 等到(() => 宿主.querySelector("[data-slot='document-voice-entry']") !== null)

    // split() 全程为 false；仅 visible() true→false。
    const 入口 = 宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
    expect(入口 !== null).toBe(true)
    入口!.click()
    await 等到(() => 运行时.sockets.length >= 1 && 运行时.sockets[运行时.sockets.length - 1].readyState === 1)
    await 等到(() => 宿主.querySelector("[data-slot='voice-preview-strip']") !== null)
    const ws = 运行时.sockets[运行时.sockets.length - 1]
    ws.下行({ type: "final", text: "隐藏前草稿" })
    await 等到(() => 取语音草稿(路径1)?.text === "隐藏前草稿")
    expect(协调器.activeOwner()?.startsWith(`document:${路径1}#`)).toBe(true)

    设可见(false)
    await 等到(() => 协调器.activeOwner() === undefined)
    await 等到(() => 宿主.querySelector("[data-slot='document-voice-panel']") === null)

    expect(ws.closeCalls).toBeGreaterThanOrEqual(1)
    expect(ws.readyState).toBe(3)
    expect(宿主.querySelectorAll("[data-slot='voice-preview-strip']").length).toBe(0)
    expect(取语音草稿(路径1)).toEqual({ text: "隐藏前草稿", proofread: { status: "idle" } })
  })

  test("分屏时在途校对（checking）：取消回 idle，旧回包不落库，草稿保留", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 运行时 = 建运行时()
    const 请求们: ProofreadRequest[] = []
    const 待决: Array<(结果: ProofreadOutcome) => void> = []
    const proofreadApi: ProofreadApi = {
      proofread(input) {
        请求们.push(input)
        return new Promise<ProofreadOutcome>((resolve) => {
          待决.push(resolve)
        })
      },
    }
    const { 宿主, center } = 挂分屏(协调器, 运行时.runtime, {
      proofreadApi,
      currentModel: () => ({ providerID: "p", modelID: "m" }),
    })
    await 打开并编辑(宿主, center, 路径0)

    const ws = await 开始录音(宿主, 0, 运行时)
    ws.下行({ type: "final", text: "原稿" })
    await 等到(() => 取语音草稿(路径0)?.text === "原稿")

    // 停止录音：真实控制器发 input_done → 假 WS 回 session.closed → 自然收尾触发校对。
    const 话筒 = 栏(宿主, 0)!.querySelector<HTMLButtonElement>("[data-slot='document-voice-mic']")
    expect(话筒 !== null).toBe(true)
    话筒!.click()
    ws.下行({ type: "session.closed", reason: "done" })
    await 等到(() => 请求们.length === 1)
    expect(取语音草稿(路径0)?.proofread.status).toBe("checking")

    // 分屏变化 ⇒ 取消在途校对（checking→idle）、旧回包作废、草稿保留。
    center().splitPane("左右")
    await 等到(() => 取语音草稿(路径0)?.proofread.status === "idle")
    await 等到(() => 协调器.activeOwner() === undefined)
    expect(ws.closeCalls).toBeGreaterThanOrEqual(1)
    expect(宿主.querySelectorAll("[data-slot='voice-preview-strip']").length).toBe(0)
    expect(宿主.querySelectorAll("[data-slot='document-voice-panel']").length).toBe(0)

    待决[0]({ kind: "ok", text: "旧回包校对稿", corrected: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(取语音草稿(路径0)).toEqual({ text: "原稿", proofread: { status: "idle" } })
  })
})
