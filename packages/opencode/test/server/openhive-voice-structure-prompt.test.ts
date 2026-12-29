/**
 * 段落排版提示词契约（031 / T008）。
 *
 * 模型行为不能在单测里跑真模型，这里钉的是**提示词契约**：
 * 只允许插段落换行、不得改写/增删非换行字符、保留原有换行、专名词表保护、
 * 只输出 JSON `{"text":"..."}`。规则被删改时用例立刻红（FR-007 / FR-027）。
 */

import { describe, expect, test } from "bun:test"
import {
  建整理提示,
  建整理系统提示,
  建段落提示,
  审讯整理规则,
  整理公共规则,
  段落系统提示,
  对话整理规则,
} from "../../src/server/openhive/voice-structure"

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

// ---------------------------------------------------------------------------
// 语音整理提示词契约（031 / T009）
// ---------------------------------------------------------------------------

describe("整理提示词公共规则契约 [FR-011][FR-016][FR-017][FR-019][FR-027][FR-028]", () => {
  test("[FR-019] 受保护内容必须原样保留：数字/日期/金额/账号/电话/证件号/编号/数量/否定/存疑", () => {
    expect(整理公共规则).toContain("数字、日期、金额、账号、电话号码、证件号、编号、数量")
    expect(整理公共规则).toContain("必须原样保留")
    expect(整理公共规则).toContain("不得改写、换算、四舍五入或省略")
    expect(整理公共规则).toContain("否定与确定性表达")
    expect(整理公共规则).toContain("不得删除、增加或反转")
    expect(整理公共规则).toContain("没有")
    expect(整理公共规则).toContain("不确定")
    expect(整理公共规则).toContain("可能")
    expect(整理公共规则).toContain("〔?原词〕")
    expect(整理公共规则).toContain("不得删除或猜改")
    expect(整理公共规则).toContain("人名、地名、单位名")
  })

  test("[FR-017][FR-019] 不得新增来源没有的事实、不得删关键事实、不得下结论", () => {
    expect(整理公共规则).toContain("只依据给出的轮次")
    expect(整理公共规则).toContain("不得增加来源中没有的事实")
    expect(整理公共规则).toContain("人物、地点、时间、金额、关系或结论")
    expect(整理公共规则).toContain("不得删掉关键事实")
    expect(整理公共规则).toContain("不得改变意思")
    expect(整理公共规则).toContain("不得下结论")
  })

  test("[FR-028] 专名词表：来源出现的必须原样保留；不得使用来源没有的词表词项", () => {
    expect(整理公共规则).toContain("专名词表")
    expect(整理公共规则).toContain("必须原样保留")
    expect(整理公共规则).toContain("不得使用来源没有的词表词项")
  })

  test("[FR-016][FR-019][FR-027] sourceTurnIds 必填、存在、去重；只输出 JSON {\"blocks\":[...]}", () => {
    expect(整理公共规则).toContain("sourceTurnIds")
    expect(整理公共规则).toContain("必须填写")
    expect(整理公共规则).toContain("逐字使用轮次 id")
    expect(整理公共规则).toContain("不得编造")
    expect(整理公共规则).toContain("去重")
    expect(整理公共规则).toContain("不得引用不存在的轮次")
    expect(整理公共规则).toContain('{"blocks":[...]}')
    expect(整理公共规则).toContain("只输出一个 JSON 对象")
    expect(整理公共规则).toContain("不要输出 markdown 代码围栏")
    expect(整理公共规则).toContain("不要输出 fallback 块")
    expect(整理公共规则).toContain("空块不输出")
    expect(整理公共规则).toContain('"kind":"qa"')
    expect(整理公共规则).toContain('"kind":"dialogue"')
    expect(整理公共规则).toContain('"kind":"note"')
    expect(整理公共规则).toContain("confirmations")
  })
})

describe("对话整理规则契约 [FR-011][FR-012][FR-027]", () => {
  test("[FR-011] 合并重复确认/口语重复/口癖，保留说话人与关键事实，不强制问答", () => {
    expect(对话整理规则).toContain("对话纪要")
    expect(对话整理规则).toContain("合并重复确认")
    expect(对话整理规则).toContain("口语重复")
    expect(对话整理规则).toContain("口癖")
    expect(对话整理规则).toContain("语气词")
    expect(对话整理规则).toContain("保留说话人")
    expect(对话整理规则).toContain("关键事实")
    expect(对话整理规则).toContain("不强制问答结构")
    expect(对话整理规则).toContain("不得输出 qa 块")
    expect(对话整理规则).toContain("不得改变说话人归属")
    expect(对话整理规则).toContain("必须删除")
    expect(对话整理规则).toContain("嗯")
    expect(对话整理规则).toContain("啊啊啊啊啊")
    expect(对话整理规则).toContain("不得生成来源没有的内容")
  })

  test("[FR-011][FR-027] 对话系统提示 = 公共规则 + 对话规则，且不混入审讯专属规则", () => {
    const 提示 = 建整理系统提示("dialogue")
    expect(提示).toContain(整理公共规则)
    expect(提示).toContain(对话整理规则)
    expect(提示).not.toContain(审讯整理规则)
    expect(提示).toContain('{"blocks":[...]}')
  })
})

