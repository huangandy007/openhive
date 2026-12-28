/**
 * 032-voice-glossary · 语音专有名词表 HTTP 出口（T006；后续 T007/T011 在此扩展）。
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

import { VOICE_GLOSSARY_LIMITS, listGlobalVoiceGlossary, listVoiceGlossary } from "@opencode-ai/auth/voice-glossary"
import { Database } from "@opencode-ai/core/database/database"
import { User } from "@opencode-ai/core/user"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { 过门, type Deps } from "./case-ui-routes"
import { OpenhivePg } from "./pg"
import { 成员角色 } from "./project-actor"
import { 合并快照词表 } from "./voice-glossary-store"

export const PREFIX = "/openhive/voice"

export const PATH = {
  /** `GET /openhive/voice/glossary?projectId=...`：项目词表快照（T006）。 */
  projectGlossary: `${PREFIX}/glossary`,
  /** `PUT /openhive/voice/glossary/project`：替换项目词表（T007）。 */
  projectWrite: `${PREFIX}/glossary/project`,
  /** `GET/PUT /openhive/voice/glossary/global`：全局默认表（T011）。 */
  global: `${PREFIX}/glossary/global`,
} as const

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

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const database = yield* Database.Service
    const deps: Deps = { pg: openhivePg.pg, database }
    yield* router.add("GET", PATH.projectGlossary, (request) => handleProjectGlossary(request, deps))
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
    const 角色 = yield* 成员角色({ pg: deps.pg(), database: deps.database }, 门.user.id, pid)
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
        role: 角色,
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
