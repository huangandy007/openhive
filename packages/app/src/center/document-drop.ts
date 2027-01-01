/**
 * 中栏分屏 · 跨栏把选中文字拖进另一栏 `.md/.txt` 编辑框的共用协议。
 *
 * 两条来源链路都收口到这里：
 * 1. 原生拖拽（文档编辑/预览选区、表格 TSV、案件卡片等）自带 `text/plain`，目标编辑框的
 *    `onDrop` 直接朗读并走自己的插入出口；
 * 2. `看板.html` 的 iframe 选区桥取消了原生拖拽，只给父文档坐标；父文档用
 *    `匹配可编辑文档目标` 找到松手点下的编辑框，再 `派发文档插入` 让目标视图自己插入
 *    （不直接改 `textarea.value`，保证草稿/自动保存/冲突检测走原链路）。
 */

/** 由 HTML 拖拽桥在目标编辑框上派发的自定义事件名。 */
export const 文档插入事件 = "openhive-document-insert-text"

/** `.md/.txt` 编辑态正文框的选择器（`richtext-view.tsx` 的稳定槽位）。 */
export const 文档编辑框选择器 = "[data-slot='richtext-editor']"

export interface 可编辑文档目标 {
  readonly 元素: HTMLTextAreaElement
  readonly 矩形: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
}

/**
 * 命中松手点下方的可编辑文档编辑框。
 *
 * 只认：编辑态才渲染的 richtext editor、非只读/禁用、可见矩形（宽高 > 0）、点落在矩形内。
 * 隐藏的重复树（右栏收起时仍挂载）矩形为 0，不会被命中。
 */
export function 匹配可编辑文档目标(x: number, y: number): 可编辑文档目标 | undefined {
  if (typeof document === "undefined") return undefined
  const 框们 = Array.from(document.querySelectorAll<HTMLTextAreaElement>(文档编辑框选择器))
  let 命中: 可编辑文档目标 | undefined
  for (const 元素 of 框们) {
    if (元素.disabled || 元素.readOnly) continue
    const 矩形 = 元素.getBoundingClientRect()
    if (矩形.width <= 0 || 矩形.height <= 0) continue
    if (x < 矩形.left || x >= 矩形.right || y < 矩形.top || y >= 矩形.bottom) continue
    命中 = {
      元素,
      矩形: { left: 矩形.left, top: 矩形.top, width: 矩形.width, height: 矩形.height },
    }
  }
  return 命中
}

/** 在目标编辑框上派发插入事件；空白文本一个字都不发。 */
export function 派发文档插入(元素: HTMLElement, 文本: string): boolean {
  if (文本.trim() === "") return false
  return 元素.dispatchEvent(
    new CustomEvent(文档插入事件, { detail: { text: 文本 }, bubbles: false, cancelable: true }),
  )
}

/** 读目标视图派发的插入事件载荷；不是本协议 / 空白文本一律 undefined。 */
export function 取文档插入文本(事件: Event): string | undefined {
  if (!(事件 instanceof CustomEvent)) return undefined
  const 细节: unknown = 事件.detail
  if (typeof 细节 !== "object" || 细节 === null || !("text" in 细节)) return undefined
  const 文本 = 细节.text
  if (typeof 文本 !== "string" || 文本.trim() === "") return undefined
  return 文本
}
