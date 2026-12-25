/**
 * `pcm-worklet.js` 的 TS 声明（025 T003）。
 * 实现是 `.js`（要直接喂 `audioWorklet.addModule`），这里只给 TS import 用。
 */

export declare const TARGET_SAMPLE_RATE: number
export declare const FRAME_SAMPLES: number
export declare const FRAME_BYTES: number

export declare function downsample(input: Float32Array, from: number, to?: number): Float32Array
export declare function floatToPcm16(input: Float32Array): Int16Array
export declare function sliceFrames(pcm: Int16Array, frameBytes?: number): Uint8Array[]

/** 跨 process 调用保留源采样余量的重采样状态。 */
export interface ResamplerState {
  pending: Float32Array
  /** `pending[0]` 对应的全局源采样下标。 */
  pendingStart: number
  /** 已产出的 16k 采样总数。 */
  emitted: number
  sourceRate: number
  targetRate: number
}

export declare function createResamplerState(sourceRate: number, targetRate?: number): ResamplerState
export declare function consumeSourceBlock(
  state: ResamplerState,
  block: Float32Array,
): { output: Float32Array; state: ResamplerState }

/** 处理器基类需要的最小形状：单测注入假基类，浏览器传 `AudioWorkletProcessor`。 */
export interface PcmWorkletProcessorBase {
  port: { postMessage(message: unknown, transfer?: unknown[]): void }
}

/** 构造处理器类（注册处与单测共用；不改变 `pcm-worklet` 的运行时行为）。 */
export declare function createPcmWorkletProcessor<T extends PcmWorkletProcessorBase>(
  Base: new () => T,
): new () => T & { process(inputs: Float32Array[][]): boolean }
