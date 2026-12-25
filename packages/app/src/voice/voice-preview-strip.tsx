import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { createEffect, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"

/**
 * 40px 语音预览带（025 T005 / US1 / FR-005–007、FR-012）。
 *
 * **受控组件**：phase / stable / volatile / elapsedMs 全从外面来（引擎在 T004，容器接线在 T007/T008），
 * 这里只画、只把取消交回 `onCancel`。
 *
 * ## 结构判据
 *
 * - 根节点 `h-10`（= 2.5rem = 40px）——用户给的是一个**数**，钉死而不是「自然高算多少算多少」。
 * - `aria-live="polite"` **只包 stable**；volatile 还在变，进播报区会把整句反复念一遍，
 *   所以单独渲染并 `aria-hidden`。
 * - `finalizing` 时 stable / volatile 一律显示空（FR-009「不显示旧半成品」），但组件不卸载
 *   ——要等 `session.closed` 才收尾（卸载归 T008 的容器判断）。
 * - 取消是**原生 `button`**（`IconButtonV2` 渲染的就是 button），键盘可达，不是只挂 click 的 div。
 * - FR-006：两段文本变化后把文本容器滚到末尾（`scrollLeft = scrollWidth`），跟住最新识别内容。
 *
 * ## 视觉
 *
 * 只用 `packages/ui/src/v2/styles/theme.css` 的语义 token 孪生类（`text-v2-text-text-*`、
 * `border-v2-border-border-muted`、`bg-v2-state-fg-danger`），不写 hex；与同一行的
 * `session-tools`（`border-y` / `px-3` / `text-[12px]`）对齐。左侧 8px **红色**呼吸圆点
 * （`size-2` + `animate-pulse` + 红色状态 token）取自 FR-006 / data-model §3。
 *
 * ⚠️ happy-dom 没有 CSS 引擎与布局，40px 只钉类名、滚动用桩 `scrollWidth` 验证副作用；
 * 真实几何（替换 `session-tools`、输入框上沿不动）归 T017 的浏览器 e2e，但 **T017 不覆盖
 * 滚动**——真浏览器里的「滚到最新」尚未被 e2e 覆盖（`LEARNINGS #005-32`）。
 */

export interface VoicePreviewStripProps {
  phase: "recording" | "finalizing"
  /** 已定稿的当前句前缀。 */
  stable: string
  /** 还会变的尾段。 */
  volatile: string
  /** 从进入 `recording` 起算的毫秒数（`finalizing` 期间继续走）。 */
  elapsedMs: number
  onCancel: () => void
}

/** `mm:ss`（等宽数字由 `tabular-nums` 落）。超 99 分钟也照分计，不做硬截断。 */
function 格式时长(毫秒: number) {
  const 总秒 = Math.max(0, Math.floor(毫秒 / 1000))
  const 分 = String(Math.floor(总秒 / 60)).padStart(2, "0")
  const 秒 = String(总秒 % 60).padStart(2, "0")
  return `${分}:${秒}`
}

export function VoicePreviewStrip(props: VoicePreviewStripProps): JSX.Element {
  const language = useLanguage()
  const 定稿中 = () => props.phase === "finalizing"
  // `finalizing` 丢掉半成品（FR-009）；组件本身仍挂着，等 `session.closed`。
  const 显示稳定 = () => (定稿中() ? "" : props.stable)
  const 显示可变 = () => (定稿中() ? "" : props.volatile)

  let 文本容器: HTMLDivElement | undefined

  // FR-006：文本变化后滚到最新内容（data-model §3：新内容到达时 `scrollLeft = scrollWidth`）。
  // 读两段文本建立响应式依赖；`finalizing` 清空后半成品滚回起点。
  createEffect(() => {
    const 文本 = 显示稳定() + 显示可变()
    const 容器 = 文本容器
    if (!容器) return
    容器.scrollLeft = 文本 === "" ? 0 : 容器.scrollWidth
  })

  return (
    <div
      data-slot="voice-preview-strip"
      class="flex h-10 w-full shrink-0 items-center gap-2 border-y border-v2-border-border-muted px-3 text-[12px]"
    >
      <span
        data-slot="voice-preview-dot"
        class="size-2 shrink-0 animate-pulse rounded-full bg-v2-state-fg-danger"
        aria-hidden="true"
      />
      <span data-slot="voice-preview-status" class="shrink-0 text-v2-text-text-muted">
        {定稿中() ? language.t("voice.preview.finalizing") : language.t("voice.preview.listening")}
      </span>
      <span data-slot="voice-preview-timer" class="shrink-0 tabular-nums text-v2-text-text-muted" aria-hidden="true">
        {格式时长(props.elapsedMs)}
      </span>
      {/* 单行、超长横向滚动；stable 在播报区里，volatile 在播报区外（`aria-hidden`）。 */}
      <div
        ref={(元素) => {
          文本容器 = 元素
        }}
        data-slot="voice-preview-text"
        class="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap"
      >
        <span data-slot="voice-preview-stable" aria-live="polite" class="text-v2-text-text-base">
          {显示稳定()}
        </span>
        <span data-slot="voice-preview-volatile" aria-hidden="true" class="text-v2-text-text-muted">
          {显示可变()}
        </span>
      </div>
      <IconButtonV2
        type="button"
        size="small"
        variant="ghost-muted"
        class="shrink-0"
        aria-label={language.t("voice.preview.cancel")}
        icon={<IconV2 name="xmark-small" />}
        onClick={() => props.onCancel()}
      />
    </div>
  )
}
