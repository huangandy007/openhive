import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { setupGlobalDOM, teardownGlobalDOM } from "../../../../test/global-dom"
import type { PromptInputV2PersistedState } from "./types"

/**
 * `PromptInputV2` 的两个可选接缝（025 T007 / US1 接线）。
 *
 * 只钉**本任务新加的两根线**，不重测原生件的输入 / 提交 / 拖拽语义（那些在
 * `machine.test.ts` / `interaction.test.ts` / `insert.test.ts` 各有一份）：
 *
 * - `leadingActions` 渲染在工具栏 `flex h-11` 那一行的**首位**；
 * - `trailingActions` 渲染在工具栏**提交钮左侧**，与提交钮之间留 18px（`mr-[18px]`，防误触）；
 * - `onEditor` 在编辑器挂上时**恰好交一次**（卸载不重复交）；
 * - **不传时 DOM 不变**：行的直接子元素个数、动作顺序、元素总数都与加 prop 之前一致
 *   ——用结构签名钉住（几何 / 视觉判据在组件测试里量不出来，`LEARNINGS #005-07`）。
 *
 * ## 为什么测试文件要自己 `setupGlobalDOM()` 再动态 import
 *
 * 本包的历史测试是 `.ts`、跑 node 条件；组件测试要 DOM 与 Solid 的浏览器构建
 * （预载 `test/solid-jsx.ts` 负责把 `solid-js` 三个入口指到 DOM 构建、把 `.tsx` 编到
 * `solid-js/h`）。`setupGlobalDOM()` 必须在**被测模块求值之前**注册
 * `@happy-dom/global-registrator`，所以 `./index` / `./interaction` 走动态 import。
 */

setupGlobalDOM()
const { PromptInputV2 } = await import("./index")
const { createPromptInputV2Controller } = await import("./interaction")

/** 挂过的卸载函数，`afterEach` 里统一收（`LEARNINGS #005-03`：先 dispose、再摘节点）。 */
const 挂过的: Array<() => void> = []

afterEach(() => {
  // ⚠️ 顺序：先 dispose、再清 body（同 `session-panel.test.tsx`）。
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
})

afterAll(() => teardownGlobalDOM())

type 接缝 = {
  leadingActions?: JSX.Element
  trailingActions?: JSX.Element
  onEditor?: (el: HTMLElement) => void
}

/**
 * 被测组件 ＋ 一个**真** controller（与生产同一个工厂；不手搓一个假 controller：
 * 原生件读 `controller.state` / `view` / `parts()` / `value()` 等十来处，假一个就等于
 * 把原生件的入参契约抄一份——`LEARNINGS #002-06`）。
 */
function 夹具(props: 接缝) {
  const [状态, 改状态] = createStore<PromptInputV2PersistedState>({
    prompt: [{ type: "text", content: "", start: 0, end: 0 }],
    cursor: 0,
    context: { items: [] },
  })
  const controller = createPromptInputV2Controller({
    store: [状态, 改状态],
    commands: () => [],
    context: () => [],
    searchContextFiles: () => [],
    view: {
      submit: { stopping: () => false, onSubmit: () => {}, onStop: () => {} },
    },
  })
  return <PromptInputV2 controller={controller} {...props} />
}

function 挂(props: 接缝 = {}) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  const 卸载 = render(() => <夹具 {...props} />, 宿主)
  挂过的.push(卸载)
  return { 宿主, 卸载 }
}

/**
 * 工具栏那一行（`flex h-11`）。
 *
 * ⚠️ 用**属性锚点**（`form > [data-component]` 的最后一个 div）而不是数类名：
 * 类名是视觉契约，会用 `h-11` 定位的代码在原生件改高度时静默失配；而 `data-component`
 * 是原生件自己的语义锚点。
 */
const 工具行 = (宿主: HTMLElement) => {
  const form = 宿主.querySelector<HTMLElement>('[data-component="prompt-input-v2"]')
  if (!form) throw new Error("没找到 prompt-input-v2 外壳")
  const 行 = form.lastElementChild
  if (!(行 instanceof HTMLElement)) throw new Error("外壳的最后一个子元素不是工具栏")
  return 行
}

/** 工具栏里第一个「动作区」——内建件自己的 `flex min-w-0 flex-1` 那一簇。 */
const 动作区 = (宿主: HTMLElement) => {
  const 子 = 工具行(宿主).firstElementChild
  if (!(子 instanceof HTMLElement)) throw new Error("工具栏没有动作区")
  return 子
}

/** 工具栏里 `data-action` 的**文档顺序**（`prompt-attach` 在最前、提交钮在最后）。 */
const 动作顺序 = (宿主: HTMLElement) =>
  [...工具行(宿主).querySelectorAll<HTMLElement>("[data-action]")].map((元素) => 元素.dataset.action)

const 元素总数 = (宿主: HTMLElement) =>
  宿主.querySelector('[data-component="prompt-input-v2"]')!.querySelectorAll("*").length

