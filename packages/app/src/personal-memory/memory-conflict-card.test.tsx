/**
 * 会话内记忆冲突卡（027 T010 / C-UI-4 / FR-020）。
 *
 * 断言纪律：存在性用布尔比较（`#013-12`）；固定文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { ConflictChoice, MemoryConflict } from "./memory-api"
import { MemoryConflictCard, type MemoryConflictCardProps, type MemoryConflictOutcome } from "./memory-conflict-card"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryConflictCardProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryConflictCard {...props} />, host)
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

const 冲突 = (overrides: Partial<MemoryConflict> = {}): MemoryConflict => ({
  id: "cf_secret001",
  proposalId: "pm_prop_secret001",
  targetEntryId: "pm_target_secret001",
  new: {
    title: "金额必须标注来源文件与页码",
    body: "涉及金额的结论必须写明来源文件与页码。",
    kind: "iron_rule",
    scope: "global",
    confirmedAt: null,
  },
  old: {
    title: "数字尽量注明出处",
    body: "引用数字时尽量注明文件出处。",
    kind: "iron_rule",
    scope: "scenario:report",
    confirmedAt: "2026-12-18T09:00:00.000Z",
    usageCount: 5,
  },
  createdAt: "2026-12-21T08:15:00.000Z",
  ...overrides,
})

describe("MemoryConflictCard 展示（C-UI-4 / FR-020）", () => {
  test("头部、左右并排两栏与各自日期/引用次数逐字；不泄露内部 id", () => {
    const host = 挂({ conflict: 冲突() })

    expect(文(取(host, "memory-conflict-header"))).toBe("记忆冲突 · 与已有条目不一致")
    const 栏 = host.querySelectorAll<HTMLElement>('[data-slot="memory-conflict-column"]')
    expect(栏.length).toBe(2)
    expect((取(host, "memory-conflict-columns")!.className ?? "").includes("grid-cols-2")).toBe(true)

    expect(文(栏[0]!.querySelector('[data-slot="memory-conflict-column-header"]'))).toBe("已有 · 铁律")
    expect(文(栏[0]!.querySelector('[data-slot="memory-conflict-title"]'))).toBe("数字尽量注明出处")
    expect(文(栏[0]!.querySelector('[data-slot="memory-conflict-body"]'))).toBe("引用数字时尽量注明文件出处。")
    expect(文(栏[0]!.querySelector('[data-slot="memory-conflict-confirmed"]'))).toBe("已确认 2026-12-18")
    expect(文(栏[0]!.querySelector('[data-slot="memory-conflict-usage"]'))).toBe("引用 5 次")

    expect(文(栏[1]!.querySelector('[data-slot="memory-conflict-column-header"]'))).toBe("本次提议 · 修正")
    expect(文(栏[1]!.querySelector('[data-slot="memory-conflict-title"]'))).toBe("金额必须标注来源文件与页码")
    expect(文(栏[1]!.querySelector('[data-slot="memory-conflict-body"]'))).toBe(
      "涉及金额的结论必须写明来源文件与页码。",
    )
    expect(文(栏[1]!.querySelector('[data-slot="memory-conflict-proposed-at"]'))).toBe("提议于 2026-12-21")

    const 全文 = host.textContent ?? ""
    for (const 内部值 of ["cf_secret001", "pm_prop_secret001", "pm_target_secret001"]) {
      expect(全文.includes(内部值)).toBe(false)
    }
  })

  test("四选项文案按 FR-020 逐字、无默认选中、不自动聚焦、无主色强调；底部说明逐字", () => {
    const host = 挂({ conflict: 冲突() })
    const 选项 = [...host.querySelectorAll<HTMLElement>('[data-slot="memory-conflict-choice"]')]

    expect(选项.map((项) => 文(项))).toEqual([
      "用新的替换旧的（旧条目归档，可回滚）",
      "保留旧的（不改）",
      "两条都留，按场景区分",
      "先不改，记为待定",
    ])
    expect(选项.map((项) => 项.getAttribute("data-choice"))).toEqual([
      "new_replaces_old",
      "keep_old",
      "keep_both",
      "defer",
    ])
    for (const 项 of 选项) {
      expect(项.tagName).toBe("BUTTON")
      expect(项.getAttribute("aria-pressed") === "true").toBe(false)
      expect(项.getAttribute("aria-checked") === "true").toBe(false)
      expect(项.getAttribute("data-selected") === "true").toBe(false)
      expect(项.hasAttribute("autofocus")).toBe(false)
      expect(document.activeElement === 项).toBe(false)
      expect((项.className ?? "").includes("v2-brand-gold")).toBe(false)
    }
    expect(文(取(host, "memory-conflict-footer"))).toBe("不设默认；不选就保持原样")
  })
})

describe("MemoryConflictCard 不自动覆盖与一次性提交（FR-020）", () => {
  test("挂载不调用处理回调，不自动覆盖；点击后只提交一次并显示 ≤20 字状态", async () => {
    const 闸 = 延后<MemoryConflictOutcome>()
    const 调用: ConflictChoice[] = []
    const host = 挂({
      conflict: 冲突(),
      onResolve: (choice) => {
        调用.push(choice)
        return 闸.promise
      },
    })

    expect(调用.length).toBe(0)

    const 两条都留 = host.querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="keep_both"]')!
    两条都留.click()
    两条都留.click()
    await Promise.resolve()
    expect(调用).toEqual(["keep_both"])

    闸.解({ ok: true })
    await Promise.resolve()
    await Promise.resolve()

    expect(调用).toEqual(["keep_both"])
    expect(文(取(host, "memory-conflict-status"))).toBe("已处理")
    expect(文(取(host, "memory-conflict-status")).length <= 20).toBe(true)
    expect(取(host, "memory-conflict-error") === null).toBe(true)
  })

  test("四个选项各自映射到正确的选择值", async () => {
    for (const [选择值, 下标] of [
      ["new_replaces_old", 0],
      ["keep_old", 1],
      ["keep_both", 2],
      ["defer", 3],
    ] as const) {
      const 收到: ConflictChoice[] = []
      const host = 挂({
        conflict: 冲突(),
        onResolve: (choice) => {
          收到.push(choice)
          return { ok: true }
        },
      })
      host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-conflict-choice"]')[下标]!.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(收到).toEqual([选择值])
    }
  })

  test("服务端 warning 不原样透出：只渲染固定中文提示，不泄露内部路径/英文/代码", async () => {
    const host = 挂({
      conflict: 冲突(),
      onResolve: () => ({
        ok: true,
        warning: "rules/secret.md HTTP 500 fingerprint mismatch",
      }),
    })

    host.querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="keep_old"]')!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(文(取(host, "memory-conflict-status"))).toBe("已处理")
    const 警告 = 取(host, "memory-conflict-warning")
    expect(警告 !== null).toBe(true)
    expect(文(警告)).toBe("索引稍后更新")
    const 全文 = host.textContent ?? ""
    expect(全文.includes("secret.md")).toBe(false)
    expect(全文.includes("HTTP")).toBe(false)
    expect(全文.includes("fingerprint")).toBe(false)
  })

  test("服务端拒绝：显示错误、不显示成功状态、选项可重试", async () => {
    let 次数 = 0
    const host = 挂({
      conflict: 冲突(),
      onResolve: () => {
        次数 += 1
        return { ok: false, error: "冲突已失效，请刷新后重试" }
      },
    })

    host.querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="keep_old"]')!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(次数).toBe(1)
    expect(文(取(host, "memory-conflict-error"))).toBe("冲突已失效，请刷新后重试")
    expect(取(host, "memory-conflict-error")!.getAttribute("role")).toBe("alert")
    expect(取(host, "memory-conflict-status") === null).toBe(true)
    const 当前 = host.querySelector<HTMLButtonElement>(
      '[data-slot="memory-conflict-choice"][data-choice="keep_old"]',
    )!
    expect(当前.disabled).toBe(false)

    当前.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(次数).toBe(2)
  })

  test("回调抛错：兜底为明确中文错误", async () => {
    const host = 挂({
      conflict: 冲突(),
      onResolve: () => Promise.reject(new Error("boom")),
    })

    host.querySelector<HTMLButtonElement>('[data-slot="memory-conflict-choice"][data-choice="defer"]')!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(文(取(host, "memory-conflict-error"))).toBe("操作失败，请稍后重试")
    expect(取(host, "memory-conflict-error")!.getAttribute("role")).toBe("alert")
  })
})
