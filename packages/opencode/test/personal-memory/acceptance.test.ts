/**
 * 027 · T018 收尾验收（FR-001/002/005/011/021/036-045/050/052-060）。
 *
 * 纯本地、离线确定性：临时目录 + 可注入桩，不联网、不调真实模型、无真实个人信息。
 * 静态扫描只读仓库源码；运行时检查只走领域服务与路由/应用文案的接线。
 */

import { afterEach, expect, test } from "bun:test"
import { Audit } from "@opencode-ai/auth/audit"
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createEntry, updateEntry } from "../../src/personal-memory/entries"
import { renderPersonalMemoryInjection, INJECTION_READ_FAILED_MESSAGE } from "../../src/personal-memory/inject"
import { initPersonalMemoryDirectory, readIndex } from "../../src/personal-memory/index-store"
import { stripApplyHintMarker } from "../../src/personal-memory/marker"
import { entryPath, personalMemoryPaths } from "../../src/personal-memory/paths"
import { confirmProposal, createProposal, ONE_TIME_NOTE } from "../../src/personal-memory/proposals"
import { scanEntries } from "../../src/personal-memory/storage"
import { validateProposalGateFields } from "../../src/personal-memory/gates"
import { createStubJudge } from "../../src/personal-memory/judge"
import { getWorkFootprintView } from "../../src/personal-memory/footprint"
import { PERSONAL_MEMORY_AUDIT_ACTIONS } from "../../src/personal-memory/audit-adapter"
import type { StorageDeps } from "../../src/personal-memory/storage"
import * as MEMORY_COPY from "../../../app/src/personal-memory/memory-copy"
import { USER_MENU_ITEMS, visibleUserMenuItems } from "../../../app/src/topbar/menu"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, "../../../..")
const T0 = "2026-12-20T11:00:00Z"
const T1 = "2026-12-20T11:01:00Z"
const T2 = "2026-12-20T11:02:00Z"
const USER_A = "u_t018_alice"
const USER_B = "u_t018_bob"
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(prefix = "oh-pm-t018-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function options(now = T0, extra: Record<string, unknown> = {}) {
  return { now: () => new Date(now), judge: createStubJudge(), ...extra }
}

async function repoFile(relativePath: string): Promise<string> {
  return readFile(join(REPO_ROOT, relativePath), "utf8")
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = Reflect.get(error, "code")
  return typeof code === "string" ? code : undefined
}

/** 存在性检查：仅把 ENOENT 归为不存在，其余错误原样抛出（不静默吞错）。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return false
    throw error
  }
}

/** 去掉 JS/TS 行注释与块注释，保留字符串字面量内容；用于避免断言只命中注释。 */
function stripSourceComments(source: string): string {
  let out = ""
  let quote: string | null = null
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += char
      if (char === "\\") {
        if (next !== undefined) {
          out += next
          index += 2
          continue
        }
      } else if (char === quote) {
        quote = null
      }
      index += 1
      continue
    }
    if (char === "\"" || char === "'" || char === "`") {
      quote = char
      out += char
      index += 1
      continue
    }
    if (char === "/" && next === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (char === "/" && next === "*") {
      index += 2
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return out
}

type AuditContext = {
  events: Audit.AuditEventInput[]
  warnings: string[]
  audit: {
    target: Audit.AuditTarget
    actor: { actorId: string; actorName: string; actorPoliceNo: string }
    record: (target: Audit.AuditTarget, event: Audit.AuditEventInput) => Promise<void>
    warn: (message: string, error?: unknown) => void
  }
}

function auditContext(): AuditContext {
  const events: Audit.AuditEventInput[] = []
  const warnings: string[] = []
  return {
    events,
    warnings,
    audit: {
      target: { execute: async () => [] },
      actor: { actorId: "u_t018_actor", actorName: "测试民警", actorPoliceNo: "P018001" },
      record: async (_target, event) => {
        events.push(event)
      },
      warn: (message) => {
        warnings.push(message)
      },
    },
  }
}

function proposalInput(overrides: Record<string, unknown> = {}) {
  return {
    action: "create",
    kind: "preference",
    kind_reason: "用户表达了固定输出偏好",
    scope: "global",
    title: "结论先行",
    body: "先给结论，再给依据。",
    source: { type: "conversation", ref: "ses_t018_001" },
    confidence: "INFERRED",
    applicable_when: "撰写分析结论时",
    not_applicable_when: "用户明确要求先列推理过程时",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: "proj_t018",
    pre_approved: false,
    message_id: "msg_t018",
    session_id: "ses_t018_001",
    ...overrides,
  }
}

async function init(root: string, userId: string, now = T0) {
  const result = await initPersonalMemoryDirectory(root, userId, options(now))
  if (!result.ok) throw new Error(`初始化失败：${result.code}`)
  return personalMemoryPaths(root, userId)
}

async function collectFiles(root: string, suffix: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const children = await readdir(dir, { withFileTypes: true })
    for (const child of children) {
      const absolute = join(dir, child.name)
      if (child.isDirectory()) await walk(absolute)
      else if (child.isFile() && child.name.endsWith(suffix)) found.push(absolute)
    }
  }
  await walk(root)
  return found.sort()
}

function collectStringValues(value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof value === "string") {
    out.push(value)
    return out
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return out
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out, seen)
    return out
  }
  for (const key of Object.keys(value)) {
    collectStringValues(Reflect.get(value, key), out, seen)
  }
  return out
}

test("FR-001 用户级独立存储层：仅本人目录、跨用户隔离、不写项目目录且说明不含项目归属", async () => {
  const root = await tempDir()
  const projectDir = join(root, "projects", "p_t018")
  await mkdir(projectDir, { recursive: true })

  const pathsA = await init(root, USER_A)
  const pathsB = await init(root, USER_B)
  expect(pathsA.root).toBe(join(root, USER_A, ".openhive", "personal-memory"))
  expect(pathsB.root).toBe(join(root, USER_B, ".openhive", "personal-memory"))
  expect(pathsA.root === pathsB.root).toBe(false)
  expect(pathsA.root.startsWith(projectDir)).toBe(false)

  const created = await createEntry(
    root,
    USER_A,
    {
      id: "pm_aaaaaaaaaaaa",
      kind: "preference",
      scope: "global",
      title: "结论先行",
      body: "先给结论，再给依据。",
      source: { type: "manual", ref: USER_A },
    },
    options(T0),
  )
  expect(created.ok).toBe(true)

  const ownScan = await scanEntries(root, USER_A)
  expect(ownScan.status).toBe("ok")
  if (ownScan.status === "ok") {
    expect(ownScan.entries.length).toBe(1)
    expect(ownScan.entries[0].entry.id).toBe("pm_aaaaaaaaaaaa")
  }
  const otherScan = await scanEntries(root, USER_B)
  expect(otherScan.status === "empty" || (otherScan.status === "ok" && otherScan.entries.length === 0)).toBe(true)
  const otherRead = await readFile(entryPath(root, USER_A, "preference", "pm_aaaaaaaaaaaa"), "utf8")
  expect(otherRead.includes("结论先行")).toBe(true)
  expect(await readdir(projectDir)).toEqual([])

  const readme = await readFile(pathsA.readme, "utf8")
  const agents = await readFile(pathsA.agents, "utf8")
  expect(readme.includes("案件事实、证据、业务数据永不进入")).toBe(true)
  expect(readme.includes("不随项目归档移动")).toBe(true)
  expect(agents.includes("本目录不属于任何项目")).toBe(true)
  expect(agents.includes("案件事实、证据、业务数据与原始对话内容不得写入本目录")).toBe(true)
})

