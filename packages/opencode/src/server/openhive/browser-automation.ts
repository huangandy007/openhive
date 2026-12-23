export * as OpenhiveBrowserAutomation from "./browser-automation"

/**
 * 028 · 内网系统浏览器自动化：配对接入与桥长连接 HTTP 出口（T006 / T007）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * 前缀固定 `/openhive/browser-automation`（contracts/http-api.md §1–5、§7）：
 * - `GET  status`：登录用户看自己的接入状态（unpaired | pairing | offline | ready）；
 * - `POST pairing-codes`：生成/覆盖本用户一次性配对码（TTL 来自 T001）；
 * - `GET  bridge/download?code=`：登录且为码持有者时下发本机助手二进制；
 * - `POST bridge/pair`：被 `user-identity.ts` 精确豁免（配对码认证），一次性配对码换 bridge token；
 * - `GET  bridge/ws`：被 `user-identity.ts` 精确豁免（首帧 bridge token 认证）的 WebSocket 长连接。
 *
 * ## 状态推导（data-model §6.1）
 *
 * 关闭 → `enabled:false`；有有效绑定且 `BrowserHub` 有在线连接 → `ready`；有有效绑定但无
 * 在线连接 → `offline`；有未过期且未消费的配对码 → `pairing`；否则 `unpaired`。
 *
 * ## 边界口径
 *
 * - 身份只从 `User.Service` 取，绝不接受请求体/查询串里的 userId；
 * - 功能开关（T001 `browserAutomationEnabled`）每请求现读：关闭时只有 `status` 回 200
 *   `enabled:false`，其余业务端点（含无需 cookie 的 pair / ws）一律 404；
 * - 配对失败统一 `401 pairing_invalid`（过期/已消费/不存在同一文案，不泄露细节）；
 * - 下载先校验「当前用户正是该码持有者」，再读 `OPENHIVE_BROWSER_BRIDGE_BIN`；下载不消费配对码；
 * - `serverUrl` 的 host 取 `x-forwarded-host` → `host` → 请求 URL，协议与 `bridgeServerOrigin`
 *   同一口径（`x-forwarded-proto` → 请求 URL 协议）：http 部署给 `ws://`、https 部署给 `wss://`
 *   （契约 §4；反向代理须转发 host/proto 头）；
 * - 下载文件名 `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`：origin 取请求
 *   host + http/https 协议（`x-forwarded-proto` 优先），供远端本机助手发现服务端（FR-019）；
 * - WS 首帧 5s 内 `auth`，通过 T002 `verifyBridgeToken` 后进 `BrowserHub` 在线表；无效/超时 4401，
 *   90s 无消息 4408，新连接替换旧连接；关闭收尾走 `WebSocketTracker`。
 */

import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import {
  BROWSER_BRIDGE_BIN_ENV,
  browserAutomationEnabled,
  browserDiagnosticCode,
  pairingTtlSeconds,
} from "@opencode-ai/auth/browser-automation"
import {
  getActiveBridgeByUser,
  pairBrowserBridge,
  touchLastSeen,
  verifyBridgeToken,
} from "@opencode-ai/auth/browser-bridge"
import { nowSeconds } from "@opencode-ai/auth/time"
import { User } from "@opencode-ai/core/user"
import { Effect, Option, Queue, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { pairingStore, type BrowserPairingStore } from "./browser-pairing"
import { BRIDGE_CLOSE, browserHub, type BrowserHub } from "./browser-relay"
import { OpenhivePg } from "./pg"
import { WebSocketTracker } from "../routes/instance/httpapi/websocket-tracker"

export const PREFIX = "/openhive/browser-automation"

export const PATH = {
  status: `${PREFIX}/status`,
  pairingCodes: `${PREFIX}/pairing-codes`,
  download: `${PREFIX}/bridge/download`,
  pair: `${PREFIX}/bridge/pair`,
  bridgeWs: `${PREFIX}/bridge/ws`,
} as const

/**
 * 身份门的精确豁免判据：仅 `POST /openhive/browser-automation/bridge/pair`。
 *
 * 不做前缀通配（`.../bridge/pair/extra` 仍受 cookie 身份门保护）；`bridge/ws` 有自己的
 * 精确判据 `isBridgeWsPath`，不在前缀里放开。
 */
export function isBridgePairPath(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && pathname === PATH.pair
}

/**
 * 身份门的精确豁免判据：仅 `GET /openhive/browser-automation/bridge/ws`（WebSocket 升级）。
 *
 * 与 `isBridgePairPath` 一样按方法 + 完整路径精确判定，不做前缀通配、不按 `.../bridge/ws/x` 放宽。
 */
export function isBridgeWsPath(method: string, pathname: string): boolean {
  return method.toUpperCase() === "GET" && pathname === PATH.bridgeWs
}

interface Deps {
  readonly pg: OpenhivePg.Interface["pg"]
  readonly pairing: BrowserPairingStore
  readonly hub: BrowserHub
}

export interface BrowserAutomationRouteOptions {
  /** 测试可注入独立 Hub（短超时）；生产缺省用进程内单例 `browserHub`。 */
  readonly hub?: BrowserHub
  /** 测试可注入独立配对码表；生产缺省用进程内单例 `pairingStore`。 */
  readonly pairing?: BrowserPairingStore
}

export function createRoutes(options: BrowserAutomationRouteOptions = {}) {
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      const openhivePg = yield* OpenhivePg.Service
      const deps: Deps = {
        pg: openhivePg.pg,
        pairing: options.pairing ?? pairingStore,
        hub: options.hub ?? browserHub,
      }
      yield* router.add("GET", PATH.status, (request) => handleStatus(request, deps))
      yield* router.add("POST", PATH.pairingCodes, (request) => handleCreatePairingCode(request, deps))
      yield* router.add("GET", PATH.download, (request) => handleDownload(request, deps))
      yield* router.add("POST", PATH.pair, (request) => handlePair(request, deps))
      yield* router.add("GET", PATH.bridgeWs, (request) => handleBridgeWs(request, deps))
    }),
  )
}

