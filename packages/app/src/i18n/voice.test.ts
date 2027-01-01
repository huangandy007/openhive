/**
 * 025 T002 · 语音 i18n key 一次建齐。
 * 030 T006 · 追加文档语音固定文案 13 个 key（17 → 30）。
 *
 * `en.ts` 是类型源（`zh.ts` 的 `Keys = keyof typeof en`），所以两侧键集合必须一致；
 * 中文文案是**唯一对外口径**，en 侧只放英文占位。T005–T007 会按这里冻结的名字引用，
 * 所以 key 不许改名、不许只建一部分、也不许多建。
 */

import { describe, expect, test } from "bun:test"
import { dict as en } from "./en"
import { dict as zh } from "./zh"

/**
 * brief 冻结的 13 个 key 与中文文案（key 名不改；permission/busy/rateLimited 文案随终审 I2/I3 更新）。
 *
 * 2026-12-13 追加 4 个 `voice.proofread.*`（025 扩展：定稿后 LLM 校对的状态带）。
 * 原 13 个不动；「不多建」的下限随之从 13 提到 17。
 *
 * 2026-12-25 追加 13 个 `voice.document.*` / `voice.capture.busy`（030 文档语音输入固定文案）。
 * 2026-12-26 追加 1 个 `voice.document.proofreadProgress`（长文本分段校对进度，30 → 31）。
 * 2026-12-27 追加 49 个 `voice.mode.*` / `voice.document.*`（031 三模式固定文案，31 → 80）。
 * 2026-12-27 追加 6 个 `voice.document.*`（031 评审 I2/I4/I5：自定义语义角色、必填角色提示、
 * 拆分位置/整轮、添加备注，80 → 86）。
 * 2026-12-27 追加 1 个 `voice.document.newRecordingBlocked`（031 评审 I6 多模式新录音守卫，86 → 87）。
 * 2026-12-28 追加 15 个 `voice.glossary.*`（032 语音专有名词弹窗固定文案，87 → 102）。
 * 2026-12-28 追加 6 个 `voice.glossary.*`（032 最终评审：保存前重拉覆盖确认与错误分级，102 → 108）。
 * 前 31 个不动；下限由 31 提到 108。
 */
