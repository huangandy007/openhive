import { createSignal } from "solid-js"
import type { VoiceProofreadStatus } from "@/voice/types"

/**
 * 文档语音输入的草稿 store（030 T005 / 契约 §2）。
 *
 * 与正文 `draft-store` 分开：语音草稿是「还没插入正文的识别结果」，按文档路径键控、
 * 只活在内存里——不进 localStorage / IndexedDB，也不随正文自动保存写盘。
 * 模块级 signal Map 让视图重挂后草稿仍在，切文档时各路径互不串。
 */

export type { VoiceProofreadStatus } from "@/voice/types"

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

/** 读取某路径草稿；不存在返回 undefined。读取建立 Solid 响应式依赖。 */
export function 取语音草稿(path: string): VoiceDraft | undefined {
  return 表().get(path)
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

/** 设文本；空文本且状态为 idle 时删除条目（无待插入草稿）。其它状态（含分段进度）保留。 */
export function 设语音草稿文本(path: string, text: string): void {
  改表(path, (旧) => {
    const 状态 = 旧?.proofread ?? { status: "idle" as const }
    if (text === "" && 状态.status === "idle") return undefined
    if (旧 && 旧.text === text) return 旧
    return { text, proofread: 状态 }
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
    const 旧进度 = 旧.proofread.progress
    const 进度相同 = 旧进度?.done === progress?.done && 旧进度?.total === progress?.total
    if (旧.proofread.status === status && 进度相同) return 旧
    return {
      ...旧,
      proofread: progress === undefined ? { status } : { status, progress: { done: progress.done, total: progress.total } },
    }
  })
}

/** 删除当前路径草稿（文本与校对状态一起清）。 */
export function 清空语音草稿(path: string): void {
  改表(path, () => undefined)
}

/** 清空全部路径（换项目/工作区卸载/测试隔离）。 */
export function 清空全部语音草稿(): void {
  校对代次表.clear()
  set表((旧表) => (旧表.size === 0 ? 旧表 : new Map()))
}

/** Unicode 码点计数（含空白/换行；emoji 计 1）。 */
export function 语音草稿字数(text: string): number {
  return Array.from(text).length
}
