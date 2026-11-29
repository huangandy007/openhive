import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sql } from "drizzle-orm"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { connect } from "@opencode-ai/auth/db"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { projectDirectory } from "@opencode-ai/auth/workspace"
import { createCaseMcpServer, 新预算计数, type 调用留痕 } from "../../src/server/openhive/case-mcp-server"
import { createMaterial, getMaterial } from "../../src/server/openhive/case-store"
import { Hash } from "@opencode-ai/core/util/hash"
import {
  enqueue_ingest,
  工具错误,
  type 工具上下文,
  type 工具结果,
} from "../../src/server/openhive/case-mcp-tools"
import { LINK_ESCAPE } from "../../src/server/openhive/file"

/**
 * 019 · T015：MCP 工具 `enqueue_ingest` 的红用例（测试先行）。
 *
 * 契约：`docs/superpowers/specs/019-case-staff-phase2/data-model.md` §4.1（闸门顺序 1–8、
 * 逐字错误文案、结果映射）与 `contracts/mcp-tools.md` §4 / §6（T1–T8、T13）。
 *
 * ## 层次
 *
 * - **工具层**（T1–T8）：直接 `enqueue_ingest(ctx, args)`，绕开服务入口。项目根按**属主**
 *   拼（契约 §3 ②），故 T1 刻意用**普通成员**调用、文件建在属主沙箱里：按调用者拼的实现
 *   会在这里报「文件不存在」。
 * - **服务级**（T9/T10）：in-memory transport 走真实握手，钉 `收参数` 白名单与「不在
 *   `写工具名`」（普通成员经服务也能办，不被属主门挡）。
 *
 * ## 为什么自己 `connect()`
 *
 * 同 `openhive-case-mcp-move.test.ts`：`startProductionDb()` 只负责起库；工具与 `校验成员`
 * 都发带参查询，PGlite 多连接共用 PG 会话而 `bun-sql` 语句缓存是连接级 ⇒ 必须用一个生产
 * 客户端跑完全部用例（否则 `42P05`）。
 *
 * ⚠️ 本文件在 T015 提交时**应当整文件红**：`enqueue_ingest` 尚未实现。
 */
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })

/** 沙箱根：真临时目录——本工具要真读盘（lstat / realInside / readFile）。 */
const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-enqueue-"))

const 属主 = "u-入队-属主"
const 成员 = "u-入队-成员"

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined
let 客户端: ReturnType<typeof connect> | undefined
const 库 = () => {
  if (!客户端) throw new Error("数据库夹具还没起来——beforeAll 没跑完")
  return 客户端
}

const 项目根 = (projectId: string, 归谁 = 属主) => projectDirectory(沙箱根, 归谁, projectId)

function 写文件(根: string, 相对: string, 内容: string): string {
  const 绝对 = join(根, ...相对.split("/"))
  mkdirSync(dirname(绝对), { recursive: true })
  writeFileSync(绝对, 内容)
  return 绝对
}

/** 工具层调用的上下文：库 + 身份 + 沙箱根（真入口必给 workspaceRoot）。 */
const 工具ctx = (身份: { userId: string; projectId: string }): 工具上下文 => ({
  db: 库(),
  身份,
  workspaceRoot: 沙箱根,
})

interface 入队数据 {
  结果: "已入队" | "已解析" | "排队中" | "不能解析"
  说明?: string
  材料id?: string
}
const 数据 = (结果: 工具结果) => 结果.数据 as 入队数据

async function 取错误(动作: () => Promise<unknown>): Promise<unknown> {
  try {
    await 动作()
  } catch (错误) {
    return 错误
  }
  return undefined
}
const 错误文案 = (错误: unknown): string => (错误 instanceof Error ? 错误.message : "")

const 作业数 = async (projectId: string): Promise<number> =>
  Number(
    rowsOf(await 库().execute(sql`select count(*)::int as n from auth.case_ingest_job where project_id = ${projectId}`))[0]
      ?.n ?? 0,
  )

