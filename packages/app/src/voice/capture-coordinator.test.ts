import { describe, expect, mock, test } from "bun:test"
// @ts-expect-error - solid-js 不随 dist/solid.js 提供独立 d.ts；运行时导出与 solid-js 主入口一致
import * as solidClient from "solid-js/dist/solid.js"
import { createComputed, createRoot } from "solid-js"
import {
  createVoiceCaptureCoordinator,
  voiceCaptureCoordinator,
  type VoiceCaptureCoordinator,
} from "./capture-coordinator"

/**
 * 语音采集协调器（030 T003 / 契约 §3）。
 *
 * ## 这一条真正在测什么
 *
 * 纯状态机：同一时刻只允许一个 owner 持有采集权；他者占用时拒绝且不改状态；错误 owner
 * 释放无操作；释放后可重新获取；同一 owner 重复获取幂等；`activeOwner` 通过 Solid
 * signal 驱动响应式依赖；工厂创建的实例彼此隔离。
 *
 * 不测音频、不测 DOM、不测 getUserMedia（契约明确排除）。
 *
 * ## 为什么把 solid-js 重映射到客户端构建
 *
 * 本文件按单元测试约定跑在 `--conditions=solid` 下；Bun 会按 `node` 条件把 `solid-js`
 * 解析成 `dist/server.js`，那里的 `createSignal` 是普通闭包、不追踪依赖（`LEARNINGS #009-02`）。
 * 生产前端走浏览器条件（`dist/solid.js`），依赖追踪真实存在；这里显式映射到同一客户端
 * 构建，让 `createComputed` 真实观察到 `activeOwner` 的依赖更新，而不是测一个 no-op。
 * 实现本身仍只 `import { createSignal } from "solid-js"`，不为测试改产品出口。
 */
mock.module("solid-js", () => solidClient)

function 新建(): VoiceCaptureCoordinator {
  return createVoiceCaptureCoordinator()
}

describe("唯一 owner", () => {
  test("初始无持有者：activeOwner() === undefined，isBlocked 恒 false", () => {
    const c = 新建()
    expect(c.activeOwner()).toBe(undefined)
    expect(c.isBlocked("doc")).toBe(false)
    expect(c.isBlocked("prompt")).toBe(false)
  })

  test("空闲时 tryAcquire 成功并成为唯一 owner", () => {
    const c = 新建()
    expect(c.tryAcquire("doc")).toBe(true)
    expect(c.activeOwner()).toBe("doc")
    expect(c.isBlocked("doc")).toBe(false)
    expect(c.isBlocked("prompt")).toBe(true)
  })
})

describe("第二方被拒（状态不变）", () => {
  test("被占用时另一 owner 的 tryAcquire 返回 false，原 owner 不变", () => {
    const c = 新建()
    expect(c.tryAcquire("doc")).toBe(true)
    expect(c.tryAcquire("prompt")).toBe(false)
    expect(c.activeOwner()).toBe("doc")
    expect(c.isBlocked("prompt")).toBe(true)
    expect(c.isBlocked("doc")).toBe(false)
  })

  test("多个第三方连续被拒也不改状态", () => {
    const c = 新建()
    expect(c.tryAcquire("doc")).toBe(true)
    expect(c.tryAcquire("prompt")).toBe(false)
    expect(c.tryAcquire("other")).toBe(false)
    expect(c.activeOwner()).toBe("doc")
  })
})

describe("同一 owner 幂等", () => {
  test("同 owner 重复 tryAcquire 仍为 true，状态不变", () => {
    const c = 新建()
    expect(c.tryAcquire("doc")).toBe(true)
    expect(c.tryAcquire("doc")).toBe(true)
    expect(c.activeOwner()).toBe("doc")
  })

  test("同 owner 多次获取后，一次 release 即释放（不会因计数残留）", () => {
    const c = 新建()
    c.tryAcquire("doc")
    c.tryAcquire("doc")
    c.release("doc")
    expect(c.activeOwner()).toBe(undefined)
    expect(c.isBlocked("doc")).toBe(false)
    expect(c.tryAcquire("prompt")).toBe(true)
  })
})

