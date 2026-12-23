/**
 * 028 内网系统浏览器自动化：本机助手绑定存储（T002）。
 *
 * 【保留的定制 · 同步上游时不要丢】
 *
 * 表的真相来源是 `migrations/0052_browser_bridge.sql`（data-model §1）：
 * - 只存 bridge token 的 SHA-256，不存明文 token、配对码或任何业务系统凭据；
 * - 每用户 M1 至多一条有效绑定（`revoked_at IS NULL`），由部分唯一索引兜底；
 * - 重新配对在**同一事务**内撤销旧有效绑定再插入新绑定。
 *
 * 配对码本身只存在进程内存（`BrowserPairingStore`，T006），本模块不落库、不写日志。
 * token 校验只看「哈希命中且未撤销」，不查在线状态——在线连接表由中继维护。
 */

import { createHash, randomBytes } from "node:crypto"
import { sql } from "drizzle-orm"
import { rowsOf } from "./migrate"
import { nowSeconds } from "./time"

/** 终端名缺省值（data-model §1：助手自报，缺省「本机助手」）。 */
export const DEFAULT_TERMINAL_NAME = "本机助手"

/** 只读/更新型存储句柄（形状同 `SkillUseTarget` / `MigrationTarget` 的 execute）。 */
export interface BrowserBridgeExecutor {
  execute(query: ReturnType<typeof sql>): PromiseLike<unknown>
}

/** 需要事务的存储句柄（`connect()` 的返回值满足）。 */
export interface BrowserBridgeTarget extends BrowserBridgeExecutor {
  transaction<T>(fn: (tx: BrowserBridgeTarget) => Promise<T>): Promise<T>
}

export interface PairBrowserBridgeInput {
  /** 绑定的用户（登录用户 id）。 */
  readonly userId: string
  /** 终端名称；空白或缺省落 `DEFAULT_TERMINAL_NAME`。 */
  readonly terminalName?: string
  /**
   * 一次性配对码。由调用方（T006 的 `BrowserPairingStore`）先校验并消费；
   * 本存储不落库、不写日志、也不参与 token 哈希（data-model §2.1）。
   */
  readonly code: string
  /** Unix 秒；缺省取当前时间。测试传固定值，避免时钟依赖。 */
  readonly now?: number
}

export interface BrowserBridgePairing {
  /** 绑定 id（`bbr_<随机>`）。 */
  readonly bridgeId: string
  /** bridge token 明文：只在此处返回一次，库里只存它的 SHA-256。 */
  readonly token: string
}

export interface BridgeTokenInput {
  /** bridge token 明文（从本机助手请求/WS 首帧带来）。 */
  readonly token: string
}

export interface TouchLastSeenInput extends BridgeTokenInput {
  /** Unix 秒；缺省取当前时间。 */
  readonly now?: number
}

export interface RevokeBridgeInput extends BridgeTokenInput {
  /** Unix 秒；缺省取当前时间。 */
  readonly now?: number
}

export interface VerifiedBrowserBridge {
  readonly bridgeId: string
  readonly userId: string
  readonly terminalName: string
  readonly createdAt: number
  readonly lastSeenAt: number
}

