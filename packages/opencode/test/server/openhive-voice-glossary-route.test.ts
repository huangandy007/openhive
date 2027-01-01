import { afterAll, beforeAll, describe, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"
import { testEffect } from "../lib/effect"

/**
 * 032-voice-glossary T006 · 项目词表读取快照出口（`GET /openhive/voice/glossary?projectId=...`）。
 *
 * 钉的是 HTTP 入口契约（`contracts/glossary-http.md` §1–§4）：
 * 1. 未登录 401 JSON `{error:"unauthorized", code:"unauthorized"}`（身份先于门与参数校验）；
 * 2. `projectId` 缺失或不是安全路径段 ⇒ 400 `bad_request`；
 * 3. 非成员（含平台管理员非成员）⇒ 403 `forbidden`，不泄露任何项目/全局词条；
 * 4. 成员 / 属主 / 管理员成员 ⇒ 200 精确 `GlossarySnapshot`：稳定排序、项目→全局合并去重、
 *    `limits`/`counts`、`canManageProject = owner`、`canManageGlobal = user.isAdmin`、无多余字段；
 * 5. 项目隔离：项目乙只返回自己的词条，不出现项目甲词条；反向亦然；
 * 6. 空项目词表 / 空全局表是合法状态（200、计数 0、上限照常返回）；
 * 7. 词条原文不写入日志；DB 异常 ⇒ 500 `internal_error` 且不回显 SQL/词条。
 *
 * 夹具与 `openhive-case-ui-routes.test.ts` / `openhive-voice-proofread-route.test.ts` 同款：
 * 真驱动 PGlite（`startProductionDb()` + `migrate()`）+ `HttpRouter.toWebHandler` +
 * `ConfigProvider` + Cookie 身份（`UserIdentity.COOKIE_NAME`）。
 */

const test = testEffect(Layer.empty)
const it = test.live

const SECRET = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"

const 属主: TokenSubject = { id: "u-gl-route-owner", policeNo: "980001", name: "词表路由属主", isAdmin: false }
const 成员: TokenSubject = { id: "u-gl-route-member", policeNo: "980002", name: "词表路由成员", isAdmin: false }
const 非成员: TokenSubject = { id: "u-gl-route-outsider", policeNo: "980003", name: "词表路由外人", isAdmin: false }
const 管理员: TokenSubject = { id: "u-gl-route-admin", policeNo: "980004", name: "词表路由管理员", isAdmin: true }

/** 安全路径段（不含 / 与 ..，非空）。 */
const 项目甲 = "p-gl-route-a"
const 项目乙 = "p-gl-route-b"
const 项目空 = "p-gl-route-empty"
const 项目写 = "p-gl-route-write"
const 项目写二 = "p-gl-route-write-b"
const 项目全局 = "p-gl-route-global"

const 全局词甲 = "全局词甲"
const 全局词乙 = "全局词乙"
const 甲项目词 = "甲项目词"
const 乙项目词 = "乙项目词"

const 上限 = { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 } as const

/** 客户端契约：字面量路径，不 import 生产常量（`#003-05`）。 */
const 词表URL = (projectId: string) => `/openhive/voice/glossary?projectId=${encodeURIComponent(projectId)}`
const 词表无参 = "/openhive/voice/glossary"
const 词表写URL = "/openhive/voice/glossary/project"
const 全局词表URL = "/openhive/voice/glossary/global"

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-voice-glossary-route-ws-"))
const 数据根 = mkdtempSync(join(tmpdir(), "openhive-voice-glossary-route-data-"))
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreData = restorePoint({ OPENHIVE_DATA_ROOT: 数据根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

afterAll(restoreWs)
afterAll(restoreData)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(restoreWorker)
afterAll(() => {
  for (const 根 of [沙箱根, 数据根]) {
    try {
      rmSync(根, { recursive: true, force: true })
    } catch {
      // Windows 上每用户 SQLite 句柄可能仍被持有（同 `openhive-voice-glossary-store.test.ts`）；
      // 清理临时目录失败不该变成测试失败。
    }
  }
})

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

async function 种全局(db: NonNullable<typeof pg>["db"]) {
  await db.execute(sql`
    insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
    values
      ('gl-route-g1', 'global', null, ${全局词甲}, null, 1, 1),
      ('gl-route-g2', 'global', null, ${全局词乙}, null, 2, 2)
  `)
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of [属主, 成员, 非成员, 管理员]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, ${subject.isAdmin ? 1 : 0}, 'h', 0)
    `)
  }
  // 权限矩阵夹具：
  // - 项目甲：属主 owner、成员 member、管理员 member（平台管理员非 owner，但项目成员）；
  // - 项目乙：成员 owner（用来验证项目隔离与同一用户在不同项目的角色不同）；
  // - 项目空：属主 owner，无任何项目词条（空表合法）。
  await pg.db.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values
      (${项目甲}, ${属主.id}, 'owner', 0),
      (${项目甲}, ${成员.id}, 'member', 0),
      (${项目甲}, ${管理员.id}, 'member', 0),
      (${项目乙}, ${成员.id}, 'owner', 0),
      (${项目空}, ${属主.id}, 'owner', 0),
      (${项目写}, ${属主.id}, 'owner', 0),
      (${项目写}, ${成员.id}, 'member', 0),
      (${项目写}, ${管理员.id}, 'member', 0),
      (${项目写二}, ${属主.id}, 'owner', 0),
      (${项目全局}, ${属主.id}, 'owner', 0)
  `)
  await 种全局(pg.db)
  // 项目甲：故意乱序插入并把同秒词条放在一起，钉 `time_created ASC, term ASC` 稳定排序；
  // `全局词乙` 同时出现在项目甲与全局，钉 effective 去重且项目优先占位。
  await pg.db.execute(sql`
    insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
    values
      ('gl-route-a4', 'project', ${项目甲}, ${甲项目词}, null, 20, 20),
      ('gl-route-a2', 'project', ${项目甲}, 'bbb', null, 10, 10),
      ('gl-route-a3', 'project', ${项目甲}, ${全局词乙}, null, 15, 15),
      ('gl-route-a1', 'project', ${项目甲}, 'aaa', null, 10, 10),
      ('gl-route-b1', 'project', ${项目乙}, ${乙项目词}, null, 1, 1)
  `)
})

afterAll(async () => {
  await pg?.stop()
})

const OPEN: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
  OPENHIVE_WORKSPACE_ROOT: 沙箱根,
  OPENHIVE_DATA_ROOT: 数据根,
  OPENHIVE_CASE_INGEST_WORKER: "0",
}

function realApp(env: Record<string, string | undefined>) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
    { disableLogger: true },
  ).handler
  return (url: string, init?: RequestInit) =>
    Effect.promise(() => Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)))
}

const openApp = realApp(OPEN)
/**
 * 关掉全局身份门（不设 `OPENHIVE_REQUIRE_USER_ID`）的同一个 app：未登录请求这时才真的进 handler。
 * 用它钉新路由自己的 401 JSON 形状——开着门时 401 由 `middleware/user-identity.ts` 先回（同为统一 JSON）。
 */
const 无门App = realApp({ AUTH_JWT_SECRET: SECRET, OPENHIVE_WORKSPACE_ROOT: 沙箱根, OPENHIVE_DATA_ROOT: 数据根 })

const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

/** 身份走 Cookie（`UserIdentity.COOKIE_NAME`），不是 Bearer。 */
const 发 = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试按契约形状读回 JSON。
const 读回 = <T>(响应: Response) => Effect.promise(() => 响应.json() as Promise<T>)

interface GlossarySnapshot {
  projectId: string
  project: string[]
  global: string[]
  effective: string[]
  limits: { global: number; project: number; effective: number; termMin: number; termMax: number }
  counts: { project: number; global: number; effective: number }
  canManageProject: boolean
  canManageGlobal: boolean
}

interface GlobalGlossarySnapshot {
  global: string[]
  limits: { global: number; termMin: number; termMax: number }
  counts: { global: number }
  canManageGlobal: boolean
}

const 全局上限 = { global: 1000, termMin: 2, termMax: 30 } as const

const 甲项目有序 = ["aaa", "bbb", 全局词乙, 甲项目词]
const 全局有序 = [全局词甲, 全局词乙]
const 甲生效有序 = ["aaa", "bbb", 全局词乙, 甲项目词, 全局词甲]

/** T007 写口请求：Cookie 身份 + JSON 体；`关门` 时用无门 app 让未登录请求进入 handler。 */
function 发保存(
  subject: TokenSubject | null,
  body: unknown,
  options: { readonly 关门?: boolean; readonly 原文?: string } = {},
) {
  return Effect.gen(function* () {
    const headers = new Headers({ "content-type": "application/json" })
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    const app = options.关门 === true ? 无门App : openApp
    return yield* app(词表写URL, {
      method: "PUT",
      headers,
      body: options.原文 !== undefined ? options.原文 : JSON.stringify(body),
    })
  })
}

const 清空词表 = (projectId: string) =>
  Effect.promise(() =>
    pg!.db.execute(sql`delete from auth.voice_glossary where scope = 'project' and project_id = ${projectId}`),
  )

const 读快照 = (subject: TokenSubject, projectId: string) =>
  Effect.gen(function* () {
    const 响应 = yield* 发(subject, 词表URL(projectId))
    expect(响应.status).toBe(200)
    return yield* 读回<GlossarySnapshot>(响应)
  })

