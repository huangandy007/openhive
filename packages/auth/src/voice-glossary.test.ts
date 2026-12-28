import { describe, expect, test } from "bun:test"
import { PGlite } from "@electric-sql/pglite"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate, migrationVersions, rollback, rowsOf } from "./migrate"
import { pgErrorCode } from "./pg-errors"

/**
 * 032-voice-glossary · T001 迁移与约束（[FR-002] / [FR-023]）。
 *
 * 这些用例钉的是「库作为最后一道防线」：
 * ① `auth.voice_glossary` 表/列/索引/中文注释；
 * ② scope 与 project_id 一致性、scope 闭集；
 * ③ 词条长度 2–30（char_length）；
 * ④ 全局唯一、项目内唯一、跨项目同词允许、全局与项目同名允许；
 * ⑤ up/down 可重跑；
 * ⑥ 迁移只建空表（不预置验证文章词条）。
 */

const VERSION = "0054_voice_glossary"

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

async function tableExists(db: Db): Promise<boolean> {
  const result = await db.execute(sql`
    select count(*)::int as n from information_schema.tables
    where table_schema = 'auth' and table_name = 'voice_glossary'
  `)
  return Number(rowsOf(result)[0]?.n ?? 0) > 0
}

async function glossaryColumns(db: Db) {
  const result = await db.execute(sql`
    select column_name, data_type, is_nullable
    from information_schema.columns
    where table_schema = 'auth' and table_name = 'voice_glossary'
    order by ordinal_position
  `)
  return rowsOf(result).map((row) => ({
    column_name: String(row.column_name),
    data_type: String(row.data_type),
    is_nullable: String(row.is_nullable),
  }))
}

async function glossaryIndexNames(db: Db): Promise<string[]> {
  const result = await db.execute(sql`
    select indexname from pg_indexes
    where schemaname = 'auth' and tablename = 'voice_glossary'
    order by indexname
  `)
  return rowsOf(result).map((row) => String(row.indexname))
}

async function insertTerm(
  db: Db,
  input: { id: string; scope: string; projectId?: string | null; term: string },
) {
  await db.execute(sql`
    insert into auth.voice_glossary
      (id, scope, project_id, term, created_by, time_created, time_updated)
    values
      (${input.id}, ${input.scope}, ${input.projectId ?? null}, ${input.term}, null, 1000, 1000)
  `)
}

const EXPECTED_INDEXES = [
  "voice_glossary_global_term_unique",
  "voice_glossary_pkey",
  "voice_glossary_project_idx",
  "voice_glossary_project_term_unique",
]

