/**
 * 027 · 右栏「记忆提议」提醒入口（T010 / C-UI-3 / C-UI-9 / FR-037）。
 *
 * 三态紧凑文案：`记忆提议：N` / `记忆提议：0` / `记忆提议：失败`，都渲染为可点按钮
 * （进入待确认区），与同横带的事件提醒统一可点；空/失败态带「记忆提议：」类别前缀与
 * 案件提醒区分。失败态绝不退化成 0 或「没有新提醒」；非法计数同样按失败处理。
 * 悬停/聚焦经 TooltipV2 显示详情卡（仅状态/数量/点击提示，不放任何记忆正文）。
 * 根节点 `flex-1 basis-0`、TooltipV2 触发器壳 `flex min-w-0 flex-1 basis-0`，
 * 在同一横带内等宽排列。
 */

import { createSignal, Show, type JSX } from "solid-js"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { ALERT_COPY } from "./memory-copy"

export type MemoryAlertEntryState =
  | { readonly kind: "ok"; readonly pendingCount: number }
  | { readonly kind: "failed" }

export interface MemoryAlertEntryProps {
  readonly state: MemoryAlertEntryState
  /** 点击任意状态行：进入「我的记忆 · 待确认」区（由调用方负责）。 */
  readonly onOpen?: () => void
}

const 计数合法 = (state: MemoryAlertEntryState): state is { readonly kind: "ok"; readonly pendingCount: number } =>
  state.kind === "ok" && Number.isInteger(state.pendingCount) && state.pendingCount >= 0

const 横带段类 =
  "flex min-w-0 flex-1 basis-0 cursor-pointer items-center justify-center gap-1 overflow-hidden whitespace-nowrap text-center text-[12px]"

function 详情卡(props: { readonly 状态: string; readonly 提示: string }): JSX.Element {
  return (
    <div data-slot="memory-alert-detail" class="flex w-[220px] flex-col gap-1 text-[12px]">
      <div class="font-semibold text-v2-text-text-base">{ALERT_COPY.detailTitle}</div>
      <div class="text-v2-text-text-base">{props.状态}</div>
      <div class="text-v2-text-text-muted">{props.提示}</div>
    </div>
  )
}

export function MemoryAlertEntry(props: MemoryAlertEntryProps): JSX.Element {
  // Kobalte Tooltip 的 Trigger 是外层 div，内部 button 聚焦不会冒泡给它；用 focusin/focusout + forceOpen 补键盘聚焦。
  const [聚焦, 设聚焦] = createSignal(false)
  const 失败 = () => props.state.kind === "failed" || !计数合法(props.state)
  const 有提议 = () => 计数合法(props.state) && props.state.pendingCount > 0
  const 数量 = () => (计数合法(props.state) ? props.state.pendingCount : 0)

  return (
    <Show
      when={!失败()}
      fallback={
        <TooltipV2
          class="flex min-w-0 flex-1 basis-0"
          placement="bottom"
          gutter={4}
          forceOpen={聚焦()}
          value={
            <详情卡
              状态={ALERT_COPY.detailFailed}
              提示={ALERT_COPY.detailFailedHint}
            />
          }
        >
          <button
            type="button"
            data-slot="memory-alert-entry"
            data-state="failed"
            role="alert"
            class={`${横带段类} text-v2-state-fg-danger hover:bg-v2-overlay-simple-overlay-hover`}
            onFocusIn={() => 设聚焦(true)}
            onFocusOut={() => 设聚焦(false)}
            onClick={() => props.onOpen?.()}
          >
            {ALERT_COPY.failed}
          </button>
        </TooltipV2>
      }
    >
      <Show
        when={有提议()}
        fallback={
          <TooltipV2
            class="flex min-w-0 flex-1 basis-0"
            placement="bottom"
            gutter={4}
            forceOpen={聚焦()}
            value={
              <详情卡
                状态={ALERT_COPY.detailNone}
                提示={ALERT_COPY.detailNoneHint}
              />
            }
          >
            <button
              type="button"
              data-slot="memory-alert-entry"
              data-state="none"
              class={`${横带段类} text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover`}
              onFocusIn={() => 设聚焦(true)}
              onFocusOut={() => 设聚焦(false)}
              onClick={() => props.onOpen?.()}
            >
              {ALERT_COPY.none}
            </button>
          </TooltipV2>
        }
      >
        <TooltipV2
          class="flex min-w-0 flex-1 basis-0"
          placement="bottom"
          gutter={4}
          forceOpen={聚焦()}
          value={
            <详情卡
              状态={ALERT_COPY.detailPending(数量())}
              提示={ALERT_COPY.detailPendingHint}
            />
          }
        >
          <button
            type="button"
            data-slot="memory-alert-entry"
            data-state="pending"
            class={`${横带段类} text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover`}
            onFocusIn={() => 设聚焦(true)}
            onFocusOut={() => 设聚焦(false)}
            onClick={() => props.onOpen?.()}
          >
            <span
              data-slot="memory-alert-pending"
              class="font-semibold text-[var(--v2-brand-gold-deep)]"
            >
              {ALERT_COPY.pending(数量())}
            </span>
          </button>
        </TooltipV2>
      </Show>
    </Show>
  )
}
