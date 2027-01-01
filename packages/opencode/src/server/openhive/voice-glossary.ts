/**
 * 032-voice-glossary · 语音专有名词表 HTTP 出口（T006 项目读取；T007 项目保存；T011 全局读取/保存）。
 *
 * 契约见 `docs/superpowers/specs/032-voice-glossary/contracts/glossary-http.md`。
 * 本文件只做「身份 → 项目权限门 → 读库 → 组快照」：
 * - 身份：`User.Service`（请求期 `serviceOption`），未登录直接回 JSON
 *   `{error:"unauthorized", code:"unauthorized"}`（在 `过门` 之前，保证新路由统一形状）；
 * - 权限：复用 `case-ui-routes.ts` 的 `过门`（含老项目属主 fallback，`#002-06` 判据只有一份）；
 * - 角色：复用 `project-actor.ts` 的 `成员角色` 确认 `canManageProject = role === "owner"`；
 * - 合并：复用 `voice-glossary-store.ts` 的 `合并快照词表`（不复制第二套规范化/去重逻辑）；
 * - 词条原文永不进日志/错误消息（FR-007）；DB/服务异常统一 500 `internal_error`。
 */

export * as OpenhiveVoiceGlossary from "./voice-glossary"

import {
  VOICE_GLOSSARY_LIMITS,
  VOICE_GLOSSARY_UNUSED_DAYS,
  listGlobalVoiceGlossary,
  listUnusedVoiceGlossary,
  listVoiceGlossary,
  normalizeVoiceGlossaryTerms,
  replaceVoiceGlossaryTerms,
  restoreVoiceGlossaryTerms,
  softDeleteVoiceGlossaryTerms,
  type MutateVoiceGlossaryTermsInput,
} from "@opencode-ai/auth/voice-glossary"
import { pgErrorCode } from "@opencode-ai/auth/pg-errors"
import { nowSeconds } from "@opencode-ai/auth/time"
import { Database } from "@opencode-ai/core/database/database"
import { User } from "@opencode-ai/core/user"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { inTransaction } from "./case-store"
import { 过门, type Deps } from "./case-ui-routes"
import { OpenhivePg } from "./pg"
import { 合并快照词表 } from "./voice-glossary-store"

export const PREFIX = "/openhive/voice"

export const PATH = {
  /** `GET /openhive/voice/glossary?projectId=...`：项目词表快照（T006）。 */
  projectGlossary: `${PREFIX}/glossary`,
  /** `PUT /openhive/voice/glossary/project`：替换项目词表（T007）。 */
  projectWrite: `${PREFIX}/glossary/project`,
  /** `GET/PUT /openhive/voice/glossary/global`：全局默认表（T011）。 */
  global: `${PREFIX}/glossary/global`,
  /** `GET /openhive/voice/glossary/unused?projectId=...&days=90`：90 天未命中项目词条。 */
  unused: `${PREFIX}/glossary/unused`,
  /** `GET /openhive/voice/glossary/global/unused?days=90`：90 天未命中全局词条（仅管理员）。 */
  globalUnused: `${PREFIX}/glossary/global/unused`,
  /** `POST /openhive/voice/glossary/cleanup`：软删除未命中词条（属主/管理员）。 */
  cleanup: `${PREFIX}/glossary/cleanup`,
  /** `POST /openhive/voice/glossary/restore`：恢复软删除词条（属主/管理员）。 */
  restore: `${PREFIX}/glossary/restore`,
} as const

/** 未命中清理的允许窗口上限（天）；防止异常大值/非整数参数。 */
const MAX_UNUSED_DAYS = 3650

function 解析天数(searchParams: URLSearchParams): number | undefined {
  const raw = searchParams.get("days")
  if (raw === null || raw === "") return VOICE_GLOSSARY_UNUSED_DAYS
  if (!/^\d+$/.test(raw)) return undefined
  const days = Number(raw)
  if (!Number.isInteger(days) || days < 1 || days > MAX_UNUSED_DAYS) return undefined
  return days
}

