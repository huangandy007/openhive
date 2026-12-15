import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import type { LoadFileContent } from "@/center/file-content"
import {
  读取并解析冲突文件,
  type 冲突选择,
  type 冲突记录,
  type 冲突状态,
  type 冲突置信度,
} from "@/project/conflict-file"
import { LOAD_PROJECT_FILE } from "@/project/openhive-file-loader"

/**
 * 中栏「冲突」清单页（026-Knowledge-Conflict，`contracts/conflict-ui.md` §4）。
 *
 * 直接读项目根 `.conflicts.json`（`LoadFileContent` 链路），三组展示、四要素与四选项文案
 * 来自 `contracts/conflict-definition.json`。**不依赖 `CaseDetailApi`，也不调用提醒 API**
 * （与提醒页完全独立，FR-045/FR-048）。
 *
 * 结构与 `Alerts` 同模式：版本号守卫 ＋ `onCleanup` 作废迟到回包（`LEARNINGS #005-03`、`#010-05`）。
 * 选择状态只在本组件内存里（每条记录单独选择，无默认选中）；「去会话处理」的预填与跨会话槽由
 * T016 在此接入（`去会话` prop 已保留）。
 */

export interface ConflictsProps {
  readonly projectId: string
  /** `.conflicts.json` 读取能力（测试可注入；省略 = `LOAD_PROJECT_FILE`）。 */
  readonly 读文件?: LoadFileContent
  /** 「去会话处理」出口（T016 接入预填；本任务只保留接口）。 */
  readonly 去会话?: (文本: string, sessionId?: string | null) => void
}

/** 四个固定处理选项（文案逐字来自 `conflict-definition.json` `storage.choices`）。 */
const 选项们: readonly { readonly key: 冲突选择; readonly label: string }[] = [
  { key: "以新为准", label: "① 以新为准" },
  { key: "以旧为准", label: "② 以旧为准" },
  { key: "暂存待核实", label: "③ 暂存待核实" },
  { key: "非冲突", label: "④ 非冲突（记误报）" },
]

/** 三组展示顺序（`conflict-definition.json` `messages.ui_groups`）。 */
const 组顺序: readonly 冲突状态[] = ["待处理", "待核实", "已处理"]

/** 待处理组内置信度排序：须处理 → 建议复核 → 重复（`FR-025`）。 */
const 置信顺序: Record<冲突置信度, number> = { 须处理: 0, 建议复核: 1, 重复: 2 }

type 清单态 =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ok"; readonly records: readonly 冲突记录[] }

