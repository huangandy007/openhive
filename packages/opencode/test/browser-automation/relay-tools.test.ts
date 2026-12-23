import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { BROWSER_SNAPSHOT_MAX_BYTES_ENV, READ_FILL_TOOLS, isWriteTool } from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { createBrowserMcpServer, type BrowserMcpDeps } from "@/server/openhive/browser-mcp-server"
import { parseSiteSkill } from "@/server/openhive/browser-site-skill"
import {
  BRIDGE_READ_TIMEOUT_MS,
  BROWSER_ERROR_MESSAGES,
  BrowserHub,
  type BridgeSession,
  type BridgeTransport,
} from "@/server/openhive/browser-relay"

/**
 * 028 T009 · 中继 MCP 工具面（读/填）与身份门（FR-006 / FR-007 / FR-008 / FR-018 / FR-021）。
 *
 * 走真 MCP 握手（SDK in-memory transport）+ 真 `BrowserHub` + 假桥传输：
 * - 身份门复用生产 `解析调用身份`：缺 `_meta`、目录越界、缺会话都结构化拒绝且不派发；
 * - 只读/可逆填写（含截图）直接成功、不弹确认（确认卡由内核权限层承担）；
 * - 快照上限由**中继受信侧**二次裁剪（假桥自报 `truncated:false`/`bytes:1` 也必须被裁）；
 * - 桥错误码（auth_required / page_mismatch / element_not_found / result_mismatch）原样结构化，
 *   不自动重试；无在线桥 / 未配对 / 超时 / 断线 / 会话不符均返回对应错误码不抛。
 */

setDefaultTimeout(30_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-relay-tools-"))
const USER_A = "user-a"
const USER_B = "user-b"
const PROJECT = "project-1"
const SESSION_A = "ses_a"
const SESSION_B = "ses_b"

afterAll(() => {
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseFrame(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, message = "条件未满足", timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await delay(5)
  }
}

class FakeTransport implements BridgeTransport {
  readonly sent: string[] = []
  closed: { code: number; reason: string } | null = null

  send(text: string) {
    this.sent.push(text)
  }

  close(code: number, reason = "") {
    this.closed = { code, reason }
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map(parseFrame)
  }

  calls(): Array<Record<string, unknown>> {
    return this.frames().filter((frame) => frame.type === "call")
  }
}

const bindingOf = (userId: string): VerifiedBrowserBridge => ({
  bridgeId: `bbr_${userId}`,
  userId,
  terminalName: "办公室电脑",
  createdAt: 1,
  lastSeenAt: 1,
})

async function attachBridge(hub: BrowserHub, userId: string) {
  const transport = new FakeTransport()
  const session = hub.attach(transport, {
    verifyToken: async (token) => (token === `token-${userId}` ? bindingOf(userId) : null),
  })
  session.receive(
    JSON.stringify({ type: "auth", token: `token-${userId}`, terminalName: "办公室电脑", version: "0.1.0" }),
  )
  await waitFor(() => transport.frames().some((frame) => frame.type === "auth_ok"), "auth_ok 未返回")
  return { transport, session }
}

interface Harness {
  readonly hub: BrowserHub
  readonly client: Client
  readonly server: ReturnType<typeof createBrowserMcpServer>
  readonly transport: FakeTransport | undefined
  readonly session: BridgeSession | undefined
}

const started: Harness[] = []

afterEach(async () => {
  for (const item of started.splice(0)) {
    item.hub.closeAll()
    await item.client.close()
    await item.server.close()
  }
})

async function startHarness(
  options: { readonly deps?: Partial<BrowserMcpDeps>; readonly online?: string | false; readonly env?: Record<string, string | undefined> } = {},
): Promise<Harness> {
  const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
  const online = options.online === undefined ? USER_A : options.online
  const bridge = online === false ? undefined : await attachBridge(hub, online)
  const server = createBrowserMcpServer({
    hub,
    workspaceRoot: WORKSPACE_ROOT,
    env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(WORKSPACE_ROOT, "no-skills"), ...options.env },
    ...options.deps,
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "relay-tools-test", version: "0.0.0" })
  await client.connect(clientSide)
  const harness: Harness = { hub, client, server, transport: bridge?.transport, session: bridge?.session }
  started.push(harness)
  return harness
}

function metaFor(user = USER_A, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "openhive/user": user,
    "openhive/directory": join(WORKSPACE_ROOT, user, PROJECT),
    "openhive/session": SESSION_A,
    ...overrides,
  }
}

interface ToolCallReply {
  readonly raw: Awaited<ReturnType<Client["callTool"]>>
  readonly isError: boolean
  readonly text: string
  readonly body: Record<string, unknown>
  readonly content: ReadonlyArray<Record<string, unknown>>
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<ToolCallReply> {
  const raw = await client.callTool({
    name,
    arguments: args,
    ...(meta === undefined ? {} : { _meta: meta }),
  })
  const content = (raw.content ?? []) as Array<Record<string, unknown>>
  const textItem = content.find((item) => item.type === "text")
  const text = typeof textItem?.text === "string" ? textItem.text : ""
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return {
    raw,
    isError: raw.isError === true,
    text,
    body: isRecord(parsed) ? parsed : {},
    content,
  }
}

function stripOk(body: Record<string, unknown>): Record<string, unknown> {
  const { ok: _ok, ...rest } = body
  return rest
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function recordsOf(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function rowsOf(value: unknown): string[][] {
  if (!Array.isArray(value)) return []
  return value.map((row) => (Array.isArray(row) ? row.map((cell) => (typeof cell === "string" ? cell : "")) : []))
}

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : -1
}

function fixtureSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshotId: "snap_fixture_1",
    url: "https://pilot.example/records",
    title: "记录查询",
    forms: [
      {
        ref: "form_search",
        name: "查询表单",
        fields: [
          { ref: "field_name", label: "姓名", type: "text", value: "张三", readonly: false, required: false },
          { ref: "field_pwd", label: "口令", type: "password", value: "should-not-leak", readonly: false, required: false },
        ],
      },
    ],
    tables: [
      {
        ref: "table_records",
        caption: "记录列表",
        headers: ["编号", "名称"],
        rows: [
          ["1", "甲"],
          ["2", "乙"],
        ],
        rowCount: 2,
        truncated: false,
      },
    ],
    buttons: [{ ref: "btn_query", label: "查询", kind: "navigate" }],
    notices: ["查询成功"],
    truncated: false,
    focusHint: null,
    bytes: 999,
    ...overrides,
  }
}

