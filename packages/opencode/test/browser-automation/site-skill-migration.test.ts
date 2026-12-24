/**
 * 029 T016 · 存量站点技能迁移导入验证（FR-022 / FR-023 / FR-024，US5）。
 *
 * 用**仓库里的真实存量文件** `skills/browser-automation/sites/pilot-system.md` 走一遍
 * 现有 HTTP 资产流程（草稿 → 提交 → 业务审核 → 技术发布），再经运行时 resolver 核对：
 * 1. FR-023：发布前草稿 / 审核期 / 待发布期仍由 legacy 旧文件兜底；技术发布后 `listSystems` /
 *    `getSiteSkill` / `loadSiteSkillDocument` 全部切到资产发布版本，内容与旧文件一致；
 *    `loadSiteSkillDocument` 返回 7 字段（`id` / `name` + 5 个列表字段），其中 5 个列表字段
 *    即 `_site_skill` 下发子集（派发接线由 `site-skill-mcp-wiring.test.ts` 覆盖）；
 * 2. FR-023：站点技能草稿不建普通项目 skill 链接，发布落 `global/site-skills/<assetId>`；
 * 3. FR-022：同 id 资产与旧文件并存时资产优先并记冲突告警（旧文件改版也不影响资产）；
 *    移除旧文件并关闭 `OPENHIVE_SITE_SKILL_LEGACY_FILES=0` 后仍只读资产版本；
 * 4. FR-022 / FR-023（T017）：迁移发布后按部署清理步骤关闭开关并移除旧 `sites/` 目录
 *    （保留通用 `browser-automation/SKILL.md` 与仓库模板）后，发布资产仍可读、legacy-only
 *    站点 id 从列表与读取面消失、零 legacy 告警；
 * 5. FR-023 / FR-024：通用系统技能 `browser-automation/SKILL.md` 既不进入站点技能列表 /
 *    读取面，也不受迁移影响（文件原样保留）。
 *
 * 真栈（真实 PG / 真实资产根 / 浏览器会话）未在本自动化环境执行，缺口表见
 * `docs/superpowers/specs/029-site-skill-asset/quickstart.md` §5 与 T016 报告。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { assetById } from "@opencode-ai/asset-service/asset"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { WorkspaceRoot } from "@opencode-ai/core/workspace-root"
import { UserIdentity } from "../../src/server/user-identity"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { parseSiteSkill } from "@/server/openhive/browser-site-skill"
import {
  createSiteSkillSource,
  type SiteSkillSourceWarning,
} from "@/server/openhive/browser-site-skill-source"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
setDefaultTimeout(60_000)
const SECRET = "m1i2g3r4a5t6e7s8i9t0e1a2s3s4e5t6"

const 管理员: TokenSubject = { id: "u-mig-admin", policeNo: "980001", name: "迁移管理员", isAdmin: true }
const 业务专家: TokenSubject = { id: "u-mig-expert", policeNo: "980002", name: "迁移业务专家", isAdmin: true }
const 普通用户: TokenSubject = { id: "u-mig-user", policeNo: "980003", name: "普通民警", isAdmin: false }

const 管理项目 = "p-migration"
const 站点ID = "pilot-system"
/** 普通民警与管理员不同部门：global 发布应对所有已登录用户可见（FR-015）。 */
const 普通读者 = { userId: 普通用户.id, department: "经侦支队" } as const

const 仓库根 = resolve(import.meta.dir, "..", "..", "..", "..")
const 仓库站点文件 = join(仓库根, "skills", "browser-automation", "sites", `${站点ID}.md`)
const 仓库通用技能文件 = join(仓库根, "skills", "browser-automation", "SKILL.md")
const 仓库站点原文 = readFileSync(仓库站点文件, "utf8")
const 仓库通用原文 = readFileSync(仓库通用技能文件, "utf8")

