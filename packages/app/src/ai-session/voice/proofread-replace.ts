/**
 * 把校对结果**原地替换**回编辑器（025 扩展，2026-12-13）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 什么时候允许动用户已经看到的文字
 *
 * 只有两条同时成立才替换：
 * 1. 编辑器内容**仍是发起校对时的快照**——期间用户打了字、删了字，就整批放弃；
 * 2. 本轮定稿拼起来的原文在快照里**恰好出现一次**——出现两次就不知道该改哪一处。
 *
 * 替换不是自己拼 DOM：把那段原文选中，交给 T001 的 `insertPromptInputText`
 * （`inputType="insertText"`，保留浏览器撤销栈），与语音 final 落地走同一条配方
 * （`#002-06`：同一件事不写第二份）。
 *
 * ## 已知边界
 *
 * - `corrected` 为空串时不动：插入配方拒绝空文本，删一段这种事不為它开第二条路径；
 * - 文本节点里的提及元素（`contenteditable=false`）也算进 `textContent`；语音原文是纯中文，
 *   正常不会跨过它——真跨了会由「恰好出现一次」与选区替换兜底成一次可见的异常，而不是静默改坏。
 */

export type ReplaceInsert = (root: HTMLElement, text: string, inputType: string) => boolean

export interface ReplaceProofreadInput {
  readonly root: HTMLElement
  /** 发起校对那一刻的 `root.textContent`。 */
  readonly snapshot: string
  /** 本轮语音定稿拼接（按插入顺序、无分隔）。 */
  readonly raw: string
  /** 模型给的校对结果。 */
  readonly corrected: string
  readonly insert: ReplaceInsert
}

/** 返回 `片段` 在 `文本` 里唯一出现的位置；出现 0 次或 2 次以上都是 `undefined`。 */
function 唯一定位(文本: string, 片段: string): number | undefined {
  const 第一 = 文本.indexOf(片段)
  if (第一 === -1) return undefined
  return 文本.indexOf(片段, 第一 + 1) === -1 ? 第一 : undefined
}

/** `片段`（非空）在 `文本` 里恰好出现一次。编排层用它**在调模型之前**挡掉必然替换不了的输入。 */
export function 含唯一片段(文本: string, 片段: string): boolean {
  return 片段 !== "" && 唯一定位(文本, 片段) !== undefined
}

/** 按文档顺序收集文本节点（等价于 `textContent` 的拼接顺序）。 */
function 文本节点(根: HTMLElement): Text[] {
  const walker = document.createTreeWalker(根, NodeFilter.SHOW_TEXT)
  const 节点: Text[] = []
  let 当前 = walker.nextNode()
  while (当前 !== null) {
    // SHOW_TEXT 只会给出文本节点；`instanceof` 让类型收窄与运行时判据同一处（不写 `as`）。
    if (当前 instanceof Text) 节点.push(当前)
    当前 = walker.nextNode()
  }
  return 节点
}

/**
 * 把拼接文本里的字符边界映射到 `(文本节点, 偏移)`。
 *
 * 边界恰好落在两个节点之间时取**前一个节点的末尾**——对 `Range` 来说与后一个节点的开头等价。
 */
function 映射(节点: readonly Text[], 位置: number): { node: Text; offset: number } | undefined {
  let 累计 = 0
  for (const 当前 of 节点) {
    if (位置 <= 累计 + 当前.data.length) return { node: 当前, offset: 位置 - 累计 }
    累计 += 当前.data.length
  }
  return undefined
}

export function 替换校对片段(input: ReplaceProofreadInput): boolean {
  const { root, snapshot, raw, corrected, insert } = input
  if (raw === "" || corrected === "" || corrected === raw) return false
  if ((root.textContent ?? "") !== snapshot) return false

  const 起点 = 唯一定位(snapshot, raw)
  if (起点 === undefined) return false

  const 节点 = 文本节点(root)
  const 起 = 映射(节点, 起点)
  const 止 = 映射(节点, 起点 + raw.length)
  if (起 === undefined || 止 === undefined) return false

  const selection = window.getSelection()
  if (!selection) return false
  const range = document.createRange()
  range.setStart(起.node, 起.offset)
  range.setEnd(止.node, 止.offset)
  selection.removeAllRanges()
  selection.addRange(range)

  return insert(root, corrected, "insertText")
}
