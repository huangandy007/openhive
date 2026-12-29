import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { DialogProvider } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { AuthSessionProvider, type AuthSession } from "@/auth/session-context"
import { LanguageProvider, loadLocaleDict, type Locale } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { ToastRegion } from "@/utils/toast"
import { CodeView } from "@/center/views/code-view"
import { HtmlView } from "@/center/views/html-view"
import { VoiceButton } from "@/voice/voice-button"
import type { VoiceRuntimeDeps } from "@/voice/support"
import { 取草稿, 清空草稿, 记盘上版本, 设自动保存参数 } from "../richtext/draft-store"
import { 创建RichtextView, type RichtextVoiceOptions } from "../richtext-view"
import {
  取语音会话,
  取语音模式,
  取语音草稿,
  清空全部语音草稿,
  设语音会话,
  设语音草稿校对,
  设语音草稿文本,
  设语音段落状态,
  设语音模式,
} from "./voice-draft-store"
import { 重置语音面板偏好仅测试 } from "./voice-panel-prefs"
import type {
  VoiceRecordBlock,
  VoiceSessionDraft,
  VoiceTurn,
} from "./voice-session-types"

/**
 * 031 T016 · 审讯双层编辑、来源追溯与插入出口
 * （FR-002 / FR-016 / FR-020 / FR-021 / FR-028 / FR-029）。
 *
 * 真实 RichtextView + 真实 DocumentVoice/控制器/内存 store；不碰真实麦克风/网络/模型。
 * 会话直接经 store 装载到就绪状态（不模拟录音）；会话内数据均为夹具。
 * DOM「不存在」断言一律布尔比较（LEARNINGS #013-12）。
 */

const 挂过的: Array<() => void> = []

beforeEach(() => {
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  toaster.clear()
  清空草稿()
  清空全部语音草稿()
  重置语音面板偏好仅测试()
  设自动保存参数(undefined)
})

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

function 挂(
  内容: () => JSX.Element,
  locale: Locale = "zh",
  带提示 = false,
  会话?: AuthSession,
) {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  const 主体 = () => (
    <PlatformProvider value={假平台}>
      <LanguageProvider locale={locale}>
        <DialogProvider>
          <>
            {带提示 ? <ToastRegion v2={false} /> : null}
            {内容()}
          </>
        </DialogProvider>
      </LanguageProvider>
    </PlatformProvider>
  )
  const 停 = render(
    会话 ? () => <AuthSessionProvider value={会话}>{主体()}</AuthSessionProvider> : 主体,
    宿主,
  )
  const 卸载 = () => {
    if (已卸) return
    已卸 = true
    停()
    宿主.remove()
  }
  挂过的.push(卸载)
  return { 宿主, 卸载 }
}

const 落定 = () => new Promise((resolve) => setTimeout(resolve, 0))

async function 歇两拍() {
  await Promise.resolve()
  await Promise.resolve()
  await 落定()
}

