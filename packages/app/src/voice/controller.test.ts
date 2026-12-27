import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test"
import { VOICE_MAX_BUFFERED_BYTES, createVoiceController } from "./controller"
import type { VoiceState } from "./types"

/**
 * 语音状态机与 WS 协议骨架（025 T004）的用例。
 *
 * 全部依赖注入假件：假 MediaStreamTrack / 假 WebSocket / 假 AudioContext / 假 AudioWorkletNode；
 * 不连真浏览器、真 WS、真音频设备。状态与迁移的唯一权威是
 * `docs/superpowers/specs/025-voice-transcription/data-model.md` §1。
 *
 * 这里钉住的核心不变量：
 * - 每条迁移的副作用**恰一次**；非 idle 的重入被拒（状态不变、不建第二条会话）；
 * - 过期 epoch 的授权 / WS / 音频回调一律丢弃（`LEARNINGS #010-05`：后到不得覆盖已取消会话）；
 * - `input_done` 后必须等 `session.closed` 才回 `idle`；空 `final` 跳过；
 * - `bufferedAmount > 64KB` 丢帧且计数递增（FR-013）。
 */

/** 清空微任务队列：授权返回、`audioWorklet.addModule` 都是 promise 接续。 */
async function 排空() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

/** 捕获一次动作期间的 console.debug 输出；动作结束立刻还原 console，避免污染其他用例。 */
function 捕获日志(动作: () => void): string[] {
  const spy = vi.spyOn(console, "debug").mockImplementation(() => {})
  try {
    动作()
    return spy.mock.calls.map((参数) => 参数.map(String).join(" "))
  } finally {
    spy.mockRestore()
  }
}

class FakeTrack {
  停止次数 = 0
  private 监听 = new Map<string, Set<() => void>>()

  addEventListener(type: string, 回调: () => void) {
    let 组 = this.监听.get(type)
    if (!组) {
      组 = new Set()
      this.监听.set(type, 组)
    }
    组.add(回调)
  }

  removeEventListener(type: string, 回调: () => void) {
    this.监听.get(type)?.delete(回调)
  }

  /** 该类型还剩几个监听：释放路径必须摘干净（`#005-03`）。 */
  监听数(type: string): number {
    return this.监听.get(type)?.size ?? 0
  }

  /** 模拟设备拔出 / 轨道被系统结束（FR-068）。 */
  触发结束() {
    for (const 回调 of [...(this.监听.get("ended") ?? [])]) 回调()
  }

  stop() {
    this.停止次数++
  }
}

/** 可注入的可见性来源：只实现 controller 用到的三件事（`add/removeEventListener` + `visibilityState`）。 */
class FakeDocument {
  visibilityState: "visible" | "hidden" = "visible"
  private 监听 = new Set<() => void>()

  addEventListener(type: string, 回调: () => void) {
    if (type === "visibilitychange") this.监听.add(回调)
  }

  removeEventListener(type: string, 回调: () => void) {
    if (type === "visibilitychange") this.监听.delete(回调)
  }

  监听数(): number {
    return this.监听.size
  }

  /** 不改可见性、只派发一次 `visibilitychange`（用于「页面仍可见」的对照用例）。 */
  派发() {
    for (const 回调 of [...this.监听]) 回调()
  }

  隐藏() {
    this.visibilityState = "hidden"
    this.派发()
  }
}

