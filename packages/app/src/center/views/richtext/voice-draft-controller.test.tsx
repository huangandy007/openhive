import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { VoiceModelRef } from "@/voice/model-source"
import type { ProofreadApi, ProofreadOutcome, ProofreadRequest } from "@/voice/proofread-api"
import type { VoicePhase, VoiceProofreadStatus, VoiceState } from "@/voice/types"
import type { VoiceDraft } from "./voice-draft-store"
import { 清空全部语音草稿, 取语音草稿, 设语音草稿校对, 设语音草稿文本 } from "./voice-draft-store"
import { 创建文档语音控制器, type 文档语音控制器依赖, type 文档语音草稿存储 } from "./voice-draft-controller"
import { 拆分校对分段 } from "./voice-proofread-chunks"

/**
 * 文档语音控制器核心（030 T008 / T011 / T014 / 契约 §5 / FR-005~007/009~012/015/016/019/020）。
 *
 * 全部用替身：假 `createVoiceController`、假 coordinator、假草稿 store、假 `draftView`、
 * 可控假 `ProofreadApi` 与 `applyInsert` 探针。不碰真实麦克风 / 定时器 / 音频；
 * 插入链路只断控制器编排（正文写入归 `voice-richtext.test.tsx`）。
 *
 * 控制器与真实 store 都在**模块求值期**建 signal；写成 `.tsx` 后由浏览器条件组件测试
 * （`bun run test:components`）运行，默认拿到 Solid 客户端构建（`LEARNINGS #009-02`），
 * 不再用进程级 `mock.module` 重映射泄漏到后续单测。
 */

const 路径 = "docs/note.md"
const 所有者 = "document:docs/note.md#1"

interface 假选区 {
  start: number
  end: number
}

interface 假语音控制器 extends VoiceController {
  deps: VoiceControllerDeps
  calls: { toggle: number; cancel: number; dispose: number }
  setElapsed(ms: number): void
  enterPhase(phase: VoicePhase, error?: string): void
  fail(key: string, outcome?: "error" | "idle"): void
  final(text: string): void
  partial(stable: string, volatile: string): void
}

/** 与 T004 状态机形状对齐的假 controller：toggle 走 idle→requesting_permission / recording→finalizing / error→idle。 */
function 建假语音控制器(deps: VoiceControllerDeps): 假语音控制器 {
  let phase: VoicePhase = "idle"
  let error: string | undefined
  let elapsed = 0
  const calls = { toggle: 0, cancel: 0, dispose: 0 }
  const state = (): VoiceState => (error === undefined ? { phase } : { phase, error })
  const setPhase = (next: VoicePhase, nextError?: string) => {
    phase = next
    error = nextError
    deps.onStateChange?.(state())
  }

  const 控制器: 假语音控制器 = {
    deps,
    calls,
    state,
    elapsedMs: () => elapsed,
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
    setElapsed(ms) {
      elapsed = ms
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
  return 控制器
}

interface 假草稿存储 {
  map: Map<string, VoiceDraft>
  store: 文档语音草稿存储
}

/** 按 T005 契约语义建的假 store：空文本 + idle 删除；校对 setter 对缺失路径无操作。 */
function 建假草稿存储(): 假草稿存储 {
  const map = new Map<string, VoiceDraft>()
  const tokens = new Map<string, number>()
  let tokenSeq = 0
  const store: 文档语音草稿存储 = {
    get: (path) => map.get(path),
    setText(path, text) {
      const 旧 = map.get(path)
      const 状态 = 旧?.proofread ?? { status: "idle" }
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
        proofread: progress === undefined ? { status } : { status, progress: { done: progress.done, total: progress.total } },
      })
    },
    clear(path) {
      map.delete(path)
    },
    proofreadToken(path) {
      return tokens.get(path) ?? 0
    },
    bumpProofreadToken(path) {
      const 新 = ++tokenSeq
      tokens.set(path, 新)
      return 新
    },
  }
  return { map, store }
}

interface 假协调器 {
  coordinator: VoiceCaptureCoordinator
  calls: { isBlocked: string[]; tryAcquire: string[]; release: string[] }
  owner(): string | undefined
  setOwner(owner: string | undefined): void
  setForceAcquireFail(force: boolean): void
}

function 建假协调器(): 假协调器 {
  let current: string | undefined
  let forceAcquireFail = false
  const calls = { isBlocked: [] as string[], tryAcquire: [] as string[], release: [] as string[] }

  return {
    calls,
    owner: () => current,
    setOwner(next) {
      current = next
    },
    setForceAcquireFail(force) {
      forceAcquireFail = force
    },
    coordinator: {
      activeOwner: () => current,
      isBlocked(candidate) {
        calls.isBlocked.push(candidate)
        return current !== undefined && current !== candidate
      },
      tryAcquire(candidate) {
        calls.tryAcquire.push(candidate)
        if (forceAcquireFail) return false
        if (current === undefined) {
          current = candidate
          return true
        }
        return current === candidate
      },
      release(candidate) {
        calls.release.push(candidate)
        if (current === candidate) current = undefined
      },
    },
  }
}

function 建假选区视图() {
  let 选区: 假选区 | undefined
  const setCalls: 假选区[] = []
  let scrollCount = 0
  let getCount = 0

  return {
    view: {
      getSelection: () => {
        getCount++
        return 选区 === undefined ? undefined : { ...选区 }
      },
      setSelection: (range: 假选区) => {
        setCalls.push({ ...range })
        选区 = { ...range }
      },
      scrollToEnd: () => {
        scrollCount++
      },
    },
    setSelection(range: 假选区 | undefined) {
      选区 = range === undefined ? undefined : { ...range }
    },
    selection: () => (选区 === undefined ? undefined : { ...选区 }),
    setCalls,
    scrollCount: () => scrollCount,
    getCount: () => getCount,
  }
}

interface 建环境选项 {
  注入草稿存储?: boolean
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  applyInsert?: (text: string) => boolean
  /** 测试替身底层控制器（默认用 `建假语音控制器`）；用于钉「底层不回调 onStateChange」等边界。 */
  底层控制器?: (deps: VoiceControllerDeps) => VoiceController
}

type 建环境结果 = {
  controller: ReturnType<typeof 创建文档语音控制器>
  store: ReturnType<typeof 建假草稿存储>
  coordinator: ReturnType<typeof 建假协调器>
  draftView: ReturnType<typeof 建假选区视图>
  toast: string[]
  inserted: string[]
  proofreadCalls: ProofreadRequest[]
}

