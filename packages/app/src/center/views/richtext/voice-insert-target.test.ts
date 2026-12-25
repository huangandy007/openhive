import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { 写入语音文本, 解析语音插入选区 } from "./voice-insert-target"

/**
 * 正文插入目标纯函数（030 T013 / 契约 §4 / FR-013）。
 *
 * 只测契约可观察结果：选区解析优先级与钳制、execCommand 优先与回退、
 * 空文本保护、写入后选区落点。不直接触碰 draft-store（由视图在成功后调 `改草稿`）。
 *
 * happy-dom 夹具注意：
 * - `document.execCommand` 默认不存在（`typeof === "undefined"`），因此「不可用回退」是真实环境，
 *   成功/拒绝/抛错分支用临时属性替换模拟，`afterEach` 必须还原。
 * - happy-dom 的 `setRangeText(..., "end")` 把选区放到 `value.length`（实测 2..4 替换 2 字后报 6,6，
 *   按规范应为 4,4）⇒ 实现必须显式把选区收在 `start + text.length`，本文件用例直接钉住它。
 */

type ExecCommand实现 = (commandId: string, showUI?: boolean, value?: string) => boolean

function 设ExecCommand(实现: ExecCommand实现 | undefined): void {
  Object.defineProperty(document, "execCommand", { configurable: true, writable: true, value: 实现 })
}

function 还原ExecCommand(): void {
  Reflect.deleteProperty(document, "execCommand")
}

function 建框(值: string): HTMLTextAreaElement {
  const 框 = document.createElement("textarea")
  框.value = 值
  document.body.appendChild(框)
  return 框
}

afterEach(() => {
  还原ExecCommand()
  document.body.innerHTML = ""
})

describe("[FR-013] 解析语音插入选区", () => {
  test("[FR-013] 有焦点且有当前选区 ⇒ 使用当前选区，不取上次选区", () => {
    const 结果 = 解析语音插入选区({
      有焦点: true,
      当前选区: { start: 2, end: 5 },
      上次选区: { start: 0, end: 1 },
      长度: 10,
    })
    expect(结果).toEqual({ start: 2, end: 5 })
  })

  test("[FR-013] 有焦点但当前选区折叠在 0 ⇒ 仍使用当前选区，不被上次选区覆盖", () => {
    const 结果 = 解析语音插入选区({
      有焦点: true,
      当前选区: { start: 0, end: 0 },
      上次选区: { start: 3, end: 3 },
      长度: 10,
    })
    expect(结果).toEqual({ start: 0, end: 0 })
  })

  test("[FR-013] 有焦点但没有当前选区 ⇒ 回退上次选区", () => {
    const 结果 = 解析语音插入选区({
      有焦点: true,
      上次选区: { start: 1, end: 3 },
      长度: 10,
    })
    expect(结果).toEqual({ start: 1, end: 3 })
  })

  test("[FR-013] 无焦点 ⇒ 忽略当前选区并使用上次选区", () => {
    const 结果 = 解析语音插入选区({
      有焦点: false,
      当前选区: { start: 7, end: 8 },
      上次选区: { start: 2, end: 4 },
      长度: 10,
    })
    expect(结果).toEqual({ start: 2, end: 4 })
  })

  test("[FR-013] 无焦点且无上次选区 ⇒ 末尾折叠 {长度,长度}，不拿当前选区兜底", () => {
    expect(
      解析语音插入选区({
        有焦点: false,
        当前选区: { start: 1, end: 2 },
        长度: 12,
      }),
    ).toEqual({ start: 12, end: 12 })

    expect(解析语音插入选区({ 有焦点: false, 长度: 0 })).toEqual({ start: 0, end: 0 })
  })

  test("[FR-013] 从未定位过 ⇒ 末尾折叠 {长度,长度}", () => {
    expect(解析语音插入选区({ 有焦点: true, 长度: 8 })).toEqual({ start: 8, end: 8 })
  })

  test("[FR-013] 越界选区钳制到 0..长度，反向选区归一为 start<=end", () => {
    // 当前选区越界
    expect(
      解析语音插入选区({
        有焦点: true,
        当前选区: { start: -2, end: 99 },
        长度: 6,
      }),
    ).toEqual({ start: 0, end: 6 })

    // 上次选区反向且越界
    expect(
      解析语音插入选区({
        有焦点: false,
        上次选区: { start: 9, end: 2 },
        长度: 4,
      }),
    ).toEqual({ start: 2, end: 4 })

    // 长度为负按 0 处理
    expect(
      解析语音插入选区({
        有焦点: false,
        上次选区: { start: 2, end: 3 },
        长度: -3,
      }),
    ).toEqual({ start: 0, end: 0 })

    // 非整数截断；非有限坐标兜底为 0
    expect(
      解析语音插入选区({
        有焦点: true,
        当前选区: { start: 1.9, end: Number.NaN },
        长度: 5,
      }),
    ).toEqual({ start: 0, end: 1 })
  })
})

