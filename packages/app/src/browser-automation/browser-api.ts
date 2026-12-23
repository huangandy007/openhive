/**
 * 028 · 浏览器自动化 HTTP 客户端（T008 / contracts/http-api.md §1–2）。
 *
 * 与其他 openhive 客户端一致的三态结果：
 * - `ok`：2xx 且响应形状严格通过解析（`{ok:true}` 不是必需字段，后端成功响应直接返回业务体）；
 * - `rejected`：业务拒绝（4xx ∈ `{ok:false, code, message}`），带 `code`/`message`；
 * - `failed`：网络失败、超时、5xx、非 JSON、形状漂移（严格解析，不猜默认值）。
 *
 * `send` 可注入：测试一律传替身，不触真实网络。默认发送用 `AbortController` 在 10 秒后中止。
 * 路径与方法由本文件集中维护；测试以字面量断言，避免自己比自己（`#003-05`）。
 */

import { BROWSER_API_COPY } from "./copy"

export const PREFIX = "/openhive/browser-automation"

/** 客户端超时（与个人记忆客户端同口径 10 秒）。 */
export const TIMEOUT_MS = 10_000

export const BROWSER_STATES = ["unpaired", "pairing", "offline", "ready"] as const
export type BrowserStatusState = (typeof BROWSER_STATES)[number]

/** `GET /status` 的结构化诊断码（FR-002；桥自检上报浏览器可用性）。 */
export const BROWSER_DIAGNOSTIC_CODES = ["browser_unavailable", "browser_busy", "browser_not_found"] as const
export type BrowserDiagnosticCode = (typeof BROWSER_DIAGNOSTIC_CODES)[number]

/** `GET /status` 响应（contracts/http-api.md §1；data-model §6.1）。 */
export type BrowserStatus =
  | { readonly enabled: false; readonly state: "unpaired" }
  | {
      readonly enabled: true
      readonly state: BrowserStatusState
      readonly terminalName?: string
      readonly lastSeenAt?: number
      /** 本机助手自检上报的结构化诊断（如浏览器未安装/被占用）；无则不返回。 */
      readonly diagnostic?: BrowserDiagnosticCode
    }

/** `POST /pairing-codes` 响应（contracts/http-api.md §2）。 */
export interface BrowserPairingCode {
  readonly code: string
  readonly expiresAt: number
  readonly downloadUrl: string
}

export type BrowserOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "rejected"; readonly code: string; readonly message: string }
  | { readonly kind: "failed"; readonly message: string; readonly code?: string }

export type BrowserFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface BrowserStatusOptions {
  /** 手动「检查/重试」：请求服务端让本机助手重检浏览器（断开时触发重连）。 */
  readonly recheck?: boolean
}

export interface BrowserApi {
  status(options?: BrowserStatusOptions): Promise<BrowserOutcome<BrowserStatus>>
  createPairingCode(): Promise<BrowserOutcome<BrowserPairingCode>>
}

const defaultSend: BrowserFetch = async (input, init) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// 严格解析
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

class ShapeError extends Error {}

const bool = (value: unknown, what: string): boolean => {
  if (typeof value !== "boolean") throw new ShapeError(`${what} 不是布尔值`)
  return value
}

const num = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ShapeError(`${what} 不是有限数字`)
  return value
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new ShapeError(`${what} 不是字符串`)
  return value
}

const nonEmptyStr = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new ShapeError(`${what} 不是非空字符串`)
  return value
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T => {
  if (typeof value !== "string") throw new ShapeError(`${what} 不是字符串`)
  for (const item of allowed) {
    if (item === value) return item
  }
  throw new ShapeError(`${what} 不在允许集合内`)
}

const parseStatus = (data: Record<string, unknown>): BrowserStatus => {
  const enabled = bool(data.enabled, "enabled")
  const state = oneOf(data.state, BROWSER_STATES, "state")
  if (!enabled) {
    if (state !== "unpaired") throw new ShapeError("关闭时 state 应为 unpaired")
    return { enabled: false, state: "unpaired" }
  }
  const parsed: {
    enabled: true
    state: BrowserStatusState
    terminalName?: string
    lastSeenAt?: number
    diagnostic?: BrowserDiagnosticCode
  } = { enabled: true, state }
  if (data.terminalName !== undefined) parsed.terminalName = str(data.terminalName, "terminalName")
  if (data.lastSeenAt !== undefined) parsed.lastSeenAt = num(data.lastSeenAt, "lastSeenAt")
  if (data.diagnostic !== undefined) parsed.diagnostic = oneOf(data.diagnostic, BROWSER_DIAGNOSTIC_CODES, "diagnostic")
  return parsed
}

const parsePairingCode = (data: Record<string, unknown>): BrowserPairingCode => ({
  code: nonEmptyStr(data.code, "code"),
  expiresAt: num(data.expiresAt, "expiresAt"),
  downloadUrl: nonEmptyStr(data.downloadUrl, "downloadUrl"),
})

// ---------------------------------------------------------------------------
// 请求与三态
// ---------------------------------------------------------------------------

function failureOutcome(
  raw: Record<string, unknown>,
  resOk: boolean,
  status: number,
): BrowserOutcome<never> | undefined {
  if (raw.ok !== false) return undefined
  const code = typeof raw.code === "string" && raw.code.length > 0 ? raw.code : "request_failed"
  const message =
    typeof raw.message === "string" && raw.message.length > 0
      ? raw.message
      : typeof raw.error === "string" && raw.error.length > 0
        ? raw.error
        : BROWSER_API_COPY.requestFailed
  if (!resOk && status >= 500) return { kind: "failed", message, code }
  return { kind: "rejected", code, message }
}

const 未登录 = (): BrowserOutcome<never> => ({
  kind: "rejected",
  code: "unauthenticated",
  message: BROWSER_API_COPY.unauthorized,
})

async function request<T>(
  send: BrowserFetch,
  input: string,
  init: RequestInit | undefined,
  parse: (data: Record<string, unknown>) => T,
): Promise<BrowserOutcome<T>> {
  let res: Response
  try {
    res = await send(input, init)
  } catch {
    return { kind: "failed", message: BROWSER_API_COPY.networkFailed }
  }

  let raw: unknown
  try {
    raw = await res.json()
  } catch {
    if (res.status === 401) return 未登录()
    return {
      kind: "failed",
      message: res.ok ? BROWSER_API_COPY.badResponse : BROWSER_API_COPY.requestFailed,
    }
  }

  if (!isRecord(raw)) {
    if (res.status === 401) return 未登录()
    return {
      kind: "failed",
      message: res.ok ? BROWSER_API_COPY.badResponse : BROWSER_API_COPY.requestFailed,
    }
  }

  if (raw.ok === false) {
    return failureOutcome(raw, res.ok, res.status) ?? { kind: "failed", message: BROWSER_API_COPY.requestFailed }
  }
  if (res.status === 401) return 未登录()
  if (!res.ok) return { kind: "failed", message: BROWSER_API_COPY.requestFailed }

  try {
    return { kind: "ok", value: parse(raw) }
  } catch {
    return { kind: "failed", message: BROWSER_API_COPY.badResponse }
  }
}

export function createBrowserApi(send: BrowserFetch = defaultSend): BrowserApi {
  return {
    status(options) {
      const query = options?.recheck ? "?recheck=1" : ""
      return request(send, `${PREFIX}/status${query}`, undefined, parseStatus)
    },
    createPairingCode() {
      return request(send, `${PREFIX}/pairing-codes`, { method: "POST" }, parsePairingCode)
    },
  }
}
