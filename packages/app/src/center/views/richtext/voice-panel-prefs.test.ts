import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
// @ts-expect-error - solid-js 不随 dist/solid.js 提供独立 d.ts；运行时导出与 solid-js 主入口一致
import * as solidClient from "solid-js/dist/solid.js"
import { createComputed, createRoot } from "solid-js"

/**
 * 文档语音面板界面偏好（030 T007 / 契约 §3 / FR-008）。
 *
 * ## 为什么把 solid-js 重映射到客户端构建、并用动态导入
 *
 * 与 T003 / T005 同一原因：`--conditions=solid` 下 Bun 可能把 `solid-js` 解析成
 * `dist/server.js`，那里的 `createSignal` 不追踪依赖（`LEARNINGS #009-02`）。
 * 本模块在**模块求值期**就建了高度 / 字号两个 signal，静态导入会先于 `mock.module`
 * 求值、拿到 server 构建 ⇒ 这里在 `mock.module` 之后动态导入，确保被测模块本身
 * 用客户端构建。行为用例不依赖响应式，响应式单独用客户端构建验证。
 */
mock.module("solid-js", () => solidClient)

const {
  语音框默认高度,
  语音框最小高度,
  语音框最大高度比例,
  语音框默认字号,
  语音框最小字号,
  语音框最大字号,
  语音框字号步进,
  收语音框高度,
  步进语音框字号,
  语音框高度,
  设语音框高度,
  语音框字号,
  设语音框字号,
  重置语音面板偏好仅测试,
} = await import("./voice-panel-prefs")

const 视口上限 = (视口高: number) => Math.max(语音框最小高度, Math.floor(视口高 * 语音框最大高度比例))

/**
 * 给某个 Storage 实例挂写入探针（setItem / removeItem / clear）。
 *
 * 为什么不用 `spyOn(Storage.prototype, ...)`：happy-dom 的 Storage 是 Proxy，
 * 方法首次被访问后会由 ClassMethodBinder 绑定成实例自己的方法；一旦本进程里
 * 别的用例先碰过 localStorage（如 T005 的探针），原型 spy 就再也拦不到调用了。
 * `Object.defineProperty` 走 Proxy 的 defineProperty trap，实例级覆盖两种情况都能拦住；
 * 还原时写回原先绑定的方法（Proxy 无法 delete 被绑定的方法）。
 */
function 挂存储探针(存储: Storage) {
  const 原写 = 存储.setItem.bind(存储)
  const 原删 = 存储.removeItem.bind(存储)
  const 原清 = 存储.clear.bind(存储)
  const 写 = mock((name: string, value: string) => 原写(name, value))
  const 删 = mock((name: string) => 原删(name))
  const 清 = mock(() => 原清())
  const 定义 = (键: "setItem" | "removeItem" | "clear", 值: unknown) =>
    Object.defineProperty(存储, 键, { value: 值, configurable: true, writable: true })
  定义("setItem", 写)
  定义("removeItem", 删)
  定义("clear", 清)
  return {
    写,
    删,
    清,
    还原() {
      定义("setItem", 原写)
      定义("removeItem", 原删)
      定义("clear", 原清)
    },
  }
}

beforeEach(() => {
  重置语音面板偏好仅测试()
})

afterEach(() => {
  重置语音面板偏好仅测试()
})

describe("[FR-008] 常量与默认值", () => {
  test("[FR-008] 导出常量与契约一致", () => {
    expect(语音框默认高度).toBe(120)
    expect(语音框最小高度).toBe(64)
    expect(语音框最大高度比例).toBe(0.5)
    expect(语音框默认字号).toBe(14)
    expect(语音框最小字号).toBe(12)
    expect(语音框最大字号).toBe(24)
    expect(语音框字号步进).toBe(2)
  })

  test("[FR-008] 默认高度 120、默认字号 14", () => {
    expect(语音框高度()).toBe(语音框默认高度)
    expect(语音框高度()).toBe(120)
    expect(语音框字号()).toBe(语音框默认字号)
    expect(语音框字号()).toBe(14)
  })
})

