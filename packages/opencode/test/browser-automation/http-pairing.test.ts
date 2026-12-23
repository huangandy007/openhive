import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import {
  BROWSER_AUTOMATION_ENABLED_ENV,
  BROWSER_BRIDGE_BIN_ENV,
  BROWSER_PAIRING_TTL_SECONDS_ENV,
} from "@opencode-ai/auth/browser-automation"
import { verifyBridgeToken } from "@opencode-ai/auth/browser-bridge"
import { migrate, rowsOf } from "@opencode-ai/auth/migrate"
import { DEFAULT_PASSWORD_ENV } from "@opencode-ai/auth/policy"
import { DEPLOYED_DEFAULT_PASSWORD, restorePoint, startProductionDb } from "@opencode-ai/auth/test-support"
import { signToken, type TokenSubject } from "@opencode-ai/auth/token"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { UserIdentity } from "../../src/server/user-identity"
import { testEffect } from "../lib/effect"

/**
 * 028 T006 · 配对接入 HTTP 流程（FR-001 / FR-002 / FR-003 / FR-019 / FR-024）。
 *
 * 判据走真应用层（`HttpApiApp.routes`）+ Cookie 身份门 + 真 PG（PGlite）：
 * ① 开关关闭：`status` 仍 200 `enabled:false`，其余业务端点 404；
 * ② 状态推导：unpaired → pairing（有未过期配对码）→ ready（有有效绑定）；
 * ③ 配对码一次性：复用 / 过期 / 不存在统一 `401 pairing_invalid`，每用户新码覆盖旧码；
 * ④ 下载：本人 + 已配置二进制流式返回且文件名含配对码；非本人 404；未配置 404 `binary_unavailable`；下载不消费配对码；
 * ⑤ 重配对：新配对撤销旧绑定，旧 token 失效，只留一条有效绑定；
 * ⑥ 身份门：只精确豁免 `POST /bridge/pair`，其余端点仍要 cookie。
 *
 * 各用例用独立用户，避免模块级进程内配对码表相互干扰（清空钩子属实现内部，测试不白盒清）。
 */

const test = testEffect(Layer.empty)
const it = test.live
const SECRET = "b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"

const 我: TokenSubject = { id: "u-ba-me", policeNo: "981101", name: "甲民警", isAdmin: false }
const 乙: TokenSubject = { id: "u-ba-expiry", policeNo: "981102", name: "乙民警", isAdmin: false }
const 丙: TokenSubject = { id: "u-ba-overwrite", policeNo: "981103", name: "丙民警", isAdmin: false }
const 丁: TokenSubject = { id: "u-ba-download", policeNo: "981104", name: "丁民警", isAdmin: false }
const 戊: TokenSubject = { id: "u-ba-other", policeNo: "981105", name: "戊民警", isAdmin: false }
const 己: TokenSubject = { id: "u-ba-repair", policeNo: "981106", name: "己民警", isAdmin: false }
const 庚: TokenSubject = { id: "u-ba-disabled", policeNo: "981107", name: "庚民警", isAdmin: false }
const 辛: TokenSubject = { id: "u-ba-ttl", policeNo: "981108", name: "辛民警", isAdmin: false }
const 壬: TokenSubject = { id: "u-ba-reuse", policeNo: "981109", name: "壬民警", isAdmin: false }
const 癸: TokenSubject = { id: "u-ba-gate", policeNo: "981110", name: "癸民警", isAdmin: false }

const 沙箱根 = mkdtempSync(join(tmpdir(), "openhive-ba-routes-"))
const restoreWs = restorePoint({ OPENHIVE_WORKSPACE_ROOT: 沙箱根 })
const restoreDefaultPassword = restorePoint({ [DEFAULT_PASSWORD_ENV]: DEPLOYED_DEFAULT_PASSWORD })
const restoreWorker = restorePoint({ OPENHIVE_CASE_INGEST_WORKER: "0" })

