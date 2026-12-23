/**
 * 027 · 右栏统一提醒横带（T010 / C-UI-3 / FR-037）。
 *
 * 单条 `shrink-0` 横向行：可选 `前置` 段（案件提醒）与记忆提议入口作为同一 flex 行的
 * 兄弟节点等宽并排，不再各自叠一条横带；容器统一画 `border-b`。
 */

import { Show, type JSX } from "solid-js"
import type { MemoryApi } from "./memory-api"
import { MemoryAlertEntryConnected } from "./memory-alert-entry-connected"

export interface MemoryAlertBandProps {
  /** 测试替身缝；生产由右栏槽位传真实 `memoryApi`。 */
  readonly api?: Pick<MemoryApi, "alerts">
  /** 点击任意状态行：进入「我的记忆 · 待确认」区（由调用方负责）。 */
  readonly onOpen?: () => void
  /** 同横带前置入口（案件提醒），由调用方嵌入。 */
  readonly 前置?: JSX.Element
  /** 【保留的定制 · 同步上游时不要丢】（028）横带最右端的紧凑连接状态入口（浏览器连接）。 */
  readonly 后置?: JSX.Element
}

export function MemoryAlertBand(props: MemoryAlertBandProps): JSX.Element {
  return (
    <div
      data-slot="memory-alert-band"
      class="flex min-w-0 shrink-0 items-center gap-2 border-b border-v2-border-border-muted px-3 py-1"
    >
      <Show when={props.前置}>{(前置) => 前置()}</Show>
      <MemoryAlertEntryConnected api={props.api} onOpen={props.onOpen} />
      <Show when={props.后置}>{(后置) => 后置()}</Show>
    </div>
  )
}
