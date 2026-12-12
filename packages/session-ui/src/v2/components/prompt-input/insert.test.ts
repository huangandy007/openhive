import { afterAll, afterEach, describe, expect, test } from "bun:test"
// session-ui 没有声明 `@happy-dom/global-registrator`（本任务不允许跑 `bun install` 改锁文件），
// 而本包此前的用例都是纯逻辑、不需要 DOM。这里复用 app 包测试环境里已安装的 registrator，
// 只在本文件注册全局 DOM，不给整个包加 preload；TODO 见 test/global-dom.ts。
import { setupGlobalDOM, teardownGlobalDOM } from "../../../../test/global-dom"
import { insertPromptInputText } from "./insert"

setupGlobalDOM()
afterAll(async () => {
  await teardownGlobalDOM()
})

type 可改文档 = {
  execCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean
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

function 收input事件(editor: HTMLElement) {
  const events: InputEvent[] = []
  editor.addEventListener("input", (event) => {
    if (event instanceof InputEvent) events.push(event)
  })
  return events
}

afterEach(() => {
  delete (document as 可改文档).execCommand
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
})

describe("insertPromptInputText", () => {
  test("execCommand 不可用时走 Range：在光标处插入，光标落在插入内容之后", () => {
    // 显式遮蔽：happy-dom 目前本就没有 execCommand，升版后若有实现也不会让本用例假绿走错分支。
    Object.defineProperty(document, "execCommand", { value: undefined, configurable: true })
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const events = 收input事件(editor)

    expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(true)

    expect(editor.textContent).toBe("abXYcd")
    const selection = window.getSelection()!
    expect(selection.isCollapsed).toBe(true)
    const range = selection.getRangeAt(0)
    // Range 回退把光标收在插入节点之后（父容器里就是节点后一位）。
    expect(range.startContainer).toBe(editor)
    expect(range.startOffset).toBe(2)
    expect(events.length).toBe(1)
  })

  test("execCommand 成功时只用一次 insertText（浏览器据此一次撤销即可回退）", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const events = 收input事件(editor)
    const undo: string[] = []
    const calls: Array<[string, boolean | undefined, string | undefined]> = []
    ;(document as 可改文档).execCommand = (commandId, showUI, value) => {
      calls.push([commandId, showUI, value])
      undo.push(editor.textContent ?? "")
      // 模拟浏览器 insertText：在光标处插入并把光标移到插入内容之后。
      editor.textContent = "abXYcd"
      放光标(editor.firstChild!, 4)
      return true
    }

    expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(true)

    // 一次编辑 = 一次 execCommand；原生撤销栈里只有这一条，撤销一次即回到原文。
    expect(calls).toEqual([["insertText", false, "XY"]])
    expect(undo.length).toBe(1)
    editor.textContent = undo.pop()!
    expect(editor.textContent).toBe("abcd")
    // execCommand 自己会派发 input，helper 不应再补一个。
    expect(events.length).toBe(0)
  })

  test("execCommand 返回 false 时回退到 Range，并把 inputType 带进 input 事件", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const events = 收input事件(editor)
    let calls = 0
    ;(document as 可改文档).execCommand = () => {
      calls += 1
      return false
    }

    expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(true)

    expect(calls).toBe(1)
    expect(editor.textContent).toBe("abXYcd")
    expect(events.length).toBe(1)
    expect(events[0].inputType).toBe("insertFromPaste")
    expect(events[0].data).toBe("XY")
    expect(events[0].bubbles).toBe(true)
  })

  test("空文本不插入、不调 execCommand、不派发 input", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const events = 收input事件(editor)
    let calls = 0
    ;(document as 可改文档).execCommand = () => {
      calls += 1
      return true
    }

    expect(insertPromptInputText(editor, "", "insertFromPaste")).toBe(false)

    expect(calls).toBe(0)
    expect(editor.textContent).toBe("abcd")
    expect(events.length).toBe(0)
    expect(window.getSelection()!.anchorOffset).toBe(2)
  })

  test("插入不抢走焦点：编辑器仍是 activeElement", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    expect(document.activeElement).toBe(editor)

    insertPromptInputText(editor, "XY", "insertFromPaste")

    expect(document.activeElement).toBe(editor)
  })

  test("转发调用方给的 inputType（非默认值）", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 4)
    const events = 收input事件(editor)

    expect(insertPromptInputText(editor, "!", "insertReplacementText")).toBe(true)

    expect(editor.textContent).toBe("abcd!")
    expect(events.length).toBe(1)
    expect(events[0].inputType).toBe("insertReplacementText")
  })

  test("选区不在编辑器内 ⇒ 返回 false、不插入、不派发 input", () => {
    const editor = 建编辑器("abcd")
    const outside = document.createElement("p")
    outside.textContent = "outside"
    document.body.appendChild(outside)
    放光标(outside.firstChild!, 3)
    const events = 收input事件(editor)

    expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(false)

    expect(editor.textContent).toBe("abcd")
    expect(events.length).toBe(0)
  })

  test("[FR-010] 语音路径（insertText）成功后在光标处建立撤销边界：选区仍折叠、DOM 零变更", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const events = 收input事件(editor)
    let calls = 0
    ;(document as 可改文档).execCommand = () => {
      calls += 1
      // 模拟浏览器 insertText：合并成一个文本节点并把光标移到插入内容之后。
      editor.textContent = "abXYcd"
      放光标(editor.firstChild!, 4)
      return true
    }
    const 前子节点 = editor.childNodes.length

    expect(insertPromptInputText(editor, "XY", "insertText")).toBe(true)

    // 边界不得再调一次 execCommand（否则会多一个空撤销步）。
    expect(calls).toBe(1)
    expect(editor.textContent).toBe("abXYcd")
    // 边界＝重置同一选区：DOM 零变更（不累积空文本节点），选区保持折叠。
    // I-1 实测更正：插入空节点的旧做法在真 Chromium 里也会把选区扩成非折叠；
    // 重置选区在 Chromium 与 happy-dom 上行为一致，故这里可以钉死。
    expect(editor.childNodes.length).toBe(前子节点)
    expect(Array.from(editor.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue === "")).toBe(
      false,
    )
    const selection = window.getSelection()!
    expect(selection.isCollapsed).toBe(true)
    expect(selection.anchorOffset).toBe(4)
    // execCommand 自己派发 input；边界是选区操作，不额外派发 input。
    expect(events.length).toBe(0)
  })

  test("粘贴路径（insertFromPaste）不建立撤销边界：DOM 结构与选区原样", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    ;(document as 可改文档).execCommand = () => {
      editor.textContent = "abXYcd"
      放光标(editor.firstChild!, 4)
      return true
    }
    const 前子节点 = editor.childNodes.length

    expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(true)

    expect(editor.textContent).toBe("abXYcd")
    expect(editor.childNodes.length).toBe(前子节点)
    expect(Array.from(editor.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue === "")).toBe(
      false,
    )
    expect(window.getSelection()!.isCollapsed).toBe(true)
    expect(window.getSelection()!.anchorOffset).toBe(4)
  })

  test("拿不到 selection ⇒ 返回 false、不插入", () => {
    const editor = 建编辑器("abcd")
    放光标(editor.firstChild!, 2)
    const descriptor = Object.getOwnPropertyDescriptor(window, "getSelection")
    Object.defineProperty(window, "getSelection", { value: () => null, configurable: true })
    try {
      expect(insertPromptInputText(editor, "XY", "insertFromPaste")).toBe(false)
      expect(editor.textContent).toBe("abcd")
    } finally {
      if (descriptor) Object.defineProperty(window, "getSelection", descriptor)
      else Reflect.deleteProperty(window, "getSelection")
    }
  })
})
