import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { VoicePreviewStrip, type VoicePreviewStripProps } from "./voice-preview-strip"

/**
 * 40px 语音预览带（025 T005 / US1 / FR-005–007、FR-012 取消入口）。
 *
 * ## 这一条真正在测什么
 *
 * 判据全是**结构**（`LEARNINGS #005-32`）：
 * ① stable / volatile 分段：已定文字正常色、还在变的文字灰色；
 * ② `aria-live="polite"` **只包 stable**，volatile 不进播报区；
 * ③ 根节点 40px 高（`h-10`）；左侧呼吸点是**红色状态 token**（FR-006）；
 * ④ `finalizing` 丢掉半成品，但组件仍在（等 `session.closed`）；
 * ⑤ 右侧取消是**原生 button**、键盘可聚焦、点一次回调恰好一次；
 * ⑥ FR-006：文本变化后**自动滚到最新内容**；
 * ⑦ 文案走 i18n（en / zh 各钉一次），props 变化能驱动重渲染。
 *
 * ⚠️ **happy-dom 没有 CSS 引擎**，量不出真实高度（恒 0）⇒ 40px 只能断类名。
 * 真几何（1280×800 下预览带替换 `session-tools`、输入框上沿不动）归 T017 的浏览器 e2e。
 *
 * ## 滚动那条为什么用 `Object.defineProperty` 桩 `scrollWidth`
 *
 * happy-dom 不做布局，`scrollWidth` 恒 0 ⇒ 真实容器上量不出「滚到末尾」。两个选项里选了
 * **桩 `scrollWidth`**（而不是把滚动抽成可注入纯函数）：被测行为就是「effect 读到的
 * `scrollWidth` 被写进 `scrollLeft`」，桩一个固定内容宽能**直接观测最终的 DOM 副作用**，
 * 不用为测试改生产结构。真浏览器里的滚动归 T017 之外的 e2e 口径（见报告缺口）。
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

/** 渲染进 body，统一套 Platform + Language 两层 provider；`locale` 默认 en。 */
function 挂到(内容: () => JSX.Element, locale: Locale = "en") {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(
    render(
      () => (
        <PlatformProvider value={假平台}>
          <LanguageProvider locale={locale}>{内容()}</LanguageProvider>
        </PlatformProvider>
      ),
      宿主,
    ),
  )
  return 宿主
}

function 挂(覆盖: Partial<VoicePreviewStripProps> = {}, locale: Locale = "en") {
  let 取消次数 = 0
  const props: VoicePreviewStripProps = {
    phase: "recording",
    stable: "你好，",
    volatile: "今天天气",
    elapsedMs: 0,
    onCancel: () => 取消次数++,
    ...覆盖,
  }
  const 宿主 = 挂到(() => <VoicePreviewStrip {...props} />, locale)
  return { 宿主, 取消次数: () => 取消次数 }
}

/** 信号驱动 props，用来钉「更新后重渲染」（属性表达式必须是响应式 getter）。 */
function 挂响应式(读取: () => VoicePreviewStripProps, locale: Locale = "en") {
  return 挂到(
    () => (
      <VoicePreviewStrip
        phase={读取().phase}
        stable={读取().stable}
        volatile={读取().volatile}
        elapsedMs={读取().elapsedMs}
        onCancel={() => 读取().onCancel()}
      />
    ),
    locale,
  )
}

const 槽 = (宿主: HTMLElement, 名: string) => 宿主.querySelector<HTMLElement>(`[data-slot='${名}']`)

/** 「某处有 / 没有」一律断**布尔**，不把渲染过的节点当实得值（`LEARNINGS #005-01` / `#013-12`）。 */
const 有槽 = (宿主: HTMLElement, 名: string) => 槽(宿主, 名) !== null

/** 取一个必有的槽：先断布尔（可读失败），再返回；调用处不再散落 `!`。 */
function 取槽(宿主: HTMLElement, 名: string): HTMLElement {
  expect(有槽(宿主, 名)).toBe(true)
  const 元素 = 槽(宿主, 名)
  if (元素 === null) throw new Error(`缺少 [data-slot='${名}']`)
  return 元素
}