const VOICE_ZH: Record<string, string> = {
  "voice.button.label": "语音输入",
  "voice.button.stop": "结束语音输入",
  "voice.preview.listening": "正在听…",
  "voice.preview.finalizing": "正在完成…",
  "voice.preview.cancel": "取消语音输入",
  "voice.error.permission": "麦克风权限被拒绝。请点击地址栏的站点设置图标 → 麦克风 → 允许，然后重试",
  "voice.error.unsupported": "当前浏览器不支持语音输入",
  "voice.error.busy": "语音服务繁忙，另一个窗口可能正在使用，请稍后重试",
  "voice.error.network": "语音服务连接中断，请重试",
  "voice.error.auth": "登录状态已失效，请重新登录",
  "voice.error.sessionTimeout": "本次语音输入已超时结束，已识别内容已保留",
  "voice.error.rateLimited": "语音服务繁忙，另一个窗口可能正在使用，请稍后重试",
  "voice.error.insertFailed": "文字插入失败，已保留识别结果，可手动复制",
  "voice.proofread.checking": "正在校对…（期间编辑将跳过校对）",
  "voice.proofread.corrected": "已校对，可按 Ctrl+Z 撤销",
  "voice.proofread.skipped": "已跳过校对，保留原文",
  "voice.proofread.failed": "校对未完成，已保留原文",
  "voice.document.pending": "语音草稿待插入 · {{n}} 字",
  "voice.document.start": "开始录音",
  "voice.document.stop": "停止录音",
  "voice.document.clear": "清空",
  "voice.document.insert": "插入",
  "voice.document.placeholder": "语音识别文字会显示在这里",
  "voice.document.proofreadChecking": "正在校对…",
  "voice.document.proofreadProgress": "正在校对…（{{done}}/{{total}} 段）",
  "voice.document.proofreadCorrected": "已校对",
  "voice.document.proofreadSkipped": "校对已跳过",
  "voice.document.proofreadUnavailable": "未校对：未选择模型，已保留原文",
  "voice.capture.busy": "另一处正在语音输入",
  "voice.document.fontSmaller": "缩小字号",
  "voice.document.fontLarger": "放大字号",
  // 031 三模式固定文案（49 个）
  "voice.mode.label": "语音模式",
  "voice.mode.dictation": "单人口述",
  "voice.mode.dialogue": "双人对话",
  "voice.mode.interrogation": "多人审讯",
  "voice.document.modeSwitchBlocked": "当前语音草稿尚未插入，请先插入或清空后再切换模式",
  "voice.document.modeRecordingLocked": "录音中不能切换模式，请先停止录音",
  "voice.document.newRecordingBlocked": "当前语音草稿尚未插入，请先插入或清空后再开始新录音",
  "voice.document.recordingReadonly": "录音中仅只读展示，停止后可编辑",
  "voice.document.rawView": "原始转写",
  "voice.document.recordView": "整理稿",
  "voice.document.dialogueSummary": "对话纪要",
  "voice.document.separating": "正在分离说话人…",
  "voice.document.structuringInterrogation": "正在整理笔录…",
  "voice.document.structuringDialogue": "正在整理对话…",
  "voice.document.paragraphProcessing": "正在整理段落…",
  "voice.document.paragraphDone": "已整理段落",
  "voice.document.paragraphSkipped": "段落整理已跳过",
  "voice.document.paragraphFailed": "段落整理未完成，已保留校对文本",
  "voice.document.separateUnavailable": "说话人分离不可用，已保留原始转写",
  "voice.document.lowConfidence": "低置信度，请核对说话人归属",
  "voice.document.turnProofreadFailed": "本轮校对未完成，已保留原文",
  "voice.document.recordFailed": "整理未完成，已保留原始转写",
  "voice.document.recordUnavailable": "请先完成角色映射，未映射前不生成整理稿",
  "voice.document.recordPartial": "部分整理块未通过校验，已回退原始转写",
  "voice.document.recordFallback": "该块未通过校验，已回退原始转写",
  "voice.document.recordExpired": "原始转写已修改，整理稿需要重新生成",
  "voice.document.sourceStale": "来源轮次已更新或失效",
  "voice.document.roleMapping": "角色映射",
  "voice.document.roleMappingHint": "请为每位说话人选择或输入角色，确认后生成问答整理",
  "voice.document.roleMappingConfirm": "确认映射并生成整理稿",
  "voice.document.roleMappingPending": "完成角色映射后才能生成问答整理",
  "voice.document.roleInvestigatorA": "侦查员甲",
  "voice.document.roleInvestigatorB": "侦查员乙",
  "voice.document.roleSuspect": "犯罪嫌疑人",
  "voice.document.roleCustomPlaceholder": "自定义角色名称",
  "voice.document.roleInvestigator": "侦查员",
  "voice.document.roleOther": "其他",
  "voice.document.roleMappingNeedsRoles": "至少需要一名侦查员和一名犯罪嫌疑人",
  "voice.document.speakerRename": "说话人改名",
  "voice.document.speakerRenamePlaceholder": "输入说话人名称",
  "voice.document.speakerMerge": "合并说话人",
  "voice.document.speakerSplit": "拆分说话人",
  "voice.document.speakerSplitPoint": "拆分位置",
  "voice.document.speakerSplitWhole": "整个轮次",
  "voice.document.speakerMergeTarget": "选择合并到的说话人",
  "voice.document.organizeDialogue": "整理对话",
  "voice.document.recordRetry": "重新整理",
  "voice.document.blockQuestion": "问",
  "voice.document.blockAnswer": "答",
  "voice.document.blockConfirmation": "确认说明",
  "voice.document.blockNote": "备注",
  "voice.document.addNote": "添加备注",
  "voice.document.sourceTurns": "来源轮次",
  "voice.document.silenceGap": "沉默 {{duration}}",
  "voice.document.insertRaw": "插入原始转写",
  "voice.document.insertRecord": "插入整理稿",
  // 032 语音专有名词弹窗固定文案（15 个）
  "voice.glossary.open": "专有名词",
  "voice.glossary.title": "专有名词表",
  "voice.glossary.projectSection": "本项目专有名词",
  "voice.glossary.globalSection": "全局默认表（只读继承）",
  "voice.glossary.placeholder": "每行一个；支持逗号/顿号分隔批量粘贴",
  "voice.glossary.counts": "已用 {{project}}/{{projectLimit}} · 全局 {{global}}/{{globalLimit}} · 生效 {{effective}}/{{effectiveLimit}}",
  "voice.glossary.save": "保存",
  "voice.glossary.saving": "正在保存…",
  "voice.glossary.saved": "专有名词表已保存",
  "voice.glossary.cancel": "取消",
  "voice.glossary.loading": "正在加载专有名词表…",
  "voice.glossary.loadFailed": "加载专有名词表失败，请关闭后重试",
  "voice.glossary.saveFailed": "保存专有名词表失败，已保留当前输入",
  "voice.glossary.readonlyProject": "仅项目属主可以维护专有名词表，当前为只读",
  "voice.glossary.projectUnavailable": "无法定位当前项目，暂不能维护专有名词表",
  // 032 最终评审：保存前重拉覆盖确认与错误分级（6 个）
  "voice.glossary.overwriteConfirm": "词表已被其他人修改，继续保存将覆盖最新词表，是否覆盖？",
  "voice.glossary.overwriteConfirmAction": "覆盖保存",
  "voice.glossary.overwriteCancel": "取消覆盖",
  "voice.glossary.invalidTerm": "词条不合法：每条 2–30 个字符，不能包含空格、逗号、顿号或换行",
  "voice.glossary.tooManyTerms": "词条数量超出上限（最多 {{limit}} 条）",
  "voice.glossary.conflict": "词表已被其他人修改，请重试",
  "voice.glossary.export": "导出",
  "voice.glossary.import": "导入",
  "voice.glossary.importEmpty": "导入文件中没有可导入的词条",
  "voice.glossary.importSummary": "共 {{raw}} 条，去重后 {{unique}} 条",
  "voice.glossary.importInvalid": "其中 {{count}} 条不合法，无法导入：每条需 2–30 个字符，不能包含空格、逗号、顿号或换行",
  "voice.glossary.importOverLimit": "去重后 {{unique}} 条，超过上限 {{limit}} 条，无法导入",
  "voice.glossary.importHint": "确认后将替换编辑框内容（仍需点击“保存”才生效）",
  "voice.glossary.importConfirm": "导入",
  "voice.glossary.importFailed": "读取文件失败，请重试",
  "voice.glossary.liveCount": "当前编辑 {{count}}/{{limit}} 条",
  "voice.glossary.limitWarning": "已达到上限（最多 {{limit}} 条），无法继续增加，请先删减后再保存",
  "voice.glossary.effectiveWarning": "项目与全局合并后生效 {{count}} 条，超过生效上限 {{limit}} 条（项目词优先，靠后的全局词不生效）",
  "voice.glossary.cleanupOpen": "清理 90 天未命中",
  "voice.glossary.cleanupTitle": "90 天未命中词条",
  "voice.glossary.cleanupLoading": "正在查询未命中词条…",
  "voice.glossary.cleanupLoadFailed": "查询未命中词条失败，请重试",
  "voice.glossary.cleanupEmpty": "近 90 天没有未命中的词条",
  "voice.glossary.cleanupNever": "从未命中",
  "voice.glossary.cleanupLastMatched": "最近命中 {{time}}",
  "voice.glossary.cleanupConfirm": "确认清理 {{count}} 条（可恢复）",
  "voice.glossary.cleanupDone": "已清理 {{count}} 条，可点击恢复",
  "voice.glossary.cleanupFailed": "清理未命中词条失败，请重试",
  "voice.glossary.restore": "恢复 {{count}} 条",
  "voice.glossary.restored": "已恢复 {{count}} 条",
  "voice.glossary.restoreFailed": "恢复词条失败，请重试",
  "voice.glossary.cleanupDirty": "请先保存或撤销当前编辑，再清理未命中词条",
  "voice.glossary.help.exportTitle": "导出为 .txt 文本",
  "voice.glossary.help.exportBody": "导出当前已保存的词表（UTF-8 编码），每行一条词条，可直接用记事本打开。",
  "voice.glossary.help.importTitle": "导入 .txt / .csv 文档",
  "voice.glossary.help.importBody": "支持 UTF-8 编码的 .txt 或 .csv 文档，每行一条（也支持逗号、顿号分隔）。导入前先预览校验，存在非法词条或超过上限时不能导入。",
  "voice.glossary.help.cleanupTitle": "清理 90 天未命中词条",
  "voice.glossary.help.cleanupBody": "清理从未命中且创建超过 90 天、或最近 90 天未命中的词条；确认后软删除，可随时恢复。",
}

