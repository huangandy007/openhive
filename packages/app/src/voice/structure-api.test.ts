/**
 * 语音结构客户端（031）：`POST /openhive/voice/paragraph` 与 `POST /openhive/voice/record`。
 *
 * 路径用字面量断言（`#003-05`）：不引实现常量，否则实现和自己比对。
 * 失败语义：超时 / 网络 / 非 200 / JSON 坏 / 形状非法一律 `failed` 或 `status:"failed"`，
 * 不抛异常、不重试；调用方保留校对文本 / 原始转写（FR-007 / FR-011 / FR-012 / FR-025）。
 */

import { describe, expect, test } from "bun:test"
import type { VoiceRecordBlock } from "../center/views/richtext/voice-session-types"
import type { ProofreadFetch } from "./proofread-api"
import { createStructureApi, type StructureApi } from "./structure-api"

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

const 段落请求 = {
  text: "第一句。第二句。",
  providerID: "deepseek",
  modelID: "deepseek-flash",
}

const 对话请求 = {
  mode: "dialogue" as const,
  speakers: [
    { id: "s1", label: "说话人1" },
    { id: "s2", label: "说话人2" },
  ],
  turns: [
    { id: "t1", speakerId: "s1", startMs: 0, endMs: 3500, text: "你好" },
    { id: "t2", speakerId: "s2", startMs: 4000, endMs: 7200, text: "收到" },
  ],
  providerID: "deepseek",
  modelID: "deepseek-flash",
}

