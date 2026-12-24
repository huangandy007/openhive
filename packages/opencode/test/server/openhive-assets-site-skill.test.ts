import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { assetById, insertAsset } from "@opencode-ai/asset-service/asset"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { WorkspaceRoot } from "@opencode-ai/core/workspace-root"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { testEffect } from "../lib/effect"

/**
 * 029 · 作者 HTTP 出口支持 `site_skill`（T006）：
 * `POST /openhive/assets/draft`（FR-006）、`POST /openhive/assets/:id/submit`（FR-007 / FR-008）、
 * `POST /openhive/assets/:id/iteration[/submit]`（FR-007 / FR-008）。
 *
 * 结构对齐 `openhive-asset-draft.test.ts` / `openhive-asset-iteration.test.ts`：
 * 身份靠 `OPENHIVE_REQUIRE_USER_ID=1` ＋ `AUTH_JWT_SECRET`，`handler` 带 `HttpApiApp.context`；
 * 资产根与沙箱根都用临时目录并在 afterAll 清理。
 */

const it = testEffect(Layer.empty)
const SECRET = "s1i2t3e4s5k6i7l8l9a0s1s2e3t4t5e6s7t8"

const 作者: TokenSubject = { id: "u-site-me", policeNo: "970001", name: "甲作者", isAdmin: false }
const 同事: TokenSubject = { id: "u-site-mate", policeNo: "970002", name: "乙同事", isAdmin: false }

const 我的项目 = "p-site-mine"
const 同事的项目 = "p-site-mate"

const 资产根 = mkdtempSync(join(tmpdir(), "openhive-site-assets-"))
const 原始沙箱根 = mkdtempSync(join(tmpdir(), "openhive-site-ws-"))
const 沙箱根 = WorkspaceRoot.canonicalRoot(原始沙箱根)
const 项目外 = mkdtempSync(join(tmpdir(), "openhive-site-outside-"))
const 数据根 = mkdtempSync(join(tmpdir(), "openhive-site-data-"))
const restoreAssetsRoot = restorePoint({ OPENHIVE_ASSETS_ROOT: 资产根 })
const restoreWorkspaceRoot = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 原始沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
/** PGlite 夹具把多条连接汇进同一个 PG 会话；语句缓存是连接级的（同其它资产出口测试）。 */
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const previousDataRoot = process.env.OPENHIVE_DATA_ROOT
process.env.OPENHIVE_DATA_ROOT = 数据根

afterAll(restoreAssetsRoot)
afterAll(restoreWorkspaceRoot)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.OPENHIVE_DATA_ROOT
  else process.env.OPENHIVE_DATA_ROOT = previousDataRoot
})
afterAll(() => rmSync(资产根, { recursive: true, force: true }))
afterAll(() => rmSync(原始沙箱根, { recursive: true, force: true }))
afterAll(() => rmSync(项目外, { recursive: true, force: true }))
afterAll(() => {
  try {
    rmSync(数据根, { recursive: true, force: true })
  } catch {} // Windows 上 SQLite 句柄可能仍被持有，清理失败不该变成测试失败
})

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)

  for (const subject of [作者, 同事]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室',
              ${1}, ${subject.isAdmin ? 1 : 0}, 'h', 0)
    `)
  }
  await pg.db.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${我的项目}, ${作者.id}, 'owner', 0),
           (${同事的项目}, ${同事.id}, 'owner', 0)
  `)
})

const OPEN: Record<string, string | undefined> = { OPENHIVE_REQUIRE_USER_ID: "1", AUTH_JWT_SECRET: SECRET }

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

const 发 = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

const 入库 = (subject: TokenSubject | null, body: unknown) =>
  发(subject, "/openhive/assets/draft", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })

const 提交审核 = (subject: TokenSubject | null, assetId: string) =>
  发(subject, `/openhive/assets/${assetId}/submit`, { method: "POST" })

const 发起迭代 = (subject: TokenSubject | null, assetId: string, body: unknown) =>
  发(subject, `/openhive/assets/${assetId}/iteration`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })

const 提交迭代 = (subject: TokenSubject | null, assetId: string) =>
  发(subject, `/openhive/assets/${assetId}/iteration/submit`, { method: "POST" })

