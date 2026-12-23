export * as BrowserWriteAudit from "./browser-write-audit"

/**
 * 【保留的定制 · 同步上游时不要丢】028 T005：**浏览器写工具被用户拒绝**的审计落点
 * （FR-011 / FR-025，data-model §5）。
 *
 * 触发点只有一处：`session/tools.ts` 的 MCP 循环里，浏览器写工具的 `ctx.ask` 抛出
 * `PermissionV1.RejectedError`（用户点了「拒绝」）。拒绝本身由 `Permission.ask` 决定；本模块
 * **永不抛**——审计失败只 `console.warn`，不改变「拒绝即中止、下游 0 次执行」这个结局。
 *
 * ## 为什么复用 `openhive-audit-denied.ts` 的形态
 *
 * permission 层没有身份服务（身份由 HTTP 身份门每请求注入，工具却在会话 fiber 里跑）。
 * 唯一可靠的信号是实例目录：`{沙箱根}/{userId}/{projectId}`，相对沙箱根第一段即 userId
 * （`目录用户` 直接复用该文件那一份，不另写一套解析）；再拿 userId 在 `auth.user` 里核对，
 * 查无此人才不写——审计里不写假操作人。
 *
 * 连接同样按 env 指纹惰性建池（理由见 `openhive-audit-denied.ts` 文件头：permission 层比路由层
 * 低得多，不能把连接池服务塞进内核高频层；测试里每个文件各起 PGlite、端口不同，指纹失效避免
 * 用到已停掉的服务器）。PG 没配 ⇒ **静默**返回：那是单机 / 上游形态，不是故障。
 *
 * ## 审计字段（data-model §5）
 *
 * - `board = "browser-automation"`、`action = "browser.write"`、`result = "denied"`；
 * - `target_type = "browser_system"`、`target_id = payload.system`；
 * - `detail = { object, operation, changes, snapshotId, basis }`——**不含**页面正文、密码、token；
 *   `sessionID` 只用于失败日志上下文，不落 detail（字段表是闭集）。
 */
import { Audit } from "@opencode-ai/auth/audit"
import type { BrowserWritePayload } from "@opencode-ai/auth/browser-automation"
import { connect } from "@opencode-ai/auth/db"
import { usersByIds } from "@opencode-ai/auth/user"
import { 目录用户 } from "./openhive-audit-denied"

/** 建连前必须齐的变量（与 `@opencode-ai/auth/db` 的 `REQUIRED` 同一组）。 */
const REQUIRED = ["PG_HOST", "PG_PORT", "PG_USER", "PG_PASSWORD", "PG_DATABASE"] as const

export interface 浏览器写拒绝输入 {
  /** 实例目录（`InstanceRef.directory`）；没有实例上下文时为 `undefined`。 */
  readonly directory: string | undefined
  readonly sessionID: string
  /** 已通过 `normalizeWritePayload` 的规范化 payload（与确认卡 metadata 同一份）。 */
  readonly payload: BrowserWritePayload
}

let 缓存: { readonly key: string; readonly pg: ReturnType<typeof connect> } | undefined

/** 按 env 指纹惰性建池（与 `openhive-audit-denied.ts` 同款）。 */
function 客户端(env: Record<string, string | undefined>): ReturnType<typeof connect> {
  const key = [env.PG_HOST, env.PG_PORT, env.PG_USER, env.PG_DATABASE].join("|")
  if (缓存?.key !== key) 缓存 = { key, pg: connect(env) }
  return 缓存.pg
}

/** 记一行 `browser.write` / `denied`。**永不抛**（审计不许改变拒绝结局）。 */
export async function 记浏览器写拒绝(input: 浏览器写拒绝输入): Promise<void> {
  try {
    const env = process.env
    const 缺 = REQUIRED.filter((key) => !env[key])
    if (缺.length > 0) return

    const 锚定 = env.OPENHIVE_REQUIRE_USER_ID === "1"
    const 说 = (原因: string, 值: unknown) => {
      if (锚定) {
        console.warn(`[openhive-audit] 浏览器写拒绝${原因}，跳过留痕`, {
          原因,
          值,
          sessionID: input.sessionID,
          system: input.payload.system,
        })
      }
    }
    if (input.directory === undefined) {
      说("无实例目录", input.payload.system)
      return
    }
    const userId = 目录用户(input.directory)
    if (userId === undefined) {
      说("的实例目录不在沙箱内", input.directory)
      return
    }
    const pg = 客户端(env)
    const 人 = (await usersByIds(pg, [userId])).get(userId)
    if (!人) {
      说("的目录段不是已知账号", userId)
      return
    }

    const payload = input.payload
    await Audit.recordAuditEvent(pg, {
      actorId: userId,
      actorName: 人.name,
      actorPoliceNo: 人.policeNo,
      board: "browser-automation",
      action: "browser.write",
      targetType: "browser_system",
      targetId: payload.system,
      result: "denied",
      detail: {
        object: payload.object,
        operation: payload.operation,
        changes: payload.changes,
        snapshotId: payload.snapshotId,
        basis: payload.basis,
      },
    })
  } catch (error) {
    console.warn("[openhive-audit] 浏览器写拒绝写入失败", { sessionID: input.sessionID, error })
  }
}