function oversizedSnapshot(rowCount = 200): Record<string, unknown> {
  return fixtureSnapshot({
    forms: [
      {
        ref: "form_search",
        name: "查询表单",
        fields: [
          { ref: "f_name", label: "姓名", type: "text", value: "张三", readonly: false, required: false },
          { ref: "f_pwd", label: "口令", type: "password", value: "secret", readonly: false, required: false },
        ],
      },
    ],
    tables: [
      {
        ref: "table_records",
        caption: "记录列表",
        headers: ["编号", "名称", "备注"],
        rows: Array.from({ length: rowCount }, (_, index) => [
          String(index + 1),
          `记录${index + 1}`,
          `备注内容比较长的一段文本-${index + 1}`,
        ]),
        rowCount,
        truncated: false,
      },
    ],
    notices: [`共 ${rowCount} 条记录`],
    truncated: false,
    focusHint: null,
  })
}

async function callAndRespond(
  harness: Harness,
  name: string,
  args: Record<string, unknown>,
  data: unknown,
  meta: Record<string, unknown> = metaFor(),
) {
  if (harness.transport === undefined || harness.session === undefined) throw new Error("harness 缺少在线桥")
  const before = harness.transport.calls().length
  const pending = callTool(harness.client, name, args, meta)
  await waitFor(() => harness.transport!.calls().length === before + 1, `${name} 未到达桥`)
  const call = harness.transport.calls()[before]
  const requestId = typeof call.requestId === "string" ? call.requestId : ""
  harness.session.receive(JSON.stringify({ type: "result", requestId, ok: true, data }))
  const reply = await pending
  return { call, reply }
}

