export * as OpenhiveBrowserAutomation from "./browser-automation"

/**
 * 028 · 内网系统浏览器自动化：配对接入 HTTP 出口（T006）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * 前缀固定 `/openhive/browser-automation`（contracts/http-api.md §1–4、§7）：
 * - `GET  status`：登录用户看自己的接入状态（unpaired | pairing | ready）；
 * - `POST pairing-codes`：生成/覆盖本用户一次性配对码（TTL 来自 T001）；
 * - `GET  bridge/download?code=`：登录且为码持有者时下发本机助手二进制；
 * - `POST bridge/pair`：唯一被 `user-identity.ts` 精确豁免的端点，用一次性配对码换 bridge token。
 *
 * ## 状态推导（data-model §6.1）
 *
 * 关闭 → `enabled:false`；有有效绑定 → `ready`；有未过期且未消费的配对码 → `pairing`；
 * 否则 `unpaired`。T007 接入 `BrowserHub` 在线连接表后再在此基础上区分 `ready` / `offline`。
 *
 * ## 边界口径
 *
 * - 身份只从 `User.Service` 取，绝不接受请求体/查询串里的 userId；
 * - 功能开关（T001 `browserAutomationEnabled`）每请求现读：关闭时只有 `status` 回 200
 *   `enabled:false`，其余业务端点（含无需 cookie 的 pair）一律 404；
 * - 配对失败统一 `401 pairing_invalid`（过期/已消费/不存在同一文案，不泄露细节）；
 * - 下载先校验「当前用户正是该码持有者」，再读 `OPENHIVE_BROWSER_BRIDGE_BIN`；下载不消费配对码；
 * - `serverUrl` 的 host 取 `x-forwarded-host` → `host` → 请求 URL 的 host，协议固定 `wss://`
 *   （契约 §4 的 `wss://<host>/.../bridge/ws`；反向代理须转发 host 头）。
 */

import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import {
  BROWSER_BRIDGE_BIN_ENV,
  browserAutomationEnabled,
  pairingTtlSeconds,
} from "@opencode-ai/auth/browser-automation"
import { getActiveBridgeByUser, pairBrowserBridge } from "@opencode-ai/auth/browser-bridge"
import { nowSeconds } from "@opencode-ai/auth/time"
import { User } from "@opencode-ai/core/user"
import { Effect, Option, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { pairingStore } from "./browser-pairing"
import { OpenhivePg } from "./pg"

export const PREFIX = "/openhive/browser-automation"

export const PATH = {
  status: `${PREFIX}/status`,
  pairingCodes: `${PREFIX}/pairing-codes`,
  download: `${PREFIX}/bridge/download`,
  pair: `${PREFIX}/bridge/pair`,
  /** T007 的 WebSocket 入口；此处先作为 `serverUrl` 的落点常量（不注册路由）。 */
  bridgeWs: `${PREFIX}/bridge/ws`,
} as const

/**
 * 身份门的精确豁免判据：仅 `POST /openhive/browser-automation/bridge/pair`。
 *
 * 不做前缀通配（`.../bridge/pair/extra` 仍受 cookie 身份门保护）；T007 的 `bridge/ws`
 * 届时另行精确豁免，不在这里提前放开。
 */
export function isBridgePairPath(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && pathname === PATH.pair
}

interface Deps {
  readonly pg: OpenhivePg.Interface["pg"]
  readonly pairing: typeof pairingStore
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const deps: Deps = { pg: openhivePg.pg, pairing: pairingStore }
    yield* router.add("GET", PATH.status, (request) => handleStatus(request, deps))
    yield* router.add("POST", PATH.pairingCodes, (request) => handleCreatePairingCode(request, deps))
    yield* router.add("GET", PATH.download, (request) => handleDownload(request, deps))
    yield* router.add("POST", PATH.pair, (request) => handlePair(request, deps))
  }),
)

const 当前用户 = Effect.serviceOption(User.Service)

function ok(value: Record<string, unknown>, status = 200) {
  return HttpServerResponse.jsonUnsafe(value, { status })
}

function fail(status: number, code: string, message: string) {
  return HttpServerResponse.jsonUnsafe({ ok: false, code, message }, { status })
}

function 未登录() {
  return HttpServerResponse.jsonUnsafe({ ok: false, code: "unauthenticated", message: "未登录" }, { status: 401 })
}

function 功能关闭() {
  return fail(404, "not_found", "浏览器自动化未启用")
}

