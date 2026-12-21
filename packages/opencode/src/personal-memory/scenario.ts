/**
 * 027 · 场景标签解析（唯一来源：`auth.project_meta.type`，不可变）。
 *
 * `scenarioTagsOf(projectId)` 是唯一解析口：未来若引入警种等更多标签，只改这一处。
 * 结果按 `projectId` 做进程内缓存；数据库未配置 / 查询失败 / 查不到 / 未知类型一律
 * fail-safe 返回空集（只应用 `global` 作用域的条目），不阻断会话。
 */

import { connect } from "@opencode-ai/auth/db"
import { projectMetaOf } from "@opencode-ai/auth/project-member"
import { SCENARIO_TAGS, type ScenarioTag } from "./constants"
import { isSafePathSegment } from "./paths"

const PG_REQUIRED = ["PG_HOST", "PG_PORT", "PG_USER", "PG_PASSWORD", "PG_DATABASE"] as const

export interface ScenarioOptions {
  /** 测试注入的读源：返回 `project_meta.type` 或 `null`；抛错走 fail-safe。 */
  readonly readProjectType?: (projectId: string) => Promise<string | null>
  /** 默认数据源读取 PG 的环境变量（省略用 `process.env`）。 */
  readonly env?: Record<string, string | undefined>
  /** 自定义缓存 Map（测试隔离用）；省略使用进程级缓存。 */
  readonly cache?: Map<string, readonly ScenarioTag[]>
}

const 进程缓存 = new Map<string, readonly ScenarioTag[]>()

/** 清空进程内场景标签缓存（测试隔离用）。 */
export function clearScenarioTagCache(): void {
  进程缓存.clear()
}

let 连接缓存: { readonly key: string; readonly pg: ReturnType<typeof connect> } | undefined

function 数据库(env: Record<string, string | undefined>): ReturnType<typeof connect> {
  const key = PG_REQUIRED.map((name) => env[name] ?? "").join("|")
  if (连接缓存?.key !== key) 连接缓存 = { key, pg: connect(env) }
  return 连接缓存.pg
}

/**
 * 业务 PG 连接（按 `PG_*` 环境变量缓存）；任一必需项缺失返回 `undefined`。
 * 供同功能模块（归档状态查询等）复用同一连接口径，不各自再拼一套 `PG_REQUIRED`。
 */
export function scenarioPg(env: Record<string, string | undefined> = process.env): ReturnType<typeof connect> | undefined {
  if (PG_REQUIRED.some((name) => !env[name])) return undefined
  return 数据库(env)
}

async function 默认读取(
  projectId: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  const 缺 = PG_REQUIRED.filter((name) => !env[name])
  if (缺.length > 0) throw new Error(`PG 未配置：缺少 ${缺.join(", ")}`)
  const meta = await projectMetaOf(数据库(env), [projectId])
  return meta.get(projectId)?.type ?? null
}

function 是场景标签(value: string): value is ScenarioTag {
  return (SCENARIO_TAGS as readonly string[]).includes(value)
}

/** 由项目类型派生场景标签（唯一来源：`auth.project_meta.type`；未知/缺省为空集）。 */
export function scenarioTagsForType(type: string | null | undefined): readonly ScenarioTag[] {
  return type && 是场景标签(type) ? [type] : []
}

/**
 * 当前项目的场景标签集合（`private` / `shared`）。
 *
 * - 无 projectId / 非法 projectId ⇒ 空集（不查库）；
 * - 缓存命中直接返回，不重复查库；
 * - 查不到 / 未知类型 ⇒ 空集（缓存）；
 * - 读源抛错 / PG 未配置 ⇒ 空集且**不缓存**（下次可恢复）。
 */
export async function scenarioTagsOf(
  projectId: string | null | undefined,
  options: ScenarioOptions = {},
): Promise<readonly ScenarioTag[]> {
  if (!projectId || !isSafePathSegment(projectId)) return []
  const cache = options.cache ?? 进程缓存
  const cached = cache.get(projectId)
  if (cached) return cached

  const reader = options.readProjectType ?? ((id) => 默认读取(id, options.env ?? process.env))
  let type: string | null
  try {
    type = await reader(projectId)
  } catch (error) {
    console.warn(
      "[personal-memory] 场景标签读取失败，按空集处理",
      error instanceof Error ? error.message : error,
    )
    return []
  }

  const tags: readonly ScenarioTag[] = scenarioTagsForType(type)
  cache.set(projectId, tags)
  return tags
}
