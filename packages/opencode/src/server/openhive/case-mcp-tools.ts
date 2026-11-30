import { sql, type SQL } from "drizzle-orm"
import { Effect } from "effect"
import { link, lstat, readFile, stat, unlink } from "node:fs/promises"
import { basename, dirname, extname, join, relative, sep } from "node:path"
import { projectDirectory } from "@opencode-ai/auth/workspace"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { archiveStatesOf, rolesOf } from "@opencode-ai/auth/project-member"
import { ProjectMembership } from "@opencode-ai/core/project/membership"
import {
  默认限制,
  最大限制,
  数据为空,
  数据预算字节,
  序列化字节,
  type 出处项,
  type 下一步项,
  type 空原因值,
} from "./case-envelope"
import { Hash } from "@opencode-ai/core/util/hash"
import { getMaterial, getMaterialByFingerprint, 迁移材料路径, type Queryable } from "./case-store"
import { 材料目录名, 解析方式 } from "./case-parseable"
import { GIT_LOCKED, inside, inGitOf, LINK_ESCAPE, realInside, 清理归档空目录, 入队材料, 读项目内文件 } from "./file"
import { 该走哪个动作 } from "./case-ingest"
import { 登记产物引用 } from "./case-artifact-citations"
import { 项目属主 } from "./project-actor"
import { 解析出处 } from "./citation"
import type { 调用身份 } from "./case-mcp-identity"
import { 事实详情, 批量引用, 引用们, type 引用视图 } from "./case-fact-read"
import {
  查明细行,
  明细入参错误,
  读明细行,
  未解析材料份数,
  编码游标对象,
  解码游标对象,
  是int32,
  type 明细查询结果,
} from "./case-row-query"
import { 文本数组 } from "./case-fact-store"
import type { 留痕类型 } from "./case-fact-change"
import {
  事件归属条件,
  账户归属集,
  账户展示名,
  关系归属口径,
  关系归属条件,
  歧义到账户,
  户名对齐,
  户名来源,
  另一端未排除,
  内部往来归属条件,
  归属歧义归属条件,
  归属实体集,
  事件角色条件,
  已排除规范值,
} from "./case-party"
import { 资金交易 } from "./case-event-types"
import { 一级类们, 二级类们 } from "./case-purpose"
import {
  是档案截断缺口,
  是档案归属缺口,
  关系圈,
  关系圈上限,
  关系圈遗漏,
  实体档案,
} from "./case-entity-list"
import { 关系图 } from "./case-graph"
import {
  读身份标注,
  实体称呼,
  身份后缀,
  身份口径,
  type 身份标注,
  type 待标注实体,
} from "./case-identity"
import {
  列出数据源档案,
  建数据源档案,
  撤销数据源档案,
  档案错误,
} from "./case-source-profile-store"
import { 模板可见条件 } from "./case-card-template"

/**
 * MCP 工具层的取数实现：只认 `{ db, 身份 }`，不认识 MCP、不认识 HTTP。
 *
 * ## 项目隔离在 SQL 层
 *
 * 每条查询都显式带 `project_id = ${身份.projectId}`，参数从**服务端解析出的身份**来，
 * 不接受模型传项目名。成员校验由调用入口（`校验成员`）先做一次，工具本身只负责取数
 * （`LEARNINGS #004-09`：门在副作用之前，且只在一处）。
 *
 * ## 缺口要如实说
 *
 * 结果被截断时必须写进 `缺口`：模型只看到 50 条就下结论，比看不到更危险。
 */

export interface 工具结果 {
  /** 人话，不是数据复述。民警在会话里看到的是这一行（`09` §3.2）。 */
  readonly 摘要: string
  readonly 数据: unknown
  /** 这次取数用了哪些列、按什么过滤。必填。 */
  readonly 口径: string
  /** 这次没覆盖到的（如实说）。无缺口给 `[]`。必填。 */
  readonly 缺口: readonly string[]
  /** 有数据时为 `null`；无数据时必须是 `空原因枚举` 里的值。 */
  readonly 空原因: 空原因值 | null
  /** 只放能支撑 `摘要` 里那些数字的代表行。 */
  readonly 出处: readonly 出处项[]
  /** 建议，不自动执行。 */
  readonly 下一步: readonly 下一步项[]
  /** 涉及人的实体身份档（§3.8.4）：已核实 / 户名匹配 / 无匹配。不涉及实体时省略。 */
  readonly 身份?: readonly 身份标注[]
}

export type 工具错误码 =
  | "not_a_member"
  | "forbidden"
  | "bad_input"
  | "not_found"
  // T012 图工具：批量超限 / 路径省略歧义 / 写盘或读回失败（R51）。
  | "too_many"
  | "ambiguous_path"
  | "write_failed"

export class 工具错误 extends Error {
  readonly code: 工具错误码
  constructor(code: 工具错误码, message: string) {
    super(message)
    this.code = code
    this.name = "工具错误"
  }
}

export interface 工具上下文 {
  readonly db: Queryable
  readonly 身份: 调用身份
  /**
   * 沙箱根（图工具要它拼项目目录）。**可选**是为了不惊动全仓十几处只取数的
   * `{ db, 身份 }` 夹具；真实入口 `case-mcp-server.ts` 必给，图工具拿不到时 fail-closed
   * （`tool_failed`），不会悄悄按空根拼路径。
   */
  readonly workspaceRoot?: string
}

export { 默认限制, 最大限制 } from "./case-envelope"

/** JS 侧的大小写比较与 SQL 的 `ilike` 对齐（`ilike` 不区分大小写）。 */
function lower(值: string): string {
  return 值.toLowerCase()
}

/**
 * 命中片段：以第一个命中为中心前后各 40 个字符。**必须在 JS 做**——SQL 的 substring
 * 按字节切会把中文切碎。不区分大小写：SQL 那边是 `ilike`，这里若用大小写敏感的
 * `indexOf`，大写命中会返回 null，模型看不出为什么这行被搜到。
 */
export function 片段(正文: string, 关键词: string | undefined, 半径 = 40): string | null {
  if (关键词 === undefined || 关键词 === "" || 正文 === "") return null
  const 位置 = 正文.toLowerCase().indexOf(关键词.toLowerCase())
  if (位置 < 0) return null
  return 正文.slice(Math.max(0, 位置 - 半径), Math.min(正文.length, 位置 + 关键词.length + 半径))
}

/**
 * `text[]` / `jsonb` 一律**以 JSON 文本出库**再解析：仓内没有「驱动读回形状」的约定或先例
 * 可依（`case-fact-read.ts:22-25` 记的是同一件事）。查询写 `array_to_json(col)::text` 或
 * `col::text`，出库形状就与驱动无关；裸选后 `as string[]` 则把「程序库给数组还是给
 * `"{a,b}"` 文本」这种不确定行为直接当成契约，测试与生产一旦不同就是绿在测试、错在生产。
 *
 * （不要把风险归因到某个具体驱动：2026-11-06 复审用真 PG、PGlite socket 与
 * `drizzle-orm/pglite` 三处实测，裸选 `text[]` / `jsonb` 都回数组 / 对象。结论是
 * 「没有先例，所以不给它机会」，不是「某个驱动会回字符串」。）
 */
export function 解JSON<T>(值: unknown, 兜底: T): T {
  if (typeof 值 !== "string" || 值 === "") return 兜底
  try {
    return JSON.parse(值) as T
  } catch {
    return 兜底
  }
}

/**
 * 限制归一化。**超上限是截断不是报错**（模型给 999 是常见行为），但必须在 `缺口` 里
 * 说清；非正整数是模型用错了参数，回 `bad_input` 让它改。
 */
export function 归一化限制(值: number | undefined): number {
  if (值 === undefined) return 默认限制
  if (!Number.isInteger(值) || 值 <= 0) throw new 工具错误("bad_input", `限制必须是正整数，收到 ${String(值)}`)
  return Math.min(值, 最大限制)
}

/**
 * 截断说明。两种「可能还有更多」都要讲：请求本身超了上限，或结果正好撞到本次限制。
 * 只按「实得行数 === 限制」判会让「模型要 999、实际只有 3 行」静默丢掉上限这件事。
 */
export function 截断缺口(请求: number | undefined, 限制: number, 实得行数: number): string[] {
  const 句: string[] = []
  if (请求 !== undefined && 请求 > 最大限制) 句.push(`请求的 ${请求} 条超过上限，已按 ${最大限制} 条取`)
  if (实得行数 === 限制) 句.push(`已截到前 ${限制} 条，可能还有更多`)
  return 句
}

/** 成员校验放在调用入口一次，不是每个工具各判一次（`LEARNINGS #004-09`：门在副作用之前）。 */
export async function 校验成员(ctx: 工具上下文): Promise<void> {
  const rows = await ctx.db.execute(sql`
    select 1 from auth.project_member
     where project_id = ${ctx.身份.projectId} and user_id = ${ctx.身份.userId}
     limit 1
  `)
  if (rowsOf(rows).length === 0) {
    throw new 工具错误("not_a_member", `你不是项目「${ctx.身份.projectId}」的成员，看不到它的数据`)
  }
}

/**
 * 写工具的属主门（数据源档案的建档 / 撤销），与 HTTP `过门({ 要属主: true })` 对齐。
 *
 * 角色判据复用 `rolesOf`（`@opencode-ai/auth/project-member`），不另写一份 SQL 角色判断
 * （`#002-06`：同一前提单一出处）。MCP 入口**先**过 `校验成员`，所以这里只认
 * `project_member.role = "owner"`：HTTP 的「老项目回退成属主」那一支在 MCP 不适用
 * （MCP 已有成员行才走到这里）。
 */
export async function 校验属主(
  ctx: 工具上下文,
  // 判据只有一份；只有**话术**按工具族区分（数据源档案 / 关系图）。判据与话术都留在这一个函数里，
  // 不在两个调用点各写一次「角色是不是 owner」。
  不属主话术 = "只有项目主能维护数据源档案",
): Promise<void> {
  const roles = await rolesOf(ctx.db, { userId: ctx.身份.userId, projectIds: [ctx.身份.projectId] })
  if (roles.get(ctx.身份.projectId) !== "owner") {
    throw new 工具错误("forbidden", 不属主话术)
  }
}

export async function search_materials(
  ctx: 工具上下文,
  args: { 关键词?: string; 类型?: string; 限制?: number },
): Promise<工具结果> {
  const 限制 = 归一化限制(args.限制)
  const 条件: SQL[] = [sql`project_id = ${ctx.身份.projectId}`]
  if (args.类型 !== undefined) 条件.push(sql`kind = ${args.类型}`)
  const 关键词 = args.关键词?.trim()
  if (关键词 !== undefined && 关键词 !== "") {
    const 模式 = `%${关键词}%`
    条件.push(sql`(file_name ilike ${模式} or coalesce(text_content, '') ilike ${模式})`)
  }
  const rows = await ctx.db.execute(sql`
    select id, file_name, kind, parse_status, coalesce(text_content, '') as text_content,
           created_at
      from auth.case_material
     where ${sql.join(条件, sql` and `)}
     order by created_at desc, id desc
     limit ${限制}
  `)
  const 数据 = rowsOf(rows).map((行) => ({
    id: 行.id as string,
    file_name: 行.file_name as string,
    kind: 行.kind as string,
    parse_status: 行.parse_status as string,
    片段: 片段(行.text_content as string, 关键词),
    命中文件名: 关键词 !== undefined && lower(行.file_name as string).includes(lower(关键词)),
  }))
  const 空 = 数据为空(数据)
  return {
    摘要: 空
      ? `没有材料命中${args.关键词 ? `「${args.关键词}」` : ""}${args.类型 ? `（类型=${args.类型}）` : ""}`
      : `命中 ${数据.length} 份材料${args.关键词 ? `（关键词「${args.关键词}」）` : ""}${args.类型 ? `（类型=${args.类型}）` : ""}`,
    数据,
    口径: "材料检索按文件名与正文关键词（ilike），材料范围仅限本项目；正文命中给片段不给全文。",
    缺口: 截断缺口(args.限制, 限制, 数据.length),
    空原因: 空 ? "无匹配行" : null,
    // `代表` 是**下钻入参**（材料 id），不是事实 id：`query_rows` 的 `材料` 直接吃它。
    // `query_rows` 已注册，这条下钻可用。
    出处: 数据.slice(0, 3).map((行) => ({
      事实: `命中材料「${String(行.file_name)}」`,
      代表: String(行.id),
      可下钻: "query_rows",
    })),
    下一步: 空
      ? [{ 工具: "query_entities", 参数: {}, 为什么: "换个说法或按实体名再找；材料名搜不到时实体往往还在" }]
      : [{ 工具: "query_rows", 参数: { 材料: String(数据[0]!.id) }, 为什么: "看这份材料里的明细行" }],
  }
}

export async function query_entities(
  ctx: 工具上下文,
  args: { 类型?: string; 关键词?: string; 含已排除?: boolean; 限制?: number },
): Promise<工具结果> {
  const 限制 = 归一化限制(args.限制)
  const 条件: SQL[] = [sql`project_id = ${ctx.身份.projectId}`]
  if (args.类型 !== undefined) 条件.push(sql`type = ${args.类型}`)
  const 关键词 = args.关键词?.trim()
  if (关键词 !== undefined && 关键词 !== "") {
    const 模式 = `%${关键词}%`
    条件.push(
      sql`(canonical_value ilike ${模式}
        or exists (select 1 from unnest(aliases) as 别名 where 别名 ilike ${模式})
        -- 不并入 case-party 的「户名来源」：本处的「已排除」由外层 where 按「含已排除」开关决定，
        -- 而「户名来源」内含 ae.trust_state <> '已排除'，并入会让「含已排除=true」按户名搜不到（#002-06 的例外，已裁定）。
        or exists (select 1 from auth.case_entity_alias a
                    where a.project_id = ${ctx.身份.projectId} and a.entity_id = e.id
                      and a.kind = '户名' and a.revoked_at is null and a.value ilike ${模式}))`,
    )
  }
  if (args.含已排除 !== true) 条件.push(sql`trust_state <> '已排除'`)
  const rows = await ctx.db.execute(sql`
    select id, type, canonical_value, array_to_json(aliases)::text as aliases, attrs::text as attrs,
           trust_state, created_at
      from auth.case_entity e
     where ${sql.join(条件, sql` and `)}
     order by type asc, canonical_value asc, id asc
     limit ${限制}
  `)
  const 数据 = rowsOf(rows).map((行) => ({
    id: 行.id as string,
    type: 行.type as string,
    canonical_value: 行.canonical_value as string,
    aliases: 解JSON<string[]>(行.aliases, []),
    attrs: 解JSON<unknown>(行.attrs, {}),
    trust_state: 行.trust_state as string,
    created_at: 行.created_at as number,
  }))
  const 待标们: 待标注实体[] = 数据
    .filter((行) => 行.type === "人" || 行.type === "账户")
    .map((行) => ({ id: 行.id, 类型: 行.type, 值: 行.canonical_value }))
  const 身份表 = await 读身份标注(ctx.db, ctx.身份.projectId, 待标们)
  const 数据带身份 = 数据.map((行) => {
    const 标注 = 身份表.get(行.id)
    return 标注 === undefined ? 行 : { ...行, 身份: 标注 }
  })
  const 未核实数 = [...身份表.values()].filter((a) => a.档 !== "已核实").length
  const 空 = 数据为空(数据带身份)
  return {
    摘要: 空
      ? `没有实体匹配${args.关键词 ? `「${args.关键词}」` : ""}${args.类型 ? `（类型=${args.类型}）` : ""}`
      : `找到 ${数据带身份.length} 个实体${args.类型 ? `（类型=${args.类型}）` : ""}，首个是「${String(数据带身份[0]!.canonical_value)}」${未核实数 > 0 ? `（其中 ${未核实数} 个未核实身份）` : ""}`,
    数据: 数据带身份,
    口径: "实体按类型与规范值/别名关键词过滤；关键词也匹配未撤销的户名别名。默认不含「已排除」（设计 §9.1）。" + 身份口径,
    缺口: 截断缺口(args.限制, 限制, 数据.length),
    空原因: 空 ? "无匹配行" : null,
    出处: 数据带身份.slice(0, 3).map((行) => ({
      事实: `实体「${String(行.canonical_value)}」`,
      代表: String(行.id),
      可下钻: "get_citation",
    })),
    下一步: 空
      ? [{ 工具: "search_materials", 参数: {}, 为什么: "按材料名或正文片段找；实体可能还没从材料里抽出来" }]
      : [{ 工具: "query_relations", 参数: { 实体: String(数据带身份[0]!.canonical_value) }, 为什么: "看它与谁有关系" }],
  }
}

export interface 实体解析 {
  readonly id: string
  readonly value: string
  readonly type: string
  readonly ids: string[]
  /** 解析到的途径：id / 规范值 / 户名（A11 的「户名为 X 的账户」据此措辞）。 */
  readonly 命中: "id" | "规范值" | "户名"
}

/**
 * 按户名找账户（M2）：**精确等值**、不做相似匹配（§3.8.3）。
 *
 * 同一户名对应多个账户 ⇒ `bad_input` 列出候选。M4 的「唯一性候选」要人点一次采纳，
 * 本期不做；在此之前不许挑一个冒充答案（§3.8.4「无匹配不给近似值」）。
 *
 * 别名行按 (project_id, kind, value) 有索引（0039）；账户被「已排除」时不参与。
 */
export async function 解析户名(
  ctx: 工具上下文,
  值: string,
): Promise<{ id: string; value: string; type: string; ids: string[]; 命中: "户名" } | undefined> {
  const 行们 = rowsOf(
    await ctx.db.execute(sql`
      select ae.id, ae.type, ae.canonical_value
        from ${户名来源(ctx.身份.projectId)}
         and a.value = ${值}
         and ae.type = '账户'
       order by ae.created_at desc, ae.type asc, ae.id asc
    `),
  )
  const 按id = new Map<string, Record<string, unknown>>()
  for (const 行 of 行们) {
    const id = String(行.id)
    if (!按id.has(id)) 按id.set(id, 行)
  }
  const 候选 = [...按id.values()]
  if (候选.length === 0) return undefined
  if (候选.length > 1) {
    const 前 = 候选.slice(0, 5).map((行) => String(行.canonical_value))
    const 尾巴 = 候选.length > 5 ? ` 等 ${候选.length} 个` : ""
    throw new 工具错误(
      "bad_input",
      `户名「${值}」在本项目对应 ${候选.length} 个账户（${前.join("、")}${尾巴}），` +
        "无法确定是哪一个；请改用账号查询",
    )
  }
  const 唯一 = 候选[0]
  return {
    id: String(唯一.id),
    value: String(唯一.canonical_value),
    type: String(唯一.type),
    ids: [String(唯一.id)],
    命中: "户名",
  }
}

/**
 * 实体解析：id 优先、其次规范值、再次未撤销的 `kind='户名'` 别名（`解析户名`）；
 * 仍查不到 ⇒ not_found（`称呼` 进文案，说清是哪一方）。
 *
 * 规范值跨类型可重名（唯一索引是 `(project_id, type, canonical_value)`，见 0031）。
 * 同值多行时取**最新创建**的那行（`created_at desc`）：入库时的 `纠正大类` 会把错标的
 * 旧行换成一个新类别的行，纠正后的新行总是后建的——按 `type asc` 取会永远命中旧「人」行，
 * 而新关系全挂在「组织」行上，MCP 与图谱页因此矛盾。两个确定性兜底：
 * - `created_at` 是**整数秒**，同秒创建会打平 ⇒ 先按 `(type = '人') asc` 让纠正后的类型
 *   排在未纠正的「人」型前（「非人优先」；纠正只会把「人」改成别的类，旧行才是「人」型）；
 * - 再同型才按 `type asc, id asc` 取确定的第一条——不许「取到哪条算哪条」。
 *
 * **同值里有「已排除」行时，可见行优先**（`(trust_state = '已排除') asc` 挂在 id 命中之后）：
 * 唯一索引是 `(project_id, type, canonical_value)`，同值可跨类型并存（见 0031 / 缺口 #11），
 * 而「已排除」大多来自纠正——旧行被排除、新行才是可见的。若只按 `created_at desc` 取，
 * 可见行较旧、排除行较新时这里会解析到**不可见**的那行，调用方再按 id 查档案就被过滤成
 * `undefined`，最终把「看得见的实体」讲成「不存在」（`explore_entity` 的「无此实体」），
 * 而按 `ids` 过滤的工具照常出数据（缺口 #14）。按 id 请求时 `(id = 值) desc` 在最前，
 * 单行语义不受影响；同值全是已排除行时也回落到原来的 `created_at` 口径。
 *
 * `ids` 是**关系过滤**用的 id 集合：按 id 请求时只有那一行（单行语义不扩大）；按规范值
 * 请求时返回同值所有类型行——实体从不删除、重灌只删本材料的引用，旧行上的关系仍在，
 * 只按「最新一行」过滤会让另一份材料的关系静默消失。展示用 `id/type` 仍是排序第一名。
 */
