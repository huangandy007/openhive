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
 * - 2026-12 扩展：实时显示当前编辑数量并在超限时阻止保存；支持 UTF-8 文本导出、导入预览
 *   （校验/去重/超限拦截，确认后只替换编辑框，仍需保存）；支持 90 天未命中词条清理（软删除、
 *   确认后执行、可恢复）。上限值一律取快照 `limits`（不写死）。
 * - 不写 localStorage / IndexedDB；不请求 STT/WS；不触碰语音草稿状态。
 */

import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogBody, DialogFooter, DialogHeader, DialogTitle, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"
import { GlossaryHelpTooltip } from "@/voice/glossary-help"
import {
  createGlossaryApi,
  type GlossaryApi,
  type GlossarySnapshot,
  type GlossaryUsageTerm,
} from "@/voice/glossary-api"
import {
  去重词条,
  导出词条文本,
  生成导入预览,
  解析词条,
  词表相等,
  需覆盖确认,
  type 导入预览,
} from "@/voice/glossary-terms"

export interface VoiceGlossaryDialogProps {
  /** 注入客户端（测试替身）；省略时用真实 `createGlossaryApi()`。 */
  api?: GlossaryApi
  /** 当前项目 ID；缺省或空串时显示定位失败提示并禁用编辑/保存。 */
  projectId?: string
  /** 弹窗关闭（按钮 / Escape / 遮罩 / 卸载）时通知调用方，最多一次。 */
  onClose?: () => void
  /** 导出下载注入（测试用）；省略时用浏览器 Blob+anchor 下载。 */
  下载文件?: (文件名: string, 文本: string) => void
  /** 文件读取注入（测试用）；省略时用 `File.text()`。 */
  读取文件?: (文件: File) => Promise<string>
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
  | "voice.glossary.importFailed"
  | "voice.glossary.cleanupLoadFailed"
  | "voice.glossary.cleanupFailed"
  | "voice.glossary.restoreFailed"

interface 错误提示 {
  键: 提示键
  数量?: number
}

interface 待确认状态 {
  词: string[]
  最新快照: GlossarySnapshot
}

export { 解析词条 } from "@/voice/glossary-terms"

function 默认下载文件(文件名: string, 文本: string) {
  const blob = new Blob([文本], { type: "text/plain;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const 链接 = document.createElement("a")
  链接.href = url
  链接.download = 文件名
  document.body.appendChild(链接)
  链接.click()
  链接.remove()
  URL.revokeObjectURL(url)
}

async function 默认读取文件(文件: File): Promise<string> {
  return await 文件.text()
}

const 按钮类 =
  "flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded border border-v2-border-border-strong px-2 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-v2-text-text-muted"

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

  const [导入预览, 设导入预览] = createSignal<导入预览>()
  const [清理打开, 设清理打开] = createSignal(false)
  const [清理加载, 设清理加载] = createSignal(false)
  const [未命中, 设未命中] = createSignal<GlossaryUsageTerm[]>([])
  const [清理中, 设清理中] = createSignal(false)
  const [待恢复, 设待恢复] = createSignal<string[]>()
  const [恢复中, 设恢复中] = createSignal(false)
  let 文件输入: HTMLInputElement | undefined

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
    设导入预览(undefined)
    设清理打开(false)
    设未命中([])
    设待恢复(undefined)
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
  const 编辑词 = () => 去重词条(解析词条(文本()))
  const 编辑数 = () => 编辑词().length
  const 项目上限 = () => 快照()?.limits.project ?? 1000
  const 超限 = () => 快照() !== undefined && 编辑数() > 项目上限()
  const 生效数 = () => 去重词条([...编辑词(), ...(快照()?.global ?? [])]).length
  const 生效上限 = () => 快照()?.limits.effective ?? 2000
  const 生效超限 = () => 快照() !== undefined && 生效数() > 生效上限()
  const 有未保存修改 = () => 状态() === "ready" && !词表相等(编辑词(), 基线())
  const 可保存 = () => 可编辑() && !超限()
  const 可导出 = () => 状态() === "ready" && 快照() !== undefined
  const 可导入 = () => 可编辑()
  const 可清理 = () => 可编辑() && !有未保存修改() && !清理加载() && !清理中() && !恢复中()
  const 可恢复 = () => (待恢复()?.length ?? 0) > 0 && !保存中() && !清理中() && !恢复中()
  const 可确认导入 = () => {
    const 预览 = 导入预览()
    return 预览 !== undefined && 预览.valid.length > 0 && 预览.invalid.length === 0 && !预览.overLimit
  }

  const 提示文案 = () => {
    const 当前 = 错误()
    const 键: 提示键 | undefined =
      当前?.键 ?? ((状态() === "ready" || 状态() === "readonly") && 只读() ? "voice.glossary.readonlyProject" : undefined)
    if (!键) return undefined
    if (键 === "voice.glossary.tooManyTerms") {
      return 语言.t(键, { limit: 当前?.数量 ?? 快照()?.limits.project ?? 1000 })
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
          数量: 限制来源?.limits.project ?? 快照()?.limits.project ?? 1000,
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
    设待恢复(undefined)
    设导入预览(undefined)
    设清理打开(false)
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

  const 导出 = () => {
    const 当前 = 快照()
    if (!当前) return
    const 下载 = props.下载文件 ?? 默认下载文件
    下载(`glossary-project-${当前.projectId}.txt`, 导出词条文本(当前.project))
  }

  const 触发导入 = () => {
    if (!可导入()) return
    文件输入?.click()
  }

  const 选文件 = async (文件: File | undefined) => {
    if (!文件 || !可编辑()) return
    const 当前 = 快照()
    if (!当前) return
    try {
      const 内容 = await (props.读取文件 ?? 默认读取文件)(文件)
      if (已释放 || 已通知关闭) return
      设错误(undefined)
      设导入预览(
        生成导入预览(内容, {
          termMin: 当前.limits.termMin,
          termMax: 当前.limits.termMax,
          limit: 当前.limits.project,
        }),
      )
    } catch {
      if (已释放 || 已通知关闭) return
      设错误({ 键: "voice.glossary.importFailed" })
    }
  }

  const 确认导入 = () => {
    const 预览 = 导入预览()
    if (!预览 || !可确认导入()) return
    设文本(预览.valid.join("\n"))
    设导入预览(undefined)
    设错误(undefined)
  }

  const 取消导入 = () => {
    if (保存中()) return
    设导入预览(undefined)
  }

  const 刷新当前 = async (项目: string): Promise<boolean> => {
    const 结果 = await 接口.project(项目)
    if (已释放 || 已通知关闭) return false
    if (结果.kind !== "ok") {
      设错误({ 键: "voice.glossary.loadFailed" })
      return false
    }
    设快照(结果.value)
    设基线(结果.value.project)
    设文本(结果.value.project.join("\n"))
    设强制只读(false)
    设状态("ready")
    return true
  }

  const 打开清理 = async () => {
    const 项目 = props.projectId
    if (!项目 || !可清理()) return
    设清理打开(true)
    设清理加载(true)
    设清理中(false)
    设错误(undefined)
    const 结果 = await 接口.unusedProject(项目, 90)
    if (已释放 || 已通知关闭) return
    设清理加载(false)
    if (结果.kind !== "ok") {
      if (结果.status === 403 || 结果.code === "forbidden") {
        设强制只读(true)
        设清理打开(false)
        return
      }
      设错误({ 键: "voice.glossary.cleanupLoadFailed" })
      return
    }
    设未命中(结果.value.terms)
  }

  const 关闭清理 = () => {
    if (清理中()) return
    设清理打开(false)
    设未命中([])
  }

  const 确认清理 = async () => {
    const 项目 = props.projectId
    const 条目 = 未命中()
    if (!项目 || 条目.length === 0 || 清理中()) return
    设清理中(true)
    设错误(undefined)
    const 结果 = await 接口.cleanup({ scope: "project", projectId: 项目, terms: 条目.map((项) => 项.term) })
    if (已释放 || 已通知关闭) return
    设清理中(false)
    if (结果.kind !== "ok") {
      if (结果.status === 403 || 结果.code === "forbidden") {
        设强制只读(true)
        设清理打开(false)
        return
      }
      设错误({ 键: "voice.glossary.cleanupFailed" })
      return
    }
    设待恢复(结果.value.cleaned)
    设清理打开(false)
    设未命中([])
    if (await 刷新当前(项目)) {
      showToast(语言.t("voice.glossary.cleanupDone", { count: 结果.value.cleaned.length }))
    }
  }

  const 恢复 = async () => {
    const 项目 = props.projectId
    const 词 = 待恢复()
    if (!项目 || !词 || 词.length === 0 || 恢复中()) return
    设恢复中(true)
    设错误(undefined)
    const 结果 = await 接口.restore({ scope: "project", projectId: 项目, terms: 词 })
    if (已释放 || 已通知关闭) return
    设恢复中(false)
    if (结果.kind !== "ok") {
      if (结果.status === 403 || 结果.code === "forbidden") {
        设强制只读(true)
        return
      }
      设错误({ 键: "voice.glossary.restoreFailed" })
      return
    }
    设待恢复(undefined)
    if (await 刷新当前(项目)) {
      showToast(语言.t("voice.glossary.restored", { count: 结果.value.restored.length }))
    }
  }

  return (
    <DialogV2 fit containerClass="!max-h-[calc(100vh-48px)]">
      <div data-slot="voice-glossary-dialog" class="contents">
        <DialogHeader>
          <DialogTitle>{语言.t("voice.glossary.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody class="flex w-full min-h-0 !overflow-y-auto flex-col gap-3 px-4 pt-4 pb-1 [scrollbar-width:auto] [&::-webkit-scrollbar]:w-2.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-v2-border-border-strong">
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

          <Show when={快照()}>
            <div data-slot="voice-glossary-live-count" class="text-[12px] text-v2-text-text-muted">
              {语言.t("voice.glossary.liveCount", { count: 编辑数(), limit: 项目上限() })}
            </div>
            <Show when={超限()}>
              <p data-slot="voice-glossary-limit-warning" role="alert" class="text-[12px] text-v2-state-fg-danger">
                {语言.t("voice.glossary.limitWarning", { limit: 项目上限() })}
              </p>
            </Show>
            <Show when={生效超限()}>
              <p data-slot="voice-glossary-effective-warning" class="text-[12px] text-v2-state-fg-danger">
                {语言.t("voice.glossary.effectiveWarning", { count: 生效数(), limit: 生效上限() })}
              </p>
            </Show>

            <div data-slot="voice-glossary-toolbar" class="flex flex-wrap items-center gap-2">
              <GlossaryHelpTooltip kind="export">
                <button type="button" data-slot="voice-glossary-export" class={按钮类} disabled={!可导出()} onClick={导出}>
                  {语言.t("voice.glossary.export")}
                </button>
              </GlossaryHelpTooltip>
              <GlossaryHelpTooltip kind="import">
                <button type="button" data-slot="voice-glossary-import" class={按钮类} disabled={!可导入()} onClick={触发导入}>
                  {语言.t("voice.glossary.import")}
                </button>
              </GlossaryHelpTooltip>
              <input
                ref={文件输入}
                type="file"
                data-slot="voice-glossary-import-input"
                accept=".txt,.csv,text/plain,text/csv"
                class="hidden"
                onChange={(事件) => {
                  const 文件 = 事件.currentTarget.files?.[0]
                  事件.currentTarget.value = ""
                  void 选文件(文件)
                }}
              />
              <GlossaryHelpTooltip
                kind="cleanup"
                extra={有未保存修改() && !只读() ? 语言.t("voice.glossary.cleanupDirty") : undefined}
              >
                <button
                  type="button"
                  data-slot="voice-glossary-cleanup-open"
                  class={按钮类}
                  disabled={!可清理()}
                  onClick={() => void 打开清理()}
                >
                  {语言.t("voice.glossary.cleanupOpen")}
                </button>
              </GlossaryHelpTooltip>
              <Show when={(待恢复()?.length ?? 0) > 0}>
                <button
                  type="button"
                  data-slot="voice-glossary-restore"
                  class={按钮类}
                  disabled={!可恢复()}
                  onClick={() => void 恢复()}
                >
                  {语言.t("voice.glossary.restore", { count: 待恢复()?.length ?? 0 })}
                </button>
              </Show>
            </div>
          </Show>

          <Show when={导入预览()}>
            {(预览) => {
              return (
                <div
                  data-slot="voice-glossary-import-preview"
                  class="flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2"
                >
                  <p class="text-[12px] font-semibold text-v2-text-text-base">
                    {语言.t("voice.glossary.importSummary", { raw: 预览().rawCount, unique: 预览().valid.length })}
                  </p>
                  <Show when={预览().rawCount === 0}>
                    <p data-slot="voice-glossary-import-empty" class="text-[12px] text-v2-state-fg-danger">
                      {语言.t("voice.glossary.importEmpty")}
                    </p>
                  </Show>
                  <Show when={预览().invalid.length > 0}>
                    <p data-slot="voice-glossary-import-invalid" class="text-[12px] text-v2-state-fg-danger">
                      {语言.t("voice.glossary.importInvalid", { count: 预览().invalid.length })}
                    </p>
                  </Show>
                  <Show when={预览().overLimit}>
                    <p data-slot="voice-glossary-import-over-limit" class="text-[12px] text-v2-state-fg-danger">
                      {语言.t("voice.glossary.importOverLimit", {
                        unique: 预览().valid.length,
                        limit: 预览().limit,
                      })}
                    </p>
                  </Show>
                  <Show when={预览().rawCount > 0}>
                    <p class="text-[12px] text-v2-text-text-muted">{语言.t("voice.glossary.importHint")}</p>
                  </Show>
                  <div class="flex justify-end gap-2">
                    <button
                      type="button"
                      data-slot="voice-glossary-import-cancel"
                      class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong px-2 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base"
                      onClick={取消导入}
                    >
                      {语言.t("voice.glossary.cancel")}
                    </button>
                    <button
                      type="button"
                      data-slot="voice-glossary-import-confirm"
                      class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong bg-v2-overlay-simple-overlay-hover px-2 text-[12px] text-v2-text-text-base disabled:cursor-default disabled:opacity-40"
                      disabled={!可确认导入()}
                      onClick={确认导入}
                    >
                      {语言.t("voice.glossary.importConfirm")}
                    </button>
                  </div>
                </div>
              )
            }}
          </Show>

          <Show when={清理打开()}>
            <div
              data-slot="voice-glossary-cleanup-panel"
              class="flex flex-col gap-2 rounded-md border border-v2-border-border-strong p-2"
            >
              <p class="text-[12px] font-semibold text-v2-text-text-base">
                {语言.t("voice.glossary.cleanupTitle")}
              </p>
              <Show when={清理加载()}>
                <p data-slot="voice-glossary-cleanup-loading" class="text-[12px] text-v2-text-text-muted">
                  {语言.t("voice.glossary.cleanupLoading")}
                </p>
              </Show>
              <Show when={!清理加载()}>
                <Show
                  when={未命中().length > 0}
                  fallback={
                    <p data-slot="voice-glossary-cleanup-empty" class="text-[12px] text-v2-text-text-muted">
                      {语言.t("voice.glossary.cleanupEmpty")}
                    </p>
                  }
                >
                  <ul
                    data-slot="voice-glossary-cleanup-list"
                    class="m-0 flex max-h-40 list-none flex-col gap-1 overflow-y-auto p-0 text-[12px]"
                  >
                    <For each={未命中()}>
                      {(项) => (
                        <li data-slot="voice-glossary-cleanup-item" class="flex justify-between gap-2">
                          <span class="break-all text-v2-text-text-base">{项.term}</span>
                          <span class="shrink-0 text-v2-text-text-muted">
                            {项.lastMatchedAt === null
                              ? 语言.t("voice.glossary.cleanupNever")
                              : 语言.t("voice.glossary.cleanupLastMatched", {
                                  time: new Date(项.lastMatchedAt * 1000).toISOString().slice(0, 10),
                                })}
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                  <div class="flex justify-end gap-2">
                    <button
                      type="button"
                      data-slot="voice-glossary-cleanup-cancel"
                      class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong px-2 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base"
                      disabled={清理中()}
                      onClick={关闭清理}
                    >
                      {语言.t("voice.glossary.cancel")}
                    </button>
                    <button
                      type="button"
                      data-slot="voice-glossary-cleanup-confirm"
                      class="flex h-7 cursor-pointer items-center rounded border border-v2-border-border-strong bg-v2-overlay-simple-overlay-hover px-2 text-[12px] text-v2-text-text-base disabled:cursor-default disabled:opacity-40"
                      disabled={未命中().length === 0 || 清理中()}
                      onClick={() => void 确认清理()}
                    >
                      {语言.t("voice.glossary.cleanupConfirm", { count: 未命中().length })}
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
          </Show>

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
              class="h-52 w-full shrink-0 resize-none overflow-y-auto rounded-md border border-v2-border-border-strong bg-v2-background-bg-base p-3 text-[13px] text-v2-text-text-base outline-none disabled:opacity-60 [scrollbar-width:auto] [&::-webkit-scrollbar]:w-2.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-v2-border-border-strong"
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
