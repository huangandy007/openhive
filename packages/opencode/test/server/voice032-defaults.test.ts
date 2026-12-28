/**
 * 032-voice-glossary · 默认配置与生产源码守卫（T015，FR-023 / FR-024）。
 *
 * 只扫**默认运行时会读到的路径**：
 * - `deploy/voice/stt/2pass` 的生产文件（不含 tests/__pycache__）；
 * - `deploy/voice/stt/2pass/configs/*.yaml`（包含在上一项里）；
 * - `packages/opencode/.env.example` 与（若存在）`packages/opencode/.env`；
 * - `packages/opencode/src`（不含 .md 文档）。
 *
 * 不扫 `docs/superpowers` 与测试夹具：规格/用例里合法引用验证文章词条作为示例词。
 */

import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { extname, join, relative, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const TWOPASS_DIR = join(REPO_ROOT, "deploy/voice/stt/2pass")
const TWOPASS_CONFIG = join(TWOPASS_DIR, "configs/2pass.yaml")

const 跳过目录 = new Set(["node_modules", ".git", "__pycache__", ".pytest_cache", "docs", "tests"])
const 跳过后缀 = new Set([
  ".md",
  ".markdown",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".map",
  ".lock",
])

function 收集文件(目录: string, 输出: string[]): void {
  for (const 项 of readdirSync(目录, { withFileTypes: true })) {
    if (项.isDirectory()) {
      if (跳过目录.has(项.name)) continue
      收集文件(join(目录, 项.name), 输出)
      continue
    }
    if (!项.isFile()) continue
    if (跳过后缀.has(extname(项.name).toLowerCase())) continue
    输出.push(join(目录, 项.name))
  }
}

function 读取hotwords标量(文本: string): { 值: string; 子项: string[] } {
  const 行们 = 文本.split(/\r?\n/)
  const 索引 = 行们.findIndex((行) => /^\s*hotwords\s*:/.test(行))
  if (索引 < 0) return { 值: "(缺少 hotwords 行)", 子项: [] }
  const 匹配 = /^(\s*)hotwords\s*:\s*(.*?)\s*(?:#.*)?$/.exec(行们[索引] ?? "")
  if (匹配 === null) return { 值: "(hotwords 行无法解析)", 子项: [] }
  const 缩进 = (匹配[1] ?? "").length
  const 子项: string[] = []
  for (let i = 索引 + 1; i < 行们.length; i++) {
    const 行 = 行们[i] ?? ""
    if (行.trim() === "" || 行.trim().startsWith("#")) continue
    const 当前缩进 = /^\s*/.exec(行)?.[0].length ?? 0
    if (当前缩进 <= 缩进) break
    子项.push(行.trim())
  }
  return { 值: 匹配[2] ?? "", 子项 }
}

describe("[FR-023][FR-024] 032 默认配置与生产源码守卫", () => {
  test("[FR-023][FR-024] 默认 2pass.yaml 的 hotwords 为空数组（不携带演示/验证词条）", () => {
    const 文本 = readFileSync(TWOPASS_CONFIG, "utf8")
    const { 值, 子项 } = 读取hotwords标量(文本)
    expect(值).toBe("[]")
    expect(子项).toEqual([])
  })

  test("[FR-023][FR-024] 默认运行时配置与生产源码不含验证文章词条与临时 2pass-verify 引用", () => {
    const 文件: string[] = []
    收集文件(TWOPASS_DIR, 文件)
    for (const 名称 of [".env.example", ".env"]) {
      const 路径 = join(REPO_ROOT, "packages/opencode", 名称)
      if (existsSync(路径)) 文件.push(路径)
    }
    收集文件(join(REPO_ROOT, "packages/opencode/src"), 文件)
    文件.sort()

    const 相对 = 文件.map((路径) => relative(REPO_ROOT, 路径).replaceAll("\\", "/"))
    // 分母守卫：路径写错时不能空跑成绿（#013-03）。
    expect(相对).toContain("deploy/voice/stt/2pass/configs/2pass.yaml")
    expect(相对).toContain("packages/opencode/.env.example")
    expect(相对.filter((路径) => 路径.startsWith("packages/opencode/src/")).length).toBeGreaterThan(100)

    const 命中: string[] = []
    let 扫描字符数 = 0
    for (let i = 0; i < 文件.length; i++) {
      const 文本 = readFileSync(文件[i] ?? "", "utf8")
      扫描字符数 += 文本.length
      const 行们 = 文本.split(/\r?\n/)
      for (let 行号 = 0; 行号 < 行们.length; 行号++) {
        const 行 = 行们[行号] ?? ""
        const 匹配 = /(?:循证行动|无淡季|帕克兰|弗雷德·塞里斯|梅赫兰·阿萨迪|2pass-verify)/.exec(行)
        if (匹配 === null) continue
        // 校对提示词的专名一致性示例行（「前文帕克兰健康中心/后文怕柯南」）是文档示例，不是默认词条。
        const 是提示词示例 =
          (相对[i] ?? "") === "packages/opencode/src/server/openhive/voice-proofread.ts" &&
          行.includes("前文「帕克兰健康中心」后文「怕柯南」")
        if (!是提示词示例) 命中.push(`${相对[i] ?? 文件[i]}:${行号 + 1}: ${匹配[0]}`)
      }
    }
    expect(扫描字符数).toBeGreaterThan(1000)
    expect(命中).toEqual([])
  })
})