describe("[FR-008] 语音框高度钳制", () => {
  test("[FR-008] 范围内原样保留（含上下界）", () => {
    expect(收语音框高度(120, 800)).toBe(120)
    expect(收语音框高度(64, 800)).toBe(64)
    expect(收语音框高度(400, 800)).toBe(400)
    expect(收语音框高度(300, 1000)).toBe(300)
  })

  test("[FR-008] 低于下限钳到 64，高于 50vh 钳到 floor(视口高 * 0.5)", () => {
    expect(收语音框高度(0, 800)).toBe(64)
    expect(收语音框高度(-50, 800)).toBe(64)
    expect(收语音框高度(63, 800)).toBe(64)
    expect(收语音框高度(401, 800)).toBe(400)
    expect(收语音框高度(9999, 800)).toBe(400)
    expect(收语音框高度(501, 1000)).toBe(500)
  })

  test("[FR-008] 视口很小时上限为 max(64, floor(视口高 * 0.5))，不低于 64", () => {
    // floor(127 * 0.5) = 63 ⇒ 上限回落到 64
    expect(收语音框高度(120, 127)).toBe(64)
    expect(收语音框高度(100, 100)).toBe(64)
    expect(收语音框高度(200, 0)).toBe(64)
    expect(收语音框高度(200, -100)).toBe(64)
  })

  test("[FR-008] 非有限/非法入参安全：NaN 回退默认高度再钳制，±Infinity 与无效视口有界", () => {
    expect(收语音框高度(Number.NaN, 800)).toBe(语音框默认高度)
    // 默认 120 超过上限 100 ⇒ 仍钳到 100，不能越过 50vh
    expect(收语音框高度(Number.NaN, 200)).toBe(100)
    expect(收语音框高度(Number.POSITIVE_INFINITY, 800)).toBe(400)
    expect(收语音框高度(Number.NEGATIVE_INFINITY, 800)).toBe(64)
    expect(收语音框高度(120, Number.NaN)).toBe(64)
    expect(收语音框高度(120, Number.POSITIVE_INFINITY)).toBe(64)
    expect(收语音框高度(120, Number.NEGATIVE_INFINITY)).toBe(64)
  })
})

describe("[FR-008] 字号步进", () => {
  test("[FR-008] 每次按方向 ±2", () => {
    expect(步进语音框字号(14, 1)).toBe(16)
    expect(步进语音框字号(14, -1)).toBe(12)
    expect(步进语音框字号(20, 1)).toBe(22)
    expect(步进语音框字号(20, -1)).toBe(18)
    expect(步进语音框字号(22, 1)).toBe(24)
  })

  test("[FR-008] 到上下限停住", () => {
    expect(步进语音框字号(24, 1)).toBe(24)
    expect(步进语音框字号(12, -1)).toBe(12)
    expect(步进语音框字号(24, -1)).toBe(22)
    expect(步进语音框字号(12, 1)).toBe(14)
  })

  test("[FR-008] 越界与非有限入参先安全收进范围再步进", () => {
    expect(步进语音框字号(100, 1)).toBe(24)
    expect(步进语音框字号(100, -1)).toBe(22)
    expect(步进语音框字号(-5, 1)).toBe(14)
    expect(步进语音框字号(Number.NaN, 1)).toBe(16)
    expect(步进语音框字号(Number.NaN, -1)).toBe(12)
    expect(步进语音框字号(Number.POSITIVE_INFINITY, 1)).toBe(24)
    expect(步进语音框字号(Number.NEGATIVE_INFINITY, -1)).toBe(12)
  })
})

