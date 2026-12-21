/**
 * 左栏（T008 / C-UI-2 / C-UI-9 / FR-038）：标题、副标题、分段、类别计数、待确认徽标、
 * 底部入口、常驻用量、读取失败不显示 0。
 *
 * 断言纪律：存在性一律布尔比较（`#013-12`）；文案逐字 `toBe`（`#006-22`）；
 * 夹具值避开组件默认值（`#005-47`）。
 */

import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { MemoryUsage } from "./memory-api"
import { MemoryNav, type MemoryNavProps } from "./memory-nav"

function 挂(props: MemoryNavProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryNav {...props} />, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const 用量: MemoryUsage = {
  rulesChars: 1200,
  rulesCount: 12,
  rulesBudgetChars: 1500,
  rulesBudgetCount: 30,
  truncatedCount: 2,
  scopeDistribution: { global: 8, scenario: 3, project: 1 },
}

const 取 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)

describe("MemoryNav 顶部与分段", () => {
  test("标题、副标题（本人姓名）与快捷新增按钮", () => {
    let 新增 = 0
    const { host, dispose } = 挂({
      userName: "李小蜂",
      segment: "rules",
      onAdd: () => (新增 += 1),
    })
    expect(取(host, "memory-nav-title")?.textContent?.trim()).toBe("我的记忆")
    expect(取(host, "memory-nav-subtitle")?.textContent?.trim()).toBe("跨项目 · 仅李小蜂自己可见")
    const 按钮 = 取(host, "memory-nav-add") as HTMLButtonElement
    expect(按钮 === null).toBe(false)
    expect(按钮.getAttribute("aria-label")).toBe("新增记忆")
    expect(按钮.textContent?.trim()).toBe("＋")
    按钮.click()
    expect(新增).toBe(1)
    dispose()
  })

  test("三段切换：文案逐字、当前段按下态、点击回调", () => {
    const 切换: string[] = []
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      onSegmentChange: (s) => 切换.push(s),
    })
    const 分段 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-nav-segment"]')]
    expect(分段.map((b) => b.textContent?.trim())).toEqual(["规矩类", "资料类", "足迹"])
    expect(分段.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"])
    分段[1]!.click()
    分段[2]!.click()
    expect(切换).toEqual(["memory", "footprint"])
    dispose()
  })

  test("足迹段显示工作足迹分组", () => {
    const { host, dispose } = 挂({ userName: "王五", segment: "footprint" })
    expect(取(host, "memory-nav-footprint-title")?.textContent?.trim()).toBe("工作足迹")
    expect(取(host, "memory-nav-footprint-sub")?.textContent?.trim()).toBe("项目与成果（12 个月）")
    // 足迹段不再列常驻/资料类别
    expect(host.querySelectorAll('[data-slot="memory-nav-kind"]').length).toBe(0)
    dispose()
  })
})