/** T011 全局词表读取：Cookie 身份；`关门` 时用无门 app 让未登录请求进入 handler。 */
function 发全局请求(subject: TokenSubject | null, options: { readonly 关门?: boolean } = {}) {
  return Effect.gen(function* () {
    const headers = new Headers()
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    const app = options.关门 === true ? 无门App : openApp
    return yield* app(全局词表URL, { headers })
  })
}

/** T011 全局词表保存：Cookie 身份 + JSON 体 `{terms}`；`关门` 时同样进 handler。 */
function 发全局保存(
  subject: TokenSubject | null,
  body: unknown,
  options: { readonly 关门?: boolean; readonly 原文?: string } = {},
) {
  return Effect.gen(function* () {
    const headers = new Headers({ "content-type": "application/json" })
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    const app = options.关门 === true ? 无门App : openApp
    return yield* app(全局词表URL, {
      method: "PUT",
      headers,
      body: options.原文 !== undefined ? options.原文 : JSON.stringify(body),
    })
  })
}

const 读全局快照 = (subject: TokenSubject) =>
  Effect.gen(function* () {
    const 响应 = yield* 发全局请求(subject)
    expect(响应.status).toBe(200)
    return yield* 读回<GlobalGlossarySnapshot>(响应)
  })

const 清空全局表 = () =>
  Effect.promise(() => pg!.db.execute(sql`delete from auth.voice_glossary where scope = 'global'`))

/** 把全局表恢复成夹具种子（两个词条），避免本组用例影响其他用例/顺序。 */
const 重置全局种子 = () =>
  Effect.promise(async () => {
    await pg!.db.execute(sql`delete from auth.voice_glossary where scope = 'global'`)
    await 种全局(pg!.db)
  })

const 读审计条数 = () =>
  Effect.promise(async () => {
    const 行 = rowsOf(await pg!.db.execute(sql`select count(*)::int as n from auth.audit_event`))
    return Number(行[0]?.n ?? 0)
  })

const 造超限词条 = (count: number) =>
  Array.from({ length: count }, (_, index) => `词条${String(index).padStart(3, "0")}`)

const 装写失败触发器 = () =>
  Effect.promise(async () => {
    await pg!.db.execute(sql.raw(`
      create or replace function openhive_test_glossary_write_fail() returns trigger language plpgsql as $fn$
      begin
        if new.scope = 'project' and new.project_id = '${项目写}' then
          if new.term = 'conflict-new' then
            raise exception 'simulated unique violation' using errcode = '23505';
          end if;
          if new.term = 'internal-new' then
            raise exception 'simulated internal failure';
          end if;
          if new.term = 'fk-new' then
            raise exception 'simulated foreign key violation' using errcode = '23503';
          end if;
        end if;
        if new.scope = 'global' then
          if new.term = 'conflict-global' then
            raise exception 'simulated unique violation' using errcode = '23505';
          end if;
          if new.term = 'internal-global' then
            raise exception 'simulated internal failure';
          end if;
        end if;
        return new;
      end
      $fn$
    `))
    await pg!.db.execute(sql`drop trigger if exists openhive_test_glossary_write_fail on auth.voice_glossary`)
    await pg!.db.execute(sql.raw(`
      create trigger openhive_test_glossary_write_fail
        before insert on auth.voice_glossary
        for each row execute function openhive_test_glossary_write_fail()
    `))
  })

const 拆写失败触发器 = () =>
  Effect.promise(async () => {
    await pg!.db.execute(sql`drop trigger if exists openhive_test_glossary_write_fail on auth.voice_glossary`)
    await pg!.db.execute(sql`drop function if exists openhive_test_glossary_write_fail()`)
  })

describe("[FR-006][FR-012][FR-013][FR-015][FR-016] 032 T006 项目词表读取快照出口", () => {
  it("[FR-006][FR-015][FR-016] 未登录 ⇒ 401 JSON unauthorized（身份先于门与 projectId 校验）", () =>
    Effect.gen(function* () {
      // 无门 app：请求真的进 handler；同时验证「未登录 + 缺 projectId」是 401 而不是 400。
      const 响应 = yield* 无门App(词表无参)
      expect(响应.status).toBe(401)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      expect(yield* 读回<{ error: string; code: string }>(响应)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      // 开着全局身份门时由中间件先回 401，且同为统一 JSON（不是空体；032 契约 §4）。
      const 门401 = yield* 发(null, 词表URL(项目甲))
      expect(门401.status).toBe(401)
      expect(门401.headers.get("content-type") ?? "").toContain("application/json")
      expect(yield* 读回<{ error: string; code: string }>(门401)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })
    }),
  )

  it("[FR-006][FR-012][FR-015][FR-016] projectId 缺失或非安全路径段 ⇒ 400 bad_request", () =>
    Effect.gen(function* () {
      const 缺失 = yield* 发(属主, 词表无参)
      expect(缺失.status).toBe(400)
      const 缺失体 = yield* 读回<{ error: string; code: string }>(缺失)
      expect(缺失体.code).toBe("bad_request")
      expect(缺失体.error).toContain("projectId")
      expect(JSON.stringify(缺失体)).not.toContain(甲项目词)

      for (const 非法 of ["", ".", "..", "a/b", "../b"]) {
        const 响应 = yield* 发(属主, 词表URL(非法))
        expect(响应.status).toBe(400)
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体.code).toBe("bad_request")
        expect(JSON.stringify(体)).not.toContain(甲项目词)
      }
    }),
  )

  it("[FR-006][FR-012] 非成员 / 平台管理员非成员 ⇒ 403 forbidden，不泄露任何词条", () =>
    Effect.gen(function* () {
      const 非成员响应 = yield* 发(非成员, 词表URL(项目甲))
      expect(非成员响应.status).toBe(403)
      const 非成员体 = yield* 读回<{ error: string; code: string }>(非成员响应)
      expect(非成员体.code).toBe("forbidden")
      const 非成员文本 = JSON.stringify(非成员体)
      for (const 词 of [甲项目词, "aaa", 全局词甲, 全局词乙]) {
        expect(非成员文本).not.toContain(词)
      }

      // 平台管理员只额外拥有全局表管理权（canManageGlobal），不自动成为项目成员。
      const 管理员响应 = yield* 发(管理员, 词表URL(项目乙))
      expect(管理员响应.status).toBe(403)
      expect((yield* 读回<{ code: string }>(管理员响应)).code).toBe("forbidden")
    }),
  )

  it("[FR-006][FR-012][FR-013][FR-015][FR-016] 普通成员 ⇒ 200 精确 GlossarySnapshot、只读且无多余字段", () =>
    Effect.gen(function* () {
      const 响应 = yield* 发(成员, 词表URL(项目甲))
      expect(响应.status).toBe(200)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      const 体 = yield* 读回<GlossarySnapshot>(响应)

      expect(体).toEqual({
        projectId: 项目甲,
        project: 甲项目有序,
        global: 全局有序,
        effective: 甲生效有序,
        limits: 上限,
        counts: { project: 4, global: 2, effective: 5 },
        canManageProject: false,
        canManageGlobal: false,
      })
      // 契约不允许未约定字段（如词条日志 / STT 热词 / 原始行时间戳）。
      expect(Object.keys(体).sort()).toEqual([
        "canManageGlobal",
        "canManageProject",
        "counts",
        "effective",
        "global",
        "limits",
        "project",
        "projectId",
      ])
      expect(Object.keys(体.limits).sort()).toEqual(["effective", "global", "project", "termMax", "termMin"])
      expect(Object.keys(体.counts).sort()).toEqual(["effective", "global", "project"])
    }),
  )

  it("[FR-006][FR-012][FR-015][FR-016] 项目属主 ⇒ 200 快照且 canManageProject=true、canManageGlobal=false", () =>
    Effect.gen(function* () {
      const 响应 = yield* 发(属主, 词表URL(项目甲))
      expect(响应.status).toBe(200)
      const 体 = yield* 读回<GlossarySnapshot>(响应)
      expect(体).toEqual({
        projectId: 项目甲,
        project: 甲项目有序,
        global: 全局有序,
        effective: 甲生效有序,
        limits: 上限,
        counts: { project: 4, global: 2, effective: 5 },
        canManageProject: true,
        canManageGlobal: false,
      })
    }),
  )

  it("[FR-006][FR-015] 平台管理员作为项目成员（非 owner）⇒ canManageProject=false、canManageGlobal=true", () =>
    Effect.gen(function* () {
      const 响应 = yield* 发(管理员, 词表URL(项目甲))
      expect(响应.status).toBe(200)
      const 体 = yield* 读回<GlossarySnapshot>(响应)
      expect(体.projectId).toBe(项目甲)
      expect(体.project).toEqual(甲项目有序)
      expect(体.global).toEqual(全局有序)
      expect(体.effective).toEqual(甲生效有序)
      expect(体.counts).toEqual({ project: 4, global: 2, effective: 5 })
      expect(体.canManageProject).toBe(false)
      expect(体.canManageGlobal).toBe(true)
    }),
  )

  it("[FR-012][FR-015] 项目隔离：项目乙只返回自己的项目词条，不含项目甲词条", () =>
    Effect.gen(function* () {
      // 同一个用户（成员）在项目乙是 owner、在项目甲只是 member —— 角色按项目判定。
      const 乙响应 = yield* 发(成员, 词表URL(项目乙))
      expect(乙响应.status).toBe(200)
      const 乙体 = yield* 读回<GlossarySnapshot>(乙响应)
      expect(乙体).toEqual({
        projectId: 项目乙,
        project: [乙项目词],
        global: 全局有序,
        effective: [乙项目词, 全局词甲, 全局词乙],
        limits: 上限,
        counts: { project: 1, global: 2, effective: 3 },
        canManageProject: true,
        canManageGlobal: false,
      })
      expect(乙体.project).not.toContain(甲项目词)
      expect(乙体.effective).not.toContain(甲项目词)

      // 反向：项目甲不含项目乙的词条。
      const 甲响应 = yield* 发(属主, 词表URL(项目甲))
      const 甲体 = yield* 读回<GlossarySnapshot>(甲响应)
      expect(甲体.project).not.toContain(乙项目词)
      expect(甲体.effective).not.toContain(乙项目词)
    }),
  )

  it("[FR-013][FR-015] 空表：空项目词表合法；项目与全局都为空时 200、计数 0、上限照常返回", () =>
    Effect.gen(function* () {
      // 项目表为空、全局表有词：项目 → 全局继承。
      const 响应 = yield* 发(属主, 词表URL(项目空))
      expect(响应.status).toBe(200)
      const 体 = yield* 读回<GlossarySnapshot>(响应)
      expect(体).toEqual({
        projectId: 项目空,
        project: [],
        global: 全局有序,
        effective: 全局有序,
        limits: 上限,
        counts: { project: 0, global: 2, effective: 2 },
        canManageProject: true,
        canManageGlobal: false,
      })

      // 全局表清空后：项目空 + 全局空仍是合法状态，不报错、不强制录入。
      yield* Effect.promise(() => pg!.db.execute(sql`delete from auth.voice_glossary where scope = 'global'`))
      const 空响应 = yield* 发(属主, 词表URL(项目空)).pipe(
        Effect.ensuring(Effect.promise(() => 种全局(pg!.db))),
      )
      expect(空响应.status).toBe(200)
      expect(yield* 读回<GlossarySnapshot>(空响应)).toEqual({
        projectId: 项目空,
        project: [],
        global: [],
        effective: [],
        limits: 上限,
        counts: { project: 0, global: 0, effective: 0 },
        canManageProject: true,
        canManageGlobal: false,
      })
    }),
  )

  it("[FR-006][FR-012][FR-015][FR-016] 读取成功与 403 均不把词条原文写入日志", () =>
    Effect.gen(function* () {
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
        const 成功 = yield* 发(属主, 词表URL(项目甲))
        expect(成功.status).toBe(200)
        expect((yield* 读回<GlossarySnapshot>(成功)).project).toContain(甲项目词)
        const 拒绝 = yield* 发(非成员, 词表URL(项目甲))
        expect(拒绝.status).toBe(403)
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }
      expect(日志.filter((行) => 行.includes(甲项目词) || 行.includes("aaa") || 行.includes(全局词甲))).toEqual([])
    }),
  )

  it("[FR-015][FR-016] 读取数据库异常 ⇒ 500 internal_error，不返回 SQL/词条原文", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        pg!.db.execute(sql`alter table auth.voice_glossary rename to voice_glossary_route_tmp`),
      )
      const 响应 = yield* 发(属主, 词表URL(项目甲)).pipe(
        Effect.ensuring(
          Effect.promise(() =>
            pg!.db.execute(sql`alter table auth.voice_glossary_route_tmp rename to voice_glossary`),
          ),
        ),
      )
      expect(响应.status).toBe(500)
      const 体 = yield* 读回<{ error: string; code: string }>(响应)
      expect(体.code).toBe("internal_error")
      const 文本 = JSON.stringify(体)
      expect(文本).not.toContain(甲项目词)
      expect(文本.toLowerCase()).not.toContain("select")
      expect(文本.toLowerCase()).not.toContain("voice_glossary")
    }),
  )
})

