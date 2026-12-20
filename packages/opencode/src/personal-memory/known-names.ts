/**
 * 027 · 个人记忆“已知专名”收集单一出处（`#002-06`）。
 *
 * 工具 `memory_propose` 与后台检查点 worker 共用同一套口径：基础专名 + 会话标题（跳默认标题）
 * + 当前项目名（业务 PG `auth.project_meta`）。项目名读取失败只记固定字段日志并跳过，
 * 不阻断流程；日志绝不含正文/标题/查询内容。
 */

import { Cause, Effect, Exit } from "effect"
import { projectMetaOf } from "@opencode-ai/auth/project-member"
import type { DatabaseConnectionRouting } from "@opencode-ai/core/database/connection-routing"
import { Session } from "@/session/session"
import { scenarioPg } from "./scenario"
import { withSessionRouting, type SessionStateStore } from "./session-state"
import { errorCodeOf, type LogFn } from "./storage"

export const PROJECT_NAME_READ_FAILED_LOG_MESSAGE = "[personal-memory] 项目名称读取失败，已跳过"

export type KnownNamesPg = NonNullable<ReturnType<typeof scenarioPg>>

export interface PersonalMemoryKnownNamesInput {
  readonly baseNames?: readonly string[]
  readonly sessionID: string
  readonly userId: string
  readonly projectId: string | null
  readonly sessions?: SessionStateStore
  /** 构造期捕获的取连接钩子；与 `userId` 同源注入，确保会话标题读取路由到该用户库。 */
  readonly routing?: DatabaseConnectionRouting.Interface
  /** 业务 PG 句柄 getter（路由/worker 已捕获 `OpenhivePg.Service` 时传入）；缺省按 env 构造。 */
  readonly pg?: () => KnownNamesPg | undefined
  readonly env?: Record<string, string | undefined>
  readonly log?: LogFn
}

/** 收集当前会话/项目的已知专名（只本地比对，不落库、不回显）。 */
export function collectPersonalMemoryKnownNames(
  input: PersonalMemoryKnownNamesInput,
): Effect.Effect<readonly string[]> {
  return Effect.gen(function* () {
    const names = new Set<string>()
    const add = (value: unknown): void => {
      if (typeof value !== "string") return
      const trimmed = value.trim()
      if (trimmed.length > 0) names.add(trimmed)
    }
    for (const name of input.baseNames ?? []) add(name)

    if (input.sessions !== undefined) {
      const sessionExit = yield* withSessionRouting(
        input.sessions.get(input.sessionID as any).pipe(Effect.exit),
        {
          userId: input.userId,
          ...(input.routing !== undefined ? { routing: input.routing } : {}),
        },
      )
      if (Exit.isSuccess(sessionExit)) {
        const title = (sessionExit.value as { readonly title?: unknown }).title
        if (typeof title === "string" && !Session.isDefaultTitle(title)) add(title)
      }
    }

    const projectId = input.projectId
    if (projectId !== null) {
      const read = Effect.promise(async () => {
        const pg = input.pg !== undefined ? input.pg() : scenarioPg(input.env ?? process.env)
        if (pg === undefined) return null
        const meta = await projectMetaOf(pg, [projectId])
        return meta.get(projectId)?.name ?? null
      })
      const projectExit = yield* read.pipe(Effect.exit)
      if (Exit.isSuccess(projectExit)) {
        add(projectExit.value)
      } else if (input.log !== undefined) {
        input.log(PROJECT_NAME_READ_FAILED_LOG_MESSAGE, {
          user_id: input.userId,
          session_id: input.sessionID,
          project_id: projectId,
          error_code: errorCodeOf(Cause.squash(projectExit.cause)) ?? "unexpected",
        })
      }
    }
    return [...names]
  })
}
