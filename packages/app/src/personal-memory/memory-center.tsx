/**
 * 027 · 个人记忆中栏（T008 / C-UI-2 / C-UI-5 / C-UI-9 / FR-036..045）。
 *
 * - 数据全由 props 进来（T009 负责请求与全局状态）；组件自身只管理「搜索框本地值、被点掉的示例、
 *   当前打开的表单」三个纯 UI 状态。
 * - 空状态三部分 + 三条隐私承诺；点示例「用这个」**只打开预填表单**，本人点保存才触发 `onSave`。
 * - 读取失败只渲染「读取失败」，不渲染空状态 / 0 条 / 用量 / 统计（与 0 条记忆明确区分）。
 */

import { For, Show, createEffect, createMemo, createSignal, onMount } from "solid-js"
import type { MemoryEntryCard, MemoryKind, MemoryOverview } from "./memory-api"
import { isResidentKind } from "./memory-api"
import {
  CENTER_COPY,
  EMPTY_COPY,
  EMPTY_EXAMPLES,
  POSITIONING_LINE,
} from "./memory-copy"
import { MemoryCard } from "./memory-card"
import {
  MemoryForm,
  type MemoryFormInitial,
  type MemoryFormMode,
  type MemoryFormScopeOption,
  type MemoryFormValues,
} from "./memory-form"

export type MemoryCenterLoadState = "ok" | "loading" | "read_failed"

export interface MemoryExamplePrefill {
  readonly exampleKey: string
  readonly kind: MemoryKind
  readonly title: string
  readonly body: string
}

export interface MemoryCenterSaveContext {
  readonly mode: MemoryFormMode
  readonly entryId: string | null
  readonly exampleKey: string | null
}

export interface PersonalMemoryCenterProps {
  readonly loadState?: MemoryCenterLoadState
  readonly overview?: MemoryOverview
  readonly entries?: readonly MemoryEntryCard[]
  /** 「查看」跳转目标条目：只高亮匹配卡片，不把内部 id 渲染到文本。 */
  readonly highlightedEntryId?: string | null
  /** 受控搜索词；省略时组件自持（仍回调 onSearchChange）。 */
  readonly search?: string
  readonly onSearchChange?: (value: string) => void
  readonly onAdd?: () => void
  readonly onExport?: () => void
  readonly onEdit?: (entry: MemoryEntryCard) => void
  readonly onDisable?: (entry: MemoryEntryCard) => void
  readonly onEnable?: (entry: MemoryEntryCard) => void
  readonly onCorrect?: (entry: MemoryEntryCard) => void
  readonly onDelete?: (entry: MemoryEntryCard) => void
  readonly onRescope?: (entry: MemoryEntryCard) => void
  /** 表单保存：示例预填 / 新增共用；父级负责调创建接口与错误回填。 */
  readonly onSave?: (values: MemoryFormValues, context: MemoryCenterSaveContext) => void
  readonly saving?: boolean
  readonly saveError?: string | null
  readonly scopeOptions?: readonly MemoryFormScopeOption[]
  /** 点了示例「用这个」时回调（仅供父级埋点/扩展；组件不调保存接口）。 */
  readonly onPrefillExample?: (prefill: MemoryExamplePrefill) => void
  readonly onSkipExample?: (exampleKey: string) => void
  readonly onCancelForm?: () => void
  /**
   * 027 T009b：父级递增此值 ⇒ 打开新增表单（左栏「＋」与中栏按钮开同一张表单）。
   * 初值不触发；仅变化时打开。
   */
  readonly addRequest?: number
  /**
   * 027 T017 修复轮 1：挂载时直接打开新增表单。用于左栏「＋」在辅助视图（待确认 / 足迹 /
   * 体检 / 整理）下发出请求、中栏稍后才重新挂载的场景；由父级在挂载前置真，挂载后经
   * `onAddOpened` 复位，避免后续重新挂载再次打开。
   */
  readonly openAddOnMount?: boolean
  readonly onAddOpened?: () => void
}

interface 表单状态 {
  readonly mode: MemoryFormMode
  readonly entryId: string | null
  readonly exampleKey: string | null
  readonly initial: MemoryFormInitial
}

const 琥珀 = "text-[var(--v2-brand-gold-deep)]"