const enDict: Record<string, string> = en
const zhDict: Record<string, string> = zh

describe("025 语音 i18n key", () => {
  test("[FR-016] en / zh 键集合一致（Object.keys 比对）", () => {
    expect(Object.keys(enDict).sort()).toEqual(Object.keys(zhDict).sort())
  })

  test("140 个 voice key 一次建齐，中文文案逐字对应 brief", () => {
    expect(Object.keys(VOICE_ZH)).toHaveLength(140)

    for (const [key, 文案] of Object.entries(VOICE_ZH)) {
      expect(typeof enDict[key]).toBe("string")
      expect(enDict[key].length).toBeGreaterThan(0)
      expect(zhDict[key]).toBe(文案)
    }
  })

  test("voice.* 只有这 140 个 key（不多建）", () => {
    const 已有 = (dict: Record<string, string>) =>
      Object.keys(dict)
        .filter((key) => key.startsWith("voice."))
        .sort()

    expect(已有(enDict)).toEqual(Object.keys(VOICE_ZH).sort())
    expect(已有(zhDict)).toEqual(Object.keys(VOICE_ZH).sort())
  })

  test("en 是英文占位，不是照抄中文", () => {
    for (const key of Object.keys(VOICE_ZH)) {
      expect(enDict[key]).not.toBe(zhDict[key])
    }
  })

  test("voice.document.pending 保留 {{n}} 占位（en / zh 同形）", () => {
    expect(zhDict["voice.document.pending"]).toContain("{{n}}")
    expect(enDict["voice.document.pending"]).toContain("{{n}}")
  })

  test("voice.document.proofreadProgress 保留 {{done}} / {{total}} 占位（en / zh 同形）", () => {
    for (const key of ["{{done}}", "{{total}}"]) {
      expect(zhDict["voice.document.proofreadProgress"]).toContain(key)
      expect(enDict["voice.document.proofreadProgress"]).toContain(key)
    }
  })

  test("[FR-010][FR-011][FR-016] 词表保存错误分级与覆盖确认文案齐全，limit 占位 en/zh 同形", () => {
    expect(zhDict["voice.glossary.tooManyTerms"]).toContain("{{limit}}")
    expect(enDict["voice.glossary.tooManyTerms"]).toContain("{{limit}}")
    for (const key of [
      "voice.glossary.overwriteConfirm",
      "voice.glossary.overwriteConfirmAction",
      "voice.glossary.overwriteCancel",
      "voice.glossary.invalidTerm",
      "voice.glossary.tooManyTerms",
      "voice.glossary.conflict",
    ]) {
      expect(enDict[key].length).toBeGreaterThan(0)
      expect(zhDict[key].length).toBeGreaterThan(0)
    }
  })

  test("[FR-001] 三模式文案与模式切换/只读提示齐全", () => {
    expect(zhDict["voice.mode.label"]).toBe("语音模式")
    expect(zhDict["voice.mode.dictation"]).toBe("单人口述")
    expect(zhDict["voice.mode.dialogue"]).toBe("双人对话")
    expect(zhDict["voice.mode.interrogation"]).toBe("多人审讯")
    expect(zhDict["voice.document.modeSwitchBlocked"]).toContain("未插入")
    expect(zhDict["voice.document.modeRecordingLocked"]).toContain("停止录音")
    expect(zhDict["voice.document.newRecordingBlocked"]).toContain("未插入")
    expect(zhDict["voice.document.recordingReadonly"]).toContain("只读")
    for (const key of [
      "voice.mode.label",
      "voice.mode.dictation",
      "voice.mode.dialogue",
      "voice.mode.interrogation",
      "voice.document.modeSwitchBlocked",
      "voice.document.modeRecordingLocked",
      "voice.document.newRecordingBlocked",
      "voice.document.recordingReadonly",
    ]) {
      expect(enDict[key].length).toBeGreaterThan(0)
    }
  })

  test("[FR-021] 分阶段处理进度与失败降级文案齐全", () => {
    expect(zhDict["voice.document.separating"]).toBe("正在分离说话人…")
    expect(zhDict["voice.document.structuringInterrogation"]).toBe("正在整理笔录…")
    expect(zhDict["voice.document.structuringDialogue"]).toBe("正在整理对话…")
    expect(zhDict["voice.document.paragraphProcessing"]).toBe("正在整理段落…")
    expect(zhDict["voice.document.paragraphDone"]).toBe("已整理段落")
    expect(zhDict["voice.document.paragraphSkipped"]).toBe("段落整理已跳过")
    expect(zhDict["voice.document.paragraphFailed"]).toContain("已保留校对文本")
    expect(zhDict["voice.document.separateUnavailable"]).toContain("说话人分离不可用")
    expect(zhDict["voice.document.lowConfidence"]).toContain("低置信度")
    expect(zhDict["voice.document.turnProofreadFailed"]).toContain("已保留原文")
    expect(zhDict["voice.document.recordFailed"]).toContain("已保留原始转写")
    expect(zhDict["voice.document.recordUnavailable"]).toContain("角色映射")
    expect(zhDict["voice.document.recordPartial"]).toContain("已回退原始转写")
    expect(zhDict["voice.document.recordFallback"]).toContain("已回退原始转写")
    expect(zhDict["voice.document.recordExpired"]).toContain("重新生成")
    expect(zhDict["voice.document.sourceStale"]).toContain("失效")
    for (const key of [
      "voice.document.separating",
      "voice.document.structuringInterrogation",
      "voice.document.structuringDialogue",
      "voice.document.paragraphProcessing",
      "voice.document.paragraphDone",
      "voice.document.paragraphSkipped",
      "voice.document.paragraphFailed",
      "voice.document.separateUnavailable",
      "voice.document.lowConfidence",
      "voice.document.turnProofreadFailed",
      "voice.document.recordFailed",
      "voice.document.recordUnavailable",
      "voice.document.recordPartial",
      "voice.document.recordFallback",
      "voice.document.recordExpired",
      "voice.document.sourceStale",
    ]) {
      expect(enDict[key].length).toBeGreaterThan(0)
    }
  })

  test("[FR-022] 长时处理阶段文案齐全且沉默占位 en / zh 同形", () => {
    for (const key of [
      "voice.document.separating",
      "voice.document.structuringInterrogation",
      "voice.document.structuringDialogue",
      "voice.document.paragraphProcessing",
      "voice.document.recordFailed",
      "voice.document.separateUnavailable",
      "voice.document.silenceGap",
    ]) {
      expect(typeof enDict[key]).toBe("string")
      expect(enDict[key].length).toBeGreaterThan(0)
      expect(typeof zhDict[key]).toBe("string")
      expect(zhDict[key].length).toBeGreaterThan(0)
    }
    expect(zhDict["voice.document.silenceGap"]).toBe("沉默 {{duration}}")
    expect(enDict["voice.document.silenceGap"]).toContain("{{duration}}")
  })

  test("[FR-014][FR-016] 角色映射、块标签、来源与说话人修正文案齐全", () => {
    expect(zhDict["voice.document.roleMapping"]).toBe("角色映射")
    expect(zhDict["voice.document.roleMappingHint"]).toContain("角色")
    expect(zhDict["voice.document.roleMappingConfirm"]).toContain("生成")
    expect(zhDict["voice.document.roleMappingPending"]).toContain("角色映射")
    expect(zhDict["voice.document.roleInvestigatorA"]).toBe("侦查员甲")
    expect(zhDict["voice.document.roleInvestigatorB"]).toBe("侦查员乙")
    expect(zhDict["voice.document.roleSuspect"]).toBe("犯罪嫌疑人")
    expect(zhDict["voice.document.roleCustomPlaceholder"]).toContain("角色")
    expect(zhDict["voice.document.roleInvestigator"]).toBe("侦查员")
    expect(zhDict["voice.document.roleOther"]).toBe("其他")
    expect(zhDict["voice.document.roleMappingNeedsRoles"]).toContain("侦查员")
    expect(zhDict["voice.document.roleMappingNeedsRoles"]).toContain("犯罪嫌疑人")
    expect(zhDict["voice.document.speakerRename"]).toContain("改名")
    expect(zhDict["voice.document.speakerMerge"]).toContain("合并")
    expect(zhDict["voice.document.speakerSplit"]).toContain("拆分")
    expect(zhDict["voice.document.speakerSplitPoint"]).toContain("拆分")
    expect(zhDict["voice.document.speakerSplitWhole"]).toBe("整个轮次")
    expect(zhDict["voice.document.blockQuestion"]).toBe("问")
    expect(zhDict["voice.document.blockAnswer"]).toBe("答")
    expect(zhDict["voice.document.blockConfirmation"]).toBe("确认说明")
    expect(zhDict["voice.document.blockNote"]).toBe("备注")
    expect(zhDict["voice.document.addNote"]).toContain("备注")
    expect(zhDict["voice.document.sourceTurns"]).toBe("来源轮次")
    for (const key of [
      "voice.document.roleMapping",
      "voice.document.roleMappingHint",
      "voice.document.roleMappingConfirm",
      "voice.document.roleMappingPending",
      "voice.document.roleInvestigatorA",
      "voice.document.roleInvestigatorB",
      "voice.document.roleSuspect",
      "voice.document.roleCustomPlaceholder",
      "voice.document.roleInvestigator",
      "voice.document.roleOther",
      "voice.document.roleMappingNeedsRoles",
      "voice.document.speakerRename",
      "voice.document.speakerRenamePlaceholder",
      "voice.document.speakerMerge",
      "voice.document.speakerSplit",
      "voice.document.speakerSplitPoint",
      "voice.document.speakerSplitWhole",
      "voice.document.speakerMergeTarget",
      "voice.document.blockQuestion",
      "voice.document.blockAnswer",
      "voice.document.blockConfirmation",
      "voice.document.blockNote",
      "voice.document.addNote",
      "voice.document.sourceTurns",
    ]) {
      expect(enDict[key].length).toBeGreaterThan(0)
    }
  })

  test("[FR-019][FR-020] 原始/整理视图、整理动作与插入出口文案齐全", () => {
    expect(zhDict["voice.document.rawView"]).toBe("原始转写")
    expect(zhDict["voice.document.recordView"]).toBe("整理稿")
    expect(zhDict["voice.document.dialogueSummary"]).toBe("对话纪要")
    expect(zhDict["voice.document.organizeDialogue"]).toBe("整理对话")
    expect(zhDict["voice.document.recordRetry"]).toBe("重新整理")
    expect(zhDict["voice.document.insertRaw"]).toBe("插入原始转写")
    expect(zhDict["voice.document.insertRecord"]).toBe("插入整理稿")
    for (const key of [
      "voice.document.rawView",
      "voice.document.recordView",
      "voice.document.dialogueSummary",
      "voice.document.organizeDialogue",
      "voice.document.recordRetry",
      "voice.document.insertRaw",
      "voice.document.insertRecord",
    ]) {
      expect(enDict[key].length).toBeGreaterThan(0)
    }
  })
})
