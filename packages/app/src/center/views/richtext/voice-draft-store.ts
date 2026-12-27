import { createSignal } from "solid-js"
import type { VoiceProofreadStatus } from "@/voice/types"
import type { VoiceMode, VoiceParagraphState, VoiceSessionDraft } from "./voice-session-types"

/**
 * 文档语音输入的草稿 store（030 T005 / 契约 §2；031 T010 扩展契约 §3.1）。
 *
 * 与正文 `draft-store` 分开：语音草稿是「还没插入正文的识别结果」，按文档路径键控、
 * 只活在内存里——不进 localStorage / IndexedDB，也不随正文自动保存写盘。
 * 模块级 signal Map 让视图重挂后草稿仍在，切文档时各路径互不串。
 *
 * 031 新增可选字段 `mode` / `session` / `paragraph` 与按路径会话代次：
 * - 旧 `{text, proofread}` 必填形状与既有测试深相等保持不变；旧单人口述不写入可选字段时
 *   读取结果与 030 完全一致；
 * - `mode` 是当前路径的选择状态（默认 `dictation`），只设模式不产生可见草稿；
 * - `session` / `paragraph` 是停止后流水线的结构化结果；`清空语音草稿`/`清空全部语音草稿`
 *   连同 mode/session/paragraph 一起清掉；
 * - 所有数据仅内存，不写任何持久存储或项目文件。
 */

export type { VoiceProofreadStatus } from "@/voice/types"
export type { VoiceMode, VoiceParagraphState, VoiceSessionDraft } from "./voice-session-types"

export interface VoiceProofreadProgress {
  readonly done: number
  readonly total: number
}

export interface VoiceProofreadState {
  readonly status: VoiceProofreadStatus
  /** 分段校对进度；仅 `checking` 且长文本分段时出现，终态清掉。 */
  readonly progress?: VoiceProofreadProgress
}

export interface VoiceDraft {
  readonly text: string
  readonly proofread: VoiceProofreadState
  /** 031 可选：仅设置过/来自多模式时出现，旧草稿不写入该键。 */
  readonly mode?: VoiceMode
  /** 031 可选：停止后的说话人分离会话草稿（仅内存）。 */
  readonly session?: VoiceSessionDraft
  /** 031 可选：单人口述段落排版状态（仅内存）。 */
  readonly paragraph?: VoiceParagraphState
}

const [表, set表] = createSignal<ReadonlyMap<string, VoiceDraft>>(new Map())

/**
 * 按路径的校对代次（030 复审修复 · FR-011/FR-016）。
 *
 * 同一路径可能同时挂多个文档语音面板（分屏，见 `DocumentVoice` 的实例 owner 编号）；
 * 校对代次必须是**共享 store 的按路径状态**，不能只活在某个控制器实例里——否则 A 的在途
 * 校对回包会覆盖 B 把草稿改回同一文本后的新内容（B 的修改没有让 A 的实例代次变化）。
 * 任何控制器对同一路径的编辑/清空/重录/取消/生命周期/插入都推进这个代次。
 *
 * 计数单调递增、永不回退；`清空全部语音草稿` 只清按路径映射，不回拨计数器，避免旧令牌
 * 与新令牌碰撞。
 */
const 校对代次表 = new Map<string, number>()
let 校对代次计数 = 0

/** 读取某路径当前校对代次（未推进过为 0）。 */
export function 取校对代次(path: string): number {
  return 校对代次表.get(path) ?? 0
}

/** 推进某路径校对代次并返回新值；旧代次捕获的校对回包按此作废。 */
export function 推进校对代次(path: string): number {
  const 新 = ++校对代次计数
  校对代次表.set(path, 新)
  return 新
}

/**
 * 按路径的会话代次（031 T010 / 契约 §3.1）。
 *
 * 与校对代次同构但独立：多模式停止后的 diarization/校对/整理任务按此作废旧回包，
 * 不得写回已清空路径或新会话。清空全部只清映射、不回拨计数，避免旧令牌碰撞。
 */
const 会话代次表 = new Map<string, number>()
let 会话代次计数 = 0

/** 读取某路径当前会话代次（未推进过为 0）。 */
export function 取会话代次(path: string): number {
  return 会话代次表.get(path) ?? 0
}

/** 推进某路径会话代次并返回新值；旧代次捕获的会话任务回包按此作废。 */
export function 推进会话代次(path: string): number {
  const 新 = ++会话代次计数
  会话代次表.set(path, 新)
  return 新
}

/** 仅保存了模式选择、尚无任何可见草稿/会话/段落内容的内部条目。 */
function 是仅模式条目(条目: VoiceDraft): boolean {
  return (
    条目.text === "" &&
    条目.proofread.status === "idle" &&
    条目.mode !== undefined &&
    条目.session === undefined &&
    条目.paragraph === undefined
  )
}

/**
 * 读取某路径草稿；不存在返回 undefined。读取建立 Solid 响应式依赖。
 *
 * 只设了模式、尚无任何草稿/会话/段落内容时不暴露空草稿（避免把模式选择误当待插入草稿）；
 * 一旦有文本、会话或段落状态，返回对象可带可选字段（旧草稿不写时不出现）。
 */
export function 取语音草稿(path: string): VoiceDraft | undefined {
  const 条目 = 表().get(path)
  if (条目 === undefined) return undefined
  if (是仅模式条目(条目)) return undefined
  return 条目
}

function 改表(path: string, 改: (旧: VoiceDraft | undefined) => VoiceDraft | undefined): void {
  set表((旧表) => {
    const 旧 = 旧表.get(path)
    const 新 = 改(旧)
    if (新 === 旧) return 旧表
    const 副本 = new Map(旧表)
    if (新 === undefined) 副本.delete(path)
    else 副本.set(path, 新)
    return 副本
  })
}

