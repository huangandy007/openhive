/**
 * 027 · 右栏「记忆提议」提醒横带（T010 / C-UI-3 / FR-037）。
 *
 * 与 026 案件提醒带同构的独立 `shrink-0` 横向行：不放进会话面板的纵向 flex 根里
 * 当兄弟节点（否则会被拉高），而是自带横带容器 `px-3 py-1 border-b`。
 */

import type { JSX } from "solid-js"
import type { MemoryApi } from "./memory-api"
import { MemoryAlertEntryConnected } from "./memory-alert-entry-connected"

export interface MemoryAlertBandProps {
  /** 测试替身缝；生产由右栏槽位传真实 `memoryApi`。 */
  readonly api?: Pick<MemoryApi, "alerts">
  /** 点击「有提议」行：进入「我的记忆 · 待确认」区（由调用方负责）。 */
  readonly onOpen?: () => void
}

export function MemoryAlertBand(props: MemoryAlertBandProps): JSX.Element {
  return (
    <div
      data-slot="memory-alert-band"
      class="flex min-w-0 shrink-0 items-center gap-2 border-b border-v2-border-border-muted px-3 py-1"
    >
      <MemoryAlertEntryConnected api={props.api} onOpen={props.onOpen} />
    </div>
  )
}
