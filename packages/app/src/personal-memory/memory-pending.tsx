/**
 * 027 · 待确认区（T017 / C-UI-4 / C-UI-8 / C-UI-9 / FR-016 / FR-045）。
 *
 * 复用 `MemoryConfirmCard` 的四动作与 ≤20 字状态：「确认 / 改一改 / 只留本项目 / 不要」；
 * 不催办、不倒计时、无默认动作。读取失败只渲染「读取失败」，绝不冒充空列表（`#006-28`）。
 * 异步回包按序号作废（`#010-05`），卸载后不写状态（`#005-03`）。
 */

import { For, Show, createSignal, onCleanup, type JSX } from "solid-js"
import {
  createMemoryApi,
  type MemoryApi,
  type MemoryOutcome,
  type MemoryProposal,
  type PendingEdits,
} from "./memory-api"
import { refreshMemoryAlerts } from "./memory-alert-entry-connected"
import { MemoryConfirmCard, type MemoryConfirmOutcome } from "./memory-confirm-card"
import { MemoryForm, type MemoryFormScopeOption, type MemoryFormValues } from "./memory-form"
import { CONFIRM_COPY, PENDING_COPY } from "./memory-copy"

export type MemoryPendingApi = Pick<
  MemoryApi,
  "listPending" | "confirmPending" | "keepInProject" | "rejectPending"
>

export interface MemoryPendingProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: MemoryPendingApi
  /** 动作成功后通知父级刷新概览 / 列表 / 提醒。 */
  readonly onChanged?: () => void
  readonly scopeOptions?: readonly MemoryFormScopeOption[]
}

type 加载态 = "loading" | "ok" | "read_failed"

const 失败文案 = (outcome: MemoryOutcome<unknown>): string => {
  if (outcome.kind === "rejected") return outcome.error
  if (outcome.kind === "failed") return outcome.message || PENDING_COPY.actionFailed
  return PENDING_COPY.actionFailed
}

/** 服务端 `ConfirmResult` → 确认卡结果：`pending` 表示转入冲突，不算保存成功。 */
const 转确认结果 = (outcome: MemoryOutcome<{ readonly state: string }>): MemoryConfirmOutcome => {
  if (outcome.kind !== "ok") return { ok: false, error: 失败文案(outcome) }
  if (outcome.value.state === "pending") return { ok: true, pending: true }
  return { ok: true }
}

