import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import type { Queryable } from "./case-store"
import { 数据为空, 数据预算字节, 空原因枚举, 序列化字节 } from "./case-envelope"
import {
  graph_add,
  graph_list,
  graph_read,
  graph_remove,
  graph_update,
  图工具名,
  type 图结果,
} from "./case-hgraph-tools"
import { 解析调用身份, 身份错误, type 调用身份 } from "./case-mcp-identity"
import {
  aggregate_money,
  build_source_profile,
  enqueue_ingest,
  explore_entity,
  find_crossings,
  get_citation,
  list_source_profiles,
  money_flow,
  move_material,
  sync_material_path,
  query_entities,
  query_events,
  query_relations,
  query_rows,
  query_timeline,
  register_artifact,
  revoke_source_profile,
  search_materials,
  工具错误,
  校验成员,
  校验属主,
  type 工具上下文,
  type 工具结果,
} from "./case-mcp-tools"

/**
 * 案件情报 MCP 服务器（计划 6 / Task 5）：把 8 个只读工具装配成一个 MCP server。
 *
 * ## 分发顺序写死
 *
 * ① 解析调用身份 → ② 校验成员 → ②b 写工具校验属主 → ③ 判工具名 → ④ 调工具。
 *
 * 前两步是**门**，必须在名字分发之前：未知工具名只说明模型叫错了名字，不能成为
 * 「没身份也能探到工具清单后面有什么」的侧信道。门只在入口做一次
 * （`LEARNINGS #004-09`：门在副作用之前，且只在一处）。
 *
 * ②b 只拦写工具（数据源档案的 `build_source_profile` / `revoke_source_profile`，关系图的
 * `graph_add` / `graph_update` / `graph_remove`）：它们与 HTTP 的 `过门({ 要属主: true })`
 * 是同一条授权口径，普通成员不得改写共享映射、撤销他人档案或改关系图。
 * 读工具（含 `list_source_profiles` / `graph_list` / `graph_read`）不受影响。
 *
 * ## 错误映射
 *
 * `工具错误` 的 `code`（`bad_input` / `not_found` / `not_a_member` / `forbidden` / `too_many` /
 * `ambiguous_path` / `write_failed`）原样回给模型；
 * 其余任何异常一律 `tool_failed`，回给模型的**只有一句固定中文**——原文可能带表名 /
 * 列名 / SQL 片段，只进留痕的 `错误原文` 给运维查。
 *
 * ## 留痕
 *
 * 每次调用无论成败都出一行（含被两道门拒掉的）；身份都没解出来时 `userId` /
 * `projectId` 缺省，不编假身份。默认写 stderr 一行 JSON。**这不是表级使用记录**——
 * 表级记录与「工具授权闸」一起做，是明说的缺口（设计缺口表）。
 */

export const 工具名 = [
  "search_materials",
  "query_entities",
  "query_relations",
  "query_events",
  "aggregate_money",
  "find_crossings",
  "get_citation",
  "query_rows",
  "query_timeline",
  "explore_entity",
  "money_flow",
  "list_source_profiles",
  "build_source_profile",
  "revoke_source_profile",
  // T012：AI 改图的 5 个受约束工具（结果不套七字段信封）。
  "graph_list",
  "graph_read",
  "graph_add",
  "graph_update",
  "graph_remove",
  // 017 T013：材料移动（写工具；**有意不入** `写工具名`，口径见 case-mcp-tools.ts 的同名注释）。
  "move_material",
  // 017 修复：平台外移动后的材料行重关联（写库、不搬盘；同 move_material 的成员级口径）。
  "sync_material_path",
  // 019 T015：解析代办（写工具；**有意不入** `写工具名`，口径见 case-mcp-tools.ts 的同名注释）。
  "enqueue_ingest",
  // 019 T016：产物引用登记（写库；**有意不入** `写工具名`，与 HTTP 产物登记出口同为成员级）。
  "register_artifact",
] as const

export type 工具名 = (typeof 工具名)[number]

export interface 调用留痕 {
  /** 身份解析失败时没有身份——留痕照样要出，故这两项可缺（不编假身份）。 */
  readonly userId?: string
  readonly projectId?: string
  readonly 工具: string
  readonly 耗时毫秒: number
  readonly ok: boolean
  readonly 错误码?: string
  /** 仅 `tool_failed` 有：原始异常文本，**只进 stderr**，不回给模型。 */
  readonly 错误原文?: string
}

export interface CaseMcpDeps {
  readonly db: Queryable
  readonly workspaceRoot: string
  /** 留痕出口。生产默认写 stderr 一行 JSON；测试注入数组收集。 */
  readonly 留痕?: (行: 调用留痕) => void
  /**
   * 测试可见性注入口（与 `留痕` 同形）：按工具名覆盖分发实现。生产**从不传**——
   * 它让「④ 里 `校验信封(结果)` 真的接在成功路径上」能被协议用例钉住，而不是只靠读代码。
   */
  readonly 工具表?: Partial<Record<工具名, (ctx: 工具上下文, args: Record<string, unknown>) => Promise<工具结果>>>
  /**
   * 测试可见性注入口（同上）：注入独立预算计数，让「第 12 次起注入缺口」与「按身份隔离」
   * 可确定地测。生产**从不传**，用模块级单例（HTTP 进程一份）。
   */
  readonly 预算?: 预算计数
}

const 默认留痕 = (行: 调用留痕): void => {
  process.stderr.write(`${JSON.stringify({ 事件: "mcp工具调用", ...行 })}\n`)
}

// ───────────────────────── 12 次预算（§5.4） ─────────────────────────
//
// `case-mcp-http.ts` 是**每请求新建一个 server**（无状态、`_meta` 里也没有会话 id），
// 所以计数不能放实例闭包（每请求从 0 开始，闸永不触发），也不能按会话键累计（跨很多轮
// 回答，12 次后会整场哑掉）。按 `(userId, projectId)` + 空闲窗口计数：窗口内累加，
// 停顿超过窗口就当作下一次探索。

/** 12 次预算的空闲窗口：最后一次调用之后这么久没有新调用，就当作下一次探索。 */
const 预算窗口毫秒 = 10 * 60 * 1000
const 预算上限 = 12
// 计数是「按 (userId, projectId) + 10 分钟空闲窗口」的累计：同一民警 10 分钟内连续追问问几个
// 问题共用一个计数。模型可见文案不能说成「本次探索」——那是计不出来的（§13.5 的两条近似）。
export const 预算上限缺口 = "近 10 分钟内查询已达 12 次，必须收尾并列出未覆盖项"

export interface 预算计数 {
  /** 返回**本次是第几次**（1 起）；同一 key 在窗口内累加，超窗口重置为 1。 */
  计次(身份: 调用身份): number
}

