/**
 * 语音采集的 PCM 格式工具 + AudioWorklet 处理器（025 T003）。
 *
 * 冻结格式：16kHz、单声道、PCM16 小端、40ms = 640 samples = 1280 bytes，
 * 不完整尾帧丢弃。
 *
 * 为什么是 `.js` 而不是 `.ts`：这个文件要直接喂给
 * `audioWorklet.addModule(url)`，浏览器按原生 ESM 加载，不做 TS 转译。
 * 同目录的 `pcm-worklet.d.ts` 只给 TS 侧的 import 提供声明。
 *
 * 为什么整段 worklet 都在守卫里：Bun（单测 / SSR）没有
 * `AudioWorkletProcessor` 与 `registerProcessor`，顶层无条件 `extends`
 * 或调用会直接抛错，测试连 import 都进不来。
 */

/** 目标采样率（Whisper 系转写接口的常规输入）。 */
export const TARGET_SAMPLE_RATE = 16000

/** 一帧的采样点数：40ms × 16kHz。 */
export const FRAME_SAMPLES = 640

/** 一帧的字节数：640 samples × 2 bytes。 */
export const FRAME_BYTES = FRAME_SAMPLES * 2

/**
 * 任意采样率降到目标采样率，用「区间盒式平均」近似低通。
 *
 * 相同时长下输入输出样本数一致：outLength = floor(inLength × to / from)，
 * 因此不能把比率写死（48k→16k 是 3，44.1k→16k 不是）。
 */
export function downsample(input, from, to = TARGET_SAMPLE_RATE) {
  if (!Number.isFinite(from) || from <= 0) throw new Error(`downsample: 非法源采样率 ${from}`)
  if (!Number.isFinite(to) || to <= 0) throw new Error(`downsample: 非法目标采样率 ${to}`)
  if (from === to) return input.slice()

  const ratio = from / to
  // 用整数乘除算长度，避免 44100/16000 这类比率的浮点回乘误差把 16000 变成 15999。
  const outLength = Math.floor((input.length * to) / from)
  const output = new Float32Array(outLength)

  for (let i = 0; i < outLength; i++) {
    const start = i * ratio
    const end = Math.min((i + 1) * ratio, input.length)
    const first = Math.floor(start)
    const last = Math.ceil(end)
    let sum = 0
    for (let j = first; j < last; j++) sum += input[j]
    output[i] = sum / (last - first)
  }

  return output
}

/** Float32（[-1, 1]）转 PCM16；越界钳制，NaN 归零。 */
export function floatToPcm16(input) {
  const output = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    let value = input[i]
    if (!Number.isFinite(value)) value = 0
    if (value > 1) value = 1
    if (value < -1) value = -1
    output[i] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff)
  }
  return output
}

/**
 * 把 Int16 采样按字节数切帧，输出 PCM16 **小端**字节。
 * 不足一帧的尾巴直接丢弃（不补零、不保留）。
 */
export function sliceFrames(pcm, frameBytes = FRAME_BYTES) {
  if (!Number.isFinite(frameBytes) || frameBytes <= 0 || frameBytes % 2 !== 0) {
    throw new Error(`sliceFrames: 帧字节数必须是正偶数，收到 ${frameBytes}`)
  }

  const frameSamples = frameBytes / 2
  const frameCount = Math.floor(pcm.length / frameSamples)
  const frames = []

  for (let i = 0; i < frameCount; i++) {
    const bytes = new Uint8Array(frameBytes)
    const offset = i * frameSamples
    for (let j = 0; j < frameSamples; j++) {
      const value = pcm[offset + j]
      bytes[j * 2] = value & 0xff
      bytes[j * 2 + 1] = (value >> 8) & 0xff
    }
    frames.push(bytes)
  }

  return frames
}

// ---- AudioWorklet 侧（浏览器里 addModule 后才存在） ----

if (typeof AudioWorkletProcessor !== "undefined" && typeof registerProcessor === "function") {
  class PcmWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      // 上一轮没凑满一帧的尾采样，留到下一次 process 拼起来。
      this.residual = new Int16Array(0)
      const processorOptions = (options && options.processorOptions) || {}
      this.frameSamples = processorOptions.frameSamples || FRAME_SAMPLES
    }

    process(inputs) {
      const input = inputs[0] && inputs[0][0]
      if (!input) return true

      // AudioContext({sampleRate:16000}) 若未生效，这里把真实采样率降下来（FR-004）。
      const resampled = downsample(input, sampleRate, TARGET_SAMPLE_RATE)
      const pcm = floatToPcm16(resampled)

      const merged = new Int16Array(this.residual.length + pcm.length)
      merged.set(this.residual)
      merged.set(pcm, this.residual.length)

      const frames = sliceFrames(merged, this.frameSamples * 2)
      this.residual = merged.slice(frames.length * this.frameSamples)

      for (const frame of frames) {
        // 转移所有权，避免主线程与 worklet 之间复制。
        this.port.postMessage(frame.buffer, [frame.buffer])
      }

      return true
    }
  }

  registerProcessor("pcm-worklet", PcmWorkletProcessor)
}
