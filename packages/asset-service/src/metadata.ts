/**
 * 资产统一元数据模型（FR-001）。
 *
 * 这个文件只是「契约」：类型、闭集、校验规则。它不碰数据库、不碰文件系统，
 * **也不许引 Node 内置模块**——前端把它当运行时常量来源（`ASSET_*` / label 表 /
 * `CONTENT_LIMITS`），Vite 会把整个模块打进浏览器图，`node:*` 会被换成「一访问就抛」
 * 的桩，模块加载即失败、整页白板（2026-11-01 真栈实测）。`metadata.test.ts` 有一条守卫钉住。
 *
 * 资产表落在 `auth` schema（D0-1），文件落在 `/assets`（D0-2），两者由后续 task 接上。
 */

/**
 * 绝对路径判定（**不引 `node:path`**，原因见文件头）。
 *
 * 只认两种绝对形态：盘符（`C:/x`、`C:\x`）与前导分隔符（`/x`、`\x`）。剩下能绕过它的形态
 * ——空串、`.`、`..` 段——由下面的「空段」规则兜住；两处合起来与「`path.isAbsolute` + 逐段检查」
 * 等价（`metadata.test.ts` 的 `iterationWorkspace` 用例逐形态钉住）。非字符串会在 `.split` 处
 * 抛 `TypeError`，与引 `node:path` 时的行为一致。
 */
const 是绝对路径 = (value: string) => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(value)

export const ASSET_TYPES = ["skill", "site_skill", "mcp", "knowledge_base"] as const
export type AssetType = (typeof ASSET_TYPES)[number]

export const ASSET_TYPE_LABELS: Record<AssetType, string> = {
  skill: "Skill",
  site_skill: "站点技能",
  mcp: "MCP",
  knowledge_base: "知识库",
}

/**
 * 可见范围（FR-006；需求 3b 起四档）。部门当前是自由文本（D0-4 的技术债），
 * 所以这里只固定档位，不引入部门 ID。
 *
 * `targeted`（指定人员，2026-10-27）**不是第四个空间**：它不给任何空间读权，读只来自
 * 作者身份与 `auth.role_resource` 的授权行。别在 `spaceAllowsRead()` 之外再写一套判定
 * （`#002-06`）。
 */
export const ASSET_VISIBILITIES = ["global", "department", "targeted", "personal"] as const
export type AssetVisibility = (typeof ASSET_VISIBILITIES)[number]

export const ASSET_VISIBILITY_LABELS: Record<AssetVisibility, string> = {
  global: "全局",
  department: "部门",
  targeted: "指定人员",
  personal: "个人",
}

/**
 * 7 个状态，按 D0-7 的裁定。
 *
 * 驳回不是第 8 个状态，而是 `in_review -> draft` 的转移事件（见 lifecycle.ts）。
 */
export const ASSET_STATUSES = [
  "draft",
  "in_review",
  "pending_tech",
  "published",
  "iterating",
  "offline",
  "archived",
] as const
export type AssetStatus = (typeof ASSET_STATUSES)[number]

export const ASSET_STATUS_LABELS: Record<AssetStatus, string> = {
  draft: "草稿",
  in_review: "审核中",
  pending_tech: "待技术发布",
  published: "已发布",
  iterating: "迭代中",
  offline: "已下线",
  archived: "已归档",
}

/**
 * 资产元数据。字段与 FR-001 的清单一一对应，另加 D0-15 的 `category`。
 *
 * 计数 / 评分 / 反馈今天没有真值来源（T011 才落表），但模型先留位置；
 * 后续写入方必须填真实值，禁止用假数据把界面撑满。
 */
