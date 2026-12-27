import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createComputed, createRoot } from "solid-js"
import type { VoiceMode, VoiceSessionDraft } from "./voice-session-types"
import {
  取会话代次,
  取校对代次,
  取语音会话,
  取语音段落状态,
  取语音模式,
  取语音草稿,
  清空全部语音草稿,
  清空语音草稿,
  设语音会话,
  设语音段落状态,
  设语音模式,
  设语音草稿文本,
  设语音草稿校对,
  推进会话代次,
  推进校对代次,
} from "./voice-draft-store"

/**
 * 031 文档语音草稿 store 扩展（FR-001 / FR-003 / FR-005 / FR-008 / FR-021 / FR-026 / FR-030）。
 *
 * 只测可观察契约：可选 mode/session/paragraph、按路径隔离、清空语义、会话代次与
 * 不写持久存储；旧 `{text,proofread}` 形状与原 030 行为逐字保持。
 */

const 会话夹具: VoiceSessionDraft = {
  mode: "dialogue",
  segments: [{ id: "seg-1", startMs: 0, endMs: 1000, text: "你好" }],
  speakers: [
    { id: "s1", label: "说话人1" },
    { id: "s2", label: "说话人2" },
  ],
  turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你好" }],
  silences: [{ startMs: 1000, endMs: 12000 }],
  rawStatus: "ready",
}

function 键集(值: object): string[] {
  return Object.keys(值).sort()
}

/** 给 Storage 挂写入探针（拷贝自 030 store 测试：happy-dom 的 Storage Proxy 不能靠原型 spy）。 */
function 挂存储探针(存储: Storage) {
  const 原写 = 存储.setItem.bind(存储)
  const 原删 = 存储.removeItem.bind(存储)
  const 原清 = 存储.clear.bind(存储)
  const 写 = mock((name: string, value: string) => 原写(name, value))
  const 删 = mock((name: string) => 原删(name))
  const 清 = mock(() => 原清())
  const 定义 = (键: "setItem" | "removeItem" | "clear", 值: unknown) =>
    Object.defineProperty(存储, 键, { value: 值, configurable: true, writable: true })
  定义("setItem", 写)
  定义("removeItem", 删)
  定义("clear", 清)
  return {
    写,
    删,
    清,
    还原() {
      定义("setItem", 原写)
      定义("removeItem", 原删)
      定义("clear", 原清)
    },
  }
}

beforeEach(() => {
  清空全部语音草稿()
})

afterEach(() => {
  清空全部语音草稿()
})

