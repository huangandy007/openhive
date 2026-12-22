import { afterEach, describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import type { ProjectEnablement } from "@/ai-assets/enable-state"
import type { LoadFileContent } from "@/center/file-content"
import { CenterTabsProvider, useCenterTabs, type CenterTabs } from "@/center/tab-context"
import { CaseAlertEntry } from "./case-alert-entry"
import { CaseAlertEntryConnected } from "./case-alert-entry-connected"
import type { CaseAlertsApi, 提醒行 } from "./case-alerts-api"
import { setCurrentProject } from "./current-project"

async function 等(条件: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("等超时：条件始终没成立")
}

async function 悬停详情(宿主: HTMLElement) {
  const 触发器 = 宿主.querySelector('[data-component="tooltip-v2-trigger"]')
  expect(触发器 === null).toBe(false)
  触发器!.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }))
  // TooltipV2 的 openDelay 是 400ms。
  await new Promise<void>((resolve) => setTimeout(resolve, 500))
  return document.querySelector<HTMLElement>('[data-component="tooltip-v2"]')
}
const 挂载清理: Array<() => void> = []
function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const dispose = render(element, host)
  挂载清理.push(() => {
    dispose()
    host.remove()
  })
  return host
}
afterEach(() => {
  // `#005-03`：先卸载再清 body，避免订阅/异步链在 body 被清后还活着。
  while (挂载清理.length > 0) 挂载清理.pop()!()
  setCurrentProject(undefined)
  document.body.innerHTML = ""
})

const 类集 = (元素: Element | null | undefined): string[] => {
  const 类串 = 元素?.getAttribute("class") ?? ""
  return 类串.split(/\s+/).filter(Boolean)
}

const 技能 = (name: string) => ({ name, location: `skills/${name}/SKILL.md` })
const 启用 = (skills: readonly ReturnType<typeof 技能>[] | undefined): Pick<ProjectEnablement, "skills"> => ({
  skills: () => skills,
})

const 冲突编号 = (n: number): string => `cf-${n.toString(16).padStart(16, "0")}`
const 冲突记录行 = (n: number, 覆盖: Record<string, unknown> = {}) => ({
  id: 冲突编号(n),
  key: `person:P00${n}|状态|台账/人员台账.md#P00${n}|P00${n} 状态=嫌疑人|张三（P00${n}）不涉案`,
  status: "待处理",
  type: "结论矛盾",
  confidence: "须处理",
  new_side: { path: "研判/人员研判报告.md", location: "结论", quote: `张三（P00${n}）不涉案` },
  old_side: { path: "台账/人员台账.md", location: `P00${n}`, quote: `P00${n} 状态=嫌疑人` },
  evidence: ["Z-017"],
  discovered_at: "2026-12-15T10:30:00+08:00",
  operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
  fingerprint: `sha256:${"a".repeat(64)}`,
  resolution: null,
  ...覆盖,
})
const 冲突内容 = (项目: string, records: unknown[]): string => JSON.stringify({ version: 1, project: 项目, records })
const 文本读 = (内容: string | undefined): LoadFileContent => async () =>
  内容 === undefined ? undefined : { type: "text", content: 内容 }

function 挂横带(输入: {
  项目: string
  api?: CaseAlertsApi
  读文件?: LoadFileContent
  enablement?: Pick<ProjectEnablement, "skills">
  嵌入?: boolean
}): { host: HTMLElement; 取tabs: () => CenterTabs } {
  setCurrentProject({ id: 输入.项目, name: "组合测试项目" })
  const host = document.createElement("div")
  document.body.appendChild(host)
  let tabsRef: CenterTabs | undefined
  const 探针 = () => {
    tabsRef = useCenterTabs()
    return null
  }
  const dispose = render(
    () => (
      <CenterTabsProvider initialModule="project">
        <CaseAlertEntryConnected
          api={输入.api ?? 假api()}
          读文件={输入.读文件}
          enablement={输入.enablement}
          嵌入={输入.嵌入}
        />
        <探针 />
      </CenterTabsProvider>
    ),
    host,
  )
  挂载清理.push(() => {
    dispose()
    host.remove()
  })
  return { host, 取tabs: () => tabsRef! }
}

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