describe("审讯整理规则契约 [FR-014][FR-016][FR-017][FR-018][FR-019][FR-027]", () => {
  test("[FR-014][FR-016][FR-019] 按 investigator/suspect 角色生成 qa 块，来源覆盖双方", () => {
    expect(审讯整理规则).toContain("qa 块")
    expect(审讯整理规则).toContain("investigator")
    expect(审讯整理规则).toContain("suspect")
    expect(审讯整理规则).toContain("问题来自侦查员")
    expect(审讯整理规则).toContain("回答来自嫌疑人")
    expect(审讯整理规则).toContain("至少包含一个 investigator")
    expect(审讯整理规则).toContain("至少包含一个 suspect")
    expect(审讯整理规则).toContain("不得自动推断角色")
  })

  test("[FR-017] 合并复述确认但保留「已复述确认」事实与确认关系，不重复堆叠", () => {
    expect(审讯整理规则).toContain("反复确认")
    expect(审讯整理规则).toContain("换说法复述")
    expect(审讯整理规则).toContain("嫌疑人确认")
    expect(审讯整理规则).toContain("已复述确认")
    expect(审讯整理规则).toContain("确认关系")
    expect(审讯整理规则).toContain("confirmations")
    expect(审讯整理规则).toContain("侦查员复述后，嫌疑人确认")
    expect(审讯整理规则).toContain("不重复堆叠原话")
    expect(审讯整理规则).toContain("精简嫌疑人重复回答")
    expect(审讯整理规则).toContain("不要求逐字原文")
  })

  test("[FR-017][FR-018][FR-019] 沉默不得变成回答/备注；不下结论；保留存疑标注与来源", () => {
    expect(审讯整理规则).toContain("沉默")
    expect(审讯整理规则).toContain("不得把沉默")
    expect(审讯整理规则).toContain("整理成回答或 note")
    expect(审讯整理规则).toContain("不得把沉默写成 confirmations")
    expect(审讯整理规则).toContain("不下结论")
    expect(审讯整理规则).toContain("不判断有罪或无罪")
    expect(审讯整理规则).toContain("〔?原词〕")
    expect(审讯整理规则).toContain("sourceTurnIds")
  })

  test("[FR-016][FR-027] 审讯系统提示 = 公共规则 + 审讯规则，且不混入对话专属规则", () => {
    const 提示 = 建整理系统提示("interrogation")
    expect(提示).toContain(整理公共规则)
    expect(提示).toContain(审讯整理规则)
    expect(提示).not.toContain(对话整理规则)
    expect(提示).toContain('{"blocks":[...]}')
  })
})

describe("建整理提示：模式/说话人/轮次/词表上下文 [FR-016][FR-028]", () => {
  const 说话人 = [
    { id: "s1", label: "侦查员甲", role: "investigator" as const, roleLabel: "侦查员甲" },
    { id: "s2", label: "犯罪嫌疑人", role: "suspect" as const, roleLabel: "犯罪嫌疑人" },
  ]
  const 轮次 = [
    { id: "t1", speakerId: "s1", startMs: 0, endMs: 1000, text: "你叫什么名字？" },
    { id: "t2", speakerId: "s2", startMs: 1100, endMs: 2000, text: "我叫张三。" },
  ]

  test("包含模式、说话人 id/label/role/roleLabel、轮次 id/时间/文本", () => {
    const 提示 = 建整理提示({ mode: "interrogation", speakers: 说话人, turns: 轮次 })
    expect(提示).toContain("interrogation")
    expect(提示).toContain("s1")
    expect(提示).toContain("侦查员甲")
    expect(提示).toContain("investigator")
    expect(提示).toContain("roleLabel")
    expect(提示).toContain("[t1]")
    expect(提示).toContain("0-1000ms")
    expect(提示).toContain("你叫什么名字？")
    expect(提示).toContain("[t2]")
    expect(提示).toContain("我叫张三。")
    expect(提示).not.toContain("专名词表")
  })

  test("词表清理空白/去重/去空后进提示；无词表不出现专名词表段", () => {
    const 提示 = 建整理提示({
      mode: "dialogue",
      speakers: 说话人,
      turns: 轮次,
      glossary: [" 张三 ", "", "格洛丽亚", "张三"],
    })
    expect(提示).toContain("dialogue")
    expect(提示).toContain("专名词表")
    expect(提示).toContain("张三")
    expect(提示).toContain("格洛丽亚")
    expect(提示).not.toContain("、、")
    expect(提示.match(/张三/g)?.length).toBe(2) // 词表一次 + t2 文本一次
    expect(建整理提示({ mode: "dialogue", speakers: 说话人, turns: 轮次, glossary: ["  "] })).not.toContain(
      "专名词表",
    )
  })
})
