/**
 * 027 · 个人记忆新增 / 编辑 / 更正 / 改作用域表单（T008 / C-UI-6 / FR-040）。
 *
 * 受控表单由父级用 props 驱动（错误 / 忙态），内部持有字段值；`initial` 只在挂载时取一次，
 * 需要打开另一条/另一示例时由父级以 `keyed` 重新挂载（见 `PersonalMemoryCenter`）。
 * 作用域下拉默认只有「全局」，具体项目/场景选项由父级通过 `scopeOptions` 传入（T009 装配）。
 */

import { For, Show, createMemo, createSignal, createUniqueId } from "solid-js"
import { KIND_IDS, KIND_LIMITS, type MemoryKind } from "./memory-api"
import { FORM_COPY, KIND_COPY, scopeLabel } from "./memory-copy"

export type MemoryFormMode = "add" | "edit" | "correct" | "rescope"

export interface MemoryFormScopeOption {
  readonly value: string
  readonly label: string
}

export interface MemoryFormValues {
  readonly kind: MemoryKind
  readonly scope: string
  readonly title: string
  readonly body: string
  readonly reviewAt: string | null
}

export interface MemoryFormInitial {
  readonly kind?: MemoryKind
  readonly scope?: string
  readonly title?: string
  readonly body?: string
  readonly reviewAt?: string | null
}

export interface MemoryFormProps {
  readonly mode?: MemoryFormMode
  readonly initial?: MemoryFormInitial
  /** 作用域可选项；缺省只给「全局（所有项目）」。 */
  readonly scopeOptions?: readonly MemoryFormScopeOption[]
  readonly busy?: boolean
  /** 服务端拒绝/失败的中文提示；非空即显示。 */
  readonly error?: string | null
  readonly onSubmit?: (values: MemoryFormValues) => void
  readonly onCancel?: () => void
  readonly onKindChange?: (kind: MemoryKind) => void
  readonly onScopeChange?: (scope: string) => void
}

const 徽标 = "rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5 text-[11px] text-v2-text-text-muted"

const 纯日期 = /^\d{4}-\d{2}-\d{2}$/

/** `<input type="date">` 只认日期；完整时间戳显示时取前 10 位。 */
const 显示复核 = (value: string | null | undefined): string => {
  if (value === null || value === undefined) return ""
  return value.length >= 10 ? value.slice(0, 10) : value
}

/**
 * review_at 归一的唯一收口处（表单提交边界）：
 * 服务端只接受 `YYYY-MM-DDTHH:mm:ssZ` 或带偏移 ISO，纯日期会 400 `invalid_time`。
 * - 初始值已是完整时间戳且用户没改日期 ⇒ 原样保留（避免把时分秒截成零点）；
 * - 用户选了新日期 / 初始值是纯日期 ⇒ 补成 `YYYY-MM-DDT00:00:00Z`；
 * - 清空 ⇒ null。
 */
const 归一提交复核 = (
  日期: string,
  初始原始: string | null | undefined,
  已改: boolean,
): string | null => {
  const value = 日期.trim()
  if (value === "") return null
  if (
    !已改 &&
    typeof 初始原始 === "string" &&
    初始原始.startsWith(`${value}T`) &&
    初始原始.length > value.length
  ) {
    return 初始原始
  }
  if (纯日期.test(value)) return `${value}T00:00:00Z`
  return value
}

