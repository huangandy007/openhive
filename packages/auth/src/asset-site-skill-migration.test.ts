import { describe, expect, test } from "bun:test"
import { PGlite } from "@electric-sql/pglite"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate, migrationVersions, rollback, rowsOf } from "./migrate"
import { pgErrorCode } from "./pg-errors"

/**
 * 029 T001 · `0053_asset_site_skill` 迁移（FR-001 / FR-003）。
 *
 * 四件事分开钉：
 * ① 类型闭集：`asset_type_check` 接受 `'site_skill'`、仍拒绝未知类型；
 * ② `site_id` 与部分唯一索引：活跃状态（in_review/pending_tech/published/iterating/offline）
 *    占用，`draft` 允许多份草稿，`archived` 释放，非 site_skill 行不参与；
 * ③ `role_resource.resource_type` 闭集同步加入 `'site_skill'`（保留 governance）；
 * ④ down 脚本真的把四处改动撤掉（不是只断言「回滚没报错」，`LEARNINGS #004-03`）。
 */

const VERSION = "0053_asset_site_skill"

function freshDb() {
  return drizzle({ client: new PGlite() })
}

type Db = ReturnType<typeof freshDb>

async function failureOf(query: PromiseLike<unknown>): Promise<Error> {
  try {
    await query
  } catch (cause) {
    if (cause instanceof Error) return cause
    throw new Error(`期望抛出 Error，实际拿到：${String(cause)}`, { cause })
  }
  throw new Error("期望这次调用抛错，它却成功了")
}

const seedUser = (db: Db) =>
  db.execute(sql`
    insert into auth.user
      (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values ('u1', '000001', '张三', '110101199001011234', '13800000000', '市局', '刑侦支队', '一大队', 1, '$argon2id$stub', 0)
  `)

const insertAsset = (
  db: Db,
  input: { id: string; status: string; siteId: string | null; type?: string },
) =>
  db.execute(sql`
    insert into auth.asset
      (id, name, type, description, icon, category, owner_id, owner_name, visibility,
       status, created_at, updated_at, site_id)
    values
      (${input.id}, ${input.id}, ${input.type ?? "site_skill"}, '说明', 'icon', 'case-handling',
       'u1', '张三', 'global', ${input.status}, 1000, 1000, ${input.siteId})
  `)

async function constraintLiterals(db: Db, name: string): Promise<string[]> {
  const result = await db.execute(sql`
    select pg_get_constraintdef(oid) as def
    from pg_constraint
    where conname = ${name}
  `)
  const [row] = rowsOf(result)
  if (row === undefined) throw new Error(`${name} 不存在（迁移没建出来）`)
  return [...String(row.def).matchAll(/'([^']*)'/g)].map((match) => match[1]!).sort()
}

/**
 * 只撤掉比 0053 新的已应用迁移：`rollback()` 只认 head，新增迁移后本文件不必再改
 * （同 `migrate.test.ts` 里 0024/0026 的写法；新迁移自己的 down 由其测试覆盖）。
 */
async function rollbackNewerVersions(db: Db): Promise<void> {
  const applied = rowsOf(
    await db.execute(sql`select version from auth._migration order by version`),
  ).map((row) => String(row.version))
  for (const version of applied.filter((name) => name > VERSION).reverse()) {
    await rollback(db, version)
  }
}

const assetTypeCheckLiterals = (db: Db) => constraintLiterals(db, "asset_type_check")
const roleResourceTypeLiterals = (db: Db) => constraintLiterals(db, "role_resource_resource_type_check")

async function assetColumns(db: Db): Promise<Record<string, unknown>[]> {
  const result = await db.execute(sql`
    select column_name, data_type, is_nullable
    from information_schema.columns
    where table_schema = 'auth' and table_name = 'asset' and column_name = 'site_id'
  `)
  return rowsOf(result)
}

async function siteSkillIndex(db: Db): Promise<string | undefined> {
  const result = await db.execute(sql`
    select indexdef from pg_indexes
    where schemaname = 'auth' and tablename = 'asset'
      and indexname = 'asset_site_skill_active_site_id'
  `)
  return rowsOf(result)[0]?.indexdef === undefined ? undefined : String(rowsOf(result)[0]!.indexdef)
}

