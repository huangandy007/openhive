/**
 * 两栏几何的**结构**判据。宽高、位置、缝在哪 —— 一律**真栈**量（`LEARNINGS #005-07` /
 * `#006-33`：happy-dom 没有 CSS 引擎，`clientWidth` 恒 0）。
 * 这里只断：几条 bar、几个内容区、有没有手柄、手柄朝哪儿、哪一栏带受焦指示。
 */

import { describe, expect, test } from "bun:test"
import { type JSX } from "solid-js"
import { render } from "solid-js/web"
import { CenterSplit } from "./center-split"
import type { CaseDetailApi, 实体档案 } from "./case-detail-api"
import { CenterTabsProvider, useCenterTabs } from "./tab-context"
import { type ContentTab } from "./tab-store"
import { createViewRegistry, type ViewComponent, type ViewRegistry } from "./view-registry"

// 夹具：`<CenterTabsProvider>` ＋ 一份最小 registry（照 `center-content.test.tsx` 的挂法）。
// `mount(element) => host` / 空注册表 整段抄那个文件（`LEARNINGS #004-12`）。
// ⚠️ 那个文件里「歇一拍」叫 `落定`（本 package 没有叫 `歇一拍` 的定义）⇒ 本文件里一行定出沿用名即可。
function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  render(element, host)
  return host
}

const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))
const 歇一拍 = 落定

/** 本文件只断结构，不打开真视图——空注册表里没有任何扩展名，loader 不会被调到。 */
const 假视图: ViewComponent = () => <div data-slot="视图" />

/** 空注册表：一个扩展名都不认领（照 `center-content.test.tsx` 的 `注册` 工厂，`注册()` 即空表）。 */
const 注册 = (...extensions: string[]) => {
  const registry = createViewRegistry()
  registry.register({ extensions, load: async () => 假视图 })
  return registry
}
const 空注册表: ViewRegistry = 注册()

const 甲: ContentTab = { module: "project", title: "甲.txt", path: "资料/甲.txt" }
const 乙: ContentTab = { module: "project", title: "乙.txt", path: "资料/乙.txt" }

/**
 * 备好一个「已经分屏」的现场：甲开在左栏、乙开在右栏、按 `排列` 分屏，
 * 最后在**左栏**上按一下鼠标（于是受焦在 0，与真上手顺序一致——用户是先在左栏点开文件、
 * 再从那条栏上点分屏钮的）。
 *
 * `读` 是可选的旁听口：把 `center` 交给用例，好让它直接读状态（判据不能只有 DOM 那一半）。
 */
async function 备好(排列: "左右" | "上下", 读?: (center: ReturnType<typeof useCenterTabs>) => void) {
  function 现场() {
    const center = useCenterTabs()
    读?.(center)
    return (
      <>
        <button
          data-slot="备"
          onClick={() => {
            center.open(甲, 0)
            center.open(乙, 1)
            center.splitPane(排列)
          }}
        />
        <CenterSplit registry={空注册表} />
      </>
    )
  }
  const 宿主 = mount(() => (
    <CenterTabsProvider initialModule="project">
      <现场 />
    </CenterTabsProvider>
  ))
  宿主.querySelector<HTMLElement>("[data-slot='备']")!.click()
  await 歇一拍()
  const 左栏 = 宿主.querySelector<HTMLElement>("[data-slot='center-pane'][data-pane='0']")!
  左栏.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
  await 歇一拍()
  return 宿主
}