describe("[FR-013] 写入语音文本", () => {
  test("[FR-013] 空文本返回 false：不改正文与选区，也不调用 execCommand", () => {
    const 框 = 建框("abcdef")
    框.setSelectionRange(2, 4)
    let exec调用 = 0
    设ExecCommand(() => {
      exec调用 += 1
      return true
    })

    const 结果 = 写入语音文本(框, "", { start: 2, end: 4 })

    expect(结果).toBe(false)
    expect(框.value).toBe("abcdef")
    expect(框.selectionStart).toBe(2)
    expect(框.selectionEnd).toBe(4)
    expect(exec调用).toBe(0)
  })

  test("[FR-013] execCommand 成功：按范围插入/替换、参数正确、选区落到插入末尾、不走回退", () => {
    const 框 = 建框("abcdef")
    const 调用: Array<unknown[]> = []
    const 回退 = spyOn(框, "setRangeText")

    // 模拟真实浏览器：按当前选区替换并把光标放到插入末尾。
    设ExecCommand((command, showUI, value) => {
      调用.push([command, showUI, value])
      const 起点 = 框.selectionStart
      const 终点 = 框.selectionEnd
      const 文本 = String(value)
      框.value = 框.value.slice(0, 起点) + 文本 + 框.value.slice(终点)
      框.setSelectionRange(起点 + 文本.length, 起点 + 文本.length)
      return true
    })

    try {
      const 结果 = 写入语音文本(框, "XY", { start: 2, end: 4 })

      expect(结果).toBe(true)
      expect(调用).toEqual([["insertText", false, "XY"]])
      expect(框.value).toBe("abXYef")
      expect(框.selectionStart).toBe(4)
      expect(框.selectionEnd).toBe(4)
      expect(回退.mock.calls.length).toBe(0)
      expect(document.activeElement === 框).toBe(true)
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-013] execCommand 不可用（undefined）⇒ 回退 setRangeText，选区仍在插入末尾", () => {
    const 框 = 建框("abcdef")
    const 回退 = spyOn(框, "setRangeText")
    还原ExecCommand()
    expect(typeof document.execCommand).toBe("undefined")

    try {
      const 结果 = 写入语音文本(框, "XY", { start: 2, end: 4 })

      expect(结果).toBe(true)
      expect(框.value).toBe("abXYef")
      expect(框.selectionStart).toBe(4)
      expect(框.selectionEnd).toBe(4)
      expect(回退.mock.calls).toEqual([["XY", 2, 4, "end"]])
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-013] execCommand 返回 false ⇒ 回退 setRangeText，返回 true", () => {
    const 框 = 建框("abcdef")
    let exec调用 = 0
    设ExecCommand(() => {
      exec调用 += 1
      return false
    })
    const 回退 = spyOn(框, "setRangeText")

    try {
      const 结果 = 写入语音文本(框, "XY", { start: 1, end: 3 })

      expect(结果).toBe(true)
      expect(exec调用).toBe(1)
      expect(框.value).toBe("aXYdef")
      expect(框.selectionStart).toBe(3)
      expect(框.selectionEnd).toBe(3)
      expect(回退.mock.calls).toEqual([["XY", 1, 3, "end"]])
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-013] execCommand 返回 true 但值未变 ⇒ 回退 setRangeText，不假装成功", () => {
    const 框 = 建框("abcdef")
    let exec调用 = 0
    设ExecCommand(() => {
      exec调用 += 1
      return true // 谎报成功，但不改值
    })
    const 回退 = spyOn(框, "setRangeText")

    try {
      const 结果 = 写入语音文本(框, "XY", { start: 2, end: 4 })

      expect(结果).toBe(true)
      expect(exec调用).toBe(1)
      expect(回退.mock.calls).toEqual([["XY", 2, 4, "end"]])
      expect(框.value).toBe("abXYef")
      expect(框.selectionStart).toBe(4)
      expect(框.selectionEnd).toBe(4)
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-013] execCommand 谎报成功且 setRangeText 也未改值 ⇒ 返回 false（调用方保留草稿）", () => {
    const 框 = 建框("abcdef")
    设ExecCommand(() => true)
    const 回退 = spyOn(框, "setRangeText").mockImplementation(() => {})

    try {
      const 结果 = 写入语音文本(框, "XY", { start: 2, end: 4 })

      expect(结果).toBe(false)
      expect(框.value).toBe("abcdef")
      expect(回退.mock.calls).toEqual([["XY", 2, 4, "end"]])
      // 失败时不把选区擅自推到插入末尾。
      expect(框.selectionStart).toBe(2)
      expect(框.selectionEnd).toBe(4)
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-013] execCommand 抛错 ⇒ 不向调用方抛错，回退 setRangeText 成功", () => {
    const 框 = 建框("abcdef")
    设ExecCommand(() => {
      throw new Error("execCommand 被禁用")
    })

    const 结果 = 写入语音文本(框, "!!", { start: 0, end: 1 })

    expect(结果).toBe(true)
    expect(框.value).toBe("!!bcdef")
    expect(框.selectionStart).toBe(2)
    expect(框.selectionEnd).toBe(2)
  })

  test("[FR-013] 末尾折叠选区 {len,len} ⇒ 追加文本且选区到新末尾", () => {
    const 框 = 建框("abc")
    还原ExecCommand()

    const 结果 = 写入语音文本(框, "你好", { start: 3, end: 3 })

    expect(结果).toBe(true)
    expect(框.value).toBe("abc你好")
    expect(框.selectionStart).toBe(5)
    expect(框.selectionEnd).toBe(5)
  })

  test("[FR-013] 写入前钳制越界/反向选区：超出末尾按末尾插入，反向按 start<=end 替换", () => {
    const 框 = 建框("abc")
    还原ExecCommand()

    expect(写入语音文本(框, "X", { start: 10, end: 20 })).toBe(true)
    expect(框.value).toBe("abcX")
    expect(框.selectionStart).toBe(4)
    expect(框.selectionEnd).toBe(4)

    const 反向框 = 建框("abcde")
    expect(写入语音文本(反向框, "Z", { start: 3, end: 1 })).toBe(true)
    expect(反向框.value).toBe("aZde")
    expect(反向框.selectionStart).toBe(2)
    expect(反向框.selectionEnd).toBe(2)
  })
})
