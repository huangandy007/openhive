import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { VoicePreviewStrip, type VoicePreviewStripProps } from "./voice-preview-strip"

/**
 * 40px 语音预览带（025 T005 / US1 / FR-005–007、FR-012 取消入口）。
 *
 * ## 这一条真正在测什么
 *
 * 判据只有五样，全是**结构**（`LEARNINGS #005-32`）：
 * ① stable / volatile 分段：已定文字正常色、还在变的文字灰色；
 * ② `aria-live="polite"` **只包 stable**，volatile 不进播报区；
 * ③ 根节点 40px 高（`h-10`）；
 * ④ `finalizing` 丢掉半成品，但组件仍在（等 `session.closed`）；
 * ⑤ 右侧取消是**原生 button**、键盘可聚焦、点一次回调恰好一次。
 *
 * ⚠️ **happy-dom 没有 CSS 引擎**，量不出真实高度（恒 0）⇒ 40px 只能断类名。
 * 真几何（1280×800 下预览带替换 `session-tools`、输入框上沿不动）归 T017 的浏览器 e2e。
 *
 * ## 为什么必须包 `LanguageProvider`
 *
 * 组件走 `useLanguage().t(...)`，而 app 的 `createSimpleContext` 在无 provider 时
 * `use()` **当场抛**（`session-docks.test.tsx` 同因）。外层再套 `PlatformProvider`
 * 是因为 `LanguageProvider` 的 `init` 里 `persisted(...)` 会取 `usePlatform()`。
 */

/** 挂过的卸载函数，`afterEach` 里统一收（`LEARNINGS #005-03`：先 dispose、再摘节点）。 */
const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

/** `LanguageProvider` 的 `init` 会取 platform；本文件不测平台行为，只要一个 web 壳。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

function 挂(覆盖: Partial<VoicePreviewStripProps> = {}) {
  let 取消次数 = 0
  const props: VoicePreviewStripProps = {
    phase: "recording",
    stable: "你好，",
    volatile: "今天天气",
    elapsedMs: 0,
    onCancel: () => 取消次数++,
    ...覆盖,
  }
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(
    render(
      () => (
        <PlatformProvider value={假平台}>
          <LanguageProvider locale="en">
            <VoicePreviewStrip {...props} />
          </LanguageProvider>
        </PlatformProvider>
      ),
      宿主,
    ),
  )
  return { 宿主, 取消次数: () => 取消次数 }
}

const 槽 = (宿主: HTMLElement, 名: string) => 宿主.querySelector<HTMLElement>(`[data-slot='${名}']`)

/** 「某处有 / 没有」一律断**布尔**，不把渲染过的节点当实得值（`LEARNINGS #005-01` / `#013-12`）。 */
const 有槽 = (宿主: HTMLElement, 名: string) => 槽(宿主, 名) !== null

/** 一串 class 里缺了哪些（缺的为空数组就算过；红了能一眼看出缺哪一格）。 */
const 缺哪些 = (串: string, 全是: readonly string[]) => 全是.filter((名) => !串.split(/\s+/).includes(名))

describe("分段与配色：stable 正常色、volatile 灰色", () => {
  test("recording：两段各渲染各的，状态文案走 `voice.preview.listening`", () => {
    const { 宿主 } = 挂({ stable: "你好，", volatile: "今天天气" })
    const stable = 槽(宿主, "voice-preview-stable")!
    const volatile = 槽(宿主, "voice-preview-volatile")!

    expect(stable.textContent).toBe("你好，")
    expect(volatile.textContent).toBe("今天天气")
    // 语义 token：stable 取正文色、volatile 取灰色（`v2 styles/theme.css` 的 text-text-* 孪生）。
    expect(缺哪些(stable.className, ["text-v2-text-text-base"])).toEqual([])
    expect(缺哪些(volatile.className, ["text-v2-text-text-muted"])).toEqual([])
    expect(槽(宿主, "voice-preview-status")?.textContent).toBe("Listening…")
  })

  test("计时按 `mm:ss` 显示，等宽数字（`elapsedMs` 是本组件的入参）", () => {
    const { 宿主 } = 挂({ elapsedMs: 65_000 })

    expect(槽(宿主, "voice-preview-timer")?.textContent).toBe("01:05")
    expect(缺哪些(槽(宿主, "voice-preview-timer")!.className, ["tabular-nums"])).toEqual([])
  })
})

describe("`aria-live` 只播 stable，volatile 不进播报区", () => {
  test("恰有一个 polite 播报区，内容逐字等于 stable；volatile 在它外面且 `aria-hidden`", () => {
    const { 宿主 } = 挂({ stable: "已经定的", volatile: "还在变" })
    const 播报区 = 宿主.querySelectorAll<HTMLElement>("[aria-live='polite']")
    const volatile = 槽(宿主, "voice-preview-volatile")!

    expect(播报区.length).toBe(1)
    expect(播报区[0].textContent).toBe("已经定的")
    expect(播报区[0].contains(volatile)).toBe(false)
    expect(volatile.getAttribute("aria-hidden")).toBe("true")
    // 对照：volatile 确实渲染出了字（上面那条「不在播报区」才有意义）。
    expect(volatile.textContent).toBe("还在变")
  })
})

describe("40px 高（结构口径；真几何归 T017 浏览器 e2e）", () => {
  test("根节点带 `h-10`（= 2.5rem = 40px）", () => {
    const { 宿主 } = 挂()

    expect(缺哪些(槽(宿主, "voice-preview-strip")!.className, ["h-10"])).toEqual([])
  })
})

describe("finalizing：丢掉半成品，但组件仍在等 `session.closed`", () => {
  test("stable / volatile 都清空、状态换成 `voice.preview.finalizing`，取消按钮仍在", () => {
    const { 宿主 } = 挂({ phase: "finalizing", stable: "上一段半成品", volatile: "还没定" })

    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(槽(宿主, "voice-preview-stable")?.textContent).toBe("")
    expect(槽(宿主, "voice-preview-volatile")?.textContent).toBe("")
    expect(宿主.querySelector("[aria-live='polite']")?.textContent).toBe("")
    expect(槽(宿主, "voice-preview-status")?.textContent).toBe("Finishing…")
    expect(宿主.querySelector("button[aria-label='Cancel voice input']") !== null).toBe(true)
  })
})

describe("取消入口（FR-012）：原生 button、键盘可达、点一次回调恰好一次", () => {
  test("是 `button[type=button]`、可聚焦、`aria-label` 走 i18n，未点时一次都不调", () => {
    const { 宿主, 取消次数 } = 挂()
    const 钮 = 宿主.querySelector<HTMLButtonElement>("button[aria-label='Cancel voice input']")

    expect(钮 !== null).toBe(true)
    expect(钮!.tagName).toBe("BUTTON")
    expect(钮!.type).toBe("button")
    expect(钮!.tabIndex >= 0).toBe(true)
    钮!.focus()
    expect(document.activeElement === 钮).toBe(true)
    expect(取消次数()).toBe(0)
  })

  test("点击 ⇒ 回调恰好一次", () => {
    const { 宿主, 取消次数 } = 挂()
    const 钮 = 宿主.querySelector<HTMLButtonElement>("button[aria-label='Cancel voice input']")!

    钮.click()
    expect(取消次数()).toBe(1)
  })
})