describe("[FR-004][FR-006][FR-007][FR-010][FR-011][FR-012][FR-016] 032 T007 项目词表保存接口", () => {
  it("[FR-004][FR-006][FR-010][FR-011][FR-016] 属主批量保存：trim/去重/整表替换并返回最新 GlossarySnapshot", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 响应 = yield* 发保存(属主, {
        projectId: 项目写,
        terms: [" 循证行动 ", "无淡季", "循证行动", "", "   ", "帕克兰"],
      })
      expect(响应.status).toBe(200)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      const 体 = yield* 读回<GlossarySnapshot>(响应)
      const 期望: GlossarySnapshot = {
        projectId: 项目写,
        project: ["帕克兰", "循证行动", "无淡季"],
        global: 全局有序,
        effective: ["帕克兰", "循证行动", "无淡季", ...全局有序],
        limits: 上限,
        counts: { project: 3, global: 2, effective: 5 },
        canManageProject: true,
        canManageGlobal: false,
      }
      expect(体).toEqual(期望)
      expect(Object.keys(体).sort()).toEqual([
        "canManageGlobal",
        "canManageProject",
        "counts",
        "effective",
        "global",
        "limits",
        "project",
        "projectId",
      ])
      // 读回同形状：保存后的最新值立即可见，不残留未提交状态。
      expect(yield* 读快照(属主, 项目写)).toEqual(期望)
    }),
  )

  it("[FR-004][FR-010][FR-011] 两次顺序保存以最后提交为准且无半截写入", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 第一次 = yield* 发保存(属主, { projectId: 项目写, terms: ["旧词一", "保留词"] })
      expect(第一次.status).toBe(200)
      expect((yield* 读回<GlossarySnapshot>(第一次)).project).toEqual(["保留词", "旧词一"])

      const 第二次 = yield* 发保存(属主, { projectId: 项目写, terms: ["保留词", "新词甲"] })
      expect(第二次.status).toBe(200)
      const 体 = yield* 读回<GlossarySnapshot>(第二次)
      expect(体).toEqual({
        projectId: 项目写,
        project: ["保留词", "新词甲"],
        global: 全局有序,
        effective: ["保留词", "新词甲", ...全局有序],
        limits: 上限,
        counts: { project: 2, global: 2, effective: 4 },
        canManageProject: true,
        canManageGlobal: false,
      })
      expect(体.project).not.toContain("旧词一")
      // 后一次 GET 读到的是最后一次提交，不是第一次的旧值。
      expect(yield* 读快照(属主, 项目写)).toEqual(体)
    }),
  )

  it("[FR-004][FR-007][FR-010][FR-016] 非法词条 ⇒ 400 invalid_term 带 index、不回显原文、原词表不变", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", "基线词二"] })
      expect(基线.status).toBe(200)

      const 响应 = yield* 发保存(属主, {
        projectId: 项目写,
        terms: [" 合法词条 ", "重复合法词条", "有无 空格"],
      })
      expect(响应.status).toBe(400)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      const 体 = yield* 读回<{ error: string; code: string; index?: number }>(响应)
      expect(体).toEqual({ error: "词条不合法", code: "invalid_term", index: 2 })
      const 响应文本 = JSON.stringify(体)
      expect(响应文本).not.toContain("有无 空格")
      expect(响应文本).not.toContain("合法词条")
      expect(响应文本).not.toContain("基线词")
      expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一", "基线词二"])

      const 各类非法: readonly { readonly term: string; readonly 原文?: string }[] = [
        { term: "a" },
        { term: "超".repeat(31), 原文: "超超" },
        { term: "含,逗号", 原文: "含,逗号" },
        { term: "含、顿号", 原文: "含、顿号" },
        { term: "含\n换行", 原文: "含\n换行" },
        { term: "含\t制表", 原文: "含\t制表" },
        { term: "含　全角", 原文: "含　全角" },
      ]
      for (const 项 of 各类非法) {
        const 非法响应 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", 项.term] })
        expect(非法响应.status).toBe(400)
        const 非法体 = yield* 读回<{ error: string; code: string; index?: number }>(非法响应)
        expect(非法体).toEqual({ error: "词条不合法", code: "invalid_term", index: 1 })
        const 文本 = JSON.stringify(非法体)
        expect(文本).not.toContain("基线词")
        if (项.原文 !== undefined) expect(文本).not.toContain(项.原文)
      }
      // 任一非法项被拒后原词表仍完整（整次拒绝，无部分写入）。
      const 终态 = yield* 读快照(属主, 项目写)
      expect(终态.project).toEqual(["基线词一", "基线词二"])
      expect(终态.counts.project).toBe(2)
    }),
  )

  it("[FR-004][FR-011][FR-016] 超过 1000 条 ⇒ 409 too_many_terms 整次拒绝，原词表不变", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一"] })
      expect(基线.status).toBe(200)

      const 超限 = yield* 发保存(属主, { projectId: 项目写, terms: 造超限词条(1001) })
      expect(超限.status).toBe(409)
      expect(超限.headers.get("content-type") ?? "").toContain("application/json")
      const 超限体 = yield* 读回<{ error: string; code: string }>(超限)
      expect(超限体).toEqual({ error: "项目专有名词表最多 1000 条", code: "too_many_terms" })
      const 超限文本 = JSON.stringify(超限体)
      expect(超限文本).not.toContain("词条000")
      expect(超限文本).not.toContain("基线词")
      expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一"])

      // 边界对照：恰好 1000 条可保存（上限不是 off-by-one）。
      const 一千 = yield* 发保存(属主, { projectId: 项目写, terms: 造超限词条(1000) })
      expect(一千.status).toBe(200)
      const 体 = yield* 读回<GlossarySnapshot>(一千)
      expect(体.project).toHaveLength(1000)
      expect(new Set(体.project).size).toBe(1000)
      expect(体.counts).toEqual({ project: 1000, global: 2, effective: 1002 })
      expect(体.effective).toEqual([...体.project, ...全局有序])
    }),
  )

  it("[FR-006][FR-012][FR-016] 非属主（成员/非成员/平台管理员非 owner）⇒ 403 forbidden 且不改词表", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一"] })
      expect(基线.status).toBe(200)

      const 拒绝矩阵 = [
        { subject: 成员, projectId: 项目写, error: "只有项目属主能维护专有名词表" },
        { subject: 管理员, projectId: 项目写, error: "只有项目属主能维护专有名词表" },
        { subject: 非成员, projectId: 项目写, error: "不是该项目成员" },
        // 平台管理员在项目乙连成员都不是：同样 403，不自动获得项目词表写权。
        { subject: 管理员, projectId: 项目乙, error: "不是该项目成员" },
      ] as const
      for (const 项 of 拒绝矩阵) {
        const 响应 = yield* 发保存(项.subject, { projectId: 项.projectId, terms: ["越权词条"] })
        expect(响应.status).toBe(403)
        expect(响应.headers.get("content-type") ?? "").toContain("application/json")
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体).toEqual({ error: 项.error, code: "forbidden" })
        const 文本 = JSON.stringify(体)
        expect(文本).not.toContain("越权词条")
        expect(文本).not.toContain("基线词")
      }
      expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一"])
      expect((yield* 读快照(成员, 项目乙)).project).toEqual([乙项目词])
    }),
  )

  it("[FR-006][FR-016] 权限判定先于规范化：非属主提交非法/超限词条仍为 403", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一"] })
      expect(基线.status).toBe(200)

      const 成员非法 = yield* 发保存(成员, { projectId: 项目写, terms: ["有 空格"] })
      expect(成员非法.status).toBe(403)
      const 成员体 = yield* 读回<{ error: string; code: string }>(成员非法)
      expect(成员体).toEqual({ error: "只有项目属主能维护专有名词表", code: "forbidden" })
      expect(JSON.stringify(成员体)).not.toContain("有 空格")

      const 非成员非法 = yield* 发保存(非成员, { projectId: 项目写, terms: ["有 空格"] })
      expect(非成员非法.status).toBe(403)
      expect((yield* 读回<{ code: string }>(非成员非法)).code).toBe("forbidden")

      const 管理员超限 = yield* 发保存(管理员, { projectId: 项目写, terms: 造超限词条(1001) })
      expect(管理员超限.status).toBe(403)
      const 管理员体 = yield* 读回<{ error: string; code: string }>(管理员超限)
      expect(管理员体).toEqual({ error: "只有项目属主能维护专有名词表", code: "forbidden" })
      expect(JSON.stringify(管理员体)).not.toContain("词条000")

      expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一"])
    }),
  )

  it("[FR-004][FR-011][FR-016] 空词表保存清空项目词条，全局继承仍生效", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 有词 = yield* 发保存(属主, { projectId: 项目写, terms: ["待清空词一", "  ", ""] })
      expect(有词.status).toBe(200)
      const 有词体 = yield* 读回<GlossarySnapshot>(有词)
      expect(有词体.project).toEqual(["待清空词一"])
      expect(有词体.counts).toEqual({ project: 1, global: 2, effective: 3 })
      expect(有词体.effective).toEqual(["待清空词一", ...全局有序])

      const 清空 = yield* 发保存(属主, { projectId: 项目写, terms: [] })
      expect(清空.status).toBe(200)
      const 清空体 = yield* 读回<GlossarySnapshot>(清空)
      expect(清空体).toEqual({
        projectId: 项目写,
        project: [],
        global: 全局有序,
        effective: 全局有序,
        limits: 上限,
        counts: { project: 0, global: 2, effective: 2 },
        canManageProject: true,
        canManageGlobal: false,
      })
      expect(yield* 读快照(属主, 项目写)).toEqual(清空体)
      const 行列表 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`
            select count(*)::int as n
            from auth.voice_glossary
            where scope = 'project' and project_id = ${项目写}
          `),
        ),
      )
      expect(Number(行列表[0]?.n ?? 0)).toBe(0)
    }),
  )

  it("[FR-011][FR-012] 项目隔离：保存只影响目标项目，互不串词", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      yield* 清空词表(项目写二)

      const 一 = yield* 发保存(属主, { projectId: 项目写, terms: ["写项独有词甲"] })
      expect(一.status).toBe(200)
      expect((yield* 读回<GlossarySnapshot>(一)).project).toEqual(["写项独有词甲"])

      const 写二空 = yield* 读快照(属主, 项目写二)
      expect(写二空.project).toEqual([])
      expect(写二空.effective).toEqual(全局有序)
      expect(写二空.project).not.toContain("写项独有词甲")

      const 二 = yield* 发保存(属主, { projectId: 项目写二, terms: ["写二独有词乙"] })
      expect(二.status).toBe(200)
      expect((yield* 读回<GlossarySnapshot>(二)).project).toEqual(["写二独有词乙"])

      const 写一 = yield* 读快照(属主, 项目写)
      expect(写一.project).toEqual(["写项独有词甲"])
      expect(写一.project).not.toContain("写二独有词乙")
      expect(写一.effective).not.toContain("写二独有词乙")

      // 既有项目甲/乙种子不受写口影响。
      const 甲 = yield* 读快照(属主, 项目甲)
      expect(甲.project).toEqual(甲项目有序)
      expect(甲.project).not.toContain("写项独有词甲")
      expect(甲.project).not.toContain("写二独有词乙")
      expect((yield* 读快照(成员, 项目乙)).project).toEqual([乙项目词])
    }),
  )

  it("[FR-004][FR-007][FR-011][FR-016] DB 约束/内部错误 ⇒ 409/500、事务回滚原词表不变、日志只记元数据", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", "基线词二"] })
      expect(基线.status).toBe(200)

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
        yield* 装写失败触发器()

        // 23505 约束冲突：删除旧行/更新保留行之后才在 INSERT 触发 ⇒ 必须整事务回滚。
        const 冲突响应 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", "conflict-new"] })
        expect(冲突响应.status).toBe(409)
        const 冲突体 = yield* 读回<{ error: string; code: string }>(冲突响应)
        expect(冲突体.code).toBe("constraint_conflict")
        expect(Object.keys(冲突体).sort()).toEqual(["code", "error"])
        const 冲突文本 = JSON.stringify(冲突体)
        expect(冲突文本).not.toContain("基线词")
        expect(冲突文本).not.toContain("conflict-new")
        expect(冲突文本).not.toContain("23505")
        expect(冲突文本.toLowerCase()).not.toContain("insert")
        expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一", "基线词二"])

        // 非约束 DB 错误 ⇒ 500 internal_error，同样回滚且不泄露原文/SQL。
        const 内部响应 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", "internal-new"] })
        expect(内部响应.status).toBe(500)
        const 内部体 = yield* 读回<{ error: string; code: string }>(内部响应)
        expect(内部体.code).toBe("internal_error")
        expect(Object.keys(内部体).sort()).toEqual(["code", "error"])
        const 内部文本 = JSON.stringify(内部体)
        expect(内部文本).not.toContain("基线词")
        expect(内部文本).not.toContain("internal-new")
        expect(内部文本.toLowerCase()).not.toContain("simulated")
        expect(内部文本.toLowerCase()).not.toContain("insert")
        expect(内部文本.toLowerCase()).not.toContain("voice_glossary")
        expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一", "基线词二"])

        // 23503 外键违例不是「并发改词表的约束冲突」⇒ 500 internal_error（不是 409）。
        const 外键响应 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一", "fk-new"] })
        expect(外键响应.status).toBe(500)
        const 外键体 = yield* 读回<{ error: string; code: string }>(外键响应)
        expect(外键体.code).toBe("internal_error")
        expect(JSON.stringify(外键体)).not.toContain("fk-new")
        expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一", "基线词二"])
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }

      const 全文 = 日志.join("\n").toLowerCase()
      for (const 敏感 of ["基线词", "conflict-new", "internal-new", "simulated"]) {
        expect(日志.filter((行) => 行.toLowerCase().includes(敏感))).toEqual([])
      }
      for (const 关键字 of ["insert", "delete", "update", "select", "voice_glossary"]) {
        expect(全文).not.toContain(关键字)
      }
    }).pipe(Effect.ensuring(拆写失败触发器())),
  )

  it("[FR-006][FR-010][FR-016] 未登录 401 JSON，坏体/缺字段/类型错 400 bad_request", () =>
    Effect.gen(function* () {
      // 未登录：关门 app 让请求进入 handler，返回统一 JSON 401；坏体也仍是 401（身份最先）。
      const 未登录 = yield* 发保存(null, { projectId: 项目写, terms: ["合法词条"] }, { 关门: true })
      expect(未登录.status).toBe(401)
      expect(未登录.headers.get("content-type") ?? "").toContain("application/json")
      expect(yield* 读回<{ error: string; code: string }>(未登录)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })
      const 未登录坏体 = yield* 发保存(null, undefined, { 关门: true, 原文: "{" })
      expect(未登录坏体.status).toBe(401)
      expect(yield* 读回<{ error: string; code: string }>(未登录坏体)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })
      // 开着全局身份门时由中间件先回 401，且同为统一 JSON。
      const 门401 = yield* 发保存(null, { projectId: 项目写, terms: [] })
      expect(门401.status).toBe(401)
      expect(yield* 读回<{ error: string; code: string }>(门401)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      yield* 清空词表(项目写)
      const 基线 = yield* 发保存(属主, { projectId: 项目写, terms: ["基线词一"] })
      expect(基线.status).toBe(200)

      const 坏请求: readonly { readonly body?: unknown; readonly 原文?: string; readonly 标记?: string }[] = [
        { 原文: "{" },
        { body: [] },
        { body: null },
        { body: "文本" },
        { body: {} },
        { body: { terms: ["合法词条"] } },
        { body: { projectId: 123, terms: [] } },
        { body: { projectId: 项目写 } },
        { body: { projectId: 项目写, terms: "合法词条" } },
        { body: { projectId: 项目写, terms: ["秘密词条", 123] }, 标记: "秘密词条" },
        { body: { projectId: "", terms: [] } },
        { body: { projectId: "../x", terms: [] } },
        { body: { projectId: "a/b", terms: [] } },
      ]
      for (const 项 of 坏请求) {
        const 选项 = 项.原文 !== undefined ? { 原文: 项.原文 } : {}
        const 响应 = yield* 发保存(属主, 项.body, 选项)
        expect(响应.status).toBe(400)
        expect(响应.headers.get("content-type") ?? "").toContain("application/json")
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体.code).toBe("bad_request")
        expect(typeof 体.error).toBe("string")
        if (项.标记 !== undefined) expect(JSON.stringify(体)).not.toContain(项.标记)
      }
      expect((yield* 读快照(属主, 项目写)).project).toEqual(["基线词一"])
    }),
  )

  it("[FR-007] 保存成功/非法/超限/越权路径均不把词条原文写入日志", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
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
        const 成功 = yield* 发保存(属主, { projectId: 项目写, terms: ["日志探测词甲"] })
        expect(成功.status).toBe(200)
        expect((yield* 读回<GlossarySnapshot>(成功)).project).toEqual(["日志探测词甲"])

        const 非法 = yield* 发保存(属主, { projectId: 项目写, terms: ["日志探测词甲", "日志探测 词乙"] })
        expect(非法.status).toBe(400)
        const 非法文本 = JSON.stringify(yield* 读回<{ error: string; code: string }>(非法))
        expect(非法文本).not.toContain("日志探测")

        const 超限词 = Array.from({ length: 1001 }, (_, index) => `日志超限词${String(index).padStart(3, "0")}`)
        const 超限 = yield* 发保存(属主, { projectId: 项目写, terms: 超限词 })
        expect(超限.status).toBe(409)
        const 超限文本 = JSON.stringify(yield* 读回<{ error: string; code: string }>(超限))
        expect(超限文本).not.toContain("日志超限")

        const 越权 = yield* 发保存(成员, { projectId: 项目写, terms: ["越权日志词"] })
        expect(越权.status).toBe(403)
        expect(JSON.stringify(yield* 读回<{ error: string; code: string }>(越权))).not.toContain("越权日志词")

        expect((yield* 读快照(属主, 项目写)).project).toEqual(["日志探测词甲"])
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }
      expect(日志.filter((行) => /日志探测|日志超限|越权日志/.test(行))).toEqual([])
    }),
  )
})

