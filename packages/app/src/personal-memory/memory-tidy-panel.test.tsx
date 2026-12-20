/**
 * 027 · 整理建议面板（T017 / C-UI-8 / C-UI-9 / FR-048）。
 *
 * - 最多 5 条建议，覆盖四类（合并近似 / 降级作用域 / 停用归档 / 修正矛盾），每条带理由与涉及条目；
 * - 只建议不自动改：挂载只调用 `tidySuggest`，确认前不调任何写接口；
 * - 确认后才调用既有条目接口（PATCH / disable / correct）并刷新；「不要」「一键拒绝」仅本地；
 * - 读取失败只显示「读取失败」，不冒充空结果。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type {
  MemoryApi,
  MemoryEntryCard,
  MemoryEntryDetail,
  MemoryOutcome,
  TidySuggestion,
  TidySuggestionList,
} from "./memory-api"
import { MemoryTidyPanel, type MemoryTidyPanelProps } from "./memory-tidy-panel"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryTidyPanelProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryTidyPanel {...props} />, host)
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

const 卡片 = (id: string, title: string, overrides: Partial<MemoryEntryCard> = {}): MemoryEntryCard => ({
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
  usageCount: 2,
  loaded: true,
  supersedes: null,
  supersededBy: null,
  ...overrides,
})

const 详情 = (id: string, title: string, overrides: Partial<MemoryEntryDetail> = {}): MemoryEntryDetail => ({
  id,
  kind: "preference",
  kindLabel: "我的偏好",
  scope: "global",
  status: "active",
  title,
  body: `${title}的正文`,
  source: { type: "manual", label: "本人手动新增" },
  confirmedAt: "2026-11-01T00:00:00.000Z",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  reviewAt: null,
  supersedes: null,
  supersededBy: null,
  confidence: "CONFIRMED",
  usageCount: 2,
  archiveMeta: null,
  ...overrides,
})

const 建议 = (overrides: Partial<TidySuggestion> = {}): TidySuggestion => ({
  id: "tg_001",
  type: "merge_similar",
  entryIds: ["pm_a", "pm_b"],
  reason: "这两条说法相近，可以合并为一条",
  proposedChanges: {
    action: "edit",
    targetEntryId: "pm_a",
    title: "合并后的标题",
    body: "合并后的正文",
    scope: "global",
  },
  ...overrides,
})

const 建议列表 = (suggestions: readonly TidySuggestion[]): MemoryOutcome<TidySuggestionList> => ({
  kind: "ok",
  value: { suggestions },
})

interface 替身选项 {
  readonly suggest?: () => Promise<MemoryOutcome<TidySuggestionList>>
  readonly getEntry?: (id: string) => Promise<MemoryOutcome<MemoryEntryDetail>>
  readonly updateEntry?: (id: string, input: unknown) => Promise<MemoryOutcome<MemoryEntryDetail>>
  readonly correctEntry?: (
    id: string,
    input: unknown,
  ) => Promise<MemoryOutcome<{ readonly entry: MemoryEntryDetail; readonly supersededEntryId: string | null }>>
  readonly disableEntry?: (id: string) => Promise<MemoryOutcome<MemoryEntryDetail>>
}

function 造替身(选项: 替身选项 = {}) {
  const 调用: string[] = []
  const api: Pick<
    MemoryApi,
    "tidySuggest" | "getEntry" | "updateEntry" | "correctEntry" | "disableEntry"
  > = {
    tidySuggest: async () => {
      调用.push("tidySuggest")
      return 选项.suggest ? 选项.suggest() : 建议列表([建议()])
    },
    getEntry: async (id) => {
      调用.push(`getEntry:${id}`)
      if (选项.getEntry) return 选项.getEntry(id)
      const found = id === "pm_b" ? 详情("pm_b", "另一条偏好") : 详情("pm_a", "原始偏好")
      return { kind: "ok", value: found }
    },
    updateEntry: async (id, input) => {
      调用.push(`updateEntry:${id}`)
      if (选项.updateEntry) return 选项.updateEntry(id, input)
      return { kind: "ok", value: 详情(id, "更新后的偏好") }
    },
    correctEntry: async (id, input) => {
      调用.push(`correctEntry:${id}`)
      if (选项.correctEntry) return 选项.correctEntry(id, input)
      return {
        kind: "ok",
        value: { entry: 详情(id, "更正后的偏好"), supersededEntryId: "pm_old" },
      }
    },
    disableEntry: async (id) => {
      调用.push(`disableEntry:${id}`)
      if (选项.disableEntry) return 选项.disableEntry(id)
      return { kind: "ok", value: 详情(id, "已停用的偏好", { status: "disabled" }) }
    },
  }
  return { api, 调用 }
}

describe("MemoryTidyPanel 列表（≤5 条、四类、理由、只建议不自动改）", () => {
  test("最多展示 5 条建议，四类标签与理由齐全，挂载只读不写", async () => {
    const 全部建议: TidySuggestion[] = [
      建议({ id: "tg_1", type: "merge_similar", entryIds: ["pm_a", "pm_b"], reason: "这两条说法相近，可以合并为一条" }),
      建议({
        id: "tg_2",
        type: "downgrade_scope",
        entryIds: ["pm_b"],
        reason: "这条可能只在部分项目中需要，可以缩小生效范围",
        proposedChanges: { action: "edit", targetEntryId: "pm_b", scope: "project:p1" },
      }),
      建议({
        id: "tg_3",
        type: "archive_disable",
        entryIds: ["pm_a"],
        reason: "这条较长时间没有更新，可以考虑停用",
        proposedChanges: { action: "disable", targetEntryId: "pm_a" },
      }),
      建议({
        id: "tg_4",
        type: "fix_contradiction",
        entryIds: ["pm_a", "pm_b"],
        reason: "这两条说法互相冲突，请确认保留哪一条",
        proposedChanges: {
          action: "correct",
          targetEntryId: "pm_a",
          title: "保留的标题",
          body: "保留的正文",
          scope: "global",
        },
      }),
      建议({ id: "tg_5", type: "merge_similar", entryIds: ["pm_a", "pm_b"] }),
      建议({ id: "tg_6", type: "merge_similar", entryIds: ["pm_a", "pm_b"] }),
      建议({ id: "tg_7", type: "merge_similar", entryIds: ["pm_a", "pm_b"] }),
    ]
    const { api, 调用 } = 造替身({ suggest: async () => 建议列表(全部建议) })
    const host = 挂({
      api,
      entries: [卡片("pm_a", "汇报先给结论"), 卡片("pm_b", "结论写在最前面")],
    })

    await 等(() => 取全部(host, "memory-tidy-suggestion").length === 5)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(调用).toEqual(["tidySuggest"])
    const 条目 = 取全部(host, "memory-tidy-suggestion")
    expect(条目.length).toBe(5)
    expect(文(取(条目[0]!, "memory-tidy-type"))).toBe("合并近似")
    expect(文(取(条目[1]!, "memory-tidy-type"))).toBe("降级作用域")
    expect(文(取(条目[2]!, "memory-tidy-type"))).toBe("停用归档")
    expect(文(取(条目[3]!, "memory-tidy-type"))).toBe("修正矛盾")
    expect(文(取(条目[0]!, "memory-tidy-reason"))).toBe("这两条说法相近，可以合并为一条")
    expect(文(取(条目[1]!, "memory-tidy-reason"))).toBe("这条可能只在部分项目中需要，可以缩小生效范围")
    // 涉及条目以标题展示，不泄露内部 id
    const 涉及 = 文(取(条目[0]!, "memory-tidy-entries"))
    expect(涉及.includes("汇报先给结论")).toBe(true)
    expect(涉及.includes("结论写在最前面")).toBe(true)
    const 单条涉及 = 文(取(条目[1]!, "memory-tidy-entries"))
    expect(单条涉及.includes("结论写在最前面")).toBe(true)
    expect(单条涉及.includes("汇报先给结论")).toBe(false)

    for (const 项 of 条目) {
      expect(文(取<HTMLButtonElement>(项, "memory-tidy-confirm"))).toBe("确认")
      expect(文(取<HTMLButtonElement>(项, "memory-tidy-reject"))).toBe("不要")
    }
    expect(文(取<HTMLButtonElement>(host, "memory-tidy-reject-all"))).toBe("一键拒绝")

    const 全文 = host.textContent ?? ""
    for (const 内部值 of [
      "tg_1",
      "pm_a",
      "pm_b",
      "merge_similar",
      "downgrade_scope",
      "archive_disable",
      "fix_contradiction",
      "proposed_changes",
      "entry_ids",
    ]) {
      expect(全文.includes(内部值)).toBe(false)
    }
  })

  test("涉及条目无法解析时只显示条数，不显示内部 id", async () => {
    const { api } = 造替身({ suggest: async () => 建议列表([建议({ entryIds: ["pm_unknown1", "pm_unknown2"] })]) })
    const host = 挂({ api, entries: [] })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    const 涉及 = 文(取(host, "memory-tidy-entries"))
    expect(涉及).toBe("涉及 2 条记忆")
    expect((host.textContent ?? "").includes("pm_unknown1")).toBe(false)
  })

  test("空建议：给出明确结果，不显示 0 条列表或自动改", async () => {
    const { api, 调用 } = 造替身({ suggest: async () => 建议列表([]) })
    const host = 挂({ api })
    await 等(() => 取(host, "memory-tidy-empty") !== null)

    expect(文(取(host, "memory-tidy-empty"))).toBe("没有需要整理的建议")
    expect(取全部(host, "memory-tidy-suggestion").length).toBe(0)
    expect(调用).toEqual(["tidySuggest"])
  })

  test("读取失败：只显示「读取失败」，不显示空结果或列表", async () => {
    const { api } = 造替身({
      suggest: async () => ({ kind: "failed", message: "读取失败", code: "read_failed" }),
    })
    const host = 挂({ api })
    await 等(() => 取(host, "memory-tidy-read-failed") !== null)

    expect(文(取(host, "memory-tidy-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-tidy-empty") === null).toBe(true)
    expect(取(host, "memory-tidy-list") === null).toBe(true)
    expect(取全部(host, "memory-tidy-suggestion").length).toBe(0)
    const 全文 = host.textContent ?? ""
    expect(全文.includes("没有需要整理")).toBe(false)
    expect(全文.includes("0 条")).toBe(false)
  })
})

describe("MemoryTidyPanel 确认走既有条目接口（不自动改、失败可重试）", () => {
  test("合并近似（edit）：先取详情再 PATCH，带 expected_updated_at，成功后显示 ≤20 字状态并刷新", async () => {
    const 更新记录: Array<{ id: string; input: unknown }> = []
    const { api, 调用 } = 造替身({
      updateEntry: async (id, input) => {
        更新记录.push({ id, input })
        return { kind: "ok", value: 详情(id, "合并后的标题") }
      },
    })
    let 刷新次数 = 0
    const host = 挂({ api, entries: [卡片("pm_a", "汇报先给结论")], onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 取(host, "memory-tidy-status") !== null)

    expect(调用).toEqual(["tidySuggest", "getEntry:pm_a", "updateEntry:pm_a"])
    expect(更新记录).toEqual([
      {
        id: "pm_a",
        input: {
          title: "合并后的标题",
          body: "合并后的正文",
          scope: "global",
          expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    ])
    const 状态 = 文(取(host, "memory-tidy-status"))
    expect(状态).toBe("已按建议处理")
    expect(状态.length <= 20).toBe(true)
    expect(刷新次数).toBe(1)
  })

  test("降级作用域（edit 仅 scope）：只提交 scope 与 expected_updated_at，不带未提供的 title/body", async () => {
    const 更新记录: Array<{ id: string; input: unknown }> = []
    const { api } = 造替身({
      suggest: async () =>
        建议列表([
          建议({
            type: "downgrade_scope",
            entryIds: ["pm_b"],
            reason: "这条可能只在部分项目中需要，可以缩小生效范围",
            proposedChanges: { action: "edit", targetEntryId: "pm_b", scope: "project:p9" },
          }),
        ]),
      updateEntry: async (id, input) => {
        更新记录.push({ id, input })
        return { kind: "ok", value: 详情(id, "缩小后的偏好") }
      },
    })
    const host = 挂({ api, entries: [卡片("pm_b", "只在某项目用的偏好", { scope: "global" })] })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 取(host, "memory-tidy-status") !== null)

    expect(更新记录).toEqual([
      { id: "pm_b", input: { scope: "project:p9", expectedUpdatedAt: "2026-12-01T00:00:00.000Z" } },
    ])
  })

  test("停用归档（disable）：只调 disableEntry，不先取详情", async () => {
    const { api, 调用 } = 造替身({
      suggest: async () =>
        建议列表([
          建议({
            type: "archive_disable",
            entryIds: ["pm_a"],
            reason: "这条较长时间没有更新，可以考虑停用",
            proposedChanges: { action: "disable", targetEntryId: "pm_a" },
          }),
        ]),
    })
    const host = 挂({ api, entries: [卡片("pm_a", "很久没用的偏好")] })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 取(host, "memory-tidy-status") !== null)

    expect(调用).toEqual(["tidySuggest", "disableEntry:pm_a"])
  })

  test("修正矛盾（correct）：先取详情再 correctEntry，带 title/body/scope/expected_updated_at", async () => {
    const 更正记录: Array<{ id: string; input: unknown }> = []
    const { api, 调用 } = 造替身({
      suggest: async () =>
        建议列表([
          建议({
            type: "fix_contradiction",
            entryIds: ["pm_a", "pm_b"],
            reason: "这两条说法互相冲突，请确认保留哪一条",
            proposedChanges: {
              action: "correct",
              targetEntryId: "pm_a",
              title: "保留的标题",
              body: "保留的正文",
              scope: "global",
            },
          }),
        ]),
      correctEntry: async (id, input) => {
        更正记录.push({ id, input })
        return { kind: "ok", value: { entry: 详情(id, "保留的标题"), supersededEntryId: "pm_b" } }
      },
    })
    const host = 挂({ api, entries: [卡片("pm_a", "旧标题"), 卡片("pm_b", "冲突标题")] })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 取(host, "memory-tidy-status") !== null)

    expect(调用).toEqual(["tidySuggest", "getEntry:pm_a", "correctEntry:pm_a"])
    expect(更正记录).toEqual([
      {
        id: "pm_a",
        input: {
          title: "保留的标题",
          body: "保留的正文",
          scope: "global",
          expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    ])
  })

  test("确认失败：显示服务端中文错误、不显示成功状态、不刷新、仍可重试", async () => {
    let 次数 = 0
    const { api, 调用 } = 造替身({
      updateEntry: async () => {
        次数 += 1
        return { kind: "rejected", code: "conflict", error: "这条记忆刚被修改过，请刷新后再试" }
      },
    })
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 取(host, "memory-tidy-error") !== null)

    expect(次数).toBe(1)
    expect(文(取(host, "memory-tidy-error"))).toBe("这条记忆刚被修改过，请刷新后再试")
    expect(取(host, "memory-tidy-error")!.getAttribute("role")).toBe("alert")
    expect(取(host, "memory-tidy-status") === null).toBe(true)
    expect(刷新次数).toBe(0)
    expect((取<HTMLButtonElement>(host, "memory-tidy-confirm"))!.disabled).toBe(false)

    // 重试仍走同一路径（失败后可再次确认，结果由替身仍拒绝）
    取<HTMLButtonElement>(host, "memory-tidy-confirm")!.click()
    await 等(() => 次数 === 2)
    expect(调用.filter((x) => x === "tidySuggest").length).toBe(1)
  })

  test("不要：仅本地移除该建议，不调任何写接口、不触发刷新", async () => {
    const { api, 调用 } = 造替身()
    let 刷新次数 = 0
    const host = 挂({
      api,
      entries: [卡片("pm_a", "汇报先给结论"), 卡片("pm_b", "结论写在最前面")],
      onChanged: () => { 刷新次数 += 1 },
    })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-reject")!.click()
    await 等(() => 取全部(host, "memory-tidy-suggestion").length === 0)

    expect(调用).toEqual(["tidySuggest"])
    expect(刷新次数).toBe(0)
    await 等(() => 取(host, "memory-tidy-empty") !== null)
  })

  test("一键拒绝：仅本地关闭（回调 onClose），不调写接口", async () => {
    const { api, 调用 } = 造替身()
    let 关闭次数 = 0
    const host = 挂({ api, entries: [卡片("pm_a", "汇报先给结论"), 卡片("pm_b", "结论写在最前面")], onClose: () => { 关闭次数 += 1 } })
    await 等(() => 取(host, "memory-tidy-suggestion") !== null)

    取<HTMLButtonElement>(host, "memory-tidy-reject-all")!.click()
    await 等(() => 关闭次数 === 1)

    expect(关闭次数).toBe(1)
    expect(调用).toEqual(["tidySuggest"])
  })
})
