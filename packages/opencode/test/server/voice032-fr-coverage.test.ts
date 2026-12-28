import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"

/**
 * 032 T016 / TDD-001 FR 覆盖守卫（voice-glossary）。
 *
 * 覆盖方法（有意从源码文本抽取，而不是反射 bun 运行时，以便静态检查且不执行其它用例）：
 * 1. 只扫描本 feature 自有/修改的测试文件，使用固定显式清单 `FEATURE_TEST_FILES`；
 * 2. 只解析 `test(...)` / `it(...)` 的标题字符串，**不解析 `describe(...)` 标题本身**，
 *    并跳过注释与字符串，因此注释里的 `FR-NNN` 或仅写在 describe 标题里的编号都不算「用例直接覆盖」；
 * 3. 禁用/条件/仅运行/预期失败的定义不计直接覆盖：`.skip` / `.todo` / `.only` / `.skipIf` / `.todoIf` /
 *    `.if` / `.onlyIf` / `.failing` / `.failingIf`，以及 `xdescribe` / `xtest` / `xit` / `fdescribe` / `fit`；
 *    describe 上的禁用/仅运行修饰会传播给其回调体内的全部测试（含嵌套套件）；
 * 4. 额外守卫断言扫描范围内不应出现上述禁用定义，避免 `.todo("[FR-001]")` / `.if(false)` 之类的假绿；
 * 5. 标题里出现 `FR-NNN`（有无方括号均按编号识别）即计为该 FR 的直接覆盖；
 * 6. FR-001..FR-024 任一缺失即红，失败值列出缺失编号；
 * 7. 分母守卫（#013-03）：固定清单非空、每个文件可读且至少贡献一条用例标题、解析到的用例标题总数
 *    不小于 FR 总数，防止扫描为空/文件清单漂移时「一个都没有所以没缺」的假绿。
 */

const REPO_ROOT = resolve(import.meta.dir, "../../../..")

/** 本 feature 自有/修改的测试文件（相对仓库根，固定显式清单，不含本守卫文件）。 */
export const FEATURE_TEST_FILES = [
  "packages/auth/src/voice-glossary.test.ts",
  "packages/opencode/test/server/openhive-voice-glossary-store.test.ts",
  "packages/opencode/test/server/openhive-voice-glossary-route.test.ts",
  "packages/opencode/test/server/openhive-voice-proofread.test.ts",
  "packages/opencode/test/server/openhive-voice-proofread-prompt.test.ts",
  "packages/opencode/test/server/openhive-voice-proofread-route.test.ts",
  "packages/opencode/test/server/openhive-voice-proofread-context.test.ts",
  "packages/opencode/test/server/openhive-voice-proofread-thinking.test.ts",
  "packages/opencode/test/server/openhive-voice-structure.test.ts",
  "packages/opencode/test/server/openhive-voice-structure-prompt.test.ts",
  "packages/opencode/test/server/openhive-voice-structure-route.test.ts",
  "packages/opencode/test/server/voice032-defaults.test.ts",
  "packages/app/src/voice/glossary-api.test.ts",
  "packages/app/src/center/views/richtext/voice-glossary-dialog.test.tsx",
  "packages/app/src/center/views/richtext/voice-panel.test.tsx",
  "packages/app/src/center/views/richtext/voice-richtext.test.tsx",
  "packages/app/src/components/settings-v2/glossary.test.tsx",
] as const

export const FR总数 = 24
export const 期望FR = Array.from({ length: FR总数 }, (_, 序号) => `FR-${String(序号 + 1).padStart(3, "0")}`)

const 标识符起始 = /[A-Za-z_$]/
const 标识符字符 = /[A-Za-z0-9_$]/
const 空白字符 = /\s/

function 跳过空白(source: string, start: number): number {
  let i = start
  while (i < source.length && 空白字符.test(source[i])) i++
  return i
}

function 跳过注释(source: string, start: number): number | undefined {
  if (source[start] !== "/") return undefined
  if (source[start + 1] === "/") {
    let i = start + 2
    while (i < source.length && source[i] !== "\n") i++
    return i
  }
  if (source[start + 1] === "*") {
    let i = start + 2
    while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++
    return Math.min(i + 2, source.length)
  }
  return undefined
}

