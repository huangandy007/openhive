import { afterAll, beforeAll, describe, expect } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { assetById, countAssets, insertAsset } from "@opencode-ai/asset-service/asset"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { WorkspaceRoot } from "@opencode-ai/core/workspace-root"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { testEffect } from "../lib/effect"

/**
 * 027 · 009 保留名校验（C-SKILL-1 / FR-010，`test_fr010_asset_reserved_name_rejected`）。
 *
 * 判据：
 * 1. `POST /openhive/assets/draft` 的源 SKILL.md 名称命中 `RESERVED_SKILL_NAMES`
 *    ⇒ `400 { error, code: "reserved_name" }`，`<资产根>/draft` 与资产表都零新增；
 * 2. `POST /openhive/assets/:id/submit` 的草稿副本 SKILL.md 名称命中保留名
 *    ⇒ `400 { error, code: "reserved_name" }`，库内状态 / 版本不变，`pending` 不新增目录；
 * 3. 普通名称的正对照照常放行（校验不是一刀切）。
 *
 * 夹具照抄 `openhive-asset-draft.test.ts` / `openhive-assets-mcp-submit.test.ts`。
 */

const it = testEffect(Layer.empty)
const SECRET = "p1m2s3k4i5l6l7r8e9s0t1r2i3c4t5e6d7"

const 我: TokenSubject = { id: "u-pm-skill-me", policeNo: "970001", name: "甲作者", isAdmin: false }
const 我的项目 = "p-pm-skill-mine"

const 资产根 = mkdtempSync(join(tmpdir(), "openhive-pm-skill-assets-"))
const 原始沙箱根 = mkdtempSync(join(tmpdir(), "openhive-pm-skill-ws-"))
const 沙箱根 = WorkspaceRoot.canonicalRoot(原始沙箱根)
const 数据根 = mkdtempSync(join(tmpdir(), "openhive-pm-skill-data-"))
const restoreAssetsRoot = restorePoint({ OPENHIVE_ASSETS_ROOT: 资产根 })
const restoreWorkspaceRoot = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 原始沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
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
afterAll(() => {
  try {
    rmSync(数据根, { recursive: true, force: true })
  } catch {} // Windows 上 SQLite 句柄可能仍被持有，清理失败不该变成测试失败
})

const IDS = {
  reservedSubmit: "asset-pm-skill-reserved-submit",
  normalSubmit: "asset-pm-skill-normal-submit",
} as const

const 资产 = (over: Partial<AssetMetadata> & Pick<AssetMetadata, "id" | "name" | "ownerId" | "ownerName">): AssetMetadata => ({
  type: "skill",
  description: "测试用技能",
  summary: "",
  precautions: "",
  icon: "skill",
  category: "intelligence",
  tags: ["测试"],
  department: "经侦支队",
  visibility: "personal",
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
  siteId: over.siteId ?? null,
})