test("FR-002 定位语逐字一致且源码只在说明、空状态与新增表单三处出现", async () => {
  const phrase = "项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走"
  expect(MEMORY_COPY.POSITIONING_LINE).toBe(phrase)
  expect(MEMORY_COPY.FORM_COPY.positioning).toBe(phrase)

  const root = await tempDir()
  const paths = await init(root, USER_A)
  const readme = await readFile(paths.readme, "utf8")
  expect(readme.includes(phrase)).toBe(true)

  const appFiles = await collectFiles(join(REPO_ROOT, "packages/app/src"), ".ts")
  const tsxFiles = await collectFiles(join(REPO_ROOT, "packages/app/src"), ".tsx")
  const hits: string[] = []
  for (const file of [...appFiles, ...tsxFiles]) {
    const base = file.replaceAll("\\", "/")
    if (base.includes(".test.")) continue
    const text = await readFile(file, "utf8")
    if (text.includes(phrase)) hits.push(relative(REPO_ROOT, file).replaceAll("\\", "/"))
  }
  const coreFiles = await collectFiles(join(REPO_ROOT, "packages/opencode/src"), ".ts")
  for (const file of coreFiles) {
    const text = await readFile(file, "utf8")
    if (text.includes(phrase)) hits.push(relative(REPO_ROOT, file).replaceAll("\\", "/"))
  }
  expect(hits.sort()).toEqual([
    "packages/app/src/personal-memory/memory-copy.ts",
    "packages/opencode/src/personal-memory/index-store.ts",
  ])

  const center = await repoFile("packages/app/src/personal-memory/memory-center.tsx")
  const form = await repoFile("packages/app/src/personal-memory/memory-form.tsx")
  expect(center.includes("{POSITIONING_LINE}")).toBe(true)
  expect(form.includes("{FORM_COPY.positioning}")).toBe(true)
  const agents = await readFile(paths.agents, "utf8")
  expect(agents.includes(phrase)).toBe(false)
})

test("FR-005 类别判定文档与跨边界改类重校验：预算不通过不落盘、通过后迁移目录且审计记最终类别", async () => {
  const doc = await repoFile("skills/personal-memory/references/kind-judgment.md")
  for (const kind of [
    "iron_rule",
    "conduct",
    "persona",
    "preference",
    "habit",
    "experience",
    "procedure",
    "knowledge",
    "method",
  ]) {
    expect(doc.includes(kind)).toBe(true)
  }
  expect(doc.includes("易混对")).toBe(true)
  expect(doc.includes("兜底")).toBe(true)
  expect(doc.includes("只留指针")).toBe(true)

  const gateMissing = validateProposalGateFields({ kind_reason: "  ", applicable_when: "a", not_applicable_when: "b" })
  expect(gateMissing.ok).toBe(false)
  const gateTooLong = validateProposalGateFields({
    kind_reason: "字".repeat(101),
    applicable_when: "a",
    not_applicable_when: "b",
  })
  expect(gateTooLong.ok).toBe(false)

  const root = await tempDir()
  await init(root, USER_A)
  const ctx = auditContext()
  const body = "先查清依赖再修改文件，必要时先备份并告知用户具体影响范围与回滚方式"
  const created = await createEntry(
    root,
    USER_A,
    {
      id: "pm_bbbbbbbbbbbb",
      kind: "knowledge",
      scope: "global",
      title: "改动前先检查依赖",
      body,
      source: { type: "manual", ref: USER_A },
    },
    options(T0, { audit: ctx.audit }),
  )
  expect(created.ok).toBe(true)
  if (!created.ok) return

  const blocked = await updateEntry(
    root,
    USER_A,
    "pm_bbbbbbbbbbbb",
    { kind: "iron_rule", expected_updated_at: created.entry.updated_at },
    options(T1, {
      audit: ctx.audit,
      env: { OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET: "20" },
    }),
  )
  expect(blocked.ok).toBe(false)
  if (!blocked.ok) expect(blocked.code).toBe("rules_budget_exceeded")
  const stillKnowledge = await readFile(entryPath(root, USER_A, "knowledge", "pm_bbbbbbbbbbbb"), "utf8")
  expect(stillKnowledge.includes("kind: knowledge")).toBe(true)

  const moved = await updateEntry(
    root,
    USER_A,
    "pm_bbbbbbbbbbbb",
    { kind: "iron_rule", expected_updated_at: created.entry.updated_at },
    options(T1, { audit: ctx.audit }),
  )
  expect(moved.ok).toBe(true)
  if (moved.ok) {
    expect(moved.entry.kind).toBe("iron_rule")
    expect(moved.entry.updated_at).toBe(T1)
  }
  expect(await pathExists(entryPath(root, USER_A, "knowledge", "pm_bbbbbbbbbbbb"))).toBe(false)
  const ruleFile = await readFile(entryPath(root, USER_A, "iron_rule", "pm_bbbbbbbbbbbb"), "utf8")
  expect(ruleFile.includes("kind: iron_rule")).toBe(true)
  const updateEvents = ctx.events.filter((event) => event.action === "personal_memory.update")
  expect(updateEvents.length).toBe(1)
  expect(updateEvents[0].detail?.kind).toBe("iron_rule")

  // 提议改类：原提议 preference → 确认时改 knowledge，审计保留原始类别与最终类别
  const ctx2 = auditContext()
  const proposal = await createProposal(root, USER_A, proposalInput({ id: "pr_aaaaaaaaaaaa" }), {
    ...options(T0),
    audit: ctx2.audit,
  })
  expect(proposal.ok).toBe(true)
  const confirmed = await confirmProposal(
    root,
    USER_A,
    "pr_aaaaaaaaaaaa",
    { edits: { kind: "knowledge" } },
    { ...options(T1), audit: ctx2.audit, newEntryId: "pm_cccccccccccc" },
  )
  expect(confirmed.ok).toBe(true)
  if (confirmed.ok && confirmed.state === "confirmed") {
    expect(confirmed.entry_id).toBe("pm_cccccccccccc")
  } else {
    throw new Error("预期改类确认成功")
  }
  const proposeEvent = ctx2.events.find((event) => event.action === "personal_memory.propose")
  expect(proposeEvent?.detail?.kind).toBe("preference")
  const confirmEvent = ctx2.events.find((event) => event.action === "personal_memory.confirm")
  expect(confirmEvent?.detail?.kind).toBe("knowledge")
  const createEvent = ctx2.events.find((event) => event.action === "personal_memory.create")
  expect(createEvent?.detail?.kind).toBe("knowledge")
})