/** 同 `取槽`，但按无障碍标签取按钮（取消按钮的可访问名称只由 `aria-label` 提供）。 */
function 取钮(宿主: HTMLElement, 标签: string): HTMLButtonElement {
  const 钮 = 宿主.querySelector<HTMLButtonElement>(`button[aria-label='${标签}']`)
  expect(钮 !== null).toBe(true)
  if (钮 === null) throw new Error(`缺少 button[aria-label='${标签}']`)
  return 钮
}

/** 一串 class 里缺了哪些（缺的为空数组就算过；红了能一眼看出缺哪一格）。 */
const 缺哪些 = (串: string, 全是: readonly string[]) => 全是.filter((名) => !串.split(/\s+/).includes(名))

/** 让 Solid 的 effect / 渲染队列跑完（同 `session-docks.test.tsx` 的等法）。 */
const 歇两拍 = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe("分段与配色：stable 正常色、volatile 灰色", () => {
  test("[FR-006] recording：两段各渲染各的，状态文案走 `voice.preview.listening`", () => {
    const { 宿主 } = 挂({ stable: "你好，", volatile: "今天天气" })
    const stable = 取槽(宿主, "voice-preview-stable")
    const volatile = 取槽(宿主, "voice-preview-volatile")

    expect(stable.textContent).toBe("你好，")
    expect(volatile.textContent).toBe("今天天气")
    // 语义 token：stable 取正文色、volatile 取灰色（`v2 styles/theme.css` 的 text-text-* 孪生）。
    expect(缺哪些(stable.className, ["text-v2-text-text-base"])).toEqual([])
    expect(缺哪些(volatile.className, ["text-v2-text-text-muted"])).toEqual([])
    expect(取槽(宿主, "voice-preview-status").textContent).toBe("Listening…")
  })

  test("计时按 `mm:ss` 显示，等宽数字（`elapsedMs` 是本组件的入参）", () => {
    const { 宿主 } = 挂({ elapsedMs: 65_000 })
    const 计时 = 取槽(宿主, "voice-preview-timer")

    expect(计时.textContent).toBe("01:05")
    expect(缺哪些(计时.className, ["tabular-nums"])).toEqual([])
  })
})

describe("`aria-live` 只播 stable，volatile 不进播报区", () => {
  test("[FR-007] 恰有一个 polite 播报区，内容逐字等于 stable；volatile 在它外面且 `aria-hidden`", () => {
    const { 宿主 } = 挂({ stable: "已经定的", volatile: "还在变" })
    const 播报区 = 宿主.querySelectorAll<HTMLElement>("[aria-live='polite']")
    const volatile = 取槽(宿主, "voice-preview-volatile")

    expect(播报区.length).toBe(1)
    expect(播报区[0].textContent).toBe("已经定的")
    expect(播报区[0].contains(volatile)).toBe(false)
    expect(volatile.getAttribute("aria-hidden")).toBe("true")
    // 对照：volatile 确实渲染出了字（上面那条「不在播报区」才有意义）。
    expect(volatile.textContent).toBe("还在变")
  })
})

describe("40px 高与红色呼吸点（结构口径；真几何归 T017 浏览器 e2e）", () => {
  test("根节点带 `h-10`（= 2.5rem = 40px）", () => {
    const { 宿主 } = 挂()

    expect(缺哪些(取槽(宿主, "voice-preview-strip").className, ["h-10"])).toEqual([])
  })

  test("呼吸点取红色状态 token（FR-006），不是品牌金", () => {
    const { 宿主 } = 挂()
    const 点 = 取槽(宿主, "voice-preview-dot")

    expect(缺哪些(点.className, ["bg-v2-state-fg-danger"])).toEqual([])
    expect(点.className.split(/\s+/)).not.toContain("bg-v2-icon-icon-accent")
  })
})

describe("FR-006：文本变化后自动滚到最新内容", () => {
  test("stable / volatile 更新后，文本容器的 `scrollLeft` 等于 `scrollWidth`", async () => {
    const [稳定, 设稳定] = createSignal("第一段")
    const [可变, 设可变] = createSignal("尾一")
    const 宿主 = 挂响应式(() => ({
      phase: "recording",
      stable: 稳定(),
      volatile: 可变(),
      elapsedMs: 0,
      onCancel: () => {},
    }))
    const 容器 = 取槽(宿主, "voice-preview-text")

    // happy-dom 无布局引擎 ⇒ `scrollWidth` 恒 0。桩一个固定内容宽，观测 effect 的滚动副作用。
    Object.defineProperty(容器, "scrollWidth", { configurable: true, get: () => 480 })
    容器.scrollLeft = 0

    设稳定("第一段变长了")
    设可变("尾二")
    await 歇两拍()

    expect(容器.scrollLeft).toBe(480)
  })
})

