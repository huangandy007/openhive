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
 * 前 17 个不动；下限由 17 提到 31。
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
}

const enDict: Record<string, string> = en
const zhDict: Record<string, string> = zh

describe("025 语音 i18n key", () => {
  test("[FR-016] en / zh 键集合一致（Object.keys 比对）", () => {
    expect(Object.keys(enDict).sort()).toEqual(Object.keys(zhDict).sort())
  })

  test("31 个 voice key 一次建齐，中文文案逐字对应 brief", () => {
    expect(Object.keys(VOICE_ZH)).toHaveLength(31)

    for (const [key, 文案] of Object.entries(VOICE_ZH)) {
      expect(typeof enDict[key]).toBe("string")
      expect(enDict[key].length).toBeGreaterThan(0)
      expect(zhDict[key]).toBe(文案)
    }
  })

  test("voice.* 只有这 31 个 key（不多建）", () => {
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
})
