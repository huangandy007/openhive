import { afterEach, describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import type { 内核技能 } from "@/ai-assets/enable-api"
import type { LoadFileContent } from "@/center/file-content"
import { ConflictEntry, 冲突段已启用 } from "./conflict-entry"
import { CaseAlertEntryConnected } from "./case-alert-entry-connected"
import type { CaseAlertsApi, 提醒行 } from "./case-alerts-api"
import { CenterTabsProvider } from "@/center/tab-context"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import { setCurrentProject } from "./current-project"
import { 记冲突文件变化, type 冲突记录 } from "./conflict-file"

/**
 * 横带冲突入口组件测试（026 T014）。
 * 口径：`contracts/conflict-ui.md` §2–§3。
 *
 * 纪律：节点「不存在」用布尔比较并先立 host 在文档里（`#013-12` / `#005-01`）；
 * className 先切类名集合再判（`#006-22`）；零结果显示先等回包落地再断言（`#005-47`）；
 * mount 记账、`afterEach` 先卸载再清 body（`#005-03`）。
 */

const 挂载清理: Array<() => void> = []
afterEach(() => {
  while (挂载清理.length > 0) 挂载清理.pop()!()
  setCurrentProject(undefined)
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

async function 等(条件: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("等超时：条件始终没成立")
}

async function 悬停详情(host: HTMLElement) {
  const 触发器 = host.querySelector('[data-component="tooltip-v2-trigger"]')
  expect(触发器 === null).toBe(false)
  触发器!.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }))
  // TooltipV2 的 openDelay 是 400ms。
  await new Promise<void>((resolve) => setTimeout(resolve, 500))
  return document.querySelector<HTMLElement>('[data-component="tooltip-v2"]')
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
    evidence: ["Z-017"],
    discovered_at: "2026-12-15T10:30:00+08:00",
    operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
    fingerprint: `sha256:${"a".repeat(64)}`,
    resolution: null,
    ...覆盖,
  }) as 冲突记录

const 待核实记录 = (n: number): 冲突记录 =>
  记录({
    id: 编号(n),
    status: "待核实",
    resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "甲民警", note: "" },
  })

const 冲突文件 = (records: unknown[]): string =>
  JSON.stringify({ version: 1, project: "case-001", records })

const 文本读 = (内容: string | undefined): LoadFileContent => async () =>
  内容 === undefined ? undefined : { type: "text", content: 内容 }

const 挂冲突 = (输入: {
  projectId?: () => string | undefined
  enabled?: () => boolean
  读文件?: LoadFileContent
  onOpen?: () => void
}) =>
  挂(() => (
    <ConflictEntry
      projectId={输入.projectId ?? (() => "case-001")}
      enabled={输入.enabled ?? (() => true)}
      读文件={输入.读文件}
      onOpen={输入.onOpen ?? (() => {})}
    />
  ))

describe("冲突段已启用 · 技能启用门控（FR-045）", () => {
  const 技能 = (name: string): 内核技能 => ({ name, location: `skills/${name}/SKILL.md` })
  const 状态 = (skills: readonly 内核技能[] | undefined) => ({ skills: () => skills })

  test("FR-045：enablement 缺失 ⇒ fail-closed 不启用", () => {
    expect(冲突段已启用(undefined)).toBe(false)
  })

  test("FR-045：skills() 为 undefined（未加载/未读到）⇒ fail-closed 不启用", () => {
    expect(冲突段已启用({ skills: () => undefined })).toBe(false)
  })

  test("FR-045：skills() 为空或只含其他技能 ⇒ 不启用", () => {
    expect(冲突段已启用(状态([]))).toBe(false)
    expect(冲突段已启用(状态([技能("资金分析"), 技能("话单分析")]))).toBe(false)
  })

  test("FR-045：只认 name 精确匹配（assetName 不算）", () => {
    expect(冲突段已启用(状态([{ name: "其他技能", location: "x", assetName: "专案内勤" }]))).toBe(false)
  })

  test("FR-045：含 专案内勤 ⇒ 启用", () => {
    expect(冲突段已启用(状态([技能("专案内勤")]))).toBe(true)
  })

  test("FR-045：含 个人业务知识库 ⇒ 启用", () => {
    expect(冲突段已启用(状态([技能("个人业务知识库")]))).toBe(true)
  })
})