describe("旧草稿形状与默认模式 [FR-001][FR-003][FR-030]", () => {
  test("[FR-001] 未设置模式默认 dictation；仅设模式不产生可见草稿", () => {
    expect(取语音模式("a.md")).toBe("dictation")
    expect(取语音草稿("a.md")).toBe(undefined)

    设语音模式("a.md", "dialogue")
    expect(取语音模式("a.md")).toBe("dialogue")
    expect(取语音草稿("a.md")).toBe(undefined)

    设语音模式("b.md", "interrogation")
    expect(取语音模式("a.md")).toBe("dialogue")
    expect(取语音模式("b.md")).toBe("interrogation")
    expect(取语音模式("c.md")).toBe("dictation")
  })

  test("[FR-030][FR-003] 旧 {text,proofread} 深相等与键集不变；设模式后设文本保留模式", () => {
    设语音草稿文本("old.md", "原文")
    expect(取语音草稿("old.md")).toEqual({ text: "原文", proofread: { status: "idle" } })
    expect(键集(取语音草稿("old.md")!)).toEqual(["proofread", "text"])

    设语音草稿校对("old.md", "corrected")
    expect(取语音草稿("old.md")).toEqual({ text: "原文", proofread: { status: "corrected" } })
    expect(键集(取语音草稿("old.md")!)).toEqual(["proofread", "text"])

    // 对旧草稿设默认模式也不得把可选字段塞进结果（旧测试深相等不变）。
    设语音模式("old.md", "dictation")
    expect(取语音草稿("old.md")).toEqual({ text: "原文", proofread: { status: "corrected" } })
    expect(键集(取语音草稿("old.md")!)).toEqual(["proofread", "text"])

    设语音模式("m.md", "dialogue")
    设语音草稿文本("m.md", "实时")
    expect(取语音草稿("m.md")).toEqual({
      text: "实时",
      proofread: { status: "idle" },
      mode: "dialogue",
    })
    设语音草稿校对("m.md", "checking", { done: 0, total: 2 })
    expect(取语音草稿("m.md")).toEqual({
      text: "实时",
      proofread: { status: "checking", progress: { done: 0, total: 2 } },
      mode: "dialogue",
    })

    // 设回默认模式会去掉可选 mode 字段，恢复旧形状；不删除仍有的文本/校对状态。
    设语音模式("m.md", "dictation")
    expect(取语音草稿("m.md")).toEqual({
      text: "实时",
      proofread: { status: "checking", progress: { done: 0, total: 2 } },
    })
    expect(键集(取语音草稿("m.md")!)).toEqual(["proofread", "text"])
  })

  test("[FR-001][FR-030] 仅设模式后设校对状态不创建空草稿（保持旧无条目无操作语义）", () => {
    设语音模式("mode-only-check.md", "dialogue")
    设语音草稿校对("mode-only-check.md", "checking")
    expect(取语音草稿("mode-only-check.md")).toBe(undefined)
    expect(取语音模式("mode-only-check.md")).toBe("dialogue")
  })

  test("[FR-001][FR-003][FR-005] 设空文本不连带清掉 mode/session/paragraph（仅无任何可选内容才删条目）", () => {
    // 仅模式：空文本不得重置模式选择；草稿仍不可见。
    设语音模式("keep-mode.md", "dialogue")
    设语音草稿文本("keep-mode.md", "")
    expect(取语音模式("keep-mode.md")).toBe("dialogue")
    expect(取语音草稿("keep-mode.md")).toBe(undefined)

    // 有文本的草稿清空文本：保留模式，草稿回到不可见状态。
    设语音草稿文本("keep-mode.md", "草稿")
    expect(取语音草稿("keep-mode.md")).toEqual({
      text: "草稿",
      proofread: { status: "idle" },
      mode: "dialogue",
    })
    设语音草稿文本("keep-mode.md", "")
    expect(取语音模式("keep-mode.md")).toBe("dialogue")
    expect(取语音草稿("keep-mode.md")).toBe(undefined)

    // 空文本会话草稿不得被 setText("") 连带丢掉。
    设语音会话("keep-session.md", 会话夹具)
    设语音草稿文本("keep-session.md", "")
    expect(取语音会话("keep-session.md")).toEqual(会话夹具)
    expect(取语音草稿("keep-session.md")).toEqual({
      text: "",
      proofread: { status: "idle" },
      session: 会话夹具,
    })

    // 空文本段落状态同样保留。
    设语音段落状态("keep-para.md", { status: "processing" })
    设语音草稿文本("keep-para.md", "")
    expect(取语音段落状态("keep-para.md")).toEqual({ status: "processing" })
    expect(取语音草稿("keep-para.md")).toEqual({
      text: "",
      proofread: { status: "idle" },
      paragraph: { status: "processing" },
    })

    // 旧形状（无任何 031 可选字段）仍按旧语义删条目。
    设语音草稿文本("plain.md", "会删")
    设语音草稿文本("plain.md", "")
    expect(取语音草稿("plain.md")).toBe(undefined)
  })

  test("[FR-001] 读取模式建立 Solid 响应式依赖：写入模式与清空驱动重算", () => {
    const 读到: VoiceMode[] = []
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        读到.push(取语音模式("reactive.md"))
      })
      return dispose
    })

    expect(读到).toEqual(["dictation"])
    设语音模式("reactive.md", "dialogue")
    expect(读到).toEqual(["dictation", "dialogue"])
    设语音模式("reactive.md", "interrogation")
    expect(读到).toEqual(["dictation", "dialogue", "interrogation"])
    清空语音草稿("reactive.md")
    expect(读到).toEqual(["dictation", "dialogue", "interrogation", "dictation"])
    dispose()
  })
})

describe("会话与段落状态可选字段 [FR-005][FR-008]", () => {
  test("[FR-005] 会话草稿可读写；设 undefined 移除可选字段且保持旧形状", () => {
    设语音会话("s.md", 会话夹具)
    expect(取语音会话("s.md")).toEqual(会话夹具)
    expect(取语音草稿("s.md")).toEqual({
      text: "",
      proofread: { status: "idle" },
      session: 会话夹具,
    })

    设语音草稿文本("s.md", "实时转写")
    expect(取语音草稿("s.md")?.text).toBe("实时转写")
    expect(取语音草稿("s.md")?.session).toEqual(会话夹具)

    设语音会话("s.md", { ...会话夹具, rawStatus: "proofreading" })
    expect(取语音会话("s.md")?.rawStatus).toBe("proofreading")

    设语音会话("s.md", undefined)
    expect(取语音会话("s.md")).toBe(undefined)
    expect(取语音草稿("s.md")).toEqual({ text: "实时转写", proofread: { status: "idle" } })
    expect(键集(取语音草稿("s.md")!)).toEqual(["proofread", "text"])
  })

  test("[FR-005][FR-008] 段落状态可读写（含 message）；设 undefined 移除可选字段", () => {
    设语音段落状态("p.md", { status: "processing" })
    expect(取语音段落状态("p.md")).toEqual({ status: "processing" })
    expect(取语音草稿("p.md")).toEqual({
      text: "",
      proofread: { status: "idle" },
      paragraph: { status: "processing" },
    })

    设语音草稿文本("p.md", "校对稿")
    设语音段落状态("p.md", { status: "done" })
    expect(取语音段落状态("p.md")).toEqual({ status: "done" })

    设语音段落状态("p.md", { status: "failed", message: "voice.document.paragraphFailed" })
    expect(取语音段落状态("p.md")).toEqual({
      status: "failed",
      message: "voice.document.paragraphFailed",
    })
    expect(取语音草稿("p.md")).toEqual({
      text: "校对稿",
      proofread: { status: "idle" },
      paragraph: { status: "failed", message: "voice.document.paragraphFailed" },
    })

    设语音段落状态("p.md", undefined)
    expect(取语音段落状态("p.md")).toBe(undefined)
    expect(取语音草稿("p.md")).toEqual({ text: "校对稿", proofread: { status: "idle" } })

    // 只有段落状态（无文本）时移除后不留下空条目。
    设语音段落状态("ghost.md", { status: "skipped" })
    设语音段落状态("ghost.md", undefined)
    expect(取语音草稿("ghost.md")).toBe(undefined)
  })
})

