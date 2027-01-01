import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { AuthSessionProvider, type AuthSession } from "@/auth/session-context"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { setCurrentProject } from "@/project/current-project"
import { ToastRegion } from "@/utils/toast"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { GlossaryApi, GlossaryResult, GlossarySnapshot } from "@/voice/glossary-api"
import { isVoiceSupported, type VoiceRuntimeDeps } from "@/voice/support"
import { 取草稿, 清空草稿, 改草稿, 记盘上版本, 设自动保存参数 } from "../richtext/draft-store"
import { 创建RichtextView, RichtextView, type RichtextVoiceOptions } from "../richtext-view"
import { 取语音草稿, 清空全部语音草稿, 设语音草稿校对, 设语音草稿文本 } from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"
import { DocumentVoice } from "./voice-panel"

/**
 * 文档编辑语音 · RichtextView 接入（030 T010 / T014 / 契约 §1、§4 / FR-001、FR-002、FR-012~015、FR-019、FR-021）。
 *
 * 钉的是**入口的挂载条件、生命周期与正文插入链路**：
 * - 只有 `.md` / `.txt` 的编辑态才渲染 `DocumentVoice`（预览态、`.hgraph` 都不渲染）；
 * - `available:()=>false`、默认身份闸（无身份）与默认能力闸（有身份但浏览器缺语音能力）时
 *   都无入口/面板，既有编辑器照常；
 * - 插入走 `解析语音插入选区` → `写入语音文本` → 既有 `改草稿`（自动保存/冲突/选区），成功清草稿收起、
 *   失败保留草稿/面板并经真实 `ToastRegion` 验证 `voice.error.insertFailed` 提示；
 * - 既有工具栏/保存/预览链路不受影响；切预览/卸载时取消录音、释放采集权并保留草稿。
 *
 * 统一套 Platform + Language 两层 provider（`DocumentVoice` 依赖 `useLanguage`）；
 * 多数用例由工厂注入 `available:()=>true`；默认身份＋浏览器能力分支另有用例
 * （`AuthSessionProvider` / 缺能力的 happy-dom）。真实麦克风/网络/LLM 一律替身；
 * 「不存在」一律断布尔或 `=== null`（`LEARNINGS #013-12`）。
 */

const 挂过的: Array<() => void> = []

/**
 * 实例级 Storage 写探针：happy-dom 的 `spyOn(原型, ...)` 在方法被绑定到实例后拦不住，
 * 这里用 `defineProperty` 直接覆盖实例方法，`localStorage` / `sessionStorage` 各挂一份。
 */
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

beforeEach(() => {
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  toaster.clear()
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
  setCurrentProject(undefined)
})

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

/** 渲染进 body，统一套 Platform + Language 两层 provider（可选再套 AuthSessionProvider 与真 toast 区域）。 */
function 挂(内容: () => JSX.Element, locale: Locale = "zh", 会话?: AuthSession, 带提示 = false) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 主体 = () => (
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
  )
  const 停 = render(
    会话 ? () => <AuthSessionProvider value={会话}>{主体()}</AuthSessionProvider> : 主体,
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

/** 裸挂（不套任何 provider）：验证默认 `available` 无身份时不拉入 `LanguageProvider`。 */
function 挂裸(内容: () => JSX.Element) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 停 = render(内容, 宿主)
  const 卸载 = () => {
    if (已卸) return
    已卸 = true
    停()
    宿主.remove()
  }
  挂过的.push(卸载)
  return { 宿主, 卸载 }
}

const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))

const 有 = (宿主: HTMLElement, 槽名: string) => 宿主.querySelector(`[data-slot='${槽名}']`) !== null

function 取入口(宿主: HTMLElement): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-entry']")
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error("缺少 button[data-slot='document-voice-entry']")
  return 钮
}

function 取编辑框(宿主: HTMLElement): HTMLTextAreaElement {
  const 框 = 宿主.querySelector<HTMLTextAreaElement>("[data-slot='richtext-editor']")
  expect(框 !== null).toBe(true)
  if (框 === null) throw new Error("缺少 textarea[data-slot='richtext-editor']")
  return 框
}

function 取插入按钮(宿主: HTMLElement): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-insert']")
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error("缺少 button[data-slot='document-voice-insert']")
  return 钮
}

/** 轮询等待条件成立（自动保存 / toast 用；避免写死 sleep 时长）。 */
async function 等到(条件: () => boolean, 超时毫秒 = 1000) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 打开语音面板（有草稿时只展开、不自动录音）。 */
async function 展开语音面板(宿主: HTMLElement) {
  取入口(宿主).click()
  await 落定()
}

/** 聚焦正文并把光标/选区放到指定范围，再派发 select（模拟真实用户的选区动作）。 */
function 选中正文(框: HTMLTextAreaElement, start: number, end: number) {
  框.focus()
  框.setSelectionRange(start, end)
  框.dispatchEvent(new Event("select", { bubbles: true }))
}

/**
 * 压制 happy-dom 在程序化 `setSelectionRange` / `setRangeText` 时同步派发的选区事件，
 * 用来隔离「必须由视图显式记录 / 落库」的那一笔（否则自带的 select 会把缺失掩盖掉）。
 */
function 压制事件(框: HTMLTextAreaElement, 类型们: readonly string[]) {
  const 原派发 = 框.dispatchEvent.bind(框)
  return spyOn(框, "dispatchEvent").mockImplementation((事件) => {
    if (类型们.includes(事件.type)) return true
    return 原派发(事件)
  })
}

/**
 * 挂一份可编辑的图文视图：`load` 读当前「盘上」正文，`save` 成功时更新盘上正文（切预览后
 * `BinaryView` 重读得到刚存下的内容，与真实服务端一致）。
 */
function 挂可编辑文档(选项: {
  路径?: string
  正文?: string
  voice?: RichtextVoiceOptions
  locale?: Locale
  带提示?: boolean
}) {
  const 路径 = 选项.路径 ?? "/p/纪要.md"
  let 盘上 = 选项.正文 ?? "第一行"
  const 交出去的: Array<{ path: string; content: string; base: string }> = []
  const View = 创建RichtextView({
    available: () => true,
    ...选项.voice,
  })
  const { 宿主, 卸载 } = 挂(
    () => (
      <View
        path={路径}
        load={async () => ({ type: "text", content: 盘上 })}
        save={async (path, content, base) => {
          交出去的.push({ path, content, base })
          盘上 = content
          return { ok: true, base: content }
        }}
      />
    ),
    选项.locale ?? "zh",
    undefined,
    选项.带提示 === true,
  )

  const 进入编辑 = async () => {
    await 落定()
    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()
  }

  return { 宿主, 卸载, 交出去的, 进入编辑, 路径 }
}

/** 真实控制器的运行时替身：`getUserMedia` 一直挂起（不建连、不建采样），只数被调用次数。 */
function 挂起运行时(): { runtime: VoiceRuntimeDeps; 捕获次数: () => number } {
  let 次数 = 0
  return {
    runtime: {
      getUserMedia: () => {
        次数++
        return new Promise<MediaStream>(() => {})
      },
      createWebSocket: () => {
        throw new Error("测试不该走到建连")
      },
      createAudioContext: () => {
        throw new Error("测试不该走到音频采样")
      },
    },
    捕获次数: () => 次数,
  }
}

function 还原属性(目标: object, 键: string, 原: PropertyDescriptor | undefined) {
  if (原 === undefined) Reflect.deleteProperty(目标, 键)
  else Object.defineProperty(目标, 键, 原)
}

