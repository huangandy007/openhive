import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { sql } from "drizzle-orm"
import { Global } from "@opencode-ai/core/global"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { type FakeS3, startFakeS3 } from "@opencode-ai/core/test-support/fake-s3"
import { Minio } from "@opencode-ai/core/minio"
import { sharedJobs } from "../../src/server/openhive/backup-jobs"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { testEffect } from "../lib/effect"

/**
 * 2026-10-16 · **项目删除出口**（`POST /openhive/project/delete`）。
 *
 * ## 这条钉的是「删干净了」与「留底是真留底」两件事，它们**方向相反**
 *
 * - **删干净**（判据 3/7）：项目从清单消失、盘上目录没了、共享 bare 仓库没了、
 *   MinIO 备份清空、PG 三表那些行没了。
 * - **留底**（判据 4）：**会话行仍在**、而且**读得出来**——这是「删除 ≠ 清空一切」的全部内容。
 *
 * ⚠️ **两个方向必须同时钉**：只钉前者，一个「把每用户库一并清空」的实现会全绿（而它删掉了
 * 民警的聊天记录）；只钉后者，「什么都没删」也会冒充成绿。
 *
 * ## 观测面
 *
 * - MinIO：**假 S3 到达的请求**（`fakeS3.requests` / `s3.keys()`，不经 `Minio.Interface.get`）；
 * - PG 三表：`pg.db` 上的**裸 SQL**（不经 `membershipsOf` / `archiveStatesOf` / `projectMetaOf`）；
 * - 盘上：`existsSync`；
 * - 会话「读得出来」：**公开出口** `GET /session/:sessionID/message`——它是 spec §4.3 那条实测
 *   结论（目录删了照样读得出来）的**判据化**。
 *
 * ## 与 `openhive-project-archive.test.ts` 同源（`LEARNINGS #004-12`）
 *
 * 真应用 ＋ 真 PG ＋ 每用户 SQLite ＋ **假 S3** ＋ 身份注入，整套约法照抄、只换判据点。
 * ⚠️ **本文件只建一个 app**——一个文件建第二个 app 会让路由在首查炸 500
 * （`openhive-project-archive.test.ts` 文件头逐字记着那条实测边界）。
 *
 * ## 用例编排（2026-10-16 裁定 15 拆分）
 *
 * brief 原稿把「有 MinIO 备份可清」与「未归档」混在同一条用例里（先归档再删），于是「已归档也能删」
 * 那条性质**没有独立观测面**；又写 `type: "private"` 却断 `existsSync(bareOf(...))`（私有项目**没有**
 * bare 仓库）⇒ **假红**。故拆成：
 * - **A**：**未归档**的共享项目——沙箱目录 + bare 仓库 + 会话留底（不含 MinIO）。
 * - **B**：**已归档**的项目——MinIO 备份清空 + 沙箱/bare 不在 + PG 三表清零。
 */
const it = testEffect(Layer.empty)

/** ≥32 字符，过 002 的密钥地板（`packages/auth/src/token.ts` 的 `jwtSecret`）。 */
const SECRET = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"

const ALICE: TokenSubject = { id: "550e8400-e29b-41d4-a716-446655440000", policeNo: "020601", name: "张三", isAdmin: false }
/** 有身份、不是任何项目的成员——「非创建人 ⇒ 403」那条要用他。 */
const BOB: TokenSubject = { id: "660e8400-e29b-41d4-a716-446655440001", policeNo: "020602", name: "李四", isAdmin: false }

/** 出口路径（**客户端契约**，写**字面量**、**刻意不 import** 生产常量——`LEARNINGS #003-05`）。 */
const PROJECT_PATH = "/openhive/project"
const DELETE_PATH = "/openhive/project/delete"

const SANDBOX = mkdtempSync(path.join(tmpdir(), "openhive-delete-"))
const DATA_ROOT = path.join(SANDBOX, "data")
const WORKSPACE_ROOT = path.join(SANDBOX, "workspaces")
const SHARED_ROOT = path.join(SANDBOX, "shared")

/**
 * ⚠️ `OPENHIVE_DATA_ROOT` 只能走 `process.env`（`DatabaseRouter.layer` 读的是 `dataRoot(process.env)`，
 * 不是 Effect 的 `Config` 服务）——塞 `ConfigProvider` 会被**无声忽略**（同族测试的同款注释）。
 */
const previousDataRoot = process.env.OPENHIVE_DATA_ROOT
process.env.OPENHIVE_DATA_ROOT = DATA_ROOT

/** 建真应用（`HttpApiApp.routes`）的测试必须像一次真部署那样把口令配上（T020 起）。 */
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })

/**
 * 假 S3 与 `openApp` 的构造**次序是要求不是巧合**：配置服务在**层构造期**取值 ⇒
 * `OPEN` 必须在 `HttpApiApp.routes.pipe(...)` 求值之前就有 endpoint。
 */
