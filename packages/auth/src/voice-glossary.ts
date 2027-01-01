/**
 * 032-voice-glossary · 语音专有名词表的词条规则与限额（**唯一权威**，T002）＋ PG 模型/读写（T003）。
 *
 * 规则与 `data-model.md` §3 一一对应：
 * ① 入参必须是字符串数组（数组项非字符串 → `bad_request`）；
 * ② 每项 trim，trim 后空串剔除；
 * ③ 长度按 `Array.from` 计 Unicode 码点（与 PG `char_length` 一致），有效 2–30；
 * ④ 不允许任何空白（含全角空格/制表/换行/CR）、中英文逗号、顿号；
 * ⑤ 同层精确去重，保留首次出现顺序；
 * ⑥ 去重后超过作用域上限 → `too_many_terms`（整次拒绝，不截断）；
 * ⑦ 错误对象**绝不携带词条原文**，只可含安全 `index`（原始入参下标）。
 *
 * 错误码对应 HTTP 状态由路由层映射（400 `bad_request`/`invalid_term`、409 `too_many_terms`）。
 */

import { sql, type SQL } from "drizzle-orm"
import { integer, text } from "drizzle-orm/pg-core"
import { rowsOf } from "./migrate"
import { pgErrorCode } from "./pg-errors"
import { authSchema } from "./user"

/** 词表限额（唯一权威；迁移不写死条数上限，由服务层校验）。 */
export const VOICE_GLOSSARY_LIMITS = {
  /** 全局默认表最多条数。 */
  global: 1000,
  /** 项目/案件词表最多条数。 */
  project: 1000,
  /** 项目 + 全局合并后的生效上限。 */
  effective: 2000,
  /** 词条有效最小字符数（Unicode 码点）。 */
  termMin: 2,
  /** 词条有效最大字符数（Unicode 码点）。 */
  termMax: 30,
} as const

/** 未命中清理默认窗口（天）：创建超 90 天从未命中或最近命中早于 90 天的词条列为未命中。 */
export const VOICE_GLOSSARY_UNUSED_DAYS = 90

export type VoiceGlossaryNormalizeErrorCode = "bad_request" | "invalid_term" | "too_many_terms"

export type VoiceGlossaryNormalizeResult =
  | { readonly ok: true; readonly terms: string[] }
  | {
      readonly ok: false
      readonly code: VoiceGlossaryNormalizeErrorCode
      /** 仅用于排查的原始入参下标；不携带词条文本。 */
      readonly index?: number
    }

/**
 * 禁用字符：`\s` 覆盖半角/全角空格、制表、换行、CR 等所有 Unicode 空白；
 * 另加中英文逗号与顿号（批量粘贴的分隔符，落库词条内不允许出现）
 * 与 Unicode 控制字符（`\p{Cc}`：NUL 等落 PG 会被拒成 500，必须在 400 拦住）。
 */
const FORBIDDEN_TERM_CHARS = /[\s,，、\p{Cc}]/u

/**
 * 规范化并校验一批原始词条。
 *
 * `limit` 为调用方作用域上限（`VOICE_GLOSSARY_LIMITS.global` / `.project`）；
 * 省略时按生效上限 `effective`（1000）。
 *
 * 设计取舍：
 * - 参数类型写成 `unknown` 而不是 `readonly string[]`：接口层拿到的是 JSON 值，
 *   「字符串数组校验」本身是本函数的职责之一；调用方传 `readonly string[]` 完全兼容。
 * - 先整数组做类型校验，再逐项校验/去重，最后判断上限：非法词条永远不会因超限被吞掉，
 *   且上限按**去重后**条数计（201 项含 1 个重复仍合法）。
 * - 错误对象只含 `ok`/`code`/`index`，从构造上不把词条文本带出去（FR-007）。
 */