/**
 * 临时把 happy-dom 补成「浏览器语音三能力齐全」的环境（FR-002 身份闸覆盖）。
 *
 * 原来默认闸测试跑在缺 getUserMedia/AudioContext 的 happy-dom 里 ⇒ 即使删掉
 * `features.voice === true` 那段身份判断，测试仍然绿（能力闸替身份闸背了黑锅）。
 * 这里补齐三能力并断言 `isVoiceSupported()` 为真，再把身份开关切成关闭/缺失看入口是否消失。
 * 返回还原函数（`finally` 必调）。
 */
function 装浏览器语音能力(): () => void {
  const 原媒体 = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
  const 原WS = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
  const 原AC = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
  const 假媒体 = {
    getUserMedia: async () => {
      throw new Error("默认闸用例不该申请麦克风")
    },
  }
  class 假WebSocket {}
  class 假AudioContext {
    get audioWorklet() {
      return { addModule: async () => {} }
    }
  }
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: 假媒体 })
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: 假WebSocket })
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: 假AudioContext })
  return () => {
    还原属性(navigator, "mediaDevices", 原媒体)
    还原属性(globalThis, "WebSocket", 原WS)
    还原属性(globalThis, "AudioContext", 原AC)
  }
}

describe("[FR-001] 语音入口仅在 .md/.txt 编辑态渲染", () => {
  test("[FR-001] .md 与 .txt 进入编辑态后显示入口，位于工具栏下方、正文上方", async () => {
    await loadLocaleDict("zh")
    for (const 路径 of ["/p/纪要.md", "/p/摘录.txt"]) {
      清空草稿()
      清空全部语音草稿()
      const 视图 = 挂可编辑文档({ 路径 })
      await 视图.进入编辑()

      expect(有(视图.宿主, "document-voice-entry")).toBe(true)
      expect(有(视图.宿主, "document-voice-panel")).toBe(false)

      const 工具栏 = 视图.宿主.querySelector("[data-slot='richtext-editor-bar']")
      const 入口 = 视图.宿主.querySelector("[data-slot='document-voice-entry']")
      const 正文 = 视图.宿主.querySelector("[data-slot='richtext-editor']")
      expect(工具栏 !== null && 入口 !== null && 正文 !== null).toBe(true)
      // DOM 顺序：工具栏 → 语音入口 → 正文 textarea。
      expect((工具栏!.compareDocumentPosition(入口!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
      expect((入口!.compareDocumentPosition(正文!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)

      视图.卸载()
    }
  })

  test("[FR-001] 预览态不显示入口/面板，进入编辑后才出现", async () => {
    await loadLocaleDict("zh")
    const 视图 = 挂可编辑文档({ 路径: "/p/纪要.md" })
    await 落定()

    // 预览态：工具栏在、编辑框不在、也不该有语音入口。
    expect(有(视图.宿主, "richtext-editor-bar")).toBe(true)
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") === null).toBe(true)
    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)

    await 视图.进入编辑()
    expect(有(视图.宿主, "document-voice-entry")).toBe(true)
  })

  test("[FR-001] .hgraph 即使处在编辑态且 available 为真，也不显示语音入口", async () => {
    await loadLocaleDict("zh")
    const 视图 = 挂可编辑文档({ 路径: "/p/图谱.hgraph", 正文: "{}" })
    await 视图.进入编辑()

    // 先确认确实进了编辑态，否则「没有入口」只是因为没进编辑。
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
  })
})

describe("[FR-002] 语音不可用时不渲染入口/面板", () => {
  test("[FR-002] available 为 false：编辑态无入口/面板，工具栏与正文照常", async () => {
    await loadLocaleDict("zh")
    const 视图 = 挂可编辑文档({
      路径: "/p/纪要.md",
      voice: { available: () => false },
    })
    await 视图.进入编辑()

    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(视图.宿主.querySelector("[data-action='save']") !== null).toBe(true)
  })

  test("[FR-002] 默认可用性判定：无登录身份且未套 LanguageProvider 时不渲染入口也不抛", async () => {
    const 宿主 = 挂裸(() => (
      <RichtextView
        path="/p/纪要.md"
        load={async () => ({ type: "text", content: "正文" })}
        save={async (_p, content) => ({ ok: true, base: content })}
      />
    )).宿主
    await 落定()

    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()

    expect(宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有(宿主, "document-voice-entry")).toBe(false)
    expect(有(宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-002] 默认可用性判定：身份 features.voice=true 但浏览器缺语音能力时仍不渲染入口/面板", async () => {
    await loadLocaleDict("zh")
    // 前提：happy-dom 没有 getUserMedia / AudioContext（AudioWorklet）；缺能力时 isVoiceSupported 必为 false。
    expect(typeof globalThis.navigator?.mediaDevices?.getUserMedia === "function").toBe(false)
    expect(globalThis.AudioContext === undefined).toBe(true)

    const 会话: AuthSession = {
      identity: {
        id: "u1",
        policeNo: "000001",
        name: "测试民警",
        isAdmin: false,
        mustChangePw: false,
        governance: [],
        features: { voice: true },
      },
      signOut: async () => {},
    }
    // 不注入 available：走默认「身份 features.voice && isVoiceSupported()」判定。
    const View = 创建RichtextView()
    const { 宿主 } = 挂(
      () => (
        <View
          path="/p/纪要.md"
          load={async () => ({ type: "text", content: "正文" })}
          save={async (_p, content) => ({ ok: true, base: content })}
        />
      ),
      "zh",
      会话,
    )
    await 落定()
    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()

    expect(宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有(宿主, "document-voice-entry")).toBe(false)
    expect(有(宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-002] 身份闸：浏览器语音能力齐备且 features.voice=true ⇒ 编辑态显示入口", async () => {
    await loadLocaleDict("zh")
    const 还原 = 装浏览器语音能力()
    try {
      // 前置：证明环境确实是「浏览器能力齐全」，入口是否出现只取决于身份开关。
      expect(isVoiceSupported()).toBe(true)
      const 会话: AuthSession = {
        identity: {
          id: "u1",
          policeNo: "000001",
          name: "测试民警",
          isAdmin: false,
          mustChangePw: false,
          governance: [],
          features: { voice: true },
        },
        signOut: async () => {},
      }
      const View = 创建RichtextView()
      const { 宿主 } = 挂(
        () => (
          <View
            path="/p/纪要.md"
            load={async () => ({ type: "text", content: "正文" })}
            save={async (_p, content) => ({ ok: true, base: content })}
          />
        ),
        "zh",
        会话,
      )
      await 落定()
      const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
      expect(编辑 !== null).toBe(true)
      编辑?.click()
      await 落定()

      expect(宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
      expect(有(宿主, "document-voice-entry")).toBe(true)
      expect(有(宿主, "document-voice-panel")).toBe(false)
    } finally {
      还原()
    }
  })

  test("[FR-002] 身份闸：浏览器语音能力齐备但 features.voice=false / 缺失 ⇒ 不渲染入口/面板", async () => {
    await loadLocaleDict("zh")
    const 还原 = 装浏览器语音能力()
    try {
      expect(isVoiceSupported()).toBe(true)
      const 开关们: Array<{ 名称: string; features?: { voice?: boolean } }> = [
        { 名称: "voice=false", features: { voice: false } },
        { 名称: "features 为空对象", features: {} },
        { 名称: "features 缺失", features: undefined },
      ]
      for (const { 名称, features } of 开关们) {
        const 会话: AuthSession = {
          identity: {
            id: "u1",
            policeNo: "000001",
            name: "测试民警",
            isAdmin: false,
            mustChangePw: false,
            governance: [],
            ...(features === undefined ? {} : { features }),
          },
          signOut: async () => {},
        }
        const View = 创建RichtextView()
        const { 宿主 } = 挂(
          () => (
            <View
              path={`/p/${名称}.md`}
              load={async () => ({ type: "text", content: "正文" })}
              save={async (_p, content) => ({ ok: true, base: content })}
            />
          ),
          "zh",
          会话,
        )
        await 落定()
        const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
        expect(编辑 !== null, 名称).toBe(true)
        编辑?.click()
        await 落定()

        expect(宿主.querySelector("[data-slot='richtext-editor']") !== null, 名称).toBe(true)
        expect(有(宿主, "document-voice-entry"), 名称).toBe(false)
        expect(有(宿主, "document-voice-panel"), 名称).toBe(false)
      }
    } finally {
      还原()
    }
  })

  test("[FR-002] 只注入 coordinator 未注入 available 且无身份时，仍走默认身份闸（无入口/面板）", async () => {
    await loadLocaleDict("zh")
    const View = 创建RichtextView({ coordinator: createVoiceCaptureCoordinator() })
    const { 宿主 } = 挂(() => (
      <View
        path="/p/纪要.md"
        load={async () => ({ type: "text", content: "正文" })}
        save={async (_p, content) => ({ ok: true, base: content })}
      />
    ))
    await 落定()
    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()

    expect(宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有(宿主, "document-voice-entry")).toBe(false)
    expect(有(宿主, "document-voice-panel")).toBe(false)
  })
})

describe("[FR-021] 既有编辑/预览/保存不受影响，生命周期清理", () => {
  test("[FR-021] 既有工具栏/保存/预览链路照旧；切预览隐藏入口并取消录音、释放采集权、保留草稿", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/纪要.md"
    const 视图 = 挂可编辑文档({
      路径,
      正文: "原文",
      voice: { coordinator: 协调器, runtime },
    })
    await 视图.进入编辑()

    // 既有工具栏按钮一枚不少；编辑框拿到盘上原文。
    for (const 动作 of ["bold", "save", "preview", "undo", "redo"]) {
      expect(视图.宿主.querySelector(`[data-action='${动作}']`) !== null).toBe(true)
    }
    const 编辑框 = 取编辑框(视图.宿主)
    expect(编辑框.value).toBe("原文")
    expect(协调器.activeOwner()).toBe(undefined)

    // 语音入口点击开始录音（真实控制器 + 挂起的 getUserMedia）。
    取入口(视图.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(typeof 协调器.activeOwner()).toBe("string")
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)

    // 模拟已入语音草稿的 final：切预览后必须保留（生命周期清理不清草稿）。
    设语音草稿文本(路径, "保留的语音草稿")

    // 既有正文编辑 + 保存/预览链路照常。
    编辑框.value = "第二行"
    编辑框.dispatchEvent(new Event("input", { bubbles: true }))
    await 落定()
    const 预览钮 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='preview']")
    expect(预览钮 !== null).toBe(true)
    预览钮!.click()
    await 落定()
    await 落定()

    expect(视图.交出去的).toEqual([{ path: 路径, content: "第二行", base: "原文" }])
    expect(协调器.activeOwner()).toBe(undefined)
    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") === null).toBe(true)
    expect(视图.宿主.querySelector("[data-component='richtext-view']")?.textContent ?? "").toContain("第二行")
    expect(取语音草稿(路径)?.text).toBe("保留的语音草稿")

    // 再点编辑回到编辑态：既有编辑链路正常，入口带着保留的草稿重新出现。
    const 回编辑 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(回编辑 !== null).toBe(true)
    回编辑!.click()
    await 落定()
    expect(取编辑框(视图.宿主).value).toBe("第二行")
    expect(取入口(视图.宿主).textContent).toBe("语音草稿待插入 · 7 字")
  })

  test("[FR-021] 组件卸载时取消录音并释放采集权，正文草稿与语音草稿都保留", async () => {
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/卸载.md"
    const 视图 = 挂可编辑文档({
      路径,
      正文: "原文",
      voice: { coordinator: 协调器, runtime },
    })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    编辑框.value = "未保存的字"
    编辑框.dispatchEvent(new Event("input", { bubbles: true }))
    await 落定()

    取入口(视图.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(typeof 协调器.activeOwner()).toBe("string")
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)
    设语音草稿文本(路径, "草稿保留")

    视图.卸载()
    await 落定()

    expect(协调器.activeOwner()).toBe(undefined)
    expect(取草稿(路径)?.content).toBe("未保存的字")
    expect(取语音草稿(路径)?.text).toBe("草稿保留")
  })
})

describe("[FR-012] 清空语音草稿不动正文", () => {
  test("[FR-012] 面板清空只删语音草稿：正文与正文草稿/选区不变，面板保持展开", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 路径 = "/p/清空.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "正文不动" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    const 清除前 = 取草稿(路径)
    expect(清除前?.content).toBe("正文不动")
    expect(清除前?.selection).toEqual({ start: 1, end: 1 })

    设语音草稿文本(路径, "要清掉的语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    const 清空 = 视图.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-clear']")
    expect(清空 !== null).toBe(true)
    清空!.click()
    await 落定()

    expect(取语音草稿(路径)).toBe(undefined)
    expect(编辑框.value).toBe("正文不动")
    expect(取草稿(路径)?.content).toBe("正文不动")
    expect(取草稿(路径)?.selection).toEqual({ start: 1, end: 1 })
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)
    expect(取插入按钮(视图.宿主).disabled).toBe(true)
  })
})

describe("[FR-013] 插入位置与选区记忆", () => {
  test("[FR-013] 正文聚焦且有当前选区：在光标处插入，选区移到插入文本之后，清草稿并收起面板", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/光标.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    expect(取插入按钮(视图.宿主).disabled).toBe(false)
    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("甲语音乙丙")
    expect(编辑框.selectionStart).toBe(3)
    expect(编辑框.selectionEnd).toBe(3)
    expect(取草稿(路径)?.content).toBe("甲语音乙丙")
    expect(取草稿(路径)?.selection).toEqual({ start: 3, end: 3 })
    expect(取语音草稿(路径)).toBe(undefined)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(有(视图.宿主, "document-voice-entry")).toBe(true)
    expect(取入口(视图.宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
  })

  test("[FR-013] 选中一段再插入：替换选区并把光标放到插入文本末尾", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/替换.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 2)
    设语音草稿文本(路径, "声")
    await 落定()
    await 展开语音面板(视图.宿主)

    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("甲声丙")
    expect(编辑框.selectionStart).toBe(2)
    expect(编辑框.selectionEnd).toBe(2)
    expect(取草稿(路径)?.content).toBe("甲声丙")
    expect(取草稿(路径)?.selection).toEqual({ start: 2, end: 2 })
  })

  test("[FR-013] 焦点在插入按钮：沿用上次选区（onInput 记录），不落到末尾", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/上次选区.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    const 派发 = 压制事件(编辑框, ["select"])
    try {
      编辑框.focus()
      编辑框.setSelectionRange(1, 1)
      编辑框.dispatchEvent(new Event("input", { bubbles: true }))
    } finally {
      派发.mockRestore()
    }
    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    const 插入钮 = 取插入按钮(视图.宿主)
    插入钮.focus()
    expect(document.activeElement === 编辑框).toBe(false)
    插入钮.click()
    await 落定()

    expect(编辑框.value).toBe("甲语音乙丙")
    expect(编辑框.selectionStart).toBe(3)
    expect(编辑框.selectionEnd).toBe(3)
  })

  test("[FR-013] 选中一段（select）后焦点移到插入按钮：插入替换该记忆选区", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/选区记忆.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 2)
    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    // 焦点移到插入按钮后既无当前选区焦点，也不再有 input/select；只能靠 onSelect 记下的 {1,2}。
    const 插入钮 = 取插入按钮(视图.宿主)
    插入钮.focus()
    expect(document.activeElement === 编辑框).toBe(false)
    插入钮.click()
    await 落定()

    expect(编辑框.value).toBe("甲语音丙")
    expect(编辑框.selectionStart).toBe(3)
    expect(编辑框.selectionEnd).toBe(3)
  })

  test("[FR-013] 光标只移动不派发 select/input：失焦时记录上次选区并同步草稿选区，插入落在该光标", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/失焦选区.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    // 进入编辑后选区在末尾；只移动光标（真实 Chromium 的 selectionchange 路径），压制 select/input。
    const 派发 = 压制事件(编辑框, ["select", "input"])
    try {
      编辑框.focus()
      编辑框.setSelectionRange(1, 1)
    } finally {
      派发.mockRestore()
    }
    // 失焦（例如点击语音入口）必须记住当前光标，而不是停留在初始末尾。
    编辑框.blur()
    await 落定()
    expect(document.activeElement === 编辑框).toBe(false)
    expect(取草稿(路径)?.selection).toEqual({ start: 1, end: 1 })

    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    const 插入钮 = 取插入按钮(视图.宿主)
    插入钮.focus()
    插入钮.click()
    await 落定()

    expect(编辑框.value).toBe("甲语音乙丙")
    expect(编辑框.selectionStart).toBe(3)
    expect(编辑框.selectionEnd).toBe(3)
  })

  test("[FR-013] 初始选区在末尾且未手动移动光标（失焦后）：插入到正文末尾", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/末尾.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    // 注意：从预览进入编辑时 draft-store 已把初始选区放在正文末尾；本用例不是「从未定位」，
    // 只是不手动移动光标。真正的「从未定位（无初始选区/无记忆）」见下一条。
    编辑框.blur()
    expect(document.activeElement === 编辑框).toBe(false)

    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("甲乙丙语音")
    expect(编辑框.selectionStart).toBe(5)
    expect(编辑框.selectionEnd).toBe(5)
  })

  test("[FR-013] 从未定位过光标（无初始末尾选区、无 select/input/blur 记忆）：插入到正文末尾", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/从未定位.md"
    const 原聚焦 = HTMLTextAreaElement.prototype.focus
    // 焦点不落到正文、且在捕获阶段拦掉 select/input/blur：视图本地 `上次选区` 永远不写入。
    HTMLTextAreaElement.prototype.focus = function () {}
    const 拦事件 = (事件: Event) => {
      if (事件.type === "select" || 事件.type === "input" || 事件.type === "blur") 事件.stopImmediatePropagation()
    }
    for (const 类型 of ["select", "input", "blur"] as const) document.addEventListener(类型, 拦事件, true)
    try {
      const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
      // 等预览态读盘建出草稿，再把草稿选区改成开头：证明「不落到 begin 而是 end」不靠末尾初始选区。
      await 落定()
      改草稿(路径, "甲乙丙", { start: 0, end: 0 })
      const 编辑 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
      expect(编辑 !== null).toBe(true)
      编辑!.click()
      await 落定()

      const 编辑框 = 取编辑框(视图.宿主)
      expect(document.activeElement === 编辑框).toBe(false)
      expect(编辑框.selectionStart).toBe(0)
      expect(编辑框.selectionEnd).toBe(0)

      设语音草稿文本(路径, "语音")
      await 落定()
      await 展开语音面板(视图.宿主)

      取插入按钮(视图.宿主).click()
      await 落定()

      expect(编辑框.value).toBe("甲乙丙语音")
      expect(编辑框.selectionStart).toBe(5)
      expect(编辑框.selectionEnd).toBe(5)
    } finally {
      HTMLTextAreaElement.prototype.focus = 原聚焦
      for (const 类型 of ["select", "input", "blur"] as const) document.removeEventListener(类型, 拦事件, true)
    }
  })

  test("[FR-013] 工具栏落结论后的选区被记为上次选区：焦点移到插入按钮仍在结论选区插入", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/工具栏.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 0, 2)
    const 粗体 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='bold']")
    expect(粗体 !== null).toBe(true)
    // 压制落结论的 setSelectionRange 自带 select：只能靠落结论里显式的记上次选区。
    const 派发 = 压制事件(编辑框, ["select", "input"])
    try {
      粗体!.click()
      await 落定()
    } finally {
      派发.mockRestore()
    }
    expect(编辑框.value).toBe("**甲乙**")
    expect(编辑框.selectionStart).toBe(2)
    expect(编辑框.selectionEnd).toBe(4)

    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)

    const 插入钮 = 取插入按钮(视图.宿主)
    插入钮.focus()
    expect(document.activeElement === 编辑框).toBe(false)
    插入钮.click()
    await 落定()

    // 结论选区 {2,4} 覆盖「甲乙」；若没记忆就会落到末尾，变成 "**甲乙**语音"。
    expect(编辑框.value).toBe("**语音**")
    expect(编辑框.selectionStart).toBe(4)
    expect(编辑框.selectionEnd).toBe(4)
  })

  test("[FR-013] 插入成功后刷新上次选区：下一次焦点在按钮时按新光标插入", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/再插.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "甲乙丙" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)
    // 压制写入时 setRangeText/setSelectionRange 自带 select：只能靠插入成功后显式刷新上次选区。
    const 派发 = 压制事件(编辑框, ["select", "input"])
    try {
      取插入按钮(视图.宿主).click()
      await 落定()
    } finally {
      派发.mockRestore()
    }
    expect(编辑框.value).toBe("甲语音乙丙")
    expect(编辑框.selectionStart).toBe(3)

    设语音草稿文本(路径, "文字")
    await 落定()
    await 展开语音面板(视图.宿主)
    const 插入钮 = 取插入按钮(视图.宿主)
    插入钮.focus()
    expect(document.activeElement === 编辑框).toBe(false)
    插入钮.click()
    await 落定()

    // 若没刷新上次选区，会沿用 {1,1} ⇒ "甲文字语音乙丙"。
    expect(编辑框.value).toBe("甲语音文字乙丙")
    expect(编辑框.selectionStart).toBe(5)
    expect(编辑框.selectionEnd).toBe(5)
  })
})