describe("0053_asset_site_skill 迁移（FR-001 / FR-003）", () => {
  test("FR-001 / FR-003：0053 随迁移应用，asset_type_check 含 site_skill，site_id 与部分唯一索引建出", async () => {
    const db = freshDb()
    const applied = await migrate(db)

    expect(applied).toContain(VERSION)
    expect(await migrationVersions()).toContain(VERSION)
    expect(await assetTypeCheckLiterals(db)).toEqual(["knowledge_base", "mcp", "site_skill", "skill"])
    expect(await assetColumns(db)).toEqual([
      { column_name: "site_id", data_type: "text", is_nullable: "YES" },
    ])

    const indexdef = await siteSkillIndex(db)
    expect(indexdef).toBeDefined()
    expect(indexdef).toContain("UNIQUE")
    expect(indexdef).toContain("site_id")
    expect(indexdef).toContain("type")
    expect(indexdef).toContain("status")
  })

  test("FR-001：site_skill 可写入，未知资产类型仍被 CHECK 拒绝", async () => {
    const db = freshDb()
    await migrate(db)
    await seedUser(db)

    await insertAsset(db, { id: "a_site", status: "draft", siteId: "fund_system" })

    const thrown = await failureOf(insertAsset(db, { id: "a_bad", type: "unknown", status: "draft", siteId: null }))
    expect(pgErrorCode(thrown)).toBe("23514")
  })

  test("FR-003：活跃状态占用 site_id；draft 与 archived 不占用；非 site_skill 不参与唯一索引", async () => {
    const db = freshDb()
    await migrate(db)
    await seedUser(db)

    // 同一系统允许多份草稿（draft 不在部分索引条件下）。
    await insertAsset(db, { id: "a_draft_1", status: "draft", siteId: "sys_a" })
    await insertAsset(db, { id: "a_draft_2", status: "draft", siteId: "sys_a" })

    // 五个活跃状态逐个验证「先占者占住、后来者冲突」——每个状态用独立 site_id，
    // 否则只测到「已存在某活跃行」而漏掉 Predicate 少写一个状态（如 offline）。
    for (const status of ["in_review", "pending_tech", "published", "iterating", "offline"] as const) {
      await insertAsset(db, { id: `occ_${status}_1`, status, siteId: `sys_${status}` })
      const conflict = await failureOf(
        insertAsset(db, { id: `occ_${status}_2`, status, siteId: `sys_${status}` }),
      )
      expect(pgErrorCode(conflict)).toBe("23505")
    }

    // 归档释放 site_id，后续新资产可以占用。
    await insertAsset(db, { id: "a_review", status: "in_review", siteId: "sys_release" })
    await db.execute(sql`update auth.asset set status = 'archived', archived_at = 2000 where id = 'a_review'`)
    await insertAsset(db, { id: "a_pending", status: "pending_tech", siteId: "sys_release" })

    // 非 site_skill 行不参与该索引：同 site_id 的普通 skill 可并存。
    await insertAsset(db, { id: "s1", type: "skill", status: "published", siteId: "sys_release" })
    await insertAsset(db, { id: "s2", type: "skill", status: "published", siteId: "sys_release" })
  })

  test("FR-001 / FR-003：0053 同时把 role_resource.resource_type 闭集扩为含 site_skill（保留 governance）", async () => {
    const db = freshDb()
    await migrate(db)

    expect(await roleResourceTypeLiterals(db)).toEqual([
      "governance",
      "knowledge_base",
      "mcp",
      "site_skill",
      "skill",
    ])

    await db.execute(sql`insert into auth.role (id, name) values ('r_site', '站点技能审核员')`)
    await seedUser(db)
    await insertAsset(db, { id: "a_site_role", status: "published", siteId: "sys_role" })
    await db.execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('r_site', 'site_skill', 'a_site_role', 'read')
    `)

    const thrown = await failureOf(
      db.execute(sql`
        insert into auth.role_resource (role_id, resource_type, resource_id, perm)
        values ('r_site', 'telepathy', 'a_site_role', 'read')
      `),
    )
    expect(pgErrorCode(thrown)).toBe("23514")
  })

  test("0053 回滚：撤掉索引 / site_id 列，并把两个闭集收回旧值", async () => {
    const db = freshDb()
    const applied = await migrate(db)
    expect(applied).toContain(VERSION)

    await rollbackNewerVersions(db)
    await rollback(db, VERSION)

    expect(await siteSkillIndex(db)).toBeUndefined()
    expect(await assetColumns(db)).toEqual([])
    expect(await assetTypeCheckLiterals(db)).toEqual(["knowledge_base", "mcp", "skill"])
    // 0013 仍生效：governance 保留在旧闭集里。
    expect(await roleResourceTypeLiterals(db)).toEqual(["governance", "knowledge_base", "mcp", "skill"])

    await seedUser(db)
    const thrown = await failureOf(
      db.execute(sql`
        insert into auth.asset
          (id, name, type, description, icon, category, owner_id, owner_name, visibility,
           status, created_at, updated_at)
        values
          ('a_site', 'a_site', 'site_skill', '说明', 'icon', 'case-handling',
           'u1', '张三', 'global', 'draft', 1000, 1000)
      `),
    )
    expect(pgErrorCode(thrown)).toBe("23514")
  })

  test("0053 回滚 fail-closed：仍有 site_skill 授权行时零 DDL 变化，清理后可重试成功", async () => {
    const db = freshDb()
    await migrate(db)
    await rollbackNewerVersions(db)
    await db.execute(sql`insert into auth.role (id, name) values ('r_site', '站点技能审核员')`)
    await db.execute(sql`
      insert into auth.role_resource (role_id, resource_type, resource_id, perm)
      values ('r_site', 'site_skill', 'a_site_role', 'read')
    `)

    await failureOf(rollback(db, VERSION))

    // 预检在任何 DDL 之前失败：两条约束保持迁移后的闭集（不是缺约束 / 被收窄），
    // 索引、site_id 列、记账行都原样（rollback() 不包事务，靠 down 脚本自证原子）。
    expect(await assetTypeCheckLiterals(db)).toEqual([
      "knowledge_base",
      "mcp",
      "site_skill",
      "skill",
    ])
    expect(await roleResourceTypeLiterals(db)).toEqual([
      "governance",
      "knowledge_base",
      "mcp",
      "site_skill",
      "skill",
    ])
    expect(await siteSkillIndex(db)).toBeDefined()
    expect(await assetColumns(db)).toEqual([
      { column_name: "site_id", data_type: "text", is_nullable: "YES" },
    ])
    expect(
      rowsOf(await db.execute(sql`select version from auth._migration where version = ${VERSION}`)),
    ).toHaveLength(1)

    // 清理阻塞行后**重试**应成功（上次失败没有留下缺约束 / 半套 DDL）。
    await db.execute(sql`delete from auth.role_resource where role_id = 'r_site' and resource_type = 'site_skill'`)
    await rollback(db, VERSION)

    expect(await siteSkillIndex(db)).toBeUndefined()
    expect(await assetColumns(db)).toEqual([])
    expect(await assetTypeCheckLiterals(db)).toEqual(["knowledge_base", "mcp", "skill"])
    expect(await roleResourceTypeLiterals(db)).toEqual(["governance", "knowledge_base", "mcp", "skill"])
    expect(
      rowsOf(await db.execute(sql`select version from auth._migration where version = ${VERSION}`)),
    ).toEqual([])
  })

  test("0053 回滚 fail-closed：仍有 site_skill 资产行时零 DDL 变化，清理后可重试成功", async () => {
    const db = freshDb()
    await migrate(db)
    await rollbackNewerVersions(db)
    await seedUser(db)
    await insertAsset(db, { id: "a_site_blocked", status: "draft", siteId: "sys_blocked" })

    await failureOf(rollback(db, VERSION))

    expect(await assetTypeCheckLiterals(db)).toEqual([
      "knowledge_base",
      "mcp",
      "site_skill",
      "skill",
    ])
    expect(await roleResourceTypeLiterals(db)).toEqual([
      "governance",
      "knowledge_base",
      "mcp",
      "site_skill",
      "skill",
    ])
    expect(await siteSkillIndex(db)).toBeDefined()
    expect(await assetColumns(db)).toEqual([
      { column_name: "site_id", data_type: "text", is_nullable: "YES" },
    ])
    expect(
      rowsOf(await db.execute(sql`select version from auth._migration where version = ${VERSION}`)),
    ).toHaveLength(1)

    await db.execute(sql`delete from auth.asset where id = 'a_site_blocked'`)
    await rollback(db, VERSION)

    expect(await siteSkillIndex(db)).toBeUndefined()
    expect(await assetColumns(db)).toEqual([])
    expect(await assetTypeCheckLiterals(db)).toEqual(["knowledge_base", "mcp", "skill"])
    expect(await roleResourceTypeLiterals(db)).toEqual(["governance", "knowledge_base", "mcp", "skill"])
    expect(
      rowsOf(await db.execute(sql`select version from auth._migration where version = ${VERSION}`)),
    ).toEqual([])
  })
})
