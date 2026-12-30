import { describe, expect, test } from "bun:test"
import { 切分快捷技能, 切分溢出技能, 技能快捷二簇, 固定快捷技能名 } from "./skill-buttons"

/**
 * 021 · 右栏技能快捷按钮的排序（纯函数）。
 *
 * 规则（spec §2.2）：固定组不参与频次、永远在前；其余按
 * `useCount` 降序 → `lastUsedAt` 降序 → 名称码点升序。没有统计的技能按 0 次。
 */
describe("切分快捷技能", () => {
  const 技能 = (name: string) => ({ name, location: `/w/u/p/.opencode/skill/${name}/SKILL.md` })

  test("专案内勤进固定组，其余按次数降序", () => {
    const 结果 = 切分快捷技能([技能("A"), 技能(固定快捷技能名), 技能("B"), 技能("C")], {
      A: { useCount: 1, lastUsedAt: 10 },
      B: { useCount: 5, lastUsedAt: 1 },
      C: { useCount: 3, lastUsedAt: 1 },
    })
    expect(结果.固定.map((条) => 条.name)).toEqual([固定快捷技能名])
    expect(结果.其余.map((条) => 条.name)).toEqual(["B", "C", "A"])
  })

  test("次数相同按最近使用时间降序；都没用过按名称升序", () => {
    const 结果 = 切分快捷技能([技能("B"), 技能("A"), 技能("C")], {
      A: { useCount: 2, lastUsedAt: 10 },
      B: { useCount: 2, lastUsedAt: 20 },
    })
    expect(结果.其余.map((条) => 条.name)).toEqual(["B", "A", "C"])
  })

  /**
   * 并列分支必须真被执行到：次数、时间都相同的一对，才走到「名称码元升序」。
   * 旧用例里没有任何一对并列 ⇒ 把这一段改成 `return 0` 仍然全绿（假绿）。
   */
  test("次数与最近使用时间都相同 → 名称码元升序", () => {
    const 统计 = {
      甲: { useCount: 1, lastUsedAt: 10 },
      乙: { useCount: 1, lastUsedAt: 10 },
      A: { useCount: 1, lastUsedAt: 10 },
      B: { useCount: 1, lastUsedAt: 10 },
    }
    const 结果 = 切分快捷技能([技能("乙"), 技能("甲"), 技能("B"), 技能("A")], 统计)
    // 'A'(65) < 'B'(66) < '乙'(0x4E59) < '甲'(0x7532)
    expect(结果.其余.map((条) => 条.name)).toEqual(["A", "B", "乙", "甲"])
  })

  test("都没用过（0 次、无时间）也按名称升序", () => {
    const 结果 = 切分快捷技能([技能("B"), 技能("A")], {})
    expect(结果.其余.map((条) => 条.name)).toEqual(["A", "B"])
  })

  /** `#002-06` 的伴生规则：统计只认自有键，继承来的同名值不算「用过」。 */
  test("只认统计表的自有键，继承来的同名值不参与排序", () => {
    // 原型上挂 Z（不是自有键）：`Object.create` 的返回是 any，先落到有类型的变量上，
    // 不写 `as`（`no-unsafe-type-assertion`）。
    const 统计: Record<string, { useCount: number; lastUsedAt: number }> = Object.create({
      Z: { useCount: 100, lastUsedAt: 1 },
    })
    const 结果 = 切分快捷技能([技能("Z"), 技能("A")], 统计)
    expect(结果.其余.map((条) => 条.name)).toEqual(["A", "Z"])
  })

  test("固定组不被频次越过：其它技能次数再高也排在它后面", () => {
    const 结果 = 切分快捷技能([技能("A"), 技能(固定快捷技能名)], {
      A: { useCount: 999, lastUsedAt: 1 },
    })
    expect(结果.固定.map((条) => 条.name)).toEqual([固定快捷技能名])
    expect(结果.其余.map((条) => 条.name)).toEqual(["A"])
  })

  test("同名去重，保留首次出现的那条", () => {
    const 甲 = { ...技能("A"), 说明: "first" }
    const 乙 = { ...技能("A"), 说明: "second" }
    const 结果 = 切分快捷技能([甲, 乙], {})
    expect(结果.其余).toHaveLength(1)
    expect(结果.其余[0]?.说明).toBe("first")
  })

  test("不修改入参数组", () => {
    const 入参 = [技能("B"), 技能("A")]
    const 前 = 入参.map((条) => 条.name)
    切分快捷技能(入参, { A: { useCount: 9, lastUsedAt: 1 } })
    expect(入参.map((条) => 条.name)).toEqual(前)
  })

  test("空清单：两组都是空数组", () => {
    expect(切分快捷技能([], {})).toEqual({ 固定: [], 其余: [] })
  })
})