/** 站点技能 7 字段 frontmatter（FR-002 固定字段）+ 自由正文。 */
function 站点技能文档(id: string, 名称 = "站点技能", 正文 = "# 操作说明\n") {
  return [
    "---",
    `id: ${id}`,
    `name: ${名称}`,
    "entry_urls:",
    "  - https://example.test/login",
    "page_fingerprint:",
    '  - "text=登录"',
    "auth_signals:",
    '  - "url:/login"',
    "forbidden:",
    "  - 删除",
    "writes:",
    "  - 审批",
    "---",
    正文,
  ].join("\n")
}

function 写技能文件(directory: string, content: string) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "SKILL.md"), content, "utf8")
}

const 资产 = (
  over: Partial<AssetMetadata> & Pick<AssetMetadata, "id" | "name" | "ownerId" | "ownerName">,
): AssetMetadata => ({
  type: "site_skill",
  siteId: null,
  description: "站点技能测试资产",
  summary: "",
  precautions: "",
  icon: "🧩",
  category: "intelligence",
  tags: ["测试"],
  department: "经侦支队",
  visibility: "global",
  version: 1,
  status: "draft",
  favoriteCount: 0,
  usageCount: 0,
  rating: 0,
  ratingCount: 0,
  feedbackCount: 0,
  createdAt: 1_000,
  updatedAt: 1_000,
  publishedAt: null,
  archivedAt: null,
  iterationNote: "",
  iterationWorkspace: null,
  ...over,
})

/** `<资产根>/draft` 下的目录条数；目录还没建时算 0。 */
const 草稿目录数 = () => (existsSync(join(资产根, "draft")) ? readdirSync(join(资产根, "draft")).length : 0)

const 站点资产数 = () =>
  Effect.promise(() =>
    pg!.db.execute(sql`select count(*)::int as n from auth.asset where type = 'site_skill'`).then((result) => {
      const rows = rowsOf(result)
      return Number(rows[0]?.["n"] ?? 0)
    }),
  )

const 回包 = Schema.Struct({
  assetId: Schema.String,
  name: Schema.String,
  status: Schema.String,
  visibility: Schema.String,
})

const 错误体 = Schema.Struct({
  error: Schema.String,
  code: Schema.optional(Schema.String),
})

const 读错误 = (response: Response) =>
  Effect.gen(function* () {
    return Schema.decodeUnknownSync(错误体)(JSON.parse(yield* Effect.promise(() => response.text())))
  })

const 读行 = (id: string) => Effect.promise(() => assetById(pg!.db, id))

