import { describe, expect, test } from "bun:test"
import {
  全文校对字数上限,
  分段上下文长度,
  分段并发上限,
  分段字数上限,
  定位分段,
  拆分校对分段,
  type 已应用分段,
} from "./voice-proofread-chunks"

/**
 * 长语音草稿的分段校对规划（FR-009 / FR-011）。
 *
 * 纯函数：只负责「怎么切、上下文怎么给、用户改过之后旧结果落到哪」，
 * 不碰 store / 控制器 / 网络。断言全是可观察的分段数据与位置结果。
 */

describe("分段校对常量", () => {
  test("短文本阈值 600、单段上限 500、并发 3、上下文 120", () => {
    expect(全文校对字数上限).toBe(600)
    expect(分段字数上限).toBe(500)
    expect(分段并发上限).toBe(3)
    expect(分段上下文长度).toBe(120)
  })
})

describe("拆分校对分段", () => {
  test("空 / 仅空白文本不分段", () => {
    expect(拆分校对分段("")).toEqual([])
    expect(拆分校对分段(" \n\t ")).toEqual([])
  })

  test("短文本只有一段：source 等于原文、无上下文", () => {
    const 文本 = "今天天气很好。"
    expect(拆分校对分段(文本)).toEqual([
      { start: 0, end: 文本.length, source: 文本, contextBefore: "", contextAfter: "" },
    ])
  })

  test("长文本按句子边界切分，每段不超过上限，段首尾连续覆盖原文", () => {
    const 文本 = "甲".repeat(200) + "。" + "乙".repeat(200) + "。" + "丙".repeat(200) + "。" + "丁".repeat(200) + "。"
    const 分段们 = 拆分校对分段(文本)
    expect(分段们.length).toBeGreaterThan(1)
    for (const 段 of 分段们) {
      expect(段.source.length).toBeLessThanOrEqual(分段字数上限)
      expect(段.source.trim()).not.toBe("")
      expect(段.source).toBe(文本.slice(段.start, 段.end))
    }
    for (let i = 0; i < 分段们.length; i++) {
      if (i === 0) expect(分段们[i]!.start).toBe(0)
      else expect(分段们[i]!.start).toBe(分段们[i - 1]!.end)
    }
    expect(分段们.at(-1)!.end).toBe(文本.length)
    expect(分段们.map((段) => 段.source).join("")).toBe(文本)
    // 非末段在句号后切，不把一句话切成两半。
    for (const 段 of 分段们.slice(0, -1)) {
      expect(/[。！？!?；;]$/.test(段.source)).toBe(true)
    }
  })

  test("优先在段落换行处切分", () => {
    const 文本 = "甲".repeat(300) + "\n" + "乙".repeat(300) + "\n" + "丙".repeat(100)
    const 分段们 = 拆分校对分段(文本)
    expect(分段们.length).toBe(2)
    expect(分段们[0]!.end).toBe(301)
    expect(分段们[0]!.source.endsWith("\n")).toBe(true)
  })

  test("没有标点时按上限硬切；超长文本连续覆盖", () => {
    const 文本 = "字".repeat(1200)
    const 分段们 = 拆分校对分段(文本)
    expect(分段们.map((段) => 段.source.length)).toEqual([500, 500, 200])
    expect(分段们.map((段) => 段.source).join("")).toBe(文本)
    expect(分段们.at(-1)!.end).toBe(文本.length)
  })

  test("硬切不把代理对（emoji）劈成两半", () => {
    const 文本 = "a" + "😀".repeat(260)
    const 分段们 = 拆分校对分段(文本)
    for (const 段 of 分段们) {
      const 末 = 段.source.charCodeAt(段.source.length - 1)
      expect(末 >= 0xd800 && 末 <= 0xdbff).toBe(false)
      expect(段.source.length).toBeLessThanOrEqual(分段字数上限)
    }
    expect(分段们.map((段) => 段.source).join("")).toBe(文本)
  })

  test("每段带前后文（各最多 120 字），上下文来自原文且不进入 source", () => {
    const 文本 = "甲".repeat(300) + "。" + "乙".repeat(300) + "。" + "丙".repeat(300) + "。"
    const 分段们 = 拆分校对分段(文本)
    expect(分段们.length).toBeGreaterThan(1)
    expect(分段们[0]!.contextBefore).toBe("")
    expect(分段们[0]!.contextAfter.length).toBeLessThanOrEqual(分段上下文长度)
    expect(分段们[0]!.contextAfter).toBe(文本.slice(分段们[0]!.end, 分段们[0]!.end + 分段上下文长度))
    const 中 = 分段们[1]!
    expect(中.contextBefore).toBe(文本.slice(Math.max(0, 中.start - 分段上下文长度), 中.start))
    expect(中.contextBefore.length).toBeLessThanOrEqual(分段上下文长度)
    expect(中.contextAfter).toBe(文本.slice(中.end, 中.end + 分段上下文长度))
    expect(中.source).toBe(文本.slice(中.start, 中.end))
  })
})

describe("定位分段：用户编辑后把旧结果落回正确位置", () => {
  const 无编辑: readonly 已应用分段[] = []

  test("原文未变：落在原起点", () => {
    const 文本 = "第一段。第二段。"
    expect(定位分段(文本, "第二段。", 4, 无编辑)).toBe(4)
  })

  test("前面的分段已替换并改变长度：按累计偏移落在原位置", () => {
    const 已应用: 已应用分段[] = [{ start: 0, end: 4, 新长度: 7 }]
    const 文本 = "第一段啊啊啊。第二段。"
    expect(定位分段(文本, "第二段。", 4, 已应用)).toBe(7)
  })

  test("偏移对不上但片段在全文唯一出现：按唯一出现位置落", () => {
    expect(定位分段("用户在前面加了字第二段。", "第二段。", 4, 无编辑)).toBe(8)
  })

  test("片段在全文出现多次且偏移对不上 ⇒ 放弃（不猜改哪一处）", () => {
    expect(定位分段("第二段。中间。第二段。", "第二段。", 99, 无编辑)).toBeUndefined()
  })

  test("片段已被用户改掉 ⇒ 放弃", () => {
    expect(定位分段("用户改掉了这一段。", "第二段。", 4, 无编辑)).toBeUndefined()
  })
})
