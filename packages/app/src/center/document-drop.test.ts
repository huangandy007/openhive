import { afterEach, describe, expect, test } from "bun:test"
import {
  匹配可编辑文档目标,
  取文档插入文本,
  文档插入事件,
  派发文档插入,
} from "./document-drop"

const 挂过的: Element[] = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!.remove()
})

function 造编辑框(矩形: { left: number; top: number; width: number; height: number }, 选项: { readOnly?: boolean; disabled?: boolean } = {}) {
  const 框 = document.createElement("textarea")
  框.setAttribute("data-slot", "richtext-editor")
  if (选项.readOnly) 框.readOnly = true
  if (选项.disabled) 框.disabled = true
  㐼矩形(框, 矩形)
  document.body.appendChild(框)
  挂过的.push(框)
  return 框
}

function 㐼矩形(el: HTMLElement, 矩形: { left: number; top: number; width: number; height: number }) {
  el.getBoundingClientRect = () =>
    ({
      ...矩形,
      x: 矩形.left,
      y: 矩形.top,
      right: 矩形.left + 矩形.width,
      bottom: 矩形.top + 矩形.height,
      toJSON: () => ({}),
    }) as DOMRect
}

describe("跨栏文档拖放协议", () => {
  test("匹配可编辑文档目标：点落在可见编辑框矩形内才命中；只读/禁用/零矩形不命中", () => {
    const 框 = 造编辑框({ left: 400, top: 100, width: 300, height: 200 })

    expect(匹配可编辑文档目标(400, 100)?.元素).toBe(框)
    expect(匹配可编辑文档目标(699, 299)?.元素).toBe(框)
    expect(匹配可编辑文档目标(399, 100)).toBeUndefined()
    expect(匹配可编辑文档目标(700, 299)).toBeUndefined()
    expect(匹配可编辑文档目标(500, 50)).toBeUndefined()

    // 不可编辑/不可见的不算落点
    框.readOnly = true
    expect(匹配可编辑文档目标(450, 150)).toBeUndefined()
    框.readOnly = false
    框.disabled = true
    expect(匹配可编辑文档目标(450, 150)).toBeUndefined()
    框.disabled = false
    框.style.display = "none"
    Object.defineProperty(框, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }),
    })
    expect(匹配可编辑文档目标(450, 150)).toBeUndefined()
  })

  test("派发/解析文档插入事件：只收非空白文本，空白不发事件", () => {
    const 框 = 造编辑框({ left: 0, top: 0, width: 100, height: 100 })
    const 收到: string[] = []
    const 监听 = (事件: Event) => {
      const 文本 = 取文档插入文本(事件)
      if (文本 !== undefined) 收到.push(文本)
    }
    框.addEventListener(文档插入事件, 监听)

    expect(派发文档插入(框, "选中的文字")).toBe(true)
    expect(派发文档插入(框, "   ")).toBe(false)
    expect(收到).toEqual(["选中的文字"])

    框.removeEventListener(文档插入事件, 监听)
    expect(派发文档插入(框, "没人听的事件")).toBe(true)
    expect(收到).toEqual(["选中的文字"])
  })

  test("取文档插入文本：非自定义事件/缺字段/空白/null 细节一律 undefined", () => {
    expect(取文档插入文本(new Event(文档插入事件))).toBeUndefined()
    expect(取文档插入文本(new CustomEvent(文档插入事件, { detail: { text: "  " } }))).toBeUndefined()
    expect(取文档插入文本(new CustomEvent(文档插入事件, { detail: { text: 42 } }))).toBeUndefined()
    expect(取文档插入文本(new CustomEvent(文档插入事件, { detail: null }))).toBeUndefined()
    expect(取文档插入文本(new CustomEvent(文档插入事件, { detail: { text: " 保留前后空白 " } }))).toBe(" 保留前后空白 ")
  })
})
