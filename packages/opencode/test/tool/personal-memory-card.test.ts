import { describe, expect, it } from "bun:test"
import { decideProposeCard } from "../../src/personal-memory/propose-policy"

const base = {
  proposeCallsAfter: 1,
  preApproved: false,
  cardsShown: 0,
  rejectStreak: 0,
  cardsPerSession: 2,
} as const

describe("T014 提议确认卡单一公式（领域库）", () => {
  it("前 2 次 AI 主动提议弹卡，并按 card && !preApproved 累加 cardsShown", () => {
    const first = decideProposeCard(base)
    expect(first).toEqual({ card: true, cardsShownAfter: 1, rejectStreakAfter: 0 })

    const second = decideProposeCard({ ...base, proposeCallsAfter: 2, cardsShown: 1 })
    expect(second).toEqual({ card: true, cardsShownAfter: 2, rejectStreakAfter: 0 })
  })

  it("第 3 次调用（proposeCallsAfter=3）即使未达卡上限也不弹卡且不再累加 cardsShown", () => {
    const third = decideProposeCard({ ...base, proposeCallsAfter: 3, cardsShown: 2 })
    expect(third).toEqual({ card: false, cardsShownAfter: 2, rejectStreakAfter: 0 })
    const thirdWithRoom = decideProposeCard({ ...base, proposeCallsAfter: 3, cardsShown: 0 })
    expect(thirdWithRoom).toEqual({ card: false, cardsShownAfter: 0, rejectStreakAfter: 0 })
  })

  it("已弹满 cardsPerSession 张卡后 AI 主动提议 card=false，不增计数", () => {
    const capped = decideProposeCard({ ...base, cardsShown: 2 })
    expect(capped).toEqual({ card: false, cardsShownAfter: 2, rejectStreakAfter: 0 })
    const cappedOne = decideProposeCard({ ...base, cardsShown: 1, cardsPerSession: 1 })
    expect(cappedOne).toEqual({ card: false, cardsShownAfter: 1, rejectStreakAfter: 0 })
  })

  it("连续 2 次「不要」（rejectStreak >= 2）后 AI 主动提议 card=false，rejectStreak 原样保留", () => {
    const silenced = decideProposeCard({ ...base, rejectStreak: 2 })
    expect(silenced).toEqual({ card: false, cardsShownAfter: 0, rejectStreakAfter: 2 })
    const more = decideProposeCard({ ...base, rejectStreak: 5, cardsShown: 1 })
    expect(more).toEqual({ card: false, cardsShownAfter: 1, rejectStreakAfter: 5 })
  })

  it("用户主动「记住」（preApproved=true）不受 2 张卡与连续拒绝限制，且不累加 cardsShown/rejectStreak", () => {
    const bypassCaps = decideProposeCard({
      ...base,
      proposeCallsAfter: 2,
      preApproved: true,
      cardsShown: 2,
      rejectStreak: 2,
    })
    expect(bypassCaps).toEqual({ card: true, cardsShownAfter: 2, rejectStreakAfter: 2 })

    const fresh = decideProposeCard({ ...base, preApproved: true })
    expect(fresh).toEqual({ card: true, cardsShownAfter: 0, rejectStreakAfter: 0 })
  })

  it("全局调用次数上限仍按公式生效：proposeCallsAfter > 2 时 card=false（preApproved 也一样）且不增 cardsShown", () => {
    const decision = decideProposeCard({
      ...base,
      proposeCallsAfter: 3,
      preApproved: true,
      cardsShown: 2,
      rejectStreak: 2,
    })
    expect(decision).toEqual({ card: false, cardsShownAfter: 2, rejectStreakAfter: 2 })
  })
})
