import { base64Encode } from "@opencode-ai/core/util/encode"

/**
 * 【保留的定制 · 同步上游时不要丢】028 fix wave1（FR-011 / SC-003）：浏览器写工具权限永远走人工确认。
 *
 * 自动放行（会话/目录 auto-accept、config `permission: allow` 投影）绝不能吞掉浏览器写权限请求——
 * 否则桥会在用户没看到确认卡的情况下执行写操作。这里按「完整内核工具名 / 短名」与
 * `metadata.openhive_browser` 双重识别；非浏览器权限保持既有自动放行逻辑不变。
 */
export const BROWSER_WRITE_PERMISSION_NAMES: ReadonlySet<string> = new Set([
  "openhive-browser_submit_form",
  "openhive-browser_save_record",
  "openhive-browser_delete_record",
  "openhive-browser_click_write_button",
  "submit_form",
  "save_record",
  "delete_record",
  "click_write_button",
])

export function isBrowserWritePermission(permission: {
  readonly permission?: unknown
  readonly metadata?: unknown
}): boolean {
  if (typeof permission.permission === "string" && BROWSER_WRITE_PERMISSION_NAMES.has(permission.permission)) return true
  const metadata = permission.metadata
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    "openhive_browser" in metadata
  )
}

export function acceptKey(sessionID: string, directory?: string) {
  if (!directory) return sessionID
  return `${base64Encode(directory)}/${sessionID}`
}

export function directoryAcceptKey(directory: string) {
  return `${base64Encode(directory)}/*`
}

function accepted(autoAccept: Record<string, boolean>, sessionID: string, directory?: string) {
  const key = acceptKey(sessionID, directory)
  return autoAccept[key] ?? autoAccept[sessionID]
}

export function isDirectoryAutoAccepting(autoAccept: Record<string, boolean>, directory: string) {
  const key = directoryAcceptKey(directory)
  return autoAccept[key] ?? false
}

function sessionLineage(session: { id: string; parentID?: string }[], sessionID: string) {
  const parent = session.reduce((acc, item) => {
    if (item.parentID) acc.set(item.id, item.parentID)
    return acc
  }, new Map<string, string>())
  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const parentID = parent.get(id)
    if (!parentID || seen.has(parentID)) continue
    seen.add(parentID)
    ids.push(parentID)
  }

  return ids
}

export function autoRespondsPermission(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string; permission?: unknown; metadata?: unknown },
  directory?: string,
) {
  // 浏览器写权限永不自动放行（会话级、目录级、config allow 投影一视同仁）。
  if (isBrowserWritePermission(permission)) return false
  const value = sessionAutoAccept(autoAccept, session, permission, directory)
  if (value !== undefined) return value
  return directory ? isDirectoryAutoAccepting(autoAccept, directory) : false
}

export function sessionAutoAccept(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string; permission?: unknown; metadata?: unknown },
  directory?: string,
) {
  if (isBrowserWritePermission(permission)) return undefined
  return sessionLineage(session, permission.sessionID)
    .map((id) => accepted(autoAccept, id, directory))
    .find((item): item is boolean => item !== undefined)
}