describe("[FR-014] 改草稿 / 自动保存 / 冲突 / 选区", () => {
  test("[FR-014] 插入走既有改草稿：选区落到插入文本之后，自动保存交出新正文与原底本", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/保存.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    设语音草稿文本(路径, "中间")
    await 落定()
    await 展开语音面板(视图.宿主)

    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("开头中间")
    expect(编辑框.selectionStart).toBe(4)
    expect(编辑框.selectionEnd).toBe(4)
    expect(取草稿(路径)?.content).toBe("开头中间")
    expect(取草稿(路径)?.selection).toEqual({ start: 4, end: 4 })

    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([{ path: 路径, content: "开头中间", base: "开头" }])
    await 等到(() => 取草稿(路径)?.status === "clean")
    expect(取草稿(路径)?.content).toBe("开头中间")
    expect(取语音草稿(路径)).toBe(undefined)
  })

  test("[FR-014] .txt 文档语音插入后走自动保存：写口收到 .txt 新正文与原底本", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/摘录.txt"
    const 视图 = 挂可编辑文档({ 路径, 正文: "摘录第一行\n摘录第二行" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 8, 8)
    设语音草稿文本(路径, "语音补充")
    await 落定()
    await 展开语音面板(视图.宿主)

    expect(取插入按钮(视图.宿主).disabled).toBe(false)
    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("摘录第一行\n摘录语音补充第二行")
    expect(取语音草稿(路径)).toBe(undefined)
    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([
      { path: 路径, content: "摘录第一行\n摘录语音补充第二行", base: "摘录第一行\n摘录第二行" },
    ])
    await 等到(() => 取草稿(路径)?.status === "clean")
  })

  test("[FR-014] 程序化写入不派发 select/input 时仍经改草稿落库并排自动保存", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/无事件.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    设语音草稿文本(路径, "中间")
    await 落定()
    await 展开语音面板(视图.宿主)

    // 模拟不派发 select/input 的写入环境：只有视图成功后的显式 `改草稿` 能把新正文落库并排保存。
    const 原派发 = 编辑框.dispatchEvent.bind(编辑框)
    const 派发 = spyOn(编辑框, "dispatchEvent").mockImplementation((事件) => {
      if (事件.type === "select" || 事件.type === "input") return true
      return 原派发(事件)
    })
    try {
      取插入按钮(视图.宿主).click()
      await 落定()

      expect(编辑框.value).toBe("开头中间")
      expect(取草稿(路径)?.content).toBe("开头中间")
      expect(取草稿(路径)?.selection).toEqual({ start: 4, end: 4 })
      await 等到(() => 视图.交出去的.length === 1)
      expect(视图.交出去的).toEqual([{ path: 路径, content: "开头中间", base: "开头" }])
    } finally {
      派发.mockRestore()
    }
  })

  test("[FR-014] 冲突态插入：正文与选区更新但保持 conflict 与提示，不自动覆盖保存", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/冲突.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    设语音草稿文本(路径, "插入")
    await 落定()
    记盘上版本(路径, { content: "盘上改过", base: "盘上改过" })
    expect(取草稿(路径)?.status).toBe("conflict")
    const 冲突提示 = 取草稿(路径)?.message
    expect(typeof 冲突提示).toBe("string")

    await 展开语音面板(视图.宿主)
    取插入按钮(视图.宿主).click()
    await 落定()

    expect(编辑框.value).toBe("开头插入")
    expect(编辑框.selectionStart).toBe(4)
    expect(编辑框.selectionEnd).toBe(4)
    expect(取草稿(路径)?.content).toBe("开头插入")
    expect(取草稿(路径)?.selection).toEqual({ start: 4, end: 4 })
    expect(取草稿(路径)?.status).toBe("conflict")
    expect(取草稿(路径)?.message).toBe(冲突提示)
    expect(取语音草稿(路径)).toBe(undefined)

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(视图.交出去的).toEqual([])
  })
})

