import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import { createSignal, Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 英文词典 } from "@/i18n/en"
import { dict as 中文词典 } from "@/i18n/zh"
import { setCurrentProject } from "@/project/current-project"
import { ToastRegion } from "@/utils/toast"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { GlossaryApi, GlossaryResult, GlossarySnapshot } from "@/voice/glossary-api"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { VoicePhase, VoiceProofreadStatus, VoiceState } from "@/voice/types"
import type { 文档语音控制器 } from "./voice-draft-controller"
import {
  取语音草稿,
  清空全部语音草稿,
  清空语音草稿,
  设语音草稿校对,
  设语音草稿文本,
  语音草稿字数,
} from "./voice-draft-store"
import {
  语音框默认字号,
  语音框默认高度,
  语音框最大字号,
  语音框最小字号,
  语音框最小高度,
  重置语音面板偏好仅测试,
  设语音框高度,
  语音框字号,
  语音框高度,
} from "./voice-panel-prefs"
import { DocumentVoice, type DocumentVoiceProps } from "./voice-panel"

/**
 * 文档语音面板 UI（030 T009 / T012 / T014 / 契约 §6 / FR-003、FR-004、FR-008、FR-015、FR-019、FR-022）。
 *
 * 用假 `文档语音控制器` + 真实草稿 store 驱动组件；不碰真实麦克风 / 网络 / 校对。
 * 组件依赖 `useLanguage()`，无 provider 会当场抛，所以统一套 Platform + Language 两层；
 * 「不存在」一律断布尔或 `querySelector === null`（`LEARNINGS #013-12`）。
 *
 * 插入统一走控制器 `insert()`（T014 起为接口必备方法，T009 的 `onInsert` 回落已移除）；
 * 失败提示另有一条走**真实控制器 + 真 ToastRegion**，钉 `language.t` 翻译与 `showToast` 落点。
 */

const 路径 = "docs/note.md"

/** 挂过的卸载函数，`afterEach` 里统一收（`LEARNINGS #005-03`：先 dispose、再摘节点）。 */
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
  setCurrentProject(undefined)
})

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

/** 渲染进 body，统一套 Platform + Language 两层 provider（可选挂真 toast 区域）；`locale` 默认 zh。 */
function 挂到(内容: () => JSX.Element, locale: Locale = "zh", 带提示 = false) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale={locale}>
          <DialogProvider>
            <>
              {带提示 ? <ToastRegion v2={false} /> : null}
              {内容()}
            </>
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
  return { 宿主, 卸载 }
}

interface 假控制器调用 {
  toggleRecording: number
  cancelRecording: number
  userEditedText: string[]
  setComposing: boolean[]
  composing: boolean
  clear: number
  cancelForLifecycle: number
  dispose: number
  insert: number
}

interface 假控制器 {
  controller: 文档语音控制器
  calls: 假控制器调用
  setPhase(phase: VoicePhase): void
  setElapsed(ms: number): void
  setPreview(stable: string, volatile: string): void
  setBlocked(blocked: boolean): void
  setPendingFinal(pending: boolean): void
}

function 建假控制器(选项: { 插入结果?: boolean } = {}): 假控制器 {
  const [状态, 写状态] = createSignal<VoiceState>({ phase: "idle" })
  const [耗时, 写耗时] = createSignal(0)
  const [预览, 写预览] = createSignal({ stable: "", volatile: "" })
  const [占用, 写占用] = createSignal(false)
  const [组合中, 写组合中] = createSignal(false)
  const [待定稿, 写待定稿] = createSignal(false)
  const calls: 假控制器调用 = {
    toggleRecording: 0,
    cancelRecording: 0,
    userEditedText: [],
    setComposing: [],
    composing: false,
    clear: 0,
    cancelForLifecycle: 0,
    dispose: 0,
    insert: 0,
  }
  const 插入结果 = 选项.插入结果 ?? true

  const 忙碌 = (phase: VoicePhase) =>
    phase === "requesting_permission" ||
    phase === "connecting" ||
    phase === "recording" ||
    phase === "finalizing"

  const controller: 文档语音控制器 = {
    state: () => 状态(),
    elapsedMs: () => 耗时(),
    preview: () => 预览(),
    blocked: () => 占用(),
    toggleRecording() {
      calls.toggleRecording++
      const phase = 状态().phase
      if (phase === "idle" || phase === "error") 写状态({ phase: "recording" })
      else if (phase === "recording") 写状态({ phase: "finalizing" })
      return { ok: true }
    },
    cancelRecording() {
      calls.cancelRecording++
      写状态({ phase: "idle" })
      写预览({ stable: "", volatile: "" })
    },
    userEditedText(text) {
      calls.userEditedText.push(text)
      设语音草稿文本(路径, text)
    },
    setComposing(composing) {
      calls.setComposing.push(composing)
      calls.composing = composing
      写组合中(composing)
    },
    composing: () => 组合中(),
    canInsert: () => {
      if (忙碌(状态().phase)) return false
      if ((取语音草稿(路径)?.text ?? "") === "") return false
      if (组合中()) return false
      if (待定稿()) return false
      return true
    },
    clear() {
      calls.clear++
      清空语音草稿(路径)
    },
    insert() {
      calls.insert++
      if (插入结果) 清空语音草稿(路径)
      return 插入结果
    },
    insertLayer: () => ({ ok: false, reason: "测试替身" }),
    // 031 新增方法的最小替身（T010 只扩展接口；面板模式 UI 在 T011 测）。
    mode: () => "dictation",
    setMode: () => ({ ok: true, mode: "dictation" }),
    transcriptReadOnly: () => false,
    sessionId: () => undefined,
    session: () => undefined,
    paragraphState: () => undefined,
    beginSessionTask: () => undefined,
    isSessionTaskCurrent: () => false,
    commitSession: () => false,
    // 031 T014 新增方法的最小替身（会话视图/角色映射/说话人修正在 voice031-session-view 测）。
    applyRoleMapping: () => ({ ok: false, reason: "测试替身" }),
    renameSpeaker: () => ({ ok: false, reason: "测试替身" }),
    mergeSpeakers: () => ({ ok: false, reason: "测试替身" }),
    splitSpeaker: () => ({ ok: false, reason: "测试替身" }),
    editTurn: () => ({ ok: false, reason: "测试替身" }),
    editRecordBlock: () => ({ ok: false, reason: "测试替身" }),
    addRecordNote: () => ({ ok: false, reason: "测试替身" }),
    generateRecord: () => ({ ok: false, reason: "测试替身" }),
    highlightedTurnId: () => undefined,
    highlightTurn: () => false,
    cancelForLifecycle() {
      calls.cancelForLifecycle++
      写状态({ phase: "idle" })
    },
    dispose() {
      calls.dispose++
      写状态({ phase: "idle" })
    },
  }

  return {
    controller,
    calls,
    setPhase: (phase) => 写状态({ phase }),
    setElapsed: 写耗时,
    setPreview: (stable, volatile) => 写预览({ stable, volatile }),
    setBlocked: 写占用,
    setPendingFinal: 写待定稿,
  }
}

function 准备草稿(文本: string, 状态: VoiceProofreadStatus = "idle") {
  设语音草稿文本(路径, 文本)
  if (状态 !== "idle") 设语音草稿校对(路径, 状态)
}

interface 挂面板选项 {
  覆盖?: Partial<DocumentVoiceProps>
  假?: 假控制器
  locale?: Locale
  带提示?: boolean
}

