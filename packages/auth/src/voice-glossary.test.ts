import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { PGlite } from "@electric-sql/pglite"
import { getTableColumns, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate, migrationVersions, rollback, rowsOf } from "./migrate"
import { pgErrorCode } from "./pg-errors"
import { startProductionDb, type ProductionDb } from "./test-support"
import {
  VOICE_GLOSSARY_LIMITS,
  VOICE_GLOSSARY_SCOPES,
  VoiceGlossaryInputError,
  VoiceGlossaryWriteError,
  listGlobalVoiceGlossary,
  listVoiceGlossary,
  normalizeVoiceGlossaryTerms,
  replaceVoiceGlossaryTerms,
  sortVoiceGlossaryEntries,
  voiceGlossary,
} from "./voice-glossary"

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
      { column_name: "match_count", data_type: "integer", is_nullable: "NO" },
      { column_name: "last_matched_at", data_type: "integer", is_nullable: "YES" },
      { column_name: "time_deleted", data_type: "integer", is_nullable: "YES" },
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

/**
 * T002 词条规则与限额纯函数（[FR-001][FR-003][FR-004]）。
 *
 * 这些用例是服务端唯一权威规则的钉子：
 * ① 常量值与作用域上限；
 * ② trim / 去空 / 同层精确去重保留首现顺序；
 * ③ 长度 2–30 按 Unicode 码点（`Array.from`）计，与 PG `char_length` 一致；
 * ④ 禁用字符（空白/逗号/顿号/换行）整项拒绝；
 * ⑤ 去重后超限整次拒绝；
 * ⑥ 错误对象不回显词条原文（仅 `ok` / `code` / 安全 `index`）；
 * ⑦ 稳定排序 `time_created asc, term asc`。
 */

