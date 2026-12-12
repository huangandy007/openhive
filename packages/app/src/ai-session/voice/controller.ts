import type { VoicePhase, VoiceState } from "./types"

/**
 * 语音状态机与 WS 协议骨架（025 T004 / US1）。
 *
 * ## 职责边界
 *
 * 只做「状态迁移 + 建连 + 搬运帧 + 消费四类下行事件」：
 * - 采样率转换、降采样、40ms 切帧全部在 `pcm-worklet.js`（T003）里，controller 收到
 *   `ArrayBuffer` 就原样 `ws.send`，**不重算**（`LEARNINGS #002-06`：同一前提只留一个出处）。
 * - 错误码 → 文案 key 的完整映射（4401/4404/4408/4429/1006、`error.code`）留给 T015；
 *   本任务只保证状态机能进入 `error` 并释放资源，只用 `permission` / `busy` / `network` 三个 key。
 *
 * ## 竞态纪律
 *
 * 每次 `start()` 递增 `epoch`；授权返回、WS 的 open/message/error/close、worklet 帧回调
 * 一律先比对 epoch，过期回调**丢弃**。`cancel()` 也递增 epoch —— 取消后到达的 `final`
 * 与音频帧不得再落进输入框或 WS（`LEARNINGS #010-05`：并发回调只认当前会话，后到不覆盖已取消会话）。
 *
 * ## 资源释放
 *
 * 停 track、关 AudioContext、关 WS、清定时器集中在 `release()` / `stopCapture()`，
 * 靠「取出引用后立刻置空」保证幂等：重复调用各只发生一次（data-model §1.3 不变量 4）。
 */

/** 浏览器只允许同源路径接入语音服务（FR-017），模型名是 stt-server `models:` 的键。 */
export const VOICE_WS_PATH = "/stt/ws/transcribe"
export const VOICE_MODEL = "paraformer-zh-streaming"

/** `connecting` 阶段握手超时：3s 未 open 即失败（data-model §1.2）。 */
export const VOICE_HANDSHAKE_TIMEOUT_MS = 3_000

/** 上行背压阈值：超过 64KB 丢当前帧并计数（FR-013）。 */
export const VOICE_MAX_BUFFERED_BYTES = 64 * 1024

/**
 * 冻结的错误文案 key（T002 已建齐；T015 映射关闭码与 `error.code` 时复用这一份）。
 * controller 不产出成品文案，只把 key 交给 `onError`。
 */
export const VOICE_ERROR = {
  permission: "voice.error.permission",
  unsupported: "voice.error.unsupported",
  busy: "voice.error.busy",
  network: "voice.error.network",
  auth: "voice.error.auth",
  sessionTimeout: "voice.error.sessionTimeout",
  rateLimited: "voice.error.rateLimited",
  insertFailed: "voice.error.insertFailed",
} as const

/** 采集参数逐字来自契约（单声道 + 回声消除/噪声抑制/自动增益）。 */
export const VOICE_AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
}

export interface VoiceControllerDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createWebSocket: (url: string) => WebSocket
  createAudioContext: () => AudioContext
  onFinal: (text: string) => void
  onPreview: (stable: string, volatile: string) => void
  onError: (key: string) => void
  /** 计时注入点；不给就用 `Date.now`。 */
  now?: () => number
}

export interface VoiceController {
  toggle(): void
  cancel(): void
  state(): VoiceState
  elapsedMs(): number
  /**
   * FR-013 的背压丢帧计数（只增不减）。
   * 计数必须可观测：本任务没有 UI/指标出口，暴露一个只读计数器给接线方与测试用。
   */
  droppedFrames(): number
}

/** `WebSocket.OPEN` 的字面值；避免依赖宿主是否注入 `WebSocket` 构造器。 */
const WS_OPEN = 1

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** 下行 JSON 必须是对象（数组视为非法），下划线字段只做只读取值。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 同源 WS 地址：协议随页面走（http → ws、https → wss），`?model=` 必填。 */
function buildWsUrl(): string {
  // 非 http(s) 的 location（SSR / happy-dom 的 about:blank / file:）不能作为同源基址；
  // 真实页面永远有 http(s) href，这里只给测试与宿主兜底，不改变线上路径。
  let base: URL
  try {
    base = new URL(typeof globalThis.location?.href === "string" ? globalThis.location.href : "")
    if (base.protocol !== "http:" && base.protocol !== "https:") base = new URL("http://localhost/")
  } catch {
    base = new URL("http://localhost/")
  }
  const url = new URL(VOICE_WS_PATH, base)
  url.protocol = base.protocol === "https:" ? "wss:" : "ws:"
  url.searchParams.set("model", VOICE_MODEL)
  return url.toString()
}

