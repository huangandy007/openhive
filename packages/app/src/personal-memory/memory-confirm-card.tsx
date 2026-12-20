/**
 * 027 · 会话内记忆确认卡（T010 / C-UI-4 / FR-016）。
 *
 * 纯展示 + 回调：卡片不直接发网络请求；四个动作全部由调用方通过 props 注入。
 * 四按钮**无默认选中**、不自动聚焦、不用主色强调任何一项；操作成功后只留一行 ≤20 字本地状态。
 */

import { createSignal, Show, type JSX } from "solid-js"
import type { MemoryProposal } from "./memory-api"
import { CONFIRM_COPY, KIND_COPY, scopeLabel } from "./memory-copy"

export type MemoryConfirmOutcome =
  | { readonly ok: true; readonly pending?: false }
  | { readonly ok: true; readonly pending: true; readonly conflictId?: string }
  | { readonly ok: false; readonly error: string }

export interface MemoryConfirmCardProps {
  readonly proposal: MemoryProposal
  /** 「确认」：提交一次由调用方负责；拒绝/抛错都落成显式错误，不静默。 */
  readonly onConfirm?: () => Promise<MemoryConfirmOutcome> | MemoryConfirmOutcome
  /** 「改一改」：打开预填编辑表单（由调用方渲染/切换）。 */
  readonly onEdit?: () => void
  /** 「只留本项目」。 */
  readonly onKeepInProject?: () => Promise<MemoryConfirmOutcome> | MemoryConfirmOutcome
  /** 「不要」。 */
  readonly onReject?: () => Promise<MemoryConfirmOutcome> | MemoryConfirmOutcome
}

const 按钮样式 =
  "rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base disabled:opacity-50"

export function MemoryConfirmCard(props: MemoryConfirmCardProps): JSX.Element {
  const [展开, set展开] = createSignal(false)
  const [进行中, set进行中] = createSignal(false)
  const [已完成, set已完成] = createSignal(false)
  const [状态文字, set状态文字] = createSignal<string | null>(null)
  const [错误, set错误] = createSignal<string | null>(null)

  const 可折叠 = () => props.proposal.bodyTruncated || props.proposal.body.length > 200
  const 展示正文 = () => {
    if (!可折叠()) return props.proposal.body
    if (展开()) return props.proposal.body
    return props.proposal.bodyTruncated ? props.proposal.bodyExcerpt : props.proposal.body.slice(0, 200)
  }

  const 执行 = async (
    回调: (() => Promise<MemoryConfirmOutcome> | MemoryConfirmOutcome) | undefined,
    成功状态: string,
  ) => {
    if (进行中() || 已完成() || 回调 === undefined) return
    set进行中(true)
    set错误(null)
    try {
      const 结果 = await 回调()
      if (结果.ok) {
        // 待处理冲突：既不算保存成功，也不算失败；由上层刷新后换成冲突卡。
        if (结果.pending === true) return
        set状态文字(成功状态)
        set已完成(true)
      } else {
        set错误(结果.error)
      }
    } catch {
      set错误(CONFIRM_COPY.actionFailed)
    } finally {
      set进行中(false)
    }
  }

  const 禁止 = () => 进行中() || 已完成()

  return (
    <section
      data-slot="memory-confirm-card"
      class="flex flex-col gap-2 rounded-lg border border-l-2 border-[var(--v2-border-border-muted)] border-l-[var(--v2-brand-gold)] bg-v2-background-bg-base p-3 text-[12px] text-v2-text-text-base"
    >
      <header class="flex flex-col gap-1">
        <h3 data-slot="memory-confirm-header" class="text-[13px] font-semibold text-[var(--v2-brand-gold-deep)]">
          {CONFIRM_COPY.header}
        </h3>
        <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-v2-text-text-muted">
          <span
            data-slot="memory-confirm-action"
            class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5"
          >
            {CONFIRM_COPY.actionLabels[props.proposal.action] ?? CONFIRM_COPY.actionLabels.create}
          </span>
          <span
            data-slot="memory-confirm-kind"
            class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5"
          >
            {KIND_COPY[props.proposal.kind]?.label ?? props.proposal.kindLabel}
          </span>
          <span
            data-slot="memory-confirm-scope"
            class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5"
          >
            {scopeLabel(props.proposal.scope)}
          </span>
        </div>
      </header>

      <div class="flex flex-col gap-1">
        <p data-slot="memory-confirm-title" class="text-[13px] font-medium">
          {props.proposal.title}
        </p>
        <p data-slot="memory-confirm-body" class="whitespace-pre-wrap text-v2-text-text-base">
          {展示正文()}
        </p>
        <Show when={可折叠()}>
          <button
            type="button"
            data-slot="memory-confirm-expand"
            class="self-start text-[11px] text-[var(--v2-brand-gold-deep)]"
            onClick={() => set展开((当前) => !当前)}
          >
            {展开() ? CONFIRM_COPY.collapse : CONFIRM_COPY.expandFull}
          </button>
        </Show>
      </div>

      <div class="flex flex-col gap-0.5 text-[11px] text-v2-text-text-muted">
        <Show when={props.proposal.applicableWhen.trim().length > 0}>
          <p data-slot="memory-confirm-applicable">
            {CONFIRM_COPY.applicableLabel}
            {props.proposal.applicableWhen}
          </p>
        </Show>
        <Show when={props.proposal.sourceLabel.trim().length > 0}>
          <p data-slot="memory-confirm-source">{props.proposal.sourceLabel}</p>
        </Show>
      </div>

      <div class="flex flex-wrap items-start gap-2">
        <button
          type="button"
          data-slot="memory-confirm-confirm"
          class={按钮样式}
          disabled={禁止()}
          onClick={() => void 执行(props.onConfirm, CONFIRM_COPY.savedStatus)}
        >
          {CONFIRM_COPY.confirm}
        </button>
        <button
          type="button"
          data-slot="memory-confirm-edit"
          class={按钮样式}
          disabled={进行中() || 已完成()}
          onClick={() => {
            if (进行中() || 已完成()) return
            props.onEdit?.()
          }}
        >
          {CONFIRM_COPY.edit}
        </button>
        <div class="flex flex-col gap-0.5">
          <button
            type="button"
            data-slot="memory-confirm-keep-in-project"
            class={按钮样式}
            disabled={禁止()}
            onClick={() => void 执行(props.onKeepInProject, CONFIRM_COPY.savedStatus)}
          >
            {CONFIRM_COPY.keepInProject}
          </button>
          <span data-slot="memory-confirm-keep-note" class="text-[11px] text-v2-text-text-muted">
            {CONFIRM_COPY.keepInProjectNote}
          </span>
        </div>
        <button
          type="button"
          data-slot="memory-confirm-reject"
          class={按钮样式}
          disabled={禁止()}
          onClick={() => void 执行(props.onReject, CONFIRM_COPY.rejectedStatus)}
        >
          {CONFIRM_COPY.reject}
        </button>
      </div>

      <Show when={错误() !== null}>
        <p data-slot="memory-confirm-error" role="alert" class="text-[11px] text-v2-state-fg-danger">
          {错误()}
        </p>
      </Show>
      <Show when={状态文字() !== null}>
        <p data-slot="memory-confirm-status" class="text-[11px] text-v2-text-text-muted">
          {状态文字()}
        </p>
      </Show>

      <p data-slot="memory-confirm-footer" class="border-t border-[var(--v2-border-border-muted)] pt-2 text-[11px] text-v2-text-text-muted">
        {CONFIRM_COPY.footer}
      </p>
    </section>
  )
}
