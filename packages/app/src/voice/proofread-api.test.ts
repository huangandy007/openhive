/**
 * 语音校对客户端（025 扩展，2026-12-13）：`POST /openhive/voice/proofread`。
 *
 * 这一层只回答一件事：**要不要改编辑器**。所以对外只有两态——
 * `ok`（拿到了合法的 `{text, corrected}`，是否替换由调用方按 `corrected` 决定）
 * 与 `failed`（超时 / 网络 / 非 200 / 形状不对）。失败时调用方必须保留原文。
 *
 * 路径用**字面量**断言（`#003-05`）：不引 `PATH` 常量，否则实现和自己比对。
 */

import { describe, expect, test } from "bun:test"
import { createProofreadApi, TIMEOUT_MS, type ProofreadFetch } from "./proofread-api"

function 替身(应答: (call: { input: string; init?: RequestInit }) => Response | Promise<Response>): {
  send: ProofreadFetch
  calls: Array<{ readonly input: string; readonly init?: RequestInit }>
} {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = []
  const send: ProofreadFetch = async (input, init) => {
    calls.push({ input, init })
    return 应答({ input, init })
  }
  return { send, calls }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

const 请求 = { text: "现代工作的特点是肌肤持续不断的上下文切换。", providerID: "deepseek", modelID: "deepseek-flash" }

describe("语音校对客户端", () => {
  test("POST 到同源字面量路径，体是 text ＋ providerID/modelID，带 cookie", async () => {
    const { send, calls } = 替身(() => json({ text: 请求.text, corrected: false }))

    await createProofreadApi(send).proofread(请求)

    expect(calls[0]?.input).toBe("/openhive/voice/proofread")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.credentials).toBe("same-origin")
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
    // 体就是序列化后的原文（不绕 `String()`：客户端写的本来就是字符串）。
    expect(calls[0]?.init?.body).toBe(JSON.stringify(请求))
  })

  test("分段请求可选带 contextBefore / contextAfter；未提供时不发多余字段", async () => {
    const { send, calls } = 替身(() => json({ text: 请求.text, corrected: false }))
    await createProofreadApi(send).proofread({
      ...请求,
      contextBefore: "前文",
      contextAfter: "后文",
    })

    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      text: 请求.text,
      contextBefore: "前文",
      contextAfter: "后文",
      providerID: 请求.providerID,
      modelID: 请求.modelID,
    })

    await createProofreadApi(send).proofread({ ...请求, contextBefore: "仅前文" })
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      text: 请求.text,
      contextBefore: "仅前文",
      providerID: 请求.providerID,
      modelID: 请求.modelID,
    })

    await createProofreadApi(send).proofread({ ...请求, glossary: ["欧文分校", "格洛丽亚"] })
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      text: 请求.text,
      glossary: ["欧文分校", "格洛丽亚"],
      providerID: 请求.providerID,
      modelID: 请求.modelID,
    })
  })

  test("200 ＋ 合法体 ⇒ ok（原样带出 text / corrected）", async () => {
    const { send } = 替身(() => json({ text: "现代工作的特点是几乎持续不断的上下文切换。", corrected: true }))

    const 结果 = await createProofreadApi(send).proofread(请求)

    expect(结果).toEqual({ kind: "ok", text: "现代工作的特点是几乎持续不断的上下文切换。", corrected: true })
  })

  test("200 ＋ corrected=false ⇒ 仍是 ok（模型认为无需改动，不是失败）", async () => {
    const { send } = 替身(() => json({ text: 请求.text, corrected: false }))
    expect(await createProofreadApi(send).proofread(请求)).toEqual({
      kind: "ok",
      text: 请求.text,
      corrected: false,
    })
  })

  test("200 但形状不对 ⇒ failed（不猜、不拿原文冒充结果）", async () => {
    for (const 坏 of [
      {},
      { text: 请求.text },
      { text: 1, corrected: false },
      { text: 请求.text, corrected: "false" },
      [],
      "换了整句",
    ]) {
      const { send } = 替身(() => json(坏))
      expect(await createProofreadApi(send).proofread(请求)).toEqual({ kind: "failed" })
    }
  })

  test("非 200（401 / 400 / 500）⇒ failed", async () => {
    for (const status of [401, 400, 500]) {
      const { send } = 替身(() => json({ error: "x" }, status))
      expect(await createProofreadApi(send).proofread(请求)).toEqual({ kind: "failed" })
    }
  })

  test("连接抛错 ⇒ failed", async () => {
    const { send } = 替身(() => {
      throw new TypeError("Failed to fetch")
    })
    expect(await createProofreadApi(send).proofread(请求)).toEqual({ kind: "failed" })
  })

  test("超时 ⇒ failed（请求被 abort，不无限等）", async () => {
    let aborted = false
    const send: ProofreadFetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true
          reject(new DOMException("The operation was aborted.", "AbortError"))
        })
      })

    expect(await createProofreadApi(send, 5).proofread(请求)).toEqual({ kind: "failed" })
    expect(aborted).toBe(true)
  })

  test("默认超时 35 秒（客户端上限与内核 35 秒一致）", () => {
    expect(TIMEOUT_MS).toBe(35_000)
  })
})
