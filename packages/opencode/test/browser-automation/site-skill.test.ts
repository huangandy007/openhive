import { afterAll, afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import * as nodeFs from "node:fs"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { READ_FILL_TOOLS, isWriteTool } from "@opencode-ai/auth/browser-automation"
import type { AssetViewer } from "@opencode-ai/asset-service/readable-sql"
import { createBrowserMcpServer, type BrowserMcpDeps } from "@/server/openhive/browser-mcp-server"
import { BrowserHub } from "@/server/openhive/browser-relay"
import {
  SITE_SKILL_FIELDS,
  SITE_SKILL_MAX_BYTES,
  getSiteSkill,
  isValidSiteSkillId,
  listSystems,
  loadSiteSkillDocument,
  parseSiteSkill,
  siteSkillsDir,
} from "@/server/openhive/browser-site-skill"
import type { SiteSkillSource } from "@/server/openhive/browser-site-skill-source"

/**
 * 028 T013 · 系统技能与站点技能分发（FR-017 / FR-018）。
 *
 * 钉住：
 * 1. 站点 skill 从 `systemSkillsRoot(env)/browser-automation/sites/<id>.md` 读取，
 *    id 仅 `[a-z0-9_-]`；非法/空/穿越/缺失返回结构化失败且不读越界文件；
 * 2. frontmatter 固定 7 字段（id/name/entry_urls/page_fingerprint/auth_signals/forbidden/writes），
 *    正文自由；新增系统只加文件不改代码；
 * 3. 中继 MCP 只读工具 `list_systems` / `get_site_skill` 走同一身份门，返回结构化结果/错误；
 * 4. 仓库 `skills/browser-automation/` 的 SKILL.md 与试点站点文件结构、停下规则与固定短语。
 */

setDefaultTimeout(30_000)

const WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), "openhive-site-skill-ws-"))
const USER_A = "user-a"
const PROJECT = "project-1"
const SESSION_A = "ses_a"

const roots: string[] = []

afterAll(() => {
  rmSync(WORKSPACE_ROOT, { recursive: true, force: true })
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function 路径文本(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof URL) return value.pathname
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function siteContent(id: string, name: string, body = "## 字段语义对照\n\n正文自由"): string {
  return [
    "---",
    `id: ${id}`,
    `name: ${name}`,
    "entry_urls:",
    `  - https://${id}.example/records`,
    "page_fingerprint:",
    `  - 标题含「${name}」`,
    "auth_signals:",
    "  - 出现登录表单或验证码",
    "forbidden:",
    "  - 删除按钮",
    "writes:",
    "  - 按钮「保存」→ save_record",
    "---",
    "",
    body,
    "",
  ].join("\n")
}

function makeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "openhive-site-skill-root-"))
  const dir = join(root, "browser-automation", "sites")
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf8")
  roots.push(root)
  return root
}

const envFor = (root: string) => ({ OPENHIVE_SYSTEM_SKILLS_ROOT: root })

const MAIN_ROOT = makeRoot({
  "pilot-system.md": siteContent("pilot-system", "试点系统"),
  "second_system.md": siteContent("second_system", "第二系统"),
})
const MAIN_ENV = envFor(MAIN_ROOT)
const PILOT_CONTENT = readFileSync(
  join(MAIN_ROOT, "browser-automation", "sites", "pilot-system.md"),
  "utf8",
)

interface ToolReply {
  readonly isError: boolean
  readonly text: string
  readonly body: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseText(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<ToolReply> {
  const raw = await client.callTool({
    name,
    arguments: args,
    ...(meta === undefined ? {} : { _meta: meta }),
  })
  const content = (raw.content ?? []) as Array<Record<string, unknown>>
  const text = content.find((item) => item.type === "text")?.text
  const rawText = typeof text === "string" ? text : ""
  return { isError: raw.isError === true, text: rawText, body: parseText(rawText) }
}

function metaFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "openhive/user": USER_A,
    "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    "openhive/session": SESSION_A,
    ...overrides,
  }
}

