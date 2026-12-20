/**
 * 027 · 非事实前置闸与三问必填字段校验（C-TOOL-3 第 3 步，FR-012/FR-013）。
 *
 * 双重闸：
 * 1. 确定性扫描（本地正则 + 已知专名本地比对，不联网、不落库）：
 *    证件号 / 手机号 / 银行卡号 / 金额 / 当前项目已知专名。
 *    命中只记**类型名**（`deterministicHits`），绝不记原值——结果会进 `_inbox/*.json`、
 *    弹卡与审计，写入原值等于把敏感信息复制到个人层。
 * 2. 模型判定（`PersonalMemoryJudge.classify`）兜底语义类事实；模型不可用/超时/异常/
 *    输出不合法一律 fail-closed（blocked），原因固定且不含正文。
 *
 * 三问闸第②③问的入参字段（`kind_reason` / `applicable_when` / `not_applicable_when`）
 * 必填、非空白且 ≤100 字；由 `validateProposalGateFields` 统一校验。
 */

import { charLength } from "./frontmatter"
import {
  JUDGE_INVALID_OUTPUT_REASON,
  JUDGE_REASON_REDACTED_REASON,
  JUDGE_UNAVAILABLE_REASON,
  judgeFailureReason,
  normalizeJudgeVerdict,
} from "./judge"
import { NON_FACT_BLOCKED_MESSAGE } from "./proposal-store"
import type { CheckResult, JudgeInput, PersonalMemoryJudge } from "./types"

/** 确定性扫描的命中类型名（只记这些名字，不记原值）。 */
export const DETERMINISTIC_HIT_TYPES = {
  idCard: "证件号",
  phone: "手机号",
  bankAccount: "银行卡号",
  amount: "金额",
  knownName: "项目专名",
} as const

export type DeterministicHitType =
  (typeof DETERMINISTIC_HIT_TYPES)[keyof typeof DETERMINISTIC_HIT_TYPES]

/** 固定输出顺序：同类多次命中只出现一次。 */
export const DETERMINISTIC_HIT_ORDER: readonly DeterministicHitType[] = [
  DETERMINISTIC_HIT_TYPES.idCard,
  DETERMINISTIC_HIT_TYPES.phone,
  DETERMINISTIC_HIT_TYPES.bankAccount,
  DETERMINISTIC_HIT_TYPES.amount,
  DETERMINISTIC_HIT_TYPES.knownName,
]

export const MAX_GATE_FIELD_CHARS = 100

export interface DeterministicScanInput {
  readonly title?: string
  readonly body?: string
  readonly kind_reason?: string
  readonly applicable_when?: string
  readonly not_applicable_when?: string
  /** 当前项目已知专名（项目名 / 会话标题等），只做本地比对，不入库、不出结果。 */
  readonly knownNames?: readonly string[]
}

const ID_CARD_18_PATTERN = /(?<![\dA-Za-z])\d{17}[\dXx](?![\dA-Za-z])/
const ID_CARD_15_PATTERN =
  /(?<![\dA-Za-z])\d{6}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?![\dA-Za-z])/