export interface ActiveBridgeInput {
  /** 登录用户 id。 */
  readonly userId: string
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function terminalNameOf(value: string | undefined): string {
  const trimmed = value?.trim()
  return trimmed ? trimmed : DEFAULT_TERMINAL_NAME
}

/**
 * 配对并建立绑定：**单事务**内先撤销该用户所有有效绑定，再插入新绑定。
 *
 * 新 token 每次独立随机生成（32 字节 base64url），库中只写 SHA-256：
 * - 旧绑定立刻失效（`verifyBridgeToken` / `touchLastSeen` 不再认）；
 * - 插入失败时事务整体回滚，旧绑定保持有效（不会出现「旧的撤了、新的没落」）。
 *
 * 返回顺序与接口契约一致：`{ bridgeId, token }`。
 */
export async function pairBrowserBridge(
  db: BrowserBridgeTarget,
  input: PairBrowserBridgeInput,
): Promise<BrowserBridgePairing> {
  const now = input.now ?? nowSeconds()
  const name = terminalNameOf(input.terminalName)
  const bridgeId = `bbr_${randomBytes(12).toString("hex")}`
  const token = randomBytes(32).toString("base64url")
  const tokenHash = sha256Hex(token)

  await db.transaction(async (tx) => {
    await tx.execute(sql`
      update auth.browser_bridge
         set revoked_at = ${now}
       where user_id = ${input.userId}
         and revoked_at is null
    `)
    await tx.execute(sql`
      insert into auth.browser_bridge (id, user_id, name, token_hash, created_at, last_seen_at)
      values (${bridgeId}, ${input.userId}, ${name}, ${tokenHash}, ${now}, ${now})
    `)
  })

  return { bridgeId, token }
}

/**
 * 校验 bridge token：只认 `token_hash` 命中且 `revoked_at IS NULL` 的绑定。
 *
 * 错误 token、已撤销绑定、空 token 一律返回 `null`（不抛、不区分原因，避免泄露存在性）。
 * 比较在库里按哈希等值查询，不在 JS 里拿明文做比较。
 */
export async function verifyBridgeToken(
  db: BrowserBridgeExecutor,
  input: BridgeTokenInput,
): Promise<VerifiedBrowserBridge | null> {
  const result = await db.execute(sql`
    select id, user_id, name, created_at, last_seen_at
      from auth.browser_bridge
     where token_hash = ${sha256Hex(input.token)}
       and revoked_at is null
  `)
  const row = rowsOf(result)[0]
  if (!row) return null
  return {
    bridgeId: String(row["id"]),
    userId: String(row["user_id"]),
    terminalName: String(row["name"]),
    createdAt: Number(row["created_at"]),
    lastSeenAt: Number(row["last_seen_at"]),
  }
}

/**
 * 取用户当前有效绑定（`revoked_at IS NULL`）；无绑定返回 `null`。
 *
 * M1 的每用户单有效绑定由部分唯一索引兜底，故至多一行。供 status 推导与后续中继使用
 * （`#002-06`：绑定「有效」的唯一判据仍是 `revoked_at is null`，不另写一套）。
 */
export async function getActiveBridgeByUser(
  db: BrowserBridgeExecutor,
  input: ActiveBridgeInput,
): Promise<VerifiedBrowserBridge | null> {
  const result = await db.execute(sql`
    select id, user_id, name, created_at, last_seen_at
      from auth.browser_bridge
     where user_id = ${input.userId}
       and revoked_at is null
     limit 1
  `)
  const row = rowsOf(result)[0]
  if (!row) return null
  return {
    bridgeId: String(row["id"]),
    userId: String(row["user_id"]),
    terminalName: String(row["name"]),
    createdAt: Number(row["created_at"]),
    lastSeenAt: Number(row["last_seen_at"]),
  }
}

/**
 * 刷新最近认证/心跳时间（只改 `last_seen_at`，不碰 `created_at`）。
 *
 * 只更新未撤销绑定；token 未知/已撤销返回 `false`，调用方可据此判失效。
 */
export async function touchLastSeen(db: BrowserBridgeExecutor, input: TouchLastSeenInput): Promise<boolean> {
  const now = input.now ?? nowSeconds()
  const result = await db.execute(sql`
    update auth.browser_bridge
       set last_seen_at = ${now}
     where token_hash = ${sha256Hex(input.token)}
       and revoked_at is null
    returning id
  `)
  return rowsOf(result).length > 0
}

/**
 * 撤销绑定：把 `revoked_at` 置为当前时间。
 *
 * 条件更新（`revoked_at IS NULL`）保证重复撤销幂等且**保留首次撤销时间**；
 * 返回是否真的撤销了一条有效绑定。
 */
export async function revokeBridge(db: BrowserBridgeExecutor, input: RevokeBridgeInput): Promise<boolean> {
  const now = input.now ?? nowSeconds()
  const result = await db.execute(sql`
    update auth.browser_bridge
       set revoked_at = ${now}
     where token_hash = ${sha256Hex(input.token)}
       and revoked_at is null
    returning id
  `)
  return rowsOf(result).length > 0
}
