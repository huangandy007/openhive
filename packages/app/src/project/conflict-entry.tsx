import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import type { LoadFileContent } from "@/center/file-content"
import { 冲突计数, 读取并解析冲突文件, 订阅冲突重读 } from "./conflict-file"
import { LOAD_PROJECT_FILE } from "./openhive-file-loader"

/** 横带紧凑文案与悬停详情卡（`contracts/conflict-ui.md` §3）；同一前提只在这里写一次（`#002-06`）。 */
const 冲突文案 = {
  count: (count: number) => `冲突提示：${count}`,
  failed: "冲突提示：失败",
  detailTitle: "冲突提示",
  detailPending: (count: number) => `待处理冲突 ${count} 条（仅统计须处理）`,
  detailNone: "暂无待处理冲突",
  detailFailed: "冲突记录读取失败：文件缺失或损坏",
  detailPendingHint: "点击打开冲突清单",
  detailNoneHint: "点击打开冲突清单查看",
  detailFailedHint: "点击打开冲突清单查看",
} as const

function 冲突详情卡(props: { readonly 状态: string; readonly 提示: string }): JSX.Element {
  return (
    <div data-slot="conflict-detail" class="flex w-[220px] flex-col gap-1 text-[12px]">
      <div class="font-semibold text-v2-text-text-base">{冲突文案.detailTitle}</div>
      <div class="text-v2-text-text-base">{props.状态}</div>
      <div class="text-v2-text-text-muted">{props.提示}</div>
    </div>
  )
}

/**
 * 右栏横带的「冲突提示：N」段（026-Knowledge-Conflict，`contracts/conflict-ui.md` §2–§3）。
 *
 * 门控 fail-closed：`enablement` 缺失、`skills()` 未加载（`undefined`）或未含两个技能名时
 * 不渲染、不发读取。`.conflicts.json` 单独读取；缺失/损坏/读失败横带显示紧凑的「冲突提示：失败」
 * （详情卡解释读取失败）；合法但计数 0 显示「冲突提示：0」（2026-12-30 用户要求与案件提醒一致，
 * 仍可点击打开冲突清单，不与读取失败混成一件事）。
 */

/** 启用冲突提示的技能名（与 SKILL.md frontmatter 一致，与固定技能 `专案内勤` 同源）。 */
export const 冲突启用技能名 = ["专案内勤", "个人业务知识库"] as const

export function 冲突段已启用(状态: Pick<ProjectEnablement, "skills"> | undefined): boolean {
  if (状态 === undefined) return false
  const 技能 = 状态.skills()
  if (技能 === undefined) return false
  return 技能.some((条) => (冲突启用技能名 as readonly string[]).includes(条.name))
}

export interface ConflictEntryProps {
  readonly projectId: () => string | undefined
  readonly enabled: () => boolean
  readonly 读文件?: LoadFileContent
  readonly onOpen: () => void
}

type 冲突段态 =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ok"; readonly count: number }

export function ConflictEntry(props: ConflictEntryProps): JSX.Element {
  const [态, 设态] = createSignal<冲突段态>({ kind: "loading" })
  const [聚焦, 设聚焦] = createSignal(false)
  const [重读代, 设重读代] = createSignal(0)
  let 版本 = 0
  // 变化信号 / 窗口 focus / 可见性兜底触发重读；退订必须挂 `onCleanup`（`#005-03`）。
  const 退订重读 = 订阅冲突重读(() => 设重读代((代) => 代 + 1))
  onCleanup(退订重读)

  createEffect(() => {
    const 项目 = props.projectId()
    const 已启用 = props.enabled()
    const 读文件 = props.读文件 ?? LOAD_PROJECT_FILE
    void 重读代()
    设态({ kind: "loading" })
    if (!已启用 || 项目 === undefined) return

    let 作废 = false
    const 本次 = ++版本
    // 清理必须挂 `onCleanup`：`createEffect` 不执行返回值（`LEARNINGS #005-03`）。
    // 换项目 / 门控变化 / 重读 / 卸载后，迟到的旧回包不得覆盖当前状态（`#010-05`）。
    onCleanup(() => {
      作废 = true
    })

    void 读取并解析冲突文件(项目, 读文件).then((结果) => {
      if (作废 || 本次 !== 版本) return
      if (!结果.ok) {
        设态({ kind: "error" })
        return
      }
      设态({ kind: "ok", count: 冲突计数(结果.records) })
    })
  })

  const 是错误 = () => 态().kind === "error"
  const 数目 = () => {
    const 当前 = 态()
    return 当前.kind === "ok" ? 当前.count : 0
  }

  return (
    <Show when={props.enabled() && props.projectId() !== undefined}>
      {/* 错误态与数字态互斥：读取失败不能静默成 0 条；仍可点击进入冲突区查看。 */}
      <Show when={是错误()}>
        <TooltipV2
          class="flex min-w-0 flex-1 basis-0"
          placement="bottom"
          gutter={4}
          forceOpen={聚焦()}
          value={
            <冲突详情卡 状态={冲突文案.detailFailed} 提示={冲突文案.detailFailedHint} />
          }
        >
          <button
            type="button"
            data-slot="case-conflict-error"
            class="flex min-w-0 flex-1 basis-0 cursor-pointer items-center justify-center overflow-hidden whitespace-nowrap text-center text-[12px] text-v2-state-fg-danger hover:bg-v2-overlay-simple-overlay-hover"
            onFocusIn={() => 设聚焦(true)}
            onFocusOut={() => 设聚焦(false)}
            onClick={() => props.onOpen()}
          >
            {冲突文案.failed}
          </button>
        </TooltipV2>
      </Show>
      <Show when={态().kind === "ok"}>
        <TooltipV2
          class="flex min-w-0 flex-1 basis-0"
          placement="bottom"
          gutter={4}
          forceOpen={聚焦()}
          value={
            <冲突详情卡
              状态={数目() > 0 ? 冲突文案.detailPending(数目()) : 冲突文案.detailNone}
              提示={数目() > 0 ? 冲突文案.detailPendingHint : 冲突文案.detailNoneHint}
            />
          }
        >
          <button
            type="button"
            data-slot="case-conflict-entry"
            data-conflict-count={数目()}
            class="flex min-w-0 flex-1 basis-0 cursor-pointer items-center justify-center gap-1 overflow-hidden whitespace-nowrap text-center text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
            onFocusIn={() => 设聚焦(true)}
            onFocusOut={() => 设聚焦(false)}
            onClick={() => props.onOpen()}
          >
            {冲突文案.count(数目())}
          </button>
        </TooltipV2>
      </Show>
    </Show>
  )
}
