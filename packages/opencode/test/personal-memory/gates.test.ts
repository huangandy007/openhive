import { describe, expect, test } from "bun:test"
import {
  DETERMINISTIC_HIT_TYPES,
  evaluateNonFactGate,
  MAX_GATE_FIELD_CHARS,
  scanDeterministicFacts,
  validateProposalGateFields,
} from "../../src/personal-memory/gates"
import {
  createStubJudge,
  JUDGE_ERROR_REASON,
  JUDGE_INVALID_OUTPUT_REASON,
  JUDGE_TIMEOUT_REASON,
} from "../../src/personal-memory/judge"
import type { CheckResult } from "../../src/personal-memory/types"

const REDACTED_REASON = "模型判定理由含敏感信息，已替换为固定原因"

/** 合成脱敏夹具（虚构，不对应任何真实个人或案件）。 */
const FIXTURE = {
  idCard: "110101199001011234",
  idCardX: "11010119900101123X",
  idCard15: "110101900101123",
  phone: "13912345678",
  bankCard: "6222021234567890",
  bankAccount: "6222021234567890123",
  bankAccount24: "622202123456789012345678",
  amountSymbol: "¥12,345.67",
  amountYuan: "5000元",
  amountWan: "3.5万元",
  amountYi: "2亿元",
  amountLong: "¥123456789012345",
  projectName: "合成项目甲",
  sessionTitle: "合成会话标题",
} as const

const TYPES = new Set<string>(Object.values(DETERMINISTIC_HIT_TYPES))

function expectOnlyHitTypes(result: CheckResult): void {
  expect(result.nonFact).toBe("blocked")
  expect(result.deterministicHits.length > 0).toBe(true)
  for (const hit of result.deterministicHits) {
    expect(TYPES.has(hit)).toBe(true)
  }
}

function expectNoRawValue(result: CheckResult, raw: string): void {
  expect(JSON.stringify(result).includes(raw)).toBe(false)
}