export function MemoryPending(props: MemoryPendingProps): JSX.Element {
  let 默认api: MemoryPendingApi | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())

  const [加载态, set加载态] = createSignal<加载态>("loading")
  const [列表, set列表] = createSignal<readonly MemoryProposal[]>([])
  const [提示, set提示] = createSignal(false)
  const [编辑中, set编辑中] = createSignal<MemoryProposal | null>(null)
  const [编辑忙, set编辑忙] = createSignal(false)
  const [编辑错, set编辑错] = createSignal<string | null>(null)
  const [编辑状态, set编辑状态] = createSignal<string | null>(null)

  let 读取序号 = 0
  let 作废 = false
  onCleanup(() => {
    作废 = true
  })

  const 载入 = async () => {
    const seq = ++读取序号
    set加载态("loading")
    try {
      const outcome = await api().listPending()
      if (作废 || seq !== 读取序号) return
      if (outcome.kind !== "ok") {
        set列表([])
        set提示(false)
        set加载态("read_failed")
        return
      }
      set列表(outcome.value.pending)
      set提示(outcome.value.tidyHint)
      set加载态("ok")
    } catch {
      if (作废 || seq !== 读取序号) return
      set列表([])
      set提示(false)
      set加载态("read_failed")
    }
  }

  void 载入()

  const 已动作 = () => {
    refreshMemoryAlerts()
    props.onChanged?.()
  }

  const 点确认 = async (proposal: MemoryProposal): Promise<MemoryConfirmOutcome> => {
    const outcome = await api().confirmPending(proposal.id)
    if (outcome.kind === "ok" && outcome.value.state !== "pending") 已动作()
    return 转确认结果(outcome)
  }

  const 点只留本项目 = async (proposal: MemoryProposal): Promise<MemoryConfirmOutcome> => {
    const outcome = await api().keepInProject(proposal.id)
    if (outcome.kind === "ok" && outcome.value.state !== "pending") 已动作()
    return 转确认结果(outcome)
  }

  const 点不要 = async (proposal: MemoryProposal): Promise<MemoryConfirmOutcome> => {
    const outcome = await api().rejectPending(proposal.id)
    if (outcome.kind === "ok") 已动作()
    return 转确认结果(outcome as MemoryOutcome<{ readonly state: string }>)
  }

  const 打开编辑 = (proposal: MemoryProposal) => {
    set编辑错(null)
    set编辑状态(null)
    set编辑中(proposal)
  }

  const 取消编辑 = () => {
    if (编辑忙()) return
    set编辑中(null)
    set编辑错(null)
  }

  const 提交编辑 = async (proposal: MemoryProposal, values: MemoryFormValues) => {
    if (编辑忙()) return
    set编辑忙(true)
    set编辑错(null)
    const edits: PendingEdits = {
      title: values.title,
      body: values.body,
      kind: values.kind,
      scope: values.scope as NonNullable<PendingEdits["scope"]>,
      reviewAt: values.reviewAt,
    }
    try {
      const outcome = await api().confirmPending(proposal.id, edits)
      if (outcome.kind !== "ok") {
        set编辑错(失败文案(outcome))
        return
      }
      if (outcome.value.state === "pending") {
        已动作()
        set编辑中(null)
        return
      }
      已动作()
      set编辑中(null)
      set编辑状态(PENDING_COPY.savedStatus)
    } catch {
      set编辑错(PENDING_COPY.actionFailed)
    } finally {
      set编辑忙(false)
    }
  }

  return (
    <section
      data-slot="memory-pending"
      class="flex h-full flex-col gap-3 overflow-y-auto bg-v2-background-bg-base p-4 text-v2-text-text-base"
    >
      <header class="flex flex-col gap-1">
        <h1 data-slot="memory-pending-title" class="text-[16px] font-semibold">
          {PENDING_COPY.title}
        </h1>
        <p data-slot="memory-pending-note" class="text-[11px] text-v2-text-text-muted">
          {PENDING_COPY.note}
        </p>
      </header>

      <Show when={加载态() === "loading"}>
        <p data-slot="memory-pending-loading" class="py-6 text-center text-[13px] text-v2-text-text-muted">
          {PENDING_COPY.loading}
        </p>
      </Show>

      <Show when={加载态() === "read_failed"}>
        <div
          data-slot="memory-pending-read-failed"
          class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px] text-[var(--v2-brand-gold-deep)]"
        >
          {PENDING_COPY.readFailed}
        </div>
      </Show>

      <Show when={加载态() === "ok"}>
        <Show when={编辑状态() !== null}>
          <p data-slot="memory-pending-status" class="text-[12px] text-v2-text-text-muted">
            {编辑状态()}
          </p>
        </Show>

        <Show when={提示() && 列表().length > 0}>
          <p data-slot="memory-pending-tidy-hint" class="text-[12px] text-v2-text-text-muted">
            {PENDING_COPY.tidyHint}
          </p>
        </Show>

        <Show when={列表().length === 0}>
          <p data-slot="memory-pending-empty" class="py-6 text-center text-[13px] text-v2-text-text-muted">
            {PENDING_COPY.empty}
          </p>
        </Show>

        <Show when={列表().length > 0}>
          <div data-slot="memory-pending-list" class="flex flex-col gap-3">
            <For each={列表()}>
              {(proposal) => (
                <div data-slot="memory-pending-item">
                  <Show
                    when={编辑中()?.id === proposal.id}
                    fallback={
                      <MemoryConfirmCard
                        proposal={proposal}
                        onConfirm={() => 点确认(proposal)}
                        onEdit={() => 打开编辑(proposal)}
                        onKeepInProject={() => 点只留本项目(proposal)}
                        onReject={() => 点不要(proposal)}
                      />
                    }
                  >
                    <div
                      data-slot="memory-pending-edit"
                      class="flex flex-col gap-2 rounded-lg border border-[var(--v2-border-border-muted)] p-3"
                    >
                      <h2 class="text-[13px] font-semibold">{PENDING_COPY.editTitle}</h2>
                      <MemoryForm
                        mode="edit"
                        initial={{
                          kind: proposal.kind,
                          scope: proposal.scope,
                          title: proposal.title,
                          body: proposal.body,
                        }}
                        scopeOptions={props.scopeOptions}
                        busy={编辑忙()}
                        error={编辑错()}
                        onCancel={取消编辑}
                        onSubmit={(values) => void 提交编辑(proposal, values)}
                      />
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </section>
  )
}

/** 供测试 / 父级复用的状态文案（确认卡上的 ≤20 字状态唯一出处）。 */
export const MEMORY_PENDING_STATUS = {
  saved: CONFIRM_COPY.savedStatus,
  rejected: CONFIRM_COPY.rejectedStatus,
} as const
