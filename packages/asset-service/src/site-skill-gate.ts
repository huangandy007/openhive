/**
 * 【保留的定制 · 029】站点技能校验闸契约（纯接口/类型，无运行时依赖）。
 *
 * 为什么在这里而不在 opencode：
 * `asset-service` 不依赖 `packages/opencode`（见 package.json）。站点技能格式的唯一校验
 * 来源是 opencode 侧 `browser-site-skill.ts` 的 `parseSiteSkill`（7 字段 + `SITE_SKILL_MAX_BYTES`），
 * 因此沿用 `ingest-gate.ts` 的注入模式：规则在 opencode，这里只声明可注入的闸契约，
 * 由调用方（opencode 的 HTTP 出口）注入基于 `parseSiteSkill` 的具体实现。
 *
 * 使用方（`service.ts` 的 `transitionAsset`）在文件步骤/写库之前调用 `inspect(dir)`：
 * - 闸缺失 → fail-closed（`site_skill_invalid`）；
 * - `{ ok: false, problems }` → `problems` 原样作为可读原因；
 * - `{ ok: true, siteId }` → 再与资产 `siteId` 比对（迭代不可变）并做活跃 `site_id` 冲突检查。
 */

/** `inspect` 的输入：站点技能目录绝对路径（目录内固定文件名 `SKILL.md`）。 */
export type SiteSkillGateInput = string

/**
 * 可选的允许根（资产根 / 项目目录 / 沙箱根）。提供时实现须同时校验：
 * - 目录真身仍落在这个根内（整目录被换成指向外面的链接也要拒绝）；
 * - `<dir>/SKILL.md` 是普通文件且不是符号链接。
 */
export type SiteSkillGateAllowedRoot = string

/** 校验通过：`siteId` 为 frontmatter 的 `id`（规范系统标识）。 */
export interface SiteSkillGateSuccess {
  readonly ok: true
  readonly siteId: string
}

/** 校验失败：`problems` 为人话 + 定位的问题项，与 `ingest-gate.ts` 同口径。 */
export interface SiteSkillGateFailure {
  readonly ok: false
  readonly problems: readonly string[]
}

export type SiteSkillGateResult = SiteSkillGateSuccess | SiteSkillGateFailure

/** 可被调用方注入的站点技能校验闸。实现须只读、不写盘、不抛未捕获异常。 */
export interface SiteSkillGate {
  inspect(dir: SiteSkillGateInput, allowedRoot?: SiteSkillGateAllowedRoot): Promise<SiteSkillGateResult>
}