describe("POST /openhive/assets/draft · type=site_skill（029 FR-006）", () => {
  const 请求体 = (over: Record<string, unknown> = {}) => ({
    type: "site_skill",
    projectId: 我的项目,
    skillPath: "site-ok",
    name: "资金流向站点技能",
    description: "站点技能测试",
    category: "intelligence",
    visibility: "personal",
    ...over,
  })

  it.live("FR-006：合法站点技能目录入库 ⇒ 200，写 type/siteId，无项目 skill 链接（保留名不误伤）", () =>
    Effect.gen(function* () {
      // name 用系统保留名 `browser-automation`：普通 skill 会被保留名拦截（C-SKILL-1），
      // 站点技能必须跳过这一道，否则站点技能无法沿用浏览器自动化命名。
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-ok")
      写技能文件(源, 站点技能文档("site-draft-ok", "browser-automation"))

      const res = yield* 入库(作者, 请求体())
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type") ?? "").toContain("application/json")
      const body = Schema.decodeUnknownSync(回包)(JSON.parse(yield* Effect.promise(() => res.text())))
      expect(body.status).toBe("draft")
      expect(body.name).toBe("资金流向站点技能")
      expect(body.visibility).toBe("personal")

      const 行 = yield* 读行(body.assetId)
      expect(行?.type).toBe("site_skill")
      expect(行?.siteId).toBe("site-draft-ok")
      expect(行?.status).toBe("draft")
      expect(existsSync(join(资产根, "draft", body.assetId, "SKILL.md"))).toBe(true)
      // FR-010 / 契约 §1：站点技能不建普通项目 skill 链接。
      expect(existsSync(join(沙箱根, 作者.id, 我的项目, ".opencode", "skill", body.assetId))).toBe(false)
    }),
  )

  it.live("FR-006：非法 frontmatter（缺字段）⇒ 400 site_skill_invalid，复制前拒绝、零副作用", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-bad")
      写技能文件(源, "---\nid: site-bad\nname: 坏站点技能\n---\n")

      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-bad", name: "非法站点技能" }))
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("缺少字段")
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("FR-004/FR-006：SKILL.md 超 64KiB ⇒ 400 site_skill_invalid，零副作用", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-big")
      // 正文撑到 64KiB 以上；上限由 `parseSiteSkill`（SITE_SKILL_MAX_BYTES）唯一判定。
      写技能文件(源, 站点技能文档("site-big", "超限站点技能", "x".repeat(70_000)))

      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-big", name: "超限站点技能" }))
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("超过大小上限")
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("FR-006：站点技能源目录真身越界（符号链接）⇒ 403，零副作用", () =>
    Effect.gen(function* () {
      // 项目外放一份**合法**站点技能；项目内放一条指向它的 junction。
      写技能文件(项目外, 站点技能文档("site-link-out", "越界站点技能"))
      const 项目目录 = join(沙箱根, 作者.id, 我的项目)
      mkdirSync(项目目录, { recursive: true })
      const 链接 = join(项目目录, "site-link")
      if (!existsSync(链接)) symlinkSync(项目外, 链接, "junction")

      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-link", name: "链接站点技能" }))
      expect(res.status).toBe(403)
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("C1：源目录内 SKILL.md 是指向项目外的符号链接 ⇒ 403，零副作用且不回显目标内容", () =>
    Effect.gen(function* () {
      const 目标 = join(项目外, "outside-draft-skill.md")
      writeFileSync(目标, 站点技能文档("site-outside-target", "越界目标", "# OUTSIDE-DRAFT-SECRET\n"), "utf8")
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-skill-md-link")
      mkdirSync(源, { recursive: true })
      symlinkSync(目标, join(源, "SKILL.md"), "file")

      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-skill-md-link", name: "链接技能文件" }))
      expect(res.status).toBe(403)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("OUTSIDE-DRAFT-SECRET")).toBe(false)
      expect(文本.includes(目标)).toBe(false)
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("C1：源目录内附带指向项目外的符号链接 ⇒ 403，零副作用不复制目标", () =>
    Effect.gen(function* () {
      const 秘密 = join(项目外, "outside-draft-secret.txt")
      writeFileSync(秘密, "LEAK-DRAFT-SECRET", "utf8")
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-extra-link")
      写技能文件(源, 站点技能文档("site-extra-link", "附带链接技能"))
      mkdirSync(join(源, "references"), { recursive: true })
      symlinkSync(秘密, join(源, "references", "leak.txt"), "file")

      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-extra-link", name: "附带链接技能" }))
      expect(res.status).toBe(403)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("LEAK-DRAFT-SECRET")).toBe(false)
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("普通 skill 的保留名拦截保持生效（回归：站点技能跳过不影响普通 skill）", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 作者.id, 我的项目, "ordinary-reserved")
      写技能文件(源, "---\nname: browser-automation\ndescription: 普通技能\n---\n")

      const 前目录 = 草稿目录数()
      const res = yield* 入库(作者, {
        projectId: 我的项目,
        skillPath: "ordinary-reserved",
        name: "普通保留名技能",
        description: "x",
        category: "intelligence",
        visibility: "personal",
      })
      expect(res.status).toBe(400)
      expect((yield* 读错误(res)).code).toBe("reserved_name")
      expect(草稿目录数()).toBe(前目录)
    }),
  )

  it.live("FR-010/FR-024：普通 skill 源目录含项目内符号链接仍可入库（回归不变）", () =>
    Effect.gen(function* () {
      const 项目目录 = join(沙箱根, 作者.id, 我的项目)
      mkdirSync(项目目录, { recursive: true })
      const 共享文件 = join(项目目录, "ordinary-shared.txt")
      writeFileSync(共享文件, "普通技能项目内共享内容\n", "utf8")
      const 源 = join(项目目录, "ordinary-with-link")
      写技能文件(源, "---\nname: ordinary-with-link\ndescription: 普通技能带项目内链接\n---\n")
      mkdirSync(join(源, "references"), { recursive: true })
      symlinkSync(共享文件, join(源, "references", "shared.txt"), "file")

      const res = yield* 入库(作者, {
        projectId: 我的项目,
        skillPath: "ordinary-with-link",
        name: "普通技能带链接",
        description: "x",
        category: "intelligence",
        visibility: "personal",
      })
      expect(res.status).toBe(200)
      const body = Schema.decodeUnknownSync(回包)(JSON.parse(yield* Effect.promise(() => res.text())))
      expect(readFileSync(join(资产根, "draft", body.assetId, "references", "shared.txt"), "utf8")).toBe(
        "普通技能项目内共享内容\n",
      )
    }),
  )

  it.live("FR-006：站点技能源目录缺少 SKILL.md ⇒ 400，零副作用", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 作者.id, 我的项目, "site-no-skill-md")
      mkdirSync(源, { recursive: true })
      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "site-no-skill-md", name: "缺技能文件" }))
      expect(res.status).toBe(400)
      expect((yield* 读错误(res)).error).toContain("没有 SKILL.md")
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("FR-006：站点技能 skillPath 路径穿越（../）⇒ 403，零副作用", () =>
    Effect.gen(function* () {
      const 前目录 = 草稿目录数()
      const 前行数 = yield* 站点资产数()
      const res = yield* 入库(作者, 请求体({ skillPath: "../outside-project", name: "穿越目录" }))
      expect(res.status).toBe(403)
      expect(草稿目录数()).toBe(前目录)
      expect(yield* 站点资产数()).toBe(前行数)
    }),
  )

  it.live("FR-006：站点技能源目录为项目根（skillPath='.'）⇒ 400 site_skill_invalid，零副作用", () =>
    Effect.gen(function* () {
      const 项目目录 = join(沙箱根, 作者.id, 我的项目)
      mkdirSync(项目目录, { recursive: true })
      const 根技能文件 = join(项目目录, "SKILL.md")
      writeFileSync(根技能文件, 站点技能文档("site-project-root", "项目根站点技能"), "utf8")
      try {
        const 前目录 = 草稿目录数()
        const 前行数 = yield* 站点资产数()
        const res = yield* 入库(作者, 请求体({ skillPath: ".", name: "项目根站点技能" }))
        expect(res.status).toBe(400)
        const 错误 = yield* 读错误(res)
        expect(错误.code).toBe("site_skill_invalid")
        expect(错误.error).toContain("根目录")
        expect(草稿目录数()).toBe(前目录)
        expect(yield* 站点资产数()).toBe(前行数)
      } finally {
        rmSync(根技能文件, { force: true })
      }
    }),
  )
})

describe("POST /openhive/assets/:id/submit · site_skill（029 FR-007 / FR-008）", () => {
  it.live("FR-007：作者提交合法 site_skill 草稿 ⇒ 200，in_review、pending 有内容", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-ok"
      const 内容 = 站点技能文档("site-submit-ok", "browser-automation")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "可提交站点技能",
            siteId: "site-submit-ok",
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      写技能文件(join(资产根, "draft", id), 内容)

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(200)
      const body = Schema.decodeUnknownSync(
        Schema.Struct({ assetId: Schema.String, status: Schema.String, version: Schema.Number }),
      )(JSON.parse(yield* Effect.promise(() => res.text())))
      expect(body.assetId).toBe(id)
      expect(body.status).toBe("in_review")
      expect(body.version).toBe(1)
      expect(readFileSync(join(资产根, "pending", id, "SKILL.md"), "utf8")).toBe(内容)
      expect((yield* 读行(id))?.status).toBe("in_review")
    }),
  )

  it.live("FR-008：提交审核重校验草稿内容非法 ⇒ 400 site_skill_invalid，状态/目录不变", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-bad"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "内容非法站点技能",
            siteId: "site-submit-bad",
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      // 草稿落盘后被改成缺字段的非法内容：提交时必须**再次**过 parseSiteSkill。
      写技能文件(join(资产根, "draft", id), "---\nid: site-submit-bad\nname: 坏内容\n---\n")

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("缺少字段")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("FR-004/FR-008：提交审核重校验超 64KiB ⇒ 400 site_skill_invalid，不进入审核", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-big"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "超限站点技能",
            siteId: "site-submit-big",
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      写技能文件(join(资产根, "draft", id), 站点技能文档("site-submit-big", "超限", "x".repeat(70_000)))

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("超过大小上限")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("C1：提交审核时草稿 SKILL.md 被换成指向外部的符号链接 ⇒ 400 site_skill_invalid，不落 pending", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-symlink"
      const siteId = "site-submit-symlink"
      const 目标 = join(项目外, "outside-submit-skill.md")
      writeFileSync(目标, 站点技能文档(siteId, "外部目标", "# OUTSIDE-SUBMIT-SECRET\n"), "utf8")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "草稿技能文件是符号链接",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      const 草稿 = join(资产根, "draft", id)
      mkdirSync(草稿, { recursive: true })
      symlinkSync(目标, join(草稿, "SKILL.md"), "file")

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("OUTSIDE-SUBMIT-SECRET")).toBe(false)
      expect(文本.includes(目标)).toBe(false)
      expect(Schema.decodeUnknownSync(错误体)(JSON.parse(文本)).code).toBe("site_skill_invalid")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("C1：提交审核时草稿目录内其他文件是指向外部的符号链接 ⇒ 400 site_skill_invalid，不落 pending", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-extra-symlink"
      const siteId = "site-submit-extra-symlink"
      const 秘密 = join(项目外, "outside-submit-secret.txt")
      writeFileSync(秘密, "LEAK-SUBMIT-EXTRA-SECRET", "utf8")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "草稿目录夹带符号链接",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      const 草稿 = join(资产根, "draft", id)
      写技能文件(草稿, 站点技能文档(siteId, "站点技能"))
      mkdirSync(join(草稿, "references"), { recursive: true })
      symlinkSync(秘密, join(草稿, "references", "leak.txt"), "file")

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("LEAK-SUBMIT-EXTRA-SECRET")).toBe(false)
      expect(文本.includes(秘密)).toBe(false)
      expect(Schema.decodeUnknownSync(错误体)(JSON.parse(文本)).code).toBe("site_skill_invalid")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("I1：提交审核时 SKILL.md 缺失 ⇒ 400 通用错误，不回显绝对路径或 ENOENT", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-missing-file"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "缺少技能文件",
            siteId: "site-submit-missing",
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      mkdirSync(join(资产根, "draft", id), { recursive: true })

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes(资产根)).toBe(false)
      expect(文本.includes("ENOENT")).toBe(false)
      const 错误 = Schema.decodeUnknownSync(错误体)(JSON.parse(文本))
      expect(错误.code).toBe("site_skill_invalid")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("FR-007/FR-008：提交时草稿 id 与资产 siteId 不一致 ⇒ 400 site_skill_invalid", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-id"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "标识不一致站点技能",
            siteId: "site-original",
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      写技能文件(join(资产根, "draft", id), 站点技能文档("site-changed", "不一致"))

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("不一致")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )

  it.live("FR-007/FR-008：活跃状态已占用同 site_id ⇒ 提交审核 409 site_id_conflict，不进入审核", () =>
    Effect.gen(function* () {
      const id = "asset-site-submit-conflict"
      const siteId = "site-submit-conflict"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "冲突站点技能",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "draft",
            visibility: "personal",
          }),
        ),
      )
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id: "asset-site-holder",
            name: "占位站点技能",
            siteId,
            ownerId: 同事.id,
            ownerName: 同事.name,
            status: "published",
            visibility: "global",
            publishedAt: 1_500,
          }),
        ),
      )
      写技能文件(join(资产根, "draft", id), 站点技能文档(siteId))

      const res = yield* 提交审核(作者, id)
      expect(res.status).toBe(409)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_id_conflict")
      expect(错误.error).toContain("占用")
      expect(错误.error).toContain("占位站点技能")
      expect(错误.error).toContain("published")
      expect((yield* 读行(id))?.status).toBe("draft")
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
    }),
  )
})

