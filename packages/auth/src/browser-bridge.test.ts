import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import {
  getActiveBridgeByUser,
  pairBrowserBridge,
  revokeBridge,
  touchLastSeen,
  verifyBridgeToken,
  type BrowserBridgeTarget,
} from "./browser-bridge"
import { migrate, rowsOf } from "./migrate"
import { startProductionDb, type ProductionDb } from "./test-support"

/**
 * 028 T002 · 浏览器自动化绑定存储（`auth.browser_bridge`）。
 *
 * 判据落在「库里存了什么」与「token 怎么验」：
 * ① 迁移建表 + 部分唯一索引（每用户至多一条 `revoked_at IS NULL`）；
 * ② 配对只存 token 的 SHA-256，明文 token / 配对码不入库；
 * ③ 同一用户重配对在一个事务内撤销旧绑定再插入新绑定；
 * ④ 错误 token / 已撤销 token 校验失败；
 * ⑤ 用户注销级联删除绑定。
 */

const databases: ProductionDb[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.stop()))
})

async function freshDb(): Promise<ProductionDb["db"]> {
  const database = await startProductionDb()
  databases.push(database)
  await migrate(database.db)
  await database.db.execute(sql`
    insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, password_hash, created_at)
    values
      ('u1', '010001', '甲民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0),
      ('u2', '010002', '乙民警', 'x', 'x', '市局', '经侦支队', 'x', 0, 'h', 0)
  `)
  return database.db
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** drizzle 的 BunSQL 错误可能把驱动原文挂在 cause 上，判约束名时两层都看。 */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: unknown }).cause
  return cause ? `${error.message} ${errorText(cause)}` : error.message
}

async function rows(db: ProductionDb["db"]) {
  return rowsOf(await db.execute(sql`select * from auth.browser_bridge order by created_at, id`))
}

describe("auth.browser_bridge 迁移", () => {
  test("FR-019 迁移建了表、token_hash 唯一约束与每用户单有效绑定的部分唯一索引", async () => {
    const db = await freshDb()

    const columns = await db.execute(sql`
      select column_name
        from information_schema.columns
       where table_schema = 'auth' and table_name = 'browser_bridge'
       order by ordinal_position
    `)
    expect(rowsOf(columns).map((row) => String(row.column_name))).toEqual([
      "id",
      "user_id",
      "name",
      "token_hash",
      "created_at",
      "last_seen_at",
      "revoked_at",
    ])

    const indexes = rowsOf(
      await db.execute(sql`
        select indexname, indexdef
          from pg_indexes
         where schemaname = 'auth' and tablename = 'browser_bridge'
      `),
    )
    const partial = indexes.find((row) => row.indexname === "browser_bridge_one_active_user")
    expect(partial === undefined).toBe(false)
    expect(String(partial?.indexdef)).toContain("UNIQUE INDEX")
    expect(String(partial?.indexdef)).toContain("WHERE (revoked_at IS NULL)")
    expect(indexes.some((row) => String(row.indexdef).includes("(token_hash)"))).toBe(true)
  })

  test("FR-019 部分唯一索引拒绝同一用户第二条有效绑定，撤销后可再插入", async () => {
    const db = await freshDb()
    await db.execute(sql`
      insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
      values ('bbr_a', 'u1', '甲终端', 'hash-a', 1, 1)
    `)

    let conflict = ""
    try {
      await db.execute(sql`
        insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
        values ('bbr_b', 'u1', '乙终端', 'hash-b', 2, 2)
      `)
    } catch (error) {
      conflict = errorText(error)
    }
    expect(conflict).toContain("browser_bridge_one_active_user")

    await db.execute(sql`update auth.browser_bridge set revoked_at = 10 where id = 'bbr_a'`)
    await db.execute(sql`
      insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
      values ('bbr_b', 'u1', '乙终端', 'hash-b', 2, 2)
    `)
    const list = await rows(db)
    expect(list.filter((row) => row.user_id === "u1" && row.revoked_at === null)).toHaveLength(1)
  })

  test("FR-019 token_hash 唯一约束拒绝重复哈希", async () => {
    const db = await freshDb()
    await db.execute(sql`
      insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
      values ('bbr_a', 'u1', '甲终端', 'same-hash', 1, 1)
    `)

    let conflict = ""
    try {
      await db.execute(sql`
        insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
        values ('bbr_b', 'u2', '乙终端', 'same-hash', 2, 2)
      `)
    } catch (error) {
      conflict = errorText(error)
    }
    expect(conflict).not.toBe("")
  })
})