const 浏览器环境键 = [
  BROWSER_AUTOMATION_ENABLED_ENV,
  BROWSER_PAIRING_TTL_SECONDS_ENV,
  BROWSER_BRIDGE_BIN_ENV,
] as const
let 浏览器环境原值: Array<readonly [string, string | undefined]> = []

beforeEach(() => {
  浏览器环境原值 = 浏览器环境键.map((key) => [key, process.env[key]] as const)
  process.env[BROWSER_AUTOMATION_ENABLED_ENV] = "1"
  delete process.env[BROWSER_PAIRING_TTL_SECONDS_ENV]
  delete process.env[BROWSER_BRIDGE_BIN_ENV]
})

afterEach(() => {
  for (const [key, value] of 浏览器环境原值) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  setSystemTime()
})

afterAll(() => {
  restoreWs()
  restoreDefaultPassword()
  restoreWorker()
  rmSync(沙箱根, { recursive: true, force: true })
})

let pg: Awaited<ReturnType<typeof startProductionDb>> | undefined

beforeAll(async () => {
  pg = await startProductionDb()
  await migrate(pg.db)
  for (const subject of [我, 乙, 丙, 丁, 戊, 己, 庚, 辛, 壬, 癸]) {
    await pg.db.execute(sql`
      insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
      values (${subject.id}, ${subject.policeNo}, ${subject.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
    `)
  }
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

const 读回 = <T>(response: Response) => Effect.promise(() => response.json() as Promise<T>)

const 发JSON = (subject: TokenSubject | null, url: string, method: string, body?: unknown) =>
  发(subject, url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const 前缀 = "/openhive/browser-automation"
const 路径 = {
  status: `${前缀}/status`,
  pairingCodes: `${前缀}/pairing-codes`,
  download: `${前缀}/bridge/download`,
  pair: `${前缀}/bridge/pair`,
} as const

const 生成配对码 = (subject: TokenSubject) =>
  Effect.gen(function* () {
    const response = yield* 发JSON(subject, 路径.pairingCodes, "POST")
    expect(response.status).toBe(200)
    return yield* 读回<{ code: string; expiresAt: number; downloadUrl: string }>(response)
  })

const 配对 = (code: string, terminalName = "办公室电脑") =>
  发JSON(null, 路径.pair, "POST", { code, terminalName, version: "0.1.0" })

describe("028 T006 · 浏览器自动化配对接入 HTTP 流程", () => {
  it("FR-024 功能开关关闭：status 200 enabled:false，其余业务端点一律 404", () =>
    Effect.gen(function* () {
      process.env[BROWSER_AUTOMATION_ENABLED_ENV] = "0"

      const status = yield* 发(庚, 路径.status)
      expect(status.status).toBe(200)
      expect(yield* 读回(status)).toEqual({ enabled: false, state: "unpaired" })

      const codes = yield* 发JSON(庚, 路径.pairingCodes, "POST")
      expect(codes.status).toBe(404)

      const download = yield* 发(庚, `${路径.download}?code=AAAAAAAA`)
      expect(download.status).toBe(404)

      // pair 在身份门豁免名单里，但功能关闭时仍必须 404（不能绕过开关）。
      const pair = yield* 配对("AAAAAAAA")
      expect(pair.status).toBe(404)
      expect((yield* 读回<{ ok: boolean }>(pair)).ok).toBe(false)
    }),
  )

  it("FR-001 / FR-003 状态推导 unpaired → pairing → offline（T007 起无在线连接为 offline），配对返回一次性 token 与 ws 地址", () =>
    Effect.gen(function* () {
      const initial = yield* 发(我, 路径.status)
      expect(initial.status).toBe(200)
      expect(yield* 读回(initial)).toEqual({ enabled: true, state: "unpaired" })

      const created = yield* 生成配对码(我)
      expect(created.code).toMatch(/^[A-Z0-9]{8}$/)
      expect(Number.isInteger(created.expiresAt)).toBe(true)
      expect(created.downloadUrl).toBe(`${路径.download}?code=${created.code}`)

      const pairingStatus = yield* 发(我, 路径.status)
      expect(yield* 读回(pairingStatus)).toEqual({ enabled: true, state: "pairing" })

      const paired = yield* 配对(created.code, "办公室电脑")
      expect(paired.status).toBe(200)
      const body = yield* 读回<{
        ok: boolean
        bridgeId: string
        token: string
        serverUrl: string
      }>(paired)
      expect(Object.keys(body).sort()).toEqual(["bridgeId", "ok", "serverUrl", "token"])
      expect(body.ok).toBe(true)
      expect(body.bridgeId.startsWith("bbr_")).toBe(true)
      expect(body.token.length).toBeGreaterThanOrEqual(32)
      // HTTP 部署（请求 URL 为 http://localhost）⇒ ws://，不是硬编码 wss://（FR-001/003/022）。
      expect(body.serverUrl).toBe(`ws://localhost${路径.pair.replace("/pair", "/ws")}`)

      // T007：有效绑定但尚无在线 WS 连接 ⇒ offline；ready 需配对 + 在线连接（见 bridge-ws.test.ts）。
      const offline = yield* 发(我, 路径.status)
      const offlineBody = yield* 读回<Record<string, unknown>>(offline)
      expect(offlineBody).toEqual({
        enabled: true,
        state: "offline",
        terminalName: "办公室电脑",
        lastSeenAt: expect.any(Number),
      })

      const verified = yield* Effect.promise(() => verifyBridgeToken(pg!.db, { token: body.token }))
      expect(verified?.userId).toBe(我.id)
      expect(verified?.bridgeId).toBe(body.bridgeId)
      expect(verified?.terminalName).toBe("办公室电脑")
    }),
  )

  it("FR-002 / FR-019 配对码复用、过期与不存在统一 401 pairing_invalid，缺参 400 bad_request", () =>
    Effect.gen(function* () {
      const reuseCode = yield* 生成配对码(壬)
      const first = yield* 配对(reuseCode.code)
      expect(first.status).toBe(200)

      const reused = yield* 配对(reuseCode.code)
      expect(reused.status).toBe(401)
      expect(yield* 读回(reused)).toEqual({
        ok: false,
        code: "pairing_invalid",
        message: "配对码无效或已过期",
      })

      process.env[BROWSER_PAIRING_TTL_SECONDS_ENV] = "60"
      const expiredCode = yield* 生成配对码(辛)
      expect(expiredCode.expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(55)
      setSystemTime(new Date(Date.now() + 61 * 1000))
      const expired = yield* 配对(expiredCode.code)
      expect(expired.status).toBe(401)
      expect(yield* 读回(expired)).toEqual({
        ok: false,
        code: "pairing_invalid",
        message: "配对码无效或已过期",
      })

      const warns: unknown[][] = []
      const originalWarn = console.warn
      console.warn = (...args: unknown[]) => {
        warns.push(args)
      }
      let unknownCode = ""
      try {
        const unknown = yield* 配对("NOPE0000")
        expect(unknown.status).toBe(401)
        unknownCode = (yield* 读回<{ code: string }>(unknown)).code
      } finally {
        console.warn = originalWarn
      }
      expect(unknownCode).toBe("pairing_invalid")
      // fix wave2：失败尝试留安全日志，不泄露配对码。
      const rejected = warns.find((args) => (args[1] as { event?: string } | undefined)?.event === "browser.pair.rejected")
      expect((rejected?.[1] as { reason?: string } | undefined)?.reason).toBe("pairing_invalid")
      expect(JSON.stringify(warns).includes("NOPE0000")).toBe(false)

      const bad = yield* 发JSON(null, 路径.pair, "POST", { terminalName: "缺码" })
      expect(bad.status).toBe(400)
      expect((yield* 读回<{ ok: boolean; code: string }>(bad)).code).toBe("bad_request")
    }),
  )

  it("FR-019 每用户新配对码覆盖旧码：旧码立即失效，新码可配对", () =>
    Effect.gen(function* () {
      const oldCode = yield* 生成配对码(丙)
      const newCode = yield* 生成配对码(丙)
      expect(newCode.code === oldCode.code).toBe(false)

      const oldAttempt = yield* 配对(oldCode.code)
      expect(oldAttempt.status).toBe(401)

      const newAttempt = yield* 配对(newCode.code, "新终端")
      expect(newAttempt.status).toBe(200)
    }),
  )

  it("FR-019 下载：本人拿到带配对码文件名的二进制，非本人 404，未配置二进制 404，且下载不消费配对码", () =>
    Effect.gen(function* () {
      const binPath = join(沙箱根, "openhive-browser-bridge.exe")
      const bytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])
      writeFileSync(binPath, bytes)

      const created = yield* 生成配对码(丁)

      process.env[BROWSER_BRIDGE_BIN_ENV] = binPath
      const owner = yield* 发(丁, `${路径.download}?code=${created.code}`)
      expect(owner.status).toBe(200)
      expect(owner.headers.get("content-type")).toBe("application/octet-stream")
      const origin = "http://localhost"
      const encodedOrigin = Buffer.from(origin, "utf8").toString("base64url")
      expect(owner.headers.get("content-disposition")).toBe(
        `attachment; filename="openhive-browser-bridge-${created.code}-s-${encodedOrigin}.exe"`,
      )
      expect(new Uint8Array(yield* Effect.promise(() => owner.arrayBuffer()))).toEqual(bytes)

      const other = yield* 发(戊, `${路径.download}?code=${created.code}`)
      expect(other.status).toBe(404)
      expect((yield* 读回<{ ok: boolean; code: string }>(other)).code).toBe("pairing_invalid")

      delete process.env[BROWSER_BRIDGE_BIN_ENV]
      const unconfigured = yield* 发(丁, `${路径.download}?code=${created.code}`)
      expect(unconfigured.status).toBe(404)
      expect(yield* 读回(unconfigured)).toMatchObject({ ok: false, code: "binary_unavailable" })

      // 下载不消费配对码：下载后仍可用同一配对码完成配对。
      const paired = yield* 配对(created.code)
      expect(paired.status).toBe(200)
    }),
  )

  it("FR-003 / FR-019 换电脑重配对：撤销旧绑定，旧 token 失效，只保留一条有效绑定", () =>
    Effect.gen(function* () {
      const firstCode = yield* 生成配对码(己)
      const first = yield* 配对(firstCode.code, "旧电脑")
      expect(first.status).toBe(200)
      const firstBody = yield* 读回<{ token: string; bridgeId: string }>(first)

      const secondCode = yield* 生成配对码(己)
      const second = yield* 配对(secondCode.code, "新电脑")
      expect(second.status).toBe(200)
      const secondBody = yield* 读回<{ token: string; bridgeId: string }>(second)
      expect(secondBody.bridgeId === firstBody.bridgeId).toBe(false)

      const oldToken = yield* Effect.promise(() => verifyBridgeToken(pg!.db, { token: firstBody.token }))
      expect(oldToken === null).toBe(true)
      const newToken = yield* Effect.promise(() => verifyBridgeToken(pg!.db, { token: secondBody.token }))
      expect(newToken?.bridgeId).toBe(secondBody.bridgeId)

      const active = yield* Effect.promise(() =>
        pg!.db.execute(sql`
          select count(*)::int as n
            from auth.browser_bridge
           where user_id = ${己.id} and revoked_at is null
        `),
      )
      const rows = rowsOf(active)
      expect(Number(rows[0]?.n)).toBe(1)

      const status = yield* 发(己, 路径.status)
      expect(yield* 读回(status)).toEqual({
        enabled: true,
        state: "offline",
        terminalName: "新电脑",
        lastSeenAt: expect.any(Number),
      })
    }),
  )

  it("FR-001/FR-022 配对返回的 serverUrl 按部署协议派生（http→ws，https/x-forwarded-proto→wss）并可直接交给桥 RelayClient", () =>
    Effect.gen(function* () {
      const code = yield* 生成配对码(乙)
      const response = yield* 发(null, 路径.pair, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": "remote.example:9443",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ code: code.code, terminalName: "远端终端", version: "0.1.0" }),
      })
      expect(response.status).toBe(200)
      const body = yield* 读回<{ serverUrl: string }>(response)
      const expected = `wss://remote.example:9443${路径.pair.replace("/pair", "/ws")}`
      expect(body.serverUrl).toBe(expected)

      // 跨包契约：服务端响应的 serverUrl 交给桥 RelayClient 时，WebSocket 工厂收到的就是同一地址
      // （http/https 兜底归一成 ws/wss）。不触网：假 socket 立即 stop。
      const { RelayClient } = yield* Effect.promise(() => import("../../../browser-bridge/src/relay-client"))
      const received: string[] = []
      const client = new RelayClient({
        serverUrl: body.serverUrl,
        token: "tok",
        webSocketFactory: (url: string) => {
          received.push(url)
          return { send() {}, close() {} }
        },
      })
      client.start()
      client.stop()
      expect(received).toEqual([expected])
    }),
  )

  it("FR-001 / FR-019 身份门只精确豁免 POST bridge/pair，其他端点仍需登录", () =>
    Effect.gen(function* () {
      const status = yield* 发(null, 路径.status)
      expect(status.status).toBe(401)

      const codes = yield* 发JSON(null, 路径.pairingCodes, "POST")
      expect(codes.status).toBe(401)

      const download = yield* 发(null, `${路径.download}?code=AAAAAAAA`)
      expect(download.status).toBe(401)

      // 豁免的是 pair：无 cookie 也进业务处理，返回业务态 401 pairing_invalid。
      const pair = yield* 配对("NOPE0000")
      expect(pair.status).toBe(401)
      expect((yield* 读回<{ code: string }>(pair)).code).toBe("pairing_invalid")

      // 不做前缀通配：相邻路径仍被身份门拦下（空体 401，不是业务 JSON）。
      const sibling = yield* 发(null, `${路径.pair}/extra`, { method: "POST" })
      expect(sibling.status).toBe(401)
      expect(yield* Effect.promise(() => sibling.text())).toBe("")

      // 已登录用户访问正常。
      const loggedIn = yield* 发(癸, 路径.status)
      expect(loggedIn.status).toBe(200)
    }),
  )

  it("FR-019/fix wave2 配对持久化失败回滚一次性消费：同一配对码可重试（500 pair_failed 而非 401 pairing_invalid）", () =>
    Effect.gen(function* () {
      const created = yield* 生成配对码(壬)
      // 暂时移除用户行，让 pairBrowserBridge 的事务因外键失败（模拟 DB 写失败）。
      yield* Effect.promise(() =>
        pg!.db.execute(sql`delete from auth.user where id = ${壬.id}`),
      )
      const failed = yield* 配对(created.code)
      expect(failed.status).toBe(500)
      expect(yield* 读回<{ ok: boolean; code: string }>(failed)).toMatchObject({ ok: false, code: "pair_failed" })

      // 消费已回滚：重试同一码仍走到持久化失败（500），而不是被当成已消费 401。
      const retried = yield* 配对(created.code)
      expect(retried.status).toBe(500)
      expect((yield* 读回<{ code: string }>(retried)).code).toBe("pair_failed")

      yield* Effect.promise(() =>
        pg!.db.execute(sql`
          insert into auth.user (id, police_no, name, id_card, phone, org, dept, section, status, is_admin, password_hash, created_at)
          values (${壬.id}, ${壬.policeNo}, ${壬.name}, 'x', 'x', '基座单位', '经侦支队', '基座科室', 1, 0, 'h', 0)
        `),
      )
      const succeeded = yield* 配对(created.code)
      expect(succeeded.status).toBe(200)
      expect((yield* 读回<{ ok: boolean; token: string }>(succeeded)).ok).toBe(true)
    }),
  )
})
