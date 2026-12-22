/**
 * 固定文案唯一出处（T008）：逐字钉住契约里的固定短语，并守住「纯中文、无内部术语」。
 *
 * 断言纪律：
 * - 逐字 `toBe`，不用 `toContain`（`#006-22`：子串匹配会被相似文案满足）；
 * - 期望值写**字面量**，不 import 实现常量自己比自己（`#003-05`）。
 */

import { describe, expect, test } from "bun:test"
import {
  ALERT_COPY,
  APPLY_HINT_COPY,
  API_COPY,
  CARD_COPY,
  CENTER_COPY,
  CHECKUP_COPY,
  CONFIRM_COPY,
  CONFLICT_COPY,
  EMPTY_COPY,
  EMPTY_EXAMPLES,
  EXPORT_COPY,
  FOOTPRINT_COPY,
  FORM_COPY,
  IMPORT_COPY,
  KIND_COPY,
  NAV_COPY,
  PENDING_COPY,
  POSITIONING_LINE,
  TIDY_COPY,
  WORK_FOOTPRINT_PREF_KEY,
  scopeLabel,
} from "./memory-copy"

describe("memory-copy 定位语与空状态（FR-002 / FR-042 / FR-052）", () => {
  test("定位语逐字（FR-002）", () => {
    expect(POSITIONING_LINE).toBe("项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走")
  })

  test("空状态引导语与按钮逐字（C-UI-5）", () => {
    expect(EMPTY_COPY.guidance).toBe(
      "在任意项目里对 AI 说『记住：……』，或点下面的示例，或点『＋ 新增记忆』",
    )
    expect(EMPTY_COPY.use).toBe("用这个")
    expect(EMPTY_COPY.skip).toBe("不用")
  })

  test("三条示例逐字且不含用户数据（FR-042）", () => {
    expect(EMPTY_EXAMPLES).toHaveLength(3)
    expect(EMPTY_EXAMPLES[0]?.title).toBe("结论先行：先给结果，再给依据")
    expect(EMPTY_EXAMPLES[0]?.kind).toBe("preference")
    expect(EMPTY_EXAMPLES[1]?.title).toBe("数字和结论必须标注来源文件和页码")
    expect(EMPTY_EXAMPLES[1]?.kind).toBe("iron_rule")
    expect(EMPTY_EXAMPLES[2]?.title).toBe("金额统一折算为万元、保留两位小数")
    expect(EMPTY_EXAMPLES[2]?.kind).toBe("preference")
  })

  test("三条隐私承诺逐字（FR-052）", () => {
    expect(EMPTY_COPY.privacyLines).toEqual([
      "仅本人可见（管理员默认只看元数据）",
      "案件事实、证据、业务数据永不进入",
      "随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存",
    ])
  })
})

describe("memory-copy 左栏文案（C-UI-2 / FR-038）", () => {
  test("标题、副标题、分段与分组逐字", () => {
    expect(NAV_COPY.title).toBe("我的记忆")
    expect(NAV_COPY.subtitle("张三")).toBe("跨项目 · 仅张三自己可见")
    expect(NAV_COPY.segmentLabels.rules).toBe("规矩类")
    expect(NAV_COPY.segmentLabels.memory).toBe("资料类")
    expect(NAV_COPY.segmentLabels.footprint).toBe("足迹")
    expect(NAV_COPY.pending).toBe("待确认")
    expect(NAV_COPY.residentGroup).toBe("常驻 · 每次对话注入")
    expect(NAV_COPY.libraryGroup).toBe("资料 · 按需检索")
    expect(NAV_COPY.footprint).toBe("工作足迹")
    expect(NAV_COPY.footprintSub).toBe("项目与成果（12 个月）")
  })

  test("底部入口与用量文案逐字", () => {
    expect(NAV_COPY.exportAction).toBe("导出")
    expect(NAV_COPY.importAction).toBe("导入")
    expect(NAV_COPY.checkupAction).toBe("体检（检查记忆）")
    expect(NAV_COPY.tidyAction).toBe("整理一下")
    expect(NAV_COPY.usageTitle).toBe("常驻用量")
    expect(NAV_COPY.usageChars(1200, 1500)).toBe("1200 / 1500 字")
    expect(NAV_COPY.usageCount(12, 30)).toBe("12 / 30 条")
    expect(NAV_COPY.mergeHint(2)).toBe("建议合并 2 条")
  })
})