export function MemoryForm(props: MemoryFormProps) {
  const 模式 = () => props.mode ?? "add"
  const 实例 = createUniqueId()
  const 标题id = `memory-form-title-${实例}`
  const 正文id = `memory-form-body-${实例}`
  const 作用域id = `memory-form-scope-${实例}`
  const 复核id = `memory-form-review-${实例}`

  const [类别, set类别] = createSignal(props.initial?.kind ?? "preference")
  const [作用域, set作用域] = createSignal(props.initial?.scope ?? "global")
  const [标题, set标题] = createSignal(props.initial?.title ?? "")
  const [正文, set正文] = createSignal(props.initial?.body ?? "")
  const [复核, set复核] = createSignal(显示复核(props.initial?.reviewAt))
  const [复核已改, set复核已改] = createSignal(false)

  const 上限 = createMemo(() => KIND_LIMITS[类别()])
  const 类别标题id = `memory-form-kind-heading-${实例}`
  const 编辑标题id = `memory-form-edit-heading-${实例}`
  const 编辑区标题 = () =>
    模式() === "rescope" ? FORM_COPY.modes.rescope.title : `填写「${KIND_COPY[类别()].label}」`
  const 编辑区说明 = () =>
    模式() === "rescope"
      ? "只改变这条记忆的生效范围，不改标题和正文。"
      : `按「${KIND_COPY[类别()].label}」填写：${KIND_COPY[类别()].mnemonic}`
  const 标题超长 = () => 标题().length > 上限().title
  const 正文超长 = () => 正文().length > 上限().body
  const 可提交 = () => {
    if (props.busy === true) return false
    if (模式() === "rescope") return 作用域().trim().length > 0
    return (
      标题().trim().length > 0 &&
      正文().trim().length > 0 &&
      !标题超长() &&
      !正文超长()
    )
  }

  const 作用域选项 = createMemo<readonly MemoryFormScopeOption[]>(() => {
    const list: MemoryFormScopeOption[] = props.scopeOptions
      ? [...props.scopeOptions]
      : [{ value: "global", label: FORM_COPY.globalScope }]
    const current = 作用域()
    if (!list.some((option) => option.value === current)) {
      list.push({
        value: current,
        label: current === "global" ? FORM_COPY.globalScope : scopeLabel(current),
      })
    }
    return list
  })

  const 选类别 = (kind: MemoryKind) => {
    set类别(kind)
    props.onKindChange?.(kind)
  }

  const 选作用域 = (value: string) => {
    set作用域(value)
    props.onScopeChange?.(value)
  }

  const 提交 = (event: Event) => {
    event.preventDefault()
    if (!可提交()) return
    if (模式() === "rescope") {
      // 改作用域模式只提交新作用域；其余字段原样带回 initial（不 trim、不校验长度）。
      const 原始 = props.initial
      props.onSubmit?.({
        kind: 原始?.kind ?? "preference",
        scope: 作用域(),
        title: 原始?.title ?? "",
        body: 原始?.body ?? "",
        reviewAt: 原始?.reviewAt ?? null,
      })
      return
    }
    props.onSubmit?.({
      kind: 类别(),
      scope: 作用域(),
      title: 标题().trim(),
      body: 正文().trim(),
      reviewAt: 归一提交复核(复核(), props.initial?.reviewAt, 复核已改()),
    })
  }

  return (
    <form data-slot="memory-form" class="flex flex-col gap-3 text-v2-text-text-base" onSubmit={提交}>
      <div class="flex flex-col gap-1">
        <p data-slot="memory-form-positioning" class="text-[11px] text-v2-text-text-muted">
          {FORM_COPY.positioning}
        </p>
        <h2 data-slot="memory-form-title-heading" class="text-[15px] font-semibold">
          {FORM_COPY.modes[模式()].title}
        </h2>
        <Show when={模式() === "correct"}>
          <p
            data-slot="memory-form-correct-note"
            class="rounded-md bg-v2-background-bg-accent-soft px-2 py-1.5 text-[12px] text-[var(--v2-brand-gold-deep)]"
          >
            {FORM_COPY.correctNote}
          </p>
        </Show>
      </div>

      <Show when={模式() !== "rescope"}>
        <section
          data-slot="memory-form-kind-section"
          aria-labelledby={类别标题id}
          class="flex flex-col gap-2.5 rounded-lg border border-[var(--v2-border-border-muted)] bg-v2-background-bg-layer-02 p-3"
        >
          <header class="flex items-start gap-2">
            <span
              aria-hidden="true"
              class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--v2-brand-gold)] text-[11px] font-semibold text-white"
            >
              1
            </span>
            <div class="flex min-w-0 flex-col gap-0.5">
              <h3 id={类别标题id} data-slot="memory-form-kind-heading" class="text-[13px] font-semibold">
                选择类别
              </h3>
              <p data-slot="memory-form-kind-hint" class="text-[11px] text-v2-text-text-muted">
                先选一个最贴近的类别，下面的填写提示和字数上限会跟着切换。
              </p>
            </div>
          </header>
          <div role="radiogroup" aria-label={FORM_COPY.kindLabel} class="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <For each={KIND_IDS}>
              {(kind) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={类别() === kind ? "true" : "false"}
                  data-slot="memory-form-kind"
                  data-kind={kind}
                  class={`relative flex flex-col items-start gap-0.5 rounded-md border p-2.5 text-left transition-colors ${
                    类别() === kind
                      ? "border-[var(--v2-brand-gold)] bg-v2-background-bg-base shadow-sm"
                      : "border-[var(--v2-border-border-muted)] bg-v2-background-bg-base/60 hover:bg-v2-background-bg-base"
                  }`}
                  onClick={() => 选类别(kind)}
                >
                  <Show when={类别() === kind}>
                    <span
                      data-slot="memory-form-kind-check"
                      class="absolute top-1.5 right-1.5 rounded-full bg-[var(--v2-brand-gold)] px-1.5 py-0.5 text-[10px] leading-none font-medium text-white"
                    >
                      已选
                    </span>
                  </Show>
                  <span data-slot="memory-form-kind-label" class="pr-8 text-[12px] font-medium">
                    {KIND_COPY[kind].label}
                  </span>
                  <span data-slot="memory-form-kind-mnemonic" class="text-[11px] leading-snug text-v2-text-text-muted">
                    {KIND_COPY[kind].mnemonic}
                  </span>
                </button>
              )}
            </For>
          </div>
        </section>
      </Show>

      <section
        data-slot="memory-form-edit-section"
        aria-labelledby={编辑标题id}
        class="flex flex-col gap-3 rounded-lg border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base p-3"
      >
        <header class="flex items-start gap-2">
          <Show when={模式() !== "rescope"}>
            <span
              aria-hidden="true"
              class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--v2-brand-gold)] text-[11px] font-semibold text-white"
            >
              2
            </span>
          </Show>
          <div class="flex min-w-0 flex-col gap-0.5">
            <h3 id={编辑标题id} data-slot="memory-form-edit-heading" class="text-[13px] font-semibold">
              {编辑区标题()}
            </h3>
            <p data-slot="memory-form-edit-subtitle" class="text-[11px] text-v2-text-text-muted">
              {编辑区说明()}
            </p>
          </div>
        </header>

        <Show when={模式() !== "rescope"}>
          <div class="flex flex-col gap-1">
            <div class="flex items-center justify-between">
              <label class="text-[12px] font-medium" for={标题id}>
                {FORM_COPY.titleLabel}
              </label>
              <span data-slot="memory-form-title-count" class="text-[11px] text-v2-text-text-muted">
                {FORM_COPY.charCount(标题().length, 上限().title)}
              </span>
            </div>
            <input
              id={标题id}
              type="text"
              data-slot="memory-form-title"
              placeholder={FORM_COPY.titlePlaceholder}
              value={标题()}
              onInput={(event) => set标题(event.currentTarget.value)}
              class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2 py-1.5 text-[13px]"
            />
            <Show when={标题超长()}>
              <p data-slot="memory-form-title-too-long" class="text-[11px] text-[var(--v2-brand-gold-deep)]">
                {FORM_COPY.titleTooLong(上限().title)}
              </p>
            </Show>
          </div>

          <div class="flex flex-col gap-1">
            <div class="flex items-center justify-between">
              <label class="text-[12px] font-medium" for={正文id}>
                {FORM_COPY.bodyLabel}
              </label>
              <span data-slot="memory-form-body-count" class="text-[11px] text-v2-text-text-muted">
                {FORM_COPY.charCount(正文().length, 上限().body)}
              </span>
            </div>
            <textarea
              id={正文id}
              data-slot="memory-form-body"
              rows={4}
              placeholder={FORM_COPY.bodyPlaceholder}
              value={正文()}
              onInput={(event) => set正文(event.currentTarget.value)}
              class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2 py-1.5 text-[13px]"
            />
            <Show when={正文超长()}>
              <p data-slot="memory-form-body-too-long" class="text-[11px] text-[var(--v2-brand-gold-deep)]">
                {FORM_COPY.bodyTooLong(上限().body)}
              </p>
            </Show>
            <Show when={类别() === "knowledge" || 类别() === "method"}>
              <p
                data-slot="memory-form-pointer-hint"
                class="rounded-md bg-v2-background-bg-accent-soft px-2 py-1.5 text-[12px] text-[var(--v2-brand-gold-deep)]"
              >
                {FORM_COPY.pointerHint}
              </p>
            </Show>
          </div>
        </Show>

        <Show when={模式() === "rescope"}>
          <div class="flex flex-col gap-1">
            <span class="text-[12px] font-medium">{FORM_COPY.titleLabel}</span>
            <p data-slot="memory-form-rescope-summary" class={徽标}>
              {标题()}
            </p>
          </div>
        </Show>

        <div class="flex flex-col gap-1">
          <label class="text-[12px] font-medium" for={作用域id}>
            {FORM_COPY.scopeLabel}
          </label>
          <select
            id={作用域id}
            data-slot="memory-form-scope"
            value={作用域()}
            onChange={(event) => 选作用域(event.currentTarget.value)}
            class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2 py-1.5 text-[13px]"
          >
            <For each={作用域选项()}>
              {(option) => <option value={option.value}>{option.label}</option>}
            </For>
          </select>
        </div>

        <Show when={模式() !== "rescope"}>
          <div class="flex flex-col gap-1">
            <label class="text-[12px] font-medium" for={复核id}>
              {FORM_COPY.reviewAtLabel}
            </label>
            <input
              id={复核id}
              type="date"
              data-slot="memory-form-review-at"
              value={复核()}
              onInput={(event) => {
                set复核(event.currentTarget.value)
                set复核已改(true)
              }}
              class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2 py-1.5 text-[13px]"
            />
          </div>
        </Show>

        <Show when={(props.error ?? "").length > 0}>
          <p data-slot="memory-form-error" class="text-[12px] text-[var(--v2-brand-gold-deep)]">
            {props.error}
          </p>
        </Show>

        <div class="flex items-center justify-end gap-2">
          <button
            type="button"
            data-slot="memory-form-cancel"
            class="rounded-md border border-[var(--v2-border-border-muted)] px-3 py-1.5 text-[12px]"
            onClick={() => props.onCancel?.()}
          >
            {FORM_COPY.cancel}
          </button>
          <button
            type="submit"
            data-slot="memory-form-submit"
            disabled={!可提交()}
            class="rounded-md bg-[var(--v2-brand-gold)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
          >
            {FORM_COPY.modes[模式()].submit}
          </button>
        </div>
      </section>
    </form>
  )
}