export function 新预算计数(窗口毫秒: number = 预算窗口毫秒): 预算计数 {
  const 表 = new Map<string, { 次数: number; 最后: number }>()
  return {
    计次(身份) {
      // key 用 NUL 分隔：userId / projectId 都过 `assertSafeUserId` 那类校验，但不赌它们不含分隔符。
      const 键 = `${身份.userId}\u0000${身份.projectId}`
      const 现在 = Date.now()
      const 旧 = 表.get(键)
      // 严格小于：窗口 0 必须字面成立为「每次都算新一次」（`<=` 会把同毫秒调用累加）。
      const 次数 = 旧 !== undefined && 现在 - 旧.最后 < 窗口毫秒 ? 旧.次数 + 1 : 1
      表.set(键, { 次数, 最后: 现在 })
      // 单人可用键有上界，但进程长跑会攒下已离线用户的过期项：粗粒度清理即可（不做定时器，避免拖住进程退出）。
      if (表.size > 1000) for (const [k, v] of 表) if (现在 - v.最后 > 窗口毫秒) 表.delete(k)
      return 次数
    },
  }
}

/** 生产用单例（HTTP 进程一份）；server 每请求新建，计数必须活在 server 之外。 */
const 默认预算 = 新预算计数()

/** §5.2 八条追查纪律：随 MCP 握手交给客户端，由内核拼进 system prompt（§5.3）。 */
const 纪律正文 = `你是公安案件研判助手。查库纪律如下，任一条都不能违反：
1. 先解析再查询：实体名先交给 query_entities / 工具内部解析，拿名字直接当参数用算调用错误。
2. 空结果照抄：工具的「空原因」与它给的引导动作要原样转述，禁止改写成「没有 / 查不到」。
2b. 要看某人的事件先后顺序用 query_timeline（时间升序、游标翻页）；它返回的「下一页游标」原样传回。
3. 数字只认本次返回：结论里每个数必须来自本次工具返回；不许拿上一轮的数字凑，也不许改口径凑。
4. 时间窗必须进结论：说「近 30 天」就要写清实际起止；没给就写「全时段」。
5. 四类限定显式标注：户名匹配（未核实身份）/ 推断（非事实）/ 跨源未合并（候选）/ 材料未解析。
6. 三种停：目标已达成 / 预算用尽（12 次由服务端计数；30 秒没有任何服务端闸，只是纪律：尽量在一次回答里收尾）/ 需要人裁决（同名多人、合并候选、推断升事实）——每种都要停下来讲清楚。
7. 同参不重调：一次探索里相同工具 + 相同参数只调一次。
8. 不跨问题：答完即停；工具返回的「下一步」是给人点的建议，不是你继续查的理由。`

