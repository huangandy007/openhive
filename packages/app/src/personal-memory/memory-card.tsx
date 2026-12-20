/**
 * 027 · 个人记忆条目卡片（T008 / C-UI-2）。
 *
 * 只读展示 payload：类别名、来源、引用次数、更新时间、超期/未加载/停用标记；
 * 操作菜单按传入回调出现（停用/启用随条目状态二选一），点击回调收到整条 `entry`。
 */

import { For, Show, createEffect, createMemo, createSignal } from "solid-js"
import type { MemoryEntryCard } from "./memory-api"
import { CARD_COPY, KIND_COPY, scopeLabel } from "./memory-copy"

export interface MemoryCardProps {
  readonly entry: MemoryEntryCard
  readonly onEdit?: (entry: MemoryEntryCard) => void
  readonly onDisable?: (entry: MemoryEntryCard) => void
  readonly onEnable?: (entry: MemoryEntryCard) => void
  readonly onCorrect?: (entry: MemoryEntryCard) => void
  readonly onDelete?: (entry: MemoryEntryCard) => void
  readonly onRescope?: (entry: MemoryEntryCard) => void
  /** 「查看」跳转目标：标记高亮并尽量滚动到可见处（不渲染内部 id）。 */
  readonly highlighted?: boolean
}

interface 菜单项 {
  readonly key: string
  readonly label: string
  readonly run: (entry: MemoryEntryCard) => void
}

const 琥珀 = "text-[var(--v2-brand-gold-deep)]"
const 标签 = "rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5 text-[11px] text-v2-text-text-muted"

export function MemoryCard(props: MemoryCardProps) {
  const [打开, setOpen] = createSignal(false)
  let 卡片元素: HTMLElement | undefined

  createEffect(() => {
    if (props.highlighted !== true || 卡片元素 === undefined) return
    if (typeof 卡片元素.scrollIntoView === "function") {
      卡片元素.scrollIntoView({ block: "nearest" })
    }
  })

  const 菜单项列表 = createMemo<readonly 菜单项[]>(() => {
    const list: 菜单项[] = []
    if (props.onEdit !== undefined) list.push({ key: "edit", label: CARD_COPY.edit, run: props.onEdit })
    if (props.onRescope !== undefined) {
      list.push({ key: "rescope", label: CARD_COPY.rescope, run: props.onRescope })
    }
    if (props.onCorrect !== undefined) {
      list.push({ key: "correct", label: CARD_COPY.correct, run: props.onCorrect })
    }
    if (props.entry.status === "disabled") {
      if (props.onEnable !== undefined) {
        list.push({ key: "enable", label: CARD_COPY.enable, run: props.onEnable })
      }
    } else if (props.onDisable !== undefined) {
      list.push({ key: "disable", label: CARD_COPY.disable, run: props.onDisable })
    }
    if (props.onDelete !== undefined) {
      list.push({ key: "delete", label: CARD_COPY.remove, run: props.onDelete })
    }
    return list
  })

  const 更新日期 = () => {
    const raw = props.entry.updatedAt
    return raw.length >= 10 ? raw.slice(0, 10) : raw
  }

  // 类别文案与左栏/表单统一走本地九类词（如偏好显示「我的偏好」）；本地取不到才回退 payload。
  const 类别标签 = () => {
    const 本地 = KIND_COPY[props.entry.kind]
    return 本地 !== undefined && 本地.label.length > 0 ? 本地.label : props.entry.kindLabel
  }

  return (
    <article
      ref={卡片元素}
      data-slot="memory-card"
      data-kind={props.entry.kind}
      data-status={props.entry.status}
      data-highlighted={props.highlighted === true ? "true" : undefined}
      class={`flex flex-col gap-2 rounded-lg border bg-v2-background-bg-base p-3 text-v2-text-text-base ${
        props.highlighted === true
          ? "border-[var(--v2-brand-gold)] ring-1 ring-[var(--v2-brand-gold)]"
          : "border-[var(--v2-border-border-muted)]"
      }`}
    >
      <div class="flex items-start justify-between gap-2">
        <h3 data-slot="memory-card-title" class="text-[14px] font-medium">
          {props.entry.title}
        </h3>
        <div class="flex shrink-0 items-center gap-1">
          <Show when={props.entry.overdue}>
            <span
              data-slot="memory-card-overdue"
              class={`rounded-[4px] bg-v2-background-bg-accent-soft px-1.5 py-0.5 text-[11px] ${琥珀}`}
            >
              {CARD_COPY.overdue}
            </span>
          </Show>
          <Show when={!props.entry.loaded}>
            <span data-slot="memory-card-unloaded" class={标签}>
              {CARD_COPY.unloaded}
            </span>
          </Show>
          <Show when={props.entry.status === "disabled"}>
            <span data-slot="memory-card-disabled" class={标签}>
              {CARD_COPY.disabled}
            </span>
          </Show>
          <Show when={菜单项列表().length > 0}>
            <button
              type="button"
              data-slot="memory-card-menu-toggle"
              aria-haspopup="menu"
              aria-expanded={打开() ? "true" : "false"}
              class="rounded-md border border-[var(--v2-border-border-muted)] px-2 py-0.5 text-[11px] text-v2-text-text-muted"
              onClick={() => setOpen((v) => !v)}
            >
              {CARD_COPY.menu}
            </button>
          </Show>
        </div>
      </div>

      <p data-slot="memory-card-excerpt" class="text-[12px] leading-relaxed text-v2-text-text-muted">
        {props.entry.excerpt}
      </p>

      <div class="flex flex-wrap items-center gap-1.5">
        <span data-slot="memory-card-kind" class={标签}>
          {类别标签()}
        </span>
        <span data-slot="memory-card-scope" class={标签}>
          {scopeLabel(props.entry.scope)}
        </span>
        <span data-slot="memory-card-updated" class={标签}>
          {CARD_COPY.updatedLabel(更新日期())}
        </span>
      </div>

      <Show when={打开() && 菜单项列表().length > 0}>
        <div
          data-slot="memory-card-menu"
          role="menu"
          class="flex flex-col gap-0.5 rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base p-1"
        >
          <For each={菜单项列表()}>
            {(action) => (
              <button
                type="button"
                role="menuitem"
                data-slot="memory-card-action"
                data-action={action.key}
                class="rounded px-2 py-1 text-left text-[12px] hover:bg-v2-background-bg-base"
                onClick={() => {
                  setOpen(false)
                  action.run(props.entry)
                }}
              >
                {action.label}
              </button>
            )}
          </For>
        </div>
      </Show>

      <footer class="flex items-center justify-between gap-2 text-[11px] text-v2-text-text-muted">
        <span data-slot="memory-card-source">{props.entry.sourceLabel}</span>
        <span data-slot="memory-card-usage">{CARD_COPY.usageCount(props.entry.usageCount)}</span>
      </footer>
    </article>
  )
}
