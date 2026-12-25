import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
// @ts-expect-error - solid-js 不随 dist/solid.js 提供独立 d.ts；运行时导出与 solid-js 主入口一致
import * as solidClient from "solid-js/dist/solid.js"
import type { VoiceCaptureCoordinator } from "@/voice/capture-coordinator"
import type { VoiceController, VoiceControllerDeps } from "@/voice/controller"
import type { VoicePhase, VoiceProofreadStatus, VoiceState } from "@/voice/types"
import type { VoiceDraft } from "./voice-draft-store"
import type { 文档语音控制器依赖, 文档语音草稿存储 } from "./voice-draft-controller"

/**
 * 文档语音控制器核心（030 T008 / 契约 §5 / FR-005/006/007/012/016/019）。
 *
 * 全部用替身：假 `createVoiceController`、假 coordinator、假草稿 store、假 `draftView`
 * 与 `applyInsert` 探针。不碰真实麦克风 / 定时器 / 音频；不测校对编排（T011）与插入（T014）。
 *
 * 行为断言不依赖 Solid 响应式：本文件只验控制器行为；响应式读取归浏览器条件组件测试
 * （参照 T003/T005 的说明）。但控制器与真实 store 都在**模块求值期**建 signal，与 T005
 * `voice-draft-store.test.ts` 同进程运行时，静态导入会先于它的 `mock.module("solid-js")`
 * 拿到 server 构建并被模块缓存复用（T005 响应式用例会假红，`LEARNINGS #009-02`）。
 * 所以这里同样先重映射到客户端构建、再动态导入被测模块。
 */
mock.module("solid-js", () => solidClient)

const { 清空全部语音草稿, 取语音草稿, 设语音草稿校对, 设语音草稿文本 } = await import("./voice-draft-store")
const { 创建文档语音控制器 } = await import("./voice-draft-controller")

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
  const store: 文档语音草稿存储 = {
    get: (path) => map.get(path),
    setText(path, text) {
      const 旧 = map.get(path)
      const 状态 = 旧?.proofread.status ?? "idle"
      if (text === "" && 状态 === "idle") {
        map.delete(path)
        return
      }
      map.set(path, { text, proofread: { status: 状态 } })
    },
    setProofread(path, status) {
      const 旧 = map.get(path)
      if (!旧) return
      map.set(path, { ...旧, proofread: { status } })
    },
    clear(path) {
      map.delete(path)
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

function 建环境(选项: { 注入草稿存储?: boolean } = {}) {
  const store = 建假草稿存储()
  const coordinator = 建假协调器()
  const draftView = 建假选区视图()
  const toast: string[] = []
  const inserted: string[] = []
  const proofreadCalls: unknown[] = []
  let voice: 假语音控制器 | undefined

  const createVoiceController = (deps: VoiceControllerDeps): VoiceController => {
    voice = 建假语音控制器(deps)
    return voice
  }

  const deps: 文档语音控制器依赖 = {
    path: 路径,
    ownerId: 所有者,
    coordinator: coordinator.coordinator,
    createVoiceController,
    proofreadApi: {
      async proofread(input) {
        proofreadCalls.push(input)
        return { kind: "failed" }
      },
    },
    currentModel: () => undefined,
    toast: (key) => {
      toast.push(key)
    },
    applyInsert: (text) => {
      inserted.push(text)
      return true
    },
    draftView: draftView.view,
  }
  if (选项.注入草稿存储 !== false) deps.store = store.store

  const controller = 创建文档语音控制器(deps)
  if (!voice) throw new Error("假 controller 未被创建")
  return { controller, voice, store, coordinator, draftView, toast, inserted, proofreadCalls }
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
  test("[FR-007] 保留已入文本框 final、丢弃 pending、释放 owner、清预览、不触发校对/正文", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已定稿")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")

    env.controller.cancelRecording()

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
    expect(env.store.map.get(路径)?.text).toBe("已定稿")
    expect(env.draftView.setCalls.length).toBe(选区写入数)
    expect(env.draftView.scrollCount()).toBe(滚动数)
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
  test("[FR-016] cancelForLifecycle：取消录音、释放 owner、清 pending/预览，保留草稿", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已入")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")

    env.controller.cancelForLifecycle()

    expect(env.voice.calls.cancel).toBe(1)
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "idle" } })
    expect(env.inserted).toEqual([])
    expect(env.proofreadCalls).toEqual([])

    env.controller.setComposing(false)
    expect(env.store.map.get(路径)?.text).toBe("已入")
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

  test("[FR-016] dispose：调用 dispose、释放 owner、清 pending/预览，保留文本与已完成状态", () => {
    const env = 建环境()
    env.controller.toggleRecording()
    env.voice.enterPhase("recording")
    env.voice.final("已入")
    env.controller.setComposing(true)
    env.voice.final("暂存")
    env.voice.partial("稳定", "波动")
    env.store.map.set(路径, { text: "已入", proofread: { status: "corrected" } })

    env.controller.dispose()

    expect(env.voice.calls.dispose).toBe(1)
    expect(env.voice.calls.cancel).toBe(0)
    expect(env.coordinator.owner()).toBe(undefined)
    expect(env.controller.state()).toEqual({ phase: "idle" })
    expect(env.controller.preview()).toEqual({ stable: "", volatile: "" })
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "corrected" } })
    expect(env.inserted).toEqual([])

    env.controller.setComposing(false)
    expect(env.store.map.get(路径)?.text).toBe("已入")

    // 幂等：重复 dispose 不抛错、不破坏已保留草稿
    expect(() => env.controller.dispose()).not.toThrow()
    expect(env.store.map.get(路径)).toEqual({ text: "已入", proofread: { status: "corrected" } })
    expect(env.coordinator.owner()).toBe(undefined)
  })

  test("[FR-016] dispose：checking→idle，其它已完成状态保留", () => {
    const env = 建环境()
    env.store.map.set(路径, { text: "在途", proofread: { status: "checking" } })

    env.controller.dispose()

    expect(env.store.map.get(路径)).toEqual({ text: "在途", proofread: { status: "idle" } })
  })
})
