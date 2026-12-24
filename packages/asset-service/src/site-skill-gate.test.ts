import { describe, expect, test } from "bun:test"
import type {
  SiteSkillGate,
  SiteSkillGateFailure,
  SiteSkillGateInput,
  SiteSkillGateResult,
} from "./site-skill-gate"

/**
 * 029 T003 · 站点技能校验闸**类型契约**（typecheck-only，不计入 FR 覆盖）。
 *
 * 本文件只有类型导入与本地假对象，运行时不会调用 `site-skill-gate.ts` 的真实实现；
 * 真正的校验行为由 `packages/opencode/test/server/openhive-assets-site-skill-gate.test.ts`
 * 与 `packages/asset-service/src/service.test.ts` 的行为用例覆盖。删掉该模块时这里是
 * `tsgo` 红而不是 `bun test` 红——因此**不要**在本文件的用例标题里写 `FR-NNN`。
 */
describe("029 T003 · SiteSkillGate 注入闸类型契约（typecheck-only，不计入 FR 覆盖）", () => {
  test("闸以站点技能目录为输入：成功返回 siteId，失败返回可读 problems", async () => {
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

  test("缺 gate 类型断言：缺 inspect 不是校验闸，成功/失败分支字段不可缺", () => {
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
