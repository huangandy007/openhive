/**
 * 审计流水（010 T010 / FR-009 / SC-003）。
 *
 * 判据只钉**这张表与这两个函数答应的事**：
 * ① 一行审计的每一列都能逐字往返（含 `detail` 的 JSON 往返、时间为 Unix 秒）；
 * ② 检索的窗口/筛选/分页/排序各是语义而不只是「参数被接受」；
 * ③ 用户输入里的 `%` / `_` 是**字面量**，不能变成通配（否则一次误输入就翻出全部日志）。
 *
 * 「谁在什么时候真的写了审计」在 opencode 的治理路由测里钉（本文件只测存储与检索）。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { migrate } from "./migrate"
import { AUDIT_ACTIONS, listAuditEvents, recordAuditEvent, type AuditEventInput } from "./audit"
import { startProductionDb, type ProductionDb } from "./test-support"

let pg: ProductionDb
beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
})
afterAll(async () => {
  await pg?.stop()
})

/** 一条可覆盖的最小审计行。`occurredAt` 缺省用「现在」，测试里都显式给。 */
const 一条 = (overrides: Partial<AuditEventInput> = {}): AuditEventInput => ({
  actorId: "u-甲",
  actorName: "甲民警",
  actorPoliceNo: "930011",
  board: "account-manage",
  action: "account.create",
  targetType: "user",
  targetId: "u-乙",
  result: "ok",
  detail: { policeNo: "930012" },
  occurredAt: 1_700_000_000,
  ...overrides,
})

/**
 * 【保留的定制 · 同步上游时不要丢】027 · 个人记忆审计动作闭集（C-AUDIT-1 / FR-022）。
 *
 * 前端动作筛选下拉直接读 `AUDIT_ACTIONS`；MVP 只追加 7 个动作，第二期（管理员查看 / 提升）
 * 只在源码注释中预留，**不得**进入闭集。
 */
describe("personal_memory 审计动作闭集", () => {
  test("追加 C-AUDIT-1 的 7 个动作且顺序固定", () => {
    const actions = (AUDIT_ACTIONS as readonly string[]).filter((action) => action.startsWith("personal_memory."))
    expect(actions).toEqual([
      "personal_memory.propose",
      "personal_memory.confirm",
      "personal_memory.reject",
      "personal_memory.create",
      "personal_memory.update",
      "personal_memory.disable",
      "personal_memory.delete",
    ])
  })

  test("第二期预留动作不入闭集", () => {
    for (const reserved of [
      "personal_memory.admin_view",
      "personal_memory.promote_request",
      "personal_memory.promote_approved",
      "personal_memory.promote_rejected",
    ]) {
      expect(AUDIT_ACTIONS as readonly string[]).not.toContain(reserved)
    }
  })
})

/**
 * 【保留的定制 · 同步上游时不要丢】028 · 浏览器写操作审计（T004 / FR-025）。
 */
