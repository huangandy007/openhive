import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { 订阅会话输入 } from "@/ai-session/send-to-session"
import type { FileContent } from "@/center/file-content"
import type { CodeEditorComponent, CodeEditorLoader } from "./code-view"
import { HtmlView } from "./html-view"
import { 桥接消息标记, 桥接脚本 } from "./html-selection-bridge"
import { 取文档插入文本 } from "@/center/document-drop"

/**
 * 这些断言值得写，是因为它们各自钉住一条**出错时看不出来**的行为：
 *
 * ① 预览卡把**原文一字不改**交给 `srcdoc`，之后**只追加**一段受信任的拖拽桥脚本——中间任何
 *    「顺手净化 / 转义 / 截断」都会让页面变成另一个页面，而它照样能显示，光看界面分不出对错；
 * ② `sandbox` 里少一个 `allow-same-origin` 就是安全线本身（见那条用例的注释）；
 * ③ 「预览 / 源码」切换与**换文件重置**是两套状态：上一份文件的源码模式若带到下一份，
 *    民警会对着新文件看到旧文件的代码——不报错、不变红，只是内容错了（`#010-04` 同族）；
 * ④ 取不到 / 读失败 / 换文件三种路径都要重新走 `load`，且不许把旧正文留在屏上。
 *
 * ⚠️ **真沙箱行为在本环境验不了**：happy-dom 只保留 `sandbox` / `srcdoc` 属性，
 * 不实现沙箱策略——「页面里的脚本到底能不能跑」「跑起来拿不拿得到 cookie」都是**真实浏览器
 * 核对项**（见 state.md），别把这里的绿读成「沙箱已验证」。
 */

/** 挂过的卸载函数，`afterEach` 里统一收（谁建的响应式作用域谁收）。 */
const 挂过的: Array<() => void> = []

function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  挂过的.push(render(element, host))
  return host
}

/** 让「换路径 → 取内容」整条异步链跑完。 */
const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 问「这东西在不在」时不要把 DOM 节点交给 `expect`：失败信息会把 happy-dom 的整张元素图
 * 序列化出来（`code-view.test.tsx` 实测过，一条断言 1 MB）。折成布尔，一行读完。
 */
const 在树上 = (元素: Element | null | undefined) => 元素 != null

/** 假编辑器：把收到的入参画出来——测试要断言的是「编辑器收到了什么」，不是它长什么样。 */
const 假编辑器: CodeEditorComponent = (props) => (
  <div data-slot="fake-editor" data-name={props.name}>
    {props.contents}
  </div>
)

const 文本内容 = (content: string): FileContent => ({ type: "text", content })

const 甲正文 = "<!doctype html><html><body><h1>甲卷</h1><p>资金流水 12 笔</p></body></html>"
const 乙正文 = "<!doctype html><html><body><h1>乙卷</h1><p>话单 30 条</p></body></html>"

function 试验台(初始: { path: string; load: (path: string) => Promise<FileContent | undefined> }) {
  const 计数 = { 取内容: [] as string[], 加载编辑器: 0 }
  const [path, setPath] = createSignal(初始.path)
  const load = async (要的: string) => {
    计数.取内容.push(要的)
    return 初始.load(要的)
  }
  const editor: CodeEditorLoader = async () => {
    计数.加载编辑器++
    return 假编辑器
  }
  const host = mount(() => <HtmlView path={path()} load={load} editor={editor} />)
  return { host, 计数, setPath }
}

const 预览框 = (host: HTMLElement) => host.querySelector<HTMLIFrameElement>("[data-slot='html-preview']")
const 源码钮 = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("[data-slot='html-tab-source']")
const 预览钮 = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("[data-slot='html-tab-preview']")
const 假编辑器节点 = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-slot='fake-editor']")
const 降级 = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-component='degraded-view']")
const 根 = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-component='html-view']")

/** 拖拽遮罩走 `Portal` 到 `document.body`，不在 host 里。 */
const 遮罩 = () => document.querySelector<HTMLElement>('[data-slot="html-drag-shield"]')

/**
 * 一个「看得见」的右栏会话表单替身：`落在输入框` 只认几何，happy-dom 没有布局，
 * 故把矩形钉死。用完由 `afterEach` 的 `innerHTML = ""` 一并收走。
 */
