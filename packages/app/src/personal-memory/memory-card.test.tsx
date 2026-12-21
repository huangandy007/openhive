/**
 * 条目卡片（T008 / C-UI-2）：来源、引用次数、超期/未加载/停用标记、操作菜单。
 *
 * 断言纪律：存在性布尔比较（`#013-12`）；文案逐字（`#006-22`）；夹具值避开默认值（`#005-47`）。
 */

import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { MemoryEntryCard, MemoryKind } from "./memory-api"
import { MemoryCard, type MemoryCardProps } from "./memory-card"

function 挂(props: MemoryCardProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryCard {...props} />, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const 取 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)

const 条目 = (overrides: Partial<MemoryEntryCard> = {}): MemoryEntryCard => ({
  id: "pm_card12345678",
  kind: "iron_rule",
  kindLabel: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  excerpt: "引用金额时写明来源文件与页码。",
  updatedAt: "2026-12-20T10:00:00.000Z",
  reviewAt: "2026-12-01T00:00:00.000Z",
  overdue: true,
  sourceType: "conversation",
  sourceLabel: "来自会话『周例会记录』· 2026-12-20",
  usageCount: 3,
  loaded: false,
  supersedes: null,
  supersededBy: null,
  ...overrides,
})

describe("MemoryCard 展示", () => {
  test("标题、摘要、类别/作用域/更新时间、来源与引用次数逐字", () => {
    const { host, dispose } = 挂({ entry: 条目() })
    expect(取(host, "memory-card-title")?.textContent?.trim()).toBe("数字必须标注来源")
    expect(取(host, "memory-card-excerpt")?.textContent?.trim()).toBe("引用金额时写明来源文件与页码。")
    expect(取(host, "memory-card-kind")?.textContent?.trim()).toBe("铁律")
    expect(取(host, "memory-card-scope")?.textContent?.trim()).toBe("全局")
    expect(取(host, "memory-card-updated")?.textContent?.trim()).toBe("更新 2026-12-20")
    expect(取(host, "memory-card-source")?.textContent?.trim()).toBe("来自会话『周例会记录』· 2026-12-20")
    expect(取(host, "memory-card-usage")?.textContent?.trim()).toBe("引用 3 次")
    dispose()
  })

  test("类别标签优先本地九类文案（偏好显示我的偏好），本地取不到才回退 payload", () => {
    const 偏好 = 挂({ entry: 条目({ kind: "preference", kindLabel: "偏好" }) })
    expect(取(偏好.host, "memory-card-kind")?.textContent?.trim()).toBe("我的偏好")
    偏好.dispose()

    const 未知 = 挂({
      entry: 条目({ kind: "mystery" as MemoryKind, kindLabel: "服务端自报类别" }),
    })
    expect(取(未知.host, "memory-card-kind")?.textContent?.trim()).toBe("服务端自报类别")
    未知.dispose()
  })

  test("作用域标签随 payload：场景 / 具体项目", () => {
    const 场景 = 挂({ entry: 条目({ scope: "scenario:private" }) })
    expect(取(场景.host, "memory-card-scope")?.textContent?.trim()).toBe("场景")
    场景.dispose()
    const 项目 = 挂({ entry: 条目({ scope: "project:p-9" }) })
    expect(取(项目.host, "memory-card-scope")?.textContent?.trim()).toBe("具体项目")
    项目.dispose()
  })

  test("超期显示已超期；不超期不显示", () => {
    const 超期 = 挂({ entry: 条目({ overdue: true }) })
    expect(取(超期.host, "memory-card-overdue")?.textContent?.trim()).toBe("已超期")
    超期.dispose()
    const 正常 = 挂({ entry: 条目({ overdue: false }) })
    expect(取(正常.host, "memory-card-overdue") === null).toBe(true)
    正常.dispose()
  })

  test("未加载显示未加载；已加载不显示", () => {
    const 未加载 = 挂({ entry: 条目({ loaded: false }) })
    expect(取(未加载.host, "memory-card-unloaded")?.textContent?.trim()).toBe("未加载")
    未加载.dispose()
    const 已加载 = 挂({ entry: 条目({ loaded: true }) })
    expect(取(已加载.host, "memory-card-unloaded") === null).toBe(true)
    已加载.dispose()
  })

  test("停用条目显示已停用；生效条目不显示", () => {
    const 停用 = 挂({ entry: 条目({ status: "disabled" }) })
    expect(取(停用.host, "memory-card-disabled")?.textContent?.trim()).toBe("已停用")
    停用.dispose()
    const 生效 = 挂({ entry: 条目({ status: "active" }) })
    expect(取(生效.host, "memory-card-disabled") === null).toBe(true)
    生效.dispose()
  })
})

