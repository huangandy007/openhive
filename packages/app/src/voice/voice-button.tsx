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
  /** 新增（030 T015）：被其他入口占用等禁用态；默认 false，保持旧 DOM。 */
  disabled?: boolean
  /** 新增（030 T015）：可访问/悬停提示，如「另一处正在语音输入」；默认 undefined。 */
  hint?: string
}

export function VoiceButton(props: VoiceButtonProps): JSX.Element {
  const language = useLanguage()
  const 录音中 = () => props.state.phase === "recording"
  const 禁用 = () => props.disabled === true
  const 基础标签 = () => language.t(录音中() ? "voice.button.stop" : "voice.button.label")
  // 中英文提示用对应分隔符，避免英文 aria-label 里出现全角逗号。
  const 分隔 = () => ((language.locale() ?? "en").toLowerCase().startsWith("zh") ? "，" : ", ")
  // hint 只在禁用态生效：启用态保持 025 原输出（aria-label 为基础标签、无 title）。
  const 标签 = () => (禁用() && props.hint !== undefined ? `${基础标签()}${分隔()}${props.hint}` : 基础标签())

  return (
    <Show when={props.available}>
      <IconButtonV2
        type="button"
        size="normal"
        variant="ghost-muted"
        disabled={禁用()}
        title={禁用() ? props.hint : undefined}
        aria-pressed={录音中()}
        aria-label={标签()}
        icon={<Icon name="microphone" />}
        onClick={() => {
          if (禁用()) return
          props.onToggle()
        }}
      />
    </Show>
  )
}