const PHONE_PATTERN = /(?<![\dA-Za-z])(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?!\d)/
const BANK_ACCOUNT_PATTERN = /(?<![\dA-Za-z])\d{12,}(?![\dA-Za-z])/
const AMOUNT_PATTERN =
  /(?:(?:[¥￥$€£]|人民币|美元|港币|港元|欧元|日元|RMB|CNY|USD|HKD|EUR|JPY)\s*(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?))|(?:(?<![\d.])(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(?:万元|亿元|千元|元|万|亿|块钱|块))/

/** 用等长空格遮住已匹配的敏感数字，避免同一串数字被后一个规则重复归类。 */
function maskMatches(text: string, pattern: RegExp): string {
  const global = new RegExp(pattern.source, "g")
  return text.replace(global, (match) => " ".repeat(match.length))
}

function normalizeName(value: string): string {
  return value.normalize("NFC").toLowerCase()
}

/**
 * 确定性非事实扫描：命中返回 blocked + 类型名列表（固定顺序去重），否则返回 pass。
 * 任何字段（标题/正文/类别依据/适用情形/不适用情形）里的命中都会拦下。
 */
export function scanDeterministicFacts(input: DeterministicScanInput): CheckResult {
  const parts: string[] = []
  for (const value of [
    input.title,
    input.body,
    input.kind_reason,
    input.applicable_when,
    input.not_applicable_when,
  ]) {
    if (typeof value === "string" && value.length > 0) parts.push(value)
  }
  const joined = parts.join("\n")

  const found = new Set<DeterministicHitType>()
  if (ID_CARD_18_PATTERN.test(joined) || ID_CARD_15_PATTERN.test(joined)) {
    found.add(DETERMINISTIC_HIT_TYPES.idCard)
  }
  if (PHONE_PATTERN.test(joined)) found.add(DETERMINISTIC_HIT_TYPES.phone)

  // 先遮掉证件号与手机号；金额在长数字遮罩/匹配之前判定，避免带币种的长金额被误标成账号。
  let masked = maskMatches(joined, ID_CARD_18_PATTERN)
  masked = maskMatches(masked, ID_CARD_15_PATTERN)
  masked = maskMatches(masked, PHONE_PATTERN)
  if (AMOUNT_PATTERN.test(masked)) found.add(DETERMINISTIC_HIT_TYPES.amount)
  masked = maskMatches(masked, AMOUNT_PATTERN)
  if (BANK_ACCOUNT_PATTERN.test(masked)) found.add(DETERMINISTIC_HIT_TYPES.bankAccount)

  const knownNames = input.knownNames ?? []
  if (joined.length > 0 && knownNames.length > 0) {
    const haystack = normalizeName(joined)
    for (const rawName of knownNames) {
      if (typeof rawName !== "string") continue
      const trimmed = rawName.trim()
      // 单字名参与全文子串比对几乎必然误伤（「甲」「的」），只比对 ≥2 码点的专名。
      if (charLength(trimmed) < 2) continue
      if (haystack.includes(normalizeName(trimmed))) {
        found.add(DETERMINISTIC_HIT_TYPES.knownName)
        break
      }
    }
  }

  const deterministicHits = DETERMINISTIC_HIT_ORDER.filter((hit) => found.has(hit))
  if (deterministicHits.length > 0) {
    return {
      nonFact: "blocked",
      deterministicHits,
      reason: NON_FACT_BLOCKED_MESSAGE,
    }
  }
  return { nonFact: "pass", deterministicHits: [] }
}

export interface GateFieldInput {
  readonly kind_reason?: unknown
  readonly applicable_when?: unknown
  readonly not_applicable_when?: unknown
}

export type GateFieldName = "kind_reason" | "applicable_when" | "not_applicable_when"

export type GateFieldFailure = {
  readonly ok: false
  readonly code: "bad_request"
  readonly field: GateFieldName
  readonly message: string
}

export type GateFieldResult =
  | {
      readonly ok: true
      readonly kind_reason: string
      readonly applicable_when: string
      readonly not_applicable_when: string
    }
  | GateFieldFailure

const GATE_FIELD_SPECS: readonly {
  readonly field: GateFieldName
  readonly label: string
  readonly missingMessage: string
}[] = [
  { field: "kind_reason", label: "类别依据", missingMessage: "缺少类别依据" },
  { field: "applicable_when", label: "适用情形", missingMessage: "缺少适用情形" },
  { field: "not_applicable_when", label: "不适用情形", missingMessage: "缺少不适用情形" },
]

/**
 * 三问必填字段校验：缺失/空白/非字符串 ⇒ `bad_request`；trim 后超过 100 字 ⇒ `bad_request`。
 * 通过时返回 trim 后的三个字段。
 */
export function validateProposalGateFields(input: GateFieldInput): GateFieldResult {
  const normalized: Record<GateFieldName, string> = {
    kind_reason: "",
    applicable_when: "",
    not_applicable_when: "",
  }
  for (const spec of GATE_FIELD_SPECS) {
    const raw = input[spec.field]
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return {
        ok: false,
        code: "bad_request",
        field: spec.field,
        message: spec.missingMessage,
      }
    }
    const trimmed = raw.trim()
    if (charLength(trimmed) > MAX_GATE_FIELD_CHARS) {
      return {
        ok: false,
        code: "bad_request",
        field: spec.field,
        message: `${spec.label}不能超过 ${MAX_GATE_FIELD_CHARS} 字`,
      }
    }
    normalized[spec.field] = trimmed
  }
  return {
    ok: true,
    kind_reason: normalized.kind_reason,
    applicable_when: normalized.applicable_when,
    not_applicable_when: normalized.not_applicable_when,
  }
}

