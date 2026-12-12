/**
 * 把一段文本插入 contenteditable 编辑器的当前光标处。
 *
 * 这是「插入文本到编辑器」配方的**唯一出处**（`LEARNINGS #002-06`：同一前提单一出处）：
 * `interaction.ts` 的 `onPaste` 调它，后续语音转写落地（T009）也调它——粘贴与转写
 * 必须走同一条路径、同一组回退，否则两条链路会各修各的。
 *
 * 行为与重构前 `onPaste` 里的内联版逐字等价：
 * 1. 空文本：不动，返回 `false`；
 * 2. 浏览器有 `execCommand` 且 `insertText` 成功：用它（保留浏览器原生撤销栈），返回 `true`；
 * 3. 否则走 Range 回退：在选区处替换/插入文本节点，把光标收在插入内容之后，
 *    再派发一个 `input` 事件（`bubbles: true`，`data` 为插入文本）让上层同步草稿。
 *
 * @returns 是否插入成功（空文本、选区不在编辑器内、没有可用选区都算失败）
 */
export function insertPromptInputText(target: HTMLElement, text: string, inputType: string): boolean {
  if (!text) return false
  if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return true
  const selection = window.getSelection()
  if (!(target instanceof HTMLElement) || !selection?.rangeCount || !target.contains(selection.anchorNode)) return false
  const range = selection.getRangeAt(0)
  range.deleteContents()
  const node = document.createTextNode(text)
  range.insertNode(node)
  range.setStartAfter(node)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
  target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data: text }))
  return true
}
