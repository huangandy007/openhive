import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { setupGlobalDOM, teardownGlobalDOM } from "../../../../test/global-dom"
import type { PromptInputV2PersistedState } from "./types"

// 本包测试默认按 node 条件解析 solid-js（server 构建），其 createResource 在非 hydration
// 上下文会抛错；`useFilteredList` 不参与 onPaste 断言，这里换成最小桩。
await mock.module("@opencode-ai/ui/hooks", () => ({
  useFilteredList: () => ({ flat: () => [], onInput: () => {} }),
}))
const { createPromptInputV2Controller } = await import("./interaction")

setupGlobalDOM()
afterAll(async () => {
  mock.restore()
  await teardownGlobalDOM()
})

function 建控制器() {
  const [state, setState] = createStore<PromptInputV2PersistedState>({
    prompt: [{ type: "text", content: "", start: 0, end: 0 }],
    cursor: 0,
    context: { items: [] },
  })
  return createPromptInputV2Controller({
    store: [state, setState],
    commands: () => [],
    context: () => [],
    searchContextFiles: () => [],
    view: {
      submit: { stopping: () => false, onSubmit: () => {}, onStop: () => {} },
    },
  })
}

function 建编辑器(text = "") {
  const editor = document.createElement("div")
  editor.contentEditable = "true"
  editor.textContent = text
  document.body.appendChild(editor)
  editor.focus()
  return editor
}

function 放光标(node: Node, offset: number) {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

function 造粘贴事件(text: string) {
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true })
  // happy-dom 的 ClipboardEvent 不带 clipboardData，按评审建议补上。
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  })
  return event
}

afterEach(() => {
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
})

describe("prompt input v2 onPaste", () => {
  test("onPaste 把文本交给插入单点：插到光标处、派发 input、preventDefault", () => {
    createRoot((dispose) => {
      const controller = 建控制器()
      const editor = 建编辑器("abcd")
      controller.setEditor(editor)
      放光标(editor.firstChild!, 2)
      const events: InputEvent[] = []
      editor.addEventListener("input", (event) => {
        if (event instanceof InputEvent) events.push(event)
      })
      editor.addEventListener("paste", (event) => controller.onPaste(event))

      const event = 造粘贴事件("XY")
      editor.dispatchEvent(event)

      expect(editor.textContent).toBe("abXYcd")
      expect(events.length).toBe(1)
      expect(events[0].inputType).toBe("insertFromPaste")
      expect(events[0].data).toBe("XY")
      expect(event.defaultPrevented).toBe(true)
      dispose()
    })
  })
})
