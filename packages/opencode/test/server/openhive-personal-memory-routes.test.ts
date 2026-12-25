import { afterAll, beforeAll, describe, expect } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { migrate } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { recordProject } from "@opencode-ai/auth/project-member"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"
import { personalMemoryConfig } from "../../src/personal-memory/constants"
import { createEntry, type CreateEntryInput, type EntryServiceOptions } from "../../src/personal-memory/entries"
import { personalMemoryPaths } from "../../src/personal-memory/paths"
import { clearScenarioTagCache } from "../../src/personal-memory/scenario"
import {
  confirmProposal,
  createProposal,
  ONE_TIME_NOTE,
  type CreateProposalInput,
} from "../../src/personal-memory/proposals"
import { testEffect } from "../lib/effect"

/**
 * 027 · 个人记忆核心 HTTP 出口（T007）：`/openhive/personal-memory/*`。
 *
 * 夹具沿用 `openhive-case-ui-routes.test.ts`：真应用层（`HttpApiApp.routes`）＋ `ConfigProvider`
 * ＋ Cookie 身份；用户 id 必须 ASCII（网关会把它塞进 `x-user-id` 请求头）。
 * 所有落盘只在 mkdtemp 临时沙箱里；种子优先走领域函数（不复制存储格式）。
 */

const test = testEffect(Layer.empty)
const it = test.live
const SECRET = "p7m8e9m0o1r2y3r4o5u6t7e8s9a0b1c2d3"

const 我: TokenSubject = { id: "u-pm-me", policeNo: "970101", name: "甲民警", isAdmin: false }
const 别人: TokenSubject = { id: "u-pm-other", policeNo: "970102", name: "乙民警", isAdmin: false }
const 空用户: TokenSubject = { id: "u-pm-empty", policeNo: "970103", name: "丙民警", isAdmin: false }
const 预算用户: TokenSubject = { id: "u-pm-budget", policeNo: "970104", name: "戊民警", isAdmin: false }
const 条目用户: TokenSubject = { id: "u-pm-entries", policeNo: "970105", name: "己民警", isAdmin: false }
const 列表用户: TokenSubject = { id: "u-pm-list", policeNo: "970106", name: "庚民警", isAdmin: false }
const 超限用户: TokenSubject = { id: "u-pm-over", policeNo: "970107", name: "辛民警", isAdmin: false }
const 提议用户: TokenSubject = { id: "u-pm-proposals", policeNo: "970108", name: "壬民警", isAdmin: false }
const 整理用户: TokenSubject = { id: "u-pm-tidy", policeNo: "970109", name: "癸民警", isAdmin: false }
const 冲突用户: TokenSubject = { id: "u-pm-conflicts", policeNo: "970110", name: "子民警", isAdmin: false }
const 四选用户: TokenSubject = { id: "u-pm-resolve", policeNo: "970111", name: "丑民警", isAdmin: false }
const 损坏用户: TokenSubject = { id: "u-pm-corrupt-read", policeNo: "970112", name: "寅民警", isAdmin: false }
const 闸用户: TokenSubject = { id: "u-pm-fix-gate", policeNo: "970113", name: "卯民警", isAdmin: false }
const 上下文用户: TokenSubject = { id: "u-pm-fix-ctx", policeNo: "970114", name: "辰民警", isAdmin: false }
const 截断用户: TokenSubject = { id: "u-pm-fix-trunc", policeNo: "970115", name: "巳民警", isAdmin: false }
const 冲突快照用户: TokenSubject = { id: "u-pm-fix-old", policeNo: "970116", name: "午民警", isAdmin: false }

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-pm-routes-"))
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restorePoolMax = restorePoint({ PG_POOL_MAX: "1" })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

