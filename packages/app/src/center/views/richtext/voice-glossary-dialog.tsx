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
 *   数量规则（服务端权威）；保存前先重新拉取最新词表（FR-011），若他处已改动且待提交词与最新不同，
 *   先显示覆盖确认，确认后才提交当前输入；保存失败保留输入并按安全 code 分级显示错误，
 *   不泄露服务端内部细节或词条原文；403 转只读。
 * - 不写 localStorage / IndexedDB；不请求 STT/WS；不触碰语音草稿状态。
 */

import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogBody, DialogFooter, DialogHeader, DialogTitle, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"
import { createGlossaryApi, type GlossaryApi, type GlossarySnapshot } from "@/voice/glossary-api"
import { 解析词条, 词表相等, 需覆盖确认 } from "@/voice/glossary-terms"

export interface VoiceGlossaryDialogProps {
  /** 注入客户端（测试替身）；省略时用真实 `createGlossaryApi()`。 */
  api?: GlossaryApi
  /** 当前项目 ID；缺省或空串时显示定位失败提示并禁用编辑/保存。 */
  projectId?: string
  /** 弹窗关闭（按钮 / Escape / 遮罩 / 卸载）时通知调用方，最多一次。 */
  onClose?: () => void
}

type 状态 = "loading" | "ready" | "failed" | "unavailable" | "readonly"

type 提示键 =
  | "voice.glossary.projectUnavailable"
  | "voice.glossary.loadFailed"
  | "voice.glossary.saveFailed"
  | "voice.glossary.readonlyProject"
  | "voice.glossary.invalidTerm"
  | "voice.glossary.tooManyTerms"
  | "voice.glossary.conflict"

interface 错误提示 {
  键: 提示键
  数量?: number
}

interface 待确认状态 {
  词: string[]
  最新快照: GlossarySnapshot
}

export { 解析词条 } from "@/voice/glossary-terms"