export async function 解析实体(
  ctx: 工具上下文,
  值: string,
  称呼: string,
): Promise<实体解析> {
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select id, type, canonical_value from auth.case_entity
       where project_id = ${ctx.身份.projectId} and (id = ${值} or canonical_value = ${值})
       order by (id = ${值}) desc, (trust_state = '已排除') asc, created_at desc, (type = '人') asc, type asc, id asc
    `),
  )
  const 行 = rows[0]
  if (行 !== undefined) {
    const id = String(行.id)
    const ids =
      id === 值
        ? [id]
        : rows.filter((行) => String(行.canonical_value) === 值).map((行) => String(行.id))
    return { id, value: String(行.canonical_value), type: String(行.type), ids, 命中: id === 值 ? "id" : "规范值" }
  }
  const 户名 = await 解析户名(ctx, 值)
  if (户名 !== undefined) return 户名
  throw new 工具错误("not_found", `本项目里找不到${称呼}：${值}`)
}

/** `id in (...)` 片段：`from_id ${id属于(ids)}`。`ids` 至少含展示行，不会为空。 */
function id属于(ids: readonly string[]): SQL {
  return sql`in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`
}

/** `起` / `止` 都是整数 Unix 秒；非整数、或起大于止，都是模型用错参数。 */
function 校验时间窗(args: { 起?: number; 止?: number }): void {
  for (const [名, 值] of [["起", args.起], ["止", args.止]] as const) {
    if (值 !== undefined && !Number.isInteger(值)) {
      throw new 工具错误("bad_input", `${名} 必须是整数（Unix 秒），收到 ${String(值)}`)
    }
  }
  if (args.起 !== undefined && args.止 !== undefined && args.起 > args.止) {
    throw new 工具错误("bad_input", `时间窗的起大于止：${args.起} > ${args.止}`)
  }
}

/**
 * 项目内「尚未解析」的材料份数（判定表第 4 条的证据）。
 *
 * 判据只有一份：`case-row-query.ts` 的 `未解析材料份数`（同一 path 只认最新一行、产物不计）。
 * 这里只做上下文到库参数的委托——另开一份 `count(*)` 就会在「重传后已解析」上漂成永久误报
 * （`#002-06`）。
 *
 * 为什么**不**按「资金」这类 `kind` 过滤：材料在认出列之前 `kind` 一律是 `其他`
 * （`case-ingest.ts:123`），按 `kind = '资金'` 找会把「刚上传、还没解析的流水」整批漏掉。
 * 唯一例外是 `产物`：按设计永不解析（design §5.5），算进「待翻译」会让任何生成过产物的
 * 项目永远报「材料未翻译」，而产物里不可能有资金流水（`09` §3.5 原话是「有**资金材料**
 * 但没翻译」）。
 */
async function 未解析材料数(ctx: 工具上下文): Promise<number> {
  return 未解析材料份数(ctx.db, ctx.身份.projectId)
}

/**
 * 空原因判定表（`09` §3.5 第 1–4 条）的证据。**一次查齐**：`aggregate_money`（资金四拆）
 * 与 `关系空原因`（关系两拆）都从这里取数——同一判据只有这一个出处（`#002-06`）。
 *
 * `窗内转账数` 与 `转账总数` 是两件事：第 1 条问「**时间窗内** 0 笔」，第 2 条问
 * 「**任何**转账关系都没有」。合成一个数会让「窗外有转账、窗内没有」的账户被误判成
 * 「账户未在材料中出现」。
 */
interface 空证据 {
  /** 该实体名下的 `持有` 关系数（全时段）。 */
  readonly 持有数: number
  /** 时间窗内的 `转账` 关系数（第 1 条用）。 */
  readonly 窗内转账数: number
  /** 全时段的 `转账` 关系数（第 2 条用）。 */
  readonly 转账总数: number
  /** 明细行里本方/对方账号等于该实体规范值的行数（全时段）。 */
  readonly 明细行数: number
  /** 项目内尚未解析的材料份数（第 4 条用）。 */
  readonly 未解析材料数: number
}

async function 查空证据(
  ctx: 工具上下文,
  实体: { ids: readonly string[] },
  时间窗: { 起?: number; 止?: number } = {},
  /** 调用点已经数过就传进来，免得同一次工具调用把同一句 `count` 跑两遍。 */
  已知未解析份数?: number,
): Promise<空证据> {
  // 时间窗与 `aggregate_money` / `query_relations` 同口径：最晚不早于「起」、最早不晚于「止」。
  //
  // 【有意不与汇总对齐，别「顺手」加 trust_state 过滤】这里数的是**原始事实**：窗内转账数不跳过
  // `trust_state = '已排除'` 的关系、也不跳过端点为「已排除」的对手方；而 `aggregate_money` 的
  // `汇总条件` / `对手方` join 数的是**可报告事实**（两处都排除）。两边不一致只会让空原因落到更保
  // 守的兜底 `无匹配行`（窗内转账被算多 ⇒「确实没有交易」不成立），不会产生「账户未在材料中出现」
  // 这类假否证。对齐反而更错：只在一条已排除转账里出现过的账户会被推去「账户未在材料中出现」，
  // 把「没算进汇总」说成「材料里没有这个人」。见 `09` §13.5。
  const 窗内条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`type = '转账'`,
    sql`(from_id ${id属于(实体.ids)} or to_id ${id属于(实体.ids)})`,
  ]
  if (时间窗.起 !== undefined) 窗内条件.push(sql`coalesce(last_at, first_at, 0) >= ${时间窗.起}`)
  if (时间窗.止 !== undefined) 窗内条件.push(sql`coalesce(first_at, last_at, 0) <= ${时间窗.止}`)
  const 行 = rowsOf(
    await ctx.db.execute(sql`
      with 实体值 as (
        select canonical_value
          from auth.case_entity
         where project_id = ${ctx.身份.projectId} and id ${id属于(实体.ids)}
      )
      select
        (select count(*)::int from auth.case_relation
          where project_id = ${ctx.身份.projectId} and type = '持有'
            and (from_id ${id属于(实体.ids)} or to_id ${id属于(实体.ids)})) as 持有数,
        (select count(*)::int from auth.case_relation
          where ${sql.join(窗内条件, sql` and `)}) as 窗内转账数,
        (select count(*)::int from auth.case_relation
          where project_id = ${ctx.身份.projectId} and type = '转账'
            and (from_id ${id属于(实体.ids)} or to_id ${id属于(实体.ids)})) as 转账总数,
        -- 明细行存的是实体规范值、不是 id（本文件既有口径），所以按 id 取回规范值再比；
        -- 本方/对方账号的列与余额走势的条件完全一致（counterparty / counterparty_name /
        -- owner_account / caller / callee），不另立一套「账户出现」的判据。
        (select count(*)::int from auth.case_fact_row r
          where r.project_id = ${ctx.身份.projectId}
            and (r.counterparty in (select canonical_value from 实体值)
              or r.counterparty_name in (select canonical_value from 实体值)
              or r.owner_account in (select canonical_value from 实体值)
              or r.caller in (select canonical_value from 实体值)
              or r.callee in (select canonical_value from 实体值))) as 明细行数
    `),
  )[0]
  return {
    持有数: Number(行?.持有数 ?? 0),
    窗内转账数: Number(行?.窗内转账数 ?? 0),
    转账总数: Number(行?.转账总数 ?? 0),
    明细行数: Number(行?.明细行数 ?? 0),
    未解析材料数: 已知未解析份数 ?? (await 未解析材料数(ctx)),
  }
}

/** 未解析材料的缺口文案：数量必须写出来，且不许声称已知它是资金材料（认出列之前 `kind` 是「其他」）。 */
function 未翻译缺口(份数: number): string {
  return `${份数} 份材料尚未解析，其中可能含资金流水`
}

/** 「材料没翻译」时唯一可执行的引导：先确认 / 推进解析。两个出口共用一条（`#002-06`）。 */
const 材料未翻译下一步: 下一步项 = {
  工具: "search_materials",
  参数: {},
  为什么: "确认项目内材料的解析状态；未解析的材料要先解析入库，再问资金",
}

/**
 * 资金空原因的判定（`09` §3.5 的资金四拆 + 外币 + 兜底）。**顺序即优先级**，前一条命中即用。
 *
 * 两道理性闸门：
 * - **材料没读全时不许说「没有」**：第 1–3 条都以「材料已翻译」为前提（`实体没有关联账户`
 *   与第 1、2 条一样是**对全案数据**的否证——他的持有关系可能就在那份未解析的材料里）。
 *   还有未解析材料时直接落到第 4 条（或兜底），绝不答「确实没有交易 / 账户未在材料中出现 /
 *   实体没有关联账户」。
 * - **第 1、2 条只认「账户」**，第 3 条只认「人 / 组织」：一条「人」实体即便没有持有关系，
 *   也不能被说成「账户未在材料中出现」或「确实没有交易」——那是把「人」当「账户」。
 *   `09` §3.5 总表把「实体没有关联账户」排在「账户未在材料中出现」之前，与本函数的字面
 *   次序不同；但第 2 条只认「账户」、第 3 条只认「人 / 组织」，**按实体类型互斥** ⇒
 *   两条不可能同时成立，字面次序不改变结果。别照着总表把第 3 条提到第 2 条前面——
 *   那样「人」会先被第 3 条接住、第 2 条对「账户」的语义不变，改的只是可读性，不是判据。
 * - **外币行也是流水**：第 1 条的前提是「时间窗内 0 笔」，窗口里只有外币明细时这句话不成立
 *   （它们只是不计入人民币汇总，`09` §4.5 第 2 条）⇒ 第 1 条必须让位给 `外币行全部未计入`。
 *   `外币行数` 由调用点按同一时间窗数好传进来（`空证据` 结构不动）。
 */
function 判资金空原因(证据: 空证据, 实体: { type: string }, 外币行数: number): 空原因值 {
  // 材料没读全时不许说「没有」：第 1、2 条都以「材料已翻译」为前提（09 §3.5）。
  const 已翻译 = 证据.未解析材料数 === 0
  // 1. 确实没有交易：账户有存在证据（持有 / 明细行），但时间窗内 0 笔——外币行也算一笔，
  //    只是不进人民币合计，所以有外币行时这句「0 笔」是假话。
  if (
    已翻译 &&
    实体.type === "账户" &&
    (证据.持有数 > 0 || 证据.明细行数 > 0) &&
    证据.窗内转账数 === 0 &&
    外币行数 === 0
  )
    return "确实没有交易"
  // 2. 账户未在材料中出现：同上前提，且任何事实里都没有它。
  if (
    已翻译 &&
    实体.type === "账户" &&
    证据.持有数 === 0 &&
    证据.转账总数 === 0 &&
    证据.明细行数 === 0
  )
    return "账户未在材料中出现"
  // 3. 实体没有关联账户：人 / 组织没有任何「持有」关系。同第 1、2 条，是对全案数据的否证，
  //    材料没读全时不能下（`09` §3.5）。
  if (已翻译 && (实体.type === "人" || 实体.type === "组织") && 证据.持有数 === 0)
    return "实体没有关联账户"
  // 4. 项目内资金材料未翻译：还有没解析的材料，不能据此下「没有」的结论。
  if (证据.未解析材料数 > 0) return "项目内资金材料未翻译"
  // 5. 外币行全部未计入（`09` §3.5 总表：排在 `项目内资金材料未翻译` 之后、`无匹配行` 之前）：
  //    窗口里还有非人民币明细，但它们不进人民币合计/余额走势。不能兜底成「无条件无命中」。
  if (外币行数 > 0) return "外币行全部未计入"
  return "无匹配行"
}

/**
 * 关系空原因：**只有第 3 条与兜底**。
 *
 * 不做第 1、2、4 条：查关系查不到不代表没有交易，也不代表账户没出现——用
 * `确实没有交易` / `账户未在材料中出现` 回答「查关系」是误导。宁可兜底，不说错话。
 *
 * 第 3 条还要看**类型过滤**：只有「没按类型过滤」或「问的就是持有关系」时，
 * 「实体没有关联账户」才成立；问「转账」却一条没有，不能反过来说它没有账户。
 *
 * 与资金类第 3 条同一理由，也受「材料已翻译」闸门约束：`实体没有关联账户` 是对全案数据的
 * 否证，材料没读全时命中不了就兜底（关系类不做第 4 条）。
 */
function 判关系空原因(证据: 空证据, 实体: { type: string }, 类型?: string): 空原因值 {
  const 可判持有 = 类型 === undefined || 类型 === "持有"
  const 已翻译 = 证据.未解析材料数 === 0
  if (已翻译 && 可判持有 && (实体.type === "人" || 实体.type === "组织") && 证据.持有数 === 0)
    return "实体没有关联账户"
  return "无匹配行"
}

/**
 * 关系类空原因（只有第 3 条与兜底）。`query_relations` 用。
 *
 * 一并回未解析材料份数：缺口要追加「未翻译」提示，但**不许为了拿这个数再查一次库**——
 * 证据里已经有了（`#002-06`）。
 */
export async function 关系空原因(
  ctx: 工具上下文,
  实体: { ids: readonly string[]; type: string },
  类型?: string,
): Promise<{ 空原因: 空原因值; 未解析材料数: number }> {
  const 证据 = await 查空证据(ctx, 实体)
  return { 空原因: 判关系空原因(证据, 实体, 类型), 未解析材料数: 证据.未解析材料数 }
}

/**
 * R-C：「材料没翻译」也是**空结果**，不是 `not_found`。
 *
 * 民警刚上传流水、还没解析完就来问账户时，实体表里确实还没有它——但这不是「查无此账户」，
 * 而是「还答不了」。把错误抛出去会让模型把它讲成「没有这个账户」（`09` §5.2 纪律 3）。
 */
function 材料未翻译信封(账户: string, 份数: number): 工具结果 {
  return {
    摘要: `「${账户}」的资金材料还没翻译完：项目内还有 ${份数} 份材料尚未解析，现在不能断定有没有交易`,
    数据: null,
    口径:
      "账户先在实体表解析（按 id、再按规范值）；解析不到时若项目内仍有未解析材料，" +
      "不把「查无此实体」当结论——翻译完之前它可能就在这些材料里。",
    缺口: [未翻译缺口(份数)],
    空原因: "项目内资金材料未翻译",
    出处: [],
    下一步: [材料未翻译下一步],
  }
}

/**
 * 账户解析：`not_found` 且项目内有未解析材料时，折成「材料未翻译」信封而不是抛错（R-C）。
 * 这个判断只属于 `aggregate_money`，**不塞进 `解析实体`**：后者被四个工具共用，
 * 在那里改语义会把另外三个工具的「查不到实体」也说成「材料没翻译」（`#002-06`）。
 *
 * 账户语境优先户名（§3.8.1「查询按账户组织」）：规范值先命中了同名「人」实体时，
 * 再按户名找账户；否则问「张三的流水」会在人实体上算 0 笔——错得像个正确答案。
 * 户名对应多账户时 `解析户名` 抛 `bad_input`，不在这里兜底挑一个。
 */
async function 解析账户(
  ctx: 工具上下文,
  账户: string,
): Promise<{ 实体: 实体解析 } | { 信封: 工具结果 }> {
  try {
    const 实体 = await 解析实体(ctx, 账户, "账户")
    if (实体.type === "账户") return { 实体 }
    const 户名 = await 解析户名(ctx, 账户)
    if (户名 !== undefined) return { 实体: 户名 }
    return { 实体 }
  } catch (错) {
    if (错 instanceof 工具错误 && 错.code === "not_found") {
      const 份数 = await 未解析材料数(ctx)
      if (份数 > 0) return { 信封: 材料未翻译信封(账户, 份数) }
    }
    throw 错
  }
}

/**
 * 切片定位的判据只有这一处：`{ start, end }` 两个非负整数、且 `end >= start` 才算区间。
 * 其余形态（`{sheet,row}` 这类行级 locator、`{page,para}`、缺键、负数）一律「不是切片」——
 * 不猜、不把整篇正文当成这条引用的原文（`case-slice.ts` 的 `起/止` 是唯一合法形状）。
 */
function 是切片定位(locator: unknown): locator is { start: number; end: number } {
  if (locator === null || typeof locator !== "object") return false
  // 用 `Reflect.get` + `typeof` 收窄，不写 `as`（oxlint 的 `no-unsafe-type-assertion` 会记告警）。
  const 起 = Reflect.get(locator, "start")
  const 止 = Reflect.get(locator, "end")
  if (typeof 起 !== "number" || typeof 止 !== "number") return false
  return Number.isInteger(起) && Number.isInteger(止) && 起 >= 0 && 止 >= 起
}

/**
 * 一次取全本次所有引用所在材料的正文：同一材料的多条引用共用一份，别每条引用查一次库。
 * 缺键 / NULL 都进表里记成 `null`，由 `引用行` 统一说缺口（材料被删时 fileName/path
 * 已经是 null，正文也给不出）。
 */
async function 读原文表(
  ctx: 工具上下文,
  引用们: readonly 引用视图[],
): Promise<Map<string, string | null>> {
  const 表 = new Map<string, string | null>()
  const ids = [...new Set(引用们.map((条) => 条.materialId))]
  if (ids.length === 0) return 表
  const rows = rowsOf(
    await ctx.db.execute(sql`
      select id, text_content from auth.case_material
       where project_id = ${ctx.身份.projectId} and id ${id属于(ids)}
    `),
  )
  for (const 行 of rows) 表.set(String(行.id), typeof 行.text_content === "string" ? 行.text_content : null)
  return 表
}

/**
 * 引用的 `原文切片`：按 locator 的 `[start, end)` 从材料正文切，`trim()` 后原样回显。
 *
 * - locator 不是 `{start,end}` ⇒ `null`（`case_citation.locator` 也可以是行级定位，那不是原文区间）；
 * - 材料没有正文（xlsx 等）⇒ `null` + 缺口；同一份材料只说一次；
 * - `end` 越过正文长度 ⇒ 切到末尾并在缺口里明说（夹住，不静默）。
 *
 * 切片逻辑**只此一份**：两个分支都经 `引用行`（`#002-06`）。
 */
function 切原文(
  条: 引用视图,
  原文表: ReadonlyMap<string, string | null>,
  缺口: string[],
  已说无正文: Set<string>,
  已说越界: Set<string>,
): string | null {
  if (!是切片定位(条.locator)) return null
  const 正文 = 原文表.get(条.materialId)
  if (正文 === undefined || 正文 === null) {
    if (!已说无正文.has(条.materialId)) {
      已说无正文.add(条.materialId)
      缺口.push("该材料没有原文正文，给不出原文切片")
    }
    return null
  }
  const { start, end } = 条.locator
  if (end > 正文.length) {
    if (!已说越界.has(条.materialId)) {
      已说越界.add(条.materialId)
      缺口.push("locator 超出原文长度，已夹到末尾")
    }
    return 正文.slice(start).trim()
  }
  return 正文.slice(start, end).trim()
}

/**
 * 计划 5 的 `引用视图`（camelCase）→ 本层的库列名口径 + `原文切片`。
 *
 * `row` 分支与 `entity/relation/event` 分支必须同形——模型不该因为出处挂在哪类事实上
 * 就换一套字段名。`原文切片` **永远给键**（`09` §3.4：字段缺席会被模型讲成「这条没有依据」），
 * 切不出时给 `null` 并把原因写进调用方传进来的 `缺口`。
 */
function 引用行(
  引用们: readonly 引用视图[],
  原文表: ReadonlyMap<string, string | null>,
  缺口: string[],
) {
  const 已说无正文 = new Set<string>()
  const 已说越界 = new Set<string>()
  return 引用们.map((条) => ({
    id: 条.id,
    material_id: 条.materialId,
    file_name: 条.fileName,
    path: 条.path,
    locator: 条.locator,
    extract_method: 条.extractMethod,
    confidence: 条.confidence,
    原文切片: 切原文(条, 原文表, 缺口, 已说无正文, 已说越界),
  }))
}

/**
 * 关系：按实体（id 或规范值）与类型过滤，时间窗按「区间有交集」判。
 *
 * 金额列是 `numeric(18,2)`，一律 `::text` 出库当字符串原样返回（`#002-01`：number 绑定 /
 * 读回的形态随驱动而变，还可能带浮点尾差）。
 */
export async function query_relations(
  ctx: 工具上下文,
  args: { 实体?: string; 类型?: string; 起?: number; 止?: number; 含已排除?: boolean; 限制?: number },
): Promise<工具结果> {
  校验时间窗(args)
  const 限制 = 归一化限制(args.限制)
  const 条件: SQL[] = [sql`r.project_id = ${ctx.身份.projectId}`]
  // 下一步建议要用**本次查询主体**的规范值：首条关系的 `from_value` 不保证是查询方
  // （查「乙」时首条可能是「甲→乙」），拿它当账户就是编户名（A3）。没给 `实体` 时
  // 根本不知道查询主体是谁，也就没有可汇总的账户 ⇒ `下一步` 留空。
  let 查询实体值: string | undefined
  // 空结果的原因要用**查询主体**的身份（类型 / id 集）判，解析结果留在这里（`关系空原因`）。
  let 查询实体: 实体解析 | undefined
  if (args.实体 !== undefined) {
    const 实体 = await 解析实体(ctx, args.实体, "实体")
    查询实体 = 实体
    查询实体值 = 实体.value
    // 按值解析时 `ids` 是同值所有类型行：旧「人」行上的关系不能因为纠正后的新行而消失。
    条件.push(sql`(r.from_id ${id属于(实体.ids)} or r.to_id ${id属于(实体.ids)})`)
  }
  const 身份表 =
    查询实体 === undefined
      ? new Map<string, 身份标注>()
      : await 读身份标注(ctx.db, ctx.身份.projectId, [
          { id: 查询实体.id, 类型: 查询实体.type, 值: 查询实体.value },
        ])
  const 身份们 = [...身份表.values()]
  const 主体称呼 = 查询实体 === undefined ? "" : 实体称呼(查询实体, args.实体 ?? "")
  const 后缀 = 身份后缀(身份们)
  if (args.类型 !== undefined) 条件.push(sql`r.type = ${args.类型}`)
  if (args.含已排除 !== true) {
    条件.push(sql`r.trust_state <> '已排除'`)
    // §9.1：「已排除」不只是关系自身的信任态，端点实体被排除时这条关系同样不该回到回答里。
    条件.push(sql`起.trust_state <> '已排除'`)
    条件.push(sql`终.trust_state <> '已排除'`)
  }
  // 「与窗口有交集」：最晚的一次不早于起，且最早的一次不晚于止。两端都缺时按 0 兜底，
  // 让「没有时间的关系」只在没有窗口约束时出现。
  if (args.起 !== undefined) 条件.push(sql`coalesce(r.last_at, r.first_at, 0) >= ${args.起}`)
  if (args.止 !== undefined) 条件.push(sql`coalesce(r.first_at, r.last_at, 0) <= ${args.止}`)
  const rows = await ctx.db.execute(sql`
    select r.id, r.from_id, r.to_id, r.type, r.first_at, r.last_at, r.precision,
           r.times, r.amount::text as amount, r.basis, r.source_kind, r.trust_state,
           起.canonical_value as from_value, 终.canonical_value as to_value
      from auth.case_relation r
      join auth.case_entity 起 on 起.project_id = r.project_id and 起.id = r.from_id
      join auth.case_entity 终 on 终.project_id = r.project_id and 终.id = r.to_id
     where ${sql.join(条件, sql` and `)}
     order by r.last_at desc nulls last, r.first_at desc nulls last, r.id asc
     limit ${限制}
  `)
  const 数据 = rowsOf(rows).map((行) => ({
    id: 行.id as string,
    from_id: 行.from_id as string,
    to_id: 行.to_id as string,
    type: 行.type as string,
    first_at: 行.first_at as number | null,
    last_at: 行.last_at as number | null,
    precision: 行.precision as string | null,
    times: 行.times as number | null,
    amount: 行.amount as string | null,
    basis: 行.basis as string | null,
    source_kind: 行.source_kind as string,
    trust_state: 行.trust_state as string,
    from_value: 行.from_value as string | null,
    to_value: 行.to_value as string | null,
  }))
  const 空 = 数据为空(数据)
  // 没给 `实体` 时不知道查询主体是谁，没有可判的身份 ⇒ 兜底；给了才按 `关系空原因` 判。
  // 未解析份数随空原因一并带回（同一份证据），不为了报缺口再查一次库。
  const 空判定 = !空
    ? undefined
    : 查询实体 === undefined
      ? { 空原因: "无匹配行" as 空原因值, 未解析材料数: await 未解析材料数(ctx) }
      : await 关系空原因(ctx, 查询实体, args.类型)
  const 缺口 = 截断缺口(args.限制, 限制, 数据.length)
  // 事实列表按事实各列一条（human 与机器行都在）；去重发生在汇总/对手方。
  // 不说清，模型会拿本列表的条数去对汇总的笔数（#006-29：口径要写在结果里）。
  if (args.类型 === undefined || args.类型 === "转账")
    缺口.push("同一笔转账可能同时有人工关系与流水机器关系两条；汇总与对手方已去重，本列表按事实各列一条")
  // R-W：只要项目内还有未解析材料，空结果就要在缺口里说清（命中哪一条空原因都一样）。
  if (空判定 !== undefined && 空判定.未解析材料数 > 0) 缺口.push(未翻译缺口(空判定.未解析材料数))
  const 对方数 = new Set(数据.flatMap((行) => [String(行.from_id), String(行.to_id)])).size
  return {
    摘要: 空
      ? // 关系类判定没有第 4 条：还有未解析材料时落 `无匹配行`，摘要也只能限定在
        // 「已解析材料」里——否则与同一信封里的「N 份材料尚未解析」缺口自相矛盾
        // （`09` §5.2 纪律 2）。份数从 `空判定` 拿，不另查库（`#002-06`）。
        (空判定?.未解析材料数 ?? 0) > 0
        ? `${args.实体 ? 主体称呼 : ""}按现有已解析材料没有命中（还有 ${空判定?.未解析材料数} 份材料尚未解析）${后缀}`
        : `没有关系命中${args.实体 ? `（实体${主体称呼}）` : ""}${后缀}`
      : `${数据.length} 条关系${args.实体 ? `（实体${主体称呼}）` : ""}，涉及 ${对方数} 个端点${后缀}`,
    数据,
    口径:
      "关系按实体（先按 id、再按规范值解析；规范值跨类型可重名时取最新创建的一行，同创建时间再按 type 升序、id 升序取第一条；" +
      "按规范值查询时合并同值多行的关系）与类型过滤；" +
      "时间窗按「与窗口有交集」判定；默认不含「已排除」的关系及其端点实体；金额为 numeric 字符串，勿自行转浮点；" +
      "时间以规范值（UTC+8）比较，按各自精度标注。" + 身份口径,
    缺口,
    空原因: 空判定?.空原因 ?? null,
    出处: 数据.slice(0, 3).map((行) => ({
      事实: `关系 ${String(行.from_value)}→${String(行.to_value)}，${行.times == null ? "次数未知" : `${String(行.times)} 次`}`,
      代表: String(行.id),
      可下钻: "get_citation",
    })),
    // `aggregate_money` 的 `账户` 必填：空结果时没有可填的端点，给不出可执行的建议就不给；
    // 非空时也只填**查询主体**的规范值（`查询实体值`），不拿首条关系的 `from_value` 冒充。
    下一步:
      空 || 查询实体值 === undefined
        ? []
        : [
            {
              工具: "aggregate_money",
              参数: { 账户: 查询实体值 },
              为什么: "按这个账户汇总进出金额（关系可进一步聚合）",
            },
          ],
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
  }
}