afterAll(restoreWs)
afterAll(restoreDefaultPassword)
afterAll(restorePoolMax)
afterAll(restoreWorker)
afterAll(() => rmSync(沙箱根, { recursive: true, force: true }))

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of [
    我,
    别人,
    空用户,
    预算用户,
    条目用户,
    列表用户,
    超限用户,
    提议用户,
    整理用户,
    冲突用户,
    四选用户,
    损坏用户,
    闸用户,
    上下文用户,
    截断用户,
    冲突快照用户,
  ]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
    `)
  }
  await recordProject(pg.db, { projectId: "p-fw-ctx", name: "合成项目甲", type: "private" })
})

afterAll(async () => {
  await pg?.stop()
})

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
    Effect.promise(() => Promise.resolve(handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)))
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

const 根 = workspaceRoot(process.env)
const 宽预算配置 = personalMemoryConfig({
  ...process.env,
  OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET: "100000",
  OPENHIVE_PERSONAL_MEMORY_RULES_MAX_ENTRIES: "100",
})

const 造条目 = (
  userId: string,
  input: Partial<CreateEntryInput> & Pick<CreateEntryInput, "id" | "title" | "body">,
  options: EntryServiceOptions = {},
) =>
  createEntry(
    根,
    userId,
    {
      kind: "preference",
      scope: "global",
      ...input,
    },
    { config: 宽预算配置, ...options },
  )

let 提议序号 = 0
const 造提议 = (userId: string, input: Partial<CreateProposalInput> = {}) => {
  提议序号 += 1
  const n = 提议序号.toString().padStart(4, "0")
  return createProposal(根, userId, {
    action: "create",
    kind: "preference",
    kind_reason: "用户明确表达了固定输出偏好",
    scope: "global",
    title: `偏好提议 ${n}`,
    body: "回答时先给结论，再给依据。",
    source: { type: "conversation", ref: `ses_private_ref_${n}` },
    confidence: "INFERRED",
    applicable_when: "任何分析任务",
    not_applicable_when: "用户要求仅列事实时",
    target_entry_id: null,
    check_result: { nonFact: "pass", deterministicHits: [] },
    project_id: null,
    pre_approved: false,
    message_id: `msg_${n}`,
    session_id: `ses_${n}`,
    ...input,
  })
}

function 塞满常驻预算(userId: string) {
  return Effect.promise(async () => {
    for (let i = 0; i < 40; i += 1) {
      const r = await 造条目(userId, {
        id: `pm_tr${i.toString().padStart(10, "0")}`,
        kind: "iron_rule",
        scope: "global",
        title: `规矩${i}`,
        body: `${"细".repeat(140)}${i}`,
      })
      if (!r.ok) throw new Error(`seed failed: ${r.code} ${r.message}`)
    }
  })
}

describe("027 · 个人记忆 HTTP 出口", () => {
  // ── 微步骤 1：overview / alerts ──

  it("overview：空目录 ⇒ state=empty 且所有计数为 0、默认预算与阈值口径固定", () =>
    Effect.gen(function* () {
      const res = yield* 发(空用户, "/openhive/personal-memory/overview")
      expect(res.status).toBe(200)
      const body = yield* 读回<Record<string, unknown>>(res)
      expect(body).toEqual({
        ok: true,
        state: "empty",
        usage: {
          rules_chars: 0,
          rules_count: 0,
          rules_budget_chars: 5000,
          rules_budget_count: 50,
          truncated_count: 0,
          scope_distribution: { global: 0, scenario: 0, project: 0 },
        },
        pending_count: 0,
        deferred_count: 0,
        conflict_open_count: 0,
        duplicate_title_count: 0,
        overdue_review_count: 0,
        first_remember_explained: false,
        search_budget: { limit: 6000 },
      })
    }),
  )

  it("FR-050 overview：有数据时口径 = 全量 active 常驻条目（作用域分布 / 到期复核 / 重复标题 / 待确认与延后 / 首次说明推导）", () =>
    Effect.gen(function* () {
      const userId = 别人.id
      // 3 条 active 规则（global ×2 + project:p-dup ×1，其中 project 那条已过复核期），
      // 1 条 memory（不参与常驻用量），1 条 disabled 规则（不参与常驻）。
      let 待确认提议id = ""
      yield* Effect.promise(async () => {
        for (const [id, title, scope, review_at] of [
          ["pm_ov0000000001", "结论先行", "global", null],
          ["pm_ov0000000002", "结论先行", "project:p-dup", "2020-01-01T00:00:00Z"],
          ["pm_ov0000000003", "常用习惯", "global", null],
        ] as const) {
          const r = await 造条目(userId, {
            id,
            title,
            body: "先给结论，再给依据。",
            kind: id === "pm_ov0000000003" ? "habit" : "preference",
            scope,
            ...(review_at !== null ? { review_at } : {}),
          })
          if (!r.ok) throw new Error(`seed failed: ${r.code} ${r.message}`)
        }
        const memory = await 造条目(userId, {
          id: "pm_ov0000000005",
          title: "常用方法",
          body: "资料类条目不计入常驻用量。",
          kind: "method",
          scope: "global",
        })
        if (!memory.ok) throw new Error(`seed failed: ${memory.code} ${memory.message}`)
        const disabled = await 造条目(userId, {
          id: "pm_ov0000000004",
          title: "已停用规矩",
          body: "停用状态不参与常驻用量。",
          scope: "scenario:private",
        })
        if (!disabled.ok) throw new Error(disabled.message)
        const { disableEntry } = await import("../../src/personal-memory/entries")
        const off = await disableEntry(根, userId, "pm_ov0000000004", {}, { config: 宽预算配置 })
        if (!off.ok) throw new Error(off.message)

        const p1 = await 造提议(userId)
        const p2 = await 造提议(userId, { title: "待确认二", body: "第二条待确认。" })
        const p3 = await 造提议(userId, { title: "待确认三", body: "第三条待确认。" })
        if (!p1.ok || p1.deduped) throw new Error("proposal 1 failed")
        if (!p2.ok || p2.deduped) throw new Error("proposal 2 failed")
        if (!p3.ok || p3.deduped) throw new Error("proposal 3 failed")
        待确认提议id = p1.proposal_id
        const { deferProposal } = await import("../../src/personal-memory/proposals")
        const defer = await deferProposal(根, userId, p3.proposal_id)
        if (!defer.ok) throw new Error(defer.message)
      })

      const res = yield* 发(别人, "/openhive/personal-memory/overview")
      expect(res.status).toBe(200)
      const body = yield* 读回<{
        ok: boolean
        state: string
        usage: { rules_count: number; truncated_count: number; scope_distribution: Record<string, number> }
        pending_count: number
        deferred_count: number
        duplicate_title_count: number
        overdue_review_count: number
        first_remember_explained: boolean
      }>(res)
      expect(body.ok).toBe(true)
      expect(body.state).toBe("ok")
      expect(body.usage.rules_count).toBe(3)
      expect(body.usage.scope_distribution).toEqual({ global: 2, scenario: 0, project: 1 })
      // 默认全局上下文：global "结论先行" 与 project:p-dup 不重名，无截断；project 条目不在该上下文。
      expect(body.usage.truncated_count).toBe(0)
      expect(body.pending_count).toBe(2)
      expect(body.deferred_count).toBe(1)
      expect(body.overdue_review_count).toBe(1)
      // 两条 active 同名「结论先行」（global + project:p-dup）⇒ 多出 1 条。
      expect(body.duplicate_title_count).toBe(1)
      // 只有 pending/deferred，没有 confirmed ⇒ false。
      expect(body.first_remember_explained).toBe(false)

      // 带 project 上下文：两条同名都在上下文内，窄（project）胜出、宽（global）算未加载 ⇒ truncated_count=1。
      const withProject = yield* 读回<{
        usage: { truncated_count: number }
      }>(yield* 发(别人, "/openhive/personal-memory/overview?project=p-dup"))
      expect(withProject.usage.truncated_count).toBe(1)

      // 确认一条提议后 ⇒ first_remember_explained 变 true（同口径推导）。
      const 确认 = yield* Effect.promise(() => confirmProposal(根, userId, 待确认提议id))
      expect(确认.ok).toBe(true)
      if (!确认.ok) throw new Error(确认.message)
      expect(确认.state).toBe("confirmed")
      const after = yield* 读回<{ first_remember_explained: boolean; pending_count: number }>(
        yield* 发(别人, "/openhive/personal-memory/overview"),
      )
      expect(after.first_remember_explained).toBe(true)
      expect(after.pending_count).toBe(1)
    }),
  )

  it("overview：常驻预算超限时按条/字数整条截断并给出 truncated_count", () =>
    Effect.gen(function* () {
      const userId = 预算用户.id
      // 40 条 140 字正文的 global 规矩，全量渲染必然超过 5000 字默认预算（条数未超 50）。
      yield* Effect.promise(async () => {
        for (let i = 0; i < 40; i += 1) {
          const r = await 造条目(userId, {
            id: `pm_tr${i.toString().padStart(10, "0")}`,
            kind: "iron_rule",
            scope: "global",
            title: `规矩${i}`,
            body: `${"细".repeat(140)}${i}`,
          })
          if (!r.ok) throw new Error(`seed failed: ${r.code} ${r.message}`)
        }
      })
      const res = yield* 发(预算用户, "/openhive/personal-memory/overview")
      expect(res.status).toBe(200)
      const body = yield* 读回<{
        usage: { rules_chars: number; rules_count: number; rules_budget_chars: number; truncated_count: number }
      }>(res)
      expect(body.usage.rules_count).toBe(40)
      expect(body.usage.rules_budget_chars).toBe(5000)
      expect(body.usage.rules_chars).toBeGreaterThan(5000)
      expect(body.usage.truncated_count).toBeGreaterThan(0)
      expect(body.usage.truncated_count).toBeLessThan(40)
    }),
  )

  it("alerts：待确认计数只算 pending（不含 deferred）；无提议 ⇒ 0", () =>
    Effect.gen(function* () {
      const 空 = yield* 读回<{ ok: boolean; state: string; pending_count: number }>(
        yield* 发(我, "/openhive/personal-memory/alerts"),
      )
      expect(空).toEqual({ ok: true, state: "ok", pending_count: 0 })

      yield* Effect.promise(async () => {
        const a = await 造提议(我.id, { title: "待确认甲", body: "甲内容。" })
        const b = await 造提议(我.id, { title: "待确认乙", body: "乙内容。" })
        const c = await 造提议(我.id, { title: "延后丙", body: "丙内容。" })
        if (!a.ok || a.deduped || !b.ok || b.deduped || !c.ok || c.deduped) throw new Error("seed pending failed")
        const { deferProposal } = await import("../../src/personal-memory/proposals")
        const d = await deferProposal(根, 我.id, c.proposal_id)
        if (!d.ok) throw new Error(d.message)
      })

      const 有 = yield* 读回<{ ok: boolean; state: string; pending_count: number }>(
        yield* 发(我, "/openhive/personal-memory/alerts"),
      )
      expect(有).toEqual({ ok: true, state: "ok", pending_count: 2 })
    }),
  )

  it("alerts 读取失败 ⇒ 500 read_failed（不回 0）", () =>
    Effect.gen(function* () {
      const userId = "u-pm-corrupt"
      yield* Effect.promise(async () => {
        await pg!.db.execute(sql`
          insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
          values (${userId}, '970199', '丁民警', 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
        `)
        // 个人记忆「目录」位置被一个普通文件占住 ⇒ 探测得到 read_failed（不是目录）。
        mkdirSync(join(根, userId, ".openhive"), { recursive: true })
        writeFileSync(join(根, userId, ".openhive", "personal-memory"), "not a directory", "utf8")
      })
      const subject: TokenSubject = { id: userId, policeNo: "970199", name: "丁民警", isAdmin: false }
      const res = yield* 发(subject, "/openhive/personal-memory/alerts")
      expect(res.status).toBe(500)
      expect(yield* 读回<{ ok: boolean; code: string; error: string }>(res)).toEqual({
        ok: false,
        code: "read_failed",
        error: "读取失败",
      })
    }),
  )
})

interface EntryView {
  id: string
  kind: string
  kind_label: string
  scope: string
  status: string
  title: string
  body: string
  source: { type: string; label: string }
  confirmed_at: string | null
  created_at: string
  updated_at: string
  review_at: string | null
  supersedes: string | null
  superseded_by: string | null
  confidence: string
  usage_count: number
  archive_meta: unknown
}

interface EntryCard {
  id: string
  kind: string
  kind_label: string
  scope: string
  status: string
  title: string
  excerpt: string
  updated_at: string
  review_at: string | null
  overdue: boolean
  source_type: string
  source_label: string
  usage_count: number
  loaded: boolean
  supersedes: string | null
  superseded_by: string | null
}

interface 失败体 {
  ok: boolean
  code: string
  error: string
  current_updated_at?: string
  updated_at?: string
  usage?: { rules_count: number; rules_chars: number; rules_budget_chars: number; rules_budget_count: number }
  [key: string]: unknown
}

const 条目路径 = (id: string, 动作?: string) =>
  `/openhive/personal-memory/entries/${id}${动作 === undefined ? "" : `/${动作}`}`

describe("027 · 个人记忆条目出口（C-API-2）", () => {
  it("entries：POST 新增 201（手动来源 / CONFIRMED），列表与详情字段口径一致", () =>
    Effect.gen(function* () {
      const res = yield* 发JSON(条目用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "条目甲",
        body: "先给结论，再给依据。",
      })
      expect(res.status).toBe(201)
      const body = yield* 读回<{ ok: boolean; entry: EntryView }>(res)
      expect(body.ok).toBe(true)
      const entry = body.entry
      expect(entry.id.startsWith("pm_")).toBe(true)
      expect(entry.kind).toBe("preference")
      expect(entry.kind_label).toBe("偏好")
      expect(entry.scope).toBe("global")
      expect(entry.status).toBe("active")
      expect(entry.title).toBe("条目甲")
      expect(entry.body).toBe("先给结论，再给依据。")
      expect(entry.source).toEqual({ type: "manual", label: "手动添加" })
      expect(entry.confidence).toBe("CONFIRMED")
      expect(entry.review_at === null).toBe(true)
      expect(entry.supersedes === null).toBe(true)
      expect(entry.superseded_by === null).toBe(true)
      expect(entry.archive_meta === null).toBe(true)

      const detailRes = yield* 发(条目用户, 条目路径(entry.id))
      expect(detailRes.status).toBe(200)
      const detail = yield* 读回<{ ok: boolean; entry: EntryView }>(detailRes)
      expect(detail.ok).toBe(true)
      expect(detail.entry.id).toBe(entry.id)
      expect(detail.entry.body).toBe("先给结论，再给依据。")
      expect(detail.entry.usage_count).toBe(0)
      expect(detail.entry.confirmed_at).toBe(entry.confirmed_at)
      expect(detail.entry.created_at).toBe(entry.created_at)
      expect(detail.entry.updated_at).toBe(entry.updated_at)

      const listRes = yield* 发(条目用户, "/openhive/personal-memory/entries?include_truncated=true")
      expect(listRes.status).toBe(200)
      const list = yield* 读回<{ ok: boolean; entries: EntryCard[]; total: number }>(listRes)
      expect(list.ok).toBe(true)
      expect(list.total).toBe(1)
      expect(list.entries.length).toBe(1)
      const card = list.entries[0]!
      expect(card.id).toBe(entry.id)
      expect(card.kind).toBe("preference")
      expect(card.kind_label).toBe("偏好")
      expect(card.status).toBe("active")
      expect(card.title).toBe("条目甲")
      expect(card.excerpt).toBe("先给结论，再给依据。")
      expect(card.source_type).toBe("manual")
      expect(card.source_label).toBe("手动添加")
      expect(card.usage_count).toBe(0)
      expect(card.loaded).toBe(true)
      expect(card.overdue).toBe(false)
      expect(card.supersedes === null).toBe(true)
      expect(card.superseded_by === null).toBe(true)
    }),
  )

  it("entries：POST 校验失败按 HTTP 状态与稳定错误码返回（400），失败不留半条", () =>
    Effect.gen(function* () {
      const 前 = yield* 读回<{ total: number }>(
        yield* 发(条目用户, "/openhive/personal-memory/entries"),
      )
      const 坏请求: Array<[unknown, number, string]> = [
        [{ kind: "preference", scope: "global", title: "长".repeat(31), body: "短" }, 400, "title_too_long"],
        [{ kind: "preference", scope: "global", title: "长正文", body: "长".repeat(151) }, 400, "body_too_long"],
        [{ kind: "bogus", scope: "global", title: "类别非法", body: "短" }, 400, "invalid_kind"],
        [{ kind: "preference", scope: "everywhere", title: "作用域非法", body: "短" }, 400, "invalid_scope"],
        [{ kind: "preference", scope: "global", title: "缺正文" }, 400, "bad_request"],
        [{ kind: "preference", scope: "global", title: 123, body: "短" }, 400, "bad_request"],
      ]
      for (const [payload, status, code] of 坏请求) {
        const res = yield* 发JSON(条目用户, "/openhive/personal-memory/entries", "POST", payload)
        expect(res.status).toBe(status)
        const body = yield* 读回<失败体>(res)
        expect(body.ok).toBe(false)
        expect(body.code).toBe(code)
        expect(typeof body.error).toBe("string")
        expect(body.error.length).toBeGreaterThan(0)
      }
      const 半截 = yield* 发(条目用户, "/openhive/personal-memory/entries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      })
      expect(半截.status).toBe(400)
      expect((yield* 读回<失败体>(半截)).code).toBe("bad_request")
      const 后 = yield* 读回<{ total: number }>(
        yield* 发(条目用户, "/openhive/personal-memory/entries"),
      )
      expect(后.total).toBe(前.total)
    }),
  )

  it("entries：常驻预算超限 ⇒ 409 rules_budget_exceeded 并带 usage", () =>
    Effect.gen(function* () {
      yield* 塞满常驻预算(超限用户.id)
      const res = yield* 发JSON(超限用户, "/openhive/personal-memory/entries", "POST", {
        kind: "habit",
        scope: "global",
        title: "再来一条",
        body: "已经超预算。",
      })
      expect(res.status).toBe(409)
      const body = yield* 读回<失败体>(res)
      expect(body.ok).toBe(false)
      expect(body.code).toBe("rules_budget_exceeded")
      expect(typeof body.error).toBe("string")
      expect(body.usage).toBeDefined()
      expect(body.usage!.rules_budget_chars).toBe(5000)
      expect(body.usage!.rules_budget_count).toBe(50)
      // 领域预算判定的 usage 按「加入候选之后」计算（40 条已有 + 1 条候选 = 41）。
      expect(body.usage!.rules_count).toBe(41)
      expect(body.usage!.rules_chars).toBeGreaterThan(5000)
    }),
  )

  it("entries：列表筛选（group / kind / scope / status / q）与摘要 / 来源标签 / 加载标记口径", () =>
    Effect.gen(function* () {
      const userId = 列表用户.id
      const 规矩 = yield* 发JSON(列表用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "全局偏好",
        body: "结论先行，先列提纲。",
      })
      expect(规矩.status).toBe(201)
      const 规矩id = (yield* 读回<{ entry: EntryView }>(规矩)).entry.id

      const 停用 = yield* 发JSON(列表用户, "/openhive/personal-memory/entries", "POST", {
        kind: "conduct",
        scope: "global",
        title: "待停用",
        body: "会被停用。",
      })
      expect(停用.status).toBe(201)
      const 停用id = (yield* 读回<{ entry: EntryView }>(停用)).entry.id
      const 已停 = yield* 发JSON(列表用户, 条目路径(停用id, "disable"), "POST", { reason: "manual" })
      expect(已停.status).toBe(200)

      const 归档 = yield* 发JSON(列表用户, "/openhive/personal-memory/entries", "POST", {
        kind: "habit",
        scope: "global",
        title: "待归档",
        body: "会被软删除。",
      })
      expect(归档.status).toBe(201)
      const 归档id = (yield* 读回<{ entry: EntryView }>(归档)).entry.id
      const 软删 = yield* 发JSON(列表用户, 条目路径(归档id, "delete"), "POST", { hard: false })
      expect(软删.status).toBe(200)

      yield* Effect.promise(async () => {
        const memory = await 造条目(userId, {
          id: "pm_lst000000001",
          kind: "method",
          scope: "global",
          title: "长方法",
          body: "长".repeat(200),
          source: { type: "conversation", ref: "ses_sensitive_ref_123" },
        })
        if (!memory.ok) throw new Error(`seed memory failed: ${memory.code} ${memory.message}`)
        const projectEntry = await 造条目(userId, {
          id: "pm_lst000000002",
          kind: "knowledge",
          scope: "project:p-lst",
          title: "项目知识",
          body: "只在项目里。",
          source: { type: "project", ref: "p-lst-secret-ref" },
        })
        if (!projectEntry.ok) throw new Error(`seed project entry failed: ${projectEntry.message}`)
      })

      const 全量 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(列表用户, "/openhive/personal-memory/entries"),
      )
      expect(全量.total).toBe(3)
      expect(全量.entries.length).toBe(3)
      const 方法卡 = 全量.entries.find((item) => item.id === "pm_lst000000001")!
      expect(方法卡.kind_label).toBe("方法")
      expect(方法卡.excerpt).toBe("长".repeat(150))
      expect(Array.from(方法卡.excerpt).length).toBe(150)
      expect(方法卡.source_type).toBe("conversation")
      expect(方法卡.source_label).toBe("来自会话")
      expect(方法卡.source_label.includes("ses_sensitive_ref_123")).toBe(false)
      expect(方法卡.loaded).toBe(true)
      const 项目卡 = 全量.entries.find((item) => item.id === "pm_lst000000002")!
      expect(项目卡.source_type).toBe("project")
      expect(项目卡.source_label).toBe("来自项目")
      expect(项目卡.source_label.includes("p-lst-secret-ref")).toBe(false)
      const 规矩卡 = 全量.entries.find((item) => item.id === 规矩id)!
      expect(规矩卡.loaded).toBe(true)
      expect(全量.entries.some((item) => item.id === 停用id)).toBe(false)
      expect(全量.entries.some((item) => item.id === 归档id)).toBe(false)

      const 查 = (query: string) =>
        发(列表用户, `/openhive/personal-memory/entries?${query}`).pipe(
          Effect.flatMap((res) => 读回<{ entries: EntryCard[]; total: number; ok: boolean }>(res)),
        )
      const 规矩组 = yield* 查("group=rules")
      expect(规矩组.total).toBe(1)
      expect(规矩组.entries[0]!.id).toBe(规矩id)
      const 资料组 = yield* 查("group=memory")
      expect(资料组.total).toBe(2)
      const 按类别 = yield* 查("kind=method")
      expect(按类别.total).toBe(1)
      expect(按类别.entries[0]!.id).toBe("pm_lst000000001")
      const 按全局 = yield* 查("scope=global")
      expect(按全局.total).toBe(2)
      const 按项目 = yield* 查(`scope=${encodeURIComponent("project:p-lst")}`)
      expect(按项目.total).toBe(1)
      expect(按项目.entries[0]!.id).toBe("pm_lst000000002")
      const 停用列表 = yield* 查("status=disabled")
      expect(停用列表.total).toBe(1)
      expect(停用列表.entries[0]!.id).toBe(停用id)
      expect(停用列表.entries[0]!.status).toBe("disabled")
      expect(停用列表.entries[0]!.loaded).toBe(false)
      const 归档列表 = yield* 查("status=archived")
      expect(归档列表.total).toBe(1)
      expect(归档列表.entries[0]!.id).toBe(归档id)
      expect(归档列表.entries[0]!.status).toBe("archived")
      const 搜索 = yield* 查(`q=${encodeURIComponent("结论")}`)
      expect(搜索.total).toBe(1)
      expect(搜索.entries[0]!.id).toBe(规矩id)
      const 无结果 = yield* 查(`q=${encodeURIComponent("不存在的词")}`)
      expect(无结果.total).toBe(0)

      const 过长搜索 = yield* 发(
        列表用户,
        `/openhive/personal-memory/entries?q=${encodeURIComponent("长".repeat(101))}`,
      )
      expect(过长搜索.status).toBe(400)
      expect((yield* 读回<失败体>(过长搜索)).code).toBe("bad_request")
      const 非法筛选 = yield* 发(列表用户, "/openhive/personal-memory/entries?status=bogus")
      expect(非法筛选.status).toBe(400)
    }),
  )

  it("entries：PATCH 编辑与乐观并发（缺 expected_updated_at ⇒ 400，陈旧值 ⇒ 409 conflict 带当前值）", () =>
    Effect.gen(function* () {
      const created = yield* 发JSON(条目用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "编辑前",
        body: "编辑前正文。",
      })
      expect(created.status).toBe(201)
      const entry = (yield* 读回<{ entry: EntryView }>(created)).entry

      const 缺版本 = yield* 发JSON(条目用户, 条目路径(entry.id), "PATCH", { title: "编辑后" })
      expect(缺版本.status).toBe(400)
      expect((yield* 读回<失败体>(缺版本)).code).toBe("bad_request")

      const 陈旧 = yield* 发JSON(条目用户, 条目路径(entry.id), "PATCH", {
        title: "编辑后",
        expected_updated_at: "2000-01-01T00:00:00.000Z",
      })
      expect(陈旧.status).toBe(409)
      const 冲突 = yield* 读回<失败体>(陈旧)
      expect(冲突.ok).toBe(false)
      expect(冲突.code).toBe("conflict")
      expect(冲突.current_updated_at).toBe(entry.updated_at)
      expect(冲突.updated_at).toBe(entry.updated_at)

      const 过长 = yield* 发JSON(条目用户, 条目路径(entry.id), "PATCH", {
        title: "长".repeat(31),
        expected_updated_at: entry.updated_at,
      })
      expect(过长.status).toBe(400)
      expect((yield* 读回<失败体>(过长)).code).toBe("title_too_long")

      const 无变更 = yield* 发JSON(条目用户, 条目路径(entry.id), "PATCH", {
        expected_updated_at: entry.updated_at,
      })
      expect(无变更.status).toBe(400)
      expect((yield* 读回<失败体>(无变更)).code).toBe("bad_request")

      const 成功 = yield* 发JSON(条目用户, 条目路径(entry.id), "PATCH", {
        title: "编辑后",
        body: "编辑后正文。",
        expected_updated_at: entry.updated_at,
      })
      expect(成功.status).toBe(200)
      const 改后 = (yield* 读回<{ ok: boolean; entry: EntryView }>(成功)).entry
      expect(改后.id).toBe(entry.id)
      expect(改后.title).toBe("编辑后")
      expect(改后.body).toBe("编辑后正文。")
      expect(typeof 改后.updated_at).toBe("string")

      const 详情 = yield* 读回<{ entry: EntryView }>(
        yield* 发(条目用户, 条目路径(entry.id)),
      )
      expect(详情.entry.title).toBe("编辑后")
      expect(详情.entry.body).toBe("编辑后正文。")
    }),
  )

  it("entries：correct / disable / enable / delete（软删·硬删 confirm）/ restore 全状态机与 404", () =>
    Effect.gen(function* () {
      const created = yield* 发JSON(条目用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "生命周期甲",
        body: "最初正文。",
      })
      expect(created.status).toBe(201)
      const entry = (yield* 读回<{ entry: EntryView }>(created)).entry

      const 更正 = yield* 发JSON(条目用户, 条目路径(entry.id, "correct"), "POST", {
        title: "生命周期乙",
        body: "更正后的正文。",
        expected_updated_at: entry.updated_at,
      })
      expect(更正.status).toBe(200)
      const 更正体 = yield* 读回<{ ok: boolean; entry: EntryView; superseded_entry_id: string }>(更正)
      expect(更正体.ok).toBe(true)
      expect(更正体.superseded_entry_id).toBe(entry.id)
      const 新条目 = 更正体.entry
      expect(新条目.id === entry.id).toBe(false)
      expect(新条目.supersedes).toBe(entry.id)
      expect(新条目.superseded_by === null).toBe(true)

      const 旧详情 = yield* 读回<{ entry: EntryView }>(
        yield* 发(条目用户, 条目路径(entry.id)),
      )
      expect(旧详情.entry.status).toBe("superseded")
      expect(旧详情.entry.superseded_by).toBe(新条目.id)
      expect(
        (yield* 读回<{ entries: EntryCard[] }>(yield* 发(条目用户, "/openhive/personal-memory/entries?status=superseded"))).entries.some(
          (item) => item.id === entry.id,
        ),
      ).toBe(true)

      const 停用 = yield* 发JSON(条目用户, 条目路径(新条目.id, "disable"), "POST", { reason: "manual" })
      expect(停用.status).toBe(200)
      expect((yield* 读回<{ entry: EntryView }>(停用)).entry.status).toBe("disabled")
      const 再停用 = yield* 发JSON(条目用户, 条目路径(新条目.id, "disable"), "POST", {})
      expect(再停用.status).toBe(409)
      expect((yield* 读回<失败体>(再停用)).code).toBe("invalid_state")

      const 启用 = yield* 发JSON(条目用户, 条目路径(新条目.id, "enable"), "POST", {})
      expect(启用.status).toBe(200)
      expect((yield* 读回<{ entry: EntryView }>(启用)).entry.status).toBe("active")
      const 再启用 = yield* 发JSON(条目用户, 条目路径(新条目.id, "enable"), "POST", {})
      expect(再启用.status).toBe(409)
      expect((yield* 读回<失败体>(再启用)).code).toBe("invalid_state")

      // 找回被替换的旧条目：新条目仍 active ⇒ 带 warning。
      const 找回旧 = yield* 发JSON(条目用户, 条目路径(entry.id, "restore"), "POST", {})
      expect(找回旧.status).toBe(200)
      const 找回体 = yield* 读回<{ ok: boolean; entry: EntryView; warning?: string }>(找回旧)
      expect(找回体.entry.status).toBe("active")
      expect(找回体.entry.superseded_by === null).toBe(true)
      expect(找回体.warning).toBe("superseded_by_active")

      const 软删 = yield* 发JSON(条目用户, 条目路径(entry.id, "delete"), "POST", { hard: false })
      expect(软删.status).toBe(200)
      expect((yield* 读回<{ entry: EntryView }>(软删)).entry.status).toBe("archived")
      const 归档列表 = yield* 读回<{ entries: EntryCard[] }>(
        yield* 发(条目用户, "/openhive/personal-memory/entries?status=archived"),
      )
      expect(归档列表.entries.some((item) => item.id === entry.id)).toBe(true)

      const 找回 = yield* 发JSON(条目用户, 条目路径(entry.id, "restore"), "POST", {})
      expect(找回.status).toBe(200)
      expect((yield* 读回<{ entry: EntryView }>(找回)).entry.status).toBe("active")
      const 再找回 = yield* 发JSON(条目用户, 条目路径(entry.id, "restore"), "POST", {})
      expect(再找回.status).toBe(409)
      expect((yield* 读回<失败体>(再找回)).code).toBe("invalid_state")

      const 缺确认 = yield* 发JSON(条目用户, 条目路径(新条目.id, "delete"), "POST", {
        hard: true,
        confirm: false,
      })
      expect(缺确认.status).toBe(400)
      expect((yield* 读回<失败体>(缺确认)).code).toBe("confirm_required")
      const 硬删 = yield* 发JSON(条目用户, 条目路径(新条目.id, "delete"), "POST", {
        hard: true,
        confirm: true,
      })
      expect(硬删.status).toBe(200)
      expect((yield* 读回<{ ok: boolean; entry: EntryView }>(硬删)).ok).toBe(true)
      const 已删详情 = yield* 发(条目用户, 条目路径(新条目.id))
      expect(已删详情.status).toBe(404)
      expect((yield* 读回<失败体>(已删详情)).code).toBe("not_found")

      const 未知id = yield* 发(条目用户, 条目路径("pm_zzzzzzzzzzzz"))
      expect(未知id.status).toBe(404)
      expect((yield* 读回<失败体>(未知id)).code).toBe("not_found")
      const 非法id = yield* 发(条目用户, 条目路径("not-an-id"))
      expect(非法id.status).toBe(404)
      expect((yield* 读回<失败体>(非法id)).code).toBe("not_found")
      const 修改未知 = yield* 发JSON(条目用户, 条目路径("pm_zzzzzzzzzzzz"), "PATCH", {
        title: "不存在",
        expected_updated_at: entry.updated_at,
      })
      expect(修改未知.status).toBe(404)
    }),
  )

  it("entries：跨用户 / 伪造 id 一律 404 not_found，不泄露存在性", () =>
    Effect.gen(function* () {
      const 他人 = yield* 发JSON(列表用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "他人条目",
        body: "他人才看得到。",
      })
      expect(他人.status).toBe(201)
      const 他人id = (yield* 读回<{ entry: EntryView }>(他人)).entry.id

      const 尝试: Array<[string, string, unknown?]> = [
        ["GET", 条目路径(他人id)],
        ["PATCH", 条目路径(他人id), { title: "越权改", expected_updated_at: "x" }],
        ["POST", 条目路径(他人id, "correct"), { title: "越权改", body: "x", expected_updated_at: "x" }],
        ["POST", 条目路径(他人id, "disable"), {}],
        ["POST", 条目路径(他人id, "enable"), {}],
        ["POST", 条目路径(他人id, "delete"), { hard: false }],
        ["POST", 条目路径(他人id, "restore"), {}],
      ]
      for (const [method, url, payload] of 尝试) {
        const res = payload === undefined
          ? yield* 发(条目用户, url, { method })
          : yield* 发JSON(条目用户, url, method, payload)
        expect(res.status).toBe(404)
        const body = yield* 读回<失败体>(res)
        expect(body.ok).toBe(false)
        expect(body.code).toBe("not_found")
        expect(body.error.includes("他人条目")).toBe(false)
      }
      // 本人仍能看到自己的条目未被越权操作改变。
      const 本人详情 = yield* 发(列表用户, 条目路径(他人id))
      expect(本人详情.status).toBe(200)
      expect((yield* 读回<{ entry: EntryView }>(本人详情)).entry.title).toBe("他人条目")
    }),
  )
})

interface PendingView {
  id: string
  action: string
  kind: string
  kind_label: string
  kind_reason: string
  scope: string
  title: string
  body: string
  body_excerpt: string
  body_truncated: boolean
  source_label: string
  applicable_when: string
  not_applicable_when: string
  confidence: string
  target_entry_id: string | null
  created_at: string
  state: string
  message_id: string | null
  session_id: string | null
  card_available: boolean
}

const 提议路径 = (id: string, 动作?: string) =>
  `/openhive/personal-memory/pending/${id}${动作 === undefined ? "" : `/${动作}`}`

async function 建提议(userId: string, input: Parameters<typeof 造提议>[1] = {}) {
  const result = await 造提议(userId, input)
  if (!result.ok || result.deduped) {
    throw new Error(`seed proposal failed: ${!result.ok ? result.message : "deduped"}`)
  }
  return result.proposal_id
}

describe("027 · 个人记忆待确认区出口（C-API-3）", () => {
  it("pending：列表与详情（pending + deferred、计数只算 pending、摘要截断、来源标签不外泄 ref）", () =>
    Effect.gen(function* () {
      const 长正文 = "提".repeat(250)
      const 长提议id = yield* Effect.promise(() =>
        建提议(提议用户.id, {
          kind: "method",
          title: "长提议方法",
          body: 长正文,
          source: { type: "conversation", ref: "ses_prop_secret_1" },
          message_id: "msg_long",
          session_id: "ses_long",
        }),
      )
      const 延后id = yield* Effect.promise(() =>
        建提议(提议用户.id, { title: "延后提议", body: "延后内容。" }),
      )
      yield* Effect.promise(async () => {
        const { deferProposal } = await import("../../src/personal-memory/proposals")
        const d = await deferProposal(根, 提议用户.id, 延后id)
        if (!d.ok) throw new Error(d.message)
      })

      const listRes = yield* 发(提议用户, "/openhive/personal-memory/pending")
      expect(listRes.status).toBe(200)
      const list = yield* 读回<{
        ok: boolean
        pending: PendingView[]
        pending_count: number
        tidy_hint: boolean
      }>(listRes)
      expect(list.ok).toBe(true)
      expect(list.pending.length).toBe(2)
      expect(list.pending_count).toBe(1)
      expect(list.tidy_hint).toBe(false)

      const 长卡 = list.pending.find((item) => item.id === 长提议id)!
      expect(长卡.action).toBe("create")
      expect(长卡.kind).toBe("method")
      expect(长卡.kind_label).toBe("方法")
      expect(长卡.kind_reason).toBe("用户明确表达了固定输出偏好")
      expect(长卡.scope).toBe("global")
      expect(长卡.title).toBe("长提议方法")
      expect(长卡.body).toBe(长正文)
      expect(长卡.body_excerpt).toBe("提".repeat(200))
      expect(Array.from(长卡.body_excerpt).length).toBe(200)
      expect(长卡.body_truncated).toBe(true)
      expect(长卡.source_label).toBe("来自会话")
      expect(长卡.source_label.includes("ses_prop_secret_1")).toBe(false)
      expect(长卡.applicable_when).toBe("任何分析任务")
      expect(长卡.not_applicable_when).toBe("用户要求仅列事实时")
      expect(长卡.confidence).toBe("INFERRED")
      expect(长卡.target_entry_id === null).toBe(true)
      expect(typeof 长卡.created_at).toBe("string")
      expect(长卡.state).toBe("pending")
      expect(长卡.message_id).toBe("msg_long")
      expect(长卡.session_id).toBe("ses_long")
      expect(长卡.card_available).toBe(true)

      const 延后卡 = list.pending.find((item) => item.id === 延后id)!
      expect(延后卡.state).toBe("deferred")
      expect(延后卡.body_truncated).toBe(false)
      expect(延后卡.body_excerpt).toBe("延后内容。")

      const detailRes = yield* 发(提议用户, 提议路径(长提议id))
      expect(detailRes.status).toBe(200)
      const detail = yield* 读回<{ ok: boolean; proposal: PendingView }>(detailRes)
      expect(detail.ok).toBe(true)
      expect(detail.proposal.id).toBe(长提议id)
      expect(detail.proposal.body).toBe(长正文)
      expect(detail.proposal.body_excerpt).toBe("提".repeat(200))
      expect(detail.proposal.body_truncated).toBe(true)
      expect(detail.proposal.card_available).toBe(true)

      for (const [subject, id] of [
        [提议用户, "not-a-proposal"],
        [提议用户, "pr_zzzzzzzzzzzz"],
        [列表用户, 长提议id],
      ] as const) {
        const res = yield* 发(subject, 提议路径(id))
        expect(res.status).toBe(404)
        const body = yield* 读回<失败体>(res)
        expect(body.ok).toBe(false)
        expect(body.code).toBe("not_found")
      }
    }),
  )

  it("pending：confirm 首次说明只附一次、改一改重新校验、重复确认 409、CORRECT 转冲突保持 pending", () =>
    Effect.gen(function* () {
      const 首次id = yield* Effect.promise(() => 建提议(提议用户.id, { title: "首次确认", body: "首次内容。" }))
      const 首次 = yield* 发JSON(提议用户, 提议路径(首次id, "confirm"), "POST", {})
      expect(首次.status).toBe(200)
      const 首次体 = yield* 读回<{ ok: boolean; state: string; entry_id: string; one_time_note?: string }>(首次)
      expect(首次体.ok).toBe(true)
      expect(首次体.state).toBe("confirmed")
      expect(首次体.entry_id.startsWith("pm_")).toBe(true)
      expect(首次体.one_time_note).toBe(ONE_TIME_NOTE)

      const 二次id = yield* Effect.promise(() => 建提议(提议用户.id, { title: "二次确认", body: "二次内容。" }))
      const 二次 = yield* 发JSON(提议用户, 提议路径(二次id, "confirm"), "POST", {})
      expect(二次.status).toBe(200)
      const 二次体 = yield* 读回<{ ok: boolean; state: string; entry_id: string; one_time_note?: string }>(二次)
      expect(二次体.state).toBe("confirmed")
      expect(二次体.entry_id.startsWith("pm_")).toBe(true)
      expect("one_time_note" in 二次体).toBe(false)

      const 再确认 = yield* 发JSON(提议用户, 提议路径(二次id, "confirm"), "POST", {})
      expect(再确认.status).toBe(409)
      expect((yield* 读回<失败体>(再确认)).code).toBe("invalid_state")

      const 改id = yield* Effect.promise(() =>
        建提议(提议用户.id, { title: "改前标题", body: "改前正文。" }),
      )
      const 坏edits = yield* 发JSON(提议用户, 提议路径(改id, "confirm"), "POST", {
        edits: { title: "长".repeat(31) },
      })
      expect(坏edits.status).toBe(400)
      expect((yield* 读回<失败体>(坏edits)).code).toBe("title_too_long")
      const 坏形状 = yield* 发JSON(提议用户, 提议路径(改id, "confirm"), "POST", { edits: "坏" })
      expect(坏形状.status).toBe(400)
      expect((yield* 读回<失败体>(坏形状)).code).toBe("bad_request")
      const 仍待确认 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(提议用户, 提议路径(改id)),
      )
      expect(仍待确认.proposal.state).toBe("pending")

      // 改稿触发完整非事实闸；路由无可用 judge ⇒ fail-closed 400，提议保持 pending、零落盘。
      const 改后 = yield* 发JSON(提议用户, 提议路径(改id, "confirm"), "POST", {
        edits: { title: "改后标题", body: "改后正文。" },
      })
      expect(改后.status).toBe(400)
      expect((yield* 读回<失败体>(改后)).code).toBe("non_fact_blocked")
      const 仍待改 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(提议用户, 提议路径(改id)),
      )
      expect(仍待改.proposal.state).toBe("pending")
      expect(仍待改.proposal.title).toBe("改前标题")
      const 改后搜索 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(提议用户, `/openhive/personal-memory/entries?q=${encodeURIComponent("改后标题")}`),
      )
      expect(改后搜索.total).toBe(0)

      // 不改稿（内容未变）⇒ 只走确定性扫描，确认成功并保留原文。
      const 原样确认 = yield* 发JSON(提议用户, 提议路径(改id, "confirm"), "POST", {})
      expect(原样确认.status).toBe(200)
      const 原样体 = yield* 读回<{ state: string; entry_id: string; one_time_note?: string }>(原样确认)
      expect(原样体.state).toBe("confirmed")
      expect("one_time_note" in 原样体).toBe(false)
      const 原样详情 = yield* 读回<{ entry: EntryView }>(
        yield* 发(提议用户, 条目路径(原样体.entry_id)),
      )
      expect(原样详情.entry.title).toBe("改前标题")
      expect(原样详情.entry.body).toBe("改前正文。")
      expect(原样详情.entry.source).toEqual({ type: "conversation", label: "来自会话" })

      // CORRECT：不直接改旧条目，建冲突记录，提议保持 pending。
      const 目标 = yield* Effect.promise(async () => {
        const r = await 造条目(提议用户.id, {
          id: "pm_cor000000001",
          kind: "preference",
          scope: "global",
          title: "旧偏好",
          body: "旧正文。",
        })
        if (!r.ok) throw new Error(r.message)
        return r.entry
      })
      const 更正id = yield* Effect.promise(() =>
        建提议(提议用户.id, {
          action: "correct",
          kind: "preference",
          title: "新偏好",
          body: "新正文。",
          target_entry_id: 目标.id,
        }),
      )
      const 更正确认 = yield* 发JSON(提议用户, 提议路径(更正id, "confirm"), "POST", {})
      expect(更正确认.status).toBe(200)
      const 更正体 = yield* 读回<{ ok: boolean; state: string; conflict_id: string }>(更正确认)
      expect(更正体.ok).toBe(true)
      expect(更正体.state).toBe("pending")
      expect(更正体.conflict_id.startsWith("cf_")).toBe(true)
      const 更正提议 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(提议用户, 提议路径(更正id)),
      )
      expect(更正提议.proposal.state).toBe("pending")
      const 目标详情 = yield* 读回<{ entry: EntryView }>(
        yield* 发(提议用户, 条目路径(目标.id)),
      )
      expect(目标详情.entry.title).toBe("旧偏好")
      expect(目标详情.entry.status).toBe("active")
    }),
  )

  it("pending：reject 幂等且非 pending ⇒ 409；defer 仅 pending，deferred 可再确认", () =>
    Effect.gen(function* () {
      const 拒id = yield* Effect.promise(() => 建提议(提议用户.id, { title: "待拒绝", body: "拒绝内容。" }))
      const 拒1 = yield* 发JSON(提议用户, 提议路径(拒id, "reject"), "POST", {})
      expect(拒1.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(拒1)).toEqual({ ok: true, state: "rejected" })
      const 拒2 = yield* 发JSON(提议用户, 提议路径(拒id, "reject"), "POST", {})
      expect(拒2.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(拒2)).toEqual({ ok: true, state: "rejected" })
      const 确认已拒 = yield* 发JSON(提议用户, 提议路径(拒id, "confirm"), "POST", {})
      expect(确认已拒.status).toBe(409)
      expect((yield* 读回<失败体>(确认已拒)).code).toBe("invalid_state")

      const 延id = yield* Effect.promise(() => 建提议(提议用户.id, { title: "待延后", body: "延后内容。" }))
      const 延 = yield* 发JSON(提议用户, 提议路径(延id, "defer"), "POST", {})
      expect(延.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(延)).toEqual({ ok: true, state: "deferred" })
      const 再延 = yield* 发JSON(提议用户, 提议路径(延id, "defer"), "POST", {})
      expect(再延.status).toBe(409)
      expect((yield* 读回<失败体>(再延)).code).toBe("invalid_state")
      const 拒延后 = yield* 发JSON(提议用户, 提议路径(延id, "reject"), "POST", {})
      expect(拒延后.status).toBe(409)
      expect((yield* 读回<失败体>(拒延后)).code).toBe("invalid_state")
      const 确认延后 = yield* 发JSON(提议用户, 提议路径(延id, "confirm"), "POST", {})
      expect(确认延后.status).toBe(200)
      const 确认延后体 = yield* 读回<{ ok: boolean; state: string; entry_id: string }>(确认延后)
      expect(确认延后体.state).toBe("confirmed")
      expect(确认延后体.entry_id.startsWith("pm_")).toBe(true)

      const 非法id = yield* 发JSON(提议用户, 提议路径("pr_zzzzzzzzzzzz", "reject"), "POST", {})
      expect(非法id.status).toBe(404)
      expect((yield* 读回<失败体>(非法id)).code).toBe("not_found")
    }),
  )

  it("pending：keep-in-project 用提议 project_id 并强制 project:<id>；改作用域走完整闸 fail-closed；无项目上下文 ⇒ 400 no_project_context", () =>
    Effect.gen(function* () {
      const 项目id = yield* Effect.promise(() =>
        建提议(提议用户.id, {
          title: "只留本项目",
          body: "项目内正文。",
          scope: "global",
          project_id: "p-keep",
        }),
      )
      // 强制作用域变化 ⇒ 完整非事实闸；路由无可用 judge ⇒ fail-closed，零落盘。
      const 留改 = yield* 发JSON(提议用户, 提议路径(项目id, "keep-in-project"), "POST", {
        edits: { scope: "global" },
      })
      expect(留改.status).toBe(400)
      expect((yield* 读回<失败体>(留改)).code).toBe("non_fact_blocked")
      const 仍待改 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(提议用户, 提议路径(项目id)),
      )
      expect(仍待改.proposal.state).toBe("pending")
      expect(仍待改.proposal.scope).toBe("global")
      const 留改搜索 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(提议用户, `/openhive/personal-memory/entries?q=${encodeURIComponent("只留本项目")}`),
      )
      expect(留改搜索.total).toBe(0)

      // 提议已是 project:p-keep 且不改稿 ⇒ 作用域未变、只走确定性扫描，keep 成功。
      const 已项目id = yield* Effect.promise(() =>
        建提议(提议用户.id, {
          title: "已在本项目",
          body: "项目内正文二。",
          scope: "project:p-keep",
          project_id: "p-keep",
        }),
      )
      const 留 = yield* 发JSON(提议用户, 提议路径(已项目id, "keep-in-project"), "POST", {})
      expect(留.status).toBe(200)
      const 留体 = yield* 读回<{ ok: boolean; state: string; entry_id: string; one_time_note?: string }>(留)
      expect(留体.ok).toBe(true)
      expect(留体.state).toBe("confirmed")
      const 留详情 = yield* 读回<{ entry: EntryView }>(
        yield* 发(提议用户, 条目路径(留体.entry_id)),
      )
      expect(留详情.entry.scope).toBe("project:p-keep")
      expect(留详情.entry.title).toBe("已在本项目")

      const 无项目id = yield* Effect.promise(() =>
        建提议(提议用户.id, {
          title: "没有项目上下文",
          body: "无法只留本项目。",
          project_id: null,
          session_id: "ses_absent_project",
        }),
      )
      const 无项目 = yield* 发JSON(提议用户, 提议路径(无项目id, "keep-in-project"), "POST", {})
      expect(无项目.status).toBe(400)
      const 无项目体 = yield* 读回<失败体>(无项目)
      expect(无项目体.ok).toBe(false)
      expect(无项目体.code).toBe("no_project_context")
      const 仍待确认 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(提议用户, 提议路径(无项目id)),
      )
      expect(仍待确认.proposal.state).toBe("pending")

      const 跨用户 = yield* 发JSON(列表用户, 提议路径(项目id, "keep-in-project"), "POST", {})
      expect(跨用户.status).toBe(404)
      expect((yield* 读回<失败体>(跨用户)).code).toBe("not_found")
      const 未知 = yield* 发JSON(提议用户, 提议路径("pr_zzzzzzzzzzzz", "keep-in-project"), "POST", {})
      expect(未知.status).toBe(404)
    }),
  )

  it("pending：tidy_hint 在待确认数达到默认阈值（5）时为 true", () =>
    Effect.gen(function* () {
      for (let i = 0; i < 5; i += 1) {
        yield* Effect.promise(() =>
          建提议(整理用户.id, {
            title: `整理提议${i}`,
            body: `整理正文 ${i}。`,
            source: { type: "conversation", ref: `ses_tidy_${i}` },
            message_id: `msg_tidy_${i}`,
            session_id: `ses_tidy_${i}`,
          }),
        )
      }
      const res = yield* 发(整理用户, "/openhive/personal-memory/pending")
      expect(res.status).toBe(200)
      const body = yield* 读回<{
        pending: PendingView[]
        pending_count: number
        tidy_hint: boolean
      }>(res)
      expect(body.pending.length).toBe(5)
      expect(body.pending_count).toBe(5)
      expect(body.tidy_hint).toBe(true)
    }),
  )
})

interface ConflictView {
  id: string
  proposal_id: string
  target_entry_id: string
  new: { title: string; body: string; kind: string; scope: string; confirmed_at: string | null }
  old: {
    title: string
    body: string
    kind: string
    scope: string
    confirmed_at: string | null
    usage_count: number
  }
  created_at: string
}

const 冲突路径 = (id: string) => `/openhive/personal-memory/conflicts/${id}/resolve`

/** 造一条 CORRECT 提议并经 HTTP confirm 得到 open 冲突（不直接写 `_conflicts.json`）。 */
function 经确认造冲突(
  subject: TokenSubject,
  input: {
    id: string
    目标标题: string
    目标正文: string
    新标题: string
    新正文: string
    scope?: string
  },
) {
  return Effect.gen(function* () {
    yield* Effect.promise(async () => {
      const r = await 造条目(subject.id, {
        id: input.id,
        kind: "preference",
        scope: input.scope ?? "global",
        title: input.目标标题,
        body: input.目标正文,
      })
      if (!r.ok) throw new Error(`seed entry failed: ${r.code} ${r.message}`)
    })
    const proposalId = yield* Effect.promise(() =>
      建提议(subject.id, {
        action: "correct",
        kind: "preference",
        scope: input.scope ?? "global",
        title: input.新标题,
        body: input.新正文,
        target_entry_id: input.id,
      }),
    )
    const res = yield* 发JSON(subject, 提议路径(proposalId, "confirm"), "POST", {})
    expect(res.status).toBe(200)
    const body = yield* 读回<{ ok: boolean; state: string; conflict_id: string }>(res)
    expect(body.ok).toBe(true)
    expect(body.state).toBe("pending")
    expect(body.conflict_id.startsWith("cf_")).toBe(true)
    return { proposalId, conflictId: body.conflict_id }
  })
}

describe("027 · 个人记忆冲突四选一出口（C-API-3）", () => {
  it("conflicts：列表快照形状、跨用户隔离、缺/非法 choice 400、非法 scope 400、未知 404、已处理 409", () =>
    Effect.gen(function* () {
      const 甲 = yield* 经确认造冲突(冲突用户, {
        id: "pm_cfa000000001",
        目标标题: "旧A",
        目标正文: "旧正文A",
        新标题: "新A",
        新正文: "新正文A",
      })
      const 乙 = yield* 经确认造冲突(冲突用户, {
        id: "pm_cfa000000002",
        目标标题: "旧B",
        目标正文: "旧正文B",
        新标题: "新B",
        新正文: "新正文B",
      })

      const listRes = yield* 发(冲突用户, "/openhive/personal-memory/conflicts")
      expect(listRes.status).toBe(200)
      const list = yield* 读回<{ ok: boolean; conflicts: ConflictView[] }>(listRes)
      expect(list.ok).toBe(true)
      expect(list.conflicts.length).toBe(2)
      const 卡A = list.conflicts.find((item) => item.id === 甲.conflictId)!
      expect(卡A).toEqual({
        id: 甲.conflictId,
        proposal_id: 甲.proposalId,
        target_entry_id: "pm_cfa000000001",
        new: {
          title: "新A",
          body: "新正文A",
          kind: "preference",
          scope: "global",
          confirmed_at: null,
        },
        old: {
          title: "旧A",
          body: "旧正文A",
          kind: "preference",
          scope: "global",
          confirmed_at: expect.any(String),
          usage_count: 0,
        },
        created_at: expect.any(String),
      })

      const 别人列表 = yield* 读回<{ ok: boolean; conflicts: ConflictView[] }>(
        yield* 发(列表用户, "/openhive/personal-memory/conflicts"),
      )
      expect(别人列表.ok).toBe(true)
      expect(别人列表.conflicts.length).toBe(0)

      for (const badId of ["cf_zzzzzzzzzzzz", "not-a-conflict"]) {
        const res = yield* 发JSON(冲突用户, 冲突路径(badId), "POST", { choice: "keep_old" })
        expect(res.status).toBe(404)
        expect((yield* 读回<失败体>(res)).code).toBe("not_found")
      }

      const 缺choice = yield* 发JSON(冲突用户, 冲突路径(甲.conflictId), "POST", {})
      expect(缺choice.status).toBe(400)
      const 缺choice体 = yield* 读回<失败体>(缺choice)
      expect(缺choice体.ok).toBe(false)
      expect(缺choice体.code).toBe("bad_request")

      const 错choice = yield* 发JSON(冲突用户, 冲突路径(甲.conflictId), "POST", {
        choice: "replace_all",
      })
      expect(错choice.status).toBe(400)
      expect((yield* 读回<失败体>(错choice)).code).toBe("bad_request")

      const 错scope = yield* 发JSON(冲突用户, 冲突路径(甲.conflictId), "POST", {
        choice: "keep_both",
        scope: "not-a-scope",
      })
      expect(错scope.status).toBe(400)
      expect((yield* 读回<失败体>(错scope)).code).toBe("invalid_scope")

      const 留旧 = yield* 发JSON(冲突用户, 冲突路径(乙.conflictId), "POST", { choice: "keep_old" })
      expect(留旧.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(留旧)).toEqual({
        ok: true,
        conflict_id: 乙.conflictId,
        state: "keep_old",
      })
      const 旧条目 = yield* 读回<{ entry: EntryView }>(
        yield* 发(冲突用户, 条目路径("pm_cfa000000002")),
      )
      expect(旧条目.entry.title).toBe("旧B")
      expect(旧条目.entry.status).toBe("active")
      const 旧提议 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(冲突用户, 提议路径(乙.proposalId)),
      )
      expect(旧提议.proposal.state).toBe("rejected")

      const 再处理 = yield* 发JSON(冲突用户, 冲突路径(乙.conflictId), "POST", { choice: "keep_old" })
      expect(再处理.status).toBe(409)
      expect((yield* 读回<失败体>(再处理)).code).toBe("invalid_state")

      const 处理后 = yield* 读回<{ conflicts: ConflictView[] }>(
        yield* 发(冲突用户, "/openhive/personal-memory/conflicts"),
      )
      expect(处理后.conflicts.map((item) => item.id)).toEqual([甲.conflictId])
    }),
  )

  it("conflicts：四选一各分支落盘（新替旧/留旧/并存可改 scope/延后不写审计）", () =>
    Effect.gen(function* () {
      const 替 = yield* 经确认造冲突(四选用户, {
        id: "pm_cfb000000001",
        目标标题: "旧替标题",
        目标正文: "旧替正文",
        新标题: "新替标题",
        新正文: "新替正文",
      })
      const 留 = yield* 经确认造冲突(四选用户, {
        id: "pm_cfb000000002",
        目标标题: "旧留标题",
        目标正文: "旧留正文",
        新标题: "新留标题",
        新正文: "新留正文",
      })
      const 并 = yield* 经确认造冲突(四选用户, {
        id: "pm_cfb000000003",
        目标标题: "旧并标题",
        目标正文: "旧并正文",
        新标题: "新并标题",
        新正文: "新并正文",
      })
      const 延 = yield* 经确认造冲突(四选用户, {
        id: "pm_cfb000000004",
        目标标题: "旧延标题",
        目标正文: "旧延正文",
        新标题: "新延标题",
        新正文: "新延正文",
      })

      // ① new_replaces_old：新版落盘（supersedes 指旧）+ 旧版归档（superseded_by 指新）+ 审计 create/update/confirm。
      const 替res = yield* 发JSON(四选用户, 冲突路径(替.conflictId), "POST", {
        choice: "new_replaces_old",
      })
      expect(替res.status).toBe(200)
      const 替体 = yield* 读回<{
        ok: boolean
        conflict_id: string
        state: string
        entry_id: string
        archived_entry_id: string
      }>(替res)
      expect(替体.ok).toBe(true)
      expect(替体.conflict_id).toBe(替.conflictId)
      expect(替体.state).toBe("new_replaces_old")
      expect(替体.entry_id.startsWith("pm_")).toBe(true)
      expect(替体.entry_id === "pm_cfb000000001").toBe(false)
      expect(替体.archived_entry_id).toBe("pm_cfb000000001")

      const 新替 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径(替体.entry_id)),
      )
      expect(新替.entry.title).toBe("新替标题")
      expect(新替.entry.body).toBe("新替正文")
      expect(新替.entry.status).toBe("active")
      expect(新替.entry.supersedes).toBe("pm_cfb000000001")
      expect(新替.entry.superseded_by === null).toBe(true)

      const 旧替 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径("pm_cfb000000001")),
      )
      expect(旧替.entry.title).toBe("旧替标题")
      expect(旧替.entry.status).toBe("superseded")
      expect(旧替.entry.superseded_by).toBe(替体.entry_id)

      const 替审计 = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(sql`
          select action, target_id, result from auth.audit_event
          where actor_id = ${四选用户.id}
            and target_id in (${替体.entry_id}, ${"pm_cfb000000001"}, ${替.proposalId})
          order by id asc
        `)
        return rows as unknown as { action: string; target_id: string; result: string }[]
      })
      expect(替审计.every((row) => row.result === "ok")).toBe(true)
      expect(替审计.some((row) => row.action === "personal_memory.create")).toBe(true)
      expect(替审计.some((row) => row.action === "personal_memory.update")).toBe(true)
      expect(替审计.some((row) => row.action === "personal_memory.confirm")).toBe(true)

      // ② keep_old：旧条目不动、提议 rejected、审计 reject。
      const 留res = yield* 发JSON(四选用户, 冲突路径(留.conflictId), "POST", { choice: "keep_old" })
      expect(留res.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(留res)).toEqual({
        ok: true,
        conflict_id: 留.conflictId,
        state: "keep_old",
      })
      const 旧留 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径("pm_cfb000000002")),
      )
      expect(旧留.entry.title).toBe("旧留标题")
      expect(旧留.entry.body).toBe("旧留正文")
      expect(旧留.entry.status).toBe("active")
      const 留提议 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(四选用户, 提议路径(留.proposalId)),
      )
      expect(留提议.proposal.state).toBe("rejected")
      const 留审计 = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(sql`
          select action, result from auth.audit_event
          where actor_id = ${四选用户.id} and target_id = ${留.proposalId}
          order by id asc
        `)
        return rows as unknown as { action: string; result: string }[]
      })
      expect(留审计.some((row) => row.action === "personal_memory.reject" && row.result === "ok")).toBe(
        true,
      )

      // ③ keep_both：新版落盘为新条目（可改 scope），旧条目不动，不写 update 审计。
      const 并res = yield* 发JSON(四选用户, 冲突路径(并.conflictId), "POST", {
        choice: "keep_both",
        scope: "project:p-both",
      })
      expect(并res.status).toBe(200)
      const 并体 = yield* 读回<{
        ok: boolean
        conflict_id: string
        state: string
        entry_id: string
        archived_entry_id?: string
      }>(并res)
      expect(并体.ok).toBe(true)
      expect(并体.conflict_id).toBe(并.conflictId)
      expect(并体.state).toBe("keep_both")
      expect(并体.entry_id.startsWith("pm_")).toBe(true)
      expect("archived_entry_id" in 并体).toBe(false)
      const 新并 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径(并体.entry_id)),
      )
      expect(新并.entry.title).toBe("新并标题")
      expect(新并.entry.scope).toBe("project:p-both")
      expect(新并.entry.status).toBe("active")
      expect(新并.entry.supersedes === null).toBe(true)
      const 旧并 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径("pm_cfb000000003")),
      )
      expect(旧并.entry.title).toBe("旧并标题")
      expect(旧并.entry.status).toBe("active")
      const 并提议 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(四选用户, 提议路径(并.proposalId)),
      )
      expect(并提议.proposal.state).toBe("confirmed")
      const 并审计 = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(sql`
          select action, target_id from auth.audit_event
          where actor_id = ${四选用户.id} and target_id in (${并体.entry_id}, ${"pm_cfb000000003"}, ${并.proposalId})
          order by id asc
        `)
        return rows as unknown as { action: string; target_id: string }[]
      })
      expect(并审计.some((row) => row.action === "personal_memory.create")).toBe(true)
      expect(并审计.some((row) => row.action === "personal_memory.confirm")).toBe(true)
      expect(
        并审计.some(
          (row) => row.action === "personal_memory.update" && row.target_id === "pm_cfb000000003",
        ),
      ).toBe(false)

      // ④ defer：冲突与提议转 deferred、不改条目、不写审计。
      const 延前审计数 = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(
          sql`select count(*)::int as n from auth.audit_event where actor_id = ${四选用户.id}`,
        )
        return Number((rows as unknown as { n: number }[])[0]!.n)
      })
      const 延res = yield* 发JSON(四选用户, 冲突路径(延.conflictId), "POST", { choice: "defer" })
      expect(延res.status).toBe(200)
      expect(yield* 读回<Record<string, unknown>>(延res)).toEqual({
        ok: true,
        conflict_id: 延.conflictId,
        state: "deferred",
      })
      const 旧延 = yield* 读回<{ entry: EntryView }>(
        yield* 发(四选用户, 条目路径("pm_cfb000000004")),
      )
      expect(旧延.entry.title).toBe("旧延标题")
      expect(旧延.entry.status).toBe("active")
      const 延提议 = yield* 读回<{ proposal: PendingView }>(
        yield* 发(四选用户, 提议路径(延.proposalId)),
      )
      expect(延提议.proposal.state).toBe("deferred")
      const 延后审计数 = yield* Effect.promise(async () => {
        const rows = await pg!.db.execute(
          sql`select count(*)::int as n from auth.audit_event where actor_id = ${四选用户.id}`,
        )
        return Number((rows as unknown as { n: number }[])[0]!.n)
      })
      expect(延后审计数).toBe(延前审计数)

      const 空列表 = yield* 读回<{ ok: boolean; conflicts: ConflictView[] }>(
        yield* 发(四选用户, "/openhive/personal-memory/conflicts"),
      )
      expect(空列表.ok).toBe(true)
      expect(空列表.conflicts.length).toBe(0)
    }),
  )
})

const 全部端点: readonly (readonly [string, string])[] = [
  ["GET", "/openhive/personal-memory/overview"],
  ["GET", "/openhive/personal-memory/alerts"],
  ["GET", "/openhive/personal-memory/entries"],
  ["POST", "/openhive/personal-memory/entries"],
  ["GET", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz"],
  ["PATCH", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz"],
  ["POST", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz/correct"],
  ["POST", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz/disable"],
  ["POST", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz/enable"],
  ["POST", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz/delete"],
  ["POST", "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz/restore"],
  ["GET", "/openhive/personal-memory/pending"],
  ["GET", "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz"],
  ["POST", "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz/confirm"],
  ["POST", "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz/reject"],
  ["POST", "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz/keep-in-project"],
  ["POST", "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz/defer"],
  ["GET", "/openhive/personal-memory/conflicts"],
  ["POST", "/openhive/personal-memory/conflicts/cf_zzzzzzzzzzzz/resolve"],
]

describe("027 · 个人记忆出口鉴权与读取失败（C-SEC-1 / C-API-7）", () => {
  it("身份门开：全部端点无凭证 / 伪造 Cookie / 伪造 X-User-ID ⇒ 401（身份先于请求体）", () =>
    Effect.gen(function* () {
      for (const [method, path] of 全部端点) {
        const init: RequestInit = {
          method,
          ...(method === "GET"
            ? {}
            : { headers: { "content-type": "application/json" }, body: "{不是 JSON" }),
        }
        const 无凭证 = yield* 发(null, path, init)
        expect(无凭证.status).toBe(401)
        expect(yield* Effect.promise(() => 无凭证.text())).toBe("")

        const 伪造凭证头 = new Headers(init.headers)
        伪造凭证头.set("Cookie", `${UserIdentity.COOKIE_NAME}=bad.token.value`)
        const 伪造凭证 = yield* 发(null, path, { ...init, headers: 伪造凭证头 })
        expect(伪造凭证.status).toBe(401)

        const 伪造头列表 = new Headers(init.headers)
        伪造头列表.set("x-user-id", 条目用户.id)
        const 伪造头 = yield* 发(null, path, { ...init, headers: 伪造头列表 })
        expect(伪造头.status).toBe(401)
      }
    }),
  )

  it("身份门关（无 User.Service）：处理器层逐一回 401 unauthenticated，且先认身份再校验请求体", () =>
    Effect.gen(function* () {
      const 无门App = realApp({
        OPENHIVE_REQUIRE_USER_ID: "0",
        AUTH_JWT_SECRET: SECRET,
        OPENHIVE_WORKSPACE_ROOT: 沙箱根,
      })
      const 发无门 = (path: string, init: RequestInit) => 无门App(path, init)
      for (const [method, path] of 全部端点) {
        const init: RequestInit = {
          method,
          headers: {
            "content-type": "application/json",
            "x-user-id": 条目用户.id,
          },
          ...(method === "GET"
            ? {}
            : { body: JSON.stringify({ edits: "坏", userId: 条目用户.id, kind: "bad" }) }),
        }
        const res = yield* 发无门(path, init)
        expect(res.status).toBe(401)
        expect(yield* 读回<失败体>(res)).toEqual({
          ok: false,
          code: "unauthenticated",
          error: "未登录",
        })
      }
    }),
  )

  it("跨用户/伪造冲突 id：他人处理 404 not_found 且不泄露快照；本人处理成功、重复处理 409", () =>
    Effect.gen(function* () {
      const 冲突 = yield* 经确认造冲突(我, {
        id: "pm_cfc000000001",
        目标标题: "旧跨标题",
        目标正文: "旧跨正文",
        新标题: "新跨标题",
        新正文: "新跨正文",
      })
      const 越权 = yield* 发JSON(列表用户, 冲突路径(冲突.conflictId), "POST", { choice: "keep_old" })
      expect(越权.status).toBe(404)
      const 越权体 = yield* 读回<失败体>(越权)
      expect(越权体.ok).toBe(false)
      expect(越权体.code).toBe("not_found")
      expect(JSON.stringify(越权体).includes("旧跨标题")).toBe(false)
      expect(JSON.stringify(越权体).includes("新跨标题")).toBe(false)

      const 他人列表 = yield* 读回<{ conflicts: ConflictView[] }>(
        yield* 发(列表用户, "/openhive/personal-memory/conflicts"),
      )
      expect(他人列表.conflicts.some((item) => item.id === 冲突.conflictId)).toBe(false)
      const 本人列表 = yield* 读回<{ conflicts: ConflictView[] }>(
        yield* 发(我, "/openhive/personal-memory/conflicts"),
      )
      expect(本人列表.conflicts.some((item) => item.id === 冲突.conflictId)).toBe(true)

      const 伪造id = yield* 发JSON(我, 冲突路径("cf_zzzzzzzzzzzz"), "POST", { choice: "keep_old" })
      expect(伪造id.status).toBe(404)
      expect((yield* 读回<失败体>(伪造id)).code).toBe("not_found")

      const 本人处理 = yield* 发JSON(我, 冲突路径(冲突.conflictId), "POST", { choice: "keep_old" })
      expect(本人处理.status).toBe(200)
      expect((yield* 读回<{ state: string }>(本人处理)).state).toBe("keep_old")
      const 旧条目 = yield* 读回<{ entry: EntryView }>(yield* 发(我, 条目路径("pm_cfc000000001")))
      expect(旧条目.entry.title).toBe("旧跨标题")
      expect(旧条目.entry.status).toBe("active")

      const 重复处理 = yield* 发JSON(我, 冲突路径(冲突.conflictId), "POST", { choice: "keep_old" })
      expect(重复处理.status).toBe(409)
      expect((yield* 读回<失败体>(重复处理)).code).toBe("invalid_state")
    }),
  )

  it("目录不可读（目录位置被普通文件占住）：全部读端点 ⇒ 500 read_failed「读取失败」", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        Promise.resolve().then(() => {
          mkdirSync(join(根, 损坏用户.id, ".openhive"), { recursive: true })
          writeFileSync(join(根, 损坏用户.id, ".openhive", "personal-memory"), "not a directory", "utf8")
        }),
      )
      const 读端点 = [
        "/openhive/personal-memory/overview",
        "/openhive/personal-memory/alerts",
        "/openhive/personal-memory/entries",
        "/openhive/personal-memory/entries/pm_zzzzzzzzzzzz",
        "/openhive/personal-memory/pending",
        "/openhive/personal-memory/pending/pr_zzzzzzzzzzzz",
        "/openhive/personal-memory/conflicts",
      ]
      for (const path of 读端点) {
        const res = yield* 发(损坏用户, path)
        expect(res.status).toBe(500)
        expect(yield* 读回<失败体>(res)).toEqual({
          ok: false,
          code: "read_failed",
          error: "读取失败",
        })
      }
    }),
  )
})

describe("027 fix wave · 路由层修复", () => {
  it("Critical 1 路由层：手动新建/编辑/更正命中敏感内容返回 400 non_fact_blocked 且零落盘", () =>
    Effect.gen(function* () {
      const 敏感新建: Array<{ scope: string; body: string }> = [
        { scope: "global", body: "联系电话 13912345678。" },
        { scope: "global", body: "证件号码 110101199001011234。" },
        { scope: "global", body: "收款账户 6222021234567890123。" },
        { scope: "global", body: "本次预算 5000元。" },
        { scope: "project:p-fw-ctx", body: "按合成项目甲的既有口径处理。" },
      ]
      for (let index = 0; index < 敏感新建.length; index += 1) {
        const item = 敏感新建[index]!
        const res = yield* 发JSON(闸用户, "/openhive/personal-memory/entries", "POST", {
          kind: "preference",
          scope: item.scope,
          title: `敏感新建${index}`,
          body: item.body,
        })
        expect(res.status).toBe(400)
        expect((yield* 读回<失败体>(res)).code).toBe("non_fact_blocked")
      }
      const 新建后 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(闸用户, "/openhive/personal-memory/entries?include_truncated=true"),
      )
      expect(新建后.total).toBe(0)

      const 种子 = yield* 发JSON(闸用户, "/openhive/personal-memory/entries", "POST", {
        kind: "preference",
        scope: "global",
        title: "合法条目",
        body: "先列提纲再分析。",
      })
      expect(种子.status).toBe(201)
      const 条目 = (yield* 读回<{ entry: EntryView }>(种子)).entry

      const 敏感编辑 = yield* 发JSON(闸用户, 条目路径(条目.id), "PATCH", {
        title: "敏感编辑",
        body: "联系电话 13912345678。",
        expected_updated_at: 条目.updated_at,
      })
      expect(敏感编辑.status).toBe(400)
      expect((yield* 读回<失败体>(敏感编辑)).code).toBe("non_fact_blocked")

      const 敏感更正 = yield* 发JSON(闸用户, 条目路径(条目.id, "correct"), "POST", {
        title: "敏感更正",
        body: "本次预算 5000元。",
        expected_updated_at: 条目.updated_at,
      })
      expect(敏感更正.status).toBe(400)
      expect((yield* 读回<失败体>(敏感更正)).code).toBe("non_fact_blocked")

      const 详情 = yield* 读回<{ entry: EntryView }>(yield* 发(闸用户, 条目路径(条目.id)))
      expect(详情.entry.title).toBe("合法条目")
      expect(详情.entry.body).toBe("先列提纲再分析。")
      const 终态 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(闸用户, "/openhive/personal-memory/entries?include_truncated=true"),
      )
      expect(终态.total).toBe(1)
      expect(终态.entries[0]!.id).toBe(条目.id)
    }),
  )

  it("Minor 1 GET /entries：loaded 按请求上下文计算，include_truncated 带回未加载规则，memory 恒 true", () =>
    Effect.gen(function* () {
      clearScenarioTagCache()
      yield* Effect.promise(async () => {
        const seeds: Array<
          Partial<CreateEntryInput> & Pick<CreateEntryInput, "id" | "title" | "body">
        > = [
          { id: "pm_ctx000000001", kind: "iron_rule", scope: "global", title: "全局规矩", body: "全局规矩正文。" },
          { id: "pm_ctx000000002", kind: "iron_rule", scope: "project:p-fw-ctx", title: "项目规矩", body: "项目规矩正文。" },
          { id: "pm_ctx000000003", kind: "iron_rule", scope: "scenario:private", title: "场景规矩", body: "场景规矩正文。" },
          { id: "pm_ctx000000004", kind: "method", scope: "global", title: "方法资料", body: "方法资料正文。" },
        ]
        for (const seed of seeds) {
          const created = await 造条目(上下文用户.id, seed)
          if (!created.ok) throw new Error(`seed ctx entry failed: ${created.code} ${created.message}`)
        }
      })
      const 查 = (query: string) =>
        发(上下文用户, `/openhive/personal-memory/entries${query}`).pipe(
          Effect.flatMap((res) => 读回<{ entries: EntryCard[]; total: number; ok: boolean }>(res)),
        )
      const 按Id = (entries: readonly EntryCard[]) => new Map(entries.map((item) => [item.id, item]))

      const 默认 = yield* 查("")
      expect(默认.total).toBe(2)
      expect(默认.entries.map((item) => item.id).sort()).toEqual(["pm_ctx000000001", "pm_ctx000000004"])
      expect(默认.entries.every((item) => item.loaded)).toBe(true)

      const 全量 = yield* 查("?include_truncated=true")
      expect(全量.total).toBe(4)
      const 全量卡 = 按Id(全量.entries)
      expect(全量卡.get("pm_ctx000000001")!.loaded).toBe(true)
      expect(全量卡.get("pm_ctx000000002")!.loaded).toBe(false)
      expect(全量卡.get("pm_ctx000000003")!.loaded).toBe(false)
      expect(全量卡.get("pm_ctx000000004")!.loaded).toBe(true)

      const 项目上下文 = yield* 查("?project=p-fw-ctx")
      expect(项目上下文.total).toBe(4)
      expect(项目上下文.entries.every((item) => item.loaded)).toBe(true)

      const 按项目作用域 = yield* 查(`?scope=${encodeURIComponent("project:p-fw-ctx")}`)
      expect(按项目作用域.total).toBe(1)
      expect(按项目作用域.entries[0]!.loaded).toBe(true)

      const 仅场景作用域 = yield* 查(`?scope=${encodeURIComponent("scenario:private")}`)
      expect(仅场景作用域.total).toBe(0)
      const 仅场景全量 = yield* 查(`?scope=${encodeURIComponent("scenario:private")}&include_truncated=true`)
      expect(仅场景全量.total).toBe(1)
      expect(仅场景全量.entries[0]!.loaded).toBe(false)
    }),
  )

  it("Minor 1 GET /entries：常驻预算截断时默认隐藏未加载规则，include_truncated 返回且 loaded=false", () =>
    Effect.gen(function* () {
      const 总数 = 40
      yield* Effect.promise(async () => {
        for (let index = 0; index < 总数; index += 1) {
          const created = await 造条目(截断用户.id, {
            id: `pm_trc${index.toString().padStart(9, "0")}`,
            kind: "iron_rule",
            scope: "global",
            title: `长规矩${index}`,
            body: "详".repeat(145),
          })
          if (!created.ok) throw new Error(`seed rule ${index} failed: ${created.message}`)
        }
      })
      const 默认 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(截断用户, "/openhive/personal-memory/entries"),
      )
      expect(默认.total > 0).toBe(true)
      expect(默认.total < 总数).toBe(true)
      expect(默认.entries.every((item) => item.loaded)).toBe(true)

      const 全量 = yield* 读回<{ entries: EntryCard[]; total: number }>(
        yield* 发(截断用户, "/openhive/personal-memory/entries?include_truncated=true"),
      )
      expect(全量.total).toBe(总数)
      const 全量卡 = new Map(全量.entries.map((item) => [item.id, item]))
      const 默认id = new Set(默认.entries.map((item) => item.id))
      for (const item of 默认.entries) {
        expect(全量卡.get(item.id)!.loaded).toBe(true)
      }
      for (const item of 全量.entries) {
        if (!默认id.has(item.id)) expect(item.loaded).toBe(false)
      }
      expect(全量.entries.filter((item) => item.loaded).length).toBe(默认.total)
    }),
  )

  it("Minor 3 冲突详情旧侧 kind/scope 用旧快照，旧记录缺字段回退新侧字段", () =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        const old = await 造条目(冲突快照用户.id, {
          id: "pm_old000000001",
          kind: "preference",
          scope: "global",
          title: "旧侧标题",
          body: "旧侧正文。",
        })
        if (!old.ok) throw new Error(`seed old entry failed: ${old.message}`)
      })
      const proposalId = yield* Effect.promise(() =>
        建提议(冲突快照用户.id, {
          action: "correct",
          kind: "conduct",
          scope: "project:p-old",
          title: "新侧标题",
          body: "新侧正文。",
          target_entry_id: "pm_old000000001",
        }),
      )
      const 确认 = yield* 发JSON(冲突快照用户, 提议路径(proposalId, "confirm"), "POST", {})
      expect(确认.status).toBe(200)
      const 确认体 = yield* 读回<{ state: string; conflict_id: string }>(确认)
      expect(确认体.state).toBe("pending")
      expect(确认体.conflict_id.startsWith("cf_")).toBe(true)

      const 列表1 = yield* 读回<{ conflicts: ConflictView[] }>(
        yield* 发(冲突快照用户, "/openhive/personal-memory/conflicts"),
      )
      const 新快照 = 列表1.conflicts.find((item) => item.id === 确认体.conflict_id)!
      expect(新快照.new.kind).toBe("conduct")
      expect(新快照.new.scope).toBe("project:p-old")
      expect(新快照.old.kind).toBe("preference")
      expect(新快照.old.scope).toBe("global")

      const conflictFile = personalMemoryPaths(根, 冲突快照用户.id).conflicts
      const raw = JSON.parse(readFileSync(conflictFile, "utf8")) as {
        version: number
        conflicts: Array<Record<string, unknown>>
      }
      raw.conflicts.push({
        id: "cf_legacy000001",
        proposal_id: "pr_legacy000001",
        target_entry_id: "pm_old000000001",
        kind: "conduct",
        scope: "project:p-legacy",
        title_new: "旧记录新标题",
        body_new_snapshot: "旧记录新正文",
        title_old_snapshot: "旧记录旧标题",
        body_old_snapshot: "旧记录旧正文",
        old_confirmed_at: null,
        old_usage_count: 0,
        state: "open",
        resolution: null,
        created_at: "2026-12-20T12:00:00Z",
      })
      writeFileSync(conflictFile, `${JSON.stringify(raw, null, 2)}\n`)

      const 列表2 = yield* 读回<{ conflicts: ConflictView[] }>(
        yield* 发(冲突快照用户, "/openhive/personal-memory/conflicts"),
      )
      const 旧记录 = 列表2.conflicts.find((item) => item.id === "cf_legacy000001")!
      expect(旧记录.old.kind).toBe("conduct")
      expect(旧记录.old.scope).toBe("project:p-legacy")
    }),
  )
})

describe("027 · 个人记忆偏好与路由挂载（微步骤 6）", () => {
  it("preferences：personalMemory.applyHint / workFootprint 只接受 on/off 并跨请求读回；非法值与未知键 400", () =>
    Effect.gen(function* () {
      const 偏好路径 = "/openhive/preferences"
      type 偏好题 = { preferences: Record<string, string> }

      for (const key of ["personalMemory.applyHint", "personalMemory.workFootprint"]) {
        for (const value of ["on", "off"]) {
          const 写 = yield* 发JSON(我, 偏好路径, "PUT", { key, value })
          expect(写.status).toBe(200)
          const 写体 = yield* 读回<偏好题>(写)
          expect(写体.preferences[key]).toBe(value)
          const 读 = yield* 读回<偏好题>(yield* 发(我, 偏好路径))
          expect(读.preferences[key]).toBe(value)
        }
        for (const bad of ["yes", "ON", "1", "true", ""]) {
          const 坏 = yield* 发JSON(我, 偏好路径, "PUT", { key, value: bad })
          expect(坏.status).toBe(400)
          const 坏体 = yield* 读回<{ error: string }>(坏)
          expect(坏体.error).toContain("on / off")
          expect(坏体.error.includes("每页条数")).toBe(false)
        }
      }

      for (const key of ["personalMemory.unknown", "personalMemory.applyHint.extra"]) {
        const 未知 = yield* 发JSON(我, 偏好路径, "PUT", { key, value: "on" })
        expect(未知.status).toBe(400)
        expect((yield* 读回<{ error: string }>(未知)).error).toContain("偏好键")
      }

      // 非法值 / 未知键都没落库：最后一次合法写入仍是 off。
      const 最终 = yield* 读回<偏好题>(yield* 发(我, 偏好路径))
      expect(最终.preferences["personalMemory.applyHint"]).toBe("off")
      expect(最终.preferences["personalMemory.workFootprint"]).toBe("off")
    }),
  )

  it("server.ts 挂载：经完整 HttpApiApp 可达 /openhive/personal-memory/overview，且仅一行 import ＋ 一行注册带保留标记", () =>
    Effect.gen(function* () {
      const res = yield* 发(我, "/openhive/personal-memory/overview")
      expect(res.status).toBe(200)
      const body = yield* 读回<{ ok: boolean; state: string }>(res)
      expect(body.ok).toBe(true)
      expect(body.state === "ok" || body.state === "empty").toBe(true)

      const source = readFileSync(
        join(import.meta.dir, "../../src/server/routes/instance/httpapi/server.ts"),
        "utf8",
      )
      const importMatches = source.match(/import \{ OpenhivePersonalMemory \} from "@\/server\/openhive\/personal-memory"/g) ?? []
      expect(importMatches.length).toBe(1)
      const mountMatches = source.match(/OpenhivePersonalMemory\.routes\.pipe\(Layer\.provide\(OpenhivePg\.layer\)\)/g) ?? []
      expect(mountMatches.length).toBe(1)
      const marker = "【保留的定制 · 同步上游时不要丢】"
      expect(source.includes(marker)).toBe(true)
      // 标记必须紧贴挂载块（前后 4 行内），避免回归时误删标记。
      const lines = source.split(/\r?\n/)
      const mountLine = lines.findIndex((line) => line.includes("OpenhivePersonalMemory.routes.pipe"))
      expect(mountLine >= 0).toBe(true)
      const window = lines.slice(Math.max(0, mountLine - 4), mountLine + 2).join("\n")
      expect(window.includes(marker)).toBe(true)
    }),
  )
})