describe("FR-025 浏览器写操作审计", () => {
  const 甲 = "u-浏览器-甲"
  const 系统 = "sys-一"

  beforeAll(async () => {
    const 三行 = [
      { result: "ok" as const, occurredAt: 5_000_030, detail: { object: "表单", operation: "submit_form" } },
      { result: "failed" as const, occurredAt: 5_000_020, detail: { object: "表单", operation: "submit_form", code: "submit_failed" } },
      { result: "denied" as const, occurredAt: 5_000_010, detail: { object: "表单", operation: "delete_record" } },
    ]
    for (const row of 三行) {
      await recordAuditEvent(
        pg.db,
        一条({
          actorId: 甲,
          actorName: "浏览器甲",
          actorPoliceNo: "990101",
          board: "browser-automation",
          action: "browser.write",
          targetType: "browser_system",
          targetId: 系统,
          result: row.result,
          detail: row.detail,
          occurredAt: row.occurredAt,
        }),
      )
    }
    // 三个诱饵分别只差一个维度：换用户 / 换目标类型 / 换目标系统。
    // 任一过滤条件被移除，都会多命中一条 ⇒ 用例红。
    await recordAuditEvent(pg.db, 一条({ actorId: "u-浏览器-乙", actorName: "浏览器乙", actorPoliceNo: "990102", board: "browser-automation", action: "browser.write", targetType: "browser_system", targetId: 系统, result: "ok", occurredAt: 5_000_040 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 甲, actorName: "浏览器甲", actorPoliceNo: "990101", board: "browser-automation", action: "browser.write", targetType: "user", targetId: 系统, result: "ok", occurredAt: 5_000_041 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 甲, actorName: "浏览器甲", actorPoliceNo: "990101", board: "browser-automation", action: "browser.write", targetType: "browser_system", targetId: "sys-二", result: "ok", occurredAt: 5_000_042 }))
  })

  test("AUDIT_ACTIONS 含 browser.write", () => {
    expect(AUDIT_ACTIONS as readonly string[]).toContain("browser.write")
  })

  test("FR-025 按 actorId + targetType + targetId 精确过滤取到三行，其他用户/系统不命中", async () => {
    const 命中 = await listAuditEvents(pg.db, { actorId: 甲, targetType: "browser_system", targetId: 系统 })
    expect(命中.total).toBe(3)
    expect(命中.items.map((row) => row.result)).toEqual(["ok", "failed", "denied"])
    expect(命中.items.every((row) => row.actor_id === 甲 && row.target_type === "browser_system" && row.target_id === 系统)).toBe(true)
  })

  test("FR-025 三个新过滤条件是精确相等，子串不命中", async () => {
    expect((await listAuditEvents(pg.db, { actorId: "u-浏览器", targetType: "browser_system", targetId: 系统 })).total).toBe(0)
    expect((await listAuditEvents(pg.db, { actorId: 甲, targetType: "browser", targetId: 系统 })).total).toBe(0)
    expect((await listAuditEvents(pg.db, { actorId: 甲, targetType: "browser_system", targetId: "sys-" })).total).toBe(0)
  })

  test("FR-028 确认拒绝率可由审计查询统计：denied 计数除以 browser.write 总数（按用户/系统过滤）", async () => {
    const 范围 = { actorId: 甲, targetType: "browser_system", targetId: 系统 } as const
    const 全部 = await listAuditEvents(pg.db, 范围)
    const 拒绝 = await listAuditEvents(pg.db, { ...范围, result: "denied" })
    expect(全部.total).toBe(3)
    expect(拒绝.total).toBe(1)
    expect(拒绝.items.every((row) => row.result === "denied")).toBe(true)
    expect(拒绝.total / 全部.total).toBeCloseTo(1 / 3, 10)
  })
})

describe("写", () => {
  test("全列逐字往返：detail 是对象、id / occurred_at 是 number（秒）", async () => {
    await recordAuditEvent(pg.db, 一条({ detail: { policeNo: "930012", name: "乙民警" } }))
    const page = await listAuditEvents(pg.db, { actor: "930011" })
    expect(page.items).toHaveLength(1)
    const row = page.items[0]!
    expect(row).toMatchObject({
      actor_id: "u-甲",
      actor_name: "甲民警",
      actor_police_no: "930011",
      board: "account-manage",
      action: "account.create",
      target_type: "user",
      target_id: "u-乙",
      result: "ok",
      detail: { policeNo: "930012", name: "乙民警" },
      occurred_at: 1_700_000_000,
    })
    // ⚠️ 必须是 number：bun-sql 把 BIGINT 吐成 BigInt/字符串，只做大小比较会绿得空转（#002-01）。
    expect(typeof row.id).toBe("number")
    expect(typeof row.occurred_at).toBe("number")
  })

  test("可空列：board / target / detail 缺省 ⇒ null / null / {}（不是字符串 \"null\"）", async () => {
    await recordAuditEvent(
      pg.db,
      一条({ actorId: "u-丙", actorPoliceNo: "930013", board: undefined, targetType: undefined, targetId: undefined, detail: undefined, action: "tool.denied", result: "denied" }),
    )
    const page = await listAuditEvents(pg.db, { actor: "930013" })
    const row = page.items[0]!
    expect(row.board).toBeNull()
    expect(row.target_type).toBeNull()
    expect(row.target_id).toBeNull()
    expect(row.detail).toEqual({})
    expect(row.result).toBe("denied")
  })
})

