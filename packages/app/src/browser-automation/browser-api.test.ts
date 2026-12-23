/**
 * 028 · 浏览器自动化 HTTP 客户端（T008 / contracts/http-api.md §1–2）。
 *
 * 路径与方法一律字面量断言（`#003-05`）；所有用例用替身 `send`，不碰真实网络。
 */

import { describe, expect, test } from "bun:test"
import {
  createBrowserApi,
  type BrowserFetch,
  type BrowserOutcome,
  type BrowserPairingCode,
  type BrowserStatus,
} from "./browser-api"

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

function 替身(应答: (call: { input: string; init?: RequestInit }) => Response | Promise<Response>) {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = []
  const send: BrowserFetch = async (input, init) => {
    calls.push({ input, init })
    return 应答({ input, init })
  }
  return { send, calls }
}

describe("createBrowserApi（FR-001 / FR-003）", () => {
  test("status：GET /openhive/browser-automation/status 严格解析 ready 形状", async () => {
    const { send, calls } = 替身(() =>
      json({ enabled: true, state: "ready", terminalName: "办公室电脑", lastSeenAt: 1798000000 }),
    )
    const api = createBrowserApi(send)
    const 回包: BrowserOutcome<BrowserStatus> = await api.status()

    expect(calls.length).toBe(1)
    expect(calls[0].input).toBe("/openhive/browser-automation/status")
    expect(calls[0].init).toBeUndefined()
    expect(回包).toEqual({
      kind: "ok",
      value: { enabled: true, state: "ready", terminalName: "办公室电脑", lastSeenAt: 1798000000 },
    })
  })

  test("status({ recheck: true })：附加 ?recheck=1 触发服务端主动重检", async () => {
    const { send, calls } = 替身(() => json({ enabled: true, state: "ready", terminalName: "本机助手" }))
    const api = createBrowserApi(send)
    const 回包 = await api.status({ recheck: true })
    expect(calls[0].input).toBe("/openhive/browser-automation/status?recheck=1")
    expect(回包.kind).toBe("ok")
  })

  test("status：enabled:false 形状原样返回（功能关闭）", async () => {
    const { send } = 替身(() => json({ enabled: false, state: "unpaired" }))
    const api = createBrowserApi(send)
    expect(await api.status()).toEqual({ kind: "ok", value: { enabled: false, state: "unpaired" } })
  })

  test("createPairingCode：POST /openhive/browser-automation/pairing-codes", async () => {
    const { send, calls } = 替身(() =>
      json({
        code: "7F3K9Q2A",
        expiresAt: 1798000600,
        downloadUrl: "/openhive/browser-automation/bridge/download?code=7F3K9Q2A",
      }),
    )
    const api = createBrowserApi(send)
    const 回包: BrowserOutcome<BrowserPairingCode> = await api.createPairingCode()

    expect(calls.length).toBe(1)
    expect(calls[0].input).toBe("/openhive/browser-automation/pairing-codes")
    expect(calls[0].init?.method).toBe("POST")
    expect(回包).toEqual({
      kind: "ok",
      value: {
        code: "7F3K9Q2A",
        expiresAt: 1798000600,
        downloadUrl: "/openhive/browser-automation/bridge/download?code=7F3K9Q2A",
      },
    })
  })

  test("业务拒绝：{ok:false, code, message} 保留 code 与 message", async () => {
    const { send } = 替身(() =>
      json({ ok: false, code: "pairing_invalid", message: "配对码无效或已过期" }, 404),
    )
    const api = createBrowserApi(send)
    expect(await api.createPairingCode()).toEqual({
      kind: "rejected",
      code: "pairing_invalid",
      message: "配对码无效或已过期",
    })
  })

  test("401 空体：落成未登录拒绝，不猜形状", async () => {
    const { send } = 替身(() => new Response("", { status: 401 }))
    const api = createBrowserApi(send)
    const 回包 = await api.status()
    expect(回包.kind).toBe("rejected")
    if (回包.kind !== "rejected") throw new Error("应为 rejected")
    expect(回包.code).toBe("unauthenticated")
  })

  test("5xx 业务失败：落成 failed 而非 rejected", async () => {
    const { send } = 替身(() => json({ ok: false, code: "internal", message: "服务异常" }, 500))
    const api = createBrowserApi(send)
    expect(await api.status()).toEqual({ kind: "failed", message: "服务异常", code: "internal" })
  })

  test("网络异常与非 JSON：均落成 failed", async () => {
    const 断网 = createBrowserApi(async () => {
      throw new Error("network down")
    })
    const 断网回包 = await 断网.status()
    expect(断网回包.kind).toBe("failed")

    const 非json = createBrowserApi(async () => new Response("<html>404</html>", { status: 404 }))
    const 非json回包 = await 非json.status()
    expect(非json回包.kind).toBe("failed")
  })

  test("形状漂移：非法 state / 缺字段 / enabled:false 却非 unpaired 一律 failed", async () => {
    const 坏状态 = createBrowserApi(async () => json({ enabled: true, state: "unknown" }))
    expect((await 坏状态.status()).kind).toBe("failed")

    const 缺字段 = createBrowserApi(async () => json({ enabled: true }))
    expect((await 缺字段.status()).kind).toBe("failed")

    const 关闭却就绪 = createBrowserApi(async () => json({ enabled: false, state: "ready" }))
    expect((await 关闭却就绪.status()).kind).toBe("failed")

    const 缺下载地址 = createBrowserApi(async () => json({ code: "7F3K9Q2A", expiresAt: 1 }))
    expect((await 缺下载地址.createPairingCode()).kind).toBe("failed")

    const 终态非数字 = createBrowserApi(async () =>
      json({ code: "7F3K9Q2A", expiresAt: "soon", downloadUrl: "/x" }),
    )
    expect((await 终态非数字.createPairingCode()).kind).toBe("failed")
  })
})
