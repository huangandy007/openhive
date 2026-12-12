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
 * ## 语音路径的撤销边界（025 T019 / FR-010）
 *
 * Chromium 会把打字合并窗口内连续的 `execCommand("insertText")` 并进**同一个**撤销组：
 * 两段语音 final 背靠背插入后，一次 `Ctrl+z` 会把两段一起删掉（T010 评审在真 Chromium 1234
 * 实测）。浏览器没有公开的「结束当前撤销组」API；最小副作用的可行做法是**在插入成功后
 * 于光标处插入一个空文本节点**（结构性 no-op：`textContent` 不变、光标不动），下一段插入
 * 就落在新的合并窗口里，于是每段 final 各自一步可撤销。
 *
 * ⚠️ 2026-12-13 本机 Chromium 1234 实测：`splitText`（brief 里的候选方案 A）在
 * 「光标已在节点末尾」时**并不能**打断合并（两次撤销仍一次删两段）；在节点中间切分还会
 * 把光标挪错、下一段插到错误位置。空文本节点与「重置同一选区」都能得到逐段撤销，
 * 这里选前者：只依赖结构性 no-op，不依赖 `selectionchange` 的时序。
 *
 * 只在语音路径（`inputType === "insertText"`，T009 队列固定用它）生效：粘贴用的是
 * `insertFromPaste`，行为保持不变。`LEARNINGS #005-32`：撤销栈只能在真浏览器里验，
 * 这里的结构契约由 happy-dom 单测钉，撤销分层由 e2e 场景 3b 钉。
 *
 * @returns 是否插入成功（空文本、选区不在编辑器内、没有可用选区都算失败）
 */
export function insertPromptInputText(target: HTMLElement, text: string, inputType: string): boolean {
  if (!text) return false
  if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) {
    // 语音 final 的 inputType；粘贴是 `insertFromPaste`，两者在调用侧就分开了。
    if (inputType === "insertText") 建立撤销边界(target)
    return true
  }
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

/**
 * 在光标处插入一个空文本节点，打断 Chromium 的 typing 撤销合并窗口。
 *
 * 只做结构变化：新节点没有内容，`textContent` 不变；光标仍停在插入点之后，
 * 所以上层 `onInput` / 草稿同步读到的文本与光标位置都不变。拿不到可用选区
 * （例如选区不在编辑器内）时**什么都不做**——宁可这一段与下一段合并撤销，
 * 也不制造额外空撤销步。
 */
function 建立撤销边界(target: HTMLElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount) return
  const range = selection.getRangeAt(0)
  if (!range.collapsed || !target.contains(range.startContainer)) return
  try {
    range.insertNode(document.createTextNode(""))
  } catch {
    // 选区失效时忽略：插入本身已经成功，撤销边界是尽力而为。
  }
}