interface Harness {
  readonly hub: BrowserHub
  readonly client: Client
  readonly server: ReturnType<typeof createBrowserMcpServer>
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
  env: Record<string, string | undefined> = MAIN_ENV,
  deps: Partial<BrowserMcpDeps> = {},
): Promise<Harness> {
  const hub = new BrowserHub({ authTimeoutMs: 1000, heartbeatTimeoutMs: 30_000, lastSeenWriteIntervalMs: 0 })
  const server = createBrowserMcpServer({ hub, workspaceRoot: WORKSPACE_ROOT, env, ...deps })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "site-skill-test", version: "0.0.0" })
  await client.connect(clientSide)
  const harness: Harness = { hub, client, server }
  started.push(harness)
  return harness
}

describe("028 T013 · 站点技能安全读取（FR-017）", () => {
  test("FR-017 读取目录来自 systemSkillsRoot(env)/browser-automation/sites", () => {
    expect(siteSkillsDir(MAIN_ENV)).toBe(join(MAIN_ROOT, "browser-automation", "sites"))
    expect(siteSkillsDir({ OPENHIVE_ASSETS_ROOT: "/assets" })).toContain(
      join("/assets", "system", "skills", "browser-automation", "sites"),
    )
  })

  test("FR-017 list_systems 列出可用系统（仅 id/name，按 id 排序），非 md/非法文件名/损坏文件被跳过", () => {
    const root = makeRoot({
      "zeta-system.md": siteContent("zeta-system", "末位系统"),
      "alpha-system.md": siteContent("alpha-system", "首位系统"),
      "Bad Name.md": siteContent("Bad Name", "非法文件名"),
      "notes.txt": "不是站点技能",
      "broken.md": "---\nid: broken\nname: 缺字段\n---\n\n缺 frontmatter 字段",
    })
    const result = listSystems(envFor(root))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.systems).toEqual([
      { id: "alpha-system", name: "首位系统" },
      { id: "zeta-system", name: "末位系统" },
    ])
  })

  test("FR-017 两份 fixture 系统加载正确原文（frontmatter + 正文一字不改）", () => {
    const pilot = getSiteSkill("pilot-system", MAIN_ENV)
    expect(pilot.ok).toBe(true)
    if (!pilot.ok) return
    expect(pilot.system).toBe("pilot-system")
    expect(pilot.content).toBe(PILOT_CONTENT)

    const second = getSiteSkill("second_system", MAIN_ENV)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.system).toBe("second_system")
    expect(second.content).toContain("id: second_system")
  })

  test("FR-017 新增系统只加文件不改代码（数据驱动）", () => {
    const root = makeRoot({ "pilot-system.md": siteContent("pilot-system", "试点系统") })
    const env = envFor(root)
    const before = listSystems(env)
    expect(before.ok && before.systems.map((item) => item.id)).toEqual(["pilot-system"])

    writeFileSync(
      join(root, "browser-automation", "sites", "new-system.md"),
      siteContent("new-system", "新系统"),
      "utf8",
    )
    const after = listSystems(env)
    expect(after.ok && after.systems.map((item) => item.id)).toEqual(["new-system", "pilot-system"])
    const loaded = getSiteSkill("new-system", env)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) expect(loaded.content).toContain("name: 新系统")
  })

  test("FR-017 非法 id / 空 / 穿越 / 绝对路径一律 bad_input，且不读取目录外文件", () => {
    const root = makeRoot({ "pilot-system.md": siteContent("pilot-system", "试点系统") })
    writeFileSync(join(root, "secret.md"), "TOP-SECRET-OUTSIDE", "utf8")
    writeFileSync(join(root, "browser-automation", "secret.md"), "SECRET-SIBLING", "utf8")
    const env = envFor(root)
    const invalid: Array<unknown> = [
      "",
      "   ",
      ".",
      "..",
      "../secret",
      "../../etc/passwd",
      "pilot-system/../secret",
      "pilot-system/../../secret",
      "a/b",
      "a\\b",
      "pilot-system.md",
      "Pilot-System",
      "pilot system",
      "pilot.system",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "系统",
      undefined,
      123,
      null,
    ]
    for (const id of invalid) {
      expect(isValidSiteSkillId(id)).toBe(false)
      const result = getSiteSkill(id, env)
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe("bad_input")
      expect(result.message.length).toBeGreaterThan(0)
    }
    expect(getSiteSkill("pilot-system", env).ok).toBe(true)
  })

  test("FR-017 合法但未知 id / 目录缺失 → site_skill_not_found（不抛异常）", () => {
    const unknown = getSiteSkill("not-exists", MAIN_ENV)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.code).toBe("site_skill_not_found")
      expect(unknown.message).toContain("not-exists")
    }

    const emptyRoot = mkdtempSync(join(tmpdir(), "openhive-site-skill-missing-"))
    roots.push(emptyRoot)
    const missingDir = listSystems(envFor(emptyRoot))
    expect(missingDir.ok).toBe(true)
    if (missingDir.ok) expect(missingDir.systems).toEqual([])
    const missingFile = getSiteSkill("pilot-system", envFor(emptyRoot))
    expect(missingFile.ok).toBe(false)
    if (!missingFile.ok) expect(missingFile.code).toBe("site_skill_not_found")
  })

  test("FR-017 frontmatter 固定字段校验：缺字段/类型错/id 不一致/未知字段/畸形 YAML → site_skill_invalid", () => {
    const fieldFamilies: Array<[string, string]> = [
      ["missing-field", "---\nid: {id}\nname: 名字\nentry_urls:\n  - https://x\nauth_signals:\n  - 登录\nforbidden:\n  - 删除\n---\n\n正文"],
      ["non-list", "---\nid: {id}\nname: 名字\nentry_urls: https://x\npage_fingerprint:\n  - 标题\nauth_signals:\n  - 登录\nforbidden:\n  - 删除\nwrites:\n  - 保存\n---\n\n正文"],
      ["bad-list-item", "---\nid: {id}\nname: 名字\nentry_urls:\n  - https://x\npage_fingerprint:\n  - 标题\nauth_signals:\n  - 登录\nforbidden:\n  - \"\"\nwrites:\n  - 保存\n---\n\n正文"],
      ["id-mismatch", "---\nid: other-id\nname: 名字\nentry_urls:\n  - https://x\npage_fingerprint:\n  - 标题\nauth_signals:\n  - 登录\nforbidden:\n  - 删除\nwrites:\n  - 保存\n---\n\n正文"],
      ["unknown-field", "---\nid: {id}\nname: 名字\nextra: 多余\nentry_urls:\n  - https://x\npage_fingerprint:\n  - 标题\nauth_signals:\n  - 登录\nforbidden:\n  - 删除\nwrites:\n  - 保存\n---\n\n正文"],
      ["malformed-yaml", "---\nid: {id}\nname: [坏\n---\n\n正文"],
      ["no-frontmatter", "# 只有正文\n\n没有 frontmatter"],
    ]
    for (const [name, template] of fieldFamilies) {
      const id = "case-" + name
      const root = makeRoot({ [`${id}.md`]: template.replaceAll("{id}", id) })
      const result = getSiteSkill(id, envFor(root))
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe("site_skill_invalid")
      expect(result.message.length).toBeGreaterThan(0)

      const parsed = parseSiteSkill(template.replaceAll("{id}", id), id)
      expect(parsed.ok).toBe(false)
    }
  })

  test("FR-017 frontmatter 固定字段解析成功：7 字段齐全且正文自由（含空列表允许）", () => {
    const content = [
      "---",
      "id: parsed-system",
      "name: 解析系统",
      "entry_urls:",
      "  - https://parsed.example/",
      "page_fingerprint:",
      "  - 标题含「解析」",
      "auth_signals: []",
      "forbidden: []",
      "writes:",
      "  - 按钮「保存」",
      "---",
      "",
      "任意正文，原样保留。",
      "",
    ].join("\n")
    const parsed = parseSiteSkill(content, "parsed-system")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(Object.keys(parsed.skill).sort()).toEqual([...SITE_SKILL_FIELDS].sort())
    expect(parsed.skill.entry_urls).toEqual(["https://parsed.example/"])
    expect(parsed.skill.auth_signals).toEqual([])
    expect(parsed.body).toContain("任意正文，原样保留。")
  })
})