export function Conflicts(props: ConflictsProps): JSX.Element {
  const [态, 设态] = createSignal<清单态>({ kind: "loading" })
  /** 每条记录当前选中的处理选项；没有任何默认选中（`data-selected` 初始全 false）。 */
  const [选择们, 设选择们] = createSignal<ReadonlyMap<string, 冲突选择>>(new Map())
  /** 版本号：换项目 / 重读时递增，晚到的旧回包不得覆盖当前结果。 */
  let 版本 = 0

  createEffect(() => {
    const projectId = props.projectId
    const 读文件 = props.读文件 ?? LOAD_PROJECT_FILE
    设态({ kind: "loading" })
    设选择们(new Map())
    let 作废 = false
    const 本次 = ++版本
    // 清理必须挂 `onCleanup`：`createEffect` 不执行返回值（`LEARNINGS #005-03`）。
    onCleanup(() => {
      作废 = true
    })
    void 读取并解析冲突文件(projectId, 读文件).then((结果) => {
      if (作废 || 本次 !== 版本) return
      if (!结果.ok) {
        设态({ kind: "error" })
        return
      }
      设态({ kind: "ok", records: 结果.records })
    })
  })

  const 记录们 = (): readonly 冲突记录[] => {
    const 当前 = 态()
    return 当前.kind === "ok" ? 当前.records : []
  }

  const 可处理 = (条: 冲突记录) => 条.status !== "已处理"

  const 选中了 = (条: 冲突记录, 选: 冲突选择): boolean => {
    // 已处理行回看原裁决；待处理 / 待核实行只看用户本次选择（无默认）。
    if (条.status === "已处理") return 条.resolution?.choice === 选
    return 选择们().get(条.id) === 选
  }

  const 选 = (条: 冲突记录, 选择: 冲突选择) => {
    if (!可处理(条)) return
    设选择们((上一份) => {
      const 下一份 = new Map(上一份)
      下一份.set(条.id, 选择)
      return 下一份
    })
  }

  const 全部选一 = () => {
    设选择们((上一份) => {
      const 下一份 = new Map(上一份)
      for (const 条 of 记录们()) {
        if (可处理(条)) 下一份.set(条.id, "以新为准")
      }
      return 下一份
    })
  }

  const 有未处理 = () => 记录们().some(可处理)

  const 分组们 = () =>
    组顺序.map((名) => ({
      名,
      行们: 记录们()
        .filter((条) => 条.status === 名)
        .sort((甲, 乙) => {
          if (名 === "待处理") {
            const 档差 = 置信顺序[甲.confidence] - 置信顺序[乙.confidence]
            if (档差 !== 0) return 档差
          }
          return 甲.id < 乙.id ? -1 : 甲.id > 乙.id ? 1 : 0
        }),
    }))

  return (
    <div data-component="conflicts" class="flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-3 py-2">
      <div class="flex flex-wrap items-center gap-2">
        <h1 class="text-[16px] font-semibold text-v2-text-text-base">冲突</h1>
        <Show when={态().kind === "ok" && 有未处理()}>
          <button
            type="button"
            data-slot="case-conflicts-select-all-first"
            onClick={全部选一}
            class="h-7 rounded-[4px] bg-v2-background-bg-layer-01 px-2 text-[13px] text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover"
          >
            全部选①（以新为准）
          </button>
        </Show>
      </div>

      <Show when={态().kind === "loading"}>
        <p data-slot="case-conflicts-loading" class="text-[13px] text-v2-text-text-muted">
          正在读取冲突…
        </p>
      </Show>

      {/* 读取失败是固定短语，不能显示成空清单（FR-046）。 */}
      <Show when={态().kind === "error"}>
        <p data-slot="case-conflicts-error" role="alert" class="text-[13px] text-v2-state-fg-danger">
          读取失败
        </p>
      </Show>

      <Show when={态().kind === "ok" && 记录们().length === 0}>
        <p data-slot="case-conflicts-empty" class="text-[13px] text-v2-text-text-muted">
          暂无冲突
        </p>
      </Show>

      <Show when={态().kind === "ok" && 记录们().length > 0}>
        <For each={分组们()}>
          {(组) => (
            <section data-slot="case-conflicts-group" data-group={组.名} class="flex flex-col gap-1 py-1">
              <h2 data-slot="case-conflicts-group-title" class="text-[14px] font-medium text-v2-text-text-base">
                {组.名}
              </h2>
              <For each={组.行们}>
                {(条) => (
                  <article
                    data-slot="case-conflict-item"
                    data-conflict-id={条.id}
                    data-status={条.status}
                    data-confidence={条.confidence}
                    data-type={条.type}
                    class="flex flex-col gap-1 border-b border-v2-border-border-muted py-2 text-[13px]"
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <span data-slot="case-conflict-id" class="font-medium text-v2-text-text-base">
                        {条.id}
                      </span>
                      <span data-slot="case-conflict-type" class="text-v2-text-text-base">
                        {条.type}
                      </span>
                      <span data-slot="case-conflict-confidence" class="text-[12px] text-v2-text-text-muted">
                        {条.confidence}
                      </span>
                      <Show when={条.confidence === "建议复核"}>
                        <span
                          data-slot="case-conflict-flag-review"
                          class="rounded-[4px] bg-v2-background-bg-layer-01 px-1 text-[12px] text-[var(--v2-state-fg-warning)]"
                        >
                          建议复核
                        </span>
                      </Show>
                      <Show when={条.confidence === "重复" || 条.type === "重复"}>
                        <span
                          data-slot="case-conflict-flag-low-priority"
                          class="rounded-[4px] bg-v2-background-bg-layer-01 px-1 text-[12px] text-v2-text-text-muted"
                        >
                          低优先
                        </span>
                      </Show>
                    </div>

                    <div class="flex flex-col gap-0.5">
                      <div class="text-v2-text-text-muted">本次写的</div>
                      <div data-slot="case-conflict-new-ref" class="text-v2-text-text-base">
                        {`${条.new_side.path}#${条.new_side.location}`}
                      </div>
                      <blockquote data-slot="case-conflict-new-quote" class="text-v2-text-text-muted">
                        {条.new_side.quote}
                      </blockquote>
                    </div>

                    <div class="flex flex-col gap-0.5">
                      <div class="text-v2-text-text-muted">之前记的</div>
                      <div data-slot="case-conflict-old-ref" class="text-v2-text-text-base">
                        {`${条.old_side.path}#${条.old_side.location}`}
                      </div>
                      <blockquote data-slot="case-conflict-old-quote" class="text-v2-text-text-muted">
                        {条.old_side.quote}
                      </blockquote>
                    </div>

                    <div class="flex flex-col gap-0.5">
                      <div class="text-v2-text-text-muted">依据</div>
                      <div data-slot="case-conflict-evidence" class="text-v2-text-text-base">
                        {条.evidence.length > 0 ? 条.evidence.join("、") : "无依据"}
                      </div>
                    </div>

                    <div class="flex flex-col gap-0.5">
                      <div class="text-v2-text-text-muted">处理选项</div>
                      <div data-slot="case-conflict-options" role="group" class="flex flex-wrap gap-1">
                        <For each={选项们}>
                          {(选项) => (
                            <button
                              type="button"
                              data-slot="case-conflict-option"
                              data-choice={选项.key}
                              data-selected={选中了(条, 选项.key) ? "true" : "false"}
                              aria-pressed={选中了(条, 选项.key) ? "true" : "false"}
                              disabled={!可处理(条)}
                              onClick={() => 选(条, 选项.key)}
                              class="h-7 rounded-[4px] border border-v2-border-border-muted px-2 text-[12px] text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover disabled:cursor-default disabled:opacity-70"
                            >
                              {选项.label}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    <Show when={条.status === "已处理" ? 条.resolution : null}>
                      {(结果) => (
                        <div
                          data-slot="case-conflict-resolution"
                          class="flex flex-wrap items-center gap-2 text-[12px] text-v2-text-text-muted"
                        >
                          <span class="text-v2-text-text-base">处理结果</span>
                          <span data-slot="case-conflict-resolution-choice">{结果().choice}</span>
                          <span>{结果().date}</span>
                          <span>{结果().operator}</span>
                          <Show when={结果().note !== ""}>
                            <span>{结果().note}</span>
                          </Show>
                        </div>
                      )}
                    </Show>

                    {/* T016 在这里接入「去会话处理」的预填与跨会话一次性槽（选择状态见 选择们）。 */}
                    <button
                      type="button"
                      data-slot="case-conflict-go-session"
                      data-conflict-id={条.id}
                      class="h-7 self-start rounded-[4px] bg-v2-background-bg-layer-01 px-2 text-[13px] text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover"
                    >
                      去会话处理
                    </button>
                  </article>
                )}
              </For>
            </section>
          )}
        </For>
      </Show>
    </div>
  )
}
