export * as OpenhiveCaseMaterials from "./case-materials"

import { sql } from "drizzle-orm"
import { Hash } from "@opencode-ai/core/util/hash"
import { rowsOf } from "@opencode-ai/auth/migrate"
import ignore from "ignore"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { 解析方式 } from "./case-parseable"
import { inTransaction, type MaterialKind, type Queryable } from "./case-store"
import type { ParseStatus } from "./case-status"
import { 隐藏根 } from "./project-tree-scan"

/**
 * 左栏一份材料的视图行（设计 §5.2 / §8.1）。
 *
 * ## 为什么 `queueAhead` 不带项目过滤
 *
 * 设计 §6.5 是**单 worker 全局顺序消费**（`claimNextJob` 的 `order by queued_at, id` 没有
 * `project_id`）⇒ 「前面还有几个」必须按**全局**队列算。按项目过滤会把别人项目的作业当不存在，
 * 界面上说「前面还有 0 个」，实际要等 20 个——那就是在骗用户（`#010-05` 同族：顺序要按消费者
 * 真正用的那一份）。
 *
 * ## `parseable` 只按扩展名
 *
 * 它回答的是「系统解不解析这个后缀」（表格 ∪ 文本，计划 4 起含文本类），与 `kind` 是两件事。
 * 产物的硬边界由 `applyParseAction` 的守卫与 `kind = 产物` 的库约束拦，**不靠这个布尔**。
 *
 * ## 两种材料的计数口径不同（R10）
 *
 * 表格材料的「事实数」是 `case_fact_row` 行数（明细行）；文本材料没有明细行，取
 * `case_citation` 的去重事实数。两者相加（同一材料不会同时有两种）。号码数同理：
 * 表格取 caller/callee/counterparty，文本取被引用的 `type = '号码'` 实体。
 * 行级引用（fact_type = 'row'）不算在这里——表格材料的明细行已由 facts 计数。
 */
export interface 材料视图行 {
  id: string
  path: string
  kind: MaterialKind
  status: ParseStatus
  detail: unknown
  queueAhead: number
  factCount: number
  numberCount: number
  parseable: boolean
  /** 最近作业实际采用的适配器（规则型 / 四层链为空）。缺值一律 `null`，不发 undefined。 */
  adapterId: string | null
  adapterVersion: string | null
  /** 最近作业的结构化原因码（六值闭集之一或 null），「未识别」按它的前缀筛。 */
  reasonCode: string | null
  progress: unknown
  probe: unknown
}

export interface 材料视图选项 {
  /** `true` ⇒ 只返回最近作业 `reason_code` 以 `未识别:` 开头的材料（FR-038）。 */
  未识别?: boolean
}

/** jsonb 经驱动回来可能是字符串（同 `detail` 的处理），缺值统一落 `null`。 */
const 结构 = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : (value ?? null))

/** text 列缺值落 `null`；非字符串值与缺值同义（不发 `[object Object]`）。 */
const 文本 = (value: unknown) => (typeof value === "string" ? value : null)

export interface 重关联移动材料输入 {
  readonly projectId: string
  /** 项目根目录（属主沙箱下的 `{owner}/{projectId}`）。 */
  readonly 项目目录: string
  /** 排队作业 `source_path` 的目录前缀（沙箱根相对 `{owner}/{projectId}`）；不给则不动作业表。 */
  readonly 作业目录?: string
}

export interface 重关联移动材料结果 {
  readonly 已重关联: number
  readonly 未匹配: number
}

