import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 英文词典 } from "@/i18n/en"
import { dict as 中文词典 } from "@/i18n/zh"
import { VoiceButton, type VoiceButtonProps } from "./voice-button"
import type { VoicePhase } from "./types"

/**
 * 麦克风按钮（025 T006 / US1 / FR-036）。
 *
 * ## 这一条真正在测什么
 *
 * ① **关闭态 DOM 里没有按钮**（`available === false` ⇒ `null`，FR-036）——用布尔比较钉，
 *    `toBeNull()` 在本仓 happy-dom 下出过假绿（`LEARNINGS #013-12`）；
 * ② `aria-pressed` 只在 `recording` 为 `true`，其余阶段一律 `false`；
 * ③ `aria-label` 走 i18n（en / zh 各钉一次，期望值从词典取）；
 * ④ 图标真的是 `microphone`（名字不在 `icon.tsx` 表里时 `Icon` 会静默回退 `plus`）；
 * ⑤ **键盘 Enter / Space 只触发一次**——见下方「键盘激活为什么手工补一次 click」。
 *
 * ## 键盘激活为什么手工补一次 click
 *
 * 组件本身**不挂 keydown**，Enter / Space 的激活是原生 `<button>` 的浏览器行为。
 * 实测（本机 bun 1.4.4 + happy-dom 20.12.0）happy-dom **不实现**这条默认激活：
 * 只 dispatch `keydown` 时 `click` 监听器一次都不会跑。所以用例按规范补一次 `click`
 * 来**模拟浏览器**：Enter 在 keydown、Space 在 keyup 产生一次 click。
 * 这样组件若画蛇添足挂了 `onKeyDown` 调 `onToggle`，计数会变成 2 ⇒ 这条正好守住「只触发一次」。
 *
 * ## 为什么必须包 `LanguageProvider`
 *
 * 文案走 `useLanguage().t(...)`；`createSimpleContext` 的 `use()` 无 provider 时**当场抛**
 * （先例 `session-docks.test.tsx:5,53`）。外层再套 `PlatformProvider`，因为 `LanguageProvider`
 * 的 `init` 里 `persisted(...)` 会取 `usePlatform()`。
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

function 挂(覆盖: Partial<VoiceButtonProps> = {}, locale: Locale = "en") {
  let 切换次数 = 0
  const props: VoiceButtonProps = {
    state: { phase: "idle" },
    available: true,
    onToggle: () => 切换次数++,
    ...覆盖,
  }
  const 宿主 = 挂到(() => <VoiceButton {...props} />, locale)
  return { 宿主, 切换次数: () => 切换次数 }
}

/** 信号驱动 props，用来钉「props 变了 DOM 跟着变」。 */
function 挂响应式(读取: () => VoiceButtonProps, locale: Locale = "en") {
  return 挂到(
    () => (
      <VoiceButton
        state={读取().state}
        available={读取().available}
        disabled={读取().disabled}
        hint={读取().hint}
        onToggle={() => 读取().onToggle()}
      />
    ),
    locale,
  )
}

/** 「有 / 没有」一律断**布尔**（`LEARNINGS #013-12`：`toBeNull()` 在本仓出过假绿）。 */
const 有按钮 = (宿主: HTMLElement) => 宿主.querySelector("button") !== null

function 取按钮(宿主: HTMLElement): HTMLButtonElement {
  expect(有按钮(宿主)).toBe(true)
  const 钮 = 宿主.querySelector<HTMLButtonElement>("button")
  if (钮 === null) throw new Error("缺少 button")
  return 钮
}

/** 让 Solid 的渲染队列跑完（同 `session-docks.test.tsx` 的等法）。 */
const 歇两拍 = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * 模拟浏览器对原生 `<button>` 的默认键盘激活：
 * Enter 在 keydown、Space 在 keyup 各产生**一次** click（W3C HTML 激活行为）。
 * happy-dom 不实现它，所以手工补；补的这一次正好把「组件自己又加一遍 keydown」暴露成 2 次。
 */
function 键盘激活(钮: HTMLButtonElement, 键: "Enter" | " ") {
  const 按下 = new KeyboardEvent("keydown", { key: 键, bubbles: true, cancelable: true })
  if (!钮.dispatchEvent(按下)) return // 被 preventDefault ⇒ 浏览器不会激活
  if (键 === "Enter") {
    钮.click()
    return
  }
  const 抬起 = new KeyboardEvent("keyup", { key: 键, bubbles: true, cancelable: true })
  if (钮.dispatchEvent(抬起)) 钮.click()
}

