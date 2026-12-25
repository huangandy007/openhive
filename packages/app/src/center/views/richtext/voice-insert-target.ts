/**
 * 正文插入目标（030 T013 / 契约 §4 / FR-013）。
 *
 * 纯函数，不读写 store：视图在 `写入语音文本` 成功后再走既有 `改草稿` 链路，
 * 以复用自动保存与冲突检测。选区一律按当前正文长度收拢，避免越界/反向区间
 * 把 `setRangeText` 搞出 RangeError 或把光标甩到不可预期位置。
 */
export interface 选区 {
  start: number
  end: number
}

function 正常长度(长度: number): number {
  if (!Number.isFinite(长度)) return 0
  return Math.max(0, Math.trunc(长度))
}

function 收拢坐标(值: number, 上限: number): number {
  if (!Number.isFinite(值)) return 0
  return Math.min(上限, Math.max(0, Math.trunc(值)))
}

function 收拢选区(范围: 选区, 上限: number): 选区 {
  const start = 收拢坐标(范围.start, 上限)
  const end = 收拢坐标(范围.end, 上限)
  return start <= end ? { start, end } : { start: end, end: start }
}

/**
 * 解析语音插入选区：有焦点且有当前选区 ⇒ 当前；否则上次选区；否则末尾折叠 `{len,len}`。
 */
export function 解析语音插入选区(输入: {
  有焦点: boolean
  当前选区?: 选区
  上次选区?: 选区
  长度: number
}): 选区 {
  const 上限 = 正常长度(输入.长度)
  if (输入.有焦点 && 输入.当前选区) return 收拢选区(输入.当前选区, 上限)
  if (输入.上次选区) return 收拢选区(输入.上次选区, 上限)
  return { start: 上限, end: 上限 }
}

/**
 * 在 textarea 的指定选区写入 text。
 * 优先 `document.execCommand("insertText", false, text)`（保留浏览器原生撤销栈）；
 * 不可用 / 返回 false / 抛错 / **返回 true 但值没变**时回退 `setRangeText(text, start, end, "end")`。
 * 回退后同样校验值确实变成期望结果，否则返回 false（不谎报成功、不丢草稿）。
 * 成功后选区固定收在 `{ start: 有效start + text.length }`（happy-dom 的 `"end"` 落点与规范不符，
 * 且 execCommand 结果依赖环境，所以显式收口）。
 */
export function 写入语音文本(框: HTMLTextAreaElement, text: string, 范围: 选区): boolean {
  if (text === "") return false

  const 原值 = 框.value
  const { start, end } = 收拢选区(范围, 原值.length)
  const 期望值 = 原值.slice(0, start) + text + 原值.slice(end)
  const 插入后 = start + text.length

  // execCommand 作用于当前焦点与选区，先对齐到目标范围。
  框.focus()
  框.setSelectionRange(start, end)

  let 已写入 = false
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    try {
      已写入 = document.execCommand("insertText", false, text) && 框.value === 期望值
    } catch {
      已写入 = false
    }
  }

  if (!已写入) {
    try {
      框.setRangeText(text, start, end, "end")
    } catch {
      return false
    }
    if (框.value !== 期望值) return false
    已写入 = true
  }

  if (!已写入) return false
  框.setSelectionRange(插入后, 插入后)
  return true
}