class FakeWebSocket {
  url: string
  sent: Array<string | ArrayBuffer> = []
  bufferedAmount = 0
  readyState = 0
  closeCalls = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  /** 握手失败事件；部分注入工厂会把 HTTP 状态码挂在事件上（原生浏览器通常拿不到）。 */
  onerror: ((event: { status?: number }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null

  constructor(url: string) {
    this.url = url
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls++
    this.readyState = 3
  }

  /** 模拟握手成功。 */
  开启() {
    this.readyState = 1
    this.onopen?.()
  }

  /** 回放一个 JSON 下行事件。 */
  下行(事件: unknown) {
    this.onmessage?.({ data: JSON.stringify(事件) })
  }

  /** 回放原始 data（用于非 JSON / 二进制用例）。 */
  原始下行(data: unknown) {
    this.onmessage?.({ data })
  }

  报错(状态?: number) {
    this.onerror?.(状态 === undefined ? {} : { status: 状态 })
  }

  /** 模拟服务端断开（触发 close，但不经过 `session.closed` 事件）；默认 1006 异常断开。 */
  服务端断开(码 = 1006) {
    this.readyState = 3
    this.onclose?.({ code: 码 })
  }
}

class FakeContext {
  模块地址: string[] = []
  关闭次数 = 0
  音源数 = 0
  /** 每次 createMediaStreamSource 的源节点（记录它连到了谁）。 */
  媒体源: Array<{ 连接数: number; 连到: unknown[]; disconnect: () => void }> = []
  destination = {}
  /** 页面前后台切换时浏览器可能把上下文挂起（FR-069）。 */
  state: "running" | "suspended" | "closed" = "running"
  /** `deferModule` 时由用例手动 resolve/reject，用来制造「addModule 迟到 rejection」。 */
  模块: { resolve: () => void; reject: (reason?: unknown) => void } | undefined
  audioWorklet: { addModule: (url: string) => Promise<void> }

  constructor(挂起模块 = false) {
    this.audioWorklet = {
      addModule: (url) => {
        this.模块地址.push(url)
        if (!挂起模块) return Promise.resolve()
        return new Promise<void>((resolve, reject) => {
          this.模块 = { resolve, reject }
        })
      },
    }
  }

  createMediaStreamSource(_stream: MediaStream) {
    this.音源数++
    const 源 = {
      连接数: 0,
      连到: [] as unknown[],
      connect: (node: unknown) => {
        源.连接数++
        源.连到.push(node)
      },
      disconnect: () => {},
    }
    this.媒体源.push(源)
    return 源
  }

  /** 模拟切后台后 AudioContext 被浏览器挂起。 */
  挂起() {
    this.state = "suspended"
  }

  async close() {
    this.关闭次数++
  }
}

class FakeWorkletNode {
  static instances: FakeWorkletNode[] = []
  名称: string
  port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null }
  连接数 = 0
  断开次数 = 0

  constructor(_context: unknown, 名称: string) {
    this.名称 = 名称
    FakeWorkletNode.instances.push(this)
  }

  connect(_destination: unknown) {
    this.连接数++
  }

  disconnect() {
    this.断开次数++
  }
}

const 宿主 = globalThis as unknown as { AudioWorkletNode?: typeof AudioWorkletNode }
let 原节点: typeof AudioWorkletNode | undefined

beforeEach(() => {
  原节点 = 宿主.AudioWorkletNode
  宿主.AudioWorkletNode = FakeWorkletNode as unknown as typeof AudioWorkletNode
  FakeWorkletNode.instances = []
})

afterEach(() => {
  if (原节点 === undefined) delete 宿主.AudioWorkletNode
  else 宿主.AudioWorkletNode = 原节点
})

interface 建立选项 {
  deny?: boolean
  deferMedia?: boolean
  /** 让 `audioWorklet.addModule` 挂起，用例随后手动 resolve/reject。 */
  deferModule?: boolean
  now?: () => number
  /** 可见性来源注入（缺省走 `globalThis.document`）。 */
  document?: Document
  /** 让 `createWebSocket` 同步抛错（模拟注入工厂在握手前就失败）。 */
  wsThrow?: unknown
  /** 注入 `onStateChange`（T002 共享层适配）；不传时保持既有调用方形态。 */
  onStateChange?: (state: VoiceState) => void
  /** 031：多模式会话 ID getter；不传/返回 undefined 时 WS URL 保持逐字不变。 */
  diarizationSessionId?: () => string | undefined
}

/** 组装一套全部注入的控制器与可观测假件。 */
function 建立(选项: 建立选项 = {}) {
  const 轨道 = new FakeTrack()
  const stream = { getTracks: () => [轨道] } as unknown as MediaStream
  const 上下文: FakeContext[] = []
  let socket: FakeWebSocket | undefined
  let 约束: MediaStreamConstraints | undefined
  let 解开授权: ((value: MediaStream) => void) | undefined
  let 拒绝授权: ((reason?: unknown) => void) | undefined

  const 调用 = {
    getUserMedia: 0,
    createWebSocket: 0,
    onFinal: [] as string[],
    onPreview: [] as Array<{ stable: string; volatile: string }>,
    onError: [] as string[],
    stateChanges: [] as VoiceState[],
  }

  const controller = createVoiceController({
    getUserMedia: (constraints) => {
      调用.getUserMedia++
      约束 = constraints
      if (选项.deny) return Promise.reject(new Error("permission denied"))
      if (选项.deferMedia)
        return new Promise<MediaStream>((resolve, reject) => {
          解开授权 = resolve
          拒绝授权 = reject
        })
      return Promise.resolve(stream)
    },
    createWebSocket: (url) => {
      调用.createWebSocket++
      if (选项.wsThrow !== undefined) throw 选项.wsThrow
      socket = new FakeWebSocket(url)
      return socket as unknown as WebSocket
    },
    createAudioContext: () => {
      const context = new FakeContext(选项.deferModule === true)
      上下文.push(context)
      return context as unknown as AudioContext
    },
    onFinal: (text) => 调用.onFinal.push(text),
    onPreview: (stable, volatile) => 调用.onPreview.push({ stable, volatile }),
    onError: (key) => 调用.onError.push(key),
    now: 选项.now,
    ...(选项.document === undefined ? {} : { document: 选项.document }),
    ...(选项.diarizationSessionId === undefined
      ? {}
      : { diarizationSessionId: 选项.diarizationSessionId }),
    ...(选项.onStateChange === undefined
      ? {}
      : {
          onStateChange: (state: VoiceState) => {
            调用.stateChanges.push(state)
            选项.onStateChange?.(state)
          },
        }),
  })

  return {
    controller,
    调用,
    轨道,
    上下文,
    约束: () => 约束,
    ws: () => {
      if (!socket) throw new Error("尚未创建 WebSocket")
      return socket
    },
    解开授权: () => 解开授权?.(stream),
    拒绝授权: () => 拒绝授权?.(new Error("denied")),
  }
}

type 设施 = ReturnType<typeof 建立>

/** 把会话推进到 `recording`（授权成功 → WS open → worklet 接好）。 */
async function 到录音(设施: 设施) {
  设施.controller.toggle()
  await 排空()
  设施.ws().开启()
  await 排空()
  expect(设施.controller.state().phase).toBe("recording")
}

describe("状态迁移", () => {
  test("[FR-002][FR-003] idle → requesting_permission → connecting → recording：每一步副作用恰一次", async () => {
    const f = 建立()
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.controller.elapsedMs()).toBe(0)

    f.controller.toggle()
    expect(f.controller.state().phase).toBe("requesting_permission")
    expect(f.调用.getUserMedia).toBe(1)
    expect(f.调用.createWebSocket).toBe(0)
    // 采集参数逐字来自 data-model/契约：单声道 + 回声消除/降噪/自动增益。
    // 期望值写死字面量，不引用实现同一份常量——否则断言只是同义反复（`LEARNINGS #005-47`）。
    expect(f.约束()).toEqual({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })

    await 排空()
    expect(f.controller.state().phase).toBe("connecting")
    expect(f.调用.getUserMedia).toBe(1)
    expect(f.调用.createWebSocket).toBe(1)
    const url = new URL(f.ws().url)
    expect(url.pathname).toBe("/stt/ws/transcribe")
    expect(url.searchParams.get("model")).toBe("paraformer-zh-streaming")

    f.ws().开启()
    await 排空()
    expect(f.controller.state().phase).toBe("recording")
    expect(f.上下文.length).toBe(1)
    expect(f.上下文[0].模块地址.length).toBe(1)
    expect(f.上下文[0].模块地址[0]!.endsWith("/voice/pcm-worklet.js")).toBe(true)
    expect(f.上下文[0].音源数).toBe(1)
    expect(FakeWorkletNode.instances.length).toBe(1)
    expect(FakeWorkletNode.instances[0].名称).toBe("pcm-worklet")
    expect(FakeWorkletNode.instances[0].连接数).toBe(1)
    // 采集图必须闭环：麦克风源 → worklet。少了这一跳，worklet 永远收不到输入，
    // 界面能进 recording 但一个音频帧都不会上行（e2e 真 Chromium 实测抓到的缺陷）。
    expect(f.上下文[0].媒体源[0]!.连接数).toBe(1)
    expect(f.上下文[0].媒体源[0]!.连到[0]).toBe(FakeWorkletNode.instances[0])

    f.controller.cancel()
  })

  test("麦克风被拒 → idle(voice.error.permission) 恰一次；再次 toggle 直接重新发起（FR-031）", async () => {
    const f = 建立({ deferMedia: true })
    f.controller.toggle()
    f.拒绝授权()
    await 排空()

    // FR-031：按钮回到 idle（不是 error 终止态），提示 key 仍是冻结的 permission。
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.permission"])
    expect(f.调用.createWebSocket).toBe(0)

    // idle 上再次点击直接重新发起授权，不需要先 dismiss 一步。
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("requesting_permission")
    expect(f.调用.getUserMedia).toBe(2)
  })

  test("connecting 3s 握手超时 → idle(voice.error.busy)，只提示一次并关 WS（FR-032）", async () => {
    vi.useFakeTimers()
    try {
      const f = 建立()
      f.controller.toggle()
      await 排空()
      expect(f.controller.state().phase).toBe("connecting")

      vi.advanceTimersByTime(2999)
      expect(f.controller.state().phase).toBe("connecting")
      vi.advanceTimersByTime(1)

      // 握手期拿不到 HTTP 状态：网关级 429 / 第二窗口都表现为「连不上」，按繁忙 + idle 处理。
      expect(f.controller.state()).toEqual({ phase: "idle" })
      expect(f.调用.onError).toEqual(["voice.error.busy"])
      expect(f.ws().closeCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test("connecting 阶段 WS onerror（无状态码）→ idle(voice.error.busy)", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()

    f.ws().报错()
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.busy"])
    expect(f.ws().closeCalls).toBe(1)
  })

  test("重入被拒：connecting 时再次 toggle 不建第二条连接、状态不变", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()
    expect(f.controller.state().phase).toBe("connecting")

    f.controller.toggle()
    expect(f.controller.state().phase).toBe("connecting")
    expect(f.调用.getUserMedia).toBe(1)
    expect(f.调用.createWebSocket).toBe(1)

    f.controller.cancel()
  })

  test("重入被拒：requesting_permission 时再次 toggle 不重复请求授权", async () => {
    const f = 建立({ deferMedia: true })
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("requesting_permission")

    f.controller.toggle()
    expect(f.controller.state().phase).toBe("requesting_permission")
    expect(f.调用.getUserMedia).toBe(1)

    f.解开授权()
    await 排空()
    f.controller.cancel()
  })

  test("[FR-009] recording 时 toggle → finalizing：只发一次 input_done、停止采集、保留 WS", async () => {
    const f = 建立()
    await 到录音(f)

    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")
    expect(f.ws().sent).toEqual(['{"type":"input_done"}'])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(0)

    // finalizing 再 toggle 是重入，不得重复发 input_done。
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")
    expect(f.ws().sent).toHaveLength(1)

    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state().phase).toBe("idle")
  })

  test("[031] finalizing 收到 session.closed：先关闭 WS（release）再通知 idle，避免说话人分离查询撞单连接限流", async () => {
    let 关连接次数见idle = -1
    const f = 建立({
      onStateChange: (state) => {
        if (state.phase === "idle") 关连接次数见idle = f.ws().closeCalls
      },
    })
    await 到录音(f)
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")
    expect(f.ws().closeCalls).toBe(0)

    f.ws().下行({ type: "session.closed" })

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.ws().closeCalls).toBe(1)
    // onStateChange 的同步回调里必须已经 close 过 WS（下游据此启动 diarization GET）。
    expect(关连接次数见idle).toBe(1)
  })

  test("finalizing 收到 final 仍保持 finalizing，等 session.closed 才回 idle", async () => {
    const f = 建立()
    await 到录音(f)
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")

    f.ws().下行({ type: "final", text: "最后一段" })
    expect(f.调用.onFinal).toEqual(["最后一段"])
    expect(f.controller.state().phase).toBe("finalizing")

    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.ws().closeCalls).toBe(1)
    expect(f.轨道.停止次数).toBe(1)
  })