describe("memory-copy 九类标签与判定口诀（FR-005 / FR-040）", () => {
  test("9 类标签逐字", () => {
    expect(KIND_COPY.iron_rule.label).toBe("铁律")
    expect(KIND_COPY.conduct.label).toBe("行为准则")
    expect(KIND_COPY.persona.label).toBe("人设")
    expect(KIND_COPY.preference.label).toBe("我的偏好")
    expect(KIND_COPY.habit.label).toBe("习惯")
    expect(KIND_COPY.experience.label).toBe("经验")
    expect(KIND_COPY.procedure.label).toBe("做事流程")
    expect(KIND_COPY.knowledge.label).toBe("知识")
    expect(KIND_COPY.method.label).toBe("方法")
  })

  test("9 类判定口诀逐字", () => {
    expect(KIND_COPY.persona.mnemonic).toBe("对 AI 角色、称呼、口吻的设定")
    expect(KIND_COPY.conduct.mnemonic).toBe("默认做法，可按场景或用户指令放宽")
    expect(KIND_COPY.iron_rule.mnemonic).toBe("任何情况都不可违反的红线")
    expect(KIND_COPY.preference.mnemonic).toBe("对回答 / 成果的具体喜好（含文风、详略、是否用表格）")
    expect(KIND_COPY.habit.mnemonic).toBe("AI 观察到的重复行为，确认后才生效")
    expect(KIND_COPY.experience.mnemonic).toBe("第一人称、带条件的教训或判断")
    expect(KIND_COPY.procedure.mnemonic).toBe("有固定顺序、可照着执行的步骤")
    expect(KIND_COPY.knowledge.mnemonic).toBe("客观口径、规范、概念，不带个人经历")
    expect(KIND_COPY.method.mnemonic).toBe("需要判断和变通的研判思路 / 套路")
  })
})

describe("memory-copy 中栏文案（C-UI-2 / C-UI-9 / FR-039）", () => {
  test("顶部、搜索、用量与统计逐字", () => {
    expect(CENTER_COPY.title).toBe("我的记忆")
    expect(CENTER_COPY.privacyPill).toBe("仅自己可见 · 跨项目")
    expect(CENTER_COPY.addMemory).toBe("＋ 新增记忆")
    expect(CENTER_COPY.exportAction).toBe("导出")
    expect(CENTER_COPY.searchPlaceholder).toBe("搜索记忆（标题 / 内容 / 标签）")
    expect(CENTER_COPY.usageTitle).toBe("常驻规则用量（每次对话都会注入）")
    expect(CENTER_COPY.usageLine(1200, 1500, 12, 30)).toBe("1200 / 1500 字 · 12 / 30 条")
    expect(CENTER_COPY.usageNearWithMerge(300, 2)).toBe(
      "接近上限：还剩 300 字。建议合并 2 条相近的偏好，或把常用经验降级为按需检索",
    )
    expect(CENTER_COPY.usageOverCount(2)).toBe(
      "已达上限：超出 2 条。建议合并相近的偏好，或把常用经验降级为按需检索",
    )
    expect(CENTER_COPY.truncated(2)).toBe("有 2 条未加载")
    expect(CENTER_COPY.statPending(3)).toBe("待确认 3")
    expect(CENTER_COPY.statConflict(3)).toBe("重复 / 冲突 3")
    expect(CENTER_COPY.statOverdue(1)).toBe("超期未复核 1")
    expect(CENTER_COPY.statScope(8, 3, 1)).toBe("作用域分布：全局 8 · 场景 3 · 项目 1")
  })

  test("分区标题、提示与读取失败逐字", () => {
    expect(CENTER_COPY.sectionRules(12)).toBe("规矩类 · 常驻 12")
    expect(CENTER_COPY.sectionRulesHint).toBe("每次对话都注入：全局 + 当前场景 + 本项目")
    expect(CENTER_COPY.sectionLibrary(34)).toBe("资料类 · 按需检索 34")
    expect(CENTER_COPY.sectionLibraryHint).toBe("不常驻，AI 需要时按需检索取用")
    expect(CENTER_COPY.readFailed).toBe("读取失败")
  })
})

