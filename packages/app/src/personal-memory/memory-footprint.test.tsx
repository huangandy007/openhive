/**
 * 027 · 工作足迹折叠条 / 时间线 / 关闭开关（T017 / C-UI-7 / C-UI-9 / FR-044、FR-046、FR-047）。
 *
 * - 折叠条文案逐字；展开只读时间线只含月份 / 项目类型 / 时间范围 / 产出类型与数量；
 * - 不显示案件名 / 项目名 / 人名 / 金额（夹具故意夹带这些字段）；
 * - 关闭写偏好 `personalMemory.workFootprint=off`，成功立即停展示；写失败不能假装已关；
 * - 读取失败只显示「读取失败」，不显示 0 / 空时间线 / 折叠条。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { PreferencesApi } from "@/ai-assets/preferences-api"
import type { FootprintView, MemoryApi, MemoryOutcome } from "./memory-api"
import { MemoryFootprint, type MemoryFootprintProps } from "./memory-footprint"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryFootprintProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryFootprint {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = <T extends HTMLElement = HTMLElement>(host: HTMLElement, slot: string) =>
  host.querySelector<T>(`[data-slot="${slot}"]`)
const 取全部 = <T extends HTMLElement = HTMLElement>(host: HTMLElement, slot: string) =>
  [...host.querySelectorAll<T>(`[data-slot="${slot}"]`)]
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等(条件: () => boolean, 上限 = 80) {
  for (let i = 0; i < 上限; i += 1) {
    if (条件()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error("等待界面更新超时")
}

/** 夹具：响应里故意夹带敏感字段，界面也不得渲染（即使替身绕过解析器）。 */
const 足迹数据 = (): FootprintView =>
  ({
    enabled: true,
    summaryLine: "4 个项目 · 37 次会话 · 12 份成果",
    months: [
      {
        month: "2026-12",
        projectType: "private",
        range: "12-01 至 12-20",
        docs: [
          { type: "分析报告", count: 3 },
          { type: "询问笔录", count: 1 },
        ],
        projectName: "张三诈骗专案",
        caseName: "张三诈骗案",
        personName: "张三",
        amount: "120 万元",
      },
      {
        month: "2026-11",
        projectType: "shared",
        range: "11-01 至 11-30",
        docs: [{ type: "资金分析表", count: 2 }],
        projectName: "李四非法集资案",
      },
      {
        month: "2025-08",
        projectType: "未知",
        range: "08-01 至 08-31",
        docs: [{ type: "研判报告", count: 1 }],
      },
    ],
    yearlyRollup: [
      { year: 2025, projectCount: 2, sessionCount: 9, artifactCount: 4, personName: "王五" },
    ],
  }) as unknown as FootprintView

const 开启结果 = (): MemoryOutcome<FootprintView> => ({ kind: "ok", value: 足迹数据() })
const 关闭结果 = (): MemoryOutcome<FootprintView> => ({
  kind: "ok",
  value: { enabled: false, months: [], yearlyRollup: [] },
})
const 读失败 = (): MemoryOutcome<FootprintView> => ({
  kind: "failed",
  message: "读取失败",
  code: "read_failed",
})

function 造替身(选项: {
  readonly footprint?: () => Promise<MemoryOutcome<FootprintView>>
  readonly write?: (key: string, value: string) => Promise<boolean>
} = {}) {
  const 调用: string[] = []
  let 足迹次数 = 0
  const api: Pick<MemoryApi, "footprint"> = {
    footprint: async () => {
      调用.push("footprint")
      足迹次数 += 1
      return 选项.footprint ? 选项.footprint() : 开启结果()
    },
  }
  const 偏好: Pick<PreferencesApi, "write"> = {
    write: async (key, value) => {
      调用.push(`write:${key}=${value}`)
      return 选项.write ? 选项.write(key, value) : true
    },
  }
  return { api, 偏好, 调用, 足迹次数: () => 足迹次数 }
}