/** HTTP 契约的 `GlossarySnapshot`（`contracts/glossary-http.md` §2，字段与顺序固定）。 */
export interface GlossarySnapshot {
  readonly projectId: string
  readonly project: string[]
  readonly global: string[]
  readonly effective: string[]
  readonly limits: {
    readonly global: number
    readonly project: number
    readonly effective: number
    readonly termMin: number
    readonly termMax: number
  }
  readonly counts: {
    readonly project: number
    readonly global: number
    readonly effective: number
  }
  readonly canManageProject: boolean
  readonly canManageGlobal: boolean
}

/** HTTP 契约的 `GlobalGlossarySnapshot`（`contracts/glossary-http.md` §2，字段与顺序固定）。 */
export interface GlobalGlossarySnapshot {
  readonly global: string[]
  readonly limits: {
    readonly global: number
    readonly termMin: number
    readonly termMax: number
  }
  readonly counts: {
    readonly global: number
  }
  readonly canManageGlobal: boolean
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const database = yield* Database.Service
    const deps: Deps = { pg: openhivePg.pg, database }
    yield* router.add("GET", PATH.projectGlossary, (request) => handleProjectGlossary(request, deps))
    yield* router.add("PUT", PATH.projectWrite, (request) => handleProjectWrite(request, deps))
    yield* router.add("GET", PATH.global, () => handleGlobalGlossary(deps))
    yield* router.add("PUT", PATH.global, (request) => handleGlobalWrite(request, deps))
    yield* router.add("GET", PATH.unused, (request) => handleProjectUnused(request, deps))
    yield* router.add("GET", PATH.globalUnused, (request) => handleGlobalUnused(request, deps))
    yield* router.add("POST", PATH.cleanup, (request) => handleGlossaryMutation(request, deps, "cleanup"))
    yield* router.add("POST", PATH.restore, (request) => handleGlossaryMutation(request, deps, "restore"))
  }),
)

function ok(value: unknown) {
  return HttpServerResponse.jsonUnsafe(value, { status: 200 })
}

function fail(status: number, error: string, code?: string) {
  return HttpServerResponse.jsonUnsafe(code === undefined ? { error } : { error, code }, { status })
}

/** 新路由的未登录响应统一为 JSON（`contracts/glossary-http.md` §4）。 */
function unauthorized() {
  return fail(401, "unauthorized", "unauthorized")
}

const 身份 = Effect.serviceOption(User.Service)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 体不是 JSON 对象 ⇒ `undefined`（同 `case-ui-routes.ts` 的 `读体`；私有小工具各留一份）。 */
function 读体(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({ onFailure: () => undefined, onSuccess: (value: unknown) => (isRecord(value) ? value : undefined) }),
  )
}

/**
 * 并发/约束类 SQLSTATE 映射 409 `constraint_conflict`：
 * - 23505 唯一约束（并发写入撞唯一索引）、23514 CHECK 违例（约束兜底拒绝）；
 * - 40001 序列化失败、40P01 死锁、55P03 锁不可用（可重试的事务冲突）。
 * 其余 23xxx（如 23503 外键、23502 NOT NULL）属服务端内部数据/完整性问题 ⇒ 500 `internal_error`。
 */
function 是约束冲突(sqlState: string | undefined): boolean {
  if (sqlState === undefined) return false
  return sqlState === "23505" || sqlState === "23514" || sqlState === "40001" || sqlState === "40P01" || sqlState === "55P03"
}

type 词条规范化失败 = Extract<ReturnType<typeof normalizeVoiceGlossaryTerms>, { readonly ok: false }>

/** 词条校验失败响应（项目/全局共用；错误体绝不携带词条原文，FR-007）。 */
function 词条校验失败响应(规范化: 词条规范化失败, 超限文案: string) {
  if (规范化.code === "invalid_term") {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "词条不合法",
        code: "invalid_term",
        ...(规范化.index === undefined ? {} : { index: 规范化.index }),
      },
      { status: 400 },
    )
  }
  if (规范化.code === "too_many_terms") return fail(409, 超限文案, "too_many_terms")
  return fail(400, "词条列表格式非法", "bad_request")
}

