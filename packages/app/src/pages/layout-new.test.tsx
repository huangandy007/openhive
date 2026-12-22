import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { batch, createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import type { LoadFileContent } from "@/center/file-content"
import { Conflicts } from "@/center/case-views/conflicts"
import { ConflictEntry } from "@/project/conflict-entry"
import { 冲突文件版本, 记冲突文件变化, type 冲突记录 } from "@/project/conflict-file"
import { setCurrentProject } from "@/project/current-project"
import type { ProjectEntry } from "@/project/project-panel"
import { setProjectList } from "@/project/project-list"
import {
  监听会话改过,
  type 会话事件条目 as 冲突事件条目,
  type 会话事件源 as 冲突事件源,
} from "@/center/session-edits-wiring"

/**
 * 页面接线层事件 → 冲突变化信号 → 横带/清单重读（026 T017 · FR-045/FR-047/FR-048）。
 *
 * 这里的 `生产接线` 走的就是 `NewLayout` 调用的同一条 `监听会话改过`（带冲突回调），事件源只替换
 * `serverSDK().event.listen` 的接缝；目录判定、`事件改动` 归一、根文件匹配、信号与组件重读
 * 全走生产实现。不 mock 组件与 `conflict-file`。
 */

const 挂载清理: Array<() => void> = []
afterEach(() => {
  while (挂载清理.length > 0) 挂载清理.pop()!()
  Reflect.deleteProperty(document, "visibilityState")
  setCurrentProject(undefined)
  setProjectList(undefined)
  document.cookie = "openhive_project=; Path=/; SameSite=Lax; Max-Age=0"
  document.body.innerHTML = ""
})

const 甲目录 = "/workspaces/u1/case-001"
const 乙目录 = "/workspaces/u1/case-002"

const 项目行 = (id: string, directory: string): ProjectEntry => ({
  id,
  name: `项目-${id}`,
  type: "private",
  lastAccessedAt: 0,
  directory,
})

beforeEach(() => {
  setProjectList([项目行("case-001", 甲目录), 项目行("case-002", 乙目录)])
  setCurrentProject({ id: "case-001", name: "项目甲" })
})

async function 等(条件: () => boolean, 说明 = "条件始终没成立") {
  for (let i = 0; i < 100; i += 1) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等超时：${说明}`)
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

const 已处理记录 = (n: number): 冲突记录 =>
  记录({
    id: 编号(n),
    status: "已处理",
    resolution: { choice: "以新为准", date: "2026-12-16", operator: "张警官", note: "" },
  })

const 冲突文件 = (records: unknown[]): string =>
  JSON.stringify({ version: 1, project: "case-001", records })

const 组内行号 = (host: HTMLElement, 组名: string): string[] =>
  Array.from(
    host.querySelectorAll(
      `[data-slot='case-conflicts-group'][data-group='${组名}'] [data-slot='case-conflict-item']`,
    ),
  ).map((元素) => 元素.getAttribute("data-conflict-id") ?? "")

const 行 = (host: HTMLElement, id: string): HTMLElement => {
  const 元素 = host.querySelector<HTMLElement>(`[data-slot='case-conflict-item'][data-conflict-id='${id}']`)
  if (元素 === null) throw new Error(`找不到冲突行 ${id}`)
  return 元素
}

function 设可见性(值: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => 值 })
}

function 建源() {
  const 监听者: Array<(事件: 冲突事件条目) => void> = []
  const 计数 = { 订阅次数: 0, 退订次数: 0, 活跃: 0 }
  const 源: 冲突事件源 = {
    event: {
      listen(监听) {
        计数.订阅次数 += 1
        计数.活跃 += 1
        监听者.push(监听)
        return () => {
          计数.退订次数 += 1
          计数.活跃 -= 1
          const 下标 = 监听者.indexOf(监听)
          if (下标 !== -1) 监听者.splice(下标, 1)
        }
      },
    },
  }
  return {
    源,
    发(事件: 冲突事件条目) {
      for (const 监听 of Array.from(监听者)) 监听(事件)
    },
    计数: () => ({ ...计数 }),
  }
}

function 可控读文件(初始: string) {
  const 状态 = { 当前: 初始, 次数: 0, 路径们: [] as string[] }
  const 读文件: LoadFileContent = async (路径) => {
    状态.次数 += 1
    状态.路径们.push(路径)
    return { type: "text", content: 状态.当前 }
  }
  return { 状态, 读文件 }
}

function 生产接线(props: {
  源?: () => 冲突事件源
  项目: () => string | undefined
  读文件: LoadFileContent
}): JSX.Element {
  if (props.源) 监听会话改过({ 事件源: props.源, 冲突文件变化: 记冲突文件变化 })
  return (
    <div>
      <ConflictEntry projectId={props.项目} enabled={() => true} 读文件={props.读文件} onOpen={() => {}} />
      <Conflicts projectId={props.项目() ?? "case-001"} 读文件={props.读文件} />
    </div>
  )
}

function 挂接线(输入: {
  源?: () => 冲突事件源
  项目?: () => string | undefined
  读文件: LoadFileContent
}) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const 项目 = 输入.项目 ?? (() => "case-001")
  const dispose = render(() => <生产接线 源={输入.源} 项目={项目} 读文件={输入.读文件} />, host)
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

function 挂监听(源: () => 冲突事件源) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const dispose = render(() => {
    监听会话改过({ 事件源: 源, 冲突文件变化: 记冲突文件变化 })
    return <div data-slot="listener-probe" />
  }, host)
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

const 文件改 = (目录: string, 文件: string): 冲突事件条目 => ({
  name: 目录,
  details: { type: "file.edited", properties: { file: 文件 } },
})

const 补丁更新 = (目录: string, 文件们: string[]): 冲突事件条目 => ({
  name: 目录,
  details: {
    type: "message.part.updated",
    properties: { part: { type: "patch", hash: "abc", files: 文件们 } },
  },
})

const 横带文本 = (host: HTMLElement): string | null =>
  host.querySelector("[data-slot='case-conflict-entry']")?.textContent ?? null

const 横带计数 = (host: HTMLElement): string | null =>
  host.querySelector("[data-slot='case-conflict-entry']")?.getAttribute("data-conflict-count") ?? null

describe("页面接线 · .conflicts.json 变更事件（FR-045、FR-047）", () => {
  test("FR-047：file.edited 命中本项目根 .conflicts.json ⇒ 横带与清单同时重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const 源 = 建源()
    const { host } = 挂接线({ 源: () => 源.源, 读文件 })
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    const 起始版本 = 冲突文件版本()
    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))

    await 等(() => 横带文本(host) === "冲突提示：2")
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(冲突文件版本()).toBe(起始版本 + 1)
    expect(状态.次数).toBe(4)
    expect(状态.路径们).toEqual([".conflicts.json", ".conflicts.json", ".conflicts.json", ".conflicts.json"])
    expect(组内行号(host, "待处理")).toEqual([编号(1), 编号(2)])
  })

  test("FR-047：message.part.updated 的 patch 分片命中根 .conflicts.json ⇒ 同样重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const 源 = 建源()
    const { host } = 挂接线({ 源: () => 源.源, 读文件 })
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    const 起始版本 = 冲突文件版本()
    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    源.发(补丁更新(甲目录, [`${甲目录}/报告.md`, `${甲目录}/.conflicts.json`]))

    await 等(() => 横带文本(host) === "冲突提示：2")
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(冲突文件版本()).toBe(起始版本 + 1)
    expect(状态.次数).toBe(4)
  })

  test("FR-047：中栏裁决写盘（待处理→已处理、计数变化）后事件触发 ⇒ 清单与横带同步更新", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })]))
    const 源 = 建源()
    const { host } = 挂接线({ 源: () => 源.源, 读文件 })
    await 等(() => 横带计数(host) === "2")
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([已处理记录(1), 记录({ id: 编号(2) })])
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))

    await 等(() => 横带计数(host) === "1")
    await 等(() => 组内行号(host, "待处理").length === 1 && 组内行号(host, "已处理").length === 1)
    expect(组内行号(host, "待处理")).toEqual([编号(2)])
    expect(组内行号(host, "已处理")).toEqual([编号(1)])
    expect(行(host, 编号(1)).querySelector("[data-slot='case-conflict-resolution-choice']")!.textContent).toBe(
      "以新为准",
    )
  })

  test("FR-047：非根 .conflicts.json / 非当前项目 / 非冲突路径/事件均不触发", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const 源 = 建源()
    const { host } = 挂接线({ 源: () => 源.源, 读文件 })
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    const 起始版本 = 冲突文件版本()
    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    源.发(文件改(甲目录, `${甲目录}/报告.md`))
    源.发(文件改(甲目录, `${甲目录}/卷宗/.conflicts.json`))
    源.发(文件改(乙目录, `${乙目录}/.conflicts.json`))
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json.bak`))
    源.发({
      name: 甲目录,
      details: { type: "message.part.updated", properties: { part: { type: "text", text: "..." } } },
    })
    源.发(补丁更新(甲目录, [`${甲目录}/卷宗/纪要.md`]))
    源.发({ name: 甲目录, details: undefined })

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(冲突文件版本()).toBe(起始版本)
    expect(状态.次数).toBe(2)
    expect(横带计数(host)).toBe("1")
    expect(组内行号(host, "待处理")).toEqual([编号(1)])
  })
})

