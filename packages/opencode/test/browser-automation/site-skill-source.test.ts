/**
 * 029 T009/T010/T012 · 站点技能资产来源核心、legacy 过渡回退与可见性矩阵
 * （FR-011 / FR-012 / FR-013 / FR-014 / FR-015 / FR-016 / FR-017 / FR-022）。
 *
 * 钉住运行时 resolver 的七件事（PGlite + 临时资产根）：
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
 *    列表跳过，读取返回 `site_skill_invalid`，不拖垮其它系统；
 * 6. FR-022（T010）：legacy 文件回退默认开启、`"0"` 关闭；同 id 资产优先并记冲突告警，
 *    坏资产 / 不可见资产不回落旧文件；仅旧文件时回退并记 legacy 告警；list 合并去重；
 * 7. FR-011 / FR-015（T012）：可见性矩阵（global / department / targeted 授权 read→admin 与作者 /
 *    personal 不可发布且运行时不存在），未授权统一 `site_skill_not_found`，不回落同 id 旧文件。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import * as fsPromises from "node:fs/promises"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { insertAsset } from "@opencode-ai/asset-service/asset"
import {
  addGroupMember,
  createAuthorizationGroup,
  grantAssetToGroup,
  grantAssetToUser,
} from "@opencode-ai/asset-service/authorization"
import { AssetTransitionError } from "@opencode-ai/asset-service/lifecycle"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import type { AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { transitionAsset } from "@opencode-ai/asset-service/service"
import type { SiteSkillGate } from "@opencode-ai/asset-service/site-skill-gate"
import {
  iterationWorkspaceDirectory,
  iterationWorkspaceRelative,
  pendingDirectory,
  publishDirectory,
} from "@opencode-ai/asset-service/storage"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import {
  createSiteSkillSource,
  type SiteSkillSourceWarning,
} from "@/server/openhive/browser-site-skill-source"
import { SITE_SKILL_MAX_BYTES, parseSiteSkill } from "@/server/openhive/browser-site-skill"

setDefaultTimeout(60_000)

const 作者 = { userId: "u-ss-owner", department: "经侦支队" } as const
const 同部门 = { userId: "u-ss-same", department: "经侦支队" } as const
const 异部门 = { userId: "u-ss-other", department: "刑侦支队" } as const
const 管理员 = { userId: "u-ss-admin", department: "科信支队" } as const
// T012 定向授权矩阵：四位被授权用户（各一种 perm）+ 授权组成员 + 错误 resource_type 对照。
const 定向读 = { userId: "u-ss-target-read", department: "科信支队" } as const
const 定向写 = { userId: "u-ss-target-write", department: "科信支队" } as const
const 定向审 = { userId: "u-ss-target-review", department: "科信支队" } as const
const 定向管 = { userId: "u-ss-target-admin", department: "科信支队" } as const
const 定向组员 = { userId: "u-ss-target-group", department: "科信支队" } as const
const 定向错 = { userId: "u-ss-target-wrong", department: "科信支队" } as const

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
  for (const user of [作者, 同部门, 异部门, 管理员, 定向读, 定向写, 定向审, 定向管, 定向组员, 定向错]) {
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

function 路径文本(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof URL) return value.pathname
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function 来源(root: string, log?: (warning: SiteSkillSourceWarning) => void) {
  // 显式旧文件目录（指向不存在的子目录），避免 T009 用例受运行机 process.env 泄漏影响。
  return createSiteSkillSource({
    db: 数据库(),
    assetsRoot: root,
    env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(root, ".no-legacy") },
    log,
  })
}

/** 过渡期旧文件根：显式 `OPENHIVE_SYSTEM_SKILLS_ROOT`，文件落在 `browser-automation/sites/<id>.md`。 */
function 旧文件根(files: Record<string, string>): string {
  const root = 资产根()
  const dir = join(root, "browser-automation", "sites")
  mkdirSync(dir, { recursive: true })
  for (const [id, content] of Object.entries(files)) {
    writeFileSync(join(dir, `${id}.md`), content, "utf8")
  }
  return root
}

function 回退来源(
  assetRoot: string,
  legacyRoot: string,
  options: {
    readonly switchValue?: string
    readonly log?: (warning: SiteSkillSourceWarning) => void
  } = {},
) {
  const env: Record<string, string | undefined> = { OPENHIVE_SYSTEM_SKILLS_ROOT: legacyRoot }
  if (options.switchValue !== undefined) env.OPENHIVE_SITE_SKILL_LEGACY_FILES = options.switchValue
  return createSiteSkillSource({ db: 数据库(), assetsRoot: assetRoot, env, log: options.log })
}

type 告警三元组 = readonly [string, string | null, string | null]

