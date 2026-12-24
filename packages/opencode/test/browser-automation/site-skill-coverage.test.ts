/**
 * 029 T018 · FR 覆盖审计（沿用 028 `fr-coverage.test.ts` 的覆盖校验模式）。
 *
 * 判据：
 * - 动态发现文件名含 `site-skill` 的 029 测试（限定在受约定目录内）＋ 显式清单里本 feature
 *   修改/新增、并承载 FR 标题的测试文件；
 * - 不扫本文件自身；
 * - 任何 `.skip` / `.only` / `.todo`（test/it/describe）一律失败；
 * - 每个 `test/it` 块必须有非空回调且回调体内至少一个真实 `expect(...)`/`assert(...)`
 *   （注释与字符串/模板/正则里的 `expect(` 不算，防占位/空转用例冒充覆盖）；
 * - `FR-001..FR-024` 在每个 `test/it` 定义标题中直接出现，缺任一即红（describe 标题不算）。
 *
 * 运行：`cd packages/opencode && timeout 120 bun test test/browser-automation/site-skill-coverage.test.ts`
 */

import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import * as ts from "typescript"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const SELF_RELATIVE = "packages/opencode/test/browser-automation/site-skill-coverage.test.ts"

/** 动态发现目录（递归扫；只收文件名含 `site-skill` 的测试文件）。 */
const DISCOVERY_DIRS = [
  "packages/opencode/test/browser-automation",
  "packages/opencode/test/server",
  "packages/asset-service/src",
  "packages/auth/src",
  "packages/app/src/ai-assets",
  "packages/app/src/governance",
  "packages/app/src/project",
] as const

const DISCOVERY_MARK = "site-skill"

/** 029 自有并承载 FR 标题的测试文件（相对仓库根；含 filename 不含 site-skill 的既有测试）。 */
const OWNED_TEST_FILES = [
  "packages/opencode/test/browser-automation/site-skill.test.ts",
  "packages/opencode/test/browser-automation/site-skill-mcp-wiring.test.ts",
  "packages/opencode/test/browser-automation/site-skill-migration.test.ts",
  "packages/opencode/test/browser-automation/site-skill-source.test.ts",
  "packages/opencode/test/server/openhive-asset-favorite.test.ts",
  "packages/opencode/test/server/openhive-assets.test.ts",
  "packages/opencode/test/server/openhive-assets-site-skill-gate.test.ts",
  "packages/opencode/test/server/openhive-assets-site-skill.test.ts",
  "packages/opencode/test/server/openhive-governance-assets-site-skill.test.ts",
  "packages/opencode/test/server/openhive-project-assets.test.ts",
  "packages/asset-service/src/asset.test.ts",
  "packages/asset-service/src/auto-delivery.test.ts",
  "packages/asset-service/src/governance.test.ts",
  "packages/asset-service/src/lifecycle.test.ts",
  "packages/asset-service/src/metadata.test.ts",
  "packages/asset-service/src/service.test.ts",
  "packages/asset-service/src/site-skill-gate.test.ts",
  "packages/asset-service/src/storage.test.ts",
  "packages/auth/src/asset-site-skill-migration.test.ts",
  "packages/app/src/ai-assets/asset-catalog-api.test.ts",
  "packages/app/src/ai-assets/asset-nav.test.tsx",
  "packages/app/src/ai-assets/card-meta.test.ts",
  "packages/app/src/governance/asset-api.test.ts",
  "packages/app/src/governance/asset-governance.test.tsx",
  "packages/app/src/project/capability-action-api.test.ts",
  "packages/app/src/project/capability-panel.test.tsx",
  "packages/app/src/project/capability-submit-dialog.test.tsx",
] as const

/** 覆盖清单只允许落在这些目录下（与本 feature 的测试落点一致）。 */
const ALLOWED_ROOTS = DISCOVERY_DIRS.map((dir) => `${dir}/`)

const REQUIRED_FRS = Array.from({ length: 24 }, (_, index) => `FR-${String(index + 1).padStart(3, "0")}`)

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
    let info
    try {
      info = statSync(full)
    } catch {
      continue
    }
    if (info.isDirectory()) out.push(...walkTestFiles(root, toPosix(relative(root, full))))
    else if (isTestFile(entry) && entry.includes(DISCOVERY_MARK)) {
      out.push(toPosix(relative(root, full)))
    }
  }
  return out
}