/** 由两层词条与角色/管理员标记组装严格 `GlossarySnapshot`（不添加未约定字段）。 */
function 建项目快照(input: {
  readonly projectId: string
  readonly project: readonly string[]
  readonly global: readonly string[]
  readonly role: string | undefined
  readonly isAdmin: boolean
}): GlossarySnapshot {
  const project = [...input.project]
  const global = [...input.global]
  const effective = 合并快照词表({ project, global })
  return {
    projectId: input.projectId,
    project,
    global,
    effective,
    limits: {
      global: VOICE_GLOSSARY_LIMITS.global,
      project: VOICE_GLOSSARY_LIMITS.project,
      effective: VOICE_GLOSSARY_LIMITS.effective,
      termMin: VOICE_GLOSSARY_LIMITS.termMin,
      termMax: VOICE_GLOSSARY_LIMITS.termMax,
    },
    counts: {
      project: project.length,
      global: global.length,
      effective: effective.length,
    },
    canManageProject: input.role === "owner",
    canManageGlobal: input.isAdmin,
  }
}

/** 由全局词条与管理员标记组装严格 `GlobalGlossarySnapshot`（不添加未约定字段）。 */
function 建全局快照(input: { readonly global: readonly string[]; readonly isAdmin: boolean }): GlobalGlossarySnapshot {
  const global = [...input.global]
  return {
    global,
    limits: {
      global: VOICE_GLOSSARY_LIMITS.global,
      termMin: VOICE_GLOSSARY_LIMITS.termMin,
      termMax: VOICE_GLOSSARY_LIMITS.termMax,
    },
    counts: { global: global.length },
    canManageGlobal: input.isAdmin,
  }
}

function handleProjectGlossary(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    // 身份最先：未登录即使缺 projectId 也回 401，且是统一 JSON（R51 / 契约 §4）。
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const 参数 = new URL(request.url, "http://localhost").searchParams
    const projectId = 参数.get("projectId")
    // `过门` 负责 projectId 安全路径段校验（缺失/非法 400）、成员判定（非成员 403）与既有文案。
    const 门 = yield* 过门(deps, projectId, { 已知身份: 用户.value })
    if (HttpServerResponse.isHttpServerResponse(门)) return 门

    const pid = projectId!
    // `过门` 已做过成员判定并带回角色（不再重复查一次成员名册 / 每用户库）。
    const 读取 = yield* Effect.promise(async () => {
      const [project, global] = await Promise.all([
        listVoiceGlossary(deps.pg(), pid),
        listGlobalVoiceGlossary(deps.pg()),
      ])
      return { project, global }
    })

    return ok(
      建项目快照({
        projectId: pid,
        project: 读取.project,
        global: 读取.global,
        role: 门.角色,
        isAdmin: 门.user.isAdmin,
      }),
    )
  }).pipe(
    // 任何 DB/服务异常 ⇒ 统一 500 `internal_error`，不返回 SQL/词条原文；
    // 日志只记 operation（Drizzle 错误消息可能内联 SQL 参数，绝不打印）。
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 读取项目词表失败", { operation: "get_snapshot" })
        return fail(500, "读取专有名词表失败", "internal_error")
      }),
    ),
  )
}

type 保存项目词表结果 =
  | { readonly ok: true; readonly project: string[]; readonly global: string[] }
  | { readonly ok: false; readonly conflict: boolean; readonly sqlState: string | undefined }

/**
 * `PUT /openhive/voice/glossary/project`：整表替换项目词表（T007）。
 *
 * 次序（`contracts/glossary-http.md` §3.2，`#004-09`）：身份 401 → 读体/形状 400 →
 * `过门(...,{要属主:true})` 400/403（**先于**词条规范化）→ T002 normalize（400/409）→
 * `inTransaction` + T003 原子替换（409 约束冲突 / 500 内部错误，失败整事务回滚）→ 读最新快照。
 * 错误与日志不带词条原文/SQL（FR-007）。
 */
