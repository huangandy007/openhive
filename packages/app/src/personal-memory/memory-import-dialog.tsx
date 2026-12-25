/**
 * 027 · 导入记忆弹窗（T017 / C-UI-8 / C-UI-9 / FR-051）。
 *
 * 壳复用现有 `useDialog()` + `DialogV2/DialogHeader/DialogBody/DialogFooter`，不另造全屏模态：
 * 选包 → `validateImport` → 摘要与警告 → **二次确认** → `commitImport` → 回滚点。
 * - 二次确认前绝不调用 `commitImport`；
 * - 校验失败显示可定位错误列表并清掉旧摘要（不能拿旧批次提交）；
 * - 提交失败保留摘要与警告、显示错误、不显示完成 / 回滚点；
 * - 取消 / 关闭不改动任何数据。
 * 异步回包按序号作废（`#010-05`），卸载后不写状态（`#005-03`）。
 */

import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogV2, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { For, Show, createSignal, onCleanup, type JSX } from "solid-js"
import {
  createMemoryApi,
  type ImportCommitResult,
  type ImportValidation,
  type ImportValidationError,
  type MemoryApi,
  type MemoryOutcome,
} from "./memory-api"
import { IMPORT_COPY } from "./memory-copy"

export type MemoryImportDialogApi = Pick<MemoryApi, "validateImport" | "commitImport">

export interface MemoryImportDialogProps {
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: MemoryImportDialogApi
  /** 导入提交成功后通知父级刷新记忆数据。 */
  readonly onImported?: () => void
  /** 用户主动取消（尚未提交）时回调；取消本身不改任何数据。 */
  readonly onCancel?: () => void
}

interface 错误状态 {
  readonly title: string
  readonly message: string
}

