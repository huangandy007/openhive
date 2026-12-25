import { describe, expect, test } from "bun:test"
import {
  ARCHIVE_DIRECTORIES,
  DEFAULT_SYSTEM_SKILLS_ROOT,
  DIRECTORY_NAMES,
  ENV,
  FILE_NAMES,
  KIND_DIRECTORIES,
  KIND_IDS,
  KIND_LABELS,
  MEMORY_KINDS,
  RULE_KINDS,
  SCENARIO_TAGS,
  personalMemoryConfig,
  systemSkillsRoot,
  type PersonalMemoryKind,
} from "../../src/personal-memory/constants"

describe("个人记忆 9 类闭集与中文标签", () => {
  test("9 类闭集固定为常驻 5 类 + 资料 4 类", () => {
    expect(KIND_IDS).toEqual([
      "iron_rule",
      "conduct",
      "persona",
      "preference",
      "habit",
      "experience",
      "procedure",
      "knowledge",
      "method",
    ])
    expect(RULE_KINDS).toEqual(["iron_rule", "conduct", "persona", "preference", "habit"])
    expect(MEMORY_KINDS).toEqual(["experience", "procedure", "knowledge", "method"])
    expect([...RULE_KINDS, ...MEMORY_KINDS]).toEqual([...KIND_IDS])
    expect(new Set(KIND_IDS).size).toBe(9)
  })

  test("每个类别都有固定中文标签", () => {
    const expected: Record<PersonalMemoryKind, string> = {
      iron_rule: "铁律",
      conduct: "行为准则",
      persona: "人设",
      preference: "偏好",
      habit: "习惯",
      experience: "经验",
      procedure: "做事流程",
      knowledge: "知识",
      method: "方法",
    }
    expect(KIND_LABELS).toEqual(expected)
  })

  test("类别落点目录：常驻落 rules/，资料落 memory/<子目录>", () => {
    expect(KIND_DIRECTORIES).toEqual({
      iron_rule: "rules",
      conduct: "rules",
      persona: "rules",
      preference: "rules",
      habit: "rules",
      experience: "memory/experiences",
      procedure: "memory/procedures",
      knowledge: "memory/knowledge",
      method: "memory/methods",
    })
  })

  test("归档目录名按类别区分常驻与资料子目录", () => {
    expect(ARCHIVE_DIRECTORIES).toEqual({
      iron_rule: "rules",
      conduct: "rules",
      persona: "rules",
      preference: "rules",
      habit: "rules",
      experience: "experiences",
      procedure: "procedures",
      knowledge: "knowledge",
      method: "methods",
    })
  })
})

describe("目录与文件名常量", () => {
  test("目录名与固定元数据文件名固定", () => {
    expect(DIRECTORY_NAMES).toEqual({
      rules: "rules",
      memory: "memory",
      experiences: "experiences",
      procedures: "procedures",
      knowledge: "knowledge",
      methods: "methods",
      inbox: "_inbox",
      archive: "_archive",
    })
    expect(FILE_NAMES).toEqual({
      readme: "使用说明.md",
      agents: "AGENTS.md",
      conflicts: "_conflicts.json",
      promotions: "_promotions.json",
      index: "_index.json",
    })
  })

  test("场景标签闭集为 private / shared", () => {
    expect(SCENARIO_TAGS).toEqual(["private", "shared"])
  })
})