export function normalizeVoiceGlossaryTerms(
  raw: unknown,
  limit: number = VOICE_GLOSSARY_LIMITS.effective,
): VoiceGlossaryNormalizeResult {
  if (!Array.isArray(raw)) return { ok: false, code: "bad_request" }
  for (let index = 0; index < raw.length; index++) {
    if (typeof raw[index] !== "string") return { ok: false, code: "bad_request", index }
  }

  const seen = new Set<string>()
  const terms: string[] = []
  for (let index = 0; index < raw.length; index++) {
    const term = (raw[index] as string).trim()
    if (term === "") continue

    const length = Array.from(term).length
    if (
      length < VOICE_GLOSSARY_LIMITS.termMin ||
      length > VOICE_GLOSSARY_LIMITS.termMax ||
      FORBIDDEN_TERM_CHARS.test(term) ||
      !term.isWellFormed()
    ) {
      return { ok: false, code: "invalid_term", index }
    }

    if (seen.has(term)) continue
    seen.add(term)
    terms.push(term)
  }

  if (terms.length > limit) return { ok: false, code: "too_many_terms" }
  return { ok: true, terms }
}

/** 可按稳定顺序排序的词条行形状（`timeCreated` 对应表列 `time_created`，Unix 秒）。 */
export interface VoiceGlossarySortable {
  readonly term: string
  readonly timeCreated: number
}

/**
 * 稳定排序辅助：`time_created ASC, term ASC`。
 *
 * 同秒写入的新行必须靠 `term` 作确定性次级键，否则顺序随 PG 返回漂；
 * `term` 用码元序（`<`/`>`）而不是 `localeCompare`，不依赖运行环境的 locale/ICU。
 * 返回新数组，不修改入参；完全同键的项保持原相对顺序（JS 稳定排序）。
 */
export function sortVoiceGlossaryEntries<T extends VoiceGlossarySortable>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    if (a.timeCreated !== b.timeCreated) return a.timeCreated - b.timeCreated
    if (a.term === b.term) return 0
    return a.term < b.term ? -1 : 1
  })
}

/* ─────────────────────────── T003 · PG 模型/读写/原子整表替换 ─────────────────────────── */

/**
 * 语音专有名词表行模型（`auth.voice_glossary`，0054）。
 *
 * ⚠️ 表的真相来源是 `migrations/0054_voice_glossary.sql`；主键、scope 闭集、长度 CHECK、
 * 部分唯一索引、`created_by` 外键（ON DELETE SET NULL）与 scope/project 一致性约束都在迁移里，
 * 模型侧不复述（同 `project-member.ts` 的取向）。
 */
export const voiceGlossary = authSchema.table("voice_glossary", {
  id: text("id").primaryKey(),
  /** `global` / `project`；闭集由迁移 CHECK 钉住。 */
  scope: text("scope").notNull(),
  /** `scope='global'` 时为 NULL；`scope='project'` 时为项目 id（跨库无外键）。 */
  projectId: text("project_id"),
  term: text("term").notNull(),
  /** 创建者 `auth.user.id`；用户注销时由外键置 NULL（共享词条不消失）。 */
  createdBy: text("created_by"),
  /** Unix **秒**（`src/time.ts` 的 `nowSeconds()`，不是毫秒）。 */
  timeCreated: integer("time_created").notNull(),
  /** Unix **秒**；整表替换/清理/恢复时更新。 */
  timeUpdated: integer("time_updated").notNull(),
  /** 命中次数：请求正文中逐字出现该词条时累加。 */
  matchCount: integer("match_count").notNull().default(0),
  /** 最近命中时间（Unix **秒**）；从未命中为 NULL。 */
  lastMatchedAt: integer("last_matched_at"),
  /** 软删除时间（Unix **秒**）；NULL = 活跃。 */
  timeDeleted: integer("time_deleted"),
})

export type VoiceGlossaryRow = typeof voiceGlossary.$inferSelect

export const VOICE_GLOSSARY_SCOPES = ["global", "project"] as const
export type VoiceGlossaryScope = (typeof VOICE_GLOSSARY_SCOPES)[number]

/** 能跑 SQL 的最小句柄：PGlite 与生产 bun-sql 的 drizzle 实例/事务句柄都满足。 */
export interface VoiceGlossaryTarget {
  execute(query: SQL): PromiseLike<unknown>
}

/**
 * 替换参数校验失败（scope/projectId 组合非法、词条非法或超限）。
 *
 * 与 T002 的纯函数错误同构：只带 `code` 与可选安全 `index`，**绝不携带词条原文**（FR-007）。
 */