const s3: FakeS3 = startFakeS3()

/**
 * 测试在**全局数据目录**下造过的快照残留（Important-2 那条用例的观测面）。
 * 产品路径是 `join(Global.Path.data, "snapshot", projectId)`——那是**真全局目录**，
 * 不是本文件的沙箱 ⇒ 收尾必须逐个删，**绝不能**整目录 `rmSync(join(Global.Path.data, "snapshot"))`
 * （那会删掉别的项目 / 别的用例的快照）。
 */
const 造的全局残留: string[] = []

afterAll(restoreDefaultPassword)

afterAll(() => {
  s3.stop()
  for (const 残留 of 造的全局残留) {
    try {
      rmSync(残留, { recursive: true, force: true })
    } catch {} // 同上：句柄可能仍被持有
  }
  if (previousDataRoot === undefined) delete process.env.OPENHIVE_DATA_ROOT
  else process.env.OPENHIVE_DATA_ROOT = previousDataRoot
  try {
    rmSync(SANDBOX, { recursive: true, force: true })
  } catch {} // Windows 上 SQLite 句柄可能仍被持有，清理失败不该变成测试失败
})

/**
 * MinIO 那一组 env 名**逐字照抄** `openhive-project-archive.test.ts` 的 `MINIO` 常量
 * （`OPENHIVE_MINIO_ACCESS_KEY` / `OPENHIVE_MINIO_SECRET_KEY`，**没有** `_ID`/`_ACCESS_KEY` 后缀，
 * 也**没有** `USE_SSL`）。
 */
const OPEN: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
  OPENHIVE_WORKSPACE_ROOT: WORKSPACE_ROOT,
  OPENHIVE_SHARED_ROOT: SHARED_ROOT,
  OPENHIVE_MINIO_ENDPOINT: new URL(s3.endpoint).host,
  OPENHIVE_MINIO_BUCKET: s3.bucket,
  OPENHIVE_MINIO_ACCESS_KEY: "test-access-key",
  OPENHIVE_MINIO_SECRET_KEY: "test-secret-key",
  // ⚠️ 只影响本文件（`OPEN` 是 `ConfigProvider` 的一份快照）：删除流程等任务收敛的上限
  // 生产默认 30 秒；这里压到 120ms，否则「任务不响应取消 ⇒ 409」那条要跑 30 秒。
  OPENHIVE_BACKUP_QUIESCE_TIMEOUT_MS: "120",
}

const openApp = (() => {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(OPEN)))),
    { disableLogger: true },
  ).handler

  return (url: string, init?: RequestInit) =>
    Effect.promise(() =>
      Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)),
    )
})()

const cookie = (value: string) => ({ Cookie: `${UserIdentity.COOKIE_NAME}=${value}` })
const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const asWho = (subject: TokenSubject, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    for (const [key, value] of Object.entries(cookie(yield* token(subject)))) headers.set(key, value)
    return yield* openApp(url, { ...init, headers })
  })

const as = (url: string, init: RequestInit = {}) => asWho(ALICE, url, init)

/** 读 JSON 体。**先断内容类型**——「未挂载」在本应用里落进 SPA 兜底、回 200 ＋ `text/html`。 */
const json = <A>(schema: Schema.Codec<A>, response: Response) =>
  Effect.gen(function* () {
    expect(response.headers.get("content-type") ?? "").toContain("application/json")
    const body = yield* Effect.promise(() => response.text())
    return Schema.decodeUnknownSync(schema)(JSON.parse(body))
  })

