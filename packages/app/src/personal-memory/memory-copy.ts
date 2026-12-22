/**
 * 027 · 个人记忆：全部用户可见固定文案的**唯一出处**（T008 / C-UI-2/5/6/9 / FR-044）。
 *
 * 纪律：
 * - 文案只在这里写；组件、客户端一律从这里取（`#002-06` 同一前提单一出处）。
 * - 仅中文；不出现内部术语（目录名、字段名、JSON 键、工具名、文件路径）。
 * - 动态数字/姓名用函数拼，保证格式（如 `1200 / 1500 字 · 12 / 30 条`）也只在一个地方。
 * - 测试 `memory-copy.test.ts` 逐字断言并扫描全部字符串；改文案先改测试再改这里。
 */

import type { MemoryKind } from "./memory-api"

/** FR-002：定位语（只在空状态、新增表单顶部、使用说明出现）。 */
export const POSITIONING_LINE = "项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走"

/** C-UI-5 / FR-042 / FR-052：空状态文案与三条隐私承诺。 */
export const EMPTY_COPY = {
  guidance: "在任意项目里对 AI 说『记住：……』，或点下面的示例，或点『＋ 新增记忆』",
  use: "用这个",
  skip: "不用",
  examplesNote: "示例内置、不含任何用户数据；点「用这个」打开预填好的新建表单，本人保存后才生效，不会自动写入。",
  privacyTitle: "三条隐私承诺",
  privacyLines: [
    "仅本人可见（管理员默认只看元数据）",
    "案件事实、证据、业务数据永不进入",
    "随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存",
  ],
} as const

/** C-UI-5 / FR-042：空状态 3 条示例（内置、不含任何用户数据）。 */
export const EMPTY_EXAMPLES = [
  {
    key: "conclusion",
    kind: "preference",
    title: "结论先行：先给结果，再给依据",
    body: "先给结果和依据，再给细节。",
  },
  {
    key: "source",
    kind: "iron_rule",
    title: "数字和结论必须标注来源文件和页码",
    body: "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处，宁可不写。",
  },
  {
    key: "amount",
    kind: "preference",
    title: "金额统一折算为万元、保留两位小数",
    body: "涉及金额时统一折算为万元，并保留两位小数。",
  },
] as const satisfies readonly {
  readonly key: string
  readonly kind: MemoryKind
  readonly title: string
  readonly body: string
}[]

/** FR-004 / FR-005 / §4.5：9 类闭集的中文标签与判定口诀简写。 */
export const KIND_COPY: Readonly<Record<MemoryKind, { readonly label: string; readonly mnemonic: string }>> = {
  persona: { label: "人设", mnemonic: "对 AI 角色、称呼、口吻的设定" },
  conduct: { label: "行为准则", mnemonic: "默认做法，可按场景或用户指令放宽" },
  iron_rule: { label: "铁律", mnemonic: "任何情况都不可违反的红线" },
  preference: { label: "我的偏好", mnemonic: "对回答 / 成果的具体喜好（含文风、详略、是否用表格）" },
  habit: { label: "习惯", mnemonic: "AI 观察到的重复行为，确认后才生效" },
  experience: { label: "经验", mnemonic: "第一人称、带条件的教训或判断" },
  procedure: { label: "做事流程", mnemonic: "有固定顺序、可照着执行的步骤" },
  knowledge: { label: "知识", mnemonic: "客观口径、规范、概念，不带个人经历" },
  method: { label: "方法", mnemonic: "需要判断和变通的研判思路 / 套路" },
}

/** C-UI-2 / FR-038：左栏导航文案。 */
export const NAV_COPY = {
  title: "我的记忆",
  subtitle: (userName: string) => `跨项目 · 仅${userName}自己可见`,
  addGlyph: "＋",
  addAriaLabel: "新增记忆",
  segmentLabels: {
    rules: "规矩类",
    memory: "资料类",
    footprint: "足迹",
  },
  pending: "待确认",
  residentGroup: "常驻 · 每次对话注入",
  libraryGroup: "资料 · 按需检索",
  footprint: "工作足迹",
  footprintSub: "项目与成果（12 个月）",
  usageTitle: "常驻用量",
  usageChars: (used: number, budget: number) => `${used} / ${budget} 字`,
  usageCount: (used: number, budget: number) => `${used} / ${budget} 条`,
  mergeHint: (count: number) => `建议合并 ${count} 条`,
  exportAction: "导出",
  importAction: "导入",
  checkupAction: "体检（检查记忆）",
  tidyAction: "整理一下",
  readFailed: "读取失败",
} as const