  test("recording 时收到 session.closed → error(voice.error.network)：异常断流", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
  })

  test("[FR-033] recording 时 WS 断开（无 session.closed）→ error(voice.error.network)", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().服务端断开()
    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.ws().closeCalls).toBe(1)
  })
})

describe("音频帧上行与背压", () => {
  test("worklet 出的 ArrayBuffer 原样 send；非 ArrayBuffer 忽略", async () => {
    const f = 建立()
    await 到录音(f)
    const 处理 = FakeWorkletNode.instances[0].port.onmessage!

    const 帧一 = new ArrayBuffer(1280)
    const 帧二 = new ArrayBuffer(1280)
    处理({ data: 帧一 })
    处理({ data: 帧二 })
    处理({ data: "不是帧" })
    处理({ data: new Uint8Array(1280) })

    expect(f.ws().sent).toHaveLength(2)
    // 逐引用相同：controller 不复制、不重算降采样/切帧（那是 worklet 的职责）。
    expect(f.ws().sent[0]).toBe(帧一)
    expect(f.ws().sent[1]).toBe(帧二)
    expect(f.controller.droppedFrames()).toBe(0)

    f.controller.cancel()
  })

  test("[FR-013] bufferedAmount > 64KB 时丢帧，计数递增；阈值处仍发送", async () => {
    const f = 建立()
    await 到录音(f)
    const 处理 = FakeWorkletNode.instances[0].port.onmessage!

    // 恰好 64KB：S 端背压阈值是「大于」，等于时仍发送。
    f.ws().bufferedAmount = VOICE_MAX_BUFFERED_BYTES
    处理({ data: new ArrayBuffer(1280) })
    expect(f.ws().sent).toHaveLength(1)

    f.ws().bufferedAmount = VOICE_MAX_BUFFERED_BYTES + 1
    const 被丢的帧 = new ArrayBuffer(1280)
    处理({ data: 被丢的帧 })
    处理({ data: new ArrayBuffer(1280) })
    expect(f.ws().sent).toHaveLength(1)
    expect(f.controller.droppedFrames()).toBe(2)

    f.ws().bufferedAmount = 0
    处理({ data: new ArrayBuffer(1280) })
    expect(f.ws().sent).toHaveLength(2)
    expect(f.controller.droppedFrames()).toBe(2)

    f.controller.cancel()
  })

  test("cancel 后到达的音频回调被 epoch 丢弃", async () => {
    const f = 建立()
    await 到录音(f)
    const 处理 = FakeWorkletNode.instances[0].port.onmessage!

    f.controller.cancel()
    处理({ data: new ArrayBuffer(1280) })

    expect(f.ws().sent).toHaveLength(0)
    expect(f.controller.droppedFrames()).toBe(0)
  })
})

