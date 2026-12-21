/**
 * 右栏「记忆提议」提醒入口三态 + 生产接线（027 T010 / C-UI-3 / C-UI-9 / FR-037）。
 *
 * 断言纪律：存在性用布尔比较（`#013-12`）；固定文案逐字（`#006-22`）；失败绝不退化成 0 /
 * 「没有新提醒」（fail-closed）；清洁卸载（`#005-03`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { ALERT_COPY } from "./memory-copy"
import { createMemoryApi, type MemoryApi, type MemoryOutcome } from "./memory-api"
import { MemoryAlertEntry, type MemoryAlertEntryProps } from "./memory-alert-entry"
import { MemoryAlertEntryConnected, type MemoryAlertEntryConnectedProps, refreshMemoryAlerts } from "./memory-alert-entry-connected"
import { MemoryAlertBand } from "./memory-alert-band"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂元素(节点: () => ReturnType<typeof MemoryAlertEntry>) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(节点, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 挂行 = (props: MemoryAlertEntryProps) => 挂元素(() => <MemoryAlertEntry {...props} />)
const 挂接线 = (props: MemoryAlertEntryConnectedProps) => 挂元素(() => <MemoryAlertEntryConnected {...props} />)

const 取 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等数轮() {
  for (let 趟 = 0; 趟 < 6; 趟 += 1) await Promise.resolve()
}

type 告警回包 = MemoryOutcome<{ readonly pendingCount: number }>

const 假告警api = (alerts: () => Promise<告警回包>) =>
  ({
    alerts,
  }) satisfies Pick<MemoryApi, "alerts">

describe("MemoryAlertEntry 三态（C-UI-3 / FR-037）", () => {
  test("有提议：可点按钮显示「● 记忆提议 N」+「查看 ▸」，点击触发进入待确认区", () => {
    let 打开次数 = 0
    const host = 挂行({
      state: { kind: "ok", pendingCount: 3 },
      onOpen: () => {
        打开次数 += 1
      },
    })
    const 行 = 取(host, "memory-alert-entry")
    expect(行 !== null).toBe(true)
    expect(行!.tagName).toBe("BUTTON")
    expect(文(取(host, "memory-alert-pending"))).toBe(ALERT_COPY.pending(3))
    expect(文(取(host, "memory-alert-pending"))).toBe("● 记忆提议 3")
    expect(文(取(host, "memory-alert-view"))).toBe("查看 ▸")
    expect((取(host, "memory-alert-pending")!.className ?? "").includes("v2-brand-gold")).toBe(true)

    行!.click()
    expect(打开次数).toBe(1)
  })

  test("没有提议：不可点，显示「没有新提醒」，无跳转元素", () => {
    let 打开次数 = 0
    const host = 挂行({
      state: { kind: "ok", pendingCount: 0 },
      onOpen: () => {
        打开次数 += 1
      },
    })
    const 行 = 取(host, "memory-alert-entry")
    expect(行 !== null).toBe(true)
    expect(行!.tagName === "BUTTON").toBe(false)
    expect(文(行)).toBe("没有新提醒")
    expect(取(host, "memory-alert-view") === null).toBe(true)
    行!.click()
    expect(打开次数).toBe(0)
  })

  test("失败态：显示「读取失败」，绝不显示 0 / 「没有新提醒」，不可点", () => {
    let 打开次数 = 0
    const host = 挂行({
      state: { kind: "failed" },
      onOpen: () => {
        打开次数 += 1
      },
    })
    const 行 = 取(host, "memory-alert-entry")
    expect(行 !== null).toBe(true)
    expect(行!.tagName === "BUTTON").toBe(false)
    expect(文(行)).toBe("读取失败")
    expect(文(行)).toBe(ALERT_COPY.readFailed)
    expect(取(host, "memory-alert-pending") === null).toBe(true)
    expect(取(host, "memory-alert-view") === null).toBe(true)

    const 全文 = host.textContent ?? ""
    expect(全文.includes("没有新提醒")).toBe(false)
    expect(/\b0\b/.test(全文)).toBe(false)
    expect((行!.className ?? "").includes("v2-state-fg-danger")).toBe(true)
    行!.click()
    expect(打开次数).toBe(0)
  })

  test("非法计数（负数 / 小数 / NaN / Infinity）同样按「读取失败」，不显示 0", () => {
    for (const 非法 of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const host = 挂行({ state: { kind: "ok", pendingCount: 非法 } })
      const 行 = 取(host, "memory-alert-entry")
      expect(文(行)).toBe("读取失败")
      expect(取(host, "memory-alert-pending") === null).toBe(true)
      expect((host.textContent ?? "").includes("没有新提醒")).toBe(false)
    }
  })
})

describe("MemoryAlertEntryConnected（C-UI-3 / FR-037）", () => {
  test("读取成功：只查一次 alerts，按 pending_count 渲染有提议态", async () => {
    let 调用 = 0
    let 打开次数 = 0
    const host = 挂接线({
      api: 假告警api(async () => {
        调用 += 1
        return { kind: "ok", value: { pendingCount: 7 } }
      }),
      onOpen: () => {
        打开次数 += 1
      },
    })
    await 等数轮()

    expect(调用).toBe(1)
    const 行 = 取(host, "memory-alert-entry")
    expect(行 !== null).toBe(true)
    expect(行!.tagName).toBe("BUTTON")
    expect(文(取(host, "memory-alert-pending"))).toBe("● 记忆提议 7")
    expect(文(取(host, "memory-alert-view"))).toBe("查看 ▸")
    行!.click()
    expect(打开次数).toBe(1)
  })

  test("读取成功且为 0：显示「没有新提醒」，不可点", async () => {
    const host = 挂接线({
      api: 假告警api(async () => ({ kind: "ok", value: { pendingCount: 0 } })),
    })
    await 等数轮()

    const 行 = 取(host, "memory-alert-entry")
    expect(文(行)).toBe("没有新提醒")
    expect(行!.tagName === "BUTTON").toBe(false)
  })

  test("服务端拒绝 / 请求失败 / 抛错：一律「读取失败」，不显示 0 或「没有新提醒」", async () => {
    const 失败源: Array<() => Promise<告警回包>> = [
      async () => ({ kind: "rejected", code: "unauthorized", error: "未登录" }),
      async () => ({ kind: "failed", message: "网络异常" }),
      async () => Promise.reject(new Error("boom")),
    ]
    for (const alerts of 失败源) {
      let 打开次数 = 0
      const host = 挂接线({
        api: 假告警api(alerts),
        onOpen: () => {
          打开次数 += 1
        },
      })
      await 等数轮()

      const 行 = 取(host, "memory-alert-entry")
      expect(行 !== null).toBe(true)
      expect(文(行)).toBe("读取失败")
      expect(取(host, "memory-alert-pending") === null).toBe(true)
      expect(取(host, "memory-alert-view") === null).toBe(true)
      const 全文 = host.textContent ?? ""
      expect(全文.includes("没有新提醒")).toBe(false)
      expect(/\b0\b/.test(全文)).toBe(false)
      行!.click()
      expect(打开次数).toBe(0)
    }
  })

  test("响应形状非法（缺失 / 非数字 / 负数 / 小数 / NaN）：按「读取失败」，不显示 0", async () => {
    const 非法值: unknown[] = [
      undefined,
      null,
      {},
      { pendingCount: null },
      { pendingCount: "3" },
      { pendingCount: -2 },
      { pendingCount: 2.5 },
      { pendingCount: Number.NaN },
      { pendingCount: Number.POSITIVE_INFINITY },
    ]
    for (const 值 of 非法值) {
      const host = 挂接线({
        api: 假告警api(async () => ({ kind: "ok", value: 值 as never })),
      })
      await 等数轮()
      const 行 = 取(host, "memory-alert-entry")
      expect(文(行)).toBe("读取失败")
      expect((host.textContent ?? "").includes("没有新提醒")).toBe(false)
    }
  })

  test("走真实 memory-api：请求 GET /openhive/personal-memory/alerts 并解析 pending_count", async () => {
    const 请求: Array<{ input: string; init?: RequestInit }> = []
    const api = createMemoryApi(async (input, init) => {
      请求.push({ input, init })
      return new Response(JSON.stringify({ ok: true, state: "ok", pending_count: 4 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    const host = 挂接线({ api })
    await 等数轮()

    expect(请求.length).toBe(1)
    expect(请求[0]!.input).toBe("/openhive/personal-memory/alerts")
    expect(文(取(host, "memory-alert-pending"))).toBe("● 记忆提议 4")
  })

  test("卸载后迟到的回包不写状态、不抛错（cleanup 作废标记）", async () => {
    let 解!: (值: 告警回包) => void
    const 闸 = new Promise<告警回包>((resolve) => {
      解 = resolve
    })
    let 调用 = 0
    const host = 挂接线({
      api: 假告警api(() => {
        调用 += 1
        return 闸
      }),
    })
    expect(调用).toBe(1)

    expect(取(host, "memory-alert-entry") === null).toBe(true)
    挂过的.pop()!()
    解({ kind: "ok", value: { pendingCount: 9 } })
    await 等数轮()

    expect(document.body.textContent ?? "").toBe("")
  })
})

describe("MemoryAlertBand（027 T010 修复轮 1：提醒入口独立 shrink-0 横带，不纵向撑开）", () => {
  const 有类 = (节点: HTMLElement, 名: string) =>
    (节点.className ?? "").split(/\s+/).includes(名)

  test("独立横带与 026 提醒带同构（flex/shrink-0/items-center/gap-2/border-b/px-3/py-1），入口不自带 flex-1", async () => {
    const host = 挂元素(() => (
      <MemoryAlertBand api={假告警api(async () => ({ kind: "ok", value: { pendingCount: 2 } }))} />
    ))
    await 等数轮()

    const 带 = 取(host, "memory-alert-band")
    expect(带 !== null).toBe(true)
    expect(带!.getAttribute("data-slot") === "memory-alert-band").toBe(true)
    for (const 类 of ["flex", "min-w-0", "shrink-0", "items-center", "gap-2", "border-b", "px-3", "py-1"]) {
      expect(有类(带!, 类)).toBe(true)
    }
    expect(有类(带!, "flex-col")).toBe(false)

    const 行 = 取(host, "memory-alert-entry")
    expect(行 !== null).toBe(true)
    expect(带!.contains(行!)).toBe(true)
    expect(有类(行!, "flex-1")).toBe(false)
  })

  test("三态入口根节点都不带 flex-1（不会在纵向 flex 容器里被拉高）", () => {
    for (const 状态 of [
      { kind: "ok", pendingCount: 3 } as const,
      { kind: "ok", pendingCount: 0 } as const,
      { kind: "failed" } as const,
    ]) {
      const host = 挂行({ state: 状态 })
      const 行 = 取(host, "memory-alert-entry")
      expect(行 !== null).toBe(true)
      expect(有类(行!, "flex-1")).toBe(false)
    }
  })

  test("refreshMemoryAlerts 触发已挂载入口重新读取（动作后共享刷新触发）", async () => {
    let 调用 = 0
    const host = 挂接线({
      api: 假告警api(async () => {
        调用 += 1
        return { kind: "ok", value: { pendingCount: 调用 === 1 ? 2 : 0 } }
      }),
    })
    await 等数轮()
    expect(调用).toBe(1)
    expect(文(取(host, "memory-alert-pending"))).toBe("● 记忆提议 2")

    refreshMemoryAlerts()
    await 等数轮()
    expect(调用).toBe(2)
    expect(文(取(host, "memory-alert-entry"))).toBe("没有新提醒")
  })
})
