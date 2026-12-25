import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
// @ts-expect-error - solid-js 不随 dist/solid.js 提供独立 d.ts；运行时导出与 solid-js 主入口一致
import * as solidClient from "solid-js/dist/solid.js"
import { createComputed, createRoot } from "solid-js"
import type { VoiceProofreadStatus } from "@/voice/types"

/**
 * 文档语音草稿 store（030 T005 / 契约 §2）。
 *
 * 只测可观察契约：按路径隔离的文本 / 校对状态、清空、空文本删除、码点计数、
 * 不写持久存储。行为断言不依赖 Solid 响应式；响应式读取单独用客户端构建验证。
 *
 * ## 为什么把 solid-js 重映射到客户端构建、并用动态导入
 *
 * 与 T003 `capture-coordinator.test.ts` 同一原因：`--conditions=solid` 下 Bun 可能把
 * `solid-js` 解析成 `dist/server.js`，那里的 `createSignal` 不追踪依赖（`LEARNINGS #009-02`）。
 * 生产前端走浏览器条件；这里显式映射到 `dist/solid.js`，让「读取建立响应式依赖」真实可测，
 * 而不是测一个 no-op。实现仍只 `import { createSignal } from "solid-js"`。
 *
 * 与 T003 的差别：T003 的 coordinator 在函数调用时才 `createSignal`，mock 换出口后能拿到
 * 客户端构建；本 store 在**模块求值期**就建了 signal，静态导入会先于 mock 求值、拿到 server
 * 构建 ⇒ 这里在 `mock.module` 之后动态导入，确保被测模块本身用客户端构建。
 */
mock.module("solid-js", () => solidClient)

const {
  取语音草稿,
  设语音草稿文本,
  设语音草稿校对,
  清空语音草稿,
  清空全部语音草稿,
  语音草稿字数,
  取校对代次,
  推进校对代次,
} = await import("./voice-draft-store")

beforeEach(() => {
  清空全部语音草稿()
})

afterEach(() => {
  清空全部语音草稿()
})

describe("读取与写入", () => {
  test("[FR-016] 未写入的路径读取为 undefined", () => {
    expect(取语音草稿("notes.md")).toBe(undefined)
  })

  test("[FR-016] 设文本创建草稿：默认校对状态 idle，再读回最新文本", () => {
    设语音草稿文本("notes.md", "第一句")
    expect(取语音草稿("notes.md")).toEqual({ text: "第一句", proofread: { status: "idle" } })

    设语音草稿文本("notes.md", "第一句第二句")
    expect(取语音草稿("notes.md")).toEqual({ text: "第一句第二句", proofread: { status: "idle" } })
  })

  test("[FR-016] 设校对状态更新已有条目并保留文本，可回到 idle", () => {
    const 状态集: VoiceProofreadStatus[] = ["checking", "corrected", "skipped", "failed", "unavailable", "idle"]
    设语音草稿文本("notes.md", "原文")

    for (const 状态 of 状态集) {
      设语音草稿校对("notes.md", 状态)
      expect(取语音草稿("notes.md")).toEqual({ text: "原文", proofread: { status: 状态 } })
    }
  })

  test("[FR-016] 设校对状态对不存在路径无操作：不创建空文本条目", () => {
    设语音草稿校对("ghost.md", "checking")
    expect(取语音草稿("ghost.md")).toBe(undefined)
  })

  test("[FR-016] 设空文本且状态 idle 时删除条目；状态非 idle 时保留空文本条目", () => {
    设语音草稿文本("notes.md", "草稿")
    设语音草稿文本("notes.md", "")
    expect(取语音草稿("notes.md")).toBe(undefined)

    设语音草稿文本("notes.md", "草稿")
    设语音草稿校对("notes.md", "checking")
    设语音草稿文本("notes.md", "")
    expect(取语音草稿("notes.md")).toEqual({ text: "", proofread: { status: "checking" } })
  })
})

describe("按路径隔离与清空", () => {
  test("[FR-016] 不同路径的文本与校对状态互不串", () => {
    设语音草稿文本("a.md", "甲文")
    设语音草稿文本("b.md", "乙文")
    设语音草稿校对("a.md", "corrected")

    expect(取语音草稿("a.md")).toEqual({ text: "甲文", proofread: { status: "corrected" } })
    expect(取语音草稿("b.md")).toEqual({ text: "乙文", proofread: { status: "idle" } })

    设语音草稿校对("b.md", "failed")
    expect(取语音草稿("a.md")).toEqual({ text: "甲文", proofread: { status: "corrected" } })
    expect(取语音草稿("b.md")).toEqual({ text: "乙文", proofread: { status: "failed" } })
  })

  test("[FR-016] 清空指定路径：文本与校对状态一起删除，其它路径不受影响", () => {
    设语音草稿文本("a.md", "甲文")
    设语音草稿校对("a.md", "checking")
    设语音草稿文本("b.md", "乙文")

    清空语音草稿("a.md")

    expect(取语音草稿("a.md")).toBe(undefined)
    expect(取语音草稿("b.md")).toEqual({ text: "乙文", proofread: { status: "idle" } })
  })

  test("[FR-016] 清空不存在的路径无操作（不抛错）", () => {
    设语音草稿文本("b.md", "乙文")

    expect(() => 清空语音草稿("ghost.md")).not.toThrow()
    expect(取语音草稿("b.md")).toEqual({ text: "乙文", proofread: { status: "idle" } })
  })

  test("[FR-016] 清空全部语音草稿覆盖所有路径；之后可重新写入", () => {
    设语音草稿文本("a.md", "甲文")
    设语音草稿校对("a.md", "corrected")
    设语音草稿文本("b.md", "乙文")

    清空全部语音草稿()

    expect(取语音草稿("a.md")).toBe(undefined)
    expect(取语音草稿("b.md")).toBe(undefined)

    设语音草稿文本("a.md", "新")
    expect(取语音草稿("a.md")).toEqual({ text: "新", proofread: { status: "idle" } })
  })
})

