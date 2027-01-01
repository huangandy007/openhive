/**
 * 032-voice-glossary · 内核共享词表 resolver（T004/T005，FR-005 / FR-006 / FR-014 / FR-017 / FR-018 / FR-019 / FR-021）。
 *
 * 把「当前请求目录 → 项目 ID → 成员角色 → PG 词表」收成**唯一一份**，供校对/段落/整理与后续
 * 路由复用（`voice-proofread.ts`/`voice-structure.ts` 不再各抄一份 `目录`/`InstanceRef` 解析；
 * 本文件**不** import `voice-proofread.ts`，避免循环依赖）。
 *
 * ## 失败一律 fail-open（不阻塞语音业务，不泄露词条）
 *
 * | 情形 | 返回 |
 * |---|---|
 * | 无实例层 / 实例解析失败 / 取不到 `InstanceRef.project.id` | `{project:[], global:[]}` |
 * | 成员判定抛错/失败（意外故障，不是「非成员」） | `{project:[], global:[]}` |
 * | 项目已解析、用户**不是成员** | `{project:[], global: 全局词}`（全局词登录即可读，项目词不泄露） |
 * | 成员/属主 | `{project: 项目词, global: 全局词}` |
 * | 任一 DB 读取抛错（含读全局失败） | `{project:[], global:[]}`（不返回半截结果） |
 * | 实例引导/成员判定/DB 读取挂起超总时限（`默认解析超时毫秒` = 2500ms） | `{project:[], global:[]}`（有界 fail-open，不阻塞语音接口） |
 *
 * 任何失败都不抛错、不写日志（词条原文永远不进日志/错误，FR-007）。调用方拿到空数组后仍可
 * 沿用旧请求 `glossary` / 环境变量逻辑（FR-021）。
 *
 * ## 项目 ID 的来源与已验证边界（重要）
 *
 * `projectId` 取自 `InstanceRef.project.id`（真实 `ProjectV2.resolve` 优先级：git remote 哈希 →
 * 仓库里 `.git/opencode` 缓存 → root commit）。openhive 的建项目流程（`POST /openhive/project`）
 * 把 UUID 写进 `.git/opencode` 且没有 remote，因此与 `project_member` / `project_ext` 的 id 一致；
 * 该正线（真实 HttpApiApp + 真实 InstanceStore/Project.resolve + 真实 PUT 词表 → 三个语音出口读到词表）
 * 由 `test/server/openhive-voice-glossary-e2e.test.ts` 钉住。⚠️ 若将来给项目目录接 remote，
 * `resolve` 会优先 remote 哈希而绕开缓存 UUID ⇒ 自动项目词表会静默失效；届时必须先改
 * `project.ts` 的边注解或本 resolver（见 `server/openhive/project.ts` 文件头「支点」）。
 *
 * ## 为什么 `read` 返回 `Effect` 而不是 `Promise`
 *
 * `成员角色` 在 PG 名册没有行时会查**调用者自己的**每用户 SQLite（老项目回落），那条查询依赖
 * 请求 fiber 上下文里的 `User` 才能路由到本人库（`LEARNINGS #010-07`：在 async 函数里
 * `Effect.runPromise` 会另起 fiber 丢上下文 ⇒ 退回全局库 ⇒ `no such table: project_ext`）。
 * 因此 `read` 必须在请求 fiber 里 `yield*`，不要在路由外 `Effect.runPromise` 包一层。
 */

export * as OpenhiveVoiceGlossaryStore from "./voice-glossary-store"

import type { ProjectMemberTarget } from "@opencode-ai/auth/project-member"
import {
  listGlobalVoiceGlossary,
  listVoiceGlossary,
  recordVoiceGlossaryMatches,
  VOICE_GLOSSARY_LIMITS,
  type VoiceGlossaryTarget,
} from "@opencode-ai/auth/voice-glossary"
import { nowSeconds } from "@opencode-ai/auth/time"
import { Database } from "@opencode-ai/core/database/database"
import { Effect, Exit, Option } from "effect"
import type { HttpServerRequest } from "effect/unstable/http"
import { InstanceRef } from "@/effect/instance-ref"
import type { InstanceStore } from "@/project/instance-store"
import { OpenhivePg } from "./pg"
import { 成员角色, type 成员角色依赖 } from "./project-actor"

