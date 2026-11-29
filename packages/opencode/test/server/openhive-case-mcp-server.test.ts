import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { sql } from "drizzle-orm"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { connect } from "@opencode-ai/auth/db"
import { migrate } from "@opencode-ai/auth/migrate"
import { restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import {
  createCaseMcpServer,
  工具名,
  探索原语摘要,
  新预算计数,
  预算上限缺口,
  type 调用留痕,
  type 预算计数,
} from "../../src/server/openhive/case-mcp-server"
import type { Queryable } from "../../src/server/openhive/case-store"
import { upsertEntity } from "../../src/server/openhive/case-fact-store"

/**
 * 计划 6 · Task 5：MCP 服务器装配。
 *
 * 用 SDK 的 in-memory transport 走真实握手（与 `packages/asset-service/src/governance.test.ts`
 * 同款）：协议面（tools/list）、两道门（身份 / 成员）、错误映射、调用留痕都在真客户端上调。
 *
 * 夹具为什么自己 `connect()`：`校验成员` 与工具都发带参查询，PGlite 把多条连接汇进同一个
 * PG 会话，`bun-sql` 的语句缓存却是连接级的 ⇒ 用夹具自带的 `pg.db` 从第二条用例起会撞
 * `42P05 prepared statement … already exists`。照 `openhive-case-mcp-tools.test.ts` 的做法：
 * `startProductionDb()` 只负责起库，自己用生产入口建**一个**客户端跑完全部用例。
 */
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })

/** 沙箱根：身份解析只做路径比较，不碰磁盘，用临时目录下的一个不存在路径即可。 */
const 沙箱根 = resolve(tmpdir(), "openhive-mcp-工具沙箱")
/** 属主：数据源档案的写工具只对 owner 放开（与 HTTP 的 `要属主: true` 对齐）。 */
const 身份甲 = { userId: "u-工具-甲", projectId: "p-工具-甲" }
/** Task 4 身份隔离用例用：同一套 deps 换一个 `(userId, projectId)`，计数必须从 1 重新开始。 */
const 身份乙 = { userId: "u-工具-乙", projectId: "p-工具-乙" }
/** 同一项目里的普通成员：读工具放行，写工具必须 forbidden（Critical 1 的判别身份）。 */
const 身份丙 = { userId: "u-工具-丙", projectId: 身份甲.projectId }
/**
 * 白名单握手用例专用身份（独立项目）：三个工具都要真握手调一次 `含未验证: true`，
 * 落到共享项目会改掉既有「实体清单只有 e-好」这类精确断言（`#005-34`）。
 */
const 身份丁 = { userId: "u-工具-丁", projectId: "p-工具-白名单" }
const 白名单目录 = `${沙箱根}/u-工具-丁/p-工具-白名单`

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined
let 客户端: ReturnType<typeof connect> | undefined

const 库 = () => {
  if (!客户端) throw new Error("数据库夹具还没起来——beforeAll 没跑完")
  return 客户端
}

const 收集: 调用留痕[] = []
let 服务: ReturnType<typeof createCaseMcpServer>
let client: Client

beforeAll(async () => {
  pg = await startProductionDb()
  客户端 = connect({ ...process.env, PG_POOL_MAX: "1" })
  await migrate(客户端)

  // `project_member.user_id` 有指向 `auth.user(id)` 的外键，先有用户行才加得进成员表。
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${身份甲.userId}, '970043', '服务器民警甲', 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await 客户端.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${身份甲.projectId}, ${身份甲.userId}, 'owner', 0)
  `)
  // 普通成员（同项目）：用来钉「写工具要属主，读工具仍对成员放开」。
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${身份丙.userId}, '970045', '服务器民警丙', 'z', 'z', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await 客户端.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${身份丙.projectId}, ${身份丙.userId}, 'member', 0)
  `)
  // 身份隔离用例：第二个合法成员（自己的用户行 + 自己的项目成员行，目录也落在自己沙箱下）。
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${身份乙.userId}, '970044', '服务器民警乙', 'y', 'y', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await 客户端.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${身份乙.projectId}, ${身份乙.userId}, 'member', 0)
  `)
  // 白名单握手用例：独立项目与两个实体（`find_crossings` 解析甲 / 乙，`query_timeline` 解析实体）。
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${身份丁.userId}, '970046', '服务器民警丁', 'w', 'w', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await 客户端.execute(sql`
    insert into auth.project_member (project_id, user_id, role, time_created)
    values (${身份丁.projectId}, ${身份丁.userId}, 'member', 0)
  `)
  await upsertEntity(库(), {
    id: "e-好",
    projectId: 身份甲.projectId,
    type: "人",
    canonicalValue: "王五",
    aliases: [],
  })
  await upsertEntity(库(), {
    id: "e-白甲",
    projectId: 身份丁.projectId,
    type: "人",
    canonicalValue: "白甲",
    aliases: [],
  })
  await upsertEntity(库(), {
    id: "e-白乙",
    projectId: 身份丁.projectId,
    type: "人",
    canonicalValue: "白乙",
    aliases: [],
  })
  // `money_flow` 真握手要解析账户：白名单放行必须发生在解析之前，给一个账户实体即可。
  await upsertEntity(库(), {
    id: "e-白账",
    projectId: 身份丁.projectId,
    type: "账户",
    canonicalValue: "6222021234567899",
    aliases: [],
  })

  // 共享夹具也注入独立预算：模块级默认单例是**全进程共享**的隐藏配额，跑得越多越接近 12，
  // 第 12 次落在哪条用例上会变成执行顺序的副产物（`#005-34`）。生产仍走默认单例，这里只改测试。
  服务 = createCaseMcpServer({
    db: 库(),
    workspaceRoot: 沙箱根,
    留痕: (行) => 收集.push(行),
    预算: 新预算计数(),
  })
  const [客户端侧, 服务端侧] = InMemoryTransport.createLinkedPair()
  await 服务.connect(服务端侧)
  client = new Client({ name: "工具客户端", version: "0.0.0" })
  await client.connect(客户端侧)
})