describe("ConflictEntry · 门控与无项目（FR-045）", () => {
  test("FR-045：enabled 为假 ⇒ 不渲染且不读取 .conflicts.json", async () => {
    let 读次数 = 0
    const 读文件: LoadFileContent = async () => {
      读次数 += 1
      return { type: "text", content: 冲突文件([记录()]) }
    }
    const host = 挂冲突({ enabled: () => false, 读文件 })
    await new Promise((r) => setTimeout(r, 20))
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
    expect(读次数).toBe(0)
  })

  test("FR-045：无 projectId ⇒ 不渲染且不读取 .conflicts.json", async () => {
    let 读次数 = 0
    const 读文件: LoadFileContent = async () => {
      读次数 += 1
      return { type: "text", content: 冲突文件([记录()]) }
    }
    const host = 挂冲突({ projectId: () => undefined, 读文件 })
    await new Promise((r) => setTimeout(r, 20))
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
    expect(读次数).toBe(0)
  })

  test("FR-045：门控由假变真 ⇒ 才读取并渲染", async () => {
    const [启用, set启用] = createSignal(false)
    let 读次数 = 0
    const 读文件: LoadFileContent = async () => {
      读次数 += 1
      return { type: "text", content: 冲突文件([记录()]) }
    }
    const host = 挂冲突({ enabled: 启用, 读文件 })
    await new Promise((r) => setTimeout(r, 20))
    expect(document.body.contains(host)).toBe(true)
    expect(读次数).toBe(0)
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    set启用(true)
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(读次数).toBe(1)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：1")
  })
})

describe("ConflictEntry · 四态与计数（FR-025、FR-046）", () => {
  test("FR-025：读取中不渲染；读完后合法 0 条显示「冲突提示：0」", async () => {
    let 回包: ((内容: string) => void) | undefined
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        回包 = (内容) => resolve({ type: "text", content: 内容 })
      })
    const host = 挂冲突({ 读文件 })
    await 等(() => 回包 !== undefined)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
    expect(host.textContent?.includes("冲突提示")).toBe(false)
    expect(host.textContent?.includes("读取失败")).toBe(false)
    回包!(冲突文件([]))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：0")
  })

  test("FR-025：仅待核实/建议复核/重复 ⇒ 计数 0，显示「冲突提示：0」", async () => {
    let 回包: ((内容: string) => void) | undefined
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        回包 = (内容) => resolve({ type: "text", content: 内容 })
      })
    const host = 挂冲突({ 读文件 })
    await 等(() => 回包 !== undefined)
    expect(document.body.contains(host)).toBe(true)
    回包!(
      冲突文件([
        待核实记录(1),
        待核实记录(2),
        记录({ id: 编号(3), confidence: "建议复核" }),
        记录({ id: 编号(4), type: "重复", confidence: "重复" }),
      ]),
    )
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：0")
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.getAttribute("data-conflict-count")).toBe("0")
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
  })

  test("FR-025/FR-046：合法空文件（records: []）⇒ 显示「冲突提示：0」，不是读取失败", async () => {
    let 回包: ((内容: string) => void) | undefined
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        回包 = (内容) => resolve({ type: "text", content: 内容 })
      })
    const host = 挂冲突({ 读文件 })
    await 等(() => 回包 !== undefined)
    回包!(冲突文件([]))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：0")
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.getAttribute("data-conflict-count")).toBe("0")
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
    expect(host.textContent?.includes("读取失败")).toBe(false)
  })

  test("FR-025：3 条待处理+须处理 计入，待核实/建议复核/重复不混入 ⇒ 冲突提示：3", async () => {
    let 回包: ((内容: string) => void) | undefined
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        回包 = (内容) => resolve({ type: "text", content: 内容 })
      })
    const host = 挂冲突({ 读文件 })
    await 等(() => 回包 !== undefined)
    回包!(
      冲突文件([
        记录({ id: 编号(1) }),
        记录({ id: 编号(2) }),
        记录({ id: 编号(3) }),
        待核实记录(4),
        待核实记录(5),
        记录({ id: 编号(6), confidence: "建议复核" }),
        记录({ id: 编号(7), type: "重复", confidence: "重复" }),
      ]),
    )
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(document.body.contains(host)).toBe(true)
    const 入口 = host.querySelector<HTMLButtonElement>("[data-slot='case-conflict-entry']")!
    expect(入口.tagName).toBe("BUTTON")
    expect(入口.getAttribute("data-conflict-count")).toBe("3")
    expect(入口.textContent).toBe("冲突提示：3")
    expect(类集(入口)).toContain("text-[12px]")
    expect(类集(入口)).toContain("min-w-0")
    expect(类集(入口)).toContain("flex-1")
    expect(类集(入口)).toContain("basis-0")
    expect(类集(入口)).toContain("justify-center")
    expect(类集(入口)).toContain("hover:bg-v2-overlay-simple-overlay-hover")
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
    expect(host.textContent?.includes("读取失败")).toBe(false)
  })

  test("悬停详情卡：有冲突时显示待处理数量与「仅统计须处理」说明", async () => {
    const host = 挂冲突({
      读文件: 文本读(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])),
    })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    const 卡 = await 悬停详情(host)
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("待处理冲突 2 条（仅统计须处理）")).toBe(true)
    expect(文案.includes("点击打开冲突清单")).toBe(true)
  })

  test("键盘聚焦详情卡：焦点进入按钮同样显示待处理数量与点击提示", async () => {
    const host = 挂冲突({
      读文件: 文本读(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])),
    })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    const 按钮 = host.querySelector<HTMLElement>("[data-slot='case-conflict-entry']")!
    按钮.focus()
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
    const 卡 = document.querySelector<HTMLElement>('[data-component="tooltip-v2"]')
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("待处理冲突 2 条（仅统计须处理）")).toBe(true)
  })
})

