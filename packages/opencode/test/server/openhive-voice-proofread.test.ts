import { describe, expect, test } from "bun:test"
import {
  MAX_EDITS,
  MAX_INPUT_CHARS,
  applyEdits,
  parseEdits,
  proofread,
  清理语气词,
  整理专名词表,
  type Edit,
} from "../../src/server/openhive/voice-proofread"

/**
 * 语音定稿 LLM 校对的纯逻辑（025 扩展，2026-12-13）。
 *
 * 这里只钉三件**会悄悄改坏用户文字**的事：
 * 1. 模型输出不是编辑清单（重写全文、夹解释、缺字段）⇒ 一个字都不落；
 * 2. 编辑的 `old` 在原文里不唯一 / 两处编辑重叠 / 找不到 ⇒ 整批拒绝；
 * 3. 模型调用失败、超时、返回垃圾 ⇒ 原样保留（fail-open）。
 *
 * 真模型调用在路由那一层，这里全部用假 `call`（外部依赖）。
 */

const 文本 = "现代工作的特点是肌肤持续不断的上下文切换。"

describe("parseEdits：只认编辑清单", () => {
  test("干净的 JSON 解析出 old/new", () => {
    expect(parseEdits('{"edits":[{"old":"肌肤","new":"几乎"}]}')).toEqual([{ old: "肌肤", new: "几乎" }])
  })

  test("代码围栏与前后解释里夹着的 JSON 仍能取出", () => {
    const 输出 = '校对结果如下：\n```json\n{"edits":[{"old":"肌肤","new":"几乎"}]}\n```\n以上。'
    expect(parseEdits(输出)).toEqual([{ old: "肌肤", new: "几乎" }])
  })

  test("空清单是合法的（模型认为无需改动）", () => {
    expect(parseEdits('{"edits":[]}')).toEqual([])
  })

  test("不是 JSON / 缺 edits / edits 不是数组 ⇒ undefined", () => {
    expect(parseEdits("我认为这句话没问题。")).toBeUndefined()
    expect(parseEdits("{}")).toBeUndefined()
    expect(parseEdits('{"edits":"肌肤→几乎"}')).toBeUndefined()
  })

  test("单条编辑缺 old 或 new、类型不对 ⇒ undefined", () => {
    expect(parseEdits('{"edits":[{"new":"几乎"}]}')).toBeUndefined()
    expect(parseEdits('{"edits":[{"old":"肌肤"}]}')).toBeUndefined()
    expect(parseEdits('{"edits":[{"old":1,"new":"几乎"}]}')).toBeUndefined()
  })

  test("old 是空串 ⇒ undefined（空串匹配任何位置，等于允许乱插）", () => {
    expect(parseEdits('{"edits":[{"old":"","new":"几乎"}]}')).toBeUndefined()
  })

  test(`超过 ${MAX_EDITS} 条 ⇒ undefined（拒绝整篇重写）；上限足够容纳 500 字分段的全面断句与纠错`, () => {
    expect(MAX_EDITS).toBeGreaterThanOrEqual(60)
    const 编辑: Edit[] = Array.from({ length: MAX_EDITS + 1 }, (_, i) => ({ old: `词${i}`, new: `替${i}` }))
    expect(parseEdits(JSON.stringify({ edits: 编辑 }))).toBeUndefined()
  })
})