/** C-UI-2 / C-UI-9 / FR-039：中栏文案。 */
export const CENTER_COPY = {
  title: "我的记忆",
  privacyPill: "仅自己可见 · 跨项目",
  addMemory: "＋ 新增记忆",
  exportAction: "导出",
  searchPlaceholder: "搜索记忆（标题 / 内容 / 标签）",
  usageTitle: "常驻规则用量（每次对话都会注入）",
  usageLine: (chars: number, budgetChars: number, count: number, budgetCount: number) =>
    `${chars} / ${budgetChars} 字 · ${count} / ${budgetCount} 条`,
  usageNear: (remaining: number) => `接近上限：还剩 ${remaining} 字。建议把常用经验降级为按需检索`,
  usageNearWithMerge: (remaining: number, mergeCount: number) =>
    `接近上限：还剩 ${remaining} 字。建议合并 ${mergeCount} 条相近的偏好，或把常用经验降级为按需检索`,
  usageOver: (over: number) => `已达上限：超出 ${over} 字。建议合并相近的偏好，或把常用经验降级为按需检索`,
  usageOverCount: (over: number) => `已达上限：超出 ${over} 条。建议合并相近的偏好，或把常用经验降级为按需检索`,
  truncated: (count: number) => `有 ${count} 条未加载`,
  statPending: (count: number) => `待确认 ${count}`,
  statConflict: (count: number) => `重复 / 冲突 ${count}`,
  statOverdue: (count: number) => `超期未复核 ${count}`,
  statScope: (global: number, scenario: number, project: number) =>
    `作用域分布：全局 ${global} · 场景 ${scenario} · 项目 ${project}`,
  sectionRules: (count: number) => `规矩类 · 常驻 ${count}`,
  sectionRulesHint: "每次对话都注入：全局 + 当前场景 + 本项目",
  sectionLibrary: (count: number) => `资料类 · 按需检索 ${count}`,
  sectionLibraryHint: "不常驻，AI 需要时按需检索取用",
  readFailed: "读取失败",
  loading: "正在加载…",
  noMatch: "没有找到匹配的记忆",
} as const

/** C-UI-2：条目卡片文案。 */
export const CARD_COPY = {
  updatedLabel: (date: string) => `更新 ${date}`,
  usageCount: (count: number) => `引用 ${count} 次`,
  overdue: "已超期",
  unloaded: "未加载",
  disabled: "已停用",
  menu: "操作",
  edit: "编辑",
  disable: "停用",
  enable: "启用",
  correct: "更正",
  remove: "删除",
  rescope: "调整作用域",
  scopeGlobal: "全局",
  scopeScenario: "场景",
  scopeProject: "具体项目",
} as const

/** 作用域显示名：只展示给人看的类别词，不暴露内部标签。 */
export function scopeLabel(scope: string): string {
  if (scope.startsWith("scenario:")) return CARD_COPY.scopeScenario
  if (scope.startsWith("project:")) return CARD_COPY.scopeProject
  return CARD_COPY.scopeGlobal
}

/** C-UI-6 / FR-040：新增 / 编辑 / 更正 / 改作用域表单文案。 */
export const FORM_COPY = {
  positioning: POSITIONING_LINE,
  modes: {
    add: { title: "新增记忆", submit: "保存" },
    edit: { title: "编辑记忆", submit: "保存" },
    correct: { title: "更正记忆", submit: "保存更正" },
    rescope: { title: "调整作用域", submit: "保存作用域" },
  },
  titleLabel: "标题",
  bodyLabel: "正文",
  kindLabel: "类别",
  scopeLabel: "作用域",
  reviewAtLabel: "何时复核（可选）",
  titlePlaceholder: "例：结论先行，先给结果再给依据",
  bodyPlaceholder: "例：先给结论和依据，再给细节。",
  pointerHint: "规范或模板只留平台 / 项目内已有内容的指针，不复述正文",
  correctNote: "更正后旧版本会保留，可随时找回",
  cancel: "取消",
  globalScope: "全局（所有项目）",
  titleTooLong: (max: number) => `标题过长：最多 ${max} 字`,
  bodyTooLong: (max: number) => `内容超出上限请拆条：最多 ${max} 字`,
  charCount: (current: number, max: number) => `${current} / ${max} 字`,
  saveFailed: "保存失败，请稍后重试",
} as const

