/**
 * 027 · 个人记忆页面控制器（T009b / C-UI-2 / C-UI-9）。
 *
 * 把 T008 的纯展示组件与 `createMemoryApi` 接起来：
 * - 读取：并行 `overview` + `listEntries({ includeTruncated: true })`；任一失败 ⇒ `read_failed`，
 *   清空数据并让 counts / usage 为 `undefined`（C-UI-9：读取失败不显示 0）；
 * - 写入：新增 / 编辑 / 更正 / 改作用域 / 停用 / 启用 / 删除 / 恢复，成功后统一刷新；
 *   被拒时把服务端中文 `error` 原文交给界面，保留原数据与用户输入；
 * - 派生：计数、用量、合并建议、分段/类别筛选、作用域选项。
 *
 * 全部依赖可注入（`send` / `project` / `scopeOptions`），单测不触网络。
 * 无静默 `catch`（`#006-28`）：错误都落成显式状态。
 */

import { createMemo, createSignal } from "solid-js"
import {
  createMemoryApi,
  isResidentKind,
  type MemoryApi,
  type MemoryEntryCard,
  type MemoryEntryDetail,
  type MemoryFetch,
  type MemoryKind,
  type MemoryOutcome,
  type MemoryOverview,
  type MemoryUsage,
} from "./memory-api"
import { FORM_COPY, scopeLabel } from "./memory-copy"
import type { MemoryFormScopeOption, MemoryFormValues } from "./memory-form"
import type { MemoryNavCounts, MemoryNavSection, MemoryNavSegment } from "./memory-nav"

export function memoryScopeOptionsFor(projectId?: string): readonly MemoryFormScopeOption[] {
  const list: MemoryFormScopeOption[] = [{ value: "global", label: FORM_COPY.globalScope }]
  if (projectId !== undefined && projectId.length > 0) {
    const value = `project:${projectId}`
    list.push({ value, label: scopeLabel(value) })
  }
  return list
}

export type MemoryLoadState = "loading" | "ok" | "read_failed"

export type MemoryEditMode = "edit" | "correct" | "rescope"

export interface MemoryEditFormState {
  readonly mode: MemoryEditMode
  readonly entry: MemoryEntryDetail
  /** 每次打开新表单递增，供 keyed `<Show>` 重新挂载 `MemoryForm`（其 `initial` 只在挂载时读一次）。 */
  readonly key: number
}

export interface MemoryControllerOptions {
  /** 测试用：传给 `createMemoryApi` 的发送替身。 */
  readonly send?: MemoryFetch
  /** 已建好的 API（优先于 `send`）。 */
  readonly api?: MemoryApi
  /** 当前项目 id；有值时概览带 `?project=`，作用域选项多一项当前项目。 */
  readonly project?: () => string | undefined
  /** 覆盖作用域选项（缺省：全局 + 当前项目）。 */
  readonly scopeOptions?: () => readonly MemoryFormScopeOption[]
}

export interface MemoryController {
  readonly loadState: () => MemoryLoadState
  readonly readFailed: () => boolean
  readonly overview: () => MemoryOverview | undefined
  readonly entries: () => readonly MemoryEntryCard[]
  readonly visibleEntries: () => readonly MemoryEntryCard[]
  readonly counts: () => MemoryNavCounts | undefined
  readonly usage: () => MemoryUsage | undefined
  readonly mergeSuggestionCount: () => number
  readonly segment: () => MemoryNavSegment
  readonly setSegment: (segment: MemoryNavSegment) => void
  readonly activeSection: () => MemoryNavSection | undefined
  readonly selectSection: (section: MemoryNavSection) => void
  readonly highlightedEntryId: () => string | null
  readonly requestFocusEntry: (entryId: string) => void
  readonly clearFocus: () => void
  readonly scopeOptions: () => readonly MemoryFormScopeOption[]
  readonly addRequest: () => number
  readonly requestAdd: () => void
  readonly load: () => Promise<void>
  readonly refresh: () => Promise<boolean>
  readonly saving: () => boolean
  readonly saveError: () => string | null
  readonly centerKey: () => number
  readonly saveAdd: (values: MemoryFormValues) => Promise<void>
  readonly clearSaveError: () => void
  readonly form: () => MemoryEditFormState | undefined
  readonly formBusy: () => boolean
  readonly formError: () => string | null
  readonly openForm: (entry: MemoryEntryCard, mode: MemoryEditMode) => Promise<void>
  readonly submitForm: (values: MemoryFormValues) => Promise<void>
  readonly cancelForm: () => void
  readonly actionError: () => string | null
  readonly disable: (entry: MemoryEntryCard) => Promise<void>
  readonly enable: (entry: MemoryEntryCard) => Promise<void>
  readonly remove: (entry: MemoryEntryCard) => Promise<void>
  readonly restore: (entry: MemoryEntryCard) => Promise<void>
}