export class VoiceGlossaryInputError extends Error {
  readonly code: VoiceGlossaryNormalizeErrorCode
  readonly index?: number

  constructor(code: VoiceGlossaryNormalizeErrorCode, index?: number) {
    super(`语音词表输入非法：${code}`)
    this.name = "VoiceGlossaryInputError"
    this.code = code
    if (index !== undefined) this.index = index
  }
}

/**
 * 写库失败（非输入校验错误）。**刻意不携带原始 drizzle 错误**：它的 message 内联了 SQL 参数
 * （含词条原文），原样抛出会把词条带进日志/响应（`pg-errors.ts` 的 `AccountWriteError` 同因）。
 * 只保留 SQLSTATE，并以纯数据 `cause: { code }` 让 `pgErrorCode()` 可继续识别。
 */
export class VoiceGlossaryWriteError extends Error {
  readonly sqlState: string | undefined

  constructor(sqlState: string | undefined) {
    super(
      sqlState ? `语音词表写入失败（SQLSTATE ${sqlState}）` : "语音词表写入失败",
      sqlState ? { cause: { code: sqlState } } : undefined,
    )
    this.name = "VoiceGlossaryWriteError"
    this.sqlState = sqlState
  }
}

/**
 * 读全局默认词表（`scope='global'`），只返回 `term` 字符串数组。
 * 排序 `time_created ASC, term ASC`：同秒写入的新行用 term 作确定性次级键（data-model §4.1）。
 */
export async function listGlobalVoiceGlossary(db: VoiceGlossaryTarget): Promise<string[]> {
  const result = await db.execute(sql`
    select term
    from auth.voice_glossary
    where scope = 'global' and time_deleted is null
    order by time_created asc, term asc
  `)
  return rowsOf(result).map((row) => String(row.term))
}

/**
 * 读一个项目的词表（`scope='project' AND project_id = projectId`），只返回 `term` 字符串数组。
 * 项目间完全隔离；未匹配任何行返回空数组。
 */
export async function listVoiceGlossary(db: VoiceGlossaryTarget, projectId: string): Promise<string[]> {
  const result = await db.execute(sql`
    select term
    from auth.voice_glossary
    where scope = 'project' and project_id = ${projectId} and time_deleted is null
    order by time_created asc, term asc
  `)
  return rowsOf(result).map((row) => String(row.term))
}

/**
 * 删除一个项目的全部词表行（项目删除出口用）。幂等：没有行可删不抛错。
 *
 * `auth.voice_glossary` 没有外键指向项目（项目本体在每用户 SQLite / 共享 PG 名册），
 * 所以删除项目时必须显式清掉，否则留下永久孤儿；只动 `scope='project'` 且匹配 projectId 的行，
 * 全局默认表与其他项目不受影响。
 */
export async function removeVoiceGlossaryForProject(db: VoiceGlossaryTarget, projectId: string): Promise<void> {
  await db.execute(sql`
    delete from auth.voice_glossary
    where scope = 'project' and project_id = ${projectId}
  `)
}

export interface ReplaceVoiceGlossaryTermsInput {
  readonly scope: VoiceGlossaryScope
  /** `scope='global'` 时必须省略或为 `null`；`scope='project'` 时必须是非空字符串。 */
  readonly projectId?: string | null
  /** 原始/已规范化词条；函数内按作用域上限（global 1000 / project 1000）再校验一次。 */
  readonly terms: readonly string[]
  /** 新行的 `created_by`；保留行的 `created_by` 不改。 */
  readonly userId: string
  /** Unix **秒**（`nowSeconds()`）；调用方注入，同一批写入共用一个时刻。 */
  readonly now: number
}

/** 校验 scope/projectId 组合；非法时抛不含任何数据的输入错误。 */
function resolveScope(input: VoiceGlossaryScopeAddress): {
  scope: VoiceGlossaryScope
  projectId: string | null
} {
  if (input.scope !== "global" && input.scope !== "project") {
    throw new VoiceGlossaryInputError("bad_request")
  }
  if (input.scope === "global") {
    if (input.projectId !== undefined && input.projectId !== null) {
      throw new VoiceGlossaryInputError("bad_request")
    }
    return { scope: "global", projectId: null }
  }
  if (typeof input.projectId !== "string" || input.projectId.trim() === "") {
    throw new VoiceGlossaryInputError("bad_request")
  }
  return { scope: "project", projectId: input.projectId }
}