const 假输入框 = (矩形 = { left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100 }) => {
  const 框 = document.createElement("div")
  框.setAttribute("data-component", "prompt-input-v2")
  框.setAttribute("data-test", "假输入框")
  框.getBoundingClientRect = () =>
    ({ ...矩形, x: 矩形.left, y: 矩形.top, toJSON: () => ({}) }) as DOMRect
  document.body.appendChild(框)
  return 框
}

const 发桥接消息 = (框: HTMLIFrameElement | null, 文本: string, 来源?: Window | null) => {
  if (框 === null) throw new Error("没有预览 iframe")
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { __openhive: 桥接消息标记, text: 文本 },
      // `contentWindow` 的类型是 DOM `Window`，`MessageEventInit.source` 要的是
      // `MessageEventSource`（`WindowProxy` 等）——同一运行时对象，类型名不同。产品码那边
      // 按 `event.source === iframe.contentWindow` 认亲，所以这里必须原样递那个对象。
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；理由同上。
      source: (来源 === undefined ? 框.contentWindow : 来源) as never,
    }),
  )
}

const 鼠标 = (类型: "mousemove" | "mouseup", x: number, y: number) => {
  window.dispatchEvent(new MouseEvent(类型, { clientX: x, clientY: y, bubbles: true }))
}

/**
 * iframe 内松手：真栈实测（2026-12-01）松手的 `mouseup` 被派发给**按下点所在的 iframe 文档**
 * （隐式鼠标捕获），父文档收不到——桥把 iframe 内的松手坐标发上来，由父文档换算后判落点。
 */
const 发松手消息 = (框: HTMLIFrameElement | null, x: number, y: number) => {
  if (框 === null) throw new Error("没有预览 iframe")
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { __openhive: 桥接消息标记, release: { x, y } },
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；理由同 `发桥接消息`。
      source: 框.contentWindow as never,
    }),
  )
}

/** 拖拽中的指针位置：真实环境里父文档收不到稳定的 `mousemove`，由桥从 iframe 内转发。 */
const 发悬停消息 = (框: HTMLIFrameElement | null, x: number, y: number) => {
  if (框 === null) throw new Error("没有预览 iframe")
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { __openhive: 桥接消息标记, hover: { x, y } },
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；理由同 `发桥接消息`。
      source: 框.contentWindow as never,
    }),
  )
}

/** 拖入输入框时的高亮层（与 `.md` 拖入同一种虚线框视觉，`Portal` 到 body）。 */
const 高亮层 = () => document.querySelector<HTMLElement>('[data-slot="html-drop-target"]')

/**
 * 拖拽期间跟随指针的「复制」徽标。
 *
 * 为什么需要自绘：真栈实测（2026-12-01）按住拖动期间系统光标句柄恒为 `arrow`——浏览器不采用
 * 遮罩上的 CSS `cursor: copy`；而 `.md` 原生拖入那个带「+」的系统 copy 光标，在取消原生拖放
 * 后也拿不回来。用户要的「鼠标下方的复制小图标」只能自己画。
 */
const 拖拽徽标 = () => document.querySelector<HTMLElement>('[data-slot="html-drag-cursor"]')

/** 拖拽期的 `dragover`：真浏览器要它 `preventDefault()` 才允许后续 `drop` 落地。 */
const 拖过 = (元素: Element, x: number, y: number) =>
  元素.dispatchEvent(new MouseEvent("dragover", { clientX: x, clientY: y, bubbles: true, cancelable: true }))

/** 松手时浏览器发给遮罩的 `drop`（原生拖拽没被取消的那条路径）。 */
const 落点 = (元素: Element, x: number, y: number) =>
  元素.dispatchEvent(new MouseEvent("drop", { clientX: x, clientY: y, bubbles: true, cancelable: true }))

const 按键 = (key: string) => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
}

afterEach(() => {
  // ⚠️ 顺序：**先 dispose、再清 body**（反过来的话 dispose 会去碰已经摘掉的节点）。
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  // 模块级收件口跨用例活着：兜底一次，免得下一条用例站在上一条的收件口上。
  订阅会话输入(undefined)
})