describe("028 T009 · 中继读/填工具与身份门", () => {
  test("FR-007/FR-009 tools/list 读/填 8 个短名工具保持且都不属于写工具（写工具由 T011 追加）", async () => {
    const h = await startHarness({ online: false })
    const instructions = h.client.getInstructions() ?? ""
    expect(instructions).toContain("不要先用 webfetch")
    expect(instructions).toContain("旧限制")
    expect(instructions).toContain("通用只读模式")
    const allTools = (await h.client.listTools()).tools.map((tool) => tool.name).sort()
    const readFillTools = allTools.filter((name) => !isWriteTool(name))
    // T011 追加 4 个写工具、T013 追加 list_systems/get_site_skill：读/填清单与 T001 常量一致且都不属于写工具。
    expect(readFillTools).toEqual([
      "click_navigation",
      "fill_field",
      "get_site_skill",
      "list_systems",
      "open_page",
      "read_page",
      "read_table",
      "screenshot",
    ])
    expect(allTools.filter((name) => isWriteTool(name))).toEqual([
      "click_write_button",
      "delete_record",
      "save_record",
      "submit_form",
    ])
    for (const name of readFillTools) {
      expect((READ_FILL_TOOLS as readonly string[]).includes(name)).toBe(true)
      expect(isWriteTool(name)).toBe(false)
      expect(isWriteTool(`openhive-browser_${name}`)).toBe(false)
    }
  })

  test("FR-021 身份门：缺 _meta / 目录越界 / 缺会话均结构化拒绝且不派发桥；跨用户不落到别人的连接", async () => {
    const rejects: Array<Record<string, unknown>> = []
    const h = await startHarness({ deps: { timeoutMs: 80, log: (record) => rejects.push(record as unknown as Record<string, unknown>) } })

    const noMeta = await callTool(h.client, "read_page", {})
    expect(noMeta.isError).toBe(true)
    expect(noMeta.body).toMatchObject({ ok: false, code: "identity_required" })
    expect(typeof noMeta.body.message).toBe("string")

    const escape = await callTool(
      h.client,
      "read_page",
      {},
      metaFor(USER_A, { "openhive/directory": join(WORKSPACE_ROOT, USER_B, PROJECT) }),
    )
    expect(escape.isError).toBe(true)
    expect(escape.body).toMatchObject({ ok: false, code: "identity_required" })

    const missingDirectory = await callTool(h.client, "read_page", {}, {
      "openhive/user": USER_A,
      "openhive/session": SESSION_A,
    })
    expect(missingDirectory.isError).toBe(true)
    expect(missingDirectory.body).toMatchObject({ ok: false, code: "identity_required" })

    const noSession = await callTool(h.client, "read_page", {}, {
      "openhive/user": USER_A,
      "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    })
    expect(noSession.isError).toBe(true)
    expect(noSession.body).toMatchObject({ ok: false, code: "session_mismatch" })

    // fix wave2 FR-021 / US6 AS6：拒绝并记录（安全结构化日志：不含原始目录/不可信 user id/token）。
    expect(rejects).toEqual([
      { event: "browser.gate.rejected", reason: "identity_required", userId: null, sessionId: null, tool: "read_page" },
      { event: "browser.gate.rejected", reason: "identity_required", userId: null, sessionId: null, tool: "read_page" },
      { event: "browser.gate.rejected", reason: "identity_required", userId: null, sessionId: null, tool: "read_page" },
      { event: "browser.gate.rejected", reason: "session_mismatch", userId: USER_A, sessionId: null, tool: "read_page" },
    ])
    const loggedText = JSON.stringify(rejects)
    expect(loggedText.includes(USER_B)).toBe(false)
    expect(loggedText.includes(WORKSPACE_ROOT)).toBe(false)

    const unknownTool = await callTool(h.client, "click_anything", {}, metaFor())
    expect(unknownTool.isError).toBe(true)
    expect(unknownTool.body).toMatchObject({ ok: false, code: "unknown_tool" })

    // B 的身份合法，但 B 没有在线桥：绝不能落到 A 的连接上。
    const crossUser = await callTool(h.client, "read_page", {}, metaFor(USER_B))
    expect(crossUser.isError).toBe(true)
    expect(crossUser.body).toMatchObject({ ok: false, code: "bridge_offline" })
    expect(h.transport!.calls()).toHaveLength(0)
  })

  test("FR-006/FR-007 read_page：只读直接执行，身份通过后派发本人桥并返回结构化 PageSnapshot", async () => {
    const h = await startHarness()
    const snapshot = fixtureSnapshot()
    const pending = callTool(h.client, "read_page", { focus: "记录列表" }, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    const call = h.transport!.calls()[0]
    expect(call).toMatchObject({
      type: "call",
      tool: "read_page",
      args: { focus: "记录列表" },
      timeoutMs: BRIDGE_READ_TIMEOUT_MS,
    })
    expect(String(call.requestId).startsWith("req_")).toBe(true)
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(JSON.stringify({ type: "result", requestId, ok: true, data: snapshot }))

    const reply = await pending
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(reply.body.snapshotId).toBe("snap_fixture_1")
    expect(reply.body.url).toBe("https://pilot.example/records")
    expect(reply.body.title).toBe("记录查询")

    const forms = recordsOf(reply.body.forms)
    const fields = recordsOf(forms[0]?.fields)
    expect(fields.map((field) => field.ref)).toEqual(["field_name", "field_pwd"])
    expect(fields[0]?.value).toBe("张三")
    expect(fields[1]?.value).toBe("")
    expect(reply.body.tables).toEqual(snapshot.tables)
    expect(reply.body.buttons).toEqual(snapshot.buttons)
    expect(reply.body.notices).toEqual(["查询成功"])
    expect(reply.body.truncated).toBe(false)
    expect(reply.body.focusHint).toBe(null)
    const snapshotBytes = Buffer.byteLength(JSON.stringify(stripOk(reply.body)), "utf8")
    expect(reply.body.bytes).toBe(snapshotBytes)
    expect(snapshotBytes).toBeLessThanOrEqual(32768)
  })

  test("FR-007 可逆填写/导航/读表/打开页/截图直接成功，无需确认", async () => {
    const h = await startHarness()

    const fill = await callAndRespond(h, "fill_field", { ref: "field_name", value: "" }, { ok: true, ref: "field_name" })
    expect(fill.call.args).toEqual({ ref: "field_name", value: "" })
    expect(fill.reply.isError).toBe(false)
    expect(fill.reply.body).toEqual({ ok: true, ref: "field_name" })

    const table = await callAndRespond(
      h,
      "read_table",
      { ref: "table_records", offset: 0, limit: 20 },
      { headers: ["编号", "名称"], rows: [["1", "甲"]], rowCount: 200, truncated: true },
    )
    expect(table.reply.isError).toBe(false)
    expect(table.reply.body).toEqual({
      ok: true,
      headers: ["编号", "名称"],
      rows: [["1", "甲"]],
      rowCount: 200,
      truncated: true,
    })

    const click = await callAndRespond(h, "click_navigation", { ref: "btn_query" }, { ok: true, snapshot: fixtureSnapshot() })
    expect(click.reply.isError).toBe(false)
    expect(click.reply.body.ok).toBe(true)
    expect(recordOf(click.reply.body.snapshot).snapshotId).toBe("snap_fixture_1")

    const opened = await callAndRespond(
      h,
      "open_page",
      { system: "pilot-system", url: "https://pilot.example/records" },
      { url: "https://pilot.example/records", title: "记录查询", snapshot: fixtureSnapshot() },
    )
    expect(opened.call.args).toEqual({ system: "pilot-system", url: "https://pilot.example/records" })
    expect(opened.reply.isError).toBe(false)
    expect(opened.reply.body.ok).toBe(true)
    expect(opened.reply.body.url).toBe("https://pilot.example/records")
    expect(recordOf(opened.reply.body.snapshot).url).toBe("https://pilot.example/records")

    const image = Buffer.from("fake-png-bytes").toString("base64")
    const shot = await callAndRespond(
      h,
      "screenshot",
      { reason: "需人判断验证码" },
      { mimeType: "image/png", data: image },
    )
    expect(shot.reply.isError).toBe(false)
    expect(shot.reply.content.find((item) => item.type === "image")).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: image,
    })
    expect(shot.reply.body).toMatchObject({ ok: true, mimeType: "image/png" })
  })

  test("FR-008 中继受信侧二次裁剪：桥自报未截断也按上限裁剪并置 truncated/focusHint", async () => {
    const limit = 1500
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { call, reply } = await callAndRespond(h, "read_page", {}, oversizedSnapshot(200))

    expect(h.transport!.calls()).toHaveLength(1)
    expect(call.tool).toBe("read_page")
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(reply.body.truncated).toBe(true)
    expect(typeof reply.body.focusHint).toBe("string")
    expect(String(reply.body.focusHint).length).toBeGreaterThan(0)
    expect(numberOf(reply.body.bytes)).toBeLessThanOrEqual(limit)
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)

    const snapshot = stripOk(reply.body)
    const serialized = Buffer.byteLength(JSON.stringify(snapshot), "utf8")
    expect(serialized).toBeLessThanOrEqual(limit)
    expect(reply.body.bytes).toBe(serialized)

    const forms = recordsOf(reply.body.forms)
    const fields = recordsOf(forms[0]?.fields)
    expect(fields.map((field) => field.ref)).toEqual(["f_name", "f_pwd"])
    expect(fields[1]?.value).toBe("")
    expect(reply.body.notices).toEqual(["共 200 条记录"])

    const table = recordsOf(reply.body.tables)[0] ?? {}
    const rows = rowsOf(table.rows)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(200)
    expect(rows[0]?.slice(0, 2)).toEqual(["1", "记录1"])
    expect(table.truncated).toBe(true)
  })

  test("FR-008 open_page 嵌套快照同样受中继上限约束", async () => {
    const limit = 1500
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { reply } = await callAndRespond(
      h,
      "open_page",
      { system: "pilot-system" },
      { url: "https://pilot.example/records", title: "记录查询", snapshot: oversizedSnapshot(200) },
    )
    expect(reply.isError).toBe(false)
    const snapshot = recordOf(reply.body.snapshot)
    expect(snapshot.truncated).toBe(true)
    expect(typeof snapshot.focusHint).toBe("string")
    expect(String(snapshot.focusHint).length).toBeGreaterThan(0)
    expect(numberOf(snapshot.bytes)).toBeLessThanOrEqual(limit)
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(limit)
  })

  test("FR-008 桥自带超长 focusHint 被截断：整段回复 ≤ 上限且提示有界", async () => {
    const limit = 1000
    const hugeHint = "聚焦".repeat(2000)
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { reply } = await callAndRespond(h, "read_page", {}, fixtureSnapshot({ focusHint: hugeHint }))
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(reply.body.truncated).toBe(true)
    expect(typeof reply.body.focusHint).toBe("string")
    expect(Buffer.byteLength(String(reply.body.focusHint), "utf8")).toBeLessThanOrEqual(200)
    expect(String(reply.body.focusHint).length).toBeLessThan(hugeHint.length)
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)
    const snapshot = stripOk(reply.body)
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(limit)
  })

  test("FR-008 超长表单名派生 focusHint：默认提示按短上限截断，整段回复 ≤ 上限", async () => {
    const limit = 800
    const hugeName = "超长表单名称".repeat(600)
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const snapshot = fixtureSnapshot({
      snapshotId: "snap_huge_form_name",
      forms: [
        {
          ref: "form_huge",
          name: hugeName,
          fields: [
            { ref: "f_name", label: "姓名", type: "text", value: "张三", readonly: false, required: false },
          ],
        },
      ],
      tables: [],
      focusHint: null,
    })
    const { reply } = await callAndRespond(h, "read_page", {}, snapshot)
    expect(reply.isError).toBe(false)
    expect(reply.body.truncated).toBe(true)
    expect(typeof reply.body.focusHint).toBe("string")
    expect(Buffer.byteLength(String(reply.body.focusHint), "utf8")).toBeLessThanOrEqual(200)
    expect(String(reply.body.focusHint).includes(hugeName)).toBe(false)
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)
    const trimmed = stripOk(reply.body)
    expect(Buffer.byteLength(JSON.stringify(trimmed), "utf8")).toBeLessThanOrEqual(limit)
  })

  test("FR-008 open_page 外层 data.url/title 超长：截断并按完整包装计入总上限", async () => {
    const limit = 1200
    const hugeUrl = `https://pilot.example/${"a".repeat(4000)}`
    const hugeTitle = `超长标题${"很".repeat(4000)}`
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { reply } = await callAndRespond(
      h,
      "open_page",
      { system: "pilot-system" },
      { url: hugeUrl, title: hugeTitle, snapshot: fixtureSnapshot() },
    )
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(typeof reply.body.url).toBe("string")
    expect(typeof reply.body.title).toBe("string")
    expect(Buffer.byteLength(String(reply.body.url), "utf8")).toBeLessThanOrEqual(256)
    expect(Buffer.byteLength(String(reply.body.title), "utf8")).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)
    const snapshot = recordOf(reply.body.snapshot)
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(limit)
  })

  test("FR-008 click_navigation 嵌套快照：整段回复（含包装） ≤ 上限", async () => {
    const limit = 1500
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { reply } = await callAndRespond(
      h,
      "click_navigation",
      { ref: "btn_query" },
      { ok: true, snapshot: oversizedSnapshot(200) },
    )
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)
    const snapshot = recordOf(reply.body.snapshot)
    expect(snapshot.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(limit)
  })

  test("FR-008 密码字段值对大小写/未知类型均强制清空", async () => {
    const h = await startHarness()
    const snapshot = fixtureSnapshot({
      snapshotId: "snap_password_types",
      forms: [
        {
          ref: "form_pwd",
          fields: [
            { ref: "field_upper", label: "大写口令", type: "PASSWORD", value: "upper-secret", readonly: false, required: false },
            { ref: "field_unknown", label: "未知字段", type: "mystery", value: "unknown-secret", readonly: false, required: false },
          ],
        },
      ],
    })
    const { reply } = await callAndRespond(h, "read_page", {}, snapshot)
    expect(reply.isError).toBe(false)
    const fields = recordsOf(recordsOf(reply.body.forms)[0]?.fields)
    expect(fields.map((field) => field.value)).toEqual(["", ""])
    expect(fields.map((field) => field.type)).toEqual(["password", "unknown"])
  })

  test("FR-014/FR-018 桥错误码原样结构化返回且不自动重试（认证停下 / 结构不符停下）", async () => {
    const h = await startHarness()
    const cases: Array<{ code: string; message: string; check: (text: string) => void }> = [
      {
        code: "auth_required",
        message: "请先登录",
        check: (text) => expect(text).toBe("请先在浏览器中完成登录/认证，完成后告诉我继续"),
      },
      { code: "page_mismatch", message: "页面变了", check: (text) => expect(text).toContain("停下") },
      { code: "element_not_found", message: "找不到元素", check: (text) => expect(text).toContain("停下") },
      { code: "result_mismatch", message: "回读不一致", check: (text) => expect(text).toContain("停下") },
    ]
    for (const item of cases) {
      const before = h.transport!.calls().length
      const pending = callTool(h.client, "read_page", {}, metaFor())
      await waitFor(() => h.transport!.calls().length === before + 1, `${item.code} 未到达桥`)
      const call = h.transport!.calls()[before]
      const requestId = typeof call.requestId === "string" ? call.requestId : ""
      h.session!.receive(
        JSON.stringify({ type: "result", requestId, ok: false, error: { code: item.code, message: item.message } }),
      )
      const reply = await pending
      expect(reply.isError).toBe(true)
      expect(reply.body.ok).toBe(false)
      expect(reply.body.code).toBe(item.code)
      const message = typeof reply.body.message === "string" ? reply.body.message : ""
      item.check(message)
      expect(h.transport!.calls().length).toBe(before + 1)
    }
  })

  test("FR-021 无在线桥 → bridge_offline；未配对 → not_paired；均结构化不抛", async () => {
    const offline = await startHarness({ online: false })
    const withoutBridge = await callTool(offline.client, "read_page", {}, metaFor())
    expect(withoutBridge.isError).toBe(true)
    expect(withoutBridge.body).toMatchObject({ ok: false, code: "bridge_offline" })

    const unpaired = await startHarness({ deps: { isPaired: async () => false } })
    const notPaired = await callTool(unpaired.client, "read_page", {}, metaFor())
    expect(notPaired.isError).toBe(true)
    expect(notPaired.body).toMatchObject({ ok: false, code: "not_paired" })
    expect(unpaired.transport!.calls()).toHaveLength(0)
  })

  test("FR-021 超时返回 timeout，迟到结果按 requestId 丢弃且不自动重试", async () => {
    const h = await startHarness({ deps: { timeoutMs: 60 } })
    const pending = callTool(h.client, "read_page", {}, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    const call = h.transport!.calls()[0]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""

    const reply = await pending
    expect(reply.isError).toBe(true)
    expect(reply.body).toMatchObject({ ok: false, code: "timeout" })

    h.session!.receive(JSON.stringify({ type: "result", requestId, ok: true, data: fixtureSnapshot() }))
    await delay(20)
    expect(h.transport!.calls()).toHaveLength(1)
  })

  test("FR-021 桥执行中断开 → 未完成调用以 bridge_offline 失败", async () => {
    const h = await startHarness({ deps: { timeoutMs: 5000 } })
    const pending = callTool(h.client, "read_page", {}, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    h.session!.disconnect()
    const reply = await pending
    expect(reply.isError).toBe(true)
    expect(reply.body).toMatchObject({ ok: false, code: "bridge_offline" })
  })

  test("FR-021 会话绑定：任务进行中不同 session 的调用被拒 session_mismatch 且不派发桥", async () => {
    const h = await startHarness({ deps: { timeoutMs: 5000 } })
    const first = callTool(h.client, "read_page", { focus: "第一条" }, metaFor(USER_A, { "openhive/session": SESSION_A }))
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    const call = h.transport!.calls()[0]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""

    const second = await callTool(h.client, "read_page", {}, metaFor(USER_A, { "openhive/session": SESSION_B }))
    expect(second.isError).toBe(true)
    expect(second.body).toMatchObject({ ok: false, code: "session_mismatch" })
    expect(h.transport!.calls()).toHaveLength(1)

    h.session!.receive(JSON.stringify({ type: "result", requestId, ok: true, data: fixtureSnapshot() }))
    const firstReply = await first
    expect(firstReply.isError).toBe(false)
    expect(firstReply.body.ok).toBe(true)
  })

  test("FR-005 发起任务后首次浏览器操作调用检查在线/配对/登录态：未连接提示接入、未配对提示重配、登录页提示本人登录；本地技能读取不要求在线", async () => {
    const offline = await startHarness({ online: false })
    const offlineReply = await callTool(offline.client, "read_page", {}, metaFor())
    expect(offlineReply.isError).toBe(true)
    expect(offlineReply.body).toMatchObject({
      ok: false,
      code: "bridge_offline",
      message: BROWSER_ERROR_MESSAGES.bridge_offline,
    })
    expect(String(offlineReply.body.message)).toContain("接入")
    expect(offline.transport === undefined).toBe(true)
    // fix wave2 FR-005 口径：本地只读站点技能工具不派发桥、不要求助手在线。
    const offlineList = await callTool(offline.client, "list_systems", {}, metaFor())
    expect(offlineList.isError).toBe(false)
    expect(offlineList.body.ok).toBe(true)

    const unpaired = await startHarness({ deps: { isPaired: async () => false } })
    const unpairedReply = await callTool(unpaired.client, "read_page", {}, metaFor())
    expect(unpairedReply.isError).toBe(true)
    expect(unpairedReply.body).toMatchObject({
      ok: false,
      code: "not_paired",
      message: BROWSER_ERROR_MESSAGES.not_paired,
    })
    expect(String(unpairedReply.body.message)).toContain("重新配对")
    expect(unpaired.transport!.calls()).toHaveLength(0)

    const h = await startHarness({ deps: { timeoutMs: 5000 } })
    const pending = callTool(h.client, "fill_field", { ref: "field_name", value: "张三" }, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    const call = h.transport!.calls()[0]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(
      JSON.stringify({
        type: "result",
        requestId,
        ok: false,
        error: { code: "auth_required", message: BROWSER_ERROR_MESSAGES.auth_required },
      }),
    )
    const authReply = await pending
    expect(authReply.isError).toBe(true)
    expect(authReply.body).toMatchObject({
      ok: false,
      code: "auth_required",
      message: BROWSER_ERROR_MESSAGES.auth_required,
    })
    expect(String(authReply.body.message)).toContain("登录")
    expect(h.transport!.calls()).toHaveLength(1)
  })

  test("FR-028 可观测面：在线连接数可查、每次转发恰一帧、单次快照返回精确 bytes 且 ≤ 上限", async () => {
    const h = await startHarness()
    expect(h.hub.onlineUserIds().length).toBe(1)
    expect(h.hub.onlineUserIds()).toEqual([USER_A])

    const before = h.transport!.calls().length
    const pending = callTool(h.client, "read_page", {}, metaFor())
    await waitFor(() => h.transport!.calls().length === before + 1, "桥未收到 call")
    expect(h.transport!.calls().length - before).toBe(1)
    const call = h.transport!.calls()[before]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(JSON.stringify({ type: "result", requestId, ok: true, data: fixtureSnapshot() }))
    const reply = await pending
    expect(reply.isError).toBe(false)
    const snapshotBytes = Buffer.byteLength(JSON.stringify(stripOk(reply.body)), "utf8")
    expect(reply.body.bytes).toBe(snapshotBytes)
    expect(snapshotBytes).toBeLessThanOrEqual(32768)
    expect(h.transport!.calls()).toHaveLength(1)

    h.session!.disconnect()
    expect(h.hub.onlineUserIds()).toEqual([])
  })

  test("FR-007 参数形状校验：缺必填/未知字段/非法数值 → bad_input，不派发桥", async () => {
    const h = await startHarness({ deps: { timeoutMs: 80 } })
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["open_page", {}],
      ["open_page", { url: "ftp://pilot.example/records" }],
      ["open_page", { url: "" }],
      ["open_page", { system: "" }],
      ["open_page", { system: "pilot-system", extra: 1 }],
      ["read_table", { ref: "table_1", limit: 0 }],
      ["read_table", { ref: "table_1", offset: -1 }],
      ["fill_field", { ref: "field_1" }],
      ["screenshot", { reason: "" }],
    ]
    for (const [name, args] of invalid) {
      const reply = await callTool(h.client, name, args, metaFor())
      expect(reply.isError).toBe(true)
      expect(reply.body).toMatchObject({ ok: false, code: "bad_input" })
    }
    expect(h.transport!.calls()).toHaveLength(0)
  })

  test("通用网页只读：open_page 只传 url 时派发桥且不下发 _site_skill，read_page 无需 system", async () => {
    const h = await startHarness()
    const url = "https://www.mckinsey.com/capabilities/people-and-organization/our-insights/"
    const pending = callTool(h.client, "open_page", { url }, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "通用 open_page 未到达桥")
    const call = h.transport!.calls()[0]
    expect(call).toMatchObject({ tool: "open_page", args: { url } })
    expect(Object.keys(recordOf(call.args)).sort()).toEqual(["url"])
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(
      JSON.stringify({
        type: "result",
        requestId,
        ok: true,
        data: {
          url,
          title: "People & Organization Insights",
          snapshot: fixtureSnapshot({ url, title: "People & Organization Insights" }),
        },
      }),
    )
    const reply = await pending
    expect(reply.isError).toBe(false)
    expect(reply.body).toMatchObject({ ok: true, url, title: "People & Organization Insights" })
  })

  test("FR-023 中继侧 open_page 拒绝非 http/https URL（file/data/blob/about/javascript）→ bad_input，不派发桥", async () => {
    const h = await startHarness({ deps: { timeoutMs: 80 } })
    for (const url of [
      "file:///C:/Windows/win.ini",
      "data:text/html,<h1>x</h1>",
      "blob:https://pilot.example/abc",
      "about:blank",
      "javascript:alert(1)",
    ]) {
      const reply = await callTool(h.client, "open_page", { system: "pilot-system", url }, metaFor())
      expect(reply.isError).toBe(true)
      expect(reply.body).toMatchObject({ ok: false, code: "bad_input" })
    }
    expect(h.transport!.calls()).toHaveLength(0)
  })

  test("FR-014/FR-015 中继下发站点技能：open_page 派发参数附带真实 pilot-system 技能；缺失时告警并继续", async () => {
    const skillsRoot = resolve(import.meta.dir, "../../../../skills")
    const content = readFileSync(join(skillsRoot, "browser-automation", "sites", "pilot-system.md"), "utf8")
    const parsed = parseSiteSkill(content, "pilot-system")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const expectedSkill = {
      entry_urls: [...parsed.skill.entry_urls],
      page_fingerprint: [...parsed.skill.page_fingerprint],
      auth_signals: [...parsed.skill.auth_signals],
      forbidden: [...parsed.skill.forbidden],
      writes: [...parsed.skill.writes],
    }

    const h = await startHarness({ env: { OPENHIVE_SYSTEM_SKILLS_ROOT: skillsRoot } })
    const pending = callTool(h.client, "open_page", { system: "pilot-system" }, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "open_page 未到达桥")
    const call = h.transport!.calls()[0]!
    expect(call.args).toMatchObject({ system: "pilot-system", _site_skill: expectedSkill })
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(
      JSON.stringify({
        type: "result",
        requestId,
        ok: true,
        data: { url: "https://pilot.example/records", title: "记录查询", snapshot: fixtureSnapshot() },
      }),
    )
    const reply = await pending
    expect(reply.isError).toBe(false)

    const originalWarn = console.warn
    const warns: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      const missing = await startHarness({
        env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(WORKSPACE_ROOT, "no-such-skills") },
      })
      const missingPending = callTool(missing.client, "open_page", { system: "pilot-system" }, metaFor())
      await waitFor(() => missing.transport!.calls().length === 1, "缺失技能时 open_page 未派发")
      const missingCall = missing.transport!.calls()[0]!
      expect(Object.prototype.hasOwnProperty.call(missingCall.args ?? {}, "_site_skill")).toBe(false)
      expect(warns.length).toBeGreaterThan(0)
      const missingId = typeof missingCall.requestId === "string" ? missingCall.requestId : ""
      missing.session!.receive(
        JSON.stringify({
          type: "result",
          requestId: missingId,
          ok: true,
          data: { url: "https://pilot.example/records", title: "记录查询", snapshot: fixtureSnapshot() },
        }),
      )
      const missingReply = await missingPending
      expect(missingReply.isError).toBe(false)
    } finally {
      console.warn = originalWarn
    }
  })
})

