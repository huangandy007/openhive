import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"

/**
 * 027 · FR-001..FR-060 → 测试标题可机核追溯（spec TDD-001）。
 *
 * 判据是**测试定义名**，不是注释/正文里顺带提到编号：后者会让「同一文件里写过
 * FR-XXX」冒充覆盖（LEARNINGS #005-18 / #006-22）。TS 认 `test/it/describe("...")`，
 * Python 认 `def test_...`（`test_frNNN_<slug>`）。
 *
 * 只扫 **027 自有的测试文件**，避免把旧 feature 的同号 `FR-XXX`（例如 010/024/026 的
 * FR-001/005/030/037）误算成 027 覆盖。扫描范围仍是任务要求的
 * `packages/opencode/test/**` 与 `skills/personal-memory/**`：前者在本目录内按
 * 文件名/路径限定为 `personal-memory` 自有用例（`test/personal-memory/*.test.ts`、
 * `test/{server/openhive-,tool/,session/,skill/}personal-memory*.test.ts`），后者
 * 整个目录都是 027 产物。排除本文件自身，避免自我满足。
 *
 * T001 落地时**故意为红**：真实覆盖全部 FR 的用例只会随各实现任务逐步出现。
 * 不要在实现任务里为了转绿而补假用例——转绿只能由真实覆盖该 FR 的用例完成；
 * T018 负责补齐缺失标题/第二期「v1 不提供」断言后转绿。
 *
 * 局限（与 026 一致的启发式）：标题含编号是「声明覆盖」，真实覆盖由用例断言与
 * 变异验证保证；本护栏只防漏登记和拿旧 feature 同号编号冒充。
 */

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const OPENCODE_TEST_DIR = join(REPO_ROOT, "packages/opencode/test")
const PERSONAL_MEMORY_SKILL_DIR = join(REPO_ROOT, "skills/personal-memory")
const SELF_PATH = resolve(import.meta.dir, "openhive-personal-memory-traceability.test.ts")

const EXPECTED_FR = Array.from({ length: 60 }, (_, index) => `FR-${String(index + 1).padStart(3, "0")}`)

/** `FR-001` / `fr_001` / `test_fr001_slug`；前后不得粘着字母数字，排除 `FR-0001`。 */
const FR_IN_NAME = /(?<![a-z0-9])fr[-_]?(\d{3})(?!\d)/gi