function 告警摘要(warnings: readonly SiteSkillSourceWarning[]): 告警三元组[] {
  return warnings.map((w) => [w.code, w.assetId, w.siteId] as const)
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
      env: {
        OPENHIVE_ASSETS_ROOT: root,
        OPENHIVE_SYSTEM_SKILLS_ROOT: join(root, ".no-legacy"),
      },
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

  test("FR-017：发布 SKILL.md 是符号链接 ⇒ 按不可读隔离，不读取目标内容", async () => {
    const root = 资产根()
    const asset = 元数据({ id: "asset-link", siteId: "site-link", status: "published" })
    await 建资产(root, asset)
    const target = join(root, "outside-link-target.md")
    writeFileSync(target, 站点文档("site-link", "外部目标", "# OUTSIDE-LINK-SECRET\n"), "utf8")
    const publishDir = publishDirectory(
      root,
      "site_skill",
      { visibility: asset.visibility, department: asset.department },
      asset.id,
    )
    mkdirSync(publishDir, { recursive: true })
    symlinkSync(target, join(publishDir, "SKILL.md"), "file")

    const 收集 = 收集告警()
    const source = 来源(root, 收集.log)
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (列表.ok) expect(列表.systems).toEqual([])
    const 读取 = await source.getSiteSkill(同部门, "site-link")
    expect(读取.ok).toBe(false)
    if (!读取.ok) {
      expect(读取.code).toBe("site_skill_invalid")
      expect(读取.message.includes("OUTSIDE-LINK-SECRET")).toBe(false)
      expect(读取.message.includes(target)).toBe(false)
    }
    expect(收集.warnings.some((w) => w.code === "site_skill_file_unreadable")).toBe(true)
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
        .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : (a[0] ?? "") > (b[0] ?? "") ? 1 : 0)),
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

  test("I2：发布文件超 64KiB 先按大小拒绝，不 readFile 读整份内容且不回显绝对路径", async () => {
    const root = 资产根()
    const id = "asset-source-oversized"
    const siteId = "site-source-oversized"
    await 建资产(
      root,
      元数据({ id, siteId, status: "published" }),
      站点文档(siteId, "超限站点", "x".repeat(70_000)),
    )
    const file = join(
      publishDirectory(root, "site_skill", { visibility: "global", department: "经侦支队" }, id),
      "SKILL.md",
    )
    const spy = spyOn(fsPromises, "readFile")
    try {
      const 收集 = 收集告警()
      const source = 来源(root, 收集.log)
      const result = await source.getSiteSkill(同部门, siteId)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe("site_skill_invalid")
        expect(result.message).toContain("超过大小上限")
        expect(result.message.includes(root)).toBe(false)
        expect(result.message).not.toContain(String(SITE_SKILL_MAX_BYTES + 1))
      }
      expect(spy.mock.calls.some((args) => 路径文本(args[0]) === file)).toBe(false)
      expect(spy.mock.calls.some((args) => 路径文本(args[0]).endsWith("SKILL.md"))).toBe(false)
      expect(收集.warnings).toHaveLength(1)
      expect(收集.warnings[0]?.code).toBe("site_skill_content_invalid")
    } finally {
      spy.mockRestore()
    }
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
        .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : (a[0] ?? "") > (b[0] ?? "") ? 1 : 0)),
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