describe("HTML 预览：渲染成网页，另给源码切换", () => {
  test("预览：正文原样交给沙箱 iframe，sandbox 恰好是 allow-scripts", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()

    const 框 = 预览框(host)
    expect(在树上(框)).toBe(true)
    // **逐字**比对原文，再钉死「后面只追加了桥脚本」：任何净化 / 转义 / 截断都会让页面变成
    // 另一个页面，而界面照样能看。
    expect(框?.getAttribute("srcdoc")).toBe(甲正文 + "\n" + 桥接脚本)
    expect(框?.getAttribute("sandbox")).toBe("allow-scripts")
    expect(框?.getAttribute("title")).toBe("甲.html")
  })

  /**
   * **这是一条安全线，不是格式检查。**
   *
   * `allow-same-origin` 一旦加上，沙箱里的不可信页面就拿到了应用的**来源**：它能读本页的
   * cookie / localStorage，也能反过来碰宿主 DOM（配合 `allow-scripts`，等于沙箱不存在）。
   * 文件内容是不可信输入（卷宗可能来自别的单位、别的系统），故这条必须单独钉：
   * 断言的是「不含」，不是「等于某个更长或更短的字符串」。
   */
  test("安全线：iframe 的 sandbox 不含 allow-same-origin", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()

    const 沙箱 = 预览框(host)?.getAttribute("sandbox")
    expect(沙箱?.includes("allow-same-origin")).toBe(false)
  })

  test("切到源码：编辑器挂出来、iframe 撤下；切回预览：iframe 回来", async () => {
    const { host, 计数 } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()

    // 没点过源码之前不该去加载编辑器——真编辑器拖着 worker / 高亮器，没理由提前拉
    expect(计数.加载编辑器).toBe(0)

    源码钮(host)?.click()
    await 落定()

    expect(计数.加载编辑器).toBe(1)
    expect(在树上(预览框(host))).toBe(false)
    const 编辑器 = 假编辑器节点(host)
    expect(编辑器?.getAttribute("data-name")).toBe("甲.html")
    expect(编辑器?.textContent).toContain("资金流水 12 笔")
    expect(源码钮(host)?.getAttribute("aria-pressed")).toBe("true")
    expect(预览钮(host)?.getAttribute("aria-pressed")).toBe("false")

    预览钮(host)?.click()
    await 落定()

    expect(在树上(预览框(host))).toBe(true)
    expect(在树上(假编辑器节点(host))).toBe(false)
    expect(预览钮(host)?.getAttribute("aria-pressed")).toBe("true")
  })

  test("取不到内容 ⇒ empty 降级，不出 iframe", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => undefined })
    await 落定()

    expect(在树上(预览框(host))).toBe(false)
    expect(降级(host)?.getAttribute("data-reason")).toBe("empty")
  })

  test("读失败 ⇒ error 降级，不出 iframe", async () => {
    const { host } = 试验台({
      path: "/案件/甲.html",
      load: async () => {
        throw new Error("网络断了")
      },
    })
    await 落定()

    expect(在树上(预览框(host))).toBe(false)
    expect(降级(host)?.getAttribute("data-reason")).toBe("error")
  })

  test("换文件：重新取新路径、正文换成新的、模式回到预览", async () => {
    const { host, 计数, setPath } = 试验台({
      path: "/案件/甲.html",
      load: async (要的) => 文本内容(要的.endsWith("甲.html") ? 甲正文 : 乙正文),
    })
    await 落定()

    源码钮(host)?.click()
    await 落定()
    expect(在树上(假编辑器节点(host))).toBe(true)

    setPath("/案件/乙.html")
    await 落定()

    // 上一份文件停在源码模式，不该带到下一份上去
    expect(根(host)?.getAttribute("data-mode")).toBe("preview")
    expect(在树上(假编辑器节点(host))).toBe(false)
    expect(计数.取内容).toContain("/案件/乙.html")
    expect(预览框(host)?.getAttribute("srcdoc")).toBe(乙正文 + "\n" + 桥接脚本)
  })

  test("源码视图只给原文，不掺桥接脚本", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()

    源码钮(host)?.click()
    await 落定()

    expect(假编辑器节点(host)?.textContent).toBe(甲正文)
    expect(假编辑器节点(host)?.textContent?.includes(桥接消息标记)).toBe(false)
  })
})