describe("下行事件", () => {
  test("[FR-008] partial 更新预览；重复/乱序 seq 丢弃", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "partial", stable_text: "我们要查", volatile_text: "一下", seq: 1 })
    expect(f.调用.onPreview).toEqual([{ stable: "我们要查", volatile: "一下" }])

    f.ws().下行({ type: "partial", stable_text: "旧", volatile_text: "", seq: 1 })
    f.ws().下行({ type: "partial", stable_text: "旧", volatile_text: "", seq: 0 })
    expect(f.调用.onPreview).toHaveLength(1)

    f.ws().下行({ type: "partial", stable_text: "我们要查", volatile_text: "资金", seq: 2 })
    expect(f.调用.onPreview).toHaveLength(2)
    expect(f.调用.onPreview[1]).toEqual({ stable: "我们要查", volatile: "资金" })
    expect(f.controller.state().phase).toBe("recording")

    f.controller.cancel()
  })

  test("[FR-011] final 立即按原文插入一次；空串/纯空白/缺字段跳过", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "final", text: "我们要查一下。" })
    f.ws().下行({ type: "final", text: "   " })
    f.ws().下行({ type: "final", text: "" })
    f.ws().下行({ type: "final" })

    expect(f.调用.onFinal).toEqual(["我们要查一下。"])
    expect(f.controller.state().phase).toBe("recording")

    f.controller.cancel()
  })

  test("非法 JSON / 非对象 / 未知 type / stabilized 一律忽略，不改状态不插入", async () => {
    const f = 建立()
    await 到录音(f)
    const 前 = f.controller.state()

    f.ws().原始下行("不是 JSON")
    f.ws().原始下行(JSON.stringify([1, 2]))
    f.ws().原始下行(JSON.stringify({ type: "stabilized", text: "x" }))
    f.ws().原始下行(JSON.stringify({ type: "speech_start" }))
    f.ws().原始下行(JSON.stringify({ type: "speech_end" }))
    f.ws().原始下行(JSON.stringify({ type: "未知事件", text: "x" }))
    f.ws().原始下行(new ArrayBuffer(4))

    expect(f.调用.onFinal).toEqual([])
    expect(f.调用.onPreview).toEqual([])
    expect(f.controller.state()).toEqual(前)

    f.controller.cancel()
  })

  test("[FR-066] cancel 后到达的 final 被 epoch 丢弃", async () => {
    const f = 建立()
    await 到录音(f)
    const 下行 = f.ws().onmessage!

    f.controller.cancel()
    下行({ data: JSON.stringify({ type: "final", text: "迟到的" }) })

    expect(f.调用.onFinal).toEqual([])
    expect(f.controller.state().phase).toBe("idle")
  })

  test("旧会话 epoch 的 final / 音频帧，在下一会话录音中也必须丢弃", async () => {
    const f = 建立()
    await 到录音(f)
    const 旧ws = f.ws()
    const 旧下行 = 旧ws.onmessage!
    const 旧帧 = FakeWorkletNode.instances[0].port.onmessage!

    f.controller.cancel()
    expect(f.controller.state().phase).toBe("idle")

    // 开第二个会话并进入 recording：此时 phase 已是 recording，只有 epoch 能拦住旧回调。
    await 到录音(f)
    const 新ws = f.ws()
    expect(新ws).not.toBe(旧ws)
    expect(FakeWorkletNode.instances.length).toBe(2)

    旧下行({ data: JSON.stringify({ type: "final", text: "旧会话的尾巴" }) })
    旧帧({ data: new ArrayBuffer(1280) })

    expect(f.调用.onFinal).toEqual([])
    expect(新ws.sent).toHaveLength(0)
    expect(f.controller.droppedFrames()).toBe(0)

    f.controller.cancel()
  })
})

/**
 * FR-015 / 契约 §3.2：`stabilized`、`speech_start`、`speech_end`、未知 type、非法 JSON、
 * 非对象都必须**记 debug 日志**，且不改状态、不插入。
 */
describe("FR-015 忽略事件记 debug 日志", () => {
  test("非法 JSON：记 1 条原因日志，状态不变、不插入", async () => {
    const f = 建立()
    await 到录音(f)
    const 前 = f.controller.state()

    const 日志 = 捕获日志(() => f.ws().原始下行("不是 JSON"))

    expect(日志).toHaveLength(1)
    expect(日志[0]!.includes("非法 JSON")).toBe(true)
    expect(f.controller.state()).toEqual(前)
    expect(f.调用.onFinal).toEqual([])
    expect(f.调用.onPreview).toEqual([])

    f.controller.cancel()
  })

  test("非对象（数组）：记 1 条原因日志，状态不变、不插入", async () => {
    const f = 建立()
    await 到录音(f)
    const 前 = f.controller.state()

    const 日志 = 捕获日志(() => f.ws().原始下行(JSON.stringify([1, 2])))

    expect(日志).toHaveLength(1)
    expect(日志[0]!.includes("不是对象")).toBe(true)
    expect(f.controller.state()).toEqual(前)
    expect(f.调用.onFinal).toEqual([])
    expect(f.调用.onPreview).toEqual([])

    f.controller.cancel()
  })

  test("[FR-015] stabilized / speech_start / speech_end：各记 1 条含 type 的日志，状态不变、不插入", async () => {
    const f = 建立()
    await 到录音(f)

    for (const type of ["stabilized", "speech_start", "speech_end"]) {
      const 前 = f.controller.state()
      const 日志 = 捕获日志(() => f.ws().下行({ type, text: "x" }))

      expect(日志).toHaveLength(1)
      expect(日志[0]!.includes(type)).toBe(true)
      expect(f.controller.state()).toEqual(前)
    }
    expect(f.调用.onFinal).toEqual([])
    expect(f.调用.onPreview).toEqual([])

    f.controller.cancel()
  })

  test("未知 type：记 1 条含 type 的日志，状态不变、不插入", async () => {
    const f = 建立()
    await 到录音(f)
    const 前 = f.controller.state()

    const 日志 = 捕获日志(() => f.ws().下行({ type: "未知事件", text: "x" }))

    expect(日志).toHaveLength(1)
    expect(日志[0]!.includes("未知事件")).toBe(true)
    expect(f.controller.state()).toEqual(前)
    expect(f.调用.onFinal).toEqual([])
    expect(f.调用.onPreview).toEqual([])

    f.controller.cancel()
  })
})

