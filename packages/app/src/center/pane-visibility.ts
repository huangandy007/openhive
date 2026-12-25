import { createContext, useContext } from "solid-js"

/**
 * 中栏某一栏的可见性（030 FR-016）。
 *
 * 右栏收起时 `CenterSplit` 只把那一栏 `display:none`、**不摘节点**（文件/PDF 状态不重读），
 * 而分屏变化也必须取消该视图里的录音/在途校对。因此由 `CenterContent` 把「自己在哪一栏、
 * 是否分屏、此刻可不可见」经 context 交给视图，视图再交给 `DocumentVoice`；不靠卸载。
 *
 * 裸挂视图（组件测试 / 非中栏入口）没有 Provider ⇒ `usePaneVisibility()` 返回 `undefined`，
 * 调用方按「可见、无分屏」处理，行为与引入本 context 之前一致。
 */
export interface PaneVisibility {
  /** 本内容区所在栏（0 左/上、1 右/下）。保留供调用方区分左右栏；当前语音生命周期只消费 split/visible。 */
  pane(): 0 | 1
  /** 中栏当前是否分屏。 */
  split(): boolean
  /** 本栏此刻是否可见（右栏收起时 pane 1 为 false）。 */
  visible(): boolean
}

export const PaneVisibilityContext = createContext<PaneVisibility>()

export function usePaneVisibility(): PaneVisibility | undefined {
  return useContext(PaneVisibilityContext)
}
