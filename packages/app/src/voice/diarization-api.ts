/**
 * 说话人分离会话查询客户端（031）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 对外只有两态
 *
 * `ok` 表示拿到了合法的 `{sessionId, segments}`（段元数据 + 文本，**无音频、无 speaker 标签**，
 * 聚类在前端完成）；其余一切（超时 / 网络 / 非 200 含 404 / JSON 坏 / 形状不对）都是 `failed`——
 * 调用方保留原始合成文本并降级提示「说话人分离不可用/未分离」，不伪造说话人（FR-024 / FR-025）。
 * 这里不抛异常、不重试；不写 localStorage / IndexedDB 等任何持久化。
 *
 * ## 超时与 proofread-api 同一风格（35 秒）
 *
 * 复用 `ProofreadFetch` 与 `TIMEOUT_MS`；超时用 `Promise.race` 兜住「注入了不认 signal 的 send」，
 * 并在请求/响应体读取结束后清理定时器。路径字面量与 contracts/stt-diarization.md §4 逐字对应
 *（**刻意不 import 服务端源码**，`#003-05`）。
 */

import type { VoiceSegmentRecord } from "../center/views/richtext/voice-session-types"
import { TIMEOUT_MS, type ProofreadFetch } from "./proofread-api"

export interface SpeakerDiarizationAssignment {
  readonly segmentId: string
  readonly speakerId: string
  readonly confidence: "high" | "low"
}

export interface SpeakerDiarization {
  readonly speakers: readonly { readonly id: string }[]
  readonly assignments: readonly SpeakerDiarizationAssignment[]
}

export interface DiarizationSession {
  readonly sessionId: string
  readonly segments: readonly VoiceSegmentRecord[]
  readonly speakerDiarization?: SpeakerDiarization
}

export type DiarizationOutcome =
  | {
      readonly kind: "ok"
      readonly sessionId: string
      readonly segments: readonly VoiceSegmentRecord[]
      readonly speakerDiarization?: SpeakerDiarization
    }
  | { readonly kind: "failed" }

export interface DiarizationSessionOptions {
  /** 预设说话人数（对话固定 2；审讯 2–4）；仅正整数时作为 `?speakers=` 传给后端。 */
  readonly speakers?: number
}

export interface DiarizationApi {
  session(sessionId: string, options?: DiarizationSessionOptions): Promise<DiarizationOutcome>
}

const 路径前缀 = "/stt/diarization/sessions/"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function 解析段(value: unknown): VoiceSegmentRecord | undefined {
  if (!isRecord(value)) return undefined
  const id = value["id"]
  const startMs = value["startMs"]
  const endMs = value["endMs"]
  const text = value["text"]
  if (typeof id !== "string" || id.length === 0) return undefined
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || startMs < 0) return undefined
  if (typeof endMs !== "number" || !Number.isFinite(endMs) || endMs < startMs) return undefined
  if (typeof text !== "string") return undefined
  const embedding = value["embedding"]
  if (embedding !== undefined) {
    if (!Array.isArray(embedding)) return undefined
    for (const 分量 of embedding) {
      if (typeof 分量 !== "number" || !Number.isFinite(分量)) return undefined
    }
    const rmsDbfs = value["rmsDbfs"]
    const speakerStability = value["speakerStability"]
    if (rmsDbfs !== undefined && (typeof rmsDbfs !== "number" || !Number.isFinite(rmsDbfs))) return undefined
    if (
      speakerStability !== undefined &&
      (typeof speakerStability !== "number" || !Number.isFinite(speakerStability))
    ) {
      return undefined
    }
    return {
      id,
      startMs,
      endMs,
      text,
      embedding: [...embedding] as number[],
      ...(rmsDbfs === undefined ? {} : { rmsDbfs }),
      ...(speakerStability === undefined ? {} : { speakerStability }),
    }
  }
  const rmsOnly = value["rmsDbfs"]
  const stabilityOnly = value["speakerStability"]
  if (rmsOnly !== undefined && (typeof rmsOnly !== "number" || !Number.isFinite(rmsOnly))) return undefined
  if (
    stabilityOnly !== undefined &&
    (typeof stabilityOnly !== "number" || !Number.isFinite(stabilityOnly))
  ) {
    return undefined
  }
  return {
    id,
    startMs,
    endMs,
    text,
    ...(rmsOnly === undefined ? {} : { rmsDbfs: rmsOnly }),
    ...(stabilityOnly === undefined ? {} : { speakerStability: stabilityOnly }),
  }
}

