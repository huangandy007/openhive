/**
 * 浏览器语音能力探测（025 T006 / US1 / FR-036）。
 *
 * 三件能力缺一即不可用（且要验到子能力，不能只看非空）：
 * - `navigator.mediaDevices.getUserMedia`：必须是函数（权限请求入口）；
 * - `WebSocket`：识别结果的下行通道；
 * - `AudioContext` 且暴露 `audioWorklet`：`AudioWorklet` 音频采集。
 *
 * 不可用时在控制台给出**一次**中文原因（含缺项清单），避免面板每次渲染刷屏（FR-034）。
 *
 * 默认从 `globalThis` 读，**不抛**：Bun / SSR 下 `AudioContext` 可能整个不存在，
 * 裸引用 `AudioContext` 会 ReferenceError。用 `globalThis as ...` 取属性（缺了就是 `undefined`），
 * 再统一走 `!= null` 判定。
 *
 * 环境做成**可注入参数**：单测逐项拆能力，不必改全局；默认路径另有用例守（见 `support.test.ts`）。
 */

export interface VoiceSupportEnv {
  mediaDevices?: unknown
  WebSocket?: unknown
  AudioContext?: unknown
}

/**
 * 从任意值上安全地取一个属性：目标不是对象 / 函数（含 `null`）就返回 `undefined`。
 * 走 `Reflect.get` 而不是类型断言——Bun / happy-dom 的类型里不一定有 `AudioContext`，
 * 断言成某个形状等于把「不存在」硬说成「存在」。
 */
function 取属性(目标: unknown, 名: string): unknown {
  if (目标 === null || 目标 === undefined) return undefined
  if (typeof 目标 !== "object" && typeof 目标 !== "function") return undefined
  return Reflect.get(目标, 名)
}

function 全局能力(): VoiceSupportEnv {
  const 导航 = 取属性(globalThis, "navigator")
  return {
    mediaDevices: 取属性(导航, "mediaDevices"),
    WebSocket: 取属性(globalThis, "WebSocket"),
    AudioContext: 取属性(globalThis, "AudioContext"),
  }
}

/**
 * `AudioContext` 是否暴露 `AudioWorklet`（FR-034 / US3-5）。
 *
 * 只看构造器的 `prototype.audioWorklet`；用 `in` 而不是读取值——浏览器里
 * `audioWorklet` 是 `BaseAudioContext.prototype` 上的 getter，拿 prototype 当 receiver
 * 直接读会抛 `Illegal invocation`。
 *
 * 不拿 `globalThis.AudioWorkletNode` 兜底：非安全上下文（非 HTTPS / 非 localhost）里
 * 这个构造器**存在**，但 `audioWorklet` 不可用、`addModule` 必失败；用它兜底会把
 * insecure 环境误判成「支持」，等用户按下麦克风才炸。
 */
function 暴露AudioWorklet(audioContext: unknown): boolean {
  const 原型 = 取属性(audioContext, "prototype")
  if (原型 === null || (typeof 原型 !== "object" && typeof 原型 !== "function")) return false
  return "audioWorklet" in (原型 as object)
}

/** 当前环境缺少的能力清单（中文名给控制台原因用；空数组 = 全部可用）。 */
function 缺失能力(env: VoiceSupportEnv): string[] {
  const 缺: string[] = []
  if (typeof 取属性(env.mediaDevices, "getUserMedia") !== "function") 缺.push("navigator.mediaDevices.getUserMedia")
  if (env.WebSocket == null) 缺.push("WebSocket")
  if (env.AudioContext == null) 缺.push("AudioContext")
  else if (!暴露AudioWorklet(env.AudioContext)) 缺.push("AudioWorklet")
  return 缺
}

/** 不可用原因是否已提示过（面板每次渲染都会调用探测，只允许刷一次）。 */
let 已提示原因 = false

/** 仅测试用：重置「不可用原因已提示」标志。生产代码不得调用。 */
export function 重置语音支持提示仅测试(): void {
  已提示原因 = false
}

/** 三能力齐全才算支持；`null` / `undefined` 都按缺失算。 */
export function isVoiceSupported(env: VoiceSupportEnv = 全局能力()): boolean {
  const 缺 = 缺失能力(env)
  if (缺.length === 0) return true
  if (!已提示原因) {
    已提示原因 = true
    // info 而不是 debug：DevTools 默认隐藏 Verbose 级别，而 FR-034 要求民警/支持人员
    // 能直接看到「为什么没有麦克风按钮」。只提示一次，不刷屏。
    console.info(`[voice] 浏览器语音不可用，缺少：${缺.join("、")}`)
  }
  return false
}

/**
 * 语音运行时需要的三件浏览器能力（025 T008）。
 *
 * 形状**逐字对齐** `voice/controller.ts` 的 `VoiceControllerDeps` 三件工厂——controller 是这一层的
 * 唯一消费者，不能在这里另立一套签名（`LEARNINGS #002-06`）。
 */
export interface VoiceRuntimeDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createWebSocket: (url: string) => WebSocket
  createAudioContext: () => AudioContext
}

/**
 * 真实浏览器工厂（025 T008）。
 *
 * ⚠️ **全局只在工厂里读，不在组件里读**：`SessionPanel` 收 `语音依赖?` 注入（测试喂假件），
 * 不传时才调这个函数。组件里直接 `navigator` / `WebSocket` / `AudioContext` 会让组件测试
 * 无法替换假件，也就无法驱动到 recording。
 *
 * ⚠️ **WS 地址不在这里拼**：`createWebSocket` 收的是 controller 已经按契约算好的同源地址
 * （`/stt/ws/transcribe?model=...`，协议随页面 http/https ⇒ ws/wss，见 controller.ts 的
 * `buildWsUrl`）。这一层只负责 `new WebSocket(url)`，不写第二份地址逻辑（`LEARNINGS #002-06`）。
 *
 * ⚠️ `sampleRate: 16000` 是契约采样率；浏览器给不出时由 T003 的 worklet 降采样兜住。
 */
export function 浏览器语音依赖(): VoiceRuntimeDeps {
  return {
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createWebSocket: (url) => new WebSocket(url),
    createAudioContext: () => new AudioContext({ sampleRate: 16000 }),
  }
}