/** 注入底层控制器时没有 `建假语音控制器` 实例，`voice` 如实为 `undefined`。 */
function 建环境(选项: 建环境选项 & { 底层控制器: NonNullable<建环境选项["底层控制器"]> }): 建环境结果 & {
  voice: 假语音控制器 | undefined
}
function 建环境(选项?: Omit<建环境选项, "底层控制器">): 建环境结果 & { voice: 假语音控制器 }
function 建环境(选项: 建环境选项 = {}) {
  const store = 建假草稿存储()
  const coordinator = 建假协调器()
  const draftView = 建假选区视图()
  const toast: string[] = []
  const inserted: string[] = []
  const proofreadCalls: ProofreadRequest[] = []
  let voice: 假语音控制器 | undefined

  const createVoiceController = (deps: VoiceControllerDeps): VoiceController => {
    if (选项.底层控制器) return 选项.底层控制器(deps)
    voice = 建假语音控制器(deps)
    return voice
  }

  const deps: 文档语音控制器依赖 = {
    path: 路径,
    ownerId: 所有者,
    coordinator: coordinator.coordinator,
    createVoiceController,
    proofreadApi: 选项.proofreadApi ?? {
      async proofread(input) {
        proofreadCalls.push(input)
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
    draftView: draftView.view,
  }
  if (选项.注入草稿存储 !== false) deps.store = store.store

  const controller = 创建文档语音控制器(deps)
  if (!选项.底层控制器 && !voice) throw new Error("假 controller 未被创建")
  return { controller, voice, store, coordinator, draftView, toast, inserted, proofreadCalls }
}

const 测试模型: VoiceModelRef = { providerID: "provider-a", modelID: "model-a" }

interface 假校对接口 {
  api: ProofreadApi
  requests: ProofreadRequest[]
  resolve(index: number, outcome: ProofreadOutcome): void
  reject(index: number, reason?: unknown): void
}

/** 手动落定的假校对 API：请求挂起直到测试调用 resolve/reject，用于钉竞态。 */
function 建假校对接口(): 假校对接口 {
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

/** 排空微任务：自然收尾的校对触发延迟到微任务（等同步 onError 置抑制）。 */
async function 冲刷微任务() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** 从已有草稿起跑「开始录音 → 追加 final → 自然收尾」并等到校对请求发出。 */
async function 起校对(文本: string, 选项: Omit<建环境选项, "proofreadApi" | "currentModel" | "底层控制器"> = {}) {
  const api = 建假校对接口()
  const env = 建环境({ ...选项, proofreadApi: api.api, currentModel: () => 测试模型 })
  env.store.map.set(路径, { text: 文本, proofread: { status: "idle" } })
  env.controller.toggleRecording()
  env.voice.enterPhase("recording")
  env.voice.enterPhase("finalizing")
  env.voice.enterPhase("idle")
  await 冲刷微任务()
  expect(api.requests.length).toBe(1)
  expect(env.store.map.get(路径)?.proofread.status).toBe("checking")
  return { env, api }
}

beforeEach(() => {
  清空全部语音草稿()
})

afterEach(() => {
  清空全部语音草稿()
})

describe("话筒乒乓与采集权 [FR-005][FR-017]", () => {
  test("[FR-005] 开始录音：未占用时获取 owner 并调用 controller.toggle", () => {
    const env = 建环境()
    expect(env.controller.blocked()).toBe(false)
    expect(env.controller.state()).toEqual({ phase: "idle" })

    env.controller.toggleRecording()

    expect(env.coordinator.owner()).toBe(所有者)
    expect(env.coordinator.calls.tryAcquire).toEqual([所有者])
    expect(env.voice.calls.toggle).toBe(1)
    expect(env.controller.state()).toEqual({ phase: "requesting_permission" })
    expect(env.controller.blocked()).toBe(false)
  })

  test("[FR-005] 再次点击结束录音：recording → finalizing，保持 owner、不重复获取", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    expect(env.coordinator.owner()).toBe(所有者)

    env.controller.toggleRecording()

    expect(env.voice.calls.toggle).toBe(2)
    expect(env.controller.state()).toEqual({ phase: "finalizing" })
    expect(env.coordinator.owner()).toBe(所有者)
    expect(env.coordinator.calls.tryAcquire).toEqual([所有者])
    expect(env.coordinator.calls.release).toEqual([])
  })

  test("[FR-005] requesting_permission / connecting / finalizing 下 toggleRecording 忽略", () => {
    for (const phase of ["requesting_permission", "connecting", "finalizing"] as const) {
      const env = 建环境()
      env.controller.toggleRecording()
      env.voice.enterPhase(phase)
      const toggleBefore = env.voice.calls.toggle
      const acquireBefore = env.coordinator.calls.tryAcquire.length

      env.controller.toggleRecording()

      expect(env.voice.calls.toggle).toBe(toggleBefore)
      expect(env.coordinator.calls.tryAcquire.length).toBe(acquireBefore)
      expect(env.coordinator.owner()).toBe(所有者)
    }
  })

  test("[FR-017] 被其他入口占用：blocked() 为 true，toggleRecording 不 acquire 也不 toggle", () => {
    const env = 建环境()
    env.coordinator.setOwner("prompt")
    expect(env.controller.blocked()).toBe(true)

    env.controller.toggleRecording()

    expect(env.voice.calls.toggle).toBe(0)
    expect(env.coordinator.calls.tryAcquire).toEqual([])
    expect(env.coordinator.owner()).toBe("prompt")
  })

  test("[FR-017] tryAcquire 失败：不调用 toggle，也不改动既有校对状态", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧稿", proofread: { status: "corrected" } })
    env.coordinator.setForceAcquireFail(true)

    env.controller.toggleRecording()

    expect(env.voice.calls.toggle).toBe(0)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.store.map.get(路径)).toEqual({ text: "旧稿", proofread: { status: "corrected" } })
    expect(env.coordinator.calls.tryAcquire).toEqual([所有者])
  })

  test("[FR-005] 自然收尾 finalizing→idle 释放 owner，不重新进入 controller", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    expect(env.coordinator.owner()).toBe(所有者)

    env.voice.enterPhase("idle")

    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.voice.calls.toggle).toBe(1)
    expect(env.voice.calls.cancel).toBe(0)
    expect(env.voice.calls.dispose).toBe(0)
  })

  test("[FR-005] state() 与 elapsedMs() 跟随 controller", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.setElapsed(2500)
    expect(env.controller.state()).toEqual({ phase: "recording" })
    expect(env.controller.elapsedMs()).toBe(2500)

    env.voice.enterPhase("finalizing")
    env.voice.setElapsed(3000)
    expect(env.controller.state()).toEqual({ phase: "finalizing" })
    expect(env.controller.elapsedMs()).toBe(3000)

    env.voice.enterPhase("idle")
    expect(env.controller.state()).toEqual({ phase: "idle" })
  })

  test("[FR-005] preview() 同步 onPreview；取消或回到 idle 后清空", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.partial("稳定", "波动")
    expect(env.controller.preview()).toEqual({ stable: "稳定", volatile: "波动" })

    env.controller.cancelRecording()
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })

    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.partial("甲", "乙")
    env.voice.enterPhase("idle")
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
  })
})

describe("失败与重试 [FR-019]", () => {
  test("[FR-019] onError：toast key、释放 owner、清预览、保留草稿；重试先 dismiss 再启动", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已识别")
    env.voice.partial("稳定", "波动")

    env.voice.fail("voice.error.network")

    expect(env.toast).toEqual(["voice.error.network"])
    expect(env.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })
    expect(env.inserted).toEqual([])

    env.controller.toggleRecording()

    // error→idle dismiss + idle→requesting_permission start
    expect(env.voice.calls.toggle).toBe(3)
    expect(env.controller.state()).toEqual({ phase: "requesting_permission" })
    expect(env.coordinator.owner()).toBe(所有者)
    expect(env.toast).toEqual(["voice.error.network"])
    expect(env.store.map.get(路径)?.text).toBe("已识别")
  })

  test("[FR-019] idle 落点失败（会话超时）：同样 toast、释放 owner 并保留草稿", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已识别")

    env.voice.fail("voice.error.sessionTimeout", "idle")

    expect(env.toast).toEqual(["voice.error.sessionTimeout"])
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.store.map.get(路径)?.text).toBe("已识别")
    expect(env.inserted).toEqual([])
  })
})

