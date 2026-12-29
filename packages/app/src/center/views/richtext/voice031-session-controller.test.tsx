import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { DiarizationApi, DiarizationOutcome } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome, ProofreadRequest } from "@/voice/proofread-api"
import type {
  ParagraphOutcome,
  ParagraphRequest,
  RecordOutcome,
  RecordRequest,
  StructureApi,
} from "@/voice/structure-api"
import type { VoicePhase, VoiceState } from "@/voice/types"
import type { VoiceDraft } from "./voice-draft-store"
import {
  取语音会话,
  取语音段落状态,
  取语音模式,
  取语音草稿,
  清空全部语音草稿,
  清空语音草稿,
  设语音会话,
  设语音段落状态,
  设语音草稿文本,
  设语音模式,
} from "./voice-draft-store"
import {
  创建文档语音控制器,
  轮次校对并发上限,
  type 文档语音控制器依赖,
  type 文档语音草稿存储,
  type 角色映射输入,
  type 会话任务令牌,
} from "./voice-draft-controller"
import { 聚类说话人 } from "./voice-speaker-cluster"
import type {
  SpeakerClusterResult,
  VoiceMode,
  VoiceRecordBlock,
  VoiceSegmentRecord,
  VoiceSessionDraft,
} from "./voice-session-types"

/**
 * 031 前端控制器基础扩展（FR-001 / FR-003 / FR-005 / FR-008 / FR-021 / FR-023 / FR-025 / FR-026 / FR-030）。
 *
 * T010 只做基础编排：模式/只读守卫/会话 ID/任务令牌/清理，不实现完整 diarization/段落/整理流水线。
 * 全部依赖替身；不碰真实麦克风/定时器/网络/音频；草稿走真实模块级 store（内存），
 * 每个用例前后清空隔离。
 */

const 路径 = "docs/note.md"
const 所有者 = "document:docs/note.md#1"
const 测试模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }

interface 假语音控制器 extends VoiceController {
  deps: VoiceControllerDeps
  calls: { toggle: number; cancel: number; dispose: number }
  enterPhase(phase: VoicePhase, error?: string): void
  fail(key: string, outcome?: "error" | "idle"): void
  final(text: string): void
  partial(stable: string, volatile: string): void
}

function 建假语音控制器(deps: VoiceControllerDeps): 假语音控制器 {
  let phase: VoicePhase = "idle"
  let error: string | undefined
  const calls = { toggle: 0, cancel: 0, dispose: 0 }
  const state = (): VoiceState => (error === undefined ? { phase } : { phase, error })
  const setPhase = (next: VoicePhase, nextError?: string) => {
    phase = next
    error = nextError
    deps.onStateChange?.(state())
  }
  return {
    deps,
    calls,
    state,
    elapsedMs: () => 0,
    droppedFrames: () => 0,
    toggle() {
      calls.toggle++
      if (phase === "idle") setPhase("requesting_permission")
      else if (phase === "error") setPhase("idle")
      else if (phase === "recording") setPhase("finalizing")
    },
    cancel() {
      calls.cancel++
      if (phase !== "idle") setPhase("idle")
    },
    dispose() {
      calls.dispose++
      setPhase("idle")
    },
    enterPhase(next, nextError) {
      setPhase(next, nextError)
    },
    fail(key, outcome = "error") {
      if (outcome === "idle") setPhase("idle")
      else setPhase("error", key)
      deps.onError(key)
    },
    final(text) {
      deps.onFinal(text)
    },
    partial(stable, volatile) {
      deps.onPreview(stable, volatile)
    },
  }
}

interface 假协调器 {
  coordinator: VoiceCaptureCoordinator
  owner(): string | undefined
}

function 建假协调器(): 假协调器 {
  let current: string | undefined
  return {
    owner: () => current,
    coordinator: {
      activeOwner: () => current,
      isBlocked: (candidate) => current !== undefined && current !== candidate,
      tryAcquire: (candidate) => {
        if (current === undefined) {
          current = candidate
          return true
        }
        return current === candidate
      },
      release: (candidate) => {
        if (current === candidate) current = undefined
      },
    },
  }
}

interface 建环境选项 {
  mode?: VoiceMode
  path?: string
  ownerId?: string
  coordinator?: VoiceCaptureCoordinator
  sessionId?: () => string | undefined
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  diarizationApi?: DiarizationApi
  structureApi?: StructureApi
  cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
  configuredSpeakers?: number
  onSessionChange?: (session: VoiceSessionDraft | undefined) => void
  store?: 文档语音草稿存储
  applyInsert?: (text: string) => boolean
  glossary?: readonly string[]
}

function 建环境(选项: 建环境选项 = {}) {
  const 协调器 =
    选项.coordinator === undefined
      ? 建假协调器()
      : {
          coordinator: 选项.coordinator,
          owner: () => 选项.coordinator!.activeOwner(),
        }
  const 测试所有者 = 选项.ownerId ?? 所有者
  const toast: string[] = []
  const inserted: string[] = []
  const proofreadRequests: ProofreadRequest[] = []
  const diarizationCalls: string[] = []
  const paragraphCalls: ParagraphRequest[] = []
  const recordCalls: RecordRequest[] = []
  const 会话回调: Array<VoiceSessionDraft | undefined> = []
  let voice: 假语音控制器 | undefined

  const createVoiceController = (deps: VoiceControllerDeps): VoiceController => {
    voice = 建假语音控制器(deps)
    return voice
  }

  const 测试路径 = 选项.path ?? 路径
  const deps: 文档语音控制器依赖 = {
    path: 测试路径,
    ownerId: 测试所有者,
    coordinator: 协调器.coordinator,
    createVoiceController,
    proofreadApi: 选项.proofreadApi ?? {
      async proofread(input) {
        proofreadRequests.push(input)
        return { kind: "failed" }
      },
    },
    currentModel: 选项.currentModel ?? (() => undefined),
    toast: (key) => {
      toast.push(key)
    },
    applyInsert: (text) => {
      inserted.push(text)
      return 选项.applyInsert ? 选项.applyInsert(text) : true
    },
    draftView: {
      getSelection: () => undefined,
      setSelection: (_range) => {},
      scrollToEnd: () => {},
    },
  }
  if (选项.mode !== undefined) deps.mode = 选项.mode
  if (选项.sessionId !== undefined) deps.sessionId = 选项.sessionId
  if (选项.diarizationApi !== undefined) deps.diarizationApi = 选项.diarizationApi
  if (选项.structureApi !== undefined) deps.structureApi = 选项.structureApi
  if (选项.cluster !== undefined) deps.cluster = 选项.cluster
  if (选项.configuredSpeakers !== undefined) deps.configuredSpeakers = 选项.configuredSpeakers
  if (选项.onSessionChange !== undefined) {
    deps.onSessionChange = (session) => {
      会话回调.push(session)
      选项.onSessionChange?.(session)
    }
  }
  if (选项.store !== undefined) deps.store = 选项.store
  if (选项.glossary !== undefined) deps.glossary = 选项.glossary

  const controller = 创建文档语音控制器(deps)
  if (!voice) throw new Error("假 controller 未被创建")
  const 已建 = voice

  return {
    controller,
    voice: 已建,
    coordinator: 协调器,
    toast,
    inserted,
    proofreadRequests,
    diarizationCalls,
    paragraphCalls,
    recordCalls,
    会话回调,
    diarizationApi: 选项.diarizationApi ?? {
      async session(id: string) {
        diarizationCalls.push(id)
        return { kind: "failed" as const }
      },
    },
    structureApi: 选项.structureApi ?? {
      async paragraph(input: ParagraphRequest) {
        paragraphCalls.push(input)
        return { kind: "failed" as const }
      },
      async record(input: RecordRequest) {
        recordCalls.push(input)
        return { kind: "failed" as const }
      },
    },
  }
}

function 建记录校对接口(结果: ProofreadOutcome = { kind: "failed" }) {
  const requests: ProofreadRequest[] = []
  const api: ProofreadApi = {
    async proofread(input) {
      requests.push(input)
      return 结果
    },
  }
  return { api, requests }
}

interface 假段落接口 {
  api: StructureApi
  requests: ParagraphRequest[]
  recordRequests: RecordRequest[]
  resolve(index: number, outcome: ParagraphOutcome): void
  reject(index: number, reason?: unknown): void
}