describe("applyEdits：编辑必须唯一、互不重叠、幅度受限", () => {
  test("唯一出现的 old 被替换", () => {
    expect(applyEdits(文本, [{ old: "肌肤", new: "几乎" }])).toBe("现代工作的特点是几乎持续不断的上下文切换。")
  })

  test("old 在原文里出现两次 ⇒ 整批拒绝（不知道改哪一处）", () => {
    expect(applyEdits("肌肤肌肤", [{ old: "肌肤", new: "几乎" }])).toBeUndefined()
  })

  test("old 找不到 ⇒ 整批拒绝", () => {
    expect(applyEdits(文本, [{ old: "生产力和认知", new: "生产力和认知能量" }])).toBeUndefined()
  })

  test("两条编辑的范围重叠 ⇒ 整批拒绝", () => {
    // 原文 5 字、两条替换各 2 字 ⇒ 结果 4 字，只差 20%（不触发长度护栏）。
    // 故意让长度护栏「够不着」：否则删掉重叠护栏这条用例仍然绿（`LEARNINGS #005-18` 假绿）。
    expect(
      applyEdits("abcde", [
        { old: "abcd", new: "XY" },
        { old: "bcde", new: "ZW" },
      ]),
    ).toBeUndefined()
  })

  test("提示词示例里的整组断句编辑可以直接通过护栏落地", () => {
    const 原文 = "我要说的是。这个案子。我们还要再查。而且。证据也不完整。"
    const 结果 = applyEdits(原文, [
      { old: "我要说的是。这个案子。我们还要再查。", new: "我要说的是：这个案子我们还要再查。" },
      { old: "而且。证据也不完整。", new: "而且证据也不完整。" },
    ])
    expect(结果).toBe("我要说的是：这个案子我们还要再查。而且证据也不完整。")
  })

  test("嵌套的两条编辑 ⇒ 整批拒绝（不只拒绝部分重叠，嵌套也不行）", () => {
    expect(
      applyEdits("abcdef", [
        { old: "abcdef", new: "X" },
        { old: "bc", new: "Y" },
      ]),
    ).toBeUndefined()
  })

  test("相邻但不重叠的两条编辑都生效（合句就是这种形状）", () => {
    expect(
      applyEdits("加州大学。欧文分校的格洛丽亚马克的研究表明。", [
        { old: "加州大学。欧文分校", new: "加州大学欧文分校" },
        { old: "格洛丽亚马克", new: "格洛丽亚·马克" },
      ]),
    ).toBe("加州大学欧文分校的格洛丽亚·马克的研究表明。")
  })

  test("扩写超过 20% ⇒ 整批拒绝（防重写）", () => {
    const 原文 = "一二三四五六七八九十"
    expect(applyEdits(原文, [{ old: 原文, new: "一二三四五六七八九十".repeat(2) }])).toBeUndefined()
  })

  test("短轮次精简口癖/重复超过 20% 仍落地（15→11 字，缩短 27%）", () => {
    const 原文 = "是那个王伟的。呃，那个那个吗？"
    expect(applyEdits(原文, [{ old: 原文, new: "是那个王伟的，那个吗？" }])).toBe("是那个王伟的，那个吗？")
  })

  test("较长轮次精简 24% 仍落地（62→47 字，与真实转写同比例）", () => {
    const 原文 = "甲".repeat(62)
    const 新文 = "甲".repeat(47)
    expect(applyEdits(原文, [{ old: 原文, new: 新文 }])).toBe(新文)
  })

  test("长文本大段缩写仍被拒绝（200→140 字，缩短 30%）", () => {
    const 原文 = "甲".repeat(200)
    expect(applyEdits(原文, [{ old: 原文, new: "甲".repeat(140) }])).toBeUndefined()
  })

  test("空编辑清单 ⇒ 原文不变（不是 undefined）", () => {
    expect(applyEdits(文本, [])).toBe(文本)
  })
})