export function VoiceGlossaryDialog(props: VoiceGlossaryDialogProps): JSX.Element {
  const 语言 = useLanguage()
  const 对话框 = useDialog()
  const 接口 = props.api ?? createGlossaryApi()

  const [状态, 设状态] = createSignal<状态>("loading")
  const [快照, 设快照] = createSignal<GlossarySnapshot>()
  const [文本, 设文本] = createSignal("")
  const [保存中, 设保存中] = createSignal(false)
  const [错误, 设错误] = createSignal<错误提示>()
  const [基线, 设基线] = createSignal<string[]>([])
  const [强制只读, 设强制只读] = createSignal(false)
  const [待确认, 设待确认] = createSignal<待确认状态>()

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
    设错误(undefined)
    const 结果 = await 接口.project(projectId)
    if (已释放 || 已通知关闭) return
    if (结果.kind !== "ok") {
      if (结果.status === 403 || 结果.code === "forbidden") {
        设状态("readonly")
        设错误(undefined)
        return
      }
      设状态("failed")
      设错误({ 键: "voice.glossary.loadFailed" })
      return
    }
    设快照(结果.value)
    设基线(结果.value.project)
    设文本(结果.value.project.join("\n"))
    设强制只读(false)
    设待确认(undefined)
    设状态("ready")
  }

  onMount(() => {
    const 项目 = props.projectId
    if (!项目 || 项目.trim().length === 0) {
      设状态("unavailable")
      设错误({ 键: "voice.glossary.projectUnavailable" })
      return
    }
    void 载入(项目)
  })

  const 只读 = () => 状态() === "readonly" || 强制只读() || 快照()?.canManageProject !== true
  const 可编辑 = () => 状态() === "ready" && !只读() && !保存中() && 待确认() === undefined
  const 可保存 = () => 可编辑()

  const 提示文案 = () => {
    const 当前 = 错误()
    const 键: 提示键 | undefined =
      当前?.键 ?? ((状态() === "ready" || 状态() === "readonly") && 只读() ? "voice.glossary.readonlyProject" : undefined)
    if (!键) return undefined
    if (键 === "voice.glossary.tooManyTerms") {
      return 语言.t(键, { limit: 当前?.数量 ?? 快照()?.limits.project ?? 200 })
    }
    return 语言.t(键)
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

  const 分类保存错误 = (结果: { status?: number; code?: string }, 限制来源?: GlossarySnapshot) => {
    if (结果.status === 403 || 结果.code === "forbidden") {
      设强制只读(true)
      设错误(undefined)
      return
    }
    switch (结果.code) {
      case "invalid_term":
        设错误({ 键: "voice.glossary.invalidTerm" })
        return
      case "too_many_terms":
        设错误({
          键: "voice.glossary.tooManyTerms",
          数量: 限制来源?.limits.project ?? 快照()?.limits.project ?? 200,
        })
        return
      case "constraint_conflict":
        设错误({ 键: "voice.glossary.conflict" })
        return
      default:
        设错误({ 键: "voice.glossary.saveFailed" })
    }
  }

  const 执行保存 = async (项目: string, 词: readonly string[], 限制来源?: GlossarySnapshot) => {
    设待确认(undefined)
    设错误(undefined)
    设保存中(true)
    const 结果 = await 接口.saveProject(项目, 词)
    if (已释放 || 已通知关闭) return
    设保存中(false)
    if (结果.kind !== "ok") {
      分类保存错误(结果, 限制来源)
      return
    }
    设快照(结果.value)
    设基线(结果.value.project)
    showToast(语言.t("voice.glossary.saved"))
    关()
  }

  const 保存 = async () => {
    const 项目 = props.projectId
    if (!项目 || !可保存()) return
    const 提交词 = 解析词条(文本())
    const 当前基线 = 基线()
    设保存中(true)
    设错误(undefined)
    设待确认(undefined)
    const 最新 = await 接口.project(项目)
    if (已释放 || 已通知关闭) return
    if (最新.kind !== "ok") {
      设保存中(false)
      if (最新.status === 403 || 最新.code === "forbidden") {
        设强制只读(true)
        设错误(undefined)
        return
      }
      设错误({ 键: "voice.glossary.saveFailed" })
      return
    }
    const 最新词 = 最新.value.project
    if (需覆盖确认(当前基线, 提交词, 最新词)) {
      设保存中(false)
      设待确认({ 词: 提交词, 最新快照: 最新.value })
      return
    }
    await 执行保存(项目, 提交词, 最新.value)
  }

  const 确认覆盖 = () => {
    const 待 = 待确认()
    const 项目 = props.projectId
    if (!待 || !项目 || 保存中()) return
    void 执行保存(项目, 待.词, 待.最新快照)
  }

  const 取消覆盖 = () => {
    if (保存中()) return
    设待确认(undefined)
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
              disabled={状态() !== "ready" && 状态() !== "readonly"}
              readOnly={只读() || 保存中() || 待确认() !== undefined}
              aria-readonly={只读() || 保存中() || 待确认() !== undefined ? "true" : undefined}
              placeholder={语言.t("voice.glossary.placeholder")}
              onInput={(事件) => {
                if (!可编辑()) return
                设文本(事件.currentTarget.value)
              }}
              class="min-h-40 w-full resize-y rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-3 text-[13px] text-v2-text-text-base outline-none disabled:opacity-60"
            />
          </label>

          <Show when={待确认()}>
            <div
              data-slot="voice-glossary-overwrite-confirm"
              class="flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2"
            >
              <p class="text-[12px] text-v2-text-text-base">{语言.t("voice.glossary.overwriteConfirm")}</p>
              <div class="flex justify-end gap-2">
                <button
                  type="button"
                  data-slot="voice-glossary-overwrite-cancel"
                  class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong px-2 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base"
                  onClick={取消覆盖}
                >
                  {语言.t("voice.glossary.overwriteCancel")}
                </button>
                <button
                  type="button"
                  data-slot="voice-glossary-overwrite-confirm-button"
                  class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong bg-v2-overlay-simple-overlay-hover px-2 text-[12px] text-v2-text-text-base"
                  onClick={确认覆盖}
                >
                  {语言.t("voice.glossary.overwriteConfirmAction")}
                </button>
              </div>
            </div>
          </Show>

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
          <ButtonV2
            data-slot="voice-glossary-cancel"
            type="button"
            variant="neutral"
            autofocus
            disabled={保存中()}
            onClick={关}
          >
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