function outcomeError(outcome: MemoryOutcome<unknown>): string {
  if (outcome.kind === "rejected") return outcome.error
  if (outcome.kind === "failed") return outcome.message
  return ""
}

export function createMemoryController(options: MemoryControllerOptions = {}): MemoryController {
  const api = options.api ?? createMemoryApi(options.send)

  const [loadState, setLoadState] = createSignal<MemoryLoadState>("loading")
  const [overview, setOverview] = createSignal<MemoryOverview | undefined>(undefined)
  const [entries, setEntries] = createSignal<readonly MemoryEntryCard[]>([])
  const [segment, setSegmentSignal] = createSignal<MemoryNavSegment>("rules")
  const [activeSection, setActiveSection] = createSignal<MemoryNavSection | undefined>(undefined)
  const [highlightedEntryId, setHighlightedEntryId] = createSignal<string | null>(null)
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal<string | null>(null)
  // keyed `<Show when={centerKey()}>`：0 是假值，故从 1 开始（`#013-12` 同族陷阱）。
  const [centerKey, setCenterKey] = createSignal(1)
  const [addRequest, setAddRequest] = createSignal(0)
  const [form, setForm] = createSignal<MemoryEditFormState | undefined>(undefined)
  const [formBusy, setFormBusy] = createSignal(false)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [actionError, setActionError] = createSignal<string | null>(null)

  let refreshSeq = 0
  let formSeq = 0
  let formKey = 0
  let 待定位条目: string | null = null

  const clearFocus = () => {
    待定位条目 = null
    setHighlightedEntryId(null)
  }

  const 应用待定位 = () => {
    if (待定位条目 === null) return
    const target = 待定位条目
    const found = entries().find((entry) => entry.id === target)
    if (found === undefined) {
      clearFocus()
      return
    }
    待定位条目 = null
    setSegmentSignal(isResidentKind(found.kind) ? "rules" : "memory")
    setActiveSection(found.kind)
    setHighlightedEntryId(found.id)
  }

  const refresh = async (): Promise<boolean> => {
    const seq = ++refreshSeq
    const project = options.project?.()
    const [overviewOutcome, entriesOutcome] = await Promise.all([
      api.overview(project),
      api.listEntries({ includeTruncated: true }),
    ])
    if (seq !== refreshSeq) return false
    if (overviewOutcome.kind !== "ok" || entriesOutcome.kind !== "ok") {
      setOverview(undefined)
      setEntries([])
      setLoadState("read_failed")
      clearFocus()
      return false
    }
    setOverview(overviewOutcome.value)
    setEntries(entriesOutcome.value.entries)
    setLoadState("ok")
    应用待定位()
    return true
  }

  const load = async (): Promise<void> => {
    setLoadState("loading")
    await refresh()
  }

  const readFailed = () => loadState() === "read_failed"

  const counts = createMemo<MemoryNavCounts | undefined>(() => {
    if (loadState() !== "ok") return undefined
    const current = overview()
    if (current === undefined) return undefined
    const kinds: Partial<Record<MemoryKind, number>> = {}
    for (const entry of entries()) {
      kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1
    }
    return { pending: current.pendingCount, kinds }
  })

  const usage = createMemo<MemoryUsage | undefined>(() =>
    loadState() === "ok" ? overview()?.usage : undefined,
  )

  const mergeSuggestionCount = () =>
    loadState() === "ok" ? (overview()?.duplicateTitleCount ?? 0) : 0

  const visibleEntries = createMemo<readonly MemoryEntryCard[]>(() => {
    const currentSegment = segment()
    const section = activeSection()
    if (currentSegment === "footprint") return []
    if (section !== undefined && section !== "pending") {
      return entries().filter((entry) => entry.kind === section)
    }
    if (currentSegment === "rules") return entries().filter((entry) => isResidentKind(entry.kind))
    return entries().filter((entry) => !isResidentKind(entry.kind))
  })

  const setSegment = (next: MemoryNavSegment) => {
    clearFocus()
    setSegmentSignal(next)
    setActiveSection(undefined)
  }

  const selectSection = (section: MemoryNavSection) => {
    clearFocus()
    if (section === "pending") {
      setActiveSection("pending")
      return
    }
    setSegmentSignal(isResidentKind(section) ? "rules" : "memory")
    setActiveSection(section)
  }

  const requestFocusEntry = (entryId: string) => {
    if (entryId.length === 0) {
      clearFocus()
      return
    }
    待定位条目 = entryId
    setHighlightedEntryId(null)
    if (loadState() === "ok") 应用待定位()
  }

  const scopeOptions = createMemo<readonly MemoryFormScopeOption[]>(() => {
    if (options.scopeOptions !== undefined) return options.scopeOptions()
    return memoryScopeOptionsFor(options.project?.())
  })

  const requestAdd = () => {
    clearFocus()
    setAddRequest((n) => n + 1)
  }

  const clearSaveError = () => setSaveError(null)

  const saveAdd = async (values: MemoryFormValues): Promise<void> => {
    clearFocus()
    setSaving(true)
    setSaveError(null)
    try {
      const outcome = await api.createEntry({
        kind: values.kind,
        scope: values.scope,
        title: values.title,
        body: values.body,
        reviewAt: values.reviewAt,
      })
      if (outcome.kind !== "ok") {
        setSaveError(outcomeError(outcome))
        return
      }
      setCenterKey((n) => n + 1)
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  const openForm = async (entry: MemoryEntryCard, mode: MemoryEditMode): Promise<void> => {
    clearFocus()
    const seq = ++formSeq
    setActionError(null)
    setFormError(null)
    const outcome = await api.getEntry(entry.id)
    if (seq !== formSeq) return
    if (outcome.kind !== "ok") {
      setForm(undefined)
      setActionError(outcomeError(outcome))
      return
    }
    formKey += 1
    setForm({ mode, entry: outcome.value, key: formKey })
  }

  const cancelForm = () => {
    formSeq += 1
    setForm(undefined)
    setFormError(null)
    setFormBusy(false)
  }

  const submitForm = async (values: MemoryFormValues): Promise<void> => {
    clearFocus()
    const current = form()
    if (current === undefined || formBusy()) return
    setFormBusy(true)
    setFormError(null)
    const patch = {
      kind: values.kind,
      scope: values.scope,
      title: values.title,
      body: values.body,
      reviewAt: values.reviewAt,
      expectedUpdatedAt: current.entry.updatedAt,
    }
    try {
      const outcome =
        current.mode === "correct"
          ? await api.correctEntry(current.entry.id, patch)
          : await api.updateEntry(current.entry.id, patch)
      if (outcome.kind !== "ok") {
        setFormError(outcomeError(outcome))
        return
      }
      if (form()?.key === current.key) {
        setForm(undefined)
        setFormError(null)
      }
      await refresh()
    } finally {
      setFormBusy(false)
    }
  }

  const runAction = async (run: () => Promise<MemoryOutcome<unknown>>): Promise<void> => {
    clearFocus()
    setActionError(null)
    const outcome = await run()
    if (outcome.kind !== "ok") {
      setActionError(outcomeError(outcome))
      return
    }
    await refresh()
  }

  const disable = (entry: MemoryEntryCard) => runAction(() => api.disableEntry(entry.id))
  const enable = (entry: MemoryEntryCard) => runAction(() => api.enableEntry(entry.id))
  // 删除默认软删（C-API / contracts/ui.md：界面无彻底删除确认文案，不传 hard/confirm）。
  const remove = (entry: MemoryEntryCard) => runAction(() => api.deleteEntry(entry.id))
  const restore = (entry: MemoryEntryCard) => runAction(() => api.restoreEntry(entry.id))

  return {
    loadState,
    readFailed,
    overview,
    entries,
    visibleEntries,
    counts,
    usage,
    mergeSuggestionCount,
    segment,
    setSegment,
    activeSection,
    selectSection,
    highlightedEntryId,
    requestFocusEntry,
    clearFocus,
    scopeOptions,
    addRequest,
    requestAdd,
    load,
    refresh,
    saving,
    saveError,
    centerKey,
    saveAdd,
    clearSaveError,
    form,
    formBusy,
    formError,
    openForm,
    submitForm,
    cancelForm,
    actionError,
    disable,
    enable,
    remove,
    restore,
  }
}
