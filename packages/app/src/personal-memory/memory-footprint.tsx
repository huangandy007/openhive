/**
 * 027 · 工作足迹折叠条 / 只读时间线 / 关闭开关（T017 / C-UI-7 / C-UI-9 / FR-044、FR-046、FR-047）。
 *
 * - 只呈现白名单字段（月份、项目类型、时间范围、产出类型与数量）；案件名 / 项目名 / 人名 / 金额
 *   从不进入视图模型，响应里的多余字段一律丢弃；
 * - 关闭开关写账号偏好 `personalMemory.workFootprint`，写成功后才立即停展示；
 *   写失败保留原展示并给出显式错误，不假装已关闭；
 * - 读取失败只渲染「读取失败」，不以 0 / 空时间线冒充成功。
 * 异步回包按序号作废（`#010-05`），卸载后不写状态（`#005-03`）。
 */

import { For, Show, createSignal, onCleanup, type JSX } from "solid-js"
import { createPreferencesApi, type PreferencesApi } from "@/ai-assets/preferences-api"
import { createMemoryApi, type FootprintView, type MemoryApi } from "./memory-api"
import { FOOTPRINT_COPY, WORK_FOOTPRINT_PREF_KEY } from "./memory-copy"

export type MemoryFootprintApi = Pick<MemoryApi, "footprint">

export interface MemoryFootprintProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: MemoryFootprintApi
  /** 账号偏好客户端（只写工作足迹开关）；生产默认用 `createPreferencesApi()`。 */
  readonly preferences?: Pick<PreferencesApi, "write">
  readonly onChanged?: () => void
}

type 加载态 = "loading" | "ok" | "read_failed"

const 按钮样式 =
  "rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base disabled:opacity-50"