describe("环境变量默认值与读取", () => {
  test("未配置时全部落到契约默认值", () => {
    const config = personalMemoryConfig({})
    expect(config).toEqual({
      rulesBudgetChars: 5000,
      rulesMaxEntries: 50,
      proposeCallLimit: 3,
      cardsPerSession: 2,
      sessionSearchBudget: 6000,
      checkpointTurns: 10,
      applyHintsPerSession: 2,
      tidyPendingThreshold: 5,
      systemSkillsRoot: "/assets/system/skills",
    })
    expect(DEFAULT_SYSTEM_SKILLS_ROOT).toBe("/assets/system/skills")
  })

  test("环境变量覆盖每个默认值", () => {
    const config = personalMemoryConfig({
      [ENV.RULES_BUDGET]: "1800",
      [ENV.RULES_MAX_ENTRIES]: "40",
      [ENV.PROPOSE_CALL_LIMIT]: "5",
      [ENV.CARDS_PER_SESSION]: "4",
      [ENV.SESSION_SEARCH_BUDGET]: "9000",
      [ENV.CHECKPOINT_TURNS]: "12",
      [ENV.APPLY_HINTS_PER_SESSION]: "6",
      [ENV.TIDY_PENDING_THRESHOLD]: "7",
      [ENV.SYSTEM_SKILLS_ROOT]: "/opt/openhive/system/skills",
    })
    expect(config).toEqual({
      rulesBudgetChars: 1800,
      rulesMaxEntries: 40,
      proposeCallLimit: 5,
      cardsPerSession: 4,
      sessionSearchBudget: 9000,
      checkpointTurns: 12,
      applyHintsPerSession: 6,
      tidyPendingThreshold: 7,
      systemSkillsRoot: "/opt/openhive/system/skills",
    })
  })

  test("SYSTEM_SKILLS_ROOT 默认跟随 OPENHIVE_ASSETS_ROOT（缺省 /assets）", () => {
    expect(systemSkillsRoot({})).toBe("/assets/system/skills")
    expect(systemSkillsRoot({ [ENV.ASSETS_ROOT]: "/srv/assets" })).toBe("/srv/assets/system/skills")
    expect(systemSkillsRoot({ [ENV.ASSETS_ROOT]: "/srv/assets/" })).toBe("/srv/assets/system/skills")
    expect(
      systemSkillsRoot({
        [ENV.ASSETS_ROOT]: "/ignored",
        [ENV.SYSTEM_SKILLS_ROOT]: "/explicit/skills",
      }),
    ).toBe("/explicit/skills")
  })

  test("非法数字（非整数 / 0 / 负数）回落默认值", () => {
    const config = personalMemoryConfig({
      [ENV.RULES_BUDGET]: "abc",
      [ENV.RULES_MAX_ENTRIES]: "0",
      [ENV.PROPOSE_CALL_LIMIT]: "-2",
      [ENV.CARDS_PER_SESSION]: "2.5",
      [ENV.SESSION_SEARCH_BUDGET]: "",
    })
    expect(config.rulesBudgetChars).toBe(5000)
    expect(config.rulesMaxEntries).toBe(50)
    expect(config.proposeCallLimit).toBe(3)
    expect(config.cardsPerSession).toBe(2)
    expect(config.sessionSearchBudget).toBe(6000)
  })

  test("环境变量名与 C-STORAGE-8 逐字一致", () => {
    expect(ENV).toEqual({
      WORKSPACE_ROOT: "OPENHIVE_WORKSPACE_ROOT",
      ASSETS_ROOT: "OPENHIVE_ASSETS_ROOT",
      SYSTEM_SKILLS_ROOT: "OPENHIVE_SYSTEM_SKILLS_ROOT",
      RULES_BUDGET: "OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET",
      RULES_MAX_ENTRIES: "OPENHIVE_PERSONAL_MEMORY_RULES_MAX_ENTRIES",
      SESSION_SEARCH_BUDGET: "OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET",
      PROPOSE_CALL_LIMIT: "OPENHIVE_PERSONAL_MEMORY_PROPOSE_CALL_LIMIT",
      CARDS_PER_SESSION: "OPENHIVE_PERSONAL_MEMORY_CARDS_PER_SESSION",
      CHECKPOINT_TURNS: "OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS",
      APPLY_HINTS_PER_SESSION: "OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION",
      TIDY_PENDING_THRESHOLD: "OPENHIVE_PERSONAL_MEMORY_TIDY_PENDING_THRESHOLD",
    })
  })
})