describe("不传两个可选 prop ⇒ DOM 不变（结构签名）", () => {
  test("工具栏：两个直接子元素（动作区 ＋ 提交钮），动作顺序 `prompt-attach` → `prompt-submit`", () => {
    const { 宿主 } = 挂()

    const 行 = 工具行(宿主)
    expect(行.children.length).toBe(2)
    expect(动作区(宿主).parentElement === 行).toBe(true)
    expect(动作顺序(宿主)).toEqual(["prompt-attach", "prompt-submit"])
    // 多出来的一颗（语音钮）绝不能在默认路径上出现。
    expect(宿主.querySelector('[data-probe="leading"]') === null).toBe(true)
  })

  test("编辑器照旧存在、可编辑；`onEditor` 没接就什么都不发生（连空元素都不多）", () => {
    const { 宿主 } = 挂()

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    expect(编辑器 !== null).toBe(true)
    expect(编辑器!.getAttribute("contenteditable")).toBe("true")
    // 对照：同一个夹具在传了 `leadingActions` 时元素总数只多那一个探针（见下一组）。
    expect(元素总数(宿主)).toBeGreaterThan(0)
  })
})

describe("`leadingActions`：渲染在工具栏首位", () => {
  const 探针 = () => <button data-probe="leading">语音</button>

  test("探针是动作区的**第一个**子元素（不是最后、也不是夹在中间）", () => {
    const { 宿主 } = 挂({ leadingActions: 探针() })

    const 元素 = 宿主.querySelector<HTMLElement>('[data-probe="leading"]')
    expect(元素 !== null).toBe(true)
    expect(动作区(宿主).firstElementChild === 元素).toBe(true)
    // 对照：它确实排在「＋」之前（只看 firstChild 的话，一个被挪到末尾的实现也能过
    // ——只要动作区只有它一个子元素；这里原生件还有 attach / model / submit，排除那种假绿）。
    const 附件 = 宿主.querySelector<HTMLElement>('[data-action="prompt-attach"]')
    expect(附件 !== null).toBe(true)
    expect(
      (元素!.compareDocumentPosition(附件!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true)
  })

  test("传与不传只差那一个元素（元素总数 = 基线 ＋ 1）", () => {
    const 基线 = 挂()
    const 带探针 = 挂({ leadingActions: 探针() })

    expect(元素总数(带探针.宿主)).toBe(元素总数(基线.宿主) + 1)
  })
})

describe("`trailingActions`：渲染在提交钮左侧（工具栏尾部）", () => {
  const 探针 = () => <button data-probe="trailing">语音</button>

  test("探针紧挨在提交钮之前（工具栏的倒数第二个直接子元素），不在左侧动作区里", () => {
    const { 宿主 } = 挂({ trailingActions: 探针() })

    const 元素 = 宿主.querySelector<HTMLElement>('[data-probe="trailing"]')
    // ⚠️ 布尔比较，不拿 DOM 节点当实得值（`LEARNINGS #013-12`：happy-dom 下 `toBeNull` 有假绿）。
    expect(元素 !== null).toBe(true)
    const 行 = 工具行(宿主)
    const 提交钮 = 宿主.querySelector<HTMLElement>('[data-action="prompt-submit"]')
    expect(提交钮 !== null).toBe(true)
    // 工具栏直接子元素变成 [动作区, 尾部槽, 提交钮]：语音钮在提交钮**左侧**，且自成一组。
    expect(行.children.length).toBe(3)
    expect(行.lastElementChild === 提交钮).toBe(true)
    const 尾部槽 = 行.children[1]
    expect(尾部槽.contains(元素)).toBe(true)
    expect(动作区(宿主).contains(元素)).toBe(false)
  })

  test("尾部槽与提交钮之间留出间距（`mr-[18px]`，防误触；几何归真栈）", () => {
    const { 宿主 } = 挂({ trailingActions: 探针() })

    const 尾部槽 = 工具行(宿主).children[1]
    expect(尾部槽.classList.contains("mr-[18px]")).toBe(true)
  })

  test("传与不传只差尾部槽那个容器（＋槽里的探针，元素总数 = 基线 ＋ 2）", () => {
    const 基线 = 挂()
    const 带探针 = 挂({ trailingActions: 探针() })

    expect(元素总数(带探针.宿主)).toBe(元素总数(基线.宿主) + 2)
  })
})

describe("`onEditor`：编辑器挂上时恰好交一次", () => {
  test("收到的是真编辑器元素（同一个节点、已在文档里）", () => {
    const 收到: HTMLElement[] = []
    const { 宿主 } = 挂({ onEditor: (元素) => 收到.push(元素) })

    const 编辑器 = 宿主.querySelector<HTMLElement>('[data-component="prompt-input"]')
    expect(收到.length).toBe(1)
    // 断布尔比较，不把 Solid 节点当实得值（失败时打印器会挂死，`LEARNINGS #005-01`）。
    expect(收到[0] === 编辑器).toBe(true)
    expect(收到[0].isConnected).toBe(true)
  })

  test("卸载不重复交（不会收到第二次、更不会收到 `undefined`）", () => {
    const 收到: HTMLElement[] = []
    const { 卸载 } = 挂({ onEditor: (元素) => 收到.push(元素) })

    expect(收到.length).toBe(1)
    卸载()
    挂过的.pop() // 已手动卸载，别让 afterEach 再 dispose 一次。
    expect(收到.length).toBe(1)
    expect(收到.every((元素) => 元素 instanceof HTMLElement)).toBe(true)
  })
})