function handleProjectWrite(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const projectId = body["projectId"]
    if (typeof projectId !== "string") return fail(400, "projectId 必填", "bad_request")
    const terms = body["terms"]
    if (!Array.isArray(terms) || !terms.every((项: unknown) => typeof 项 === "string")) {
      return fail(400, "terms 必须是字符串数组", "bad_request")
    }

    const 门 = yield* 过门(deps, projectId, {
      已知身份: 用户.value,
      要属主: true,
      属主拒绝文案: "只有项目属主能维护专有名词表",
    })
    if (HttpServerResponse.isHttpServerResponse(门)) return 门

    // 显式传项目上限（不依赖 normalize 默认的 effective 上限）。
    const 规范化 = normalizeVoiceGlossaryTerms(terms, VOICE_GLOSSARY_LIMITS.project)
    if (!规范化.ok) {
      return 词条校验失败响应(规范化, `项目专有名词表最多 ${VOICE_GLOSSARY_LIMITS.project} 条`)
    }

    const pid = projectId
    const 结果 = yield* Effect.promise(async (): Promise<保存项目词表结果> => {
      try {
        await inTransaction(deps.pg(), (tx) =>
          replaceVoiceGlossaryTerms(tx, {
            scope: "project",
            projectId: pid,
            terms: 规范化.terms,
            userId: 门.user.id,
            now: nowSeconds(),
          }),
        )
      } catch (错误) {
        const sqlState = pgErrorCode(错误)
        return { ok: false, conflict: 是约束冲突(sqlState), sqlState }
      }
      const [project, global] = await Promise.all([
        listVoiceGlossary(deps.pg(), pid),
        listGlobalVoiceGlossary(deps.pg()),
      ])
      return { ok: true, project, global }
    })

    if (!结果.ok) {
      if (结果.conflict) {
        console.warn("[openhive-voice-glossary] 保存项目词表冲突", {
          operation: "put_project_glossary",
          projectId: pid,
          sqlState: 结果.sqlState,
        })
        return fail(409, "词表保存冲突，请重新读取后重试", "constraint_conflict")
      }
      console.warn("[openhive-voice-glossary] 保存项目词表失败", {
        operation: "put_project_glossary",
        projectId: pid,
        sqlState: 结果.sqlState,
      })
      return fail(500, "保存专有名词表失败", "internal_error")
    }

    return ok(
      建项目快照({
        projectId: pid,
        project: 结果.project,
        global: 结果.global,
        // `过门` 的 `要属主: true` 分支只在 role === "owner" 时放行（含老项目属主 fallback）。
        role: "owner",
        isAdmin: 门.user.isAdmin,
      }),
    )
  }).pipe(
    // 过门/读回等未预期异常 ⇒ 统一 500 `internal_error`，日志只记 operation。
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 保存项目词表失败", { operation: "put_project_glossary" })
        return fail(500, "保存专有名词表失败", "internal_error")
      }),
    ),
  )
}

/** `GET /openhive/voice/glossary/global`：任何已登录用户读取全局默认表（T011）。 */
function handleGlobalGlossary(deps: Deps) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const global = yield* Effect.promise(() => listGlobalVoiceGlossary(deps.pg()))
    return ok(建全局快照({ global, isAdmin: 用户.value.isAdmin }))
  }).pipe(
    // 任何 DB/服务异常 ⇒ 统一 500 `internal_error`，不返回 SQL/词条原文；
    // 日志只记 operation（Drizzle 错误消息可能内联 SQL 参数，绝不打印）。
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 读取全局词表失败", { operation: "get_global_glossary" })
        return fail(500, "读取专有名词表失败", "internal_error")
      }),
    ),
  )
}

type 保存全局词表结果 =
  | { readonly ok: true; readonly global: string[] }
  | { readonly ok: false; readonly conflict: boolean; readonly sqlState: string | undefined }

/**
 * `PUT /openhive/voice/glossary/global`：整表替换全局默认表（T011）。
 *
 * 次序（`contracts/glossary-http.md` §3.4，`#004-09`）：身份 401 → 读体/形状 400 →
 * `user.isAdmin !== true` 403（**先于**词条规范化）→ T002 normalize（显式 global 上限 300，
 * 400/409）→ `inTransaction` + T003 原子替换（409 约束冲突 / 500 内部错误，失败整事务回滚）
 * → 读最新全局快照。错误与日志不带词条原文/SQL（FR-007）。
 */