describe("MemoryCard 操作菜单", () => {
  test("默认收起；点「操作」展开 role=menu，含全部生效条目操作并逐项回调", () => {
    const 调用: string[] = []
    const 打开过: MemoryEntryCard[] = []
    const 一条 = 条目()
    const 记 = (name: string) => (e: MemoryEntryCard) => {
      调用.push(name)
      打开过.push(e)
    }
    const { host, dispose } = 挂({
      entry: 一条,
      onEdit: 记("edit"),
      onDisable: 记("disable"),
      onCorrect: 记("correct"),
      onDelete: 记("delete"),
      onRescope: 记("rescope"),
    })
    const 开关 = 取(host, "memory-card-menu-toggle") as HTMLButtonElement
    expect(开关 === null).toBe(false)
    expect(开关.textContent?.trim()).toBe("操作")
    expect(开关.getAttribute("aria-expanded")).toBe("false")
    expect(取(host, "memory-card-menu") === null).toBe(true)

    开关.click()
    expect(开关.getAttribute("aria-expanded")).toBe("true")
    const 菜单 = 取(host, "memory-card-menu")!
    expect(菜单 === null).toBe(false)
    expect(菜单.getAttribute("role")).toBe("menu")
    const 项 = [...菜单.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    expect(项.map((b) => b.textContent?.trim())).toEqual(["编辑", "调整作用域", "更正", "停用", "删除"])

    const 点 = (文案: string) => 项.find((b) => b.textContent?.trim() === 文案)!.click()
    点("编辑")
    expect(调用).toEqual(["edit"])
    expect(打开过[0]).toBe(一条)

    // 点一次后菜单收起；再次展开点其余项
    开关.click()
    const 项2 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    const 点2 = (文案: string) => 项2.find((b) => b.textContent?.trim() === 文案)!.click()
    点2("停用")
    开关.click()
    const 项3 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    const 点3 = (文案: string) => 项3.find((b) => b.textContent?.trim() === 文案)!.click()
    点3("更正")
    开关.click()
    const 项4 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    项4.find((b) => b.textContent?.trim() === "删除")!.click()
    开关.click()
    const 项5 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    项5.find((b) => b.textContent?.trim() === "调整作用域")!.click()

    expect(调用).toEqual(["edit", "disable", "correct", "delete", "rescope"])
    expect(打开过.every((e) => e === 一条)).toBe(true)
    dispose()
  })

  test("已停用条目菜单给「启用」而不是「停用」", () => {
    const 调用: string[] = []
    const { host, dispose } = 挂({
      entry: 条目({ status: "disabled" }),
      onEnable: () => 调用.push("enable"),
      onDisable: () => 调用.push("disable"),
    })
    const 开关 = 取(host, "memory-card-menu-toggle") as HTMLButtonElement
    开关.click()
    const 菜单 = 取(host, "memory-card-menu")!
    const 项 = [...菜单.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    expect(项.map((b) => b.textContent?.trim())).toEqual(["启用"])
    项[0]!.click()
    expect(调用).toEqual(["enable"])
    dispose()
  })

  test("只给部分回调时只渲染对应操作", () => {
    const { host, dispose } = 挂({ entry: 条目(), onEdit: () => {} })
    取(host, "memory-card-menu-toggle")!.click()
    const 项 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]')]
    expect(项.map((b) => b.textContent?.trim())).toEqual(["编辑"])
    dispose()
  })

  test("一个操作回调都不给 ⇒ 不显示操作菜单开关", () => {
    const { host, dispose } = 挂({ entry: 条目() })
    expect(取(host, "memory-card-menu-toggle") === null).toBe(true)
    dispose()
  })
})