describe("[FR-006][FR-008][FR-014][FR-015][FR-016][FR-021] 032 T011 全局词表接口", () => {
  it("[FR-006][FR-015][FR-016] 未登录 GET/PUT 全局 ⇒ 401 统一 JSON unauthorized（身份先于体校验）", () =>
    Effect.gen(function* () {
      const 读 = yield* 无门App(全局词表URL)
      expect(读.status).toBe(401)
      expect(读.headers.get("content-type") ?? "").toContain("application/json")
      expect(yield* 读回<{ error: string; code: string }>(读)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      const 写 = yield* 发全局保存(null, { terms: ["合法全局词"] }, { 关门: true })
      expect(写.status).toBe(401)
      expect(写.headers.get("content-type") ?? "").toContain("application/json")
      expect(yield* 读回<{ error: string; code: string }>(写)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      // 身份最先：坏体也先回 401，不进入 body 解析。
      const 坏体 = yield* 发全局保存(null, undefined, { 关门: true, 原文: "{" })
      expect(坏体.status).toBe(401)
      expect(yield* 读回<{ error: string; code: string }>(坏体)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      // 开着全局身份门时由中间件先回 401，且同为统一 JSON。
      for (const 门响应 of [
        yield* 发全局请求(null),
        yield* 发全局保存(null, { terms: [] }),
        yield* 发保存(null, { projectId: 项目写, terms: [] }),
      ]) {
        expect(门响应.status).toBe(401)
        expect(门响应.headers.get("content-type") ?? "").toContain("application/json")
        expect(yield* 读回<{ error: string; code: string }>(门响应)).toEqual({
          error: "unauthorized",
          code: "unauthorized",
        })
      }
      expect((yield* 无门App(全局词表URL, { method: "PUT" })).status).toBe(401)
    }),
  )

  it("[FR-006][FR-015] 任意登录用户可读全局快照：非管理员只读、管理员可管理、字段严格", () =>
    Effect.gen(function* () {
      const 只读期望: GlobalGlossarySnapshot = {
        global: 全局有序,
        limits: 全局上限,
        counts: { global: 2 },
        canManageGlobal: false,
      }
      for (const 只读用户 of [属主, 成员, 非成员]) {
        const 响应 = yield* 发全局请求(只读用户)
        expect(响应.status).toBe(200)
        expect(响应.headers.get("content-type") ?? "").toContain("application/json")
        const 体 = yield* 读回<GlobalGlossarySnapshot>(响应)
        expect(体).toEqual(只读期望)
        expect(Object.keys(体).sort()).toEqual(["canManageGlobal", "counts", "global", "limits"])
        expect(Object.keys(体.limits).sort()).toEqual(["global", "termMax", "termMin"])
        expect(Object.keys(体.counts).sort()).toEqual(["global"])
      }

      const 管理体 = yield* 读全局快照(管理员)
      expect(管理体).toEqual({ ...只读期望, canManageGlobal: true })
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-006][FR-008][FR-016] 非管理员 PUT 全局 ⇒ 403 forbidden（权限先于词条校验），不改全局", () =>
    Effect.gen(function* () {
      yield* 重置全局种子()
      for (const 用户 of [属主, 成员, 非成员]) {
        const 响应 = yield* 发全局保存(用户, { terms: ["越权全局词"] })
        expect(响应.status).toBe(403)
        expect(响应.headers.get("content-type") ?? "").toContain("application/json")
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体).toEqual({ error: "只有系统管理员能维护全局专有名词表", code: "forbidden" })
        expect(JSON.stringify(体)).not.toContain("越权全局词")
      }

      // 权限判定先于规范化：非法/超限词条也仍是 403。
      const 非法 = yield* 发全局保存(成员, { terms: ["有 空格"] })
      expect(非法.status).toBe(403)
      const 非法体 = yield* 读回<{ error: string; code: string }>(非法)
      expect(非法体).toEqual({ error: "只有系统管理员能维护全局专有名词表", code: "forbidden" })
      expect(JSON.stringify(非法体)).not.toContain("有 空格")

      const 超限 = yield* 发全局保存(属主, { terms: 造超限词条(101) })
      expect(超限.status).toBe(403)
      const 超限体 = yield* 读回<{ error: string; code: string }>(超限)
      expect(超限体).toEqual({ error: "只有系统管理员能维护全局专有名词表", code: "forbidden" })
      expect(JSON.stringify(超限体)).not.toContain("词条000")

      expect(yield* 读全局快照(管理员)).toEqual({
        global: 全局有序,
        limits: 全局上限,
        counts: { global: 2 },
        canManageGlobal: true,
      })
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-006][FR-008][FR-014][FR-015][FR-016] 管理员（非项目 owner）批量保存：trim/去重/排序、最新快照、无 audit_event", () =>
    Effect.gen(function* () {
      // 管理员在项目甲只是 member（非 owner）：全局写权来自 isAdmin，不依赖项目角色。
      const 项目快照 = yield* 读快照(管理员, 项目甲)
      expect(项目快照.canManageProject).toBe(false)
      expect(项目快照.canManageGlobal).toBe(true)

      yield* 清空全局表()
      const 审前 = yield* 读审计条数()
      const 响应 = yield* 发全局保存(管理员, {
        terms: [" 证据行动组织 ", "无淡季", "证据行动组织", "", "   ", "格洛丽亚"],
      })
      expect(响应.status).toBe(200)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      const 体 = yield* 读回<GlobalGlossarySnapshot>(响应)
      const 期望: GlobalGlossarySnapshot = {
        global: ["无淡季", "格洛丽亚", "证据行动组织"],
        limits: 全局上限,
        counts: { global: 3 },
        canManageGlobal: true,
      }
      expect(体).toEqual(期望)
      expect(Object.keys(体).sort()).toEqual(["canManageGlobal", "counts", "global", "limits"])
      expect(Object.keys(体.limits).sort()).toEqual(["global", "termMax", "termMin"])
      expect(Object.keys(体.counts).sort()).toEqual(["global"])
      expect(yield* 读全局快照(管理员)).toEqual(期望)
      expect(yield* 读审计条数()).toBe(审前)

      // 落库属性：scope=global、project_id NULL、created_by 当前管理员、时间 Unix 秒。
      const 行列表 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`
            select term, scope, project_id, created_by, time_created, time_updated
            from auth.voice_glossary
            where scope = 'global'
            order by term asc
          `),
        ),
      )
      expect(行列表.map((行) => String(行.term))).toEqual(["无淡季", "格洛丽亚", "证据行动组织"])
      for (const 行 of 行列表) {
        expect(行.scope).toBe("global")
        expect(行.project_id).toBeNull()
        expect(行.created_by).toBe(管理员.id)
        expect(Number(行.time_created)).toBeLessThan(1_000_000_000_000)
        expect(Number(行.time_updated)).toBeGreaterThan(0)
      }
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-008][FR-015][FR-016] 管理员删除单条与清空全局词表（空表合法）", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const 两词 = yield* 发全局保存(管理员, { terms: ["保留词甲", "删除词乙"] })
      expect(两词.status).toBe(200)
      expect((yield* 读回<GlobalGlossarySnapshot>(两词)).global).toEqual(["保留词甲", "删除词乙"])

      const 留一 = yield* 发全局保存(管理员, { terms: ["保留词甲"] })
      expect(留一.status).toBe(200)
      expect((yield* 读回<GlobalGlossarySnapshot>(留一)).global).toEqual(["保留词甲"])
      expect((yield* 读全局快照(管理员)).counts).toEqual({ global: 1 })

      const 清空 = yield* 发全局保存(管理员, { terms: [] })
      expect(清空.status).toBe(200)
      const 清空体 = yield* 读回<GlobalGlossarySnapshot>(清空)
      expect(清空体).toEqual({
        global: [],
        limits: 全局上限,
        counts: { global: 0 },
        canManageGlobal: true,
      })
      expect(yield* 读全局快照(管理员)).toEqual(清空体)

      const 行 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`select count(*)::int as n from auth.voice_glossary where scope = 'global'`),
        ),
      )
      expect(Number(行[0]?.n ?? 0)).toBe(0)
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-008][FR-016] 全局 1000 条边界可保存；1001 条 ⇒ 409 too_many_terms 原子拒绝", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const 基线 = yield* 发全局保存(管理员, { terms: ["基线全局词一", "基线全局词二"] })
      expect(基线.status).toBe(200)
      expect((yield* 读回<GlobalGlossarySnapshot>(基线)).global).toEqual(["基线全局词一", "基线全局词二"])

      const 超限 = yield* 发全局保存(管理员, { terms: 造超限词条(1001) })
      expect(超限.status).toBe(409)
      expect(超限.headers.get("content-type") ?? "").toContain("application/json")
      const 超限体 = yield* 读回<{ error: string; code: string }>(超限)
      expect(超限体).toEqual({ error: "全局专有名词表最多 1000 条", code: "too_many_terms" })
      const 超限文本 = JSON.stringify(超限体)
      expect(超限文本).not.toContain("词条000")
      expect(超限文本).not.toContain("基线全局词")
      expect((yield* 读全局快照(管理员)).global).toEqual(["基线全局词一", "基线全局词二"])

      const 一千 = 造超限词条(1000)
      const 边界 = yield* 发全局保存(管理员, { terms: 一千 })
      expect(边界.status).toBe(200)
      const 边界体 = yield* 读回<GlobalGlossarySnapshot>(边界)
      expect(边界体.global).toHaveLength(1000)
      expect(new Set(边界体.global).size).toBe(1000)
      expect(边界体.global).toEqual(一千)
      expect(边界体.counts).toEqual({ global: 1000 })
      expect((yield* 读全局快照(管理员)).global).toEqual(一千)
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-008][FR-016] 管理员非法词条 ⇒ 400 invalid_term 带 index、不回显、原全局不变", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const 基线 = yield* 发全局保存(管理员, { terms: ["基线全局词一", "基线全局词二"] })
      expect(基线.status).toBe(200)

      const 响应 = yield* 发全局保存(管理员, {
        terms: [" 合法全局词 ", "重复全局词", "有无 空格"],
      })
      expect(响应.status).toBe(400)
      expect(响应.headers.get("content-type") ?? "").toContain("application/json")
      const 体 = yield* 读回<{ error: string; code: string; index?: number }>(响应)
      expect(体).toEqual({ error: "词条不合法", code: "invalid_term", index: 2 })
      const 响应文本 = JSON.stringify(体)
      expect(响应文本).not.toContain("有无 空格")
      expect(响应文本).not.toContain("合法全局词")
      expect(响应文本).not.toContain("基线全局")
      expect((yield* 读全局快照(管理员)).global).toEqual(["基线全局词一", "基线全局词二"])

      const 各类非法: readonly { readonly term: string; readonly 原文?: string }[] = [
        { term: "a" },
        { term: "超".repeat(31), 原文: "超超" },
        { term: "含,逗号", 原文: "含,逗号" },
        { term: "含、顿号", 原文: "含、顿号" },
        { term: "含\n换行", 原文: "含\n换行" },
      ]
      for (const 项 of 各类非法) {
        const 非法响应 = yield* 发全局保存(管理员, { terms: ["基线全局词一", 项.term] })
        expect(非法响应.status).toBe(400)
        const 非法体 = yield* 读回<{ error: string; code: string; index?: number }>(非法响应)
        expect(非法体).toEqual({ error: "词条不合法", code: "invalid_term", index: 1 })
        const 文本 = JSON.stringify(非法体)
        expect(文本).not.toContain("基线全局")
        if (项.原文 !== undefined) expect(文本).not.toContain(项.原文)
      }
      expect((yield* 读全局快照(管理员)).global).toEqual(["基线全局词一", "基线全局词二"])
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-006][FR-016] 全局保存坏体/缺字段/类型错 ⇒ 400 bad_request，不改全局", () =>
    Effect.gen(function* () {
      yield* 重置全局种子()
      const 坏请求: readonly { readonly body?: unknown; readonly 原文?: string; readonly 标记?: string }[] = [
        { 原文: "{" },
        { body: [] },
        { body: null },
        { body: "文本" },
        { body: {} },
        { body: { terms: "合法全局词" } },
        { body: { terms: ["秘密全局词", 123] }, 标记: "秘密全局词" },
      ]
      for (const 项 of 坏请求) {
        const 选项 = 项.原文 !== undefined ? { 原文: 项.原文 } : {}
        const 响应 = yield* 发全局保存(管理员, 项.body, 选项)
        expect(响应.status).toBe(400)
        expect(响应.headers.get("content-type") ?? "").toContain("application/json")
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体.code).toBe("bad_request")
        expect(typeof 体.error).toBe("string")
        if (项.标记 !== undefined) expect(JSON.stringify(体)).not.toContain(项.标记)
      }
      expect((yield* 读全局快照(管理员)).global).toEqual(全局有序)
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-006][FR-014][FR-015] 全局继承到项目快照；项目/全局同名去重且项目优先；非成员项目读取权限不变", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目全局)
      yield* 清空全局表()
      const 存全局 = yield* 发全局保存(管理员, { terms: ["共享词", "全局甲"] })
      expect(存全局.status).toBe(200)
      expect((yield* 读回<GlobalGlossarySnapshot>(存全局)).global).toEqual(["全局甲", "共享词"])

      const 继承体 = yield* 读快照(属主, 项目全局)
      expect(继承体).toEqual({
        projectId: 项目全局,
        project: [],
        global: ["全局甲", "共享词"],
        effective: ["全局甲", "共享词"],
        limits: 上限,
        counts: { project: 0, global: 2, effective: 2 },
        canManageProject: true,
        canManageGlobal: false,
      })

      const 存项目 = yield* 发保存(属主, { projectId: 项目全局, terms: ["共享词", "项目专属"] })
      expect(存项目.status).toBe(200)
      const 合并体 = yield* 读回<GlossarySnapshot>(存项目)
      expect(合并体.project).toEqual(["共享词", "项目专属"])
      expect(合并体.global).toEqual(["全局甲", "共享词"])
      expect(合并体.effective).toEqual(["共享词", "项目专属", "全局甲"])
      expect(合并体.counts).toEqual({ project: 2, global: 2, effective: 3 })
      expect(yield* 读快照(属主, 项目全局)).toEqual(合并体)

      // 非成员（含平台管理员非成员）读取项目词表仍是 403，不因全局表读写权限而扩大。
      const 非成员读 = yield* 发(非成员, 词表URL(项目甲))
      expect(非成员读.status).toBe(403)
      const 非成员体 = yield* 读回<{ error: string; code: string }>(非成员读)
      expect(非成员体.code).toBe("forbidden")
      expect(JSON.stringify(非成员体)).not.toContain("全局甲")
      expect(JSON.stringify(非成员体)).not.toContain("共享词")

      const 管理员读 = yield* 发(管理员, 词表URL(项目乙))
      expect(管理员读.status).toBe(403)
      expect((yield* 读回<{ code: string }>(管理员读)).code).toBe("forbidden")
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-007][FR-016] 全局读取/保存/非法/超限/越权路径均不把词条原文写入日志", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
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
        const 读 = yield* 发全局请求(管理员)
        expect(读.status).toBe(200)

        const 成功 = yield* 发全局保存(管理员, { terms: ["日志全局词甲"] })
        expect(成功.status).toBe(200)
        expect((yield* 读回<GlobalGlossarySnapshot>(成功)).global).toEqual(["日志全局词甲"])

        const 非法 = yield* 发全局保存(管理员, { terms: ["日志全局词甲", "日志全局 词乙"] })
        expect(非法.status).toBe(400)
        expect(JSON.stringify(yield* 读回<{ error: string; code: string }>(非法))).not.toContain("日志全局")

        const 超限词 = Array.from(
          { length: 1001 },
          (_, index) => `日志全局超限词${String(index).padStart(3, "0")}`,
        )
        const 超限 = yield* 发全局保存(管理员, { terms: 超限词 })
        expect(超限.status).toBe(409)
        expect(JSON.stringify(yield* 读回<{ error: string; code: string }>(超限))).not.toContain("日志全局")

        const 越权 = yield* 发全局保存(成员, { terms: ["越权全局日志词"] })
        expect(越权.status).toBe(403)
        expect(JSON.stringify(yield* 读回<{ error: string; code: string }>(越权))).not.toContain("越权全局")

        expect((yield* 读全局快照(管理员)).global).toEqual(["日志全局词甲"])
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }
      expect(日志.filter((行) => /日志全局|越权全局/.test(行))).toEqual([])
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-016] 全局 DB 约束/内部错误 ⇒ 409/500、事务回滚且日志只记元数据", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const 基线 = yield* 发全局保存(管理员, { terms: ["基线全局词一", "基线全局词二"] })
      expect(基线.status).toBe(200)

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
        yield* 装写失败触发器()

        // 23505 约束冲突发生在删除旧行/更新保留行之后 ⇒ 必须整事务回滚。
        const 冲突响应 = yield* 发全局保存(管理员, { terms: ["基线全局词一", "conflict-global"] })
        expect(冲突响应.status).toBe(409)
        const 冲突体 = yield* 读回<{ error: string; code: string }>(冲突响应)
        expect(冲突体.code).toBe("constraint_conflict")
        expect(Object.keys(冲突体).sort()).toEqual(["code", "error"])
        const 冲突文本 = JSON.stringify(冲突体)
        expect(冲突文本).not.toContain("基线全局")
        expect(冲突文本).not.toContain("conflict-global")
        expect(冲突文本).not.toContain("23505")
        expect(冲突文本.toLowerCase()).not.toContain("insert")
        expect((yield* 读全局快照(管理员)).global).toEqual(["基线全局词一", "基线全局词二"])

        // 非约束 DB 错误 ⇒ 500 internal_error，同样回滚且不泄露原文/SQL。
        const 内部响应 = yield* 发全局保存(管理员, { terms: ["基线全局词一", "internal-global"] })
        expect(内部响应.status).toBe(500)
        const 内部体 = yield* 读回<{ error: string; code: string }>(内部响应)
        expect(内部体.code).toBe("internal_error")
        expect(Object.keys(内部体).sort()).toEqual(["code", "error"])
        const 内部文本 = JSON.stringify(内部体)
        expect(内部文本).not.toContain("基线全局")
        expect(内部文本).not.toContain("internal-global")
        expect(内部文本.toLowerCase()).not.toContain("simulated")
        expect(内部文本.toLowerCase()).not.toContain("insert")
        expect(内部文本.toLowerCase()).not.toContain("voice_glossary")
        expect((yield* 读全局快照(管理员)).global).toEqual(["基线全局词一", "基线全局词二"])
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }

      const 全文 = 日志.join("\n").toLowerCase()
      for (const 敏感 of ["基线全局", "conflict-global", "internal-global", "simulated"]) {
        expect(日志.filter((行) => 行.toLowerCase().includes(敏感))).toEqual([])
      }
      for (const 关键字 of ["insert", "delete", "update", "select", "voice_glossary"]) {
        expect(全文).not.toContain(关键字)
      }
    }).pipe(Effect.ensuring(拆写失败触发器()), Effect.ensuring(重置全局种子())),
  )

  it("[FR-016] 读取全局 DB 异常 ⇒ 500 internal_error，不返回 SQL/词条原文且日志只记操作", () =>
    Effect.gen(function* () {
      yield* 重置全局种子()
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
        yield* Effect.promise(() =>
          pg!.db.execute(sql`alter table auth.voice_glossary rename to voice_glossary_route_global_tmp`),
        )
        const 响应 = yield* 发全局请求(管理员).pipe(
          Effect.ensuring(
            Effect.promise(() =>
              pg!.db.execute(sql`alter table auth.voice_glossary_route_global_tmp rename to voice_glossary`),
            ),
          ),
        )
        expect(响应.status).toBe(500)
        const 体 = yield* 读回<{ error: string; code: string }>(响应)
        expect(体.code).toBe("internal_error")
        expect(Object.keys(体).sort()).toEqual(["code", "error"])
        const 文本 = JSON.stringify(体)
        expect(文本).not.toContain("全局词甲")
        expect(文本).not.toContain("全局词乙")
        expect(文本.toLowerCase()).not.toContain("select")
        expect(文本.toLowerCase()).not.toContain("voice_glossary")
      } finally {
        console.log = 原.log
        console.warn = 原.warn
        console.error = 原.error
        console.info = 原.info
        console.debug = 原.debug
      }
      expect(日志.filter((行) => /全局词甲|全局词乙|select|voice_glossary/i.test(行))).toEqual([])
    }).pipe(Effect.ensuring(重置全局种子())),
  )

  it("[FR-021] 环境变量 OPENHIVE_VOICE_GLOSSARY 不自动导入全局表/项目快照", () =>
    Effect.gen(function* () {
      const 原env = process.env.OPENHIVE_VOICE_GLOSSARY
      try {
        process.env.OPENHIVE_VOICE_GLOSSARY = "环境独有词,环境第二词"
        yield* 清空全局表()
        const 全局 = yield* 读全局快照(管理员)
        expect(全局.global).toEqual([])
        expect(全局.counts).toEqual({ global: 0 })
        const 行 = rowsOf(
          yield* Effect.promise(() =>
            pg!.db.execute(sql`select count(*)::int as n from auth.voice_glossary where scope = 'global'`),
          ),
        )
        expect(Number(行[0]?.n ?? 0)).toBe(0)

        yield* 清空词表(项目空)
        const 项目 = yield* 读快照(属主, 项目空)
        expect(项目.project).toEqual([])
        expect(项目.global).toEqual([])
        expect(项目.effective).toEqual([])
        expect(项目.effective).not.toContain("环境独有词")
        const 项目行 = rowsOf(
          yield* Effect.promise(() =>
            pg!.db.execute(
              sql`select count(*)::int as n from auth.voice_glossary where scope = 'project' and project_id = ${项目空}`,
            ),
          ),
        )
        expect(Number(项目行[0]?.n ?? 0)).toBe(0)
      } finally {
        if (原env === undefined) delete process.env.OPENHIVE_VOICE_GLOSSARY
        else process.env.OPENHIVE_VOICE_GLOSSARY = 原env
      }
    }).pipe(Effect.ensuring(重置全局种子())),
  )
})