describe("ConflictEntry · 读取失败态（FR-046）", () => {
  const 断言读取失败 = async (读文件: LoadFileContent) => {
    const host = 挂冲突({ 读文件 })
    await 等(() => host.querySelector("[data-slot='case-conflict-error']") !== null)
    expect(document.body.contains(host)).toBe(true)
    const 错误 = host.querySelector("[data-slot='case-conflict-error']")!
    expect(错误.textContent).toBe("冲突提示：失败")
    expect(错误.tagName).toBe("BUTTON")
    expect(类集(错误)).toContain("text-v2-state-fg-danger")
    expect(类集(错误)).toContain("text-[12px]")
    expect(类集(错误)).toContain("min-w-0")
    expect(类集(错误)).toContain("flex-1")
    expect(类集(错误)).toContain("basis-0")
    expect(类集(错误)).toContain("justify-center")
    expect(类集(错误)).toContain("cursor-pointer")
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    expect(/\b0\b/.test(host.textContent ?? "")).toBe(false)
    return host
  }

  test("FR-046：文件缺失（undefined）⇒ 读取失败，不显示 0", async () => {
    let 读次数 = 0
    await 断言读取失败(async () => {
      读次数 += 1
      return undefined
    })
    expect(读次数).toBe(1)
  })

  test("FR-046：读回 binary（非 text）⇒ 读取失败", async () => {
    await 断言读取失败(async () => ({ type: "binary", content: "AAAA" }))
  })

  test("FR-046：非法 JSON ⇒ 读取失败", async () => {
    await 断言读取失败(文本读("{不是合法 JSON"))
  })

  test("FR-046：版本不支持/结构损坏 ⇒ 读取失败", async () => {
    await 断言读取失败(文本读(JSON.stringify({ version: 2, project: "case-001", records: [] })))
  })

  test("FR-046：读文件抛错 ⇒ 读取失败，不留未处理拒绝", async () => {
    await 断言读取失败(async () => {
      throw new Error("网络断了")
    })
  })

  test("FR-046：错误态仍可点击进入冲突区（点击触发一次 onOpen）", async () => {
    let 点击 = 0
    const host = 挂冲突({ 读文件: 文本读(undefined), onOpen: () => (点击 += 1) })
    await 等(() => host.querySelector("[data-slot='case-conflict-error']") !== null)
    const 错误 = host.querySelector<HTMLElement>("[data-slot='case-conflict-error']")!
    expect(错误.tagName).toBe("BUTTON")
    错误.click()
    expect(点击).toBe(1)
  })

  test("悬停详情卡：读取失败时说明文件缺失或损坏，并提示可打开冲突清单", async () => {
    const host = 挂冲突({ 读文件: 文本读(undefined) })
    await 等(() => host.querySelector("[data-slot='case-conflict-error']") !== null)
    const 卡 = await 悬停详情(host)
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("冲突记录读取失败：文件缺失或损坏")).toBe(true)
    expect(文案.includes("点击打开冲突清单查看")).toBe(true)
  })
})

