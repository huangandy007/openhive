import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { projectDirectory, workspaceRoot } from "@opencode-ai/auth/workspace"
import { userDatabasePath } from "@opencode-ai/core/database/router"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"
import { charLength, serializeEntry } from "../../src/personal-memory/frontmatter"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import type { Entry } from "../../src/personal-memory/types"
import { testEffect } from "../lib/effect"

/**
 * 027 · T016（US10）整理 / 体检 / 工作足迹 HTTP 契约。
 *
 * 客户端契约一律写死字面量（不 import 生产 PATH，`#003-05`）；夹具直写沙箱文件 +
 * 生产 PG 种子；身份走真应用层 Cookie。
 */

const test = testEffect(Layer.empty)
const it = test.live
const SECRET = "u0s1w2o3r4k5f6o7o8t9p0r1i2n3t4m5e6"

const 整理用户: TokenSubject = { id: "u-pm-us10-tidy", policeNo: "971001", name: "整理民警", isAdmin: false }
const 检查用户: TokenSubject = { id: "u-pm-us10-checkup", policeNo: "971002", name: "体检民警", isAdmin: false }
const 干净用户: TokenSubject = { id: "u-pm-us10-clean", policeNo: "971003", name: "干净民警", isAdmin: false }
const 空用户: TokenSubject = { id: "u-pm-us10-empty", policeNo: "971004", name: "空民警", isAdmin: false }
const 损坏用户: TokenSubject = { id: "u-pm-us10-corrupt", policeNo: "971005", name: "损坏民警", isAdmin: false }
const 足迹用户: TokenSubject = { id: "u-pm-us10-foot", policeNo: "971006", name: "足迹民警", isAdmin: false }
const 足迹他人: TokenSubject = { id: "u-pm-us10-foot-other", policeNo: "971007", name: "他人足迹民警", isAdmin: false }
const 足迹来源用户: TokenSubject = {
  id: "u-pm-us10-foot-src",
  policeNo: "971008",
  name: "足迹来源民警",
  isAdmin: false,
}
const 足迹共享属主: TokenSubject = {
  id: "u-pm-us10-foot-owner",
  policeNo: "971009",
  name: "共享属主民警",
  isAdmin: false,
}
const 足迹共享成员: TokenSubject = {
  id: "u-pm-us10-foot-member",
  policeNo: "971010",
  name: "共享成员民警",
  isAdmin: false,
}
const 足迹路径用户: TokenSubject = {
  id: "u-pm-us10-foot-trav",
  policeNo: "971011",
  name: "路径民警",
  isAdmin: false,
}
const 足迹归档用户: TokenSubject = {
  id: "u-pm-us10-foot-arch",
  policeNo: "971012",
  name: "归档足迹民警",
  isAdmin: false,
}
const 足迹边界数量用户: TokenSubject = {
  id: "u-pm-us10-foot-count",
  policeNo: "971013",
  name: "边界数量民警",
  isAdmin: false,
}
const 足迹边界深度用户: TokenSubject = {
  id: "u-pm-us10-foot-depth",
  policeNo: "971014",
  name: "边界深度民警",
  isAdmin: false,
}

const 路径 = {
  tidy: "/openhive/personal-memory/tidy/suggest",
  checkup: "/openhive/personal-memory/checkup",
  footprint: "/openhive/personal-memory/footprint",
  preferences: "/openhive/preferences",
} as const

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-pm-us10-"))
const 数据根 = join(沙箱根, "data")
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreDataRoot = restorePoint({ OPENHIVE_DATA_ROOT: 数据根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

afterAll(restoreWs)
afterAll(restoreDataRoot)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(restoreWorker)

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

const 根 = workspaceRoot(process.env)

const OPEN: Record<string, string | undefined> = {
  OPENHIVE_REQUIRE_USER_ID: "1",
  AUTH_JWT_SECRET: SECRET,
  OPENHIVE_WORKSPACE_ROOT: 沙箱根,
}

function realApp(env: Record<string, string | undefined>) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
    { disableLogger: true },
  ).handler
  return (url: string, init?: RequestInit) =>
    Effect.promise(() =>
      Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)),
    )
}

const openApp = realApp(OPEN)
const token = (subject: TokenSubject) => Effect.promise(() => signToken(subject, SECRET))

const 发 = (subject: TokenSubject | null, url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const headers = new Headers(init.headers)
    if (subject) headers.set("Cookie", `${UserIdentity.COOKIE_NAME}=${yield* token(subject)}`)
    return yield* openApp(url, { ...init, headers })
  })

const 读回 = <T>(响应: Response) => Effect.promise(() => 响应.json() as Promise<T>)

const 发JSON = (subject: TokenSubject | null, url: string, method: string, body?: unknown) =>
  发(subject, url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const 审计数 = (userId: string) =>
  Effect.promise(async () => {
    const rows = await pg!.db.execute(
      sql`select count(*)::int as n from auth.audit_event where actor_id = ${userId}`,
    )
    return rows[0].n
  })

/* -------------------------------------------------------------------------- */
/* 夹具                                                                        */
/* -------------------------------------------------------------------------- */

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function isoNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
}

