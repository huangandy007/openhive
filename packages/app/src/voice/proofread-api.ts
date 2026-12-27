/**
 * 语音定稿 LLM 校对客户端（025 扩展，2026-12-13）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 对外只有两态
 *
 * `ok` 表示拿到了合法的 `{text, corrected}`；要不要改编辑器由调用方按 `corrected` 判断。
 * 其余一切（超时 / 网络 / 非 200 / 形状不对）都是 `failed`——调用方**保留原文**，
 * 并给用户看「校对未完成」。这里不抛异常、不重试：校对是增强，不是必经步骤。
 *
 * ## 超时 35 秒与内核一致
 *
 * 内核 `voice-proofread.ts` 对模型调用也设 35 秒。两头同一个数：一边等另一边等于白等。
 * 超时用 `Promise.race` 兜住「注入了不认 signal 的 send」——真实 `fetch` 会按信号中止，
 * 但这一层不该把「不发中止」当成对方的承诺。
 *
 * 路径字面量与内核 `PATH.proofread` 逐字对应（**刻意不 import 内核源码**，`#003-05`）。
 */

export const PATH = { proofread: "/openhive/voice/proofread" } as const

export const TIMEOUT_MS = 35_000

/** 只用到的那一小片 `fetch`（与 `CatalogFetch` 同形，便于注入同一个替身）。 */
export type ProofreadFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface ProofreadRequest {
  readonly text: string
  /** 分段校对时的前/后文：只供模型理解，不参与编辑落点（后端只对 text 应用 edits）。 */
  readonly contextBefore?: string
  readonly contextAfter?: string
  /** 可选专名词表（人名/地名/单位名等）；后端只用于提示词保护，不参与编辑落点。 */
  readonly glossary?: readonly string[]
  readonly providerID: string
  readonly modelID: string
}

export type ProofreadOutcome =
  | { readonly kind: "ok"; readonly text: string; readonly corrected: boolean }
  | { readonly kind: "failed" }

export interface ProofreadApi {
  proofread(input: ProofreadRequest): Promise<ProofreadOutcome>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 建一份客户端。`send` 省略 = 真实 `fetch`；测试注入替身。 */
export function createProofreadApi(
  send: ProofreadFetch = (input, init) => fetch(input, init),
  timeoutMs = TIMEOUT_MS,
): ProofreadApi {
  return {
    async proofread(input) {
      const 控制器 = new AbortController()
      let 定时器: ReturnType<typeof setTimeout> | undefined
      const 超时 = new Promise<never>((_, reject) => {
        定时器 = setTimeout(() => {
          控制器.abort()
          reject(new Error("proofread timeout"))
        }, timeoutMs)
      })

      let response: Response
      try {
        const 请求体: Record<string, unknown> = { text: input.text }
        if (input.contextBefore !== undefined) 请求体["contextBefore"] = input.contextBefore
        if (input.contextAfter !== undefined) 请求体["contextAfter"] = input.contextAfter
        if (input.glossary !== undefined && input.glossary.length > 0) 请求体["glossary"] = [...input.glossary]
        请求体["providerID"] = input.providerID
        请求体["modelID"] = input.modelID
        response = await Promise.race([
          send(PATH.proofread, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(请求体),
            signal: 控制器.signal,
          }),
          超时,
        ])
      } catch {
        return { kind: "failed" }
      } finally {
        clearTimeout(定时器)
      }

      if (!response.ok) return { kind: "failed" }

      let body: unknown
      try {
        body = await response.json()
      } catch {
        return { kind: "failed" }
      }

      if (!isRecord(body)) return { kind: "failed" }
      const text = body["text"]
      const corrected = body["corrected"]
      if (typeof text !== "string" || typeof corrected !== "boolean") return { kind: "failed" }
      return { kind: "ok", text, corrected }
    },
  }
}