const TS_TEST_DEF =
  /^\s*(?:test|it|describe)\s*(?:\.\w+)?\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`)/gm
const PY_TEST_DEF = /^\s*(?:async\s+)?def\s+(test\w*)\s*\(/gm

export interface FrReference {
  readonly file: string
  readonly title: string
  readonly fr: readonly string[]
}

export function extractTsTestTitles(source: string): string[] {
  return [...source.matchAll(TS_TEST_DEF)].map((match) => match[1] ?? match[2] ?? match[3] ?? "")
}

export function extractPythonTestNames(source: string): string[] {
  return [...source.matchAll(PY_TEST_DEF)].map((match) => match[1] ?? "")
}

export function frNumbersInName(name: string): string[] {
  const numbers = new Set<string>()
  for (const match of name.matchAll(FR_IN_NAME)) {
    numbers.add(`FR-${match[1]}`)
  }
  return [...numbers].sort()
}

function normalize(path: string): string {
  return path.split(sep).join("/")
}

function walkFiles(directory: string, push: (absolute: string) => void): void {
  let stat
  try {
    stat = statSync(directory)
  } catch {
    // skills/personal-memory 由 T002 创建；T001 阶段不存在是预期状态，按 0 文件扫描。
    return
  }
  if (!stat.isDirectory()) return
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) {
      walkFiles(absolute, push)
    } else if (entry.isFile()) {
      push(absolute)
    }
  }
}

/** 027 自有测试文件：`packages/opencode/test` 下只认 personal-memory 命名；skill 目录全收。 */
export function ownedTestFiles(): string[] {
  const files: string[] = []

  walkFiles(OPENCODE_TEST_DIR, (absolute) => {
    if (resolve(absolute) === SELF_PATH) return
    const normalized = normalize(relative(OPENCODE_TEST_DIR, absolute))
    if (!normalized.endsWith(".test.ts")) return
    if (!normalized.includes("personal-memory")) return
    files.push(absolute)
  })

  walkFiles(PERSONAL_MEMORY_SKILL_DIR, (absolute) => {
    if (resolve(absolute) === SELF_PATH) return
    const normalized = normalize(absolute)
    if (normalized.endsWith(".test.ts") || normalized.endsWith(".test.tsx")) {
      files.push(absolute)
    } else if (normalized.endsWith(".py")) {
      const base = normalized.slice(normalized.lastIndexOf("/") + 1)
      if (base.startsWith("test_") || base.endsWith("_test.py")) files.push(absolute)
    }
  })

  return files.sort()
}

export function collectFrReferences(): FrReference[] {
  const references: FrReference[] = []
  for (const absolute of ownedTestFiles()) {
    const display = normalize(relative(REPO_ROOT, absolute))
    const source = readFileSync(absolute, "utf8")
    const titles = display.endsWith(".py") ? extractPythonTestNames(source) : extractTsTestTitles(source)
    for (const title of titles) {
      const fr = frNumbersInName(title)
      if (fr.length > 0) references.push({ file: display, title, fr })
    }
  }
  return references
}

export function missingFrReferences(): string[] {
  const found = new Set(collectFrReferences().flatMap((reference) => reference.fr))
  return EXPECTED_FR.filter((fr) => !found.has(fr))
}

export function coveredFrReferences(): string[] {
  const found = new Set(collectFrReferences().flatMap((reference) => reference.fr))
  return EXPECTED_FR.filter((fr) => found.has(fr))
}

describe("027 FR 追溯扫描器自检（TDD-001）", () => {
  test("扫描逻辑：TS/Python 测试定义名与 FR 编号解析正确，注释/旧 feature 同号不算覆盖", () => {
    const tsSource = [
      '// test("FR-001 注释里的假的")',
      'describe("T001 / FR-002 · 描述", () => {',
      '  test("FR-003 用例", () => {})',
      "  it('fr_004 / FR-005 多编号', () => {})",
      '  test(`FR-0006 四位不认`, () => {})',
      '  const notATest = "FR-007"',
      "})",
    ].join("\n")
    expect(extractTsTestTitles(tsSource)).toEqual([
      "T001 / FR-002 · 描述",
      "FR-003 用例",
      "fr_004 / FR-005 多编号",
      "FR-0006 四位不认",
    ])
    expect(extractTsTestTitles(tsSource).flatMap(frNumbersInName)).toEqual([
      "FR-002",
      "FR-003",
      "FR-004",
      "FR-005",
    ])

    const pySource = [
      "def helper():",
      "    pass",
      "class Tests:",
      "    def test_fr001_rule_budget(self):",
      "        pass",
      "    def test_other(self):",
      "        pass",
    ].join("\n")
    expect(extractPythonTestNames(pySource)).toEqual(["test_fr001_rule_budget", "test_other"])
    expect(frNumbersInName("test_fr001_rule_budget")).toEqual(["FR-001"])
    expect(frNumbersInName("offer123")).toEqual([])
  })

  test("扫描对象全部属于 027 自有测试，且排除追溯文件自身", () => {
    const files = ownedTestFiles()
    const relativeFiles = files.map((file) => normalize(relative(REPO_ROOT, file)))
    for (const file of relativeFiles) {
      expect(resolve(REPO_ROOT, file)).not.toBe(SELF_PATH)
      expect(
        file.startsWith("packages/opencode/test/") || file.startsWith("skills/personal-memory/"),
      ).toBe(true)
      if (file.startsWith("packages/opencode/test/")) {
        expect(file).toContain("personal-memory")
      }
    }
    // 旧 feature 的 `FR-NNN` 标题（如 010/024 的 openhive-project.test.ts）不应被收进来。
    expect(relativeFiles).not.toContain("packages/opencode/test/server/openhive-project.test.ts")
  })
})

describe("027 FR-001..FR-060 追溯（TDD-001）", () => {
  test("每条功能需求至少有一条以 FR-NNN 命名的测试标题", () => {
    const missing = missingFrReferences()
    const covered = coveredFrReferences()
    expect(
      missing,
      `FR-001..FR-060 中缺 ${missing.length} 条（当前已覆盖 ${covered.length} 条）：${missing.join(" ")}`,
    ).toEqual([])
  })
})
