import { Show, type JSX } from "solid-js"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import type { LoadFileContent } from "@/center/file-content"
import { useCenterTabs } from "@/center/tab-context"
import { currentProject } from "@/project/current-project"
import { CaseAlertEntry } from "./case-alert-entry"
import { 提醒路径, type CaseAlertsApi } from "./case-alerts-api"
import { ConflictEntry, 冲突段已启用 } from "./conflict-entry"
import { 冲突路径 } from "./conflict-file"

export interface CaseAlertEntryConnectedProps {
  /** 当前项目的启用状态；缺失或 `skills()` 未加载 ⇒ 冲突段 fail-closed（026 FR-045）。 */
  readonly enablement?: Pick<ProjectEnablement, "skills">
  /** 项目文件读取能力（测试可注入；生产默认走 `LOAD_PROJECT_FILE`）。 */
  readonly 读文件?: LoadFileContent
  /** 提醒 API（测试替身缝；生产默认由 `CaseAlertEntry` 建）。 */
  readonly api?: CaseAlertsApi
}

/**
 * 生产接线：右栏在 `CenterTabsProvider` 之内（`layout-new.tsx` 的 `right` 访问器），
 * 故能开中栏 tab。
 *
 * 026：同一横带左右组合「新提醒 N 条」与「冲突提示 N」——两个兄弟可点元素，各自取数、
 * 计数、错误态与点击互不影响；冲突段仅在技能门控为真时渲染（`conflict-ui.md` §3.1）。
 */
export function CaseAlertEntryConnected(props: CaseAlertEntryConnectedProps = {}): JSX.Element {
  const center = useCenterTabs()
  const 项目 = () => currentProject()?.id

  const 开中栏 = (标题: string, 路径: string) => {
    const 当前 = 项目()
    if (!当前) return
    center.open({ module: center.module() ?? "project", title: 标题, path: 路径 }, center.activePane())
  }

  return (
    <div
      data-slot="case-alert-band"
      class="flex min-w-0 shrink-0 items-center gap-2 border-b border-v2-border-border-muted px-3 py-1"
    >
      <CaseAlertEntry
        并列
        projectId={项目}
        api={props.api}
        onOpen={() => {
          const 当前 = 项目()
          if (!当前) return
          开中栏("提醒", 提醒路径(当前))
        }}
      />
      <Show when={冲突段已启用(props.enablement)}>
        <ConflictEntry
          projectId={项目}
          enabled={() => 冲突段已启用(props.enablement)}
          读文件={props.读文件}
          onOpen={() => {
            const 当前 = 项目()
            if (!当前) return
            开中栏("冲突", 冲突路径(当前))
          }}
        />
      </Show>
    </div>
  )
}
