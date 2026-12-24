import { describe, expect, test } from "bun:test"
import type {
  SiteSkillGate,
  SiteSkillGateFailure,
  SiteSkillGateInput,
  SiteSkillGateResult,
} from "./site-skill-gate"

/**
 * 029 T003 · 站点技能校验闸契约（FR-004）。
 *
 * 纯契约用例：不连库、不读盘。具体闸实现（读目录 `SKILL.md` → `parseSiteSkill` + 大小上限）
 * 由 opencode 侧在后续任务注入；本文件钉住「入参、成功/失败形状、缺 gate 不可冒充实现」。
 */
describe("029 T003 · SiteSkillGate 注入闸契约（FR-004 / FR-007）", () => {
  test("FR-004 闸以站点技能目录为输入：成功返回 siteId，失败返回可读 problems", async () => {
    const seen: SiteSkillGateInput[] = []
    const gate: SiteSkillGate = {
      async inspect(dir) {
        seen.push(dir)
        if (dir.endsWith("/ok")) return { ok: true, siteId: "pilot-system" }
        return { ok: false, problems: ["缺少 SKILL.md", "frontmatter 缺少字段：writes"] }
      },
    }

    const passed: SiteSkillGateResult = await gate.inspect("/sites/ok")
    expect(seen).toEqual(["/sites/ok"])
    expect(passed).toEqual({ ok: true, siteId: "pilot-system" })

    const failed: SiteSkillGateResult = await gate.inspect("/sites/bad")
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      const problems: SiteSkillGateFailure["problems"] = failed.problems
      expect(problems).toEqual(["缺少 SKILL.md", "frontmatter 缺少字段：writes"])
    }
  })

  test("FR-004 缺 gate 类型断言：缺 inspect 不是校验闸，成功/失败分支字段不可缺", () => {
    // @ts-expect-error — 成功分支必须给出 siteId
    const noSiteId: SiteSkillGateResult = { ok: true }
    // @ts-expect-error — 失败分支必须给出 problems
    const noProblems: SiteSkillGateResult = { ok: false }
    // @ts-expect-error — 缺 inspect 不构成可注入的校验闸（调用方缺失时 fail-closed，T005）
    const missing: SiteSkillGate = {}
    expect([Object.keys(noSiteId), Object.keys(noProblems), Object.keys(missing)]).toEqual([
      ["ok"],
      ["ok"],
      [],
    ])
  })
})
