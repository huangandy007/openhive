import { describe, expect, test } from "bun:test"
import {
  FRAME_BYTES,
  FRAME_SAMPLES,
  TARGET_SAMPLE_RATE,
  downsample,
  floatToPcm16,
  sliceFrames,
} from "./pcm-worklet.js"

/**
 * 语音采集音频格式（025 T003）的纯函数用例。
 *
 * 冻结格式：16kHz、单声道、PCM16 小端、40ms = 640 samples = 1280 bytes；
 * 不完整尾帧**丢弃**（不补零、不保留）。这里钉的就是这几条字面量，
 * 状态机（T004）只负责「addModule 后搬运帧」，格式本身由本文件守。
 */

/** 生成正弦波：默认 1kHz、0.5 幅度、1 秒。 */
function 正弦(rate: number, freq = 1000, seconds = 1, amplitude = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds))
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / rate)
  return out
}

/** 以「正零穿越」估算频率；容差内即可，不引入 FFT 依赖。 */
function 估算频率(samples: Float32Array, rate: number): number {
  let crossings = 0
  for (let i = 1; i < samples.length; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) crossings++
  }
  return (crossings * rate) / samples.length
}

function 最大幅度(samples: Float32Array): number {
  let max = 0
  for (const value of samples) max = Math.max(max, Math.abs(value))
  return max
}

describe("冻结格式字面量", () => {
  test("16kHz、40ms 一帧 = 640 samples = 1280 bytes", () => {
    expect(TARGET_SAMPLE_RATE).toBe(16000)
    expect(FRAME_SAMPLES).toBe(640)
    expect(FRAME_BYTES).toBe(1280)
  })
})

describe("downsample", () => {
  test("48k 正弦降到 16k：采样点数、频率、幅度都在容差内", () => {
    const input = 正弦(48000)
    const output = downsample(input, 48000, 16000)

    // 1 秒输入 ⇒ 1 秒输出。
    expect(output.length).toBe(16000)
    expect(估算频率(output, 16000)).toBeGreaterThan(980)
    expect(估算频率(output, 16000)).toBeLessThan(1020)
    // 3 点均值只带来约 0.3% 衰减，幅度应贴近 0.5。
    expect(最大幅度(output)).toBeGreaterThan(0.48)
    expect(最大幅度(output)).toBeLessThanOrEqual(0.5)
  })

  test("44.1k 正弦降到 16k：频率仍在容差内（钉死「比率不能写死 3」）", () => {
    const input = 正弦(44100)
    const output = downsample(input, 44100, 16000)

    expect(output.length).toBe(16000)
    // 写死比率 3 时，44100 不是 3 的整数倍 ⇒ 读数越过输入尾部，先在这里出 NaN。
    expect(Array.from(output).every(Number.isFinite)).toBe(true)
    expect(估算频率(output, 16000)).toBeGreaterThan(980)
    expect(估算频率(output, 16000)).toBeLessThan(1020)
    expect(最大幅度(output)).toBeGreaterThan(0.45)
  })

  test("源采样率已是 16k ⇒ 原样返回（不重复降采样）", () => {
    const input = 正弦(16000, 440, 0.1)
    const output = downsample(input, 16000, 16000)
    expect(output.length).toBe(input.length)
    expect(Array.from(output)).toEqual(Array.from(input))
  })
})

describe("floatToPcm16", () => {
  test("float 映射到 int16：0/±1/±0.5/越界钳制/NaN 归零", () => {
    const pcm = floatToPcm16(new Float32Array([0, 1, -1, 0.5, -0.5, 2, -2, Number.NaN]))
    expect(Array.from(pcm)).toEqual([0, 32767, -32768, 16384, -16384, 32767, -32768, 0])
  })
})

describe("sliceFrames", () => {
  test("默认帧长恒为 1280 字节（640 samples）", () => {
    const frames = sliceFrames(new Int16Array(1280))
    expect(frames.length).toBe(2)
    for (const frame of frames) {
      expect(frame).toBeInstanceOf(Uint8Array)
      expect(frame.byteLength).toBe(1280)
    }
  })

  test("不完整尾帧丢弃：641 samples ⇒ 只发 1 帧，尾巴不补零", () => {
    expect(sliceFrames(new Int16Array(641)).length).toBe(1)
    expect(sliceFrames(new Int16Array(639)).length).toBe(0)
    expect(sliceFrames(new Int16Array(1281)).length).toBe(2)
  })

  test("输出是 PCM16 小端字节序", () => {
    // 0x1234 小端 ⇒ 34 12；-2 = 0xfffe 小端 ⇒ fe ff。
    const frames = sliceFrames(new Int16Array([0x1234, -2]), 4)
    expect(frames.length).toBe(1)
    expect(Array.from(frames[0])).toEqual([0x34, 0x12, 0xfe, 0xff])
  })

  test("自定义帧长按字节数切分，且要求偶数", () => {
    // 10 samples ÷ 4 samples/帧 ⇒ 2 帧，2 个采样尾巴丢弃。
    const frames = sliceFrames(new Int16Array(10), 8)
    expect(frames.length).toBe(2)
    expect(frames[0].byteLength).toBe(8)
    expect(() => sliceFrames(new Int16Array(4), 3)).toThrow()
  })
})

describe("worklet 文件可被 Bun import（registerProcessor 守卫）", () => {
  test("Bun 没有 AudioWorkletProcessor/registerProcessor 也不抛", () => {
    // 若模块顶层无条件 `extends AudioWorkletProcessor` 或调用 `registerProcessor`，
    // 上面那句 import 早就抛了，根本走不到这里。
    expect(typeof (globalThis as Record<string, unknown>).AudioWorkletProcessor).toBe("undefined")
    expect(typeof downsample).toBe("function")
  })
})