test("FR-011 三条写入通道均留审计：显式新建 / 记住确认 / AI 提议仅入 inbox 待确认，detail 白名单不含正文", async () => {
  const root = await tempDir()
  await init(root, USER_A)
  const ctx = auditContext()
  const titleSentinel = "标题哨兵-T018"
  const bodySentinel = "正文哨兵-T018-不落审计"
  const refSentinel = "ses_t018_secret_ref"

  const manual = await createEntry(
    root,
    USER_A,
    {
      id: "pm_dddddddddddd",
      kind: "preference",
      scope: "global",
      title: titleSentinel,
      body: bodySentinel,
      source: { type: "manual", ref: USER_A },
    },
    options(T0, { audit: ctx.audit }),
  )
  expect(manual.ok).toBe(true)

  // 提议仅入 _inbox 待确认，不生成 active 条目
  const proposal = await createProposal(
    root,
    USER_A,
    proposalInput({ id: "pr_bbbbbbbbbbbb", title: titleSentinel, body: bodySentinel, source: { type: "conversation", ref: refSentinel } }),
    { ...options(T1), audit: ctx.audit },
  )
  expect(proposal.ok).toBe(true)
  if (proposal.ok && !proposal.deduped) {
    expect(proposal.state).toBe("pending")
  } else {
    throw new Error("预期提议创建成功")
  }
  const beforeConfirm = await scanEntries(root, USER_A)
  expect(beforeConfirm.status).toBe("ok")
  if (beforeConfirm.status === "ok") expect(beforeConfirm.entries.length).toBe(1)
  const paths = personalMemoryPaths(root, USER_A)
  expect(await pathExists(join(paths.inbox, "pr_bbbbbbbbbbbb.json"))).toBe(true)
  expect(await pathExists(join(paths.rules, "pr_bbbbbbbbbbbb.md"))).toBe(false)
  expect(ctx.events.some((event) => event.action === "personal_memory.propose")).toBe(true)
  expect(ctx.events.some((event) => event.action === "personal_memory.confirm")).toBe(false)

  const confirmed = await confirmProposal(
    root,
    USER_A,
    "pr_bbbbbbbbbbbb",
    {},
    { ...options(T2), audit: ctx.audit, newEntryId: "pm_eeeeeeeeeeee" },
  )
  expect(confirmed.ok).toBe(true)
  const actions = ctx.events.map((event) => event.action)
  expect(actions.includes("personal_memory.propose")).toBe(true)
  expect(actions.includes("personal_memory.confirm")).toBe(true)
  expect(actions.includes("personal_memory.create")).toBe(true)
  expect(ctx.events.filter((event) => event.action === "personal_memory.create").length).toBe(2)

  const closedSet = new Set<string>(PERSONAL_MEMORY_AUDIT_ACTIONS)
  expect(closedSet.size).toBe(7)
  const serialized = JSON.stringify(ctx.events)
  for (const event of ctx.events) {
    expect(closedSet.has(event.action)).toBe(true)
    const detailKeys = Object.keys(event.detail ?? {})
    for (const key of detailKeys) {
      expect(["body", "content", "title", "source", "source_ref", "ref", "raw_body"].includes(key)).toBe(false)
    }
  }
  expect(serialized.includes(bodySentinel)).toBe(false)
  expect(serialized.includes(titleSentinel)).toBe(false)
  expect(serialized.includes(refSentinel)).toBe(false)
  expect(ctx.warnings).toEqual([])
})

test("FR-021 习惯确认前只待确认不注入、确认后才注入；工作足迹派生视图零写盘", async () => {
  const root = await tempDir()
  await init(root, USER_A)
  const created = await createProposal(
    root,
    USER_A,
    proposalInput({
      id: "pr_cccccccccccc",
      kind: "habit",
      title: "习惯哨兵-T018",
      body: "每次汇报先列结论与依据。",
      kind_reason: "观察到的重复行为",
    }),
    options(T0),
  )
  expect(created.ok).toBe(true)

  const before = await renderPersonalMemoryInjection(root, USER_A, {
    sessionID: "ses_t018_inject",
    env: {},
    now: () => new Date(T1),
  })
  expect(before.rendered === undefined || !before.rendered.includes("习惯哨兵-T018")).toBe(true)

  const confirmed = await confirmProposal(
    root,
    USER_A,
    "pr_cccccccccccc",
    {},
    { ...options(T1), newEntryId: "pm_ffffffffffff" },
  )
  expect(confirmed.ok).toBe(true)
  const after = await renderPersonalMemoryInjection(root, USER_A, {
    sessionID: "ses_t018_inject",
    env: {},
    now: () => new Date(T2),
  })
  expect(after.injectedCount).toBe(1)
  expect(after.rendered?.includes("习惯哨兵-T018")).toBe(true)

  const writes: string[] = []
  const deps: StorageDeps = {
    openFile: async () => {
      writes.push("openFile")
      throw new Error("不应写盘")
    },
    renameFile: async () => {
      writes.push("renameFile")
      throw new Error("不应写盘")
    },
    removeFile: async () => {
      writes.push("removeFile")
      throw new Error("不应写盘")
    },
    mkdirPath: async () => {
      writes.push("mkdirPath")
      throw new Error("不应写盘")
    },
  }
  const view = await getWorkFootprintView({
    root,
    userId: USER_A,
    env: {},
    now: () => new Date(T2),
    deps,
    readPreference: async () => "on",
    source: async () => ({
      projects: [{ projectId: "p_t018", type: "private", joinedAt: "2026-12-02T00:00:00.000Z" }],
      sessions: [{ projectId: "p_t018", at: "2026-12-03T00:00:00.000Z" }],
      documents: [{ projectId: "p_t018", at: "2026-12-04T00:00:00.000Z", extension: "xlsx" }],
    }),
  })
  expect(view.ok).toBe(true)
  if (view.ok && view.enabled) {
    expect(view.summary_line).toBe("1 个项目 · 1 次会话 · 1 份成果")
  } else {
    throw new Error("预期工作足迹视图可用")
  }
  expect(writes).toEqual([])
})