describe("props 更新后重渲染（signal 驱动）", () => {
  test("stable / volatile / elapsedMs 变化后，DOM 文本与计时都跟着变", async () => {
    const [稳定, 设稳定] = createSignal("第一段")
    const [可变, 设可变] = createSignal("尾一")
    const [毫秒, 设毫秒] = createSignal(0)
    const 宿主 = 挂响应式(() => ({
      phase: "recording",
      stable: 稳定(),
      volatile: 可变(),
      elapsedMs: 毫秒(),
      onCancel: () => {},
    }))

    expect(取槽(宿主, "voice-preview-stable").textContent).toBe("第一段")
    expect(取槽(宿主, "voice-preview-volatile").textContent).toBe("尾一")
    expect(取槽(宿主, "voice-preview-timer").textContent).toBe("00:00")

    设稳定("第二段")
    设可变("尾二")
    设毫秒(65_000)
    await 歇两拍()

    expect(取槽(宿主, "voice-preview-stable").textContent).toBe("第二段")
    expect(取槽(宿主, "voice-preview-volatile").textContent).toBe("尾二")
    expect(取槽(宿主, "voice-preview-timer").textContent).toBe("01:05")
  })
})

describe("文案走 i18n（不硬编码中文或英文）", () => {
  test("en locale 取英文词典", () => {
    const { 宿主 } = 挂()

    expect(取槽(宿主, "voice-preview-status").textContent).toBe("Listening…")
    expect(取钮(宿主, "Cancel voice input").getAttribute("aria-label")).toBe("Cancel voice input")
  })

  test("zh locale 取中文词典（期望值从 dict 取，不写第二份字面量）", async () => {
    await loadLocaleDict("zh")
    const { 宿主 } = 挂({}, "zh")

    expect(取槽(宿主, "voice-preview-status").textContent).toBe(中文词典["voice.preview.listening"])
    expect(取钮(宿主, 中文词典["voice.preview.cancel"]).getAttribute("aria-label")).toBe(
      中文词典["voice.preview.cancel"],
    )
  })
})

describe("finalizing：丢掉半成品，但组件仍在等 `session.closed`", () => {
  test("stable / volatile 都清空、状态换成 `voice.preview.finalizing`，取消按钮仍在", () => {
    const { 宿主 } = 挂({ phase: "finalizing", stable: "上一段半成品", volatile: "还没定" })

    expect(有槽(宿主, "voice-preview-strip")).toBe(true)
    expect(取槽(宿主, "voice-preview-stable").textContent).toBe("")
    expect(取槽(宿主, "voice-preview-volatile").textContent).toBe("")
    expect(宿主.querySelector("[aria-live='polite']")?.textContent).toBe("")
    expect(取槽(宿主, "voice-preview-status").textContent).toBe("Finishing…")
    expect(宿主.querySelector("button[aria-label='Cancel voice input']") !== null).toBe(true)
  })
})

describe("取消入口（FR-012）：原生 button、键盘可达、点一次回调恰好一次", () => {
  test("是 `button[type=button]`、可聚焦、`aria-label` 走 i18n，未点时一次都不调", () => {
    const { 宿主, 取消次数 } = 挂()
    const 钮 = 取钮(宿主, "Cancel voice input")

    expect(钮.tagName).toBe("BUTTON")
    expect(钮.type).toBe("button")
    expect(钮.tabIndex >= 0).toBe(true)
    钮.focus()
    expect(document.activeElement === 钮).toBe(true)
    expect(取消次数()).toBe(0)
  })

  test("点击 ⇒ 回调恰好一次", () => {
    const { 宿主, 取消次数 } = 挂()

    取钮(宿主, "Cancel voice input").click()
    expect(取消次数()).toBe(1)
  })
})
