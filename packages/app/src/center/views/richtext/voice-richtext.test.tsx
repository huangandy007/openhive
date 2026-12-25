import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { AuthSessionProvider, type AuthSession } from "@/auth/session-context"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { createVoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceRuntimeDeps } from "@/voice/support"
import { 取草稿, 清空草稿, 设自动保存参数 } from "../richtext/draft-store"
import { 创建RichtextView, RichtextView, type RichtextVoiceOptions } from "../richtext-view"
import { 取语音草稿, 清空全部语音草稿, 设语音草稿文本 } from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"

/**
 * 文档编辑语音 · RichtextView 基础接入（030 T010 / 契约 §1 / FR-001、FR-002、FR-021）。
 *
 * 钉的是**入口的挂载条件与生命周期**：
 * - 只有 `.md` / `.txt` 的编辑态才渲染 `DocumentVoice`（预览态、`.hgraph` 都不渲染）；
 * - `available:()=>false`、默认身份闸（无身份）与默认能力闸（有身份但浏览器缺语音能力）时
 *   都无入口/面板，既有编辑器照常；
 * - 既有工具栏/保存/预览链路不受影响；切预览/卸载时取消录音、释放采集权并保留草稿。
 *
 * 统一套 Platform + Language 两层 provider（`DocumentVoice` 依赖 `useLanguage`）；
 * 多数用例由工厂注入 `available:()=>true`；默认身份＋浏览器能力分支另有用例
 * （`AuthSessionProvider` / 缺能力的 happy-dom）。真实麦克风/网络/LLM 一律替身；
 * 「不存在」一律断布尔或 `=== null`（`LEARNINGS #013-12`）。
 */

const 挂过的: Array<() => void> = []

beforeEach(() => {
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
})

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

/** 渲染进 body，统一套 Platform + Language 两层 provider（可选再套 AuthSessionProvider）。 */
function 挂(内容: () => JSX.Element, locale: Locale = "zh", 会话?: AuthSession) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 主体 = () => (
    <PlatformProvider value={假平台}>
      <LanguageProvider locale={locale}>{内容()}</LanguageProvider>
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

/**
 * 挂一份可编辑的图文视图：`load` 读当前「盘上」正文，`save` 成功时更新盘上正文（切预览后
 * `BinaryView` 重读得到刚存下的内容，与真实服务端一致）。
 */
function 挂可编辑文档(选项: {
  路径?: string
  正文?: string
  voice?: RichtextVoiceOptions
  locale?: Locale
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