export interface AssetMetadata {
  /** 稳定 ID；后续由资产服务生成，不用名称做键。 */
  id: string
  name: string
  type: AssetType
  /**
   * 站点技能规范系统标识（frontmatter `id`，029 FR-001 / FR-003）。
   * `type === "site_skill"` 时必填且非空；其余资产恒为 `null`。
   */
  siteId: string | null
  description: string
  /** 一句话功能描述，专供左栏悬停浮层（2026-10-31）。空串 = 未填，悬停回落到 SKILL.md。 */
  summary: string
  /** 资产专属注意事项（2026-10-31）。空串 = 未填。产品级提示不在这里。 */
  precautions: string
  /** 图标标识，前端按标识映射到视觉资产。 */
  icon: string
  /** 业务分类 ID，取值见 categories.ts；单值，不等同于 tags。 */
  category: string
  tags: readonly string[]
  ownerId: string
  ownerName: string
  /** 所属部门，当前是自由文本；`department` 可见范围时必填。 */
  department: string
  visibility: AssetVisibility
  /** 从 1 开始的整数；迭代时 +1。 */
  version: number
  status: AssetStatus
  favoriteCount: number
  usageCount: number
  /** 0..5 的平均分。 */
  rating: number
  ratingCount: number
  feedbackCount: number
  /** Unix 秒。 */
  createdAt: number
  updatedAt: number
  publishedAt: number | null
  archivedAt: number | null
  /** 最近一次发起迭代的变更说明（设计 2026-11-01 §3）；没发起过是空串。 */
  readonly iterationNote: string
  /** 工作副本相对**用户沙箱根**的路径；没有工作副本是 `null`。 */
  readonly iterationWorkspace: string | null
}

/**
 * 三个内容字段的长度上限（2026-10-31）。
 *
 * `summary` 卡在 200：悬停浮层只有 260px 宽、最多 320px 高，再长就读不完了。
 * 上限按 `String.length`（UTF-16 码元）计——中文常用字是 1，够用，不做字素簇统计。
 */
export const CONTENT_LIMITS = {
  description: 2000,
  summary: 200,
  precautions: 1000,
} as const

export type AssetContentField = keyof typeof CONTENT_LIMITS

export interface MetadataIssue {
  field: string
  message: string
}

const REQUIRED_TEXT_FIELDS = [
  "id",
  "name",
  "description",
  "icon",
  "category",
  "ownerId",
  "ownerName",
] as const

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0
}

function isUnixSecondsOrNull(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value)
}

/**
 * 返回全部问题，而不是遇到第一条就抛。
 * 调用方（T003 的写入路径）可以一次把问题告诉用户，前端也能逐字段标红。
 */