/**
 * 设文本；空文本且状态为 idle 时清除草稿文本。
 *
 * 旧形状（无任何 031 可选字段）按旧语义删除条目；若条目还带 mode/session/paragraph，
 * 只清文本、保留可选状态（仅模式的条目仍为不可见草稿），不静默丢模式/会话/段落。
 */
export function 设语音草稿文本(path: string, text: string): void {
  改表(path, (旧) => {
    const 状态 = 旧?.proofread ?? { status: "idle" as const }
    if (text === "" && 状态.status === "idle") {
      if (!旧) return undefined
      if (旧.mode === undefined && 旧.session === undefined && 旧.paragraph === undefined) return undefined
      if (旧.text === "") return 旧
      return { ...旧, text: "", proofread: 状态 }
    }
    if (旧 && 旧.text === text) return 旧
    if (!旧) return { text, proofread: 状态 }
    return { ...旧, text, proofread: 状态 }
  })
}

/** 设校对状态（可选分段进度）；对不存在条目无操作（不创建无文本的残留状态）。 */
export function 设语音草稿校对(
  path: string,
  status: VoiceProofreadStatus,
  progress?: VoiceProofreadProgress,
): void {
  改表(path, (旧) => {
    if (!旧) return undefined
    // 仅模式选择条目不算草稿：与旧「不存在条目无操作」一致，不创建空文本校对状态。
    if (是仅模式条目(旧)) return 旧
    const 旧进度 = 旧.proofread.progress
    const 进度相同 = 旧进度?.done === progress?.done && 旧进度?.total === progress?.total
    if (旧.proofread.status === status && 进度相同) return 旧
    return {
      ...旧,
      proofread: progress === undefined ? { status } : { status, progress: { done: progress.done, total: progress.total } },
    }
  })
}

/** 读取某路径当前语音模式（无记录默认 dictation）。读取建立 Solid 响应式依赖。 */
export function 取语音模式(path: string): VoiceMode {
  return 表().get(path)?.mode ?? "dictation"
}

/**
 * 设置某路径语音模式。默认 `dictation` 规范化为移除可选 `mode` 键（旧形状保持）；
 * 只设模式不产生可见草稿。设置非默认模式时保留已有文本/校对/会话/段落。
 */
export function 设语音模式(path: string, mode: VoiceMode): void {
  改表(path, (旧) => {
    if (mode === "dictation") {
      if (!旧 || 旧.mode === undefined) return 旧
      const { mode: _丢弃, ...余 } = 旧
      if (
        余.text === "" &&
        余.proofread.status === "idle" &&
        余.session === undefined &&
        余.paragraph === undefined
      ) {
        return undefined
      }
      return 余
    }
    if (旧?.mode === mode) return 旧
    if (!旧) return { text: "", proofread: { status: "idle" }, mode }
    return { ...旧, mode }
  })
}

/** 读取某路径会话草稿（未设置返回 undefined）。读取建立 Solid 响应式依赖。 */
export function 取语音会话(path: string): VoiceSessionDraft | undefined {
  return 表().get(path)?.session
}

/** 设/清除某路径会话草稿；清除后移除可选键，不残留空条目（除非还有模式/段落/文本状态）。 */
export function 设语音会话(path: string, session: VoiceSessionDraft | undefined): void {
  改表(path, (旧) => {
    if (session === undefined) {
      if (!旧 || 旧.session === undefined) return 旧
      const { session: _丢弃, ...余 } = 旧
      if (
        余.text === "" &&
        余.proofread.status === "idle" &&
        余.mode === undefined &&
        余.paragraph === undefined
      ) {
        return undefined
      }
      return 余
    }
    if (旧?.session === session) return 旧
    if (!旧) return { text: "", proofread: { status: "idle" }, session }
    return { ...旧, session }
  })
}

/** 读取某路径段落排版状态（未设置返回 undefined）。读取建立 Solid 响应式依赖。 */
export function 取语音段落状态(path: string): VoiceParagraphState | undefined {
  return 表().get(path)?.paragraph
}

/** 设/清除某路径段落排版状态；清除后移除可选键，不残留空条目（除非还有模式/会话/文本状态）。 */
export function 设语音段落状态(path: string, state: VoiceParagraphState | undefined): void {
  改表(path, (旧) => {
    if (state === undefined) {
      if (!旧 || 旧.paragraph === undefined) return 旧
      const { paragraph: _丢弃, ...余 } = 旧
      if (
        余.text === "" &&
        余.proofread.status === "idle" &&
        余.mode === undefined &&
        余.session === undefined
      ) {
        return undefined
      }
      return 余
    }
    if (旧?.paragraph === state) return 旧
    if (!旧) return { text: "", proofread: { status: "idle" }, paragraph: state }
    return { ...旧, paragraph: state }
  })
}

/** 删除当前路径草稿（文本、校对、mode、session、paragraph 一起清），并作废旧会话任务。 */
export function 清空语音草稿(path: string): void {
  改表(path, () => undefined)
  推进会话代次(path)
}

/** 清空全部路径（换项目/工作区卸载/测试隔离）。 */
export function 清空全部语音草稿(): void {
  校对代次表.clear()
  会话代次表.clear()
  set表((旧表) => (旧表.size === 0 ? 旧表 : new Map()))
}

/** Unicode 码点计数（含空白/换行；emoji 计 1）。 */
export function 语音草稿字数(text: string): number {
  return Array.from(text).length
}
