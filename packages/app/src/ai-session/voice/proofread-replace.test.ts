/**
 * 把校对结果**原地替换**回编辑器（025 扩展，2026-12-13）。
 *
 * 方案 B 的护栏全在这一层：
 * 1. 编辑器内容必须还是发起校对时的快照——期间用户打了字就**一个字都不动**；
 * 2. 本轮定稿拼起来的原文必须在快照里**恰好出现一次**——不然不知道该改哪一处；
 * 3. 替换走 T001 的插入配方（`insertPromptInputText`，`inputType="insertText"`），
 *    不另写第二份 DOM 编辑逻辑（`#002-06`）。
 *
 * DOM 结构由 happy-dom 搭；插入动作注入替身，断言它收到的选区就是那段原文。
 */

import { describe, expect, test } from "bun:test"
import { 替换校对片段 } from "./proofread-replace"

function 编辑器(...段: string[]): HTMLElement {
  const root = document.createElement("div")
  root.contentEditable = "true"
  for (const 文 of 段) {
    const span = document.createElement("span")
    span.textContent = 文
    root.appendChild(span)
  }
  document.body.appendChild(root)
  return root
}

function 替身(结果 = true) {
  const 调用: Array<{ root: HTMLElement; text: string; inputType: string; 选中的: string }> = []
  return {
    调用,
    insert: (root: HTMLElement, text: string, inputType: string) => {
      调用.push({ root, text, inputType, 选中的: window.getSelection()?.toString() ?? "" })
      return 结果
    },
  }
}

const 原文 = "现代工作的特点是肌肤持续不断的上下文切换。"

describe("校对结果原地替换", () => {
  test("快照之后用户改过字 ⇒ false，插入一次都不调", () => {
    const root = 编辑器(原文)
    const { insert, 调用 } = 替身()
    root.textContent = `${原文}（补一句）`

    expect(替换校对片段({ root, snapshot: 原文, raw: 原文, corrected: "现代工作的特点是几乎持续不断的上下文切换。", insert })).toBe(false)
    expect(调用).toHaveLength(0)
  })

  test("原文在编辑器里出现两次 ⇒ false（不知道改哪一处）", () => {
    const root = 编辑器(原文, 原文)
    const { insert, 调用 } = 替身()

    expect(替换校对片段({ root, snapshot: `${原文}${原文}`, raw: 原文, corrected: "改", insert })).toBe(false)
    expect(调用).toHaveLength(0)
  })

  test("原文根本找不到 ⇒ false", () => {
    const root = 编辑器("别的话。")
    const { insert, 调用 } = 替身()

    expect(替换校对片段({ root, snapshot: "别的话。", raw: 原文, corrected: "改", insert })).toBe(false)
    expect(调用).toHaveLength(0)
  })

  test("校对结果与原文相同 ⇒ false（无事可做）", () => {
    const root = 编辑器(原文)
    const { insert, 调用 } = 替身()

    expect(替换校对片段({ root, snapshot: 原文, raw: 原文, corrected: 原文, insert })).toBe(false)
    expect(调用).toHaveLength(0)
  })

  test("唯一命中 ⇒ 选中那段原文，按 insertText 交一次替换", () => {
    const root = 编辑器(原文)
    const { insert, 调用 } = 替身()

    const 结果 = 替换校对片段({
      root,
      snapshot: 原文,
      raw: 原文,
      corrected: "现代工作的特点是几乎持续不断的上下文切换。",
      insert,
    })

    expect(结果).toBe(true)
    expect(调用).toHaveLength(1)
    expect(调用[0]?.root).toBe(root)
    expect(调用[0]?.text).toBe("现代工作的特点是几乎持续不断的上下文切换。")
    expect(调用[0]?.inputType).toBe("insertText")
    expect(调用[0]?.选中的).toBe(原文)
  })

  test("原文跨两个文本节点 ⇒ 选区仍恰好覆盖原文", () => {
    const root = 编辑器("现代工作的特点是", "肌肤持续不断的上下文切换。")
    const { insert, 调用 } = 替身()

    expect(
      替换校对片段({
        root,
        snapshot: 原文,
        raw: 原文,
        corrected: "现代工作的特点是几乎持续不断的上下文切换。",
        insert,
      }),
    ).toBe(true)
    expect(调用[0]?.选中的).toBe(原文)
  })

  test("插入替身返回失败 ⇒ 如实返回 false（调用方据此显示「保留原文」）", () => {
    const root = 编辑器(原文)
    const { insert } = 替身(false)

    expect(替换校对片段({ root, snapshot: 原文, raw: 原文, corrected: "改", insert })).toBe(false)
  })
})