describe("proofread：任何异常都 fail-open", () => {
  test("成功：把模型给的编辑落到原文上", async () => {
    const 结果 = await proofread({
      text: 文本,
      call: async () => '{"edits":[{"old":"肌肤","new":"几乎"}]}',
    })
    expect(结果).toEqual({ text: "现代工作的特点是几乎持续不断的上下文切换。", corrected: true })
  })

  test("模型抛错 ⇒ 原文、corrected=false", async () => {
    const 结果 = await proofread({
      text: 文本,
      call: async () => {
        throw new Error("ECONNRESET")
      },
    })
    expect(结果).toEqual({ text: 文本, corrected: false })
  })

  test("模型返回无法解析的文字 ⇒ 原文、corrected=false", async () => {
    const 结果 = await proofread({ text: 文本, call: async () => "这句话我改好了：现代工作……" })
    expect(结果).toEqual({ text: 文本, corrected: false })
  })

  test("编辑落不下去（old 不在原文）⇒ 原文、corrected=false", async () => {
    const 结果 = await proofread({
      text: 文本,
      call: async () => '{"edits":[{"old":"不存在的词","new":"替换"}]}',
    })
    expect(结果).toEqual({ text: 文本, corrected: false })
  })

  test("空清单 ⇒ 原文、corrected=false（没有改动不算校对过）", async () => {
    const 结果 = await proofread({ text: 文本, call: async () => '{"edits":[]}' })
    expect(结果).toEqual({ text: 文本, corrected: false })
  })

  test("真实短轮次的口癖精简（15→11 字，缩短 27%）不被整体拒绝", async () => {
    const 原文 = "是那个王伟的。呃，那个那个吗？"
    const 结果 = await proofread({
      text: 原文,
      call: async () => JSON.stringify({ edits: [{ old: 原文, new: "是那个王伟的，那个吗？" }] }),
    })
    expect(结果).toEqual({ text: "是那个王伟的，那个吗？", corrected: true })
  })

  test("把原文逐字交给模型（用户提示就是原文）", async () => {
    let 收到的用户提示 = ""
    await proofread({
      text: 文本,
      call: async (input) => {
        收到的用户提示 = input.prompt
        return '{"edits":[]}'
      },
    })
    expect(收到的用户提示).toBe(文本)
  })

  test("分段校对带前后文：提示里标明上下文与待校对文本，编辑只落目标文本", async () => {
    let 收到的用户提示 = ""
    const 结果 = await proofread({
      text: "肌肤持续不断。",
      contextBefore: "这是前面的句子。",
      contextAfter: "这是后面的句子。",
      call: async (input) => {
        收到的用户提示 = input.prompt
        return '{"edits":[{"old":"肌肤","new":"几乎"}]}'
      },
    })
    expect(结果).toEqual({ text: "几乎持续不断。", corrected: true })
    expect(收到的用户提示).toContain("这是前面的句子。")
    expect(收到的用户提示).toContain("这是后面的句子。")
    expect(收到的用户提示).toContain("待校对文本")
    expect(收到的用户提示).toContain("肌肤持续不断。")
  })

  test("整理专名词表：请求与环境合并、trim、去空去重、最多 200 项", () => {
    expect(整理专名词表([" 欧文分校 ", "", "格洛丽亚"], "甲，乙\n欧文分校")).toEqual([
      "欧文分校",
      "格洛丽亚",
      "甲",
      "乙",
    ])
    expect(整理专名词表(Array.from({ length: 250 }, (_, i) => `词${i}`)).length).toBe(200)
  })

  test("注入专名词表：提示含词表与保护说明，旧调用不传时提示仍只是原文", async () => {
    let 提示 = ""
    const 结果 = await proofread({
      text: "会议在欧文分校召开。",
      glossary: ["欧文分校", " 格洛丽亚 ", "", "欧文分校"],
      call: async (input) => {
        提示 = input.prompt
        return '{"edits":[]}'
      },
    })
    expect(结果).toEqual({ text: "会议在欧文分校召开。", corrected: false })
    expect(提示).toContain("专名词表")
    expect(提示).toContain("欧文分校")
    expect(提示).toContain("格洛丽亚")
    expect(提示).toContain("最接近的词表写法")
    expect(提示).not.toContain("、、")
  })

  test("允许用〔?原词〕存疑标注：标注多出的字符不计入扩写幅度", async () => {
    const 原文 = "这是浸在治安线。"
    const 结果 = await proofread({
      text: 原文,
      call: async () => '{"edits":[{"old":"浸在治安线","new":"〔?浸在治安线〕"}]}',
    })
    expect(结果).toEqual({ text: "这是〔?浸在治安线〕。", corrected: true })
  })

  test("带上下文但模型编辑改了前文 ⇒ 落不到目标文本，整批拒绝保留原文", async () => {
    const 结果 = await proofread({
      text: "肌肤持续不断。",
      contextBefore: "这是前面的句子。",
      call: async () => '{"edits":[{"old":"这是前面的句子。","new":"改前文"}]}',
    })
    expect(结果).toEqual({ text: "肌肤持续不断。", corrected: false })
  })

  test("空文本 / 超长文本不调模型", async () => {
    let 调用次数 = 0
    const call = async () => {
      调用次数++
      return '{"edits":[]}'
    }
    expect(await proofread({ text: "   ", call })).toEqual({ text: "   ", corrected: false })
    const 超长 = "字".repeat(MAX_INPUT_CHARS + 1)
    expect(await proofread({ text: 超长, call })).toEqual({ text: 超长, corrected: false })
    expect(调用次数).toBe(0)
  })
})

