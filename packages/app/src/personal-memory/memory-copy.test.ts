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
  API_COPY,
  CARD_COPY,
  CENTER_COPY,
  CONFIRM_COPY,
  CONFLICT_COPY,
  EMPTY_COPY,
  EMPTY_EXAMPLES,
  FORM_COPY,
  KIND_COPY,
  NAV_COPY,
  POSITIONING_LINE,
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
  test("提醒行三态文案逐字", () => {
    expect(ALERT_COPY.pending(3)).toBe("● 记忆提议 3")
    expect(ALERT_COPY.view).toBe("查看 ▸")
    expect(ALERT_COPY.none).toBe("没有新提醒")
    expect(ALERT_COPY.readFailed).toBe("读取失败")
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

  test("客户端错误文案逐字且纯中文", () => {
    expect(API_COPY.networkFailed).toBe("连接服务失败，请检查网络后重试")
    expect(API_COPY.badResponse).toBe("服务返回的数据格式不对")
    expect(API_COPY.unauthorized).toBe("登录状态已失效，请重新登录")
    expect(API_COPY.readFailed).toBe("读取失败")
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
      // 仅允许中文专有名词 AI 这一个拉丁词；其余必须是中文/数字/标点
      const 拉丁 = str.match(/[A-Za-z_]+/g) ?? []
      for (const 词 of 拉丁) {
        expect(词, `非中文内容 ${词}：${str}`).toBe("AI")
      }
    }
  })
})
