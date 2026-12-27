import { afterAll, beforeAll, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint } from "@opencode-ai/auth/test-support"
import { startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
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
