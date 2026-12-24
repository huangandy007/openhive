import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import * as fsPromises from "node:fs/promises"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { insertAsset } from "@opencode-ai/asset-service/asset"
import { AssetTransitionError } from "@opencode-ai/asset-service/lifecycle"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { 映射错误 } from "../../src/server/openhive/governance-assets"
import { testEffect } from "../lib/effect"

/**
 * 029 · 治理 HTTP 出口支持 `site_skill`（T007）：
 * `POST /openhive/governance/assets/:id/transition` 上的审核 / 驳回 / 发布 / 迭代发布 /
 * 下线 / 重新上线 / 归档，校验闸注入与错误码映射，以及既有审计 / 通知 / 列表计算的复用。
 *
 * 结构对齐 `openhive-governance-assets.test.ts`（真 PGlite + 真 HTTP 路由 + 临时资产根）。
 * 与作者出口测试互补：那边证明作者提交/迭代，这里证明治理角色动作在**同一份**校验规则
 * 下可用（`#002-06`：不另写一套站点技能规则）。
 */

const it = testEffect(Layer.empty)

const SECRET = "g7o8v9e0r1n2a3n4c5e6s7i8t9e0t1e2s3t4"

const ADMIN: TokenSubject = {
  id: "10000000-0000-4000-8000-000000000001",
  policeNo: "960001",
  name: "系统管理员站点",
  isAdmin: true,
}
const EXPERT: TokenSubject = {
  id: "10000000-0000-4000-8000-000000000002",
  policeNo: "960002",
  name: "业务专家站点",
  isAdmin: true,
}
const OWNER: TokenSubject = {
  id: "10000000-0000-4000-8000-000000000003",
  policeNo: "960003",
  name: "作者站点",
  isAdmin: false,
}
const TARGET: TokenSubject = {
  id: "10000000-0000-4000-8000-000000000004",
  policeNo: "960004",
  name: "指定人员站点",
  isAdmin: false,
}

/** 客户端契约：字面量，不 import 生产常量（`#003-05`）。 */
const GOV = "/openhive/governance/assets"
const transitionUrl = (id: string) => `${GOV}/${id}/transition`
const detailUrl = (id: string) => `${GOV}/${id}/site-skill`

const ASSETS_ROOT = mkdtempSync(join(tmpdir(), "openhive-gov-site-assets-"))
const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-gov-site-workspaces-"))
const restoreWorkspaceRoot = restorePoint({ OPENHIVE_WORKSPACE_ROOT: WORKSPACE_ROOT })
const restoreAssetsRoot = restorePoint({ OPENHIVE_ASSETS_ROOT: ASSETS_ROOT })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
/** PGlite 夹具把多条连接汇进同一个 PG 会话；语句缓存是连接级的（同其它治理测试）。 */
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })

afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(restoreAssetsRoot)
afterAll(restoreWorkspaceRoot)
afterAll(() => rmSync(ASSETS_ROOT, { recursive: true, force: true }))
afterAll(() => rmSync(WORKSPACE_ROOT, { recursive: true, force: true }))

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

function 路径文本(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof URL) return value.pathname
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function 写技能文件(directory: string, content: string) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "SKILL.md"), content, "utf8")
}