/** C-UI-3 / FR-037：右栏提醒行三态紧凑文案与悬停详情卡。 */
export const ALERT_COPY = {
  /** 单行多段提醒时用于与「案件提醒」区分。 */
  label: "记忆提议",
  pending: (count: number) => `记忆提议：${count}`,
  none: "记忆提议：0",
  failed: "记忆提议：失败",
  /** 会话内页面级读取失败提示仍使用「读取失败」完整口径。 */
  readFailed: "读取失败",
  detailTitle: "记忆提议",
  detailPending: (count: number) => `待确认提议 ${count} 条`,
  detailNone: "暂无待确认提议",
  detailFailed: "记忆提议读取失败",
  detailPendingHint: "仅本人可见 · 点击进入「我的记忆」待确认区",
  detailNoneHint: "点击进入「我的记忆」待确认区",
  detailFailedHint: "点击进入「我的记忆」",
} as const

/** C-UI-4 / FR-016：会话内确认卡固定短语。 */
export const CONFIRM_COPY = {
  header: "记忆提议 · AI 想记住",
  confirm: "确认",
  edit: "改一改",
  keepInProject: "只留本项目",
  reject: "不要",
  keepInProjectNote: "只在这个项目里生效，其他项目看不到",
  footer:
    "只存入『我的记忆』，仅你本人可见，不写入项目文件；确认后下一条消息生效。不点就一直留作待确认，不设默认选项",
  savedStatus: "已保存到我的记忆",
  rejectedStatus: "已忽略这条提议",
  actionLabels: {
    create: "新增",
    corroborate: "补充来源",
    refine: "更新",
    correct: "更正",
  },
  applicableLabel: "适用：",
  expandFull: "展开全文",
  collapse: "收起",
  actionFailed: "操作失败，请稍后重试",
} as const

/** C-UI-4 / FR-020：冲突四选一固定短语。 */
export const CONFLICT_COPY = {
  header: "记忆冲突 · 与已有条目不一致",
  choices: {
    newReplacesOld: "用新的替换旧的（旧条目归档，可回滚）",
    keepOld: "保留旧的（不改）",
    keepBoth: "两条都留，按场景区分",
    defer: "先不改，记为待定",
  },
  footer: "不设默认；不选就保持原样",
  existingColumn: (kindLabel: string) => `已有 · ${kindLabel}`,
  proposedColumn: "本次提议 · 修正",
  confirmedLabel: (date: string) => `已确认 ${date}`,
  usageCount: (count: number) => `引用 ${count} 次`,
  proposedAtLabel: (date: string) => `提议于 ${date}`,
  resolvedStatus: "已处理",
  indexWarning: "索引稍后更新",
  actionFailed: "操作失败，请稍后重试",
} as const

/** C-UI-4 / C-UI-8 / FR-016 / FR-045：待确认区固定短语。 */
export const PENDING_COPY = {
  title: "待确认的提议",
  note: "逐条确认后才保存；不设默认动作，想起来再处理",
  loading: "正在读取…",
  readFailed: "读取失败",
  empty: "没有待确认的提议",
  tidyHint: "待确认较多，可在左下方点『整理一下』批量处理",
  editTitle: "修改后保存",
  savedStatus: "已保存到我的记忆",
  actionFailed: "操作失败，请稍后重试",
} as const

/** C-UI-7 / FR-044 / FR-046 / FR-047：工作足迹固定短语。 */
export const FOOTPRINT_COPY = {
  bar: (summaryLine: string) => `工作足迹（近 12 个月）· ${summaryLine} · 自动汇总，不占字数`,
  expand: "展开 ▾",
  collapse: "收起 ▴",
  loading: "正在读取…",
  readFailed: "读取失败",
  close: "关闭工作足迹",
  reopen: "开启工作足迹",
  closeNote: "关闭后不再汇总，可随时重开",
  privacyNote: "只记项目类型、时间范围和产出类型，不记案件名、人名、金额",
  disabled: "工作足迹已关闭",
  disabledHint: "关闭后不再汇总，也不展示；可随时重开",
  error: "操作失败，请稍后重试",
  monthlyTitle: "近 12 个月",
  yearlyTitle: "更早年份 · 年度汇总",
  yearlyLine: (year: number, projectCount: number, sessionCount: number, artifactCount: number) =>
    `${year} 年 · ${projectCount} 个项目 · ${sessionCount} 次会话 · ${artifactCount} 份成果`,
  projectType: {
    private: "私有项目",
    shared: "共享项目",
    未知: "未知",
  },
  monthLabel: (month: string) => {
    const matched = /^(\d{4})-(\d{2})$/.exec(month)
    return matched ? `${matched[1]} 年 ${Number(matched[2])} 月` : month
  },
  docLine: (type: string, count: number) => `${type} ${count} 份`,
} as const