/** 动态发现 029 自有测试文件（排序去重；排除本文件）。 */
export function discoverOwnedTestFiles(root: string = REPO_ROOT): string[] {
  const files = new Set<string>()
  for (const dir of DISCOVERY_DIRS) {
    for (const file of walkTestFiles(root, dir)) files.add(file)
  }
  for (const file of OWNED_TEST_FILES) files.add(file)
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
    const ch = source[i]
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
        const c = source[i]
        if (c === "\\") {
          i += 2
          continue
        }
        if (c === "\n") break
        if (c === "[") inClass = true
        else if (c === "]") inClass = false
        else if (c === "/" && !inClass) {
          i += 1
          while (i < source.length && /[a-z]/i.test(source[i])) i += 1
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
        const c = source[i]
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
  /** 外层 describe 标题链（由外到内；顶层 test/describe 为空）。 */
  readonly ancestors: readonly string[]
}

/** 取 CallExpression 的根 callee 名（`test` / `it` / `describe`，含 `.skipIf(...)` 包装）。 */
function rootCalleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return rootCalleeName(expr.expression)
  if (ts.isCallExpression(expr)) return rootCalleeName(expr.expression)
  return undefined
}

type CallbackLike = ts.ArrowFunction | ts.FunctionExpression

function isCallbackLike(node: ts.Node): node is CallbackLike {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    isCallbackLike(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node)
  )
}

/** 嵌套函数是否会被调用：IIFE 或作为某次 CallExpression 的参数（forEach/map/Effect.gen 等）。 */
function isInvokedFunction(node: ts.FunctionLikeDeclaration): boolean {
  let current: ts.Node = node
  let parent = node.parent
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent))) {
    current = parent
    parent = parent.parent
  }
  if (parent && ts.isCallExpression(parent)) {
    if (parent.expression === current) return true
    if (parent.arguments.some((arg) => arg === current)) return true
  }
  return false
}

function isAlwaysFalsy(expr: ts.Expression): boolean {
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return true
  return ts.isNumericLiteral(expr) && Number(expr.text) === 0
}

function isAssertionCall(node: ts.CallExpression): boolean {
  const callee = node.expression
  if (ts.isIdentifier(callee)) return callee.text === "expect" || callee.text === "assert"
  if (ts.isPropertyAccessExpression(callee)) {
    return rootCalleeName(callee) === "assert" || rootCalleeName(callee) === "expect"
  }
  return false
}

/**
 * 断言可达性（I-5）：不接受只在「定义了但从未调用的嵌套函数」里出现的 expect/assert，
 * 也不接受 `if (false)` / `false ?` 死分支里的断言。
 */
function hasReachableAssertion(callback: ts.FunctionLikeDeclaration): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node) && isAssertionCall(node)) {
      found = true
      return
    }
    if (ts.isIfStatement(node) && isAlwaysFalsy(node.expression)) {
      if (node.elseStatement) visit(node.elseStatement)
      return
    }
    if (ts.isConditionalExpression(node) && isAlwaysFalsy(node.condition)) {
      visit(node.whenFalse)
      return
    }
    if (node !== callback && isFunctionLike(node) && !isInvokedFunction(node)) return
    ts.forEachChild(node, visit)
  }
  if (callback.body) visit(callback.body)
  return found
}

/** 用 TypeScript AST 检查每个 test/it 回调里的断言是否真实可达；按声明行号建表。 */
function reachableAssertionsByLine(source: string, relativePath: string): Map<number, boolean> {
  const kind = relativePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, kind)
  const result = new Map<number, boolean>()
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = rootCalleeName(node.expression)
      const first = node.arguments[0]
      if ((name === "test" || name === "it") && first !== undefined) {
        const hasStaticTitle =
          ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)
        if (hasStaticTitle) {
          const callback = node.arguments.find(
            (arg): arg is CallbackLike => isCallbackLike(arg),
          )
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
          result.set(line, callback !== undefined && hasReachableAssertion(callback))
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return result
}

