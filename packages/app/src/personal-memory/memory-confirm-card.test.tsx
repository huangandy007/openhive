/**
 * 会话内记忆确认卡（027 T010 / C-UI-4 / FR-016）。
 *
 * 断言纪律：存在性用布尔比较（`#013-12`）；固定文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { MemoryProposal } from "./memory-api"
import { MemoryConfirmCard, type MemoryConfirmCardProps, type MemoryConfirmOutcome } from "./memory-confirm-card"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryConfirmCardProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryConfirmCard {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

function 延后<T>() {
  let 解!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    解 = resolve
  })
  return { promise, 解 }
}

const 提议 = (overrides: Partial<MemoryProposal> = {}): MemoryProposal => ({
  id: "pm_proposal001",
  action: "corroborate",
  kind: "iron_rule",
  kindLabel: "铁律",
  kindReason: "任何情况都不可违反的红线",
  scope: "project:p-9",
  title: "数字和结论必须标注来源文件和页码",
  body: "引用任何金额、数量、结论，都必须写明来源文件和页码。",
  bodyExcerpt: "引用任何金额、数量、结论，都必须写明来源文件和页码。",
  bodyTruncated: false,
  sourceLabel: "来自会话『周例会记录』· 2026-12-20 18:30",
  applicableWhen: "引用数字或结论时",
  notApplicableWhen: "纯闲聊时",
  confidence: "CONFIRMED",
  targetEntryId: "pm_targetEntry999",
  createdAt: "2026-12-20T18:30:00.000Z",
  state: "pending",
  messageId: "msg_assistant001",
  sessionId: "ses_secret001",
  cardAvailable: true,
  ...overrides,
})

describe("MemoryConfirmCard 展示（C-UI-4 / FR-016）", () => {
  test("头部、元信息、标题正文、适用与来源逐字；不显示任何内部 id", () => {
    const host = 挂({ proposal: 提议() })

    expect(文(取(host, "memory-confirm-header"))).toBe("记忆提议 · AI 想记住")
    expect(文(取(host, "memory-confirm-action"))).toBe("补充来源")
    expect(文(取(host, "memory-confirm-kind"))).toBe("铁律")
    expect(文(取(host, "memory-confirm-scope"))).toBe("具体项目")
    expect(文(取(host, "memory-confirm-title"))).toBe("数字和结论必须标注来源文件和页码")
    expect(文(取(host, "memory-confirm-body"))).toBe("引用任何金额、数量、结论，都必须写明来源文件和页码。")
    expect(文(取(host, "memory-confirm-applicable"))).toBe("适用：引用数字或结论时")
    expect(文(取(host, "memory-confirm-source"))).toBe("来自会话『周例会记录』· 2026-12-20 18:30")

    const 全文 = host.textContent ?? ""
    for (const 内部值 of ["pm_proposal001", "pm_targetEntry999", "msg_assistant001", "ses_secret001"]) {
      expect(全文.includes(内部值)).toBe(false)
    }
  })

  test("四种动作标签逐字（新增 / 补充来源 / 更新 / 更正）", () => {
    for (const [action, 期望] of [
      ["create", "新增"],
      ["corroborate", "补充来源"],
      ["refine", "更新"],
      ["correct", "更正"],
    ] as const) {
      const host = 挂({ proposal: 提议({ action }) })
      expect(文(取(host, "memory-confirm-action"))).toBe(期望)
    }
  })

  test("长正文默认折叠，点「展开全文」看全文，可「收起」", () => {
    const 长文 = "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处宁可不写。".repeat(4)
    const host = 挂({
      proposal: 提议({
        bodyTruncated: true,
        bodyExcerpt: "引用任何金额、数量、结论，都必须写明来源文件和页码。",
        body: 长文,
      }),
    })

    expect(文(取(host, "memory-confirm-body"))).toBe("引用任何金额、数量、结论，都必须写明来源文件和页码。")
    expect(取(host, "memory-confirm-expand") !== null).toBe(true)
    expect(文(取(host, "memory-confirm-expand"))).toBe("展开全文")

    取(host, "memory-confirm-expand")!.click()
    expect(文(取(host, "memory-confirm-body"))).toBe(长文)
    expect(文(取(host, "memory-confirm-expand"))).toBe("收起")

    取(host, "memory-confirm-expand")!.click()
    expect(文(取(host, "memory-confirm-body"))).toBe("引用任何金额、数量、结论，都必须写明来源文件和页码。")
  })

  test("底部说明、只留本项目说明逐字；无倒计时催办", () => {
    const host = 挂({ proposal: 提议() })

    expect(文(取(host, "memory-confirm-keep-note"))).toBe("只在这个项目里生效，其他项目看不到")
    expect(文(取(host, "memory-confirm-footer"))).toBe(
      "只存入『我的记忆』，仅你本人可见，不写入项目文件；确认后下一条消息生效。不点就一直留作待确认，不设默认选项",
    )
    const 全文 = host.textContent ?? ""
    expect(全文.includes("倒计时")).toBe(false)
    expect(全文.includes("秒后自动")).toBe(false)
  })
})

describe("MemoryConfirmCard 四按钮无默认（FR-016）", () => {
  test("四按钮文案逐字，全部无默认选中、不自动聚焦、无主色强调", () => {
    const host = 挂({ proposal: 提议() })
    const 按钮 = [
      ["memory-confirm-confirm", "确认"],
      ["memory-confirm-edit", "改一改"],
      ["memory-confirm-keep-in-project", "只留本项目"],
      ["memory-confirm-reject", "不要"],
    ] as const

    for (const [slot, 文案] of 按钮) {
      const 当前 = 取(host, slot)
      expect(当前 !== null).toBe(true)
      expect(文(当前)).toBe(文案)
      expect(当前!.tagName).toBe("BUTTON")
      expect(当前!.getAttribute("aria-pressed") === "true").toBe(false)
      expect(当前!.getAttribute("aria-checked") === "true").toBe(false)
      expect(当前!.getAttribute("data-selected") === "true").toBe(false)
      expect(当前!.getAttribute("data-default") === "true").toBe(false)
      expect(当前!.hasAttribute("autofocus")).toBe(false)
      expect(document.activeElement === 当前).toBe(false)
      expect((当前!.className ?? "").includes("v2-brand-gold")).toBe(false)
    }
  })
})

describe("MemoryConfirmCard 回调与状态（C-UI-4）", () => {
  test("确认：提交只调一次回调，成功后显示 ≤20 字本地状态", async () => {
    const 闸 = 延后<MemoryConfirmOutcome>()
    let 调用次数 = 0
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => {
        调用次数 += 1
        return 闸.promise
      },
    })

    const 按钮 = 取(host, "memory-confirm-confirm")!
    按钮.click()
    按钮.click()
    await Promise.resolve()
    expect(调用次数).toBe(1)

    闸.解({ ok: true })
    await Promise.resolve()
    await Promise.resolve()

    expect(调用次数).toBe(1)
    expect(文(取(host, "memory-confirm-status"))).toBe("已保存到我的记忆")
    expect((文(取(host, "memory-confirm-status"))).length <= 20).toBe(true)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
  })

  test("只留本项目：调用对应回调，显示同一条已保存状态，不误调确认", async () => {
    let 确认次数 = 0
    let 本项目次数 = 0
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => {
        确认次数 += 1
        return { ok: true }
      },
      onKeepInProject: () => {
        本项目次数 += 1
        return { ok: true }
      },
    })

    取(host, "memory-confirm-keep-in-project")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(本项目次数).toBe(1)
    expect(确认次数).toBe(0)
    expect(文(取(host, "memory-confirm-status"))).toBe("已保存到我的记忆")
  })

  test("确认产生待处理冲突（pending）：不显示已保存、不置已完成，也不冒充失败", async () => {
    let 调用次数 = 0
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => {
        调用次数 += 1
        return { ok: true, pending: true, conflictId: "cf_secret001" }
      },
    })

    取(host, "memory-confirm-confirm")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(调用次数).toBe(1)
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    expect((host.textContent ?? "").includes("已保存到我的记忆")).toBe(false)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
    expect(取(host, "memory-confirm-edit")!.hasAttribute("disabled")).toBe(false)
  })

  test("只留本项目产生待处理冲突（pending）：同样不显示已保存、不冒充失败", async () => {
    let 本项目次数 = 0
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => ({ ok: false, error: "不应调用确认" }),
      onKeepInProject: () => {
        本项目次数 += 1
        return { ok: true, pending: true, conflictId: "cf_secret002" }
      },
    })

    取(host, "memory-confirm-keep-in-project")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(本项目次数).toBe(1)
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    expect((host.textContent ?? "").includes("已保存到我的记忆")).toBe(false)
    expect(取(host, "memory-confirm-error") === null).toBe(true)
  })

  test("不要：调用拒绝回调并显示 ≤20 字状态", async () => {
    let 拒绝次数 = 0
    const host = 挂({
      proposal: 提议(),
      onReject: () => {
        拒绝次数 += 1
        return { ok: true }
      },
    })

    取(host, "memory-confirm-reject")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(拒绝次数).toBe(1)
    expect(文(取(host, "memory-confirm-status"))).toBe("已忽略这条提议")
    expect((文(取(host, "memory-confirm-status"))).length <= 20).toBe(true)
  })

  test("改一改：调用编辑回调，不调确认/拒绝回调", () => {
    let 编辑次数 = 0
    let 确认次数 = 0
    const host = 挂({
      proposal: 提议(),
      onEdit: () => {
        编辑次数 += 1
      },
      onConfirm: () => {
        确认次数 += 1
        return { ok: true }
      },
    })

    取(host, "memory-confirm-edit")!.click()
    expect(编辑次数).toBe(1)
    expect(确认次数).toBe(0)
  })

  test("服务端拒绝：显示错误、不显示成功状态、可重试", async () => {
    let 调用次数 = 0
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => {
        调用次数 += 1
        return { ok: false, error: "常驻规则已达上限，请先合并或停用" }
      },
    })

    取(host, "memory-confirm-confirm")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(调用次数).toBe(1)
    expect(文(取(host, "memory-confirm-error"))).toBe("常驻规则已达上限，请先合并或停用")
    expect(取(host, "memory-confirm-error")!.getAttribute("role")).toBe("alert")
    expect(取(host, "memory-confirm-status") === null).toBe(true)
    const 按钮 = 取(host, "memory-confirm-confirm") as HTMLButtonElement
    expect(按钮.disabled).toBe(false)

    按钮.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(调用次数).toBe(2)
  })

  test("回调抛错：兜底为明确中文错误，无静默吞错", async () => {
    const host = 挂({
      proposal: 提议(),
      onConfirm: () => Promise.reject(new Error("boom")),
    })

    取(host, "memory-confirm-confirm")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(文(取(host, "memory-confirm-error"))).toBe("操作失败，请稍后重试")
    expect(取(host, "memory-confirm-error")!.getAttribute("role")).toBe("alert")
  })
})