describe("错误 owner 释放无操作", () => {
  test("非当前 owner 的 release 不清掉持有者", () => {
    const c = 新建()
    c.tryAcquire("doc")
    c.release("prompt")
    expect(c.activeOwner()).toBe("doc")
    expect(c.isBlocked("prompt")).toBe(true)
  })

  test("空闲时任何 release 均无操作（不报错、不清空）", () => {
    const c = 新建()
    expect(() => c.release("doc")).not.toThrow()
    expect(c.activeOwner()).toBe(undefined)
  })
})

describe("释放后恢复", () => {
  test("当前 owner release 后回到空闲，可被别人获取", () => {
    const c = 新建()
    expect(c.tryAcquire("doc")).toBe(true)
    c.release("doc")
    expect(c.activeOwner()).toBe(undefined)
    expect(c.isBlocked("doc")).toBe(false)
    expect(c.isBlocked("prompt")).toBe(false)
    expect(c.tryAcquire("prompt")).toBe(true)
    expect(c.activeOwner()).toBe("prompt")
  })

  test("新 owner 可再次释放，回到空闲", () => {
    const c = 新建()
    c.tryAcquire("doc")
    c.release("doc")
    c.tryAcquire("prompt")
    c.release("prompt")
    expect(c.activeOwner()).toBe(undefined)
  })
})

describe("activeOwner 响应式（Solid signal）", () => {
  test("在 createRoot/createComputed 中读取 activeOwner 会被获取/释放驱动", () => {
    const c = 新建()
    const seen: Array<string | undefined> = []
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        seen.push(c.activeOwner())
      })
      return dispose
    })

    expect(seen).toEqual([undefined])

    c.tryAcquire("doc")
    expect(seen).toEqual([undefined, "doc"])

    c.release("doc")
    expect(seen).toEqual([undefined, "doc", undefined])

    c.tryAcquire("prompt")
    expect(seen).toEqual([undefined, "doc", undefined, "prompt"])

    dispose()
  })

  test("被拒的他者 tryAcquire 不触发 activeOwner 依赖重跑", () => {
    const c = 新建()
    c.tryAcquire("doc")
    let runs = 0
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        c.activeOwner()
        runs++
      })
      return dispose
    })
    expect(runs).toBe(1)

    expect(c.tryAcquire("prompt")).toBe(false)
    expect(runs).toBe(1)

    expect(c.tryAcquire("doc")).toBe(true)
    expect(runs).toBe(1)

    dispose()
  })
})

describe("工厂隔离与模块单例", () => {
  test("createVoiceCaptureCoordinator 创建的两个实例互不影响", () => {
    const a = 新建()
    const b = 新建()
    expect(a.tryAcquire("doc")).toBe(true)
    expect(a.activeOwner()).toBe("doc")
    expect(b.activeOwner()).toBe(undefined)
    expect(b.isBlocked("doc")).toBe(false)
    expect(b.tryAcquire("prompt")).toBe(true)
    expect(b.activeOwner()).toBe("prompt")
    expect(a.activeOwner()).toBe("doc")
  })

  test("同一实例获取不影响其它所有者判定", () => {
    const a = 新建()
    const b = 新建()
    expect(a.tryAcquire("doc")).toBe(true)
    expect(a.isBlocked("prompt")).toBe(true)
    expect(b.isBlocked("prompt")).toBe(false)
  })

  test("导出的 voiceCaptureCoordinator 是独立可用单例（初始空闲）", () => {
    expect(voiceCaptureCoordinator).toBeDefined()
    expect(typeof voiceCaptureCoordinator.tryAcquire).toBe("function")
    expect(voiceCaptureCoordinator.activeOwner()).toBe(undefined)
    expect(voiceCaptureCoordinator.tryAcquire("doc")).toBe(true)
    expect(voiceCaptureCoordinator.activeOwner()).toBe("doc")
    voiceCaptureCoordinator.release("doc")
    expect(voiceCaptureCoordinator.activeOwner()).toBe(undefined)
  })
})
