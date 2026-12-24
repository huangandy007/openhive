/**
 * 029 T011/T012 · 浏览器 MCP 与中继接线、运行时可见性矩阵（FR-011 / FR-012 / FR-013 / FR-014 / FR-015 / FR-016 / FR-018）。
 *
 * 钉住六件事（PGlite + 临时资产根 + 真 MCP 握手 / 真 loopback HTTP）：
 * 1. FR-012/FR-013：`list_systems` / `get_site_skill` 经注入的 `SiteSkillSource` 解析，
 *    只返回当前用户可读的 published/iterating 站点技能；不可见 / 下线 / 非发布统一「未找到」；
 * 2. FR-014：`list_systems` / `get_site_skill` / 派发 `_site_skill` 共用同一 resolver 与
 *    同一个由可信 `identity.userId` 构造的 viewer（部门来自 `auth.user.dept`）；
 *    `_site_skill` 仍仅 5 字段；文件缺失/损坏或 resolver 抛错时派发 fail-open；
 * 3. FR-016：不缓存——发布文件改写 / 下线 / 归档在下一次浏览器工具调用即生效；
 * 4. FR-018：`list_systems` / `get_site_skill` 本地只读不要求在线/配对；派发仍按
 *    `not_paired` → `bridge_offline` 的既有顺序处理；
 * 5. 未注入 `siteSkills` 时保持 legacy 文件读取（兼容 028）；身份/会话门在技能读取之前；
 *    `createLayer` 用 `OpenhivePg` 惰性构造生产 resolver 并按 `auth.user.dept` 构造 viewer；
 * 6. FR-011/FR-015（T012）：targeted 授权（read/write/review/admin 与作者）在 list/get/派发三处
 *    使用同一可见集合；未授权统一 `site_skill_not_found`；personal 脏行运行时不可列/读/派发。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { sql } from "drizzle-orm"
import { insertAsset } from "@opencode-ai/asset-service/asset"
import { grantAssetToUser } from "@opencode-ai/asset-service/authorization"
import type { AssetMetadata } from "@opencode-ai/asset-service/metadata"
import type { AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { publishDirectory } from "@opencode-ai/asset-service/storage"
import { BROWSER_AUTOMATION_ENABLED_ENV, BROWSER_MCP_SERVER } from "@opencode-ai/auth/browser-automation"
import type { VerifiedBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { startProductionDb, type ProductionDb } from "@opencode-ai/auth/test-support"
import { Effect, Exit, Layer, Scope } from "effect"
import { Config } from "@/config/config"
import { TestConfig } from "../fixture/config"
import { OpenhivePg } from "@/server/openhive/pg"
import { createBrowserMcpServer, type BrowserMcpDeps, type SiteSkillViewer } from "@/server/openhive/browser-mcp-server"
import { BrowserHub, type BridgeSession, type BridgeTransport } from "@/server/openhive/browser-relay"
import {
  LOOPBACK_HOSTNAME,
  MCP_PATH,
  createLayer,
  startBrowserRelayHttp,
  type BrowserRelayHttpHandle,
} from "@/server/openhive/browser-relay-http"
import { parseSiteSkill } from "@/server/openhive/browser-site-skill"
import {
  createSiteSkillSource,
  type SiteSkillSource,
  type SiteSkillSourceWarning,
} from "@/server/openhive/browser-site-skill-source"

setDefaultTimeout(90_000)

const USER_A = "u-wire-a"
const USER_B = "u-wire-b"
/** 夹具资产作者：刻意不是 A/B，避免「作者恒可读」掩盖部门可见性。 */
const OWNER = "u-wire-owner"
/** 部门资产的作者（不是 T012 任何被观察读者），避免 owner 分支盖过部门判定。 */
const OTHER_OWNER = "u-wire-owner-other"
const DEPT_A = "经侦支队"
const DEPT_B = "刑侦支队"
const PROJECT = "project-1"
const SESSION_A = "ses_a"
const ENABLED = { [BROWSER_AUTOMATION_ENABLED_ENV]: "1" }

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-site-wire-ws-"))
const assetRoots: string[] = []
let pg: ProductionDb | undefined

function db(): ProductionDb["db"] {
  if (pg === undefined) throw new Error("PGlite 还没起来")
  return pg.db
}

function newAssetRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "openhive-site-wire-assets-"))
  assetRoots.push(root)
  return root
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const [id, dept] of [
    [USER_A, DEPT_A],
    [USER_B, DEPT_B],
    [OWNER, "科信支队"],
    [OTHER_OWNER, "科信支队"],
  ] as const) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
      values (${id}, ${`9${id}`}, ${id}, 'x', 'x', '测试单位', ${dept}, '测试科室', 0, 'h', 0)
    `)
  }
})

beforeEach(async () => {
  await db().execute(sql`delete from auth.role_resource`)
  await db().execute(sql`delete from auth.user_role`)
  await db().execute(sql`delete from auth.role`)
  await db().execute(sql`delete from auth.asset`)
})

afterAll(async () => {
  await pg?.stop()
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 夹具：站点技能文档 / 资产 / 读者 / 告警收集
// ---------------------------------------------------------------------------

function siteDoc(
  id: string,
  name: string,
  body = "# 正文\n",
  url = `https://${id}.example.test/records`,
): string {
  return [
    "---",
    `id: ${id}`,
    `name: ${name}`,
    "entry_urls:",
    `  - ${url}`,
    "page_fingerprint:",
    `  - 标题含「${name}」`,
    "auth_signals:",
    "  - 出现登录表单",
    "forbidden:",
    "  - 删除按钮",
    "writes:",
    '  - 按钮「保存」→ save_record',
    "---",
    "",
    body,
    "",
  ].join("\n")
}

function meta(over: Partial<AssetMetadata> & Pick<AssetMetadata, "id" | "siteId" | "status">): AssetMetadata {
  return {
    name: `资产 ${over.id}`,
    type: "site_skill",
    description: "T011 夹具",
    summary: "",
    precautions: "",
    icon: "skill",
    category: "intelligence",
    tags: [],
    ownerId: OWNER,
    ownerName: OWNER,
    department: DEPT_A,
    visibility: "global",
    version: 1,
    favoriteCount: 0,
    usageCount: 0,
    rating: 0,
    ratingCount: 0,
    feedbackCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    publishedAt: 1_500,
    archivedAt: null,
    iterationNote: "",
    iterationWorkspace: null,
    ...over,
  }
}

