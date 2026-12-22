import { createEffect, createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import type { 结果 } from "./entity-api"
import { createCaseAlertsApi, type CaseAlertsApi, type 提醒行 } from "./case-alerts-api"

/** 横带并列态紧凑文案与悬停详情卡（FR-024）；同一前提只在这里写一次（`#002-06`）。 */
const 提醒文案 = {
  pending: (count: number) => `案件提醒：${count}`,
  none: "案件提醒：0",
  failed: "案件提醒：失败",
  defaultPending: (count: number) => `新提醒 ${count} 条`,
  defaultNone: "没有新提醒",
  defaultFailed: "读取失败",
  detailTitle: "案件提醒",
  detailPending: (count: number) => `未读新提醒 ${count} 条`,
  detailNone: "暂无新提醒",
  detailFailed: "提醒读取失败，暂时无法获取新提醒",
  detailPendingHint: "点击打开提醒列表",
  detailNoneHint: "点击打开提醒列表查看历史",
  detailFailedHint: "点击打开提醒列表查看",
} as const

function 提醒详情卡(props: { readonly 状态: string; readonly 提示: string }): JSX.Element {
  return (
    <div data-slot="case-alert-detail" class="flex w-[220px] flex-col gap-1 text-[12px]">
      <div class="font-semibold text-v2-text-text-base">{提醒文案.detailTitle}</div>
      <div class="text-v2-text-text-base">{props.状态}</div>
      <div class="text-v2-text-text-muted">{props.提示}</div>
    </div>
  )
}

export interface CaseAlertEntryProps {
  readonly projectId: () => string | undefined
  readonly api?: CaseAlertsApi
  readonly onOpen: () => void
  /**
   * 与「冲突提示」同处一条横带时置为 `true`：去掉自身边框与内边距，由共用横带容器统一画
   * `border-b`，两段 `min-w-0 flex-1` 并排截断。默认 `false` 时输出保持原样（026 FR-024）。
   */
  readonly 并列?: boolean
}

/**
 * 本项目在**当前会话**里是否已经比对过。计划第 38 行要求「入口打开时先调一次 scan」——
 * 不比对就说「没有新提醒」，是在断言一件没比对过的事（`LEARNINGS #002-02`）。
 *
 * 取舍：右栏入口会随 tab / 会话反复挂载，每次扫全项目会把打开右栏变成一次重活。故同一项目
 * 在同一模块生命周期内只扫一次；切到别的项目时该项目自己还没扫过，自然再允许一次。
 * 比对失败**不算**「比对过」——失败下次挂载还可以重试。
 */
const 已比对项目 = new Set<string>()
/** 同一项目的并发挂载共享同一次比对（dev 的双重挂载不该扫两遍）。 */
const 比对中 = new Map<string, Promise<结果<readonly 提醒行[]>>>()

/**
 * 右栏会话顶部的「新提醒 N 条」（design §7.3）。
 *
 * **打开时先比对**（`POST /alerts/refresh`，写口）：用它自己的回包渲染。比对失败就进错误态，
 * **不退回 `list`**——`list` 里的旧结果会把「刚比对过」冒充出来。
 * 同一项目第二次挂载才改读 `list`（见 `已比对项目` 的取舍）。
 *
 * 默认客户端只在第一次用到时建（模块级常量会让测试替身与生产实例混住，同 `#002-02` 取向）。
 * 默认（非并列）文案保留「新提醒 N 条 / 没有新提醒 / 读取失败」；并列态切换为紧凑文案并带悬停详情卡。
 */
export function CaseAlertEntry(props: CaseAlertEntryProps): JSX.Element {
  // ⚠️ `let` 必须写在 `api()` 之前：`let` 虽提升，但 TDZ 里第一次调用就是 `ReferenceError`。
  let 默认api: CaseAlertsApi | undefined
  const api = () => props.api ?? (默认api ??= createCaseAlertsApi())
  const [提醒, set提醒] = createSignal<readonly 提醒行[]>([])
  const [错误, set错误] = createSignal(false)
  // Kobalte Tooltip 的 Trigger 是外层 div，内部 button 聚焦不会冒泡给它；用 focusin/focusout + forceOpen 补键盘聚焦。
  const [聚焦, 设聚焦] = createSignal(false)

  createEffect(() => {
    const 项目 = props.projectId()
    const 客户端 = api()
    set提醒([])
    set错误(false)
    if (项目 === undefined) return
    let 作废 = false
    // ⚠️ 清理必须挂 `onCleanup`：`createEffect` **不执行**返回值（`LEARNINGS #005-03`）。
    // 写成 `return () => { 作废 = true }` 时，迟到的旧项目回包会盖掉新项目的那一份。
    onCleanup(() => {
      作废 = true
    })

    /** 首次打开本项目 ⇒ 先比对；已经比对过 ⇒ 只读清单。 */
    const 取 = (): Promise<结果<readonly 提醒行[]>> => {
      if (已比对项目.has(项目)) return 客户端.list(项目)
      const 在飞 = 比对中.get(项目)
      if (在飞 !== undefined) return 在飞
      const 这次 = 客户端.refresh(项目).then((回) => {
        if (回.kind === "ok") 已比对项目.add(项目)
        return 回.kind === "ok" ? { kind: "ok" as const, value: 回.value.提醒 } : 回
      })
      比对中.set(项目, 这次)
      // 无论成败都撤掉「在飞」：失败不算比对过，下次挂载可以重试。
      // 用 then 的两个回调而不是 `finally`——`void p.finally()` 会派生一个未接住的 rejected promise。
      void 这次.then(
        () => 比对中.delete(项目),
        () => 比对中.delete(项目),
      )
      return 这次
    }

    void 取()
      .then((结果) => {
        if (作废) return
        if (结果.kind === "error") {
          set错误(true)
          return
        }
        set提醒(结果.value)
      })
      // 注入的 api 若**抛**（不是回 `{kind:"error"}`），不接住就会留下 unhandled rejection，
      // 界面也停在初始态（这里表现为「没有新提醒」，同样是在断言一件没读到的事）。
      .catch(() => {
        if (作废) return
        set错误(true)
      })
  })

  const 未读数 = createMemo(() => 提醒().filter((条) => 条.read_at === null).length)
  const 详情 = () =>
    错误() ? (
      <提醒详情卡 状态={提醒文案.detailFailed} 提示={提醒文案.detailFailedHint} />
    ) : 未读数() > 0 ? (
      <提醒详情卡 状态={提醒文案.detailPending(未读数())} 提示={提醒文案.detailPendingHint} />
    ) : (
      <提醒详情卡 状态={提醒文案.detailNone} 提示={提醒文案.detailNoneHint} />
    )

  const 按钮 = () => (
    <button
      type="button"
      data-slot="case-alert-entry"
      data-unread={未读数()}
      class={
        props.并列
          ? "flex min-w-0 flex-1 basis-0 cursor-pointer items-center justify-center gap-1 overflow-hidden whitespace-nowrap text-center text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
          : "flex w-full shrink-0 cursor-pointer items-center gap-1 border-b border-v2-border-border-muted px-3 py-1 text-start text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
      }
      onClick={() => props.onOpen()}
      onFocusIn={() => 设聚焦(true)}
      onFocusOut={() => 设聚焦(false)}
    >
      {/* 错误态与「没有新提醒」互斥：取数失败时清空的列表不代表「确实没有」。 */}
      <Show
        when={错误()}
        fallback={
          <Show
            when={未读数() > 0}
            fallback={<span>{props.并列 ? 提醒文案.none : 提醒文案.defaultNone}</span>}
          >
            <span data-slot="case-alert-count" class="font-semibold text-v2-text-text-base">
              {props.并列 ? 提醒文案.pending(未读数()) : 提醒文案.defaultPending(未读数())}
            </span>
          </Show>
        }
      >
        <span data-slot="case-alert-error" class="text-v2-state-fg-danger">
          {props.并列 ? 提醒文案.failed : 提醒文案.defaultFailed}
        </span>
      </Show>
    </button>
  )

  return (
    <Show
      when={props.projectId() !== undefined}
      fallback={
        <span
          data-slot="case-alert-entry"
          class={
            props.并列
              ? "flex min-w-0 flex-1 basis-0 items-center justify-center overflow-hidden whitespace-nowrap text-center text-[12px] text-v2-text-text-muted"
              : "px-3 py-1 text-[12px] text-v2-text-text-muted"
          }
        >
          未选择项目
        </span>
      }
    >
      <Show when={props.并列} fallback={按钮()}>
        <TooltipV2
          class="flex min-w-0 flex-1 basis-0"
          placement="bottom"
          gutter={4}
          forceOpen={聚焦()}
          value={详情()}
        >
          {按钮()}
        </TooltipV2>
      </Show>
    </Show>
  )
}
