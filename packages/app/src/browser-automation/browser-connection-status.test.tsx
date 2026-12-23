/**
 * 028 浏览器连接状态入口（紧凑按钮 + 浮层，替代占空间的右栏大卡片）。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { BrowserApi, BrowserOutcome, BrowserStatus } from "./browser-api"
import { BROWSER_COPY } from "./copy"
import { BrowserConnectionStatus, type BrowserConnectionStatusProps } from "./browser-connection-status"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: BrowserConnectionStatusProps = {}) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <BrowserConnectionStatus {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = (host: ParentNode, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()
const 全文 = (host: ParentNode) => (host.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等(条件: () => boolean, 上限 = 150) {
  for (let i = 0; i < 上限; i += 1) {
    if (条件()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error("等待界面更新超时")
}
const 等一会儿 = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const 未接入 = (): BrowserStatus => ({ enabled: true, state: "unpaired" })
const 配对中 = (): BrowserStatus => ({ enabled: true, state: "pairing" })
const 离线 = (): BrowserStatus => ({ enabled: true, state: "offline", terminalName: "办公室电脑", lastSeenAt: 1798000000 })
const 就绪 = (): BrowserStatus => ({ enabled: true, state: "ready", terminalName: "办公室电脑", lastSeenAt: 1798000000 })
const 关闭 = (): BrowserStatus => ({ enabled: false, state: "unpaired" })

function 造假api(选项: { status?: () => BrowserOutcome<BrowserStatus> | Promise<BrowserOutcome<BrowserStatus>> } = {}) {
  const 计数 = { status: 0 }
  const api: BrowserApi = {
    async status() {
      计数.status += 1
      return 选项.status ? await 选项.status() : { kind: "ok", value: 未接入() }
    },
    async createPairingCode() {
      return { kind: "ok", value: { code: "7F3K9Q2A", expiresAt: 4_000_000_000, downloadUrl: "/x" } }
    },
  }
  return { api, 计数 }
}

describe("BrowserConnectionStatus · 紧凑入口（FR-001/002/003）", () => {
  test("功能关闭 enabled:false：不渲染连接按钮", async () => {
    const { api } = 造假api({ status: () => ({ kind: "ok", value: 关闭() }) })
    const host = 挂({ api, pollIntervalMs: 60_000, notify: () => {} })
    await 等一会儿(15)
    expect(取(host, "browser-connection-trigger") === null).toBe(true)
    expect(全文(host)).toBe("")
  })

  test("就绪：绿色圆点 + 已连接；点击展开小浮层显示已连接与后台运行提示；初始就绪不弹 toast", async () => {
    const { api } = 造假api({ status: () => ({ kind: "ok", value: 就绪() }) })
    const 通知: string[] = []
    const host = 挂({ api, pollIntervalMs: 60_000, notify: (m) => 通知.push(m) })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    const trigger = 取(host, "browser-connection-trigger")!
    expect(文(trigger)).toBe("已连接")
    expect(取(host, "browser-connection-dot")!.getAttribute("data-color")).toBe("green")
    expect(通知.length).toBe(0)

    trigger.click()
    await 等(() => 取(host, "browser-connection-popover") !== null)
    const pop = 取(host, "browser-connection-popover")!
    expect(全文(pop)).toContain("本机浏览器已连接")
    expect(全文(pop)).toContain("办公室电脑")
    expect(全文(pop)).toContain("本机助手在后台运行，无需保持窗口")
    // 已连接时浮层里不再出现大引导卡
    expect(取(pop, "browser-onboarding-card") === null).toBe(true)
  })

  test("未接入：黄色圆点 + 连接；点击浮层展示接入引导（下载本机助手）", async () => {
    const { api } = 造假api({ status: () => ({ kind: "ok", value: 未接入() }) })
    const host = 挂({ api, pollIntervalMs: 60_000, notify: () => {} })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    expect(文(取(host, "browser-connection-trigger"))).toBe("连接")
    expect(取(host, "browser-connection-dot")!.getAttribute("data-color")).toBe("yellow")

    取(host, "browser-connection-trigger")!.click()
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    const pop = 取(host, "browser-connection-popover")!
    expect(全文(pop)).toContain(BROWSER_COPY.title)
    expect(取(pop, "browser-onboarding-download") === null).toBe(false)
  })

  test("配对中/离线均为黄色圆点；点击后浮层展示对应引导/离线态", async () => {
    let 次 = 0
    const { api } = 造假api({
      status: () => {
        次 += 1
        return 次 === 1 ? { kind: "ok", value: 配对中() } : { kind: "ok", value: 离线() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 5, notify: () => {} })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    expect(取(host, "browser-connection-dot")!.getAttribute("data-color")).toBe("yellow")
    await 等(() => {
      const t = 取(host, "browser-connection-trigger")
      return t !== null && 文(t) === "连接"
    })
    取(host, "browser-connection-trigger")!.click()
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    expect(全文(取(host, "browser-onboarding-card")!)).toContain("办公室电脑")
  })

  test("状态从 未接入→就绪 时圆点变绿并弹出一次「本机浏览器已连接」toast；持续就绪不重复弹", async () => {
    let 次 = 0
    const { api } = 造假api({
      status: () => {
        次 += 1
        return 次 <= 2 ? { kind: "ok", value: 未接入() } : { kind: "ok", value: 就绪() }
      },
    })
    const 通知: string[] = []
    const host = 挂({ api, pollIntervalMs: 5, notify: (m) => 通知.push(m) })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    expect(取(host, "browser-connection-dot")!.getAttribute("data-color")).toBe("yellow")
    await 等(() => 取(host, "browser-connection-dot")?.getAttribute("data-color") === "green")
    expect(通知).toEqual(["本机浏览器已连接"])
    await 等一会儿(20)
    expect(通知).toEqual(["本机浏览器已连接"])
  })

  test("状态请求瞬时失败不停止轮询（退避重试），恢复后转绿并提示", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        if (次 <= 2) return { kind: "failed", message: "network" }
        return { kind: "ok", value: 就绪() }
      },
    })
    const 通知: string[] = []
    const host = 挂({ api, pollIntervalMs: 4, notify: (m) => 通知.push(m) })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    await 等(() => 取(host, "browser-connection-dot")?.getAttribute("data-color") === "green")
    expect(计数.status >= 3).toBe(true)
    expect(通知).toEqual(["本机浏览器已连接"])
    // 失败期间的按钮保持可见且为黄色（不把未知当已连接）
    expect(文(取(host, "browser-connection-trigger"))).toBe("已连接")
  })

  test("轮询失败且尚无状态时：仍显示黄色连接按钮，点击浮层给出诊断与重试", async () => {
    const { api } = 造假api({ status: () => ({ kind: "failed", message: "down" }) })
    const host = 挂({ api, pollIntervalMs: 60_000, notify: () => {} })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    expect(取(host, "browser-connection-dot")!.getAttribute("data-color")).toBe("yellow")
    取(host, "browser-connection-trigger")!.click()
    await 等(() => 取(host, "browser-connection-popover") !== null)
    expect(全文(取(host, "browser-connection-popover")!)).toContain(BROWSER_COPY.diagnostics.statusFailed)
    expect(取(host, "browser-connection-retry") === null).toBe(false)
  })

  test("点击外部或按 Escape 关闭浮层；卸载后停止轮询（#005-03）", async () => {
    const { api, 计数 } = 造假api({ status: () => ({ kind: "ok", value: 未接入() }) })
    const host = 挂({ api, pollIntervalMs: 5, notify: () => {} })
    await 等(() => 取(host, "browser-connection-trigger") !== null)
    取(host, "browser-connection-trigger")!.click()
    await 等(() => 取(host, "browser-connection-popover") !== null)
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }))
    await 等(() => 取(host, "browser-connection-popover") === null)

    取(host, "browser-connection-trigger")!.click()
    await 等(() => 取(host, "browser-connection-popover") !== null)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    await 等(() => 取(host, "browser-connection-popover") === null)

    await 等(() => 计数.status >= 2)
    挂过的.pop()!()
    const 停后 = 计数.status
    await 等一会儿(25)
    expect(计数.status).toBe(停后)
  })
})
