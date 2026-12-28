/**
 * 语音专有名词弹窗（032 T009 / 契约 glossary-ui.md §1.2、§3、§4 / FR-009、FR-010、FR-011、FR-013、FR-016）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 职责边界
 *
 * - 壳复用 `useDialog()` + v2 `DialogV2/…`（与 `big-file-dialog.tsx` 同构）：点遮罩、Escape、
 *   右上角 `×` 都走 `dialog.close()`，关闭即丢弃未保存编辑。
 * - 打开即调 `api.project(projectId)`；缺 `projectId` 只显示定位失败提示，不调 API、不抛错。
 * - `canManageProject === false` 时文本域只读、保存禁用并显示只读提示；前端禁用不作为授权，
 *   写接口仍由服务端 403 兜底。
 * - 保存只做「换行 / 中英文逗号 / 顿号切分 → trim → 丢弃空项」，**不在前端复制**长度 / 字符 /
 *   数量规则（服务端权威）；保存失败保留输入并显示通用错误，不泄露服务端内部细节或词条原文。
 * - 不写 localStorage / IndexedDB；不请求 STT/WS；不触碰语音草稿状态。
 */

import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogBody, DialogFooter, DialogHeader, DialogTitle, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"
import { createGlossaryApi, type GlossaryApi, type GlossarySnapshot } from "@/voice/glossary-api"

export interface VoiceGlossaryDialogProps {
  /** 注入客户端（测试替身）；省略时用真实 `createGlossaryApi()`。 */
  api?: GlossaryApi
  /** 当前项目 ID；缺省或空串时显示定位失败提示并禁用编辑/保存。 */
  projectId?: string
  /** 弹窗关闭（按钮 / Escape / 遮罩 / 卸载）时通知调用方，最多一次。 */
  onClose?: () => void
}

type 状态 = "loading" | "ready" | "failed" | "unavailable"

type 提示键 =
  | "voice.glossary.projectUnavailable"
  | "voice.glossary.loadFailed"
  | "voice.glossary.saveFailed"
  | "voice.glossary.readonlyProject"

/** 批量粘贴切分：换行 / 中英文逗号 / 顿号；逐项 trim，丢弃空项（不在此处校验或去重，服务端权威）。 */
export function 解析词条(文本: string): string[] {
  return 文本
    .split(/[,\n\r，、]+/)
    .map((词) => 词.trim())
    .filter((词) => 词.length > 0)
}

