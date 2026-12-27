/**
 * 语音结构客户端（031）：`POST /openhive/voice/paragraph` 与 `POST /openhive/voice/record`。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 对外两态（fail-open）
 *
 * - 段落：`ok` 只接受后端 `status="formatted"|"unchanged"` + 字符串 `text`；后端 `failed`、
 *   非 200 / JSON 坏 / 形状非法 / 超时 / 网络错误一律 `failed`，调用方保留校对文本（FR-007 / FR-025）。
 * - 整理：`ok` 带出后端合法 `status="ok"|"partial"|"failed"` 与**只经形状校验的块**（保留 `fallback`
 *   块供前端展示）；非 200 / JSON 坏 / 块非法一律 `failed`，`status="ok"|"partial"` 但 `blocks` 为空
 *   也按 `failed` 处理（FR-012），调用方保留原始转写。事实校验以后端为准，前端不重复实现。
 *
 * 这里不抛异常、不重试；不写 localStorage / IndexedDB 等任何持久化。超时与 `proofread-api`
 * 同一风格（复用 `ProofreadFetch` / `TIMEOUT_MS`，35 秒），每个请求独立中止并清理定时器。
 * 路径字面量与 contracts/voice-structure-api.md §4 逐字对应（**刻意不 import 服务端源码**，`#003-05`）。
 */

import type { VoiceRecordBlock } from "../center/views/richtext/voice-session-types"
import { TIMEOUT_MS, type ProofreadFetch } from "./proofread-api"

const PATH = {
  paragraph: "/openhive/voice/paragraph",
  record: "/openhive/voice/record",
} as const

export interface ParagraphRequest {
  readonly text: string
  readonly providerID: string
  readonly modelID: string
  readonly glossary?: readonly string[]
}

export type ParagraphOutcome =
  | { readonly kind: "ok"; readonly status: "formatted" | "unchanged"; readonly text: string }
  | { readonly kind: "failed" }

export interface RecordSpeakerInput {
  readonly id: string
  readonly label: string
  readonly role?: string
  readonly roleLabel?: string
}

export interface RecordTurnInput {
  readonly id: string
  readonly speakerId: string
  readonly startMs: number
  readonly endMs: number
  readonly text: string
}

export interface RecordRequest {
  readonly mode: "dialogue" | "interrogation"
  readonly speakers: readonly RecordSpeakerInput[]
  readonly turns: readonly RecordTurnInput[]
  readonly providerID: string
  readonly modelID: string
  readonly glossary?: readonly string[]
}

export type RecordOutcome =
  | {
      readonly kind: "ok"
      readonly status: "ok" | "partial" | "failed"
      readonly blocks: readonly VoiceRecordBlock[]
    }
  | { readonly kind: "failed" }

export interface StructureApi {
  paragraph(input: ParagraphRequest): Promise<ParagraphOutcome>
  record(input: RecordRequest): Promise<RecordOutcome>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function 非空串(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

async function 请求Json(
  send: ProofreadFetch,
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown | undefined> {
  const 控制器 = new AbortController()
  let 定时器: ReturnType<typeof setTimeout> | undefined
  const 超时 = new Promise<never>((_, reject) => {
    定时器 = setTimeout(() => {
      控制器.abort()
      reject(new Error("structure timeout"))
    }, timeoutMs)
  })

  try {
    const response = await Promise.race([
      send(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: 控制器.signal,
      }),
      超时,
    ])
    if (!response.ok) return undefined
    return await Promise.race([response.json(), 超时])
  } catch {
    return undefined
  } finally {
    clearTimeout(定时器)
  }
}

function 附glossary(请求体: Record<string, unknown>, glossary: readonly string[] | undefined): void {
  if (glossary !== undefined && glossary.length > 0) 请求体["glossary"] = [...glossary]
}

function 解析块(value: unknown): VoiceRecordBlock | undefined {
  if (!isRecord(value)) return undefined
  const kind = value["kind"]
  if (kind !== "qa" && kind !== "dialogue" && kind !== "note" && kind !== "fallback") return undefined
  const 原始来源 = value["sourceTurnIds"]
  if (!Array.isArray(原始来源) || 原始来源.length === 0) return undefined
  if (!原始来源.every((id) => typeof id === "string" && id.length > 0)) return undefined
  const sourceTurnIds = [...原始来源] as string[]

  if (kind === "qa") {
    const question = value["question"]
    const answer = value["answer"]
    if (!非空串(question) || !非空串(answer)) return undefined
    const 原始确认 = value["confirmations"]
    if (原始确认 !== undefined) {
      if (!Array.isArray(原始确认) || !原始确认.every((item) => typeof item === "string")) return undefined
      return { kind, sourceTurnIds, question, answer, confirmations: [...原始确认] as string[] }
    }
    return { kind, sourceTurnIds, question, answer }
  }

  if (kind === "dialogue" || kind === "note") {
    const text = value["text"]
    if (!非空串(text)) return undefined
    return { kind, sourceTurnIds, text }
  }

  const 原始原因 = value["reasons"]
  if (!Array.isArray(原始原因) || 原始原因.length === 0) return undefined
  if (!原始原因.every((reason) => 非空串(reason))) return undefined
  return { kind: "fallback", sourceTurnIds, reasons: [...原始原因] as string[] }
}

/** 建一份客户端。`send` 省略 = 真实 `fetch`；测试注入替身。 */
export function createStructureApi(
  send: ProofreadFetch = (input, init) => fetch(input, init),
  timeoutMs = TIMEOUT_MS,
): StructureApi {
  return {
    async paragraph(input) {
      const 请求体: Record<string, unknown> = {
        text: input.text,
        providerID: input.providerID,
        modelID: input.modelID,
      }
      附glossary(请求体, input.glossary)
      const body = await 请求Json(send, PATH.paragraph, 请求体, timeoutMs)
      if (!isRecord(body)) return { kind: "failed" }
      const status = body["status"]
      const text = body["text"]
      if (typeof text !== "string") return { kind: "failed" }
      if (status === "formatted" || status === "unchanged") return { kind: "ok", status, text }
      return { kind: "failed" }
    },

    async record(input) {
      const speakers = input.speakers.map((speaker) => {
        const item: Record<string, unknown> = { id: speaker.id, label: speaker.label }
        if (speaker.role !== undefined) item["role"] = speaker.role
        if (speaker.roleLabel !== undefined) item["roleLabel"] = speaker.roleLabel
        return item
      })
      const turns = input.turns.map((turn) => ({
        id: turn.id,
        speakerId: turn.speakerId,
        startMs: turn.startMs,
        endMs: turn.endMs,
        text: turn.text,
      }))
      const 请求体: Record<string, unknown> = {
        mode: input.mode,
        speakers,
        turns,
        providerID: input.providerID,
        modelID: input.modelID,
      }
      附glossary(请求体, input.glossary)

      const body = await 请求Json(send, PATH.record, 请求体, timeoutMs)
      if (!isRecord(body)) return { kind: "failed" }
      const status = body["status"]
      if (status !== "ok" && status !== "partial" && status !== "failed") return { kind: "failed" }
      const 原始块们 = body["blocks"]
      if (!Array.isArray(原始块们)) return { kind: "failed" }

      const blocks: VoiceRecordBlock[] = []
      for (const 原始 of 原始块们) {
        const 块 = 解析块(原始)
        if (!块) return { kind: "failed" }
        blocks.push(块)
      }
      if (status !== "failed" && blocks.length === 0) return { kind: "failed" }
      return { kind: "ok", status, blocks }
    },
  }
}
