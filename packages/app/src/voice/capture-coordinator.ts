import { createSignal } from "solid-js"

/**
 * 语音采集协调器（030 契约 §3）。
 *
 * 单路采集的唯一 owner 状态机：同一时刻只有一个入口可以持有录音采集权。
 * 纯状态，不持有音频资源、不调用 getUserMedia、不监听 DOM。
 */
export type VoiceCaptureOwner = string

export interface VoiceCaptureCoordinator {
  /** 当前持有者；无则 undefined。读取时建立 Solid 响应式依赖。 */
  activeOwner(): VoiceCaptureOwner | undefined
  /** 是否被别的 owner 占用（自己持有不算 blocked）。 */
  isBlocked(owner: VoiceCaptureOwner): boolean
  /** 空闲或同一 owner ⇒ true；被别人占用 ⇒ false（状态不变）。 */
  tryAcquire(owner: VoiceCaptureOwner): boolean
  /** 只有当前 owner 匹配才释放；否则无操作。 */
  release(owner: VoiceCaptureOwner): void
}

export function createVoiceCaptureCoordinator(): VoiceCaptureCoordinator {
  const [owner, setOwner] = createSignal<VoiceCaptureOwner | undefined>(undefined)

  return {
    activeOwner: () => owner(),
    isBlocked: (candidate) => {
      const current = owner()
      return current !== undefined && current !== candidate
    },
    tryAcquire: (candidate) => {
      const current = owner()
      if (current === undefined) {
        setOwner(candidate)
        return true
      }
      return current === candidate
    },
    release: (candidate) => {
      if (owner() === candidate) setOwner(undefined)
    },
  }
}

export const voiceCaptureCoordinator: VoiceCaptureCoordinator = createVoiceCaptureCoordinator()