afterAll(async () => {
  await client?.close()
  await 客户端?.$client.close()
  await pg?.stop()
  restorePoolMax()
})

test("tools/list 返回 23 个工具，名字与设计 §7.1 + T012 的 5 个图工具 + 017 的 move / sync + 019 的 enqueue / register 逐字一致", async () => {
  const tools = (await client.listTools()).tools.map((t) => t.name).sort()
  expect(tools).toEqual([
    "aggregate_money",
    "build_source_profile",
    "enqueue_ingest",
    "explore_entity",
    "find_crossings",
    "get_citation",
    "graph_add",
    "graph_list",
    "graph_read",
    "graph_remove",
    "graph_update",
    "list_source_profiles",
    "money_flow",
    "move_material",
    "query_entities",
    "query_events",
    "query_relations",
    "query_rows",
    "query_timeline",
    "register_artifact",
    "revoke_source_profile",
    "search_materials",
    "sync_material_path",
  ])
})

// ─────────────────────── 015 审查 FR-050：工具描述三段式 ───────────────────────
//
// 模型只读 `description` 决定调不调、调哪个：只写「返回什么」不够，必须写清
// 「什么时候用 / 什么时候别用 / 返回后照抄哪些字段」。三段用**字面标记**、顺序固定，
// 防止被改写成近义词后客户端解析 / 审阅都认不出。图工具不在本文件的 TOOLS 里，跳过。
const 三段标记 = ["什么时候用：", "什么时候别用：", "返回后照抄："] as const
/** 四个探索原语：描述必须以同一个固定摘要开头（常量在实现里只有一处）。 */
const 探索原语名 = ["query_rows", "query_timeline", "explore_entity", "money_flow"] as const

test("每个非图工具的描述都写清 什么时候用 / 什么时候别用 / 返回后照抄，且顺序固定", async () => {
  // `move_material` 的模型可见描述由 017 契约 §1.2 定稿、`enqueue_ingest` / `register_artifact`
  // 由 019 契约 §1.1 / §1.2 定稿（都只有「什么时候用 / 别用」两段），不按 015 的三段式写；
  // 它们的七字段口径在契约里，不靠描述补第三段。T013 曾整条把它们排除，T014 收窄成**两段可
  // 断言**：仍检查写了什么、顺序对不对，但只检查合同上的那两段（M1）。
  const 两段例外 = new Set(["move_material", "enqueue_ingest", "register_artifact"])
  const tools = (await client.listTools()).tools.filter((条) => !条.name.startsWith("graph_"))
  // 23 个工具里 5 个图工具不在本文件 ⇒ 18 个信封工具，一个都不能漏。
  expect(tools).toHaveLength(18)
  for (const 工具 of tools) {
    const 描述 = 工具.description ?? ""
    const 应有 = 两段例外.has(工具.name) ? 三段标记.slice(0, 2) : 三段标记
    const 位置 = 应有.map((标记) => 描述.indexOf(标记))
    // 失败时把工具名与缺的段一起打出来：只报「false」看不出是谁缺。
    expect({ 工具: 工具.name, 缺段: 应有.filter((_, 序) => 位置[序] < 0) }).toEqual({
      工具: 工具.name,
      缺段: [],
    })
    // 顺序必须固定（升序且互不重叠由 indexOf 唯一出现保证：段名各出现一次）。
    expect({ 工具: 工具.name, 位置 }).toEqual({
      工具: 工具.name,
      位置: [...位置].sort((甲, 乙) => 甲 - 乙),
    })
    expect(应有.map((标记) => 描述.split(标记).length - 1)).toEqual(应有.map(() => 1))
    // 例外不是「不查」：它的第三段必须**明确不写**（写了却不对齐 015 的格式才该被发现）。
    if (两段例外.has(工具.name)) expect(描述).not.toContain("返回后照抄：")
  }
})