/**
 * 「事件是否涉及该实体」的唯一出处（10 §6.2 / 11 §3.1，`#002-06`）。
 *
 * 判据已经收进 `case-party.事件归属条件`：参与者表（本人 / 正向代表 / 反向对齐者）
 * ∪ `participants` 文本回退（值集含实体自己、正向代表与反向对齐者的规范值与别名）。
 * 这里只做上下文到库参数的委托——不要再抄一份条件，那正是本期要消掉的双份前提。
 */
export function 事件参与者条件(ctx: 工具上下文, 实体: 实体解析): SQL {
  return 事件归属条件(ctx.身份.projectId, 实体.id)
}

/**
 * 参与者摘要的唯一出处（11 §7.1）。
 *
 * - `值`：`participants text[]` 里的规范值，剔除「已排除」实体的规范值（`query_events` 用）；
 * - `摘要`：参与者表的 `角色：规范值`（剔除已排除实体），再追加**未被任何已解析行覆盖**的
 *   文本值 `参与者：<值>`（`entity_id = null` 的掩码 / 未解析参与者；`query_timeline` 用）。
 *   旧实现只要表里有行就整份丢掉文本回退 ⇒ 掩码对手在时间线 / 探索里消失，而 `query_events`
 *   仍看得见（两个读口各写一遍迟早漂，`#002-06`）。
 *
 * 两个读口各写一遍迟早漂（`#002-06`）：此前 `query_events` 剔排除、`query_timeline` 不剔。
 */
async function 参与者视图(
  ctx: 工具上下文,
  行们: readonly { readonly id: string; readonly participants: readonly string[] }[],
  含已排除: boolean,
): Promise<Map<string, { 值: string[]; 摘要: string[] }>> {
  const 结果 = new Map<string, { 值: string[]; 摘要: string[] }>()
  if (行们.length === 0) return 结果
  const ids = 行们.map((行) => 行.id)
  // 剔除值的唯一出处是 `case-party.已排除规范值`（`#002-06`）；本函数只用它，不再自抄一遍 SQL。
  const 已排除值 = 含已排除 ? new Set<string>() : await 已排除规范值(ctx.db, ctx.身份.projectId)
  const 摘要表 = new Map<string, string[]>()
  const 已解析值 = new Map<string, Set<string>>()
  const 表行们 = rowsOf(
    await ctx.db.execute(sql`
      select p.event_id, p.role, e.canonical_value as value, array_to_json(e.aliases)::text as aliases
        from auth.case_event_participant p
        join auth.case_entity e on e.project_id = p.project_id and e.id = p.entity_id
       where p.project_id = ${ctx.身份.projectId} and p.event_id = any(${文本数组(ids)})
         ${含已排除 ? sql`` : sql`and e.trust_state <> '已排除'`}
       order by p.event_id asc, p.ordinal asc
    `),
  )
  for (const 行 of 表行们) {
    const id = String(行.event_id)
    const 项 = `${String(行.role)}：${String(行.value)}`
    const 列 = 摘要表.get(id)
    if (列 === undefined) 摘要表.set(id, [项])
    else 列.push(项)
    // 覆盖集 = 规范值 ∪ 别名：合并 / 改名后参与者行改指幸存者、文本值不变
    // （`case-merge.ts:216-219`、`:227,233`），旧规范值只进 `aliases`。
    // 只比规范值会让同一参与者再以 `参与者：旧名` 出现一次。
    const 覆盖 = 已解析值.get(id) ?? new Set<string>()
    if (!已解析值.has(id)) 已解析值.set(id, 覆盖)
    覆盖.add(String(行.value))
    for (const 别名 of 解JSON<string[]>(行.aliases, [])) 覆盖.add(别名)
  }
  for (const 行 of 行们) {
    const 值 = 行.participants.filter((项) => !已排除值.has(项))
    // 参与者表行在前（按 ordinal）；未被任何已解析行覆盖的文本值（`entity_id = null` 的
    // 掩码/未解析参与者）追加为 `参与者：<值>`，不许因为它们「有兄弟行」就整份丢掉。
    const 覆盖 = 已解析值.get(行.id) ?? new Set<string>()
    const 摘要 = [
      ...(摘要表.get(行.id) ?? []),
      ...值.filter((项) => !覆盖.has(项)).map((项) => `参与者：${项}`),
    ]
    结果.set(行.id, { 值, 摘要 })
  }
  return 结果
}

/** 事件：按类型与参与实体过滤，时间按 `occurred_at` 闭区间。 */
export async function query_events(
  ctx: 工具上下文,
  args: {
    起?: number
    止?: number
    类型?: string
    参与实体?: string
    地点?: string
    用途?: string
    含已排除?: boolean
    含未验证?: boolean
    限制?: number
  },
): Promise<工具结果> {
  // 时间窗校验先于地点拒答：反向窗口本身就是坏入参，若先回「能力未就绪」，下一步会带着
  // 这组起止重跑并立即抛 `bad_input`，等于建议一个跑不通的查询。
  校验时间窗(args)
  // 用途是受控词表：类名写错、或传了但只给空串，都必须当场拒，不能静默返回全量事件
  // （`01` §3.11.4「类名必须在枚举内」）。放在取数之前：静默忽略等于把「类名写错 / 漏填」
  // 答成「确实没有这类事件」（`#004-09` 门在副作用之前）。
  // 空串当「没传」是 fail-open：用户会拿到全量事件并以为已按用途过滤。校验后的规范值
  // （trim 过）同时用于过滤与补判分支（`#002-06`：同一前提只判一次）。
  const 用途 = args.用途?.trim()
  if (用途 !== undefined) {
    const 全部类: readonly string[] = [...一级类们, ...二级类们]
    if (用途 === "") throw new 工具错误("bad_input", `用途不能为空；可用：${全部类.join("、")}`)
    if (!全部类.includes(用途))
      throw new 工具错误("bad_input", `不认识的用途：${用途}；可用：${全部类.join("、")}`)
  }
  // `09` §4.5 / D5：事件表没有地点维度，`地点` 只可能出现在摘要文本里。
  // **在取数之前**明确拒答 `能力未就绪`：静默忽略会让「某地点某周发生了什么」
  // 变成「这周所有事件」，是比报错更危险的答非所问。
  if (args.地点 !== undefined && args.地点 !== "") {
    const 参数: Record<string, unknown> = {}
    if (args.起 !== undefined) 参数.起 = args.起
    if (args.止 !== undefined) 参数.止 = args.止
    return {
      摘要: `按地点检索事件尚未支持：事件表没有地点维度，无法按「${args.地点}」这类地点过滤`,
      数据: null,
      口径: "事件只按类型、参与实体与时间过滤；材料里没有地点字段，`地点` 参数不参与取数",
      缺口: ["事件表没有地点维度：地点只可能出现在事件摘要文本里，不能当作过滤条件"],
      空原因: "能力未就绪",
      出处: [],
      下一步: [{ 工具: "query_events", 参数, 为什么: "先按时间窗取事件，再在摘要里人工看地点" }],
    }
  }
  const 限制 = 归一化限制(args.限制)
  const 条件: SQL[] = [sql`project_id = ${ctx.身份.projectId}`]
  if (args.类型 !== undefined) 条件.push(sql`type = ${args.类型}`)
  // 一级与二级同列判断：`purpose` 存最具体类、`purpose_l1` 存一级，两者取或即可同时支持。
  if (用途 !== undefined) 条件.push(sql`(purpose = ${用途} or purpose_l1 = ${用途})`)
  if (args.含已排除 !== true) 条件.push(sql`trust_state <> '已排除'`)
  const 可见 = 模板可见条件(args.含未验证)
  if (可见 !== undefined) 条件.push(可见)
  if (args.起 !== undefined) 条件.push(sql`occurred_at is not null and occurred_at >= ${args.起}`)
  if (args.止 !== undefined) 条件.push(sql`occurred_at is not null and occurred_at <= ${args.止}`)
  let 参与实体解析: 实体解析 | undefined
  if (args.参与实体 !== undefined) {
    参与实体解析 = await 解析实体(ctx, args.参与实体, "参与实体")
    // 「事件是否涉及该实体」只有一处定义（`事件参与者条件`）：参与者表（本人 / 正向对齐代表 /
    // 唯一户名对齐到本账户的人或组织）∪ `participants` 文本回退（规范值 ∪ 别名）。
    // `participants` 存的是**实体规范值**、不是 id（`case-extract.ts:433` 写 `canonicalValue`），
    // 比 id 会让过滤在生产数据上恒空、静默返回 []（`#006-11`）。
    条件.push(事件参与者条件(ctx, 参与实体解析))
  }
  const rows = await ctx.db.execute(sql`
    select id, type, occurred_at, occurred_raw, precision, time_type,
           array_to_json(participants)::text as participants, summary, trust_state,
           purpose, purpose_l1, purpose_basis::text as purpose_basis
      from auth.case_event
     where ${sql.join(条件, sql` and `)}
     order by occurred_at desc nulls last, id asc
     limit ${限制}
  `)
  const 数据 = rowsOf(rows).map((行) => ({
    id: 行.id as string,
    type: 行.type as string,
    occurred_at: 行.occurred_at as number | null,
    occurred_raw: 行.occurred_raw as string | null,
    precision: 行.precision as string | null,
    time_type: 行.time_type as string | null,
    participants: 解JSON<string[]>(行.participants, []),
    summary: 行.summary as string | null,
    trust_state: 行.trust_state as string,
    purpose: 行.purpose as string | null,
    purpose_l1: 行.purpose_l1 as string | null,
    // jsonb 一律以文本出库再解析（见 `解JSON` 注释）：裸选读回形状随驱动而变，测试与生产会不一致。
    purpose_basis: 解JSON<Record<string, unknown> | null>(行.purpose_basis, null),
  }))
  const 视图 = await 参与者视图(
    ctx,
    数据.map((行) => ({ id: 行.id, participants: 行.participants })),
    args.含已排除 === true,
  )
  const 数据带参与者 = 数据.map((行) => ({ ...行, participants: 视图.get(行.id)?.值 ?? [] }))
  const 身份们 =
    参与实体解析 === undefined
      ? []
      : [
          ...(
            await 读身份标注(ctx.db, ctx.身份.projectId, [
              { id: 参与实体解析.id, 类型: 参与实体解析.type, 值: 参与实体解析.value },
            ])
          ).values(),
        ]
  const 后缀 = 身份后缀(身份们)
  const 空 = 数据为空(数据)
  // 用途参数命中 0 条时，要区分「确实没有这类」与「这批数据还没判过用途」——
  // 后者回「无匹配行」等于告诉民警「没有加油消费」，比报错更危险（`09` §4.2 空原因口径）。
  // 放在主结果组装之前：一旦判为未结构化，摘要 / 下一步都要换成可执行的补判动作。
  if (空 && 用途 !== undefined) {
    const 未判 = rowsOf(
      await ctx.db.execute(sql`
        select count(*)::int as n from auth.case_event
         where project_id = ${ctx.身份.projectId} and purpose is null
           and trust_state <> '已排除'
           ${可见 === undefined ? sql`` : sql`and ${可见}`}
      `),
    )
    const 未判数 = Number(未判[0]?.n)
    if (未判数 > 0) {
      // `工具结果` 的每个键只出现一次；`空原因` 必须是 `空原因枚举` 里的值（case-envelope.ts:53）。
      return {
        摘要: `本项目有 ${未判数} 个事件还没有用途判定，无法确认「${用途}」是否为空`,
        // 与「无匹配行」同形：空结果给空数组而不是 null（简报的用例按 `[]` 钉住；两者都过信封校验）。
        数据: [],
        口径: "用途在入库时判定；没有判过的卡片不参与用途过滤",
        缺口: [`${未判数} 个事件缺 purpose：多为本次升级之前入库的材料`],
        空原因: "用途未结构化",
        出处: [],
        下一步: [
          {
            工具: "search_materials",
            参数: {},
            为什么: "对材料右键「重新解析」即可按当前词表补判用途",
          },
        ],
      }
    }
  }
  // 取数按 `occurred_at desc` 排序：`数据带参与者[0]` 才是最近的一个（末尾是最早的）。
  const 最近 = 数据带参与者[0]
  return {
    摘要: 空
      ? `时间窗内没有事件${args.类型 ? `（类型=${args.类型}）` : ""}${后缀}`
      : `${数据带参与者.length} 个事件${args.类型 ? `（类型=${args.类型}）` : ""}，最近一个是「${String(最近!.summary ?? 最近!.type)}」${后缀}`,
    数据: 数据带参与者,
    口径:
      "事件按类型与参与实体（先按 id、再按规范值解析成实体规范值；规范值跨类型可重名时取最新创建的一行，" +
      "同创建时间再按 type 升序、id 升序取第一条）过滤；参与实体按事件归属判定：参与者表命中本人、" +
      "正向对齐代表，或唯一户名对齐到本账户的人/组织；或 participants 文本回退命中归属值集（规范值 ∪ 别名）；" +
      "时间按 occurred_at 闭区间；默认不含「已排除」的事件，默认不含未验证模板产出的卡片（含未验证=true 才含）；" +
      "participants 里「已排除」实体的规范值也一并剔除；时间以规范值（UTC+8）比较，按各自精度标注。" +
      "用途按 purpose（最具体类）或 purpose_l1（一级）匹配；均来自入库期判定，不参与文本扫描。" +
      身份口径,
    缺口: 截断缺口(args.限制, 限制, 数据带参与者.length),
    空原因: 空 ? "无匹配行" : null,
    出处: 数据带参与者.slice(0, 3).map((行) => ({
      事实: `事件「${String(行.type)}」@${String(行.occurred_raw ?? 行.occurred_at ?? "时间缺失")}`,
      代表: String(行.id),
      可下钻: "get_citation",
    })),
    // `get_citation` 的 `事实类型` / `事实id` 必填：没有事件可抽验时给不出可执行建议，直接不给。
    下一步: 空
      ? []
      : [
          {
            工具: "get_citation",
            参数: { 事实类型: "event", 事实id: String(最近!.id) },
            为什么: "抽验一条事件的原文与出处",
          },
        ],
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
  }
}

/** 文本列：驱动回的不是字符串就当缺失（`String(unknown)` 会把对象串成 `[object Object]`）。 */
function 文本(值: unknown): string | null {
  return typeof 值 === "string" ? 值 : null
}

/**
 * 时间线（09 §4.3 / 10 §6.3）：某实体或某地点的事件，按 `(occurred_at, id)` **升序**游标翻页。
 *
 * 空原因四拆（顺序即优先级）：
 * 1. `地点` 分支 ⇒ `能力未就绪`（事件表没有地点维度，先拒答）；
 * 2. 该实体全期 0 个事件 ⇒ `对象未登记`（不是「没有事件」——对象根本不在事件里）；
 * 3. 有事件但全部缺时间 ⇒ `时间全部缺失`；
 * 4. 其余（有时间事件但窗口内 0 条）⇒ `无事件`。
 *
 * 查询预算：规范值命中 ≤8、户名别名路径 ≤9（解析实体多一次 `解析户名`）。
 * 账：解析 1（别名 +1）+ 事件 1 + 统计 1 + 参与者 2（参与者表 + 已排除值）+ 出处 1 + 读身份标注 2。
 * 参与者也走 `事件参与者条件`（基 1 归属：参与者表的本人 / 正向对齐代表 / 反向对齐者，
 * 加 `participants` 文本回退的规范值 ∪ 别名），所以按人能看到其唯一户名账户的流水事件。
 */
export async function query_timeline(
  ctx: 工具上下文,
  args: {
    实体?: string
    地点?: string
    起?: number
    止?: number
    类型?: string
    游标?: string
    含未验证?: boolean
    限制?: number
  },
): Promise<工具结果> {
  校验时间窗(args)
  if (args.实体 !== undefined && args.地点 !== undefined)
    throw new 工具错误("bad_input", "实体与地点只能给一个")
  if (args.地点 !== undefined && args.地点 !== "") {
    const 参数: Record<string, unknown> = {}
    if (args.起 !== undefined) 参数.起 = args.起
    if (args.止 !== undefined) 参数.止 = args.止
    return {
      摘要: `按地点查时间线尚未支持：事件表没有地点维度，无法按「${args.地点}」过滤`,
      数据: null,
      口径: "时间线只按实体、类型与时间过滤；材料里没有地点字段，`地点` 参数不参与取数",
      缺口: ["事件表没有地点维度：地点只可能出现在事件摘要文本里，不能当作过滤条件"],
      空原因: "能力未就绪",
      出处: [],
      下一步: [{ 工具: "query_events", 参数, 为什么: "先按时间窗取事件，再在摘要里人工看地点" }],
    }
  }
  if (args.实体 === undefined || args.实体 === "")
    throw new 工具错误("bad_input", "实体与地点必须给一个（本期地点只返回「能力未就绪」）")

  const 实体 = await 解析实体(ctx, args.实体, "实体")
  const 限制 = 归一化限制(args.限制)
  const 参与 = 事件参与者条件(ctx, 实体)
  const 类型条件 = args.类型 === undefined ? sql`` : sql`and type = ${args.类型}`
  // 统计与列表一起过滤：只过滤列表会让「列表空、统计说有事件」⇒ 空原因说胡话。
  const 可见 = 模板可见条件(args.含未验证)
  const 可见片段 = 可见 === undefined ? sql`` : sql`and ${可见}`

  let 游标: { t: number; id: string } | undefined
  if (args.游标 !== undefined) {
    let 解: Record<string, unknown>
    try {
      解 = 解码游标对象(args.游标)
    } catch {
      throw new 工具错误("bad_input", "游标不是本函数签发的形状（应原样回传上一页给出的续页游标）")
    }
    const { t, id } = 解
    if (typeof t !== "number" || !是int32(t) || typeof id !== "string" || id === "" || id.includes("\u0000"))
      throw new 工具错误("bad_input", "游标字段不全、类型不对或数值超出 integer 范围")
    游标 = { t, id }
  }

  const 窗: SQL[] = [sql`occurred_at is not null`]
  if (args.起 !== undefined) 窗.push(sql`occurred_at >= ${args.起}`)
  if (args.止 !== undefined) 窗.push(sql`occurred_at <= ${args.止}`)
  // 游标条件与排序一致：(occurred_at, id) 严格大于上一页最后一行。
  if (游标 !== undefined)
    窗.push(sql`(occurred_at > ${游标.t} or (occurred_at = ${游标.t} and id > ${游标.id}))`)

  const 行们 = rowsOf(
    await ctx.db.execute(sql`
      select id, type, occurred_at, occurred_raw, precision,
             array_to_json(participants)::text as participants, summary, trust_state
        from auth.case_event
       where project_id = ${ctx.身份.projectId} and trust_state <> '已排除'
         and ${参与} ${类型条件} ${可见片段}
         and ${sql.join(窗, sql` and `)}
       order by occurred_at asc, id asc
       limit ${限制 + 1}
    `),
  )
  const 本页 = 行们.slice(0, 限制)
  const 下一页游标 =
    行们.length > 限制 && 本页.length > 0
      ? 编码游标对象({ t: Number(本页[本页.length - 1].occurred_at), id: String(本页[本页.length - 1].id) })
      : null

  // 统计：全期事件数与「有时间」的事件数。窗口、游标、**类型**都不进——
  // 空原因是对象的属性（`09` §3.5：「对象未登记」= 实体不在事件参与者集合里）；
  // 若让 `类型` 参与，一个只有话单事件的实体查「转账」时间线会被误报成「对象未登记」。
  const 统计 = rowsOf(
    await ctx.db.execute(sql`
      select count(*)::int as 总数,
             count(*) filter (where occurred_at is not null)::int as 有时数
        from auth.case_event
       where project_id = ${ctx.身份.projectId} and trust_state <> '已排除'
         and ${参与} ${可见片段}
    `),
  )[0]
  const 总数 = Number(统计?.总数 ?? 0)
  const 有时数 = Number(统计?.有时数 ?? 0)
  const 缺时间条数 = 总数 - 有时数

  const 空 = 本页.length === 0
  const 空原因: 空原因值 | null = 空
    ? 总数 === 0
      ? "对象未登记"
      : 有时数 === 0
        ? "时间全部缺失"
        : "无事件"
    : null

  const ids = 本页.map((行) => String(行.id))
  const 视图 = await 参与者视图(
    ctx,
    本页.map((行) => ({ id: String(行.id), participants: 解JSON<string[]>(行.participants, []) })),
    false,
  )
  const 引用按事件 = 空 ? new Map<string, 引用视图[]>() : await 批量引用(ctx.db, ctx.身份.projectId, "event", ids)

  const 事件们 = 本页.map((行) => {
    const id = String(行.id)
    const 参与者 = 视图.get(id)?.摘要 ?? []
    const 引用 = 引用按事件.get(id)?.[0]
    return {
      id,
      类型: String(行.type),
      时间: Number(行.occurred_at),
      时间精度: 文本(行.precision),
      时间原文: 文本(行.occurred_raw),
      参与者,
      事件摘要: 文本(行.summary),
      信任态: String(行.trust_state),
      代表出处:
        引用 === undefined
          ? null
          : { 材料: 引用.fileName, 定位: 引用.locator },
    }
  })

  // 升序排列下 `事件们` 末尾是**本页最新**的一条；`下一步` 的 `query_rows` 建议以它为锚。
  const 末事件 = 事件们.length === 0 ? undefined : 事件们[事件们.length - 1]
  // `query_rows` 的 `材料` 是**材料 id**（`引用.materialId`），不是 `代表出处.材料`（那是文件名，
  // 给人看的）。传文件名会被 `query_rows` 判「材料未入库」。
  const 末引用 = 末事件 === undefined ? undefined : 引用按事件.get(末事件.id)?.[0]

  const 身份们 = [
    ...(
      await 读身份标注(ctx.db, ctx.身份.projectId, [
        { id: 实体.id, 类型: 实体.type, 值: 实体.value },
      ])
    ).values(),
  ]
  const 后缀 = 身份后缀(身份们)
  const 称呼 = 实体称呼(实体, args.实体)
  const 缺口 = [
    ...截断缺口(args.限制, 限制, 本页.length),
    `${限制} 条/页（时间升序）；游标只经本工具返回，不要自己造`,
  ]
  if (缺时间条数 > 0) 缺口.push(`${缺时间条数} 个事件没有时间，未进入时间线`)
  if (下一页游标 !== null) 缺口.push("还有下一页：把本页 `下一页游标` 原样传回 `游标`")
  // 游标越过了末页：事件都在游标之前。`空原因` 仍是 `无事件`（状态机不变），
  // 只说清「不是没有数据，是翻过了头」，免得把游标失效误读成对象没事件。
  if (空 && args.游标 !== undefined && 总数 > 0 && 有时数 > 0)
    缺口.push("游标之后没有更多事件（换第一页或更早的游标再翻）")

  return {
    摘要: 空
      ? 空原因 === "对象未登记"
        ? `${称呼}在事件里没有出现（对象存在但没有任何事件）${后缀}`
        : 空原因 === "时间全部缺失"
          ? `${称呼}有 ${总数} 个事件，但全都没有时间，排不出时间线${后缀}`
          : `${称呼}在给定时间窗内没有事件${后缀}`
      : `${称呼}的 ${事件们.length} 个事件（时间升序）${事件们[0].时间原文 ?? 事件们[0].类型} 起${后缀}`,
    数据: 空 ? null : { 事件们, 缺时间条数, 下一页游标 },
    口径:
      "事件按实体（先按 id、再按规范值解析）与事件归属过滤：参与者表命中本人 / 正向对齐代表 /" +
      "唯一户名对齐到本账户的人或组织，或 participants 文本回退命中归属值集（规范值 ∪ 别名）；" +
      "时间按 occurred_at 闭区间、升序排列；游标是 (occurred_at, id)；默认不含「已排除」事件；" +
      "时间为 UTC+8 规范值，精度按各自标注。" + 身份口径,
    缺口,
    空原因,
    出处: 空
      ? []
      : 事件们.slice(0, 3).map((行) => ({
          事实: `事件「${行.类型}」@${行.时间原文 ?? String(行.时间)}`,
          代表: 行.id,
          可下钻: "get_citation",
        })),
    下一步: 空
      ? []
      : [
          ...(下一页游标 === null
            ? []
            : [
                {
                  工具: "query_timeline",
                  参数: {
                    实体: args.实体,
                    ...(args.起 === undefined ? {} : { 起: args.起 }),
                    ...(args.止 === undefined ? {} : { 止: args.止 }),
                    ...(args.类型 === undefined ? {} : { 类型: args.类型 }),
                    游标: 下一页游标,
                  },
                  为什么: "继续看下一页（时间升序）",
                },
              ]),
          {
            工具: "get_citation",
            参数: { 事实类型: "event", 事实id: 事件们[0].id },
            为什么: "抽验时间线第一条事件的原文与出处",
          },
          // `09` §4.3 的下一步契约有两条：抽验（get_citation）与看该事件明细（query_rows）。
          // `材料` 取材料 **id**（`query_rows` 按 id 查，文件名会被判 `材料未入库`）；
          // 没有引用时不写这个键。
          ...(末事件 === undefined
            ? []
            : [
                {
                  工具: "query_rows",
                  参数: {
                    ...(末引用 === undefined ? {} : { 材料: 末引用.materialId }),
                    时间起: 末事件.时间,
                    时间止: 末事件.时间,
                  },
                  为什么: "看该事件的明细行",
                },
              ]),
        ],
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
  }
}

