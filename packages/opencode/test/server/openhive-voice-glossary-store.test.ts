/**
 * 032-voice-glossary · T004 共享词表 resolver（目录 → 项目 → 成员 → DB、fail-open）。
 *
 * 这里钉的是「自动读取数据库词表」这一层的边界（不是路由、不是提示词）：
 * 1. 目录头 `x-opencode-directory` 解码与现有校对/结构出口同口径（缺/空头 ⇒ `process.cwd()`，
 *    解不开 ⇒ 原样用）；
 * 2. 项目解析走 `InstanceStore.provide({directory})` + `InstanceRef.project.id`；
 * 3. 成员判定复用 `project-actor.ts` 的 `成员角色`（PG ＋ 每用户 SQLite 的老项目回落）；
 * 4. 非成员只返回全局词，**不返回项目词**（FR-006/FR-014）；
 * 5. 实例/成员判定/DB 任何异常 ⇒ fail-open `{project:[],global:[]}`，不抛错、不阻塞、
 *    不打印词条原文（FR-019/FR-021/FR-007）。
 *
 * 夹具策略：
 * - 真驱动 PGlite（`startProductionDb()` + `migrate()`）跑真实的 `rolesOf` / `list*`；
 * - 成员/非成员/DB 抛错另有注入假 store / 假 pg / 假角色判定的用例（不触网、不依赖实例）；
 * - 真实 `成员角色` 的非成员回落路径用真实每用户 SQLite（`DatabaseRouter`）跑通。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql, type SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { Effect, Option } from "effect"
import type { HttpServerRequest } from "effect/unstable/http"
import { migrate } from "@opencode-ai/auth/migrate"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import type { Database } from "@opencode-ai/core/database/database"
import { DatabaseRouter } from "@opencode-ai/core/database/router"
import { InstanceRef } from "../../src/effect/instance-ref"
import type { InstanceContext } from "../../src/project/instance-context"
import { InstanceStore } from "../../src/project/instance-store"
import type { OpenhivePg } from "../../src/server/openhive/pg"
import {
  MAX_GLOSSARY_TERMS,
  合并快照词表,
  合并运行词表,
  建词表读取依赖,
  整理专名词表,
  解析项目词表,
  目录,
  词表环境变量,
  type 角色判定,
  type 词表PG句柄,
  type 词表读取依赖,
  type 词表读取结果,
} from "../../src/server/openhive/voice-glossary-store"
import { 整理专名词表 as 校对模块整理专名词表 } from "../../src/server/openhive/voice-proofread"

const 属主 = "u-gl-owner"
const 普通成员 = "u-gl-member"
const 非成员 = "u-gl-outsider"
const 项目甲 = "p-gl-alpha"
const 项目乙 = "p-gl-beta"

const 全局词1 = "全局词甲"
const 全局词2 = "全局词乙"
const 项目甲词1 = "甲项目词"
const 项目甲词2 = "甲项目专名"
const 项目乙词 = "乙项目词"

const 数据根 = mkdtempSync(join(tmpdir(), "openhive-glossary-store-"))

/**
 * 编译期形状守护（T013 接线用）：层构造期捕获的 `OpenhivePg.Service`、`Database.Service`、
 * `InstanceStore.Service`（`Option`）必须能直接填入 `词表读取依赖`，不需要在路由侧加断言。
 */
type 生产依赖形状 = {
  readonly pg: OpenhivePg.Interface["pg"]
  readonly database: Database.Interface
  readonly store: Option.Option<InstanceStore.Interface>
}
const 生产依赖可赋值: 生产依赖形状 extends 词表读取依赖 ? true : never = true
void 生产依赖可赋值

let pg: ProductionDb | undefined