async function 等到(条件: () => boolean, 超时毫秒 = 1000) {
  const 截止 = Date.now() + 超时毫秒
  while (!条件()) {
    if (Date.now() > 截止) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const 有槽 = (宿主: HTMLElement, 槽名: string) => 宿主.querySelector(`[data-slot='${槽名}']`) !== null

function 查元素(宿主: HTMLElement, 选择器: string): HTMLElement {
  const 元素 = 宿主.querySelector<HTMLElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查按钮(宿主: HTMLElement, 选择器: string): HTMLButtonElement {
  const 元素 = 宿主.querySelector<HTMLButtonElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查输入(宿主: HTMLElement, 选择器: string): HTMLInputElement {
  const 元素 = 宿主.querySelector<HTMLInputElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 查文本域(宿主: HTMLElement, 选择器: string): HTMLTextAreaElement {
  const 元素 = 宿主.querySelector<HTMLTextAreaElement>(选择器)
  expect(元素 !== null, `缺少元素 ${选择器}`).toBe(true)
  if (元素 === null) throw new Error(`缺少元素 ${选择器}`)
  return 元素
}

function 取编辑框(宿主: HTMLElement): HTMLTextAreaElement {
  return 查文本域(宿主, "[data-slot='richtext-editor']")
}

function 取入口(宿主: HTMLElement): HTMLButtonElement {
  return 查按钮(宿主, "[data-slot='document-voice-entry']")
}

function 选中正文(框: HTMLTextAreaElement, start: number, end: number) {
  框.focus()
  框.setSelectionRange(start, end)
  框.dispatchEvent(new Event("select", { bubbles: true }))
}

function 填输入(宿主: HTMLElement, 选择器: string, 值: string) {
  const 元素 = 查输入(宿主, 选择器)
  元素.value = 值
  元素.dispatchEvent(new Event("input", { bubbles: true }))
}

function 填文本域(宿主: HTMLElement, 选择器: string, 值: string) {
  const 元素 = 查文本域(宿主, 选择器)
  元素.value = 值
  元素.dispatchEvent(new Event("input", { bubbles: true }))
}

function 挂可编辑文档(选项: {
  路径: string
  正文?: string
  带提示?: boolean
  voice?: Partial<RichtextVoiceOptions>
}) {
  let 盘上 = 选项.正文 ?? "第一行"
  const 交出去的: Array<{ path: string; content: string; base: string }> = []
  const View = 创建RichtextView({ available: () => true, ...选项.voice })
  const { 宿主, 卸载 } = 挂(
    () => (
      <View
        path={选项.路径}
        load={async () => ({ type: "text", content: 盘上 })}
        save={async (path, content, base) => {
          交出去的.push({ path, content, base })
          盘上 = content
          return { ok: true, base: content }
        }}
      />
    ),
    "zh",
    选项.带提示 === true,
  )

  const 进入编辑 = async () => {
    await 落定()
    const 编辑 = 宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()
  }

  return { 宿主, 卸载, 交出去的, 进入编辑 }
}

async function 展开语音面板(宿主: HTMLElement) {
  取入口(宿主).click()
  await 落定()
  expect(有槽(宿主, "document-voice-panel")).toBe(true)
}

function 装载会话(路径: string, 会话: VoiceSessionDraft, 文本 = "实时转写") {
  设语音模式(路径, 会话.mode)
  设语音会话(路径, 会话)
  if (文本 !== "") 设语音草稿文本(路径, 文本)
}

/** 审讯就绪会话（3 人已映射；轮次/校对/沉默模式与 T013/T014 一致）。 */
function 造审讯会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  const turns: VoiceTurn[] = [
    {
      id: "t1",
      speakerId: "s1",
      startMs: 0,
      endMs: 5000,
      text: "甲原话",
      correctedText: "甲校对",
      proofreadStatus: "done",
      confidence: "high",
    },
    {
      id: "t2",
      speakerId: "s2",
      startMs: 16000,
      endMs: 21000,
      text: "乙原话",
      proofreadStatus: "failed",
      confidence: "high",
    },
    {
      id: "t3",
      speakerId: "s3",
      startMs: 21000,
      endMs: 26000,
      text: "丙原话",
      correctedText: "丙校对",
      proofreadStatus: "done",
      confidence: "high",
    },
  ]
  return {
    mode: "interrogation",
    segments: [
      { id: "seg1", startMs: 0, endMs: 5000, text: "甲原话" },
      { id: "seg2", startMs: 16000, endMs: 21000, text: "乙原话" },
      { id: "seg3", startMs: 21000, endMs: 26000, text: "丙原话" },
    ],
    speakers: [
      { id: "s1", label: "说话人1", role: "investigator", roleLabel: "侦查员甲", confidence: "high" },
      { id: "s2", label: "说话人2", role: "investigator", roleLabel: "侦查员乙", confidence: "high" },
      { id: "s3", label: "说话人3", role: "suspect", roleLabel: "犯罪嫌疑人", confidence: "high" },
    ],
    turns,
    silences: [{ startMs: 5000, endMs: 16000 }],
    rawStatus: "ready",
    roleMappingConfirmed: true,
    ...覆盖,
  }
}

const 完整记录块: readonly VoiceRecordBlock[] = [
  {
    kind: "qa",
    sourceTurnIds: ["t1", "t3"],
    question: "你叫什么？",
    answer: "我叫张三。",
    confirmations: ["已确认姓名"],
  },
  { kind: "note", sourceTurnIds: ["t2"], text: "侦查员提醒如实回答" },
  { kind: "fallback", sourceTurnIds: ["t2", "t3"], reasons: ["关键事实未保留"] },
]

function 造整理就绪会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  return 造审讯会话({ recordStatus: "ready", record: 完整记录块, ...覆盖 })
}

const 原始转写期望 = [
  "[00:00–00:05] 侦查员甲：甲校对",
  "[00:16–00:21] 侦查员乙：乙原话",
  "[00:21–00:26] 犯罪嫌疑人：丙校对",
].join("\n")

const 整理稿期望 = [
  "问：你叫什么？",
  "答：我叫张三。",
  "确认说明：",
  "- 已确认姓名",
  "",
  "备注：侦查员提醒如实回答",
  "",
  "【该整理块未通过校验，已回退原始转写】",
  "原因：关键事实未保留",
  "来源原始转写：",
  "[00:16–00:21] 侦查员乙：乙原话",
  "[00:21–00:26] 犯罪嫌疑人：丙校对",
].join("\n")

describe("[FR-016][FR-021] 双层视图与来源定位", () => {
  test("[FR-016][FR-021] 默认整理层、切换原始层；失效来源降级不可跳转，点击来源切回原始层并高亮", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/双层.md"
    const 会话 = 造整理就绪会话({
      record: [...完整记录块, { kind: "note", sourceTurnIds: ["t99"], text: "失效来源备注" }],
    })
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    装载会话(路径, 会话)
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(false)
    const 原始切换 = 查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    const 整理切换 = 查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    expect(整理切换.getAttribute("aria-pressed")).toBe("true")
    expect(原始切换.getAttribute("aria-pressed")).toBe("false")

    // 失效来源：只显示降级文案，点击不切层、不高亮。
    const 失效源 = 查元素(
      视图.宿主,
      "[data-slot='voice-record-block'][data-source-turn-ids='t99'] [data-slot='voice-record-source-stale']",
    )
    expect(失效源.textContent).toBe(中文词典["voice.document.sourceStale"])
    失效源.click()
    await 歇两拍()
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(false)

    // 切换原始层 / 整理层往返。
    原始切换.click()
    await 歇两拍()
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)
    expect(原始切换.getAttribute("aria-pressed")).toBe("true")
    整理切换.click()
    await 歇两拍()
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(true)

    // 点击真实来源轮次：切回原始层并高亮对应轮次。
    const 来源 = 查按钮(
      视图.宿主,
      "[data-slot='voice-record-block'][data-kind='qa'] [data-slot='voice-record-source'][data-turn-id='t1']",
    )
    来源.click()
    await 歇两拍()
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(false)
    expect(
      查元素(视图.宿主, "[data-slot='voice-turn'][data-turn-id='t1']").getAttribute("data-highlighted"),
    ).toBe("true")
  })
})

describe("[FR-016][FR-028] 原始轮次编辑", () => {
  test("[FR-016][FR-028] 编辑轮次写入 correctedText 并展示，整理稿失效为 idle，空白拒绝显示错误，来源高亮跨编辑保留", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/编辑.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    装载会话(路径, 造整理就绪会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 先经来源定位到 t1（切回原始层并高亮）。
    const 来源 = 查按钮(
      视图.宿主,
      "[data-slot='voice-record-block'][data-kind='qa'] [data-slot='voice-record-source'][data-turn-id='t1']",
    )
    来源.click()
    await 歇两拍()
    const t1 = () => 查元素(视图.宿主, "[data-slot='voice-turn'][data-turn-id='t1']")
    expect(t1().getAttribute("data-highlighted")).toBe("true")
    expect(查元素(t1(), "[data-slot='voice-turn-text']").textContent).toBe("甲校对")

    // 编辑 t1 并保存。
    查按钮(视图.宿主, "[data-slot='voice-turn-edit'][data-turn-id='t1']").click()
    await 歇两拍()
    const 输入 = 查文本域(视图.宿主, "[data-slot='voice-turn-edit-input'][data-turn-id='t1']")
    expect(输入.value).toBe("甲校对")
    输入.value = "甲人工改"
    输入.dispatchEvent(new Event("input", { bubbles: true }))
    查按钮(视图.宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t1']").click()
    await 歇两拍()

    const 编辑后 = 取语音会话(路径)!
    expect(编辑后.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲人工改")
    expect(编辑后.turns.find((轮次) => 轮次.id === "t1")?.proofreadStatus).toBe("done")
    expect(编辑后.recordStatus).toBe("idle")
    expect(编辑后.record).toBe(undefined)
    expect(编辑后.recordError).toBe(undefined)

    // 编辑后的文本经 correctedText 展示；整理层不可用；来源高亮保留。
    expect(查元素(t1(), "[data-slot='voice-turn-text']").textContent).toBe("甲人工改")
    expect(t1().getAttribute("data-highlighted")).toBe("true")
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(false)
    expect(查元素(视图.宿主, "[data-slot='document-voice-record-status']").textContent).toBe(
      中文词典["voice.document.recordExpired"],
    )
    expect(
      查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='record']").disabled,
    ).toBe(true)

    // 空白文本保存被拒绝：显示验证错误、保持编辑态、会话不变。
    查按钮(视图.宿主, "[data-slot='voice-turn-edit'][data-turn-id='t2']").click()
    await 歇两拍()
    const 输入2 = 查文本域(视图.宿主, "[data-slot='voice-turn-edit-input'][data-turn-id='t2']")
    输入2.value = "   "
    输入2.dispatchEvent(new Event("input", { bubbles: true }))
    查按钮(视图.宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t2']").click()
    await 歇两拍()

    expect(查元素(视图.宿主, "[data-slot='voice-turn-edit-error']").textContent).toBe(
      "轮次文本不能为空",
    )
    expect(有槽(视图.宿主, "voice-turn-edit-input")).toBe(true)
    const 拒绝后 = 取语音会话(路径)!
    expect(拒绝后.turns.find((轮次) => 轮次.id === "t2")?.correctedText).toBe(undefined)
    expect(拒绝后.turns.find((轮次) => 轮次.id === "t2")?.text).toBe("乙原话")

    // 取消编辑恢复展示。
    查按钮(视图.宿主, "[data-slot='voice-turn-edit-cancel'][data-turn-id='t2']").click()
    await 歇两拍()
    expect(有槽(视图.宿主, "voice-turn-edit-input")).toBe(false)
    expect(
      查元素(视图.宿主, "[data-slot='voice-turn'][data-turn-id='t2'] [data-slot='voice-turn-text']")
        .textContent,
    ).toBe("乙原话")
  })
})

describe("[FR-020][FR-028] 按层插入内容", () => {
  test("[FR-020][FR-028] 插入整理稿：问答/确认/备注/fallback 来源格式化，经自动保存写入正文，成功清草稿并收起，沉默不编造", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/插整理稿.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造整理就绪会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 审讯/对话会话下不再出现单人口述的通用插入槽；两个按层出口都在面板内。
    expect(有槽(视图.宿主, "document-voice-insert")).toBe(false)
    const 面板 = 查元素(视图.宿主, "[data-slot='document-voice-panel']")
    const 插整理 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-record']")
    const 插原始 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']")
    expect(面板.contains(插整理)).toBe(true)
    expect(面板.contains(插原始)).toBe(true)
    expect(插整理.disabled).toBe(false)
    expect(插原始.disabled).toBe(false)
    expect(插整理.textContent).toBe(中文词典["voice.document.insertRecord"])
    expect(插原始.textContent).toBe(中文词典["voice.document.insertRaw"])

    插整理.click()
    await 歇两拍()

    const 期望正文 = "开头" + 整理稿期望
    expect(编辑框.value).toBe(期望正文)
    expect(编辑框.selectionStart).toBe(期望正文.length)
    expect(编辑框.selectionEnd).toBe(期望正文.length)
    expect(取草稿(路径)?.content).toBe(期望正文)
    expect(取草稿(路径)?.selection).toEqual({ start: 期望正文.length, end: 期望正文.length })

    // 沉默不编造：时间缺口/沉默文案不进入整理稿。
    expect(期望正文.includes("沉默")).toBe(false)
    expect(期望正文.includes("00:05–00:16")).toBe(false)

    // 成功：自动保存交出新正文与原底本；清草稿/会话/模式并收起面板。
    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([{ path: 路径, content: 期望正文, base: "开头" }])
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-entry")).toBe(true)
    expect(取入口(视图.宿主).textContent).toBe(`🎤 ${中文词典["voice.button.label"]}`)
  })

  test("[FR-023][FR-018][FR-020] 整理层编辑与手动备注后插入整理稿：正文使用最新文本并包含手动备注", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/编辑整理稿插入.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造整理就绪会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 编辑 qa 块 0。
    查按钮(视图.宿主, "[data-slot='voice-record-edit'][data-block-index='0']").click()
    await 歇两拍()
    填文本域(视图.宿主, "[data-slot='voice-record-edit-question']", "最终问？")
    填文本域(视图.宿主, "[data-slot='voice-record-edit-answer']", "最终答。")
    查按钮(视图.宿主, "[data-slot='voice-record-edit-save'][data-block-index='0']").click()
    await 歇两拍()

    // 添加手动备注（无来源）。
    查按钮(视图.宿主, "[data-slot='document-voice-add-note']").click()
    await 歇两拍()
    填文本域(视图.宿主, "[data-slot='voice-record-note-input']", "补充：已核对身份")
    查按钮(视图.宿主, "[data-slot='voice-record-note-save']").click()
    await 歇两拍()

    const 会话 = 取语音会话(路径)!
    expect(会话.recordStatus).toBe("ready")
    expect(会话.record?.at(-1)).toEqual({
      kind: "note",
      sourceTurnIds: [],
      text: "补充：已核对身份",
    })

    查按钮(视图.宿主, "[data-slot='document-voice-insert-record']").click()
    await 等到(() => 视图.交出去的.length === 1)
    const 写入 = 视图.交出去的[0]!
    expect(写入.path).toBe(路径)
    expect(写入.content).toStartWith("开头问：最终问？")
    expect(写入.content).toContain("答：最终答。")
    expect(写入.content).toContain("备注：补充：已核对身份")
    expect(写入.content.includes("你叫什么？")).toBe(false)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-020][FR-028] 插入原始转写：按轮次时间/最新说话人标签/校对文本格式化，改名后立即生效，不含沉默", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/插原始.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造审讯会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 先在面板内改名：插入文本应立刻使用最新显示名。
    填输入(视图.宿主, "input[data-slot='voice-speaker-rename-input'][data-speaker-id='s1']", "张警官")
    查按钮(视图.宿主, "button[data-slot='voice-speaker-rename'][data-speaker-id='s1']").click()
    await 歇两拍()
    expect(取语音会话(路径)?.speakers.find((说话人) => 说话人.id === "s1")?.label).toBe("张警官")

    const 插原始 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']")
    expect(插原始.disabled).toBe(false)
    插原始.click()
    await 歇两拍()

    const 期望 = "开头" + 原始转写期望.replace(/^\[00:00–00:05\] 侦查员甲：/, "[00:00–00:05] 张警官：")
    expect(编辑框.value).toBe(期望)
    expect(期望.includes("张警官")).toBe(true)
    expect(期望.includes("侦查员甲")).toBe(false)
    expect(期望.includes("乙校对")).toBe(false)
    expect(期望.includes("沉默")).toBe(false)
    expect(期望.includes("00:05–00:16")).toBe(false)
    expect(取草稿(路径)?.content).toBe(期望)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
  })
})