test("四个探索原语的描述都以同一个固定摘要开头", async () => {
  const tools = (await client.listTools()).tools
  for (const 名 of 探索原语名) {
    const 工具 = tools.find((条) => 条.name === 名)
    // 用 startsWith 而不是 toContain：摘要必须是开头，藏在中间等于没写。
    expect({ 工具: 名, 开头: 工具?.description?.startsWith(探索原语摘要) }).toEqual({ 工具: 名, 开头: true })
  }
})

// 反向断言：三段要写实内容，不能是空壳。`query_rows` 明确拒绝 `备注关键词`
// （分发表白名单里没有它 ⇒ 收参数抛 bad_input，case-mcp-server.ts 的 分发表）。
test("query_rows 的「什么时候别用」写明它真实会拒的参数（备注关键词）", async () => {
  const 描述 = (await client.listTools()).tools.find((条) => 条.name === "query_rows")?.description ?? ""
  const 起 = 描述.indexOf("什么时候别用：")
  const 止 = 描述.indexOf("返回后照抄：")
  expect(起).toBeGreaterThanOrEqual(0)
  expect(止).toBeGreaterThan(起)
  const 段 = 描述.slice(起, 止)
  expect(段).toContain("备注关键词")
})

// Task 5 A5：`工具名` 与 `TOOLS` 不同步的**运行时**分支（`校验必填` 找不到声明 ⇒ 内部契约
// 破裂）此前没有永久用例。污染 `工具名` 必须 `finally` 还原：下一条「逐项相等」就是见证——
// 少了 `pop()`，它会看到多出来的名字（`#005-34`）。
// 调用走真握手，钉的是「异常 ⇒ tool_failed + 原文只进留痕」这条完整链路。
test("工具名 里多出未声明工具 ⇒ 真握手回 tool_failed，留痕原文含「内部契约破裂」", async () => {
  const 前 = 收集.length
  ;(工具名 as unknown as string[]).push("幽灵工具")
  try {
    const 结果 = await client.callTool({
      name: "幽灵工具",
      arguments: {},
      _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
    })
    expect(结果.isError).toBe(true)
    const 文本 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { error: string; message: string }
    expect(文本.error).toBe("tool_failed")
    // 原文（含内部契约）不回给模型，只进留痕。
    expect(文本.message).not.toContain("内部契约破裂")
    expect(收集[前]!.错误码).toBe("tool_failed")
    expect(收集[前]!.错误原文).toContain("内部契约破裂")
  } finally {
    ;(工具名 as unknown as string[]).pop()
  }
})

// Task 3.5 fix1：`工具名`（名字侧）与 `TOOLS`（声明侧）是两份平行清单——TS 只有 `分发表` 被
// `Record<工具名, …>` 兜住，`TOOLS` 漏写不报错。漏写时 `校验必填` 找不到声明已 fail-closed 抛错，
// 但根因要在这里一眼看出是谁多谁少；比较走 tools/list（模型看到的同一份），不再抄第三份。
// 变异：往 `工具名` 临时加一个不存在于 `TOOLS` 的名字 ⇒ 本用例红（只在名字里 多出它）。
test("工具名 与 tools/list 声明逐项相等（两份清单不许漂移）", async () => {
  const 声明 = (await client.listTools()).tools.map((条) => 条.name)
  const 名字侧 = new Set(工具名 as readonly string[])
  const 声明侧 = new Set(声明)
  const 只在名字里 = (工具名 as readonly string[]).filter((名字) => !声明侧.has(名字))
  const 只在声明里 = 声明.filter((名字) => !名字侧.has(名字))
  expect(只在名字里).toEqual([])
  expect(只在声明里).toEqual([])
})

test("不带 _meta 调用 ⇒ isError + identity_required", async () => {
  const 前 = 收集.length
  const 结果 = await client.callTool({ name: "query_entities", arguments: {} })
  expect(结果.isError).toBe(true)
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("identity_required")
  // 门拒掉的调用也要留痕。
  expect(收集[前]!.错误码).toBe("identity_required")
})