function 写技能(directory: string, name: string) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: 脱敏夹具\n---\n\n示例正文\n`,
    "utf8",
  )
}

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)

  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${我.id}, ${我.policeNo}, ${我.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室',
            ${1}, ${我.isAdmin ? 1 : 0}, 'h', 0)
  `)
  await pg.db.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${我的项目}, ${我.id}, 'owner', 0)
  `)

  await insertAsset(
    pg.db,
    资产({ id: IDS.reservedSubmit, name: "保留名草稿", ownerId: 我.id, ownerName: 我.name }),
  )
  await insertAsset(
    pg.db,
    资产({ id: IDS.normalSubmit, name: "普通技能草稿", ownerId: 我.id, ownerName: 我.name }),
  )
  // submit 只从 <资产根>/draft/<id> 取内容：先把两份草稿副本备好。
  写技能(join(资产根, "draft", IDS.reservedSubmit), "personal-memory")
  写技能(join(资产根, "draft", IDS.normalSubmit), "normal-skill")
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

const 入库 = (body: unknown) =>
  发(我, "/openhive/assets/draft", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })

const 提交 = (assetId: string) => 发(我, `/openhive/assets/${assetId}/submit`, { method: "POST" })

const 请求体 = (skillPath: string, over: Record<string, unknown> = {}) => ({
  projectId: 我的项目,
  skillPath,
  name: "我的记忆技能",
  description: "测试用",
  category: "intelligence",
  visibility: "personal",
  ...over,
})

const 草稿目录数 = () => (existsSync(join(资产根, "draft")) ? readdirSync(join(资产根, "draft")).length : 0)
const 资产行数 = () => Effect.promise(() => countAssets(pg!.db))
const 读行 = (id: string) => Effect.promise(() => assetById(pg!.db, id))

const 读错误 = (response: Response) =>
  Effect.gen(function* () {
    expect(response.headers.get("content-type") ?? "").toContain("application/json")
    return Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String, code: Schema.String }))(
      JSON.parse(yield* Effect.promise(() => response.text())),
    )
  })

describe("FR-010 保留名 skill 不能作为资产（009 草稿 / 提交）", () => {
  it.live("test_fr010_asset_reserved_name_rejected：草稿创建命中 personal-memory ⇒ 400 reserved_name，资产根与资产表零新增", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 我.id, 我的项目, "reserved-skill")
      写技能(源, "personal-memory")

      const 前草稿 = 草稿目录数()
      const 前行数 = yield* 资产行数()
      const res = yield* 入库(请求体("reserved-skill"))
      expect(res.status).toBe(400)
      const 体 = yield* 读错误(res)
      expect(体.code).toBe("reserved_name")
      expect(体.error).toBe("该名称为系统保留，不能作为资产")
      expect(草稿目录数()).toBe(前草稿)
      expect(yield* 资产行数()).toBe(前行数)
    }))

  it.live("FR-010 普通名称的草稿创建仍放行（正对照）", () =>
    Effect.gen(function* () {
      const 源 = join(沙箱根, 我.id, 我的项目, "normal-skill")
      写技能(源, "normal-skill")

      const res = yield* 入库(请求体("normal-skill", { name: "普通技能" }))
      expect(res.status).toBe(200)
      const body = Schema.decodeUnknownSync(
        Schema.Struct({ assetId: Schema.String, status: Schema.String }),
      )(yield* Effect.promise(() => res.json()))
      expect(body.status).toBe("draft")
      expect(existsSync(join(资产根, "draft", body.assetId, "SKILL.md"))).toBe(true)
    }))

  it.live("test_fr010_asset_reserved_name_rejected：提交审核命中 personal-memory ⇒ 400 reserved_name，状态/版本不变且 pending 零新增", () =>
    Effect.gen(function* () {
      const 前 = yield* 读行(IDS.reservedSubmit)
      expect(前?.status).toBe("draft")
      expect(前?.version).toBe(1)
      const pending目录数 = () =>
        existsSync(join(资产根, "pending")) ? readdirSync(join(资产根, "pending")).length : 0
      const 前pending = pending目录数()

      const res = yield* 提交(IDS.reservedSubmit)
      expect(res.status).toBe(400)
      const 体 = yield* 读错误(res)
      expect(体.code).toBe("reserved_name")
      expect(体.error).toBe("该名称为系统保留，不能作为资产")

      const 后 = yield* 读行(IDS.reservedSubmit)
      expect(后?.status).toBe("draft")
      expect(后?.version).toBe(1)
      expect(pending目录数()).toBe(前pending)
    }))

  it.live("FR-010 普通名称的草稿提交仍放行（正对照）", () =>
    Effect.gen(function* () {
      const res = yield* 提交(IDS.normalSubmit)
      expect(res.status).toBe(200)
      expect((yield* 读行(IDS.normalSubmit))?.status).toBe("in_review")
    }))
})
