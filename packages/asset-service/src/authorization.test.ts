import { afterEach, describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { GOVERNANCE_RESOURCE_TYPE } from "@opencode-ai/auth/governance"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { grantsFor, type GrantRow } from "@opencode-ai/auth/rbac"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import { assetById, insertAsset } from "./asset"
import {
  ASSET_PERMS,
  addGroupMember,
  canReadAsset,
  createAuthorizationGroup,
  effectivePermissions,
  grantAssetToGroup,
  grantAssetToUser,
  setAssetReaders,
  setAssetReadGroups,
  UnknownAuthorizationGroupError,
  type AssetViewer,
} from "./authorization"
import { ASSET_TYPES, type AssetMetadata } from "./metadata"

/**
 * 009 T004 · 授权（RBAC 三张表）+ 三级空间 + 授权组（FR-006 / FR-007）。
 *
 * 三条判据分开测，别混成一条：
 * ① **三级空间**只回答「按组织归属能不能读」——全局 / 同部门 / 本人；
 * ② **四类权限**互相**不蕴含**（写不带来审、审不带来管）——T009 的「两道关分离」靠它；
 * ③ **授权组**是跨部门定向授权：组员拿到的是**指定资产**的权限，不是「整类资产」。
 *
 * ⚠️ 空间只授「读」：部门可见 ≠ 部门可写。写权只来自作者身份或显式 `write` 授权；
 * 审核权 / 管理权只来自显式 `review` / `admin` 授权（design §3.3 的矩阵）。
 */

const databases: ProductionDb[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.stop()))
})