/**
 * 出处：`entity` / `relation` / `event` 直接复用计划 5 的只读出口 `事实详情`——它已经把
 * 引用与变更历史一并读回来；`row` 的明细行没有代理主键，按 `<material_id>#<sheet>#<row_no>` 的
 * **首/末 `#`** 解析（中间整段是工作表名，可含 `#`）后查行，再按规范化键取该行的引用。
 *
 * ⛔ 不要在这里自己写 SQL 查事实表：那是计划 5 的两个只读出口已经做完的事，
 * 抄第二份就是给「已排除是否可见」这根判据开第二个会漂的点（`LEARNINGS #005-04`）。
 */
export async function get_citation(
  ctx: 工具上下文,
  args: { 事实类型: "entity" | "relation" | "event" | "row"; 事实id: string },
): Promise<工具结果> {
  if (args.事实类型 === "row") {
    // 解析只有一份：`citation.ts` 的 `解析出处`（首 `#` 结束材料、末 `#` 开始行号，
    // 中间整段是工作表名，可含 `#`）。这里只负责「单行」与错误翻译。
    const 出 = 解析出处(args.事实id)
    // 区间写法（含 `12-12`）是「出处汇总」的用法，定位某一行只能是单行。
    // 判据看的是**写法**（`是区间`），不是 `起 === 末`：`12-12` 旧实现就拒，不能放宽。
    if (出 === null || 出.是区间) {
      throw new 工具错误("bad_input", `明细行 id 形状应为「材料#工作表#行号」，收到 ${args.事实id}`)
    }
    const 材料 = 出.材料
    const 工作表 = 出.工作表
    // 引用按**规范化键**查：`"…#Sheet1#02"` 能命中明细行，但原始的 `02` 不是库里 `fact_id` 的写法。
    const 规范键 = `${材料}#${工作表}#${出.起}`
    // 一行的读回／解码只有一处（`case-row-query.ts` 的 `读明细行`）。
    // 原来这里内联一份 SQL，等于给「金额读成字符串还是数字、extras 怎么解」开第二个出处（`#002-06`）。
    const 行 = await 读明细行(ctx.db, ctx.身份.projectId, {
      materialId: 材料,
      sheet: 工作表,
      rowNo: 出.起,
    })
    if (行 === undefined) throw new 工具错误("not_found", `本项目里没有这条明细行：${args.事实id}`)
    // `引用们` 的第三参类型是 `留痕类型`（entity/relation/event），但 `case_citation.fact_type`
    // 的库约束也允许 `row`——计划 5 的单条事实详情只服务三类事实，没把 row 收进类型。
    // SQL 按字符串比较、不依赖这个类型，所以只在调用点摊开，不复制第二份引用查询。
    const { 行们: 引用 } = await 引用们(ctx.db, ctx.身份.projectId, "row" as unknown as 留痕类型, 规范键)
    // `case_citation.fact_type='row'` 今天**没有生产写入者**（`case-ingest.ts` 只写
    // entity/relation/event 三处；测试里的 row 引用是手工种的）。查不到就如实说，
    // 别让模型以为「没有出处」等于「这行没有依据」。
    const 缺口: string[] = []
    if (引用.length === 0) {
      缺口.push("明细行引用尚未在生产写入，查不到时只能按 material/sheet/row_no 定位")
    }
    // 材料定位只取 `case_material.path`（入队写的就是项目内文件名）；材料行没了就不编。
    const 材料行 = await getMaterial(ctx.db, ctx.身份.projectId, 材料)
    if (材料行 === undefined) 缺口.push("材料已不在本项目的材料表里，给不出材料定位")
    const 原文表 = await 读原文表(ctx, 引用)
    return {
      摘要: `明细行原文：${材料}#${工作表}#${出.起}`,
      数据: {
        材料定位:
          材料行 === undefined ? null : { path: 材料行.path, sheet: 工作表, rowNo: 出.起 },
        明细行: {
          project_id: 行.projectId,
          material_id: 行.materialId,
          sheet: 行.sheet,
          row_no: 行.rowNo,
          caller: 行.caller,
          callee: 行.callee,
          started_at: 行.startedAt,
          started_raw: 行.startedRaw,
          precision: 行.precision,
          time_type: 行.timeType,
          duration_sec: 行.durationSec,
          amount: 行.amount,
          balance: 行.balance,
          counterparty: 行.counterparty,
          counterparty_name: 行.counterpartyName,
          owner_account: 行.ownerAccount,
          direction: 行.direction,
          // 币种列（snake_case 与其他列一致）：漏掉它时 USD 行只回金额，等于把外币当人民币
          // 展示。这是 `行视图` 已有的判据，手工投影必须同步（`#002-06`）。
          currency: 行.currency,
          // 保持原有默认：库里 `extras` 是 NOT NULL DEFAULT '{}'，读不到时仍给 `{}` 而不是 null
          // （`09` §3.4 的老规矩：字段缺席会让模型把「没有备注」讲成「这行没信息」）。
          extras: 行.extras ?? {},
        },
        引用: 引用行(引用, 原文表, 缺口),
      },
      口径:
        "明细行按「材料#工作表#行号」解析；`引用` 为库列名；`材料定位` 取 `case_material.path`，" +
        "`原文切片` 按引用 locator 的 `{start,end}` 从材料正文切出（切不出为 null）。",
      缺口,
      // 查不到抛 not_found ⇒ 这个分支的数据永不为空，`空原因` 恒 null。
      空原因: null,
      出处: [{ 事实: `明细行定位 ${材料}#${工作表}#${出.起}`, 代表: `${材料}#${工作表}#${出.起}`, 可下钻: null }],
      下一步: [{ 工具: "query_rows", 参数: { 材料 }, 为什么: "在同一份材料里按时间或账户继续翻明细" }],
    }
  }
  const 事实 = await 事实详情(ctx.db, {
    projectId: ctx.身份.projectId,
    type: args.事实类型,
    id: args.事实id,
    includeExcluded: true,
  })
  if (事实 === undefined) throw new 工具错误("not_found", `本项目里没有这条${args.事实类型}：${args.事实id}`)
  const { citations, changes, ...本体 } = 事实
  // 事实本身存在 ⇒ 数据非空，`空原因` 恒 null；「一条引用都没有」是缺口，不是空。
  const 缺口: string[] = citations.length === 0 ? ["该事实暂无引用记录"] : []
  const 原文表 = await 读原文表(ctx, citations)
  return {
    摘要: `${args.事实类型} 引用详情：${args.事实id}`,
    数据: { 事实: 本体, 引用: 引用行(citations, 原文表, 缺口), 变更历史: changes },
    口径:
      "`事实` 与 `变更历史` 沿用仓内只读出口的字段名，`引用` 为库列名；" +
      "`原文切片` 按引用 locator 的 `{start,end}` 从材料正文切出（切不出为 null）。",
    缺口,
    空原因: null,
    出处: [{ 事实: `${args.事实类型} ${args.事实id}`, 代表: args.事实id, 可下钻: null }],
    下一步: [],
  }
}

/**
 * 明细回溯（`09` §4.4）。只读 `case_fact_row`，不写 `case_citation`（`01` §7.11）。
 *
 * 契约唯一来源是 `09` §4.4；入参校验与分页语义**全部**在内核 `查明细行`（`01` P1）。
 * 这里做三件事：把 `明细入参错误` 折成工具的 `bad_input`（其余异常原样抛，交给 server
 * 折 `tool_failed`）；把内核返回的五个字段映射成七字段；单页超 30 KB 时按字节预算退让、
 * 用更小的 `限制` **重取同一页**（游标因此落在真正交付的最后一行，见函数内注释）。
 * **不重写一遍条件判断**——同一判据开第二个出处，迟早漂成「工具说不匹配、内核说匹配」（`#002-06`）。
 */
export async function query_rows(
  ctx: 工具上下文,
  args: {
    材料?: string
    账户?: string
    方向?: "收" | "付"
    金额起?: string
    金额止?: string
    时间起?: number
    时间止?: number
    游标?: string
    限制?: number
  },
): Promise<工具结果> {
  const 取页 = async (限制?: number): Promise<明细查询结果> => {
    try {
      return await 查明细行(ctx.db, {
        projectId: ctx.身份.projectId,
        ...args,
        ...(限制 === undefined ? {} : { 限制 }),
      })
    } catch (错) {
      // 入参错了不是「没数据」：折成 bad_input 让模型改参数，别退化成空结果。
      if (错 instanceof 明细入参错误) throw new 工具错误("bad_input", 错.message)
      throw 错
    }
  }

  let 结果 = await 取页(args.限制)
  let 行们 = 结果.数据.行们

  // 一页有多大，由工具自己按 §3.4 的字节预算决定（服务端截断从此只作兜底）。
  //
  // 为什么不能交给服务端截：服务端截断在工具写完 摘要 / 出处 / 下一步 **之后**，而续页游标
  // 是内核按**未截断的页尾**签发的。整页超 30 KB 时，被服务端截掉的那些行用游标永远取不回来
  // （第 N+1..50 行永久跳过），摘要里的行数也与交付不符。退让后**重取同一页**，游标就落在
  // 真正交付的最后一行。
  let 字节退让 = 0 // 0 = 未因字节退让；>0 = 实际交付的前 k 行
  let 原请求行数 = 0
  if (结果.空原因 === null && 序列化字节(行们) > 数据预算字节) {
    原请求行数 = 行们.length
    // 行大小不均，二分要额外调用；线性从 len-1 往下退（纯内存测量，不打库）。
    let k = Math.max(原请求行数 - 1, 1)
    while (k > 1 && 序列化字节(行们.slice(0, k)) > 数据预算字节) k--
    // 「连首行都装不下」不在这里补缺口：服务端 30 KB 兜底会写「首条记录自身即超限」，
    // 游标仍按第 1 行签出（下一行从第 2 行开始，不漏）。
    if (序列化字节(行们.slice(0, k)) <= 数据预算字节) 字节退让 = k
    结果 = await 取页(字节退让 === 0 ? 1 : 字节退让)
    行们 = 结果.数据.行们
  }
  const 缺口 =
    字节退让 === 0
      ? 结果.缺口
      : [
          ...结果.缺口,
          `本页按 30 KB 上限只取前 ${字节退让} 行（原请求 ${原请求行数} 行），其余可用「下一页游标」继续取`,
        ]
  // ⚠️ `数据` 必须是**行数组**，不能包成 `{ 行们, 下一页游标 }`：
  // R5 的「空 = null 或长度 0 的数组」只有数组判得出来；对象会让七字段镜像校验与
  // 30 KB 截断双双失效（对象永不为空、截断只处理数组）。游标只经 `下一步` 交给模型。
  const 下一页游标 = 结果.数据.下一页游标
  // `09` §4.5 第 2 条（裁定 A）：外币行不进合计。明细行照常返回（带 `币种`），
  // 缺口里写明**本页**有多少行非人民币未计入——分页时不能声称全库只有这些外币行。
  //
  // 「全是外币」的空原因只在**一整次结果都看得见**时给：没有进来时的游标、也没有下一页，
  // 否则把「本页恰好全外币」说成「外币行全部未计入」，是在声称一个没检查过的结论。
  // 命中时 `数据: []`，满足「`空原因` 非空 ⇒ `数据` 为空」的七字段不变量。
  const 非人民币行数 = 行们.filter((行) => 行.币种 !== "CNY").length
  const 全外币 =
    结果.空原因 === null &&
    行们.length > 0 &&
    非人民币行数 === 行们.length &&
    args.游标 === undefined &&
    下一页游标 === null
  const 空原因: 空原因值 | null = 全外币 ? "外币行全部未计入" : 结果.空原因
  if (全外币) 行们 = []
  const 本页缺口 = 非人民币行数 > 0 ? [...缺口, `本页 ${非人民币行数} 行非人民币未计入`] : 缺口
  const 空 = 空原因 !== null
  return {
    摘要: 空
      ? // 取**最后一条**缺口：内核先推截断提示（「请求的 N 行超过上限」，`case-row-query.ts:350`），
        // 再推真正的空原因细节（`360` / `369`）——首条在两者同时成立时是截断提示，不是真因。
        `没取到明细：${空原因}${本页缺口.length > 0 ? `（${本页缺口[本页缺口.length - 1]!}）` : ""}`
      : `取到 ${行们.length} 行明细${args.材料 ? `（材料 ${args.材料}）` : ""}${args.账户 ? `（账户 ${args.账户}）` : ""}${下一页游标 ? "，还有下一页" : ""}`,
    // 空结果就是 `[]`，与 `空原因` 非 null 天然一致（`09` §4.4 补白的镜像）。
    数据: 行们,
    口径: 结果.口径,
    缺口: 本页缺口,
    空原因,
    出处: 行们.slice(0, 5).map((行) => ({
      事实: [
        `明细行 ${行.时间原文 ?? (行.时间 === null ? "时间缺失" : String(行.时间))}`,
        行.金额,
        行.方向,
      ]
        .filter((段): 段 is string => typeof 段 === "string" && 段 !== "")
        .join(" "),
      // 行级定位就是主键 `材料#工作表#行号`：内核的 `定位` 字段是这串的唯一出处
      // （工作表名可含 `#`，不要在这里按 `#` 重新拼一遍）。
      代表: 行.定位,
      可下钻: "get_citation",
    })),
    下一步: 空
      ? [{ 工具: "search_materials", 参数: {}, 为什么: "确认材料名与解析状态；未解析的材料要先解析入库" }]
      : [
          {
            工具: "get_citation",
            // `get_citation` 的 `事实类型` / `事实id` 必填：行级定位就是 row 分支的 `事实id`。
            参数: { 事实类型: "row", 事实id: 行们[0]!.定位 },
            为什么: "抽验一行的原文与备注",
          },
          ...(下一页游标 === null
            ? []
            : [
                {
                  工具: "query_rows",
                  // `数据` 里不放游标（见上），这里是模型拿到续页游标的**唯一**出口。
                  // 参数能直接喂回：材料 / 账户 / 区间照原样带，游标用内核签发的那串
                  // （`...args` 里若有旧游标，被后面的赋值覆盖）。
                  参数: { ...args, 游标: 下一页游标 },
                  为什么: "还有下一页明细",
                },
              ]),
        ],
  }
}

/** 三个块的默认上界（没有 `限制` 参数，写在 SQL 里；对手方上限可被 `选项.对手方上限` 覆盖）。 */
const 默认对手方上限 = 10
const 余额行上限 = 200
const 每侧关系上限 = 500
const 共同时空上限 = 50

/**
 * `aggregate_money` 的余额走势截断缺口（唯一出处，`#002-06`）。
 *
 * `money_flow` 不交付余额走势，必须把这条与本工具无关的上游缺口裁掉；裁剪不许靠字面
 * 子串（文案一改就静默失效，无关缺口又被透传），所以文案与判据都收在这里。
 */
export const 余额走势截断缺口 = "余额只按精确匹配取明细行，未做模糊匹配；人民币余额行超过 200 行截断"

/** 该缺口句是否就是余额走势截断（`money_flow` 裁剪上游缺口用）。 */
export function 是余额走势缺口(句: string): boolean {
  return 句 === 余额走势截断缺口
}

/**
 * 资金聚合：汇总 / 对手方 / 余额走势三块，**每块的口径与缺口随结果一起返回**。
 *
 * 账户先解析成实体（`解析实体` 给 `{ id, value }`）：
 * - 关系类（汇总、对手方）比 `from_id` / `to_id`，用 `id`；
 * - 明细行（余额走势）比 `counterparty` / `counterparty_name` / `owner_account` / `caller` /
 *   `callee`，用 `value`——
 *   明细行里存的是实体**规范值**，不是 id（Task 3 复审的 Critical：按 id 比在生产恒空）。
 *
 * 金额与余额一律 `::text` 出库当字符串：`numeric` 的读回形状随驱动而变，`::text` 两个驱动
 * 拿到的是同一串（并保留列的小数位，`"100.00"` 不会变成 `100`）。
 */