function 读字符串字面量(source: string, start: number): { 值: string; 结束: number } | undefined {
  const 引号 = source[start]
  if (引号 !== '"' && 引号 !== "'" && 引号 !== "`") return undefined
  let 值 = ""
  let i = start + 1
  while (i < source.length) {
    const 字 = source[i]
    if (字 === "\\") {
      值 += source[i + 1] ?? ""
      i += 2
      continue
    }
    if (字 === 引号) return { 值, 结束: i + 1 }
    值 += 字
    i++
  }
  return undefined
}

function 跳过括号(source: string, start: number): number {
  let 深度 = 0
  let i = start
  while (i < source.length) {
    const 注释结束 = 跳过注释(source, i)
    if (注释结束 !== undefined) {
      i = 注释结束
      continue
    }
    const 字 = source[i]
    if (字 === '"' || 字 === "'" || 字 === "`") {
      const 串 = 读字符串字面量(source, i)
      i = 串 ? 串.结束 : i + 1
      continue
    }
    if (字 === "(") 深度++
    if (字 === ")") {
      深度--
      if (深度 === 0) return i + 1
    }
    i++
  }
  return i
}

function 配对花括号(source: string, start: number): number {
  let 深度 = 0
  let i = start
  while (i < source.length) {
    const 注释结束 = 跳过注释(source, i)
    if (注释结束 !== undefined) {
      i = 注释结束
      continue
    }
    const 字 = source[i]
    if (字 === '"' || 字 === "'" || 字 === "`") {
      const 串 = 读字符串字面量(source, i)
      i = 串 ? 串.结束 : i + 1
      continue
    }
    if (字 === "{") 深度++
    if (字 === "}") {
      深度--
      if (深度 === 0) return i + 1
    }
    i++
  }
  return i
}

interface 范围 {
  起: number
  止: number
}

/** 从 describe 标题字符串之后找回调体 `{...}` 的范围；无回调（如 describe.todo）返回 undefined。 */
function 取回调体范围(source: string, 标题结束: number): 范围 | undefined {
  let i = 标题结束
  while (i < source.length) {
    const 注释结束 = 跳过注释(source, i)
    if (注释结束 !== undefined) {
      i = 注释结束
      continue
    }
    if (空白字符.test(source[i])) {
      i++
      continue
    }
    break
  }
  if (source[i] !== ",") return undefined
  i++
  while (i < source.length) {
    const 注释结束 = 跳过注释(source, i)
    if (注释结束 !== undefined) {
      i = 注释结束
      continue
    }
    const 字 = source[i]
    if (字 === '"' || 字 === "'" || 字 === "`") {
      const 串 = 读字符串字面量(source, i)
      i = 串 ? 串.结束 : i + 1
      continue
    }
    if (字 === "{") return { 起: i, 止: 配对花括号(source, i) }
    i++
  }
  return undefined
}

interface 原始定义 {
  标题: string
  修饰: string[]
  种类: "test" | "describe"
  位置: number
}

export interface 测试定义 {
  标题: string
  修饰: string[]
  种类: "test" | "describe"
}

const 带参修饰 = new Set(["each", "skipIf", "todoIf", "if", "onlyIf", "failingIf"])

const 禁用修饰名 = new Set([
  "skip",
  "todo",
  "only",
  "if",
  "onlyIf",
  "failing",
  "failingIf",
  "xdescribe",
  "xtest",
  "xit",
  "fdescribe",
  "fit",
])

function 属于禁用修饰(修饰: string[]): boolean {
  return 修饰.some((名) => 禁用修饰名.has(名) || 名.startsWith("skipIf") || 名.startsWith("todoIf"))
}

function 读修饰链(source: string, 标识结束: number): { 修饰: string[]; 结束: number } {
  let k = 跳过空白(source, 标识结束)
  const 修饰: string[] = []
  while (source[k] === ".") {
    let m = k + 1
    while (m < source.length && 标识符字符.test(source[m])) m++
    const 名称 = source.slice(k + 1, m)
    修饰.push(名称)
    k = 跳过空白(source, m)
    if (带参修饰.has(名称) && source[k] === "(") {
      k = 跳过空白(source, 跳过括号(source, k))
    }
  }
  return { 修饰, 结束: k }
}