describe("memory-copy 卡片与表单文案（C-UI-2 / C-UI-6）", () => {
  test("卡片操作、标记与作用域标签逐字", () => {
    expect(CARD_COPY.updatedLabel("2026-12-20")).toBe("更新 2026-12-20")
    expect(CARD_COPY.usageCount(3)).toBe("引用 3 次")
    expect(CARD_COPY.overdue).toBe("已超期")
    expect(CARD_COPY.unloaded).toBe("未加载")
    expect(CARD_COPY.menu).toBe("操作")
    expect(CARD_COPY.edit).toBe("编辑")
    expect(CARD_COPY.disable).toBe("停用")
    expect(CARD_COPY.enable).toBe("启用")
    expect(CARD_COPY.correct).toBe("更正")
    expect(CARD_COPY.remove).toBe("删除")
    expect(CARD_COPY.rescope).toBe("调整作用域")
    expect(scopeLabel("global")).toBe("全局")
    expect(scopeLabel("scenario:private")).toBe("场景")
    expect(scopeLabel("project:p1")).toBe("具体项目")
  })

  test("表单模式、占位、指针提示与长度提示逐字", () => {
    expect(FORM_COPY.positioning).toBe("项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走")
    expect(FORM_COPY.modes.add.title).toBe("新增记忆")
    expect(FORM_COPY.modes.edit.title).toBe("编辑记忆")
    expect(FORM_COPY.modes.correct.title).toBe("更正记忆")
    expect(FORM_COPY.modes.rescope.title).toBe("调整作用域")
    expect(FORM_COPY.titlePlaceholder).toBe("例：结论先行，先给结果再给依据")
    expect(FORM_COPY.bodyPlaceholder).toBe("例：先给结论和依据，再给细节。")
    expect(FORM_COPY.pointerHint).toBe("规范或模板只留平台 / 项目内已有内容的指针，不复述正文")
    expect(FORM_COPY.correctNote).toBe("更正后旧版本会保留，可随时找回")
    expect(FORM_COPY.titleTooLong(30)).toBe("标题过长：最多 30 字")
    expect(FORM_COPY.bodyTooLong(150)).toBe("内容超出上限请拆条：最多 150 字")
    expect(FORM_COPY.cancel).toBe("取消")
  })
})