test("FR-036 头像菜单顶部入口「我的记忆」+「新」标，三栏工作台挂载与琥珀色令牌一致", async () => {
  const memoryItem = USER_MENU_ITEMS[0]
  expect(memoryItem.id).toBe("memory")
  expect(memoryItem.label).toBe("我的记忆")
  expect(memoryItem.badge).toBe("新")
  expect(memoryItem.adminOnly === undefined).toBe(true)
  expect(visibleUserMenuItems(USER_MENU_ITEMS, false).some((item) => item.id === "memory")).toBe(true)
  expect(visibleUserMenuItems(USER_MENU_ITEMS, false).some((item) => item.id === "admin")).toBe(false)

  const topbar = await repoFile("packages/app/src/topbar/topbar.tsx")
  expect(topbar.includes("USER_MENU_ITEMS")).toBe(true)
  expect(topbar.includes("visibleUserMenuItems")).toBe(true)
  expect(topbar.includes("topbar-menu-item-badge")).toBe(true)

  const workspace = await repoFile("packages/app/src/workspace/workspace-entry.tsx")
  for (const token of [
    "ThreePane",
    "AiSessionSlot",
    "MemoryNav",
    "PersonalMemoryCenter",
    "MemoryPending",
    "MemoryFootprint",
    "视图() === \"personal-memory\"",
    "data-slot=\"memory-view\"",
  ]) {
    expect(workspace.includes(token)).toBe(true)
  }

  const theme = await repoFile("packages/ui/src/v2/styles/theme.css")
  expect(theme.includes("--v2-brand-gold: #D97706")).toBe(true)
  expect(theme.includes("--v2-brand-amber: var(--v2-brand-gold)")).toBe(true)

  for (const file of ["memory-center.tsx", "memory-form.tsx", "memory-nav.tsx", "memory-footprint.tsx"]) {
    const source = await repoFile(`packages/app/src/personal-memory/${file}`)
    expect(source.includes("--v2-brand-gold")).toBe(true)
  }
})

test("FR-037 右栏提醒行文案与三态源码接线（静态；运行态行为见 packages/app/src/personal-memory/memory-alert-entry.test.tsx）", async () => {
  expect(MEMORY_COPY.ALERT_COPY.pending(2)).toBe("记忆提议：2")
  expect(MEMORY_COPY.ALERT_COPY.none).toBe("记忆提议：0")
  expect(MEMORY_COPY.ALERT_COPY.failed).toBe("记忆提议：失败")
  expect(MEMORY_COPY.ALERT_COPY.detailPending(2)).toBe("待确认提议 2 条")
  expect(MEMORY_COPY.ALERT_COPY.detailNone).toBe("暂无待确认提议")
  expect(MEMORY_COPY.ALERT_COPY.detailFailed).toBe("记忆提议读取失败")

  const entry = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-alert-entry.tsx"))
  expect(entry.includes("ALERT_COPY.pending")).toBe(true)
  expect(entry.includes("ALERT_COPY.none")).toBe(true)
  expect(entry.includes("ALERT_COPY.failed")).toBe(true)
  expect(entry.includes("ALERT_COPY.detailPending")).toBe(true)
  expect(entry.includes("ALERT_COPY.detailNone")).toBe(true)
  expect(entry.includes("ALERT_COPY.detailFailed")).toBe(true)
  expect(entry.includes("TooltipV2")).toBe(true)
  expect(entry.includes("role=\"alert\"")).toBe(true)
  expect(entry.includes("!计数合法")).toBe(true)

  const connected = stripSourceComments(
    await repoFile("packages/app/src/personal-memory/memory-alert-entry-connected.tsx"),
  )
  expect(connected.includes(".alerts()")).toBe(true)
  expect(connected.includes("kind: \"failed\"")).toBe(true)
  expect(connected.includes("onCleanup")).toBe(true)

  const band = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-alert-band.tsx"))
  expect(band.includes("MemoryAlertEntryConnected")).toBe(true)
  const slot = stripSourceComments(await repoFile("packages/app/src/ai-session/ai-session-slot.tsx"))
  expect(slot.includes("MemoryAlertBand")).toBe(true)
  expect(slot.includes("memoryApi")).toBe(true)
})

test("FR-038 左栏导航文案与部件源码接线（静态；运行态行为见 packages/app/src/personal-memory/memory-nav.test.tsx）", async () => {
  expect(MEMORY_COPY.NAV_COPY.title).toBe("我的记忆")
  expect(MEMORY_COPY.NAV_COPY.subtitle("张三")).toBe("跨项目 · 仅张三自己可见")
  expect(MEMORY_COPY.NAV_COPY.addGlyph).toBe("＋")
  expect(MEMORY_COPY.NAV_COPY.addAriaLabel).toBe("新增记忆")
  expect(MEMORY_COPY.NAV_COPY.segmentLabels).toEqual({ rules: "规矩类", memory: "资料类", footprint: "足迹" })
  expect(MEMORY_COPY.NAV_COPY.residentGroup).toBe("常驻 · 每次对话注入")
  expect(MEMORY_COPY.NAV_COPY.libraryGroup).toBe("资料 · 按需检索")
  expect(MEMORY_COPY.NAV_COPY.pending).toBe("待确认")
  expect(MEMORY_COPY.NAV_COPY.footprint).toBe("工作足迹")
  expect(MEMORY_COPY.NAV_COPY.footprintSub).toBe("项目与成果（12 个月）")
  expect(MEMORY_COPY.NAV_COPY.usageChars(10, 1500)).toBe("10 / 1500 字")
  expect(MEMORY_COPY.NAV_COPY.usageCount(3, 30)).toBe("3 / 30 条")
  expect(MEMORY_COPY.NAV_COPY.exportAction).toBe("导出")
  expect(MEMORY_COPY.NAV_COPY.importAction).toBe("导入")
  expect(MEMORY_COPY.NAV_COPY.checkupAction).toBe("体检（检查记忆）")
  expect(MEMORY_COPY.NAV_COPY.tidyAction).toBe("整理一下")
  expect(Object.keys(MEMORY_COPY.KIND_COPY).sort()).toEqual([
    "conduct",
    "experience",
    "habit",
    "iron_rule",
    "knowledge",
    "method",
    "persona",
    "preference",
    "procedure",
  ])
  expect(MEMORY_COPY.KIND_COPY.habit.mnemonic).toBe("AI 观察到的重复行为，确认后才生效")

  const nav = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-nav.tsx"))
  for (const token of [
    "data-slot=\"memory-nav\"",
    "NAV_COPY.title",
    "NAV_COPY.subtitle",
    "NAV_COPY.segmentLabels",
    "NAV_COPY.residentGroup",
    "NAV_COPY.libraryGroup",
    "NAV_COPY.usageChars",
    "NAV_COPY.usageCount",
    "NAV_COPY.mergeHint",
    "data-slot=\"memory-nav-pending-badge\"",
    "NAV_COPY.exportAction",
    "NAV_COPY.importAction",
    "NAV_COPY.checkupAction",
    "NAV_COPY.tidyAction",
    "KIND_COPY",
  ]) {
    expect(nav.includes(token)).toBe(true)
  }
})