describe("POST /openhive/assets/:id/iteration · site_skill（029 FR-007 / FR-008）", () => {
  const 线上目录 = (id: string) => join(资产根, "global", "site-skills", id)

  it.live("FR-007：发起迭代并提交合法新版本 ⇒ 200，工作副本与 pending 正确、旧发布版不变", () =>
    Effect.gen(function* () {
      const id = "asset-site-iter-ok"
      const siteId = "site-iter-ok"
      const 旧版 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const 新版 = 站点技能文档(siteId, "站点技能", "# v2\n")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "可迭代站点技能",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "published",
            version: 1,
            visibility: "global",
            publishedAt: 1_500,
          }),
        ),
      )
      写技能文件(线上目录(id), 旧版)

      const 发起 = yield* 发起迭代(作者, id, { note: "补一条规则", projectId: 我的项目 })
      expect(发起.status).toBe(200)
      const 发起体 = Schema.decodeUnknownSync(
        Schema.Struct({
          assetId: Schema.String,
          status: Schema.String,
          version: Schema.Number,
          workspace: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      )(JSON.parse(yield* Effect.promise(() => 发起.text())))
      const 工作副本 = join(沙箱根, 作者.id, 我的项目, ".openhive", "iterations", id)
      expect(发起体.status).toBe("iterating")
      expect(发起体.version).toBe(2)
      expect(发起体.workspace).toBe(工作副本)
      expect(readFileSync(join(工作副本, "SKILL.md"), "utf8")).toBe(旧版)
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)

      writeFileSync(join(工作副本, "SKILL.md"), 新版, "utf8")
      const 提交 = yield* 提交迭代(作者, id)
      expect(提交.status).toBe(200)
      expect(readFileSync(join(资产根, "pending", id, "SKILL.md"), "utf8")).toBe(新版)
      // 迭代期间线上仍是旧版，直到技术发布（FR-016 的资产侧前置）。
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)
      const 行 = yield* 读行(id)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
    }),
  )

  it.live("FR-005/FR-008：提交迭代改 frontmatter id ⇒ 400 site_id_immutable，不落 pending、不改旧版", () =>
    Effect.gen(function* () {
      const id = "asset-site-iter-immutable"
      const siteId = "site-iter-immutable"
      const 旧版 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const 相对 = `${作者.id}/${我的项目}/.openhive/iterations/${id}`
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "迭代改标识站点技能",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "iterating",
            version: 2,
            visibility: "global",
            publishedAt: 1_500,
            iterationNote: "改系统标识",
            iterationWorkspace: 相对,
          }),
        ),
      )
      写技能文件(线上目录(id), 旧版)
      写技能文件(join(沙箱根, 作者.id, 我的项目, ".openhive", "iterations", id), 站点技能文档("other-site"))

      const res = yield* 提交迭代(作者, id)
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_id_immutable")
      expect(错误.error).toContain("不可修改")
      const 行 = yield* 读行(id)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)
    }),
  )

  it.live("FR-004/FR-008：提交迭代内容超 64KiB ⇒ 400 site_skill_invalid，不落 pending、旧版保持可用", () =>
    Effect.gen(function* () {
      const id = "asset-site-iter-big"
      const siteId = "site-iter-big"
      const 旧版 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const 相对 = `${作者.id}/${我的项目}/.openhive/iterations/${id}`
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "迭代超限站点技能",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "iterating",
            version: 2,
            visibility: "global",
            publishedAt: 1_500,
            iterationNote: "加大正文",
            iterationWorkspace: 相对,
          }),
        ),
      )
      写技能文件(线上目录(id), 旧版)
      写技能文件(
        join(沙箱根, 作者.id, 我的项目, ".openhive", "iterations", id),
        站点技能文档(siteId, "站点技能", "x".repeat(70_000)),
      )

      const res = yield* 提交迭代(作者, id)
      expect(res.status).toBe(400)
      const 错误 = yield* 读错误(res)
      expect(错误.code).toBe("site_skill_invalid")
      expect(错误.error).toContain("超过大小上限")
      const 行 = yield* 读行(id)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)
    }),
  )

  it.live("C1：提交迭代时工作副本 SKILL.md 被换成指向外部的符号链接 ⇒ 400 site_skill_invalid，状态/目录不变", () =>
    Effect.gen(function* () {
      const id = "asset-site-iter-symlink"
      const siteId = "site-iter-symlink"
      const 旧版 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const 相对 = `${作者.id}/${我的项目}/.openhive/iterations/${id}`
      const 工作副本 = join(沙箱根, 作者.id, 我的项目, ".openhive", "iterations", id)
      const 目标 = join(项目外, "outside-iter-skill.md")
      writeFileSync(目标, 站点技能文档(siteId, "外部目标", "# OUTSIDE-ITER-SECRET\n"), "utf8")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "工作副本技能文件是符号链接",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "iterating",
            version: 2,
            visibility: "global",
            publishedAt: 1_500,
            iterationNote: "换技能文件",
            iterationWorkspace: 相对,
          }),
        ),
      )
      写技能文件(线上目录(id), 旧版)
      mkdirSync(工作副本, { recursive: true })
      symlinkSync(目标, join(工作副本, "SKILL.md"), "file")

      const res = yield* 提交迭代(作者, id)
      expect(res.status).toBe(400)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("OUTSIDE-ITER-SECRET")).toBe(false)
      expect(文本.includes(目标)).toBe(false)
      expect(Schema.decodeUnknownSync(错误体)(JSON.parse(文本)).code).toBe("site_skill_invalid")
      const 行 = yield* 读行(id)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)
    }),
  )

  it.live("C1：提交迭代时工作副本内其他文件是指向外部的符号链接 ⇒ 400 site_skill_invalid，状态/目录不变", () =>
    Effect.gen(function* () {
      const id = "asset-site-iter-extra-symlink"
      const siteId = "site-iter-extra-symlink"
      const 旧版 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const 相对 = `${作者.id}/${我的项目}/.openhive/iterations/${id}`
      const 工作副本 = join(沙箱根, 作者.id, 我的项目, ".openhive", "iterations", id)
      const 秘密 = join(项目外, "outside-iter-secret.txt")
      writeFileSync(秘密, "LEAK-ITER-EXTRA-SECRET", "utf8")
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: "工作副本夹带符号链接",
            siteId,
            ownerId: 作者.id,
            ownerName: 作者.name,
            status: "iterating",
            version: 2,
            visibility: "global",
            publishedAt: 1_500,
            iterationNote: "夹带链接",
            iterationWorkspace: 相对,
          }),
        ),
      )
      写技能文件(线上目录(id), 旧版)
      写技能文件(工作副本, 站点技能文档(siteId, "站点技能", "# v2\n"))
      mkdirSync(join(工作副本, "references"), { recursive: true })
      symlinkSync(秘密, join(工作副本, "references", "leak.txt"), "file")

      const res = yield* 提交迭代(作者, id)
      expect(res.status).toBe(400)
      const 文本 = yield* Effect.promise(() => res.text())
      expect(文本.includes("LEAK-ITER-EXTRA-SECRET")).toBe(false)
      expect(文本.includes(秘密)).toBe(false)
      expect(Schema.decodeUnknownSync(错误体)(JSON.parse(文本)).code).toBe("site_skill_invalid")
      const 行 = yield* 读行(id)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
      expect(existsSync(join(资产根, "pending", id))).toBe(false)
      expect(readFileSync(join(线上目录(id), "SKILL.md"), "utf8")).toBe(旧版)
    }),
  )
})


