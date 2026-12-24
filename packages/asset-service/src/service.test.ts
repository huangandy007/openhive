import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, readlinkSync } from "node:fs"
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sql, type SQL } from "drizzle-orm"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { pgErrorCode } from "@opencode-ai/auth/pg-errors"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import { assetById, AssetMetadataError, insertAsset, listAssets, type AssetTarget } from "./asset"
import { AssetTransitionError } from "./lifecycle"
import type { AssetMetadata, AssetVisibility } from "./metadata"
import { AssetNotificationError } from "./notify"
import { skillLinkPath } from "./project-skill-link"
import {
  assetLocation,
  createDraftAsset,
  discardAsset,
  storeAsset,
  transitionAsset,
} from "./service"
import type { SiteSkillGate } from "./site-skill-gate"
import {
  archiveDirectory,
  copyDirectory,
  draftDirectory,
  iterationWorkspaceDirectory,
  pendingDirectory,
  publishDirectory,
} from "./storage"

/**
 * 009 T003 · 资产服务编排（metadata + storage）。
 *
 * 这里测的是**两套存储之间的一致性**：先复制文件、再写元数据，写库失败时要把复制出来的
 * 目录清掉；删除时先删元数据、再删文件。两条顺序都不是随手定的，理由见 `service.ts`。
 */

const databases: ProductionDb[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  await Promise.all(databases.splice(0).map((database) => database.stop()))
})

function tempRoot(): string {
  const root = join(tmpdir(), `openhive-asset-service-${randomUUID()}`)
  roots.push(root)
  return root
}