describe("词条规则与限额纯函数（[FR-001][FR-003][FR-004]）", () => {
  test("[FR-001][FR-004] VOICE_GLOSSARY_LIMITS 常量：global 1000 / project 1000 / effective 2000 / termMin 2 / termMax 30", () => {
    expect(VOICE_GLOSSARY_LIMITS).toEqual({
      global: 1000,
      project: 1000,
      effective: 2000,
      termMin: 2,
      termMax: 30,
    })
  })

  test("[FR-003] 合法词条：trim、剔除空串、保持首次出现顺序并同层精确去重", () => {
    const result = normalizeVoiceGlossaryTerms([
      " 循证行动 ",
      "",
      "   ",
      "\t",
      "　无淡季　",
      "循证行动",
      "帕克兰\t",
      "Alpha",
      "alpha",
      " Alpha ",
    ])
    expect(result).toEqual({
      ok: true,
      terms: ["循证行动", "无淡季", "帕克兰", "Alpha", "alpha"],
    })
  })

  test("[FR-003][FR-004] 长度边界：2/30 接受，1/31 拒绝；按 Array.from 码点计数（中文/组合字符/星面字符）", () => {
    expect(normalizeVoiceGlossaryTerms(["两字"])).toEqual({ ok: true, terms: ["两字"] })
    expect(normalizeVoiceGlossaryTerms(["名".repeat(30)])).toEqual({
      ok: true,
      terms: ["名".repeat(30)],
    })
    // 组合字符：e + U+0301 是 2 个码点（PG char_length 同计 2，不是 1 个字形）。
    expect(normalizeVoiceGlossaryTerms(["e\u0301"])).toEqual({ ok: true, terms: ["e\u0301"] })
    // 星面字符：UTF-16 码元 2 个、Unicode 码点 1 个；按码点计应判 1 字非法、2 字合法。
    const astral = "𠀀"
    expect(astral.length).toBe(2)
    expect(normalizeVoiceGlossaryTerms([astral])).toEqual({
      ok: false,
      code: "invalid_term",
      index: 0,
    })
    expect(normalizeVoiceGlossaryTerms([astral + astral])).toEqual({
      ok: true,
      terms: [astral + astral],
    })
    expect(normalizeVoiceGlossaryTerms(["名".repeat(31)])).toEqual({
      ok: false,
      code: "invalid_term",
      index: 0,
    })
    // index 指向原始入参下标（前面被剔除的空串也占位）。
    expect(normalizeVoiceGlossaryTerms(["", "合法词条", "一"])).toEqual({
      ok: false,
      code: "invalid_term",
      index: 2,
    })
  })

  const FORBIDDEN_CASES = [
    ["半角空格", "无 淡季"],
    ["制表符", "无\t淡季"],
    ["全角空格", "无　淡季"],
    ["英文逗号", "无,淡季"],
    ["中文逗号", "无，淡季"],
    ["顿号", "无、淡季"],
    ["换行", "无\n淡季"],
    ["回车", "无\r淡季"],
  ] as const

  for (const [label, term] of FORBIDDEN_CASES) {
    test(`[FR-003][FR-004] 禁用字符·${label}：返回 invalid_term（≤ 30 字符也不放行）`, () => {
      expect(normalizeVoiceGlossaryTerms([term])).toEqual({
        ok: false,
        code: "invalid_term",
        index: 0,
      })
    })
  }

  test("[FR-003][FR-004][FR-016] 控制字符（NUL/BEL/DEL/C1）与未配对代理项返回 invalid_term（不落 PG 500）", () => {
    for (const term of ["无\u0000淡季", "无\u0007淡季", "无\u007f淡季", "无\u0085淡季", "无\uD800淡季"]) {
      expect(normalizeVoiceGlossaryTerms([term])).toEqual({
        ok: false,
        code: "invalid_term",
        index: 0,
      })
    }
    // 配对代理项（合法星面字符）仍接受，不误伤。
    expect(normalizeVoiceGlossaryTerms(["𠀀文"])).toEqual({ ok: true, terms: ["𠀀文"] })
  })

  test("[FR-003][FR-004] 非字符串数组项与非法入参返回 bad_request", () => {
    expect(normalizeVoiceGlossaryTerms(["合法词条", 42])).toEqual({
      ok: false,
      code: "bad_request",
      index: 1,
    })
    expect(normalizeVoiceGlossaryTerms(["合法词条", null])).toEqual({
      ok: false,
      code: "bad_request",
      index: 1,
    })
    expect(normalizeVoiceGlossaryTerms(null)).toEqual({ ok: false, code: "bad_request" })
    expect(normalizeVoiceGlossaryTerms("合法词条")).toEqual({ ok: false, code: "bad_request" })
    expect(normalizeVoiceGlossaryTerms({ terms: ["合法词条"] })).toEqual({
      ok: false,
      code: "bad_request",
    })
  })

  test("[FR-003][FR-013] 空数组与全空白/全空串数组合法，返回空词表", () => {
    expect(normalizeVoiceGlossaryTerms([])).toEqual({ ok: true, terms: [] })
    expect(normalizeVoiceGlossaryTerms(["", "   ", "\t\n"])).toEqual({ ok: true, terms: [] })
  })

  test("[FR-004] 作用域上限：global 1000、project 1000、默认生效 2000；去重后超限返回 too_many_terms", () => {
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => `术语${String(i).padStart(4, "0")}`)

    expect(normalizeVoiceGlossaryTerms(make(1000), VOICE_GLOSSARY_LIMITS.global)).toEqual({
      ok: true,
      terms: make(1000),
    })
    expect(normalizeVoiceGlossaryTerms(make(1001), VOICE_GLOSSARY_LIMITS.global)).toEqual({
      ok: false,
      code: "too_many_terms",
    })
    expect(normalizeVoiceGlossaryTerms(make(1000), VOICE_GLOSSARY_LIMITS.project)).toEqual({
      ok: true,
      terms: make(1000),
    })
    expect(normalizeVoiceGlossaryTerms(make(1001), VOICE_GLOSSARY_LIMITS.project)).toEqual({
      ok: false,
      code: "too_many_terms",
    })
    // 默认按生效上限 2000。
    expect(normalizeVoiceGlossaryTerms(make(2000))).toEqual({ ok: true, terms: make(2000) })
    expect(normalizeVoiceGlossaryTerms(make(2001))).toEqual({
      ok: false,
      code: "too_many_terms",
    })
    // 上限按去重后的条数计：2001 项含 1 个重复 → 2000 条合法。
    expect(
      normalizeVoiceGlossaryTerms([...make(2000), make(1)[0]], VOICE_GLOSSARY_LIMITS.effective),
    ).toEqual({ ok: true, terms: make(2000) })
    // 项目层 1001 项含 1 个重复 → 1000 条合法。
    expect(
      normalizeVoiceGlossaryTerms([...make(1000), make(1)[0]], VOICE_GLOSSARY_LIMITS.project),
    ).toEqual({ ok: true, terms: make(1000) })
  })

  test("[FR-004][FR-007] 错误对象不泄漏词条原文：只有 ok/code/可选 index，且超限整次拒绝", () => {
    const secret = "绝密专名甲乙"
    const invalid = normalizeVoiceGlossaryTerms([`${secret} 空格`])
    expect(invalid).toEqual({ ok: false, code: "invalid_term", index: 0 })
    expect(Object.keys(invalid).sort()).toEqual(["code", "index", "ok"])
    expect(JSON.stringify(invalid)).not.toContain("绝密")

    const tooMany = normalizeVoiceGlossaryTerms(
      Array.from({ length: 1001 }, (_, i) => `全局词条${String(i).padStart(3, "0")}`),
      VOICE_GLOSSARY_LIMITS.global,
    )
    expect(tooMany).toEqual({ ok: false, code: "too_many_terms" })
    expect(Object.keys(tooMany).sort()).toEqual(["code", "ok"])
    expect(JSON.stringify(tooMany)).not.toContain("全局词条")
  })

  test("[FR-003] 稳定排序辅助：time_created 升序、同秒按 term 码元序，返回新数组不改入参", () => {
    const input = [
      { timeCreated: 10, term: "阿" },
      { timeCreated: 10, term: "中" },
      { timeCreated: 5, term: "甲" },
      { timeCreated: 5, term: "乙" },
    ]
    const sorted = sortVoiceGlossaryEntries(input)
    // 码元序固定：中(U+4E2D) < 阿(U+963F)、乙(U+4E59) < 甲(U+7532)，不随中文 locale 变。
    expect(sorted).toEqual([
      { timeCreated: 5, term: "乙" },
      { timeCreated: 5, term: "甲" },
      { timeCreated: 10, term: "中" },
      { timeCreated: 10, term: "阿" },
    ])
    expect(sorted).not.toBe(input)
    expect(input).toEqual([
      { timeCreated: 10, term: "阿" },
      { timeCreated: 10, term: "中" },
      { timeCreated: 5, term: "甲" },
      { timeCreated: 5, term: "乙" },
    ])
  })

  test("[FR-003] 稳定排序辅助：完全同键的项保持原相对顺序", () => {
    const input = [
      { timeCreated: 7, term: "同名词", tag: "first" },
      { timeCreated: 7, term: "同名词", tag: "second" },
    ]
    expect(sortVoiceGlossaryEntries(input).map((item) => item.tag)).toEqual(["first", "second"])
  })
})

