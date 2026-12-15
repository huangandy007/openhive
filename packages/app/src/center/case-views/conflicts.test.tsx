import { afterEach, describe, expect, test } from "bun:test"
import { toaster } from "@opencode-ai/ui/toast"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import { 发送失败提示, 订阅会话输入 } from "@/ai-session/send-to-session"
import type { LoadFileContent } from "@/center/file-content"
import { 记冲突文件变化, type 冲突记录 } from "@/project/conflict-file"
import { ToastRegion } from "@/utils/toast"
import { Conflicts, 创建去会话 } from "./conflicts"

/**
 * 中栏「冲突」清单页组件测试（026 T015/T016）。
 * 口径：`contracts/conflict-ui.md` §4、`contracts/conflict-definition.json`。
 *
 * 纪律：节点「不存在」用布尔比较并先立 host 在文档里（`#013-12`）；
 * mount 记账并在 `afterEach` 卸载（`#005-03`）；零结果先等回包落地再断言（`#005-47`）；
 * className 切集合再判（`#006-22`）；断言只钉固定文案 / 结构化字段 / 状态与调用（`#005-18`）。
 */

const 挂载清理: Array<() => void> = []
afterEach(() => {
  while (挂载清理.length > 0) 挂载清理.pop()!()
  订阅会话输入(undefined)
  toaster.clear()
  Reflect.deleteProperty(document, "visibilityState")
  document.body.innerHTML = ""
})

function 挂(element: () => JSX.Element): HTMLElement {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const dispose = render(element, host)
  挂载清理.push(() => {
    dispose()
    host.remove()
  })
  return host
}

function 挂可卸(element: () => JSX.Element): { host: HTMLElement; dispose: () => void } {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const dispose = render(element, host)
  let 已卸 = false
  const 卸 = () => {
    if (已卸) return
    已卸 = true
    dispose()
    host.remove()
  }
  挂载清理.push(卸)
  return { host, dispose: 卸 }
}

function 设可见性(值: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => 值 })
}

function 监听窗口记账() {
  const 焦点 = new Set<EventListenerOrEventListenerObject>()
  const 可见 = new Set<EventListenerOrEventListenerObject>()
  const 原win加 = window.addEventListener.bind(window)
  const 原win减 = window.removeEventListener.bind(window)
  const 原doc加 = document.addEventListener.bind(document)
  const 原doc减 = document.removeEventListener.bind(document)
  window.addEventListener = ((类型: string, 监听: EventListenerOrEventListenerObject | null, 选项?: boolean | AddEventListenerOptions) => {
    if (类型 === "focus" && 监听 !== null) 焦点.add(监听)
    return Reflect.apply(原win加, window, [类型, 监听, 选项])
  }) as typeof window.addEventListener
  window.removeEventListener = ((类型: string, 监听: EventListenerOrEventListenerObject | null, 选项?: boolean | EventListenerOptions) => {
    if (类型 === "focus" && 监听 !== null) 焦点.delete(监听)
    return Reflect.apply(原win减, window, [类型, 监听, 选项])
  }) as typeof window.removeEventListener
  const 可见加 = (类型: string, 监听: EventListenerOrEventListenerObject | null, 选项?: boolean | AddEventListenerOptions) => {
    if (类型 === "visibilitychange" && 监听 !== null) 可见.add(监听)
    return Reflect.apply(原doc加, document, [类型, 监听, 选项])
  }
  const 可见减 = (类型: string, 监听: EventListenerOrEventListenerObject | null, 选项?: boolean | EventListenerOptions) => {
    if (类型 === "visibilitychange" && 监听 !== null) 可见.delete(监听)
    return Reflect.apply(原doc减, document, [类型, 监听, 选项])
  }
  Object.defineProperty(document, "addEventListener", { configurable: true, value: 可见加 })
  Object.defineProperty(document, "removeEventListener", { configurable: true, value: 可见减 })
  return {
    活跃: () => ({ 焦点: 焦点.size, 可见: 可见.size }),
    还原: () => {
      window.addEventListener = 原win加
      window.removeEventListener = 原win减
      Reflect.deleteProperty(document, "addEventListener")
      Reflect.deleteProperty(document, "removeEventListener")
    },
  }
}

function 可控读文件(初始: string) {
  const 状态 = { 当前: 初始, 次数: 0 }
  const 读文件: LoadFileContent = async () => {
    状态.次数 += 1
    return { type: "text", content: 状态.当前 }
  }
  return { 状态, 读文件 }
}