describe("检索", () => {
  test("窗口左闭右开 [from, to)：恰好 from 的进、恰好 to 的不进", async () => {
    const 甲 = "u-窗口"
    await recordAuditEvent(pg.db, 一条({ actorId: 甲, actorPoliceNo: "940001", occurredAt: 1_000 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 甲, actorPoliceNo: "940001", occurredAt: 1_005 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 甲, actorPoliceNo: "940001", occurredAt: 1_010 }))

    const 命中 = await listAuditEvents(pg.db, { actor: "940001", from: 1_000, to: 1_010 })
    expect(命中.items.map((row) => row.occurred_at)).toEqual([1_005, 1_000])
  })

  test("actor 匹配姓名**或**警号（子串）；`%` / `_` 是字面量不是通配", async () => {
    await recordAuditEvent(pg.db, 一条({ actorId: "u-丁", actorName: "丁民警", actorPoliceNo: "950001" }))
    // 姓名命中
    expect((await listAuditEvents(pg.db, { actor: "丁民" })).total).toBeGreaterThanOrEqual(1)
    // 警号命中
    expect((await listAuditEvents(pg.db, { actor: "9500" })).items.every((row) => row.actor_police_no === "950001")).toBe(true)
    // `%` 若不转义会匹配全部行——那条用例证明它是字面量
    expect((await listAuditEvents(pg.db, { actor: "%" })).total).toBe(0)
    expect((await listAuditEvents(pg.db, { actor: "_" })).total).toBe(0)
  })

  test("action / result 是精确筛选，可与窗口叠加", async () => {
    const 标记 = "u-筛"
    await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "960001", action: "org.rename", result: "ok", occurredAt: 2_000 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "960001", action: "org.rename", result: "failed", occurredAt: 2_001 }))
    await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "960001", action: "org.delete", result: "ok", occurredAt: 2_002 }))

    const 失败的重命名 = await listAuditEvents(pg.db, { actor: "960001", action: "org.rename", result: "failed" })
    expect(失败的重命名.items.map((row) => row.occurred_at)).toEqual([2_001])

    const 窗口内的重命名 = await listAuditEvents(pg.db, { actor: "960001", action: "org.rename", from: 2_001, to: 9_999 })
    expect(窗口内的重命名.items.map((row) => row.result)).toEqual(["failed"])
  })

  test("q 匹配对象 id 与 detail 文本（不匹配操作人与动作）", async () => {
    const 标记 = "u-关"
    await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "970001", targetId: "p-专案-42", detail: { reason: "调离" } }))
    expect((await listAuditEvents(pg.db, { q: "专案-42" })).items.every((row) => row.target_id === "p-专案-42")).toBe(true)
    expect((await listAuditEvents(pg.db, { q: "调离" })).items.some((row) => row.actor_id === 标记)).toBe(true)
    // 操作人姓名不进 q（那是 actor 参数的职责）
    expect((await listAuditEvents(pg.db, { q: "甲民警", actor: "970001" })).total).toBe(0)
  })

  test("排序 occurred_at 倒序、同秒按 id 倒序（翻页不重不漏）", async () => {
    const 标记 = "u-序"
    for (let i = 0; i < 3; i++) {
      await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "980001", occurredAt: 3_000 }))
    }
    await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "980001", occurredAt: 2_999 }))
    const page = await listAuditEvents(pg.db, { actor: "980001" })
    const 时间 = page.items.map((row) => row.occurred_at)
    expect(时间).toEqual([3_000, 3_000, 3_000, 2_999])
    const ids = page.items.map((row) => row.id)
    expect(ids[0]).toBeGreaterThan(ids[1]!)
    expect(ids[1]).toBeGreaterThan(ids[2]!)
  })

  test("分页：total 是筛选后总数（不受 limit 影响），默认 50、上限 200、非法值回落缺省", async () => {
    const 标记 = "u-页"
    for (let i = 0; i < 5; i++) {
      await recordAuditEvent(pg.db, 一条({ actorId: 标记, actorPoliceNo: "990001", occurredAt: 4_000 + i }))
    }
    const 第一页 = await listAuditEvents(pg.db, { actor: "990001", pageSize: 2 })
    expect(第一页).toMatchObject({ total: 5, page: 1, pageSize: 2 })
    expect(第一页.items).toHaveLength(2)

    const 第二页 = await listAuditEvents(pg.db, { actor: "990001", pageSize: 2, page: 2 })
    expect(第二页.items).toHaveLength(2)
    // 两页不重叠
    const 交集 = 第一页.items.filter((row) => 第二页.items.some((other) => other.id === row.id))
    expect(交集).toHaveLength(0)

    const 缺省 = await listAuditEvents(pg.db, { actor: "990001" })
    expect(缺省.pageSize).toBe(50)
    const 超上限 = await listAuditEvents(pg.db, { actor: "990001", pageSize: 5000 })
    expect(超上限.pageSize).toBe(200)
    const 非法 = await listAuditEvents(pg.db, { actor: "990001", page: 0, pageSize: -1 })
    expect(非法).toMatchObject({ page: 1, pageSize: 50 })
  })

  test("空结果 ⇒ total 0、items 空数组（不是 undefined）", async () => {
    const page = await listAuditEvents(pg.db, { actor: "没有这个人" })
    expect(page).toEqual({ total: 0, page: 1, pageSize: 50, items: [] })
  })
})