function handleGlobalWrite(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const terms = body["terms"]
    if (!Array.isArray(terms) || !terms.every((项: unknown) => typeof 项 === "string")) {
      return fail(400, "terms 必须是字符串数组", "bad_request")
    }

    if (!用户.value.isAdmin) {
      return fail(403, "只有系统管理员能维护全局专有名词表", "forbidden")
    }

    // 显式传全局上限 100（不依赖 normalize 默认的 effective 上限 200）。
    const 规范化 = normalizeVoiceGlossaryTerms(terms, VOICE_GLOSSARY_LIMITS.global)
    if (!规范化.ok) {
      return 词条校验失败响应(规范化, `全局专有名词表最多 ${VOICE_GLOSSARY_LIMITS.global} 条`)
    }

    const 结果 = yield* Effect.promise(async (): Promise<保存全局词表结果> => {
      try {
        await inTransaction(deps.pg(), (tx) =>
          replaceVoiceGlossaryTerms(tx, {
            scope: "global",
            terms: 规范化.terms,
            userId: 用户.value.id,
            now: nowSeconds(),
          }),
        )
      } catch (错误) {
        const sqlState = pgErrorCode(错误)
        return { ok: false, conflict: 是约束冲突(sqlState), sqlState }
      }
      const global = await listGlobalVoiceGlossary(deps.pg())
      return { ok: true, global }
    })

    if (!结果.ok) {
      if (结果.conflict) {
        console.warn("[openhive-voice-glossary] 保存全局词表冲突", {
          operation: "put_global_glossary",
          sqlState: 结果.sqlState,
        })
        return fail(409, "词表保存冲突，请重新读取后重试", "constraint_conflict")
      }
      console.warn("[openhive-voice-glossary] 保存全局词表失败", {
        operation: "put_global_glossary",
        sqlState: 结果.sqlState,
      })
      return fail(500, "保存专有名词表失败", "internal_error")
    }

    return ok(建全局快照({ global: 结果.global, isAdmin: 用户.value.isAdmin }))
  }).pipe(
    // 读回等未预期异常 ⇒ 统一 500 `internal_error`，日志只记 operation。
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 保存全局词表失败", { operation: "put_global_glossary" })
        return fail(500, "保存专有名词表失败", "internal_error")
      }),
    ),
  )
}

/** `GET /openhive/voice/glossary/unused`：项目成员可读的 90 天未命中词条列表。 */
function handleProjectUnused(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const 参数 = new URL(request.url, "http://localhost").searchParams
    const projectId = 参数.get("projectId")
    const days = 解析天数(参数)
    const 门 = yield* 过门(deps, projectId, { 已知身份: 用户.value })
    if (HttpServerResponse.isHttpServerResponse(门)) return 门
    if (days === undefined) return fail(400, "days 必须是 1–3650 的整数", "bad_request")

    const pid = projectId!
    const terms = yield* Effect.promise(() =>
      listUnusedVoiceGlossary(deps.pg(), {
        scope: "project",
        projectId: pid,
        days,
        now: nowSeconds(),
      }),
    )
    return ok({ projectId: pid, days, terms })
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 读取项目未命中词表失败", { operation: "get_project_unused" })
        return fail(500, "读取专有名词表失败", "internal_error")
      }),
    ),
  )
}

/** `GET /openhive/voice/glossary/global/unused`：仅系统管理员可读的 90 天未命中全局词条。 */
function handleGlobalUnused(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()
    if (!用户.value.isAdmin) return fail(403, "只有系统管理员能维护全局专有名词表", "forbidden")

    const 参数 = new URL(request.url, "http://localhost").searchParams
    const days = 解析天数(参数)
    if (days === undefined) return fail(400, "days 必须是 1–3650 的整数", "bad_request")

    const terms = yield* Effect.promise(() =>
      listUnusedVoiceGlossary(deps.pg(), { scope: "global", days, now: nowSeconds() }),
    )
    return ok({ days, terms })
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 读取全局未命中词表失败", { operation: "get_global_unused" })
        return fail(500, "读取专有名词表失败", "internal_error")
      }),
    ),
  )
}