describe("重新开始录音重置校对 [FR-006]", () => {
  test("[FR-006] 非 idle 校对状态一律回到 idle，草稿文本保留", () => {
    const 状态集: VoiceProofreadStatus[] = ["checking", "corrected", "skipped", "failed", "unavailable"]
    for (const 状态 of 状态集) {
      const env = 建环境()
      env.store.map.set(路径, { text: "旧稿", proofread: { status: 状态 } })

      env.controller.toggleRecording()

      expect(env.store.map.get(路径)).toEqual({ text: "旧稿", proofread: { status: "idle" } })
      expect(env.voice.calls.toggle).toBe(1)
      expect(env.coordinator.owner()).toBe(所有者)
    }
  })

  test("[FR-006] 空文本 + 非 idle 状态：开始录音时不留下 {text:'', idle} 残影", () => {
    for (const 状态 of ["checking", "corrected"] as const) {
      const env = 建环境()
      env.store.map.set(路径, { text: "", proofread: { status: 状态 } })

      env.controller.toggleRecording()

      expect(env.store.map.get(路径)).toBe(undefined)
    }
  })
})

describe("final 追加与选区 [FR-005][FR-006]", () => {
  test("[FR-005] final 追加到 store 文本末尾，不覆盖已有内容、不触碰正文", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧文", proofread: { status: "idle" } })

    env.voice.final("第一句")
    env.voice.final("第二句")

    expect(env.store.map.get(路径)).toEqual({ text: "旧文第一句第二句", proofread: { status: "idle" } })
    expect(env.inserted).toEqual([])
  })

  test("[FR-006] 选区折叠于旧末尾：跟随新末尾并 scrollToEnd", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧文", proofread: { status: "idle" } })
    env.draftView.setSelection({ start: 2, end: 2 })

    env.voice.final("新句")

    expect(env.store.map.get(路径)?.text).toBe("旧文新句")
    expect(env.draftView.selection()).toEqual({ start: 4, end: 4 })
    expect(env.draftView.setCalls).toEqual([{ start: 4, end: 4 }])
    expect(env.draftView.scrollCount()).toBe(1)
  })

  test("[FR-006] 选区不在旧末尾：保持原选区，仍 scrollToEnd", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧文", proofread: { status: "idle" } })
    env.draftView.setSelection({ start: 0, end: 0 })

    env.voice.final("新句")

    expect(env.store.map.get(路径)?.text).toBe("旧文新句")
    expect(env.draftView.selection()).toEqual({ start: 0, end: 0 })
    expect(env.draftView.setCalls).toEqual([{ start: 0, end: 0 }])
    expect(env.draftView.scrollCount()).toBe(1)
  })

  test("[FR-006] 非折叠选区（即使 end 在旧末尾）也保持原区间", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧文", proofread: { status: "idle" } })
    env.draftView.setSelection({ start: 0, end: 2 })

    env.voice.final("新句")

    expect(env.store.map.get(路径)?.text).toBe("旧文新句")
    expect(env.draftView.selection()).toEqual({ start: 0, end: 2 })
    expect(env.draftView.setCalls).toEqual([{ start: 0, end: 2 }])
    expect(env.draftView.scrollCount()).toBe(1)
  })

  test("[FR-006] 取不到选区时不写选区，仅追加文本并 scrollToEnd", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "旧文", proofread: { status: "idle" } })
    env.draftView.setSelection(undefined)

    env.voice.final("甲乙")

    expect(env.store.map.get(路径)?.text).toBe("旧文甲乙")
    expect(env.draftView.setCalls).toEqual([])
    expect(env.draftView.scrollCount()).toBe(1)
  })
})

describe("输入法组合 [FR-006]", () => {
  test("[FR-006] 组合期间 final 暂存：不写 store、不动选区、不滚动", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "前", proofread: { status: "idle" } })
    env.draftView.setSelection({ start: 1, end: 1 })

    env.controller.setComposing(true)
    env.voice.final("甲")
    env.voice.final("乙")

    expect(env.store.map.get(路径)?.text).toBe("前")
    expect(env.draftView.setCalls).toEqual([])
    expect(env.draftView.scrollCount()).toBe(0)
  })

  test("[FR-006] 组合结束按到达顺序 flush 到末尾，选区跟随新末尾并滚动", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "前", proofread: { status: "idle" } })
    env.draftView.setSelection({ start: 1, end: 1 })

    env.controller.setComposing(true)
    env.voice.final("甲")
    env.voice.final("乙")
    env.controller.setComposing(false)

    expect(env.store.map.get(路径)?.text).toBe("前甲乙")
    expect(env.draftView.selection()).toEqual({ start: 3, end: 3 })
    expect(env.draftView.setCalls.at(-1)).toEqual({ start: 3, end: 3 })
    expect(env.draftView.scrollCount()).toBeGreaterThan(0)
  })

  test("[FR-006] 队列为空时结束组合无操作", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "前", proofread: { status: "idle" } })

    env.controller.setComposing(false)

    expect(env.store.map.get(路径)?.text).toBe("前")
    expect(env.draftView.setCalls).toEqual([])
    expect(env.draftView.scrollCount()).toBe(0)
  })
})

describe("预览条取消 [FR-007]", () => {
  test("[FR-007] 保留已入文本框 final、丢弃 pending、释放 owner、清预览、定稿中取消不触发校对/正文", async () => {
    // 定稿中取消：fake cancel 会把 finalizing→idle 推给 onStateChange；必须被抑制，不能被当成自然收尾。
    const env = 建环境({ currentModel: () => 测试模型 })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已定稿")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")
    env.voice.enterPhase("finalizing")

    env.controller.cancelRecording()
    await 冲刷微任务()

    expect(env.voice.calls.cancel).toBe(1)
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已定稿", proofread: { status: "idle" } })
    expect(env.inserted).toEqual([])
    expect(env.proofreadCalls).toEqual([])

    const 选区写入数 = env.draftView.setCalls.length
    const 滚动数 = env.draftView.scrollCount()
    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)?.text).toBe("已定稿")
    expect(env.draftView.setCalls.length).toBe(选区写入数)
    expect(env.draftView.scrollCount()).toBe(滚动数)
    expect(env.proofreadCalls).toEqual([])
  })

  test("[FR-007] 取消后再次录音继续追加到已有内容之后", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("第一段")
    env.controller.cancelRecording()

    env.controller.toggleRecording()
    expect(env.coordinator.owner()).toBe(所有者)
    env.voice.enterPhase("recording")
    env.voice.final("第二段")

    expect(env.store.map.get(路径)?.text).toBe("第一段第二段")
    expect(env.inserted).toEqual([])
  })
})

describe("清空 [FR-012]", () => {
  test("[FR-012] 录音中清空：删草稿与状态、清 pending、不动正文，继续录音且不释放 owner", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("第一段")
    env.store.map.set(路径, { text: "第一段", proofread: { status: "checking" } })
    env.controller.setComposing(true)
    env.voice.final("暂存")

    env.controller.clear()

    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.inserted).toEqual([])
    expect(env.coordinator.owner()).toBe(所有者)
    expect(env.coordinator.calls.release).toEqual([])
    expect(env.voice.calls.cancel).toBe(0)
    expect(env.controller.state()).toEqual({ phase: "recording" })

    env.controller.setComposing(false)
    expect(env.store.map.get(路径)).toBe(undefined)

    env.voice.final("第二段")
    expect(env.store.map.get(路径)).toEqual({ text: "第二段", proofread: { status: "idle" } })
  })

  test("[FR-012] 未录音时清空：删除草稿，不触碰正文与采集权/controller", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "草稿", proofread: { status: "corrected" } })

    env.controller.clear()

    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.inserted).toEqual([])
    expect(env.voice.calls.cancel).toBe(0)
    expect(env.voice.calls.toggle).toBe(0)
    expect(env.coordinator.calls.tryAcquire).toEqual([])
    expect(env.coordinator.calls.release).toEqual([])
    expect(env.coordinator.owner()).toBe(undefined)
  })
})