describe("028 fix wave1 · 截图上限独立（FR-002/FR-008）", () => {
  test("FR-002 中继截图只受 OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES 约束，不受 32KiB 快照上限约束", async () => {
    const big = "A".repeat(1000)
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "64" } })
    const ok = await callAndRespond(h, "screenshot", { reason: "核对" }, { mimeType: "image/png", data: big })
    expect(ok.reply.isError).toBe(false)
    expect(ok.reply.body).toMatchObject({ ok: true, mimeType: "image/png" })

    const limited = await startHarness({
      env: {
        [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "64",
        OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: "100",
      },
    })
    const tooBig = await callAndRespond(limited, "screenshot", { reason: "核对" }, { mimeType: "image/png", data: big })
    expect(tooBig.reply.isError).toBe(true)
    expect(tooBig.reply.body.code).toBe("snapshot_limited")
  })
})

describe("028 fix wave1 · FR-015 中继透传失败快照/截图", () => {
  async function failWith(
    h: Harness,
    tool: string,
    error: Record<string, unknown>,
    meta: Record<string, unknown> = metaFor(),
  ) {
    const before = h.transport!.calls().length
    const pending = callTool(h.client, tool, {}, meta)
    await waitFor(() => h.transport!.calls().length === before + 1, `${tool} 未到达桥`)
    const call = h.transport!.calls()[before]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""
    h.session!.receive(JSON.stringify({ type: "result", requestId, ok: false, error }))
    return await pending
  }

  test("FR-015 page_mismatch/element_not_found 附有界快照 + 截图，保持 isError/code/message", async () => {
    const h = await startHarness()
    const shot = { mimeType: "image/png", data: "QUJD" }
    const reply = await failWith(h, "read_page", {
      code: "page_mismatch",
      message: "页面不符",
      snapshot: fixtureSnapshot({ snapshotId: "snap_fail_1" }),
      screenshot: shot,
    })
    expect(reply.isError).toBe(true)
    expect(reply.body.ok).toBe(false)
    expect(reply.body.code).toBe("page_mismatch")
    expect(reply.body.message).toBe(BROWSER_ERROR_MESSAGES.page_mismatch)
    expect(recordOf(reply.body.snapshot).snapshotId).toBe("snap_fail_1")
    expect(reply.body.screenshot).toEqual(shot)

    const element = await failWith(h, "read_page", {
      code: "element_not_found",
      message: "找不到",
      snapshot: fixtureSnapshot(),
      screenshotOmitted: true,
    })
    expect(element.isError).toBe(true)
    expect(element.body.code).toBe("element_not_found")
    expect(element.body.screenshotOmitted).toBe(true)
    expect("screenshot" in element.body).toBe(false)
  })

  test("FR-015/fix wave2 auth_required 只允许快照：恶意桥附带的截图/省略标记在中继与受信侧都被丢弃", async () => {
    const shot = { mimeType: "image/png", data: "QUJD" }
    const h = await startHarness()
    const reply = await failWith(h, "read_page", {
      code: "auth_required",
      message: "请先登录",
      snapshot: fixtureSnapshot({ snapshotId: "snap_auth_only" }),
      screenshot: shot,
      screenshotOmitted: false,
    })
    expect(reply.isError).toBe(true)
    expect(reply.body.code).toBe("auth_required")
    expect(recordOf(reply.body.snapshot).snapshotId).toBe("snap_auth_only")
    expect("screenshot" in reply.body).toBe(false)
    expect("screenshotOmitted" in reply.body).toBe(false)

    // 直接绕过中继（受信侧 dispatcher 返回伪造截图）也必须在 MCP 结果构造处丢弃。
    const direct = await startHarness({
      deps: {
        dispatcher: {
          call: async () => ({
            ok: false as const,
            code: "auth_required" as const,
            message: "请先登录",
            snapshot: fixtureSnapshot({ snapshotId: "snap_auth_direct" }),
            screenshot: shot,
            screenshotOmitted: true,
          }),
        } as unknown as BrowserMcpDeps["dispatcher"],
      },
    })
    const directReply = await callTool(direct.client, "read_page", {}, metaFor())
    expect(directReply.isError).toBe(true)
    expect(directReply.body.code).toBe("auth_required")
    expect(recordOf(directReply.body.snapshot).snapshotId).toBe("snap_auth_direct")
    expect("screenshot" in directReply.body).toBe(false)
    expect("screenshotOmitted" in directReply.body).toBe(false)
  })

  test("FR-015 截图超上限被省略并标记；快照二次裁剪不超上限；无关错误不透传伪造附件", async () => {
    const limit = 600
    const h = await startHarness({
      env: {
        [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit),
        OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: "10",
      },
    })
    const reply = await failWith(h, "read_page", {
      code: "element_not_found",
      message: "找不到",
      snapshot: oversizedSnapshot(50),
      screenshot: { mimeType: "image/png", data: "A".repeat(100) },
    })
    expect(reply.isError).toBe(true)
    expect(reply.body.screenshot === undefined).toBe(true)
    expect(reply.body.screenshotOmitted).toBe(true)
    const snapshot = recordOf(reply.body.snapshot)
    expect(snapshot.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(reply.body), "utf8")).toBeLessThanOrEqual(limit)

    const unrelated = await failWith(h, "read_page", {
      code: "bad_input",
      message: "坏参数",
      snapshot: fixtureSnapshot(),
      screenshot: { mimeType: "image/png", data: "QUJD" },
    })
    expect(unrelated.isError).toBe(true)
    expect(unrelated.body.code).toBe("bad_input")
    expect("snapshot" in unrelated.body).toBe(false)
    expect("screenshot" in unrelated.body).toBe(false)
  })
})

