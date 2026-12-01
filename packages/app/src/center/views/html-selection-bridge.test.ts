import { afterEach, describe, expect, test } from "bun:test"
import {
  追加桥接脚本,
  桥接消息标记,
  桥接脚本,
  解析桥接消息,
  解析悬停消息,
  解析松手消息,
  落在输入框,
} from "./html-selection-bridge"

afterEach(() => {
  document.body.innerHTML = ""
})

describe("HTML 预览拖拽桥：脚本与消息", () => {
  test("追加桥接脚本：原文逐字是前缀，后面只接一个桥脚本", () => {
    const 原文 = "<!doctype html><html><body><h1>甲卷</h1></body></html>"
    expect(追加桥接脚本(原文)).toBe(原文 + "\n" + 桥接脚本)
  })

  test("桥脚本认得自己的标记，且以 </script> 收尾", () => {
    expect(桥接脚本.includes(桥接消息标记)).toBe(true)
    expect(桥接脚本.endsWith("</script>")).toBe(true)
  })

  test("解析桥接消息：合法载荷逐字取出（含换行）", () => {
    expect(解析桥接消息({ __openhive: 桥接消息标记, text: "第一行\n第二行" })).toBe("第一行\n第二行")
  })

  test("解析桥接消息：标记不对 / 不是对象 / text 不是字符串 / 全空白 ⇒ undefined", () => {
    expect(解析桥接消息({ __openhive: "别的功能", text: "甲" })).toBeUndefined()
    expect(解析桥接消息("文本")).toBeUndefined()
    expect(解析桥接消息(null)).toBeUndefined()
    expect(解析桥接消息({ __openhive: 桥接消息标记, text: 1 })).toBeUndefined()
    expect(解析桥接消息({ __openhive: 桥接消息标记, text: "  \n " })).toBeUndefined()
  })
})

/**
 * 桥脚本的**真实行为**（不是字符串包含）：把它从 `<script>` 壳里拆出来，喂 mock 的
 * document / window / parent 执行一遍，派发事件看它发什么消息。
 *
 * 为什么值得这么测：2026-12-01 真栈真实 OS 输入实测（用户报「松手出现 +、要再点一下」）
 * ——桥的 `dragstart` 被 `preventDefault()` 取消了，但松手的 `mouseup` 被浏览器派发给
 * **按下点所在的 iframe 文档**（隐式鼠标捕获），父文档收不到 `mouseup`、也收不到 `drop`。
 * 桥必须自己把松手坐标发出来，否则父文档只能等下一次点击。
 */
describe("桥脚本：起拖发文字，松手发坐标", () => {
  /** 把桥脚本从 `<script>` 壳里拆出来——测的是它真正会跑的那段。 */
  const 桥接脚本体 = () => {
    const 起点 = 桥接脚本.indexOf(">") + 1
    const 终点 = 桥接脚本.lastIndexOf("</script>")
    return 桥接脚本.slice(起点, 终点)
  }

  type 处理器 = (事件: Record<string, unknown>) => void

  /** 全 mock：不碰真实 document，跨用例不会互相污染。 */
  const 起桥 = () => {
    const 消息: unknown[] = []
    const 文档处理 = new Map<string, 处理器[]>()
    const 窗口处理 = new Map<string, 处理器[]>()
    const 收集 = (表: Map<string, 处理器[]>) => (类型: string, 处理: 处理器) => {
      const 表项 = 表.get(类型) ?? []
      表项.push(处理)
      表.set(类型, 表项)
    }
    const 假文档 = { addEventListener: 收集(文档处理) }
    const 假窗 = {
      getSelection: () => ({ toString: () => "甲卷一号", rangeCount: 0 }),
      addEventListener: 收集(窗口处理),
    }
    const 假父窗 = { postMessage: (消息体: unknown) => 消息.push(消息体) }
    // 要测的就是「这段字符串脚本跑起来会做什么」——没有别的等价入口，且入参全是本文件造的 mock。
    // oxlint-disable-next-line typescript-eslint(no-implied-eval) -- 见上行理由
    new Function("document", "window", "parent", 桥接脚本体())(假文档, 假窗, 假父窗)
    const 派发 = (表: Map<string, 处理器[]>, 类型: string, 事件: Record<string, unknown>) => {
      for (const 处理 of 表.get(类型) ?? []) 处理(事件)
    }
    return {
      消息,
      派发文档: (类型: string, 事件: Record<string, unknown>) => 派发(文档处理, 类型, 事件),
      派发窗口: (类型: string, 事件: Record<string, unknown>) => 派发(窗口处理, 类型, 事件),
    }
  }

  test("在选中的文字上起拖 ⇒ 取消原生拖拽并发出文字", () => {
    const 桥 = 起桥()
    let 取消次数 = 0
    桥.派发文档("dragstart", { preventDefault: () => 取消次数++, target: {} })

    expect(取消次数).toBe(1)
    expect(桥.消息).toEqual([{ __openhive: 桥接消息标记, text: "甲卷一号" }])
  })

  test("起拖后松手 ⇒ 发出 iframe 内的松手坐标（父文档据此判落点）", () => {
    const 桥 = 起桥()
    桥.派发文档("dragstart", { preventDefault: () => {}, target: {} })
    桥.派发文档("mouseup", { clientX: 420, clientY: 300 })

    expect(桥.消息).toEqual([
      { __openhive: 桥接消息标记, text: "甲卷一号" },
      { __openhive: 桥接消息标记, release: { x: 420, y: 300 } },
    ])
  })

  /**
   * 拖拽中指针进没进右栏输入框，父文档自己量不到：真实 OS 拖拽期间 `mouseup` / 大量
   * `mousemove` 都被派发给按下点所在的 iframe（2026-12-01 真栈实测），父文档只零星收到。
   * 输入框高亮与 copy 光标都靠桥转发的悬停坐标驱动。
   */
  test("起拖后指针移动 ⇒ 持续发出 iframe 内悬停坐标", () => {
    const 桥 = 起桥()
    桥.派发文档("dragstart", { preventDefault: () => {}, target: {} })
    桥.派发文档("mousemove", { clientX: 300, clientY: 200 })
    桥.派发文档("mousemove", { clientX: 640, clientY: 480 })

    expect(桥.消息.slice(1)).toEqual([
      { __openhive: 桥接消息标记, hover: { x: 300, y: 200 } },
      { __openhive: 桥接消息标记, hover: { x: 640, y: 480 } },
    ])
  })

  test("没起拖的普通移动 ⇒ 不发悬停坐标", () => {
    const 桥 = 起桥()
    桥.派发文档("mousemove", { clientX: 300, clientY: 200 })
    expect(桥.消息).toEqual([])
  })

  test("没起拖的普通点击松手 ⇒ 一条消息都不发", () => {
    const 桥 = 起桥()
    桥.派发文档("mouseup", { clientX: 420, clientY: 300 })
    expect(桥.消息).toEqual([])
  })

  test("松手只发一次：同一次拖拽的第二次 mouseup 不再发坐标", () => {
    const 桥 = 起桥()
    桥.派发文档("dragstart", { preventDefault: () => {}, target: {} })
    桥.派发文档("mouseup", { clientX: 420, clientY: 300 })
    桥.派发文档("mouseup", { clientX: 421, clientY: 301 })

    const 松手消息 = 桥.消息.filter((m) => typeof m === "object" && m !== null && "release" in m)
    expect(松手消息).toHaveLength(1)
  })
})