/** 异常原文只进留痕；**永远不要**把它的任何部分拼进回给模型的文本。 */
function 原文(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const 时间说明 = "整数 Unix 秒"
const 限制说明 = "最多返回条数，默认 50、上限 200（超过按 200 截断并在缺口里说明）"

/**
 * 4 个探索原语（query_rows / query_timeline / explore_entity / money_flow）的固定开头（FR-050）。
 *
 * 只此一处：四处引用同一个常量，不许各写一份字面量——改了摘要就要四处同时改，
 * 复制字面量迟早漂成「原语之间说法不一致」，而模型正是靠这段开头把它们当同一类工具用。
 */
export const 探索原语摘要 =
  "【探索原语】先用它把一块事实看清，再按 出处 逐条下钻；空结果照抄 空原因，不要改写成「没有」。"

const TOOLS: readonly Tool[] = [
  {
    name: "search_materials",
    description:
      "按文件名与正文关键词检索本项目的案件材料，返回材料 id、类型、解析状态与命中片段。" +
      "正文只给片段不给全文；只能看到调用身份所属项目。" +
      "什么时候用：要找某份材料、确认材料的类型与解析状态，或拿材料 id 去 query_rows 翻明细时用。" +
      "什么时候别用：只匹配文件名与正文文本，不能按实体、关系、事件或金额检索；正文命中只给片段不给全文，要看整段原文别靠它。" +
      "返回后照抄：摘要里的命中份数；数据[] 的 id（材料 id，可直接喂 query_rows 的 材料）、file_name、kind、parse_status、片段、命中文件名；口径、缺口（截断时）、空原因、出处[]，以及 下一步 及其参数。",
    inputSchema: {
      type: "object",
      properties: {
        关键词: { type: "string", description: "在文件名与正文里做不区分大小写的包含匹配" },
        类型: { type: "string", description: "材料类型（话单 / 资金 / 笔录 / 视频 / 物证照 / 产物 / 其他）" },
        限制: { type: "integer", description: 限制说明 },
      },
    },
  },
  {
    name: "query_entities",
    description:
      "查询本项目的实体（人 / 账户 / 号码等），返回 id、类型、规范值、别名、属性与信任态。" +
      "默认不返回「已排除」的实体。" +
      "什么时候用：已知名字或账号要换成实体 id / 规范值，或要看别名、属性、信任态与身份档时用；返回的 canonical_value 可喂 query_relations / query_timeline / explore_entity。" +
      "什么时候别用：不能按关系、事件或金额检索；关键词只做不区分大小写的包含匹配，不做同音或模糊猜测；要看「已排除」必须显式传 含已排除=true。" +
      "返回后照抄：数据[] 的 id、type、canonical_value、aliases、attrs、trust_state（人 / 账户行另有 身份）；缺口（截断时）、空原因、出处[]、下一步 及其参数；摘要里的实体数与未核实身份数。",
    inputSchema: {
      type: "object",
      properties: {
        类型: { type: "string", description: "实体类型，例如 人 / 账户 / 号码" },
        关键词: { type: "string", description: "在规范值与别名里做不区分大小写的包含匹配" },
        含已排除: { type: "boolean", description: "是否包含信任态为「已排除」的实体，默认否" },
        限制: { type: "integer", description: 限制说明 },
      },
    },
  },
  {
    name: "query_relations",
    description:
      "查询本项目的关系（转账 / 通话等）。实体先按 id、再按规范值解析；时间窗按「与窗口有交集」判定；" +
      "默认不返回「已排除」的关系。金额是 numeric 字符串，勿自行转浮点。" +
      "什么时候用：要看某实体与谁有关系、关系的首末时间、次数与金额时用；非空时下一步会指向 aggregate_money。" +
      "什么时候别用：它不是资金汇总，出 / 入合计与对手排行要用 aggregate_money 或 money_flow；它也不是逐笔流水，明细行要用 query_rows；默认不含「已排除」关系及其端点实体（含已排除=true 才含）；同一笔转账可能有人工关系与流水关系各一条，不能拿本列表条数当去重笔数。" +
      "返回后照抄：数据[] 的 id、from_id、to_id、type、first_at、last_at、precision、times、amount（numeric 字符串）、basis、source_kind、trust_state、from_value、to_value；缺口（含未解析材料提示）、空原因、出处[] 的 代表（关系 id）、下一步 及其参数；涉及人员时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        实体: { type: "string", description: "实体 id 或规范值；命中任一端即返回" },
        类型: { type: "string", description: "关系类型，例如 转账 / 通话" },
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
        含已排除: { type: "boolean", description: "是否包含信任态为「已排除」的关系，默认否" },
        限制: { type: "integer", description: 限制说明 },
      },
    },
  },
  {
    name: "query_events",
    description:
      "查询本项目的事件（签约 / 交款 / 同框等）。参与实体先按 id、再按规范值解析；" +
      "时间按 occurred_at 闭区间；默认不返回「已排除」的事件。" +
      "默认不返回未验证模板产出的卡片（`含未验证=true` 才含）。" +
      "什么时候用：按时间窗、类型、参与实体或用途类名查事件时用。" +
      "什么时候别用：地点尚未支持——传了 `地点` 只会明确返回「能力未就绪」，不参与过滤；`用途` 必须是词表内的一级 12 类或消费二级 15 类之一，写错会报参数错误；默认不返回「已排除」与未验证模板产出的卡片（`含未验证=true` 才含）。" +
      "返回后照抄：数据[] 的 id、type、occurred_at、occurred_raw、precision、time_type、participants、summary、trust_state、purpose、purpose_l1、purpose_basis；缺口（用途未结构化时含未判条数）、空原因（可能是 无匹配行 / 用途未结构化 / 能力未就绪）、出处[] 的 代表（事件 id）、下一步 及其参数；涉及实体时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
        类型: { type: "string", description: "事件类型" },
        参与实体: { type: "string", description: "实体 id 或规范值；事件参与者含它才返回" },
        地点: {
          type: "string",
          description: "地点（尚未支持）：传了会明确返回「能力未就绪」，不参与过滤",
        },
        用途: {
          type: "string",
          description: "用途类名（一级 12 类或消费二级 15 类之一），例如 停车 / 车辆加油；传不认识的类名会明确报错",
        },
        含已排除: { type: "boolean", description: "是否包含信任态为「已排除」的事件，默认否" },
        含未验证: { type: "boolean", description: "是否包含未验证模板产出的卡片，默认否" },
        限制: { type: "integer", description: 限制说明 },
      },
    },
  },
  {
    name: "aggregate_money",
    description:
      "按账户聚合本项目已抽成关系（type=转账）的资金流水：出 / 入汇总、对手方与余额走势。" +
      "返回里还有 `人说的笔`（笔录 / 人工转账关系逐行列一条）；" +
      "每块的口径与缺口随结果返回；金额与余额为 numeric 字符串，勿自行转浮点。" +
      "什么时候用：要看某账户的出 / 入汇总、首末、对手方、单笔最大、余额走势，或核对笔录里「人说的笔」时用。" +
      "什么时候别用：汇总只统计已抽成关系（type=转账）的数据，不含明细行本身——逐笔明细用 query_rows，原始关系用 query_relations；外币行不进汇总与余额走势（缺口写行数）；要收支分列、对手排行前 20 与集中度用 money_flow，反过来说 money_flow 不交付余额走势。" +
      "返回后照抄：数据.汇总[]（方向 / 笔数 / 合计）、数据.首末、数据.对手方[]、数据.人说的笔[]、数据.单笔最大（有则照抄）、数据.余额走势、数据.外币行数；缺口、空原因、出处[] 的 代表（账户规范值，可直接喂 query_rows 的 账户）、下一步 及其参数；涉及人员时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        账户: { type: "string", description: "账户的实体 id 或规范值（必填）" },
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
      },
      required: ["账户"],
    },
  },
  {
    name: "find_crossings",
    description:
      "两个实体之间的交叉分析：共同关联（关系另一端的交集）＋共同时空（事件参与者同时含两人）。" +
      "两侧各至多取 500 条关系后在服务端求交；覆盖不到的地方写进缺口。" +
      "共同时空默认不返回未验证模板产出的卡片（`含未验证=true` 才含）。" +
      "什么时候用：要判断甲乙两人是否有共同关联人或共同时空（同框 / 同行）时用。" +
      "什么时候别用：它不是全量关系图——两侧各至多 500 条关系后求交、共同时空最多 50 条，截断与可能遗漏都写进缺口；没有「含已排除」开关，参与者里的已排除实体规范值恒被剔除；甲、乙必填且不能相同；共同时空只覆盖已抽成事件的时空点。" +
      "返回后照抄：数据.共同关联[] 的 id、type、value、trust_state，数据.共同时空[] 的 id、type、occurred_at、occurred_raw、precision、participants、summary；缺口（含求交上限与截断）、空原因、出处[]、下一步 及其参数；涉及人员时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        甲: { type: "string", description: "第一个实体的 id 或规范值（必填）" },
        乙: { type: "string", description: "第二个实体的 id 或规范值（必填，不能与甲相同）" },
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
        含未验证: { type: "boolean", description: "是否包含未验证模板产出的卡片，默认否" },
      },
      required: ["甲", "乙"],
    },
  },
  {
    name: "get_citation",
    description:
      "取一条事实（实体 / 关系 / 事件 / 明细行）的出处与变更历史。明细行 id 形状为" +
      "「材料#工作表#行号」。出处字段沿用库列名。" +
      "什么时候用：抽验摘要里的数字或某条事实时用——看它的原文切片、出处记录与变更历史。" +
      "什么时候别用：只能按 事实类型 + 事实id 单条查，不能批量、不能按条件检索；明细行的 事实id 必须形如「材料#工作表#行号」，自己按 # 拼容易错——直接照抄 query_rows 出处里的 代表。" +
      "返回后照抄：数据.事实、数据.引用[]（库列名，含 原文切片，切不出为 null）、数据.变更历史；row 类型照抄 数据.材料定位（path / sheet / rowNo）与 数据.明细行 的原值；缺口（「该事实暂无引用记录」是缺口，不是空）、出处[]、下一步 及其参数。",
    inputSchema: {
      type: "object",
      properties: {
        事实类型: {
          type: "string",
          enum: ["entity", "relation", "event", "row"],
          description: "事实类型：entity / relation / event / row",
        },
        事实id: { type: "string", description: "事实 id；row 类型用「材料#工作表#行号」" },
      },
      required: ["事实类型", "事实id"],
    },
  },
  {
    name: "query_rows",
    description:
      探索原语摘要 +
      "按材料 / 账户 / 方向 / 金额区间 / 时间窗翻案件明细行，返回时间、金额、方向、对方账号与户名、本方账号、备注原文，以及行级定位（材料#表#行，可直接喂 get_citation）。" +
      "明细太多时按游标翻页：续页游标只经 `下一步` 给出（见 `query_rows` 建议参数的 `参数.游标`）；把它连同原查询条件一起原样传回，不要自己造。" +
      "什么时候用：要看逐笔流水、核对金额，或从事件 / 汇总下钻到原始明细时用；每行的 定位 可直接喂 get_citation（事实类型 row）。" +
      "什么时候别用：不支持按备注关键词检索——要按备注找，只能按账户 + 时间翻明细，备注随行回显；传了 `备注关键词` 会报参数错误；游标不能自己造，只能取上一页 `下一步` 里的 `参数.游标`；未解析材料查不到（空原因 材料未入库 / 该材料未解析）；全页都是外币且没有下一页时返回 空原因「外币行全部未计入」，明细行本身按 币种 原样返回，缺口写本页外币行数。" +
      "返回后照抄：摘要里的行数与「还有下一页」；数据[] 每行的 材料、工作表、行号、定位、时间、时间原文、金额、余额、方向、币种、本方账号、对方账号、对方户名、备注；口径、缺口、空原因、出处[] 的 代表（行级定位，就是 get_citation row 的 事实id）、下一步 及其参数（续页游标只在这里）。",
    inputSchema: {
      type: "object",
      properties: {
        材料: { type: "string", description: "材料 id；不传则跨本项目全部已解析材料" },
        账户: { type: "string", description: "账号或户名，命中本方账号或对方账号之一" },
        方向: { type: "string", enum: ["收", "付"], description: "收 = 本方收入，付 = 本方支出" },
        金额起: { type: "string", description: '金额下限（含），numeric 字符串，如 "1000.00"' },
        金额止: { type: "string", description: "金额上限（含），numeric 字符串" },
        时间起: { type: "integer", description: "起始时间（含），Unix 秒" },
        时间止: { type: "integer", description: "截止时间（含），Unix 秒" },
        游标: {
          type: "string",
          description: "续页游标：只能取自上一页 `下一步` 里 `query_rows` 建议参数的 `游标`，原样回传",
        },
        限制: { type: "integer", description: "条数上限，默认 50、最大 200" },
      },
    },
  },
  {
    name: "query_timeline",
    description:
      探索原语摘要 +
      "某实体的事件时间线：按 occurred_at 升序、游标翻页，返回时间与精度、类型、参与者摘要、信任态与代表出处。" +
      "按 `地点` 查尚未支持（返回「能力未就绪」，不返回空）。按人查会包含其唯一户名账户参与的流水事件。" +
      "什么时候用：要看某人的事件先后顺序、按时间浏览其活动时用。" +
      "什么时候别用：按 `地点` 查尚未支持（返回「能力未就绪」，不返回空），且 `实体` 与 `地点` 只能给一个；游标只能取上一页 `数据.下一页游标`，自己造会报参数错误；没有时间的 事件不计入时间线（缺时间条数写在 缺口）；默认不返回未验证模板产出的卡片（`含未验证=true` 才含）。" +
      "返回后照抄：数据.事件们[] 每条的 id、类型、时间、时间精度、时间原文、参与者、事件摘要、信任态、代表出处；数据.缺时间条数；数据.下一页游标（续页游标的唯一来源）；缺口、空原因（对象未登记 / 时间全部缺失 / 无事件）、出处[] 的 代表（事件 id）、下一步 及其参数；涉及人员时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        实体: { type: "string", description: "实体 id 或规范值；与 `地点` 二选一" },
        地点: {
          type: "string",
          description: "地点（尚未支持）：传了会明确返回「能力未就绪」，不参与过滤",
        },
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
        类型: { type: "string", description: "事件类型" },
        游标: {
          type: "string",
          description: "续页游标：只能取自上一页 `数据.下一页游标`，原样回传",
        },
        含未验证: { type: "boolean", description: "是否包含未验证模板产出的卡片，默认否" },
        限制: { type: "integer", description: 限制说明 },
      },
    },
  },
  {
    name: "explore_entity",
    description:
      探索原语摘要 +
      "一次看全一个实体：档案（类型 / 细类 / 规范值 / 别名 / 属性 / 信任态）、关系圈（按对方聚合，前 10）、" +
      "最近 10 个事件与全量计数。跳数=2 时附一至两跳邻域图，截断写进缺口。" +
      "什么时候用：刚拿到一个实体、要一次看清它的档案、周边关系与近期事件时用；账户的下一步还会给出 money_flow。" +
      "什么时候别用：跳数只能是 1 或 2，其他值报参数错误；起止只作用于关系圈（档案 / 事件 / 总数 / 邻域都是全时段）；关系圈固定前 10 组、两跳邻域固定 50 节点，不受 限制 影响；默认不返回未验证模板产出的卡片（含未验证=true 才含）。" +
      "返回后照抄：摘要里的一句话与关系圈组数；数据.档案（type / subtype / canonical_value / aliases / attrs / trust_state）、数据.关系圈、数据.事件、数据.总数（关系总数 / 对方数 / 事件总数），跳数=2 时另有 数据.邻域；缺口（含关系圈截断与三类遗漏）、空原因（材料未解析 / 无此实体 / 实体存在但无任何事实）、出处[] 的 代表（实体 id）、下一步 及其参数；身份档只标被查询主体。",
    inputSchema: {
      type: "object",
      properties: {
        实体: { type: "string", description: "实体 id 或规范值（必填）" },
        起: { type: "integer", description: `只作用于关系圈的时间窗起点，${时间说明}` },
        止: { type: "integer", description: `只作用于关系圈的时间窗终点，${时间说明}` },
        跳数: { type: "integer", enum: [1, 2], description: "1 = 只看一圈（默认），2 = 附两跳邻域" },
        含未验证: { type: "boolean", description: "是否包含未验证模板产出的卡片，默认否" },
        限制: {
          type: "integer",
          description:
            "事件条数上限，默认 10、上限 200；关系圈固定前 10 组、两跳邻域固定 50 节点，不受此项影响",
        },
      },
      required: ["实体"],
    },
  },
  {
    name: "money_flow",
    description:
      探索原语摘要 +
      "某账户的资金流：收支分列汇总、首末、对手排行前 20（笔数、金额、首末）、单笔最大前 10（带出处）、集中度与外币行数。" +
      "转账口径与 aggregate_money 完全一致（账户归属含唯一户名对齐）；起止同时作用于汇总、对手排行与单笔最大（以及人说的笔）。" +
      "方向作用于汇总、对手排行、单笔最大与集中度；对手作用于上述四项，并另外作用于首末；方向与对手同样作用于人说的笔。" +
      "人说的笔：笔录 / 人工认定的转账关系逐行列一条（方向、对手、金额、首末、次数），与单笔最大各列一条、互不去重。" +
      "什么时候用：要看某账户收付多少、主要跟谁往来、最大单笔与集中度时用。" +
      "什么时候别用：不交付余额走势，要看余额走势用 aggregate_money；单笔最大只取有对应资金交易事件的笔，只有笔录人工关系、没有流水事件的笔不在榜上；外币行不计入合计（缺口写行数）；方向只能是 收 / 付 / 全部，其他值报参数错误；默认不返回未验证模板产出的卡片（含未验证=true 才含）。" +
      "返回后照抄：摘要里的入 / 出笔数与合计、对手个数、单笔条数、人说的笔数；数据.笔数、数据.收入合计、数据.支出合计、数据.首末、数据.汇总、数据.对手排行、数据.单笔最大、数据.人说的笔、数据.集中度、数据.外币行数；金额是 numeric 字符串、集中度是保留一位小数的近似百分比；缺口、空原因（空结果时沿用 aggregate_money 的判定，如 材料未翻译 / 外币未计入）、出处[] 的 代表（单笔事件 id，可喂 get_citation 的 事实id）、下一步 及其参数；涉及人员时照抄 身份。",
    inputSchema: {
      type: "object",
      properties: {
        账户: { type: "string", description: "账户的实体 id 或规范值（必填）" },
        起: { type: "integer", description: `时间窗起点，${时间说明}` },
        止: { type: "integer", description: `时间窗终点，${时间说明}` },
        方向: { type: "string", enum: ["收", "付", "全部"], description: "收 = 入账，付 = 出账；默认全部" },
        对手: { type: "string", description: "只看与该实体的往来（实体 id 或规范值）" },
        含未验证: { type: "boolean", description: "是否包含未验证模板产出的卡片，默认否" },
      },
      required: ["账户"],
    },
  },
  {
    name: "list_source_profiles",
    description:
      "列出本项目的数据源档案（表头 → 字段映射），默认不返回已撤销的。" +
      "什么时候用：要确认本项目已有哪些数据源档案、核对表头到字段的映射，或拿档案 id 去 revoke 时用。" +
      "什么时候别用：默认不含已撤销的档案（含撤销=true 才含）；一次返回全部、没有分页；只能看调用身份所属项目。" +
      "返回后照抄：摘要里的档案数；数据.list[] 的 id、name、type、header_set、mapping、hit_count、created_at、updated_at、revoked_at；口径（含已撤销 / 只看未撤销）、空原因（无匹配行）、缺口（恒为空）、下一步（恒为空）。",
    inputSchema: {
      type: "object",
      properties: {
        含撤销: { type: "boolean", description: "是否包含已撤销的档案，默认否" },
      },
    },
  },
  {
    name: "build_source_profile",
    description:
      "对一份已成功解析的材料显式建档：把表头与字段映射固化为数据源档案。" +
      "材料没有解析指纹时会明确要求先重放；认不出列的格式（类型「其他」）会被拒绝。" +
      "什么时候用：要把一份已解析材料的表头映射固定下来、供后续导入复用时用。" +
      "什么时候别用：只有项目属主能调，普通成员会回 forbidden；材料没有解析指纹要先重放；认不出列的格式（类型「其他」）会被拒绝；同类型且表头高度重合但映射不同会报冲突，确认覆盖必须显式传 覆盖=true，不能指望它静默改写既有档案。" +
      "返回后照抄：摘要（已建立 / 已复用或更新）与 数据.id、数据.created；口径；缺口与下一步恒为空。",
    inputSchema: {
      type: "object",
      properties: {
        材料: { type: "string", description: "材料 id" },
        工作表: { type: "string", description: "工作表名；缺省取第一张可建档的表" },
        名称: { type: "string", description: "档案名；缺省为「材料文件名 · 工作表名」" },
        覆盖: { type: "boolean", description: "同类型表头高度重合但映射不同时，确认覆盖既有档案" },
      },
      required: ["材料"],
    },
  },
  {
    name: "revoke_source_profile",
    description:
      "撤销本项目的一个数据源档案；撤销后不再参与命中。" +
      "什么时候用：要停用某个数据源档案、让它不再参与导入命中时用。" +
      "什么时候别用：只有项目属主能调，普通成员会回 forbidden；档案不存在或已撤销会回 not_found（重复撤销不会成功）；只能撤销调用身份所属项目。" +
      "返回后照抄：摘要「已撤销数据源档案」与 数据.ok=true；口径；缺口与下一步恒为空。",
    inputSchema: {
      type: "object",
      properties: {
        档案: { type: "string", description: "档案 id" },
      },
      required: ["档案"],
    },
  },
  {
    name: "graph_list",
    description: "列出本项目里的关系图（.hgraph）：路径、标题、节点数与更新时间。打不开的文件照列并标「打不开」。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "graph_read",
    description:
      "读一份关系图的节点 / 边 / 文字（原样，含出处、证据、时间、来源）。" +
      "省略 `路径` 时要求项目里恰好有一张图；超过 2 MB 会被拒绝，请先在界面里拆分。",
    inputSchema: {
      type: "object",
      properties: {
        路径: {
          type: "string",
          description: "项目内的 .hgraph 相对路径；省略时项目里必须恰好有一张图",
        },
      },
    },
  },
  {
    name: "graph_add",
    description:
      "往图上加节点和边（一次节点 + 边合计最多 50 条，整批原子：任一条不合格一条都不写）。" +
      "节点用 `临时id` 互指；图上已有同名同类型的节点会复用而不是新建。" +
      "事实性质的边必须有 `出处` 或 `证据`；推断性质的节点/边必须有 `来源.依据` 与 `可信度`。",
    inputSchema: {
      type: "object",
      properties: {
        路径: { type: "string", description: "项目内的 .hgraph 相对路径；省略时项目里必须恰好有一张图" },
        节点: {
          type: "array",
          description:
            "节点草稿数组：{ 临时id?, 名称, 类型, 来源, 时间, 出处?, 属性?, 可信度?, x?, y? }（未给 x/y 时服务端放置）。" +
            "`属性` 必须写成数组 [{键, 值}]（如 [{键:\"金额\", 值:\"12000\"}]），不要写成对象 {\"金额\":\"12000\"}。" +
            "临时 id 不要用 n/e/t + 数字（会被当正式 id）。",
          items: { type: "object" },
        },
        边: {
          type: "array",
          description:
            "边草稿数组：{ 临时id?, 从, 到, 标签, 性质(事实/推断), 方向(有向/无向), 来源, 时间, 出处?, 证据?, 可信度? }。" +
            "临时 id 不要用 n/e/t + 数字（会被当正式 id）。",
          items: { type: "object" },
        },
        批次: { type: "string", description: "撤销批次名（前端按它把整批算一步撤销），原样回传" },
        幂等键: { type: "string", description: "同一键重试返回上次结果、不重复写（10 分钟窗口）" },
      },
    },
  },
  {
    name: "graph_update",
    description:
      "改图上已有对象的字段（节点 名称/类型/细类/外环/备注/出现序/锁定/样式/来源/可信度/属性/出处/时间；" +
      "边 标签/性质/方向/备注/线宽档/出现序/来源/可信度；文字 内容/字号/加粗/颜色/对齐/宽度/出现序）。" +
      "节点的 `属性` 必须写成数组 [{键, 值}]（如 [{键:\"金额\", 值:\"12000\"}]），不要写成对象。" +
      "id 不存在会被拒绝，不会顺手新建。把边的性质改成推断同样过硬闸（依据 + 可信度）。",
    inputSchema: {
      type: "object",
      properties: {
        路径: { type: "string", description: "项目内的 .hgraph 相对路径；省略时项目里必须恰好有一张图" },
        目标: {
          type: "array",
          description: "要改的对象：[{ 类别: 节点|边|文字, id, 字段: { …白名单字段 } }]",
          items: { type: "object" },
        },
        批次: { type: "string", description: "撤销批次名，原样回传" },
        幂等键: { type: "string", description: "同一键重试返回上次结果、不重复写（10 分钟窗口）" },
      },
      required: ["目标"],
    },
  },
  {
    name: "graph_remove",
    description:
      "从图上删对象；删节点会连带删两端边（计入同一步的删除条数）。id 不存在会被拒绝，不会静默成功。",
    inputSchema: {
      type: "object",
      properties: {
        路径: { type: "string", description: "项目内的 .hgraph 相对路径；省略时项目里必须恰好有一张图" },
        目标: {
          type: "array",
          description: "要删的对象：[{ 类别: 节点|边|文字, id }]",
          items: { type: "object" },
        },
        批次: { type: "string", description: "撤销批次名，原样回传" },
        幂等键: { type: "string", description: "同一键重试返回上次结果、不重复写（10 分钟窗口）" },
      },
      required: ["目标"],
    },
  },
  {
    name: "move_material",
    // 契约 §1.2 定稿口径（017）；三段式描述由 015 的夹具对本工具放行，理由见该用例的过滤注释。
    description:
      "把 `材料/` 下的一份文件移到另一个已存在的材料子目录。只换位置、不改名、不覆盖同名文件；" +
      "移动后平台会同步材料路径。什么时候用：收件箱归档、材料放错来源目录需要纠正时（一份一次）。" +
      "什么时候别用：搬目录、改名、批量移动、移动 `材料/` 以外的文件，删除——都用不上它。",
    inputSchema: {
      type: "object",
      properties: {
        路径: {
          type: "string",
          description:
            "要移动的文件，项目相对路径，必须是「材料/」下的一份普通文件（不搬目录、不搬符号链接），例如 材料/00-待归档/张三建行流水.pdf",
        },
        目标目录: {
          type: "string",
          description:
            "目标目录，项目相对路径，必须是已存在的「材料/」下子目录，例如 材料/06-话单与资金/资金/张三",
        },
      },
      required: ["路径", "目标目录"],
    },
  },
  {
    name: "sync_material_path",
    description:
      "把平台里一条材料记录重新关联到这份文件现在所在的位置（按内容指纹匹配，不搬文件）。" +
      "什么时候用：材料已在盘上、但文件树显示「未入队」或归档后「已解析」标志消失时；" +
      "或 `move_material` 返回「材料路径未同步」后复核。" +
      "什么时候别用：移动文件、改名、把从没入过库的文件登记成已解析——这些都不归它管。" +
      "返回后照抄：`数据[0].解析状态` 原样写进回执；`已变更` 为 true 说明路径已改好，false 时看 `缺口`。",
    inputSchema: {
      type: "object",
      properties: {
        路径: {
          type: "string",
          description:
            "文件现在的项目相对路径，必须是「材料/」下已存在的普通文件，例如 材料/06-话单与资金/资金/张三/流水.xlsx",
        },
      },
      required: ["路径"],
    },
  },
  {
    name: "enqueue_ingest",
    description:
      "把项目「材料/」下一份尚未解析的材料送入解析队列（代办「解析入库」）。" +
      "什么时候用：分析时发现某份材料还没解析，用户说「把它解析了」。一次一份。" +
      "什么时候别用：解析图片 / PDF / 音视频（平台不支持）；批量入队（先列清单让用户确认，逐份调）；" +
      "项目外的路径；想置顶（置顶只属于界面上的「解析入库」）。" +
      "返回结果只有四种：已入队 / 已解析 / 排队中 / 不能解析。",
    inputSchema: {
      type: "object",
      properties: {
        材料: {
          type: "string",
          description:
            "项目内相对路径，必须在「材料/」下，例如 材料/06-话单与资金/资金/张三建行流水.xlsx",
        },
        强制: { type: "boolean", description: "已解析的材料是否重新解析；默认 false（不重跑已解析的）" },
      },
      required: ["材料"],
    },
  },
  {
    name: "register_artifact",
    description:
      "把一份已写入最终位置的文本产物里的事实引用（[[fact:类型:id]]）登记成回链。" +
      "什么时候用：报告 / 研判 / 表格类说明**保存到最终路径之后**调一次；同一路径重复调用幂等。" +
      "什么时候别用：产物还在草稿区或临时目录；非文本文件（图片 / PDF / 表格二进制）；正文里没有引用标记。" +
      "无法识别的标记会进入「跳过」并逐条给原因，不会整体失败。",
    inputSchema: {
      type: "object",
      properties: {
        产物: {
          type: "string",
          description: "项目内相对路径，例如 研判/01-专题研判/A003-资金闭环/研判报告.md",
        },
      },
      required: ["产物"],
    },
  },
]

