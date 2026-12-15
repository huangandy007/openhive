import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import {
  发送到会话,
  发送失败提示,
  登记待预填,
  type 发送结果,
  type 写入方式,
} from "@/ai-session/send-to-session"
import { routeSessionID } from "@/ai-session/route-session"
import { 会话路径 } from "@/ai-session/session-actions"
import { 发到会话 } from "@/center/ask-ai"
import type { LoadFileContent } from "@/center/file-content"
import {
  读取并解析冲突文件,
  订阅冲突重读,
  type 冲突选择,
  type 冲突记录,
  type 冲突状态,
  type 冲突置信度,
} from "@/project/conflict-file"
import { LOAD_PROJECT_FILE } from "@/project/openhive-file-loader"
import { requireServerKey, sessionHref } from "@/utils/session-route"
import { showToast } from "@/utils/toast"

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
  /** 「去会话处理」出口（测试可注入；省略 = 默认同会话预填）。 */
  readonly 去会话?: (文本: string, sessionId?: string | null) => void
}

/**
 * 「去会话处理」的生产出口依赖（026 T016 修复轮 1）。
 *
 * 工厂住在叶组件这一层，但**不碰 Router**：能读 Router 的那一层（`pages/layout-new.tsx`）
 * 把 `取当前路径` / `导航` 算好传进来（与 `WorkspaceEntry` 的同名注入纪律一致）。
 */
export interface 去会话依赖 {
  readonly 取当前路径: () => string
  readonly 导航: (路径: string) => void
  readonly 发送?: (文本: string, 方式: 写入方式) => 发送结果
  readonly 登记?: (文本: string, 目标会话: string, 取当前路径: () => string) => void
  readonly 提示?: (信息: string) => void
}

const 目标不可达提示 = "找不到目标会话，无法跳转"
const 跳转失败提示 = "打开目标会话失败，请重试"

/**
 * 构造生产用的 `去会话` 出口：
 * - 同会话 / 未指定目标 ⇒ 以「替换」写进当前输入框；失败经 `提示` 暴露，绝不丢 `ok:false`；
 * - 目标不同 ⇒ 从当前路径推导目标会话地址；推不出就 fail-closed 提示，**绝不回落当前会话**；
 * - 只有 `导航` 成功后才 `登记` 一次性预填槽（导航抛错不得留下槽）。
 */
export function 创建去会话(依赖: 去会话依赖): (文本: string, sessionId?: string | null) => void {
  const 发送 = 依赖.发送 ?? 发送到会话
  const 登记 =
    依赖.登记 ??
    ((文本: string, 目标会话: string, 取当前路径: () => string) =>
      登记待预填(文本, 目标会话, 取当前路径, true))
  const 提示 = 依赖.提示 ?? showToast

  return (文本, sessionId) => {
    const 指定 = sessionId?.trim() || undefined
    const 当前路径 = 依赖.取当前路径()
    const 当前会话 = routeSessionID(当前路径)
    const 目标会话 = 指定 ?? 当前会话

    if (目标会话 === undefined || 目标会话 === 当前会话) {
      const 结果 = 发送(文本, "替换")
      if (!结果.ok) 提示(发送失败提示(结果.原因))
      return
    }

    const 目标路径 = 目标会话地址(当前路径, 目标会话)
    if (目标路径 === undefined) {
      提示(目标不可达提示)
      return
    }
    try {
      依赖.导航(目标路径)
    } catch {
      提示(跳转失败提示)
      return
    }
    登记(文本, 目标会话, 依赖.取当前路径)
  }
}

/** 四个固定处理选项（文案逐字来自 `conflict-definition.json` `storage.choices`）。 */
const 选项们: readonly { readonly key: 冲突选择; readonly label: string }[] = [
  { key: "以新为准", label: "① 以新为准" },
  { key: "以旧为准", label: "② 以旧为准" },
  { key: "暂存待核实", label: "③ 暂存待核实" },
  { key: "非冲突", label: "④ 非冲突（记误报）" },
]

/** 未选中的固定提示句（`conflict-definition.json` `ui.go_session_prefill_prompt`）。 */
const 未选提示句 = (id: string): string =>
  `冲突 ${id}：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）`

/** 选项 key → 固定 label（含标记；用于 `go_session_prefill_selected` 的 `{choice_label}`）。 */
const 选项文案 = (选择: 冲突选择): string =>
  选项们.find((项) => 项.key === 选择)?.label ?? 选择

/** 从当前路径推目标会话地址：会话路由内用 `会话路径`，否则用 `/server/<key>` 走 `sessionHref`。 */
function 目标会话地址(当前路径: string, 目标会话: string): string | undefined {
  const 同服务器 = 会话路径(当前路径, 目标会话)
  if (同服务器 !== undefined) return 同服务器
  const 段 = 当前路径.split("/")
  if (段[1] !== "server" || !段[2]) return undefined
  try {
    return sessionHref(requireServerKey(段[2]), 目标会话)
  } catch {
    return undefined
  }
}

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
  const [重读代, 设重读代] = createSignal(0)
  /** 版本号：换项目 / 重读时递增，晚到的旧回包不得覆盖当前结果。 */
  let 版本 = 0
  // 变化信号 / 窗口 focus / 可见性兜底触发重读；退订必须挂 `onCleanup`（`#005-03`）。
  const 退订重读 = 订阅冲突重读(() => 设重读代((代) => 代 + 1))
  onCleanup(退订重读)

  createEffect(() => {
    const projectId = props.projectId
    const 读文件 = props.读文件 ?? LOAD_PROJECT_FILE
    void 重读代()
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

  const 预填文本 = (条: 冲突记录): string => {
    const 选择 = 条.status === "已处理" ? 条.resolution?.choice : 选择们().get(条.id)
    if (选择 === undefined) return 未选提示句(条.id)
    return `冲突 ${条.id}：我选 ${选项文案(选择)}`
  }

  const 去会话处理 = (条: 冲突记录): void => {
    const 文本 = 预填文本(条)
    if (props.去会话) {
      props.去会话(文本, 条.operation.session_id?.trim() || null)
      return
    }
    // 裸挂 / 测试未注入出口时退回默认通道：只替换当前输入框草稿，绝不自动发送。
    发到会话(文本, "替换")
  }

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
                          class="rounded-[4px] bg-v2-background-bg-layer-01 px-1 text-[12px] text-v2-state-fg-warning"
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

                    {/* T016：「去会话处理」预填与跨会话一次性槽（选择状态见 选择们）。 */}
                    <button
                      type="button"
                      data-slot="case-conflict-go-session"
                      data-conflict-id={条.id}
                      onClick={() => 去会话处理(条)}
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