const 材料数 = async (projectId: string): Promise<number> =>
  Number(
    rowsOf(await 库().execute(sql`select count(*)::int as n from auth.case_material where project_id = ${projectId}`))[0]
      ?.n ?? 0,
  )

interface 作业行 {
  id: string
  material_id: string
  status: string
  queued_by: string | null
  queued_at: number
}
const 作业们 = async (projectId: string): Promise<作业行[]> =>
  rowsOf(
    await 库().execute(sql`
      select id, material_id, status, queued_by, queued_at
        from auth.case_ingest_job
       where project_id = ${projectId}
       order by queued_at desc, id desc
    `),
  ).map((行) => ({
    id: String(行.id),
    material_id: String(行.material_id),
    status: String(行.status),
    queued_by: 行.queued_by == null ? null : String(行.queued_by),
    queued_at: Number(行.queued_at),
  }))

/** 让一份文件成为「已解析 / 排队中」的材料：指纹按内容算，与 `入队材料` 的幂等键一致。 */
async function 预置材料(input: {
  projectId: string
  id: string
  fileName: string
  path: string
  内容: string
  status: "已解析" | "排队中" | "解析中" | "有问题"
}): Promise<void> {
  await createMaterial(库(), {
    id: input.id,
    projectId: input.projectId,
    fileName: input.fileName,
    kind: "资金",
    fingerprint: Hash.sha256(Buffer.from(input.内容)),
    path: input.path,
  })
  await 库().execute(
    sql`update auth.case_material set parse_status = ${input.status} where project_id = ${input.projectId} and id = ${input.id}`,
  )
}

const 服务meta = (userId: string, projectId: string) => ({
  "openhive/user": userId,
  "openhive/directory": join(沙箱根, userId, projectId),
})

const 收集: 调用留痕[] = []
let 服务: ReturnType<typeof createCaseMcpServer>
let client: Client