async function freshDb(): Promise<ProductionDb["db"]> {
  const database = await startProductionDb()
  databases.push(database)
  await migrate(database.db)
  await database.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values
      ('u1', '010001', '甲民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0),
      ('u2', '020002', '乙民警', 'x', 'x', '市局', '刑侦支队', 'x', 0, 'h', 0),
      ('u3', '030003', '丙民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0)
  `)
  return database.db
}

/**
 * 保留原始错误，并**剥掉 drizzle 的包壳**。
 *
 * drizzle 把 PG 错误包成 `DrizzleQueryError`，它自己的 `message` 只有
 * `Failed query: …`——约束名与 SQLSTATE 都不在里面，照着它断言等于什么都没断。
 * 本地抛出的 Error 没有 `cause`，原样返回（中文消息断言照旧）。
 */
async function failure(run: () => Promise<unknown>): Promise<Error> {
  const caught = await run().then(
    () => null,
    (error: unknown) => error,
  )
  if (!(caught instanceof Error)) throw new Error("期望这次调用抛错，它却成功了")
  return caught.cause instanceof Error ? caught.cause : caught
}

function metadata(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
  return {
    id: "a_global",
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
    visibility: "global",
    version: 1,
    status: "published",
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    publishedAt: 1000,
    archivedAt: null,
    siteId: null,
    iterationNote: "",
    iterationWorkspace: null,
    ...overrides,
  }
}

/** 断言用：把 Set 排成稳定顺序再比，避免依赖插入顺序。 */
const permsOf = (viewer: AssetViewer, asset: AssetMetadata, grants: readonly GrantRow[] = []): string[] =>
  [...effectivePermissions(viewer, asset, grants)].sort()

const v1: AssetViewer = { userId: "u1", department: "经侦支队" }
const v2: AssetViewer = { userId: "u2", department: "刑侦支队" }
const v3: AssetViewer = { userId: "u3", department: "经侦支队" }

const viewerOf = (userId: string): AssetViewer =>
  userId === "u1" ? v1 : userId === "u2" ? v2 : v3

const reads = async (db: ProductionDb["db"], asset: AssetMetadata, userId: string): Promise<boolean> =>
  canReadAsset(viewerOf(userId), asset, await grantsFor(db, userId))

function grant(perm: string, overrides: Partial<GrantRow> = {}): GrantRow {
  return { resourceType: "skill", resourceId: "a_global", perm, ...overrides }
}

describe("三级空间（FR-006）", () => {
  test("全局资产：全单位可读（跨部门也读得到）", () => {
    const asset = metadata({ visibility: "global" })

    expect(canReadAsset(v2, asset)).toBe(true)
    expect(canReadAsset(v3, asset)).toBe(true)
  })

  test("部门资产：同部门可读，跨部门不可读", () => {
    const asset = metadata({ visibility: "department", department: "经侦支队" })

    expect(canReadAsset(v3, asset)).toBe(true)
    expect(canReadAsset(v2, asset)).toBe(false)
  })

  test("个人资产：只有作者可读", () => {
    const asset = metadata({ visibility: "personal" })

    expect(canReadAsset(v1, asset)).toBe(true)
    expect(canReadAsset(v3, asset)).toBe(false)
  })

  /**
   * 需求 3b「指定人员」：第四档**不给空间读权**——同部门也不放行，读只来自作者身份与授权行。
   *
   * 这三条一起钉住「组外同部门不可见」：只加一档枚举、不加一条判定（`spaceAllowsRead` 里
   * 一个 `return false`），SQL 下推那边同样没有 targeted 分支，天然同源（#002-06）。
   */
  test("指定人员：同部门 / 跨部门都不给空间读权", () => {
    const asset = metadata({ visibility: "targeted" })

    expect(canReadAsset(v3, asset)).toBe(false) // 同部门
    expect(canReadAsset(v2, asset)).toBe(false) // 跨部门
  })

  test("指定人员：命中授权行可读，且只得到「读」", () => {
    const asset = metadata({ visibility: "targeted" })

    expect(permsOf(v2, asset, [grant("read")])).toEqual(["read"])
    expect(effectivePermissions(v2, asset, [grant("admin")]).has("read")).toBe(true)
  })

  test("指定人员：作者本人照旧读 + 写（可见范围不影响作者那一份）", () => {
    const asset = metadata({ visibility: "targeted" })

    expect(permsOf(v1, asset)).toEqual(["read", "write"])
  })

  test("空部门不匹配空部门：free text 的空串不能当成「同一个部门」", () => {
    const asset = metadata({ visibility: "department", department: "" })
    const viewer: AssetViewer = { userId: "u2", department: "" }

    expect(canReadAsset(viewer, asset)).toBe(false)
  })

  /**
   * 状态门：**非作者 / 非被授权者**只有资产进入共享空间之后才看得见。
   * 不加这道门，作者把草稿的可见范围先设成 `global` 就等于对全单位公开未完成品。
   */
  test("草稿 / 审核中 / 待技术发布 / 已归档：作者之外不可读", () => {
    for (const status of ["draft", "in_review", "pending_tech", "archived"] as const) {
      const asset = metadata({ visibility: "global", status })
      expect(canReadAsset(v2, asset)).toBe(false)
      // 作者自己始终看得到自己的资产（含草稿与已归档）。
      expect(canReadAsset(v1, asset)).toBe(true)
    }
  })

  test("已发布 / 迭代中 / 已下线：对外仍可读（「不可用」归 T008 / T009）", () => {
    for (const status of ["published", "iterating", "offline"] as const) {
      expect(canReadAsset(v2, metadata({ visibility: "global", status }))).toBe(true)
    }
  })
})

describe("四类权限（FR-006 / design §3.3）", () => {
  test("作者：读 + 写；同部门非作者：只有读", () => {
    const asset = metadata({ visibility: "department" })

    expect(permsOf(v1, asset)).toEqual(["read", "write"])
    expect(permsOf(v3, asset)).toEqual(["read"])
    expect(permsOf(v2, asset)).toEqual([])
  })

  test("读授权：跨部门用户获得读，不带来写 / 审 / 管", () => {
    expect(permsOf(v2, metadata(), [grant("read")])).toEqual(["read"])
  })

  test("写授权：读 + 写，不带来审 / 管", () => {
    expect(permsOf(v2, metadata(), [grant("write")])).toEqual(["read", "write"])
  })

  /**
   * **两道关分离**（design §2.3 / §3.3）：业务管理员只有「审」，系统管理员只有「管」。
   * 若让 `review` 蕴含 `write`、或让 `admin` 蕴含 `review`，一个人就能既审内容又发布，
   * T009 的「业务审核 + 技术发布分离」当场失效。
   */
  test("审授权：读 + 审，不带来写 / 管", () => {
    expect(permsOf(v2, metadata(), [grant("review")])).toEqual(["read", "review"])
  })

  test("管授权：读 + 管，不带来写 / 审", () => {
    // 断言按字典序（`permsOf` 排过序），不是业务顺序：admin < read。
    expect(permsOf(v2, metadata(), [grant("admin")])).toEqual(["admin", "read"])
  })

  test("审授权让审核人看见审核中的资产（显式授权不受状态门限制）", () => {
    const asset = metadata({ status: "in_review" })

    expect(permsOf(v2, asset, [grant("review")])).toEqual(["read", "review"])
    expect(canReadAsset(v2, asset, [grant("review")])).toBe(true)
  })

  test("授权只对指定资产生效：另一份资产的同名授权不串", () => {
    // 用个人资产做「另一份资产」：全局 / 部门资产会由三级空间给出 read，
    // 那样这条用例就分不清「授权串了」还是「空间本来就允许」。
    const other = metadata({ id: "a_other", visibility: "personal" })

    expect(permsOf(v2, other, [grant("read")])).toEqual([])
  })

  test("resourceType 不匹配的授权不生效（skill 授权不能放行同名 mcp 资产）", () => {
    const mcp = metadata({ id: "a_global", type: "mcp", visibility: "personal" })

    expect(permsOf(v2, mcp, [grant("read", { resourceType: "skill" })])).toEqual([])
  })

  test("未知 perm 被忽略（fail-closed：不当成任何一档，更不当成 read）", () => {
    expect(permsOf(v2, metadata({ visibility: "personal" }), [grant("owner")])).toEqual([])
  })

  test("授权跨部门、跨空间的个人资产也能读（三级空间 ∪ 授权组）", () => {
    const personal = metadata({ visibility: "personal" })

    expect(canReadAsset(v2, personal, [grant("read")])).toBe(true)
  })
})

/**
 * ⚠️ 010 T003 起：`auth.role` / `auth.role_resource` 里多了一组**迁移种的治理模板行**
 * （`0013_governance.sql` 的两张模板、`resource_type='governance'`）。所以本 describe 里的
 * 整表断言一律**收窄到本用例自己建的行**——判据是「这次调用写了/没写什么」，
 * 不是「库里总共有几行」（后者会随无关迁移红，而它本来要钉的不是数量）。
 */
describe("授权组（FR-006 / D0-4）", () => {
  test("建授权组写 role_type='group'；不写 role_type 的角色默认 'normal'", async () => {
    const db = await freshDb()

    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })
    await db.execute(sql`insert into auth.role (id, name) values ('r_plain', '普通角色')`)

    const rows = rowsOf(
      await db.execute(sql`select id, role_type from auth.role where id in ('g_taskforce', 'r_plain') order by id`),
    )
    expect(rows).toEqual([
      { id: "g_taskforce", role_type: "group" },
      { id: "r_plain", role_type: "normal" },
    ])
  })

  /**
   * T004 的出参：「**授权组可定向授权**」。
   *
   * 组员 u2 在**另一个部门**，被授的是一份**个人**资产（按三级空间只有作者 u1 可见）。
   * 组内 → 可见；同部门但不在组里的 u3 → 仍不可见。这条同时证明了
   * 「授权组」不是按部门生效，而是按**资产 + 组员**生效。
   */
  test("授权组可定向授权：跨部门组员获得指定资产的读权限，组外同部门仍不可见", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata({ id: "a_personal", visibility: "personal" }))
    const personal = await assetById(db, "a_personal")
    expect(personal).toBeDefined()

    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })
    await addGroupMember(db, { groupId: "g_taskforce", userId: "u2" })
    await grantAssetToGroup(db, { groupId: "g_taskforce", assetId: "a_personal", perm: "read" })

    const memberGrants = await grantsFor(db, "u2")
    expect(memberGrants).toEqual([{ resourceType: "skill", resourceId: "a_personal", perm: "read" }])
    expect(canReadAsset(v2, personal!, memberGrants)).toBe(true)

    // 组外：同部门 u3 没有任何授权 ⇒ 个人资产不可读。
    expect(canReadAsset(v3, personal!, await grantsFor(db, "u3"))).toBe(false)
  })

  test("授权行里的 resource_type 由资产类型决定，不由调用方填写", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata({ id: "a_mcp", type: "mcp", name: "资金查询 MCP" }))
    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })

    await grantAssetToGroup(db, { groupId: "g_taskforce", assetId: "a_mcp", perm: "read" })

    const rows = rowsOf(
      await db.execute(
        sql`select resource_type, resource_id from auth.role_resource where role_id = 'g_taskforce'`,
      ),
    )
    expect(rows).toEqual([{ resource_type: "mcp", resource_id: "a_mcp" }])
  })

  test("授给普通角色 ⇒ 拒绝，且不写授权行", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata())
    await db.execute(sql`insert into auth.role (id, name) values ('r_normal', '普通角色')`)

    const error = await failure(() =>
      grantAssetToGroup(db, { groupId: "r_normal", assetId: "a_global", perm: "read" }),
    )

    expect(error.message).toContain("不是授权组")
    // 只问「r_normal 名下有没有被写行」——整表已经有治理模板的种子行，不能拿空数组当「没写」。
    expect(
      rowsOf(await db.execute(sql`select role_id from auth.role_resource where role_id = 'r_normal'`)),
    ).toEqual([])
  })

  test("授权组不存在 ⇒ 拒绝", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata())

    const error = await failure(() =>
      grantAssetToGroup(db, { groupId: "g_ghost", assetId: "a_global", perm: "read" }),
    )

    expect(error.message).toContain("授权组不存在")
  })

  test("资产不存在 ⇒ 拒绝，且不写授权行", async () => {
    const db = await freshDb()
    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })

    const error = await failure(() =>
      grantAssetToGroup(db, { groupId: "g_taskforce", assetId: "a_ghost", perm: "read" }),
    )

    expect(error.message).toContain("资产不存在")
    expect(
      rowsOf(await db.execute(sql`select role_id from auth.role_resource where role_id = 'g_taskforce'`)),
    ).toEqual([])
  })

  /**
   * 需求 3b：发布时「选组」写的就是这组行。语义是**设成**而不是追加——迭代发布换了组，
   * 「不再被指定的人」必须看不见；只追加的话旧组会一直留着。
   */
  test("指定人员：重设读组是「设成」——旧组消失、新组进；普通角色的授权行不动", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata({ id: "a_targeted", visibility: "targeted" }))
    await createAuthorizationGroup(db, { id: "g_old", name: "老专案组" })
    await createAuthorizationGroup(db, { id: "g_new", name: "新专案组" })
    // 一条**普通角色**上的同资产授权：它不是「指定人员」的渠道，重设不该顺手撤掉。
    await db.execute(sql`insert into auth.role (id, name) values ('r_normal', '普通角色')`)
    await db.execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('r_normal', 'skill', 'a_targeted', 'read')
    `)

    await setAssetReadGroups(db, { assetId: "a_targeted", groupIds: ["g_old"] })
    await setAssetReadGroups(db, { assetId: "a_targeted", groupIds: ["g_new", "g_new"] })

    const rows = rowsOf(
      await db.execute(sql`
        select role_id from auth.role_resource
         where resource_type = 'skill' and resource_id = 'a_targeted'
         order by role_id
      `),
    )
    // 重复给的组只写一行（去重）；删只删授权组的行。
    expect(rows).toEqual([{ role_id: "g_new" }, { role_id: "r_normal" }])
  })

  test("指定人员：组写错时一条都不删（先验后删）", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata({ id: "a_targeted", visibility: "targeted" }))
    await createAuthorizationGroup(db, { id: "g_old", name: "老专案组" })
    await setAssetReadGroups(db, { assetId: "a_targeted", groupIds: ["g_old"] })

    const error = await failure(() => setAssetReadGroups(db, { assetId: "a_targeted", groupIds: ["g_ghost"] }))

    expect(error).toBeInstanceOf(UnknownAuthorizationGroupError)
    expect(
      rowsOf(
        await db.execute(sql`
          select role_id from auth.role_resource where resource_type = 'skill' and resource_id = 'a_targeted'
        `),
      ),
    ).toEqual([{ role_id: "g_old" }])
  })

  test("未知权限动作 ⇒ 在碰库之前拒绝", async () => {
    const db = await freshDb()
    await insertAsset(db, metadata())
    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })

    const error = await failure(() =>
      grantAssetToGroup(db, { groupId: "g_taskforce", assetId: "a_global", perm: "publish" }),
    )

    expect(error.message).toContain("未知资产权限")
    expect(
      rowsOf(await db.execute(sql`select role_id from auth.role_resource where role_id = 'g_taskforce'`)),
    ).toEqual([])
  })

  test("空白的组 id / 名称 / 成员 id ⇒ 拒绝", async () => {
    const db = await freshDb()

    expect((await failure(() => createAuthorizationGroup(db, { id: " ", name: "组" }))).message).toContain("组 id")
    expect((await failure(() => createAuthorizationGroup(db, { id: "g", name: "  " }))).message).toContain(
      "组名称",
    )

    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })
    expect(
      (await failure(() => addGroupMember(db, { groupId: "g_taskforce", userId: " " }))).message,
    ).toContain("成员用户 id")
  })

  test("成员不存在 ⇒ 外键拒（悬空成员与「从没入组」在结果上不能长得一样）", async () => {
    const db = await freshDb()
    await createAuthorizationGroup(db, { id: "g_taskforce", name: "电诈专案组" })

    const error = await failure(() => addGroupMember(db, { groupId: "g_taskforce", userId: "u_ghost" }))

    expect(error.message).toMatch(/user_role_user_id_fkey/)
  })

  /**
   * 闭集镜像：DB 的 `role_resource` CHECK ⇔ 资产侧的 `ASSET_TYPES` / `ASSET_PERMS`
   * **＋ 治理板块那一个类型**。
   *
   * core 侧那份镜像（`openhive-rbac-closed-set.test.ts`）挂在 `packages/opencode`；
   * 资产服务够不着 core，所以在**消费这四个 perm 的地方**再钉一次。两边都不是「多写一份
   * 判据」，而是同一个 CHECK 的两个读者——资产服务读错值时不会报错、只会静默少一条权限。
   *
   * ⚠️ 010 T003 起闭集**不再是 ASSET_TYPES 本身**：同一张表还承载治理后台的授权行
   * （`resource_type = 'governance'`，`0013_governance.sql`）。治理板块**不是资产**，
   * 所以这里写成 `ASSET_TYPES ∪ {governance}`，而不是把 `'governance'` 塞进 `ASSET_TYPES`
   * （那会让资产列表 / 校验凭空多出一个「治理板块」类型，见 `metadata.test.ts` 那条）。
   */
  test("防漂移：role_resource 的 resource_type 闭集 = ASSET_TYPES ∪ {governance}；perm 闭集 = ASSET_PERMS", async () => {
    const db = await freshDb()

    const rows = rowsOf(
      await db.execute(sql`
        select conname as name, pg_get_constraintdef(oid) as def
        from pg_constraint
        where conname in ('role_resource_resource_type_check', 'role_resource_perm_check')
      `),
    )
    const definitions = new Map(rows.map((row) => [String(row.name), String(row.def)]))
    const literalsOf = (definition: string): string[] =>
      [...definition.matchAll(/'([^']*)'/g)].map((match) => match[1]!).sort()

    expect(rows).toHaveLength(2)
    expect(literalsOf(definitions.get("role_resource_resource_type_check")!)).toEqual(
      [...ASSET_TYPES, GOVERNANCE_RESOURCE_TYPE].sort(),
    )
    expect(literalsOf(definitions.get("role_resource_perm_check")!)).toEqual([...ASSET_PERMS].sort())
  })
})

