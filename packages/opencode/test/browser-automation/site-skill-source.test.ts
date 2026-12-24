/**
 * 029 T009 · 站点技能资产来源核心（FR-012 / FR-013 / FR-014 / FR-016 / FR-017）。
 *
 * 钉住运行时 resolver 的五件事（PGlite + 临时资产根）：
 * 1. FR-012：`listSystems` 只列 `type='site_skill' AND status IN ('published','iterating')`
 *    且当前用户可读的资产；`draft/in_review/pending_tech/offline/archived`、普通 skill、
 *    不可见部门资产一律不出现；
 * 2. FR-013：`getSiteSkill` 与列表同判据；不存在 / 不可见 / 状态不可用统一
 *    `site_skill_not_found`，非法输入仍是 `bad_input`（沿用 legacy 的 trim 语义）；
 * 3. FR-014：`listSystems` / `getSiteSkill` / `loadSiteSkillDocument` 共用同一解析器与
 *    可见性判据，`loadSiteSkillDocument` 只回站点技能固定字段（不含正文）；
 * 4. FR-016：不缓存——`iterating` 继续读旧发布版本，`publish_iteration` 后下一次调用读到
 *    新版本，`abort_iteration` 保持旧版本，下线 / 归档下一次调用立即不可见；
 * 5. FR-017：发布文件缺失 / 内容非法 / frontmatter id 与 `site_id` 不一致时告警并隔离：
 *    列表跳过，读取返回 `site_skill_invalid`，不拖垮其它系统。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { insertAsset } from "@opencode-ai/asset-service/asset"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import { transitionAsset } from "@opencode-ai/asset-service/service"
import type { SiteSkillGate } from "@opencode-ai/asset-service/site-skill-gate"
import {
  iterationWorkspaceDirectory,
  iterationWorkspaceRelative,
  publishDirectory,
} from "@opencode-ai/asset-service/storage"
import { migrate } from "@opencode-ai/auth/migrate"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import {
  createSiteSkillSource,
  type SiteSkillSourceWarning,
} from "@/server/openhive/browser-site-skill-source"
import { parseSiteSkill } from "@/server/openhive/browser-site-skill"

setDefaultTimeout(60_000)

const 作者 = { userId: "u-ss-owner", department: "经侦支队" } as const
const 同部门 = { userId: "u-ss-same", department: "经侦支队" } as const
const 异部门 = { userId: "u-ss-other", department: "刑侦支队" } as const
const 管理员 = { userId: "u-ss-admin", department: "科信支队" } as const

const 项目 = "p-ss"
const 资产根们: string[] = []
let pg: ProductionDb | undefined

function 资产根(): string {
  const root = mkdtempSync(join(tmpdir(), "openhive-site-source-"))
  资产根们.push(root)
  return root
}

function 数据库(): ProductionDb["db"] {
  if (pg === undefined) throw new Error("PGlite 还没起来")
  return pg.db
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const user of [作者, 同部门, 异部门, 管理员]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
      values (${user.userId}, ${`9${user.userId}`}, ${user.userId}, 'x', 'x', '测试单位', ${user.department}, '测试科室', 0, 'h', 0)
    `)
  }
})

beforeEach(async () => {
  const db = 数据库()
  await db.execute(sql`delete from auth.role_resource`)
  await db.execute(sql`delete from auth.user_role`)
  await db.execute(sql`delete from auth.role`)
  await db.execute(sql`delete from auth.asset`)
})

afterEach(() => {
  for (const root of 资产根们.splice(0)) rmSync(root, { recursive: true, force: true })
})

afterAll(async () => {
  await pg?.stop()
})

/** 站点技能 7 字段 frontmatter + 自由正文；正文原样保留。 */
function 站点文档(
  id: string,
  name: string,
  body = "# 字段语义对照\n\n正文自由",
): string {
  return [
    "---",
    `id: ${id}`,
    `name: ${name}`,
    "entry_urls:",
    `  - https://${id}.example.test/records`,
    "page_fingerprint:",
    `  - 标题含「${name}」`,
    "auth_signals:",
    "  - 出现登录表单",
    "forbidden:",
    "  - 删除按钮",
    "writes:",
    '  - 按钮「保存」→ save_record',
    "---",
    "",
    body,
    "",
  ].join("\n")
}