describe("028 fix wave1 · 站点技能直达与 forbidden/writes 下发（FR-017/FR-018）", () => {
  test("FR-017 read_page/read_table/fill_field/click_navigation 带 system 时下发含 forbidden/writes 的 _site_skill；非法 system → bad_input", async () => {
    const skillsRoot = resolve(import.meta.dir, "../../../../skills")
    const content = readFileSync(join(skillsRoot, "browser-automation", "sites", "pilot-system.md"), "utf8")
    const parsed = parseSiteSkill(content, "pilot-system")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const expectedSkill = {
      entry_urls: [...parsed.skill.entry_urls],
      page_fingerprint: [...parsed.skill.page_fingerprint],
      auth_signals: [...parsed.skill.auth_signals],
      forbidden: [...parsed.skill.forbidden],
      writes: [...parsed.skill.writes],
    }
    const h = await startHarness({ env: { OPENHIVE_SYSTEM_SKILLS_ROOT: skillsRoot } })

    const read = await callAndRespond(h, "read_page", { system: "pilot-system" }, fixtureSnapshot())
    expect(read.reply.isError).toBe(false)
    expect(read.call.args).toMatchObject({ system: "pilot-system", _site_skill: expectedSkill })

    const table = await callAndRespond(
      h,
      "read_table",
      { ref: "table_records", system: "pilot-system" },
      { headers: ["编号"], rows: [["1"]], rowCount: 1, truncated: false },
    )
    expect(table.reply.isError).toBe(false)
    expect(table.call.args).toMatchObject({ ref: "table_records", system: "pilot-system", _site_skill: expectedSkill })

    const fill = await callAndRespond(
      h,
      "fill_field",
      { ref: "field_name", value: "张三", system: "pilot-system" },
      { ok: true, ref: "field_name" },
    )
    expect(fill.reply.isError).toBe(false)
    expect(fill.call.args).toMatchObject({ system: "pilot-system", _site_skill: expectedSkill })

    const click = await callAndRespond(
      h,
      "click_navigation",
      { ref: "btn_query", system: "pilot-system" },
      { ok: true },
    )
    expect(click.reply.isError).toBe(false)
    expect(click.call.args).toMatchObject({ ref: "btn_query", system: "pilot-system", _site_skill: expectedSkill })

    // 不带 system：不下发 _site_skill。
    const bare = await callAndRespond(h, "read_page", {}, fixtureSnapshot())
    expect(Object.prototype.hasOwnProperty.call(bare.call.args ?? {}, "_site_skill")).toBe(false)

    const before = h.transport!.calls().length
    for (const [name, args] of [
      ["read_page", { system: "BAD" }],
      ["read_page", { system: "a/b" }],
      ["fill_field", { ref: "field_name", value: "x", system: "Pilot" }],
      ["click_navigation", { ref: "btn_query", system: "a b" }],
      ["open_page", { system: "Bad", url: "https://pilot.example/records" }],
      [
        "submit_form",
        {
          system: "BAD",
          object: "对象",
          operation: "create",
          target: "btn",
          changes: [],
          basis: "依据",
          snapshotId: null,
        },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      const reply = await callTool(h.client, name, args, metaFor())
      expect(reply.isError).toBe(true)
      expect(reply.body).toMatchObject({ ok: false, code: "bad_input" })
    }
    expect(h.transport!.calls().length).toBe(before)
  })
})