describe("清空语义 [FR-003][FR-008][FR-021]", () => {
  test("[FR-008][FR-021] 清空指定路径同时清 mode/session/paragraph，其它路径不受影响", () => {
    设语音模式("a.md", "dialogue")
    设语音草稿文本("a.md", "甲文")
    设语音会话("a.md", 会话夹具)
    设语音段落状态("a.md", { status: "processing" })

    设语音模式("b.md", "interrogation")
    设语音草稿文本("b.md", "乙文")
    设语音段落状态("b.md", { status: "done" })

    清空语音草稿("a.md")

    expect(取语音草稿("a.md")).toBe(undefined)
    expect(取语音模式("a.md")).toBe("dictation")
    expect(取语音会话("a.md")).toBe(undefined)
    expect(取语音段落状态("a.md")).toBe(undefined)
    expect(取语音草稿("b.md")?.text).toBe("乙文")
    expect(取语音模式("b.md")).toBe("interrogation")
    expect(取语音段落状态("b.md")).toEqual({ status: "done" })

    清空全部语音草稿()
    expect(取语音草稿("b.md")).toBe(undefined)
    expect(取语音模式("b.md")).toBe("dictation")
    expect(取语音会话("b.md")).toBe(undefined)
    expect(取语音段落状态("b.md")).toBe(undefined)
  })

  test("[FR-021] 会话代次：单调递增、按路径隔离；清空路径/清空全部作废旧代次", () => {
    expect(取会话代次("a.md")).toBe(0)
    expect(取会话代次("b.md")).toBe(0)

    const a1 = 推进会话代次("a.md")
    expect(a1).toBeGreaterThan(0)
    expect(取会话代次("a.md")).toBe(a1)
    expect(取会话代次("b.md")).toBe(0)

    const a2 = 推进会话代次("a.md")
    expect(a2).toBeGreaterThan(a1)
    const b1 = 推进会话代次("b.md")
    expect(b1).not.toBe(a2)

    // 清空指定路径也推进该路径代次（在途会话任务作废），不影响其它路径。
    清空语音草稿("a.md")
    const a3 = 取会话代次("a.md")
    expect(a3).not.toBe(a2)
    expect(取会话代次("b.md")).toBe(b1)

    // 清空全部清掉按路径代次，但计数器不回拨：旧代次不会与新代次碰撞。
    清空全部语音草稿()
    expect(取会话代次("a.md")).toBe(0)
    const a4 = 推进会话代次("a.md")
    expect(a4).not.toBe(a3)
    expect(a4).not.toBe(a2)
  })

  test("[FR-030] 既有校对代次语义不受 031 扩展影响", () => {
    const t1 = 推进校对代次("a.md")
    expect(取校对代次("a.md")).toBe(t1)
    设语音模式("a.md", "dialogue")
    设语音会话("a.md", 会话夹具)
    设语音段落状态("a.md", { status: "processing" })
    expect(取校对代次("a.md")).toBe(t1)
    清空全部语音草稿()
    expect(取校对代次("a.md")).toBe(0)
  })
})

describe("[FR-026] 只在内存：新增状态不写持久存储", () => {
  test("[FR-026] mode/session/paragraph/代次增改清全程不调用 localStorage / sessionStorage", () => {
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话 = 挂存储探针(sessionStorage)

    try {
      设语音模式("a.md", "dialogue")
      设语音草稿文本("a.md", "你好")
      设语音会话("a.md", 会话夹具)
      设语音段落状态("a.md", { status: "processing" })
      推进会话代次("a.md")
      设语音模式("b.md", "interrogation")
      设语音段落状态("b.md", { status: "done" })
      清空语音草稿("a.md")
      清空全部语音草稿()

      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话.写.mock.calls).toEqual([])
      expect(会话.删.mock.calls).toEqual([])
      expect(会话.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检：确认包装确实接在真实 Storage 上（避免假绿）。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话.写.mock.calls.length).toBe(1)
    } finally {
      本地.还原()
      会话.还原()
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})