function dateStr(ms: number): string {
  const date = new Date(ms)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

function monthStr(ms: number): string {
  const date = new Date(ms)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`
}

function entryId(tag: string, n: number): string {
  const prefix = tag.slice(0, 4)
  return `pm_${prefix}${String(n).padStart(12 - prefix.length, "0")}`
}

const RECENT = isoNow()
const STALE = "2020-01-01T00:00:00Z"

function baseEntry(id: string, overrides: Partial<Entry> = {}): Entry {
  return {
    id,
    kind: "preference",
    scope: "global",
    status: "active",
    title: `条目${id.slice(-4)}`,
    body: `正文${id.slice(-4)}。`,
    source: { type: "conversation", ref: "ses_us10" },
    confidence: "CONFIRMED",
    confirmed_by: "user",
    confirmed_at: RECENT,
    created_at: RECENT,
    updated_at: RECENT,
    supersedes: null,
    superseded_by: null,
    review_at: null,
    ...overrides,
  }
}

function writeEntry(userId: string, entry: Entry): void {
  const path = entryPath(根, userId, entry.kind, entry.id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, serializeEntry(entry), "utf8")
}

function writeRaw(userId: string, kind: Entry["kind"], id: string, content: string): void {
  const path = entryPath(根, userId, kind, id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, "utf8")
}

function rawEntry(id: string, scope: string, sourceBlock: string): string {
  return [
    "---",
    `id: ${id}`,
    "kind: preference",
    `scope: ${scope}`,
    "status: active",
    `title: 原始条目${id}`,
    ...sourceBlock.split("\n"),
    "confidence: CONFIRMED",
    "confirmed_by: user",
    `confirmed_at: ${RECENT}`,
    `created_at: ${RECENT}`,
    `updated_at: ${RECENT}`,
    "supersedes: null",
    "superseded_by: null",
    "review_at: null",
    "---",
    "原始正文。",
    "",
  ].join("\n")
}

function snapshot(dir: string): Record<string, string> {
  const output: Record<string, string> = {}
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = join(current, name)
      if (statSync(full).isDirectory()) walk(full)
      else output[full] = readFileSync(full, "utf8")
    }
  }
  walk(dir)
  return output
}

const 整理条目ID = {
  mergeLeft: entryId("tidy", 1),
  mergeRight: entryId("tidy", 2),
  downgrade: entryId("tidy", 3),
  stale: entryId("tidy", 4),
  contradictionA: entryId("tidy", 5),
  contradictionB: entryId("tidy", 6),
} as const

function setupTidyFixture(): void {
  const entries: Entry[] = [
    baseEntry(整理条目ID.mergeLeft, {
      title: "回复先给结论",
      body: "回答问题时先给结论，再列依据。",
    }),
    baseEntry(整理条目ID.mergeRight, {
      title: "回复先给结论。",
      body: "回答问题时先给结论，再补充依据。",
    }),
    baseEntry(整理条目ID.downgrade, {
      kind: "conduct",
      source: { type: "project", ref: "proj-us10-tidy" },
      title: "项目内先看目录",
      body: "操作项目时先看目录结构。",
    }),
    baseEntry(整理条目ID.stale, {
      kind: "habit",
      title: "旧习惯",
      body: "以前的工作习惯。",
      created_at: STALE,
      updated_at: STALE,
      confirmed_at: STALE,
    }),
    baseEntry(整理条目ID.contradictionA, {
      title: "回复使用表格",
      body: "回答问题时使用表格呈现。",
    }),
    baseEntry(整理条目ID.contradictionB, {
      title: "回复使用表格",
      body: "回答问题时不要使用表格呈现。",
    }),
  ]
  for (const entry of entries) writeEntry(整理用户.id, entry)
}

const 检查条目ID = {
  broken: entryId("chk", 1),
  duplicate: entryId("chk", 2),
  archived: entryId("chk", 3),
  invalidScenario: entryId("inv", 1),
  missingSource: entryId("mis", 1),
  clean: entryId("cln", 1),
} as const

const 归档项目ID = "proj-us10-arch"

function checkupRuleIds(): string[] {
  const ids = [检查条目ID.broken, 检查条目ID.duplicate]
  for (let i = 4; i <= 32; i++) ids.push(entryId("chk", i))
  return ids.sort()
}

function setupCheckupFixture(): void {
  writeEntry(
    检查用户.id,
    baseEntry(检查条目ID.broken, {
      title: "重复标题",
      supersedes: "pm_missing00000",
    }),
  )
  writeEntry(检查用户.id, baseEntry(检查条目ID.duplicate, { title: "重复标题" }))
  writeEntry(
    检查用户.id,
    baseEntry(检查条目ID.archived, {
      kind: "knowledge",
      scope: `project:${归档项目ID}`,
      title: "归档项目知识",
    }),
  )
  for (let i = 4; i <= 32; i++) {
    writeEntry(
      检查用户.id,
      baseEntry(entryId("chk", i), { title: `常驻规则${i}`, body: `规则正文${i}。` }),
    )
  }
  writeRaw(
    检查用户.id,
    "preference",
    检查条目ID.invalidScenario,
    rawEntry(
      检查条目ID.invalidScenario,
      "scenario:unknown_tag",
      "source:\n  type: conversation\n  ref: ses_bad_scope",
    ),
  )
  writeRaw(
    检查用户.id,
    "preference",
    检查条目ID.missingSource,
    rawEntry(检查条目ID.missingSource, "global", 'source:\n  type: conversation\n  ref: ""'),
  )
}

function setupCleanFixture(): void {
  writeEntry(干净用户.id, baseEntry(检查条目ID.clean, { title: "干净条目" }))
}

const 足迹项目 = {
  priv: "p-us10-priv",
  shared: "p-us10-shared",
  old: "p-us10-old",
  other: "p-us10-other",
} as const

function footprintSeed() {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  return {
    year,
    month,
    privJoined: Date.UTC(year, month, 1, 1, 0, 0),
    sharedJoined: Date.UTC(year, month, 1, 2, 0, 0),
    otherJoined: Date.UTC(year, month, 1, 3, 0, 0),
    oldJoined: Date.UTC(year - 2, 5, 10, 0, 0, 0),
  }
}

const 足迹种子时间 = footprintSeed()

const 足迹来源项目 = {
  id: "p-us10-src",
  name: "星河来源秘密项目",
} as const

function footprintSourceSeed() {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  return {
    joined: Date.UTC(year, month, 1, 0, 30, 0),
    sessionA: Date.UTC(year, month, 2, 1, 0, 0),
    sessionB: Date.UTC(year, month, 3, 2, 0, 0),
    docAt: Date.UTC(year, month, 4, 3, 0, 0),
    rangeStart: `${year}-${pad2(month + 1)}-01`,
    rangeEnd: `${year}-${pad2(month + 1)}-04`,
    month: `${year}-${pad2(month + 1)}`,
  }
}

const 足迹来源时间 = footprintSourceSeed()

const 足迹共享项目 = {
  id: "p-us10-team-shared",
  name: "协作共享专案名称",
} as const
const 足迹路径项目ID = "../escape"
const 足迹归档项目ID = "p-us10-arch-foot"
const 足迹边界数量项目ID = "p-us10-bound-count"
const 足迹边界深度项目ID = "p-us10-bound-depth"

function edgeTiming(joinedDay: number, docDay: number) {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const monthText = `${year}-${pad2(month + 1)}`
  return {
    joined: Date.UTC(year, month, joinedDay, 4, 0, 0),
    docAt: Date.UTC(year, month, docDay, 5, 0, 0),
    month: monthText,
    rangeStart: `${monthText}-${pad2(joinedDay)}`,
    rangeEnd: `${monthText}-${pad2(docDay)}`,
  }
}

const 足迹边界时间 = edgeTiming(1, 2)
const 足迹边界单日时间 = edgeTiming(1, 1)

async function seedFootprintPg(): Promise<void> {
  const memberships: Array<{
    projectId: string
    userId: string
    joinedMs: number
    role?: "owner" | "member"
  }> = [
    { projectId: 足迹项目.priv, userId: 足迹用户.id, joinedMs: 足迹种子时间.privJoined },
    { projectId: 足迹项目.shared, userId: 足迹用户.id, joinedMs: 足迹种子时间.sharedJoined },
    { projectId: 足迹项目.old, userId: 足迹用户.id, joinedMs: 足迹种子时间.oldJoined },
    { projectId: 足迹项目.other, userId: 足迹他人.id, joinedMs: 足迹种子时间.otherJoined },
    { projectId: 足迹来源项目.id, userId: 足迹来源用户.id, joinedMs: 足迹来源时间.joined },
    {
      projectId: 足迹共享项目.id,
      userId: 足迹共享属主.id,
      joinedMs: 足迹边界时间.joined,
      role: "owner",
    },
    {
      projectId: 足迹共享项目.id,
      userId: 足迹共享成员.id,
      joinedMs: 足迹边界时间.joined,
      role: "member",
    },
    {
      projectId: 足迹路径项目ID,
      userId: 足迹路径用户.id,
      joinedMs: 足迹边界时间.joined,
    },
    {
      projectId: 足迹归档项目ID,
      userId: 足迹归档用户.id,
      joinedMs: 足迹边界时间.joined,
    },
    {
      projectId: 足迹边界数量项目ID,
      userId: 足迹边界数量用户.id,
      joinedMs: 足迹边界时间.joined,
    },
    {
      projectId: 足迹边界深度项目ID,
      userId: 足迹边界深度用户.id,
      joinedMs: 足迹边界时间.joined,
    },
  ]
  for (const item of memberships) {
    await pg!.db.execute(sql`
      insert into auth.project_member (project_id, user_id, role, time_created)
      values (${item.projectId}, ${item.userId}, ${item.role ?? "owner"}, ${Math.floor(item.joinedMs / 1000)})
    `)
  }
  const metas: Array<{ projectId: string; name: string; type: "private" | "shared" }> = [
    { projectId: 足迹项目.priv, name: "星河专案秘密名称", type: "private" },
    { projectId: 足迹项目.shared, name: "专案乙名称", type: "shared" },
    { projectId: 足迹项目.old, name: "陈年专案", type: "shared" },
    { projectId: 足迹项目.other, name: "他人专案名称", type: "private" },
    { projectId: 足迹来源项目.id, name: 足迹来源项目.name, type: "private" },
    { projectId: 足迹共享项目.id, name: 足迹共享项目.name, type: "shared" },
    { projectId: 足迹路径项目ID, name: "路径专案名称", type: "private" },
    { projectId: 足迹归档项目ID, name: "归档足迹专案", type: "shared" },
    { projectId: 足迹边界数量项目ID, name: "边界数量专案", type: "private" },
    { projectId: 足迹边界深度项目ID, name: "边界深度专案", type: "private" },
  ]
  for (const meta of metas) {
    await pg!.db.execute(sql`
      insert into auth.project_meta (project_id, name, type)
      values (${meta.projectId}, ${meta.name}, ${meta.type})
    `)
  }
  await pg!.db.execute(sql`
    insert into auth.project_archive (project_id, archived, archived_at)
    values (${归档项目ID}, true, 1700000000)
  `)
  await pg!.db.execute(sql`
    insert into auth.project_archive (project_id, archived, archived_at)
    values (${足迹归档项目ID}, true, 1700000000)
  `)
}

/** 默认数据源夹具：每用户 SQLite 会话 + 项目目录产出文档（文件名/路径均不得出现在响应）。 */
function seedFootprintSourceFiles(): void {
  const dbPath = userDatabasePath(数据根, 足迹来源用户.id)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath, { create: true })
  try {
    db.exec("CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, time_created integer NOT NULL)")
    const insert = db.query("insert into session (id, project_id, time_created) values (?, ?, ?)")
    insert.run("ses-us10-src-a", 足迹来源项目.id, 足迹来源时间.sessionA)
    insert.run("ses-us10-src-b", 足迹来源项目.id, 足迹来源时间.sessionB)
  } finally {
    db.close()
  }
  const projectDir = projectDirectory(沙箱根, 足迹来源用户.id, 足迹来源项目.id)
  const files: Array<{ relative: string; content: string; mtime: boolean }> = [
    { relative: "reports/资金流水表.xlsx", content: "xlsx", mtime: true },
    { relative: "notes/秘密案件纪要.docx", content: "docx", mtime: true },
    { relative: ".hidden/隐藏汇总.csv", content: "csv", mtime: false },
    { relative: "node_modules/依赖导出.pdf", content: "pdf", mtime: false },
    { relative: "notes/脚本.ts", content: "ts", mtime: false },
  ]
  for (const file of files) {
    const full = join(projectDir, file.relative)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, file.content, "utf8")
    if (file.mtime) utimesSync(full, new Date(足迹来源时间.docAt), new Date(足迹来源时间.docAt))
  }
}

function writeDatedFile(fullPath: string, content: string, at: Date): void {
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, "utf8")
  utimesSync(fullPath, at, at)
}

/** 共享项目文档在属主沙箱、路径穿越诱饵、归档遗留文档、扫描边界夹具。 */
function seedFootprintEdgeFiles(): void {
  const at = new Date(足迹边界时间.docAt)
  const sharedOwnerDir = projectDirectory(沙箱根, 足迹共享属主.id, 足迹共享项目.id)
  writeDatedFile(join(sharedOwnerDir, "reports", "协作表.xlsx"), "xlsx", at)

  // 旧实现按调用者自己的目录拼接 `../escape` 会落到沙箱根部 escape 目录；修复后应跳过
  writeDatedFile(join(沙箱根, "escape", "leak.xlsx"), "xlsx", at)

  const archivedDir = projectDirectory(沙箱根, 足迹归档用户.id, 足迹归档项目ID)
  writeDatedFile(join(archivedDir, "reports", "归档遗留.xlsx"), "xlsx", at)

  const countDir = projectDirectory(沙箱根, 足迹边界数量用户.id, 足迹边界数量项目ID)
  mkdirSync(countDir, { recursive: true })
  for (let i = 0; i < 1005; i++) {
    const full = join(countDir, `doc-${String(i).padStart(4, "0")}.xlsx`)
    writeFileSync(full, "xlsx", "utf8")
    utimesSync(full, at, at)
  }

  const depthDir = projectDirectory(沙箱根, 足迹边界深度用户.id, 足迹边界深度项目ID)
  writeDatedFile(join(depthDir, "top.xlsx"), "xlsx", at)
  const deep8 = join(depthDir, ...Array.from({ length: 8 }, (_, i) => `a${i + 1}`))
  writeDatedFile(join(deep8, "deep8.docx"), "docx", at)
  const deep9 = join(depthDir, ...Array.from({ length: 9 }, (_, i) => `b${i + 1}`))
  writeDatedFile(join(deep9, "deep9.pdf"), "pdf", at)
}

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of [
    整理用户,
    检查用户,
    干净用户,
    空用户,
    损坏用户,
    足迹用户,
    足迹他人,
    足迹来源用户,
    足迹共享属主,
    足迹共享成员,
    足迹路径用户,
    足迹归档用户,
    足迹边界数量用户,
    足迹边界深度用户,
  ]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
    `)
  }
  await seedFootprintPg()
  seedFootprintSourceFiles()
  seedFootprintEdgeFiles()
  setupTidyFixture()
  setupCheckupFixture()
  setupCleanFixture()
  const corruptPaths = personalMemoryPaths(根, 损坏用户.id)
  mkdirSync(dirname(corruptPaths.root), { recursive: true })
  writeFileSync(corruptPaths.root, "not a directory", "utf8")
})