describe("资源释放与 epoch", () => {
  test("[FR-012] cancel 不发 input_done；track/ctx/WS 各停一次，重复 cancel 幂等", async () => {
    // 计时器 spy 要在握手开始前装上：open 时清握手超时、收尾时清计时器，各一次。
    // 用 try/finally 还原：断言中途失败也不能把 spy 泄漏到后续用例。
    const 清间隔 = vi.spyOn(globalThis, "clearInterval")
    const 清超时 = vi.spyOn(globalThis, "clearTimeout")
    try {
      const f = 建立()
      await 到录音(f)
      const socket = f.ws()

      f.controller.cancel()
      expect(f.controller.state()).toEqual({ phase: "idle" })
      expect(socket.sent).toEqual([])
      expect(f.轨道.停止次数).toBe(1)
      expect(f.上下文[0].关闭次数).toBe(1)
      expect(socket.closeCalls).toBe(1)

      f.controller.cancel()
      expect(f.轨道.停止次数).toBe(1)
      expect(f.上下文[0].关闭次数).toBe(1)
      expect(socket.closeCalls).toBe(1)
      // 握手定时器与计时器各清一次。
      expect(清间隔).toHaveBeenCalledTimes(1)
      expect(清超时).toHaveBeenCalledTimes(1)
    } finally {
      清间隔.mockRestore()
      清超时.mockRestore()
    }
  })

  test("requesting_permission 阶段 cancel：迟到的授权结果停 track，不建 WS", async () => {
    const f = 建立({ deferMedia: true })
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("requesting_permission")

    f.controller.cancel()
    expect(f.controller.state().phase).toBe("idle")

    f.解开授权()
    await 排空()

    expect(f.轨道.停止次数).toBe(1)
    expect(f.调用.createWebSocket).toBe(0)
    expect(f.controller.state().phase).toBe("idle")
  })

  test("connecting 阶段 cancel：关 WS、状态回 idle", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()
    const socket = f.ws()

    f.controller.cancel()
    expect(f.controller.state().phase).toBe("idle")
    expect(socket.closeCalls).toBe(1)
  })

  test("addModule 迟到 rejection 不得把 finalizing 改写成 error（epoch 未变但已离开 recording）", async () => {
    const f = 建立({ deferModule: true })
    await 到录音(f)
    expect(f.controller.state().phase).toBe("recording")

    // 用户在 addModule 挂起期间结束录音：进入 finalizing，等最后一段 final / session.closed。
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")

    f.上下文[0].模块!.reject(new Error("addModule failed"))
    await 排空()

    expect(f.controller.state().phase).toBe("finalizing")
    expect(f.调用.onError).toEqual([])

    // 收尾路径仍必须可走完。
    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state()).toEqual({ phase: "idle" })
  })

  test("addModule 迟到 rejection 不得把 error→idle 再推回 error，也不重复 onError", async () => {
    const f = 建立({ deferModule: true })
    await 到录音(f)

    // 录音中断流：先正常进入 error，并产生一次 onError。
    f.ws().服务端断开()
    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])

    // error 上 toggle 只回 idle（dismiss）。
    f.controller.toggle()
    expect(f.controller.state()).toEqual({ phase: "idle" })

    f.上下文[0].模块!.reject(new Error("addModule failed"))
    await 排空()

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
  })

  test("state() 返回快照：外部改动不影响内部状态", () => {
    const f = 建立()
    const 快照 = f.controller.state()
    快照.phase = "recording"

    expect(f.controller.state().phase).toBe("idle")
  })

  test("elapsedMs 从进入 recording 起算，finalizing 期间继续，清理后归零", async () => {
    vi.useFakeTimers()
    try {
      let 时钟 = 1000
      const f = 建立({ now: () => 时钟 })
      await 到录音(f)
      expect(f.controller.elapsedMs()).toBe(0)

      时钟 = 3500
      vi.advanceTimersByTime(1000)
      expect(f.controller.elapsedMs()).toBe(2500)

      f.controller.toggle()
      expect(f.controller.state().phase).toBe("finalizing")
      时钟 = 4500
      vi.advanceTimersByTime(1000)
      expect(f.controller.elapsedMs()).toBe(3500)

      f.ws().下行({ type: "session.closed" })
      expect(f.controller.state().phase).toBe("idle")
      expect(f.controller.elapsedMs()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * T015 / US3：错误码映射与边界路径。
 *
 * 约定的单一出处是 `exports.VOICE_ERROR`（T002 冻结的 8 个 key）：
 * - 事件优先、关闭码兜底，同一会话只提示一次（`reported` 标记 + 释放时摘 handlers）；
 * - 401/backend/已建立连接后异常断线 → `error`；429/4429/4408/权限拒绝/握手期连不上 → `idle`
 *   （允许重试，已插入 final 保留）；
 * - 所有错误路径与 `cancel()` / `dispose()` 复用同一个 `release()`（`LEARNINGS #002-06`）。
 */
describe("T015 错误事件映射（事件优先）", () => {
  test("error.unauthorized → error/voice.error.auth；释放资源且不自动重试", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "error", code: "unauthorized", recoverable: false })

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.auth" })
    expect(f.调用.onError).toEqual(["voice.error.auth"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)

    // 不自动重试：等一轮事件循环也不得发起新会话。
    await 排空()
    expect(f.调用.getUserMedia).toBe(1)
    expect(f.调用.createWebSocket).toBe(1)

    // error 上 toggle = dismiss：回 idle，仍不自动开始。
    f.controller.toggle()
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.getUserMedia).toBe(1)
  })

  test("error.backend_unavailable → error/voice.error.network", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "error", code: "backend_unavailable", recoverable: false })

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
  })

  test("[FR-025] error.session_timeout → idle/voice.error.sessionTimeout；已插入 final 保留、允许重试", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "final", text: "已插入的一段" })
    f.ws().下行({ type: "error", code: "session_timeout", recoverable: false })

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.sessionTimeout"])
    // 已插入的 final 不得撤销/清空（engine 只负责交出去，不会回调删除）。
    expect(f.调用.onFinal).toEqual(["已插入的一段"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)

    // 空闲态允许用户再次发起（重试）。
    f.controller.toggle()
    await 排空()
    expect(f.调用.getUserMedia).toBe(2)
    expect(f.调用.createWebSocket).toBe(2)
    expect(f.ws()).not.toBe(undefined)

    f.controller.cancel()
  })

  test("error.capacity → idle/voice.error.busy；允许重试", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().下行({ type: "error", code: "capacity", recoverable: false })

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.busy"])
    expect(f.调用.onFinal).toEqual([])
    expect(f.ws().closeCalls).toBe(1)

    f.controller.toggle()
    await 排空()
    expect(f.调用.getUserMedia).toBe(2)

    f.controller.cancel()
  })

  test("未知 error.code / bad_request → error/voice.error.network", async () => {
    for (const code of ["bad_request", "未来新增码", ""]) {
      const f = 建立()
      await 到录音(f)
      f.ws().下行({ type: "error", code, recoverable: false })
      expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
      expect(f.调用.onError).toEqual(["voice.error.network"])
      expect(f.轨道.停止次数).toBe(1)
      expect(f.上下文[0].关闭次数).toBe(1)
      expect(f.ws().closeCalls).toBe(1)
    }
  })

  test("事件优先于关闭码：先收 error.unauthorized，随后 4408 关闭不得改写、不重复提示", async () => {
    const f = 建立()
    await 到录音(f)
    // 关闭回调会在 fail 时被摘掉；这里先抓住引用，模拟「关闭事件已在队列里」。
    const 关闭 = f.ws().onclose!

    f.ws().下行({ type: "error", code: "unauthorized", recoverable: false })
    关闭({ code: 4408 })

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.auth" })
    expect(f.调用.onError).toEqual(["voice.error.auth"])
    expect(f.ws().closeCalls).toBe(1)
  })

  test("同一会话只提示一次：重复 error 事件不重复 onError", async () => {
    const f = 建立()
    await 到录音(f)
    const 下行 = f.ws().onmessage!

    下行({ data: JSON.stringify({ type: "error", code: "capacity", recoverable: false }) })
    下行({ data: JSON.stringify({ type: "error", code: "unauthorized", recoverable: false }) })

    expect(f.调用.onError).toEqual(["voice.error.busy"])
    expect(f.controller.state()).toEqual({ phase: "idle" })
  })
})