describe("memory-copy 提醒/确认/冲突/客户端错误文案（C-UI-3 / C-UI-4 / C-UI-9）", () => {
  test("提醒行三态紧凑文案与悬停详情文案逐字（类别：数量 / 失败）", () => {
    expect(ALERT_COPY.label).toBe("记忆提议")
    expect(ALERT_COPY.pending(3)).toBe("记忆提议：3")
    expect(ALERT_COPY.pending(0)).toBe("记忆提议：0")
    expect(ALERT_COPY.none).toBe("记忆提议：0")
    expect(ALERT_COPY.failed).toBe("记忆提议：失败")
    expect(ALERT_COPY.detailTitle).toBe("记忆提议")
    expect(ALERT_COPY.detailPending(3)).toBe("待确认提议 3 条")
    expect(ALERT_COPY.detailNone).toBe("暂无待确认提议")
    expect(ALERT_COPY.detailFailed).toBe("记忆提议读取失败")
    expect(ALERT_COPY.detailPendingHint).toBe("仅本人可见 · 点击进入「我的记忆」待确认区")
    expect(ALERT_COPY.detailNoneHint).toBe("点击进入「我的记忆」待确认区")
    expect(ALERT_COPY.detailFailedHint).toBe("点击进入「我的记忆」")
  })

  test("确认卡与冲突卡固定短语逐字", () => {
    expect(CONFIRM_COPY.header).toBe("记忆提议 · AI 想记住")
    expect(CONFIRM_COPY.confirm).toBe("确认")
    expect(CONFIRM_COPY.edit).toBe("改一改")
    expect(CONFIRM_COPY.keepInProject).toBe("只留本项目")
    expect(CONFIRM_COPY.reject).toBe("不要")
    expect(CONFIRM_COPY.keepInProjectNote).toBe("只在这个项目里生效，其他项目看不到")
    expect(CONFIRM_COPY.footer).toBe(
      "只存入『我的记忆』，仅你本人可见，不写入项目文件；确认后下一条消息生效。不点就一直留作待确认，不设默认选项",
    )
    expect(CONFLICT_COPY.header).toBe("记忆冲突 · 与已有条目不一致")
    expect(CONFLICT_COPY.choices.newReplacesOld).toBe("用新的替换旧的（旧条目归档，可回滚）")
    expect(CONFLICT_COPY.choices.keepOld).toBe("保留旧的（不改）")
    expect(CONFLICT_COPY.choices.keepBoth).toBe("两条都留，按场景区分")
    expect(CONFLICT_COPY.choices.defer).toBe("先不改，记为待定")
    expect(CONFLICT_COPY.footer).toBe("不设默认；不选就保持原样")
  })

  test("确认卡动作标签、展开与状态文案逐字（027 T010）", () => {
    expect(CONFIRM_COPY.actionLabels.create).toBe("新增")
    expect(CONFIRM_COPY.actionLabels.corroborate).toBe("补充来源")
    expect(CONFIRM_COPY.actionLabels.refine).toBe("更新")
    expect(CONFIRM_COPY.actionLabels.correct).toBe("更正")
    expect(CONFIRM_COPY.applicableLabel).toBe("适用：")
    expect(CONFIRM_COPY.expandFull).toBe("展开全文")
    expect(CONFIRM_COPY.collapse).toBe("收起")
    expect(CONFIRM_COPY.savedStatus).toBe("已保存到我的记忆")
    expect(CONFIRM_COPY.savedStatus.length <= 20).toBe(true)
    expect(CONFIRM_COPY.rejectedStatus).toBe("已忽略这条提议")
    expect(CONFIRM_COPY.rejectedStatus.length <= 20).toBe(true)
    expect(CONFIRM_COPY.actionFailed).toBe("操作失败，请稍后重试")
  })

  test("冲突卡两栏标题、日期、引用与状态文案逐字（027 T010）", () => {
    expect(CONFLICT_COPY.existingColumn("铁律")).toBe("已有 · 铁律")
    expect(CONFLICT_COPY.proposedColumn).toBe("本次提议 · 修正")
    expect(CONFLICT_COPY.confirmedLabel("2026-12-18")).toBe("已确认 2026-12-18")
    expect(CONFLICT_COPY.usageCount(5)).toBe("引用 5 次")
    expect(CONFLICT_COPY.proposedAtLabel("2026-12-21")).toBe("提议于 2026-12-21")
    expect(CONFLICT_COPY.resolvedStatus).toBe("已处理")
    expect(CONFLICT_COPY.indexWarning).toBe("索引稍后更新")
    expect(CONFLICT_COPY.resolvedStatus.length <= 20).toBe(true)
    expect(CONFLICT_COPY.actionFailed).toBe("操作失败，请稍后重试")
  })

  test("生效提示行与类别词逐字（C-INJ-7 / FR-041）", () => {
    expect(APPLY_HINT_COPY.kindWords.preference).toBe("偏好")
    expect(APPLY_HINT_COPY.kindWords.iron_rule).toBe("铁律")
    expect(APPLY_HINT_COPY.kindWords.conduct).toBe("行为准则")
    expect(APPLY_HINT_COPY.kindWords.persona).toBe("人设")
    expect(APPLY_HINT_COPY.kindWords.habit).toBe("习惯")
    expect(APPLY_HINT_COPY.line("preference", "结论先行")).toBe("已按你的偏好：结论先行")
    expect(APPLY_HINT_COPY.line("iron_rule", "数字必须标注来源")).toBe("已按你的铁律：数字必须标注来源")
    expect(APPLY_HINT_COPY.line("conduct", "先说明风险")).toBe("已按你的行为准则：先说明风险")
    expect(APPLY_HINT_COPY.line("persona", "叫我会长")).toBe("已按你的人设：叫我会长")
    expect(APPLY_HINT_COPY.line("habit", "先列表再展开")).toBe("已按你的习惯：先列表再展开")
    expect(APPLY_HINT_COPY.view).toBe("查看")
    expect(APPLY_HINT_COPY.disable).toBe("停用")
    expect(APPLY_HINT_COPY.mute).toBe("不再提示")
    expect(APPLY_HINT_COPY.disabled).toBe("已停用")
    expect(APPLY_HINT_COPY.actionFailed).toBe("操作失败，请稍后重试")
  })

  test("客户端错误文案逐字且纯中文", () => {
    expect(API_COPY.networkFailed).toBe("连接服务失败，请检查网络后重试")
    expect(API_COPY.badResponse).toBe("服务返回的数据格式不对")
    expect(API_COPY.unauthorized).toBe("登录状态已失效，请重新登录")
    expect(API_COPY.readFailed).toBe("读取失败")
  })
})