export async function aggregate_money(
  ctx: 工具上下文,
  args: { 账户: string; 起?: number; 止?: number },
  /**
   * **内部选项，不暴露给 MCP 入参**（内部工具调用方：页面路由与 `money_flow`）：
   * - `对手id`：把「另一端 ∈ 该实体的归属实体集」推进汇总 / 对手方条件，四块同源；
   * - `含首末`：对手方行附带 `首` / `末`（默认输出逐字不变）；
   * - `含账户汇总`：`数据` 里额外回一份**未按对手过滤**的汇总，供读端区分「账户本身没有
   *   往来」与「只是与所选对手没有往来」（多查 1 次；默认输出逐字不变）。
   */
  选项: {
    对手方上限?: number
    对手id?: string
    含首末?: boolean
    含账户汇总?: boolean
    /**
     * 「人说的笔」的方向过滤（内部选项，不暴露给 MCP 入参；只有 `money_flow` 传）：
     * 只作用于人说的笔的 SQL 与截断，汇总 / 对手方不受影响。
     */
    方向?: "入" | "出"
    /**
     * 额外回一份单笔榜（内部选项，默认关闭 ⇒ 输出逐字不变）。
     * 资金页的明细栏要「流水」与「人说的」并排，而页面路由走的是本函数；
     * 取数与 `money_flow` 共用 `单笔最大条件` / `取单笔最大`（`#002-06`）。
     */
    含单笔最大?: { 含未验证?: boolean }
  } = {},
): Promise<工具结果> {
  const 对手方上限 = 选项.对手方上限 ?? 默认对手方上限
  校验时间窗(args)
  // R-C：解析不到且项目里有未解析材料时，回「材料未翻译」信封（不是 not_found）。
  const 解析结果 = await 解析账户(ctx, args.账户)
  if ("信封" in 解析结果) return 解析结果.信封
  const 账户 = 解析结果.实体
  const 身份们 = [
    ...(
      await 读身份标注(ctx.db, ctx.身份.projectId, [
        { id: 账户.id, 类型: 账户.type, 值: 账户.value },
      ])
    ).values(),
  ]
  const 账户称呼 = 实体称呼(账户, args.账户)
  const 后缀 = 身份后缀(身份们)

  // 基 2（11 §3.2）：恰好一端落在「账户 ∪ 唯一户名对齐到它的人/组织」里才算本账户的钱。
  // 方向按**落在集合里的那一端**判：from 在集合 ⇒ 出，否则入；对手方就是另一端。
  const 归属集 = 账户归属集(ctx.身份.projectId, 账户.ids)
  // §9.1：与 `对手方` 同一口径——对手方实体被「已排除」时，这笔关系既不进对手方，
  // 也不进汇总的笔数/合计；否则同一次调用里「出 N 笔」与对手方列表对不上。
  // 用 `in (select …)` 而不是 join：`汇总条件` 里的列名未加表别名，加 join 会让
  // `project_id` / `trust_state` 变成有歧义列（报错）。汇总与内部往来计数共用这一份
  // （表达式本体在 `case-party.ts` 的 `另一端未排除`，与关系圈遗漏同一实现）。
  const 对手方未排除 = 另一端未排除({
    projectId: ctx.身份.projectId,
    from属于: sql`from_id in ${归属集}`,
    从: sql`from_id`,
    到: sql`to_id`,
  })
  const 汇总条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`type = '转账'`,
    sql`trust_state <> '已排除'`,
    // 按值查询时 `账户.ids` 含同值所有类型行：旧行上的转账不能因为纠正后的新行而消失。
    sql`${关系归属条件(ctx.身份.projectId, 账户.ids, sql`from_id`, sql`to_id`)}`,
    对手方未排除,
  ]
  // 对手范围（内部选项）：另一端 ∈ 对手的归属实体集 ⇒ 进汇总 / 笔数 / 合计 / 首末 / 对手方。
  // 「另一端」与 `另一端未排除` 同一 case 写法（from 在归属集时取 to，否则取 from）。
  const 对手归属集 =
    选项.对手id === undefined ? undefined : 归属实体集(ctx.身份.projectId, 选项.对手id)
  // 留住这条条件的引用：`含账户汇总` 要在同一份汇总条件上去掉它再查一次（单一口径）。
  const 对手汇总条件 =
    对手归属集 === undefined
      ? undefined
      : sql`(case when from_id in ${归属集} then to_id else from_id end) in ${对手归属集}`
  if (对手汇总条件 !== undefined) 汇总条件.push(对手汇总条件)
  // 两端都在归属集里的内部往来：XOR 必然排除它们，设计 11 §3.2 要求「写进缺口」。
  // 只用于缺口计数，不参与汇总。谓词与 `关系圈遗漏` 共用（`case-party.ts`）。
  const 内部往来条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`type = '转账'`,
    sql`trust_state <> '已排除'`,
    ...内部往来归属条件({
      projectId: ctx.身份.projectId,
      归属集,
      从: sql`from_id`,
      到: sql`to_id`,
    }),
  ]
  // 歧义未归属（11 §3.3）：两端都不在归属集、且一端是「名字对应 ≥2 个账户」的歧义者。
  // 这类关系在归属阶段就被 XOR 排除；`对手方` 里看不到它们，`歧义条数` 也覆盖不到。
  const 歧义实体 = 歧义到账户(ctx.身份.projectId, 账户.ids)
  const 归属歧义条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`type = '转账'`,
    sql`trust_state <> '已排除'`,
    ...归属歧义归属条件({
      projectId: ctx.身份.projectId,
      归属集,
      歧义实体,
      从: sql`from_id`,
      到: sql`to_id`,
    }),
  ]
  const 对手方条件: SQL[] = [
    sql`r.project_id = ${ctx.身份.projectId}`,
    sql`r.type = '转账'`,
    sql`r.trust_state <> '已排除'`,
    sql`${关系归属条件(ctx.身份.projectId, 账户.ids, sql`r.from_id`, sql`r.to_id`)}`,
  ]
  if (对手归属集 !== undefined)
    对手方条件.push(
      sql`(case when r.from_id in ${归属集} then r.to_id else r.from_id end) in ${对手归属集}`,
    )
  // 时间窗与 `query_relations` 同口径：最晚不早于「起」、最早不晚于「止」，两端都缺按 0 兜底。
  if (args.起 !== undefined) {
    汇总条件.push(sql`coalesce(last_at, first_at, 0) >= ${args.起}`)
    内部往来条件.push(sql`coalesce(last_at, first_at, 0) >= ${args.起}`)
    归属歧义条件.push(sql`coalesce(last_at, first_at, 0) >= ${args.起}`)
    对手方条件.push(sql`coalesce(r.last_at, r.first_at, 0) >= ${args.起}`)
  }
  if (args.止 !== undefined) {
    汇总条件.push(sql`coalesce(first_at, last_at, 0) <= ${args.止}`)
    内部往来条件.push(sql`coalesce(first_at, last_at, 0) <= ${args.止}`)
    归属歧义条件.push(sql`coalesce(first_at, last_at, 0) <= ${args.止}`)
    对手方条件.push(sql`coalesce(r.first_at, r.last_at, 0) <= ${args.止}`)
  }
  // 笔数口径：times_cny 为 NULL 时回退 times，再回退 1（human 行没有 times，D-2）。
  // 该值为 0 = 纯外币关系：不进汇总/对手方，但仍出现在 query_relations。
  const 人民币笔数 = sql`coalesce(times_cny, times, 1) > 0`
  const 对手人民币笔数 = sql`coalesce(r.times_cny, r.times, 1) > 0`

  const 汇总行 = rowsOf(
    await ctx.db.execute(sql`
      select case when from_id in ${归属集} then '出' else '入' end as 方向,
             sum(coalesce(times_cny, times, 1))::int as 笔数,
             coalesce(sum(amount), 0)::text as 合计,
             min(min(coalesce(first_at, last_at))) over () as 首,
             max(max(coalesce(last_at, first_at))) over () as 末
        from auth.case_relation
       where ${sql.join(汇总条件, sql` and `)} and ${人民币笔数}
       group by 方向
       order by 方向
    `),
  )
  const 汇总 = 汇总行.map((行) => ({
    方向: String(行.方向),
    笔数: Number(行.笔数),
    合计: String(行.合计),
  }))
  // 执行序不依赖库的字符串排序：2026-11-06 本机 PGlite 实测 `order by 方向` 先回「入」，
  // 而口径固定「出 → 入」。缺了这一步，同样的库、不同的 collation 就会换顺序。
  汇总.sort((左, 右) => (左.方向 === "出" ? 0 : 1) - (右.方向 === "出" ? 0 : 1))
  // 账户全量汇总（内部选项）：同一份汇总条件**去掉对手条件**再查一次，供 `money_flow` 判
  // 「空是账户本身没有往来，还是只是与所选对手没有往来」。只在开了选项且确实带对手时多查 1 次。
  const 账户汇总 =
    选项.含账户汇总 === true && 对手汇总条件 !== undefined
      ? rowsOf(
          await ctx.db.execute(sql`
            select case when from_id in ${归属集} then '出' else '入' end as 方向,
                   sum(coalesce(times_cny, times, 1))::int as 笔数,
                   coalesce(sum(amount), 0)::text as 合计
              from auth.case_relation
             where ${sql.join(汇总条件.filter((条) => 条 !== 对手汇总条件), sql` and `)} and ${人民币笔数}
             group by 方向
          `),
        ).map((行) => ({
          方向: String(行.方向),
          笔数: Number(行.笔数),
          合计: String(行.合计),
        }))
      : undefined
  // `首末` 只在有汇总行时有值；窗口聚合让每个分组行都带着同一个全局值（D-4）。
  const 首末 =
    汇总行.length === 0
      ? null
      : {
          首: 汇总行[0].首 === null || 汇总行[0].首 === undefined ? null : Number(汇总行[0].首),
          末: 汇总行[0].末 === null || 汇总行[0].末 === undefined ? null : Number(汇总行[0].末),
        }

  // §9.1：对手方实体被「已排除」时，不能把它的名字与金额一起回给模型（join 条件里过滤）。
  // `含首末`（内部选项）给每个对手行带上组内最早/最晚时间；默认不选这两列，输出逐字不变。
  const 首末列 = 选项.含首末
    ? sql`, min(coalesce(r.first_at, r.last_at)) as 首, max(coalesce(r.last_at, r.first_at)) as 末`
    : sql``
  const 对手方 = rowsOf(
    await ctx.db.execute(sql`
      select coalesce(min(case when 对手.type in ('人', '组织') then 对手.canonical_value end),
                      min(账户户名.代表值),
                      min(对手.canonical_value)) as 对手方,
             case when r.from_id in ${归属集} then '出' else '入' end as 方向,
             sum(coalesce(r.times_cny, r.times, 1))::int as 笔数,
             coalesce(sum(r.amount), 0)::text as 合计,
             max(对齐.候选数)::int as 候选数${首末列}
        from auth.case_relation r
        join auth.case_entity 对手
          on 对手.project_id = r.project_id
         and 对手.id = case when r.from_id in ${归属集} then r.to_id else r.from_id end
         and 对手.trust_state <> '已排除'
        left join lateral ${户名对齐(ctx.身份.projectId, sql`对手.id`, sql`对手.type`, sql`对手.canonical_value`)} 对齐 on true
        left join lateral ${账户展示名(ctx.身份.projectId, sql`对手.id`)} 账户户名 on true
       where ${sql.join(对手方条件, sql` and `)} and ${对手人民币笔数}
       group by 方向,
                coalesce(对齐.代表, 对手.id)
       order by sum(r.amount) desc nulls last, 对手方 asc
       limit ${对手方上限}
    `),
  ).map((行) => ({
    对手方: String(行.对手方),
    方向: String(行.方向),
    笔数: Number(行.笔数),
    合计: String(行.合计),
    _候选数: Number(行.候选数 ?? 0),
    ...(选项.含首末
      ? {
          首: 行.首 === null || 行.首 === undefined ? null : Number(行.首),
          末: 行.末 === null || 行.末 === undefined ? null : Number(行.末),
        }
      : {}),
  }))
  // `_候选数` 只进缺口，不进 `数据`：歧义（同一人名对应多个账户）不自动合并。
  const 歧义条数 = 对手方.filter((行) => 行._候选数 >= 2).length
  const 对外对手方 = 对手方.map(({ _候选数, ...行 }) => 行)

  // 人说的笔（设计 §4）：同一份 `汇总条件` 上再筛 `source_kind='human'` 与人民币笔数。
  // 条件包在**子查询**里：`汇总条件` 的列名不带表别名，直接 join `case_entity` 会让
  // `project_id` / `trust_state` 变成有歧义列（`aggregate_money` 的既有注释已踩过一次）。
  // 对手展示与 `对手方` 同优先序（人/组织取规范值 → 账户取唯一户名对齐代表名 → 规范值）；
  // 那边按对手分组取 `min`，这边逐行，聚合形态不同、优先序必须一致。
  const 人说的笔上限 = 20
  const 人说的条件: SQL[] = [...汇总条件, sql`source_kind = 'human'`, 人民币笔数]
  if (选项.方向 !== undefined)
    人说的条件.push(sql`(case when from_id in ${归属集} then '出' else '入' end) = ${选项.方向}`)
  const 人说的笔 = rowsOf(
    await ctx.db.execute(sql`
      select 行.id as id,
             行.方向 as 方向,
             coalesce(case when 对手.type in ('人', '组织') then 对手.canonical_value end,
                      账户户名.代表值,
                      对手.canonical_value) as 对手,
             行.金额 as 金额,
             行.首 as 首,
             行.末 as 末,
             行.精度 as 精度,
             行.次数 as 次数
        from (
          select id,
                 case when from_id in ${归属集} then '出' else '入' end as 方向,
                 case when from_id in ${归属集} then to_id else from_id end as 对手id,
                 amount::text as 金额,
                 first_at as 首,
                 last_at as 末,
                 precision as 精度,
                 times as 次数
            from auth.case_relation
           where ${sql.join(人说的条件, sql` and `)}
        ) 行
        join auth.case_entity 对手
          on 对手.project_id = ${ctx.身份.projectId}
         and 对手.id = 行.对手id
         and 对手.trust_state <> '已排除'
        left join lateral ${账户展示名(ctx.身份.projectId, sql`对手.id`)} 账户户名 on true
       order by coalesce(行.末, 行.首) desc nulls last, 行.id asc
       limit ${人说的笔上限}
    `),
  ).map((行) => ({
    id: String(行.id),
    方向: String(行.方向),
    对手: String(行.对手),
    金额: typeof 行.金额 === "string" ? 行.金额 : null,
    首: typeof 行.首 === "number" ? 行.首 : null,
    末: typeof 行.末 === "number" ? 行.末 : null,
    精度: typeof 行.精度 === "string" ? 行.精度 : null,
    次数: typeof 行.次数 === "number" ? 行.次数 : null,
  }))

  // 明细行（余额走势 / 外币行数）共用「账户精确匹配 + 时间窗」这一份基础条件（`#002-06`）：
  // 两条查询只差币种那一条，复制两遍迟早漂成「余额含外币、缺口数不含」。
  const 明细基础条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`(counterparty = ${账户.value}
      or counterparty_name = ${账户.value}
      or owner_account = ${账户.value}
      or caller = ${账户.value}
      or callee = ${账户.value})`,
  ]
  if (args.起 !== undefined) 明细基础条件.push(sql`started_at is not null and started_at >= ${args.起}`)
  if (args.止 !== undefined) 明细基础条件.push(sql`started_at is not null and started_at <= ${args.止}`)
  // 余额走势只取人民币（`09` §4.5 第 2 条）：外币余额与人民币余额相加是汇率级错误。
  const 余额条件 = [...明细基础条件, sql`currency = 'CNY'`]
  const 余额行 = rowsOf(
    await ctx.db.execute(sql`
      select material_id, sheet, row_no, started_at,
             amount::text as amount, balance::text as balance
        from auth.case_fact_row
       where ${sql.join(余额条件, sql` and `)}
       order by started_at asc nulls last, material_id asc, sheet asc, row_no asc
       limit ${余额行上限}
    `),
  )
  // 外币行数：同一匹配条件上换一条币种条件。**不加** `余额行上限`——上限管「返回多少行」，
  // 不管「窗口里有多少行」，截断后计数会少报（`#011-02` fail-closed：宁可多报未计入）。
  // `解析币种` 已把认不出的币种原样大写保留，所以 `<> 'CNY'` 就是「非人民币」，不用枚举。
  const 外币行数 = Number(
    rowsOf(
      await ctx.db.execute(sql`
        select count(*)::int as 数
          from auth.case_fact_row
         where ${sql.join([...明细基础条件, sql`currency <> 'CNY'`], sql` and `)}
      `),
    )[0]?.数 ?? 0,
  )
  // `balance` 为 null 的行不参与首末与极值。`started_at` 为 null 的行**不能当「末」**：
  // `nulls last` 会让它排在数组最后，但它没有时间，不代表「最后一条流水」——首末只取
  // 有时间且余额非 null 的行（SQL 已按 `started_at` 升序排好）。
  const 余额们 = 余额行.flatMap((行) => (typeof 行.balance === "string" ? [行.balance] : []))
  const 有序余额 = 余额行.flatMap((行) =>
    typeof 行.balance === "string" && typeof 行.started_at === "number" ? [行.balance] : [],
  )
  const 余额走势 =
    余额行.length === 0
      ? null
      : 余额们.length === 0
        ? { 首: null, 末: null, 最高: null, 最低: null, 行数: 余额行.length }
        : {
            首: 有序余额[0] ?? null,
            末: 有序余额[有序余额.length - 1] ?? null,
            最高: 余额们.reduce((甲, 乙) => (Number(乙) > Number(甲) ? 乙 : 甲)),
            最低: 余额们.reduce((甲, 乙) => (Number(乙) < Number(甲) ? 乙 : 甲)),
            行数: 余额行.length,
          }

  // 资金页的明细栏要「流水」与「人说的」并排，而页面路由走的是本函数 ⇒ 内部选项额外取一份
  // 单笔榜（默认关闭，AI 出口输出逐字不变）。取数与 `money_flow` 共用 `#002-06` 的同一份。
  const 单笔最大 =
    选项.含单笔最大 === undefined
      ? undefined
      : await 取单笔最大(
          ctx,
          单笔最大条件(ctx, 账户.id, args, {
            ...(选项.对手id === undefined ? {} : { 对手id: 选项.对手id }),
            ...(选项.含单笔最大.含未验证 === undefined
              ? {}
              : { 含未验证: 选项.含单笔最大.含未验证 }),
          }).条件,
        )

  // R5：对象不算空 ⇒ 无命中时 `数据` 返回 `null`，不返回一个全是空数组的对象。
  //
  // 【只有外币】本页明细里只有外币行（`外币行数 > 0`）、人民币余额走势为空，且汇总/对手方
  // 没有任何非零金额（纯外币关系已被 SQL 的 `人民币笔数` 过滤，这里只剩金额 0.00 的人民币行）
  // ⇒ 按空处理，让 `判资金空原因` 回「外币行全部未计入」。
  // 守卫的实际作用：若只凭「有行」判非空，`09` §4.5 第 2 条的外币原因永远不可达，还会把
  // 「窗口里明明有外币流水」讲成「没有任何交易」（§5.2 纪律 2）。
  // （`#013-02` 同型：派生行改变了上游判据的输入形状，判据要跟着看语义而不是看行数。）
  const 只有外币 =
    外币行数 > 0 &&
    余额走势 === null &&
    [...汇总, ...对手方].every((行) => Number(行.合计) === 0)
  const 空 = (汇总.length === 0 && 对手方.length === 0 && 余额走势 === null) || 只有外币
  // R-W：未解析材料份数每查必报（缺口），空时还要拿它当第 1、2 条的前置。只查一次。
  const 未解析份数 = await 未解析材料数(ctx)
  // 空结果的原因按证据判（`09` §3.5 资金四拆）：不是「一律无匹配行」。只在空时查一次证据。
  const 证据 = 空 ? await 查空证据(ctx, 账户, args, 未解析份数) : undefined
  const 空原因: 空原因值 | null = 证据 === undefined ? null : 判资金空原因(证据, 账户, 外币行数)
  // 「材料没翻译」是数据类空原因：摘要与下一步都要指向「去解析」，不能讲成「没有」。
  const 材料未翻译 = 空原因 === "项目内资金材料未翻译"
  // 全外币也是「不能下人民币结论」，但同理不许说成「没有任何流水」（`09` §5.2 纪律 2）。
  const 外币未计入 = 空原因 === "外币行全部未计入"
  // `对手方` 是按「对手方 + 方向」分组的（来/回各一行）⇒ 按行数说「N 个对手」会把同一人算两次。
  const 对手个数 = new Set(对外对手方.map((行) => String(行.对手方))).size
  const 缺口 = [
    "只统计已抽成关系（type=转账）的转账；明细行里未抽成关系的转账不计入",
    "对手方按对齐后的代表实体聚合（唯一未撤销户名证据；0 或多候选不对齐，按各自实体分开）",
    `对手方最多 ${对手方上限} 条（按合计金额降序）`,
    余额走势截断缺口,
  ]
  // 与 `截断缺口` 同口径：命中上限才说「可能还有更多」，没满就不制造假警报。
  if (人说的笔.length === 人说的笔上限) 缺口.push(`人说的笔已截到前 ${人说的笔上限} 条，可能还有更多`)
  if (对手方.length === 对手方上限) 缺口.push(`对手方已截到前 ${对手方上限} 条，可能还有更多`)
  // 这条只在**确实一行都没有**时成立：有外币行时「没有该账户的流水」与下一条外币缺口
  // 自相矛盾（窗口里明明有流水，只是不计入人民币口径）。
  if (余额行.length === 0 && 外币行数 === 0)
    缺口.push("本项目明细行里没有该账户的流水（按 counterparty/counterparty_name/owner_account/caller/callee 精确匹配）")
  // 纯外币关系（times_cny = 0）不进汇总/对手方，但确实存在——不说清，模型会把
  // 「看不到」讲成「没有」（09 §5.2 纪律 2）。
  const 纯外币条数 = Number(
    rowsOf(
      await ctx.db.execute(sql`
        select count(*)::int as 数
          from auth.case_relation
         where ${sql.join([...汇总条件, sql`coalesce(times_cny, times, 1) = 0`], sql` and `)}
      `),
    )[0]?.数 ?? 0,
  )
  if (纯外币条数 > 0)
    缺口.push(`${纯外币条数} 条转账关系金额为 0.00 且笔数含外币（外币金额不进合计）`)
  // 设计 11 §3.2：两端都在归属集里的内部往来「不画、不计数，写进缺口」。
  // 不加 `人民币笔数`：内部外币行不会被上面的 `纯外币条数` 计到（它复用含 XOR 的 `汇总条件`），
  // 只数人民币会让这部分继续静默。
  const 内部往来条数 = Number(
    rowsOf(
      await ctx.db.execute(sql`
        select count(*)::int as 数
          from auth.case_relation
         where ${sql.join(内部往来条件, sql` and `)}
      `),
    )[0]?.数 ?? 0,
  )
  if (内部往来条数 > 0)
    缺口.push(`${内部往来条数} 条转账关系两端都在本账户归属集内（账户内部往来），未计入收支与对手方`)
  // 设计 11 §3.3：候选 0 或 ≥2 一律不归属，条数必须进缺口。这些关系在归属阶段就被排除，
  // 进不了 `对手方`，所以不能只靠下面的 `歧义条数`（它只数已进入结果的行）。
  // 同样不加 `人民币笔数`：纯外币的歧义关系也要说清。
  const 归属歧义条数 = Number(
    rowsOf(
      await ctx.db.execute(sql`
        select count(*)::int as 数
          from auth.case_relation
         where ${sql.join(归属歧义条件, sql` and `)}
      `),
    )[0]?.数 ?? 0,
  )
  if (归属歧义条数 > 0)
    缺口.push(`${归属歧义条数} 条转账关系因户名对应多个账户未归属本账户（fail-closed，不猜）`)
  // 计数按「对手方 + 方向」行数（`歧义条数`），不是人/户名的去重个数——文案跟着计数口径说。
  if (歧义条数 > 0)
    缺口.push(`${歧义条数} 条对手方记录对应的户名有多个账户，未合并（按各自账户分开）`)
  // `09` §4.5 第 2 条：外币行不进合计。恒追加（不论结果空不空）——模型据此写明未计入的行数。
  if (外币行数 > 0) 缺口.push(`本窗口内 ${外币行数} 行非人民币未计入汇总与余额走势`)
  // R-W：不管命中哪一条空原因（甚至结果非空），只要项目里还有没解析的材料，就必须在缺口里说清。
  if (未解析份数 > 0) 缺口.push(未翻译缺口(未解析份数))
  return {
    摘要: 空
      ? 材料未翻译
        ? `${账户称呼}的资金材料还没翻译完：项目内还有 ${未解析份数} 份材料尚未解析，现在不能断定有没有交易${后缀}`
        : 外币未计入
          ? `${账户称呼}在给定条件下只有 ${外币行数} 行外币流水，外币不进合计，无法给出人民币口径的结论${后缀}`
          : `${账户称呼}在给定条件下没有任何转账关系或明细流水${后缀}`
      : `${账户称呼}${汇总.map((行) => `${行.方向} ${行.笔数} 笔 / ${行.合计} 元`).join("，") || "无转账关系"}；${对手个数} 个对手${余额走势 ? `；明细 ${余额走势.行数} 行` : 外币行数 > 0 ? "；无人民币明细流水" : "；无明细流水"}${后缀}`,
    数据: 空
      ? null
      : {
          汇总,
          首末,
          对手方: 对外对手方,
          人说的笔,
          ...(单笔最大 === undefined ? {} : { 单笔最大 }),
          余额走势,
          外币行数,
          ...(账户汇总 === undefined ? {} : { 账户汇总 }),
        },
    口径:
      "汇总与对手方只统计 type=转账 且非「已排除」的关系（对手方实体也须非「已排除」），按出/入分组；" +
      "账户先按 id、再按规范值解析，规范值跨类型可重名时取最新创建的一行，同创建时间再按 type 升序、id 升序取第一条；" +
      "按规范值查询时合并同值多行的关系；" +
      "金额为 numeric 字符串，勿自行转浮点；" +
      "余额走势与外币行数都按明细行的 counterparty/counterparty_name/owner_account/caller/callee 精确匹配账户的实体规范值；" +
      "余额走势只取 currency = 'CNY' 的明细行（行数为参与走势的人民币行数），外币行数按 currency <> 'CNY' 计数。" +
      "账户归属按户名唯一对齐：恰好一端落在「本账户 ∪ 唯一户名对齐到它的人/组织」里的转账才算本账户；" +
      "首末是该口径下最早 first_at 与最晚 last_at（不受方向影响；first_at 缺失时回退 last_at）。" +
      "人说的笔只列 source_kind=human 的转账关系（笔录 / 人工认定）：按关系行各列一条，一行可能已聚合多次（看 次数）；" +
      "同一笔可能同时有流水事件与人工关系，两栏各列一条（汇总与对手方已去重）；" +
      "人说的笔的对手展示与对手方同优先序（人/组织取规范值，账户取唯一户名对齐代表名，取不到用规范值）。" +
      身份口径,
    // 有外币行时这句「也无明细流水」是假话（外币行只是不计入）——改由上面的外币缺口说明。
    缺口:
      空 && 外币行数 === 0
        ? [...缺口, "汇总、对手方、余额走势三者都为空：该账户在时间窗内既无转账关系也无明细流水"]
        : 缺口,
    空原因,
    // `代表` 是**下钻入参**（账户规范值），不是事实 id：`query_rows` 的 `账户` 直接吃它。
    // `query_rows` 已注册，这条下钻可用。
    出处: 空
      ? []
      : [{ 事实: `账户「${账户.value}」的转账汇总`, 代表: 账户.value, 可下钻: "query_rows" }],
    下一步: 空
      ? 材料未翻译
        ? [材料未翻译下一步]
        : [{ 工具: "query_entities", 参数: { 关键词: args.账户 }, 为什么: "确认这个账户在实体里到底叫什么规范值" }]
      : [
          {
            工具: "query_relations",
            // 汇总来自**关系**（type=转账），不是明细行：指向 `query_rows` 会让模型拿明细去
            // 核一个它根本凑不出来的合计（A2）。`query_relations` 吃 `实体`（规范值），
            // 时间窗照原样带过去，口径与 `汇总条件` 一致；不要在这里提内核不认识的键。
            参数: {
              实体: 账户.value,
              类型: "转账",
              ...(args.起 === undefined ? {} : { 起: args.起 }),
              ...(args.止 === undefined ? {} : { 止: args.止 }),
            },
            为什么: "看构成汇总的转账关系明细（汇总来自关系）",
          },
        ],
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
  }
}