function writePublish(root: string, asset: AssetMetadata, content: string): void {
  const dir = publishDirectory(
    root,
    "site_skill",
    { visibility: asset.visibility, department: asset.department },
    asset.id,
  )
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), content, "utf8")
}

async function buildAsset(root: string, asset: AssetMetadata, content?: string): Promise<void> {
  await insertAsset(db(), asset)
  if (content !== undefined) writePublish(root, asset, content)
}

function collectWarnings() {
  const warnings: SiteSkillSourceWarning[] = []
  return { warnings, log: (warning: SiteSkillSourceWarning) => warnings.push(warning) }
}

/** 与 `assets.ts 取部门` 同一 SQL 模式：可信 userId → `auth.user.dept`。 */
async function viewerFromDb(userId: string): Promise<AssetViewer> {
  const rows = rowsOf(await db().execute(sql`select dept from auth.user where id = ${userId}`))
  const department = rows[0]?.["dept"]
  return { userId, department: typeof department === "string" ? department : "" }
}

function envFor(root: string): Record<string, string | undefined> {
  return { OPENHIVE_SYSTEM_SKILLS_ROOT: join(root, ".no-legacy") }
}

function sourceFor(root: string, env: Record<string, string | undefined>, log?: (w: SiteSkillSourceWarning) => void) {
  return createSiteSkillSource({ db: db(), assetsRoot: root, env, log })
}