describe("[FR-015] 插入成功清空收起 / 失败保留 / 按钮态", () => {
  test("[FR-015] 插入成功：清空语音草稿、收起面板，入口回到无草稿文案", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/成功.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "正文" })
    await 视图.进入编辑()

    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)
    expect(取插入按钮(视图.宿主).disabled).toBe(false)

    取插入按钮(视图.宿主).click()
    await 落定()

    expect(取编辑框(视图.宿主).value).toBe("正文语音")
    expect(取语音草稿(路径)).toBe(undefined)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(有(视图.宿主, "document-voice-entry")).toBe(true)
    expect(取入口(视图.宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
  })

  test("[FR-015] 空文本时插入按钮禁用", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/空.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "正文" })
    await 视图.进入编辑()

    // 无草稿点击入口会开始录音；先准备一份草稿展开面板再清空，避免走录音路径。
    设语音草稿文本(路径, "临时")
    await 落定()
    await 展开语音面板(视图.宿主)
    expect(取插入按钮(视图.宿主).disabled).toBe(false)

    const 清空 = 视图.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-clear']")
    清空!.click()
    await 落定()

    expect(取插入按钮(视图.宿主).disabled).toBe(true)
    expect(取编辑框(视图.宿主).value).toBe("正文")
  })
})

describe("[FR-019] 插入失败提示", () => {
  test("[FR-019] 正文写入抛错：toast 提示 insertFailed，保留语音草稿与面板，正文不变", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 路径 = "/p/失败.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", 带提示: true })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    expect(typeof document.execCommand).toBe("undefined")
    设语音草稿文本(路径, "插不进去")
    await 落定()
    await 展开语音面板(视图.宿主)

    const 回退 = spyOn(编辑框, "setRangeText").mockImplementation(() => {
      throw new Error("写入失败")
    })
    try {
      取插入按钮(视图.宿主).click()
      await 等到(() => (document.body.textContent ?? "").includes(中文词典["voice.error.insertFailed"]))

      expect(取语音草稿(路径)?.text).toBe("插不进去")
      expect(有(视图.宿主, "document-voice-panel")).toBe(true)
      expect(编辑框.value).toBe("原文")
      expect(取草稿(路径)?.content).toBe("原文")
    } finally {
      回退.mockRestore()
    }
  })
})

