/**
 * 028 · 写前确认卡 metadata `openhive_browser` 的形状校验与类型（T012 / FR-010 / data-model §3.2）。
 *
 * ## 为什么前端这里还有一份
 *
 * 唯一源头是 `packages/auth/src/browser-automation.ts` 的 `normalizeWritePayload`，但前端
 * `@opencode-ai/app` **不依赖、也不应 import 后端 `@opencode-ai/auth`**（包边界；`LEARNINGS #002-06`
 * 的同一前提在此是跨包边界的例外）。本文件刻意保持与之**形状逐字段一致**：键集合、operation 闭集、
 * 必填/可空规则、未知字段一律拒绝；上游若改形状，两边要一起改（`auth` 侧测试与本文件测试互为对照）。
 *
 * 与 auth 侧的唯一差别：这里**不抛错**——权限 dock 需要「非法/缺失 ⇒ 回落原权限 dock」，
 * 所以非法一律返回 `undefined`，绝不把卡片渲染成不完整或与执行不一致的样子。
 */

/** 写操作类型闭集（data-model §3.2）。 */
export const BROWSER_WRITE_OPERATIONS = ["create", "update", "delete", "submit", "confirm"] as const
export type BrowserWriteOperation = (typeof BROWSER_WRITE_OPERATIONS)[number]

/** 字段级 diff 的一行（data-model §3.2）：新增时 `before` 为空串或 `null`。 */
export interface BrowserWriteChange {
  readonly field: string
  readonly before: string | null
  readonly after: string | null
}

/** 写工具参数 & 确认卡 metadata `openhive_browser`（data-model §3.2）。 */
export interface BrowserWritePayload {
  readonly system: string
  readonly object: string
  readonly operation: BrowserWriteOperation
  readonly target: string
  readonly changes: readonly BrowserWriteChange[]
  readonly basis: string
  readonly snapshotId: string | null
}

const WRITE_PAYLOAD_KEYS = new Set(["system", "object", "operation", "target", "changes", "basis", "snapshotId"])
const WRITE_CHANGE_KEYS = new Set(["field", "before", "after"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isWriteOperation(value: unknown): value is BrowserWriteOperation {
  return typeof value === "string" && BROWSER_WRITE_OPERATIONS.some((item) => item === value)
}

/** 必填串：非串 / trim 后为空 ⇒ undefined（与 auth `requiredText` 一致，返回 trim 后的值）。 */
function requiredText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

/** diff 侧：`null` 保留为 `null`，串**不 trim**（与 auth `nullableText` 一致），其余非法。 */
function nullableText(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string") return undefined
  return value
}

/**
 * 从权限请求的 `metadata` 读取并校验 `openhive_browser`。
 *
 * - 合法：返回规范化新对象（不原地改入参）；
 * - 缺失 / 任何形状不合法：返回 `undefined`，调用方按原权限 dock 渲染。
 * - `metadata` 顶层的其他键允许存在；`openhive_browser` 对象内多余键一律拒绝。
 */
export function readBrowserWriteMetadata(metadata: unknown): BrowserWritePayload | undefined {
  if (!isRecord(metadata)) return undefined
  const raw = metadata.openhive_browser
  if (!isRecord(raw)) return undefined
  for (const key of Object.keys(raw)) {
    if (!WRITE_PAYLOAD_KEYS.has(key)) return undefined
  }

  if (!isWriteOperation(raw.operation)) return undefined
  if (!Array.isArray(raw.changes)) return undefined

  const changes: BrowserWriteChange[] = []
  for (const item of raw.changes) {
    if (!isRecord(item)) return undefined
    for (const key of Object.keys(item)) {
      if (!WRITE_CHANGE_KEYS.has(key)) return undefined
    }
    const field = requiredText(item.field)
    const before = nullableText(item.before)
    const after = nullableText(item.after)
    if (field === undefined || before === undefined || after === undefined) return undefined
    changes.push({ field, before, after })
  }

  const system = requiredText(raw.system)
  const object = requiredText(raw.object)
  const target = requiredText(raw.target)
  const basis = requiredText(raw.basis)
  if (system === undefined || object === undefined || target === undefined || basis === undefined) return undefined

  let snapshotId: string | null
  if (raw.snapshotId === undefined || raw.snapshotId === null) {
    snapshotId = null
  } else {
    const parsed = requiredText(raw.snapshotId)
    if (parsed === undefined) return undefined
    snapshotId = parsed
  }

  return {
    system,
    object,
    operation: raw.operation,
    target,
    changes,
    basis,
    snapshotId,
  }
}