export function validateAssetMetadata(input: AssetMetadata): MetadataIssue[] {
  const issues: MetadataIssue[] = []

  for (const field of REQUIRED_TEXT_FIELDS) {
    const value = input[field]
    if (typeof value !== "string" || value.trim() === "") {
      issues.push({ field, message: "不能为空" })
    }
  }

  for (const field of ["description", "summary", "precautions"] as const) {
    // `description` 的「必须是字符串 / 不能为空」已由上面的 REQUIRED_TEXT_FIELDS 报过；
    // 这里只补它没有的长度上限，避免同一处问题报两条（#002-06）。
    const 问题 =
      field === "description"
        ? contentLengthIssue(field, input[field])
        : validateContentField(field, input[field])
    if (问题 !== undefined) issues.push(问题)
  }

  if (!isOneOf(ASSET_TYPES, input.type)) {
    issues.push({ field: "type", message: `必须是 ${ASSET_TYPES.join(" / ")} 之一` })
  }
  // 站点标识与资产类型的绑定（029 FR-001 / FR-003）：`site_skill` 必须有非空 `siteId`，
  // 其余类型不得携带（库里 `site_id` 可空、没有跨列 CHECK，应用层是唯一一道门）。
  // `undefined` 按 `null` 处理，兼容旧调用方尚未显式填 `siteId` 的夹具 / 历史构造。
  if (input.type === "site_skill") {
    if (typeof input.siteId !== "string" || input.siteId.trim() === "") {
      issues.push({ field: "siteId", message: "站点技能必须填写站点标识" })
    }
  } else if (input.siteId !== null && input.siteId !== undefined) {
    issues.push({ field: "siteId", message: "仅站点技能可以填写站点标识" })
  }
  if (!isOneOf(ASSET_STATUSES, input.status)) {
    issues.push({ field: "status", message: `必须是 ${ASSET_STATUSES.join(" / ")} 之一` })
  }
  if (!isOneOf(ASSET_VISIBILITIES, input.visibility)) {
    issues.push({ field: "visibility", message: `必须是 ${ASSET_VISIBILITIES.join(" / ")} 之一` })
  }

  if (input.visibility === "department" && (typeof input.department !== "string" || input.department.trim() === "")) {
    issues.push({ field: "department", message: "部门可见范围必须填写部门" })
  }

  if (!Array.isArray(input.tags)) {
    issues.push({ field: "tags", message: "必须是字符串数组" })
  } else {
    const seen = new Set<string>()
    for (const tag of input.tags) {
      if (typeof tag !== "string" || tag.trim() === "") {
        issues.push({ field: "tags", message: "标签必须是非空字符串" })
        continue
      }
      const normalized = tag.trim()
      if (seen.has(normalized)) {
        issues.push({ field: "tags", message: `标签重复：${normalized}` })
        continue
      }
      seen.add(normalized)
    }
  }

  if (!isNonNegativeInteger(input.version) || input.version < 1) {
    issues.push({ field: "version", message: "必须是从 1 开始的整数" })
  }

  for (const field of ["favoriteCount", "usageCount", "ratingCount", "feedbackCount"] as const) {
    if (!isNonNegativeInteger(input[field])) {
      issues.push({ field, message: "必须是非负整数" })
    }
  }

  if (!isFiniteNumber(input.rating) || input.rating < 0 || input.rating > 5) {
    issues.push({ field: "rating", message: "必须是 0 到 5 之间的数字" })
  }

  // 工作副本路径是**相对沙箱根**的片段，不是绝对路径：绝对路径进了库，换落盘根就搬不动
  // （LEARNINGS #010-04）。这里只挡形状，不挡越界——越界由 `iterationWorkspaceDirectory()` 挡。
  if (input.iterationWorkspace !== null) {
    const 相对 = input.iterationWorkspace
    if (相对 === "" || 是绝对路径(相对) || 相对.split(/[\\/]/).some((段) => 段 === "" || 段 === "." || 段 === "..")) {
      issues.push({ field: "iterationWorkspace", message: "工作副本路径必须是沙箱根下的相对路径" })
    }
  }

  for (const field of ["createdAt", "updatedAt"] as const) {
    if (!isNonNegativeInteger(input[field])) {
      issues.push({ field, message: "必须是 Unix 秒（非负整数）" })
    }
  }
  if (isNonNegativeInteger(input.createdAt) && isNonNegativeInteger(input.updatedAt) && input.updatedAt < input.createdAt) {
    issues.push({ field: "updatedAt", message: "不能早于 createdAt" })
  }

  for (const field of ["publishedAt", "archivedAt"] as const) {
    if (!isUnixSecondsOrNull(input[field])) {
      issues.push({ field, message: "必须是 null 或 Unix 秒（非负整数）" })
    }
  }

  return issues
}

/** 只判长度：长度规则只在这里出现一次，`validateContentField` 与元数据校验共用。 */
function contentLengthIssue(field: AssetContentField, value: unknown): MetadataIssue | undefined {
  if (typeof value !== "string") return undefined
  const limit = CONTENT_LIMITS[field]
  if (value.length > limit) return { field, message: `不能超过 ${limit} 字` }
  return undefined
}

/**
 * 单个内容字段的校验。
 *
 * - 不是字符串 ⇒ 报错（HTTP 来的 body 什么都可能是）；
 * - `description` 空串 ⇒ 报错（「介绍」是必填，卡片与详情都靠它）；`summary` / `precautions`
 *   允许空串（= 未填）；
 * - 超长 ⇒ 报错，消息里带上限值，前端能直接把这句话显示出来。
 */
export function validateContentField(field: AssetContentField, value: unknown): MetadataIssue | undefined {
  if (typeof value !== "string") return { field, message: "必须是字符串" }
  if (field === "description" && value.trim() === "") return { field, message: "不能为空" }
  return contentLengthIssue(field, value)
}