/**
 * 工具分发表（`收参数` 的参数白名单也在这里）。
 *
 * 导出给用例：直接调工具的实现测不到「模型传来的键被 `收参数` 丢掉」，
 * 只有经过分发入口才看得出（`#004-09`：门在入口，白名单漏键要能红）。
 */
export const 分发表: Record<
  工具名,
  (ctx: 工具上下文, args: Record<string, unknown>) => Promise<工具结果 | 图结果>
> = {
  search_materials: (ctx, args) =>
    search_materials(ctx, 收参数<Parameters<typeof search_materials>[1]>(args, ["关键词", "类型"], ["限制"], [])),
  query_entities: (ctx, args) =>
    query_entities(ctx, 收参数<Parameters<typeof query_entities>[1]>(args, ["类型", "关键词"], ["限制"], ["含已排除"])),
  query_relations: (ctx, args) =>
    query_relations(
      ctx,
      收参数<Parameters<typeof query_relations>[1]>(args, ["实体", "类型"], ["起", "止", "限制"], ["含已排除"]),
    ),
  query_events: (ctx, args) =>
    query_events(
      ctx,
      收参数<Parameters<typeof query_events>[1]>(
        args,
        ["类型", "参与实体", "地点", "用途"],
        ["起", "止", "限制"],
        ["含已排除", "含未验证"],
      ),
    ),
  aggregate_money: (ctx, args) =>
    aggregate_money(ctx, 收参数<Parameters<typeof aggregate_money>[1]>(args, ["账户"], ["起", "止"], [])),
  find_crossings: (ctx, args) =>
    find_crossings(
      ctx,
      收参数<Parameters<typeof find_crossings>[1]>(args, ["甲", "乙"], ["起", "止"], ["含未验证"]),
    ),
  get_citation: (ctx, args) =>
    get_citation(ctx, 收参数<Parameters<typeof get_citation>[1]>(args, ["事实类型", "事实id"], [], [])),
  query_rows: (ctx, args) =>
    query_rows(
      ctx,
      收参数<Parameters<typeof query_rows>[1]>(
        args,
        ["材料", "账户", "方向", "金额起", "金额止", "游标"],
        ["时间起", "时间止", "限制"],
        [],
      ),
    ),
  query_timeline: (ctx, args) =>
    query_timeline(
      ctx,
      收参数<Parameters<typeof query_timeline>[1]>(
        args,
        ["实体", "地点", "类型", "游标"],
        ["起", "止", "限制"],
        ["含未验证"],
      ),
    ),
  explore_entity: (ctx, args) =>
    explore_entity(
      ctx,
      收参数<Parameters<typeof explore_entity>[1]>(
        args,
        ["实体"],
        ["起", "止", "跳数", "限制"],
        ["含未验证"],
      ),
    ),
  money_flow: (ctx, args) =>
    money_flow(
      ctx,
      收参数<Parameters<typeof money_flow>[1]>(args, ["账户", "方向", "对手"], ["起", "止"], ["含未验证"]),
    ),
  list_source_profiles: (ctx, args) =>
    list_source_profiles(ctx, 收参数<Parameters<typeof list_source_profiles>[1]>(args, [], [], ["含撤销"])),
  build_source_profile: (ctx, args) =>
    build_source_profile(
      ctx,
      收参数<Parameters<typeof build_source_profile>[1]>(args, ["材料", "工作表", "名称"], [], ["覆盖"]),
    ),
  revoke_source_profile: (ctx, args) =>
    revoke_source_profile(ctx, 收参数<Parameters<typeof revoke_source_profile>[1]>(args, ["档案"], [], [])),
  graph_list: (ctx, args) => {
    // 无参数工具也要过 `收参数`：任何键都拒（漏键静默丢掉 = 模型以为传了、服务端当没看见）。
    收参数<Record<string, never>>(args, [], [], [])
    return graph_list(ctx)
  },
  graph_read: (ctx, args) => graph_read(ctx, 收参数<Parameters<typeof graph_read>[1]>(args, ["路径"], [], [])),
  graph_add: (ctx, args) =>
    graph_add(
      ctx,
      收参数<Parameters<typeof graph_add>[1]>(args, ["路径", "批次", "幂等键"], [], [], ["节点", "边"]),
    ),
  graph_update: (ctx, args) =>
    graph_update(
      ctx,
      收参数<Parameters<typeof graph_update>[1]>(args, ["路径", "批次", "幂等键"], [], [], ["目标"]),
    ),
  graph_remove: (ctx, args) =>
    graph_remove(
      ctx,
      收参数<Parameters<typeof graph_remove>[1]>(args, ["路径", "批次", "幂等键"], [], [], ["目标"]),
    ),
  move_material: (ctx, args) =>
    move_material(ctx, 收参数<Parameters<typeof move_material>[1]>(args, ["路径", "目标目录"], [], [])),
  sync_material_path: (ctx, args) =>
    sync_material_path(ctx, 收参数<Parameters<typeof sync_material_path>[1]>(args, ["路径"], [], [])),
  enqueue_ingest: (ctx, args) =>
    enqueue_ingest(ctx, 收参数<Parameters<typeof enqueue_ingest>[1]>(args, ["材料"], [], ["强制"])),
  register_artifact: (ctx, args) =>
    register_artifact(ctx, 收参数<Parameters<typeof register_artifact>[1]>(args, ["产物"], [], [])),
}