describe("FR-036：关闭态 DOM 里不渲染按钮", () => {
  test("[FR-036] `available=false` ⇒ 连 button 都没有（布尔比较）", () => {
    const { 宿主 } = 挂({ available: false })

    expect(有按钮(宿主)).toBe(false)
    // 对照：同一套工厂在 available=true 下确实渲染了按钮，上面那条「没有」才有意义。
  })

  test("`available=true` ⇒ 恰好一个原生 button（对照组）", () => {
    const { 宿主 } = 挂({ available: true })

    expect(宿主.querySelectorAll("button").length).toBe(1)
    expect(取按钮(宿主).tagName).toBe("BUTTON")
  })

  test("`available` 由 false 变 true 才出现、变回 false 又消失（响应式，不是一次性判断）", async () => {
    const [可用, 设可用] = createSignal(false)
    const 宿主 = 挂响应式(() => ({ state: { phase: "idle" }, available: 可用(), onToggle: () => {} }))

    expect(有按钮(宿主)).toBe(false)
    设可用(true)
    await 歇两拍()
    expect(有按钮(宿主)).toBe(true)
    设可用(false)
    await 歇两拍()
    expect(有按钮(宿主)).toBe(false)
  })
})

describe("图标：真的是 `microphone`，不是回退的 `plus`", () => {
  test("按钮内恰有一个 svg 图标，`use` 指向 microphone sprite", () => {
    const { 宿主 } = 挂()
    const 钮 = 取按钮(宿主)
    const 图标 = 钮.querySelector("svg[data-slot='icon-svg']")
    const 引用 = 图标?.querySelector("use")?.getAttribute("href") ?? ""

    expect(图标 !== null).toBe(true)
    expect(引用.includes("microphone")).toBe(true)
    // 名字不在 `icon.tsx` 的表里时 `Icon` 静默回退 `plus`——显式排除这一种假通过。
    expect(引用.includes("-plus")).toBe(false)
  })

  test("按钮打的是 `IconButtonV2` 的标记（`data-component`）", () => {
    const { 宿主 } = 挂()

    expect(取按钮(宿主).getAttribute("data-component")).toBe("icon-button-v2")
  })
})

describe("aria-pressed：只在 recording 为 true", () => {
  test("recording ⇒ `aria-pressed=true`", () => {
    const { 宿主 } = 挂({ state: { phase: "recording" } })

    expect(取按钮(宿主).getAttribute("aria-pressed")).toBe("true")
  })

  const 非录音阶段: VoicePhase[] = ["idle", "requesting_permission", "connecting", "finalizing", "error"]
  for (const 相位 of 非录音阶段) {
    test(`phase=${相位} ⇒ \`aria-pressed=false\``, () => {
      const { 宿主 } = 挂({ state: { phase: 相位 } })

      expect(取按钮(宿主).getAttribute("aria-pressed")).toBe("false")
    })
  }

  test("phase 变化驱动 aria-pressed（idle → recording → finalizing）", async () => {
    const [相位, 设相位] = createSignal<VoicePhase>("idle")
    const 宿主 = 挂响应式(() => ({ state: { phase: 相位() }, available: true, onToggle: () => {} }))

    expect(取按钮(宿主).getAttribute("aria-pressed")).toBe("false")
    设相位("recording")
    await 歇两拍()
    expect(取按钮(宿主).getAttribute("aria-pressed")).toBe("true")
    设相位("finalizing")
    await 歇两拍()
    expect(取按钮(宿主).getAttribute("aria-pressed")).toBe("false")
  })
})

describe("aria-label：走 i18n，recording 换成「结束」", () => {
  test("[FR-001] en：idle 是 `voice.button.label`，recording 是 `voice.button.stop`", () => {
    const idle = 挂({ state: { phase: "idle" } })
    const recording = 挂({ state: { phase: "recording" } })

    expect(取按钮(idle.宿主).getAttribute("aria-label")).toBe("Voice input")
    expect(取按钮(recording.宿主).getAttribute("aria-label")).toBe("Stop voice input")
  })

  test("zh：期望值从词典取，不写第二份字面量", async () => {
    await loadLocaleDict("zh")
    const idle = 挂({ state: { phase: "idle" } }, "zh")
    const recording = 挂({ state: { phase: "recording" } }, "zh")

    expect(取按钮(idle.宿主).getAttribute("aria-label")).toBe(中文词典["voice.button.label"])
    expect(取按钮(recording.宿主).getAttribute("aria-label")).toBe(中文词典["voice.button.stop"])
  })
})

