/**
 * 语音收尾后的校对编排（025 扩展，2026-12-13）。
 *
 * 触发时机只有一个：语音会话从 `finalizing` 收尾到 `idle`。本模块只做编排，
 * 所有副作用都通过注入的接缝（编辑器 / 原文 / 队列 / 模型 / 客户端 / 替换）观察：
 *
 * - 前置不满足（没编辑器、定稿还在队列里、没有原文、没有模型、原文不唯一）⇒ **一次模型都不调**；
 * - 调过模型之后，用户改过字 / 替换失败 / 请求失败 ⇒ 相位落到 `skipped` 或 `failed`，
 *   原文保留；
 * - `cancel()` 之后，在途结果**不许再落相位**（切会话 / 取消 / 卸载都走它）。
 */

import { describe, expect, test } from "bun:test"
import { createProofreadRun, type ProofreadPhase } from "./proofread-run"
import type { ProofreadOutcome, ProofreadRequest } from "@/voice/proofread-api"

const 原文 = "现代工作的特点是肌肤持续不断的上下文切换。"
const 校对后 = "现代工作的特点是几乎持续不断的上下文切换。"

interface 场景选项 {
  readonly 编辑器?: HTMLElement | null
  readonly raw?: string
  readonly pending?: number
  readonly model?: { providerID: string; modelID: string } | null
  readonly 应答?: (请求: ProofreadRequest) => Promise<ProofreadOutcome>
  readonly 替换?: () => boolean
}

function 场景(选项: 场景选项 = {}) {
  const root = document.createElement("div")
  root.textContent = 原文
  const 相位: Array<ProofreadPhase | undefined> = []
  const 请求: ProofreadRequest[] = []
  const 替换调用: Array<{ root: HTMLElement; snapshot: string; raw: string; corrected: string }> = []

  const 编辑器 = 选项.编辑器 === undefined ? root : (选项.编辑器 ?? undefined)
  const run = createProofreadRun({
    editor: () => 编辑器,
    raw: () => 选项.raw ?? 原文,
    pending: () => 选项.pending ?? 0,
    model: () =>
      选项.model === null ? undefined : (选项.model ?? { providerID: "deepseek", modelID: "deepseek-flash" }),
    api: {
      proofread: async (输入) => {
        请求.push(输入)
        return (选项.应答 ?? (async () => ({ kind: "ok", text: 校对后, corrected: true })))(输入)
      },
    },
    replace: (输入) => {
      替换调用.push(输入)
      return 选项.替换?.() ?? true
    },
    setPhase: (值) => {
      相位.push(值)
    },
  })

  return { root, run, 相位, 请求, 替换调用 }
}

describe("校对编排", () => {
  test("没有编辑器 / 没模型 ⇒ 一次模型都不调，相位不变", async () => {
    for (const 选项 of [{ 编辑器: null }, { model: null }] as const) {
      const { run, 相位, 请求 } = 场景(选项)
      await run.start()
      expect(请求).toHaveLength(0)
      expect(相位).toEqual([])
    }
  })

  test("定稿还在插入队列里 / 没有原文 ⇒ 不调模型", async () => {
    for (const 选项 of [{ pending: 1 }, { raw: "  " }] as const) {
      const { run, 相位, 请求 } = 场景(选项)
      await run.start()
      expect(请求).toHaveLength(0)
      expect(相位).toEqual([])
    }
  })

  test("原文在编辑器里不唯一 ⇒ 不调模型（改了也不知道改哪一处）", async () => {
    const root = document.createElement("div")
    root.textContent = `${原文}${原文}`
    const { run, 相位, 请求 } = 场景({ 编辑器: root, 应答: async () => ({ kind: "ok", text: 校对后, corrected: true }) })

    // 场景里的 `raw()` 默认是原文，snapshot 取的是 root.textContent（两份原文）。
    await run.start()
    expect(请求).toHaveLength(0)
    expect(相位).toEqual([])
  })

  test("模型改出内容 ⇒ checking → corrected，替换收到当时的快照与原文", async () => {
    const { root, run, 相位, 替换调用 } = 场景()

    await run.start()

    expect(相位).toEqual(["checking", "corrected"])
    expect(替换调用).toHaveLength(1)
    expect(替换调用[0]?.root).toBe(root)
    expect(替换调用[0]?.snapshot).toBe(原文)
    expect(替换调用[0]?.raw).toBe(原文)
    expect(替换调用[0]?.corrected).toBe(校对后)
  })

  test("模型认为无需改动 ⇒ checking → skipped，替换不调", async () => {
    const { run, 相位, 替换调用 } = 场景({ 应答: async () => ({ kind: "ok", text: 原文, corrected: false }) })

    await run.start()

    expect(相位).toEqual(["checking", "skipped"])
    expect(替换调用).toHaveLength(0)
  })

  test("请求失败 ⇒ checking → failed，替换不调", async () => {
    const { run, 相位, 替换调用 } = 场景({ 应答: async () => ({ kind: "failed" }) })

    await run.start()

    expect(相位).toEqual(["checking", "failed"])
    expect(替换调用).toHaveLength(0)
  })

  test("用户在校对期间改了字（替换返回 false）⇒ checking → skipped", async () => {
    const { run, 相位 } = 场景({ 替换: () => false })

    await run.start()

    expect(相位).toEqual(["checking", "skipped"])
  })

  test("cancel 之后在途结果不再落相位，也不替换", async () => {
    let 放行: (() => void) | undefined
    const 等 = new Promise<void>((resolve) => {
      放行 = resolve
    })
    const { run, 相位, 替换调用 } = 场景({
      应答: async () => {
        await 等
        return { kind: "ok", text: 校对后, corrected: true }
      },
    })

    const 在途 = run.start()
    expect(相位).toEqual(["checking"])
    run.cancel()
    放行?.()
    await 在途

    expect(相位).toEqual(["checking", undefined])
    expect(替换调用).toHaveLength(0)
  })

  test("重入：上一次还在途时再 start 不会发第二次请求", async () => {
    let 放行: (() => void) | undefined
    const 等 = new Promise<void>((resolve) => {
      放行 = resolve
    })
    const { run, 请求 } = 场景({
      应答: async () => {
        await 等
        return { kind: "ok", text: 校对后, corrected: true }
      },
    })

    const 一 = run.start()
    const 二 = run.start()
    放行?.()
    await Promise.all([一, 二])

    expect(请求).toHaveLength(1)
  })

  test("客户端意外抛错 ⇒ failed（不让一条异常掀翻右栏）", async () => {
    const { run, 相位 } = 场景({
      应答: async () => {
        throw new Error("boom")
      },
    })

    await run.start()

    expect(相位).toEqual(["checking", "failed"])
  })
})
