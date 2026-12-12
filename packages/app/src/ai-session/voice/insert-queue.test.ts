import { describe, expect, test } from "bun:test"
import { createVoiceInsertQueue, type InsertQueueDeps } from "./insert-queue"

/**
 * final 插入队列（025 T009 / US1 / FR-010、011、065、067、070）。
 *
 * 这一层是**纯逻辑**：不碰 DOM 选区、不碰 toast 组件，只钉队列自己的判据（入队 / 暂缓 /
 * 出队顺序 / 失败保留）。真正「插到编辑器里」那一步由注入的 `insert` 承担——组件用例
 * （`session-panel.test.tsx`）才接 T001 的真 helper。
 *
 * ## 为什么每个用例都要看 `pending()`
 *
 * 「插没插进去」有两条独立的假绿路径：① 文案进了编辑器但队列里还留着（重复插入）；
 * ② 队列清空了但文案没进编辑器（丢字）。只断其中一边，另一边坏掉不会红
 * （`LEARNINGS #005-18`：假绿四问之「反向投影有没有人验」）。
 */

interface 插入现场 {
  editor: HTMLElement
  text: string
  inputType: string
}

/** 一份可编程的假依赖：插入结果按「每次调用」给，调用现场全记下来。 */
function 造依赖(结果: (text: string) => boolean = () => true) {
  const 插入: 插入现场[] = []
  const 提示: string[] = []
  const deps: InsertQueueDeps = {
    insert: (editor, text, inputType) => {
      插入.push({ editor, text, inputType })
      return 结果(text)
    },
    toast: (key) => 提示.push(key),
  }
  return { deps, 插入, 提示 }
}

const 文字 = (现场: 插入现场[]) => 现场.map((一条) => 一条.text)

describe("025 T009：语音 final 插入队列", () => {
  test("编辑器已在、非组合态 ⇒ 按到达顺序逐段插入，插完即出队", () => {
    const { deps, 插入, 提示 } = 造依赖()
    const 队列 = createVoiceInsertQueue(deps)
    const 编辑器 = document.createElement("div")
    队列.setEditor(编辑器)

    队列.enqueue("第一段")
    队列.enqueue("第二段")

    expect(文字(插入)).toEqual(["第一段", "第二段"])
    // 契约：inputType 逐字是 `insertText`（与 T001 的 helper 层参数同名，不自动加标点/空格）。
    expect(插入.map((一条) => 一条.inputType)).toEqual(["insertText", "insertText"])
    // 插入目标**就是**当前编辑器（同一个元素，不是副本）。
    expect(插入.every((一条) => 一条.editor === 编辑器)).toBe(true)
    expect(队列.pending()).toBe(0)
    expect(提示.length).toBe(0)
  })

  test("编辑器缺失 ⇒ 暂存；setEditor 触发 flush（顺序不变）", () => {
    const { deps, 插入, 提示 } = 造依赖()
    const 队列 = createVoiceInsertQueue(deps)
    队列.enqueue("甲")
    队列.enqueue("乙")

    expect(插入.length).toBe(0)
    expect(队列.pending()).toBe(2)
    expect(提示.length).toBe(0)

    const 编辑器 = document.createElement("div")
    队列.setEditor(编辑器)

    expect(文字(插入)).toEqual(["甲", "乙"])
    expect(插入.every((一条) => 一条.editor === 编辑器)).toBe(true)
    expect(队列.pending()).toBe(0)
  })

  test("[FR-067] 组合态 ⇒ 暂缓（编辑器到了也不插）；setComposing(false) 后逐段插入", () => {
    const { deps, 插入 } = 造依赖()
    const 队列 = createVoiceInsertQueue(deps)
    队列.setComposing(true)
    队列.enqueue("甲")
    队列.enqueue("乙")

    // 组合态期间即使编辑器就位，也不得动 DOM（否则会打断输入法的组合串）。
    队列.setEditor(document.createElement("div"))
    expect(插入.length).toBe(0)
    expect(队列.pending()).toBe(2)

    队列.setComposing(false)

    expect(文字(插入)).toEqual(["甲", "乙"])
    expect(队列.pending()).toBe(0)
  })

  test("[FR-070] 插入失败 ⇒ 保留该段与后续段；同一次 flush 只提示一次；下一次机会重试", () => {
    let 失败 = true
    const { deps, 插入, 提示 } = 造依赖(() => !失败)
    const 队列 = createVoiceInsertQueue(deps)
    // 先在没有编辑器时攒下三段，再 `setEditor` 触发**同一次** flush。
    队列.enqueue("甲")
    队列.enqueue("乙")
    队列.enqueue("丙")
    队列.setEditor(document.createElement("div"))

    // 队头失败 ⇒ 立即停手：乙 / 丙都**不尝试**，三段全留在队里（不丢）。
    expect(文字(插入)).toEqual(["甲"])
    expect(队列.pending()).toBe(3)
    // 三段待插只提示一次（同一次 flush 只 toast 一次，不是每段一条）。
    expect(提示).toEqual(["voice.error.insertFailed"])

    // 下一次机会（组合结束＝又一个 flush 触发点）按原顺序重试，成功后全部出队。
    失败 = false
    队列.setComposing(false)

    // 日志里第一条是上一轮那次失败；其后才是真正落地的三段，顺序不变。
    expect(文字(插入)).toEqual(["甲", "甲", "乙", "丙"])
    expect(队列.pending()).toBe(0)
    expect(提示.length).toBe(1)
  })

  test("clear：清空待插段、不提示；之后的 flush 触发点不再插入旧文字", () => {
    const { deps, 插入, 提示 } = 造依赖()
    const 队列 = createVoiceInsertQueue(deps)
    // 组合态暂存一段（模拟旧会话的 final 还在等 compositionend）。
    队列.setComposing(true)
    队列.enqueue("旧会话的句子")
    队列.setEditor(document.createElement("div"))
    expect(队列.pending()).toBe(1)

    队列.clear()

    expect(队列.pending()).toBe(0)
    // 清空不是失败：不提示；后续 compositionend / 编辑器就位都不得把旧文字插回来。
    队列.setComposing(false)
    expect(插入.length).toBe(0)
    expect(提示.length).toBe(0)
  })

  test("[FR-065] 空串跳过：不入队、不插入、不提示（不是只插一个空节点）", () => {
    const { deps, 插入, 提示 } = 造依赖()
    const 队列 = createVoiceInsertQueue(deps)
    队列.setEditor(document.createElement("div"))

    队列.enqueue("")
    队列.enqueue("甲")
    队列.enqueue("")
    队列.enqueue("乙")

    expect(文字(插入)).toEqual(["甲", "乙"])
    expect(队列.pending()).toBe(0)
    expect(提示.length).toBe(0)
  })
})