describe("人工编辑 [FR-006]", () => {
  test("[FR-006] 写入 store 文本，并把任意非 idle 校对状态重置为 idle", () => {
    const 状态集: VoiceProofreadStatus[] = ["idle", "checking", "corrected", "skipped", "failed", "unavailable"]
    for (const 状态 of 状态集) {
      const env = 建环境()
      env.store.map.set(路径, { text: "原稿", proofread: { status: 状态 } })

      env.controller.userEditedText("人工改")

      expect(env.store.map.get(路径)).toEqual({ text: "人工改", proofread: { status: "idle" } })
      expect(env.inserted).toEqual([])
    }
  })

  test("[FR-006] 手动编辑为空：非 idle 状态条目直接删除，不留空 idle 残影（真实 store）", () => {
    for (const 状态 of ["checking", "corrected", "skipped", "failed", "unavailable"] as const) {
      清空全部语音草稿()
      设语音草稿文本(路径, "已校对稿")
      设语音草稿校对(路径, 状态)
      const env = 建环境({ 注入草稿存储: false })

      env.controller.userEditedText("")

      expect(取语音草稿(路径)).toBe(undefined)
    }

    // 状态 idle 下编辑为空：store 自己删条目
    清空全部语音草稿()
    设语音草稿文本(路径, "旧稿")
    const idle环境 = 建环境({ 注入草稿存储: false })
    idle环境.controller.userEditedText("")
    expect(取语音草稿(路径)).toBe(undefined)

    // 原本就是空文本 + checking（T005 允许保留的形态）：编辑为空也要清掉，不留空 idle
    清空全部语音草稿()
    设语音草稿文本(路径, "临时")
    设语音草稿校对(路径, "checking")
    设语音草稿文本(路径, "")
    expect(取语音草稿(路径)).toEqual({ text: "", proofread: { status: "checking" } })
    const 空稿环境 = 建环境({ 注入草稿存储: false })
    空稿环境.controller.userEditedText("")
    expect(取语音草稿(路径)).toBe(undefined)
  })
})

describe("生命周期与销毁 [FR-016]", () => {
  test("[FR-016] cancelForLifecycle：取消录音、释放 owner、清 pending/预览，保留草稿，定稿中切换不触发校对", async () => {
    const env = 建环境({ currentModel: () => 测试模型 })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已入")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")
    env.voice.enterPhase("finalizing")

    env.controller.cancelForLifecycle()
    await 冲刷微任务()

    expect(env.voice.calls.cancel).toBe(1)
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "idle" } })
    expect(env.inserted).toEqual([])
    expect(env.proofreadCalls).toEqual([])

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)?.text).toBe("已入")
    expect(env.proofreadCalls).toEqual([])
  })

  test("[FR-016] cancelForLifecycle：已完成状态保留；checking→idle；空 checking 不留残影", () => {
    for (const 状态 of ["corrected", "skipped", "failed", "unavailable"] as const) {
      const env = 建环境()
      env.store.map.set(路径, { text: "已校对", proofread: { status: 状态 } })

      env.controller.cancelForLifecycle()

      expect(env.store.map.get(路径)).toEqual({ text: "已校对", proofread: { status: 状态 } })
    }

    const 在途 = 建环境()
    在途.store.map.set(路径, { text: "在途", proofread: { status: "checking" } })
    在途.controller.cancelForLifecycle()
    expect(在途.store.map.get(路径)).toEqual({ text: "在途", proofread: { status: "idle" } })

    const 空在途 = 建环境()
    空在途.store.map.set(路径, { text: "", proofread: { status: "checking" } })
    空在途.controller.cancelForLifecycle()
    expect(空在途.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-016] dispose：调用 dispose、释放 owner、清 pending/预览，保留文本与已完成状态，定稿中卸载不触发校对", async () => {
    const env = 建环境({ currentModel: () => 测试模型 })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已入")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")
    env.voice.enterPhase("finalizing")
    env.store.map.set(路径, { text: "已入", proofread: { status: "corrected" } })

    env.controller.dispose()
    await 冲刷微任务()

    expect(env.voice.calls.dispose).toBe(1)
    expect(env.voice.calls.cancel).toBe(0)
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "corrected" } })
    expect(env.inserted).toEqual([])
    expect(env.proofreadCalls).toEqual([])

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)?.text).toBe("已入")
    expect(env.proofreadCalls).toEqual([])

    // 幂等：重复 dispose 不抛错、不破坏已保留草稿
    expect(() => env.controller.dispose()).not.toThrow()
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "corrected" } })
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.proofreadCalls).toEqual([])
  })

  test("[FR-016] dispose：checking→idle，其它已完成状态保留", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "在途", proofread: { status: "checking" } })

    env.controller.dispose()

    expect(env.store.map.get(路径)).toEqual({ text: "在途", proofread: { status: "idle" } })
  })

  test("[FR-016] 生命周期显式释放 owner：底层控制器 cancel/dispose 不回调状态时也不泄漏采集权", () => {
    for (const 动作 of ["cancelForLifecycle", "dispose"] as const) {
      const 底层: VoiceController = {
        toggle() {},
        cancel() {},
        dispose() {},
        state: () => ({ phase: "idle" }),
        elapsedMs: () => 0,
        droppedFrames: () => 0,
      }
      const env = 建环境({ 底层控制器: () => 底层 })
      env.controller.toggleRecording()
      expect(env.coordinator.owner()).toBe(所有者)

      env.controller[动作]()

      expect(env.coordinator.owner()).toBe(undefined)
    }
  })

  test("[FR-016] 生命周期重置输入法组合态：丢弃待定稿后，未收到 compositionend 的后续 final 直接入草稿", () => {
    for (const 动作 of ["cancelForLifecycle", "dispose"] as const) {
      const env = 建环境()
      env.controller.toggleRecording()
      env.voice.enterPhase("recording")
      env.controller.setComposing(true)
      env.voice.final("暂存")
      expect(env.store.map.get(路径)).toBe(undefined)

      env.controller[动作]()
      // 不调用 setComposing(false)：生命周期已取消组合会话并丢弃组合队列。
      env.voice.final("切换后")

      expect(env.store.map.get(路径)).toEqual({ text: "切换后", proofread: { status: "idle" } })
    }
  })
})