function siteContentOfBytes(id: string, name: string, bytes: number): string {
  const base = siteContent(id, name, "")
  const padding = bytes - Buffer.byteLength(base, "utf8")
  if (padding < 0) throw new Error(`基准内容已超过目标字节数：${bytes}`)
  return base + "a".repeat(padding)
}

describe("029 T003 · 站点技能大小上限与唯一校验规则（FR-002 / FR-004）", () => {
  test("FR-002 entry_urls 仅允许 http/https URL；其余列表字段仍允许空数组（沿用现有规则）", () => {
    const accepted = parseSiteSkill(
      siteContent("urls-ok", "合法 URL").replace(
        "  - https://urls-ok.example/records",
        "  - http://urls-ok.example/records\n  - HTTPS://URLS-OK.EXAMPLE/records",
      ),
      "urls-ok",
    )
    expect(accepted.ok).toBe(true)
    if (accepted.ok) {
      expect(accepted.skill.entry_urls).toEqual([
        "http://urls-ok.example/records",
        "HTTPS://URLS-OK.EXAMPLE/records",
      ])
    }

    for (const badUrl of ["ftp://urls.example/file", "javascript:alert(1)", "file:///etc/passwd", "not-a-url", "//urls.example/x"]) {
      const rejected = parseSiteSkill(
        siteContent("urls-bad", "非法 URL").replace("  - https://urls-bad.example/records", `  - ${badUrl}`),
        "urls-bad",
      )
      expect(rejected.ok, `应拒绝 ${badUrl}`).toBe(false)
      if (!rejected.ok) {
        expect(rejected.code).toBe("site_skill_invalid")
        expect(rejected.message).toContain("http/https")
      }
    }

    const emptyLists = [
      "---",
      "id: urls-empty",
      "name: 空列表系统",
      "entry_urls: []",
      "page_fingerprint: []",
      "auth_signals: []",
      "forbidden: []",
      "writes: []",
      "---",
      "",
      "空列表字段沿用现有 parseSiteSkill 语义。",
      "",
    ].join("\n")
    const parsed = parseSiteSkill(emptyLists, "urls-empty")
    expect(parsed.ok).toBe(true)
  })

  test("FR-002/FR-004 上限内非法 frontmatter 仍由 parseSiteSkill 拒绝，超 64KiB 一律拒绝", () => {
    const unknownField = siteContent("bad-frontmatter", "非法", "正文").replace(
      "writes:",
      "extra: 多余\nwrites:",
    )
    const rejectedUnknown = parseSiteSkill(unknownField, "bad-frontmatter")
    expect(rejectedUnknown.ok).toBe(false)
    if (!rejectedUnknown.ok) {
      expect(rejectedUnknown.code).toBe("site_skill_invalid")
      expect(rejectedUnknown.message).toContain("未知字段")
    }

    const missingField = siteContent("missing-field", "缺字段", "正文").replace("forbidden:\n  - 删除按钮\n", "")
    const rejectedMissing = parseSiteSkill(missingField, "missing-field")
    expect(rejectedMissing.ok).toBe(false)
    if (!rejectedMissing.ok) {
      expect(rejectedMissing.code).toBe("site_skill_invalid")
      expect(rejectedMissing.message).toContain("缺少字段")
    }

    const badId = siteContent("合法id", "非法 id", "正文")
    const rejectedId = parseSiteSkill(badId)
    expect(rejectedId.ok).toBe(false)
    if (!rejectedId.ok) {
      expect(rejectedId.code).toBe("site_skill_invalid")
    }

    const over = siteContentOfBytes("too-big-frontmatter", "超限系统", SITE_SKILL_MAX_BYTES + 1)
    const rejectedOver = parseSiteSkill(over, "too-big-frontmatter")
    expect(rejectedOver.ok).toBe(false)
    if (!rejectedOver.ok) {
      expect(rejectedOver.code).toBe("site_skill_invalid")
      expect(rejectedOver.message).toContain("大小上限")
    }
  })

  test("FR-004 上限常量为 64KiB：恰好 64KiB 接受，多 1 字节拒绝", () => {
    expect(SITE_SKILL_MAX_BYTES).toBe(64 * 1024)

    const exact = siteContentOfBytes("limit-exact", "边界系统", SITE_SKILL_MAX_BYTES)
    expect(Buffer.byteLength(exact, "utf8")).toBe(SITE_SKILL_MAX_BYTES)
    const accepted = parseSiteSkill(exact, "limit-exact")
    expect(accepted.ok).toBe(true)
    if (accepted.ok) expect(accepted.skill.id).toBe("limit-exact")

    const over = siteContentOfBytes("limit-over", "边界系统", SITE_SKILL_MAX_BYTES + 1)
    expect(Buffer.byteLength(over, "utf8")).toBe(SITE_SKILL_MAX_BYTES + 1)
    const rejected = parseSiteSkill(over, "limit-over")
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.code).toBe("site_skill_invalid")
      expect(rejected.message).toContain("大小上限")
    }
  })

  test("FR-004 上限按 UTF-8 字节而非字符数：中文正文超限但字符数未超也必须拒绝", () => {
    const base = siteContent("multi-byte", "多字节系统", "")
    const baseBytes = Buffer.byteLength(base, "utf8")
    const content = base + "中".repeat(Math.ceil((SITE_SKILL_MAX_BYTES - baseBytes + 2) / 3))
    expect(content.length).toBeLessThan(SITE_SKILL_MAX_BYTES)
    expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(SITE_SKILL_MAX_BYTES)

    const parsed = parseSiteSkill(content, "multi-byte")
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.code).toBe("site_skill_invalid")
      expect(parsed.message).toContain("大小上限")
    }
  })

  test("FR-004 读取链路统一受上限约束：getSiteSkill / loadSiteSkillDocument / listSystems", () => {
    const root = makeRoot({
      "within.md": siteContentOfBytes("within", "上限内系统", SITE_SKILL_MAX_BYTES),
      "over.md": siteContentOfBytes("over", "超限系统", SITE_SKILL_MAX_BYTES + 1),
    })
    const env = envFor(root)

    expect(getSiteSkill("within", env).ok).toBe(true)
    const overGet = getSiteSkill("over", env)
    expect(overGet.ok).toBe(false)
    if (!overGet.ok) {
      expect(overGet.code).toBe("site_skill_invalid")
      expect(overGet.message).toContain("大小上限")
    }

    const overDocument = loadSiteSkillDocument("over", env)
    expect(overDocument.ok).toBe(false)
    if (!overDocument.ok) expect(overDocument.code).toBe("site_skill_invalid")

    const listed = listSystems(env)
    expect(listed.ok).toBe(true)
    if (listed.ok) expect(listed.systems.map((item) => item.id)).toEqual(["within"])
  })

  test("I2：legacy 读取超 64KiB 先按大小拒绝，不 readFileSync 读整份内容", () => {
    const root = makeRoot({
      "oversized.md": siteContentOfBytes("oversized", "超限系统", SITE_SKILL_MAX_BYTES + 1),
    })
    const file = join(root, "browser-automation", "sites", "oversized.md")
    const spy = spyOn(nodeFs, "readFileSync")
    try {
      const result = getSiteSkill("oversized", envFor(root))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe("site_skill_invalid")
        expect(result.message).toContain("超过大小上限")
        expect(result.message).not.toContain(String(SITE_SKILL_MAX_BYTES + 1))
      }
      expect(spy.mock.calls.some((args) => 路径文本(args[0]) === file)).toBe(false)
      expect(spy.mock.calls.some((args) => 路径文本(args[0]).includes("oversized.md"))).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("028 T013 · 中继 MCP 只读工具 list_systems / get_site_skill（FR-017 / FR-018）", () => {
  test("FR-017 tools/list 包含 list_systems 与 get_site_skill，均在 READ_FILL_TOOLS 且不是写工具", async () => {
    const h = await startHarness()
    const tools = (await h.client.listTools()).tools
    const names = tools.map((tool) => tool.name)
    expect(names.includes("list_systems")).toBe(true)
    expect(names.includes("get_site_skill")).toBe(true)

    const readFillTools = names.filter((name) => !isWriteTool(name)).sort()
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
    for (const name of ["list_systems", "get_site_skill"]) {
      expect((READ_FILL_TOOLS as readonly string[]).includes(name)).toBe(true)
      expect(isWriteTool(name)).toBe(false)
      const tool = tools.find((item) => item.name === name)
      expect(tool).toBeDefined()
      expect((tool?.description ?? "").length).toBeGreaterThan(0)
    }
    const getTool = tools.find((item) => item.name === "get_site_skill")
    const schema = (getTool?.inputSchema ?? {}) as Record<string, unknown>
    expect(schema.required).toEqual(["system"])
  })

  test("FR-017 list_systems/get_site_skill 本地只读直接成功，不需要在线桥，返回结构化结果", async () => {
    const h = await startHarness()
    const listed = await callTool(h.client, "list_systems", {}, metaFor())
    expect(listed.isError).toBe(false)
    expect(listed.body).toEqual({
      ok: true,
      systems: [
        { id: "pilot-system", name: "试点系统" },
        { id: "second_system", name: "第二系统" },
      ],
    })

    const skill = await callTool(h.client, "get_site_skill", { system: "pilot-system" }, metaFor())
    expect(skill.isError).toBe(false)
    expect(skill.body).toEqual({ ok: true, system: "pilot-system", content: PILOT_CONTENT })
  })

  test("FR-017 get_site_skill 返回原文（含 YAML frontmatter），失败返回结构化错误码", async () => {
    const h = await startHarness()
    const skill = await callTool(h.client, "get_site_skill", { system: "second_system" }, metaFor())
    expect(skill.isError).toBe(false)
    expect(String(skill.body.content).startsWith("---\nid: second_system\n")).toBe(true)

    const missing = await callTool(h.client, "get_site_skill", { system: "unknown-system" }, metaFor())
    expect(missing.isError).toBe(true)
    expect(missing.body).toMatchObject({ ok: false, code: "site_skill_not_found" })

    const traversal = await callTool(h.client, "get_site_skill", { system: "../secret" }, metaFor())
    expect(traversal.isError).toBe(true)
    expect(traversal.body).toMatchObject({ ok: false, code: "bad_input" })
  })

  test("FR-017 参数形状校验：缺 system / 未知字段 / 非字符串 / list_systems 带参数 → bad_input", async () => {
    const h = await startHarness()
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["get_site_skill", {}],
      ["get_site_skill", { system: "" }],
      ["get_site_skill", { system: 123 }],
      ["get_site_skill", { system: "pilot-system", extra: 1 }],
      ["list_systems", { extra: 1 }],
    ]
    for (const [name, args] of invalid) {
      const reply = await callTool(h.client, name, args, metaFor())
      expect(reply.isError).toBe(true)
      expect(reply.body).toMatchObject({ ok: false, code: "bad_input" })
    }
  })

  test("FR-017 身份门同样适用：缺 _meta / 目录越界 / 缺会话均结构化拒绝，不读磁盘", async () => {
    const h = await startHarness()
    const noMeta = await callTool(h.client, "list_systems", {})
    expect(noMeta.isError).toBe(true)
    expect(noMeta.body).toMatchObject({ ok: false, code: "identity_required" })

    const escape = await callTool(
      h.client,
      "get_site_skill",
      { system: "pilot-system" },
      metaFor({ "openhive/directory": join(WORKSPACE_ROOT, "user-b", PROJECT) }),
    )
    expect(escape.isError).toBe(true)
    expect(escape.body).toMatchObject({ ok: false, code: "identity_required" })

    const noSession = await callTool(h.client, "get_site_skill", { system: "pilot-system" }, {
      "openhive/user": USER_A,
      "openhive/directory": join(WORKSPACE_ROOT, USER_A, PROJECT),
    })
    expect(noSession.isError).toBe(true)
    expect(noSession.body).toMatchObject({ ok: false, code: "session_mismatch" })
  })

  test("FR-017 站点文件 frontmatter 损坏 → site_skill_invalid；list_systems 仍可用", async () => {
    const root = makeRoot({
      "pilot-system.md": siteContent("pilot-system", "试点系统"),
      "broken.md": "---\nid: broken\nname: 缺字段\n---\n\n正文",
    })
    const h = await startHarness(envFor(root))
    const broken = await callTool(h.client, "get_site_skill", { system: "broken" }, metaFor())
    expect(broken.isError).toBe(true)
    expect(broken.body).toMatchObject({ ok: false, code: "site_skill_invalid" })

    const listed = await callTool(h.client, "list_systems", {}, metaFor())
    expect(listed.isError).toBe(false)
    expect(listed.body).toEqual({ ok: true, systems: [{ id: "pilot-system", name: "试点系统" }] })
  })
})

describe("028 T013 · 仓库系统技能与试点 site skill 文件（FR-017 / FR-018）", () => {
  const SKILLS_ROOT = resolve(import.meta.dir, "../../../../skills")
  const SKILL_DIR = join(SKILLS_ROOT, "browser-automation")

  test("FR-017 SKILL.md：frontmatter 正确，含加载指引/工具分档/认证暂停/停下不重试/汇报固定短语", () => {
    const skill = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8")
    expect(/^---\r?\n/.test(skill)).toBe(true)
    expect(/^name:\s*browser-automation\s*$/m.test(skill)).toBe(true)
    expect(/^description:\s*\S/m.test(skill)).toBe(true)

    const required = [
      "list_systems",
      "get_site_skill",
      "open_page",
      "read_page",
      "read_table",
      "fill_field",
      "click_navigation",
      "screenshot",
      "submit_form",
      "save_record",
      "delete_record",
      "click_write_button",
      "写前确认卡",
      "确认提交",
      "拒绝",
      "auth_required",
      "暂停",
      "本人完成",
      "不代填",
      "不绕过",
      "page_mismatch",
      "element_not_found",
      "result_mismatch",
      "停下并报告",
      "不自动重试",
      "不得猜测",
      "做了什么 + 结果是什么",
    ]
    for (const phrase of required) {
      expect(skill.includes(phrase)).toBe(true)
    }
  })

  test("FR-017/FR-018 试点 site skill：7 字段齐全非空，含字段对照/流程/禁止/降级，无坐标或脆弱选择器", () => {
    const path = join(SKILL_DIR, "sites", "pilot-system.md")
    const content = readFileSync(path, "utf8")
    const loaded = getSiteSkill("pilot-system", { OPENHIVE_SYSTEM_SKILLS_ROOT: SKILLS_ROOT })
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.content).toBe(content)

    const parsed = parseSiteSkill(content, "pilot-system")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.skill.id).toBe("pilot-system")
    expect(parsed.skill.name.length).toBeGreaterThan(0)
    for (const field of SITE_SKILL_FIELDS) {
      expect(content.includes(`${field}:`)).toBe(true)
    }
    for (const field of ["entry_urls", "page_fingerprint", "auth_signals", "forbidden", "writes"] as const) {
      expect(parsed.skill[field].length).toBeGreaterThan(0)
    }
    // 试点技能的 auth_signals 为具体短信号（可被桥侧解析命中），且 forbidden 不得与 writes 矛盾。
    expect(parsed.skill.auth_signals.some((item) => item.includes("动态口令"))).toBe(true)
    expect(parsed.skill.auth_signals.some((item) => item.includes("页面出现"))).toBe(false)
    expect(parsed.skill.writes.some((item) => item.includes("delete_record"))).toBe(true)
    expect(parsed.skill.forbidden.some((item) => item.includes("删除类按钮"))).toBe(false)
    expect(parsed.skill.forbidden.some((item) => item.includes("批量删除"))).toBe(true)

    const body = parsed.body
    for (const phrase of [
      "字段语义对照",
      "常见操作流程",
      "禁止事项",
      "降级",
      "停下并报告",
      "page_mismatch",
      "element_not_found",
      "result_mismatch",
      "auth_required",
      "写前确认卡",
    ]) {
      expect(body.includes(phrase)).toBe(true)
    }
    expect(content).not.toMatch(/xpath\s*=|css\s*=|querySelector|getElementById|\(\s*\d+\s*,\s*\d+\s*\)/i)
  })
})