/** PG 句柄的最小形状：读词表（`VoiceGlossaryTarget`）＋ 判成员（`ProjectMemberTarget`）。 */
export type 词表PG句柄 = VoiceGlossaryTarget & ProjectMemberTarget

/** 词表读取结果：两层词条字符串数组（顺序由 T003 的 `list*` SQL 决定）。 */
export interface 词表读取结果 {
  readonly project: string[]
  readonly global: string[]
}

/**
 * 成员角色判定函数形状；生产取 `project-actor.ts` 的 `成员角色`（判据只有一份，`#002-06`）。
 * 收窄成 `unknown` 错误类型只是为了让测试能注入 die/fail。
 */
export type 角色判定 = (
  deps: 成员角色依赖,
  userId: string,
  projectId: string,
) => Effect.Effect<string | undefined, unknown>

/**
 * 自动词表读取的依赖（全部由调用方在层构造期捕获、请求期使用）。
 *
 * - `pg`：转发生产 `OpenhivePg.Interface["pg"]`（**惰性**取客户端，请求期才建连）；
 * - `database`：请求期拿到的 `Database.Service`（每用户库随请求 fiber 身份路由）；
 * - `store`：`Effect.serviceOption(InstanceStore.Service)` 的结果（只挂路由子集的测试可能缺席）；
 * - `判角色`：**仅测试注入接缝**；生产省略即复用共享的 `成员角色`。
 */
export interface 词表读取依赖 {
  readonly pg: () => 词表PG句柄
  readonly database: Database.Interface
  readonly store: Option.Option<InstanceStore.Interface>
  readonly 判角色?: 角色判定
  /** 自动读取的总时限（毫秒）；缺省用 `默认解析超时毫秒`。超时按 fail-open 返回空词表。 */
  readonly 超时毫秒?: number
}

/** 自动词表读取的总时限：实例引导 + 成员判定 + 两次 DB 读（并行）都必须在此内完成。 */
export const 默认解析超时毫秒 = 2500

/** 命中记录输入：把本次请求正文里实际出现的词条累加到命中统计（仅数据库词表）。 */
export interface 词表命中输入 {
  readonly request: HttpServerRequest.HttpServerRequest
  readonly userId: string
  readonly project: readonly string[]
  readonly global: readonly string[]
  readonly text: string
}

/** 路由/校对/结构构造期拿到的读取器：请求期在请求 fiber 里 `yield* read(request, userId)`。 */
export interface 词表读取器 {
  readonly read: (
    request: HttpServerRequest.HttpServerRequest,
    userId: string,
  ) => Effect.Effect<词表读取结果>
  /**
   * 可选：记录本次请求命中的数据库词条（90 天未命中清理依据）。
   * 内部 fail-open（错误/超时都不影响主流程）；测试注入的假读取器可省略。
   */
  readonly 记录命中?: (input: 词表命中输入) => Effect.Effect<void>
}

function 空词表(): 词表读取结果 {
  return { project: [], global: [] }
}

/**
 * 请求落在哪个目录。与既有 `voice-proofread.ts` 的私有 `目录()` **同口径**（T013 改用它，
 * 不再各留一份）：锚定/项目定位中间件已把 `x-opencode-directory` 改写成目标目录。
 *
 * - 没有头 / 空头 ⇒ `process.cwd()`（与上游 `workspace-routing.ts` 的 `defaultDirectory` 同口径）；
 * - 头只能放 ASCII，客户端可能按上游口径编码；解不开就原样用（同 `instance-context.ts` 的 `decode`）。
 */
export function 目录(request: HttpServerRequest.HttpServerRequest): string {
  const raw = request.headers["x-opencode-directory"]
  if (raw === undefined || raw === "") return process.cwd()
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * 按目录解析当前项目词表与全局词表的原始两层（未合并/未截断，合并由 T005 负责）。
 *
 * 流程：`InstanceStore.provide({directory})` 取 `InstanceRef.project.id` ⇒ `成员角色` 判成员
 * ⇒ 成员/属主读项目词 + 全局词；非成员只读全局词；项目词与全局词**并行**查询；整段有总时限。
 * 所有异常按文件头表格 fail-open。
 *
 * **必须在请求 fiber 里 `yield*`**（`database` 的每用户路由依赖请求上下文的 `User`，见文件头）。
 */
function 解析目录项目ID(
  directory: string,
  store: Option.Option<InstanceStore.Interface>,
): Effect.Effect<string | undefined> {
  if (Option.isNone(store)) return Effect.succeed(undefined)
  return store.value
    .provide(
      { directory },
      Effect.gen(function* () {
        const 实例 = yield* InstanceRef
        return 实例?.project?.id
      }),
    )
    .pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
      Effect.map((项目结果) =>
        typeof 项目结果 === "string" && 项目结果 !== "" ? String(项目结果) : undefined,
      ),
    )
}

