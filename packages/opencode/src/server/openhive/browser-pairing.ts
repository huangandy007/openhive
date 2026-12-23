export * as BrowserPairing from "./browser-pairing"

/**
 * 028 · 浏览器自动化：进程内一次性配对码存储（T006，data-model §2.1）。
 *
 * 【保留的定制 · 同步上游时不要丢】
 *
 * 配对码**只存在主进程内存**，不落库、不写日志（`auth.browser_bridge` 也不存配对码）：
 * - 每用户同时只保留最新一个码（新码覆盖旧码，旧码立刻失效）；
 * - 校验 `expiresAt > now` 且 `consumedAt === null`；
 * - 一次性消费：`consume` 同步校验并置位，单线程下保证同一码只会成功一次；
 * - TTL 默认值来自 T001 的 `pairingTtlSeconds()`（env `OPENHIVE_BROWSER_PAIRING_TTL_SECONDS`），
 *   由调用方按请求现算后传入，不在本模块缓存 env。
 *
 * `pairBrowserBridge`（T002）不校验配对码；先在这里校验并消费，再调存储。
 */

import { randomInt } from "node:crypto"
import { nowSeconds } from "@opencode-ai/auth/time"

/** 配对码字符表：去掉易混的 0/O/1/I，全大写字母数字（也天然适合放进下载文件名）。 */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const CODE_LENGTH = 8

export interface PairingCodeRecord {
  readonly code: string
  readonly userId: string
  /** Unix 秒。 */
  readonly expiresAt: number
  /** Unix 秒；非空即失效。 */
  consumedAt: number | null
}

export interface CreatePairingCodeInput {
  /** 有效期（秒）；由调用方从 T001 `pairingTtlSeconds` 传入。 */
  readonly ttlSeconds: number
  /** Unix 秒；缺省取当前时间。测试传固定值或拨系统时钟。 */
  readonly now?: number
}

function generateCode(): string {
  let code = ""
  for (let index = 0; index < CODE_LENGTH; index += 1) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  }
  return code
}

function isActive(record: PairingCodeRecord, now: number): boolean {
  return record.consumedAt === null && record.expiresAt > now
}

/**
 * 进程内配对码表。
 *
 * 同时维护 `byUser`（每用户覆盖）与 `byCode`（配对/下载按码查找）。
 * 覆盖旧码时两张表一起更新；过期条目按需判定、不必定时清理（条目数最多等于用户数）。
 */
export class BrowserPairingStore {
  private readonly byUser = new Map<string, PairingCodeRecord>()
  private readonly byCode = new Map<string, string>()

  /** 生成并覆盖该用户的新配对码；返回码与过期时间（Unix 秒）。 */
  create(userId: string, input: CreatePairingCodeInput): { code: string; expiresAt: number } {
    const now = input.now ?? nowSeconds()
    const previous = this.byUser.get(userId)
    if (previous !== undefined) this.byCode.delete(previous.code)

    let code = generateCode()
    while (this.byCode.has(code)) code = generateCode()

    const record: PairingCodeRecord = {
      code,
      userId,
      expiresAt: now + input.ttlSeconds,
      consumedAt: null,
    }
    this.byUser.set(userId, record)
    this.byCode.set(code, userId)
    return { code: record.code, expiresAt: record.expiresAt }
  }

  /**
   * 校验配对码（不消费）：存在、属于该用户、未过期且未消费时返回记录，否则 `null`。
   * 供下载端点做所属用户校验与状态推导使用。
   */
  findValid(code: string, input: { userId?: string; now?: number } = {}): PairingCodeRecord | null {
    const record = this.recordOf(code)
    if (record === null) return null
    const now = input.now ?? nowSeconds()
    if (!isActive(record, now)) return null
    if (input.userId !== undefined && record.userId !== input.userId) return null
    return record
  }

  /**
   * 一次性消费：同步校验并置 `consumedAt`。
   *
   * 先置位再返回，因此并发/重入的第二个调用只会拿到 `null`（由后续 `pairBrowserBridge`
   * 在单事务内完成绑定）。过期、已消费、不存在一律返回 `null`，调用方统一回同一个错误码。
   */
  consume(code: string, input: { now?: number } = {}): PairingCodeRecord | null {
    const record = this.recordOf(code)
    if (record === null) return null
    const now = input.now ?? nowSeconds()
    if (!isActive(record, now)) return null
    record.consumedAt = now
    return record
  }

  /**
   * 回滚一次因持久化失败而未完成的消费（fix wave2）：仅当该码仍是同一记录且 `consumedAt` 等于
   * 本次消费时间时恢复为未消费，避免用户被迫重新生成配对码；已被新码覆盖/已再次消费则不动。
   */
  release(code: string, consumedAt: number): boolean {
    const record = this.recordOf(code)
    if (record === null || record.consumedAt !== consumedAt || consumedAt === null) return false
    record.consumedAt = null
    return true
  }

  /** 该用户是否有未过期且未消费的配对码（status 推导 pairing 状态）。 */
  hasActive(userId: string, input: { now?: number } = {}): boolean {
    const record = this.byUser.get(userId)
    if (record === undefined) return false
    const now = input.now ?? nowSeconds()
    return isActive(record, now)
  }

  /** 清空全部配对码（测试用；生产进程随服务生命周期）。 */
  clear(): void {
    this.byUser.clear()
    this.byCode.clear()
  }

  private recordOf(code: string): PairingCodeRecord | null {
    const userId = this.byCode.get(code)
    if (userId === undefined) return null
    const record = this.byUser.get(userId)
    if (record === undefined || record.code !== code) return null
    return record
  }
}

/** 主进程内共享单例（路由模块与后续任务共用同一份内存表）。 */
export const pairingStore = new BrowserPairingStore()
