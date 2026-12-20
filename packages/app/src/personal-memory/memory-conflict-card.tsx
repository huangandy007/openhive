/**
 * 027 · 会话内记忆冲突卡（T010 / C-UI-4 / FR-020）。
 *
 * 左右并排展示已有条目与本次提议；四选一**无默认**、不自动覆盖，只在用户明确点击后由调用方
 * 通过回调处理一次；处理成功后只留一行 ≤20 字本地状态。
 */

import { createSignal, For, Show, type JSX } from "solid-js"
import type { ConflictChoice, MemoryConflict } from "./memory-api"
import { CONFLICT_COPY, KIND_COPY } from "./memory-copy"

export type MemoryConflictOutcome =
  | { readonly ok: true; readonly warning?: string }
  | { readonly ok: false; readonly error: string }

export interface MemoryConflictCardProps {
  readonly conflict: MemoryConflict
  readonly onResolve?: (choice: ConflictChoice) => Promise<MemoryConflictOutcome> | MemoryConflictOutcome
}

const 选项列表: readonly { readonly value: ConflictChoice; readonly label: string }[] = [
  { value: "new_replaces_old", label: CONFLICT_COPY.choices.newReplacesOld },
  { value: "keep_old", label: CONFLICT_COPY.choices.keepOld },
  { value: "keep_both", label: CONFLICT_COPY.choices.keepBoth },
  { value: "defer", label: CONFLICT_COPY.choices.defer },
]

const 选项样式 =
  "w-full rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1.5 text-left text-[12px] text-v2-text-text-base disabled:opacity-50"

const 日期 = (value: string | null): string => {
  if (value === null) return ""
  return value.length >= 10 ? value.slice(0, 10) : value
}

export function MemoryConflictCard(props: MemoryConflictCardProps): JSX.Element {
  const [进行中, set进行中] = createSignal(false)
  const [已完成, set已完成] = createSignal(false)
  const [状态文字, set状态文字] = createSignal<string | null>(null)
  const [提醒, set提醒] = createSignal(false)
  const [错误, set错误] = createSignal<string | null>(null)

  const 选 = async (choice: ConflictChoice) => {
    if (进行中() || 已完成() || props.onResolve === undefined) return
    set进行中(true)
    set错误(null)
    try {
      const 结果 = await props.onResolve(choice)
      if (结果.ok) {
        set状态文字(CONFLICT_COPY.resolvedStatus)
        set提醒(typeof 结果.warning === "string" && 结果.warning.length > 0)
        set已完成(true)
      } else {
        set错误(结果.error)
      }
    } catch {
      set错误(CONFLICT_COPY.actionFailed)
    } finally {
      set进行中(false)
    }
  }

  const 禁止 = () => 进行中() || 已完成()
  const 旧 = () => props.conflict.old
  const 新 = () => props.conflict.new
  const 旧确认日 = () => 日期(旧().confirmedAt)
  const 提议日 = () => 日期(props.conflict.createdAt)

  return (
    <section
      data-slot="memory-conflict-card"
      class="flex flex-col gap-2 rounded-lg border border-l-2 border-[var(--v2-border-border-muted)] border-l-[var(--v2-brand-gold)] bg-v2-background-bg-base p-3 text-[12px] text-v2-text-text-base"
    >
      <h3 data-slot="memory-conflict-header" class="text-[13px] font-semibold text-[var(--v2-brand-gold-deep)]">
        {CONFLICT_COPY.header}
      </h3>

      <div data-slot="memory-conflict-columns" class="grid grid-cols-2 gap-2">
        <div
          data-slot="memory-conflict-column"
          class="flex flex-col gap-1 rounded-md border border-[var(--v2-border-border-muted)] p-2"
        >
          <p data-slot="memory-conflict-column-header" class="text-[11px] font-medium text-v2-text-text-muted">
            {CONFLICT_COPY.existingColumn(KIND_COPY[旧().kind].label)}
          </p>
          <p data-slot="memory-conflict-title" class="text-[12px] font-medium">
            {旧().title}
          </p>
          <p data-slot="memory-conflict-body" class="whitespace-pre-wrap text-[11px] text-v2-text-text-base">
            {旧().body}
          </p>
          <div class="flex flex-wrap gap-2 text-[11px] text-v2-text-text-muted">
            <Show when={旧确认日().length > 0}>
              <span data-slot="memory-conflict-confirmed">{CONFLICT_COPY.confirmedLabel(旧确认日())}</span>
            </Show>
            <span data-slot="memory-conflict-usage">{CONFLICT_COPY.usageCount(旧().usageCount)}</span>
          </div>
        </div>

        <div
          data-slot="memory-conflict-column"
          class="flex flex-col gap-1 rounded-md border border-[var(--v2-border-border-muted)] p-2"
        >
          <p data-slot="memory-conflict-column-header" class="text-[11px] font-medium text-v2-text-text-muted">
            {CONFLICT_COPY.proposedColumn}
          </p>
          <p data-slot="memory-conflict-title" class="text-[12px] font-medium">
            {新().title}
          </p>
          <p data-slot="memory-conflict-body" class="whitespace-pre-wrap text-[11px] text-v2-text-text-base">
            {新().body}
          </p>
          <div class="flex flex-wrap gap-2 text-[11px] text-v2-text-text-muted">
            <Show when={提议日().length > 0}>
              <span data-slot="memory-conflict-proposed-at">{CONFLICT_COPY.proposedAtLabel(提议日())}</span>
            </Show>
          </div>
        </div>
      </div>

      <div data-slot="memory-conflict-choices" class="flex flex-col gap-1">
        <For each={选项列表}>
          {(选项) => (
            <button
              type="button"
              data-slot="memory-conflict-choice"
              data-choice={选项.value}
              class={选项样式}
              disabled={禁止()}
              onClick={() => void 选(选项.value)}
            >
              {选项.label}
            </button>
          )}
        </For>
      </div>

      <Show when={错误() !== null}>
        <p data-slot="memory-conflict-error" role="alert" class="text-[11px] text-v2-state-fg-danger">
          {错误()}
        </p>
      </Show>
      <Show when={状态文字() !== null}>
        <p data-slot="memory-conflict-status" class="text-[11px] text-v2-text-text-muted">
          {状态文字()}
        </p>
      </Show>
      <Show when={提醒()}>
        <p data-slot="memory-conflict-warning" class="text-[11px] text-[var(--v2-brand-gold-deep)]">
          {CONFLICT_COPY.indexWarning}
        </p>
      </Show>

      <p
        data-slot="memory-conflict-footer"
        class="border-t border-[var(--v2-border-border-muted)] pt-2 text-[11px] text-v2-text-text-muted"
      >
        {CONFLICT_COPY.footer}
      </p>
    </section>
  )
}
