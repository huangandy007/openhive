/**
 * 027 · 右栏「记忆提议」提醒入口（T010 / C-UI-3 / C-UI-9 / FR-037）。
 *
 * 三态：有提议（可点，进入待确认区）／没有新提醒（不可点）／读取失败（不可点、不阻塞）。
 * 失败态绝不退化成 0 或「没有新提醒」；非法计数同样按失败处理。
 */

import { Show, type JSX } from "solid-js"
import { ALERT_COPY } from "./memory-copy"

export type MemoryAlertEntryState =
  | { readonly kind: "ok"; readonly pendingCount: number }
  | { readonly kind: "failed" }

export interface MemoryAlertEntryProps {
  readonly state: MemoryAlertEntryState
  /** 点击「有提议」行：进入「我的记忆 · 待确认」区（由调用方负责）。 */
  readonly onOpen?: () => void
}

const 计数合法 = (state: MemoryAlertEntryState): state is { readonly kind: "ok"; readonly pendingCount: number } =>
  state.kind === "ok" && Number.isInteger(state.pendingCount) && state.pendingCount >= 0

export function MemoryAlertEntry(props: MemoryAlertEntryProps): JSX.Element {
  const 失败 = () => props.state.kind === "failed" || !计数合法(props.state)
  const 有提议 = () => 计数合法(props.state) && props.state.pendingCount > 0

  return (
    <Show
      when={!失败()}
      fallback={
        <span
          data-slot="memory-alert-entry"
          data-state="failed"
          role="alert"
          class="min-w-0 shrink-0 overflow-hidden whitespace-nowrap text-[12px] text-v2-state-fg-danger"
        >
          {ALERT_COPY.readFailed}
        </span>
      }
    >
      <Show
        when={有提议()}
        fallback={
          <span
            data-slot="memory-alert-entry"
            data-state="none"
            class="min-w-0 shrink-0 overflow-hidden whitespace-nowrap text-[12px] text-v2-text-text-muted"
          >
            {ALERT_COPY.none}
          </span>
        }
      >
        <button
          type="button"
          data-slot="memory-alert-entry"
          data-state="pending"
          class="flex min-w-0 shrink-0 cursor-pointer items-center gap-1 overflow-hidden whitespace-nowrap text-start text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
          onClick={() => props.onOpen?.()}
        >
          <span
            data-slot="memory-alert-pending"
            class="font-semibold text-[var(--v2-brand-gold-deep)]"
          >
            {ALERT_COPY.pending(
              props.state.kind === "ok" && Number.isInteger(props.state.pendingCount)
                ? props.state.pendingCount
                : 0,
            )}
          </span>
          <span data-slot="memory-alert-view">{ALERT_COPY.view}</span>
        </button>
      </Show>
    </Show>
  )
}
