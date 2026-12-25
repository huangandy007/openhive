import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

/**
 * 030 T017 / TDD-001 FR 覆盖守卫。
 *
 * 覆盖方法（有意从源码文本抽取，而不是反射 bun 运行时，以便静态检查且不执行其它用例）：
 * 1. 扫描同目录 `voice-*.test.ts` / `voice-*.test.tsx`（不含本覆盖守卫文件）；
 * 2. 额外扫描 `src/ai-session/session-panel.test.tsx`，按 quickstart §2.2 只接受标题含
 *    `[FR-018]` 的用例作为右栏协调的直接覆盖（其它 FR 必须由本 feature 自有 voice-* 测试覆盖）；
 * 3. 只解析 `test(...)` / `it(...)` 的标题字符串，**不解析 `describe(...)`**，并跳过注释与字符串，
 *    因此注释里的 `FR-NNN` 或仅写在 describe 里的编号都不算「用例直接覆盖」；
 * 4. 标题里出现 `FR-NNN`（有无方括号均按编号识别）即计为该 FR 的直接覆盖；
 * 5. FR-001..FR-022 任一缺失即红，失败值列出缺失编号。
 */

const FR总数 = 22
const 期望FR = Array.from({ length: FR总数 }, (_, 序号) => `FR-${String(序号 + 1).padStart(3, "0")}`)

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

/** 抽取 `test(...)` / `it(...)` 的标题字符串（支持 `.only/.skip/.todo/.each(...)`）。 */
export function 提取测试标题(source: string): string[] {
  const 标题: string[] = []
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
    let j = i
    while (j < source.length && 标识符字符.test(source[j])) j++
    const 词 = source.slice(i, j)
    i = j
    if (前一个 === "." || (词 !== "test" && 词 !== "it")) continue

    let k = 跳过空白(source, j)
    while (source[k] === ".") {
      let m = k + 1
      while (m < source.length && 标识符字符.test(source[m])) m++
      const 修饰 = source.slice(k + 1, m)
      k = 跳过空白(source, m)
      if (修饰 === "each" && source[k] === "(") {
        k = 跳过空白(source, 跳过括号(source, k))
      }
    }
    if (source[k] !== "(") continue

    k = 跳过空白(source, k + 1)
    const 串 = 读字符串字面量(source, k)
    if (串) {
      标题.push(串.值)
      i = 串.结束
    }
  }
  return 标题
}

function 提取FR编号(文本: string): string[] {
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

function 汇总覆盖(文件: Array<{ 路径: string; 只保留?: (标题: string) => boolean }>): Map<string, 覆盖来源[]> {
  const 覆盖 = new Map<string, 覆盖来源[]>()
  for (const 项 of 文件) {
    for (const 标题 of 提取测试标题(readFileSync(项.路径, "utf8"))) {
      if (项.只保留 && !项.只保留(标题)) continue
      for (const fr of 提取FR编号(标题)) {
        const 列表 = 覆盖.get(fr) ?? []
        列表.push({ 文件: 项.路径, 标题 })
        覆盖.set(fr, 列表)
      }
    }
  }
  return 覆盖
}

const 本目录 = import.meta.dir
const 覆盖测试文件名 = "voice-fr-coverage.test.ts"
const 自有测试文件 = readdirSync(本目录)
  .filter((名) => /^voice-.*\.test\.tsx?$/.test(名) && 名 !== 覆盖测试文件名)
  .sort()
const 右栏测试文件 = resolve(本目录, "../../../ai-session/session-panel.test.tsx")

const 自有覆盖 = 汇总覆盖(自有测试文件.map((名) => ({ 路径: join(本目录, 名) })))
const 右栏FR018 = 汇总覆盖([
  { 路径: 右栏测试文件, 只保留: (标题) => 标题.includes("[FR-018]") },
]).get("FR-018") ?? []

const 全部覆盖 = new Map<string, 覆盖来源[]>(自有覆盖)
if (右栏FR018.length > 0) {
  全部覆盖.set("FR-018", [...(全部覆盖.get("FR-018") ?? []), ...右栏FR018])
}

const 缺失 = 期望FR.filter((fr) => !全部覆盖.get(fr)?.length)

describe("TDD-001 覆盖守卫（030 文档语音输入）", () => {
  test("提取器只统计 test/it 标题：注释与 describe 中的 FR 编号不算直接覆盖", () => {
    const 样例 = [
      '// test("[FR-001] 行注释里的假用例")',
      '/* test("[FR-002] 块注释里的假用例") */',
      'describe("[FR-003] 仅 describe 有编号", () => {',
      '  test("[FR-004] 真用例", () => {})',
      "  it('FR-005 无方括号', () => {})",
      "})",
    ].join("\n")
    expect(提取测试标题(样例)).toEqual(["[FR-004] 真用例", "FR-005 无方括号"])
  })

  test("扫描范围包含本 feature 自有测试文件与右栏 [FR-018] 用例", () => {
    expect(自有测试文件.length).toBeGreaterThan(0)
    expect(右栏FR018.length).toBeGreaterThan(0)
  })

  test("FR-001..FR-022 在本 feature 自有测试定义名中均有直接覆盖", () => {
    expect(缺失.join(", ")).toBe("")
  })
})