/**
 * T003 词表 PG 读写与原子整表替换（[FR-002][FR-004][FR-007][FR-011][FR-023]）。
 *
 * 走 `startProductionDb()`（PGlite + socket，生产 `connect()` 驱动）＋ 全量迁移，
 * 钉住「实现真的把词条落到 auth.voice_glossary，并且事务/锁/上限/外键都按契约工作」：
 * ① Drizzle 模型与迁移列逐列一致；
 * ② 空表/多条读取按 `time_created ASC, term ASC` 确定性排序；
 * ③ 整表替换：删除多余、保留行只更新 `time_updated`（`created_by/time_created/id` 不动）、
 *    新行 `crypto.randomUUID()` ＋ 当前用户 ＋ `time_created=time_updated=now`；
 * ④ 项目按 projectId 隔离，且与全局表互不影响；
 * ⑤ 非法词条/超限/非法 scope 组合整次拒绝，不产生半截写入；
 * ⑥ DB 错误（悬空 `created_by`）回滚整个调用方事务；
 * ⑦ `created_by` 外键 `ON DELETE SET NULL`；
 * ⑧ 仅写行内元数据：不写 `auth.audit_event`，错误与日志不含词条原文；
 * ⑨ 事务内先按 scope/projectId 取 `pg_advisory_xact_lock` 再读写。
 */

