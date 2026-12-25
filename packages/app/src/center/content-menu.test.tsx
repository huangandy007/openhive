import { afterEach, describe, expect, test } from "bun:test"
import { toaster } from "@opencode-ai/ui/toast"
import { render } from "solid-js/web"
import { 内容菜单 } from "./content-menu"
import type { 选区读数 } from "./structured-selection"
import { 发送失败提示, 订阅会话输入, 订阅最近回复 } from "@/ai-session/send-to-session"
import { ToastRegion } from "@/utils/toast"

const 挂过的: Array<() => void> = []
afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  // 接线盒是模块级状态 ⇒ 谁登记谁收回（同 Task 1 那条口径）。反向读取口一并收回。
  订阅会话输入(undefined)
  订阅最近回复(undefined)
  // toast 的 store 是模块级 ⇒ 不清的话上一条的提示会残到下一条（同 file-tree 那条口径）。
  toaster.clear()
})

function 挂(取选区: () => string) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(render(() => <内容菜单 取选区={取选区}><div data-slot="内容区">正文</div></内容菜单>, 宿主))
  return 宿主
}

/**
 * 挂一棵树 ＋ **真 toast 区域**——要断提示，就得先把提示的落点挂起来（订阅者要先在）。
 * 配方见 `file-tree.test.tsx` 的 `挂带提示`：不 mock 任何模块，判据走 `showToast` → 真 toast 组件的真那条路。
 */
function 挂带提示(取选区: () => string) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(
    render(
      () => (
        <>
          <ToastRegion v2={false} />
          <内容菜单 取选区={取选区}>
            <div data-slot="内容区">正文</div>
          </内容菜单>
        </>
      ),
      宿主,
    ),
  )
  return 宿主
}

/**
 * 挂一棵**带行级载荷**的树（2026-11-08：档案里的关系/事件行带 `data-copy`）。
 *
 * 选区对象由用例注入：`happy-dom` 的 Selection 与真浏览器不同，判「范围碰到哪些行」
 * 只能靠替身（同 `sheet-grid.test.tsx` 的拖选口径）。
 */
function 挂结构(取选区: () => string, 取选区对象: () => 选区读数 | null) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(
    render(
      () => (
        <内容菜单 取选区={取选区} 取选区对象={取选区对象}>
          <div data-slot="内容区">
            <div data-copy="出 → 甲（手机号）· 转账">
              <span>出 → 甲</span>
            </div>
            <div data-copy="← 入 乙（人）· 亲属">
              <span>← 入 乙</span>
            </div>
          </div>
        </内容菜单>
      ),
      宿主,
    ),
  )
  return 宿主
}

const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))
/** 菜单渲染在 Portal 里（`document.body`），不在宿主里。 */
const 菜单 = () => document.querySelector("[data-component='context-menu-content']")

/** 在内容区上派一次右键。happy-dom 没有真实指针，直接派事件。 */
function 右键(宿主: HTMLElement) {
  const 目标 = 宿主.querySelector("[data-slot='内容区']")!
  目标.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }))
}

/** 点菜单里叫这个名字的那一项。找不到就抛——`find` 返回 `undefined` 时静默下去就是空转（`#005-38`）。 */
function 点项(名: string) {
  // ⚠️ `querySelectorAll<HTMLElement>`：不写 `as HTMLElement`——oxlint 的 `no-unsafe-type-assertion`
  // 会记一笔（同 `session-list.test.tsx` 那条口径）。
  const 项 = [...document.querySelectorAll<HTMLElement>("[data-slot='context-menu-item']")].find((el) =>
    el.textContent?.includes(名),
  )
  if (!项) throw new Error(`菜单里没有「${名}」这一项`)
  // ⚠️ Kobalte 的选择发生在 `pointerup`（`menu-item-base` 的 `onPointerUp`：`e.button === 0`
  // ⇒ `onSelect()`），`.click()` 触发不到 ⇒ 走真实指针序列（同 `file-tree.test.tsx` 的 `点菜单项`）。
  for (const 类型 of ["pointerdown", "pointerup"])
    项.dispatchEvent(new PointerEvent(类型, { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }))
}