describe("T015 关闭码兜底", () => {
  test("4401 → error/voice.error.auth", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().服务端断开(4401)

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.auth" })
    expect(f.调用.onError).toEqual(["voice.error.auth"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
  })

  test("4404 → error/voice.error.network", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().服务端断开(4404)

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
  })

  test("4408 → idle/voice.error.sessionTimeout；已插入 final 保留", async () => {
    const f = 建立()
    await 到录音(f)
    f.ws().下行({ type: "final", text: "超时前已定稿" })

    f.ws().服务端断开(4408)

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.sessionTimeout"])
    expect(f.调用.onFinal).toEqual(["超时前已定稿"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
  })

  test("4429 → idle/voice.error.busy；允许重试", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().服务端断开(4429)

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.busy"])

    f.controller.toggle()
    await 排空()
    expect(f.调用.getUserMedia).toBe(2)

    f.controller.cancel()
  })

  test("1005 / 未知关闭码 → error/voice.error.network", async () => {
    for (const code of [1005, 4000]) {
      const f = 建立()
      await 到录音(f)
      f.ws().服务端断开(code)
      expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
      expect(f.调用.onError).toEqual(["voice.error.network"])
    }
  })

  test("finalizing 收到 1000 → idle（正常收尾，不报错）", async () => {
    const f = 建立()
    await 到录音(f)
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")

    f.ws().服务端断开(1000)

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual([])
    expect(f.ws().closeCalls).toBe(1)
  })

  test("connecting 阶段关闭码 4401 → error/voice.error.auth（error 事件丢失时兜底）", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()
    expect(f.controller.state().phase).toBe("connecting")

    f.ws().服务端断开(4401)

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.auth" })
    expect(f.调用.onError).toEqual(["voice.error.auth"])
    expect(f.ws().closeCalls).toBe(1)
  })

  test("connecting 阶段异常关闭 1006 → idle/voice.error.busy；允许重试（FR-032）", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()
    expect(f.controller.state().phase).toBe("connecting")

    // 网关级 429 拒绝 / 第二窗口：浏览器只看到握手失败或立即关闭，拿不到状态码。
    f.ws().服务端断开(1006)

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.busy"])
    expect(f.ws().closeCalls).toBe(1)

    f.controller.toggle()
    await 排空()
    expect(f.调用.getUserMedia).toBe(2)

    f.controller.cancel()
  })

  test("open 之后异常断开 1006 → error/voice.error.network（真断线语义不变）", async () => {
    const f = 建立()
    await 到录音(f)

    f.ws().服务端断开(1006)

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.ws().closeCalls).toBe(1)
  })

  test("HTTP 429 握手（注入工厂在 error 上暴露 status）→ idle/voice.error.rateLimited；允许重试", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()

    f.ws().报错(429)

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.rateLimited"])
    expect(f.ws().closeCalls).toBe(1)

    f.controller.toggle()
    await 排空()
    expect(f.调用.getUserMedia).toBe(2)

    f.controller.cancel()
  })
})

