/**
 * 028 · 右栏「连接本机浏览器」接入引导卡（T008 / US1 / FR-001/002/003/024）。
 *
 * 断言纪律：
 * - 「不存在」一律布尔比较（`LEARNINGS #013-12`）；
 * - 固定短语逐字 `toBe`，不靠子串（`#006-22`）；
 * - 清洁卸载、卸载后停止轮询（`#005-03`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import {
  type BrowserApi,
  type BrowserOutcome,
  type BrowserPairingCode,
  type BrowserStatus,
} from "./browser-api"
import { BROWSER_COPY } from "./copy"
import {
  BrowserDownloadError,
  BrowserOnboardingCard,
  downloadBridgeBinary,
  type BrowserOnboardingCardProps,
} from "./onboarding-card"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: BrowserOnboardingCardProps = {}) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <BrowserOnboardingCard {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = (host: ParentNode, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 取全部 = (host: ParentNode, slot: string) =>
  [...host.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`)]
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()
const 全文 = (host: ParentNode) => (host.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等(条件: () => boolean, 上限 = 120) {
  for (let i = 0; i < 上限; i += 1) {
    if (条件()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error("等待界面更新超时")
}

const 等一会儿 = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const 未接入 = (): BrowserStatus => ({ enabled: true, state: "unpaired" })
const 配对中 = (): BrowserStatus => ({ enabled: true, state: "pairing" })
const 离线 = (terminalName = "办公室电脑"): BrowserStatus => ({
  enabled: true,
  state: "offline",
  terminalName,
  lastSeenAt: 1798000000,
})
const 就绪 = (): BrowserStatus => ({
  enabled: true,
  state: "ready",
  terminalName: "办公室电脑",
  lastSeenAt: 1798000000,
})
const 关闭 = (): BrowserStatus => ({ enabled: false, state: "unpaired" })

const 配对码 = (overrides: Partial<BrowserPairingCode> = {}): BrowserPairingCode => ({
  code: "7F3K9Q2A",
  expiresAt: 4_000_000_000,
  downloadUrl: "/openhive/browser-automation/bridge/download?code=7F3K9Q2A",
  ...overrides,
})

interface 假api选项 {
  readonly status?: () => Promise<BrowserOutcome<BrowserStatus>> | BrowserOutcome<BrowserStatus>
  readonly createPairingCode?: () => Promise<BrowserOutcome<BrowserPairingCode>> | BrowserOutcome<BrowserPairingCode>
}

function 造假api(选项: 假api选项 = {}) {
  const 计数 = { status: 0, createPairingCode: 0 }
  const api: BrowserApi = {
    async status() {
      计数.status += 1
      return 选项.status ? await 选项.status() : { kind: "ok", value: 未接入() }
    },
    async createPairingCode() {
      计数.createPairingCode += 1
      return 选项.createPairingCode ? await 选项.createPairingCode() : { kind: "ok", value: 配对码() }
    },
  }
  return { api, 计数 }
}

const 内部术语 = ["端口", "调试", "扩展", "配置"]

function 断言无内部术语(文本: string) {
  for (const 术语 of 内部术语) {
    expect(文本.includes(术语)).toBe(false)
  }
}

describe("BrowserOnboardingCard 未接入与状态路径（FR-001）", () => {
  test("FR-001 未接入：渲染「连接本机浏览器」卡片与完整状态路径，无内部术语", async () => {
    const { api, 计数 } = 造假api()
    const host = 挂({ api, pollIntervalMs: 60_000 })
    await 等(() => 取(host, "browser-onboarding-card") !== null)

    expect(文(取(host, "browser-onboarding-title"))).toBe("连接本机浏览器")
    expect(文(取(host, "browser-onboarding-state"))).toBe("未接入")
    expect(取全部(host, "browser-onboarding-step").map(文)).toEqual([
      "未接入",
      "下载本机助手",
      "运行",
      "配对",
      "自检",
      "就绪",
    ])
    expect(文(取(host, "browser-onboarding-download"))).toBe("下载本机助手")
    expect(文(取(host, "browser-onboarding-check"))).toBe("检查")
    expect(取(host, "browser-onboarding-retry") === null).toBe(true)

    const 文本 = 全文(host)
    for (const 短语 of ["连接本机浏览器", "未接入", "下载本机助手", "运行", "配对", "自检", "就绪"]) {
      expect(文本.includes(短语)).toBe(true)
    }
    断言无内部术语(文本)
    expect(计数.createPairingCode).toBe(0)
  })

  test("FR-001 点击「下载本机助手」：生成配对码并交出下载地址，卡片进入运行/配对步骤", async () => {
    const { api, 计数 } = 造假api()
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 60_000,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)

    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)

    expect(计数.createPairingCode).toBe(1)
    expect(下载[0]).toEqual(配对码())
    expect(下载[0].downloadUrl.includes(下载[0].code)).toBe(true)

    await 等(() => 取(host, "browser-onboarding-code") !== null)
    expect(文(取(host, "browser-onboarding-code"))).toBe("配对码：7F3K9Q2A")
    expect(文(取(host, "browser-onboarding-hint"))).toBe(BROWSER_COPY.hints.pairing)
    expect(文(取(host, "browser-onboarding-state"))).toBe("配对中")
    expect(取(host, "browser-onboarding-check") !== null).toBe(true)
    断言无内部术语(全文(host))
  })

  test("FR-001 点击「检查」重查状态，就绪后卡片隐藏", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 未接入() : 就绪() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 60_000 })
    await 等(() => 取(host, "browser-onboarding-check") !== null)

    取(host, "browser-onboarding-check")!.click()
    await 等(() => 取(host, "browser-onboarding-card") === null)

    expect(计数.status).toBe(2)
    expect(计数.createPairingCode).toBe(0)
    expect(全文(host)).toBe("")
  })
})

describe("BrowserOnboardingCard 已在线/离线跳过下载（FR-003）", () => {
  test("FR-003 已在线且已配对：挂载即为就绪，跳过下载并隐藏卡片且保持低频轮询（普通间隔不触发）", async () => {
    const { api, 计数 } = 造假api({ status: () => ({ kind: "ok", value: 就绪() }) })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })

    await 等(() => 计数.status === 1)
    await 等一会儿(30)

    expect(取(host, "browser-onboarding-card") === null).toBe(true)
    expect(计数.status).toBe(1)
    expect(计数.createPairingCode).toBe(0)
    expect(下载.length).toBe(0)
    expect(全文(host)).toBe("")
  })

  test("FR-003 已在线且已配对：轮询自动检测为就绪，无需点击下载", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 未接入() : 就绪() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 15,
    })

    await 等(() => 取(host, "browser-onboarding-card") !== null)
    await 等(() => 取(host, "browser-onboarding-card") === null)

    expect(计数.status >= 2).toBe(true)
    expect(计数.createPairingCode).toBe(0)
    expect(下载.length).toBe(0)
    expect(全文(host)).toBe("")
  })

  test("FR-003 离线（已绑定终端）：展示离线诊断，重新下载配对后恢复并隐藏", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 离线("办公室电脑") : 就绪() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 60_000,
    })

    await 等(() => 取(host, "browser-onboarding-card") !== null)
    expect(文(取(host, "browser-onboarding-state"))).toBe("离线")
    expect(文(取(host, "browser-onboarding-hint"))).toBe(BROWSER_COPY.hints.offline("办公室电脑"))
    expect(取(host, "browser-onboarding-download") !== null).toBe(true)
    expect(取(host, "browser-onboarding-check") !== null).toBe(true)
    断言无内部术语(全文(host))

    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    await 等(() => 取(host, "browser-onboarding-code") !== null)
    expect(文(取(host, "browser-onboarding-code"))).toBe("配对码：7F3K9Q2A")

    取(host, "browser-onboarding-check")!.click()
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status).toBe(2)
    expect(计数.createPairingCode).toBe(1)
  })
})

describe("BrowserOnboardingCard 失败诊断与重试（FR-002）", () => {
  test("FR-002 点击下载但取码失败：显示诊断与「重试」，重试成功后恢复引导", async () => {
    let 码次 = 0
    const { api, 计数 } = 造假api({
      createPairingCode: () => {
        码次 += 1
        return 码次 === 1
          ? { kind: "failed", message: "网络失败" }
          : { kind: "ok", value: 配对码() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 60_000,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)

    取(host, "browser-onboarding-download")!.click()
    await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
    expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(BROWSER_COPY.diagnostics.downloadRequestFailed)
    const 重试 = 取(host, "browser-onboarding-retry")
    expect(重试 !== null).toBe(true)
    expect(文(重试)).toBe("重试")
    expect(下载.length).toBe(0)

    重试!.click()
    await 等(() => 下载.length === 1)
    expect(计数.createPairingCode).toBe(2)
    await 等(() => 取(host, "browser-onboarding-diagnostic") === null)
    expect(文(取(host, "browser-onboarding-code"))).toBe("配对码：7F3K9Q2A")
    断言无内部术语(全文(host))
  })

  test("FR-002 下载校验失败：下载回调拒绝时显示诊断与重试", async () => {
    let 下次 = 0
    const { api, 计数 } = 造假api()
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下次 += 1
        if (下次 === 1) throw new Error("checksum mismatch")
        下载.push(pairing)
      },
      pollIntervalMs: 60_000,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)

    取(host, "browser-onboarding-download")!.click()
    await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
    expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(BROWSER_COPY.diagnostics.downloadVerifyFailed)
    expect(下载.length).toBe(0)

    取(host, "browser-onboarding-retry")!.click()
    await 等(() => 下载.length === 1)
    expect(计数.createPairingCode).toBe(2)
    await 等(() => 取(host, "browser-onboarding-diagnostic") === null)
    expect(文(取(host, "browser-onboarding-code"))).toBe("配对码：7F3K9Q2A")
  })

  test("FR-002 检查失败：显示诊断与「重试」，重试成功后隐藏", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        if (次 === 1) return { kind: "ok", value: 未接入() }
        if (次 === 2) return { kind: "failed", message: "连接服务失败" }
        return { kind: "ok", value: 就绪() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 60_000 })
    await 等(() => 取(host, "browser-onboarding-check") !== null)

    取(host, "browser-onboarding-check")!.click()
    await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
    expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(BROWSER_COPY.diagnostics.checkFailed)
    expect(文(取(host, "browser-onboarding-retry"))).toBe("重试")

    取(host, "browser-onboarding-retry")!.click()
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status).toBe(3)
  })

  test("FR-002 浏览器未安装或被占用：按原因显示诊断与重试", async () => {
    const 场景 = [
      { code: "browser_unavailable", 期望: BROWSER_COPY.diagnostics.browserUnavailable },
      { code: "browser_busy", 期望: BROWSER_COPY.diagnostics.browserBusy },
    ] as const

    for (const { code, 期望 } of 场景) {
      let 次 = 0
      const { api } = 造假api({
        status: () => {
          次 += 1
          if (次 === 1) return { kind: "ok", value: 未接入() }
          if (次 === 2) return { kind: "rejected", code, message: "服务端原因" }
          return { kind: "ok", value: 就绪() }
        },
      })
      const host = 挂({ api, pollIntervalMs: 60_000 })
      await 等(() => 取(host, "browser-onboarding-check") !== null)

      取(host, "browser-onboarding-check")!.click()
      await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
      expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(期望)
      expect(取(host, "browser-onboarding-retry") !== null).toBe(true)

      取(host, "browser-onboarding-retry")!.click()
      await 等(() => 取(host, "browser-onboarding-card") === null)

      挂过的.pop()!()
    }
  })

  test("FR-002 配对超时：过期后显示诊断与「重试」，重试重新下载新配对码", async () => {
    let 现在 = 1_000_000
    let 状态次 = 0
    let 码次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        状态次 += 1
        return { kind: "ok", value: 状态次 === 1 ? 未接入() : 配对中() }
      },
      createPairingCode: () => {
        码次 += 1
        if (码次 === 1) {
          return {
            kind: "ok",
            value: 配对码({ code: "7F3K9Q2A", expiresAt: 1060 }),
          }
        }
        return {
          kind: "ok",
          value: 配对码({
            code: "ABCD2345",
            expiresAt: 4_000_000_000,
            downloadUrl: "/openhive/browser-automation/bridge/download?code=ABCD2345",
          }),
        }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      now: () => 现在,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 60_000,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)

    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    await 等(() => 文(取(host, "browser-onboarding-code")) === "配对码：7F3K9Q2A")

    现在 = 1_062_000
    取(host, "browser-onboarding-check")!.click()
    await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
    expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(BROWSER_COPY.diagnostics.pairingTimeout)
    expect(文(取(host, "browser-onboarding-retry"))).toBe("重试")

    取(host, "browser-onboarding-retry")!.click()
    await 等(() => 下载.length === 2)
    expect(计数.createPairingCode).toBe(2)
    await 等(() => 取(host, "browser-onboarding-diagnostic") === null)
    expect(文(取(host, "browser-onboarding-code"))).toBe("配对码：ABCD2345")
  })
})


describe("028 fix wave1 · 引导卡状态机（FR-001/003/005）", () => {
  test("FR-001 配对中→服务端 offline：清掉本地配对信号，展示离线诊断（不被本地配对码遮盖）", async () => {
    let 次 = 0
    const { api } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 未接入() : 离线("办公室电脑") }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)
    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    expect(取(host, "browser-onboarding-code") !== null).toBe(true)

    await 等(() => 文(取(host, "browser-onboarding-state")) === "离线")
    expect(取(host, "browser-onboarding-code") === null).toBe(true)
    expect(文(取(host, "browser-onboarding-hint"))).toBe(BROWSER_COPY.hints.offline("办公室电脑"))
  })

  test("FR-003 就绪后低频轮询：桥离线后卡片自动重新出现；恢复就绪后再次隐藏", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        if (次 <= 2) return { kind: "ok", value: 就绪() }
        if (次 === 3) return { kind: "ok", value: 离线("办公室电脑") }
        return { kind: "ok", value: 就绪() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 10, readyPollIntervalMs: 10 })
    await 等(() => 计数.status >= 1)
    expect(取(host, "browser-onboarding-card") === null).toBe(true)

    await 等(() => 计数.status >= 3)
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    expect(文(取(host, "browser-onboarding-state"))).toBe("离线")

    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status >= 4).toBe(true)
  })

  test("FR-003 offline→ready：轮询自动检测就绪并隐藏，随后保持低频轮询", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 离线() : 就绪() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 5, readyPollIntervalMs: 60_000 })
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    await 等(() => 取(host, "browser-onboarding-card") === null)
    const 就绪时次 = 计数.status
    await 等一会儿(25)
    // 就绪后按 readyPollIntervalMs 低频轮询，不按普通 5ms 猛刷。
    expect(计数.status).toBe(就绪时次)
  })

  test("FR-003 就绪低频轮询定时器在卸载时清理（#005-03）", async () => {
    const { api, 计数 } = 造假api({ status: () => ({ kind: "ok", value: 就绪() }) })
    const host = 挂({ api, pollIntervalMs: 5, readyPollIntervalMs: 20 })
    await 等(() => 计数.status === 1)
    await 等一会儿(30)
    expect(计数.status >= 2).toBe(true)
    const 卸载时次 = 计数.status
    挂过的.pop()!()
    await 等一会儿(80)
    expect(计数.status).toBe(卸载时次)
  })
})


describe("028 fix wave1 · FR-002 下载校验与结构化诊断", () => {
  const 配对 = (): BrowserPairingCode => ({
    code: "7F3K9Q2A",
    expiresAt: 4_000_000_000,
    downloadUrl: "/openhive/browser-automation/bridge/download?code=7F3K9Q2A",
  })

  test("FR-002 默认下载校验：fetch 成功 + octet-stream + 非空 blob 才触发保存", async () => {
    const saved: Array<{ size: number; filename: string }> = []
    await downloadBridgeBinary(配对(), {
      fetch: (async () =>
        new Response(new Uint8Array([0x4d, 0x5a, 0x90]), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="openhive-browser-bridge-7F3K9Q2A.exe"',
          },
        })) as unknown as typeof fetch,
      saveFile: (blob, filename) => {
        saved.push({ size: blob.size, filename })
      },
    })
    expect(saved).toEqual([{ size: 3, filename: "openhive-browser-bridge-7F3K9Q2A.exe" }])
  })

  test("FR-002 默认下载失败分类：404 binary_unavailable / 401 / 网络 / 类型错 / 空内容", async () => {
    const failure = async (fetchImpl: typeof fetch): Promise<string> => {
      try {
        await downloadBridgeBinary(配对(), { fetch: fetchImpl, saveFile: () => {} })
        return "ok"
      } catch (error) {
        return error instanceof BrowserDownloadError ? error.code : "other"
      }
    }
    expect(
      await failure((async () =>
        new Response(JSON.stringify({ ok: false, code: "binary_unavailable" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch),
    ).toBe("binary_unavailable")
    expect(await failure((async () => new Response("", { status: 401 })) as unknown as typeof fetch)).toBe(
      "unauthenticated",
    )
    expect(
      await failure((async () => {
        throw new Error("network down")
      }) as unknown as typeof fetch),
    ).toBe("download_failed")
    expect(
      await failure((async () =>
        new Response("<html>login</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as unknown as typeof fetch),
    ).toBe("download_verify_failed")
    expect(
      await failure((async () =>
        new Response(new Uint8Array(0), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })) as unknown as typeof fetch),
    ).toBe("download_verify_failed")
  })

  test("FR-002 生产路径（卡片注入 fetch + saveFile）：下载成功进入配对中；404 显示获取失败诊断与重试", async () => {
    let 下载次 = 0
    const saved: number[] = []
    const fetchImpl = (async () => {
      下载次 += 1
      if (下载次 === 1) {
        return new Response(JSON.stringify({ ok: false, code: "binary_unavailable" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })
    }) as unknown as typeof fetch
    const { api } = 造假api()
    const host = 挂({
      api,
      fetch: fetchImpl,
      saveFile: (blob) => {
        saved.push(blob.size)
      },
      pollIntervalMs: 60_000,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)
    取(host, "browser-onboarding-download")!.click()
    await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
    expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(BROWSER_COPY.diagnostics.downloadRequestFailed)
    expect(saved).toEqual([])

    取(host, "browser-onboarding-retry")!.click()
    await 等(() => saved.length === 1)
    expect(saved).toEqual([3])
    expect(取(host, "browser-onboarding-diagnostic") === null).toBe(true)
  })

  test("FR-002 服务端结构化诊断码映射：status.diagnostic 在就绪但浏览器不可用/被占用时显示诊断", async () => {
    const 场景 = [
      { diagnostic: "browser_unavailable", 期望: BROWSER_COPY.diagnostics.browserUnavailable },
      { diagnostic: "browser_not_found", 期望: BROWSER_COPY.diagnostics.browserUnavailable },
      { diagnostic: "browser_busy", 期望: BROWSER_COPY.diagnostics.browserBusy },
    ] as const
    for (const { diagnostic, 期望 } of 场景) {
      const { api } = 造假api({
        status: () => ({ kind: "ok", value: { ...就绪(), diagnostic } as BrowserStatus }),
      })
      const host = 挂({ api, pollIntervalMs: 60_000 })
      await 等(() => 取(host, "browser-onboarding-diagnostic") !== null)
      expect(文(取(host, "browser-onboarding-diagnostic"))).toBe(期望)
      expect(取(host, "browser-onboarding-card") !== null).toBe(true)
      挂过的.pop()!()
    }
  })
})

describe("BrowserOnboardingCard 功能关闭与生命周期（FR-024 / #005-03）", () => {
  test("FR-024 功能关闭（enabled:false）：不渲染卡片、不请求配对码、不轮询", async () => {
    const { api, 计数 } = 造假api({ status: () => ({ kind: "ok", value: 关闭() }) })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })

    await 等(() => 计数.status === 1)
    await 等一会儿(30)

    expect(取(host, "browser-onboarding-card") === null).toBe(true)
    expect(计数.status).toBe(1)
    expect(计数.createPairingCode).toBe(0)
    expect(下载.length).toBe(0)
    expect(全文(host)).toBe("")
  })

  test("迟到回包被作废：检查已就绪后，较早的未接入回包不把卡片翻回来", async () => {
    let 次 = 0
    let 解挂起: (outcome: BrowserOutcome<BrowserStatus>) => void = () => {}
    const { api } = 造假api({
      status: () => {
        次 += 1
        if (次 === 1) return { kind: "ok", value: 未接入() }
        if (次 === 2) {
          return new Promise<BrowserOutcome<BrowserStatus>>((resolve) => {
            解挂起 = resolve
          })
        }
        return { kind: "ok", value: 就绪() }
      },
    })
    const host = 挂({ api, pollIntervalMs: 5 })
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    await 等(() => 次 === 2)

    取(host, "browser-onboarding-check")!.click()
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(次).toBe(3)

    解挂起({ kind: "ok", value: 未接入() })
    await 等一会儿(20)
    expect(取(host, "browser-onboarding-card") === null).toBe(true)
    expect(全文(host).includes("连接本机浏览器")).toBe(false)
  })

  test("卸载后停止轮询（#005-03）", async () => {
    const { api, 计数 } = 造假api()
    const host = 挂({ api, pollIntervalMs: 40 })
    await 等(() => 取(host, "browser-onboarding-card") !== null)
    expect(计数.status).toBe(1)

    挂过的.pop()!()
    await 等一会儿(100)

    expect(计数.status).toBe(1)
    expect(document.body.textContent ?? "").toBe("")
  })
})

describe("BrowserOnboardingCard 固定文案与生产接线（FR-001/024）", () => {
  const 收字符串 = (value: unknown, out: string[]) => {
    if (typeof value === "string") out.push(value)
    else if (typeof value === "function") {
      out.push(String(value))
      out.push(String(Reflect.apply(value, undefined, ["示例"])))
    } else if (Array.isArray(value)) for (const item of value) 收字符串(item, out)
    else if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) 收字符串(item, out)
    }
  }

  test("固定短语逐字且全部文案无内部术语", () => {
    expect(BROWSER_COPY.title).toBe("连接本机浏览器")
    expect([...BROWSER_COPY.steps]).toEqual(["未接入", "下载本机助手", "运行", "配对", "自检", "就绪"])
    expect(BROWSER_COPY.actions).toEqual({ download: "下载本机助手", check: "检查", retry: "重试" })
    expect(BROWSER_COPY.stateBadge.unpaired).toBe("未接入")
    expect(BROWSER_COPY.stateBadge.ready).toBe("就绪")

    const 字符串: string[] = []
    收字符串(BROWSER_COPY, 字符串)
    for (const 文本 of 字符串) 断言无内部术语(文本)
  })

  test("生产接线（源码结构）：右栏提醒横带后置挂载 BrowserConnectionStatus；dock 不再挂接入大卡片；SessionPanel 不变", async () => {
    const { readFileSync } = await import("node:fs")
    const 槽源 = readFileSync(new URL("../ai-session/ai-session-slot.tsx", import.meta.url), "utf8")
    const 面板源 = readFileSync(new URL("../ai-session/session-panel.tsx", import.meta.url), "utf8")
    const 提醒带源 = readFileSync(new URL("../personal-memory/memory-alert-band.tsx", import.meta.url), "utf8")

    expect(槽源.includes("BrowserOnboardingDock")).toBe(false)
    expect(槽源.includes("onboarding-dock")).toBe(false)
    expect(槽源.includes("@/browser-automation/browser-connection-status")).toBe(true)
    expect((槽源.match(/<BrowserConnectionStatus\b/g) ?? []).length).toBe(1)
    const 带位 = 槽源.indexOf("<MemoryAlertBand")
    expect(带位 >= 0).toBe(true)
    const 后置匹配 = 槽源.slice(带位).match(/后置=\{\s*<BrowserConnectionStatus[\s\S]*?\/>/)
    expect(后置匹配 !== null).toBe(true)
    const 接线 = 后置匹配![0]
    expect(接线).toMatch(/\bapi=\{props\.browserApi\}/)
    expect(接线).toMatch(/\bonDownload=\{props\.onDownloadBrowserBridge\}/)

    expect(提醒带源.includes("后置?: JSX.Element")).toBe(true)
    expect(提醒带源.includes("props.后置")).toBe(true)
    expect(面板源.includes("dock?: JSX.Element")).toBe(true)
    expect(面板源.includes("提醒入口?: JSX.Element")).toBe(true)
    expect(面板源.includes("browser-automation")).toBe(false)
    expect(面板源.includes("BrowserOnboarding")).toBe(false)
  })
})

describe("028 连接体验修复 · 自动配对轮询与瞬时失败恢复（FR-002/FR-003）", () => {
  test("FR-003 下载后无需点检查：自动轮询检测到就绪并隐藏卡片", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        return { kind: "ok", value: 次 === 1 ? 未接入() : 就绪() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)
    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status >= 2).toBe(true)
  })

  test("FR-002 状态轮询瞬时失败后自动退避重试并恢复，不永久停在配对中/失败态", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        if (次 === 1) return { kind: "ok", value: 未接入() }
        if (次 === 2) return { kind: "failed", message: "network" }
        return { kind: "ok", value: 就绪() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })
    await 等(() => 取(host, "browser-onboarding-download") !== null)
    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status >= 3).toBe(true)
  })

  test("FR-002 初次状态读取失败 → 重试成功 → 下载 → 自动轮询就绪，全程不要求手动检查", async () => {
    let 次 = 0
    const { api, 计数 } = 造假api({
      status: () => {
        次 += 1
        if (次 === 1) return { kind: "failed", message: "down" }
        return { kind: "ok", value: 次 === 2 ? 未接入() : 就绪() }
      },
    })
    const 下载: BrowserPairingCode[] = []
    const host = 挂({
      api,
      onDownload: (pairing) => {
        下载.push(pairing)
      },
      pollIntervalMs: 5,
    })
    await 等(() => 取(host, "browser-onboarding-retry") !== null)
    取(host, "browser-onboarding-retry")!.click()
    await 等(() => 取(host, "browser-onboarding-download") !== null)
    取(host, "browser-onboarding-download")!.click()
    await 等(() => 下载.length === 1)
    await 等(() => 取(host, "browser-onboarding-card") === null)
    expect(计数.status >= 3).toBe(true)
  })
})
