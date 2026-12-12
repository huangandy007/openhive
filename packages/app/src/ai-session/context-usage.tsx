import { ProgressCircle } from "@opencode-ai/ui/progress-circle"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useData } from "@opencode-ai/session-ui/context"
import { createMemo, Show, type JSX } from "solid-js"
import { contextUsage, type ContextLimit } from "./context-usage-model"

/**
 * 右栏底栏那颗**上下文用量环**（2026-12-12 用户裁定 A＋D）。
 *
 * 用户实话说：「只顾着与 AI 沟通，往往忘记了上下文的使用情况」。模型钮旁边常驻一颗小环，
 * 悬停看数；≥80% 变琥珀、≥90% 变红，气泡里给一句「接近上限」的提醒——**不靠用户去翻**。
 *
 * ## 接线（为什么模型走**访问器**）
 *
 * - 已用 token：`useData()`——右栏自己挂的 `DataProvider` 就在 `SessionPanel` 里，
 *   `store.message[data.sessionID]` 取本场消息。换会话时 `SessionPanel` **不重挂**
 *   （外层 `<Show>` 非 keyed），所以这里读的必须是 `data.sessionID` 这个活口，
 *   不能把 sessionID 先取成值冻住。
 * - 窗口：`props.模型()`——`模型控件` 这个 element 由 `ai-session-slot.tsx` 建一次，
 *   模型切换时 element 不会重建；传访问器才能跟着 `local.model.current()` 变。
 *   **不在本文件调 `useLocal()`**：那是渲染期的判断，传进来能让本文件在没有
 *   `LocalProvider` 的组件测试里也挂得起来（`#002-02` 缺口口径的减负）。
 * - 口径（分母 = 自动压缩阈值、等级边界）全在 `context-usage-model.ts`，
 *   本文件只负责画——`#002-06`：同一个判断不两处各写一份。
 *
 * ## 文案为什么硬编码中文
 *
 * i18n parity 测试要求 `en.ts` 的每个 key 同步进 68 个 locale 文件（`i18n/parity.test.ts`），
 * 对「最小化与上游合并冲突」这条第一号约束太重。右栏既有做法就是硬编码
 * （`session-list.tsx` 的「新建会话」/「确认删除？」、`skill-drawer.tsx` 的「关闭更多 skill」）。
 * 要全语言化，另开一次独立的翻译提交，不混进本改动。
 */
export function 右栏上下文用量(props: { 模型: () => { limit: ContextLimit } | undefined }): JSX.Element {
  const data = useData()

  const 用量 = createMemo(() => {
    const sessionID = data.sessionID
    if (!sessionID) return undefined
    return contextUsage(data.store.message[sessionID] ?? [], props.模型())
  })

  return (
    <Show when={用量()}>
      {(值) => (
        <TooltipV2
          placement="top"
          gutter={4}
          value={
            <div class="flex w-[180px] flex-col gap-1.5 text-[12px]">
              <行 名="使用率" 值={`${值().percent}%`} />
              <行 名="Token" 值={`${值().total.toLocaleString()} / ${值().usable.toLocaleString()}`} />
              <Show when={值().level !== "normal"}>
                <p data-slot="context-usage-warning" class="text-[11px] leading-4 text-v2-state-fg-warning">
                  接近上限，建议另起新会话；继续对话时会自动压缩较早内容。
                </p>
              </Show>
              <p data-slot="context-usage-note" class="text-[11px] leading-4 text-v2-text-text-muted">
                {值().total > 0 ? "按上一轮完整回复统计" : "还没有回复"}
              </p>
            </div>
          }
        >
          {/* 非交互元素：没有点击行为，用 `span` 而不是一颗空 `button`。
              `tabindex` 只为键盘用户也能看到气泡。 */}
          <span
            data-slot="context-usage"
            data-level={值().level}
            data-percent={值().percent}
            role="img"
            tabindex="0"
            aria-label={`上下文用量 ${值().percent}%`}
            class="flex size-7 shrink-0 cursor-default items-center justify-center rounded-md hover:bg-v2-overlay-simple-overlay-hover"
          >
            <ProgressCircle
              size={14}
              strokeWidth={2}
              percentage={Math.min(100, 值().percent)}
              style={{
                "--progress-circle-background": "var(--v2-background-bg-layer-04)",
                "--progress-circle-progress":
                  值().level === "danger"
                    ? "var(--v2-state-fg-danger)"
                    : 值().level === "warning"
                      ? "var(--v2-state-fg-warning)"
                      : "var(--v2-icon-icon-base)",
              }}
            />
          </span>
        </TooltipV2>
      )}
    </Show>
  )
}

function 行(props: { 名: string; 值: string }) {
  return (
    <div class="flex min-w-0 items-center gap-4">
      <span class="shrink-0 text-v2-text-text-muted">{props.名}</span>
      <span class="ml-auto min-w-0 truncate text-right text-v2-text-text-base">{props.值}</span>
    </div>
  )
}