// ---------------------------------------------------------------------------
// 夹具：假桥 / 真 MCP 握手
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** 桥收到的 `call` 帧里的 `_site_skill` 字段（未下发时空对象）。 */
function skillOf(call: Record<string, unknown>): Record<string, unknown> {
  return recordOf(recordOf(call.args)._site_skill)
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
const handles: BrowserRelayHttpHandle[] = []

afterEach(async () => {
  for (const item of started.splice(0)) {
    item.hub.closeAll()
    await item.client.close()
    await item.server.close()
  }
  for (const handle of handles.splice(0)) {
    await handle.stop()
  }
  for (const root of assetRoots.splice(0)) rmSync(root, { recursive: true, force: true })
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
  const server = createBrowserMcpServer({
    hub,
    workspaceRoot: WORKSPACE_ROOT,
    env: { OPENHIVE_SYSTEM_SKILLS_ROOT: join(WORKSPACE_ROOT, "no-legacy"), ...options.env },
    ...options.deps,
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "site-skill-mcp-wiring", version: "0.0.0" })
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
  readonly isError: boolean
  readonly text: string
  readonly body: Record<string, unknown>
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
  return { isError: raw.isError === true, text, body: isRecord(parsed) ? parsed : {} }
}

function fixtureSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshotId: "snap_wire_1",
    url: "https://pilot.example/records",
    title: "记录查询",
    forms: [],
    tables: [],
    buttons: [],
    notices: [],
    truncated: false,
    focusHint: null,
    bytes: 1,
    ...overrides,
  }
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

function openPageData(url: string, title = "记录查询"): Record<string, unknown> {
  return { url, title, snapshot: fixtureSnapshot({ url, title }) }
}

function relayUrlOf(writes: readonly unknown[]): string {
  const mcp = recordOf(recordOf(writes[0]).mcp)
  const entry = recordOf(mcp[BROWSER_MCP_SERVER])
  return typeof entry.url === "string" ? entry.url : ""
}

describe("029 T011 · 浏览器 MCP 接线（SiteSkillSource）", () => {
  test("FR-012/FR-013 list_systems/get_site_skill 经 resolver 按可见性与状态过滤，不可见/下线统一未找到", async () => {
    const root = newAssetRoot()
    const globalDoc = siteDoc("site-global", "全局站点", "# 全局\n")
    const jzDoc = siteDoc("site-jz", "经侦站点", "# 经侦\n")
    const xzDoc = siteDoc("site-xz", "刑侦站点", "# 刑侦\n")
    const iterDoc = siteDoc("site-iter", "迭代站点", "# 迭代\n")
    const offlineDoc = siteDoc("site-offline", "下线站点", "# 下线\n")
    const draftDoc = siteDoc("site-draft", "草稿站点", "# 草稿\n")
    await buildAsset(root, meta({ id: "asset-global", siteId: "site-global", status: "published" }), globalDoc)
    await buildAsset(
      root,
      meta({ id: "asset-jz", siteId: "site-jz", status: "published", visibility: "department", department: DEPT_A }),
      jzDoc,
    )
    await buildAsset(
      root,
      meta({ id: "asset-xz", siteId: "site-xz", status: "published", visibility: "department", department: DEPT_B }),
      xzDoc,
    )
    await buildAsset(root, meta({ id: "asset-iter", siteId: "site-iter", status: "iterating" }), iterDoc)
    await buildAsset(root, meta({ id: "asset-offline", siteId: "site-offline", status: "offline" }), offlineDoc)
    await buildAsset(root, meta({ id: "asset-draft", siteId: "site-draft", status: "draft" }), draftDoc)
    const env = envFor(root)
    const source = sourceFor(root, env)
    const h = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })

    const listA = await callTool(h.client, "list_systems", {}, metaFor(USER_A))
    expect(listA.isError).toBe(false)
    expect(listA.body).toEqual({
      ok: true,
      systems: [
        { id: "site-global", name: "全局站点" },
        { id: "site-iter", name: "迭代站点" },
        { id: "site-jz", name: "经侦站点" },
      ],
    })

    const getJz = await callTool(h.client, "get_site_skill", { system: "site-jz" }, metaFor(USER_A))
    expect(getJz.isError).toBe(false)
    expect(getJz.body).toEqual({ ok: true, system: "site-jz", content: jzDoc })

    for (const id of ["site-xz", "site-offline", "site-draft", "site-ghost"]) {
      const hidden = await callTool(h.client, "get_site_skill", { system: id }, metaFor(USER_A))
      expect(hidden.isError).toBe(true)
      expect(hidden.body).toMatchObject({ ok: false, code: "site_skill_not_found" })
    }

    // viewer 部门来自可信 userId 的 auth.user.dept：异部门 B 看到自己的部门资产、看不到 A 的。
    const listB = await callTool(h.client, "list_systems", {}, metaFor(USER_B))
    expect(listB.isError).toBe(false)
    expect(listB.body).toEqual({
      ok: true,
      systems: [
        { id: "site-global", name: "全局站点" },
        { id: "site-iter", name: "迭代站点" },
        { id: "site-xz", name: "刑侦站点" },
      ],
    })
  })

  test("FR-014 list/get 与派发 _site_skill 共用同一 resolver 与 viewer，_site_skill 仍仅 5 字段", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    const jzDoc = siteDoc("site-jz", "经侦站点", "# 经侦\n", "https://jz.example.test/records")
    const xzDoc = siteDoc("site-xz", "刑侦站点", "# 刑侦\n", "https://xz.example.test/records")
    await buildAsset(
      root,
      meta({ id: "asset-jz", siteId: "site-jz", status: "published", visibility: "department", department: DEPT_A }),
      jzDoc,
    )
    await buildAsset(
      root,
      meta({ id: "asset-xz", siteId: "site-xz", status: "published", visibility: "department", department: DEPT_B }),
      xzDoc,
    )
    const parsed = parseSiteSkill(jzDoc, "site-jz")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const expectedSkill = {
      entry_urls: [...parsed.skill.entry_urls],
      page_fingerprint: [...parsed.skill.page_fingerprint],
      auth_signals: [...parsed.skill.auth_signals],
      forbidden: [...parsed.skill.forbidden],
      writes: [...parsed.skill.writes],
    }
    const seenViewers: AssetViewer[] = []
    const viewer: SiteSkillViewer = async (userId) => {
      const resolved = await viewerFromDb(userId)
      seenViewers.push(resolved)
      return resolved
    }
    const source = sourceFor(root, env, collectWarnings().log)
    const h = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewer } })

    const listA = await callTool(h.client, "list_systems", {}, metaFor(USER_A))
    expect(listA.body).toEqual({ ok: true, systems: [{ id: "site-jz", name: "经侦站点" }] })
    const got = await callTool(h.client, "get_site_skill", { system: "site-jz" }, metaFor(USER_A))
    expect(got.body).toEqual({ ok: true, system: "site-jz", content: jzDoc })

    const opened = await callAndRespond(
      h,
      "open_page",
      { system: "site-jz" },
      openPageData("https://jz.example.test/records", "经侦"),
      metaFor(USER_A),
    )
    expect(opened.reply.isError).toBe(false)
    expect(opened.call.args).toEqual({ system: "site-jz", _site_skill: expectedSkill })
    expect(Object.keys(skillOf(opened.call)).sort()).toEqual([
      "auth_signals",
      "entry_urls",
      "forbidden",
      "page_fingerprint",
      "writes",
    ])

    const read = await callAndRespond(
      h,
      "read_page",
      { system: "site-jz" },
      fixtureSnapshot(),
      metaFor(USER_A),
    )
    expect(read.reply.isError).toBe(false)
    expect(read.call.args).toEqual({ system: "site-jz", _site_skill: expectedSkill })

    const payload = {
      system: "site-jz",
      object: "表单：新增记录",
      operation: "create",
      target: "form.record",
      changes: [],
      basis: "用户提供的记录",
      snapshotId: null,
    }
    const written = await callAndRespond(
      h,
      "submit_form",
      payload,
      { ok: true, verification: { status: "ok", evidence: "列表出现新行", snapshotId: "snap_after" } },
      metaFor(USER_A),
    )
    expect(written.reply.isError).toBe(false)
    expect(written.call.args).toMatchObject({ system: "site-jz", _site_skill: expectedSkill })

    // 同一可见集驱动派发：B 看不到经侦部门资产 ⇒ 列表不含 site-jz、派发不带 _site_skill（fail-open 继续）。
    const listB = await callTool(h.client, "list_systems", {}, metaFor(USER_B))
    expect(listB.body).toEqual({ ok: true, systems: [{ id: "site-xz", name: "刑侦站点" }] })
    const hB = await startHarness({ online: USER_B, env, deps: { siteSkills: source, siteSkillViewer: viewer } })
    const openedB = await callAndRespond(
      hB,
      "open_page",
      { system: "site-jz" },
      openPageData("https://jz.example.test/records", "经侦"),
      metaFor(USER_B),
    )
    expect(openedB.reply.isError).toBe(false)
    expect(openedB.call.args).toEqual({ system: "site-jz" })

    expect(seenViewers.some((item) => item.userId === USER_A && item.department === DEPT_A)).toBe(true)
    expect(seenViewers.some((item) => item.userId === USER_B && item.department === DEPT_B)).toBe(true)
  })

  test("FR-016 发布文件改写/下线/归档在下一次浏览器工具调用即生效（无进程缓存）", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    const asset = meta({ id: "asset-live", siteId: "site-live", status: "published" })
    const v1 = siteDoc("site-live", "版本一", "# v1\n", "https://v1.example.test/records")
    const v2 = siteDoc("site-live", "版本二", "# v2\n", "https://v2.example.test/records")
    await buildAsset(root, asset, v1)
    const source = sourceFor(root, env, collectWarnings().log)
    const h = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })

    expect((await callTool(h.client, "list_systems", {}, metaFor(USER_A))).body).toEqual({
      ok: true,
      systems: [{ id: "site-live", name: "版本一" }],
    })
    expect((await callTool(h.client, "get_site_skill", { system: "site-live" }, metaFor(USER_A))).body).toEqual({
      ok: true,
      system: "site-live",
      content: v1,
    })
    const first = await callAndRespond(
      h,
      "open_page",
      { system: "site-live" },
      openPageData("https://v1.example.test/records"),
      metaFor(USER_A),
    )
    expect(skillOf(first.call).entry_urls).toEqual(["https://v1.example.test/records"])

    // 不重建 server/resolver：直接替换发布目录内容，下一次调用即读新版本。
    writePublish(root, asset, v2)
    expect((await callTool(h.client, "list_systems", {}, metaFor(USER_A))).body).toEqual({
      ok: true,
      systems: [{ id: "site-live", name: "版本二" }],
    })
    expect((await callTool(h.client, "get_site_skill", { system: "site-live" }, metaFor(USER_A))).body).toEqual({
      ok: true,
      system: "site-live",
      content: v2,
    })
    const second = await callAndRespond(
      h,
      "open_page",
      { system: "site-live" },
      openPageData("https://v2.example.test/records"),
      metaFor(USER_A),
    )
    expect(second.reply.isError).toBe(false)
    expect(skillOf(second.call).entry_urls).toEqual(["https://v2.example.test/records"])

    // 下线：下一次调用立即不可见（列表不含、读取未找到、派发无技能）。
    await db().execute(sql`update auth.asset set status = 'offline' where id = 'asset-live'`)
    expect((await callTool(h.client, "list_systems", {}, metaFor(USER_A))).body).toEqual({ ok: true, systems: [] })
    const offlineGet = await callTool(h.client, "get_site_skill", { system: "site-live" }, metaFor(USER_A))
    expect(offlineGet.isError).toBe(true)
    expect(offlineGet.body).toMatchObject({ ok: false, code: "site_skill_not_found" })
    const third = await callAndRespond(
      h,
      "open_page",
      { system: "site-live" },
      openPageData("https://v2.example.test/records"),
      metaFor(USER_A),
    )
    expect(third.reply.isError).toBe(false)
    expect(third.call.args).toEqual({ system: "site-live" })

    // 归档：同样立即不可见。
    await db().execute(sql`update auth.asset set status = 'archived' where id = 'asset-live'`)
    expect((await callTool(h.client, "list_systems", {}, metaFor(USER_A))).body).toEqual({ ok: true, systems: [] })
    const archivedGet = await callTool(h.client, "get_site_skill", { system: "site-live" }, metaFor(USER_A))
    expect(archivedGet.isError).toBe(true)
    expect(archivedGet.body).toMatchObject({ ok: false, code: "site_skill_not_found" })
  })

  test("FR-014/FR-017 发布文件缺失/损坏或 resolver 抛错时派发 fail-open，读取返回结构化结果", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    await buildAsset(root, meta({ id: "asset-missing", siteId: "site-missing", status: "published" }))
    await buildAsset(
      root,
      meta({ id: "asset-corrupt", siteId: "site-corrupt", status: "published" }),
      "---\nid: site-corrupt\nname: 缺字段\n---\n",
    )
    const source = sourceFor(root, env)
    const h = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })

    const throwing: SiteSkillSource = {
      async listSystems() {
        throw new Error("pg down")
      },
      async getSiteSkill() {
        throw new Error("pg down")
      },
      async loadSiteSkillDocument() {
        throw new Error("pg down")
      },
    }
    const hThrow = await startHarness({ env, deps: { siteSkills: throwing, siteSkillViewer: viewerFromDb } })

    const originalWarn = console.warn
    const warns: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      for (const system of ["site-missing", "site-corrupt"]) {
        const opened = await callAndRespond(
          h,
          "open_page",
          { system },
          openPageData("https://pilot.example/records"),
          metaFor(USER_A),
        )
        expect(opened.reply.isError).toBe(false)
        expect(opened.call.args).toEqual({ system })
      }
      for (const badId of ["site-missing", "site-corrupt"]) {
        const got = await callTool(h.client, "get_site_skill", { system: badId }, metaFor(USER_A))
        expect(got.isError).toBe(true)
        expect(got.body).toMatchObject({ ok: false, code: "site_skill_invalid" })
      }
      const listed = await callTool(h.client, "list_systems", {}, metaFor(USER_A))
      expect(listed.body).toEqual({ ok: true, systems: [] })
      expect(warns.some((args) => String(args[0]).includes("站点技能不可用"))).toBe(true)

      const openedThrow = await callAndRespond(
        hThrow,
        "open_page",
        { system: "site-any" },
        openPageData("https://pilot.example/records"),
        metaFor(USER_A),
      )
      expect(openedThrow.reply.isError).toBe(false)
      expect(openedThrow.call.args).toEqual({ system: "site-any" })
      expect(warns.some((args) => String(args[0]).includes("站点技能读取异常"))).toBe(true)

      const listedThrow = await callTool(hThrow.client, "list_systems", {}, metaFor(USER_A))
      expect(listedThrow.isError).toBe(true)
      expect(listedThrow.body).toMatchObject({ ok: false, code: "browser_unavailable" })
      const gotThrow = await callTool(hThrow.client, "get_site_skill", { system: "site-any" }, metaFor(USER_A))
      expect(gotThrow.isError).toBe(true)
      expect(gotThrow.body).toMatchObject({ ok: false, code: "browser_unavailable" })
    } finally {
      console.warn = originalWarn
    }
  })

  test("FR-018 未配对/离线时本地读取仍可用；派发按 not_paired 先于 bridge_offline 且门在技能读取之前", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    await buildAsset(root, meta({ id: "asset-ok", siteId: "site-ok", status: "published" }), siteDoc("site-ok", "可用站点"))
    const source = sourceFor(root, env)
    const viewers: AssetViewer[] = []
    const viewer: SiteSkillViewer = async (userId) => {
      const resolved = await viewerFromDb(userId)
      viewers.push(resolved)
      return resolved
    }
    const unpaired = await startHarness({
      online: false,
      env,
      deps: { siteSkills: source, siteSkillViewer: viewer, isPaired: async () => false },
    })

    const listed = await callTool(unpaired.client, "list_systems", {}, metaFor(USER_A))
    expect(listed.isError).toBe(false)
    expect(listed.body).toEqual({ ok: true, systems: [{ id: "site-ok", name: "可用站点" }] })
    const got = await callTool(unpaired.client, "get_site_skill", { system: "site-ok" }, metaFor(USER_A))
    expect(got.isError).toBe(false)
    expect(viewers.length).toBe(2)

    const notPaired = await callTool(unpaired.client, "open_page", { system: "site-ok" }, metaFor(USER_A))
    expect(notPaired.isError).toBe(true)
    expect(notPaired.body).toMatchObject({ ok: false, code: "not_paired" })
    expect(unpaired.transport === undefined).toBe(true)
    // 配对门在技能读取之前：未配对拒绝不再触发 viewer。
    expect(viewers.length).toBe(2)

    const offline = await startHarness({ online: false, env, deps: { siteSkills: source, siteSkillViewer: viewer } })
    const bridgeOffline = await callTool(offline.client, "open_page", { system: "site-ok" }, metaFor(USER_A))
    expect(bridgeOffline.isError).toBe(true)
    expect(bridgeOffline.body).toMatchObject({ ok: false, code: "bridge_offline" })
  })

  test("FR-012/FR-014 未注入 siteSkills 时保持 legacy 文件读取与 _site_skill 下发（兼容 028）", async () => {
    const root = newAssetRoot()
    const sitesDir = join(root, "browser-automation", "sites")
    mkdirSync(sitesDir, { recursive: true })
    const legacyDoc = siteDoc("pilot-system", "旧文件试点", "# 旧文件正文\n")
    writeFileSync(join(sitesDir, "pilot-system.md"), legacyDoc, "utf8")
    const env = { OPENHIVE_SYSTEM_SKILLS_ROOT: root }
    const h = await startHarness({ env })

    const listed = await callTool(h.client, "list_systems", {}, metaFor(USER_A))
    expect(listed.isError).toBe(false)
    expect(listed.body).toEqual({ ok: true, systems: [{ id: "pilot-system", name: "旧文件试点" }] })
    const got = await callTool(h.client, "get_site_skill", { system: "pilot-system" }, metaFor(USER_A))
    expect(got.body).toEqual({ ok: true, system: "pilot-system", content: legacyDoc })

    const opened = await callAndRespond(
      h,
      "open_page",
      { system: "pilot-system" },
      openPageData("https://pilot-system.example.test/records", "旧文件试点"),
      metaFor(USER_A),
    )
    expect(opened.reply.isError).toBe(false)
    expect(skillOf(opened.call)).toEqual({
      entry_urls: ["https://pilot-system.example.test/records"],
      page_fingerprint: ["标题含「旧文件试点」"],
      auth_signals: ["出现登录表单"],
      forbidden: ["删除按钮"],
      writes: ["按钮「保存」→ save_record"],
    })
  })

  test("FR-012/FR-013 身份/会话门在站点技能读取之前：拒绝时不调用 resolver 与 viewer", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    await buildAsset(root, meta({ id: "asset-id", siteId: "site-id", status: "published" }), siteDoc("site-id", "身份站点"))
    const real = sourceFor(root, env)
    let resolverCalls = 0
    const counting: SiteSkillSource = {
      listSystems: (viewer) => {
        resolverCalls += 1
        return real.listSystems(viewer)
      },
      getSiteSkill: (viewer, system) => {
        resolverCalls += 1
        return real.getSiteSkill(viewer, system)
      },
      loadSiteSkillDocument: (viewer, system) => {
        resolverCalls += 1
        return real.loadSiteSkillDocument(viewer, system)
      },
    }
    let viewerCalls = 0
    const viewer: SiteSkillViewer = async (userId) => {
      viewerCalls += 1
      return viewerFromDb(userId)
    }
    const h = await startHarness({ env, deps: { siteSkills: counting, siteSkillViewer: viewer } })

    const noMeta = await callTool(h.client, "list_systems", {})
    expect(noMeta.isError).toBe(true)
    expect(noMeta.body).toMatchObject({ ok: false, code: "identity_required" })
    const escape = await callTool(
      h.client,
      "get_site_skill",
      { system: "site-id" },
      metaFor(USER_A, { "openhive/directory": join(WORKSPACE_ROOT, USER_B, PROJECT) }),
    )
    expect(escape.isError).toBe(true)
    expect(escape.body).toMatchObject({ ok: false, code: "identity_required" })
    const missingSessionMeta = {
      "openhive/user": USER_A,
      "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    }
    const noSessionList = await callTool(h.client, "list_systems", {}, missingSessionMeta)
    expect(noSessionList.isError).toBe(true)
    expect(noSessionList.body).toMatchObject({ ok: false, code: "session_mismatch" })
    const noSessionOpen = await callTool(h.client, "open_page", { system: "site-id" }, missingSessionMeta)
    expect(noSessionOpen.isError).toBe(true)
    expect(noSessionOpen.body).toMatchObject({ ok: false, code: "session_mismatch" })
    expect(resolverCalls).toBe(0)
    expect(viewerCalls).toBe(0)

    // 计数探针对照：合法请求确实会调用 resolver 与 viewer（防「从不调用」式假绿）。
    const ok = await callTool(h.client, "list_systems", {}, metaFor(USER_A))
    expect(ok.isError).toBe(false)
    expect(resolverCalls).toBe(1)
    expect(viewerCalls).toBe(1)
  })
})

