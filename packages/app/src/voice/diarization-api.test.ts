/**
 * 说话人分离会话查询客户端（031）：`GET /stt/diarization/sessions/{sessionId}`。
 *
 * 路径用字面量断言（`#003-05`）：不引实现常量，否则实现和自己比对。
 * 失败语义：超时 / 网络 / 非 200（含 404）/ JSON 坏 / 形状非法一律 `failed`，不抛异常、不重试。
 */

import { describe, expect, test } from "bun:test"
import { createDiarizationApi, type SpeakerDiarization } from "./diarization-api"
import type { ProofreadFetch } from "./proofread-api"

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

const 段1 = { id: "seg-1", startMs: 0, endMs: 3950, text: "你好", embedding: [0.1, -0.2, 0.3] }
const 段2 = { id: "seg-2", startMs: 4000, endMs: 8200, text: "收到" }

describe("说话人分离会话查询客户端", () => {
  test("[FR-024] GET 到同源字面量路径，sessionId 逐段转义，带 cookie，无请求体/认证头/音频", async () => {
    const id = "case/1 2?x"
    const 存前 = localStorage.length
    const { send, calls } = 替身(() => json({ sessionId: id, segments: [] }))

    await createDiarizationApi(send).session(id)

    expect(calls[0]?.input).toBe("/stt/diarization/sessions/case%2F1%202%3Fx")
    expect(new URL(calls[0]!.input, "https://example.test").search).toBe("")
    expect(calls[0]?.init?.method).toBe("GET")
    expect(calls[0]?.init?.credentials).toBe("same-origin")
    expect(calls[0]?.init?.body).toBeUndefined()
    const 头 = new Headers(calls[0]?.init?.headers)
    expect(头.get("authorization")).toBeNull()
    expect(头.get("content-type")).toBeNull()
    expect(localStorage.length).toBe(存前)
  })

  test("[FR-024] 200 ＋ 合法段 ⇒ ok（camelCase 字段原样带出，剥离未知字段/音频）", async () => {
    const 带未知字段 = { ...段1, audio: "BASE64-AUDIO", speaker: "s1" }
    const { send } = 替身(() => json({ sessionId: "sess-1", segments: [带未知字段, 段2], extra: "x" }))

    const 结果 = await createDiarizationApi(send).session("sess-1")

    expect(结果).toEqual({ kind: "ok", sessionId: "sess-1", segments: [段1, 段2] })
  })

  test("[FR-024] 200 ＋ 空 segments ⇒ ok（不伪造段，交由调用方按无段降级）", async () => {
    const { send } = 替身(() => json({ sessionId: "sess-1", segments: [] }))

    expect(await createDiarizationApi(send).session("sess-1")).toEqual({
      kind: "ok",
      sessionId: "sess-1",
      segments: [],
    })
  })

  test("[FR-024][FR-025] 200 但形状不对 ⇒ failed（不猜、不伪造段）", async () => {
    const 坏体们: unknown[] = [
      null,
      [],
      "ok",
      {},
      { sessionId: "sess-1" },
      { sessionId: "sess-1", segments: "x" },
      { sessionId: 1, segments: [] },
      { sessionId: "other", segments: [] },
      { sessionId: "", segments: [] },
      { sessionId: "sess-1", segments: [null] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1 }] },
      { sessionId: "sess-1", segments: [{ id: "", startMs: 0, endMs: 1, text: "x" }] },
      { sessionId: "sess-1", segments: [{ id: 1, startMs: 0, endMs: 1, text: "x" }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: "0", endMs: 1, text: "x" }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: "1", text: "x" }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1, text: 1 }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1, text: "x", embedding: null }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1, text: "x", embedding: "x" }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1, text: "x", embedding: [1, "2"] }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 0, endMs: 1, text: "x", embedding: [1, null] }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: -1, endMs: 1, text: "x" }] },
      { sessionId: "sess-1", segments: [{ id: "seg-1", startMs: 10, endMs: 5, text: "x" }] },
      { sessionId: "sess-1", segments: [段1, { ...段2, id: "seg-1" }] },
    ]
    for (const 坏 of 坏体们) {
      const { send } = 替身(() => json(坏))
      expect(await createDiarizationApi(send).session("sess-1")).toEqual({ kind: "failed" })
    }
  })

  test("[FR-024][FR-025] 非 200（404 / 400 / 401 / 500）⇒ failed（含会话不存在）", async () => {
    for (const status of [404, 400, 401, 500]) {
      const { send } = 替身(() => json({ error: status === 404 ? "session_not_found" : "x" }, status))
      expect(await createDiarizationApi(send).session("sess-1")).toEqual({ kind: "failed" })
    }
  })

  test("[FR-025] 200 但非 JSON / JSON 坏 ⇒ failed", async () => {
    const 坏响应们: Array<() => Response> = [
      () => new Response("not json", { status: 200 }),
      () => new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
      () => ({ ok: true, json: () => Promise.reject(new SyntaxError("bad json")) }) as unknown as Response,
    ]
    for (const 造响应 of 坏响应们) {
      const { send } = 替身(() => 造响应())
      expect(await createDiarizationApi(send).session("sess-1")).toEqual({ kind: "failed" })
    }
  })

  test("[FR-025] 连接抛错（异步/同步）⇒ failed（不向外抛）", async () => {
    const 异步: ProofreadFetch = async () => {
      throw new TypeError("Failed to fetch")
    }
    const 同步: ProofreadFetch = () => {
      throw new TypeError("Failed to fetch")
    }
    expect(await createDiarizationApi(异步).session("sess-1")).toEqual({ kind: "failed" })
    expect(await createDiarizationApi(同步).session("sess-1")).toEqual({ kind: "failed" })
  })

  test("[FR-024][FR-025] 超时 ⇒ failed（请求被 abort，不无限等）", async () => {
    let aborted = false
    const send: ProofreadFetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true
          reject(new DOMException("The operation was aborted.", "AbortError"))
        })
      })

    expect(await createDiarizationApi(send, 5).session("sess-1")).toEqual({ kind: "failed" })
    expect(aborted).toBe(true)
  })

  test("[FR-025] 响应体读取也受超时约束（json 挂起 ⇒ failed）", async () => {
    const send: ProofreadFetch = async () =>
      ({ ok: true, json: () => new Promise<never>(() => {}) }) as unknown as Response

    expect(await createDiarizationApi(send, 5).session("sess-1")).toEqual({ kind: "failed" })
  })

  test("[FR-025] 成功后清理超时定时器（不再触发 abort）", async () => {
    let 信号: AbortSignal | undefined
    const send: ProofreadFetch = async (_input, init) => {
      信号 = init?.signal ?? undefined
      return json({ sessionId: "sess-1", segments: [] })
    }

    await createDiarizationApi(send, 20).session("sess-1")
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(信号?.aborted).toBe(false)
  })

  test("[FR-024] 可选质量字段 rmsDbfs / speakerStability 原样解析；非法数值整体 failed", async () => {
    const 带质量 = {
      ...段1,
      rmsDbfs: -22.5,
      speakerStability: 0.31,
    }
    const { send } = 替身(() => json({ sessionId: "sess-1", segments: [带质量, 段2] }))
    expect(await createDiarizationApi(send).session("sess-1")).toEqual({
      kind: "ok",
      sessionId: "sess-1",
      segments: [带质量, 段2],
    })
    const 坏质量们: unknown[] = [
      { ...段1, rmsDbfs: "x" },
      { ...段1, rmsDbfs: null },
      { ...段1, rmsDbfs: Number.NaN },
      { ...段1, speakerStability: "0.5" },
      { ...段1, speakerStability: Number.POSITIVE_INFINITY },
    ]
    for (const 坏 of 坏质量们) {
      const { send: sendBad } = 替身(() => json({ sessionId: "sess-1", segments: [坏] }))
      expect(await createDiarizationApi(sendBad).session("sess-1")).toEqual({ kind: "failed" })
    }
  })

  test("[FR-024] 空/空白 sessionId ⇒ failed 且不发请求", async () => {
    const { send, calls } = 替身(() => json({ sessionId: "x", segments: [] }))
    const api = createDiarizationApi(send)

    expect(await api.session("")).toEqual({ kind: "failed" })
    expect(await api.session("   ")).toEqual({ kind: "failed" })
    expect(calls.length).toBe(0)
  })
})