describe("[FR-020][FR-021] 插入复用既有保存/冲突/撤销链路", () => {
  test("[FR-020][FR-021] 冲突态插入：正文与选区更新但保持 conflict 与提示，不自动保存；成功仍清草稿收起", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/插入冲突.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造审讯会话())
    await 歇两拍()
    记盘上版本(路径, { content: "盘上改过", base: "盘上改过" })
    expect(取草稿(路径)?.status).toBe("conflict")
    const 冲突提示 = 取草稿(路径)?.message
    expect(typeof 冲突提示).toBe("string")

    await 展开语音面板(视图.宿主)
    查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']").click()
    await 歇两拍()

    const 期望 = "开头" + 原始转写期望
    expect(编辑框.value).toBe(期望)
    expect(编辑框.selectionStart).toBe(期望.length)
    expect(取草稿(路径)?.content).toBe(期望)
    expect(取草稿(路径)?.selection).toEqual({ start: 期望.length, end: 期望.length })
    expect(取草稿(路径)?.status).toBe("conflict")
    expect(取草稿(路径)?.message).toBe(冲突提示)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(视图.交出去的).toEqual([])
  })

  test("[FR-020][FR-021] 撤销链路：插入优先 execCommand insertText 保留原生撤销栈，工具栏撤销恢复原正文", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 100000 })
    const 路径 = "/p/插入撤销.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造审讯会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    const 原描述 = Object.getOwnPropertyDescriptor(document, "execCommand")
    const 撤销栈: string[] = []
    const 假执行 = (命令: string, _界面: boolean, 值?: string) => {
      if (命令 === "insertText") {
        撤销栈.push(编辑框.value)
        编辑框.setRangeText(值 ?? "", 编辑框.selectionStart, 编辑框.selectionEnd, "end")
        return true
      }
      if (命令 === "undo") {
        const 上一条 = 撤销栈.pop()
        if (上一条 === undefined) return false
        编辑框.value = 上一条
        return true
      }
      return false
    }
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: 假执行,
    })
    try {
      查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']").click()
      await 歇两拍()
      expect(编辑框.value).toBe("开头" + 原始转写期望)
      expect(撤销栈).toEqual(["开头"])

      查按钮(视图.宿主, "[data-action='undo']").click()
      await 歇两拍()
      expect(编辑框.value).toBe("开头")
      expect(取草稿(路径)?.content).toBe("开头")
    } finally {
      if (原描述 === undefined) Reflect.deleteProperty(document, "execCommand")
      else Object.defineProperty(document, "execCommand", 原描述)
    }
  })
})