/** 项目内文件清单（`/` 分隔、相对项目根），跳过隐藏根与 `.gitignore`/`.ignore` 忽略项。 */
async function 收集项目文件(项目目录: string): Promise<string[]> {
  const 规则 = ignore()
  for (const 名 of [".gitignore", ".ignore"]) {
    try {
      规则.add(await readFile(path.join(项目目录, 名), "utf8"))
    } catch {
      // 没有 ignore 文件是常态
    }
  }
  const 出: string[] = []
  async function 走(段: readonly string[]) {
    let entries
    try {
      entries = await readdir(path.join(项目目录, ...段), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      // 只认普通文件与目录：符号链接不读（与 file.ts 的 realInside 边界同向）
      if (!entry.isFile() && !entry.isDirectory()) continue
      const 相对 = [...段, entry.name].join("/")
      if (隐藏根(相对)) continue
      if (规则.ignores(entry.isDirectory() ? `${相对}/` : 相对)) continue
      if (entry.isDirectory()) await 走([...段, entry.name])
      else 出.push(相对)
    }
  }
  await 走([])
  return 出
}

/** 两条路径末段之外共享的目录段数（越大越像同一位置搬过去）。 */
function 共享目录段数(a: string, b: string): number {
  const as = a.split("/").slice(0, -1)
  const bs = b.split("/").slice(0, -1)
  let n = 0
  while (n < as.length && n < bs.length && as[n] === bs[n]) n += 1
  return n
}

function 更像原位置(旧: string, 候选: string, 当前最优: string): boolean {
  const a = 共享目录段数(旧, 候选)
  const b = 共享目录段数(旧, 当前最优)
  if (a !== b) return a > b
  return 候选 < 当前最优
}

/**
 * 平台外移动（AI / 脚本 / 资源管理器）后，按**内容指纹**把失联的材料行重关联回当前路径。
 *
 * 文件经由 OpenHive 的改名/移动出口时 `file.ts` 已调 `迁移材料路径`；但平台外移动不经过那条链，
 * `case_material.path` 还停在旧位置 ⇒ 文件树在新位置找不到材料行（图标消失）、目录汇总把
 * 已解析文件算成未入队。身份本来就是 `(project_id, fingerprint)`，这里按内容找回：
 *
 * - 只处理「旧路径已不在盘上」的行；路径还在盘上的行一个都不碰（无孤儿时不读任何文件内容）。
 * - 候选只取**未被任何材料行占位**、且**文件名相同（忽略大小写）**的盘上文件，再逐个比 sha256；
 *   同名不同内容绝不重关联（变异用例守着）。
 * - 同内容多个候选（例如 `材料/` 里还有一份副本）选与原路径共享目录前缀最长的那个，
 *   与原位置同前缀的副本优先于别处的同名拷贝。
 * - 只改 `path` / 排队作业 `source_path`，**不动状态、事实、引用、人工标记**。
 */
export async function 重关联移动材料(
  db: Queryable,
  input: 重关联移动材料输入,
): Promise<重关联移动材料结果> {
  const rows = rowsOf(
    await db.execute(sql`
      select id, path, file_name, fingerprint
        from auth.case_material
       where project_id = ${input.projectId}
    `),
  )
  if (rows.length === 0) return { 已重关联: 0, 未匹配: 0 }

  const 磁盘文件 = await 收集项目文件(input.项目目录)
  const 磁盘集 = new Set(磁盘文件)
  const 占位 = new Set(rows.map((row) => String(row.path)))
  const 候选按名 = new Map<string, string[]>()
  for (const 文件 of 磁盘文件) {
    if (占位.has(文件)) continue
    const 末段 = 文件.slice(文件.lastIndexOf("/") + 1).toLowerCase()
    const 列表 = 候选按名.get(末段)
    if (列表 === undefined) 候选按名.set(末段, [文件])
    else 列表.push(文件)
  }

  const 摘要缓存 = new Map<string, string | undefined>()
  const 待迁: Array<{ id: string; 旧路径: string; 新路径: string }> = []
  let 未匹配 = 0

  for (const row of rows) {
    const 旧路径 = String(row.path)
    if (磁盘集.has(旧路径)) continue
    const 指纹 = String(row.fingerprint).toLowerCase()
    const 候选们 = 候选按名.get(String(row.file_name).toLowerCase()) ?? []
    const 命中: string[] = []
    for (const 候选 of 候选们) {
      let 摘要 = 摘要缓存.get(候选)
      if (摘要 === undefined && !摘要缓存.has(候选)) {
        try {
          摘要 = Hash.sha256(await readFile(path.join(input.项目目录, ...候选.split("/")))).toLowerCase()
        } catch {
          摘要 = undefined
        }
        摘要缓存.set(候选, 摘要)
      }
      if (摘要 === 指纹) 命中.push(候选)
    }
    if (命中.length === 0) {
      未匹配 += 1
      continue
    }
    待迁.push({
      id: String(row.id),
      旧路径,
      新路径: 命中.reduce((最好, 候选) => (更像原位置(旧路径, 候选, 最好) ? 候选 : 最好)),
    })
  }

  if (待迁.length === 0) return { 已重关联: 0, 未匹配 }

  await inTransaction(db, async (tx) => {
    const 材料补丁 = JSON.stringify(待迁.map((项) => ({ id: 项.id, old_path: 项.旧路径, new_path: 项.新路径 })))
    await tx.execute(sql`
      update auth.case_material m
         set path = v.new_path
        from jsonb_to_recordset((${材料补丁}::text)::jsonb) as v(id text, old_path text, new_path text)
       where m.project_id = ${input.projectId}
         and m.id = v.id
         and m.path = v.old_path
    `)
    if (input.作业目录 !== undefined) {
      const 目录 = input.作业目录
      const 作业补丁 = JSON.stringify(
        待迁.map((项) => ({
          material_id: 项.id,
          old_source: `${目录}/${项.旧路径}`,
          new_source: `${目录}/${项.新路径}`,
        })),
      )
      await tx.execute(sql`
        update auth.case_ingest_job j
           set source_path = v.new_source
          from jsonb_to_recordset((${作业补丁}::text)::jsonb) as v(material_id text, old_source text, new_source text)
         where j.project_id = ${input.projectId}
           and j.material_id = v.material_id
           and j.status = '排队中'
           and j.source_path = v.old_source
      `)
    }
  })

  return { 已重关联: 待迁.length, 未匹配 }
}

export async function 材料视图(
  db: Queryable,
  projectId: string,
  options: 材料视图选项 = {},
): Promise<材料视图行[]> {
  // 只认 `未识别=1`；其余取值由 `case-parse.ts` 收窄成 false，这里按「不带」处理。
  const 只看未识别 = options.未识别 === true ? sql`where rj.reason_code like ${"未识别:%"}` : sql``
  const rows = rowsOf(
    await db.execute(sql`
      with latest as (
        select distinct on (path) id, path, kind, parse_status,
          -- 【保留的定制 · 同步上游时不要丢】（2026-12-24 真栈实测）：
          -- 成功文件的大表 parse_detail 带整份 mapping（单行几 KB～几十 KB），前端「材料问题」
          -- 只认 reason / slices。原样回包 1031 份材料有 3.75MB，每次轮询耗时 ~9s（逼近 10s 超时）；
          -- 只取这两项后 HTTP 回包 ~510KB（原 3.75MB），轮询不再被大字段拖慢。
          case
            when jsonb_typeof(parse_detail) = 'object'
            then nullif(
              jsonb_strip_nulls(
                jsonb_build_object('reason', parse_detail->'reason', 'slices', parse_detail->'slices')
              ),
              '{}'::jsonb
            )
            else null
          end as parse_detail,
          probe
          from auth.case_material
         where project_id = ${projectId}
         order by path, created_at desc, id desc
      ),
      facts as (
        select material_id, count(*)::int as n
          from auth.case_fact_row
         where project_id = ${projectId}
         group by material_id
      ),
      -- 【保留的定制 · 同步上游时不要丢】（2026-12-23 真栈优化）：
      -- 号码/引用计数原先对整项目做全局 count(distinct)，759k 行在 4MB work_mem 下外排 53MB/85MB，
      -- 整条材料视图 8.6s。改成按 latest 逐材料用 (project_id, material_id) 主键前缀去重，
      -- 每个材料只有几千行、内存内完成；整条降到 2.4s（184 行结果逐行一致）。
      -- ⚠️ 必须写成 materialized：否则规划器把它们内联进下面 LEFT JOIN，实测 >120s 超时。
      numbers as materialized (
        select l.id as material_id,
          (select count(*)::int
             from (
               select r.caller as 号码
                 from auth.case_fact_row r
                where r.project_id = ${projectId} and r.material_id = l.id
                  and r.caller is not null and r.caller <> ''
               union
               select r.callee
                 from auth.case_fact_row r
                where r.project_id = ${projectId} and r.material_id = l.id
                  and r.callee is not null and r.callee <> ''
               union
               select r.counterparty
                 from auth.case_fact_row r
                where r.project_id = ${projectId} and r.material_id = l.id
                  and r.counterparty is not null and r.counterparty <> ''
             ) 号码们) as n
          from latest l
      ),
      cited as materialized (
        select l.id as material_id,
          (select count(*)::int
             from (
               select distinct c.fact_type || ':' || c.fact_id as 引用
                 from auth.case_citation c
                where c.project_id = ${projectId} and c.material_id = l.id
                  and c.fact_type <> 'row'  -- 行级引用是表格材料的明细行，已由 facts 计数，别重复算
             ) 引用们) as n
          from latest l
      ),
      cited_numbers as (
        select c.material_id, count(distinct e.id)::int as n
          from auth.case_citation c
          join auth.case_entity e on e.project_id = c.project_id and e.id = c.fact_id
         where c.project_id = ${projectId} and c.fact_type = 'entity' and e.type = '号码'
         group by c.material_id
      ),
      first_job as (
        select distinct on (material_id) material_id, queued_at, id
          from auth.case_ingest_job
         where project_id = ${projectId} and status = '排队中'
         order by material_id, queued_at, id
      ),
      ahead as (
        select f.material_id, count(j.id)::int as n
          from first_job f
          left join auth.case_ingest_job j
            on j.status = '排队中'
           and (j.queued_at, j.id) < (f.queued_at, f.id)
         group by f.material_id
      ),
      recent_job as (
        -- 取消只把作业置「已取消」、行保留；置顶重来得把 queued_at 回填得更小 ⇒ 不排除它
        -- 就会选中那条取消掉的作业（原因码为空），「未识别」永远筛不出来。
        select distinct on (material_id) material_id, reason_code, progress, adapter_id, adapter_version
          from auth.case_ingest_job
         where project_id = ${projectId} and status <> '已取消'
         order by material_id, queued_at desc, id desc
      )
      select l.id, l.path, l.kind, l.parse_status, l.parse_detail, l.probe,
             rj.adapter_id, rj.adapter_version, rj.reason_code, rj.progress,
             coalesce(a.n, 0) as queue_ahead,
             coalesce(f.n, 0) + coalesce(cd.n, 0) as fact_count,
             coalesce(n.n, 0) + coalesce(cn.n, 0) as number_count
        from latest l
        left join ahead a on a.material_id = l.id
        left join facts f on f.material_id = l.id
        left join numbers n on n.material_id = l.id
        left join cited cd on cd.material_id = l.id
        left join cited_numbers cn on cn.material_id = l.id
        left join recent_job rj on rj.material_id = l.id
        ${只看未识别}
       order by l.path, l.id
    `),
  )

  return rows.map((row) => ({
    id: String(row.id),
    path: String(row.path),
    kind: String(row.kind) as MaterialKind,
    status: String(row.parse_status) as ParseStatus,
    detail: 结构(row.parse_detail),
    queueAhead: Number(row.queue_ahead ?? 0),
    factCount: Number(row.fact_count ?? 0),
    numberCount: Number(row.number_count ?? 0),
    parseable: 解析方式(String(row.path)) !== undefined,
    adapterId: 文本(row.adapter_id),
    adapterVersion: 文本(row.adapter_version),
    reasonCode: 文本(row.reason_code),
    progress: 结构(row.progress),
    probe: 结构(row.probe),
  }))
}