async function freshDb(): Promise<ProductionDb["db"]> {
  const database = await startProductionDb()
  databases.push(database)
  await migrate(database.db)
  await database.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values ('u1', '010001', '甲民警', 'x', 'x', 'x', '经侦支队', 'x', 0, 'h', 0)
  `)
  return database.db
}

async function writeSkill(directory: string, body: string): Promise<void> {
  await mkdir(join(directory, "references"), { recursive: true })
  await writeFile(join(directory, "SKILL.md"), body)
  await writeFile(join(directory, "references", "notes.txt"), `${body}-notes`)
}

/** 提交审核的源是 `<root>/draft/<id>`（2026-11-01 设计 §4.5）：夹具把内容直接放进草稿副本。 */
async function 写草稿副本(root: string, body: string, id = "asset_1"): Promise<void> {
  await writeSkill(draftDirectory(root, id), body)
}

function metadata(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
  return {
    id: "asset_1",
    name: "资金流水分析",
    type: "skill",
    description: "按账户汇总流水",
    summary: "",
    precautions: "",
    icon: "skill",
    category: "intelligence",
    tags: ["资金"],
    ownerId: "u1",
    ownerName: "甲民警",
    department: "经侦支队",
    visibility: "department",
    version: 1,
    status: "in_review",
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    publishedAt: null,
    archivedAt: null,
    siteId: null,
    iterationNote: "",
    iterationWorkspace: null,
    ...overrides,
  }
}

/**
 * 期望抛错的一次调用，**保留原始错误**：SQLSTATE 由 `pgErrorCode` 从 drizzle 的包壳里取，
 * 测试不自己再写一份「code / errno」的判定（两种驱动的形状不同，见 auth 的 `pg-errors.ts`）。
 */
async function failure(run: () => Promise<unknown>): Promise<Error> {
  const caught = await run().then(
    () => null,
    (error: unknown) => error,
  )
  if (!(caught instanceof Error)) throw new Error("期望这次调用抛错，它却成功了")
  return caught
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

describe("资产位置（assetLocation）", () => {
  test("草稿不进入共享资产根；审核中 / 待发布进 pending；发布态进发布目录；归档进 archive", () => {
    const root = tempRoot()
    const base = metadata()

    expect(assetLocation(root, { ...base, status: "draft" })).toBeUndefined()
    expect(assetLocation(root, { ...base, status: "in_review" })).toBe(pendingDirectory(root, base.id))
    expect(assetLocation(root, { ...base, status: "pending_tech" })).toBe(pendingDirectory(root, base.id))
    expect(assetLocation(root, { ...base, status: "published" })).toBe(
      publishDirectory(root, base.type, { visibility: base.visibility, department: base.department }, base.id),
    )
    expect(assetLocation(root, { ...base, status: "iterating" })).toBe(
      publishDirectory(root, base.type, { visibility: base.visibility, department: base.department }, base.id),
    )
    expect(assetLocation(root, { ...base, status: "offline" })).toBe(
      publishDirectory(root, base.type, { visibility: base.visibility, department: base.department }, base.id),
    )
    expect(assetLocation(root, { ...base, status: "archived" })).toBe(archiveDirectory(root, base.id))
  })

  test("个人资产可以存在于元数据里，但没有共享发布目录", () => {
    const root = tempRoot()
    expect(() => assetLocation(root, metadata({ status: "published", visibility: "personal" }))).toThrow(
      "个人资产不发布",
    )
  })
})

describe("createDraftAsset · 分类闭集（需求 2）", () => {
  /**
   * 「其他」是使用面的**兜底桶，不是分类**：它没有库行，所以不可能是启用分类。
   * 这条用例钉住「不可选作创建分类」——建草稿必须当场拒，且一行都不写。
   */
  test("兜底项 __other__ 不是分类：建草稿当场拒，库里不写行", async () => {
    const db = await freshDb()

    // 不用 `await expect(...).rejects`：oxlint 的 await-thenable 认不出 bun 那条链返回 Promise。
    let 抛错: unknown
    try {
      await createDraftAsset({
        db,
        owner: { id: "u1", name: "甲民警", department: "经侦支队" },
        name: "兜底草稿",
        description: "不该建成",
        category: "__other__",
        id: "draft-other",
        now: 10,
      })
    } catch (error) {
      抛错 = error
    }
    expect(抛错).toBeInstanceOf(AssetMetadataError)

    expect(await listAssets(db)).toEqual([])
  })
})

describe("createDraftAsset · 个人草稿在当前项目直接可用（需求 3a）", () => {
  /**
   * 需求 3a：草稿不再只是「一行元数据 + 作者沙箱里的文件」。给了 `storage` 时，源目录被复制进
   * `<root>/draft/<id>`（草稿从此有了稳定落点），并在项目目录建 `.opencode/skill/<id>` 链接——
   * 内核扫 `OPENCODE_SKILL_PATTERN` 且跟进链接，所以这条既是「落盘」也是「送达」。
   */
  test("给 storage ⇒ 复制进 /draft/<id>，项目里出现指向它的链接", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-skill")
    await writeSkill(source, "草稿 skill")

    const asset = await createDraftAsset({
      db,
      owner: { id: "u1", name: "甲民警", department: "经侦支队" },
      name: "资金流水分析",
      description: "草稿",
      category: "intelligence",
      id: "asset_draft",
      now: 10,
      storage: { root, sourceDirectory: source, projectDirectory: project },
    })

    expect(asset.status).toBe("draft")
    const draft = draftDirectory(root, "asset_draft")
    expect(readFileSync(join(draft, "SKILL.md"), "utf8")).toBe("草稿 skill")
    expect(readFileSync(join(draft, "references", "notes.txt"), "utf8")).toBe("草稿 skill-notes")
    expect(readlinkSync(skillLinkPath(project, "asset_draft"))).toBe(draft)
    expect(await assetById(db, "asset_draft")).toEqual(asset)
  })

  test("不给 storage ⇒ 老行为：不复制、不建链接（草稿停在作者沙箱）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox", "my-skill")
    await writeSkill(source, "沙箱里的 skill")

    await createDraftAsset({
      db,
      owner: { id: "u1", name: "甲民警", department: "经侦支队" },
      name: "沙箱草稿",
      description: "没有 storage",
      category: "intelligence",
      id: "asset_sandbox",
      now: 10,
    })

    expect(existsSync(draftDirectory(root, "asset_sandbox"))).toBe(false)
  })

  test("分类不合法 ⇒ 一个文件都不复制（校验在落盘之前）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-skill")
    await writeSkill(source, "不该被复制")

    let 抛错: unknown
    try {
      await createDraftAsset({
        db,
        owner: { id: "u1", name: "甲民警", department: "经侦支队" },
        name: "兜底草稿",
        description: "不该建成",
        category: "__other__",
        id: "asset_bad",
        now: 10,
        storage: { root, sourceDirectory: source, projectDirectory: project },
      })
    } catch (error) {
      抛错 = error
    }
    expect(抛错).toBeInstanceOf(AssetMetadataError)

    expect(existsSync(draftDirectory(root, "asset_bad"))).toBe(false)
    expect(await listAssets(db)).toEqual([])
  })

  test("删草稿 ⇒ /draft/<id> 一起删掉（force 好，重复删不报错）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-skill")
    await writeSkill(source, "要删的草稿")

    await createDraftAsset({
      db,
      owner: { id: "u1", name: "甲民警", department: "经侦支队" },
      name: "待删草稿",
      description: "删掉",
      category: "intelligence",
      id: "asset_del",
      now: 10,
      storage: { root, sourceDirectory: source, projectDirectory: project },
    })

    expect(await discardAsset({ db, root, assetId: "asset_del" })).toBe(true)
    expect(existsSync(draftDirectory(root, "asset_del"))).toBe(false)
    expect(await assetById(db, "asset_del")).toBeUndefined()
  })
})

describe("createDraftAsset · 站点技能草稿（029 FR-006）", () => {
  test("FR-006：site_skill 草稿复制到 /draft/<id>、写 type/siteId，且不建项目 skill 链接", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-site-skill")
    await writeSkill(source, "站点技能内容")

    const asset = await createDraftAsset({
      db,
      owner: { id: "u1", name: "甲民警", department: "经侦支队" },
      name: "资金流向站点技能",
      description: "站点技能草稿",
      category: "intelligence",
      id: "asset_site",
      now: 10,
      type: "site_skill",
      siteId: "fund_flow",
      storage: { root, sourceDirectory: source, projectDirectory: project },
    })

    expect(asset.type).toBe("site_skill")
    expect(asset.siteId).toBe("fund_flow")
    expect(asset.status).toBe("draft")
    const draft = draftDirectory(root, "asset_site")
    expect(readFileSync(join(draft, "SKILL.md"), "utf8")).toBe("站点技能内容")
    expect(readFileSync(join(draft, "references", "notes.txt"), "utf8")).toBe("站点技能内容-notes")
    // 站点技能不进内核普通 skill 扫描面：项目里既没有链接，也不该建 `.opencode`。
    expect(existsSync(skillLinkPath(project, "asset_site"))).toBe(false)
    expect(existsSync(join(project, ".opencode"))).toBe(false)
    expect(await assetById(db, "asset_site")).toEqual(asset)
  })

  test("FR-006：省略 type 时仍是普通 skill，照旧建项目链接且 siteId 为 null", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-skill")
    await writeSkill(source, "普通 skill")

    const asset = await createDraftAsset({
      db,
      owner: { id: "u1", name: "甲民警", department: "经侦支队" },
      name: "普通技能",
      description: "默认类型",
      category: "intelligence",
      id: "asset_plain",
      now: 10,
      storage: { root, sourceDirectory: source, projectDirectory: project },
    })

    expect(asset.type).toBe("skill")
    expect(asset.siteId).toBeNull()
    expect(readlinkSync(skillLinkPath(project, "asset_plain"))).toBe(draftDirectory(root, "asset_plain"))
  })

  test("FR-006：site_skill 写库失败只清理草稿副本，不建也不摘项目链接", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-site-skill")
    await writeSkill(source, "站点技能内容")
    await insertAsset(db, metadata({ id: "asset_site_dup", status: "draft" }))

    // 项目里本来有一条同 id 的链接（别的链路建的）：site_skill 既不建链，失败补偿也不许摘它。
    const 原有目标 = join(project, "preexisting")
    await mkdir(原有目标, { recursive: true })
    await writeFile(join(原有目标, "SKILL.md"), "原有")
    const 链接 = skillLinkPath(project, "asset_site_dup")
    await mkdir(dirname(链接), { recursive: true })
    await symlink(原有目标, 链接, "junction")

    const error = await failure(() =>
      createDraftAsset({
        db,
        owner: { id: "u1", name: "甲民警", department: "经侦支队" },
        name: "重复站点技能",
        description: "撞主键",
        category: "intelligence",
        id: "asset_site_dup",
        now: 10,
        type: "site_skill",
        siteId: "fund_flow",
        storage: { root, sourceDirectory: source, projectDirectory: project },
      }),
    )

    expect(pgErrorCode(error)).toBe("23505")
    expect(await exists(draftDirectory(root, "asset_site_dup"))).toBe(false)
    expect(readlinkSync(链接)).toBe(原有目标)
  })

  test("FR-006：site_skill 缺 siteId ⇒ 元数据校验先于复制，零残留（不建目录、不写行）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "my-site-skill")
    await writeSkill(source, "站点技能内容")

    let 抛错: unknown
    try {
      await createDraftAsset({
        db,
        owner: { id: "u1", name: "甲民警", department: "经侦支队" },
        name: "缺站点标识的技能",
        description: "不该落盘",
        category: "intelligence",
        id: "asset_site_no_id",
        now: 10,
        type: "site_skill",
        storage: { root, sourceDirectory: source, projectDirectory: project },
      })
    } catch (error) {
      抛错 = error
    }

    if (!(抛错 instanceof AssetMetadataError)) throw new Error(`期望 AssetMetadataError，得到：${String(抛错)}`)
    expect(抛错.issues.some((issue) => issue.field === "siteId")).toBe(true)
    expect(existsSync(draftDirectory(root, "asset_site_no_id"))).toBe(false)
    expect(await listAssets(db)).toEqual([])
  })

  test("FR-006：site_skill 缺 siteId 且源目录不存在 ⇒ 先报元数据错（校验在复制 / 读源之前）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const project = join(tempRoot(), "sandbox", "u1", "proj_1")
    const source = join(project, "not-exist")

    let 抛错: unknown
    try {
      await createDraftAsset({
        db,
        owner: { id: "u1", name: "甲民警", department: "经侦支队" },
        name: "缺站点标识的技能",
        description: "不该读取源目录",
        category: "intelligence",
        id: "asset_site_missing_source",
        now: 10,
        type: "site_skill",
        storage: { root, sourceDirectory: source, projectDirectory: project },
      })
    } catch (error) {
      抛错 = error
    }

    // 若校验落后于复制，这里会先撞上源目录不存在（fs 错误）而不是元数据错。
    if (!(抛错 instanceof AssetMetadataError)) throw new Error(`期望 AssetMetadataError，得到：${String(抛错)}`)
    expect(抛错.issues.some((issue) => issue.field === "siteId")).toBe(true)
    expect(existsSync(draftDirectory(root, "asset_site_missing_source"))).toBe(false)
    expect(await listAssets(db)).toEqual([])
  })
})

describe("storeAsset · 提交 / 复制", () => {
  test("提交：文件复制到目标目录，元数据同时落库", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "原始 skill")
    const target = pendingDirectory(root, "asset_1")

    const stored = await storeAsset({ db, root, metadata: metadata(), sourceDirectory: source, targetDirectory: target })

    expect(stored.id).toBe("asset_1")
    expect(await assetById(db, "asset_1")).toEqual(metadata())
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("原始 skill")
    expect(await readFile(join(target, "references", "notes.txt"), "utf8")).toBe("原始 skill-notes")
  })

  test("复制：以已有目录为源、新 id 为目标，两份资产都完整", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "可复制的 skill")
    const firstTarget = pendingDirectory(root, "asset_1")
    await storeAsset({ db, root, metadata: metadata(), sourceDirectory: source, targetDirectory: firstTarget })

    const copy = metadata({ id: "asset_2", name: "资金流水分析（副本）", createdAt: 2_000, updatedAt: 2_000 })
    const secondTarget = pendingDirectory(root, "asset_2")
    await storeAsset({ db, root, metadata: copy, sourceDirectory: firstTarget, targetDirectory: secondTarget })

    expect(await assetById(db, "asset_1")).toEqual(metadata())
    expect(await assetById(db, "asset_2")).toEqual(copy)
    expect(await readFile(join(secondTarget, "SKILL.md"), "utf8")).toBe("可复制的 skill")
  })

  test("写库失败要补偿：复制出来的目标目录被清掉，旧数据不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await insertAsset(db, metadata())

    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "会失败的新版本")
    const target = pendingDirectory(root, "asset_2")

    const error = await failure(() =>
      storeAsset({ db, root, metadata: metadata({ id: "asset_1" }), sourceDirectory: source, targetDirectory: target }),
    )

    expect(pgErrorCode(error)).toBe("23505")
    expect(await exists(target)).toBe(false)
    expect(await assetById(db, "asset_1")).toEqual(metadata())
  })

  test("不合法的元数据不复制文件、不写库", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "不该被复制")
    const target = pendingDirectory(root, "asset_1")

    const error = await failure(() =>
      storeAsset({
        db,
        root,
        metadata: metadata({ name: "" }),
        sourceDirectory: source,
        targetDirectory: target,
      }),
    )

    expect(error.message).toContain("资产元数据不合法")
    expect(await exists(target)).toBe(false)
    expect(await assetById(db, "asset_1")).toBeUndefined()
  })

  test("目标目录必须位于资产根内：越界路径在复制前就被拒绝", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "越界")

    const error = await failure(() =>
      storeAsset({
        db,
        root,
        metadata: metadata(),
        sourceDirectory: source,
        targetDirectory: join(root, "..", "escape"),
      }),
    )

    expect(error.message).toContain("不在资产根")
    expect(await assetById(db, "asset_1")).toBeUndefined()
  })

  test("目标已存在：报错、不写库、旧目标保持原样", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "新内容")
    const target = pendingDirectory(root, "asset_1")
    await mkdir(target, { recursive: true })
    await writeFile(join(target, "SKILL.md"), "旧内容")

    const error = await failure(() =>
      storeAsset({ db, root, metadata: metadata(), sourceDirectory: source, targetDirectory: target }),
    )

    expect(error.message).toContain("目标目录已存在")
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("旧内容")
    expect(await assetById(db, "asset_1")).toBeUndefined()
  })
})

describe("transitionAsset · 生命周期流转（T008）", () => {
  /**
   * T009 起，流转入口只收「我是谁」+ 授权行，角色由 `authorizeTransition()` 派生。
   * 这几条授权是**显式传入**的：既让用例专注于流转本身，也让 `raceOnUpdate` 的
   * `execute` 计数保持「第 2 次 = 生命周期 update」（不额外插一条 `grantsFor` 查询）。
   */
  const 作者 = { userId: "u1", department: "经侦支队" }
  const 业务管理员 = { userId: "u2", department: "法制支队" }
  const 系统管理员 = { userId: "u3", department: "科信支队" }
  const 审 = [{ resourceType: "skill", resourceId: "asset_1", perm: "review" }]
  const 管 = [{ resourceType: "skill", resourceId: "asset_1", perm: "admin" }]

  const 发布目录 = (root: string) =>
    publishDirectory(root, "skill", { visibility: "department", department: "经侦支队" }, "asset_1")
  const 待审目录 = (root: string) => pendingDirectory(root, "asset_1")

  function codeOf(error: Error): string | undefined {
    return error instanceof AssetTransitionError ? error.code : undefined
  }

  async function seedSkill(
    db: ProductionDb["db"],
    overrides: Partial<AssetMetadata> = {},
  ): Promise<void> {
    await insertAsset(db, metadata({ status: "draft", ...overrides }))
  }

  /** 走真实主路径到「已发布」，各步时间戳固定。 */
  async function publishToV1(db: ProductionDb["db"], root: string, source: string): Promise<void> {
    await seedSkill(db)
    // 提交审核从 `<root>/draft/<id>` 取内容（2026-11-01）：把夹具的沙箱内容先放进草稿副本。
    await copyDirectory(source, draftDirectory(root, "asset_1"))
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      grants: 审,
      now: 2_001,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: 管,
      now: 2_002,
    })
  }

  /** 某可见范围的发布目录；`department` 需要部门段，其余三档不需要。 */
  function 可见范围发布目录(root: string, visibility: AssetVisibility): string {
    return visibility === "department"
      ? publishDirectory(root, "skill", { visibility, department: "经侦支队" }, "asset_1")
      : publishDirectory(root, "skill", { visibility }, "asset_1")
  }

  /** 直接把资产种成「迭代中、作者已提交新版」——只给「发布/回滚」那几条用例当前置。 */
  async function 种迭代中(
    db: ProductionDb["db"],
    root: string,
    options: { 版本: number; 待审内容: string; visibility?: AssetVisibility },
  ): Promise<void> {
    const visibility = options.visibility ?? "department"
    await seedSkill(db, {
      status: "iterating",
      version: options.版本,
      visibility,
      publishedAt: 1_500,
      iterationNote: "补一条口径",
      iterationWorkspace: "u1/p1/.openhive/iterations/asset_1",
    })
    const 发布 = 可见范围发布目录(root, visibility)
    await mkdir(发布, { recursive: true })
    await writeFile(join(发布, "SKILL.md"), "v1")
    await mkdir(待审目录(root), { recursive: true })
    await writeFile(join(待审目录(root), "SKILL.md"), options.待审内容)
  }

  /**
   * 让第 2 次 `execute`（= 生命周期 update）之前先有别人改掉状态。
   *
   * 不 mock 数据库：它仍走真 PG，只是把「并发写入先落地」这件确定的事排在 update 前面，
   * 于是条件更新命中 0 行——这正是并发时唯一能观察到的真实形态（`#005-13`）。
   */
  async function raceOnUpdate(real: AssetTarget, before: SQL): Promise<AssetTarget> {
    let calls = 0
    return {
      execute(query) {
        calls += 1
        if (calls !== 2) return real.execute(query)
        return Promise.resolve(real.execute(before)).then(() => real.execute(query))
      },
    }
  }

  test("主路径：提交 → 业务通过 → 技术发布，文件随状态迁移", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)

    const submitted = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })
    expect(submitted.status).toBe("in_review")
    expect(submitted.updatedAt).toBe(2_000)
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v1")

    const approved = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      grants: 审,
      now: 2_001,
    })
    expect(approved.status).toBe("pending_tech")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v1")

    const published = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: 管,
      now: 2_002,
    })
    expect(published.status).toBe("published")
    expect(published.publishedAt).toBe(2_002)
    expect(await exists(待审目录(root))).toBe(false)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("技术发布成功后：草稿副本被删、项目链接改指发布目录", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const 项目目录 = join(沙箱根, 作者.userId, "p1")
    const 草稿 = draftDirectory(root, "a-pub")
    const 发布 = publishDirectory(
      root,
      "skill",
      { visibility: "department", department: "经侦支队" },
      "a-pub",
    )
    await seedSkill(db, { id: "a-pub", status: "pending_tech" })
    await mkdir(join(root, "pending", "a-pub"), { recursive: true })
    await writeFile(join(root, "pending", "a-pub", "SKILL.md"), "待发布的内容")
    await mkdir(草稿, { recursive: true })
    await writeFile(join(草稿, "SKILL.md"), "草稿副本")
    await mkdir(join(项目目录, ".opencode", "skill"), { recursive: true })
    await symlink(草稿, join(项目目录, ".opencode", "skill", "a-pub"), "junction")

    await transitionAsset({
      db,
      root,
      assetId: "a-pub",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: [{ resourceType: "skill", resourceId: "a-pub", perm: "admin" }],
      workspaceRoot: 沙箱根,
    })

    // 草稿副本已经过期（提交后不再被任何路径读取）：发布成功就该删掉。
    expect(await exists(草稿)).toBe(false)
    // 项目里原来指着草稿副本的链接，改指新的发布目录。
    expect(readlinkSync(join(项目目录, ".opencode", "skill", "a-pub"))).toBe(发布)
  })

  test("草稿副本已不存在、项目里仍指着它的链接：发布后照样改指（历史坏链接自愈）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const 项目目录 = join(沙箱根, 作者.userId, "p1")
    const 草稿 = draftDirectory(root, "a-pub")
    const 链接 = join(项目目录, ".opencode", "skill", "a-pub")
    const 发布 = publishDirectory(
      root,
      "skill",
      { visibility: "department", department: "经侦支队" },
      "a-pub",
    )
    await seedSkill(db, { id: "a-pub", status: "pending_tech" })
    await mkdir(join(root, "pending", "a-pub"), { recursive: true })
    await writeFile(join(root, "pending", "a-pub", "SKILL.md"), "待发布的内容")
    await mkdir(草稿, { recursive: true })
    await mkdir(join(项目目录, ".opencode", "skill"), { recursive: true })
    await symlink(草稿, 链接, "junction")
    // 上一次「删成功、重指失败」的形态：副本没了，链接还指着它。
    await rm(草稿, { recursive: true, force: true })

    await transitionAsset({
      db,
      root,
      assetId: "a-pub",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: [{ resourceType: "skill", resourceId: "a-pub", perm: "admin" }],
      workspaceRoot: 沙箱根,
    })

    // 历史坏链接不该因为「副本已不存在」就永远没人修。
    expect(readlinkSync(链接)).toBe(发布)
  })

  /**
   * 契约在 2026-11-01 最终修复轮改过一次，**这里是改后契约**：
   *
   * `workspaceRoot` 未传时，既不知道去哪个沙箱重指，就**也不能删草稿副本**——副本是那条
   * 退化路径的唯一退路。旧行为「跳过重指、照删副本」会把项目里的链接变成一个指向
   * 已删目录的死链：服务层默认值自己产出坏状态，这比「少清理一次」糟得多。
   */
  test("workspaceRoot 未传：不重指、也不删草稿副本（副本是退化路径的唯一退路）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const 项目目录 = join(沙箱根, 作者.userId, "p1")
    const 草稿 = draftDirectory(root, "a-pub")
    const 链接 = join(项目目录, ".opencode", "skill", "a-pub")
    await seedSkill(db, { id: "a-pub", status: "pending_tech" })
    await mkdir(join(root, "pending", "a-pub"), { recursive: true })
    await writeFile(join(root, "pending", "a-pub", "SKILL.md"), "待发布的内容")
    await mkdir(草稿, { recursive: true })
    await writeFile(join(草稿, "SKILL.md"), "草稿副本")
    await mkdir(join(项目目录, ".opencode", "skill"), { recursive: true })
    await symlink(草稿, 链接, "junction")

    const published = await transitionAsset({
      db,
      root,
      assetId: "a-pub",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: [{ resourceType: "skill", resourceId: "a-pub", perm: "admin" }],
    })

    expect(published.status).toBe("published")
    // 副本还在——删掉它，下面那条链接就成了断链。
    expect(await exists(草稿)).toBe(true)
    expect(await readFile(join(草稿, "SKILL.md"), "utf8")).toBe("草稿副本")
    // 没给沙箱根 ⇒ 不知道去哪个沙箱找链接，一个都不动（服务层不读 env）；
    // 链接仍指向仍存在的副本 ⇒ 仍然可用。
    expect(readlinkSync(链接)).toBe(草稿)
    expect(await exists(链接)).toBe(true)
  })

  test("重指失败：发布仍成功、副本照删，并记一条警告", async () => {
    const db = await freshDb()
    const root = tempRoot()
    // 沙箱根指向一个普通文件：枚举第一层就 ENOTDIR ⇒ retarget 返回 failed，而不是抛。
    const 坏沙箱根 = join(tmpdir(), `openhive-asset-badroot-${randomUUID()}`)
    roots.push(坏沙箱根)
    const 草稿 = draftDirectory(root, "a-pub")
    await seedSkill(db, { id: "a-pub", status: "pending_tech" })
    await mkdir(join(root, "pending", "a-pub"), { recursive: true })
    await writeFile(join(root, "pending", "a-pub", "SKILL.md"), "待发布的内容")
    await mkdir(草稿, { recursive: true })
    await writeFile(join(草稿, "SKILL.md"), "草稿副本")
    await writeFile(坏沙箱根, "不是目录")

    const 警告: unknown[][] = []
    const 原warn = console.warn
    console.warn = (...args: unknown[]) => {
      警告.push(args)
    }
    let published
    try {
      published = await transitionAsset({
        db,
        root,
        assetId: "a-pub",
        action: "publish_tech",
        viewer: 系统管理员,
        grants: [{ resourceType: "skill", resourceId: "a-pub", perm: "admin" }],
        workspaceRoot: 坏沙箱根,
      })
    } finally {
      console.warn = 原warn
    }

    expect(published.status).toBe("published")
    expect(await exists(草稿)).toBe(false)
    expect(警告.some((参数) => String(参数[0]).includes("重指链接失败"))).toBe(true)
  })

  test("驳回回草稿：必须带理由，已提交的文件留在 pending 等下次覆盖", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })

    const missingReason = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "reject_business",
        viewer: 业务管理员,
        grants: 审,
        reason: "   ",
        now: 2_001,
      }),
    )
    expect(codeOf(missingReason)).toBe("reason_required")
    expect((await assetById(db, "asset_1"))?.status).toBe("in_review")

    const rejected = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "reject_business",
      viewer: 业务管理员,
      grants: 审,
      reason: "只适用于本专案，不可泛化",
      now: 2_002,
    })
    expect(rejected.status).toBe("draft")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("迭代发布：版本不再 +1，新版本替换旧版并刷新发布时间", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 种迭代中(db, root, { 版本: 2, 待审内容: "v2" })

    const republished = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_iteration",
      viewer: 系统管理员,
      grants: 管,
      now: 3_001,
    })
    expect(republished.status).toBe("published")
    expect(republished.version).toBe(2)
    expect(republished.publishedAt).toBe(3_001)
    expect(await exists(待审目录(root))).toBe(false)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v2")
  })

  test("迭代发布改范围：新目录落在 global，旧部门目录被清掉（内核不会扫到旧版）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 部门目录 = 发布目录(root)
    await 种迭代中(db, root, { 版本: 2, 待审内容: "v2", visibility: "department" })

    const republished = await transitionAsset({
      db, root, assetId: "asset_1", action: "publish_iteration",
      viewer: 系统管理员, grants: 管, visibility: "global", now: 3_001,
    })

    const 全局目录 = publishDirectory(root, "skill", { visibility: "global" }, "asset_1")
    expect(republished.status).toBe("published")
    expect(republished.visibility).toBe("global")
    expect(await readFile(join(全局目录, "SKILL.md"), "utf8")).toBe("v2")
    // 旧范围副本既不在 pending 也不在新 target，不清理就会被内核按目录扫描继续加载。
    expect(await exists(部门目录)).toBe(false)
    expect(await exists(待审目录(root))).toBe(false)
  })

  test("迭代发布把范围从「指定人员」改成本部门：旧 targeted 目录被清掉（需求 3b）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 指定人员目录 = publishDirectory(root, "skill", { visibility: "targeted" }, "asset_1")
    await 种迭代中(db, root, { 版本: 2, 待审内容: "v2", visibility: "targeted" })

    const republished = await transitionAsset({
      db, root, assetId: "asset_1", action: "publish_iteration",
      viewer: 系统管理员, grants: 管, visibility: "department", now: 3_001,
    })

    expect(republished.visibility).toBe("department")
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v2")
    // 「指定人员」与部门 / 全局一样有自己的发布目录，改范围后旧那份同样要清。
    expect(await exists(指定人员目录)).toBe(false)
  })

  test("下线只改状态、不搬目录；重新上线刷新发布时间", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    const offline = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "take_offline",
      viewer: 系统管理员,
      grants: 管,
      now: 4_000,
    })
    expect(offline.status).toBe("offline")
    expect(offline.publishedAt).toBe(2_002)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")

    const online = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "bring_online",
      viewer: 系统管理员,
      grants: 管,
      now: 4_001,
    })
    expect(online.status).toBe("published")
    expect(online.publishedAt).toBe(4_001)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("归档：目录移到 archive，终态不能再流转", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    const archived = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "archive",
      viewer: 系统管理员,
      grants: 管,
      now: 5_000,
    })
    expect(archived.status).toBe("archived")
    expect(archived.archivedAt).toBe(5_000)
    expect(await exists(发布目录(root))).toBe(false)
    expect(await readFile(join(archiveDirectory(root, "asset_1"), "SKILL.md"), "utf8")).toBe("v1")

    const again = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "take_offline",
        viewer: 系统管理员,
        grants: 管,
        now: 5_001,
      }),
    )
    expect(codeOf(again)).toBe("invalid_source")
    expect(await assetById(db, "asset_1")).toEqual(archived)
  })

  test("越权 / 非法源状态：元数据与文件都不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db, { status: "in_review" })
    await mkdir(待审目录(root), { recursive: true })
    await writeFile(join(待审目录(root), "SKILL.md"), "审核中")

    const unauthorized = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "approve_business",
        viewer: 作者,
        grants: [],
        now: 2_000,
      }),
    )
    expect(codeOf(unauthorized)).toBe("actor_not_allowed")

    const invalidSource = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        now: 2_001,
      }),
    )
    expect(codeOf(invalidSource)).toBe("invalid_source")

    expect((await assetById(db, "asset_1"))?.status).toBe("in_review")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("审核中")
  })

  test("提交审核的草稿副本缺失：报 draft_content_missing，不碰库也不建目录", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db)

    const missing = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "submit_review",
        viewer: 作者,
        grants: [],
        now: 2_000,
      }),
    )
    expect(codeOf(missing)).toBe("draft_content_missing")
    expect((await assetById(db, "asset_1"))?.status).toBe("draft")
    expect(await exists(待审目录(root))).toBe(false)
  })

  // MCP 自 2026-11-02 起复用 7 状态机（`mcp-lifecycle.test.ts` 覆盖）；知识库仍未实现。
  test("知识库不走 Skill 7 状态机", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db, { type: "knowledge_base" })

    const error = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "submit_review",
        viewer: 作者,
        grants: [],
        now: 2_000,
      }),
    )
    expect(codeOf(error)).toBe("unsupported_asset_type")
    expect((await assetById(db, "asset_1"))?.status).toBe("draft")
    expect(await exists(待审目录(root))).toBe(false)
  })

  test("个人可见范围的资产发布：给领域错误码，不漏出存储层的裸 Error（出口才能翻成 409）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db, { visibility: "personal" })

    // 提交与业务审核都不碰共享目录，「个人」资产能一路走到「待技术发布」——这条路径现实中可达。
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      grants: 审,
      now: 2_001,
    })

    const error = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        now: 2_002,
      }),
    )
    // 裸 Error 没有 code ⇒ HTTP 出口认不出 ⇒ 500（010 真栈实得）。业务前提必须带 code。
    expect(codeOf(error)).toBe("personal_asset_not_shared")
    expect(error.message).toContain("个人资产")

    // 拒绝发生在写库与搬文件之前：状态与待审目录都保持原样。
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("并发改状态：条件更新落空 ⇒ 复制出来的文件被收回，别人的状态不被覆盖", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)

    const racing = await raceOnUpdate(db, sql`update auth.asset set status = 'offline' where id = 'asset_1'`)
    const error = await failure(() =>
      transitionAsset({
        db: racing,
        root,
        assetId: "asset_1",
        action: "submit_review",
        viewer: 作者,
        grants: [],
        now: 2_000,
      }),
    )

    expect(codeOf(error)).toBe("concurrent_transition")
    expect(await exists(待审目录(root))).toBe(false)
    expect((await assetById(db, "asset_1"))?.status).toBe("offline")
  })

  test("迭代发布时并发改状态：旧版本与新版 pending 一起回滚", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 种迭代中(db, root, { 版本: 2, 待审内容: "v2" })

    const racing = await raceOnUpdate(db, sql`update auth.asset set status = 'offline' where id = 'asset_1'`)
    const error = await failure(() =>
      transitionAsset({
        db: racing,
        root,
        assetId: "asset_1",
        action: "publish_iteration",
        viewer: 系统管理员,
        grants: 管,
        now: 3_001,
      }),
    )

    expect(codeOf(error)).toBe("concurrent_transition")
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v2")
    expect((await assetById(db, "asset_1"))?.status).toBe("offline")
  })

  /**
   * 数据完整性（2026-11-01 终审）：`publish_iteration` 与 `abort_iteration` 都是
   * `iterating → published`，**只比状态分不出是谁完成的**。
   *
   * 交错窗口：publish 已把 pending 的 v2 搬进发布目录（v1 进 `.bak-*`）、库还没写；abort 抢先
   * 落库（version 回退到 1、说明清空、工作副本清空）。publish 的条件更新落空后若只判
   * `status === published`，就会误认成「并发请求完成了同一条 publish」⇒ `commit()` 删掉备份。
   * 结果：线上是不该发布的 v2，库里是已放弃的 v1，审核闸门被绕过且无审计。
   */
  test("迭代发布 vs 放弃并发：abort 先落库 ⇒ 不把放弃当已完成，旧版备份必须放回、pending 不丢", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 种迭代中(db, root, { 版本: 2, 待审内容: "v2" })

    // 在 publish 的条件 update 之前，插一条 abort 已经落库的写入。
    const racing = await raceOnUpdate(
      db,
      sql`update auth.asset set status = 'published', version = 1, iteration_note = '', iteration_workspace = null where id = 'asset_1'`,
    )
    const error = await failure(() =>
      transitionAsset({
        db: racing,
        root,
        assetId: "asset_1",
        action: "publish_iteration",
        viewer: 系统管理员,
        grants: 管,
        now: 3_001,
      }),
    )

    expect(codeOf(error)).toBe("concurrent_transition")

    // 线上仍是 v1：只有 `.bak-*` 里的旧版被放回，才读得到这个内容。
    // （修复路径里备份是被 rollback **改名回目标**，不是留下——所以下面断言「没有残留备份」，
    //  v1 本身才是「备份没被 commit 删掉」的证据。）
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
    const 备份 = (await readdir(dirname(发布目录(root)))).filter((name) => name.includes(".bak-"))
    expect(备份).toEqual([])

    // pending 里的 v2 没丢：回滚把新版退回源。
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v2")

    // 库里是 abort 的结果，不是 publish 的。
    const 行 = await assetById(db, "asset_1")
    expect(行?.status).toBe("published")
    expect(行?.version).toBe(1)
    expect(行?.iterationNote).toBe("")
  })

  test("迭代：发起把发布目录复制到工作副本，发布目录一个字没变、库里记下说明与路径", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    const iterating = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条统计口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })

    expect(iterating.status).toBe("iterating")
    expect(iterating.version).toBe(2)
    expect(iterating.publishedAt).toBe(2_002)
    expect(iterating.iterationNote).toBe("补一条统计口径")
    expect(iterating.iterationWorkspace).toBe("u1/p1/.openhive/iterations/asset_1")

    const 工作副本 = join(沙箱根, "u1", "p1", ".openhive", "iterations", "asset_1")
    expect(await readFile(join(工作副本, "SKILL.md"), "utf8")).toBe("v1")
    expect(await readFile(join(工作副本, "references", "notes.txt"), "utf8")).toBe("v1-notes")
    // 线上那份**一个字没变**：迭代期间民警用的还是旧版。
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("迭代：非作者发起 ⇒ actor_not_allowed，且一个文件都没搬", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "start_iteration",
        viewer: 业务管理员, // 有 review，没有 write
        grants: 审,
        reason: "我想改",
        workspaceRoot: 沙箱根,
        projectId: "p1",
        now: 3_000,
      }),
    )
    expect(codeOf(错误)).toBe("actor_not_allowed")
    expect(existsSync(join(沙箱根, "u1"))).toBe(false)
    expect((await assetById(db, "asset_1"))?.status).toBe("published")
  })

  test("迭代：说明为空 ⇒ reason_required，状态不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    expect(
      codeOf(
        await failure(() =>
          transitionAsset({
            db,
            root,
            assetId: "asset_1",
            action: "start_iteration",
            viewer: 作者,
            grants: [],
            reason: "   ",
            workspaceRoot: 沙箱根,
            projectId: "p1",
            now: 3_000,
          }),
        ),
      ),
    ).toBe("reason_required")
    expect((await assetById(db, "asset_1"))?.status).toBe("published")
  })

  test("迭代：再次发起以线上为准，工作副本里未提交的改动被覆盖", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)

    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "第一次",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })
    const 工作副本 = join(沙箱根, "u1", "p1", ".openhive", "iterations", "asset_1")
    await writeFile(join(工作副本, "SKILL.md"), "改了一半没提交")

    // 放弃再发起一次（发布会把 version 加回去；这里要验的是「覆盖」不是版本号）。
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "abort_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_001,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "第二次",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_002,
    })

    expect(await readFile(join(工作副本, "SKILL.md"), "utf8")).toBe("v1")
    expect((await assetById(db, "asset_1"))?.iterationNote).toBe("第二次")
  })

  test("迭代：submit_iteration 把工作副本搬进 pending，改了哪个字就是哪个字", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条统计口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })

    const 工作副本 = join(沙箱根, "u1", "p1", ".openhive", "iterations", "asset_1")
    await writeFile(join(工作副本, "SKILL.md"), "v2-作者改过")

    const 提交 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_001,
    })
    expect(提交.status).toBe("iterating")
    expect(提交.version).toBe(2)
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v2-作者改过")
    // 工作副本**不删**：作者可能还要再改一遍再提交（设计 §9 不自动清理）。
    expect(await readFile(join(工作副本, "SKILL.md"), "utf8")).toBe("v2-作者改过")
    // 提交后可发布。
    const 发布 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_iteration",
      viewer: 系统管理员,
      grants: 管,
      now: 3_002,
    })
    expect(发布.status).toBe("published")
    expect(发布.version).toBe(2)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v2-作者改过")
    expect(await exists(待审目录(root))).toBe(false)
  })

  /**
   * 可重复提交（设计 §4 / §9：「后一次覆盖前一次」）。
   *
   * 今天这条行为只靠 `copyDirectory(..., { replace: true })` 成立，没有用例钉住——
   * 改成非覆盖式（或改成「同名文件覆盖、多余文件保留」）不会红（`#004-03`）。
   * 判别式用**第一次独有的文件在第二次提交后消失**：只比对同名文件内容的话，
   * 两种实现都绿。
   */
  test("迭代：连续提交两次，第二次以工作副本当前内容整体覆盖 pending", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条统计口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })

    const 工作副本 = join(沙箱根, "u1", "p1", ".openhive", "iterations", "asset_1")
    await writeSkill(工作副本, "v2-第一次")
    await writeFile(join(工作副本, "obsolete.md"), "只有第一版才有的文件")

    const 第一次 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_001,
    })
    expect(第一次.version).toBe(2)
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v2-第一次")
    expect(await exists(join(待审目录(root), "obsolete.md"))).toBe(true)

    // 作者接着改：换内容，并把第一次那个文件删掉
    await writeSkill(工作副本, "v2-第二次，改过口径")
    await rm(join(工作副本, "obsolete.md"))

    const 第二次 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_002,
    })
    // 状态仍是 iterating、版本号不动：版本在发起那一刻已经 +1 了。
    expect(第二次.status).toBe("iterating")
    expect(第二次.version).toBe(2)
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v2-第二次，改过口径")
    expect(await readFile(join(待审目录(root), "references", "notes.txt"), "utf8")).toBe(
      "v2-第二次，改过口径-notes",
    )
    // 判别式：第一次独有的文件不能被留下。改成「合并式覆盖」时这里红。
    expect(await exists(join(待审目录(root), "obsolete.md"))).toBe(false)

    // 发布出去的是第二次的内容（不是第一次）。
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_iteration",
      viewer: 系统管理员,
      grants: 管,
      now: 3_003,
    })
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v2-第二次，改过口径")
    expect(await exists(join(发布目录(root), "obsolete.md"))).toBe(false)
  })

  test("迭代：没提交就发布 ⇒ iteration_not_submitted，发布目录不变", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条统计口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })

    expect(
      codeOf(
        await failure(() =>
          transitionAsset({
            db,
            root,
            assetId: "asset_1",
            action: "publish_iteration",
            viewer: 系统管理员,
            grants: 管,
            now: 3_001,
          }),
        ),
      ),
    ).toBe("iteration_not_submitted")
    expect((await assetById(db, "asset_1"))?.status).toBe("iterating")
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("迭代：abort 删 pending、清空两列、版本回退，工作副本仍在", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "v1")
    await publishToV1(db, root, source)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条统计口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })
    const 工作副本 = join(沙箱根, "u1", "p1", ".openhive", "iterations", "asset_1")
    // 种一份 pending（提交后放弃），abort 要把它删掉。
    await mkdir(待审目录(root), { recursive: true })
    await writeFile(join(待审目录(root), "SKILL.md"), "v2")
    expect(await exists(工作副本)).toBe(true)

    const 放弃 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "abort_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_001,
    })
    expect(放弃.status).toBe("published")
    // v1 发布时是 1，发起后 2，放弃回到 1。
    expect(放弃.version).toBe(1)
    expect(放弃.iterationNote).toBe("")
    expect(放弃.iterationWorkspace).toBeNull()
    expect(await exists(待审目录(root))).toBe(false)
    // 删用户项目里的文件是不可逆动作，abort 不碰它（设计 §9）。
    expect(await exists(工作副本)).toBe(true)
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  /**
   * abort 是管理员「解卡」的出口：库里 `iteration_workspace` 若是坏值（手工改库 / 历史数据），
   * 它不能自己先卡住。abort 只删 pending、清两列，**不需要**工作副本目录。
   */
  test("迭代：abort 不解析工作副本目录——库里 iteration_workspace 是坏值也能成功", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    await seedSkill(db, { status: "iterating", version: 2, iterationNote: "手工种" })
    await mkdir(发布目录(root), { recursive: true })
    await writeFile(join(发布目录(root), "SKILL.md"), "v1")
    // 直接改库：`insertAsset` 的形状校验管不到既有行，这正是「历史坏数据」的形态。
    await db.execute(sql`update auth.asset set iteration_workspace = 'C:/evil/x' where id = 'asset_1'`)

    const 放弃 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "abort_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_000,
    })
    expect(放弃.status).toBe("published")
    expect(放弃.version).toBe(1)
    expect(放弃.iterationWorkspace).toBeNull()
    // 线上那份不动（abort 只删 pending）。
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("迭代：version 已经是 1 时 abort 不再往下减（守卫 version >= 2）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    await seedSkill(db, { status: "iterating", version: 1, iterationNote: "手工种" })
    await mkdir(发布目录(root), { recursive: true })
    await writeFile(join(发布目录(root), "SKILL.md"), "v1")

    const 放弃 = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "abort_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      now: 3_000,
    })
    expect(放弃.status).toBe("published")
    expect(放弃.version).toBe(1)
  })

  test("迭代：工作副本缺失时提交 ⇒ source_directory_required（不是 500）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    await seedSkill(db, {
      status: "iterating",
      version: 2,
      iterationWorkspace: "u1/p1/.openhive/iterations/asset_1",
    })

    expect(
      codeOf(
        await failure(() =>
          transitionAsset({
            db,
            root,
            assetId: "asset_1",
            action: "submit_iteration",
            viewer: 作者,
            grants: [],
            workspaceRoot: 沙箱根,
            now: 3_000,
          }),
        ),
      ),
    ).toBe("source_directory_required")
    expect((await assetById(db, "asset_1"))?.status).toBe("iterating")
  })

  test("并发写者已完成同一流转：条件更新落空不回滚目标目录（不搬走别人的结果）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db, { status: "pending_tech" })
    await mkdir(待审目录(root), { recursive: true })
    await writeFile(join(待审目录(root), "SKILL.md"), "v1")

    // 模拟真并发：另一个写者已把**同一流转**落库（状态已是本调用的目标态），
    // 本调用的条件更新因此落空。真 PG 上这条路径另有 `real-pg.test.ts` 守（两条真连接）。
    const racing = await raceOnUpdate(db, sql`update auth.asset set status = 'published' where id = 'asset_1'`)
    const error = await failure(() =>
      transitionAsset({
        db: racing,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        now: 2_000,
      }),
    )

    expect(codeOf(error)).toBe("concurrent_transition")
    // 关键：本调用搬过去的文件不能被「回滚」搬回 pending——那等于抹掉并发写者已提交的结果
    // （真栈实测：Windows 上两条并发 rename 都回成功，输家以为自己搬了、其实没有）。
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
    expect(await exists(待审目录(root))).toBe(false)
    expect((await assetById(db, "asset_1"))?.status).toBe("published")
  })

  test("待发布目录已被并发搬走：抛 invalid_source，不把 fs 异常原样抛给调用方", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db, { status: "pending_tech" })
    // 故意不建 pending 目录：它已被另一次并发流转搬进了发布目录。

    const error = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        now: 2_000,
      }),
    )

    expect(codeOf(error)).toBe("invalid_source")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
  })

  test("两道关分离：作者不能自审，业务管理员不能发布，系统管理员不能业务审核", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })

    // 第一道关：作者（write）过不了业务审核。
    const selfReview = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "approve_business",
        viewer: 作者,
        grants: [],
        now: 2_001,
      }),
    )
    expect(codeOf(selfReview)).toBe("actor_not_allowed")
    expect((await assetById(db, "asset_1"))?.status).toBe("in_review")

    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      grants: 审,
      now: 2_002,
    })

    // 第二道关：审内容的人不能发布（admin 不蕴含 review 的镜像）。
    const reviewerPublish = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: 业务管理员,
        grants: 审,
        now: 2_003,
      }),
    )
    expect(codeOf(reviewerPublish)).toBe("actor_not_allowed")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("v1")

    // 管理的人不能回头补业务审核；授权先于状态判定，错误码不是 invalid_source。
    const adminReview = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "approve_business",
        viewer: 系统管理员,
        grants: 管,
        now: 2_004,
      }),
    )
    expect(codeOf(adminReview)).toBe("actor_not_allowed")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")

    const published = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_tech",
      viewer: 系统管理员,
      grants: 管,
      now: 2_005,
    })
    expect(published.status).toBe("published")
    expect(await readFile(join(发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("省略 grants 时从真库取授权（grantsFor 接线）：组授权 review 即可过业务关", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)

    await db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
      values ('u2', '010002', '乙民警', 'x', 'x', 'x', '法制支队', 'x', 0, 'h', 0)
    `)
    await db.execute(sql`insert into auth.role (id, name, role_type) values ('g_review', '业务审核组', 'group')`)
    await db.execute(sql`insert into auth.user_role (user_id, role_id) values ('u2', 'g_review')`)
    await db.execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('g_review', 'skill', 'asset_1', 'review')
    `)

    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      grants: [],
      now: 2_000,
    })

    const approved = await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      now: 2_001,
    })
    expect(approved.status).toBe("pending_tech")

    // 同一条路径对没有授权的用户仍要拦住（取到的空授权不能变成放行）。
    const stranger = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "publish_tech",
        viewer: { userId: "u9", department: "经侦支队" },
        now: 2_002,
      }),
    )
    expect(codeOf(stranger)).toBe("actor_not_allowed")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
  })

  test("没有任何权限的人不能提交别人的草稿：授权判定在搬文件之前", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db)

    const stranger = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "submit_review",
        viewer: { userId: "u9", department: "经侦支队" },
        grants: [],
        now: 2_000,
      }),
    )

    expect(codeOf(stranger)).toBe("actor_not_allowed")
    expect((await assetById(db, "asset_1"))?.status).toBe("draft")
    expect(await exists(待审目录(root))).toBe(false)
  })

  test("状态变化通知到人（T010）：提交通知审核人，通过通知作者 + 管理员，发布通知作者", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "v1")
    await seedSkill(db)

    for (const [id, name, dept] of [
      ["u2", "乙民警", "法制支队"],
      ["u3", "丙民警", "科信支队"],
    ] as const) {
      await db.execute(sql`
        insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
        values (${id}, ${`0100${id.slice(1)}`}, ${name}, 'x', 'x', 'x', ${dept}, 'x', 0, 'h', 0)
      `)
    }
    for (const [roleId, userId, perm] of [
      ["g_review", "u2", "review"],
      ["g_admin", "u3", "admin"],
    ] as const) {
      await db.execute(sql`insert into auth.role (id, name, role_type) values (${roleId}, ${roleId}, 'group')`)
      await db.execute(sql`insert into auth.user_role (user_id, role_id) values (${userId}, ${roleId})`)
      await db.execute(sql`
        insert into auth.role_resource (role_id, resource_type, resource_id, perm)
        values (${roleId}, 'skill', 'asset_1', ${perm})
      `)
    }

    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "submit_review",
      viewer: 作者,
      now: 2_000,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "approve_business",
      viewer: 业务管理员,
      now: 2_001,
    })
    await transitionAsset({
      db,
      root,
      assetId: "asset_1",
      action: "publish_tech",
      viewer: 系统管理员,
      now: 2_002,
    })

    const rows = rowsOf(
      await db.execute(sql`
        select recipient_id, action from auth.asset_notification
        order by created_at, action, recipient_id
      `),
    ).map((row) => [String(row.recipient_id), String(row.action)])

    expect(rows).toEqual([
      ["u2", "submit_review"],
      ["u1", "approve_business"],
      ["u3", "approve_business"],
      ["u1", "publish_tech"],
    ])
  })

  test("通知写库失败：流转已生效，抛 AssetNotificationError（不回滚状态）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSkill(db, { status: "in_review" })
    await db.execute(sql`drop table auth.asset_notification`)

    const error = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: "asset_1",
        action: "approve_business",
        viewer: 业务管理员,
        grants: 审,
        now: 2_000,
      }),
    )

    if (!(error instanceof AssetNotificationError)) throw new Error(`期望 AssetNotificationError，得到：${error}`)
    expect(error.code).toBe("notification_failed")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
  })

  test("个人资产发布时选定「本部门」：状态、可见范围与文件一起落地", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "个人稿")
    // 创建时选了个人可见（`create_skill_draft` 的默认值）：发布前必须由发布者补选共享范围。
    await seedSkill(db, { visibility: "personal" })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "submit_review",
      viewer: 作者, grants: [], now: 2_000,
    })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "approve_business",
      viewer: 业务管理员, grants: 审, now: 2_001,
    })

    const published = await transitionAsset({
      db, root, assetId: "asset_1", action: "publish_tech",
      viewer: 系统管理员, grants: 管, visibility: "department", now: 2_002,
    })

    expect(published.status).toBe("published")
    expect(published.visibility).toBe("department")
    expect(await exists(join(发布目录(root), "SKILL.md"))).toBe(true)
    expect(await exists(待审目录(root))).toBe(false)
  })

  test("发布者可以改作者原先选的共享范围：部门 → 全局，文件落到 global/", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "部门稿")
    await seedSkill(db)
    await transitionAsset({
      db, root, assetId: "asset_1", action: "submit_review",
      viewer: 作者, grants: [], now: 2_000,
    })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "approve_business",
      viewer: 业务管理员, grants: 审, now: 2_001,
    })

    const published = await transitionAsset({
      db, root, assetId: "asset_1", action: "publish_tech",
      viewer: 系统管理员, grants: 管, visibility: "global", now: 2_002,
    })

    expect(published.visibility).toBe("global")
    expect(await exists(join(root, "global", "skills", "asset_1", "SKILL.md"))).toBe(true)
    expect(await exists(发布目录(root))).toBe(false)
  })

  test("选「本部门」但资产没有部门信息：department_missing，状态与文件不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "无部门稿")
    // 个人可见时元数据校验不要求部门（`metadata.ts:149`），所以这条脏数据进得来。
    await seedSkill(db, { visibility: "personal", department: "" })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "submit_review",
      viewer: 作者, grants: [], now: 2_000,
    })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "approve_business",
      viewer: 业务管理员, grants: 审, now: 2_001,
    })

    const error = await failure(() =>
      transitionAsset({
        db, root, assetId: "asset_1", action: "publish_tech",
        viewer: 系统管理员, grants: 管, visibility: "department", now: 2_002,
      }),
    )

    expect(codeOf(error)).toBe("department_missing")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
    expect(await exists(join(待审目录(root), "SKILL.md"))).toBe(true)
  })

  test("选「本部门」但部门是脏值（前导空格）：department_missing，零副作用", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "脏部门稿")
    // `register.ts:89` 刻意不 trim：`auth.user.dept` 里真的可能出现「 经侦支队」。
    // 个人可见时元数据校验不要求部门，所以这条脏数据一路走到了待技术发布。
    await seedSkill(db, { visibility: "personal", department: " 经侦支队" })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "submit_review",
      viewer: 作者, grants: [], now: 2_000,
    })
    await transitionAsset({
      db, root, assetId: "asset_1", action: "approve_business",
      viewer: 业务管理员, grants: 审, now: 2_001,
    })

    const error = await failure(() =>
      transitionAsset({
        db, root, assetId: "asset_1", action: "publish_tech",
        viewer: 系统管理员, grants: 管, visibility: "department", now: 2_002,
      }),
    )

    // 部门判据必须与落盘同一个谓词（`assertSafeSegment`）：否则放行后由存储层抛裸 Error
    // ⇒ 出口认不出 ⇒ 500 且不落审计（最终评审 I-3 实测）。
    expect(codeOf(error)).toBe("department_missing")
    expect(error.message).toContain("部门信息")
    expect((await assetById(db, "asset_1"))?.status).toBe("pending_tech")
    expect((await assetById(db, "asset_1"))?.visibility).toBe("personal")
    expect(await readFile(join(待审目录(root), "SKILL.md"), "utf8")).toBe("脏部门稿")
  })

  test("非发布动作带可见范围：visibility_not_applicable，状态不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await 写草稿副本(root, "越界参数")
    await seedSkill(db)
    await transitionAsset({
      db, root, assetId: "asset_1", action: "submit_review",
      viewer: 作者, grants: [], now: 2_000,
    })

    const error = await failure(() =>
      transitionAsset({
        db, root, assetId: "asset_1", action: "approve_business",
        viewer: 业务管理员, grants: 审, visibility: "global", now: 2_001,
      }),
    )

    expect(codeOf(error)).toBe("visibility_not_applicable")
    expect((await assetById(db, "asset_1"))?.status).toBe("in_review")
  })
})