describe("pairBrowserBridge / verifyBridgeToken", () => {
  test("FR-019 配对只把 token 的 SHA-256 入库，明文 token 与配对码不落库", async () => {
    const db = await freshDb()
    const paired = await pairBrowserBridge(db, {
      userId: "u1",
      terminalName: "办公室电脑",
      code: "7F3K9Q2A",
      now: 100,
    })

    expect(paired.bridgeId.startsWith("bbr_")).toBe(true)
    expect(paired.token.length).toBeGreaterThanOrEqual(32)

    const list = await rows(db)
    expect(list).toHaveLength(1)
    const row = list[0]!
    expect(row.id).toBe(paired.bridgeId)
    expect(row.user_id).toBe("u1")
    expect(row.name).toBe("办公室电脑")
    expect(row.token_hash).toBe(sha256(paired.token))
    expect(Number(row.created_at)).toBe(100)
    expect(Number(row.last_seen_at)).toBe(100)
    expect(row.revoked_at === null).toBe(true)
    expect(JSON.stringify(list)).not.toContain(paired.token)
    expect(JSON.stringify(list)).not.toContain("7F3K9Q2A")

    expect(await verifyBridgeToken(db, { token: paired.token })).toEqual({
      bridgeId: paired.bridgeId,
      userId: "u1",
      terminalName: "办公室电脑",
      createdAt: 100,
      lastSeenAt: 100,
    })
  })

  test("FR-019 终端名称空白或缺省时落「本机助手」", async () => {
    const db = await freshDb()
    const blank = await pairBrowserBridge(db, { userId: "u1", terminalName: "   ", code: "AAAAAAAA", now: 1 })
    expect((await rows(db)).find((row) => row.id === blank.bridgeId)?.name).toBe("本机助手")

    const missing = await pairBrowserBridge(db, { userId: "u2", code: "BBBBBBBB", now: 2 })
    expect((await rows(db)).find((row) => row.id === missing.bridgeId)?.name).toBe("本机助手")
  })

  test("FR-019 / FR-020 同一用户重配对撤销旧绑定且只保留一条有效，另一用户不受影响", async () => {
    const db = await freshDb()
    const first = await pairBrowserBridge(db, { userId: "u1", terminalName: "旧终端", code: "AAAAAAAA", now: 100 })
    const second = await pairBrowserBridge(db, { userId: "u1", terminalName: "新终端", code: "BBBBBBBB", now: 200 })
    const other = await pairBrowserBridge(db, { userId: "u2", terminalName: "乙终端", code: "CCCCCCCC", now: 150 })

    const list = await rows(db)
    expect(list).toHaveLength(3)
    const oldRow = list.find((row) => row.id === first.bridgeId)!
    const newRow = list.find((row) => row.id === second.bridgeId)!
    expect(Number(oldRow.revoked_at)).toBe(200)
    expect(oldRow.name).toBe("旧终端")
    expect(newRow.revoked_at === null).toBe(true)
    expect(newRow.name).toBe("新终端")
    expect(list.filter((row) => row.user_id === "u1" && row.revoked_at === null)).toHaveLength(1)
    expect(Number(oldRow.created_at)).toBe(100)
    expect(Number(newRow.created_at)).toBe(200)

    expect(await verifyBridgeToken(db, { token: first.token }) === null).toBe(true)
    expect((await verifyBridgeToken(db, { token: second.token }))?.bridgeId).toBe(second.bridgeId)
    expect((await verifyBridgeToken(db, { token: other.token }))?.bridgeId).toBe(other.bridgeId)
  })

  test("FR-019 错误 token 校验失败，正确 token 仍可用", async () => {
    const db = await freshDb()
    const paired = await pairBrowserBridge(db, { userId: "u1", terminalName: "甲终端", code: "AAAAAAAA", now: 100 })

    expect(await verifyBridgeToken(db, { token: "wrong-token" }) === null).toBe(true)
    expect(await verifyBridgeToken(db, { token: "" }) === null).toBe(true)
    expect(await verifyBridgeToken(db, { token: sha256(paired.token) }) === null).toBe(true)
    expect((await verifyBridgeToken(db, { token: paired.token }))?.bridgeId).toBe(paired.bridgeId)
  })

  test("FR-019 重配对在单事务内完成：插入失败时旧绑定不被撤销", async () => {
    const db = await freshDb()
    const first = await pairBrowserBridge(db, { userId: "u1", terminalName: "旧终端", code: "AAAAAAAA", now: 100 })

    let statements = 0
    const failing: BrowserBridgeTarget = {
      execute: (query) => db.execute(query),
      transaction: <T>(fn: (tx: BrowserBridgeTarget) => Promise<T>) =>
        db.transaction((tx) => {
          const wrapped: BrowserBridgeTarget = {
            execute: (query) => {
              statements += 1
              if (statements === 2) throw new Error("注入失败：模拟插入新绑定时出错")
              return tx.execute(query)
            },
            transaction: () => {
              throw new Error("不应嵌套事务")
            },
          }
          return fn(wrapped)
        }),
    }

    let rejection = ""
    try {
      await pairBrowserBridge(failing, { userId: "u1", terminalName: "新终端", code: "BBBBBBBB", now: 200 })
    } catch (error) {
      rejection = errorText(error)
    }
    expect(rejection).toContain("注入失败")

    const list = await rows(db)
    expect(list).toHaveLength(1)
    expect(list[0]!.revoked_at === null).toBe(true)
    expect((await verifyBridgeToken(db, { token: first.token }))?.bridgeId).toBe(first.bridgeId)
  })
})