const 审讯请求 = {
  mode: "interrogation" as const,
  speakers: [
    { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲" },
    { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人" },
  ],
  turns: [
    { id: "t1", speakerId: "s1", startMs: 0, endMs: 3500, text: "你叫什么名字？" },
    { id: "t2", speakerId: "s2", startMs: 4000, endMs: 7200, text: "张三" },
  ],
  providerID: "deepseek",
  modelID: "deepseek-flash",
}

describe("段落排版客户端", () => {
  test("[FR-007] POST 到 /openhive/voice/paragraph，体是 text ＋ providerID/modelID，带 cookie 与 JSON 头", async () => {
    const { send, calls } = 替身(() => json({ status: "unchanged", text: 段落请求.text }))

    await createStructureApi(send).paragraph(段落请求)

    expect(calls[0]?.input).toBe("/openhive/voice/paragraph")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.credentials).toBe("same-origin")
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(段落请求)
    expect(JSON.parse(String(calls[0]?.init?.body))).not.toHaveProperty("glossary")
  })

  test("[FR-007] 200 formatted / unchanged ⇒ ok（原样带出 status 与 text）", async () => {
    const 应答们 = [
      { status: "formatted", text: "第一句。\n第二句。" },
      { status: "unchanged", text: 段落请求.text },
    ] as const
    for (const 应答 of 应答们) {
      const { send } = 替身(() => json({ ...应答, extra: "ignored" }))
      expect(await createStructureApi(send).paragraph(段落请求)).toEqual({ kind: "ok", ...应答 })
    }
  })

  test("[FR-007][FR-025] 200 status=failed ⇒ failed（调用方保留校对文本）", async () => {
    const { send } = 替身(() => json({ status: "failed", text: 段落请求.text }))
    expect(await createStructureApi(send).paragraph(段落请求)).toEqual({ kind: "failed" })
  })

  test("[FR-007][FR-025] 200 但形状不对 ⇒ failed", async () => {
    for (const 坏 of [
      null,
      [],
      "changed",
      {},
      { status: "formatted" },
      { status: "formatted", text: 1 },
      { status: "formatted", text: null },
      { status: "failed" },
      { status: "other", text: "x" },
    ]) {
      const { send } = 替身(() => json(坏))
      expect(await createStructureApi(send).paragraph(段落请求)).toEqual({ kind: "failed" })
    }
  })
})

describe("整理客户端（对话/审讯）", () => {
  test("[FR-011] POST 到 /openhive/voice/record，体含 mode/speakers/turns/模型，只发送契约字段", async () => {
    const 带多余字段 = {
      ...审讯请求,
      speakers: [
        { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "low" },
        { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
      ],
      turns: [
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 3500,
          text: "你叫什么名字？",
          correctedText: "你叫什么名字？",
          confidence: "high",
        },
      ],
    }
    const { send, calls } = 替身(() => json({ status: "ok", blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "纪要" }] }))
    const 待发 = {
      id: "t1",
      speakerId: "s1",
      startMs: 0,
      endMs: 3500,
      text: "你叫什么名字？",
    }

    await createStructureApi(send).record(带多余字段)

    expect(calls[0]?.input).toBe("/openhive/voice/record")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.credentials).toBe("same-origin")
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      mode: "interrogation",
      speakers: [
        { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲" },
        { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人" },
      ],
      turns: [待发],
      providerID: "deepseek",
      modelID: "deepseek-flash",
    })
  })

  test("[FR-011] 200 status=ok ＋ 合法 dialogue/note 块 ⇒ ok（只带出契约字段）", async () => {
    const 块们: readonly VoiceRecordBlock[] = [
      { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "甲：你好；乙：收到" },
      { kind: "note", sourceTurnIds: ["t2"], text: "备注" },
    ]
    const { send } = 替身(() =>
      json({
        status: "ok",
        blocks: [{ ...块们[0], modelRaw: "不应带出" }, { ...块们[1] }],
        raw: "也不应带出",
      }),
    )

    expect(await createStructureApi(send).record(对话请求)).toEqual({
      kind: "ok",
      status: "ok",
      blocks: 块们,
    })
  })

  test("[FR-011][FR-012] 200 status=partial ＋ qa/fallback 块 ⇒ ok，保留确认说明与 fallback 原因", async () => {
    const 块们: readonly VoiceRecordBlock[] = [
      {
        kind: "qa",
        sourceTurnIds: ["t1", "t2"],
        question: "你叫什么名字？",
        answer: "张三",
        confirmations: ["侦查员复述后，嫌疑人确认"],
      },
      { kind: "fallback", sourceTurnIds: ["t1", "t2"], reasons: ["关键事实未保留"] },
    ]
    const { send } = 替身(() => json({ status: "partial", blocks: 块们 }))

    expect(await createStructureApi(send).record(审讯请求)).toEqual({
      kind: "ok",
      status: "partial",
      blocks: 块们,
    })
  })

  test("[FR-012][FR-025] 200 status=failed（blocks 可空）⇒ kind=ok/status=failed（调用方保留原始转写）", async () => {
    const 块们们: ReadonlyArray<readonly VoiceRecordBlock[]> = [
      [],
      [{ kind: "fallback", sourceTurnIds: ["t1"], reasons: ["无合法块"] }],
    ]
    for (const blocks of 块们们) {
      const { send } = 替身(() => json({ status: "failed", blocks }))
      expect(await createStructureApi(send).record(对话请求)).toEqual({ kind: "ok", status: "failed", blocks })
    }
  })

  test("[FR-012] status=ok/partial 但 blocks 为空 ⇒ failed（不静默采用空整理）", async () => {
    for (const status of ["ok", "partial"]) {
      const { send } = 替身(() => json({ status, blocks: [] }))
      expect(await createStructureApi(send).record(对话请求)).toEqual({ kind: "failed" })
    }
  })

  test("[FR-012][FR-025] 200 但形状/块非法 ⇒ failed（只接受合法块）", async () => {
    const 合法qa = { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "问", answer: "答" }
    const 合法dialogue = { kind: "dialogue", sourceTurnIds: ["t1"], text: "纪要" }
    const 合法fallback = { kind: "fallback", sourceTurnIds: ["t1"], reasons: ["原因"] }
    const 坏体们: unknown[] = [
      null,
      [],
      "ok",
      {},
      { status: "other", blocks: [合法dialogue] },
      { status: "ok" },
      { status: "ok", blocks: "x" },
      { status: "ok", blocks: [null] },
      { status: "ok", blocks: [{ ...合法dialogue, kind: "unknown" }] },
      { status: "ok", blocks: [{ ...合法dialogue, sourceTurnIds: [] }] },
      { status: "ok", blocks: [{ ...合法dialogue, sourceTurnIds: "t1" }] },
      { status: "ok", blocks: [{ ...合法dialogue, sourceTurnIds: [1] }] },
      { status: "ok", blocks: [{ ...合法dialogue, text: "" }] },
      { status: "ok", blocks: [{ ...合法dialogue, text: "   " }] },
      { status: "ok", blocks: [{ kind: "note", sourceTurnIds: ["t1"] }] },
      { status: "ok", blocks: [{ ...合法qa, question: "" }] },
      { status: "ok", blocks: [{ ...合法qa, answer: 1 }] },
      { status: "ok", blocks: [{ ...合法qa, confirmations: "确认" }] },
      { status: "ok", blocks: [{ ...合法qa, confirmations: [1] }] },
      { status: "ok", blocks: [{ ...合法fallback, reasons: [] }] },
      { status: "ok", blocks: [{ kind: "fallback", sourceTurnIds: ["t1"] }] },
      { status: "ok", blocks: [{ ...合法fallback, reasons: [""] }] },
      { status: "ok", blocks: [合法dialogue, { kind: "note", sourceTurnIds: ["t1"], text: 1 }] },
    ]
    for (const 坏 of 坏体们) {
      const { send } = 替身(() => json(坏))
      expect(await createStructureApi(send).record(对话请求)).toEqual({ kind: "failed" })
    }
  })
})

