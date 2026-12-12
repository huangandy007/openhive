import { describe, expect, test } from "bun:test"
import {
  FRAME_BYTES,
  FRAME_SAMPLES,
  TARGET_SAMPLE_RATE,
  consumeSourceBlock,
  createPcmWorkletProcessor,
  createResamplerState,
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

/** 按固定长度切块，模拟 AudioWorklet 每轮 128 帧的渲染量子。 */
function 切块(samples: Float32Array, size: number): Float32Array[] {
  const blocks: Float32Array[] = []
  for (let i = 0; i < samples.length; i += size) {
    blocks.push(samples.subarray(i, Math.min(i + size, samples.length)))
  }
  return blocks
}

describe("冻结格式字面量", () => {
  test("[FR-003] 16kHz、40ms 一帧 = 640 samples = 1280 bytes", () => {
    expect(TARGET_SAMPLE_RATE).toBe(16000)
    expect(FRAME_SAMPLES).toBe(640)
    expect(FRAME_BYTES).toBe(1280)
  })
})

describe("downsample", () => {
  test("[FR-004] 48k 正弦降到 16k：采样点数、频率、幅度都在容差内", () => {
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

  test("44.1k 正弦降到 16k：无越界、长度/频率/幅度在容差内（非整数倍比率）", () => {
    const input = 正弦(44100)
    const output = downsample(input, 44100, 16000)

    expect(output.length).toBe(16000)
    // 写死比率 3 时，44100 不是 3 的整数倍 ⇒ 读数越过输入尾部，**这里**先出 NaN。
    // 注意：零穿越计数在时间轴被压缩后恰好守恒，频率断言不承担变异判别（见报告自审）。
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

  test("非法采样率抛错（0 / NaN / 目标为 0）", () => {
    expect(() => downsample(new Float32Array(8), 0)).toThrow()
    expect(() => downsample(new Float32Array(8), Number.NaN)).toThrow()
    expect(() => downsample(new Float32Array(8), 48000, 0)).toThrow()
  })
})

describe("consumeSourceBlock（跨 process 调用保留源侧余量）", () => {
  test("48k 三个 128 采样块 ⇒ 累计 128 个 16k 采样，不丢每块尾部", () => {
    const source = 正弦(48000, 1000, 384 / 48000)
    let state = createResamplerState(48000, 16000)
    const output: number[] = []

    for (const block of 切块(source, 128)) {
      const result = consumeSourceBlock(state, block)
      state = result.state
      output.push(...Array.from(result.output))
    }

    // floor(3 × 128 × 16000 / 48000) = 128；逐块独立降采样只会给 42×3 = 126。
    expect(output.length).toBe(128)
    // 与「一次性喂完整 384 采样」逐值一致 ⇒ 无重复、无丢失、无相位漂移。
    expect(output).toEqual(Array.from(downsample(source, 48000, 16000)))
  })

  test("44.1k 非整数倍比率：跨块输出与一次性降采样逐值一致", () => {
    const source = 正弦(44100, 500, 12800 / 44100)
    let state = createResamplerState(44100, 16000)
    const output: number[] = []

    for (const block of 切块(source, 128)) {
      const result = consumeSourceBlock(state, block)
      state = result.state
      output.push(...Array.from(result.output))
    }

    expect(output.length).toBe(Math.floor((12800 * 16000) / 44100))
    expect(output).toEqual(Array.from(downsample(source, 44100, 16000)))
  })

  test("16k 输入：一块进一块出，不重复不丢", () => {
    const source = 正弦(16000, 440, 128 / 16000)
    const result = consumeSourceBlock(createResamplerState(16000, 16000), source)
    expect(Array.from(result.output)).toEqual(Array.from(source))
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

/**
 * `process()` 主循环的执行级用例（FR-004 / FR-013 / FR-055）。
 *
 * 前面的纯函数用例守不住「处理器怎么把量子拼成 40ms 帧」：这里喂真量子，
 * 断言恰好按 640 samples 出帧、transfer 是同一 buffer、空输入不 post。
 */
class 假处理器基类 {
  readonly 送出: Array<{ 数据: unknown; 转移: unknown[] | undefined }> = []
  port = {
    postMessage: (数据: unknown, 转移?: unknown[]) => {
      this.送出.push({ 数据, 转移 })
    },
  }
}

describe("createPcmWorkletProcessor（process 主循环）", () => {
  test("3+2 个 128-sample 量子 ⇒ 1 帧 1280B 且 transfer 是同一 buffer；再 5 个 ⇒ 第 2 帧", () => {
    const 宿主 = globalThis as unknown as { sampleRate?: number }
    const 原采样率 = 宿主.sampleRate
    宿主.sampleRate = 16000
    try {
      const 处理器 = new (createPcmWorkletProcessor(假处理器基类))()
      const 量子 = () => [[new Float32Array(128)]]

      for (let i = 0; i < 3; i++) expect(处理器.process(量子())).toBe(true)
      // 3 × 128 = 384 < 640：还不足一帧，不发。
      expect(处理器.送出.length).toBe(0)

      for (let i = 0; i < 2; i++) expect(处理器.process(量子())).toBe(true)
      expect(处理器.送出.length).toBe(1)
      const 第一帧 = 处理器.送出[0]!
      expect(第一帧.数据 instanceof ArrayBuffer ? 第一帧.数据.byteLength : -1).toBe(1280)
      expect(Array.isArray(第一帧.转移)).toBe(true)
      expect((第一帧.转移 as unknown[])[0]).toBe(第一帧.数据)

      for (let i = 0; i < 5; i++) expect(处理器.process(量子())).toBe(true)
      expect(处理器.送出.length).toBe(2)
    } finally {
      if (原采样率 === undefined) delete 宿主.sampleRate
      else 宿主.sampleRate = 原采样率
    }
  })

  test("48k：15 个 128-sample 量子跨 `process()` 累积 ⇒ 恰 1 帧 1280B（重采样余量不丢）", () => {
    const 宿主 = globalThis as unknown as { sampleRate?: number }
    const 原采样率 = 宿主.sampleRate
    宿主.sampleRate = 48000
    try {
      const 处理器 = new (createPcmWorkletProcessor(假处理器基类))()
      const 量子 = () => [[new Float32Array(128)]]

      // 48k → 16k 是 3:1。14 × 128 = 1792 个源样本 ⇒ floor(1792 / 3) = 597 < 640，不发。
      // 这一条守的是「上次 process() 的余数不能丢」：每量子独立取整会少样本。
      for (let i = 0; i < 14; i++) expect(处理器.process(量子())).toBe(true)
      expect(处理器.送出.length).toBe(0)

      // 第 15 个量子后 1920 个源样本 ⇒ 恰 640 个目标样本 ⇒ 1 帧。
      expect(处理器.process(量子())).toBe(true)
      expect(处理器.送出.length).toBe(1)
      const 帧 = 处理器.送出[0]!
      expect(帧.数据 instanceof ArrayBuffer ? 帧.数据.byteLength : -1).toBe(1280)
    } finally {
      if (原采样率 === undefined) delete 宿主.sampleRate
      else 宿主.sampleRate = 原采样率
    }
  })

  test("inputs[0] 缺失 ⇒ 不 post、返回 true", () => {
    const 宿主 = globalThis as unknown as { sampleRate?: number }
    const 原采样率 = 宿主.sampleRate
    宿主.sampleRate = 16000
    try {
      const 处理器 = new (createPcmWorkletProcessor(假处理器基类))()

      expect(处理器.process([])).toBe(true)
      expect(处理器.process([[]])).toBe(true)
      expect(处理器.送出.length).toBe(0)
    } finally {
      if (原采样率 === undefined) delete 宿主.sampleRate
      else 宿主.sampleRate = 原采样率
    }
  })
})

describe("worklet 文件可被 Bun import（registerProcessor 守卫）", () => {
  test("模块可加载且导出纯函数（宿主没有 worklet 全局也不抛）", () => {
    // 若模块顶层无条件 `extends AudioWorkletProcessor` 或调用 `registerProcessor`，
    // 上面那句静态 import 早就抛了，根本走不到这里；不假设宿主一定缺哪些全局。
    expect(typeof downsample).toBe("function")
    expect(typeof floatToPcm16).toBe("function")
    expect(typeof sliceFrames).toBe("function")
    expect(typeof consumeSourceBlock).toBe("function")
  })
})
