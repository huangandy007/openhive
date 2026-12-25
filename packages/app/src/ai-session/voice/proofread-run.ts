/**
 * 语音收尾后的校对编排（025 扩展，2026-12-13）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 语音转写。
 *
 * ## 只在一处触发
 *
 * 语音会话从 `finalizing` 收尾到 `idle`（`session.closed`）时调一次 `start()`。
 * 此时本轮 final 已按顺序插入编辑器，原文 = 本轮 final 的拼接。
 *
 * ## 前置不满足就**一次模型都不调**
 *
 * 没编辑器 / 定稿还在插入队列里 / 没有原文 / 没有模型 / 原文在编辑器里不唯一——
 * 这五种情况替换注定做不成，调模型既花钱又让用户白等。全部静默跳过（不显示相位）。
 *
 * ## 调过模型之后，一切失败都只影响「改不改」，不影响「有没有字」
 *
 * - 请求失败 ⇒ `failed`（界面：「校对未完成，已保留原文」）；
 * - 模型认为无需改动 ⇒ `skipped`；
 * - 用户在校对期间打了字 / 替换失败 ⇒ `skipped`（原文保留）；
 * - `cancel()` 之后在途结果**不再落相位**，也不替换——切会话、取消、卸载都走它。
 *
 * 相位词表只有四个值；`setPhase(undefined)` 表示「清掉状态带」。
 */

import type { ProofreadApi } from "@/voice/proofread-api"
import type { ProofreadPhase } from "@/voice/types"
import { 含唯一片段 } from "./proofread-replace"

export type { ProofreadPhase }

export interface ProofreadRunDeps {
  readonly editor: () => HTMLElement | undefined
  /** 本轮语音定稿拼接（按插入顺序、无分隔）。 */
  readonly raw: () => string
  /** 插入队列里还有几段没落地。 */
  readonly pending: () => number
  readonly model: () => { readonly providerID: string; readonly modelID: string } | undefined
  readonly api: ProofreadApi
  readonly replace: (input: {
    readonly root: HTMLElement
    readonly snapshot: string
    readonly raw: string
    readonly corrected: string
  }) => boolean
  readonly setPhase: (phase: ProofreadPhase | undefined) => void
}

export interface ProofreadRun {
  start(): Promise<void>
  cancel(): void
}

export function createProofreadRun(deps: ProofreadRunDeps): ProofreadRun {
  let 代次 = 0
  let 在途 = false

  return {
    async start() {
      if (在途) return

      const 编辑器 = deps.editor()
      if (编辑器 === undefined) return
      if (deps.pending() > 0) return
      const raw = deps.raw()
      if (raw.trim() === "") return
      const 模型 = deps.model()
      if (模型 === undefined) return
      const snapshot = 编辑器.textContent ?? ""
      if (!含唯一片段(snapshot, raw)) return

      const 本次 = ++代次
      在途 = true
      deps.setPhase("checking")

      let 结果
      try {
        结果 = await deps.api.proofread({ text: raw, providerID: 模型.providerID, modelID: 模型.modelID })
      } catch {
        结果 = { kind: "failed" as const }
      }

      // cancel / 换会话之后，旧结果不许再碰界面与编辑器。
      if (本次 !== 代次) return
      在途 = false

      if (结果.kind === "failed") {
        deps.setPhase("failed")
        return
      }
      if (!结果.corrected) {
        deps.setPhase("skipped")
        return
      }
      const 替换了 = deps.replace({ root: 编辑器, snapshot, raw, corrected: 结果.text })
      deps.setPhase(替换了 ? "corrected" : "skipped")
    },

    cancel() {
      代次++
      在途 = false
      deps.setPhase(undefined)
    },
  }
}