describe("[FR-021] 语音插入后既有编辑/预览链路回归", () => {
  test("[FR-021] 语音插入后工具栏与预览/保存链路照常，切预览隐藏语音入口", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 路径 = "/p/回归.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文" })
    await 视图.进入编辑()

    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    设语音草稿文本(路径, "语音")
    await 落定()
    await 展开语音面板(视图.宿主)
    取插入按钮(视图.宿主).click()
    await 落定()
    expect(编辑框.value).toBe("原文语音")

    // 既有工具栏动作照常：选中「原文」加粗。
    选中正文(编辑框, 0, 2)
    const 粗体 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='bold']")
    expect(粗体 !== null).toBe(true)
    粗体!.click()
    await 落定()
    expect(编辑框.value).toBe("**原文**语音")

    // 既有预览链路照常：切预览冲刷保存并渲染新正文，语音入口隐藏。
    const 预览 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='preview']")
    expect(预览 !== null).toBe(true)
    预览!.click()
    await 落定()
    await 落定()

    expect(视图.交出去的).toEqual([{ path: 路径, content: "**原文**语音", base: "原文" }])
    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") === null).toBe(true)
    expect(视图.宿主.querySelector("[data-component='richtext-view']")?.textContent ?? "").toContain("原文")
  })
})

describe("[FR-017] 单路采集互斥：文档入口/话筒被右栏占用时禁用并提示", () => {
  const 取槽 = (宿主: HTMLElement, 槽名: string): HTMLElement => {
    const 节点 = 宿主.querySelector<HTMLElement>(`[data-slot='${槽名}']`)
    expect(节点 !== null).toBe(true)
    if (节点 === null) throw new Error(`缺少 [data-slot='${槽名}']`)
    return 节点
  }

  test("[FR-017] 预持 prompt：入口禁用 + 可见「另一处正在语音输入」+ 点击不申请麦克风；释放后恢复", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    expect(协调器.tryAcquire("prompt")).toBe(true)
    const { runtime, 捕获次数 } = 挂起运行时()
    const 视图 = 挂可编辑文档({
      路径: "/p/互斥入口.md",
      voice: { coordinator: 协调器, runtime },
    })
    await 视图.进入编辑()

    const 入口 = 取入口(视图.宿主)
    expect(入口.disabled).toBe(true)
    expect(有(视图.宿主, "voice-capture-busy")).toBe(true)
    const 提示 = 取槽(视图.宿主, "voice-capture-busy")
    expect(提示.textContent).toBe(中文词典["voice.capture.busy"])
    expect(提示.textContent).toBe("另一处正在语音输入")
    expect(入口.getAttribute("title")).toBe("另一处正在语音输入")
    const 指向 = 入口.getAttribute("aria-describedby")
    expect(指向 !== null && 指向 === 提示.id).toBe(true)

    // 原生 click 与程序化派发 click 都不得开始录音或申请麦克风。
    入口.click()
    入口.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 落定()
    expect(捕获次数()).toBe(0)
    expect(协调器.activeOwner()).toBe("prompt")
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)

    // 持有方释放后恢复可用：可见提示消失、入口可点，点击才真正开始并取得文档 owner。
    协调器.release("prompt")
    await 落定()
    expect(取入口(视图.宿主).disabled).toBe(false)
    expect(有(视图.宿主, "voice-capture-busy")).toBe(false)
    expect(视图.宿主.querySelector("[data-slot='voice-capture-busy']") === null).toBe(true)
    取入口(视图.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(协调器.activeOwner()?.startsWith("document:")).toBe(true)
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)
  })

  test("[FR-017] 面板展开后被 prompt 占用：话筒禁用 + 可见提示 + 点击不申请麦克风；释放后恢复", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/互斥话筒.md"
    设语音草稿文本(路径, "已有草稿")
    const 视图 = 挂可编辑文档({
      路径,
      正文: "正文",
      voice: { coordinator: 协调器, runtime },
    })
    await 视图.进入编辑()

    // 有草稿：点击入口只展开面板，不自动录音。
    取入口(视图.宿主).click()
    await 落定()
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)
    expect(捕获次数()).toBe(0)

    expect(协调器.tryAcquire("prompt")).toBe(true)
    await 落定()

    const 话筒 = (): HTMLButtonElement => {
      const 钮 = 视图.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-mic']")
      expect(钮 !== null).toBe(true)
      if (钮 === null) throw new Error("缺少 button[data-slot='document-voice-mic']")
      return 钮
    }
    expect(话筒().disabled).toBe(true)
    expect(有(视图.宿主, "voice-capture-busy")).toBe(true)
    const 提示 = 取槽(视图.宿主, "voice-capture-busy")
    expect(提示.textContent).toBe(中文词典["voice.capture.busy"])
    expect(话筒().getAttribute("title")).toBe("另一处正在语音输入")
    const 指向 = 话筒().getAttribute("aria-describedby")
    expect(指向 !== null && 指向 === 提示.id).toBe(true)

    话筒().click()
    话筒().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await 落定()
    expect(捕获次数()).toBe(0)
    expect(协调器.activeOwner()).toBe("prompt")
    expect(视图.宿主.querySelector("[data-slot='voice-preview-strip']") === null).toBe(true)

    协调器.release("prompt")
    await 落定()
    expect(话筒().disabled).toBe(false)
    expect(有(视图.宿主, "voice-capture-busy")).toBe(false)
    话筒().click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(协调器.activeOwner()?.startsWith("document:")).toBe(true)
  })
})

