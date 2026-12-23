import { For, Show } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { Button } from "@opencode-ai/ui/button"
import { DockPrompt } from "@opencode-ai/session-ui/dock-prompt"
import { Icon } from "@opencode-ai/ui/icon"
import { useLanguage } from "@/context/language"
// 【保留的定制 · 同步上游时不要丢】028 T012（FR-010 / FR-011 / contracts §4）：浏览器写前确认卡分支。
import { BrowserWriteConfirm } from "@/browser-automation/browser-write-confirm"
import { readBrowserWriteMetadata } from "@/browser-automation/write-payload"

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()

  // 【保留的定制 · 同步上游时不要丢】028 T012：仅当 `metadata.openhive_browser` 形状合法时走
  // 浏览器写确认卡；非法/缺失返回 undefined ⇒ 下方原权限 dock 原样渲染（普通权限请求零回归）。
  // 形状校验见 `@/browser-automation/write-payload`（与 `auth/browser-automation.ts` 逐字段一致）。
  const browserWrite = () => readBrowserWriteMetadata(props.request.metadata)

  const toolDescription = () => {
    const key = `settings.permissions.tool.${props.request.permission}.description`
    const value = language.t(key as Parameters<typeof language.t>[0])
    if (value === key) return ""
    return value
  }

  return (
    <Show
      when={browserWrite()}
      keyed
      fallback={
        <DockPrompt
          kind="permission"
          header={
            <div data-slot="permission-row" data-variant="header">
              <span data-slot="permission-icon">
                <Icon name="warning" size="normal" />
              </span>
              <div data-slot="permission-header-title">{language.t("notification.permission.title")}</div>
            </div>
          }
          footer={
            <>
              <div />
              <div data-slot="permission-footer-actions">
                <Button variant="ghost" size="normal" onClick={() => props.onDecide("reject")} disabled={props.responding}>
                  {language.t("ui.permission.deny")}
                </Button>
                <Button
                  variant="secondary"
                  size="normal"
                  onClick={() => props.onDecide("always")}
                  disabled={props.responding}
                >
                  {language.t("ui.permission.allowAlways")}
                </Button>
                <Button variant="primary" size="normal" onClick={() => props.onDecide("once")} disabled={props.responding}>
                  {language.t("ui.permission.allowOnce")}
                </Button>
              </div>
            </>
          }
        >
          <Show when={toolDescription()}>
            <div data-slot="permission-row">
              <span data-slot="permission-spacer" aria-hidden="true" />
              <div data-slot="permission-hint">{toolDescription()}</div>
            </div>
          </Show>

          <Show when={props.request.patterns.length > 0}>
            <div data-slot="permission-row">
              <span data-slot="permission-spacer" aria-hidden="true" />
              <div data-slot="permission-patterns">
                <For each={props.request.patterns}>
                  {(pattern) => <code class="text-12-regular text-text-base break-all">{pattern}</code>}
                </For>
              </div>
            </div>
          </Show>
        </DockPrompt>
      }
    >
      {(payload) => (
        <BrowserWriteConfirm
          payload={payload}
          responding={props.responding}
          onConfirm={() => props.onDecide("once")}
          onReject={() => props.onDecide("reject")}
        />
      )}
    </Show>
  )
}
