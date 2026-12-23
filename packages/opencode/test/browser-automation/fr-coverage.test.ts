/**
 * 028 T018 + fix wave2 · FR 覆盖校验（TDD-001 / TDD-009）。
 *
 * 判据加固（fix wave2）：
 * - 动态发现 028 自有测试：`packages/*\/test/browser-automation`、`packages/browser-bridge/test`、
 *   `packages/app/src/browser-automation`（递归）＋ 本 feature 修改的既有测试文件（显式清单）；
 * - 不扫本文件自身；
 * - 任何 `.skip` / `.only` / `.todo`（test/it/describe）一律失败；
 * - 每个 `test/it` 块必须有非空回调且回调体内至少一个真实 `expect(...)`/`assert(...)`（注释与字符串内的
 *   `expect(` 不算，防「占位/空转」用例冒充覆盖）；
 * - FR-001..FR-028 缺任一即红。
 *
 * 运行：`cd packages/opencode && timeout 120 bun test test/browser-automation/fr-coverage.test.ts`
 */

import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const SELF_RELATIVE = "packages/opencode/test/browser-automation/fr-coverage.test.ts"

/** 固定发现目录（相对仓库根；递归扫 `.test.ts` / `.test.tsx`）。 */
const FIXED_DISCOVERY_DIRS = [
  "packages/browser-bridge/test",
  "packages/app/src/browser-automation",
] as const

/** 本 feature 修改过的既有测试文件（不在上方专属目录内；相对仓库根）。 */
const MODIFIED_TEST_FILES = [
  "packages/auth/src/browser-automation.test.ts",
  "packages/auth/src/browser-bridge.test.ts",
  "packages/auth/src/audit.test.ts",
  "packages/core/test/access-session.test.ts",
  "packages/core/test/skill/reserved.test.ts",
  "packages/opencode/test/config/openhive-mcp-replace.test.ts",
  "packages/opencode/test/server/openhive-access-mcp.test.ts",
  "packages/opencode/test/server/openhive-governance-audit-log.test.ts",
  "packages/opencode/test/session/openhive-mcp-identity.test.ts",
  "packages/app/src/context/permission-auto-respond.test.ts",
  "packages/app/src/pages/session/composer/session-permission-dock.test.tsx",
  "packages/app/src/ai-session/session-docks.test.tsx",
] as const

const REQUIRED_FRS = Array.from({ length: 28 }, (_, index) => `FR-${String(index + 1).padStart(3, "0")}`)

function toPosix(path: string): string {
  return path.split("\\").join("/")
}

function isTestFile(name: string): boolean {
  return name.endsWith(".test.ts") || name.endsWith(".test.tsx")
}

function walkTestFiles(root: string, dir: string): string[] {
  const out: string[] = []
  const current = resolve(root, dir)
  let entries: string[]
  try {
    entries = readdirSync(current)
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(current, entry)
    const info = statSync(full)
    if (info.isDirectory()) out.push(...walkTestFiles(root, toPosix(relative(root, full))))
    else if (isTestFile(entry)) out.push(toPosix(relative(root, full)))
  }
  return out
}

/** 动态发现本 feature 自有测试文件（排序去重；排除本文件；含 packages/*\/test/browser-automation）。 */
export function discoverOwnedTestFiles(root: string = REPO_ROOT): string[] {
  const files = new Set<string>()
  const discoveryDirs: string[] = [...FIXED_DISCOVERY_DIRS]
  try {
    for (const name of readdirSync(resolve(root, "packages"))) {
      const relativeDir = `packages/${name}/test/browser-automation`
      try {
        if (statSync(resolve(root, relativeDir)).isDirectory()) discoveryDirs.push(relativeDir)
      } catch {
        // 无该目录则跳过。
      }
    }
  } catch {
    // packages 不存在时仅用固定目录（测试会因缺文件报问题）。
  }
  for (const dir of discoveryDirs) {
    for (const file of walkTestFiles(root, dir)) files.add(file)
  }
  for (const file of MODIFIED_TEST_FILES) files.add(file)
  files.delete(SELF_RELATIVE)
  return [...files].sort()
}