test("FR-039 中栏胶囊/搜索/用量卡/统计/分区与待确认视图源码接线（静态；运行态行为见 packages/app/src/personal-memory/memory-center.test.tsx、memory-pending.test.tsx、packages/app/src/workspace/workspace-entry.test.tsx）", async () => {
  expect(MEMORY_COPY.CENTER_COPY.title).toBe("我的记忆")
  expect(MEMORY_COPY.CENTER_COPY.privacyPill).toBe("仅自己可见 · 跨项目")
  expect(MEMORY_COPY.CENTER_COPY.addMemory).toBe("＋ 新增记忆")
  expect(MEMORY_COPY.CENTER_COPY.searchPlaceholder).toBe("搜索记忆（标题 / 内容 / 标签）")
  expect(MEMORY_COPY.CENTER_COPY.usageLine(10, 1500, 3, 30)).toBe("10 / 1500 字 · 3 / 30 条")
  expect(MEMORY_COPY.CENTER_COPY.statPending(2)).toBe("待确认 2")
  expect(MEMORY_COPY.CENTER_COPY.statConflict(1)).toBe("重复 / 冲突 1")
  expect(MEMORY_COPY.CENTER_COPY.statOverdue(4)).toBe("超期未复核 4")
  expect(MEMORY_COPY.CENTER_COPY.statScope(1, 2, 3)).toBe("作用域分布：全局 1 · 场景 2 · 项目 3")
  expect(MEMORY_COPY.CENTER_COPY.sectionRules(5)).toBe("规矩类 · 常驻 5")
  expect(MEMORY_COPY.CENTER_COPY.sectionRulesHint).toBe("每次对话都注入：全局 + 当前场景 + 本项目")
  expect(MEMORY_COPY.CENTER_COPY.sectionLibrary(6)).toBe("资料类 · 按需检索 6")
  expect(MEMORY_COPY.CENTER_COPY.sectionLibraryHint).toBe("不常驻，AI 需要时按需检索取用")
  expect(MEMORY_COPY.PENDING_COPY.title).toBe("待确认的提议")

  const center = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-center.tsx"))
  for (const token of [
    "data-slot=\"memory-center-privacy-pill\"",
    "CENTER_COPY.privacyPill",
    "data-slot=\"memory-center-search\"",
    "CENTER_COPY.searchPlaceholder",
    "data-slot=\"memory-center-usage\"",
    "CENTER_COPY.usageLine",
    "data-slot=\"memory-center-stats\"",
    "CENTER_COPY.statPending",
    "CENTER_COPY.statConflict",
    "CENTER_COPY.statOverdue",
    "CENTER_COPY.statScope",
    "data-slot=\"memory-center-section-rules\"",
    "data-slot=\"memory-center-section-library\"",
    "CENTER_COPY.sectionRulesHint",
    "CENTER_COPY.sectionLibraryHint",
  ]) {
    expect(center.includes(token)).toBe(true)
  }
  const workspace = stripSourceComments(await repoFile("packages/app/src/workspace/workspace-entry.tsx"))
  expect(workspace.includes("<MemoryPending")).toBe(true)
  expect(workspace.includes("显示待确认()")).toBe(true)
  const pending = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-pending.tsx"))
  expect(pending.includes("PENDING_COPY.title")).toBe(true)
  expect(pending.includes("PENDING_COPY.empty")).toBe(true)

  const appSources = await collectFiles(join(REPO_ROOT, "packages/app/src/personal-memory"), ".tsx")
  for (const file of appSources) {
    const source = await readFile(file, "utf8")
    expect(source.includes("提升为单位共享")).toBe(false)
    expect(source.includes("提升为资产")).toBe(false)
  }
})

test("FR-040 新增记忆表单文案与字段源码接线（静态；运行态行为见 packages/app/src/personal-memory/memory-form.test.tsx；保存落盘写审计）", async () => {
  expect(MEMORY_COPY.FORM_COPY.positioning).toBe(MEMORY_COPY.POSITIONING_LINE)
  expect(MEMORY_COPY.FORM_COPY.modes.add).toEqual({ title: "新增记忆", submit: "保存" })
  expect(MEMORY_COPY.FORM_COPY.titleLabel).toBe("标题")
  expect(MEMORY_COPY.FORM_COPY.bodyLabel).toBe("正文")
  expect(MEMORY_COPY.FORM_COPY.kindLabel).toBe("类别")
  expect(MEMORY_COPY.FORM_COPY.scopeLabel).toBe("作用域")
  expect(MEMORY_COPY.FORM_COPY.reviewAtLabel).toBe("何时复核（可选）")
  expect(MEMORY_COPY.FORM_COPY.pointerHint).toBe("规范或模板只留平台 / 项目内已有内容的指针，不复述正文")
  expect(MEMORY_COPY.FORM_COPY.globalScope).toBe("全局（所有项目）")
  expect(Object.keys(MEMORY_COPY.KIND_COPY).length).toBe(9)

  const form = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-form.tsx"))
  for (const token of [
    "FORM_COPY.positioning",
    "data-slot=\"memory-form-kind\"",
    "KIND_COPY",
    "FORM_COPY.titlePlaceholder",
    "FORM_COPY.bodyPlaceholder",
    "FORM_COPY.pointerHint",
    "data-slot=\"memory-form-pointer-hint\"",
    "FORM_COPY.reviewAtLabel",
    "FORM_COPY.cancel",
  ]) {
    expect(form.includes(token)).toBe(true)
  }

  const root = await tempDir()
  await init(root, USER_A)
  const ctx = auditContext()
  const saved = await createEntry(
    root,
    USER_A,
    {
      kind: "knowledge",
      scope: "global",
      title: "口径留指针",
      body: "引用平台内规范原文的链接，不复述正文。",
      source: { type: "manual", ref: USER_A },
    },
    options(T0, { audit: ctx.audit }),
  )
  expect(saved.ok).toBe(true)
  if (saved.ok) {
    expect(saved.entry.source).toEqual({ type: "manual", ref: USER_A })
  }
  expect(ctx.events.map((event) => event.action)).toEqual(["personal_memory.create"])
})

test("FR-041 生效提示文案与接线（静态；运行态行为见 packages/app/src/personal-memory/memory-apply-hint.test.tsx、packages/app/src/ai-session/session-panel.test.tsx）", async () => {
  expect(MEMORY_COPY.APPLY_HINT_COPY.line("preference", "结论先行")).toBe("已按你的偏好：结论先行")
  expect(MEMORY_COPY.APPLY_HINT_COPY.view).toBe("查看")
  expect(MEMORY_COPY.APPLY_HINT_COPY.disable).toBe("停用")
  expect(MEMORY_COPY.APPLY_HINT_COPY.mute).toBe("不再提示")
  expect(Object.keys(MEMORY_COPY.APPLY_HINT_COPY.kindWords).length).toBe(9)

  const hint = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-apply-hint.tsx"))
  expect(hint.includes("APPLY_HINT_PREFERENCE_KEY = \"personalMemory.applyHint\"")).toBe(true)
  expect(hint.includes("oh_personal_memory")).toBe(true)
  expect(hint.includes("APPLY_HINT_COPY.line")).toBe(true)
  expect(hint.includes("APPLY_HINT_COPY.view")).toBe(true)
  expect(hint.includes("APPLY_HINT_COPY.disable")).toBe(true)
  expect(hint.includes("APPLY_HINT_COPY.mute")).toBe(true)

  const session = stripSourceComments(await repoFile("packages/app/src/ai-session/session-panel.tsx"))
  expect(session.includes("MemoryApplyHint")).toBe(true)
  expect(session.includes("parseMemoryApplyHints")).toBe(true)
  expect(session.includes("<MemoryApplyHint")).toBe(true)

  const stripped = stripApplyHintMarker("先给结论，再给依据。\n<!--oh-pm:used=pm_aaaaaaaaaaaa-->")
  expect(stripped.matched).toBe(true)
  expect(stripped.ids).toEqual(["pm_aaaaaaaaaaaa"])
  expect(stripped.text).toBe("先给结论，再给依据。")
  expect(stripped.text.includes("oh-pm")).toBe(false)
})

