import type { VoicePhase, VoiceState } from "./types"

/**
 * 语音状态机与 WS 协议骨架（025 T004 / US1；错误映射与边界见 T015 / US3）。
 *
 * ## 职责边界
 *
 * 只做「状态迁移 + 建连 + 搬运帧 + 消费四类下行事件」：
 * - 采样率转换、降采样、40ms 切帧全部在 `pcm-worklet.js`（T003）里，controller 收到
 *   `ArrayBuffer` 就原样 `ws.send`，**不重算**（`LEARNINGS #002-06`：同一前提只留一个出处）。
 * - 错误码 → 文案 key 的映射（`error.code` 与关闭码 4401/4404/4408/4429/1006、握手 429、
 *   `track.ended`、`visibilitychange`）集中在下方 `errorEventOutcome` / `closeOutcome` 两个函数；
 *   所有出口只认 `VOICE_ERROR`（T002 冻结的 8 个 key），不另立 key。
 * - **事件优先、关闭码兜底**：同一会话只提示一次（`reported` 标记），且错误路径统一走
 *   `release()`，与 `cancel()` / `dispose()` 共用（`LEARNINGS #002-06`）。
 *
 * ## 状态可达性（`LEARNINGS #008-04`）
 *
 * `error` 与 `idle` 两种失败出口都由真实事件可达：4401/4404/未知码/断线/track 结束/后台挂起
 * 走 `error`；4429/429/4408/权限拒绝/握手期连不上 走 `idle`（工具条恢复、允许用户重试）。
 * 不存在「写得出来但到不了」的态。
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
  /**
   * 可见性来源（FR-069）。缺省 `globalThis.document`；测试注入假对象。
   * 只加可选字段，既有必填字段名与形状保持不变（T004/T007 已按现形状接线）。
   */
  document?: Document
  /**
   * 新增（030 T002）：每次 `setPhase()` 后通知当前状态快照。
   * 既有调用方不传即零行为变化；错误路径仍只通过 `onError` 提示一次。
   */
  onStateChange?: (state: VoiceState) => void
  /**
   * 新增（031 T010 / 契约 §3.3）：仅多模式录音提供；返回非空 sessionId 时
   * WS URL 追加 `&diarizationSession=<encodeURIComponent(id)>`，返回 undefined/空串
   * 或不传时 URL 与现状逐字一致（单人口述/右栏不传）。
   */
  diarizationSessionId?: () => string | undefined
}

export interface VoiceController {
  toggle(): void
  cancel(): void
  /** 全量释放（组件卸载等）：与错误路径共用 `release()`，不产生提示。 */
  dispose(): void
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
function buildWsUrl(sessionId?: string): string {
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
  const 基础 = url.toString()
  if (sessionId === undefined || sessionId === "") return 基础
  // 契约 §3.3 指定 encodeURIComponent（区别于 URLSearchParams 把空格编码成 `+`）。
  return `${基础}&diarizationSession=${encodeURIComponent(sessionId)}`
}

/** 失败落点：`error` 是终止态（需用户 dismiss）；`idle` 是工具条恢复、允许重试的收尾。 */
type 失败出口 = "error" | "idle"

interface 失败结果 {
  key: string
  outcome: 失败出口
}

/**
 * 下行 `error` 事件 → 文案 key + 落点（契约 §3.1/§4）。
 * 未知码按「语音不可用」兜底，不得静默继续。
 */
function errorEventOutcome(code: string): 失败结果 {
  switch (code) {
    case "unauthorized":
      return { key: VOICE_ERROR.auth, outcome: "error" }
    case "backend_unavailable":
      return { key: VOICE_ERROR.network, outcome: "error" }
    case "session_timeout":
      // 已收到的 final 已由 T009 逐段落字；这里只回 idle，不撤销已插入内容。
      return { key: VOICE_ERROR.sessionTimeout, outcome: "idle" }
    case "capacity":
      return { key: VOICE_ERROR.busy, outcome: "idle" }
    default:
      return { key: VOICE_ERROR.network, outcome: "error" }
  }
}

/**
 * WS 关闭码 → 文案 key + 落点（契约 §3.3）。
 * 只在「没收到 `error` 事件」时兜底；4408/4429 仍回 idle（允许重试、保留已插入 final）。
 */
function closeOutcome(code: number | undefined): 失败结果 {
  switch (code) {
    case 4401:
      return { key: VOICE_ERROR.auth, outcome: "error" }
    case 4404:
      return { key: VOICE_ERROR.network, outcome: "error" }
    case 4408:
      return { key: VOICE_ERROR.sessionTimeout, outcome: "idle" }
    case 4429:
      return { key: VOICE_ERROR.busy, outcome: "idle" }
    // 原生 WebSocket 不暴露握手 HTTP 状态；若注入工厂把 429 透到事件/异常上，按限流处理。
    case 429:
      return { key: VOICE_ERROR.rateLimited, outcome: "idle" }
    default:
      return { key: VOICE_ERROR.network, outcome: "error" }
  }
}

/** 从注入工厂抛出的异常或 error 事件上读 HTTP 状态码（原生浏览器通常读不到）。 */
function httpStatusOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const status = Reflect.get(value, "status")
  return typeof status === "number" ? status : undefined
}