describe("页面接线 · 单一事件监听器（FR-045、FR-047）", () => {
  test("FR-047：生产路径只保留一条 event.listen，冲突消费挂在既有的监听会话改过上", () => {
    const 布局 = readFileSync(new URL("./layout-new.tsx", import.meta.url), "utf8")
    const 接线 = readFileSync(new URL("../center/session-edits-wiring.ts", import.meta.url), "utf8")
    const 监听次数 = (源码: string) => (源码.match(/\.event\.listen\s*\(/g) ?? []).length

    expect(监听次数(布局)).toBe(0)
    expect(监听次数(接线)).toBe(1)
    expect(布局.match(/监听会话改过\s*\(\s*\{/g)?.length ?? 0).toBe(1)
    expect(布局.includes("监听冲突文件变化")).toBe(false)
    expect(布局.includes("冲突文件变化: 记冲突文件变化")).toBe(true)
    expect(接线.includes("冲突文件变化")).toBe(true)
    expect(接线.includes("冲突文件名")).toBe(true)
  })

  test("FR-047：带冲突消费的生产监听只订阅一次，且只认项目根 .conflicts.json", () => {
    const 源 = 建源()
    const { dispose } = 挂监听(() => 源.源)
    expect(源.计数()).toEqual({ 订阅次数: 1, 退订次数: 0, 活跃: 1 })

    const 起始版本 = 冲突文件版本()
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)
    源.发(文件改(甲目录, `${甲目录}/卷宗/.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)

    dispose()
    expect(源.计数()).toEqual({ 订阅次数: 1, 退订次数: 1, 活跃: 0 })
  })
})

describe("页面接线 · 换项目、换服务器与卸载（FR-045）", () => {
  test("FR-045：切项目后只认新目录的 .conflicts.json", async () => {
    const 源 = 建源()
    挂监听(() => 源.源)
    const 起始版本 = 冲突文件版本()
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)

    setCurrentProject({ id: "case-002", name: "项目乙" })
    const 切后版本 = 冲突文件版本()
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(切后版本)
    源.发(文件改(乙目录, `${乙目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(切后版本 + 1)
  })

  test("FR-047：win32 反斜杠目录与路径归一后仍匹配根 .conflicts.json", () => {
    const 目录 = "D:\\ws\\u1\\p2"
    setProjectList([项目行("p2", 目录)])
    setCurrentProject({ id: "p2", name: "win 项目" })
    const 源 = 建源()
    挂监听(() => 源.源)

    const 起始版本 = 冲突文件版本()
    源.发(文件改(目录, `${目录}\\.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)
    源.发(文件改(目录, `${目录}\\卷宗\\.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)
  })

  test("FR-045：切换服务器时旧订阅退订、新订阅接管", async () => {
    const 甲 = 建源()
    const 乙 = 建源()
    const [源, 设源] = createSignal(甲.源)
    挂监听(() => 源())

    expect(甲.计数()).toEqual({ 订阅次数: 1, 退订次数: 0, 活跃: 1 })
    const 起始版本 = 冲突文件版本()
    甲.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本 + 1)

    设源(乙.源)
    await 等(() => 甲.计数().活跃 === 0 && 乙.计数().活跃 === 1)
    expect(甲.计数()).toEqual({ 订阅次数: 1, 退订次数: 1, 活跃: 0 })
    expect(乙.计数()).toEqual({ 订阅次数: 1, 退订次数: 0, 活跃: 1 })

    const 切后版本 = 冲突文件版本()
    甲.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(切后版本)
    乙.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(切后版本 + 1)
  })

  test("FR-045：卸载后移除内核事件订阅，不再响应", async () => {
    const 源 = 建源()
    const { dispose } = 挂监听(() => 源.源)
    expect(源.计数().活跃).toBe(1)

    dispose()
    await 等(() => 源.计数().活跃 === 0)
    expect(源.计数()).toEqual({ 订阅次数: 1, 退订次数: 1, 活跃: 0 })
    const 起始版本 = 冲突文件版本()
    源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
    expect(冲突文件版本()).toBe(起始版本)
  })
})

describe("页面接线 · 焦点兜底与迟到回包（FR-045、FR-047）", () => {
  test("FR-047：窗口 focus 触发横带与清单重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const { host } = 挂接线({ 读文件 })
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) }), 记录({ id: 编号(3) })])
    window.dispatchEvent(new Event("focus"))
    await 等(() => 横带文本(host) === "冲突提示：3")
    await 等(() => 组内行号(host, "待处理").length === 3)
    expect(状态.次数).toBe(4)
  })

  test("FR-047：visibilitychange 可见时重读，隐藏时不重读", async () => {
    const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
    const { host } = 挂接线({ 读文件 })
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(document.body.contains(host)).toBe(true)

    状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
    设可见性("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(状态.次数).toBe(2)
    expect(横带计数(host)).toBe("1")
    expect(组内行号(host, "待处理")).toEqual([编号(1)])

    设可见性("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    await 等(() => 横带文本(host) === "冲突提示：2")
    await 等(() => 组内行号(host, "待处理").length === 2)
    expect(状态.次数).toBe(4)
  })

  test("FR-045：切项目时旧项目迟到回包不覆盖横带与清单", async () => {
    const 待回: Array<(内容: string) => void> = []
    const 读文件: LoadFileContent = () =>
      new Promise((resolve) => {
        待回.push((内容) => resolve({ type: "text", content: 内容 }))
      })
    const [项目, set项目] = createSignal<string | undefined>("case-001")
    const { host } = 挂接线({ 项目, 读文件 })
    await 等(() => 待回.length === 2)
    expect(document.body.contains(host)).toBe(true)

    batch(() => {
      set项目("case-002")
      setCurrentProject({ id: "case-002", name: "项目乙" })
    })
    await 等(() => 待回.length === 4)

    待回[2](冲突文件([记录({ id: 编号(2) })]))
    待回[3](冲突文件([记录({ id: 编号(2) })]))
    await 等(() => 横带文本(host) === "冲突提示：1")
    await 等(() => 组内行号(host, "待处理").length === 1)
    expect(组内行号(host, "待处理")).toEqual([编号(2)])

    待回[0](冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(3) }), 记录({ id: 编号(4) })]))
    待回[1](冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(3) }), 记录({ id: 编号(4) })]))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(横带计数(host)).toBe("1")
    expect(组内行号(host, "待处理")).toEqual([编号(2)])
  })

  test("FR-048：事件/焦点/可见性重读不调用提醒 API", async () => {
    const 原fetch = globalThis.fetch
    const 请求们: string[] = []
    globalThis.fetch = (async (...参数: Parameters<typeof fetch>) => {
      const [输入] = 参数
      请求们.push(typeof 输入 === "string" ? 输入 : 输入 instanceof URL ? 输入.toString() : 输入.url)
      return 原fetch(...参数)
    }) as typeof fetch
    try {
      const { 状态, 读文件 } = 可控读文件(冲突文件([记录({ id: 编号(1) })]))
      const 源 = 建源()
      const { host } = 挂接线({ 源: () => 源.源, 读文件 })
      await 等(() => 横带文本(host) === "冲突提示：1")
      await 等(() => 组内行号(host, "待处理").length === 1)
      expect(document.body.contains(host)).toBe(true)

      状态.当前 = 冲突文件([记录({ id: 编号(1) }), 记录({ id: 编号(2) })])
      源.发(文件改(甲目录, `${甲目录}/.conflicts.json`))
      window.dispatchEvent(new Event("focus"))
      设可见性("visible")
      document.dispatchEvent(new Event("visibilitychange"))
      await 等(() => 横带文本(host) === "冲突提示：2")
      await 等(() => 组内行号(host, "待处理").length === 2)
      expect(请求们.filter((地址) => 地址.includes("/alerts"))).toEqual([])
      expect(请求们).toEqual([])
    } finally {
      globalThis.fetch = 原fetch
    }
  })
})