/**
 * 029 T013 · FR-010：普通 Skill 消费面源码层面**不得**为 `site_skill` 开特判。
 *
 * 这条是结构守卫：`project-assets.ts` / `auto-delivery.ts` / `skill-availability.ts` 的判据
 * 本来就只认 `type='skill'`，`skill/index.ts` 只扫 `{skill,skills}` 与 `skills.paths` 根。
 * 一旦有人在其中塞进 `site_skill` / `site-skills` 的特判（放宽或额外分支），这里当场红——
 * 行为侧由 `openhive-project-assets.test.ts` 与 `auto-delivery.test.ts` 另钉一层。
 */
describe("029 FR-010 · 普通 Skill 消费面不出现 site_skill 特判", () => {
  test("四个普通消费面的源码都不含 site_skill / site-skills", () => {
    const here = import.meta.dir
    const files: readonly (readonly [string, string])[] = [
      ["project-assets.ts", join(here, "../../src/server/openhive/project-assets.ts")],
      ["skill-availability.ts", join(here, "../../src/server/openhive/skill-availability.ts")],
      ["auto-delivery.ts", join(here, "../../../asset-service/src/auto-delivery.ts")],
      ["skill/index.ts", join(here, "../../src/skill/index.ts")],
    ]
    for (const [name, path] of files) {
      const source = readFileSync(path, "utf8")
      expect(source.includes("site_skill"), `${name} 出现 site_skill 特判`).toBe(false)
      expect(source.includes("site-skills"), `${name} 出现 site-skills 特判`).toBe(false)
    }
  })
})