export function PersonalMemoryCenter(props: PersonalMemoryCenterProps) {
  const 状态 = () => props.loadState ?? "ok"
  const [本地搜索, set本地搜索] = createSignal("")
  const [跳过示例, set跳过示例] = createSignal<ReadonlySet<string>>(new Set())
  const [表单, set表单] = createSignal<表单状态 | null>(
    props.openAddOnMount === true
      ? { mode: "add", entryId: null, exampleKey: null, initial: {} }
      : null,
  )
  onMount(() => {
    if (props.openAddOnMount === true) props.onAddOpened?.()
  })

  const 搜索词 = () => (props.search ?? 本地搜索()).trim()

  const 可见示例 = createMemo(() => EMPTY_EXAMPLES.filter((example) => !跳过示例().has(example.key)))

  const 全部条目 = () => props.entries ?? []

  const 可见条目 = createMemo<readonly MemoryEntryCard[]>(() => {
    const q = 搜索词().toLowerCase()
    if (q.length === 0) return 全部条目()
    return 全部条目().filter((entry) =>
      [entry.title, entry.excerpt, entry.kindLabel].some((text) => text.toLowerCase().includes(q)),
    )
  })

  /** 冷启动空记忆：无条目、无搜索词、概览为空或尚未给。 */
  const 是否空记忆 = () =>
    全部条目().length === 0 &&
    搜索词().length === 0 &&
    (props.overview === undefined || props.overview.state === "empty")

  const 规矩条目 = createMemo(() => 可见条目().filter((entry) => isResidentKind(entry.kind)))
  const 资料条目 = createMemo(() => 可见条目().filter((entry) => !isResidentKind(entry.kind)))

  const 用量百分比 = () => {
    const usage = props.overview?.usage
    if (usage === undefined || usage.rulesBudgetChars <= 0) return 0
    const raw = (usage.rulesChars / usage.rulesBudgetChars) * 100
    return Math.round(Math.min(100, Math.max(0, raw)))
  }

  const 用量警告 = (): string | null => {
    const overview = props.overview
    if (overview === undefined) return null
    const usage = overview.usage
    const 超出字 = usage.rulesChars - usage.rulesBudgetChars
    if (超出字 > 0) return CENTER_COPY.usageOver(超出字)
    const 超出条 = usage.rulesCount - usage.rulesBudgetCount
    if (超出条 > 0) return CENTER_COPY.usageOverCount(超出条)
    const 字比 = usage.rulesBudgetChars > 0 ? usage.rulesChars / usage.rulesBudgetChars : 0
    const 条比 = usage.rulesBudgetCount > 0 ? usage.rulesCount / usage.rulesBudgetCount : 0
    if (字比 < 0.8 && 条比 < 0.8) return null
    const 剩余 = Math.max(0, usage.rulesBudgetChars - usage.rulesChars)
    if (overview.duplicateTitleCount > 0) {
      return CENTER_COPY.usageNearWithMerge(剩余, overview.duplicateTitleCount)
    }
    return CENTER_COPY.usageNear(剩余)
  }

  const 点新增 = () => {
    set表单({ mode: "add", entryId: null, exampleKey: null, initial: {} })
    props.onAdd?.()
  }

  // 027 T009b：外部（左栏「＋」）经 addRequest 递增唤起新增表单；只订阅该 prop，不形成循环。
  let 上次新增请求 = props.addRequest ?? 0
  createEffect(() => {
    const 请求 = props.addRequest ?? 0
    if (请求 === 上次新增请求) return
    上次新增请求 = 请求
    set表单({ mode: "add", entryId: null, exampleKey: null, initial: {} })
  })

  const 用示例 = (example: (typeof EMPTY_EXAMPLES)[number]) => {
    const prefill: MemoryExamplePrefill = {
      exampleKey: example.key,
      kind: example.kind,
      title: example.title,
      body: example.body,
    }
    // 只通知父级并打开预填表单；不调用 onSave / 创建接口，落盘必须由本人再点保存。
    props.onPrefillExample?.(prefill)
    set表单({
      mode: "add",
      entryId: null,
      exampleKey: example.key,
      initial: {
        kind: example.kind,
        scope: "global",
        title: example.title,
        body: example.body,
      },
    })
  }

  const 不用示例 = (key: string) => {
    set跳过示例((prev) => new Set([...prev, key]))
    props.onSkipExample?.(key)
  }

  const 取消表单 = () => {
    set表单(null)
    props.onCancelForm?.()
  }

  return (
    <section
      data-slot="memory-center"
      class="flex h-full flex-col gap-3 overflow-y-auto bg-v2-background-bg-base p-4 text-v2-text-text-base"
    >
      <header class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h1 data-slot="memory-center-title" class="text-[18px] font-semibold">
            {CENTER_COPY.title}
          </h1>
          <span
            data-slot="memory-center-privacy-pill"
            class="rounded-full bg-v2-background-bg-accent-soft px-2 py-0.5 text-[11px] text-[var(--v2-brand-gold-deep)]"
          >
            {CENTER_COPY.privacyPill}
          </span>
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            data-slot="memory-center-add"
            class="rounded-md bg-[var(--v2-brand-gold)] px-3 py-1.5 text-[12px] font-medium text-white"
            onClick={点新增}
          >
            {CENTER_COPY.addMemory}
          </button>
          <button
            type="button"
            data-slot="memory-center-export"
            class="rounded-md border border-[var(--v2-border-border-muted)] px-3 py-1.5 text-[12px]"
            onClick={() => props.onExport?.()}
          >
            {CENTER_COPY.exportAction}
          </button>
        </div>
      </header>

      <input
        type="search"
        data-slot="memory-center-search"
        aria-label={CENTER_COPY.searchPlaceholder}
        placeholder={CENTER_COPY.searchPlaceholder}
        value={props.search ?? 本地搜索()}
        onInput={(event) => {
          const value = event.currentTarget.value
          if (props.search === undefined) set本地搜索(value)
          props.onSearchChange?.(value)
        }}
        class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-3 py-1.5 text-[13px]"
      />

      <Show when={状态() === "loading"}>
        <p data-slot="memory-center-loading" class="py-6 text-center text-[13px] text-v2-text-text-muted">
          {CENTER_COPY.loading}
        </p>
      </Show>

      <Show when={状态() === "read_failed"}>
        <div
          data-slot="memory-center-read-failed"
          class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px] text-[var(--v2-brand-gold-deep)]"
        >
          {CENTER_COPY.readFailed}
        </div>
      </Show>

      <Show when={状态() === "ok"}>
        <Show when={表单()} keyed>
          {(state) => (
            <MemoryForm
              mode={state.mode}
              initial={state.initial}
              scopeOptions={props.scopeOptions}
              busy={props.saving}
              error={props.saveError}
              onCancel={取消表单}
              onSubmit={(values) =>
                props.onSave?.(values, {
                  mode: state.mode,
                  entryId: state.entryId,
                  exampleKey: state.exampleKey,
                })
              }
            />
          )}
        </Show>

        <Show when={是否空记忆()}>
          <section data-slot="memory-center-empty" class="flex flex-col gap-3 py-2">
            <p data-slot="memory-center-positioning" class="text-[14px] font-medium">
              {POSITIONING_LINE}
            </p>
            <p data-slot="memory-center-guidance" class="text-[13px] text-v2-text-text-muted">
              {EMPTY_COPY.guidance}
            </p>
            <p data-slot="memory-center-examples-note" class="text-[11px] text-v2-text-text-muted">
              {EMPTY_COPY.examplesNote}
            </p>

            <div class="grid gap-2 sm:grid-cols-3">
              <For each={可见示例()}>
                {(example) => (
                  <article
                    data-slot="memory-center-example"
                    data-example={example.key}
                    class="flex flex-col gap-2 rounded-lg border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base p-3"
                  >
                    <h3 data-slot="memory-center-example-title" class="text-[13px] font-medium">
                      {example.title}
                    </h3>
                    <p
                      data-slot="memory-center-example-body"
                      class="text-[12px] leading-relaxed text-v2-text-text-muted"
                    >
                      {example.body}
                    </p>
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        data-slot="memory-center-example-use"
                        class="rounded-md bg-[var(--v2-brand-gold)] px-2.5 py-1 text-[12px] font-medium text-white"
                        onClick={() => 用示例(example)}
                      >
                        {EMPTY_COPY.use}
                      </button>
                      <button
                        type="button"
                        data-slot="memory-center-example-skip"
                        class="rounded-md border border-[var(--v2-border-border-muted)] px-2.5 py-1 text-[12px]"
                        onClick={() => 不用示例(example.key)}
                      >
                        {EMPTY_COPY.skip}
                      </button>
                    </div>
                  </article>
                )}
              </For>
            </div>

            <section
              data-slot="memory-center-privacy"
              class="flex flex-col gap-1 rounded-lg bg-v2-background-bg-accent-soft p-3"
            >
              <h3 data-slot="memory-center-privacy-title" class={`text-[12px] font-medium ${琥珀}`}>
                {EMPTY_COPY.privacyTitle}
              </h3>
              <ul class="flex list-disc flex-col gap-0.5 pl-4 text-[12px] text-v2-text-text-muted">
                <For each={EMPTY_COPY.privacyLines}>
                  {(line) => <li data-slot="memory-center-privacy-line">{line}</li>}
                </For>
              </ul>
            </section>
          </section>
        </Show>

        <Show when={!是否空记忆()}>
          <Show when={props.overview !== undefined}>
            <section
              data-slot="memory-center-usage"
              class="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-border-border-muted)] p-3"
            >
              <h2 data-slot="memory-center-usage-title" class="text-[12px] font-medium">
                {CENTER_COPY.usageTitle}
              </h2>
              <p data-slot="memory-center-usage-line" class="text-[13px] font-medium">
                {CENTER_COPY.usageLine(
                  props.overview!.usage.rulesChars,
                  props.overview!.usage.rulesBudgetChars,
                  props.overview!.usage.rulesCount,
                  props.overview!.usage.rulesBudgetCount,
                )}
              </p>
              <div
                data-slot="memory-center-usage-progress"
                role="progressbar"
                aria-label={CENTER_COPY.usageTitle}
                aria-valuemin="0"
                aria-valuenow={Math.min(
                  props.overview!.usage.rulesChars,
                  props.overview!.usage.rulesBudgetChars,
                )}
                aria-valuemax={props.overview!.usage.rulesBudgetChars}
                class="h-2 w-full overflow-hidden rounded-full bg-v2-background-bg-base"
              >
                <div
                  data-slot="memory-center-usage-fill"
                  class={`h-full rounded-full ${
                    用量百分比() >= 80 ? "bg-[var(--v2-brand-gold)]" : "bg-[var(--v2-brand-gold-light)]"
                  }`}
                  style={{ width: `${用量百分比()}%` }}
                />
              </div>
              <Show when={用量警告() !== null}>
                <p data-slot="memory-center-usage-warning" class={`text-[12px] ${琥珀}`}>
                  {用量警告()}
                </p>
              </Show>
              <Show when={props.overview!.usage.truncatedCount > 0}>
                <p data-slot="memory-center-truncated" class={`text-[12px] ${琥珀}`}>
                  {CENTER_COPY.truncated(props.overview!.usage.truncatedCount)}
                </p>
              </Show>
            </section>

            <section
              data-slot="memory-center-stats"
              class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-v2-text-text-muted"
            >
              <span data-slot="memory-center-stat-pending">
                {CENTER_COPY.statPending(props.overview!.pendingCount)}
              </span>
              <span data-slot="memory-center-stat-conflict">
                {/* 控制器 Ruling：重复 / 冲突数 = 重复标题数 + 未关闭冲突数；合并提示仍用重复标题数 */}
                {CENTER_COPY.statConflict(
                  props.overview!.duplicateTitleCount + props.overview!.conflictOpenCount,
                )}
              </span>
              <span data-slot="memory-center-stat-overdue">
                {CENTER_COPY.statOverdue(props.overview!.overdueReviewCount)}
              </span>
              <span data-slot="memory-center-stat-scope">
                {CENTER_COPY.statScope(
                  props.overview!.usage.scopeDistribution.global,
                  props.overview!.usage.scopeDistribution.scenario,
                  props.overview!.usage.scopeDistribution.project,
                )}
              </span>
            </section>
          </Show>

          <Show when={可见条目().length === 0}>
            <p data-slot="memory-center-no-match" class="py-6 text-center text-[13px] text-v2-text-text-muted">
              {CENTER_COPY.noMatch}
            </p>
          </Show>

          <Show when={可见条目().length > 0}>
            <section data-slot="memory-center-section-rules" class="flex flex-col gap-2">
              <div class="flex flex-col gap-0.5">
                <h2 data-slot="memory-center-section-rules-title" class="text-[13px] font-semibold">
                  {CENTER_COPY.sectionRules(规矩条目().length)}
                </h2>
                <p data-slot="memory-center-section-rules-hint" class="text-[11px] text-v2-text-text-muted">
                  {CENTER_COPY.sectionRulesHint}
                </p>
              </div>
              <For each={规矩条目()}>
                {(entry) => (
                  <MemoryCard
                    entry={entry}
                    highlighted={props.highlightedEntryId === entry.id}
                    onEdit={props.onEdit}
                    onDisable={props.onDisable}
                    onEnable={props.onEnable}
                    onCorrect={props.onCorrect}
                    onDelete={props.onDelete}
                    onRescope={props.onRescope}
                  />
                )}
              </For>
            </section>

            <section data-slot="memory-center-section-library" class="flex flex-col gap-2">
              <div class="flex flex-col gap-0.5">
                <h2 data-slot="memory-center-section-library-title" class="text-[13px] font-semibold">
                  {CENTER_COPY.sectionLibrary(资料条目().length)}
                </h2>
                <p
                  data-slot="memory-center-section-library-hint"
                  class="text-[11px] text-v2-text-text-muted"
                >
                  {CENTER_COPY.sectionLibraryHint}
                </p>
              </div>
              <For each={资料条目()}>
                {(entry) => (
                  <MemoryCard
                    entry={entry}
                    highlighted={props.highlightedEntryId === entry.id}
                    onEdit={props.onEdit}
                    onDisable={props.onDisable}
                    onEnable={props.onEnable}
                    onCorrect={props.onCorrect}
                    onDelete={props.onDelete}
                    onRescope={props.onRescope}
                  />
                )}
              </For>
            </section>
          </Show>
        </Show>
      </Show>
    </section>
  )
}
