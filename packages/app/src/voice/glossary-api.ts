/**
 * 语音专有名词表前端客户端（032）：`/openhive/voice/glossary*` 四条接口。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 对外只有两态
 *
 * `ok` 只接受严格符合 contracts/glossary-http.md §2 的快照（字段齐全、类型正确、
 * 不含未约定字段——如 MVP 不应出现的 `sttHotwords`）；任何形状不符都算 `failed`。
 * 其余一切（超时 / 网络 / 非 2xx / JSON 坏 / 形状不符）都是 `failed`，并尽量带出
 * `status` 与服务端安全文案 `error` / `code`（FR-015 / FR-016）。不抛异常、不自动重试、
 * 不写 localStorage / IndexedDB；错误里不夹带响应原始正文或词条原文。
 *
 * ## 超时 15 秒
 *
 * `AbortController` + `Promise.race`（同 `proofread-api.ts`），兜住不认 signal 的注入替身；
 * 每个请求独立中止并在 finally 清理定时器。
 *
 * 路径字面量与后端契约逐字对应（**刻意不 import 内核源码**，`#003-05`）。
 */

import type { ProofreadFetch } from "./proofread-api"

export const PATH = {
  project: "/openhive/voice/glossary",
  projectWrite: "/openhive/voice/glossary/project",
  global: "/openhive/voice/glossary/global",
  unused: "/openhive/voice/glossary/unused",
  globalUnused: "/openhive/voice/glossary/global/unused",
  cleanup: "/openhive/voice/glossary/cleanup",
  restore: "/openhive/voice/glossary/restore",
} as const

export const TIMEOUT_MS = 15_000

export interface GlossaryLimits {
  global: number
  project: number
  effective: number
  termMin: number
  termMax: number
}

export interface GlossaryCounts {
  project: number
  global: number
  effective: number
}

export interface GlossarySnapshot {
  projectId: string
  project: string[]
  global: string[]
  effective: string[]
  limits: GlossaryLimits
  counts: GlossaryCounts
  canManageProject: boolean
  canManageGlobal: boolean
}

export interface GlobalGlossaryLimits {
  global: number
  termMin: number
  termMax: number
}

export interface GlobalGlossaryCounts {
  global: number
}

export interface GlobalGlossarySnapshot {
  global: string[]
  limits: GlobalGlossaryLimits
  counts: GlobalGlossaryCounts
  canManageGlobal: boolean
}

export interface GlossaryUsageTerm {
  term: string
  matchCount: number
  lastMatchedAt: number | null
  timeCreated: number
}

export interface ProjectUnusedGlossarySnapshot {
  projectId: string
  days: number
  terms: GlossaryUsageTerm[]
}

export interface GlobalUnusedGlossarySnapshot {
  days: number
  terms: GlossaryUsageTerm[]
}

export interface GlossaryMutationInput {
  scope: "project" | "global"
  projectId?: string
  terms: readonly string[]
}

export interface GlossaryCleanupResult {
  scope: "project" | "global"
  cleaned: string[]
}

export interface GlossaryRestoreResult {
  scope: "project" | "global"
  restored: string[]
}

export type GlossaryResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "failed"; readonly status?: number; readonly error?: string; readonly code?: string }

export interface GlossaryApi {
  project(projectId: string): Promise<GlossaryResult<GlossarySnapshot>>
  saveProject(projectId: string, terms: readonly string[]): Promise<GlossaryResult<GlossarySnapshot>>
  global(): Promise<GlossaryResult<GlobalGlossarySnapshot>>
  saveGlobal(terms: readonly string[]): Promise<GlossaryResult<GlobalGlossarySnapshot>>
  unusedProject(projectId: string, days?: number): Promise<GlossaryResult<ProjectUnusedGlossarySnapshot>>
  unusedGlobal(days?: number): Promise<GlossaryResult<GlobalUnusedGlossarySnapshot>>
  cleanup(input: GlossaryMutationInput): Promise<GlossaryResult<GlossaryCleanupResult>>
  restore(input: GlossaryMutationInput): Promise<GlossaryResult<GlossaryRestoreResult>>
}