const DECL_RE = /^[ \t]*(test|it|describe)((?:\.[A-Za-z_$][\w$]*)*)\s*\(/gm
const FORBIDDEN_MODIFIERS = new Set(["skip", "only", "todo"])
/** 条件包装修饰符：FR 覆盖用例禁止条件跳过；非 029 的既有平台条件测试（无 FR 编号）仍允许。 */
const CONDITIONAL_MODIFIERS = new Set(["skipIf", "todoIf", "onlyIf"])
/** 028 共享测试文件（如 `site-skill.test.ts`）的旧 describe 前缀：整组不计入 029 覆盖。 */
const IGNORED_DESCRIBE_PREFIXES = ["028 "] as const

function isUnderIgnoredDescribe(block: TestBlock): boolean {
  return block.ancestors.some((title) =>
    IGNORED_DESCRIBE_PREFIXES.some((prefix) => title.trimStart().startsWith(prefix)),
  )
}

/** 在 masked 源码里配平括号，返回与 `open` 匹配的 `)` 下标（找不到为 -1）。 */
function findClosingParen(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i += 1) {
    const c = masked[i]
    if (c === "(") depth += 1
    else if (c === ")") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function skipSpaces(source: string, index: number): number {
  let cursor = index
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1
  return cursor
}

/** 从源码里解析静态标题的 test/it/describe 声明（注释/字符串已屏蔽）。 */
export function parseTestBlocks(source: string): TestBlock[] {
  const masked = maskSource(source)
  const parsed: Omit<TestBlock, "ancestors">[] = []
  const ranges: { start: number; end: number; kind: "test" | "describe"; title: string }[] = []
  for (const match of masked.matchAll(DECL_RE)) {
    const rawName = match[1]
    const modifiers = (match[2] ?? "")
      .split(".")
      .map((item) => item.trim())
      .filter((item) => item !== "")
    let openIndex = match.index + match[0].length - 1
    const line = source.slice(0, match.index).split(/\r?\n/).length
    // 条件包装如 `test.skipIf(cond)("标题", fn)`：标题/回调在第二层括号里。
    let cursor = skipSpaces(source, openIndex + 1)
    if (source[cursor] !== '"' && source[cursor] !== "'" && source[cursor] !== "`") {
      const firstClose = findClosingParen(masked, openIndex)
      if (firstClose !== -1) {
        const after = skipSpaces(source, firstClose + 1)
        if (source[after] === "(") {
          openIndex = after
          cursor = skipSpaces(source, openIndex + 1)
        }
      }
    }
    // 标题字符串从原始源码同一位置读取（masked 中内容已是空格）。
    const quote = source[cursor]
    let title = ""
    if (quote === '"' || quote === "'" || quote === "`") {
      const start = cursor + 1
      let end = start
      while (end < source.length) {
        const c = source[end]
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
    const closeIndex = findClosingParen(masked, openIndex)
    const bodyMasked = closeIndex === -1 ? "" : masked.slice(openIndex + 1, closeIndex)
    const compact = bodyMasked.replace(/\s+/g, "")
    // 断言必须真实出现在回调体内（注释/字符串已在 masked 中清空）。
    const hasAssert =
      /\bexpect\s*\(/.test(bodyMasked) || /\bassert\s*\(/.test(bodyMasked) || /\bassert\.[A-Za-z_$]/.test(bodyMasked)
    const kind = rawName === "describe" ? "describe" : "test"
    parsed.push({
      kind,
      name: rawName,
      modifiers,
      title,
      line,
      hasBody: closeIndex !== -1 && compact.length > 0,
      hasAssert,
    })
    ranges.push({ start: match.index, end: closeIndex === -1 ? openIndex : closeIndex, kind, title })
  }
  const describes = ranges.filter((range) => range.kind === "describe")
  return parsed.map((block, index) => {
    const range = ranges[index]
    const ancestors = describes
      .filter((describe) => describe.start < range.start && describe.end > range.end)
      .map((describe) => describe.title)
    return { ...block, ancestors }
  })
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
  const reachable = reachableAssertionsByLine(source, relativePath)
  const frs = new Set<string>()
  // 全局兜底：任何位置出现 test/it/describe 的 skip/only/todo 都拒绝。
  for (const forbidden of masked.matchAll(/\b(test|it|describe)((?:\.[A-Za-z_$][\w$]*)*)\.(skip|only|todo)\b/g)) {
    const line = masked.slice(0, forbidden.index).split(/\r?\n/).length
    problems.push(`${relativePath}:${line} 出现禁止的 .${forbidden[3]}`)
  }
  for (const block of blocks) {
    const label = `${relativePath}:${block.line} ${block.kind}(${JSON.stringify(block.title)})`
    const 有条件修饰符 = block.modifiers.filter((modifier) => CONDITIONAL_MODIFIERS.has(modifier))
    for (const modifier of block.modifiers) {
      if (FORBIDDEN_MODIFIERS.has(modifier)) problems.push(`${label} 使用禁止修饰符 .${modifier}`)
    }
    if (有条件修饰符.length > 0) {
      const 属于029 =
        block.kind === "describe"
          ? true
          : /\bFR-\d{3}\b/.test(block.title) || block.ancestors.some((title) => title.trimStart().startsWith("029 "))
      if (属于029) {
        for (const modifier of 有条件修饰符) problems.push(`${label} 使用禁止的条件修饰符 .${modifier}`)
      }
    }
    if (block.kind !== "test") continue
    // 共享测试文件里的 028 describe 整组不属于 029 自有覆盖（其 FR-017/FR-018 编号含义与 029 不同）。
    if (isUnderIgnoredDescribe(block)) continue
    if (block.title.trim() === "") problems.push(`${label} 标题为空`)
    if (!block.hasBody) problems.push(`${label} 回调体为空（占位用例）`)
    const astReachable = reachable.get(block.line)
    const hasAssert = astReachable === undefined ? block.hasAssert : astReachable
    if (!hasAssert) problems.push(`${label} 回调体内没有 expect/assert（空转/死分支用例）`)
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

/** 缺任一 FR 即返回该 FR 清单（供覆盖盘点与红态自证共用）。 */
export function missingRequiredFrs(covered: ReadonlySet<string> | ReadonlyMap<string, unknown>): string[] {
  return REQUIRED_FRS.filter((fr) => !covered.has(fr))
}

describe("029 T018 · FR 覆盖审计", () => {
  test("FR-001..FR-024 每个 FR 至少有一条 029 自有 test/it 定义标题直接覆盖", () => {
    const { coverage, problems, files } = collectCoverage()
    if (problems.length > 0) {
      throw new Error(`029 自有测试存在 TDD 完整性问题（共 ${problems.length} 条）：\n${problems.join("\n")}`)
    }
    // 文件集合必须与显式登记清单精确一致：新增/删除 029 测试文件时审计门必红，不能靠 >= 数字放行。
    expect(files).toEqual([...OWNED_TEST_FILES].sort())
    const covered = new Set<string>()
    for (const [fr, paths] of coverage.entries()) {
      if (paths.length > 0) covered.add(fr)
    }
    const missing = missingRequiredFrs(covered)
    if (missing.length > 0) {
      throw new Error(`缺少 FR 用例标题（共 ${missing.length} 条）：${missing.join(", ")}`)
    }
    expect({ missing, covered: REQUIRED_FRS.length }).toEqual({ missing: [], covered: 24 })
    for (const fr of REQUIRED_FRS) {
      expect(coverage.get(fr)?.length ?? 0).toBeGreaterThan(0)
    }
  })

  test("覆盖清单发现 029 自有测试文件，全部存在、位于约定目录且不扫本文件", () => {
    const files = discoverOwnedTestFiles()
    expect(files.includes(SELF_RELATIVE)).toBe(false)
    expect(files).toContain("packages/opencode/test/browser-automation/site-skill-source.test.ts")
    expect(files).toContain("packages/opencode/test/browser-automation/site-skill-mcp-wiring.test.ts")
    expect(files).toContain("packages/opencode/test/server/openhive-governance-assets-site-skill.test.ts")
    expect(files).toContain("packages/opencode/test/server/openhive-asset-favorite.test.ts")
    expect(files).toContain("packages/asset-service/src/site-skill-gate.test.ts")
    expect(files).toContain("packages/auth/src/asset-site-skill-migration.test.ts")
    expect(files).toContain("packages/app/src/governance/asset-governance.test.tsx")
    expect(files).toContain("packages/app/src/project/capability-submit-dialog.test.tsx")
    expect(new Set(files).size).toBe(files.length)
    for (const file of files) {
      expect(ALLOWED_ROOTS.some((root) => file.startsWith(root)), `${file} 不在约定目录内`).toBe(true)
      expect(statSync(resolve(REPO_ROOT, file)).isFile()).toBe(true)
    }
    const { coverage } = collectCoverage()
    const coveredFiles = new Set([...coverage.values()].flat())
    for (const file of coveredFiles) {
      expect(files.includes(file)).toBe(true)
    }
  })

  test("FR-001 缺任一 FR 即红：missingRequiredFrs 对缺失项直接报出", () => {
    const allButLast = new Set(REQUIRED_FRS.filter((fr) => fr !== "FR-024"))
    expect(missingRequiredFrs(allButLast)).toEqual(["FR-024"])
    expect(missingRequiredFrs(new Map(REQUIRED_FRS.map((fr) => [fr, 1])))).toEqual([])
    expect(missingRequiredFrs(new Set())).toEqual([...REQUIRED_FRS])
  })

  test("FR-001 占位/空体/无断言用例被覆盖校验拒绝（注释/字符串里的 expect 不算）", () => {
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

    // I-5：断言藏在「定义了但没调用」的嵌套函数或 `if (false)` 死分支里，不算真实覆盖。
    const deadAssertions = `
      test("FR-008 嵌套未调用", () => {
        const fake = () => { expect(1).toBe(1) }
        void fake
      })
      test("FR-008 死分支", () => {
        if (false) { expect(1).toBe(1) }
      })
    `
    const deadAnalysis = analyzeTestSource("x.test.ts", deadAssertions)
    expect(deadAnalysis.problems.filter((item) => item.includes("没有 expect/assert")).length).toBe(2)

    const invokedCallback = `
      test("FR-008 回调可达", () => {
        ;[1, 2].forEach((value) => { expect(value).toBeGreaterThan(0) })
      })
    `
    expect(analyzeTestSource("x.test.ts", invokedCallback).problems).toEqual([])
  })

  test("FR-001/fix wave2 skip / only / todo（test/it/describe）一律拒绝；describe 标题不计入 FR 覆盖", () => {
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

    const describeOnly = `
      describe("FR-006 只在 describe 里出现", () => {
        test("没有编号", () => { expect(1).toBe(1) })
      })
    `
    expect(analyzeTestSource("x.test.ts", describeOnly).frs).toEqual([])

    const conditional = `
      test.skipIf(process.env.CROSS_VOLUME_ROOT === undefined)("FR-007 条件包装", () => {
        expect(1).toBe(1)
      })
    `
    // FR 覆盖用例禁止条件跳过（I-5）：条件跳过会让「标题在、实际没跑」冒充已覆盖。
    const conditionalAnalysis = analyzeTestSource("x.test.ts", conditional)
    expect(conditionalAnalysis.problems.some((item) => item.includes("skipIf"))).toBe(true)
    expect(conditionalAnalysis.frs).toEqual(["FR-007"])

    const describeConditional = `
      describe.skipIf(process.platform !== "linux")("029 T999 · 条件组（FR-008）", () => {
        test("FR-008 条件组内用例", () => { expect(1).toBe(1) })
      })
    `
    expect(analyzeTestSource("x.test.ts", describeConditional).problems.some((item) => item.includes("skipIf"))).toBe(
      true,
    )

    // 既有非 FR 的平台条件用例（例如 storage.test.ts 的跨卷 skipIf）不属于 029 覆盖，不误伤。
    const existingNonFr = `
      test.skipIf(process.platform === "win32")("跨卷平台条件", () => {
        expect(1).toBe(1)
      })
    `
    expect(analyzeTestSource("x.test.ts", existingNonFr).problems).toEqual([])
  })

  test("FR-017 028 共享 describe 内的旧 FR-017/FR-018 不计入 029 覆盖，029 describe 照常计入", () => {
    const shared = `
      describe("028 T013 · 旧能力（FR-017 / FR-018）", () => {
        test("FR-017 旧用例", () => { expect(1).toBe(1) })
        test("FR-018 旧用例", () => { expect(1).toBe(1) })
        describe("嵌套旧子组", () => {
          test("FR-018 嵌套旧用例", () => { expect(1).toBe(1) })
        })
      })
      describe("029 T003 · 站点技能上限（FR-002 / FR-004）", () => {
        test("FR-002/FR-004 新用例", () => { expect(1).toBe(1) })
      })
      describe("029 T012 · 读者解析（FR-015）", () => {
        test("FR-015 新用例", () => { expect(1).toBe(1) })
      })
    `
    const analysis = analyzeTestSource("shared.test.ts", shared)
    expect(analysis.problems).toEqual([])
    expect([...analysis.frs].sort()).toEqual(["FR-002", "FR-004", "FR-015"])
    const blocks = parseTestBlocks(shared)
    const nested = blocks.find((block) => block.title === "FR-018 嵌套旧用例")
    expect(nested?.ancestors.length).toBe(2)
  })
})