describe("memory-copy 辅助视图文案（T017 / C-UI-4 / C-UI-7 / C-UI-8 / C-UI-9）", () => {
  test("待确认区文案逐字", () => {
    expect(PENDING_COPY.title).toBe("待确认的提议")
    expect(PENDING_COPY.note).toBe("逐条确认后才保存；不设默认动作，想起来再处理")
    expect(PENDING_COPY.loading).toBe("正在读取…")
    expect(PENDING_COPY.readFailed).toBe("读取失败")
    expect(PENDING_COPY.empty).toBe("没有待确认的提议")
    expect(PENDING_COPY.tidyHint).toBe("待确认较多，可在左下方点『整理一下』批量处理")
    expect(PENDING_COPY.editTitle).toBe("修改后保存")
    expect(PENDING_COPY.savedStatus).toBe("已保存到我的记忆")
    expect(PENDING_COPY.savedStatus.length <= 20).toBe(true)
  })

  test("工作足迹文案逐字（C-UI-7）", () => {
    expect(FOOTPRINT_COPY.bar("4 个项目 · 37 次会话 · 12 份成果")).toBe(
      "工作足迹（近 12 个月）· 4 个项目 · 37 次会话 · 12 份成果 · 自动汇总，不占字数",
    )
    expect(FOOTPRINT_COPY.expand).toBe("展开 ▾")
    expect(FOOTPRINT_COPY.collapse).toBe("收起 ▴")
    expect(FOOTPRINT_COPY.readFailed).toBe("读取失败")
    expect(FOOTPRINT_COPY.close).toBe("关闭工作足迹")
    expect(FOOTPRINT_COPY.reopen).toBe("开启工作足迹")
    expect(FOOTPRINT_COPY.closeNote).toBe("关闭后不再汇总，可随时重开")
    expect(FOOTPRINT_COPY.privacyNote).toBe("只记项目类型、时间范围和产出类型，不记案件名、人名、金额")
    expect(FOOTPRINT_COPY.disabled).toBe("工作足迹已关闭")
    expect(FOOTPRINT_COPY.yearlyLine(2025, 2, 9, 4)).toBe("2025 年 · 2 个项目 · 9 次会话 · 4 份成果")
    expect(FOOTPRINT_COPY.projectType.private).toBe("私有项目")
    expect(FOOTPRINT_COPY.projectType.shared).toBe("共享项目")
    expect(FOOTPRINT_COPY.monthLabel("2026-12")).toBe("2026 年 12 月")
    expect(FOOTPRINT_COPY.docLine("分析报告", 3)).toBe("分析报告 3 份")
    expect(WORK_FOOTPRINT_PREF_KEY).toBe("personalMemory.workFootprint")
  })

  test("整理建议与体检报告文案逐字（C-UI-8）", () => {
    expect(TIDY_COPY.title).toBe("整理建议")
    expect(TIDY_COPY.note).toBe("只给建议，不会自动修改；逐条确认后才生效")
    expect(TIDY_COPY.readFailed).toBe("读取失败")
    expect(TIDY_COPY.empty).toBe("没有需要整理的建议")
    expect(TIDY_COPY.confirm).toBe("确认")
    expect(TIDY_COPY.reject).toBe("不要")
    expect(TIDY_COPY.rejectAll).toBe("一键拒绝")
    expect(TIDY_COPY.statusDone).toBe("已按建议处理")
    expect(TIDY_COPY.statusDone.length <= 20).toBe(true)
    expect(TIDY_COPY.typeLabels.merge_similar).toBe("合并近似")
    expect(TIDY_COPY.typeLabels.downgrade_scope).toBe("降级作用域")
    expect(TIDY_COPY.typeLabels.archive_disable).toBe("停用归档")
    expect(TIDY_COPY.typeLabels.fix_contradiction).toBe("修正矛盾")

    expect(CHECKUP_COPY.title).toBe("检查记忆")
    expect(CHECKUP_COPY.note).toBe("只报告问题，不会自动修改；请按提示逐条处理")
    expect(CHECKUP_COPY.readFailed).toBe("读取失败")
    expect(CHECKUP_COPY.clear).toBe("没有发现问题")
    expect(CHECKUP_COPY.checked(42)).toBe("已检查 42 条记忆")
    expect(CHECKUP_COPY.typeLabels.broken_supersedes).toBe("新旧版本链接断了")
    expect(CHECKUP_COPY.typeLabels.invalid_scenario_tag).toBe("场景标签无效")
    expect(CHECKUP_COPY.typeLabels.archived_project_ref).toBe("指向已归档项目")
    expect(CHECKUP_COPY.typeLabels.missing_source).toBe("缺少来源")
    expect(CHECKUP_COPY.typeLabels.over_budget_rules).toBe("常驻规则超出预算")
    expect(CHECKUP_COPY.typeLabels.duplicate_title).toBe("标题重复")
  })

  test("导入与导出文案逐字（C-UI-8）", () => {
    expect(IMPORT_COPY.title).toBe("导入记忆")
    expect(IMPORT_COPY.chooseLabel).toBe("选择导出包")
    expect(IMPORT_COPY.chosenFile("导出包.zip")).toBe("已选择：导出包.zip")
    expect(IMPORT_COPY.validating).toBe("正在校验导出包…")
    expect(IMPORT_COPY.summaryTitle).toBe("校验结果")
    expect(IMPORT_COPY.summaryLine(12, 3, 2)).toBe("条目 12 · 待确认 3 · 归档 2")
    expect(IMPORT_COPY.summaryDetail(5, 7, 1)).toBe("规矩 5 · 资料 7 · 冲突 1")
    expect(IMPORT_COPY.warningsTitle).toBe("警告")
    expect(IMPORT_COPY.confirmNote.includes("回滚点")).toBe(true)
    expect(IMPORT_COPY.cancel).toBe("取消")
    expect(IMPORT_COPY.confirm).toBe("确认导入")
    expect(IMPORT_COPY.committing).toBe("正在导入…")
    expect(IMPORT_COPY.doneTitle).toBe("导入完成")
    expect(IMPORT_COPY.rollback("rb_1")).toBe("回滚点：rb_1")
    expect(IMPORT_COPY.invalidTitle).toBe("导出包校验失败")
    expect(IMPORT_COPY.errorTitle).toBe("导入失败")

    expect(EXPORT_COPY.title).toBe("导出我的记忆")
    expect(EXPORT_COPY.zipLabel).toBe("导出（压缩包）")
    expect(EXPORT_COPY.zipNote).toBe("完整导出包，可再次导入恢复")
    expect(EXPORT_COPY.markdownLabel).toBe("导出（阅读版 Markdown）")
    expect(EXPORT_COPY.markdownNote).toBe("仅用于阅读，不能重新导入")
    expect(EXPORT_COPY.close).toBe("关闭")
    expect(EXPORT_COPY.error).toBe("导出失败，请稍后重试")
  })
})

