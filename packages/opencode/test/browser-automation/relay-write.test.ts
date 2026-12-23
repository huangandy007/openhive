import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import {
  BROWSER_AUTOMATION_ENABLED_ENV,
  BROWSER_MCP_SERVER,
  BROWSER_SNAPSHOT_MAX_BYTES_ENV,
  WRITE_TOOLS,
  isWriteTool,
  writeToolNames,
} from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { startProductionDb } from "@opencode-ai/auth/test-support"
import type { Config } from "@/config/config"
import { createBrowserWriteAudit, type BrowserWriteAuditRecord } from "@/server/openhive/browser-audit"
import { createBrowserMcpServer, type BrowserMcpDeps } from "@/server/openhive/browser-mcp-server"
import { parseSiteSkill } from "@/server/openhive/browser-site-skill"
import {
  BRIDGE_WRITE_TIMEOUT_MS,
  BrowserHub,
  type BridgeSession,
  type BridgeTransport,
} from "@/server/openhive/browser-relay"
import { startBrowserRelayHttp, type BrowserRelayHttpHandle } from "@/server/openhive/browser-relay-http"

/**
 * 028 T011 · 中继写工具与执行审计（FR-009 / FR-010 / FR-012 / FR-013 / FR-025）。
 *
 * 走真 MCP 握手（SDK in-memory / loopback HTTP）+ 真 `BrowserHub` + 假桥传输 + 真 PGlite
 * （`auth.audit_event` 真表）：
 * - 4 个写工具名来自 T001 `WRITE_TOOLS` / `writeToolNames`，参数经 `normalizeWritePayload` 校验，
 *   畸形 payload 直接 `bad_input`、不派发桥、不写审计；
 * - 成功：桥返回 `data.verification`（回读），中继输出 `{ ok: true, verification, snapshot? }`，
 *   快照遵守同一字节上限裁剪，审计 `ok`；
 * - 回读不符（`verification.status !== "ok"` / 缺 verification）→ `result_mismatch`、审计 `failed`
 *   附 `code`、桥只被调用 1 次（不自动重试）；
 * - 桥 `write_failed` / `auth_required` / 超时均结构化失败、审计 `failed`、不重试；
 * - 审计失败只 `console.warn`，不改变工具结果；`createBrowserWriteAudit` 永不抛。
 */