const PG = () => {
  if (pg === undefined) throw new Error("PGlite 夹具尚未启动")
  return pg.db
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
    values
      ('gl-seed-g1', 'global', null, ${全局词1}, null, 1, 1),
      ('gl-seed-g2', 'global', null, ${全局词2}, null, 2, 2),
      ('gl-seed-a1', 'project', ${项目甲}, ${项目甲词1}, null, 1, 1),
      ('gl-seed-a2', 'project', ${项目甲}, ${项目甲词2}, null, 2, 2),
      ('gl-seed-b1', 'project', ${项目乙}, ${项目乙词}, null, 1, 1)
  `)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values
      (${属主}, '970001', '词表属主', 'x', 'x', '基座单位', '甲部门', '基座科室', 1, 0, 'h', 0),
      (${普通成员}, '970002', '词表成员', 'x', 'x', '基座单位', '甲部门', '基座科室', 1, 0, 'h', 0),
      (${非成员}, '970003', '词表外人', 'x', 'x', '基座单位', '甲部门', '基座科室', 1, 0, 'h', 0)
  `)
  await pg.db.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values
      (${项目甲}, ${属主}, 'owner', 0),
      (${项目甲}, ${普通成员}, 'member', 0)
  `)
})

afterAll(async () => {
  await pg?.stop()
  try {
    rmSync(数据根, { recursive: true, force: true })
  } catch {} // Windows 上 SQLite 句柄可能仍被持有，清理失败不该变成测试失败
})

/** 构造只带 `headers` 的请求替身（`目录()` 只读这一个字段）。 */
function 请求(目录头?: string): HttpServerRequest.HttpServerRequest {
  const headers: Record<string, string | undefined> = {}
  if (目录头 !== undefined) headers["x-opencode-directory"] = 目录头
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `目录()` 只读 headers 一个字段。
  return { headers } as unknown as HttpServerRequest.HttpServerRequest
}

interface 假实例选项 {
  readonly 项目?: string
  readonly 记录?: string[]
  readonly 失败?: boolean
  readonly 不补实例?: boolean
}

/** 假 `InstanceStore`：只实现 `provide`，按选项补/不补 `InstanceRef` 或直接 die。 */
function 假实例库(选项: 假实例选项 = {}): InstanceStore.Interface {
  const 未用 = () => Effect.die(new Error("假 InstanceStore：未覆盖的方法被调用"))
  const 服务 = {
    load: 未用,
    reload: 未用,
    dispose: 未用,
    disposeDirectory: 未用,
    disposeAll: 未用,
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      选项.记录?.push(input.directory)
      if (选项.失败) return Effect.die(new Error("实例加载失败"))
      if (选项.不补实例 || 选项.项目 === undefined) return effect
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只补 resolver 会读的 project.id。
      const ctx = {
        directory: input.directory,
        worktree: input.directory,
        project: { id: 选项.项目 },
      } as unknown as InstanceContext
      return effect.pipe(Effect.provideService(InstanceRef, ctx))
    },
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本组用例用到的 provide。
  return 服务 as unknown as InstanceStore.Interface
}

interface 查询 {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** 假 PG 句柄：用 drizzle 的 `PgDialect` 把查询编译成 SQL 文本+参数，再交给处理函数。 */
function 假pg(
  处理: (查询: 查询) => readonly Record<string, unknown>[] | Promise<readonly Record<string, unknown>[]>,
): { readonly pg: () => 词表PG句柄; readonly 查询: 查询[] } {
  const 查询记录: 查询[] = []
  const 客户端: 词表PG句柄 = {
    async execute(query: SQL) {
      const compiled = new PgDialect().sqlToQuery(query)
      const 当前: 查询 = { sql: compiled.sql, params: compiled.params as readonly unknown[] }
      查询记录.push(当前)
      const rows = await 处理(当前)
      return { rows }
    },
  }
  return { pg: () => 客户端, 查询: 查询记录 }
}

const 固定角色 =
  (角色: string | undefined): 角色判定 =>
  () =>
    Effect.succeed(角色)

const 成员判定异常 = (): 角色判定 => () => Effect.die(new Error("成员角色判定抛错"))

/** 本用例不应触碰每用户库时用它：真被访问就会炸成 fail-open 空结果，断言立刻变红。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只用于断言「不会被访问」。
const 不可访问的每用户库 = {
  get db(): never {
    throw new Error("本用例不应访问每用户库")
  },
} as unknown as Database.Interface

function 读取(
  request: HttpServerRequest.HttpServerRequest,
  userId: string,
  deps: 词表读取依赖,
): Promise<词表读取结果> {
  return Effect.runPromise(建词表读取依赖(deps).read(request, userId))
}

/** 用真实每用户 SQLite（含 `project_ext` 表，走 `DatabaseRouter` 同一建库路径）跑一次。 */
function 用路由库读取(
  request: HttpServerRequest.HttpServerRequest,
  userId: string,
  deps: Omit<词表读取依赖, "database">,
): Promise<词表读取结果> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const router = yield* DatabaseRouter.Service
        const database = yield* router.forUser(userId)
        return yield* 建词表读取依赖({ ...deps, database }).read(request, userId)
      }),
    ).pipe(Effect.provide(DatabaseRouter.layer({ root: 数据根 }))),
  )
}

describe("032-voice-glossary T004 · 共享词表 resolver", () => {
  describe("目录(request)", () => {
    test("[FR-019] 缺头/空头 ⇒ process.cwd()；编码头解码；解不开原样", () => {
      expect(目录(请求())).toBe(process.cwd())
      expect(目录(请求(""))).toBe(process.cwd())
      expect(目录(请求(encodeURIComponent("/沙箱/属主/项目甲")))).toBe("/沙箱/属主/项目甲")
      expect(目录(请求("%E0%A4%A"))).toBe("%E0%A4%A")
    })
  })

  describe("解析项目词表 / 建词表读取依赖", () => {
    test("[FR-006][FR-014] 属主经真实成员判定读到项目词 + 全局词（目录头解码后交给实例）", async () => {
      const 记录: string[] = []
      const result = await 读取(请求(encodeURIComponent("/沙箱/属主/项目甲")), 属主, {
        pg: () => PG(),
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲, 记录 })),
      })

      expect(result).toEqual({
        project: [项目甲词1, 项目甲词2],
        global: [全局词1, 全局词2],
      })
      expect(result.project).not.toContain(项目乙词)
      expect(记录).toEqual(["/沙箱/属主/项目甲"])
    })

    test("[FR-006][FR-014] 普通成员（member）同样可读项目词 + 全局词", async () => {
      const result = await 读取(请求(), 普通成员, {
        pg: () => PG(),
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
      })

      expect(result).toEqual({
        project: [项目甲词1, 项目甲词2],
        global: [全局词1, 全局词2],
      })
    })

    test("[FR-006][FR-014] 非成员只读全局词，不返回项目词（真实成员判定的每用户库回落路径）", async () => {
      const 记录: string[] = []
      const result = await 用路由库读取(请求(encodeURIComponent("/沙箱/非成员/项目甲")), 非成员, {
        pg: () => PG(),
        store: Option.some(假实例库({ 项目: 项目甲, 记录 })),
      })

      expect(result).toEqual({ project: [], global: [全局词1, 全局词2] })
      expect(result.project).not.toContain(项目甲词1)
      expect(记录).toEqual(["/沙箱/非成员/项目甲"])
    })

    test("[FR-006] 非成员不发起项目词表查询（只查全局）", async () => {
      const 假 = 假pg((查询) => {
        if (查询.sql.includes("scope = 'global'")) return [{ term: 全局词1 }]
        throw new Error("非成员不应查询项目词表")
      })

      const result = await Effect.runPromise(
        解析项目词表("/沙箱/非成员/项目甲", 非成员, {
          pg: 假.pg,
          database: 不可访问的每用户库,
          store: Option.some(假实例库({ 项目: 项目甲 })),
          判角色: 固定角色(undefined),
        }),
      )

      expect(result).toEqual({ project: [], global: [全局词1] })
      expect(假.查询).toHaveLength(1)
      expect(假.查询[0]?.sql).toContain("scope = 'global'")
      expect(假.查询[0]?.sql).not.toContain("scope = 'project'")
    })

    test("[FR-006][FR-019] 成员判定异常 ⇒ fail-open 空词表（不继续读全局）", async () => {
      const 假 = 假pg(() => [{ term: "不应被读到的全局词" }])

      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 成员判定异常(),
      })

      expect(result).toEqual({ project: [], global: [] })
      expect(假.查询).toHaveLength(0)
    })

    test("[FR-019][FR-021] 成员判定期间 DB 抛错 ⇒ fail-open 空词表（不抛错）", async () => {
      const 假 = 假pg(() => {
        throw new Error("rolesOf DB 故障")
      })

      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
      })

      expect(result).toEqual({ project: [], global: [] })
    })

    test("[FR-019][FR-021] 成员读取项目词时 DB 抛错 ⇒ fail-open 空词表（不抛错）", async () => {
      const 假 = 假pg(() => {
        throw new Error("voice_glossary 读取故障")
      })

      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 固定角色("owner"),
      })

      expect(result).toEqual({ project: [], global: [] })
    })

    test("[FR-019][FR-021] 成员读取全局词时 DB 抛错 ⇒ 整个结果 fail-open 为空（不返回半截项目词）", async () => {
      const 假 = 假pg((查询) => {
        if (查询.sql.includes("scope = 'project'")) return [{ term: 项目甲词1 }]
        throw new Error("global 读取故障")
      })

      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 固定角色("owner"),
      })

      expect(result).toEqual({ project: [], global: [] })
    })

    test("[FR-019][FR-021] 非成员读全局词时 DB 抛错 ⇒ fail-open 空词表（不抛错）", async () => {
      const 假 = 假pg(() => {
        throw new Error("global 读取故障")
      })

      const result = await 读取(请求(), 非成员, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 固定角色(undefined),
      })

      expect(result).toEqual({ project: [], global: [] })
    })

    test("[FR-019] 实例解析挂起 ⇒ 有界超时后 fail-open 空词表（不阻塞语音接口）", async () => {
      const 假 = 假pg(() => [{ term: 全局词1 }])
      const 挂起实例库 = {
        ...假实例库({ 项目: 项目甲 }),
        provide: () => Effect.never,
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只覆盖本用例的 provide。
      } as unknown as InstanceStore.Interface
      const 开始 = Date.now()
      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(挂起实例库),
        超时毫秒: 25,
      })

      expect(result).toEqual({ project: [], global: [] })
      expect(假.查询).toHaveLength(0)
      expect(Date.now() - 开始).toBeLessThan(1000)
    })

    test("[FR-019] 成员角色判定挂起 ⇒ 有界超时后 fail-open 空词表（不读 DB）", async () => {
      const 假 = 假pg(() => [{ term: 全局词1 }])
      const 开始 = Date.now()
      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: () => Effect.never,
        超时毫秒: 25,
      })

      expect(result).toEqual({ project: [], global: [] })
      expect(假.查询).toHaveLength(0)
      expect(Date.now() - 开始).toBeLessThan(1000)
    })

    test("[FR-019] 词表 DB 查询挂起 ⇒ 有界超时后 fail-open 空词表（不阻塞语音接口）", async () => {
      const 假 = 假pg(() => new Promise<readonly Record<string, unknown>[]>(() => {}))
      const 开始 = Date.now()
      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 固定角色("owner"),
        超时毫秒: 25,
      })

      expect(result).toEqual({ project: [], global: [] })
      expect(Date.now() - 开始).toBeLessThan(1000)
    })

    test("[FR-019] 项目词与全局词并行读取（第一笔挂起时第二笔已发起，不是串行等待）", async () => {
      let 已开始 = 0
      let 放闸: (() => void) | undefined
      const 闸门 = new Promise<void>((resolve) => {
        放闸 = resolve
      })
      const 假 = 假pg(async (查询) => {
        已开始++
        if (已开始 === 2) 放闸?.()
        await 闸门
        return 查询.sql.includes("scope = 'project'") ? [{ term: 项目甲词1 }] : [{ term: 全局词1 }]
      })

      const result = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: 项目甲 })),
        判角色: 固定角色("owner"),
        超时毫秒: 300,
      })

      expect(result).toEqual({ project: [项目甲词1], global: [全局词1] })
      expect(假.查询).toHaveLength(2)
    })

    test("[FR-019] 实例不可用/加载失败/无 InstanceRef ⇒ fail-open 空词表（不读 DB）", async () => {
      const 假 = 假pg(() => [{ term: 全局词1 }])

      const 无实例层 = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.none(),
      })
      const 加载失败 = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 失败: true })),
      })
      const 无实例引用 = await 读取(请求(), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 不补实例: true })),
      })

      expect(无实例层).toEqual({ project: [], global: [] })
      expect(加载失败).toEqual({ project: [], global: [] })
      expect(无实例引用).toEqual({ project: [], global: [] })
      expect(假.查询).toHaveLength(0)
    })

    test("[FR-019] 无项目目录（project.id 为空串）⇒ fail-open 空词表且不判成员/不读 DB", async () => {
      const 假 = 假pg(() => [{ term: 全局词1 }])
      let 判定次数 = 0
      const 判定: 角色判定 = () => {
        判定次数++
        return Effect.succeed("owner")
      }

      const result = await 读取(请求(encodeURIComponent("/沙箱/无项目")), 属主, {
        pg: 假.pg,
        database: 不可访问的每用户库,
        store: Option.some(假实例库({ 项目: "" })),
        判角色: 判定,
      })

      expect(result).toEqual({ project: [], global: [] })
      expect(判定次数).toBe(0)
      expect(假.查询).toHaveLength(0)
    })

    test("[FR-007] 词条原文不写入日志（成功读取与 DB 抛错均不出现）", async () => {
      const 敏感词甲 = "敏感词甲"
      const 敏感词乙 = "敏感词乙"
      const 原 = {
        log: console.log,
        warn: console.warn,
        error: console.error,
        info: console.info,
        debug: console.debug,
      }
      const 日志: string[] = []
      const 记 = (...args: unknown[]) => {
        日志.push(
          args
            .map((arg) => {
              if (typeof arg === "string") return arg
              if (arg instanceof Error) return `${arg.name}: ${arg.message}`
              try {
                return JSON.stringify(arg) ?? String(arg)
              } catch {
                return String(arg)
              }
            })
            .join(" "),
        )
      }
      console.log = 记
      console.warn = 记
      console.error = 记
      console.info = 记
      console.debug = 记
      try {
        const 正常 = 假pg(() => [{ term: 敏感词甲 }])
        const 成功结果 = await 读取(请求(), 属主, {
          pg: 正常.pg,
          database: 不可访问的每用户库,
          store: Option.some(假实例库({ 项目: 项目甲 })),
          判角色: 固定角色("owner"),
        })
        expect(成功结果.global).toContain(敏感词甲)

        const 故障 = 假pg(() => {
          throw new Error(`DB 抛错，带上了词条：${敏感词乙}`)
        })
        const 失败结果 = await 读取(请求(), 属主, {
          pg: 故障.pg,
          database: 不可访问的每用户库,
          store: Option.some(假实例库({ 项目: 项目甲 })),
          判角色: 固定角色("owner"),
        })
        expect(失败结果).toEqual({ project: [], global: [] })
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }

      expect(日志.filter((行) => 行.includes(敏感词甲) || 行.includes(敏感词乙))).toEqual([])
    })
  })
})

describe("032-voice-glossary T005 · 词表合并与快照规则", () => {
  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 运行词表按 项目→全局→请求→环境 排序、trim 去空并跨层去重", () => {
    const result = 合并运行词表({
      project: [" 项目词甲 ", "共享词", ""],
      global: ["全局词乙", "共享词"],
      request: ["请求词", " 项目词甲 ", "请求重词"],
      env: "环境词丁， 请求词 \n环境词戊、",
    })

    expect(result).toEqual([
      "项目词甲",
      "共享词",
      "全局词乙",
      "请求词",
      "请求重词",
      "环境词丁",
      "环境词戊",
    ])
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 运行词表 2000 截断时项目词、全局词全部优先保留，请求词补位", () => {
    const 项目词 = Array.from({ length: 900 }, (_, i) => `项目词${i}`)
    const 全局词 = Array.from({ length: 1000 }, (_, i) => `全局词${i}`)
    const 请求词 = Array.from({ length: 200 }, (_, i) => `请求词${i}`)

    const result = 合并运行词表({ project: 项目词, global: 全局词, request: 请求词, env: "" })

    expect(result).toHaveLength(2000)
    expect(result.slice(0, 900)).toEqual(项目词)
    expect(result.slice(900, 1900)).toEqual(全局词)
    expect(result.slice(1900)).toEqual(请求词.slice(0, 100))
    expect(result).not.toContain("请求词100")
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 运行词表项目 1000 + 全局 1000 满额时请求/环境词不挤入", () => {
    const 项目词 = Array.from({ length: 1000 }, (_, i) => `项目词${i}`)
    const 全局词 = Array.from({ length: 1000 }, (_, i) => `全局词${i}`)

    const result = 合并运行词表({
      project: 项目词,
      global: 全局词,
      request: ["请求词甲"],
      env: "环境词乙",
    })

    expect(result).toEqual([...项目词, ...全局词])
    expect(result).not.toContain("请求词甲")
    expect(result).not.toContain("环境词乙")
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 运行词表空数组/缺省请求与环境 ⇒ 空或仅可用层", () => {
    expect(合并运行词表({ project: [], global: [] })).toEqual([])
    expect(合并运行词表({ project: [], global: [], request: [], env: "" })).toEqual([])
    expect(合并运行词表({ project: [], global: [], env: " ,，、\n\r" })).toEqual([])
    expect(合并运行词表({ project: ["项目一"], global: [] })).toEqual(["项目一"])
    expect(合并运行词表({ project: [], global: ["全局一"], request: ["请求一"] })).toEqual(["全局一", "请求一"])
    expect(合并运行词表({ project: [], global: ["全局一"], env: "环境一" })).toEqual(["全局一", "环境一"])
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 运行词表保留旧请求 glossary + 环境变量兼容", () => {
    const 旧方式 = 校对模块整理专名词表(["旧请求词"], "旧环境词，旧请求词")
    const result = 合并运行词表({
      project: [],
      global: [],
      request: ["旧请求词"],
      env: "旧环境词，旧请求词",
    })

    expect(result).toEqual(["旧请求词", "旧环境词"])
    expect(result).toEqual(旧方式)
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 快照词表项目优先、去重、≤2000，且不读环境变量/请求词表", () => {
    expect(合并快照词表({ project: [" 项目甲 ", "共享"], global: ["共享", "全局乙", ""] })).toEqual([
      "项目甲",
      "共享",
      "全局乙",
    ])
    expect(合并快照词表({ project: [], global: [] })).toEqual([])

    const 项目词 = Array.from({ length: 1000 }, (_, i) => `项目词${i}`)
    const 全局词 = Array.from({ length: 1000 }, (_, i) => `全局词${i}`)
    const 全量 = 合并快照词表({ project: 项目词, global: 全局词 })
    expect(全量).toHaveLength(2000)
    expect(全量.slice(0, 1000)).toEqual(项目词)
    expect(全量.slice(1000)).toEqual(全局词)

    const 原环境 = process.env[词表环境变量]
    try {
      process.env[词表环境变量] = "快照不应包含的环境词"
      expect(合并快照词表({ project: ["项目甲"], global: ["全局乙"] })).toEqual(["项目甲", "全局乙"])
    } finally {
      if (原环境 === undefined) delete process.env[词表环境变量]
      else process.env[词表环境变量] = 原环境
    }
  })

  test("[FR-005][FR-014][FR-017][FR-018][FR-021] 复用既有 整理专名词表（无第二套规范化实现）", () => {
    expect(校对模块整理专名词表).toBe(整理专名词表)
    expect(MAX_GLOSSARY_TERMS).toBe(2000)

    const 项目 = ["项一", "项二"]
    const 全局 = ["全一"]
    const 请求 = ["请一"]
    const 环境 = "环一"
    expect(合并运行词表({ project: 项目, global: 全局, request: 请求, env: 环境 })).toEqual(
      整理专名词表([...项目, ...全局, ...请求], 环境),
    )
    expect(合并快照词表({ project: 项目, global: 全局 })).toEqual(整理专名词表([...项目, ...全局]))
  })
})