export function 解析项目词表(
  directory: string,
  userId: string,
  deps: 词表读取依赖,
): Effect.Effect<词表读取结果> {
  return Effect.gen(function* () {
    const projectId = yield* 解析目录项目ID(directory, deps.store)
    if (projectId === undefined) return 空词表()

    const 判角色 = deps.判角色 ?? 成员角色
    const 角色退出 = yield* Effect.exit(
      Effect.suspend(() => 判角色({ pg: deps.pg(), database: deps.database }, userId, projectId)),
    )
    // 判定本身失败（DB/每用户库/意外缺陷）不是「非成员」：按 fail-open 返回空词表。
    if (Exit.isFailure(角色退出)) return 空词表()
    const 角色 = 角色退出.value

    const 读全局 = () =>
      Effect.tryPromise({
        try: async () => listGlobalVoiceGlossary(deps.pg()),
        catch: () => "voice_glossary_global_read_failed" as const,
      })

    if (角色 === undefined) {
      const 全局退出 = yield* Effect.exit(读全局())
      if (Exit.isFailure(全局退出)) return 空词表()
      return { project: [], global: 全局退出.value }
    }

    const 项目读退出 = Effect.exit(
      Effect.tryPromise({
        try: async () => listVoiceGlossary(deps.pg(), projectId),
        catch: () => "voice_glossary_project_read_failed" as const,
      }),
    )
    const [项目读, 全局读] = yield* Effect.all([项目读退出, Effect.exit(读全局())], {
      concurrency: "unbounded",
    })
    if (Exit.isFailure(项目读)) return 空词表()
    if (Exit.isFailure(全局读)) return 空词表()
    return { project: 项目读.value, global: 全局读.value }
  }).pipe(
    Effect.timeoutOrElse({
      duration: deps.超时毫秒 ?? 默认解析超时毫秒,
      orElse: () => Effect.succeed(空词表()),
    }),
    Effect.catchCause(() => Effect.succeed(空词表())),
  )
}

/**
 * 构造给路由/校对/结构注入的读取器（`read(request, userId)`）。
 *
 * 测试可直接注入假 `store`/`pg`/`database`/`判角色`，不触网、不强行加载实例。
 */
export function 建词表读取依赖(deps: 词表读取依赖): 词表读取器 {
  const 记录命中 = (input: 词表命中输入): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (input.text === "") return
      const 命中项目 = input.project.filter((词) => input.text.includes(词))
      const 命中全局 = input.global.filter((词) => input.text.includes(词))
      if (命中项目.length === 0 && 命中全局.length === 0) return
      const now = nowSeconds()
      const 任务: Array<PromiseLike<unknown>> = []
      if (命中全局.length > 0) {
        任务.push(recordVoiceGlossaryMatches(deps.pg(), { scope: "global", terms: 命中全局, now }))
      }
      if (命中项目.length > 0) {
        const projectId = yield* 解析目录项目ID(目录(input.request), deps.store)
        if (projectId !== undefined) {
          任务.push(
            recordVoiceGlossaryMatches(deps.pg(), {
              scope: "project",
              projectId,
              terms: 命中项目,
              now,
            }),
          )
        }
      }
      if (任务.length === 0) return
      yield* Effect.tryPromise({
        try: () => Promise.all(任务),
        catch: () => "voice_glossary_match_record_failed" as const,
      }).pipe(Effect.catchCause(() => Effect.void))
    }).pipe(
      Effect.timeoutOrElse({
        duration: deps.超时毫秒 ?? 默认解析超时毫秒,
        orElse: () => Effect.void,
      }),
      Effect.catchCause(() => Effect.void),
    )
  return {
    read: (request, userId) => 解析项目词表(目录(request), userId, deps),
    记录命中,
  }
}