describe("transitionAsset · 站点技能校验闸与生命周期（029 FR-003/004/005/007/008/011）", () => {
  const 作者 = { userId: "u1", department: "经侦支队" }
  const 业务管理员 = { userId: "u2", department: "法制支队" }
  const 系统管理员 = { userId: "u3", department: "科信支队" }
  const 资产 = "asset_site"
  const 站点 = "pilot-system"
  const 审 = [{ resourceType: "site_skill", resourceId: 资产, perm: "review" }]
  const 管 = [{ resourceType: "site_skill", resourceId: 资产, perm: "admin" }]
  const 迭代相对路径 = "u1/p1/.openhive/iterations/asset_site"

  function codeOf(error: Error): string | undefined {
    return error instanceof AssetTransitionError ? error.code : undefined
  }

  function 站点元数据(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
    return metadata({
      id: 资产,
      name: "资金流向站点技能",
      type: "site_skill",
      siteId: 站点,
      visibility: "department",
      ...overrides,
    })
  }

  async function seedSite(
    db: ProductionDb["db"],
    overrides: Partial<AssetMetadata> = {},
  ): Promise<void> {
    await insertAsset(db, 站点元数据(overrides))
  }

  const 站点发布目录 = (root: string, id = 资产) =>
    publishDirectory(root, "site_skill", { visibility: "department", department: "经侦支队" }, id)
  const 站点待审目录 = (root: string, id = 资产) => pendingDirectory(root, id)

  function 过闸(siteId = 站点, 记录?: string[]): SiteSkillGate {
    return {
      async inspect(dir) {
        记录?.push(dir)
        return { ok: true, siteId }
      },
    }
  }

  function 拒绝闸(
    problems: readonly string[] = ["缺少字段：writes", "站点技能内容超过大小上限：70000 字节"],
  ): SiteSkillGate {
    return {
      async inspect() {
        return { ok: false, problems }
      },
    }
  }

  /**
   * 让生命周期 UPDATE 执行前先插一条并发写入（按 SQL 文本识别，不依赖查询次数）。
   * 用于验证「文件先、元数据后」在站点技能上仍会回滚搬走的目录。
   */
  function 更新前抢改(real: AssetTarget, before: SQL): AssetTarget {
    return {
      async execute(query) {
        if (typeof query === "object" && query !== null) {
          const chunks: unknown = Reflect.get(query, "queryChunks")
          const first: unknown = Array.isArray(chunks) ? chunks[0] : undefined
          const value: unknown =
            typeof first === "object" && first !== null ? Reflect.get(first, "value") : undefined
          const 是更新 =
            Array.isArray(value) &&
            value.some((part) => typeof part === "string" && part.includes("update auth.asset"))
          if (是更新) await real.execute(before)
        }
        return real.execute(query)
      },
    }
  }

  test("FR-007：site_skill 走通提交→业务通过→技术发布，目录按 site-skills 落盘且每步过闸", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "draft" })
    const 草稿 = draftDirectory(root, 资产)
    await writeSkill(草稿, "站点技能 v1")
    const 看到: string[] = []
    const gate = 过闸(站点, 看到)

    const submitted = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "submit_review",
      viewer: 作者,
      grants: [],
      siteSkillGate: gate,
      now: 2_000,
    })
    expect(submitted.status).toBe("in_review")
    expect(看到).toEqual([草稿])
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("站点技能 v1")

    const approved = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "approve_business",
      viewer: 业务管理员,
      grants: 审,
      now: 2_001,
    })
    expect(approved.status).toBe("pending_tech")

    const published = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "publish_tech",
      viewer: 系统管理员,
      grants: 管,
      siteSkillGate: gate,
      now: 2_002,
    })
    expect(published.status).toBe("published")
    expect(published.publishedAt).toBe(2_002)
    expect(看到).toEqual([草稿, 站点待审目录(root)])
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("站点技能 v1")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-004：site_skill 缺校验闸 ⇒ fail-closed site_skill_invalid，状态与目录零副作用", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "draft" })
    await writeSkill(draftDirectory(root, 资产), "站点技能 v1")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "submit_review",
        viewer: 作者,
        grants: [],
        now: 2_000,
      }),
    )
    expect(codeOf(错误)).toBe("site_skill_invalid")
    expect((await assetById(db, 资产))?.status).toBe("draft")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-004：site_skill 内容非法/超限由注入闸拒绝 ⇒ site_skill_invalid，不复制不进审核", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "draft" })
    await writeSkill(draftDirectory(root, 资产), "站点技能内容")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "submit_review",
        viewer: 作者,
        grants: [],
        siteSkillGate: 拒绝闸(),
        now: 2_000,
      }),
    )
    expect(codeOf(错误)).toBe("site_skill_invalid")
    expect(错误.message).toContain("缺少字段：writes")
    expect(错误.message).toContain("超过大小上限")
    expect((await assetById(db, 资产))?.status).toBe("draft")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-003：活跃站点技能占用同一 site_id ⇒ 提交审核 site_id_conflict，不进入审核", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "draft" })
    await insertAsset(db, 站点元数据({ id: "asset_other", name: "占用者", status: "published" }))
    await writeSkill(draftDirectory(root, 资产), "站点技能内容")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "submit_review",
        viewer: 作者,
        grants: [],
        siteSkillGate: 过闸(),
        now: 2_000,
      }),
    )
    expect(codeOf(错误)).toBe("site_id_conflict")
    expect(错误.message).toContain("占用者")
    expect(错误.message).toContain("published")
    expect((await assetById(db, 资产))?.status).toBe("draft")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-003：并发写入占用同一 site_id 撞部分唯一索引 ⇒ 仍映射 site_id_conflict 并回滚文件", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "draft" })
    // 预检时它还是 archived（不占用）；在本次 UPDATE 前一刻被并发写者改成 published 抢到 site_id。
    await insertAsset(db, 站点元数据({ id: "asset_racer", name: "并发占用者", status: "archived" }))
    await writeSkill(draftDirectory(root, 资产), "站点技能内容")
    const 抢占 = 更新前抢改(db, sql`update auth.asset set status = 'published' where id = 'asset_racer'`)

    const 错误 = await failure(() =>
      transitionAsset({
        db: 抢占,
        root,
        assetId: 资产,
        action: "submit_review",
        viewer: 作者,
        grants: [],
        siteSkillGate: 过闸(),
        now: 2_000,
      }),
    )
    expect(codeOf(错误)).toBe("site_id_conflict")
    expect((await assetById(db, 资产))?.status).toBe("draft")
    expect(await exists(站点待审目录(root))).toBe(false)
    expect((await assetById(db, "asset_racer"))?.status).toBe("published")
  })

  test("FR-008：技术发布前重校验 pending；闸拒绝 ⇒ site_skill_invalid，不搬目录不改状态", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "pending_tech" })
    await writeSkill(站点待审目录(root), "待发布内容")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        siteSkillGate: 拒绝闸(["frontmatter 缺少字段：writes"]),
        now: 2_100,
      }),
    )
    expect(codeOf(错误)).toBe("site_skill_invalid")
    expect(错误.message).toContain("缺少字段：writes")
    expect((await assetById(db, 资产))?.status).toBe("pending_tech")
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("待发布内容")
    expect(await exists(站点发布目录(root))).toBe(false)
  })

  test("FR-004/FR-008：迭代发布闸拒绝 ⇒ 不替换发布目录，旧版与 iterating 状态不变", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, {
      status: "iterating",
      version: 2,
      publishedAt: 1_500,
      iterationNote: "补一条规则",
      iterationWorkspace: 迭代相对路径,
    })
    await writeSkill(站点发布目录(root), "v1")
    await writeSkill(站点待审目录(root), "v2-超限或非法")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "publish_iteration",
        viewer: 系统管理员,
        grants: 管,
        siteSkillGate: 拒绝闸(["站点技能内容超过大小上限：70000 字节"]),
        now: 2_200,
      }),
    )
    expect(codeOf(错误)).toBe("site_skill_invalid")
    const 现状 = await assetById(db, 资产)
    expect(现状?.status).toBe("iterating")
    expect(现状?.version).toBe(2)
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("v2-超限或非法")
  })

  test("FR-005：提交迭代改动 frontmatter id ⇒ site_id_immutable，旧发布版保持可用", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const 工作副本 = iterationWorkspaceDirectory(沙箱根, 迭代相对路径)
    await seedSite(db, {
      status: "iterating",
      version: 2,
      publishedAt: 1_500,
      iterationNote: "改系统标识",
      iterationWorkspace: 迭代相对路径,
    })
    await writeSkill(站点发布目录(root), "v1")
    await writeSkill(工作副本, "v2-换了 id")
    const 看到: string[] = []

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "submit_iteration",
        viewer: 作者,
        grants: [],
        workspaceRoot: 沙箱根,
        siteSkillGate: 过闸("other-site", 看到),
        now: 2_300,
      }),
    )
    expect(codeOf(错误)).toBe("site_id_immutable")
    expect(看到).toEqual([工作副本])
    const 现状 = await assetById(db, 资产)
    expect(现状?.status).toBe("iterating")
    expect(现状?.version).toBe(2)
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-007：site_skill 支持发起迭代、提交迭代与迭代发布（工作副本与 pending 均过闸）", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    await seedSite(db, { status: "published", version: 1, publishedAt: 1_500 })
    await writeSkill(站点发布目录(root), "v1")
    const 看到: string[] = []
    const gate = 过闸(站点, 看到)
    const 工作副本 = iterationWorkspaceDirectory(沙箱根, 迭代相对路径)

    const iterating = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "start_iteration",
      viewer: 作者,
      grants: [],
      reason: "补一条口径",
      workspaceRoot: 沙箱根,
      projectId: "p1",
      now: 3_000,
    })
    expect(iterating.status).toBe("iterating")
    expect(iterating.version).toBe(2)
    expect(iterating.iterationWorkspace).toBe(迭代相对路径)
    expect(await readFile(join(工作副本, "SKILL.md"), "utf8")).toBe("v1")

    await writeFile(join(工作副本, "SKILL.md"), "v2")
    const submitted = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "submit_iteration",
      viewer: 作者,
      grants: [],
      workspaceRoot: 沙箱根,
      siteSkillGate: gate,
      now: 3_001,
    })
    expect(submitted.status).toBe("iterating")
    expect(submitted.version).toBe(2)
    expect(看到).toEqual([工作副本])
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("v2")

    const published = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "publish_iteration",
      viewer: 系统管理员,
      grants: 管,
      siteSkillGate: gate,
      now: 3_002,
    })
    expect(published.status).toBe("published")
    expect(published.version).toBe(2)
    expect(看到).toEqual([工作副本, 站点待审目录(root)])
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("v2")
    expect(await exists(站点待审目录(root))).toBe(false)
  })

  test("FR-007：下线后重新上线需再次过闸；内容非法保持 offline，合法才回 published", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "offline", version: 1, publishedAt: 1_500 })
    await writeSkill(站点发布目录(root), "v1")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "bring_online",
        viewer: 作者,
        grants: [],
        siteSkillGate: 拒绝闸(),
        now: 2_200,
      }),
    )
    expect(codeOf(错误)).toBe("site_skill_invalid")
    expect((await assetById(db, 资产))?.status).toBe("offline")

    const 看到: string[] = []
    const 上线 = await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "bring_online",
      viewer: 作者,
      grants: [],
      siteSkillGate: 过闸(站点, 看到),
      now: 2_201,
    })
    expect(上线.status).toBe("published")
    expect(上线.publishedAt).toBe(2_201)
    expect(看到).toEqual([站点发布目录(root)])
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("v1")
  })

  test("FR-008：site_skill 发布写库失败 ⇒ 文件随回滚退回 pending，状态保持 pending_tech", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "pending_tech" })
    await writeSkill(站点待审目录(root), "待发布内容")
    const 看到: string[] = []
    const 抢改 = 更新前抢改(db, sql`update auth.asset set status = 'offline' where id = ${资产}`)

    const 错误 = await failure(() =>
      transitionAsset({
        db: 抢改,
        root,
        assetId: 资产,
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        siteSkillGate: 过闸(站点, 看到),
        now: 2_400,
      }),
    )
    expect(codeOf(错误)).toBe("concurrent_transition")
    expect(看到).toEqual([站点待审目录(root)])
    expect((await assetById(db, 资产))?.status).toBe("offline")
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("待发布内容")
    expect(await exists(站点发布目录(root))).toBe(false)
  })

  test("FR-010：site_skill 发布不重指项目 skill 链接；草稿副本按 workspaceRoot 语义清理", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 沙箱根 = tempRoot()
    const 项目 = join(沙箱根, 作者.userId, "p1")
    await seedSite(db, { status: "pending_tech" })
    await writeSkill(站点待审目录(root), "待发布内容")
    const 草稿 = draftDirectory(root, 资产)
    await writeSkill(草稿, "草稿副本")
    const 链接 = join(项目, ".opencode", "skill", 资产)
    await mkdir(dirname(链接), { recursive: true })
    await symlink(草稿, 链接, "junction")

    await transitionAsset({
      db,
      root,
      assetId: 资产,
      action: "publish_tech",
      viewer: 系统管理员,
      grants: 管,
      workspaceRoot: 沙箱根,
      siteSkillGate: 过闸(),
      now: 2_500,
    })

    expect(readlinkSync(链接)).toBe(草稿)
    expect(await exists(草稿)).toBe(false)
    expect(await readFile(join(站点发布目录(root), "SKILL.md"), "utf8")).toBe("待发布内容")
  })

  test("FR-011：personal 站点技能发布被拒 ⇒ personal_asset_not_shared，状态与文件不动", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await seedSite(db, { status: "pending_tech", visibility: "personal" })
    await writeSkill(站点待审目录(root), "个人站点技能")

    const 错误 = await failure(() =>
      transitionAsset({
        db,
        root,
        assetId: 资产,
        action: "publish_tech",
        viewer: 系统管理员,
        grants: 管,
        siteSkillGate: 过闸(),
        now: 2_600,
      }),
    )
    expect(codeOf(错误)).toBe("personal_asset_not_shared")
    expect((await assetById(db, 资产))?.status).toBe("pending_tech")
    expect(await readFile(join(站点待审目录(root), "SKILL.md"), "utf8")).toBe("个人站点技能")
  })
})

