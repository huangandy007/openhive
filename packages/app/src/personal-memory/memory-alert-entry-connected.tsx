/**
 * 027 · 右栏提醒入口生产接线（T010 / C-UI-3 / FR-037）。
 *
 * 通过 `memory-api.ts` 的 `alerts()` 读取待确认数量；任何失败、异常或非法形状都落成
 * 「读取失败」（fail-closed），绝不以 0 /「没有新提醒」冒充成功。
 * 默认客户端只在首次用到时创建；卸载后迟到的回包被作废（`LEARNINGS #005-03`）。
 */

import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { createMemoryApi, type MemoryApi } from "./memory-api"
import { MemoryAlertEntry, type MemoryAlertEntryState } from "./memory-alert-entry"

export interface MemoryAlertEntryConnectedProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: Pick<MemoryApi, "alerts">
  /** 点击「有提议」行：进入「我的记忆 · 待确认」区（由调用方负责）。 */
  readonly onOpen?: () => void
}

const [记忆提醒刷新代, set记忆提醒刷新代] = createSignal(0)

/** 确认/拒绝/处理冲突等动作成功后调用，通知所有已挂载提醒入口重新读取计数。 */
export function refreshMemoryAlerts(): void {
  set记忆提醒刷新代((代) => 代 + 1)
}

const 读待确认数 = (value: unknown): number | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const 计数 = (value as { pendingCount?: unknown }).pendingCount
  if (typeof 计数 !== "number" || !Number.isInteger(计数) || 计数 < 0) return null
  return 计数
}

export function MemoryAlertEntryConnected(props: MemoryAlertEntryConnectedProps = {}): JSX.Element {
  let 默认api: Pick<MemoryApi, "alerts"> | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())

  const [结果, set结果] = createSignal<MemoryAlertEntryState | undefined>(undefined)

  createEffect(() => {
    void 记忆提醒刷新代()
    const 客户端 = api()
    let 作废 = false
    onCleanup(() => {
      作废 = true
    })
    set结果(undefined)

    void 客户端.alerts().then(
      (回包) => {
        if (作废) return
        if (回包.kind !== "ok") {
          set结果({ kind: "failed" })
          return
        }
        const 数量 = 读待确认数(回包.value)
        if (数量 === null) {
          set结果({ kind: "failed" })
          return
        }
        set结果({ kind: "ok", pendingCount: 数量 })
      },
      () => {
        if (作废) return
        set结果({ kind: "failed" })
      },
    )
  })

  return (
    <Show when={结果()}>
      {(当前) => <MemoryAlertEntry state={当前()} onOpen={props.onOpen} />}
    </Show>
  )
}