export function MemoryFootprint(props: MemoryFootprintProps): JSX.Element {
  let 默认api: MemoryFootprintApi | undefined
  let 默认偏好: Pick<PreferencesApi, "write"> | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())
  const 偏好 = () => props.preferences ?? (默认偏好 ??= createPreferencesApi())

  const [加载态, set加载态] = createSignal<加载态>("loading")
  const [视图, set视图] = createSignal<FootprintView | undefined>(undefined)
  const [展开, set展开] = createSignal(false)
  const [忙, set忙] = createSignal(false)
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
      const outcome = await api().footprint()
      if (作废 || seq !== 读取序号) return
      if (outcome.kind !== "ok") {
        set视图(undefined)
        set加载态("read_failed")
        return
      }
      set视图(outcome.value)
      set展开(false)
      set加载态("ok")
    } catch {
      if (作废 || seq !== 读取序号) return
      set视图(undefined)
      set加载态("read_failed")
    }
  }

  void 载入()

  const 开启视图 = () => {
    const 当前 = 视图()
    return 当前 !== undefined && 当前.enabled ? 当前 : undefined
  }

  const 切换开关 = async () => {
    const 当前 = 视图()
    if (忙() || 加载态() !== "ok" || 当前 === undefined) return
    set忙(true)
    set错误(null)
    const 当前开启 = 当前.enabled
    let 成功 = false
    try {
      成功 = await 偏好().write(WORK_FOOTPRINT_PREF_KEY, 当前开启 ? "off" : "on")
    } catch {
      成功 = false
    }
    if (作废) return

    if (!成功) {
      set错误(FOOTPRINT_COPY.error)
      set忙(false)
      return
    }

    if (当前开启) {
      // 关闭：立即停展示（不展示旧时间线，也不显示 0 / 空汇总）。
      set视图({ enabled: false, months: [], yearlyRollup: [] })
      set展开(false)
      props.onChanged?.()
      set忙(false)
      return
    }

    // 重开：偏好已写 on，重新读取足迹。
    const seq = ++读取序号
    set加载态("loading")
    try {
      const outcome = await api().footprint()
      if (作废 || seq !== 读取序号) return
      if (outcome.kind !== "ok") {
        set视图(undefined)
        set加载态("read_failed")
        return
      }
      set视图(outcome.value)
      set加载态("ok")
      props.onChanged?.()
    } catch {
      if (作废 || seq !== 读取序号) return
      set视图(undefined)
      set加载态("read_failed")
    } finally {
      if (!作废) set忙(false)
    }
  }

  return (
    <section
      data-slot="memory-footprint"
      class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto rounded-lg bg-v2-background-bg-base p-4 text-v2-text-text-base"
    >
      <Show when={加载态() === "loading"}>
        <p data-slot="memory-footprint-loading" class="py-4 text-center text-[13px] text-v2-text-text-muted">
          {FOOTPRINT_COPY.loading}
        </p>
      </Show>

      <Show when={加载态() === "read_failed"}>
        <div
          data-slot="memory-footprint-read-failed"
          class="rounded-lg border border-[var(--v2-border-border-muted)] px-3 py-6 text-center text-[13px] text-[var(--v2-brand-gold-deep)]"
        >
          {FOOTPRINT_COPY.readFailed}
        </div>
      </Show>

      <Show when={加载态() === "ok"}>
        <Show when={错误() !== null}>
          <p data-slot="memory-footprint-error" role="alert" class="text-[12px] text-v2-state-fg-danger">
            {错误()}
          </p>
        </Show>

        <Show when={开启视图()} keyed fallback={
          <div data-slot="memory-footprint-disabled" class="flex flex-col gap-2">
            <p class="text-[13px] font-medium">{FOOTPRINT_COPY.disabled}</p>
            <p class="text-[12px] text-v2-text-text-muted">{FOOTPRINT_COPY.disabledHint}</p>
            <p data-slot="memory-footprint-privacy-note" class="text-[11px] text-v2-text-text-muted">
              {FOOTPRINT_COPY.privacyNote}
            </p>
            <div>
              <button
                type="button"
                data-slot="memory-footprint-toggle"
                class={按钮样式}
                disabled={忙()}
                onClick={() => void 切换开关()}
              >
                {FOOTPRINT_COPY.reopen}
              </button>
            </div>
          </div>
        }>
          {(开启) => (
            <>
              <header
                data-slot="memory-footprint-bar"
                class="flex flex-col gap-2 rounded-lg border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base p-3"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <p data-slot="memory-footprint-summary" class="text-[13px] font-medium">
                    {FOOTPRINT_COPY.bar(开启.summaryLine)}
                  </p>
                  <button
                    type="button"
                    data-slot="memory-footprint-expand"
                    class={按钮样式}
                    onClick={() => set展开((值) => !值)}
                  >
                    {展开() ? FOOTPRINT_COPY.collapse : FOOTPRINT_COPY.expand}
                  </button>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-slot="memory-footprint-toggle"
                    class={按钮样式}
                    disabled={忙()}
                    onClick={() => void 切换开关()}
                  >
                    {FOOTPRINT_COPY.close}
                  </button>
                  <span data-slot="memory-footprint-close-note" class="text-[11px] text-v2-text-text-muted">
                    {FOOTPRINT_COPY.closeNote}
                  </span>
                </div>
                <p data-slot="memory-footprint-privacy-note" class="text-[11px] text-v2-text-text-muted">
                  {FOOTPRINT_COPY.privacyNote}
                </p>
              </header>

              <Show when={展开()}>
                <div
                  data-slot="memory-footprint-timeline"
                  class="flex flex-col gap-2 rounded-lg border border-[var(--v2-border-border-muted)] p-3"
                >
                  <h3 class="text-[12px] font-semibold">{FOOTPRINT_COPY.monthlyTitle}</h3>
                  <For each={开启.months}>
                    {(月) => (
                      <article
                        data-slot="memory-footprint-month"
                        class="flex flex-col gap-1 border-b border-[var(--v2-border-border-muted)] pb-2 last:border-b-0 last:pb-0"
                      >
                        <div class="flex flex-wrap items-center gap-2 text-[12px]">
                          <span data-slot="memory-footprint-month-label" class="font-medium">
                            {FOOTPRINT_COPY.monthLabel(月.month)}
                          </span>
                          <span
                            data-slot="memory-footprint-project-type"
                            class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5 text-[11px] text-v2-text-text-muted"
                          >
                            {FOOTPRINT_COPY.projectType[月.projectType]}
                          </span>
                          <span data-slot="memory-footprint-range" class="text-[11px] text-v2-text-text-muted">
                            {月.range}
                          </span>
                        </div>
                        <ul class="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-v2-text-text-muted">
                          <For each={月.docs}>
                            {(文档) => (
                              <li data-slot="memory-footprint-doc">
                                {FOOTPRINT_COPY.docLine(文档.type, 文档.count)}
                              </li>
                            )}
                          </For>
                        </ul>
                      </article>
                    )}
                  </For>

                  <Show when={开启.yearlyRollup.length > 0}>
                    <details data-slot="memory-footprint-yearly" class="text-[12px]">
                      <summary class="cursor-pointer text-v2-text-text-muted">
                        {FOOTPRINT_COPY.yearlyTitle}
                      </summary>
                      <ul class="mt-1 flex flex-col gap-1">
                        <For each={开启.yearlyRollup}>
                          {(年度) => (
                            <li data-slot="memory-footprint-year">
                              {FOOTPRINT_COPY.yearlyLine(
                                年度.year,
                                年度.projectCount,
                                年度.sessionCount,
                                年度.artifactCount,
                              )}
                            </li>
                          )}
                        </For>
                      </ul>
                    </details>
                  </Show>
                </div>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </section>
  )
}