const 资产根 = mkdtempSync(join(tmpdir(), "openhive-mig-assets-"))
/** 配置里的原值。本机 `%TEMP%` 是 8.3 短名——出口自己会过 `canonicalRoot`。 */
const 原始沙箱根 = mkdtempSync(join(tmpdir(), "openhive-mig-ws-"))
const 沙箱根 = WorkspaceRoot.canonicalRoot(原始沙箱根)
const 数据根 = mkdtempSync(join(tmpdir(), "openhive-mig-data-"))
const restoreAssetsRoot = restorePoint({ OPENHIVE_ASSETS_ROOT: 资产根 })
const restoreWorkspaceRoot = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 原始沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
/** PGlite 夹具把多条连接汇进同一个 PG 会话；语句缓存是连接级的（同其它资产出口测试）。 */
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
/** 让默认 legacy 根落在 `<资产根>/system/skills`，不受运行机 env 泄漏影响。 */
const previousSystemSkillsRoot = process.env.OPENHIVE_SYSTEM_SKILLS_ROOT
const previousDataRoot = process.env.OPENHIVE_DATA_ROOT
process.env.OPENHIVE_SYSTEM_SKILLS_ROOT = ""
process.env.OPENHIVE_DATA_ROOT = 数据根

afterAll(restoreAssetsRoot)
afterAll(restoreWorkspaceRoot)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(() => {
  if (previousSystemSkillsRoot === undefined) delete process.env.OPENHIVE_SYSTEM_SKILLS_ROOT
  else process.env.OPENHIVE_SYSTEM_SKILLS_ROOT = previousSystemSkillsRoot
})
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
afterAll(async () => {
  await pg?.stop()
})

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)

  for (const subject of [管理员, 业务专家, 普通用户]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', ${
        subject.id === 管理员.id ? "科信支队" : subject.id === 业务专家.id ? "法制支队" : "经侦支队"
      }, '基座科室', ${1}, ${subject.isAdmin ? 1 : 0}, 'h', 0)
    `)
  }
  await pg.db.execute(sql`insert into auth.user_role (user_id, role_id) values (${管理员.id}, 'gov-system-admin')`)
  await pg.db.execute(sql`insert into auth.user_role (user_id, role_id) values (${业务专家.id}, 'gov-business-expert')`)
  await pg.db.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${管理项目}, ${管理员.id}, 'owner', 0)
  `)
})

beforeEach(async () => {
  if (pg === undefined) throw new Error("PGlite 还没起来")
  await pg.db.execute(sql`delete from auth.asset`)
  // 每个用例都从干净的 legacy 目录开始，避免上一条改过的旧文件串场。
  rmSync(join(资产根, "system"), { recursive: true, force: true })
})

afterEach(() => {
  rmSync(join(沙箱根, 管理员.id, 管理项目, "pilot-import"), { recursive: true, force: true })
})

const OPEN: Record<string, string | undefined> = { OPENHIVE_REQUIRE_USER_ID: "1", AUTH_JWT_SECRET: SECRET }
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
const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const 发 = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

const postJson = (subject: TokenSubject, url: string, body?: unknown) =>
  发(subject, url, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  })

const 草稿回包 = Schema.Struct({
  assetId: Schema.String,
  name: Schema.String,
  status: Schema.String,
  visibility: Schema.String,
})
const 提交回包 = Schema.Struct({ assetId: Schema.String, status: Schema.String, version: Schema.Number })
const 流转回包 = Schema.Struct({
  asset: Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    siteId: Schema.NullOr(Schema.String),
    status: Schema.String,
    visibility: Schema.String,
    version: Schema.Number,
  }),
})

const 读json = <A>(schema: Schema.Codec<A>, response: Response) =>
  Effect.gen(function* () {
    expect(response.headers.get("content-type") ?? "").toContain("application/json")
    return Schema.decodeUnknownSync(schema)(JSON.parse(yield* Effect.promise(() => response.text())))
  })