describe("T015 WS 建连同步抛错（createWebSocket 工厂异常）", () => {
  test("异常带 status=429 ⇒ idle/voice.error.rateLimited；允许重试", async () => {
    const f = 建立({ wsThrow: Object.assign(new Error("429"), { status: 429 }) })
    f.controller.toggle()
    await 排空()

    // 原生 WebSocket 拿不到握手状态；注入工厂透出 429 时按限流处理，且回 idle（可重试）。
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual(["voice.error.rateLimited"])
  })

  test("异常无 status（普通 Error）⇒ error/voice.error.network", async () => {
    const f = 建立({ wsThrow: new Error("boom") })
    f.controller.toggle()
    await 排空()

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
  })
})

describe("buildWsUrl：协议随页面（http → ws、https → wss）", () => {
  const 取location描述 = () => Object.getOwnPropertyDescriptor(globalThis, "location")
  function 设location(href: string) {
    Object.defineProperty(globalThis, "location", { value: { href }, configurable: true })
  }
  function 还原location(描述: PropertyDescriptor | undefined) {
    if (描述) Object.defineProperty(globalThis, "location", 描述)
    else delete (globalThis as Record<string, unknown>).location
  }

  test("[FR-017] https 页面 ⇒ wss:// 同源地址", async () => {
    const 原描述 = 取location描述()
    try {
      设location("https://example.test/case/x")
      const f = 建立()
      f.controller.toggle()
      await 排空()

      expect(f.ws().url.startsWith("wss://example.test/stt/ws/transcribe")).toBe(true)
      f.controller.cancel()
    } finally {
      还原location(原描述)
    }
  })

  test("http 页面 ⇒ ws:// 同源地址", async () => {
    const 原描述 = 取location描述()
    try {
      设location("http://example.test/case/x")
      const f = 建立()
      f.controller.toggle()
      await 排空()

      expect(f.ws().url.startsWith("ws://example.test/stt/ws/transcribe")).toBe(true)
      f.controller.cancel()
    } finally {
      还原location(原描述)
    }
  })
})

describe("T015 边界：track.ended / visibilitychange / dispose", () => {
  test("recording 中 track.ended → error/voice.error.network，释放资源并摘监听（FR-068）", async () => {
    const f = 建立()
    await 到录音(f)

    f.轨道.触发结束()

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
    expect(f.轨道.监听数("ended")).toBe(0)
  })

  test("finalizing 中 track.ended 也不得静默继续 → error/voice.error.network", async () => {
    const f = 建立()
    await 到录音(f)
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")

    f.轨道.触发结束()

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.轨道.监听数("ended")).toBe(0)
  })

  test("取消后 track.ended 不得报复性报错", async () => {
    const f = 建立()
    await 到录音(f)
    f.controller.cancel()

    f.轨道.触发结束()

    expect(f.调用.onError).toEqual([])
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.轨道.监听数("ended")).toBe(0)
  })

  test("recording 中 hidden + AudioContext 挂起 → error/voice.error.network，释放并摘监听（FR-069）", async () => {
    const 文档 = new FakeDocument()
    const f = 建立({ document: 文档 as unknown as Document })
    await 到录音(f)

    f.上下文[0].挂起()
    文档.隐藏()

    expect(f.controller.state()).toEqual({ phase: "error", error: "voice.error.network" })
    expect(f.调用.onError).toEqual(["voice.error.network"])
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
    expect(文档.监听数()).toBe(0)
  })

  test("hidden 但 AudioContext 仍 running → 不得取消（不是「隐藏就一律取消」）", async () => {
    const 文档 = new FakeDocument()
    const f = 建立({ document: 文档 as unknown as Document })
    await 到录音(f)

    文档.隐藏()

    expect(f.controller.state()).toEqual({ phase: "recording" })
    expect(f.调用.onError).toEqual([])
    expect(f.轨道.停止次数).toBe(0)
    expect(f.ws().closeCalls).toBe(0)

    f.controller.cancel()
    expect(文档.监听数()).toBe(0)
  })

  test("AudioContext 挂起但页面仍可见 → 不得报错（真的派发 visibilitychange）", async () => {
    const 文档 = new FakeDocument()
    const f = 建立({ document: 文档 as unknown as Document })
    await 到录音(f)
    expect(文档.监听数()).toBe(1)

    // 前提：页面可见（可见性来源缺省就是 visible），音频上下文被挂起；真的派发事件，
    // 让用例走到 controller 的 hidden 判定，而不是只改状态属性空转（`LEARNINGS #005-18`）。
    expect(文档.visibilityState).toBe("visible")
    f.上下文[0].挂起()
    文档.派发()

    expect(f.controller.state()).toEqual({ phase: "recording" })
    expect(f.调用.onError).toEqual([])
    expect(f.轨道.停止次数).toBe(0)
    expect(f.上下文[0].关闭次数).toBe(0)
    expect(f.ws().closeCalls).toBe(0)
    expect(文档.监听数()).toBe(1)

    f.controller.cancel()
  })

  test("[FR-014] dispose() 与错误路径共用释放：停 track/关 ctx/关 WS/摘两类监听", async () => {
    const 文档 = new FakeDocument()
    const f = 建立({ document: 文档 as unknown as Document })
    await 到录音(f)
    expect(f.轨道.监听数("ended")).toBe(1)
    expect(文档.监听数()).toBe(1)

    f.controller.dispose()

    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.轨道.停止次数).toBe(1)
    expect(f.上下文[0].关闭次数).toBe(1)
    expect(f.ws().closeCalls).toBe(1)
    expect(f.轨道.监听数("ended")).toBe(0)
    expect(文档.监听数()).toBe(0)

    // 释放后迟到的边界事件不得再改写状态。
    文档.隐藏()
    f.轨道.触发结束()
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.onError).toEqual([])
  })
})

