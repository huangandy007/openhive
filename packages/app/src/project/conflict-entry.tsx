import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import type { LoadFileContent } from "@/center/file-content"
import { 冲突计数, 读取并解析冲突文件, 订阅冲突重读 } from "./conflict-file"
import { LOAD_PROJECT_FILE } from "./openhive-file-loader"

/**
 * 右栏横带的「冲突提示 N」段（026-Knowledge-Conflict，`contracts/conflict-ui.md` §2–§3）。
 *
 * 门控 fail-closed：`enablement` 缺失、`skills()` 未加载（`undefined`）或未含两个技能名时
 * 不渲染、不发读取。`.conflicts.json` 单独读取；缺失/损坏/读失败显示「读取失败」，合法
 * 但计数 0 不渲染（不能与失败混成一件事）。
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
      {/* 错误态与数字态互斥：读取失败不能静默成 0 条，也不可点击。 */}
      <Show when={是错误()}>
        <span
          data-slot="case-conflict-error"
          class="flex min-w-0 flex-1 items-center overflow-hidden whitespace-nowrap text-[12px] text-v2-state-fg-danger"
        >
          读取失败
        </span>
      </Show>
      <Show when={数目() > 0}>
        <button
          type="button"
          data-slot="case-conflict-entry"
          data-conflict-count={数目()}
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-1 overflow-hidden whitespace-nowrap text-start text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"
          onClick={() => props.onOpen()}
        >
          冲突提示 {数目()}
        </button>
      </Show>
    </Show>
  )
}