describe("解析松手消息", () => {
  test("合法载荷逐字取出坐标", () => {
    expect(解析松手消息({ __openhive: 桥接消息标记, release: { x: 420, y: 300 } })).toEqual({ x: 420, y: 300 })
  })

  test("标记不对 / 不是对象 / 坐标不是有限数 ⇒ undefined", () => {
    expect(解析松手消息({ __openhive: "别的功能", release: { x: 1, y: 2 } })).toBeUndefined()
    expect(解析松手消息(null)).toBeUndefined()
    expect(解析松手消息("文本")).toBeUndefined()
    expect(解析松手消息({ __openhive: 桥接消息标记, release: { x: "1", y: 2 } })).toBeUndefined()
    expect(解析松手消息({ __openhive: 桥接消息标记, release: { x: Number.NaN, y: 2 } })).toBeUndefined()
    expect(解析松手消息({ __openhive: 桥接消息标记, release: null })).toBeUndefined()
  })
})

describe("解析悬停消息", () => {
  test("合法载荷逐字取出坐标", () => {
    expect(解析悬停消息({ __openhive: 桥接消息标记, hover: { x: 640, y: 480 } })).toEqual({ x: 640, y: 480 })
  })

  test("标记不对 / 坐标不是有限数 ⇒ undefined", () => {
    expect(解析悬停消息({ __openhive: "别的功能", hover: { x: 1, y: 2 } })).toBeUndefined()
    expect(解析悬停消息(null)).toBeUndefined()
    expect(解析悬停消息({ __openhive: 桥接消息标记, hover: { x: 1 } })).toBeUndefined()
    expect(解析悬停消息({ __openhive: 桥接消息标记, hover: { x: Number.POSITIVE_INFINITY, y: 2 } })).toBeUndefined()
  })
})

describe("落在输入框：按右栏会话表单的可见矩形判", () => {
  test("没有会话表单 ⇒ false", () => {
    expect(落在输入框(10, 10)).toBe(false)
  })

  test("点落在矩形内 ⇒ true；框外 ⇒ false", () => {
    const 框 = document.createElement("div")
    框.setAttribute("data-component", "prompt-input-v2")
    框.getBoundingClientRect = () =>
      ({ left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100, x: 100, y: 100, toJSON: () => ({}) }) as DOMRect
    document.body.appendChild(框)

    expect(落在输入框(150, 150)).toBe(true)
    expect(落在输入框(99, 150)).toBe(false)
    expect(落在输入框(150, 201)).toBe(false)
  })

  test("矩形尺寸为 0（隐藏的重复挂载）⇒ 不算落在框内", () => {
    const 框 = document.createElement("div")
    框.setAttribute("data-component", "prompt-input-v2")
    框.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    document.body.appendChild(框)

    expect(落在输入框(0, 0)).toBe(false)
  })
})