/** 写库语句统一包一层：只把 SQLSTATE 带出去，避免 drizzle 错误 message 里的词条参数泄漏。 */
async function executeWrite(tx: VoiceGlossaryTarget, query: SQL): Promise<unknown> {
  try {
    return await tx.execute(query)
  } catch (error) {
    throw new VoiceGlossaryWriteError(pgErrorCode(error))
  }
}


/* ─────────────────────────── 0055 · 命中统计 / 90 天未命中 / 软删除恢复 ─────────────────────────── */

export interface VoiceGlossaryScopeAddress {
  readonly scope: VoiceGlossaryScope
  /** `scope='global'` 时必须省略或为 `null`；`scope='project'` 时必须是非空字符串。 */
  readonly projectId?: string | null
}

function 作用域过滤(scope: VoiceGlossaryScope, projectId: string | null): SQL {
  return scope === "global"
    ? sql`scope = 'global'`
    : sql`scope = 'project' and project_id = ${projectId}`
}

function 作用域锁键(scope: VoiceGlossaryScope, projectId: string | null): string {
  return scope === "global" ? "voice_glossary:global" : `voice_glossary:project:${projectId}`
}

function 去重词条(terms: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const term of terms) {
    if (typeof term !== "string") continue
    if (seen.has(term)) continue
    seen.add(term)
    result.push(term)
  }
  return result
}

function 校验清理词条(terms: readonly string[], scope: VoiceGlossaryScope): string[] {
  const limit = scope === "global" ? VOICE_GLOSSARY_LIMITS.global : VOICE_GLOSSARY_LIMITS.project
  const normalized = normalizeVoiceGlossaryTerms(terms, limit)
  if (!normalized.ok) throw new VoiceGlossaryInputError(normalized.code, normalized.index)
  return normalized.terms
}

export interface RecordVoiceGlossaryMatchesInput extends VoiceGlossaryScopeAddress {
  /** 本次请求中已确认命中的词条（调用方负责判断正文是否包含）。 */
  readonly terms: readonly string[]
  /** Unix **秒**。 */
  readonly now: number
}

/**
 * 记录命中：把同作用域/同项目内活跃且命中的词条 `match_count + 1`、`last_matched_at = now`。
 * 返回实际更新的词条（不含未命中、已删除或其他项目行）。空列表是 no-op。
 */
export async function recordVoiceGlossaryMatches(
  db: VoiceGlossaryTarget,
  input: RecordVoiceGlossaryMatchesInput,
): Promise<string[]> {
  const { scope, projectId } = resolveScope(input)
  const terms = 去重词条(input.terms)
  if (terms.length === 0) return []
  const result = await executeWrite(
    db,
    sql`
      update auth.voice_glossary
      set match_count = match_count + 1,
          last_matched_at = ${input.now}
      where ${作用域过滤(scope, projectId)}
        and time_deleted is null
        and term in (${sql.join(terms.map((term) => sql`${term}`), sql`, `)})
      returning term
    `,
  )
  return rowsOf(result).map((row) => String(row.term))
}

export interface VoiceGlossaryUsageEntry {
  readonly term: string
  readonly matchCount: number
  readonly lastMatchedAt: number | null
  readonly timeCreated: number
}

export interface ListUnusedVoiceGlossaryInput extends VoiceGlossaryScopeAddress {
  /** 未命中窗口（天）；缺省 `VOICE_GLOSSARY_UNUSED_DAYS`（90）。 */
  readonly days?: number
  /** 当前 Unix **秒**。 */
  readonly now: number
}

/**
 * 查询未命中词条：`last_matched_at` 早于窗口，或从未命中且 `time_created` 早于窗口；排除软删除行。
 * 排序：最久未活动（命中时间，否则创建时间）升序，再按 term 码元序。
 */