describe("[FR-008] 会话内读写信号", () => {
  test("[FR-008] 设高度写入并钳制到 [64, max(64, floor(视口高 * 0.5))]", () => {
    const 上限 = 视口上限(window.innerHeight)
    // 守卫：本机 happy-dom 视口下默认高度/被测的 180 应落在范围内，否则下条断言不成立
    expect(上限).toBeGreaterThanOrEqual(180)

    设语音框高度(180)
    expect(语音框高度()).toBe(180)

    设语音框高度(10)
    expect(语音框高度()).toBe(64)

    设语音框高度(99999)
    expect(语音框高度()).toBe(上限)

    设语音框高度(Number.POSITIVE_INFINITY)
    expect(语音框高度()).toBe(上限)

    设语音框高度(Number.NEGATIVE_INFINITY)
    expect(语音框高度()).toBe(64)

    设语音框高度(Number.NaN)
    expect(语音框高度()).toBe(Math.min(语音框默认高度, 上限))
  })

  test("[FR-008] 设字号写入并钳制到 12–24；非有限值安全", () => {
    设语音框字号(18)
    expect(语音框字号()).toBe(18)

    设语音框字号(5)
    expect(语音框字号()).toBe(12)

    设语音框字号(99)
    expect(语音框字号()).toBe(24)

    设语音框字号(Number.POSITIVE_INFINITY)
    expect(语音框字号()).toBe(24)

    设语音框字号(Number.NEGATIVE_INFINITY)
    expect(语音框字号()).toBe(12)

    设语音框字号(Number.NaN)
    expect(语音框字号()).toBe(语音框默认字号)
  })

  test("[FR-008] 重置恢复默认高度 120 / 字号 14", () => {
    设语音框高度(200)
    设语音框字号(20)
    expect(语音框高度()).toBe(200)
    expect(语音框字号()).toBe(20)

    重置语音面板偏好仅测试()

    expect(语音框高度()).toBe(120)
    expect(语音框字号()).toBe(14)
  })
})

describe("[FR-008] 响应式信号", () => {
  test("[FR-008] 读取偏好建立 Solid 响应式依赖：设值与重置驱动重算", () => {
    const 读到: Array<[number, number]> = []
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        读到.push([语音框高度(), 语音框字号()])
      })
      return dispose
    })

    expect(读到).toEqual([[120, 14]])

    设语音框高度(200)
    expect(读到).toEqual([
      [120, 14],
      [200, 14],
    ])

    设语音框字号(18)
    expect(读到).toEqual([
      [120, 14],
      [200, 14],
      [200, 18],
    ])

    重置语音面板偏好仅测试()
    expect(读到).toEqual([
      [120, 14],
      [200, 14],
      [200, 18],
      [120, 14],
    ])

    dispose()
  })
})

describe("[FR-008] 偏好只在内存中，不写持久存储", () => {
  test("[FR-008] 读写/步进/重置全程不调用 localStorage / sessionStorage，存储保持为空", () => {
    localStorage.clear()
    sessionStorage.clear()

    const 本地 = 挂存储探针(localStorage)
    const 会话 = 挂存储探针(sessionStorage)

    try {
      语音框高度()
      语音框字号()
      设语音框高度(200)
      设语音框字号(20)
      步进语音框字号(语音框字号(), 1)
      收语音框高度(语音框高度(), window.innerHeight)
      重置语音面板偏好仅测试()

      expect(本地.写.mock.calls).toEqual([])
      expect(本地.删.mock.calls).toEqual([])
      expect(本地.清.mock.calls).toEqual([])
      expect(会话.写.mock.calls).toEqual([])
      expect(会话.删.mock.calls).toEqual([])
      expect(会话.清.mock.calls).toEqual([])
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)

      // 探针：确认包装确实接在真实 Storage 上，避免「怎么调都是 0 次」的假绿。
      localStorage.setItem("probe", "1")
      sessionStorage.setItem("probe", "1")
      expect(本地.写.mock.calls.length).toBe(1)
      expect(会话.写.mock.calls.length).toBe(1)
    } finally {
      本地.还原()
      会话.还原()
      localStorage.clear()
      sessionStorage.clear()
    }
  })
})
