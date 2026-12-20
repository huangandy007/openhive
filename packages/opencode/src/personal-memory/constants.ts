/**
 * 027 · 个人记忆领域常量（9 类闭集、目录名、上限默认值与环境变量读取）。
 *
 * 单一出处：类别闭集、中文标签、落点目录与所有可配置上限只在这里定义；工具、注入、路由、
 * 存储层都从这里取，不在各调用点各写一份（两处各写一份迟早漂）。
 */

/** 9 类闭集（常驻 5 类 + 资料 4 类），顺序即常驻预算的优先级：铁律 → 行为准则 → 人设 → 偏好 → 习惯。 */
export const KIND_IDS = [
  "iron_rule",
  "conduct",
  "persona",
  "preference",
  "habit",
  "experience",
  "procedure",
  "knowledge",
  "method",
] as const

export type PersonalMemoryKind = (typeof KIND_IDS)[number]

/** 常驻 5 类：每次对话注入（落 `rules/`）。 */
export const RULE_KINDS = ["iron_rule", "conduct", "persona", "preference", "habit"] as const
export type RuleKind = (typeof RULE_KINDS)[number]

/** 资料 4 类：按需检索（落 `memory/<子目录>/`）。 */
export const MEMORY_KINDS = ["experience", "procedure", "knowledge", "method"] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** 类别固定中文标签（写入/注入/页面共用；`preference` 按 FR-004 / 注入契约用「偏好」）。 */
export const KIND_LABELS: Record<PersonalMemoryKind, string> = {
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

export function isPersonalMemoryKind(value: string): value is PersonalMemoryKind {
  return (KIND_IDS as readonly string[]).includes(value)
}

export function isRuleKind(kind: PersonalMemoryKind): kind is RuleKind {
  return (RULE_KINDS as readonly string[]).includes(kind)
}

export function isMemoryKind(kind: string): kind is MemoryKind {
  return (MEMORY_KINDS as readonly string[]).includes(kind)
}

/** 条目落点相对目录（相对个人记忆根）。 */
export const KIND_DIRECTORIES: Record<PersonalMemoryKind, string> = {
  iron_rule: "rules",
  conduct: "rules",
  persona: "rules",
  preference: "rules",
  habit: "rules",
  experience: "memory/experiences",
  procedure: "memory/procedures",
  knowledge: "memory/knowledge",
  method: "memory/methods",
}

/** 归档落点类别目录（`_archive/<归档目录>/<id>.md`）。 */
export const ARCHIVE_DIRECTORIES: Record<PersonalMemoryKind, string> = {
  iron_rule: "rules",
  conduct: "rules",
  persona: "rules",
  preference: "rules",
  habit: "rules",
  experience: "experiences",
  procedure: "procedures",
  knowledge: "knowledge",
  method: "methods",
}

export const DIRECTORY_NAMES = {
  rules: "rules",
  memory: "memory",
  experiences: "experiences",
  procedures: "procedures",
  knowledge: "knowledge",
  methods: "methods",
  inbox: "_inbox",
  archive: "_archive",
} as const

export const FILE_NAMES = {
  readme: "使用说明.md",
  agents: "AGENTS.md",
  conflicts: "_conflicts.json",
  promotions: "_promotions.json",
  index: "_index.json",
} as const

/** MVP 场景标签闭集（来自不可变的 `auth.project_meta.type`）。 */
export const SCENARIO_TAGS = ["private", "shared"] as const
export type ScenarioTag = (typeof SCENARIO_TAGS)[number]

/**
 * 记住指令固定短语表（C-INJ-6；单一出处）。命中最后一条用户消息即触发「记住」提示行。
 * 每条短语由 `test/personal-memory/triggers.test.ts` 逐条覆盖；新增短语只改这里。
 */
export const REMEMBER_PHRASE_SOURCES = ["记住[:：]?", "沉淀一下", "记一下"] as const
export const REMEMBER_PHRASE_PATTERNS: readonly RegExp[] = REMEMBER_PHRASE_SOURCES.map((source) => new RegExp(source))

/** 环境变量名（C-STORAGE-8）。 */
export const ENV = {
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
} as const

/** `OPENHIVE_ASSETS_ROOT` 缺省值（与 009 资产根同一口径）。 */
export const DEFAULT_ASSETS_ROOT = "/assets"
export const DEFAULT_SYSTEM_SKILLS_ROOT = `${DEFAULT_ASSETS_ROOT}/system/skills`

export interface PersonalMemoryLimits {
  readonly rulesBudgetChars: number
  readonly rulesMaxEntries: number
  readonly proposeCallLimit: number
  readonly cardsPerSession: number
  readonly sessionSearchBudget: number
  readonly checkpointTurns: number
  readonly applyHintsPerSession: number
  readonly tidyPendingThreshold: number
}

export interface PersonalMemoryConfig extends PersonalMemoryLimits {
  readonly systemSkillsRoot: string
}

export const DEFAULT_LIMITS: PersonalMemoryLimits = {
  rulesBudgetChars: 1500,
  rulesMaxEntries: 30,
  proposeCallLimit: 3,
  cardsPerSession: 2,
  sessionSearchBudget: 6000,
  checkpointTurns: 10,
  applyHintsPerSession: 2,
  tidyPendingThreshold: 5,
}

/** 系统内置 skill 固定目录：显式配置优先，否则 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`。 */
export function systemSkillsRoot(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[ENV.SYSTEM_SKILLS_ROOT]?.trim()
  if (explicit) return explicit
  const assets = env[ENV.ASSETS_ROOT]?.trim() || DEFAULT_ASSETS_ROOT
  const base = assets.replace(/[\\/]+$/, "")
  return base === "" ? "/system/skills" : `${base}/system/skills`
}

function 正整数(value: string | undefined, fallback: number): number {
  const raw = value?.trim()
  if (!raw || !/^[0-9]+$/.test(raw)) return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** 导入包限额环境变量（C-STORAGE-7；单独导出，不改变既有 `ENV` 键集合）。 */
export const IMPORT_ENV = {
  MAX_TOTAL_BYTES: "OPENHIVE_PERSONAL_MEMORY_IMPORT_MAX_TOTAL_BYTES",
  MAX_FILE_BYTES: "OPENHIVE_PERSONAL_MEMORY_IMPORT_MAX_FILE_BYTES",
  MAX_FILES: "OPENHIVE_PERSONAL_MEMORY_IMPORT_MAX_FILES",
  MAX_ENTRIES: "OPENHIVE_PERSONAL_MEMORY_IMPORT_MAX_ENTRIES",
  ROLLBACK_KEEP: "OPENHIVE_PERSONAL_MEMORY_ROLLBACK_KEEP",
} as const

/** 导入上传硬上限（C-STORAGE-7）：路由与领域共用同一常量。 */
export const IMPORT_UPLOAD_HARD_CAP_BYTES = 50 * 1024 * 1024

/** 回滚点默认保留份数（data-model §10：最近 3 份，可配）。 */
export const DEFAULT_ROLLBACK_KEEP = 3

export function personalMemoryRollbackKeep(env: Record<string, string | undefined> = process.env): number {
  return 正整数(env[IMPORT_ENV.ROLLBACK_KEEP], DEFAULT_ROLLBACK_KEEP)
}

export interface PersonalMemoryImportLimits {
  readonly maxTotalBytes: number
  readonly maxFileBytes: number
  readonly maxFiles: number
  readonly maxEntries: number
}

export const DEFAULT_IMPORT_LIMITS: PersonalMemoryImportLimits = {
  maxTotalBytes: 50 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
  maxFiles: 5000,
  maxEntries: 5000,
}

/** 解析导入包限额（解压总大小 / 单文件 / 文件数 / 条目数）。 */
export function personalMemoryImportLimits(
  env: Record<string, string | undefined> = process.env,
): PersonalMemoryImportLimits {
  return {
    maxTotalBytes: 正整数(env[IMPORT_ENV.MAX_TOTAL_BYTES], DEFAULT_IMPORT_LIMITS.maxTotalBytes),
    maxFileBytes: 正整数(env[IMPORT_ENV.MAX_FILE_BYTES], DEFAULT_IMPORT_LIMITS.maxFileBytes),
    maxFiles: 正整数(env[IMPORT_ENV.MAX_FILES], DEFAULT_IMPORT_LIMITS.maxFiles),
    maxEntries: 正整数(env[IMPORT_ENV.MAX_ENTRIES], DEFAULT_IMPORT_LIMITS.maxEntries),
  }
}

/** 解析全部可配上限（测试可注入 env 对象，不依赖真实环境）。 */
export function personalMemoryConfig(
  env: Record<string, string | undefined> = process.env,
): PersonalMemoryConfig {
  return {
    rulesBudgetChars: 正整数(env[ENV.RULES_BUDGET], DEFAULT_LIMITS.rulesBudgetChars),
    rulesMaxEntries: 正整数(env[ENV.RULES_MAX_ENTRIES], DEFAULT_LIMITS.rulesMaxEntries),
    proposeCallLimit: 正整数(env[ENV.PROPOSE_CALL_LIMIT], DEFAULT_LIMITS.proposeCallLimit),
    cardsPerSession: 正整数(env[ENV.CARDS_PER_SESSION], DEFAULT_LIMITS.cardsPerSession),
    sessionSearchBudget: 正整数(env[ENV.SESSION_SEARCH_BUDGET], DEFAULT_LIMITS.sessionSearchBudget),
    checkpointTurns: 正整数(env[ENV.CHECKPOINT_TURNS], DEFAULT_LIMITS.checkpointTurns),
    applyHintsPerSession: 正整数(env[ENV.APPLY_HINTS_PER_SESSION], DEFAULT_LIMITS.applyHintsPerSession),
    tidyPendingThreshold: 正整数(env[ENV.TIDY_PENDING_THRESHOLD], DEFAULT_LIMITS.tidyPendingThreshold),
    systemSkillsRoot: systemSkillsRoot(env),
  }
}