export const WORK_FOOTPRINT_PREF_KEY = "personalMemory.workFootprint"

/** C-UI-8 / FR-048：整理建议面板固定短语。 */
export const TIDY_COPY = {
  title: "整理建议",
  note: "只给建议，不会自动修改；逐条确认后才生效",
  loading: "正在生成整理建议…",
  readFailed: "读取失败",
  empty: "没有需要整理的建议",
  confirm: "确认",
  reject: "不要",
  rejectAll: "一键拒绝",
  statusDone: "已按建议处理",
  error: "操作失败，请稍后重试",
  involved: (count: number) => `涉及 ${count} 条记忆`,
  typeLabels: {
    merge_similar: "合并近似",
    downgrade_scope: "降级作用域",
    archive_disable: "停用归档",
    fix_contradiction: "修正矛盾",
  },
} as const

/** C-UI-8 / FR-049：检查记忆报告固定短语。 */
export const CHECKUP_COPY = {
  title: "检查记忆",
  note: "只报告问题，不会自动修改；请按提示逐条处理",
  loading: "正在检查记忆…",
  readFailed: "读取失败",
  clear: "没有发现问题",
  checked: (count: number) => `已检查 ${count} 条记忆`,
  involved: (count: number) => `涉及 ${count} 条记忆`,
  typeLabels: {
    broken_supersedes: "新旧版本链接断了",
    invalid_scenario_tag: "场景标签无效",
    archived_project_ref: "指向已归档项目",
    missing_source: "缺少来源",
    over_budget_rules: "常驻规则超出预算",
    duplicate_title: "标题重复",
  },
} as const

/** C-UI-8 / FR-051：导入记忆弹窗固定短语。 */
export const IMPORT_COPY = {
  title: "导入记忆",
  intro: "选择之前导出的记忆包；先校验内容，确认后才会替换当前数据",
  chooseLabel: "选择导出包",
  chosenFile: (name: string) => `已选择：${name}`,
  validating: "正在校验导出包…",
  summaryTitle: "校验结果",
  summaryLine: (entries: number, pending: number, archived: number) =>
    `条目 ${entries} · 待确认 ${pending} · 归档 ${archived}`,
  summaryDetail: (rules: number, memories: number, conflicts: number) =>
    `规矩 ${rules} · 资料 ${memories} · 冲突 ${conflicts}`,
  warningsTitle: "警告",
  confirmNote: "导入前会自动备份当前数据并生成回滚点；确认导入后整体替换当前记忆。取消不会改动任何数据。",
  cancel: "取消",
  confirm: "确认导入",
  committing: "正在导入…",
  doneTitle: "导入完成",
  rollback: (id: string) => `回滚点：${id}`,
  close: "关闭",
  invalidTitle: "导出包校验失败",
  invalidNote: "当前数据未改动；请按下面的位置修正后重新选择导出包",
  errorTitle: "导入失败",
  actionFailed: "操作失败，请稍后重试",
} as const

export const EXPORT_COPY = {
  title: "导出我的记忆",
  intro: "两种格式任选一种下载到本机",
  zipLabel: "导出（压缩包）",
  zipNote: "完整导出包，可再次导入恢复",
  markdownLabel: "导出（阅读版 Markdown）",
  markdownNote: "仅用于阅读，不能重新导入",
  close: "关闭",
  downloading: "正在准备下载…",
  error: "导出失败，请稍后重试",
} as const

/** C-INJ-7 / FR-041：回复下方轻量生效提示的类别词与动作文案。 */
export const APPLY_HINT_COPY = {
  kindWords: {
    persona: "人设",
    conduct: "行为准则",
    iron_rule: "铁律",
    preference: "偏好",
    habit: "习惯",
    experience: "经验",
    procedure: "做事流程",
    knowledge: "知识",
    method: "方法",
  },
  line: (kind: MemoryKind, title: string) => `已按你的${APPLY_HINT_COPY.kindWords[kind]}：${title}`,
  view: "查看",
  disable: "停用",
  mute: "不再提示",
  disabled: "已停用",
  actionFailed: "操作失败，请稍后重试",
} as const

/** 客户端三态错误的兜底中文文案（服务端 `{ok:false,error}` 优先，用其原文）。 */
export const API_COPY = {
  networkFailed: "连接服务失败，请检查网络后重试",
  badResponse: "服务返回的数据格式不对",
  unauthorized: "登录状态已失效，请重新登录",
  requestFailed: "请求失败，请稍后重试",
  readFailed: "读取失败",
} as const