beforeAll(async () => {
  pg = await startProductionDb()
  客户端 = connect({ ...process.env, PG_POOL_MAX: "1" })
  await migrate(客户端)

  // `project_member.user_id` 有指向 `auth.user(id)` 的外键，先有用户行才能加成员行。
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${属主}, '970071', '入队民警属主', 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)
  await 客户端.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${成员}, '970072', '入队民警成员', 'y', 'y', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
  `)

  const 项目们 = [
    "p-入队-新",
    "p-入队-已解析",
    "p-入队-强制",
    "p-入队-排队中",
    "p-入队-不能解析",
    "p-入队-越界",
    "p-入队-归档",
    "p-入队-不置顶",
    "p-入队-未知键",
    "p-入队-成员",
  ]
  for (const projectId of 项目们) {
    await 客户端.execute(sql`
      insert into auth.project_member (project_id, user_id, role, time_created)
      values (${projectId}, ${属主}, 'owner', 0)
    `)
  }
  // 普通成员：T1 工具层（按属主拼根 + by 是调用者）与 T10 服务级（不在写工具名）。
  for (const projectId of ["p-入队-新", "p-入队-成员"]) {
    await 客户端.execute(sql`
      insert into auth.project_member (project_id, user_id, role, time_created)
      values (${projectId}, ${成员}, 'member', 0)
    `)
  }
  // T7：归档项目。`archived = (archived_at IS NOT NULL)` 是迁移里的 CHECK。
  await 客户端.execute(sql`
    insert into auth.project_archive (project_id, archived, archived_at)
    values (${"p-入队-归档"}, true, 0)
  `)

  服务 = createCaseMcpServer({
    db: 库(),
    workspaceRoot: 沙箱根,
    留痕: (行) => 收集.push(行),
    预算: 新预算计数(),
  })
  const [客户端侧, 服务端侧] = InMemoryTransport.createLinkedPair()
  await 服务.connect(服务端侧)
  client = new Client({ name: "入队工具客户端", version: "0.0.0" })
  await client.connect(客户端侧)
})

afterAll(async () => {
  await client?.close()
  await 客户端?.$client.close()
  await pg?.stop()
  restorePoolMax()
  rmSync(沙箱根, { recursive: true, force: true })
})

// ───────────────────────────── 工具层：结果四态 + 闸门 ─────────────────────────────

test("T1 · 未入队表格材料以普通成员身份代办 ⇒ 已入队；项目根按属主拼，作业 queued_by 是调用者", async () => {
  const projectId = "p-入队-新"
  const 根 = 项目根(projectId)
  写文件(根, "材料/06-话单与资金/流水.xlsx", "户名,金额\n张三,1\n")

  const 结果 = await enqueue_ingest(工具ctx({ userId: 成员, projectId }), {
    材料: "材料/06-话单与资金/流水.xlsx",
  })

  expect(数据(结果).结果).toBe("已入队")
  expect(typeof 数据(结果).材料id).toBe("string")
  // 七字段信封（契约 §4.4）：成功也要逐项在场。
  for (const 键 of ["摘要", "数据", "口径", "缺口", "空原因", "出处", "下一步"] as const) {
    expect({ 键, 在场: 键 in 结果 }).toEqual({ 键, 在场: true })
  }
  expect(结果.缺口).toEqual([])
  expect(结果.空原因).toBeNull()

  const 作业 = await 作业们(projectId)
  expect(作业.length).toBe(1)
  expect(作业[0].status).toBe("排队中")
  // FR-028：`by` 是调用者，不是目录属主。
  expect(作业[0].queued_by).toBe(成员)
  const 材料 = await getMaterial(库(), projectId, 数据(结果).材料id!)
  expect(材料?.parseStatus).toBe("排队中")
})

test("T2 · 已解析材料不带强制 ⇒ 已解析，作业数不变", async () => {
  const projectId = "p-入队-已解析"
  const 根 = 项目根(projectId)
  const 内容 = "户名,金额\n李四,2\n"
  写文件(根, "材料/已解流水.xlsx", 内容)
  await 预置材料({
    projectId,
    id: "m-入队-已解析",
    fileName: "已解流水.xlsx",
    path: "材料/已解流水.xlsx",
    内容,
    status: "已解析",
  })
  const 前 = await 作业数(projectId)

  const 结果 = await enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/已解流水.xlsx" })

  expect(数据(结果).结果).toBe("已解析")
  expect(数据(结果).材料id).toBe("m-入队-已解析")
  expect(await 作业数(projectId)).toBe(前)
})

test("T3 · 已解析材料带 强制:true ⇒ 已入队，作业 +1、材料回到排队中", async () => {
  const projectId = "p-入队-强制"
  const 根 = 项目根(projectId)
  const 内容 = "户名,金额\n王五,3\n"
  写文件(根, "材料/强制流水.xlsx", 内容)
  await 预置材料({
    projectId,
    id: "m-入队-强制",
    fileName: "强制流水.xlsx",
    path: "材料/强制流水.xlsx",
    内容,
    status: "已解析",
  })
  const 前 = await 作业数(projectId)

  const 结果 = await enqueue_ingest(工具ctx({ userId: 属主, projectId }), {
    材料: "材料/强制流水.xlsx",
    强制: true,
  })

  expect(数据(结果).结果).toBe("已入队")
  expect(await 作业数(projectId)).toBe(前 + 1)
  const 材料 = await getMaterial(库(), projectId, "m-入队-强制")
  expect(材料?.parseStatus).toBe("排队中")
})

test("T4 · 排队中材料 ⇒ 排队中，不重复入队", async () => {
  const projectId = "p-入队-排队中"
  const 根 = 项目根(projectId)
  const 内容 = "户名,金额\n赵六,4\n"
  写文件(根, "材料/排队流水.xlsx", 内容)
  await 预置材料({
    projectId,
    id: "m-入队-排队中",
    fileName: "排队流水.xlsx",
    path: "材料/排队流水.xlsx",
    内容,
    status: "排队中",
  })
  const 前 = await 作业数(projectId)

  const 结果 = await enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/排队流水.xlsx" })

  expect(数据(结果).结果).toBe("排队中")
  expect(数据(结果).材料id).toBe("m-入队-排队中")
  expect(await 作业数(projectId)).toBe(前)
})

test("T5 · 材料/ 下 .pdf ⇒ 不能解析（正常结果），无材料、无作业", async () => {
  const projectId = "p-入队-不能解析"
  const 根 = 项目根(projectId)
  写文件(根, "材料/说明.pdf", "%PDF-1.4")

  const 结果 = await enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/说明.pdf" })

  expect(数据(结果).结果).toBe("不能解析")
  expect(数据(结果).说明).toContain("pdf")
  // 可读原因，不是系统错（FR-030）：没有抛错，也不该留下任何痕迹。
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T6a · 路径越出项目目录（../）⇒ bad_input", async () => {
  const projectId = "p-入队-越界"
  const 根 = 项目根(projectId)
  写文件(根, "材料/正常.xlsx", "户名,金额\n1,1\n")

  const 错误 = await 取错误(() =>
    enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "../外部.xlsx" }),
  )
  expect(错误).toBeInstanceOf(工具错误)
  expect(错误 instanceof 工具错误 ? 错误.code : undefined).toBe("bad_input")
  expect(错误文案(错误)).toBe("路径越出项目目录")
})

test("T6b · 顶层不是「材料/」⇒ bad_input，零改动", async () => {
  const projectId = "p-入队-越界"
  const 根 = 项目根(projectId)
  写文件(根, "资料/证据.xlsx", "项目内但不在材料目录")

  const 错误 = await 取错误(() =>
    enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "资料/证据.xlsx" }),
  )
  expect(错误 instanceof 工具错误 ? 错误.code : undefined).toBe("bad_input")
  expect(错误文案(错误)).toBe("只能对「材料/」下的文件发起解析")
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T6c · 文件不存在 / 不是普通文件 ⇒ bad_input", async () => {
  const projectId = "p-入队-越界"
  const 根 = 项目根(projectId)
  mkdirSync(join(根, "材料", "目录.txt"), { recursive: true })

  for (const 材料 of ["材料/不存在.txt", "材料/目录.txt"]) {
    const 错误 = await 取错误(() => enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料 }))
    expect({ 材料, code: 错误 instanceof 工具错误 ? 错误.code : undefined }).toEqual({
      材料,
      code: "bad_input",
    })
    expect({ 材料, message: 错误文案(错误) }).toEqual({ 材料, message: "文件不存在或不是普通文件" })
  }
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T6d · 普通文件的父目录是链接、指向项目外 ⇒ bad_input(LINK_ESCAPE)，零改动", async () => {
  const projectId = "p-入队-越界"
  const 根 = 项目根(projectId)
  // 项目外的落点：同一属主沙箱下的兄弟目录（junction 只需目录已存在）。
  const 项目外 = join(沙箱根, 属主, "入队项目外")
  mkdirSync(项目外, { recursive: true })
  writeFileSync(join(项目外, "密件.txt"), "不许出去")
  symlinkSync(项目外, join(根, "材料", "逃逸"), "junction")

  const 错误 = await 取错误(() =>
    enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/逃逸/密件.txt" }),
  )
  expect(错误 instanceof 工具错误 ? 错误.code : undefined).toBe("bad_input")
  expect(错误文案(错误)).toBe(LINK_ESCAPE)
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T6e · 指向项目内真身的符号链接本身不算普通文件（lstat，不跟链接）⇒ bad_input", async () => {
  const projectId = "p-入队-链接文件"
  const 根 = 项目根(projectId)
  const 真身 = 写文件(根, "材料/链接真身.txt", "内容")
  // 链接目标在项目内：若实现退回 `stat`（跟链接），会读到真身内容并成功入队 ⇒ 这条红。
  symlinkSync(真身, join(根, "材料", "链接.txt"), "file")

  const 错误 = await 取错误(() =>
    enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/链接.txt" }),
  )
  expect(错误 instanceof 工具错误 ? 错误.code : undefined).toBe("bad_input")
  expect(错误文案(错误)).toBe("文件不存在或不是普通文件")
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T7 · 已归档项目 ⇒ forbidden，盘与库零改动", async () => {
  const projectId = "p-入队-归档"
  const 根 = 项目根(projectId)
  写文件(根, "材料/冻结.xlsx", "户名,金额\n1,1\n")

  const 错误 = await 取错误(() =>
    enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/冻结.xlsx" }),
  )
  expect(错误 instanceof 工具错误 ? 错误.code : undefined).toBe("forbidden")
  expect(错误文案(错误)).toBe("项目已归档，不能改动")
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T8 · 代办不置顶：新作业 queued_at 不早于已有排队作业", async () => {
  const projectId = "p-入队-不置顶"
  const 根 = 项目根(projectId)
  写文件(根, "材料/后到.xlsx", "户名,金额\n后到,1\n")
  await createMaterial(库(), {
    id: "m-入队-先到",
    projectId,
    fileName: "先到.xlsx",
    kind: "资金",
    fingerprint: "fp-入队-先到",
    path: "材料/先到.xlsx",
  })
  // 先到作业的排队时刻刻意取一个过去值：若实现传了 `置顶`，新作业会被排成 999（更早）。
  await 库().execute(sql`
    insert into auth.case_ingest_job (id, project_id, material_id, status, attempts, queued_by, queued_at)
    values (${"j-入队-先到"}, ${projectId}, ${"m-入队-先到"}, '排队中', 0, null, 1000)
  `)

  const 结果 = await enqueue_ingest(工具ctx({ userId: 属主, projectId }), { 材料: "材料/后到.xlsx" })
  expect(数据(结果).结果).toBe("已入队")

  const 作业 = await 作业们(projectId)
  const 新作业 = 作业.find((行) => 行.material_id === 数据(结果).材料id)
  expect(新作业 !== undefined).toBe(true)
  expect(新作业!.queued_at >= 1000).toBe(true)
})

// ───────────────────────────── 服务级：收参数白名单 + 成员级口径 ─────────────────────────────

function 错误体(结果: { content?: unknown }): { error: string; message: string } {
  const 内容 = (结果 as { content: { type: string; text: string }[] }).content
  return JSON.parse(内容[0].text) as { error: string; message: string }
}

test("T9 · 参数含白名单外的键 ⇒ bad_input，消息列出可用参数", async () => {
  const projectId = "p-入队-未知键"
  const 结果 = await client.callTool({
    name: "enqueue_ingest",
    arguments: { 材料: "材料/键.xlsx", 改名: "新名字.xlsx" },
    _meta: 服务meta(属主, projectId),
  })

  expect(结果.isError).toBe(true)
  const 体 = 错误体(结果)
  expect(体.error).toBe("bad_input")
  expect(体.message).toContain("不认识的参数：改名")
  // 只报「不认识的参数」不够：模型要知道这份工具**接受**哪些键才能自纠。
  expect(体.message).toContain("可用参数：材料、强制")
  expect(await 材料数(projectId)).toBe(0)
  expect(await 作业数(projectId)).toBe(0)
})

test("T10 · 普通成员经服务入口也能代办（不在写工具名）：成功且 queued_by 是成员", async () => {
  const projectId = "p-入队-成员"
  const 根 = 项目根(projectId)
  写文件(根, "材料/成员.xlsx", "户名,金额\n成员,1\n")

  const 结果 = await client.callTool({
    name: "enqueue_ingest",
    arguments: { 材料: "材料/成员.xlsx" },
    _meta: 服务meta(成员, projectId),
  })

  expect(结果.isError).toBeFalsy()
  const 文本 = (结果 as { content: { type: string; text: string }[] }).content[0].text
  const 信封 = JSON.parse(文本) as 工具结果
  expect(数据(信封).结果).toBe("已入队")

  const 作业 = await 作业们(projectId)
  expect(作业.length).toBe(1)
  expect(作业[0].queued_by).toBe(成员)
})