describe("自动校对触发 [FR-009]", () => {
  test("[FR-009] 自然收尾：对当前文本框全文（含既有文本与人工编辑）发起一次校对，不占用采集权", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "既有", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.userEditedText("既有+人工")
    env.voice.final("+语音")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")

    expect(env.coordinator.owner()).toBe(undefined)
    await 冲刷微任务()

    expect(api.requests).toEqual([
      { text: "既有+人工+语音", providerID: 测试模型.providerID, modelID: 测试模型.modelID },
    ])
    expect(env.store.map.get(路径)).toEqual({ text: "既有+人工+语音", proofread: { status: "checking" } })
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.inserted).toEqual([])

    api.resolve(0, { kind: "ok", text: "校对后全文", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "校对后全文", proofread: { status: "corrected" } })
    expect(env.inserted).toEqual([])
  })

  test("[FR-009] 仅 finalizing→idle 自然收尾触发：recording→idle 不校对", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "草稿", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "草稿", proofread: { status: "idle" } })
  })

  test("[FR-009] 空草稿或仅空白草稿：不发起请求、不改文本、不显示校对状态（含无模型）", async () => {
    for (const 文本 of [undefined, "  \n\t "] as const) {
      const api = 建假校对接口()
      const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
      if (文本 !== undefined) env.store.map.set(路径, { text: 文本, proofread: { status: "idle" } })
      env.controller.toggleRecording()
      env.voice.enterPhase("recording")
      env.voice.enterPhase("finalizing")
      env.voice.enterPhase("idle")
      await 冲刷微任务()

      expect(api.requests).toEqual([])
      expect(env.store.map.get(路径)).toEqual(
        文本 === undefined ? undefined : { text: 文本, proofread: { status: "idle" } },
      )
    }

    // 空/空白优先于「无模型」：不得显示 unavailable。
    const 无模型api = 建假校对接口()
    const 无模型env = 建环境({ proofreadApi: 无模型api.api, currentModel: () => undefined })
    无模型env.store.map.set(路径, { text: "   ", proofread: { status: "idle" } })
    无模型env.controller.toggleRecording()
    无模型env.voice.enterPhase("recording")
    无模型env.voice.enterPhase("finalizing")
    无模型env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(无模型api.requests).toEqual([])
    expect(无模型env.store.map.get(路径)).toEqual({ text: "   ", proofread: { status: "idle" } })
  })

  test("[FR-009] 组合队列未清空：自然收尾等待 flush 后按全文校对一次", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "前", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.final("甲")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(env.coordinator.owner()).toBe(undefined)
    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "前", proofread: { status: "idle" } })

    env.controller.setComposing(false)
    await 冲刷微任务()

    expect(env.store.map.get(路径)?.text).toBe("前甲")
    expect(api.requests.map((r) => r.text)).toEqual(["前甲"])
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")

    api.resolve(0, { kind: "ok", text: "前甲（校）", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "前甲（校）", proofread: { status: "corrected" } })
  })

  test("[FR-009] 组合队列为空时自然收尾立即校对；随后 compositionend 不重复校对", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "完整稿", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()
    expect(api.requests.length).toBe(1)

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(api.requests.length).toBe(1)
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")
  })

  test("[FR-009] 再次录音后再关闭：重新对当前全文校对并可再次替换", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "第一段", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()
    expect(api.requests.map((r) => r.text)).toEqual(["第一段"])
    api.resolve(0, { kind: "ok", text: "第一段（校）", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "第一段（校）", proofread: { status: "corrected" } })

    env.controller.toggleRecording()
    expect(env.store.map.get(路径)).toEqual({ text: "第一段（校）", proofread: { status: "idle" } })
    env.voice.enterPhase("recording")
    env.voice.final("第二段")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(api.requests.map((r) => r.text)).toEqual(["第一段", "第一段（校）第二段"])
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")
    api.resolve(1, { kind: "ok", text: "最终稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "最终稿", proofread: { status: "corrected" } })
  })

  test("[FR-009] 定稿中清空：自然收尾不触发校对，草稿保持清空", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("将被清空")
    env.voice.enterPhase("finalizing")
    env.controller.clear()
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.inserted).toEqual([])
  })

  test("[FR-009][FR-012] 录音中清空后继续识别：后续 final 从空文本追加，自然收尾照常校对全文", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "旧草稿", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("被清空")
    env.controller.clear()
    env.voice.final("新内容")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(env.store.map.get(路径)?.text).toBe("新内容")
    expect(api.requests).toEqual([
      { text: "新内容", providerID: 测试模型.providerID, modelID: 测试模型.modelID },
    ])
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")

    api.resolve(0, { kind: "ok", text: "新内容（校）", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "新内容（校）", proofread: { status: "corrected" } })
  })

  test("[FR-009][FR-011] 自然收尾已排队微任务时清空：旧触发作废、不发起校对", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "待校对", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    env.controller.clear()
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-009][FR-019] 定稿中失败（error / idle 落点，onStateChange 早于 onError）：不触发校对，保留草稿并提示", async () => {
    for (const 落点 of ["error", "idle"] as const) {
      const api = 建假校对接口()
      const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
      env.controller.toggleRecording()
      env.voice.enterPhase("recording")
      env.voice.final("已识别")
      env.voice.enterPhase("finalizing")
      const key = 落点 === "error" ? "voice.error.network" : "voice.error.sessionTimeout"
      env.voice.fail(key, 落点)
      await 冲刷微任务()

      expect(api.requests).toEqual([])
      expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })
      expect(env.toast).toEqual([key])
      expect(env.coordinator.owner()).toBe(undefined)
      expect(env.controller.state().phase).toBe(落点)
    }
  })
})

describe("校对模型与请求内容 [FR-010][FR-020]", () => {
  test("[FR-010][FR-020] 模型取自注入的 currentModel（收尾时实时解析），请求只含草稿全文与 provider/model", async () => {
    const api = 建假校对接口()
    let 模型: VoiceModelRef | undefined = { providerID: "p-a", modelID: "m-a" }
    let 读取次数 = 0
    const env = 建环境({
      proofreadApi: api.api,
      currentModel: () => {
        读取次数++
        return 模型
      },
    })
    env.store.map.set(路径, { text: "第一行\n第二行", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    模型 = { providerID: "p-b", modelID: "m-b" }
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(读取次数).toBeGreaterThan(0)
    expect(api.requests).toEqual([{ text: "第一行\n第二行", providerID: "p-b", modelID: "m-b" }])
    expect(Object.keys(api.requests[0]).sort()).toEqual(["modelID", "providerID", "text"])
    expect(env.inserted).toEqual([])
  })

  test("[FR-010] 无可用模型：不发起请求、保留原文、显示 unavailable", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => undefined })
    env.store.map.set(路径, { text: "原文保留", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "原文保留", proofread: { status: "unavailable" } })
  })

  test("[FR-010] 模型解析抛错按无模型处理：不抛错、不发起请求、保留原文并 unavailable", async () => {
    const api = 建假校对接口()
    const env = 建环境({
      proofreadApi: api.api,
      currentModel: () => {
        throw new Error("model source failed")
      },
    })
    env.store.map.set(路径, { text: "原文保留", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "原文保留", proofread: { status: "unavailable" } })
  })
})