test("FR-042 空状态文案与示例预填源码接线（静态；运行态行为见 packages/app/src/personal-memory/memory-center.test.tsx）", async () => {
  expect(MEMORY_COPY.EMPTY_COPY.guidance).toBe("在任意项目里对 AI 说『记住：……』，或点下面的示例，或点『＋ 新增记忆』")
  expect(MEMORY_COPY.EMPTY_COPY.use).toBe("用这个")
  expect(MEMORY_COPY.EMPTY_COPY.skip).toBe("不用")
  expect(MEMORY_COPY.EMPTY_COPY.examplesNote).toBe(
    "示例内置、不含任何用户数据；点「用这个」打开预填好的新建表单，本人保存后才生效，不会自动写入。",
  )
  expect(MEMORY_COPY.EMPTY_EXAMPLES.length).toBe(3)
  expect(MEMORY_COPY.EMPTY_EXAMPLES.map((item) => item.key)).toEqual(["conclusion", "source", "amount"])
  const examplesText = JSON.stringify(MEMORY_COPY.EMPTY_EXAMPLES)
  for (const sentinel of ["案件", "张三", "李四", "身份证", "13800138000", "银行卡"]) {
    expect(examplesText.includes(sentinel)).toBe(false)
  }

  const center = stripSourceComments(await repoFile("packages/app/src/personal-memory/memory-center.tsx"))
  expect(center.includes("data-slot=\"memory-center-empty\"")).toBe(true)
  expect(center.includes("EMPTY_COPY.guidance")).toBe(true)
  expect(center.includes("EMPTY_EXAMPLES")).toBe(true)
  expect(center.includes("EMPTY_COPY.use")).toBe(true)
  expect(center.includes("EMPTY_COPY.examplesNote")).toBe(true)
  const handlerStart = center.indexOf("const 用示例 =")
  const handlerEnd = center.indexOf("const 不用示例 =", handlerStart)
  expect(handlerStart >= 0 && handlerEnd > handlerStart).toBe(true)
  const useExampleHandler = center.slice(handlerStart, handlerEnd)
  expect(useExampleHandler.includes("props.onPrefillExample?.(prefill)")).toBe(true)
  expect(useExampleHandler.includes("set表单(")).toBe(true)
  expect(useExampleHandler.includes("onSave")).toBe(false)

  const root = await tempDir()
  const paths = await init(root, USER_A)
  const scan = await scanEntries(root, USER_A)
  expect(scan.status).toBe("ok")
  if (scan.status === "ok") expect(scan.entries.length).toBe(0)
  // 使用说明 / AGENTS / 占位 JSON 之外没有条目文件（冷启动目录为空）
  const activeDirs = [paths.rules, join(paths.memory, "experiences"), join(paths.memory, "procedures"), join(paths.memory, "knowledge"), join(paths.memory, "methods")]
  for (const dir of activeDirs) expect(await readdir(dir)).toEqual([])
})

test("FR-043 首次「记住」一次性说明：首次确认返回固定文案，第二次确认不再返回", async () => {
  expect(ONE_TIME_NOTE).toBe("以后每个项目里的会话都会按这条来；可在头像菜单 → 我的记忆里改或停用")
  const root = await tempDir()
  await init(root, USER_A)
  const first = await createProposal(root, USER_A, proposalInput({ id: "pr_dddddddddddd" }), options(T0))
  expect(first.ok).toBe(true)
  const firstConfirmed = await confirmProposal(
    root,
    USER_A,
    "pr_dddddddddddd",
    {},
    { ...options(T1), newEntryId: "pm_111111111111" },
  )
  expect(firstConfirmed.ok).toBe(true)
  if (firstConfirmed.ok && firstConfirmed.state === "confirmed") {
    expect(firstConfirmed.one_time_note).toBe(ONE_TIME_NOTE)
  } else {
    throw new Error("预期首次确认成功")
  }
  const second = await createProposal(
    root,
    USER_A,
    proposalInput({ id: "pr_eeeeeeeeeeee", title: "另一条偏好", body: "正文不同。" }),
    options(T1),
  )
  expect(second.ok).toBe(true)
  const secondConfirmed = await confirmProposal(
    root,
    USER_A,
    "pr_eeeeeeeeeeee",
    {},
    { ...options(T2), newEntryId: "pm_222222222222" },
  )
  expect(secondConfirmed.ok).toBe(true)
  if (secondConfirmed.ok && secondConfirmed.state === "confirmed") {
    expect(secondConfirmed.one_time_note === undefined).toBe(true)
  } else {
    throw new Error("预期第二次确认成功")
  }
})

test("FR-044 文案口径：无内部术语，确认卡与工作足迹固定短语、定位语只出现三处", async () => {
  expect(MEMORY_COPY.CONFIRM_COPY.header).toBe("记忆提议 · AI 想记住")
  expect(MEMORY_COPY.CONFIRM_COPY.keepInProjectNote).toBe("只在这个项目里生效，其他项目看不到")
  expect(MEMORY_COPY.CONFIRM_COPY.footer).toBe(
    "只存入『我的记忆』，仅你本人可见，不写入项目文件；确认后下一条消息生效。不点就一直留作待确认，不设默认选项",
  )
  expect(MEMORY_COPY.FOOTPRINT_COPY.privacyNote).toBe(
    "只记项目类型、时间范围和产出类型，不记案件名、人名、金额",
  )
  expect(MEMORY_COPY.FOOTPRINT_COPY.closeNote).toBe("关闭后不再汇总，可随时重开")
  expect(MEMORY_COPY.FOOTPRINT_COPY.disabledHint).toBe("关闭后不再汇总，也不展示；可随时重开")

  const copyValues = collectStringValues(MEMORY_COPY)
  const forbidden = [
    "frontmatter",
    "proposal",
    "fingerprint",
    "_inbox",
    "_archive",
    "_index.json",
    "_conflicts.json",
    "_promotions.json",
    "memory_search",
    "memory_propose",
    "oh_personal_memory",
  ]
  for (const value of copyValues) {
    for (const term of forbidden) expect(value.toLowerCase().includes(term)).toBe(false)
  }

  const confirmCard = await repoFile("packages/app/src/personal-memory/memory-confirm-card.tsx")
  expect(confirmCard.includes("CONFIRM_COPY.footer")).toBe(true)
  expect(confirmCard.includes("CONFIRM_COPY.keepInProjectNote")).toBe(true)
  expect(confirmCard.includes("CONFIRM_COPY.confirm")).toBe(true)
  expect(confirmCard.includes("CONFIRM_COPY.edit")).toBe(true)
  expect(confirmCard.includes("CONFIRM_COPY.keepInProject")).toBe(true)
  expect(confirmCard.includes("CONFIRM_COPY.reject")).toBe(true)
  const footprint = await repoFile("packages/app/src/personal-memory/memory-footprint.tsx")
  expect(footprint.includes("FOOTPRINT_COPY.privacyNote")).toBe(true)
  expect(footprint.includes("FOOTPRINT_COPY.disabledHint")).toBe(true)
  expect(footprint.includes("FOOTPRINT_COPY.closeNote")).toBe(true)

  const placement = [...new Set(collectStringValues(MEMORY_COPY))].filter((value) => value === MEMORY_COPY.POSITIONING_LINE)
  expect(placement.length).toBe(1)
  const center = await repoFile("packages/app/src/personal-memory/memory-center.tsx")
  const form = await repoFile("packages/app/src/personal-memory/memory-form.tsx")
  expect(center.includes("POSITIONING_LINE")).toBe(true)
  expect(form.includes("FORM_COPY.positioning")).toBe(true)
  const session = await repoFile("packages/app/src/ai-session/session-panel.tsx")
  expect(session.includes(MEMORY_COPY.POSITIONING_LINE)).toBe(false)
})