/**
 * 看板.html（`sandbox="allow-scripts"` 的 iframe）里选中文字 → 拖到右栏输入框。
 *
 * 为什么需要这一套（真栈实测 2026-12-01）：把桥整段摘掉时，iframe 内 `dragstart` 照常触发，
 * 但父文档收不到任何拖拽事件——右栏原生 `onDrop` 等不到。所以桥脚本在 iframe 内把选区文字
 * `postMessage` 出来，父文档弹一层全屏遮罩接管后续事件。
 *
 * 松手有**三条**来源，都要接：① `preventDefault()` 生效时，`mouseup` 被派发给按下点所在的
 * iframe 文档（父文档收不到）⇒ 桥把 iframe 内坐标发上来；② 父文档自己的 `mouseup`；
 * ③ 取消不生效的环境里原生拖拽继续、松手是落在遮罩上的 `drop`。只接父文档的 `mouseup`
 * 会让文字等下一次点击才进去（用户报的「松手出现 +、要再点一下」）。
 *
 * ⚠️ 遮罩的**几何**在真栈验（happy-dom 没有布局）；这里钉的是接线与生命周期。
 */
describe("HTML 预览：iframe 内选中内容拖到右栏", () => {
  test("桥接消息 ⇒ 出遮罩；指针在输入框上时光标为 copy", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()

    expect(遮罩() === null).toBe(true)
    发桥接消息(预览框(host), "第一行")
    expect(遮罩() !== null).toBe(true)
    expect(遮罩()?.style.cursor).toBe("no-drop")

    鼠标("mousemove", 150, 150)
    expect(遮罩()?.style.cursor).toBe("copy")
    鼠标("mousemove", 50, 50)
    expect(遮罩()?.style.cursor).toBe("no-drop")
  })

  test("松手落在输入框 ⇒ 文本逐字进收件口、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(预览框(host), "第一行\n第二行")
    鼠标("mousemove", 150, 150)
    鼠标("mouseup", 150, 150)
    await 落定()

    expect(收到的).toEqual(["第一行\n第二行"])
    expect(遮罩() === null).toBe(true)
  })

  /**
   * 真栈真实 OS 输入实测（2026-12-01，用户报「松手出现 +、要再点一下」的现场）：
   * `dragstart` 的 `preventDefault()` **确实生效**（`defaultPrevented: true`），但松手的
   * `mouseup` 被浏览器派发给**按下点所在的 iframe 文档**（隐式鼠标捕获）——父文档的
   * `window` 收不到 `mouseup`，也收不到 `drop` / `dragend`。遮罩于是滞留，文字要等下一次
   * 点击（那次落在父文档）的 `mouseup` 才被兜底发送。
   *
   * 所以桥在 iframe 内把松手坐标发上来，父文档用 `iframe.getBoundingClientRect()` 换算成
   * 自己的坐标再判落点。这两条钉住「iframe 内松手」这条路径能发 / 该静默。
   */
  test("iframe 内松手 ⇒ 按 iframe 内坐标换算落点：落在输入框就发送、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    // happy-dom 没有布局：iframe 钉在 (0,0)，iframe 内坐标原样就是父文档坐标
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(框, "第一行")
    expect(遮罩() !== null).toBe(true)

    // ⚠️ 不派发父文档的 mouseup：真实环境里它就收不到（见用例注释）
    发松手消息(框, 150, 150)
    await 落定()

    expect(收到的).toEqual(["第一行"])
    expect(遮罩() === null).toBe(true)
  })

  /**
   * 拖进输入框要有「有感」的反馈（用户 2026-12-01 提出；参照 `.md` 拖入的虚线框）。
   * 指针位置由 iframe 转发（真实 OS 拖拽下父文档收不到稳定的 `mousemove`）：
   * - 进入输入框 ⇒ 遮罩光标 `copy`、输入框位置上出现虚线高亮层；
   * - 移出 ⇒ 高亮撤、光标回到 `no-drop`；
   * - 松手后 ⇒ 高亮随遮罩一起撤下。
   */
  test("指针进入输入框 ⇒ 高亮层出现在输入框位置、光标 copy；移出即撤", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    发桥接消息(框, "第一行")
    expect(遮罩()?.style.cursor).toBe("no-drop")
    expect(高亮层() === null).toBe(true)

    发悬停消息(框, 150, 150)
    expect(遮罩()?.style.cursor).toBe("copy")
    const 亮 = 高亮层()
    expect(亮 !== null).toBe(true)
    // 高亮层画在输入框的矩形上（假输入框是 100,100–300,200）
    expect(亮?.style.left).toBe("100px")
    expect(亮?.style.top).toBe("100px")
    expect(亮?.style.width).toBe("200px")
    expect(亮?.style.height).toBe("100px")
    expect(亮?.textContent).toContain("松手放入会话")

    发悬停消息(框, 50, 50)
    expect(遮罩()?.style.cursor).toBe("no-drop")
    expect(高亮层() === null).toBe(true)
  })

  /**
   * 用户 2026-12-01 二次反馈：拖入输入框有高亮了，但「鼠标下方的复制和符号小图标没有」。
   *
   * 真栈实测：按住拖动全程（包括已进入输入框、高亮层已显示时）系统光标句柄都是 `arrow`——
   * 浏览器不采用遮罩上的 CSS `cursor: copy`；`.md` 原生拖入的 copy 光标（带「+」）在取消
   * 原生拖放后也拿不回来。所以必须自己画一个跟随指针的徽标，否则用户眼里「什么都没变」。
   *
   * 位置用桥转发上来的指针坐标（父文档坐标），偏移 14px 避开指针热点本身。
   */
  test("拖拽中指针旁出现跟随指针的「复制」徽标；松手即撤", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    // 没起拖 ⇒ 什么都没有
    expect(拖拽徽标() === null).toBe(true)

    发桥接消息(框, "第一行")
    // 起拖了但还没收到指针位置 ⇒ 先不画（等第一条 hover 消息）
    expect(拖拽徽标() === null).toBe(true)

    发悬停消息(框, 150, 150)
    const 徽标 = 拖拽徽标()
    expect(徽标 !== null).toBe(true)
    expect(徽标?.style.left).toBe("164px")
    expect(徽标?.style.top).toBe("164px")
    expect(徽标?.textContent).toContain("复制")

    // 指针移动 ⇒ 徽标跟随
    发悬停消息(框, 400, 120)
    expect(拖拽徽标()?.style.left).toBe("414px")
    expect(拖拽徽标()?.style.top).toBe("134px")

    发松手消息(框, 150, 150)
    await 落定()
    expect(拖拽徽标() === null).toBe(true)
  })

  test("松手后高亮层与遮罩一起撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(框, "第一行")
    发悬停消息(框, 150, 150)
    expect(高亮层() !== null).toBe(true)
    发松手消息(框, 150, 150)
    await 落定()

    expect(收到的).toEqual(["第一行"])
    expect(遮罩() === null).toBe(true)
    expect(高亮层() === null).toBe(true)
  })

  test("iframe 内松手落在输入框外 ⇒ 一个字都不发、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(框, "第一行")
    发松手消息(框, 50, 50)
    await 落定()

    expect(收到的).toEqual([])
    expect(遮罩() === null).toBe(true)
  })

  test("父文档 mouseup 与 iframe 松手都到 ⇒ 只发一次", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(框, "第一行")
    鼠标("mouseup", 150, 150)
    发松手消息(框, 150, 150)
    await 落定()

    expect(收到的).toEqual(["第一行"])
  })

  /**
   * 真栈实测（2026-12-01）：`dragstart` 里的 `preventDefault()` 在某些环境里**取消不掉**原生
   * 拖拽（用户环境复现，本机 Chromium / Edge 不出现）。那条路径下浏览器不发 `mouseup`，松手发
   * 的是落在遮罩上的 `drop`——遮罩不接，文字就要等下一次点击的 `mouseup` 才进去（用户报的
   * 「要等鼠标出现 + 再点一下」）。这条用例钉住「drop 也算松手」。
   */
  test("原生拖拽没被取消时：drop 落在输入框 ⇒ 同样进收件口、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(预览框(host), "第一行\n第二行")
    const 罩 = 遮罩()
    expect(在树上(罩)).toBe(true)
    // dragover 必须被接住，否则真浏览器不允许 drop 落地
    expect(拖过(罩!, 150, 150)).toBe(false)
    expect(落点(罩!, 150, 150)).toBe(false)
    await 落定()

    expect(收到的).toEqual(["第一行\n第二行"])
    expect(遮罩() === null).toBe(true)
  })

  test("原生拖拽没被取消时：drop 落在输入框外 ⇒ 一个字都不发、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(预览框(host), "第一行")
    const 罩 = 遮罩()
    expect(在树上(罩)).toBe(true)
    expect(拖过(罩!, 50, 50)).toBe(false)
    expect(落点(罩!, 50, 50)).toBe(false)
    await 落定()

    expect(收到的).toEqual([])
    expect(遮罩() === null).toBe(true)
  })

  test("松手在输入框外 ⇒ 一个字都不发、遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(预览框(host), "第一行")
    鼠标("mousemove", 50, 50)
    鼠标("mouseup", 50, 50)
    await 落定()

    expect(收到的).toEqual([])
    expect(遮罩() === null).toBe(true)
  })

  test("拖拽中按 Esc ⇒ 取消，不发", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    假输入框()
    const 收到的: string[] = []
    订阅会话输入((文本) => {
      收到的.push(文本)
    })

    发桥接消息(预览框(host), "第一行")
    鼠标("mousemove", 150, 150)
    按键("Escape")
    await 落定()
    expect(遮罩() === null).toBe(true)

    鼠标("mouseup", 150, 150)
    await 落定()
    expect(收到的).toEqual([])
  })

  test("标记不对或来源不是本 iframe ⇒ 不出遮罩", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    const 框 = 预览框(host)

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { __openhive: "别的功能", text: "甲" },
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具，不是产品码；`Window` 与 `MessageEventSource` 是同一运行时对象（理由同 `发桥接消息`）。
        source: 框?.contentWindow as never,
      }),
    )
    expect(遮罩() === null).toBe(true)

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { __openhive: 桥接消息标记, text: "甲" },
        source: null,
      }),
    )
    expect(遮罩() === null).toBe(true)
  })
})