export async function listUnusedVoiceGlossary(
  db: VoiceGlossaryTarget,
  input: ListUnusedVoiceGlossaryInput,
): Promise<VoiceGlossaryUsageEntry[]> {
  const { scope, projectId } = resolveScope(input)
  const days = input.days ?? VOICE_GLOSSARY_UNUSED_DAYS
  if (!Number.isInteger(days) || days < 1) throw new VoiceGlossaryInputError("bad_request")
  const cutoff = input.now - days * 86_400
  const result = await db.execute(sql`
    select term, match_count, last_matched_at, time_created
    from auth.voice_glossary
    where ${作用域过滤(scope, projectId)}
      and time_deleted is null
      and (
        (last_matched_at is not null and last_matched_at <= ${cutoff})
        or (last_matched_at is null and time_created <= ${cutoff})
      )
    order by coalesce(last_matched_at, time_created) asc, term asc
  `)
  return rowsOf(result).map((row) => ({
    term: String(row.term),
    matchCount: Number(row.match_count),
    lastMatchedAt: row.last_matched_at === null ? null : Number(row.last_matched_at),
    timeCreated: Number(row.time_created),
  }))
}

export interface MutateVoiceGlossaryTermsInput extends VoiceGlossaryScopeAddress {
  readonly terms: readonly string[]
  /** Unix **秒**。 */
  readonly now: number
}

/**
 * 软删除一批词条（**必须在调用方事务句柄 `tx` 内执行**）：只标记活跃且命中的行，
 * 不物理删除；返回实际标记的词条。同作用域/项目使用与整表替换相同的 advisory 锁串行化。
 */
export async function softDeleteVoiceGlossaryTerms(
  tx: VoiceGlossaryTarget,
  input: MutateVoiceGlossaryTermsInput,
): Promise<string[]> {
  const { scope, projectId } = resolveScope(input)
  const terms = 校验清理词条(input.terms, scope)
  if (terms.length === 0) return []
  await executeWrite(tx, sql`select pg_advisory_xact_lock(hashtextextended(${作用域锁键(scope, projectId)}, 0))`)
  const result = await executeWrite(
    tx,
    sql`
      update auth.voice_glossary
      set time_deleted = ${input.now},
          time_updated = ${input.now}
      where ${作用域过滤(scope, projectId)}
        and time_deleted is null
        and term in (${sql.join(terms.map((term) => sql`${term}`), sql`, `)})
      returning term
    `,
  )
  return rowsOf(result).map((row) => String(row.term))
}

/**
 * 恢复软删除词条（**必须在调用方事务句柄 `tx` 内执行**）：把未删除的对应行恢复为活跃；
 * 若同词已有活跃行则跳过（避免撞部分唯一索引）；返回实际恢复的词条。
 */
export async function restoreVoiceGlossaryTerms(
  tx: VoiceGlossaryTarget,
  input: MutateVoiceGlossaryTermsInput,
): Promise<string[]> {
  const { scope, projectId } = resolveScope(input)
  const terms = 校验清理词条(input.terms, scope)
  if (terms.length === 0) return []
  await executeWrite(tx, sql`select pg_advisory_xact_lock(hashtextextended(${作用域锁键(scope, projectId)}, 0))`)
  const termList = sql.join(terms.map((term) => sql`${term}`), sql`, `)
  const activeRows = rowsOf(
    await executeWrite(
      tx,
      sql`
        select term
        from auth.voice_glossary
        where ${作用域过滤(scope, projectId)}
          and time_deleted is null
          and term in (${termList})
      `,
    ),
  )
  const active = new Set(activeRows.map((row) => String(row.term)))
  const candidates = terms.filter((term) => !active.has(term))
  if (candidates.length === 0) return []
  const candidateList = sql.join(candidates.map((term) => sql`${term}`), sql`, `)
  const deletedRows = rowsOf(
    await executeWrite(
      tx,
      sql`
        select id, term
        from auth.voice_glossary
        where ${作用域过滤(scope, projectId)}
          and time_deleted is not null
          and term in (${candidateList})
        order by time_deleted desc, id asc
      `,
    ),
  )
  const pick = new Map<string, string>()
  for (const row of deletedRows) {
    const term = String(row.term)
    if (!pick.has(term)) pick.set(term, String(row.id))
  }
  const ids = [...pick.values()]
  if (ids.length === 0) return []
  const result = await executeWrite(
    tx,
    sql`
      update auth.voice_glossary
      set time_deleted = null,
          time_updated = ${input.now}
      where id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
      returning term
    `,
  )
  return rowsOf(result).map((row) => String(row.term))
}

