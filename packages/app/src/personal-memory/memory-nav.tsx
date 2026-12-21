/**
 * 027 · 个人记忆左栏（T008 / C-UI-2 / FR-038）。
 *
 * 纯展示 + 回调：分段、类别计数、待确认徽标、常驻用量、底部入口都从 props 进来；
 * 页面装配（路由、请求、主题与菜单集成）留给 T009。
 * 读取失败时只显示「读取失败」，不显示 0 / 徽标 / 用量（C-UI-9 / FR-045）。
 */

import { For, Show, createMemo } from "solid-js"
import type { MemoryUsage } from "./memory-api"
import { KIND_IDS, isResidentKind, type MemoryKind } from "./memory-api"
import { KIND_COPY, NAV_COPY } from "./memory-copy"

export type MemoryNavSegment = "rules" | "memory" | "footprint"
export type MemoryNavSection = MemoryKind | "pending"

export interface MemoryNavCounts {
  readonly pending?: number
  readonly kinds?: Partial<Record<MemoryKind, number>>
}

export interface MemoryNavProps {
  /** 本人姓名（副标题「跨项目 · 仅{姓名}自己可见」）。 */
  readonly userName: string
  /** 当前分段。 */
  readonly segment: MemoryNavSegment
  readonly onSegmentChange?: (segment: MemoryNavSegment) => void
  /** 当前高亮的类别或「待确认」。 */
  readonly activeSection?: MemoryNavSection
  readonly onSelectSection?: (section: MemoryNavSection) => void
  /** 计数；整体省略时不出任何计数（不默认显示 0）。 */
  readonly counts?: MemoryNavCounts
  /** 常驻用量；省略则不显示用量卡。 */
  readonly usage?: MemoryUsage
  /** >0 时显示「建议合并 N 条」。 */
  readonly mergeSuggestionCount?: number
  /** 读取失败：显示「读取失败」，隐藏计数/徽标/用量。 */
  readonly readFailed?: boolean
  readonly onAdd?: () => void
  readonly onExport?: () => void
  readonly onImport?: () => void
  readonly onCheckup?: () => void
  readonly onTidy?: () => void
}

const 琥珀 = "text-[var(--v2-brand-gold-deep)]"
const 分组标题 = "px-2 text-[11px] font-medium text-v2-text-text-muted"
const 入口按钮 =
  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-v2-text-text-base hover:bg-v2-background-bg-base"