describe("点击与键盘：回调恰好一次", () => {
  test("鼠标点击 ⇒ 一次", () => {
    const { 宿主, 切换次数 } = 挂()

    expect(切换次数()).toBe(0)
    取按钮(宿主).click()
    expect(切换次数()).toBe(1)
  })

  test("键盘 Enter ⇒ 一次（浏览器默认激活模拟）", () => {
    const { 宿主, 切换次数 } = 挂()

    键盘激活(取按钮(宿主), "Enter")
    expect(切换次数()).toBe(1)
  })

  test("键盘 Space ⇒ 一次（浏览器默认激活模拟）", () => {
    const { 宿主, 切换次数 } = 挂()

    键盘激活(取按钮(宿主), " ")
    expect(切换次数()).toBe(1)
  })

  test("原生 button：`type=button`、可聚焦（不是只挂 click 的 div）", () => {
    const { 宿主 } = 挂()
    const 钮 = 取按钮(宿主)

    expect(钮.type).toBe("button")
    expect(钮.tabIndex >= 0).toBe(true)
    钮.focus()
    expect(document.activeElement === 钮).toBe(true)
  })
})

describe("030 T015：disabled / hint（右栏单路采集互斥提示）", () => {
  const 忙 = 英文词典["voice.capture.busy"]

  test("[FR-018] 默认不传 disabled/hint：无 disabled、无 title、aria-label 仍是基础标签", () => {
    const { 宿主 } = 挂()
    const 钮 = 取按钮(宿主)

    expect(钮.disabled).toBe(false)
    expect(钮.getAttribute("disabled") === null).toBe(true)
    expect(钮.getAttribute("title") === null).toBe(true)
    expect(钮.getAttribute("aria-label")).toBe("Voice input")
  })

  test("[FR-017] disabled=true + hint：原生 disabled、title=hint、aria-label 含基础标签与提示；点击不触发", () => {
    const { 宿主, 切换次数 } = 挂({ disabled: true, hint: 忙 })
    const 钮 = 取按钮(宿主)

    expect(钮.disabled).toBe(true)
    expect(钮.getAttribute("disabled") !== null).toBe(true)
    expect(钮.getAttribute("title")).toBe(忙)
    expect(钮.getAttribute("aria-label")).toBe(`Voice input, ${忙}`)
    expect(钮.getAttribute("aria-label")!.includes(忙)).toBe(true)

    钮.click()
    钮.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(切换次数()).toBe(0)
  })

  test("[FR-017] disabled=true 且未传 hint：禁用但 title 为空、aria-label 仍是基础标签", () => {
    const { 宿主 } = 挂({ disabled: true })

    const 钮 = 取按钮(宿主)
    expect(钮.disabled).toBe(true)
    expect(钮.getAttribute("title") === null).toBe(true)
    expect(钮.getAttribute("aria-label")).toBe("Voice input")
  })

  test("[FR-017] zh：hint 用 voice.capture.busy，aria-label / title 逐字含「另一处正在语音输入」", async () => {
    await loadLocaleDict("zh")
    const { 宿主 } = 挂({ disabled: true, hint: 中文词典["voice.capture.busy"] }, "zh")
    const 钮 = 取按钮(宿主)

    expect(钮.getAttribute("title")).toBe("另一处正在语音输入")
    expect(钮.getAttribute("title")).toBe(中文词典["voice.capture.busy"])
    expect(钮.getAttribute("aria-label")).toBe(
      `${中文词典["voice.button.label"]}，${中文词典["voice.capture.busy"]}`,
    )
  })

  test("[FR-018] 传 hint 但未 disabled：保持原输出（基础 aria-label、无 title、可点击）", () => {
    const { 宿主, 切换次数 } = 挂({ hint: 忙 })
    const 钮 = 取按钮(宿主)

    expect(钮.disabled).toBe(false)
    expect(钮.getAttribute("title") === null).toBe(true)
    expect(钮.getAttribute("aria-label")).toBe("Voice input")
    钮.click()
    expect(切换次数()).toBe(1)
  })

  test("[FR-017] disabled 由 true 变 false：恢复可点击（响应式）", async () => {
    const [禁用, 设禁用] = createSignal(true)
    let 次数 = 0
    const 宿主 = 挂响应式(() => ({
      state: { phase: "idle" },
      available: true,
      disabled: 禁用(),
      hint: 忙,
      onToggle: () => 次数++,
    }))

    expect(取按钮(宿主).disabled).toBe(true)
    取按钮(宿主).click()
    expect(次数).toBe(0)

    设禁用(false)
    await 歇两拍()
    expect(取按钮(宿主).disabled).toBe(false)
    expect(取按钮(宿主).getAttribute("aria-label")).toBe("Voice input")
    取按钮(宿主).click()
    expect(次数).toBe(1)
  })
})