const 资金流对手上限 = 20
const 单笔最大上限 = 10

/** 单笔榜的一行（`money_flow.数据.单笔最大` 与资金页 `数据.单笔最大` 同形）。 */
type 单笔最大行 = {
  readonly id: string
  readonly 金额: string
  readonly 时间: number | null
  /** 时间精度（到日 / 到分 / 到秒）：读端据此决定显不显示时分，别替抽取器补更精确的时刻。 */
  readonly 精度: string | null
  readonly 摘要: string | null
}

/**
 * 单笔榜的条件：基础条件 + 时间窗 + 方向谓词。
 *
 * 拆出来是因为 `aggregate_money`（页面出口，内部选项 `含单笔最大`）与 `money_flow`（AI 出口）
 * 都要用同一份（`#002-06`：两处各写一遍，迟早漂成「AI 的榜只算入、页面的榜算了全部」）。
 * `基础` / `窗口` / `方向谓词` 一并返回：`money_flow` 的两条缺口计数要在基础条件上再算。
 */
function 单笔最大条件(
  ctx: 工具上下文,
  账户id: string,
  窗口: { readonly 起?: number; readonly 止?: number },
  选项: {
    readonly 目标方向?: "入" | "出"
    readonly 对手id?: string
    readonly 含未验证?: boolean
  },
): { readonly 基础: SQL[]; readonly 窗口: SQL[]; readonly 方向谓词: SQL | undefined; readonly 条件: SQL[] } {
  // 未验证模板产出的卡片默认对 AI 隐藏（§11.1）：单笔榜与两处缺口计数共用这份基础条件，
  // 挂在这里就一并生效；`from auth.case_event` 未起别名，片段可直接用（`模板可见条件`）。
  const 模板可见 = 模板可见条件(选项.含未验证)
  const 基础: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    sql`type = ${资金交易}`,
    sql`currency = 'CNY'`,
    sql`trust_state <> '已排除'`,
    sql`amount is not null`,
    ...(模板可见 === undefined ? [] : [模板可见]),
    sql`${事件归属条件(ctx.身份.projectId, 账户id)}`,
    // 对手与方向同源：基 1 的共享谓词（参与者表 ∈ 归属实体集 ∪ 文本回退 ∈ 归属值集），
    // 不再手抄 unnest(participants)（`#002-06`）。
    ...(选项.对手id === undefined ? [] : [事件归属条件(ctx.身份.projectId, 选项.对手id)]),
  ]
  const 窗口条件: SQL[] = []
  if (窗口.起 !== undefined) 窗口条件.push(sql`occurred_at is not null and occurred_at >= ${窗口.起}`)
  if (窗口.止 !== undefined) 窗口条件.push(sql`occurred_at is not null and occurred_at <= ${窗口.止}`)
  const 方向谓词 =
    选项.目标方向 === undefined
      ? undefined
      : 事件角色条件(ctx.身份.projectId, 账户id, 选项.目标方向 === "入" ? "收款方" : "付款方")
  return {
    基础,
    窗口: 窗口条件,
    方向谓词,
    条件: [...基础, ...窗口条件, ...(方向谓词 === undefined ? [] : [方向谓词])],
  }
}

/**
 * 单笔榜的取数。排序写死在这里：输出别名不能叫 `amount`——`ORDER BY` 先绑输出别名，
 * `order by amount` 会按 `amount::text` 做字符串降序（"9000.00" 排在 "100000.00" 前）。
 */
async function 取单笔最大(ctx: 工具上下文, 条件: readonly SQL[]): Promise<单笔最大行[]> {
  return rowsOf(
    await ctx.db.execute(sql`
      select id, occurred_at, amount::text as amount_text, precision, summary
        from auth.case_event
       where ${sql.join([...条件], sql` and `)}
       order by amount desc, occurred_at asc nulls last, id asc
       limit ${单笔最大上限}
    `),
  ).map((行) => ({
    id: String(行.id),
    金额: String(行.amount_text),
    时间: 行.occurred_at === null || 行.occurred_at === undefined ? null : Number(行.occurred_at),
    精度: typeof 行.precision === "string" ? 行.precision : null,
    摘要: (行.summary as string | null) ?? null,
  }))
}

/**
 * 某账户的资金流（09 §4.2）：汇总 / 收支分列 / 首末 / 对手排行 / 单笔最大 / 集中度。
 *
 * 汇总、对手方、外币行数、空原因四拆、时间窗校验、账户解析**全部复用 `aggregate_money`**
 * （11 §6），本函数只补外层三项：首末（由汇总 SQL 的窗口聚合给出）、集中度、单笔最大。
 * 基 2 的归属修复随之自动生效。
 */
export async function money_flow(
  ctx: 工具上下文,
  args: {
    账户: string
    起?: number
    止?: number
    方向?: string
    对手?: string
    /** AI 出口的模板可见性（§11.1）：默认不含未验证模板产出的卡片。 */
    含未验证?: boolean
  },
): Promise<工具结果> {
  校验时间窗(args)
  const 方向 = args.方向 ?? "全部"
  if (方向 !== "收" && 方向 !== "付" && 方向 !== "全部")
    throw new 工具错误("bad_input", `方向只能是 收 / 付 / 全部，收到 ${String(args.方向)}`)
  const 目标方向 = 方向 === "收" ? "入" : 方向 === "付" ? "出" : undefined
  // 对手先解析：schema 承诺它可解析，入参错误不该被账户侧的空原因抢先（m3）。
  // `对手id` 下沉到 `aggregate_money` 的内部过滤（C2：汇总 / 笔数 / 合计 / 对手方 / 首末
  // 同源）；单笔最大也走同一份基 1 谓词（不再手抄 `unnest(participants)`）。
  const 对手id = args.对手 === undefined ? undefined : (await 解析实体(ctx, args.对手, "对手")).id
  const 汇总结果 = await aggregate_money(
    ctx,
    {
      账户: args.账户,
      ...(args.起 === undefined ? {} : { 起: args.起 }),
      ...(args.止 === undefined ? {} : { 止: args.止 }),
    },
    {
      对手方上限: 资金流对手上限,
      含首末: true,
      // 人说的笔的方向过滤要在 SQL 里做：先截断再过滤会掉行（设计 D6）。
      ...(目标方向 === undefined ? {} : { 方向: 目标方向 }),
      ...(对手id === undefined ? {} : { 对手id, 含账户汇总: true }),
    },
  )
  // 上游缺口按**本次交付**裁剪（T7/T8 口径：不透传与本次结果无关的条目）。
  // 余额走势不在 `money_flow` 的交付里，那条截断缺口与本工具无关；用共享判据而不是
  // 字面子串，aggregate_money 改文案时不会静默失效（m1）。
  const 相关上游缺口 = (上游: readonly string[]): string[] =>
    上游.filter((句) => !是余额走势缺口(句))
  // 空 / 材料未翻译：直接沿用 aggregate_money 的空原因与引导（同一判据，不另判一次）。
  // 空结果下没有单笔榜可解释，不追加单笔口径（m3）。
  if (汇总结果.空原因 !== null) return { ...汇总结果, 缺口: 相关上游缺口(汇总结果.缺口) }

  const 数据 = 汇总结果.数据 as {
    汇总: { 方向: string; 笔数: number; 合计: string }[]
    首末: { 首: number | null; 末: number | null } | null
    对手方: {
      对手方: string
      方向: string
      笔数: number
      合计: string
      首: number | null
      末: number | null
    }[]
    外币行数: number
    人说的笔: {
      id: string
      方向: string
      对手: string
      金额: string | null
      首: number | null
      末: number | null
      精度: string | null
      次数: number | null
    }[]
    /** 只在带 `对手` 时由内部选项额外返回：未按对手过滤的汇总。 */
    账户汇总?: { 方向: string; 笔数: number; 合计: string }[]
  }
  const 汇总 = 目标方向 === undefined ? 数据.汇总 : 数据.汇总.filter((行) => 行.方向 === 目标方向)
  // 「所选方向没有人民币转账关系」只能对**未经对手过滤**的汇总下判断（N1）：
  // 带 `对手` 时 `数据.汇总` 已被过滤，空可能只是「没和这个对手往来」。
  const 账户汇总 = 数据.账户汇总 ?? 数据.汇总
  const 账户方向汇总量 = (目标方向 === undefined ? 账户汇总 : 账户汇总.filter((行) => 行.方向 === 目标方向)).length
  const 对手排行 =
    目标方向 === undefined ? 数据.对手方 : 数据.对手方.filter((行) => 行.方向 === 目标方向)
  const 笔数 = 汇总.reduce((和, 行) => 和 + 行.笔数, 0)
  const 合计 = (方向名: "入" | "出") => 汇总.find((行) => 行.方向 === 方向名)?.合计 ?? "0.00"
  // 集中度：前 3 对手金额 ÷ **汇总里该方向的合计**（11 §6）。分母不能取对手排行之和：
  // 那个列表被截到 20 条，≥21 个对手时分母少计、占比被高估（I1）。
  // 金额是 numeric 字符串，这里只为百分比转一次浮点（口径里写明是近似值）。
  const 集中度: Record<string, string> = {}
  for (const 方向名 of ["出", "入"] as const) {
    const 行们 = 对手排行.filter((行) => 行.方向 === 方向名)
    if (行们.length === 0) continue
    const 总量 = Number(合计(方向名))
    if (总量 === 0) continue
    const 前三 = [...行们].sort((甲, 乙) => Number(乙.合计) - Number(甲.合计)).slice(0, 3)
    const 占 = (前三.reduce((和, 行) => 和 + Number(行.合计), 0) / 总量) * 100
    集中度[方向名] = `${占.toFixed(1)}%`
  }

  // 账户实体再解析一次：`aggregate_money` 内部解析过但不外露实体（改它的返回形状会波及
  // 四个工具的信封契约）。代价是 2～3 次查询，已算进查询预算（D-4 的同一笔账）。
  const 解析 = await 解析账户(ctx, args.账户)
  if ("信封" in 解析) return 解析.信封
  const 账户 = 解析.实体
  // 单笔榜与 aggregate_money 的页面出口共用一份条件与取数（`#002-06`）；
  // 两条缺口计数还要用 `基础` / `窗口` / `方向谓词`，所以都接出来。
  const 单笔 = 单笔最大条件(ctx, 账户.id, args, {
    ...(目标方向 === undefined ? {} : { 目标方向 }),
    ...(对手id === undefined ? {} : { 对手id }),
    ...(args.含未验证 === undefined ? {} : { 含未验证: args.含未验证 }),
  })
  const 单笔基础条件 = 单笔.基础
  const 单笔窗口条件 = 单笔.窗口
  const 方向谓词 = 单笔.方向谓词
  const 单笔最大 = await 取单笔最大(ctx, 单笔.条件)

  const 统计条数 = async (条件: SQL[]): Promise<number> =>
    Number(
      rowsOf(
        await ctx.db.execute(sql`
          select count(*)::int as 数 from auth.case_event where ${sql.join(条件, sql` and `)}
        `),
      )[0]?.数 ?? 0,
    )
  // C1：给了时间窗，没有 occurred_at 的事件无法判断是否在窗口内 ⇒ 排除；条数进缺口。
  const 无时间条数 =
    单笔窗口条件.length === 0
      ? 0
      : await 统计条数([...单笔基础条件, sql`occurred_at is null`])
  // C3：方向靠参与者角色。**本账户在归属实体集内没有任何角色行**时无法判向（老数据整条
  // 没有参与者行，或只有别人的 / `entity_id` 为 null 的参与者行、本账户只能靠文本回退归属），
  // fail-closed 排除；条数进缺口，不许「空且无话」。判据复用 `事件角色条件`（`#002-06`），
  // 不另写一份参与者 SQL。
  const 无角色条数 =
    方向谓词 === undefined
      ? 0
      : await 统计条数([
          ...单笔基础条件,
          ...单笔窗口条件,
          sql`not (${事件角色条件(ctx.身份.projectId, 账户.id, "收款方")}
                    or ${事件角色条件(ctx.身份.projectId, 账户.id, "付款方")})`,
        ])

  const 单笔口径 =
    "单笔最大取资金交易事件（CNY、未排除、经基 1 涉及本账户），同样受时间窗限制（occurred_at 不在窗口内或无时间的事件不入榜）；" +
    "方向按参与者角色（付款方 / 收款方）过滤；只有笔录人工关系、没有对应流水事件的笔不在榜上"
  const 缺口 = [
    ...相关上游缺口(汇总结果.缺口),
    ...(数据.外币行数 > 0
      ? ["外币行数按明细行的 counterparty/counterparty_name/owner_account/caller/callee 精确匹配（未做模糊匹配）"]
      : []),
    单笔口径,
  ]
  if (账户方向汇总量 === 0)
    缺口.push(`所选方向（${方向}）在本时间窗内没有人民币转账关系`)
  if (对手id !== undefined && 对手排行.length === 0) 缺口.push("与所选对手没有符合条件的往来")
  if (无时间条数 > 0) 缺口.push(`${无时间条数} 条资金交易事件没有发生时间，已按时间窗排除`)
  if (无角色条数 > 0)
    缺口.push(`${无角色条数} 条资金交易事件没有参与者角色，无法按方向过滤`)
  // 真截断才写（与 `截断缺口` / aggregate_money 的对手方口径一致）：没满不制造假警报。
  if (单笔最大.length === 单笔最大上限) 缺口.push(`单笔最大已截到前 ${单笔最大上限} 条，可能还有更多`)
  const 件数 = (方向名: "入" | "出") => 汇总.find((行) => 行.方向 === 方向名)?.笔数 ?? 0
  // 身份档由 `aggregate_money` 算好（它已查询 2 次），这里只透传：信封 + 摘要后缀 + 口径（§3.8.4）。
  const 身份们 = 汇总结果.身份 ?? []
  // `对手排行` 按「对手 + 方向」分行：同一对手有来有回是 2 行，摘要不能当「2 个对手」（m2）。
  const 对手个数 = new Set(对手排行.map((行) => 行.对手方)).size
  return {
    摘要:
      `「${args.账户}」资金流：入 ${件数("入")} 笔 / ${合计("入")}，出 ${件数("出")} 笔 / ${合计("出")}；` +
      `前 ${对手个数} 个对手、单笔最大 ${单笔最大.length} 条、人说的 ${数据.人说的笔.length} 笔` +
      (方向 === "全部" ? "" : `（已按「${方向}」过滤）`) +
      身份后缀(身份们),
    数据: {
      笔数,
      收入合计: 合计("入"),
      支出合计: 合计("出"),
      首末: 数据.首末,
      汇总,
      对手排行,
      单笔最大,
      人说的笔: 数据.人说的笔,
      集中度,
      外币行数: 数据.外币行数,
    },
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
    口径:
      "汇总、对手方、外币行数、空原因与 aggregate_money 完全一致（账户归属按基 2：恰好一端落在本账户 ∪ 唯一户名对齐者）；" +
      "收支分列不相抵；首末为口径内最早 first_at 与最晚 last_at（不受方向影响）；" +
      "集中度 = 同方向前 3 对手金额 ÷ 该方向合计（合计取汇总行，不因对手排行截断而少计），百分比保留一位小数（近似值，合计仍以 numeric 字符串为准）；" +
      "指定「对手」时汇总、首末、对手排行、单笔最大与集中度同口径缩到该对手（集中度分母随之缩减，接近 100% 不表示集中度）；" +
      单笔口径 +
      "。" +
      "人说的笔与 aggregate_money 同口径（source_kind=human 的转账关系逐行列一条，与流水栏各列一条）；" +
      "起止、方向与对手同样作用于人说的笔" +
      // 尾标点必须落在**整句末尾**：无身份档时也以「。」收尾；`身份口径` 自带尾标点，不重复加。
      (身份们.length === 0 ? "。" : "；" + 身份口径),
    缺口,
    空原因: null,
    出处: 单笔最大.slice(0, 3).map((条) => ({
      事实: `单笔 ${条.金额} 元（${条.摘要 ?? "无摘要"}）`,
      代表: 条.id,
      可下钻: "get_citation",
    })),
    下一步: [
      { 工具: "query_rows", 参数: { 账户: args.账户 }, 为什么: "看大额明细行（含余额与对方户名）" },
      { 工具: "explore_entity", 参数: { 实体: args.账户 }, 为什么: "看这个账户的关系圈与事件" },
      { 工具: "query_timeline", 参数: { 实体: args.账户 }, 为什么: "看同期的其他事件" },
    ],
  }
}

/**
 * 交叉分析：共同关联（关系另一端的交集）＋ 共同时空（事件参与者同时含两人）。
 *
 * 共同关联**每侧各查一次**再在 JS 求交：合成一条 `or` 查询再 `limit 500` 会让一方的边
 * 把配额吃光，另一方的交集被静默截断。
 *
 * 共同时空走共享的 `事件参与者条件`：参与者表（本人 / 正向对齐代表 / 唯一户名对齐到本账户的
 * 人或组织）∪ `participants` 文本回退（规范值 ∪ 别名）。
 * 只比 text[] 会让「按人查」看不到表格卡片的事件（表格参与者是账户）。
 */
export async function find_crossings(
  ctx: 工具上下文,
  args: { 甲: string; 乙: string; 起?: number; 止?: number; 含未验证?: boolean },
): Promise<工具结果> {
  校验时间窗(args)
  const 甲 = await 解析实体(ctx, args.甲, "甲")
  const 乙 = await 解析实体(ctx, args.乙, "乙")
  // 同一实体自交没有意义；交叉条件换掉 `participants @>` 后，甲乙同值时两条相同条件恒真，
  // 所以解析后直接 `bad_input`。只比 id 挡不住「同一规范值、不同类型」的两行。
  if (甲.id === 乙.id || 甲.value === 乙.value) {
    throw new 工具错误("bad_input", `甲和乙是同一个实体（或同一规范值）：${甲.value}，找自己与自己的交叉没有意义`)
  }
  const 身份表 = await 读身份标注(ctx.db, ctx.身份.projectId, [
    { id: 甲.id, 类型: 甲.type, 值: 甲.value },
    { id: 乙.id, 类型: 乙.type, 值: 乙.value },
  ])
  const 身份们 = [身份表.get(甲.id), 身份表.get(乙.id)].filter((a): a is 身份标注 => a !== undefined)
  const 后缀 = 身份后缀(身份们)
  const 甲称呼 = 实体称呼(甲, args.甲)
  const 乙称呼 = 实体称呼(乙, args.乙)

  /**
   * 一侧的「另一端」集合（已并入户名对齐代表，与 `关系圈` 的分组键同口径）。
   * 账户按基 2：恰好一端落在 `账户归属集`（XOR，内部往来不产生邻居）；
   * 人 / 组织保持「端点等于自己」。另一端若是唯一户名对齐到某账户的人/组织，取其代表。
   */
  const 另一端们 = async (实体: 实体解析): Promise<{ 值们: string[]; 用满: boolean }> => {
    // 基 2 的分派只从 `case-party.关系归属口径` 取（与档案 / 关系圈 / 关系图同源，`#002-06`）。
    const { from属于, 触达: 命中 } = 关系归属口径({
      projectId: ctx.身份.projectId,
      ids: 实体.ids,
      类型: 实体.type,
      从: sql`r.from_id`,
      到: sql`r.to_id`,
    })
    const 值们 = rowsOf(
      await ctx.db.execute(sql`
        select coalesce(对齐.代表, 另一个.id) as 邻端
          from auth.case_relation r
          join auth.case_entity 另一个
            on 另一个.project_id = r.project_id
           and 另一个.id = case when ${from属于} then r.to_id else r.from_id end
           and 另一个.trust_state <> '已排除'
          left join lateral ${户名对齐(ctx.身份.projectId, sql`另一个.id`, sql`另一个.type`, sql`另一个.canonical_value`)} 对齐 on true
         where r.project_id = ${ctx.身份.projectId} and r.trust_state <> '已排除'
           and ${命中}
         order by 邻端 asc
         limit ${每侧关系上限}
      `),
    ).map((行) => String(行.邻端))
    return { 值们, 用满: 值们.length === 每侧关系上限 }
  }
  // 顺序执行：夹具把多条连接汇进同一个 PG 会话，不并发建两份语句缓存。
  const 侧甲 = await 另一端们(甲)
  const 侧乙 = await 另一端们(乙)
  const 乙集 = new Set(侧乙.值们)
  const 交集 = [...new Set(侧甲.值们)].filter((id) => 乙集.has(id))

  const 共同关联 =
    交集.length === 0
      ? []
      : rowsOf(
          await ctx.db.execute(sql`
            select id, type, canonical_value as value, trust_state
              from auth.case_entity
             where project_id = ${ctx.身份.projectId} and trust_state <> '已排除'
               and id in (${sql.join(
                 交集.map((id) => sql`${id}`),
                 sql`, `,
               )})
             order by value asc, id asc
          `),
        ).map((行) => ({
          id: String(行.id),
          type: String(行.type),
          value: String(行.value),
          trust_state: String(行.trust_state),
        }))

  const 时空条件: SQL[] = [
    sql`project_id = ${ctx.身份.projectId}`,
    事件参与者条件(ctx, 甲),
    事件参与者条件(ctx, 乙),
    sql`trust_state <> '已排除'`,
  ]
  const 可见 = 模板可见条件(args.含未验证)
  if (可见 !== undefined) 时空条件.push(可见)
  if (args.起 !== undefined) 时空条件.push(sql`occurred_at is not null and occurred_at >= ${args.起}`)
  if (args.止 !== undefined) 时空条件.push(sql`occurred_at is not null and occurred_at <= ${args.止}`)
  const 时空行们 = rowsOf(
    await ctx.db.execute(sql`
      select id, type, occurred_at, occurred_raw, precision,
             array_to_json(participants)::text as participants, summary
        from auth.case_event
       where ${sql.join(时空条件, sql` and `)}
       order by occurred_at desc nulls last, id asc
       limit ${共同时空上限}
    `),
  )
  // §9.1：本工具没有「含已排除」开关 ⇒ 参与者里的已排除实体规范值恒剔除
  // （唯一出处 `case-party.已排除规范值`，`#002-06`）。
  const 已排除值 = 时空行们.length === 0 ? new Set<string>() : await 已排除规范值(ctx.db, ctx.身份.projectId)
  const 共同时空 = 时空行们.map((行) => ({
    id: String(行.id),
    type: String(行.type),
    occurred_at: 行.occurred_at as number | null,
    occurred_raw: 行.occurred_raw as string | null,
    precision: 行.precision as string | null,
    participants: 解JSON<string[]>(行.participants, []).filter((项) => !已排除值.has(项)),
    summary: 行.summary as string | null,
  }))

  const 空 = 共同关联.length === 0 && 共同时空.length === 0
  const 缺口 = [
    "按关系连通算；同一实体若被拆成两条未合并的实体，交集会漏",
    `共同时空最多 ${共同时空上限} 条（按 occurred_at 倒序）`,
  ]
  if (侧甲.用满 || 侧乙.用满) 缺口.push("每侧最多取 500 条关系，交集可能不全")
  if (共同时空.length === 共同时空上限) 缺口.push(`共同时空已截到前 ${共同时空上限} 条，可能还有更多`)
  缺口.push("共同时空按事件参与实体判；只覆盖已抽成事件的时空点")

  return {
    摘要: 空
      ? `${甲称呼}与${乙称呼}没有共同关联，也没有共同时空${后缀}`
      : `${甲称呼}与${乙称呼}共同关联 ${共同关联.length} 个、共同时空 ${共同时空.length} 条${后缀}`,
    数据: 空 ? null : { 共同关联, 共同时空 },
    口径:
      "共同关联取与甲、乙各自相连且非「已排除」的关系的另一端实体（账户按基 2：恰好一端落在本账户 ∪ 唯一户名对齐者，内部往来不产生邻居；另一端并入户名对齐代表），两侧各至多 500 条后在服务端求交；" +
      "甲、乙均先按 id、再按规范值解析，规范值跨类型可重名时取最新创建的一行，同创建时间再按 type 升序、id 升序取第一条；" +
      "按规范值查询时合并同值多行的关系；" +
      "共同时空按事件归属判定：参与者表命中两人的本人 / 正向对齐代表 / 唯一户名对齐到其账户的人或组织，" +
      "或 participants 文本回退命中各自归属值集（规范值 ∪ 别名）；时间按 occurred_at 闭区间；" +
      "共同时空的参与者里「已排除」实体的规范值已剔除。" + 身份口径,
    缺口: 空 ? [...缺口, "共同关联与共同时空都为空：两侧在时间窗内没有可求交的边或事件"] : 缺口,
    空原因: 空 ? "无匹配行" : null,
    出处: 空
      ? []
      : [{ 事实: `「${args.甲}」与「${args.乙}」的交叉`, 代表: String(甲.id), 可下钻: "get_citation" }],
    下一步: 空
      ? [{ 工具: "query_relations", 参数: { 实体: args.甲 }, 为什么: "先看这一侧自己的关系，确认边是否已抽出来" }]
      : [{ 工具: "query_events", 参数: {}, 为什么: "共同时空往往是通话或同行，可按时间窗查事件" }],
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
  }
}

