/**
 * 027 · 整理建议面板（T017 / C-UI-8 / C-UI-9 / FR-048）。
 *
 * - 挂载时只读调用 `tidySuggest`，最多展示 5 条，四类建议各自带理由与涉及条目标题；
 * - 只建议不自动改：用户点「确认」后才调用既有条目接口（PATCH / disable / correct）并通知刷新；
 * - 「不要」「一键拒绝」仅本地生效，不写任何数据；
 * - 读取失败只显示「读取失败」，不冒充空结果。
 * 异步回包按序号作废（`#010-05`），卸载后不写状态（`#005-03`）。
 */

import { For, Show, createSignal, onCleanup, type JSX } from "solid-js"
import {
  createMemoryApi,
  type EntryCorrectInput,
  type EntryPatch,
  type MemoryApi,
  type MemoryEntryCard,
  type MemoryOutcome,
  type TidySuggestion,
} from "./memory-api"
import { TIDY_COPY } from "./memory-copy"

export type MemoryTidyPanelApi = Pick<
  MemoryApi,
  "tidySuggest" | "getEntry" | "updateEntry" | "correctEntry" | "disableEntry"
>

export interface MemoryTidyPanelProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: MemoryTidyPanelApi
  /** 用于把涉及条目 id 映射成标题；解析不到时只显示条数，绝不显示内部 id。 */
  readonly entries?: readonly MemoryEntryCard[]
  /** 确认成功（数据已变）后通知父级刷新。 */
  readonly onChanged?: () => void
  /** 「一键拒绝」/ 关闭：父级收起面板。 */
  readonly onClose?: () => void
}

type 加载态 = "loading" | "ok" | "read_failed"

const 最大条数 = 5

const 按钮样式 =
  "rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base disabled:opacity-50"

const 失败文案 = (outcome: MemoryOutcome<unknown>): string => {
  if (outcome.kind === "rejected") return outcome.error
  if (outcome.kind === "failed") return outcome.message || TIDY_COPY.error
  return TIDY_COPY.error
}