describe("0054_voice_glossary 迁移（[FR-002][FR-023]）", () => {
  test("[FR-002][FR-023] 0054 随迁移应用：建出 auth.voice_glossary 表、列、索引与中文注释", async () => {
    const db = freshDb()
    const applied = await migrate(db)

    expect(applied).toContain(VERSION)
    expect(await migrationVersions()).toContain(VERSION)
    expect(await tableExists(db)).toBe(true)

    expect(await glossaryColumns(db)).toEqual([
      { column_name: "id", data_type: "text", is_nullable: "NO" },
      { column_name: "scope", data_type: "text", is_nullable: "NO" },
      { column_name: "project_id", data_type: "text", is_nullable: "YES" },
      { column_name: "term", data_type: "text", is_nullable: "NO" },
      { column_name: "created_by", data_type: "text", is_nullable: "YES" },
      { column_name: "time_created", data_type: "integer", is_nullable: "NO" },
      { column_name: "time_updated", data_type: "integer", is_nullable: "NO" },
    ])

    expect(await glossaryIndexNames(db)).toEqual(EXPECTED_INDEXES)

    const [tableComment] = rowsOf(
      await db.execute(sql`
        select obj_description(c.oid, 'pg_class') as comment
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'auth' and c.relname = 'voice_glossary'
      `),
    )
    expect(String(tableComment?.comment)).toContain("语音专有名词")

    const columnsWithoutComment = rowsOf(
      await db.execute(sql`
        select a.attname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid
        where n.nspname = 'auth' and c.relname = 'voice_glossary'
          and a.attnum > 0 and not a.attisdropped
          and (col_description(c.oid, a.attnum) is null or btrim(col_description(c.oid, a.attnum)) = '')
      `),
    )
    expect(columnsWithoutComment).toEqual([])
  })

  test("[FR-023] scope/project 一致性：global 必须无 project_id、project 必须非空，scope 闭集拒绝未知值", async () => {
    const db = freshDb()
    await migrate(db)

    await insertTerm(db, { id: "g_ok", scope: "global", projectId: null, term: "全局词" })
    await insertTerm(db, { id: "p_ok", scope: "project", projectId: "p1", term: "项目词" })

    const globalWithProject = await failureOf(
      insertTerm(db, { id: "g_bad", scope: "global", projectId: "p1", term: "全局带项目" }),
    )
    expect(pgErrorCode(globalWithProject)).toBe("23514")

    const projectWithoutProject = await failureOf(
      insertTerm(db, { id: "p_bad", scope: "project", projectId: null, term: "项目无项目" }),
    )
    expect(pgErrorCode(projectWithoutProject)).toBe("23514")

    const unknownScope = await failureOf(
      insertTerm(db, { id: "s_bad", scope: "personal", projectId: null, term: "未知作用域" }),
    )
    expect(pgErrorCode(unknownScope)).toBe("23514")
  })

  test("[FR-023] 词条长度：2/30 字符接受，1/31 字符被 CHECK 拒绝", async () => {
    const db = freshDb()
    await migrate(db)

    await insertTerm(db, { id: "len_min", scope: "global", term: "两字" })
    await insertTerm(db, { id: "len_max", scope: "project", projectId: "p1", term: "名".repeat(30) })

    const tooShort = await failureOf(insertTerm(db, { id: "len_short", scope: "global", term: "一" }))
    expect(pgErrorCode(tooShort)).toBe("23514")

    const tooLong = await failureOf(
      insertTerm(db, { id: "len_long", scope: "global", term: "名".repeat(31) }),
    )
    expect(pgErrorCode(tooLong)).toBe("23514")
  })

  test("[FR-023] 全局唯一：重复全局词条被唯一索引拒绝", async () => {
    const db = freshDb()
    await migrate(db)

    await insertTerm(db, { id: "g1", scope: "global", term: "专有名词" })
    const duplicate = await failureOf(insertTerm(db, { id: "g2", scope: "global", term: "专有名词" }))
    expect(pgErrorCode(duplicate)).toBe("23505")
  })

  test("[FR-023] 项目内唯一：同项目重复词条被拒，跨项目同词与全局同名均允许", async () => {
    const db = freshDb()
    await migrate(db)

    await insertTerm(db, { id: "p1_a", scope: "project", projectId: "p1", term: "同名术语" })
    const duplicateInProject = await failureOf(
      insertTerm(db, { id: "p1_b", scope: "project", projectId: "p1", term: "同名术语" }),
    )
    expect(pgErrorCode(duplicateInProject)).toBe("23505")

    // 跨项目同词允许（项目间完全隔离）。
    await insertTerm(db, { id: "p2_a", scope: "project", projectId: "p2", term: "同名术语" })

    // 全局与项目同名允许（部分唯一索引按 scope 隔离）。
    await insertTerm(db, { id: "g_a", scope: "global", term: "同名术语" })
  })

  test("[FR-023] up/down 可重跑：回滚删表并撤记账，再 migrate 重新建出", async () => {
    const db = freshDb()
    const applied = await migrate(db)
    expect(applied).toContain(VERSION)
    expect(await tableExists(db)).toBe(true)

    // rollback() 只认 head：按 migrate.test.ts 的写法从 head 逆序撤到 0054，
    // 下一条迁移落地后本用例不必再改（不写死 rollback(db, VERSION)）。
    for (const version of [...applied].reverse()) {
      await rollback(db, version)
      if (version === VERSION) break
    }

    expect(await tableExists(db)).toBe(false)
    expect(
      rowsOf(await db.execute(sql`select version from auth._migration where version = ${VERSION}`)),
    ).toEqual([])
    expect(await migrationVersions()).toContain(VERSION)

    const reapplied = await migrate(db)
    expect(reapplied).toContain(VERSION)
    expect(await tableExists(db)).toBe(true)
    expect(await glossaryIndexNames(db)).toEqual(EXPECTED_INDEXES)
  })

  test("[FR-023] 迁移只建空表：不预置任何词条（含验证文章词条）", async () => {
    const db = freshDb()
    await migrate(db)

    const rows = rowsOf(await db.execute(sql`select term from auth.voice_glossary order by term`))
    expect(rows).toEqual([])
  })
})
