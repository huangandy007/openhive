/**
 * 028 T018 · FR 覆盖校验（TDD-001 / TDD-009）。
 *
 * 只扫 **028 自有测试文件**（本 feature 各任务新增或修改的测试），从仓库根用相对路径读取；
 * 提取 `test(...)` / `it(...)` 定义标题里的 `FR-NNN`。FR-001..FR-028 缺任一即红，并把缺失
 * 编号列进失败信息。不扫本文件自身（它含全部 FR 编号，会自证覆盖）。
 *
 * 运行：`cd packages/opencode && timeout 120 bun test test/browser-automation/fr-coverage.test.ts`
 */

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")

/** 028 自有测试文件（相对仓库根；含本 feature 任务新增/修改的测试文件）。 */
const OWNED_TEST_FILES = [
  "packages/auth/src/browser-automation.test.ts",
  "packages/auth/src/browser-bridge.test.ts",
  "packages/auth/src/audit.test.ts",
  "packages/core/test/access-session.test.ts",
  "packages/core/test/skill/reserved.test.ts",
  "packages/opencode/test/browser-automation/bridge-ws.test.ts",
  "packages/opencode/test/browser-automation/http-pairing.test.ts",
  "packages/opencode/test/browser-automation/metrics.test.ts",
  "packages/opencode/test/browser-automation/queue-broker.test.ts",
  "packages/opencode/test/browser-automation/relay-http.test.ts",
  "packages/opencode/test/browser-automation/relay-tools.test.ts",
  "packages/opencode/test/browser-automation/relay-write.test.ts",
  "packages/opencode/test/browser-automation/site-skill.test.ts",
  "packages/opencode/test/browser-automation/write-gate.test.ts",
  "packages/opencode/test/config/openhive-mcp-replace.test.ts",
  "packages/opencode/test/server/openhive-access-mcp.test.ts",
  "packages/opencode/test/server/openhive-governance-audit-log.test.ts",
  "packages/opencode/test/session/openhive-mcp-identity.test.ts",
  "packages/app/src/browser-automation/browser-api.test.ts",
  "packages/app/src/browser-automation/browser-write-confirm.test.tsx",
  "packages/app/src/browser-automation/onboarding-card.test.tsx",
  "packages/app/src/browser-automation/write-payload.test.ts",
  "packages/app/src/pages/session/composer/session-permission-dock.test.tsx",
  "packages/browser-bridge/test/auth-detect.test.ts",
  "packages/browser-bridge/test/pair.test.ts",
  "packages/browser-bridge/test/relay-client.test.ts",
  "packages/browser-bridge/test/snapshot.test.ts",
  "packages/browser-bridge/test/tools.test.ts",
] as const

const REQUIRED_FRS = Array.from({ length: 28 }, (_, index) => `FR-${String(index + 1).padStart(3, "0")}`)

/** `test("title"` / `it.live("title"` 等定义标题（单引号/双引号/反引号静态串；行首锚定，避开注释里的示例）。 */
const TITLE_RE = /^[ \t]*(?:test|it)(?:\.[a-zA-Z]+)?\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/gm

/** 去行注释/块注释行，避免注释里的 `test("FR-...")` 冒充覆盖定义。 */
function stripCommentLines(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*"))
    })
    .join("\n")
}

function collectCoverage(): Map<string, string[]> {
  const coverage = new Map<string, string[]>()
  for (const relativePath of OWNED_TEST_FILES) {
    const source = stripCommentLines(readFileSync(resolve(REPO_ROOT, relativePath), "utf8"))
    for (const match of source.matchAll(TITLE_RE)) {
      const title = match[2] ?? ""
      for (const hit of title.matchAll(/\bFR-(\d{3})\b/g)) {
        const fr = `FR-${hit[1]}`
        const files = coverage.get(fr) ?? []
        files.push(relativePath)
        coverage.set(fr, files)
      }
    }
  }
  return coverage
}

describe("028 T018 · FR 覆盖校验", () => {
  test("FR-001..FR-028 每个 FR 至少有一条 028 自有测试定义标题直接覆盖", () => {
    const coverage = collectCoverage()
    const missing = REQUIRED_FRS.filter((fr) => (coverage.get(fr)?.length ?? 0) === 0)
    if (missing.length > 0) {
      throw new Error(`缺少 FR 用例标题（共 ${missing.length} 条）：${missing.join(", ")}`)
    }
    expect({ missing, covered: REQUIRED_FRS.length }).toEqual({ missing: [], covered: 28 })
    for (const fr of REQUIRED_FRS) {
      expect(coverage.get(fr)?.length ?? 0).toBeGreaterThan(0)
    }
  })

  test("覆盖清单只计入 028 自有测试文件，且所有文件都存在", () => {
    const coverage = collectCoverage()
    const files = new Set([...coverage.values()].flat())
    for (const file of files) {
      expect((OWNED_TEST_FILES as readonly string[]).includes(file)).toBe(true)
    }
    expect((OWNED_TEST_FILES as readonly string[]).includes("packages/opencode/test/browser-automation/fr-coverage.test.ts")).toBe(false)
  })
})