function 元数据(
  over: Partial<AssetMetadata> & Pick<AssetMetadata, "id" | "status" | "siteId">,
): AssetMetadata {
  return {
    name: `资产 ${over.id}`,
    type: "site_skill",
    description: "T009 夹具",
    summary: "",
    precautions: "",
    icon: "skill",
    category: "intelligence",
    tags: [],
    ownerId: 作者.userId,
    ownerName: 作者.userId,
    department: "经侦支队",
    visibility: "global",
    version: 1,
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    publishedAt: 1_500,
    archivedAt: null,
    iterationNote: "",
    iterationWorkspace: null,
    ...over,
  }
}

async function 建资产(root: string, asset: AssetMetadata, content?: string): Promise<void> {
  await insertAsset(数据库(), asset)
  if (content !== undefined) 写发布文件(root, asset, content)
}

/** 把内容写到该资产按 `publishDirectory` 算出的发布目录（含 personal 会抛出，由用例避免）。 */
function 写发布文件(root: string, asset: AssetMetadata, content: string): void {
  const dir = publishDirectory(
    root,
    "site_skill",
    { visibility: asset.visibility, department: asset.department },
    asset.id,
  )
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), content, "utf8")
}

interface 告警收集器 {
  readonly warnings: SiteSkillSourceWarning[]
  readonly log: (warning: SiteSkillSourceWarning) => void
}

function 收集告警(): 告警收集器 {
  const warnings: SiteSkillSourceWarning[] = []
  return { warnings, log: (warning) => warnings.push(warning) }
}

function 来源(root: string, log?: (warning: SiteSkillSourceWarning) => void) {
  return createSiteSkillSource({ db: 数据库(), assetsRoot: root, log })
}

function 过闸(siteId: string): SiteSkillGate {
  return {
    async inspect() {
      return { ok: true, siteId }
    },
  }
}

