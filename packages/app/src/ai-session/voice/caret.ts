/**
 * 语音定稿插入前，保证编辑器里有可用光标（025 T009 修订，2026-12-13）。
 *
 * ## 为什么需要
 *
 * 真实浏览器实测（3012 + 真 Chromium）：
 * - 用户先点输入框再点麦克风 ⇒ 选区留在编辑器里，插入正常；
 * - 用户**没点输入框**、直接点麦克风 ⇒ `document.activeElement` 是按钮，
 *   `Selection.anchorNode` 是 `BODY`。
 *
 * 而 `insertPromptInputText` 的两条路径都要求选区在目标编辑器内：
 * `execCommand` 需要编辑器聚焦，Range 回退要求 `target.contains(anchorNode)`。
 * 结果就是 final 已经正确到达，却只能弹「文字插入失败，已保留识别结果，可手动复制」。
 *
 * ## 语义
 *
 * - **有可用光标就一点不动**（保持「插入到当前光标处」，FR-011），只补一次聚焦；
 * - 没有光标时才聚焦编辑器，并把光标放到内容末尾——不猜用户想插在哪，
 *   但保证说完的话一定落地（「好用易用爱用」优先于「失败后让用户手动复制」）。
 */
export function ensureCaretInEditor(editor: HTMLElement): void {
  const selection = window.getSelection()
  const hasCaret =
    selection !== null && selection.rangeCount > 0 && editor.contains(selection.anchorNode)
  if (hasCaret) {
    if (document.activeElement !== editor) editor.focus()
    return
  }
  editor.focus()
  const range = document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
  if (selection === null) return
  selection.removeAllRanges()
  selection.addRange(range)
}
