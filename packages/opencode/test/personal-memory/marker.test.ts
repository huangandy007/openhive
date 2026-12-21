import { describe, expect, test } from "bun:test"
import { ENV } from "../../src/personal-memory/constants"
import {
  APPLY_HINT_MARKER_MAX_IDS,
  APPLY_HINT_PREFERENCE_KEY,
  filterApplyHints,
  localDateStamp,
  stripApplyHintMarker,
} from "../../src/personal-memory/marker"

const ID1 = "pm_aaaaaaaaaaaa"
const ID2 = "pm_bbbbbbbbbbbb"
const ID3 = "pm_cccccccccccc"
const ID4 = "pm_dddddddddddd"
const ID5 = "pm_eeeeeeeeeeee"
const ID6 = "pm_ffffffffffff"

describe("C-INJ-7 stripApplyHintMarker 尾部标记解析与剥离", () => {
  test("C-INJ-7 文末标记被剥离并返回 id；容忍其后空白/换行", () => {
    const single = stripApplyHintMarker(`这是回复正文。\n<!--oh-pm:used=${ID1}-->`)
    expect(single.matched).toBe(true)
    expect(single.text).toBe("这是回复正文。")
    expect(single.ids).toEqual([ID1])

    const trailing = stripApplyHintMarker(`这是回复正文。\n<!--oh-pm:used=${ID1},${ID2}--> \n\t\n`)
    expect(trailing.matched).toBe(true)
    expect(trailing.text).toBe("这是回复正文。")
    expect(trailing.ids).toEqual([ID1, ID2])

    const onlyMarker = stripApplyHintMarker(`<!--oh-pm:used=${ID1}-->`)
    expect(onlyMarker.matched).toBe(true)
    expect(onlyMarker.text).toBe("")
    expect(onlyMarker.ids).toEqual([ID1])
  })

  test("C-INJ-7 非文末标记不匹配、不剥离、不返回 id", () => {
    const middle = `前缀<!--oh-pm:used=${ID1}-->后缀`
    const result = stripApplyHintMarker(middle)
    expect(result.matched).toBe(false)
    expect(result.text).toBe(middle)
    expect(result.ids).toEqual([])

    const followedByText = `前缀<!--oh-pm:used=${ID1}-->\n还有一行`
    const second = stripApplyHintMarker(followedByText)
    expect(second.matched).toBe(false)
    expect(second.text).toBe(followedByText)
    expect(second.ids).toEqual([])
  })

  test("C-INJ-7 超过 5 个 id 或非法 id：始终剥离标记但不提示、不报错", () => {
    const six = stripApplyHintMarker(
      `正文<!--oh-pm:used=${ID1},${ID2},${ID3},${ID4},${ID5},${ID6}-->`,
    )
    expect(six.matched).toBe(true)
    expect(six.text).toBe("正文")
    expect(six.ids).toEqual([])
    expect(APPLY_HINT_MARKER_MAX_IDS).toBe(5)

    for (const invalid of [
      "bad_id",
      "pm_UPPER1234567",
      "pm_aaaaaaaaaaa",
      "pm_aaaaaaaaaaaaa",
      `${ID1},bad_id`,
      "",
    ]) {
      const raw = `正文<!--oh-pm:used=${invalid}-->`
      const result = stripApplyHintMarker(raw)
      expect(result.matched).toBe(true)
      expect(result.text).toBe("正文")
      expect(result.ids).toEqual([])
    }
  })

  test("C-INJ-7 文末损坏标记（含换行或 < >）仍剥离且不提示；更早的非文末示例保留", () => {
    const newline = stripApplyHintMarker(`正文<!--oh-pm:used=${ID1}\n${ID2}-->`)
    expect(newline.matched).toBe(true)
    expect(newline.text).toBe("正文")
    expect(newline.ids).toEqual([])

    const angle = stripApplyHintMarker("正文<!--oh-pm:used=<pm_bad>-->")
    expect(angle.matched).toBe(true)
    expect(angle.text).toBe("正文")
    expect(angle.ids).toEqual([])

    const earlierExample = `示例 <!--oh-pm:used=bad--> 说明\n正文<!--oh-pm:used=${ID1}-->`
    const last = stripApplyHintMarker(earlierExample)
    expect(last.matched).toBe(true)
    expect(last.text).toBe("示例 <!--oh-pm:used=bad--> 说明\n正文")
    expect(last.ids).toEqual([ID1])
  })

  test("C-INJ-7 恰好 5 个合法 id 不触发超限丢弃（上限含 5）", () => {
    const five = [ID1, ID2, ID3, ID4, ID5]
    const stripped = stripApplyHintMarker(`正文<!--oh-pm:used=${five.join(",")}-->`)
    expect(stripped.matched).toBe(true)
    expect(stripped.text).toBe("正文")
    expect(stripped.ids).toEqual(five)

    const filtered = filterApplyHints({
      ids: stripped.ids,
      injectedEntryIds: five,
      applyHintsShown: 0,
      applyHintByEntry: {},
      limit: 5,
      now: new Date(2026, 11, 21, 10, 0, 0),
      env: {},
    })
    expect(filtered.acceptedEntryIds).toEqual(five)
    expect(filtered.applyHintsShown).toBe(5)
  })

  test("C-INJ-7 没有标记时原文逐字节不变", () => {
    const raw = "  普通回复\n\n"
    const result = stripApplyHintMarker(raw)
    expect(result.matched).toBe(false)
    expect(result.text).toBe(raw)
    expect(result.ids).toEqual([])
  })
})

