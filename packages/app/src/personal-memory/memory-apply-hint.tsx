/**
 * 027 · 回复下方轻量生效提示（T010 / C-INJ-7 / FR-041）。
 *
 * 一行浅灰小字，不弹窗、不打断；「查看」交给调用方跳转，「停用」调用个人记忆停用接口
 * （服务端写审计），「不再提示」经现有偏好客户端写 `personalMemory.applyHint=off`。
 * 偏好为 off 时不渲染；失败都落成显式中文错误，不静默。
 */

import { createSignal, Show, type JSX } from "solid-js"
import { createPreferencesApi, type PreferencesApi } from "@/ai-assets/preferences-api"
import { createMemoryApi, type MemoryApi, type MemoryKind } from "./memory-api"
import { APPLY_HINT_COPY, KIND_COPY } from "./memory-copy"

/** C-INJ-7 / FR-041：账号级偏好键（与内核 auth/preference.ts 闭集对应）。 */
export const APPLY_HINT_PREFERENCE_KEY = "personalMemory.applyHint"

export interface MemoryApplyHintItem {
  readonly entryId: string
  readonly kind: MemoryKind
  readonly title: string
  readonly shown: boolean
  readonly at: string
}

export interface MemoryApplyHintProps {
  readonly hint: MemoryApplyHintItem
  /** 账号偏好 `personalMemory.applyHint=off`（或本会话已点过「不再提示」）⇒ 不渲染。 */
  readonly preferenceOff?: boolean
  /** 「查看」：跳「我的记忆」对应条目并高亮（由调用方负责）。 */
  readonly onView?: (entryId: string) => void
  /** 「不再提示」写入成功后通知父级隐藏同会话其余提示。 */
  readonly onMute?: () => void
  /** 测试替身缝；生产默认用 `createMemoryApi()`。 */
  readonly api?: Pick<MemoryApi, "disableEntry">
  /** 测试替身缝；生产默认用 `createPreferencesApi()`。 */
  readonly preferences?: Pick<PreferencesApi, "write">
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const 是类别 = (value: unknown): value is MemoryKind =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(KIND_COPY, value)

/**
 * 从消息 UI 元数据 `metadata["oh_personal_memory"].applyHints` 严格解析生效提示。
 * 只返回 `shown=true` 且字段合法的条目；缺失/畸形一律回空数组，不抛错、不提示。
 */
export function parseMemoryApplyHints(message: unknown): readonly MemoryApplyHintItem[] {
  if (!isRecord(message)) return []
  const metadata = message["metadata"]
  if (!isRecord(metadata)) return []
  const block = metadata["oh_personal_memory"]
  if (!isRecord(block)) return []
  const hints = block["applyHints"]
  if (!Array.isArray(hints)) return []

  const 结果: MemoryApplyHintItem[] = []
  for (const 原始 of hints) {
    if (!isRecord(原始)) continue
    if (原始["shown"] !== true) continue
    const entryId = 原始["entryId"]
    const kind = 原始["kind"]
    const title = 原始["title"]
    const at = 原始["at"]
    if (typeof entryId !== "string" || entryId.length === 0) continue
    if (!是类别(kind)) continue
    if (typeof title !== "string" || title.length === 0) continue
    if (typeof at !== "string") continue
    结果.push({ entryId, kind, title, shown: true, at })
  }
  return 结果
}

const 链接按钮 = "text-[11px] text-v2-text-text-muted hover:underline disabled:opacity-50"

export function MemoryApplyHint(props: MemoryApplyHintProps): JSX.Element {
  let 默认api: Pick<MemoryApi, "disableEntry"> | undefined
  let 默认偏好: Pick<PreferencesApi, "write"> | undefined
  const api = () => props.api ?? (默认api ??= createMemoryApi())
  const 偏好 = () => props.preferences ?? (默认偏好 ??= createPreferencesApi())

  const [停用中, set停用中] = createSignal(false)
  const [提示中, set提示中] = createSignal(false)
  const [已停用, set已停用] = createSignal(false)
  const [已关闭, set已关闭] = createSignal(false)
  const [错误, set错误] = createSignal<string | null>(null)

  const 停用 = async () => {
    if (停用中() || 提示中() || 已停用() || 已关闭()) return
    set停用中(true)
    set错误(null)
    try {
      const 结果 = await api().disableEntry(props.hint.entryId)
      if (结果.kind === "ok") {
        set已停用(true)
        return
      }
      const 文案 = 结果.kind === "rejected" ? 结果.error : 结果.message
      set错误(文案.length > 0 ? 文案 : APPLY_HINT_COPY.actionFailed)
    } catch {
      set错误(APPLY_HINT_COPY.actionFailed)
    } finally {
      set停用中(false)
    }
  }

  const 不再提示 = async () => {
    if (停用中() || 提示中() || 已关闭()) return
    set提示中(true)
    set错误(null)
    try {
      const 成功 = await 偏好().write(APPLY_HINT_PREFERENCE_KEY, "off")
      if (成功) {
        set已关闭(true)
        props.onMute?.()
        return
      }
      set错误(APPLY_HINT_COPY.actionFailed)
    } catch {
      set错误(APPLY_HINT_COPY.actionFailed)
    } finally {
      set提示中(false)
    }
  }

  return (
    <Show when={props.preferenceOff !== true && !已关闭()}>
      <div
        data-slot="memory-apply-hint"
        class="flex flex-wrap items-center gap-x-0.5 text-[11px] leading-5 text-v2-text-text-muted"
      >
        <span data-slot="memory-apply-hint-line">
          {APPLY_HINT_COPY.line(props.hint.kind, props.hint.title)}
        </span>
        <Show
          when={!已停用()}
          fallback={
            <>
              <span> · </span>
              <span data-slot="memory-apply-hint-status">{APPLY_HINT_COPY.disabled}</span>
            </>
          }
        >
          <span> · </span>
          <button
            type="button"
            data-slot="memory-apply-hint-view"
            class={链接按钮}
            onClick={() => props.onView?.(props.hint.entryId)}
          >
            {APPLY_HINT_COPY.view}
          </button>
          <span> / </span>
          <button
            type="button"
            data-slot="memory-apply-hint-disable"
            class={链接按钮}
            disabled={停用中() || 提示中()}
            onClick={() => void 停用()}
          >
            {APPLY_HINT_COPY.disable}
          </button>
          <span> · </span>
          <button
            type="button"
            data-slot="memory-apply-hint-mute"
            class={链接按钮}
            disabled={停用中() || 提示中()}
            onClick={() => void 不再提示()}
          >
            {APPLY_HINT_COPY.mute}
          </button>
        </Show>
        <Show when={错误() !== null}>
          <span data-slot="memory-apply-hint-error" role="alert" class="text-v2-state-fg-danger">
            {" "}
            {错误()}
          </span>
        </Show>
      </div>
    </Show>
  )
}
