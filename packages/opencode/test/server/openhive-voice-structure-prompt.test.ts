/**
 * 段落排版提示词契约（031 / T008）。
 *
 * 模型行为不能在单测里跑真模型，这里钉的是**提示词契约**：
 * 只允许插段落换行、不得改写/增删非换行字符、保留原有换行、专名词表保护、
 * 只输出 JSON `{"text":"..."}`。规则被删改时用例立刻红（FR-007 / FR-027）。
 */

import { describe, expect, test } from "bun:test"
import { 建段落提示, 段落系统提示 } from "../../src/server/openhive/voice-structure"

describe("段落系统提示契约 [FR-007][FR-027]", () => {
  test("[FR-007] 唯一允许的操作是插入段落换行，不得改动任何非换行字符", () => {
    expect(段落系统提示).toContain("唯一能做的操作是在原文中插入段落分隔符")
    expect(段落系统提示).toContain("只允许在原文的字符之间插入")
    expect(段落系统提示).toContain("不得修改、删除、增加任何非换行字符")
    expect(段落系统提示).toContain("逐字保留")
    expect(段落系统提示).toContain("顺序不变")
  })

  test("[FR-007] 明确禁止改写、润色、纠错、增删内容", () => {
    expect(段落系统提示).toContain("不得改写、润色、纠错")
    expect(段落系统提示).toContain("原文即使有错字或用词不当也原样保留")
    expect(段落系统提示).toContain("不要增加原文没有的内容")
    expect(段落系统提示).toContain("不要下结论")
  })

  test("[FR-007] 保留原文已有换行，只能在其基础上新增", () => {
    expect(段落系统提示).toContain("原文已经有换行")
    expect(段落系统提示).toContain("必须保留原有换行")
    expect(段落系统提示).toContain("只能在此基础上新增换行")
  })

  test("[FR-007] 不得拆开专名/数字/编号，尽量在句末换段", () => {
    expect(段落系统提示).toContain("按语义与话题转换分段")
    expect(段落系统提示).toContain("不要把一个词、数字、日期、证件号、电话号码、编号拆到两段")
    expect(段落系统提示).toContain("尽量在句末标点后换段")
  })

  test("[FR-007] 专名词表只作理解与保护，必须原样保留", () => {
    expect(段落系统提示).toContain("专名词表")
    expect(段落系统提示).toContain("只用于帮助理解语义与确认专名边界")
    expect(段落系统提示).toContain("必须原样逐字保留")
    expect(段落系统提示).toContain("不得改写、拆分或增删")
  })

  test("[FR-007][FR-027] 只输出 JSON {\"text\":\"...\"}，含去换行自检与回退原文", () => {
    expect(段落系统提示).toContain('{"text":"..."}')
    expect(段落系统提示).toContain("只输出一个 JSON 对象")
    expect(段落系统提示).toContain("不要输出 markdown 代码围栏")
    expect(段落系统提示).toContain("不要输出")
    expect(段落系统提示).toContain("解释")
    expect(段落系统提示).toContain("输出前自检")
    expect(段落系统提示).toContain("新增的")
    expect(段落系统提示).toContain("去掉后，必须与原文逐字完全一致")
    expect(段落系统提示).toContain("宁可输出原文")
  })

  test("[FR-007] 提示词要求插入的是换行符并给出示例", () => {
    expect(段落系统提示).toContain("\\n")
    expect(段落系统提示).toContain("今天上午我们开了会。")
    expect(段落系统提示).toContain("现场情况比较复杂。")
    expect(段落系统提示).not.toContain('{"edits"')
  })
})

describe("建段落提示：专名词表上下文 [FR-007]", () => {
  test("没有词表时用户提示就是原文（模型只看到待分段文本）", () => {
    expect(建段落提示("今天开会。明天出发。")).toBe("今天开会。明天出发。")
    expect(建段落提示("今天开会。明天出发。", [])).toBe("今天开会。明天出发。")
    expect(建段落提示("今天开会。明天出发。", ["  "])).toBe("今天开会。明天出发。")
  })

  test("带词表时标明专名词表与待分段文本，并清理空白/去重", () => {
    const 提示 = 建段落提示("今天在欧文分校开会。", [" 欧文分校 ", "", "格洛丽亚", "欧文分校"])
    expect(提示).toContain("专名词表")
    expect(提示).toContain("原样保留")
    expect(提示).toContain("欧文分校")
    expect(提示).toContain("格洛丽亚")
    expect(提示).toContain("待分段文本")
    expect(提示).toContain("今天在欧文分校开会。")
    expect(提示).not.toContain("、、")
    expect(提示.match(/欧文分校/g)?.length).toBe(2) // 词表一次 + 正文一次
  })
})