/**
 * 线性扫描源码，收集 `test`/`it`/`describe`（含 `xtest`/`xit`/`xdescribe`）定义与禁用 describe 回调体区间。
 * 注释、字符串不进入结果；条件/跳过/仅运行/预期失败/x 前缀由 `属于禁用修饰` 判断。
 */
function 解析测试源(source: string): { 定义: 原始定义[]; 禁用区间: 范围[] } {
  const 定义: 原始定义[] = []
  const 禁用区间: 范围[] = []
  let i = 0
  while (i < source.length) {
    const 注释结束 = 跳过注释(source, i)
    if (注释结束 !== undefined) {
      i = 注释结束
      continue
    }
    const 字 = source[i]
    if (字 === '"' || 字 === "'" || 字 === "`") {
      const 串 = 读字符串字面量(source, i)
      i = 串 ? 串.结束 : i + 1
      continue
    }
    if (!标识符起始.test(字)) {
      i++
      continue
    }

    const 前一个 = i > 0 ? source[i - 1] : ""
    const 位置 = i
    let j = i
    while (j < source.length && 标识符字符.test(source[j])) j++
    const 词 = source.slice(i, j)
    i = j
    if (前一个 === ".") continue

    let 种类: 原始定义["种类"] | undefined
    const 前缀修饰: string[] = []
    if (词 === "describe" || 词 === "xdescribe" || 词 === "fdescribe") {
      种类 = "describe"
      if (词 === "xdescribe" || 词 === "fdescribe") 前缀修饰.push(词)
    } else if (词 === "test" || 词 === "xtest" || 词 === "fit" || 词 === "it" || 词 === "xit") {
      种类 = "test"
      if (词 === "xtest" || 词 === "fit" || 词 === "xit") 前缀修饰.push(词)
    } else {
      continue
    }

    const 链 = 读修饰链(source, j)
    const 修饰 = [...前缀修饰, ...链.修饰]
    let k = 链.结束
    if (source[k] !== "(") continue
    k = 跳过空白(source, k + 1)
    const 串 = 读字符串字面量(source, k)
    if (!串) continue
    i = 串.结束

    定义.push({ 标题: 串.值, 修饰, 种类, 位置 })
    if (种类 === "describe" && 属于禁用修饰(修饰)) {
      const 体 = 取回调体范围(source, 串.结束)
      if (体) 禁用区间.push(体)
    }
  }
  return { 定义, 禁用区间 }
}

function 禁用原因(项: 原始定义, 禁用区间: 范围[]): string[] | undefined {
  if (属于禁用修饰(项.修饰)) return 项.修饰
  const 被包裹 = 禁用区间.some((范围) => 项.位置 >= 范围.起 && 项.位置 < 范围.止)
  return 被包裹 ? ["enclosing-disabled-describe"] : undefined
}

/** 抽取直接覆盖用的 `test(...)` / `it(...)` 标题：排除禁用定义及位于禁用 describe 内的测试。 */
export function 提取测试标题(source: string): string[] {
  const { 定义, 禁用区间 } = 解析测试源(source)
  return 定义
    .filter((项) => 项.种类 === "test" && 禁用原因(项, 禁用区间) === undefined)
    .map((项) => 项.标题)
}

/** 抽取被禁用/条件/仅运行/预期失败/x 前缀的 test/describe 定义及禁用 describe 内的定义，用于独立守卫。 */
export function 提取被禁用测试定义(source: string): 测试定义[] {
  const { 定义, 禁用区间 } = 解析测试源(source)
  const 结果: 测试定义[] = []
  for (const 项 of 定义) {
    const 原因 = 禁用原因(项, 禁用区间)
    if (!原因) continue
    结果.push({ 标题: 项.标题, 修饰: 原因, 种类: 项.种类 })
  }
  return 结果
}

