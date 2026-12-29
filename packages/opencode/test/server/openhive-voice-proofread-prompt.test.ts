/**
 * 校对提示词契约（2026-12-26 用户规则）。
 *
 * 模型行为没法在单测里跑（不碰真模型），所以这里钉的是**提示词契约**：
 * 用户要求的 10 条校对规则或编辑清单 JSON 约束被删改，用例立刻红。
 */

import { describe, expect, test } from "bun:test"
import { 系统提示 } from "../../src/server/openhive/voice-proofread"

describe("系统提示：用户 10 条校对规则", () => {
  test("一、断句：不沿用 ASR 标点，按语义重断句并合并残句（含操作步骤与 edit 形状示例）", () => {
    expect(系统提示).toContain("首要任务是按语义重新断句并修正标点")
    expect(系统提示).toContain("不要沿用为句界")
    expect(系统提示).toContain("只当停顿参考")
    expect(系统提示).toContain("按语义重新断句")
    expect(系统提示).toContain("不要强补主语")
    expect(系统提示).toContain("半截话")
    expect(系统提示).toContain("主谓宾")
    expect(系统提示).toContain("一句只保留一个句末标点")
    expect(系统提示).toContain("不要连续标点")
    expect(系统提示).toContain("一条 edit 覆盖整组连续残句")
    expect(系统提示).toContain("我要说的是。这个案子。我们还要再查。")
    expect(系统提示).toContain("我要说的是：这个案子我们还要再查。")
    expect(系统提示).toContain("总起或提示下文")
    expect(系统提示).toContain("冒号")
    expect(系统提示).toContain("录音末尾明显未说完的尾句不要补写")
    expect(系统提示).toContain("保持原样")
  })

  test("二、纠错：上下文纠错 + 明显同音错词直接改 + 疑似听错用〔?原词〕标注存疑", () => {
    expect(系统提示).toContain("浸在治安线上")
    expect(系统提示).toContain("治安战线")
    expect(系统提示).toContain("［?原词］".replace("［", "〔").replace("］", "〕"))
    expect(系统提示).toContain("不要照抄")
    expect(系统提示).toContain("不要瞎猜")
    expect(系统提示).toContain("组织终止也贯穿于日常运营")
    expect(系统提示).toContain("组织宗旨也贯穿于日常运营")
    expect(系统提示).toContain("施主只在压力下")
    expect(系统提示).toContain("使组织在压力下")
    expect(系统提示).toContain("并列列举项之间用顿号")
  })

  test("三、规范化：数字书面习惯、的地得、和/与", () => {
    expect(系统提示).toContain("1天")
    expect(系统提示).toContain("一天")
    expect(系统提示).toContain("更进1步")
    expect(系统提示).toContain("更进一步")
    expect(系统提示).toContain("1次对话")
    expect(系统提示).toContain("一次对话")
    expect(系统提示).toContain("1月")
    expect(系统提示).toContain("1元")
    expect(系统提示).toContain("不改为汉字")
    expect(系统提示).toContain("的/地/得")
    expect(系统提示).toContain("像兄长一样地沟通")
    expect(系统提示).toContain("和/与")
    // 旧口径与新规则冲突，必须移除（不能又要求数字保持阿拉伯写法）。
    expect(系统提示).not.toContain("不得改成汉字数字")
  })

  test("四、保留原意：不要公文腔/加内容/删关键事实，口癖可精简但不改语气", () => {
    expect(系统提示).toContain("公文腔")
    expect(系统提示).toContain("不要增加")
    expect(系统提示).toContain("关键事实")
    expect(系统提示).toContain("口癖")
    expect(系统提示).toContain("不能改变语气")
    expect(系统提示).toContain("我很想和你说的是")
  })

  test("编辑清单与前后文约束仍在：old 逐字唯一、只改待校对文本", () => {
    expect(系统提示).toContain("完整上下文")
    expect(系统提示).toContain("逐字出现且只出现一次")
    expect(系统提示).toContain("【前文】")
    expect(系统提示).toContain('{"edits"')
  })

  test("补充约束：补句不得增字、专名保护、判档、编辑最小化与空格换行保留", () => {
    expect(系统提示).toContain("补句只能靠合并残句、重断句、改标点完成")
    expect(系统提示).toContain("不得增补用户没说过的字词")
    expect(系统提示).toContain("专名保护")
    expect(系统提示).toContain("证件号、电话、编号、引文一律原样保留")
    expect(系统提示).toContain("人名、地名、单位名、项目名以正确写法为准")
    expect(系统提示).toContain("不要只因为不确定是否专名就加〔?原词〕")
    expect(系统提示).toContain("原词通顺合理、只是不熟悉专名时保持原样，不要加〔?原词〕")
    expect(系统提示).toContain("有把握的同音错词直接改")
    expect(系统提示).toContain("只有在原词与上下文明显不通、确实无法从上下文判断正确写法时，才保留听写原词并用〔?原词〕标注")
    expect(系统提示).toContain("原词语义通顺、合理或可能正确时保持原样")
    expect(系统提示).toContain("同一实体出现多种音近写法")
    expect(系统提示).toContain("巴莱")
    expect(系统提示).toContain("怕柯南")
    expect(系统提示).toContain("原文已逐字出现的词表词必须原样保留")
    expect(系统提示).toContain("old 不得重叠或嵌套")
    expect(系统提示).toContain("保留原空格与换行")
    expect(系统提示).toContain("尽量用最少、最小的编辑")
    expect(系统提示).toContain("〔?浸在治安线〕")
    expect(系统提示).toContain("今天下午三点开会。")
    expect(系统提示).toContain("专名词表")
  })

  test("输出前自检：唯一性、互不重叠、无新增事实、断句标点与唯一性处理顺序", () => {
    expect(系统提示).toContain("输出前自检")
    expect(系统提示).toContain("edits 互不重叠")
    expect(系统提示).toContain("无新增事实")
    expect(系统提示).toContain("无半截残句")
    expect(系统提示).toContain("无连续标点")
    expect(系统提示).toContain("先扩展 old 上下文")
    expect(系统提示).toContain("扩展后仍无法唯一定位才放弃该处修改")
    expect(系统提示).not.toContain("若无法满足唯一性则放弃该处修改")
  })
})

describe("系统提示：纠错执行要求（2026-12-28 真实转写漏改）", () => {
  test("必须逐词检查并实际修改明显听写错误，禁止 old/new 相同的无变化 edit 占位", () => {
    expect(系统提示).toContain("逐词检查")
    expect(系统提示).toContain("每条 edit 的 new 必须与 old 不同")
    expect(系统提示).toContain("禁止用无变化 edit 占位")
    expect(系统提示).toContain("确实无需修改才输出")
    expect(系统提示.indexOf("逐词检查")).toBeLessThan(系统提示.indexOf("一、断句与标点"))
  })
})


describe("系统提示：语气词与重复清理（2026-12-29 用户反馈）", () => {
  test("必须删除独立语气词与连续重复语气词，并精简重复口癖", () => {
    expect(系统提示).toContain("语气词")
    expect(系统提示).toContain("嗯、呃、额、哦、噢、喔、唉、哎、诶、啊、呀")
    expect(系统提示).toContain("连续重复语气词")
    expect(系统提示).toContain("啊啊啊啊啊")
    expect(系统提示).toContain("好的好的")
  })
})