describe("MemoryNav 类别、计数与待确认", () => {
  test("常驻/资料分组标题逐字，9 类全部列出", () => {
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      counts: { kinds: { iron_rule: 4, preference: 7, experience: 2, method: 1 } },
    })
    expect(取(host, "memory-nav-resident-group")?.textContent?.trim()).toBe("常驻 · 每次对话注入")
    expect(取(host, "memory-nav-library-group")?.textContent?.trim()).toBe("资料 · 按需检索")

    const 类按钮 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-nav-kind"]')]
    expect(类按钮.map((b) => b.getAttribute("data-kind"))).toEqual([
      "persona",
      "conduct",
      "iron_rule",
      "preference",
      "habit",
      "experience",
      "procedure",
      "knowledge",
      "method",
    ])
    expect(类按钮.map((b) => b.querySelector('[data-slot="memory-nav-kind-label"]')?.textContent?.trim())).toEqual([
      "人设",
      "行为准则",
      "铁律",
      "我的偏好",
      "习惯",
      "经验",
      "做事流程",
      "知识",
      "方法",
    ])
    const 数 = (kind: string) =>
      类按钮
        .find((b) => b.getAttribute("data-kind") === kind)
        ?.querySelector('[data-slot="memory-nav-kind-count"]')
        ?.textContent?.trim()
    expect(数("iron_rule")).toBe("4")
    expect(数("preference")).toBe("7")
    expect(数("experience")).toBe("2")
    expect(数("method")).toBe("1")
    expect(数("persona")).toBe("0")
    dispose()
  })

  test("未给计数时不出计数元素（不默认显示 0）", () => {
    const { host, dispose } = 挂({ userName: "王五", segment: "rules" })
    expect(host.querySelector('[data-slot="memory-nav-kind-count"]') === null).toBe(true)
    expect(host.querySelector('[data-slot="memory-nav-pending-badge"]') === null).toBe(true)
    dispose()
  })

  test("点击类别回传 section；当前类别按下态", () => {
    const 选中: string[] = []
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      activeSection: "preference",
      counts: { kinds: { preference: 7 } },
      onSelectSection: (s) => 选中.push(s),
    })
    const 偏好 = host.querySelector<HTMLButtonElement>('[data-slot="memory-nav-kind"][data-kind="preference"]')!
    const 铁律 = host.querySelector<HTMLButtonElement>('[data-slot="memory-nav-kind"][data-kind="iron_rule"]')!
    expect(偏好.getAttribute("aria-current")).toBe("true")
    expect(铁律.getAttribute("aria-current") === null).toBe(true)
    铁律.click()
    expect(选中).toEqual(["iron_rule"])
    dispose()
  })

  test("待确认分组：文案逐字、琥珀高亮槽、数量徽标、点击回传 pending", () => {
    const 选中: string[] = []
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      counts: { pending: 5 },
      onSelectSection: (s) => 选中.push(s),
    })
    const 待确认 = 取(host, "memory-nav-pending") as HTMLButtonElement
    expect(待确认 === null).toBe(false)
    expect(取(host, "memory-nav-pending-label")?.textContent?.trim()).toBe("待确认")
    expect(取(host, "memory-nav-pending-badge")?.textContent?.trim()).toBe("5")
    // 琥珀系走主题变量，不写死色值
    expect(待确认.className.includes("--v2-brand-gold")).toBe(true)
    待确认.click()
    expect(选中).toEqual(["pending"])
    dispose()
  })

  test("读取失败：显示读取失败，不显示 0 / 徽标 / 计数", () => {
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      counts: { pending: 3, kinds: { iron_rule: 4 } },
      usage: 用量,
      readFailed: true,
    })
    expect(取(host, "memory-nav-read-failed")?.textContent?.trim()).toBe("读取失败")
    expect(取(host, "memory-nav-pending-badge") === null).toBe(true)
    expect(取(host, "memory-nav-kind-count") === null).toBe(true)
    expect(取(host, "memory-nav-usage") === null).toBe(true)
    // 整个导航里不出现孤零零的 0 文案
    const 文本 = [...host.querySelectorAll<HTMLElement>("button, span")].map((n) => n.textContent?.trim() ?? "")
    expect(文本.includes("0"), JSON.stringify(文本)).toBe(false)
    dispose()
  })
})

describe("MemoryNav 用量与底部入口", () => {
  test("常驻用量：字数/条数、进度条 aria、合并建议", () => {
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      usage: 用量,
      mergeSuggestionCount: 2,
    })
    expect(取(host, "memory-nav-usage-title")?.textContent?.trim()).toBe("常驻用量")
    expect(取(host, "memory-nav-usage-chars")?.textContent?.trim()).toBe("1200 / 1500 字")
    expect(取(host, "memory-nav-usage-count")?.textContent?.trim()).toBe("12 / 30 条")
    expect(取(host, "memory-nav-merge-hint")?.textContent?.trim()).toBe("建议合并 2 条")
    const 进度 = 取(host, "memory-nav-usage-progress")!
    expect(进度.getAttribute("role")).toBe("progressbar")
    expect(进度.getAttribute("aria-valuenow")).toBe("1200")
    expect(进度.getAttribute("aria-valuemax")).toBe("1500")
    dispose()
  })

  test("超出预算时进度条 aria-valuenow 封顶到 aria-valuemax（不出现 now > max）", () => {
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      usage: { ...用量, rulesChars: 1800, rulesCount: 31 },
    })
    const 进度 = 取(host, "memory-nav-usage-progress")!
    expect(进度.getAttribute("aria-valuemin")).toBe("0")
    expect(进度.getAttribute("aria-valuenow")).toBe("1500")
    expect(进度.getAttribute("aria-valuemax")).toBe("1500")
    dispose()
  })

  test("合并建议为 0 时不显示建议行", () => {
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      usage: 用量,
      mergeSuggestionCount: 0,
    })
    expect(取(host, "memory-nav-merge-hint") === null).toBe(true)
    dispose()
  })

  test("底部四个入口文案逐字且各自回调", () => {
    const 调用: string[] = []
    const { host, dispose } = 挂({
      userName: "王五",
      segment: "rules",
      onExport: () => 调用.push("export"),
      onImport: () => 调用.push("import"),
      onCheckup: () => 调用.push("checkup"),
      onTidy: () => 调用.push("tidy"),
    })
    for (const [slot, 文案] of [
      ["memory-nav-export", "导出"],
      ["memory-nav-import", "导入"],
      ["memory-nav-checkup", "体检（检查记忆）"],
      ["memory-nav-tidy", "整理一下"],
    ] as const) {
      const 按钮 = 取(host, slot) as HTMLButtonElement
      expect(按钮 === null).toBe(false)
      expect(按钮.textContent?.trim()).toBe(文案)
      按钮.click()
    }
    expect(调用).toEqual(["export", "import", "checkup", "tidy"])
    dispose()
  })
})
