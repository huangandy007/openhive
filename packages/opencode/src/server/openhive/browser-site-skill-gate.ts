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
 *
 * 边界（C1 / I1 / I2）：
 * - `SKILL.md` 必须是普通文件，`lstat` 直接拒绝符号链接（读取目标文件会把任意服务器文件
 *   带进校验 / 复制路径）；
 * - **整棵目录树**不允许出现任何符号链接（含嵌套目录里的非 `SKILL.md` 文件）：复制链路
 *   会对整树 `dereference`，只查 `SKILL.md` 挡不住夹带外部文件；
 * - 给了 `allowedRoot` 时，目录真身必须仍在该根内（工作副本整个目录被换成 junction 也在
 *   这里挡住）；
 * - 读取前先按文件大小拒绝超限文件，避免把超大文件整份读进内存；
 * - 面向调用方的 `problems` 只给通用原因，绝对路径 / ENOENT 等细节只进服务端日志。
 */

import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import type { SiteSkillGate, SiteSkillGateFailure } from "@opencode-ai/asset-service/site-skill-gate"
import { parseSiteSkill, SITE_SKILL_MAX_BYTES, SITE_SKILL_TOO_LARGE_MESSAGE } from "./browser-site-skill"

export interface SiteSkillGateOptions {
  /** 记录读取失败细节（绝对路径 / ENOENT 等）；缺省 `console.warn`。 */
  readonly log?: (message: string, detail?: unknown) => void
}

function defaultLog(message: string, detail?: unknown): void {
  console.warn(message, detail)
}

function safeLog(log: (message: string, detail?: unknown) => void, message: string, detail?: unknown): void {
  try {
    log(message, detail)
  } catch {
    // 日志失败不能改变校验结论
  }
}

/** 真身路径是否严格落在根内（不等于根本身、不含 `..`、不跨盘符）。 */
function 路径在根内(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (rel === "" || isAbsolute(rel)) return false
  return !rel.split(/[\\/]+/).includes("..")
}

/**
 * 扫描目录树内第一个符号链接（含嵌套目录）。C1 残留：复制链路对整树 dereference，
 * 只检查 `SKILL.md` 挡不住别处夹带链接。
 */
async function 首个符号链接(
  directory: string,
): Promise<{ readonly ok: true; readonly link?: string } | { readonly ok: false; readonly error: unknown }> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) return { ok: true, link: path }
      if (info.isDirectory()) {
        const nested = await 首个符号链接(path)
        if (!nested.ok || nested.link !== undefined) return nested
      }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

/** 建一份真实站点技能校验闸：读 `<dir>/SKILL.md`，用 `parseSiteSkill`（含 64KiB 上限）校验。 */
export function createSiteSkillGate(options: SiteSkillGateOptions = {}): SiteSkillGate {
  const log = options.log ?? defaultLog
  return {
    async inspect(dir, allowedRoot) {
      const fail = (problem: string): SiteSkillGateFailure => ({ ok: false, problems: [problem] })

      if (allowedRoot !== undefined) {
        const [真根, 真目录] = await Promise.all([
          realpath(allowedRoot).catch(() => undefined),
          realpath(dir).catch(() => undefined),
        ])
        // 根自身取不到真身 ⇒ fail-closed；目录取不到真身（缺失 / 断链）交给下面的读取报通用失败。
        if (真根 === undefined || (真目录 !== undefined && !路径在根内(真根, 真目录))) {
          safeLog(log, `站点技能目录不在允许的根目录内：${dir}（根：${allowedRoot}）`, { 真根, 真目录 })
          return fail("站点技能目录不在允许的根目录内")
        }
      }

      const file = join(dir, "SKILL.md")
      let info: Awaited<ReturnType<typeof lstat>>
      try {
        info = await lstat(file)
      } catch (error) {
        safeLog(log, `读取站点技能文件失败：${file}`, error)
        return fail("读取站点技能文件 SKILL.md 失败")
      }
      if (!info.isFile() || info.isSymbolicLink()) {
        safeLog(log, `站点技能文件不是普通文件：${file}`, {
          isFile: info.isFile(),
          isSymbolicLink: info.isSymbolicLink(),
        })
        return fail("站点技能文件 SKILL.md 必须是普通文件")
      }
      if (info.size > SITE_SKILL_MAX_BYTES) {
        return fail(SITE_SKILL_TOO_LARGE_MESSAGE)
      }
      // C1：整棵目录树不允许任何符号链接（复制链路会 dereference 整树）。
      const 链接扫描 = await 首个符号链接(dir)
      if (!链接扫描.ok) {
        safeLog(log, `扫描站点技能目录失败：${dir}`, 链接扫描.error)
        return fail("读取站点技能目录失败")
      }
      if (链接扫描.link !== undefined) {
        safeLog(log, `站点技能目录包含符号链接：${链接扫描.link}`)
        return fail("站点技能目录不能包含符号链接")
      }

      let content: string
      try {
        content = await readFile(file, "utf8")
      } catch (error) {
        safeLog(log, `读取站点技能文件失败：${file}`, error)
        return fail("读取站点技能文件 SKILL.md 失败")
      }

      const parsed = parseSiteSkill(content)
      if (!parsed.ok) return fail(parsed.message)
      return { ok: true, siteId: parsed.skill.id }
    },
  }
}