export function MemoryImportDialog(props: MemoryImportDialogProps): JSX.Element {
  const dialog = useDialog()
  let 默认api: MemoryImportDialogApi | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())

  const [选中文件名, set选中文件名] = createSignal<string | null>(null)
  const [校验中, set校验中] = createSignal(false)
  const [提交中, set提交中] = createSignal(false)
  const [校验结果, set校验结果] = createSignal<ImportValidation | undefined>(undefined)
  const [完成, set完成] = createSignal<{ readonly rollbackId: string } | undefined>(undefined)
  const [错误, set错误] = createSignal<错误状态 | null>(null)
  const [错误列表, set错误列表] = createSignal<readonly ImportValidationError[]>([])

  let 校验序号 = 0
  let 作废 = false
  onCleanup(() => {
    作废 = true
  })

  const 失败文案 = (outcome: MemoryOutcome<unknown>): string => {
    if (outcome.kind === "rejected") return outcome.error
    if (outcome.kind === "failed") return outcome.message || IMPORT_COPY.actionFailed
    return IMPORT_COPY.actionFailed
  }

  const 选包 = async (file: File) => {
    if (提交中()) return
    const seq = ++校验序号
    set选中文件名(file.name)
    set校验结果(undefined)
    set完成(undefined)
    set错误(null)
    set错误列表([])
    set校验中(true)
    try {
      const outcome = await api().validateImport(file)
      if (作废 || seq !== 校验序号) return
      if (outcome.kind !== "ok") {
        const errs =
          outcome.kind === "rejected" && outcome.code === "invalid_export" && outcome.errors !== undefined
            ? outcome.errors
            : []
        set错误列表(errs)
        set错误({
          title: errs.length > 0 ? IMPORT_COPY.invalidTitle : IMPORT_COPY.errorTitle,
          message: 失败文案(outcome),
        })
        return
      }
      set校验结果(outcome.value)
    } catch {
      if (!作废 && seq === 校验序号) {
        set错误({ title: IMPORT_COPY.errorTitle, message: IMPORT_COPY.actionFailed })
      }
    } finally {
      if (!作废 && seq === 校验序号) set校验中(false)
    }
  }

  const 确认导入 = async () => {
    const current = 校验结果()
    if (current === undefined || 提交中() || 完成() !== undefined) return
    set提交中(true)
    set错误(null)
    set错误列表([])
    try {
      const outcome = await api().commitImport(current.importId)
      if (作废) return
      if (outcome.kind !== "ok") {
        const errs =
          outcome.kind === "rejected" && outcome.code === "invalid_export" && outcome.errors !== undefined
            ? outcome.errors
            : []
        set错误列表(errs)
        set错误({
          title: errs.length > 0 ? IMPORT_COPY.invalidTitle : IMPORT_COPY.errorTitle,
          message: 失败文案(outcome),
        })
        return
      }
      const result: ImportCommitResult = outcome.value
      set完成({ rollbackId: result.rollbackId })
      props.onImported?.()
    } catch {
      if (!作废) set错误({ title: IMPORT_COPY.errorTitle, message: IMPORT_COPY.actionFailed })
    } finally {
      if (!作废) set提交中(false)
    }
  }

  const 取消 = () => {
    if (提交中()) return
    props.onCancel?.()
    dialog.close()
  }

  return (
    <DialogV2 fit containerClass="max-h-[calc(100vh-2rem)]" class="w-[min(34rem,calc(100vw-3rem))]">
      <form
        data-slot="memory-import-dialog"
        class="contents"
        onSubmit={(event) => {
          event.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <span data-slot="memory-import-title">{IMPORT_COPY.title}</span>
          </DialogTitle>
        </DialogHeader>

        <DialogBody class="flex min-h-0 w-full flex-col gap-3 px-4 pt-4 pb-2 !overflow-y-auto text-[12px] text-v2-text-text-base">
          <p data-slot="memory-import-intro" class="text-v2-text-text-muted">
            {IMPORT_COPY.intro}
          </p>

          <label class="flex flex-col gap-1.5">
            <span class="text-[12px] font-medium">{IMPORT_COPY.chooseLabel}</span>
            <input
              type="file"
              data-slot="memory-import-file"
              accept=".zip,.json,.md"
              disabled={提交中()}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                if (file !== undefined) void 选包(file)
              }}
              class="text-[12px]"
            />
          </label>

          <Show when={选中文件名() !== null}>
            <p data-slot="memory-import-file-name" class="text-[11px] text-v2-text-text-muted">
              {IMPORT_COPY.chosenFile(选中文件名()!)}
            </p>
          </Show>

          <Show when={校验中()}>
            <p data-slot="memory-import-validating" class="py-2 text-center text-[12px] text-v2-text-text-muted">
              {IMPORT_COPY.validating}
            </p>
          </Show>

          <Show when={错误() !== null}>
            <div
              data-slot="memory-import-error"
              role="alert"
              class="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-border-border-muted)] p-2.5 text-v2-state-fg-danger"
            >
              <Show
                when={错误列表().length > 0}
                fallback={<p>{错误()!.message}</p>}
              >
                <p data-slot="memory-import-error-title" class="font-medium">
                  {错误()!.title}
                </p>
                <p class="text-[11px] text-v2-text-text-muted">{IMPORT_COPY.invalidNote}</p>
                <ul data-slot="memory-import-errors" class="flex list-disc flex-col gap-0.5 pl-4 text-[11px]">
                  <For each={错误列表()}>
                    {(item) => (
                      <li data-slot="memory-import-error-item">
                        {item.path}：{item.message}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          </Show>

          <Show when={校验结果() !== undefined && 完成() === undefined}>
            <section
              data-slot="memory-import-summary"
              class="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-border-border-muted)] p-3"
            >
              <h2 class="text-[13px] font-semibold">{IMPORT_COPY.summaryTitle}</h2>
              <p data-slot="memory-import-summary-line" class="text-[13px] font-medium">
                {IMPORT_COPY.summaryLine(
                  校验结果()!.summary.entries,
                  校验结果()!.summary.pending,
                  校验结果()!.summary.archived,
                )}
              </p>
              <p data-slot="memory-import-summary-detail" class="text-[11px] text-v2-text-text-muted">
                {IMPORT_COPY.summaryDetail(
                  校验结果()!.summary.rules,
                  校验结果()!.summary.memories,
                  校验结果()!.summary.conflicts,
                )}
              </p>
              <Show when={校验结果()!.warnings.length > 0}>
                <div class="flex flex-col gap-0.5">
                  <p class="text-[11px] font-medium">{IMPORT_COPY.warningsTitle}</p>
                  <ul class="flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-v2-text-text-muted">
                    <For each={校验结果()!.warnings}>
                      {(warning) => <li data-slot="memory-import-warning">{warning}</li>}
                    </For>
                  </ul>
                </div>
              </Show>
              <p data-slot="memory-import-confirm-note" class="text-[11px] text-v2-text-text-muted">
                {IMPORT_COPY.confirmNote}
              </p>
            </section>
          </Show>

          <Show when={完成() !== undefined}>
            <section
              data-slot="memory-import-done"
              class="flex flex-col gap-1 rounded-lg border border-[var(--v2-border-border-muted)] p-3"
            >
              <p class="text-[13px] font-medium">{IMPORT_COPY.doneTitle}</p>
              <p data-slot="memory-import-rollback" class="text-[12px] text-v2-text-text-muted">
                {IMPORT_COPY.rollback(完成()!.rollbackId)}
              </p>
            </section>
          </Show>
        </DialogBody>

        <DialogFooter>
          <Show
            when={完成() === undefined}
            fallback={
              <ButtonV2
                type="button"
                variant="outline"
                data-slot="memory-import-close"
                onClick={() => dialog.close()}
              >
                {IMPORT_COPY.close}
              </ButtonV2>
            }
          >
            <ButtonV2
              type="button"
              variant="outline"
              data-slot="memory-import-cancel"
              disabled={提交中()}
              onClick={取消}
            >
              {IMPORT_COPY.cancel}
            </ButtonV2>
            <Show when={校验结果() !== undefined}>
              <ButtonV2
                type="button"
                variant="contrast"
                data-slot="memory-import-confirm"
                disabled={提交中()}
                onClick={() => void 确认导入()}
              >
                {提交中() ? IMPORT_COPY.committing : IMPORT_COPY.confirm}
              </ButtonV2>
            </Show>
          </Show>
        </DialogFooter>
      </form>
    </DialogV2>
  )
}
