/**
 * 027 · 检查记忆报告（T017 / C-UI-8 / C-UI-9 / FR-049）。
 *
 * 只读报告：挂载调用 `checkup`，六类问题按固定顺序分组，组内列出涉及条目标题与服务端说明；
 * 不提供任何修复动作。无问题显示「没有发现问题」；读取失败只显示「读取失败」，
 * 绝不把失败冒充成「没有问题」（`#006-28`）。异步回包按序号作废（`#010-05`）。
 */

import { For, Show, createSignal, onCleanup, type JSX } from "solid-js"
import {
  CHECKUP_ISSUE_TYPES,
  createMemoryApi,
  type CheckupIssue,
  type CheckupIssueType,
  type CheckupReport,
  type MemoryApi,
  type MemoryEntryCard,
} from "./memory-api"
import { CHECKUP_COPY } from "./memory-copy"

export type MemoryCheckupApi = Pick<MemoryApi, "checkup">

export interface MemoryCheckupProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: MemoryCheckupApi
  /** 用于把问题涉及的条目 id 映射为标题；解析不到只显示条数，不显示内部 id。 */
  readonly entries?: readonly MemoryEntryCard[]
}

type 加载态 = "loading" | "ok" | "read_failed"

interface 分组 {
  readonly type: CheckupIssueType
  readonly issues: readonly CheckupIssue[]
}

export function MemoryCheckup(props: MemoryCheckupProps): JSX.Element {
  let 默认api: MemoryCheckupApi | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())

  const [加载态, set加载态] = createSignal<加载态>("loading")
  const [报告, set报告] = createSignal<CheckupReport | undefined>(undefined)

  let 读取序号 = 0
  let 作废 = false
  onCleanup(() => {
    作废 = true
  })

  const 载入 = async () => {
    const seq = ++读取序号
    set加载态("loading")
    try {
      const outcome = await api().checkup()
      if (作废 || seq !== 读取序号) return
      if (outcome.kind !== "ok") {
        set报告(undefined)
        set加载态("read_failed")
        return
      }
      set报告(outcome.value)
      set加载态("ok")
    } catch {
      if (作废 || seq !== 读取序号) return
      set报告(undefined)
      set加载态("read_failed")
    }
  }

  void 载入()

  const 分组列表 = (): readonly 分组[] => {
    const 当前 = 报告()
    if (当前 === undefined) return []
    return CHECKUP_ISSUE_TYPES.map((type) => ({
      type,
      issues: 当前.issues.filter((issue) => issue.type === type),
    })).filter((group) => group.issues.length > 0)
  }

  const 涉及文字 = (issue: CheckupIssue): string => {
    const 标题表 = new Map((props.entries ?? []).map((entry) => [entry.id, entry.title]))
    const titles = issue.entryIds
      .map((id) => 标题表.get(id))
      .filter((title): title is string => title !== undefined && title.length > 0)
    if (titles.length === 0) return CHECKUP_COPY.involved(issue.entryIds.length)
    return titles.join("、")
  }

  return (
    <section
      data-slot="memory-checkup"
      class="flex h-full flex-col gap-3 overflow-y-auto bg-v2-background-bg-base p-4 text-v2-text-text-base"
    >
      <header class="flex flex-col gap-1">
        <h1 data-slot="memory-checkup-title" class="text-[16px] font-semibold">
          {CHECKUP_COPY.title}
        </h1>
        <p data-slot="memory-checkup-note" class="text-[11px] text-v2-text-text-muted">
          {CHECKUP_COPY.note}
        </p>
      </header>

      <Show when={加载态() === "loading"}>
        <p data-slot="memory-checkup-loading" class="py-6 text-center text-[13px] text-v2-text-text-muted">
          {CHECKUP_COPY.loading}
        </p>
      </Show>

      <Show when={加载态() === "read_failed"}>
        <div
          data-slot="memory-checkup-read-failed"
          class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px] text-[var(--v2-brand-gold-deep)]"
        >
          {CHECKUP_COPY.readFailed}
        </div>
      </Show>

      <Show when={加载态() === "ok" && 报告() !== undefined}>
        <p data-slot="memory-checkup-checked" class="text-[12px] text-v2-text-text-muted">
          {CHECKUP_COPY.checked(报告()!.checkedCount)}
        </p>

        <Show when={报告()!.issues.length === 0}>
          <div
            data-slot="memory-checkup-clear"
            class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px]"
          >
            {CHECKUP_COPY.clear}
          </div>
        </Show>

        <Show when={报告()!.issues.length > 0}>
          <div data-slot="memory-checkup-list" class="flex flex-col gap-3">
            <For each={分组列表()}>
              {(group) => (
                <section
                  data-slot="memory-checkup-group"
                  data-type={group.type}
                  class="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-border-border-muted)] p-3 text-[12px]"
                >
                  <h2 class="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                    <span data-slot="memory-checkup-type">{CHECKUP_COPY.typeLabels[group.type]}</span>
                    <span
                      data-slot="memory-checkup-count"
                      class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5 text-[11px] font-normal text-v2-text-text-muted"
                    >
                      {`${group.issues.length} 条`}
                    </span>
                  </h2>
                  <ul class="flex flex-col gap-1.5">
                    <For each={group.issues}>
                      {(issue) => (
                        <li data-slot="memory-checkup-issue" class="flex flex-col gap-0.5">
                          <p data-slot="memory-checkup-message">{issue.message}</p>
                          <p
                            data-slot="memory-checkup-entries"
                            class="text-[11px] text-v2-text-text-muted"
                          >
                            {涉及文字(issue)}
                          </p>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </section>
  )
}