/** 把存量文件放到临时 legacy 默认目录：`<资产根>/system/skills/browser-automation/sites/<id>.md`。 */
function 写旧站点文件(content: string = 仓库站点原文, id: string = 站点ID): void {
  const dir = join(资产根, "system", "skills", "browser-automation", "sites")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.md`), content, "utf8")
}

/** 仅存在于旧目录、尚未迁移的站点技能（T017 清理后必须从运行时消失）。 */
const 旧独有站点ID = "legacy-only"
const 旧独有原文 = [
  "---",
  `id: ${旧独有站点ID}`,
  "name: 仅旧文件存在的站点",
  "entry_urls:",
  `  - https://${旧独有站点ID}.example.test/records`,
  "page_fingerprint:",
  "  - 标题含「旧站点」",
  "auth_signals:",
  "  - 出现登录表单",
  "forbidden:",
  "  - 删除按钮",
  "writes:",
  '  - 按钮「保存」→ save_record',
  "---",
  "",
  "# 仅旧文件站点",
  "",
  "> 未迁移的存量站点，清理后应不可见。",
  "",
].join("\n")

/** 通用系统技能放在 `<legacy>/browser-automation/SKILL.md`（不属于 sites/）。 */
function 写通用系统技能(content: string = 仓库通用原文): void {
  const dir = join(资产根, "system", "skills", "browser-automation")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), content, "utf8")
}

function 收集告警(): { readonly warnings: SiteSkillSourceWarning[]; readonly log: (w: SiteSkillSourceWarning) => void } {
  const warnings: SiteSkillSourceWarning[] = []
  return { warnings, log: (warning) => warnings.push(warning) }
}

/** 默认 legacy 根 + 默认开关（未设 = 开）；显式 `switchValue` 可关。 */
function 来源(collector: ReturnType<typeof 收集告警>, switchValue?: string) {
  const env: Record<string, string | undefined> = { OPENHIVE_ASSETS_ROOT: 资产根 }
  if (switchValue !== undefined) env.OPENHIVE_SITE_SKILL_LEGACY_FILES = switchValue
  return createSiteSkillSource({ db: pg!.db, assetsRoot: 资产根, env, log: collector.log })
}

/** 把仓库 `pilot-system.md` 复制进管理员项目目录，模拟运维从存量目录取文件导入。 */
function 准备导入源(): string {
  const dir = join(沙箱根, 管理员.id, 管理项目, "pilot-import")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), 仓库站点原文, "utf8")
  return "pilot-import"
}

/** 走真实 HTTP 资产流程：草稿 → 提交 → 业务审核 → 技术发布（global）。 */
function 导入发布(skillPath: string) {
  return Effect.gen(function* () {
    const 草稿响应 = yield* postJson(管理员, "/openhive/assets/draft", {
      type: "site_skill",
      projectId: 管理项目,
      skillPath,
      name: "试点业务系统（脱敏示例）",
      description: "029 T016 存量迁移导入",
      category: "intelligence",
      visibility: "global",
    })
    expect(草稿响应.status).toBe(200)
    const 草稿 = yield* 读json(草稿回包, 草稿响应)
    expect(草稿.status).toBe("draft")

    const 提交响应 = yield* 发(管理员, `/openhive/assets/${草稿.assetId}/submit`, { method: "POST" })
    expect(提交响应.status).toBe(200)
    const 提交 = yield* 读json(提交回包, 提交响应)
    expect(提交.status).toBe("in_review")

    const 审核响应 = yield* postJson(业务专家, `/openhive/governance/assets/${草稿.assetId}/transition`, {
      action: "approve_business",
    })
    expect(审核响应.status).toBe(200)
    const 审核 = yield* 读json(流转回包, 审核响应)
    expect(审核.asset.status).toBe("pending_tech")

    const 发布响应 = yield* postJson(管理员, `/openhive/governance/assets/${草稿.assetId}/transition`, {
      action: "publish_tech",
      visibility: "global",
    })
    expect(发布响应.status).toBe(200)
    const 发布 = yield* 读json(流转回包, 发布响应)
    expect(发布.asset.type).toBe("site_skill")
    expect(发布.asset.siteId).toBe(站点ID)
    expect(发布.asset.status).toBe("published")
    expect(发布.asset.visibility).toBe("global")
    return 草稿.assetId
  })
}

const 站点解析 = parseSiteSkill(仓库站点原文)
if (!站点解析.ok) throw new Error(`仓库存量文件解析失败：${站点解析.message}`)
const 旧文件摘要 = 站点解析.skill