const 资产 = (over: Partial<AssetMetadata> & Pick<AssetMetadata, "id" | "name" | "status">): AssetMetadata => ({
  type: "site_skill",
  siteId: null,
  description: "站点技能治理夹具",
  summary: "",
  precautions: "",
  icon: "🧩",
  category: "intelligence",
  tags: ["测试"],
  ownerId: OWNER.id,
  ownerName: OWNER.name,
  department: "基座部门",
  visibility: "global",
  version: 1,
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

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)

  for (const subject of [ADMIN, EXPERT, OWNER, TARGET]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '基座部门', '基座科室',
              ${1}, ${subject.isAdmin ? 1 : 0}, 'h', 0)
    `)
  }
  await pg.db.execute(sql`insert into auth.user_role (user_id, role_id) values (${ADMIN.id}, 'gov-system-admin')`)
  await pg.db.execute(sql`insert into auth.user_role (user_id, role_id) values (${EXPERT.id}, 'gov-business-expert')`)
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
const cookie = (value: string) => ({ Cookie: `${UserIdentity.COOKIE_NAME}=${value}` })
const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const as = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", cookie(yield* token(subject)).Cookie)
    return yield* openApp(url, { ...init, headers })
  })

const get = (subject: TokenSubject | null, url: string) => as(subject, url)

const post = (subject: TokenSubject | null, url: string, body?: unknown) =>
  as(subject, url, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  })

const Asset = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  siteId: Schema.NullOr(Schema.String),
  status: Schema.String,
  visibility: Schema.String,
  version: Schema.Number,
  updatedAt: Schema.Number,
  publishedAt: Schema.NullOr(Schema.Number),
})
const TransitionResponse = Schema.Struct({ asset: Asset })
const ErrorResponse = Schema.Struct({
  error: Schema.String,
  code: Schema.optional(Schema.String),
  field: Schema.optional(Schema.String),
})
const SiteSkillDetailResponse = Schema.Struct({
  siteId: Schema.String,
  id: Schema.String,
  name: Schema.String,
  entry_urls: Schema.Array(Schema.String),
  page_fingerprint: Schema.Array(Schema.String),
  auth_signals: Schema.Array(Schema.String),
  forbidden: Schema.Array(Schema.String),
  writes: Schema.Array(Schema.String),
  body: Schema.String,
})
const 迭代列表 = Schema.Struct({
  assets: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.String,
      siteId: Schema.NullOr(Schema.String),
      status: Schema.String,
      version: Schema.Number,
      iterationSubmitted: Schema.Boolean,
    }),
  ),
})

const json = <A>(schema: Schema.Codec<A>, response: Response) =>
  Effect.gen(function* () {
    expect(response.headers.get("content-type") ?? "").toContain("application/json")
    const body = yield* Effect.promise(() => response.text())
    return Schema.decodeUnknownSync(schema)(JSON.parse(body))
  })

/** 库里的状态（裸 SQL，不经被测对象）。 */
async function 库状态(id: string): Promise<string> {
  if (!pg) throw new Error("真库没起来")
  const [row] = rowsOf(await pg.db.execute(sql`select status from auth.asset where id = ${id}`))
  if (!row) throw new Error(`资产不存在：${id}`)
  return String(row.status)
}

async function 库版本(id: string): Promise<number> {
  if (!pg) throw new Error("真库没起来")
  const [row] = rowsOf(await pg.db.execute(sql`select version from auth.asset where id = ${id}`))
  if (!row) throw new Error(`资产不存在：${id}`)
  return Number(row.version)
}

const 有文件 = (path: string) => existsSync(path)

describe("029 · 治理台站点技能生命周期（FR-007 / FR-008 / FR-020 / FR-021）", () => {
  it.live("FR-007 / FR-020：审核通过→发布→下线→非法内容上线被拒→恢复上线→归档（site-skills 落盘）", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-lifecycle-01"
      const siteId = "site-gov-lifecycle"
      const doc = 站点技能文档(siteId, "资金流水站点", "# v1 操作说明\n")
      yield* Effect.promise(async () => {
        await insertAsset(pg!.db, 资产({ id, name: "站点技能生命周期", status: "in_review", siteId }))
      })
      写技能文件(join(ASSETS_ROOT, "pending", id), doc)

      // 业务审核：review 角色过业务关。
      const approved = yield* post(EXPERT, transitionUrl(id), { action: "approve_business" })
      expect(approved.status).toBe(200)
      expect((yield* json(TransitionResponse, approved)).asset.status).toBe("pending_tech")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("pending_tech")

      // 技术发布：admin 角色过技术关；站点技能落 site-skills（FR-009）。
      const published = yield* post(ADMIN, transitionUrl(id), { action: "publish_tech" })
      expect(published.status).toBe(200)
      const 发布体 = yield* json(TransitionResponse, published)
      expect(发布体.asset.type).toBe("site_skill")
      expect(发布体.asset.siteId).toBe(siteId)
      expect(发布体.asset.status).toBe("published")
      expect(发布体.asset.publishedAt).not.toBeNull()
      const 发布文件 = join(ASSETS_ROOT, "global", "site-skills", id, "SKILL.md")
      expect(有文件(发布文件)).toBe(true)
      expect(readFileSync(发布文件, "utf8")).toBe(doc)
      expect(有文件(join(ASSETS_ROOT, "pending", id))).toBe(false)
      expect(yield* Effect.promise(() => 库状态(id))).toBe("published")

      // 下线：不搬目录。
      const offline = yield* post(ADMIN, transitionUrl(id), { action: "take_offline" })
      expect(offline.status).toBe(200)
      expect(yield* Effect.promise(() => 库状态(id))).toBe("offline")
      expect(有文件(发布文件)).toBe(true)

      // 离线期间内容被改坏：重新上线必须再次过闸（解析失败 ⇒ 400 site_skill_invalid），保持 offline。
      writeFileSync(发布文件, `---\nid: ${siteId}\nname: 缺字段\n---\n`, "utf8")
      const 坏上线 = yield* post(ADMIN, transitionUrl(id), { action: "bring_online" })
      expect(坏上线.status).toBe(400)
      const 坏错误 = yield* json(ErrorResponse, 坏上线)
      expect(坏错误.code).toBe("site_skill_invalid")
      expect(坏错误.error).toContain("缺少字段")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("offline")

      // 恢复合法内容后可重新上线。
      writeFileSync(发布文件, doc, "utf8")
      const 上线 = yield* post(ADMIN, transitionUrl(id), { action: "bring_online" })
      expect(上线.status).toBe(200)
      expect((yield* json(TransitionResponse, 上线)).asset.status).toBe("published")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("published")

      const archived = yield* post(ADMIN, transitionUrl(id), { action: "archive" })
      expect(archived.status).toBe(200)
      expect(yield* Effect.promise(() => 库状态(id))).toBe("archived")
      expect(有文件(join(ASSETS_ROOT, "archive", id, "SKILL.md"))).toBe(true)
      expect(有文件(join(ASSETS_ROOT, "global", "site-skills", id))).toBe(false)
    }),
  )

  it.live("FR-007：驳回必须带理由；带理由回草稿且 pending 保留", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-reject-01"
      const siteId = "site-gov-reject"
      yield* Effect.promise(() =>
        insertAsset(pg!.db, 资产({ id, name: "待驳回站点技能", status: "in_review", siteId })),
      )
      写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(siteId, "待驳回"))

      const 缺理由 = yield* post(EXPERT, transitionUrl(id), { action: "reject_business" })
      expect(缺理由.status).toBe(400)
      expect((yield* json(ErrorResponse, 缺理由)).field).toBe("reason")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("in_review")

      const 带理由 = yield* post(EXPERT, transitionUrl(id), {
        action: "reject_business",
        reason: "入口地址不适用于本专案",
      })
      expect(带理由.status).toBe(200)
      expect((yield* json(TransitionResponse, 带理由)).asset.status).toBe("draft")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("draft")
      expect(有文件(join(ASSETS_ROOT, "pending", id, "SKILL.md"))).toBe(true)
    }),
  )

  it.live("FR-020：治理角色分权沿用（业务专家不能发布，系统管理员不能替业务审核）", () =>
    Effect.gen(function* () {
      const pendingId = "asset-gov-site-roles-pending"
      const reviewId = "asset-gov-site-roles-review"
      yield* Effect.promise(async () => {
        await insertAsset(
          pg!.db,
          资产({ id: pendingId, name: "待发布站点技能", status: "pending_tech", siteId: "site-gov-roles-pending" }),
        )
        await insertAsset(
          pg!.db,
          资产({ id: reviewId, name: "待审核站点技能", status: "in_review", siteId: "site-gov-roles-review" }),
        )
      })
      写技能文件(join(ASSETS_ROOT, "pending", pendingId), 站点技能文档("site-gov-roles-pending", "待发布"))

      // 业务专家只有 review：不能发布 site_skill。
      const 专家发布 = yield* post(EXPERT, transitionUrl(pendingId), { action: "publish_tech" })
      expect(专家发布.status).toBe(403)
      expect((yield* json(ErrorResponse, 专家发布)).error).toContain("admin")
      expect(yield* Effect.promise(() => 库状态(pendingId))).toBe("pending_tech")
      expect(有文件(join(ASSETS_ROOT, "pending", pendingId, "SKILL.md"))).toBe(true)

      // 系统管理员只有 admin：不能替业务审核。
      const 管理员审核 = yield* post(ADMIN, transitionUrl(reviewId), { action: "approve_business" })
      expect(管理员审核.status).toBe(403)
      expect((yield* json(ErrorResponse, 管理员审核)).error).toContain("review")
      expect(yield* Effect.promise(() => 库状态(reviewId))).toBe("in_review")

      // 无治理权限的普通用户进不了门。
      const 作者发布 = yield* post(OWNER, transitionUrl(pendingId), { action: "publish_tech" })
      expect(作者发布.status).toBe(403)
      expect((yield* json(ErrorResponse, 作者发布)).error).toContain("治理权限")
    }),
  )

  it.live("FR-020：site_skill personal 发布仍被拒（400）；改选部门范围发布落到 dept/site-skills", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-personal-01"
      const siteId = "site-gov-personal"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({ id, name: "个人站点技能", status: "pending_tech", siteId, visibility: "personal" }),
        ),
      )
      写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(siteId, "个人站点"))

      const 个人发布 = yield* post(ADMIN, transitionUrl(id), { action: "publish_tech", visibility: "personal" })
      expect(个人发布.status).toBe(400)
      const 个人错误 = yield* json(ErrorResponse, 个人发布)
      expect(个人错误.error).toContain("本部门、全局或指定人员")
      expect(个人错误.field).toBe("visibility")
      expect(yield* Effect.promise(() => 库状态(id))).toBe("pending_tech")
      expect(有文件(join(ASSETS_ROOT, "pending", id, "SKILL.md"))).toBe(true)

      const 部门发布 = yield* post(ADMIN, transitionUrl(id), { action: "publish_tech", visibility: "department" })
      expect(部门发布.status).toBe(200)
      expect((yield* json(TransitionResponse, 部门发布)).asset.visibility).toBe("department")
      expect(有文件(join(ASSETS_ROOT, "dept", "基座部门", "site-skills", id, "SKILL.md"))).toBe(true)
      expect(有文件(join(ASSETS_ROOT, "pending", id))).toBe(false)
      expect(yield* Effect.promise(() => 库状态(id))).toBe("published")
    }),
  )

  it.live("FR-020：site_skill 指定人员发布写入 site_skill 授权行并落 targeted/site-skills", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-targeted-01"
      const siteId = "site-gov-targeted"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({ id, name: "定向站点技能", status: "pending_tech", siteId, visibility: "personal" }),
        ),
      )
      写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(siteId, "定向站点"))

      const 发布 = yield* post(ADMIN, transitionUrl(id), {
        action: "publish_tech",
        visibility: "targeted",
        userIds: [TARGET.id],
      })
      expect(发布.status).toBe(200)
      const 体 = yield* json(TransitionResponse, 发布)
      expect(体.asset.type).toBe("site_skill")
      expect(体.asset.visibility).toBe("targeted")
      expect(体.asset.status).toBe("published")
      expect(有文件(join(ASSETS_ROOT, "targeted", "site-skills", id, "SKILL.md"))).toBe(true)

      // 授权行的资源类型必须与资产类型同源（site_skill，不是写死的 skill）。
      const 行 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(
            sql`select role_id, resource_type, perm from auth.role_resource where resource_id = ${id} order by role_id`,
          ),
        ),
      )
      expect(行).toHaveLength(1)
      expect(String(行[0]?.["role_id"])).toBe(`personal:${TARGET.id}`)
      expect(String(行[0]?.["resource_type"])).toBe("site_skill")
      expect(String(行[0]?.["perm"])).toBe("read")

      const 组外 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(
            sql`select 1 from auth.role_resource where resource_id = ${id} and role_id = ${`personal:${EXPERT.id}`}`,
          ),
        ),
      )
      expect(组外).toHaveLength(0)
    }),
  )

  it.live("FR-008 / FR-020：技术发布前重校验（非法内容/超 64KiB/id 不一致）⇒ 400 site_skill_invalid 且不发布", () =>
    Effect.gen(function* () {
      const 用例 = [
        {
          id: "asset-gov-site-bad-content",
          siteId: "site-gov-bad-content",
          doc: "---\nid: site-gov-bad-content\nname: 缺字段\n---\n",
          期望: "缺少字段",
        },
        {
          id: "asset-gov-site-oversized",
          siteId: "site-gov-oversized",
          doc: 站点技能文档("site-gov-oversized", "超限", "x".repeat(70_000)),
          期望: "超过大小上限",
        },
        {
          id: "asset-gov-site-id-mismatch",
          siteId: "site-gov-orig",
          doc: 站点技能文档("site-gov-other", "标识不一致"),
          期望: "不一致",
        },
      ] as const

      for (const 项 of 用例) {
        yield* Effect.promise(() =>
          insertAsset(
            pg!.db,
            资产({ id: 项.id, name: `待校验站点技能 ${项.id}`, status: "pending_tech", siteId: 项.siteId }),
          ),
        )
        写技能文件(join(ASSETS_ROOT, "pending", 项.id), 项.doc)

        const 响应 = yield* post(ADMIN, transitionUrl(项.id), { action: "publish_tech" })
        expect(响应.status).toBe(400)
        const 错误 = yield* json(ErrorResponse, 响应)
        expect(错误.code).toBe("site_skill_invalid")
        expect(错误.error).toContain(项.期望)
        expect(yield* Effect.promise(() => 库状态(项.id))).toBe("pending_tech")
        expect(readFileSync(join(ASSETS_ROOT, "pending", 项.id, "SKILL.md"), "utf8")).toBe(项.doc)
        expect(有文件(join(ASSETS_ROOT, "global", "site-skills", 项.id))).toBe(false)
      }

      // 失败也必须落审计（FR-021：拒绝不绕过审计；500 走 Effect.die 才不会留痕）。
      const [审计] = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(
            sql`select result, detail::jsonb->>'status' as status from auth.audit_event where target_id = ${用例[0].id} order by id desc limit 1`,
          ),
        ),
      )
      expect(String(审计?.result)).toBe("failed")
      expect(String(审计?.status)).toBe("400")
    }),
  )

  it.live("FR-008：迭代发布重校验失败（内容非法/改 frontmatter id）⇒ 不发布、旧发布版保持可用", () =>
    Effect.gen(function* () {
      // ① 内容非法（超限）⇒ site_skill_invalid，旧 v1 目录与 iterating 状态不动。
      const 坏内容id = "asset-gov-site-iter-bad"
      const 坏内容站点 = "site-gov-iter-bad"
      // ② 改了 frontmatter id ⇒ site_id_immutable，旧 v1 目录与 iterating 状态不动。
      const 改id = "asset-gov-site-iter-immutable"
      const 改id站点 = "site-gov-iter-immutable"

      yield* Effect.promise(async () => {
        await insertAsset(
          pg!.db,
          资产({
            id: 坏内容id,
            name: "迭代内容非法站点技能",
            status: "iterating",
            siteId: 坏内容站点,
            version: 2,
            publishedAt: 1_500,
            iterationNote: "补一条规则",
            iterationWorkspace: `u-gov/p1/.openhive/iterations/${坏内容id}`,
          }),
        )
        await insertAsset(
          pg!.db,
          资产({
            id: 改id,
            name: "迭代改标识站点技能",
            status: "iterating",
            siteId: 改id站点,
            version: 2,
            publishedAt: 1_500,
            iterationNote: "改系统标识",
            iterationWorkspace: `u-gov/p1/.openhive/iterations/${改id}`,
          }),
        )
      })
      const 旧版内容 = 站点技能文档(坏内容站点, "旧版", "# v1\n")
      const 改id旧版 = 站点技能文档(改id站点, "旧版", "# v1\n")
      写技能文件(join(ASSETS_ROOT, "global", "site-skills", 坏内容id), 旧版内容)
      写技能文件(join(ASSETS_ROOT, "global", "site-skills", 改id), 改id旧版)
      const 超限内容 = 站点技能文档(坏内容站点, "v2", "x".repeat(70_000))
      写技能文件(join(ASSETS_ROOT, "pending", 坏内容id), 超限内容)
      写技能文件(join(ASSETS_ROOT, "pending", 改id), 站点技能文档("site-gov-iter-changed", "v2"))

      const 坏响应 = yield* post(ADMIN, transitionUrl(坏内容id), { action: "publish_iteration" })
      expect(坏响应.status).toBe(400)
      const 坏错误 = yield* json(ErrorResponse, 坏响应)
      expect(坏错误.code).toBe("site_skill_invalid")
      expect(坏错误.error).toContain("超过大小上限")
      expect(yield* Effect.promise(() => 库状态(坏内容id))).toBe("iterating")
      expect(yield* Effect.promise(() => 库版本(坏内容id))).toBe(2)
      expect(readFileSync(join(ASSETS_ROOT, "global", "site-skills", 坏内容id, "SKILL.md"), "utf8")).toBe(旧版内容)
      expect(readFileSync(join(ASSETS_ROOT, "pending", 坏内容id, "SKILL.md"), "utf8")).toBe(超限内容)

      const 改id响应 = yield* post(ADMIN, transitionUrl(改id), { action: "publish_iteration" })
      expect(改id响应.status).toBe(400)
      const 改id错误 = yield* json(ErrorResponse, 改id响应)
      expect(改id错误.code).toBe("site_id_immutable")
      expect(改id错误.error).toContain("迭代不可修改站点系统标识")
      expect(yield* Effect.promise(() => 库状态(改id))).toBe("iterating")
      expect(yield* Effect.promise(() => 库版本(改id))).toBe(2)
      expect(readFileSync(join(ASSETS_ROOT, "global", "site-skills", 改id, "SKILL.md"), "utf8")).toBe(改id旧版)
      expect(有文件(join(ASSETS_ROOT, "pending", 改id, "SKILL.md"))).toBe(true)
    }),
  )

  it.live("FR-007 / FR-020：治理台发布迭代版本并搬到 site-skills；列表 iterationSubmitted 复用", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-iter-ok"
      const siteId = "site-gov-iter-ok"
      const 名称 = "站点迭代发布夹具"
      yield* Effect.promise(() =>
        insertAsset(
          pg!.db,
          资产({
            id,
            name: 名称,
            status: "iterating",
            siteId,
            version: 2,
            publishedAt: 1_500,
            iterationNote: "补一条口径",
            iterationWorkspace: `u-gov/p1/.openhive/iterations/${id}`,
          }),
        ),
      )
      const v1 = 站点技能文档(siteId, "站点技能", "# v1\n")
      const v2 = 站点技能文档(siteId, "站点技能", "# v2 新版本\n")
      写技能文件(join(ASSETS_ROOT, "global", "site-skills", id), v1)
      写技能文件(join(ASSETS_ROOT, "pending", id), v2)

      // 列表复用既有 iterationSubmitted 实算（pending 有内容 ⇒ true），且 type=site_skill 可筛。
      const 列表 = yield* json(
        迭代列表,
        yield* get(EXPERT, `${GOV}?q=${encodeURIComponent(名称)}&type=site_skill`),
      )
      const 行 = 列表.assets.find((资产行) => 资产行.id === id)
      expect(行?.type).toBe("site_skill")
      expect(行?.siteId).toBe(siteId)
      expect(行?.status).toBe("iterating")
      expect(行?.version).toBe(2)
      expect(行?.iterationSubmitted).toBe(true)

      const 发布 = yield* post(ADMIN, transitionUrl(id), { action: "publish_iteration" })
      expect(发布.status).toBe(200)
      const 体 = yield* json(TransitionResponse, 发布)
      expect(体.asset.status).toBe("published")
      expect(体.asset.version).toBe(2)
      expect(readFileSync(join(ASSETS_ROOT, "global", "site-skills", id, "SKILL.md"), "utf8")).toBe(v2)
      expect(有文件(join(ASSETS_ROOT, "pending", id))).toBe(false)
      expect(yield* Effect.promise(() => 库状态(id))).toBe("published")
    }),
  )

  it.live("FR-021：站点技能发布复用现有审计与站内信（不新增第二套通知）", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-notify-01"
      const siteId = "site-gov-notify"
      const 名称 = "站点技能通知夹具"
      yield* Effect.promise(() =>
        insertAsset(pg!.db, 资产({ id, name: 名称, status: "pending_tech", siteId })),
      )
      写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(siteId, "通知站点"))

      const 发布 = yield* post(ADMIN, transitionUrl(id), { action: "publish_tech" })
      expect(发布.status).toBe(200)

      // 审计：admin 的发布动作落 audit_event（transition 明细 + 成功结果）。
      const [审计] = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`
            select action, result, board, target_type, detail::jsonb->>'transition' as transition
            from auth.audit_event where target_id = ${id} order by id desc limit 1
          `),
        ),
      )
      expect(String(审计?.action)).toBe("asset.transition")
      expect(String(审计?.result)).toBe("ok")
      expect(String(审计?.board)).toBe("asset-governance")
      expect(String(审计?.target_type)).toBe("asset")
      expect(String(审计?.transition)).toBe("publish_tech")

      // 站内信：复用 `notifyAssetTransition`，发布推给作者（发起人 ADMIN 自己不收）。
      const 通知 = rowsOf(
        yield* Effect.promise(() =>
          pg!.db.execute(sql`
            select recipient_id, action, title, asset_name
            from auth.asset_notification where asset_id = ${id} order by recipient_id
          `),
        ),
      )
      expect(通知).toHaveLength(1)
      expect(String(通知[0]?.["recipient_id"])).toBe(OWNER.id)
      expect(String(通知[0]?.["action"])).toBe("publish_tech")
      expect(String(通知[0]?.["title"])).toBe("站点技能已发布")
      expect(String(通知[0]?.["asset_name"])).toBe(名称)
    }),
  )
})

/**
 * FR-020 / 契约 §4：治理出口对三条站点技能错误码的映射。
 *
 * ⚠️ `site_id_conflict` 在发布阶段无法用静态表数据复现：迁移 0053 的部分唯一索引
 *    `asset_site_skill_active_site_id` 不允许两个活跃站点技能共存同一 `site_id`，
 *    因此冲突的真实入口是「非活跃 → 活跃」（作者 `submit_review`，T006 已测）与并发写
 *    （23505 兜底，T005 服务层已测）。发布出口这里钉的是错误翻译本身（409 + 业务码）。
 */
describe("029 · 治理台站点技能详情（T015 / FR-019）", () => {
  it.live("FR-019：按状态读取站点技能内容并经 parseSiteSkill 解析出 siteId、7 字段与正文", () =>
    Effect.gen(function* () {
      // 审核中 → pending/<id>/SKILL.md
      const 审核id = "asset-gov-site-detail-review"
      const 审核站点 = "site-detail-review"
      const 审核文档 = 站点技能文档(审核站点, "警综系统", "# 审核版\n第一步\n")
      // 已发布 → global/site-skills/<id>/SKILL.md
      const 发布id = "asset-gov-site-detail-published"
      const 发布站点 = "site-detail-published"
      const 发布文档 = 站点技能文档(发布站点, "资金查控", "# 发布版\n")
      // 草稿 → draft/<id>/SKILL.md
      const 草稿id = "asset-gov-site-detail-draft"
      const 草稿站点 = "site-detail-draft"
      const 草稿文档 = 站点技能文档(草稿站点, "草稿站点", "# 草稿版\n")
      // 迭代中未提交 pending → 回退到旧发布目录
      const 迭代id = "asset-gov-site-detail-iterating"
      const 迭代站点 = "site-detail-iterating"
      const 迭代文档 = 站点技能文档(迭代站点, "迭代旧版", "# 线上旧版\n")

      yield* Effect.promise(async () => {
        await insertAsset(pg!.db, 资产({ id: 审核id, name: "审核站点详情", status: "in_review", siteId: 审核站点 }))
        写技能文件(join(ASSETS_ROOT, "pending", 审核id), 审核文档)
        await insertAsset(
          pg!.db,
          资产({ id: 发布id, name: "发布站点详情", status: "published", siteId: 发布站点, publishedAt: 2_000 }),
        )
        写技能文件(join(ASSETS_ROOT, "global", "site-skills", 发布id), 发布文档)
        await insertAsset(pg!.db, 资产({ id: 草稿id, name: "草稿站点详情", status: "draft", siteId: 草稿站点 }))
        写技能文件(join(ASSETS_ROOT, "draft", 草稿id), 草稿文档)
        await insertAsset(
          pg!.db,
          资产({ id: 迭代id, name: "迭代站点详情", status: "iterating", siteId: 迭代站点, publishedAt: 2_000 }),
        )
        写技能文件(join(ASSETS_ROOT, "global", "site-skills", 迭代id), 迭代文档)
      })

      const 审核 = yield* get(EXPERT, detailUrl(审核id))
      expect(审核.status).toBe(200)
      const 审核体 = yield* json(SiteSkillDetailResponse, 审核)
      expect(审核体.siteId).toBe(审核站点)
      expect(审核体.id).toBe(审核站点)
      expect(审核体.name).toBe("警综系统")
      expect(审核体.entry_urls).toEqual(["https://example.test/login"])
      expect(审核体.page_fingerprint).toEqual(["text=登录"])
      expect(审核体.auth_signals).toEqual(["url:/login"])
      expect(审核体.forbidden).toEqual(["删除"])
      expect(审核体.writes).toEqual(["审批"])
      expect(审核体.body).toContain("# 审核版")
      expect(审核体.body).toContain("第一步")

      const 发布 = yield* get(ADMIN, detailUrl(发布id))
      expect(发布.status).toBe(200)
      expect((yield* json(SiteSkillDetailResponse, 发布)).body).toContain("# 发布版")

      const 草稿 = yield* get(EXPERT, detailUrl(草稿id))
      expect(草稿.status).toBe(200)
      expect((yield* json(SiteSkillDetailResponse, 草稿)).body).toContain("# 草稿版")

      const 迭代 = yield* get(EXPERT, detailUrl(迭代id))
      expect(迭代.status).toBe(200)
      expect((yield* json(SiteSkillDetailResponse, 迭代)).body).toContain("# 线上旧版")
    }))

  it.live("I2：详情内容超 64KiB 先按大小拒绝，不 readFile 读整份内容", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-detail-oversized"
      const siteId = "site-detail-oversized"
      const 文件 = join(ASSETS_ROOT, "pending", id, "SKILL.md")
      yield* Effect.promise(async () => {
        await insertAsset(pg!.db, 资产({ id, name: "超限站点详情", status: "in_review", siteId }))
        写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(siteId, "超限详情", "x".repeat(70_000)))
      })
      const spy = spyOn(fsPromises, "readFile")
      try {
        const 详情 = yield* get(EXPERT, detailUrl(id))
        expect(详情.status).toBe(400)
        const 体 = yield* json(ErrorResponse, 详情)
        expect(体.code).toBe("site_skill_invalid")
        expect(体.error).toContain("超过大小上限")
        expect(体.error.includes(ASSETS_ROOT)).toBe(false)
        expect(体.error).not.toContain("70000")
        expect(spy.mock.calls.some((args) => 路径文本(args[0]) === 文件)).toBe(false)
        expect(spy.mock.calls.some((args) => 路径文本(args[0]).includes("SKILL.md"))).toBe(false)
      } finally {
        spy.mockRestore()
      }
    }))

  it.live("FR-019：iterating 且 pending/ 新版本与发布目录旧版本并存 ⇒ 详情优先返回 pending 新正文", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-detail-iterating-pending"
      const siteId = "site-detail-iterating-pending"
      const 新文档 = 站点技能文档(siteId, "迭代新版", "# 待发布新版本\n")
      const 旧文档 = 站点技能文档(siteId, "迭代旧版", "# 线上旧版本\n")
      yield* Effect.promise(async () => {
        await insertAsset(
          pg!.db,
          资产({ id, name: "迭代优先站点", status: "iterating", siteId, publishedAt: 2_000 }),
        )
        写技能文件(join(ASSETS_ROOT, "pending", id), 新文档)
        写技能文件(join(ASSETS_ROOT, "global", "site-skills", id), 旧文档)
      })

      const 详情 = yield* get(EXPERT, detailUrl(id))
      expect(详情.status).toBe(200)
      const 体 = yield* json(SiteSkillDetailResponse, 详情)
      expect(体.name).toBe("迭代新版")
      expect(体.body).toContain("# 待发布新版本")
      expect(体.body).not.toContain("# 线上旧版本")
    }))

  it.live("FR-019：详情只读走治理 read 权限；未登录 401 / 无权限 403 / 非站点技能 400 / 不存在 404", () =>
    Effect.gen(function* () {
      const id = "asset-gov-site-detail-auth"
      const 站点 = "site-detail-auth"
      yield* Effect.promise(async () => {
        await insertAsset(pg!.db, 资产({ id, name: "权限站点详情", status: "in_review", siteId: 站点 }))
        写技能文件(join(ASSETS_ROOT, "pending", id), 站点技能文档(站点, "权限站点", "# 权限\n"))
        await insertAsset(
          pg!.db,
          资产({ id: "asset-gov-site-detail-skill", name: "普通技能", status: "in_review", type: "skill" }),
        )
      })

      expect((yield* get(null, detailUrl(id))).status).toBe(401)
      // OWNER 不是管理员且没有治理角色 ⇒ 治理 read 门拒绝（不是 404）。
      expect((yield* get(OWNER, detailUrl(id))).status).toBe(403)
      expect((yield* get(EXPERT, detailUrl(id))).status).toBe(200)
      expect((yield* get(ADMIN, detailUrl(id))).status).toBe(200)

      const 非站点 = yield* get(EXPERT, detailUrl("asset-gov-site-detail-skill"))
      expect(非站点.status).toBe(400)
      expect((yield* json(ErrorResponse, 非站点)).error).toContain("不是站点技能")

      const 不存在 = yield* get(EXPERT, detailUrl("asset-gov-site-detail-missing"))
      expect(不存在.status).toBe(404)
    }))

  it.live("FR-019：内容缺失 ⇒ 409；内容非法 / frontmatter id 不一致 ⇒ 400 site_skill_invalid", () =>
    Effect.gen(function* () {
      const 缺id = "asset-gov-site-detail-nofile"
      const 坏id = "asset-gov-site-detail-bad"
      const 错id = "asset-gov-site-detail-mismatch"
      yield* Effect.promise(async () => {
        await insertAsset(pg!.db, 资产({ id: 缺id, name: "缺文件", status: "in_review", siteId: "site-nofile" }))
        await insertAsset(pg!.db, 资产({ id: 坏id, name: "坏内容", status: "in_review", siteId: "site-bad" }))
        写技能文件(join(ASSETS_ROOT, "pending", 坏id), "---\nid: site-bad\nname: 缺字段\n---\n")
        await insertAsset(pg!.db, 资产({ id: 错id, name: "id 不一致", status: "in_review", siteId: "site-a" }))
        写技能文件(join(ASSETS_ROOT, "pending", 错id), 站点技能文档("site-b"))
      })

      const 缺失 = yield* get(EXPERT, detailUrl(缺id))
      expect(缺失.status).toBe(409)

      const 坏 = yield* get(EXPERT, detailUrl(坏id))
      expect(坏.status).toBe(400)
      const 坏体 = yield* json(ErrorResponse, 坏)
      expect(坏体.code).toBe("site_skill_invalid")
      expect(坏体.error).toContain("frontmatter 缺少字段")

      const 不一致 = yield* get(EXPERT, detailUrl(错id))
      expect(不一致.status).toBe(400)
      expect((yield* json(ErrorResponse, 不一致)).code).toBe("site_skill_invalid")
    }))

  it.live("FR-019：详情读取 SKILL.md 为符号链接 ⇒ 409，不回显目标内容/路径；offline/archived 目录可读", () =>
    Effect.gen(function* () {
      const 链接id = "asset-gov-site-detail-symlink"
      const 离线id = "asset-gov-site-detail-offline"
      const 归档id = "asset-gov-site-detail-archived"
      const 目标 = join(ASSETS_ROOT, "outside-detail-secret.md")
      yield* Effect.promise(async () => {
        writeFileSync(目标, 站点技能文档("site-secret", "外部目标", "# OUTSIDE-DETAIL-SECRET\n"), "utf8")
        await insertAsset(pg!.db, 资产({ id: 链接id, name: "链接详情", status: "in_review", siteId: "site-link-detail" }))
        const 链接目录 = join(ASSETS_ROOT, "pending", 链接id)
        mkdirSync(链接目录, { recursive: true })
        symlinkSync(目标, join(链接目录, "SKILL.md"), "file")

        await insertAsset(
          pg!.db,
          资产({ id: 离线id, name: "离线详情", status: "offline", siteId: "site-offline-detail", publishedAt: 2_000 }),
        )
        写技能文件(join(ASSETS_ROOT, "global", "site-skills", 离线id), 站点技能文档("site-offline-detail", "离线详情", "# 离线正文\n"))

        await insertAsset(
          pg!.db,
          资产({ id: 归档id, name: "归档详情", status: "archived", siteId: "site-archived-detail", archivedAt: 2_000 }),
        )
        写技能文件(join(ASSETS_ROOT, "archive", 归档id), 站点技能文档("site-archived-detail", "归档详情", "# 归档正文\n"))
      })

      const 链接 = yield* get(EXPERT, detailUrl(链接id))
      expect(链接.status).toBe(409)
      const 文本 = yield* Effect.promise(() => 链接.text())
      expect(文本.includes("OUTSIDE-DETAIL-SECRET")).toBe(false)
      expect(文本.includes(目标)).toBe(false)

      const 离线 = yield* get(EXPERT, detailUrl(离线id))
      expect(离线.status).toBe(200)
      expect((yield* json(SiteSkillDetailResponse, 离线)).body).toContain("# 离线正文")

      const 归档 = yield* get(EXPERT, detailUrl(归档id))
      expect(归档.status).toBe(200)
      expect((yield* json(SiteSkillDetailResponse, 归档)).body).toContain("# 归档正文")
    }))
})

describe("FR-020 · 治理出口站点技能错误码映射", () => {
  test("site_skill_invalid / site_id_conflict / site_id_immutable 映射为既有状态码 + 业务码", () => {
    const 用例 = [
      ["site_skill_invalid", 400],
      ["site_id_conflict", 409],
      ["site_id_immutable", 400],
    ] as const

    for (const [code, status] of 用例) {
      const mapped = 映射错误(new AssetTransitionError(code, `消息-${code}`))
      expect(mapped?.status).toBe(status)
      expect(mapped?.code).toBe(code)
      expect(mapped?.message).toBe(`消息-${code}`)
    }
  })
})
