/**
 * 028 · 浏览器写前确认卡（T012 / FR-010 / FR-011 / contracts §4）。
 *
 * 纯展示 + 回调：不读网络、不自己决定回复值；展示数据全部来自 `payload`
 * （即 `request.metadata.openhive_browser`）。按钮仅「拒绝」「确认提交」，
 * 无「总是允许」、无默认选中、不自动聚焦。
 */

import { For, Show, type JSX } from "solid-js"
import { Button } from "@opencode-ai/ui/button"
import { DockPrompt } from "@opencode-ai/session-ui/dock-prompt"
import { Icon } from "@opencode-ai/ui/icon"
import { BROWSER_WRITE_CONFIRM_COPY } from "./copy"
import type { BrowserWritePayload } from "./write-payload"

export interface BrowserWriteConfirmProps {
  readonly payload: BrowserWritePayload
  readonly responding: boolean
  readonly onConfirm: () => void
  readonly onReject: () => void
}

const 标签样式 = "text-12-regular text-text-muted"
const 值样式 = "text-12-regular text-text-base break-all"
const 表头样式 = "text-11-regular text-text-muted text-left font-normal"
const 单元格样式 = "text-12-regular text-text-base border-t border-[var(--v2-border-border-muted)] py-1 pr-3 align-top break-all"

const 展示值 = (value: string | null): string =>
  value === null || value === "" ? BROWSER_WRITE_CONFIRM_COPY.emptyValue : value

export function BrowserWriteConfirm(props: BrowserWriteConfirmProps): JSX.Element {
  const copy = BROWSER_WRITE_CONFIRM_COPY

  return (
    <DockPrompt
      kind="permission"
      header={
        <div data-slot="permission-row" data-variant="header">
          <span data-slot="permission-icon">
            <Icon name="warning" size="normal" />
          </span>
          <div data-slot="permission-header-title">{copy.title}</div>
        </div>
      }
      footer={
        <>
          <div />
          <div data-slot="permission-footer-actions">
            <Button
              variant="ghost"
              size="normal"
              data-slot="browser-write-confirm-reject"
              onClick={() => props.onReject()}
              disabled={props.responding}
            >
              {copy.actions.reject}
            </Button>
            <Button
              variant="secondary"
              size="normal"
              data-slot="browser-write-confirm-submit"
              onClick={() => props.onConfirm()}
              disabled={props.responding}
            >
              {copy.actions.confirm}
            </Button>
          </div>
        </>
      }
    >
      <section data-slot="browser-write-confirm" class="flex flex-col gap-3 pb-2 text-[12px] text-v2-text-text-base">
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <dl class="m-0 flex flex-col gap-1.5">
            <div class="flex gap-2">
              <dt class={`w-20 shrink-0 ${标签样式}`}>{copy.labels.system}</dt>
              <dd data-slot="browser-write-confirm-system" class={`m-0 min-w-0 ${值样式}`}>
                {props.payload.system}
              </dd>
            </div>
            <div class="flex gap-2">
              <dt class={`w-20 shrink-0 ${标签样式}`}>{copy.labels.object}</dt>
              <dd data-slot="browser-write-confirm-object" class={`m-0 min-w-0 ${值样式}`}>
                {props.payload.object}
              </dd>
            </div>
            <div class="flex gap-2">
              <dt class={`w-20 shrink-0 ${标签样式}`}>{copy.labels.operation}</dt>
              <dd data-slot="browser-write-confirm-operation" class={`m-0 min-w-0 ${值样式}`}>
                {copy.operations[props.payload.operation]}
              </dd>
            </div>
          </dl>
        </div>

        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div class="min-w-0 overflow-x-auto">
            <table data-slot="browser-write-confirm-diff" class="w-full border-collapse">
              <thead>
                <tr>
                  <For each={copy.diffHeaders}>
                    {(header) => (
                      <th data-slot="browser-write-confirm-diff-header" class={表头样式}>
                        {header}
                      </th>
                    )}
                  </For>
                </tr>
              </thead>
              <tbody>
                <Show
                  when={props.payload.changes.length > 0}
                  fallback={
                    <tr data-slot="browser-write-confirm-change-row">
                      <td
                        data-slot="browser-write-confirm-empty-changes"
                        colspan={copy.diffHeaders.length}
                        class={`${单元格样式} text-text-muted`}
                      >
                        {copy.emptyChanges}
                      </td>
                    </tr>
                  }
                >
                  <For each={props.payload.changes}>
                    {(change) => (
                      <tr data-slot="browser-write-confirm-change-row">
                        <td data-slot="browser-write-confirm-change-cell" class={单元格样式}>
                          {change.field}
                        </td>
                        <td data-slot="browser-write-confirm-change-cell" class={单元格样式}>
                          {展示值(change.before)}
                        </td>
                        <td data-slot="browser-write-confirm-change-cell" class={单元格样式}>
                          {展示值(change.after)}
                        </td>
                      </tr>
                    )}
                  </For>
                </Show>
              </tbody>
            </table>
          </div>
        </div>

        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div class="flex gap-2">
            <span class={`w-20 shrink-0 ${标签样式}`}>{copy.labels.basis}</span>
            <span data-slot="browser-write-confirm-basis" class={`min-w-0 ${值样式}`}>
              {props.payload.basis}
            </span>
          </div>
        </div>
      </section>
    </DockPrompt>
  )
}