/** 等视图进入编辑态：已在编辑态（未切预览）直接通过，否则点工具条「编辑」。 */
async function 确保编辑态(视图: { 宿主: HTMLElement }) {
  await 落定()
  const 编辑 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
  if (编辑 !== null) {
    编辑.click()
    await 落定()
  }
  expect(视图.宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
}

describe("[FR-016][FR-003] 跨文档草稿隔离与切换保留", () => {
  test("[FR-016][FR-003] 切到 B 再切回 A：A 草稿保留、B 不串；切回入口待插入只在点击后展开不自动录音", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径甲 = "/p/甲.md"
    const 路径乙 = "/p/乙.md"

    // 文档 A：录音中，已有草稿与已完成校对状态；切走（卸载）应取消录音、释放 owner、保留草稿。
    const 视图甲 = 挂可编辑文档({ 路径: 路径甲, 正文: "甲原文", voice: { coordinator: 协调器, runtime } })
    await 视图甲.进入编辑()
    取入口(视图甲.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(协调器.activeOwner()?.startsWith(`document:${路径甲}#`)).toBe(true)
    expect(有(视图甲.宿主, "document-voice-panel")).toBe(true)

    设语音草稿文本(路径甲, "甲的语音草稿")
    设语音草稿校对(路径甲, "corrected")
    await 落定()

    视图甲.卸载()
    await 落定()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(捕获次数()).toBe(1)
    expect(视图甲.交出去的).toEqual([])
    expect(取语音草稿(路径甲)).toEqual({ text: "甲的语音草稿", proofread: { status: "corrected" } })

    // 文档 B：入口无草稿，看不到 A 的草稿；A 的草稿也不出现在 B 的文本框。
    const 视图乙 = 挂可编辑文档({ 路径: 路径乙, 正文: "乙原文", voice: { coordinator: 协调器, runtime } })
    await 视图乙.进入编辑()
    expect(取语音草稿(路径乙)).toBe(undefined)
    expect(取入口(视图乙.宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
    expect(有(视图乙.宿主, "document-voice-panel")).toBe(false)

    // B 可以正常开始录音（A 的采集权已释放），再卸载切回 A。
    取入口(视图乙.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(2)
    expect(协调器.activeOwner()?.startsWith(`document:${路径乙}#`)).toBe(true)
    视图乙.卸载()
    await 落定()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(取语音草稿(路径乙)).toBe(undefined)

    // 切回 A：重挂后入口显示待插入；点击只展开、不自动录音；文本与已完成校对状态都在。
    const 重挂甲 = 挂可编辑文档({ 路径: 路径甲, 正文: "甲原文", voice: { coordinator: 协调器, runtime } })
    await 确保编辑态(重挂甲)
    expect(取入口(重挂甲.宿主).textContent).toBe("语音草稿待插入 · 6 字")
    expect(有(重挂甲.宿主, "document-voice-panel")).toBe(false)

    取入口(重挂甲.宿主).click()
    await 落定()
    expect(有(重挂甲.宿主, "document-voice-panel")).toBe(true)
    expect(捕获次数()).toBe(2)
    expect(协调器.activeOwner()).toBe(undefined)
    const 语音框 = 重挂甲.宿主.querySelector<HTMLTextAreaElement>("[data-slot='document-voice-text']")
    expect(语音框 !== null).toBe(true)
    expect(语音框?.value).toBe("甲的语音草稿")
    expect(有(重挂甲.宿主, "voice-proofread-strip")).toBe(true)
  })

  test("[FR-016] 录音中切预览：取消录音、释放采集权、收起面板，在途校对 checking 归 idle 且草稿保留", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/切预览在途.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", voice: { coordinator: 协调器, runtime } })
    await 视图.进入编辑()

    取入口(视图.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(typeof 协调器.activeOwner()).toBe("string")
    设语音草稿文本(路径, "原文识别")
    设语音草稿校对(路径, "checking")
    await 落定()
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)

    const 预览 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='preview']")
    expect(预览 !== null).toBe(true)
    预览!.click()
    await 落定()
    await 落定()

    expect(协调器.activeOwner()).toBe(undefined)
    expect(捕获次数()).toBe(1)
    expect(有(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有(视图.宿主, "document-voice-panel")).toBe(false)
    expect(取语音草稿(路径)).toEqual({ text: "原文识别", proofread: { status: "idle" } })
  })

  test("[FR-016] 已完成校对状态（corrected/skipped/failed/unavailable）切预览与卸载后随草稿保留", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 情形 = [
      ["corrected", "已校对"],
      ["skipped", "校对已跳过"],
      ["failed", "校对未完成，已保留原文"],
      ["unavailable", "未校对：未选择模型，已保留原文"],
    ] as const

    for (const [状态, 文案] of 情形) {
      const 路径 = `/p/已完成-${状态}.md`
      const 视图 = 挂可编辑文档({ 路径, 正文: "原文" })
      await 视图.进入编辑()
      设语音草稿文本(路径, "已校对稿")
      设语音草稿校对(路径, 状态)
      await 落定()

      取入口(视图.宿主).click()
      await 落定()
      expect(有(视图.宿主, "voice-proofread-strip")).toBe(true)
      expect(视图.宿主.querySelector("[data-slot='voice-proofread-strip']")?.textContent ?? "").toContain(文案)

      const 预览 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='preview']")
      expect(预览 !== null).toBe(true)
      预览!.click()
      await 落定()
      await 落定()
      expect(有(视图.宿主, "document-voice-entry")).toBe(false)
      expect(取语音草稿(路径)).toEqual({ text: "已校对稿", proofread: { status: 状态 } })

      const 编辑 = 视图.宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
      expect(编辑 !== null).toBe(true)
      编辑!.click()
      await 落定()
      expect(取入口(视图.宿主).textContent).toBe("语音草稿待插入 · 4 字")
      视图.卸载()
      await 落定()
      expect(取语音草稿(路径)).toEqual({ text: "已校对稿", proofread: { status: 状态 } })
    }
  })

  test("[FR-016] 录音中卸载：取消录音、释放 owner、checking→idle、草稿保留", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/卸载在途.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", voice: { coordinator: 协调器, runtime } })
    await 视图.进入编辑()

    取入口(视图.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    expect(typeof 协调器.activeOwner()).toBe("string")
    设语音草稿文本(路径, "卸载保留")
    设语音草稿校对(路径, "checking")
    await 落定()

    视图.卸载()
    await 落定()

    expect(协调器.activeOwner()).toBe(undefined)
    expect(捕获次数()).toBe(1)
    expect(取语音草稿(路径)).toEqual({ text: "卸载保留", proofread: { status: "idle" } })
  })
})

describe("[FR-020] 语音草稿只驻留内存", () => {
  test("[FR-020] 跨文档切换/卸载不写 localStorage/sessionStorage、不触发正文保存；内存清空后重挂无残留", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话 = 挂存储探针(sessionStorage)
    const 路径 = "/p/只存内存.md"
    try {
      const 视图 = 挂可编辑文档({ 路径, 正文: "原文" })
      await 视图.进入编辑()
      设语音草稿文本(路径, "只该在内存")
      await 落定()
      expect(取语音草稿(路径)?.text).toBe("只该在内存")

      视图.卸载()
      await 落定()
      expect(取语音草稿(路径)?.text).toBe("只该在内存")
      expect(视图.交出去的).toEqual([])

      // 「页面刷新」后模块内存归零：重挂同一路径，入口回到无草稿态。
      清空全部语音草稿()
      const 重挂 = 挂可编辑文档({ 路径, 正文: "原文" })
      await 确保编辑态(重挂)
      expect(取入口(重挂.宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
      expect(有(重挂.宿主, "document-voice-panel")).toBe(false)

      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话.写.mock.calls).toEqual([])
      expect(会话.删.mock.calls).toEqual([])
      expect(会话.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针：确认包装确实接在真实 Storage 上，避免「怎么调都是 0 次」的假绿（#005-18）。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话.写.mock.calls.length).toBe(1)
    } finally {
      本地.还原()
      会话.还原()
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})

describe("[FR-016][FR-017] 同一文档分屏：草稿共享但采集 owner 互斥", () => {
  test("[FR-016][FR-017] 分屏两视图共享草稿但各自 owner 唯一；一方录音时另一方被阻止，释放后可接手", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 协调器 = createVoiceCaptureCoordinator()
    const { runtime, 捕获次数 } = 挂起运行时()
    const 路径 = "/p/分屏.md"

    const 视图甲 = 挂可编辑文档({ 路径, 正文: "分屏原文", voice: { coordinator: 协调器, runtime } })
    await 视图甲.进入编辑()
    // 第二栏挂同一路径（分屏）：草稿 store 共享，DocumentVoice 实例与 ownerId 各自独立。
    const 视图乙 = 挂可编辑文档({ 路径, 正文: "分屏原文", voice: { coordinator: 协调器, runtime } })
    await 确保编辑态(视图乙)

    // 甲开始录音并取得采集权；乙入口被阻止并显示提示。
    取入口(视图甲.宿主).click()
    await 落定()
    expect(捕获次数()).toBe(1)
    const owner甲 = 协调器.activeOwner()
    expect(owner甲?.startsWith(`document:${路径}#`)).toBe(true)
    const 乙入口 = 取入口(视图乙.宿主)
    expect(乙入口.disabled).toBe(true)
    expect(有(视图乙.宿主, "voice-capture-busy")).toBe(true)
    expect(乙入口.textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)

    // 草稿按路径共享：甲写入后乙入口立刻看到待插入（即使被占用禁用，文案仍如实反映共享草稿）。
    设语音草稿文本(路径, "共享文本")
    await 落定()
    expect(取入口(视图乙.宿主).textContent).toBe("语音草稿待插入 · 4 字")
    expect(协调器.activeOwner()).toBe(owner甲)

    // 关闭甲（卸载）：取消录音、释放 owner，草稿仍在共享 store；乙恢复可用。
    视图甲.卸载()
    await 落定()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(取语音草稿(路径)?.text).toBe("共享文本")
    const 复原入口 = 取入口(视图乙.宿主)
    expect(复原入口.disabled).toBe(false)
    expect(有(视图乙.宿主, "voice-capture-busy")).toBe(false)

    // 乙点入口：有共享草稿，只展开不自动录音；文本框直接看到甲的草稿。
    复原入口.click()
    await 落定()
    expect(有(视图乙.宿主, "document-voice-panel")).toBe(true)
    expect(捕获次数()).toBe(1)
    expect(协调器.activeOwner()).toBe(undefined)
    const 语音框 = 视图乙.宿主.querySelector<HTMLTextAreaElement>("[data-slot='document-voice-text']")
    expect(语音框 !== null).toBe(true)
    expect(语音框?.value).toBe("共享文本")

    // 清空共享草稿后由乙开始录音：取得与甲不同的 ownerId，证明两视图各用独立 owner。
    const 清空钮 = 视图乙.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-clear']")
    expect(清空钮 !== null).toBe(true)
    清空钮!.click()
    await 落定()
    expect(取语音草稿(路径)).toBe(undefined)
    const 话筒 = 视图乙.宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-mic']")
    expect(话筒 !== null).toBe(true)
    话筒!.click()
    await 落定()
    expect(捕获次数()).toBe(2)
    const owner乙 = 协调器.activeOwner()
    expect(owner乙?.startsWith(`document:${路径}#`)).toBe(true)
    expect(owner乙 === owner甲).toBe(false)
  })
})

describe("[FR-016] 同一组件 props.path 变化：旧控制器清理与路径隔离", () => {
  test("[FR-016] path 变化时旧控制器取消（待授权流被停掉）并释放 owner、面板收起、旧草稿保留，新路径用新控制器", async () => {
    await loadLocaleDict("zh")
    const 协调器 = createVoiceCaptureCoordinator()
    const 待决: Array<(流: MediaStream) => void> = []
    let 请求序 = 0
    let 停轨次数 = 0
    const runtime: VoiceRuntimeDeps = {
      getUserMedia: () => {
        请求序++
        return new Promise<MediaStream>((resolve) => {
          待决.push(resolve)
        })
      },
      createWebSocket: () => {
        throw new Error("不该建连")
      },
      createAudioContext: () => {
        throw new Error("不该采样")
      },
    }
    const [路径, 设路径] = createSignal("/p/甲.md")
    const { 宿主 } = 挂(() => (
      <DocumentVoice
        path={路径()}
        coordinator={协调器}
        runtime={runtime}
        proofreadApi={{ async proofread() { return { kind: "failed" } } }}
        currentModel={() => undefined}
      />
    ))

    // 旧路径开始录音（getUserMedia 挂起），并落一份草稿。
    取入口(宿主).click()
    await 落定()
    expect(请求序).toBe(1)
    const owner甲 = 协调器.activeOwner()
    expect(owner甲?.startsWith("document:/p/甲.md#")).toBe(true)
    expect(有(宿主, "document-voice-panel")).toBe(true)
    设语音草稿文本("/p/甲.md", "甲草稿")
    设语音草稿校对("/p/甲.md", "corrected")

    // 同组件换 path：旧控制器 cancelForLifecycle → 释放 owner、取消挂起授权、面板收起。
    设路径("/p/乙.md")
    await 落定()
    expect(协调器.activeOwner()).toBe(undefined)
    expect(有(宿主, "document-voice-panel")).toBe(false)
    expect(有(宿主, "document-voice-entry")).toBe(true)
    expect(取入口(宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)

    // 已被取消的旧会话迟到授权：流必须立刻停掉，不得继续建连/占用麦克风。
    expect(待决.length).toBe(1)
    const 轨 = { stop: () => 停轨次数++ }
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件：只实现 controller 用到的 getTracks。
    待决[0]({ getTracks: () => [轨] } as unknown as MediaStream)
    await 落定()
    expect(停轨次数).toBe(1)

    // 旧路径草稿保留且已完成状态不变；新路径读不到旧草稿。
    expect(取语音草稿("/p/甲.md")).toEqual({ text: "甲草稿", proofread: { status: "corrected" } })
    expect(取语音草稿("/p/乙.md")).toBe(undefined)

    // 新路径点击入口：新控制器创建并取得新 owner（不是旧 owner）。
    取入口(宿主).click()
    await 落定()
    expect(请求序).toBe(2)
    const owner乙 = 协调器.activeOwner()
    expect(owner乙?.startsWith("document:/p/乙.md#")).toBe(true)
    expect(owner乙 === owner甲).toBe(false)
  })
})

describe("[FR-009][FR-012][FR-024] RichtextView 专有名词入口接线", () => {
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

  function 建假词表接口() {
    const 调用 = {
      project: [] as string[],
      saveProject: [] as Array<{ projectId: string; terms: string[] }>,
    }
    const api: GlossaryApi = {
      project(projectId) {
        调用.project.push(projectId)
        return Promise.resolve<GlossaryResult<GlossarySnapshot>>({
          kind: "ok",
          value: 词表快照(projectId),
        })
      },
      saveProject(projectId, terms) {
        调用.saveProject.push({ projectId, terms: [...terms] })
        return Promise.resolve<GlossaryResult<GlossarySnapshot>>({
          kind: "ok",
          value: 词表快照(projectId),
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

  function 取词表钮(宿主: HTMLElement): HTMLButtonElement {
    const 钮 = 宿主.querySelector<HTMLButtonElement>("[data-slot='document-voice-glossary-open']")
    expect(钮 !== null).toBe(true)
    if (钮 === null) throw new Error("缺少 button[data-slot='document-voice-glossary-open']")
    return 钮
  }

  async function 点开词表(宿主: HTMLElement) {
    取词表钮(宿主).click()
    await 等到(() => 文档槽("voice-glossary-dialog") !== null)
  }

  async function 等词表加载完() {
    await 等到(() => {
      const 框 = 文档槽("voice-glossary-project-terms")
      return 框 instanceof HTMLTextAreaElement && 框.value.length > 0
    })
  }

  test("[032][FR-009][FR-012][FR-024] 透传 glossaryApi/projectId：点击入口打开弹窗加载词表，正文与语音草稿/面板状态不变", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    setCurrentProject(undefined)
    const 路径 = "/p/词表接线.md"
    const 词表 = 建假词表接口()
    const 视图 = 挂可编辑文档({
      路径,
      正文: "正文不动",
      voice: { glossaryApi: 词表.api, projectId: "proj-9" },
    })
    await 视图.进入编辑()
    设语音草稿文本(路径, "语音草稿")
    await 落定()
    await 展开语音面板(视图.宿主)

    await 点开词表(视图.宿主)
    await 等词表加载完()

    expect(词表.调用.project).toEqual(["proj-9"])
    expect(取文档文本域("voice-glossary-project-terms").value).toBe("循证行动")
    expect(文档槽("voice-glossary-global-terms") === null).toBe(true)
    expect(取文档槽("voice-glossary-dialog").textContent?.includes("全局默认表（只读继承）") ?? false).toBe(false)
    const 计数 = 取文档槽("voice-glossary-counts").textContent ?? ""
    expect(计数).toContain("1/1000")
    expect(计数).toContain("1/1000")
    expect(计数).toContain("2/2000")

    expect(取编辑框(视图.宿主).value).toBe("正文不动")
    expect(取语音草稿(路径)?.text).toBe("语音草稿")
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)

    取文档按钮("voice-glossary-cancel").click()
    await 等到(() => 文档槽("voice-glossary-dialog") === null)
    expect(取编辑框(视图.宿主).value).toBe("正文不动")
    expect(取语音草稿(路径)?.text).toBe("语音草稿")
    expect(有(视图.宿主, "document-voice-panel")).toBe(true)
  })

  test("[032][FR-009][FR-024] 旧 glossary prop 仍被接受但不作为词表来源；无 projectId 打开弹窗显示定位失败且不调 API", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    setCurrentProject(undefined)
    const 路径 = "/p/旧词表兼容.md"
    const 词表 = 建假词表接口()
    const 视图 = 挂可编辑文档({
      路径,
      正文: "正文",
      voice: { glossary: ["张三", "湖州市公安局"], glossaryApi: 词表.api },
    })
    await 视图.进入编辑()
    设语音草稿文本(路径, "草稿")
    await 落定()
    await 展开语音面板(视图.宿主)

    await 点开词表(视图.宿主)
    await 等到(() => 文档槽("voice-glossary-error") !== null)

    expect(取文档槽("voice-glossary-error").textContent).toBe(中文词典["voice.glossary.projectUnavailable"])
    expect(词表.调用.project).toEqual([])
    expect(词表.调用.saveProject).toEqual([])
    const 编辑框 = 取文档文本域("voice-glossary-project-terms")
    expect(编辑框.value).toBe("")
    expect(编辑框.disabled).toBe(true)
    expect(取编辑框(视图.宿主).value).toBe("正文")
    expect(取语音草稿(路径)?.text).toBe("草稿")
  })
})
