import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSiteSkillGate } from "../../src/server/openhive/browser-site-skill-gate"

/**
 * 029 · opencode 侧真实站点技能校验闸（`browser-site-skill-gate.ts`）。
 *
 * 契约来自 `@opencode-ai/asset-service/site-skill-gate`：读 `<dir>/SKILL.md`，交给
 * `parseSiteSkill`（唯一格式 + 64KiB 上限来源），返回 `{ ok: true, siteId }` 或
 * `{ ok: false, problems }`，且**不抛未捕获异常**（T007 会复用同一份实现）。
 */

const 根 = mkdtempSync(join(tmpdir(), "openhive-site-gate-"))
afterAll(() => rmSync(根, { recursive: true, force: true }))

function 建目录(name: string, content?: string): string {
  const directory = join(根, name)
  mkdirSync(directory, { recursive: true })
  if (content !== undefined) writeFileSync(join(directory, "SKILL.md"), content, "utf8")
  return directory
}

function 站点技能(id: string, 正文 = "# 正文\n") {
  return [
    "---",
    `id: ${id}`,
    "name: 站点技能",
    "entry_urls:",
    "  - https://example.test/",
    "page_fingerprint:",
    '  - "text=首页"',
    "auth_signals:",
    '  - "url:/login"',
    "forbidden:",
    "  - 删除",
    "writes:",
    "  - 审批",
    "---",
    正文,
  ].join("\n")
}

describe("createSiteSkillGate · 站点技能校验闸（029 FR-004 / FR-007）", () => {
  test("合法 SKILL.md ⇒ ok 且回 frontmatter id", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("valid", 站点技能("funds-flow"))
    expect(await gate.inspect(directory)).toEqual({ ok: true, siteId: "funds-flow" })
  })

  test("缺字段 / 非法 frontmatter ⇒ ok false，problems 带 parseSiteSkill 原因", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("invalid", "---\nid: funds-flow\nname: 缺字段\n---\n")
    const result = await gate.inspect(directory)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems.join("；")).toContain("缺少字段")
    }
  })

  test("超 64KiB（SITE_SKILL_MAX_BYTES）⇒ ok false，problems 带大小上限原因", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("oversized", 站点技能("funds-flow", "x".repeat(70_000)))
    const result = await gate.inspect(directory)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems.join("；")).toContain("超过大小上限")
    }
  })

  test("SKILL.md 缺失或目录不存在 ⇒ ok false，不抛未捕获异常", async () => {
    const gate = createSiteSkillGate()
    const 空目录 = 建目录("empty")
    for (const directory of [空目录, join(根, "does-not-exist")]) {
      const result = await gate.inspect(directory)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.problems.length).toBeGreaterThan(0)
    }
  })
})