function parseBody(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (value: unknown) => value,
    }),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function bridgeServerUrl(request: HttpServerRequest.HttpServerRequest): string {
  const url = new URL(request.url, "http://localhost")
  const forwarded = request.headers["x-forwarded-host"]
  const raw = forwarded ?? request.headers.host ?? url.host
  const host = raw.split(",")[0].trim()
  return `wss://${host || url.host}${PATH.bridgeWs}`
}

function handleStatus(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户
    if (Option.isNone(user)) return 未登录()
    if (!browserAutomationEnabled(process.env)) {
      return ok({ enabled: false, state: "unpaired" })
    }

    const binding = yield* Effect.promise(() => getActiveBridgeByUser(deps.pg(), { userId: user.value.id }))
    if (binding !== null) {
      return ok({
        enabled: true,
        state: "ready",
        terminalName: binding.terminalName,
        lastSeenAt: binding.lastSeenAt,
      })
    }
    const state = deps.pairing.hasActive(user.value.id) ? "pairing" : "unpaired"
    return ok({ enabled: true, state })
  })
}

function handleCreatePairingCode(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户
    if (Option.isNone(user)) return 未登录()
    if (!browserAutomationEnabled(process.env)) return 功能关闭()

    const created = deps.pairing.create(user.value.id, {
      ttlSeconds: pairingTtlSeconds(process.env),
      now: nowSeconds(),
    })
    return ok({
      code: created.code,
      expiresAt: created.expiresAt,
      downloadUrl: `${PATH.download}?code=${encodeURIComponent(created.code)}`,
    })
  })
}

function handleDownload(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户
    if (Option.isNone(user)) return 未登录()
    if (!browserAutomationEnabled(process.env)) return 功能关闭()

    const code = new URL(request.url, "http://localhost").searchParams.get("code")?.trim() ?? ""
    if (code === "") return fail(400, "bad_request", "缺少配对码 code")

    // 所属用户校验：非本人 / 过期 / 已消费 / 不存在统一 404 pairing_invalid，不泄露存在性。
    const record = deps.pairing.findValid(code, { userId: user.value.id, now: nowSeconds() })
    if (record === null) return fail(404, "pairing_invalid", "配对码无效或已过期")

    const bin = process.env[BROWSER_BRIDGE_BIN_ENV]?.trim() ?? ""
    if (bin === "") return fail(404, "binary_unavailable", "服务端未配置本机助手程序")

    const info = yield* Effect.promise(() => stat(bin).catch(() => undefined))
    if (info === undefined || !info.isFile()) {
      return fail(404, "binary_unavailable", "本机助手程序不可用")
    }

    const body = Stream.fromAsyncIterable(createReadStream(bin), (error) =>
      error instanceof Error ? error : new Error(String(error)),
    ).pipe(
      Stream.map((chunk) => new Uint8Array(chunk)),
      Stream.catchCause(() => Stream.empty),
    )
    return HttpServerResponse.stream(body, {
      contentType: "application/octet-stream",
      headers: {
        "content-disposition": `attachment; filename="openhive-browser-bridge-${code}.exe"`,
      },
    })
  })
}

function handlePair(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    if (!browserAutomationEnabled(process.env)) return 功能关闭()

    const raw = yield* parseBody(request)
    if (!isRecord(raw)) return fail(400, "bad_request", "请求体必须是 JSON 对象")
    if (typeof raw.code !== "string" || raw.code.trim() === "") {
      return fail(400, "bad_request", "缺少配对码 code")
    }
    if (raw.terminalName !== undefined && typeof raw.terminalName !== "string") {
      return fail(400, "bad_request", "terminalName 必须是字符串")
    }
    if (raw.version !== undefined && typeof raw.version !== "string") {
      return fail(400, "bad_request", "version 必须是字符串")
    }

    const code = raw.code.trim()
    const terminalName = typeof raw.terminalName === "string" ? raw.terminalName : undefined
    // 先校验并消费一次性码（同步置位），再进存储的事务；复用/过期/不存在同一 401。
    const claimed = deps.pairing.consume(code, { now: nowSeconds() })
    if (claimed === null) return fail(401, "pairing_invalid", "配对码无效或已过期")

    const paired = yield* Effect.promise(() =>
      pairBrowserBridge(deps.pg(), {
        userId: claimed.userId,
        terminalName,
        code,
      }),
    ).pipe(
      Effect.match({
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
    )
    if (paired === null) return fail(500, "pair_failed", "配对失败，请重试")

    return ok({
      ok: true,
      bridgeId: paired.bridgeId,
      token: paired.token,
      serverUrl: bridgeServerUrl(request),
    })
  })
}