describe("029 T010 · 站点技能 legacy 过渡回退（FR-022）", () => {
  test("FR-022：同 id 资产优先于旧文件并告警；未发布草稿仍回退旧文件", async () => {
    const assetRoot = 资产根()
    const assetContent = 站点文档("site-both", "资产版名称", "# 资产正文\n")
    const legacyBoth = 站点文档("site-both", "旧文件版名称", "# 旧文件正文\n")
    const legacyDraft = 站点文档("site-draft", "旧文件草稿名称", "# 草稿旧文件正文\n")
    await 建资产(assetRoot, 元数据({ id: "asset-both", siteId: "site-both", status: "published" }), assetContent)
    // 导入审核期间：草稿不算已发布记录，旧文件继续兜底（spec.md 边界说明）。
    await 建资产(assetRoot, 元数据({ id: "asset-draft", siteId: "site-draft", status: "draft" }))
    const legacyRoot = 旧文件根({ "site-both": legacyBoth, "site-draft": legacyDraft })

    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (!列表.ok) return
    expect(列表.systems).toEqual([
      { id: "site-both", name: "资产版名称" },
      { id: "site-draft", name: "旧文件草稿名称" },
    ])
    expect(告警摘要(收集.warnings)).toEqual([
      ["site_skill_legacy_conflict", "asset-both", "site-both"],
      ["site_skill_legacy_fallback", null, "site-draft"],
    ])

    收集.warnings.length = 0
    const 资产读取 = await source.getSiteSkill(同部门, "site-both")
    expect(资产读取.ok).toBe(true)
    if (资产读取.ok) expect(资产读取.content).toBe(assetContent)
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_conflict", "asset-both", "site-both"]])

    收集.warnings.length = 0
    const 资产加载 = await source.loadSiteSkillDocument(同部门, "site-both")
    expect(资产加载.ok).toBe(true)
    if (资产加载.ok) expect(资产加载.skill.name).toBe("资产版名称")
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_conflict", "asset-both", "site-both"]])

    收集.warnings.length = 0
    const 旧文件读取 = await source.getSiteSkill(同部门, "site-draft")
    expect(旧文件读取.ok).toBe(true)
    if (旧文件读取.ok) {
      expect(旧文件读取.system).toBe("site-draft")
      expect(旧文件读取.content).toBe(legacyDraft)
    }
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, "site-draft"]])

    收集.warnings.length = 0
    const 旧文件加载 = await source.loadSiteSkillDocument(同部门, "site-draft")
    expect(旧文件加载.ok).toBe(true)
    if (旧文件加载.ok) expect(旧文件加载.skill.name).toBe("旧文件草稿名称")
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, "site-draft"]])
  })

  test("FR-022：资产库无同 id 记录且开关默认开启时回退旧文件，list 合并并按 id 排序", async () => {
    const assetRoot = 资产根()
    await 建资产(
      assetRoot,
      元数据({ id: "asset-beta", siteId: "beta-site", status: "published" }),
      站点文档("beta-site", "资产版贝塔", "# 贝塔资产正文\n"),
    )
    const legacyRoot = 旧文件根({
      "alpha-site": 站点文档("alpha-site", "旧文件阿尔法", "# 阿尔法正文\n"),
      "broken-site": "---\nid: broken-site\nname: 缺字段\n---\n",
      "zeta-site": 站点文档("zeta-site", "旧文件泽塔", "# 泽塔正文\n"),
    })

    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (!列表.ok) return
    expect(列表.systems).toEqual([
      { id: "alpha-site", name: "旧文件阿尔法" },
      { id: "beta-site", name: "资产版贝塔" },
      { id: "zeta-site", name: "旧文件泽塔" },
    ])
    expect(告警摘要(收集.warnings)).toEqual([
      ["site_skill_legacy_fallback", null, "alpha-site"],
      ["site_skill_legacy_fallback", null, "zeta-site"],
    ])

    收集.warnings.length = 0
    const 旧读取 = await source.getSiteSkill(同部门, "alpha-site")
    expect(旧读取.ok).toBe(true)
    if (旧读取.ok) {
      expect(旧读取.system).toBe("alpha-site")
      expect(旧读取.content).toBe(站点文档("alpha-site", "旧文件阿尔法", "# 阿尔法正文\n"))
    }
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, "alpha-site"]])

    收集.warnings.length = 0
    const 旧加载 = await source.loadSiteSkillDocument(同部门, "zeta-site")
    expect(旧加载.ok).toBe(true)
    if (旧加载.ok) {
      expect(旧加载.system).toBe("zeta-site")
      expect(旧加载.skill.name).toBe("旧文件泽塔")
    }
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, "zeta-site"]])

    // 损坏的旧文件：list 跳过；读取/加载返回 invalid 并记录 legacy 告警（不伪装成未找到）。
    收集.warnings.length = 0
    const 坏读取 = await source.getSiteSkill(同部门, "broken-site")
    expect(坏读取.ok).toBe(false)
    if (!坏读取.ok) expect(坏读取.code).toBe("site_skill_invalid")
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_invalid", null, "broken-site"]])

    收集.warnings.length = 0
    const 坏加载 = await source.loadSiteSkillDocument(同部门, "broken-site")
    expect(坏加载.ok).toBe(false)
    if (!坏加载.ok) expect(坏加载.code).toBe("site_skill_invalid")
    expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_invalid", null, "broken-site"]])
  })

  test("FR-022：开关显式 \"0\" 时旧文件不可读、不入列表、不产生告警；资产仍可用", async () => {
    const assetRoot = 资产根()
    const assetContent = 站点文档("site-both", "资产版名称")
    await 建资产(assetRoot, 元数据({ id: "asset-both", siteId: "site-both", status: "published" }), assetContent)
    const legacyRoot = 旧文件根({
      "site-both": 站点文档("site-both", "旧文件版名称"),
      "site-legacy": 站点文档("site-legacy", "旧文件专属"),
    })

    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { switchValue: "0", log: 收集.log })
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (列表.ok) expect(列表.systems).toEqual([{ id: "site-both", name: "资产版名称" }])
    expect(收集.warnings).toEqual([])

    const 旧读取 = await source.getSiteSkill(同部门, "site-legacy")
    expect(旧读取.ok).toBe(false)
    if (!旧读取.ok) expect(旧读取.code).toBe("site_skill_not_found")
    const 旧加载 = await source.loadSiteSkillDocument(同部门, "site-legacy")
    expect(旧加载.ok).toBe(false)
    if (!旧加载.ok) expect(旧加载.code).toBe("site_skill_not_found")
    expect(收集.warnings).toEqual([])

    const 资产读取 = await source.getSiteSkill(同部门, "site-both")
    expect(资产读取.ok).toBe(true)
    if (资产读取.ok) expect(资产读取.content).toBe(assetContent)
    expect(收集.warnings).toEqual([])
  })

  test("FR-022：资产存在但发布文件坏或对读者不可见时不回落旧文件；list 不并入其旧文件项", async () => {
    const assetRoot = 资产根()
    await 建资产(assetRoot, 元数据({ id: "asset-missing", siteId: "site-missing", status: "published" }))
    await 建资产(
      assetRoot,
      元数据({ id: "asset-corrupt", siteId: "site-corrupt", status: "published" }),
      "---\nid: site-corrupt\nname: 缺字段\n---\n",
    )
    await 建资产(
      assetRoot,
      元数据({
        id: "asset-dept",
        siteId: "site-dept",
        status: "published",
        visibility: "department",
        department: "经侦支队",
      }),
      站点文档("site-dept", "部门资产版"),
    )
    const legacyRoot = 旧文件根({
      "site-missing": 站点文档("site-missing", "旧文件不应回落-missing"),
      "site-corrupt": 站点文档("site-corrupt", "旧文件不应回落-corrupt"),
      "site-dept": 站点文档("site-dept", "旧文件不应回落-dept"),
    })

    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })

    // 异部门读者：资产库有同 site_id 记录即视为资产权威，不可见时统一 not_found，不回退旧文件。
    const 异列表 = await source.listSystems(异部门)
    expect(异列表.ok).toBe(true)
    if (异列表.ok) expect(异列表.systems).toEqual([])
    expect(收集.warnings.some((w) => w.code === "site_skill_legacy_fallback")).toBe(false)

    const 异读取 = await source.getSiteSkill(异部门, "site-dept")
    expect(异读取.ok).toBe(false)
    if (!异读取.ok) expect(异读取.code).toBe("site_skill_not_found")

    // 同部门：坏资产的发布文件缺失/非法时不回落旧文件（返回 invalid 而非旧文件内容）。
    for (const [id, expectedAssetCode] of [
      ["site-missing", "site_skill_file_missing"],
      ["site-corrupt", "site_skill_content_invalid"],
    ] as const) {
      const 开始 = 收集.warnings.length
      const 读取 = await source.getSiteSkill(同部门, id)
      expect(读取.ok).toBe(false)
      if (!读取.ok) expect(读取.code).toBe("site_skill_invalid")
      const 告警 = 收集.warnings.slice(开始)
      expect(告警.some((w) => w.code === expectedAssetCode)).toBe(true)
      expect(告警.some((w) => w.code === "site_skill_legacy_conflict")).toBe(true)
      expect(告警.some((w) => w.code === "site_skill_legacy_fallback")).toBe(false)

      const 加载开始 = 收集.warnings.length
      const 加载 = await source.loadSiteSkillDocument(同部门, id)
      expect(加载.ok).toBe(false)
      if (!加载.ok) expect(加载.code).toBe("site_skill_invalid")
      const 加载告警 = 收集.warnings.slice(加载开始)
      expect(加载告警.some((w) => w.code === expectedAssetCode)).toBe(true)
      expect(加载告警.some((w) => w.code === "site_skill_legacy_fallback")).toBe(false)
    }

    // 同部门可见的部门资产仍以资产为准，旧文件不覆盖。
    const 部门读取 = await source.getSiteSkill(同部门, "site-dept")
    expect(部门读取.ok).toBe(true)
    if (部门读取.ok) expect(部门读取.content).toBe(站点文档("site-dept", "部门资产版"))

    // list 只列有效的可见资产；坏资产与不可见资产的旧文件 id 不得被并入。
    const 列表开始 = 收集.warnings.length
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (列表.ok) expect(列表.systems).toEqual([{ id: "site-dept", name: "部门资产版" }])
    const 列表告警 = 收集.warnings.slice(列表开始)
    expect(列表告警.some((w) => w.code === "site_skill_legacy_fallback")).toBe(false)
    expect(列表告警.some((w) => w.code === "site_skill_legacy_conflict")).toBe(true)
  })

  test("FR-022：offline/archived 资产不因同 id 旧文件复活；草稿/审核中/待发布仍回退旧文件", async () => {
    const assetRoot = 资产根()
    await 建资产(
      assetRoot,
      元数据({ id: "asset-offline", siteId: "site-offline", status: "offline" }),
      站点文档("site-offline", "下线资产版"),
    )
    await 建资产(
      assetRoot,
      元数据({ id: "asset-archived", siteId: "site-archived", status: "archived" }),
      站点文档("site-archived", "归档资产版"),
    )
    await 建资产(assetRoot, 元数据({ id: "asset-draft", siteId: "site-draft", status: "draft" }))
    await 建资产(assetRoot, 元数据({ id: "asset-review", siteId: "site-review", status: "in_review" }))
    await 建资产(assetRoot, 元数据({ id: "asset-pending", siteId: "site-pending", status: "pending_tech" }))
    const 旧文档: Record<string, string> = {
      "site-offline": 站点文档("site-offline", "旧文件下线"),
      "site-archived": 站点文档("site-archived", "旧文件归档"),
      "site-draft": 站点文档("site-draft", "旧文件草稿", "# 草稿旧正文\n"),
      "site-review": 站点文档("site-review", "旧文件审核", "# 审核旧正文\n"),
      "site-pending": 站点文档("site-pending", "旧文件待发布", "# 待发布旧正文\n"),
    }
    const legacyRoot = 旧文件根(旧文档)

    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })

    // 下线/归档资产在资产库有记录：旧文件同 id 不得复活它；未发布草稿类仍按旧文件服务。
    const 列表 = await source.listSystems(同部门)
    expect(列表.ok).toBe(true)
    if (!列表.ok) return
    expect(列表.systems).toEqual([
      { id: "site-draft", name: "旧文件草稿" },
      { id: "site-pending", name: "旧文件待发布" },
      { id: "site-review", name: "旧文件审核" },
    ])
    expect(告警摘要(收集.warnings)).toEqual([
      ["site_skill_legacy_fallback", null, "site-draft"],
      ["site_skill_legacy_fallback", null, "site-pending"],
      ["site_skill_legacy_fallback", null, "site-review"],
    ])

    for (const id of ["site-offline", "site-archived"] as const) {
      收集.warnings.length = 0
      const 读取 = await source.getSiteSkill(同部门, id)
      expect(读取.ok).toBe(false)
      if (!读取.ok) expect(读取.code).toBe("site_skill_not_found")
      const 加载 = await source.loadSiteSkillDocument(同部门, id)
      expect(加载.ok).toBe(false)
      if (!加载.ok) expect(加载.code).toBe("site_skill_not_found")
      expect(告警摘要(收集.warnings)).toEqual([])
    }

    for (const id of ["site-draft", "site-review", "site-pending"] as const) {
      收集.warnings.length = 0
      const 读取 = await source.getSiteSkill(同部门, id)
      expect(读取.ok).toBe(true)
      if (读取.ok) {
        expect(读取.system).toBe(id)
        expect(读取.content).toBe(旧文档[id])
      }
      expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, id]])

      收集.warnings.length = 0
      const 加载 = await source.loadSiteSkillDocument(同部门, id)
      expect(加载.ok).toBe(true)
      if (加载.ok) expect(加载.skill.id).toBe(id)
      expect(告警摘要(收集.warnings)).toEqual([["site_skill_legacy_fallback", null, id]])
    }
  })
})

