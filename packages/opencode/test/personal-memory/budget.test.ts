import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  BUDGET_EXHAUSTED_CODE,
  BUDGET_EXHAUSTED_MESSAGE,
  BUDGET_EXHAUSTED_OUTPUT,
  BUDGET_TRUNCATED_NOTE,
  applySessionBudget,
  readBudgetSnapshot,
} from "../../src/personal-memory/budget"
import { ENV, personalMemoryConfig } from "../../src/personal-memory/constants"
import { charLength } from "../../src/personal-memory/frontmatter"
import {
  clearPersonalMemorySessionMirror,
  readPersonalMemorySessionMetadata,
  type SessionStateStore,
} from "../../src/personal-memory/session-state"

afterEach(() => {
  clearPersonalMemorySessionMirror()
})

function makeStore(initialMetadata?: Record<string, unknown>) {
  const metadataBySession = new Map<string, Record<string, unknown> | undefined>()
  const operations: string[] = []
  let lastSessionID = ""
  const store = {
    get: (id: string) => {
      operations.push(`get:${id}`)
      lastSessionID = id
      return Effect.succeed({
        id,
        metadata: metadataBySession.has(id) ? metadataBySession.get(id) : initialMetadata,
      })
    },
    setMetadata: (input: { sessionID?: string; metadata?: Record<string, unknown> }) => {
      const id = input.sessionID ?? "?"
      operations.push(`setMetadata:${id}`)
      metadataBySession.set(id, input.metadata)
      lastSessionID = id
      return Effect.succeed(undefined)
    },
  } as unknown as SessionStateStore
  const currentMetadata = () =>
    metadataBySession.has(lastSessionID) ? metadataBySession.get(lastSessionID) : initialMetadata
  return {
    store,
    operations,
    metadata: currentMetadata,
    budgetChars: () => readPersonalMemorySessionMetadata(currentMetadata()).state.searchBudgetChars,
  }
}

