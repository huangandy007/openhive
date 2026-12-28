import { afterAll, beforeAll, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { ConfigProvider, Context, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { User } from "@opencode-ai/core/user"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint } from "@opencode-ai/auth/test-support"
import { startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceStore } from "../../src/project/instance-store"
import type { InstanceContext } from "../../src/project/instance-context"
import { Provider } from "../../src/provider/provider"
import { OpenhivePg } from "../../src/server/openhive/pg"
import { OpenhiveVoiceProofread, type 文本生成器 } from "../../src/server/openhive/voice-proofread"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { testEffect } from "../lib/effect"

/**
 * 语音定稿 LLM 校对的 HTTP 出口（025 扩展，2026-12-13）：`POST /openhive/voice/proofread`。
 *
 * 这里钉的是**入口契约**：
 * 1. 没登录 401；请求体缺字段 / 类型不对 400；
 * 2. 模型解析不了、调不通 ⇒ **200 + 原文**（fail-open）。校对是增强不是关卡，
 *    报错给用户只会打断正在进行的口述；
 * 3. 空文本 / 超长文本不碰模型，同样 200 + 原文。
 *
 * 「模型能改对」由同目录 `openhive-voice-proofread.test.ts` 的假 `call` 钉；
 * 真模型能不能改对是**真栈验收**的事，不在单测里假装覆盖。
 */

const it = testEffect(Layer.empty)

const SECRET = "b1c2d3e4f5g6h7i8j9k0l1m2n3o4p5q6"

const ME: TokenSubject = {
  id: "aaaaaaaa-2222-4222-8222-222222222222",
  policeNo: "940002",
  name: "民警己",
  isAdmin: false,
}

/** 客户端契约：**写字面量，不 import 生产常量**（`#003-05`）。 */
const PROOFREAD = "/openhive/voice/proofread"

const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })

afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${ME.id}, ${ME.policeNo}, ${ME.name}, 'x', 'x', '基座单位', '甲部门', '基座科室', 1, 0, 'h', 0)
  `)
})

const OPEN: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
}

function realApp(env: Record<string, string | undefined>) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
    { disableLogger: true },
  ).handler

  return (url: string, init?: RequestInit) =>
    Effect.promise(() =>
      Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)),
    )
}

const openApp = realApp(OPEN)

const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const as = (subject: TokenSubject | null, url: string, init?: RequestInit) =>
  Effect.gen(function* () {
    const headers = new Headers(init?.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

const post = (subject: TokenSubject | null, body: unknown) =>
  as(subject, PROOFREAD, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })

const 校对 = Schema.Struct({ text: Schema.String, corrected: Schema.Boolean })
const 错误 = Schema.Struct({ error: Schema.String })

const json = <A>(schema: Schema.Codec<A>, response: Response) =>
  Effect.gen(function* () {
    expect(response.headers.get("content-type") ?? "").toContain("application/json")
    return Schema.decodeUnknownSync(schema)(JSON.parse(yield* Effect.promise(() => response.text())))
  })

const 原句 = "现代工作的特点是肌肤持续不断的上下文切换。"

describe("语音校对出口", () => {
  it.live("无凭证 ⇒ 401", () =>
    Effect.gen(function* () {
      expect((yield* post(null, { text: 原句, providerID: "p", modelID: "m" })).status).toBe(401)
    }),
  )

  it.live("请求体不是对象 / 缺 text / 缺模型 ⇒ 400", () =>
    Effect.gen(function* () {
      expect((yield* post(ME, [])).status).toBe(400)
      expect((yield* post(ME, { providerID: "p", modelID: "m" })).status).toBe(400)
      expect((yield* post(ME, { text: 1, providerID: "p", modelID: "m" })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, modelID: "m" })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "", modelID: "m" })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "p" })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "p", modelID: "m", contextBefore: 1 })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "p", modelID: "m", contextAfter: [] })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "p", modelID: "m", glossary: ["欧文分校", 1] })).status).toBe(400)
      expect((yield* post(ME, { text: 原句, providerID: "p", modelID: "m", glossary: "欧文分校" })).status).toBe(400)

      const 响应 = yield* post(ME, { text: 1, providerID: "p", modelID: "m" })
      expect((yield* json(错误, 响应)).error).toContain("text")
    }),
  )

  it.live("模型不可用 ⇒ 200 + 原文（fail-open，不打断口述）", () =>
    Effect.gen(function* () {
      const 响应 = yield* post(ME, { text: 原句, providerID: "no-such-provider", modelID: "no-such-model" })
      expect(响应.status).toBe(200)
      expect(yield* json(校对, 响应)).toEqual({ text: 原句, corrected: false })
    }),
  )

  it.live("分段校对的合法 contextBefore / contextAfter ⇒ 200 + 原文（模型不可用时 fail-open）", () =>
    Effect.gen(function* () {
      const 响应 = yield* post(ME, {
        text: 原句,
        contextBefore: "前文供理解",
        contextAfter: "后文供理解",
        glossary: ["欧文分校"],
        providerID: "no-such-provider",
        modelID: "no-such-model",
      })
      expect(响应.status).toBe(200)
      expect(yield* json(校对, 响应)).toEqual({ text: 原句, corrected: false })
    }),
  )

  it.live("空文本 / 超长文本 ⇒ 200 + 原文，不碰模型", () =>
    Effect.gen(function* () {
      for (const text of ["   ", "字".repeat(1501)]) {
        const 响应 = yield* post(ME, { text, providerID: "no-such-provider", modelID: "no-such-model" })
        expect(响应.status).toBe(200)
        expect(yield* json(校对, 响应)).toEqual({ text, corrected: false })
      }
    }),
  )
})

// ---------------------------------------------------------------------------
// 032 T013 · 生产正线接线：OpenhivePg/Database/InstanceStore 层存在时的真实读取
// ---------------------------------------------------------------------------

function 成功模型服务(): Provider.Interface {
  const 未用 = () => Effect.die(new Error("假 Provider：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    list: 未用,
    getProvider: 未用,
    getModel: () => Effect.succeed({}),
    getLanguage: () => Effect.succeed({}),
    closest: 未用,
    getSmallModel: 未用,
    defaultModel: 未用,
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的方法；其余是 die 桩。
  return 服务 as unknown as Provider.Interface
}

function 项目实例库(项目ID: string, 目录记录: string[]): InstanceStore.Interface {
  const 未用 = () => Effect.die(new Error("假 InstanceStore：这个方法的调用不在本用例覆盖范围"))
  const 服务 = {
    load: 未用,
    reload: 未用,
    dispose: 未用,
    disposeDirectory: 未用,
    disposeAll: 未用,
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      目录记录.push(input.directory)
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只补 resolver 会读的 project.id。
      const ctx = {
        directory: input.directory,
        worktree: input.directory,
        project: { id: 项目ID },
      } as unknown as InstanceContext
      return effect.pipe(Effect.provideService(InstanceRef, ctx))
    },
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只实现本用例用到的 provide。
  return 服务 as unknown as InstanceStore.Interface
}

const 假身份层 = HttpRouter.middleware<{ requires: never; handles: never }>()(
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 本出口只读 `User` 的 id。
  Effect.succeed((effect) => Effect.provideService(effect, User.Service, { id: ME.id } as User.Info)),
).layer

/** 成员角色命中 PG 行后不应再访问每用户库；真被访问就炸成 fail-open 空词表，断言立刻变红。 */
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 只用于断言「不会被访问」。
const 不可访问的每用户库 = {
  get db(): never {
    throw new Error("词表正线：成员角色命中 PG 时不应访问每用户库")
  },
} as unknown as Database.Interface

function 提示词表(提示词: string): string[] {
  const 行 = 提示词.split("\n")
  const 位置 = 行.findIndex((项) => 项.startsWith("【专名词表"))
  if (位置 === -1) return []
  const 词行 = 行[位置 + 1] ?? ""
  return 词行 === "" ? [] : 词行.split("、")
}

function 捕获日志() {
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
  return {
    日志,
    恢复: () => {
      console.log = 原.log
      console.warn = 原.warn
      console.error = 原.error
      console.info = 原.info
      console.debug = 原.debug
    },
  }
}

function 生产正线路由(选项: {
  readonly 生成: 文本生成器
  readonly 数据库: () => ReturnType<OpenhivePg.Interface["pg"]>
  readonly 项目ID: string
}) {
  const 路由 = OpenhiveVoiceProofread.建路由({ 生成: 选项.生成 })
  const 层 = Layer.mergeAll(
    Layer.succeed(Provider.Service, 成功模型服务()),
    Layer.succeed(InstanceStore.Service, 项目实例库(选项.项目ID, [])),
    Layer.succeed(OpenhivePg.Service, { pg: 选项.数据库 }),
    Layer.succeed(Database.Service, 不可访问的每用户库),
    假身份层,
  )
  return HttpRouter.toWebHandler(路由.pipe(Layer.provide(层)), { disableLogger: true }).handler
}

describe("[FR-017][FR-019] 032 T013 校对路由正线读取数据库词表", () => {
  it.live("[032] OpenhivePg + Database + InstanceStore 层齐备且不注入读取器 ⇒ 真实读取词表进入提示词", () =>
    Effect.gen(function* () {
      const DB = pg?.db
      if (DB === undefined) throw new Error("PGlite 夹具尚未启动")

      const 项目ID = "t013-proj-positive"
      const 项目词 = "正线项目词"
      const 全局词 = "正线全局词"

      yield* Effect.promise(() =>
        Promise.resolve(
          DB.execute(sql`
            insert into auth.project_member (project_id, user_id, role, time_created)
            values (${项目ID}, ${ME.id}, 'member', 0)
          `),
        ),
      )
      yield* Effect.promise(() =>
        Promise.resolve(
          DB.execute(sql`
            insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
            values
              ('t013-gl-positive-project', 'project', ${项目ID}, ${项目词}, null, 1, 1),
              ('t013-gl-positive-global', 'global', null, ${全局词}, null, 1, 1)
          `),
        ),
      )

      const 目录记录: string[] = []
      const 提示词: string[] = []
      const 生成: 文本生成器 = async (请求) => {
        提示词.push(请求.prompt)
        return { text: '{"edits":[]}' }
      }

      // **不注入 `读取词表`**：走生产 `捕获词表读取器` -> `建词表读取依赖` 正线。
      const 路由 = OpenhiveVoiceProofread.建路由({ 生成 })
      const 层 = Layer.mergeAll(
        Layer.succeed(Provider.Service, 成功模型服务()),
        Layer.succeed(InstanceStore.Service, 项目实例库(项目ID, 目录记录)),
        Layer.succeed(OpenhivePg.Service, { pg: () => DB }),
        Layer.succeed(Database.Service, 不可访问的每用户库),
        假身份层,
      )
      const handler = HttpRouter.toWebHandler(路由.pipe(Layer.provide(层)), { disableLogger: true }).handler

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          handler(
            new Request(new URL(PROOFREAD, "http://localhost"), {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-opencode-directory": encodeURIComponent("/沙箱/属主/项目"),
              },
              body: JSON.stringify({ text: 原句, providerID: "deepseek", modelID: "deepseek-flash" }),
            }),
            Context.empty(),
          ),
        ),
      )
      const 文本 = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(200)
      expect(JSON.parse(文本)).toEqual({ text: 原句, corrected: false })
      expect(提示词).toHaveLength(1)
      const 表 = 提示词表(提示词[0])
      expect(表).toContain(项目词)
      expect(表).toContain(全局词)
      expect(表.indexOf(项目词)).toBeLessThan(表.indexOf(全局词))
      expect(目录记录.length).toBeGreaterThanOrEqual(1)
      expect(目录记录.every((项) => 项 === "/沙箱/属主/项目")).toBe(true)
    }),
  )

  it.live("[032][FR-019][FR-021] DB 故障 fail-open：正线读取异常仍 200 原文，旧请求/环境词表照常生效", () =>
    Effect.gen(function* () {
      const 提示词: string[] = []
      const 生成: 文本生成器 = async (请求) => {
        提示词.push(请求.prompt)
        return { text: '{"edits":[]}' }
      }
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 最小替身模拟 DB 故障，只用于触发 execute。
      const 故障句柄 = {
        execute: async () => {
          throw new Error("模拟 DB 故障，含词条：故障敏感词")
        },
      } as unknown as ReturnType<OpenhivePg.Interface["pg"]>
      const handler = 生产正线路由({
        生成,
        数据库: () => 故障句柄,
        项目ID: "t015-proj-db-fail",
      })

      const 原env = process.env.OPENHIVE_VOICE_GLOSSARY
      process.env.OPENHIVE_VOICE_GLOSSARY = "环境故障词"
      try {
        const response = yield* Effect.promise(() =>
          Promise.resolve(
            handler(
              new Request(new URL(PROOFREAD, "http://localhost"), {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-opencode-directory": encodeURIComponent("/沙箱/属主/项目"),
                },
                body: JSON.stringify({
                  text: 原句,
                  providerID: "deepseek",
                  modelID: "deepseek-flash",
                  glossary: ["请求故障词"],
                }),
              }),
              Context.empty(),
            ),
          ),
        )
        const 文本 = yield* Effect.promise(() => response.text())
        expect(response.status).toBe(200)
        expect(JSON.parse(文本)).toEqual({ text: 原句, corrected: false })
      } finally {
        if (原env === undefined) delete process.env.OPENHIVE_VOICE_GLOSSARY
        else process.env.OPENHIVE_VOICE_GLOSSARY = 原env
      }

      expect(提示词).toHaveLength(1)
      expect(提示词表(提示词[0])).toEqual(["请求故障词", "环境故障词"])
    }),
  )

  it.live("[032][FR-007][FR-021] 旧请求 glossary/环境词表只读兼容且不写库，词条原文不进日志", () =>
    Effect.gen(function* () {
      const DB = pg?.db
      if (DB === undefined) throw new Error("PGlite 夹具尚未启动")

      const 项目ID = "t015-proj-readonly"
      yield* Effect.promise(() =>
        Promise.resolve(
          DB.execute(sql`
            insert into auth.project_member (project_id, user_id, role, time_created)
            values (${项目ID}, ${ME.id}, 'member', 0)
          `),
        ),
      )
      const 计数 = () =>
        Effect.promise(async () => {
          const 行 = rowsOf(await DB.execute(sql`select count(*)::int as n from auth.voice_glossary`))
          return Number(行[0]?.n ?? 0)
        })
      const 前 = yield* 计数()

      const 提示词: string[] = []
      const 生成: 文本生成器 = async (请求) => {
        提示词.push(请求.prompt)
        return { text: '{"edits":[]}' }
      }
      const handler = 生产正线路由({ 生成, 数据库: () => DB, 项目ID })

      const 日志探针 = 捕获日志()
      const 原env = process.env.OPENHIVE_VOICE_GLOSSARY
      process.env.OPENHIVE_VOICE_GLOSSARY = "环境只读词"
      try {
        const response = yield* Effect.promise(() =>
          Promise.resolve(
            handler(
              new Request(new URL(PROOFREAD, "http://localhost"), {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-opencode-directory": encodeURIComponent("/沙箱/属主/项目"),
                },
                body: JSON.stringify({
                  text: 原句,
                  providerID: "deepseek",
                  modelID: "deepseek-flash",
                  glossary: ["请求只读词"],
                }),
              }),
              Context.empty(),
            ),
          ),
        )
        const 文本 = yield* Effect.promise(() => response.text())
        expect(response.status).toBe(200)
        expect(JSON.parse(文本)).toEqual({ text: 原句, corrected: false })
      } finally {
        日志探针.恢复()
        if (原env === undefined) delete process.env.OPENHIVE_VOICE_GLOSSARY
        else process.env.OPENHIVE_VOICE_GLOSSARY = 原env
      }

      expect(提示词).toHaveLength(1)
      const 表 = 提示词表(提示词[0])
      expect(表).toContain("请求只读词")
      expect(表).toContain("环境只读词")
      expect(yield* 计数()).toBe(前)
      const 项目行 = rowsOf(
        yield* Effect.promise(() =>
          DB.execute(
            sql`select count(*)::int as n from auth.voice_glossary where scope = 'project' and project_id = ${项目ID}`,
          ),
        ),
      )
      expect(Number(项目行[0]?.n ?? 0)).toBe(0)
      const 敏感词 = [...new Set([...表, "请求只读词", "环境只读词"])]
      expect(日志探针.日志.filter((行) => 敏感词.some((词) => 行.includes(词)))).toEqual([])
    }),
  )
})