describe("校对结果与竞态 [FR-011]", () => {
  test("[FR-011] corrected：返回修改文本时替换全文并显示已校对", async () => {
    const { env, api } = await 起校对("原稿甲")
    api.resolve(0, { kind: "ok", text: "校对稿乙", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "校对稿乙", proofread: { status: "corrected" } })
    expect(env.inserted).toEqual([])
  })

  test("[FR-011] skipped：corrected=false 或结果与原文相同都保留原文并显示已跳过", async () => {
    const 不改 = await 起校对("原稿")
    不改.api.resolve(0, { kind: "ok", text: "别本", corrected: false })
    await 冲刷微任务()
    expect(不改.env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "skipped" } })

    const 同文 = await 起校对("原稿")
    同文.api.resolve(0, { kind: "ok", text: "原稿", corrected: true })
    await 冲刷微任务()
    expect(同文.env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "skipped" } })
  })

  test("[FR-011] failed：请求失败、抛错、空结果或仅空白结果都保留原文并显示未完成", async () => {
    const 情形: Array<{ 名称: string; 落定: (api: 假校对接口) => void }> = [
      { 名称: "failed", 落定: (api) => api.resolve(0, { kind: "failed" }) },
      { 名称: "throw", 落定: (api) => api.reject(0, new Error("network")) },
      { 名称: "空串", 落定: (api) => api.resolve(0, { kind: "ok", text: "", corrected: true }) },
      { 名称: "空白", 落定: (api) => api.resolve(0, { kind: "ok", text: " \n\t ", corrected: true }) },
      { 名称: "空白且未改", 落定: (api) => api.resolve(0, { kind: "ok", text: "   ", corrected: false }) },
    ]
    for (const { 名称, 落定 } of 情形) {
      const { env, api } = await 起校对(`原文-${名称}`)
      落定(api)
      await 冲刷微任务()

      expect(env.store.map.get(路径)).toEqual({ text: `原文-${名称}`, proofread: { status: "failed" } })
      expect(env.toast).toEqual([])
      expect(env.inserted).toEqual([])
    }
  })

  test("[FR-011] 校对期间用户编辑：旧结果作废、不覆盖当前文本、状态归 idle", async () => {
    const { env, api } = await 起校对("原稿")
    env.controller.userEditedText("用户改")
    expect(env.store.map.get(路径)).toEqual({ text: "用户改", proofread: { status: "idle" } })

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "用户改", proofread: { status: "idle" } })
  })

  test("[FR-011] 校对期间编辑后又改回原文：旧结果仍作废、不覆盖文本、状态归 idle", async () => {
    const { env, api } = await 起校对("原稿")
    env.controller.userEditedText("临时改动")
    env.controller.userEditedText("原稿")
    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
  })

  test("[FR-011] 校对期间清空：旧结果作废、不重建草稿、不留过期状态", async () => {
    const { env, api } = await 起校对("原稿")
    env.controller.clear()
    expect(env.store.map.get(路径)).toBe(undefined)

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-011] 校对期间重新开始录音：旧结果作废、状态归 idle、不覆盖既有文本", async () => {
    const { env, api } = await 起校对("原稿")
    env.controller.toggleRecording()
    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
    expect(env.controller.state().phase).toBe("requesting_permission")
  })

  test("[FR-011] 校对期间取消录音：旧结果作废、状态归 idle", async () => {
    const { env, api } = await 起校对("原稿")
    env.controller.cancelRecording()
    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
  })

  test("[FR-011][FR-016] 校对期间切换文档或卸载：旧结果作废、checking→idle、保留文本", async () => {
    for (const 动作 of ["cancelForLifecycle", "dispose"] as const) {
      const { env, api } = await 起校对("原稿")
      env.controller[动作]()
      expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })

      api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
      await 冲刷微任务()

      expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
    }
  })

  test("[FR-011] 校对期间文本框被外部改动（快照不符）：旧结果作废、不覆盖当前文本、checking 归 idle", async () => {
    const { env, api } = await 起校对("原稿")
    env.store.store.setText(路径, "别处改")
    expect(env.store.map.get(路径)).toEqual({ text: "别处改", proofread: { status: "checking" } })

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()

    expect(env.store.map.get(路径)).toEqual({ text: "别处改", proofread: { status: "idle" } })
  })

  test("[FR-016][FR-011] 校对完成后切换/卸载保留已完成状态，不取消也不重跑", async () => {
    const { env, api } = await 起校对("原稿")
    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "校对稿", proofread: { status: "corrected" } })

    env.controller.cancelForLifecycle()
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "校对稿", proofread: { status: "corrected" } })
    expect(api.requests.length).toBe(1)

    env.controller.dispose()
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "校对稿", proofread: { status: "corrected" } })
    expect(api.requests.length).toBe(1)
  })
})