/**
 * 把注释 / 字符串 / 模板字符串 / 常见正则字面量替换为空格（保留长度和换行），
 * 用于在不受字面量干扰的前提下定位测试声明、配平括号与检查断言。
 */
function maskSource(source: string): string {
  const chars = source.split("")
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i += 1) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " "
  }
  let i = 0
  let lastSignificant = ""
  let lastWord = ""
  let word = ""
  const pushWord = () => {
    if (word !== "") lastWord = word
    word = ""
  }
  const regexAllowedAfter = () =>
    lastSignificant === "" ||
    "([{:;,=!&|?+-*%^~<>".includes(lastSignificant) ||
    ["return", "case", "throw", "typeof", "delete", "void", "in", "of", "new", "yield", "await"].includes(lastWord)

  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === "/" && next === "/") {
      const start = i
      i += 2
      while (i < source.length && source[i] !== "\n") i += 1
      blank(start, i)
      continue
    }
    if (ch === "/" && next === "*") {
      const start = i
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i = Math.min(source.length, i + 2)
      blank(start, i)
      continue
    }
    if (ch === "/" && regexAllowedAfter()) {
      const start = i
      i += 1
      let inClass = false
      let closed = false
      while (i < source.length) {
        const c = source[i]!
        if (c === "\\") {
          i += 2
          continue
        }
        if (c === "\n") break
        if (c === "[") inClass = true
        else if (c === "]") inClass = false
        else if (c === "/" && !inClass) {
          i += 1
          while (i < source.length && /[a-z]/i.test(source[i]!)) i += 1
          closed = true
          break
        }
        i += 1
      }
      if (closed) {
        blank(start, i)
        lastSignificant = "r"
        lastWord = ""
        pushWord()
        continue
      }
      // 不是合法正则：退回按普通字符处理。
      i = start
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      const start = i
      i += 1
      while (i < source.length) {
        const c = source[i]!
        if (c === "\\") {
          i += 2
          continue
        }
        if (c === quote) {
          i += 1
          break
        }
        i += 1
      }
      blank(start, i)
      lastSignificant = "s"
      lastWord = ""
      pushWord()
      continue
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      word += ch
      lastSignificant = ch
    } else {
      pushWord()
      if (!/\s/.test(ch)) {
        lastSignificant = ch
        lastWord = ""
      }
    }
    i += 1
  }
  return chars.join("")
}

interface TestBlock {
  readonly kind: "test" | "describe"
  readonly name: string
  readonly modifiers: readonly string[]
  readonly title: string
  readonly line: number
  readonly hasBody: boolean
  readonly hasAssert: boolean
}