export const routes = createRoutes()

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
  // 与 bridgeServerOrigin 同一套 host/proto 判定：http 部署给 ws://，https 部署给 wss://，
  // 否则 HTTP 部署下浏览器里的桥会拿到 wss:// 地址而连不上（FR-001/003/022）。
  const origin = bridgeServerOrigin(request)
  const socketOrigin = origin.startsWith("https://")
    ? `wss://${origin.slice("https://".length)}`
    : `ws://${origin.slice("http://".length)}`
  return `${socketOrigin}${PATH.bridgeWs}`
}

/**
 * 请求对应的服务端 origin（http/https）：host 取 `x-forwarded-host` → `host` → 请求 URL；
 * 协议取 `x-forwarded-proto`（http/https）→ 请求 URL 协议。用于把服务端地址编码进下载文件名，
 * 让远端终端上的本机助手无需预置环境变量即可找到配对服务端（FR-019）。
 */
function bridgeServerOrigin(request: HttpServerRequest.HttpServerRequest): string {
  const url = new URL(request.url, "http://localhost")
  const forwardedHost = request.headers["x-forwarded-host"]
  const rawHost = forwardedHost ?? request.headers.host ?? url.host
  const host = rawHost.split(",")[0].trim() || url.host
  const forwardedProto = (request.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase()
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : url.protocol === "https:"
        ? "https"
        : "http"
  return `${proto}://${host}`
}

/** 下载文件名里内嵌的 origin 编码（base64url，不含配对码/token 之外的信息）。 */
function encodeOriginForFilename(origin: string): string {
  return Buffer.from(origin, "utf8").toString("base64url")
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
      // 【保留的定制 · 同步上游时不要丢】028：手动「检查/重试」传 recheck=1 时，主动向在线桥
      // 发 recheck 帧（浏览器断开则触发重连），等待其回报最新诊断后再返回，点击才有真实效果。
      const recheck = new URL(request.url, "http://localhost").searchParams.get("recheck") === "1"
      if (recheck) {
        const current = deps.hub.getOnline(user.value.id)
        if (current !== undefined && current.bridgeId === binding.bridgeId) {
          yield* Effect.promise(() => deps.hub.recheckDiagnostics(user.value.id).catch(() => undefined))
        }
      }
      // 有有效绑定但 WS 未上线（或在线连接属于已撤销的旧绑定）⇒ offline；
      // ready 需「有效绑定 + 同一桥的在线连接」（T007）。
      const online = deps.hub.getOnline(user.value.id)
      const active = online !== undefined && online.bridgeId === binding.bridgeId ? online : undefined
      // FR-002：桥自检上报浏览器不可用/被占用时，以结构化诊断码暴露（前端映射固定文案）。
      const diagnostic = browserDiagnosticCode(active?.diagnostics)
      return ok({
        enabled: true,
        state: active !== undefined ? "ready" : "offline",
        terminalName: binding.terminalName,
        lastSeenAt: binding.lastSeenAt,
        ...(diagnostic === undefined ? {} : { diagnostic }),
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
      Stream.catchCause(() => {
        // fix wave2：已进入 200 流式响应后无法改状态码；至少显式记录流中断（不含路径/token）。
        console.warn("[openhive-browser] 助手二进制下载流中断", { reason: "stream_error" })
        return Stream.empty
      }),
    )
    const originCode = encodeOriginForFilename(bridgeServerOrigin(request))
    return HttpServerResponse.stream(body, {
      contentType: "application/octet-stream",
      headers: {
        // 文件名同时嵌入一次性配对码与服务端 origin（base64url），远端桥据此发现配对服务端。
        "content-disposition": `attachment; filename="openhive-browser-bridge-${code}-s-${originCode}.exe"`,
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
    if (claimed === null) {
      // fix wave2：失败尝试留安全结构化日志（不回显配对码/token/终端名）。
      console.warn("[openhive-browser] 配对失败", { event: "browser.pair.rejected", reason: "pairing_invalid" })
      return fail(401, "pairing_invalid", "配对码无效或已过期")
    }

    const paired = yield* Effect.promise(() =>
      pairBrowserBridge(deps.pg(), {
        userId: claimed.userId,
        terminalName,
        code,
      }),
    ).pipe(
      // DB/事务失败可能是 defect（promise rejection），统一按配对失败返回结构化 500，不泄漏内部错误。
      Effect.matchCause({
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
    )
    if (paired === null) {
      // fix wave2：单事务失败时回滚本次消费，让用户可直接重试同一配对码（不被迫重新生成）。
      if (claimed.consumedAt !== null) deps.pairing.release(code, claimed.consumedAt)
      return fail(500, "pair_failed", "配对失败，请重试")
    }

    // 重配对会撤销该用户旧绑定：旧桥若仍在线，立即以 4401 关闭并清出在线表，
    // 避免 `getOnline/send` 继续路由到已撤销绑定的旧连接。
    const online = deps.hub.getOnline(claimed.userId)
    if (online !== undefined && online.bridgeId !== paired.bridgeId) {
      deps.hub.closeOnline(claimed.userId, BRIDGE_CLOSE.authFailed, "binding revoked")
    }

    return ok({
      ok: true,
      bridgeId: paired.bridgeId,
      token: paired.token,
      serverUrl: bridgeServerUrl(request),
    })
  })
}

function isWebSocketUpgrade(request: HttpServerRequest.HttpServerRequest): boolean {
  return (request.headers.upgrade ?? "").toLowerCase() === "websocket"
}

/**
 * `GET /openhive/browser-automation/bridge/ws`（contracts/http-api.md §5）。
 *
 * 复用 PTY 的 `request.upgrade` + `WebSocketTracker` 收尾模式：
 * - 读循环把原始帧交给 `BrowserHub`（首帧 auth / ping / 心跳超时）；
 * - 出站帧走单一 outbox 队列 + drain，保证 auth_ok / pong / call / 关闭帧有序；
 * - 服务关闭时 tracker 直接写 1001 关闭帧并通知 Hub 清理在线表；
 * - 客户端断开/连接关闭都走 `disconnect` 清理（幂等）。
 *
 * 认证不靠 cookie：首帧 `auth` 的 bridge token 由 `BrowserHub` 调 T002 `verifyBridgeToken` 校验，
 * 所以该路径在 `user-identity.ts` 精确豁免。
 */
function handleBridgeWs(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    if (!browserAutomationEnabled(process.env)) return 功能关闭()
    if (!isWebSocketUpgrade(request)) return fail(400, "bad_request", "仅支持 WebSocket 升级")

    const socket = yield* Effect.orDie(request.upgrade)
    const write = yield* socket.writer
    const outbox = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>()

    const transport = {
      send: (text: string) => {
        Queue.offerUnsafe(outbox, text)
      },
      close: (code: number, reason: string) => {
        Queue.offerUnsafe(outbox, new Socket.CloseEvent(code, reason))
      },
    }
    const session = deps.hub.attach(transport, {
      verifyToken: (token) => verifyBridgeToken(deps.pg(), { token }),
      // Hub 在边界把内部毫秒换算成 Unix 秒；T002 `touchLastSeen` 的 `now` 是秒。
      touchLastSeen: (token, nowSeconds) => touchLastSeen(deps.pg(), { token, now: nowSeconds }),
    })

    const closing = WebSocketTracker.SERVER_CLOSING_EVENT()
    const registered = yield* WebSocketTracker.register(
      write(closing).pipe(
        Effect.ensuring(Effect.sync(() => session.forceClose("server closing"))),
        Effect.catch(() => Effect.void),
      ),
    )
    if (!registered) {
      session.forceClose("server closing")
      yield* write(closing).pipe(Effect.catch(() => Effect.void))
      return HttpServerResponse.empty()
    }

    const drain = Effect.gen(function* () {
      while (true) {
        const item = yield* Queue.take(outbox)
        const written = yield* write(item).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: () => true,
          }),
        )
        if (!written) return
        if (item instanceof Socket.CloseEvent) return
      }
    })

    yield* Effect.race(
      drain,
      socket.runRaw((message) => {
        session.receive(message)
      }),
    ).pipe(
      Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
      Effect.catch(() => Effect.void),
      Effect.ensuring(Effect.sync(() => session.disconnect())),
    )
    return HttpServerResponse.empty()
  })
}
