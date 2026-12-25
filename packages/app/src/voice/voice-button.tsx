import { Icon } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import type { VoiceState } from "./types"

/**
 * 麦克风按钮（025 T006 / US1 / FR-036）。
 *
 * **纯受控**：阶段、可用性、切换动作全从外面来（引擎在 T004，接线在 T007），
 * 这里只画一颗 `IconButtonV2`，把点击原样交回 `onToggle`。
 *
 * ## 判据
 *
 * - `available === false` ⇒ 不渲染（用 `<Show>` 而不是函数里 early return：可用性变化时
 *   DOM 要跟着出现 / 消失，`early return` 只求值一次）；
 * - `aria-pressed` 只在 `state.phase === "recording"` 为 `true`；
 * - `aria-label` 走 i18n：录音中是「结束语音输入」，其余是「语音输入」；
 * - **不挂 keydown**：Enter / Space 的激活交给原生 `<button>`（`IconButtonV2` 渲染的正是它），
 *   自己再加一遍会双触发。
 *
 * 视觉只用语义 token（颜色落在 `IconButtonV2` 的 `ghost-muted` 变体里），不在这里写 hex。
 */

export interface VoiceButtonProps {
  state: VoiceState
  available: boolean
  onToggle: () => void
}

export function VoiceButton(props: VoiceButtonProps): JSX.Element {
  const language = useLanguage()
  const 录音中 = () => props.state.phase === "recording"

  return (
    <Show when={props.available}>
      <IconButtonV2
        type="button"
        size="normal"
        variant="ghost-muted"
        aria-pressed={录音中()}
        aria-label={language.t(录音中() ? "voice.button.stop" : "voice.button.label")}
        icon={<Icon name="microphone" />}
        onClick={() => props.onToggle()}
      />
    </Show>
  )
}