/** 调用读取器的可选命中记录方法；缺失或失败都不影响主流程（fail-open）。 */
export function 记录词表命中(reader: 词表读取器, input: 词表命中输入): Effect.Effect<void> {
  const 记录 = reader.记录命中
  if (记录 === undefined) return Effect.void
  return 记录(input).pipe(Effect.catchCause(() => Effect.void))
}

/** DB/实例层缺失时的兜底读取器：空数据库词表，保持旧请求/环境词表兼容（FR-019/FR-021）。 */
export function 空词表读取器(): 词表读取器 {
  return { read: () => Effect.succeed({ project: [], global: [] }) }
}

/**
 * 构造期捕获数据库词表读取依赖（`OpenhivePg.Service` + `Database.Service` + `InstanceStore`）。
 *
 * 与 Provider 一样必须在层构造期 `serviceOption` 取（请求期普通出口取不到层服务）；
 * 任一层缺失（只挂路由子集的测试）⇒ 空读取器，fail-open 不碰库。生产连接池复用共享的
 * `OpenhivePg.layer`（同一个模块级值，不新建连接池）。
 *
 * 校对（T013）与段落/整理（T014）共用这一份接线，避免两处各写一份捕获逻辑（`#002-06`）。
 */
export function 从层构造词表读取器(store: Option.Option<InstanceStore.Interface>): Effect.Effect<词表读取器> {
  return Effect.gen(function* () {
    const pg = yield* Effect.serviceOption(OpenhivePg.Service)
    const database = yield* Effect.serviceOption(Database.Service)
    if (Option.isNone(pg) || Option.isNone(database)) return 空词表读取器()
    return 建词表读取依赖({ pg: pg.value.pg, database: database.value, store })
  })
}

// ---------------------------------------------------------------------------
// 词表合并与快照规则（T005）：复用既有 `整理专名词表`，不复制第二套规范化逻辑。
// ---------------------------------------------------------------------------

/** 专名词表环境变量：逗号/顿号/换行分隔，内核启动后每次请求读取；也可由请求体 `glossary` 传入。 */
export const 词表环境变量 = "OPENHIVE_VOICE_GLOSSARY"

/** 合并后词表条数上限（保护提示词长度）；与 032 唯一限额权威 `VOICE_GLOSSARY_LIMITS.effective` 同源。 */
export const MAX_GLOSSARY_TERMS = VOICE_GLOSSARY_LIMITS.effective

/** 合并请求词表与环境词表：trim、去空、去重、限量（保护提示词长度）。 */
export function 整理专名词表(请求词表?: readonly string[], 环境词表?: string): string[] {
  const 原始 = [...(请求词表 ?? []), ...(环境词表 ?? "").split(/[,，、\n\r]+/)]
  const 见过 = new Set<string>()
  const 结果: string[] = []
  for (const 项 of 原始) {
    const 词 = 项.trim()
    if (词 === "" || 见过.has(词)) continue
    见过.add(词)
    结果.push(词)
    if (结果.length >= MAX_GLOSSARY_TERMS) break
  }
  return 结果
}

/** 运行词表（校对/段落/整理）的四层来源；顺序即优先级：项目 → 全局 → 请求 → 环境。 */
export interface 运行词表输入 {
  readonly project: readonly string[]
  readonly global: readonly string[]
  readonly request?: readonly string[]
  readonly env?: string
}

/** 管理快照 effective 的两层来源（不含请求词表与环境变量）。 */
export interface 快照词表输入 {
  readonly project: readonly string[]
  readonly global: readonly string[]
}

/**
 * 合并运行词表：项目 → 全局 → 旧请求 `glossary` → 环境变量 `OPENHIVE_VOICE_GLOSSARY`，
 * 复用 `整理专名词表` 完成 trim/去空/去重/≤200；超过上限时项目词先占位、全局词补足。
 */
export function 合并运行词表({ project, global, request, env }: 运行词表输入): string[] {
  return 整理专名词表([...project, ...global, ...(request ?? [])], env)
}

/** 合并管理快照 effective：项目 → 全局（项目优先、去重、≤200），不含请求/环境词表。 */
export function 合并快照词表({ project, global }: 快照词表输入): string[] {
  return 整理专名词表([...project, ...global])
}
