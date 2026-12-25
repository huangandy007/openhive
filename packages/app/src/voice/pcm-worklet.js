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

/**
 * 跨 process 调用的重采样状态（源侧余量的载体）。
 *
 * - `pending`：尚未消费的源采样；
 * - `pendingStart`：`pending[0]` 对应的**全局源采样下标**（整数）；
 * - `emitted`：已产出的 16k 采样总数（下一帧的窗口从 `floor(emitted × ratio)` 开始）；
 * - 采样率一并存入状态，便于纯函数自校验。
 */
export function createResamplerState(sourceRate, targetRate = TARGET_SAMPLE_RATE) {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0) throw new Error(`createResamplerState: 非法源采样率 ${sourceRate}`)
  if (!Number.isFinite(targetRate) || targetRate <= 0) throw new Error(`createResamplerState: 非法目标采样率 ${targetRate}`)
  return { pending: new Float32Array(0), pendingStart: 0, emitted: 0, sourceRate, targetRate }
}

/**
 * 喂一块源采样，返回本轮能完整算出的 16k 采样与新状态。
 *
 * 关键：窗口按**全局**输出下标定位，未凑满一帧的源采样留在 `pending`，
 * 下一块拼上再算 ⇒ 不会因为每个渲染量子各自 `floor(inLength × to / from)` 而丢尾巴。
 */
export function consumeSourceBlock(state, block) {
  const ratio = state.sourceRate / state.targetRate
  const merged = new Float32Array(state.pending.length + block.length)
  merged.set(state.pending)
  merged.set(block, state.pending.length)

  // 全局源采样终点：pendingStart + 本轮新增后的长度。
  const end = state.pendingStart + merged.length
  const values = []
  let emitted = state.emitted

  // 只有「下一帧窗口的整体」都落在已到达的源采样里，才允许产出。
  while (Math.ceil((emitted + 1) * ratio) <= end) {
    const first = Math.floor(emitted * ratio) - state.pendingStart
    const last = Math.ceil((emitted + 1) * ratio) - state.pendingStart
    let sum = 0
    for (let j = first; j < last; j++) sum += merged[j]
    values.push(sum / (last - first))
    emitted++
  }

  // 下一帧窗口从 floor(emitted × ratio) 开始；它之前的源采样已经用不到了。
  const pendingStart = Math.floor(emitted * ratio)
  const consumed = pendingStart - state.pendingStart

  return {
    output: Float32Array.from(values),
    state: {
      pending: merged.slice(consumed),
      pendingStart,
      emitted,
      sourceRate: state.sourceRate,
      targetRate: state.targetRate,
    },
  }
}

// ---- AudioWorklet 侧（浏览器里 addModule 后才存在） ----

/**
 * 构造处理器类：基类可注入，单测因此能真正执行 `process()`。
 *
 * 浏览器注册处只传 `AudioWorkletProcessor`，运行时行为与原来的类定义**逐行一致**；
 * AudioWorklet 模块按 ESM 加载，export 不会影响 `registerProcessor("pcm-worklet", ...)`。
 */
export function createPcmWorkletProcessor(Base) {
  return class PcmWorkletProcessor extends Base {
    constructor() {
      super()
      // 上一轮没凑满一帧（640 samples）的 PCM 尾巴，留到下一次 process 拼起来。
      this.residual = new Int16Array(0)
      // 源侧重采样状态：跨 process 保留不足一帧的源采样，避免每块丢尾巴。
      this.source = createResamplerState(sampleRate, TARGET_SAMPLE_RATE)
    }

    process(inputs) {
      const input = inputs[0] && inputs[0][0]
      if (!input) return true

      // AudioContext({sampleRate:16000}) 若未生效，这里把真实采样率降到 16k（FR-004）。
      const resampled = consumeSourceBlock(this.source, input)
      this.source = resampled.state
      const pcm = floatToPcm16(resampled.output)

      const merged = new Int16Array(this.residual.length + pcm.length)
      merged.set(this.residual)
      merged.set(pcm, this.residual.length)

      const frames = sliceFrames(merged, FRAME_BYTES)
      this.residual = merged.slice(frames.length * FRAME_SAMPLES)

      for (const frame of frames) {
        // 转移所有权，避免主线程与 worklet 之间复制。
        this.port.postMessage(frame.buffer, [frame.buffer])
      }

      return true
    }
  }
}

if (typeof AudioWorkletProcessor !== "undefined" && typeof registerProcessor === "function") {
  registerProcessor("pcm-worklet", createPcmWorkletProcessor(AudioWorkletProcessor))
}