describe("CenterSplit", () => {
  test("未分屏 ⇒ 一条 tab 栏、一个内容区、没有手柄；右栏节点**压根不挂**", () => {
    const 宿主 = mount(() => (
      <CenterTabsProvider>
        <CenterSplit registry={空注册表} />
      </CenterTabsProvider>
    ))
    expect(宿主.querySelectorAll("[data-component='tab-bar']").length).toBe(1)
    expect(宿主.querySelectorAll("[data-slot='center-page']").length).toBe(1)
    expect(宿主.querySelector("[data-component='resize-handle']") === null).toBe(true)
    expect(宿主.querySelector("[data-slot='center-pane'][data-pane='1']") === null).toBe(true)
  })

  test("分屏（左右）⇒ 两条 tab 栏、两个内容区、一个 horizontal 手柄", async () => {
    // open(甲, 0) ＋ open(乙, 1) ＋ splitPane("左右") 之后
    const 宿主 = await 备好("左右")
    const 柄 = 宿主.querySelector<HTMLElement>("[data-component='resize-handle']")!
    expect(柄.getAttribute("data-direction")).toBe("horizontal")
    expect(柄.getAttribute("data-edge")).toBe("end")
    expect(宿主.querySelectorAll("[data-component='tab-bar']").length).toBe(2)
    expect(宿主.querySelectorAll("[data-slot='center-page']").length).toBe(2)
  })

  /**
   * 2026-10-13 用户实报「分屏的隔线不明显，需要通过灰度颜色提高视觉识别」。
   *
   * 根因（读上游 `resize-handle.css` 定的，不是猜）：那条 `::after` 平时 `opacity: 0`，
   * 只有 `:hover` / `:active` 才拉满 ⇒ `after:bg-*` 只给了**颜色**、没给**可见性**，
   * 隔线在静止态压根不存在。修法从**调用方**补可见性（不动上游 CSS，第一号约束）：
   * `after:opacity-100` 让它常显；hover 再从 `border-strong`（20% alpha）加深到实心灰
   * `icon-muted`（#808080）——两步都是灰度，不碰品牌金（DESIGN 把品牌金限定在 logo /
   * 图标 / 高亮 / 链接 / 选中态）。
   *
   * ⚠️ **本条只钉「这三个 utility 还在 class 里」**——「看不看得见」是视觉，happy-dom 没有
   * CSS 引擎（`#005-07`），只有真栈量得到；这条的职责是防它们被人顺手删掉。
   */
  test("分屏手柄常显：class 带 `after:opacity-100`，hover 再从淡灰加深到实心灰", async () => {
    const 宿主 = await 备好("左右")
    const 柄 = 宿主.querySelector<HTMLElement>("[data-component='resize-handle']")!
    expect(柄.className).toContain("after:opacity-100")
    expect(柄.className).toContain("after:bg-v2-border-border-strong")
    expect(柄.className).toContain("hover:after:bg-v2-icon-icon-muted")
  })

  /**
   * 头栏的**内联尺寸**只在分屏时出现。
   *
   * ⚠️ 这条是**机制**，宽高的**数**在真栈量（文件头那条）：这里只钉「有没有把这一栏钉死」。
   * 2026-10-12 用户实报「没有有效利用中栏的有效空间」——根因就是未分屏时它照样吃着
   * `style={{ width: '480px' }}`：真栈实测卡片 `1217px`、这一栏 `480px`，右侧 737px 不属于任何一栏。
   */
  test("头栏的内联尺寸**只在分屏时**出现（未分屏时它得由 `flex-1` 吃满卡片）", async () => {
    const 取栏 = (宿主: HTMLElement, p: 0 | 1) =>
      宿主.querySelector<HTMLElement>(`[data-slot='center-pane'][data-pane='${p}']`)!
    const 未分 = mount(() => (
      <CenterTabsProvider>
        <CenterSplit registry={空注册表} />
      </CenterTabsProvider>
    ))

    expect(取栏(未分, 0).style.width).toBe("")
    expect(取栏(未分, 0).style.height).toBe("")

    // 分屏之后尺寸**必须**回来 —— 少了这一半，上面那两条在一个「压根不写尺寸」的实现下也全绿
    // （`LEARNINGS #004-08`：断「没有」的用例得有一条「该有的时候真的有」当对照）。
    const 分了 = await 备好("左右")
    expect(取栏(分了, 0).style.width).toBe("480px")
  })

  test("上下分屏 ⇒ 手柄是 vertical（术语只在这里翻一次）", async () => {
    const 宿主 = await 备好("上下")
    const 柄 = 宿主.querySelector<HTMLElement>("[data-component='resize-handle']")!
    expect(柄.getAttribute("data-direction")).toBe("vertical")
    expect(柄.getAttribute("data-edge")).toBe("end")
  })

  test("收起之后右栏**节点还在**（只是不露）——它那些 tab 不许被重读", async () => {
    const 宿主 = await 备好("左右")
    const 右栏 = () => 宿主.querySelector<HTMLElement>("[data-slot='center-pane'][data-pane='1']")
    expect(右栏()).not.toBe(null)
    expect(右栏()!.style.display).toBe("")          // 分屏时露着

    // 点右栏那条栏上的「收起」
    右栏()!.querySelector<HTMLElement>("[data-slot='unsplit-button']")!.click()
    await 歇一拍()

    // 节点**还在**（`display:none` 藏着），它那张 tab 也还在 —— 这一条就是
    // 「不许重读文件」那个决定的守护者：真摘了节点，再分屏回来 PDF 会回到第一页。
    expect(右栏()).not.toBe(null)
    expect(右栏()!.style.display).toBe("none")
    expect(右栏()!.textContent).toContain("乙.txt")
  })

  test("受焦栏带 data-focused，另一栏不带；单栏时一栏都不带", async () => {
    const 未分 = mount(() => (
      <CenterTabsProvider>
        <CenterSplit registry={空注册表} />
      </CenterTabsProvider>
    ))
    await 歇一拍()
    // 单栏时一个受焦条都没有（没有别处可选，画它是噪音）
    expect(未分.querySelectorAll("[data-slot='tab-bar-focus-bar']").length).toBe(0)

    const 宿主 = await 备好("左右")   // 备好里最后一步是点左栏（mousedown ⇒ focusPane(0)）
    const 栏 = (p: 0 | 1) => 宿主.querySelector<HTMLElement>(`[data-slot='center-pane'][data-pane='${p}']`)!
    // 分屏时恰好一条受焦条，且长在**受焦那一栏**的 tab 栏上
    expect(宿主.querySelectorAll("[data-slot='tab-bar-focus-bar']").length).toBe(1)
    expect(栏(0).querySelector("[data-slot='tab-bar-focus-bar']")).not.toBe(null)
    expect(栏(1).querySelector("[data-slot='tab-bar-focus-bar']") === null).toBe(true)
    expect(栏(0).querySelector<HTMLElement>("[data-component='tab-bar']")!.getAttribute("data-focused")).toBe("true")

    // 点右栏任意处 ⇒ 受焦条跟着搬过去
    栏(1).querySelector<HTMLElement>("[data-component='tab-bar']")!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true }),
    )
    await 歇一拍()
    expect(栏(0).querySelector("[data-slot='tab-bar-focus-bar']") === null).toBe(true)
    expect(栏(1).querySelector("[data-slot='tab-bar-focus-bar']")).not.toBe(null)
  })

  /**
   * **右栏那一跳不许漏 `caseApi`**（Task 6 复审 Minor 4）：漏了不会报错、也不会红——
   * 右栏静默停在「案件视图未接入」，看上去像「这个实体没数据」。所以这里在**右栏**开一张
   * `case://` tab，断言假 api 的档案**真的**画出来了（`#002-02`：判据得落在看得见的东西上）。
   */
  test("右栏的 `case://` tab 拿到 caseApi（漏传那一跳 ⇒ 右栏静默说未接入）", async () => {
    const 档 = {
      id: "e-张", type: "人", canonical_value: "张三", aliases: [], attrs: {},
      trust_state: "自动抽取", created_at: 1, 关系: [], 事件: [], 引用: [], 关系总数: 0, 关系数据总数: 0, 关系人总数: 0, 事件总数: 0, 对方数: 0, 待确认: { 实体: 0, 关系: 0, 事件: 0, 合计: 0 }, 引用总数: 0, 一句话: "张三。",
    } as 实体档案
    const 假api: CaseDetailApi = {
      profile: async () => ({ kind: "ok", value: 档 }),
      materialFacts: async () => ({ kind: "error", message: "本用例不取材料" }),
      timeline: async () => ({ kind: "error", message: "本用例不取时间线" }),
      money: async () => ({ kind: "error", message: "本用例不取资金" }),
      graph: async () => ({ kind: "error", message: "本用例不取关系图" }),
      review: async () => ({ kind: "error", message: "本用例不取复核" }),
      trust: async () => ({ kind: "error", message: "本用例不裁决" }),
      confirmFieldAlias: async () => ({ kind: "error", message: "本用例不写别名" }),
    }
    const 案件: ContentTab = { module: "project", title: "张三", path: "case://p-1/entity/e-%E5%BC%A0" }
    function 现场() {
      const center = useCenterTabs()
      return (
        <>
          <button
            data-slot="备"
            onClick={() => {
              center.open(甲, 0)
              center.open(案件, 1)
              center.splitPane("左右")
            }}
          />
          <CenterSplit registry={空注册表} caseApi={假api} />
        </>
      )
    }
    const 宿主 = mount(() => (
      <CenterTabsProvider initialModule="project">
        <现场 />
      </CenterTabsProvider>
    ))
    宿主.querySelector<HTMLElement>("[data-slot='备']")!.click()
    for (let i = 0; i < 50 && !宿主.querySelector("[data-slot='entity-profile-title']"); i++) await 歇一拍()

    const 右栏 = 宿主.querySelector<HTMLElement>("[data-slot='center-pane'][data-pane='1']")!
    // 断的是**档案被画出来**，不是 tab 标题（标题本来就带名字，拿它当判据会假绿）。
    const 标题 = 右栏.querySelector<HTMLElement>("[data-slot='entity-profile-title']")
    expect(标题?.textContent ?? "").toContain("张三")
    expect(右栏.textContent).not.toContain("案件视图未接入")
  })

  test("点右栏任意处 ⇒ 受焦切到右栏（`activePane` 的唯一写入口）", async () => {
    // 与上一条同一个手势，但读的是**状态**而不是 DOM：两处都要钉，因为 `activePane` 决定
    // 「下一个文件开进哪一栏」，而受焦条只是它的可见投影（判据不能只有投影那一半）。
    let 读: (() => 0 | 1) | undefined
    const 宿主 = await 备好("左右", (center) => {
      读 = () => center.activePane()
    })
    expect(读!()).toBe(0)
    const 右 = 宿主.querySelector<HTMLElement>("[data-slot='center-pane'][data-pane='1']")!
    右.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    await 歇一拍()
    expect(读!()).toBe(1)
  })

  /**
   * 接线：浮条挂在**中栏**上、锚点判内外用的是中栏那棵树。
   *
   * 判据走真 `window.getSelection()`（不是替身）：这条要钉的正是「生产默认那一路接上了」，
   * 换成替身就只证明组件自己能跑（同 `sidebar-sessions` 文件头那类口径）。
   */
  test("中栏里选中一段文字后松手 ⇒ 右下角出现浮条", async () => {
    const 有字注册表 = createViewRegistry()
    有字注册表.register({
      extensions: [".txt"],
      load: async () => () => <p data-slot="样文">可以选中的正文</p>,
    })
    function 现场() {
      const center = useCenterTabs()
      return (
        <>
          <button data-slot="备" onClick={() => center.open(甲, 0)} />
          <CenterSplit registry={有字注册表} />
        </>
      )
    }
    const 宿主 = mount(() => (
      <CenterTabsProvider initialModule="project">
        <现场 />
      </CenterTabsProvider>
    ))
    宿主.querySelector<HTMLElement>("[data-slot='备']")!.click()
    for (let i = 0; i < 50 && !宿主.querySelector("[data-slot='样文']"); i++) await 歇一拍()

    const 段 = 宿主.querySelector("[data-slot='样文']")!.firstChild!
    const 区 = window.getSelection()!
    区.removeAllRanges()
    const 范围 = document.createRange()
    范围.selectNodeContents(段)
    区.addRange(范围)

    window.dispatchEvent(new Event("mouseup"))
    expect(宿主.querySelector("[data-slot='selection-bar']")).not.toBeNull()

    区.removeAllRanges()
  })

  test("分屏两栏的冲突 tab 都能拿到注入的 去会话（FR-027 修复轮 1）", async () => {
    const 冲突文件 = JSON.stringify({
      version: 1,
      project: "case-001",
      records: [
        {
          id: "cf-0000000000000001",
          key: "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三不涉案",
          status: "待处理",
          type: "结论矛盾",
          confidence: "须处理",
          new_side: { path: "研判/人员研判报告.md", location: "结论", quote: "张三不涉案" },
          old_side: { path: "台账/人员台账.md", location: "P001", quote: "P001 状态=嫌疑人" },
          evidence: ["Z-017"],
          discovered_at: "2026-12-15T10:30:00+08:00",
          operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
          fingerprint: `sha256:${"a".repeat(64)}`,
          resolution: null,
        },
      ],
    })
    const 收到: Array<{ 文本: string; sessionId: string | null | undefined }> = []
    function 现场() {
      const center = useCenterTabs()
      return (
        <button
          data-slot="备"
          onClick={() => {
            center.open({ module: "project", title: "冲突甲", path: "case://p-1/conflicts/all" }, 0)
            center.open({ module: "project", title: "冲突乙", path: "case://p-2/conflicts/all" }, 1)
            center.splitPane("左右")
          }}
        />
      )
    }
    const 宿主 = mount(() => (
      <CenterTabsProvider initialModule="project">
        <现场 />
        <CenterSplit
          registry={空注册表}
          load={async () => ({ type: "text", content: 冲突文件 })}
          去会话={(文本, sessionId) => 收到.push({ 文本, sessionId })}
        />
      </CenterTabsProvider>
    ))
    宿主.querySelector<HTMLElement>("[data-slot='备']")!.click()
    for (let i = 0; i < 100 && 宿主.querySelectorAll("[data-slot='case-conflict-go-session']").length < 2; i += 1)
      await 歇一拍()
    const 按钮们 = [...宿主.querySelectorAll<HTMLButtonElement>("[data-slot='case-conflict-go-session']")]
    expect(按钮们.length).toBe(2)
    按钮们[0]?.click()
    按钮们[1]?.click()
    expect(收到).toEqual([
      {
        文本: "冲突 cf-0000000000000001：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）",
        sessionId: null,
      },
      {
        文本: "冲突 cf-0000000000000001：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）",
        sessionId: null,
      },
    ])
  })
})

