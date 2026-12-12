import { describe, expect, test } from "bun:test"
import { 浏览器语音依赖, isVoiceSupported, type VoiceSupportEnv } from "./support"

/**
 * 语音能力探测（025 T006 / US1 / FR-036）。
 *
 * ## 这一条真正在测什么
 *
 * 只测**判据本身**：三件能力（`mediaDevices` / `WebSocket` / `AudioContext`）**缺一即 false**。
 * 每一项都单独拆掉一次，防止「只看一个能力」的实现蒙混过关（`LEARNINGS #002-06`：
 * 同一前提别只在一处判）。
 *
 * ## 为什么默认环境用「装上再还原」而不是断本机结果
 *
 * 三个运行时的能力矩阵各不相同（Bun 有 WebSocket、没有 AudioContext；happy-dom 有 navigator
 * 但无 `mediaDevices`）⇒ 断「本机默认返回 false」等于把用例焊死在当前依赖版本上。
 * 改为**临时装三件能力、调用无参形式、再还原**：既证明默认路径真的去读 `globalThis`，
 * 又不受运行环境影响。
 */

const 全都有: VoiceSupportEnv = {
  mediaDevices: { getUserMedia: () => Promise.resolve() },
  WebSocket: { readyState: 0 },
  AudioContext: { state: "suspended" },
}

/** 还原一条临时属性：原来有描述符就按原样写回，否则删掉我们加的那条。 */
function 还原(目标: object, 名: string, 原: PropertyDescriptor | undefined) {
  if (原) Object.defineProperty(目标, 名, 原)
  else Reflect.deleteProperty(目标, 名)
}

describe("三能力齐全 ⇒ true", () => {
  test("mediaDevices / WebSocket / AudioContext 都给了", () => {
    expect(isVoiceSupported(全都有)).toBe(true)
  })
})

describe("缺一即 false（逐项拆，防止只看一个能力）", () => {
  test("缺 `mediaDevices` ⇒ false", () => {
    expect(isVoiceSupported({ ...全都有, mediaDevices: undefined })).toBe(false)
  })

  test("缺 `WebSocket` ⇒ false", () => {
    expect(isVoiceSupported({ ...全都有, WebSocket: undefined })).toBe(false)
  })

  test("缺 `AudioContext` ⇒ false", () => {
    expect(isVoiceSupported({ ...全都有, AudioContext: undefined })).toBe(false)
  })

  test("三个全缺 ⇒ false", () => {
    expect(isVoiceSupported({ mediaDevices: undefined, WebSocket: undefined, AudioContext: undefined })).toBe(false)
  })

  test("空对象 ⇒ false（没给任何能力不等于「没传参数」）", () => {
    expect(isVoiceSupported({})).toBe(false)
  })

  test("显式 null 也按缺失算（浏览器里这些字段可能是 null）", () => {
    expect(isVoiceSupported({ mediaDevices: null, WebSocket: null, AudioContext: null })).toBe(false)
  })
})

describe("默认环境：读 globalThis 上的三件能力，不抛", () => {
  test("不传参数时读的是全局能力（临时装上三件 ⇒ true），随后原样还原", () => {
    const 原AudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
    const 原WebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
    const 原MediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")

    Object.defineProperty(globalThis, "AudioContext", { value: { state: "suspended" }, configurable: true })
    Object.defineProperty(globalThis, "WebSocket", { value: { readyState: 0 }, configurable: true })
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: () => Promise.resolve() },
      configurable: true,
    })
    try {
      expect(isVoiceSupported()).toBe(true)
    } finally {
      还原(globalThis, "AudioContext", 原AudioContext)
      还原(globalThis, "WebSocket", 原WebSocket)
      还原(navigator, "mediaDevices", 原MediaDevices)
    }
  })

  test("即使全局一个能力都没有，返回 false 而不抛（typeof 守卫）", () => {
    const 原AudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
    const 原WebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
    const 原MediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")

    Object.defineProperty(globalThis, "AudioContext", { value: undefined, configurable: true })
    Object.defineProperty(globalThis, "WebSocket", { value: undefined, configurable: true })
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true })
    try {
      expect(isVoiceSupported()).toBe(false)
    } finally {
      还原(globalThis, "AudioContext", 原AudioContext)
      还原(globalThis, "WebSocket", 原WebSocket)
      还原(navigator, "mediaDevices", 原MediaDevices)
    }
  })
})

/**
 * 真实工厂（025 T008）。只钉**三件能力各自的构造参数**——地址拼接归 controller 的
 * `buildWsUrl`（那一份有用例），采样率是契约值，约束原样透传。
 */
describe("浏览器语音依赖：三件能力的真实构造", () => {
  test("`getUserMedia` 把约束原样交给 `navigator.mediaDevices.getUserMedia`", async () => {
    const 原MediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
    const 收到: MediaStreamConstraints[] = []
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: (constraints: MediaStreamConstraints) => {
          收到.push(constraints)
          return Promise.resolve({ getTracks: () => [] })
        },
      },
      configurable: true,
    })
    try {
      const 约束: MediaStreamConstraints = { audio: { channelCount: 1 } }
      await 浏览器语音依赖().getUserMedia(约束)
      expect(收到).toEqual([约束])
    } finally {
      还原(navigator, "mediaDevices", 原MediaDevices)
    }
  })

  test("`createWebSocket` 用**传入的地址**构造（工厂不拼地址）", () => {
    const 原WebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
    const 造过的: string[] = []
    class 假WebSocket {
      constructor(public url: string) {
        造过的.push(url)
      }
    }
    Object.defineProperty(globalThis, "WebSocket", { value: 假WebSocket, configurable: true })
    try {
      const 地址 = "wss://example.test/stt/ws/transcribe?model=paraformer-zh-streaming"
      浏览器语音依赖().createWebSocket(地址)
      expect(造过的).toEqual([地址])
    } finally {
      还原(globalThis, "WebSocket", 原WebSocket)
    }
  })

  test("`createAudioContext` 以 `sampleRate: 16000` 构造", () => {
    const 原AudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
    const 选项: Array<AudioContextOptions | undefined> = []
    // 用普通 function 而不是只有构造器的 class：它可被 `new`（箭头函数不可），又避开
    // oxlint 的 `no-extraneous-class`（只记录参数，不模拟上下文行为）。
    function 假AudioContext(options?: AudioContextOptions) {
      选项.push(options)
      return {}
    }
    Object.defineProperty(globalThis, "AudioContext", { value: 假AudioContext, configurable: true })
    try {
      浏览器语音依赖().createAudioContext()
      expect(选项).toEqual([{ sampleRate: 16000 }])
    } finally {
      还原(globalThis, "AudioContext", 原AudioContext)
    }
  })
})
