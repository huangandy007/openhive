/**
 * 032 扩展 · 词表操作按钮的悬停说明（导出 / 导入 / 清理 90 天未命中）。
 *
 * 文档语音弹窗与管理员全局设置页共用同一份组件与文案（`#002-06` 同一前提单一出处），
 * 避免两处各写一份说明而漂移。说明卡片宽度取 233px（与 144px 成黄金比 1.618），
 * 行高 1.618，保证文字不摊得过宽、阅读舒适。
 */

import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"

export type GlossaryHelpKind = "export" | "import" | "cleanup"

/** 提示卡片宽度（px）：233 / 144 ≈ 1.618（斐波那契相邻项）。 */
export const 词表帮助提示宽度 = 233
/** 提示正文行高：黄金分割比。 */
export const 词表帮助行高 = 1.618

export interface GlossaryHelpTooltipProps {
  readonly kind: GlossaryHelpKind
  /** 额外提示（例如未保存编辑时不可清理）；为 undefined 时不显示。 */
  readonly extra?: string
  readonly children: JSX.Element
}

export function GlossaryHelpTooltip(props: GlossaryHelpTooltipProps): JSX.Element {
  const 语言 = useLanguage()
  const 标题 = () =>
    props.kind === "export"
      ? 语言.t("voice.glossary.help.exportTitle")
      : props.kind === "import"
        ? 语言.t("voice.glossary.help.importTitle")
        : 语言.t("voice.glossary.help.cleanupTitle")
  const 正文 = () =>
    props.kind === "export"
      ? 语言.t("voice.glossary.help.exportBody")
      : props.kind === "import"
        ? 语言.t("voice.glossary.help.importBody")
        : 语言.t("voice.glossary.help.cleanupBody")

  return (
    <TooltipV2
      placement="top"
      gutter={8}
      contentClass="glossary-help-tooltip"
      contentStyle={{
        width: `${词表帮助提示宽度}px`,
        "max-width": "calc(100vw - 24px)",
        padding: "12px 14px",
        "border-radius": "8px",
        display: "block",
        "line-height": String(词表帮助行高),
        "white-space": "normal",
        "text-align": "left",
      }}
      value={
        <div data-slot="glossary-help-tooltip" class="flex flex-col gap-1">
          <p data-slot="glossary-help-title" class="text-[12px] font-semibold text-v2-text-text-base">
            {标题()}
          </p>
          <p data-slot="glossary-help-body" class="text-[11px] font-normal text-v2-text-text-muted">
            {正文()}
          </p>
          <Show when={props.extra}>
            {(extra) => (
              <p data-slot="glossary-help-extra" class="text-[11px] font-normal text-v2-state-fg-danger">
                {extra()}
              </p>
            )}
          </Show>
        </div>
      }
    >
      {props.children}
    </TooltipV2>
  )
}
