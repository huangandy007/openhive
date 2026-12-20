import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { personalMemoryDirectory } from "@opencode-ai/auth/workspace"
import {
  archiveEntryPath,
  archiveEntryRelativePath,
  assertEntryId,
  assertProposalId,
  assertSafePathSegment,
  entryPath,
  entryRelativePath,
  isAllowedPersonalMemoryRelativePath,
  isSafePathSegment,
  personalMemoryPaths,
  proposalPath,
  proposalRelativePath,
  resolvePersonalMemoryPath,
} from "../../src/personal-memory/paths"

const ROOT = "/workspaces"
const USER_ID = "0f9c2a5e-1b3d-4a6f-8c7e-2d4b6a8c0e1f"
const ENTRY_ID = "pm_a1b2c3d4e5f6"
const PROPOSAL_ID = "pr_a1b2c3d4e5f6"

describe("受控路径构造（唯一根出处 personalMemoryDirectory）", () => {
  test("personalMemoryPaths 基于 personalMemoryDirectory 拼出目录与固定文件", () => {
    const base = personalMemoryDirectory(ROOT, USER_ID)
    expect(base).toBe(join(ROOT, USER_ID, ".openhive", "personal-memory"))
    expect(personalMemoryPaths(ROOT, USER_ID)).toEqual({
      root: base,
      rules: join(base, "rules"),
      memory: join(base, "memory"),
      inbox: join(base, "_inbox"),
      archive: join(base, "_archive"),
      readme: join(base, "使用说明.md"),
      agents: join(base, "AGENTS.md"),
      conflicts: join(base, "_conflicts.json"),
      promotions: join(base, "_promotions.json"),
      index: join(base, "_index.json"),
    })
  })

  test("条目相对路径：常驻落 rules/，资料按类别落 memory/<子目录>", () => {
    expect(entryRelativePath("iron_rule", ENTRY_ID)).toBe(`rules/${ENTRY_ID}.md`)
    expect(entryRelativePath("conduct", ENTRY_ID)).toBe(`rules/${ENTRY_ID}.md`)
    expect(entryRelativePath("persona", ENTRY_ID)).toBe(`rules/${ENTRY_ID}.md`)
    expect(entryRelativePath("preference", ENTRY_ID)).toBe(`rules/${ENTRY_ID}.md`)
    expect(entryRelativePath("habit", ENTRY_ID)).toBe(`rules/${ENTRY_ID}.md`)
    expect(entryRelativePath("experience", ENTRY_ID)).toBe(`memory/experiences/${ENTRY_ID}.md`)
    expect(entryRelativePath("procedure", ENTRY_ID)).toBe(`memory/procedures/${ENTRY_ID}.md`)
    expect(entryRelativePath("knowledge", ENTRY_ID)).toBe(`memory/knowledge/${ENTRY_ID}.md`)
    expect(entryRelativePath("method", ENTRY_ID)).toBe(`memory/methods/${ENTRY_ID}.md`)
  })

  test("条目绝对路径与提议路径落在用户个人记忆根下", () => {
    const base = personalMemoryDirectory(ROOT, USER_ID)
    expect(entryPath(ROOT, USER_ID, "preference", ENTRY_ID)).toBe(join(base, "rules", `${ENTRY_ID}.md`))
    expect(entryPath(ROOT, USER_ID, "knowledge", ENTRY_ID)).toBe(
      join(base, "memory", "knowledge", `${ENTRY_ID}.md`),
    )
    expect(proposalRelativePath(PROPOSAL_ID)).toBe(`_inbox/${PROPOSAL_ID}.json`)
    expect(proposalPath(ROOT, USER_ID, PROPOSAL_ID)).toBe(join(base, "_inbox", `${PROPOSAL_ID}.json`))
  })

  test("归档条目路径按类别分目录", () => {
    expect(archiveEntryRelativePath("iron_rule", ENTRY_ID)).toBe(`_archive/rules/${ENTRY_ID}.md`)
    expect(archiveEntryRelativePath("experience", ENTRY_ID)).toBe(`_archive/experiences/${ENTRY_ID}.md`)
    expect(archiveEntryPath(ROOT, USER_ID, "method", ENTRY_ID)).toBe(
      join(personalMemoryDirectory(ROOT, USER_ID), "_archive", "methods", `${ENTRY_ID}.md`),
    )
  })

  test("不安全的 userId 经 personalMemoryDirectory 拒绝", () => {
    expect(() => personalMemoryPaths(ROOT, "../bob")).toThrow()
    expect(() => entryPath(ROOT, "a/b", "iron_rule", ENTRY_ID)).toThrow()
    expect(() => proposalPath(ROOT, "", PROPOSAL_ID)).toThrow()
  })
})