export interface NonFactGateInput extends DeterministicScanInput {
  readonly title: string
  readonly body: string
  readonly kind?: JudgeInput["kind"]
  /** 取消/超时信号：透传给判定器以 abort 底层模型调用。 */
  readonly signal?: AbortSignal
}

export interface WriteNonFactGateInput extends NonFactGateInput {
  /** 提供且 `requireFullGate === true` 时执行语义判定；缺省按模型不可用 fail-closed。 */
  readonly judge?: PersonalMemoryJudge
  /**
   * `false`（缺省）：只做本地确定性扫描（手动写入的最小闸）；
   * `true`：确定性通过后继续完整判定（确认卡改稿/改作用域，无模型时 fail-closed）。
   */
  readonly requireFullGate?: boolean
}

/** 模型 reason 复扫：命中任何确定性敏感类型则替换为固定原因，绝不带原文。 */
export function sanitizeJudgeReason(
  reason: string,
  knownNames?: readonly string[],
): string {
  const scan = scanDeterministicFacts({
    body: reason,
    ...(knownNames !== undefined ? { knownNames } : {}),
  })
  return scan.nonFact === "blocked" ? JUDGE_REASON_REDACTED_REASON : reason
}

/**
 * 写入前非事实校验唯一入口（手动 create/update/correct 与确认卡改稿共用，#002-06）：
 * 先确定性扫描（命中即拦，不花模型调用）；`requireFullGate` 时再调模型判定，
 * 判定器缺失/异常/输出不合法一律 fail-closed blocked，固定原因不泄漏正文。
 */
export async function checkWriteNonFactGate(
  input: WriteNonFactGateInput,
): Promise<CheckResult> {
  const deterministic = scanDeterministicFacts(input)
  if (deterministic.nonFact === "blocked") return deterministic
  if (input.requireFullGate !== true) return deterministic
  const judge = input.judge
  if (judge === undefined) {
    return {
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_UNAVAILABLE_REASON,
    }
  }

  let rawVerdict: unknown
  try {
    rawVerdict = await judge.classify({
      title: input.title,
      body: input.body,
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.knownNames !== undefined ? { knownNames: [...input.knownNames] } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
  } catch (error) {
    return {
      nonFact: "blocked",
      deterministicHits: [],
      reason: judgeFailureReason(error),
    }
  }

  const verdict = normalizeJudgeVerdict(rawVerdict)
  if (verdict === null) {
    return {
      nonFact: "blocked",
      deterministicHits: [],
      reason: JUDGE_INVALID_OUTPUT_REASON,
    }
  }
  const reason =
    verdict.reason !== undefined
      ? sanitizeJudgeReason(verdict.reason, input.knownNames)
      : undefined
  return {
    nonFact: verdict.nonFact,
    deterministicHits: [],
    ...(verdict.modelFact !== undefined ? { modelFact: verdict.modelFact } : {}),
    ...(verdict.threeQuestions !== undefined ? { threeQuestions: verdict.threeQuestions } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/**
 * 非事实前置闸编排：确定性扫描 + 模型判定；无判定器时 fail-closed。
 */
export async function evaluateNonFactGate(
  input: NonFactGateInput,
  judge?: PersonalMemoryJudge,
): Promise<CheckResult> {
  return checkWriteNonFactGate({
    ...input,
    ...(judge !== undefined ? { judge } : {}),
    requireFullGate: true,
  })
}