export function 提取FR编号(文本: string): string[] {
  const 编号 = new Set<string>()
  for (const 匹配 of 文本.matchAll(/\bFR-(\d{3})\b/g)) {
    if (匹配[1]) 编号.add(`FR-${匹配[1]}`)
  }
  return Array.from(编号)
}

interface 覆盖来源 {
  文件: string
  标题: string
}

export interface 覆盖统计 {
  每文件标题数: Map<string, number>
  覆盖: Map<string, 覆盖来源[]>
  禁用定义: string[]
  缺失文件: string[]
}

export function 收集覆盖(root: string = REPO_ROOT): 覆盖统计 {
  const 每文件标题数 = new Map<string, number>()
  const 覆盖 = new Map<string, 覆盖来源[]>()
  const 禁用定义: string[] = []
  const 缺失文件: string[] = []

  for (const 相对路径 of FEATURE_TEST_FILES) {
    const 绝对路径 = resolve(root, 相对路径)
    if (!existsSync(绝对路径) || !statSync(绝对路径).isFile()) {
      缺失文件.push(相对路径)
      每文件标题数.set(相对路径, 0)
      continue
    }
    const source = readFileSync(绝对路径, "utf8")
    const 标题列表 = 提取测试标题(source)
    每文件标题数.set(相对路径, 标题列表.length)
    for (const 项 of 提取被禁用测试定义(source)) {
      禁用定义.push(`${相对路径} :: ${项.种类}.${项.修饰.join(".")}("${项.标题}")`)
    }
    for (const 标题 of 标题列表) {
      for (const fr of 提取FR编号(标题)) {
        const 列表 = 覆盖.get(fr) ?? []
        列表.push({ 文件: 相对路径, 标题 })
        覆盖.set(fr, 列表)
      }
    }
  }

  return { 每文件标题数, 覆盖, 禁用定义, 缺失文件 }
}

