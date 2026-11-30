import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import type { FileContent, LoadFileContent } from "@/center/file-content"
import { setProjectFiles } from "@/project/project-files"
import { CaseOverview, 是案件项目 } from "./case-overview"

/**
 * `CaseOverview`（US1 首页 · 案件概览）的用例。
 *
 * 纪律（`LEARNINGS` 场景路由）：
 * - `#013-12`：DOM 节点「不存在」用布尔比较，不用 `toBeNull()`（happy-dom 里会假绿）。
 * - `#005-03`：`projectFiles` 是模块级信号，每条用例后复位，否则上一条的清单会串到下一条。
 * - `#008-03`：迟到回包要被令牌丢弃——单列一条用例钉住。
 */

const 挂过的: Array<() => void> = []

function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  挂过的.push(render(element, host))
  return host
}

afterEach(() => {
  挂过的.splice(0).forEach((卸载) => 卸载())
  document.body.innerHTML = ""
  setProjectFiles(undefined)
})

/** 让「load → 状态」这条异步链跑完。 */
const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))

async function 等到(条件: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const 概览 = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-component='case-overview']") ?? undefined
const 态 = (host: HTMLElement) => 概览(host)?.dataset.state
const 文本 = (host: HTMLElement) => 概览(host)?.textContent ?? ""
const 是文本 = (内容: string): FileContent => ({ type: "text", content: 内容 })

const 索引正文 = "# 案件索引\n\n- 甲\n- 乙"

describe("CaseOverview 四态（互斥）", () => {
  test("索引不存在 ⇒ 不存在：含「还没有生成索引」与刷新指引，不挂渲染器", () => {
    const host = mount(() => <CaseOverview projectId="p1" 索引存在={false} />)

    expect(概览(host) === undefined).toBe(false)
    expect(态(host)).toBe("不存在")
    expect(文本(host).includes("还没有生成索引")).toBe(true)
    expect(文本(host).includes("刷新索引")).toBe(true)
    // 互斥：读失败那句话不能出现在这一档。
    expect(文本(host).includes("读取失败")).toBe(false)
    // 非就绪态不挂渲染器（渲染器会给容器写 data-format="markdown"）。
    expect(概览(host)?.dataset.format === undefined).toBe(true)
  })

  test("索引在、load 未回 ⇒ 待载入：只有一句「正在读取索引」", () => {
    const 永不回: LoadFileContent = () => new Promise<FileContent | undefined>(() => {})
    const host = mount(() => <CaseOverview projectId="p1" 索引存在={true} load={永不回} />)

    expect(态(host)).toBe("待载入")
    expect(文本(host).includes("正在读取索引")).toBe(true)
    expect(文本(host).includes("还没有生成索引")).toBe(false)
    expect(概览(host)?.dataset.format === undefined).toBe(true)
  })

  test("load 回 undefined ⇒ 读取失败：含索引路径与一句可读原因", async () => {
    const host = mount(() => <CaseOverview projectId="p1" 索引存在={true} load={async () => undefined} />)
    await 等到(() => 态(host) === "读取失败")

    expect(态(host)).toBe("读取失败")
    expect(文本(host).includes("01-展示区/案件索引.md")).toBe(true)
    expect(文本(host).includes("读不到这份文件")).toBe(true)
    expect(文本(host).includes("还没有生成索引")).toBe(false)
    expect(概览(host)?.dataset.format === undefined).toBe(true)
  })

  test("没给 load ⇒ 读取失败（没有取数出口），不静默停在待载入", async () => {
    const host = mount(() => <CaseOverview projectId="p1" 索引存在={true} />)
    await 等到(() => 态(host) === "读取失败")

    expect(态(host)).toBe("读取失败")
    expect(文本(host).includes("没有取数出口")).toBe(true)
    expect(文本(host).includes("01-展示区/案件索引.md")).toBe(true)
  })

  test("索引不是文本 ⇒ 读取失败", async () => {
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={true}
        load={async () => ({ type: "binary", content: "AA==", encoding: "base64" })}
      />
    ))
    await 等到(() => 态(host) === "读取失败")

    expect(态(host)).toBe("读取失败")
    expect(文本(host).includes("索引不是文本文件")).toBe(true)
  })

  test("就绪 ⇒ 渲染出正文「案件索引」，load 只被调一次", async () => {
    let 次数 = 0
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={true}
        load={async () => {
          次数++
          return 是文本(索引正文)
        }}
      />
    ))
    await 等到(() => 态(host) === "就绪" && 文本(host).includes("案件索引"))

    expect(态(host)).toBe("就绪")
    expect(文本(host).includes("案件索引")).toBe(true)
    expect(概览(host)?.dataset.format).toBe("markdown")
    expect(文本(host).includes("正在读取索引")).toBe(false)
    expect(次数).toBe(1)
  })
})