describe("029 T012 · 站点技能读者解析与可见性接线（FR-015）", () => {
  test("FR-015 list_systems/get_site_skill 按可信 identity.userId 解析 viewer，不采信请求自带的部门字段，且两工具共用同一 viewer", async () => {
    const seen: AssetViewer[] = []
    const source: SiteSkillSource = {
      async listSystems(viewer) {
        seen.push(viewer)
        return { ok: true, systems: [{ id: "site-by-viewer", name: `部门：${viewer.department}` }] }
      },
      async getSiteSkill(viewer, system) {
        seen.push(viewer)
        if (system !== "site-by-viewer") {
          return { ok: false, code: "site_skill_not_found", message: `未找到系统站点技能：${String(system)}` }
        }
        return { ok: true, system: "site-by-viewer", content: `正文:${viewer.userId}:${viewer.department}` }
      },
      async loadSiteSkillDocument(viewer, system) {
        seen.push(viewer)
        return { ok: false, code: "site_skill_not_found", message: `未找到系统站点技能：${String(system)}` }
      },
    }
    const h = await startHarness(MAIN_ENV, {
      siteSkills: source,
      siteSkillViewer: (userId) => ({ userId, department: "经侦支队" }),
    })

    const trusted = "user-trusted"
    const metaWithSpoof = metaFor({
      "openhive/user": trusted,
      "openhive/directory": join(WORKSPACE_ROOT, trusted, PROJECT),
      // 请求里自带部门字段：不得被当作 viewer 的部门采信。
      "openhive/department": "刑侦支队",
      "openhive/dept": "刑侦支队",
    })
    const listed = await callTool(h.client, "list_systems", {}, metaWithSpoof)
    expect(listed.isError).toBe(false)
    expect(listed.body).toEqual({ ok: true, systems: [{ id: "site-by-viewer", name: "部门：经侦支队" }] })
    expect(seen[0]).toEqual({ userId: trusted, department: "经侦支队" })

    const got = await callTool(h.client, "get_site_skill", { system: "site-by-viewer" }, metaWithSpoof)
    expect(got.isError).toBe(false)
    expect(got.body).toEqual({
      ok: true,
      system: "site-by-viewer",
      content: `正文:${trusted}:经侦支队`,
    })
    expect(seen[1]).toEqual({ userId: trusted, department: "经侦支队" })

    // 未授权/不存在仍由同一 resolver 给统一错误，MCP 层不补第二套判定。
    const missing = await callTool(h.client, "get_site_skill", { system: "site-hidden" }, metaWithSpoof)
    expect(missing.isError).toBe(true)
    expect(missing.body).toEqual({
      ok: false,
      code: "site_skill_not_found",
      message: "未找到系统站点技能：site-hidden",
    })
    expect(seen[2]).toEqual({ userId: trusted, department: "经侦支队" })
  })
})
