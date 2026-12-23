import { describe, expect, test } from "bun:test"
import { RESERVED_SKILL_NAMES } from "../../src/skill/reserved"

describe("系统保留 skill 名（C-SKILL-1 / FR-010）", () => {
  test("RESERVED_SKILL_NAMES 单一出处包含 personal-memory 与 browser-automation", () => {
    expect(RESERVED_SKILL_NAMES).toEqual(["personal-memory", "browser-automation"])
    expect(RESERVED_SKILL_NAMES.includes("personal-memory")).toBe(true)
    expect(RESERVED_SKILL_NAMES.includes("browser-automation")).toBe(true)
  })
})