/**
 * 拖拽遮罩（2026-12-01）：分屏的分隔条与中栏 `看板.html` 预览（sandbox iframe）相邻，
 * 指针一进 iframe，父文档就收不到 mousemove / mouseup ⇒ 分隔条冻结、监听器泄漏。
 * 真栈复现与成因见 `components/drag-shield.tsx` 顶部；`three-pane.test.tsx` 有同族两条。
 */
describe("CenterSplit 拖拽遮罩", () => {
  const 取遮罩 = () => document.querySelector<HTMLElement>('[data-slot="drag-shield"]')

  test("左右分屏：按在手柄上铺遮罩（col-resize），mouseup 撤掉", async () => {
    const 宿主 = await 备好("左右")
    const 柄 = 宿主.querySelector<HTMLElement>("[data-component='resize-handle']")!
    expect(取遮罩() === null).toBe(true)

    柄.dispatchEvent(new MouseEvent("mousedown", { clientX: 300, bubbles: true }))

    const 遮罩 = 取遮罩()
    expect(遮罩 === null).toBe(false)
    expect(遮罩!.style.cursor).toBe("col-resize")

    document.dispatchEvent(new MouseEvent("mouseup"))
    expect(取遮罩() === null).toBe(true)
  })

  test("上下分屏：光标是 row-resize", async () => {
    const 宿主 = await 备好("上下")
    const 柄 = 宿主.querySelector<HTMLElement>("[data-component='resize-handle']")!
    柄.dispatchEvent(new MouseEvent("mousedown", { clientY: 300, bubbles: true }))

    const 遮罩 = 取遮罩()
    expect(遮罩 === null).toBe(false)
    expect(遮罩!.style.cursor).toBe("row-resize")

    document.dispatchEvent(new MouseEvent("mouseup"))
    expect(取遮罩() === null).toBe(true)
  })
})