test("FR-045 读取失败与空态区分：页面固定「读取失败」、注入不生效不阻塞且日志不泄正文", async () => {
  expect(MEMORY_COPY.NAV_COPY.readFailed).toBe("读取失败")
  expect(MEMORY_COPY.CENTER_COPY.readFailed).toBe("读取失败")
  expect(MEMORY_COPY.PENDING_COPY.readFailed).toBe("读取失败")
  expect(MEMORY_COPY.FOOTPRINT_COPY.readFailed).toBe("读取失败")
  expect(MEMORY_COPY.ALERT_COPY.failed).toBe("记忆提议：失败")
  expect(MEMORY_COPY.ALERT_COPY.detailFailed).toBe("记忆提议读取失败")
  const center = await repoFile("packages/app/src/personal-memory/memory-center.tsx")
  expect(center.includes("CENTER_COPY.readFailed")).toBe(true)
  expect(center.includes("data-slot=\"memory-center-empty\"")).toBe(true)

  const root = await tempDir()
  await init(root, USER_A)
  const secret = "正文哨兵-T018-读取失败不得泄漏"
  const created = await createEntry(
    root,
    USER_A,
    {
      id: "pm_333333333333",
      kind: "preference",
      scope: "global",
      title: "读取失败哨兵",
      body: secret,
      source: { type: "manual", ref: USER_A },
    },
    options(T0),
  )
  expect(created.ok).toBe(true)

  const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
  const result = await renderPersonalMemoryInjection(root, USER_A, {
    sessionID: "ses_t018_readfail",
    env: {},
    now: () => new Date(T1),
    deps: {
      readDir: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      },
    },
    log: (message, details) => {
      logs.push(details === undefined ? { message } : { message, details })
    },
  })
  expect(result.rendered === undefined).toBe(true)
  expect(result.errorCode).toBe("read_failed")
  expect(result.injectedCount).toBe(0)
  const failureLogs = logs.filter((entry) => entry.message === INJECTION_READ_FAILED_MESSAGE)
  expect(failureLogs.length).toBe(1)
  expect(failureLogs[0].details).toEqual({
    user_id: USER_A,
    session_id: "ses_t018_readfail",
    error_code: "permission",
  })
  expect(JSON.stringify(logs).includes(secret)).toBe(false)

  // 空目录（尚未初始化）是空态而非失败：不注入但不带 errorCode
  const emptyRoot = await tempDir()
  const empty = await renderPersonalMemoryInjection(emptyRoot, USER_A, {
    sessionID: "ses_t018_empty",
    env: {},
    now: () => new Date(T1),
  })
  expect(empty.rendered === undefined).toBe(true)
  expect(empty.errorCode === undefined).toBe(true)
  expect(empty.injectedCount).toBe(0)
})

test("FR-050 常驻用量与被动超期：注入旁路只改索引统计，不改条目文件、不自动删除", async () => {
  const root = await tempDir()
  await init(root, USER_A)
  const entryFile = entryPath(root, USER_A, "preference", "pm_444444444444")
  const created = await createEntry(
    root,
    USER_A,
    {
      id: "pm_444444444444",
      kind: "preference",
      scope: "global",
      title: "结论先行",
      body: "先给结论，再给依据。",
      review_at: "2026-01-01T00:00:00Z",
      source: { type: "manual", ref: USER_A },
    },
    options(T0),
  )
  expect(created.ok).toBe(true)
  const beforeBytes = await readFile(entryFile, "utf8")

  const injected = await renderPersonalMemoryInjection(root, USER_A, {
    sessionID: "ses_t018_stats",
    env: {},
    now: () => new Date(T1),
  })
  expect(injected.injectedCount).toBe(1)
  expect(injected.rendered?.includes("结论先行")).toBe(true)

  const afterBytes = await readFile(entryFile, "utf8")
  expect(afterBytes).toBe(beforeBytes)
  const after = await readIndex(root, USER_A, options(T1))
  expect(after.ok).toBe(true)
  if (after.ok) {
    expect(after.index.stats["pm_444444444444"]?.injected_count).toBe(1)
    expect(after.index.stats["pm_444444444444"]?.last_injected_at).toBe(T1)
    expect(after.index.usage.rules_count).toBe(1)
    expect(after.index.entries["pm_444444444444"]?.status).toBe("active")
    expect(after.index.entries["pm_444444444444"]?.review_at).toBe("2026-01-01T00:00:00Z")
  }
  const scan = await scanEntries(root, USER_A)
  expect(scan.status).toBe("ok")
  if (scan.status === "ok") {
    expect(scan.entries.length).toBe(1)
    expect(scan.entries[0].entry.status).toBe("active")
    expect(scan.entries[0].entry.review_at).toBe("2026-01-01T00:00:00Z")
  }
})

test("FR-052 三条隐私承诺：说明逐字写入、空状态展示且三条齐全", async () => {
  const root = await tempDir()
  const paths = await init(root, USER_A)
  const readme = await readFile(paths.readme, "utf8")
  expect(readme.includes("1. 仅本人可见——管理员默认只看元数据，看正文须填理由、二次确认并留痕，且管理员不能改删。")).toBe(true)
  expect(readme.includes("2. 案件事实、证据、业务数据永不进入。")).toBe(true)
  expect(readme.includes("3. 随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存。")).toBe(true)

  expect(MEMORY_COPY.EMPTY_COPY.privacyTitle).toBe("三条隐私承诺")
  expect(MEMORY_COPY.EMPTY_COPY.privacyLines).toEqual([
    "仅本人可见（管理员默认只看元数据）",
    "案件事实、证据、业务数据永不进入",
    "随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存",
  ])
  const center = await repoFile("packages/app/src/personal-memory/memory-center.tsx")
  expect(center.includes("EMPTY_COPY.privacyTitle")).toBe(true)
  expect(center.includes("EMPTY_COPY.privacyLines")).toBe(true)
})