describe("gates · 非事实确定性扫描（FR-012）", () => {
  test("FR-012 纯方法/偏好文本不命中确定性扫描 ⇒ pass", () => {
    const result = scanDeterministicFacts({
      title: "结论先行",
      body: "回复时先给结论，再列依据，避免大段铺垫。",
      knownNames: [FIXTURE.projectName, FIXTURE.sessionTitle],
    })
    expect(result).toEqual({ nonFact: "pass", deterministicHits: [] })
  })

  test("FR-012 18 位证件号（含 X/x 结尾）命中 ⇒ blocked 且只记类型名", () => {
    for (const id of [FIXTURE.idCard, FIXTURE.idCardX, "11010119900101123x"]) {
      const result = scanDeterministicFacts({
        title: "核验材料",
        body: `请核对证件号 ${id} 后再回复。`,
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual(["证件号"])
      expectOnlyHitTypes(result)
      expectNoRawValue(result, id)
    }
  })

  test("FR-012 15 位证件号命中 ⇒ blocked 且只记类型名", () => {
    const result = scanDeterministicFacts({
      title: "核验材料",
      body: `请核对证件号 ${FIXTURE.idCard15} 后再回复。`,
    })
    expect(result.nonFact).toBe("blocked")
    expect(result.deterministicHits).toEqual(["证件号"])
    expectOnlyHitTypes(result)
    expectNoRawValue(result, FIXTURE.idCard15)
  })

  test("FR-012 手机号（含 +86 与分隔写法）命中 ⇒ blocked 且只记类型名", () => {
    for (const phone of [FIXTURE.phone, `+86${FIXTURE.phone}`, "139-1234-5678"]) {
      const result = scanDeterministicFacts({
        title: "联系口径",
        body: `如需回访，请联系 ${phone}。`,
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual(["手机号"])
      expectOnlyHitTypes(result)
      expectNoRawValue(result, phone)
    }
  })

  test("FR-012 银行卡/账号长数字命中 ⇒ blocked 且只记类型名", () => {
    for (const account of [FIXTURE.bankCard, FIXTURE.bankAccount, FIXTURE.bankAccount24]) {
      const result = scanDeterministicFacts({
        title: "转账流程",
        body: `先核对账号 ${account}，再登记回执。`,
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual(["银行卡号"])
      expectOnlyHitTypes(result)
      expectNoRawValue(result, account)
    }
  })

  test("FR-012 金额数字（币种符号/元/万元/亿元）命中 ⇒ blocked 且只记类型名", () => {
    for (const amount of [
      FIXTURE.amountSymbol,
      FIXTURE.amountYuan,
      FIXTURE.amountWan,
      FIXTURE.amountYi,
      FIXTURE.amountLong,
    ]) {
      const result = scanDeterministicFacts({
        title: "记录金额",
        body: `本次涉案金额为 ${amount}，需单独登记。`,
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual(["金额"])
      expectOnlyHitTypes(result)
      expectNoRawValue(result, amount)
    }
  })

  test("FR-012 当前项目已知专名本地比对命中 ⇒ blocked 且不泄漏原专名", () => {
    for (const name of [FIXTURE.projectName, FIXTURE.sessionTitle]) {
      const result = scanDeterministicFacts({
        title: "整理口径",
        body: `按${name}的惯例先核对材料清单。`,
        knownNames: [FIXTURE.projectName, FIXTURE.sessionTitle, "合成项目乙"],
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual(["项目专名"])
      expectOnlyHitTypes(result)
      expectNoRawValue(result, name)
    }
  })

  test("FR-012 敏感信息出现在 kind_reason/applicable_when 等描述字段也会被扫描", () => {
    const reasons = [
      { kind_reason: `因为涉及 ${FIXTURE.phone}` },
      { applicable_when: `只在 ${FIXTURE.bankCard} 场景使用` },
      { not_applicable_when: `金额超过 ${FIXTURE.amountYuan} 时不适用` },
    ]
    const expected = ["手机号", "银行卡号", "金额"]
    for (let i = 0; i < reasons.length; i++) {
      const result = scanDeterministicFacts({
        title: "方法标题",
        body: "方法正文：先结论后依据。",
        ...reasons[i],
      })
      expect(result.nonFact).toBe("blocked")
      expect(result.deterministicHits).toEqual([expected[i]])
      expectNoRawValue(result, FIXTURE.phone)
      expectNoRawValue(result, FIXTURE.bankCard)
      expectNoRawValue(result, FIXTURE.amountYuan)
    }
  })

  test("FR-012 多类同时命中按固定顺序去重记录类型名", () => {
    const result = scanDeterministicFacts({
      title: "混合夹具",
      body: [
        `证件 ${FIXTURE.idCard}`,
        `电话 ${FIXTURE.phone}`,
        `账号 ${FIXTURE.bankAccount}`,
        `金额 ${FIXTURE.amountYuan}`,
        `项目 ${FIXTURE.projectName}`,
      ].join("；"),
      knownNames: [FIXTURE.projectName],
    })
    expect(result.nonFact).toBe("blocked")
    expect(result.deterministicHits).toEqual(["证件号", "手机号", "银行卡号", "金额", "项目专名"])
    for (const raw of [
      FIXTURE.idCard,
      FIXTURE.phone,
      FIXTURE.bankAccount,
      FIXTURE.amountYuan,
      FIXTURE.projectName,
    ]) {
      expectNoRawValue(result, raw)
    }
  })

  test("FR-012 单字已知专名不参与本地比对，避免全量误伤", () => {
    const result = scanDeterministicFacts({
      title: "先给结论",
      body: "回复时先给结论，再列依据。",
      knownNames: ["甲"],
    })
    expect(result).toEqual({ nonFact: "pass", deterministicHits: [] })
  })
})

describe("gates · 三问必填字段校验（FR-013）", () => {
  const valid = {
    kind_reason: "  按偏好归类  ",
    applicable_when: "  需要先给结论时  ",
    not_applicable_when: "  用户只要聊天时  ",
  }

  test("FR-013 合法输入通过并返回 trim 后字段", () => {
    expect(validateProposalGateFields(valid)).toEqual({
      ok: true,
      kind_reason: "按偏好归类",
      applicable_when: "需要先给结论时",
      not_applicable_when: "用户只要聊天时",
    })
  })

  test("FR-013 kind_reason 缺失/空白/非字符串 ⇒ 拒绝（bad_request）", () => {
    const cases: Record<string, unknown>[] = [
      { applicable_when: valid.applicable_when, not_applicable_when: valid.not_applicable_when },
      { kind_reason: undefined, applicable_when: valid.applicable_when, not_applicable_when: valid.not_applicable_when },
      { kind_reason: "   ", applicable_when: valid.applicable_when, not_applicable_when: valid.not_applicable_when },
      { kind_reason: null, applicable_when: valid.applicable_when, not_applicable_when: valid.not_applicable_when },
      { kind_reason: 123, applicable_when: valid.applicable_when, not_applicable_when: valid.not_applicable_when },
    ]
    for (const input of cases) {
      expect(validateProposalGateFields(input)).toEqual({
        ok: false,
        code: "bad_request",
        field: "kind_reason",
        message: "缺少类别依据",
      })
    }
  })

  test("FR-013 applicable_when 缺失/空白 ⇒ 拒绝（bad_request）", () => {
    for (const applicable of [undefined, "", "   ", null]) {
      expect(
        validateProposalGateFields({
          kind_reason: valid.kind_reason,
          applicable_when: applicable,
          not_applicable_when: valid.not_applicable_when,
        }),
      ).toEqual({
        ok: false,
        code: "bad_request",
        field: "applicable_when",
        message: "缺少适用情形",
      })
    }
  })

  test("FR-013 not_applicable_when 缺失/空白 ⇒ 拒绝（bad_request）", () => {
    for (const notApplicable of [undefined, "", "   "]) {
      expect(
        validateProposalGateFields({
          kind_reason: valid.kind_reason,
          applicable_when: valid.applicable_when,
          not_applicable_when: notApplicable,
        }),
      ).toEqual({
        ok: false,
        code: "bad_request",
        field: "not_applicable_when",
        message: "缺少不适用情形",
      })
    }
  })

  test("FR-013 三个字段超过 100 字 ⇒ 拒绝；恰好 100 字通过", () => {
    expect(MAX_GATE_FIELD_CHARS).toBe(100)
    const hundred = "字".repeat(100)
    const hundredOne = "字".repeat(101)
    expect(
      validateProposalGateFields({ ...valid, kind_reason: hundred }).ok,
    ).toBe(true)
    expect(
      validateProposalGateFields({ ...valid, applicable_when: hundred }).ok,
    ).toBe(true)
    expect(
      validateProposalGateFields({ ...valid, not_applicable_when: hundred }).ok,
    ).toBe(true)

    const fields = [
      { field: "kind_reason", message: "类别依据不能超过 100 字" },
      { field: "applicable_when", message: "适用情形不能超过 100 字" },
      { field: "not_applicable_when", message: "不适用情形不能超过 100 字" },
    ] as const
    for (const item of fields) {
      const result = validateProposalGateFields({ ...valid, [item.field]: hundredOne })
      expect(result).toEqual({
        ok: false,
        code: "bad_request",
        field: item.field,
        message: item.message,
      })
    }
  })
})

describe("gates · 非事实闸编排（FR-012/FR-013）", () => {
  test("FR-012 确定性命中直接 blocked 且不调用模型判定", async () => {
    const judge = createStubJudge({ verdict: { nonFact: "pass" } })
    const result = await evaluateNonFactGate(
      { title: "记录", body: `手机号 ${FIXTURE.phone}` },
      judge,
    )
    expect(result.nonFact).toBe("blocked")
    expect(result.deterministicHits).toEqual(["手机号"])
    expect(judge.calls.length).toBe(0)
    expectNoRawValue(result, FIXTURE.phone)
  })

  test("FR-012 确定性通过 + 模型判事实 ⇒ blocked 并保留模型结论", async () => {
    const judge = createStubJudge({
      verdict: {
        nonFact: "blocked",
        modelFact: true,
        threeQuestions: { notFact: false, notStated: true, longLived: true },
        reason: "合成原因：具体事实",
      },
    })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。", kind: "preference" },
      judge,
    )
    expect(result).toEqual({
      nonFact: "blocked",
      deterministicHits: [],
      modelFact: true,
      threeQuestions: { notFact: false, notStated: true, longLived: true },
      reason: "合成原因：具体事实",
    })
    expect(judge.calls.length).toBe(1)
    expect(judge.calls[0]?.kind).toBe("preference")
  })

  test("FR-012 确定性通过 + 模型判方法/偏好 ⇒ pass", async () => {
    const judge = createStubJudge({
      verdict: {
        nonFact: "pass",
        modelFact: false,
        threeQuestions: { notFact: true, notStated: true, longLived: true },
        reason: "合成原因：方法类",
      },
    })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result.nonFact).toBe("pass")
    expect(result.deterministicHits).toEqual([])
    expect(result.modelFact).toBe(false)
    expect(result.reason).toBe("合成原因：方法类")
  })

  test("FR-013 三问闸任一为否 ⇒ 保守 blocked", async () => {
    const judge = createStubJudge({
      verdict: {
        nonFact: "pass",
        threeQuestions: { notFact: true, notStated: true, longLived: false },
        reason: "合成原因：不会再用",
      },
    })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result.nonFact).toBe("blocked")
    expect(result.threeQuestions?.longLived).toBe(false)
  })

  test("FR-012 模型结论自相矛盾（nonFact pass 但 modelFact true）⇒ 保守 blocked", async () => {
    const judge = createStubJudge({ verdict: { nonFact: "pass", modelFact: true } })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result.nonFact).toBe("blocked")
  })

  test("FR-012 判定模型抛错 ⇒ fail-closed blocked（固定原因、不泄漏正文）", async () => {
    const secret = "合成正文-SECRET-4242"
    const judge = createStubJudge({
      classify: () => {
        throw new Error(`模板错误：${secret}`)
      },
    })
    const result = await evaluateNonFactGate({ title: "合成标题", body: secret }, judge)
    expect(result).toEqual({
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_ERROR_REASON,
    })
    expect(JSON.stringify(result).includes(secret)).toBe(false)
  })

  test("FR-012 判定模型返回非法结构 ⇒ fail-closed blocked", async () => {
    const judge = {
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 故意构造非法结构测试 fail-closed
      classify: async () => ({ nonFact: "maybe" }) as unknown as { nonFact: "pass" | "blocked" },
    }
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result).toEqual({
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
  })

  test("FR-012 判定桩抛 TimeoutError ⇒ 固定超时原因", async () => {
    const judge = createStubJudge({
      classify: () => {
        const error = new Error("合成超时")
        error.name = "TimeoutError"
        throw error
      },
    })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result).toEqual({
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_TIMEOUT_REASON,
    })
  })

  test("FR-012 模型 reason 超 100 码点 ⇒ fail-closed blocked（非法结构）", async () => {
    const judge = createStubJudge({
      verdict: {
        nonFact: "pass",
        modelFact: false,
        reason: "字".repeat(101),
      },
    })
    const result = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      judge,
    )
    expect(result).toEqual({
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_INVALID_OUTPUT_REASON,
    })
  })

  test("FR-012 模型 reason 含敏感号码/专名 ⇒ 替换固定原因且不泄漏原值", async () => {
    const threeQuestions = { notFact: true, notStated: true, longLived: true }
    const phoneJudge = createStubJudge({
      verdict: {
        nonFact: "pass",
        modelFact: false,
        threeQuestions,
        reason: `可参考联系人 ${FIXTURE.phone}`,
      },
    })
    const phoneResult = await evaluateNonFactGate(
      { title: "先给结论", body: "回复时先给结论，再列依据。" },
      phoneJudge,
    )
    expect(phoneResult).toEqual({
      nonFact: "pass",
      deterministicHits: [],
      modelFact: false,
      threeQuestions,
      reason: REDACTED_REASON,
    })
    expectNoRawValue(phoneResult, FIXTURE.phone)

    const nameJudge = createStubJudge({
      verdict: {
        nonFact: "pass",
        modelFact: false,
        threeQuestions,
        reason: `按${FIXTURE.projectName}的惯例`,
      },
    })
    const nameResult = await evaluateNonFactGate(
      {
        title: "先给结论",
        body: "回复时先给结论，再列依据。",
        knownNames: [FIXTURE.projectName],
      },
      nameJudge,
    )
    expect(nameResult.reason).toBe(REDACTED_REASON)
    expectNoRawValue(nameResult, FIXTURE.projectName)
  })
})
