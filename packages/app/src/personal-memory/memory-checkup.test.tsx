/**
 * 027 · 检查记忆报告（T017 / C-UI-8 / C-UI-9 / FR-049）。
 *
 * - 挂载只读调用 `checkup`，只报告不修复（无任何修复按钮 / 写接口）；
 * - 六类问题按固定顺序分组，组内带涉及条目标题与服务端 message；
 * - 无问题显示「没有发现问题」；读取失败只显示「读取失败」，不冒充无问题。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type {
  CheckupIssue,
  CheckupReport,
  MemoryApi,
  MemoryEntryCard,
  MemoryOutcome,
} from "./memory-api"
import { MemoryCheckup, type MemoryCheckupProps } from "./memory-checkup"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryCheckupProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryCheckup {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = <T extends HTMLElement = HTMLElement>(host: ParentNode, slot: string) =>
  host.querySelector<T>(`[data-slot="${slot}"]`)
const 取全部 = <T extends HTMLElement = HTMLElement>(host: ParentNode, slot: string) =>
  [...host.querySelectorAll<T>(`[data-slot="${slot}"]`)]
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等(条件: () => boolean, 上限 = 80) {
  for (let i = 0; i < 上限; i += 1) {
    if (条件()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error("等待界面更新超时")
}

const 卡片 = (id: string, title: string): MemoryEntryCard => ({
  id,
  kind: "preference",
  kindLabel: "我的偏好",
  scope: "global",
  status: "active",
  title,
  excerpt: `${title}的摘要`,
  updatedAt: "2026-12-01T00:00:00.000Z",
  reviewAt: null,
  overdue: false,
  sourceType: "manual",
  sourceLabel: "本人手动新增",
  usageCount: 1,
  loaded: true,
  supersedes: null,
  supersededBy: null,
})

const 报告 = (issues: readonly CheckupIssue[], checkedCount = 42): MemoryOutcome<CheckupReport> => ({
  kind: "ok",
  value: { checkedCount, issues },
})

const 读失败 = (): MemoryOutcome<CheckupReport> => ({
  kind: "failed",
  message: "读取失败",
  code: "read_failed",
})

function 造替身(outcome?: () => Promise<MemoryOutcome<CheckupReport>>) {
  const 调用: string[] = []
  const api: Pick<MemoryApi, "checkup"> = {
    checkup: async () => {
      调用.push("checkup")
      return outcome ? outcome() : 报告([])
    },
  }
  return { api, 调用 }
}

const 条目们 = [
  卡片("pm_1", "汇报先给结论"),
  卡片("pm_2", "结论写在最前面"),
  卡片("pm_3", "金额统一折万元"),
  卡片("pm_4", "引用要标页码"),
  卡片("pm_5", "项目专用口径"),
  卡片("pm_6", "旧版条目"),
]

describe("MemoryCheckup 六类报告（C-UI-8 / FR-049）", () => {
  test("六类问题按固定顺序分组，显示条目标题与说明，只报告不提供修复操作", async () => {
    const issues: CheckupIssue[] = [
      { type: "duplicate_title", entryIds: ["pm_1", "pm_2"], message: "有 2 条标题相同的记忆，建议合并" },
      { type: "missing_source", entryIds: ["pm_3"], message: "这条记忆缺少来源" },
      { type: "over_budget_rules", entryIds: ["pm_4", "pm_5"], message: "常驻规则超出字数预算 120 字" },
      { type: "archived_project_ref", entryIds: ["pm_6"], message: "这条记忆指向已归档的项目" },
      { type: "invalid_scenario_tag", entryIds: ["pm_3"], message: "场景标签不在可选范围内" },
      { type: "broken_supersedes", entryIds: ["pm_6"], message: "新旧版本链接指向的条目不存在" },
    ]
    const { api, 调用 } = 造替身(async () => 报告(issues, 42))
    const host = 挂({ api, entries: 条目们 })
    await 等(() => 取(host, "memory-checkup-list") !== null)

    expect(调用).toEqual(["checkup"])
    expect(文(取(host, "memory-checkup-checked"))).toBe("已检查 42 条记忆")

    const 分组 = 取全部(host, "memory-checkup-group")
    expect(分组.length).toBe(6)
    expect(分组.map((group) => 文(取(group, "memory-checkup-type")))).toEqual([
      "新旧版本链接断了",
      "场景标签无效",
      "指向已归档项目",
      "缺少来源",
      "常驻规则超出预算",
      "标题重复",
    ])
    const 首组说明 = 文(取(分组[0]!, "memory-checkup-message"))
    expect(首组说明).toBe("新旧版本链接指向的条目不存在")
    expect(文(取(分组[0]!, "memory-checkup-entries")).includes("旧版条目")).toBe(true)
    const 末组说明 = 文(取(分组[5]!, "memory-checkup-message"))
    expect(末组说明).toBe("有 2 条标题相同的记忆，建议合并")
    const 末组条目 = 文(取(分组[5]!, "memory-checkup-entries"))
    expect(末组条目.includes("汇报先给结论")).toBe(true)
    expect(末组条目.includes("结论写在最前面")).toBe(true)

    // 只报告：没有任何操作按钮，也不出现内部类型名 / 条目 id
    expect(host.querySelectorAll("button").length).toBe(0)
    const 全文 = host.textContent ?? ""
    for (const 内部值 of [
      "broken_supersedes",
      "invalid_scenario_tag",
      "archived_project_ref",
      "missing_source",
      "over_budget_rules",
      "duplicate_title",
      "pm_1",
      "pm_6",
    ]) {
      expect(全文.includes(内部值)).toBe(false)
    }
    for (const 修复词 of ["修复", "一键处理"]) {
      expect(全文.includes(修复词)).toBe(false)
    }
  })

  test("同类多条问题合并到同一组并显示条数；无法解析条目只显示条数不显示 id", async () => {
    const issues: CheckupIssue[] = [
      { type: "duplicate_title", entryIds: ["pm_1", "pm_2"], message: "标题重复一" },
      { type: "duplicate_title", entryIds: ["pm_unknown1"], message: "标题重复二" },
      { type: "missing_source", entryIds: ["pm_unknown2"], message: "缺少来源" },
    ]
    const { api } = 造替身(async () => 报告(issues, 17))
    const host = 挂({ api, entries: [卡片("pm_1", "汇报先给结论"), 卡片("pm_2", "结论写在最前面")] })
    await 等(() => 取(host, "memory-checkup-list") !== null)

    const 分组 = 取全部(host, "memory-checkup-group")
    expect(分组.length).toBe(2)
    expect(文(取(分组[1]!, "memory-checkup-type"))).toBe("标题重复")
    const 组内问题 = 取全部(分组[1]!, "memory-checkup-issue")
    expect(组内问题.length).toBe(2)
    expect(文(取(组内问题[1]!, "memory-checkup-entries"))).toBe("涉及 1 条记忆")
    expect((host.textContent ?? "").includes("pm_unknown1")).toBe(false)
  })

  test("没有发现问题：显示固定文案「没有发现问题」，不显示问题分组", async () => {
    const { api } = 造替身(async () => 报告([], 42))
    const host = 挂({ api, entries: 条目们 })
    await 等(() => 取(host, "memory-checkup-clear") !== null)

    expect(文(取(host, "memory-checkup-clear"))).toBe("没有发现问题")
    expect(取(host, "memory-checkup-list") === null).toBe(true)
    const 分组数 = 取全部(host, "memory-checkup-group").length
    expect(分组数).toBe(0)
    expect(文(取(host, "memory-checkup-checked"))).toBe("已检查 42 条记忆")
  })

  test("读取失败：只显示「读取失败」，不显示「没有发现问题」或 0 条", async () => {
    const { api } = 造替身(async () => 读失败())
    const host = 挂({ api })
    await 等(() => 取(host, "memory-checkup-read-failed") !== null)

    expect(文(取(host, "memory-checkup-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-checkup-clear") === null).toBe(true)
    expect(取(host, "memory-checkup-list") === null).toBe(true)
    expect(取(host, "memory-checkup-checked") === null).toBe(true)
    const 全文 = host.textContent ?? ""
    expect(全文.includes("没有发现问题")).toBe(false)
    expect(全文.includes("0 条")).toBe(false)
  })

  test("拒绝类读取失败同样只显示「读取失败」", async () => {
    const { api } = 造替身(async () => ({ kind: "rejected", code: "read_failed", error: "读取失败" }))
    const host = 挂({ api })
    await 等(() => 取(host, "memory-checkup-read-failed") !== null)
    expect(文(取(host, "memory-checkup-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-checkup-clear") === null).toBe(true)
  })
})