/** 手动落定的假段落排版接口：请求挂起直到 resolve/reject，用于钉状态迁移与竞态。 */
function 建假段落接口(): 假段落接口 {
  const requests: ParagraphRequest[] = []
  const recordRequests: RecordRequest[] = []
  const 待决: Array<{
    resolve: (outcome: ParagraphOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    requests,
    recordRequests,
    api: {
      paragraph(input) {
        requests.push(input)
        return new Promise<ParagraphOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
      async record(input) {
        recordRequests.push(input)
        return { kind: "failed" as const }
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决段落请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("paragraph boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决段落请求`)
      项.reject(reason)
    },
  }
}

async function 冲刷微任务() {
  for (let i = 0; i < 80; i++) await Promise.resolve()
}

async function 等到(条件: () => boolean, 超时毫秒 = 3000) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** IndexedDB 写入探针（happy-dom 默认没有 indexedDB，装上假实现并自检，避免假绿）。 */
function 挂IndexedDB探针() {
  const 调用: string[] = []
  const 假 = {
    open(name: string) {
      调用.push(`open:${name}`)
      return {}
    },
    deleteDatabase(name: string) {
      调用.push(`delete:${name}`)
      return {}
    },
    databases() {
      调用.push("databases")
      return Promise.resolve([])
    },
  }
  const 原 = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
  Object.defineProperty(globalThis, "indexedDB", { value: 假, configurable: true, writable: true })
  return {
    调用,
    还原() {
      if (原 === undefined) delete (globalThis as { indexedDB?: unknown }).indexedDB
      else Object.defineProperty(globalThis, "indexedDB", 原)
    },
  }
}

/** 递归扫描会话/草稿里是否混入音频载体（ArrayBuffer/TypedArray 或 audio/pcm 等键）。 */
function 扫描音频痕迹(值: unknown, 路径串 = "root"): string[] {
  const 命中: string[] = []
  const 音频键 = new Set(["audio", "audioData", "pcm", "samples", "webm", "blob", "arrayBuffer", "mediaBlob"])
  const 递归 = (当前: unknown, 路径: string) => {
    if (当前 === null || 当前 === undefined || typeof 当前 !== "object") return
    if (当前 instanceof ArrayBuffer || ArrayBuffer.isView(当前)) {
      命中.push(`${路径}:${Object.prototype.toString.call(当前)}`)
      return
    }
    if (Array.isArray(当前)) {
      当前.forEach((项, 索引) => 递归(项, `${路径}[${索引}]`))
      return
    }
    for (const 键 of Object.keys(当前)) {
      if (音频键.has(键)) 命中.push(`${路径}.${键}`)
      递归(Reflect.get(当前, 键), `${路径}.${键}`)
    }
  }
  递归(值, 路径串)
  return 命中
}

function 开始录音(env: ReturnType<typeof 建环境>) {
  env.controller.toggleRecording()
  env.voice.enterPhase("recording")
}

/** 自然收尾：recording → finalizing（停止按钮）→ idle（session.closed 收尾）。 */
async function 自然收尾(env: ReturnType<typeof 建环境>) {
  if (env.voice.state().phase === "recording") env.voice.enterPhase("finalizing")
  env.voice.enterPhase("idle")
  await 冲刷微任务()
}

function 造会话(mode: VoiceMode, 覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return {
    mode,
    segments: [{ id: "seg-1", startMs: 0, endMs: 1000, text: "你好" }],
    speakers: [{ id: "s1", label: "说话人1" }],
    turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你好" }],
    silences: [],
    rawStatus: "separating",
    ...覆盖,
  }
}

const 特征甲: readonly number[] = [1, 0, 0, 0]
const 特征乙: readonly number[] = [0, 1, 0, 0]
const 特征丙: readonly number[] = [0, 0, 1, 0]
const 特征丁: readonly number[] = [0, 0, 0, 1]

const 会话取消提示 = "处理已取消，已保留原始转写"
const 会话编辑取消提示 = "原文已编辑，处理已取消，已保留原始转写"

function 造审讯段(): VoiceSegmentRecord[] {
  return [
    { id: "seg-1", startMs: 0, endMs: 1500, text: "我是侦查员。", embedding: 特征甲 },
    { id: "seg-2", startMs: 1500, endMs: 3000, text: "请如实回答。", embedding: 特征甲 },
    { id: "seg-3", startMs: 3000, endMs: 5000, text: "我叫张三。", embedding: 特征乙 },
    { id: "seg-4", startMs: 5000, endMs: 7000, text: "我去过现场。", embedding: 特征丙 },
    { id: "seg-5", startMs: 20000, endMs: 22000, text: "你再说一遍。", embedding: 特征甲 },
    { id: "seg-6", startMs: 22000, endMs: 24000, text: "我叫张三。", embedding: 特征乙 },
  ]
}

function 造交替段(文本们: readonly string[]): VoiceSegmentRecord[] {
  return 文本们.map((text, index) => ({
    id: `seg-${index + 1}`,
    startMs: index * 1000,
    endMs: (index + 1) * 1000,
    text,
    embedding: index % 2 === 0 ? 特征甲 : 特征乙,
  }))
}

function 造独立四段(): VoiceSegmentRecord[] {
  return [
    { id: "seg-1", startMs: 0, endMs: 1000, text: "一", embedding: 特征甲 },
    { id: "seg-2", startMs: 1000, endMs: 2000, text: "二", embedding: 特征乙 },
    { id: "seg-3", startMs: 2000, endMs: 3000, text: "三", embedding: 特征丙 },
    { id: "seg-4", startMs: 3000, endMs: 4000, text: "四", embedding: 特征丁 },
  ]
}

interface 假分离接口 {
  api: DiarizationApi
  calls: string[]
  resolve(index: number, outcome: DiarizationOutcome): void
  reject(index: number, reason?: unknown): void
}

function 建返回分离接口(结果: (sessionId: string) => DiarizationOutcome): {
  api: DiarizationApi
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    api: {
      async session(sessionId) {
        calls.push(sessionId)
        return 结果(sessionId)
      },
    },
  }
}

function 建可控分离接口(): 假分离接口 {
  const calls: string[] = []
  const 待决: Array<{
    resolve: (outcome: DiarizationOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    calls,
    api: {
      session(sessionId) {
        calls.push(sessionId)
        return new Promise<DiarizationOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决分离请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("diarization boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决分离请求`)
      项.reject(reason)
    },
  }
}

interface 假校对接口 {
  api: ProofreadApi
  requests: ProofreadRequest[]
  resolve(index: number, outcome: ProofreadOutcome): void
  reject(index: number, reason?: unknown): void
}

function 建可控校对接口(): 假校对接口 {
  const requests: ProofreadRequest[] = []
  const 待决: Array<{
    resolve: (outcome: ProofreadOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    requests,
    api: {
      proofread(input) {
        requests.push(input)
        return new Promise<ProofreadOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决校对请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("proofread boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决校对请求`)
      项.reject(reason)
    },
  }
}

function 建自动校对接口(变换: (text: string) => ProofreadOutcome): {
  api: ProofreadApi
  requests: ProofreadRequest[]
} {
  const requests: ProofreadRequest[] = []
  return {
    requests,
    api: {
      async proofread(input) {
        requests.push(input)
        return 变换(input.text)
      },
    },
  }
}

interface 待决并发校对 {
  done: boolean
  resolve(outcome: ProofreadOutcome): void
  reject(reason: unknown): void
}

/** 031 I7：可观察同时在途数的可控校对接口，用于验证逐轮校对有界并发与乱序回包。 */
function 建并发可控校对接口() {
  const requests: ProofreadRequest[] = []
  const 待决: 待决并发校对[] = []
  let active = 0
  let maxActive = 0
  return {
    requests,
    maxActive: () => maxActive,
    active: () => active,
    api: {
      proofread(input: ProofreadRequest) {
        requests.push(input)
        active++
        if (active > maxActive) maxActive = active
        return new Promise<ProofreadOutcome>((resolve, reject) => {
          const 项: 待决并发校对 = {
            done: false,
            resolve(outcome) {
              if (项.done) return
              项.done = true
              active--
              resolve(outcome)
            },
            reject(reason) {
              if (项.done) return
              项.done = true
              active--
              reject(reason)
            },
          }
          待决.push(项)
        })
      },
    } satisfies ProofreadApi,
    resolve(index: number, outcome: ProofreadOutcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决校对请求`)
      项.resolve(outcome)
    },
    reject(index: number, reason: unknown = new Error("proofread boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决校对请求`)
      项.reject(reason)
    },
  }
}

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

describe("[FR-001][FR-030] 默认单人口述与旧行为", () => {
  test("[FR-001][FR-030] 未传 031 可选依赖：默认 dictation、旧校对流程与旧草稿形状不变", async () => {
    const 校对 = 建记录校对接口({ kind: "failed" })
    const env = 建环境({ proofreadApi: 校对.api, currentModel: () => 测试模型 })

    expect(env.controller.mode()).toBe("dictation")
    expect(env.controller.sessionId()).toBe(undefined)
    expect(env.controller.transcriptReadOnly()).toBe(false)
    expect(env.voice.deps.diarizationSessionId?.()).toBe(undefined)

    env.controller.toggleRecording()
    expect(env.controller.transcriptReadOnly()).toBe(false)
    // 单人口述也不应把 diarizationSession 提供给底层 controller（URL 无新 query）。
    expect(env.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(env.controller.sessionId()).toBe(undefined)

    env.voice.enterPhase("recording")
    env.voice.final("第一句")
    expect(取语音草稿(路径)).toEqual({ text: "第一句", proofread: { status: "idle" } })

    // 单人口述录音中仍可编辑（030 行为）。
    env.controller.userEditedText("人工改")
    expect(取语音草稿(路径)?.text).toBe("人工改")

    await 自然收尾(env)

    expect(校对.requests.length).toBe(1)
    expect(校对.requests[0]?.text).toBe("人工改")
    const 草稿 = 取语音草稿(路径)!
    expect(草稿).toEqual({ text: "人工改", proofread: { status: "failed" } })
    expect(Object.keys(草稿).sort()).toEqual(["proofread", "text"])
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(env.diarizationCalls).toEqual([])
    expect(env.paragraphCalls).toEqual([])
    expect(env.recordCalls).toEqual([])
    expect(env.toast).toEqual([])
  })

  test("[FR-030] 注入旧契约草稿存储替身（无 031 可选方法）仍按旧流程工作", async () => {
    const map = new Map<string, VoiceDraft>()
    const tokens = new Map<string, number>()
    let tokenSeq = 0
    const oldStore: 文档语音草稿存储 = {
      get: (path) => map.get(path),
      setText(path, text) {
        const 旧 = map.get(path)
        const 状态 = 旧?.proofread ?? { status: "idle" as const }
        if (text === "" && 状态.status === "idle") {
          map.delete(path)
          return
        }
        map.set(path, { text, proofread: 状态 })
      },
      setProofread(path, status, progress) {
        const 旧 = map.get(path)
        if (!旧) return
        map.set(path, {
          ...旧,
          proofread:
            progress === undefined ? { status } : { status, progress: { done: progress.done, total: progress.total } },
        })
      },
      clear(path) {
        map.delete(path)
      },
      proofreadToken: (path) => tokens.get(path) ?? 0,
      bumpProofreadToken(path) {
        const 新 = ++tokenSeq
        tokens.set(path, 新)
        return 新
      },
    }
    const 校对 = 建记录校对接口({ kind: "failed" })
    const env = 建环境({ store: oldStore, proofreadApi: 校对.api, currentModel: () => 测试模型 })

    expect(env.controller.mode()).toBe("dictation")
    开始录音(env)
    env.voice.final("旧流程")
    await 自然收尾(env)

    expect(校对.requests.length).toBe(1)
    expect(校对.requests[0]?.text).toBe("旧流程")
    expect(map.get(路径)).toEqual({ text: "旧流程", proofread: { status: "failed" } })
    expect(env.controller.mode()).toBe("dictation")
    expect(env.controller.sessionId()).toBe(undefined)
  })
})

describe("[FR-003] 模式切换与未插入草稿保护", () => {
  test("[FR-003] 存在未插入草稿时切换被拒、保持草稿模式与内容；清空后可切换", () => {
    const env = 建环境()

    expect(env.controller.setMode("dialogue")).toEqual({ ok: true, mode: "dialogue" })
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")

    设语音草稿文本(路径, "未插入草稿")
    expect(取语音草稿(路径)).toEqual({
      text: "未插入草稿",
      proofread: { status: "idle" },
      mode: "dialogue",
    })

    const 拒 = env.controller.setMode("interrogation")
    expect(拒).toEqual({ ok: false, mode: "dialogue", reason: "draft_pending" })
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音草稿(路径)).toEqual({
      text: "未插入草稿",
      proofread: { status: "idle" },
      mode: "dialogue",
    })

    // 切到同一模式不算切换，保持 ok 且不改草稿。
    expect(env.controller.setMode("dialogue")).toEqual({ ok: true, mode: "dialogue" })
    expect(取语音草稿(路径)?.text).toBe("未插入草稿")

    env.controller.clear()
    expect(取语音草稿(路径)).toBe(undefined)
    expect(env.controller.mode()).toBe("dictation")
    expect(env.controller.setMode("interrogation")).toEqual({ ok: true, mode: "interrogation" })
    expect(取语音模式(路径)).toBe("interrogation")

    // 单人口述默认草稿同样受保护：不能静默切到多人模式。
    env.controller.clear()
    expect(env.controller.mode()).toBe("dictation")
    设语音草稿文本(路径, "口述草稿")
    expect(env.controller.setMode("dialogue")).toEqual({ ok: false, mode: "dictation", reason: "draft_pending" })
    expect(env.controller.mode()).toBe("dictation")
    expect(取语音草稿(路径)?.text).toBe("口述草稿")
  })

  test("[FR-003] 仅有会话草稿（文本为空）也视为未插入草稿，阻止模式切换", () => {
    const env = 建环境()
    expect(env.controller.setMode("dialogue")).toEqual({ ok: true, mode: "dialogue" })
    设语音会话(路径, 造会话("dialogue"))

    expect(env.controller.setMode("interrogation")).toEqual({
      ok: false,
      mode: "dialogue",
      reason: "draft_pending",
    })
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音会话(路径)?.mode).toBe("dialogue")
  })

  test("[FR-003][FR-021] 录音中切换模式被拒且不改模式、不动会话 ID、不打断采集", () => {
    const env = 建环境({ mode: "dialogue" })
    开始录音(env)
    const 原会话ID = env.controller.sessionId()
    expect(原会话ID).toBeTruthy()
    const toggle前 = env.voice.calls.toggle

    expect(env.controller.setMode("interrogation")).toEqual({
      ok: false,
      mode: "dialogue",
      reason: "recording",
    })
    expect(env.controller.mode()).toBe("dialogue")
    expect(env.controller.state().phase).toBe("recording")
    expect(env.controller.sessionId()).toBe(原会话ID)
    expect(env.voice.calls.toggle).toBe(toggle前)
  })
})

describe("[FR-003][FR-021] 多模式未插入草稿时拒绝开始新录音（I6）", () => {
  for (const mode of ["dialogue", "interrogation"] as const) {
    test(`[FR-003][FR-021] ${mode} 就绪会话+文本：toggleRecording 拒绝且不清会话/文本、不启动采集；clear 后可重新录音且不混旧文本`, () => {
      清空全部语音草稿()
      设语音模式(路径, mode)
      设语音会话(路径, 造会话(mode, { rawStatus: "ready" }))
      设语音草稿文本(路径, "旧实时转写")
      const env = 建环境()
      const 原会话 = env.controller.session()
      expect(原会话).toEqual(造会话(mode, { rawStatus: "ready" }))

      const 结果 = env.controller.toggleRecording()
      expect(结果).toEqual({ ok: false, reason: "draft_pending" })
      expect(env.controller.state().phase).toBe("idle")
      expect(env.voice.calls.toggle).toBe(0)
      expect(env.controller.sessionId()).toBe(undefined)
      expect(env.controller.session()).toEqual(原会话)
      expect(取语音会话(路径)).toEqual(原会话)
      expect(取语音草稿(路径)?.text).toBe("旧实时转写")
      expect(取语音模式(路径)).toBe(mode)

      // 清空后重新选多模式并开始：不混入旧文本/旧会话。
      env.controller.clear()
      expect(取语音草稿(路径)).toBe(undefined)
      expect(取语音会话(路径)).toBe(undefined)
      expect(env.controller.setMode(mode)).toEqual({ ok: true, mode })
      expect(env.controller.toggleRecording()).toEqual({ ok: true })
      expect(env.controller.state().phase).toBe("requesting_permission")
      env.voice.enterPhase("recording")
      env.voice.final("新录音文本")
      expect(取语音草稿(路径)?.text).toBe("新录音文本")
      env.controller.cancelRecording()
    })
  }

  test("[FR-003][FR-021] 插入原始转写清空会话/文本后可重新开始录音且不混旧文本", () => {
    设语音模式(路径, "dialogue")
    设语音会话(路径, 造会话("dialogue", { rawStatus: "ready" }))
    设语音草稿文本(路径, "旧实时转写")
    const env = 建环境()

    expect(env.controller.insertLayer("raw")).toEqual({ ok: true })
    expect(env.inserted).toHaveLength(1)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")

    expect(env.controller.setMode("dialogue")).toEqual({ ok: true, mode: "dialogue" })
    expect(env.controller.toggleRecording()).toEqual({ ok: true })
    env.voice.enterPhase("recording")
    env.voice.final("新录音")
    expect(取语音草稿(路径)?.text).toBe("新录音")
    env.controller.cancelRecording()
  })

  test("[FR-003][FR-030] 单人口述重新录音保持 030 既有行为：允许开始且不清旧草稿文本", () => {
    设语音草稿文本(路径, "旧口述")
    const env = 建环境()

    expect(env.controller.toggleRecording()).toEqual({ ok: true })
    expect(env.controller.state().phase).toBe("requesting_permission")
    expect(取语音草稿(路径)?.text).toBe("旧口述")
    env.controller.cancelRecording()
  })

  test("[FR-021][FR-025] 整理在途时拒绝新录音且不打断迟到回包", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
    设语音草稿文本(路径, "实时转写")
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    const 处理中 = env.controller.session()!
    expect(处理中.recordStatus).toBe("processing")

    expect(env.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
    expect(env.controller.state().phase).toBe("idle")
    expect(env.controller.session()).toEqual(处理中)
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    expect(记录.requests).toHaveLength(1)

    记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("ready")
    expect(env.controller.session()?.record).toEqual(整理块们)
  })
})

describe("[FR-001][FR-003] deps.mode 初始值与 clear/insert 归位", () => {
  test("[FR-001][FR-003] deps.mode 仅作初始值：clear 后 mode 与 store 归位 dictation，下次录音按 dictation 走", async () => {
    const 校对 = 建记录校对接口()
    const env = 建环境({ mode: "dialogue", proofreadApi: 校对.api, currentModel: () => 测试模型 })
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")

    开始录音(env)
    env.voice.final("对话草稿")
    expect(env.controller.sessionId()).toBeTruthy()
    await 自然收尾(env)
    expect(env.controller.mode()).toBe("dialogue")

    env.controller.clear()
    expect(env.controller.mode()).toBe("dictation")
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音草稿(路径)).toBe(undefined)

    // 下一次录音：按 dictation，无会话 ID、非只读、自然收尾走旧校对。
    开始录音(env)
    expect(env.controller.mode()).toBe("dictation")
    expect(env.controller.sessionId()).toBe(undefined)
    expect(env.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(env.controller.transcriptReadOnly()).toBe(false)
    env.voice.final("口述")
    await 自然收尾(env)
    expect(校对.requests.length).toBe(1)
    expect(校对.requests[0]?.text).toBe("口述")
  })

  test("[FR-003][FR-021] deps.mode 初始值：成功 insert 清空会话并归位 dictation；失败 insert 保留会话与模式", async () => {
    const 成功 = 建环境({ mode: "dialogue" })
    开始录音(成功)
    成功.voice.final("可插入")
    await 自然收尾(成功)
    const 令牌 = 成功.controller.beginSessionTask()
    expect(令牌).toBeTruthy()
    const 会话 = 造会话("dialogue", { rawStatus: "ready" })
    expect(成功.controller.commitSession(令牌!, 会话)).toBe(true)
    expect(成功.controller.session()).toEqual(会话)
    expect(成功.controller.mode()).toBe("dialogue")

    expect(成功.controller.insert()).toBe(true)
    expect(成功.inserted).toEqual(["可插入"])
    expect(成功.controller.mode()).toBe("dictation")
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(成功.controller.session()).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(成功.controller.isSessionTaskCurrent(令牌)).toBe(false)
    expect(成功.controller.beginSessionTask()).toBe(undefined)

    清空全部语音草稿()
    const 失败 = 建环境({ mode: "dialogue", applyInsert: () => false })
    开始录音(失败)
    失败.voice.final("插不进去")
    await 自然收尾(失败)
    const 失败令牌 = 失败.controller.beginSessionTask()
    expect(失败令牌).toBeTruthy()
    const 失败会话 = 造会话("dialogue", { rawStatus: "ready" })
    expect(失败.controller.commitSession(失败令牌!, 失败会话)).toBe(true)
    expect(失败.controller.mode()).toBe("dialogue")

    expect(失败.controller.insert()).toBe(false)
    expect(失败.toast).toContain("voice.error.insertFailed")
    expect(失败.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")
    expect(取语音草稿(路径)?.text).toBe("插不进去")
    expect(取语音会话(路径)).toEqual(失败会话)
    expect(失败.controller.session()).toEqual(失败会话)
  })

  test("[FR-001][FR-003] mode() 跟随 store：外部改模式/清空全部/同路径其他实例操作均生效", () => {
    const env = 建环境({ mode: "dialogue" })
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")

    设语音模式(路径, "interrogation")
    expect(取语音模式(路径)).toBe("interrogation")
    expect(env.controller.mode()).toBe("interrogation")

    清空全部语音草稿()
    expect(取语音模式(路径)).toBe("dictation")
    expect(env.controller.mode()).toBe("dictation")

    设语音模式(路径, "dialogue")
    expect(env.controller.mode()).toBe("dialogue")
    const 另一实例 = 建环境()
    expect(另一实例.controller.mode()).toBe("dialogue")
    expect(另一实例.controller.setMode("dictation")).toEqual({ ok: true, mode: "dictation" })
    expect(取语音模式(路径)).toBe("dictation")
    expect(env.controller.mode()).toBe("dictation")
  })
})

describe("[FR-005][FR-008][FR-025] 单人口述与多模式停止分支", () => {
  test("[FR-008] 单人口述取消/生命周期不误触发校对与段落排版，保留已入草稿文本", async () => {
    const 校对 = 建记录校对接口()
    const env = 建环境({ proofreadApi: 校对.api, currentModel: () => 测试模型 })
    开始录音(env)
    env.voice.final("已识别")
    env.controller.cancelRecording()
    await 冲刷微任务()
    expect(校对.requests).toEqual([])
    expect(env.paragraphCalls).toEqual([])
    expect(env.controller.sessionId()).toBe(undefined)
    expect(取语音草稿(路径)?.text).toBe("已识别")

    清空全部语音草稿()
    const env2 = 建环境({ proofreadApi: 校对.api, currentModel: () => 测试模型 })
    开始录音(env2)
    env2.voice.final("保留")
    env2.controller.cancelForLifecycle()
    await 冲刷微任务()
    expect(校对.requests).toEqual([])
    expect(env2.paragraphCalls).toEqual([])
    expect(取语音草稿(路径)?.text).toBe("保留")
  })

  test("[FR-005][FR-025][FR-024] 双人/审讯自然收尾不触发单人口述校对与段落/整理；无分离接口时降级 failed 且不伪造", async () => {
    for (const mode of ["dialogue", "interrogation"] as const) {
      清空全部语音草稿()
      const 校对 = 建记录校对接口()
      const env = 建环境({ mode, proofreadApi: 校对.api, currentModel: () => 测试模型 })
      开始录音(env)
      env.voice.final("原始文本")
      await 自然收尾(env)

      expect(校对.requests).toEqual([])
      expect(env.diarizationCalls).toEqual([])
      expect(env.paragraphCalls).toEqual([])
      expect(env.recordCalls).toEqual([])
      expect(env.toast).toEqual([])
      expect(取语音草稿(路径)?.text).toBe("原始文本")
      expect(取语音草稿(路径)?.proofread.status).toBe("idle")
      const 会话 = 取语音会话(路径)
      expect(会话?.mode).toBe(mode)
      expect(会话?.rawStatus).toBe("failed")
      expect(会话?.rawError ?? "").toContain("说话人分离")
      expect(会话?.segments).toEqual([])
      expect(会话?.speakers).toEqual([])
      expect(会话?.turns).toEqual([])
      expect(会话?.silences).toEqual([])
      expect(取语音段落状态(路径)).toBe(undefined)
      expect(env.controller.sessionId()).toBe(undefined)
    }
  })
})

describe("[FR-023] 录音中只读守卫", () => {
  test("[FR-023] 双人/审讯录音与定稿阶段只读：忽略人工编辑，final 仍追加；停止后解除", async () => {
    for (const mode of ["dialogue", "interrogation"] as const) {
      清空全部语音草稿()
      const env = 建环境({ mode })
      env.controller.toggleRecording()
      // 申请权限/连接阶段即进入录音会话，不允许人工改转写。
      expect(env.controller.transcriptReadOnly()).toBe(true)
      env.voice.enterPhase("recording")
      expect(env.controller.transcriptReadOnly()).toBe(true)

      env.voice.final("实时转写")
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      env.controller.userEditedText("人工覆盖")
      expect(取语音草稿(路径)?.text).toBe("实时转写")

      env.voice.enterPhase("finalizing")
      expect(env.controller.transcriptReadOnly()).toBe(true)
      env.voice.final("补充")
      expect(取语音草稿(路径)?.text).toBe("实时转写补充")
      env.controller.userEditedText("定稿期覆盖")
      expect(取语音草稿(路径)?.text).toBe("实时转写补充")

      await 自然收尾(env)
      expect(env.controller.transcriptReadOnly()).toBe(false)
    }
  })

  test("[FR-023][FR-030] 单人口述录音中仍可编辑（030 行为）", () => {
    const env = 建环境()
    开始录音(env)
    expect(env.controller.transcriptReadOnly()).toBe(false)
    env.voice.final("原识别")
    env.controller.userEditedText("人工编辑")
    expect(取语音草稿(路径)?.text).toBe("人工编辑")
    env.voice.enterPhase("finalizing")
    expect(env.controller.transcriptReadOnly()).toBe(false)
  })
})

describe("[FR-003][FR-021][FR-023] 录音中清空与分屏模式竞态", () => {
  const 分离用段 = (): VoiceSegmentRecord[] => [
    { id: "seg-1", startMs: 0, endMs: 1000, text: "清空前", embedding: 特征甲 },
    { id: "seg-2", startMs: 1000, endMs: 2000, text: "清空后", embedding: 特征乙 },
  ]

  test("[FR-003][FR-021][FR-023] 多模式录音中 clear 清空草稿/派生但保留模式、只读与会话 ID；继续 final 后停止进入分离校对流水线", async () => {
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 分离用段() }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    const 会话id = env.controller.sessionId()
    expect(typeof 会话id).toBe("string")
    env.voice.final("清空前")
    // 模拟录音中残留的旧派生状态，clear 必须一并清掉。
    设语音会话(路径, 造会话("dialogue", { rawStatus: "ready" }))
    设语音段落状态(路径, { status: "done" })

    env.controller.clear()

    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")
    expect(env.controller.transcriptReadOnly()).toBe(true)
    expect(env.controller.sessionId()).toBe(会话id)
    expect(env.voice.deps.diarizationSessionId?.()).toBe(会话id)

    env.voice.final("清空后")
    expect(取语音草稿(路径)?.text).toBe("清空后")
    env.controller.userEditedText("人工覆盖")
    expect(取语音草稿(路径)?.text).toBe("清空后")

    await 自然收尾(env)
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready")

    expect(分离.calls).toEqual([会话id!])
    const 会话 = 取语音会话(路径)!
    expect(会话.mode).toBe("dialogue")
    expect(会话.rawStatus).toBe("ready")
    expect(会话.segments.map((段) => 段.text)).toEqual(["清空前", "清空后"])
    expect(会话.turns.map((轮) => 轮.text)).toEqual(["清空前", "清空后"])
    expect(校对.requests).toHaveLength(2)
    expect(env.controller.transcriptReadOnly()).toBe(false)
  })

  test("[FR-003][FR-021] 分屏另一实例在录音中切换模式被拒（共享协调器），不改 store 模式/不打断采集", () => {
    const 共享 = 建假协调器()
    const 环境A = 建环境({
      mode: "dialogue",
      ownerId: "document:docs/note.md#split-a",
      coordinator: 共享.coordinator,
      onSessionChange: () => {},
    })
    const 环境B = 建环境({
      ownerId: "document:docs/note.md#split-b",
      coordinator: 共享.coordinator,
    })
    开始录音(环境A)
    expect(共享.owner()).toBe("document:docs/note.md#split-a")

    expect(环境B.controller.setMode("interrogation")).toEqual({
      ok: false,
      mode: "dialogue",
      reason: "recording",
    })
    expect(环境B.controller.setMode("dictation")).toEqual({
      ok: false,
      mode: "dialogue",
      reason: "recording",
    })
    expect(取语音模式(路径)).toBe("dialogue")
    expect(环境A.controller.mode()).toBe("dialogue")
    expect(环境A.controller.sessionId()).toBeTruthy()
  })

  test("[FR-003][FR-021] 外部把 store 模式改为 dictation：本次录音按开始快照只读并进入分离流水线，停止后恢复会话模式", async () => {
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 分离用段() }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    const 会话id = env.controller.sessionId()

    // 绕过控制器直接改共享 store（等价于另一实例对外部存储的写入）。
    设语音模式(路径, "dictation")
    expect(env.controller.mode()).toBe("dialogue")
    expect(env.controller.transcriptReadOnly()).toBe(true)

    env.voice.final("外部改模式后的转写")
    expect(取语音草稿(路径)?.text).toBe("外部改模式后的转写")
    await 自然收尾(env)
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready")

    expect(分离.calls).toEqual([会话id!])
    const 会话 = 取语音会话(路径)!
    expect(会话.mode).toBe("dialogue")
    expect(会话.rawStatus).toBe("ready")
    expect(env.controller.mode()).toBe("dialogue")
    expect(取语音模式(路径)).toBe("dialogue")
  })
})

describe("[FR-021][FR-023] 会话 ID 生成与生命周期清理", () => {
  test("[FR-021] 多模式每次开始生成唯一非空会话 ID 并传给底层；单人口述不生成、不调用外部 getter", () => {
    let 外部调用 = 0
    const 口述 = 建环境({
      sessionId: () => {
        外部调用++
        return "不应使用"
      },
    })
    开始录音(口述)
    expect(外部调用).toBe(0)
    expect(口述.controller.sessionId()).toBe(undefined)
    expect(口述.voice.deps.diarizationSessionId?.()).toBe(undefined)
    口述.controller.cancelRecording()

    for (const mode of ["dialogue", "interrogation"] as const) {
      const env = 建环境({ mode })
      开始录音(env)
      const 第一id = env.controller.sessionId()
      expect(typeof 第一id).toBe("string")
      expect(第一id!.length).toBeGreaterThan(0)
      expect(env.voice.deps.diarizationSessionId?.()).toBe(第一id)

      // 停止按钮（recording → finalizing）即清活动 sessionId，但保留给停止后流水线查询。
      env.controller.toggleRecording()
      expect(env.controller.state().phase).toBe("finalizing")
      expect(env.controller.sessionId()).toBe(undefined)
      expect(env.voice.deps.diarizationSessionId?.()).toBe(undefined)

      env.voice.enterPhase("idle")
      const 停止后令牌 = env.controller.beginSessionTask()
      expect(停止后令牌?.sessionId).toBe(第一id)
      expect(env.controller.isSessionTaskCurrent(停止后令牌)).toBe(true)

      // 有未插入会话草稿时不允许直接开始新录音（I6）；清空后重新选模式再录，生成新 ID、旧令牌作废。
      env.voice.enterPhase("idle")
      expect(env.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
      expect(env.controller.sessionId()).toBe(undefined)
      expect(env.controller.isSessionTaskCurrent(停止后令牌)).toBe(true)
      expect(env.controller.session()?.rawStatus).toBe("failed")
      env.controller.clear()
      expect(env.controller.setMode(mode)).toEqual({ ok: true, mode })
      开始录音(env)
      const 第二id = env.controller.sessionId()
      expect(typeof 第二id).toBe("string")
      expect(第二id).not.toBe(第一id)
      expect(env.controller.isSessionTaskCurrent(停止后令牌)).toBe(false)
    }
  })

  test("[FR-021] 外部 sessionId getter 仅在多模式开始录音时取用；undefined/空白回退生成", () => {
    let 调用次数 = 0
    const env = 建环境({
      mode: "dialogue",
      sessionId: () => {
        调用次数++
        return "会话/甲 1"
      },
    })
    开始录音(env)
    expect(调用次数).toBe(1)
    expect(env.controller.sessionId()).toBe("会话/甲 1")
    expect(env.voice.deps.diarizationSessionId?.()).toBe("会话/甲 1")

    const fallback = 建环境({ mode: "interrogation", sessionId: () => "   " })
    开始录音(fallback)
    const id = fallback.controller.sessionId()
    expect(typeof id).toBe("string")
    expect(id!.trim().length).toBeGreaterThan(0)
    expect(fallback.voice.deps.diarizationSessionId?.()).toBe(id)
  })

  test("[FR-021] 取消/清空/生命周期/卸载/错误均清理 sessionId 与待处理会话", async () => {
    // 取消
    const 取消 = 建环境({ mode: "dialogue" })
    开始录音(取消)
    expect(取消.controller.sessionId()).toBeTruthy()
    取消.controller.cancelRecording()
    expect(取消.controller.sessionId()).toBe(undefined)
    expect(取消.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(取消.controller.beginSessionTask()).toBe(undefined)

    // 清空（空闲停止后清空归位 dictation；录音中清空保留本次会话见上文录音中清空用例）
    const 清空 = 建环境({ mode: "dialogue" })
    开始录音(清空)
    清空.voice.final("待清空")
    expect(清空.controller.sessionId()).toBeTruthy()
    await 自然收尾(清空)
    expect(清空.controller.sessionId()).toBe(undefined)
    清空.controller.clear()
    expect(清空.controller.sessionId()).toBe(undefined)
    expect(清空.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(清空.controller.beginSessionTask()).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)

    // 生命周期 / 卸载
    for (const action of ["cancelForLifecycle", "dispose"] as const) {
      清空全部语音草稿()
      const env = 建环境({ mode: "dialogue" })
      开始录音(env)
      env.voice.final("保留")
      expect(env.controller.sessionId()).toBeTruthy()
      env.controller[action]()
      expect(env.controller.sessionId()).toBe(undefined)
      expect(env.voice.deps.diarizationSessionId?.()).toBe(undefined)
      expect(env.controller.beginSessionTask()).toBe(undefined)
      expect(取语音草稿(路径)?.text).toBe("保留")
    }

    // 错误
    清空全部语音草稿()
    const 失败 = 建环境({ mode: "interrogation" })
    开始录音(失败)
    失败.voice.final("半截")
    expect(失败.controller.sessionId()).toBeTruthy()
    失败.voice.fail("voice.error.network")
    expect(失败.controller.sessionId()).toBe(undefined)
    expect(失败.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(失败.controller.beginSessionTask()).toBe(undefined)
    expect(失败.toast).toContain("voice.error.network")
    expect(取语音草稿(路径)?.text).toBe("半截")
  })

  test("[FR-005] 单人口述 beginSessionTask 恒为 undefined", () => {
    const env = 建环境()
    开始录音(env)
    expect(env.controller.beginSessionTask()).toBe(undefined)
    expect(env.controller.isSessionTaskCurrent(undefined)).toBe(false)
  })
})

describe("[FR-021][FR-025] 过期会话任务回包作废", () => {
  async function 准备停止后的会话(选项: 建环境选项 = {}) {
    清空全部语音草稿()
    const env = 建环境({ mode: "dialogue", ...选项 })
    开始录音(env)
    env.voice.final("甲乙")
    await 自然收尾(env)
    return env
  }

  test("[FR-021] 令牌有效时提交会话并回调；新任务使旧令牌失效且旧回包不覆盖新状态", async () => {
    const env = await 准备停止后的会话({ onSessionChange: () => {} })
    const 令牌A = env.controller.beginSessionTask()
    expect(令牌A).toBeTruthy()
    expect(令牌A!.sessionId.length).toBeGreaterThan(0)
    expect(env.controller.session()?.rawStatus).toBe("failed")

    const 草稿A = 造会话("dialogue", { rawStatus: "separating" })
    expect(env.controller.commitSession(令牌A!, 草稿A)).toBe(true)
    expect(env.controller.session()).toEqual(草稿A)
    expect(取语音会话(路径)).toEqual(草稿A)
    expect(env.会话回调.at(-1)).toEqual(草稿A)

    const 令牌B = env.controller.beginSessionTask()
    expect(令牌B).toBeTruthy()
    expect(env.controller.isSessionTaskCurrent(令牌A)).toBe(false)
    expect(env.controller.isSessionTaskCurrent(令牌B)).toBe(true)

    const 旧回包 = 造会话("dialogue", { rawStatus: "failed", rawError: "stale" })
    expect(env.controller.commitSession(令牌A!, 旧回包)).toBe(false)
    expect(env.controller.session()).toEqual(草稿A)
    expect(取语音会话(路径)).toEqual(草稿A)
    expect(env.会话回调.some((项) => 项?.rawError === "stale")).toBe(false)

    const 草稿B = 造会话("dialogue", { rawStatus: "ready" })
    expect(env.controller.commitSession(令牌B!, 草稿B)).toBe(true)
    expect(取语音会话(路径)).toEqual(草稿B)
    expect(env.会话回调.at(-1)).toEqual(草稿B)
  })

  test("[FR-021][FR-025] 清空/生命周期/新录音/清空全部后旧令牌回包被丢弃，不写回已清空路径", async () => {
    // 清空
    const 清空环境 = await 准备停止后的会话()
    const 清空令牌 = 清空环境.controller.beginSessionTask()
    expect(清空环境.controller.commitSession(清空令牌!, 造会话("dialogue", { rawStatus: "separating" }))).toBe(
      true,
    )
    清空环境.controller.clear()
    expect(清空环境.controller.isSessionTaskCurrent(清空令牌)).toBe(false)
    expect(清空环境.controller.commitSession(清空令牌!, 造会话("dialogue", { rawStatus: "ready" }))).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
    expect(清空环境.controller.session()).toBe(undefined)

    // 生命周期
    const 生命周期环境 = await 准备停止后的会话()
    const 生命周期令牌 = 生命周期环境.controller.beginSessionTask()
    const 生命周期前会话 = 取语音会话(路径)
    expect(生命周期前会话?.rawStatus).toBe("failed")
    生命周期环境.controller.cancelForLifecycle()
    expect(生命周期环境.controller.isSessionTaskCurrent(生命周期令牌)).toBe(false)
    expect(
      生命周期环境.controller.commitSession(生命周期令牌!, 造会话("dialogue", { rawStatus: "ready" })),
    ).toBe(false)
    expect(取语音会话(路径)).toEqual(生命周期前会话)
    expect(生命周期环境.controller.session()).toEqual(生命周期前会话)

    // 新录音：未插入会话草稿时拒绝开始且不清状态/不换令牌；清空并重新选模式后才开始新会话。
    const 新录环境 = await 准备停止后的会话()
    const 旧录制令牌 = 新录环境.controller.beginSessionTask()
    expect(旧录制令牌).toBeTruthy()
    const 旧会话 = 新录环境.controller.session()
    expect(新录环境.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
    expect(新录环境.controller.state().phase).toBe("idle")
    expect(新录环境.controller.session()).toEqual(旧会话)
    expect(取语音草稿(路径)?.text).toBe("甲乙")
    expect(新录环境.controller.isSessionTaskCurrent(旧录制令牌)).toBe(true)
    新录环境.controller.clear()
    expect(新录环境.controller.setMode("dialogue")).toEqual({ ok: true, mode: "dialogue" })
    开始录音(新录环境)
    expect(新录环境.controller.isSessionTaskCurrent(旧录制令牌)).toBe(false)
    await 自然收尾(新录环境)
    const 新录制令牌 = 新录环境.controller.beginSessionTask()
    expect(新录制令牌).toBeTruthy()
    expect(新录制令牌!.sessionId).not.toBe(旧录制令牌!.sessionId)
    expect(新录环境.controller.commitSession(旧录制令牌!, 造会话("dialogue", { rawStatus: "failed" }))).toBe(
      false,
    )
    expect(新录环境.controller.commitSession(新录制令牌!, 造会话("dialogue", { rawStatus: "ready" }))).toBe(true)
    expect(取语音会话(路径)?.rawStatus).toBe("ready")

    // 清空全部（存储级清理）
    const 全清环境 = await 准备停止后的会话()
    const 全清令牌 = 全清环境.controller.beginSessionTask()
    expect(全清令牌).toBeTruthy()
    清空全部语音草稿()
    expect(全清环境.controller.isSessionTaskCurrent(全清令牌)).toBe(false)
    expect(全清环境.controller.commitSession(全清令牌!, 造会话("dialogue", { rawStatus: "ready" }))).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
  })

  test("[FR-021] 用户编辑作废在途会话令牌；停止后令牌带正确会话 ID", async () => {
    const env = await 准备停止后的会话()
    const 令牌: 会话任务令牌 | undefined = env.controller.beginSessionTask()
    expect(令牌).toBeTruthy()
    const 原文本 = 取语音草稿(路径)?.text
    const 编辑前会话 = 取语音会话(路径)
    expect(编辑前会话?.rawStatus).toBe("failed")
    // 停止后（空闲）用户编辑主文本：作废尚未落地/在途的会话结果。
    env.controller.userEditedText("用户改写")
    expect(env.controller.isSessionTaskCurrent(令牌)).toBe(false)
    expect(env.controller.commitSession(令牌!, 造会话("dialogue", { rawStatus: "ready" }))).toBe(false)
    expect(取语音会话(路径)).toEqual(编辑前会话)
    expect(env.controller.session()).toEqual(编辑前会话)
    expect(取语音草稿(路径)?.text).toBe("用户改写")
    expect(原文本).toBe("甲乙")
  })
})

describe("[FR-005][FR-006][FR-007][FR-008][FR-021][FR-025] 单人口述段落排版 pass", () => {
  async function 起口述段落(
    校对结果: ProofreadOutcome,
    选项: { 文本?: string; currentModel?: () => VoiceModelRef | undefined; applyInsert?: (text: string) => boolean } = {},
  ) {
    const 段落 = 建假段落接口()
    const 校对 = 建记录校对接口(校对结果)
    const env = 建环境({
      proofreadApi: 校对.api,
      currentModel: 选项.currentModel ?? (() => 测试模型),
      structureApi: 段落.api,
      ...(选项.applyInsert === undefined ? {} : { applyInsert: 选项.applyInsert }),
    })
    开始录音(env)
    env.voice.final(选项.文本 ?? "原识别")
    await 自然收尾(env)
    return { env, 校对, 段落 }
  }

  test("[FR-005][FR-006][FR-007][FR-021] 校对 corrected 后调用段落排版；formatted 更新文本并标 done，不调分离/整理", async () => {
    const { env, 校对, 段落 } = await 起口述段落({ kind: "ok", text: "校对第一句第二句。", corrected: true })

    expect(校对.requests).toHaveLength(1)
    expect(校对.requests[0]?.text).toBe("原识别")
    expect(段落.requests).toEqual([
      { text: "校对第一句第二句。", providerID: 测试模型.providerID, modelID: 测试模型.modelID },
    ])
    expect(Object.keys(段落.requests[0]).sort()).toEqual(["modelID", "providerID", "text"])
    expect(取语音草稿(路径)?.text).toBe("校对第一句第二句。")
    expect(取语音草稿(路径)?.proofread.status).toBe("corrected")
    expect(env.controller.paragraphState()).toEqual({ status: "processing" })
    expect(取语音段落状态(路径)).toEqual({ status: "processing" })
    expect(env.diarizationCalls).toEqual([])
    expect(段落.recordRequests).toEqual([])

    段落.resolve(0, { kind: "ok", status: "formatted", text: "校对第一句\n\n第二句。" })
    await 冲刷微任务()

    expect(取语音草稿(路径)?.text).toBe("校对第一句\n\n第二句。")
    expect(取语音草稿(路径)?.proofread.status).toBe("corrected")
    expect(env.controller.paragraphState()).toEqual({ status: "done" })
    expect(段落.requests).toHaveLength(1)
    expect(env.diarizationCalls).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(取语音会话(路径)).toBe(undefined)
    expect(env.toast).toEqual([])
  })

  test("[FR-006][FR-007] 校对 skipped 后仍调用段落排版；unchanged 保留校对文本并标 skipped", async () => {
    const { env, 段落 } = await 起口述段落({ kind: "ok", text: "别本", corrected: false }, { 文本: "原稿" })

    expect(取语音草稿(路径)?.text).toBe("原稿")
    expect(取语音草稿(路径)?.proofread.status).toBe("skipped")
    expect(段落.requests).toEqual([{ text: "原稿", providerID: 测试模型.providerID, modelID: 测试模型.modelID }])
    expect(env.controller.paragraphState()).toEqual({ status: "processing" })

    段落.resolve(0, { kind: "ok", status: "unchanged", text: "原稿" })
    await 冲刷微任务()

    expect(取语音草稿(路径)).toEqual({
      text: "原稿",
      proofread: { status: "skipped" },
      paragraph: { status: "skipped" },
    })
    expect(env.controller.paragraphState()).toEqual({ status: "skipped" })
    expect(段落.requests).toHaveLength(1)
    expect(env.toast).toEqual([])
  })

  test("[FR-007][FR-025] 段落失败/抛错/改写校验失败：保留校对文本、标 failed 提示、不自动重试且不阻塞编辑", async () => {
    const 情形们: Array<{ 名称: string; 落定: (段落: 假段落接口) => void }> = [
      { 名称: "failed", 落定: (段落) => 段落.resolve(0, { kind: "failed" }) },
      { 名称: "抛错", 落定: (段落) => 段落.reject(0) },
      {
        名称: "改写",
        落定: (段落) => 段落.resolve(0, { kind: "ok", status: "formatted", text: "校对稿被改写" }),
      },
    ]
    for (const { 名称, 落定 } of 情形们) {
      清空全部语音草稿()
      const { env, 段落 } = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
      expect(段落.requests, 名称).toHaveLength(1)

      落定(段落)
      await 冲刷微任务()

      expect(取语音草稿(路径)?.text, 名称).toBe("校对稿")
      expect(取语音草稿(路径)?.proofread.status, 名称).toBe("corrected")
      expect(取语音段落状态(路径), 名称).toEqual({
        status: "failed",
        message: "voice.document.paragraphFailed",
      })
      expect(段落.requests, 名称).toHaveLength(1)
      expect(env.toast, 名称).toEqual([])

      // 失败不阻塞编辑；用户编辑作废过期失败提示与校对状态。
      expect(env.controller.canInsert(), 名称).toBe(true)
      env.controller.userEditedText("继续编辑")
      expect(取语音草稿(路径)?.text, 名称).toBe("继续编辑")
      expect(取语音段落状态(路径), 名称).toBe(undefined)
    }
  })

  test("[FR-007][FR-025] 段落失败后仍可插入草稿，不被阻塞", async () => {
    const { env, 段落 } = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
    段落.resolve(0, { kind: "failed" })
    await 冲刷微任务()
    expect(取语音段落状态(路径)?.status).toBe("failed")

    expect(env.controller.insert()).toBe(true)
    expect(env.inserted).toEqual(["校对稿"])
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
  })

  test("[FR-006][FR-007][FR-008] 校对 failed 或无模型 unavailable：不调用段落排版、不写段落状态", async () => {
    const 失败 = await 起口述段落({ kind: "failed" }, { 文本: "原识" })
    expect(失败.校对.requests).toHaveLength(1)
    expect(失败.段落.requests).toEqual([])
    expect(取语音草稿(路径)).toEqual({ text: "原识", proofread: { status: "failed" } })
    expect(取语音段落状态(路径)).toBe(undefined)

    清空全部语音草稿()
    const 无模型 = await 起口述段落(
      { kind: "ok", text: "不应调用", corrected: true },
      { 文本: "原文", currentModel: () => undefined },
    )
    expect(无模型.校对.requests).toEqual([])
    expect(无模型.段落.requests).toEqual([])
    expect(取语音草稿(路径)).toEqual({ text: "原文", proofread: { status: "unavailable" } })
    expect(取语音段落状态(路径)).toBe(undefined)
  })

  test("[FR-007][FR-008][FR-021] 段落处理中用户编辑：旧回包丢弃、处理中状态清除、不覆盖编辑", async () => {
    const { env, 段落 } = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
    expect(env.controller.paragraphState()).toEqual({ status: "processing" })

    env.controller.userEditedText("用户改写")
    expect(取语音草稿(路径)).toEqual({ text: "用户改写", proofread: { status: "idle" } })
    expect(取语音段落状态(路径)).toBe(undefined)

    段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 冲刷微任务()

    expect(取语音草稿(路径)).toEqual({ text: "用户改写", proofread: { status: "idle" } })
    expect(env.controller.paragraphState()).toBe(undefined)
    expect(env.toast).toEqual([])
  })

  test("[FR-008][FR-021][FR-025] 清空/取消/重录/切走/卸载均作废在途段落回包且不回写状态", async () => {
    const 动作们 = ["clear", "cancelRecording", "toggleRecording", "cancelForLifecycle", "dispose"] as const
    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const { env, 段落 } = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
      expect(段落.requests, 动作).toHaveLength(1)
      expect(env.controller.paragraphState(), 动作).toEqual({ status: "processing" })

      if (动作 === "clear") {
        env.controller.clear()
        expect(取语音草稿(路径), 动作).toBe(undefined)
        expect(取语音段落状态(路径), 动作).toBe(undefined)
      } else if (动作 === "cancelRecording") {
        env.controller.cancelRecording()
        expect(取语音草稿(路径)?.text, 动作).toBe("校对稿")
        expect(取语音段落状态(路径), 动作).toBe(undefined)
      } else if (动作 === "toggleRecording") {
        env.controller.toggleRecording()
        expect(env.controller.state().phase, 动作).toBe("requesting_permission")
        expect(取语音草稿(路径)?.text, 动作).toBe("校对稿")
        expect(取语音草稿(路径)?.proofread.status, 动作).toBe("idle")
        expect(取语音段落状态(路径), 动作).toBe(undefined)
      } else {
        env.controller[动作]()
        expect(取语音草稿(路径)?.text, 动作).toBe("校对稿")
        expect(取语音草稿(路径)?.proofread.status, 动作).toBe("corrected")
        expect(取语音段落状态(路径), 动作).toBe(undefined)
      }

      段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
      await 冲刷微任务()

      expect(段落.requests, 动作).toHaveLength(1)
      expect(取语音段落状态(路径), 动作).toBe(undefined)
      if (动作 === "clear") {
        expect(取语音草稿(路径), 动作).toBe(undefined)
      } else {
        expect(取语音草稿(路径)?.text, 动作).toBe("校对稿")
      }
      if (动作 === "toggleRecording") {
        expect(env.controller.state().phase, 动作).toBe("requesting_permission")
      }
    }
  })

  test("[FR-008][FR-021] 段落处理中插入：允许插入并作废在途回包；失败保留草稿且清掉处理中状态", async () => {
    const 成功 = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
    expect(成功.env.controller.canInsert()).toBe(true)
    expect(成功.env.controller.insert()).toBe(true)
    expect(成功.env.inserted).toEqual(["校对稿"])
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)

    成功.段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 冲刷微任务()
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(成功.env.inserted).toEqual(["校对稿"])

    清空全部语音草稿()
    const 失败 = await 起口述段落(
      { kind: "ok", text: "校对稿", corrected: true },
      { applyInsert: () => false },
    )
    expect(失败.env.controller.insert()).toBe(false)
    expect(失败.env.toast).toEqual(["voice.error.insertFailed"])
    expect(取语音草稿(路径)?.text).toBe("校对稿")
    expect(取语音段落状态(路径)).toBe(undefined)

    失败.段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 冲刷微任务()
    expect(取语音草稿(路径)?.text).toBe("校对稿")
    expect(取语音段落状态(路径)).toBe(undefined)
  })

  test("[FR-006][FR-007] 长文本分段校对完成后触发一次段落排版", async () => {
    const 长文 = "甲".repeat(601)
    const 段落 = 建假段落接口()
    const 校对请求: ProofreadRequest[] = []
    const 校对Api: ProofreadApi = {
      async proofread(input) {
        校对请求.push(input)
        return { kind: "ok", text: input.text, corrected: false }
      },
    }
    const env = 建环境({ proofreadApi: 校对Api, currentModel: () => 测试模型, structureApi: 段落.api })
    开始录音(env)
    env.voice.final(长文)
    await 自然收尾(env)

    expect(校对请求).toHaveLength(2)
    expect(段落.requests).toEqual([{ text: 长文, providerID: 测试模型.providerID, modelID: 测试模型.modelID }])
    expect(env.controller.paragraphState()).toEqual({ status: "processing" })
    expect(取语音草稿(路径)?.proofread.status).toBe("skipped")

    段落.resolve(0, { kind: "ok", status: "unchanged", text: 长文 })
    await 冲刷微任务()
    expect(取语音草稿(路径)?.paragraph).toEqual({ status: "skipped" })
    expect(env.controller.paragraphState()).toEqual({ status: "skipped" })
    expect(段落.requests).toHaveLength(1)
    expect(env.diarizationCalls).toEqual([])
    expect(段落.recordRequests).toEqual([])
  })

  test("[FR-005][FR-026] 单人口述段落排版不调用说话人分离/整理、不写本地存储", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const { env, 段落 } = await 起口述段落({ kind: "ok", text: "校对稿", corrected: true })
    段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 冲刷微任务()

    expect(取语音草稿(路径)?.text).toBe("校对\n稿")
    expect(env.diarizationCalls).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(取语音会话(路径)).toBe(undefined)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  test("[FR-007][FR-025] >1500 字长文本段落排版：控制器分块（每块 ≤1500）并发请求、逐块校验只插换行并合并为 done", async () => {
    const 长文 = "第一句话。".repeat(600)
    expect(长文.length).toBeGreaterThan(1500)
    const 校对 = 建记录校对接口()
    const 校对Api: ProofreadApi = {
      async proofread(input) {
        校对.requests.push(input)
        return { kind: "ok", text: input.text, corrected: false }
      },
    }
    const 段落请求: ParagraphRequest[] = []
    let 在途 = 0
    let 最大在途 = 0
    const 段落Api: StructureApi = {
      async paragraph(input) {
        段落请求.push(input)
        在途++
        最大在途 = Math.max(最大在途, 在途)
        await Promise.resolve()
        在途--
        const 切 = input.text.indexOf("。")
        const text =
          切 === -1 ? input.text : input.text.slice(0, 切 + 1) + "\n\n" + input.text.slice(切 + 1)
        return { kind: "ok", status: text === input.text ? "unchanged" : "formatted", text }
      },
      async record() {
        return { kind: "failed" }
      },
    }
    const env = 建环境({
      proofreadApi: 校对Api,
      currentModel: () => 测试模型,
      structureApi: 段落Api,
    })
    开始录音(env)
    env.voice.final(长文)
    await 自然收尾(env)
    await 等到(
      () => ["done", "skipped", "failed"].includes(env.controller.paragraphState()?.status ?? ""),
      4000,
    )

    expect(段落请求.length).toBeGreaterThanOrEqual(2)
    for (const 请求 of 段落请求) {
      expect(请求.text.length).toBeLessThanOrEqual(1500)
      expect(请求.providerID).toBe(测试模型.providerID)
      expect(请求.modelID).toBe(测试模型.modelID)
      expect(Object.keys(请求).sort()).toEqual(["modelID", "providerID", "text"])
    }
    expect(段落请求.map((请求) => 请求.text).join("")).toBe(长文)
    expect(最大在途).toBeGreaterThanOrEqual(2)
    expect(最大在途).toBeLessThanOrEqual(3)

    const 最终 = 取语音草稿(路径)?.text ?? ""
    expect(最终.replaceAll("\n", "")).toBe(长文)
    expect(最终.includes("\n\n")).toBe(true)
    expect(env.controller.paragraphState()).toEqual({ status: "done" })
    expect(取语音草稿(路径)?.proofread.status).toBe("skipped")
    expect(env.diarizationCalls).toEqual([])
  })

  test("[FR-007][FR-025] 长文本段落任一分块 failed 或校验失败：整体 failed 保留校对文本并提示；全部 unchanged 则 skipped", async () => {
    const 长文 = "第一句话。".repeat(400)
    for (const 坏 of ["failed", "改写"] as const) {
      清空全部语音草稿()
      const 请求们: ParagraphRequest[] = []
      let 序号 = 0
      const 段落Api: StructureApi = {
        async paragraph(input) {
          请求们.push(input)
          const 当前序号 = 序号++
          if (当前序号 === 1) {
            return 坏 === "failed"
              ? { kind: "failed" as const }
              : { kind: "ok" as const, status: "formatted" as const, text: "改写全文" }
          }
          const 切 = input.text.indexOf("。")
          const text =
            切 === -1 ? input.text : input.text.slice(0, 切 + 1) + "\n" + input.text.slice(切 + 1)
          return { kind: "ok" as const, status: "formatted" as const, text }
        },
        async record() {
          return { kind: "failed" as const }
        },
      }
      const 校对 = 建记录校对接口()
      const 校对Api: ProofreadApi = {
        async proofread(input) {
          校对.requests.push(input)
          return { kind: "ok", text: input.text, corrected: false }
        },
      }
      const env = 建环境({
        proofreadApi: 校对Api,
        currentModel: () => 测试模型,
        structureApi: 段落Api,
      })
      开始录音(env)
      env.voice.final(长文)
      await 自然收尾(env)
      await 等到(
        () => ["done", "skipped", "failed"].includes(env.controller.paragraphState()?.status ?? ""),
        4000,
      )

      expect(取语音草稿(路径)?.text, 坏).toBe(长文)
      expect(env.controller.paragraphState(), 坏).toEqual({
        status: "failed",
        message: "voice.document.paragraphFailed",
      })
      expect(请求们.length, 坏).toBeGreaterThanOrEqual(2)
    }

    // 多分块全部 unchanged：整体 skipped，保留原文。
    清空全部语音草稿()
    const 原样请求们: ParagraphRequest[] = []
    const 原样段落Api: StructureApi = {
      async paragraph(input) {
        原样请求们.push(input)
        return { kind: "ok" as const, status: "unchanged" as const, text: input.text }
      },
      async record() {
        return { kind: "failed" as const }
      },
    }
    const 校对 = 建记录校对接口()
    const 校对Api: ProofreadApi = {
      async proofread(input) {
        校对.requests.push(input)
        return { kind: "ok" as const, text: input.text, corrected: false }
      },
    }
    const env = 建环境({
      proofreadApi: 校对Api,
      currentModel: () => 测试模型,
      structureApi: 原样段落Api,
    })
    开始录音(env)
    env.voice.final(长文)
    await 自然收尾(env)
    await 等到(
      () => ["done", "skipped", "failed"].includes(env.controller.paragraphState()?.status ?? ""),
      4000,
    )

    expect(原样请求们.length).toBeGreaterThanOrEqual(2)
    expect(取语音草稿(路径)?.text).toBe(长文)
    expect(env.controller.paragraphState()).toEqual({ status: "skipped" })
  })
})

describe("[FR-026] 隐私与无泄漏", () => {
  test("[FR-026] 模式/会话/停止/提交/清空基础流程不写本地存储、不发网络请求", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("基础流程不应发起网络请求")
    }) as unknown as typeof fetch

    try {
      const env = 建环境({ mode: "dialogue" })
      env.controller.setMode("interrogation")
      开始录音(env)
      env.voice.final("实时")
      await 自然收尾(env)
      const 令牌 = env.controller.beginSessionTask()
      expect(令牌).toBeTruthy()
      expect(env.controller.commitSession(令牌!, 造会话("interrogation", { rawStatus: "ready" }))).toBe(true)
      env.controller.clear()

      expect(fetchCalls).toBe(0)
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)
    } finally {
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})

describe("[FR-013][FR-015][FR-018][FR-021][FR-024][FR-025] 多模式停止后原始转写流水线（T013）", () => {
  test("[FR-013][FR-015][FR-018][FR-021][FR-024][FR-025] 多人审讯：分离→默认3人聚类→轮次与沉默→逐轮校对→ready，不调整理与不写本地存储", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const 段们 = 造审讯段()
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `【校】${text}`, corrected: true }))
    const 段落 = 建假段落接口()
    const env = 建环境({
      mode: "interrogation",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
      onSessionChange: () => {},
    })
    开始录音(env)
    const 会话id = env.controller.sessionId()
    expect(typeof 会话id).toBe("string")
    env.voice.final("实时原始文本")
    await 自然收尾(env)

    expect(分离.calls).toEqual([会话id!])
    expect(校对.requests.map((r) => r.text)).toEqual([
      "我是侦查员。请如实回答。",
      "我叫张三。",
      "我去过现场。",
      "你再说一遍。",
      "我叫张三。",
    ])
    for (const 请求 of 校对.requests) {
      const 键 = Object.keys(请求).sort()
      expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
      expect(请求.providerID).toBe(测试模型.providerID)
      expect(请求.modelID).toBe(测试模型.modelID)
    }

    const 会话 = 取语音会话(路径)
    expect(会话).toBeTruthy()
    expect(env.controller.session()).toEqual(会话!)
    expect(会话?.mode).toBe("interrogation")
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.rawError).toBe(undefined)
    expect(会话?.segments.map((s) => s.id)).toEqual(段们.map((s) => s.id))
    expect(会话?.speakers.map((s) => ({ id: s.id, label: s.label }))).toEqual([
      { id: "s1", label: "说话人1" },
      { id: "s2", label: "说话人2" },
      { id: "s3", label: "说话人3" },
    ])
    for (const sp of 会话!.speakers) {
      expect(sp.role).toBe(undefined)
      expect(sp.roleLabel).toBe(undefined)
      expect(sp.confidence).toBe("high")
    }
    expect(
      会话?.turns.map((t) => ({
        id: t.id,
        speakerId: t.speakerId,
        startMs: t.startMs,
        endMs: t.endMs,
        text: t.text,
        correctedText: t.correctedText,
        proofreadStatus: t.proofreadStatus,
        confidence: t.confidence,
      })),
    ).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 3000,
        text: "我是侦查员。请如实回答。",
        correctedText: "【校】我是侦查员。请如实回答。",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 3000,
        endMs: 5000,
        text: "我叫张三。",
        correctedText: "【校】我叫张三。",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t3",
        speakerId: "s3",
        startMs: 5000,
        endMs: 7000,
        text: "我去过现场。",
        correctedText: "【校】我去过现场。",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t4",
        speakerId: "s1",
        startMs: 20000,
        endMs: 22000,
        text: "你再说一遍。",
        correctedText: "【校】你再说一遍。",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t5",
        speakerId: "s2",
        startMs: 22000,
        endMs: 24000,
        text: "我叫张三。",
        correctedText: "【校】我叫张三。",
        proofreadStatus: "done",
        confidence: "high",
      },
    ])
    expect(会话?.silences).toEqual([{ startMs: 7000, endMs: 20000 }])

    // 阶段进度：separating（无伪造说话人/轮次）→ proofreading（逐轮递交）→ ready。
    expect(env.会话回调[0]).toEqual({
      mode: "interrogation",
      segments: [],
      speakers: [],
      turns: [],
      silences: [],
      rawStatus: "separating",
    })
    const 校对阶段们 = env.会话回调.filter((s) => s?.rawStatus === "proofreading")
    expect(校对阶段们.length).toBeGreaterThanOrEqual(2)
    for (const 阶段 of 校对阶段们) {
      expect(阶段?.speakers).toHaveLength(3)
      expect(阶段?.rawError).toBe(undefined)
    }
    expect(校对阶段们[0]?.turns.every((t) => t.proofreadStatus === "checking")).toBe(true)
    expect(校对阶段们.at(-1)?.turns.every((t) => t.proofreadStatus === "done")).toBe(true)
    expect(env.会话回调.at(-1)?.rawStatus).toBe("ready")

    expect(取语音草稿(路径)?.text).toBe("实时原始文本")
    expect(取语音草稿(路径)?.proofread.status).toBe("idle")
    expect(段落.requests).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(env.toast).toEqual([])
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  test("[FR-009][FR-018] 同说话人跨长沉默拆分轮次且保留沉默缺口（时间线顺序 轮次→沉默→轮次）", async () => {
    const 段们: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 1000, text: "第一段", embedding: 特征甲 },
      { id: "seg-2", startMs: 16000, endMs: 17000, text: "第二段", embedding: 特征甲 },
      { id: "seg-3", startMs: 17000, endMs: 18000, text: "对方回应", embedding: 特征乙 },
    ]
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    const 会话 = 取语音会话(路径)
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.speakers).toHaveLength(2)
    expect(会话?.turns.map((t) => [t.speakerId, t.startMs, t.endMs, t.text])).toEqual([
      ["s1", 0, 1000, "第一段"],
      ["s1", 16000, 17000, "第二段"],
      ["s2", 17000, 18000, "对方回应"],
    ])
    expect(会话?.silences).toEqual([{ startMs: 1000, endMs: 16000 }])
    expect(会话?.turns[0]!.endMs).toBeLessThanOrEqual(会话!.silences[0]!.startMs)
    expect(会话?.turns[1]!.startMs).toBeGreaterThanOrEqual(会话!.silences[0]!.endMs)
  })

  test("[FR-009][FR-013] 双人固定 2 人；审讯可配 2/4、无效配置回退默认 3", async () => {
    // dialogue：configuredSpeakers=4 被忽略，固定 2 人。
    const 对话预设们: number[] = []
    const 对话分离 = 建返回分离接口((id) => ({
      kind: "ok",
      sessionId: id,
      segments: 造交替段(["一", "二", "三", "四"]),
    }))
    const 对话校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const 对话 = 建环境({
      mode: "dialogue",
      configuredSpeakers: 4,
      cluster: (segments, preset) => {
        对话预设们.push(preset)
        return 聚类说话人(segments, preset)
      },
      diarizationApi: 对话分离.api,
      proofreadApi: 对话校对.api,
      currentModel: () => 测试模型,
    })
    开始录音(对话)
    对话.voice.final("对话实时文本")
    await 自然收尾(对话)

    expect(对话预设们).toEqual([2])
    const 对话会话 = 取语音会话(路径)
    expect(对话会话?.rawStatus).toBe("ready")
    expect(对话会话?.speakers.map((s) => s.label)).toEqual(["说话人1", "说话人2"])
    expect(对话会话?.turns).toHaveLength(4)
    expect(对话会话?.turns.every((t) => t.proofreadStatus === "done")).toBe(true)
    expect(对话校对.requests).toHaveLength(4)

    // interrogation：默认 3 已在上一用例覆盖；这里钉可配 2/4 与无效回退 3。
    const 配置们: Array<{ 配置: number; 期望: number }> = [
      { 配置: 2, 期望: 2 },
      { 配置: 4, 期望: 4 },
      { 配置: 5, 期望: 3 },
    ]
    for (const { 配置, 期望 } of 配置们) {
      清空全部语音草稿()
      const 预设们: number[] = []
      const 段们 = 造独立四段()
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
      const 校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
      const env = 建环境({
        mode: "interrogation",
        configuredSpeakers: 配置,
        cluster: (segments, preset) => {
          预设们.push(preset)
          return 聚类说话人(segments, preset)
        },
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("审讯实时文本")
      await 自然收尾(env)

      expect(预设们, String(配置)).toEqual([期望])
      const 会话 = 取语音会话(路径)
      expect(会话?.mode, String(配置)).toBe("interrogation")
      expect(会话?.rawStatus, String(配置)).toBe("ready")
      expect(会话?.speakers, String(配置)).toHaveLength(期望)
      expect(会话?.speakers.every((s) => s.label.startsWith("说话人")), String(配置)).toBe(true)
      expect(会话?.turns.every((t) => t.proofreadStatus === "done"), String(配置)).toBe(true)
    }
  })

  test("[FR-024][FR-025][FR-013] 分离缺失/失败/空段/抛错：降级 failed + 中文提示，保留实时文本，不伪造说话人/轮次", async () => {
    const 失败接口: DiarizationApi = {
      async session() {
        return { kind: "failed" }
      },
    }
    const 空段接口: DiarizationApi = {
      async session(sessionId) {
        return { kind: "ok", sessionId, segments: [] }
      },
    }
    const 抛错接口: DiarizationApi = {
      async session() {
        throw new Error("diarization boom")
      },
    }
    const 情形们: Array<{ 名称: string; diarizationApi?: DiarizationApi }> = [
      { 名称: "无接口" },
      { 名称: "返回失败", diarizationApi: 失败接口 },
      { 名称: "空段", diarizationApi: 空段接口 },
      { 名称: "抛错", diarizationApi: 抛错接口 },
    ]
    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
      const env = 建环境({
        mode: "interrogation",
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
        ...(情形.diarizationApi === undefined ? {} : { diarizationApi: 情形.diarizationApi }),
      })
      开始录音(env)
      env.voice.final("实时原始文本")
      await 自然收尾(env)

      const 会话 = 取语音会话(路径)
      expect(会话?.mode, 情形.名称).toBe("interrogation")
      expect(会话?.rawStatus, 情形.名称).toBe("failed")
      expect(会话?.rawError ?? "", 情形.名称).toContain("说话人分离")
      expect(会话?.segments, 情形.名称).toEqual([])
      expect(会话?.speakers, 情形.名称).toEqual([])
      expect(会话?.turns, 情形.名称).toEqual([])
      expect(会话?.silences, 情形.名称).toEqual([])
      expect(校对.requests, 情形.名称).toEqual([])
      expect(取语音草稿(路径)?.text, 情形.名称).toBe("实时原始文本")
      expect(取语音草稿(路径)?.proofread.status, 情形.名称).toBe("idle")
      expect(env.controller.session(), 情形.名称).toEqual(会话!)
      expect(env.会话回调[0]?.rawStatus, 情形.名称).toBe("separating")
      expect(env.会话回调[0]?.speakers, 情形.名称).toEqual([])
      expect(env.会话回调[0]?.turns, 情形.名称).toEqual([])
      expect(env.会话回调.at(-1)?.rawStatus, 情形.名称).toBe("failed")
      expect(env.会话回调.at(-1)?.speakers, 情形.名称).toEqual([])
      expect(env.会话回调.at(-1)?.turns, 情形.名称).toEqual([])
      expect(env.toast, 情形.名称).toEqual([])
    }
  })

  test("[FR-024][FR-025] 聚类降级（无 embedding/自定义降级/抛错/非法分配）：rawStatus failed 带通知，不伪造说话人/轮次，保留段与实时文本", async () => {
    const 无特征段: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 1000, text: "甲" },
      { id: "seg-2", startMs: 1000, endMs: 2000, text: "乙" },
    ]
    const 情形们: Array<{
      名称: string
      段们: readonly VoiceSegmentRecord[]
      cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
      期望提示: string
    }> = [
      { 名称: "无 embedding", 段们: 无特征段, 期望提示: "缺少说话人特征" },
      {
        名称: "自定义降级",
        段们: 造审讯段(),
        cluster: () => ({
          status: "degraded",
          presetSpeakers: 3,
          presetFallback: false,
          speakerCount: 0,
          speakers: [],
          assignments: [],
          degradedReason: "too_many_segments",
          notice: "有效语音段过多，未进行说话人分离",
        }),
        期望提示: "有效语音段过多",
      },
      {
        名称: "聚类抛错",
        段们: 造审讯段(),
        cluster: () => {
          throw new Error("cluster boom")
        },
        期望提示: "说话人分离",
      },
      {
        名称: "非法分配",
        段们: 造审讯段(),
        cluster: () => ({
          status: "clustered",
          presetSpeakers: 3,
          presetFallback: false,
          speakerCount: 1,
          speakers: [{ id: "s1", label: "说话人1" }],
          assignments: [{ segmentId: "不存在", speakerId: "s1", confidence: "high" }],
        }),
        期望提示: "说话人分离",
      },
    ]
    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 情形.段们 }))
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
      const env = 建环境({
        mode: "interrogation",
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
        ...(情形.cluster === undefined ? {} : { cluster: 情形.cluster }),
      })
      开始录音(env)
      env.voice.final("实时文本")
      await 自然收尾(env)

      const 会话 = 取语音会话(路径)
      expect(会话?.rawStatus, 情形.名称).toBe("failed")
      expect(会话?.rawError ?? "", 情形.名称).toContain(情形.期望提示)
      expect(会话?.speakers, 情形.名称).toEqual([])
      expect(会话?.turns, 情形.名称).toEqual([])
      expect(会话?.silences, 情形.名称).toEqual([])
      expect(会话?.segments.map((s) => s.id), 情形.名称).toEqual(情形.段们.map((s) => s.id))
      expect(校对.requests, 情形.名称).toEqual([])
      expect(取语音草稿(路径)?.text, 情形.名称).toBe("实时文本")
      expect(env.会话回调.at(-1)?.rawStatus, 情形.名称).toBe("failed")
      expect(env.会话回调.at(-1)?.speakers, 情形.名称).toEqual([])
      expect(env.会话回调.at(-1)?.turns, 情形.名称).toEqual([])
      expect(env.toast, 情形.名称).toEqual([])
    }
  })

  test("[FR-015][FR-025][FR-024] 单轮校对失败/空响应/抛错隔离：该轮保留原文标 failed，其他轮 done，结构不变且不重试", async () => {
    const 段们 = 造交替段(["失败轮", "空响应轮", "正常轮", "抛错轮"])
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => {
      if (text === "失败轮") return { kind: "failed" }
      if (text === "空响应轮") return { kind: "ok", text: "   ", corrected: true }
      if (text === "抛错轮") throw new Error("proofread boom")
      return { kind: "ok", text: "正常轮（已校）", corrected: true }
    })
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    expect(校对.requests.map((r) => r.text).sort()).toEqual(["失败轮", "抛错轮", "空响应轮", "正常轮"].sort())
    expect(new Set(校对.requests.map((r) => r.text)).size).toBe(4)
    for (const 请求 of 校对.requests) {
      const 键 = Object.keys(请求).sort()
      expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
    }

    const 会话 = 取语音会话(路径)
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.rawError).toBe(undefined)
    expect(会话?.speakers).toHaveLength(2)
    expect(会话?.silences).toEqual([])
    const 轮次们 = 会话?.turns ?? []
    expect(
      轮次们.map((t) => ({
        id: t.id,
        speakerId: t.speakerId,
        startMs: t.startMs,
        endMs: t.endMs,
        text: t.text,
        correctedText: t.correctedText,
        proofreadStatus: t.proofreadStatus,
      })),
    ).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 1000,
        text: "失败轮",
        correctedText: undefined,
        proofreadStatus: "failed",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 1000,
        endMs: 2000,
        text: "空响应轮",
        correctedText: undefined,
        proofreadStatus: "failed",
      },
      {
        id: "t3",
        speakerId: "s1",
        startMs: 2000,
        endMs: 3000,
        text: "正常轮",
        correctedText: "正常轮（已校）",
        proofreadStatus: "done",
      },
      {
        id: "t4",
        speakerId: "s2",
        startMs: 3000,
        endMs: 4000,
        text: "抛错轮",
        correctedText: undefined,
        proofreadStatus: "failed",
      },
    ])
    expect(Object.hasOwn(轮次们[0], "correctedText")).toBe(false)
    expect(Object.hasOwn(轮次们[1], "correctedText")).toBe(false)
    expect(Object.hasOwn(轮次们[3], "correctedText")).toBe(false)

    const 校对阶段们 = env.会话回调.filter((s) => s?.rawStatus === "proofreading")
    expect(
      校对阶段们.some(
        (s) => s?.turns[0]?.proofreadStatus === "failed" && s?.turns[3]?.proofreadStatus === "checking",
      ),
    ).toBe(true)
    expect(校对阶段们.at(-1)?.turns.map((t) => t.proofreadStatus)).toEqual([
      "failed",
      "failed",
      "done",
      "failed",
    ])
  })

  test("[FR-015][FR-025] 无模型或全部校对失败：rawStatus 仍 ready，逐轮保留原文标 failed，不调用/不重试", async () => {
    const 段们 = 造交替段(["甲", "乙"])
    const 无模型校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
    const 无模型 = 建环境({
      mode: "dialogue",
      diarizationApi: 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 })).api,
      proofreadApi: 无模型校对.api,
      currentModel: () => undefined,
      onSessionChange: () => {},
    })
    开始录音(无模型)
    无模型.voice.final("实时文本")
    await 自然收尾(无模型)

    expect(无模型校对.requests).toEqual([])
    const 无模型会话 = 取语音会话(路径)
    expect(无模型会话?.rawStatus).toBe("ready")
    expect(无模型会话?.turns.map((t) => [t.text, t.proofreadStatus, t.correctedText])).toEqual([
      ["甲", "failed", undefined],
      ["乙", "failed", undefined],
    ])
    expect(无模型会话?.turns.every((t) => !Object.hasOwn(t, "correctedText"))).toBe(true)

    清空全部语音草稿()
    const 全失败校对 = 建自动校对接口(() => ({ kind: "failed" }))
    const 全失败 = 建环境({
      mode: "dialogue",
      diarizationApi: 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 })).api,
      proofreadApi: 全失败校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(全失败)
    全失败.voice.final("实时文本")
    await 自然收尾(全失败)

    expect(全失败校对.requests.map((r) => r.text).sort()).toEqual(["乙", "甲"].sort())
    const 全失败会话 = 取语音会话(路径)
    expect(全失败会话?.rawStatus).toBe("ready")
    expect(全失败会话?.turns.map((t) => [t.text, t.proofreadStatus, t.correctedText])).toEqual([
      ["甲", "failed", undefined],
      ["乙", "failed", undefined],
    ])
  })

  test("[FR-015][FR-025] 空/空白/缺失段文本安全：不请求校对、保留原文、不伪造标签", async () => {
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 构造运行期缺失 text 的段夹具
    const 缺文本段 = {
      id: "seg-1",
      startMs: 0,
      endMs: 1000,
      embedding: 特征甲,
    } as unknown as VoiceSegmentRecord
    const 段们: VoiceSegmentRecord[] = [
      缺文本段,
      { id: "seg-2", startMs: 1000, endMs: 2000, text: "   ", embedding: 特征乙 },
    ]
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    expect(校对.requests).toEqual([])
    const 会话 = 取语音会话(路径)
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.segments.map((s) => s.text)).toEqual(["", "   "])
    expect(会话?.speakers.map((s) => s.label)).toEqual(["说话人1", "说话人2"])
    expect(
      会话?.turns.map((t) => ({ text: t.text, correctedText: t.correctedText, proofreadStatus: t.proofreadStatus })),
    ).toEqual([
      { text: "", correctedText: "", proofreadStatus: "done" },
      { text: "   ", correctedText: "   ", proofreadStatus: "done" },
    ])
  })

  test("[FR-015][FR-025] 长轮次复用分段校对：按段请求并按序合并；任一段失败仅该轮保留原文", async () => {
    const 长文 = "甲".repeat(700)
    const 段们 = 造交替段([长文, "乙"])
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `${text}【校】`, corrected: true }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    expect(校对.requests).toHaveLength(3)
    const 长请求 = 校对.requests.filter((r) => r.text !== "乙")
    expect(长请求.map((r) => r.text).sort((a, b) => a.length - b.length)).toEqual([
      "甲".repeat(200),
      "甲".repeat(500),
    ])
    for (const 请求 of 长请求) {
      const 键 = Object.keys(请求).sort()
      expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
    }
    const 会话 = 取语音会话(路径)
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.turns.map((t) => [t.text, t.correctedText, t.proofreadStatus])).toEqual([
      [长文, `${"甲".repeat(500)}【校】${"甲".repeat(200)}【校】`, "done"],
      ["乙", "乙【校】", "done"],
    ])

    清空全部语音草稿()
    const 失败校对 = 建自动校对接口((text) => {
      if (text === "甲".repeat(200)) return { kind: "failed" }
      return { kind: "ok", text: `${text}【校】`, corrected: true }
    })
    const 失败 = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 失败校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(失败)
    失败.voice.final("实时文本")
    await 自然收尾(失败)

    expect(失败校对.requests).toHaveLength(3)
    const 失败会话 = 取语音会话(路径)
    expect(失败会话?.rawStatus).toBe("ready")
    expect(失败会话?.turns.map((t) => [t.text, t.correctedText, t.proofreadStatus])).toEqual([
      [长文, undefined, "failed"],
      ["乙", "乙【校】", "done"],
    ])
  })

  test("[FR-015][FR-025] 长轮次拼接保留纯空白片段", async () => {
    const 带空白长文 = "甲".repeat(500) + " ".repeat(150)
    const 段们 = 造交替段([带空白长文, "乙"])
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `${text}【校】`, corrected: true }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    expect(校对.requests.map((r) => r.text)).toEqual(["甲".repeat(500), "乙"])
    const 会话 = 取语音会话(路径)
    expect(会话?.rawStatus).toBe("ready")
    expect(会话?.turns.map((t) => [t.text, t.correctedText, t.proofreadStatus])).toEqual([
      [带空白长文, `${"甲".repeat(500)}【校】${" ".repeat(150)}`, "done"],
      ["乙", "乙【校】", "done"],
    ])
  })

  test("[FR-021][FR-025] 分离阶段令牌/生命周期/编辑/清空/切换/新任务作废：迟到回包全部丢弃，不覆盖新状态", async () => {
    async function 起挂起分离环境() {
      const 分离 = 建可控分离接口()
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应落地", corrected: true }))
      const env = 建环境({
        mode: "interrogation",
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
      })
      开始录音(env)
      const 会话id = env.controller.sessionId()!
      env.voice.final("实时文本")
      await 自然收尾(env)
      expect(env.controller.session()?.rawStatus).toBe("separating")
      return { env, 分离, 校对, 会话id }
    }

    const 动作们 = [
      "clear",
      "cancelRecording",
      "cancelForLifecycle",
      "dispose",
      "userEditedText",
      "newTask",
    ] as const
    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const { env, 分离, 校对, 会话id } = await 起挂起分离环境()
      let 新会话: VoiceSessionDraft | undefined
      if (动作 === "clear") env.controller.clear()
      else if (动作 === "cancelRecording") env.controller.cancelRecording()
      else if (动作 === "cancelForLifecycle") env.controller.cancelForLifecycle()
      else if (动作 === "dispose") env.controller.dispose()
      else if (动作 === "userEditedText") env.controller.userEditedText("用户改写")
      else {
        const 新令牌 = env.controller.beginSessionTask()
        expect(新令牌, 动作).toBeTruthy()
        新会话 = 造会话("interrogation", { rawStatus: "ready" })
        expect(env.controller.commitSession(新令牌!, 新会话), 动作).toBe(true)
      }
      const 动作后回调数 = env.会话回调.length

      分离.resolve(0, { kind: "ok", sessionId: 会话id, segments: 造审讯段() })
      await 冲刷微任务()

      expect(校对.requests, 动作).toEqual([])
      expect(env.会话回调.length, 动作).toBe(动作后回调数)
      if (动作 === "clear") {
        expect(取语音会话(路径), 动作).toBe(undefined)
        expect(取语音草稿(路径), 动作).toBe(undefined)
      } else if (动作 === "cancelRecording") {
        expect(取语音会话(路径), 动作).toBe(undefined)
        expect(env.controller.session(), 动作).toBe(undefined)
        expect(取语音草稿(路径)?.text, 动作).toBe("实时文本")
      } else if (动作 === "userEditedText") {
        expect(取语音草稿(路径)?.text, 动作).toBe("用户改写")
        const 会话 = env.controller.session()
        expect(会话?.rawStatus, 动作).toBe("failed")
        expect(会话?.rawError, 动作).toBe(会话编辑取消提示)
        expect(会话?.segments, 动作).toEqual([])
        expect(会话?.speakers, 动作).toEqual([])
        expect(会话?.turns, 动作).toEqual([])
        expect(env.会话回调.at(-1)?.rawStatus, 动作).toBe("failed")
      } else if (动作 === "newTask") {
        expect(env.controller.session(), 动作).toEqual(新会话!)
      } else {
        expect(取语音草稿(路径)?.text, 动作).toBe("实时文本")
        const 会话 = env.controller.session()
        expect(会话?.rawStatus, 动作).toBe("failed")
        expect(会话?.rawError, 动作).toBe(会话取消提示)
        expect(会话?.segments, 动作).toEqual([])
        expect(会话?.speakers, 动作).toEqual([])
        expect(会话?.turns, 动作).toEqual([])
        expect(env.会话回调.at(-1)?.rawStatus, 动作).toBe("failed")
      }
    }
  })

  test("[FR-021][FR-025] 校对阶段令牌/生命周期/编辑/清空/切换作废：迟到回包不写轮次、不续跑后续轮次", async () => {
    async function 起挂起校对环境() {
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 造审讯段() }))
      const 校对 = 建可控校对接口()
      const env = 建环境({
        mode: "interrogation",
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("实时文本")
      await 自然收尾(env)
      expect(env.controller.session()?.rawStatus).toBe("proofreading")
      await 等到(() => 校对.requests.length >= 轮次校对并发上限, 3000)
      expect(校对.requests).toHaveLength(轮次校对并发上限)
      return { env, 校对 }
    }

    const 动作们 = [
      "clear",
      "cancelRecording",
      "cancelForLifecycle",
      "dispose",
      "userEditedText",
      "newTask",
    ] as const
    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const { env, 校对 } = await 起挂起校对环境()
      const 动作前会话 = env.controller.session()
      let 新会话: VoiceSessionDraft | undefined
      if (动作 === "clear") env.controller.clear()
      else if (动作 === "cancelRecording") env.controller.cancelRecording()
      else if (动作 === "cancelForLifecycle") env.controller.cancelForLifecycle()
      else if (动作 === "dispose") env.controller.dispose()
      else if (动作 === "userEditedText") env.controller.userEditedText("用户改写")
      else {
        const 新令牌 = env.controller.beginSessionTask()
        expect(新令牌, 动作).toBeTruthy()
        新会话 = 造会话("interrogation", { rawStatus: "ready" })
        expect(env.controller.commitSession(新令牌!, 新会话), 动作).toBe(true)
      }
      const 动作后回调数 = env.会话回调.length

      for (let 索引 = 0; 索引 < 轮次校对并发上限; 索引++) {
        校对.resolve(索引, { kind: "ok", text: "不应写入", corrected: true })
      }
      await 冲刷微任务()

      expect(校对.requests, 动作).toHaveLength(轮次校对并发上限)
      expect(env.会话回调.length, 动作).toBe(动作后回调数)
      if (动作 === "clear") {
        expect(取语音会话(路径), 动作).toBe(undefined)
        expect(取语音草稿(路径), 动作).toBe(undefined)
      } else if (动作 === "cancelRecording") {
        expect(取语音会话(路径), 动作).toBe(undefined)
        expect(env.controller.session(), 动作).toBe(undefined)
        expect(取语音草稿(路径)?.text, 动作).toBe("实时文本")
      } else if (动作 === "newTask") {
        expect(env.controller.session(), 动作).toEqual(新会话!)
      } else {
        const 会话 = env.controller.session()
        expect(会话?.rawStatus, 动作).toBe("failed")
        expect(会话?.rawError, 动作).toBe(动作 === "userEditedText" ? 会话编辑取消提示 : 会话取消提示)
        expect(会话?.turns.every((t) => t.proofreadStatus === "idle"), 动作).toBe(true)
        expect(会话?.turns.every((t) => !Object.hasOwn(t, "correctedText")), 动作).toBe(true)
        expect(会话?.speakers, 动作).toEqual(动作前会话!.speakers)
        expect(会话?.segments, 动作).toEqual(动作前会话!.segments)
        expect(会话?.turns.map((t) => t.text), 动作).toEqual(动作前会话!.turns.map((t) => t.text))
        expect(会话?.silences, 动作).toEqual(动作前会话!.silences)
        expect(取语音草稿(路径)?.text, 动作).toBe(动作 === "userEditedText" ? "用户改写" : "实时文本")
        expect(env.会话回调.at(-1)?.rawStatus, 动作).toBe("failed")
      }
    }
  })

  test("[FR-005][FR-013][FR-015][FR-026] 单人口述不调分离；多模式不调段落/整理；全程不写本地存储、不发额外网络", async () => {
    const 分离调用: string[] = []
    const 段落 = 建假段落接口()
    const 校对 = 建自动校对接口(() => ({ kind: "failed" }))
    const 口述 = 建环境({
      diarizationApi: {
        async session(id) {
          分离调用.push(id)
          return { kind: "failed" }
        },
      },
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
      onSessionChange: () => {},
    })
    开始录音(口述)
    口述.voice.final("口述文本")
    await 自然收尾(口述)

    expect(分离调用).toEqual([])
    expect(取语音会话(路径)).toBe(undefined)
    expect(口述.会话回调).toEqual([])
    expect(段落.requests).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(取语音草稿(路径)?.text).toBe("口述文本")
    expect(校对.requests).toHaveLength(1)

    清空全部语音草稿()
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话存储 = 挂存储探针(sessionStorage)
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("会话流水线不应发起额外网络请求")
    }) as unknown as typeof fetch

    try {
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 造审讯段() }))
      const 多校对 = 建自动校对接口((text) => ({ kind: "ok", text: `${text}。`, corrected: true }))
      const 多段落 = 建假段落接口()
      const env = 建环境({
        mode: "interrogation",
        diarizationApi: 分离.api,
        proofreadApi: 多校对.api,
        currentModel: () => 测试模型,
        structureApi: 多段落.api,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("实时")
      await 自然收尾(env)

      expect(取语音会话(路径)?.rawStatus).toBe("ready")
      expect(多段落.requests).toEqual([])
      expect(多段落.recordRequests).toEqual([])
      expect(fetchCalls).toBe(0)
      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(会话存储.删.mock.calls).toEqual([])
      expect(会话存储.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检，避免假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话存储.写.mock.calls.length).toBe(1)
    } finally {
      本地.还原()
      会话存储.还原()
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T015 · 审讯整理层与后端串联                                                 */
/* -------------------------------------------------------------------------- */

const 整理测试模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }

function 造审讯整理会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return {
    mode: "interrogation",
    segments: [
      { id: "seg-1", startMs: 0, endMs: 2000, text: "甲" },
      { id: "seg-2", startMs: 2000, endMs: 4000, text: "乙" },
      { id: "seg-3", startMs: 4000, endMs: 6000, text: "丙" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
      { id: "s3", label: "说话人3", confidence: "high" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 2000,
        text: "甲原话",
        correctedText: "甲校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 2000,
        endMs: 4000,
        text: "乙原话",
        correctedText: "乙校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t3",
        speakerId: "s3",
        startMs: 4000,
        endMs: 6000,
        text: "丙原话",
        proofreadStatus: "failed",
        confidence: "high",
      },
    ],
    silences: [{ startMs: 6000, endMs: 16000 }],
    rawStatus: "ready",
    ...覆盖,
  }
}

const 审讯角色映射: 角色映射输入 = {
  s1: { role: "investigator", roleLabel: "侦查员甲" },
  s2: { role: "investigator", roleLabel: "侦查员乙" },
  s3: { role: "suspect", roleLabel: "犯罪嫌疑人" },
}

const 整理块们: readonly VoiceRecordBlock[] = [
  {
    kind: "qa",
    sourceTurnIds: ["t1", "t3"],
    question: "你叫什么？",
    answer: "我叫张三。",
    confirmations: ["侦查员复述后嫌疑人确认"],
  },
  { kind: "note", sourceTurnIds: ["t2"], text: "侦查员提示如实回答" },
]

const 部分整理块们: readonly VoiceRecordBlock[] = [
  整理块们[0],
  { kind: "fallback", sourceTurnIds: ["t2", "t3"], reasons: ["关键事实未保留"] },
]

interface 假记录接口 {
  api: StructureApi
  requests: RecordRequest[]
  resolve(index: number, outcome: RecordOutcome): void
  reject(index: number, reason?: unknown): void
}

/** 手动落定的假整理接口：请求挂起直到 resolve/reject，用于钉状态迁移与竞态。 */
function 建可控记录接口(): 假记录接口 {
  const requests: RecordRequest[] = []
  const 待决: Array<{
    resolve: (outcome: RecordOutcome) => void
    reject: (reason: unknown) => void
  }> = []
  return {
    requests,
    api: {
      async paragraph() {
        return { kind: "failed" as const }
      },
      record(input) {
        requests.push(input)
        return new Promise<RecordOutcome>((resolve, reject) => {
          待决.push({ resolve, reject })
        })
      },
    },
    resolve(index, outcome) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决整理请求`)
      项.resolve(outcome)
    },
    reject(index, reason = new Error("record boom")) {
      const 项 = 待决[index]
      if (!项) throw new Error(`没有第 ${index} 个待决整理请求`)
      项.reject(reason)
    },
  }
}

function 建自动记录接口(结果: RecordOutcome): { api: StructureApi; requests: RecordRequest[] } {
  const requests: RecordRequest[] = []
  return {
    requests,
    api: {
      async paragraph() {
        return { kind: "failed" as const }
      },
      async record(input) {
        requests.push(input)
        return 结果
      },
    },
  }
}

function 建整理环境(选项: {
  recordApi?: StructureApi
  session?: VoiceSessionDraft
  model?: VoiceModelRef | undefined
  hasModel?: boolean
  mode?: VoiceMode
  onSessionChange?: (session: VoiceSessionDraft | undefined) => void
  glossary?: readonly string[]
}) {
  const env = 建环境({
    mode: 选项.mode ?? "interrogation",
    currentModel: () =>
      选项.hasModel === false ? undefined : (选项.model ?? 整理测试模型),
    ...(选项.recordApi === undefined ? {} : { structureApi: 选项.recordApi }),
    ...(选项.onSessionChange === undefined ? {} : { onSessionChange: 选项.onSessionChange }),
    ...(选项.glossary === undefined ? {} : { glossary: 选项.glossary }),
  })
  if (选项.session !== undefined) {
    设语音模式(路径, 选项.session.mode)
    设语音会话(路径, 选项.session)
  }
  return env
}

describe("[FR-022][FR-021][FR-025] 逐轮校对有界并发（I7）", () => {
  test("[FR-022][FR-021][FR-025] 逐轮校对有界并发：同时在途 >1 且 ≤ 上限，乱序回包按索引写回、单轮失败隔离、逐轮进度提交", async () => {
    const 段们 = 造交替段(["甲一", "乙二", "甲三", "乙四", "甲五"])
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建并发可控校对接口()
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    await 等到(() => 校对.requests.length >= 轮次校对并发上限, 3000)
    await 冲刷微任务()
    expect(校对.requests.map((r) => r.text)).toEqual(["甲一", "乙二", "甲三"])
    expect(校对.requests).toHaveLength(轮次校对并发上限)
    expect(校对.maxActive()).toBeGreaterThan(1)
    expect(校对.maxActive()).toBeLessThanOrEqual(轮次校对并发上限)
    expect(校对.active()).toBe(轮次校对并发上限)
    const 初始会话 = 取语音会话(路径)!
    expect(初始会话.rawStatus).toBe("proofreading")
    expect(初始会话.turns.map((t) => t.proofreadStatus)).toEqual([
      "checking",
      "checking",
      "checking",
      "checking",
      "checking",
    ])

    // 乱序：先完成第 3 轮（请求索引 2），应回写 t3 并继续派发 t4。
    校对.resolve(2, { kind: "ok", text: "甲三校", corrected: true })
    await 等到(() => 校对.requests.length >= 4, 3000)
    await 冲刷微任务()
    expect(校对.requests[3]?.text).toBe("乙四")
    expect(校对.active()).toBeLessThanOrEqual(轮次校对并发上限)
    const 进度1 = env.controller.session()!
    expect(进度1.turns.map((t) => [t.id, t.text, t.correctedText, t.proofreadStatus])).toEqual([
      ["t1", "甲一", undefined, "checking"],
      ["t2", "乙二", undefined, "checking"],
      ["t3", "甲三", "甲三校", "done"],
      ["t4", "乙四", undefined, "checking"],
      ["t5", "甲五", undefined, "checking"],
    ])

    // 第 2 轮失败不拖垮其他轮，并继续派发 t5。
    校对.resolve(1, { kind: "failed" })
    await 等到(() => 校对.requests.length >= 5, 3000)
    await 冲刷微任务()
    expect(校对.requests[4]?.text).toBe("甲五")
    expect(校对.active()).toBeLessThanOrEqual(轮次校对并发上限)
    const 进度2 = env.controller.session()!
    expect(进度2.turns[1]?.proofreadStatus).toBe("failed")
    expect(Object.hasOwn(进度2.turns[1]!, "correctedText")).toBe(false)

    校对.resolve(4, { kind: "ok", text: "甲五校", corrected: true })
    校对.resolve(3, { kind: "ok", text: "乙四校", corrected: true })
    校对.resolve(0, { kind: "ok", text: "甲一校", corrected: true })
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready", 3000)

    expect(校对.requests).toHaveLength(5)
    expect(校对.maxActive()).toBe(轮次校对并发上限)
    expect(校对.active()).toBe(0)
    const 会话 = 取语音会话(路径)!
    expect(
      会话.turns.map((t) => ({
        id: t.id,
        speakerId: t.speakerId,
        startMs: t.startMs,
        endMs: t.endMs,
        text: t.text,
      })),
    ).toEqual(
      初始会话.turns.map((t) => ({
        id: t.id,
        speakerId: t.speakerId,
        startMs: t.startMs,
        endMs: t.endMs,
        text: t.text,
      })),
    )
    expect(会话.turns.map((t) => [t.id, t.correctedText, t.proofreadStatus])).toEqual([
      ["t1", "甲一校", "done"],
      ["t2", undefined, "failed"],
      ["t3", "甲三校", "done"],
      ["t4", "乙四校", "done"],
      ["t5", "甲五校", "done"],
    ])
    const 校对阶段们 = env.会话回调.filter((s) => s?.rawStatus === "proofreading")
    expect(
      校对阶段们.some(
        (s) => s?.turns[2]?.proofreadStatus === "done" && s?.turns[0]?.proofreadStatus === "checking",
      ),
    ).toBe(true)
    expect(env.toast).toEqual([])
  })

  test("[FR-021][FR-022][FR-025] 在途校对遇清空/取消/生命周期：停止派发新轮、忽略迟到回包、无写入/无重试", async () => {
    const 动作们 = ["clear", "cancelRecording", "cancelForLifecycle", "dispose", "userEditedText"] as const
    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const 段们 = 造交替段(["甲一", "乙二", "甲三", "乙四", "甲五"])
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
      const 校对 = 建并发可控校对接口()
      const env = 建环境({
        mode: "dialogue",
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("实时文本")
      await 自然收尾(env)
      await 等到(() => 校对.requests.length >= 轮次校对并发上限, 3000)
      expect(校对.requests).toHaveLength(轮次校对并发上限)
      expect(env.会话回调.length, 动作).toBeGreaterThan(0)

      if (动作 === "clear") env.controller.clear()
      else if (动作 === "cancelRecording") env.controller.cancelRecording()
      else if (动作 === "cancelForLifecycle") env.controller.cancelForLifecycle()
      else if (动作 === "dispose") env.controller.dispose()
      else env.controller.userEditedText("用户改写")
      const 动作后回调数 = env.会话回调.length

      // 解散全部在途请求：过期任务必须忽略结果且不再派发 t4/t5。
      for (let 索引 = 0; 索引 < 轮次校对并发上限; 索引++) {
        校对.resolve(索引, { kind: "ok", text: `不应落地${索引}`, corrected: true })
      }
      await 冲刷微任务()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(校对.requests, 动作).toHaveLength(轮次校对并发上限)
      expect(校对.active(), 动作).toBe(0)
      expect(env.会话回调.length, 动作).toBe(动作后回调数)
      const 会话 = env.controller.session()
      if (动作 === "clear" || 动作 === "cancelRecording") {
        expect(会话, 动作).toBe(undefined)
      } else {
        expect(会话?.rawStatus, 动作).toBe("failed")
        expect(会话?.turns.every((t) => t.proofreadStatus === "idle"), 动作).toBe(true)
        expect(会话?.turns.every((t) => !Object.hasOwn(t, "correctedText")), 动作).toBe(true)
      }
    }
  })
})

describe("[FR-011][FR-012][FR-014][FR-016][FR-017][FR-018][FR-019][FR-025][FR-027][FR-028] 审讯整理层与后端串联（T015）", () => {
  test("[FR-011][FR-014][FR-016][FR-017][FR-019][FR-027] 手动角色映射确认后调用 record：请求形状正确、处理中保留原始层、ok 落地清理错误", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({
      recordApi: 记录.api,
      session: 造审讯整理会话(),
      onSessionChange: () => {},
    })

    const 结果 = env.controller.applyRoleMapping(审讯角色映射)
    expect(结果.ok).toBe(true)
    expect(记录.requests).toHaveLength(1)
    const 请求 = 记录.requests[0]
    expect(请求).toEqual({
      mode: "interrogation",
      speakers: [
        { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
        { id: "s2", label: "侦查员乙", role: "investigator", roleLabel: "侦查员乙" },
        { id: "s3", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
      ],
      turns: [
        { id: "t1", speakerId: "s1", startMs: 0, endMs: 2000, text: "甲校对" },
        { id: "t2", speakerId: "s2", startMs: 2000, endMs: 4000, text: "乙校对" },
        { id: "t3", speakerId: "s3", startMs: 4000, endMs: 6000, text: "丙原话" },
      ],
      providerID: "provider-a",
      modelID: "model-a",
    })
    expect("glossary" in 请求).toBe(false)

    const 初始 = 造审讯整理会话()
    const 处理中 = env.controller.session()!
    expect(处理中.recordStatus).toBe("processing")
    expect(处理中.record).toBe(undefined)
    expect(处理中.recordError).toBe(undefined)
    expect(处理中.rawStatus).toBe("ready")
    expect(处理中.roleMappingConfirmed).toBe(true)
    expect(处理中.segments).toEqual(初始.segments)
    expect(处理中.turns).toEqual(初始.turns)
    expect(处理中.silences).toEqual(初始.silences)
    expect(处理中.speakers.map((说话人) => [说话人.id, 说话人.role, 说话人.roleLabel])).toEqual([
      ["s1", "investigator", "侦查员甲"],
      ["s2", "investigator", "侦查员乙"],
      ["s3", "suspect", "犯罪嫌疑人"],
    ])

    记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    const 完成 = env.controller.session()!
    expect(完成.recordStatus).toBe("ready")
    expect(完成.record).toEqual(整理块们)
    expect(完成.recordError).toBe(undefined)
    expect(完成.rawStatus).toBe("ready")
    expect(完成.segments).toEqual(处理中.segments)
    expect(完成.turns).toEqual(处理中.turns)
    expect(完成.silences).toEqual(处理中.silences)
    expect(完成.speakers).toEqual(处理中.speakers)
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-012][FR-016][FR-019][FR-025][FR-027] partial 保留有效块与 fallback 块且原始层可访问", async () => {
    const 记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 部分整理块们 })
    const 初始 = 造审讯整理会话()
    const env = 建整理环境({ recordApi: 记录.api, session: 初始 })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    await 冲刷微任务()

    const 会话 = env.controller.session()!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.record).toEqual(部分整理块们)
    expect(会话.recordError).toBe(undefined)
    expect(会话.rawStatus).toBe("ready")
    expect(会话.turns).toEqual(初始.turns)
    expect(会话.silences).toEqual(初始.silences)
    expect(会话.segments).toEqual(初始.segments)
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-012][FR-019][FR-025] failed 状态/客户端 failed/超时抛错：标 failed 与提示、保留原始层、不自动重试", async () => {
    const 情形们: Array<{
      名称: string
      结果: RecordOutcome
      抛错?: boolean
      期望块?: readonly VoiceRecordBlock[]
    }> = [
      {
        名称: "status=failed 且带 fallback 块",
        结果: {
          kind: "ok",
          status: "failed",
          blocks: [{ kind: "fallback", sourceTurnIds: ["t1"], reasons: ["校验失败"] }],
        },
        期望块: [{ kind: "fallback", sourceTurnIds: ["t1"], reasons: ["校验失败"] }],
      },
      { 名称: "kind=failed", 结果: { kind: "failed" } },
      { 名称: "超时抛错", 结果: { kind: "failed" }, 抛错: true },
    ]
    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const 初始 = 造审讯整理会话()
      const env = 建整理环境({ recordApi: 记录.api, session: 初始 })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok, 情形.名称).toBe(true)
      if (情形.抛错) 记录.reject(0, new Error("record timeout"))
      else 记录.resolve(0, 情形.结果)
      await 冲刷微任务()

      const 会话 = env.controller.session()!
      expect(会话.recordStatus, 情形.名称).toBe("failed")
      expect((会话.recordError ?? "").trim() !== "", 情形.名称).toBe(true)
      if (情形.期望块 === undefined) expect(会话.record, 情形.名称).toBe(undefined)
      else expect(会话.record, 情形.名称).toEqual(情形.期望块)
      expect(会话.rawStatus, 情形.名称).toBe("ready")
      expect(会话.turns, 情形.名称).toEqual(初始.turns)
      expect(会话.silences, 情形.名称).toEqual(初始.silences)
      expect(会话.segments, 情形.名称).toEqual(初始.segments)
      expect(
        会话.speakers.every((说话人) => 说话人.role !== undefined && 说话人.roleLabel !== undefined),
        情形.名称,
      ).toBe(true)

      await 冲刷微任务()
      expect(记录.requests.length, 情形.名称).toBe(1)
    }
  })

  test("[FR-012][FR-019][FR-025] 全部块被拒（status=failed 带 fallback 块）：保留 fallback 块/原因/来源、recordStatus failed、原始层保留、禁止插入整理稿、不重试", async () => {
    const 记录 = 建可控记录接口()
    const 初始 = 造审讯整理会话()
    const env = 建整理环境({ recordApi: 记录.api, session: 初始 })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    const 回退块们: readonly VoiceRecordBlock[] = [
      { kind: "fallback", sourceTurnIds: ["t1", "t2"], reasons: ["数字被改写", "否定词被删除"] },
      { kind: "fallback", sourceTurnIds: ["t3"], reasons: ["引入来源中不存在的事实"] },
    ]
    记录.resolve(0, { kind: "ok", status: "failed", blocks: 回退块们 })
    await 冲刷微任务()

    const 会话 = env.controller.session()!
    expect(会话.recordStatus).toBe("failed")
    expect((会话.recordError ?? "").trim() !== "").toBe(true)
    expect(会话.record).toEqual(回退块们)
    expect(会话.rawStatus).toBe("ready")
    expect(会话.turns).toEqual(初始.turns)
    expect(会话.silences).toEqual(初始.silences)
    expect(会话.segments).toEqual(初始.segments)
    expect(会话.speakers.every((说话人) => 说话人.role !== undefined)).toBe(true)
    expect(会话.record?.every((块) => 块.kind === "fallback")).toBe(true)

    // 失败态整理稿不可插入（raw 仍可插入），且无副作用。
    expect(env.controller.insertLayer("record")).toEqual({
      ok: false,
      reason: "整理稿尚未就绪或为空",
    })
    expect(env.inserted).toEqual([])
    expect(env.controller.session()).toEqual(会话)

    // 不自动重试。
    await 冲刷微任务()
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-011][FR-012][FR-014][FR-025] 未映射/未就绪/无模型均不调用 record（双人对话显式整理见 T020）", async () => {
    // 未映射（即使显式 generateRecord 也拒绝）
    const 记录1 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env1 = 建整理环境({ recordApi: 记录1.api, session: 造审讯整理会话() })
    await 冲刷微任务()
    expect(记录1.requests).toEqual([])
    const 拒1 = env1.controller.generateRecord()
    expect(拒1.ok).toBe(false)
    expect((拒1.reason ?? "").includes("角色映射")).toBe(true)
    await 冲刷微任务()
    expect(记录1.requests).toEqual([])
    expect(取语音会话(路径)?.recordStatus).toBe(undefined)

    // 未就绪（separating）
    清空全部语音草稿()
    const 记录3 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env3 = 建整理环境({
      recordApi: 记录3.api,
      session: 造审讯整理会话({ rawStatus: "separating" }),
    })
    expect(env3.controller.applyRoleMapping(审讯角色映射).ok).toBe(false)
    expect(env3.controller.generateRecord().ok).toBe(false)
    await 冲刷微任务()
    expect(记录3.requests).toEqual([])

    // 无模型
    清空全部语音草稿()
    const 记录4 = 建可控记录接口()
    const 初始4 = 造审讯整理会话()
    const env4 = 建整理环境({ recordApi: 记录4.api, session: 初始4, hasModel: false })
    expect(env4.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    await 冲刷微任务()
    expect(记录4.requests).toEqual([])
    const 会话4 = env4.controller.session()!
    expect(会话4.recordStatus).toBe("failed")
    expect((会话4.recordError ?? "").trim() !== "").toBe(true)
    expect(会话4.record).toBe(undefined)
    expect(会话4.rawStatus).toBe("ready")
    expect(会话4.turns).toEqual(初始4.turns)
    expect(会话4.silences).toEqual(初始4.silences)
  })

  test("[FR-016][FR-018][FR-025][FR-028] editTurn 更新校对文本：未映射阶段不凭空写 recordStatus，已有整理稿则清空为 idle，非法输入拒绝", async () => {
    const 记录 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })

    expect(env.controller.editTurn("不存在", "改").ok).toBe(false)
    expect(env.controller.editTurn("t2", "   ").ok).toBe(false)
    expect(env.controller.editTurn("t2", "乙人工改").ok).toBe(true)
    const 编辑后 = env.controller.session()!
    expect(编辑后.turns.find((轮次) => 轮次.id === "t2")?.correctedText).toBe("乙人工改")
    expect(编辑后.turns.find((轮次) => 轮次.id === "t2")?.proofreadStatus).toBe("done")
    expect(编辑后.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲校对")
    expect(编辑后.recordStatus).toBe(undefined)

    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(记录.requests[0]?.turns.find((轮次) => 轮次.id === "t2")?.text).toBe("乙人工改")
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("ready")

    expect(env.controller.editTurn("t1", "甲人工改").ok).toBe(true)
    const 过期 = env.controller.session()!
    expect(过期.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲人工改")
    expect(过期.turns.find((轮次) => 轮次.id === "t2")?.correctedText).toBe("乙人工改")
    expect(过期.recordStatus).toBe("idle")
    expect(过期.record).toBe(undefined)
    expect(过期.recordError).toBe(undefined)
    expect(过期.roleMappingConfirmed).toBe(true)
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-014][FR-021][FR-025] 原始轮次编辑/合并/拆分使整理稿过期（idle、清 record/recordError）并丢弃迟到回包", async () => {
    const 动作们: Array<{
      名称: string
      执行: (controller: ReturnType<typeof 建整理环境>["controller"]) => void
      验证: (会话: VoiceSessionDraft) => void
    }> = [
      {
        名称: "editTurn",
        执行: (controller) => {
          expect(controller.editTurn("t2", "乙改").ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.turns.find((轮次) => 轮次.id === "t2")?.correctedText).toBe("乙改")
        },
      },
      {
        名称: "mergeSpeakers",
        执行: (controller) => {
          expect(controller.mergeSpeakers("s2", "s1").ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.turns).toHaveLength(2)
          expect(会话.roleMappingConfirmed).toBe(true)
        },
      },
      {
        名称: "splitSpeaker",
        执行: (controller) => {
          expect(controller.splitSpeaker("t2", { label: "记录员" }).ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.speakers.some((说话人) => 说话人.label === "记录员")).toBe(true)
          expect(会话.roleMappingConfirmed).toBe(false)
        },
      },
    ]

    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok, 动作.名称).toBe(true)
      expect(env.controller.session()?.recordStatus, 动作.名称).toBe("processing")

      动作.执行(env.controller)
      const 过期 = env.controller.session()!
      expect(过期.recordStatus, 动作.名称).toBe("idle")
      expect(过期.record, 动作.名称).toBe(undefined)
      expect(过期.recordError, 动作.名称).toBe(undefined)
      动作.验证(过期)

      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      const 之后 = env.controller.session()!
      expect(之后, 动作.名称).toEqual(过期)
      expect(之后.record, 动作.名称).toBe(undefined)
      expect(之后.recordStatus, 动作.名称).toBe("idle")
    }
  })

  test("[FR-014][FR-021][FR-025] 角色重映射重新生成整理稿：旧在途回包丢弃，新请求带最新映射", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(记录.requests).toHaveLength(1)
    expect(env.controller.session()?.recordStatus).toBe("processing")

    const 新映射: 角色映射输入 = {
      s1: { role: "suspect", roleLabel: "犯罪嫌疑人甲" },
      s2: { role: "investigator", roleLabel: "侦查员乙" },
      s3: { role: "investigator", roleLabel: "侦查员丙" },
    }
    expect(env.controller.applyRoleMapping(新映射).ok).toBe(true)
    expect(记录.requests).toHaveLength(2)
    expect(记录.requests[1]?.speakers.map((说话人) => [说话人.id, 说话人.label, 说话人.role])).toEqual([
      ["s1", "犯罪嫌疑人甲", "suspect"],
      ["s2", "侦查员乙", "investigator"],
      ["s3", "侦查员丙", "investigator"],
    ])
    expect(env.controller.session()?.recordStatus).toBe("processing")

    记录.resolve(0, {
      kind: "ok",
      status: "ok",
      blocks: [{ kind: "note", sourceTurnIds: ["t1"], text: "旧整理稿" }],
    })
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("processing")
    expect(env.controller.session()?.record).toBe(undefined)

    记录.resolve(1, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    const 完成 = env.controller.session()!
    expect(完成.recordStatus).toBe("ready")
    expect(完成.record).toEqual(整理块们)
    expect(完成.speakers[0]?.roleLabel).toBe("犯罪嫌疑人甲")
    expect(记录.requests).toHaveLength(2)
  })

  test("[FR-010][FR-011][FR-028] 整理处理中/完成后改名保留整理稿并保留最新说话人标签", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(env.controller.session()?.recordStatus).toBe("processing")

    expect(env.controller.renameSpeaker("s1", "张警官").ok).toBe(true)
    expect(env.controller.session()?.recordStatus).toBe("processing")
    expect(env.controller.session()?.speakers[0]?.label).toBe("张警官")
    expect(env.controller.session()?.speakers[0]?.roleLabel).toBe("张警官")

    记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    const 完成 = env.controller.session()!
    expect(完成.recordStatus).toBe("ready")
    expect(完成.record).toEqual(整理块们)
    expect(完成.speakers[0]?.label).toBe("张警官")
    expect(完成.speakers[0]?.roleLabel).toBe("张警官")

    expect(env.controller.renameSpeaker("s2", "李警官").ok).toBe(true)
    const 改名后 = env.controller.session()!
    expect(改名后.recordStatus).toBe("ready")
    expect(改名后.record).toEqual(整理块们)
    expect(改名后.speakers[1]?.label).toBe("李警官")
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-021][FR-025] 整理在途时清空/生命周期/用户编辑/新录音：迟到回包丢弃且不覆盖新状态", async () => {
    // 清空
    {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话(), onSessionChange: () => {} })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      env.controller.clear()
      expect(env.controller.session()).toBe(undefined)
      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      expect(env.controller.session()).toBe(undefined)
      expect(取语音会话(路径)).toBe(undefined)
    }

    // 生命周期：收口 failed 提示，原始层保留，迟到回包丢弃
    {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const 初始 = 造审讯整理会话()
      const env = 建整理环境({ recordApi: 记录.api, session: 初始, onSessionChange: () => {} })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      env.controller.cancelForLifecycle()
      const 收口 = env.controller.session()!
      expect(收口.rawStatus).toBe("ready")
      expect(收口.turns).toEqual(初始.turns)
      expect(收口.silences).toEqual(初始.silences)
      expect(收口.recordStatus).toBe("failed")
      expect(收口.recordError).toBe(会话取消提示)
      expect(收口.record).toBe(undefined)
      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      expect(env.controller.session()).toEqual(收口)
    }

    // 用户编辑文本框：收口 failed 提示，原始层保留，迟到回包丢弃
    {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const 初始 = 造审讯整理会话()
      const env = 建整理环境({ recordApi: 记录.api, session: 初始, onSessionChange: () => {} })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      env.controller.userEditedText("人工修改文本框")
      const 收口 = env.controller.session()!
      expect(收口.rawStatus).toBe("ready")
      expect(收口.turns).toEqual(初始.turns)
      expect(收口.recordStatus).toBe("failed")
      expect(收口.recordError).toBe(会话编辑取消提示)
      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      expect(env.controller.session()).toEqual(收口)
      expect(取语音草稿(路径)?.text).toBe("人工修改文本框")
    }

    // 新录音：存在未插入会话时拒绝开始，不打断在途整理、不丢会话与文本；迟到回包仍落地
    {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话(), onSessionChange: () => {} })
      设语音草稿文本(路径, "实时转写")
      expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      const 处理中 = env.controller.session()!
      expect(env.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
      expect(env.controller.session()).toEqual(处理中)
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      expect(env.controller.session()?.recordStatus).toBe("ready")
      expect(env.controller.session()?.record).toEqual(整理块们)
    }
  })

  test("[FR-012][FR-025][FR-028] generateRecord 重试：失败/编辑后显式重新生成，带最新文本且无自动无限重试", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    记录.resolve(0, { kind: "failed" })
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("failed")
    expect(记录.requests).toHaveLength(1)
    await 冲刷微任务()
    expect(记录.requests).toHaveLength(1)

    const 重试 = env.controller.generateRecord()
    expect(重试.ok).toBe(true)
    expect(env.controller.session()?.recordStatus).toBe("processing")
    expect(记录.requests).toHaveLength(2)
    记录.resolve(1, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("ready")
    expect(env.controller.session()?.record).toEqual(整理块们)

    expect(env.controller.editTurn("t2", "乙新改").ok).toBe(true)
    expect(env.controller.session()?.recordStatus).toBe("idle")
    expect(env.controller.generateRecord().ok).toBe(true)
    expect(记录.requests).toHaveLength(3)
    expect(记录.requests[2]?.turns.find((轮次) => 轮次.id === "t2")?.text).toBe("乙新改")
    记录.resolve(2, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("ready")
  })

  test("[FR-018][FR-019][FR-025][FR-027] 沉默/空白轮次不成整理请求：过滤空白轮次并保留沉默缺口；全空白不调用 record 只标失败提示", async () => {
    const 记录 = 建可控记录接口()
    const 含空白 = 造审讯整理会话({
      turns: [
        ...造审讯整理会话().turns,
        {
          id: "t4",
          speakerId: "s1",
          startMs: 16000,
          endMs: 18000,
          text: "   ",
          correctedText: "   ",
          proofreadStatus: "done",
        },
      ],
    })
    const env = 建整理环境({ recordApi: 记录.api, session: 含空白 })
    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(记录.requests[0]?.turns.map((轮次) => 轮次.id)).toEqual(["t1", "t2", "t3"])
    expect(env.controller.session()?.silences).toEqual(含空白.silences)

    清空全部语音草稿()
    const 记录2 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env2 = 建整理环境({
      recordApi: 记录2.api,
      session: 造审讯整理会话({
        turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "  " }],
      }),
    })
    expect(env2.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    await 冲刷微任务()
    expect(记录2.requests).toEqual([])
    const 会话2 = env2.controller.session()!
    expect(会话2.recordStatus).toBe("failed")
    expect((会话2.recordError ?? "").trim() !== "").toBe(true)
    expect(会话2.record).toBe(undefined)
    expect(会话2.rawStatus).toBe("ready")
    expect(会话2.rawError).toBe(undefined)
  })
})

describe("[FR-014] 自定义角色语义与必填角色校验", () => {
  test("[FR-014] 自定义角色名+显式语义映射成功：会话与 record 请求 role/roleLabel 正确且满足侦查员/嫌疑人要求", async () => {
    const 记录 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话() })
    const 自定义映射: 角色映射输入 = {
      s1: { role: "investigator", roleLabel: "张警官" },
      s2: { role: "suspect", roleLabel: "王某" },
      s3: { role: "other", roleLabel: "记录员" },
    }
    const 结果 = env.controller.applyRoleMapping(自定义映射)
    expect(结果.ok).toBe(true)
    expect(env.controller.session()?.speakers.map((人) => [人.id, 人.role, 人.roleLabel])).toEqual([
      ["s1", "investigator", "张警官"],
      ["s2", "suspect", "王某"],
      ["s3", "other", "记录员"],
    ])
    expect(记录.requests).toHaveLength(1)
    const 请求 = 记录.requests[0]!
    expect(请求.speakers.map((人) => [人.id, 人.label, 人.role, 人.roleLabel])).toEqual([
      ["s1", "张警官", "investigator", "张警官"],
      ["s2", "王某", "suspect", "王某"],
      ["s3", "记录员", "other", "记录员"],
    ])
    // 模拟后端 /record 的 Q/A 角色闸门（voice-structure.ts）：来源轮次须含 investigator 与 suspect。
    const 角色集 = new Set(请求.speakers.map((人) => 人.role))
    expect(角色集.has("investigator")).toBe(true)
    expect(角色集.has("suspect")).toBe(true)
    await 冲刷微任务()
    expect(env.controller.session()?.recordStatus).toBe("ready")
  })

  test("[FR-014] 全 other / 缺嫌疑人 / 缺侦查员的映射被拒绝：不调用 record、不写会话", async () => {
    const 情形们: Array<{ 名称: string; 映射: 角色映射输入 }> = [
      {
        名称: "全部为 other",
        映射: {
          s1: { role: "other", roleLabel: "甲" },
          s2: { role: "other", roleLabel: "乙" },
          s3: { role: "other", roleLabel: "丙" },
        },
      },
      {
        名称: "缺少犯罪嫌疑人",
        映射: {
          s1: { role: "investigator", roleLabel: "侦查员甲" },
          s2: { role: "investigator", roleLabel: "侦查员乙" },
          s3: { role: "other", roleLabel: "记录员" },
        },
      },
      {
        名称: "缺少侦查员",
        映射: {
          s1: { role: "suspect", roleLabel: "犯罪嫌疑人甲" },
          s2: { role: "suspect", roleLabel: "犯罪嫌疑人乙" },
          s3: { role: "other", roleLabel: "记录员" },
        },
      },
    ]
    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 记录 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
      const 初始 = 造审讯整理会话()
      const env = 建整理环境({ recordApi: 记录.api, session: 初始 })
      const 结果 = env.controller.applyRoleMapping(情形.映射)
      expect(结果.ok, 情形.名称).toBe(false)
      expect((结果.reason ?? "").includes("侦查员"), 情形.名称).toBe(true)
      expect((结果.reason ?? "").includes("犯罪嫌疑人"), 情形.名称).toBe(true)
      await 冲刷微任务()
      expect(记录.requests, 情形.名称).toEqual([])
      const 当前 = env.controller.session()!
      expect(当前.speakers, 情形.名称).toEqual(初始.speakers)
      expect(当前.roleMappingConfirmed, 情形.名称).toBe(undefined)
      expect(当前.recordStatus, 情形.名称).toBe(undefined)
      expect(env.controller.generateRecord().ok, 情形.名称).toBe(false)
      expect(记录.requests, 情形.名称).toEqual([])
    }
  })
})

function 造混合轮次会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return {
    mode: "interrogation",
    segments: [
      { id: "seg1", startMs: 0, endMs: 2000, text: "甲一" },
      { id: "seg2", startMs: 2000, endMs: 4000, text: "甲二" },
      { id: "seg3", startMs: 14000, endMs: 16000, text: "乙一" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
      { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲一甲二",
        correctedText: "甲一甲二校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 14000,
        endMs: 16000,
        text: "乙一",
        correctedText: "乙一校对",
        proofreadStatus: "done",
        confidence: "high",
      },
    ],
    silences: [{ startMs: 4000, endMs: 14000 }],
    rawStatus: "ready",
    roleMappingConfirmed: true,
    recordStatus: "ready",
    record: [{ kind: "qa", sourceTurnIds: ["t1", "t2"], question: "问", answer: "答" }],
    ...覆盖,
  }
}

describe("[FR-014][FR-012] 混合轮次按段边界拆分说话人", () => {
  test("[FR-014][FR-012] splitSpeaker by fromMs：同说话人混合轮次在段边界拆成两轮次，无丢段、不影响轮次保留校对、整理稿过期", () => {
    const 初始 = 造混合轮次会话()
    const env = 建整理环境({ session: 初始 })
    const 结果 = env.controller.splitSpeaker("t1", { fromMs: 2000, label: "记录员" })
    expect(结果.ok).toBe(true)
    const 拆分后 = env.controller.session()!
    expect(拆分后.segments).toEqual(初始.segments)
    expect(拆分后.speakers.map((人) => [人.id, 人.label, 人.role])).toEqual([
      ["s1", "说话人1", "investigator"],
      ["s2", "说话人2", "suspect"],
      ["s3", "记录员", undefined],
    ])
    expect(
      拆分后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text]),
    ).toEqual([
      ["s1", 0, 2000, "甲一"],
      ["s3", 2000, 4000, "甲二"],
      ["s2", 14000, 16000, "乙一"],
    ])
    expect(拆分后.turns[0]?.correctedText).toBe(undefined)
    expect(拆分后.turns[1]?.correctedText).toBe(undefined)
    expect(拆分后.turns[2]?.correctedText).toBe("乙一校对")
    expect(拆分后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(拆分后.roleMappingConfirmed).toBe(false)
    expect(拆分后.recordStatus).toBe("idle")
    expect(拆分后.record).toBe(undefined)
    expect(env.recordCalls).toEqual([])
  })

  test("[FR-014] splitSpeaker by segmentIds 移到已有说话人：保留原说话人角色、重建轮次/沉默且不增说话人", () => {
    const env = 建整理环境({ session: 造混合轮次会话() })
    const 结果 = env.controller.splitSpeaker("t1", {
      segmentIds: ["seg2"],
      targetSpeakerId: "s2",
    })
    expect(结果.ok).toBe(true)
    const 拆分后 = env.controller.session()!
    expect(拆分后.speakers.map((人) => 人.id)).toEqual(["s1", "s2"])
    expect(
      拆分后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text]),
    ).toEqual([
      ["s1", 0, 2000, "甲一"],
      ["s2", 2000, 4000, "甲二"],
      ["s2", 14000, 16000, "乙一"],
    ])
    expect(拆分后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(拆分后.roleMappingConfirmed).toBe(true)
    expect(拆分后.recordStatus).toBe("idle")
    expect(拆分后.record).toBe(undefined)
  })

  test("[FR-014] splitSpeaker 非法分段拆分被拒绝且会话不变", () => {
    const 初始 = 造混合轮次会话()
    const env = 建整理环境({ session: 初始 })
    const 非法们: Array<[string, Parameters<typeof env.controller.splitSpeaker>[1]]> = [
      ["空 segmentIds", { segmentIds: [] }],
      ["重复 segmentIds", { segmentIds: ["seg2", "seg2"] }],
      ["跨轮次 segmentIds", { segmentIds: ["seg3"] }],
      ["全部段 segmentIds", { segmentIds: ["seg1", "seg2"] }],
      ["起始位置 fromMs", { fromMs: 0 }],
      ["越界 fromMs", { fromMs: 2001 }],
      ["非法 fromMs", { fromMs: Number.NaN }],
      ["选项冲突", { fromMs: 2000, segmentIds: ["seg2"] }],
    ]
    for (const [名称, 选项] of 非法们) {
      const 结果 = env.controller.splitSpeaker("t1", 选项)
      expect(结果.ok, 名称).toBe(false)
      expect((结果.reason ?? "").trim() !== "", 名称).toBe(true)
      expect(env.controller.session(), 名称).toEqual(初始)
      expect(env.recordCalls, 名称).toEqual([])
    }
  })
})

function 造可编辑整理会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return 造审讯整理会话({
    speakers: [
      { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
      { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "high" },
      { id: "s3", label: "说话人3", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
    ],
    roleMappingConfirmed: true,
    recordStatus: "ready",
    record: [...整理块们, { kind: "fallback", sourceTurnIds: ["t2"], reasons: ["原拒绝原因"] }],
    ...覆盖,
  })
}

describe("[FR-023][FR-018][FR-016][FR-020] 整理层编辑与手动备注", () => {
  test("[FR-023] editRecordBlock 编辑 qa 问/答/确认说明、note/dialogue 文本：保留 kind/sourceTurnIds、recordStatus 仍 ready、不调用 record", () => {
    const 记录 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env = 建整理环境({ recordApi: 记录.api, session: 造可编辑整理会话() })
    const 初始 = env.controller.session()!
    const 原确认 = 初始.record?.[0]?.confirmations

    expect(
      env.controller.editRecordBlock(0, {
        question: "新问题？",
        answer: "新回答。",
        confirmations: [" 确认一 ", "", "确认二"],
      }).ok,
    ).toBe(true)
    let 会话 = env.controller.session()!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.recordError).toBe(undefined)
    expect(会话.record?.[0]).toEqual({
      kind: "qa",
      sourceTurnIds: ["t1", "t3"],
      question: "新问题？",
      answer: "新回答。",
      confirmations: ["确认一", "确认二"],
    })
    expect(初始.record?.[0]?.question).toBe("你叫什么？")
    expect(原确认).toEqual(["侦查员复述后嫌疑人确认"])

    expect(env.controller.editRecordBlock(0, { question: "只改问题？" }).ok).toBe(true)
    会话 = env.controller.session()!
    expect(会话.record?.[0]).toMatchObject({
      question: "只改问题？",
      answer: "新回答。",
      confirmations: ["确认一", "确认二"],
      sourceTurnIds: ["t1", "t3"],
    })

    expect(env.controller.editRecordBlock(1, { text: "新备注文本" }).ok).toBe(true)
    会话 = env.controller.session()!
    expect(会话.record?.[1]).toEqual({
      kind: "note",
      sourceTurnIds: ["t2"],
      text: "新备注文本",
    })
    expect(会话.recordStatus).toBe("ready")
    expect(记录.requests).toEqual([])

    // 空必填文本/回退块/非法索引均拒绝且会话不变。
    const 快照 = env.controller.session()
    const 非法们: Array<[string, () => { readonly ok: boolean; readonly reason?: string }]> = [
      ["qa 空问题", () => env.controller.editRecordBlock(0, { question: "  " })],
      ["qa 空回答", () => env.controller.editRecordBlock(0, { answer: "" })],
      ["note 空文本", () => env.controller.editRecordBlock(1, { text: "   " })],
      ["fallback 块", () => env.controller.editRecordBlock(2, { text: "不能改" })],
      ["负索引", () => env.controller.editRecordBlock(-1, { text: "x" })],
      ["越界索引", () => env.controller.editRecordBlock(99, { text: "x" })],
      ["非整数索引", () => env.controller.editRecordBlock(1.5, { text: "x" })],
    ]
    for (const [名称, 调用] of 非法们) {
      const 结果 = 调用()
      expect(结果.ok, 名称).toBe(false)
      expect((结果.reason ?? "").trim() !== "", 名称).toBe(true)
      expect(env.controller.session(), 名称).toEqual(快照)
    }
    expect(env.controller.session()?.recordStatus).toBe("ready")
    expect(env.controller.session()?.record?.[2]?.reasons).toEqual(["原拒绝原因"])
    expect(记录.requests).toEqual([])

    // 未就绪（processing）拒绝编辑。
    清空全部语音草稿()
    const 未就绪 = 建整理环境({
      session: 造可编辑整理会话({ recordStatus: "processing", record: undefined }),
    })
    expect(未就绪.controller.editRecordBlock(0, { question: "x" }).ok).toBe(false)
    expect(未就绪.controller.addRecordNote("x").ok).toBe(false)

    // dialogue 块文本可编辑。
    清空全部语音草稿()
    const 记录2 = 建自动记录接口({ kind: "ok", status: "ok", blocks: [] })
    const 对话环境 = 建整理环境({
      recordApi: 记录2.api,
      session: {
        mode: "dialogue",
        segments: [{ id: "seg-1", startMs: 0, endMs: 2000, text: "甲" }],
        speakers: [{ id: "s1", label: "说话人1" }],
        turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 2000, text: "甲" }],
        silences: [],
        rawStatus: "ready",
        recordStatus: "ready",
        record: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "原对话纪要" }],
      },
    })
    expect(对话环境.controller.editRecordBlock(0, { text: "新对话纪要" }).ok).toBe(true)
    expect(对话环境.controller.session()?.record?.[0]).toEqual({
      kind: "dialogue",
      sourceTurnIds: ["t1"],
      text: "新对话纪要",
    })
    expect(对话环境.controller.editRecordBlock(0, { text: " " }).ok).toBe(false)
    expect(记录2.requests).toEqual([])
  })

  test("[FR-018][FR-016][FR-020] addRecordNote 手动添加备注：sourceTurnIds 缺省 []、非法输入拒绝、不调用 record，插入整理稿包含最新编辑与备注", () => {
    const 记录 = 建自动记录接口({ kind: "ok", status: "ok", blocks: 整理块们 })
    const env = 建整理环境({ recordApi: 记录.api, session: 造可编辑整理会话({ record: 整理块们 }) })
    设语音草稿文本(路径, "实时转写")
    expect(env.controller.editRecordBlock(0, { question: "编辑后问？", answer: "编辑后答。" }).ok).toBe(true)
    expect(env.controller.addRecordNote("补充说明：嫌疑人沉默十分钟").ok).toBe(true)
    expect(env.controller.addRecordNote("带来源备注", ["t2", "t2"]).ok).toBe(true)
    const 会话 = env.controller.session()!
    expect(会话.record?.map((块) => 块.kind)).toEqual(["qa", "note", "note", "note"])
    expect(会话.record?.[2]).toEqual({
      kind: "note",
      sourceTurnIds: [],
      text: "补充说明：嫌疑人沉默十分钟",
    })
    expect(会话.record?.[3]).toEqual({ kind: "note", sourceTurnIds: ["t2"], text: "带来源备注" })
    expect(会话.recordStatus).toBe("ready")
    expect(记录.requests).toEqual([])

    const 快照 = env.controller.session()
    const 非法们: Array<[string, () => { readonly ok: boolean; readonly reason?: string }]> = [
      ["空文本", () => env.controller.addRecordNote("   ")],
      ["非法来源", () => env.controller.addRecordNote("x", ["t99"])],
      ["空来源 id", () => env.controller.addRecordNote("x", [""])],
    ]
    for (const [名称, 调用] of 非法们) {
      const 结果 = 调用()
      expect(结果.ok, 名称).toBe(false)
      expect((结果.reason ?? "").trim() !== "", 名称).toBe(true)
      expect(env.controller.session(), 名称).toEqual(快照)
    }

    const 插入 = env.controller.insertLayer("record")
    expect(插入).toEqual({ ok: true })
    expect(记录.requests).toEqual([])
    expect(env.inserted).toHaveLength(1)
    const 文本 = env.inserted[0]!
    expect(文本).toContain("问：编辑后问？")
    expect(文本).toContain("答：编辑后答。")
    expect(文本).toContain("确认说明：\n- 侦查员复述后嫌疑人确认")
    expect(文本).toContain("备注：侦查员提示如实回答")
    expect(文本).toContain("备注：补充说明：嫌疑人沉默十分钟")
    expect(文本).toContain("备注：带来源备注")
    expect(文本.includes("你叫什么？")).toBe(false)
  })

  test("[FR-023][FR-018][FR-021] 整理层编辑/备注作废会话令牌；迟到 commitSession 被丢弃；原文编辑仍使整理稿过期", async () => {
    const env = 建环境({ mode: "interrogation" })
    开始录音(env)
    env.voice.final("原始文本")
    await 自然收尾(env)
    const 令牌 = env.controller.beginSessionTask()
    expect(令牌).toBeTruthy()
    const 记录就绪 = 造可编辑整理会话({ mode: "interrogation" })
    expect(env.controller.commitSession(令牌!, 记录就绪)).toBe(true)
    expect(env.controller.isSessionTaskCurrent(令牌)).toBe(true)

    expect(env.controller.editRecordBlock(0, { question: "手工改问？" }).ok).toBe(true)
    const 编辑后 = env.controller.session()!
    expect(编辑后.record?.[0]?.question).toBe("手工改问？")
    expect(编辑后.recordStatus).toBe("ready")
    expect(env.controller.isSessionTaskCurrent(令牌)).toBe(false)
    expect(env.controller.commitSession(令牌!, { ...编辑后, rawError: "旧令牌覆盖" })).toBe(false)
    expect(取语音会话(路径)).toEqual(编辑后)

    const 令牌2 = env.controller.beginSessionTask()
    expect(令牌2).toBeTruthy()
    expect(env.controller.addRecordNote("手工备注").ok).toBe(true)
    const 备注后 = env.controller.session()!
    expect(备注后.record?.at(-1)).toEqual({ kind: "note", sourceTurnIds: [], text: "手工备注" })
    expect(env.controller.isSessionTaskCurrent(令牌2)).toBe(false)
    expect(env.controller.commitSession(令牌2!, { ...备注后, rawError: "旧令牌覆盖2" })).toBe(false)
    expect(取语音会话(路径)).toEqual(备注后)

    expect(env.controller.editTurn("t1", "人工校对后的甲").ok).toBe(true)
    const 原文编辑后 = env.controller.session()!
    expect(原文编辑后.recordStatus).toBe("idle")
    expect(原文编辑后.record).toBe(undefined)
    expect(env.recordCalls).toEqual([])
    expect(env.toast).toEqual([])
  })
})

describe("[FR-016][FR-020][FR-021][FR-028] 按层插入（T016）", () => {
  function 造带角色审讯会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
    return 造审讯整理会话({
      speakers: [
        { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
        { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "high" },
        { id: "s3", label: "说话人3", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
      ],
      roleMappingConfirmed: true,
      ...覆盖,
    })
  }

  const 原始转写文本 = [
    "[00:00–00:02] 侦查员甲：甲校对",
    "[00:02–00:04] 侦查员乙：乙校对",
    "[00:04–00:06] 犯罪嫌疑人：丙原话",
  ].join("\n")

  test("[FR-020][FR-028] insertLayer(raw)：按轮次顺序/时间/最新显示名/校对文本生成，不含沉默，成功后清草稿会话段落并归位 dictation", () => {
    const 初始 = 造带角色审讯会话({ recordStatus: "ready", record: 整理块们 })
    const env = 建整理环境({ session: 初始 })
    设语音草稿文本(路径, "实时转写")
    设语音段落状态(路径, { status: "done" })
    expect(env.controller.renameSpeaker("s1", "张警官").ok).toBe(true)

    const 结果 = env.controller.insertLayer("raw")
    expect(结果).toEqual({ ok: true })

    const 期望 = 原始转写文本.replace("侦查员甲", "张警官")
    expect(env.inserted).toEqual([期望])
    expect(期望.includes("张警官")).toBe(true)
    expect(期望.includes("侦查员甲")).toBe(false)
    expect(期望.includes("沉默")).toBe(false)
    expect(期望.includes("00:06–00:16")).toBe(false)
    expect(期望.includes("乙校对")).toBe(true)
    expect(期望.includes("丙原话")).toBe(true)

    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(env.controller.session()).toBe(undefined)
    expect(env.toast).toEqual([])
  })

  test("[FR-020][FR-027][FR-028] insertLayer(record)：qa/确认/备注/dialogue/fallback 原因与来源原文格式化，不伪造问答、跳过失效来源", () => {
    const 块们: readonly VoiceRecordBlock[] = [
      {
        kind: "qa",
        sourceTurnIds: ["t1", "t3"],
        question: "你叫什么？",
        answer: "我叫张三。",
        confirmations: ["已确认"],
      },
      { kind: "note", sourceTurnIds: ["t2"], text: "提醒如实回答" },
      { kind: "dialogue", sourceTurnIds: ["t1"], text: "对话纪要正文" },
      {
        kind: "fallback",
        sourceTurnIds: ["t2", "t3", "t99"],
        reasons: ["关键事实未保留", "缺少确认"],
      },
    ]
    const env = 建整理环境({
      session: 造带角色审讯会话({ recordStatus: "ready", record: 块们 }),
    })
    设语音草稿文本(路径, "实时转写")

    const 结果 = env.controller.insertLayer("record")
    expect(结果).toEqual({ ok: true })

    const 期望 = [
      "问：你叫什么？",
      "答：我叫张三。",
      "确认说明：",
      "- 已确认",
      "",
      "备注：提醒如实回答",
      "",
      "对话纪要正文",
      "",
      "【该整理块未通过校验，已回退原始转写】",
      "原因：关键事实未保留；缺少确认",
      "来源原始转写：",
      "[00:02–00:04] 侦查员乙：乙校对",
      "[00:04–00:06] 犯罪嫌疑人：丙原话",
    ].join("\n")
    expect(env.inserted).toEqual([期望])
    expect(期望.includes("t99")).toBe(false)
    expect(期望.includes("沉默")).toBe(false)
    expect(期望.includes("00:06–00:16")).toBe(false)
    // fallback 不伪造问/答。
    const fallback段 = 期望.slice(期望.indexOf("【该整理块未通过校验"))
    expect(fallback段.includes("问：")).toBe(false)
    expect(fallback段.includes("答：")).toBe(false)

    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(env.toast).toEqual([])
  })

  test("[FR-020][FR-021] insertLayer 未就绪/空内容/单人口述拒绝：无 applyInsert、无 toast、会话与草稿不变", () => {
    const 情形们: Array<{
      名称: string
      层: "raw" | "record"
      会话?: VoiceSessionDraft
      模式?: VoiceMode
    }> = [
      { 名称: "无会话", 层: "raw", 模式: "interrogation" },
      { 名称: "无会话 record", 层: "record", 模式: "interrogation" },
      { 名称: "分离中 raw", 层: "raw", 会话: 造带角色审讯会话({ rawStatus: "separating" }) },
      { 名称: "分离中 record", 层: "record", 会话: 造带角色审讯会话({ rawStatus: "separating" }) },
      {
        名称: "分离失败 raw",
        层: "raw",
        会话: 造审讯整理会话({
          rawStatus: "failed",
          rawError: "说话人分离不可用",
          speakers: [],
          turns: [],
        }),
      },
      {
        名称: "原始层全空白",
        层: "raw",
        会话: 造带角色审讯会话({
          turns: [{ id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "  ", correctedText: "  " }],
        }),
      },
      {
        名称: "整理处理中",
        层: "record",
        会话: 造带角色审讯会话({ recordStatus: "processing", record: undefined }),
      },
      {
        名称: "整理失败",
        层: "record",
        会话: 造带角色审讯会话({ recordStatus: "failed", recordError: "整理未完成", record: undefined }),
      },
      {
        名称: "整理过期",
        层: "record",
        会话: 造带角色审讯会话({ recordStatus: "idle", record: undefined }),
      },
      {
        名称: "整理无记录",
        层: "record",
        会话: 造带角色审讯会话({ recordStatus: "ready", record: undefined }),
      },
      {
        名称: "整理空记录",
        层: "record",
        会话: 造带角色审讯会话({ recordStatus: "ready", record: [] }),
      },
      { 名称: "单人口述会话", 层: "raw", 会话: 造审讯整理会话({ mode: "dictation" }) },
    ]

    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const env = 建整理环境(
        情形.会话 === undefined
          ? (情形.模式 === undefined ? {} : { mode: 情形.模式 })
          : { session: 情形.会话 },
      )
      if (情形.会话 === undefined) 设语音模式(路径, 情形.模式 ?? "interrogation")
      设语音草稿文本(路径, "保留草稿")
      const 前会话 = 取语音会话(路径)
      const 前草稿 = 取语音草稿(路径)

      const 结果 = env.controller.insertLayer(情形.层)
      expect(结果.ok, 情形.名称).toBe(false)
      expect((结果.reason ?? "").trim() !== "", 情形.名称).toBe(true)
      expect(env.inserted, 情形.名称).toEqual([])
      expect(env.toast, 情形.名称).toEqual([])
      expect(取语音会话(路径), 情形.名称).toEqual(前会话)
      expect(取语音草稿(路径), 情形.名称).toEqual(前草稿)
      expect(取语音模式(路径), 情形.名称).toBe(前会话?.mode ?? 情形.模式 ?? "interrogation")
    }
  })

  test("[FR-020][FR-021] 整理在途时按层插入成功：清理会话/草稿，迟到整理回包不重建会话", async () => {
    const 记录 = 建可控记录接口()
    const env = 建整理环境({ recordApi: 记录.api, session: 造带角色审讯会话() })
    设语音草稿文本(路径, "实时转写")

    expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(env.controller.session()?.recordStatus).toBe("processing")
    expect(记录.requests).toHaveLength(1)

    expect(env.controller.insertLayer("raw")).toEqual({ ok: true })
    expect(env.inserted).toEqual([原始转写文本])
    expect(env.controller.session()).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")

    记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    expect(env.controller.session()).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(env.inserted).toEqual([原始转写文本])
    expect(env.toast).toEqual([])
  })

  test("[FR-020][FR-021] 整理在途时按层插入失败（返回 false/抛错）：保留草稿并 toast，处理中收口 failed，迟到回包不覆盖", async () => {
    const 失败方式们: Array<{ 名称: string; applyInsert: () => boolean }> = [
      { 名称: "返回 false", applyInsert: () => false },
      {
        名称: "抛错",
        applyInsert: () => {
          throw new Error("insert boom")
        },
      },
    ]
    for (const 方式 of 失败方式们) {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const env = 建环境({
        mode: "interrogation",
        currentModel: () => 整理测试模型,
        structureApi: 记录.api,
        applyInsert: 方式.applyInsert,
      })
      const 初始 = 造带角色审讯会话()
      设语音模式(路径, "interrogation")
      设语音会话(路径, 初始)
      设语音草稿文本(路径, "实时转写")

      expect(env.controller.applyRoleMapping(审讯角色映射).ok, 方式.名称).toBe(true)
      expect(env.controller.session()?.recordStatus, 方式.名称).toBe("processing")

      const 结果 = env.controller.insertLayer("raw")
      expect(结果.ok, 方式.名称).toBe(false)
      expect((结果.reason ?? "").trim() !== "", 方式.名称).toBe(true)
      expect(env.inserted, 方式.名称).toEqual([原始转写文本])
      expect(env.toast, 方式.名称).toEqual(["voice.error.insertFailed"])

      const 失败后 = env.controller.session()!
      expect(失败后.recordStatus, 方式.名称).toBe("failed")
      expect(失败后.recordError, 方式.名称).toBe(会话取消提示)
      expect(失败后.record, 方式.名称).toBe(undefined)
      expect(失败后.rawStatus, 方式.名称).toBe("ready")
      expect(失败后.turns, 方式.名称).toEqual(初始.turns)
      expect(失败后.speakers, 方式.名称).toEqual(初始.speakers)
      expect(取语音草稿(路径)?.text, 方式.名称).toBe("实时转写")
      expect(取语音模式(路径), 方式.名称).toBe("interrogation")

      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      const 迟到后 = env.controller.session()!
      expect(迟到后.recordStatus, 方式.名称).toBe("failed")
      expect(迟到后.record, 方式.名称).toBe(undefined)
      expect(迟到后.turns, 方式.名称).toEqual(初始.turns)
      expect(env.inserted, 方式.名称).toEqual([原始转写文本])
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T017 · 长时 / 生命周期 / 隐私与降级集成                                      */
/* -------------------------------------------------------------------------- */

describe("[FR-028] 显式专名词表 glossary 透传（I1 后续）", () => {
  const 词表 = ["张三", "湖州市公安局"] as const

  test("[FR-028] 单人口述短文本与长文本：proofread（全文/分段）与 paragraph 请求携带 glossary", async () => {
    // 短文本：全文一次校对 + 段落排版
    const 短校对 = 建记录校对接口({ kind: "ok", text: "校对稿", corrected: true })
    const 短段落 = 建假段落接口()
    const 短 = 建环境({
      glossary: 词表,
      proofreadApi: 短校对.api,
      currentModel: () => 测试模型,
      structureApi: 短段落.api,
    })
    开始录音(短)
    短.voice.final("原识别")
    await 自然收尾(短)
    await 等到(() => 短段落.requests.length === 1, 3000)
    expect(短校对.requests).toHaveLength(1)
    expect(短校对.requests[0]?.glossary).toEqual(词表)
    expect(短段落.requests[0]?.glossary).toEqual(词表)
    短段落.resolve(0, { kind: "ok", status: "unchanged", text: "校对稿" })
    await 冲刷微任务()
    expect(短.controller.paragraphState()?.status).toBe("skipped")

    // 长文本：分段校对（多次 proofread）+ 段落排版
    清空全部语音草稿()
    const 长校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const 长段落 = 建假段落接口()
    const 长 = 建环境({
      glossary: 词表,
      proofreadApi: 长校对.api,
      currentModel: () => 测试模型,
      structureApi: 长段落.api,
    })
    开始录音(长)
    长.voice.final("甲".repeat(601))
    await 自然收尾(长)
    await 等到(() => 长段落.requests.length === 1, 3000)
    expect(长校对.requests.length).toBeGreaterThanOrEqual(2)
    for (const 请求 of 长校对.requests) expect(请求.glossary).toEqual(词表)
    expect(长段落.requests[0]?.glossary).toEqual(词表)
    长段落.resolve(0, { kind: "ok", status: "unchanged", text: "甲".repeat(601) })
    await 冲刷微任务()
  })

  test("[FR-028] 多模式逐轮校对与整理请求携带 glossary", async () => {
    const 段们 = 造交替段(["甲话", "乙话"])
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `校${text}`, corrected: true }))
    const 记录请求们: RecordRequest[] = []
    const structureApi: StructureApi = {
      async paragraph() {
        return { kind: "failed" }
      },
      async record(input) {
        记录请求们.push(input)
        return { kind: "ok", status: "ok", blocks: 对话整理块们 }
      },
    }
    const env = 建环境({
      mode: "dialogue",
      glossary: 词表,
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      structureApi,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时")
    await 自然收尾(env)
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready", 3000)

    expect(校对.requests).toHaveLength(2)
    for (const 请求 of 校对.requests) expect(请求.glossary).toEqual(词表)
    expect(env.controller.generateRecord().ok).toBe(true)
    await 冲刷微任务()
    expect(记录请求们).toHaveLength(1)
    expect(记录请求们[0]?.glossary).toEqual(词表)
  })

  test("[FR-028] glossary 缺省或空数组时不发送 glossary 键（proofread/paragraph/record 不变）", async () => {
    for (const 词表输入 of [undefined, [] as readonly string[]] as const) {
      清空全部语音草稿()
      const 校对请求们: ProofreadRequest[] = []
      const 段落请求们: ParagraphRequest[] = []
      const 口述 = 建环境({
        ...(词表输入 === undefined ? {} : { glossary: 词表输入 }),
        proofreadApi: {
          async proofread(input) {
            校对请求们.push(input)
            return { kind: "ok", text: input.text, corrected: false }
          },
        },
        currentModel: () => 测试模型,
        structureApi: {
          async paragraph(input) {
            段落请求们.push(input)
            return { kind: "failed" }
          },
          async record() {
            return { kind: "failed" }
          },
        },
      })
      开始录音(口述)
      口述.voice.final("原识别")
      await 自然收尾(口述)
      await 等到(() => 段落请求们.length === 1, 3000)
      expect(校对请求们).toHaveLength(1)
      expect("glossary" in 校对请求们[0]!).toBe(false)
      expect("glossary" in 段落请求们[0]!).toBe(false)

      清空全部语音草稿()
      const 段们 = 造交替段(["甲话", "乙话"])
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
      const 多校对请求们: ProofreadRequest[] = []
      const 记录请求们: RecordRequest[] = []
      const 多 = 建环境({
        mode: "dialogue",
        ...(词表输入 === undefined ? {} : { glossary: 词表输入 }),
        diarizationApi: 分离.api,
        proofreadApi: {
          async proofread(input) {
            多校对请求们.push(input)
            return { kind: "ok", text: input.text, corrected: false }
          },
        },
        currentModel: () => 测试模型,
        structureApi: {
          async paragraph() {
            return { kind: "failed" }
          },
          async record(input) {
            记录请求们.push(input)
            return { kind: "ok", status: "ok", blocks: 对话整理块们 }
          },
        },
        onSessionChange: () => {},
      })
      开始录音(多)
      多.voice.final("实时")
      await 自然收尾(多)
      await 等到(() => 取语音会话(路径)?.rawStatus === "ready", 3000)
      expect(多校对请求们).toHaveLength(2)
      for (const 请求 of 多校对请求们) expect("glossary" in 请求).toBe(false)
      expect(多.controller.generateRecord().ok).toBe(true)
      await 冲刷微任务()
      expect(记录请求们).toHaveLength(1)
      expect("glossary" in 记录请求们[0]!).toBe(false)
    }
  })
})

describe("[FR-021][FR-022][FR-024][FR-025][FR-026][FR-029] T017 长时/生命周期/隐私与降级集成", () => {
  test("[FR-022][FR-026] 2 小时连续录音段级夹具（1440×5s）：一次分离、逐轮校对、无整场重跑/音频/无界增长，数组线性有界", async () => {
    const 两小时毫秒 = 2 * 60 * 60 * 1000
    const 段数 = 1440
    const 每段毫秒 = 两小时毫秒 / 段数
    const 维数 = 192
    const 特征甲 = Array.from({ length: 维数 }, (_, 索引) => (索引 === 0 ? 1 : 0))
    const 特征乙 = Array.from({ length: 维数 }, (_, 索引) => (索引 === 1 ? 1 : 0))
    const 段们: VoiceSegmentRecord[] = Array.from({ length: 段数 }, (_, 索引) => ({
      id: `seg-${String(索引 + 1).padStart(4, "0")}`,
      startMs: 索引 * 每段毫秒,
      endMs: (索引 + 1) * 每段毫秒,
      text: `第${String(索引 + 1).padStart(3, "0")}段语音`,
      embedding: 索引 % 2 === 0 ? 特征甲 : 特征乙,
    }))
    const 整场文本 = 段们.map((段) => 段.text).join("")
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 自动校对 = 建自动校对接口((text) => ({ kind: "ok", text: `校${text}`, corrected: true }))
    let 在途 = 0
    let 最大在途 = 0
    const 校对 = {
      requests: 自动校对.requests,
      api: {
        async proofread(input: ProofreadRequest): Promise<ProofreadOutcome> {
          在途++
          最大在途 = Math.max(最大在途, 在途)
          try {
            return await 自动校对.api.proofread(input)
          } finally {
            在途--
          }
        },
      } satisfies ProofreadApi,
    }
    const 段落 = 建假段落接口()
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
      onSessionChange: () => {},
    })
    开始录音(env)
    const 会话id = env.controller.sessionId()
    expect(typeof 会话id).toBe("string")

    // 模拟 2 小时内持续到达的段级 final：只追加文本，不以音频/整场重跑形式处理。
    for (const 段 of 段们) env.voice.final(段.text)
    expect(取语音草稿(路径)?.text).toBe(整场文本)
    expect(分离.calls).toEqual([])
    expect(校对.requests).toEqual([])
    expect(段落.requests).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(env.controller.session()).toBe(undefined)
    expect(env.inserted).toEqual([])

    await 自然收尾(env)
    await 等到(() => 取语音会话(路径)?.rawStatus === "ready", 15000)

    expect(分离.calls).toEqual([会话id!])
    expect(校对.requests).toHaveLength(段数)
    expect(最大在途).toBeGreaterThan(1)
    expect(最大在途).toBeLessThanOrEqual(轮次校对并发上限)
    expect(在途).toBe(0)
    expect(段落.requests).toEqual([])
    expect(段落.recordRequests).toEqual([])
    const 会话 = 取语音会话(路径)!
    expect(会话.mode).toBe("dialogue")
    expect(会话.rawStatus).toBe("ready")
    expect(会话.segments).toHaveLength(段数)
    expect(会话.segments.at(-1)?.endMs).toBe(两小时毫秒)
    expect(会话.turns).toHaveLength(段数)
    expect(会话.turns.at(-1)?.endMs).toBe(两小时毫秒)
    expect(会话.speakers.map((人) => 人.label)).toEqual(["说话人1", "说话人2"])
    expect(会话.silences.length).toBe(0)
    expect(会话.turns.every((轮) => 轮.proofreadStatus === "done")).toBe(true)
    expect(会话.turns.every((轮) => (轮.correctedText ?? "").startsWith("校"))).toBe(true)

    // 逐轮校对：每次只送单轮文本，绝不把整场文本作为一次请求重跑。
    const 单轮最长 = Math.max(...会话.turns.map((轮) => 轮.text.length))
    for (const 请求 of 校对.requests) {
      const 键 = Object.keys(请求).sort()
      expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
      expect(请求.text.length).toBeLessThanOrEqual(单轮最长)
      expect(请求.text).not.toBe(整场文本)
    }
    expect(校对.requests.map((请求) => 请求.text)).toEqual(会话.turns.map((轮) => 轮.text))

    // 实时文本保留；无音频载体；会话结构随段数线性有界（不出现二次增长或大块二进制）。
    expect(取语音草稿(路径)?.text).toBe(整场文本)
    expect(env.inserted).toEqual([])
    expect(扫描音频痕迹(会话)).toEqual([])
    expect(扫描音频痕迹(取语音草稿(路径))).toEqual([])
    expect(JSON.stringify(会话).length).toBeLessThan(JSON.stringify(段们).length * 3)
  })

  test("[FR-024][FR-025] 超过聚类上限（3001 段 > 3000）：真实聚类确定性降级 too_many_segments，不伪造说话人/轮次", async () => {
    const 段们: VoiceSegmentRecord[] = Array.from({ length: 3001 }, (_, 索引) => ({
      id: `seg-${索引}`,
      startMs: 索引,
      endMs: 索引 + 1,
      text: `第${索引}段`,
      embedding: [1, 0, 0, 0],
    }))
    const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
    const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
    const 段落 = 建假段落接口()
    const env = 建环境({
      mode: "interrogation",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("保留实时文本")
    await 自然收尾(env)

    const 会话 = 取语音会话(路径)!
    expect(会话.rawStatus).toBe("failed")
    expect(会话.rawError ?? "").toContain("有效语音段过多")
    expect(会话.speakers).toEqual([])
    expect(会话.turns).toEqual([])
    expect(会话.silences).toEqual([])
    expect(会话.segments).toHaveLength(3001)
    expect(校对.requests).toEqual([])
    expect(段落.requests).toEqual([])
    expect(段落.recordRequests).toEqual([])
    expect(取语音草稿(路径)?.text).toBe("保留实时文本")
    expect(env.toast).toEqual([])
    expect(env.会话回调.at(-1)?.rawStatus).toBe("failed")
    expect(env.会话回调.at(-1)?.speakers).toEqual([])
    expect(env.会话回调.at(-1)?.turns).toEqual([])
  })

  test("[FR-021][FR-025] 清空全部/按路径清空作废在途分离、段落与整理任务，不写回过期路径或新状态", async () => {
    // 1) 按路径清空只作废该路径在途分离，另一路径正常完成（不串写）。
    const 路径A = "docs/t017-a.md"
    const 路径B = "docs/t017-b.md"
    const 分离A = 建可控分离接口()
    const 分离B = 建可控分离接口()
    const 校对A = 建自动校对接口(() => ({ kind: "ok", text: "A 校", corrected: true }))
    const 校对B = 建自动校对接口((text) => ({ kind: "ok", text: `B 校 ${text}`, corrected: true }))
    const 环境A = 建环境({
      mode: "dialogue",
      path: 路径A,
      diarizationApi: 分离A.api,
      proofreadApi: 校对A.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    const 环境B = 建环境({
      mode: "dialogue",
      path: 路径B,
      diarizationApi: 分离B.api,
      proofreadApi: 校对B.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(环境A)
    环境A.voice.final("A 文")
    await 自然收尾(环境A)
    开始录音(环境B)
    环境B.voice.final("B 文")
    await 自然收尾(环境B)
    expect(取语音会话(路径A)?.rawStatus).toBe("separating")
    expect(取语音会话(路径B)?.rawStatus).toBe("separating")
    清空语音草稿(路径A)
    分离A.resolve(0, { kind: "ok", sessionId: 分离A.calls[0], segments: 造审讯段() })
    分离B.resolve(0, { kind: "ok", sessionId: 分离B.calls[0], segments: 造交替段(["乙一", "乙二"]) })
    await 等到(() => 取语音会话(路径B)?.rawStatus === "ready")
    expect(取语音会话(路径A)).toBe(undefined)
    expect(取语音草稿(路径A)).toBe(undefined)
    expect(校对A.requests).toEqual([])
    expect(校对B.requests.map((请求) => 请求.text)).toEqual(["乙一", "乙二"])
    expect(取语音会话(路径B)?.turns.map((轮) => 轮.text)).toEqual(["乙一", "乙二"])

    // 2) 清空全部作废在途段落回包，不回写段落状态/文本。
    清空全部语音草稿()
    const 段落 = 建假段落接口()
    const 校对段落 = 建记录校对接口({ kind: "ok", text: "校对稿", corrected: true })
    const 口述 = 建环境({
      proofreadApi: 校对段落.api,
      currentModel: () => 测试模型,
      structureApi: 段落.api,
    })
    开始录音(口述)
    口述.voice.final("原识别")
    await 自然收尾(口述)
    await 等到(() => 段落.requests.length === 1)
    expect(取语音段落状态(路径)).toEqual({ status: "processing" })
    清空全部语音草稿()
    段落.resolve(0, { kind: "ok", status: "formatted", text: "校对\n稿" })
    await 冲刷微任务()
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音段落状态(路径)).toBe(undefined)
    expect(口述.inserted).toEqual([])

    // 3) 清空全部作废在途整理回包，不重建会话/草稿。
    清空全部语音草稿()
    const 记录 = 建可控记录接口()
    const 整理 = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话(), onSessionChange: () => {} })
    expect(整理.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
    expect(记录.requests).toHaveLength(1)
    清空全部语音草稿()
    记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
    await 冲刷微任务()
    expect(整理.controller.session()).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
  })

  test("[FR-026][FR-022] 口述与多模式完整流程（含整理/插入）不写 localStorage/sessionStorage/IndexedDB/项目文件，无额外网络/音频上传", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话存储 = 挂存储探针(sessionStorage)
    const idb = 挂IndexedDB探针()
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("注入替身流程不应发起额外网络请求")
    }) as unknown as typeof fetch

    try {
      // 单人口述：校对 → 段落 → 用户插入。
      const 段落 = 建假段落接口()
      const 校对 = 建记录校对接口({ kind: "ok", text: "口述校对", corrected: true })
      const 口述 = 建环境({
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        structureApi: 段落.api,
      })
      开始录音(口述)
      口述.voice.final("口述原文")
      await 自然收尾(口述)
      await 等到(() => 段落.requests.length === 1)
      段落.resolve(0, { kind: "ok", status: "formatted", text: "口述\n校对" })
      await 冲刷微任务()
      expect(取语音草稿(路径)?.text).toBe("口述\n校对")
      expect(口述.inserted).toEqual([])
      expect(口述.controller.insert()).toBe(true)
      expect(口述.inserted).toEqual(["口述\n校对"])
      expect(取语音草稿(路径)).toBe(undefined)

      // 多模式审讯：分离 → 逐轮校对 → 角色映射 → 整理 → 插入整理稿。
      清空全部语音草稿()
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 造审讯段() }))
      const 多校对 = 建自动校对接口((text) => ({ kind: "ok", text: `校${text}`, corrected: true }))
      const 记录 = 建可控记录接口()
      const 多 = 建环境({
        mode: "interrogation",
        diarizationApi: 分离.api,
        proofreadApi: 多校对.api,
        currentModel: () => 测试模型,
        structureApi: 记录.api,
        onSessionChange: () => {},
      })
      开始录音(多)
      多.voice.final("审讯实时文本")
      await 自然收尾(多)
      await 等到(() => 取语音会话(路径)?.rawStatus === "ready")
      expect(分离.calls).toHaveLength(1)
      expect(多.inserted).toEqual([])
      expect(多.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      expect(记录.requests).toHaveLength(1)
      记录.resolve(0, { kind: "ok", status: "ok", blocks: 整理块们 })
      await 冲刷微任务()
      expect(取语音会话(路径)?.recordStatus).toBe("ready")
      expect(多.inserted).toEqual([])

      // 请求体只含文本/结构，不含音频或 embedding 上传。
      for (const 请求 of 多校对.requests) {
        const 键 = Object.keys(请求).sort()
        expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
        expect(扫描音频痕迹(请求)).toEqual([])
      }
      const 整理请求 = 记录.requests[0]
      expect(Object.keys(整理请求).sort()).toEqual(["mode", "modelID", "providerID", "speakers", "turns"])
      expect(JSON.stringify(整理请求)).not.toContain("embedding")
      expect(扫描音频痕迹(整理请求)).toEqual([])

      expect(多.controller.insertLayer("record")).toEqual({ ok: true })
      expect(多.inserted).toHaveLength(1)
      expect(多.inserted[0]).toContain("问：")
      expect(取语音会话(路径)).toBe(undefined)
      expect(取语音草稿(路径)).toBe(undefined)

      // 全流程无任何持久化/额外网络（分段/整理 API 均为注入替身）。
      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(会话存储.删.mock.calls).toEqual([])
      expect(会话存储.清.mock.calls).toEqual([])
      expect(idb.调用).toEqual([])
      expect(fetchCalls).toBe(0)
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检，避免假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话存储.写.mock.calls.length).toBe(1)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针自检
      ;(globalThis.indexedDB as unknown as { open: (name: string) => unknown }).open("probe")
      expect(idb.调用).toEqual(["open:probe"])
      await globalThis.fetch("/probe").catch(() => {})
      expect(fetchCalls).toBe(1)
    } finally {
      idb.还原()
      本地.还原()
      会话存储.还原()
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })

  test("[FR-024][FR-025][FR-029] 降级矩阵：分离/聚类/校对/整理/口述失败均保留可用结果、提示明确、不伪造且不自动重试", async () => {
    // 1) 分离接口失败：保留实时文本、明确提示、不伪造、不调后续接口、不重试。
    {
      清空全部语音草稿()
      let 分离次数 = 0
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
      const 段落 = 建假段落接口()
      const env = 建环境({
        mode: "dialogue",
        diarizationApi: {
          async session() {
            分离次数++
            return { kind: "failed" as const }
          },
        },
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        structureApi: 段落.api,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("保留实时文本")
      await 自然收尾(env)
      const 会话 = 取语音会话(路径)!
      expect(会话.rawStatus).toBe("failed")
      expect(会话.rawError).toBe("说话人分离不可用，已保留原始转写")
      expect(会话.speakers).toEqual([])
      expect(会话.turns).toEqual([])
      expect(会话.silences).toEqual([])
      expect(取语音草稿(路径)?.text).toBe("保留实时文本")
      expect(校对.requests).toEqual([])
      expect(段落.requests).toEqual([])
      const 回调数 = env.会话回调.length
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(分离次数).toBe(1)
      expect(env.会话回调.length).toBe(回调数)
    }

    // 2) 聚类降级（缺特征）：保留段与原文，不伪造说话人/轮次，不校对、不重试。
    {
      清空全部语音草稿()
      const 段们: VoiceSegmentRecord[] = [
        { id: "seg-1", startMs: 0, endMs: 1000, text: "甲" },
        { id: "seg-2", startMs: 1000, endMs: 2000, text: "乙" },
      ]
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
      let 分离调用 = 0
      const 计数分离: DiarizationApi = {
        async session(id) {
          分离调用++
          return 分离.api.session(id)
        },
      }
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
      const env = 建环境({
        mode: "dialogue",
        diarizationApi: 计数分离,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("保留实时文本")
      await 自然收尾(env)
      const 会话 = 取语音会话(路径)!
      expect(会话.rawStatus).toBe("failed")
      expect(会话.rawError ?? "").toContain("缺少说话人特征")
      expect(会话.segments.map((段) => 段.id)).toEqual(["seg-1", "seg-2"])
      expect(会话.speakers).toEqual([])
      expect(会话.turns).toEqual([])
      expect(取语音草稿(路径)?.text).toBe("保留实时文本")
      expect(校对.requests).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(分离调用).toBe(1)
    }

    // 3) 校对失败：逐轮保留原文标 failed，rawStatus 仍 ready，不伪造文本、不调整理、不重试。
    {
      清空全部语音草稿()
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 造交替段(["失败一", "失败二"]) }))
      let 校对次数 = 0
      const 校对: ProofreadApi = {
        async proofread() {
          校对次数++
          return { kind: "failed" }
        },
      }
      const 记录 = 建假段落接口()
      const env = 建环境({
        mode: "dialogue",
        diarizationApi: 分离.api,
        proofreadApi: 校对,
        currentModel: () => 测试模型,
        structureApi: 记录.api,
        onSessionChange: () => {},
      })
      开始录音(env)
      env.voice.final("保留实时文本")
      await 自然收尾(env)
      const 会话 = 取语音会话(路径)!
      expect(会话.rawStatus).toBe("ready")
      expect(会话.turns.map((轮) => 轮.text)).toEqual(["失败一", "失败二"])
      expect(会话.turns.every((轮) => 轮.proofreadStatus === "failed")).toBe(true)
      expect(会话.turns.every((轮) => !Object.hasOwn(轮, "correctedText"))).toBe(true)
      expect(取语音草稿(路径)?.text).toBe("保留实时文本")
      expect(记录.requests).toEqual([])
      expect(记录.recordRequests).toEqual([])
      const 当时次数 = 校对次数
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(校对次数).toBe(当时次数)
    }

    // 4) 整理失败：原始层完整保留，整理标 failed 提示，不自动重试（显式 generateRecord 才再请求）。
    {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const env = 建整理环境({ recordApi: 记录.api, session: 造审讯整理会话(), onSessionChange: () => {} })
      expect(env.controller.applyRoleMapping(审讯角色映射).ok).toBe(true)
      const 映射后 = env.controller.session()!
      expect(记录.requests).toHaveLength(1)
      记录.resolve(0, { kind: "failed" })
      await 冲刷微任务()
      const 失败后 = env.controller.session()!
      expect(失败后.rawStatus).toBe("ready")
      expect(失败后.recordStatus).toBe("failed")
      expect(失败后.recordError).toBe("整理未完成，已保留原始转写")
      expect(失败后.record).toBe(undefined)
      expect(失败后.turns).toEqual(造审讯整理会话().turns)
      expect(失败后.speakers).toEqual(映射后.speakers)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(记录.requests).toHaveLength(1)
      expect(env.controller.generateRecord().ok).toBe(true)
      expect(记录.requests).toHaveLength(2)
      记录.resolve(1, { kind: "failed" })
      await 冲刷微任务()
      expect(env.controller.session()?.recordStatus).toBe("failed")
    }

    // 5) 单人口述校对失败：保持 030 行为，保留原文、不触发段落排版、不重试。
    {
      清空全部语音草稿()
      let 校对次数 = 0
      const 校对: ProofreadApi = {
        async proofread() {
          校对次数++
          return { kind: "failed" }
        },
      }
      const 段落 = 建假段落接口()
      const env = 建环境({
        proofreadApi: 校对,
        currentModel: () => 测试模型,
        structureApi: 段落.api,
      })
      开始录音(env)
      env.voice.final("口述原文")
      await 自然收尾(env)
      expect(取语音草稿(路径)).toEqual({ text: "口述原文", proofread: { status: "failed" } })
      expect(段落.requests).toEqual([])
      expect(取语音会话(路径)).toBe(undefined)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(校对次数).toBe(1)
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T019 · 双人对话原始层与说话人修正                                           */
/* -------------------------------------------------------------------------- */

function 造对话修正会话(): VoiceSessionDraft {
  return {
    mode: "dialogue",
    segments: [
      { id: "seg1", startMs: 0, endMs: 2000, text: "甲一" },
      { id: "seg2", startMs: 2000, endMs: 4000, text: "甲二" },
      { id: "seg3", startMs: 14000, endMs: 18000, text: "乙一" },
      { id: "seg4", startMs: 18000, endMs: 20000, text: "乙二" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "low" },
    ],
    turns: [
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲一甲二",
        correctedText: "甲一甲二校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s2",
        startMs: 14000,
        endMs: 20000,
        text: "乙一乙二",
        correctedText: "乙一乙二校对",
        proofreadStatus: "done",
        confidence: "low",
      },
    ],
    silences: [{ startMs: 4000, endMs: 14000 }],
    rawStatus: "ready",
  }
}

describe("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-024] T019 双人对话原始层与说话人修正", () => {
  test("[FR-009][FR-010][FR-012][FR-013][FR-014][FR-018][FR-024] 双人对话自然收尾：固定 2 人/轮次/时间/沉默/逐轮校对/低置信，默认只出原始层且不自动整理", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话存储 = 挂存储探针(sessionStorage)
    const idb = 挂IndexedDB探针()
    try {
      const 甲特征: readonly number[] = [1, 0, 0, 0]
      const 乙特征: readonly number[] = [0, 1, 0, 0]
      const 段们: VoiceSegmentRecord[] = [
        { id: "seg-1", startMs: 0, endMs: 1000, text: "甲一", embedding: 甲特征 },
        { id: "seg-2", startMs: 1000, endMs: 2000, text: "甲二", embedding: 甲特征 },
        { id: "seg-3", startMs: 2000, endMs: 3000, text: "乙一", embedding: 乙特征 },
        // 缺 embedding：真实聚类按时间最近归入 s2 并标低置信（FR-024 低置信路径）。
        { id: "seg-4", startMs: 15000, endMs: 16000, text: "乙二" },
      ]
      const 分离 = 建返回分离接口((id) => ({ kind: "ok", sessionId: id, segments: 段们 }))
      const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `校：${text}`, corrected: true }))
      const 结构 = 建假段落接口()
      const 预设们: number[] = []
      const env = 建环境({
        mode: "dialogue",
        configuredSpeakers: 4,
        cluster: (segments, preset) => {
          预设们.push(preset)
          return 聚类说话人(segments, preset)
        },
        diarizationApi: 分离.api,
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        structureApi: 结构.api,
        onSessionChange: () => {},
      })
      开始录音(env)
      const 会话id = env.controller.sessionId()
      expect(typeof 会话id).toBe("string")
      env.voice.final("对话实时文本")
      await 自然收尾(env)
      await 等到(() => 取语音会话(路径)?.rawStatus === "ready")

      const 会话 = 取语音会话(路径)!
      expect(会话.mode).toBe("dialogue")
      expect(会话.rawStatus).toBe("ready")
      expect(预设们).toEqual([2])
      expect(分离.calls).toEqual([会话id!])
      expect(会话.segments).toHaveLength(4)
      expect(会话.speakers).toEqual([
        { id: "s1", label: "说话人1", confidence: "high" },
        { id: "s2", label: "说话人2", confidence: "low" },
      ])
      expect(
        会话.speakers.every((人) => 人.role === undefined && 人.roleLabel === undefined),
      ).toBe(true)
      expect(会话.turns).toEqual([
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 2000,
          text: "甲一甲二",
          correctedText: "校：甲一甲二",
          proofreadStatus: "done",
          confidence: "high",
        },
        {
          id: "t2",
          speakerId: "s2",
          startMs: 2000,
          endMs: 3000,
          text: "乙一",
          correctedText: "校：乙一",
          proofreadStatus: "done",
          confidence: "high",
        },
        {
          id: "t3",
          speakerId: "s2",
          startMs: 15000,
          endMs: 16000,
          text: "乙二",
          correctedText: "校：乙二",
          proofreadStatus: "done",
          confidence: "low",
        },
      ])
      expect(会话.silences).toEqual([{ startMs: 3000, endMs: 15000 }])
      expect(校对.requests.map((请求) => 请求.text)).toEqual(["甲一甲二", "乙一", "乙二"])
      for (const 请求 of 校对.requests) {
        const 键 = Object.keys(请求).sort()
        expect(键.every((k) => ["contextAfter", "contextBefore", "modelID", "providerID", "text"].includes(k))).toBe(true)
      }
      expect(会话.recordStatus).toBe(undefined)
      expect(会话.record).toBe(undefined)
      expect(会话.recordError).toBe(undefined)
      expect(会话.roleMappingConfirmed).toBe(undefined)
      expect(取语音草稿(路径)?.text).toBe("对话实时文本")
      expect(取语音草稿(路径)?.proofread.status).toBe("idle")
      expect(取语音段落状态(路径)).toBe(undefined)
      expect(结构.requests).toEqual([])
      expect(结构.recordRequests).toEqual([])

      // 阶段回调不产生整理/角色映射；最后停在原始层 ready。
      expect(env.会话回调[0]).toEqual({
        mode: "dialogue",
        segments: [],
        speakers: [],
        turns: [],
        silences: [],
        rawStatus: "separating",
      })
      expect(env.会话回调.some((项) => 项?.rawStatus === "proofreading")).toBe(true)
      expect(env.会话回调.at(-1)?.rawStatus).toBe("ready")

      // 显式整理前不自动调用 /record；generateRecord 仅用户显式触发（T020）。
      const 快照 = 取语音会话(路径)!
      expect(结构.recordRequests).toEqual([])
      expect(快照.recordStatus).toBe(undefined)
      expect(快照.roleMappingConfirmed).toBe(undefined)
      const 整理结果 = env.controller.generateRecord()
      expect(整理结果.ok).toBe(true)
      expect(整理结果.session?.recordStatus).toBe("processing")
      expect(结构.recordRequests).toHaveLength(1)
      expect(结构.recordRequests[0]?.mode).toBe("dialogue")
      expect(结构.requests).toEqual([])
      expect(env.controller.applyRoleMapping({ s1: { role: "other", roleLabel: "甲" } }).ok).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(结构.recordRequests).toHaveLength(1)
      expect(取语音会话(路径)?.recordStatus).toBe("failed")
      expect(取语音会话(路径)?.rawStatus).toBe("ready")
      expect(取语音会话(路径)?.turns).toEqual(快照.turns)
      expect(取语音会话(路径)?.silences).toEqual(快照.silences)
      expect(取语音会话(路径)?.roleMappingConfirmed).toBe(undefined)

      // 无本地存储写入，且探针自检避免假绿。
      expect(本地.写.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(idb.调用).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话存储.写.mock.calls.length).toBe(1)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针自检
      ;(globalThis.indexedDB as unknown as { open: (name: string) => unknown }).open("probe")
      expect(idb.调用).toEqual(["open:probe"])
    } finally {
      idb.还原()
      本地.还原()
      会话存储.还原()
      localStorage.clear()
      sessionStorage.clear()
    }
  })

  test("[FR-009][FR-010][FR-014] 双人对话说话人修正：改名只同步标签不改文本/时间；合并重算轮次与沉默、保留低置信且不强制角色映射", async () => {
    const 预设 = 造对话修正会话()
    const env = 建环境({
      mode: "dialogue",
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    设语音会话(路径, 预设)

    const 改名 = env.controller.renameSpeaker("s1", " 医生 ")
    expect(改名.ok).toBe(true)
    const 改名后 = 取语音会话(路径)!
    expect(改名后.speakers).toEqual([
      { id: "s1", label: "医生", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "low" },
    ])
    expect(改名后.turns).toEqual(预设.turns)
    expect(改名后.silences).toEqual(预设.silences)
    expect(改名后.segments).toEqual(预设.segments)
    expect(改名后.roleMappingConfirmed).toBe(undefined)
    expect(改名后.recordStatus).toBe(undefined)
    expect(env.recordCalls).toEqual([])

    const 合并 = env.controller.mergeSpeakers("s2", "s1")
    expect(合并.ok).toBe(true)
    const 合并后 = 取语音会话(路径)!
    expect(合并后.mode).toBe("dialogue")
    expect(合并后.speakers).toEqual([{ id: "s1", label: "医生", confidence: "low" }])
    expect(
      合并后.speakers.every((人) => 人.role === undefined && 人.roleLabel === undefined),
    ).toBe(true)
    expect(合并后.turns).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲一甲二",
        correctedText: "甲一甲二校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s1",
        startMs: 14000,
        endMs: 20000,
        text: "乙一乙二",
        confidence: "low",
      },
    ])
    expect(合并后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(合并后.roleMappingConfirmed).toBe(undefined)
    expect(合并后.recordStatus).toBe(undefined)
    expect(合并后.record).toBe(undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(env.recordCalls).toEqual([])
  })

  test("[FR-009][FR-010][FR-014][FR-024] 双人对话拆分说话人：新建低置信说话人并重算轮次/沉默，低置信保留、不强制角色映射、不触发整理", async () => {
    const 预设 = 造对话修正会话()
    const env = 建环境({
      mode: "dialogue",
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    设语音会话(路径, 预设)

    const 结果 = env.controller.splitSpeaker("t2", { label: "患者" })
    expect(结果.ok).toBe(true)
    const 拆分后 = 取语音会话(路径)!
    expect(拆分后.speakers).toEqual([
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s3", label: "患者", confidence: "low" },
    ])
    expect(拆分后.turns).toEqual([
      {
        id: "t1",
        speakerId: "s1",
        startMs: 0,
        endMs: 4000,
        text: "甲一甲二",
        correctedText: "甲一甲二校对",
        proofreadStatus: "done",
        confidence: "high",
      },
      {
        id: "t2",
        speakerId: "s3",
        startMs: 14000,
        endMs: 20000,
        text: "乙一乙二",
        confidence: "low",
      },
    ])
    expect(拆分后.silences).toEqual([{ startMs: 4000, endMs: 14000 }])
    expect(拆分后.roleMappingConfirmed).toBe(undefined)
    expect(拆分后.recordStatus).toBe(undefined)
    expect(env.recordCalls).toEqual([])
  })

  test("[FR-009][FR-010][FR-012][FR-014][FR-020] 双人对话原始层就绪：原始插入可用且带最新改名标签/时间/校对文本回退，整理插入拒绝、无整理与角色映射", async () => {
    const 预设 = 造对话修正会话()
    const 会话: VoiceSessionDraft = {
      ...预设,
      turns: [
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 4000,
          text: "甲一甲二",
          correctedText: "甲一甲二校对",
          proofreadStatus: "done",
          confidence: "high",
        },
        {
          id: "t2",
          speakerId: "s2",
          startMs: 14000,
          endMs: 20000,
          text: "乙一乙二",
          proofreadStatus: "failed",
          confidence: "low",
        },
      ],
    }
    const env = 建环境({
      mode: "dialogue",
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    设语音会话(路径, 会话)
    expect(env.controller.renameSpeaker("s1", "医生").ok).toBe(true)

    const 整理插入 = env.controller.insertLayer("record")
    expect(整理插入).toEqual({ ok: false, reason: "整理稿尚未就绪或为空" })
    expect(env.inserted).toEqual([])
    expect(取语音会话(路径)?.recordStatus).toBe(undefined)
    expect(取语音会话(路径)?.record).toBe(undefined)
    expect(env.recordCalls).toEqual([])

    const 原始插入 = env.controller.insertLayer("raw")
    expect(原始插入).toEqual({ ok: true })
    expect(env.inserted).toEqual([
      "[00:00–00:04] 医生：甲一甲二校对\n[00:14–00:20] 说话人2：乙一乙二",
    ])
    expect(env.recordCalls).toEqual([])
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
  })

  test("[FR-009][FR-013][FR-024][FR-025][FR-018] 双人对话降级矩阵：分离缺失/失败/空段/聚类抛错/缺特征/超上限均 failed 提示、保留实时文本、不伪造说话人/轮次、不调用校对/整理", async () => {
    const 两段带特征: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 1000, text: "甲", embedding: 特征甲 },
      { id: "seg-2", startMs: 2000, endMs: 3000, text: "乙", embedding: 特征乙 },
    ]
    const 两段缺特征: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 1000, text: "甲" },
      { id: "seg-2", startMs: 2000, endMs: 3000, text: "乙" },
    ]
    const 三千零一段: VoiceSegmentRecord[] = Array.from({ length: 3001 }, (_, 索引) => ({
      id: `seg-${索引}`,
      startMs: 索引,
      endMs: 索引 + 1,
      text: `第${索引}段`,
      embedding: [1, 0, 0, 0],
    }))
    const 情形们: Array<{
      名称: string
      diarizationApi?: DiarizationApi
      cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
      期望提示: string
      期望段数: number
    }> = [
      { 名称: "无分离接口", 期望提示: "说话人分离不可用", 期望段数: 0 },
      {
        名称: "分离返回失败",
        diarizationApi: {
          async session() {
            return { kind: "failed" }
          },
        },
        期望提示: "说话人分离不可用",
        期望段数: 0,
      },
      {
        名称: "分离抛错",
        diarizationApi: {
          async session() {
            throw new Error("diarization boom")
          },
        },
        期望提示: "说话人分离不可用",
        期望段数: 0,
      },
      {
        名称: "空段",
        diarizationApi: {
          async session(sessionId) {
            return { kind: "ok", sessionId, segments: [] }
          },
        },
        期望提示: "未获取到语音段",
        期望段数: 0,
      },
      {
        名称: "聚类抛错",
        diarizationApi: {
          async session(sessionId) {
            return { kind: "ok", sessionId, segments: 两段带特征 }
          },
        },
        cluster: () => {
          throw new Error("cluster boom")
        },
        期望提示: "聚类失败",
        期望段数: 2,
      },
      {
        名称: "缺特征降级",
        diarizationApi: {
          async session(sessionId) {
            return { kind: "ok", sessionId, segments: 两段缺特征 }
          },
        },
        期望提示: "缺少说话人特征",
        期望段数: 2,
      },
      {
        名称: "超过聚类上限",
        diarizationApi: {
          async session(sessionId) {
            return { kind: "ok", sessionId, segments: 三千零一段 }
          },
        },
        期望提示: "有效语音段过多",
        期望段数: 3001,
      },
    ]

    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 校对 = 建自动校对接口(() => ({ kind: "ok", text: "不应调用", corrected: true }))
      const 结构 = 建假段落接口()
      const env = 建环境({
        mode: "dialogue",
        proofreadApi: 校对.api,
        currentModel: () => 测试模型,
        structureApi: 结构.api,
        onSessionChange: () => {},
        ...(情形.diarizationApi === undefined ? {} : { diarizationApi: 情形.diarizationApi }),
        ...(情形.cluster === undefined ? {} : { cluster: 情形.cluster }),
      })
      开始录音(env)
      env.voice.final("对话实时文本")
      await 自然收尾(env)
      await 等到(() => 取语音会话(路径)?.rawStatus === "failed")

      const 会话 = 取语音会话(路径)!
      expect(会话.mode, 情形.名称).toBe("dialogue")
      expect(会话.rawStatus, 情形.名称).toBe("failed")
      expect((会话.rawError ?? "").includes(情形.期望提示), 情形.名称).toBe(true)
      expect(会话.speakers, 情形.名称).toEqual([])
      expect(会话.turns, 情形.名称).toEqual([])
      expect(会话.silences, 情形.名称).toEqual([])
      expect(会话.segments, 情形.名称).toHaveLength(情形.期望段数)
      expect(会话.recordStatus, 情形.名称).toBe(undefined)
      expect(会话.record, 情形.名称).toBe(undefined)
      expect(会话.recordError, 情形.名称).toBe(undefined)
      expect(会话.roleMappingConfirmed, 情形.名称).toBe(undefined)
      expect(取语音草稿(路径)?.text, 情形.名称).toBe("对话实时文本")
      expect(校对.requests, 情形.名称).toEqual([])
      expect(结构.requests, 情形.名称).toEqual([])
      expect(结构.recordRequests, 情形.名称).toEqual([])
      expect(env.toast, 情形.名称).toEqual([])
      const 当时回调 = env.会话回调.length
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(校对.requests.length, 情形.名称).toBe(0)
      expect(结构.recordRequests.length, 情形.名称).toBe(0)
      expect(env.会话回调.length, 情形.名称).toBe(当时回调)
      expect(取语音会话(路径), 情形.名称).toEqual(会话)
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T020 · 双人对话可选整理与插入                                               */
/* -------------------------------------------------------------------------- */

const 对话整理块们: readonly VoiceRecordBlock[] = [
  {
    kind: "dialogue",
    sourceTurnIds: ["t1", "t2"],
    text: "说话人1：甲一甲二校对\n说话人2：乙一乙二校对",
  },
  { kind: "note", sourceTurnIds: ["t1"], text: "约定上午九点交材料" },
]

const 对话部分整理块们: readonly VoiceRecordBlock[] = [
  { kind: "dialogue", sourceTurnIds: ["t1"], text: "说话人1：甲一甲二校对" },
  { kind: "fallback", sourceTurnIds: ["t2"], reasons: ["关键事实未保留"] },
]

const 对话部分整理插入期望 = [
  "说话人1：甲一甲二校对",
  "",
  "【该整理块未通过校验，已回退原始转写】",
  "原因：关键事实未保留",
  "来源原始转写：",
  "[00:14–00:20] 说话人2：乙一乙二校对",
].join("\n")

describe("[FR-011][FR-012][FR-020][FR-025][FR-027][FR-028] T020 双人对话可选整理与插入", () => {
  test("[FR-011][FR-012][FR-025][FR-027][FR-028] 双人对话显式整理：未点击不调用 record；点击后发 mode=dialogue 请求，processing→ready 保留原始层且无角色映射", async () => {
    const 记录 = 建可控记录接口()
    const 初始 = 造对话修正会话()
    const env = 建整理环境({
      mode: "dialogue",
      recordApi: 记录.api,
      session: 初始,
      onSessionChange: () => {},
    })
    await 冲刷微任务()
    expect(记录.requests).toEqual([])
    expect(env.controller.session()?.recordStatus).toBe(undefined)
    expect(env.recordCalls).toEqual([])

    // 改名不触发自动整理；显式整理请求使用最新说话人标签。
    expect(env.controller.renameSpeaker("s1", "医生").ok).toBe(true)
    expect(env.controller.renameSpeaker("s2", "患者").ok).toBe(true)
    await 冲刷微任务()
    expect(记录.requests).toEqual([])
    expect(env.controller.session()?.recordStatus).toBe(undefined)

    const 结果 = env.controller.generateRecord()
    expect(结果.ok).toBe(true)
    expect(记录.requests).toHaveLength(1)
    const 请求 = 记录.requests[0]
    expect(请求).toEqual({
      mode: "dialogue",
      speakers: [
        { id: "s1", label: "医生" },
        { id: "s2", label: "患者" },
      ],
      turns: [
        { id: "t1", speakerId: "s1", startMs: 0, endMs: 4000, text: "甲一甲二校对" },
        { id: "t2", speakerId: "s2", startMs: 14000, endMs: 20000, text: "乙一乙二校对" },
      ],
      providerID: "provider-a",
      modelID: "model-a",
    })
    expect("glossary" in 请求).toBe(false)
    for (const 说话人 of 请求.speakers) {
      expect("role" in 说话人).toBe(false)
      expect("roleLabel" in 说话人).toBe(false)
    }

    const 处理中 = env.controller.session()!
    expect(处理中.recordStatus).toBe("processing")
    expect(处理中.record).toBe(undefined)
    expect(处理中.recordError).toBe(undefined)
    expect(处理中.rawStatus).toBe("ready")
    expect(处理中.roleMappingConfirmed).toBe(undefined)
    expect(处理中.turns).toEqual(初始.turns)
    expect(处理中.silences).toEqual(初始.silences)
    expect(处理中.speakers.map((人) => [人.id, 人.label])).toEqual([
      ["s1", "医生"],
      ["s2", "患者"],
    ])

    记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    const 完成 = env.controller.session()!
    expect(完成.recordStatus).toBe("ready")
    expect(完成.record).toEqual(对话整理块们)
    expect(完成.recordError).toBe(undefined)
    expect(完成.rawStatus).toBe("ready")
    expect(完成.turns).toEqual(处理中.turns)
    expect(完成.silences).toEqual(处理中.silences)
    expect(完成.speakers).toEqual(处理中.speakers)
    expect(完成.roleMappingConfirmed).toBe(undefined)
    expect(完成.record?.some((块) => 块.kind === "qa")).toBe(false)
    expect(记录.requests).toHaveLength(1)
  })

  test("[FR-011][FR-012][FR-025][FR-027] 双人对话 partial 保留对话/备注与 fallback；failed/超时/抛错保留原始层与提示、不自动无限重试、重试可成功", async () => {
    const 部分记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 对话部分整理块们 })
    const 初始部分 = 造对话修正会话()
    const env部分 = 建整理环境({ mode: "dialogue", recordApi: 部分记录.api, session: 初始部分 })
    expect(env部分.controller.generateRecord().ok).toBe(true)
    await 冲刷微任务()
    const 部分 = env部分.controller.session()!
    expect(部分.recordStatus).toBe("ready")
    expect(部分.record).toEqual(对话部分整理块们)
    expect(部分.record?.map((块) => 块.kind)).toEqual(["dialogue", "fallback"])
    expect(部分.recordError).toBe(undefined)
    expect(部分.rawStatus).toBe("ready")
    expect(部分.turns).toEqual(初始部分.turns)
    expect(部分.silences).toEqual(初始部分.silences)
    expect(部分.roleMappingConfirmed).toBe(undefined)
    expect(部分记录.requests).toHaveLength(1)

    const 情形们: Array<{
      名称: string
      结果: RecordOutcome
      抛错?: boolean
      期望块?: readonly VoiceRecordBlock[]
    }> = [
      {
        名称: "status=failed 带 fallback 块",
        结果: {
          kind: "ok",
          status: "failed",
          blocks: [{ kind: "fallback", sourceTurnIds: ["t1"], reasons: ["校验失败"] }],
        },
        期望块: [{ kind: "fallback", sourceTurnIds: ["t1"], reasons: ["校验失败"] }],
      },
      { 名称: "kind=failed", 结果: { kind: "failed" } },
      { 名称: "ok 但空 blocks", 结果: { kind: "ok", status: "ok", blocks: [] } },
      { 名称: "超时抛错", 结果: { kind: "failed" }, 抛错: true },
    ]
    for (const 情形 of 情形们) {
      清空全部语音草稿()
      const 记录 = 建可控记录接口()
      const 初始 = 造对话修正会话()
      const env = 建整理环境({ mode: "dialogue", recordApi: 记录.api, session: 初始 })
      expect(env.controller.generateRecord().ok, 情形.名称).toBe(true)
      if (情形.抛错) 记录.reject(0, new Error("record timeout"))
      else 记录.resolve(0, 情形.结果)
      await 冲刷微任务()

      const 会话 = env.controller.session()!
      expect(会话.recordStatus, 情形.名称).toBe("failed")
      expect((会话.recordError ?? "").trim() !== "", 情形.名称).toBe(true)
      if (情形.期望块 === undefined) expect(会话.record, 情形.名称).toBe(undefined)
      else expect(会话.record, 情形.名称).toEqual(情形.期望块)
      expect(会话.rawStatus, 情形.名称).toBe("ready")
      expect(会话.turns, 情形.名称).toEqual(初始.turns)
      expect(会话.speakers, 情形.名称).toEqual(初始.speakers)
      expect(会话.silences, 情形.名称).toEqual(初始.silences)
      expect(会话.roleMappingConfirmed, 情形.名称).toBe(undefined)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(记录.requests.length, 情形.名称).toBe(1)
    }

    // 失败后显式重试：使用最新校对文本与改名标签，成功落地。
    清空全部语音草稿()
    const 重试记录 = 建可控记录接口()
    const 重试初始 = 造对话修正会话()
    const env重试 = 建整理环境({ mode: "dialogue", recordApi: 重试记录.api, session: 重试初始 })
    expect(env重试.controller.generateRecord().ok).toBe(true)
    重试记录.reject(0, new Error("record boom"))
    await 冲刷微任务()
    expect(env重试.controller.session()?.recordStatus).toBe("failed")
    expect(env重试.controller.renameSpeaker("s1", "张医生").ok).toBe(true)
    expect(env重试.controller.editTurn("t2", "人工校对后的乙").ok).toBe(true)
    expect(env重试.controller.session()?.recordStatus).toBe("idle")
    expect(env重试.controller.generateRecord().ok).toBe(true)
    expect(重试记录.requests).toHaveLength(2)
    expect(重试记录.requests[1]?.speakers[0]).toEqual({ id: "s1", label: "张医生" })
    expect(重试记录.requests[1]?.turns.find((轮) => 轮.id === "t2")?.text).toBe("人工校对后的乙")
    重试记录.resolve(1, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(env重试.controller.session()?.recordStatus).toBe("ready")
    expect(env重试.controller.session()?.record).toEqual(对话整理块们)
  })

  test("[FR-011][FR-012][FR-020][FR-021][FR-025][FR-028] 双人对话编辑/合并/拆分使整理稿过期并丢弃迟到回包；改名保留整理稿与最新标签", async () => {
    const 动作们: Array<{
      名称: string
      执行: (controller: ReturnType<typeof 建整理环境>["controller"]) => void
      验证: (会话: VoiceSessionDraft) => void
    }> = [
      {
        名称: "editTurn",
        执行: (controller) => {
          expect(controller.editTurn("t1", "甲改").ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲改")
        },
      },
      {
        名称: "mergeSpeakers",
        执行: (controller) => {
          expect(controller.mergeSpeakers("s2", "s1").ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.turns).toHaveLength(2)
          expect(会话.speakers).toHaveLength(1)
        },
      },
      {
        名称: "splitSpeaker",
        执行: (controller) => {
          expect(controller.splitSpeaker("t2", { label: "患者" }).ok).toBe(true)
        },
        验证: (会话) => {
          expect(会话.speakers.some((说话人) => 说话人.label === "患者")).toBe(true)
        },
      },
    ]

    for (const 动作 of 动作们) {
      清空全部语音草稿()
      const 记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 对话部分整理块们 })
      const env = 建整理环境({ mode: "dialogue", recordApi: 记录.api, session: 造对话修正会话() })
      expect(env.controller.generateRecord().ok, 动作.名称).toBe(true)
      await 冲刷微任务()
      expect(env.controller.session()?.recordStatus, 动作.名称).toBe("ready")

      动作.执行(env.controller)
      const 过期 = env.controller.session()!
      expect(过期.recordStatus, 动作.名称).toBe("idle")
      expect(过期.record, 动作.名称).toBe(undefined)
      expect(过期.recordError, 动作.名称).toBe(undefined)
      expect(过期.roleMappingConfirmed, 动作.名称).toBe(undefined)
      动作.验证(过期)
      await 冲刷微任务()
      expect(记录.requests, 动作.名称).toHaveLength(1)
    }

    // 处理中编辑：迟到整理回包丢弃，维持 idle 过期态。
    清空全部语音草稿()
    const 迟到记录 = 建可控记录接口()
    const 迟到环境 = 建整理环境({ mode: "dialogue", recordApi: 迟到记录.api, session: 造对话修正会话() })
    expect(迟到环境.controller.generateRecord().ok).toBe(true)
    expect(迟到环境.controller.session()?.recordStatus).toBe("processing")
    expect(迟到环境.controller.editTurn("t1", "甲人工改").ok).toBe(true)
    expect(迟到环境.controller.session()?.recordStatus).toBe("idle")
    迟到记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    const 迟到后 = 迟到环境.controller.session()!
    expect(迟到后.recordStatus).toBe("idle")
    expect(迟到后.record).toBe(undefined)
    expect(迟到后.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲人工改")

    // 改名：整理稿保留但不重发 /record；后续插入来源使用最新标签。
    清空全部语音草稿()
    const 改名记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 对话部分整理块们 })
    const 改名环境 = 建整理环境({ mode: "dialogue", recordApi: 改名记录.api, session: 造对话修正会话() })
    expect(改名环境.controller.generateRecord().ok).toBe(true)
    await 冲刷微任务()
    expect(改名环境.controller.renameSpeaker("s2", "患者").ok).toBe(true)
    const 改名后 = 改名环境.controller.session()!
    expect(改名后.recordStatus).toBe("ready")
    expect(改名后.record).toEqual(对话部分整理块们)
    expect(改名后.speakers.find((说话人) => 说话人.id === "s2")?.label).toBe("患者")
    expect(改名后.roleMappingConfirmed).toBe(undefined)
    expect(改名记录.requests).toHaveLength(1)
    expect(改名环境.controller.insertLayer("record")).toEqual({ ok: true })
    expect(改名环境.inserted).toEqual([对话部分整理插入期望.replace("说话人2", "患者")])
  })

  test("[FR-011][FR-012][FR-021][FR-025] 双人对话整理在途作废：清空/取消/生命周期/插入/重试旧回包全部丢弃；存在未插入草稿时新录音被拒且不打断在途整理", async () => {
    // 清空
    const 清空记录 = 建可控记录接口()
    const 清空环境 = 建整理环境({ mode: "dialogue", recordApi: 清空记录.api, session: 造对话修正会话() })
    expect(清空环境.controller.generateRecord().ok).toBe(true)
    清空环境.controller.clear()
    清空记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(清空环境.controller.session()).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)

    // 取消录音
    清空全部语音草稿()
    const 取消记录 = 建可控记录接口()
    const 取消环境 = 建整理环境({ mode: "dialogue", recordApi: 取消记录.api, session: 造对话修正会话() })
    expect(取消环境.controller.generateRecord().ok).toBe(true)
    取消环境.controller.cancelRecording()
    取消记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(取消环境.controller.session()).toBe(undefined)

    // 生命周期：在途整理收口为 failed + 取消提示，保留原始层；迟到回包丢弃。
    清空全部语音草稿()
    const 生命周期初始 = 造对话修正会话()
    const 生命周期记录 = 建可控记录接口()
    const 生命周期环境 = 建整理环境({
      mode: "dialogue",
      recordApi: 生命周期记录.api,
      session: 生命周期初始,
    })
    expect(生命周期环境.controller.generateRecord().ok).toBe(true)
    生命周期环境.controller.cancelForLifecycle()
    const 收口 = 生命周期环境.controller.session()!
    expect(收口.recordStatus).toBe("failed")
    expect(收口.recordError).toBe("处理已取消，已保留原始转写")
    expect(收口.rawStatus).toBe("ready")
    expect(收口.turns).toEqual(生命周期初始.turns)
    生命周期记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(生命周期环境.controller.session()).toEqual(收口)

    // 新录音：未插入会话/文本时拒绝开始、不打断在途整理、不丢会话
    清空全部语音草稿()
    const 新录记录 = 建可控记录接口()
    const 新录环境 = 建整理环境({ mode: "dialogue", recordApi: 新录记录.api, session: 造对话修正会话() })
    设语音草稿文本(路径, "实时转写")
    expect(新录环境.controller.generateRecord().ok).toBe(true)
    const 新录处理中 = 新录环境.controller.session()!
    expect(新录环境.controller.toggleRecording()).toEqual({ ok: false, reason: "draft_pending" })
    expect(新录环境.controller.session()).toEqual(新录处理中)
    expect(取语音草稿(路径)?.text).toBe("实时转写")
    新录记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(新录环境.controller.session()?.recordStatus).toBe("ready")
    expect(新录环境.controller.session()?.record).toEqual(对话整理块们)

    // 插入
    清空全部语音草稿()
    const 插入记录 = 建可控记录接口()
    const 插入环境 = 建整理环境({ mode: "dialogue", recordApi: 插入记录.api, session: 造对话修正会话() })
    expect(插入环境.controller.generateRecord().ok).toBe(true)
    expect(插入环境.controller.insertLayer("raw")).toEqual({ ok: true })
    插入记录.resolve(0, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(插入环境.controller.session()).toBe(undefined)
    expect(插入环境.inserted).toHaveLength(1)

    // 重试：旧请求回包丢弃，新请求回包落地。
    清空全部语音草稿()
    const 重试记录 = 建可控记录接口()
    const 重试环境 = 建整理环境({ mode: "dialogue", recordApi: 重试记录.api, session: 造对话修正会话() })
    expect(重试环境.controller.generateRecord().ok).toBe(true)
    expect(重试环境.controller.generateRecord().ok).toBe(true)
    expect(重试记录.requests).toHaveLength(2)
    重试记录.resolve(0, {
      kind: "ok",
      status: "ok",
      blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "旧纪要" }],
    })
    await 冲刷微任务()
    expect(重试环境.controller.session()?.recordStatus).toBe("processing")
    expect(重试环境.controller.session()?.record).toBe(undefined)
    重试记录.resolve(1, { kind: "ok", status: "ok", blocks: 对话整理块们 })
    await 冲刷微任务()
    expect(重试环境.controller.session()?.recordStatus).toBe("ready")
    expect(重试环境.controller.session()?.record).toEqual(对话整理块们)
  })

  test("[FR-011][FR-018][FR-020][FR-027][FR-028] 双人对话空白/沉默轮次不成整理请求、不强制问答；整理稿按对话/备注/来源插入", async () => {
    const 基础 = 造对话修正会话()
    const 初始: VoiceSessionDraft = {
      ...基础,
      turns: [
        ...基础.turns,
        {
          id: "t3",
          speakerId: "s1",
          startMs: 26000,
          endMs: 27000,
          text: "   ",
          proofreadStatus: "done",
          confidence: "high",
        },
      ],
    }
    const 记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 对话部分整理块们 })
    const env = 建整理环境({ mode: "dialogue", recordApi: 记录.api, session: 初始 })
    expect(env.controller.generateRecord().ok).toBe(true)
    await 冲刷微任务()

    expect(记录.requests).toHaveLength(1)
    const 请求 = 记录.requests[0]
    expect(请求.mode).toBe("dialogue")
    expect(请求.turns.map((轮次) => 轮次.id)).toEqual(["t1", "t2"])
    expect(请求.turns.every((轮次) => 轮次.text.trim() !== "")).toBe(true)
    expect("silences" in 请求).toBe(false)
    expect(请求.speakers.every((说话人) => !("role" in 说话人) && !("roleLabel" in 说话人))).toBe(true)
    expect(JSON.stringify(请求)).not.toContain("沉默")

    const 会话 = env.controller.session()!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.record?.map((块) => 块.kind)).toEqual(["dialogue", "fallback"])
    expect(会话.record?.some((块) => 块.kind === "qa")).toBe(false)
    expect(会话.turns).toHaveLength(3)
    expect(会话.silences).toEqual(基础.silences)

    expect(env.controller.insertLayer("record")).toEqual({ ok: true })
    expect(env.inserted).toEqual([对话部分整理插入期望])
    expect(env.inserted[0]?.includes("沉默")).toBe(false)
    expect(env.inserted[0]?.includes("00:04–00:14")).toBe(false)
    expect(env.inserted[0]?.includes("问：")).toBe(false)
    expect(env.inserted[0]?.includes("答：")).toBe(false)
  })

  test("[FR-011][FR-020][FR-026][FR-028] 双人对话整理/改名/插入不写 localStorage/sessionStorage/IndexedDB、无额外网络/音频", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const 本地 = 挂存储探针(localStorage)
    const 会话存储 = 挂存储探针(sessionStorage)
    const idb = 挂IndexedDB探针()
    const 原fetch = globalThis.fetch
    let fetchCalls = 0
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error("注入替身流程不应发起额外网络请求")
    }) as unknown as typeof fetch

    try {
      const 记录 = 建自动记录接口({ kind: "ok", status: "partial", blocks: 对话部分整理块们 })
      const env = 建整理环境({
        mode: "dialogue",
        recordApi: 记录.api,
        session: 造对话修正会话(),
        onSessionChange: () => {},
      })
      expect(env.controller.generateRecord().ok).toBe(true)
      await 冲刷微任务()
      expect(env.controller.session()?.recordStatus).toBe("ready")
      expect(env.controller.renameSpeaker("s1", "医生").ok).toBe(true)
      expect(env.controller.insertLayer("record")).toEqual({ ok: true })
      expect(env.inserted).toHaveLength(1)
      expect(env.toast).toEqual([])

      expect(记录.requests).toHaveLength(1)
      const 请求 = 记录.requests[0]
      expect(Object.keys(请求).sort()).toEqual(["mode", "modelID", "providerID", "speakers", "turns"])
      expect(JSON.stringify(请求)).not.toContain("embedding")
      expect(扫描音频痕迹(请求)).toEqual([])

      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话存储.写.mock.calls).toEqual([])
      expect(会话存储.删.mock.calls).toEqual([])
      expect(会话存储.清.mock.calls).toEqual([])
      expect(idb.调用).toEqual([])
      expect(fetchCalls).toBe(0)
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针自检，避免假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话存储.写.mock.calls.length).toBe(1)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针自检
      ;(globalThis.indexedDB as unknown as { open: (name: string) => unknown }).open("probe")
      expect(idb.调用).toEqual(["open:probe"])
      await globalThis.fetch("/probe").catch(() => {})
      expect(fetchCalls).toBe(1)
    } finally {
      idb.还原()
      本地.还原()
      会话存储.还原()
      globalThis.fetch = 原fetch
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})


/* -------------------------------------------------------------------------- */
/* 长会话整理分批（>400 轮 / >60000 字）                                       */
/* -------------------------------------------------------------------------- */

function 造长对话会话(轮次数: number): VoiceSessionDraft {
  const turns = Array.from({ length: 轮次数 }, (_, 索引) => ({
    id: `t${索引 + 1}`,
    speakerId: 索引 % 2 === 0 ? "s1" : "s2",
    startMs: 索引 * 1000,
    endMs: (索引 + 1) * 1000,
    text: `第${索引 + 1}句`,
    correctedText: `校${索引 + 1}`,
    proofreadStatus: "done" as const,
    confidence: "high" as const,
  }))
  return {
    mode: "dialogue",
    segments: [],
    speakers: [
      { id: "s1", label: "说话人1", confidence: "high" },
      { id: "s2", label: "说话人2", confidence: "high" },
    ],
    turns,
    silences: [],
    rawStatus: "ready",
  }
}

describe("[FR-011][FR-012][FR-021][FR-025] 长会话整理分批", () => {
  test("[FR-011][FR-021][FR-025] >400 轮次自动分批（每批 ≤350 轮 / ≤50000 字）：多请求按序合并为 ready，轮次不重不漏不编造", async () => {
    const 会话 = 造长对话会话(430)
    const 请求们: RecordRequest[] = []
    const 记录Api: StructureApi = {
      async paragraph() {
        return { kind: "failed" as const }
      },
      async record(input) {
        请求们.push(input)
        const 批次 = 请求们.length
        return {
          kind: "ok" as const,
          status: "ok" as const,
          blocks: [
            {
              kind: "dialogue" as const,
              sourceTurnIds: input.turns.map((轮次) => 轮次.id),
              text: `批${批次}`,
            },
          ],
        }
      },
    }
    const env = 建整理环境({
      mode: "dialogue",
      session: 会话,
      recordApi: 记录Api,
      onSessionChange: () => {},
    })

    expect(env.controller.generateRecord().ok).toBe(true)
    await 等到(() => 取语音会话(路径)?.recordStatus !== "processing", 4000)

    expect(请求们).toHaveLength(2)
    for (const 请求 of 请求们) {
      expect(请求.mode).toBe("dialogue")
      expect(请求.turns.length).toBeLessThanOrEqual(350)
      const 字数 = 请求.turns.reduce((合计, 轮次) => 合计 + 轮次.text.length, 0)
      expect(字数).toBeLessThanOrEqual(50_000)
      expect(请求.speakers).toEqual([
        { id: "s1", label: "说话人1" },
        { id: "s2", label: "说话人2" },
      ])
      expect(请求.providerID).toBe(整理测试模型.providerID)
      expect(请求.modelID).toBe(整理测试模型.modelID)
    }
    expect(请求们.map((请求) => 请求.turns.length)).toEqual([350, 80])
    const 全部ids = 请求们.flatMap((请求) => 请求.turns.map((轮次) => 轮次.id))
    expect(全部ids).toEqual(会话.turns.map((轮次) => 轮次.id))
    expect(new Set(全部ids).size).toBe(430)

    const 完成 = 取语音会话(路径)!
    expect(完成.recordStatus).toBe("ready")
    expect(完成.record).toEqual([
      {
        kind: "dialogue",
        sourceTurnIds: 会话.turns.slice(0, 350).map((轮次) => 轮次.id),
        text: "批1",
      },
      {
        kind: "dialogue",
        sourceTurnIds: 会话.turns.slice(350).map((轮次) => 轮次.id),
        text: "批2",
      },
    ])
    expect(完成.rawStatus).toBe("ready")
    expect(完成.turns).toEqual(会话.turns)
    expect(完成.recordError).toBe(undefined)
  })

  test("[FR-012][FR-025] >400 轮次任一批失败：整体 failed 保留原始转写与提示，不写入部分块", async () => {
    const 会话 = 造长对话会话(430)
    const 请求们: RecordRequest[] = []
    const 记录Api: StructureApi = {
      async paragraph() {
        return { kind: "failed" as const }
      },
      async record(input) {
        请求们.push(input)
        if (请求们.length === 2) return { kind: "failed" as const }
        return {
          kind: "ok" as const,
          status: "ok" as const,
          blocks: [
            {
              kind: "dialogue" as const,
              sourceTurnIds: [input.turns[0]!.id],
              text: "第一批成功",
            },
          ],
        }
      },
    }
    const env = 建整理环境({
      mode: "dialogue",
      session: 会话,
      recordApi: 记录Api,
      onSessionChange: () => {},
    })

    expect(env.controller.generateRecord().ok).toBe(true)
    await 等到(() => 取语音会话(路径)?.recordStatus !== "processing", 4000)

    expect(请求们).toHaveLength(2)
    const 完成 = 取语音会话(路径)!
    expect(完成.recordStatus).toBe("failed")
    expect(完成.record).toBe(undefined)
    expect(完成.recordError ?? "").toContain("整理未完成")
    expect(完成.rawStatus).toBe("ready")
    expect(完成.turns).toEqual(会话.turns)
  })

  test("[FR-021][FR-025] >400 轮次整理在途被编辑作废：旧回包到达后不发起剩余批次、不覆盖新状态", async () => {
    const 会话 = 造长对话会话(430)
    const 请求们: RecordRequest[] = []
    const 待决: Array<(结果: RecordOutcome) => void> = []
    const 记录Api: StructureApi = {
      async paragraph() {
        return { kind: "failed" as const }
      },
      record(input) {
        请求们.push(input)
        return new Promise<RecordOutcome>((resolve) => {
          待决.push(resolve)
        })
      },
    }
    const env = 建整理环境({
      mode: "dialogue",
      session: 会话,
      recordApi: 记录Api,
      onSessionChange: () => {},
    })

    expect(env.controller.generateRecord().ok).toBe(true)
    expect(请求们).toHaveLength(1)
    expect(取语音会话(路径)?.recordStatus).toBe("processing")

    // 旧批次回包尚未返回时编辑轮次：记录代递增、整理过期。
    expect(env.controller.editTurn("t1", "改后").ok).toBe(true)
    expect(取语音会话(路径)?.recordStatus).toBe("idle")

    待决[0]!({
      kind: "ok",
      status: "ok",
      blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "旧批" }],
    })
    await 冲刷微任务()

    expect(请求们).toHaveLength(1)
    const 完成 = 取语音会话(路径)!
    expect(完成.recordStatus).toBe("idle")
    expect(完成.record).toBe(undefined)
    expect(完成.turns[0]?.correctedText).toBe("改后")
  })
})


describe("[FR-014] 单段轮次按 textOffset 段内拆分", () => {
  function 单段会话(): VoiceSessionDraft {
    const text = "甲一。甲二"
    return 造混合轮次会话({
      segments: [
        { id: "seg1", startMs: 0, endMs: 4000, text },
        { id: "seg2", startMs: 14000, endMs: 16000, text: "乙一" },
      ],
      speakers: [
        { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
        { id: "s2", label: "说话人2", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
      ],
      turns: [
        {
          id: "t1",
          speakerId: "s1",
          startMs: 0,
          endMs: 4000,
          text,
          correctedText: "甲一。甲二校对",
          proofreadStatus: "done",
          confidence: "low",
        },
        {
          id: "t2",
          speakerId: "s2",
          startMs: 14000,
          endMs: 16000,
          text: "乙一",
          correctedText: "乙一校对",
          proofreadStatus: "done",
          confidence: "high",
        },
      ],
      silences: [{ startMs: 4000, endMs: 14000 }],
    })
  }

  test("段内拆分：更新 segments 为两段、右半归新说话人、时间按字符比例估算、受影响轮次重置校对、整理稿过期", () => {
    const 初始 = 单段会话()
    const env = 建整理环境({ session: 初始 })
    const 结果 = env.controller.splitSpeaker("t1", { textOffset: 3, label: "对话方" })
    expect(结果.ok).toBe(true)
    const 拆分后 = env.controller.session()!
    expect(拆分后.segments).toHaveLength(3)
    const [左, 右, 尾] = 拆分后.segments
    expect(左).toMatchObject({ id: "seg1", startMs: 0, endMs: 2400, text: "甲一。" })
    expect(右).toMatchObject({ endMs: 4000, text: "甲二" })
    expect(右!.id).not.toBe("seg1")
    expect(右!.startMs).toBe(左!.endMs)
    expect(尾).toMatchObject({ id: "seg2", startMs: 14000, endMs: 16000, text: "乙一" })
    expect(拆分后.speakers.map((人) => [人.id, 人.label])).toEqual([
      ["s1", "说话人1"],
      ["s2", "说话人2"],
      ["s3", "对话方"],
    ])
    expect(
      拆分后.turns.map((轮次) => [轮次.speakerId, 轮次.startMs, 轮次.endMs, 轮次.text, 轮次.confidence]),
    ).toEqual([
      ["s1", 0, 2400, "甲一。", "low"],
      ["s3", 2400, 4000, "甲二", "low"],
      ["s2", 14000, 16000, "乙一", "high"],
    ])
    expect(拆分后.turns[0]?.correctedText).toBe(undefined)
    expect(拆分后.turns[1]?.correctedText).toBe(undefined)
    expect(拆分后.turns[2]?.correctedText).toBe("乙一校对")
    expect(拆分后.recordStatus).toBe("idle")
    expect(拆分后.record).toBe(undefined)
    expect(拆分后.roleMappingConfirmed).toBe(false)
  })

  test("textOffset 非法/越界/与其它选项冲突时拒绝且会话不变", () => {
    const 初始 = 单段会话()
    const env = 建整理环境({ session: 初始 })
    const 非法们: Array<Parameters<typeof env.controller.splitSpeaker>[1]> = [
      { textOffset: 0 },
      { textOffset: 5 },
      { textOffset: 6 },
      { textOffset: 1.5 },
      { textOffset: 3, fromMs: 2000 },
      { textOffset: 3, segmentIds: ["seg1"] },
    ]
    for (const 选项 of 非法们) {
      const 结果 = env.controller.splitSpeaker("t1", 选项)
      expect(结果.ok).toBe(false)
      expect(env.controller.session()).toEqual(初始)
    }
  })
})


describe("[FR-012][FR-025] 对话逐轮校对传入相邻轮次上下文", () => {
  test("每轮校对携带前后相邻轮次原文（首轮无前文、末轮无后文），不改变只送单轮文本与并发/落定", async () => {
    const 分离 = 建返回分离接口((id) => ({
      kind: "ok",
      sessionId: id,
      segments: 造交替段(["第一问", "第二答", "第三问"]),
    }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text: `${text}校`, corrected: true }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    expect(校对.requests).toHaveLength(3)
    const 第一 = 校对.requests.find((r) => r.text === "第一问")!
    const 第二 = 校对.requests.find((r) => r.text === "第二答")!
    const 第三 = 校对.requests.find((r) => r.text === "第三问")!
    expect(第一.contextBefore).toBeUndefined()
    expect(第一.contextAfter).toBe("第二答")
    expect(第二.contextBefore).toBe("第一问")
    expect(第二.contextAfter).toBe("第三问")
    expect(第三.contextBefore).toBe("第二答")
    expect(第三.contextAfter).toBeUndefined()
    const 会话 = 取语音会话(路径)
    expect(会话?.turns.map((t) => [t.text, t.correctedText, t.proofreadStatus])).toEqual([
      ["第一问", "第一问校", "done"],
      ["第二答", "第二答校", "done"],
      ["第三问", "第三问校", "done"],
    ])
  })

  test("相邻轮次过长时上下文截断到有界长度（前文取尾部、后文取头部）", async () => {
    const 长 = "前".repeat(500)
    const 分离 = 建返回分离接口((id) => ({
      kind: "ok",
      sessionId: id,
      segments: 造交替段([长, "短答", "后".repeat(500)]),
    }))
    const 校对 = 建自动校对接口((text) => ({ kind: "ok", text, corrected: false }))
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对.api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)
    const 短 = 校对.requests.find((r) => r.text === "短答")!
    expect(短.contextBefore?.length).toBeLessThanOrEqual(300)
    expect(短.contextAfter?.length).toBeLessThanOrEqual(300)
    expect(短.contextBefore?.endsWith("前")).toBe(true)
    expect(短.contextAfter?.startsWith("后")).toBe(true)
  })
})


describe("[FR-012][FR-015] 校对清空纯语气词轮次", () => {
  test("校对返回空文本且 corrected=true：标 done、correctedText 为空、不标 failed；插入原始层跳过空轮", async () => {
    const 分离 = 建返回分离接口((id) => ({
      kind: "ok",
      sessionId: id,
      segments: [
        { id: "seg-1", startMs: 0, endMs: 1000, text: "嗯，啊啊啊啊啊。", embedding: 特征甲 },
        { id: "seg-2", startMs: 15000, endMs: 16000, text: "请问什么事？", embedding: 特征乙 },
        { id: "seg-3", startMs: 17000, endMs: 18000, text: "好的，马上到。", embedding: 特征甲 },
      ],
    }))
    const 校对Api: ProofreadApi = {
      async proofread(input) {
        if (input.text === "嗯，啊啊啊啊啊。") return { kind: "ok", text: "", corrected: true }
        return { kind: "ok", text: input.text, corrected: false }
      },
    }
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: 分离.api,
      proofreadApi: 校对Api,
      currentModel: () => 测试模型,
      onSessionChange: () => {},
      applyInsert: () => true,
    })
    开始录音(env)
    env.voice.final("实时文本")
    await 自然收尾(env)

    const 会话 = 取语音会话(路径)!
    expect(会话.rawStatus).toBe("ready")
    expect(
      会话.turns.map((t) => ({ text: t.text, correctedText: t.correctedText, proofreadStatus: t.proofreadStatus })),
    ).toEqual([
      { text: "嗯，啊啊啊啊啊。", correctedText: "", proofreadStatus: "done" },
      { text: "请问什么事？", correctedText: "请问什么事？", proofreadStatus: "done" },
      { text: "好的，马上到。", correctedText: "好的，马上到。", proofreadStatus: "done" },
    ])
    const 插入 = env.controller.insertLayer("raw")
    expect(插入).toEqual({ ok: true })
    expect(env.inserted).toHaveLength(1)
    expect(env.inserted[0]).not.toContain("啊啊")
    expect(env.inserted[0]).toContain("好的，马上到。")
  })
})

describe("[FR-013] 后端混合说话人分配优先于前端聚类", () => {
  test("[FR-009][FR-013] speakerDiarization 存在时跳过前端聚类，按后端分配构建轮次并传递 low 置信", async () => {
    const 拆分后段们: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 500, text: "你好" },
      { id: "seg-1-p2", startMs: 500, endMs: 1000, text: "世界" },
    ]
    let 聚类调用 = 0
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: {
        async session(id: string) {
          return {
            kind: "ok" as const,
            sessionId: id,
            segments: 拆分后段们,
            speakerDiarization: {
              speakers: [{ id: "s1" }, { id: "s2" }],
              assignments: [
                { segmentId: "seg-1", speakerId: "s1", confidence: "high" as const },
                { segmentId: "seg-1-p2", speakerId: "s2", confidence: "low" as const },
              ],
            },
          }
        },
      },
      cluster: () => {
        聚类调用++
        throw new Error("后端已给分配，不应再走前端聚类")
      },
      proofreadApi: {
        async proofread(input) {
          return { kind: "ok" as const, text: input.text, corrected: false }
        },
      },
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("你好世界")
    await 自然收尾(env)

    const 会话 = env.controller.session()
    expect(会话?.rawStatus).toBe("ready")
    expect(聚类调用).toBe(0)
    expect(会话?.speakers.map((s) => [s.id, s.label, s.confidence])).toEqual([
      ["s1", "说话人1", "high"],
      ["s2", "说话人2", "low"],
    ])
    expect(会话?.turns.map((t) => [t.text, t.speakerId, t.confidence])).toEqual([
      ["你好", "s1", "high"],
      ["世界", "s2", "low"],
    ])
    expect(会话?.segments.map((s) => s.id)).toEqual(["seg-1", "seg-1-p2"])
  })

  test("[FR-013] 后端分配覆盖不完整（防御性）时回退前端聚类", async () => {
    const 段们: VoiceSegmentRecord[] = [
      { id: "seg-1", startMs: 0, endMs: 1000, text: "甲", embedding: [1, 0, 0, 0] },
      { id: "seg-2", startMs: 1000, endMs: 2000, text: "乙", embedding: [0, 1, 0, 0] },
    ]
    let 聚类调用 = 0
    const env = 建环境({
      mode: "dialogue",
      diarizationApi: {
        async session(id: string) {
          return {
            kind: "ok" as const,
            sessionId: id,
            segments: 段们,
            // 故意漏掉 seg-2 的分配（类型上强制绕过）
            speakerDiarization: {
              speakers: [{ id: "s1" }],
              assignments: [
                { segmentId: "seg-1", speakerId: "s1", confidence: "high" as const },
              ],
            } as never,
          }
        },
      },
      cluster: (segs, preset) => {
        聚类调用++
        return 聚类说话人(segs, preset)
      },
      proofreadApi: {
        async proofread(input) {
          return { kind: "ok" as const, text: input.text, corrected: false }
        },
      },
      currentModel: () => 测试模型,
      onSessionChange: () => {},
    })
    开始录音(env)
    env.voice.final("甲乙")
    await 自然收尾(env)
    expect(聚类调用).toBe(1)
    expect(env.controller.session()?.turns.length).toBeGreaterThan(0)
  })
})