/**
 * 模型给的 JSON → 工具入参。**未列出的键 ⇒ bad_input**（fail-closed，不静默忽略——
 * 模型把「起始时间」写成 `起时` 时，静默丢掉等于按全时段返回，答案会悄悄错）。
 */
function 收参数<T>(
  args: Record<string, unknown>,
  文本: string[],
  整数: string[],
  布尔: string[],
  // 数组类参数（图工具的 节点 / 边 / 目标）：这里只判「是不是数组」，元素形状由工具 /
  // `hgraph-edit.ts` / `校验来源` 兜住——工具层不复制第二份字段白名单（`#002-06`）。
  数组: string[] = [],
): T {
  const 允许 = new Set([...文本, ...整数, ...布尔, ...数组])
  for (const 键 of Object.keys(args)) {
    if (!允许.has(键)) throw new 工具错误("bad_input", `不认识的参数：${键}；可用参数：${[...允许].join("、")}`)
  }
  const 结果: Record<string, unknown> = {}
  for (const 键 of 文本) {
    const 值 = args[键]
    if (值 === undefined) continue
    if (typeof 值 !== "string") throw new 工具错误("bad_input", `参数「${键}」必须是字符串`)
    结果[键] = 值
  }
  for (const 键 of 整数) {
    const 值 = args[键]
    if (值 === undefined) continue
    if (typeof 值 !== "number" || !Number.isInteger(值)) throw new 工具错误("bad_input", `参数「${键}」必须是整数`)
    结果[键] = 值
  }
  for (const 键 of 布尔) {
    const 值 = args[键]
    if (值 === undefined) continue
    if (typeof 值 !== "boolean") throw new 工具错误("bad_input", `参数「${键}」必须是布尔值`)
    结果[键] = 值
  }
  for (const 键 of 数组) {
    const 值 = args[键]
    if (值 === undefined) continue
    if (!Array.isArray(值)) throw new 工具错误("bad_input", `参数「${键}」必须是数组`)
    结果[键] = 值
  }
  return 结果 as unknown as T
}