describe("占位索引", () => {
  test("正文含「数据基准 —」⇒ 按不存在处理，不把占位表当真实数据", async () => {
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={true}
        load={async () => 是文本("# 案件索引\n\n| 数据基准 — 待生成 |")}
      />
    ))
    await 等到(() => 态(host) === "不存在")

    expect(态(host)).toBe("不存在")
    expect(文本(host).includes("还没有生成索引")).toBe(true)
    // 占位正文本身没有被渲染出来。
    expect(文本(host).includes("数据基准")).toBe(false)
  })
})

describe("索引里的相对链接（经 resolveOpen 判据）", () => {
  test("清单命中 ⇒ onOpen 收到项目内路径", async () => {
    setProjectFiles(["01-展示区/案件索引.md", "材料/00-材料登记表.md"])
    const 打开: string[] = []
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={true}
        load={async () => 是文本("# 案件索引\n\n[材料](../材料/00-材料登记表.md)")}
        onOpen={(路径) => 打开.push(路径)}
      />
    ))
    await 等到(() => host.querySelector("a") !== null)

    const 链接 = host.querySelector("a")
    expect(链接 === null).toBe(false)
    链接!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))

    expect(打开).toEqual(["材料/00-材料登记表.md"])
  })

  test("目标不在清单（文件不存在 / 目录）⇒ 不调 onOpen", async () => {
    setProjectFiles(["01-展示区/案件索引.md"])
    const 打开: string[] = []
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={true}
        load={async () => 是文本("# 案件索引\n\n[别的](../其他/不存在.md)")}
        onOpen={(路径) => 打开.push(路径)}
      />
    ))
    await 等到(() => host.querySelector("a") !== null)

    const 链接 = host.querySelector("a")
    expect(链接 === null).toBe(false)
    链接!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))

    expect(打开).toEqual([])
  })

  test("越过项目根 ⇒ 不调 onOpen（渲染器层就拒了，回调根本不触发）", async () => {
    setProjectFiles(["01-展示区/案件索引.md", "逃逸.md"])
    const 打开: string[] = []
    const 原警 = console.warn
    const 警: unknown[][] = []
    console.warn = (...参数: unknown[]) => 警.push(参数)
    try {
      const host = mount(() => (
        <CaseOverview
          projectId="p1"
          索引存在={true}
          load={async () => 是文本("# 案件索引\n\n[逃逸](../../逃逸.md)")}
          onOpen={(路径) => 打开.push(路径)}
        />
      ))
      await 等到(() => host.querySelector("a") !== null)

      const 链接 = host.querySelector("a")
      expect(链接 === null).toBe(false)
      链接!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))

      expect(打开).toEqual([])
      // 越界在渲染器（T006）就被拦下，`onOpenRelative` 不被调用；这里留一句 warn 作旁证。
      expect(警).toHaveLength(1)
    } finally {
      console.warn = 原警
    }
  })
})

describe("重读与竞态", () => {
  test("projectId 变化触发重读；旧回包迟到不盖掉新内容（#008-03）", async () => {
    let 第几次 = 0
    let 放行旧!: (内容: FileContent | undefined) => void
    const load: LoadFileContent = () => {
      第几次++
      if (第几次 === 1) return new Promise<FileContent | undefined>((resolve) => (放行旧 = resolve))
      return Promise.resolve(是文本("# 新案件索引"))
    }
    const [项目, set项目] = createSignal("甲")
    const host = mount(() => <CaseOverview projectId={项目()} 索引存在={true} load={load} />)
    await 落定()
    expect(态(host)).toBe("待载入")

    set项目("乙")
    await 等到(() => 态(host) === "就绪")
    expect(文本(host).includes("新案件索引")).toBe(true)

    放行旧(是文本("# 旧案件索引"))
    await 落定()

    expect(文本(host).includes("旧案件索引")).toBe(false)
    expect(文本(host).includes("新案件索引")).toBe(true)
    expect(第几次).toBe(2)
  })

  test("索引存在由 false 变 true ⇒ 触发一次取数", async () => {
    let 次数 = 0
    const [存在, set存在] = createSignal(false)
    const host = mount(() => (
      <CaseOverview
        projectId="p1"
        索引存在={存在()}
        load={async () => {
          次数++
          return 是文本(索引正文)
        }}
      />
    ))
    await 落定()
    expect(态(host)).toBe("不存在")
    expect(次数).toBe(0)

    set存在(true)
    await 等到(() => 态(host) === "就绪")

    expect(次数).toBe(1)
    expect(文本(host).includes("案件索引")).toBe(true)
  })
})

describe("是案件项目（唯一判据）", () => {
  test("清单未取回 / 普通项目 ⇒ false；含「案件信息.md」⇒ true", () => {
    expect(是案件项目(undefined)).toBe(false)
    expect(是案件项目([])).toBe(false)
    expect(是案件项目(["01-展示区/案件索引.md"])).toBe(false)
    expect(是案件项目(["案件信息.md"])).toBe(true)
    expect(是案件项目(["案件信息.md", "01-展示区/案件索引.md"])).toBe(true)
  })
})