afterAll(async () => {
  await pg?.stop()
  // win32：会话 SQLite 句柄可能短期内仍被持有（来源标签解析会按用户库查询会话），
  // 退避重试几次；仍删不掉时仅对已知文件锁错误放行，临时目录残留不该判红。
  for (let 次 = 0; 次 < 5; 次 += 1) {
    try {
      rmSync(沙箱根, { recursive: true, force: true })
      return
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined
      const 可重试 = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY"
      if (process.platform === "win32" && 可重试 && 次 === 4) return
      if (!可重试) throw error
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
})

/* -------------------------------------------------------------------------- */
/* 断言类型                                                                     */
/* -------------------------------------------------------------------------- */

interface 失败体 {
  ok: false
  code: string
  error: string
}

interface 建议体 {
  ok: true
  suggestions: Array<{
    id: string
    type: string
    entry_ids: string[]
    reason: string
    proposed_changes: {
      action: string
      target_entry_id: string
      title?: string
      body?: string
      scope?: string
    }
  }>
}

interface 体检问题 {
  type: string
  entry_ids: string[]
  message: string
}

interface 体检体 {
  ok: true
  checked_count: number
  issues: 体检问题[]
  message?: string
}

interface 足迹月 {
  month: string
  project_type: string
  range: string
  docs: Array<{ type: string; count: number }>
}

interface 足迹年 {
  year: number
  project_count: number
  session_count: number
  artifact_count: number
}

type 足迹体 = {
  ok: true
  enabled: true
  summary_line: string
  months: 足迹月[]
  yearly_rollup: 足迹年[]
}

interface 足迹关闭体 {
  ok: true
  enabled: false
  months: []
  yearly_rollup: []
}

/* -------------------------------------------------------------------------- */
/* 用例                                                                        */
/* -------------------------------------------------------------------------- */

describe("FR-046 / FR-047 / FR-048 / FR-049 · T016 US10 整理 / 体检 / 工作足迹路由", () => {
  it("未登录：三个端点均 401 unauthenticated，且先认身份再校验请求体/查询", () =>
    Effect.gen(function* () {
      const 无门App = realApp({
        OPENHIVE_REQUIRE_USER_ID: "0",
        AUTH_JWT_SECRET: SECRET,
        OPENHIVE_WORKSPACE_ROOT: 沙箱根,
      })
      const 发无门 = (path: string, init: RequestInit) => 无门App(path, init)
      const cases: Array<[string, RequestInit]> = [
        [
          路径.tidy,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-user-id": 整理用户.id },
            body: JSON.stringify([]),
          },
        ],
        [路径.checkup, { method: "GET", headers: { "x-user-id": 检查用户.id } }],
        [路径.footprint, { method: "GET", headers: { "x-user-id": 足迹用户.id } }],
      ]

      for (const [path, init] of cases) {
        const res = yield* 发无门(path, init)
        expect(res.status).toBe(401)
        expect(yield* 读回<失败体>(res)).toEqual({
          ok: false,
          code: "unauthenticated",
          error: "未登录",
        })
      }

      // 正常身份门禁下无 Cookie 同样 401
      for (const [path, init] of cases) {
        const res = yield* 发(null, path, {
          method: init.method,
          ...(init.body === undefined ? {} : { headers: init.headers, body: init.body }),
        })
        expect(res.status).toBe(401)
      }
    }),
  )

  it("POST /tidy/suggest：四类建议 ≤5、契约字段与理由、只读不落盘、focus 可选、跨用户不可见、不写审计", () =>
    Effect.gen(function* () {
      const paths = personalMemoryPaths(根, 整理用户.id)
      const before = snapshot(paths.root)

      const res = yield* 发JSON(整理用户, 路径.tidy, "POST", {})
      expect(res.status).toBe(200)
      const body = yield* 读回<建议体>(res)
      expect(body.ok).toBe(true)
      expect(body.suggestions.length).toBeLessThanOrEqual(5)
      expect(body.suggestions.length).toBe(4)
      expect(new Set(body.suggestions.map((item) => item.type))).toEqual(
        new Set(["merge_similar", "downgrade_scope", "archive_disable", "fix_contradiction"]),
      )
      for (const suggestion of body.suggestions) {
        expect(Object.keys(suggestion).sort()).toEqual([
          "entry_ids",
          "id",
          "proposed_changes",
          "reason",
          "type",
        ])
        expect(suggestion.id).toMatch(/^tg_[a-z0-9]{12}$/)
        expect(suggestion.entry_ids.length).toBeGreaterThan(0)
        expect(typeof suggestion.reason).toBe("string")
        expect(charLength(suggestion.reason)).toBeGreaterThan(0)
        expect(charLength(suggestion.reason)).toBeLessThanOrEqual(100)
        expect(suggestion.entry_ids).toContain(suggestion.proposed_changes.target_entry_id)
        expect(["edit", "disable", "correct"]).toContain(suggestion.proposed_changes.action)
      }
      const byType = (type: string) => body.suggestions.find((item) => item.type === type)
      expect(byType("merge_similar")?.entry_ids.slice().sort()).toEqual(
        [整理条目ID.mergeLeft, 整理条目ID.mergeRight].sort(),
      )
      expect(byType("merge_similar")?.proposed_changes).toMatchObject({
        action: "edit",
        target_entry_id: 整理条目ID.mergeLeft,
      })
      expect(byType("downgrade_scope")?.entry_ids).toEqual([整理条目ID.downgrade])
      expect(byType("downgrade_scope")?.proposed_changes).toMatchObject({
        action: "edit",
        target_entry_id: 整理条目ID.downgrade,
        scope: "project:proj-us10-tidy",
      })
      expect(byType("archive_disable")?.entry_ids).toEqual([整理条目ID.stale])
      expect(byType("archive_disable")?.proposed_changes).toMatchObject({
        action: "disable",
        target_entry_id: 整理条目ID.stale,
      })
      expect(byType("fix_contradiction")?.entry_ids.slice().sort()).toEqual(
        [整理条目ID.contradictionA, 整理条目ID.contradictionB].sort(),
      )

      // focus 为可选字段，传合法字符串仍返回 200
      const focused = yield* 发JSON(整理用户, 路径.tidy, "POST", { focus: "merge_similar" })
      expect(focused.status).toBe(200)
      const focusedBody = yield* 读回<建议体>(focused)
      expect(focusedBody.ok).toBe(true)
      expect(focusedBody.suggestions.length).toBe(4)

      // 只读：文件与内容原样、不创建索引
      expect(snapshot(paths.root)).toEqual(before)
      expect(Object.keys(before).some((path) => path.endsWith("_index.json"))).toBe(false)

      // 跨用户不可见
      const other = yield* 发JSON(空用户, 路径.tidy, "POST", {})
      expect(other.status).toBe(200)
      expect(yield* 读回<建议体>(other)).toEqual({ ok: true, suggestions: [] })

      expect(yield* 审计数(整理用户.id)).toBe(0)
      expect(yield* 审计数(空用户.id)).toBe(0)
    }),
  )

  it("POST /tidy/suggest：请求体格式错 400 bad_request，根目录损坏 500 read_failed", () =>
    Effect.gen(function* () {
      const badArray = yield* 发JSON(整理用户, 路径.tidy, "POST", [])
      expect(badArray.status).toBe(400)
      expect(yield* 读回<失败体>(badArray)).toEqual({
        ok: false,
        code: "bad_request",
        error: "请求体不是 JSON 对象",
      })

      const badFocus = yield* 发JSON(整理用户, 路径.tidy, "POST", { focus: 123 })
      expect(badFocus.status).toBe(400)
      expect(yield* 读回<失败体>(badFocus)).toEqual({
        ok: false,
        code: "bad_request",
        error: "关注方向格式不正确",
      })

      const corrupt = yield* 发JSON(损坏用户, 路径.tidy, "POST", {})
      expect(corrupt.status).toBe(500)
      expect(yield* 读回<失败体>(corrupt)).toEqual({
        ok: false,
        code: "read_failed",
        error: "读取失败",
      })
    }),
  )

  it("GET /checkup：六类问题固定枚举与中文提示、无问题明确结果、只读、跨用户隔离、不写审计", () =>
    Effect.gen(function* () {
      const paths = personalMemoryPaths(根, 检查用户.id)
      const before = snapshot(paths.root)

      const res = yield* 发(检查用户, 路径.checkup)
      expect(res.status).toBe(200)
      const body = yield* 读回<体检体>(res)
      expect(body.ok).toBe(true)
      expect(body.checked_count).toBe(34)
      expect(body.message).toBeUndefined()
      expect(body.issues.length).toBe(6)
      expect(new Set(body.issues.map((issue) => issue.type))).toEqual(
        new Set([
          "broken_supersedes",
          "invalid_scenario_tag",
          "archived_project_ref",
          "missing_source",
          "over_budget_rules",
          "duplicate_title",
        ]),
      )
      for (const issue of body.issues) {
        expect(Object.keys(issue).sort()).toEqual(["entry_ids", "message", "type"])
        expect(issue.entry_ids.length).toBeGreaterThan(0)
        expect(issue.message.length).toBeGreaterThan(0)
      }
      const issueOf = (type: string) => body.issues.find((issue) => issue.type === type)!
      expect(issueOf("broken_supersedes").entry_ids).toEqual([检查条目ID.broken])
      expect(issueOf("broken_supersedes").message).toBe(
        "这条记录的前后版本关联已断开，请核对归档区",
      )
      expect(issueOf("invalid_scenario_tag").entry_ids).toEqual([检查条目ID.invalidScenario])
      expect(issueOf("invalid_scenario_tag").message).toBe(
        "场景标签无效或不可用，请重新选择适用范围",
      )
      expect(issueOf("archived_project_ref").entry_ids).toEqual([检查条目ID.archived])
      expect(issueOf("archived_project_ref").message).toBe(
        "这条记录指向的项目已归档，可找回项目或调整适用范围",
      )
      expect(issueOf("missing_source").entry_ids).toEqual([检查条目ID.missingSource])
      expect(issueOf("missing_source").message).toBe(
        "这条记录缺少来源信息或来源不完整，建议补全",
      )
      expect(issueOf("over_budget_rules").entry_ids).toEqual(checkupRuleIds())
      expect(issueOf("over_budget_rules").message).toMatch(
        /^常驻规则超出上限（31 条、\d+ 字），建议合并、缩小生效范围或停用部分条目$/,
      )
      expect(issueOf("duplicate_title").entry_ids).toEqual([
        检查条目ID.broken,
        检查条目ID.duplicate,
      ])
      expect(issueOf("duplicate_title").message).toBe("存在重复标题条目，请核对是否重复创建或合并")

      // 只读：不修复、不改盘、不创建索引
      expect(snapshot(paths.root)).toEqual(before)

      // 无问题：明确返回空报告与中文提示
      const clean = yield* 发(干净用户, 路径.checkup)
      expect(clean.status).toBe(200)
      expect(yield* 读回<体检体>(clean)).toEqual({
        ok: true,
        checked_count: 1,
        issues: [],
        message: "没有发现问题",
      })

      // 跨用户/空目录：看不到他人的问题
      const empty = yield* 发(空用户, 路径.checkup)
      expect(empty.status).toBe(200)
      expect(yield* 读回<体检体>(empty)).toEqual({
        ok: true,
        checked_count: 0,
        issues: [],
        message: "没有发现问题",
      })

      expect(yield* 审计数(检查用户.id)).toBe(0)
      expect(yield* 审计数(干净用户.id)).toBe(0)
      expect(yield* 审计数(空用户.id)).toBe(0)
    }),
  )

  it("GET /checkup：根目录损坏返回 500 read_failed", () =>
    Effect.gen(function* () {
      const corrupt = yield* 发(损坏用户, 路径.checkup)
      expect(corrupt.status).toBe(500)
      expect(yield* 读回<失败体>(corrupt)).toEqual({
        ok: false,
        code: "read_failed",
        error: "读取失败",
      })
    }),
  )

  it("GET /footprint：近 12 个月按 (月, 项目类型) 聚合 + 年度折叠、严格字段投影、跨用户隔离、不写审计", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      const currentMonth = monthStr(足迹种子时间.privJoined)
      expect(body).toEqual({
        ok: true,
        enabled: true,
        summary_line: "2 个项目 · 0 次会话 · 0 份成果",
        months: [
          {
            month: currentMonth,
            project_type: "private",
            range: `${dateStr(足迹种子时间.privJoined)} ~ ${dateStr(足迹种子时间.privJoined)}`,
            docs: [],
          },
          {
            month: currentMonth,
            project_type: "shared",
            range: `${dateStr(足迹种子时间.sharedJoined)} ~ ${dateStr(足迹种子时间.sharedJoined)}`,
            docs: [],
          },
        ],
        yearly_rollup: [
          {
            year: 足迹种子时间.year - 2,
            project_count: 1,
            session_count: 0,
            artifact_count: 0,
          },
        ],
      })

      // 严格投影：项目名 / 项目 id / 案件名等一律不得出现
      const rawText = JSON.stringify(body)
      for (const sentinel of [
        "星河专案秘密名称",
        "专案乙名称",
        "陈年专案",
        "他人专案名称",
        足迹项目.priv,
        足迹项目.shared,
        足迹项目.old,
        足迹项目.other,
      ]) {
        expect(rawText.includes(sentinel)).toBe(false)
      }

      // 跨用户隔离：他人只看到自己的项目
      const other = yield* 发(足迹他人, 路径.footprint)
      expect(other.status).toBe(200)
      const otherBody = yield* 读回<足迹体>(other)
      expect(otherBody).toEqual({
        ok: true,
        enabled: true,
        summary_line: "1 个项目 · 0 次会话 · 0 份成果",
        months: [
          {
            month: currentMonth,
            project_type: "private",
            range: `${dateStr(足迹种子时间.otherJoined)} ~ ${dateStr(足迹种子时间.otherJoined)}`,
            docs: [],
          },
        ],
        yearly_rollup: [],
      })
      const otherText = JSON.stringify(otherBody)
      expect(otherText.includes("星河专案秘密名称")).toBe(false)
      expect(otherText.includes("他人专案名称")).toBe(false)
      expect(otherText.includes(足迹项目.other)).toBe(false)
      expect(otherText.includes(足迹项目.priv)).toBe(false)

      expect(yield* 审计数(足迹用户.id)).toBe(0)
      expect(yield* 审计数(足迹他人.id)).toBe(0)
    }),
  )

  it("GET /footprint：默认数据源聚合本人会话与项目目录产出文档，严格投影不泄露路径/文件名", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹来源用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      expect(body).toEqual({
        ok: true,
        enabled: true,
        summary_line: "1 个项目 · 2 次会话 · 2 份成果",
        months: [
          {
            month: 足迹来源时间.month,
            project_type: "private",
            range: `${足迹来源时间.rangeStart} ~ ${足迹来源时间.rangeEnd}`,
            docs: [
              { type: "表格", count: 1 },
              { type: "文档", count: 1 },
            ],
          },
        ],
        yearly_rollup: [],
      })

      // 文件名 / 路径 / 项目名 / 项目 id 一律不得出现；隐藏目录、依赖目录与非文档扩展名不计入
      const rawText = JSON.stringify(body)
      for (const sentinel of [
        足迹来源项目.name,
        足迹来源项目.id,
        足迹来源用户.id,
        "资金流水表.xlsx",
        "秘密案件纪要.docx",
        "隐藏汇总.csv",
        "依赖导出.pdf",
        "reports",
        "notes",
        ".hidden",
        "node_modules",
      ]) {
        expect(rawText.includes(sentinel)).toBe(false)
      }

      expect(yield* 审计数(足迹来源用户.id)).toBe(0)
    }),
  )

  it("GET /footprint：共享项目文档按属主沙箱归属统计（受邀成员与属主都计入）", () =>
    Effect.gen(function* () {
      const expected: 足迹体 = {
        ok: true,
        enabled: true,
        summary_line: "1 个项目 · 0 次会话 · 1 份成果",
        months: [
          {
            month: 足迹边界时间.month,
            project_type: "shared",
            range: `${足迹边界时间.rangeStart} ~ ${足迹边界时间.rangeEnd}`,
            docs: [{ type: "表格", count: 1 }],
          },
        ],
        yearly_rollup: [],
      }

      const memberRes = yield* 发(足迹共享成员, 路径.footprint)
      expect(memberRes.status).toBe(200)
      const memberBody = yield* 读回<足迹体>(memberRes)
      expect(memberBody).toEqual(expected)

      const ownerRes = yield* 发(足迹共享属主, 路径.footprint)
      expect(ownerRes.status).toBe(200)
      expect(yield* 读回<足迹体>(ownerRes)).toEqual(expected)

      const rawText = JSON.stringify(memberBody)
      for (const sentinel of [
        足迹共享项目.id,
        足迹共享项目.name,
        足迹共享属主.id,
        足迹共享成员.id,
        "协作表.xlsx",
      ]) {
        expect(rawText.includes(sentinel)).toBe(false)
      }
    }),
  )

  it("GET /footprint：不安全的项目 id 路径段不越出调用者沙箱统计文档", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹路径用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      expect(body).toEqual({
        ok: true,
        enabled: true,
        summary_line: "1 个项目 · 0 次会话 · 0 份成果",
        months: [
          {
            month: 足迹边界时间.month,
            project_type: "private",
            range: `${足迹边界单日时间.rangeStart} ~ ${足迹边界单日时间.rangeEnd}`,
            docs: [],
          },
        ],
        yearly_rollup: [],
      })
      const rawText = JSON.stringify(body)
      expect(rawText.includes("leak.xlsx")).toBe(false)
      expect(rawText.includes("escape")).toBe(false)
    }),
  )

  it("GET /footprint：已归档项目不扫描文档但保留项目月份元数据", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹归档用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      expect(body).toEqual({
        ok: true,
        enabled: true,
        summary_line: "1 个项目 · 0 次会话 · 0 份成果",
        months: [
          {
            month: 足迹边界时间.month,
            project_type: "shared",
            range: `${足迹边界单日时间.rangeStart} ~ ${足迹边界单日时间.rangeEnd}`,
            docs: [],
          },
        ],
        yearly_rollup: [],
      })
      const rawText = JSON.stringify(body)
      expect(rawText.includes("归档遗留.xlsx")).toBe(false)
    }),
  )

  it("GET /footprint：文档扫描有条目上限（单次派生最多检查 1000 个目录项）", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹边界数量用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      expect(body.summary_line).toBe("1 个项目 · 0 次会话 · 1000 份成果")
      expect(body.months.length).toBe(1)
      expect(body.months[0]?.docs).toEqual([{ type: "表格", count: 1000 }])
      expect(body.yearly_rollup).toEqual([])
    }),
  )

  it("GET /footprint：文档扫描有目录深度上限（深度 8 内计入，深度 9 不计入）", () =>
    Effect.gen(function* () {
      const res = yield* 发(足迹边界深度用户, 路径.footprint)
      expect(res.status).toBe(200)
      const body = yield* 读回<足迹体>(res)
      expect(body.summary_line).toBe("1 个项目 · 0 次会话 · 2 份成果")
      expect(body.months.length).toBe(1)
      expect(body.months[0]?.docs).toEqual([
        { type: "表格", count: 1 },
        { type: "文档", count: 1 },
      ])
      expect(body.yearly_rollup).toEqual([])
    }),
  )

  it("GET /footprint：偏好 off 返回精确空视图（不派生），再切回 on 恢复", () =>
    Effect.gen(function* () {
      const offPut = yield* 发JSON(足迹用户, 路径.preferences, "PUT", {
        key: "personalMemory.workFootprint",
        value: "off",
      })
      expect(offPut.status).toBe(200)

      const off = yield* 发(足迹用户, 路径.footprint)
      expect(off.status).toBe(200)
      expect(yield* 读回<足迹关闭体>(off)).toEqual({
        ok: true,
        enabled: false,
        months: [],
        yearly_rollup: [],
      })

      const onPut = yield* 发JSON(足迹用户, 路径.preferences, "PUT", {
        key: "personalMemory.workFootprint",
        value: "on",
      })
      expect(onPut.status).toBe(200)

      const on = yield* 发(足迹用户, 路径.footprint)
      expect(on.status).toBe(200)
      const onBody = yield* 读回<足迹体>(on)
      expect(onBody.enabled).toBe(true)
      expect(onBody.summary_line).toBe("2 个项目 · 0 次会话 · 0 份成果")

      expect(yield* 审计数(足迹用户.id)).toBe(0)
    }),
  )

  it("FR-054 FR-055 FR-056 FR-057 FR-058 FR-059 第二期能力 v1 不提供：route not registered（提升/批量/备份/提醒/管理审计），no _promotions.json write", () =>
    Effect.gen(function* () {
      const promosPath = personalMemoryPaths(根, 整理用户.id).promotions
      const promosBefore = existsSync(promosPath) ? readFileSync(promosPath, "utf8") : null

      // 第二期端点（提升 / 批量确认 / 备份 / 冲突批量 / 主动提醒 / 管理员元数据与正文查看）一律未注册
      for (const path of [
        "/openhive/personal-memory/promote",
        "/openhive/personal-memory/pending/batch-confirm",
        "/openhive/personal-memory/backup",
        "/openhive/personal-memory/backups",
        "/openhive/personal-memory/conflicts/batch",
        "/openhive/personal-memory/review-reminders",
        "/openhive/personal-memory/reminders",
        "/openhive/personal-memory/admin/overview",
        "/openhive/personal-memory/admin/entries",
        "/openhive/personal-memory/users/u-pm-us10-tidy/memory",
      ]) {
        const res = yield* 发JSON(整理用户, path, "POST", {})
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(res.headers.get("content-type") ?? "").not.toContain("application/json")
        const text = yield* Effect.promise(() => res.text())
        expect(text.includes('"ok":true')).toBe(false)
      }

      // 第二期占位文件在普通读写与待确认读取后保持零写入
      for (const path of [
        "/openhive/personal-memory/overview",
        "/openhive/personal-memory/entries",
        "/openhive/personal-memory/pending",
        "/openhive/personal-memory/conflicts",
      ]) {
        const res = yield* 发JSON(整理用户, path, "GET", undefined)
        expect(res.status).toBe(200)
        const text = yield* Effect.promise(() => res.text())
        expect(text.includes('"ok":true')).toBe(true)
      }
      const promosAfter = existsSync(promosPath) ? readFileSync(promosPath, "utf8") : null
      expect(promosAfter).toBe(promosBefore)
      if (promosAfter !== null) {
        const parsed = JSON.parse(promosAfter) as { version?: unknown; promotions?: unknown }
        expect(parsed.version).toBe(1)
        expect(Array.isArray(parsed.promotions)).toBe(true)
        expect((parsed.promotions as unknown[]).length).toBe(0)
      }
    }),
  )
})