/** 必填校验的唯一出处是 `TOOLS[i].inputSchema.required`——不要在分发处再抄一份清单（`#002-06`）。 */
function 校验必填(工具: string, args: Record<string, unknown>): void {
  const 声明 = TOOLS.find((条) => 条.name === 工具)
  // 声明缺失是内部契约破裂（`工具名` 与 `TOOLS` 两份清单不同步），不是模型可以自纠的参数错误：
  // 不能 `?? []` 当「无必填」放行（fail-open）。抛普通 Error ⇒ ④ 折成 tool_failed，原文只进留痕。
  if (声明 === undefined) throw new Error(`工具「${工具}」在 工具名 里但没有 inputSchema 声明（内部契约破裂）`)
  const 缺 = (声明.inputSchema.required ?? []).filter((键) => args[键] === undefined)
  if (缺.length > 0) throw new 工具错误("bad_input", `缺少必填参数：${缺.join("、")}`)
}

function 是工具名(name: string): name is 工具名 {
  return (工具名 as readonly string[]).includes(name)
}

/**
 * 写工具集合：只有它们需要属主门。**按名字显式列出**（不从 `tools/list` 描述里猜）——
 * 新增写工具时必须在这里加一行，否则它会静默按成员门放行。
 */
const 写工具名: ReadonlySet<string> = new Set([
  "build_source_profile",
  "revoke_source_profile",
  "graph_add",
  "graph_update",
  "graph_remove",
])