export function VoiceGlossaryDialog(props: VoiceGlossaryDialogProps): JSX.Element {
  const 语言 = useLanguage()
  const 对话框 = useDialog()
  const 接口 = props.api ?? createGlossaryApi()

  const [状态, 设状态] = createSignal<状态>("loading")
  const [快照, 设快照] = createSignal<GlossarySnapshot>()
  const [文本, 设文本] = createSignal("")
  const [保存中, 设保存中] = createSignal(false)
  const [错误键, 设错误键] = createSignal<提示键>()

  let 已释放 = false
  let 已通知关闭 = false
  const 通知关闭 = () => {
    if (已通知关闭) return
    已通知关闭 = true
    props.onClose?.()
  }
  onCleanup(() => {
    已释放 = true
    通知关闭()
  })

  const 关 = () => {
    通知关闭()
    对话框.close()
  }

  const 载入 = async (projectId: string) => {
    设状态("loading")
    设错误键(undefined)
    const 结果 = await 接口.project(projectId)
    if (已释放 || 已通知关闭) return
    if (结果.kind !== "ok") {
      设状态("failed")
      设错误键("voice.glossary.loadFailed")
      return
    }
    设快照(结果.value)
    设文本(结果.value.project.join("\n"))
    设状态("ready")
  }

  onMount(() => {
    const 项目 = props.projectId
    if (!项目 || 项目.trim().length === 0) {
      设状态("unavailable")
      设错误键("voice.glossary.projectUnavailable")
      return
    }
    void 载入(项目)
  })

  const 只读 = () => 快照()?.canManageProject !== true
  const 可编辑 = () => 状态() === "ready" && !只读() && !保存中()
  const 可保存 = () => 可编辑()

  const 提示文案 = () => {
    const 键: 提示键 | undefined =
      错误键() ?? (状态() === "ready" && 只读() ? "voice.glossary.readonlyProject" : undefined)
    return 键 ? 语言.t(键) : undefined
  }

  const 计数文案 = () => {
    const 当前 = 快照()
    if (!当前) return ""
    return 语言.t("voice.glossary.counts", {
      project: 当前.counts.project,
      projectLimit: 当前.limits.project,
      global: 当前.counts.global,
      globalLimit: 当前.limits.global,
      effective: 当前.counts.effective,
      effectiveLimit: 当前.limits.effective,
    })
  }

  const 保存 = async () => {
    const 项目 = props.projectId
    if (!项目 || !可保存()) return
    设保存中(true)
    设错误键(undefined)
    const 结果 = await 接口.saveProject(项目, 解析词条(文本()))
    if (已释放 || 已通知关闭) return
    设保存中(false)
    if (结果.kind !== "ok") {
      设错误键("voice.glossary.saveFailed")
      return
    }
    showToast(语言.t("voice.glossary.saved"))
    关()
  }

  return (
    <DialogV2 class="w-[min(32rem,calc(100vw-3rem))]">
      <div data-slot="voice-glossary-dialog" class="contents">
        <DialogHeader>
          <DialogTitle>{语言.t("voice.glossary.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody class="flex w-full flex-col gap-3 px-4 pt-4 pb-2">
          <Show when={状态() === "loading"}>
            <p data-slot="voice-glossary-loading" class="text-[13px] text-v2-text-text-muted">
              {语言.t("voice.glossary.loading")}
            </p>
          </Show>

          <Show when={提示文案()}>
            {(提示) => (
              <p data-slot="voice-glossary-error" role="alert" class="text-[12px] text-v2-state-fg-danger">
                {提示()}
              </p>
            )}
          </Show>

          <div data-slot="voice-glossary-counts" class="text-[12px] text-v2-text-text-muted">
            {计数文案()}
          </div>

          <label class="flex flex-col gap-1">
            <span class="text-[12px] font-semibold text-v2-text-text-base">
              {语言.t("voice.glossary.projectSection")}
            </span>
            <textarea
              data-slot="voice-glossary-project-terms"
              rows={8}
              value={文本()}
              disabled={状态() !== "ready"}
              readOnly={只读() || 保存中()}
              aria-readonly={只读() || 保存中() ? "true" : undefined}
              placeholder={语言.t("voice.glossary.placeholder")}
              onInput={(事件) => {
                if (!可编辑()) return
                设文本(事件.currentTarget.value)
              }}
              class="min-h-40 w-full resize-y rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-3 text-[13px] text-v2-text-text-base outline-none disabled:opacity-60"
            />
          </label>

          <div class="flex flex-col gap-1">
            <span class="text-[12px] font-semibold text-v2-text-text-base">
              {语言.t("voice.glossary.globalSection")}
            </span>
            <ul
              data-slot="voice-glossary-global-terms"
              class="m-0 flex max-h-32 list-none flex-col gap-1 overflow-y-auto rounded-md border border-v2-border-border-muted p-2 text-[13px] text-v2-text-text-muted"
            >
              <For each={快照()?.global ?? []}>{(词) => <li class="break-all">{词}</li>}</For>
            </ul>
          </div>
        </DialogBody>
        <DialogFooter>
          <ButtonV2 data-slot="voice-glossary-cancel" type="button" variant="neutral" autofocus onClick={关}>
            {语言.t("voice.glossary.cancel")}
          </ButtonV2>
          <ButtonV2
            data-slot="voice-glossary-save"
            type="button"
            variant="contrast"
            disabled={!可保存()}
            onClick={() => void 保存()}
          >
            {保存中() ? 语言.t("voice.glossary.saving") : 语言.t("voice.glossary.save")}
          </ButtonV2>
        </DialogFooter>
      </div>
    </DialogV2>
  )
}