describe("路径段 / id 校验", () => {
  test("isSafePathSegment 接受合法路径段并拒绝穿越与分隔符注入", () => {
    expect(isSafePathSegment(USER_ID)).toBe(true)
    expect(isSafePathSegment("project-123_abc")).toBe(true)
    for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "bad:id", "nul\u0000byte"]) {
      expect(isSafePathSegment(bad)).toBe(false)
    }
  })

  test("assertSafePathSegment 对非法段抛出", () => {
    expect(assertSafePathSegment("ok-segment", "项目 id")).toBe("ok-segment")
    expect(() => assertSafePathSegment("../escape", "项目 id")).toThrow("项目 id")
  })

  test("entryId 必须是 pm_ + 12 位小写字母数字；proposalId 必须是 pr_ + 12 位", () => {
    expect(assertEntryId(ENTRY_ID)).toBe(ENTRY_ID)
    expect(assertProposalId(PROPOSAL_ID)).toBe(PROPOSAL_ID)
    for (const bad of ["", "../pm_a1b2c3d4e5f6", "pm_short", "pm_ABCDEF123456", "pm_a1b2c3d4e5f6/x", "pm_a1b2c3d4e5f6\n"]) {
      expect(() => assertEntryId(bad)).toThrow()
    }
    for (const bad of ["", "pr_short", "pm_a1b2c3d4e5f6", "pr_a1b2c3d4e5f6/.."]) {
      expect(() => assertProposalId(bad)).toThrow()
    }
  })

  test("entryRelativePath 拒绝未知类别与非法 id", () => {
    expect(() => entryRelativePath("unknown" as never, ENTRY_ID)).toThrow()
    expect(() => entryRelativePath("iron_rule", "../escape")).toThrow()
    expect(() => archiveEntryRelativePath("iron_rule", "..")).toThrow()
  })
})

describe("相对路径白名单与解析防穿越", () => {
  test("白名单内的相对路径被接受", () => {
    for (const path of [
      "使用说明.md",
      "AGENTS.md",
      `rules/${ENTRY_ID}.md`,
      `memory/experiences/${ENTRY_ID}.md`,
      `memory/procedures/${ENTRY_ID}.md`,
      `memory/knowledge/${ENTRY_ID}.md`,
      `memory/methods/${ENTRY_ID}.md`,
      `_inbox/${PROPOSAL_ID}.json`,
      `_archive/rules/${ENTRY_ID}.md`,
      `_archive/experiences/${ENTRY_ID}.md`,
      `_archive/_inbox/${PROPOSAL_ID}.json`,
      "_conflicts.json",
      "_promotions.json",
      "_index.json",
    ]) {
      expect(isAllowedPersonalMemoryRelativePath(path)).toBe(true)
    }
  })

  test("白名单外的路径与 ../ 穿越一律拒绝", () => {
    for (const path of [
      "",
      ".",
      "..",
      "../etc/passwd",
      "rules/../rules/pm_a1b2c3d4e5f6.md",
      "rules/../../outside.md",
      "/etc/passwd",
      "rules\\pm_a1b2c3d4e5f6.md",
      "rules/not-an-entry.md",
      "rules/pm_short.md",
      "memory/unknown/pm_a1b2c3d4e5f6.md",
      "memory/experiences/../rules/pm_a1b2c3d4e5f6.md",
      "_inbox/not-a-proposal.json",
      "_archive/unknown/pm_a1b2c3d4e5f6.md",
      "使用说明.md/../AGENTS.md",
      "other.json",
    ]) {
      expect(isAllowedPersonalMemoryRelativePath(path)).toBe(false)
    }
  })

  test("resolvePersonalMemoryPath 只解析白名单相对路径；../ 抛出", () => {
    const base = personalMemoryDirectory(ROOT, USER_ID)
    expect(resolvePersonalMemoryPath(ROOT, USER_ID, `memory/knowledge/${ENTRY_ID}.md`)).toBe(
      join(base, "memory", "knowledge", `${ENTRY_ID}.md`),
    )
    expect(resolvePersonalMemoryPath(ROOT, USER_ID, "_conflicts.json")).toBe(join(base, "_conflicts.json"))
    expect(() => resolvePersonalMemoryPath(ROOT, USER_ID, "../other/pm_a1b2c3d4e5f6.md")).toThrow()
    expect(() => resolvePersonalMemoryPath(ROOT, USER_ID, `rules/../../${ENTRY_ID}.md`)).toThrow()
  })
})