describe("029 T011 · 中继 HTTP 与生产层接线", () => {
  test("FR-014 startBrowserRelayHttp 可注入 siteSkills/siteSkillViewer：/mcp 读取与派发使用注入来源", async () => {
    const doc = siteDoc("site-fake", "注入站点", "# 注入正文\n", "https://fake.example.test/records")
    const parsed = parseSiteSkill(doc, "site-fake")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const skill = parsed.skill
    const viewed: AssetViewer[] = []
    const fake: SiteSkillSource = {
      async listSystems(viewer) {
        viewed.push(viewer)
        return { ok: true, systems: [{ id: skill.id, name: skill.name }] }
      },
      async getSiteSkill(viewer, system) {
        viewed.push(viewer)
        if (system !== skill.id) {
          return { ok: false, code: "site_skill_not_found", message: `未找到系统站点技能：${String(system)}` }
        }
        return { ok: true, system: skill.id, content: doc }
      },
      async loadSiteSkillDocument(viewer, system) {
        viewed.push(viewer)
        if (system !== skill.id) {
          return { ok: false, code: "site_skill_not_found", message: `未找到系统站点技能：${String(system)}` }
        }
        return { ok: true, system: skill.id, skill }
      },
    }
    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const bridge = await attachBridge(hub, USER_A)
    const writes: unknown[] = []
    const fakeConfig = TestConfig.make({
      updateGlobal: (patch) => {
        writes.push(patch)
        return Effect.succeed({ info: patch, changed: true })
      },
    })
    const handle = await startBrowserRelayHttp({
      hub,
      workspaceRoot: WORKSPACE_ROOT,
      env: ENABLED,
      config: fakeConfig,
      isPaired: async () => true,
      siteSkills: fake,
      siteSkillViewer: async (userId) => ({ userId, department: "注入部门" }),
    })
    handles.push(handle)
    try {
      expect(handle.enabled).toBe(true)
      expect(handle.hostname).toBe(LOOPBACK_HOSTNAME)
      const url = handle.url
      if (url === null) throw new Error("中继未返回 MCP URL")
      expect(url).toBe(`http://${LOOPBACK_HOSTNAME}:${handle.port}${MCP_PATH}`)

      const client = new Client({ name: "site-wire-http", version: "0.0.0" }, { capabilities: {} })
      await client.connect(new StreamableHTTPClientTransport(new URL(url)))
      try {
        const listed = await callTool(client, "list_systems", {}, metaFor(USER_A))
        expect(listed.isError).toBe(false)
        expect(listed.body).toEqual({ ok: true, systems: [{ id: "site-fake", name: "注入站点" }] })
        expect(viewed).toEqual([{ userId: USER_A, department: "注入部门" }])

        const got = await callTool(client, "get_site_skill", { system: "site-fake" }, metaFor(USER_A))
        expect(got.isError).toBe(false)
        expect(got.body).toEqual({ ok: true, system: "site-fake", content: doc })

        const pending = callTool(client, "open_page", { system: "site-fake" }, metaFor(USER_A))
        await waitFor(() => bridge.transport.calls().length === 1, "注入来源 open_page 未到达桥")
        const call = bridge.transport.calls()[0]
        expect(skillOf(call)).toEqual({
          entry_urls: [...skill.entry_urls],
          page_fingerprint: [...skill.page_fingerprint],
          auth_signals: [...skill.auth_signals],
          forbidden: [...skill.forbidden],
          writes: [...skill.writes],
        })
        bridge.session.receive(
          JSON.stringify({
            type: "result",
            requestId: call.requestId,
            ok: true,
            data: openPageData("https://fake.example.test/records", "注入站点"),
          }),
        )
        const reply = await pending
        expect(reply.isError).toBe(false)
      } finally {
        await client.close()
      }
    } finally {
      hub.closeAll()
    }
  })

  test("FR-012/FR-014 createLayer 用 OpenhivePg 惰性构造生产 resolver，并按 auth.user.dept 构造 viewer", async () => {
    const root = newAssetRoot()
    const env = {
      ...ENABLED,
      OPENHIVE_ASSETS_ROOT: root,
      OPENHIVE_SYSTEM_SKILLS_ROOT: join(root, ".no-legacy"),
    }
    await buildAsset(
      root,
      meta({ id: "asset-layer-global", siteId: "site-layer-global", status: "published" }),
      siteDoc("site-layer-global", "层全局站点"),
    )
    await buildAsset(
      root,
      meta({
        id: "asset-layer-jz",
        siteId: "site-layer-jz",
        status: "published",
        visibility: "department",
        department: DEPT_A,
      }),
      siteDoc("site-layer-jz", "层经侦站点"),
    )
    await buildAsset(
      root,
      meta({
        id: "asset-layer-xz",
        siteId: "site-layer-xz",
        status: "published",
        visibility: "department",
        department: DEPT_B,
      }),
      siteDoc("site-layer-xz", "层刑侦站点"),
    )
    // T012：targeted 授权走生产 viewer / resolver / 派发全链路（department 设为 A 的部门，证明同部门不自动放行）。
    await buildAsset(
      root,
      meta({
        id: "asset-layer-targeted",
        siteId: "site-layer-targeted",
        status: "published",
        visibility: "targeted",
        department: DEPT_A,
      }),
      siteDoc("site-layer-targeted", "层定向站点"),
    )
    await grantAssetToUser(db(), { userId: USER_A, assetId: "asset-layer-targeted", perm: "read" })

    const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
    const bridge = await attachBridge(hub, USER_A)
    const writes: unknown[] = []
    let pgCalls = 0
    const productionDb = db()
    const fakeConfig = TestConfig.make({
      updateGlobal: (patch) => {
        writes.push(patch)
        return Effect.succeed({ info: patch, changed: true })
      },
    })
    const layer = createLayer({ env, hub, workspaceRoot: WORKSPACE_ROOT, isPaired: async () => true }).pipe(
      Layer.provide(Layer.succeed(Config.Service, fakeConfig)),
      Layer.provide(
        Layer.succeed(OpenhivePg.Service, {
          pg: () => {
            pgCalls += 1
            return productionDb
          },
        }),
      ),
    )

    const exercise = async (url: string) => {
      const client = new Client({ name: "site-wire-layer", version: "0.0.0" }, { capabilities: {} })
      await client.connect(new StreamableHTTPClientTransport(new URL(url)))
      try {
        const listedA = await callTool(client, "list_systems", {}, metaFor(USER_A))
        expect(listedA.isError).toBe(false)
        expect(listedA.body).toEqual({
          ok: true,
          systems: [
            { id: "site-layer-global", name: "层全局站点" },
            { id: "site-layer-jz", name: "层经侦站点" },
            { id: "site-layer-targeted", name: "层定向站点" },
          ],
        })
        expect(pgCalls).toBeGreaterThan(0)

        const listedB = await callTool(client, "list_systems", {}, metaFor(USER_B))
        expect(listedB.isError).toBe(false)
        expect(listedB.body).toEqual({
          ok: true,
          systems: [
            { id: "site-layer-global", name: "层全局站点" },
            { id: "site-layer-xz", name: "层刑侦站点" },
          ],
        })

        const hidden = await callTool(client, "get_site_skill", { system: "site-layer-jz" }, metaFor(USER_B))
        expect(hidden.isError).toBe(true)
        expect(hidden.body).toMatchObject({ ok: false, code: "site_skill_not_found" })
        const hiddenTargeted = await callTool(
          client,
          "get_site_skill",
          { system: "site-layer-targeted" },
          metaFor(USER_B),
        )
        expect(hiddenTargeted.isError).toBe(true)
        expect(hiddenTargeted.body).toEqual({
          ok: false,
          code: "site_skill_not_found",
          message: "未找到系统站点技能：site-layer-targeted",
        })

        const pending = callTool(client, "open_page", { system: "site-layer-targeted" }, metaFor(USER_A))
        await waitFor(() => bridge.transport.calls().length === 1, "生产层 open_page 未到达桥")
        const call = bridge.transport.calls()[0]
        expect(skillOf(call).entry_urls).toEqual([
          "https://site-layer-targeted.example.test/records",
        ])
        bridge.session.receive(
          JSON.stringify({
            type: "result",
            requestId: call.requestId,
            ok: true,
            data: openPageData("https://site-layer-targeted.example.test/records", "层定向站点"),
          }),
        )
        const reply = await pending
        expect(reply.isError).toBe(false)
      } finally {
        await client.close()
      }
    }

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          return yield* Effect.gen(function* () {
            yield* Layer.buildWithScope(layer, scope)
            // 启动期不触库：resolver / viewer 都只在工具调用时惰性取 pg()。
            expect(pgCalls).toBe(0)
            expect(writes.length).toBe(1)
            const url = relayUrlOf(writes)
            expect(url).not.toBe("")
            yield* Effect.promise(() => exercise(url))
            return true
          }).pipe(Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.ignore)))
        }),
      )
    } finally {
      hub.closeAll()
    }
    expect(writes).toHaveLength(2)
  })
})