/** 工具执行失败回给模型的**唯一**文本；原文只进留痕。 */
const 工具失败文案 = "工具执行失败，已记入服务端日志"

/**
 * 信封违约是**实现错误**，不是模型可以自纠的参数错误——所以它**不是** `工具错误`：
 * 抛到 ④ 的 catch 后会折成 `tool_failed`，回给模型的只有固定文案（`09` §3.4）。
 */
class 信封违约 extends Error {
  constructor(message: string) {
    super(message)
    this.name = "信封违约"
  }
}

/**
 * `09` §3.4 的服务端硬校验。**只校验，不改写**——补字段是工具的事（§3.2）。
 * 失败一律 `tool_failed`：这是实现错误，不是模型可以自纠的参数错误。
 */
export function 校验信封(结果: 工具结果): void {
  const 缺: string[] = []
  for (const 键 of ["摘要", "数据", "口径", "缺口", "空原因", "出处", "下一步"] as const)
    // 键在 **且** 值不是 `undefined`：`数据: undefined` 序列化后会少一个字段，
    // 不能借「\`in\` 为真」混过去（R5 的空只有 `null` 与长度 0 的数组）。
    if (!(键 in 结果) || (结果 as unknown as Record<string, unknown>)[键] === undefined) 缺.push(键)
  if (缺.length > 0) throw new 信封违约(`缺字段：${缺.join("、")}`)

  if (typeof 结果.摘要 !== "string" || 结果.摘要.length === 0) throw new 信封违约("摘要必须是字符串")
  if (typeof 结果.口径 !== "string" || 结果.口径.length === 0) throw new 信封违约("口径必须是字符串")
  if (!Array.isArray(结果.缺口)) throw new 信封违约("缺口必须是数组")
  if (!Array.isArray(结果.出处) || !Array.isArray(结果.下一步)) throw new 信封违约("出处 / 下一步 必须是数组")
  if (结果.空原因 !== null && !(空原因枚举 as readonly string[]).includes(结果.空原因))
    throw new 信封违约(`空原因不在枚举里：${String(结果.空原因)}`)

  const 空 = 数据为空(结果.数据)
  if (结果.空原因 !== null && !空) throw new 信封违约("空原因非 null 时数据必须为空")
  if (结果.空原因 === null && 空) throw new 信封违约("数据为空时空原因必须非 null")
}