setDefaultTimeout(30_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-relay-write-"))
const USER_A = "user-a"
const USER_B = "user-b"
const PROJECT = "project-1"
const SESSION_A = "ses_a"
const SESSION_B = "ses_b"
const ALICE = { id: USER_A, policeNo: "930101", name: "浏览器民警" }

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

function database() {
  if (pg === undefined) throw new Error("真库尚未启动")
  return pg
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  await pg.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
    values (${ALICE.id}, ${ALICE.policeNo}, ${ALICE.name}, 'x', 'x', '测试单位', '测试部门', '测试科室', 1, 0, 'h', 0)
  `)
})

beforeEach(async () => {
  await database().db.execute(sql`delete from auth.audit_event`)
})

afterAll(async () => {
  await pg?.stop()
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

interface AuditRow {
  readonly actor_id: string
  readonly actor_name: string
  readonly actor_police_no: string
  readonly board: string | null
  readonly action: string
  readonly target_type: string | null
  readonly target_id: string | null
  readonly result: string
  readonly detail: Record<string, unknown>
}

async function auditRows(): Promise<AuditRow[]> {
  const rows = rowsOf(
    await database().db.execute(sql`
      select actor_id, actor_name, actor_police_no, board, action, target_type, target_id, result, detail
      from auth.audit_event order by id asc
    `),
  )
  return rows.map((row) => ({
    actor_id: String(row.actor_id),
    actor_name: String(row.actor_name),
    actor_police_no: String(row.actor_police_no),
    board: typeof row.board === "string" ? row.board : null,
    action: String(row.action),
    target_type: typeof row.target_type === "string" ? row.target_type : null,
    target_id: typeof row.target_id === "string" ? row.target_id : null,
    result: String(row.result),
    detail: parseDetail(row.detail),
  }))
}

function parseDetail(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  if (typeof value !== "string" || value === "") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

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
  const session: BridgeSession = hub.attach(transport, {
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
const handles: BrowserRelayHttpHandle[] = []
const extraHubs: BrowserHub[] = []

afterEach(async () => {
  for (const item of started.splice(0)) {
    item.hub.closeAll()
    await item.client.close()
    await item.server.close()
  }
  for (const handle of handles.splice(0)) {
    await handle.stop()
  }
  for (const hub of extraHubs.splice(0)) {
    hub.closeAll()
  }
})

async function startHarness(
  options: {
    readonly deps?: Partial<BrowserMcpDeps>
    readonly online?: string | false
    readonly env?: Record<string, string | undefined>
  } = {},
): Promise<Harness> {
  const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
  const online = options.online === undefined ? USER_A : options.online
  const bridge = online === false ? undefined : await attachBridge(hub, online)
  const audit = options.deps?.audit ?? createBrowserWriteAudit(() => database().db)
  const server = createBrowserMcpServer({
    hub,
    workspaceRoot: WORKSPACE_ROOT,
    env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(WORKSPACE_ROOT, "no-skills"), ...options.env },
    ...options.deps,
    audit,
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "relay-write-test", version: "0.0.0" })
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

const basePayload = {
  system: "pilot-system",
  object: "表单：新增线索登记",
  operation: "create",
  target: "form.lines",
  changes: [{ field: "姓名", before: null, after: "张三" }],
  basis: "用户提供的线索信息",
  snapshotId: "snap_abc123",
}

function payloadOf(operation: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...basePayload, operation, changes: [], ...overrides }
}

function verificationFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "ok",
    evidence: "列表出现新行「张三」",
    snapshotId: "snap_after_1",
    ...overrides,
  }
}

function fixtureSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshotId: "snap_after_1",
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
          ["2", "张三"],
        ],
        rowCount: 2,
        truncated: false,
      },
    ],
    buttons: [{ ref: "btn_save", label: "保存", kind: "write" }],
    notices: ["保存成功"],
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

async function dispatchWrite(
  harness: Harness,
  name: string,
  args: Record<string, unknown>,
  frame: Record<string, unknown>,
  meta: Record<string, unknown> = metaFor(),
) {
  if (harness.transport === undefined || harness.session === undefined) throw new Error("harness 缺少在线桥")
  const before = harness.transport.calls().length
  const pending = callTool(harness.client, name, args, meta)
  await waitFor(() => harness.transport!.calls().length === before + 1, `${name} 未到达桥`)
  const call = harness.transport.calls()[before]
  const requestId = typeof call.requestId === "string" ? call.requestId : ""
  harness.session.receive(JSON.stringify({ type: "result", requestId, ...frame }))
  const reply = await pending
  return { call, reply }
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : -1
}

describe("028 T011 · 中继写工具与执行审计", () => {
  test("FR-009 tools/list 含 4 个写工具（T001 WRITE_TOOLS / writeToolNames 对齐）且读/填 8 个保持", async () => {
    const h = await startHarness({ online: false })
    const tools = (await h.client.listTools()).tools
    const names = tools.map((tool) => tool.name).sort()
    expect(names).toEqual(
      [
        ...WRITE_TOOLS,
        "click_navigation",
        "fill_field",
        "get_site_skill",
        "list_systems",
        "open_page",
        "read_page",
        "read_table",
        "screenshot",
      ].sort(),
    )
    expect(writeToolNames()).toEqual(WRITE_TOOLS.map((name) => `openhive-browser_${name}`))
    for (const name of WRITE_TOOLS) {
      expect(isWriteTool(name)).toBe(true)
      expect(isWriteTool(`openhive-browser_${name}`)).toBe(true)
      const tool = tools.find((item) => item.name === name)
      expect(tool).toBeDefined()
      const schema = recordOf(tool?.inputSchema)
      expect(schema.required).toEqual(["system", "object", "operation", "target", "changes", "basis"])
    }
  })

  test("FR-010 畸形写 payload ⇒ bad_input，不派发桥、不写审计", async () => {
    const h = await startHarness({ deps: { timeoutMs: 80 } })
    const invalid: Array<Record<string, unknown>> = [
      {},
      { ...basePayload, operation: "bulk" },
      { ...basePayload, basis: "" },
      { ...basePayload, changes: "not-an-array" },
      { ...basePayload, changes: [{ field: "姓名", before: null, after: "张三", extra: 1 }] },
      { ...basePayload, system: 123 },
      { ...basePayload, unexpected: true },
    ]
    for (const args of invalid) {
      const reply = await callTool(h.client, "submit_form", args, metaFor())
      expect(reply.isError).toBe(true)
      expect(reply.body).toMatchObject({ ok: false, code: "bad_input" })
      expect(typeof reply.body.message).toBe("string")
    }
    expect(h.transport!.calls()).toHaveLength(0)
    expect(await auditRows()).toEqual([])
  })

  test("FR-014 中继派发写工具时附带站点技能（_site_skill），不进入审计 detail；缺失时告警并继续", async () => {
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
    const { call, reply } = await dispatchWrite(h, "submit_form", basePayload, {
      ok: true,
      data: { ok: true, verification: verificationFixture() },
    })
    expect(reply.isError).toBe(false)
    expect(call.args).toMatchObject({
      system: basePayload.system,
      target: basePayload.target,
      _site_skill: expectedSkill,
    })
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.result).toBe("ok")
    expect(JSON.stringify(rows[0]?.detail)).not.toContain("_site_skill")

    const originalWarn = console.warn
    const warns: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      const missing = await startHarness({
        env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(WORKSPACE_ROOT, "no-such-skills") },
      })
      const missingResult = await dispatchWrite(missing, "submit_form", basePayload, {
        ok: true,
        data: { ok: true, verification: verificationFixture() },
      })
      expect(missingResult.reply.isError).toBe(false)
      expect(
        Object.prototype.hasOwnProperty.call(missingResult.call.args ?? {}, "_site_skill"),
      ).toBe(false)
      expect(warns.length).toBeGreaterThan(0)
    } finally {
      console.warn = originalWarn
    }
  })

  test("FR-012 可选 snapshot 畸形时丢弃快照、保留 verification 与审计 ok（不改判写失败）", async () => {
    for (const malformed of ["not-a-snapshot", [], 42, true]) {
      await database().db.execute(sql`delete from auth.audit_event`)
      const h = await startHarness()
      const { reply } = await dispatchWrite(h, "submit_form", basePayload, {
        ok: true,
        data: {
          ok: true,
          verification: verificationFixture({ evidence: "回读成功-畸形快照" }),
          snapshot: malformed,
        },
      })
      expect(reply.isError).toBe(false)
      expect(reply.body.ok).toBe(true)
      expect(reply.body.verification).toEqual(verificationFixture({ evidence: "回读成功-畸形快照" }))
      expect(Object.prototype.hasOwnProperty.call(reply.body, "snapshot")).toBe(false)
      const rows = await auditRows()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.result).toBe("ok")
    }
  })

  test("FR-012 四个写工具成功：规范化 payload 派发本人桥（写超时 60s）、返回 verification/snapshot、审计 ok", async () => {
    const h = await startHarness()
    const cases: Array<{ tool: string; payload: Record<string, unknown>; expected: Record<string, unknown> }> = [
      { tool: "submit_form", payload: { ...basePayload, system: " pilot-system " }, expected: { ...basePayload, snapshotId: "snap_abc123" } },
      {
        tool: "save_record",
        payload: { ...basePayload, operation: "update", changes: [{ field: "姓名", before: "李四", after: "张三" }] },
        expected: { ...basePayload, operation: "update", changes: [{ field: "姓名", before: "李四", after: "张三" }], snapshotId: "snap_abc123" },
      },
      {
        tool: "delete_record",
        payload: payloadOf("delete", { snapshotId: "snap_abc123" }),
        expected: payloadOf("delete", { snapshotId: "snap_abc123" }),
      },
      {
        tool: "click_write_button",
        payload: { ...payloadOf("confirm"), snapshotId: undefined },
        expected: payloadOf("confirm", { snapshotId: null }),
      },
    ]

    for (const [index, item] of cases.entries()) {
      const data = {
        ok: true,
        verification: verificationFixture({ snapshotId: `snap_after_${index}`, evidence: `回读成功-${index}` }),
        debug: "should-not-leak",
        ...(index === 0 ? { snapshot: fixtureSnapshot({ snapshotId: "snap_after_0", notices: ["保存成功"] }) } : {}),
      }
      const { call, reply } = await dispatchWrite(h, item.tool, item.payload, { ok: true, data })
      expect(call.tool).toBe(item.tool)
      expect(call.args).toEqual(item.expected)
      expect(call.timeoutMs).toBe(BRIDGE_WRITE_TIMEOUT_MS)
      expect(call.timeoutMs).toBe(60_000)
      expect(reply.isError).toBe(false)
      expect(reply.body.ok).toBe(true)
      expect(reply.body.verification).toEqual({
        status: "ok",
        evidence: `回读成功-${index}`,
        snapshotId: `snap_after_${index}`,
      })
      // fix wave2 FR-012：确定性 summary（做什么 + 回读结果），来自已校验 payload + verification。
      expect(reply.body.summary).toEqual({
        system: item.expected.system,
        object: item.expected.object,
        operation: item.expected.operation,
        target: item.expected.target,
        verification: "ok",
        evidence: `回读成功-${index}`,
        snapshotId: `snap_after_${index}`,
      })
      expect(reply.body.debug).toBeUndefined()
      if (index === 0) {
        expect(recordOf(reply.body.snapshot).snapshotId).toBe("snap_after_0")
      } else {
        expect(reply.body.snapshot).toBeUndefined()
      }
    }

    expect(h.transport!.calls()).toHaveLength(4)
    const rows = await auditRows()
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row).toMatchObject({
        actor_id: ALICE.id,
        actor_name: ALICE.name,
        actor_police_no: ALICE.policeNo,
        board: "browser-automation",
        action: "browser.write",
        target_type: "browser_system",
        target_id: basePayload.system,
        result: "ok",
      })
      expect(row.detail.object).toBe(basePayload.object)
      expect(typeof row.detail.operation).toBe("string")
      expect(Array.isArray(row.detail.changes)).toBe(true)
      expect("snapshotId" in row.detail).toBe(true)
      expect(row.detail.basis).toBe(basePayload.basis)
      expect("code" in row.detail).toBe(false)
    }
    // 审计 detail 不含页面正文/密码等快照内容（字段闭集）。
    expect(JSON.stringify(rows.map((row) => row.detail)).includes("should-not-leak")).toBe(false)
  })

  test("FR-012/fix wave2 跨包契约：真实浏览器桥 buildWriteVerificationResult 输出可被中继写处理接受并生成一致 summary", async () => {
    const h = await startHarness()
    const bridgeUrl = pathToFileURL(resolve(import.meta.dir, "../../../browser-bridge/src/tools.ts")).href
    const bridgeTools = (await import(bridgeUrl)) as {
      parseWritePayload(raw: unknown): Record<string, unknown>
      buildWriteVerificationResult(
        verification: { status: "ok"; evidence: string; snapshotId: string },
        snapshot: unknown,
        summary?: Record<string, unknown>,
      ): Record<string, unknown>
      buildWriteSummary(
        payload: Record<string, unknown>,
        verification: { status: "ok"; evidence: string; snapshotId: string },
      ): Record<string, unknown>
    }
    const payloadInput = { ...basePayload }
    const bridgePayload = bridgeTools.parseWritePayload(payloadInput)
    const verification = { status: "ok" as const, evidence: "列表出现新行「张三」 / 成功提示「保存成功」", snapshotId: "snap_cross_pkg" }
    const bridgeData = bridgeTools.buildWriteVerificationResult(
      verification,
      undefined,
      bridgeTools.buildWriteSummary(bridgePayload, verification),
    )
    const { call, reply } = await dispatchWrite(h, "submit_form", payloadInput, {
      ok: true,
      data: JSON.parse(JSON.stringify(bridgeData)),
    })
    expect(call.args).toEqual(bridgePayload)
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(reply.body.verification).toEqual(verification)
    expect(reply.body.summary).toEqual({
      system: "pilot-system",
      object: payloadInput.object,
      operation: payloadInput.operation,
      target: payloadInput.target,
      verification: "ok",
      evidence: verification.evidence,
      snapshotId: "snap_cross_pkg",
    })
  })

  test("FR-013 回读不符/缺 verification ⇒ result_mismatch、审计 failed、每次只派发 1 次不自动重试", async () => {
    const h = await startHarness({ deps: { timeoutMs: 5000 } })

    const first = await dispatchWrite(h, "submit_form", basePayload, {
      ok: true,
      data: { ok: true, verification: verificationFixture({ status: "mismatch", evidence: "列表没有新行" }) },
    })
    expect(first.reply.isError).toBe(true)
    expect(first.reply.body).toMatchObject({ ok: false, code: "result_mismatch" })
    expect(first.reply.body.message).toBe("提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。")
    await delay(30)
    expect(h.transport!.calls()).toHaveLength(1)

    let rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      board: "browser-automation",
      action: "browser.write",
      target_type: "browser_system",
      target_id: basePayload.system,
      result: "failed",
    })
    expect(rows[0]?.detail).toEqual({
      object: basePayload.object,
      operation: basePayload.operation,
      changes: basePayload.changes,
      snapshotId: basePayload.snapshotId,
      basis: basePayload.basis,
      code: "result_mismatch",
    })

    const second = await dispatchWrite(
      h,
      "save_record",
      { ...basePayload, operation: "update" },
      { ok: true, data: { ok: true } },
    )
    expect(second.reply.isError).toBe(true)
    expect(second.reply.body).toMatchObject({ ok: false, code: "result_mismatch" })
    await delay(30)
    expect(h.transport!.calls()).toHaveLength(2)
    rows = await auditRows()
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ result: "failed" })
    expect(rows[1]?.detail.code).toBe("result_mismatch")

    const third = await dispatchWrite(h, "submit_form", basePayload, {
      ok: true,
      data: { ok: true, verification: verificationFixture({ evidence: "   " }) },
    })
    expect(third.reply.isError).toBe(true)
    expect(third.reply.body).toMatchObject({ ok: false, code: "result_mismatch" })
    expect(h.transport!.calls()).toHaveLength(3)
  })

  test("FR-013/FR-018 桥返回 write_failed / auth_required ⇒ 结构化失败、审计 failed 附 code、不重试", async () => {
    const h = await startHarness()

    const failed = await dispatchWrite(h, "submit_form", basePayload, {
      ok: false,
      error: { code: "write_failed", message: "页面提示：保存失败" },
    })
    expect(failed.reply.isError).toBe(true)
    expect(failed.reply.body).toMatchObject({ ok: false, code: "write_failed" })
    expect(failed.reply.body.message).toBe("页面提示：保存失败")
    await delay(30)
    expect(h.transport!.calls()).toHaveLength(1)

    const auth = await dispatchWrite(h, "delete_record", payloadOf("delete"), {
      ok: false,
      error: { code: "auth_required", message: "请先登录" },
    })
    expect(auth.reply.isError).toBe(true)
    expect(auth.reply.body).toMatchObject({ ok: false, code: "auth_required" })
    expect(auth.reply.body.message).toBe("请先在浏览器中完成登录/认证，完成后告诉我继续")
    await delay(30)
    expect(h.transport!.calls()).toHaveLength(2)

    const rows = await auditRows()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      action: "browser.write",
      target_type: "browser_system",
      target_id: basePayload.system,
      result: "failed",
    })
    expect(rows[0]?.detail).toEqual({
      object: basePayload.object,
      operation: basePayload.operation,
      changes: basePayload.changes,
      snapshotId: basePayload.snapshotId,
      basis: basePayload.basis,
      code: "write_failed",
    })
    expect(rows[1]).toMatchObject({ result: "failed" })
    expect(rows[1]?.detail).toMatchObject({ operation: "delete", code: "auth_required" })
  })

  test("FR-013 写超时不自动重试：timeout → 审计 failed code=timeout，迟到结果丢弃", async () => {
    const h = await startHarness({ deps: { timeoutMs: 60 } })
    const pending = callTool(h.client, "submit_form", basePayload, metaFor())
    await waitFor(() => h.transport!.calls().length === 1, "桥未收到 call")
    const call = h.transport!.calls()[0]
    const requestId = typeof call.requestId === "string" ? call.requestId : ""

    const reply = await pending
    expect(reply.isError).toBe(true)
    expect(reply.body).toMatchObject({ ok: false, code: "timeout" })

    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: "browser.write",
      target_type: "browser_system",
      target_id: basePayload.system,
      result: "failed",
    })
    expect(rows[0]?.detail.code).toBe("timeout")

    h.session!.receive(
      JSON.stringify({ type: "result", requestId, ok: true, data: { ok: true, verification: verificationFixture() } }),
    )
    await delay(30)
    expect(h.transport!.calls()).toHaveLength(1)
    expect(await auditRows()).toHaveLength(1)
  })

  test("FR-008/FR-012 写成功回读快照遵守中继上限：超限裁剪并置 truncated/focusHint，verification 保留，审计 ok", async () => {
    const limit = 1500
    const h = await startHarness({ env: { [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: String(limit) } })
    const { reply } = await dispatchWrite(h, "submit_form", basePayload, {
      ok: true,
      data: {
        ok: true,
        verification: verificationFixture({ evidence: "列表出现新行「张三」/ 成功提示「保存成功」" }),
        snapshot: oversizedSnapshot(200),
      },
    })
    expect(reply.isError).toBe(false)
    expect(reply.body.ok).toBe(true)
    expect(reply.body.verification).toEqual(verificationFixture({ evidence: "列表出现新行「张三」/ 成功提示「保存成功」" }))
    expect(reply.body.summary).toMatchObject({
      system: "pilot-system",
      object: basePayload.object,
      operation: "create",
      target: "form.lines",
      verification: "ok",
      snapshotId: "snap_after_1",
    })
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(limit)
    const snapshot = recordOf(reply.body.snapshot)
    expect(snapshot.truncated).toBe(true)
    expect(typeof snapshot.focusHint).toBe("string")
    expect(String(snapshot.focusHint).length).toBeGreaterThan(0)
    expect(numberOf(snapshot.bytes)).toBeLessThanOrEqual(limit)
    expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(limit)
    expect(numberOf(snapshot.bytes)).toBe(Buffer.byteLength(JSON.stringify(snapshot), "utf8"))

    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.result).toBe("ok")
  })

  test("FR-025 审计写入失败只 warn：不改变写工具成功结果，createBrowserWriteAudit 永不抛", async () => {
    const originalWarn = console.warn
    const warns: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      const h = await startHarness({
        deps: {
          audit: async () => {
            throw new Error("audit db down")
          },
        },
      })
      const { reply } = await dispatchWrite(h, "submit_form", basePayload, {
        ok: true,
        data: { ok: true, verification: verificationFixture() },
      })
      expect(reply.isError).toBe(false)
      expect(reply.body.ok).toBe(true)
      expect(warns.length).toBeGreaterThan(0)

      const record: BrowserWriteAuditRecord = {
        userId: ALICE.id,
        payload: { ...basePayload, operation: "create", snapshotId: "snap_abc123" },
        result: "ok",
      }
      const broken = createBrowserWriteAudit(() => {
        throw new Error("pg unavailable")
      })
      const brokenResult = await broken(record)
      expect(brokenResult).toBeUndefined()
      expect(warns.length).toBeGreaterThanOrEqual(2)
    } finally {
      console.warn = originalWarn
    }
  })

  test("FR-025 relay-http 工厂接线：注入审计后写工具经 /mcp 成功并记一行 ok", async () => {
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    extraHubs.push(hub)
    const bridge = await attachBridge(hub, USER_A)
    const records: BrowserWriteAuditRecord[] = []
    const writes: unknown[] = []
    const config = {
      updateGlobal: (patch: unknown) => {
        writes.push(patch)
        return Effect.succeed({ info: patch as Config.Info, changed: true })
      },
    } as unknown as Pick<Config.Interface, "updateGlobal">
    const handle = await startBrowserRelayHttp({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: { [BROWSER_AUTOMATION_ENABLED_ENV]: "1" },
      config,
      isPaired: async () => true,
      audit: async (record) => {
        records.push(record)
      },
    })
    handles.push(handle)
    expect(handle.enabled).toBe(true)
    const url = handle.url
    if (url === null) throw new Error("中继未返回 MCP URL")
    const client = new Client({ name: "relay-write-http-test", version: "0.0.0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    try {
      const pending = callTool(client, "submit_form", basePayload, metaFor())
      await waitFor(() => bridge.transport.calls().length === 1, "桥未收到 call")
      const call = bridge.transport.calls()[0]!
      expect(call).toMatchObject({ type: "call", tool: "submit_form" })
      bridge.session.receive(
        JSON.stringify({
          type: "result",
          requestId: call.requestId,
          ok: true,
          data: { ok: true, verification: verificationFixture() },
        }),
      )
      const reply = await pending
      expect(reply.isError).toBe(false)
      expect(reply.body.ok).toBe(true)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ userId: USER_A, result: "ok" })
      expect(records[0]?.payload.system).toBe("pilot-system")
      expect(writes.length).toBeGreaterThanOrEqual(1)
      const startPatch = writes[0] as { mcp: Record<string, { type: string; url: string }> }
      expect(startPatch.mcp[BROWSER_MCP_SERVER]?.url).toBe(url)
    } finally {
      await client.close()
    }
  })

  test("FR-025/fix wave2 isPaired 抛错：写工具仍写 browser.write/failed 审计（code=browser_unavailable）且不派发桥", async () => {
    const h = await startHarness({
      deps: {
        isPaired: async () => {
          throw new Error("pairing db down")
        },
      },
    })
    const reply = await callTool(h.client, "submit_form", basePayload, metaFor())
    expect(reply.isError).toBe(true)
    expect(reply.body).toMatchObject({ ok: false, code: "browser_unavailable" })
    expect(h.transport!.calls()).toHaveLength(0)
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor_id: USER_A, result: "failed" })
    expect(rows[0]?.detail.code).toBe("browser_unavailable")
  })

  test("FR-010/FR-021 写工具沿用身份门/会话门：缺会话/跨用户均不派发；跨用户失败也留痕", async () => {
    const gateRejects: Array<Record<string, unknown>> = []
    const h = await startHarness({ deps: { log: (record) => gateRejects.push(record as unknown as Record<string, unknown>) } })
    const noSession = await callTool(h.client, "submit_form", basePayload, {
      "openhive/user": USER_A,
      "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    })
    expect(noSession.isError).toBe(true)
    expect(noSession.body).toMatchObject({ ok: false, code: "session_mismatch" })
    // 缺会话不写操作审计（不冒充已执行写操作）；但必须留安全门拒绝记录（FR-021 / US6 AS6）。
    expect(await auditRows()).toEqual([])
    expect(gateRejects).toEqual([
      { event: "browser.gate.rejected", reason: "session_mismatch", userId: USER_A, sessionId: null, tool: "submit_form" },
    ])
    expect(JSON.stringify(gateRejects).includes(WORKSPACE_ROOT)).toBe(false)

    const otherUser = await callTool(h.client, "submit_form", basePayload, metaFor(USER_B, { "openhive/session": SESSION_B }))
    expect(otherUser.isError).toBe(true)
    expect(otherUser.body).toMatchObject({ ok: false, code: "bridge_offline" })
    expect(h.transport!.calls()).toHaveLength(0)

    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor_id: USER_B, result: "failed" })
    expect(rows[0]?.detail.code).toBe("bridge_offline")
  })
})