describe("中栏右键菜单", () => {
  test("没选中 ⇒ 不接管，菜单不出来（放行浏览器原生菜单）", async () => {
    const 宿主 = 挂(() => "   ")
    右键(宿主)
    await 落定()
    expect(菜单() === null).toBe(true)
  })

  test("有选中但右键落在可编辑控件（textarea / input / contenteditable）⇒ 不接管，放行原生菜单", async () => {
    const 宿主 = document.createElement("div")
    document.body.appendChild(宿主)
    挂过的.push(
      render(
        () => (
          <内容菜单 取选区={() => "选中的文字"}>
            <div data-slot="内容区">
              <textarea data-slot="多行输入" value="选中的文字" />
              <input data-slot="单行输入" value="选中的文字" />
              <div data-slot="富文本" contentEditable>
                <span data-slot="富文本子节点">选中的文字</span>
              </div>
            </div>
          </内容菜单>
        ),
        宿主,
      ),
    )

    const 目标们 = [
      宿主.querySelector<HTMLElement>("[data-slot='多行输入']"),
      宿主.querySelector<HTMLElement>("[data-slot='单行输入']"),
      宿主.querySelector<HTMLElement>("[data-slot='富文本子节点']"),
    ]
    for (const 目标 of 目标们) {
      expect(目标 === null).toBe(false)
      if (目标 === null) continue
      const 事件 = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
      const 未被取消 = 目标.dispatchEvent(事件)
      await 落定()
      // 原生菜单接管：中栏自定义菜单不得出现，也不能 preventDefault 吞掉编辑菜单。
      expect(菜单() === null).toBe(true)
      expect(未被取消).toBe(true)
      expect(事件.defaultPrevented).toBe(false)
    }
  })

  test("有选中 ⇒ 菜单出来，且有两项", async () => {
    const 宿主 = 挂(() => "张三\t1200")
    右键(宿主)
    await 落定()
    // ⚠️ 别把 DOM 节点直接喂给 `expect(...)`：`expect(节点).toBeNull()` 一旦红了会把整轮
    // `bun test` 挂死（不是红，是哑，`LEARNINGS #005-01`）⇒ 一律比较**布尔**。
    const 面板 = 菜单()
    expect(面板 === null).toBe(false)
    const 文案 = 面板?.textContent ?? ""
    expect(文案).toContain("复制")
    expect(文案).toContain("发送到会话")
  })

  test("点「发送到会话」⇒ 选中的那段进了接线盒那头的收件口", async () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 宿主 = 挂(() => "张三\t1200")
    右键(宿主)
    await 落定()
    点项("发送到会话")
    expect(收到).toEqual(["张三\t1200"])
  })

  /** 判据 8 的右键那一支：超限**一个字都不发**（拖拽那一支在 Task 3 的 (b)）。 */
  test("选中超过 50 行 ⇒ 一个字都不发", async () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 五十一行 = Array.from({ length: 51 }, (_, i) => `第${i}行`).join("\n")
    const 宿主 = 挂(() => 五十一行)
    右键(宿主)
    await 落定()
    点项("发送到会话")
    expect(收到.length).toBe(0)
  })

  /**
   * 判据 8 的右键那一支的「提示」半。与旁边「一个字都不发」那条**各守一个生产语句**：
   * 那条守「超限无副作用插入」（`content-menu.tsx` 里 `发送到会话` 拒了之后收件口一次都没被调），
   * 这条守 `content-menu.tsx:59` 的 `showToast` 那一行（屏幕真的弹「行数超限」那句）。
   * 真 toast 组件那条路，配方见 `file-tree.test.tsx` 的 `挂带提示`。
   */
  test("选中超过 50 行 ⇒ 屏幕上出现提示", async () => {
    // 登记一个收件口 ⇒ 让 `发送到会话` 走到「数行」那一查（否则无收件口会先判「没有会话」，
    // 提示就成了另一句——`发送到会话` 的顺序是「先查收件口 → 再查行数」）。
    订阅会话输入(() => {})
    const 五十一行 = Array.from({ length: 51 }, (_, i) => `第${i}行`).join("\n")
    const 宿主 = 挂带提示(() => 五十一行)
    右键(宿主)
    await 落定()
    点项("发送到会话")
    await 落定()

    // 断在**字符串**上、不把 DOM 节点交给 `expect`（`LEARNINGS #005-01`）。
    expect(document.body.textContent ?? "").toContain(发送失败提示("行数超限"))
  })

  /**
   * 2026-11-08 用户提出：档案里的关系/事件行拖选后右键复制 / 发送到会话。
   *
   * 关系行是七格网格，浏览器原生的跨块选区文本是「一格一行」⇒ 一行数据变成七行文字。
   * 跨 ≥2 行时改用行上的 `data-copy`（每行一条）；只在一行内选几个字时**不接管**，
   * 保留原生精确文本（用户可能只想要那个号码）。
   */
  test("选区跨两行 ⇒ 发送的是每行一条的结构化载荷，不是七格拼出来的文字墙", async () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 宿主 = 挂结构(
      // 浏览器原生会给的「文字墙」：故意与期望载荷不同，断言才能分辨走的是哪条路。
      () => "出 → 甲\n← 入 乙\n甲\n乙",
      () => {
        const 行们 = [...document.querySelectorAll("[data-copy]")]
        const 集 = new Set<Node>(行们)
        return { rangeCount: 1, isCollapsed: false, getRangeAt: () => ({ intersectsNode: (node: Node) => 集.has(node) }) }
      },
    )
    右键(宿主)
    await 落定()
    点项("发送到会话")
    expect(收到).toEqual(["出 → 甲（手机号）· 转账\n← 入 乙（人）· 亲属"])
  })

  test("没选区、右键点在带 data-copy 的行上 ⇒ 菜单出来，发送的就是这一行", async () => {
    const 收到: string[] = []
    订阅会话输入((文本) => 收到.push(文本))
    const 宿主 = 挂结构(
      () => "",
      () => null,
    )
    // 右键落在行内的子元素上：载荷要能顺着 `closest` 找到那一行。
    const 目标 = 宿主.querySelector("[data-copy] span")!
    目标.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }))
    await 落定()
    expect(菜单() === null).toBe(false)
    点项("发送到会话")
    expect(收到).toEqual(["出 → 甲（手机号）· 转账"])
  })

  /** 判据 7 的**后半**：右栏没开会话 ⇒ 屏幕弹那句提示（真 toast 组件那条路，配方见 `file-tree.test.tsx`）。 */
  test("右栏没开会话 ⇒ 点「发送到会话」屏幕上出现提示", async () => {
    // 不登记收件口（`订阅会话输入` 不调）⇒ 右栏没开会话。走 `挂带提示`（并排挂真 toast 区域）。
    const 宿主 = 挂带提示(() => "张三\t1200")
    右键(宿主)
    await 落定()
    点项("发送到会话")
    await 落定()

    // 断在**字符串**上、不把 DOM 节点交给 `expect`（`LEARNINGS #005-01`：红的实得值是节点会把整轮挂哑）。
    expect(document.body.textContent ?? "").toContain(发送失败提示("没有会话"))
  })

  /**
   * 判据 7 的**前半**（不插入）已由 Task 1 的单测钉住（`发送到会话` 无收件口 ⇒
   * `{ok:false, 原因:"没有会话"}`，且收件口一次都没被调）。
   *
   * 判据 7 的**后半**（那句提示文案）已由本文件上面那条「右栏没开会话 ⇒ 点『发送到会话』
   * 屏幕上出现提示」钉住——走 `showToast` → 真 toast 组件的真那条路（配方见
   * `file-tree.test.tsx` 的 `挂带提示`：并排挂 `<ToastRegion v2={false} />`、断
   * `document.body.textContent` 含 `发送失败提示("没有会话")`）。
   *
   * 历史说明（2026-10-14 plan 预检）：本来想加一条「右栏没开会话 ⇒ 点下去不抛」，但那是一条
   * **没有任何断言**的用例 —— 它不会红、不会绿出信息，只是"跑过了"。本 skill 的评审规则
   * 点名这种形状是缺陷（a test that asserts nothing），按规则删掉了它。
   */
})