function 挂面板(选项: 挂面板选项 = {}) {
  const 假 = 选项.假 ?? 建假控制器()
  const props: DocumentVoiceProps = {
    path: 路径,
    controller: 假.controller,
    ...选项.覆盖,
  }
  const { 宿主, 卸载 } = 挂到(() => <DocumentVoice {...props} />, 选项.locale ?? "zh", 选项.带提示 === true)
  return { 宿主, 假, 卸载 }
}

const 槽 = (宿主: HTMLElement, 名: string) => 宿主.querySelector<HTMLElement>(`[data-slot='${名}']`)
/** 「某处有 / 没有」一律断布尔（`LEARNINGS #013-12`）。 */
const 有槽 = (宿主: HTMLElement, 名: string) => 槽(宿主, 名) !== null

function 取槽(宿主: HTMLElement, 名: string): HTMLElement {
  expect(有槽(宿主, 名)).toBe(true)
  const 元素 = 槽(宿主, 名)
  if (元素 === null) throw new Error(`缺少 [data-slot='${名}']`)
  return 元素
}

function 取动作(宿主: HTMLElement, 动作: string): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>(`[data-action='${动作}']`)
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error(`缺少 [data-action='${动作}']`)
  return 钮
}

function 取按钮(宿主: HTMLElement, 名: string): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>(`[data-slot='${名}']`)
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error(`缺少 button[data-slot='${名}']`)
  return 钮
}

/** 取语音文本框（`<textarea>`），先断存在再返回。 */
function 取语音框(宿主: HTMLElement): HTMLTextAreaElement {
  const 框 = 宿主.querySelector<HTMLTextAreaElement>("[data-slot='document-voice-text']")
  expect(框 !== null).toBe(true)
  if (框 === null) throw new Error("缺少 textarea[data-slot='document-voice-text']")
  return 框
}

/** 让 Solid 的渲染队列跑完（同 `voice-preview-strip.test.tsx` 的等法）。 */
const 歇两拍 = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

/** 轮询等待条件成立（计时器用例用；避免写死 sleep 时长）。 */
async function 等到(条件: () => boolean, 超时毫秒 = 1000) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function 准备中文() {
  await loadLocaleDict("zh")
}

type 假观察条目 = {
  target: Element
  contentRect: { height: number }
  borderBoxSize: ReadonlyArray<{ blockSize: number }>
}
type 假观察回调 = (entries: 假观察条目[], observer: unknown) => void

/**
 * 假 `ResizeObserver`：happy-dom 的真实 ResizeObserver 不触发回调（`#006-19`），
 * 拖动高度写回只能由测试显式触发观察回调来观测。
 */
class 假ResizeObserver {
  static 实例们: 假ResizeObserver[] = []
  observed: Element[] = []
  observeCount = 0
  disconnectCount = 0
  private 回调: 假观察回调

  constructor(回调: 假观察回调) {
    this.回调 = 回调
    假ResizeObserver.实例们.push(this)
  }

  observe(target: Element) {
    this.observeCount++
    this.observed.push(target)
  }

  unobserve() {}

  disconnect() {
    this.disconnectCount++
  }

  触发(height: number) {
    const target = this.observed[this.observed.length - 1]
    if (!target) throw new Error("假 ResizeObserver 尚未 observe 目标")
    this.回调(
      [{ target, contentRect: { height }, borderBoxSize: [{ blockSize: height }] }],
      this,
    )
  }
}