describe("ConflictEntry · 点击与竞态（FR-026、FR-045）", () => {
  test("FR-026：点击「冲突提示 N」只回调一次 onOpen", async () => {
    let 次数 = 0
    const host = 挂冲突({
      读文件: 文本读(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])),
      onOpen: () => (次数 += 1),
    })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    const 入口 = host.querySelector<HTMLElement>("[data-slot='case-conflict-entry']")!
    expect(入口.textContent).toBe("冲突提示：2")
    入口.click()
    expect(次数).toBe(1)
  })

  test("FR-045：切换项目时旧项目迟到回包不覆盖新项目", async () => {
    const [项目, set项目] = createSignal<string | undefined>("项目-旧")
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    const host = 挂(() => (
      <ConflictEntry projectId={项目} enabled={() => true} 读文件={读文件} onOpen={() => {}} />
    ))
    await 等(() => 待回.length === 1)
    expect(document.body.contains(host)).toBe(true)
    set项目("项目-新")
    await 等(() => 待回.length === 2)
    // 换项目后、新回包落地前，旧项目的数字不应继续挂着。
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)

    待回[1](冲突文件([记录({ id: 编号(1) })]))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.getAttribute("data-conflict-count")).toBe("1")

    待回[0](
      冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) }), 记录({ id: 编号(3) })]),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.getAttribute("data-conflict-count")).toBe("1")
  })

  test("FR-045：读盘途中门控变假 ⇒ 迟到回包不显示", async () => {
    const [启用, set启用] = createSignal(true)
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    const host = 挂冲突({ enabled: 启用, 读文件 })
    await 等(() => 待回.length === 1)
    expect(document.body.contains(host)).toBe(true)
    set启用(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    待回[0](冲突文件([记录({ id: 编号(1) })]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
  })
})

describe("ConflictEntry · 变化重读、焦点兜底与竞态作废（FR-045、FR-047）", () => {
  test("FR-047：模块级冲突变更信号触发重读，横带数字更新", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const host = 挂冲突({ 读文件 })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "1")
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) }), 记录({ id: 编号(3) })])
    记冲突文件变化(".conflicts.json")
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "3")
    expect(读文件 !== undefined).toBe(true)
    expect(状态.次数).toBe(2)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：3")
  })

  test("FR-047：模拟裁决写盘（待处理→已处理、计数变化）后信号触发 ⇒ 横带数字随之更新", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })]))
    const host = 挂冲突({ 读文件 })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "2")
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([
      记录({
        id: 编号(1),
        status: "已处理",
        resolution: { choice: "以新为准", date: "2026-12-16", operator: "张警官", note: "" },
      }),
      记录({ id: 编号(2) }),
    ])
    记冲突文件变化(".conflicts.json")
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "1")
    expect(状态.次数).toBe(2)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：1")
  })

  test("FR-047：窗口 focus 触发重读，横带数字更新", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const host = 挂冲突({ 读文件 })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "1")
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    window.dispatchEvent(new Event("focus"))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "2")
    expect(状态.次数).toBe(2)
  })

  test("FR-047：visibilitychange 变为可见时重读；保持隐藏不重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const host = 挂冲突({ 读文件 })
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "1")
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    设可见性("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(状态.次数).toBe(1)
    expect(host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count")).toBe("1")

    设可见性("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "2")
    expect(状态.次数).toBe(2)
  })

  test("FR-045：重读时旧回包晚到不覆盖新回包", async () => {
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    const host = 挂冲突({ 读文件 })
    await 等(() => 待回.length === 1)
    expect(document.body.contains(host)).toBe(true)

    记冲突文件变化(".conflicts.json")
    await 等(() => 待回.length === 2)
    待回[1](冲突文件([记录({ id: 编号(1) })]))
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") === "1")

    待回[0](冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) }), 记录({ id: 编号(3) })]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.getAttribute("data-conflict-count")).toBe("1")
  })

  test("FR-045/FR-047：卸载后移除信号与窗口/可见性监听，不再重读", async () => {
    const 账 = 监听窗口记账()
    try {
      const { 读文件, 状态 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
      const { host, dispose } = 挂可卸(() => (
        <ConflictEntry projectId={() => "case-001"} enabled={() => true} 读文件={读文件} onOpen={() => {}} />
      ))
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
})

describe("横带冲突提示段（FR-024）", () => {
  test("FR-024：复用现有提醒横带同位置并列显示「新提醒 N 条」与「冲突提示 N」", async () => {
    const 未读: 提醒行 = {
      id: "al-1",
      rule_id: "资金对称",
      标题: "张三 短期资金进出高度对称",
      内容: "出 2 笔、入 2 笔",
      事实: null,
      created_at: 1,
      read_at: null,
      handled_at: null,
    }
    const api: CaseAlertsApi = {
      list: async () => ({ kind: "ok", value: [未读] }),
      refresh: async () => ({ kind: "ok", value: { 新建: 1, 提醒: [未读] } }),
      markRead: async () => ({ kind: "ok", value: { 已读: 1 } }),
    }
    const enablement: Pick<ProjectEnablement, "skills"> = {
      skills: () => [{ name: "专案内勤", location: "skills/专案内勤/SKILL.md" }],
    }
    setCurrentProject({ id: "case-001", name: "横带项目" })
    const host = 挂(() => (
      <CenterTabsProvider initialModule="project">
        <CaseAlertEntryConnected
          api={api}
          enablement={enablement}
          读文件={文本读(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })]))}
        />
      </CenterTabsProvider>
    ))
    await 等(
      () =>
        host.querySelector("[data-slot='case-alert-count']") !== null &&
        host.querySelector("[data-slot='case-conflict-entry']") !== null,
    )
    expect(document.body.contains(host)).toBe(true)
    const 提醒 = host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!
    const 冲突 = host.querySelector<HTMLElement>("[data-slot='case-conflict-entry']")!
    expect(提醒.tagName).toBe("BUTTON")
    expect(冲突.tagName).toBe("BUTTON")
    expect(提醒.textContent).toBe("案件提醒：1")
    expect(冲突.textContent).toBe("冲突提示：2")
    const 提醒壳 = 提醒.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    const 冲突壳 = 冲突.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    expect(提醒壳 !== null).toBe(true)
    expect(冲突壳 !== null).toBe(true)
    expect(提醒壳!.parentElement === 冲突壳!.parentElement).toBe(true)
    const 容器 = 提醒壳!.parentElement!
    expect(类集(容器).includes("flex")).toBe(true)
    expect(类集(容器).includes("border-b")).toBe(true)
    expect(类集(容器).includes("px-3")).toBe(true)
    expect(类集(容器).includes("py-1")).toBe(true)
    expect(类集(提醒).includes("border-b")).toBe(false)
    expect(类集(冲突).includes("border-b")).toBe(false)
    expect(类集(提醒壳).includes("flex-1")).toBe(true)
    expect(类集(提醒壳).includes("basis-0")).toBe(true)
    expect(类集(冲突壳).includes("flex-1")).toBe(true)
    expect(类集(冲突壳).includes("basis-0")).toBe(true)
    expect(类集(提醒).includes("flex-1")).toBe(true)
    expect(类集(提醒).includes("basis-0")).toBe(true)
    expect(类集(冲突).includes("flex-1")).toBe(true)
    expect(类集(冲突).includes("basis-0")).toBe(true)
  })
})