describe("[FR-020][FR-021] 插入失败与未就绪保护", () => {
  test("[FR-020][FR-021] 正文写入失败：保留语音草稿/会话/面板并 toast，不修改正文", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/插入失败.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", 带提示: true })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    const 会话 = 造审讯会话()
    装载会话(路径, 会话)
    await 歇两拍()
    await 展开语音面板(视图.宿主)
    expect(typeof document.execCommand).toBe("undefined")

    const 回退 = spyOn(编辑框, "setRangeText").mockImplementation(() => {
      throw new Error("写入失败")
    })
    try {
      查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']").click()
      await 等到(() =>
        (document.body.textContent ?? "").includes(中文词典["voice.error.insertFailed"]),
      )

      expect(编辑框.value).toBe("原文")
      expect(取草稿(路径)?.content).toBe("原文")
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      expect(取语音会话(路径)).toEqual(会话)
      expect(取语音模式(路径)).toBe("interrogation")
      expect(有槽(视图.宿主, "document-voice-panel")).toBe(true)
      expect(查元素(视图.宿主, "[data-slot='document-voice-insert-error']").textContent).toBe("插入失败")
    } finally {
      回退.mockRestore()
    }
  })

  test("[FR-020][FR-021] 未就绪/无整理稿：按层插入按钮禁用且点击无副作用（不改正文/草稿/会话）", async () => {
    await loadLocaleDict("zh")
    // 原始层未就绪（separating）：两个出口都禁用。
    const 路径1 = "/p/未就绪.md"
    const 视图1 = 挂可编辑文档({ 路径: 路径1, 正文: "原文" })
    await 视图1.进入编辑()
    const 分离中 = 造审讯会话({ rawStatus: "separating", recordStatus: undefined, record: undefined })
    装载会话(路径1, 分离中)
    await 歇两拍()
    await 展开语音面板(视图1.宿主)

    const 原始1 = 查按钮(视图1.宿主, "[data-slot='document-voice-insert-raw']")
    const 整理1 = 查按钮(视图1.宿主, "[data-slot='document-voice-insert-record']")
    expect(原始1.disabled).toBe(true)
    expect(整理1.disabled).toBe(true)
    expect(有槽(视图1.宿主, "voice-turn-edit")).toBe(false)
    原始1.click()
    整理1.click()
    await 歇两拍()
    expect(取编辑框(视图1.宿主).value).toBe("原文")
    expect(取草稿(路径1)?.content).toBe("原文")
    expect(取语音草稿(路径1)?.text).toBe("实时转写")
    expect(取语音会话(路径1)).toEqual(分离中)
    expect(有槽(视图1.宿主, "document-voice-panel")).toBe(true)
    视图1.卸载()
    await 歇两拍()
    清空全部语音草稿()

    // 原始层就绪但整理稿未就绪：原始可用、整理禁用；点整理无副作用。
    const 路径2 = "/p/无整理.md"
    const 视图2 = 挂可编辑文档({ 路径: 路径2, 正文: "原文" })
    await 视图2.进入编辑()
    const 无整理 = 造审讯会话({ recordStatus: "idle", record: undefined })
    装载会话(路径2, 无整理)
    await 歇两拍()
    await 展开语音面板(视图2.宿主)

    const 原始2 = 查按钮(视图2.宿主, "[data-slot='document-voice-insert-raw']")
    const 整理2 = 查按钮(视图2.宿主, "[data-slot='document-voice-insert-record']")
    expect(原始2.disabled).toBe(false)
    expect(整理2.disabled).toBe(true)
    整理2.click()
    await 歇两拍()
    expect(取编辑框(视图2.宿主).value).toBe("原文")
    expect(取语音草稿(路径2)?.text).toBe("实时转写")
    expect(取语音会话(路径2)).toEqual(无整理)
    expect(有槽(视图2.宿主, "document-voice-panel")).toBe(true)
  })
})

function 造分离失败会话(): VoiceSessionDraft {
  return {
    mode: "interrogation",
    segments: [],
    speakers: [],
    turns: [],
    silences: [],
    rawStatus: "failed",
    rawError: "说话人分离不可用，已保留原始转写",
  }
}

describe("[FR-019][FR-020][FR-021][FR-024] 分离失败降级插入出口", () => {
  test("[FR-020][FR-021][FR-024] 分离失败保留实时文本：两层均不可插时保留通用插入槽，成功写入正文并清草稿/会话/收起面板", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/降级成功.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造分离失败会话(), "实时降级文本")
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    const 原始 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']")
    const 整理 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-record']")
    expect(原始.disabled).toBe(true)
    expect(整理.disabled).toBe(true)

    const 通用 = 查按钮(视图.宿主, "[data-slot='document-voice-insert']")
    expect(通用.disabled).toBe(false)
    expect(通用.textContent).toBe(中文词典["voice.document.insert"])
    通用.click()
    await 歇两拍()

    expect(编辑框.value).toBe("开头实时降级文本")
    expect(取草稿(路径)?.content).toBe("开头实时降级文本")
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([
      { path: 路径, content: "开头实时降级文本", base: "开头" },
    ])
  })

  test("[FR-019][FR-020][FR-021][FR-024] 分离失败降级通用插入失败：保留草稿/会话/面板并 toast，不修改正文", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/降级失败.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", 带提示: true })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    const 会话 = 造分离失败会话()
    装载会话(路径, 会话, "实时降级文本")
    await 歇两拍()
    await 展开语音面板(视图.宿主)
    expect(typeof document.execCommand).toBe("undefined")

    const 回退 = spyOn(编辑框, "setRangeText").mockImplementation(() => {
      throw new Error("写入失败")
    })
    try {
      查按钮(视图.宿主, "[data-slot='document-voice-insert']").click()
      await 等到(() =>
        (document.body.textContent ?? "").includes(中文词典["voice.error.insertFailed"]),
      )

      expect(编辑框.value).toBe("原文")
      expect(取草稿(路径)?.content).toBe("原文")
      expect(取语音草稿(路径)?.text).toBe("实时降级文本")
      expect(取语音会话(路径)).toEqual(会话)
      expect(取语音模式(路径)).toBe("interrogation")
      expect(有槽(视图.宿主, "document-voice-panel")).toBe(true)
    } finally {
      回退.mockRestore()
    }
  })
})