type 失败 = { readonly kind: "failed"; readonly status?: number; readonly error?: string; readonly code?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function 只含约定键(record: Record<string, unknown>, 允许: readonly string[]): boolean {
  return Object.keys(record).every((key) => 允许.includes(key))
}

const 项目快照键 = [
  "projectId",
  "project",
  "global",
  "effective",
  "limits",
  "counts",
  "canManageProject",
  "canManageGlobal",
] as const
const 项目limits键 = ["global", "project", "effective", "termMin", "termMax"] as const
const 项目counts键 = ["project", "global", "effective"] as const
const 全局快照键 = ["global", "limits", "counts", "canManageGlobal"] as const
const 全局limits键 = ["global", "termMin", "termMax"] as const
const 全局counts键 = ["global"] as const

function 解析项目快照(value: unknown): GlossarySnapshot | undefined {
  if (!isRecord(value) || !只含约定键(value, 项目快照键)) return undefined
  const projectId = value["projectId"]
  const project = value["project"]
  const global = value["global"]
  const effective = value["effective"]
  const limits = value["limits"]
  const counts = value["counts"]
  const canManageProject = value["canManageProject"]
  const canManageGlobal = value["canManageGlobal"]

  if (typeof projectId !== "string") return undefined
  if (!isStringArray(project) || !isStringArray(global) || !isStringArray(effective)) return undefined
  if (typeof canManageProject !== "boolean" || typeof canManageGlobal !== "boolean") return undefined

  if (!isRecord(limits) || !只含约定键(limits, 项目limits键)) return undefined
  const limitGlobal = limits["global"]
  const limitProject = limits["project"]
  const limitEffective = limits["effective"]
  const termMin = limits["termMin"]
  const termMax = limits["termMax"]
  if (
    !isNumber(limitGlobal) ||
    !isNumber(limitProject) ||
    !isNumber(limitEffective) ||
    !isNumber(termMin) ||
    !isNumber(termMax)
  ) {
    return undefined
  }

  if (!isRecord(counts) || !只含约定键(counts, 项目counts键)) return undefined
  const countProject = counts["project"]
  const countGlobal = counts["global"]
  const countEffective = counts["effective"]
  if (!isNumber(countProject) || !isNumber(countGlobal) || !isNumber(countEffective)) return undefined

  return {
    projectId,
    project: [...project],
    global: [...global],
    effective: [...effective],
    limits: {
      global: limitGlobal,
      project: limitProject,
      effective: limitEffective,
      termMin,
      termMax,
    },
    counts: {
      project: countProject,
      global: countGlobal,
      effective: countEffective,
    },
    canManageProject,
    canManageGlobal,
  }
}

function 解析全局快照(value: unknown): GlobalGlossarySnapshot | undefined {
  if (!isRecord(value) || !只含约定键(value, 全局快照键)) return undefined
  const global = value["global"]
  const limits = value["limits"]
  const counts = value["counts"]
  const canManageGlobal = value["canManageGlobal"]

  if (!isStringArray(global)) return undefined
  if (typeof canManageGlobal !== "boolean") return undefined

  if (!isRecord(limits) || !只含约定键(limits, 全局limits键)) return undefined
  const limitGlobal = limits["global"]
  const termMin = limits["termMin"]
  const termMax = limits["termMax"]
  if (!isNumber(limitGlobal) || !isNumber(termMin) || !isNumber(termMax)) return undefined

  if (!isRecord(counts) || !只含约定键(counts, 全局counts键)) return undefined
  const countGlobal = counts["global"]
  if (!isNumber(countGlobal)) return undefined

  return {
    global: [...global],
    limits: { global: limitGlobal, termMin, termMax },
    counts: { global: countGlobal },
    canManageGlobal,
  }
}

const 用法项键 = ["term", "matchCount", "lastMatchedAt", "timeCreated"] as const
const 项目未用键 = ["projectId", "days", "terms"] as const
const 全局未用键 = ["days", "terms"] as const
const 清理结果键 = ["scope", "cleaned"] as const
const 恢复结果键 = ["scope", "restored"] as const

function 解析用法项(value: unknown): GlossaryUsageTerm | undefined {
  if (!isRecord(value) || !只含约定键(value, 用法项键)) return undefined
  const term = value["term"]
  const matchCount = value["matchCount"]
  const lastMatchedAt = value["lastMatchedAt"]
  const timeCreated = value["timeCreated"]
  if (typeof term !== "string") return undefined
  if (!isNumber(matchCount) || !isNumber(timeCreated)) return undefined
  if (lastMatchedAt !== null && !isNumber(lastMatchedAt)) return undefined
  return { term, matchCount, lastMatchedAt, timeCreated }
}

function 解析用法项数组(value: unknown): GlossaryUsageTerm[] | undefined {
  if (!Array.isArray(value)) return undefined
  const terms: GlossaryUsageTerm[] = []
  for (const item of value) {
    const parsed = 解析用法项(item)
    if (parsed === undefined) return undefined
    terms.push(parsed)
  }
  return terms
}

function 解析项目未用(value: unknown): ProjectUnusedGlossarySnapshot | undefined {
  if (!isRecord(value) || !只含约定键(value, 项目未用键)) return undefined
  const projectId = value["projectId"]
  const days = value["days"]
  const terms = 解析用法项数组(value["terms"])
  if (typeof projectId !== "string" || !isNumber(days) || terms === undefined) return undefined
  return { projectId, days, terms }
}

function 解析全局未用(value: unknown): GlobalUnusedGlossarySnapshot | undefined {
  if (!isRecord(value) || !只含约定键(value, 全局未用键)) return undefined
  const days = value["days"]
  const terms = 解析用法项数组(value["terms"])
  if (!isNumber(days) || terms === undefined) return undefined
  return { days, terms }
}

function 解析清理结果(value: unknown): GlossaryCleanupResult | undefined {
  if (!isRecord(value) || !只含约定键(value, 清理结果键)) return undefined
  const scope = value["scope"]
  const terms = value["cleaned"]
  if (scope !== "project" && scope !== "global") return undefined
  if (!isStringArray(terms)) return undefined
  return { scope, cleaned: [...terms] }
}

function 解析恢复结果(value: unknown): GlossaryRestoreResult | undefined {
  if (!isRecord(value) || !只含约定键(value, 恢复结果键)) return undefined
  const scope = value["scope"]
  const terms = value["restored"]
  if (scope !== "project" && scope !== "global") return undefined
  if (!isStringArray(terms)) return undefined
  return { scope, restored: [...terms] }
}

/** 只取服务端安全文案 `error` / `code`；响应原始正文与词条原文一律不进失败结果。 */
function 解析错误(status: number, body: unknown): 失败 {
  const 结果: { kind: "failed"; status: number; error?: string; code?: string } = { kind: "failed", status }
  if (!isRecord(body)) return 结果
  const error = body["error"]
  const code = body["code"]
  if (typeof error === "string") 结果.error = error
  if (typeof code === "string") 结果.code = code
  return 结果
}

type 应答结果 =
  | { readonly ok: true; readonly status: number; readonly body: unknown; readonly 正文可读: boolean }
  | { readonly ok: false; readonly status: number; readonly body: unknown }
  | undefined

async function 发出(
  send: ProofreadFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<应答结果> {
  const 控制器 = new AbortController()
  let 定时器: ReturnType<typeof setTimeout> | undefined
  const 超时 = new Promise<never>((_, reject) => {
    定时器 = setTimeout(() => {
      控制器.abort()
      reject(new Error("glossary timeout"))
    }, timeoutMs)
  })

  try {
    const response = await Promise.race([
      send(url, {
        ...init,
        credentials: "same-origin",
        signal: 控制器.signal,
      }),
      超时,
    ])
    if (!response.ok) {
      let body: unknown
      try {
        body = await Promise.race([response.json(), 超时])
      } catch {
        body = undefined
      }
      return { ok: false, status: response.status, body }
    }
    try {
      const body = await Promise.race([response.json(), 超时])
      return { ok: true, status: response.status, body, 正文可读: true }
    } catch {
      return { ok: true, status: response.status, body: undefined, 正文可读: false }
    }
  } catch {
    return undefined
  } finally {
    clearTimeout(定时器)
  }
}

async function 取快照<T>(
  send: ProofreadFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parse: (body: unknown) => T | undefined,
): Promise<GlossaryResult<T>> {
  const 应答 = await 发出(send, url, init, timeoutMs)
  if (!应答) return { kind: "failed" }
  if (!应答.ok) return 解析错误(应答.status, 应答.body)
  if (!应答.正文可读) return { kind: "failed", status: 应答.status }
  const value = parse(应答.body)
  if (!value) return { kind: "failed", status: 应答.status }
  return { kind: "ok", value }
}

const jsonInit = (method: "PUT" | "POST", body: Record<string, unknown>): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

/** 建一份客户端。`send` 省略 = 真实 `fetch`；测试注入替身。 */
export function createGlossaryApi(
  send: ProofreadFetch = (input, init) => fetch(input, init),
  timeoutMs = TIMEOUT_MS,
): GlossaryApi {
  return {
    project(projectId) {
      const url = `${PATH.project}?projectId=${encodeURIComponent(projectId)}`
      return 取快照(send, url, { method: "GET" }, timeoutMs, 解析项目快照)
    },

    saveProject(projectId, terms) {
      return 取快照(
        send,
        PATH.projectWrite,
        jsonInit("PUT", { projectId, terms: [...terms] }),
        timeoutMs,
        解析项目快照,
      )
    },

    global() {
      return 取快照(send, PATH.global, { method: "GET" }, timeoutMs, 解析全局快照)
    },

    saveGlobal(terms) {
      return 取快照(send, PATH.global, jsonInit("PUT", { terms: [...terms] }), timeoutMs, 解析全局快照)
    },

    unusedProject(projectId, days) {
      const query = `projectId=${encodeURIComponent(projectId)}${days === undefined ? "" : `&days=${days}`}`
      return 取快照(send, `${PATH.unused}?${query}`, { method: "GET" }, timeoutMs, 解析项目未用)
    },

    unusedGlobal(days) {
      const url = days === undefined ? PATH.globalUnused : `${PATH.globalUnused}?days=${days}`
      return 取快照(send, url, { method: "GET" }, timeoutMs, 解析全局未用)
    },

    cleanup(input) {
      const body: Record<string, unknown> = {
        scope: input.scope,
        ...(input.scope === "project" && input.projectId !== undefined ? { projectId: input.projectId } : {}),
        terms: [...input.terms],
      }
      return 取快照(send, PATH.cleanup, jsonInit("POST", body), timeoutMs, 解析清理结果)
    },

    restore(input) {
      const body: Record<string, unknown> = {
        scope: input.scope,
        ...(input.scope === "project" && input.projectId !== undefined ? { projectId: input.projectId } : {}),
        terms: [...input.terms],
      }
      return 取快照(send, PATH.restore, jsonInit("POST", body), timeoutMs, 解析恢复结果)
    },
  }
}
