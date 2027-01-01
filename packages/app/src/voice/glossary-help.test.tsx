/**
 * 032 扩展 · 词表操作按钮的悬停说明（TooltipV2 共用组件）。
 *
 * 钉住：
 * - 三种说明（导出/导入/清理）标题与正文完整；
 * - 触发器由 TooltipV2 包裹，按钮不挂原生 `title`（单一提示源）；
 * - 提示卡片宽度受控（233px，与 144px 成黄金比）且行高 1.618；
 * - 额外提示（如未保存编辑时不可清理）能随内容显示。
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as zh } from "@/i18n/zh"
import { GlossaryHelpTooltip, 词表帮助提示宽度, 词表帮助行高, type GlossaryHelpKind } from "./glossary-help"

const 挂过的: Array<() => void> = []

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

beforeAll(async () => {
  await loadLocaleDict("zh")
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

const 歇 = (毫秒: number) => new Promise<void>((resolve) => setTimeout(resolve, 毫秒))

function 挂(kind: GlossaryHelpKind, extra?: string) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale="zh">
          <GlossaryHelpTooltip kind={kind} extra={extra}>
            <button type="button" data-slot="测试按钮">
              {kind}
            </button>
          </GlossaryHelpTooltip>
        </LanguageProvider>
      </PlatformProvider>
    ),
    宿主,
  )
  挂过的.push(() => {
    停()
    宿主.remove()
  })
  return 宿主
}

async function 悬停(宿主: HTMLElement) {
  const 按钮 = 宿主.querySelector<HTMLButtonElement>("[data-slot='测试按钮']")
  expect(按钮 !== null).toBe(true)
  const 触发器 = 按钮!.closest("[data-component='tooltip-v2-trigger']")
  expect(触发器 === null).toBe(false)
  触发器!.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }))
  await 歇(500)
  return document.querySelector<HTMLElement>("[data-component='tooltip-v2']")
}

describe("词表帮助说明 Tooltip", () => {
  test("导出/导入/清理三种说明齐全、触发器包裹且无原生 title", async () => {
    for (const kind of ["export", "import", "cleanup"] as const) {
      const 宿主 = 挂(kind)
      const 按钮 = 宿主.querySelector<HTMLButtonElement>("[data-slot='测试按钮']")!
      expect(按钮.closest("[data-component='tooltip-v2-trigger']") === null).toBe(false)
      expect(按钮.getAttribute("title") === null).toBe(true)
      const 提示 = await 悬停(宿主)
      expect(提示 === null).toBe(false)
      expect(提示!.textContent).toContain(zh[`voice.glossary.help.${kind}Title`])
      expect(提示!.textContent).toContain(zh[`voice.glossary.help.${kind}Body`])
      挂过的.pop()!()
      document.body.innerHTML = ""
    }
  })

  test("提示宽度 233px、行高 1.618：黄金分割比例且不超宽", async () => {
    expect(词表帮助提示宽度).toBe(233)
    expect(词表帮助行高).toBe(1.618)
    expect(Math.abs(词表帮助提示宽度 / 144 - 词表帮助行高)).toBeLessThan(0.001)

    const 宿主 = 挂("import")
    const 提示 = await 悬停(宿主)
    expect(提示 === null).toBe(false)
    expect(提示!.style.width).toBe("233px")
    expect(提示!.style.maxWidth).toBe("calc(100vw - 24px)")
    expect(Number(提示!.style.lineHeight)).toBeCloseTo(1.618, 3)
    expect(提示!.style.whiteSpace).toBe("normal")
  })

  test("未保存编辑时清理说明附带额外提示", async () => {
    const 宿主 = 挂("cleanup", zh["voice.glossary.cleanupDirty"])
    const 提示 = await 悬停(宿主)
    expect(提示 === null).toBe(false)
    expect(提示!.textContent).toContain(zh["voice.glossary.cleanupDirty"])
  })
})
