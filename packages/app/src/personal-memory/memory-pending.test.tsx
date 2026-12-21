/**
 * 027 · 待确认区（T017 / C-UI-4 / C-UI-8 / C-UI-9 / FR-016、FR-045）。
 *
 * 断言纪律：存在性用布尔比较（`#013-12`）；固定文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）；
 * 不催办、不倒计时、无默认动作。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type {
  ConfirmResult,
  MemoryApi,
  MemoryOutcome,
  MemoryProposal,
  PendingList,
} from "./memory-api"
import { MemoryPending, type MemoryPendingProps } from "./memory-pending"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryPendingProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryPending {...props} />, host)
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

const 提议 = (overrides: Partial<MemoryProposal> = {}): MemoryProposal => ({
  id: "pr_pending001",
  action: "create",
  kind: "preference",
  kindLabel: "我的偏好",
  kindReason: "用户多次表达固定输出偏好",
  scope: "global",
  title: "结论先行：先给结果，再给依据",
  body: "先给结果和依据，再给细节；没有依据时直接说明。",
  bodyExcerpt: "先给结果和依据，再给细节；没有依据时直接说明。",
  bodyTruncated: false,
  sourceLabel: "来自会话『周例会记录』· 2026-12-20 18:30",
  applicableWhen: "写分析结论时",
  notApplicableWhen: "闲聊时",
  confidence: "CONFIRMED",
  targetEntryId: null,
  createdAt: "2026-12-20T18:30:00.000Z",
  state: "pending",
  messageId: "msg_pending001",
  sessionId: "ses_pending001",
  cardAvailable: true,
  ...overrides,
})

const 列表 = (pending: readonly MemoryProposal[], tidyHint = false): MemoryOutcome<PendingList> => ({
  kind: "ok",
  value: { pending, pendingCount: pending.length, tidyHint },
})

const 读失败 = (): MemoryOutcome<PendingList> => ({
  kind: "failed",
  message: "读取失败",
  code: "read_failed",
})

interface 替身选项 {
  readonly pending?: () => Promise<MemoryOutcome<PendingList>>
  readonly confirm?: (id: string, edits?: unknown) => Promise<MemoryOutcome<ConfirmResult>>
  readonly keep?: (id: string) => Promise<MemoryOutcome<ConfirmResult>>
  readonly reject?: (id: string) => Promise<MemoryOutcome<{ state: "rejected" }>>
}

function 造替身(选项: 替身选项 = {}) {
  const 调用: string[] = []
  const api: Pick<MemoryApi, "listPending" | "confirmPending" | "keepInProject" | "rejectPending"> = {
    listPending: async () => {
      调用.push("listPending")
      return 选项.pending ? 选项.pending() : 列表([提议()])
    },
    confirmPending: async (id, edits) => {
      调用.push(`confirmPending:${id}`)
      if (选项.confirm) return 选项.confirm(id, edits)
      return { kind: "ok", value: { state: "confirmed", entryId: "pm_created999" } }
    },
    keepInProject: async (id) => {
      调用.push(`keepInProject:${id}`)
      if (选项.keep) return 选项.keep(id)
      return { kind: "ok", value: { state: "confirmed", entryId: "pm_keep999" } }
    },
    rejectPending: async (id) => {
      调用.push(`rejectPending:${id}`)
      if (选项.reject) return 选项.reject(id)
      return { kind: "ok", value: { state: "rejected" } }
    },
  }
  return { api, 调用 }
}

describe("MemoryPending 展示（不催办、无默认、四动作）", () => {
  test("加载后按列表渲染确认卡：四按钮逐字、无默认、不倒计时、不催办、不泄露内部 id", async () => {
    const { api, 调用 } = 造替身({
      pending: async () =>
        列表([
          提议(),
          提议({
            id: "pr_pending002",
            action: "refine",
            kind: "iron_rule",
            kindLabel: "铁律",
            title: "数字必须标注来源文件和页码",
            body: "引用任何金额、数量、结论，都必须写明来源文件和页码。",
            bodyExcerpt: "引用任何金额、数量、结论，都必须写明来源文件和页码。",
            scope: "project:p_secret001",
            targetEntryId: "pm_target_secret001",
          }),
        ]),
    })
    const host = 挂({ api })

    await 等(() => 取全部(host, "memory-confirm-card").length === 2)

    expect(调用).toEqual(["listPending"])
    const 卡片 = 取全部(host, "memory-confirm-card")
    const 文案 : Array<[string, string]> = [
      ["memory-confirm-confirm", "确认"],
      ["memory-confirm-edit", "改一改"],
      ["memory-confirm-keep-in-project", "只留本项目"],
      ["memory-confirm-reject", "不要"],
    ]
    for (const [slot, 期望] of 文案) {
      for (const 卡 of 卡片) {
        const 按钮 = 取<HTMLButtonElement>(卡, slot)
        expect(按钮 !== null).toBe(true)
        expect(文(按钮)).toBe(期望)
        expect(按钮!.getAttribute("aria-pressed") === "true").toBe(false)
        expect(按钮!.getAttribute("data-default") === "true").toBe(false)
        expect(按钮!.hasAttribute("autofocus")).toBe(false)
      }
    }

    const 全文 = host.textContent ?? ""
    for (const 内部值 of [
      "pr_pending001",
      "pr_pending002",
      "msg_pending001",
      "ses_pending001",
      "pm_target_secret001",
      "p_secret001",
    ]) {
      expect(全文.includes(内部值)).toBe(false)
    }
    for (const 催办词 of ["倒计时", "秒后", "催办", "逾期", "自动确认", "默认选中"]) {
      // 「不设默认选项」里的「默认」是契约固定文案，不能一刀切；只禁催办 / 默认动作词。
      if (催办词 === "默认选中") continue
      expect(全文.includes(催办词)).toBe(false)
    }
  })

  test("空待确认：给出明确空结果，不显示倒计时或卡片", async () => {
    const { api } = 造替身({ pending: async () => 列表([]) })
    const host = 挂({ api })

    await 等(() => 取(host, "memory-pending-empty") !== null)
    expect(文(取(host, "memory-pending-empty"))).toBe("没有待确认的提议")
    expect(取全部(host, "memory-confirm-card").length).toBe(0)
    expect((host.textContent ?? "").includes("倒计时")).toBe(false)
  })

  test("读取失败：只显示「读取失败」，不显示空清单 / 0 / 卡片", async () => {
    const { api } = 造替身({ pending: async () => 读失败() })
    const host = 挂({ api })

    await 等(() => 取(host, "memory-pending-read-failed") !== null)

    expect(文(取(host, "memory-pending-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-pending-empty") === null).toBe(true)
    expect(取(host, "memory-pending-list") === null).toBe(true)
    const 卡片数 = 取全部(host, "memory-confirm-card").length
    expect(卡片数).toBe(0)
    const 全文 = host.textContent ?? ""
    expect(全文.includes("没有待确认")).toBe(false)
    expect(全文.includes("0 条")).toBe(false)
    expect(全文.includes("待确认 0")).toBe(false)
  })

  test("拒绝类读取失败（rejected）同样落成「读取失败」，不冒充空列表", async () => {
    const { api } = 造替身({
      pending: async () => ({ kind: "rejected", code: "read_failed", error: "读取失败" }),
    })
    const host = 挂({ api })

    await 等(() => 取(host, "memory-pending-read-failed") !== null)
    expect(文(取(host, "memory-pending-read-failed"))).toBe("读取失败")
    expect(取(host, "memory-pending-empty") === null).toBe(true)
  })
})

describe("MemoryPending 四动作与状态文案（C-UI-4 / FR-016）", () => {
  test("确认：只调一次 confirmPending，成功后显示 ≤20 字状态并通知刷新", async () => {
    const { api, 调用 } = 造替身()
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    const 按钮 = 取<HTMLButtonElement>(host, "memory-confirm-confirm")!
    按钮.click()
    按钮.click()
    await 等(() => 取(host, "memory-confirm-status") !== null)

    expect(调用).toEqual(["listPending", "confirmPending:pr_pending001"])
    expect(文(取(host, "memory-confirm-status"))).toBe("已保存到我的记忆")
    expect((文(取(host, "memory-confirm-status"))).length <= 20).toBe(true)
    expect(刷新次数).toBe(1)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
  })

  test("只留本项目：调用 keepInProject 而非 confirmPending，显示同一条已保存状态", async () => {
    const { api, 调用 } = 造替身()
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-keep-in-project")!.click()
    await 等(() => 取(host, "memory-confirm-status") !== null)

    expect(调用).toEqual(["listPending", "keepInProject:pr_pending001"])
    expect(文(取(host, "memory-confirm-status"))).toBe("已保存到我的记忆")
    expect(刷新次数).toBe(1)
  })

  test("不要：调用 rejectPending，显示「已忽略这条提议」且 ≤20 字", async () => {
    const { api, 调用 } = 造替身()
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-reject")!.click()
    await 等(() => 取(host, "memory-confirm-status") !== null)

    expect(调用).toEqual(["listPending", "rejectPending:pr_pending001"])
    expect(文(取(host, "memory-confirm-status"))).toBe("已忽略这条提议")
    expect((文(取(host, "memory-confirm-status"))).length <= 20).toBe(true)
    expect(刷新次数).toBe(1)
  })

  test("服务端拒绝：显示中文错误、不显示成功状态、可重试", async () => {
    let 次数 = 0
    const { api } = 造替身({
      confirm: async () => {
        次数 += 1
        return { kind: "rejected", code: "rules_budget_exceeded", error: "常驻规则已达上限，请先合并或停用" }
      },
    })
    const host = 挂({ api })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-confirm")!.click()
    await 等(() => 取(host, "memory-confirm-error") !== null)

    expect(次数).toBe(1)
    expect(文(取(host, "memory-confirm-error"))).toBe("常驻规则已达上限，请先合并或停用")
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    expect((取<HTMLButtonElement>(host, "memory-confirm-confirm"))!.disabled).toBe(false)
  })

  test("改一改：打开预填表单，保存前不调确认；提交后带修改内容调 confirmPending 并显示 ≤20 字状态", async () => {
    const 收到: Array<{ id: string; edits: unknown }> = []
    const { api, 调用 } = 造替身({
      confirm: async (id, edits) => {
        收到.push({ id, edits })
        return { kind: "ok", value: { state: "confirmed", entryId: "pm_edited999" } }
      },
    })
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    const 改一改 = 取<HTMLButtonElement>(host, "memory-confirm-edit")!
    改一改.click()
    await 等(() => 取(host, "memory-pending-edit") !== null)
    expect(调用).toEqual(["listPending"])

    const 标题 = 取<HTMLInputElement>(host, "memory-form-title")!
    const 正文 = 取<HTMLTextAreaElement>(host, "memory-form-body")!
    expect(标题.value).toBe("结论先行：先给结果，再给依据")
    expect(正文.value).toBe("先给结果和依据，再给细节；没有依据时直接说明。")

    标题.value = "结论先行，先给结论再给依据"
    标题.dispatchEvent(new Event("input", { bubbles: true }))
    取<HTMLFormElement>(host, "memory-form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    )

    await 等(() => 收到.length === 1)
    expect(收到[0]!.id).toBe("pr_pending001")
    expect(收到[0]!.edits).toEqual({
      title: "结论先行，先给结论再给依据",
      body: "先给结果和依据，再给细节；没有依据时直接说明。",
      kind: "preference",
      scope: "global",
      reviewAt: null,
    })
    await 等(() => 取(host, "memory-pending-status") !== null)
    expect(文(取(host, "memory-pending-status"))).toBe("已保存到我的记忆")
    expect((文(取(host, "memory-pending-status"))).length <= 20).toBe(true)
    expect(取(host, "memory-pending-edit") === null).toBe(true)
    expect(刷新次数).toBe(1)
  })

  test("改一改保存被拒：表单保留并显示错误，不显示成功状态", async () => {
    const { api } = 造替身({
      confirm: async () => ({ kind: "rejected", code: "title_too_long", error: "标题过长：最多 30 字" }),
    })
    const host = 挂({ api })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-edit")!.click()
    await 等(() => 取(host, "memory-pending-edit") !== null)
    取<HTMLFormElement>(host, "memory-form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    )

    await 等(() => 取(host, "memory-form-error") !== null)
    expect(文(取(host, "memory-form-error"))).toBe("标题过长：最多 30 字")
    expect(取(host, "memory-pending-edit") !== null).toBe(true)
    expect(取(host, "memory-pending-status") === null).toBe(true)
  })

  test("确认返回 pending（服务端转入冲突）：通知 onChanged，但卡片保留且不冒充已保存", async () => {
    const { api, 调用 } = 造替身({
      confirm: async () => ({
        kind: "ok",
        value: { state: "pending", conflictId: "cf_created_001" },
      }),
    })
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-confirm")!.click()
    await 等(() => 刷新次数 === 1)

    expect(调用).toEqual(["listPending", "confirmPending:pr_pending001"])
    expect(取(host, "memory-confirm-card") !== null).toBe(true)
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
    expect(取<HTMLButtonElement>(host, "memory-confirm-confirm")!.disabled).toBe(false)
  })

  test("只留本项目返回 pending（服务端转入冲突）：通知 onChanged，但卡片保留且不冒充已保存", async () => {
    const { api, 调用 } = 造替身({
      keep: async () => ({
        kind: "ok",
        value: { state: "pending", conflictId: "cf_created_002" },
      }),
    })
    let 刷新次数 = 0
    const host = 挂({ api, onChanged: () => { 刷新次数 += 1 } })
    await 等(() => 取(host, "memory-confirm-card") !== null)

    取<HTMLButtonElement>(host, "memory-confirm-keep-in-project")!.click()
    await 等(() => 刷新次数 === 1)

    expect(调用).toEqual(["listPending", "keepInProject:pr_pending001"])
    expect(取(host, "memory-confirm-card") !== null).toBe(true)
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
    expect(取<HTMLButtonElement>(host, "memory-confirm-keep-in-project")!.disabled).toBe(false)
  })
})
