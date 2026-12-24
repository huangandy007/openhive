import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import { createRoot, createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { setV2Toast, ToastRegion } from "@/utils/toast"
import { toasterV2 } from "@opencode-ai/ui/v2/toast-v2"
import { FileTree, type FileTreeAction, type FileTreeProps } from "./file-tree"
import type { CaseMaterialsApi } from "./case-materials-api"
import { createCaseMaterials } from "./case-materials-state"
import { 假材料状态, 视图行 } from "./case-materials.test-support"

/**
 * 挂一棵树——**外面套着 `DialogProvider`**（2026-10-11 起）。
 *
 * 新建 / 删除改走弹窗之后，`FileTree` 要用 `useDialog()`，而它在没有 Provider 时**抛错**
 * （`context/dialog.tsx`：刻意的，不是静默 `undefined`）。app 里那层 Provider 挂在
 * `app.tsx`，覆盖整个工作台；这里补上同一层，测试与真栈的组件树才是同一棵树。
 *
 * ⚠️ `render()` 返回的 dispose **必须记账**（`LEARNINGS #005-03` 的老账，这次换了个咬法）：
 * 弹窗关闭是**延迟 100ms 卸载**的（`context/dialog.tsx` 的 `close`），那条定时器挂在
 * `DialogProvider` 的 owner 上——**不卸载 Provider，它就会在下一条用例执行到一半时开火**，
 * 去 `cleanNode` 一棵已经被 `afterEach` 抹掉的树，抛
 * `Failed to execute 'removeChild' on 'Node'`，而且**记在下一条用例头上**（实测：红的是
 * 「重命名输入条敲 Escape」那条，与弹窗毫无关系）。先卸载、再擦 body，定时器就被
 * `onCleanup` 一并清掉了。
 */
const 挂过的: Array<() => void> = []

function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  挂过的.push(render(() => <DialogProvider>{element()}</DialogProvider>, host))
  return host
}

const 槽 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot='${slot}']`)
const 全槽 = (host: HTMLElement, slot: string) =>
  [...host.querySelectorAll<HTMLElement>(`[data-slot='${slot}']`)]
const 文本 = (host: HTMLElement, slot: string) => 槽(host, slot)?.textContent?.trim()
const 按钮 = (host: HTMLElement, slot: string) => host.querySelector<HTMLButtonElement>(`[data-slot='${slot}']`)

/**
 * 某槽位**不存在**吗？——返回**布尔**，不是节点。
 *
 * ⚠️ 不能图省事写成 `expect(槽(host, "x")).toBeNull()`：**那条断言红了会把整轮测试挂死**
 * （机制与四条探针实测见 `project-anchor.test.tsx` 同名辅助函数、`LEARNINGS #005-01`）。
 */
const 无槽 = (host: HTMLElement, slot: string) => 槽(host, slot) === null

/**
 * 工具栏六个入口的**顺序**（设计 §6.1 的表格顺序即优先级）。
 *
 * 用 `data-action` 选而不是 `data-slot`：六项是**同一种东西**（工具栏入口），差别只在动作，
 * 而它们的元素还不一样（搜索是 `input`，其余是 `button`）——分成六个槽位名会让断言写成一堆
 * 「谁在谁前面」的碰运气。
 */
const 工具栏 = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>("[data-action]")].map((el) => el.getAttribute("data-action"))

/** 工具栏里某一个动作的元素。 */
const 动作 = (host: HTMLElement, action: FileTreeAction) =>
  host.querySelector<HTMLElement>(`[data-action='${action}']`)

/** 树里当前**可见**的行（折叠、搜索都是通过「行在不在」体现的）。 */
const 行 = (host: HTMLElement) => 全槽(host, "file-tree-row")

/** 可见行的路径，**按渲染顺序**。 */
const 路径 = (host: HTMLElement) => 行(host).map((el) => el.getAttribute("data-path"))

/** 某一行的名字（目录靠它判「收起后子项不见了」）。 */
const 行名 = (el: HTMLElement) => el.querySelector("[data-slot='file-tree-name']")?.textContent?.trim()

/**
 * 按名字取一行。**找不到就抛**（2026-10-11 加固）。
 *
 * ⚠️ 同层节点的**排序随 locale 变**（`file-tree-v2-model.ts` 用 `localeCompare`；本机实测是**拼音序**：
 * `["乙","甲"]` → `["甲","乙"]`、`["话单.csv","笔记.md"]` → `["笔记.md","话单.csv"]`，2026-10-06 探针）。
 * 所以「两个同层文件谁在前面」在本机测得出来、在别的机器/CI 上不一定 ⇒ 断言一律**按名字找**，
 * 只有「目录排在文件前」这一条是 model 自己用 `type` 定死的，才敢直接比顺序数组。
 *
 * ## 为什么原来是 `find()`（回 `undefined`）、现在要抛
 *
 * 因为它原先回 `undefined` 时，**「这一行根本不在树上」会被下游全部吞掉、而且吞得很像绿**：
 * `右键(undefined)` 派不出事件 ⇒ 菜单压根没开 ⇒ `菜单项(action)` 是 `undefined` ⇒ 任何形如
 * `expect(项禁用(x)).toBe(false)` 的判据读成 `false` ⇒ **用例绿着通过**。
 *
 * 这不是假想：2026-10-11 实测，⑦-5（默认全收缩）把**同一文件里两条**引用嵌套行（`话单.csv`）的
 * 用例变成了这种行为——整轮 `96 pass / 0 fail`，两条判据**一个都没在测东西**。发现手段就是把这里
 * 改成抛（一次跑出 2 条红，逐条都对得上）。同族见 `LEARNINGS #005-36`（前提过期会**红**）——
 * 那条是响的，这条是**哑的**，哑的只有靠「取不到就抛」才听得见。
 *
 * ⚠️ 由此得到一条规矩：**引用深层行的用例要自己立前提**（`动作(host,"expand-all")?.click()`），
 * 默认值将来再翻面时，它们会**响**地红在前提上，而不是静静地空转。
 */
const 行按名 = (host: HTMLElement, name: string) => {
  const 找到 = 行(host).find((el) => 行名(el) === name)
  // 找不到就**抛**，不是回 `undefined`（2026-10-11 加固，理由见下）。
  if (!找到) throw new Error(`这一行不在树上：找不到名为「${name}」的行，此刻可见的是 ${JSON.stringify(路径(host))}`)
  return 找到
}

/**
 * 挂一棵树并把深层行**全展开**。
 *
 * ⚠️ 树默认**全收缩**（用户第 5 条，⑦-5）⇒ `资料/a.txt` 这类行压根不在树上，`行按名` 会**抛**
 * （那正是它的用处，`#005-38`）。凡引用深层行的用例都得自己立这一步前提——本文件 `行按名`
 * 上面那条规矩就是这么写的。**不许靠静默兜底蒙过去。**
 *
 * ⚠️ 展开**不改选中集**——本次新增的东西不掺进这一步里。
 */
function 挂全开(paths: readonly string[]) {
  const host = mount(() => <FileTree paths={paths} />)
  动作(host, "expand-all")?.click()
  return host
}

/**
 * 按**路径**取一行（不是按名字）。找不到就**抛**。
 *
 * 这一组用例一律用路径：`data-path` 是契约本身那个值（`file-tree.tsx` 的 `落点()` 与真栈定位器
 * 都用它），而名字在同一棵树里可能重名、同层顺序又随 locale 变（`file-tree-v2-model` 用
 * `localeCompare`）⇒ 按名找会写出「只在我这台机器上对」的断言。
 */
function 行按路径(host: HTMLElement, path: string) {
  const 找到 = 行(host).find((el) => el.getAttribute("data-path") === path)
  if (!找到) throw new Error(`这一行不在树上：找不到 ${path}，此刻可见的是 ${JSON.stringify(路径(host))}`)
  return 找到
}

/**
 * 点树里某一行，带修饰键。
 *
 * ⚠️ 走**原生派发**而不是 `.click()`：`.click()` 交不出 `ctrlKey` / `shiftKey`
 * （`MouseEvent` 的构造参数在 `HTMLElement.click()` 里是写死的全 `false`）。
 */
function 点行(host: HTMLElement, path: string, 修饰: { ctrl?: boolean; shift?: boolean } = {}) {
  行按路径(host, path).dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: 修饰.ctrl === true,
      shiftKey: 修饰.shift === true,
    }),
  )
}

/** 当前可见行的路径（滤掉 `null`，好让断言下标拿到的是 `string`）。 */
const 可见序 = (host: HTMLElement) => 路径(host).filter((p): p is string => p !== null)

/** 目录行的开合箭头（文件行没有）。开合归它，选中归行本身——见「展开 / 收起」那组最后一条。 */
const 箭头 = (el: HTMLElement | undefined) => el?.querySelector<HTMLElement>("[data-slot='file-tree-chevron']")

/** 搜索框（用 `instanceof` 收窄，不用 `as`——`no-unsafe-type-assertion` 会拦）。 */
const 搜索框 = (host: HTMLElement) => {
  const el = 动作(host, "search")
  return el instanceof HTMLInputElement ? el : undefined
}

/** 往搜索框里敲字（`InputEvent` 不冒泡就传不到 `onInput`，所以要显式 `bubbles`）。 */
const 输入 = (host: HTMLElement, 词: string) => {
  const box = 搜索框(host)
  if (!box) return
  box.value = 词
  box.dispatchEvent(new Event("input", { bubbles: true }))
}

/** 对某一行按一个键。 */
const 按键 = (el: HTMLElement | undefined, key: string) => {
  el?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
}

/**
 * 取一根**内联输入条**（新建 / 重命名那两根，T018）——用 `instanceof` 收窄成 `HTMLInputElement`。
 *
 * ⚠️ 不在就**抛**，不静默跳过：这几条用例判的是「打完字之后发生了什么」，前提没了还往下走，
 * 红会落在断言上、看着像「回调没喊」（`#004-14`：先立前提再判果）。
 */
const 输入条 = (host: HTMLElement, slot: string) => {
  const el = 槽(host, slot)
  if (!(el instanceof HTMLInputElement)) throw new Error(`输入条 ${slot} 不在——这条用例的前提不成立（#004-14）`)
  return el
}

/**
 * 往输入条里打字。`InlineInput` 的 `onInput` 读的是 `event.currentTarget.value`
 * （同 `inline-rename-input.test.tsx`），所以先落值、再派一个**冒泡**的 `input`。
 */
const 条里打字 = (host: HTMLElement, slot: string, 值: string) => {
  const el = 输入条(host, slot)
  el.value = 值
  el.dispatchEvent(new Event("input", { bubbles: true }))
  return el
}

/** 对输入条按一个键（Enter ＝ 交 / Escape ＝ 撤，语义在 `inline-rename-input.tsx`）。 */
const 条里敲 = (el: HTMLElement, key: string) => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
}

/**
 * ── 弹窗的探针（新建 / 删除，2026-10-11）─────────────────────────────────────
 *
 * 与右键菜单同理：弹窗是 `dialog.show()` 传送到 `document.body` 的（`context/dialog.tsx` 的
 * `Kobalte.Portal`），**不在** host 里 ⇒ 一律查 `document`，且 `afterEach` 必须清 body。
 *
 * ⚠️ `dialog.show()` 里那层 `startTransition` 让弹窗**晚一拍**才落下来 ⇒ 点完入口要先
 * `await 歇一拍()` 再查，同步查必然读到「还没有弹窗」。
 *
 * ⚠️ 输入框按 **`TextInputV2` 自己的**槽位查，不按我们传的 `data-slot`：它把
 * `data-slot="text-input-v2-input"` 写在 `{...inputProps}` **之后**，调用方传的名字被**静默覆盖**
 * （`LEARNINGS #005-22` 的 `ContextMenuTrigger` 同病）。
 */
const 弹窗框 = () => {
  const el = document.body.querySelector<HTMLInputElement>("[data-slot='file-create-dialog'] input")
  if (!el) throw new Error("弹窗里没有输入框——这条用例的前提不成立（`#004-14`：先立前提再判果）")
  return el
}

/** 在弹窗的输入框里填一个名字。 */
const 弹窗填 = (名: string) => {
  const el = 弹窗框()
  el.value = 名
  el.dispatchEvent(new Event("input", { bubbles: true }))
  return el
}

/** 提交弹窗里的表单（`ButtonV2 type="submit"` 在 happy-dom 里点不出一条 `submit`，故直接派发）。 */
const 弹窗提交 = () => {
  const form = document.body.querySelector<HTMLFormElement>("[data-slot='file-create-dialog']")
  if (!form) throw new Error("弹窗里没有表单——这条用例的前提不成立（`#004-14`）")
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
}

/** 有弹窗吗——断在**布尔**上（`#005-01`：实得值是节点会把整轮挂哑）。 */
const 有新建弹窗 = () => document.body.querySelector("[data-slot='file-create-dialog']") !== null

/**
 * ── 删除弹窗的探针（2026-10-11，⑦-③）────────────────────────────────────────
 *
 * 与新建弹窗同一套壳、同一套坑（`startTransition` 晚一拍 ⇒ 点完入口要 `await 歇一拍()`；
 * 查 `document` 不查 host），但**要钉的判据不是同一条**：新建那条钉「名字交出去了」，
 * 这条钉「删的是谁」＋「它**不在文件树栏里**」。
 *
 * ⚠️ 后一条是本次改动的**要害**。改之前它不是弹窗，是**内联**在 `file-tree` 栏最底部的整栏宽横幅
 * ——真栈实测：宽 262（＝ 与工具栏同宽，整栏宽），上 813 而树区域止于 809 ⇒ 它在**树区域之外**，
 * 与用户刚点的那一行隔了整棵树（读数见 `state.md` ⑦-③）。「落进 `document.body`、**不在 host 里**」
 * 正是「它不再占文件树栏的布局」这条结构判据在组件层的替身（几何在 happy-dom 里量不出来，`#006-06`）。
 */
const 删弹窗内 = (slot: string) => document.body.querySelector<HTMLElement>(`[data-slot='${slot}']`)
const 有删除弹窗 = () => 删弹窗内("file-delete-dialog") !== null

/**
 * ── 「＋」那个浮层菜单的探针（2026-10-11）────────────────────────────────────
 *
 * 它与右键菜单、弹窗同为 `Kobalte.Portal` 传送到 body 的浮层（`@opencode-ai/ui/dropdown-menu`
 * 的 `Content`），**不在** host 里 ⇒ 查 `document`。
 *
 * 「它**不在** host 里」本身就是要钉的判据：上一版的「下拉」是长在工具栏**流里**的一个
 * `position: static` 块——真栈实测它把树整体往下推了 58px，且点界面任何地方都不关
 * （`create-plus-probe.spec.ts` 读数，见 `state.md` ⑦-②）。浮层一旦进了 body，就不可能再
 * 占树的布局。几何在 happy-dom 里量不出来（`#006-06`），这条结构判据是它在组件层的替身。
 */
const 浮层 = (slot: string) => document.body.querySelector<HTMLElement>(`[data-slot='${slot}']`)

/**
 * 「＋」那个浮层菜单**开着吗**——断在布尔上（`#005-01`）。
 *
 * ⚠️ 判据是 **`data-expanded`**，**不是「节点在不在」**：Kobalte 的 `Content` 外面套着一层
 * `Presence`，它等**退场动画**收尾才摘节点，而组件测试里一张样式表都没加载 ⇒ 那个
 * `animationend` 永远不来 ⇒ 节点**一直挂着**。本次实测：关掉 800ms 后节点还在，只是从
 * `data-expanded` 换成了 `data-closed`。拿「节点在不在」当「关没关」，会红成
 * 「点外面根本关不掉」——**而那正是这一条要否掉的缺陷**，一个会让假红伪装成真缺陷的判据。
 *
 * 「关掉之后它在不在 host 里」是另一码事，由 `无槽(host, …)` 单独钉（结构判据）。
 * 同文件里右键菜单那条 `有菜单()` 早就用的是 `data-expanded`，这里与它一致。
 */
const 菜单开着 = () => 浮层("file-tree-create-menu")?.hasAttribute("data-expanded") ?? false

/**
 * 菜单里的一行，按 `data-create-kind` 取。
 *
 * ⚠️ **不能用 `data-slot`**：`@opencode-ai/ui/dropdown-menu` 的 `DropdownMenuItem` 把
 * `data-slot="dropdown-menu-item"` 写在 `{...rest}` **之后** ⇒ 调用方传的名字被**静默覆盖**，
 * 那个名字在 DOM 里**从来不存在**（`#005-22` 的 `ContextMenuTrigger` 是同一个病：一条查它的
 * 用例会从写下那天起空转）。换一个不在折衷名单里的属性名，它才原样落地。
 * （`Content` 那边没这问题——它写的是 `data-component`，与 `data-slot` 不撞。）
 */
const 菜单行 = (kind: "file" | "directory") =>
  document.body.querySelector<HTMLElement>(`[data-create-kind='${kind}']`)

/**
 * 点开工具栏的「＋」。
 *
 * ⚠️ Kobalte 的菜单触发器认的是 **`pointerdown`**，不是 `click`——`menu-trigger` 里写着
 * `!disabled && e.pointerType !== "touch" && e.button === 0` 才 `context.toggle(true)`。
 * 派一个真实的指针序列（同下面 `点菜单项` 的写法），别用 `.click()`。
 */
const 点加号 = (host: HTMLElement) => {
  const el = 动作(host, "create")
  if (!el) throw new Error("工具栏没有「＋」——这条用例的前提不成立（`#004-14`：先立前提再判果）")
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }))
}

/**
 * 选中浮层菜单里的一行。
 *
 * ⚠️ 同理，选择发生在 **`pointerup`** 上（`menu-item-base` 的 `onPointerUp`：`e.button === 0`
 * ⇒ `onSelect()`）；少了按下那一下，`createSelectableItem` 的前置不成立。
 */
const 点菜单行 = (kind: "file" | "directory") => {
  const el = 菜单行(kind)
  if (!el) throw new Error(`浮层菜单里没有「${kind}」那一行——前提不成立（\`#004-14\`）`)
  for (const 类型 of ["pointerdown", "pointerup"])
    el.dispatchEvent(new PointerEvent(类型, { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }))
}

/**
 * 等浮层**收掉**——条件轮询，不是定时等待。
 *
 * ⚠️ 「关没关」不能用固定的一拍去断：Kobalte 的收起**不在同一次同步里**（菜单项的
 * `closeOnSelect` 先排一个 `setTimeout(…, 0)`，`DismissableLayer` 那侧也有自己的收尾），
 * 5ms 的定值碰的是「刚好够」还是「刚好不够」。本次实测它的**红法**是：判据一律读成
 * `Received: false`（＝还开着），看着像「点外面根本关不掉」——**正是这一条要否掉的那个缺陷**。
 * 一个会把「假红」伪装成「真缺陷」的定值必须换掉（`#006-17`：为被测属性搭的前置条件自己可能不成立）。
 *
 * 轮空也**不抛**：让下面那条断言去红，报出「等了两百毫秒它还开着」这个事实。
 */
const 等浮层收掉 = async () => {
  for (let i = 0; i < 40 && 菜单开着(); i++) await new Promise((r) => setTimeout(r, 5))
}

/** 造路径数据——形状就是 `buildFileTreeV2Model` 收的那个 `readonly string[]`，不经任何后端。 */
const 树 = (...paths: string[]) => paths

/** 一个待上传的文件（内容不重要，`name` 是判据里能看见的那一项）。 */
const 一件 = (name: string) => new File(["甲"], name)

/**
 * 派发一次「从桌面拖进来」的事件。
 *
 * ⚠️ happy-dom **没有 `DragEvent`**（`dual-file-tree.test.tsx` 的实测：`DataTransfer` 有、
 * `DragEvent` 无），而这里**非得**有个交得出 `File` 的 `dataTransfer` 不可——与那边「连它都不必造」
 * 的情形不同（那边判据不读 payload）。所以拿裸 `Event` 顶着，再挂一个只有产品码会读的那两样
 * （`types` 与 `files`）的替身。产品码对 `dataTransfer` 一律用可选链，正是为了这里进得来。
 *
 * 返回造出来的事件：`dragover` 那一条要判 `defaultPrevented`（不 `preventDefault` 就不会有 `drop`）。
 */
function 拖入(
  el: HTMLElement | null | undefined,
  type: "dragover" | "drop",
  物: { types?: readonly string[]; files?: readonly File[] } = {},
) {
  if (!el) throw new Error("拖拽落点不在——这条用例的前提不成立（`#004-14`：先立前提再判果）")
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "dataTransfer", {
    value: { types: 物.types ?? ["Files"], files: 物.files ?? [一件("话单.csv")] },
  })
  el.dispatchEvent(event)
  return event
}

/**
 * 派一次**同树**拖拽（`dragstart` / `dragover` / `drop` / `dragend`）。
 *
 * 与 `拖入` 分开：那条造的是**跨进程**拖拽（`dataTransfer.types` 含 `"Files"`，判据读 `files`），
 * 这条走的是同树那一支——同树判据**不读 payload**（只认组件自己的信号），所以连 `dataTransfer`
 * 都不必挂。产品码对 `dataTransfer` 一律可选链，正是为了这里进得来。
 *
 * 返回造出来的事件：`dragover` 那一条要判 `defaultPrevented`（不 `preventDefault` 就不会有 `drop`）。
 */
function 同树拖(el: HTMLElement | null | undefined, type: "dragstart" | "dragover" | "drop" | "dragend") {
  if (!el) throw new Error("拖拽落点不在——这条用例的前提不成立（`#004-14`：先立前提再判果）")
  const event = new Event(type, { bubbles: true, cancelable: true })
  el.dispatchEvent(event)
  return event
}

/**
 * 挂一棵**全展开**的树（同 Task 2 的 `挂全开`），并记下 `onMoveTo` 收到的每一批。
 *
 * ⚠️ **必须全展开**：树默认全收缩（用户第 5 条）⇒ `资料/a.txt` 这类深层行压根不在树上，
 * `行按路径` 会**抛**。**不许靠静默兜底蒙过去**（`#005-38`）。
 */
function 挂可搬(paths: readonly string[]) {
  const 收到: Array<[readonly string[], string]> = []
  const host = mount(() => <FileTree paths={paths} draggable onMoveTo={(路径们, dir) => 收到.push([路径们, dir])} />)
  动作(host, "expand-all")?.click()
  return { host, 收到 }
}

/** **一次完整手势**：在某行起拖，落到某行（或 region）松手。 */
function 拖到(host: HTMLElement, 起路径: string, 落点路径: string | undefined) {
  同树拖(行按路径(host, 起路径), "dragstart")
  const 落 = 落点路径 === undefined ? 槽(host, "file-tree-region") : 行按路径(host, 落点路径)
  同树拖(落, "dragover")
  同树拖(落, "drop")
  同树拖(行按路径(host, 起路径), "dragend")
}

/**
 * 文件树（FR-005 / `2026-09-11-项目管理-design.md` §6）：工具栏 + 树本体。
 *
 * 与 `ProjectAnchor` / `ProjectPanel` 同口径——**受控组件**：路径由 `paths` prop 给、动作只喊
 * 回调，于是**不需要 `useFile()`**（上游 `components/file-tree-v2.tsx` 要，那是六层 provider，
 * D0-2 的「包一层、底座取 v2 **纯函数** model」正是为了绕开它）。展开 / 搜索 / 选中是**纯 UI 状态**，
 * 落在组件内部（同 `ProjectPanel` 的 tab）；路径与三个动作走 props。
 *
 * happy-dom **没有 CSS 引擎**，所以钉的全是**结构不变量**（槽位、顺序、可见行、点了通知谁），
 * 不是像素——「图标画得对不对」「缩进多少 px」一个都没钉。
 *
 * ## 与 T009 的边界
 *
 * 本 task 交付**选中机制本身**（点一行 ⇒ 它被选中）与三个动作的**接缝**（`onCreate` /
 * `onRename` / `onDelete` 喊给调用方）。**「选中后点亮、未选中置灰」的视觉门禁与删除二次确认
 * 属 T009**——本 task 的禁用态只有一条判据：**未接线就禁用**（同 T005 三个按钮、T006 两个新建键）。
 */