type 词表变更动作 = "cleanup" | "restore"

type 词表变更结果 =
  | { readonly ok: true; readonly scope: "global" | "project"; readonly terms: string[] }
  | { readonly ok: false; readonly sqlState: string | undefined }

/**
 * `POST /openhive/voice/glossary/cleanup | restore`：软删除/恢复未命中词条。
 *
 * 次序：身份 401 → 读体与形状 400 → 权限门（项目属主 / 系统管理员）403 → 词条规范化 400/409
 * → `inTransaction` 内软删除/恢复（`time_deleted` 标记，可恢复）→ 返回 `{scope, cleaned|restored}`。
 * 错误与日志不带词条原文。
 */
function handleGlossaryMutation(
  request: HttpServerRequest.HttpServerRequest,
  deps: Deps,
  action: 词表变更动作,
) {
  return Effect.gen(function* () {
    const 用户 = yield* 身份
    if (Option.isNone(用户)) return unauthorized()

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const scope = body["scope"]
    if (scope !== "global" && scope !== "project") return fail(400, "scope 必须是 global 或 project", "bad_request")
    const rawProjectId = body["projectId"]
    let projectId: string | null = null
    if (scope === "project") {
      if (typeof rawProjectId !== "string" || rawProjectId.trim() === "") {
        return fail(400, "projectId 必填", "bad_request")
      }
      projectId = rawProjectId
    } else if (rawProjectId !== undefined && rawProjectId !== null) {
      return fail(400, "全局词表不能携带 projectId", "bad_request")
    }
    const rawTerms = body["terms"]
    if (!Array.isArray(rawTerms) || !rawTerms.every((项: unknown) => typeof 项 === "string")) {
      return fail(400, "terms 必须是字符串数组", "bad_request")
    }

    if (scope === "project") {
      const 门 = yield* 过门(deps, projectId ?? "", {
        已知身份: 用户.value,
        要属主: true,
        属主拒绝文案: "只有项目属主能维护专有名词表",
      })
      if (HttpServerResponse.isHttpServerResponse(门)) return 门
    } else if (!用户.value.isAdmin) {
      return fail(403, "只有系统管理员能维护全局专有名词表", "forbidden")
    }

    const limit = scope === "global" ? VOICE_GLOSSARY_LIMITS.global : VOICE_GLOSSARY_LIMITS.project
    const 规范化 = normalizeVoiceGlossaryTerms(rawTerms, limit)
    if (!规范化.ok) {
      return 词条校验失败响应(
        规范化,
        scope === "global" ? `全局专有名词表最多 ${limit} 条` : `项目专有名词表最多 ${limit} 条`,
      )
    }

    const 结果 = yield* Effect.promise(async (): Promise<词表变更结果> => {
      try {
        const terms = await inTransaction(deps.pg(), (tx) => {
          const input: MutateVoiceGlossaryTermsInput = {
            scope,
            ...(scope === "project" ? { projectId } : {}),
            terms: 规范化.terms,
            now: nowSeconds(),
          }
          return action === "cleanup" ? softDeleteVoiceGlossaryTerms(tx, input) : restoreVoiceGlossaryTerms(tx, input)
        })
        return { ok: true, scope, terms }
      } catch (错误) {
        return { ok: false, sqlState: pgErrorCode(错误) }
      }
    })

    if (!结果.ok) {
      console.warn("[openhive-voice-glossary] 词表清理/恢复失败", {
        operation: action === "cleanup" ? "cleanup_glossary" : "restore_glossary",
        scope,
        sqlState: 结果.sqlState,
      })
      return fail(500, action === "cleanup" ? "清理专有名词表失败" : "恢复专有名词表失败", "internal_error")
    }

    return ok(action === "cleanup" ? { scope: 结果.scope, cleaned: 结果.terms } : { scope: 结果.scope, restored: 结果.terms })
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        console.warn("[openhive-voice-glossary] 词表清理/恢复失败", { operation: action })
        return fail(500, action === "cleanup" ? "清理专有名词表失败" : "恢复专有名词表失败", "internal_error")
      }),
    ),
  )
}
