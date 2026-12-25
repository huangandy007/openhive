import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { VoiceProofreadStrip } from "./voice-proofread-strip"
import type { ProofreadPhase } from "./types"

/**
 * 40px 校对状态带（025 扩展，2026-12-13）。
 *
 * 它解决的是「用户看不见系统在改我的字」：语音收尾后，预览带那一格换成校对状态。
 * 判据全是结构（`LEARNINGS #005-32`）：四个相位各自的文案、根节点 `h-10`、
 * `aria-live`、以及「没有相位就什么都不画」。
 *
 * ⚠️ happy-dom 没有 CSS 引擎 ⇒ 40px 只能断类名；真几何归真栈验收。
 */

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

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

function 挂(phase: ProofreadPhase | "unavailable" | undefined, locale: Locale = "en", text?: string) {
  return 挂到(
    () =>
      text === undefined ? <VoiceProofreadStrip phase={phase} /> : <VoiceProofreadStrip phase={phase} text={text} />,
    locale,
  )
}

const 槽 = (宿主: HTMLElement, 名: string) => 宿主.querySelector<HTMLElement>(`[data-slot='${名}']`)

/** 「有没有」一律断布尔，不把渲染过的节点当实得值（`LEARNINGS #013-12`）。 */
const 有槽 = (宿主: HTMLElement, 名: string) => 槽(宿主, 名) !== null

function 取槽(宿主: HTMLElement, 名: string): HTMLElement {
  expect(有槽(宿主, 名)).toBe(true)
  const 元素 = 槽(宿主, 名)
  if (元素 === null) throw new Error(`缺少 [data-slot='${名}']`)
  return 元素
}

const 缺哪些 = (串: string, 全是: readonly string[]) => 全是.filter((名) => !串.split(/\s+/).includes(名))

describe("校对状态带", () => {
  test("checking：状态带在 DOM 里，40px，文案说明期间编辑会跳过", () => {
    const 宿主 = 挂("checking")
    const 带 = 取槽(宿主, "voice-proofread-strip")

    expect(缺哪些(带.className, ["h-10", "flex", "w-full", "shrink-0", "border-y", "px-3"])).toEqual([])
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("Proofreading… (editing now will skip it)")
  })

  test("aria-live=polite：状态变化会被读屏播报", () => {
    const 宿主 = 挂("checking")
    expect(取槽(宿主, "voice-proofread-strip").getAttribute("aria-live")).toBe("polite")
  })

  test("四个相位各有自己的文案（en）", () => {
    // 直接写成元组清单：`Record` 的键序不保证，且 `Object.entries` 要断言才能还原成
    // `ProofreadPhase`（断言就是噪音，清单本身已经把四个相位穷举了）。
    const 文案: Array<[ProofreadPhase, string]> = [
      ["checking", "Proofreading… (editing now will skip it)"],
      ["corrected", "Proofread applied. Press Ctrl+Z to undo."],
      ["skipped", "Proofread skipped; your original text is kept."],
      ["failed", "Proofread did not finish; your original text is kept."],
    ]
    for (const [phase, 期望] of 文案) {
      const 宿主 = 挂(phase)
      expect(取槽(宿主, "voice-proofread-status").textContent).toBe(期望)
    }
  })

  test("zh locale 取中文词典（期望值从 dict 取，不写第二份字面量）", async () => {
    await loadLocaleDict("zh")
    // 中文文案的逐字口径由 `i18n/voice.test.ts` 钉；这里只钉「组件确实走了词典」。
    expect(取槽(挂("checking", "zh"), "voice-proofread-status").textContent).toBe(中文词典["voice.proofread.checking"])
    expect(取槽(挂("corrected", "zh"), "voice-proofread-status").textContent).toBe(
      中文词典["voice.proofread.corrected"],
    )
  })

  test("没有相位 ⇒ 什么都不画（工具条那一格不被占）", () => {
    const 宿主 = 挂(undefined)
    expect(有槽(宿主, "voice-proofread-strip")).toBe(false)
    expect(宿主.textContent).toBe("")
  })

  test("相位由信号驱动时，更新后重渲染", async () => {
    const [相位, set相位] = createSignal<ProofreadPhase | undefined>("checking")
    const 宿主 = 挂到(() => <VoiceProofreadStrip phase={相位()} />)

    set相位("corrected")
    await Promise.resolve()
    await Promise.resolve()

    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("Proofread applied. Press Ctrl+Z to undo.")
  })

  test("传 text 时原样显示，不再走 voice.proofread.* 映射（结构不变）", () => {
    const 宿主 = 挂("failed", "en", "自定义校对失败文案")
    const 带 = 取槽(宿主, "voice-proofread-strip")

    expect(缺哪些(带.className, ["h-10", "flex", "w-full", "shrink-0", "border-y", "px-3"])).toEqual([])
    expect(带.getAttribute("aria-live")).toBe("polite")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("自定义校对失败文案")
  })

  test("unavailable 且传 text：原样显示文档侧固定中文", () => {
    const 宿主 = 挂("unavailable", "zh", "未校对：未选择模型，已保留原文")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe("未校对：未选择模型，已保留原文")
  })

  test("unavailable 未传 text：回退 voice.document.proofreadUnavailable（有词典取译文，缺键回退键名）", async () => {
    await loadLocaleDict("zh")
    const 词典 = 中文词典 as Record<string, string>
    const 期望 = 词典["voice.document.proofreadUnavailable"] ?? "voice.document.proofreadUnavailable"
    const 宿主 = 挂("unavailable", "zh")

    expect(取槽(宿主, "voice-proofread-strip").getAttribute("aria-live")).toBe("polite")
    expect(取槽(宿主, "voice-proofread-status").textContent).toBe(期望)
  })
})