describe("029 T012 · 运行时可见性矩阵（FR-011 / FR-015）", () => {
  test("FR-015 targeted：list_systems / get_site_skill / dispatchedSiteSkill 使用同一可见集合（授权 read/write/review/admin 与作者可读，未授权同形未找到且不派发）", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    const 文档 = new Map<string, string>()
    const 建定向 = async (siteId: string, name: string): Promise<string> => {
      const content = siteDoc(siteId, name, `# ${name}正文\n`, `https://${siteId}.example.test/records`)
      文档.set(siteId, content)
      const assetId = `asset-${siteId}`
      await buildAsset(
        root,
        meta({
          id: assetId,
          siteId,
          status: "published",
          visibility: "targeted",
          department: DEPT_A,
        }),
        content,
      )
      return assetId
    }

    const globalContent = siteDoc("site-global", "全局站点", "# 全局正文\n", "https://site-global.example.test/records")
    文档.set("site-global", globalContent)
    await buildAsset(
      root,
      meta({ id: "asset-global", siteId: "site-global", status: "published" }),
      globalContent,
    )
    const deptContent = siteDoc("site-dept-a", "经侦部门站点", "# 部门正文\n", "https://site-dept-a.example.test/records")
    文档.set("site-dept-a", deptContent)
    await buildAsset(
      root,
      meta({
        id: "asset-dept-a",
        siteId: "site-dept-a",
        status: "published",
        visibility: "department",
        department: DEPT_A,
        ownerId: OTHER_OWNER,
        ownerName: OTHER_OWNER,
      }),
      deptContent,
    )

    const 读资产 = await 建定向("site-target-read", "读授权站点")
    const 写资产 = await 建定向("site-target-write", "写授权站点")
    const 审资产 = await 建定向("site-target-review", "审授权站点")
    const 管资产 = await 建定向("site-target-admin", "管授权站点")
    // 作者本人的定向资产：department 与 USER_A 相同，但没有授权行 ⇒ 同部门不得白拿读权。
    await 建定向("site-target-owner", "作者定向站点")

    await grantAssetToUser(db(), { userId: USER_A, assetId: 读资产, perm: "read" })
    await grantAssetToUser(db(), { userId: USER_A, assetId: 写资产, perm: "write" })
    await grantAssetToUser(db(), { userId: USER_A, assetId: 审资产, perm: "review" })
    await grantAssetToUser(db(), { userId: USER_A, assetId: 管资产, perm: "admin" })

    const source = sourceFor(root, env, collectWarnings().log)
    const visibleForA = [
      "site-dept-a",
      "site-global",
      "site-target-admin",
      "site-target-read",
      "site-target-review",
      "site-target-write",
    ]

    // ── 授权用户 A：四个 perm 都放行，列表 / 读取 / 派发完全一致 ──
    const hA = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })
    const listA = await callTool(hA.client, "list_systems", {}, metaFor(USER_A))
    expect(listA.isError).toBe(false)
    expect(listA.body).toEqual({
      ok: true,
      systems: [
        { id: "site-dept-a", name: "经侦部门站点" },
        { id: "site-global", name: "全局站点" },
        { id: "site-target-admin", name: "管授权站点" },
        { id: "site-target-read", name: "读授权站点" },
        { id: "site-target-review", name: "审授权站点" },
        { id: "site-target-write", name: "写授权站点" },
      ],
    })
    for (const siteId of visibleForA) {
      const got = await callTool(hA.client, "get_site_skill", { system: siteId }, metaFor(USER_A))
      expect(got.isError).toBe(false)
      expect(got.body).toEqual({ ok: true, system: siteId, content: 文档.get(siteId) })
    }

    const 读派发 = await callAndRespond(
      hA,
      "open_page",
      { system: "site-target-read" },
      openPageData("https://site-target-read.example.test/records", "读授权站点"),
      metaFor(USER_A),
    )
    expect(读派发.reply.isError).toBe(false)
    expect(skillOf(读派发.call).entry_urls).toEqual(["https://site-target-read.example.test/records"])
    expect(Object.keys(skillOf(读派发.call)).sort()).toEqual([
      "auth_signals",
      "entry_urls",
      "forbidden",
      "page_fingerprint",
      "writes",
    ])

    const 写派发 = await callAndRespond(
      hA,
      "submit_form",
      {
        system: "site-target-admin",
        object: "表单：新增记录",
        operation: "create",
        target: "form.record",
        changes: [],
        basis: "用户提供的记录",
        snapshotId: null,
      },
      { ok: true, verification: { status: "ok", evidence: "列表出现新行", snapshotId: "snap_after" } },
      metaFor(USER_A),
    )
    expect(写派发.reply.isError).toBe(false)
    expect(skillOf(写派发.call).entry_urls).toEqual(["https://site-target-admin.example.test/records"])

    // 同部门无授权：读取统一 site_skill_not_found（与真不存在同形），派发不带 _site_skill 且继续成功。
    const 拒绝 = await callTool(hA.client, "get_site_skill", { system: "site-target-owner" }, metaFor(USER_A))
    const 不存在 = await callTool(hA.client, "get_site_skill", { system: "site-target-ghost" }, metaFor(USER_A))
    expect(拒绝.isError).toBe(true)
    expect(不存在.isError).toBe(true)
    expect(拒绝.body).toEqual({
      ok: false,
      code: "site_skill_not_found",
      message: "未找到系统站点技能：site-target-owner",
    })
    expect(不存在.body).toEqual({
      ok: false,
      code: "site_skill_not_found",
      message: "未找到系统站点技能：site-target-ghost",
    })
    expect(Object.keys(拒绝.body).sort()).toEqual(Object.keys(不存在.body).sort())
    expect(拒绝.text).not.toContain("作者定向")
    expect(拒绝.text).not.toContain("asset-site-target-owner")
    expect(拒绝.text).not.toContain(DEPT_A)

    const 拒绝派发 = await callAndRespond(
      hA,
      "open_page",
      { system: "site-target-owner" },
      openPageData("https://site-target-owner.example.test/records", "作者定向站点"),
      metaFor(USER_A),
    )
    expect(拒绝派发.reply.isError).toBe(false)
    expect(拒绝派发.call.args).toEqual({ system: "site-target-owner" })
    const 拒绝写发布 = await callAndRespond(
      hA,
      "submit_form",
      {
        system: "site-target-owner",
        object: "表单：新增记录",
        operation: "create",
        target: "form.record",
        changes: [],
        basis: "用户提供的记录",
        snapshotId: null,
      },
      { ok: true, verification: { status: "ok", evidence: "列表出现新行", snapshotId: "snap_after" } },
      metaFor(USER_A),
    )
    expect(拒绝写发布.reply.isError).toBe(false)
    expect(拒绝写发布.call.args).not.toHaveProperty("_site_skill")

    // ── 未授权用户 B：只剩 global；所有定向/部门都同形未找到，派发也不带技能 ──
    const hB = await startHarness({ online: USER_B, env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })
    const listB = await callTool(hB.client, "list_systems", {}, metaFor(USER_B))
    expect(listB.body).toEqual({ ok: true, systems: [{ id: "site-global", name: "全局站点" }] })
    for (const siteId of ["site-target-read", "site-target-admin", "site-dept-a", "site-target-owner"] as const) {
      const hidden = await callTool(hB.client, "get_site_skill", { system: siteId }, metaFor(USER_B))
      expect(hidden.isError).toBe(true)
      expect(hidden.body).toEqual({
        ok: false,
        code: "site_skill_not_found",
        message: `未找到系统站点技能：${siteId}`,
      })
    }
    const B派发 = await callAndRespond(
      hB,
      "open_page",
      { system: "site-target-read" },
      openPageData("https://site-target-read.example.test/records", "读授权站点"),
      metaFor(USER_B),
    )
    expect(B派发.reply.isError).toBe(false)
    expect(B派发.call.args).toEqual({ system: "site-target-read" })

    // ── 作者本人：定向资产无需授权行即可列 / 读 / 派发（owner 分支）──
    const hOwner = await startHarness({ online: OWNER, env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })
    const listOwner = await callTool(hOwner.client, "list_systems", {}, metaFor(OWNER))
    expect(listOwner.body).toEqual({
      ok: true,
      systems: [
        { id: "site-global", name: "全局站点" },
        { id: "site-target-admin", name: "管授权站点" },
        { id: "site-target-owner", name: "作者定向站点" },
        { id: "site-target-read", name: "读授权站点" },
        { id: "site-target-review", name: "审授权站点" },
        { id: "site-target-write", name: "写授权站点" },
      ],
    })
    const ownerGet = await callTool(hOwner.client, "get_site_skill", { system: "site-target-owner" }, metaFor(OWNER))
    expect(ownerGet.isError).toBe(false)
    expect(ownerGet.body).toEqual({ ok: true, system: "site-target-owner", content: 文档.get("site-target-owner") })
    const owner派发 = await callAndRespond(
      hOwner,
      "open_page",
      { system: "site-target-owner" },
      openPageData("https://site-target-owner.example.test/records", "作者定向站点"),
      metaFor(OWNER),
    )
    expect(owner派发.reply.isError).toBe(false)
    expect(skillOf(owner派发.call).entry_urls).toEqual(["https://site-target-owner.example.test/records"])
  })

  test("FR-011 personal 站点技能运行时不可列、不可读、不派发（脏数据隔离）", async () => {
    const root = newAssetRoot()
    const env = envFor(root)
    await buildAsset(
      root,
      meta({
        id: "asset-personal-mcp",
        siteId: "site-personal-mcp",
        status: "published",
        visibility: "personal",
        department: "",
      }),
    )
    const source = sourceFor(root, env, collectWarnings().log)

    // 非作者：列表空、读取统一未找到、派发继续但不带 _site_skill。
    const hA = await startHarness({ env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })
    expect((await callTool(hA.client, "list_systems", {}, metaFor(USER_A))).body).toEqual({
      ok: true,
      systems: [],
    })
    const hidden = await callTool(hA.client, "get_site_skill", { system: "site-personal-mcp" }, metaFor(USER_A))
    expect(hidden.isError).toBe(true)
    expect(hidden.body).toEqual({
      ok: false,
      code: "site_skill_not_found",
      message: "未找到系统站点技能：site-personal-mcp",
    })
    const 派发A = await callAndRespond(
      hA,
      "open_page",
      { system: "site-personal-mcp" },
      openPageData("https://site-personal-mcp.example.test/records", "个人站点"),
      metaFor(USER_A),
    )
    expect(派发A.reply.isError).toBe(false)
    expect(派发A.call.args).toEqual({ system: "site-personal-mcp" })

    // 作者（owner）：行被 readableAssetCondition 选中，但 personal 不可发布 ⇒ 记录不合法隔离，不回正文、不派发。
    const hOwner = await startHarness({ online: OWNER, env, deps: { siteSkills: source, siteSkillViewer: viewerFromDb } })
    expect((await callTool(hOwner.client, "list_systems", {}, metaFor(OWNER))).body).toEqual({
      ok: true,
      systems: [],
    })
    const ownerGet = await callTool(hOwner.client, "get_site_skill", { system: "site-personal-mcp" }, metaFor(OWNER))
    expect(ownerGet.isError).toBe(true)
    expect(ownerGet.body).toEqual({
      ok: false,
      code: "site_skill_invalid",
      message: "站点技能资产记录不合法",
    })
    const owner派发 = await callAndRespond(
      hOwner,
      "open_page",
      { system: "site-personal-mcp" },
      openPageData("https://site-personal-mcp.example.test/records", "个人站点"),
      metaFor(OWNER),
    )
    expect(owner派发.reply.isError).toBe(false)
    expect(owner派发.call.args).toEqual({ system: "site-personal-mcp" })
  })
})