describe("touchLastSeen / revokeBridge / 级联", () => {
  test("FR-019 / FR-021 touchLastSeen 只刷新未撤销绑定，不写他人也不改 created_at", async () => {
    const db = await freshDb()
    const u1 = await pairBrowserBridge(db, { userId: "u1", terminalName: "甲终端", code: "AAAAAAAA", now: 100 })
    const u2 = await pairBrowserBridge(db, { userId: "u2", terminalName: "乙终端", code: "BBBBBBBB", now: 100 })

    expect(await touchLastSeen(db, { token: u1.token, now: 300 })).toBe(true)
    expect(await touchLastSeen(db, { token: "wrong-token", now: 300 })).toBe(false)

    const list = await rows(db)
    const u1Row = list.find((row) => row.id === u1.bridgeId)!
    const u2Row = list.find((row) => row.id === u2.bridgeId)!
    expect(Number(u1Row.last_seen_at)).toBe(300)
    expect(Number(u1Row.created_at)).toBe(100)
    expect(Number(u2Row.last_seen_at)).toBe(100)

    await revokeBridge(db, { token: u1.token, now: 400 })
    expect(await touchLastSeen(db, { token: u1.token, now: 500 })).toBe(false)
    const after = (await rows(db)).find((row) => row.id === u1.bridgeId)!
    expect(Number(after.last_seen_at)).toBe(300)
  })

  test("FR-019 revokeBridge 撤销后 token 失效，重复撤销不改首次撤销时间", async () => {
    const db = await freshDb()
    const paired = await pairBrowserBridge(db, { userId: "u1", terminalName: "甲终端", code: "AAAAAAAA", now: 100 })

    expect(await revokeBridge(db, { token: paired.token, now: 400 })).toBe(true)
    expect(await revokeBridge(db, { token: paired.token, now: 500 })).toBe(false)
    expect(await revokeBridge(db, { token: "wrong-token", now: 500 })).toBe(false)

    const row = (await rows(db)).find((item) => item.id === paired.bridgeId)!
    expect(Number(row.revoked_at)).toBe(400)
    expect(await verifyBridgeToken(db, { token: paired.token }) === null).toBe(true)
  })

  test("FR-003 / FR-019 getActiveBridgeByUser 只返回本人当前有效绑定，撤销后为 null", async () => {
    const db = await freshDb()
    const first = await pairBrowserBridge(db, { userId: "u1", terminalName: "旧终端", code: "AAAAAAAA", now: 100 })
    const other = await pairBrowserBridge(db, { userId: "u2", terminalName: "乙终端", code: "BBBBBBBB", now: 100 })

    const active = await getActiveBridgeByUser(db, { userId: "u1" })
    expect(active).toEqual({
      bridgeId: first.bridgeId,
      userId: "u1",
      terminalName: "旧终端",
      createdAt: 100,
      lastSeenAt: 100,
    })
    expect((await getActiveBridgeByUser(db, { userId: "u2" }))?.bridgeId).toBe(other.bridgeId)

    await revokeBridge(db, { token: first.token, now: 200 })
    expect(await getActiveBridgeByUser(db, { userId: "u1" }) === null).toBe(true)

    const second = await pairBrowserBridge(db, { userId: "u1", terminalName: "新终端", code: "CCCCCCCC", now: 300 })
    expect((await getActiveBridgeByUser(db, { userId: "u1" }))?.bridgeId).toBe(second.bridgeId)
  })

  test("FR-019 用户注销级联删除其浏览器绑定，不影响其他用户", async () => {
    const db = await freshDb()
    const u1 = await pairBrowserBridge(db, { userId: "u1", terminalName: "甲终端", code: "AAAAAAAA", now: 100 })
    const u2 = await pairBrowserBridge(db, { userId: "u2", terminalName: "乙终端", code: "BBBBBBBB", now: 100 })

    await db.execute(sql`delete from auth.user where id = 'u1'`)

    const list = await rows(db)
    expect(list.map((row) => row.user_id)).toEqual(["u2"])
    expect(await verifyBridgeToken(db, { token: u1.token }) === null).toBe(true)
    expect((await verifyBridgeToken(db, { token: u2.token }))?.userId).toBe("u2")
  })
})