/**
 * 30 KB 确定性截断（§3.4）：按 `序列化字节`（`Buffer.byteLength(JSON.stringify(数据))`）算，从尾部截。
 *
 * 这只是**兜底**：`query_rows` 自己按同一个预算取页，正常情况下到这里已经 ≤ 30 KB。
 * 非数组 `数据`（`find_crossings` 的 `{ 共同关联, 共同时空 }`）没有「条」可截：
 * 不截，但也**不许静默**超限。
 */
export function 截断数据(数据: unknown, 缺口: readonly string[]): { 数据: unknown; 缺口: string[] } {
  if (!Array.isArray(数据)) {
    if (数据 === null || 数据 === undefined || 序列化字节(数据) <= 数据预算字节) return { 数据, 缺口: [...缺口] }
    return { 数据, 缺口: [...缺口, `数据非数组，无法按条截断（${序列化字节(数据)} 字节），已原样返回`] }
  }
  if (序列化字节(数据) <= 数据预算字节) return { 数据, 缺口: [...缺口] }
  let 留 = 数据.length
  while (留 > 1 && 序列化字节(数据.slice(0, 留)) > 数据预算字节) 留--
  // 两种情形都退到「连首条都超」（单条数组 `[huge]`、多行数组 `[huge, small]`）：一条都没截掉，
  // 但预算被突破这件事必须对模型可见（静默放行是 fail-open），所以原样返回 + 写缺口。
  // 提示里的数字用 `序列化字节(数据[0])`：讲的是「首条记录自身」，整数组序列化会多 `[` `]` 2 字节。
  if (序列化字节(数据.slice(0, 留)) > 数据预算字节)
    return {
      数据,
      缺口: [...缺口, `返回数据超过 30 KB，但首条记录自身即超限（${序列化字节(数据[0])} 字节），无法按条截断`],
    }
  return {
    数据: 数据.slice(0, 留),
    // 摘要 / 出处是工具在截断**之前**写好的，服务端不会回头改——把这条口径写进缺口，
    // 模型才不会把摘要里的行数当成交付行数。
    缺口: [...缺口, `返回数据超过 30 KB，已从尾部截掉 ${数据.length - 留} 条（摘要 / 出处按截断前数据计算）`],
  }
}

function 成功结果(结果: 工具结果 | 图结果): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(结果, null, 2) }] }
}

function 失败结果(错误码: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: 错误码, message }) }] }
}

/**
 * 建一个案件情报 MCP server（不碰 env / stdio，便于用 in-memory transport 测）。
 *
 * 生产入口交给上层：`connect()` 出的库、沙箱根、以及 `StdioServerTransport`。
 */
export function createCaseMcpServer(deps: CaseMcpDeps): Server {
  const server = new Server(
    { name: "openhive-case-mcp", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: 纪律正文 },
  )
  const 留痕 = deps.留痕 ?? 默认留痕
  const 预算 = deps.预算 ?? 默认预算

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS] }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const 开始 = performance.now()
    const 工具 = request.params.name
    let 身份: 调用身份 | undefined

    // 每次调用（成功 / 业务错误 / 两道门拒掉 / 未知工具 / 异常）都且只出一行。
    const 记 = (结果: CallToolResult, 码?: string, 错误原文?: string): CallToolResult => {
      留痕({
        ...(身份 === undefined ? {} : { userId: 身份.userId, projectId: 身份.projectId }),
        工具,
        耗时毫秒: Math.round(performance.now() - 开始),
        ok: 结果.isError !== true,
        ...(码 === undefined ? {} : { 错误码: 码 }),
        ...(错误原文 === undefined ? {} : { 错误原文 }),
      })
      return 结果
    }

    // ① 身份门。
    try {
      身份 = 解析调用身份({ workspaceRoot: deps.workspaceRoot, meta: request.params._meta })
    } catch (error) {
      if (error instanceof 身份错误) return 记(失败结果(error.code, error.message), error.code)
      return 记(失败结果("tool_failed", 工具失败文案), "tool_failed", 原文(error))
    }

    const ctx: 工具上下文 = { db: deps.db, 身份, workspaceRoot: deps.workspaceRoot }

    // ② 成员门。放在名字分发之前：未知工具名不该成为探路侧信道。
    try {
      await 校验成员(ctx)
    } catch (error) {
      if (error instanceof 工具错误) return 记(失败结果(error.code, error.message), error.code)
      return 记(失败结果("tool_failed", 工具失败文案), "tool_failed", 原文(error))
    }

    // ②b 属主门：只拦写工具，与 HTTP 的 `要属主: true` 对齐。同样在名字分发之前——
    // 成员调 build/revoke 时，不管参数指向什么（甚至档案不存在）都先回 forbidden，
    // 不拿 not_found / bad_input 当探路侧信道。未知名字不匹配写工具集合，仍落到 ③。
    if (写工具名.has(工具)) {
      try {
        // 判据仍是 `校验属主` 一份；只有话术按工具族区分（图写工具 / 数据源档案）。
        await 校验属主(ctx, 图工具名.has(工具) ? "只有项目属主能改关系图" : undefined)
      } catch (error) {
        if (error instanceof 工具错误) return 记(失败结果(error.code, error.message), error.code)
        return 记(失败结果("tool_failed", 工具失败文案), "tool_failed", 原文(error))
      }
    }

    // ③ 名字。
    if (!是工具名(工具)) return 记(失败结果("unknown_tool", `未知工具：${工具}`), "unknown_tool")

    // ④ 调工具。
    try {
      // 必填校验在分发之前：`收参数` 只管键白名单 + 类型，必填只认 `inputSchema.required`。
      校验必填(工具, request.params.arguments ?? {})
      // 计数在分发之前：未知工具名已在 ③ 提前 return，不进分发也不计数。
      const 第几次 = 预算.计次(身份)
      const 执行 = deps.工具表?.[工具] ?? 分发表[工具]
      const 结果 = await 执行(ctx, request.params.arguments ?? {})
      // R48：图结果是「一次改动的回执」，不套七字段信封、也不做数组截断。预算计次仍在分发前
      // （上面那行）；图工具没有 `缺口`，上限提示挂成**显式字段**（同一预算出口，R86 #11）。
      if (图工具名.has(工具)) {
        const 图 = 第几次 >= 预算上限 ? { ...结果, 预算上限缺口 } : 结果
        return 记(成功结果(图))
      }

      // 走到这里只可能是查库工具；`分发表` 两侧按工具名互斥，TS 看不见这层相关性，故显式收窄。
      const 查库 = 结果 as 工具结果
      校验信封(查库)
      const 截 = 截断数据(查库.数据, 查库.缺口)
      // 截断后镜像仍成立：至少留 1 条，且截断不改 `空原因`。
      // 上限缺口只进**成功**返回（失败返回先让模型纠正错误码），追加在末尾、不覆盖工具自己的缺口。
      const 缺口 = 第几次 >= 预算上限 ? [...截.缺口, 预算上限缺口] : 截.缺口
      return 记(成功结果({ ...查库, 数据: 截.数据, 缺口 }))
    } catch (error) {
      if (error instanceof 工具错误) return 记(失败结果(error.code, error.message), error.code)
      return 记(失败结果("tool_failed", 工具失败文案), "tool_failed", 原文(error))
    }
  })

  return server
}