describe("memory-copy 无内部术语、仅中文（FR-044 / controller ruling）", () => {
  const 跳过键 = new Set(["key", "kind"])
  const 收集 = (value: unknown, out: string[]) => {
    if (typeof value === "string") {
      out.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) 收集(item, out)
      return
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (跳过键.has(k)) continue
        收集(v, out)
      }
    }
  }

  test("所有用户可见字符串不含内部术语或字段名", () => {
    const 字符串: string[] = []
    for (const 组 of [
      POSITIONING_LINE,
      EMPTY_COPY,
      EMPTY_EXAMPLES,
      KIND_COPY,
      NAV_COPY,
      CENTER_COPY,
      CARD_COPY,
      FORM_COPY,
      ALERT_COPY,
      CONFIRM_COPY,
      CONFLICT_COPY,
      PENDING_COPY,
      FOOTPRINT_COPY,
      TIDY_COPY,
      CHECKUP_COPY,
      IMPORT_COPY,
      EXPORT_COPY,
      APPLY_HINT_COPY,
      API_COPY,
    ]) {
      收集(组, 字符串)
    }
    // 动态文案也一并扫
    字符串.push(
      NAV_COPY.subtitle("张三"),
      NAV_COPY.usageChars(1200, 1500),
      NAV_COPY.usageCount(12, 30),
      NAV_COPY.mergeHint(2),
      CENTER_COPY.usageLine(1200, 1500, 12, 30),
      CENTER_COPY.usageNear(300),
      CENTER_COPY.usageNearWithMerge(300, 2),
      CENTER_COPY.usageOver(1),
      CENTER_COPY.usageOverCount(2),
      CENTER_COPY.truncated(2),
      CENTER_COPY.statPending(3),
      CENTER_COPY.statConflict(3),
      CENTER_COPY.statOverdue(1),
      CENTER_COPY.statScope(8, 3, 1),
      CENTER_COPY.sectionRules(12),
      CENTER_COPY.sectionLibrary(34),
      CARD_COPY.updatedLabel("2026-12-20"),
      CARD_COPY.usageCount(3),
      FORM_COPY.titleTooLong(30),
      FORM_COPY.bodyTooLong(150),
      FORM_COPY.charCount(3, 30),
      ALERT_COPY.pending(3),
      ALERT_COPY.detailPending(3),
      CONFLICT_COPY.existingColumn("铁律"),
      CONFLICT_COPY.confirmedLabel("2026-12-18"),
      CONFLICT_COPY.usageCount(5),
      CONFLICT_COPY.proposedAtLabel("2026-12-21"),
      FOOTPRINT_COPY.bar("4 个项目 · 37 次会话 · 12 份成果"),
      FOOTPRINT_COPY.yearlyLine(2025, 2, 9, 4),
      FOOTPRINT_COPY.monthLabel("2026-12"),
      FOOTPRINT_COPY.docLine("分析报告", 3),
      TIDY_COPY.involved(2),
      CHECKUP_COPY.checked(42),
      CHECKUP_COPY.involved(2),
      IMPORT_COPY.summaryLine(12, 3, 2),
      IMPORT_COPY.summaryDetail(5, 7, 1),
      IMPORT_COPY.rollback("回滚点甲"),
      APPLY_HINT_COPY.line("preference", "结论先行"),
      APPLY_HINT_COPY.line("iron_rule", "数字必须标注来源"),
      APPLY_HINT_COPY.line("conduct", "先说明风险"),
      APPLY_HINT_COPY.line("persona", "叫我会长"),
      APPLY_HINT_COPY.line("habit", "先列表再展开"),
      scopeLabel("global"),
      scopeLabel("scenario:private"),
      scopeLabel("project:p1"),
    )
    expect(字符串.length).toBeGreaterThan(80)

    const 禁止 = [
      /rules\//,
      /_inbox/,
      /frontmatter/i,
      /fingerprint/i,
      /supersedes/i,
      /review_at/i,
      /\bscope\b/i,
      /\bproposal\b/i,
      /\bkind\b/i,
      /\bid\b/i,
      /memory_search/i,
      /\.md\b/,
      /\.json\b/,
      /\/workspaces/,
      /HTTP/,
    ]
    for (const str of 字符串) {
      for (const re of 禁止) {
        expect(re.test(str), `出现内部术语 ${re}：${str}`).toBe(false)
      }
      // 仅允许中文专有名词 AI 与契约固定文案里的 Markdown；其余必须是中文/数字/标点
      const 拉丁 = str.match(/[A-Za-z_]+/g) ?? []
      for (const 词 of 拉丁) {
        expect(["AI", "Markdown"].includes(词), `非中文内容 ${词}：${str}`).toBe(true)
      }
    }
  })
})