describe("[FR-002][FR-020][FR-029] 单人口述回归与右栏隔离", () => {
  test("[FR-002][FR-020][FR-029] 单人口述保留原插入槽与行为；右栏无模式/按层插入/会话槽", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/口述回归.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "正文" })
    await 视图.进入编辑()
    设语音草稿文本(路径, "口述内容")
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 单人口述：原 document-voice-insert 保留，按层出口/会话槽都不出现。
    const 插入 = 查按钮(视图.宿主, "[data-slot='document-voice-insert']")
    expect(插入.disabled).toBe(false)
    expect(有槽(视图.宿主, "document-voice-insert-raw")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-insert-record")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-session-status")).toBe(false)

    插入.click()
    await 歇两拍()
    expect(取编辑框(视图.宿主).value).toBe("正文口述内容")
    expect(取语音草稿(路径)).toBe(undefined)
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)

    // 右栏（025 单人口述）不出现任何模式/会话/按层插入槽。
    const { 宿主: 右栏 } = 挂(
      () => <VoiceButton state={{ phase: "idle" }} available onToggle={() => {}} />,
      "zh",
    )
    for (const 名 of [
      "document-voice-mode-select",
      "document-voice-insert-raw",
      "document-voice-insert-record",
      "document-voice-session-status",
      "document-voice-raw-view",
      "document-voice-record-view",
    ]) {
      expect(有槽(右栏, 名), `右栏不应出现 ${名}`).toBe(false)
    }
    const 右栏文本 = 右栏.textContent ?? ""
    expect(右栏文本.includes(中文词典["voice.document.insertRaw"])).toBe(false)
    expect(右栏文本.includes(中文词典["voice.document.insertRecord"])).toBe(false)
    expect(右栏文本.includes(中文词典["voice.mode.label"])).toBe(false)
  })
})

describe("[FR-021][FR-026][FR-029] T017 隐私与保存链路", () => {
  test("[FR-026][FR-029] 口述编辑、原始层编辑/改名均不写正文保存；仅用户点插入才进入正文保存链路", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/隐私保存.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()

    // 1) 单人口述：在语音文本框人工编辑只改语音草稿，不触碰正文草稿/自动保存。
    设语音草稿文本(路径, "口述识别")
    await 歇两拍()
    await 展开语音面板(视图.宿主)
    const 语音框 = 查文本域(视图.宿主, "[data-slot='document-voice-text']")
    语音框.value = "口述识别人工改"
    语音框.dispatchEvent(new Event("input", { bubbles: true }))
    await 歇两拍()
    expect(取语音草稿(路径)?.text).toBe("口述识别人工改")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(视图.交出去的).toEqual([])
    expect(取草稿(路径)?.content).toBe("开头")

    // 2) 审讯会话：改名 + 原始轮次编辑只改会话草稿，不写正文保存。
    清空全部语音草稿()
    const 会话 = 造审讯会话()
    装载会话(路径, 会话, "实时转写")
    await 歇两拍()
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)

    填输入(视图.宿主, "input[data-slot='voice-speaker-rename-input'][data-speaker-id='s1']", "张警官")
    查按钮(视图.宿主, "button[data-slot='voice-speaker-rename'][data-speaker-id='s1']").click()
    await 歇两拍()
    查按钮(视图.宿主, "[data-slot='voice-turn-edit'][data-turn-id='t1']").click()
    await 歇两拍()
    const 编辑输入 = 查文本域(视图.宿主, "[data-slot='voice-turn-edit-input'][data-turn-id='t1']")
    编辑输入.value = "甲人工改"
    编辑输入.dispatchEvent(new Event("input", { bubbles: true }))
    查按钮(视图.宿主, "[data-slot='voice-turn-edit-save'][data-turn-id='t1']").click()
    await 歇两拍()

    const 编辑后会话 = 取语音会话(路径)!
    expect(编辑后会话.speakers.find((说话人) => 说话人.id === "s1")?.label).toBe("张警官")
    expect(编辑后会话.turns.find((轮次) => 轮次.id === "t1")?.correctedText).toBe("甲人工改")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(视图.交出去的).toEqual([])
    expect(取草稿(路径)?.content).toBe("开头")

    // 3) 只有用户点插入原始转写，才进入正文写入/自动保存链路。
    查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']").click()
    await 歇两拍()
    expect(有槽(视图.宿主, "voice-turn-edit-input")).toBe(false)
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)

    await 等到(() => 视图.交出去的.length === 1)
    const 交出 = 视图.交出去的[0]
    expect(视图.交出去的).toHaveLength(1)
    expect(交出.path).toBe(路径)
    expect(交出.base).toBe("开头")
    expect(交出.content.startsWith("开头")).toBe(true)
    expect(交出.content).toContain("张警官")
    expect(交出.content).toContain("甲人工改")
    expect(取草稿(路径)?.content).toBe(交出.content)
  })
})

// ── 031 T018 · 右栏/030 隔离与回归守卫 ────────────────────────────────────────
//
// T011 遗留：模式选择出现范围的直接否定断言（预览态 / 非 .md/.txt / 语音不可用 / 身份
// 未开放）此前只有入口级断言；T018 在真实 RichtextView / 真实非目标视图上补齐模式选择
// 槽位、`data-mode` 与模式文案的逐项不出现断言。DOM「不存在」一律布尔比较（LEARNINGS #013-12）。

const 模式文案键 = [
  "voice.mode.label",
  "voice.mode.dictation",
  "voice.mode.dialogue",
  "voice.mode.interrogation",
] as const satisfies ReadonlyArray<keyof typeof 中文词典>

/** 模式选择三件套都不出现：语义槽、`data-mode` 与模式相关文案。 */
function 断言无模式选择(宿主: HTMLElement, 说明 = "") {
  expect(宿主.querySelector("[data-slot='document-voice-mode-select']") === null, `${说明}不应出现模式选择槽`).toBe(true)
  expect(
    宿主.querySelectorAll(
      "[data-mode='dictation'], [data-mode='dialogue'], [data-mode='interrogation']",
    ).length,
    `${说明}不应出现语音模式 data-mode`,
  ).toBe(0)
  const 文案 = 宿主.textContent ?? ""
  for (const 键 of 模式文案键) {
    expect(文案.includes(中文词典[键]), `${说明}不应出现文案 ${键}`).toBe(false)
  }
}

function 断言无031会话槽(宿主: HTMLElement, 说明 = "") {
  for (const 名 of [
    "document-voice-session-status",
    "document-voice-raw-view",
    "document-voice-record-view",
    "document-voice-role-mapping",
    "document-voice-speaker-actions",
    "document-voice-insert-raw",
    "document-voice-insert-record",
  ]) {
    expect(宿主.querySelector(`[data-slot='${名}']`) === null, `${说明}不应出现 ${名}`).toBe(true)
  }
}

/** 真实控制器建连用的最小运行时：只记录 WS URL，授权返回空轨道，不进入音频采样。 */
function 建建连记录运行时() {
  const 地址们: string[] = []
  let 捕获次数 = 0
  let 关闭次数 = 0
  const runtime: VoiceRuntimeDeps = {
    getUserMedia: () => {
      捕获次数++
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件只实现 controller 用到的 getTracks。
      return Promise.resolve({ getTracks: () => [] } as unknown as MediaStream)
    },
    createWebSocket: (url) => {
      地址们.push(url)
      const socket = {
        url,
        readyState: 0,
        bufferedAmount: 0,
        send() {},
        close() {
          关闭次数++
          socket.readyState = 3
        },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      }
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试假件只实现 controller 建连用到的字段。
      return socket as unknown as WebSocket
    },
    createAudioContext: () => {
      throw new Error("单人口述 URL 用例不该进入音频采样")
    },
  }
  return { runtime, 地址们, 捕获次数: () => 捕获次数, 关闭次数: () => 关闭次数 }
}