export function createVoiceController(deps: VoiceControllerDeps): VoiceController {
  const now = deps.now ?? (() => Date.now())

  let phase: VoicePhase = "idle"
  let errorKey: string | undefined
  let epoch = 0
  let dropped = 0
  let lastPartialSeq = -1

  let recordingStartedAt = 0
  let elapsed = 0
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined

  let ws: WebSocket | undefined
  let stream: MediaStream | undefined
  let ctx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let workletNode: AudioWorkletNode | undefined

  function setPhase(next: VoicePhase, error?: string) {
    phase = next
    errorKey = error
  }

  /** 每次返回新对象：调用方改快照不会动到内部状态。 */
  function state(): VoiceState {
    return errorKey === undefined ? { phase } : { phase, error: errorKey }
  }

  function elapsedMs(): number {
    // 清理后（idle/error）计时归零；recording / finalizing 期间继续走（data-model §1.4）。
    return phase === "recording" || phase === "finalizing" ? elapsed : 0
  }

  function startClock(myEpoch: number) {
    recordingStartedAt = now()
    elapsed = 0
    if (elapsedTimer !== undefined) clearInterval(elapsedTimer)
    elapsedTimer = setInterval(() => {
      if (epoch !== myEpoch) return
      elapsed = now() - recordingStartedAt
    }, 1000)
  }

  /** 停止采集（不关 WS）：track 停一次、AudioContext 关一次、worklet 摘干净。 */
  function stopCapture() {
    const node = workletNode
    workletNode = undefined
    if (node) {
      node.port.onmessage = null
      try {
        node.disconnect()
      } catch {
        // 已断开时 disconnect 抛错可忽略；幂等由「取出后置空」保证。
      }
    }

    const source = sourceNode
    sourceNode = undefined
    if (source) {
      try {
        source.disconnect()
      } catch {
        // 同上。
      }
    }

    const audio = ctx
    ctx = undefined
    if (audio) {
      try {
        void audio.close()
      } catch {
        // close 已关闭的上下文不再抛错；个别实现同步抛也吞掉。
      }
    }

    const media = stream
    stream = undefined
    if (media) for (const track of media.getTracks()) track.stop()
  }

  /** 全量收尾：定时器、采集、WS 各一次。 */
  function release() {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    if (elapsedTimer !== undefined) {
      clearInterval(elapsedTimer)
      elapsedTimer = undefined
    }
    elapsed = 0
    stopCapture()

    const socket = ws
    ws = undefined
    if (!socket) return
    // 先摘事件，避免自己 close() 触发 onclose 再进一次状态机。
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try {
      socket.close()
    } catch {
      // 已关闭的连接重复 close 是空操作；个别实现抛错也吞掉。
    }
  }

  function fail(key: string) {
    setPhase("error", key)
    release()
    deps.onError(key)
  }

  function finish() {
    setPhase("idle")
    release()
  }

  function handleIncoming(data: unknown) {
    if (typeof data !== "string") return
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return // 非法 JSON：记 debug 的出口留给 T015，这里先保证不改状态。
    }
    if (!isRecord(parsed)) return
    const event = parsed

    switch (event.type) {
      case "partial": {
        // 只在录音期更新预览；seq 乱序/重复丢弃（data-model §3）。
        if (phase !== "recording") return
        const seq = event.seq
        if (typeof seq === "number") {
          if (seq <= lastPartialSeq) return
          lastPartialSeq = seq
        }
        deps.onPreview(asString(event.stable_text), asString(event.volatile_text))
        return
      }
      case "final": {
        // 只在 recording / finalizing 插入；空串与纯空白跳过（FR-065）。
        if (phase !== "recording" && phase !== "finalizing") return
        const text = asString(event.text)
        if (text.trim() === "") return
        deps.onFinal(text)
        return
      }
      case "session.closed": {
        if (phase === "finalizing") {
          finish()
          return
        }
        if (phase === "recording") {
          // 没发过 input_done 就收到收尾信号 = 异常断流（FR-033）。
          fail(VOICE_ERROR.network)
          return
        }
        return
      }
      default:
        // `error` 事件与未知 type 的错误映射归 T015；本任务按 FR-015 忽略。
        return
    }
  }

  async function startCapture(myEpoch: number) {
    try {
      const audio = deps.createAudioContext()
      ctx = audio
      // Vite 把 `new URL(..., import.meta.url)` 当资源处理；测试的假上下文只记录地址。
      await audio.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url).href)
      // addModule 期间可能已被 cancel（epoch 变）或状态已离开 recording：不再接线。
      if (epoch !== myEpoch || phase !== "recording") return

      const media = stream
      if (!media) return
      const source = audio.createMediaStreamSource(media)
      sourceNode = source

      const node = new AudioWorkletNode(audio, "pcm-worklet")
      workletNode = node
      node.port.onmessage = (event: MessageEvent) => {
        if (epoch !== myEpoch || phase !== "recording") return
        const frame: unknown = event.data
        if (!(frame instanceof ArrayBuffer)) return

        const socket = ws
        if (!socket) return
        // 背压：不得无限积压（FR-013）；等于阈值仍发，严格大于才丢。
        if (socket.bufferedAmount > VOICE_MAX_BUFFERED_BYTES) {
          dropped++
          return
        }
        socket.send(frame)
      }
      node.connect(audio.destination)
    } catch {
      // 迟到的 rejection 只在「同一会话、且仍在录音」时才算断流。
      // 不能只比 epoch：fail/finish/finishRecording 都不推进 epoch（finishRecording 更不能推进，
      // 否则 finalizing 期间收不到本会话的 final / session.closed）；状态已离开 recording 时
      // 再 fail 会把 finalizing 改写成 error、重复调 onError，或把 idle 推回 error。
      if (epoch === myEpoch && phase === "recording") fail(VOICE_ERROR.network)
    }
  }

  function connect(myEpoch: number) {
    setPhase("connecting")

    let socket: WebSocket
    try {
      socket = deps.createWebSocket(buildWsUrl())
    } catch {
      fail(VOICE_ERROR.busy)
      return
    }
    ws = socket

    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined
      if (epoch !== myEpoch || phase !== "connecting") return
      // 3s 未 open：按通道繁忙处理（本任务冻结的三个 key 里最贴近握手失败的一个）。
      fail(VOICE_ERROR.busy)
    }, VOICE_HANDSHAKE_TIMEOUT_MS)

    socket.onopen = () => {
      if (epoch !== myEpoch || phase !== "connecting") return
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
      setPhase("recording")
      startClock(myEpoch)
      void startCapture(myEpoch)
    }

    socket.onmessage = (event) => {
      if (epoch !== myEpoch) return
      handleIncoming(event.data)
    }

    socket.onerror = () => {
      if (epoch !== myEpoch) return
      if (phase === "connecting") fail(VOICE_ERROR.busy)
      else if (phase === "recording" || phase === "finalizing") fail(VOICE_ERROR.network)
    }

    socket.onclose = () => {
      if (epoch !== myEpoch) return
      if (phase === "connecting") fail(VOICE_ERROR.busy)
      else if (phase === "recording" || phase === "finalizing") fail(VOICE_ERROR.network)
    }
  }

  function start() {
    const myEpoch = ++epoch
    lastPartialSeq = -1
    setPhase("requesting_permission")

    let request: Promise<MediaStream>
    try {
      request = Promise.resolve(deps.getUserMedia(VOICE_AUDIO_CONSTRAINTS))
    } catch {
      fail(VOICE_ERROR.permission)
      return
    }

    request.then(
      (media) => {
        if (epoch !== myEpoch) {
          // 取消在授权返回之前发生：迟到的流必须停掉，不能残留麦克风占用（FR-014）。
          for (const track of media.getTracks()) track.stop()
          return
        }
        stream = media
        connect(myEpoch)
      },
      () => {
        if (epoch === myEpoch) fail(VOICE_ERROR.permission)
      },
    )
  }

  function finishRecording() {
    setPhase("finalizing")
    const socket = ws
    if (socket && socket.readyState === WS_OPEN) {
      try {
        socket.send(JSON.stringify({ type: "input_done" }))
      } catch {
        // 发送失败按断流处理：下面的 onclose/onerror 会进入 error。
      }
    }
    // 发完 input_done 立刻停止采集，保留 WS 等最后一段 final / session.closed。
    stopCapture()
  }

  function toggle() {
    if (phase === "idle") {
      start()
      return
    }
    if (phase === "error") {
      // data-model §1.2：error 上 toggle = dismiss，只清理回 idle，不自动开始新会话。
      setPhase("idle")
      release()
      return
    }
    if (phase === "recording") {
      finishRecording()
      return
    }
    // requesting_permission / connecting / finalizing：重入一律忽略，状态不变。
  }

  function cancel() {
    if (phase === "idle") return
    // epoch++：让所有在途回调（授权、open、message、音频帧）失效（data-model §1.3 不变量 2）。
    epoch++
    setPhase("idle")
    release()
  }

  return { toggle, cancel, state, elapsedMs, droppedFrames: () => dropped }
}