const 未用URL = (projectId: string, days?: number | string) =>
  `/openhive/voice/glossary/unused?projectId=${encodeURIComponent(projectId)}${days === undefined ? "" : `&days=${days}`}`
const 全局未用URL = (days?: number) => `/openhive/voice/glossary/global/unused${days === undefined ? "" : `?days=${days}`}`
const 清理URL = "/openhive/voice/glossary/cleanup"
const 恢复URL = "/openhive/voice/glossary/restore"

function 发维护请求(
  subject: TokenSubject | null,
  url: string,
  method: string,
  body?: unknown,
  options: { readonly 关门?: boolean } = {},
) {
  return Effect.gen(function* () {
    const headers = new Headers()
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    if (body !== undefined) headers.set("content-type", "application/json")
    const app = options.关门 === true ? 无门App : openApp
    return yield* app(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  })
}

/** 90 天未命中清理测试夹具：在项目写写入若干带创建/命中时间的词条。 */
const 种未命中夹具 = (now: number) =>
  Effect.promise(() =>
    pg!.db.execute(sql`
      insert into auth.voice_glossary
        (id, scope, project_id, term, created_by, time_created, time_updated, match_count, last_matched_at)
      values
        ('gl-maint-u1', 'project', ${项目写}, '旧未命中词', null, ${now - 91 * 86400}, ${now - 91 * 86400}, 0, null),
        ('gl-maint-u2', 'project', ${项目写}, '新词未满期', null, ${now - 3 * 86400}, ${now - 3 * 86400}, 0, null),
        ('gl-maint-u3', 'project', ${项目写}, '旧近期命中词', null, ${now - 200 * 86400}, ${now - 200 * 86400}, 2, ${now - 86400})
    `),
  )

describe("[FR-006][FR-015][FR-016] 032 扩展 · 90 天未命中查询、软删除清理与恢复", () => {
  it("[FR-006][FR-015] 项目未命中查询：成员/属主可读、非成员 403、未登录 401；90 天窗口与 days 校验", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const now = Math.floor(Date.now() / 1000)
      yield* 种未命中夹具(now)

      const 属主响应 = yield* 发维护请求(属主, 未用URL(项目写), "GET")
      expect(属主响应.status).toBe(200)
      const 属主体 = yield* 读回<{
        projectId: string
        days: number
        terms: Array<{ term: string; matchCount: number; lastMatchedAt: number | null; timeCreated: number }>
      }>(属主响应)
      expect(属主体.projectId).toBe(项目写)
      expect(属主体.days).toBe(90)
      expect(属主体.terms.map((项) => 项.term)).toEqual(["旧未命中词"])
      expect(属主体.terms[0]).toEqual({
        term: "旧未命中词",
        matchCount: 0,
        lastMatchedAt: null,
        timeCreated: now - 91 * 86400,
      })

      // 普通成员可读；自定义窗口与 days 非法输入。
      const 成员响应 = yield* 发维护请求(成员, 未用URL(项目写, 2), "GET")
      expect(成员响应.status).toBe(200)
      const 成员体 = yield* 读回<{ days: number; terms: Array<{ term: string }> }>(成员响应)
      expect(成员体.days).toBe(2)
      expect(成员体.terms.map((项) => 项.term)).toEqual(["旧未命中词", "新词未满期"])

      for (const bad of [0, -1, 1.5, 9999, "abc"]) {
        const 响应 = yield* 发维护请求(属主, 未用URL(项目写, bad), "GET")
        expect(响应.status).toBe(400)
        expect((yield* 读回<{ code: string }>(响应)).code).toBe("bad_request")
      }

      const 非成员响应 = yield* 发维护请求(非成员, 未用URL(项目写), "GET")
      expect(非成员响应.status).toBe(403)
      const 非成员文本 = JSON.stringify(yield* 读回<{ error: string; code: string }>(非成员响应))
      expect(非成员文本).not.toContain("旧未命中词")

      const 未登录 = yield* 发维护请求(null, 未用URL(项目写), "GET", undefined, { 关门: true })
      expect(未登录.status).toBe(401)
      expect(yield* 读回<{ error: string; code: string }>(未登录)).toEqual({
        error: "unauthorized",
        code: "unauthorized",
      })

      const 缺参 = yield* 发维护请求(属主, "/openhive/voice/glossary/unused", "GET")
      expect(缺参.status).toBe(400)
    }),
    20_000,
  )

  it("[FR-006][FR-015] 全局未命中查询：仅系统管理员可读（非管理员 403、未登录 401）", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const now = Math.floor(Date.now() / 1000)
      yield* Effect.promise(() =>
        pg!.db.execute(sql`
          insert into auth.voice_glossary
            (id, scope, project_id, term, created_by, time_created, time_updated, match_count, last_matched_at)
          values
            ('gl-maint-gu', 'global', null, '全局旧词', null, ${now - 120 * 86400}, ${now - 120 * 86400}, 0, null)
        `),
      )

      const 管理员响应 = yield* 发维护请求(管理员, 全局未用URL(), "GET")
      expect(管理员响应.status).toBe(200)
      const 体 = yield* 读回<{ days: number; terms: Array<{ term: string }> }>(管理员响应)
      expect(体.days).toBe(90)
      expect(体.terms.map((项) => 项.term)).toEqual(["全局旧词"])

      const 属主响应 = yield* 发维护请求(属主, 全局未用URL(), "GET")
      expect(属主响应.status).toBe(403)
      expect((yield* 读回<{ code: string }>(属主响应)).code).toBe("forbidden")

      const 未登录 = yield* 发维护请求(null, 全局未用URL(), "GET", undefined, { 关门: true })
      expect(未登录.status).toBe(401)
    }).pipe(Effect.ensuring(重置全局种子())),
    20_000,
  )

  it("[FR-006][FR-011][FR-016] 清理与恢复：仅属主可写、成员/管理员非属主 403；软删除后快照隐藏、可恢复", () =>
    Effect.gen(function* () {
      yield* 清空词表(项目写)
      const now = Math.floor(Date.now() / 1000)
      yield* 种未命中夹具(now)

      // 权限：成员、非成员、平台管理员非属主都不能清理/恢复。
      for (const [主体, error] of [
        [成员, "只有项目属主能维护专有名词表"],
        [管理员, "只有项目属主能维护专有名词表"],
        [非成员, "不是该项目成员"],
      ] as const) {
        const 拒绝清理 = yield* 发维护请求(主体, 清理URL, "POST", {
          scope: "project",
          projectId: 项目写,
          terms: ["旧未命中词"],
        })
        expect(拒绝清理.status).toBe(403)
        expect((yield* 读回<{ error: string; code: string }>(拒绝清理)).error).toBe(error)
      }

      // 属主清理：软删除成功，快照/未命中列表都不再包含该词，但库里保留软删除行。
      const 清理 = yield* 发维护请求(属主, 清理URL, "POST", {
        scope: "project",
        projectId: 项目写,
        terms: ["旧未命中词", "不存在词"],
      })
      expect(清理.status).toBe(200)
      expect(yield* 读回<{ scope: string; cleaned: string[] }>(清理)).toEqual({
        scope: "project",
        cleaned: ["旧未命中词"],
      })
      const 清理后快照 = yield* 读快照(属主, 项目写)
      expect(清理后快照.project).not.toContain("旧未命中词")
      const 清理后未用 = yield* 发维护请求(属主, 未用URL(项目写), "GET")
      expect((yield* 读回<{ terms: Array<{ term: string }> }>(清理后未用)).terms.map((项) => 项.term)).toEqual([])
      const 软删行 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`select term, time_deleted from auth.voice_glossary where scope = 'project' and project_id = ${项目写} and term = '旧未命中词'`),
        ),
      )
      expect(软删行).toHaveLength(1)
      expect(Number(软删行[0]?.time_deleted ?? 0)).toBeGreaterThan(0)

      // 成员不能恢复。
      const 成员恢复 = yield* 发维护请求(成员, 恢复URL, "POST", {
        scope: "project",
        projectId: 项目写,
        terms: ["旧未命中词"],
      })
      expect(成员恢复.status).toBe(403)

      const 恢复 = yield* 发维护请求(属主, 恢复URL, "POST", {
        scope: "project",
        projectId: 项目写,
        terms: ["旧未命中词"],
      })
      expect(恢复.status).toBe(200)
      expect(yield* 读回<{ scope: string; restored: string[] }>(恢复)).toEqual({
        scope: "project",
        restored: ["旧未命中词"],
      })
      expect((yield* 读快照(属主, 项目写)).project).toContain("旧未命中词")

      // 坏请求体：非 JSON、缺 scope、scope 非法、terms 非字符串数组、project 缺 projectId。
      const 坏体 = [
        [{ scope: "project", projectId: 项目写, terms: "旧未命中词" }, 400],
        [{ scope: "project", projectId: 项目写, terms: ["有 空格"] }, 400],
        [{ scope: "project", terms: ["旧未命中词"] }, 400],
        [{ scope: "personal", projectId: 项目写, terms: ["旧未命中词"] }, 400],
        [{ scope: "global", projectId: 项目写, terms: ["旧未命中词"] }, 400],
      ] as const
      for (const [body, status] of 坏体) {
        const 响应 = yield* 发维护请求(属主, 清理URL, "POST", body)
        expect(响应.status).toBe(status)
      }
      const 非法JSON = yield* Effect.gen(function* () {
        const headers = new Headers({ "content-type": "application/json" })
        headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(属主)}`)
        return yield* openApp(清理URL, { method: "POST", headers, body: "{" })
      })
      expect(非法JSON.status).toBe(400)
    }),
    20_000,
  )

  it("[FR-006][FR-008][FR-016] 全局清理/恢复：仅系统管理员可写；软删除后全局快照隐藏并可恢复", () =>
    Effect.gen(function* () {
      yield* 清空全局表()
      const now = Math.floor(Date.now() / 1000)
      yield* Effect.promise(() =>
        pg!.db.execute(sql`
          insert into auth.voice_glossary
            (id, scope, project_id, term, created_by, time_created, time_updated, match_count, last_matched_at)
          values
            ('gl-maint-gc', 'global', null, '全局待清理词', null, ${now - 120 * 86400}, ${now - 120 * 86400}, 0, null)
        `),
      )

      const 非管理员 = yield* 发维护请求(属主, 清理URL, "POST", { scope: "global", terms: ["全局待清理词"] })
      expect(非管理员.status).toBe(403)
      expect((yield* 读回<{ error: string; code: string }>(非管理员)).error).toBe("只有系统管理员能维护全局专有名词表")

      const 清理 = yield* 发维护请求(管理员, 清理URL, "POST", { scope: "global", terms: ["全局待清理词"] })
      expect(清理.status).toBe(200)
      expect(yield* 读回<{ scope: string; cleaned: string[] }>(清理)).toEqual({
        scope: "global",
        cleaned: ["全局待清理词"],
      })
      expect((yield* 读全局快照(管理员)).global).toEqual([])

      const 非管理员恢复 = yield* 发维护请求(属主, 恢复URL, "POST", { scope: "global", terms: ["全局待清理词"] })
      expect(非管理员恢复.status).toBe(403)

      const 恢复 = yield* 发维护请求(管理员, 恢复URL, "POST", { scope: "global", terms: ["全局待清理词"] })
      expect(恢复.status).toBe(200)
      expect(yield* 读回<{ scope: string; restored: string[] }>(恢复)).toEqual({
        scope: "global",
        restored: ["全局待清理词"],
      })
      expect((yield* 读全局快照(管理员)).global).toEqual(["全局待清理词"])

      const 未登录 = yield* 发维护请求(null, 清理URL, "POST", { scope: "global", terms: ["全局待清理词"] }, { 关门: true })
      expect(未登录.status).toBe(401)
    }).pipe(Effect.ensuring(重置全局种子())),
    20_000,
  )
})