describe("TDD-001 覆盖守卫（032 语音专有名词表）", () => {
  test("提取器排除注释、describe 标题与 test/it 级禁用/条件/仅运行/预期失败修饰", () => {
    const 样例 = [
      '// test("[FR-001] 行注释里的假用例")',
      '/* test("[FR-002] 块注释里的假用例") */',
      'describe("[FR-003] 仅 describe 有编号", () => {',
      '  test("[FR-004] 真用例", () => {})',
      "  it('FR-005 无方括号', () => {})",
      '  test.skip("[FR-006] 被跳过", () => {})',
      '  test.todo("[FR-007] 待办")',
      '  test.only("[FR-008] 仅运行", () => {})',
      '  it.skipIf(true)("[FR-009] 条件跳过", () => {})',
      '  test.if(false)("[FR-010] 条件不运行", () => {})',
      '  test.onlyIf(true)("[FR-011] 仅条件", () => {})',
      '  test.failing("[FR-012] 预期失败", () => {})',
      '  test.failingIf(true)("[FR-013] 条件预期失败", () => {})',
      '  test.todoIf(true)("[FR-014] 条件待办")',
      "})",
    ].join("\n")
    expect(提取测试标题(样例)).toEqual(["[FR-004] 真用例", "FR-005 无方括号"])
    expect(提取被禁用测试定义(样例).map((项) => 项.标题)).toEqual([
      "[FR-006] 被跳过",
      "[FR-007] 待办",
      "[FR-008] 仅运行",
      "[FR-009] 条件跳过",
      "[FR-010] 条件不运行",
      "[FR-011] 仅条件",
      "[FR-012] 预期失败",
      "[FR-013] 条件预期失败",
      "[FR-014] 条件待办",
    ])
  })

  test("提取器排除 describe 级禁用/仅运行/条件与 x/f 前缀定义，并传播到内部测试（含嵌套）", () => {
    const 样例 = [
      'describe.skip("[FR-001] 跳过套件", () => {',
      '  test("[FR-002] 套件内真用例", () => {})',
      '  describe("[FR-021] 嵌套普通套件", () => {',
      '    test("[FR-022] 嵌套用例", () => {})',
      "  })",
      "})",
      'describe.only("[FR-003] 仅运行套件", () => {',
      '  test("[FR-004] 套件内用例", () => {})',
      "})",
      'xdescribe("[FR-005] x 套件", () => {',
      '  test("[FR-006] x 套件内用例", () => {})',
      "})",
      'xtest("[FR-007] x 测试", () => {})',
      'xit("[FR-008] x it", () => {})',
      'fdescribe("[FR-023] 聚焦套件", () => {',
      '  test("[FR-024] 聚焦套件内用例", () => {})',
      "})",
      'fit("[FR-025] 聚焦测试", () => {})',
      'describe.if(false)("[FR-009] 条件套件", () => {',
      '  test("[FR-010] 条件套件内用例", () => {})',
      "})",
      'describe.skipIf(true)("[FR-011] 条件跳过套件", () => {',
      '  test("[FR-012] 条件跳过套件内用例", () => {})',
      "})",
      'describe.todo("[FR-013] 待办套件")',
      'describe.todoIf(true)("[FR-014] 条件待办套件", () => {',
      '  test("[FR-015] 条件待办套件内用例", () => {})',
      "})",
      'describe.onlyIf(true)("[FR-016] 条件仅运行套件", () => {',
      '  test("[FR-017] 条件仅运行套件内用例", () => {})',
      "})",
      'describe("[FR-018] 正常套件", () => {',
      '  test("[FR-019] 正常用例", () => {})',
      '  it.if(false)("[FR-020] 条件不运行用例", () => {})',
      "})",
    ].join("\n")
    expect(提取测试标题(样例)).toEqual(["[FR-019] 正常用例"])
    expect(提取被禁用测试定义(样例).map((项) => 项.标题)).toEqual([
      "[FR-001] 跳过套件",
      "[FR-002] 套件内真用例",
      "[FR-021] 嵌套普通套件",
      "[FR-022] 嵌套用例",
      "[FR-003] 仅运行套件",
      "[FR-004] 套件内用例",
      "[FR-005] x 套件",
      "[FR-006] x 套件内用例",
      "[FR-007] x 测试",
      "[FR-008] x it",
      "[FR-023] 聚焦套件",
      "[FR-024] 聚焦套件内用例",
      "[FR-025] 聚焦测试",
      "[FR-009] 条件套件",
      "[FR-010] 条件套件内用例",
      "[FR-011] 条件跳过套件",
      "[FR-012] 条件跳过套件内用例",
      "[FR-013] 待办套件",
      "[FR-014] 条件待办套件",
      "[FR-015] 条件待办套件内用例",
      "[FR-016] 条件仅运行套件",
      "[FR-017] 条件仅运行套件内用例",
      "[FR-020] 条件不运行用例",
    ])
  })

  test("分母守卫：固定清单非空、每个文件可读且至少贡献一条用例标题、标题总数不少于 FR 总数", () => {
    const { 每文件标题数, 缺失文件, 禁用定义 } = 收集覆盖()
    expect(缺失文件).toEqual([])
    expect(FEATURE_TEST_FILES.length).toBe(17)
    expect(禁用定义).toEqual([])
    for (const 文件 of FEATURE_TEST_FILES) {
      expect(每文件标题数.get(文件) ?? 0).toBeGreaterThan(0)
    }
    const 标题总数 = [...每文件标题数.values()].reduce((合计, 数) => 合计 + 数, 0)
    expect(标题总数).toBeGreaterThanOrEqual(FR总数)
    expect(期望FR.length).toBe(24)
    expect(new Set(期望FR).size).toBe(24)
  })

  test("FR-001..FR-024 在本 feature 测试定义名中均有直接覆盖（缺任一即红）", () => {
    const { 覆盖 } = 收集覆盖()
    const 缺失 = 期望FR.filter((fr) => (覆盖.get(fr)?.length ?? 0) === 0)
    expect(缺失).toEqual([])
    expect(缺失.join(", ")).toBe("")
    for (const fr of 期望FR) {
      expect(覆盖.get(fr)?.length ?? 0).toBeGreaterThan(0)
    }
    expect(期望FR.filter((fr) => (覆盖.get(fr)?.length ?? 0) > 0).length).toBe(24)
  })
})