const envWithBudget = (budget: number): Record<string, string | undefined> => ({
  [ENV.SESSION_SEARCH_BUDGET]: String(budget),
})

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe("T013 budget 单会话累计预算", () => {
  test("按 sessionID 累计实际返回字符数，持久化 searchBudgetChars 且保留其它元数据键", async () => {
    const fake = makeStore({ unrelated_key: "keep-me" })
    const env = envWithBudget(1000)
    const first = "甲".repeat(120)
    const second = "乙".repeat(230)

    const r1 = await Effect.runPromise(
      applySessionBudget("ses_budget_a", first, { sessions: fake.store, env }),
    )
    expect(r1.ok).toBe(true)
    expect(r1.output).toBe(first)
    expect(r1.chars).toBe(120)
    expect(r1.truncated).toBe(false)
    expect(r1.used).toBe(120)
    expect(r1.budget).toBe(1000)

    const r2 = await Effect.runPromise(
      applySessionBudget("ses_budget_a", second, { sessions: fake.store, env }),
    )
    expect(r2.ok).toBe(true)
    expect(r2.output).toBe(second)
    expect(r2.chars).toBe(230)
    expect(r2.used).toBe(350)
    expect(r2.budget).toBe(1000)

    expect(fake.budgetChars()).toBe(350)
    const metadata = fake.metadata()
    expect(metadata?.["unrelated_key"]).toBe("keep-me")

    // 另一会话独立计数
    const snapshotB = await Effect.runPromise(
      readBudgetSnapshot("ses_budget_b", { sessions: fake.store, env }),
    )
    expect(snapshotB.used).toBe(0)
    expect(snapshotB.budget).toBe(1000)
    expect(snapshotB.remaining).toBe(1000)

    // 只调用 get / setMetadata，不写会话消息
    expect(fake.operations.every((op) => op.startsWith("get:") || op.startsWith("setMetadata:"))).toBe(true)
  })

  test("remaining<=0 立即返回 budget_exhausted：不返回正文、不增计数、不写元数据", async () => {
    const env = envWithBudget(40)
    const fake = makeStore({ unrelated_key: "still-here" })

    const exact = "额".repeat(40)
    const r1 = await Effect.runPromise(
      applySessionBudget("ses_budget_exact", exact, { sessions: fake.store, env }),
    )
    expect(r1.ok).toBe(true)
    expect(r1.truncated).toBe(false)
    expect(r1.chars).toBe(40)
    expect(r1.used).toBe(40)
    expect(r1.output).toBe(exact)
    expect(fake.budgetChars()).toBe(40)

    const writesBefore = fake.operations.filter((op) => op.startsWith("setMetadata:")).length
    const secretBody = "机密正文不得再次返回"
    const r2 = await Effect.runPromise(
      applySessionBudget("ses_budget_exact", secretBody, { sessions: fake.store, env }),
    )
    expect(r2.ok).toBe(false)
    expect(r2.chars).toBe(0)
    expect(r2.truncated).toBe(false)
    expect(r2.used).toBe(40)
    expect(r2.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    const parsed = JSON.parse(r2.output) as { ok: boolean; code: string; message: string }
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe(BUDGET_EXHAUSTED_CODE)
    expect(parsed.message).toBe(BUDGET_EXHAUSTED_MESSAGE)
    expect(r2.output.includes(secretBody)).toBe(false)
    expect(fake.budgetChars()).toBe(40)
    const writesAfter = fake.operations.filter((op) => op.startsWith("setMetadata:")).length
    expect(writesAfter).toBe(writesBefore)
  })

  test("元数据已超预算时预先检查即返回 budget_exhausted，不增计数", async () => {
    const env = envWithBudget(50)
    const fake = makeStore({
      oh_personal_memory: { searchBudgetChars: 88 },
      unrelated_key: "keep",
    })
    const pending = "预置".repeat(30)
    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_over", pending, { sessions: fake.store, env }),
    )
    expect(r.ok).toBe(false)
    expect(r.chars).toBe(0)
    expect(r.used).toBe(88)
    expect(r.budget).toBe(50)
    expect(r.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(r.output.includes(pending)).toBe(false)
    expect(fake.budgetChars()).toBe(88)
    expect(fake.operations.some((op) => op.startsWith("setMetadata:"))).toBe(false)
  })

  test("候选超 remaining 时截断：正文加尾部预算说明总长<=remaining，且截断后 used=budget", async () => {
    const budget = 100
    const env = envWithBudget(budget)
    const fake = makeStore()
    const candidate = "甲".repeat(150)

    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_trunc", candidate, { sessions: fake.store, env }),
    )
    expect(r.ok).toBe(true)
    expect(r.truncated).toBe(true)
    expect(r.output.endsWith(BUDGET_TRUNCATED_NOTE)).toBe(true)
    expect(charLength(r.output)).toBeLessThanOrEqual(budget)
    expect(charLength(r.output)).toBe(budget)
    expect(r.chars).toBe(charLength(r.output))
    expect(r.used).toBe(budget)
    expect(r.budget).toBe(budget)
    expect(r.output.startsWith("甲".repeat(10))).toBe(true)
    expect(hasLoneSurrogate(r.output)).toBe(false)
    expect(fake.budgetChars()).toBe(budget)

    // 截断即耗尽：下一次调用直接 budget_exhausted，不增计数
    const writesBefore = fake.operations.filter((op) => op.startsWith("setMetadata:")).length
    const next = await Effect.runPromise(
      applySessionBudget("ses_budget_trunc", "后续正文", { sessions: fake.store, env }),
    )
    expect(next.ok).toBe(false)
    expect(next.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(next.chars).toBe(0)
    expect(next.used).toBe(budget)
    expect(fake.budgetChars()).toBe(budget)
    expect(fake.operations.filter((op) => op.startsWith("setMetadata:")).length).toBe(writesBefore)
  })

  test("截断按 Unicode 码点切片，不劈开代理对", async () => {
    const budget = 40
    const env = envWithBudget(budget)
    const fake = makeStore()
    const candidate = "😀".repeat(60)

    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_surrogate", candidate, { sessions: fake.store, env }),
    )
    expect(r.ok).toBe(true)
    expect(r.truncated).toBe(true)
    expect(charLength(r.output)).toBe(budget)
    expect(hasLoneSurrogate(r.output)).toBe(false)
    expect(r.output.startsWith("😀")).toBe(true)
  })

  test("放不下预算说明时直接 budget_exhausted，不返回正文不增计数", async () => {
    const env = envWithBudget(5)
    const fake = makeStore()
    const candidate = "放不下的正文内容"
    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_tiny", candidate, { sessions: fake.store, env }),
    )
    expect(r.ok).toBe(false)
    expect(r.chars).toBe(0)
    expect(r.used).toBe(0)
    expect(r.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(r.output.includes(candidate)).toBe(false)
    expect(fake.budgetChars()).toBe(0)
  })

  test("shrink 只能按整条内容收缩：返回 null 时 budget_exhausted，不增计数", async () => {
    const env = envWithBudget(60)
    const fake = makeStore()
    let seenMaxContent = -1
    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_shrink_null", "候选".repeat(40), {
        sessions: fake.store,
        env,
        shrink: (maxContentChars) => {
          seenMaxContent = maxContentChars
          return null
        },
      }),
    )
    expect(seenMaxContent).toBe(60 - charLength(BUDGET_TRUNCATED_NOTE))
    expect(r.ok).toBe(false)
    expect(r.chars).toBe(0)
    expect(r.used).toBe(0)
    expect(r.output).toBe(BUDGET_EXHAUSTED_OUTPUT)
    expect(fake.budgetChars()).toBe(0)
  })

  test("shrink 返回内容时拼尾部预算说明且 mutate 拿到最终字符数与截断标记", async () => {
    const budget = 80
    const env = envWithBudget(budget)
    const fake = makeStore()
    const seen: Array<{ chars: number; truncated: boolean; usedBefore: number; usedAfter: number }> = []

    const r = await Effect.runPromise(
      applySessionBudget("ses_budget_shrink_ok", "原".repeat(120), {
        sessions: fake.store,
        env,
        shrink: (maxContentChars) => "整".repeat(Math.min(30, maxContentChars)),
        mutate: (state, charge) => {
          seen.push({
            chars: charge.chars,
            truncated: charge.truncated,
            usedBefore: charge.usedBefore,
            usedAfter: charge.usedAfter,
          })
          return {
            ...state,
            lastSearchCache: {
              query: "测试查询",
              indexVersion: 7,
              ids: ["pm_aaaaaaaaaaaa"],
              chars: charge.chars,
            },
          }
        },
      }),
    )
    expect(r.ok).toBe(true)
    expect(r.truncated).toBe(true)
    expect(r.output).toBe(`${"整".repeat(30)}${BUDGET_TRUNCATED_NOTE}`)
    expect(r.chars).toBe(30 + charLength(BUDGET_TRUNCATED_NOTE))
    expect(r.used).toBe(budget)
    expect(seen).toEqual([
      {
        chars: 30 + charLength(BUDGET_TRUNCATED_NOTE),
        truncated: true,
        usedBefore: 0,
        usedAfter: budget,
      },
    ])
    const state = readPersonalMemorySessionMetadata(fake.metadata()).state
    expect(state.searchBudgetChars).toBe(budget)
    expect(state.lastSearchCache).toEqual({
      query: "测试查询",
      indexVersion: 7,
      ids: ["pm_aaaaaaaaaaaa"],
      chars: 30 + charLength(BUDGET_TRUNCATED_NOTE),
    })
  })

  test("候选恰好等于 remaining 时不算截断；预算由 config 覆盖 env，缺省为 6000", async () => {
    // config 覆盖 env
    const fake = makeStore()
    const rConfig = await Effect.runPromise(
      applySessionBudget("ses_budget_config", "配".repeat(77), {
        sessions: fake.store,
        env: envWithBudget(999),
        config: { ...personalMemoryConfig(envWithBudget(999)), sessionSearchBudget: 77 },
      }),
    )
    expect(rConfig.ok).toBe(true)
    expect(rConfig.truncated).toBe(false)
    expect(rConfig.budget).toBe(77)
    expect(rConfig.used).toBe(77)
    expect(rConfig.output).toBe("配".repeat(77))

    // 缺省 6000
    const snapshot = await Effect.runPromise(
      readBudgetSnapshot("ses_budget_default", { sessions: makeStore().store, env: {} }),
    )
    expect(snapshot.budget).toBe(6000)
    expect(snapshot.remaining).toBe(6000)
  })
})