describe("个人授权（私有角色 personal:<userId>，spec §3.2.3）", () => {
  const 定向 = (id: string, ownerId = "u1"): AssetMetadata =>
    metadata({ id, visibility: "targeted", ownerId, ownerName: ownerId === "u1" ? "甲民警" : "乙民警" })

  test("grantAssetToUser：建私有角色 + 写 read 行 ⇒ 该用户可读", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "read" })

    const roles = rowsOf(await db.execute(sql`select id, name, role_type from auth.role where id = 'personal:u2'`))
    expect(roles.length).toBe(1)
    expect(String(roles[0]!.role_type)).toBe("normal")
    expect(String(roles[0]!.name)).toBe("个人授权：乙民警·u2")

    expect(await reads(db, 定向("a_targeted"), "u2")).toBe(true)
    expect(await reads(db, 定向("a_targeted"), "u3")).toBe(false)
  })

  test("grantAssetToUser：重复调用幂等（角色一行、授权一行）", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "read" })
    await grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "read" })

    const roles = rowsOf(await db.execute(sql`select id from auth.role where id = 'personal:u2'`))
    expect(roles.length).toBe(1)
    const rows = rowsOf(await db.execute(sql`
      select 1 from auth.role_resource where role_id = 'personal:u2' and resource_id = 'a_targeted' and perm = 'read'
    `))
    expect(rows.length).toBe(1)
  })

  test("grantAssetToUser：未知用户 / 未知资产 / 未知权限 ⇒ 抛错且不落任何行", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))

    expect((await failure(() => grantAssetToUser(db, { userId: "u_none", assetId: "a_targeted", perm: "read" }))).message)
      .toContain("用户不存在")
    expect((await failure(() => grantAssetToUser(db, { userId: "u2", assetId: "a_none", perm: "read" }))).message)
      .toContain("资产不存在")
    expect((await failure(() => grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "fly" }))).message)
      .toContain("未知资产权限")

    const rows = rowsOf(await db.execute(sql`select 1 from auth.role where id like 'personal:%'`))
    expect(rows).toEqual([])
  })

  test("撤销 = 删 user_role 一行 ⇒ 立刻不可读", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "read" })
    expect(await reads(db, 定向("a_targeted"), "u2")).toBe(true)

    await db.execute(sql`delete from auth.user_role where user_id = 'u2' and role_id = 'personal:u2'`)
    expect(await reads(db, 定向("a_targeted"), "u2")).toBe(false)
  })

  test("setAssetReaders：组 + 个人同时写；重设时旧组 / 旧个人被替换", async () => {
    const db = await freshDb()
    // ⚠️ 作者不能是 u1：`effectivePermissions()` 对作者**恒**给 read，拿 u1 当作者会让
    // 最后那句「个人被撤 ⇒ u1 不可读」不可达。故这一条另造一个不会被当读方的作者 u4。
    await db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
      values ('u4', '040004', '丁民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0)
    `)
    const 资产 = metadata({ id: "a_targeted", visibility: "targeted", ownerId: "u4", ownerName: "丁民警" })
    await insertAsset(db, 资产)
    await createAuthorizationGroup(db, { id: "g_a", name: "组A" })
    await createAuthorizationGroup(db, { id: "g_b", name: "组B" })
    await addGroupMember(db, { groupId: "g_a", userId: "u2" })
    await addGroupMember(db, { groupId: "g_b", userId: "u3" })

    await setAssetReaders(db, { assetId: "a_targeted", groupIds: ["g_a"], userIds: ["u1"] })
    expect(await reads(db, 资产, "u2")).toBe(true)  // 组 A
    expect(await reads(db, 资产, "u1")).toBe(true)  // 个人
    expect(await reads(db, 资产, "u3")).toBe(false)

    await setAssetReaders(db, { assetId: "a_targeted", groupIds: ["g_b"], userIds: ["u2"] })
    expect(await reads(db, 资产, "u3")).toBe(true)  // 组 B 进来
    expect(await reads(db, 资产, "u1")).toBe(false) // 个人被撤
    expect(await reads(db, 资产, "u2")).toBe(true)  // 个人换人后仍可读（走个人）
  })

  test("setAssetReaders：只给个人（组为空）也允许", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await setAssetReaders(db, { assetId: "a_targeted", groupIds: [], userIds: ["u2"] })
    expect(await reads(db, 定向("a_targeted"), "u2")).toBe(true)
  })

  test("setAssetReaders：一个人写错 ⇒ 一条都不删（先验后删）", async () => {
    const db = await freshDb()
    // ⚠️ 作者不能是 u1：作者恒可读（同本文件「组 + 个人同时写」那条），那样「旧个人还在」
    // 这句就成了空断言。作者取 u3（既不在组里、也不是被授权个人），两处读断言才有区分力。
    await insertAsset(db, 定向("a_targeted", "u3"))
    await createAuthorizationGroup(db, { id: "g_a", name: "组A" })
    await addGroupMember(db, { groupId: "g_a", userId: "u2" })
    await setAssetReaders(db, { assetId: "a_targeted", groupIds: ["g_a"], userIds: ["u1"] })

    await failure(() => setAssetReaders(db, { assetId: "a_targeted", groupIds: ["g_a"], userIds: ["u1", "u_none"] }))
    expect(await reads(db, 定向("a_targeted", "u3"), "u1")).toBe(true) // 旧个人还在
    expect(await reads(db, 定向("a_targeted", "u3"), "u2")).toBe(true) // 旧组还在
  })

  test("setAssetReaders：运维直配的普通角色行不被误删", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await db.execute(sql`insert into auth.role (id, name, role_type) values ('r_ops', '运维直配', 'normal')`)
    await db.execute(sql`insert into auth.user_role (user_id, role_id) values ('u3', 'r_ops')`)
    await db.execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('r_ops', 'skill', 'a_targeted', 'read')
    `)

    await setAssetReaders(db, { assetId: "a_targeted", groupIds: [], userIds: ["u1"] })
    expect(await reads(db, 定向("a_targeted"), "u3")).toBe(true)
  })

  test("setAssetReaders：组与个人都为空 ⇒ 拒绝，且不删任何行", async () => {
    const db = await freshDb()
    await insertAsset(db, 定向("a_targeted"))
    await grantAssetToUser(db, { userId: "u2", assetId: "a_targeted", perm: "read" })

    const error = await failure(() => setAssetReaders(db, { assetId: "a_targeted", groupIds: [], userIds: [] }))
    expect(error.message).toContain("至少要一个授权组或一个人")
    expect(await reads(db, 定向("a_targeted"), "u2")).toBe(true)
  })
})