describe("029 T012 · 运行时可见性矩阵与 viewer（FR-011 / FR-015）", () => {
  test("FR-015：global 全员、department 同部门、targeted 仅授权（read/write/review/admin）或作者；未授权统一 site_skill_not_found", async () => {
    const root = 资产根()
    const 全局文档 = 站点文档("site-global", "全局站点", "# 全局正文\n")
    const 部门文档 = 站点文档("site-dept", "经侦部门站点", "# 部门正文\n")
    const 作者定向文档 = 站点文档("site-target-owner", "作者定向站点", "# 作者定向正文\n")
    const 读文档 = 站点文档("site-target-read", "读授权站点", "# 读授权正文\n")
    const 写文档 = 站点文档("site-target-write", "写授权站点", "# 写授权正文\n")
    const 审文档 = 站点文档("site-target-review", "审授权站点", "# 审授权正文\n")
    const 管文档 = 站点文档("site-target-admin", "管授权站点", "# 管授权正文\n")

    await 建资产(root, 元数据({ id: "asset-global", siteId: "site-global", status: "published" }), 全局文档)
    await 建资产(
      root,
      元数据({ id: "asset-dept", siteId: "site-dept", status: "published", visibility: "department", department: "经侦支队" }),
      部门文档,
    )
    // 所有定向资产的 department 故意写成「经侦支队」：同部门不收定向档的读权，只看授权行 / 作者。
    await 建资产(
      root,
      元数据({ id: "asset-target-owner", siteId: "site-target-owner", status: "published", visibility: "targeted", department: "经侦支队" }),
      作者定向文档,
    )
    await 建资产(
      root,
      元数据({ id: "asset-target-read", siteId: "site-target-read", status: "published", visibility: "targeted", department: "经侦支队" }),
      读文档,
    )
    await 建资产(
      root,
      元数据({ id: "asset-target-write", siteId: "site-target-write", status: "published", visibility: "targeted", department: "经侦支队" }),
      写文档,
    )
    await 建资产(
      root,
      元数据({ id: "asset-target-review", siteId: "site-target-review", status: "published", visibility: "targeted", department: "经侦支队" }),
      审文档,
    )
    await 建资产(
      root,
      元数据({ id: "asset-target-admin", siteId: "site-target-admin", status: "published", visibility: "targeted", department: "经侦支队" }),
      管文档,
    )

    // 四个 perm 全部经生产授权写入函数落实（与 governance 发布写入同一路径）。
    await grantAssetToUser(数据库(), { userId: 定向读.userId, assetId: "asset-target-read", perm: "read" })
    await grantAssetToUser(数据库(), { userId: 定向写.userId, assetId: "asset-target-write", perm: "write" })
    await grantAssetToUser(数据库(), { userId: 定向审.userId, assetId: "asset-target-review", perm: "review" })
    await grantAssetToUser(数据库(), { userId: 定向管.userId, assetId: "asset-target-admin", perm: "admin" })

    const source = 来源(root)

    const 列出 = async (viewer: AssetViewer) => {
      const result = await source.listSystems(viewer)
      expect(result.ok).toBe(true)
      return result.ok ? result.systems.map((item) => item.id) : []
    }

    // 作者：自己的定向资产即使没有任何授权行也可列可读可加载（owner 分支）。
    expect(await 列出(作者)).toEqual([
      "site-dept",
      "site-global",
      "site-target-admin",
      "site-target-owner",
      "site-target-read",
      "site-target-review",
      "site-target-write",
    ])
    const 作者读取 = await source.getSiteSkill(作者, "site-target-owner")
    expect(作者读取.ok).toBe(true)
    if (作者读取.ok) {
      expect(作者读取.system).toBe("site-target-owner")
      expect(作者读取.content).toBe(作者定向文档)
    }
    const 作者加载 = await source.loadSiteSkillDocument(作者, "site-target-owner")
    expect(作者加载.ok).toBe(true)
    if (作者加载.ok) expect(作者加载.skill.name).toBe("作者定向站点")

    // 同部门：只看到 global + department；定向档即便同部门、无授权行也不可见。
    expect(await 列出(同部门)).toEqual(["site-dept", "site-global"])
    const 同部门读定向 = await source.getSiteSkill(同部门, "site-target-owner")
    expect(同部门读定向.ok).toBe(false)
    if (!同部门读定向.ok) {
      expect(同部门读定向.code).toBe("site_skill_not_found")
      expect(同部门读定向.message).toBe("未找到系统站点技能：site-target-owner")
    }
    const 同部门加载定向 = await source.loadSiteSkillDocument(同部门, "site-target-owner")
    expect(同部门加载定向.ok).toBe(false)
    if (!同部门加载定向.ok) expect(同部门加载定向.code).toBe("site_skill_not_found")

    // 异部门：只看到 global；同部门可读的资产对它不可见，错误形状与「真不存在」一致。
    expect(await 列出(异部门)).toEqual(["site-global"])
    expect((await source.getSiteSkill(异部门, "site-global")).ok).toBe(true)
    const 异部门读部门 = await source.getSiteSkill(异部门, "site-dept")
    expect(异部门读部门.ok).toBe(false)
    if (!异部门读部门.ok) {
      expect(异部门读部门.code).toBe("site_skill_not_found")
      expect(异部门读部门.message).toBe("未找到系统站点技能：site-dept")
    }

    // 四种 perm 的授权用户各自看到 global + 自己被授权的那一条。
    const 授权矩阵 = [
      [定向读, "site-target-read", 读文档],
      [定向写, "site-target-write", 写文档],
      [定向审, "site-target-review", 审文档],
      [定向管, "site-target-admin", 管文档],
    ] as const
    for (const [viewer, siteId, 原文] of 授权矩阵) {
      expect(await 列出(viewer)).toEqual(["site-global", siteId])
      const 读取 = await source.getSiteSkill(viewer, siteId)
      expect(读取.ok).toBe(true)
      if (读取.ok) {
        expect(读取.system).toBe(siteId)
        expect(读取.content).toBe(原文)
      }
      const 加载 = await source.loadSiteSkillDocument(viewer, siteId)
      expect(加载.ok).toBe(true)
      if (加载.ok) expect(加载.skill.id).toBe(siteId)
    }

    // 未授权 / 不存在的响应形状完全同构：同为 site_skill_not_found，不带资产存在性信息。
    const 未授权 = await source.getSiteSkill(定向读, "site-target-write")
    const 真不存在 = await source.getSiteSkill(定向读, "site-target-ghost")
    expect(未授权.ok).toBe(false)
    expect(真不存在.ok).toBe(false)
    if (!未授权.ok && !真不存在.ok) {
      expect(未授权.code).toBe("site_skill_not_found")
      expect(真不存在.code).toBe("site_skill_not_found")
      expect(未授权.message).toBe("未找到系统站点技能：site-target-write")
      expect(真不存在.message).toBe("未找到系统站点技能：site-target-ghost")
      expect(Object.keys(未授权).sort()).toEqual(Object.keys(真不存在).sort())
    }
    for (const [viewer, hidden] of [
      [管理员, "site-target-read"],
      [定向写, "site-target-read"],
      [定向读, "site-target-write"],
    ] as const) {
      const result = await source.getSiteSkill(viewer, hidden)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe("site_skill_not_found")
        expect(result.message).toBe(`未找到系统站点技能：${hidden}`)
      }
      const loaded = await source.loadSiteSkillDocument(viewer, hidden)
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) expect(loaded.code).toBe("site_skill_not_found")
    }
  })

  test("FR-015：targeted 授权组生效；resource_type 不等 / 角色未挂成员不生效；未授权不回落同 id 旧文件", async () => {
    const assetRoot = 资产根()
    const 组文档 = 站点文档("site-group", "组授权资产版", "# 资产组正文\n")
    await 建资产(
      assetRoot,
      元数据({ id: "asset-group", siteId: "site-group", status: "published", visibility: "targeted", department: "经侦支队" }),
      组文档,
    )
    await 建资产(
      assetRoot,
      元数据({ id: "asset-wrong-type", siteId: "site-wrong-type", status: "published", visibility: "targeted", department: "经侦支队" }),
      站点文档("site-wrong-type", "错误资源类型站点"),
    )
    await 建资产(
      assetRoot,
      元数据({ id: "asset-orphan-role", siteId: "site-orphan-role", status: "published", visibility: "targeted", department: "经侦支队" }),
      站点文档("site-orphan-role", "孤儿角色站点"),
    )

    await createAuthorizationGroup(数据库(), { id: "grp-ss-target", name: "站点定向组" })
    await addGroupMember(数据库(), { groupId: "grp-ss-target", userId: 定向组员.userId })
    await grantAssetToGroup(数据库(), { groupId: "grp-ss-target", assetId: "asset-group", perm: "read" })

    // 错误 resource_type：授权行真实存在且用户是真成员，但类型写成了普通 skill。
    await 数据库().execute(sql`insert into auth.role (id, name) values ('role-ss-wrong-type', '错误类型角色')`)
    await 数据库().execute(sql`
      insert into auth.user_role (user_id, role_id) values (${定向错.userId}, 'role-ss-wrong-type')
    `)
    await 数据库().execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('role-ss-wrong-type', 'skill', 'asset-wrong-type', 'read')
    `)
    // 角色未挂成员：role_resource 类型正确、资产正确，但 user_role 没有这一行。
    await 数据库().execute(sql`insert into auth.role (id, name) values ('role-ss-orphan', '孤儿授权角色')`)
    await 数据库().execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('role-ss-orphan', 'site_skill', 'asset-orphan-role', 'read')
    `)

    const 夹具落库 = rowsOf(
      await 数据库().execute(sql`
        select role_id, resource_type, resource_id from auth.role_resource
         where role_id in ('role-ss-wrong-type', 'role-ss-orphan') order by role_id
      `),
    ).map((row) => [row.role_id, row.resource_type, row.resource_id])
    expect(夹具落库).toEqual([
      ["role-ss-orphan", "site_skill", "asset-orphan-role"],
      ["role-ss-wrong-type", "skill", "asset-wrong-type"],
    ])

    // 同 id 旧文件同时存在：未授权者看不到资产，也绝不能回落旧文件（不泄露资产存在性）。
    const legacyRoot = 旧文件根({
      "site-group": 站点文档("site-group", "旧文件组站点", "# 旧文件组正文\n"),
      "site-wrong-type": 站点文档("site-wrong-type", "旧文件错误类型", "# 旧文件错误正文\n"),
      "site-orphan-role": 站点文档("site-orphan-role", "旧文件孤儿角色", "# 旧文件孤儿正文\n"),
    })
    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })

    const 组员列表 = await source.listSystems(定向组员)
    expect(组员列表.ok).toBe(true)
    if (组员列表.ok) expect(组员列表.systems).toEqual([{ id: "site-group", name: "组授权资产版" }])
    const 组员读取 = await source.getSiteSkill(定向组员, "site-group")
    expect(组员读取.ok).toBe(true)
    if (组员读取.ok) expect(组员读取.content).toBe(组文档)
    const 组员加载 = await source.loadSiteSkillDocument(定向组员, "site-group")
    expect(组员加载.ok).toBe(true)
    if (组员加载.ok) expect(组员加载.skill.name).toBe("组授权资产版")

    // 错误 resource_type 与孤儿角色都不命中；资产库记录阻断旧文件 ⇒ 列表空、读取统一未找到。
    const 错列表 = await source.listSystems(定向错)
    expect(错列表.ok).toBe(true)
    if (错列表.ok) expect(错列表.systems).toEqual([])
    for (const id of ["site-wrong-type", "site-orphan-role", "site-group"] as const) {
      const 读取 = await source.getSiteSkill(定向错, id)
      expect(读取.ok).toBe(false)
      if (!读取.ok) {
        expect(读取.code).toBe("site_skill_not_found")
        expect(读取.message).toBe(`未找到系统站点技能：${id}`)
      }
      const 加载 = await source.loadSiteSkillDocument(定向错, id)
      expect(加载.ok).toBe(false)
      if (!加载.ok) expect(加载.code).toBe("site_skill_not_found")
    }

    const 管理员列表 = await source.listSystems(管理员)
    expect(管理员列表.ok).toBe(true)
    if (管理员列表.ok) expect(管理员列表.systems).toEqual([])

    // 任何不可见资产都不得经 legacy 旧文件「复活」。
    expect(收集.warnings.filter((warning) => warning.code === "site_skill_legacy_fallback")).toEqual([])
  })

  test("FR-011：personal 站点技能不可发布；运行时不存在（列表不出现、非作者统一未找到、不回落旧文件）", async () => {
    const assetRoot = 资产根()
    const 全局文档 = 站点文档("site-global", "全局站点", "# 全局正文\n")
    await 建资产(assetRoot, 元数据({ id: "asset-global", siteId: "site-global", status: "published" }), 全局文档)
    // 站点技能不可发布 personal；直接种库模拟历史脏数据（绕过发布入口）。
    await 建资产(
      assetRoot,
      元数据({
        id: "asset-personal",
        siteId: "site-personal",
        status: "published",
        visibility: "personal",
        department: "",
      }),
    )

    // ① 发布入口拒绝 personal（FR-011 前半）：状态与 pending 文件都不动。
    const pendingRoot = 资产根()
    const pendingId = "asset-personal-publish"
    const personalSiteId = "site-personal-publish"
    await 建资产(
      pendingRoot,
      元数据({ id: pendingId, siteId: personalSiteId, status: "pending_tech", visibility: "personal", department: "" }),
    )
    const pendingDir = pendingDirectory(pendingRoot, pendingId)
    mkdirSync(pendingDir, { recursive: true })
    writeFileSync(join(pendingDir, "SKILL.md"), 站点文档(personalSiteId, "个人待发布"), "utf8")

    let 发布错误: unknown
    try {
      await transitionAsset({
        db: 数据库(),
        root: pendingRoot,
        assetId: pendingId,
        action: "publish_tech",
        viewer: 管理员,
        grants: [{ resourceType: "site_skill", resourceId: pendingId, perm: "admin" }],
        visibility: "personal",
        siteSkillGate: 过闸(personalSiteId),
        now: 4_000,
      })
    } catch (error) {
      发布错误 = error
    }
    expect(发布错误 instanceof AssetTransitionError ? 发布错误.code : undefined).toBe("personal_asset_not_shared")
    const pendingRow = rowsOf(await 数据库().execute(sql`select status from auth.asset where id = ${pendingId}`))[0]
    expect(pendingRow?.status).toBe("pending_tech")
    expect(rowsOf(await 数据库().execute(sql`select 1 from auth.asset where id = ${pendingId} and status = 'published'`))).toEqual([])

    // ② 运行时：同 id 旧文件也在，personal 资产不得出现在列表，非作者统一 site_skill_not_found。
    const legacyRoot = 旧文件根({
      "site-personal": 站点文档("site-personal", "旧文件个人站点", "# 旧文件个人正文\n"),
    })
    const 收集 = 收集告警()
    const source = 回退来源(assetRoot, legacyRoot, { log: 收集.log })

    for (const viewer of [作者, 同部门, 异部门] as const) {
      const 列表 = await source.listSystems(viewer)
      expect(列表.ok).toBe(true)
      if (列表.ok) expect(列表.systems).toEqual([{ id: "site-global", name: "全局站点" }])
    }
    for (const viewer of [同部门, 异部门] as const) {
      const 读取 = await source.getSiteSkill(viewer, "site-personal")
      expect(读取.ok).toBe(false)
      if (!读取.ok) {
        expect(读取.code).toBe("site_skill_not_found")
        expect(读取.message).toBe("未找到系统站点技能：site-personal")
      }
      const 加载 = await source.loadSiteSkillDocument(viewer, "site-personal")
      expect(加载.ok).toBe(false)
      if (!加载.ok) expect(加载.code).toBe("site_skill_not_found")
    }
    // 作者作为 owner 走 readableAssetCondition 的 owner 分支，但 personal 不可发布 ⇒ 记录不合法隔离，不回正文、不回落旧文件。
    const 作者读取 = await source.getSiteSkill(作者, "site-personal")
    expect(作者读取.ok).toBe(false)
    if (!作者读取.ok) {
      expect(作者读取.code).toBe("site_skill_invalid")
      expect(作者读取.message).toBe("站点技能资产记录不合法")
    }
    expect(收集.warnings.filter((warning) => warning.code === "site_skill_legacy_fallback")).toEqual([])
  })
})