describe("数字 1 后接量词：确定性兜底为汉字一", () => {
  test("模型漏改时也把常见量词前的 1 规范成一（含示例与第1次/1天）", async () => {
    const 原文 = "更进1步，在与麦肯锡的1次对话中，我们讨论了1个方案、第1次尝试、1位专家、1天的工作、1小时和1公里。"
    const 结果 = await proofread({ text: 原文, call: async () => '{"edits":[]}' })
    expect(结果).toEqual({
      text: "更进一步，在与麦肯锡的一次对话中，我们讨论了一个方案、第一次尝试、一位专家、一天的工作、一小时和一公里。",
      corrected: true,
    })
  })

  test("日期/时间点/金额/编号、多位数字与小数保持原样", async () => {
    const 原文 = "1月1日1点，金额1元、1角、1分，编号1号，10次、11次、21次、1.5次，都不能改。"
    const 结果 = await proofread({ text: 原文, call: async () => '{"edits":[]}' })
    expect(结果).toEqual({ text: 原文, corrected: false })
  })

  test("模型已有编辑与确定性兜底叠加，二者都落地", async () => {
    const 结果 = await proofread({
      text: "肌肤问题上更进1步。",
      call: async () => '{"edits":[{"old":"肌肤","new":"几乎"}]}',
    })
    expect(结果).toEqual({ text: "几乎问题上更进一步。", corrected: true })
  })

  test("模型返回无效内容时仍 fail-open，不在失败路径改字", async () => {
    const 原文 = "更进1步。"
    const 结果 = await proofread({ text: 原文, call: async () => "这句话我改好了：更进一步。" })
    expect(结果).toEqual({ text: 原文, corrected: false })
  })

  test("模型已自行改为汉字一时幂等", async () => {
    const 结果 = await proofread({
      text: "更进1步。",
      call: async () => '{"edits":[{"old":"1步","new":"一步"}]}',
    })
    expect(结果).toEqual({ text: "更进一步。", corrected: true })
  })
})


describe("清理语气词（2026-12-29 真实转写残留）", () => {
  test("删除独立/连续重复语气词并清理标点，不改实义内容与金额类词", () => {
    expect(清理语气词("呃，沙市沙市1个民房起火。")).toBe("沙市沙市1个民房起火。")
    expect(清理语气词("嗯，原那个杂物啊，原因暂时还搞不清。")).toBe("原那个杂物，原因暂时还搞不清。")
    expect(清理语气词("哦，好的好的，啊啊啊啊啊。")).toBe("好的好的。")
    expect(清理语气词("啊哎哎。")).toBe("")
    expect(清理语气词("哪里又发生了火灾啊？")).toBe("哪里又发生了火灾？")
    expect(清理语气词("金额是一百元。")).toBe("金额是一百元。")
    expect(清理语气词("名额有限，额，先到先得。")).toBe("名额有限，先到先得。")
    expect(清理语气词("交警啊、消防啊呃，他们都到场了。")).toBe("交警、消防，他们都到场了。")
    expect(清理语气词("没有语气词的一句话。")).toBe("没有语气词的一句话。")
  })

  test("proofread 落地模型 edits 后再做确定性语气词清理；全语气词句子返回空文本并标 corrected", async () => {
    const 带语气 = await proofread({
      text: "呃，沙市沙市1个民房起火。",
      call: async () => '{"edits":[{"old":"1个","new":"一个"}]}',
    })
    expect(带语气).toEqual({ text: "沙市沙市一个民房起火。", corrected: true })
    const 空句 = await proofread({
      text: "嗯，啊啊啊啊啊。",
      call: async () => '{"edits":[]}',
    })
    expect(空句).toEqual({ text: "", corrected: true })
  })
})