describe("同路径分屏：共享 store 的校对代次 [FR-011][FR-016]", () => {
  test("[FR-011][FR-016] A 在途校对期间 B 开始录音/编辑/清空：A 的旧回包不得覆盖或改状态", async () => {
    const 情形们 = [
      {
        名称: "B 开始录音",
        动作: (B: ReturnType<typeof 创建文档语音控制器>) => {
          B.toggleRecording()
        },
        断言: (B: ReturnType<typeof 创建文档语音控制器>, 协调器: ReturnType<typeof 建假协调器>) => {
          expect(B.state().phase).toBe("requesting_permission")
          expect(协调器.owner()).toMatch(/^document:docs\/note\.md#/)
        },
        文本: "原稿",
        状态: "idle" as const,
      },
      {
        名称: "B 编辑",
        动作: (B: ReturnType<typeof 创建文档语音控制器>) => {
          B.userEditedText("B 改写")
        },
        断言: (B: ReturnType<typeof 创建文档语音控制器>, 协调器: ReturnType<typeof 建假协调器>) => {
          expect(B.state().phase).toBe("idle")
          expect(协调器.owner()).toBe(undefined)
        },
        文本: "B 改写",
        状态: "idle" as const,
      },
      {
        名称: "B 清空",
        动作: (B: ReturnType<typeof 创建文档语音控制器>) => {
          B.clear()
        },
        断言: (B: ReturnType<typeof 创建文档语音控制器>, 协调器: ReturnType<typeof 建假协调器>) => {
          expect(B.state().phase).toBe("idle")
          expect(协调器.owner()).toBe(undefined)
        },
        文本: undefined,
        状态: undefined,
      },
    ] as const

    for (const 情形 of 情形们) {
      // 真实共享 store（不注入替身）+ 同一协调器，模拟同路径分屏的两个控制器实例。
      清空全部语音草稿()
      设语音草稿文本(路径, "原稿")
      const api = 建假校对接口()
      const 协调器 = 建假协调器()
      const 选区 = 建假选区视图()
      const 造 = (ownerId: string) => {
        let 语音: 假语音控制器 | undefined
        const controller = 创建文档语音控制器({
          path: 路径,
          ownerId,
          coordinator: 协调器.coordinator,
          createVoiceController(deps) {
            语音 = 建假语音控制器(deps)
            return 语音
          },
          proofreadApi: api.api,
          currentModel: () => 测试模型,
          toast: () => {},
          applyInsert: () => true,
          draftView: 选区.view,
        })
        if (!语音) throw new Error("假 controller 未被创建")
        return { controller, voice: 语音 }
      }
      const A = 造(`document:${路径}#A`)
      const B = 造(`document:${路径}#B`)

      // A 自然收尾触发校对（请求挂起），B 与 A 共享 store，但 B 实例有自己的 proofreadGen。
      A.controller.toggleRecording()
      A.voice.enterPhase("recording")
      A.voice.enterPhase("finalizing")
      A.voice.enterPhase("idle")
      await 冲刷微任务()
      expect(api.requests.length, 情形.名称).toBe(1)
      expect(取语音草稿(路径)?.proofread.status, 情形.名称).toBe("checking")

      情形.动作(B.controller)
      情形.断言(B.controller, 协调器)

      api.resolve(0, { kind: "ok", text: "A 的旧校对稿", corrected: true })
      await 冲刷微任务()

      expect(取语音草稿(路径)?.text, 情形.名称).toBe(情形.文本)
      expect(取语音草稿(路径)?.proofread.status, 情形.名称).toBe(情形.状态)
    }
  })
})

describe("插入正文 [FR-015][FR-019]", () => {
  test("[FR-015] 插入成功：调用 applyInsert(当前全文)、清空草稿并返回 true", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "识别结果", proofread: { status: "idle" } })

    expect(env.controller.insert()).toBe(true)

    expect(env.inserted).toEqual(["识别结果"])
    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.toast).toEqual([])
  })

  test("[FR-015][FR-019] 插入失败（返回 false）：保留草稿，toast insertFailed 并返回 false", () => {
    const env = 建环境({ applyInsert: () => false })
    env.store.map.set(路径, { text: "识别结果", proofread: { status: "idle" } })

    expect(env.controller.insert()).toBe(false)

    expect(env.inserted).toEqual(["识别结果"])
    expect(env.store.map.get(路径)).toEqual({ text: "识别结果", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.insertFailed"])
  })

  test("[FR-015][FR-019] applyInsert 抛错：按失败处理，不向调用方抛错，保留草稿并 toast", () => {
    const env = 建环境({
      applyInsert: () => {
        throw new Error("insert boom")
      },
    })
    env.store.map.set(路径, { text: "识别结果", proofread: { status: "corrected" } })

    expect(() => env.controller.insert()).not.toThrow()
    expect(env.inserted).toEqual(["识别结果"])
    expect(env.store.map.get(路径)).toEqual({ text: "识别结果", proofread: { status: "corrected" } })
    expect(env.toast).toEqual(["voice.error.insertFailed"])
  })

  test("[FR-015] 空文本或采集忙碌阶段（授权/连接/录音/定稿）：返回 false，不调用 applyInsert、不 toast、不动草稿", () => {
    for (const 草稿 of [undefined, { text: "", proofread: { status: "idle" as const } }] as const) {
      const env = 建环境()
      if (草稿) env.store.map.set(路径, 草稿)

      expect(env.controller.insert()).toBe(false)
      expect(env.inserted).toEqual([])
      expect(env.toast).toEqual([])
      expect(env.store.map.get(路径)).toEqual(草稿)
    }

    const env = 建环境()
    env.store.map.set(路径, { text: "识别结果", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    expect(env.coordinator.owner()).toBe(所有者)

    for (const 相位 of ["requesting_permission", "connecting", "recording", "finalizing"] as const) {
      env.voice.enterPhase(相位)
      expect(env.controller.state().phase).toBe(相位)
      expect(env.controller.insert()).toBe(false)
      expect(env.coordinator.owner(), `insert() 不得释放采集权（${相位}）`).toBe(所有者)
    }

    expect(env.inserted).toEqual([])
    expect(env.toast).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "识别结果", proofread: { status: "idle" } })
  })

  test("[FR-015] checking 时插入成功：取消在途校对，旧结果不再落库，草稿清空", async () => {
    const { env, api } = await 起校对("原稿")
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")

    expect(env.controller.insert()).toBe(true)

    expect(env.inserted).toEqual(["原稿"])
    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.toast).toEqual([])

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-015][FR-019] checking 时插入失败：checking→idle、旧结果作废、保留原文并 toast", async () => {
    const { env, api } = await 起校对("原稿", { applyInsert: () => false })

    expect(env.controller.insert()).toBe(false)

    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.insertFailed"])

    api.resolve(0, { kind: "ok", text: "校对稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "原稿", proofread: { status: "idle" } })
  })

  test("[FR-015][FR-019] 插入失败保留已完成校对状态，插入成功统一清空草稿", () => {
    for (const 状态 of ["corrected", "skipped", "failed", "unavailable"] as const) {
      const 失败环境 = 建环境({ applyInsert: () => false })
      失败环境.store.map.set(路径, { text: "已校对稿", proofread: { status: 状态 } })

      expect(失败环境.controller.insert()).toBe(false)
      expect(失败环境.store.map.get(路径)).toEqual({ text: "已校对稿", proofread: { status: 状态 } })
      expect(失败环境.toast).toEqual(["voice.error.insertFailed"])

      const 成功环境 = 建环境()
      成功环境.store.map.set(路径, { text: "已校对稿", proofread: { status: 状态 } })

      expect(成功环境.controller.insert()).toBe(true)
      expect(成功环境.store.map.get(路径)).toBe(undefined)
      expect(成功环境.toast).toEqual([])
    }
  })

  test("[FR-015] 自然收尾已排队校对时插入成功：取消待触发校对，不再发校对请求", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "待校对", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")

    // 自然收尾的校对触发排在微任务；此刻插入成功必须让旧触发作废。
    expect(env.controller.insert()).toBe(true)
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.inserted).toEqual(["待校对"])
  })

  test("[FR-015][FR-019] 自然收尾已排队校对时插入失败：保留草稿与 idle，不再发起校对", async () => {
    const api = 建假校对接口()
    const env = 建环境({
      proofreadApi: api.api,
      currentModel: () => 测试模型,
      applyInsert: () => false,
    })
    env.store.map.set(路径, { text: "待校对", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")

    expect(env.controller.insert()).toBe(false)
    await 冲刷微任务()

    expect(api.requests).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "待校对", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.insertFailed"])
  })

  test("[FR-015] 输入法组合中（即使无待定稿）禁止插入：canInsert 为 false、insert 拒绝且不丢草稿", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "已识别", proofread: { status: "idle" } })
    expect(env.controller.composing()).toBe(false)
    expect(env.controller.canInsert()).toBe(true)

    env.controller.setComposing(true)
    expect(env.controller.composing()).toBe(true)
    expect(env.controller.canInsert()).toBe(false)
    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual([])
    expect(env.toast).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })

    env.controller.setComposing(false)
    expect(env.controller.composing()).toBe(false)
    expect(env.controller.canInsert()).toBe(true)
    expect(env.controller.insert()).toBe(true)
    expect(env.inserted).toEqual(["已识别"])
  })

  test("[FR-015] IME 组合中自然收尾：拒绝插入、不丢待定稿；compositionend 冲刷后校对全文，随后插入使用完整文本", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "已识别", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.final("待定稿")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")

    // 组合中 + 待定稿：插入禁用，不得清空待定稿/触发 applyInsert/toast。
    expect(env.controller.composing()).toBe(true)
    expect(env.controller.canInsert()).toBe(false)
    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual([])
    expect(env.toast).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })

    // compositionend 冲刷待定稿并按全文发起校对。
    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)?.text).toBe("已识别待定稿")
    expect(api.requests.map((r) => r.text)).toEqual(["已识别待定稿"])
    expect(env.store.map.get(路径)?.proofread.status).toBe("checking")
    expect(env.controller.canInsert()).toBe(true)

    // 冲刷后插入：使用完整文本（已识别+待定稿），并作废在途校对。
    expect(env.controller.insert()).toBe(true)
    expect(env.inserted).toEqual(["已识别待定稿"])
    expect(env.store.map.get(路径)).toBe(undefined)
    expect(env.toast).toEqual([])

    api.resolve(0, { kind: "ok", text: "旧校对稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-015][FR-019] IME 组合中自然收尾后冲刷再插入失败：不丢待定稿，applyInsert 拿到完整文本并提示失败", async () => {
    const api = 建假校对接口()
    const env = 建环境({
      proofreadApi: api.api,
      currentModel: () => 测试模型,
      applyInsert: () => false,
    })
    env.store.map.set(路径, { text: "已识别", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.final("待定稿")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")

    // 组合中插入被拒：不调用 applyInsert、不 toast、不丢待定稿。
    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual([])
    expect(env.toast).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)?.text).toBe("已识别待定稿")
    expect(api.requests.map((r) => r.text)).toEqual(["已识别待定稿"])

    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual(["已识别待定稿"])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别待定稿", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.insertFailed"])

    api.resolve(0, { kind: "ok", text: "旧校对稿", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "已识别待定稿", proofread: { status: "idle" } })
  })

  test("[FR-015] IME 组合中录音失败：拒绝插入、不丢待定稿；compositionend 冲刷后不校对，随后可插入完整文本", async () => {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: "已识别", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.final("待定稿")
    env.voice.fail("voice.error.network")

    expect(env.controller.canInsert()).toBe(false)
    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.network"])

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "已识别待定稿", proofread: { status: "idle" } })
    expect(api.requests).toEqual([])
    expect(env.controller.canInsert()).toBe(true)

    expect(env.controller.insert()).toBe(true)
    expect(env.inserted).toEqual(["已识别待定稿"])
    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("[FR-015][FR-019] IME 组合中录音失败后冲刷再插入失败：保全待定稿、applyInsert 拿到完整文本并 toast", async () => {
    const api = 建假校对接口()
    const env = 建环境({
      proofreadApi: api.api,
      currentModel: () => 测试模型,
      applyInsert: () => false,
    })
    env.store.map.set(路径, { text: "已识别", proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.controller.setComposing(true)
    env.voice.final("待定稿")
    env.voice.fail("voice.error.network")

    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual([])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.network"])

    env.controller.setComposing(false)
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "已识别待定稿", proofread: { status: "idle" } })

    expect(env.controller.insert()).toBe(false)
    expect(env.inserted).toEqual(["已识别待定稿"])
    expect(env.store.map.get(路径)).toEqual({ text: "已识别待定稿", proofread: { status: "idle" } })
    expect(env.toast).toEqual(["voice.error.network", "voice.error.insertFailed"])
    expect(api.requests).toEqual([])
  })
})