describe("HTML 预览拖拽桥 · 分屏 .md/.txt 文档落点", () => {
  const 造文档编辑框 = (矩形: { left: number; top: number; width: number; height: number }) => {
    const 框 = document.createElement("textarea")
    框.setAttribute("data-slot", "richtext-editor")
    框.getBoundingClientRect = () =>
      ({
        ...矩形,
        x: 矩形.left,
        y: 矩形.top,
        right: 矩形.left + 矩形.width,
        bottom: 矩形.top + 矩形.height,
        toJSON: () => ({}),
      }) as DOMRect
    document.body.appendChild(框)
    return 框
  }

  test("指针悬停可编辑文档 ⇒ 高亮该文本框并提示插入；移出恢复", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    const 文档框 = 造文档编辑框({ left: 400, top: 100, width: 300, height: 200 })
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    发桥接消息(框, "第一行")
    发悬停消息(框, 450, 150)

    expect(遮罩()?.style.cursor).toBe("copy")
    const 亮 = 高亮层()
    expect(亮 !== null).toBe(true)
    expect(亮!.textContent).toContain("松手插入到光标位置")
    expect(亮!.getAttribute("data-target-type")).toBe("document")
    expect(亮!.style.left).toBe("400px")
    expect(亮!.style.top).toBe("100px")
    expect(亮!.style.width).toBe("300px")
    expect(亮!.style.height).toBe("200px")

    发悬停消息(框, 50, 50)
    expect(遮罩()?.style.cursor).toBe("no-drop")
    expect(高亮层() === null).toBe(true)
    expect(document.body.contains(文档框)).toBe(true)
  })

  test("松手在可编辑文档上 ⇒ 通过插入事件交给目标文档（不发送到右栏会话）", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    const 文档框 = 造文档编辑框({ left: 400, top: 100, width: 300, height: 200 })
    const 收到的会话: string[] = []
    订阅会话输入((文本) => {
      收到的会话.push(文本)
    })
    const 收到的插入: string[] = []
    文档框.addEventListener("openhive-document-insert-text", (事件) => {
      const 文本 = 取文档插入文本(事件)
      if (文本 !== undefined) 收到的插入.push(文本)
    })
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    发桥接消息(框, "拖入文字")
    发松手消息(框, 450, 150)
    await 落定()

    expect(收到的插入).toEqual(["拖入文字"])
    expect(收到的会话).toEqual([])
    expect(遮罩() === null).toBe(true)
    expect(高亮层() === null).toBe(true)
  })

  test("松手在文档外且不在会话框 ⇒ 两边都不发送，遮罩撤下", async () => {
    const { host } = 试验台({ path: "/案件/甲.html", load: async () => 文本内容(甲正文) })
    await 落定()
    造文档编辑框({ left: 400, top: 100, width: 300, height: 200 })
    const 收到的会话: string[] = []
    订阅会话输入((文本) => {
      收到的会话.push(文本)
    })
    const 框 = 预览框(host)
    框!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    发桥接消息(框, "拖入文字")
    发松手消息(框, 50, 50)
    await 落定()

    expect(收到的会话).toEqual([])
    expect(遮罩() === null).toBe(true)
  })
})
