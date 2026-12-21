/**
 * 回复下方轻量生效提示（027 T010 / C-INJ-7 / FR-041）。
 *
 * 断言纪律：存在性用布尔比较（`#013-12`）；固定文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { MemoryKind } from "./memory-api"
import { APPLY_HINT_COPY } from "./memory-copy"
import {
  APPLY_HINT_PREFERENCE_KEY,
  MemoryApplyHint,
  parseMemoryApplyHints,
  type MemoryApplyHintItem,
  type MemoryApplyHintProps,
} from "./memory-apply-hint"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(props: MemoryApplyHintProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryApplyHint {...props} />, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const 取 = (host: HTMLElement, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

function 延后<T>() {
  let 解!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    解 = resolve
  })
  return { promise, 解 }
}

const 提示 = (overrides: Partial<MemoryApplyHintItem> = {}): MemoryApplyHintItem => ({
  entryId: "pm_applysecret01",
  kind: "preference",
  title: "结论先行",
  shown: true,
  at: "2026-12-21T09:00:00.000Z",
  ...overrides,
})

const 假偏好 = (write: (key: string, value: string) => Promise<boolean>) => ({
  write,
})

describe("MemoryApplyHint 展示（C-INJ-7 / FR-041）", () => {
  test("类别词随类别：偏好 / 铁律 / 行为准则 / 人设 / 习惯", () => {
    const 组: ReadonlyArray<readonly [MemoryKind, string]> = [
      ["preference", "已按你的偏好：结论先行"],
      ["iron_rule", "已按你的铁律：结论先行"],
      ["conduct", "已按你的行为准则：结论先行"],
      ["persona", "已按你的人设：结论先行"],
      ["habit", "已按你的习惯：结论先行"],
    ]
    for (const [kind, 期望] of 组) {
      const host = 挂({ hint: 提示({ kind }) })
      expect(文(取(host, "memory-apply-hint-line"))).toBe(期望)
    }
  })

  test("整行文案与三个动作逐字；不渲染内部 entryId / 时间戳", () => {
    const host = 挂({ hint: 提示() })

    expect(文(取(host, "memory-apply-hint"))).toBe("已按你的偏好：结论先行 · 查看 / 停用 · 不再提示")
    expect(文(取(host, "memory-apply-hint-view"))).toBe("查看")
    expect(文(取(host, "memory-apply-hint-disable"))).toBe("停用")
    expect(文(取(host, "memory-apply-hint-mute"))).toBe("不再提示")

    const 全文 = host.textContent ?? ""
    expect(全文.includes("pm_applysecret01")).toBe(false)
    expect(全文.includes("2026-12-21T09:00:00.000Z")).toBe(false)
  })

  test("偏好 off 不渲染提示，也不发任何请求", () => {
    let 停用次数 = 0
    let 偏好次数 = 0
    const host = 挂({
      hint: 提示(),
      preferenceOff: true,
      api: {
        disableEntry: async () => {
          停用次数 += 1
          return { kind: "ok", value: {} as never }
        },
      },
      preferences: 假偏好(async () => {
        偏好次数 += 1
        return true
      }),
    })

    expect(取(host, "memory-apply-hint") === null).toBe(true)
    expect(停用次数).toBe(0)
    expect(偏好次数).toBe(0)
  })
})

describe("MemoryApplyHint 动作（FR-041）", () => {
  test("查看：只跳转回调，不调停用/偏好接口", () => {
    const 查看: string[] = []
    let 停用次数 = 0
    let 偏好次数 = 0
    const host = 挂({
      hint: 提示({ entryId: "pm_applysecret42" }),
      onView: (entryId) => 查看.push(entryId),
      api: {
        disableEntry: async () => {
          停用次数 += 1
          return { kind: "ok", value: {} as never }
        },
      },
      preferences: 假偏好(async () => {
        偏好次数 += 1
        return true
      }),
    })

    取(host, "memory-apply-hint-view")!.click()

    expect(查看).toEqual(["pm_applysecret42"])
    expect(停用次数).toBe(0)
    expect(偏好次数).toBe(0)
  })

  test("停用：只调一次接口，成功后提示行变为「已停用」", async () => {
    const 闸 = 延后<Awaited<ReturnType<NonNullable<MemoryApplyHintProps["api"]>["disableEntry"]>>>()
    const 调用: string[] = []
    const host = 挂({
      hint: 提示({ entryId: "pm_applysecret07" }),
      api: {
        disableEntry: (entryId) => {
          调用.push(entryId)
          return 闸.promise
        },
      },
    })

    const 停用 = 取(host, "memory-apply-hint-disable") as HTMLButtonElement
    停用.click()
    停用.click()
    await Promise.resolve()
    expect(调用).toEqual(["pm_applysecret07"])

    闸.解({ kind: "ok", value: {} as never })
    await Promise.resolve()
    await Promise.resolve()

    expect(调用).toEqual(["pm_applysecret07"])
    expect(文(取(host, "memory-apply-hint-status"))).toBe("已停用")
    expect(取(host, "memory-apply-hint-disable") === null).toBe(true)
    expect(文(取(host, "memory-apply-hint-line"))).toBe("已按你的偏好：结论先行")
  })

  test("停用失败：显示服务端错误，可重试；抛错有兜底中文", async () => {
    let 次数 = 0
    const host = 挂({
      hint: 提示(),
      api: {
        disableEntry: async () => {
          次数 += 1
          return { kind: "rejected", code: "not_found", error: "条目不存在或已删除" }
        },
      },
    })

    取(host, "memory-apply-hint-disable")!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(次数).toBe(1)
    expect(文(取(host, "memory-apply-hint-error"))).toBe("条目不存在或已删除")
    expect(取(host, "memory-apply-hint-error")!.getAttribute("role")).toBe("alert")
    expect(取(host, "memory-apply-hint-status") === null).toBe(true)
    expect((取(host, "memory-apply-hint-disable") as HTMLButtonElement).disabled).toBe(false)

    const 抛错 = 挂({
      hint: 提示(),
      api: { disableEntry: () => Promise.reject(new Error("boom")) },
    })
    取(抛错, "memory-apply-hint-disable")!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(文(取(抛错, "memory-apply-hint-error"))).toBe("操作失败，请稍后重试")
  })

  test("不再提示：只写一次偏好 personalMemory.applyHint=off，成功后隐藏提示", async () => {
    const 闸 = 延后<boolean>()
    const 调用: Array<readonly [string, string]> = []
    let 关闭次数 = 0
    const host = 挂({
      hint: 提示(),
      onMute: () => {
        关闭次数 += 1
      },
      preferences: 假偏好((key, value) => {
        调用.push([key, value])
        return 闸.promise
      }),
    })

    const 按钮 = 取(host, "memory-apply-hint-mute") as HTMLButtonElement
    按钮.click()
    按钮.click()
    await Promise.resolve()
    expect(调用).toEqual([[APPLY_HINT_PREFERENCE_KEY, "off"]])
    expect(APPLY_HINT_PREFERENCE_KEY).toBe("personalMemory.applyHint")

    闸.解(true)
    await Promise.resolve()
    await Promise.resolve()

    expect(调用).toEqual([["personalMemory.applyHint", "off"]])
    expect(关闭次数).toBe(1)
    expect(取(host, "memory-apply-hint") === null).toBe(true)
  })

  test("省略接口注入缝时不偷建真实客户端、不发网络请求；动作显式失败", async () => {
    const 原fetch = globalThis.fetch
    let fetch次数 = 0
    globalThis.fetch = (async () => {
      fetch次数 += 1
      throw new Error("测试期不应发真实网络")
    }) as unknown as typeof fetch
    try {
      const 无api = 挂({ hint: 提示() })
      取(无api, "memory-apply-hint-disable")!.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(fetch次数).toBe(0)
      expect(文(取(无api, "memory-apply-hint-error"))).toBe("操作失败，请稍后重试")

      const 无偏好 = 挂({ hint: 提示() })
      取(无偏好, "memory-apply-hint-mute")!.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(fetch次数).toBe(0)
      expect(文(取(无偏好, "memory-apply-hint-error"))).toBe("操作失败，请稍后重试")
    } finally {
      globalThis.fetch = 原fetch
    }
  })

  test("不再提示写入失败 / 抛错：显示明确错误，提示行保留", async () => {
    const 失败 = 挂({
      hint: 提示(),
      preferences: 假偏好(async () => false),
    })
    取(失败, "memory-apply-hint-mute")!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(文(取(失败, "memory-apply-hint-error"))).toBe("操作失败，请稍后重试")
    expect(取(失败, "memory-apply-hint") !== null).toBe(true)

    const 抛错 = 挂({
      hint: 提示(),
      preferences: 假偏好(() => Promise.reject(new Error("boom"))),
    })
    取(抛错, "memory-apply-hint-mute")!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(文(取(抛错, "memory-apply-hint-error"))).toBe("操作失败，请稍后重试")
    expect(取(抛错, "memory-apply-hint") !== null).toBe(true)
  })
})

describe("parseMemoryApplyHints 严格解析（C-INJ-7）", () => {
  test("只取 shown=true 且形状合法的条目", () => {
    const 结果 = parseMemoryApplyHints({
      metadata: {
        oh_personal_memory: {
          applyHints: [
            提示({ entryId: "pm_valid000001", kind: "iron_rule", title: "数字必须标注来源" }),
            { ...提示({ entryId: "pm_hidden0001" }), shown: false },
            { ...提示({ entryId: "pm_badkind001" }), kind: "unknown" },
            { entryId: "pm_notitle001", kind: "preference", shown: true, at: "2026-12-21T09:00:00.000Z" },
            "garbage",
          ],
        },
      },
    })

    expect(结果).toEqual([
      {
        entryId: "pm_valid000001",
        kind: "iron_rule",
        title: "数字必须标注来源",
        shown: true,
        at: "2026-12-21T09:00:00.000Z",
      },
    ])
  })

  test("内核写入的 at 毫秒时间戳（number）规范化为 ISO string", () => {
    const 结果 = parseMemoryApplyHints({
      metadata: {
        oh_personal_memory: {
          applyHints: [
            {
              ...提示({ entryId: "pm_number0001", kind: "iron_rule", title: "数字必须标注来源" }),
              at: Date.parse("2026-12-21T09:00:00.000Z"),
            },
          ],
        },
      },
    })

    expect(结果).toEqual([
      {
        entryId: "pm_number0001",
        kind: "iron_rule",
        title: "数字必须标注来源",
        shown: true,
        at: "2026-12-21T09:00:00.000Z",
      },
    ])
  })

  test("缺失或畸形元数据回空数组，不抛错", () => {
    for (const 输入 of [
      null,
      undefined,
      "text",
      {},
      { metadata: null },
      { metadata: { oh_personal_memory: { applyHints: "nope" } } },
      { metadata: { oh_personal_memory: [] } },
    ]) {
      expect(parseMemoryApplyHints(输入)).toEqual([])
    }
  })
})