export function MemoryNav(props: MemoryNavProps) {
  const 分段列表 = createMemo(() => [
    { id: "rules" as const, label: NAV_COPY.segmentLabels.rules },
    { id: "memory" as const, label: NAV_COPY.segmentLabels.memory },
    { id: "footprint" as const, label: NAV_COPY.segmentLabels.footprint },
  ])

  const 常驻类 = createMemo(() => KIND_IDS.filter(isResidentKind))
  const 资料类 = createMemo(() => KIND_IDS.filter((kind) => !isResidentKind(kind)))

  const 用量百分比 = createMemo(() => {
    const usage = props.usage
    if (usage === undefined || usage.rulesBudgetChars <= 0) return 0
    return Math.min(100, Math.max(0, (usage.rulesChars / usage.rulesBudgetChars) * 100))
  })

  const 计数 = (kind: MemoryKind) => props.counts?.kinds?.[kind] ?? 0

  const 类别按钮 = (kind: MemoryKind) => (
    <button
      type="button"
      data-slot="memory-nav-kind"
      data-kind={kind}
      aria-current={props.activeSection === kind ? "true" : undefined}
      class={`${入口按钮} ${props.activeSection === kind ? "bg-v2-background-bg-base font-medium" : ""}`}
      onClick={() => props.onSelectSection?.(kind)}
    >
      <span data-slot="memory-nav-kind-label">{KIND_COPY[kind].label}</span>
      <Show when={props.counts !== undefined && props.readFailed !== true}>
        <span data-slot="memory-nav-kind-count" class="text-[11px] text-v2-text-text-muted">
          {计数(kind)}
        </span>
      </Show>
    </button>
  )

  return (
    <nav
      data-slot="memory-nav"
      aria-label={NAV_COPY.title}
      class="flex h-full flex-col gap-4 overflow-y-auto bg-v2-background-bg-accent-soft/40 p-3 text-v2-text-text-base"
    >
      <header class="flex flex-col gap-1">
        <div class="flex items-center justify-between">
          <h2 data-slot="memory-nav-title" class="text-[15px] font-semibold">
            {NAV_COPY.title}
          </h2>
          <Show when={props.onAdd !== undefined}>
            <button
              type="button"
              data-slot="memory-nav-add"
              aria-label={NAV_COPY.addAriaLabel}
              class={`grid size-6 place-items-center rounded-md border border-[var(--v2-border-border-muted)] ${琥珀}`}
              onClick={() => props.onAdd?.()}
            >
              {NAV_COPY.addGlyph}
            </button>
          </Show>
        </div>
        <p data-slot="memory-nav-subtitle" class="text-[11px] text-v2-text-text-muted">
          {NAV_COPY.subtitle(props.userName)}
        </p>
      </header>

      <div class="flex gap-1 rounded-lg bg-v2-background-bg-base p-1" role="group">
        <For each={分段列表()}>
          {(item) => (
            <button
              type="button"
              data-slot="memory-nav-segment"
              data-segment={item.id}
              aria-pressed={props.segment === item.id ? "true" : "false"}
              class={`flex-1 rounded-md px-2 py-1 text-[12px] ${
                props.segment === item.id
                  ? `bg-v2-background-bg-accent-soft font-medium ${琥珀}`
                  : "text-v2-text-text-muted"
              }`}
              onClick={() => props.onSegmentChange?.(item.id)}
            >
              {item.label}
            </button>
          )}
        </For>
      </div>

      <Show when={props.readFailed === true}>
        <p data-slot="memory-nav-read-failed" class={`rounded-md px-2 py-1.5 text-[12px] ${琥珀}`}>
          {NAV_COPY.readFailed}
        </p>
      </Show>

      <Show when={props.readFailed !== true && props.usage !== undefined}>
        <section
          data-slot="memory-nav-usage"
          class="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-border-border-muted)] p-2"
        >
          <h3 data-slot="memory-nav-usage-title" class="text-[11px] font-medium text-v2-text-text-muted">
            {NAV_COPY.usageTitle}
          </h3>
          <div class="flex items-baseline justify-between text-[12px]">
            <span data-slot="memory-nav-usage-chars" class="font-medium">
              {NAV_COPY.usageChars(props.usage!.rulesChars, props.usage!.rulesBudgetChars)}
            </span>
            <span data-slot="memory-nav-usage-count" class="text-v2-text-text-muted">
              {NAV_COPY.usageCount(props.usage!.rulesCount, props.usage!.rulesBudgetCount)}
            </span>
          </div>
          <div
            data-slot="memory-nav-usage-progress"
            role="progressbar"
            aria-label={NAV_COPY.usageTitle}
            aria-valuemin="0"
            aria-valuenow={Math.min(props.usage!.rulesChars, props.usage!.rulesBudgetChars)}
            aria-valuemax={props.usage!.rulesBudgetChars}
            class="h-1.5 w-full overflow-hidden rounded-full bg-v2-background-bg-base"
          >
            <div class={`h-full rounded-full ${用量百分比() >= 80 ? "bg-[var(--v2-brand-gold)]" : "bg-[var(--v2-brand-gold-light)]"}`} style={{ width: `${用量百分比()}%` }} />
          </div>
          <Show when={(props.mergeSuggestionCount ?? 0) > 0}>
            <p data-slot="memory-nav-merge-hint" class={`text-[11px] ${琥珀}`}>
              {NAV_COPY.mergeHint(props.mergeSuggestionCount ?? 0)}
            </p>
          </Show>
        </section>
      </Show>

      <div class="flex flex-col gap-1">
        <button
          type="button"
          data-slot="memory-nav-pending"
          aria-current={props.activeSection === "pending" ? "true" : undefined}
          class={`${入口按钮} ${琥珀} ${props.activeSection === "pending" ? "bg-v2-background-bg-accent-soft font-medium" : ""}`}
          onClick={() => props.onSelectSection?.("pending")}
        >
          <span data-slot="memory-nav-pending-label">{NAV_COPY.pending}</span>
          <Show when={props.readFailed !== true && (props.counts?.pending ?? 0) > 0}>
            <span
              data-slot="memory-nav-pending-badge"
              class="grid min-w-5 place-items-center rounded-full bg-[var(--v2-brand-gold)] px-1.5 text-[11px] font-semibold text-white"
            >
              {props.counts!.pending}
            </span>
          </Show>
        </button>
      </div>

      <Show when={props.segment === "footprint"}>
        <section class="flex flex-col gap-1 rounded-lg border border-[var(--v2-border-border-muted)] p-2">
          <h3 data-slot="memory-nav-footprint-title" class="text-[13px] font-medium">
            {NAV_COPY.footprint}
          </h3>
          <p data-slot="memory-nav-footprint-sub" class="text-[11px] text-v2-text-text-muted">
            {NAV_COPY.footprintSub}
          </p>
        </section>
      </Show>

      <Show when={props.segment !== "footprint"}>
        <section class="flex flex-col gap-1">
          <h3 data-slot="memory-nav-resident-group" class={分组标题}>
            {NAV_COPY.residentGroup}
          </h3>
          <For each={常驻类()}>{(kind) => 类别按钮(kind)}</For>
        </section>
        <section class="flex flex-col gap-1">
          <h3 data-slot="memory-nav-library-group" class={分组标题}>
            {NAV_COPY.libraryGroup}
          </h3>
          <For each={资料类()}>{(kind) => 类别按钮(kind)}</For>
        </section>
      </Show>

      <footer class="mt-auto flex flex-col gap-1 border-t border-[var(--v2-border-border-muted)] pt-2">
        <button type="button" data-slot="memory-nav-export" class={入口按钮} onClick={() => props.onExport?.()}>
          {NAV_COPY.exportAction}
        </button>
        <button type="button" data-slot="memory-nav-import" class={入口按钮} onClick={() => props.onImport?.()}>
          {NAV_COPY.importAction}
        </button>
        <button type="button" data-slot="memory-nav-checkup" class={入口按钮} onClick={() => props.onCheckup?.()}>
          {NAV_COPY.checkupAction}
        </button>
        <button type="button" data-slot="memory-nav-tidy" class={入口按钮} onClick={() => props.onTidy?.()}>
          {NAV_COPY.tidyAction}
        </button>
      </footer>
    </nav>
  )
}