async function 查询Json(send: ProofreadFetch, url: string, timeoutMs: number): Promise<unknown | undefined> {
  const 控制器 = new AbortController()
  let 定时器: ReturnType<typeof setTimeout> | undefined
  const 超时 = new Promise<never>((_, reject) => {
    定时器 = setTimeout(() => {
      控制器.abort()
      reject(new Error("diarization timeout"))
    }, timeoutMs)
  })

  try {
    const response = await Promise.race([
      send(url, {
        method: "GET",
        credentials: "same-origin",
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

/** 解析后端混合分离分配；undefined=不带该字段；null=形状非法。 */
function 解析说话人分离(
  value: unknown,
  segments: readonly VoiceSegmentRecord[],
): SpeakerDiarization | null | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) return null
  const rawSpeakers = value["speakers"]
  const rawAssignments = value["assignments"]
  if (!Array.isArray(rawSpeakers) || rawSpeakers.length === 0) return null
  if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) return null
  const speakers: Array<{ readonly id: string }> = []
  const speakerIds = new Set<string>()
  for (const 原始 of rawSpeakers) {
    if (!isRecord(原始)) return null
    const id = 原始["id"]
    if (typeof id !== "string" || id.length === 0 || speakerIds.has(id)) return null
    speakerIds.add(id)
    speakers.push({ id })
  }
  const segmentIds = new Set(segments.map((段) => 段.id))
  const assignments: SpeakerDiarizationAssignment[] = []
  const seenSegments = new Set<string>()
  for (const 原始 of rawAssignments) {
    if (!isRecord(原始)) return null
    const segmentId = 原始["segmentId"]
    const speakerId = 原始["speakerId"]
    const confidence = 原始["confidence"]
    if (typeof segmentId !== "string" || segmentId.length === 0) return null
    if (!segmentIds.has(segmentId) || seenSegments.has(segmentId)) return null
    if (typeof speakerId !== "string" || !speakerIds.has(speakerId)) return null
    if (confidence !== "high" && confidence !== "low") return null
    seenSegments.add(segmentId)
    assignments.push({ segmentId, speakerId, confidence })
  }
  if (assignments.length !== segments.length) return null
  return { speakers, assignments }
}

/** 建一份客户端。`send` 省略 = 真实 `fetch`；测试注入替身。 */
export function createDiarizationApi(
  send: ProofreadFetch = (input, init) => fetch(input, init),
  timeoutMs = TIMEOUT_MS,
): DiarizationApi {
  return {
    async session(sessionId, options) {
      if (sessionId.trim().length === 0) return { kind: "failed" }
      const speakers = options?.speakers
      const query =
        typeof speakers === "number" && Number.isInteger(speakers) && speakers > 0 && speakers <= 8
          ? `?speakers=${speakers}`
          : ""
      const body = await 查询Json(send, `${路径前缀}${encodeURIComponent(sessionId)}${query}`, timeoutMs)
      if (!isRecord(body)) return { kind: "failed" }
      const 返回id = body["sessionId"]
      const 原始段们 = body["segments"]
      if (typeof 返回id !== "string" || 返回id !== sessionId) return { kind: "failed" }
      if (!Array.isArray(原始段们)) return { kind: "failed" }

      const segments: VoiceSegmentRecord[] = []
      const 已见id = new Set<string>()
      for (const 原始 of 原始段们) {
        const 段 = 解析段(原始)
        if (!段 || 已见id.has(段.id)) return { kind: "failed" }
        已见id.add(段.id)
        segments.push(段)
      }
      const speakerDiarization = 解析说话人分离(body["speakerDiarization"], segments)
      if (speakerDiarization === null) return { kind: "failed" }
      return {
        kind: "ok",
        sessionId: 返回id,
        segments,
        ...(speakerDiarization === undefined ? {} : { speakerDiarization }),
      }
    },
  }
}