describe("MemoryFootprint 折叠条与时间线（C-UI-7 / C-UI-9）", () => {
  test("折叠条逐字、默认收起、展开显示只读时间线与年度汇总", async () => {
    const { api, 偏好, 调用 } = 造替身()
    const host = 挂({ api, preferences: 偏好 })

    await 等(() => 取(host, "memory-footprint-bar") !== null)

    expect(调用).toEqual(["footprint"])
    expect(文(取(host, "memory-footprint-bar"))).toContain(
      "工作足迹（近 12 个月）· 4 个项目 · 37 次会话 · 12 份成果 · 自动汇总，不占字数",
    )
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-expand"))).toBe("展开 ▾")
    expect(取(host, "memory-footprint-timeline") === null).toBe(true)

    // 关闭开关与两条固定旁注（C-UI-7 / FR-044）
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-toggle"))).toBe("关闭工作足迹")
    expect(文(取(host, "memory-footprint-close-note"))).toBe("关闭后不再汇总，可随时重开")
    expect(文(取(host, "memory-footprint-privacy-note"))).toBe(
      "只记项目类型、时间范围和产出类型，不记案件名、人名、金额",
    )

    取<HTMLButtonElement>(host, "memory-footprint-expand")!.click()
    await 等(() => 取(host, "memory-footprint-timeline") !== null)

    const 月份行 = 取全部(host, "memory-footprint-month")
    expect(月份行.length).toBe(3)
    expect(文(月份行[0]!)).toContain("2026 年 12 月")
    expect(文(月份行[0]!)).toContain("私有项目")
    expect(文(月份行[0]!)).toContain("12-01 至 12-20")
    expect(文(月份行[0]!)).toContain("分析报告 3 份")
    expect(文(月份行[0]!)).toContain("询问笔录 1 份")
    expect(文(月份行[1]!)).toContain("共享项目")
    expect(文(月份行[2]!)).toContain("未知")

    // 更早年份折叠为年度汇总：默认不展开
    const 年度 = 取<HTMLDetailsElement>(host, "memory-footprint-yearly")
    expect(年度 !== null).toBe(true)
    expect(年度!.open).toBe(false)
    expect(文(年度!)).toContain("2025 年 · 2 个项目 · 9 次会话 · 4 份成果")

    // 不显示原始枚举值，也不显示任何案件名 / 项目名 / 人名 / 金额
    const 全文 = host.textContent ?? ""
    for (const 敏感 of [
      "张三",
      "李四",
      "王五",
      "诈骗",
      "非法集资",
      "120 万元",
      "private",
      "shared",
    ]) {
      expect(全文.includes(敏感)).toBe(false)
    }
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-expand"))).toBe("收起 ▴")
  })

  test("再次点击收起时间线", async () => {
    const { api, 偏好 } = 造替身()
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-bar") !== null)

    取<HTMLButtonElement>(host, "memory-footprint-expand")!.click()
    await 等(() => 取(host, "memory-footprint-timeline") !== null)
    取<HTMLButtonElement>(host, "memory-footprint-expand")!.click()
    await 等(() => 取(host, "memory-footprint-timeline") === null)
    expect(取(host, "memory-footprint-timeline") === null).toBe(true)
  })

  test("读取失败：只显示「读取失败」，不显示 0 / 空时间线 / 折叠条", async () => {
    const { api, 偏好 } = 造替身({ footprint: async () => 读失败() })
    const host = 挂({ api, preferences: 偏好 })

    await 等(() => 取(host, "memory-footprint-read-failed") !== null)

    expect(文(取(host, "memory-footprint-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-footprint-bar") === null).toBe(true)
    expect(取(host, "memory-footprint-timeline") === null).toBe(true)
    expect(取(host, "memory-footprint-disabled") === null).toBe(true)
    const 全文 = host.textContent ?? ""
    expect(全文.includes("0 个项目")).toBe(false)
    expect(全文.includes("暂无")).toBe(false)
  })

  test("拒绝类读取失败同样只显示「读取失败」", async () => {
    const { api, 偏好 } = 造替身({
      footprint: async () => ({ kind: "rejected", code: "read_failed", error: "读取失败" }),
    })
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-read-failed") !== null)
    expect(文(取(host, "memory-footprint-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-footprint-bar") === null).toBe(true)
  })
})

describe("MemoryFootprint 关闭 / 重开开关（C-UI-7 / FR-046 / FR-047）", () => {
  test("关闭：写偏好 personalMemory.workFootprint=off，成功后立即停展示并显示已关闭", async () => {
    const { api, 偏好, 调用 } = 造替身()
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-bar") !== null)

    取<HTMLButtonElement>(host, "memory-footprint-toggle")!.click()
    await 等(() => 取(host, "memory-footprint-disabled") !== null)

    expect(调用).toEqual(["footprint", "write:personalMemory.workFootprint=off"])
    expect(取(host, "memory-footprint-bar") === null).toBe(true)
    expect(取(host, "memory-footprint-timeline") === null).toBe(true)
    expect(文(取(host, "memory-footprint-disabled"))).toContain("工作足迹已关闭")
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-toggle"))).toBe("开启工作足迹")
    const 全文 = host.textContent ?? ""
    expect(全文.includes("0 个项目")).toBe(false)
    expect(全文.includes("没有发现")).toBe(false)
  })

  test("关闭写偏好失败：显示错误、保留原展示，不假装已关", async () => {
    const { api, 偏好, 调用 } = 造替身({ write: async () => false })
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-bar") !== null)

    取<HTMLButtonElement>(host, "memory-footprint-toggle")!.click()
    await 等(() => 取(host, "memory-footprint-error") !== null)

    expect(调用).toEqual(["footprint", "write:personalMemory.workFootprint=off"])
    expect(取(host, "memory-footprint-error")!.getAttribute("role")).toBe("alert")
    expect(文(取(host, "memory-footprint-error"))).toBe("操作失败，请稍后重试")
    expect(取(host, "memory-footprint-bar") !== null).toBe(true)
    expect(取(host, "memory-footprint-disabled") === null).toBe(true)
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-toggle"))).toBe("关闭工作足迹")
  })

  test("服务端返回已关闭：显示已关闭与「开启工作足迹」，不显示 0 个项目", async () => {
    const { api, 偏好 } = 造替身({ footprint: async () => 关闭结果() })
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-disabled") !== null)

    expect(文(取(host, "memory-footprint-disabled"))).toContain("工作足迹已关闭")
    expect(文(取<HTMLButtonElement>(host, "memory-footprint-toggle"))).toBe("开启工作足迹")
    expect(取(host, "memory-footprint-bar") === null).toBe(true)
    const 全文 = host.textContent ?? ""
    expect(全文.includes("0 个项目")).toBe(false)
  })

  test("重开：写偏好 on 并重新读取，恢复折叠条", async () => {
    let 已关 = true
    const { api, 偏好, 调用 } = 造替身({
      footprint: async () => (已关 ? 关闭结果() : 开启结果()),
      write: async (_key, value) => {
        已关 = value === "off"
        return true
      },
    })
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-disabled") !== null)

    取<HTMLButtonElement>(host, "memory-footprint-toggle")!.click()
    await 等(() => 取(host, "memory-footprint-bar") !== null)

    expect(调用).toEqual([
      "footprint",
      "write:personalMemory.workFootprint=on",
      "footprint",
    ])
    expect(取(host, "memory-footprint-disabled") === null).toBe(true)
  })

  test("页面根容器占满高度并可纵向滚动：时间线变长时能滚到页面底部", async () => {
    const { api, 偏好 } = 造替身()
    const host = 挂({ api, preferences: 偏好 })
    await 等(() => 取(host, "memory-footprint-bar") !== null)

    const 根 = 取(host, "memory-footprint")!
    expect(根.classList.contains("h-full")).toBe(true)
    expect(根.classList.contains("overflow-y-auto")).toBe(true)
  })
})