describe("T002 onStateChange（共享层适配）", () => {
  test("各相位依次通知：requesting_permission → connecting → recording → finalizing → idle", async () => {
    const f = 建立({ onStateChange: () => {} })

    f.controller.toggle()
    expect(f.调用.stateChanges).toEqual([{ phase: "requesting_permission" }])

    await 排空()
    expect(f.调用.stateChanges).toEqual([{ phase: "requesting_permission" }, { phase: "connecting" }])

    f.ws().开启()
    await 排空()
    expect(f.controller.state().phase).toBe("recording")
    expect(f.调用.stateChanges.at(-1)).toEqual({ phase: "recording" })

    f.controller.toggle()
    expect(f.调用.stateChanges.at(-1)).toEqual({ phase: "finalizing" })

    f.ws().下行({ type: "session.closed" })
    expect(f.调用.stateChanges).toEqual([
      { phase: "requesting_permission" },
      { phase: "connecting" },
      { phase: "recording" },
      { phase: "finalizing" },
      { phase: "idle" },
    ])
  })

  test("error / idle 落点快照：error 带 key、idle 不带；onError 仍恰一次", async () => {
    const f = 建立({ onStateChange: () => {} })
    await 到录音(f)

    f.轨道.触发结束()

    expect(f.调用.stateChanges).toEqual([
      { phase: "requesting_permission" },
      { phase: "connecting" },
      { phase: "recording" },
      { phase: "error", error: "voice.error.network" },
    ])
    expect(f.调用.onError).toEqual(["voice.error.network"])

    const g = 建立({ deny: true, onStateChange: () => {} })
    g.controller.toggle()
    await 排空()

    // 权限拒绝走 idle 落点：快照只剩 phase，错误提示仍只通过 onError 发一次。
    expect(g.调用.stateChanges).toEqual([{ phase: "requesting_permission" }, { phase: "idle" }])
    expect(g.调用.onError).toEqual(["voice.error.permission"])
  })

  test("取消后不再触发：迟到的授权返回与 WS open 不产生通知", async () => {
    const f = 建立({ deferMedia: true, onStateChange: () => {} })
    f.controller.toggle()
    expect(f.调用.stateChanges).toEqual([{ phase: "requesting_permission" }])

    f.controller.cancel()
    expect(f.调用.stateChanges).toEqual([{ phase: "requesting_permission" }, { phase: "idle" }])

    f.解开授权()
    await 排空()
    expect(f.调用.stateChanges).toEqual([{ phase: "requesting_permission" }, { phase: "idle" }])
    expect(f.轨道.停止次数).toBe(1)

    const g = 建立({ onStateChange: () => {} })
    g.controller.toggle()
    await 排空()
    expect(g.controller.state().phase).toBe("connecting")
    const 取消前通知数 = g.调用.stateChanges.length

    g.controller.cancel()
    expect(g.调用.stateChanges.length).toBe(取消前通知数 + 1)

    g.ws().开启()
    await 排空()
    expect(g.调用.stateChanges.length).toBe(取消前通知数 + 1)
    expect(g.controller.state().phase).toBe("idle")
  })

  test("不传 onStateChange：既有调用方零变化，状态迁移照旧", async () => {
    const f = 建立()
    await 到录音(f)
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")
    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.调用.stateChanges).toEqual([])
  })
})

describe("031 多模式 diarizationSession query [FR-013][FR-030]", () => {
  function 期望无会话URL(): string {
    let 基: URL
    try {
      基 = new URL(typeof globalThis.location?.href === "string" ? globalThis.location.href : "")
      if (基.protocol !== "http:" && 基.protocol !== "https:") 基 = new URL("http://localhost/")
    } catch {
      基 = new URL("http://localhost/")
    }
    const 协议 = 基.protocol === "https:" ? "wss:" : "ws:"
    return `${协议}//${基.host}/stt/ws/transcribe?model=paraformer-zh-streaming`
  }

  test("[FR-030] 未传 diarizationSessionId：WS URL 与现状逐字一致（无新增 query）", async () => {
    const f = 建立()
    f.controller.toggle()
    await 排空()
    expect(f.ws().url).toBe(期望无会话URL())
    expect(new URL(f.ws().url).search).toBe("?model=paraformer-zh-streaming")
    expect(new URL(f.ws().url).searchParams.has("diarizationSession")).toBe(false)
  })

  test("[FR-030] diarizationSessionId 返回 undefined 或空串：不追加 query", async () => {
    for (const 值 of [() => undefined, () => ""] as const) {
      const f = 建立({ diarizationSessionId: 值 })
      f.controller.toggle()
      await 排空()
      expect(f.ws().url).toBe(期望无会话URL())
      expect(new URL(f.ws().url).searchParams.has("diarizationSession")).toBe(false)
    }
  })

  test("[FR-013] 非空会话 ID 追加 &diarizationSession=<encodeURIComponent(id)>，状态机语义不变", async () => {
    const id = "会话 a/b?c=d&e"
    const f = 建立({ diarizationSessionId: () => id })
    await 到录音(f)

    const url = new URL(f.ws().url)
    expect(url.pathname).toBe("/stt/ws/transcribe")
    expect(url.searchParams.get("model")).toBe("paraformer-zh-streaming")
    expect(url.searchParams.get("diarizationSession")).toBe(id)
    expect(f.ws().url).toBe(`${期望无会话URL()}&diarizationSession=${encodeURIComponent(id)}`)
    expect(f.ws().url).toContain("%20")
    expect(f.ws().url).not.toContain("+")

    // 定稿/取消语义不受影响。
    f.controller.toggle()
    expect(f.controller.state().phase).toBe("finalizing")
    f.ws().下行({ type: "session.closed" })
    expect(f.controller.state()).toEqual({ phase: "idle" })
    expect(f.controller.elapsedMs()).toBe(0)
    expect(f.controller.droppedFrames()).toBe(0)
  })

  test("[FR-013] 每次建连读取当前 getter 值（换会话后 URL 随之变化）", async () => {
    let sid: string | undefined = "会话一"
    const f = 建立({ diarizationSessionId: () => sid })
    await 到录音(f)
    expect(new URL(f.ws().url).searchParams.get("diarizationSession")).toBe("会话一")

    f.controller.cancel()
    sid = "会话二"
    await 到录音(f)
    expect(new URL(f.ws().url).searchParams.get("diarizationSession")).toBe("会话二")
  })
})