describe("后端混合说话人分离字段（speakerDiarization）与 speakers 查询参数", () => {
  const 后端分配: SpeakerDiarization = {
    speakers: [{ id: "s1" }, { id: "s2" }],
    assignments: [
      { segmentId: "seg-1", speakerId: "s1", confidence: "high" },
      { segmentId: "seg-2", speakerId: "s2", confidence: "low" },
    ],
  }

  test("[FR-013] 200 带合法 speakerDiarization ⇒ ok 原样带出分配；带 speakers 参数拼查询串", async () => {
    const { send, calls } = 替身(() =>
      json({ sessionId: "sess-1", segments: [段1, 段2], speakerDiarization: 后端分配 }),
    )
    const api = createDiarizationApi(send)
    const 结果 = await api.session("sess-1", { speakers: 2 })
    expect(calls[0]?.input).toBe("/stt/diarization/sessions/sess-1?speakers=2")
    expect(结果).toEqual({
      kind: "ok",
      sessionId: "sess-1",
      segments: [段1, 段2],
      speakerDiarization: 后端分配,
    })
  })

  test("[FR-013] 无 speakerDiarization 保持旧形状（不带可选字段）；非法 speakers 选项不发查询参数", async () => {
    const { send, calls } = 替身(() => json({ sessionId: "sess-1", segments: [] }))
    const api = createDiarizationApi(send)
    expect(await api.session("sess-1")).toEqual({ kind: "ok", sessionId: "sess-1", segments: [] })
    expect(calls[0]?.input).toBe("/stt/diarization/sessions/sess-1")
    await api.session("sess-1", { speakers: 0 })
    await api.session("sess-1", { speakers: Number.NaN })
    expect(calls[1]?.input).toBe("/stt/diarization/sessions/sess-1")
    expect(calls[2]?.input).toBe("/stt/diarization/sessions/sess-1")
  })

  test("[FR-024][FR-025] speakerDiarization 形状非法或覆盖不完整 ⇒ failed", async () => {
    const 坏们: unknown[] = [
      { sessionId: "sess-1", segments: [段1, 段2], speakerDiarization: null },
      { sessionId: "sess-1", segments: [段1, 段2], speakerDiarization: {} },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: { speakers: [{ id: "" }], assignments: [] },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }, { id: "s1" }],
          assignments: 后端分配.assignments,
        },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }],
          assignments: [
            { segmentId: "seg-1", speakerId: "s1", confidence: "high" },
            { segmentId: "seg-2", speakerId: "s2", confidence: "high" },
          ],
        },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }, { id: "s2" }],
          assignments: [{ segmentId: "seg-1", speakerId: "s1", confidence: "high" }],
        },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }, { id: "s2" }],
          assignments: [
            { segmentId: "seg-1", speakerId: "s1", confidence: "high" },
            { segmentId: "seg-1", speakerId: "s2", confidence: "high" },
          ],
        },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }, { id: "s2" }],
          assignments: [
            { segmentId: "seg-1", speakerId: "s1", confidence: "medium" },
            { segmentId: "seg-2", speakerId: "s2", confidence: "high" },
          ],
        },
      },
      {
        sessionId: "sess-1",
        segments: [段1, 段2],
        speakerDiarization: {
          speakers: [{ id: "s1" }, { id: "s2" }],
          assignments: [
            { segmentId: "seg-1", speakerId: "s1", confidence: "high" },
            { segmentId: "seg-404", speakerId: "s2", confidence: "high" },
          ],
        },
      },
    ]
    for (const 坏 of 坏们) {
      const { send } = 替身(() => json(坏))
      expect(await createDiarizationApi(send).session("sess-1")).toEqual({ kind: "failed" })
    }
  })
})
