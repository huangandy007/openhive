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
import { testProviderConfig } from "../lib/test-provider"

/**
 * 032-voice-glossary · 生产正线端到端（FR-017 / FR-018）：
 * 真实 `HttpApiApp.routes`（含 `server.ts` 里 `Layer.provide(OpenhivePg.layer)` 的接线）
 * ＋ 真 PGlite ＋ 真 `POST /openhive/project` 建项目/目录 ＋ 真 `InstanceStore`/`Project.resolve`
 * ＋ 真 PUT 词表 → 紧跟 `/proofread`、`/paragraph`、`/record` 读到数据库词表并进入模型提示词。
 *
 * 模型不走真 LLM：起一个本地 OpenAI 兼容 HTTP 桩（只记录请求体并回一个合法响应），
 * 通过 `OPENCODE_CONFIG_CONTENT` 注册 `test/test-model` 指向它。这样断言的是**请求真的
 * 发到了模型端且提示词里有刚保存的词条**——如果 `server.ts` 漏了 `OpenhivePg.layer` 接线，
 * 词表会静默退回空表，这里立刻红。
 */

const it = testEffect(Layer.empty)

const SECRET = "c1d2e3f4g5h6i7j8k9l0m1n2o3p4q5r6"

const 属主: TokenSubject = {
  id: "u-gl-e2e-owner",
  policeNo: "990001",
  name: "词表端到端属主",
  isAdmin: false,
}

const 项目词 = "端到端项目词"
const 全局词 = "端到端全局词"

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-voice-glossary-e2e-ws-"))
const 数据根 = mkdtempSync(join(tmpdir(), "openhive-voice-glossary-e2e-data-"))
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreData = restorePoint({ OPENHIVE_DATA_ROOT: 数据根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })
const 原配置内容 = process.env.OPENCODE_CONFIG_CONTENT
const 原环境词表 = process.env.OPENHIVE_VOICE_GLOSSARY

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined
let 模型桩: ReturnType<typeof Bun.serve> | undefined
const 模型请求: string[] = []