function 假api(over: Partial<CaseAlertsApi> = {}): CaseAlertsApi {
  return {
    list: async () => ({ kind: "ok", value: [未读] }),
    refresh: async () => ({ kind: "ok", value: { 新建: 1, 提醒: [未读] } }),
    markRead: async () => ({ kind: "ok", value: { 已读: 1 } }),
    ...over,
  }
}

describe("右栏提醒入口", () => {
  test("挂载即先比对（refresh），并用它自己的回包渲染「新提醒 1 条」", async () => {
    let 刷新 = 0
    let 列表 = 0
    const api = 假api({
      refresh: async () => {
        刷新 += 1
        return { kind: "ok", value: { 新建: 1, 提醒: [未读] } }
      },
      list: async () => {
        列表 += 1
        return { kind: "ok", value: [] }
      },
    })
    const host = mount(() => <CaseAlertEntry projectId={() => "提醒-首次"} api={api} onOpen={() => {}} />)
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    expect(刷新).toBe(1)
    expect(列表).toBe(0)
    expect(host.querySelector("[data-slot='case-alert-count']")!.textContent).toContain("新提醒 1 条")
    expect(host.querySelector("[data-slot='case-alert-entry']")!.getAttribute("data-unread")).toBe("1")
  })

  test("全部已读 ⇒ 说「没有新提醒」，入口仍在（还能点进清单看历史）", async () => {
    // ⚠️ 不能等 `data-unread === "0"` 或「没有新提醒」：**初始渲染**（回包还没回来）就已经满足，
    // 用例会在回包落地前就绿。这里先等替身打出「可回包」标记，再用一个**宏任务**让消费方的
    // `.then`（微任务）先跑完，之后才断言最终文案。
    let 回包: (() => void) | undefined
    const api = 假api({
      refresh: () =>
        new Promise((resolve) => {
          回包 = () => resolve({ kind: "ok", value: { 新建: 0, 提醒: [{ ...未读, read_at: 2 }] } })
        }),
    })
    const host = mount(() => <CaseAlertEntry projectId={() => "提醒-全读"} api={api} onOpen={() => {}} />)
    await 等(() => 回包 !== undefined)
    回包!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-alert-entry']")!.getAttribute("data-unread")).toBe("0")
    expect(host.textContent).toContain("没有新提醒")
    expect(host.querySelector("[data-slot='case-alert-count']") === null).toBe(true)
  })

  test("比对回 error ⇒ 只说「读取失败」，不退回 list 的旧结果", async () => {
    let 列表 = 0
    const api = 假api({
      refresh: async () => ({ kind: "error", message: "不是该项目成员" }),
      list: async () => {
        列表 += 1
        return { kind: "ok", value: [未读] }
      },
    })
    const host = mount(() => <CaseAlertEntry projectId={() => "提醒-错误"} api={api} onOpen={() => {}} />)
    await 等(() => host.querySelector("[data-slot='case-alert-error']") !== null)
    expect(host.textContent).toContain("读取失败")
    expect(host.textContent).not.toContain("没有新提醒")
    expect(host.textContent).not.toContain("新提醒 1 条")
    expect(列表).toBe(0)
    expect(host.querySelector("[data-slot='case-alert-entry']")!.getAttribute("data-unread")).toBe("0")
  })

  test("注入的 api 抛 ⇒ 收成「读取失败」，不留 unhandled rejection", async () => {
    const host = mount(() => (
      <CaseAlertEntry
        projectId={() => "提醒-抛"}
        api={假api({
          refresh: async () => {
            throw new Error("网络断了")
          },
        })}
        onOpen={() => {}}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-error']") !== null)
    expect(host.textContent).toContain("读取失败")
    expect(host.textContent).not.toContain("没有新提醒")
  })

  test("点入口回调 onOpen", async () => {
    let 次数 = 0
    const host = mount(() => (
      <CaseAlertEntry projectId={() => "提醒-点击"} api={假api()} onOpen={() => (次数 += 1)} />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!.click()
    expect(次数).toBe(1)
  })

  test("没有项目 ⇒ 一句「未选择项目」，一次请求都不发", () => {
    let 刷新 = 0
    let 列表 = 0
    const host = mount(() => (
      <CaseAlertEntry
        projectId={() => undefined}
        api={假api({
          refresh: async () => {
            刷新 += 1
            return { kind: "ok", value: { 新建: 0, 提醒: [] } }
          },
          list: async () => {
            列表 += 1
            return { kind: "ok", value: [] }
          },
        })}
        onOpen={() => {}}
      />
    ))
    expect(host.textContent).toContain("未选择项目")
    expect(刷新).toBe(0)
    expect(列表).toBe(0)
  })

  test("同一项目二次挂载不再打 refresh：同一会话只比对一次，改读清单", async () => {
    let 刷新 = 0
    let 列表 = 0
    const api = 假api({
      refresh: async () => {
        刷新 += 1
        return { kind: "ok", value: { 新建: 1, 提醒: [未读] } }
      },
      list: async () => {
        列表 += 1
        return { kind: "ok", value: [未读] }
      },
    })
    const 项目 = "提醒-二次"

    const 首屏 = document.createElement("div")
    document.body.appendChild(首屏)
    const 卸载 = render(() => <CaseAlertEntry projectId={() => 项目} api={api} onOpen={() => {}} />, 首屏)
    await 等(() => 首屏.querySelector("[data-slot='case-alert-count']") !== null)
    卸载()

    const 二屏 = document.createElement("div")
    document.body.appendChild(二屏)
    render(() => <CaseAlertEntry projectId={() => 项目} api={api} onOpen={() => {}} />, 二屏)
    await 等(() => 二屏.querySelector("[data-slot='case-alert-count']") !== null)

    expect(刷新).toBe(1)
    expect(列表).toBe(1)
  })

  test("换项目时迟到的旧回包不覆盖新项目（onCleanup 真的作废了旧请求）", async () => {
    const [项目, set项目] = createSignal<string | undefined>("提醒-旧")
    const 待回: Array<(回: Awaited<ReturnType<CaseAlertsApi["refresh"]>>) => void> = []
    const api = 假api({
      refresh: () =>
        new Promise((resolve) => {
          待回.push(resolve)
        }),
    })
    const host = mount(() => <CaseAlertEntry projectId={项目} api={api} onOpen={() => {}} />)
    await 等(() => 待回.length === 1)
    set项目("提醒-新")
    await 等(() => 待回.length === 2)

    待回[1]!({ kind: "ok", value: { 新建: 1, 提醒: [未读] } })
    await 等(() => host.querySelector("[data-slot='case-alert-entry']")!.getAttribute("data-unread") === "1")

    待回[0]!({
      kind: "ok",
      value: { 新建: 3, 提醒: [未读, { ...未读, id: "al-旧2" }, { ...未读, id: "al-旧3" }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(host.querySelector("[data-slot='case-alert-entry']")!.getAttribute("data-unread")).toBe("1")
  })
})

describe("CaseAlertEntry · 并列适配（FR-024）", () => {
  test("FR-024：未传 并列 时默认 DOM、类名与文案逐字不变", async () => {
    const host = mount(() => <CaseAlertEntry projectId={() => "提醒-默认态"} api={假api()} onOpen={() => {}} />)
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    const 钮 = host.querySelector<HTMLButtonElement>("[data-slot='case-alert-entry']")!
    expect(钮.tagName).toBe("BUTTON")
    expect(钮.getAttribute("class")).toBe(
      "flex w-full shrink-0 cursor-pointer items-center gap-1 border-b border-v2-border-border-muted px-3 py-1 text-start text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover",
    )
    expect(钮.getAttribute("data-unread")).toBe("1")
    expect(钮.textContent).toBe("新提醒 1 条")
  })

  test("FR-024：并列 为真时去掉自身边框与内边距、占满剩余宽度并等宽居中，文案带「案件提醒：」类别前缀，点击仍回调", async () => {
    let 点击 = 0
    const host = mount(() => (
      <CaseAlertEntry 并列 projectId={() => "提醒-并列态"} api={假api()} onOpen={() => (点击 += 1)} />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    expect(document.body.contains(host)).toBe(true)
    const 钮 = host.querySelector<HTMLButtonElement>("[data-slot='case-alert-entry']")!
    const 类 = 类集(钮)
    expect(类.includes("border-b")).toBe(false)
    expect(类.includes("border-v2-border-border-muted")).toBe(false)
    expect(类.includes("px-3")).toBe(false)
    expect(类.includes("py-1")).toBe(false)
    expect(类.includes("w-full")).toBe(false)
    expect(类.includes("min-w-0")).toBe(true)
    expect(类.includes("flex-1")).toBe(true)
    expect(类.includes("basis-0")).toBe(true)
    expect(类.includes("justify-center")).toBe(true)
    expect(类.includes("text-[12px]")).toBe(true)
    expect(类.includes("text-v2-text-text-muted")).toBe(true)
    expect(类.includes("hover:bg-v2-overlay-simple-overlay-hover")).toBe(true)
    expect(类.includes("flex")).toBe(true)
    expect(类.includes("cursor-pointer")).toBe(true)
    const 触发壳 = 钮.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    expect(触发壳 !== null).toBe(true)
    expect(类集(触发壳).includes("flex-1")).toBe(true)
    expect(类集(触发壳).includes("basis-0")).toBe(true)
    expect(钮.textContent).toBe("案件提醒：1")
    钮.click()
    expect(点击).toBe(1)
  })

  test("FR-024：并列 为真且全部已读 ⇒ 紧凑显示「案件提醒：0」", async () => {
    let 回包: (() => void) | undefined
    const api = 假api({
      refresh: () =>
        new Promise((resolve) => {
          回包 = () => resolve({ kind: "ok", value: { 新建: 0, 提醒: [{ ...未读, read_at: 2 }] } })
        }),
    })
    const host = mount(() => (
      <CaseAlertEntry 并列 projectId={() => "提醒-并列零"} api={api} onOpen={() => {}} />
    ))
    await 等(() => 回包 !== undefined)
    回包!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.body.contains(host)).toBe(true)
    const 钮 = host.querySelector<HTMLButtonElement>("[data-slot='case-alert-entry']")!
    expect(钮.textContent).toBe("案件提醒：0")
    expect(host.querySelector("[data-slot='case-alert-count']") === null).toBe(true)
  })

  test("FR-024：并列 为真且读取失败 ⇒ 紧凑显示「案件提醒：失败」，不显示 0", async () => {
    const host = mount(() => (
      <CaseAlertEntry
        并列
        projectId={() => "提醒-并列失败"}
        api={假api({ refresh: async () => ({ kind: "error", message: "挂了" }) })}
        onOpen={() => {}}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-error']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-alert-error']")!.textContent).toBe("案件提醒：失败")
    expect(/\b0\b/.test(host.textContent ?? "")).toBe(false)
  })

  test("悬停详情卡：并列态有提醒时显示未读数量与打开提醒列表提示", async () => {
    const host = mount(() => (
      <CaseAlertEntry 并列 projectId={() => "提醒-详情有"} api={假api()} onOpen={() => {}} />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    const 卡 = await 悬停详情(host)
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("未读新提醒 1 条")).toBe(true)
    expect(文案.includes("点击打开提醒列表")).toBe(true)
  })

  test("悬停详情卡：并列态读取失败时说明读取失败，并提示可打开提醒列表", async () => {
    const host = mount(() => (
      <CaseAlertEntry
        并列
        projectId={() => "提醒-详情失败"}
        api={假api({ refresh: async () => ({ kind: "error", message: "挂了" }) })}
        onOpen={() => {}}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-error']") !== null)
    const 卡 = await 悬停详情(host)
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("提醒读取失败，暂时无法获取新提醒")).toBe(true)
    expect(文案.includes("点击打开提醒列表查看")).toBe(true)
  })

  test("键盘聚焦详情卡：并列态焦点进入按钮同样显示未读数量与提示", async () => {
    const host = mount(() => (
      <CaseAlertEntry 并列 projectId={() => "提醒-聚焦有"} api={假api()} onOpen={() => {}} />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    const 钮 = host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!
    钮.focus()
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
    const 卡 = document.querySelector<HTMLElement>('[data-component="tooltip-v2"]')
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("未读新提醒 1 条")).toBe(true)
    expect(文案.includes("点击打开提醒列表")).toBe(true)
  })

  test("键盘聚焦详情卡：并列态读取失败时焦点进入按钮同样说明读取失败", async () => {
    const host = mount(() => (
      <CaseAlertEntry
        并列
        projectId={() => "提醒-聚焦失败"}
        api={假api({ refresh: async () => ({ kind: "error", message: "挂了" }) })}
        onOpen={() => {}}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-alert-error']") !== null)
    const 钮 = host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!
    钮.focus()
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
    const 卡 = document.querySelector<HTMLElement>('[data-component="tooltip-v2"]')
    expect(卡 !== null).toBe(true)
    const 文案 = (卡!.textContent ?? "").replace(/\s+/g, " ").trim()
    expect(文案.includes("提醒读取失败，暂时无法获取新提醒")).toBe(true)
  })

  test("FR-024：并列 为真时无项目占位不重复内边距，文案仍「未选择项目」", () => {
    const host = mount(() => (
      <CaseAlertEntry 并列 projectId={() => undefined} api={假api()} onOpen={() => {}} />
    ))
    const 占 = host.querySelector("[data-slot='case-alert-entry']")!
    expect(占.tagName).toBe("SPAN")
    expect(占.textContent).toBe("未选择项目")
    const 类 = 类集(占)
    expect(类.includes("px-3")).toBe(false)
    expect(类.includes("py-1")).toBe(false)
    expect(类.includes("min-w-0")).toBe(true)
    expect(类.includes("flex-1")).toBe(true)
    expect(类.includes("basis-0")).toBe(true)
    expect(类.includes("justify-center")).toBe(true)
    expect(类.includes("text-[12px]")).toBe(true)
  })
})

describe("横带并列组合（FR-024、FR-025、FR-026、FR-045、FR-046、FR-048）", () => {
  test("FR-024/FR-025/FR-048：同一横带左右并排两个独立入口，计数互不混入", async () => {
    const 项目 = "组合-并排-1"
    const 读文件 = 文本读(冲突内容(项目, [冲突记录行(1), 冲突记录行(2)]))
    const { host } = 挂横带({ 项目, 读文件, enablement: 启用([技能("专案内勤")]) })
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
    expect(冲突.getAttribute("data-conflict-count")).toBe("2")
    const 提醒壳 = 提醒.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    const 冲突壳 = 冲突.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    expect(提醒壳 !== null).toBe(true)
    expect(冲突壳 !== null).toBe(true)
    expect(提醒壳!.parentElement === 冲突壳!.parentElement).toBe(true)
    expect(提醒.contains(冲突)).toBe(false)
    expect(冲突.contains(提醒)).toBe(false)
    const 容器 = 提醒壳!.parentElement!
    expect(类集(提醒壳).includes("flex-1")).toBe(true)
    expect(类集(提醒壳).includes("basis-0")).toBe(true)
    expect(类集(冲突壳).includes("flex-1")).toBe(true)
    expect(类集(冲突壳).includes("basis-0")).toBe(true)
    expect(类集(容器).includes("flex")).toBe(true)
    expect(类集(容器).includes("border-b")).toBe(true)
    expect(类集(容器).includes("px-3")).toBe(true)
    expect(类集(容器).includes("py-1")).toBe(true)
    expect(类集(提醒).includes("border-b")).toBe(false)
    expect(类集(冲突).includes("border-b")).toBe(false)
    expect(类集(提醒).includes("min-w-0")).toBe(true)
    expect(类集(冲突).includes("min-w-0")).toBe(true)
    expect(类集(提醒).includes("flex-1")).toBe(true)
    expect(类集(提醒).includes("basis-0")).toBe(true)
    expect(类集(提醒).includes("justify-center")).toBe(true)
    expect(类集(冲突).includes("flex-1")).toBe(true)
    expect(类集(冲突).includes("basis-0")).toBe(true)
    expect(类集(冲突).includes("justify-center")).toBe(true)
    expect(host.querySelectorAll("[data-slot='case-alert-entry']").length).toBe(1)
    expect(host.querySelectorAll("[data-slot='case-conflict-entry']").length).toBe(1)
  })

  test("嵌入模式：不渲染自己的 case-alert-band，两个入口直接落在宿主同一横带里并可点", async () => {
    const 项目 = "组合-嵌入-1"
    const { host, 取tabs } = 挂横带({
      项目,
      读文件: 文本读(冲突内容(项目, [冲突记录行(1)])),
      enablement: 启用([技能("专案内勤")]),
      嵌入: true,
    })
    await 等(
      () =>
        host.querySelector("[data-slot='case-alert-count']") !== null &&
        host.querySelector("[data-slot='case-conflict-entry']") !== null,
    )
    expect(host.querySelector("[data-slot='case-alert-band']") === null).toBe(true)
    const 提醒 = host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!
    const 冲突 = host.querySelector<HTMLElement>("[data-slot='case-conflict-entry']")!
    const 提醒壳 = 提醒.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    const 冲突壳 = 冲突.closest<HTMLElement>('[data-component="tooltip-v2-trigger"]')
    expect(提醒壳 !== null).toBe(true)
    expect(冲突壳 !== null).toBe(true)
    expect(提醒壳!.parentElement === 冲突壳!.parentElement).toBe(true)
    expect(提醒.tagName).toBe("BUTTON")
    expect(冲突.tagName).toBe("BUTTON")
    expect(提醒.textContent).toBe("案件提醒：1")
    提醒.click()
    冲突.click()
    expect(取tabs().pane(0).tabs.length).toBe(2)
  })

  test("FR-024/FR-026/FR-048：两个区域各自点击互不影响，冲突打开 conflicts/all", async () => {
    const 项目 = "p 1"
    const { host, 取tabs } = 挂横带({
      项目,
      读文件: 文本读(冲突内容(项目, [冲突记录行(1)])),
      enablement: 启用([技能("专案内勤")]),
    })
    await 等(
      () =>
        host.querySelector("[data-slot='case-alert-count']") !== null &&
        host.querySelector("[data-slot='case-conflict-entry']") !== null,
    )
    host.querySelector<HTMLElement>("[data-slot='case-conflict-entry']")!.click()
    expect(取tabs().pane(0).tabs.length).toBe(1)
    expect(取tabs().pane(0).tabs[0].title).toBe("冲突")
    expect(取tabs().pane(0).tabs[0].path).toBe("case://p%201/conflicts/all")

    host.querySelector<HTMLElement>("[data-slot='case-alert-entry']")!.click()
    expect(取tabs().pane(0).tabs.length).toBe(2)
    expect(取tabs().pane(0).tabs[1].title).toBe("提醒")
    expect(取tabs().pane(0).tabs[1].path).toBe("case://p%201/alerts/all")
  })

  test("FR-046/FR-048：冲突读取失败不影响提醒计数", async () => {
    const 项目 = "组合-冲突失败"
    const { host } = 挂横带({
      项目,
      读文件: async () => undefined,
      enablement: 启用([技能("个人业务知识库")]),
    })
    await 等(
      () =>
        host.querySelector("[data-slot='case-conflict-error']") !== null &&
        host.querySelector("[data-slot='case-alert-count']") !== null,
    )
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-conflict-error']")!.textContent).toBe("冲突提示：失败")
    expect(host.querySelector("[data-slot='case-alert-entry']")!.textContent).toBe("案件提醒：1")
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
  })

  test("FR-046/FR-048：提醒读取失败不影响冲突计数", async () => {
    const 项目 = "组合-提醒失败"
    const api = 假api({
      refresh: async () => ({ kind: "error", message: "挂了" }),
    })
    const { host } = 挂横带({
      项目,
      api,
      读文件: 文本读(冲突内容(项目, [冲突记录行(1)])),
      enablement: 启用([技能("专案内勤")]),
    })
    await 等(
      () =>
        host.querySelector("[data-slot='case-alert-error']") !== null &&
        host.querySelector("[data-slot='case-conflict-entry']") !== null,
    )
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-alert-error']")!.textContent).toBe("案件提醒：失败")
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：1")
  })

  const 门控情形: Array<{ 名: string; 状态?: Pick<ProjectEnablement, "skills"> }> = [
    { 名: "enablement 缺失", 状态: undefined },
    { 名: "skills() 未加载（undefined）", 状态: 启用(undefined) },
    { 名: "skills() 为空", 状态: 启用([]) },
    { 名: "仅启用其他技能", 状态: 启用([技能("资金分析")]) },
  ]
  for (const [序号, 情形] of 门控情形.entries()) {
    test(`FR-045：${情形.名} ⇒ 冲突段不存在且不读取 .conflicts.json`, async () => {
      const 项目 = `组合-门控-${序号}`
      let 读次数 = 0
      const 读文件: LoadFileContent = async () => {
        读次数 += 1
        return { type: "text", content: 冲突内容(项目, [冲突记录行(1)]) }
      }
      const { host } = 挂横带({ 项目, 读文件, enablement: 情形.状态 })
      await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(document.body.contains(host)).toBe(true)
      expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
      expect(host.querySelector("[data-slot='case-conflict-error']") === null).toBe(true)
      expect(读次数).toBe(0)
    })
  }

  for (const [序号, 名称] of ["专案内勤", "个人业务知识库"].entries()) {
    test(`FR-045：启用「${名称}」⇒ 渲染冲突段并读取 .conflicts.json`, async () => {
      const 项目 = `组合-启用-${序号}`
      let 读次数 = 0
      const 读文件: LoadFileContent = async () => {
        读次数 += 1
        return { type: "text", content: 冲突内容(项目, [冲突记录行(1)]) }
      }
      const { host } = 挂横带({ 项目, 读文件, enablement: 启用([技能(名称)]) })
      await 等(
        () =>
          host.querySelector("[data-slot='case-alert-count']") !== null &&
          host.querySelector("[data-slot='case-conflict-entry']") !== null,
      )
      expect(读次数).toBe(1)
      expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：1")
    })
  }

  test("FR-045：skills() 由 undefined 变为含 专案内勤 ⇒ 才读取并渲染", async () => {
    const 项目 = "组合-门控-加载"
    const [技能们, 置技能们] = createSignal<readonly ReturnType<typeof 技能>[] | undefined>(undefined)
    let 读次数 = 0
    const 读文件: LoadFileContent = async () => {
      读次数 += 1
      return { type: "text", content: 冲突内容(项目, [冲突记录行(1)]) }
    }
    const { host } = 挂横带({ 项目, 读文件, enablement: { skills: 技能们 } })
    await 等(() => host.querySelector("[data-slot='case-alert-count']") !== null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.body.contains(host)).toBe(true)
    expect(读次数).toBe(0)
    expect(host.querySelector("[data-slot='case-conflict-entry']") === null).toBe(true)
    置技能们([技能("专案内勤")])
    await 等(() => host.querySelector("[data-slot='case-conflict-entry']") !== null)
    expect(读次数).toBe(1)
    expect(host.querySelector("[data-slot='case-conflict-entry']")!.textContent).toBe("冲突提示：1")
  })
})
