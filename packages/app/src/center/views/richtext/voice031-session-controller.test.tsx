import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { DiarizationApi } from "@/voice/diarization-api"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome, ProofreadRequest } from "@/voice/proofread-api"
import type { ParagraphOutcome, ParagraphRequest, RecordRequest, StructureApi } from "@/voice/structure-api"
import type { VoicePhase, VoiceState } from "@/voice/types"
import type { VoiceDraft } from "./voice-draft-store"
import {
  取语音会话,
  取语音段落状态,
  取语音模式,
  取语音草稿,
  清空全部语音草稿,
  设语音会话,
  设语音草稿文本,
  设语音模式,
} from "./voice-draft-store"
import {
  创建文档语音控制器,
  type 文档语音控制器依赖,
  type 文档语音草稿存储,
  type 会话任务令牌,
} from "./voice-draft-controller"
import type {
  SpeakerClusterResult,
  VoiceMode,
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
  sessionId?: () => string | undefined
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  diarizationApi?: DiarizationApi
  structureApi?: StructureApi
  cluster?: (segments: readonly VoiceSegmentRecord[], presetSpeakers: number) => SpeakerClusterResult
  onSessionChange?: (session: VoiceSessionDraft | undefined) => void
  store?: 文档语音草稿存储
  applyInsert?: (text: string) => boolean
}

function 建环境(选项: 建环境选项 = {}) {
  const 协调器 = 建假协调器()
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

  const deps: 文档语音控制器依赖 = {
    path: 路径,
    ownerId: 所有者,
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
  if (选项.onSessionChange !== undefined) {
    deps.onSessionChange = (session) => {
      会话回调.push(session)
      选项.onSessionChange?.(session)
    }
  }
  if (选项.store !== undefined) deps.store = 选项.store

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
  for (let i = 0; i < 10; i++) await Promise.resolve()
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

  test("[FR-005][FR-025] 双人/审讯自然收尾不触发单人口述校对、不调用分离/整理接口", async () => {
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
      expect(取语音会话(路径)).toBe(undefined)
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

      // 下一次录音生成新 ID，旧令牌作废。
      env.voice.enterPhase("idle")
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

  test("[FR-021] 取消/清空/生命周期/卸载/错误均清理 sessionId 与待处理会话", () => {
    // 取消
    const 取消 = 建环境({ mode: "dialogue" })
    开始录音(取消)
    expect(取消.controller.sessionId()).toBeTruthy()
    取消.controller.cancelRecording()
    expect(取消.controller.sessionId()).toBe(undefined)
    expect(取消.voice.deps.diarizationSessionId?.()).toBe(undefined)
    expect(取消.controller.beginSessionTask()).toBe(undefined)

    // 清空
    const 清空 = 建环境({ mode: "dialogue" })
    开始录音(清空)
    清空.voice.final("待清空")
    expect(清空.controller.sessionId()).toBeTruthy()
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
    expect(env.controller.session()).toBe(undefined)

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
    生命周期环境.controller.cancelForLifecycle()
    expect(生命周期环境.controller.isSessionTaskCurrent(生命周期令牌)).toBe(false)
    expect(
      生命周期环境.controller.commitSession(生命周期令牌!, 造会话("dialogue", { rawStatus: "ready" })),
    ).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)

    // 新录音
    const 新录环境 = await 准备停止后的会话()
    const 旧录制令牌 = 新录环境.controller.beginSessionTask()
    expect(旧录制令牌).toBeTruthy()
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
    // 停止后（空闲）用户编辑主文本：作废尚未落地/在途的会话结果。
    env.controller.userEditedText("用户改写")
    expect(env.controller.isSessionTaskCurrent(令牌)).toBe(false)
    expect(env.controller.commitSession(令牌!, 造会话("dialogue", { rawStatus: "ready" }))).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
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