export function MemoryTidyPanel(props: MemoryTidyPanelProps): JSX.Element {
  let 默认api: MemoryTidyPanelApi | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())

  const [加载态, set加载态] = createSignal<加载态>("loading")
  const [建议, set建议] = createSignal<readonly TidySuggestion[]>([])
  const [已移除, set已移除] = createSignal<ReadonlySet<string>>(new Set())
  const [已完成, set已完成] = createSignal<ReadonlySet<string>>(new Set())
  const [忙条目, set忙条目] = createSignal<string | null>(null)
  const [错误, set错误] = createSignal<string | null>(null)

  let 读取序号 = 0
  let 作废 = false
  onCleanup(() => {
    作废 = true
  })

  const 载入 = async () => {
    const seq = ++读取序号
    set加载态("loading")
    try {
      const outcome = await api().tidySuggest()
      if (作废 || seq !== 读取序号) return
      if (outcome.kind !== "ok") {
        set建议([])
        set加载态("read_failed")
        return
      }
      set建议(outcome.value.suggestions.slice(0, 最大条数))
      set已移除(new Set<string>())
      set已完成(new Set<string>())
      set加载态("ok")
    } catch {
      if (作废 || seq !== 读取序号) return
      set建议([])
      set加载态("read_failed")
    }
  }

  void 载入()

  const 展示列表 = () => {
    const removed = 已移除()
    return 建议().filter((item) => !removed.has(item.id))
  }

  const 涉及文字 = (suggestion: TidySuggestion): string => {
    const 标题表 = new Map((props.entries ?? []).map((entry) => [entry.id, entry.title]))
    const titles = suggestion.entryIds
      .map((id) => 标题表.get(id))
      .filter((title): title is string => title !== undefined && title.length > 0)
    if (titles.length === 0) return TIDY_COPY.involved(suggestion.entryIds.length)
    return titles.join("、")
  }

  const 执行确认 = async (suggestion: TidySuggestion) => {
    if (忙条目() !== null || 已完成().has(suggestion.id)) return
    set忙条目(suggestion.id)
    set错误(null)
    try {
      const changes = suggestion.proposedChanges
      let outcome: MemoryOutcome<unknown>
      if (changes.action === "disable") {
        outcome = await api().disableEntry(changes.targetEntryId)
      } else {
        const detailOutcome = await api().getEntry(changes.targetEntryId)
        if (作废) return
        if (detailOutcome.kind !== "ok") {
          set错误(失败文案(detailOutcome))
          return
        }
        const detail = detailOutcome.value
        if (changes.action === "edit") {
          const patch: EntryPatch = {
            expectedUpdatedAt: detail.updatedAt,
            ...(changes.title !== undefined ? { title: changes.title } : {}),
            ...(changes.body !== undefined ? { body: changes.body } : {}),
            ...(changes.scope !== undefined ? { scope: changes.scope } : {}),
          }
          outcome = await api().updateEntry(changes.targetEntryId, patch)
        } else {
          const input: EntryCorrectInput = {
            title: changes.title ?? detail.title,
            body: changes.body ?? detail.body,
            ...(changes.scope !== undefined ? { scope: changes.scope } : {}),
            expectedUpdatedAt: detail.updatedAt,
          }
          outcome = await api().correctEntry(changes.targetEntryId, input)
        }
      }
      if (作废) return
      if (outcome.kind !== "ok") {
        set错误(失败文案(outcome))
        return
      }
      set已完成((prev) => new Set([...prev, suggestion.id]))
      props.onChanged?.()
    } catch {
      if (!作废) set错误(TIDY_COPY.error)
    } finally {
      if (!作废) set忙条目(null)
    }
  }

  const 点不要 = (suggestion: TidySuggestion) => {
    set已移除((prev) => new Set([...prev, suggestion.id]))
  }

  const 点一键拒绝 = () => {
    set建议([])
    props.onClose?.()
  }

  return (
    <section
      data-slot="memory-tidy-panel"
      class="flex h-full flex-col gap-3 overflow-y-auto bg-v2-background-bg-base p-4 text-v2-text-text-base"
    >
      <header class="flex flex-col gap-1">
        <h1 data-slot="memory-tidy-title" class="text-[16px] font-semibold">
          {TIDY_COPY.title}
        </h1>
        <p data-slot="memory-tidy-note" class="text-[11px] text-v2-text-text-muted">
          {TIDY_COPY.note}
        </p>
      </header>

      <Show when={加载态() === "loading"}>
        <p data-slot="memory-tidy-loading" class="py-6 text-center text-[13px] text-v2-text-text-muted">
          {TIDY_COPY.loading}
        </p>
      </Show>

      <Show when={加载态() === "read_failed"}>
        <div
          data-slot="memory-tidy-read-failed"
          class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px] text-[var(--v2-brand-gold-deep)]"
        >
          {TIDY_COPY.readFailed}
        </div>
      </Show>

      <Show when={加载态() === "ok"}>
        <Show when={错误() !== null}>
          <p data-slot="memory-tidy-error" role="alert" class="text-[12px] text-v2-state-fg-danger">
            {错误()}
          </p>
        </Show>

        <Show when={展示列表().length === 0}>
          <p data-slot="memory-tidy-empty" class="py-6 text-center text-[13px] text-v2-text-text-muted">
            {TIDY_COPY.empty}
          </p>
        </Show>

        <Show when={展示列表().length > 0}>
          <div data-slot="memory-tidy-list" class="flex flex-col gap-2">
            <For each={展示列表()}>
              {(suggestion) => {
                const 已完成此项 = () => 已完成().has(suggestion.id)
                const 忙 = () => 忙条目() === suggestion.id
                return (
                  <article
                    data-slot="memory-tidy-suggestion"
                    class="flex flex-col gap-2 rounded-lg border border-[var(--v2-border-border-muted)] p-3 text-[12px]"
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        data-slot="memory-tidy-type"
                        class="rounded-[4px] bg-v2-background-bg-accent-soft px-1.5 py-0.5 text-[11px] text-[var(--v2-brand-gold-deep)]"
                      >
                        {TIDY_COPY.typeLabels[suggestion.type]}
                      </span>
                      <span data-slot="memory-tidy-entries" class="text-[11px] text-v2-text-text-muted">
                        {涉及文字(suggestion)}
                      </span>
                    </div>
                    <p data-slot="memory-tidy-reason">{suggestion.reason}</p>
                    <div class="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-slot="memory-tidy-confirm"
                        class={按钮样式}
                        disabled={忙() || 已完成此项() || 忙条目() !== null}
                        onClick={() => void 执行确认(suggestion)}
                      >
                        {TIDY_COPY.confirm}
                      </button>
                      <button
                        type="button"
                        data-slot="memory-tidy-reject"
                        class={按钮样式}
                        disabled={忙() || 已完成此项() || 忙条目() !== null}
                        onClick={() => 点不要(suggestion)}
                      >
                        {TIDY_COPY.reject}
                      </button>
                      <Show when={已完成此项()}>
                        <span data-slot="memory-tidy-status" class="text-[11px] text-v2-text-text-muted">
                          {TIDY_COPY.statusDone}
                        </span>
                      </Show>
                    </div>
                  </article>
                )
              }}
            </For>
          </div>

          <div class="flex justify-end">
            <button
              type="button"
              data-slot="memory-tidy-reject-all"
              class={按钮样式}
              disabled={忙条目() !== null}
              onClick={点一键拒绝}
            >
              {TIDY_COPY.rejectAll}
            </button>
          </div>
        </Show>
      </Show>
    </section>
  )
}