/**
 * 整表替换一个作用域的词表（**必须在调用方事务句柄 `tx` 内执行**）。
 *
 * 语义（data-model §4.2，FR-011）：
 * ① 先用 `normalizeVoiceGlossaryTerms` 按作用域上限（显式 global 1000 / project 1000）校验规范化；
 *    非法/超限在取锁与任何写入**之前**抛 `VoiceGlossaryInputError`，原词表不动；
 * ② `pg_advisory_xact_lock(hashtextextended(lockKey, 0))`（64 位哈希，降低 32 位 hashtext 碰撞）
 *    串行化同一作用域并发保存：`lockKey = 'voice_glossary:global'` 或
 *    `'voice_glossary:project:' + projectId`；
 * ③ 差异更新：删除不在新列表的行；保留行只更新 `time_updated`（`created_by/time_created/id` 不动）；
 *    新词插入 `id=crypto.randomUUID()`、`created_by=userId`、`time_created=time_updated=now`；
 * ④ 任何 SQL/约束错误抛 `VoiceGlossaryWriteError`，由调用方事务回滚（无半截写入）。
 *
 * 返回本次落库后的规范化词条数组（提交顺序）；读取顺序仍以 `list*` 的 `time_created, term` 为准。
 */
export async function replaceVoiceGlossaryTerms(
  tx: VoiceGlossaryTarget,
  input: ReplaceVoiceGlossaryTermsInput,
): Promise<string[]> {
  const { scope, projectId } = resolveScope(input)
  const limit = scope === "global" ? VOICE_GLOSSARY_LIMITS.global : VOICE_GLOSSARY_LIMITS.project
  const normalized = normalizeVoiceGlossaryTerms(input.terms, limit)
  if (!normalized.ok) throw new VoiceGlossaryInputError(normalized.code, normalized.index)
  const terms = normalized.terms

  const lockKey = scope === "global" ? "voice_glossary:global" : `voice_glossary:project:${projectId}`
  await executeWrite(tx, sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)

  const existingRows = rowsOf(
    await executeWrite(
      tx,
      scope === "global"
        ? sql`
            select id, term
            from auth.voice_glossary
            where scope = 'global' and time_deleted is null
          `
        : sql`
            select id, term
            from auth.voice_glossary
            where scope = 'project' and project_id = ${projectId} and time_deleted is null
          `,
    ),
  )
  const existingByTerm = new Map(existingRows.map((row) => [String(row.term), String(row.id)]))
  const nextTermSet = new Set(terms)

  const idsToDelete = [...existingByTerm.entries()]
    .filter(([term]) => !nextTermSet.has(term))
    .map(([, id]) => id)
  const idsToKeep = terms
    .map((term) => existingByTerm.get(term))
    .filter((id): id is string => id !== undefined)
  const termsToInsert = terms.filter((term) => !existingByTerm.has(term))

  if (idsToDelete.length > 0) {
    await executeWrite(
      tx,
      sql`
        delete from auth.voice_glossary
        where id in (${sql.join(idsToDelete.map((id) => sql`${id}`), sql`, `)})
      `,
    )
  }

  if (idsToKeep.length > 0) {
    await executeWrite(
      tx,
      sql`
        update auth.voice_glossary
        set time_updated = ${input.now}
        where id in (${sql.join(idsToKeep.map((id) => sql`${id}`), sql`, `)})
      `,
    )
  }

  if (termsToInsert.length > 0) {
    const values = termsToInsert.map(
      (term) =>
        sql`(${crypto.randomUUID()}, ${scope}, ${projectId}, ${term}, ${input.userId}, ${input.now}, ${input.now})`,
    )
    await executeWrite(
      tx,
      sql`
        insert into auth.voice_glossary
          (id, scope, project_id, term, created_by, time_created, time_updated)
        values ${sql.join(values, sql`, `)}
      `,
    )
  }

  return [...terms]
}
