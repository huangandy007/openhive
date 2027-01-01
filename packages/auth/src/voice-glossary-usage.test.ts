import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { migrate, rowsOf } from "./migrate"
import { startProductionDb, type ProductionDb } from "./test-support"
import {
  VOICE_GLOSSARY_UNUSED_DAYS,
  listGlobalVoiceGlossary,
  listUnusedVoiceGlossary,
  listVoiceGlossary,
  recordVoiceGlossaryMatches,
  replaceVoiceGlossaryTerms,
  restoreVoiceGlossaryTerms,
  softDeleteVoiceGlossaryTerms,
} from "./voice-glossary"

/**
 * 032 扩展 · 词表命中统计、90 天未命中查询与软删除/恢复（0055）。
 *
 * 这些用例钉住：
 * ① `recordVoiceGlossaryMatches` 只更新命中且未删除的同作用域/同项目行，累加 match_count 与 last_matched_at；
 * ② `listUnusedVoiceGlossary` 把「从未命中且创建超 90 天」与「最近命中早于 90 天」列为未命中，
 *    排除新词、近期命中词、软删除词与其他项目词，并按最久未活动排序；
 * ③ 软删除隐藏词条、可恢复；恢复时若同词已有活跃行则跳过，不撞唯一索引；
 * ④ 软删除后的同名词允许重新加入（唯一索引只约束未删除行）。
 */

const T = 30_000
const NOW = 2_000_000_000
const DAY = 86_400
const 用户 = "gl-usage-u"

let pg: ProductionDb | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
})

afterAll(async () => {
  await pg?.stop()
})