describe("[FR-001] T018 模式选择出现范围守卫（预览/非目标编辑器/不可用）", () => {
  test("[FR-001] 预览态 .md 不显示语音入口/面板/模式选择", async () => {
    await loadLocaleDict("zh")
    const 视图 = 挂可编辑文档({ 路径: "/p/T018-预览.md" })
    await 落定()

    // 前提：确实停在预览态（工具栏在、正文编辑器不在）。
    expect(视图.宿主.querySelector("[data-slot='richtext-editor-bar']") !== null).toBe(true)
    expect(视图.宿主.querySelector("[data-slot='richtext-editor']") === null).toBe(true)
    expect(有槽(视图.宿主, "document-voice-entry")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
    断言无模式选择(视图.宿主, "预览态")
  })

  test("[FR-001] 非 .md/.txt（.hgraph/.html/.ts）编辑态不显示语音入口/面板/模式选择；真实代码/HTML 视图亦无模式槽", async () => {
    await loadLocaleDict("zh")
    for (const 路径 of ["/p/T018-图谱.hgraph", "/p/T018-页面.html", "/p/T018-脚本.ts"]) {
      清空草稿()
      清空全部语音草稿()
      const 视图 = 挂可编辑文档({
        路径,
        正文: 路径.endsWith(".hgraph") ? "{}" : "内容",
      })
      await 视图.进入编辑()

      // 前提：确实进入编辑态，否则「无模式选择」只是因为没进编辑。
      expect(视图.宿主.querySelector("[data-slot='richtext-editor']") !== null, 路径).toBe(true)
      expect(有槽(视图.宿主, "document-voice-entry"), 路径).toBe(false)
      expect(有槽(视图.宿主, "document-voice-panel"), 路径).toBe(false)
      断言无模式选择(视图.宿主, 路径)
      视图.卸载()
      await 歇两拍()
    }

    // 真实非目标视图：代码视图（默认关闭/点开）与 HTML 预览视图都不出现任何模式槽。
    const { 宿主: 代码宿主 } = 挂(() => (
      <CodeView
        path="/p/T018-脚本.ts"
        load={async () => ({ type: "text" as const, content: "const 甲 = 1" })}
        editor={async () => () => <div data-component="假编辑器" />}
      />
    ))
    await 落定()
    expect(代码宿主.querySelector("[data-component='code-view']") !== null).toBe(true)
    断言无模式选择(代码宿主, "代码视图")

    const { 宿主: 页面宿主 } = 挂(() => (
      <HtmlView
        path="/p/T018-页面.html"
        load={async () => ({ type: "text" as const, content: "<h1>甲</h1>" })}
        editor={async () => () => <div data-component="假编辑器" />}
      />
    ))
    await 落定()
    expect(页面宿主.querySelector("[data-component='html-view']") !== null).toBe(true)
    断言无模式选择(页面宿主, "HTML 视图")
  })

  test("[FR-001] 语音不可用与身份 features.voice=false 编辑态均不显示入口/面板/模式选择", async () => {
    await loadLocaleDict("zh")

    // 1) 显式覆盖可用性为 false。
    const 不可用 = 挂可编辑文档({ 路径: "/p/T018-不可用.md", voice: { available: () => false } })
    await 不可用.进入编辑()
    expect(不可用.宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有槽(不可用.宿主, "document-voice-entry")).toBe(false)
    expect(有槽(不可用.宿主, "document-voice-panel")).toBe(false)
    断言无模式选择(不可用.宿主, "语音不可用")
    不可用.卸载()
    await 歇两拍()

    // 2) 默认身份闸：features.voice=false（未注入 available）。
    const 会话: AuthSession = {
      identity: {
        id: "u1",
        policeNo: "000001",
        name: "测试民警",
        isAdmin: false,
        mustChangePw: false,
        governance: [],
        features: { voice: false },
      },
      signOut: async () => {},
    }
    const View = 创建RichtextView()
    const 身份关闭 = 挂(
      () => (
        <View
          path="/p/T018-身份关闭.md"
          load={async () => ({ type: "text" as const, content: "正文" })}
          save={async (_p, content) => ({ ok: true as const, base: content })}
        />
      ),
      "zh",
      false,
      会话,
    )
    await 落定()
    const 编辑 = 身份关闭.宿主.querySelector<HTMLButtonElement>("[data-action='edit']")
    expect(编辑 !== null).toBe(true)
    编辑?.click()
    await 落定()
    expect(身份关闭.宿主.querySelector("[data-slot='richtext-editor']") !== null).toBe(true)
    expect(有槽(身份关闭.宿主, "document-voice-entry")).toBe(false)
    expect(有槽(身份关闭.宿主, "document-voice-panel")).toBe(false)
    断言无模式选择(身份关闭.宿主, "身份未开放")
  })

  test("[FR-001] .md/.txt 编辑态收起即可先选模式；展开面板仍显示三模式选择且默认单人口述", async () => {
    await loadLocaleDict("zh")
    for (const 路径 of ["/p/T018-模式.md", "/p/T018-模式.txt"]) {
      清空草稿()
      清空全部语音草稿()
      const 视图 = 挂可编辑文档({ 路径 })
      await 视图.进入编辑()

      // 收起态（未展开面板）即可先看到三模式选择。
      expect(有槽(视图.宿主, "document-voice-panel"), 路径).toBe(false)
      const 收起模式组 = 查元素(视图.宿主, "[data-slot='document-voice-mode-select']")
      const 收起按钮们 = [...收起模式组.querySelectorAll<HTMLButtonElement>("[data-mode]")]
      expect(收起按钮们.map((钮) => 钮.getAttribute("data-mode"))).toEqual([
        "dictation",
        "dialogue",
        "interrogation",
      ])
      expect(收起按钮们.map((钮) => 钮.textContent)).toEqual(["单人口述", "双人对话", "多人审讯"])
      expect(查按钮(视图.宿主, "[data-slot='document-voice-mode-select'] [data-mode='dictation']").getAttribute("aria-pressed")).toBe("true")
      expect(查按钮(视图.宿主, "[data-slot='document-voice-mode-select'] [data-mode='dialogue']").getAttribute("aria-pressed")).toBe("false")
      expect(查按钮(视图.宿主, "[data-slot='document-voice-mode-select'] [data-mode='interrogation']").getAttribute("aria-pressed")).toBe("false")
      expect(取语音模式(路径)).toBe("dictation")

      设语音草稿文本(路径, "草稿")
      await 歇两拍()
      await 展开语音面板(视图.宿主)

      const 面板 = 查元素(视图.宿主, "[data-slot='document-voice-panel']")
      const 模式组 = 查元素(视图.宿主, "[data-slot='document-voice-mode-select']")
      expect(面板.contains(模式组), 路径).toBe(true)
      const 按钮们 = [...模式组.querySelectorAll<HTMLButtonElement>("[data-mode]")]
      expect(按钮们.map((钮) => 钮.getAttribute("data-mode"))).toEqual([
        "dictation",
        "dialogue",
        "interrogation",
      ])
      expect(按钮们.map((钮) => 钮.textContent)).toEqual([
        中文词典["voice.mode.dictation"],
        中文词典["voice.mode.dialogue"],
        中文词典["voice.mode.interrogation"],
      ])
      expect(有槽(视图.宿主, "document-voice-text")).toBe(true)
      断言无031会话槽(视图.宿主, `${路径} 单人口述默认`)
      视图.卸载()
      await 歇两拍()
    }
  })
})

describe("[FR-002][FR-004][FR-029][FR-030] T018 文档单人口述回归与控制器默认行为", () => {
  test("[FR-030] 单人口述真实控制器建连 URL 无 diarizationSession，状态机进入 connecting 且卸载关闭连接", async () => {
    await loadLocaleDict("zh")
    const 运行时 = 建建连记录运行时()
    const 路径 = "/p/T018-单人口述URL.md"
    const 视图 = 挂可编辑文档({
      路径,
      正文: "第一行",
      voice: { runtime: 运行时.runtime },
    })
    await 视图.进入编辑()

    // 收起态：030 入口与模式选择同现（默认单人口述），用户可先选模式再点入口开始录音。
    expect(有槽(视图.宿主, "document-voice-entry")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-mode-select")).toBe(true)
    expect(
      查按钮(视图.宿主, "[data-slot='document-voice-mode-select'] [data-mode='dictation']").getAttribute(
        "aria-pressed",
      ),
    ).toBe("true")

    // 无草稿点入口：展开面板并开始单人口述（真实控制器 → 真实建连路径）。
    await 展开语音面板(视图.宿主)
    await 等到(() => 运行时.地址们.length === 1)

    expect(运行时.捕获次数()).toBe(1)
    const url = new URL(运行时.地址们[0])
    expect(url.pathname).toBe("/stt/ws/transcribe")
    expect(url.searchParams.get("model")).toBe("paraformer-zh-streaming")
    expect(url.searchParams.has("diarizationSession")).toBe(false)
    expect(url.search).toBe("?model=paraformer-zh-streaming")

    // 展开后的面板保留 030 槽位；031 仅多出模式选择（默认单人口述），不出现任何会话槽。
    for (const 名 of [
      "document-voice-panel",
      "document-voice-mode-select",
      "document-voice-text",
      "document-voice-actions",
      "document-voice-mic",
      "document-voice-clear",
      "document-voice-insert",
    ]) {
      expect(有槽(视图.宿主, 名), `缺少 ${名}`).toBe(true)
    }
    断言无031会话槽(视图.宿主, "单人口述")

    视图.卸载()
    await 歇两拍()
    expect(运行时.关闭次数()).toBeGreaterThanOrEqual(1)
  })

  test("[FR-004][FR-029] 单人口述保留 030 槽位/校对状态/可编辑/插入行为，全程无分离与整理请求", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/T018-口述回归.md"
    const 请求们: string[] = []
    const 原fetch = globalThis.fetch
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 测试探针替身
    globalThis.fetch = (async (输入: RequestInfo | URL) => {
      请求们.push(typeof 输入 === "string" ? 输入 : 输入 instanceof URL ? 输入.href : 输入.url)
      return new Response("{}", { status: 404 })
    }) as unknown as typeof fetch
    try {
      const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
      await 视图.进入编辑()
      const 编辑框 = 取编辑框(视图.宿主)
      选中正文(编辑框, 2, 2)

      设语音草稿文本(路径, "口述内容")
      设语音草稿校对(路径, "corrected")
      await 歇两拍()
      await 展开语音面板(视图.宿主)

      for (const 名 of [
        "document-voice-panel",
        "document-voice-text",
        "document-voice-actions",
        "document-voice-mic",
        "document-voice-clear",
        "document-voice-insert",
      ]) {
        expect(有槽(视图.宿主, 名), `缺少 ${名}`).toBe(true)
      }
      expect(视图.宿主.querySelector("[data-action='voice-font-smaller']") !== null).toBe(true)
      expect(视图.宿主.querySelector("[data-action='voice-font-larger']") !== null).toBe(true)
      expect(取语音模式(路径)).toBe("dictation")
      expect(查文本域(视图.宿主, "[data-slot='document-voice-text']").value).toBe("口述内容")
      // 030 校对状态条照旧显示。
      expect(有槽(视图.宿主, "voice-proofread-strip")).toBe(true)
      expect(查元素(视图.宿主, "[data-slot='voice-proofread-status']").textContent).toBe(
        中文词典["voice.document.proofreadCorrected"],
      )
      // 031 单人口述段落状态仍复用既有 030 校对状态条（既有行为不回归）。
      设语音段落状态(路径, { status: "done" })
      await 歇两拍()
      expect(有槽(视图.宿主, "voice-proofread-strip")).toBe(true)
      expect(查元素(视图.宿主, "[data-slot='voice-proofread-status']").textContent).toBe(
        中文词典["voice.document.paragraphDone"],
      )
      断言无031会话槽(视图.宿主, "单人口述面板")

      // 单人口述文本框保持可编辑，人工编辑写入草稿。
      const 框 = 查文本域(视图.宿主, "[data-slot='document-voice-text']")
      expect(框.readOnly).toBe(false)
      框.value = "口述内容人工改"
      框.dispatchEvent(new Event("input", { bubbles: true }))
      await 歇两拍()
      expect(取语音草稿(路径)?.text).toBe("口述内容人工改")

      // 030 插入槽仍可用：写入正文、清草稿并收起面板。
      查按钮(视图.宿主, "[data-slot='document-voice-insert']").click()
      await 歇两拍()
      expect(取编辑框(视图.宿主).value).toBe("开头口述内容人工改")
      expect(取草稿(路径)?.content).toBe("开头口述内容人工改")
      expect(取语音草稿(路径)).toBe(undefined)
      expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
      expect(有槽(视图.宿主, "document-voice-entry")).toBe(true)

      // 无任何说话人分离/整理/段落接口请求（旧 030 行为不触发 031 新能力）。
      const 违规 = 请求们.filter(
        (地址) =>
          地址.includes("/stt/diarization") ||
          地址.includes("/openhive/voice/record") ||
          地址.includes("/openhive/voice/paragraph"),
      )
      expect(违规).toEqual([])
    } finally {
      globalThis.fetch = 原fetch
    }
  })
})

/* -------------------------------------------------------------------------- */
/* T020 · 双人对话整理插入                                                     */
/* -------------------------------------------------------------------------- */

function 造对话会话(覆盖: Partial<VoiceSessionDraft> = {}): VoiceSessionDraft {
  const turns: VoiceTurn[] = [
    {
      id: "t1",
      speakerId: "s1",
      startMs: 0,
      endMs: 4000,
      text: "医生原话",
      correctedText: "明天上午九点来复查。",
      proofreadStatus: "done",
      confidence: "high",
    },
    {
      id: "t2",
      speakerId: "s2",
      startMs: 14000,
      endMs: 18000,
      text: "患者原话",
      correctedText: "好的。",
      proofreadStatus: "done",
      confidence: "high",
    },
  ]
  return {
    mode: "dialogue",
    segments: [
      { id: "seg1", startMs: 0, endMs: 4000, text: "医生原话" },
      { id: "seg2", startMs: 14000, endMs: 18000, text: "患者原话" },
    ],
    speakers: [
      { id: "s1", label: "医生", confidence: "high" },
      { id: "s2", label: "患者", confidence: "high" },
    ],
    turns,
    silences: [{ startMs: 4000, endMs: 14000 }],
    rawStatus: "ready",
    ...覆盖,
  }
}

const 对话纪要块: readonly VoiceRecordBlock[] = [
  {
    kind: "dialogue",
    sourceTurnIds: ["t1", "t2"],
    text: "医生：明天上午九点来复查。\n患者：好的。",
  },
  { kind: "note", sourceTurnIds: ["t2"], text: "约定上午九点复查" },
  { kind: "fallback", sourceTurnIds: ["t2"], reasons: ["关键事实未保留"] },
]

const 对话纪要插入期望 = [
  "医生：明天上午九点来复查。",
  "患者：好的。",
  "",
  "备注：约定上午九点复查",
  "",
  "【该整理块未通过校验，已回退原始转写】",
  "原因：关键事实未保留",
  "来源原始转写：",
  "[00:14–00:18] 患者：好的。",
].join("\n")

describe("[FR-011][FR-020][FR-027][FR-028] 双人对话整理稿渲染与插入", () => {
  test("[FR-011][FR-020][FR-027][FR-028] 双人对话默认原始层可切换对话纪要：dialogue/note/fallback 格式化插入正文，经自动保存、清草稿并收起，不强制问答/不编造沉默", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/对话纪要.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造对话会话({ recordStatus: "ready", record: 对话纪要块 }))
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    // 对话：默认原始层，无角色映射；整理稿就绪后出现切换。
    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-role-mapping")).toBe(false)
    expect(有槽(视图.宿主, "document-voice-organize-dialogue")).toBe(true)
    const 原始切换 = 查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
    const 整理切换 = 查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='record']")
    expect(原始切换.getAttribute("aria-pressed")).toBe("true")
    expect(整理切换.getAttribute("aria-pressed")).toBe("false")
    expect(整理切换.disabled).toBe(false)
    整理切换.click()
    await 歇两拍()

    expect(有槽(视图.宿主, "document-voice-record-view")).toBe(true)
    const 对话块 = 查元素(视图.宿主, "[data-slot='voice-record-block'][data-kind='dialogue']")
    expect(查元素(对话块, "[data-slot='voice-record-dialogue-text']").textContent).toBe(
      "医生：明天上午九点来复查。\n患者：好的。",
    )
    expect(
      视图.宿主.querySelectorAll(
        "[data-slot='voice-record-question'], [data-slot='voice-record-answer'], [data-slot='voice-record-confirmations']",
      ).length,
    ).toBe(0)
    const 整理层 = 查元素(视图.宿主, "[data-slot='document-voice-record-view']")
    expect((整理层.textContent ?? "").includes(中文词典["voice.document.blockQuestion"])).toBe(false)
    expect((整理层.textContent ?? "").includes(中文词典["voice.document.blockAnswer"])).toBe(false)
    expect(有槽(视图.宿主, "document-voice-record-partial")).toBe(true)
    expect(有槽(视图.宿主, "voice-silence-gap")).toBe(false)

    const 插整理 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-record']")
    expect(插整理.disabled).toBe(false)
    expect(插整理.textContent).toBe(中文词典["voice.document.insertRecord"])
    插整理.click()
    await 歇两拍()

    const 期望正文 = "开头" + 对话纪要插入期望
    expect(编辑框.value).toBe(期望正文)
    expect(编辑框.selectionStart).toBe(期望正文.length)
    expect(编辑框.selectionEnd).toBe(期望正文.length)
    expect(取草稿(路径)?.content).toBe(期望正文)
    expect(期望正文.includes("沉默")).toBe(false)
    expect(期望正文.includes("00:04–00:14")).toBe(false)
    expect(期望正文.includes("问：")).toBe(false)
    expect(期望正文.includes("答：")).toBe(false)

    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([{ path: 路径, content: 期望正文, base: "开头" }])
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-011][FR-020][FR-025][FR-028] 双人对话插入原始转写：默认原始层可用，成功自动保存并清草稿/收起，不编造沉默", async () => {
    await loadLocaleDict("zh")
    设自动保存参数({ 延迟: 10 })
    const 路径 = "/p/对话原始.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "开头" })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 2, 2)
    装载会话(路径, 造对话会话())
    await 歇两拍()
    await 展开语音面板(视图.宿主)

    expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)
    const 插整理 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-record']")
    const 插原始 = 查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']")
    expect(插整理.disabled).toBe(true)
    expect(插原始.disabled).toBe(false)
    插原始.click()
    await 歇两拍()

    const 期望 = "[00:00–00:04] 医生：明天上午九点来复查。\n[00:14–00:18] 患者：好的。"
    expect(编辑框.value).toBe("开头" + 期望)
    expect(编辑框.value.includes("沉默")).toBe(false)
    expect(编辑框.value.includes("00:04–00:14")).toBe(false)
    expect(取草稿(路径)?.content).toBe("开头" + 期望)
    await 等到(() => 视图.交出去的.length === 1)
    expect(视图.交出去的).toEqual([{ path: 路径, content: "开头" + 期望, base: "开头" }])
    expect(取语音草稿(路径)).toBe(undefined)
    expect(取语音会话(路径)).toBe(undefined)
    expect(取语音模式(路径)).toBe("dictation")
    expect(有槽(视图.宿主, "document-voice-panel")).toBe(false)
  })

  test("[FR-011][FR-012][FR-020][FR-025] 双人对话插入整理稿/原始转写失败：保留语音草稿/会话/面板并 toast，原始层仍可访问", async () => {
    await loadLocaleDict("zh")
    const 路径 = "/p/对话失败.md"
    const 视图 = 挂可编辑文档({ 路径, 正文: "原文", 带提示: true })
    await 视图.进入编辑()
    const 编辑框 = 取编辑框(视图.宿主)
    选中正文(编辑框, 1, 1)
    const 会话 = 造对话会话({ recordStatus: "ready", record: 对话纪要块 })
    装载会话(路径, 会话)
    await 歇两拍()
    await 展开语音面板(视图.宿主)
    expect(有槽(视图.宿主, "document-voice-organize-dialogue")).toBe(true)
    expect(有槽(视图.宿主, "document-voice-view-switch")).toBe(true)

    const 回退 = spyOn(编辑框, "setRangeText").mockImplementation(() => {
      throw new Error("写入失败")
    })
    try {
      查按钮(视图.宿主, "[data-slot='document-voice-insert-record']").click()
      await 等到(() =>
        (document.body.textContent ?? "").includes(中文词典["voice.error.insertFailed"]),
      )
      expect(编辑框.value).toBe("原文")
      expect(取草稿(路径)?.content).toBe("原文")
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      expect(取语音会话(路径)).toEqual(会话)
      expect(取语音模式(路径)).toBe("dialogue")
      expect(有槽(视图.宿主, "document-voice-panel")).toBe(true)
      expect(查元素(视图.宿主, "[data-slot='document-voice-insert-error']").textContent).toBe(
        "插入失败",
      )

      // 原始层仍保留且仍可尝试插入（同样失败时保留草稿/会话/面板）。
      查按钮(视图.宿主, "[data-slot='document-voice-insert-raw']").click()
      await 歇两拍()
      expect(编辑框.value).toBe("原文")
      expect(取语音草稿(路径)?.text).toBe("实时转写")
      expect(取语音会话(路径)).toEqual(会话)
      expect(有槽(视图.宿主, "document-voice-panel")).toBe(true)

      const 原始切换 = 查按钮(视图.宿主, "[data-slot='document-voice-view-switch'] [data-view='raw']")
      原始切换.click()
      await 歇两拍()
      expect(有槽(视图.宿主, "document-voice-raw-view")).toBe(true)
      expect(视图.宿主.querySelectorAll("[data-slot='voice-turn']").length).toBe(2)
    } finally {
      回退.mockRestore()
    }
  })
})