describe("FileTree 文件树（FR-005）", () => {
  /**
   * Kobalte 的菜单 Portal 到 `document.body`、且关闭后**不卸载**（退场动画在 happy-dom 里
   * 永不结束）⇒ 不清就会串到下一条测试，而下面的 `菜单内容()` 查的是**整个 document**。
   */
  /**
   * 三步，**顺序不能换**：① 先卸载 ② 让出一拍宏任务 ③ 再擦 body。
   *
   * ① 先卸载：弹窗那条 100ms 定时器挂在 `DialogProvider` 的 owner 上，不卸载就会在下一条
   * 用例里开火（见 `mount`）。
   *
   * ② **为什么中间要空出一拍**（2026-10-11 实测，不是顺手加的）：上一条用例**开着菜单**被卸掉时，
   * 拆掉菜单的收尾会**晚一拍**去 `focus()` 一次 `document.body`（happy-dom 于是在 `body` 上
   * 派一个 `focusin`）。而 Kobalte 的 `createInteractOutside` 在 `document` 上 capture 收 `focusin`
   * （`chunk/MGQGUY64.jsx:41-46`）——`body` 既不在菜单内容里、也不在被豁免的触发器里 ⇒ 判成
   * **「焦点走到外面」⇒ 立刻 dismiss**。
   *
   * 于是受害的是**下一条用例**：它刚右键开出来的菜单会在同一拍里被这个幽灵事件关掉。
   * 实测（只跑「点外面收掉」那组）：上一条**不跑**时事件录是 `["focusin@div[]"]`（只有菜单自己
   * 拿焦点那次），菜单 `data-expanded` 停在 `true`；上一条**跑过**之后事件录多出 `focusin@body[]`，
   * 菜单 `data-expanded` 变 `false`——而这两次被测的**代码一字没改**。
   *
   * 让出的这一拍把那个幽灵 `focusin` 消化在**没有菜单开着**的时候，事件落了空，下一条用例看到
   * 的是干净的焦点账。（`LEARNINGS #003-01`：先怀疑测量，再怀疑被测物。）
   *
   * ③ 最后擦 body：Kobalte 的菜单 Portal 到 body 且关闭后不卸载，不清就串到下一条。
   */
  afterEach(async () => {
    while (挂过的.length) 挂过的.pop()!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    document.body.innerHTML = ""
  })

  /**
   * ── 右键菜单的探针（Kobalte `ContextMenu`）─────────────────────────────────
   *
   * 放在**顶层**、不放在「右键菜单」那一组里：T009 的删除确认必须**从两个入口**都能走
   * （工具栏的 🗑 与菜单的「删除」），于是「右键开菜单 → 点某一项」被**两组**测试共用。
   * `LEARNINGS #002-06`：同一件事两处各写一份，迟早只改一处。
   *
   * ⚠️ 它们用 `document` 查而不是 `host`：菜单 **Portal 到 `document.body`**，**不在** host 里。
   */
  const 菜单内容 = () => document.querySelector<HTMLElement>("[data-component='context-menu-content']")

  /**
   * 菜单**开着**吗——返回**布尔**。
   *
   * ⚠️ 判据是 `data-expanded` 这个**状态属性**，不是「内容元素在不在」：Kobalte 关闭时是
   * **先播一段退场动画、动画结束才卸载**（`components/context-menu.css` 的
   * `animation: contextMenuContentHide … forwards`），而 happy-dom 没有 CSS 引擎 ⇒
   * 动画永远不结束、元素一直留在 `document.body` 里。查「元素在不在」会读成「菜单永远开着」。
   */
  const 有菜单 = () => 菜单内容()?.hasAttribute("data-expanded") ?? false

  const 菜单项 = (action: string) => 菜单内容()?.querySelector<HTMLElement>(`[data-action='${action}']`)

  /** 菜单里各项的 `data-action`，**按渲染顺序**——顺序即设计表里的分组顺序。 */
  const 菜单动作 = () =>
    [...(菜单内容()?.querySelectorAll<HTMLElement>("[data-action]") ?? [])].map((el) =>
      el.getAttribute("data-action"),
    )

  /** 菜单里各项的文案，按渲染顺序。 */
  const 菜单文案 = () =>
    [...(菜单内容()?.querySelectorAll<HTMLElement>("[data-action]") ?? [])].map((el) =>
      el.textContent?.trim(),
    )

  const 分隔符数 = () => 菜单内容()?.querySelectorAll("[data-slot='context-menu-separator']").length ?? 0

  /**
   * 右键菜单按**分隔符**切成组——每组是那一组里各项的 `data-action`（顺序即渲染顺序）。
   *
   * 取的是 `[data-action]` 与分隔符两支的**文档序**（不是 `children`）：菜单项落下来之前是否
   * 又包了一层，本层不去假定；而「谁在谁前面」这件事，查询器的文档序说得准（同 `菜单动作` 的口径）。
   */
  const 菜单分组 = () => {
    const 组: string[][] = []
    let 这一组: string[] = []
    const 序列 = 菜单内容()?.querySelectorAll<HTMLElement>("[data-action], [data-slot='context-menu-separator']")
    for (const el of 序列 ?? []) {
      if (el.getAttribute("data-slot") === "context-menu-separator") {
        组.push(这一组)
        这一组 = []
        continue
      }
      const action = el.getAttribute("data-action")
      if (action) 这一组.push(action)
    }
    组.push(这一组)
    return 组
  }

  const 项禁用 = (action: string) => 菜单项(action)?.getAttribute("aria-disabled") === "true"

  /**
   * 右键一个元素——`contextmenu` 冒泡到组件的触发器上，菜单就开在指针处。
   *
   * 收 `null` 是有用的：`槽(host, …)` 找不到时**回 `null`**，而「空白处右键」那条用例要的正是
   * 一个**真的区域盒子**（`file-tree-region`），不是一次失败查找。`行按名` 那条路已经改成找不到
   * 就抛（见它自己的文件头）——**别**再把「行找不到」交给这里静默吞掉：那会让整条用例空转。
   */
  const 右键 = (el: HTMLElement | null | undefined) =>
    el?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))

  /** 双击一个元素——照 `右键` 抄：`dblclick` 冒泡到那一行，行上的 `onDblClick` 就开火。 */
  const 双击 = (el: HTMLElement | null | undefined) =>
    el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))

  /**
   * 左键点一个元素——真实的指针序列（`pointerdown` ＋ `pointerup`），**`.click()` 不够**。
   *
   * ⚠️ Kobalte 判「点没点在外面」认的是 **`document` 上 capture 的 `pointerdown`**
   * （`dismissable-layer` → `createInteractOutside`，`MGQGUY64.jsx:105`），不是 `click`。
   * 派 `.click()` 的话那层一个事件都收不到——而判据照样可能绿（它压根没测到那一层）。
   *
   * 元素找不到就**抛**：前提不成立时，要红在「前提」上，不要红在一个下游的空指针里。
   */
  const 左键点 = (el: HTMLElement | null | undefined) => {
    if (!el) throw new Error("要左键点的那个元素不在——前提不成立（`#004-14`：先立前提再判果）")
    for (const 类型 of ["pointerdown", "pointerup"])
      el.dispatchEvent(
        new PointerEvent(类型, { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }),
      )
  }

  /** 等一拍宏任务（Kobalte 有些收尾是 `setTimeout` 里做的，同步读会读到中间态）。 */
  const 歇一拍 = () => new Promise((resolve) => setTimeout(resolve, 5))

  /**
   * 轮询等到某条件成立——**不要**用固定延时去等一个「稍后会发生的事」。
   *
   * 弹窗关闭就是这么一件事：`context/dialog.tsx` 的 `close()` 把 `open` 置 false 之后，
   * 真摘节点是**再等 100ms** 的事（`setTimeout(…, 100)` 里才 `dispose()`）——`await 歇一拍()`
   * 只等 5ms，读到的必然是「弹窗还挂在 body 上」。`LEARNINGS #005-29` 那条「等条件不等时间」
   * 在这里同样成立（那条讲的是退场动画、这条讲的是固定定时器，同一个处方）。
   *
   * 超时返回**最后一次**的实得值，让断言红在它自己身上，而不是红在一个超时异常里。
   */
  const 等到 = async (条件: () => boolean, 限时 = 1000) => {
    const 起 = Date.now()
    while (Date.now() - 起 < 限时) {
      if (条件()) return true
      await new Promise((resolve) => setTimeout(resolve, 16))
    }
    return 条件()
  }

  /** 点一个菜单项：走真实的指针序列（`pointerdown` + `pointerup`），`.click()` **不够**。 */
  const 点菜单项 = (action: string) => {
    const el = 菜单项(action)
    if (!el) return
    for (const 类型 of ["pointerdown", "pointerup"])
      el.dispatchEvent(
        new PointerEvent(类型, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          button: 0,
          isPrimary: true,
        }),
      )
  }

  describe("工具栏（设计 §6.1）", () => {
    test("六个入口齐备，顺序即设计里的表格顺序：搜索 → 全部收缩 → 全部展开 → ＋ → 重命名 → 删除", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      expect(工具栏(host)).toEqual(["search", "collapse-all", "expand-all", "create", "rename", "delete"])
    })

    test("每个入口都有可访问名称——不只靠图标（DESIGN §4.3）", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      for (const action of ["collapse-all", "expand-all", "create", "rename", "delete"] as const) {
        expect(动作(host, action)?.getAttribute("aria-label")).toBeTruthy()
      }
      expect(动作(host, "search")?.getAttribute("aria-label")).toBeTruthy()
    })

    test("搜索是一个真输入框（设计 §6.1：「输入即过滤」——不是点一下弹个框）", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      expect(动作(host, "search")?.tagName).toBe("INPUT")
    })

    /**
     * 2026-10-11 用户下达（图 `images/screen/2026-10-10_192210.png`）：「把文件 Tab 页面的搜索框
     * 改成图里的样式」——**白底 ＋ 圆角 ＋ 左侧一枚放大镜**。
     *
     * ⚠️ 组件层**量不出外观**（happy-dom 没有 CSS 引擎，`#005-07`）：高度 / 圆角 / 底色 / 与钮对齐
     * 这几条**一个字都读不到**，归真栈 spec `file-tree-search-appearance-real.spec.ts`。
     * 这里钉的是**结构**那一半：换成了设计系统件、放大镜在、占位文字对。
     */
    test("搜索框换成了设计系统那颗输入框（TextInputV2）：左侧一枚放大镜 ＋ 占位「搜索文件」", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      const 框 = 动作(host, "search")
      // ① 外壳是设计系统件——`data-component` 由 TextInputV2 自己写死（同命令面板那颗）。
      expect(框?.closest("[data-component='text-input-v2']"), "搜索框应当是设计系统的 TextInputV2").not.toBeNull()
      // ② 放大镜在（`leadingIcon`）——v2 图标渲染成 `[data-slot='icon-svg']` 的 <svg>。
      expect(
        槽(host, "text-input-v2-leading-icon")?.querySelector("[data-slot='icon-svg']"),
        "左侧应当有一枚放大镜图标",
      ).not.toBeNull()
      // ③ 占位文字搜的是**文件**，不是「项目」（那是左栏项目列表的事）。
      expect(框?.getAttribute("placeholder")).toBe("搜索文件")
    })
  })

  describe("展开 / 收起（设计 §6.1 的 ⊟ / ⊞）", () => {
    test("默认**全收缩**——用户第 5 条：进入文件 tab 时只看得见顶层，要看哪一层自己点开", () => {
      const host = mount(() => <FileTree paths={树("资料/8·17/c.txt", "笔记.md")} />)

      expect(路径(host)).toEqual(["资料", "笔记.md"])
    })

    test("点「全部展开」把整棵树打开——默认收着不等于打不开", () => {
      const host = mount(() => <FileTree paths={树("资料/8·17/c.txt", "笔记.md")} />)

      动作(host, "expand-all")?.click()

      expect(路径(host)).toEqual(["资料", "资料/8·17", "资料/8·17/c.txt", "笔记.md"])
    })

    test("「全部展开」之后再点「全部收缩」回到默认——两个动作是互逆的，不是一次性的", () => {
      const host = mount(() => <FileTree paths={树("资料/8·17/c.txt")} />)

      动作(host, "expand-all")?.click()
      动作(host, "collapse-all")?.click()

      expect(路径(host)).toEqual(["资料"])
    })

    test("点目录的箭头只收它自己——兄弟目录不受影响", () => {
      const host = mount(() => <FileTree paths={树("甲/a.txt", "乙/b.txt")} />)
      动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先全打开，才谈得上「收它自己」

      箭头(行按名(host, "甲"))?.click()

      expect(路径(host)).toContain("甲") // 它自己还在
      expect(路径(host)).not.toContain("甲/a.txt") // 子项收了
      expect(路径(host)).toContain("乙/b.txt") // 兄弟没被牵连
    })

    test("目录行带展开状态（可访问性：`aria-expanded`，不只靠箭头方向）", () => {
      const host = mount(() => <FileTree paths={树("资料/a.txt")} />)

      expect(行(host)[0]?.getAttribute("aria-expanded")).toBe("false")

      箭头(行(host)[0])?.click()
      // 重新取一次槽位：**断言口径**不依赖节点引用（2026-12-07 起行对象已复用、节点不再换，
      // 但这里仍按「现取现判」写——用例要钉的是 ARIA 属性，不是节点身份；节点身份另有专条）。
      expect(行(host)[0]?.getAttribute("aria-expanded")).toBe("true")
    })

    test("开合归箭头、选中归行——点目录行本身**不**收起它", () => {
      // 为什么必须分开：点行若连带收起，则「选中目录 ⇒ 在它下面新建」会把落点当场藏起来，
      // 用户看不见自己正在哪儿建。（本 task 唯一一处设计取舍，见 `file-tree.tsx` 文件头。）
      const host = mount(() => <FileTree paths={树("甲/a.txt")} />)
      动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先让子项可见，才判得了「点行没收起它」

      行按名(host, "甲")?.click()

      expect(行按名(host, "甲")?.getAttribute("data-selected")).toBe("true")
      expect(路径(host)).toContain("甲/a.txt")
    })

    test("文件行没有箭头——不是目录就别画一个点了没用的东西", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      // 断在布尔上（`#005-01`：实得值若是节点，红了会把整轮测试挂哑）
      expect(箭头(行按名(host, "a.txt")) === null).toBe(true)
    })

    /**
     * 箭头的悬停提示：只有一枚朝向箭头＋`aria-label`，鼠标用户看不见后者。
     * ⚠️ 只钉接线（happy-dom 打不开浮层，`LEARNINGS #006-18`）；提示文案与 `aria-label` 同源，
     * 故**随开合两态**那件事由下面这条一并守着（若有人把文案写死成「展开」，收起态那条会红）。
     */
    test("箭头在 tooltip 触发壳内，且可访问名随开合变（展开 / 收起）", () => {
      const host = mount(() => <FileTree paths={树("资料/a.txt")} />)
      const 在壳内 = 箭头(行(host)[0])?.closest("[data-component='tooltip-v2-trigger']") != null

      expect(在壳内).toBe(true)
      // 默认收缩（用户第 5 条）⇒ 一开始那枚箭头说的是「展开」
      expect(箭头(行(host)[0])?.getAttribute("aria-label")).toBe("展开")

      箭头(行(host)[0])?.click()

      expect(箭头(行(host)[0])?.getAttribute("aria-label")).toBe("收起")
    })
  })

  /**
   * 2026-12-07 用户实报：文件一多，点开/收起子文件夹时**滚动位置跳回顶部**。
   *
   * 真栈探针定到的根因链：`行列表()` 每次展开态变化都产出**全新行对象** ⇒ Solid 的 `<For>`
   * 按引用比对，把整表行 DOM 销毁重建；用户真实鼠标点击的那枚箭头**带着焦点**被一并删除，
   * Blink 在「焦点元素被移除」时把所在滚动容器的 `scrollTop` 重置为 0。
   * 对照探针（同一位置、同一动作）：`mousedown` 阻止默认聚焦 ⇒ `scrollTop` 保持 3000；
   * 聚焦箭头再触发重建 ⇒ 跳 0。完整推演见 `LEARNINGS #013-13`。
   *
   * happy-dom 没有布局，量不了 `scrollTop`——这里钉的是**同一根因的上游事实**：展开 / 收起
   * 前后既有行的 DOM 节点必须**原地复用**（用户点的那枚箭头不许换节点），焦点才不会被打回
   * `body`。真浏览器滚动行为的回归在真实栈上手工验证（组件测试无法覆盖滚动）。
   */
  describe("展开 / 收起不重建整表（2026-12-07 用户实报「跳回顶部」的根因）", () => {
    test("展开后既有行的 DOM 节点与焦点原样保留——整表重建才是跳顶的来源", () => {
      const host = mount(() => <FileTree paths={树("资料/a.txt", "笔记.md")} />)
      // 先立节点引用（展开前的「既有行」）。节点不在就抛，别让断言空转（`#005-36`）。
      const 资料行 = 行按路径(host, "资料")
      const 笔记行 = 行按路径(host, "笔记.md")
      const 资料箭头 = 箭头(资料行)
      if (!资料箭头) throw new Error("资料行的箭头不在——前提坏了，后面的断言无从谈起")

      // 真实鼠标点击会把焦点落到这枚按钮上；同一时序显式聚焦。
      资料箭头.focus()
      expect(document.activeElement === 资料箭头).toBe(true)

      资料箭头.click()

      // 前提：确实展开了（否则「节点没换」可能只是什么都没发生）
      expect(路径(host)).toContain("资料/a.txt")
      // 布尔比较，不用 `toBeNull()`（`#013-12`：DOM 断言假绿）
      expect(行按路径(host, "资料") === 资料行).toBe(true)
      expect(行按路径(host, "笔记.md") === 笔记行).toBe(true)
      // 焦点仍在这枚箭头上：它没被删，Blink 就不会因「焦点元素消失」重置滚动
      expect(document.activeElement === 资料箭头).toBe(true)
    })

    test("收起后同理——点第二次不许把行节点整体换掉", () => {
      const host = mount(() => <FileTree paths={树("资料/a.txt", "笔记.md")} />)
      动作(host, "expand-all")?.click()

      const 资料行 = 行按路径(host, "资料")
      const 资料箭头 = 箭头(资料行)
      if (!资料箭头) throw new Error("资料行的箭头不在——前提坏了")
      资料箭头.focus()

      资料箭头.click()

      expect(路径(host)).not.toContain("资料/a.txt")
      expect(行按路径(host, "资料") === 资料行).toBe(true)
      expect(document.activeElement === 资料箭头).toBe(true)
    })
  })

  /**
   * 新建成功之后树往哪儿看（用户第 5 条配套，2026-10-11）。
   *
   * 默认全收缩之后，「在深层目录里新建」会冒出一个新问题：落点（以及它上面每一层）本来是收着的，
   * 用户建完**看不见自己刚建的东西**——这不是第 5 条的反面，是它的收尾。所以提交那一刻把
   * **落点目录及其祖先链**打开：只开这一条链，别的目录不动（「开得刚好够看见」）。
   *
   * ⚠️ 展开发生在**提交那一刻**，不是「服务端回了成功」。`onCreate` 是 `void` 转发（组件不知道
   * 服务端成没成，也不知道落库后的路径），而这条路的前提是「用户确实提交了这个落点」——失败时
   * 只是多展开了几个目录，无害，且更方便用户当场重试。这条取舍如实写在这里，不假称「成功后展开」。
   */
  describe("新建成功后自动展开落点（用户第 5 条的配套）", () => {
    /**
     * 走到「选中深层目录、且它那一支收着」这个前提——走的是**真实可达的一条路**：
     * 默认收缩下深层行点不到，所以先「全部展开」去选它、再「全部收缩」。`selected` 独立于展开态，
     * 收起来不会把选中项弄丢；用户完全可能这么操作（选中了目录、又点了 ⊟、再点 ＋）。
     */
    const 选中深层目录再全收起 = (host: HTMLElement) => {
      动作(host, "expand-all")?.click()
      行按名(host, "8·17")?.click()
      动作(host, "collapse-all")?.click()
    }

    test("落点是深层目录 ⇒ 提交之后**落点及其祖先链**都打开，别的目录不受牵连", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() =>
        <FileTree paths={树("资料/8·17/c.txt", "别的/x.txt")} onCreate={(i) => { 记.push(i) }} />,
      )
      选中深层目录再全收起(host)
      expect(路径(host)).toEqual(["别的", "资料"]) // 前提：两支都收着、深层行看不见

      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("新话单.csv")
      弹窗提交()

      expect(记).toEqual([{ kind: "file", parent: "资料/8·17", name: "新话单.csv" }])
      // `资料`（祖先）与 `资料/8·17`（落点）都开了 ⇒ 新建的那一层看得见；`别的` 不在链上，仍旧收着
      expect(路径(host)).toEqual(["别的", "资料", "资料/8·17", "资料/8·17/c.txt"])
    })

    test("落点是根 ⇒ 一层都不展开——「展开落点」不是「随便开点什么」", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("资料/8·17/c.txt")} onCreate={(i) => { 记.push(i) }} />)

      // 不选中任何东西 ⇒ 落点＝项目根（既有约定，见「未选中 ⇒ 落点是根」那条）
      点加号(host)
      await 歇一拍()
      点菜单行("directory")
      await 歇一拍()
      弹窗填("新目录")
      弹窗提交()

      expect(记).toEqual([{ kind: "directory", parent: "", name: "新目录" }])
      // 根这一档没有链可开；`资料` 仍旧收着（不许顺手把它打开）
      expect(路径(host)).toEqual(["资料"])
    })
  })

  describe("搜索（设计 §6.1 的 🔍：输入即过滤 + 父级路径自动展开 + 关键词高亮）", () => {
    test("输入即过滤——只留匹配项（这里是逐个字符键入的路径，不点任何按钮）", () => {
      const host = mount(() => <FileTree paths={树("资料/话单.csv", "资料/资金.xlsx", "笔记.md")} />)

      输入(host, "话单")

      expect(路径(host)).toContain("资料/话单.csv")
      expect(路径(host)).not.toContain("资料/资金.xlsx")
      expect(路径(host)).not.toContain("笔记.md")
    })

    test("匹配项在深层目录里，父级路径自动展开（设计 §6.1 原话）", () => {
      const host = mount(() => <FileTree paths={树("甲/乙/丙/话单.csv", "甲/丁/别的.txt")} />)
      // 默认就全收缩（用户第 5 条）⇒ 深层项本来就看不见，搜索要把它**连同父级**翻出来
      expect(路径(host)).not.toContain("甲/乙/丙/话单.csv")

      输入(host, "话单")

      expect(路径(host)).toEqual(["甲", "甲/乙", "甲/乙/丙", "甲/乙/丙/话单.csv"])
    })

    test("命中处有关键词高亮", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      输入(host, "话单")

      expect(文本(host, "file-tree-hit")).toBe("话单")
    })

    test("清空搜索回到全量——过滤是可逆的", () => {
      const host = mount(() => <FileTree paths={树("话单.csv", "笔记.md")} />)

      输入(host, "话单")
      输入(host, "")

      expect(行(host).length).toBe(2)
      expect(路径(host)).toContain("话单.csv")
      expect(路径(host)).toContain("笔记.md")
    })

    test("没有匹配项时走空态，不假装有文件（宁缺勿假）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      输入(host, "查无此物")

      expect(行(host).length).toBe(0)
      expect(文本(host, "file-tree-empty")).toBe("没有匹配的文件")
    })

    test("搜索空态与「一个文件都没有」空态不是同一句——两者说的不是一件事", () => {
      const 空树 = mount(() => <FileTree paths={树()} />)
      const 搜空 = mount(() => <FileTree paths={树("话单.csv")} />)
      const box = 搜索框(搜空)
      if (box) {
        box.value = "查无此物"
        box.dispatchEvent(new Event("input", { bubbles: true }))
      }

      const 甲 = 文本(空树, "file-tree-empty")
      expect(甲).toBe("还没有文件")
      expect(文本(搜空, "file-tree-empty")).not.toBe(甲)
    })
  })

  describe("选中（T009 的「点亮 / 置灰」要用的那条状态）", () => {
    test("点一行把它标成选中", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      行按名(host, "话单.csv")?.click()

      expect(行按名(host, "话单.csv")?.getAttribute("data-selected")).toBe("true")
    })

    test("再点另一行，选中转移——同一时刻只有一行是选中的", () => {
      const host = mount(() => <FileTree paths={树("话单.csv", "资金.xlsx")} />)

      行按名(host, "话单.csv")?.click()
      行按名(host, "资金.xlsx")?.click()

      expect(行(host).filter((el) => el.getAttribute("data-selected") === "true").length).toBe(1)
      expect(行按名(host, "资金.xlsx")?.getAttribute("data-selected")).toBe("true")
      expect(行按名(host, "话单.csv")?.getAttribute("data-selected")).toBeNull()
    })

    test("点目录行也是选中——目录要能被选中，否则「在它下面新建」无从指定", () => {
      const host = mount(() => <FileTree paths={树("资料/a.txt")} />)

      行按名(host, "资料")?.click()

      expect(行按名(host, "资料")?.getAttribute("data-selected")).toBe("true")
      expect(行按名(host, "资料")?.getAttribute("data-type")).toBe("directory")
    })

    /**
     * 选中态的**颜色**（005 Step 5 审查 **X5-1**）。
     *
     * 改之前选中与 hover 都挂 `layer-03` ⇒ **同一个值**，鼠标一移开就分不清哪一行还选着。
     * 规范（`DESIGN.md` §1.3 / `plan.md` §2）与同栏先例（`rail/rail.tsx`）都写选中＝品牌浅金
     * `--v2-background-bg-accent-soft`。
     *
     * **两条都要钉**（`#004-02`：两个投影要有一条**故意会红**的断言）：① 选中行带着浅金；
     * ② 选中色与 hover 色**不是同一个** token——只钉 ① 的话，哪天有人把 hover 也改成浅金，
     * 「移开就分不清」原样复现，而 ① 照样绿。
     */
    test("选中态走品牌浅金，且与 hover 是两种颜色（不是同一个 token）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      行按名(host, "话单.csv")?.click()

      const 类 = 行按名(host, "话单.csv")?.className ?? ""
      expect(类).toContain("bg-[var(--v2-background-bg-accent-soft)]")
      expect(类).toContain("hover:bg-v2-overlay-simple-overlay-hover")
      expect(类).not.toContain("hover:bg-[var(--v2-background-bg-accent-soft)]")
    })
  })

  /**
   * 多选（spec §5.1 的联动表）。焦点行 `selected()` 的语义**一个字都没改**——它今天有 7 个消费者
   * （新建的 parent、工具栏禁用、Enter 打开…），本次只**多**养了「选中集 / 锚点」两只信号。
   *
   * ⚠️ 一律断「带不带 `data-selected="true"`」：未选中的行**根本没有这个属性**
   * （`file-tree.tsx` 写的是 `? "true" : undefined`），断 `="false"` 会断在一个从不存在的值上。
   *
   * ⚠️ 引用深层行（`资料/a.txt`）的用例一律先 `挂全开`——树默认全收缩，不展开那些行压根不在树上。
   */
  describe("多选（Ctrl 加选 / Shift 连选）", () => {
    const 树三 = () => ["资料/a.txt", "资料/b.txt", "档案/c.txt"]

    test("单击一行 ⇒ 只有它带 data-selected=\"true\"，其余行不带这个属性", () => {
      const host = 挂全开(树三())

      点行(host, "资料/a.txt")

      expect(行按路径(host, "资料/a.txt").getAttribute("data-selected")).toBe("true")
      expect(行按路径(host, "资料/b.txt").getAttribute("data-selected")).toBeNull()
      expect(行按路径(host, "档案").getAttribute("data-selected")).toBeNull()
    })

    test("Ctrl 点第二行 ⇒ 两行都带 data-selected=\"true\"", () => {
      const host = 挂全开(树三())

      点行(host, "资料/a.txt")
      点行(host, "资料/b.txt", { ctrl: true })

      expect(行按路径(host, "资料/a.txt").getAttribute("data-selected")).toBe("true")
      expect(行按路径(host, "资料/b.txt").getAttribute("data-selected")).toBe("true")
    })

    test("Ctrl 再点一次已选中的那行 ⇒ 它回到不带这个属性，其它行不动", () => {
      const host = 挂全开(树三())

      点行(host, "资料/a.txt")
      点行(host, "资料/b.txt", { ctrl: true })
      点行(host, "资料/b.txt", { ctrl: true })

      expect(行按路径(host, "资料/b.txt").getAttribute("data-selected")).toBeNull()
      expect(行按路径(host, "资料/a.txt").getAttribute("data-selected")).toBe("true")
    })

    test("点行之间的空白 ⇒ 所有行都不带这个属性", () => {
      const host = 挂全开(树三())

      点行(host, "资料/a.txt")
      // 空白＝区域那一层自己（不是任何一行的子孙）
      槽(host, "file-tree-region")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))

      expect(行(host).filter((el) => el.getAttribute("data-selected") === "true").length).toBe(0)
    })

    test("Shift 点 ⇒ 锚点到它之间可见的行全选中（含两端）", () => {
      const host = 挂全开(树三())
      // ⚠️ 用**实际可见行序**构造：这一条判的是「锚点到它之间那一段」，写死一个顺序就把它绑死在
      // 本机的 locale 上了（`file-tree-v2-model` 用 `localeCompare`，同层顺序跨机会变）。
      const 序 = 可见序(host)
      if (序.length < 4) throw new Error(`可见行不足四行（实得 ${JSON.stringify(序)}）——这条用例的前提不成立`)

      点行(host, 序[0])
      点行(host, 序[2], { shift: true })

      expect(序.slice(0, 3).map((p) => 行按路径(host, p).getAttribute("data-selected"))).toEqual([
        "true",
        "true",
        "true",
      ])
      expect(行按路径(host, 序[3]).getAttribute("data-selected")).toBeNull()
    })

    test("Shift 连选之后再 Shift 一次 ⇒ 锚点不动（仍从第一次那个锚点起算）", () => {
      const host = 挂全开(树三())
      const 序 = 可见序(host)
      if (序.length < 3) throw new Error(`可见行不足三行（实得 ${JSON.stringify(序)}）——这条用例的前提不成立`)

      点行(host, 序[0])
      点行(host, 序[1], { shift: true }) // 序[0]..序[1]
      点行(host, 序[2], { shift: true }) // 仍是 序[0]..序[2]（锚点没跟着跑）

      expect(行按路径(host, 序[0]).getAttribute("data-selected")).toBe("true")
      expect(行按路径(host, 序[2]).getAttribute("data-selected")).toBe("true")
    })

    test("Shift 连选而还没锚点 ⇒ 以上一个焦点行（Ctrl 先点的那行）当锚点", () => {
      const host = 挂全开(树三())
      const 序 = 可见序(host)
      if (序.length < 3) throw new Error(`可见行不足三行（实得 ${JSON.stringify(序)}）——这条用例的前提不成立`)

      // Ctrl 点只拨成员资格、**不动锚点**（焦点行落到 序[0]）；随后 Shift 点 序[2] 时还没有锚点，
      // `连选到` 的兜底取「上一个焦点行」＝ 序[0] ⇒ 应是 序[0]..序[2] 一整段，而不是只有 序[2]。
      点行(host, 序[0], { ctrl: true })
      点行(host, 序[2], { shift: true })

      expect(序.slice(0, 3).map((p) => 行按路径(host, p).getAttribute("data-selected"))).toEqual([
        "true",
        "true",
        "true",
      ])
    })

    test("没锚点时 Shift 点 ⇒ 退化成单击（连焦点行也没有的那种）", () => {
      const host = 挂全开(树三())

      点行(host, "资料/b.txt", { shift: true })

      expect(行(host).filter((el) => el.getAttribute("data-selected") === "true").length).toBe(1)
      expect(行按路径(host, "资料/b.txt").getAttribute("data-selected")).toBe("true")
    })

    test("容器带 aria-multiselectable=\"true\"，行的 aria-selected 与 data-selected 同源", () => {
      const host = 挂全开(树三())

      点行(host, "资料/a.txt")

      expect(槽(host, "file-tree-body")!.getAttribute("aria-multiselectable")).toBe("true")
      expect(行按路径(host, "资料/a.txt").getAttribute("aria-selected")).toBe("true")
      expect(行按路径(host, "资料/a.txt").getAttribute("data-selected")).toBe("true")
      expect(行按路径(host, "资料/b.txt").getAttribute("aria-selected")).toBe("false")
      expect(行按路径(host, "资料/b.txt").getAttribute("data-selected")).toBeNull()
    })

    test("回车选中同时也进选中集——键盘那条路与单击是同一个意思", () => {
      const host = 挂全开(树三())

      行按路径(host, "资料/a.txt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))

      expect(行按路径(host, "资料/a.txt").getAttribute("data-selected")).toBe("true")
    })
  })

  describe("新建 / 重命名 / 删除（FR-005 的前三项；T008 收复制/移动/上传/下载）", () => {
    /**
     * 2026-10-11 换的形态：**从「流里的一个块」换成「body 上的浮层」**。
     *
     * 用户原话：「点击『+』新建图标时，滑出新建文件、新建文件夹的列表」——功能上一版就该是这样
     * （点＋确实只出一个两项的列表），所以那句抱怨落在**形式**上：真栈探针量出上一版那个「下拉」
     * 是 `position: static` 的**流内**块（与工具栏同宽同左、把树整体推下去 58px），而且点界面
     * 任何地方都不关（只有 Esc 与再点＋）。它读起来像「树上多长出来两块内容」，不像「滑出一个菜单」。
     *
     * 这条钉的是**结构**：菜单挂在 `document.body` 上，不在 host 里 ⇒ 结构上不可能再占树的布局。
     * 几何本身（首行 y 动不动）happy-dom 量不出来（`#006-06`），归真栈那条探针。
     */
    test("＋ 点开的是一个**浮层**菜单：挂到 body 上（不在 host 里），两项都在", async () => {
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={() => {}} />)
      expect(菜单开着()).toBe(false)

      点加号(host)
      await 歇一拍()

      // ① 它**不在** host 里——「不再把树推下去」在组件层的替身
      expect(无槽(host, "file-tree-create-menu")).toBe(true)
      // ② 它确实在（浮层落在 body 上）
      expect(菜单开着()).toBe(true)
      // ③ 两项都在，文案不变
      expect(菜单行("file")?.textContent?.trim()).toBe("新建文件")
      expect(菜单行("directory")?.textContent?.trim()).toBe("新建文件夹")
      // ④ 触发器**自己**认账（`aria-expanded` 由 Kobalte 写，不是我们另存一个信号）——
      //    这条同时也是 TooltipV2 抑制气泡所看的那一个标记（`tooltip-v2.tsx` 的 `sync()`）
      expect(动作(host, "create")?.getAttribute("aria-expanded")).toBe("true")
    })

    /**
     * 「点外面关」——用户第 4 条抱怨的是**右键菜单**，这条同一句抱怨落在「＋」上
     * （真栈探针实测：上一版点树里一行、点空白、点搜索框，下拉**都还在**）。
     *
     * ⚠️ 外面那层监听是 `setTimeout(…, 0)` 之后才挂上的（`dismissable-layer` 的
     * `createInteractOutside`）⇒ **开完一定要让一拍宏任务再点外面**，否则派出去的事件落在
     * 「监听还没挂」的空窗里，看着像「点了也不关」，其实是这条用例自己抢跑。
     */
    test("点浮层外面 ⇒ 菜单收掉（Windows 习惯：左键单击别处就消失）", async () => {
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={() => {}} />)
      点加号(host)
      await 歇一拍()
      expect(菜单开着()).toBe(true)

      // 点在**树里的一行**上——浮层之外的任何地方都算
      行按名(host, "a.txt")?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }),
      )
      await 等浮层收掉()

      expect(菜单开着()).toBe(false)
    })

    test("按 Escape ⇒ 菜单收掉（键盘也要出得去）", async () => {
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={() => {}} />)
      点加号(host)
      await 歇一拍()
      expect(菜单开着()).toBe(true)

      // Escape 关菜单是**焦点陷阱那一层**的事（`DismissableLayer` 的 `onEscapeKeyDown`），
      // 所以从浮层**里面**派（菜单开着时焦点本来就在它身上）
      ;(浮层("file-tree-create-menu") ?? document).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      )
      await 等浮层收掉()

      expect(菜单开着()).toBe(false)
    })

    /**
     * T018 把「点一下 ⇒ 当场建」改成了「先问名字」（服务端的 `CREATE` 体里 `name` 是**必填**，
     * `file.ts` 的 `CreateBody`）；2026-10-11 用户下达之后，问名字这一步从**行内输入条**换成了
     * **弹窗**——所以这条用例的判据跟着换成「弹窗落下来、且一个回调都没喊」。
     */
    test("点「新建文件」不立刻喊 onCreate——落下一个弹窗（名字得先问）", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={(i) => { 记.push(i) }} />)

      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()

      expect(记).toEqual([])
      expect(有新建弹窗()).toBe(true)
      // 行内那根输入条**不在了**——弹窗换的就是它（用户原话：在图标下方显示输入框，与日常习惯不符）
      expect(无槽(host, "file-tree-create-input-box")).toBe(true)
      // 浮层要收掉：一个「新建文件」还没填完，不该同时摆着两个入口
      await 等浮层收掉()
      expect(菜单开着()).toBe(false)
    })

    test("弹窗里填名字并提交 ⇒ 才喊 onCreate，带上 kind / parent / name（未选中 ⇒ 落点是根）", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={(i) => { 记.push(i) }} />)

      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("话单.csv")
      弹窗提交()

      expect(记).toEqual([{ kind: "file", parent: "", name: "话单.csv" }])
    })

    /**
     * 「新建文件夹」单独一条（`#005-12`：同一个修法落在 N 个动作上就写 N 条用例）。
     *
     * 两个入口共用 `新建()` 与同一个弹窗，**只有 `kind` 与那句标题不同**——而 `kind` 正是
     * 服务端 `Schema.Literals(["file","directory"])` 要逐字对上的那一个（翻错当场 400）。
     */
    test("「新建文件夹」⇒ kind 是 directory，弹窗标题也换成文件夹那句", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={(i) => { 记.push(i) }} />)

      点加号(host)
      await 歇一拍()
      点菜单行("directory")
      await 歇一拍()

      expect(document.body.querySelector("[data-slot='dialog-header-title']")?.textContent?.trim()).toBe("新建文件夹")

      弹窗填("材料")
      弹窗提交()

      expect(记).toEqual([{ kind: "directory", parent: "", name: "材料" }])
    })

    test("点弹窗的「取消」⇒ 什么都不喊，弹窗收掉", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("a.txt")} onCreate={(i) => { 记.push(i) }} />)

      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("建了一半")
      document.body.querySelector<HTMLButtonElement>("[data-slot='file-create-cancel']")?.click()

      expect(记).toEqual([])
    })

    /**
     * 落点跟着选中走（`#005-12`：两个落点各钉一条；第三种「没选中 ⇒ 根」在上面那条用例里）。
     *
     * 判据是**点下拉那一刻**定的落点，不是提交那一刻——弹窗一开，用户改不了选中态（模态），
     * 但落点仍然是在 `新建()` 里算好、作为 prop 交给弹窗的，弹窗自己不重算一遍。
     */
    test("落点跟着选中走：选中目录 ⇒ 在它下面；选中文件 ⇒ 在它所在的目录下", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("甲/乙/a.txt", "丙/x.txt")} onCreate={(i) => { 记.push(i) }} />)
      动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先全打开，深层那两行才点得到

      // 选中目录「乙」⇒ 落点是它自己
      行按名(host, "乙")?.click()
      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("新.md")
      弹窗提交()

      // 选中文件「a.txt」⇒ 落点是它所在的目录「甲/乙」（不是文件自己）
      行按名(host, "a.txt")?.click()
      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("新.md")
      弹窗提交()

      expect(记).toEqual([
        { kind: "file", parent: "甲/乙", name: "新.md" },
        { kind: "file", parent: "甲/乙", name: "新.md" },
      ])
    })

    /**
     * 换了一份清单（＝切了项目）⇒ 上一个项目的选中行**必须作废**（2026-11-20 用户实报）。
     *
     * 现场：在项目 A 里选中 `流水测试/财付通/xxx.xlsx`，切到项目 B 后点「＋ 新建文件夹」——
     * 弹窗写着「建在：流水测试/财付通」，提交落到 B ⇒ 服务端如实回「目标目录不存在」。
     * `workspace-entry` 切项目后只换 `props.paths`（本组件看不见「项目」这个更大的东西），
     * 而 `selected`/`选中集`/`锚点` 原样留着 ⇒ `落点()` 把上一个项目的行当成落点。
     *
     * 判据取两处：弹窗里那句「建在」（用户眼前）与 `onCreate` 收到的 `parent`（服务端要落的）。
     * 两处都得回到根才算修好——只看其中一处，另一处照样能把请求发歪（`#002-06`）。
     *
     * 用**没有交集**的两份清单：这正是「换项目」的形状；同项目重取（新建/改名后的重取）不在这里断。
     */
    test("换了一份清单（切了项目）⇒ 旧项目的选中行作废，落点回到项目根", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const [路径们, set路径们] = createSignal(树("流水测试/财付通/x.xlsx"))
      const host = mount(() => <FileTree paths={路径们()} onCreate={(i) => { 记.push(i) }} />)
      动作(host, "expand-all")?.click() // 默认全收缩 ⇒ 先全打开，深层那行才点得到

      点行(host, "流水测试/财付通/x.xlsx")
      await 歇一拍()

      set路径们(树("原始材料/y.txt")) // 换了项目：新清单与上一份没有任何交集
      await 歇一拍()

      点加号(host)
      await 歇一拍()
      点菜单行("directory")
      await 歇一拍()

      // 前提：弹窗真的开在这一刻（不然下面两句断的是「没有弹窗」这个空转）
      expect(document.body.querySelector("[data-slot='file-create-parent']")?.textContent?.trim()).toBe("建在：项目根目录")

      弹窗填("001")
      弹窗提交()

      expect(记).toEqual([{ kind: "directory", parent: "", name: "001" }])
      // 收尾等弹窗**真摘掉**：`close()` 是 100ms 后才 `dispose()`（`context/dialog.tsx`），
      // 不等它，那个定时器会开火在后面的用例上（本文件头上记着这条账）。
      for (let i = 0; i < 40 && 有新建弹窗(); i += 1) await new Promise((r) => setTimeout(r, 16))
    })

    /** 同项目**重取**（清单换了一份新数组、内容不变）⇒ 选中行留着：用户正在看的那一行不能凭空掉选。 */
    test("清单重取但选中行还在 ⇒ 选中不被误清（别把「换清单」一律当成「换项目」）", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const [路径们, set路径们] = createSignal(树("资料/a.txt"))
      const host = mount(() => <FileTree paths={路径们()} onCreate={(i) => { 记.push(i) }} />)
      动作(host, "expand-all")?.click()

      点行(host, "资料/a.txt")
      await 歇一拍()

      set路径们(树("资料/a.txt")) // 同路径、新身份（`workspace-entry` 重取清单就是这个形状）
      await 歇一拍()

      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("b.txt")
      弹窗提交()

      expect(记).toEqual([{ kind: "file", parent: "资料", name: "b.txt" }])
      for (let i = 0; i < 40 && 有新建弹窗(); i += 1) await new Promise((r) => setTimeout(r, 16))
    })

    /**
     * **空文件夹**（2026-10-10，用户实报「新建的文件夹建完就看不见」）。
     *
     * 它在下游是一条**带尾分隔符**的路径（`资料\`，`openhive-files.ts` 补的那条）。本层要看见
     * 三样，缺哪一样都是用户看得见的错：①**在**（不在 ⇒ 建完就消失）；②`data-type` 是
     * `directory`（错成 file ⇒ 图标、展开箭头、落点全跟着错）；③排在文件**前面**（上游那条
     * 「目录在前」的排序是在建节点时按 type 做掉的，翻 type 不重排的话它会掉进文件堆里）。
     */
    test("空目录是一条**目录行**：在、data-type=directory、有箭头、排在文件前", () => {
      const host = mount(() => <FileTree paths={树("资料\\", "话单.csv")} />)

      const 空目录行 = 行按名(host, "资料")
      expect(空目录行?.getAttribute("data-type")).toBe("directory")
      expect(箭头(空目录行)).toBeTruthy()
      expect(路径(host)).toEqual(["资料", "话单.csv"])
    })

    /**
     * 同一个 bug 的另一张脸：**落点**。`落点()` 靠 `节点表` 里的 `type` 判「选中项是不是目录」
     * ——空目录若被当成文件，落点就算成**它的父目录**：用户在「资料」里点新建，文件落在项目根，
     * 而界面上看起来一切正常（`#004-09`：判据错了不会有响声）。
     */
    test("选中**空目录** ⇒ 新建落点是它自己（不是它的父目录）", async () => {
      const 记: { kind: string; parent: string; name: string }[] = []
      const host = mount(() => <FileTree paths={树("资料\\", "话单.csv")} onCreate={(i) => { 记.push(i) }} />)

      行按名(host, "资料")?.click()
      点加号(host)
      await 歇一拍()
      点菜单行("file")
      await 歇一拍()
      弹窗填("新.md")
      弹窗提交()

      expect(记).toEqual([{ kind: "file", parent: "资料", name: "新.md" }])
    })

    test("未接线时 ＋ 本身是禁用态，浮层都打不开——不假装能建（今天确实没有接收方）", async () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      expect(按钮(host, "file-tree-action-create")?.disabled).toBe(true)
      // 禁用态那颗派 `pointerdown` 也不许开——触发器的 `disabled` 是交给 Kobalte 的
      // （`menu-trigger` 里 `!local.disabled` 才 `toggle`），不是靠我们自己拦一下
      点加号(host)
      await 歇一拍()
      expect(菜单开着()).toBe(false)
    })

    test("未接线时重命名 / 删除是禁用态", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      expect(按钮(host, "file-tree-action-rename")?.disabled).toBe(true)
      expect(按钮(host, "file-tree-action-delete")?.disabled).toBe(true)
    })

    test("搜索与全部收缩 / 展开**恒**可用——它们不依赖任何接收方，禁掉是没道理的", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      expect(按钮(host, "file-tree-action-collapse-all")?.disabled).toBe(false)
      expect(按钮(host, "file-tree-action-expand-all")?.disabled).toBe(false)
    })

    /**
     * 工具栏的重命名 = **就地编辑选中那一行**（T018）。两个动作都在这一条里走一遍，
     * 为的是钉住「两个入口的作用对象都是**选中项**」——它们各自的作用对象来源不同
     * （工具栏取 `selected`、菜单取 `菜单对象`），但走的是同一对回调。
     */
    test("接了线、选中一项后点重命名：那一行就地变成输入条，敲 Enter 才回传**选中项**的新旧名字", async () => {
      const 记: string[] = []
      const host = mount(() => (
        <FileTree
          paths={树("话单.csv", "资金.xlsx")}
          onRename={(path, name) => { 记.push(`改:${path}=>${name}`) }}
          onDelete={(path) => { 记.push(`删:${path}`) }}
        />
      ))

      行按名(host, "资金.xlsx")?.click()
      按钮(host, "file-tree-action-rename")?.click()

      // 还没敲名字，一个回调都不该发出去（T018 之前这里会当场喊一次）
      expect(记).toEqual([])
      const 条 = 输入条(host, "file-tree-rename-input")
      // 编辑的是**选中那一行**（不是别的行），且**预填了原名**
      expect(条.closest("[data-slot='file-tree-row']")?.getAttribute("data-path")).toBe("资金.xlsx")
      expect(条.value).toBe("资金.xlsx")

      条里敲(条里打字(host, "file-tree-rename-input", "资金明细.xlsx"), "Enter")

      expect(记).toEqual(["改:资金.xlsx=>资金明细.xlsx"])

      // 删除仍作用于**选中项**，且仍走二次确认（FR-006）
      按钮(host, "file-tree-action-delete")?.click()
      await 歇一拍()
      删弹窗内("file-delete-ok")?.click()
      await 歇一拍()

      expect(记).toEqual(["改:资金.xlsx=>资金明细.xlsx", "删:资金.xlsx"])
    })

    test("重命名输入条敲 Escape ⇒ 不喊 onRename，那一行退回展示态", () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("资金.xlsx")} onRename={(p, n) => { 记.push(`${p}=>${n}`) }} />)

      行按名(host, "资金.xlsx")?.click()
      按钮(host, "file-tree-action-rename")?.click()
      条里敲(条里打字(host, "file-tree-rename-input", "改了一半"), "Escape")

      expect(记).toEqual([])
      expect(无槽(host, "file-tree-rename-input")).toBe(true)
      // 退回展示态：名字那一格又读得到了（编辑态下它是输入条，`file-tree-name` 整格不在）
      expect(行(host).some((el) => 行名(el) === "资金.xlsx")).toBe(true)
    })

    test("接了线但**没选中**任何项时，重命名 / 删除不回传——没有作用对象就不动作", () => {
      const 记: string[] = []
      const host = mount(() => (
        <FileTree paths={树("话单.csv")} onRename={(p) => { 记.push(p) }} onDelete={(p) => { 记.push(p) }} />
      ))

      按钮(host, "file-tree-action-rename")?.click()
      按钮(host, "file-tree-action-delete")?.click()

      expect(记).toEqual([])
    })

    /**
     * ── 重命名失败的话落在**那一行**上（2026-10-16）────────────────────
     *
     * 改之前：树的 `onRename` 是 `void`，失败与成功在树上长得一样 —— 那句话只可能由接线层
     * （`workspace-entry`）画到**工具栏下方**，离用户点的那一行隔着一整棵树。
     */
    test("重命名没办成 ⇒ 原话出现在**那一行**上（行的子节点，不是工具栏下方）", async () => {
      // ⚠️ 台词用重命名的 `NAME_ALIASED` 原话，不是「项目根不能删」——那是**删除**的专有话
      // （`ROOT_UNDELETABLE`，只由删除返回）；重命名真正会拒它的是 `NAME_ALIASED`（`openhive/file.ts:778`）。
      const host = mount(() => <FileTree paths={树("话单.csv", "资金.xlsx")} onRename={() => "文件名里不能含 `:`（win32 会把它当作盘符或数据流分隔符，落成另一个名字）"} />)

      行按名(host, "资金.xlsx")?.click()
      按钮(host, "file-tree-action-rename")?.click()
      条里敲(条里打字(host, "file-tree-rename-input", "明细.xlsx"), "Enter")
      await 歇一拍()

      // `行按路径` 找不到就抛 ⇒ 这一句本身就钉住了「失败=路径没变、那一行还在」
      const 行 = 行按路径(host, "资金.xlsx")
      expect(行.querySelector("[data-slot='file-op-error']")?.textContent ?? "").toContain("文件名里不能含")
      // 反面：**别的行**上没有这句话（防「画到第一行去了」那种假绿）。
      // ⚠️ 写成布尔，**别**写 `expect(节点).toBeNull()`——`#005-01`：节点型断言红了会把整轮挂死。
      expect(行按路径(host, "话单.csv").querySelector("[data-slot='file-op-error']") === null).toBe(true)
    })

    test("清单重取（`paths` 换了一份）⇒ 那句行话收掉，不永久挂着", async () => {
      // 一条能换 `paths` 的挂具：`createSignal` 存 paths，重取时再赋一份**同内容的新数组**
      // （这正是 `workspace-entry` 重取清单的形状：同路径、新身份）。
      const [路径们, set路径们] = createSignal(树("话单.csv", "资金.xlsx"))
      // ⚠️ 同上一条：台词是重命名的 `NAME_ALIASED`，不是删除的「项目根不能删」（`ROOT_UNDELETABLE`，只由删除返回）。
      const host = mount(() => <FileTree paths={路径们()} onRename={() => "文件名里不能含 `:`（win32 会把它当作盘符或数据流分隔符，落成另一个名字）"} />)

      行按名(host, "资金.xlsx")?.click()
      按钮(host, "file-tree-action-rename")?.click()
      条里敲(条里打字(host, "file-tree-rename-input", "明细.xlsx"), "Enter")
      await 歇一拍()
      // 前提：先证那句话**在**（否则下面那句「没了」可能一直是没了的空转，`#006-17`）
      expect(无槽(host, "file-op-error")).toBe(false)

      set路径们(树("话单.csv", "资金.xlsx")) // 新数组、同内容
      await 歇一拍()

      expect(无槽(host, "file-op-error")).toBe(true)
    })
  })

  describe("键盘（鼠标不是唯一的路）", () => {
    test("每一行都能聚焦——键盘用户进得来（`click-events-have-key-events` 要的正是这个）", () => {
      const host = mount(() => <FileTree paths={树("甲/a.txt", "b.md")} />)

      expect(行(host).every((el) => el.getAttribute("tabindex") === "0")).toBe(true)
    })

    test("聚焦一行按回车＝选中它", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      按键(行按名(host, "话单.csv"), "Enter")

      expect(行按名(host, "话单.csv")?.getAttribute("data-selected")).toBe("true")
    })

    test("空格也算选中——回车不是所有人的习惯", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      按键(行按名(host, "话单.csv"), " ")

      expect(行按名(host, "话单.csv")?.getAttribute("data-selected")).toBe("true")
    })

    test("目录行按 → 展开、按 ← 收起——与点箭头同一个意思", () => {
      const host = mount(() => <FileTree paths={树("甲/a.txt")} />)

      // 默认全收缩（用户第 5 条）⇒ 先按 →，两态各钉一次才不空转
      按键(行按名(host, "甲"), "ArrowRight")
      expect(路径(host)).toContain("甲/a.txt")

      按键(行按名(host, "甲"), "ArrowLeft")
      expect(路径(host)).not.toContain("甲/a.txt")
    })

    test("文件行按 ← / → 不动也不报错，更不该顺手把它选中——方向键不是「选中」的意思", () => {
      const host = mount(() => <FileTree paths={树("甲/a.txt")} />)
      动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 文件行得先可见才按得到

      按键(行按名(host, "a.txt"), "ArrowLeft")
      按键(行按名(host, "a.txt"), "ArrowRight")

      expect(路径(host)).toEqual(["甲", "甲/a.txt"])
      expect(行按名(host, "a.txt")?.getAttribute("data-selected")).toBeNull()
    })
  })

  describe("空态（宁缺勿假）", () => {
    test("一个文件都没有时走空态，不画一棵空树", () => {
      const host = mount(() => <FileTree paths={树()} />)

      expect(行(host).length).toBe(0)
      expect(文本(host, "file-tree-empty")).toBe("还没有文件")
    })

    test("`paths` 省略（＝还没有来源）与 `paths={[]}`（＝来源说了「一个都没有」）都走空态", () => {
      const 无来源 = mount(() => <FileTree />)
      const 空来源 = mount(() => <FileTree paths={树()} />)

      expect(文本(无来源, "file-tree-empty")).toBe("还没有文件")
      expect(文本(空来源, "file-tree-empty")).toBe("还没有文件")
    })
  })

  /**
   * 三态（2026-10-21）：**「还没有答案」与「答案是没有」不是同一句话**。
   *
   * 起因是用户实报「打开大项目，从选项目到文件 Tab 出数据要 2.9 秒，期间一直显示『还没有文件』」
   * ——那 2.9 秒里 `paths` 是 `undefined`（取数还没回来），而空态把它当成了「确实没有文件」。
   *
   * 三个态：
   * - `loading`：还没有答案，正在取；
   * - `failed`：取不到（网络 / 服务端）——**不是**「一个文件都没有」，且必须给出重试；
   * - 不传：维持原来的空态（`paths` 省略 / `[]` 都是「还没有文件」）。
   *
   * ⚠️ **旧清单优先**：已经有一份清单时，加载中 / 取不到都**不遮住**它。刷新是「再取一遍」，
   * 把整棵树抹成一句「正在加载」等于让用户每点一次刷新就丢一次视野。
   */
  describe("三态：加载中 / 取不到 / 确实空", () => {
    test("`status='loading'` ＋ 没有路径 ⇒ 说「正在加载」，不能说「还没有文件」", () => {
      const host = mount(() => <FileTree status="loading" />)

      expect(文本(host, "file-tree-loading")).toBe("正在加载文件…")
      expect(无槽(host, "file-tree-empty")).toBe(true)
      expect(行(host).length).toBe(0)
    })

    test("`status='failed'` ＋ 没有路径 ⇒ 说「取不到」并给重试；点重试喊 onRetry", () => {
      let 重试 = 0
      const host = mount(() => <FileTree status="failed" onRetry={() => (重试 += 1)} />)

      expect(文本(host, "file-tree-failed")).toBe("文件清单加载失败")
      expect(无槽(host, "file-tree-empty")).toBe(true)

      const 钮 = 按钮(host, "file-tree-retry")
      expect(钮?.textContent?.trim()).toBe("重试")
      钮?.click()
      expect(重试).toBe(1)
    })

    test("已经有一份旧清单时，加载中 / 取不到都**不遮住**它——刷新不该把树整棵抹掉", () => {
      const 加载中 = mount(() => <FileTree paths={树("甲/a.txt")} status="loading" />)
      const 取不到 = mount(() => <FileTree paths={树("甲/a.txt")} status="failed" onRetry={() => {}} />)

      expect(路径(加载中)).toEqual(["甲"])
      expect(无槽(加载中, "file-tree-loading")).toBe(true)
      expect(路径(取不到)).toEqual(["甲"])
      expect(无槽(取不到, "file-tree-failed")).toBe(true)
    })

    test("不传 `status` ⇒ 仍然是原来的空态，且不出现加载 / 失败槽", () => {
      const 无来源 = mount(() => <FileTree />)
      const 空来源 = mount(() => <FileTree paths={树()} />)

      expect(文本(无来源, "file-tree-empty")).toBe("还没有文件")
      expect(文本(空来源, "file-tree-empty")).toBe("还没有文件")
      expect(无槽(无来源, "file-tree-loading")).toBe(true)
      expect(无槽(空来源, "file-tree-failed")).toBe(true)
    })
  })

  /**
   * 右键菜单（设计 §6.2）。
   *
   * ## 菜单不在 `host` 里
   *
   * Kobalte 的菜单是**传送门**进 `document.body` 的（实测），所以本组一律查 `document`，
   * 且 `afterEach` 必须清 body——否则上一轮的菜单留到下一轮，把「此刻有没有菜单」弄脏。
   *
   * ## 两项容易写错的操作（都来自实测，见 005/state.md 的探针记录）
   *
   * ① **点菜单项不能用 `.click()`**：Kobalte 在 `pointerup` 上选中，单独 `.click()` 不触发 `onSelect`。
   * ② 断言「没有菜单」时**不能把节点交给 `expect`**（`LEARNINGS #005-01`：红的实得值是节点会把整轮挂哑）。
   */
  describe("右键菜单（设计 §6.2）", () => {
    // 本组的探针（菜单内容 / 有菜单 / 菜单项 / 右键 / 点菜单项 …）已提到**顶层**——
    // T009 的删除确认要从**工具栏与菜单两个入口**走，两组得用同一套。见顶层那段注释。

    const 六个动作 = ["copy", "move", "upload", "download", "backup", "restore"] as const
    type 六动作 = (typeof 六个动作)[number]
    const 回调名: Record<六动作, keyof FileTreeProps> = {
      copy: "onCopy",
      move: "onMove",
      upload: "onUpload",
      download: "onDownload",
      backup: "onBackup",
      restore: "onRestore",
    }

    /** 开一棵单文件的树、**只**给 `action` 那一个回调接线，右键那行、点它，返回收到的路径。 */
    function 点它(action: 六动作, 别的接线: Partial<FileTreeProps> = {}) {
      const 收到: string[] = []
      const 接线: Partial<FileTreeProps> = {
        ...别的接线,
        [回调名[action]]: (path: string) => 收到.push(path),
      }
      const host = mount(() => <FileTree paths={树("a.md")} {...接线} />)

      右键(行按名(host, "a.md"))
      点菜单项(action)

      return 收到
    }

    describe("弹出与收起", () => {
      test("右键一行才弹出菜单——在那之前没有菜单", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)

        expect(有菜单()).toBe(false)
        右键(行按名(host, "a.md"))
        expect(有菜单()).toBe(true)
      })

      test("点一项之后菜单收起来——不留在屏幕上挡路", async () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("a.md")} onCopy={(path) => 收到.push(path)} />)

        右键(行按名(host, "a.md"))
        点菜单项("copy")
        // Kobalte 的菜单项在 `onSelect` 里用 `setTimeout` 才关（`menu-item-base.tsx`）——
        // 点完这一拍还没到，同步断言必然读成「还开着」。
        await 歇一拍()

        expect(有菜单()).toBe(false)
        expect(收到).toEqual(["a.md"])
      })
    })

    /**
     * **用户第 4 条**的要害：「右键后呼出右键弹窗，但是不选择对应的选项，弹窗不消失。
     * 我希望的是 windows 风格，鼠标左键单击弹窗以外的地方时，弹窗消失。」
     *
     * ⚠️ 这里的「以外」**不是**「消息菜单之外」那么简单——真栈读数（`context-menu-dismiss-probe.spec.ts`，
     * 跑完即删，读数落 `state.md` ⑦-④）把它量成了一个盒子问题：
     *
     * | 落点 | 在触发器盒子里？ | 菜单关不关 |
     * |---|---|---|
     * | 树内另一行 `(200,829)` | **是**（触发器盒子 `{69,145,262,696}`，与树区域盒子**逐字相同**） | **不关**（缺陷） |
     * | 工具栏搜索框 `(135,129)`（同一面板） | 否（在树区域上边界 145 之上） | 关 |
     * | 树栏之外 `(395,413)` | 否 | 关 |
     *
     * 根因：`ContextMenu` 的**触发器就是整片树区域**，而 Kobalte 的 `DismissableLayer` 拿
     * `excludedElements={[triggerRef]}` 把触发器**排除在「外面」之外**（`LEARNINGS #005-22` 之外的另一处
     * 同族：那一条讲 `data-slot` 被覆盖，这一条讲**语义**被「触发器」这个词带偏）⇒ 在整片树里
     * 左键**一律不算点外面**，只有点到树栏之外的工具栏/侧栏才关。
     *
     * 三条判据的**分界**不是随口的：① 是缺陷那一处；② 与 ① **同一面板、只差「在不在触发器里」**；
     * ③ 防的是**过度关闭**（例如改成「任何 pointerdown 都关」的假修法）。
     *
     * ## 变异记录（2026-10-11，拆掉 `ContextMenu.Content excludedElements={[]}` 这一处，据实记三类）
     *
     * 实得：**只有 ① 红**（`3 pass / 1 fail`）。⇒ ② ③ ④ 三条**不是这条修复的守护者**
     * （`LEARNINGS #003-03` 第 ③ 类，`#005-18` 的「假绿」要写进这个 spec 的文件头）：
     * ② 在修复前后都关——它守的是**边界的另一侧**（「外面」必须照旧收），不是这一侧的缺陷；
     * ③ 在修复前后都不关——它守的是**过度关闭**，而这次没有那种错法；
     * ④ 只钉「收掉之后还能用」，左键那一步没收掉它也不红（它后面会重新右键另一行，菜单照样开）。
     * **① 是唯一有牙的那条**——别把这一组的绿读成「四层防护」。
     */
    describe("点外面收掉（用户第 4 条：Windows 习惯）", () => {
      test("左键点**树内另一行** ⇒ 菜单收掉——它就在触发器之内，正是缺陷那一处", async () => {
        const host = mount(() => <FileTree paths={树("甲.md", "乙.md")} />)

        右键(行按名(host, "甲.md"))
        // `createInteractOutside` 的 pointerdown 监听是在 `setTimeout(…, 0)` 里注册的
        // （`MGQGUY64.jsx:104`）——不等这一拍宏任务，下面派出去的事件它收不到。
        await 歇一拍()
        expect(有菜单(), "前提：右键之后菜单得先开着").toBe(true)

        左键点(行按名(host, "乙.md"))
        await 等到(() => !有菜单())

        expect(有菜单(), "在树里左键点一下，菜单就该收掉（Windows 习惯）").toBe(false)
      })

      test("左键点**工具栏搜索框**（同一面板、触发器之外） ⇒ 也收掉——把边界钉成两条", async () => {
        const host = mount(() => <FileTree paths={树("甲.md")} />)

        右键(行按名(host, "甲.md"))
        await 歇一拍()
        expect(有菜单()).toBe(true)

        左键点(槽(host, "file-tree-search"))
        await 等到(() => !有菜单())

        expect(有菜单(), "树区域之外（工具栏）左键应当收掉菜单").toBe(false)
      })

      test("左键点**菜单自己**（分隔符） ⇒ **不许**收掉——防「任何左键都关」的过度关闭", async () => {
        const host = mount(() => <FileTree paths={树("甲.md")} />)

        右键(行按名(host, "甲.md"))
        await 歇一拍()
        expect(有菜单()).toBe(true)

        左键点(菜单内容()?.querySelector<HTMLElement>("[data-slot='context-menu-separator']"))
        await 歇一拍()

        expect(有菜单(), "点在菜单里面不是「点外面」，菜单必须还开着").toBe(true)
      })

      test("收掉之后，右键**另一行**照样能开、作用对象是那一行——「能关」不等于「关了还能用」", async () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("甲.md", "乙.md")} onCopy={(path) => 收到.push(path)} />)

        右键(行按名(host, "甲.md"))
        await 歇一拍()
        左键点(行按名(host, "乙.md"))
        await 等到(() => !有菜单())

        右键(行按名(host, "乙.md"))
        await 歇一拍()
        expect(有菜单(), "收掉之后右键另一行必须还能开").toBe(true)
        点菜单项("copy")
        await 歇一拍()

        expect(收到, "作用对象要跟着这一次的右键走，不是上一次的残留").toEqual(["乙.md"])
      })
    })

    describe("项齐备（设计 §6.2 的四组 ＋ 本仓自己的一组）", () => {
      test("十五个动作齐备，顺序即设计表里的四行、外加本仓最前与最后那两组、以及计划 3 的解析子菜单", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(菜单动作()).toEqual([
          // 第一组（2026-10-12）：打开——看一眼、交给中栏，压在菜单最上
          "open",
          // 计划 3：解析（二级菜单的入口；自成一组，紧跟「打开」）
          "parse",
          // 第二组：新建文件 / 新建文件夹
          "create-file",
          "create-dir",
          // 第三组：重命名 / 复制 / 移动 / 删除（设计表原样）
          "rename",
          "copy",
          "move",
          "delete",
          // 第四组：上传（文件 / 文件夹）与下载
          "upload",
          "upload-folder",
          "download",
          // 第五组：备份到 MinIO / 从 MinIO 拉回
          "backup",
          "restore",
          // 第六组：**本仓自己的一组**（2026-10-10 用户裁定）。这两项都不是设计表那十项里的：
          //   `copy-path` = 把这一行的**路径**放进剪贴板（设计表里的 `copy` 复制的是**文件**，宾语不同）；
          //   `refresh`   = 重取一次文件清单。
          //   它们**从第二组挪出来**、自成一组落在最下——分组轴换成了**「动不动东西」**：
          //   上面四组九项都会写盘或写云，这两项只是「看一眼」。
          "copy-path",
          "refresh",
        ])
      })

      test("七组之间有六个分隔符——分组是画出来的，不是要用户从顺序里猜", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(分隔符数()).toBe(6)
      })

      test("每一项的文案就是设计表里那十个词，外加本仓的「打开」「上传文件夹」那两项，以及「解析」", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(菜单文案()).toEqual([
          "打开",
          "解析",
          "新建文件",
          "新建文件夹",
          "重命名",
          "复制",
          "移动",
          "删除",
          "上传",
          "上传文件夹",
          "下载",
          "备份到 MinIO",
          "从 MinIO 拉回",
          "文件路径",
          "刷新",
        ])
      })
    })

    /**
     * 第五组：**不改动任何东西**的两项（2026-10-10 用户下达）。
     *
     * 「刷新」要解决的问题：`workspace-entry.tsx` 那道重取的闸门（`清单重取`）**只由我们自己的
     * 文件动作拨**（建/改名/删/复制/移动办成、上传成功）——AI 在沙箱里建了删了文件、别的进程动了盘，
     * 界面**永远不会自己变**。这一项就是给用户一个手动拨它的入口。
     */
    describe("第五组：刷新（不改动任何东西的一项）", () => {
      test("「文件路径」与「刷新」同组、落在菜单最下", () => {
        const host = mount(() => <FileTree paths={树("a.md")} onRefresh={() => {}} />)
        右键(行按名(host, "a.md"))

        expect(菜单分组().at(-1)).toEqual(["copy-path", "refresh"])
        // 计划 3：「解析」自成一组，压在「打开」之后、「新建」之前
        expect(菜单分组()[1]).toEqual(["parse"])
        // 反证：`copy-path` **不再**与 `copy` 同组（它原先紧跟 `copy`，理由是「两个『复制』排一起
        // 好分辨」）。少了这一条，一个「只把 `refresh` 追加在末尾、`copy-path` 留在原地」的实现
        // 照样绿——而那没做到用户要的「两项同一个分组」。
        expect(菜单分组().some((组) => 组.includes("copy") && 组.includes("copy-path"))).toBe(false)
      })

      test("点「刷新」走 onRefresh", () => {
        let 刷过 = 0
        const host = mount(() => (
          <FileTree
            paths={树("a.md")}
            onRefresh={() => {
              刷过 += 1
            }}
          />
        ))
        右键(行按名(host, "a.md"))

        点菜单项("refresh")

        expect(刷过).toBe(1)
      })

      /**
       * **「刷新」不要作用对象**——它作用于**整份清单**，与「右键的是哪一行」无关。
       *
       * 判据必须钉**右键空白处**这一支（同 `file-tree.tsx` 的 `落点`：空白处正是「没有对象」
       * 的那个现场）。对照组**同屏**给出：同一时刻 `复制`/`删除` 是禁用的——少了这个对照，
       * 一个「把 `禁用: false` 写死」的实现也照样过。
       */
      test("右键**空白处**：要对象的项全禁用，只有「刷新」照常可用、点得动", () => {
        const 刷了: string[] = []
        const host = mount(() => (
          <FileTree
            paths={树("a.md")}
            onRefresh={() => 刷了.push("刷")}
            onCopy={() => {}}
            onDelete={() => {}}
          />
        ))

        右键(槽(host, "file-tree-region"))

        expect(项禁用("copy")).toBe(true)
        expect(项禁用("delete")).toBe(true)
        expect(项禁用("refresh")).toBe(false)

        点菜单项("refresh")
        expect(刷了).toEqual(["刷"])
      })

      test("省略 onRefresh ⇒ 「刷新」禁用（未接线即禁用，同其余各项）", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(项禁用("refresh")).toBe(true)
      })
    })

    describe("作用对象", () => {
      test("作用于**右键那一行**，不是当前选中那一行——两者可以不是同一行", () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("甲.md", "乙.md")} onCopy={(path) => 收到.push(path)} />)

        行按名(host, "甲.md")?.click() // 先选中「甲」
        右键(行按名(host, "乙.md")) // 但右键的是「乙」
        点菜单项("copy")

        expect(收到).toEqual(["乙.md"])
      })
    })

    /**
     * **复制只对普通文件成立；移动对文件与目录都成立**（2026-10-11 用户裁定「支持移动文件夹」）。
     *
     * ## 两项为什么不再共用一条谓词（这一组存在的理由）
     *
     * T020 时两项共用 `要文件()`，因为服务端**一项都不认目录**。2026-10-11 移动那侧放开了
     * （`rename` 对目录天然是整棵搬走），复制那侧**刻意没放开**——目录要递归复制、还得回答
     * 「深树里有一层是链接怎么办」，是另一轮的事（裁定与理由见 `openhive/file.ts` 文件头）。
     * ⇒ 从这一刻起两条谓词必须分开，而**这一组就是钉住「它们确实分了家」的那条线**。
     *
     * 与上面「作用对象」那组**不是同一件事**：那组问的是**有没有对象**（右键空白处），
     * 这组问的是**对象对不对**（右键一个目录）。两条失效路径的修法不同，混在一起会读成一个。
     *
     * ⚠️ 判据落在 `aria-disabled`（`项禁用`），不是「点了没反应」：Kobalte 的禁用项不派发事件，
     * 拿「收没收到」去验的话，**把类型判据整段删掉这条用例照样绿**。
     */
    describe("复制只画在文件行上，移动文件与目录都画", () => {
      /** 三个都接线：好分辨「因类型而禁用」与「因没接线而禁用」——后者对任何行都禁用。 */
      const 接线了 = { onCopy: () => {}, onMove: () => {}, onDownload: () => {} }

      test("右键一个**目录** ⇒ 复制禁用、移动可用", () => {
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} {...接线了} />)

        右键(行按名(host, "材料"))

        expect(项禁用("copy")).toBe(true)
        expect(项禁用("move")).toBe(false)
      })

      /** 对照：同一棵树上右键**文件**两项都活——否则上面那条会退化成「永远为真」（`#003-03` 第②类）。 */
      test("右键那个目录里的**文件** ⇒ 复制与移动都可用", () => {
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} {...接线了} />)
        // 默认全收缩（⑦-5）⇒ 先全打开，深层那一行才右键得到。⚠️ 这一句是 2026-10-11 **补的**：
        // 漏掉它的时候，这条用例整条在空转（右键一个 `undefined` ⇒ 菜单没开 ⇒ `项禁用` 读成 `false`）
        // 而整轮照样全绿；发现手段是让 `行按名` 找不到就抛（见它的文件头）。
        动作(host, "expand-all")?.click()

        右键(行按名(host, "话单.csv"))

        expect(项禁用("copy")).toBe(false)
        expect(项禁用("move")).toBe(false)
      })

      /**
       * 右键的**对象换了**，禁用态就得跟着换——而且**两项换的方向不一样**。
       *
       * 判据是 `菜单对象()` 这个信号，而菜单项是**常驻**的（Kobalte 关闭时不卸载，见 `有菜单`）。
       * 一次性算出来的实现（挂载时算一次、或者拿第一次右键那个对象）会在这里露出来：
       * 先右键文件（两项都活）再右键目录（复制该灰、移动该亮），中间没有任何重新挂载。
       */
      test("第二次右键换到目录 ⇒ 复制跟着禁用，移动仍可用", () => {
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} {...接线了} />)
        动作(host, "expand-all")?.click() // 同上：默认全收缩（⑦-5）⇒ 深层那一行得先让它可见

        右键(行按名(host, "话单.csv"))
        expect(项禁用("copy")).toBe(false)

        右键(行按名(host, "材料"))

        expect(项禁用("copy")).toBe(true)
        expect(项禁用("move")).toBe(false)
      })
    })

    /**
     * 「文件路径」——把被右键那一行在**项目内**的路径放进剪贴板（2026-10-11 · 右键菜单第八项）。
     *
     * ## 用户要的是什么
     *
     * 「…单击右键弹出右键弹窗，选定『文件路径』按钮后，即复制该文件/文件夹的路径信息，此时我就可以把
     * 路径粘贴到右栏的 AI 会话文本框中，为 AI 指定对应的文件/文件夹信息。」⇒ 复制的必须是**AI 能用**的形式：
     * 项目内相对路径（用户裁定，备选是绝对路径）。因为会话的工作目录就是项目目录
     * （`session-actions.ts:63` / `ai-session-slot.tsx:231`），中台那几支又对文件请求无条件按项目根锚定
     * （`openhive-files.ts` 的头注）⇒ `资料/8·17/话单.csv` 这种写法贴进会话框**直接可用**；
     * 绝对路径反而长、带盘符与空格歧义、还会泄露本机目录结构。
     *
     * ## 目录为什么要补尾斜杠
     *
     * 「这是一个目录」得由**路径本身**说清。上游 `fs.list` 对目录本来就这么标（`openhive-files.ts`
     * 给目录补 `path.sep`，树里显示成 `资料\`）——这里沿用**仓里已有的记号**，不发明第二种写法
     * （`#005-20`）。
     *
     * ## 本组为什么能读**真** toast
     *
     * 这一层新开了一个观测面：toast 落在 `document.body` 里，**读得到**（2026-10-11 探针：挂上
     * `<ToastRegion v2={false} />` 之后 body 文本里就有 `已复制资料/8·17/话单.csv`）。所以本组
     * **不 mock 任何模块**——判据走过 `showToast` → 上游 toast 组件的**真**那条路。为什么值得费这一步：
     * 失败时「有没有告诉用户」与「有没有谎称成功」是**两条独立的判据**，而它们在本仓此前**没有观测面**
     * （全仓此前没有任何一条用例断过 toast）。
     *
     * ⚠️ toast 的 store 是**模块级**的 ⇒ 每条用例之后必须 `toaster.clear()`：不清的话上一条的成功提示会
     * 残到下一条里，让「有没有 error 提示」读成「上一轮剩下的」。这是 `#005-19`（作用对象是刚点的那一行、
     * 不是残留）同一族问题在**屏幕之外**的那一半。
     */
    describe("「文件路径」把相对路径放进剪贴板", () => {
      /** 挂一棵树**＋真 toast 区域**——本组要断提示，就得先把提示的落点挂起来。 */
      const 挂带提示 = (element: () => JSX.Element) => mount(() => <><ToastRegion v2={false} />{element()}</>)

      const 剪贴板 = navigator.clipboard as unknown as {
        writeText(value: string): Promise<void>
        readText(): Promise<string>
      }

      /** 哨兵：每条用例先把剪贴板写成它，「有没有真的写进去」才有判别力。 */
      const 哨兵 = "哨兵：没被碰过才对"

      /**
       * 屏幕上那一类提示的全文（`success` / `error`），没有就 `null`。
       *
       * 断在**字符串**上、不把节点交给 `expect`（`#005-01`：红的实得值是节点会把整轮挂哑）。
       */
      const 提示文本 = (variant: "success" | "error") =>
        document.body.querySelector<HTMLElement>(`[data-variant='${variant}']`)?.textContent ?? null

      beforeEach(async () => {
        await 剪贴板.writeText(哨兵)
      })

      afterEach(() => {
        // 见上面文件头：store 是模块级的，不清就会串味到下一条用例。
        toaster.clear()
      })

      test("右键一个**文件** ⇒ 剪贴板里是它在项目里的相对路径，且**不弹成功提示**", async () => {
        const host = 挂带提示(() => <FileTree paths={树("资料/8·17/话单.csv")} />)
        动作(host, "expand-all")?.click() // 默认全收缩（⑦-5）⇒ 深层那一行要先让它可见

        右键(行按名(host, "话单.csv"))
        点菜单项("copy-path")
        await 歇一拍()

        expect(await 剪贴板.readText()).toBe("资料/8·17/话单.csv")
        expect(提示文本("success"), "复制成功**不再**弹提示（2026-10-13 用户裁定：那条提示遮住会话框、还要手动关）").toBeNull()
      })

      test("右键一个**文件夹** ⇒ 尾上补一个斜杠，让路径自己说清「这是目录」", async () => {
        const host = 挂带提示(() => <FileTree paths={树("资料/8·17/话单.csv")} />)
        动作(host, "expand-all")?.click()

        右键(行按名(host, "8·17"))
        点菜单项("copy-path")
        await 歇一拍()

        expect(await 剪贴板.readText()).toBe("资料/8·17/")
      })

      /**
       * 与「作用对象」那组同一条性质，但判据的**射程**不同：那组看的是回调收到了什么，这组看的是
       * **剪贴板里最后落的是哪一个**——一个「拿第一次右键那个对象」的实现，回调那层可以全对，
       * 这里才露出来（`#005-19`：「能开」与「开在谁身上」是两条独立判据）。
       */
      test("复制的是**刚右键那一行**，不是上一次的残留", async () => {
        const host = 挂带提示(() => <FileTree paths={树("甲.md", "乙.md")} />)

        右键(行按名(host, "甲.md"))
        点菜单项("copy-path")
        await 歇一拍()
        expect(await 剪贴板.readText()).toBe("甲.md")

        右键(行按名(host, "乙.md"))
        点菜单项("copy-path")
        await 歇一拍()

        expect(await 剪贴板.readText(), "作用对象要跟着这一次的右键走").toBe("乙.md")
      })

      /**
       * 失败路径。与 `workspace-entry.tsx:227`「成功不吵」那条先例**故意不同**（`#005-28`：那条理由的前提是
       * 「动作之后屏幕就换了地方」，用户看得见结果；这里复制**不改变任何可见状态**——不吭声的话，
       * 「复制成功了」与「复制压根没发生」在屏幕上**长得一模一样**）。
       *
       * 所以这条钉**两条独立判据**：① 说了「失败」；② **没**说「成功」、且盘上**没写脏**
       * （哨兵还在）。只钉 ① 的话，一个「失败也弹成功提示」的实现照样绿。
       */
      test("写不进剪贴板 ⇒ 报一句失败、**不谎称成功**，也没往剪贴板里写东西", async () => {
        const host = 挂带提示(() => <FileTree paths={树("笔记.md")} />)
        const 原生 = navigator.clipboard
        // 两条路都断掉：happy-dom 本来就没有 `execCommand`（`typeof === "undefined"`，2026-10-11 实测），
        // 这里再把 `navigator.clipboard` 摘掉 ⇒ `复制文本` 只能回 false。
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true })
        try {
          右键(行按名(host, "笔记.md"))
          点菜单项("copy-path")
          await 歇一拍()

          expect(提示文本("error"), "写不进去要说出来（否则「没复制成」与「复制成了」在屏幕上没区别）").not.toBeNull()
          expect(提示文本("success"), "没成就不许报成").toBeNull()
        } finally {
          Object.defineProperty(navigator, "clipboard", { value: 原生, configurable: true })
        }

        // 还原之后回收看：一次都没写进去 ⇒ 哨兵原样还在（「不谎称成功」的第二半：盘上也要干净）。
        expect(await 剪贴板.readText()).toBe(哨兵)
      })
    })

    describe("每个动作各回传各的", () => {
      // 上传**不在**这一组里：它收的是**落点目录**，不是被右键那一行的路径（见下面单独那组）。
      for (const action of 六个动作.filter((action) => action !== "upload")) {
        test(`点「${action}」只喊它自己的回调，带上被右键那一行的路径`, () => {
          expect(点它(action)).toEqual(["a.md"])
        })
      }

      test("菜单「重命名」走的是工具栏那一个——两个入口同一件事：就地编辑那一行", () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("a.md")} onRename={(path, name) => { 收到.push(`${path}=>${name}`) }} />)

        右键(行按名(host, "a.md"))
        点菜单项("rename")

        // 与工具栏同一个行为：先落输入条，敲 Enter 才回传（T018）
        expect(收到).toEqual([])
        expect(无槽(host, "file-tree-rename-input")).toBe(false)
        expect(输入条(host, "file-tree-rename-input").value).toBe("a.md")

        条里敲(条里打字(host, "file-tree-rename-input", "b.md"), "Enter")

        expect(收到).toEqual(["a.md=>b.md"])
      })

      test("删除走的是工具栏那个 onDelete（同样过二次确认，T009 起）", async () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("a.md")} onDelete={(path) => { 收到.push(path) }} />)

        右键(行按名(host, "a.md"))
        点菜单项("delete")
        await 歇一拍()

        // 「同样过二次确认」这句写进了用例名，就得有断言配它——只断言终值的话，
        // 一个**直接喊**的实现照样满足（收到的一样是 `["a.md"]`）。`#004-14`
        expect(有删除弹窗()).toBe(true)
        expect(收到).toEqual([])

        删弹窗内("file-delete-ok")?.click()
        await 歇一拍()

        expect(收到).toEqual(["a.md"])
      })

      test("右键一个**目录**建文件夹 ⇒ 落点就是它自己", async () => {
        const 收到: { kind: string; parent: string; name: string }[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onCreate={(input) => { 收到.push(input) }} />
        ))

        右键(行按名(host, "材料"))
        点菜单项("create-dir")
        await 歇一拍()
        弹窗填("子目录")
        弹窗提交()

        expect(收到).toEqual([{ kind: "directory", parent: "材料", name: "子目录" }])
      })

      test("右键一个**文件**建文件 ⇒ 落点是它所在的目录，不是文件自己", async () => {
        const 收到: { kind: string; parent: string; name: string }[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onCreate={(input) => { 收到.push(input) }} />
        ))
        动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先全打开，深层那一行才右键得到

        右键(行按名(host, "话单.csv"))
        点菜单项("create-file")
        await 歇一拍()
        弹窗填("笔记.md")
        弹窗提交()

        expect(收到).toEqual([{ kind: "file", parent: "材料", name: "笔记.md" }])
      })
    })

    /**
     * 上传收的是**落点目录**，不是被右键那一行的路径——与 `onCreate` 的 `parent` 同一族
     * （「往哪儿放」问的是目录，不是「拿谁当参照」）。
     *
     * 判类型这件事**只有本组件做得了**：它手里有 `节点表`。而接收方（`workspace-entry`）
     * 那一侧只有一份**扁平的**文件清单——目录根本不在里面，它要靠「有没有以 `材料/` 开头的项」
     * 去推。把同一条规则推给每个接收方各写一遍，就是 `LEARNINGS #002-06` 那种会各漂一半的两份。
     */
    describe("上传收的是落点目录", () => {
      test("右键一个**目录**并上传 ⇒ 传到它自己", () => {
        const 收到: string[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onUpload={(dir) => 收到.push(dir)} />
        ))

        右键(行按名(host, "材料"))
        点菜单项("upload")

        expect(收到).toEqual(["材料"])
      })

      test("右键一个**文件**并上传 ⇒ 传到它所在的目录", () => {
        const 收到: string[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onUpload={(dir) => 收到.push(dir)} />
        ))
        动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先全打开，深层那一行才右键得到

        右键(行按名(host, "话单.csv"))
        点菜单项("upload")

        expect(收到).toEqual(["材料"])
      })

      /** 空白处右键 ⇒ 没有作用对象，落点＝根——「传到项目根」是说得通的（同上面那条注释）。 */
      test("空白处上传 ⇒ 传到项目根", () => {
        const 收到: string[] = []
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} onUpload={(dir) => 收到.push(dir)} />)

        右键(槽(host, "file-tree-region"))
        点菜单项("upload")

        expect(收到).toEqual([""])
      })

      /**
       * 上传**文件夹**（2026-10-24 用户下达）收的落点与 `onUpload` **逐字相同**：
       * 右键目录 ⇒ 它自己、右键文件 ⇒ 它所在的目录、空白 ⇒ 根。两条入口共用同一套「往哪儿放」，
       * 不在接收方各写一份（`LEARNINGS #002-06`）。
       */
      test("右键一个**目录**并上传文件夹 ⇒ 传到它自己", () => {
        const 收到: string[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onUploadFolder={(dir) => 收到.push(dir)} />
        ))

        右键(行按名(host, "材料"))
        点菜单项("upload-folder")

        expect(收到).toEqual(["材料"])
      })

      test("右键一个**文件**并上传文件夹 ⇒ 传到它所在的目录", () => {
        const 收到: string[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onUploadFolder={(dir) => 收到.push(dir)} />
        ))
        动作(host, "expand-all")?.click()

        右键(行按名(host, "话单.csv"))
        点菜单项("upload-folder")

        expect(收到).toEqual(["材料"])
      })

      test("空白处上传文件夹 ⇒ 传到项目根", () => {
        const 收到: string[] = []
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onUploadFolder={(dir) => 收到.push(dir)} />
        ))

        右键(槽(host, "file-tree-region"))
        点菜单项("upload-folder")

        expect(收到).toEqual([""])
      })
    })


    describe("未接线即禁用（同 T005／T006／T007 的口径）", () => {
      /** 设计 §6.2 的十项。**照它去问、而不是照菜单里有什么去问**——菜单为空时后者会空跑成假绿。 */
      const 十项 = [
        "create-file",
        "create-dir",
        "rename",
        "copy",
        "move",
        "delete",
        "upload",
        "download",
        "backup",
        "restore",
      ]
      /**
       * 菜单里**全部十四项**（按渲染顺序）：`open` ＋ 设计 §6.2 十项 ＋ `upload-folder`
       * ＋ 本仓两项（`copy-path` / `refresh`）。
       *
       * ⚠️ 与 `十项` 的差别正是多了 `open`、`upload-folder` 与 `copy-path` / `refresh` 这四项：
       * `copy-path` **不靠接线**（它只靠「右键有没有对象」），所以「只接 onOpen」的判据里它
       * 会**照旧可用**——断言要把它算进去。
       */
      const 全部十四项 = ["open", ...十项, "upload-folder", "copy-path", "refresh"]
      /** 这些项里**还能点**的那些。 */
      const 还活着的 = (项: readonly string[]) => 项.filter((action) => !项禁用(action))

      test("什么都没接线 ⇒ 十项全是禁用态——一个点了没反应的项是对用户的谎", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(还活着的(十项)).toEqual([])
        // 「上传文件夹」是本仓加的一项（2026-10-24），同样受「未接线即禁用」约束
        expect(项禁用("upload-folder")).toBe(true)
      })

      test("只接了备份 ⇒ 只有「备份到 MinIO」可用，其余五项仍禁用", () => {
        const host = mount(() => <FileTree paths={树("a.md")} onBackup={() => {}} />)
        右键(行按名(host, "a.md"))

        expect(还活着的(六个动作)).toEqual(["backup"])
      })

      test("只接 onOpen ⇒ 全部十四项里只有「打开」与「文件路径」可用（copy-path 不靠接线）", () => {
        const host = mount(() => <FileTree paths={树("a.md")} onOpen={() => {}} />)
        右键(行按名(host, "a.md"))

        // 「打开」这一项必须**真在菜单里**——不存在的项会被 `项禁用` 读成「亮」，这条会空转成假绿。
        expect(菜单项("open") !== null, "「打开」这一项必须在菜单里").toBe(true)
        expect(还活着的(全部十四项)).toEqual(["open", "copy-path"])
      })

      test("onOpen 省略 ⇒ 「打开」也是禁用态", () => {
        const host = mount(() => <FileTree paths={树("a.md")} />)
        右键(行按名(host, "a.md"))

        expect(菜单项("open") !== null, "「打开」这一项必须在菜单里").toBe(true)
        expect(项禁用("open")).toBe(true)
      })
    })

    describe("没有作用对象", () => {
      test("树是空的时候右键仍能弹菜单：新建与上传可用（落在根），要对象的动作禁用", async () => {
        const 收到: { kind: string; parent: string; name: string }[] = []
        const host = mount(() => (
          <FileTree
            paths={树()}
            onCreate={(input) => { 收到.push(input) }}
            onUpload={() => {}}
            onCopy={() => {}}
          />
        ))

        // 空态那一块也在触发器里——「一个文件都没有」时右键，正是最想新建/导入的时候
        右键(槽(host, "file-tree-empty"))

        expect(有菜单()).toBe(true)
        expect(项禁用("create-file")).toBe(false)
        expect(项禁用("create-dir")).toBe(false)
        // 上传要的是**落点目录**，没有对象时落点＝根——「传到项目根」是说得通的，故不因缺对象而禁用
        expect(项禁用("upload")).toBe(false)
        // 复制不一样：已接线，但此刻没有作用对象 ⇒ 不凭空复制
        expect(项禁用("copy")).toBe(true)

        点菜单项("create-file")
        await 歇一拍()
        弹窗填("话单.csv")
        弹窗提交()
        expect(收到).toEqual([{ kind: "file", parent: "", name: "话单.csv" }])
      })
    })

    describe("下载：单文件发行下载；文件夹 / 多选走打包（2026-10-20）", () => {
      /** 右键菜单里「下载」那一项的文案（动态：多选时带 N）。 */
      const 下载文案 = () => 菜单项("download")?.textContent?.trim()

      test("右键**单个文件** ⇒ 只喊 onDownload，onArchive 一次都不喊", async () => {
        const 单: string[] = []
        const 包: Array<[readonly string[], string]> = []
        const host = mount(() => (
          <FileTree
            paths={树("材料/话单.csv")}
            onDownload={(path) => 单.push(path)}
            onArchive={(paths, kind) => 包.push([paths, kind])}
          />
        ))
        动作(host, "expand-all")?.click() // 默认全收缩（`#005-36`）

        右键(行按名(host, "话单.csv"))
        expect(有菜单()).toBe(true)
        expect(下载文案()).toBe("下载")
        点菜单项("download")
        await 歇一拍()

        expect(单).toEqual(["材料/话单.csv"])
        // 单文件不许被打包。
        expect(包).toEqual([])
      })

      test("右键**文件夹** ⇒ 只喊 onArchive([路径], \"folder\")，onDownload 一次都不喊", async () => {
        const 单: string[] = []
        const 包: Array<[readonly string[], string]> = []
        const host = mount(() => (
          <FileTree
            paths={树("材料/话单.csv")}
            onDownload={(path) => 单.push(path)}
            onArchive={(paths, kind) => 包.push([paths, kind])}
          />
        ))

        右键(行按名(host, "材料"))
        expect(有菜单()).toBe(true)
        expect(下载文案()).toBe("下载")
        点菜单项("download")
        await 歇一拍()

        expect(包).toEqual([[["材料"], "folder"]])
        // 文件夹不许走单文件下载。
        expect(单).toEqual([])
      })

      test("Ctrl 选中两项后右键**已选中**的行 ⇒ 文案「下载选中的 2 项」，交出整个选中集", async () => {
        const 单: string[] = []
        const 包: Array<[readonly string[], string]> = []
        const host = mount(() => (
          <FileTree
            paths={树("甲.csv", "乙.csv")}
            onDownload={(path) => 单.push(path)}
            onArchive={(paths, kind) => 包.push([paths, kind])}
          />
        ))

        点行(host, "甲.csv")
        点行(host, "乙.csv", { ctrl: true })
        右键(行按名(host, "甲.csv"))
        expect(有菜单()).toBe(true)
        expect(下载文案()).toBe("下载选中的 2 项")
        点菜单项("download")
        await 歇一拍()

        expect(包).toEqual([[["甲.csv", "乙.csv"], "selection"]])
        expect(单).toEqual([])
      })

      test("选中两项后右键**未选中**的那一行 ⇒ 文案仍是「下载」，只作用于右键那一行", async () => {
        const 单: string[] = []
        const 包: Array<[readonly string[], string]> = []
        const host = mount(() => (
          <FileTree
            paths={树("甲.csv", "乙.csv", "丙.csv")}
            onDownload={(path) => 单.push(path)}
            onArchive={(paths, kind) => 包.push([paths, kind])}
          />
        ))

        点行(host, "甲.csv")
        点行(host, "乙.csv", { ctrl: true })
        右键(行按名(host, "丙.csv"))
        expect(下载文案()).toBe("下载")
        点菜单项("download")
        await 歇一拍()

        expect(单).toEqual(["丙.csv"])
        // 未选中的行不许把别人的选中集带上。
        expect(包).toEqual([])
      })

      test("选中两项后右键**未选中**的文件夹 ⇒ 只打包该文件夹，onDownload 一次都不喊", async () => {
        const 单: string[] = []
        const 包: Array<[readonly string[], string]> = []
        const host = mount(() => (
          <FileTree
            paths={树("丙/丁.csv", "甲.csv", "乙.csv")}
            onDownload={(path) => 单.push(path)}
            onArchive={(paths, kind) => 包.push([paths, kind])}
          />
        ))

        点行(host, "甲.csv")
        点行(host, "乙.csv", { ctrl: true })
        右键(行按名(host, "丙"))
        expect(有菜单()).toBe(true)
        点菜单项("download")
        await 歇一拍()

        // 未选中的文件夹只作用于自己——不许把选中集带过来，也不许走单文件下载。
        expect(包).toEqual([[["丙"], "folder"]])
        expect(单).toEqual([])
      })

      test("文件夹没接 onArchive ⇒ 「下载」置灰（点了没反应的项是对用户的谎）", () => {
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} onDownload={() => {}} />)

        右键(行按名(host, "材料"))

        expect(项禁用("download")).toBe(true)
      })

      test("单文件没接 onDownload ⇒ 「下载」置灰", () => {
        const host = mount(() => <FileTree paths={树("材料/话单.csv")} onArchive={() => {}} />)
        动作(host, "expand-all")?.click()

        右键(行按名(host, "话单.csv"))

        expect(项禁用("download")).toBe(true)
      })

      test("旧「无法下载文件夹」弹窗不再可达（连 import 都不在了）", async () => {
        // ⚠️ 两个回调都挂上：只挂 `onArchive` 的话，旧实现的 `点下载` 在 `!onDownload` 时早退，
        // 这条会**恒绿**（`#003-03` ③：变异全绿＝用例没测到东西）。
        const host = mount(() => (
          <FileTree paths={树("材料/话单.csv")} onDownload={() => {}} onArchive={() => {}} />
        ))

        右键(行按名(host, "材料"))
        // 先立前提：菜单真的开了、这一项真的可点——否则「点了没弹窗」可能只是没点到。
        expect(有菜单()).toBe(true)
        expect(项禁用("download")).toBe(false)
        点菜单项("download")
        await 歇一拍()

        // 断在**布尔**上（`#005-01`：实得值是节点会把整轮挂哑——实测这条在变异下确实挂死）。
        expect(document.body.querySelector("[data-slot='file-download-dialog']") === null).toBe(true)
      })
    })
  })

  describe("删除二次确认 + 选中点亮 / 置灰（FR-006 / 设计 §6.1 / US2 AC2·AC4）", () => {
    /**
     * 确认**弹窗**开着吗——`有删除弹窗()` 断在**布尔**上（同 `无槽`：`expect(节点).toBeNull()`
     * 这类断言红了会把整轮挂死，`LEARNINGS #005-01`）。
     *
     * 探针在文件头部（`删弹窗内` / `有删除弹窗`）：查的是 `document`，不是 `host`——
     * 「它不在文件树栏里」本身就是这条改动要钉的判据之一（见那里长注释）。
     */

    test("接了线但**没选中**：重命名 / 删除都是置灰态（FR-006「未选中置灰」／US2 AC4「置灰不可点」）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onRename={() => {}} onDelete={() => {}} />)

      expect(按钮(host, "file-tree-action-rename")?.disabled).toBe(true)
      expect(按钮(host, "file-tree-action-delete")?.disabled).toBe(true)
    })

    test("选中一项后：重命名 / 删除都可点（「选中后点亮」）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onRename={() => {}} onDelete={() => {}} />)

      行按名(host, "话单.csv")?.click()

      expect(按钮(host, "file-tree-action-rename")?.disabled).toBe(false)
      expect(按钮(host, "file-tree-action-delete")?.disabled).toBe(false)
    })

    test("未接线时纵使选中了仍禁用——「没接线」与「没选中」是**两条独立**的禁用理由（同 T008 菜单那组）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} />)

      行按名(host, "话单.csv")?.click()

      expect(按钮(host, "file-tree-action-rename")?.disabled).toBe(true)
      expect(按钮(host, "file-tree-action-delete")?.disabled).toBe(true)
    })

    test("删除按钮**点亮时**才带 danger token，置灰时不带（设计 §6.1：「删除：选中后点亮（红色）」）", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={() => {}} />)
      const 删除 = () => 按钮(host, "file-tree-action-delete")

      expect(删除()?.classList.contains("text-v2-state-fg-danger")).toBe(false)

      行按名(host, "话单.csv")?.click()

      expect(删除()?.classList.contains("text-v2-state-fg-danger")).toBe(true)
    })

    test("重命名**不带** danger token——设计要求红的只有删除", () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onRename={() => {}} />)

      行按名(host, "话单.csv")?.click()

      expect(按钮(host, "file-tree-action-rename")?.classList.contains("text-v2-state-fg-danger")).toBe(false)
    })

    /**
     * ⑦-③ 的要害判据：确认走的是**弹窗**，不是文件树栏底部那条内联横幅。
     *
     * 改之前那条真栈实测是钉在 `file-tree` 栏最底、**整栏宽**（262px ＝ 与工具栏同宽）、
     * 且在**树区域之外**（上 813 vs 树区域止于 809）——点第 3 行、条出现在 800px 外。
     *
     * ⚠️ 「有弹窗」与「弹窗不在栏里」是**两条独立判据**（`#004-19` / `#005-19` 的「开在谁身上」）：
     * 只钉前者，一个把它渲染回 host 里的实现照样全绿。
     */
    test("删除确认是个**弹窗**（落在 document.body），**不是**文件树栏里的内联条（⑦-③ 的要害）", async () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={() => {}} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      expect(有删除弹窗()).toBe(true)
      // 「不在 host 里」是这条改动的核心：内联条正是长在 host（＝文件树栏）里面的。
      expect(无槽(host, "file-delete-dialog")).toBe(true)
      // 旧槽位名整个不该再有活着的落点——**反向断言**，否则「两处各画一份」不会被发现。
      expect(无槽(host, "file-tree-delete-confirm")).toBe(true)
    })

    test("点删除**不立刻**喊 onDelete，而是先出现确认弹窗（FR-006「MUST 二次确认」）", async () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={(path) => { 记.push(path) }} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      expect(有删除弹窗()).toBe(true)
      expect(记).toEqual([])
    })

    test("弹窗里写着要删的那一项的名字——用户得看得出删的是谁", async () => {
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={() => {}} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      expect(删弹窗内("file-delete-name")?.textContent?.trim()).toBe("话单.csv")
    })

    test("点弹窗里的「取消」：弹窗消失，且 onDelete **一次都没**被喊", async () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={(path) => { 记.push(path) }} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      // 前置：弹窗**真的开出来了**。没有这一句，「取消」就成了「取消一个不存在的东西也是不删」——
      // 一个**没有弹窗**的实现同样能满足下面两条（`#004-14` 的伴随信号）。
      expect(有删除弹窗()).toBe(true)

      删弹窗内("file-delete-cancel")?.click()
      await 等到(() => !有删除弹窗())

      expect(有删除弹窗()).toBe(false)
      expect(记).toEqual([])
    })

    test("点弹窗里的「删除」：这才喊 onDelete（带选中项路径），弹窗收掉", async () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={(path) => { 记.push(path) }} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      // 先把「此刻还没喊 ＋ 弹窗在」钉住，再点确认——否则一个「直接喊、根本没有弹窗」的实现
      // 会让本用例**假绿**（确认按钮不存在 ⇒ `.click()` 是 no-op ⇒ 两条终点断言偶然全成立）。
      // 一条用例里「被测属性在前、伴随信号在后」的排法见 `LEARNINGS #004-14`。
      expect(有删除弹窗()).toBe(true)
      expect(记).toEqual([])

      删弹窗内("file-delete-ok")?.click()
      await 等到(() => !有删除弹窗())

      expect(记).toEqual(["话单.csv"])
      expect(有删除弹窗()).toBe(false)
    })

    test("右键菜单里的「删除」走**同一个**确认弹窗——FR-006 说的是「文件删除」，不分入口", async () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("话单.csv")} onDelete={(path) => { 记.push(path) }} />)

      右键(行按名(host, "话单.csv"))
      点菜单项("delete")
      await 歇一拍()

      expect(有删除弹窗()).toBe(true)
      expect(无槽(host, "file-delete-dialog")).toBe(true)
      expect(记).toEqual([])
    })

    test("菜单删除确认后喊的是**右键那一行**，不是选中项——「两套当前项」在确认流程里也一样（T008 的约定）", async () => {
      const 记: string[] = []
      const host = mount(() => <FileTree paths={树("话单.csv", "资金.xlsx")} onDelete={(path) => { 记.push(path) }} />)

      行按名(host, "话单.csv")?.click() // 选中甲
      右键(行按名(host, "资金.xlsx")) // 右键乙
      点菜单项("delete")
      await 歇一拍()

      // 同前一条：先钉「还没喊 ＋ 确认的是乙」，否则「直接喊右键那一行」的实现会假绿（`#004-14`）。
      expect(有删除弹窗()).toBe(true)
      expect(删弹窗内("file-delete-name")?.textContent?.trim()).toBe("资金.xlsx")
      expect(记).toEqual([])

      删弹窗内("file-delete-ok")?.click()
      await 歇一拍()

      expect(记).toEqual(["资金.xlsx"])
    })

    test("取消后改选另一项再点删除：弹窗里换成了新那一项，不留上一次的残留", async () => {
      const host = mount(() => <FileTree paths={树("话单.csv", "资金.xlsx")} onDelete={() => {}} />)

      行按名(host, "话单.csv")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()
      删弹窗内("file-delete-cancel")?.click()
      await 歇一拍()

      行按名(host, "资金.xlsx")?.click()
      动作(host, "delete")?.click()
      await 歇一拍()

      expect(删弹窗内("file-delete-name")?.textContent?.trim()).toBe("资金.xlsx")
    })

    /**
     * 悬停提示（设计 §6.1 最后一条：「悬停给 tooltip 提示动作名」）。
     *
     * 2026-10-09 前这里挂的是**原生 `title=`**；统一成 `TooltipV2` 后判据跟着换成「五颗都套在触发壳里」，
     * 并**加一条反向断言**把 `title` 钉死不在——两层提示同时冒出来才是回归。
     * 只数 `button`：搜索是**输入框**不是图标，它的名字由 `aria-label` ＋ `placeholder` 承担。
     *
     * ⚠️ 本层钉的是**接线**：happy-dom 里 hover / focus 都打不开浮层（2026-10-09 探针实测），
     * 「悬停会显示什么」不在单测可证范围内（`LEARNINGS #006-18`）。
     */
    test("工具栏五个图标都在 tooltip 触发壳内，且不再挂原生 title（设计 §6.1 最后一条）", () => {
      const host = mount(() => <FileTree paths={树("a.txt")} />)

      const 壳内 = (action: string) =>
        [...host.querySelectorAll("[data-component='tooltip-v2-trigger']")].filter(
          (el) => el.querySelector(`[data-slot='file-tree-action-${action}']`) != null,
        ).length

      expect((["collapse-all", "expand-all", "create", "rename", "delete"] as const).map(壳内)).toEqual([1, 1, 1, 1, 1])
      expect([...host.querySelectorAll<HTMLElement>("button[data-action]")].map((el) => el.getAttribute("title"))).toEqual([
        null,
        null,
        null,
        null,
        null,
      ])
    })
  })

  /**
   * ── 「打开」（2026-10-12 用户下达）：右键菜单第一项 ＋ 文件行双击 ────────────────
   *
   * 两个入口、一个动作：把这一行的路径喊给 `onOpen`（交给中栏开 tab）。单击**仍然是选中**——
   * 打开只挂在右键菜单第一项与**文件行**双击上；目录双击什么都不做（目录已有单击＝选中、
   * 点箭头＝开合两个动作，再加一个语义未定的手势只会让人猜错一半）。
   */
  describe("打开", () => {
    test("点「打开」⇒ onOpen 收到那一行的路径", async () => {
      const 开过: string[] = []
      const host = mount(() => (
        <FileTree paths={树("a.md", "sub/b.md")} onOpen={(path) => 开过.push(path)} />
      ))
      右键(行按名(host, "a.md"))
      await 歇一拍()
      点菜单项("open")
      expect(开过).toEqual(["a.md"])
    })

    test("双击**文件**行 ⇒ onOpen（同一条动作，两个入口）", async () => {
      const 开过: string[] = []
      const host = mount(() => <FileTree paths={树("a.md")} onOpen={(path) => 开过.push(path)} />)
      双击(行按名(host, "a.md"))
      await 歇一拍()
      expect(开过).toEqual(["a.md"])
    })

    test("双击**目录**行 ⇒ 不喊 onOpen（目录的单击＝选中、点箭头＝开合，不再加第三个动作）", async () => {
      const 开过: string[] = []
      const host = mount(() => <FileTree paths={树("资料/a.md")} onOpen={(path) => 开过.push(path)} />)
      双击(行按名(host, "资料"))
      await 歇一拍()
      expect(开过).toEqual([])
    })

    test("右键一个**目录** ⇒ 「打开」禁用（中栏没有能解析目录的视图）", () => {
      const host = mount(() => <FileTree paths={树("资料/a.md")} onOpen={() => {}} />)
      右键(行按名(host, "资料"))

      expect(项禁用("open")).toBe(true)
    })
  })

  /**
   * 行的**可拖性**（设计 §6.3 拖拽 B 上树那侧；2026-10-13 扩成「拖路径引用」）。
   *
   * 本组件只交出「这一行可以拖」这一个事实；拖起来往哪儿去、放到谁身上，由容器判（见 `draggable` 注释）。
   * 2026-10-13 用户提出：文件 tab 要能把行拖到右栏会话框、自动填路径——那条路与「备份到 MinIO」共用
   * 这一次 `dragstart`，所以**目录行也要可拖**（用户原话：「文件夹也需要拖，就是对文件夹路径的引用」）。
   */
  describe("行可拖性", () => {
    test("draggable 打开 ⇒ **文件与目录**行都可拖", () => {
      // 用**顶层**行（目录 `资料` ＋ 文件 `笔记.md`），免得依赖「先展开」这个前提。
      const host = mount(() => <FileTree paths={树("资料/话单.csv", "笔记.md")} draggable />)

      expect(行按名(host, "笔记.md").getAttribute("draggable")).toBe("true")
      expect(行按名(host, "资料").getAttribute("draggable")).toBe("true")
    })

    test("draggable 缺省 ⇒ 文件与目录行都不可拖（省略即禁用，这条没变）", () => {
      const host = mount(() => <FileTree paths={树("资料/话单.csv", "笔记.md")} />)

      // ⚠️ 布尔比较（`#005-01`：节点当实得值会把 bun 的失败打印器打崩）
      expect(行按名(host, "笔记.md").getAttribute("draggable") === "true").toBe(false)
      expect(行按名(host, "资料").getAttribute("draggable") === "true").toBe(false)
    })
  })

  /**
   * 从桌面拖进来 ＝ 上传（设计 §6.3 拖拽 A 的「拖回」那一半）。
   *
   * 与上面那组右键菜单**同一条出口**：拖进来的落点也是「指针底下这一行」推出来的目录，
   * 所以判据与「上传收的是落点目录」那组四处同形（目录 ⇒ 它自己、文件 ⇒ 它所在的目录、空白 ⇒ 根）——
   * 一份规则两处入口，若各写各的就迟早分家。
   *
   * ⚠️ 这一路的事件是**跨进程**的（文件来自操作系统，不是页面里某一行）⇒ 判据只能靠
   * `dataTransfer.types` 里有没有 `"Files"`。同页面内的内部拖拽（MinIO 备份 / 拉回）也在冒泡路上
   * 经过这一层，少了这一问，它们会被这棵树当成「拖进来一批文件」吃掉——而它们的 payload 里没有文件。
   */
  describe("从桌面拖入上传（设计 §6.3 拖拽 A）", () => {
    /** 拖进来的那一批文件，一次拖拽只喊一次（批量的拆分是接收方的事，本组件不替它发请求）。 */
    test("落在**目录**行上 ⇒ 喊一次，带上整批文件与那个目录", () => {
      const 收到: Array<{ files: readonly File[]; dir: string }> = []
      const host = mount(() => (
        <FileTree
          paths={树("材料/话单.csv")}
          onDropFiles={(files, dir) => 收到.push({ files, dir })}
        />
      ))

      拖入(行按名(host, "材料"), "drop", { files: [一件("甲.csv"), 一件("乙.csv")] })

      expect(收到.map((c) => [c.files.map((f) => f.name), c.dir])).toEqual([[["甲.csv", "乙.csv"], "材料"]])
    })

    test("落在**文件**行上 ⇒ 落点仍是它所在的目录（文件行不是文件夹）", () => {
      const 收到: string[] = []
      const host = mount(() => (
        <FileTree paths={树("材料/话单.csv")} onDropFiles={(_files, dir) => 收到.push(dir)} />
      ))
      动作(host, "expand-all")?.click() // 默认全收缩（用户第 5 条）⇒ 先全打开，深层那一行才放得下

      拖入(行按名(host, "话单.csv"), "drop")

      expect(收到).toEqual(["材料"])
    })

    test("落在**空白**处 ⇒ 传到项目根", () => {
      const 收到: string[] = []
      const host = mount(() => (
        <FileTree paths={树("材料/话单.csv")} onDropFiles={(_files, dir) => 收到.push(dir)} />
      ))

      拖入(槽(host, "file-tree-region"), "drop")

      expect(收到).toEqual([""])
    })

    /**
     * **内部拖拽不是上传**。`types` 里没有 `"Files"` 就是「页面里拖来拖去」或「选中了一段文字」——
     * 这两种都不该往项目里塞文件，而它们的 `files` 也是空的（替身里给空数组，正是这个意思）。
     */
    test("不是文件拖拽 ⇒ 一次都不喊", () => {
      const 收到: string[] = []
      const host = mount(() => (
        <FileTree paths={树("材料/话单.csv")} onDropFiles={(_files, dir) => 收到.push(dir)} />
      ))

      拖入(行按名(host, "材料"), "drop", { types: ["text/plain"], files: [] })

      expect(收到).toEqual([])
    })

    /** 没接线 ⇒ 硬派一次也不动作（同「未接线即禁用」：一个拖了没反应的行同样是谎）。 */
    test("没接 onDropFiles ⇒ 硬派一次也不动作", () => {
      const host = mount(() => <FileTree paths={树("材料/话单.csv")} />)

      const event = 拖入(行按名(host, "材料"), "drop")

      expect(event.defaultPrevented).toBe(false)
    })

    /**
     * 悬停时 `preventDefault` —— **不 `preventDefault` 就不会触发 `drop`**（HTML5 拖拽的规矩，
     * 不是可选的优化；同 `dual-file-tree.tsx` 的 `悬停`）。
     *
     * 判据取 `defaultPrevented`（机制本身），不取「有没有高亮」：后者是样式，而这一步的失效
     * 恰恰是**无声的**——文件放下去，什么都没发生，控制台一个字都没有。
     */
    test("接了线且拖的是文件 ⇒ 悬停时 preventDefault", () => {
      const host = mount(() => <FileTree paths={树("材料/话单.csv")} onDropFiles={() => {}} />)

      expect(拖入(行按名(host, "材料"), "dragover").defaultPrevented).toBe(true)
    })

    /** 对照：没接线时**不**拦——否则上面那条会退化成「这里永远 preventDefault」。 */
    test("没接线 ⇒ 悬停时不拦（不让用户以为这里能放）", () => {
      const host = mount(() => <FileTree paths={树("材料/话单.csv")} />)

      expect(拖入(行按名(host, "材料"), "dragover").defaultPrevented).toBe(false)
    })

    /**
     * **`types` 这条判据只有在 `dragover` 上才测得出来**——这条是变异逼出来的（2026-10-07）。
     *
     * 上面那条「不是文件拖拽 ⇒ 一次都不喊」走的是 `drop`，而 `drop` 上 `types` 是**多余的**：
     * 拦不拦由 `files.length === 0` 那道守卫决定（浏览器真到 `drop` 时会给 `files`）。实测：
     * 把 `从桌面` 里的 `types.includes("Files")` **整条去掉**，那一条**照样绿**——它测的是那道守卫，
     * 不是这个判据（`LEARNINGS #003-03` ③：全绿＝被变异的代码没被钉住；`#004-09`：一个出口里的
     * 判据要分成几层各钉各的）。
     *
     * 而 `dragover` **拿不到 `files`**（浏览器在悬停阶段就不给，只给 `types`）⇒
     * 「这批东西是不是文件」在那里只剩 `types` 一条线索。去掉它，这条**恰红**。
     */
    test("接了线但拖的不是文件 ⇒ 悬停时不拦（`dragover` 认的只有 `types`）", () => {
      const host = mount(() => <FileTree paths={树("材料/话单.csv")} onDropFiles={() => {}} />)

      expect(拖入(行按名(host, "材料"), "dragover", { types: ["text/plain"], files: [] }).defaultPrevented).toBe(false)
    })
  })

  /**
   * 同树拖拽批量移动（spec §5.2）。
   *
   * ⚠️ 判据 12–14 的期望值是**计数器 0**，天生是「恒绿空转」的形状（`#005-47` / `#006-22` 同族）⇒
   * 每条都必须先在变异下证明自己会红（见 Step 8），否则它就是一条什么都没测的用例。
   */
  describe("同树拖拽批量移动", () => {
    const 树三 = () => ["资料/a.txt", "资料/b.txt", "档案/c.txt"]

    test("从已选中的行起拖再放下 ⇒ onMoveTo 收到整批（按可见行序）", () => {
      const { host, 收到 } = 挂可搬(树三())
      点行(host, "资料/a.txt")
      点行(host, "资料/b.txt", { ctrl: true })

      拖到(host, "资料/a.txt", "档案")

      expect(收到.length).toBe(1)
      // 可见行序：资料 在它两个孩子之前 ⇒ 整批是 a 再 b
      expect(收到[0][0]).toEqual(["资料/a.txt", "资料/b.txt"])
      expect(收到[0][1]).toBe("档案")
    })

    test("从未选中的行起拖 ⇒ 只收到那一行，且那行当场成为唯一选中", () => {
      const { host, 收到 } = 挂可搬(树三())
      点行(host, "资料/a.txt")

      // ⚠️ **「当场成为唯一选中」是 `dragstart` 那一拍的事实**，必须在 `drop` **之前**断：
      // `放开` 在合法落点上会清空选中集（spec §5.3 / §9 取舍 6，同下面「落下之后选中集清空」那条）
      // ⇒ 手势走完再看，带 `data-selected="true"` 的行是 **0** 行。原文把三句都排在 `drop` 之后，
      // 与那条用例在**同一个实现下不可能同时绿**（2026-10-16 勘误，由 Task 3 实施者顶着 brief 停下发现）。
      同树拖(行按路径(host, "档案"), "dragstart") // 直接拖「档案」这一行（它没被选中）
      expect(行(host).filter((el) => el.getAttribute("data-selected") === "true").length).toBe(1)
      expect(行按路径(host, "档案").getAttribute("data-selected")).toBe("true")
      同树拖(行按路径(host, "资料"), "dragover")
      同树拖(行按路径(host, "资料"), "drop")
      同树拖(行按路径(host, "档案"), "dragend")

      expect(收到[0][0]).toEqual(["档案"])
    })

    test("拖到文件夹行上松手 ⇒ 第二个参数是那个文件夹自己的路径", () => {
      const { host, 收到 } = 挂可搬(树三())

      // ⚠️ **落点必须是源不在的那个目录**：`资料/a.txt` 现在就住在 `资料` 里，
      // `能落到` 第③条（`父目录(源) === 目标`）会命中 ⇒ `放开` 提前返回、`onMoveTo` 一次都不喊、
      // `收到[0]` 是 `undefined`（正是下面「拖到源现在就在的那个目录」那条钉的事）。
      // 原文写的落点就是 `资料` ⇒ **与那条用例对同一个手势给出相反期望**（2026-10-16 勘误）。
      // 改后与下一条（目标是**文件行**）成两支对照：这一条的目标是**目录行**，回它**自己**的路径。
      拖到(host, "资料/a.txt", "档案")

      expect(收到[0][1]).toBe("档案")
    })

    test("拖到文件行上松手 ⇒ 第二个参数是那个文件的父目录", () => {
      const { host, 收到 } = 挂可搬(树三())

      拖到(host, "档案/c.txt", "资料/b.txt")

      expect(收到[0][1]).toBe("资料")
    })

    test("拖到行之间的空白 ⇒ 第二个参数是 \"\"（项目根）", () => {
      const { host, 收到 } = 挂可搬(树三())

      拖到(host, "档案/c.txt", undefined)

      expect(收到[0][1]).toBe("")
    })

    test("拖到源自己身上 ⇒ onMoveTo 一次没被调，且 dragover 没被 preventDefault", () => {
      const { host, 收到 } = 挂可搬(树三())
      const 源 = 行按路径(host, "资料")

      同树拖(源, "dragstart")
      const 悬停 = 同树拖(源, "dragover")
      同树拖(源, "drop")
      同树拖(源, "dragend")

      expect(收到.length).toBe(0)
      // 「不接管」与「接管了但发不出请求」是两条实现（`#005-19`）⇒ 这条判据必须一起钉
      expect(悬停.defaultPrevented).toBe(false)
    })

    test("拖到源的子孙上 ⇒ 同「拖到自己」", () => {
      // `挂可搬` 已经全展开 ⇒ `资料/8·17` 那一行就在树上，**不必再点一次箭头**
      // （点了反而会把它收起来，`#005-38`：前提要么自己立、要么别动）。
      const { host, 收到 } = 挂可搬(["资料/8·17/a.txt", "档案/c.txt"])

      同树拖(行按路径(host, "资料"), "dragstart")
      const 悬停 = 同树拖(行按路径(host, "资料/8·17"), "dragover")
      同树拖(行按路径(host, "资料/8·17"), "drop")
      同树拖(行按路径(host, "资料"), "dragend")

      expect(收到.length).toBe(0)
      expect(悬停.defaultPrevented).toBe(false)
    })

    test("拖到源现在就在的那个目录 ⇒ 同「拖到自己」", () => {
      const { host, 收到 } = 挂可搬(树三())
      const 源 = 行按路径(host, "资料/a.txt")

      同树拖(源, "dragstart")
      const 悬停 = 同树拖(行按路径(host, "资料"), "dragover")
      同树拖(行按路径(host, "资料"), "drop")
      同树拖(源, "dragend")

      expect(收到.length).toBe(0)
      expect(悬停.defaultPrevented).toBe(false)
    })

    test("draggable 而无 onMoveTo ⇒ 合法落点也不接管（defaultPrevented 为 false）", () => {
      // 刻意**不传** `onMoveTo`：prop 注释承诺「省略 ＝ 同树拖拽不接管」，就得真不接管。
      // 只钉 `defaultPrevented === false`（`#005-19`：不接管 ≠ 接管了但没做事，分不开两种实现）；
      // 它的牙由 F3 那次变异证明。
      const host = mount(() => <FileTree paths={树("资料/话单.csv", "档案/占位.txt")} draggable />)
      动作(host, "expand-all")?.click()

      同树拖(行按路径(host, "资料/话单.csv"), "dragstart")
      const 悬停 = 同树拖(行按路径(host, "档案"), "dragover")

      expect(悬停.defaultPrevented).toBe(false)
    })

    test("悬停合法落点时那一行带 data-drop-target=\"true\"；松手后清掉", () => {
      const { host } = 挂可搬(树三())

      同树拖(行按路径(host, "资料/a.txt"), "dragstart")
      同树拖(行按路径(host, "档案"), "dragover")

      expect(行按路径(host, "档案").getAttribute("data-drop-target")).toBe("true")
      expect(行按路径(host, "资料").getAttribute("data-drop-target")).toBeNull()

      同树拖(行按路径(host, "档案"), "drop")
      同树拖(行按路径(host, "资料/a.txt"), "dragend")

      expect(行按路径(host, "档案").getAttribute("data-drop-target")).toBeNull()
    })

    test("落下之后选中集清空——那批路径多半已经不在原处了", () => {
      const { host } = 挂可搬(树三())
      点行(host, "资料/a.txt")
      点行(host, "资料/b.txt", { ctrl: true })

      拖到(host, "资料/a.txt", "档案")

      expect(行(host).filter((el) => el.getAttribute("data-selected") === "true").length).toBe(0)
    })

    test("桌面拖文件进来 ⇒ 照旧 onDropFiles（新分支不吃老路）", () => {
      const 收到: Array<[readonly string[], string]> = []
      const host = mount(() => (
        <FileTree paths={树三()} onDropFiles={(files, dir) => 收到.push([files.map((f) => f.name), dir])} />
      ))
      动作(host, "expand-all")?.click()

      拖入(行按路径(host, "资料"), "drop", { files: [一件("甲.csv")] })

      expect(收到).toEqual([[["甲.csv"], "资料"]])
    })
  })

  describe("解析子菜单（计划 3 · 设计 §8.1）", () => {
    // toast store 是**模块级**的：某条用例红在半路时，末尾的 `toaster.clear()` 不会执行，
    // 上一条的成功提示就会串成本条「实得值」（实测：全成功那条读到上一条的「1 个文件」）。
    // 每条之前清一次，别让两条用例的 toast 互相污染。
    beforeEach(() => toaster.clear())

    const 子菜单内容 = () => document.querySelector<HTMLElement>("[data-component='context-menu-sub-content']")
    const 子项 = (action: string) => 子菜单内容()?.querySelector<HTMLElement>(`[data-parse-action='${action}']`)
    // ⚠️ 元素缺失时**抛**，不是回 false（`#005-47`：默认值满足断言会假绿——`toBe(false)` 在
    // 「子项根本没渲染」时照样通过，而它读起来像钉住了「这一项是亮的」）。
    const 子项禁用 = (action: string) => {
      const el = 子项(action)
      if (!el) throw new Error(`没有子菜单项 ${action}——前提不成立`)
      return el.getAttribute("aria-disabled") === "true"
    }
    /** 子项文案（第一格；第二格是禁用原因，不算文案）。 */
    const 子项文案 = () => {
      const 内容 = 子菜单内容()
      if (!内容) throw new Error("解析子菜单没打开——前提不成立")
      return [...内容.querySelectorAll<HTMLElement>("[data-parse-action]")].map(
        (el) => el.querySelector<HTMLElement>("span")?.textContent?.trim(),
      )
    }
    const 子项原因 = (action: string) =>
      子项(action)?.querySelector<HTMLElement>("[data-slot='file-tree-parse-reason']")?.textContent?.trim()
    const 触发 = () => 菜单内容()?.querySelector<HTMLElement>("[data-slot='context-menu-sub-trigger']")
    const 触发状态 = () =>
      触发()?.querySelector<HTMLElement>("[data-slot='file-tree-parse-menu-status']")?.textContent?.trim()

    /** 打开解析子菜单：`pointerenter` ＋ `ArrowRight` 两条路都派，谁先开都行。 */
    const 开子菜单 = async () => {
      const el = 触发()
      if (!el) throw new Error("没有解析子菜单触发器——这条用例的前提不成立（#004-14）")
      el.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerId: 1 }))
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
      const 开了 = await 等到(() => 子菜单内容() !== null)
      if (!开了) throw new Error("解析子菜单没打开——前提不成立")
      return 子菜单内容()!
    }

    const 点子项 = (action: string) => {
      const el = 子项(action)
      if (!el) throw new Error(`没有子菜单项 ${action}`)
      for (const 类型 of ["pointerdown", "pointerup"])
        el.dispatchEvent(
          new PointerEvent(类型, { bubbles: true, cancelable: true, pointerId: 1, button: 0, isPrimary: true }),
        )
    }

    /**
     * 「解析入库 → 确认」这一整步——批量用例共用，别各写一遍点击序列（`#002-06`）。
     *
     * 弹窗没出来就**抛**：那说明前提（这次右键确实进了解析子菜单）不成立，红要红在前提上
     * （`#004-14`），不要红在一条读空 DOM 的断言里。
     */
    const 确认入库 = async () => {
      点子项("parse-enqueue")
      const 弹了 = await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)
      if (!弹了) throw new Error("确认框没弹出来——这条用例的前提不成立（#004-14）")
      document.body
        .querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await 歇一拍()
    }

    /**
     * 现挂着的 toast 文案（legacy `ToastRegion` 把 `data-variant` 开在 Toast 根上）。
     *
     * 取 `document` 而非 host：toast 渲染在 Region 自己的 Portal 里，`data-slot` 那套
     * 只覆盖树内部结构。
     */
    const 提示文案 = (variant: "success" | "error") =>
      document.body.querySelector<HTMLElement>(`[data-variant='${variant}']`)?.textContent ?? ""

    const 挂带材料 = (
      paths: readonly string[],
      options: Parameters<typeof 假材料状态>[0] = {},
      onReviewParse?: (path: string) => void,
    ) => {
      const 假 = 假材料状态(options)
      const host = mount(() => <FileTree paths={paths} caseMaterials={假.状态} onReviewParse={onReviewParse} />)
      return { host, 假 }
    }

    /**
     * 2026-11-07 用户两次实报，同一条契约的两面：
     *   ①「解析二级菜单显示不出来、被遮住」；
     *   ②「鼠标一移动过去，二级列表就消失」。
     *
     * 真栈实测根因（同一个）：子菜单原本是**主菜单的 DOM 后代**（`context-menu-sub-content`
     * → `div` → `context-menu-content`，不是 portal）。两个后果都是它造成的：
     *   - ① 位置撑出父盒（父盒右边界 329，子菜单 325→589），而 `components/context-menu.css`
     *     给两种菜单都设了 `overflow: hidden` ⇒ 超出的部分被父盒裁掉，只剩 4px；
     *   - ② **焦点归属错乱**：主菜单的 DOM collection 把子菜单里的项也当成自己的项。指针
     *     进入子菜单项时主菜单的 selection manager 把 focusedKey 挪到自己的项上（真栈实测：
     *     焦点从子菜单的「重新解析」跳到主菜单的「刷新」）⇒ 子菜单的 DismissableLayer 判
     *     「焦点跑到外面」⇒ `close()`。所以不是 hover 计时器的问题，鼠标才一进就关。
     *
     * 修法：`<ContextMenu.Portal>` 包住 SubContent（同仓另外两处子菜单
     * `prompt-project-selector.tsx` / `prompt-workspace-selector.tsx` 本来就这么写）。
     * portal 出去以后既不在父盒里（①消失），也不在父菜单的 DOM collection 里（②消失）
     * ——所以 `overflow: visible` 那条 inline style 也随之撤掉了。
     *
     * happy-dom **没有布局引擎**，量不出「被裁掉多少」、也复现不了真实命中/焦点迁移——真正
     * 守护行为的是 `e2e/real-stack/file-tree-parse-submenu-real.spec.ts`。这里钉的是
     * **结构契约**：子菜单必须渲染在**主菜单 DOM 之外**（portal 的唯一可断言特征）。
     */
    test("解析子菜单必须 portal 出主菜单：不能是 Content 的 DOM 后代", async () => {
      const { host } = 挂带材料(["话单.csv"])
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      const 内容 = 菜单内容()
      if (!内容) throw new Error("菜单没打开——前提不成立")
      const 子 = await 开子菜单()

      // 是主菜单的后代 ⇒ 会被父盒裁掉 + 被父菜单的 DOM collection 接管焦点（两条实测缺陷）
      expect(内容.contains(子)).toBe(false)
    })

    test("「解析」自成一组，紧跟「打开」之后；触发项右边写当前状态", async () => {
      const { host } = 挂带材料(["话单.csv"], { rows: [视图行({ path: "话单.csv", status: "已解析" })] })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()

      expect(菜单分组()[0]).toEqual(["open"])
      expect(菜单分组()[1]).toEqual(["parse"])
      expect(触发状态()).toBe("已解析")
    })

    test("已解析：只有「重新解析」「查看」亮；「解析入库」的灰写着为什么", async () => {
      const { host } = 挂带材料(["话单.csv"], { rows: [视图行({ path: "话单.csv", status: "已解析" })] }, () => {})
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项原因("parse-enqueue")).toBe("已经解析过了，要重来请用「重新解析」")
      expect(子项禁用("parse-reenqueue")).toBe(false)
      expect(子项禁用("parse-cancel")).toBe(true)
      expect(子项禁用("parse-skip")).toBe(true)
      expect(子项禁用("parse-view")).toBe(false)
    })

    test("读取失败 ⇒ 子菜单原因是「读取失败，请右键刷新重试」，不是「请稍候」", async () => {
      const { host } = 挂带材料(["话单.csv"], { loaded: false, error: "加载解析状态失败" })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项原因("parse-enqueue")).toBe("解析状态读取失败，请右键刷新重试")
    })

    // 对照单独一条：菜单是 Portal、关掉也不卸载 ⇒ 同一条用例里挂第二棵树会查到**上一棵的**子菜单
    // （`data-component='context-menu-sub-content'` 取的是文档里第一个），判据就成了空转。
    test("对照：还没失败过（error 为空）⇒ 仍是「解析状态还在读取，请稍候」", async () => {
      const { host } = 挂带材料(["话单.csv"], { loaded: false })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项原因("parse-enqueue")).toBe("解析状态还在读取，请稍候")
    })

    test("未入队表格：「解析入库」「跳过」亮；没有查看接收方时明说后续计划", async () => {
      const { host } = 挂带材料(["话单.csv"])
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(false)
      expect(子项禁用("parse-skip")).toBe(false)
      expect(子项禁用("parse-view")).toBe(true)
      expect(子项原因("parse-view")).toBe("抽取结果面板在后续计划")
    })

    test("非表格：入队灰（后续计划），跳过仍然亮", async () => {
      const { host } = 挂带材料(["笔录.pdf"], { rows: [视图行({ path: "笔录.pdf", parseable: false })] })
      右键(行按路径(host, "笔录.pdf"))
      await 歇一拍()
      await 开子菜单()

      expect(子项原因("parse-enqueue")).toBe("该类型的解析在后续计划")
      expect(子项禁用("parse-skip")).toBe(false)
    })

    test("产物：五项全灰，入队与跳过都说「产物只登记不解析」", async () => {
      const { host } = 挂带材料(["分析/结论.xlsx"], {
        rows: [视图行({ path: "分析/结论.xlsx", kind: "产物" })],
      })
      // 默认全收缩 ⇒ 深层行不在树上；引用它的用例自己立前提（本文件 `行按路径` 的规矩）。
      动作(host, "expand-all")?.click()
      右键(行按路径(host, "分析/结论.xlsx"))
      await 歇一拍()
      await 开子菜单()

      for (const action of ["parse-enqueue", "parse-reenqueue", "parse-cancel", "parse-skip", "parse-view"]) {
        expect(子项禁用(action), action).toBe(true)
      }
      expect(子项原因("parse-enqueue")).toBe("产物只登记不解析")
      expect(子项原因("parse-skip")).toBe("产物只登记不解析")
    })

    test("排队中：只有「取消解析」亮；触发项说「排队中」", async () => {
      const { host } = 挂带材料(["话单.csv"], { rows: [视图行({ path: "话单.csv", status: "排队中" })] })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(触发状态()).toBe("排队中")
      expect(子项禁用("parse-cancel")).toBe(false)
      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项禁用("parse-skip")).toBe(true)
    })

    test("五项文案齐备且按设计顺序：解析入库 / 重新解析 / 取消解析 / 跳过解析 / 查看解析结果", async () => {
      const { host } = 挂带材料(["话单.csv"])
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项文案()).toEqual(["解析入库", "重新解析", "取消解析", "跳过解析", "查看解析结果"])
    })

    test("点「查看解析结果」把这一行的路径交给 onReviewParse（计划 7 的接缝）", async () => {
      const 收到: string[] = []
      const { host } = 挂带材料(
        ["话单.csv"],
        { rows: [视图行({ path: "话单.csv", status: "已解析" })] },
        (path) => 收到.push(path),
      )
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-view")).toBe(false)
      点子项("parse-view")
      await 歇一拍()

      expect(收到).toEqual(["话单.csv"])
    })

    test("文件夹批量：中途失败不中断（第三份照发），收尾报告 S/F 并点名原因（契约 C5）", async () => {
      const 假 = 假材料状态({
        parse: ({ path }) => (path === "资料/乙.xlsx" ? { kind: "error", message: "网络断了" } : { kind: "ok" }),
      })
      // 这一条要读**真** toast 落点（同「文件路径」那组的观测面）⇒ 挂一棵带 ToastRegion 的树。
      const host = mount(() => (
        <>
          <ToastRegion v2={false} />
          <FileTree paths={["资料/甲.csv", "资料/乙.xlsx", "资料/丙.csv"]} caseMaterials={假.状态} />
        </>
      ))

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      // 乙失败 ≠ 丙不发：候选顺序原样跑完，失败只收集不中断（一份坏文件不该拖住整批）。
      expect(假.记.解析).toEqual([
        { path: "资料/甲.csv", action: "入队" },
        { path: "资料/乙.xlsx", action: "入队" },
        { path: "资料/丙.csv", action: "入队" },
      ])
      // 首份成功后先重拉一次让状态先显示；跑完再按服务端真实状态重拉一次收尾。
      expect(假.记.重拉).toBe(2)
      // S + F = N：2 + 1 = 3。
      const 失败话 = 提示文案("error")
      expect(失败话).toContain("成功 2 份；1 份未能入队")
      expect(失败话).toContain("资料/乙.xlsx")
      expect(失败话).toContain("网络断了")
      expect(失败话).toContain("重试只补没成功的、不会重复")
      // 有失败时**不再**额外来一句成功 toast（两句话会互相打架）。
      expect(提示文案("success")).toBe("")
      toaster.clear()
    })

    test("文件夹批量：全部成功 ⇒ 一句成功 toast，S=N、无失败项", async () => {
      const 假 = 假材料状态()
      const host = mount(() => (
        <>
          <ToastRegion v2={false} />
          <FileTree paths={["资料/甲.csv", "资料/乙.xlsx", "资料/丙.csv"]} caseMaterials={假.状态} />
        </>
      ))

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      expect(假.记.解析.length).toBe(3)
      expect(假.记.重拉).toBe(2)
      expect(提示文案("success")).toContain("已加入解析队列（3 个文件）")
      expect(提示文案("error")).toBe("")
      toaster.clear()
    })

    test("文件夹批量：首份成功后立刻重拉一次——还没发完，状态就先刷新", async () => {
      // 大文件夹（847 份）串行入队要十几分钟：只在收尾 reload 的话，期间界面一直看不到状态。
      // 首份成功就重拉一次，让状态图标先出现（队列里的轮询随后接管），收尾再重拉一次。
      let 放行第二份!: () => void
      const 第二份 = new Promise<void>((resolve) => (放行第二份 = resolve))
      const 假 = 假材料状态()
      const 状态 = {
        ...假.状态,
        parse: async (path: string, action: Parameters<typeof 假.状态.parse>[1]) => {
          if (path === "资料/乙.xlsx") await 第二份
          return 假.状态.parse(path, action)
        },
      }
      const host = mount(() => <FileTree paths={["资料/甲.csv", "资料/乙.xlsx"]} caseMaterials={状态} />)

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()
      await 等到(() => 假.记.解析.length === 1)

      // 第二份还没发完（仍卡在 第二份），首份成功后已经重拉过一次。
      expect(假.记.重拉).toBe(1)

      放行第二份()
      await 等到(() => 假.记.解析.length === 2 && 假.记.重拉 === 2)
      expect(假.记.重拉).toBe(2)
      toaster.clear()
    })

    test("文件夹批量：全部失败也把每一份都发出——reload 仍恰一次、报告 成功 0 份", async () => {
      const 假 = 假材料状态({ parse: ({ path }) => ({ kind: "error", message: `${path} 被拒` }) })
      const host = mount(() => (
        <>
          <ToastRegion v2={false} />
          <FileTree paths={["资料/甲.csv", "资料/乙.xlsx"]} caseMaterials={假.状态} />
        </>
      ))

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      // 全失败与全成功走同一条收尾路径：每份都发、重拉一次、S/F 照实报。
      expect(假.记.解析).toEqual([
        { path: "资料/甲.csv", action: "入队" },
        { path: "资料/乙.xlsx", action: "入队" },
      ])
      expect(假.记.重拉).toBe(1)
      expect(提示文案("error")).toContain("成功 0 份；2 份未能入队")
      expect(提示文案("error")).toContain("重试只补没成功的、不会重复")
      expect(提示文案("success")).toBe("")
      toaster.clear()
    })

    test("文件夹批量：5 份全失败 ⇒ 只点名前 3 条原因，第 4/5 份不出现在报告里（FR-011 截断）", async () => {
      // FR-011 的「前 3 条原因」是有意的截断：原因只用来指路，全列会把 toast 撑爆。
      // 此前最多只造过 2 份失败，执行器里的 `slice(0, 3)` 删掉也全绿——拿 5 份把边界钉住。
      const 路径们 = ["资料/一.xlsx", "资料/二.xlsx", "资料/三.xlsx", "资料/四.xlsx", "资料/五.xlsx"]
      const 假 = 假材料状态({ parse: ({ path }) => ({ kind: "error", message: `${path} 被拒` }) })
      const host = mount(() => (
        <>
          <ToastRegion v2={false} />
          <FileTree paths={路径们} caseMaterials={假.状态} />
        </>
      ))

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      // 5 份都发出去、重拉恰一次（截断只影响报告，不影响执行）。
      expect(假.记.解析).toEqual(路径们.map((path) => ({ path, action: "入队" as const })))
      expect(假.记.重拉).toBe(1)
      const 报告 = 提示文案("error")
      expect(报告).toContain("成功 0 份；5 份未能入队")
      // 前 3 条按候选顺序（= 文件们原顺序）点名。
      for (const path of 路径们.slice(0, 3)) expect(报告, path).toContain(path)
      // 第 4/5 条必须被截掉——否则「前 3 条」只是碰巧，用例守不住 FR-011。
      for (const path of 路径们.slice(3)) expect(报告, path).not.toContain(path)
      expect(报告).toContain("重试只补没成功的、不会重复")
      toaster.clear()
    })

    test("生产 v2 toast：批量失败报告经 `setV2Toast(true)` + `<ToastRegion v2 />` 落屏", async () => {
      // 生产入口是 `layout-new.tsx` 的 `setV2Toast(true)` + `<ToastRegion v2 />`（:138/:271）；
      // 上面几条批量用例挂的是 legacy `v2={false}`。文案参数同源不代表渲染同源
      // （`utils/toast.tsx` 的 v2 分支会重写 options），所以这里真跑一遍 v2 渲染。
      const 路径们 = ["资料/一.xlsx", "资料/二.xlsx", "资料/三.xlsx", "资料/四.xlsx", "资料/五.xlsx"]
      const 假 = 假材料状态({ parse: ({ path }) => ({ kind: "error", message: `${path} 被拒` }) })

      // happy-dom 未必有 matchMedia；`pulseToastV2` 的 rAF 会读它（写法同 theme-preload.test.ts）。
      const 原matchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia")
      Object.defineProperty(window, "matchMedia", {
        value: () => ({ matches: false }),
        configurable: true,
      })
      setV2Toast(true)
      try {
        const host = mount(() => (
          <>
            <ToastRegion v2 />
            <FileTree paths={路径们} caseMaterials={假.状态} />
          </>
        ))

        右键(行按路径(host, "资料"))
        await 歇一拍()
        await 开子菜单()
        await 确认入库()
        // toast 由 solid-sonner 的另一条渲染链落屏；给它一拍。
        await new Promise((resolve) => setTimeout(resolve, 20))

        // 只取 `.toast-v2` 的文本：body 里还有树本身的行，别把文件名当成「报告里出现了」。
        const 报告 = [...document.querySelectorAll<HTMLElement>(".toast-v2")]
          .map((element) => element.textContent ?? "")
          .join(" ")
        expect(报告).toContain("成功 0 份；5 份未能入队")
        for (const path of 路径们.slice(0, 3)) expect(报告, path).toContain(path)
        for (const path of 路径们.slice(3)) expect(报告, path).not.toContain(path)
        expect(报告).toContain("重试只补没成功的、不会重复")
        expect(假.记.解析.length).toBe(5)
      } finally {
        // v2 store 是模块级的：不清会串到下一条；`setV2Toast` 也是模块单例，必须先收 v2 再关。
        toasterV2.dismiss()
        setV2Toast(false)
        if (原matchMedia) Object.defineProperty(window, "matchMedia", 原matchMedia)
        else delete (window as { matchMedia?: unknown }).matchMedia
      }
    })

    test("文件夹批量：逐份串行——第 1 份结束前不发出第 2 份（契约 C5）", async () => {
      // 假 `parse` 在结束前让出一次事件循环：并发执行时两次「开始」会挤在两次「结束」之前。
      const 事件: string[] = []
      const 基 = 假材料状态()
      const 状态 = {
        ...基.状态,
        parse: async (path: string) => {
          事件.push(`开始 ${path}`)
          await new Promise((resolve) => setTimeout(resolve, 1))
          事件.push(`结束 ${path}`)
          return { kind: "ok" as const }
        },
      }
      const host = mount(() => <FileTree paths={["资料/甲.csv", "资料/乙.xlsx"]} caseMaterials={状态} />)

      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      await 等到(() => 事件.length === 4)
      expect(事件).toEqual(["开始 资料/甲.csv", "结束 资料/甲.csv", "开始 资料/乙.xlsx", "结束 资料/乙.xlsx"])
    })

    test("材料状态还没读回来（R14）：入队项灰着，理由说「解析状态还在读取，请稍候」", async () => {
      const { host } = 挂带材料(["话单.csv"], { loaded: false })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项原因("parse-enqueue")).toBe("解析状态还在读取，请稍候")
    })

    test("点「跳过解析」直接发请求（不弹确认），成功后重拉", async () => {
      const { host, 假 } = 挂带材料(["话单.csv"])
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-skip")
      await 歇一拍()

      expect(假.记.解析).toEqual([{ path: "话单.csv", action: "跳过" }])
      expect(假.记.重拉).toBe(1)
    })

    test("点「重新解析」先弹确认；确认后才发请求，文案写明标记会保留", async () => {
      const { host, 假 } = 挂带材料(["话单.csv"], { rows: [视图行({ path: "话单.csv", status: "已解析" })] })
      右键(行按路径(host, "话单.csv"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-reenqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toContain(
        "将重建这份文件的全部事实；你打的 ✓ / ✗ / ？ 标记会保留",
      )
      expect(假.记.解析).toEqual([])

      document.body
        .querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await 歇一拍()

      expect(假.记.解析).toEqual([{ path: "话单.csv", action: "重新解析" }])
      expect(假.记.重拉).toBe(1)
    })

    test("文件夹：确认文案是「将解析这个文件夹下的 N 个文件」，确认后逐个入队", async () => {
      // 五个文件里只有两个会被排：a.csv 已解析、跳过.xlsx 已跳过（人的意志，批量不翻）、
      // 说明.pdf 不是表格。「没行.xlsx」没有材料行 ⇒ 算未入队，必须进候选
      //（这正是「行不可见也要算对」那一类）。
      const { host, 假 } = 挂带材料(
        ["资料/a.csv", "资料/b.xlsx", "资料/跳过.xlsx", "资料/说明.pdf", "资料/没行.xlsx"],
        {
          rows: [
            视图行({ path: "资料/a.csv", status: "已解析" }),
            视图行({ path: "资料/跳过.xlsx", status: "已跳过" }),
          ],
        },
      )
      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(false)
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toBe(
        "将解析这个文件夹下的 2 个文件",
      )
      // 与「候选为 0」那条成对：确认键的 disabled 必须挂在 N 上，不是恒灰 / 恒亮。
      const 确认键 = document.body.querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")
      expect(确认键?.hasAttribute("disabled")).toBe(false)

      document.body
        .querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await 歇一拍()

      // 「跳过.xlsx」不在里面：批量不碰已跳过。
      expect(假.记.解析).toEqual([
        { path: "资料/b.xlsx", action: "入队" },
        { path: "资料/没行.xlsx", action: "入队" },
      ])
      // 首份成功先重拉一次（状态先出），收尾再重拉一次。
      expect(假.记.重拉).toBe(2)
    })

    test("文件夹：候选为 0 时仍弹窗，说清「没有需要入队的表格」，确认键置灰", async () => {
      // 三个文件一个都不该进候选：已跳过（人的意志）、产物、非表格。
      const { host } = 挂带材料(["资料/跳过.xlsx", "资料/结论.xlsx", "资料/说明.pdf"], {
        rows: [
          视图行({ path: "资料/跳过.xlsx", status: "已跳过" }),
          视图行({ path: "资料/结论.xlsx", kind: "产物" }),
        ],
      })
      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()

      // 菜单项仍然亮：候选为 0 的解释放在弹窗里，不灰在菜单上（灰项的说明用户看不到）。
      expect(子项禁用("parse-enqueue")).toBe(false)
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toBe(
        "这个文件夹下没有需要入队的表格（已跳过的文件请用它的单文件右键菜单恢复）",
      )
      // 确认键置灰：点了也发不出请求（Kobalte 的 disabled 同时把它移出键盘焦点序列）。
      // ⚠️ 只断 `disabled` 本身：再点它一下、然后断「一次请求都没发」是**空转**——
      // onConfirm 本来就是 no-op，按钮不置灰那条断言照样绿（`#005-47` 同族）。
      expect(
        document.body.querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")?.hasAttribute("disabled"),
      ).toBe(true)
    })

    /**
     * T009（US2）：多选作用域下**只放行「解析入库」**。
     *
     * 控制器裁定（2026-11-15，优先于 contracts C3 的「候选非空才亮」）：状态已读到就保持可点——
     * 0 候选要让确认框解释（spec US2 场景 4），只有「未接入 / 无对象 / 还没读到 / 读取失败」
     * 才灰并回原话。候选是否 > 0 不参与菜单亮灰。
     */
    const 选中 = (host: HTMLElement, paths: readonly string[]) => {
      const [头, ...其余] = paths
      if (头 === undefined) throw new Error("多选至少要一条路径——这条用例的前提不成立")
      点行(host, 头)
      for (const path of 其余) 点行(host, path, { ctrl: true })
    }

    test("多选 3 份（1 份已解析）：入队可点、触发项写「已选 3 项」，其余四项共用同一句原因", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [视图行({ path: "甲.csv", status: "已解析" })],
      })
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(false)
      for (const action of ["parse-reenqueue", "parse-cancel", "parse-skip", "parse-view"]) {
        expect(子项禁用(action), action).toBe(true)
        expect(子项原因(action), action).toBe("多选时只支持解析入库")
      }
      expect(触发状态()).toBe("已选 3 项")
    })

    test("右键行本身已解析，但选中集里有未入队文件 ⇒ 入队仍可点（不按右键行判）", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [视图行({ path: "甲.csv", status: "已解析" })],
      })
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "甲.csv"))
      await 歇一拍()
      await 开子菜单()

      // 「按候选集判定」的落实形态：不看右键行状态。
      expect(子项禁用("parse-enqueue")).toBe(false)
      expect(触发状态()).toBe("已选 3 项")
    })

    test("选中两项后右键第三行（不在选中集）⇒ 回到单文件语义，不出现多选统一原因", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [视图行({ path: "丙.csv", status: "已解析" })],
      })
      选中(host, ["甲.csv", "乙.csv"])
      右键(行按路径(host, "丙.csv"))
      await 歇一拍()
      await 开子菜单()

      // 右键行是单文件语义：触发项按该行状态写，入队按该行判定（已解析 ⇒ 灰 + 原原因）。
      expect(触发状态()).toBe("已解析")
      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项原因("parse-enqueue")).toBe("已经解析过了，要重来请用「重新解析」")
      for (const action of ["parse-reenqueue", "parse-cancel", "parse-skip", "parse-view"]) {
        expect(子项原因(action), action).not.toBe("多选时只支持解析入库")
      }
    })

    test("全不可入队（3 份都已解析）多选 ⇒ 入队仍可点（0 候选交给确认框解释）", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [
          视图行({ path: "甲.csv", status: "已解析" }),
          视图行({ path: "乙.csv", status: "已解析" }),
          视图行({ path: "丙.csv", status: "已解析" }),
        ],
      })
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(false)
      for (const action of ["parse-reenqueue", "parse-cancel", "parse-skip", "parse-view"]) {
        expect(子项禁用(action), action).toBe(true)
        expect(子项原因(action), action).toBe("多选时只支持解析入库")
      }
    })

    /**
     * T010（US2 / 契约 C4）：多选确认框的 **N** 与 **M** 是两个单位，不许互换。
     *
     * N = 候选集大小（**文件**数，目录会展开成里面的文件）；
     * M = 被排除的选中项数（**选中项**数：自身一个候选都展不出来的项算 1 项）。
     */
    test("多选确认框：3 选（1 份已解析）⇒ 标题「解析选中的文件」、N=2、M=1", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [视图行({ path: "甲.csv", status: "已解析" })],
      })
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      expect(
        document.body.querySelector("[data-slot='dialog-header-title']")?.textContent?.trim(),
      ).toBe("解析选中的文件")
      const 正文 = document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent ?? ""
      expect(正文).toContain("将解析选中的 2 个文件")
      expect(正文).toContain("另有 1 个选中项不在本次范围")
      // N > 0 ⇒ 确认键可点（与下一条「N=0 置灰」成对，钉住 disabled 挂在 N 上）。
      expect(
        document.body.querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")?.hasAttribute("disabled"),
      ).toBe(false)
    })

    test("多选确认框：全不可入队（3 份已解析）⇒ 仍弹窗、正文说清为什么、确认键置灰", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], {
        rows: [
          视图行({ path: "甲.csv", status: "已解析" }),
          视图行({ path: "乙.csv", status: "已解析" }),
          视图行({ path: "丙.csv", status: "已解析" }),
        ],
      })
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      // 弹窗仍出：菜单已放行到这一步，直接 return 就是「点了没反应」。
      expect(
        document.body.querySelector("[data-slot='dialog-header-title']")?.textContent?.trim(),
      ).toBe("解析选中的文件")
      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toBe(
        "选中的文件里没有可入队的（已解析 / 已跳过的文件请用各自的单文件右键菜单恢复）",
      )
      // 置灰也把原因写进正文（上面那条），只灰不说用户会以为界面卡了。
      expect(
        document.body.querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")?.hasAttribute("disabled"),
      ).toBe(true)
    })

    test("多选批量：与文件夹走同一个执行器——第二份失败，第三份照发并报 S/F", async () => {
      // 这条钉「两处共用一份循环」：只把文件夹那条改好、多选仍 break 的话，这条会红。
      const 假 = 假材料状态({
        parse: ({ path }) => (path === "乙.csv" ? { kind: "error", message: "服务端拒了" } : { kind: "ok" }),
      })
      const host = mount(() => (
        <>
          <ToastRegion v2={false} />
          <FileTree paths={["甲.csv", "乙.csv", "丙.csv"]} caseMaterials={假.状态} />
        </>
      ))
      选中(host, ["甲.csv", "乙.csv", "丙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()
      await 确认入库()

      expect(假.记.解析).toEqual([
        { path: "甲.csv", action: "入队" },
        { path: "乙.csv", action: "入队" },
        { path: "丙.csv", action: "入队" },
      ])
      expect(假.记.重拉).toBe(2)
      const 失败话 = 提示文案("error")
      expect(失败话).toContain("成功 2 份；1 份未能入队")
      expect(失败话).toContain("乙.csv")
      expect(失败话).toContain("服务端拒了")
      expect(失败话).toContain("重试只补没成功的、不会重复")
      toaster.clear()
    })

    /**
     * T009 复审转来的 pin：多选**不能绕过**「材料行还没读到」这道闸。
     *
     * 多选只放行「解析入库」这条规则在 `入队不可用原因` 里写在 `多选` 判断之后——顺序是契约：
     * 读不到行时候选集本身不可信（`rows` 为空会把已解析当未入队），先回 C3 原文，再谈多选。
     * 变异：把 `if (b.多选)` 挪到 `rowsLoaded` 闸之前 ⇒ 这两条必须红（入队变可点）。
     */
    test("多选 + 材料还没读到 ⇒ 入队仍置灰，原因是「还在读」原文", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv", "丙.csv"], { loaded: false })
      选中(host, ["甲.csv", "乙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项原因("parse-enqueue")).toBe("解析状态还在读取，请稍候")
    })

    test("多选 + 材料读取失败 ⇒ 入队置灰，原因说「读取失败」而不是「请稍候」", async () => {
      const { host } = 挂带材料(["甲.csv", "乙.csv"], { loaded: false, error: "加载解析状态失败" })
      选中(host, ["甲.csv", "乙.csv"])
      右键(行按路径(host, "乙.csv"))
      await 歇一拍()
      await 开子菜单()

      expect(子项禁用("parse-enqueue")).toBe(true)
      expect(子项原因("parse-enqueue")).toBe("解析状态读取失败，请右键刷新重试")
    })

    /**
     * T010 concern 转来的 pin：M 的单位是**选中项**，只数「自身一个候选都展不开」的项。
     *
     * 文件夹和它里面的文件同时选中时，文件确实带进来了候选（只是被目录去重了）——不能算排除。
     * 变异：把「本项展开为空」改成「只要是文件就算排除」⇒ 正文多出「另有 1 个选中项不在本次范围」。
     */
    test("多选确认框：文件夹与其中文件同时选中 ⇒ 该文件不计入 M（N 仍按去重后的候选数）", async () => {
      const { host } = 挂带材料(["资料/甲.csv", "资料/乙.xlsx"])
      // 默认全收缩 ⇒ 深层文件行不在树上，选中它之前先展开（本文件 `行按路径` 的规矩）。
      动作(host, "expand-all")?.click()
      选中(host, ["资料", "资料/甲.csv"])
      右键(行按路径(host, "资料/甲.csv"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      // N = 2（目录展出的两份，文件自身那一次被去重）；M = 0 ⇒ 正文没有「另有 N 个选中项」。
      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toBe(
        "将解析选中的 2 个文件",
      )
      expect(
        document.body.querySelector<HTMLElement>("[data-slot='parse-confirm-ok']")?.hasAttribute("disabled"),
      ).toBe(false)
    })

    test("右键单个文件夹：确认框文案逐字不变（回归，folder 作用域不受多选改造影响）", async () => {
      const { host } = 挂带材料(["资料/甲.csv", "资料/乙.xlsx"])
      右键(行按路径(host, "资料"))
      await 歇一拍()
      await 开子菜单()
      点子项("parse-enqueue")
      await 等到(() => document.body.querySelector("[data-slot='parse-confirm-dialog']") !== null)

      expect(
        document.body.querySelector("[data-slot='dialog-header-title']")?.textContent?.trim(),
      ).toBe("解析这个文件夹")
      expect(document.body.querySelector("[data-slot='parse-confirm-body']")?.textContent).toBe(
        "将解析这个文件夹下的 2 个文件",
      )
    })
  })

  describe("行尾标记与汇总（计划 3）", () => {
    const 标记 = (host: HTMLElement, path: string) =>
      行按路径(host, path).querySelector<HTMLElement>("[data-slot='file-tree-parse-badge']")

    test("已解析的行尾有 ✓；aria-label 就是悬停文案（形状+文字，不只靠颜色）", () => {
      const 假 = 假材料状态({
        rows: [视图行({ path: "话单.csv", status: "已解析", factCount: 12, numberCount: 3 })],
      })
      const host = mount(() => <FileTree paths={["话单.csv"]} caseMaterials={假.状态} />)

      const 节点 = 标记(host, "话单.csv")
      expect(节点?.getAttribute("data-shape")).toBe("check")
      expect(节点?.getAttribute("aria-label")).toBe("已解析 · 12 条事实 · 3 个号码")
    })

    test("未入队 / 已跳过不画标记，行上也不再挂原生 title（解释改由名字格卡片给）", () => {
      const 假 = 假材料状态({
        rows: [
          视图行({ path: "跳过.xlsx", status: "已跳过" }),
          视图行({ path: "笔录.pdf", parseable: false }),
        ],
      })
      const host = mount(() => (
        <FileTree paths={["话单.csv", "跳过.xlsx", "笔录.pdf"]} caseMaterials={假.状态} />
      ))

      expect(标记(host, "话单.csv") === null).toBe(true)
      expect(标记(host, "跳过.xlsx") === null).toBe(true)
      // 句子本身由 `悬停明细状态` 的纯规则用例守着；这里钉「原生 title 不许回来」——
      // 它和明细卡片并存会前后冒两层气泡。
      for (const path of ["话单.csv", "跳过.xlsx", "笔录.pdf"]) {
        expect(行按路径(host, path).hasAttribute("title")).toBe(false)
        const 名 = 行按路径(host, path).querySelector("[data-slot='file-tree-name']")
        expect(名?.closest("[data-component='tooltip-v2-trigger']") != null).toBe(true)
      }
    })

    test("名字格套在 tooltip 触发壳里，行上不再挂原生 title（明细卡片替代慢速灰气泡）", () => {
      const 假 = 假材料状态({
        rows: [视图行({ path: "话单.csv", status: "已解析", factCount: 1, numberCount: 1 })],
      })
      const host = mount(() => <FileTree paths={["话单.csv"]} caseMaterials={假.状态} />)

      const 行 = 行按路径(host, "话单.csv")
      const 名 = 行.querySelector<HTMLElement>("[data-slot='file-tree-name']")
      // 「元素在」先立前提（布尔比较，`#013-12`）
      expect(名 === null).toBe(false)
      expect(名?.closest("[data-component='tooltip-v2-trigger']") != null).toBe(true)
      // 原生 title 与 TooltipV2 并存会前后冒两层气泡 ⇒ 行上必须没有 title
      expect(行.hasAttribute("title")).toBe(false)
    })

    test("行尾徽标不再自带气泡：同一行只留名字格那一层（避免两层浮层）", () => {
      const 假 = 假材料状态({ rows: [视图行({ path: "话单.csv", status: "已解析" })] })
      const host = mount(() => <FileTree paths={["话单.csv"]} caseMaterials={假.状态} />)

      const 徽标 = 标记(host, "话单.csv")
      expect(徽标 === null).toBe(false)
      expect(徽标?.closest("[data-component='tooltip-v2-trigger']") === null).toBe(true)
    })

    test("悬停名字格 400ms 出明细卡片：第一行完整名称、第二行状态，走 portal", async () => {
      const 长名 = "2026年10月电信诈骗案件被害人通话记录明细表.xlsx"
      const 假 = 假材料状态({
        rows: [视图行({ path: 长名, status: "已解析", factCount: 12, numberCount: 3 })],
      })
      const host = mount(() => <FileTree paths={[长名]} caseMaterials={假.状态} />)

      const 名 = 行按路径(host, 长名).querySelector<HTMLElement>("[data-slot='file-tree-name']")
      expect(名 === null).toBe(false)
      const 触发 = 名?.closest("[data-component='tooltip-v2-trigger']")
      expect(触发 === null).toBe(false)
      // `pointerenter` 不冒泡，必须派到 Trigger 本身（先例 `hgraph/toolbar.test.tsx:116-122`）
      触发?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }))

      await new Promise((解) => setTimeout(解, 450))
      const 卡 = document.body.querySelector<HTMLElement>("[data-slot='file-tree-hover-card']")
      expect(卡 === null).toBe(false)
      expect(卡?.querySelector("[data-slot='file-tree-hover-card-name']")?.textContent).toBe(长名)
      expect(卡?.querySelector("[data-slot='file-tree-hover-card-status']")?.textContent).toBe(
        "已解析 · 12 条事实 · 3 个号码",
      )
    })

    test("文件夹行的名字格也挂卡片（目录汇总进卡片第二行）", () => {
      const 假 = 假材料状态({ rows: [视图行({ path: "资料/a.csv", status: "已解析" })] })
      const host = mount(() => (
        <FileTree paths={["资料/a.csv", "资料/b.xlsx"]} caseMaterials={假.状态} />
      ))
      动作(host, "expand-all")?.click()

      const 行 = 行按路径(host, "资料")
      const 名 = 行.querySelector<HTMLElement>("[data-slot='file-tree-name']")
      expect(名 === null).toBe(false)
      expect(名?.closest("[data-component='tooltip-v2-trigger']") != null).toBe(true)
      expect(行.hasAttribute("title")).toBe(false)
    })

    /**
     * F1（修复轮 1）：**生产里 PDF 根本没有材料行**（`file.ts:711` 对不可解析类型直接
     * `return`，不建材料行）⇒ 上面那条用伪造的 `parseable:false` 行读到的句子在生产中
     * 永远不出现（「绿但不可达」）。这里**不造材料行**，钉住真正会走的那条分支。
     */
    test("不可解析文件且**没有材料行** ⇒ 也不挂原生 title（句子由 `悬停明细状态` 守）", () => {
      const 假 = 假材料状态({ rows: [] })
      const host = mount(() => <FileTree paths={["资料/笔录.pdf"]} caseMaterials={假.状态} />)
      动作(host, "expand-all")?.click()

      expect(行按路径(host, "资料/笔录.pdf").hasAttribute("title")).toBe(false)
    })

    test("目录行的 3/12 用**全量清单**算：折叠时子项不可见，汇总仍然对", () => {
      const 假 = 假材料状态({
        rows: [
          视图行({ path: "资料/a.csv", status: "已解析" }),
          视图行({ path: "资料/b.xlsx", status: "有问题" }),
        ],
      })
      const host = mount(() => (
        <FileTree paths={["资料/a.csv", "资料/b.xlsx", "资料/说明.pdf", "资料/c.xlsx"]} caseMaterials={假.状态} />
      ))

      // 默认全收缩：子项一个都看不见，但目录汇总必须已经算全
      expect(路径(host)).not.toContain("资料/a.csv")
      expect(文本(host, "file-tree-dir-summary")).toBe("1/3")

      动作(host, "expand-all")?.click()
      expect(路径(host)).toContain("资料/a.csv")
      expect(文本(host, "file-tree-dir-summary")).toBe("1/3")
    })

    test("win32 原始反斜杠路径：文件行状态图标、目录汇总与树顶总进度都按 / 匹配材料行", () => {
      const 假 = 假材料状态({
        rows: [
          视图行({ path: "资料/已解析.xlsx", status: "已解析", factCount: 1, numberCount: 1 }),
          视图行({ path: "资料/排队中.csv", status: "排队中" }),
        ],
      })
      const host = mount(() => (
        <FileTree paths={["资料\\已解析.xlsx", "资料\\排队中.csv", "资料\\说明.pdf"]} caseMaterials={假.状态} />
      ))

      expect(文本(host, "file-tree-dir-summary")).toBe("1/2")
      expect(文本(host, "file-tree-parse-summary")).toBe("已解析 1 / 2")

      动作(host, "expand-all")?.click()
      const 已解析行 = 行按路径(host, "资料/已解析.xlsx")
      const 排队行 = 行按路径(host, "资料/排队中.csv")
      expect(已解析行.querySelector("[data-slot='file-tree-parse-badge']")?.getAttribute("data-status")).toBe("已解析")
      expect(排队行.querySelector("[data-slot='file-tree-parse-badge']")?.getAttribute("data-status")).toBe("排队中")
    })

    test("树顶总进度：已解析 X / Y · N 个有问题；一份表格都没有时不画", () => {
      const 假 = 假材料状态({
        rows: [
          视图行({ path: "a.csv", status: "已解析" }),
          视图行({ path: "b.xlsx", status: "有问题" }),
        ],
      })
      const host = mount(() => <FileTree paths={["a.csv", "b.xlsx", "说明.pdf"]} caseMaterials={假.状态} />)
      expect(文本(host, "file-tree-parse-summary")).toBe("已解析 1 / 2 · 1 个有问题")

      const 空 = 假材料状态({ rows: [] })
      const 空host = mount(() => <FileTree paths={["说明.pdf"]} caseMaterials={空.状态} />)
      expect(无槽(空host, "file-tree-parse-summary")).toBe(true)
    })

    test("首拉失败 ⇒ 树顶不画「已解析 0 / N」；重拉成功才画（读了才知道 0 不是答案）", async () => {
      let 第几发 = 0
      const api: CaseMaterialsApi = {
        read: async () =>
          第几发++ === 0
            ? { kind: "error", message: "断网了" }
            : {
                kind: "ok",
                value: { materials: [视图行({ path: "a.csv", status: "已解析" })], parseableExtensions: [".csv"] },
              },
        parse: async () => ({ kind: "ok" }),
      }

      let 状态!: ReturnType<typeof createCaseMaterials>
      const 拆 = createRoot((dispose) => {
        状态 = createCaseMaterials(api)
        状态.bind(() => "p1")
        return dispose
      })
      await new Promise((r) => setTimeout(r, 0))
      // 前提：首拉真的失败了（失败却没被观测到的话，这条用例什么也没测）。
      expect(状态.loaded()).toBe(false)

      const host = mount(() => <FileTree paths={["a.csv"]} caseMaterials={状态} />)
      expect(无槽(host, "file-tree-parse-summary")).toBe(true)

      状态.reload()
      await new Promise((r) => setTimeout(r, 0))
      expect(状态.loaded()).toBe(true)
      expect(文本(host, "file-tree-parse-summary")).toBe("已解析 1 / 1")
      拆()
    })

    test("没有注入 caseMaterials：标记与汇总一个都不画（注入纪律）", () => {
      const host = mount(() => <FileTree paths={["a.csv"]} />)
      expect(无槽(host, "file-tree-parse-summary")).toBe(true)
      expect(标记(host, "a.csv") === null).toBe(true)
    })

    /**
     * 016 T021（K3）：树顶汇总旁的「扫描 / 重跑」入口。
     *
     * 两颗钮**只在接了 `on打开重跑` 时存在**——没接线就没有它，不画一颗点了没反应的假钮。
     * 「不存在」用布尔比较（`#013-12`）。
     */
    test("扫描 / 重跑入口：接了 prop 才出现，点一次调一次；没接就不存在", () => {
      const 假 = 假材料状态({ rows: [视图行({ path: "a.csv", status: "已解析" })] })
      let 次数 = 0
      const host = mount(() => (
        <FileTree paths={["a.csv"]} caseMaterials={假.状态} on打开重跑={() => void (次数 += 1)} />
      ))

      const 钮 = 按钮(host, "file-tree-open-rerun")
      expect(钮 === null).toBe(false)
      钮!.click()
      expect(次数).toBe(1)

      const 未接 = mount(() => <FileTree paths={["a.csv"]} caseMaterials={假.状态} />)
      expect(无槽(未接, "file-tree-open-rerun")).toBe(true)
    })
  })

  /**
   * T015（R68）· 关系图导出入口。
   *
   * 只加**一项**菜单 + **一个**可选 prop：`.hgraph` 文件行且调用方接了 `导出图` 才出现
   * 「导出 PNG」（`data-action="export-png"`）；`.txt` 行与未接线的树，菜单里没有它。
   */
  describe("关系图导出入口（T015 / R68）", () => {
    test(".hgraph 文件行右键出现「导出 PNG」；点它把该路径交给 导出图", () => {
      const 收到: string[] = []
      const host = mount(() => (
        <FileTree paths={["分析/张三.hgraph", "笔记.txt"]} 导出图={(path) => 收到.push(path)} />
      ))
      动作(host, "expand-all")?.click()

      右键(行按路径(host, "分析/张三.hgraph"))
      expect(有菜单()).toBe(true)
      expect(菜单项("export-png") === null).toBe(false)
      expect(菜单文案()).toContain("导出 PNG")

      点菜单项("export-png")
      expect(收到).toEqual(["分析/张三.hgraph"])
    })

    test(".txt 行右键**没有**「导出 PNG」——后缀判定真的生效", () => {
      const host = mount(() => (
        <FileTree paths={["分析/张三.hgraph", "笔记.txt"]} 导出图={() => {}} />
      ))
      动作(host, "expand-all")?.click()

      右键(行按路径(host, "笔记.txt"))
      expect(有菜单()).toBe(true)
      // 前提：菜单确实开着，且既有项在（否则「没有这一项」什么也没证明）。
      expect(菜单项("open") === null).toBe(false)
      expect(菜单项("export-png") === null).toBe(true)
    })

    test("没接 导出图 时，.hgraph 行也不出这一项（未接线不出按钮）", () => {
      const host = mount(() => <FileTree paths={["分析/张三.hgraph"]} />)
      动作(host, "expand-all")?.click()

      右键(行按路径(host, "分析/张三.hgraph"))
      expect(有菜单()).toBe(true)
      expect(菜单项("open") === null).toBe(false)
      expect(菜单项("export-png") === null).toBe(true)
    })
  })
})