describe("C-INJ-7 轻量生效提示过滤", () => {
  test("C-INJ-7 与本次注入 entryIds 取交集：不在注入集合中的 id 丢弃且不占配额", () => {
    const result = filterApplyHints({
      ids: [ID1, ID2, ID3],
      injectedEntryIds: [ID1, ID3],
      applyHintsShown: 0,
      applyHintByEntry: {},
      now: new Date(2026, 11, 21, 10, 0, 0),
      env: {},
    })
    expect(result.acceptedEntryIds).toEqual([ID1, ID3])
    expect(result.applyHintsShown).toBe(2)
    expect(result.today).toBe("2026-12-21")
    expect(result.decisions).toEqual([
      { entryId: ID1, accepted: true },
      { entryId: ID2, accepted: false, reason: "not_injected" },
      { entryId: ID3, accepted: true },
    ])
  })

  test("C-INJ-7 账号偏好 applyHint=off 时全部丢弃，配额与当天记录不变", () => {
    const before = { [ID1]: "2026-12-20" }
    const result = filterApplyHints({
      ids: [ID1, ID2],
      injectedEntryIds: [ID1, ID2],
      applyHint: "off",
      applyHintsShown: 1,
      applyHintByEntry: before,
      now: new Date(2026, 11, 21, 10, 0, 0),
      env: {},
    })
    expect(APPLY_HINT_PREFERENCE_KEY).toBe("personalMemory.applyHint")
    expect(result.acceptedEntryIds).toEqual([])
    expect(result.applyHintsShown).toBe(1)
    expect(result.applyHintByEntry).toEqual(before)
    expect(result.decisions.every((item) => item.accepted === false)).toBe(true)
    expect(result.decisions.every((item) => item.reason === "preference_off")).toBe(true)
  })

  test("C-INJ-7 每会话默认最多 2 条，可用环境变量覆盖；超过上限丢弃", () => {
    const now = new Date(2026, 11, 21, 10, 0, 0)
    const ids = [ID1, ID2, ID3]
    const injected = [ID1, ID2, ID3]

    const defaultLimit = filterApplyHints({
      ids,
      injectedEntryIds: injected,
      applyHintsShown: 0,
      applyHintByEntry: {},
      now,
      env: {},
    })
    expect(defaultLimit.acceptedEntryIds).toEqual([ID1, ID2])
    expect(defaultLimit.applyHintsShown).toBe(2)
    expect(defaultLimit.decisions[2]).toEqual({
      entryId: ID3,
      accepted: false,
      reason: "session_limit",
    })

    const alreadyFull = filterApplyHints({
      ids,
      injectedEntryIds: injected,
      applyHintsShown: 2,
      applyHintByEntry: {},
      now,
      env: {},
    })
    expect(alreadyFull.acceptedEntryIds).toEqual([])
    expect(alreadyFull.decisions.every((item) => item.reason === "session_limit")).toBe(true)

    const envLimit = filterApplyHints({
      ids,
      injectedEntryIds: injected,
      applyHintsShown: 0,
      applyHintByEntry: {},
      now,
      env: { [ENV.APPLY_HINTS_PER_SESSION]: "1" },
    })
    expect(envLimit.acceptedEntryIds).toEqual([ID1])
    expect(envLimit.decisions[1]).toEqual({ entryId: ID2, accepted: false, reason: "session_limit" })

    const largerLimit = filterApplyHints({
      ids,
      injectedEntryIds: injected,
      applyHintsShown: 0,
      applyHintByEntry: {},
      now,
      env: { [ENV.APPLY_HINTS_PER_SESSION]: "3" },
    })
    expect(largerLimit.acceptedEntryIds).toEqual([ID1, ID2, ID3])
    expect(largerLimit.applyHintsShown).toBe(3)
  })

  test("C-INJ-7 同一条目当天（本地时区 YYYY-MM-DD）只提示一次，次日可再次提示", () => {
    const dayOne = new Date(2026, 11, 21, 10, 0, 0)
    const sameDay = filterApplyHints({
      ids: [ID1, ID2],
      injectedEntryIds: [ID1, ID2],
      applyHintsShown: 0,
      applyHintByEntry: { [ID1]: "2026-12-21" },
      now: dayOne,
      env: {},
    })
    expect(sameDay.acceptedEntryIds).toEqual([ID2])
    expect(sameDay.decisions[0]).toEqual({ entryId: ID1, accepted: false, reason: "same_day" })
    expect(sameDay.applyHintByEntry).toEqual({ [ID1]: "2026-12-21", [ID2]: "2026-12-21" })

    const nextDay = filterApplyHints({
      ids: [ID1],
      injectedEntryIds: [ID1],
      applyHintsShown: 0,
      applyHintByEntry: { [ID1]: "2026-12-21" },
      now: new Date(2026, 11, 22, 0, 0, 1),
      env: {},
    })
    expect(nextDay.acceptedEntryIds).toEqual([ID1])
    expect(nextDay.applyHintByEntry).toEqual({ [ID1]: "2026-12-22" })
    expect(nextDay.today).toBe("2026-12-22")
  })

  test("C-INJ-7 本地日期 YYYY-MM-DD 补零按部署本地时区计算", () => {
    expect(localDateStamp(new Date(2026, 0, 5, 23, 59, 59))).toBe("2026-01-05")
    expect(localDateStamp(new Date(2026, 8, 9, 0, 0, 0))).toBe("2026-09-09")
  })

  test("C-INJ-7 过滤不改写入参状态，重复 id 只处理一次", () => {
    const map = { [ID1]: "2026-12-20" }
    const result = filterApplyHints({
      ids: [ID1, ID1, ID2],
      injectedEntryIds: [ID1, ID2],
      applyHintsShown: 0,
      applyHintByEntry: map,
      now: new Date(2026, 11, 21, 10, 0, 0),
      env: {},
    })
    expect(result.acceptedEntryIds).toEqual([ID1, ID2])
    expect(result.decisions).toEqual([
      { entryId: ID1, accepted: true },
      { entryId: ID1, accepted: false, reason: "duplicate" },
      { entryId: ID2, accepted: true },
    ])
    expect(map).toEqual({ [ID1]: "2026-12-20" })
    expect(result.applyHintByEntry).toEqual({ [ID1]: "2026-12-21", [ID2]: "2026-12-21" })
  })
})
