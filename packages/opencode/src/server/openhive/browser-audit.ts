export * as OpenhiveBrowserAudit from "./browser-audit"

/**
 * 028 · 内网系统浏览器自动化：中继写工具执行结局审计（T011 / FR-025，data-model §5）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * ## 职责与边界
 *
 * - 只记**执行结局**：写工具成功 `ok`、桥失败/回读不符/超时/认证中断 `failed`（附 `code`）。
 *   用户点「拒绝」的 `denied` 由内核 `permission/browser-write-audit.ts`（T005）记，不在此处重复。
 * - 字段严格对齐 data-model §5：`board = "browser-automation"`、`action = "browser.write"`、
 *   `target_type = "browser_system"`、`target_id = payload.system`、`result = ok|failed`、
 *   `detail = { object, operation, changes, snapshotId, basis, code? }`——**不含**页面正文、
 *   快照内容、密码或 token（`code` 只在失败时出现）。
 * - 复用 `server/openhive/audit.ts` 的 `写一行`（操作人姓名/警号写时快照 + `usersByIds` +
 *   `recordAuditEvent`），PG 客户端由调用方注入（生产为 `OpenhivePg.Service`，不在本模块
 *   再建第二套惰性连接池；`#002-06`：同一个前提只留一处写法）。
 * - **永不抛**：审计失败只 `console.warn`，不改变工具结果（同 `server/openhive/audit.ts`）。
 */

import type { BrowserWritePayload } from "@opencode-ai/auth/browser-automation"
import { 写一行 } from "./audit"
import type { OpenhivePg } from "./pg"

type Pg = ReturnType<OpenhivePg.Interface["pg"]>

export const BROWSER_WRITE_AUDIT_BOARD = "browser-automation"
export const BROWSER_WRITE_AUDIT_ACTION = "browser.write"
export const BROWSER_WRITE_AUDIT_TARGET_TYPE = "browser_system"

/** 一条浏览器写工具执行结局（审计写入所需的最小事实）。 */
export interface BrowserWriteAuditRecord {
  readonly userId: string
  /** 已通过 `normalizeWritePayload` 的规范化 payload（与确认卡 metadata / 派发桥同一份）。 */
  readonly payload: BrowserWritePayload
  readonly result: "ok" | "failed"
  /** 失败结局的结构化错误码（成功时不带）。 */
  readonly code?: string
}

/** 审计写入缝：测试可注入 fake；生产用 `createBrowserWriteAudit(getPg)`。 */
export type BrowserWriteAuditSink = (record: BrowserWriteAuditRecord) => Promise<void>

/**
 * 基于注入的 PG 客户端构造审计写入器（惰性取连接：`getPg` 只在真正写审计时调用一次）。
 *
 * 例：生产层传 `() => pgService.pg()`；测试传 `() => pg.db`。
 */
export function createBrowserWriteAudit(getPg: () => Pg): BrowserWriteAuditSink {
  return async (record) => {
    try {
      await 写一行(getPg(), record.userId, {
        board: BROWSER_WRITE_AUDIT_BOARD,
        action: BROWSER_WRITE_AUDIT_ACTION,
        targetType: BROWSER_WRITE_AUDIT_TARGET_TYPE,
        targetId: record.payload.system,
        result: record.result,
        detail: {
          object: record.payload.object,
          operation: record.payload.operation,
          changes: record.payload.changes,
          snapshotId: record.payload.snapshotId,
          basis: record.payload.basis,
          ...(record.code === undefined ? {} : { code: record.code }),
        },
      })
    } catch (error) {
      console.warn("[openhive-audit] 浏览器写操作审计写入失败", { error })
    }
  }
}
