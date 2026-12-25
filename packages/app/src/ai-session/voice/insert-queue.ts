import { VOICE_ERROR } from "@/voice/controller"

/**
 * 语音 final 的插入队列（025 T009 / US1）。
 *
 * ## 为什么需要队列，而不是收到 final 就直接插
 *
 * 三条约束同时成立：
 * 1. **编辑器可能还没挂上**（`PromptInputV2` 的 `onEditor` 晚于 controller 创建）；
 * 2. **输入法组合期间不能动 DOM**（组合串还在候选框里，插进去会打断它，FR-067）；
 * 3. **插入失败不能吞字**（FR-070：失败时文字要留着，并提示用户手动复制）。
 *
 * 所以这里只做一件纯逻辑：把 final 段按到达顺序排队，等到「编辑器就位 + 不在组合态」
 * 再逐段交给注入的 `insert`。真正的插入配方只有一份（T001 的
 * `insertPromptInputText`，见 session-ui 的 `prompt-input/insert.ts`），本文件不重写它。
 *
 * ## 失败语义（派发者裁定）
 *
 * 某一段插入失败 ⇒ **该段与它后面的段全部保留**（不丢），并提示一次；同一次 flush 里
 * 不重复提示。下一次入队 / `setEditor` / `setComposing(false)` 会按原顺序重试——
 * 所以「保留」不是死信，是「等下一次机会」。
 *
 * `inputType` 固定为 `"insertText"`：与 T001 的 helper 参数同名，也符合 FR-010/011
 * （不自动发送、不加标点/空格）。
 */

export interface InsertQueueDeps {
  insert: (editor: HTMLElement, text: string, inputType: string) => boolean
  toast: (key: string) => void
}

export interface VoiceInsertQueue {
  /** 编辑器挂上 / 摘下时调用；挂上即尝试 flush。 */
  setEditor(el: HTMLElement | undefined): void
  /** 一段 final 到达；空串直接跳过（controller 已过滤一次，这里仍容错）。 */
  enqueue(text: string): void
  /** 输入法组合态开关；退出组合态即尝试 flush。 */
  setComposing(composing: boolean): void
  /**
   * 丢弃所有待插段（不提示）。
   *
   * 用于**换上下文**：切换会话时，旧会话暂存的 final 不能在新会话的输入框里迟到落座。
   * 与「插入失败」不同，这是有意丢弃，所以不走 toast。
   */
  clear(): void
  /** 还在等插入的段数（`0` ＝ 全部落地）。 */
  pending(): number
}

/** 插入时用的 `inputType`；语音转写不是粘贴，也不改写选中的整段。 */
const INSERT_INPUT_TYPE = "insertText"

export function createVoiceInsertQueue(deps: InsertQueueDeps): VoiceInsertQueue {
  let 编辑器: HTMLElement | undefined
  let 组合中 = false
  const 待插: string[] = []

  /**
   * 防重入：`insert` 在真实路径里会派发 `input`，上层可能顺势再碰队列（例如重渲染后
   * 重新 `setEditor`）。没有这道闸，一次 scroll 就能把同一段插两遍。
   */
  let 正在flush = false

  function flush() {
    if (正在flush) return
    if (组合中 || !编辑器) return

    正在flush = true
    let 本次提示过 = false
    try {
      while (待插.length > 0) {
        const text = 待插[0]
        if (!deps.insert(编辑器, text, INSERT_INPUT_TYPE)) {
          if (!本次提示过) {
            // key 的唯一出处是 controller 的 `VOICE_ERROR`（`LEARNINGS #002-06`）；
            // 文案翻译仍归组件（本层只认 key）。
            deps.toast(VOICE_ERROR.insertFailed)
            本次提示过 = true
          }
          // 该段失败 ⇒ 停在这里；它和后面的段都留在队里等下一次机会。
          break
        }
        待插.shift()
      }
    } finally {
      正在flush = false
    }
  }

  return {
    setEditor(el) {
      编辑器 = el
      flush()
    },
    enqueue(text) {
      if (!text) return
      待插.push(text)
      flush()
    },
    setComposing(composing) {
      组合中 = composing
      if (!composing) flush()
    },
    clear() {
      待插.length = 0
    },
    pending: () => 待插.length,
  }
}
