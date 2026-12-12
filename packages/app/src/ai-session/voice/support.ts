/**
 * 浏览器语音能力探测（025 T006 / US1 / FR-036）。
 *
 * 三件能力缺一即不可用：
 * - `navigator.mediaDevices`：权限请求与 `getUserMedia`；
 * - `WebSocket`：识别结果的下行通道；
 * - `AudioContext`：`AudioWorklet` 音频采集。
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

/** 三能力齐全才算支持；`null` / `undefined` 都按缺失算。 */
export function isVoiceSupported(env: VoiceSupportEnv = 全局能力()): boolean {
  return env.mediaDevices != null && env.WebSocket != null && env.AudioContext != null
}