/** 列表项的**线上形状**（逐字写字段名当契约钉死——`#003-05`）。 */
const Entry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  memberCount: Schema.optional(Schema.Number),
  lastAccessedAt: Schema.Number,
  archived: Schema.optional(Schema.Boolean),
})

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  // `project_member.user_id` 有外键 ⇒ 会被加进项目的身份必须先有 `auth.user` 行。
  for (const subject of [ALICE, BOB]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', 'x', 'x', 'x', 0, 'h', 0)
      on conflict (id) do nothing
    `)
  }
})

afterAll(async () => {
  await pg?.stop()
})

/** 某人的沙箱里、某个项目的目录（与内核拼法一致：`<workspaceRoot>/<userId>/<projectId>`）。 */
const projectDirOf = (userId: string, projectId: string) => path.join(WORKSPACE_ROOT, userId, projectId)
/** 共享 bare 仓库（共享项目才有）。 */
const bareOf = (projectId: string) => path.join(SHARED_ROOT, `${projectId}.git`)

/**
 * 发起者库里 `project_directory` 的行数（**直接读库文件**，不经 `ProjectDirectories`）。
 *
 * 这张表在路由测试里此前零命中：删除清的七处里 ⑦ 一直**没有观测面**。
 * 表由上游 `Project.fromDirectory` 在建项目时写（`project.ts:495`），所以「建完项目 ⇒ 有行」
 * 是前置条件，删除后应当归零。
 */
const 目录行数 = (projectId: string) => {
  const db = new Sqlite(path.join(DATA_ROOT, ALICE.id, "opencode.db"), { readonly: true })
  try {
    const row = db
      .query<{ n: number }, [string]>("select count(*) as n from project_directory where project_id = ?")
      .get(projectId)
    return row?.n ?? 0
  } finally {
    db.close()
  }
}

/** PG 三表里某个项目的行数（**裸 SQL**，不经任何读侧函数）。 */
const 三表行数 = (projectId: string) =>
  Effect.promise(async () => {
    const r = await pg?.db.execute(sql`
      select
        (select count(*) from auth.project_member  where project_id = ${projectId}) as 成员,
        (select count(*) from auth.project_archive where project_id = ${projectId}) as 归档,
        (select count(*) from auth.project_meta    where project_id = ${projectId}) as 名字
    `)
    const 行 = rowsOf(r)[0] ?? {}
    return { 成员: Number(行.成员 ?? 0), 归档: Number(行.归档 ?? 0), 名字: Number(行.名字 ?? 0) }
  })

/** PG `auth.voice_glossary` 里某项目的行数（裸 SQL）。 */
const 项目词表行数 = (projectId: string) =>
  Effect.promise(async () => {
    const r = await pg?.db.execute(sql`
      select count(*)::int as n
      from auth.voice_glossary
      where scope = 'project' and project_id = ${projectId}
    `)
    return Number(rowsOf(r)[0]?.n ?? 0)
  })

/** 建一个项目、回它的 id（共享项目 ⇒ 有 bare 仓库）。 */
const 建项目 = (name: string, type: "private" | "shared") =>
  Effect.gen(function* () {
    const created = yield* as(PROJECT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type }),
    })
    return yield* json(Entry, created)
  })

/**
 * 造一条会话 ＋ 一条用户消息（走**内核一等出口**，`noReply: true` ⇒ 不触模型、不需要 provider，
 * `LEARNINGS #006-35`）。回 `{ 会话ID, 文本 }`。
 *
 * ⚠️ `model` 字段**必须直接给**：不传时 `createUserMessage` 会走到 `provider.defaultModel()`，
 * 而本 harness 没有 provider 配置 ⇒ 500。给一个 `test/test-model` 只当**元数据落库**，
 * 不会真去调模型（`ag.model` 为空 ⇒ `same` 恒假 ⇒ 不走 `provider.getModel`）。
 */
const 造会话 = (projectId: string, 文本: string) =>
  Effect.gen(function* () {
    const 建 = yield* as("/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-openhive-project": projectId },
      body: JSON.stringify({}),
    })
    expect(建.status, "造会话这条前提必须真的成立").toBe(200)
    const 会话 = yield* json(Schema.Struct({ id: Schema.String }), 建)

    const 发 = yield* as(`/session/${会话.id}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: "build",
        model: { providerID: "test", modelID: "test-model" },
        noReply: true,
        parts: [{ type: "text", text: 文本 }],
      }),
    })
    expect(发.status, "造消息这条前提必须真的成立").toBe(200)
    return { 会话ID: 会话.id, 文本 }
  })

/** 删一个项目（发起人给 `subject`）。 */
const 删 = (subject: TokenSubject, projectId: string) =>
  asWho(subject, DELETE_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  })

describe("T-delete · 项目删除（spec §10 判据 3 / 4 / 7）", () => {
  /**
   * **A｜未归档的共享项目**：删干净了，而会话还读得出来（两条方向相反的判据同一条用例）。
   *
   * 为什么是共享：bare 仓库是**共享项目才有**的东西，「盘上 bare 没了」这条判据在私有项目上
   * 没有观测面（`existsSync(bareOf(...))` 恒 false ⇒ 空转）。brief 原稿写 `private` 是假红。
   */
  it.live(
    "A｜未归档的共享项目：清单没了、沙箱与 bare 没了、PG 三表清了，**而会话还读得出来**",
    () =>
      Effect.gen(function* () {
        const project = yield* 建项目("要删的共享项目", "shared")
        // 盘上放一个文件（`handleCreate` 已建好沙箱目录与 bare 仓库）。
        writeFileSync(path.join(projectDirOf(ALICE.id, project.id), "话单.csv"), "主叫,被叫\n138,139\n", "utf8")

        // 造一条会话 ＋ 一条消息（删除的「留底」那一半就靠它）。
        const { 会话ID, 文本 } = yield* 造会话(project.id, "删除后这条聊天记录应当还在")

        // ── 前置条件逐条**先证明成立**（`#002-02`：先证明机制活着，再钉被测那条）──
        expect(existsSync(projectDirOf(ALICE.id, project.id))).toBe(true)
        expect(existsSync(bareOf(project.id))).toBe(true)
        // ⑦ 的观测面也要先证明「本来有」——否则「删完是 0」在一个本来就 0 的现场也成立。
        expect(目录行数(project.id), "建项目之后 project_directory 应当有一行").toBeGreaterThan(0)
        // 删除前消息**真的读得出来**——否则「删除后读得出来」在一个本来就哑的现场也绿。
        const 读前 = yield* as(`/session/${会话ID}/message`)
        expect(读前.status).toBe(200)
        expect(yield* Effect.promise(() => 读前.text())).toContain(文本)

        // ── 被测动作 ──
        const response = yield* 删(ALICE, project.id)

        // ① 出口自述成功（与归档 / 找回 / 改名同款的「自述一个布尔」）。
        expect(response.status).toBe(200)
        expect(
          (yield* json(Schema.Struct({ projectId: Schema.String, deleted: Schema.Boolean }), response)).deleted,
        ).toBe(true)

        // ② 判据 3：从清单消失。
        const listed = yield* json(Schema.Array(Entry), yield* as(PROJECT_PATH))
        expect(listed.some((entry) => entry.id === project.id)).toBe(false)

        // ③ 判据 7：盘上目录与 bare 仓库都没了。
        expect(existsSync(projectDirOf(ALICE.id, project.id))).toBe(false)
        expect(existsSync(bareOf(project.id))).toBe(false)

        // ④ spec §6 ②：PG 三表都清空了（成员关系**全体**删掉，不只发起人）。
        expect(yield* 三表行数(project.id)).toEqual({ 成员: 0, 归档: 0, 名字: 0 })

        // ④b spec §6 ⑦：发起者库里的 `project_directory` 行也清掉了。
        //    前置（「建项目时真有这一行」）在上面前置块里已经证过——
        //    否则「删完是 0」在一个本来就 0 的现场也成立（`#005-47`）。
        expect(目录行数(project.id), "删除后 project_directory 应当清零").toBe(0)

        // ⑤ 判据 4（**留底**，与上面五条方向相反）：会话行仍在、且**读得出来**。
        //    这是 spec §4.3 那条实测结论（目录删掉后读会话照样通）的判据化。
        const 读后 = yield* as(`/session/${会话ID}/message`)
        expect(读后.status, "目录没了之后读会话照样通（spec §4.3）").toBe(200)
        expect(yield* Effect.promise(() => 读后.text())).toContain(文本)

        // ⑥ 代价（R5）：`GET /session` 带该项目头 ⇒ 200，但**不再列出**这条会话——
        //    删除后 `project_ext` 行没了 ⇒ 头那道门查不到 ⇒ 落沙箱根，会话（目录在被删的项目里）
        //    自然不在沙箱根的清单里。「删了」与「从未存在」在这里不可区分，属 R5 的**已知代价**。
        const 会话表 = yield* as("/session", { headers: { "x-openhive-project": project.id } })
        expect(会话表.status, "目录没了之后列会话应当照样通（spec §4.3）").toBe(200)
        const 会话们 = yield* json(Schema.Array(Schema.Struct({ id: Schema.String })), 会话表)
        expect(会话们.some((s) => s.id === 会话ID)).toBe(false)
      }),
    60_000,
  )

  /**
   * **B｜已归档的项目也能删**（spec §7 的第二个出口）。先归档造出 MinIO 备份，
   * 删除必须把它们逐键清掉——「已归档也能删」与「备份清空」两条都只有在这个组合里才有观测面。
   */
  it.live(
    "B｜已归档的项目也能删：MinIO 备份清空、PG 三表清零、沙箱与 bare 不在",
    () =>
      Effect.gen(function* () {
        const project = yield* 建项目("归档后删掉的项目", "shared")
        writeFileSync(path.join(projectDirOf(ALICE.id, project.id), "资料.txt"), "要归档的内容", "utf8")

        // 归档（把文件传上 MinIO）——「有备份可清」这条前提的来源。
        const 归档 = yield* as("/openhive/project/archive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: project.id }),
        })
        expect(归档.status, "归档应当成功——它是「有 MinIO 备份可清」这条前提的来源").toBe(200)
        const 备份键 = s3.keys().filter((key) => key.includes(project.id))
        expect(备份键.length, "归档之后应当真的落到 MinIO 上").toBeGreaterThan(0)

        // ── 被测动作 ──
        const response = yield* 删(ALICE, project.id)

        expect(response.status).toBe(200)
        expect(
          (yield* json(Schema.Struct({ projectId: Schema.String, deleted: Schema.Boolean }), response)).deleted,
        ).toBe(true)

        // 判据 spec §6 ⑤：MinIO 备份清空（逐键删，不是整个桶）。
        expect(s3.keys().filter((key) => key.includes(project.id))).toEqual([])
        // spec §6 ②：PG 三表清零。
        expect(yield* 三表行数(project.id)).toEqual({ 成员: 0, 归档: 0, 名字: 0 })
        // 判据 7：盘上目录与 bare 都没了（bare 归档**不碰**，只有删除碰 ⇒ 这条在 B 上有牙）。
        expect(existsSync(projectDirOf(ALICE.id, project.id))).toBe(false)
        expect(existsSync(bareOf(project.id))).toBe(false)
      }),
    60_000,
  )

  /**
   * **删除项目要清掉它的语音专有名词表行**（032）：`auth.voice_glossary` 没有外键指向项目
   * （项目本体在每用户 SQLite），漏删就是永久孤儿，且 projectId 一旦复用会把旧词表送给新项目。
   * 只删本项目的 project 行：其他项目与全局默认表一个字不动。
   */
  it.live("删除项目：清掉 auth.voice_glossary 的本项目行，其他项目与全局词条不受影响", () =>
    Effect.gen(function* () {
      const project = yield* 建项目("带语音词表的项目", "private")
      const 其他项目 = "p-delete-glossary-other"
      const 全局词 = "删除测试全局词"
      yield* Effect.promise(() =>
        pg!.db.execute(sql`
          insert into auth.voice_glossary (id, scope, project_id, term, created_by, time_created, time_updated)
          values
            ('gl-del-target', 'project', ${project.id}, '删除目标项目词', null, 1, 1),
            ('gl-del-other', 'project', ${其他项目}, '删除隔离项目词', null, 1, 1),
            ('gl-del-global', 'global', null, ${全局词}, null, 1, 1)
        `),
      )
      expect(yield* 项目词表行数(project.id), "前置：删除前本项目词表应有 1 行").toBe(1)
      expect(yield* 项目词表行数(其他项目), "前置：其他项目词表应有 1 行").toBe(1)

      const response = yield* 删(ALICE, project.id)
      expect(response.status).toBe(200)

      expect(yield* 项目词表行数(project.id), "删除后本项目的词表行应清零").toBe(0)
      expect(yield* 项目词表行数(其他项目), "其他项目的词表行不该被误删").toBe(1)
      const 全局剩余 = yield* Effect.promise(async () => {
        const r = await pg!.db.execute(sql`
          select count(*)::int as n from auth.voice_glossary where scope = 'global' and term = ${全局词}
        `)
        return Number(rowsOf(r)[0]?.n ?? 0)
      })
      expect(全局剩余, "全局默认表不该被项目删除误删").toBe(1)

      yield* Effect.promise(() =>
        pg!.db.execute(sql`
          delete from auth.voice_glossary
          where (scope = 'project' and project_id = ${其他项目}) or (scope = 'global' and term = ${全局词})
        `),
      )
    }),
    30_000,
  )

  /**
   * **判据 6：可重入**（spec §6 末段）——再点一次接着清、不报错。
   *
   * ⚠️ 这条**必须独立成一条用例**：混在 A 里，第二次调用发生在「第一次已经清干净」之后，
   * 而那时 A 的大多数断言已经跑过了 ⇒ 变异拆掉容错时它红不红**取决于排在哪儿**（`#005-46`）。
   *
   * ⚠️ 它同时钉着**授权门在空成员时的分支**：第一次删完 `project_member` 已空 ⇒ 第二次
   * 调用走「项目确实不在」那一支（`project_meta` / `project_archive` 皆无行 ⇒ 只收调用者
   * 本地两行账、回 `deleted:true`）。**不是**「跳过判定、空转放行」——若缺少那一支的存在性
   * 检查，知道 `projectId` 的任意登录用户都能触发全局目录删除（终审 Important-2）。
   * 若把早退改回旧写法，这条仍然绿、但 `成员行被清空 ⇒ 403` 那条会红（本轮变异记录）。
   */
  it.live("再删一次 ⇒ 仍然 200（可重入），不是 500", () =>
    Effect.gen(function* () {
      const project = yield* 建项目("删两次的项目", "private")

      const 第一次 = yield* 删(ALICE, project.id)
      expect(第一次.status).toBe(200)

      const 第二次 = yield* 删(ALICE, project.id)
      expect(第二次.status, "可重入：第二次应当照样 200").toBe(200)
      expect(
        (yield* json(Schema.Struct({ projectId: Schema.String, deleted: Schema.Boolean }), 第二次)).deleted,
      ).toBe(true)
    }),
    30_000,
  )

  /** **判据 5 的删除那半**：非创建人 ⇒ 403 ＋ 项目一个字没动。 */
  it.live("非创建人 ⇒ 403，且项目**原样都在**（清单里有、目录在、PG 三表没清）", () =>
    Effect.gen(function* () {
      const project = yield* 建项目("乙删不掉的", "shared")

      const response = yield* 删(BOB, project.id)

      expect(response.status).toBe(403)
      expect((yield* json(Schema.Struct({ error: Schema.String }), response)).error.length).toBeGreaterThan(0)
      // 零副作用：三个面各断一句（`#004-14`：被测属性 → 副作用 → 伴随信号）。
      const listed = yield* json(Schema.Array(Entry), yield* as(PROJECT_PATH))
      expect(listed.some((entry) => entry.id === project.id)).toBe(true)
      expect(existsSync(projectDirOf(ALICE.id, project.id))).toBe(true)
      expect(yield* 三表行数(project.id)).toEqual({ 成员: 1, 归档: 0, 名字: 1 })
    }),
    30_000,
  )

  /**
   * **成员行为空 ≠ 可以越权**（2026-10-17 终审 Important-2）。
   *
   * 旧的授权门写成 `members.length > 0 && !decide(...)`：成员为空时**跳过 owner 判定**、
   * 随后 `dropTrees` / `dropResidue` **无条件**删全局目录 ⇒ 任何已登录用户只要知道 projectId，
   * 在「成员行被外部清空」时就能删 `/shared/<id>.git` 与全局 `snapshot/<id>`。
   *
   * 裁定（fail-closed）：成员为空时**不做任何跨用户 / 全局副作用**——
   * - 项目**还在**（`project_meta` 或 `project_archive` 有行）⇒ 无从判定 owner ⇒ **403**；
   * - 项目**确实不在**（两张表都没有行）⇒ 视为已删过（可重入），**只收调用者自己那两行本地账**。
   *
   * 这条钉的是第一种：造出可观测的全局残留，外部清空成员行，**另一个已登录用户**来删。
   * 断言四个面：403、bare 仓库仍在、snapshot 残留仍在、`project_meta` 行仍在。
   *
   * ⚠️ 四个面**都在同一条用例**里、且 403 排在最前：变异（拆掉存在性检查）会把红停在
   * 状态码那一句，后面三句根本跑不到（`#005-46`）——报告里要据实写红在哪一句。
   */
  it.live("成员行被外部清空 ⇒ 非成员的删除请求回 403，全局 bare / snapshot 与 PG 行一个没动", () =>
    Effect.gen(function* () {
      const project = yield* 建项目("成员被清空的项目", "shared")

      // ── 可观测的全局残留：路径拼法与产品逐字一致（`dropTrees` / `dropResidue`）──
      const 快照残留 = path.join(Global.Path.data, "snapshot", project.id)
      造的全局残留.push(快照残留)
      mkdirSync(快照残留, { recursive: true })
      writeFileSync(path.join(快照残留, "残留.txt"), "不该被删", "utf8")
      writeFileSync(path.join(bareOf(project.id), "残留.txt"), "不该被删", "utf8")

      // ── 前置逐条**先证明成立**（`#002-02`）──
      expect(existsSync(快照残留)).toBe(true)
      expect(existsSync(bareOf(project.id))).toBe(true)
      expect(yield* 三表行数(project.id)).toEqual({ 成员: 1, 归档: 0, 名字: 1 })

      // ── 模拟「成员行被外部清空」：直连 PGlite，绕过产品（造状态，不是绕过被测动作）──
      yield* Effect.promise(() => pg!.db.execute(sql`delete from auth.project_member where project_id = ${project.id}`))
      expect((yield* 三表行数(project.id)).成员, "前置：成员行真的空了").toBe(0)

      // ── 被测动作：另一个人（有身份、不是成员）来删 ──
      const response = yield* 删(BOB, project.id)

      // ① 被测属性：fail-closed（没有成员就无从判定 owner）。
      expect(response.status).toBe(403)
      // ②③ 零全局副作用：两处磁盘残留都还在。
      expect(existsSync(bareOf(project.id)), "共享 bare 仓库不该被删").toBe(true)
      expect(existsSync(快照残留), "全局 snapshot 目录不该被删").toBe(true)
      // ④ 也没有顺手把项目从所有人清单里抹掉。
      expect(yield* 三表行数(project.id)).toEqual({ 成员: 0, 归档: 0, 名字: 1 })
    }),
    30_000,
  )

  /** **边角：无身份 ⇒ 401**（守卫已在，此前没有判据钉它）。 */
  it.live("无身份 ⇒ 401（删除出口）", () =>
    Effect.gen(function* () {
      const response = yield* openApp(DELETE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "any-project" }),
      })
      expect(response.status).toBe(401)
    }),
  )

  /**
   * **备份命名空间也要清**（spec §6 ⑤ 的第二支，2026-10-18）。
   *
   * 备份快照写在 `{userId}/_openhive-backups/{projectId}/`，与归档镜像 `{userId}/{projectId}/`
   * 是**两个独立前缀**。只清后者 ⇒ 项目删了、快照还在，且用户再也看不到它（永久孤儿）。
   *
   * ⚠️ 前置「种进去之后看得到」必须成立（`#005-47`）：否则「删完为空」在一个本来就空的现场也成立。
   */
  it.live(
    "删除项目：连 `_openhive-backups` 命名空间一起清掉",
    () =>
      Effect.gen(function* () {
        const project = yield* 建项目(`备份快照残留·${Date.now()}`, "private")

        // **前置**：往备份命名空间里种一个对象。直接走存储接口是**夹具**（构造输入），
        // 不是 oracle——断言读的仍是假 S3 收到的键。
        const 快照 = Minio.makeStore({
          endpoint: s3.endpoint,
          bucket: s3.bucket,
          credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
          scope: { userId: ALICE.id, projectId: project.id, namespace: "_openhive-backups" },
        })
        yield* Effect.promise(() => 快照.put({ path: "state.json", body: new TextEncoder().encode("{}") }))
        // 前置真的成立（`#005-47`：不作这一条，「删完为空」在一个本来就空的现场也成立）。
        expect(
          s3.keys().some((key) => key.includes("_openhive-backups") && key.includes(project.id)),
          "种进备份命名空间之后，假 S3 上应当看得到这个键",
        ).toBe(true)

        const response = yield* 删(ALICE, project.id)
        expect(response.status).toBe(200)

        // 被测：备份命名空间里的键一个不剩（与归档镜像前缀是两个独立前缀，删项目时两边都要清）。
        expect(s3.keys().filter((key) => key.includes("_openhive-backups") && key.includes(project.id))).toEqual([])
      }),
    60_000,
  )

  /** **spec §5.8 末条**：项目删除要先收敛该项目上的任务（等它收在 `cancelled`）。 */
  it.live("删除项目：备份任务还在跑 ⇒ 先请求取消并等它收敛，收敛后才删", () =>
    Effect.gen(function* () {
      const project = yield* 建项目(`备份收敛·等·${Date.now()}`, "private")

      // 造一个**真的**活动任务（同一个 `sharedJobs` 实例——`backup.ts` 与删除共用）。
      const { job } = sharedJobs.start({ kind: "backup", userId: ALICE.id, projectId: project.id, path: "" })
      // 模拟执行器响应取消：30ms 后自己收尾（quiesce 的默认轮询是 100ms ⇒ 第一次轮询就能看到终态）。
      setTimeout(() => sharedJobs.finish(job!.id, "cancelled"), 30)

      const response = yield* 删(ALICE, project.id)
      expect(response.status, "任务收敛之后删除应当成功").toBe(200)

      // 被测：删除**等到了**那个任务收敛，而且它收在 `cancelled`（不是被硬删后还在跑）。
      expect(sharedJobs.get(job!.id, ALICE.id)?.state).toBe("cancelled")
      // 删除真的发生了（否则「等到了」和「删掉了」没有同一条证据）。
      const 列 = yield* as(PROJECT_PATH)
      const 清单 = yield* json(Schema.Array(Entry), 列)
      expect(清单.some((行) => 行.id === project.id)).toBe(false)
    }),
    60_000,
  )

  /**
   * **spec §5.8 末条的另一半**：等不到就**报错且不删任何东西**——不强行删。
   *
   * ⚠️ 「零副作用」必须**看得见**（Task 12 fix round 1 · I-1）：旧写法只断「清单里还有」，
   * 而清单是 PG 行的投影——把 quiesce 块整体移到 `dropResidue` 之后，删盘与清桶**照样发生**，
   * 这条用例却 11 pass / 0 fail。现在逐面种出可被删的东西并**逐条先证明它本来在**：
   * 沙箱目录 ＋ 文件、共享 bare 仓库、`_openhive-backups` 命名空间里的对象。
   * 共享项目才有 bare（私有项目断它恒真空转，`#005-47`）。
   */
  it.live("删除项目：任务不响应取消 ⇒ 409，项目一个字节都不动", () =>
    Effect.gen(function* () {
      const project = yield* 建项目(`备份收敛·超时·${Date.now()}`, "shared")

      // ── 造出「删得掉的东西」：盘上一个文件 ＋ 备份命名空间一个对象 ──
      writeFileSync(path.join(projectDirOf(ALICE.id, project.id), "话单.csv"), "主叫,被叫\n138,139\n", "utf8")
      const 快照 = Minio.makeStore({
        endpoint: s3.endpoint,
        bucket: s3.bucket,
        credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
        scope: { userId: ALICE.id, projectId: project.id, namespace: "_openhive-backups" },
      })
      yield* Effect.promise(() => 快照.put({ path: "state.json", body: new TextEncoder().encode("{}") }))

      // ── 前置逐条**先证明成立**（`#002-02`：先证明机制活着，再钉被测那条）──
      expect(existsSync(projectDirOf(ALICE.id, project.id))).toBe(true)
      expect(existsSync(path.join(projectDirOf(ALICE.id, project.id), "话单.csv"))).toBe(true)
      expect(existsSync(bareOf(project.id))).toBe(true)
      expect(
        s3.keys().some((key) => key.includes("_openhive-backups") && key.includes(project.id)),
        "前置：备份命名空间里应当看得到那个键",
      ).toBe(true)

      // 这个任务永不 finish ⇒ quiesce 到上限（本文件把上限压到 120ms，见 `OPEN`）回 false。
      const { job } = sharedJobs.start({ kind: "backup", userId: ALICE.id, projectId: project.id, path: "" })
      try {
        const response = yield* 删(ALICE, project.id)
        expect(response.status).toBe(409)
        const 体 = yield* json(Schema.Struct({ code: Schema.String }), response)
        expect(体.code).toBe("job_running")

        // ⚠️ **不强行删**：409 之后逐面断言「一个字节都没动」。
        expect(existsSync(projectDirOf(ALICE.id, project.id)), "409 之后沙箱目录必须还在").toBe(true)
        expect(existsSync(path.join(projectDirOf(ALICE.id, project.id), "话单.csv")), "沙箱里的文件必须还在").toBe(
          true,
        )
        expect(existsSync(bareOf(project.id)), "共享 bare 仓库必须还在").toBe(true)
        expect(
          s3.keys().some((key) => key.includes("_openhive-backups") && key.includes(project.id)),
          "备份命名空间里的对象必须还在",
        ).toBe(true)
        // 项目仍在清单里（原有那条保留）。
        const 列 = yield* as(PROJECT_PATH)
        const 清单 = yield* json(Schema.Array(Entry), 列)
        expect(清单.some((行) => 行.id === project.id), "409 之后项目必须还在").toBe(true)
      } finally {
        // 释放单飞锁，否则同一（用户×项目）在别的用例里永远起不来。
        sharedJobs.finish(job!.id, "cancelled")
      }
    }),
    60_000,
  )

  /**
   * **删除期间拿的占位锁必须在每条出口释放**（Task 12 fix round 1 · I-2）。
   *
   * 409 是删除流程里**唯一**会在持有占位锁时返回的分支；这条证明 `Effect.ensuring` 真的跑了：
   * 409 收敛、旧任务收尾之后，同一（用户×项目）还能起**新**任务（`resumed === false`）。
   * ⚠️ 若只剩「项目仍在清单里」，删掉 `Effect.ensuring` 会全绿——那时占位锁永久不放，
   * 这个项目再也备份不了，而界面上什么异常都看不到。
   */
  it.live("删除项目：409 之后占位锁已释放，同一项目还能起新任务", () =>
    Effect.gen(function* () {
      const project = yield* 建项目(`删除锁释放·${Date.now()}`, "private")

      const { job } = sharedJobs.start({ kind: "backup", userId: ALICE.id, projectId: project.id, path: "" })
      try {
        expect((yield* 删(ALICE, project.id)).status).toBe(409)
      } finally {
        sharedJobs.finish(job!.id, "cancelled")
      }
      expect(sharedJobs.isHeld(ALICE.id, project.id), "409 之后占位锁必须已经释放").toBe(false)

      const 再起 = sharedJobs.start({ kind: "backup", userId: ALICE.id, projectId: project.id, path: "" })
      expect(再起.resumed, "占位锁释放后应当能起新任务").toBe(false)
      if (再起.job !== undefined) sharedJobs.finish(再起.job.id, "cancelled")
    }),
    60_000,
  )

  /**
   * **真应用冒烟**：备份出口经真实 `HttpApiApp.routes` 可达、且身份接线没漏。
   *
   * 钉的是「路由 ＋ 身份」——不是业务行为：没挂路由时该路径落进 SPA 兜底（`200 + text/html`），
   * 所以**光断状态码区分不出来**；同时钉 `content-type` 必须是 JSON。
   */
  it.live("真应用冒烟：备份状态出口已挂载、身份接线通了（不是 401 / 404）", () =>
    Effect.gen(function* () {
      const project = yield* 建项目(`备份冒烟·${Date.now()}`, "private")
      const response = yield* as(`/openhive/project/backup/status?projectId=${project.id}`)

      expect(response.headers.get("content-type") ?? "").toContain("application/json")
      expect(response.status).not.toBe(401)
      expect(response.status).not.toBe(404)
      expect([200, 400]).toContain(response.status)
    }),
  )

  /** **边角：畸形体 / 非法 projectId ⇒ 400**（守卫已在，此前没有判据钉它）。 */
  it.live("畸形体 / 缺字段 / 非法 projectId ⇒ 400（删除出口）", () =>
    Effect.gen(function* () {
      const 发 = (body: string) =>
        as(DELETE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body })

      // 畸形 JSON：`request.json` 失败 ⇒ 400（不是 500）。
      expect((yield* 发("{")).status).toBe(400)
      // 合法 JSON、缺字段。
      expect((yield* 发(JSON.stringify({}))).status).toBe(400)
      // 合法字段、非法路径段（与 `handleArchive` 同一条 `isSafePathSegment`）。
      for (const 非法 of ["../x", "a/b", "a\\b", ".", ".."]) {
        expect((yield* 发(JSON.stringify({ projectId: 非法 }))).status, `projectId ${JSON.stringify(非法)}`).toBe(400)
      }
    }),
  )
})