describe("[FR-020] 草稿只在内存中，不写持久存储", () => {
  test("[FR-020] 增改清全程不调用 localStorage / sessionStorage，存储保持为空", () => {
    localStorage.clear()
    sessionStorage.clear()

    // happy-dom 的 localStorage 方法与 spyOn 不兼容（实测无法拦截），
    // 但两者共用 Storage.prototype，挂在原型上可以真实拦截。
    const 原型 = Object.getPrototypeOf(localStorage)
    const 写 = spyOn(原型, "setItem")
    const 删 = spyOn(原型, "removeItem")
    const 清 = spyOn(原型, "clear")

    try {
      设语音草稿文本("a.md", "你好")
      设语音草稿校对("a.md", "checking")
      设语音草稿校对("a.md", "corrected")
      设语音草稿文本("b.md", "第二篇")
      清空语音草稿("a.md")
      清空全部语音草稿()

      expect(写.mock.calls).toEqual([])
      expect(删.mock.calls).toEqual([])
      expect(清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针：确认 spy 确实挂在真实 Storage 上，避免「怎么调都是 0 次」的假绿。
      localStorage.setItem("probe", "1")
      expect(写.mock.calls.length).toBe(1)
    } finally {
      写.mockRestore()
      删.mockRestore()
      清.mockRestore()
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})

describe("响应式读取（Solid signal）", () => {
  test("[FR-016] 读取草稿建立 Solid 响应式依赖：写入与清空驱动重算", () => {
    const 读到: Array<string | undefined> = []
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        读到.push(取语音草稿("reactive.md")?.text)
      })
      return dispose
    })

    expect(读到).toEqual([undefined])

    设语音草稿文本("reactive.md", "甲")
    expect(读到).toEqual([undefined, "甲"])

    设语音草稿文本("reactive.md", "乙")
    expect(读到).toEqual([undefined, "甲", "乙"])

    清空语音草稿("reactive.md")
    expect(读到).toEqual([undefined, "甲", "乙", undefined])

    dispose()
  })
})

describe("[FR-011][FR-016] 按路径校对代次（跨控制器实例共享）", () => {
  test("[FR-011][FR-016] 未推进路径代次为 0；推进后单调递增且按路径隔离", () => {
    expect(取校对代次("a.md")).toBe(0)
    const a1 = 推进校对代次("a.md")
    expect(a1).toBeGreaterThan(0)
    expect(取校对代次("a.md")).toBe(a1)
    expect(取校对代次("b.md")).toBe(0)

    const b1 = 推进校对代次("b.md")
    expect(b1).not.toBe(a1)
    const a2 = 推进校对代次("a.md")
    expect(a2).toBeGreaterThan(a1)
    expect(取校对代次("b.md")).toBe(b1)
  })

  test("[FR-011][FR-016] 清空全部语音草稿清掉按路径代次，且旧代次不会与新代次碰撞", () => {
    const 旧 = 推进校对代次("a.md")
    清空全部语音草稿()
    expect(取校对代次("a.md")).toBe(0)
    const 新 = 推进校对代次("a.md")
    expect(新).not.toBe(旧)
  })
})

describe("[FR-003] 语音草稿字数按 Unicode 码点计", () => {
  test("[FR-003] 空白与换行也计入字数", () => {
    expect(语音草稿字数("")).toBe(0)
    expect(语音草稿字数(" ")).toBe(1)
    expect(语音草稿字数(" \n\t")).toBe(3)
    expect(语音草稿字数("你好 a\nbc")).toBe(7)
  })

  test("[FR-003] emoji 与扩展区汉字各计 1（不是 UTF-16 长度）", () => {
    expect("😀".length).toBe(2) // 守卫：确认这是代理对
    expect(语音草稿字数("😀")).toBe(1)
    expect(语音草稿字数("a😀b")).toBe(3)
    expect(语音草稿字数("𠮷")).toBe(1)
    expect(语音草稿字数("😀 \n 中文")).toBe(6)
  })
})
