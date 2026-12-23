/**
 * 【保留的定制 · 同步上游时不要丢】027 · 系统保留 skill 名（C-SKILL-1 / FR-010）。
 * 028 · 追加 `browser-automation`（内网系统浏览器自动化通用技能，随系统技能目录下发）。
 *
 * 单一出处：内核系统目录扫描（防低档同名遮蔽）与 009 草稿/提交校验共用这一份闭集。
 * 系统内置 `personal-memory` / `browser-automation` 永不被项目同名 skill 遮蔽，也不能被创建为普通资产。
 */
export const RESERVED_SKILL_NAMES: readonly string[] = ["personal-memory", "browser-automation"]
