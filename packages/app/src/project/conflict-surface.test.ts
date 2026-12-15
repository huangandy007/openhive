import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * 026 冲突提示的**最小改动面静态守卫**（FR-051）。
 *
 * FR-051：展示侧只在现有提醒入口同位置加一段与一个新中栏清单页；
 * MUST NOT 修改右栏 AI 交互与上游高频文件。
 *
 * 这里只守「静态关键面」：右栏会话组件 / 上游内核源码不得出现 026 冲突存储与
 * 冲突界面标识；右栏槽不得直接 import 冲突模块；内核事件流仍只有一条 `event.listen`。
 * 它不是运行时沙箱，也不是完整 diff 审计：完整改动面核对仍是 T018 / quickstart
 * 的手工步骤，不能以本文件通过替代。
 */

const 仓库根 = resolve(fileURLToPath(new URL("../../../..", import.meta.url)))
const app源目录 = join(仓库根, "packages", "app", "src")
const 内核源目录 = join(仓库根, "packages", "opencode", "src")

const 右栏会话组件 = join(app源目录, "ai-session", "session-panel.tsx")
const 右栏槽 = join(app源目录, "ai-session", "ai-session-slot.tsx")
const 事件接线 = join(app源目录, "center", "session-edits-wiring.ts")
const 冲突展示模块 = [
  join(app源目录, "project", "conflict-file.ts"),
  join(app源目录, "project", "conflict-entry.tsx"),
  join(app源目录, "project", "case-alert-entry-connected.tsx"),
  join(app源目录, "center", "case-views", "conflicts.tsx"),
]

const 冲突标识 = [
  ".conflicts.json",
  "conflict_store",
  "knowledge-conflict",
  "case-views/conflicts",
  "conflict-entry",
  "conflict-file",
  "冲突提示",
  "冲突清单",
]

function 收集源文件(目录: string): string[] {
  const 出: string[] = []
  for (const 项 of readdirSync(目录)) {
    const 路径 = join(目录, 项)
    if (statSync(路径).isDirectory()) {
      出.push(...收集源文件(路径))
      continue
    }
    if (/\.(ts|tsx)$/.test(路径)) 出.push(路径)
  }
  return 出
}

const 命中 = (文本: string): string[] => 冲突标识.filter((标识) => 文本.includes(标识))

const 显示 = (绝对: string) => relative(仓库根, 绝对).split(sep).join("/")

const 内核源文件 = 收集源文件(内核源目录)

describe("冲突提示 · 最小改动面静态守卫（FR-051）", () => {
  test("FR-051：扫描面正向自检（右栏组件、右栏槽与内核源码真实存在且被扫到）", () => {
    expect(statSync(右栏会话组件).isFile()).toBe(true)
    expect(statSync(右栏槽).isFile()).toBe(true)
    expect(statSync(事件接线).isFile()).toBe(true)
    expect(内核源文件.length).toBeGreaterThan(100)
    expect(内核源文件.map(显示)).toContain("packages/opencode/src/index.ts")
  })

  test("FR-051：右栏 AI 会话组件不出现 026 冲突存储或冲突界面标识", () => {
    const 源 = readFileSync(右栏会话组件, "utf8")
    expect(命中(源)).toEqual([])
  })

  test("FR-051：右栏槽不直接 import 冲突模块，只保留既有提醒入口注入", () => {
    const 源 = readFileSync(右栏槽, "utf8")
    expect(命中(源)).toEqual([])
    const 导入行 = 源.split(/\r?\n/).filter((行) => /^\s*import\b/.test(行))
    expect(导入行.some((行) => 行.includes("conflict"))).toBe(false)
  })

  test("FR-051：上游内核源码不出现冲突存储或冲突界面标识", () => {
    const 违规: string[] = []
    for (const 文件 of 内核源文件) {
      const 命 = 命中(readFileSync(文件, "utf8"))
      if (命.length > 0) 违规.push(`${显示(文件)} → ${命.join(",")}`)
    }
    expect(违规).toEqual([])
  })

  test("FR-051：冲突文件变化复用既有唯一事件流，不新增第二个 event.listen", () => {
    const 源 = readFileSync(事件接线, "utf8")
    const 次数 = 源.match(/\.event\.listen\s*\(/g)?.length ?? 0
    expect(次数).toBe(1)
  })

  test("FR-004：平台展示侧只读 .conflicts.json，不新增写盘/数据库/账号入口", () => {
    expect(冲突展示模块.length).toBe(4)
    for (const 文件 of 冲突展示模块) expect(statSync(文件).isFile()).toBe(true)
    const 禁止 = [/\bfetch\s*\(/, /\bsaveFile\s*\(/, /\bwriteFile\s*\(/, /\bPOST\b/, /\bPUT\b/, /\bDELETE\b/]
    const 违规: string[] = []
    for (const 文件 of 冲突展示模块) {
      const 源 = readFileSync(文件, "utf8")
      for (const 模式 of 禁止) {
        if (模式.test(源)) 违规.push(`${显示(文件)} → ${模式}`)
      }
    }
    expect(违规).toEqual([])
    expect(readFileSync(冲突展示模块[0]!, "utf8")).toContain("读取并解析冲突文件")
    expect(readFileSync(冲突展示模块[2]!, "utf8")).toContain("<CaseAlertEntry")
    expect(readFileSync(冲突展示模块[2]!, "utf8")).toContain("<ConflictEntry")
  })
})