const DECL_RE = /^[ \t]*(test|it|describe)((?:\.[A-Za-z_$][\w$]*)*)\s*\(/gm
const FORBIDDEN_MODIFIERS = new Set(["skip", "only", "todo"])

/** 从源码里解析静态标题的 test/it/describe 声明（注释/字符串已屏蔽）。 */
export function parseTestBlocks(source: string): TestBlock[] {
  const masked = maskSource(source)
  const blocks: TestBlock[] = []
  for (const match of masked.matchAll(DECL_RE)) {
    const rawName = match[1]!
    const modifiers = (match[2] ?? "")
      .split(".")
      .map((item) => item.trim())
      .filter((item) => item !== "")
    const openIndex = match.index! + match[0].length - 1
    const line = source.slice(0, match.index!).split(/\r?\n/).length
    // 标题字符串从原始源码同一位置读取（masked 中内容已是空格）。
    let cursor = openIndex + 1
    while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1
    const quote = source[cursor]
    let title = ""
    if (quote === '"' || quote === "'" || quote === "`") {
      const start = cursor + 1
      let end = start
      while (end < source.length) {
        const c = source[end]!
        if (c === "\\") {
          end += 2
          continue
        }
        if (c === quote) break
        end += 1
      }
      title = source.slice(start, end)
    }
    // 配平调用括号（masked 中括号只可能来自代码）。
    let depth = 0
    let closeIndex = -1
    for (let i = openIndex; i < masked.length; i += 1) {
      const c = masked[i]!
      if (c === "(") depth += 1
      else if (c === ")") {
        depth -= 1
        if (depth === 0) {
          closeIndex = i
          break
        }
      }
    }
    const bodyMasked = closeIndex === -1 ? "" : masked.slice(openIndex + 1, closeIndex)
    const compact = bodyMasked.replace(/\s+/g, "")
    // 断言必须真实出现在回调体内（注释/字符串已在 masked 中清空）。
    const hasAssert = /\bexpect\s*\(/.test(bodyMasked) || /\bassert\s*\(/.test(bodyMasked) || /\bassert\.[A-Za-z_$]/.test(bodyMasked)
    blocks.push({
      kind: rawName === "describe" ? "describe" : "test",
      name: rawName,
      modifiers,
      title,
      line,
      hasBody: closeIndex !== -1 && compact.length > 0,
      hasAssert,
    })
  }
  return blocks
}

export interface SourceAnalysis {
  readonly frs: readonly string[]
  readonly problems: readonly string[]
}

/** 分析单个测试源码：收集 FR 编号并报告 skip/only/todo、空体、无断言等问题。 */
export function analyzeTestSource(relativePath: string, source: string): SourceAnalysis {
  const masked = maskSource(source)
  const problems: string[] = []
  const blocks = parseTestBlocks(source)
  const frs = new Set<string>()
  // 全局兜底：任何位置出现 test/it/describe 的 skip/only/todo 都拒绝。
  for (const forbidden of masked.matchAll(/\b(test|it|describe)((?:\.[A-Za-z_$][\w$]*)*)\.(skip|only|todo)\b/g)) {
    const line = masked.slice(0, forbidden.index!).split(/\r?\n/).length
    problems.push(`${relativePath}:${line} 出现禁止的 .${forbidden[3]}`)
  }
  for (const block of blocks) {
    const label = `${relativePath}:${block.line} ${block.kind}(${JSON.stringify(block.title)})`
    for (const modifier of block.modifiers) {
      if (FORBIDDEN_MODIFIERS.has(modifier)) problems.push(`${label} 使用禁止修饰符 .${modifier}`)
    }
    if (block.kind !== "test") continue
    if (block.title.trim() === "") problems.push(`${label} 标题为空`)
    if (!block.hasBody) problems.push(`${label} 回调体为空（占位用例）`)
    if (!block.hasAssert) problems.push(`${label} 回调体内没有 expect/assert（空转用例）`)
    for (const hit of block.title.matchAll(/\bFR-(\d{3})\b/g)) {
      frs.add(`FR-${hit[1]}`)
    }
  }
  return { frs: [...frs], problems }
}

function collectCoverage(root: string = REPO_ROOT): {
  coverage: Map<string, string[]>
  problems: string[]
  files: string[]
} {
  const files = discoverOwnedTestFiles(root)
  const coverage = new Map<string, string[]>()
  const problems: string[] = []
  for (const relativePath of files) {
    let source: string
    try {
      source = readFileSync(resolve(root, relativePath), "utf8")
    } catch {
      problems.push(`${relativePath} 不存在或无法读取`)
      continue
    }
    const analysis = analyzeTestSource(relativePath, source)
    problems.push(...analysis.problems)
    for (const fr of analysis.frs) {
      const entries = coverage.get(fr) ?? []
      entries.push(relativePath)
      coverage.set(fr, entries)
    }
  }
  return { coverage, problems, files }
}

describe("028 T018 + fix wave2 · FR 覆盖校验", () => {
  test("FR-001..FR-028 每个 FR 至少有一条 028 自有测试定义标题直接覆盖", () => {
    const { coverage, problems, files } = collectCoverage()
    if (problems.length > 0) {
      throw new Error(`028 自有测试存在 TDD 完整性问题（共 ${problems.length} 条）：\n${problems.join("\n")}`)
    }
    expect(files.length).toBeGreaterThan(25)
    const missing = REQUIRED_FRS.filter((fr) => (coverage.get(fr)?.length ?? 0) === 0)
    if (missing.length > 0) {
      throw new Error(`缺少 FR 用例标题（共 ${missing.length} 条）：${missing.join(", ")}`)
    }
    expect({ missing, covered: REQUIRED_FRS.length }).toEqual({ missing: [], covered: 28 })
    for (const fr of REQUIRED_FRS) {
      expect(coverage.get(fr)?.length ?? 0).toBeGreaterThan(0)
    }
  })

  test("覆盖清单动态发现 028 自有测试文件，且所有文件都存在", () => {
    const files = discoverOwnedTestFiles()
    expect(files.includes(SELF_RELATIVE)).toBe(false)
    expect(files).toContain("packages/browser-bridge/test/page-snapshot-script.test.ts")
    expect(files).toContain("packages/browser-bridge/test/tools.test.ts")
    expect(files).toContain("packages/opencode/test/browser-automation/relay-tools.test.ts")
    expect(files).toContain("packages/app/src/browser-automation/onboarding-card.test.tsx")
    expect(files).toContain("packages/app/src/context/permission-auto-respond.test.ts")
    expect(new Set(files).size).toBe(files.length)
    for (const file of files) {
      expect(statSync(resolve(REPO_ROOT, file)).isFile()).toBe(true)
    }
    const { coverage } = collectCoverage()
    const coveredFiles = new Set([...coverage.values()].flat())
    for (const file of coveredFiles) {
      expect(files.includes(file)).toBe(true)
    }
  })

  test("FR-001/fix wave2 占位/空体/无断言用例被覆盖校验拒绝（注释/字符串里的 expect 不算）", () => {
    const placeholder = `
      test("FR-001 占位用例", () => {})
    `
    expect(analyzeTestSource("x.test.ts", placeholder).problems.length).toBeGreaterThan(0)

    const fakeExpectInComment = `
      test("FR-002 注释冒充", () => {
        // expect(1).toBe(1)
        const text = "expect(1).toBe(1)"
        void text
      })
    `
    const commentAnalysis = analyzeTestSource("x.test.ts", fakeExpectInComment)
    expect(commentAnalysis.frs).toEqual(["FR-002"])
    expect(commentAnalysis.problems.some((item) => item.includes("没有 expect/assert"))).toBe(true)

    const valid = `
      test("FR-003 正常用例", () => {
        const value = 1
        expect(value).toBe(1)
      })
    `
    const validAnalysis = analyzeTestSource("x.test.ts", valid)
    expect(validAnalysis.problems).toEqual([])
    expect(validAnalysis.frs).toEqual(["FR-003"])

    const withRegexAndTemplate = `
      test("FR-004 含正则与模板", async () => {
        const re = /expect\\(/g
        const text = \`template } ) expect(1)\`
        expect(re.test(text)).toBe(true)
      })
    `
    expect(analyzeTestSource("x.test.ts", withRegexAndTemplate).problems).toEqual([])
  })

  test("FR-001/fix wave2 skip / only / todo（test/it/describe）一律拒绝", () => {
    for (const declaration of [
      `test.skip("FR-005 跳过", () => { expect(1).toBe(1) })`,
      `it.only("FR-005 独占", () => { expect(1).toBe(1) })`,
      `test.todo("FR-005 待办")`,
      `describe.skip("组", () => { test("FR-005", () => { expect(1).toBe(1) }) })`,
      `test("FR-005 正常", () => { expect(1).toBe(1) })\ntest.skip("占位", () => {})`,
    ]) {
      const analysis = analyzeTestSource("x.test.ts", declaration)
      expect(analysis.problems.length).toBeGreaterThan(0)
    }
  })
})
