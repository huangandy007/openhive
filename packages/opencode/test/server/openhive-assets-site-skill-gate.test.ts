import { afterAll, describe, expect, spyOn, test } from "bun:test"
import * as fsPromises from "node:fs/promises"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

function 路径文本(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof URL) return value.pathname
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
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

  test("C1：SKILL.md 是符号链接（指向目录外合法文件）⇒ ok false，且不泄露目标内容", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("skill-link-out")
    const outsideTarget = join(根, "outside-target.md")
    writeFileSync(outsideTarget, 站点技能("outside-site", "# OUTSIDE-TARGET-SECRET\n"), "utf8")
    symlinkSync(outsideTarget, join(directory, "SKILL.md"), "file")

    const result = await gate.inspect(directory, 根)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const problems = result.problems.join("；")
      expect(problems).not.toContain("OUTSIDE-TARGET-SECRET")
      expect(problems).not.toContain(outsideTarget)
    }
  })

  test("C1：目录树内嵌套的其他符号链接（非 SKILL.md）⇒ ok false，且复制前就被拒绝", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("nested-link", 站点技能("nested-link"))
    const outsideTarget = join(根, "outside-extra.txt")
    writeFileSync(outsideTarget, "OUTSIDE-EXTRA-SECRET", "utf8")
    mkdirSync(join(directory, "references"), { recursive: true })
    symlinkSync(outsideTarget, join(directory, "references", "leak.txt"), "file")

    const result = await gate.inspect(directory, 根)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const problems = result.problems.join("；")
      expect(problems).not.toContain("OUTSIDE-EXTRA-SECRET")
      expect(problems).not.toContain(outsideTarget)
      expect(problems).toContain("符号链接")
    }
  })

  test("C1：目录本身是符号链接且真身逃出 allowedRoot ⇒ ok false", async () => {
    const gate = createSiteSkillGate()
    const outsideRoot = join(根, "outside-root")
    const outsideDir = join(outsideRoot, "linked-skill")
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, "SKILL.md"), 站点技能("linked-site"), "utf8")
    const allowedRoot = join(根, "allowed-root")
    mkdirSync(allowedRoot, { recursive: true })
    const linkDir = join(allowedRoot, "skill-via-link")
    symlinkSync(outsideDir, linkDir, "junction")

    const result = await gate.inspect(linkDir, allowedRoot)
    expect(result.ok).toBe(false)
  })

  test("I1：读取失败只回通用问题，绝对路径/ENOENT 只进注入日志", async () => {
    const logs: string[] = []
    const gate = createSiteSkillGate({
      log: (message, detail) => {
        const detailText =
          detail instanceof Error ? detail.message : typeof detail === "string" ? detail : ""
        logs.push(`${message} ${detailText}`)
      },
    })
    const directory = 建目录("missing-with-log")

    const result = await gate.inspect(directory)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const problems = result.problems.join("；")
      expect(problems.includes(根)).toBe(false)
      expect(problems.includes("ENOENT")).toBe(false)
      expect(problems.length).toBeGreaterThan(0)
    }
    expect(logs.some((message) => message.includes(directory))).toBe(true)
    expect(logs.some((message) => message.includes("ENOENT"))).toBe(true)
  })

  test("I2：超 64KiB 先按文件大小拒绝，不调用 readFile 读整份内容", async () => {
    const gate = createSiteSkillGate()
    const directory = 建目录("oversized-noread", 站点技能("funds-flow", "x".repeat(70_000)))
    const target = join(directory, "SKILL.md")
    const spy = spyOn(fsPromises, "readFile")
    try {
      const result = await gate.inspect(directory)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        const problems = result.problems.join("；")
        expect(problems).toContain("超过大小上限")
        expect(problems).not.toContain("70000")
      }
      expect(spy.mock.calls.some((args) => 路径文本(args[0]).includes("SKILL.md"))).toBe(false)
      expect(spy.mock.calls.some((args) => 路径文本(args[0]) === target)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})