test("FR-053 管理员查看属第二期：v1 无管理接口/界面，审计闭集无 admin_view 且跨用户不可见", async () => {
  const allAuditActions: readonly string[] = PERSONAL_MEMORY_AUDIT_ACTIONS
  expect(allAuditActions.length).toBe(7)
  expect(allAuditActions.includes("personal_memory.admin_view")).toBe(false)

  const server = await repoFile("packages/opencode/src/server/openhive/personal-memory.ts")
  for (const token of ["/admin", "admin_view", "isAdmin", "/users/:", "audit-view"]) {
    expect(server.includes(token)).toBe(false)
  }
  const auditAdapter = await repoFile("packages/opencode/src/personal-memory/audit-adapter.ts")
  expect(auditAdapter.includes("admin_view")).toBe(false)

  const appCopy = await repoFile("packages/app/src/personal-memory/memory-copy.ts")
  expect(appCopy.includes("审计查看")).toBe(false)
  expect(appCopy.includes("管理员默认只看元数据")).toBe(true)
  const workspace = await repoFile("packages/app/src/workspace/workspace-entry.tsx")
  expect(workspace.includes("审计查看")).toBe(false)
  expect(workspace.includes("admin/entries")).toBe(false)

  // 跨用户隔离：另一个用户读不到 A 的条目
  const root = await tempDir()
  await init(root, USER_A)
  await init(root, USER_B)
  const created = await createEntry(
    root,
    USER_A,
    {
      id: "pm_555555555555",
      kind: "preference",
      scope: "global",
      title: "仅 A 可见",
      body: "仅 A 可见正文。",
      source: { type: "manual", ref: USER_A },
    },
    options(T0),
  )
  expect(created.ok).toBe(true)
  const scanB = await scanEntries(root, USER_B)
  expect(scanB.status === "empty" || (scanB.status === "ok" && scanB.entries.length === 0)).toBe(true)
})

test("FR-054 FR-055 FR-056 FR-057 FR-058 FR-059 第二期能力 v1 不提供：route not registered / no _promotions.json write", async () => {
  const appCopy = await repoFile("packages/app/src/personal-memory/memory-copy.ts")
  for (const token of ["提升为单位共享", "批量确认", "审计查看", "已提升为资产", "reviewReminder"]) {
    expect(appCopy.includes(token)).toBe(false)
  }
  const memoryApi = await repoFile("packages/app/src/personal-memory/memory-api.ts")
  for (const token of ["/promote", "batch-confirm", "/backup", "/admin", "review-remind"]) {
    expect(memoryApi.includes(token)).toBe(false)
  }
  const controller = await repoFile("packages/app/src/personal-memory/memory-controller.ts")
  for (const token of ["promote", "batchConfirm", "adminView", "reviewReminder"]) {
    expect(controller.includes(token)).toBe(false)
  }
  const server = await repoFile("packages/opencode/src/server/openhive/personal-memory.ts")
  for (const token of ["/promote", "batch-confirm", "/backup", "/reminder", "adminView"]) {
    expect(server.includes(token)).toBe(false)
  }
  const serverAdds = server.match(/router\.add\(/g) ?? []
  expect(serverAdds.length).toBe(25)

  // 第二期占位 _promotions.json 正常流程完全不写入
  const root = await tempDir()
  const paths = await init(root, USER_A)
  const promotionsBefore = await readFile(paths.promotions, "utf8")
  expect(JSON.parse(promotionsBefore)).toEqual({ version: 1, promotions: [] })
  await createEntry(
    root,
    USER_A,
    {
      id: "pm_666666666666",
      kind: "experience",
      scope: "global",
      title: "可提升类别也不在 v1 提升",
      body: "仅保存在个人记忆。",
      source: { type: "manual", ref: USER_A },
    },
    options(T0),
  )
  const proposal = await createProposal(root, USER_A, proposalInput({ id: "pr_ffffffffffff" }), options(T0))
  expect(proposal.ok).toBe(true)
  const confirmed = await confirmProposal(
    root,
    USER_A,
    "pr_ffffffffffff",
    {},
    { ...options(T1), newEntryId: "pm_777777777777" },
  )
  expect(confirmed.ok).toBe(true)
  expect(await readFile(paths.promotions, "utf8")).toBe(promotionsBefore)
  const promotionsAfter: unknown = JSON.parse(await readFile(paths.promotions, "utf8"))
  expect(promotionsAfter).toEqual({ version: 1, promotions: [] })
})

test("FR-060 全部本地运行：静态扫描无外发网络/遥测，模型仅在显式注入时使用", async () => {
  const files = [
    ...(await collectFiles(join(REPO_ROOT, "packages/opencode/src/personal-memory"), ".ts")),
    join(REPO_ROOT, "packages/opencode/src/tool/personal-memory.ts"),
    join(REPO_ROOT, "packages/opencode/src/server/openhive/personal-memory.ts"),
  ]
  expect(files.length).toBeGreaterThan(10)
  const forbidden = [
    /\bfetch\s*\(/,
    /node:http/,
    /from\s+["']https?["']/,
    /node:net/,
    /node:dns/,
    /["']axios["']/,
    /["']undici["']/,
    /WebSocket/,
    /XMLHttpRequest/,
    /sendBeacon/,
    /telemetry/i,
    /opentelemetry/i,
  ]
  for (const file of files) {
    const source = await readFile(file, "utf8")
    for (const pattern of forbidden) {
      expect(pattern.test(source)).toBe(false)
    }
    const withoutLocalhost = source
      .replaceAll('"http://localhost/"', '""')
      .replaceAll('"http://localhost"', '""')
    expect(/https?:\/\//.test(withoutLocalhost)).toBe(false)
    if (file.endsWith("server/openhive/personal-memory.ts")) {
      expect(source.includes("http://localhost")).toBe(true)
    }
  }

  const modelSeam = await repoFile("packages/opencode/src/personal-memory/model.ts")
  expect(modelSeam.includes('resolveModel("task")')).toBe(true)
  expect(modelSeam.includes("resolveTaskModelFactory")).toBe(true)
  const judgeAi = await repoFile("packages/opencode/src/personal-memory/judge-ai.ts")
  expect(judgeAi.includes("建调用模型")).toBe(true)
  const worker = await repoFile("packages/opencode/src/personal-memory/checkpoint-worker.ts")
  expect(worker.includes("createAiJudgeFromModel")).toBe(true)
  expect(worker.includes("options.judge ?? createAiJudgeFromModel(options.modelFactory ?? (() => undefined))")).toBe(true)
  const tool = await repoFile("packages/opencode/src/tool/personal-memory.ts")
  expect(tool.includes("resolveTaskModelFactory")).toBe(true)
  expect(tool.includes("createAiJudgeFromModel(factory ?? (() => undefined))")).toBe(true)
})
