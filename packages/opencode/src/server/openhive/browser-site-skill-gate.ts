/**
 * 【保留的定制 · 同步上游时不要丢】029 · 站点技能校验闸（FR-004 / FR-007 / FR-008）。
 *
 * `asset-service` 不依赖 `packages/opencode`，而站点技能格式与大小上限的唯一规则来源是
 * `browser-site-skill.ts` 的 `parseSiteSkill`（内部按 `SITE_SKILL_MAX_BYTES` 校验 64KiB）。
 * 因此沿用 `ingestGate` 的注入模式：本模块实现 `SiteSkillGate`，供作者出口（`assets.ts`）
 * 与治理出口（`governance-assets.ts`）注入给 `transitionAsset()`，不另写第二套解析规则。
 *
 * 约束：只读、不写盘、不抛未捕获异常——任何读取/解析失败都以 `{ ok: false, problems }`
 * 返回，由 service 翻成 `site_skill_invalid` 并在文件搬运/写库之前拒绝（`#004-09`）。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { SiteSkillGate } from "@opencode-ai/asset-service/site-skill-gate"
import { parseSiteSkill } from "./browser-site-skill"

/** 建一份真实站点技能校验闸：读 `<dir>/SKILL.md`，用 `parseSiteSkill`（含 64KiB 上限）校验。 */
export function createSiteSkillGate(): SiteSkillGate {
  return {
    async inspect(dir) {
      let content: string
      try {
        content = await readFile(join(dir, "SKILL.md"), "utf8")
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { ok: false, problems: [`读取站点技能文件 SKILL.md 失败：${reason}`] }
      }

      const parsed = parseSiteSkill(content)
      if (!parsed.ok) return { ok: false, problems: [parsed.message] }
      return { ok: true, siteId: parsed.skill.id }
    },
  }
}
