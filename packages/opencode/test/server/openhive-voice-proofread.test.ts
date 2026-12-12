import { describe, expect, test } from "bun:test"
import {
  MAX_EDITS,
  MAX_INPUT_CHARS,
  applyEdits,
  parseEdits,
  proofread,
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

  test(`超过 ${MAX_EDITS} 条 ⇒ undefined（拒绝整篇重写）`, () => {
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

  test("相邻但不重叠的两条编辑都生效（合句就是这种形状）", () => {
    expect(
      applyEdits("加州大学。欧文分校的格洛丽亚马克的研究表明。", [
        { old: "加州大学。欧文分校", new: "加州大学欧文分校" },
        { old: "格洛丽亚马克", new: "格洛丽亚·马克" },
      ]),
    ).toBe("加州大学欧文分校的格洛丽亚·马克的研究表明。")
  })

  test("结果长度变化超过 20% ⇒ 整批拒绝（防重写）", () => {
    const 原文 = "一二三四五六七八九十"
    expect(applyEdits(原文, [{ old: 原文, new: "一二三四五六七八九十".repeat(2) }])).toBeUndefined()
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