describe("结构客户端共用失败语义与 glossary 透传", () => {
  const 调用们: Array<(api: StructureApi) => Promise<unknown>> = [
    (api) => api.paragraph(段落请求),
    (api) => api.record(对话请求),
  ]

  test("[FR-028] glossary 仅在提供且非空时透传（paragraph 与 record 一致）", async () => {
    const { send, calls } = 替身(({ input }) =>
      input.endsWith("/paragraph")
        ? json({ status: "unchanged", text: 段落请求.text })
        : json({ status: "ok", blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "纪要" }] }),
    )
    const api = createStructureApi(send)

    await api.paragraph({ ...段落请求, glossary: ["张三", "某某公司"] })
    await api.paragraph({ ...段落请求, glossary: [] })
    await api.paragraph(段落请求)
    await api.record({ ...对话请求, glossary: ["张三", "某某公司"] })
    await api.record({ ...对话请求, glossary: [] })
    await api.record(对话请求)

    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ ...段落请求, glossary: ["张三", "某某公司"] })
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual(段落请求)
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual(段落请求)
    expect(JSON.parse(String(calls[3]?.init?.body))).toEqual({ ...对话请求, glossary: ["张三", "某某公司"] })
    expect(JSON.parse(String(calls[4]?.init?.body))).toEqual(对话请求)
    expect(JSON.parse(String(calls[5]?.init?.body))).toEqual(对话请求)
  })

  test("[FR-025] 非 200（400 / 401 / 500）⇒ failed", async () => {
    for (const status of [400, 401, 500]) {
      for (const 调用 of 调用们) {
        const { send } = 替身(() => json({ error: "x" }, status))
        expect(await 调用(createStructureApi(send))).toEqual({ kind: "failed" })
      }
    }
  })

  test("[FR-025] 200 但非 JSON / JSON 坏 ⇒ failed", async () => {
    const 坏响应们: Array<() => Response> = [
      () => new Response("not json", { status: 200 }),
      () => new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
      () => ({ ok: true, json: () => Promise.reject(new SyntaxError("bad json")) }) as unknown as Response,
    ]
    for (const 造响应 of 坏响应们) {
      for (const 调用 of 调用们) {
        const { send } = 替身(() => 造响应())
        expect(await 调用(createStructureApi(send))).toEqual({ kind: "failed" })
      }
    }
  })

  test("[FR-025] 连接抛错（异步/同步）⇒ failed（不向外抛）", async () => {
    const 异步: ProofreadFetch = async () => {
      throw new TypeError("Failed to fetch")
    }
    const 同步: ProofreadFetch = () => {
      throw new TypeError("Failed to fetch")
    }
    for (const send of [异步, 同步]) {
      for (const 调用 of 调用们) {
        expect(await 调用(createStructureApi(send))).toEqual({ kind: "failed" })
      }
    }
  })

  test("[FR-025] 超时 ⇒ failed（请求被 abort，不无限等）", async () => {
    for (const 调用 of 调用们) {
      let aborted = false
      const send: ProofreadFetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        })
      expect(await 调用(createStructureApi(send, 5))).toEqual({ kind: "failed" })
      expect(aborted).toBe(true)
    }
  })

  test("[FR-025] 响应体读取也受超时约束（json 挂起 ⇒ failed）", async () => {
    for (const 调用 of 调用们) {
      const send: ProofreadFetch = async () =>
        ({ ok: true, json: () => new Promise<never>(() => {}) }) as unknown as Response
      expect(await 调用(createStructureApi(send, 5))).toEqual({ kind: "failed" })
    }
  })

  test("[FR-025] 成功后清理超时定时器（不再触发 abort）", async () => {
    let 信号: AbortSignal | undefined
    const send: ProofreadFetch = async (_input, init) => {
      信号 = init?.signal ?? undefined
      return json({ status: "unchanged", text: 段落请求.text })
    }

    await createStructureApi(send, 20).paragraph(段落请求)
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(信号?.aborted).toBe(false)
  })
})
