import { type JSX, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import type { ProofreadPhase } from "./types"

/**
 * 40px 校对状态带（025 扩展，2026-12-13）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 为什么要有这一格
 *
 * 语音收尾后，模型可能还要十几秒才回。用户此时看到的是「字已经插进来了」，
 * 不知道背后还有一次改写——等改写落地时文字突然变一次，会以为编辑器在抽风。
 * 所以预览带那一格**原地换成校对状态**（同一个 40px 槽，与 `session-tools` 互斥）：
 * 先明说「正在校对、期间编辑会跳过」，结果再停留两秒（收尾计时归容器）。
 *
 * ## 纯展示
 *
 * `phase === undefined` 就什么都不画——槽位还给工具条。文案默认走 i18n；
 * 传入 `text` 时原样显示（030 文档侧固定中文）。这里不读时钟、不读网络、不写 DOM。
 */

export interface VoiceProofreadStripProps {
  readonly phase: ProofreadPhase | "unavailable" | undefined
  /** 新增（030 T002）：传入时直接显示该文案；不传时沿用 `voice.proofread.*` 映射。 */
  readonly text?: string
}

const 文案键 = {
  checking: "voice.proofread.checking",
  corrected: "voice.proofread.corrected",
  skipped: "voice.proofread.skipped",
  failed: "voice.proofread.failed",
  unavailable: "voice.document.proofreadUnavailable",
} as const satisfies Record<ProofreadPhase | "unavailable", string>

export function VoiceProofreadStrip(props: VoiceProofreadStripProps): JSX.Element {
  const language = useLanguage()

  const 文案 = (相位: ProofreadPhase | "unavailable") => {
    if (props.text !== undefined) return props.text
    const 键 = 文案键[相位]
    // `voice.document.proofreadUnavailable` 由 T006 落进词典；缺键时回退键名
    //（与 `UiI18n` 的 `en[key] ?? String(key)` 兜底同形），不显示空状态带。
    return language.t(键 as Parameters<typeof language.t>[0]) ?? 键
  }

  return (
    <Show when={props.phase}>
      {(相位) => (
        <div
          data-slot="voice-proofread-strip"
          aria-live="polite"
          class="flex h-10 w-full shrink-0 items-center gap-2 border-y border-v2-border-border-muted px-3 text-[12px] text-v2-text-text-muted"
        >
          <span data-slot="voice-proofread-status">{文案(相位())}</span>
        </div>
      )}
    </Show>
  )
}