describe("[FR-003] 入口文案与点击行为", () => {
  test("[FR-003] 无草稿：入口显示「🎤 语音输入」，点击展开面板并开始录音", async () => {
    await 准备中文()
    const { 宿主, 假 } = 挂面板()

    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    const 入口 = 取按钮(宿主, "document-voice-entry")
    expect(入口.textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
    expect(入口.textContent?.includes("语音输入")).toBe(true)
    expect(入口.getAttribute("aria-label")?.includes(中文词典["voice.button.label"])).toBe(true)
    expect(假.calls.toggleRecording).toBe(0)

    入口.click()
    await 歇两拍()

    expect(假.calls.toggleRecording).toBe(1)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(有槽(宿主, "document-voice-entry")).toBe(false)
  })

  test("[FR-003] 有草稿：入口显示「语音草稿待插入 · N 字」（Unicode 码点），点击只展开不自动录音", async () => {
    await 准备中文()
    准备草稿("你好😀")
    const { 宿主, 假 } = 挂面板()

    const 入口 = 取按钮(宿主, "document-voice-entry")
    const 期望 = 中文词典["voice.document.pending"].replace("{{n}}", String(语音草稿字数("你好😀")))
    expect(入口.textContent).toBe(期望)
    expect(入口.textContent).toBe("语音草稿待插入 · 3 字")

    入口.click()
    await 歇两拍()

    expect(假.calls.toggleRecording).toBe(0)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    // 文本框是 textarea，value 才是草稿文本。
    expect(取语音框(宿主).value).toBe("你好😀")
  })

  test("[FR-003] 被占用：入口禁用 + 可见提示，title / aria-describedby 指向提示，点击不触发", async () => {
    await 准备中文()
    const { 宿主, 假 } = 挂面板()
    假.setBlocked(true)
    await 歇两拍()

    const 入口 = 取按钮(宿主, "document-voice-entry")
    const 提示 = 取槽(宿主, "voice-capture-busy")
    expect(入口.disabled).toBe(true)
    expect(提示.textContent).toBe("另一处正在语音输入")
    expect(入口.getAttribute("title")).toBe("另一处正在语音输入")
    const 指向 = 入口.getAttribute("aria-describedby")
    expect(指向 !== null).toBe(true)
    expect(指向 === 提示.id).toBe(true)

    // 即便用程序化事件绕过 disabled，也不得触发录音。
    入口.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 歇两拍()
    expect(假.calls.toggleRecording).toBe(0)
    expect(有槽(宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-003] 未注入控制器：按 path 创建真实控制器获取唯一 ownerId，卸载时释放采集权", async () => {
    const 协调器: VoiceCaptureCoordinator = createVoiceCaptureCoordinator()
    let 捕获依赖: VoiceControllerDeps | undefined
    let 底层切换 = 0
    const 底层: VoiceController = {
      toggle: () => {
        底层切换++
      },
      cancel: () => {},
      dispose: () => {},
      state: () => ({ phase: "idle" }),
      elapsedMs: () => 0,
      droppedFrames: () => 0,
    }
    const { 宿主, 卸载 } = 挂到(
      () => (
        <DocumentVoice
          path={路径}
          coordinator={协调器}
          createVoiceController={(deps) => {
            捕获依赖 = deps
            return 底层
          }}
          proofreadApi={{ async proofread() { return { kind: "failed" } } }}
          currentModel={() => undefined}
        />
      ),
      "en",
    )

    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    expect(捕获依赖 !== undefined).toBe(true)
    expect(typeof 捕获依赖?.onFinal).toBe("function")
    expect(typeof 捕获依赖?.onPreview).toBe("function")
    expect(typeof 捕获依赖?.onStateChange).toBe("function")
    expect(底层切换).toBe(1)
    const 持有者 = 协调器.activeOwner()
    expect(持有者 !== undefined).toBe(true)
    expect(/^document:docs\/note\.md#\d+$/.test(持有者 ?? "")).toBe(true)

    卸载()
    await 歇两拍()
    expect(协调器.activeOwner()).toBe(undefined)
  })
})

describe("[FR-004] 面板结构、原生按钮与状态互斥", () => {
  test("[FR-004] 展开面板：文本框/操作栏齐全，操作按钮全是原生 button 且 mousedown 阻止默认", async () => {
    await 准备中文()
    准备草稿("草稿")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(有槽(宿主, "document-voice-text")).toBe(true)
    expect(有槽(宿主, "document-voice-actions")).toBe(true)
    const 钮们: HTMLButtonElement[] = [
      取按钮(宿主, "document-voice-mic"),
      取动作(宿主, "voice-font-smaller"),
      取动作(宿主, "voice-font-larger"),
      取按钮(宿主, "document-voice-clear"),
      取按钮(宿主, "document-voice-insert"),
    ]
    for (const 钮 of 钮们) {
      expect(钮.tagName).toBe("BUTTON")
      expect(钮.type).toBe("button")
      expect(钮.tabIndex >= 0).toBe(true)
      const 按下 = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
      钮.dispatchEvent(按下)
      expect(按下.defaultPrevented).toBe(true)
    }
  })

  test("[FR-004] 预览条与校对状态条互斥：recording 只显示预览条，其余按校对态显示，idle 都不显示", async () => {
    await 准备中文()
    准备草稿("已经定稿", "corrected")
    const { 宿主, 假 } = 挂面板()
    假.setPreview("稳定句", "波动句")
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    // 非录音 + 校对态：只显示校对条。
    expect(有槽(宿主, "voice-proofread-strip")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)

    // 进入 recording：只显示预览条，校对条让位。
    假.setElapsed(65_000)
    假.setPhase("recording")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
    expect(取槽(宿主, "voice-preview-stable").textContent).toBe("稳定句")
    expect(取槽(宿主, "voice-preview-volatile").textContent).toBe("波动句")
    expect(取槽(宿主, "voice-preview-timer").textContent).toBe("01:05")

    // 预览条取消按钮回调到 controller.cancelRecording。
    const 取消 = 宿主.querySelector<HTMLButtonElement>("button[aria-label='取消语音输入']")
    expect(取消 !== null).toBe(true)
    取消?.click()
    expect(假.calls.cancelRecording).toBe(1)

    // 回到 idle 且校对态归 idle：两条都消失。
    假.setPhase("idle")
    设语音草稿校对(路径, "idle")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
  })

  test("[FR-004] 校对 checking 与 recording/finalizing 互斥，校对条 aria-live 且 h-10", async () => {
    await 准备中文()
    准备草稿("校对中", "checking")
    const { 宿主, 假 } = 挂面板()
    假.setPreview("旧稳定", "旧波动")
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    // idle + checking ⇒ 只显示校对条，且带播报与 40px 槽位类。
    expect(有槽(宿主, "voice-proofread-strip")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)
    const 校对条 = 取槽(宿主, "voice-proofread-strip")
    expect(校对条.getAttribute("aria-live")).toBe("polite")
    expect(校对条.className.split(/\s+/).includes("h-10")).toBe(true)
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(
      中文词典["voice.document.proofreadChecking"],
    )

    // finalizing ⇒ 预览条占槽，校对条让位。
    假.setPhase("finalizing")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)

    // recording ⇒ 仍只显示预览条。
    假.setPhase("recording")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)

    // 回到 idle ⇒ 校对条归位（等待 Solid 渲染拍，见 T011 自然收尾晚一拍）。
    假.setPhase("idle")
    await 歇两拍()
    expect(有槽(宿主, "voice-proofread-strip")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(
      中文词典["voice.document.proofreadChecking"],
    )
  })

  test("[FR-004] 操作栏同一行：flex-nowrap + overflow-x-auto，按钮不折行", async () => {
    await 准备中文()
    准备草稿("操作栏")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 操作栏 = 取槽(宿主, "document-voice-actions")
    const 类 = 操作栏.className.split(/\s+/)
    expect(类.includes("flex")).toBe(true)
    expect(类.includes("flex-nowrap")).toBe(true)
    expect(类.includes("overflow-x-auto")).toBe(true)
    expect(类.includes("flex-wrap")).toBe(false)

    for (const 名 of ["document-voice-mic", "document-voice-clear", "document-voice-insert"]) {
      const 钮类们 = 取按钮(宿主, 名).className.split(/\s+/)
      expect(钮类们.includes("shrink-0")).toBe(true)
      expect(钮类们.includes("whitespace-nowrap")).toBe(true)
    }
    for (const 动作 of ["voice-font-smaller", "voice-font-larger"]) {
      const 钮类们 = 取动作(宿主, 动作).className.split(/\s+/)
      expect(钮类们.includes("shrink-0")).toBe(true)
      expect(钮类们.includes("whitespace-nowrap")).toBe(true)
    }
  })

  test("[FR-004] 话筒按钮：阶段文案、aria-pressed 仅 recording 为 true、finalizing 禁用", async () => {
    await 准备中文()
    准备草稿("草稿")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 话筒 = () => 取按钮(宿主, "document-voice-mic")
    expect(话筒().textContent).toBe("开始录音")
    expect(话筒().getAttribute("aria-pressed")).toBe("false")
    expect(话筒().disabled).toBe(false)

    for (const 相位 of ["requesting_permission", "connecting"] as const) {
      假.setPhase(相位)
      await 歇两拍()
      expect(话筒().textContent).toBe("开始录音")
      expect(话筒().getAttribute("aria-pressed")).toBe("false")
    }

    假.setPhase("recording")
    await 歇两拍()
    expect(话筒().textContent).toBe("停止录音")
    expect(话筒().getAttribute("aria-pressed")).toBe("true")
    expect(话筒().disabled).toBe(false)

    话筒().click()
    expect(假.calls.toggleRecording).toBe(1)

    假.setPhase("finalizing")
    await 歇两拍()
    expect(话筒().textContent).toBe("正在完成…")
    expect(话筒().getAttribute("aria-pressed")).toBe("false")
    expect(话筒().disabled).toBe(true)
    // 程序化事件绕过 disabled 也不得触发 toggle（handler guard 生效）。
    const 切前 = 假.calls.toggleRecording
    话筒().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 歇两拍()
    expect(假.calls.toggleRecording).toBe(切前)
  })

  test("[FR-004] 面板内被占用：话筒禁用 + 可见提示 + title / aria-describedby 指向提示", async () => {
    await 准备中文()
    准备草稿("草稿")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    假.setBlocked(true)
    await 歇两拍()

    const 话筒 = 取按钮(宿主, "document-voice-mic")
    const 提示 = 取槽(宿主, "voice-capture-busy")
    expect(话筒.disabled).toBe(true)
    expect(提示.textContent).toBe("另一处正在语音输入")
    const 提示类 = 提示.className.split(/\s+/)
    expect(提示类.includes("shrink-0")).toBe(true)
    expect(提示类.includes("whitespace-nowrap")).toBe(true)
    expect(话筒.getAttribute("title")).toBe("另一处正在语音输入")
    const 指向 = 话筒.getAttribute("aria-describedby")
    expect(指向 !== null).toBe(true)
    expect(指向 === 提示.id).toBe(true)

    话筒.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 歇两拍()
    expect(假.calls.toggleRecording).toBe(0)
  })

  test("[FR-004] 文本框：placeholder / value / class，input 与输入法组合事件接到 controller", async () => {
    await 准备中文()
    准备草稿("初稿")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 框 = 取语音框(宿主)
    expect(框.tagName).toBe("TEXTAREA")
    expect(框.placeholder).toBe(中文词典["voice.document.placeholder"])
    expect(框.value).toBe("初稿")
    const 类 = 框.className.split(/\s+/)
    for (const 名 of ["resize-y", "min-h-16", "max-h-[50vh]"]) {
      expect(类.includes(名)).toBe(true)
    }

    框.value = "人工改过"
    框.dispatchEvent(new Event("input", { bubbles: true }))
    框.dispatchEvent(new Event("compositionstart", { bubbles: true }))
    框.dispatchEvent(new Event("compositionend", { bubbles: true }))
    await 歇两拍()

    expect(假.calls.userEditedText).toEqual(["人工改过"])
    expect(假.calls.setComposing).toEqual([true, false])
    expect(框.value).toBe("人工改过")
  })

  test("[FR-006] compositionend 先把提交文本同步进草稿再结束组合（不基于旧中间态 flush）", async () => {
    await 准备中文()
    准备草稿("ni")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 顺序: string[] = []
    const 原编辑 = 假.controller.userEditedText
    const 原组合 = 假.controller.setComposing
    假.controller.userEditedText = (text) => {
      顺序.push(`edit:${text}`)
      原编辑(text)
    }
    假.controller.setComposing = (composing) => {
      顺序.push(`compose:${composing}`)
      原组合(composing)
    }

    const 框 = 取语音框(宿主)
    框.dispatchEvent(new Event("compositionstart", { bubbles: true }))
    框.value = "你"
    框.dispatchEvent(new Event("compositionend", { bubbles: true }))
    await 歇两拍()

    expect(顺序).toEqual(["compose:true", "edit:你", "compose:false"])
    expect(取语音草稿(路径)?.text).toBe("你")
  })

  test("[FR-004] 清空按钮调用 controller.clear 且面板保持展开", async () => {
    await 准备中文()
    准备草稿("要清掉的")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    取按钮(宿主, "document-voice-clear").click()
    await 歇两拍()

    expect(假.calls.clear).toBe(1)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(取语音框(宿主).value).toBe("")
    // 清空后空文本 + idle：插入必须禁用（空文本守卫不可只靠录音阶段）。
    expect(取按钮(宿主, "document-voice-insert").disabled).toBe(true)
  })

  test("[FR-004] 插入按钮禁用规则：空文本与采集忙碌阶段（授权/连接/录音/定稿）禁用；有文本且 checking/corrected/skipped/failed/unavailable 可用", async () => {
    await 准备中文()
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 插入 = () => 取按钮(宿主, "document-voice-insert")
    // 无草稿点击入口会让假控制器进入 recording；先显式回 idle，单独钉「空文本 + idle」。
    假.setPhase("idle")
    await 歇两拍()
    expect(假.controller.state().phase).toBe("idle")
    expect(插入().disabled).toBe(true)

    // 空文本 + recording 也禁用（两条都覆盖）。
    假.setPhase("recording")
    await 歇两拍()
    expect(插入().disabled).toBe(true)

    假.setPhase("idle")
    设语音草稿文本(路径, "有内容")
    await 歇两拍()
    expect(插入().disabled).toBe(false)

    const 忙碌阶段 = ["requesting_permission", "connecting", "recording", "finalizing"] as const
    for (const 相位 of 忙碌阶段) {
      假.setPhase(相位)
      await 歇两拍()
      expect(插入().disabled, `插入应在 ${相位} 禁用`).toBe(true)
      // 即便程序化事件绕过 disabled，也不得调用 insert 或收起面板/清草稿。
      const 插入前 = 假.calls.insert
      插入().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await 歇两拍()
      expect(假.calls.insert).toBe(插入前)
      expect(有槽(宿主, "document-voice-panel")).toBe(true)
      expect(取语音草稿(路径)?.text).toBe("有内容")
      // 文本 / 清空在采集忙碌阶段仍可用。
      expect(取语音框(宿主).disabled).toBe(false)
      expect(取按钮(宿主, "document-voice-clear").disabled).toBe(false)
    }

    假.setPhase("idle")
    设语音草稿校对(路径, "checking")
    await 歇两拍()
    expect(插入().disabled).toBe(false)

    // 其余校对状态（corrected/skipped/failed/unavailable）也允许插入。
    for (const 状态 of ["corrected", "skipped", "failed", "unavailable"] as const) {
      设语音草稿校对(路径, 状态)
      await 歇两拍()
      expect(插入().disabled).toBe(false)
    }
    expect(取语音框(宿主).disabled).toBe(false)
    expect(取按钮(宿主, "document-voice-clear").disabled).toBe(false)
  })

  test("[FR-015] 输入法组合中或待定稿未冲刷：插入按钮禁用，程序化点击也不调用 insert、不丢草稿", async () => {
    await 准备中文()
    准备草稿("已识别")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 插入 = () => 取按钮(宿主, "document-voice-insert")
    const 框 = 取语音框(宿主)
    expect(插入().disabled).toBe(false)

    // compositionstart ⇒ composing=true ⇒ 禁用；即使绕过 disabled 也不得 insert。
    框.dispatchEvent(new Event("compositionstart", { bubbles: true }))
    await 歇两拍()
    expect(假.controller.composing()).toBe(true)
    expect(插入().disabled).toBe(true)
    插入().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 歇两拍()
    expect(假.calls.insert).toBe(0)
    expect(取语音草稿(路径)?.text).toBe("已识别")
    expect(有槽(宿主, "document-voice-panel")).toBe(true)

    // compositionend 但仍有待定稿 ⇒ 仍禁用。
    假.setPendingFinal(true)
    框.dispatchEvent(new Event("compositionend", { bubbles: true }))
    await 歇两拍()
    expect(假.controller.composing()).toBe(false)
    expect(插入().disabled).toBe(true)
    插入().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 歇两拍()
    expect(假.calls.insert).toBe(0)

    // 待定稿冲刷完 ⇒ 恢复可用，点击才走 controller.insert()。
    假.setPendingFinal(false)
    await 歇两拍()
    expect(插入().disabled).toBe(false)
    插入().click()
    await 歇两拍()
    expect(假.calls.insert).toBe(1)
  })

  test("[FR-015] 插入统一走 controller.insert()：成功清草稿并收起面板，入口回无草稿文案", async () => {
    await 准备中文()
    准备草稿("走控制器")
    const 假 = 建假控制器({ 插入结果: true })
    const { 宿主 } = 挂面板({ 假 })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    取按钮(宿主, "document-voice-insert").click()
    await 歇两拍()

    expect(假.calls.insert).toBe(1)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(有槽(宿主, "document-voice-panel")).toBe(false)
    expect(有槽(宿主, "document-voice-entry")).toBe(true)
    expect(取按钮(宿主, "document-voice-entry").textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
  })

  test("[FR-015] controller.insert() 返回 false：保留草稿与面板", async () => {
    await 准备中文()
    准备草稿("插不进去")
    const 假 = 建假控制器({ 插入结果: false })
    const { 宿主 } = 挂面板({ 假 })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    取按钮(宿主, "document-voice-insert").click()
    await 歇两拍()

    expect(假.calls.insert).toBe(1)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(取语音框(宿主).value).toBe("插不进去")
    expect(取语音草稿(路径)?.text).toBe("插不进去")
  })

  test("[FR-015][FR-019] 真实控制器插入失败：经 language.t + showToast 显示提示，保留草稿与面板", async () => {
    await 准备中文()
    准备草稿("真实失败")
    const 底层: VoiceController = {
      toggle: () => {},
      cancel: () => {},
      dispose: () => {},
      state: () => ({ phase: "idle" }),
      elapsedMs: () => 0,
      droppedFrames: () => 0,
    }
    const { 宿主 } = 挂面板({
      带提示: true,
      覆盖: {
        controller: undefined,
        createVoiceController: () => 底层,
        coordinator: createVoiceCaptureCoordinator(),
        proofreadApi: { async proofread() { return { kind: "failed" } } },
        currentModel: () => undefined,
        applyInsert: () => false,
      },
    })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    取按钮(宿主, "document-voice-insert").click()
    await 等到(() => (document.body.textContent ?? "").includes(中文词典["voice.error.insertFailed"]))

    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(取语音框(宿主).value).toBe("真实失败")
    expect(取语音草稿(路径)?.text).toBe("真实失败")
    expect(取按钮(宿主, "document-voice-insert").disabled).toBe(false)
  })

  test("[FR-004] recording/finalizing 期间按 100ms 驱动 elapsedMs，离开阶段与卸载时清理间隔计时器", async () => {
    await 准备中文()
    准备草稿("计时")
    const 原set = globalThis.setInterval
    const 原clear = globalThis.clearInterval
    const 我们建的 = new Set<unknown>()
    let 建数 = 0
    let 清数 = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试替身，仅计数 100ms 间隔
    globalThis.setInterval = ((handler: TimerHandler, timeout?: number) => {
      const id = 原set(handler, timeout)
      if (timeout === 100) {
        建数++
        我们建的.add(id)
      }
      return id
    }) as unknown as typeof setInterval
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试替身，配合上面的计数
    globalThis.clearInterval = ((id: number | undefined) => {
      if (我们建的.has(id)) 清数++
      return 原clear(id)
    }) as unknown as typeof clearInterval

    try {
      const { 宿主, 假, 卸载 } = 挂面板()
      取按钮(宿主, "document-voice-entry").click()
      await 歇两拍()
      expect(建数).toBe(0) // idle：不建计时器

      假.setPhase("recording")
      await 歇两拍()
      expect(建数).toBe(1)
      expect(取槽(宿主, "voice-preview-timer").textContent).toBe("00:00")

      假.setElapsed(1500)
      await 等到(() => 取槽(宿主, "voice-preview-timer").textContent === "00:01")

      假.setPhase("finalizing")
      await 歇两拍()
      expect(建数).toBe(1) // recording → finalizing 不重建
      expect(清数).toBe(0)

      假.setPhase("idle")
      await 歇两拍()
      expect(清数).toBe(1)

      假.setPhase("recording")
      await 歇两拍()
      expect(建数).toBe(2)

      卸载()
      await 歇两拍()
      expect(清数).toBe(建数)
    } finally {
      globalThis.setInterval = 原set
      globalThis.clearInterval = 原clear
    }
  })
})

describe("[FR-008] 高度与字号", () => {
  test("[FR-008] 文本框 height/font-size style 跟偏好走，class 含 resize-y min-h-16 max-h-[50vh]", async () => {
    await 准备中文()
    准备草稿("样式")
    const 目标高 = Math.min(160, Math.max(64, Math.floor(window.innerHeight * 0.5)))
    设语音框高度(目标高)
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 框 = 取语音框(宿主)
    expect(框.style.height).toBe(`${目标高}px`)
    expect(框.style.fontSize || 框.style.getPropertyValue("font-size")).toBe(`${语音框默认字号}px`)
    const 类 = 框.className.split(/\s+/)
    for (const 名 of ["resize-y", "min-h-16", "max-h-[50vh]"]) {
      expect(类.includes(名)).toBe(true)
    }

    设语音框高度(语音框最小高度)
    await 歇两拍()
    expect(框.style.height).toBe("64px")
  })

  test("[FR-008] A-/A+ 每次步进 2px，到 12/24 边界禁用；文案与 aria-label 固定", async () => {
    await 准备中文()
    准备草稿("字号")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 缩小 = () => 取动作(宿主, "voice-font-smaller")
    const 放大 = () => 取动作(宿主, "voice-font-larger")
    const 框 = 取语音框(宿主)
    const 当前字号 = () => 框.style.fontSize || 框.style.getPropertyValue("font-size")

    expect(缩小().textContent).toBe("A-")
    expect(放大().textContent).toBe("A+")
    expect(缩小().getAttribute("aria-label")).toBe(中文词典["voice.document.fontSmaller"])
    expect(放大().getAttribute("aria-label")).toBe(中文词典["voice.document.fontLarger"])
    expect(当前字号()).toBe(`${语音框默认字号}px`)
    expect(缩小().disabled).toBe(false)
    expect(放大().disabled).toBe(false)

    缩小().click()
    await 歇两拍()
    expect(语音框字号()).toBe(语音框最小字号)
    expect(当前字号()).toBe(`${语音框最小字号}px`)
    expect(缩小().disabled).toBe(true)
    expect(放大().disabled).toBe(false)

    // 从 12 一路放大到 24（6 次 × 2px）。
    for (let 次 = 0; 次 < 6; 次++) {
      放大().click()
      await 歇两拍()
    }
    expect(语音框字号()).toBe(语音框最大字号)
    expect(当前字号()).toBe(`${语音框最大字号}px`)
    expect(放大().disabled).toBe(true)
    expect(缩小().disabled).toBe(false)

    // 边界上再触发（disabled 的按钮不响应 click）也停住。
    放大().click()
    await 歇两拍()
    expect(语音框字号()).toBe(语音框最大字号)
  })

  test("[FR-008] 视口缩小 50vh 钳低实测高度不覆盖偏好；真实用户高度变化仍写回", async () => {
    await 准备中文()
    const 原视口高 = window.innerHeight
    const 原RO = globalThis.ResizeObserver
    假ResizeObserver.实例们 = []
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试替身；happy-dom 的真实 ResizeObserver 不触发回调
    globalThis.ResizeObserver = 假ResizeObserver as unknown as typeof ResizeObserver
    try {
      // 先在 800px 视口下把偏好设到 300（上限 400）。
      window.innerHeight = 800
      设语音框高度(300)
      expect(语音框高度()).toBe(300)

      准备草稿("视口钳制")
      const { 宿主, 卸载 } = 挂面板()
      取按钮(宿主, "document-voice-entry").click()
      await 歇两拍()
      const 观察器 = 假ResizeObserver.实例们[0]

      // 视口缩到 400px ⇒ 50vh 上限 200；CSS max-h 把实际高度钳到 200。
      window.innerHeight = 400
      观察器.触发(200)
      await 歇两拍()
      // 视口引起的钳制不得写回偏好：偏好仍是 300，重挂后仍用 300。
      expect(语音框高度()).toBe(300)
      expect(取语音框(宿主).style.height).toBe("300px")

      // 用户真实拖动到 180（低于当前视口上限，不是被钳出来的）⇒ 正常写回。
      观察器.触发(180)
      await 歇两拍()
      expect(语音框高度()).toBe(180)
      expect(取语音框(宿主).style.height).toBe("180px")

      // 视口恢复：偏好 180 保持，不再被视口事件覆盖。
      window.innerHeight = 800
      观察器.触发(180)
      await 歇两拍()
      expect(语音框高度()).toBe(180)

      卸载()
      await 歇两拍()
    } finally {
      window.innerHeight = 原视口高
      globalThis.ResizeObserver = 原RO
    }
  })

  test("[FR-008] 拖动高度经 ResizeObserver 写回偏好：忽略零/同值，重挂保留，收起/卸载断开观察器", async () => {
    await 准备中文()
    const 上限 = Math.max(语音框最小高度, Math.floor(window.innerHeight * 0.5))
    // 守卫：本机 happy-dom 视口下 180 应落在高度范围内，下面的写回断言才成立。
    expect(上限).toBeGreaterThanOrEqual(180)
    const 原RO = globalThis.ResizeObserver
    假ResizeObserver.实例们 = []
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试替身；happy-dom 的真实 ResizeObserver 不触发回调
    globalThis.ResizeObserver = 假ResizeObserver as unknown as typeof ResizeObserver

    try {
      准备草稿("拖动高度")
      const 第一 = 挂面板()
      取按钮(第一.宿主, "document-voice-entry").click()
      await 歇两拍()

      const 框 = 取语音框(第一.宿主)
      expect(假ResizeObserver.实例们.length).toBe(1)
      const 观察器1 = 假ResizeObserver.实例们[0]
      expect(观察器1.observeCount).toBe(1)
      expect(观察器1.observed[0] === 框).toBe(true)
      expect(语音框高度()).toBe(语音框默认高度)

      // 初始 observe / 程序化同值回调不抖动。
      观察器1.触发(语音框默认高度)
      await 歇两拍()
      expect(语音框高度()).toBe(语音框默认高度)
      expect(框.style.height).toBe(`${语音框默认高度}px`)

      // 零高度（隐藏/未布局）忽略。
      观察器1.触发(0)
      await 歇两拍()
      expect(语音框高度()).toBe(语音框默认高度)
      expect(框.style.height).toBe(`${语音框默认高度}px`)

      // 用户拖动到 180：写回偏好信号并反映到 style。
      观察器1.触发(180)
      await 歇两拍()
      expect(语音框高度()).toBe(180)
      expect(框.style.height).toBe("180px")

      // 卸载断开观察器。
      第一.卸载()
      await 歇两拍()
      expect(观察器1.disconnectCount).toBeGreaterThanOrEqual(1)

      // 重挂（模拟切文档后再回来）：不触发观察器也保留偏好高度。
      const 第二 = 挂面板()
      取按钮(第二.宿主, "document-voice-entry").click()
      await 歇两拍()
      const 框2 = 取语音框(第二.宿主)
      expect(框2.style.height).toBe("180px")
      expect(语音框高度()).toBe(180)
      const 观察器2 = 假ResizeObserver.实例们[假ResizeObserver.实例们.length - 1]
      expect(观察器2 !== 观察器1).toBe(true)
      expect(观察器2.observed.includes(框2)).toBe(true)

      // 程序化改高度后，观察器再报同一高度不得改回去/抖动。
      设语音框高度(160)
      await 歇两拍()
      expect(框2.style.height).toBe("160px")
      观察器2.触发(160)
      await 歇两拍()
      expect(语音框高度()).toBe(160)

      // 插入成功收起面板 ⇒ 断开观察器（不把已卸载的 textarea 留在观察列表）。
      取按钮(第二.宿主, "document-voice-insert").click()
      await 歇两拍()
      expect(有槽(第二.宿主, "document-voice-panel")).toBe(false)
      expect(观察器2.disconnectCount).toBeGreaterThanOrEqual(1)

      第二.卸载()
      await 歇两拍()
      expect(观察器2.disconnectCount).toBeGreaterThanOrEqual(1)
    } finally {
      globalThis.ResizeObserver = 原RO
    }
  })
})

describe("[FR-011] 校对状态文案来源与自然收尾归位", () => {
  test("[FR-009] 分段校对进度：checking 带 progress 显示 done/total，终态清掉进度", async () => {
    await 准备中文()
    准备草稿("长文本草稿")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    设语音草稿校对(路径, "checking", { done: 1, total: 3 })
    await 歇两拍()
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("正在校对…（1/3 段）")

    设语音草稿校对(路径, "checking", { done: 2, total: 3 })
    await 歇两拍()
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("正在校对…（2/3 段）")

    设语音草稿校对(路径, "corrected")
    await 歇两拍()
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("已校对")
  })

  test("[FR-011] 校对状态文案取自 i18n 词典：en 用英文占位，不硬编码中文", async () => {
    准备草稿("international", "checking")
    const { 宿主, 卸载 } = 挂面板({ locale: "en" })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 期望: Array<[Exclude<VoiceProofreadStatus, "idle">, keyof typeof 英文词典]> = [
      ["checking", "voice.document.proofreadChecking"],
      ["corrected", "voice.document.proofreadCorrected"],
      ["skipped", "voice.document.proofreadSkipped"],
      ["failed", "voice.proofread.failed"],
      ["unavailable", "voice.document.proofreadUnavailable"],
    ]
    for (const [状态, 键] of 期望) {
      设语音草稿校对(路径, 状态)
      await 歇两拍()
      const 文案 = 取槽(宿主, "voice-proofread-status").textContent
      expect(文案).toBe(英文词典[键])
      expect(文案?.includes("校对")).toBe(false)
    }
    卸载()
  })

  test("[FR-011] 自然收尾后 checking 晚一拍出现也能渲染，录音/定稿时让位预览条", async () => {
    await 准备中文()
    准备草稿("自然收尾", "idle")
    const { 宿主, 假 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    假.setPhase("recording")
    await 歇两拍()
    假.setPhase("finalizing")
    await 歇两拍()
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)

    // 自然收尾：finalizing → idle；核对 checking 可能作为下一拍微任务才落库。
    假.setPhase("idle")
    await Promise.resolve()
    设语音草稿校对(路径, "checking")
    await 歇两拍()
    expect(有槽(宿主, "voice-proofread-strip")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(false)
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(
      中文词典["voice.document.proofreadChecking"],
    )
  })
})

describe("[FR-022] 固定中文文案", () => {
  test("[FR-022] 入口/话筒/清空/插入/占用/占位文案逐字一致", async () => {
    await 准备中文()
    const 空 = 挂面板()
    expect(取按钮(空.宿主, "document-voice-entry").textContent).toBe("🎤 语音输入")
    空.卸载()

    const { 宿主, 假 } = 挂面板()
    假.setBlocked(true)
    await 歇两拍()
    expect(取槽(宿主, "voice-capture-busy").textContent).toBe("另一处正在语音输入")
    假.setBlocked(false)
    准备草稿("待插入文案")
    await 歇两拍()
    expect(取按钮(宿主, "document-voice-entry").textContent).toBe("语音草稿待插入 · 5 字")
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    expect(取槽(宿主, "document-voice-text").getAttribute("placeholder")).toBe("语音识别文字会显示在这里")
    expect(取按钮(宿主, "document-voice-mic").textContent).toBe("开始录音")
    expect(取按钮(宿主, "document-voice-clear").textContent).toBe("清空")
    expect(取按钮(宿主, "document-voice-insert").textContent).toBe("插入")
    expect(取动作(宿主, "voice-font-smaller").textContent).toBe("A-")
    expect(取动作(宿主, "voice-font-larger").textContent).toBe("A+")

    假.setPhase("recording")
    await 歇两拍()
    expect(取按钮(宿主, "document-voice-mic").textContent).toBe("停止录音")

    假.setPhase("finalizing")
    await 歇两拍()
    expect(取按钮(宿主, "document-voice-mic").textContent).toBe("正在完成…")
  })

  test("[FR-022] 校对状态固定中文逐字取自中文词典，idle 不渲染状态条", async () => {
    await 准备中文()
    const 期望: Array<[Exclude<VoiceProofreadStatus, "idle">, keyof typeof 中文词典, string]> = [
      ["checking", "voice.document.proofreadChecking", "正在校对…"],
      ["corrected", "voice.document.proofreadCorrected", "已校对"],
      ["skipped", "voice.document.proofreadSkipped", "校对已跳过"],
      ["failed", "voice.proofread.failed", "校对未完成，已保留原文"],
      ["unavailable", "voice.document.proofreadUnavailable", "未校对：未选择模型，已保留原文"],
    ]
    for (const [状态, 键, 固定] of 期望) {
      expect(中文词典[键]).toBe(固定)
      清空全部语音草稿()
      准备草稿("校对文案", 状态)
      const { 宿主, 卸载 } = 挂面板()
      取按钮(宿主, "document-voice-entry").click()
      await 歇两拍()
      expect(取槽(宿主, "voice-proofread-status").textContent).toBe(中文词典[键])
      expect(取槽(宿主, "voice-proofread-status").textContent).toBe(固定)
      卸载()
    }

    清空全部语音草稿()
    准备草稿("无状态")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
  })
})

describe("[FR-009][FR-012][FR-024] 专有名词入口与弹窗接线", () => {
  const 词表快照 = (projectId: string): GlossarySnapshot => ({
    projectId,
    project: ["循证行动"],
    global: ["证据行动组织"],
    effective: ["循证行动", "证据行动组织"],
    limits: { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 },
    counts: { project: 1, global: 1, effective: 2 },
    canManageProject: true,
    canManageGlobal: false,
  })

  function 建假词表接口(项目快照: GlossarySnapshot = 词表快照("proj-injected")) {
    const 调用 = {
      project: [] as string[],
      saveProject: [] as Array<{ projectId: string; terms: string[] }>,
    }
    const api: GlossaryApi = {
      project(projectId) {
        调用.project.push(projectId)
        return Promise.resolve<GlossaryResult<GlossarySnapshot>>({
          kind: "ok",
          value: { ...项目快照, projectId },
        })
      },
      saveProject(projectId, terms) {
        调用.saveProject.push({ projectId, terms: [...terms] })
        return Promise.resolve<GlossaryResult<GlossarySnapshot>>({
          kind: "ok",
          value: { ...项目快照, projectId },
        })
      },
      global() {
        return Promise.resolve({ kind: "failed" as const })
      },
      saveGlobal() {
        return Promise.resolve({ kind: "failed" as const })
      },
      unusedProject() {
        return Promise.resolve({ kind: "failed" as const })
      },
      unusedGlobal() {
        return Promise.resolve({ kind: "failed" as const })
      },
      cleanup() {
        return Promise.resolve({ kind: "failed" as const })
      },
      restore() {
        return Promise.resolve({ kind: "failed" as const })
      },
    }
    return { api, 调用 }
  }

  const 文档槽 = (名: string) => document.querySelector<HTMLElement>(`[data-slot='${名}']`)
  function 取文档槽(名: string): HTMLElement {
    const 元素 = 文档槽(名)
    expect(元素 !== null).toBe(true)
    if (元素 === null) throw new Error(`缺少 document [data-slot='${名}']`)
    return 元素
  }

  function 取文档文本域(名: string): HTMLTextAreaElement {
    const 元素 = 文档槽(名)
    expect(元素 instanceof HTMLTextAreaElement).toBe(true)
    if (!(元素 instanceof HTMLTextAreaElement)) throw new Error(`缺少 document textarea[data-slot='${名}']`)
    return 元素
  }

  function 取文档按钮(名: string): HTMLButtonElement {
    const 元素 = 文档槽(名)
    expect(元素 instanceof HTMLButtonElement).toBe(true)
    if (!(元素 instanceof HTMLButtonElement)) throw new Error(`缺少 document button[data-slot='${名}']`)
    return 元素
  }

  async function 点开词表(宿主: HTMLElement) {
    const 钮 = 取按钮(宿主, "document-voice-glossary-open")
    钮.click()
    await 等到(() => 文档槽("voice-glossary-dialog") !== null)
  }

  async function 等词表加载完() {
    await 等到(() => {
      const 框 = 文档槽("voice-glossary-project-terms")
      return 框 instanceof HTMLTextAreaElement && 框.value.length > 0
    })
  }

  test("[032][FR-009][FR-024] 展开态操作栏末尾出现专有名词按钮：原生 button、动作钮类、mousedown preventDefault，既有按钮顺序不变", async () => {
    await 准备中文()
    准备草稿("草稿")
    const { 宿主 } = 挂面板()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    const 操作栏 = 取槽(宿主, "document-voice-actions")
    const 控件顺序 = [...操作栏.querySelectorAll<HTMLButtonElement>("button")].map(
      (钮) => 钮.getAttribute("data-slot") ?? 钮.getAttribute("data-action"),
    )
    expect(控件顺序).toEqual([
      "document-voice-mic",
      "voice-font-smaller",
      "voice-font-larger",
      "document-voice-clear",
      "document-voice-insert",
      "document-voice-glossary-open",
    ])

    const 钮 = 取按钮(宿主, "document-voice-glossary-open")
    expect(钮.tagName).toBe("BUTTON")
    expect(钮.type).toBe("button")
    expect(钮.textContent).toBe(中文词典["voice.glossary.open"])
    const 钮类们 = 钮.className.split(/\s+/)
    expect(钮类们.includes("shrink-0")).toBe(true)
    expect(钮类们.includes("whitespace-nowrap")).toBe(true)
    const 按下 = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    钮.dispatchEvent(按下)
    expect(按下.defaultPrevented).toBe(true)

    清空全部语音草稿()
  })

  test("[032][FR-009][FR-012] 点击入口用注入的 glossaryApi 与 projectId 打开弹窗，渲染项目词表与计数（不显示全局只读区块）", async () => {
    await 准备中文()
    setCurrentProject({ id: "proj-current", name: "当前项目" })
    准备草稿("草稿")
    const 词表 = 建假词表接口()
    const { 宿主 } = 挂面板({ 覆盖: { glossaryApi: 词表.api, projectId: "proj-injected" } })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    await 点开词表(宿主)
    await 等词表加载完()

    expect(词表.调用.project).toEqual(["proj-injected"])
    expect(取文档文本域("voice-glossary-project-terms").value).toBe("循证行动")
    expect(文档槽("voice-glossary-global-terms") === null).toBe(true)
    expect(取文档槽("voice-glossary-dialog").textContent?.includes("全局默认表（只读继承）") ?? false).toBe(false)
    const 计数 = 取文档槽("voice-glossary-counts").textContent ?? ""
    expect(计数).toContain("1/1000")
    expect(计数).toContain("1/1000")
    expect(计数).toContain("2/2000")
    expect(有槽(宿主, "document-voice-panel")).toBe(true)

    取文档按钮("voice-glossary-cancel").click()
    await 等到(() => 文档槽("voice-glossary-dialog") === null)
    清空全部语音草稿()
  })

  test("[032][FR-009][FR-012] 未注入 projectId 时默认解析 currentProject()?.id 打开弹窗", async () => {
    await 准备中文()
    setCurrentProject({ id: "proj-current", name: "当前项目" })
    准备草稿("草稿")
    const 词表 = 建假词表接口()
    const { 宿主 } = 挂面板({ 覆盖: { glossaryApi: 词表.api } })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()

    await 点开词表(宿主)
    await 等词表加载完()

    expect(词表.调用.project).toEqual(["proj-current"])
    取文档按钮("voice-glossary-cancel").click()
    await 等到(() => 文档槽("voice-glossary-dialog") === null)
    清空全部语音草稿()
  })

  test("[032][FR-009][FR-024] 无 projectId（缺省或空串）且当前无项目：仍打开弹窗显示定位失败、不调用项目 API", async () => {
    await 准备中文()
    for (const 注入 of [undefined, ""] as const) {
      setCurrentProject(undefined)
      清空全部语音草稿()
      准备草稿("草稿")
      const 词表 = 建假词表接口()
      const 面板 = 挂面板({
        覆盖: { glossaryApi: 词表.api, ...(注入 === undefined ? {} : { projectId: 注入 }) },
      })
      取按钮(面板.宿主, "document-voice-entry").click()
      await 歇两拍()

      await 点开词表(面板.宿主)
      await 等到(() => 文档槽("voice-glossary-error") !== null)

      expect(取文档槽("voice-glossary-error").textContent).toBe(
        中文词典["voice.glossary.projectUnavailable"],
      )
      expect(词表.调用.project).toEqual([])
      expect(词表.调用.saveProject).toEqual([])
      expect(文档槽("voice-glossary-dialog") !== null).toBe(true)

      取文档按钮("voice-glossary-cancel").click()
      await 等到(() => 文档槽("voice-glossary-dialog") === null)
      面板.卸载()
      await 歇两拍()
    }
  })

  test("[032][FR-009][FR-024] 录音/草稿/校对中打开并关闭弹窗：不改变语音状态、不取消录音、不触发校对或额外调用", async () => {
    await 准备中文()
    setCurrentProject(undefined)
    准备草稿("录音草稿", "corrected")
    const 假 = 建假控制器()
    const 词表 = 建假词表接口()
    const { 宿主 } = 挂面板({ 假, 覆盖: { glossaryApi: 词表.api, projectId: "proj-injected" } })
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    假.setPhase("recording")
    假.setPreview("稳定", "波动")
    await 歇两拍()

    const 前 = {
      toggleRecording: 假.calls.toggleRecording,
      cancelRecording: 假.calls.cancelRecording,
      userEditedText: [...假.calls.userEditedText],
      setComposing: [...假.calls.setComposing],
      clear: 假.calls.clear,
      insert: 假.calls.insert,
      cancelForLifecycle: 假.calls.cancelForLifecycle,
      dispose: 假.calls.dispose,
      草稿: 取语音草稿(路径),
      预览: 假.controller.preview(),
    }
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(取按钮(宿主, "document-voice-glossary-open").disabled).toBe(false)

    await 点开词表(宿主)
    await 等词表加载完()

    // 弹窗打开期间语音状态不被影响。
    expect(假.controller.state().phase).toBe("recording")
    expect(假.controller.preview()).toEqual(前.预览)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(取语音草稿(路径)).toEqual(前.草稿)

    取文档按钮("voice-glossary-cancel").click()
    await 等到(() => 文档槽("voice-glossary-dialog") === null)

    expect(假.controller.state().phase).toBe("recording")
    expect(假.controller.preview()).toEqual(前.预览)
    expect(有槽(宿主, "document-voice-panel")).toBe(true)
    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(取语音草稿(路径)).toEqual(前.草稿)
    expect(假.calls.toggleRecording).toBe(前.toggleRecording)
    expect(假.calls.cancelRecording).toBe(前.cancelRecording)
    expect(假.calls.userEditedText).toEqual(前.userEditedText)
    expect(假.calls.setComposing).toEqual(前.setComposing)
    expect(假.calls.clear).toBe(前.clear)
    expect(假.calls.insert).toBe(前.insert)
    expect(假.calls.cancelForLifecycle).toBe(前.cancelForLifecycle)
    expect(假.calls.dispose).toBe(前.dispose)
    expect(假.calls.cancelRecording).toBe(0)
    expect(词表.调用.saveProject).toEqual([])

    清空全部语音草稿()
  })

  test("[032][FR-024] DocumentVoice 卸载时关闭专有名词弹窗（DialogProvider 仍在），不残留旧项目弹窗", async () => {
    await 准备中文()
    准备草稿("草稿")
    const 词表 = 建假词表接口()
    const 假 = 建假控制器()
    const [显示, 设显示] = createSignal(true)
    const { 宿主 } = 挂到(() => (
      <Show when={显示()}>
        <DocumentVoice path={路径} controller={假.controller} glossaryApi={词表.api} projectId="proj-old" />
      </Show>
    ))
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    await 点开词表(宿主)
    await 等词表加载完()
    expect(文档槽("voice-glossary-dialog") !== null).toBe(true)

    设显示(false)
    await 歇两拍()
    expect(文档槽("voice-glossary-dialog") === null).toBe(true)
    expect(词表.调用.saveProject).toEqual([])

    清空全部语音草稿()
  })

  test("[032][FR-024] 切换文档路径时关闭旧项目弹窗，重开后绑定新项目", async () => {
    await 准备中文()
    设语音草稿文本("docs/old.md", "旧草稿")
    const 词表 = 建假词表接口()
    const 假 = 建假控制器()
    const [路径信号, 设路径] = createSignal("docs/old.md")
    const [项目信号, 设项目] = createSignal("proj-old")
    const { 宿主 } = 挂到(() => (
      <DocumentVoice path={路径信号()} controller={假.controller} glossaryApi={词表.api} projectId={项目信号()} />
    ))
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    await 点开词表(宿主)
    await 等词表加载完()
    expect(词表.调用.project).toEqual(["proj-old"])

    设路径("docs/new.md")
    设项目("proj-new")
    await 歇两拍()
    expect(文档槽("voice-glossary-dialog") === null).toBe(true)
    expect(词表.调用.saveProject).toEqual([])

    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    await 点开词表(宿主)
    await 等词表加载完()
    expect(词表.调用.project).toEqual(["proj-old", "proj-new"])
    expect(文档槽("voice-glossary-dialog") !== null).toBe(true)

    清空全部语音草稿()
  })

  test("[032][FR-024] 所在栏隐藏或分屏变化时关闭专有名词弹窗", async () => {
    await 准备中文()
    准备草稿("草稿")
    const 词表 = 建假词表接口()
    const 假 = 建假控制器()
    const [分屏, 设分屏] = createSignal(false)
    const [可见, 设可见] = createSignal(true)
    const { 宿主 } = 挂到(() => (
      <DocumentVoice
        path={路径}
        controller={假.controller}
        split={分屏()}
        paneVisible={可见()}
        glossaryApi={词表.api}
        projectId="proj-old"
      />
    ))
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    await 点开词表(宿主)
    await 等词表加载完()

    设可见(false)
    await 歇两拍()
    expect(文档槽("voice-glossary-dialog") === null).toBe(true)

    设可见(true)
    await 歇两拍()
    取按钮(宿主, "document-voice-entry").click()
    await 歇两拍()
    await 点开词表(宿主)
    await 等词表加载完()
    expect(文档槽("voice-glossary-dialog") !== null).toBe(true)

    设分屏(true)
    await 歇两拍()
    expect(文档槽("voice-glossary-dialog") === null).toBe(true)

    清空全部语音草稿()
  })
})
