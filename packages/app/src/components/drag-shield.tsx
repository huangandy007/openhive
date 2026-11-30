import { createSignal, Show } from "solid-js"
import { Portal } from "solid-js/web"

type 拖拽方向 = "horizontal" | "vertical"

/**
 * 拖拽分隔条期间的**全屏遮罩**（2026-12-01 真栈定根因后的修法）。
 *
 * ## 为什么需要
 *
 * 上游 `ResizeHandle` 把 `mousemove` / `mouseup` 挂在**父文档**上，靠 mouseup 摘监听器。
 * 中栏 `看板.html` 是 `sandbox="allow-scripts"` 的 iframe：指针一进 iframe，父文档就收不到
 * 这两个事件 ⇒ 拖拽冻结（不跟手），mouseup 也丢在 iframe 里 ⇒ 监听器与 `body` 上的
 * `userSelect:none` / `overflow:hidden` 一起泄漏（松手后鼠标空移，面板还跟着动）。
 *
 * 真栈对照（同一 4203 节点重会话，两条唯一变量只差中栏文件）：
 * - 中栏 `.md`（无 iframe）：20 次 move 全到、mouseup 1 次、松手后宽度不变；
 * - 中栏 `看板.html`：20 次 move 只到 2 次、mouseup **0** 次、松手后空移鼠标宽度 560→440。
 *
 * ## 为什么不改上游
 *
 * 本项目第一号约束是「最小化与官方合并面」：`packages/ui` 的 `resize-handle.tsx` 是上游文件，
 * 改它每次同步都要解冲突。遮罩是**本侧新加的一层**，上游零改动。
 *
 * ## 用法
 *
 * 1. `const 盾 = useDragShield()`；
 * 2. 在**包含 `ResizeHandle` 的祖先**上挂 `onMouseDown={盾.onMouseDown}`
 *    （祖先冒泡在手柄自己的 mousedown 之后、同一轮事件派发内执行 ⇒ 下一次 mousemove 前遮罩已挂上）；
 * 3. 渲染 `<盾.Shield />`。
 *
 * 遮罩走 `Portal` 到 `document.body`：任何祖先的 `overflow:hidden` / `transform` 都裁不到它。
 * 松手（含窗口失焦）即撤，`body` 样式由上游自己的 mouseup 路径还原——遮罩只保证那个 mouseup
 * 能落在父文档里。
 */
export function useDragShield() {
  const [方向, set方向] = createSignal<拖拽方向>()

  const 收手 = () => {
    if (方向() === undefined) return
    set方向(undefined)
    document.removeEventListener("mouseup", 收手, true)
    window.removeEventListener("blur", onBlur)
  }

  /**
   * 拖到一半窗口失焦（Alt-Tab 等）：补一发 mouseup 让**上游自己**收尾（摘 document 监听器、
   * 还原 `body` 样式）。只撤遮罩不够——那会留下上游的监听器与 `userSelect:none`，回来一动鼠标
   * 面板还跟着变（与 iframe 那条是同一个泄漏）。合成事件不是「额外行为」，是这次拖拽的结束。
   */
  const onBlur = () => {
    if (方向() === undefined) return
    document.dispatchEvent(new MouseEvent("mouseup"))
  }

  /** 挂在祖先上：只有按在 `[data-component="resize-handle"]` 上才起遮罩，内容点击不受影响。 */
  const onMouseDown = (event: MouseEvent) => {
    if (方向() !== undefined) return
    const 目标 = event.target
    if (!(目标 instanceof Element)) return
    const 手柄 = 目标.closest<HTMLElement>('[data-component="resize-handle"]')
    if (!手柄) return
    set方向(手柄.dataset.direction === "vertical" ? "vertical" : "horizontal")
    document.addEventListener("mouseup", 收手, true)
    window.addEventListener("blur", onBlur)
  }

  const Shield = () => (
    <Show when={方向()}>
      {(当前方向) => (
        <Portal mount={document.body}>
          <div
            data-slot="drag-shield"
            style={{
              position: "fixed",
              top: "0px",
              left: "0px",
              right: "0px",
              bottom: "0px",
              "z-index": "2147483647",
              cursor: 当前方向() === "horizontal" ? "col-resize" : "row-resize",
            }}
          />
        </Portal>
      )}
    </Show>
  )

  return { onMouseDown, Shield }
}