describe("长文本分段校对 [FR-009][FR-011]", () => {
  /** 每句固定 202 字：8 句切 4 段（每段 2 句 / 404 字），4 句切 2 段。 */
  function 造长文(句数: number): string {
    const 句首 = "甲乙丙丁戊己庚辛"
    return Array.from({ length: 句数 }, (_, i) => `${句首[i % 句首.length]}${"甲".repeat(200)}。`).join("")
  }

  async function 起分段校对(文本: string) {
    const api = 建假校对接口()
    const env = 建环境({ proofreadApi: api.api, currentModel: () => 测试模型 })
    env.store.map.set(路径, { text: 文本, proofread: { status: "idle" } })
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.enterPhase("finalizing")
    env.voice.enterPhase("idle")
    await 冲刷微任务()
    return { env, api }
  }

  const 改 = (text: string, 标记: string) => text.replace("甲", 标记)

  test("长文本分段并行：并发不超过 3，每段带上下文，进度逐段推进", async () => {
    const 长文 = 造长文(8)
    const 段们 = 拆分校对分段(长文)
    expect(段们.length).toBe(4)
    const { env, api } = await 起分段校对(长文)

    expect(api.requests.length).toBe(3)
    expect(env.store.map.get(路径)?.proofread).toEqual({
      status: "checking",
      progress: { done: 0, total: 4 },
    })
    expect(api.requests.map((r) => r.text)).toEqual(段们.slice(0, 3).map((c) => c.source))
    expect(api.requests[0]?.contextBefore).toBeUndefined()
    expect(api.requests[0]?.contextAfter).toBe(段们[0]?.contextAfter)
    expect(api.requests[1]?.contextBefore).toBe(段们[1]?.contextBefore)
    expect(api.requests[1]?.contextAfter).toBe(段们[1]?.contextAfter)
    expect(api.requests.every((r) => r.providerID === 测试模型.providerID && r.modelID === 测试模型.modelID)).toBe(true)
    expect(api.requests.every((r) => r.text.length <= 500)).toBe(true)

    // 第一段返回后进度更新，空出的并发位立刻补发第 4 段。
    api.resolve(0, { kind: "ok", text: 段们[0]!.source, corrected: false })
    await 冲刷微任务()
    expect(api.requests.length).toBe(4)
    expect(api.requests[3]?.text).toBe(段们[3]?.source)
    expect(env.store.map.get(路径)?.proofread).toEqual({
      status: "checking",
      progress: { done: 1, total: 4 },
    })

    for (const i of [1, 2, 3]) api.resolve(i, { kind: "ok", text: 段们[i]!.source, corrected: false })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: 长文, proofread: { status: "skipped" } })
  })

  test("逐段应用：后段先返回也能按原位置落回，最终全文 corrected", async () => {
    const 长文 = 造长文(4)
    const 段们 = 拆分校对分段(长文)
    expect(段们.length).toBe(2)
    const { env, api } = await 起分段校对(长文)
    expect(api.requests.length).toBe(2)

    const 改0 = 改(段们[0]!.source, "乙")
    const 改1 = 改(段们[1]!.source, "丙")
    api.resolve(1, { kind: "ok", text: 改1, corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({
      text: 长文.slice(0, 段们[1]!.start) + 改1,
      proofread: { status: "checking", progress: { done: 1, total: 2 } },
    })

    api.resolve(0, { kind: "ok", text: 改0, corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({
      text: 改0 + 改1,
      proofread: { status: "corrected" },
    })
  })

  test("单段失败只保留该段原文，其余段照常应用；全部失败才报 failed", async () => {
    const 长文 = 造长文(4)
    const 段们 = 拆分校对分段(长文)

    const 混合 = await 起分段校对(长文)
    混合.api.resolve(0, { kind: "failed" })
    混合.api.resolve(1, { kind: "ok", text: 改(段们[1]!.source, "乙"), corrected: true })
    await 冲刷微任务()
    expect(混合.env.store.map.get(路径)).toEqual({
      text: 段们[0]!.source + 改(段们[1]!.source, "乙"),
      proofread: { status: "corrected" },
    })

    const 全败 = await 起分段校对(长文)
    全败.api.resolve(0, { kind: "failed" })
    全败.api.resolve(1, { kind: "failed" })
    await 冲刷微任务()
    expect(全败.env.store.map.get(路径)).toEqual({ text: 长文, proofread: { status: "failed" } })
  })

  test("校对期间编辑某段：正在校对状态不丢，未改段照常落，已改段旧回包丢弃", async () => {
    const 长文 = 造长文(4)
    const 段们 = 拆分校对分段(长文)
    const { env, api } = await 起分段校对(长文)
    const 编辑后 = 长文.replace(段们[1]!.source, "用户改过的第二段")
    env.controller.userEditedText(编辑后)
    expect(env.store.map.get(路径)?.proofread).toEqual({
      status: "checking",
      progress: { done: 0, total: 2 },
    })

    api.resolve(0, { kind: "ok", text: 改(段们[0]!.source, "乙"), corrected: true })
    api.resolve(1, { kind: "ok", text: 改(段们[1]!.source, "丙"), corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({
      text: 改(段们[0]!.source, "乙") + "用户改过的第二段",
      proofread: { status: "corrected" },
    })
  })

  test("用户改掉所有分段：旧回包全部丢弃，状态回 idle，不复活旧文本", async () => {
    const 长文 = 造长文(4)
    const { env, api } = await 起分段校对(长文)
    env.controller.userEditedText("用户完全改过")
    api.resolve(0, { kind: "ok", text: "旧段一", corrected: true })
    api.resolve(1, { kind: "ok", text: "旧段二", corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toEqual({ text: "用户完全改过", proofread: { status: "idle" } })
  })

  test("清空 / 重新开始 / 插入等全局动作仍作废全部在途分段结果", async () => {
    const 长文 = 造长文(4)
    const { env, api } = await 起分段校对(长文)
    env.controller.clear()
    expect(env.store.map.get(路径)).toBe(undefined)
    api.resolve(0, { kind: "ok", text: 长文, corrected: true })
    api.resolve(1, { kind: "ok", text: 长文, corrected: true })
    await 冲刷微任务()
    expect(env.store.map.get(路径)).toBe(undefined)
  })

  test("阈值：≤600 字走全文单次；>600 字分段并带上下文", async () => {
    const 短 = "甲".repeat(600)
    const 短校对 = await 起分段校对(短)
    expect(短校对.api.requests.length).toBe(1)
    expect(短校对.api.requests[0]).toEqual({
      text: 短,
      providerID: 测试模型.providerID,
      modelID: 测试模型.modelID,
    })
    短校对.api.resolve(0, { kind: "ok", text: 短, corrected: false })
    await 冲刷微任务()
    expect(短校对.env.store.map.get(路径)?.proofread).toEqual({ status: "skipped" })

    const 长 = "甲".repeat(601)
    const 长校对 = await 起分段校对(长)
    expect(长校对.api.requests.length).toBe(2)
    expect(长校对.api.requests[0]?.text.length).toBe(500)
    expect(长校对.api.requests[1]?.text.length).toBe(101)
    expect(长校对.api.requests[1]?.contextBefore).toBe(长校对.api.requests[0]!.text.slice(-120))
  })
})