const T = 30_000
const NOW = 1_700_000_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const GLOSSARY_USER_IDS = ["gl-u1", "gl-u2"] as const

type ProductionDatabase = ProductionDb["db"]

interface GlossaryDbRow {
  readonly id: string
  readonly scope: string
  readonly projectId: string | null
  readonly term: string
  readonly createdBy: string | null
  readonly timeCreated: number
  readonly timeUpdated: number
}

async function seedGlossaryUser(db: ProductionDatabase, id: string, policeNo: string): Promise<void> {
  await db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values (${id}, ${policeNo}, '词表测试员', 'x', 'x', 'x', 'x', 'x', 0, 'h', 0)
  `)
}

async function glossaryDbRows(db: ProductionDatabase): Promise<GlossaryDbRow[]> {
  const result = await db.execute(sql`
    select id, scope, project_id, term, created_by, time_created, time_updated
    from auth.voice_glossary
    order by scope, project_id nulls first, term
  `)
  return rowsOf(result).map((row) => ({
    id: String(row.id),
    scope: String(row.scope),
    projectId: row.project_id === null ? null : String(row.project_id),
    term: String(row.term),
    createdBy: row.created_by === null ? null : String(row.created_by),
    timeCreated: Number(row.time_created),
    timeUpdated: Number(row.time_updated),
  }))
}

/**
 * 从 drizzle `SQL` 对象里抽出「SQL 文本片段」与「绑定参数」，仅用于断言事务内先取了
 * advisory lock（不依赖 drizzle 的内部类型，换个封装版本也只影响这个测试辅助）。
 */
function inspectSql(query: unknown): { text: string; params: unknown[] } {
  let text = ""
  const params: unknown[] = []

  const walk = (chunk: unknown): void => {
    if (chunk === null || chunk === undefined) {
      params.push(chunk)
      return
    }
    if (typeof chunk === "string" || typeof chunk === "number" || typeof chunk === "boolean") {
      params.push(chunk)
      return
    }
    if (Array.isArray(chunk)) {
      for (const item of chunk) walk(item)
      return
    }
    if (typeof chunk === "object") {
      const value = Reflect.get(chunk, "value")
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        text += value.join("")
        return
      }
      const chunks = Reflect.get(chunk, "queryChunks")
      if (Array.isArray(chunks)) {
        for (const item of chunks) walk(item)
        return
      }
    }
    params.push(chunk)
  }

  walk(Reflect.get(Object(query), "queryChunks"))
  return { text, params }
}

describe("T003 词表 PG 读写与原子整表替换（[FR-002][FR-004][FR-007][FR-011][FR-023]）", () => {
  let pg: ProductionDb

  beforeAll(async () => {
    pg = await startProductionDb()
    await migrate(pg.db)
  }, { timeout: T })

  afterAll(async () => {
    await pg?.stop()
  })

  beforeEach(async () => {
    await pg.db.execute(sql`truncate auth.voice_glossary, auth.audit_event`)
    await pg.db.execute(sql`delete from auth.user where id in (${sql.join(GLOSSARY_USER_IDS.map((id) => sql`${id}`), sql`, `)})`)
    await seedGlossaryUser(pg.db, "gl-u1", "090001")
    await seedGlossaryUser(pg.db, "gl-u2", "090002")
  })

  const replace = (input: Parameters<typeof replaceVoiceGlossaryTerms>[1]) =>
    pg.db.transaction((tx) => replaceVoiceGlossaryTerms(tx, input))

  test("[FR-002][FR-023] voiceGlossary Drizzle 模型与迁移建出的列逐列一致（名字 + 可空性）", async () => {
    const migrated = rowsOf(
      await pg.db.execute(sql`
        select column_name, is_nullable from information_schema.columns
        where table_schema = 'auth' and table_name = 'voice_glossary'
        order by column_name
      `),
    ).map((row) => ({ column_name: String(row.column_name), is_nullable: String(row.is_nullable) }))

    const modeled = Object.values(getTableColumns(voiceGlossary))
      .map((column) => ({ column_name: column.name, is_nullable: column.notNull ? "NO" : "YES" }))
      .sort((a, b) => a.column_name.localeCompare(b.column_name))

    expect(migrated).toEqual(modeled)
  }, T)

  test("[FR-002][FR-011] 空表读取返回空数组；多条读取按 time_created ASC, term ASC 确定性排序", async () => {
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual([])
    expect(await listVoiceGlossary(pg.db, "p-order")).toEqual([])

    // 同一秒写入：靠 term 次级键排序（Alpha < Zulu）。
    await replace({ scope: "global", terms: ["Zulu", "Alpha"], userId: "gl-u1", now: NOW })
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual(["Alpha", "Zulu"])

    // 后一批新增 Beta（更晚的 time_created）：主序是时间，所以 Beta 排在 Zulu 之后。
    await replace({ scope: "global", terms: ["Zulu", "Alpha", "Beta"], userId: "gl-u2", now: NOW + 100 })
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual(["Alpha", "Zulu", "Beta"])

    await replace({ scope: "project", projectId: "p-order", terms: ["Zulu", "Alpha"], userId: "gl-u1", now: NOW })
    expect(await listVoiceGlossary(pg.db, "p-order")).toEqual(["Alpha", "Zulu"])

    await replace({
      scope: "project",
      projectId: "p-order",
      terms: ["Zulu", "Alpha", "Beta"],
      userId: "gl-u2",
      now: NOW + 100,
    })
    expect(await listVoiceGlossary(pg.db, "p-order")).toEqual(["Alpha", "Zulu", "Beta"])
  }, T)

  test("[FR-002][FR-007][FR-011] 整表替换：删除旧词、保留行只更新 time_updated、新行写新 UUID 与元数据", async () => {
    await replace({ scope: "global", terms: ["Alpha", "Beta"], userId: "gl-u1", now: NOW })
    const before = await glossaryDbRows(pg.db)
    const alphaBefore = before.find((row) => row.term === "Alpha")
    const betaBefore = before.find((row) => row.term === "Beta")
    expect(alphaBefore).toBeDefined()
    expect(betaBefore).toBeDefined()
    expect(alphaBefore!.id).toMatch(UUID_PATTERN)
    expect(betaBefore!.id).toMatch(UUID_PATTERN)
    expect(alphaBefore!.id).not.toBe(betaBefore!.id)
    expect(alphaBefore!.createdBy).toBe("gl-u1")
    expect(alphaBefore!.timeCreated).toBe(NOW)
    expect(alphaBefore!.timeUpdated).toBe(NOW)

    const result = await replace({ scope: "global", terms: ["Beta", "Gamma"], userId: "gl-u2", now: NOW + 3600 })
    expect(result).toEqual(["Beta", "Gamma"])

    const after = await glossaryDbRows(pg.db)
    expect(after.map((row) => row.term)).toEqual(["Beta", "Gamma"])

    const betaAfter = after.find((row) => row.term === "Beta")!
    expect(betaAfter.id).toBe(betaBefore!.id)
    expect(betaAfter.createdBy).toBe("gl-u1")
    expect(betaAfter.timeCreated).toBe(NOW)
    expect(betaAfter.timeUpdated).toBe(NOW + 3600)

    const gammaAfter = after.find((row) => row.term === "Gamma")!
    expect(gammaAfter.id).toMatch(UUID_PATTERN)
    expect(gammaAfter.id).not.toBe(betaAfter.id)
    expect(gammaAfter.createdBy).toBe("gl-u2")
    expect(gammaAfter.timeCreated).toBe(NOW + 3600)
    expect(gammaAfter.timeUpdated).toBe(NOW + 3600)

    // 全删也合法（整表替换为空）：读回空数组，库里不留残行。
    expect(await replace({ scope: "global", terms: [], userId: "gl-u1", now: NOW + 7200 })).toEqual([])
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual([])
    expect(await glossaryDbRows(pg.db)).toEqual([])
  }, T)

  test("[FR-002][FR-011] 项目词表按 projectId 隔离，且与全局词互不影响", async () => {
    await replace({ scope: "project", projectId: "p1", terms: ["Alpha"], userId: "gl-u1", now: NOW })
    await replace({ scope: "project", projectId: "p2", terms: ["Beta"], userId: "gl-u1", now: NOW })
    await replace({ scope: "global", terms: ["Alpha"], userId: "gl-u1", now: NOW })

    expect(await listVoiceGlossary(pg.db, "p1")).toEqual(["Alpha"])
    expect(await listVoiceGlossary(pg.db, "p2")).toEqual(["Beta"])
    expect(await listVoiceGlossary(pg.db, "p3")).toEqual([])
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual(["Alpha"])

    await replace({ scope: "project", projectId: "p1", terms: ["Beta"], userId: "gl-u2", now: NOW + 10 })
    expect(await listVoiceGlossary(pg.db, "p1")).toEqual(["Beta"])
    expect(await listVoiceGlossary(pg.db, "p2")).toEqual(["Beta"])
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual(["Alpha"])
  }, T)

  test("[FR-004][FR-011] 非法词条整次拒绝：抛输入错误、原词表与元数据不变、错误不含词条原文", async () => {
    await replace({ scope: "global", terms: ["Alpha", "Beta"], userId: "gl-u1", now: NOW })
    const secret = "绝密专名甲乙"

    const error = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "global",
          terms: ["Alpha", `${secret} 空格`],
          userId: "gl-u2",
          now: NOW + 50,
        }),
      ),
    )

    expect(error).toBeInstanceOf(VoiceGlossaryInputError)
    const inputError = error as VoiceGlossaryInputError
    expect(inputError.code).toBe("invalid_term")
    expect(inputError.index).toBe(1)
    expect(error.message).not.toContain("绝密")
    expect(JSON.stringify(inputError)).not.toContain("绝密")

    const rows = await glossaryDbRows(pg.db)
    expect(rows.map((row) => row.term)).toEqual(["Alpha", "Beta"])
    for (const row of rows) {
      expect(row.createdBy).toBe("gl-u1")
      expect(row.timeCreated).toBe(NOW)
      expect(row.timeUpdated).toBe(NOW)
    }
  }, T)

  test("[FR-001] 仅两个作用域（global/project）：闭集常量无 personal，写入传入 personal 被拒且不落库", async () => {
    expect([...VOICE_GLOSSARY_SCOPES]).toEqual(["global", "project"])
    const 个人 = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 故意传闭集外的 scope 验证运行时拒绝。
          scope: "personal" as unknown as "global",
          terms: ["个人词条"],
          userId: "gl-u1",
          now: NOW,
        }),
      ),
    )
    expect(个人).toBeInstanceOf(VoiceGlossaryInputError)
    expect((个人 as VoiceGlossaryInputError).code).toBe("bad_request")
    const 行 = rowsOf(await pg.db.execute(sql`select count(*)::int as n from auth.voice_glossary where term = '个人词条'`))
    expect(Number(行[0]?.n ?? 0)).toBe(0)
  })

  test("[FR-004][FR-011] 非法 scope/projectId 组合被拒绝且不写入", async () => {
    const globalWithProject = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "global",
          projectId: "p-bad",
          terms: ["Alpha"],
          userId: "gl-u1",
          now: NOW,
        }),
      ),
    )
    expect(globalWithProject).toBeInstanceOf(VoiceGlossaryInputError)
    expect((globalWithProject as VoiceGlossaryInputError).code).toBe("bad_request")

    const projectWithoutProject = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "project",
          terms: ["Alpha"],
          userId: "gl-u1",
          now: NOW,
        }),
      ),
    )
    expect(projectWithoutProject).toBeInstanceOf(VoiceGlossaryInputError)
    expect((projectWithoutProject as VoiceGlossaryInputError).code).toBe("bad_request")

    const blankProject = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "project",
          projectId: "   ",
          terms: ["Alpha"],
          userId: "gl-u1",
          now: NOW,
        }),
      ),
    )
    expect(blankProject).toBeInstanceOf(VoiceGlossaryInputError)

    expect(await glossaryDbRows(pg.db)).toEqual([])
  }, T)

  test("[FR-004] 作用域上限：global 1000 接受/1001 拒绝，project 1000 接受/1001 拒绝；超限不部分写入", async () => {
    const make = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`)

    const global1000 = make("全", 1000)
    await replace({ scope: "global", terms: global1000, userId: "gl-u1", now: NOW })
    expect(await listGlobalVoiceGlossary(pg.db)).toHaveLength(1000)

    const global1001 = make("全", 1001)
    const globalError = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "global",
          terms: global1001,
          userId: "gl-u2",
          now: NOW + 10,
        }),
      ),
    )
    expect(globalError).toBeInstanceOf(VoiceGlossaryInputError)
    expect((globalError as VoiceGlossaryInputError).code).toBe("too_many_terms")
    expect(globalError.message).not.toContain(global1001[1000]!)
    expect(await listGlobalVoiceGlossary(pg.db)).toHaveLength(1000)
    const afterGlobalReject = await glossaryDbRows(pg.db)
    expect(afterGlobalReject.every((row) => row.timeUpdated === NOW)).toBe(true)

    const project1000 = make("项", 1000)
    await replace({ scope: "project", projectId: "p-limit", terms: project1000, userId: "gl-u1", now: NOW + 20 })
    expect(await listVoiceGlossary(pg.db, "p-limit")).toHaveLength(1000)

    const project1001 = make("项", 1001)
    const projectError = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "project",
          projectId: "p-limit",
          terms: project1001,
          userId: "gl-u2",
          now: NOW + 30,
        }),
      ),
    )
    expect(projectError).toBeInstanceOf(VoiceGlossaryInputError)
    expect((projectError as VoiceGlossaryInputError).code).toBe("too_many_terms")
    expect(projectError.message).not.toContain(project1001[1000]!)
    expect(await listVoiceGlossary(pg.db, "p-limit")).toHaveLength(1000)
    const afterProjectReject = (await glossaryDbRows(pg.db)).filter((row) => row.projectId === "p-limit")
    expect(afterProjectReject.every((row) => row.timeUpdated === NOW + 20)).toBe(true)
  }, 120_000)

  test("[FR-004][FR-011][FR-023] DB 错误使整个替换回滚：删除/更新/插入无半截，错误不含词条原文", async () => {
    await replace({ scope: "global", terms: ["Alpha", "Beta"], userId: "gl-u1", now: NOW })
    const before = await glossaryDbRows(pg.db)

    // 不存在的 created_by 触发 FK 23503；若前序 delete/update 已执行，必须在事务回滚时一并撤销。
    const error = await failureOf(
      pg.db.transaction((tx) =>
        replaceVoiceGlossaryTerms(tx, {
          scope: "global",
          terms: ["Alpha", "Gamma"],
          userId: "gl-missing-user",
          now: NOW + 50,
        }),
      ),
    )

    expect(error).toBeInstanceOf(VoiceGlossaryWriteError)
    const writeError = error as VoiceGlossaryWriteError
    expect(writeError.sqlState).toBe("23503")
    expect(pgErrorCode(error)).toBe("23503")
    expect(error.message).not.toContain("Gamma")

    const after = await glossaryDbRows(pg.db)
    expect(after).toEqual(before)
    expect(after.map((row) => row.term)).toEqual(["Alpha", "Beta"])
  }, T)

  test("[FR-007][FR-023] created_by 外键 ON DELETE SET NULL：创建者账号删除后词条保留且 created_by 置空", async () => {
    await replace({ scope: "global", terms: ["Alpha"], userId: "gl-u1", now: NOW })
    const before = await glossaryDbRows(pg.db)
    expect(before).toHaveLength(1)
    expect(before[0]!.createdBy).toBe("gl-u1")

    await pg.db.execute(sql`delete from auth.user where id = 'gl-u1'`)

    const after = await glossaryDbRows(pg.db)
    expect(after).toHaveLength(1)
    expect(after[0]!.id).toBe(before[0]!.id)
    expect(after[0]!.term).toBe("Alpha")
    expect(after[0]!.createdBy).toBeNull()
    expect(after[0]!.timeCreated).toBe(NOW)
    expect(after[0]!.timeUpdated).toBe(NOW)
    expect(await listGlobalVoiceGlossary(pg.db)).toEqual(["Alpha"])
  }, T)

  test("[FR-007][FR-023] 仅写行内元数据：不写 auth.audit_event，且替换/非法/DB 错误均不回显或打印词条原文", async () => {
    const secretA = "SecretAlpha"
    const secretB = "SecretBeta"
    const consoleCalls: unknown[][] = []
    const methods = ["log", "info", "warn", "error", "debug"] as const
    const originals = methods.map((method) => [method, console[method]] as const)

    for (const method of methods) {
      ;(console as unknown as Record<string, (...args: unknown[]) => void>)[method] = (...args: unknown[]) => {
        consoleCalls.push(args)
      }
    }

    try {
      await replace({ scope: "global", terms: [secretA, secretB], userId: "gl-u1", now: NOW })

      const invalidError = await failureOf(
        pg.db.transaction((tx) =>
          replaceVoiceGlossaryTerms(tx, {
            scope: "global",
            terms: [`${secretA} 空格`],
            userId: "gl-u1",
            now: NOW + 10,
          }),
        ),
      )
      const dbError = await failureOf(
        pg.db.transaction((tx) =>
          replaceVoiceGlossaryTerms(tx, {
            scope: "global",
            // 保留 SecretBeta 之外新增一条，才会触发悬空 created_by 的 FK 错误。
            terms: [secretB, "NewTerm"],
            userId: "gl-missing-user",
            now: NOW + 20,
          }),
        ),
      )

      expect(invalidError).toBeInstanceOf(VoiceGlossaryInputError)
      expect(dbError).toBeInstanceOf(VoiceGlossaryWriteError)

      const exposed = JSON.stringify({
        invalid: invalidError.message,
        db: dbError.message,
        console: consoleCalls,
      })
      expect(exposed).not.toContain("Secret")
      expect(exposed).not.toContain("NewTerm")
      expect(exposed).not.toContain("绝密")
    } finally {
      for (const [method, original] of originals) {
        ;(console as unknown as Record<string, unknown>)[method] = original
      }
    }

    expect(await listGlobalVoiceGlossary(pg.db)).toEqual([secretA, secretB])
    const auditCount = rowsOf(await pg.db.execute(sql`select count(*)::int as n from auth.audit_event`))[0]?.n
    expect(Number(auditCount)).toBe(0)
  }, T)

  test("[FR-011] 事务内先取 pg_advisory_xact_lock（全局/项目锁键不同）再做差异读写", async () => {
    const seen: { text: string; params: unknown[] }[] = []

    await pg.db.transaction(async (tx) => {
      const wrapped = {
        execute: (query: SQL) => {
          seen.push(inspectSql(query))
          return tx.execute(query)
        },
      }
      await replaceVoiceGlossaryTerms(wrapped, {
        scope: "global",
        terms: ["Alpha"],
        userId: "gl-u1",
        now: NOW,
      })
    })

    expect(seen[0]?.text).toContain("pg_advisory_xact_lock(hashtextextended(")
    expect(seen[0]?.params).toContain("voice_glossary:global")
    expect(seen.filter((query) => query.text.includes("pg_advisory_xact_lock"))).toHaveLength(1)
    const globalLockIndex = seen.findIndex((query) => query.text.includes("pg_advisory_xact_lock"))
    const globalNextIndex = seen.findIndex(
      (query, index) => index > globalLockIndex && /\b(select|update|delete|insert)\b/i.test(query.text),
    )
    expect(globalLockIndex).toBe(0)
    expect(globalNextIndex).toBeGreaterThan(globalLockIndex)

    seen.length = 0
    await pg.db.transaction(async (tx) => {
      const wrapped = {
        execute: (query: SQL) => {
          seen.push(inspectSql(query))
          return tx.execute(query)
        },
      }
      await replaceVoiceGlossaryTerms(wrapped, {
        scope: "project",
        projectId: "p-lock",
        terms: ["Beta"],
        userId: "gl-u1",
        now: NOW,
      })
    })

    expect(seen[0]?.text).toContain("pg_advisory_xact_lock(hashtextextended(")
    expect(seen[0]?.params).toContain("voice_glossary:project:p-lock")
    expect(seen.filter((query) => query.text.includes("pg_advisory_xact_lock"))).toHaveLength(1)
  }, T)
})