/**
 * 右栏 memo 的派生入口（I4）。`skills()` 的三态 —— `undefined` / 空 / 有内容 —— 决定
 * 「不画按钮」「没有按钮」「画哪些」，不能拿空清单冒充「这次没读到」（`#002-02`）。
 */
describe("技能快捷二簇", () => {
  const 技能 = (name: string) => ({ name })

  test("没传 enablement ⇒ undefined（不画按钮）", () => {
    expect(技能快捷二簇(undefined)).toBeUndefined()
  })

  test("skills() 没读到（undefined）⇒ undefined，不拿空清单冒充", () => {
    const 状态 = { skills: () => undefined, usage: () => ({}) }
    expect(技能快捷二簇(状态)).toBeUndefined()
  })

  test("skills() 是空数组 ⇒ 两组都空（已启用清单真的为空）", () => {
    const 状态 = { skills: (): { name: string }[] => [], usage: () => ({}) }
    expect(技能快捷二簇(状态)).toEqual({ 固定: [], 其余: [] })
  })

  test("技能出现 / 消失跟着 skills() 走；排序跟着 usage() 走", () => {
    let 清单: { name: string }[] = [技能("A"), 技能("B")]
    let 统计: Record<string, { useCount: number; lastUsedAt: number }> = {}
    const 状态 = { skills: () => 清单, usage: () => 统计 }

    expect(技能快捷二簇(状态)?.其余.map((条) => 条.name)).toEqual(["A", "B"])

    // 用一次 B ⇒ B 前移；清单里新增 C ⇒ C 出现。
    统计 = { B: { useCount: 1, lastUsedAt: 1 } }
    清单 = [...清单, 技能("C")]
    expect(技能快捷二簇(状态)?.其余.map((条) => 条.name)).toEqual(["B", "A", "C"])

    // 停用到一条都不剩 ⇒ 两组都空（按钮消失）。
    清单 = []
    expect(技能快捷二簇(状态)).toEqual({ 固定: [], 其余: [] })
  })

  test("专案内勤在清单里时进固定组", () => {
    const 状态 = {
      skills: () => [技能("A"), 技能(固定快捷技能名)],
      usage: () => ({ A: { useCount: 9, lastUsedAt: 9 } }),
    }
    const 结果 = 技能快捷二簇(状态)
    expect(结果?.固定.map((条) => 条.name)).toEqual([固定快捷技能名])
    expect(结果?.其余.map((条) => 条.name)).toEqual(["A"])
  })
})

/**
 * 技能横排溢出切分：左边放得下就横排，放不下的进「更多」。
 * 可用宽非正/非有限 = 还没量到 ⇒ 先全显示（与 center/tab-overflow.ts 同一口径）。
 */
describe("切分溢出技能", () => {
  const 技能们 = [{ name: "A" }, { name: "B" }, { name: "C" }]
  const 取宽 = () => 60

  test("全部放得下且无常用卡片 ⇒ 全部可见、不需要「更多」", () => {
    const 结果 = 切分溢出技能(技能们, 300, 取宽, 40, 4, false)
    expect(结果.可见.map((条) => 条.name)).toEqual(["A", "B", "C"])
    expect(结果.收进).toEqual([])
    expect(结果.需更多).toBe(false)
  })

  test("放不下时预留「更多」按钮宽，前缀留左侧、后缀进「更多」", () => {
    // 可用 150 - 更多 40 - 间距 4 = 预算 106 ⇒ 只放得下第一项 60
    const 结果 = 切分溢出技能(技能们, 150, 取宽, 40, 4, false)
    expect(结果.可见.map((条) => 条.name)).toEqual(["A"])
    expect(结果.收进.map((条) => 条.name)).toEqual(["B", "C"])
    expect(结果.需更多).toBe(true)
  })

  test("有常用卡片要收进「更多」时，即使技能全放得下也保留按钮", () => {
    const 结果 = 切分溢出技能(技能们, 300, 取宽, 40, 4, true)
    expect(结果.可见.map((条) => 条.name)).toEqual(["A", "B", "C"])
    expect(结果.需更多).toBe(true)
  })

  test("还没量到宽度（0 / Infinity）⇒ 不凭空藏技能", () => {
    const 零宽 = 切分溢出技能(技能们, 0, 取宽, 40, 4, false)
    expect(零宽.可见.map((条) => 条.name)).toEqual(["A", "B", "C"])
    expect(零宽.需更多).toBe(false)
    const 无限 = 切分溢出技能(技能们, Number.POSITIVE_INFINITY, 取宽, 40, 4, false)
    expect(无限.可见).toHaveLength(3)
  })

  test("空技能列表：需更多只跟常用卡片走", () => {
    expect(切分溢出技能([], 100, 取宽, 40, 4, false).需更多).toBe(false)
    expect(切分溢出技能([], 100, 取宽, 40, 4, true).需更多).toBe(true)
  })
})