describe("提交审核只认草稿副本（2026-11-01）", () => {
  test("从 <root>/draft/<id> 复制；调用方给的 sourceDirectory 不再被使用", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 我 = { userId: "u1", department: "经侦支队" }
    await insertAsset(db, metadata({ id: "a-sub", ownerId: 我.userId, status: "draft" }))
    await writeSkill(draftDirectory(root, "a-sub"), "草稿里的内容")
    await writeSkill(join(root, "作者原目录"), "原目录里另改的一份")

    // 老调用方仍可能带着 sourceDirectory；新实现必须完全不看它。
    // 变量传参不触发「多余属性」类型检查，这里钉住的只是「运行时被忽略」（字段已下线由类型检查管）。
    const 旧调用方参数 = {
      db,
      root,
      assetId: "a-sub",
      action: "submit_review" as const,
      viewer: 我,
      sourceDirectory: join(root, "作者原目录"),
    }
    await transitionAsset(旧调用方参数)

    expect(readFileSync(join(root, "pending", "a-sub", "SKILL.md"), "utf8")).toBe("草稿里的内容")
  })

  test("草稿副本不存在 ⇒ draft_content_missing，且不落半截 pending", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const 我 = { userId: "u1", department: "经侦支队" }
    await insertAsset(db, metadata({ id: "a-nodraft", ownerId: 我.userId, status: "draft" }))

    const error = await failure(() =>
      transitionAsset({ db, root, assetId: "a-nodraft", action: "submit_review", viewer: 我 }),
    )
    expect(error instanceof AssetTransitionError ? error.code : undefined).toBe("draft_content_missing")
    expect(existsSync(join(root, "pending", "a-nodraft"))).toBe(false)
  })
})

describe("discardAsset · 删除", () => {
  test("删除已提交资产：元数据与共享目录一起消失，重复删除返回 false", async () => {
    const db = await freshDb()
    const root = tempRoot()
    const source = join(tempRoot(), "sandbox")
    await writeSkill(source, "将被删除")
    const target = pendingDirectory(root, "asset_1")
    await storeAsset({ db, root, metadata: metadata(), sourceDirectory: source, targetDirectory: target })

    expect(await discardAsset({ db, root, assetId: "asset_1" })).toBe(true)
    expect(await assetById(db, "asset_1")).toBeUndefined()
    expect(await exists(target)).toBe(false)
    expect(await discardAsset({ db, root, assetId: "asset_1" })).toBe(false)
  })

  test("删除草稿：只删元数据，不碰共享根", async () => {
    const db = await freshDb()
    const root = tempRoot()
    await insertAsset(db, metadata({ status: "draft" }))

    expect(await discardAsset({ db, root, assetId: "asset_1" })).toBe(true)
    expect(await assetById(db, "asset_1")).toBeUndefined()
  })
})