const 探索事件上限 = 10

/** 探索类空信封：七字段齐、数据为 null（空原因非空时数据必须为空）。 */
function 探索空信封(input: {
  主体: string
  空原因: 空原因值
  缺口: readonly string[]
  下一步: readonly 下一步项[]
  口径: string
  身份?: readonly 身份标注[]
}): 工具结果 {
  return {
    摘要: input.主体,
    数据: null,
    口径: input.口径,
    缺口: input.缺口,
    空原因: input.空原因,
    出处: [],
    下一步: input.下一步,
    ...(input.身份 === undefined || input.身份.length === 0 ? {} : { 身份: input.身份 }),
  }
}

/**
 * 探索结果里**被查询主体**的身份档（01 §3.8.4）：只有「人」与「账户」标三档
 * （与 `query_entities` 同范围）；组织 / 号码等不标。关系圈对方与事件参与者也不标
 * ——与 `query_timeline` / `query_relations` 一致，只标被查询主体。
 */
async function 主体身份(ctx: 工具上下文, 实体: 实体解析): Promise<readonly 身份标注[]> {
  if (实体.type !== "人" && 实体.type !== "账户") return []
  const 表 = await 读身份标注(ctx.db, ctx.身份.projectId, [
    { id: 实体.id, 类型: 实体.type, 值: 实体.value },
  ])
  return [...表.values()]
}

/**
 * 一个实体的一次性视图（09 §4.1）：档案 + 关系圈 + 最近事件 + 全量计数。
 *
 * 档案、事件与全量计数直接复用 `实体档案()`（11 §5），关系圈复用 `关系圈()`，
 * 2 跳邻域复用 `关系图()`——三个口径各有唯一出处，这里只做拼装（`#002-06`）。
 * 参与者摘要走 T7 收成的 `参与者视图`（含已排除 = false），不自己拼参与者文本。
 */
export async function explore_entity(
  ctx: 工具上下文,
  args: {
    实体: string
    起?: number
    止?: number
    跳数?: number
    限制?: number
    /** AI 出口的模板可见性（§11.1）：默认不含未验证模板产出的卡片。 */
    含未验证?: boolean
  },
): Promise<工具结果> {
  校验时间窗(args)
  const 跳数 = args.跳数 ?? 1
  if (跳数 !== 1 && 跳数 !== 2)
    throw new 工具错误("bad_input", `跳数只能是 1 或 2，收到 ${String(args.跳数)}`)
  let 实体: 实体解析
  try {
    实体 = await 解析实体(ctx, args.实体, "实体")
  } catch (错) {
    if (!(错 instanceof 工具错误) || 错.code !== "not_found") throw 错
    const 份数 = await 未解析材料数(ctx)
    if (份数 > 0)
      return 探索空信封({
        主体: `「${args.实体}」查不到：项目里还有 ${份数} 份材料尚未解析，现在还不能断定没有这个实体`,
        空原因: "材料未解析",
        缺口: [未翻译缺口(份数)],
        下一步: [材料未翻译下一步],
        口径:
          "实体先在实体表按 id / 规范值 / 未撤销户名解析；解析不到时若项目内仍有未解析材料，不把「查无此实体」当结论。",
      })
    return 探索空信封({
      主体: `本项目里找不到实体「${args.实体}」`,
      空原因: "无此实体",
      缺口: [],
      下一步: [{ 工具: "query_entities", 参数: { 关键词: args.实体 }, 为什么: "换个说法或按类型再找一次" }],
      口径: "实体按 id、规范值、未撤销的户名别名解析；解析不到就是本项目没有它。",
    })
  }
  // 事件列表、事件总数与待确认计数都出自 `实体档案`，可见性也只在它一处（`#002-06`）。
  const 档案 = await 实体档案(ctx.db, {
    projectId: ctx.身份.projectId,
    id: 实体.id,
    含未验证: args.含未验证,
  })
  if (档案 === undefined)
    return 探索空信封({
      主体: `实体「${实体.value}」已排除或不属于本项目`,
      空原因: "无此实体",
      缺口: [],
      下一步: [
        { 工具: "query_entities", 参数: { 关键词: 实体.value, 含已排除: true }, 为什么: "确认它是不是被排除了" },
      ],
      口径: "默认不含「已排除」的实体（09 §9.1）。",
    })
  const 无事实 = 档案.关系总数 === 0 && 档案.事件总数 === 0
  if (无事实) {
    const 身份们 = await 主体身份(ctx, 实体)
    return 探索空信封({
      主体: `「${实体.value}」在档案里没有任何关系或事件${身份后缀(身份们)}`,
      空原因: "实体存在但无任何事实",
      缺口: [],
      下一步: [
        { 工具: "query_entities", 参数: { 关键词: 实体.value }, 为什么: "确认实体名与类型；事实可能还没从材料里抽出来" },
      ],
      口径:
        "关系与事件都按基 1 / 基 2 的归属判定统计（与实体档案同口径）。" +
        (身份们.length === 0 ? "" : 身份口径),
      身份: 身份们,
    })
  }
  // 身份档只标被查询主体：同名的人被探索时，摘要必须写明「未核实身份」（§3.8.4）。
  const 身份们 = await 主体身份(ctx, 实体)

  const 圈范围 = { projectId: ctx.身份.projectId, id: 实体.id, type: 实体.type, 起: args.起, 止: args.止 }
  const 圈结果 = await 关系圈(ctx.db, 圈范围)
  const 圈 = 圈结果.项们
  // 关系圈 where 丢掉的三类关系（内部往来 / 纯外币 / 归属歧义）必须进缺口，否则
  // 「关系总数 4、对方数 2、关系圈 1 组」自相矛盾（09 §5.2 纪律 2）。
  const 遗漏 = await 关系圈遗漏(ctx.db, 圈范围)
  const 邻域 =
    跳数 === 2 ? await 关系图(ctx.db, { projectId: ctx.身份.projectId, id: 实体.id, 跳数: 2 }) : undefined
  // `限制` 只管事件列表的条数（默认 10）；关系圈上限固定 10、邻域沿用关系图自己的 50。
  const 事件上限 = args.限制 === undefined ? 探索事件上限 : 归一化限制(args.限制)
  const 原始事件 = 档案.事件.slice(0, 事件上限)
  const 参与者 = await 参与者视图(
    ctx,
    原始事件.map((条) => ({ id: 条.id, participants: 条.participants })),
    false,
  )
  const 事件 = 原始事件.map((条) => ({
    id: 条.id,
    类型: 条.type,
    时间: 条.occurred_at,
    参与者: 参与者.get(条.id)?.摘要 ?? [],
    摘要: 条.summary,
    信任态: 条.trust_state,
  }))
  // `实体档案` 的缺口讲的是它自己的 200/100/500 上限；本工具不返回 `档案.关系` 与
  // `档案.引用`，整份透传会让模型收到「数据说的关系只显示 200 条」却一条关系都没拿到。
  // 只保留与本工具交付数据相关的条目；事件那条由下面按**实际交付条数**重写。
  // 判定走 `case-entity-list.ts` 导出的 `是档案截断缺口` / `是档案归属缺口`
  // （文案与过滤同一契约，不按字面前缀跨模块耦合）。归属缺口在本工具里由下面
  // `遗漏缺口` 用「关系圈」措辞重报，档案版本必须挡掉。
  const 相关档案缺口 = (档案.缺口 ?? []).filter(
    (句) => !是档案截断缺口(句) && !是档案归属缺口(句),
  )
  const 遗漏缺口 = [
    ...(遗漏.纯外币 > 0
      ? [`${遗漏.纯外币} 条关系金额为 0.00 且笔数含外币（外币金额不进关系圈）`]
      : []),
    ...(遗漏.内部往来 > 0
      ? [`${遗漏.内部往来} 条关系两端都在本账户归属集内（账户内部往来），未计入关系圈`]
      : []),
    ...(遗漏.归属歧义 > 0
      ? [`${遗漏.归属歧义} 条关系因户名对应多个账户未归属本账户（fail-closed，不猜）`]
      : []),
  ]
  // 真截断才写，并写**实际交付条数**（`档案.事件` 自己最多 100 条；写请求上限会谎报）。
  const 事件缺口 =
    档案.事件总数 > 事件.length ? [`事件只列最近 ${事件.length} 条，全量 ${档案.事件总数} 条`] : []
  const 缺口 = [
    ...相关档案缺口,
    `关系圈按对方聚合、最多 ${关系圈上限} 组（按金额降序）`,
    // 真截断才写：组总数来自 `count(*) over()`（GROUP BY 之后、LIMIT 之前）。
    ...(圈.length === 关系圈上限 && 圈结果.组总数 > 关系圈上限
      ? [`关系圈已截到前 ${关系圈上限} 组，共 ${圈结果.组总数} 组`]
      : []),
    ...遗漏缺口,
    ...事件缺口,
    ...(邻域?.缺口 ?? []),
  ]
  return {
    摘要: `${档案.一句话}关系圈 ${圈.length} 组${邻域 === undefined ? "" : `；两跳邻域 ${邻域.节点.length} 个节点`}${身份后缀(身份们)}`,
    数据: {
      档案: {
        type: 档案.type,
        subtype: 档案.subtype ?? null,
        canonical_value: 档案.canonical_value,
        aliases: 档案.aliases,
        attrs: 档案.attrs,
        trust_state: 档案.trust_state,
      },
      关系圈: 圈,
      事件,
      总数: { 关系总数: 档案.关系总数, 对方数: 档案.对方数, 事件总数: 档案.事件总数 },
      ...(邻域 === undefined ? {} : { 邻域 }),
    },
    ...(身份们.length === 0 ? {} : { 身份: 身份们 }),
    口径:
      "档案、事件与全量计数复用实体档案（关系按基 2、事件按基 1 归属）；" +
      "关系圈按对方代表分组、只收人民币笔数 > 0 的关系、前 10（对方展示优先户名对齐的人名）；" +
      "次数与金额同为人民币口径（times_cny 缺失时回退 times）；" +
      "起止只作用于关系圈（档案 / 事件 / 总数 / 邻域均为全时段，不受起止影响）；" +
      "跳数=2 的两跳邻域复用关系图（节点上限 50、截断进缺口）。" +
      (身份们.length === 0 ? "" : 身份口径 + "本工具只标被查询主体（关系圈对方与事件参与者不标）。"),
    缺口,
    空原因: null,
    出处: [{ 事实: `实体「${实体.value}」的档案`, 代表: 实体.id, 可下钻: "get_citation" }],
    下一步: [
      ...(实体.type === "账户" || 圈.length > 0
        ? [
            ...(实体.type === "账户"
              ? [
                  {
                    工具: "money_flow",
                    参数: { 账户: 实体.value },
                    为什么: "看这个账户的收支与对手排行",
                  },
                ]
              : []),
            {
              工具: "query_relations",
              参数: { 实体: 实体.value },
              为什么: 实体.type === "账户" ? "看这个账户的原始关系" : "看构成关系圈的原始关系",
            },
          ]
        : []),
      ...(档案.事件总数 > 0
        ? [{ 工具: "query_timeline", 参数: { 实体: 实体.value }, 为什么: "按时间顺序看它的事件" }]
        : []),
    ],
  }
}

// ───────────────────────── P4：数据源档案三个工具 ─────────────────────────
//
// 三个工具与 HTTP 出口（`case-ui-routes.ts`）走**同一套 DAO**：建档规则（指纹 → 格式缓存 →
// 表头映射、冲突/覆盖、幂等复用）只在 `case-source-profile-store.ts` 写一份（`#002-06`）。
// 项目一律取自身份（`ctx.身份.projectId`），模型只能传材料 / 档案 id，不能传 projectId。

export async function list_source_profiles(
  ctx: 工具上下文,
  args: { 含撤销?: boolean },
): Promise<工具结果> {
  const list = await 列出数据源档案(ctx.db, {
    projectId: ctx.身份.projectId,
    含撤销: args.含撤销 === true,
  })
  // 空列表不能回 `{ list: [] }`＋非 null 空原因：信封的「空」只认 `null` 与空数组
  // （`case-envelope.ts` 的 `数据为空`），对象不算空 ⇒ 服务端会折成 tool_failed。
  // `空原因` 用 `无匹配行`：它是「任何记录都没命中」的兜底（`09` §3.5）；`对象未登记`
  // 只属于 `query_timeline`（实体不在事件参与者集合里），借来用会让模型把「没有档案」
  // 讲成「对象没登记」。
  const 空 = list.length === 0
  return {
    摘要: `本项目共有 ${list.length} 个数据源档案`,
    数据: 空 ? null : { list },
    口径: args.含撤销 === true ? "含已撤销" : "只看未撤销",
    缺口: [],
    空原因: 空 ? "无匹配行" : null,
    出处: [],
    下一步: [],
  }
}

export async function build_source_profile(
  ctx: 工具上下文,
  args: { 材料: string; 工作表?: string; 名称?: string; 覆盖?: boolean },
): Promise<工具结果> {
  try {
    const 回执 = await 建数据源档案(ctx.db, {
      projectId: ctx.身份.projectId,
      materialId: args.材料,
      ...(args.工作表 === undefined ? {} : { 工作表: args.工作表 }),
      ...(args.名称 === undefined ? {} : { name: args.名称 }),
      ...(args.覆盖 === undefined ? {} : { 覆盖: args.覆盖 }),
    })
    return {
      摘要: 回执.created ? "已建立数据源档案" : "已复用或更新数据源档案",
      数据: 回执,
      口径: "从该材料的 format_fingerprints 读回表头与映射；只建本项目档案",
      缺口: [],
      空原因: null,
      出处: [],
      下一步: [],
    }
  } catch (错误) {
    if (错误 instanceof 档案错误) {
      throw new 工具错误(错误.code === "material_not_found" ? "not_found" : "bad_input", 错误.message)
    }
    throw 错误
  }
}

export async function revoke_source_profile(
  ctx: 工具上下文,
  args: { 档案: string },
): Promise<工具结果> {
  const 撤销 = await 撤销数据源档案(ctx.db, { projectId: ctx.身份.projectId, id: args.档案 })
  if (!撤销) throw new 工具错误("not_found", "没有这个档案或已撤销")
  return {
    摘要: "已撤销数据源档案",
    数据: { ok: true },
    口径: "只撤销本项目档案",
    缺口: [],
    空原因: null,
    出处: [],
    下一步: [],
  }
}

// ───────────────────────── 017 US2：材料移动（write） ─────────────────────────

/**
 * 沙箱根判据（同 `case-hgraph-tools.ts` 的 `沙箱根`；那个函数是私有的，不为它去改图工具模块）。
 *
 * 缺了就抛普通 `Error`（折成 `tool_failed`），**不拿空根拼路径**——空根会落到进程 cwd 上，
 * 可能悄悄读到 / 搬到别的目录（契约 §3.1）。
 */
function 移动沙箱根(ctx: 工具上下文): string {
  if (ctx.workspaceRoot === undefined) {
    throw new Error("工具上下文缺 workspaceRoot：move_material 必须在 MCP 分发入口注入沙箱根")
  }
  return ctx.workspaceRoot
}

/** 项目根相对、`/` 分隔（与 `file.ts` 的 `relativePath` 同形，判据不另写一份）。 */
const 归一相对 = (根: string, 绝对: string): string => relative(根, 绝对).split(sep).join("/")

/**
 * 两个路径是否**同一个文件**（同一性判据，`#006-23`）。
 *
 * 按字面比路径在 win32 上挡不住 `材料/00-材料登记表.MD`（NTFS 大小写不敏感）；`realpath`
 * 也不能当判据——它保留调用方的大小写。`dev`/`ino` 用 `{ bigint: true }` 取**精确值**
 * （win32 的 ino 会超过 2^53，普通 `Number` 已被四舍五入）。任一侧 `stat` 失败 ⇒ 不是同一文件。
 */
async function 是同一文件(甲: string, 乙: string): Promise<boolean> {
  const [甲信息, 乙信息] = await Promise.all([
    stat(甲, { bigint: true }).catch(() => undefined),
    stat(乙, { bigint: true }).catch(() => undefined),
  ])
  return (
    甲信息 !== undefined && 乙信息 !== undefined && 甲信息.dev === 乙信息.dev && 甲信息.ino === 乙信息.ino
  )
}

/**
 * 不覆盖地移动：`link(源, 目标)` 取得目标名，成功后再 `unlink(源)`。
 *
 * 原子的是**判据**：`link` 对已存在的目标抛 `EEXIST`，这才是「不覆盖」的原子保证。
 * 移动本身由 link → unlink 两步完成——崩在中间只会留下两份硬链接（内容不丢），
 * 重试会被 `move_material` ⑨ 的同名预检拒掉。
 *
 * 为什么不用 `rename(2)`：POSIX 与 win32 上目标已存在时它都**静默替换**（Node 实测：
 * 不抛错，目标被源覆盖、源消失），所以「不覆盖」不能靠它。前提是源与目标**同卷**——
 * `move_material` 的 `realInside` 已保证两者在同一项目树内。不支持硬链接的卷（部分
 * SMB/网络盘）会失败并折 `tool_failed`：这是有意的严格取舍——宁可报错，也不接受静默覆盖。
 */
export async function 移动文件不覆盖(源: string, 目标: string): Promise<void> {
  try {
    await link(源, 目标)
  } catch (错误) {
    const 码 = typeof 错误 === "object" && 错误 !== null ? Reflect.get(错误, "code") : undefined
    if (码 === "EEXIST" || 码 === "ENOENT")
      throw new 工具错误("bad_input", "目标位置已经有同名文件，或源已经不在原处")
    throw 错误
  }
  try {
    await unlink(源)
  } catch (错误) {
    const 码 = typeof 错误 === "object" && 错误 !== null ? Reflect.get(错误, "code") : undefined
    // 源已在 link 后被外部删除：目标就是移动终态，**不能**回滚——否则两份都没了。
    if (码 === "ENOENT") return
    // 只有源仍指向同一 inode 才回滚：源名可能被外部进程换成目录/别的文件，此时
    // 直接删目标会抹掉原始内容的唯一留存。同一性判据复用 `是同一文件`（dev/ino）。
    if (await 是同一文件(源, 目标)) await unlink(目标).catch(() => {})
    throw 错误
  }
}

/**
 * 把 `材料/` 下的一份普通文件移到另一个已存在的材料子目录（017 FR-028 / FR-029）。
 *
 * 契约 `contracts/move-material-tool.md` §3 的 11 步**按序**执行：归档冻结 → 按属主拼项目根 →
 * `inside` → 顶层 `材料/` → `inGitOf` → 台账 / 目录根 → `lstat` 普通文件 → 目标目录存在 →
 * `realInside` → 同名拒 → 不覆盖移动（`link` + `unlink`） → `迁移材料路径`。
 *
 * 本工具**有意不加入** `写工具名`（`case-mcp-server.ts` 的 ②b 属主门）：HTTP 的移动 / 改名是
 * 成员级，加入会变成「UI 能移、AI 不能移」的第二套口径（契约 §2 末段）。这是**有意的例外**，
 * 不要「顺手补上」——`写工具名` 注释里那句「新增写工具必须加一行」不适用于它。
 */