test("_meta 目录指向别人的沙箱 ⇒ identity_required（不是静默返回空）", async () => {
  const 结果 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-乙/p-工具-甲` },
  })
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("identity_required")
})

test("是身份但不是项目成员 ⇒ not_a_member", async () => {
  const 结果 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-外人", "openhive/directory": `${沙箱根}/u-外人/p-工具-甲` },
  })
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("not_a_member")
})

test("正常调用：返回本项目数据，且被包成 JSON 文本", async () => {
  const 结果 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBeFalsy()
  const 体 = JSON.parse((结果.content as { text: string }[])[0]!.text)
  expect(体.数据.map((行: { id: string }) => 行.id)).toEqual(["e-好"])
  expect(体.口径).toContain("默认不含")
})

test("未知工具名 ⇒ unknown_tool（两道门过了才判名字）", async () => {
  const 结果 = await client.callTool({
    name: "no_such_tool",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBe(true)
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("unknown_tool")
})

// 上面那条给的是「合法身份 + 合法成员」，两种分发顺序都会回 unknown_tool，没有判别力。
// 这两条把未知工具名放到门**之前**必然出错的位置：名字判断一旦前移就会红。
test("未知工具名 + 不带 _meta ⇒ identity_required（身份门先于判名字）", async () => {
  const 结果 = await client.callTool({ name: "no_such_tool", arguments: {} })
  expect(结果.isError).toBe(true)
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("identity_required")
})

test("未知工具名 + 是身份但非成员 ⇒ not_a_member（成员门先于判名字）", async () => {
  const 结果 = await client.callTool({
    name: "no_such_tool",
    arguments: {},
    _meta: { "openhive/user": "u-外人", "openhive/directory": `${沙箱根}/u-外人/p-工具-甲` },
  })
  expect(结果.isError).toBe(true)
  expect(JSON.parse((结果.content as { text: string }[])[0]!.text).error).toBe("not_a_member")
})

test("未列出的参数 ⇒ bad_input，message 列出可用参数", async () => {
  const 结果 = await client.callTool({
    name: "query_entities",
    arguments: { 起时: 1 },
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBe(true)
  const 文本 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { error: string; message: string }
  expect(文本.error).toBe("bad_input")
  expect(文本.message).toContain("可用参数")
  expect(文本.message).toContain("含已排除")
})

// Task 4 / 09 §4.5：`地点` 是合法参数（工具自身会明确拒答「能力未就绪」）。
// 不能停在 `收参数` 的白名单外报 bad_input——那等于把「能力没做」说成「参数写错了」。
test("query_events 带地点不再 bad_input：参数已进白名单，工具明确拒答", async () => {
  const 结果 = await client.callTool({
    name: "query_events",
    arguments: { 地点: "城东宾馆" },
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  // 只钉协议层「不再是参数错误」；信封语义由工具层用例钉住——白名单单独保留时本用例恒绿，
  // 这正是变异预期的分工（notes：变异删工具分支，MCP 层用例不红）。
  expect(结果.isError).not.toBe(true)
})

// 设计 §13.5：三个读工具的 schema 含 `含未验证`，分发表白名单也必须放行。
// 删掉任一条白名单项，对应用例即回 bad_input（`收参数` 把未知键当坏参数）。
const 白名单元 = {
  "openhive/user": 身份丁.userId,
  "openhive/directory": 白名单目录,
}

test("query_events 真握手可传 含未验证（schema 与白名单都认）", async () => {
  const 结果 = await client.callTool({ name: "query_events", arguments: { 含未验证: true }, _meta: 白名单元 })
  expect(结果.isError).not.toBe(true)
})

test("find_crossings 真握手可传 含未验证（schema 与白名单都认）", async () => {
  const 结果 = await client.callTool({
    name: "find_crossings",
    arguments: { 甲: "白甲", 乙: "白乙", 含未验证: true },
    _meta: 白名单元,
  })
  expect(结果.isError).not.toBe(true)
})

test("query_timeline 真握手可传 含未验证（schema 与白名单都认）", async () => {
  const 结果 = await client.callTool({
    name: "query_timeline",
    arguments: { 实体: "白甲", 含未验证: true },
    _meta: 白名单元,
  })
  expect(结果.isError).not.toBe(true)
})

test("explore_entity 真握手可传 含未验证（schema 与白名单都认）", async () => {
  const 结果 = await client.callTool({
    name: "explore_entity",
    arguments: { 实体: "白甲", 含未验证: true },
    _meta: 白名单元,
  })
  expect(结果.isError).not.toBe(true)
})

test("money_flow 真握手可传 含未验证（schema 与白名单都认）", async () => {
  const 结果 = await client.callTool({
    name: "money_flow",
    arguments: { 账户: "6222021234567899", 含未验证: true },
    _meta: 白名单元,
  })
  expect(结果.isError).not.toBe(true)
})

// Task 3.5：`收参数` 只做键白名单 + 类型校验，不查必填；`inputSchema.required` 只是给客户端看的。
// 分发前必须补上必填校验，否则 `get_citation({})` 会带着 undefined 一路跑到工具里、返回「成功」信封。
test("get_citation({}) ⇒ bad_input，消息点名缺 事实类型（必填来自 inputSchema.required）", async () => {
  const 结果 = await client.callTool({
    name: "get_citation",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBe(true)
  const 文本 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { error: string; message: string }
  expect(文本.error).toBe("bad_input")
  expect(文本.message).toBe("缺少必填参数：事实类型、事实id")
})

test("get_citation 有 事实类型 缺 事实id ⇒ bad_input，消息只点名 事实id", async () => {
  const 结果 = await client.callTool({
    name: "get_citation",
    arguments: { 事实类型: "entity" },
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBe(true)
  const 文本 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { error: string; message: string }
  expect(文本.error).toBe("bad_input")
  expect(文本.message).toBe("缺少必填参数：事实id")
})

// 防误伤：没有 `required` 的工具不能被必填校验挡住。
test("无必填的工具（query_entities({})）不受必填校验影响，仍正常返回", async () => {
  const 结果 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(结果.isError).toBeFalsy()
  const 体 = JSON.parse((结果.content as { text: string }[])[0]!.text)
  expect(体.数据.map((行: { id: string }) => 行.id)).toEqual(["e-好"])
})

test("每次调用（成功与失败各一次）都出一条留痕", async () => {
  // 前面几条用例已经往 `收集` 里写过行；这条用例只对「接下来这一次成功 + 一次被门拒掉」判定。
  收集.length = 0
  const 成功 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  expect(成功.isError).toBeFalsy()
  const 拒 = await client.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-外人", "openhive/directory": `${沙箱根}/u-外人/p-工具-甲` },
  })
  expect(拒.isError).toBe(true)

  expect(收集.map((行) => 行.ok)).toEqual([true, false])
  expect(收集[0]).toMatchObject({ userId: "u-工具-甲", projectId: "p-工具-甲", 工具: "query_entities" })
  expect(收集[1]!.错误码).toBe("not_a_member")
})

test("工具抛非业务异常 ⇒ tool_failed，不把 SQL 原文回给模型", async () => {
  // 第一次 execute 是成员校验（`校验成员` 的 `select 1 … limit 1`）：返回一行让它通过。
  // 之后每次抛 ⇒ 异常来自**工具执行**分支，而不是成员门（否则这条用例只是在测同一处门）。
  let 调用次数 = 0
  const 收集2: 调用留痕[] = []
  const 坏服务 = createCaseMcpServer({
    db: {
      execute: async () => {
        调用次数 += 1
        if (调用次数 === 1) return [{ ok: 1 }]
        throw new Error('tool-time syntax error at or near "select" — from auth.case_entity')
      },
    } as unknown as Queryable,
    workspaceRoot: 沙箱根,
    留痕: (行) => 收集2.push(行),
  })
  const [坏客户端侧, 坏服务端侧] = InMemoryTransport.createLinkedPair()
  await 坏服务.connect(坏服务端侧)
  const 坏客户端 = new Client({ name: "坏客户端", version: "0.0.0" })
  await 坏客户端.connect(坏客户端侧)

  const 结果 = await 坏客户端.callTool({
    name: "query_entities",
    arguments: {},
    _meta: { "openhive/user": "u-工具-甲", "openhive/directory": `${沙箱根}/u-工具-甲/p-工具-甲` },
  })
  const 文本 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { error: string; message: string }
  expect(文本.error).toBe("tool_failed")
  expect(文本.message).not.toContain("syntax error")
  expect(文本.message).not.toContain("auth.case_entity")
  // 两次 execute：第一次放行成员校验，第二次才是工具期抛异常——证明走到了工具执行分支。
  expect(调用次数).toBe(2)
  // 原文没丢：只进留痕给运维查，不回给模型。
  expect(收集2[0]!.错误原文).toContain("tool-time syntax error")
  await 坏客户端.close()
  await 坏服务.close()
})

// ───────────────────────── Task 4：instructions 纪律正文 + 12 次预算 ─────────────────────────
//
// 三条预算用例都**自己注入** `新预算计数()`，不碰模块级默认单例：否则同文件用例的调用会
// 混进同一个计数，第 12 次在哪条用例上出现就变成执行顺序的副产物（`#005-34`）。

const 甲meta = {
  "openhive/user": 身份甲.userId,
  "openhive/directory": `${沙箱根}/${身份甲.userId}/${身份甲.projectId}`,
}
const 乙meta = {
  "openhive/user": 身份乙.userId,
  "openhive/directory": `${沙箱根}/${身份乙.userId}/${身份乙.projectId}`,
}

/** 每条预算用例一套独立的 server + client（`预算` 是 deps，不是 Server 参数）。 */
async function 用带预算的服务<T>(预算: 预算计数, 用例: (客: Client) => Promise<T>): Promise<T> {
  const 沙箱服务 = createCaseMcpServer({
    db: 库(),
    workspaceRoot: 沙箱根,
    留痕: (行) => 收集.push(行),
    预算,
  })
  const [客户端侧, 服务端侧] = InMemoryTransport.createLinkedPair()
  await 沙箱服务.connect(服务端侧)
  const 沙箱客户端 = new Client({ name: "预算客户端", version: "0.0.0" })
  await 沙箱客户端.connect(客户端侧)
  try {
    return await 用例(沙箱客户端)
  } finally {
    await 沙箱客户端.close()
    await 沙箱服务.close()
  }
}

/** 调一次无必填的 query_entities，返回成功信封本体（预算缺口在 `缺口` 里）。 */
async function 调一次(客: Client, meta: Record<string, string>): Promise<{ 缺口: string[] }> {
  const 结果 = await 客.callTool({ name: "query_entities", arguments: {}, _meta: meta })
  expect(结果.isError).toBeFalsy()
  return JSON.parse((结果.content as { text: string }[])[0]!.text) as { 缺口: string[] }
}

test("握手后 getInstructions() 逐条含八条纪律的检索关键词，且 1..8 编号都在", () => {
  const 正文 = client.getInstructions()
  expect(typeof 正文).toBe("string")
  // 逐条断言（不是只验 length > 0）：关键词取自 §5.2 八条各自的标题语义。
  expect(正文).toContain("先解析再查询") // 1
  expect(正文).toContain("空结果照抄") // 2
  expect(正文).toContain("数字只认本次返回") // 3
  expect(正文).toContain("时间窗必须进结论") // 4
  expect(正文).toContain("四类限定显式标注") // 5
  expect(正文).toContain("三种停") // 6
  expect(正文).toContain("同参不重调") // 7
  expect(正文).toContain("不跨问题") // 8
  for (const 编号 of [1, 2, 3, 4, 5, 6, 7, 8]) expect(正文).toContain(`\n${编号}. `)
  // 第 1 条讲「照抄空原因」、第 6 条讲「12 次 / 停下来」：两个最容易被改丢的词单独钉。
  expect(正文).toContain("空原因")
  expect(正文).toContain("12 次")
  expect(正文).toContain("停下来")
  // 第 6 条的两半：12 次是服务端闸；30 秒**没有**任何服务端闸、只是纪律（`09` §5.2 #6 / §5.4）。
  // 正文按 §5.2 原文写「没有任何服务端闸，只是纪律」，与「不计时」同义。
  expect(正文).toContain("30 秒")
  expect(正文).toContain("没有任何服务端闸")
  expect(正文).toContain("尽量在一次回答里收尾")
  // §5.2 只有八条：正文里出现「9.」就是被扩写走样。半角 / 全角都要挡
  // （只认行首半角时，写成「９.」的第 9 条仍会溜过去）。
  expect(正文).not.toMatch(/^[9９]\./m)
})

// 文案按「近 10 分钟内」而不是「本次探索」：计数是 (userId, projectId) + 空闲窗口的累计，
// 同一民警窗口内连续追问共用一个计数（§13.5 的两条近似）。
test("第 12 次工具调用起，返回的 缺口 末尾出现「近 10 分钟内查询已达 12 次」", async () => {
  await 用带预算的服务(新预算计数(), async (客) => {
    for (let 第 = 1; 第 <= 11; 第 += 1) {
      const 体 = await 调一次(客, 甲meta)
      expect(体.缺口).not.toContain(预算上限缺口)
    }
    const 第十二次 = await 调一次(客, 甲meta)
    expect(第十二次.缺口.at(-1)).toBe(预算上限缺口)
  })
})

test("第 11 次调用不注入上限缺口（上限从第 12 次起才算达到）", async () => {
  await 用带预算的服务(新预算计数(), async (客) => {
    let 最后一次: { 缺口: string[] } | undefined
    for (let 第 = 1; 第 <= 11; 第 += 1) 最后一次 = await 调一次(客, 甲meta)
    expect(最后一次!.缺口).not.toContain(预算上限缺口)
  })
})

test("空闲超过窗口后重新计数：窗口 0 时 12 次连续调用都不带上限缺口", async () => {
  // 窗口 0 毫秒 ⇒ 每次调用都超过窗口、各自算第 1 次（不用 sleep，也不依赖真实时钟推进）。
  await 用带预算的服务(新预算计数(0), async (客) => {
    for (let 第 = 1; 第 <= 12; 第 += 1) {
      const 体 = await 调一次(客, 甲meta)
      expect(体.缺口).not.toContain(预算上限缺口)
    }
  })
})

// 窗口判定的边界要**确定性**地钉住，不能靠 12 次异步调用是否恰好跨毫秒：
// 冻结时钟后，同毫秒两次调用在「窗口 0」下必须各算第 1 次。
// 变异：把 `现在 - 最后 < 窗口毫秒` 改回 `<=` ⇒ 第二次读成 2，本用例红。
test("窗口 0 时同毫秒两次调用也各算第 1 次（累加条件是严格小于）", () => {
  setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
  try {
    const 预算 = 新预算计数(0)
    expect(预算.计次(身份甲)).toBe(1)
    expect(预算.计次(身份甲)).toBe(1)
  } finally {
    setSystemTime()
  }
})

// 复审 M1：计次若挪到「工具执行之后」，失败调用不占号——上面那条「第 12 次起注入」仍会绿。
// 判别原理：10 次成功 → 1 次 bad_input（未知参数，仍在 ④ 分发分支内、只是工具抛错）→ 1 次成功。
// 计次在分发**前** ⇒ 失败那次占第 11 号，最后一次成功是第 12 号、**带**上限缺口；
// 计次在分发**后** ⇒ 失败不占号，最后一次成功才第 11 号、**不带**。
test("计数在分发前：中间一次 bad_input 也占号，最后一次成功才带上限缺口", async () => {
  await 用带预算的服务(新预算计数(), async (客) => {
    for (let 第 = 1; 第 <= 10; 第 += 1) {
      const 体 = await 调一次(客, 甲meta)
      expect(体.缺口).not.toContain(预算上限缺口)
    }
    // 第 11 次：`query_entities` 没有必填，未知参数由分发表里的 `收参数` 抛 bad_input。
    const 失败 = await 客.callTool({ name: "query_entities", arguments: { 未声明参数: 1 }, _meta: 甲meta })
    expect(失败.isError).toBe(true)
    expect(JSON.parse((失败.content as { text: string }[])[0]!.text).error).toBe("bad_input")

    const 最后 = await 调一次(客, 甲meta)
    expect(最后.缺口).toContain(预算上限缺口)
  })
})

// 复审 M2：上限缺口必须**追加**在工具自己的缺口之后。
// 变异：`[...截.缺口, 预算上限缺口]` 改成 `[预算上限缺口]` ⇒ 本用例红（内核那条被覆盖）。
test("上限缺口追加在工具自己的缺口之后，不覆盖它", async () => {
  // 计次恒返回 12：绕开真实计数，只验「追加」这一段（`预算` 是测试注入口）。
  await 用带预算的服务({ 计次: () => 12 }, async (客) => {
    // `限制: 999` > 内核最大 200 ⇒ 工具自带「请求的 999 行超过上限，已按 200 行取」。
    const 结果 = await 客.callTool({ name: "query_rows", arguments: { 限制: 999 }, _meta: 甲meta })
    expect(结果.isError).toBeFalsy()
    const 体 = JSON.parse((结果.content as { text: string }[])[0]!.text) as { 缺口: string[] }
    const 内核缺口 = "请求的 999 行超过上限，已按 200 行取"
    expect(体.缺口).toContain(内核缺口)
    expect(体.缺口).toContain(预算上限缺口)
    // 只追加一次：数量写死（不是只 toContain——重复追加 / 覆盖都会改变长度）。
    // 3 条 = 内核两条（「超上限」＋该项目零明细的「本项目没有任何已入库明细」）＋ 预算一条。
    expect(体.缺口).toHaveLength(3)
    // 顺序也要钉：内核那条在前，上限缺口追加在末尾。
    expect(体.缺口.indexOf(内核缺口)).toBeLessThan(体.缺口.indexOf(预算上限缺口))
  })
})

test("计数按 (userId, projectId) 隔离：甲用满 12 次后，乙第一次调用不带上限缺口", async () => {
  await 用带预算的服务(新预算计数(), async (客) => {
    for (let 第 = 1; 第 <= 12; 第 += 1) await 调一次(客, 甲meta)
    const 甲第十二 = await 调一次(客, 甲meta)
    expect(甲第十二.缺口.at(-1)).toBe(预算上限缺口)

    const 乙第一次 = await 调一次(客, 乙meta)
    expect(乙第一次.缺口).not.toContain(预算上限缺口)
  })
})

// P4 Task 6：三个数据源档案工具走真握手。夹具直接种材料 + 格式缓存（生产入口之外的
// 「已解析材料」最小形状），钉的是 MCP 层握手与参数白名单；建档规则本身由 DAO 用例守着。
// 身份甲 是 owner：写工具（build / revoke）成功路径的前提就是属主。
test("数据源档案：build / list / revoke 走真握手", async () => {
  await 库().execute(sql`
    insert into auth.case_material (id, project_id, file_name, kind, fingerprint, path, created_at)
    values ('m-mcp-档案', ${身份甲.projectId}, '档案流水.xlsx', '资金', 'fp-mcp-档案', '档案流水.xlsx', 0)
  `)
  await 库().execute(sql`
    update auth.case_material
       set format_fingerprints = ${JSON.stringify([{ 工作表: "Sheet1", 指纹: "fp-mcp-档案" }])}::text::jsonb
     where project_id = ${身份甲.projectId} and id = 'm-mcp-档案'
  `)
  await 库().execute(sql`
    insert into auth.case_table_format
      (project_id, fingerprint, header, mapping, method, unknown_columns, result, hit_count, created_at, updated_at)
    values (${身份甲.projectId}, 'fp-mcp-档案',
            ${JSON.stringify(["交易时间", "交易金额", "对方户名"])}::text::jsonb,
            ${JSON.stringify({ "0": "startedAt", "1": "amount", "2": "counterpartyName" })}::text::jsonb,
            '词典', 0,
            ${JSON.stringify({ 来源: {}, 待确认: [], 方法: "词典", 未知列: 0 })}::text::jsonb,
            0, 0, 0)
  `)

  const meta = { "openhive/user": 身份甲.userId, "openhive/directory": `${沙箱根}/${身份甲.userId}/${身份甲.projectId}` }
  const 建 = await client.callTool({
    name: "build_source_profile",
    arguments: { 材料: "m-mcp-档案", 名称: "MCP 档案" },
    _meta: meta,
  })
  expect(建.isError).toBeFalsy()
  const 建体 = JSON.parse((建.content as { text: string }[])[0]!.text) as {
    数据: { id: string; created: boolean }
  }
  expect(建体.数据.created).toBe(true)

  const 列表 = await client.callTool({ name: "list_source_profiles", arguments: {}, _meta: meta })
  const 列表体 = JSON.parse((列表.content as { text: string }[])[0]!.text) as {
    数据: { list: { id: string; name: string; type: string }[] }
  }
  expect(列表体.数据.list).toHaveLength(1)
  expect(列表体.数据.list[0]).toMatchObject({ id: 建体.数据.id, name: "MCP 档案", type: "资金" })

  const 撤 = await client.callTool({
    name: "revoke_source_profile",
    arguments: { 档案: 建体.数据.id },
    _meta: meta,
  })
  expect(撤.isError).toBeFalsy()
  const 再撤 = await client.callTool({
    name: "revoke_source_profile",
    arguments: { 档案: 建体.数据.id },
    _meta: meta,
  })
  expect(再撤.isError).toBe(true)
})

// Critical 1：写工具必须过属主门（HTTP build/revoke 是同一条口径）。普通成员即使参数指向
// 一个不存在的材料 / 档案，也先回 forbidden——授权检查在工具分发之前，不拿 not_found /
// bad_input 当「档案在不在」的探路侧信道。list 是读工具，成员仍允许。
test("数据源档案写工具：普通成员 ⇒ forbidden（build / revoke），list 仍允许", async () => {
  const 丙meta = {
    "openhive/user": 身份丙.userId,
    "openhive/directory": `${沙箱根}/${身份丙.userId}/${身份丙.projectId}`,
  }
  const 建 = await client.callTool({
    name: "build_source_profile",
    arguments: { 材料: "不存在的材料" },
    _meta: 丙meta,
  })
  expect(建.isError).toBe(true)
  const 建文本 = JSON.parse((建.content as { text: string }[])[0]!.text) as { error: string; message: string }
  expect(建文本.error).toBe("forbidden")
  expect(建文本.message).toBe("只有项目主能维护数据源档案")

  const 撤 = await client.callTool({
    name: "revoke_source_profile",
    arguments: { 档案: "任意档案" },
    _meta: 丙meta,
  })
  expect(撤.isError).toBe(true)
  const 撤文本 = JSON.parse((撤.content as { text: string }[])[0]!.text) as { error: string }
  // 不是 not_found：授权先于「档案存在性」，否则成员能借错误码探档案是否存在。
  expect(撤文本.error).toBe("forbidden")

  const 列表 = await client.callTool({ name: "list_source_profiles", arguments: {}, _meta: 丙meta })
  expect(列表.isError).toBeFalsy()
})

// 信封契约：`数据为空` 只认 null 与空数组，对象不算空。空项目若回 `{ list: [] }` 又带
// 非 null 空原因，会被服务端折成 tool_failed——所以空列表必须回 `数据: null`。
test("数据源档案：空项目列表回 空原因（数据为空用 null），不折成 tool_failed", async () => {
  const 空列 = await client.callTool({ name: "list_source_profiles", arguments: {}, _meta: 乙meta })
  expect(空列.isError).toBeFalsy()
  const 体 = JSON.parse((空列.content as { text: string }[])[0]!.text) as {
    数据: unknown
    空原因: string | null
  }
  expect(体.数据).toBeNull()
  // `对象未登记` 是 `query_timeline` 的专属值（实体不在事件参与者集合里）；空列表是
  // 「任何记录都没命中」，归 `无匹配行`（`09` §3.5 总表的两个归属各只有一处）。
  expect(体.空原因).toBe("无匹配行")
})