beforeEach(async () => {
  await pg!.db.execute(sql`truncate auth.voice_glossary`)
  await pg!.db.execute(sql`delete from auth.user where id = ${用户}`)
  await pg!.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values (${用户}, '090099', '词表统计员', 'x', 'x', 'x', 'x', 'x', 0, 'h', 0)
  `)
})

async function 种行(input: {
  id: string
  scope: "global" | "project"
  projectId?: string | null
  term: string
  timeCreated: number
  matchCount?: number
  lastMatchedAt?: number | null
  timeDeleted?: number | null
}) {
  await pg!.db.execute(sql`
    insert into auth.voice_glossary
      (id, scope, project_id, term, created_by, time_created, time_updated, match_count, last_matched_at, time_deleted)
    values
      (${input.id}, ${input.scope}, ${input.projectId ?? null}, ${input.term}, ${用户}, ${input.timeCreated}, ${input.timeCreated},
       ${input.matchCount ?? 0}, ${input.lastMatchedAt ?? null}, ${input.timeDeleted ?? null})
  `)
}

async function 库内行(term: string) {
  return rowsOf(
    await pg!.db.execute(sql`
      select scope, project_id, term, match_count, last_matched_at, time_deleted, time_updated
      from auth.voice_glossary
      where term = ${term}
      order by id
    `),
  ).map((row) => ({
    scope: String(row.scope),
    projectId: row.project_id === null ? null : String(row.project_id),
    term: String(row.term),
    matchCount: Number(row.match_count),
    lastMatchedAt: row.last_matched_at === null ? null : Number(row.last_matched_at),
    timeDeleted: row.time_deleted === null ? null : Number(row.time_deleted),
    timeUpdated: Number(row.time_updated),
  }))
}

describe("0055 词表命中统计与软删除", () => {
  test("表为新增列提供默认值，且软删除不占用活跃唯一索引", async () => {
    await 种行({ id: "d1", scope: "global", term: "默认值词", timeCreated: NOW })
    const [行] = rowsOf(await pg!.db.execute(sql`select match_count, last_matched_at, time_deleted from auth.voice_glossary where id = 'd1'`))
    expect(Number(行?.match_count)).toBe(0)
    expect(行?.last_matched_at).toBeNull()
    expect(行?.time_deleted).toBeNull()

    await softDeleteVoiceGlossaryTerms(pg!.db, { scope: "global", terms: ["默认值词"], now: NOW + 1 })
    // 软删除后同名词可以重新加入（唯一索引已改为只约束未删除行）。
    await pg!.db.transaction((tx) =>
      replaceVoiceGlossaryTerms(tx, { scope: "global", terms: ["默认值词"], userId: 用户, now: NOW + 2 }),
    )
    expect(await listGlobalVoiceGlossary(pg!.db)).toEqual(["默认值词"])
    const 全部 = await 库内行("默认值词")
    expect(全部).toHaveLength(2)
    expect(全部.filter((行) => 行.timeDeleted === null)).toHaveLength(1)
    expect(全部.filter((行) => 行.timeDeleted === NOW + 1)).toHaveLength(1)
  })

  test("命中统计：只更新命中且活跃的同作用域/同项目行，累加次数并刷新 last_matched_at", async () => {
    await 种行({ id: "g1", scope: "global", term: "全局命中", timeCreated: 10 })
    await 种行({ id: "p1a", scope: "project", projectId: "p1", term: "项目命中", timeCreated: 10 })
    await 种行({ id: "p1b", scope: "project", projectId: "p1", term: "项目未中", timeCreated: 10 })
    await 种行({ id: "p2a", scope: "project", projectId: "p2", term: "项目命中", timeCreated: 10 })
    await 种行({ id: "p1c", scope: "project", projectId: "p1", term: "已删除词", timeCreated: 10, timeDeleted: 20 })

    expect(
      await recordVoiceGlossaryMatches(pg!.db, {
        scope: "project",
        projectId: "p1",
        terms: ["项目命中", "项目命中", "项目未中", "不存在词", "已删除词"],
        now: 200,
      }),
    ).toEqual(["项目命中", "项目未中"])

    const 项目命中行 = (await 库内行("项目命中")).find((行) => 行.projectId === "p1")!
    expect(项目命中行.matchCount).toBe(1)
    expect(项目命中行.lastMatchedAt).toBe(200)
    const 其他项目 = (await 库内行("项目命中")).find((行) => 行.projectId === "p2")!
    expect(其他项目.matchCount).toBe(0)
    expect(其他项目.lastMatchedAt).toBeNull()
    const 未中 = (await 库内行("项目未中"))[0]!
    expect(未中.matchCount).toBe(1)
    expect(未中.lastMatchedAt).toBe(200)
    const 已删 = (await 库内行("已删除词"))[0]!
    expect(已删.matchCount).toBe(0)
    expect(已删.lastMatchedAt).toBeNull()

    await recordVoiceGlossaryMatches(pg!.db, { scope: "global", terms: ["全局命中"], now: 300 })
    await recordVoiceGlossaryMatches(pg!.db, { scope: "project", projectId: "p1", terms: ["项目命中"], now: 400 })
    expect((await 库内行("全局命中"))[0]).toMatchObject({ matchCount: 1, lastMatchedAt: 300 })
    expect((await 库内行("项目命中")).find((行) => 行.projectId === "p1")).toMatchObject({
      matchCount: 2,
      lastMatchedAt: 400,
    })

    expect(await recordVoiceGlossaryMatches(pg!.db, { scope: "global", terms: [], now: 500 })).toEqual([])
  })

  test("未命中查询：90 天窗口按最近活动（命中时间，否则创建时间）判断，排除新词/近期命中/软删除/其他项目", async () => {
    expect(VOICE_GLOSSARY_UNUSED_DAYS).toBe(90)
    const 旧从未 = "旧从未命中"
    const 旧久未中 = "旧久未命中"
    const 新从未 = "新从未命中"
    const 旧近期中 = "旧近期命中"
    const 已删除 = "已删未命中"
    const 项目二词 = "项目二未命中"
    const 全局未中 = "全局未命中"
    await 种行({ id: "u1", scope: "project", projectId: "p1", term: 旧从未, timeCreated: NOW - 91 * DAY })
    await 种行({
      id: "u2",
      scope: "project",
      projectId: "p1",
      term: 旧久未中,
      timeCreated: NOW - 200 * DAY,
      matchCount: 2,
      lastMatchedAt: NOW - 100 * DAY,
    })
    await 种行({ id: "u3", scope: "project", projectId: "p1", term: 新从未, timeCreated: NOW - 3 * DAY })
    await 种行({
      id: "u4",
      scope: "project",
      projectId: "p1",
      term: 旧近期中,
      timeCreated: NOW - 200 * DAY,
      matchCount: 1,
      lastMatchedAt: NOW - 2 * DAY + 3600,
    })
    await 种行({
      id: "u5",
      scope: "project",
      projectId: "p1",
      term: 已删除,
      timeCreated: NOW - 90 * DAY,
      timeDeleted: NOW - DAY,
    })
    await 种行({ id: "u6", scope: "project", projectId: "p2", term: 项目二词, timeCreated: NOW - 90 * DAY })
    await 种行({ id: "u7", scope: "global", term: 全局未中, timeCreated: NOW - 120 * DAY })

    const 项目未用 = await listUnusedVoiceGlossary(pg!.db, { scope: "project", projectId: "p1", now: NOW })
    expect(项目未用.map((项) => 项.term)).toEqual([旧久未中, 旧从未])
    expect(项目未用[0]).toEqual({
      term: 旧久未中,
      matchCount: 2,
      lastMatchedAt: NOW - 100 * DAY,
      timeCreated: NOW - 200 * DAY,
    })
    expect(项目未用[1]).toEqual({
      term: 旧从未,
      matchCount: 0,
      lastMatchedAt: null,
      timeCreated: NOW - 91 * DAY,
    })

    const 全局未用 = await listUnusedVoiceGlossary(pg!.db, { scope: "global", now: NOW })
    expect(全局未用.map((项) => 项.term)).toEqual([全局未中])

    // 自定义窗口生效：5 天窗口仍把 91 天前创建、从未命中的词视为超过窗口。
    const 五天窗口 = await listUnusedVoiceGlossary(pg!.db, { scope: "project", projectId: "p1", days: 5, now: NOW })
    expect(五天窗口.map((项) => 项.term)).toEqual([旧久未中, 旧从未])
    const 两天窗口 = await listUnusedVoiceGlossary(pg!.db, { scope: "project", projectId: "p1", days: 2, now: NOW })
    expect(两天窗口.map((项) => 项.term)).toEqual([旧久未中, 旧从未, 新从未])
  })

  test("软删除与恢复：隐藏/恢复词条、隔离项目、遇到已有同词活跃行时跳过恢复且不冲突", async () => {
    await 种行({ id: "s1", scope: "project", projectId: "p1", term: "待清理甲", timeCreated: NOW - 40 * DAY })
    await 种行({ id: "s2", scope: "project", projectId: "p1", term: "待清理乙", timeCreated: NOW - 40 * DAY })
    await 种行({ id: "s3", scope: "project", projectId: "p1", term: "保留词", timeCreated: NOW - 40 * DAY })
    await 种行({ id: "s4", scope: "project", projectId: "p2", term: "待清理甲", timeCreated: NOW - 40 * DAY })

    const 已清理 = await softDeleteVoiceGlossaryTerms(pg!.db, {
      scope: "project",
      projectId: "p1",
      terms: ["待清理甲", "待清理乙", "保留词", "不存在词"],
      now: NOW,
    })
    expect([...已清理].sort()).toEqual(["保留词", "待清理甲", "待清理乙"].sort())
    expect(await listVoiceGlossary(pg!.db, "p1")).toEqual([])
    // 其他项目同名词不受影响。
    expect(await listVoiceGlossary(pg!.db, "p2")).toEqual(["待清理甲"])
    expect((await 库内行("保留词"))[0]).toMatchObject({ timeDeleted: NOW, timeUpdated: NOW })

    // 清理空列表是幂等 no-op。
    expect(await softDeleteVoiceGlossaryTerms(pg!.db, { scope: "project", projectId: "p1", terms: [], now: NOW })).toEqual([])

    // 恢复前把「待清理甲」重新加入活跃表，模拟清理后用户又手工加回同名。
    await pg!.db.transaction((tx) =>
      replaceVoiceGlossaryTerms(tx, {
        scope: "project",
        projectId: "p1",
        terms: ["待清理甲"],
        userId: 用户,
        now: NOW + 10,
      }),
    )

    const 恢复 = await restoreVoiceGlossaryTerms(pg!.db, {
      scope: "project",
      projectId: "p1",
      terms: ["待清理甲", "待清理乙", "保留词", "不存在词"],
      now: NOW + 20,
    })
    // 「待清理甲」已有活跃行 ⇒ 跳过；「待清理乙」「保留词」恢复成功。
    expect([...恢复].sort()).toEqual(["保留词", "待清理乙"].sort())
    expect((await listVoiceGlossary(pg!.db, "p1")).sort()).toEqual(["保留词", "待清理甲", "待清理乙"].sort())
    const 甲行 = (await 库内行("待清理甲")).filter((行) => 行.projectId === "p1")
    expect(甲行.filter((行) => 行.timeDeleted === null)).toHaveLength(1)
    expect(甲行.filter((行) => 行.timeDeleted !== null)).toHaveLength(1)
    // 恢复后的活跃行 time_updated 更新。
    const 乙行 = (await 库内行("待清理乙"))[0]!
    expect(乙行.timeDeleted).toBeNull()
    expect(乙行.timeUpdated).toBe(NOW + 20)
  }, T)
})