afterAll(() => {
  restoreWs()
  restoreData()
  restoreDefaultPassword()
  restorePoolMax()
  restoreWorker()
  if (原配置内容 === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
  else process.env.OPENCODE_CONFIG_CONTENT = 原配置内容
  if (原环境词表 === undefined) delete process.env.OPENHIVE_VOICE_GLOSSARY
  else process.env.OPENHIVE_VOICE_GLOSSARY = 原环境词表
})

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${属主.id}, ${属主.policeNo}, ${属主.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await pg.db.execute(sql`
    insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
    values ('gl-e2e-global', 'global', null, ${全局词}, null, 1, 1)
  `)

  模型桩 = Bun.serve({
    port: 0,
    async fetch(request) {
      const 文本 = await request.text()
      模型请求.push(文本)
      let model = "test-model"
      try {
        const 体 = JSON.parse(文本) as { model?: unknown }
        if (typeof 体.model === "string") model = 体.model
      } catch {
        // 桩只记录与回包，请求体解不开不构成失败。
      }
      return Response.json({
        id: "chatcmpl-e2e",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"edits":[]}' },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    },
  })
  const 桩地址 = `http://127.0.0.1:${模型桩.port}`
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(testProviderConfig(桩地址))
  delete process.env.OPENHIVE_VOICE_GLOSSARY
})

afterAll(async () => {
  await 模型桩?.stop()
  await pg?.stop()
  for (const 根 of [沙箱根, 数据根]) {
    try {
      rmSync(根, { recursive: true, force: true })
    } catch {
      // Windows 上每用户 SQLite 句柄可能仍被持有；清理临时目录失败不该变成测试失败。
    }
  }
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

const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

function 发(url: string, init: RequestInit = {}, 项目Cookie?: string) {
  return Effect.gen(function* () {
    const headers = new Headers(init.headers)
    const cookies = [`${UserIdentity.COOKIE_NAME}=${yield* token(属主)}`]
    if (项目Cookie !== undefined) cookies.push(`openhive_project=${项目Cookie}`)
    headers.set("Cookie", cookies.join("; "))
    return yield* openApp(url, { ...init, headers })
  })
}

const 读回 = <T>(响应: Response) => Effect.promise(() => 响应.json() as Promise<T>)

describe("[FR-017][FR-018] 032 生产正线：真实应用 PUT 词表 → 语音接口真实读取", () => {
  it.live(
    "真实 HttpApiApp：建项目 → PUT 项目词表 → /proofread、/paragraph、/record 的模型提示词都带项目词＋全局词；清空后不再出现",
    () =>
      Effect.gen(function* () {
        // ① 走真实项目创建出口：建目录 + git init + 写 .git/opencode 缓存 + PG owner 行。
        const 建响应 = yield* 发("/openhive/project", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "词表端到端项目", type: "private" }),
        })
        expect(建响应.status).toBe(200)
        const 项目 = yield* 读回<{ id: string }>(建响应)
        expect(typeof 项目.id).toBe("string")
        expect(项目.id.length > 0).toBe(true)

        // ② 真实 PUT 词表（管理出口写业务 PG）。
        const 保存响应 = yield* 发("/openhive/voice/glossary/project", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: 项目.id, terms: [项目词] }),
        })
        expect(保存响应.status).toBe(200)

        // 与浏览器生产形态一致：语音客户端不带项目头，靠 `openhive_project` cookie 让
        // project-location 中间件把目录锚到项目目录。
        const 模型调用 = (路径: string, 体: unknown) =>
          Effect.gen(function* () {
            const 前 = 模型请求.length
            const 响应 = yield* 发(
              路径,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(体),
              },
              项目.id,
            )
            expect(响应.status).toBe(200)
            expect(模型请求.length).toBe(前 + 1)
            return 模型请求[模型请求.length - 1] ?? ""
          })

        // ③ 三个语音出口都应通过 server.ts 的 OpenhivePg.layer 正线读到刚保存的项目词 + 全局词。
        const 校对请求 = yield* 模型调用("/openhive/voice/proofread", {
          text: "我们更进1步查看材料。",
          providerID: "test",
          modelID: "test-model",
        })
        expect(校对请求).toContain(项目词)
        expect(校对请求).toContain(全局词)

        const 段落请求 = yield* 模型调用("/openhive/voice/paragraph", {
          text: "第一句。第二句。",
          providerID: "test",
          modelID: "test-model",
        })
        expect(段落请求).toContain(项目词)
        expect(段落请求).toContain(全局词)

        const 整理请求 = yield* 模型调用("/openhive/voice/record", {
          mode: "interrogation",
          speakers: [
            { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
            { id: "s2", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
          ],
          turns: [
            { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
            { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "我叫张三。" },
          ],
          providerID: "test",
          modelID: "test-model",
        })
        expect(整理请求).toContain(项目词)
        expect(整理请求).toContain(全局词)

        // ④ 清空项目词表后立即生效（证明是每次请求读库，不是缓存/预种）。
        const 清空响应 = yield* 发("/openhive/voice/glossary/project", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: 项目.id, terms: [] }),
        })
        expect(清空响应.status).toBe(200)
        const 清空后请求 = yield* 模型调用("/openhive/voice/proofread", {
          text: "我们更进1步查看材料。",
          providerID: "test",
          modelID: "test-model",
        })
        expect(清空后请求).not.toContain(项目词)
        expect(清空后请求).toContain(全局词)
      }),
    60000,
  )
  it.live(
    "真实路由：校对/段落/整理请求正文命中词表词条时累加 match_count 与 last_matched_at",
    () =>
      Effect.gen(function* () {
        const 建响应 = yield* 发("/openhive/project", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "词表命中统计项目", type: "private" }),
        })
        expect(建响应.status).toBe(200)
        const 项目 = yield* 读回<{ id: string }>(建响应)

        const 保存响应 = yield* 发("/openhive/voice/glossary/project", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: 项目.id, terms: [项目词] }),
        })
        expect(保存响应.status).toBe(200)

        const 读数 = async () => {
          const 行 = await pg!.db.execute(sql`
            select term, match_count, last_matched_at
            from auth.voice_glossary
            where (scope = 'project' and project_id = ${项目.id}) or (scope = 'global' and term = ${全局词})
            order by term
          `)
          const map = new Map<string, { count: number; last: number | null }>()
          for (const row of rowsOf(行)) {
            map.set(String(row.term), {
              count: Number(row.match_count),
              last: row.last_matched_at === null ? null : Number(row.last_matched_at),
            })
          }
          return map
        }

        const 初始 = yield* Effect.promise(读数)
        expect(初始.get(项目词)?.count ?? 0).toBe(0)

        const 发语音 = (路径: string, 体: unknown) =>
          Effect.gen(function* () {
            const 前 = 模型请求.length
            const 响应 = yield* 发(
              路径,
              { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(体) },
              项目.id,
            )
            expect(响应.status).toBe(200)
            expect(模型请求.length).toBe(前 + 1)
          })

        yield* 发语音("/openhive/voice/proofread", {
          text: `我们核实了${项目词}与${全局词}。`,
          providerID: "test",
          modelID: "test-model",
        })
        yield* 发语音("/openhive/voice/paragraph", {
          text: `${项目词}和${全局词}。第二句。`,
          providerID: "test",
          modelID: "test-model",
        })
        yield* 发语音("/openhive/voice/record", {
          mode: "interrogation",
          speakers: [
            { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
            { id: "s2", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
          ],
          turns: [
            { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: `你认识${项目词}吗？` },
            { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: `认识${全局词}。` },
          ],
          providerID: "test",
          modelID: "test-model",
        })

        const 终态 = yield* Effect.promise(读数)
        const 项目终 = 终态.get(项目词)
        const 全局终 = 终态.get(全局词)
        expect((项目终?.count ?? 0) - (初始.get(项目词)?.count ?? 0)).toBe(3)
        expect(项目终?.last ?? 0).toBeGreaterThan(0)
        expect((全局终?.count ?? 0) - (初始.get(全局词)?.count ?? 0)).toBe(3)
        expect(全局终?.last ?? 0).toBeGreaterThan(0)
      }),
    60000,
  )

})