describe("029 T016 · 存量站点技能迁移导入（FR-022 / FR-023 / FR-024）", () => {
  it.live("FR-023：存量 pilot-system.md 经草稿→提交→业务审核→技术发布导入，发布前后运行时可读且发布后切到资产版", () =>
    Effect.gen(function* () {
      写旧站点文件()
      写通用系统技能()
      const collector = 收集告警()
      const source = 来源(collector)

      // 迁移前：运行时只靠 legacy 旧文件提供 pilot-system（并记 legacy 来源告警）。
      const 迁移前列表 = yield* Effect.promise(() => source.listSystems(普通读者))
      expect(迁移前列表).toEqual({
        ok: true,
        systems: [{ id: 站点ID, name: 旧文件摘要.name }],
      })
      const 迁移前读取 = yield* Effect.promise(() => source.getSiteSkill(普通读者, 站点ID))
      expect(迁移前读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })
      expect(collector.warnings.some((w) => w.code === "site_skill_legacy_fallback" && w.siteId === 站点ID)).toBe(true)

      // 草稿：库里有 site_skill 行与 draft 副本，但不建普通项目 skill 链接（FR-010 / FR-023）。
      const skillPath = 准备导入源()
      const 草稿响应 = yield* postJson(管理员, "/openhive/assets/draft", {
        type: "site_skill",
        projectId: 管理项目,
        skillPath,
        name: "试点业务系统（脱敏示例）",
        description: "029 T016 存量迁移导入",
        category: "intelligence",
        visibility: "global",
      })
      expect(草稿响应.status).toBe(200)
      const 草稿 = yield* 读json(草稿回包, 草稿响应)
      const assetId = 草稿.assetId
      const 草稿行 = yield* Effect.promise(() => assetById(pg!.db, assetId))
      expect(草稿行?.type).toBe("site_skill")
      expect(草稿行?.siteId).toBe(站点ID)
      expect(草稿行?.status).toBe("draft")
      expect(readFileSync(join(资产根, "draft", assetId, "SKILL.md"), "utf8")).toBe(仓库站点原文)
      expect(existsSync(join(沙箱根, 管理员.id, 管理项目, ".opencode", "skill", assetId))).toBe(false)

      // 草稿未发布：运行时仍回退旧文件（直到发布后才切换）。
      const 草稿期读取 = yield* Effect.promise(() => source.getSiteSkill(普通读者, 站点ID))
      expect(草稿期读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })

      // 提交审核 → 业务审核 → 技术发布。
      const 提交响应 = yield* 发(管理员, `/openhive/assets/${assetId}/submit`, { method: "POST" })
      expect(提交响应.status).toBe(200)
      const 提交 = yield* 读json(提交回包, 提交响应)
      expect(提交).toEqual({ assetId, status: "in_review", version: 1 })
      const 审核期读取 = yield* Effect.promise(() => source.getSiteSkill(普通读者, 站点ID))
      expect(审核期读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })

      const 审核响应 = yield* postJson(业务专家, `/openhive/governance/assets/${assetId}/transition`, {
        action: "approve_business",
      })
      expect(审核响应.status).toBe(200)
      const 审核 = yield* 读json(流转回包, 审核响应)
      expect(审核.asset.status).toBe("pending_tech")
      const 待发布期读取 = yield* Effect.promise(() => source.getSiteSkill(普通读者, 站点ID))
      expect(待发布期读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })

      const 发布响应 = yield* postJson(管理员, `/openhive/governance/assets/${assetId}/transition`, {
        action: "publish_tech",
        visibility: "global",
      })
      expect(发布响应.status).toBe(200)
      const 发布 = yield* 读json(流转回包, 发布响应)
      expect(发布.asset.status).toBe("published")
      expect(发布.asset.siteId).toBe(站点ID)
      expect(readFileSync(join(资产根, "global", "site-skills", assetId, "SKILL.md"), "utf8")).toBe(仓库站点原文)
      expect(existsSync(join(资产根, "pending", assetId))).toBe(false)

      // 发布后：list / get / load 都来自资产发布版本，与旧文件原文一致；load 的 7 字段含 _site_skill 的 5 字段子集。
      const 发布后collector = 收集告警()
      const 发布后source = 来源(发布后collector)
      const 发布后列表 = yield* Effect.promise(() => 发布后source.listSystems(普通读者))
      expect(发布后列表).toEqual({
        ok: true,
        systems: [{ id: 站点ID, name: 旧文件摘要.name }],
      })
      const 发布后读取 = yield* Effect.promise(() => 发布后source.getSiteSkill(普通读者, 站点ID))
      expect(发布后读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })
      const 发布后文档 = yield* Effect.promise(() => 发布后source.loadSiteSkillDocument(普通读者, 站点ID))
      expect(发布后文档).toEqual({
        ok: true,
        system: 站点ID,
        skill: {
          id: 旧文件摘要.id,
          name: 旧文件摘要.name,
          entry_urls: [...旧文件摘要.entry_urls],
          page_fingerprint: [...旧文件摘要.page_fingerprint],
          auth_signals: [...旧文件摘要.auth_signals],
          forbidden: [...旧文件摘要.forbidden],
          writes: [...旧文件摘要.writes],
        },
      })
      // 旧文件仍存在 ⇒ 磁盘冲突被记录（资产优先），且不再记 fallback。
      expect(
        发布后collector.warnings.some(
          (w) => w.code === "site_skill_legacy_conflict" && w.assetId === assetId && w.siteId === 站点ID,
        ),
      ).toBe(true)
      expect(发布后collector.warnings.some((w) => w.code === "site_skill_legacy_fallback" && w.siteId === 站点ID)).toBe(
        false,
      )
    }),
  )

  it.live("FR-022：同 id 资产优先于改版后的旧文件；删除旧文件并关闭 legacy 开关后仍只读资产版本", () =>
    Effect.gen(function* () {
      写旧站点文件()
      const assetId = yield* 导入发布(准备导入源())

      // 旧文件改成“另一版”（name 与正文都不同）：资产必须仍然优先，并每次调用记冲突告警。
      const 旧文件改版 = 仓库站点原文.replace(`name: ${旧文件摘要.name}`, "name: 旧文件改版名称").replace(
        "# 试点业务系统（pilot-system）",
        "# 旧文件改版正文",
      )
      expect(旧文件改版).not.toBe(仓库站点原文)
      写旧站点文件(旧文件改版)

      const 冲突收集 = 收集告警()
      const 冲突来源 = 来源(冲突收集)
      const 列表 = yield* Effect.promise(() => 冲突来源.listSystems(普通读者))
      expect(列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      const 读取 = yield* Effect.promise(() => 冲突来源.getSiteSkill(普通读者, 站点ID))
      expect(读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })
      const 文档 = yield* Effect.promise(() => 冲突来源.loadSiteSkillDocument(普通读者, 站点ID))
      expect(文档.ok).toBe(true)
      if (文档.ok) {
        expect(文档.skill).toEqual({
          id: 旧文件摘要.id,
          name: 旧文件摘要.name,
          entry_urls: [...旧文件摘要.entry_urls],
          page_fingerprint: [...旧文件摘要.page_fingerprint],
          auth_signals: [...旧文件摘要.auth_signals],
          forbidden: [...旧文件摘要.forbidden],
          writes: [...旧文件摘要.writes],
        })
      }
      expect(
        冲突收集.warnings.some(
          (w) => w.code === "site_skill_legacy_conflict" && w.assetId === assetId && w.siteId === 站点ID,
        ),
      ).toBe(true)

      // 关闭 legacy 回退：即使改版旧文件仍在，也只读资产版本且不再探测/告警旧文件。
      const 关Switch收集 = 收集告警()
      const 关Switch来源 = 来源(关Switch收集, "0")
      const 关开关列表 = yield* Effect.promise(() => 关Switch来源.listSystems(普通读者))
      expect(关开关列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      const 关开关读取 = yield* Effect.promise(() => 关Switch来源.getSiteSkill(普通读者, 站点ID))
      expect(关开关读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })
      expect(关Switch收集.warnings).toEqual([])

      // 再移除旧文件：同一开关与结果仍然只读资产版本。
      rmSync(join(资产根, "system"), { recursive: true, force: true })
      const 移除后收集 = 收集告警()
      const 移除后来源 = 来源(移除后收集, "0")
      const 移除后列表 = yield* Effect.promise(() => 移除后来源.listSystems(普通读者))
      expect(移除后列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      const 移除后读取 = yield* Effect.promise(() => 移除后来源.getSiteSkill(普通读者, 站点ID))
      expect(移除后读取).toEqual({ ok: true, system: 站点ID, content: 仓库站点原文 })
      const 移除后文档 = yield* Effect.promise(() => 移除后来源.loadSiteSkillDocument(普通读者, 站点ID))
      expect(移除后文档.ok).toBe(true)
      expect(移除后收集.warnings).toEqual([])
    }),
  )

  it.live("FR-022 / FR-023：迁移发布后关闭 legacy 开关并移除旧 sites 目录，发布资产仍可读而 legacy-only 站点消失", () =>
    Effect.gen(function* () {
      const sites目录 = join(资产根, "system", "skills", "browser-automation", "sites")
      写旧站点文件()
      写旧站点文件(旧独有原文, 旧独有站点ID)
      写通用系统技能()
      const genericFile = join(资产根, "system", "skills", "browser-automation", "SKILL.md")
      expect(readFileSync(genericFile, "utf8")).toBe(仓库通用原文)

      // 迁移前（开关默认开）：两个旧文件站点都能列出/读取，legacy-only 仅靠旧文件服务。
      const 迁移前收集 = 收集告警()
      const 迁移前来源 = 来源(迁移前收集)
      const 迁移前列表 = yield* Effect.promise(() => 迁移前来源.listSystems(普通读者))
      expect(迁移前列表).toEqual({
        ok: true,
        systems: [
          { id: 旧独有站点ID, name: "仅旧文件存在的站点" },
          { id: 站点ID, name: 旧文件摘要.name },
        ],
      })
      expect(yield* Effect.promise(() => 迁移前来源.getSiteSkill(普通读者, 旧独有站点ID))).toEqual({
        ok: true,
        system: 旧独有站点ID,
        content: 旧独有原文,
      })
      expect(
        迁移前收集.warnings.some((w) => w.code === "site_skill_legacy_fallback" && w.siteId === 旧独有站点ID),
      ).toBe(true)

      // 导入并发布 pilot-system（复用 §5.1 的真实 HTTP 资产流程）。
      const assetId = yield* 导入发布(准备导入源())

      // 发布后、清理前：资产优先（冲突告警），尚未迁移的 legacy-only 仍由旧文件兜底。
      const 发布后收集 = 收集告警()
      const 发布后来源 = 来源(发布后收集)
      expect(yield* Effect.promise(() => 发布后来源.listSystems(普通读者))).toEqual({
        ok: true,
        systems: [
          { id: 旧独有站点ID, name: "仅旧文件存在的站点" },
          { id: 站点ID, name: 旧文件摘要.name },
        ],
      })
      expect(
        发布后收集.warnings.some(
          (w) => w.code === "site_skill_legacy_conflict" && w.assetId === assetId && w.siteId === 站点ID,
        ),
      ).toBe(true)
      expect(
        发布后收集.warnings.some((w) => w.code === "site_skill_legacy_fallback" && w.siteId === 旧独有站点ID),
      ).toBe(true)

      // 清理步骤 1：关闭开关（旧文件此时仍在）→ 运行时只读资产库，legacy-only 消失且不再探测旧目录。
      const 关开关收集 = 收集告警()
      const 关开关来源 = 来源(关开关收集, "0")
      const 关开关列表 = yield* Effect.promise(() => 关开关来源.listSystems(普通读者))
      expect(关开关列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      expect(yield* Effect.promise(() => 关开关来源.getSiteSkill(普通读者, 站点ID))).toEqual({
        ok: true,
        system: 站点ID,
        content: 仓库站点原文,
      })
      expect(
        yield* Effect.promise(() => 关开关来源.getSiteSkill(普通读者, 旧独有站点ID)),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      expect(
        yield* Effect.promise(() => 关开关来源.loadSiteSkillDocument(普通读者, 旧独有站点ID)),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      expect(关开关收集.warnings).toEqual([])

      // 清理步骤 2：移除旧 sites/ 目录（仅删 sites 子目录，通用 SKILL.md 保留）。
      rmSync(sites目录, { recursive: true, force: true })
      expect(existsSync(sites目录)).toBe(false)
      expect(readFileSync(genericFile, "utf8")).toBe(仓库通用原文)

      const 清理后收集 = 收集告警()
      const 清理后来源 = 来源(清理后收集, "0")
      const 清理后列表 = yield* Effect.promise(() => 清理后来源.listSystems(普通读者))
      expect(清理后列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      expect(yield* Effect.promise(() => 清理后来源.getSiteSkill(普通读者, 站点ID))).toEqual({
        ok: true,
        system: 站点ID,
        content: 仓库站点原文,
      })
      expect(yield* Effect.promise(() => 清理后来源.loadSiteSkillDocument(普通读者, 站点ID))).toEqual({
        ok: true,
        system: 站点ID,
        skill: {
          id: 旧文件摘要.id,
          name: 旧文件摘要.name,
          entry_urls: [...旧文件摘要.entry_urls],
          page_fingerprint: [...旧文件摘要.page_fingerprint],
          auth_signals: [...旧文件摘要.auth_signals],
          forbidden: [...旧文件摘要.forbidden],
          writes: [...旧文件摘要.writes],
        },
      })
      expect(
        yield* Effect.promise(() => 清理后来源.getSiteSkill(普通读者, 旧独有站点ID)),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      expect(
        yield* Effect.promise(() => 清理后来源.loadSiteSkillDocument(普通读者, 旧独有站点ID)),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      // 通用系统技能仍未进入站点技能面；仓库模板（导入来源）仍在。
      expect(
        yield* Effect.promise(() => 清理后来源.getSiteSkill(普通读者, "browser-automation")),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      expect(readFileSync(仓库站点文件, "utf8")).toBe(仓库站点原文)
      expect(清理后收集.warnings).toEqual([])
    }),
  )

  it.live("FR-023 / FR-024：通用系统技能 browser-automation/SKILL.md 不列入站点技能、不可当站点技能读取，迁移后原样保留", () =>
    Effect.gen(function* () {
      写旧站点文件()
      写通用系统技能()
      const genericFile = join(资产根, "system", "skills", "browser-automation", "SKILL.md")
      expect(readFileSync(genericFile, "utf8")).toBe(仓库通用原文)

      const collector = 收集告警()
      const source = 来源(collector)
      const 迁移前列表 = yield* Effect.promise(() => source.listSystems(普通读者))
      expect(迁移前列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      // 通用技能名 / 文件名都不是站点技能 id：列表不能出现、get / load 也不能读到。
      expect(
        yield* Effect.promise(() => source.getSiteSkill(普通读者, "browser-automation")),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
      expect(
        yield* Effect.promise(() => source.loadSiteSkillDocument(普通读者, "browser-automation")),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })

      // 迁移 pilot-system 后：列表仍只有 pilot-system（通用技能不因迁移进列表），通用文件字节不变。
      yield* 导入发布(准备导入源())
      const 迁移后collector = 收集告警()
      const 迁移后source = 来源(迁移后collector)
      const 迁移后列表 = yield* Effect.promise(() => 迁移后source.listSystems(普通读者))
      expect(迁移后列表).toEqual({ ok: true, systems: [{ id: 站点ID, name: 旧文件摘要.name }] })
      expect(readFileSync(genericFile, "utf8")).toBe(仓库通用原文)
      expect(readFileSync(仓库通用技能文件, "utf8")).toBe(仓库通用原文)
      expect(
        yield* Effect.promise(() => 迁移后source.getSiteSkill(普通读者, "browser-automation")),
      ).toMatchObject({ ok: false, code: "site_skill_not_found" })
    }),
  )
})