async function 等(条件: () => boolean, 说明 = "条件始终没成立") {
  for (let i = 0; i < 100; i += 1) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等超时：${说明}`)
}

const 类集 = (元素: Element | null | undefined): string[] => {
  const 类串 = 元素?.getAttribute("class") ?? ""
  return 类串.split(/\s+/).filter(Boolean)
}

const 编号 = (n: number): string => `cf-${n.toString(16).padStart(16, "0")}`

const 记录 = (覆盖: Partial<冲突记录> = {}): 冲突记录 =>
  ({
    id: 编号(1),
    key: "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三（P001）不涉案",
    status: "待处理",
    type: "结论矛盾",
    confidence: "须处理",
    new_side: { path: "研判/人员研判报告.md", location: "结论", quote: "张三（P001）不涉案" },
    old_side: { path: "台账/人员台账.md", location: "P001", quote: "P001 状态=嫌疑人" },
    evidence: ["Z-017", "M-023"],
    discovered_at: "2026-12-15T10:30:00+08:00",
    operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
    fingerprint: `sha256:${"a".repeat(64)}`,
    resolution: null,
    ...覆盖,
  }) as 冲突记录

const 待核实记录 = (n: number, 覆盖: Partial<冲突记录> = {}): 冲突记录 =>
  记录({
    id: 编号(n),
    status: "待核实",
    resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "甲民警", note: "" },
    ...覆盖,
  })

const 已处理记录 = (n: number, 覆盖: Partial<冲突记录> = {}): 冲突记录 =>
  记录({
    id: 编号(n),
    status: "已处理",
    resolution: { choice: "以旧为准", date: "2026-12-16", operator: "张警官", note: "按台账保留" },
    ...覆盖,
  })

const 冲突文件 = (records: unknown[]): string =>
  JSON.stringify({ version: 1, project: "case-001", records })

const 文本读 = (内容: string | undefined): LoadFileContent => async () =>
  内容 === undefined ? undefined : { type: "text", content: 内容 }

const 挂清单 = (输入: {
  projectId?: () => string
  读文件?: LoadFileContent
  去会话?: (文本: string, sessionId?: string | null) => void
}) =>
  挂(() => (
    <Conflicts
      projectId={输入.projectId ? 输入.projectId() : "case-001"}
      读文件={输入.读文件}
      去会话={输入.去会话}
    />
  ))

const 组内行号 = (host: HTMLElement, 组名: string): string[] =>
  Array.from(host.querySelectorAll(`[data-slot='case-conflicts-group'][data-group='${组名}'] [data-slot='case-conflict-item']`)).map(
    (元素) => 元素.getAttribute("data-conflict-id") ?? "",
  )

const 行 = (host: HTMLElement, id: string): HTMLElement => {
  const 元素 = host.querySelector<HTMLElement>(`[data-slot='case-conflict-item'][data-conflict-id='${id}']`)
  if (元素 === null) throw new Error(`找不到冲突行 ${id}`)
  return 元素
}

const 选项元素 = (行元素: HTMLElement): HTMLButtonElement[] =>
  Array.from(行元素.querySelectorAll<HTMLButtonElement>("[data-slot='case-conflict-option']"))

describe("冲突清单 · 三组与排序（FR-027）", () => {
  test("FR-027：按 待处理 / 待核实 / 已处理 三组展示，各回各组", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          待核实记录(2),
          已处理记录(3),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 1 && 组内行号(host, "待核实").length === 1 && 组内行号(host, "已处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(组内行号(host, "待处理")).toEqual([编号(1)])
    expect(组内行号(host, "待核实")).toEqual([编号(2)])
    expect(组内行号(host, "已处理")).toEqual([编号(3)])
    expect(host.querySelectorAll("[data-slot='case-conflicts-group']").length).toBe(3)
  })

  test("FR-027：待处理组内按 须处理 → 建议复核 → 重复，同档按 id 升序；其余按 id 升序", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(10), confidence: "重复", type: "重复" }),
          记录({ id: 编号(3), confidence: "建议复核" }),
          记录({ id: 编号(9), confidence: "须处理" }),
          记录({ id: 编号(2), confidence: "须处理" }),
          记录({ id: 编号(7), confidence: "重复", type: "重复" }),
          待核实记录(12),
          待核实记录(5),
          已处理记录(11),
          已处理记录(4),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 5)
    expect(document.body.contains(host)).toBe(true)
    expect(组内行号(host, "待处理")).toEqual([编号(2), 编号(9), 编号(3), 编号(7), 编号(10)])
    expect(组内行号(host, "待核实")).toEqual([编号(5), 编号(12)])
    expect(组内行号(host, "已处理")).toEqual([编号(4), 编号(11)])
  })
})

describe("冲突清单 · 四要素与选项（FR-027）", () => {
  test("FR-027：每条显示本次写的 / 之前记的 / 依据 / 处理选项 四要素与值", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({
            id: 编号(1),
            new_side: { path: "研判/05-人员研判报告.md", location: "结论", quote: "张三（P001）不涉案" },
            old_side: { path: "台账/人员台账.md", location: "P001", quote: "P001 状态=嫌疑人" },
            evidence: ["Z-017", "M-023"],
          }),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    const 条 = 行(host, 编号(1))
    expect(条.textContent).toContain("本次写的")
    expect(条.textContent).toContain("之前记的")
    expect(条.textContent).toContain("依据")
    expect(条.textContent).toContain("处理选项")
    expect(条.querySelector("[data-slot='case-conflict-new-ref']")!.textContent).toBe("研判/05-人员研判报告.md#结论")
    expect(条.querySelector("[data-slot='case-conflict-new-quote']")!.textContent).toBe("张三（P001）不涉案")
    expect(条.querySelector("[data-slot='case-conflict-old-ref']")!.textContent).toBe("台账/人员台账.md#P001")
    expect(条.querySelector("[data-slot='case-conflict-old-quote']")!.textContent).toBe("P001 状态=嫌疑人")
    expect(条.querySelector("[data-slot='case-conflict-evidence']")!.textContent).toBe("Z-017、M-023")
  })

  test("FR-027：显示冲突编号、类型、置信分级", async () => {
    const host = 挂清单({
      读文件: 文本读(冲突文件([记录({ id: 编号(1), type: "硬冲突", confidence: "须处理" })])),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    const 条 = 行(host, 编号(1))
    expect(条.textContent).toContain(编号(1))
    expect(条.textContent).toContain("硬冲突")
    expect(条.textContent).toContain("须处理")
    expect(条.getAttribute("data-type")).toBe("硬冲突")
    expect(条.getAttribute("data-confidence")).toBe("须处理")
  })

  test("FR-027：依据为空数组时显示无依据占位，不编造依据", async () => {
    const host = 挂清单({
      读文件: 文本读(冲突文件([记录({ id: 编号(1), evidence: [] })])),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    const 依据 = 行(host, 编号(1)).querySelector("[data-slot='case-conflict-evidence']")!
    expect(依据.textContent).toBe("无依据")
  })

  test("FR-027：处理选项为四个固定文案（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突（记误报））", async () => {
    const host = 挂清单({ 读文件: 文本读(冲突文件([记录({ id: 编号(1) })])) })
    await 等(() => 组内行号(host, "待处理").length === 1)
    const 文案 = 选项元素(行(host, 编号(1))).map((按钮) => 按钮.textContent)
    expect(文案).toEqual(["① 以新为准", "② 以旧为准", "③ 暂存待核实", "④ 非冲突（记误报）"])
  })
})

describe("冲突清单 · 标记与分组归属（FR-025）", () => {
  test("FR-025：建议复核归「待处理」组并标固定标签「建议复核」", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1), confidence: "建议复核" }),
          待核实记录(2),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(组内行号(host, "待处理")).toEqual([编号(1)])
    const 标记 = 行(host, 编号(1)).querySelector("[data-slot='case-conflict-flag-review']")
    expect(标记 !== null).toBe(true)
    expect(标记!.textContent).toBe("建议复核")
  })

  test("FR-025：重复记录标「低优先」提示", async () => {
    const host = 挂清单({
      读文件: 文本读(冲突文件([记录({ id: 编号(1), type: "重复", confidence: "重复" })])),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    const 标记 = 行(host, 编号(1)).querySelector("[data-slot='case-conflict-flag-low-priority']")
    expect(标记 !== null).toBe(true)
    expect(标记!.textContent).toBe("低优先")
  })

  test("FR-025：待核实单列一组，不混入待处理组", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          待核实记录(2),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待核实").length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(组内行号(host, "待处理")).toEqual([编号(1)])
    expect(组内行号(host, "待核实")).toEqual([编号(2)])
    expect(行(host, 编号(2)).querySelector("[data-slot='case-conflict-flag-review']") === null).toBe(true)
  })
})

describe("冲突清单 · 选择状态与批量入口（FR-009/FR-027）", () => {
  test("FR-009/FR-027：待处理 / 待核实行四选项无默认选中", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          待核实记录(2),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 1 && 组内行号(host, "待核实").length === 1)
    expect(document.body.contains(host)).toBe(true)
    for (const id of [编号(1), 编号(2)]) {
      const 按钮们 = 选项元素(行(host, id))
      expect(按钮们.length).toBe(4)
      for (const 按钮 of 按钮们) expect(按钮.getAttribute("data-selected")).toBe("false")
    }
  })

  test("FR-027：点击某条选项只选中该条该选项，其余保持未选", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          记录({ id: 编号(2) }),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "待处理").length === 2)
    const 按钮们 = 选项元素(行(host, 编号(1)))
    按钮们[1]?.click()
    expect(按钮们.map((按钮) => 按钮.getAttribute("data-selected"))).toEqual(["false", "true", "false", "false"])
    expect(选项元素(行(host, 编号(2))).every((按钮) => 按钮.getAttribute("data-selected") === "false")).toBe(true)
  })

  test("FR-009/FR-027：提供批量入口「全部选①（以新为准）」，点击后所有未处理行选中①且不设默认", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          待核实记录(2),
          已处理记录(3),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "已处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    const 批量 = host.querySelector<HTMLButtonElement>("[data-slot='case-conflicts-select-all-first']")
    expect(批量 !== null).toBe(true)
    expect(批量!.textContent).toBe("全部选①（以新为准）")
    // 批量前无默认选中
    for (const 按钮 of 选项元素(行(host, 编号(1)))) expect(按钮.getAttribute("data-selected")).toBe("false")
    for (const 按钮 of 选项元素(行(host, 编号(2)))) expect(按钮.getAttribute("data-selected")).toBe("false")

    批量!.click()
    for (const id of [编号(1), 编号(2)]) {
      expect(选项元素(行(host, id)).map((按钮) => 按钮.getAttribute("data-selected"))).toEqual([
        "true",
        "false",
        "false",
        "false",
      ])
    }
    // 已处理行保留原选择（②），不被批量改写
    expect(选项元素(行(host, 编号(3))).map((按钮) => 按钮.getAttribute("data-selected"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ])
  })
})

describe("冲突清单 · 已处理结果回看（FR-027）", () => {
  test("FR-027：已处理行显示 resolution 的 choice/date/operator/note 并回看四选项与四要素", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          已处理记录(1, {
            resolution: { choice: "非冲突", date: "2026-12-18", operator: "李警官", note: "误报，指纹留存" },
          }),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "已处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    const 条 = 行(host, 编号(1))
    const 结果 = 条.querySelector("[data-slot='case-conflict-resolution']")
    expect(结果 !== null).toBe(true)
    expect(结果!.textContent).toContain("非冲突")
    expect(结果!.textContent).toContain("2026-12-18")
    expect(结果!.textContent).toContain("李警官")
    expect(结果!.textContent).toContain("误报，指纹留存")
    expect(条.textContent).toContain("本次写的")
    expect(选项元素(条).map((按钮) => 按钮.textContent)).toEqual([
      "① 以新为准",
      "② 以旧为准",
      "③ 暂存待核实",
      "④ 非冲突（记误报）",
    ])
    const 按钮们 = 选项元素(条)
    expect(按钮们.map((按钮) => 按钮.getAttribute("data-selected"))).toEqual([
      "false",
      "false",
      "false",
      "true",
    ])
    // 已处理行四选项只读：全部 disabled，点击其它选项也不改变原裁决。
    expect(按钮们.every((按钮) => 按钮.disabled)).toBe(true)
    按钮们[0]?.click()
    expect(按钮们.map((按钮) => 按钮.getAttribute("data-selected"))).toEqual([
      "false",
      "false",
      "false",
      "true",
    ])
  })

  test("FR-027：每条记录都提供「去会话处理」按钮", async () => {
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1) }),
          待核实记录(2),
          已处理记录(3),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "已处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    const 按钮们 = host.querySelectorAll("[data-slot='case-conflict-go-session']")
    expect(按钮们.length).toBe(3)
    for (const 按钮 of Array.from(按钮们)) expect(按钮.textContent).toBe("去会话处理")
  })
})

describe("冲突清单 · 去会话处理预填与跨会话槽（FR-027）", () => {
  const 操作为 = (session_id: string | null) => ({
    kind: "person_report" as const,
    label: "人员研判报告生成确认",
    session_id,
  })
  const 提醒句 = (id: string) =>
    `冲突 ${id}：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）`
  const 去会话按钮 = (host: HTMLElement, id: string): HTMLButtonElement => {
    const 按钮 = 行(host, id).querySelector<HTMLButtonElement>("[data-slot='case-conflict-go-session']")
    if (按钮 === null) throw new Error(`找不到去会话按钮 ${id}`)
    return 按钮
  }

  test("FR-027：裸挂未注入 去会话 ⇒ 待处理未选中以「替换」走默认通道，不自动发送", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    const 原fetch = globalThis.fetch
    let fetch次数 = 0
    globalThis.fetch = (async (...参数: Parameters<typeof fetch>) => {
      fetch次数 += 1
      return 原fetch(...参数)
    }) as typeof fetch
    try {
      const host = 挂清单({
        读文件: 文本读(冲突文件([记录({ id: 编号(1) })])),
      })
      await 等(() => 组内行号(host, "待处理").length === 1)
      去会话按钮(host, 编号(1)).click()
      expect(收到).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
      expect(fetch次数, "预填不是自动发送，不应触发任何网络发送").toBe(0)
    } finally {
      globalThis.fetch = 原fetch
    }
  })

  const 四选项 = [
    ["以新为准", "① 以新为准"],
    ["以旧为准", "② 以旧为准"],
    ["暂存待核实", "③ 暂存待核实"],
    ["非冲突", "④ 非冲突（记误报）"],
  ] as const

  for (const [键, 标签] of 四选项) {
    test(`FR-027：选中 ${标签} 点击 ⇒ 预填「冲突 {id}：我选 ${标签}」`, async () => {
      const 收到: Array<{ 文本: string; 方式: string }> = []
      订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
      const host = 挂清单({
        读文件: 文本读(冲突文件([记录({ id: 编号(1) })])),
      })
      await 等(() => 组内行号(host, "待处理").length === 1)
      const 选项 = 选项元素(行(host, 编号(1))).find((元素) => 元素.getAttribute("data-choice") === 键)
      if (选项 === undefined) throw new Error(`找不到选项 ${键}`)
      选项.click()
      去会话按钮(host, 编号(1)).click()
      expect(收到).toEqual([{ 文本: `冲突 ${编号(1)}：我选 ${标签}`, 方式: "替换" }])
    })
  }

  test("FR-027：选中一条不影响另一条，未选中那条仍用固定提示句", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    const host = 挂清单({
      读文件: 文本读(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])),
    })
    await 等(() => 组内行号(host, "待处理").length === 2)
    选项元素(行(host, 编号(1)))[3]?.click()
    去会话按钮(host, 编号(1)).click()
    去会话按钮(host, 编号(2)).click()
    expect(收到).toEqual([
      { 文本: `冲突 ${编号(1)}：我选 ④ 非冲突（记误报）`, 方式: "替换" },
      { 文本: 提醒句(编号(2)), 方式: "替换" },
    ])
  })

  test("FR-027：已处理行点击 ⇒ 用原 resolution.choice 对应的 choice_label 预填", async () => {
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          已处理记录(1, {
            resolution: { choice: "非冲突", date: "2026-12-18", operator: "李警官", note: "误报" },
          }),
        ]),
      ),
    })
    await 等(() => 组内行号(host, "已处理").length === 1)
    去会话按钮(host, 编号(1)).click()
    expect(收到).toEqual([{ 文本: `冲突 ${编号(1)}：我选 ④ 非冲突（记误报）`, 方式: "替换" }])
  })

  test("FR-027：注入 去会话 替身 ⇒ 收到文本与 trim 后的 session_id；空白/null 传 null，默认通道不调用", async () => {
    const 替身收到: Array<{ 文本: string; sessionId: string | null | undefined }> = []
    const 默认收到: string[] = []
    订阅会话输入((文本) => 默认收到.push(文本))
    const host = 挂清单({
      读文件: 文本读(
        冲突文件([
          记录({ id: 编号(1), operation: 操作为("  ses-目标  ") }),
          记录({ id: 编号(2), operation: 操作为("   ") }),
          记录({ id: 编号(3), operation: 操作为(null) }),
        ]),
      ),
      去会话: (文本, sessionId) => 替身收到.push({ 文本, sessionId }),
    })
    await 等(() => 组内行号(host, "待处理").length === 3)
    去会话按钮(host, 编号(1)).click()
    去会话按钮(host, 编号(2)).click()
    去会话按钮(host, 编号(3)).click()
    expect(替身收到).toEqual([
      { 文本: 提醒句(编号(1)), sessionId: "ses-目标" },
      { 文本: 提醒句(编号(2)), sessionId: null },
      { 文本: 提醒句(编号(3)), sessionId: null },
    ])
    expect(默认收到).toEqual([])
  })
})

describe("冲突清单 · 创建去会话 工厂（FR-027 修复轮 1）", () => {
  const 会话键 = "c2VydmVy"
  const 会话页 = (id: string) => `/server/${会话键}/session/${id}`
  const 提醒句 = (id: string) =>
    `冲突 ${id}：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）`
  const 目标不可达提示 = "找不到目标会话，无法跳转"
  const 跳转失败提示 = "打开目标会话失败，请重试"
  const 歇 = () => new Promise((resolve) => setTimeout(resolve, 0))

  type 发送方式 = "追加" | "替换"
  type 发送结果 = { ok: true } | { ok: false; 原因: "没有会话" | "行数超限" }

  const 建工厂 = (
    输入: {
      当前路径?: string
      导航?: (路径: string) => void
      发送?: (文本: string, 方式: 发送方式) => 发送结果
      登记?: (文本: string, 目标会话: string, 取当前路径: () => string) => void
      提示?: (信息: string) => void
    } = {},
  ) => {
    let 当前 = 输入.当前路径 ?? "/"
    const 调用 = {
      发送: [] as Array<{ 文本: string; 方式: 发送方式 }>,
      登记: [] as Array<{ 文本: string; 目标会话: string; 取当前路径: () => string }>,
      导航: [] as string[],
      提示: [] as string[],
      事件: [] as string[],
    }
    const 去会话 = 创建去会话({
      取当前路径: () => 当前,
      导航: (路径) => {
        调用.导航.push(路径)
        调用.事件.push(`导航:${路径}`)
        输入.导航?.(路径)
      },
      发送: (文本, 方式) => {
        调用.发送.push({ 文本, 方式 })
        return 输入.发送 ? 输入.发送(文本, 方式) : { ok: true }
      },
      登记: (文本, 目标会话, 取当前路径) => {
        调用.登记.push({ 文本, 目标会话, 取当前路径 })
        调用.事件.push(`登记:${目标会话}`)
        输入.登记?.(文本, 目标会话, 取当前路径)
      },
      提示: (信息) => {
        调用.提示.push(信息)
        输入.提示?.(信息)
      },
    })
    return { ...调用, 去会话 }
  }

  test("FR-027：session_id 等于当前路由会话 ⇒ 直接「替换」发送，不导航不登记槽", () => {
    const f = 建工厂({ 当前路径: 会话页("ses-当前") })
    f.去会话(提醒句(编号(1)), "  ses-当前  ")
    expect(f.发送).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
    expect(f.导航).toEqual([])
    expect(f.登记).toEqual([])
    expect(f.提示).toEqual([])
  })

  for (const 值 of [null, undefined, "", "   "] as const) {
    test(`FR-027：session_id 为 ${JSON.stringify(值)} 视为未指定 ⇒ 留在当前路由会话直接「替换」`, () => {
      const f = 建工厂({ 当前路径: 会话页("ses-当前") })
      f.去会话(提醒句(编号(1)), 值)
      expect(f.发送).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
      expect(f.导航).toEqual([])
      expect(f.登记).toEqual([])
      expect(f.提示).toEqual([])
    })
  }

  test("FR-027：无目标且当前不在会话路由 ⇒ 直接「替换」发送，不导航不登记槽", () => {
    const f = 建工厂({ 当前路径: "/" })
    f.去会话(提醒句(编号(1)), null)
    expect(f.发送).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
    expect(f.导航).toEqual([])
    expect(f.登记).toEqual([])
    expect(f.提示).toEqual([])
  })

  for (const 原因 of ["没有会话", "行数超限"] as const) {
    test(`FR-027：同会话发送失败（${原因}）⇒ 提示发送失败文案，不丢 ok:false`, () => {
      const f = 建工厂({
        当前路径: 会话页("ses-当前"),
        发送: () => ({ ok: false, 原因 }),
      })
      f.去会话(提醒句(编号(1)), null)
      expect(f.提示).toEqual([发送失败提示(原因)])
      expect(f.导航).toEqual([])
      expect(f.登记).toEqual([])
    })
  }

  test("FR-027：目标不同且当前在会话路由 ⇒ 先导航到 会话路径，后登记绑定目标与路径解析器", () => {
    const f = 建工厂({ 当前路径: 会话页("ses-当前") })
    f.去会话(提醒句(编号(1)), "  ses-目标  ")
    expect(f.发送).toEqual([])
    expect(f.导航).toEqual([会话页("ses-目标")])
    expect(f.事件).toEqual([`导航:${会话页("ses-目标")}`, "登记:ses-目标"])
    expect(f.登记.length).toBe(1)
    expect(f.登记[0]?.文本).toBe(提醒句(编号(1)))
    expect(f.登记[0]?.目标会话).toBe("ses-目标")
    expect(typeof f.登记[0]?.取当前路径).toBe("function")
    expect(f.登记[0]?.取当前路径()).toBe(会话页("ses-当前"))
    expect(f.提示).toEqual([])
  })

  test("FR-027：当前不在会话路由但仍在 /server/<key> 下 ⇒ 用 sessionHref + requireServerKey 拼目标地址", () => {
    const f = 建工厂({ 当前路径: `/server/${会话键}/case` })
    f.去会话(提醒句(编号(1)), "ses-目标")
    expect(f.导航).toEqual([会话页("ses-目标")])
    expect(f.事件).toEqual([`导航:${会话页("ses-目标")}`, "登记:ses-目标"])
    expect(f.发送).toEqual([])
  })

  test("FR-027：非法的 server 段 ⇒ fail-closed 提示，不导航/不登记/不写当前会话", () => {
    const f = 建工厂({ 当前路径: "/server/!/case" })
    f.去会话(提醒句(编号(1)), "ses-目标")
    expect(f.提示).toEqual([目标不可达提示])
    expect(f.导航).toEqual([])
    expect(f.登记).toEqual([])
    expect(f.发送).toEqual([])
  })

  test("FR-027：明确目标但当前路径推导不出地址 ⇒ 提示、三通道 0、当前输入草稿不动", () => {
    const 草稿: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 草稿.push({ 文本, 方式 }))
    const 导航们: string[] = []
    const 登记们: unknown[] = []
    const 提示们: string[] = []
    const 去会话 = 创建去会话({
      取当前路径: () => "/",
      导航: (路径) => 导航们.push(路径),
      登记: (文本, 目标会话, 取当前路径) => 登记们.push({ 文本, 目标会话, 取当前路径 }),
      提示: (信息) => 提示们.push(信息),
    })
    去会话(提醒句(编号(1)), "ses-目标")
    expect(提示们).toEqual([目标不可达提示])
    expect(导航们).toEqual([])
    expect(登记们).toEqual([])
    expect(草稿).toEqual([])
  })

  test("FR-027：导航抛错 ⇒ fail-closed 提示，绝不登记槽也不写当前会话", () => {
    const f = 建工厂({
      当前路径: 会话页("ses-当前"),
      导航: () => {
        throw new Error("router exploded")
      },
    })
    f.去会话(提醒句(编号(1)), "ses-目标")
    expect(f.提示).toEqual([跳转失败提示])
    expect(f.登记).toEqual([])
    expect(f.发送).toEqual([])
  })

  test("FR-027：默认依赖跨会话 ⇒ 走真 登记待预填，导航后微任务以「替换」送达", async () => {
    let 当前 = 会话页("ses-当前")
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    const 去会话 = 创建去会话({
      取当前路径: () => 当前,
      导航: (路径) => {
        当前 = 路径
      },
      提示: (信息) => {
        throw new Error(`不该提示：${信息}`)
      },
    })
    去会话(提醒句(编号(1)), "ses-目标")
    expect(收到).toEqual([])
    expect(当前).toBe(会话页("ses-目标"))
    await 歇()
    expect(收到).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
  })

  test("FR-027：默认依赖跨会话 ⇒ 异步路由切换后仍以「替换」送达", async () => {
    let 当前 = 会话页("ses-当前")
    const 收到: Array<{ 文本: string; 方式: string }> = []
    订阅会话输入((文本, 方式) => 收到.push({ 文本, 方式 }))
    const 去会话 = 创建去会话({
      取当前路径: () => 当前,
      导航: (路径) => {
        setTimeout(() => {
          当前 = 路径
        }, 20)
      },
      提示: (信息) => {
        throw new Error(`不该提示：${信息}`)
      },
    })
    去会话(提醒句(编号(1)), "ses-目标")
    await 歇()
    expect(收到, "路由尚未切换 ⇒ 不写").toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(收到).toEqual([{ 文本: 提醒句(编号(1)), 方式: "替换" }])
  })

  test("FR-027：默认提示 ⇒ 无会话发送失败时走真 toast", async () => {
    挂(() => <ToastRegion v2={false} />)
    const 去会话 = 创建去会话({ 取当前路径: () => "/", 导航: () => {} })
    去会话(提醒句(编号(1)), null)
    await 等(() => (document.body.textContent ?? "").includes("先在右栏开一个会话"))
    expect(document.body.textContent).toContain("先在右栏开一个会话")
  })
})

describe("冲突清单 · 空态 / 读取失败 / 加载态（FR-046）", () => {
  test("FR-046：合法空文件（records: []）显示空状态，不显示「读取失败」", async () => {
    const host = 挂清单({ 读文件: 文本读(冲突文件([])) })
    await 等(() => host.querySelector("[data-slot='case-conflicts-empty']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflicts-error']") === null).toBe(true)
    expect(host.textContent?.includes("读取失败")).toBe(false)
    expect(host.querySelectorAll("[data-slot='case-conflict-item']").length).toBe(0)
  })

  test("FR-046：加载中不显示「读取失败」也不显示空状态", async () => {
    let 回包: ((内容: string) => void) | undefined
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        回包 = (内容) => resolve({ type: "text", content: 内容 })
      })
    const host = 挂清单({ 读文件 })
    await 等(() => 回包 !== undefined)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflicts-error']") === null).toBe(true)
    expect(host.querySelector("[data-slot='case-conflicts-empty']") === null).toBe(true)
    回包!(冲突文件([]))
    await 等(() => host.querySelector("[data-slot='case-conflicts-empty']") !== null)
  })

  test("FR-046：文件缺失（undefined）⇒ 读取失败，不显示空清单", async () => {
    const host = 挂清单({ 读文件: 文本读(undefined) })
    await 等(() => host.querySelector("[data-slot='case-conflicts-error']") !== null)
    expect(document.body.contains(host)).toBe(true)
    const 错误 = host.querySelector("[data-slot='case-conflicts-error']")!
    expect(错误.textContent).toBe("读取失败")
    expect(类集(错误)).toContain("text-v2-state-fg-danger")
    expect(host.querySelector("[data-slot='case-conflicts-empty']") === null).toBe(true)
    expect(host.querySelectorAll("[data-slot='case-conflict-item']").length).toBe(0)
  })

  test("FR-046：非法 JSON ⇒ 读取失败", async () => {
    const host = 挂清单({ 读文件: 文本读("{not json") })
    await 等(() => host.querySelector("[data-slot='case-conflicts-error']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflicts-error']")!.textContent).toBe("读取失败")
    expect(host.querySelector("[data-slot='case-conflicts-empty']") === null).toBe(true)
  })

  test("FR-046：结构/版本损坏 ⇒ 读取失败，不展示部分记录", async () => {
    const host = 挂清单({
      读文件: 文本读(JSON.stringify({ version: 2, project: "case-001", records: [记录({ id: 编号(1) })] })),
    })
    await 等(() => host.querySelector("[data-slot='case-conflicts-error']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflicts-error']")!.textContent).toBe("读取失败")
    expect(host.querySelectorAll("[data-slot='case-conflict-item']").length).toBe(0)
  })
})

describe("冲突清单 · 竞态、项目切换与提醒独立（FR-045、FR-048）", () => {
  test("FR-045：切换项目时旧项目迟到回包不覆盖新项目，且读取的是 .conflicts.json", async () => {
    const [项目, set项目] = createSignal("项目-旧")
    const 收到路径: string[] = []
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = (path) => {
      收到路径.push(path)
      return new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    }
    const host = 挂(() => (
      <Conflicts projectId={项目()} 读文件={读文件} />
    ))
    await 等(() => 待回.length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(收到路径).toEqual([".conflicts.json"])

    set项目("项目-新")
    await 等(() => 待回.length === 2)

    待回[1]?.(冲突文件([记录({ id: 编号(2) })]))
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(组内行号(host, "待处理")).toEqual([编号(2)])

    待回[0]?.(冲突文件([记录({ id: 编号(1) })]))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(组内行号(host, "待处理")).toEqual([编号(2)])
  })

  test("FR-048：冲突清单不混入提醒记录/空态，不依赖提醒 API", async () => {
    const host = 挂清单({
      读文件: 文本读(冲突文件([记录({ id: 编号(1) })])),
    })
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='alert-row']") === null).toBe(true)
    expect(host.querySelector("[data-slot='alerts-empty']") === null).toBe(true)
    expect(host.textContent?.includes("没有提醒")).toBe(false)
    expect(host.querySelector("[data-component='alerts']") === null).toBe(true)
  })
})

describe("冲突清单 · 变化重读、焦点兜底与竞态作废（FR-045、FR-047、FR-048）", () => {
  test("FR-047：模块级冲突变更信号触发重读，模拟裁决写盘后记录移到已处理组", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })]))
    const host = 挂清单({ 读文件 })
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([已处理记录(1, { resolution: { choice: "以新为准", date: "2026-12-16", operator: "张警官", note: "" } }), 记录({ id: 编号(2) })])
    记冲突文件变化(".conflicts.json")
    await 等(() => 组内行号(host, "待处理").length === 1 && 组内行号(host, "已处理").length === 1)
    expect(状态.次数).toBe(2)
    expect(组内行号(host, "待处理")).toEqual([编号(2)])
    expect(组内行号(host, "已处理")).toEqual([编号(1)])
    expect(行(host, 编号(1)).querySelector("[data-slot='case-conflict-resolution-choice']")!.textContent).toBe("以新为准")
  })

  test("FR-047：窗口 focus 触发重读，清单记录更新", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const host = 挂清单({ 读文件 })
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    window.dispatchEvent(new Event("focus"))
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(状态.次数).toBe(2)
    expect(组内行号(host, "待处理")).toEqual([编号(1), 编号(2)])
  })

  test("FR-047：visibilitychange 变为可见时重读；保持隐藏不重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const host = 挂清单({ 读文件 })
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    设可见性("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(状态.次数).toBe(1)
    expect(组内行号(host, "待处理")).toEqual([编号(1)])

    设可见性("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(状态.次数).toBe(2)
  })

  test("FR-045：重读时旧回包晚到不覆盖新回包", async () => {
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    const host = 挂清单({ 读文件 })
    await 等(() => 待回.length === 1)
    expect(document.body.contains(host)).toBe(true)

    记冲突文件变化(".conflicts.json")
    await 等(() => 待回.length === 2)
    待回[1](冲突文件([记录({ id: 编号(2) })]))
    await 等(() => 组内行号(host, "待处理").length === 1)

    待回[0](冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(3) })]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(组内行号(host, "待处理")).toEqual([编号(2)])
  })

  test("FR-045/FR-047：卸载后移除信号与窗口/可见性监听，不再重读", async () => {
    const 账 = 监听窗口记账()
    try {
      const { 读文件, 状态 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
      const { host, dispose } = 挂可卸(() => <Conflicts projectId="case-001" 读文件={读文件} />)
      await 等(() => 状态.次数 === 1)
      expect(document.body.contains(host)).toBe(true)
      expect(账.活跃()).toEqual({ 焦点: 1, 可见: 1 })

      dispose()
      await 等(() => 账.活跃().焦点 === 0 && 账.活跃().可见 === 0)
      window.dispatchEvent(new Event("focus"))
      设可见性("visible")
      document.dispatchEvent(new Event("visibilitychange"))
      记冲突文件变化(".conflicts.json")
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(状态.次数).toBe(1)
    } finally {
      账.还原()
    }
  })

  test("FR-048：信号/焦点/可见性重读不调用提醒 API", async () => {
    const 原fetch = globalThis.fetch
    const 请求们: string[] = []
    globalThis.fetch = (async (...参数: Parameters<typeof fetch>) => {
      const [输入] = 参数
      请求们.push(typeof 输入 === "string" ? 输入 : 输入 instanceof URL ? 输入.toString() : 输入.url)
      return 原fetch(...参数)
    }) as typeof fetch
    try {
      const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
      const host = 挂清单({ 读文件 })
      await 等(() => 组内行号(host, "待处理").length === 1)
      expect(document.body.contains(host)).toBe(true)

      状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
      记冲突文件变化(".conflicts.json")
      window.dispatchEvent(new Event("focus"))
      设可见性("visible")
      document.dispatchEvent(new Event("visibilitychange"))
      await 等(() => 组内行号(host, "待处理").length === 2)
      expect(请求们.filter((地址) => 地址.includes("/alerts"))).toEqual([])
      expect(请求们).toEqual([])
    } finally {
      globalThis.fetch = 原fetch
    }
  })
})

describe("冲突清单 · 不妨碍当前流程（FR-028）", () => {
  test("FR-028：展示与选择冲突项不调用 alert/confirm/prompt 弹窗打断", async () => {
    const 计数 = { alert: 0, confirm: 0, prompt: 0 }
    const 原告警 = window.alert
    const 原确认 = window.confirm
    const 原输入 = window.prompt
    window.alert = ((..._参数: Parameters<typeof window.alert>) => {
      计数.alert += 1
    }) as typeof window.alert
    window.confirm = ((..._参数: Parameters<typeof window.confirm>) => {
      计数.confirm += 1
      return true
    }) as typeof window.confirm
    window.prompt = ((..._参数: Parameters<typeof window.prompt>) => {
      计数.prompt += 1
      return null
    }) as typeof window.prompt
    try {
      const host = 挂清单({ 读文件: 文本读(冲突文件([记录({ id: 编号(1) })])) })
      await 等(() => 组内行号(host, "待处理").length === 1)
      expect(document.body.contains(host)).toBe(true)
      选项元素(行(host, 编号(1)))[0]?.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(计数).toEqual({ alert: 0, confirm: 0, prompt: 0 })
      expect(选项元素(行(host, 编号(1))).map((按钮) => 按钮.getAttribute("data-selected"))).toEqual([
        "true",
        "false",
        "false",
        "false",
      ])
    } finally {
      window.alert = 原告警
      window.confirm = 原确认
      window.prompt = 原输入
    }
  })
})