describe("029 T009 · 站点技能资产来源（SiteSkillSource）", () => {
  test("FR-012：listSystems 只列可读的 published/iterating 站点技能，按 system id 排序", async () => {
    const root = 资产根()
    const 站点状态 = ["draft", "in_review", "pending_tech", "offline", "archived"] as const
    await 建资产(root, 元数据({ id: "asset-pub", siteId: "site-pub", status: "published" }), 站点文档("site-pub", "已发布站点"))
    await 建资产(root, 元数据({ id: "asset-iter", siteId: "site-iterating", status: "iterating" }), 站点文档("site-iterating", "迭代中旧版"))
    // 非活跃状态都放一份合法发布文件：如果只靠「文件缺失」才被排除，状态过滤就是假绿。
    for (const status of 站点状态) {
      await 建资产(
        root,
        {
          ...元数据({ id: `asset-${status}`, siteId: `site-${status}`, status }),
          name: `资产显示名-${status}`,
        },
        站点文档(`site-${status}`, `不应出现-${status}`),
      )
    }
    await 建资产(root, 元数据({ id: "asset-dept-jz", siteId: "site-dept-jz", status: "published", visibility: "department", department: "经侦支队" }), 站点文档("site-dept-jz", "经侦站点"))
    await 建资产(root, 元数据({ id: "asset-dept-xz", siteId: "site-dept-xz", status: "published", visibility: "department", department: "刑侦支队" }), 站点文档("site-dept-xz", "刑侦站点"))
    // 普通 skill：夹具故意把合法站点文档放到 site-skills 路径，并绕过应用层校验回填
    // 与内容一致的 site_id——缺 `type='site_skill'` 过滤时它就会入列（否则会因 site_id
    // 为空被 loadCandidate 跳过，type 过滤就测不到）。
    await 建资产(
      root,
      {
        ...元数据({ id: "asset-skill", siteId: null, status: "published" }),
        type: "skill",
      },
      站点文档("site-skill", "普通技能不应出现"),
    )
    await 数据库().execute(sql`update auth.asset set site_id = 'site-skill' where id = 'asset-skill'`)

    // env 路径：资产根可由 OPENHIVE_ASSETS_ROOT 提供。
    const 收集 = 收集告警()
    const source = createSiteSkillSource({
      db: 数据库(),
      env: { OPENHIVE_ASSETS_ROOT: root },
      log: 收集.log,
    })
    const 同部门结果 = await source.listSystems(同部门)
    expect(同部门结果.ok).toBe(true)
    if (!同部门结果.ok) return
    expect(同部门结果.systems).toEqual([
      { id: "site-dept-jz", name: "经侦站点" },
      { id: "site-iterating", name: "迭代中旧版" },
      { id: "site-pub", name: "已发布站点" },
    ])
    expect(收集.warnings).toEqual([])

    // 作者本人：草稿/审核中/待发布虽可读，仍必须被状态过滤挡掉；部门资产作者也可读。
    const 作者结果 = await source.listSystems(作者)
    expect(作者结果.ok).toBe(true)
    if (!作者结果.ok) return
    expect(作者结果.systems.map((item) => item.id)).toEqual([
      "site-dept-jz",
      "site-dept-xz",
      "site-iterating",
      "site-pub",
    ])
    expect(收集.warnings).toEqual([])

    // 异部门看不到经侦部门资产（site-dept-jz），但能看到自己刑侦部门的站点与 global 项。
    const 异部门结果 = await source.listSystems(异部门)
    expect(异部门结果.ok).toBe(true)
    if (!异部门结果.ok) return
    expect(异部门结果.systems.map((item) => item.id)).toEqual([
      "site-dept-xz",
      "site-iterating",
      "site-pub",
    ])
  })

  test("FR-013：getSiteSkill 对不存在/不可见/状态不可用统一 site_skill_not_found，非法输入 bad_input", async () => {
    const root = 资产根()
    await 建资产(root, 元数据({ id: "asset-visible", siteId: "site-visible", status: "published" }), 站点文档("site-visible", "可见站点"))
    await 建资产(root, 元数据({ id: "asset-dept", siteId: "site-dept", status: "published", visibility: "department", department: "经侦支队" }), 站点文档("site-dept", "经侦站点"))
    await 建资产(root, 元数据({ id: "asset-offline", siteId: "site-offline", status: "offline" }), 站点文档("site-offline", "下线站点"))
    const source = 来源(root)

    const 可见 = await source.getSiteSkill(同部门, "site-visible")
    expect(可见.ok).toBe(true)
    if (可见.ok) {
      expect(可见.system).toBe("site-visible")
      expect(可见.content).toBe(站点文档("site-visible", "可见站点"))
    }
    // 输入 trim 后合法即可读（沿用 legacy 口径）。
    const 带空白 = await source.getSiteSkill(同部门, "  site-visible  ")
    expect(带空白.ok).toBe(true)
    if (带空白.ok) expect(带空白.system).toBe("site-visible")

    const 不存在 = await source.getSiteSkill(同部门, "site-ghost")
    expect(不存在.ok).toBe(false)
    if (!不存在.ok) {
      expect(不存在.code).toBe("site_skill_not_found")
      expect(不存在.message).toBe("未找到系统站点技能：site-ghost")
    }

    const 下线 = await source.getSiteSkill(同部门, "site-offline")
    expect(下线.ok).toBe(false)
    if (!下线.ok) expect(下线.code).toBe("site_skill_not_found")

    // 异部门读经侦部门资产：与「真的不存在」同样的 code/消息形状，不泄露存在性。
    const 越权 = await source.getSiteSkill(异部门, "site-dept")
    expect(越权.ok).toBe(false)
    if (!越权.ok) {
      expect(越权.code).toBe("site_skill_not_found")
      expect(越权.message).toBe("未找到系统站点技能：site-dept")
    }
    const 越权对照 = await source.getSiteSkill(异部门, "site-dept-no-such")
    expect(越权对照.ok).toBe(false)
    if (!越权对照.ok) {
      expect(越权对照.code).toBe("site_skill_not_found")
      expect(越权对照.message).toBe("未找到系统站点技能：site-dept-no-such")
    }

    for (const bad of ["Bad ID", "", "  ", "../site-visible", 42, null]) {
      const result = await source.getSiteSkill(同部门, bad)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe("bad_input")
      const loaded = await source.loadSiteSkillDocument(同部门, bad)
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) expect(loaded.code).toBe("bad_input")
    }

    const 加载越权 = await source.loadSiteSkillDocument(异部门, "site-dept")
    expect(加载越权.ok).toBe(false)
    if (!加载越权.ok) expect(加载越权.code).toBe("site_skill_not_found")
    const 加载下线 = await source.loadSiteSkillDocument(同部门, "site-offline")
    expect(加载下线.ok).toBe(false)
    if (!加载下线.ok) expect(加载下线.code).toBe("site_skill_not_found")
  })

  test("FR-014：list/get/load 共用同一判据，load 只回固定字段且与原文解析一致", async () => {
    const root = 资产根()
    const 全局文档 = 站点文档("site-global", "全局站点", "# 全局正文\n")
    const 部门文档 = 站点文档("site-dept", "部门站点", "# 部门正文\n")
    await 建资产(root, 元数据({ id: "asset-global", siteId: "site-global", status: "published" }), 全局文档)
    await 建资产(root, 元数据({ id: "asset-dept", siteId: "site-dept", status: "published", visibility: "department", department: "经侦支队" }), 部门文档)
    const source = 来源(root)

    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (!列表.ok) return
    expect(列表.systems.map((item) => item.id)).toEqual(["site-dept", "site-global"])

    for (const expected of 列表.systems) {
      const 原文 = expected.id === "site-global" ? 全局文档 : 部门文档
      const 读取 = await source.getSiteSkill(同部门, expected.id)
      expect(读取.ok).toBe(true)
      if (!读取.ok) continue
      expect(读取.system).toBe(expected.id)
      expect(读取.content).toBe(原文)

      const 加载 = await source.loadSiteSkillDocument(同部门, expected.id)
      expect(加载.ok).toBe(true)
      if (!加载.ok) continue
      expect(加载.system).toBe(expected.id)
      expect(加载.skill.id).toBe(expected.id)
      expect(加载.skill.name).toBe(expected.name)
      // 与同一解析器复核原文的结果逐字段一致。
      const 解析 = parseSiteSkill(原文, expected.id)
      expect(解析.ok).toBe(true)
      if (解析.ok) expect(加载.skill).toEqual(解析.skill)
      // 返回形状不含正文 / 额外字段（下发给桥的 5 个字段 + id/name 来源固定）。
      expect(Object.keys(加载.skill).sort()).toEqual([
        "auth_signals",
        "entry_urls",
        "forbidden",
        "id",
        "name",
        "page_fingerprint",
        "writes",
      ])
      expect("content" in 加载).toBe(false)
      expect("body" in 加载.skill).toBe(false)
    }

    // 三种读法使用同一可见性判据：异部门 list 不含部门项，get/load 同 id 均未找到。
    const 异列表 = await source.listSystems(异部门)
    expect(异列表.ok).toBe(true)
    if (异列表.ok) expect(异列表.systems.map((item) => item.id)).toEqual(["site-global"])
    const 异读取 = await source.getSiteSkill(异部门, "site-dept")
    expect(异读取.ok).toBe(false)
    if (!异读取.ok) expect(异读取.code).toBe("site_skill_not_found")
    const 异加载 = await source.loadSiteSkillDocument(异部门, "site-dept")
    expect(异加载.ok).toBe(false)
    if (!异加载.ok) expect(异加载.code).toBe("site_skill_not_found")
    // 同一 id 对可读用户仍可读（不是坏了，是不可见）。
    const 同读取 = await source.getSiteSkill(同部门, "site-dept")
    expect(同读取.ok).toBe(true)
  })

  test("FR-016：iterating 继续读旧发布版本，publish_iteration 后下一次调用即读新版本（不缓存）", async () => {
    const root = 资产根()
    const 沙箱根 = 资产根()
    const assetId = "asset-iter-flow"
    const siteId = "site-iter-flow"
    const v1 = 站点文档(siteId, "迭代前名称", "# v1 正文\n")
    const v2 = 站点文档(siteId, "迭代后名称", "# v2 正文\n")
    await 建资产(root, 元数据({ id: assetId, siteId, status: "published", version: 1 }), v1)

    // 只建一次 resolver：后续状态/文件变化必须直接被同实例观察到。
    const source = 来源(root)
    const 初始 = await source.getSiteSkill(同部门, siteId)
    expect(初始.ok).toBe(true)
    if (初始.ok) expect(初始.content).toBe(v1)

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条口径",
      workspaceRoot: 沙箱根,
      projectId: 项目,
      now: 3_000,
    })

    const 迭代中 = await source.getSiteSkill(同部门, siteId)
    expect(迭代中.ok).toBe(true)
    if (迭代中.ok) expect(迭代中.content).toBe(v1)
    const 迭代列表 = await source.listSystems(同部门)
    expect(迭代列表.ok).toBe(true)
    if (迭代列表.ok) expect(迭代列表.systems).toEqual([{ id: siteId, name: "迭代前名称" }])

    const 工作副本 = iterationWorkspaceDirectory(
      沙箱根,
      iterationWorkspaceRelative(作者.userId, 项目, assetId),
    )
    writeFileSync(join(工作副本, "SKILL.md"), v2, "utf8")
    const gate = 过闸(siteId)
    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      siteSkillGate: gate,
      now: 3_001,
    })

    const 提交后 = await source.getSiteSkill(同部门, siteId)
    expect(提交后.ok).toBe(true)
    if (提交后.ok) expect(提交后.content).toBe(v1)

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "publish_iteration",
      viewer: 管理员,
      grants: [{ resourceType: "site_skill", resourceId: assetId, perm: "admin" }],
      siteSkillGate: gate,
      now: 3_002,
    })

    const 发布后 = await source.getSiteSkill(同部门, siteId)
    expect(发布后.ok).toBe(true)
    if (发布后.ok) {
      expect(发布后.content).toBe(v2)
      expect(发布后.system).toBe(siteId)
    }
    const 发布后列表 = await source.listSystems(同部门)
    expect(发布后列表.ok).toBe(true)
    if (发布后列表.ok) expect(发布后列表.systems).toEqual([{ id: siteId, name: "迭代后名称" }])
    const 发布后加载 = await source.loadSiteSkillDocument(同部门, siteId)
    expect(发布后加载.ok).toBe(true)
    if (发布后加载.ok) expect(发布后加载.skill.name).toBe("迭代后名称")
  })

  test("FR-016：abort_iteration 保持旧版本；下线/归档下一次调用立即不可见", async () => {
    const root = 资产根()
    const 沙箱根 = 资产根()
    const assetId = "asset-abort-flow"
    const siteId = "site-abort-flow"
    const v1 = 站点文档(siteId, "旧版本", "# v1 正文\n")
    const v2 = 站点文档(siteId, "新版本", "# v2 正文\n")
    await 建资产(root, 元数据({ id: assetId, siteId, status: "published", version: 1 }), v1)
    const source = 来源(root)

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "尝试迭代",
      workspaceRoot: 沙箱根,
      projectId: 项目,
      now: 4_000,
    })
    const 工作副本 = iterationWorkspaceDirectory(
      沙箱根,
      iterationWorkspaceRelative(作者.userId, 项目, assetId),
    )
    writeFileSync(join(工作副本, "SKILL.md"), v2, "utf8")
    const gate = 过闸(siteId)
    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      siteSkillGate: gate,
      now: 4_001,
    })
    const 提交后 = await source.getSiteSkill(同部门, siteId)
    expect(提交后.ok).toBe(true)
    if (提交后.ok) expect(提交后.content).toBe(v1)

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "abort_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 4_002,
    })
    const 放弃后 = await source.getSiteSkill(同部门, siteId)
    expect(放弃后.ok).toBe(true)
    if (放弃后.ok) expect(放弃后.content).toBe(v1)
    const 放弃后列表 = await source.listSystems(同部门)
    expect(放弃后列表.ok).toBe(true)
    if (放弃后列表.ok) expect(放弃后列表.systems).toEqual([{ id: siteId, name: "旧版本" }])

    const adminGrant = [{ resourceType: "site_skill", resourceId: assetId, perm: "admin" }]
    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "take_offline",
      viewer: 管理员,
      grants: adminGrant,
      now: 4_003,
    })
    const 下线列表 = await source.listSystems(同部门)
    expect(下线列表.ok).toBe(true)
    if (下线列表.ok) expect(下线列表.systems).toEqual([])
    const 下线读取 = await source.getSiteSkill(同部门, siteId)
    expect(下线读取.ok).toBe(false)
    if (!下线读取.ok) expect(下线读取.code).toBe("site_skill_not_found")

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "bring_online",
      viewer: 管理员,
      grants: adminGrant,
      siteSkillGate: gate,
      now: 4_004,
    })
    const 上线读取 = await source.getSiteSkill(同部门, siteId)
    expect(上线读取.ok).toBe(true)
    if (上线读取.ok) expect(上线读取.content).toBe(v1)

    await transitionAsset({
      db: 数据库(),
      root,
      assetId,
      action: "archive",
      viewer: 管理员,
      grants: adminGrant,
      now: 4_005,
    })
    const 归档列表 = await source.listSystems(同部门)
    expect(归档列表.ok).toBe(true)
    if (归档列表.ok) expect(归档列表.systems).toEqual([])
    const 归档加载 = await source.loadSiteSkillDocument(同部门, siteId)
    expect(归档加载.ok).toBe(false)
    if (!归档加载.ok) expect(归档加载.code).toBe("site_skill_not_found")
  })

  test("FR-017：发布文件缺失/内容非法/id 不一致时告警并隔离，不拖垮其它系统", async () => {
    const root = 资产根()
    await 建资产(root, 元数据({ id: "asset-good", siteId: "site-good", status: "published" }), 站点文档("site-good", "好站点"))
    await 建资产(root, 元数据({ id: "asset-missing", siteId: "site-missing", status: "published" }))
    await 建资产(root, 元数据({ id: "asset-corrupt", siteId: "site-corrupt", status: "published" }), "---\nid: site-corrupt\nname: 缺字段\n---\n")
    // 文件本身合法，但 frontmatter id 与数据库 site_id 不一致。
    await 建资产(root, 元数据({ id: "asset-mismatch", siteId: "site-mismatch", status: "published" }), 站点文档("other-site", "改了标识"))

    const 收集 = 收集告警()
    const source = 来源(root, 收集.log)

    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (列表.ok) expect(列表.systems).toEqual([{ id: "site-good", name: "好站点" }])
    expect(
      收集.warnings
        .map((w) => [w.assetId, w.siteId, w.code] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    ).toEqual([
      ["asset-corrupt", "site-corrupt", "site_skill_content_invalid"],
      ["asset-mismatch", "site-mismatch", "site_skill_content_invalid"],
      ["asset-missing", "site-missing", "site_skill_file_missing"],
    ])
    // 同部门只读全局资产，三处告警都在 list 时发生（每条资产一次，不因排序重复）。
    expect(收集.warnings.every((w) => typeof w.message === "string" && w.message.length > 0)).toBe(true)

    const 好读取 = await source.getSiteSkill(同部门, "site-good")
    expect(好读取.ok).toBe(true)
    if (好读取.ok) expect(好读取.content).toBe(站点文档("site-good", "好站点"))
    expect(收集.warnings.length).toBe(3)

    for (const badId of ["site-missing", "site-corrupt", "site-mismatch"]) {
      收集.warnings.length = 0
      const 读取 = await source.getSiteSkill(同部门, badId)
      expect(读取.ok).toBe(false)
      if (!读取.ok) {
        expect(读取.code).toBe("site_skill_invalid")
        // 返回给调用方的消息不暴露发布根绝对路径 / 底层文件错误（细节只留在告警日志）。
        expect(读取.message.includes(root)).toBe(false)
        expect(读取.message.includes("SKILL.md")).toBe(false)
        expect(读取.message.includes("ENOENT")).toBe(false)
      }
      expect(收集.warnings.length).toBe(1)
      expect(收集.warnings[0]?.siteId).toBe(badId)
      if (badId === "site-missing") {
        // 告警日志仍保留可定位细节（路径 / 文件错误）。
        expect(收集.warnings[0]?.message).toContain("SKILL.md")
        expect(收集.warnings[0]?.message).toContain(root)
      }

      收集.warnings.length = 0
      const 加载 = await source.loadSiteSkillDocument(同部门, badId)
      expect(加载.ok).toBe(false)
      if (!加载.ok) {
        expect(加载.code).toBe("site_skill_invalid")
        expect(加载.message.includes(root)).toBe(false)
      }
      expect(收集.warnings.length).toBe(1)
    }

    // 坏文件隔离后，好站点仍在列表里（隔离是跳过而不是整体失败）。
    const 再次列表 = await source.listSystems(同部门)
    expect(再次列表.ok).toBe(true)
    if (再次列表.ok) expect(再次列表.systems.map((item) => item.id)).toEqual(["site-good"])
  })

  test("FR-017：资产记录本身的 site_id / visibility 不合法时告警隔离（防御分支）", async () => {
    const root = 资产根()
    await 建资产(root, 元数据({ id: "asset-row-good", siteId: "site-row-good", status: "published" }), 站点文档("site-row-good", "正常站点"))
    // site_id 不符合 [a-z0-9_-]+（应用层 metadata 校验只要求非空，不校验字符集）。
    await 建资产(root, 元数据({ id: "asset-bad-site", siteId: "Bad Site", status: "published" }))
    // 站点技能不可发布 personal；直接种库（绕过发布入口）模拟历史脏数据。
    await 建资产(
      root,
      元数据({ id: "asset-personal", siteId: "site-personal", status: "published", visibility: "personal", department: "" }),
    )
    // site_id 为 NULL 的脏行：先按合法元数据插入，再绕过应用层改成 NULL。
    await 建资产(root, 元数据({ id: "asset-null-site", siteId: "site-will-null", status: "published" }))
    await 数据库().execute(sql`update auth.asset set site_id = null where id = 'asset-null-site'`)

    const 收集 = 收集告警()
    const source = 来源(root, 收集.log)
    const 列表 = await source.listSystems(作者)
    expect(列表.ok).toBe(true)
    if (列表.ok) expect(列表.systems).toEqual([{ id: "site-row-good", name: "正常站点" }])
    expect(
      收集.warnings
        .map((w) => [w.assetId, w.siteId, w.code] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    ).toEqual([
      ["asset-bad-site", "Bad Site", "site_skill_asset_invalid"],
      ["asset-null-site", null, "site_skill_asset_invalid"],
      ["asset-personal", "site-personal", "site_skill_asset_invalid"],
    ])

    // personal 脏行对作者可读（owner 分支），读取按记录不合法隔离，且不把内部可见范围回给调用方。
    const 个人读取 = await source.getSiteSkill(作者, "site-personal")
    expect(个人读取.ok).toBe(false)
    if (!个人读取.ok) {
      expect(个人读取.code).toBe("site_skill_invalid")
      expect(个人读取.message).toBe("站点技能资产记录不合法")
    }
    // 好站点不受影响。
    const 好读取 = await source.getSiteSkill(作者, "site-row-good")
    expect(好读取.ok).toBe(true)
    if (好读取.ok) expect(好读取.content).toBe(站点文档("site-row-good", "正常站点"))
  })
})
