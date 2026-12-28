/**
 * 管理员全局专有名词表设置页（032 T012 / 契约 glossary-ui.md §1.3、§3、§4 / FR-006、FR-008）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 职责边界
 *
 * - 挂在 `settings-v2` 的 `TabsV2` 里（页签可见性由 `dialog-settings-v2.tsx` 按
 *   `useAuthSession()?.identity?.isAdmin` 收敛）；本组件只负责页内容。
 * - 打开即调 `api.global()`；加载中禁用编辑/保存；成功后渲染全局词、计数/上限与保存按钮。
 * - 仅快照 `canManageGlobal === true` 时可编辑保存；`canManageGlobal === false` 或接口 403
 *   时文本域只读、保存禁用并显示只读提示。前端禁用不作为授权，`PUT /global` 仍由服务端 403 兜底。
 * - 保存只做「换行 / 中英文逗号 / 顿号切分 → trim → 丢弃空项」，**不在前端复制**长度 / 字符 /
 *   数量规则（服务端权威）；保存失败保留输入并显示通用错误，不泄露服务端内部细节或词条原文。
 * - 不写 localStorage / IndexedDB；不请求 STT/WS；不新建页面/路由（留在现有设置对话框）。
 */

import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"
import { createGlossaryApi, type GlobalGlossarySnapshot, type GlossaryApi } from "@/voice/glossary-api"

export interface SettingsGlossaryV2Props {
  /** 注入客户端（测试替身）；省略时用真实 `createGlossaryApi()`。 */
  api?: GlossaryApi
}

type 状态 = "loading" | "ready" | "failed" | "readonly"
type 错误键 = "settings.glossary.loadFailed" | "settings.glossary.saveFailed"

/** 批量粘贴切分：换行 / 中英文逗号 / 顿号；逐项 trim，丢弃空项（不在此处校验或去重，服务端权威）。 */
export function 解析词条(文本: string): string[] {
  return 文本
    .split(/[,\n\r，、]+/)
    .map((词) => 词.trim())
    .filter((词) => 词.length > 0)
}

export function SettingsGlossaryV2(props: SettingsGlossaryV2Props): JSX.Element {
  const 语言 = useLanguage()
  const 接口 = props.api ?? createGlossaryApi()

  const [状态, 设状态] = createSignal<状态>("loading")
  const [快照, 设快照] = createSignal<GlobalGlossarySnapshot>()
  const [文本, 设文本] = createSignal("")
  const [保存中, 设保存中] = createSignal(false)
  const [错误键, 设错误键] = createSignal<错误键>()

  let 已释放 = false
  onCleanup(() => {
    已释放 = true
  })

  const 载入 = async () => {
    设状态("loading")
    设错误键(undefined)
    const 结果 = await 接口.global()
    if (已释放) return
    if (结果.kind !== "ok") {
      if (结果.status === 403) {
        设状态("readonly")
        return
      }
      设状态("failed")
      设错误键("settings.glossary.loadFailed")
      return
    }
    设快照(结果.value)
    设文本(结果.value.global.join("\n"))
    设状态("ready")
  }

  onMount(() => {
    void 载入()
  })

  const 只读 = () => 状态() === "readonly" || (状态() === "ready" && 快照()?.canManageGlobal !== true)
  const 可编辑 = () => 状态() === "ready" && 快照()?.canManageGlobal === true && !保存中()
  const 可保存 = () => 可编辑()

  const 提示文案 = () => {
    if (只读()) return 语言.t("settings.glossary.readonly")
    const 键 = 错误键()
    return 键 ? 语言.t(键) : undefined
  }

  const 计数文案 = () => {
    const 当前 = 快照()
    if (!当前) return ""
    return 语言.t("settings.glossary.counts", {
      count: 当前.counts.global,
      limit: 当前.limits.global,
    })
  }

  const 保存 = async () => {
    if (!可保存()) return
    设保存中(true)
    设错误键(undefined)
    const 结果 = await 接口.saveGlobal(解析词条(文本()))
    if (已释放) return
    设保存中(false)
    if (结果.kind !== "ok") {
      if (结果.status === 403) {
        设状态("readonly")
        return
      }
      设错误键("settings.glossary.saveFailed")
      return
    }
    设快照(结果.value)
    设文本(结果.value.global.join("\n"))
    设状态(结果.value.canManageGlobal ? "ready" : "readonly")
    showToast(语言.t("settings.glossary.saved"))
  }

  return (
    <div data-slot="settings-glossary" class="flex flex-col">
      <div class="settings-v2-tab-header">
        <h2 class="settings-v2-tab-title">{语言.t("settings.glossary.title")}</h2>
      </div>

      <div class="settings-v2-tab-body">
        <div class="settings-v2-section">
          <Show when={状态() === "loading"}>
            <p data-slot="settings-glossary-loading" class="text-[13px] text-v2-text-text-muted">
              {语言.t("voice.glossary.loading")}
            </p>
          </Show>

          <Show when={提示文案()}>
            {(提示) => (
              <p data-slot="settings-glossary-error" role="alert" class="text-[12px] text-v2-state-fg-danger">
                {提示()}
              </p>
            )}
          </Show>

          <div data-slot="settings-glossary-counts" class="text-[12px] text-v2-text-text-muted">
            {计数文案()}
          </div>

          <label class="flex flex-col gap-1">
            <span class="text-[12px] font-semibold text-v2-text-text-base">{语言.t("settings.glossary.title")}</span>
            <textarea
              data-slot="settings-glossary-terms"
              aria-label={语言.t("settings.glossary.title")}
              rows={10}
              value={文本()}
              disabled={状态() === "loading" || 状态() === "failed"}
              readOnly={只读() || 保存中()}
              aria-readonly={只读() || 保存中() ? "true" : undefined}
              placeholder={语言.t("settings.glossary.placeholder")}
              onInput={(事件) => {
                if (!可编辑()) return
                设文本(事件.currentTarget.value)
              }}
              class="min-h-48 w-full resize-y rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-3 text-[13px] text-v2-text-text-base outline-none disabled:opacity-60"
            />
          </label>

          <div class="flex justify-end">
            <ButtonV2
              data-slot="settings-glossary-save"
              type="button"
              variant="contrast"
              disabled={!可保存()}
              onClick={() => void 保存()}
            >
              {保存中() ? 语言.t("voice.glossary.saving") : 语言.t("settings.glossary.save")}
            </ButtonV2>
          </div>
        </div>
      </div>
    </div>
  )
}
