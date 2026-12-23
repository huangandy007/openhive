/**
 * 028 · 浏览器写前确认卡（T012 / FR-010 / FR-011 / contracts §4）。
 *
 * 断言纪律：不存在用布尔比较（`#013-12`）；固定短语逐字（`#006-22`）；
 * 卸载干净（`#005-03`）；夹具避开默认值（`#005-47`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { BROWSER_WRITE_CONFIRM_COPY } from "./copy"
import { BrowserWriteConfirm, type BrowserWriteConfirmProps } from "./browser-write-confirm"
import type { BrowserWriteOperation, BrowserWritePayload } from "./write-payload"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: BrowserWriteConfirmProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <BrowserWriteConfirm {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = (host: ParentNode, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 取全部 = (host: ParentNode, slot: string) =>
  [...host.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`)]
const 按槽找按钮 = (host: ParentNode, slot: string): HTMLButtonElement => {
  const 找到 = [...host.querySelectorAll<"button">("button")].find(
    (item) => item.getAttribute("data-slot") === slot,
  )
  if (找到 === undefined) throw new Error(`找不到按钮：${slot}`)
  return 找到
}
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()
const 全文 = (host: ParentNode) => (host.textContent ?? "").replace(/\s+/g, " ").trim()

const 载荷 = (overrides: Partial<BrowserWritePayload> = {}): BrowserWritePayload => ({
  system: "zj-suspect",
  object: "表单：新增线索登记",
  operation: "create",
  target: "ref_12",
  changes: [
    { field: "姓名", before: null, after: "张三" },
    { field: "身份证号", before: "", after: "330502199001011234" },
    { field: "备注", before: "旧备注", after: "新备注" },
  ],
  basis: "用户提供的线索材料",
  snapshotId: "snap_1",
  ...overrides,
})

const 挂确认卡 = (overrides: Partial<BrowserWriteConfirmProps> = {}) => {
  const 确认: number[] = []
  const 拒绝: number[] = []
  const host = 挂({
    payload: 载荷(),
    responding: false,
    onConfirm: () => 确认.push(1),
    onReject: () => 拒绝.push(1),
    ...overrides,
  })
  return { host, 确认, 拒绝 }
}

describe("BrowserWriteConfirm 写前展示（FR-010）", () => {
  test("FR-010 展示标题、目标系统、对象、操作类型、字段级 diff 表与变更依据", () => {
    const { host } = 挂确认卡()

    expect(取(host, "browser-write-confirm") !== null).toBe(true)
    expect(文(取(host, "permission-header-title"))).toBe("确认提交写操作")
    expect(文(取(host, "browser-write-confirm-system"))).toBe("zj-suspect")
    expect(文(取(host, "browser-write-confirm-object"))).toBe("表单：新增线索登记")
    expect(文(取(host, "browser-write-confirm-operation"))).toBe("新增")
    expect(文(取(host, "browser-write-confirm-basis"))).toBe("用户提供的线索材料")

    expect(取全部(host, "browser-write-confirm-diff-header").map(文)).toEqual(["字段", "改前", "改后"])
    const 行 = 取全部(host, "browser-write-confirm-change-row").map((row) =>
      取全部(row, "browser-write-confirm-change-cell").map(文),
    )
    expect(行).toEqual([
      ["姓名", "（空）", "张三"],
      ["身份证号", "（空）", "330502199001011234"],
      ["备注", "旧备注", "新备注"],
    ])
    const 文本 = 全文(host)
    for (const 短语 of ["确认提交写操作", "目标系统", "对象", "操作类型", "字段", "改前", "改后", "变更依据"]) {
      expect(文本.includes(短语)).toBe(true)
    }
  })

  test("FR-010 五种操作类型全部映射为固定中文标签", () => {
    const 映射: Array<[BrowserWriteOperation, string]> = [
      ["create", "新增"],
      ["update", "修改"],
      ["delete", "删除"],
      ["submit", "提交"],
      ["confirm", "确认"],
    ]
    for (const [operation, 标签] of 映射) {
      const { host } = 挂确认卡({ payload: 载荷({ operation }) })
      expect(文(取(host, "browser-write-confirm-operation"))).toBe(标签)
      挂过的.pop()!()
    }
  })

  test("FR-010 无字段变更时（click_write_button）仍展示表头并给出固定提示", () => {
    const { host } = 挂确认卡({ payload: 载荷({ changes: [] }) })
    expect(取全部(host, "browser-write-confirm-diff-header").map(文)).toEqual(["字段", "改前", "改后"])
    expect(取全部(host, "browser-write-confirm-change-row").length).toBe(1)
    expect(文(取(host, "browser-write-confirm-empty-changes"))).toBe("无字段变更")
  })
})

describe("BrowserWriteConfirm 按钮语义与初始态（FR-011）", () => {
  test("FR-011 仅「确认提交」「拒绝」两个按钮，无「总是允许」", () => {
    const { host } = 挂确认卡()
    const 按钮 = [...host.querySelectorAll<HTMLButtonElement>("button")]
    expect(按钮.map(文)).toEqual(["拒绝", "确认提交"])
    expect(文(取(host, "browser-write-confirm-reject"))).toBe("拒绝")
    expect(文(取(host, "browser-write-confirm-submit"))).toBe("确认提交")
    const 文本 = 全文(host)
    expect(文本.includes("始终允许")).toBe(false)
    expect(文本.includes("总是允许")).toBe(false)
    expect(文本.includes("Allow always")).toBe(false)
  })

  test("FR-011 「确认提交」⇒ onConfirm 一次；「拒绝」⇒ onReject 一次", () => {
    const 确认卡 = 挂确认卡()
    按槽找按钮(确认卡.host, "browser-write-confirm-submit").click()
    expect(确认卡.确认.length).toBe(1)
    expect(确认卡.拒绝.length).toBe(0)

    const 拒绝卡 = 挂确认卡()
    按槽找按钮(拒绝卡.host, "browser-write-confirm-reject").click()
    expect(拒绝卡.确认.length).toBe(0)
    expect(拒绝卡.拒绝.length).toBe(1)
  })

  test("FR-011 无默认选中、不自动聚焦", () => {
    const { host } = 挂确认卡()
    const 按钮 = [...host.querySelectorAll<HTMLButtonElement>("button")]
    for (const 项 of 按钮) {
      expect(项.hasAttribute("autofocus")).toBe(false)
      expect(项.getAttribute("aria-pressed") === "true").toBe(false)
      expect(项.getAttribute("aria-checked") === "true").toBe(false)
      expect(项.getAttribute("aria-selected") === "true").toBe(false)
      expect(document.activeElement === 项).toBe(false)
    }
  })

  test("FR-011 在途（responding）时两个按钮都不可点", () => {
    const 确认卡 = 挂确认卡({ responding: true })
    const 提交 = 按槽找按钮(确认卡.host, "browser-write-confirm-submit")
    const 拒绝 = 按槽找按钮(确认卡.host, "browser-write-confirm-reject")
    expect(提交.hasAttribute("disabled")).toBe(true)
    expect(拒绝.hasAttribute("disabled")).toBe(true)
    提交.click()
    拒绝.click()
    expect(确认卡.确认.length).toBe(0)
    expect(确认卡.拒绝.length).toBe(0)
  })
})

describe("BrowserWriteConfirm 固定文案单一出处（contracts §4）", () => {
  test("标题/按钮/操作标签/表头逐字来自 copy.ts", () => {
    expect(BROWSER_WRITE_CONFIRM_COPY.title).toBe("确认提交写操作")
    expect(BROWSER_WRITE_CONFIRM_COPY.actions).toEqual({ reject: "拒绝", confirm: "确认提交" })
    expect(BROWSER_WRITE_CONFIRM_COPY.operations).toEqual({
      create: "新增",
      update: "修改",
      delete: "删除",
      submit: "提交",
      confirm: "确认",
    })
    expect(BROWSER_WRITE_CONFIRM_COPY.diffHeaders).toEqual(["字段", "改前", "改后"])
  })
})