export async function move_material(
  ctx: 工具上下文,
  args: { 路径: string; 目标目录: string },
): Promise<工具结果> {
  // ⑥ 归档冻结：MCP 入口没有 HTTP 的 `projectLocationLayer`，写操作必须自己补。落在**任何
  // 文件系统访问之前**——路径在不在，只有过了这道门才该被问到。判据只此一份：
  // `archiveStatesOf` 的「键缺席 = 未归档」，再交给核心的 `ProjectMembership.frozen`，
  // 不在这里写第二份 `archived === true`（`#002-06`）。
  const 归档 = await archiveStatesOf(ctx.db, [ctx.身份.projectId])
  if (ProjectMembership.frozen(归档.get(ctx.身份.projectId)?.archived ?? false)) {
    throw new 工具错误("forbidden", "项目已归档，不能改动")
  }

  // ① 项目根**恒按属主**拼：共享项目的文件在属主沙箱里（契约 §3.1）。不自己
  //    `join(workspaceRoot, userId, projectId)`——那样成员永远找不到材料。
  const 属主 = await 项目属主(ctx.db, ctx.身份.userId, ctx.身份.projectId)
  const 项目根 = projectDirectory(移动沙箱根(ctx), 属主, ctx.身份.projectId)

  // ② 词法越界：文案沿用 HTTP `handleTransfer`（不把绝对路径回显给模型）。
  const 源 = inside(项目根, args.路径)
  if (源 === undefined) throw new 工具错误("bad_input", "源路径越出项目目录")
  const 目标目录 = inside(项目根, args.目标目录)
  if (目标目录 === undefined) throw new 工具错误("bad_input", "目标目录越出项目目录")

  // ③ 顶层目录必须是 `材料`（源与目标各判一次；分隔符不分平台，写法同 `file.ts` 的 `inGit`）。
  const 顶层 = (绝对: string): string => 归一相对(项目根, 绝对).split(/[\\/]/)[0] ?? ""
  if (顶层(源) !== 材料目录名) throw new 工具错误("bad_input", `只能移动「${材料目录名}/」下的文件`)
  if (顶层(目标目录) !== 材料目录名)
    throw new 工具错误("bad_input", `目标目录必须是「${材料目录名}/」下的子目录`)

  // ④ 版本库元数据（判据只在 `inGitOf` 一份）。
  if (inGitOf(项目根, 源) || inGitOf(项目根, 目标目录))
    throw new 工具错误("bad_input", GIT_LOCKED)

  // ⑤ 台账是材料目录内唯一可写文件，不得被移走；`材料/` 根是目录，不是一份文件。
  //    判**文件同一性**（dev/ino），不按字面比路径：win32 大小写不敏感，`00-材料登记表.MD`
  //    与规范名是同一个文件（`#006-23`）；`realpath` 在 win32 保留调用方大小写，不能当判据。
  //    字面比较保留在或的前面：源不存在时 `stat` 拿不到，仍按规范写法给出同一条拒因。
  const 相对源 = 归一相对(项目根, 源)
  if (相对源 === 材料目录名 || (await 是同一文件(源, join(项目根, 材料目录名))))
    throw new 工具错误("bad_input", `不能移动「${材料目录名}/」目录本身`)
  if (
    相对源 === `${材料目录名}/00-材料登记表.md` ||
    (await 是同一文件(源, join(项目根, 材料目录名, "00-材料登记表.md")))
  )
    throw new 工具错误("bad_input", "材料登记表不能移动")

  // ⑥ 源必须是**普通文件**：`lstat` 不跟链接 ⇒ 符号链接与目录都落在这条之外（本工具只搬文件，
  //    不搬目录，故不需要 HTTP 的 ROOT_UNMOVABLE / INTO_ITSELF 两条守卫）。
  const 源信息 = await lstat(源).catch(() => undefined)
  if (源信息 === undefined) throw new 工具错误("bad_input", "源文件不存在")
  if (!源信息.isFile()) throw new 工具错误("bad_input", "移动只能对普通文件做")

  // ⑦ 目标目录必须**存在且是目录**（`stat` 跟链接；链接是否逃逸由下一步判）。
  const 目录信息 = await stat(目标目录).catch(() => undefined)
  if (目录信息 === undefined || !目录信息.isDirectory())
    throw new 工具错误("bad_input", "目标目录不存在")
  // schema（契约 §1.1）要的是「『材料/』下**子目录**」：`材料/` 根本身不是落点（§3 第 7 步只说
  // 「存在且是目录」，措辞不足）。同一性判据与台账守卫同源，`材料/` 的大小写/别名变体一并挡住。
  const 相对目标目录 = 归一相对(项目根, 目标目录)
  if (相对目标目录 === 材料目录名 || (await 是同一文件(目标目录, join(项目根, 材料目录名))))
    throw new 工具错误("bad_input", `目标目录必须是「${材料目录名}/」下的子目录`)

  // ⑧ 词法上在项目里 ≠ 真身在项目里。`realInside` 要**已存在**的路径，故排在 `stat` 之后；
  //    调用方式照 `hgraph-ops.ts`：`Effect.runPromise(realInside(...))`，不在工具层重写判据。
  const [源目录在内, 目标目录在内] = await Promise.all([
    Effect.runPromise(realInside(项目根, dirname(源))),
    Effect.runPromise(realInside(项目根, 目标目录)),
  ])
  if (!源目录在内 || !目标目录在内) throw new 工具错误("bad_input", LINK_ESCAPE)

  // ⑨ 目标 = 目标目录 + 源的末段；已存在 ⇒ 拒（不改名、不覆盖，FR-029）。
  //    预检只为**文案**（快速、可读）；真正的竞态由 ⑩ 的原子原语兜住。
  const 目标 = join(目标目录, basename(源))
  if (await lstat(目标).then(() => true, () => false))
    throw new 工具错误("bad_input", "目标位置已经有同名文件")

  // ⑩ 不覆盖移动（`link` + `unlink`）：`rename` 会静默替换已存在的目标，不能用；
  //    `EEXIST` / `ENOENT` 由 `link` 提供（预检与真写之间的竞态），文案与 HTTP `file.ts` 逐字一致。
  await 移动文件不覆盖(源, 目标)

  // ⑪ 文件已移动后同步材料路径。失败**不回滚**：原因写进 `缺口`，返回仍是成功信封
  //    （与 HTTP `同步材料路径` 的 WARN 语义一致）。`作业目录` 是沙箱根相对前缀、按属主拼。
  const 新相对 = 归一相对(项目根, 目标)
  const 缺口: string[] = []
  let 已同步 = true
  try {
    await 迁移材料路径(ctx.db, {
      projectId: ctx.身份.projectId,
      旧相对: 相对源,
      新相对,
      作业目录: `${属主}/${ctx.身份.projectId}`,
    })
  } catch (错误) {
    已同步 = false
    const 类型 = 错误 instanceof Error && 错误.name !== "" ? 错误.name : typeof 错误
    缺口.push(`材料路径未同步（${类型}）：下次解析会按新路径自愈`)
  }

  // ⑫ 归档搬空收件箱的子目录后不留空夹。与 HTTP 移动**同一个函数**（`清理归档空目录`）：
  //    只在源就在 `材料/00-待归档/` 之下时动手，只删空目录；失败不让移动报错。
  const 清掉 = await 清理归档空目录(项目根, 源)

  return {
    摘要: `已移动 1 份：${相对源} → ${归一相对(项目根, 目标目录)}${清掉.length > 0 ? `；收件箱清掉 ${清掉.length} 个空目录` : ""}`,
    数据: [{ 旧路径: 相对源, 新路径: 新相对, 材料路径已同步: 已同步 }],
    口径: "只移动、不改名；材料路径由服务端迁移，未登记过的文件（非可解析扩展名）没有可迁移的行",
    缺口,
    空原因: null,
    出处: [{ 事实: "已移动 1 份", 代表: 新相对, 可下钻: null }],
    下一步: 已同步
      ? [
          {
            工具: "（无）",
            参数: {},
            为什么: "把材料登记表的当前路径与状态更新为 已归档，属证据的同时写 E 行",
          },
        ]
      : [
          {
            工具: "search_materials",
            参数: { 关键词: basename(目标) },
            为什么: "确认平台是否已按新路径登记",
          },
        ],
  }
}

interface 入队结果数据 {
  结果: "已入队" | "已解析" | "排队中" | "不能解析"
  说明?: string
  材料id?: string
}

/** `enqueue_ingest` 的七字段信封（数据是对象 ⇒ `空原因` 恒 `null`，`数据` 非空）。 */
function 入队信封(数据: 入队结果数据, 摘要: string, 文件名: string): 工具结果 {
  return {
    摘要,
    数据,
    口径: "与界面「解析入库」同一条入队路径；代办不置顶；解析状态以平台队列为准",
    缺口: [],
    空原因: null,
    出处:
      数据.材料id === undefined
        ? []
        : [{ 事实: `材料「${文件名}」：${数据.结果}`, 代表: 数据.材料id, 可下钻: "query_rows" }],
    下一步: [],
  }
}

function 不能解析结果(说明: string): 工具结果 {
  return 入队信封({ 结果: "不能解析", 说明 }, `不能解析：${说明}`, "")
}

/**
 * 把「材料/」下一份材料送入解析队列（019 FR-026～FR-030）。
 *
 * 与界面「解析入库」共用 `file.ts` 的 `入队材料`（状态机、指纹、留痕全由它决定）；
 * 本函数只做归属 / 冻结 / 可读性闸与结果措辞，**不另写一套入队矩阵**（`#002-06`）。
 *
 * - **不传 `置顶`**：置顶只属于人工点的那一下，代办保持 FIFO（FR-027）。
 * - **`by = 身份.userId`**：共享项目里 `queued_by` 是**操作人**，不是目录属主（FR-028）。
 * - **不可解析扩展名是正常结果**（`不能解析` + 可读原因），不是系统错（FR-030）。
 *
 * 本工具**有意不加入** `写工具名`：HTTP 的「解析入库」（`case-parse.ts` 用 `成员角色`）是
 * 成员级；加入属主门会造出「界面能点、AI 不能办」的第二套口径（同 `move_material` 的
 * 有意例外）。`写工具名` 注释里「新增写工具必须加一行」**不**适用于它。
 */
export async function enqueue_ingest(
  ctx: 工具上下文,
  args: { 材料: string; 强制?: boolean },
): Promise<工具结果> {
  // ① 归档冻结：在任何文件系统访问之前（`archiveStatesOf` 的键缺席 = 未归档；`frozen` 只有一处判据）。
  const 归档 = await archiveStatesOf(ctx.db, [ctx.身份.projectId])
  if (ProjectMembership.frozen(归档.get(ctx.身份.projectId)?.archived ?? false)) {
    throw new 工具错误("forbidden", "项目已归档，不能改动")
  }

  // ② 项目根恒按**属主**拼：共享项目的文件在属主沙箱里，按调用者拼会找不到。
  const 属主 = await 项目属主(ctx.db, ctx.身份.userId, ctx.身份.projectId)
  const 项目根 = projectDirectory(移动沙箱根(ctx), 属主, ctx.身份.projectId)

  // ③ 词法越界（不把绝对路径回显给模型）。
  const 绝对 = inside(项目根, args.材料)
  if (绝对 === undefined) throw new 工具错误("bad_input", "路径越出项目目录")
  const 项目相对 = 归一相对(项目根, 绝对)

  // ④ 顶层必须是「材料/」。
  if ((项目相对.split(/[\\/]/)[0] ?? "") !== 材料目录名)
    throw new 工具错误("bad_input", `只能对「${材料目录名}/」下的文件发起解析`)

  // ⑤ 解析方式必须在白名单里：不是错误，是可读的「不能解析」（FR-030）。
  if (解析方式(项目相对) === undefined) {
    const 扩展 = extname(项目相对) || "无扩展名"
    return 不能解析结果(`这类文件不支持解析（${扩展}）`)
  }

  // ⑥–⑧ 读盘闸复用 `file.ts` 的同一条 helper（`#002-06`）：`不跟链接` 保住「链接本身不是
  // 普通文件」，`原因` 只在失败时用来映射措辞——lstat / realInside / readFile 的顺序与判据
  // 不再在工具层写第二份。
  const 读 = await Effect.runPromise(
    读项目内文件(移动沙箱根(ctx), 属主, ctx.身份.projectId, args.材料, { 不跟链接: true }),
  )
  if ("错误" in 读) {
    if (读.原因 === "非普通文件") throw new 工具错误("bad_input", "文件不存在或不是普通文件")
    if (读.错误 === LINK_ESCAPE) throw new 工具错误("bad_input", LINK_ESCAPE)
    if (读.原因 === "读失败") throw new 工具错误("bad_input", "文件读不出来（可能已被移走）")
    // 理论上到不了：③ 与 helper 的 `inside` 是同一判据；留 fail-closed 兜底，不臆造新文案。
    throw new 工具错误("bad_input", 读.错误)
  }
  const 字节 = 读.字节

  // 「重新解析」的措辞：判据复用 `该走哪个动作`（不在这里重写状态机）。只用于说明；
  // 是否入队由 `入队材料` 内部按同一份判据决定。
  const 原 = await getMaterialByFingerprint(ctx.db, ctx.身份.projectId, Hash.sha256(字节))

  const 入队 = await 入队材料(ctx.db, {
    root: 移动沙箱根(ctx),
    project: 项目根,
    target: 读.绝对,
    bytes: 字节,
    fileName: basename(项目相对),
    by: ctx.身份.userId,
    ...(args.强制 === true ? { force: true } : {}),
    // 不传 `置顶`：代办不插队（FR-027）。
  })
  const 文件名 = basename(项目相对)
  if (入队 === undefined) return 不能解析结果("平台没有把它认成可解析材料（项目归属或扩展名不满足）")

  if (入队.enqueued) {
    const 重新解析 = 原 !== undefined && 该走哪个动作(原.parseStatus, args.强制 === true) === "重新解析"
    return 入队信封(
      {
        结果: "已入队",
        材料id: 入队.materialId,
        ...(重新解析 ? { 说明: `原状态为${原.parseStatus}，已按重新解析入队` } : {}),
      },
      `已入队：${文件名}`,
      文件名,
    )
  }

  // `enqueued:false` 时读回真实状态（四种结果的唯一判据，不猜）。
  const 实际 = await getMaterial(ctx.db, ctx.身份.projectId, 入队.materialId)
  if (实际 === undefined) throw new 工具错误("not_found", "入队后读不到这份材料")

  if (实际.parseStatus === "已解析")
    return 入队信封({ 结果: "已解析", 材料id: 实际.id }, `已解析：${文件名}`, 文件名)
  if (实际.parseStatus === "排队中" || 实际.parseStatus === "解析中")
    return 入队信封({ 结果: "排队中", 材料id: 实际.id }, `${实际.parseStatus}：${文件名}`, 文件名)
  return 入队信封(
    { 结果: "排队中", 说明: `当前状态：${实际.parseStatus}`, 材料id: 实际.id },
    `排队中（当前状态：${实际.parseStatus}）：${文件名}`,
    文件名,
  )
}

/**
 * 严格 UTF-8 + 无 NUL 的文本判定（019 FR-034）。**不是文本就返回 `undefined`**，由调用方
 * 映射成 `bad_input`——产物登记不碰二进制，也不许让解码异常冒成 `tool_failed`。
 */
function 严格文本(字节: Buffer): string | undefined {
  try {
    const 正文 = new TextDecoder("utf-8", { fatal: true }).decode(字节)
    return 正文.includes("\u0000") ? undefined : 正文
  } catch {
    return undefined
  }
}

interface 登记产物数据 {
  登记: number
  删除: number
  跳过: Array<{ 原文: string; 原因: string }>
  材料id?: string
}

/**
 * 把 AI 产出的成品正文里的 `[[fact:…]]` 引用登记进 `case_citation`（019 FR-031～FR-034）。
 *
 * 与界面「保存产物」共用 `case-artifact-citations.ts` 的 `登记产物引用`（指纹、删旧重建、
 * 跳过语义全由它决定）；本函数只做归属 / 冻结 / 可读性 / 文本闸，**不另写一套登记矩阵**
 * （`LEARNINGS #002-06`）。
 *
 * - 产物可以在项目内**任意位置**（`研判/`、`侦查/`……），不像 `enqueue_ingest` 要求 `材料/`。
 * - 读盘复用 `file.ts` 的 `读项目内文件(…, { 不跟链接: true })`：lstat / realInside / readFile
 *   的顺序与文案不在工具层再写一份（`#002-06`）。
 * - 无法识别的事实进 `跳过`、整体仍成功（FR-033）；非文本才是 `bad_input`（FR-034）。
 * - **不加入 `写工具名`**：与 HTTP 产物登记出口同口径（成员级），理由同 `enqueue_ingest`。
 */
export async function register_artifact(
  ctx: 工具上下文,
  args: { 产物: string },
): Promise<工具结果> {
  // ① 归档冻结：在任何文件系统访问之前。
  const 归档 = await archiveStatesOf(ctx.db, [ctx.身份.projectId])
  if (ProjectMembership.frozen(归档.get(ctx.身份.projectId)?.archived ?? false)) {
    throw new 工具错误("forbidden", "项目已归档，不能改动")
  }

  // ② 项目根恒按**属主**拼（共享项目的文件在属主沙箱里，按调用者拼会找不到）。
  const 属主 = await 项目属主(ctx.db, ctx.身份.userId, ctx.身份.projectId)
  const 项目根 = projectDirectory(移动沙箱根(ctx), 属主, ctx.身份.projectId)

  // ③ 词法越界（不把绝对路径回显给模型）。
  const 绝对 = inside(项目根, args.产物)
  if (绝对 === undefined) throw new 工具错误("bad_input", "路径越出项目目录")
  const 项目相对 = 归一相对(项目根, 绝对)

  // ⑥–⑧ 读盘闸复用 `file.ts` 的同一条 helper（`#002-06`），映射文案与 `enqueue_ingest` 逐字一致。
  const 读 = await Effect.runPromise(
    读项目内文件(移动沙箱根(ctx), 属主, ctx.身份.projectId, args.产物, { 不跟链接: true }),
  )
  if ("错误" in 读) {
    if (读.原因 === "非普通文件") throw new 工具错误("bad_input", "文件不存在或不是普通文件")
    if (读.错误 === LINK_ESCAPE) throw new 工具错误("bad_input", LINK_ESCAPE)
    if (读.原因 === "读失败") throw new 工具错误("bad_input", "文件读不出来（可能已被移走）")
    // 理论上到不了：③ 与 helper 的 `inside` 是同一判据；留 fail-closed 兜底，不臆造新文案。
    throw new 工具错误("bad_input", 读.错误)
  }

  // 4′ 文本闸：严格 UTF-8 解码成功且不含 NUL。放在读盘之后（要先有字节才能判），
  // 但仍在本函数里、在写库之前——非文本不碰库。
  const 正文 = 严格文本(读.字节)
  if (正文 === undefined) throw new 工具错误("bad_input", "只登记文本产物（这份文件不是可读文本）")

  // 登记复用既有出口：幂等（同路径同内容 ⇒ 删旧重建）、跳过语义都由它保证。
  const 登记结果 = await 登记产物引用(ctx.db, {
    projectId: ctx.身份.projectId,
    path: 项目相对,
    content: 正文,
  })

  const 文件名 = basename(项目相对)
  const 跳过 = 登记结果.跳过.map((条) => ({ 原文: 条.原文, 原因: 条.原因 }))
  const 数据: 登记产物数据 = {
    登记: 登记结果.登记,
    删除: 登记结果.删除,
    跳过,
    ...(登记结果.材料id === null ? {} : { 材料id: 登记结果.材料id }),
  }
  // 契约 §5.2：正文一个标记都没有时仍是成功（数据非空、空原因 null），摘要说清「没得登记」。
  const 摘要 =
    登记结果.材料id === null && 登记结果.登记 === 0 && 跳过.length === 0
      ? "没有可登记的引用标记"
      : `已登记 ${登记结果.登记} 条引用，清理旧引用 ${登记结果.删除} 条，跳过 ${跳过.length} 条`

  return {
    摘要,
    数据,
    口径: "同一路径同一正文幂等；旧引用先清后建；跳过项不影响整体成功",
    缺口: [],
    空原因: null,
    // 契约 §5.2：`登记产物引用` 只回材料 id、不提供事实 id，而 `get_citation` 的入参是
    // `{事实类型, 事实id}` ⇒ 这里**不指向它**（否则是给模型的 `not_found` 陷阱）。
    // `代表` 留材料 id 作为线索（没有产物行时留空串），`可下钻` 恒 null（`#002-06` 同源判据）。
    出处: [
      {
        事实: `产物「${文件名}」登记了 ${登记结果.登记} 条事实引用`,
        代表: 登记结果.材料id ?? "",
        可下钻: null,
      },
    ],
    下一步: [],
  }
}

/**
 * 把**已经存在于盘上**的一份材料，按内容指纹重新关联到它现在所在的路径。
 *
 * 为什么需要它：材料行的身份是 `(project_id, fingerprint)`，但文件树的「已解析」徽标按
 * `材料视图.path` 精确匹配。文件若在平台外被移动（例如旧版客户端没有移动工具、脚本 `mv`），
 * 路径会与文件分家——材料行还在、状态还是「已解析」，界面却在新位置显示「未入队」。
 * `move_material` / HTTP 移动都会同步路径，本工具是**平台外移动后的修复入口**，也让归档后
 * 能复核「这份文件现在是否仍被认作已入库」。
 *
 * 只改材料记录的路径（以及排队中作业的 `source_path`），**不搬文件、不改名、不改解析状态、
 * 不新建材料行**。找不到同指纹的行时如实回空原因——那份文件从未入过库，不是错误。
 */
export async function sync_material_path(
  ctx: 工具上下文,
  args: { 路径: string },
): Promise<工具结果> {
  // 与 move_material 同一道归档冻结（写操作在 MCP 入口自己补，落在任何文件系统访问之前）。
  const 归档 = await archiveStatesOf(ctx.db, [ctx.身份.projectId])
  if (ProjectMembership.frozen(归档.get(ctx.身份.projectId)?.archived ?? false)) {
    throw new 工具错误("forbidden", "项目已归档，不能改动")
  }

  // 项目根恒按属主拼（共享项目的材料在属主沙箱里），与 move_material 同一条判据。
  const 属主 = await 项目属主(ctx.db, ctx.身份.userId, ctx.身份.projectId)
  const 项目根 = projectDirectory(移动沙箱根(ctx), 属主, ctx.身份.projectId)

  const 绝对 = inside(项目根, args.路径)
  if (绝对 === undefined) throw new 工具错误("bad_input", "路径越出项目目录")
  const 相对 = 归一相对(项目根, 绝对)
  if ((相对.split(/[\\/]/)[0] ?? "") !== 材料目录名)
    throw new 工具错误("bad_input", `只能同步「${材料目录名}/」下的文件`)
  if (相对 === `${材料目录名}/00-材料登记表.md`)
    throw new 工具错误("bad_input", "材料登记表不是材料")
  if (inGitOf(项目根, 绝对)) throw new 工具错误("bad_input", GIT_LOCKED)

  // 必须是**已存在**的普通文件：同步的是「这份文件现在在哪」，目标不存在就无从取指纹。
  const 信息 = await lstat(绝对).catch(() => undefined)
  if (信息 === undefined) throw new 工具错误("bad_input", "文件不存在")
  if (!信息.isFile()) throw new 工具错误("bad_input", "只能同步普通文件")
  const 在内 = await Effect.runPromise(realInside(项目根, dirname(绝对)))
  if (!在内) throw new 工具错误("bad_input", LINK_ESCAPE)

  const 字节 = await readFile(绝对).catch(() => undefined)
  if (字节 === undefined) throw new 工具错误("bad_input", "文件读不出来")
  const 材料 = await getMaterialByFingerprint(ctx.db, ctx.身份.projectId, Hash.sha256(字节))

  if (材料 === undefined) {
    return {
      摘要: `未关联：平台没有「${basename(绝对)}」这份内容的入库记录`,
      数据: [],
      口径: "按文件内容指纹找材料行；没有记录时保持现状，不新建材料行，也不改动文件",
      缺口: [],
      空原因: "材料未入库",
      出处: [],
      下一步: [
        {
          工具: "（无）",
          参数: {},
          为什么: "这份材料还没入过库；需要入库时在文件树右键「解析」",
        },
      ],
    }
  }

  const 行 = {
    材料id: 材料.id,
    文件名: 材料.fileName,
    旧路径: 材料.path,
    新路径: 相对,
    解析状态: 材料.parseStatus,
  }

  if (材料.path === 相对) {
    return {
      摘要: `已关联，无需变更：${相对}（解析状态：${材料.parseStatus}）`,
      数据: [{ ...行, 已变更: false }],
      口径: "只同步材料记录路径，不搬文件、不改名、不改解析状态；路径已一致时不写库",
      缺口: [],
      空原因: null,
      出处: [{ 事实: `材料「${材料.fileName}」的解析状态为 ${材料.parseStatus}`, 代表: 材料.id, 可下钻: "query_rows" }],
      下一步: [
        {
          工具: "search_materials",
          参数: { 关键词: 材料.fileName },
          为什么: "需要时可以再核对平台记录与盘上文件",
        },
      ],
    }
  }

  const 缺口: string[] = []
  let 已变更 = true
  try {
    await 迁移材料路径(ctx.db, {
      projectId: ctx.身份.projectId,
      旧相对: 材料.path,
      新相对: 相对,
      作业目录: `${属主}/${ctx.身份.projectId}`,
    })
  } catch (错误) {
    已变更 = false
    const 类型 = 错误 instanceof Error && 错误.name !== "" ? 错误.name : typeof 错误
    缺口.push(`材料路径未同步（${类型}）：可重试；文件本身没有改动`)
  }

  return {
    摘要: 已变更
      ? `已重新关联：${材料.fileName} 从 ${材料.path} 移到 ${相对}（解析状态：${材料.parseStatus}）`
      : `重新关联失败：${材料.fileName} 的材料记录仍在 ${材料.path}`,
    数据: [{ ...行, 已变更 }],
    口径: "只同步材料记录路径，不搬文件、不改名、不改解析状态；命中同一内容指纹才改",
    缺口,
    空原因: null,
    出处: [{ 事实: `材料「${材料.fileName}」的解析状态为 ${材料.parseStatus}`, 代表: 材料.id, 可下钻: "query_rows" }],
    下一步: 已变更
      ? [
          {
            工具: "（无）",
            参数: {},
            为什么: "把材料登记表的当前路径更新为新路径；解析状态已保留，无需重新解析",
          },
        ]
      : [
          {
            工具: "search_materials",
            参数: { 关键词: 材料.fileName },
            为什么: "确认平台记录与盘上文件是否一致；必要时重试",
          },
        ],
  }
}
