import { afterEach, describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { migrate, rowsOf } from "./migrate"
import { readSkillUse, recordSkillUse } from "./skill-use"
import { startProductionDb, type ProductionDb } from "./test-support"

/**
 * 021 · 右栏技能快捷按钮的使用频次（`auth.skill_quick_use`）。
 *
 * 判据落在「库里读得回来」：这层的价值是跨设备、跨项目记住哪几个技能常用。
 * ① 首次记录 = 1 次；再记 = 2 次且 `last_used_at` 更新；
 * ② 用户之间、技能之间互不串行；
 * ③ 按用户读全量（客户端据此排序）；
 * ④ 用户注销级联删除。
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
      ('u2', '010002', '乙民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0)
  `)
  return database.db
}

describe("auth.skill_quick_use", () => {
  test("迁移建了表，主键是 (user_id, skill_name)", async () => {
    const db = await freshDb()
    const rows = await db.execute(sql`
      select a.attname
      from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = 'auth.skill_quick_use'::regclass and i.indisprimary
    `)
    expect(rowsOf(rows).map((row) => String(row.attname)).sort()).toEqual(["skill_name", "user_id"])
  })

  test("首次记录是 1 次；再记累加并刷新最近使用时间", async () => {
    const db = await freshDb()
    expect(await readSkillUse(db, "u1")).toEqual({})

    await recordSkillUse(db, { userId: "u1", skillName: "资金分析", now: 1_764_660_000 })
    expect(await readSkillUse(db, "u1")).toEqual({
      资金分析: { useCount: 1, lastUsedAt: 1_764_660_000 },
    })

    await recordSkillUse(db, { userId: "u1", skillName: "资金分析", now: 1_764_660_100 })
    expect(await readSkillUse(db, "u1")).toEqual({
      资金分析: { useCount: 2, lastUsedAt: 1_764_660_100 },
    })
  })

  test("用户之间、技能之间互不串行", async () => {
    const db = await freshDb()
    await recordSkillUse(db, { userId: "u1", skillName: "资金分析", now: 10 })
    await recordSkillUse(db, { userId: "u1", skillName: "话单分析", now: 20 })
    await recordSkillUse(db, { userId: "u2", skillName: "资金分析", now: 30 })

    expect(await readSkillUse(db, "u1")).toEqual({
      资金分析: { useCount: 1, lastUsedAt: 10 },
      话单分析: { useCount: 1, lastUsedAt: 20 },
    })
    expect(await readSkillUse(db, "u2")).toEqual({
      资金分析: { useCount: 1, lastUsedAt: 30 },
    })
  })

  /**
   * `__proto__` / `constructor` 是合法的 frontmatter 技能名（虽然少见），也是普通对象键的
   * 两个坑：赋值 `结果["__proto__"] = …` 会触发原型 setter，键从回包里**消失**（实测
   * `Object.hasOwn` 为 false）。必须用 `defineProperty` 落成自有属性。
   */
  test("技能名是 __proto__ / constructor 时也读得回来（不被原型吞掉）", async () => {
    const db = await freshDb()
    await recordSkillUse(db, { userId: "u1", skillName: "__proto__", now: 10 })
    await recordSkillUse(db, { userId: "u1", skillName: "constructor", now: 20 })

    const 结果 = await readSkillUse(db, "u1")
    expect(Object.hasOwn(结果, "__proto__")).toBe(true)
    expect(结果["__proto__"]).toEqual({ useCount: 1, lastUsedAt: 10 })
    expect(Object.hasOwn(结果, "constructor")).toBe(true)
    expect(结果["constructor"]).toEqual({ useCount: 1, lastUsedAt: 20 })
  })

  test("用户注销级联删除使用记录", async () => {
    const db = await freshDb()
    await recordSkillUse(db, { userId: "u1", skillName: "资金分析", now: 1 })
    await db.execute(sql`delete from auth.user where id = 'u1'`)
    expect(await readSkillUse(db, "u1")).toEqual({})
  })
})