export function createVoiceController(deps: VoiceControllerDeps): VoiceController {
  const now = deps.now ?? (() => Date.now())
  const 文档: Document | undefined =
    deps.document ?? (globalThis as { document?: Document }).document

  let phase: VoicePhase = "idle"
  let errorKey: string | undefined
  let epoch = 0
  let dropped = 0
  let lastPartialSeq = -1
  /** 本会话是否已提示过错误：`error` 事件 + 关闭码 / 重复事件只允许一次 onError。 */
  let reported = false

  let recordingStartedAt = 0
  let elapsed = 0
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined

  let ws: WebSocket | undefined
  let stream: MediaStream | undefined
  let ctx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let workletNode: AudioWorkletNode | undefined

  /** track `ended` 的摘除函数；release 时逐个调用（`LEARNINGS #002-06`：只存一处）。 */
  let trackCleanups: Array<() => void> = []
  let visibilityListener: (() => void) | undefined

  function setPhase(next: VoicePhase, error?: string) {
    phase = next
    errorKey = error
    deps.onStateChange?.(state())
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

  /** 给每个音轨挂 `ended`（FR-068）；摘除函数统一存进 `trackCleanups`，由 release 收口。 */
  function watchTrackEnded(media: MediaStream, myEpoch: number) {
    for (const track of media.getTracks()) {
      if (typeof track.addEventListener !== "function") continue
      const 结束 = () => {
        if (epoch !== myEpoch) return
        // 只在采集会话内算错误；已取消/已收尾的会话被新会话复用 phase 时由 epoch 拦住。
        if (phase !== "recording" && phase !== "finalizing") return
        fail(VOICE_ERROR.network)
      }
      track.addEventListener("ended", 结束)
      trackCleanups.push(() => {
        if (typeof track.removeEventListener === "function") {
          try {
            track.removeEventListener("ended", 结束)
          } catch {
            // 个别假件/实现不认已摘的监听，忽略。
          }
        }
      })
    }
  }

  function clearTrackWatchers() {
    const 清理 = trackCleanups
    trackCleanups = []
    for (const 摘除 of 清理) 摘除()
  }

  /**
   * 后台节流检测（FR-069）：只有「页面已隐藏 **且** 音频上下文被挂起」才算采集中断。
   * 不采用「隐藏就一律取消」——可见但上下文被挂起的场景不能误伤。
   */
  function watchVisibility(myEpoch: number) {
    if (!文档 || typeof 文档.addEventListener !== "function") return
    detachVisibility()
    const 处理 = () => {
      if (epoch !== myEpoch) return
      if (phase !== "recording" && phase !== "finalizing") return
      if (文档.visibilityState !== "hidden") return
      const audio = ctx
      // finalizing 时采集已正常停止（ctx 已关），没有「被挂起」可判；不把缺失当挂起。
      if (!audio || audio.state === "running") return
      fail(VOICE_ERROR.network)
    }
    visibilityListener = 处理
    文档.addEventListener("visibilitychange", 处理)
  }

  function detachVisibility() {
    const 处理 = visibilityListener
    visibilityListener = undefined
    if (!处理 || !文档 || typeof 文档.removeEventListener !== "function") return
    try {
      文档.removeEventListener("visibilitychange", 处理)
    } catch {
      // 同上：已摘的监听重复摘可忽略。
    }
  }

  /** 全量收尾：定时器、采集、WS、两类边界监听各一次。 */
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
    detachVisibility()
    clearTrackWatchers()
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

  /** 统一失败出口：同一会话只提示一次；`idle` 落点不携带 error key（工具条恢复）。 */
  function fail(key: string, outcome: 失败出口 = "error") {
    if (reported) return
    reported = true
    if (outcome === "idle") setPhase("idle")
    else setPhase("error", key)
    release()
    deps.onError(key)
  }

  function finish() {
    // 031：先释放/关闭 WS，再把 idle 通知出去；下游（文档控制器）在 idle 回调里
    // 启动 diarization GET，避免 WS 尚未关闭就发起查询（与 /stt/ 单连接限流冲突）。
    release()
    setPhase("idle")
  }

  function handleIncoming(data: unknown) {
    if (typeof data !== "string") return
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      // FR-015：非法 JSON 记 debug 日志，不改状态、不插入。
      console.debug("[voice] 忽略下行：非法 JSON")
      return
    }
    if (!isRecord(parsed)) {
      // FR-015：非对象（含数组）同样只记日志。
      console.debug("[voice] 忽略下行：不是对象")
      return
    }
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
      case "error": {
        if (phase === "idle" || phase === "error") return
        // 事件优先：先到这里就按事件码落 key；随后到达的关闭码由 `reported` 拦掉。
        const { key, outcome } = errorEventOutcome(asString(event.code))
        fail(key, outcome)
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
        // FR-015：未知 type（含 stabilized / speech_start / speech_end）只记 debug 日志，
        // 不改状态、不插入。
        console.debug(`[voice] 忽略下行：未知 type ${String(event.type)}`)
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
      // 采集图必须闭环：麦克风源 → worklet → destination。少了 source→node 这一跳，
      // worklet 的 process() 永远拿不到输入，UI 进得了录音态却一个音频字节都不会上行。
      source.connect(node)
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
      const 会话ID = (() => {
        try {
          const 值 = deps.diarizationSessionId?.()
          return typeof 值 === "string" && 值 !== "" ? 值 : undefined
        } catch {
          return undefined
        }
      })()
      socket = deps.createWebSocket(buildWsUrl(会话ID))
    } catch (error) {
      // 原生 WebSocket 拿不到握手 HTTP 状态；注入工厂若把 429 透出来则按限流（可重试）。
      if (httpStatusOf(error) === 429) fail(VOICE_ERROR.rateLimited, "idle")
      else fail(VOICE_ERROR.network)
      return
    }
    ws = socket

    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined
      if (epoch !== myEpoch || phase !== "connecting") return
      // 3s 未 open：浏览器拿不到握手 HTTP 状态。网关级 429 / 第二窗口都表现为连不上，
      // 按「繁忙，另一个窗口可能正在使用」处理并回 idle（FR-032）。
      fail(VOICE_ERROR.busy, "idle")
    }, VOICE_HANDSHAKE_TIMEOUT_MS)

    socket.onopen = () => {
      if (epoch !== myEpoch || phase !== "connecting") return
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
      setPhase("recording")
      // 后台节流只在真实采集期有意义；随 release 一并摘除。
      watchVisibility(myEpoch)
      startClock(myEpoch)
      void startCapture(myEpoch)
    }

    socket.onmessage = (event) => {
      if (epoch !== myEpoch) return
      handleIncoming(event.data)
    }

    socket.onerror = (event) => {
      if (epoch !== myEpoch) return
      if (httpStatusOf(event) === 429) {
        fail(VOICE_ERROR.rateLimited, "idle")
        return
      }
      // 握手期无状态码的 onerror：与 3s 超时同义（网关级拒绝/第二窗口），给繁忙并回 idle。
      if (phase === "connecting") {
        fail(VOICE_ERROR.busy, "idle")
        return
      }
      if (phase === "recording" || phase === "finalizing") fail(VOICE_ERROR.network)
    }

    socket.onclose = (event) => {
      if (epoch !== myEpoch) return
      if (phase === "error" || phase === "idle") return
      // 正常收尾：finalizing 下 1000 = 服务端发完 session.closed 后的正常关闭。
      if (phase === "finalizing" && event.code === 1000) {
        finish()
        return
      }
      const { key, outcome } = closeOutcome(event.code)
      // 握手期拿不到 HTTP 状态：默认兜底（1006/1011/未知码）不是「已建立的连接断了」，
      // 而是没连上（网关 429 / 第二窗口），按繁忙 + idle 处理，允许直接重试（FR-032）。
      if (phase === "connecting" && outcome === "error" && key === VOICE_ERROR.network) {
        fail(VOICE_ERROR.busy, "idle")
        return
      }
      fail(key, outcome)
    }
  }

  function start() {
    const myEpoch = ++epoch
    lastPartialSeq = -1
    reported = false
    setPhase("requesting_permission")

    let request: Promise<MediaStream>
    try {
      request = Promise.resolve(deps.getUserMedia(VOICE_AUDIO_CONSTRAINTS))
    } catch {
      // FR-031：权限被拒回 idle（按钮恢复），下一次点击直接重新发起。
      fail(VOICE_ERROR.permission, "idle")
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
        watchTrackEnded(media, myEpoch)
        connect(myEpoch)
      },
      () => {
        if (epoch === myEpoch) fail(VOICE_ERROR.permission, "idle")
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

  /** 取消 / 卸载共用：epoch++ 让在途回调失效，随后只走一个 `release()`。 */
  function teardown() {
    // epoch++：让所有在途回调（授权、open、message、音频帧）失效（data-model §1.3 不变量 2）。
    epoch++
    setPhase("idle")
    release()
  }

  function cancel() {
    if (phase === "idle") return
    teardown()
  }

  function dispose() {
    // 即便当前已是 idle 也走一遍 release，允许调用方把「最后一次清理」交给它。
    teardown()
  }

  return { toggle, cancel, dispose, state, elapsedMs, droppedFrames: () => dropped }
}
