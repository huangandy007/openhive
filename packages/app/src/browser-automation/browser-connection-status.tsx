/**
 * 028 · 右栏提醒横带最右端的紧凑「浏览器连接」入口。
 *
 * - 绿点：已配对且在线（ready 且无诊断）；黄点：未接入/配对中/离线/诊断异常/状态读取失败；
 * - 点击展开小浮层：就绪显示已连接与后台运行提示；其余状态内嵌既有 `BrowserOnboardingCard`
 *   完成下载/配对/自检；状态读取失败显示固定诊断与重试；
 * - 状态轮询：就绪 15s 低频、其余 2s；瞬时失败指数退避重试，不永久停止；
 * - 从非就绪变为就绪时通过 `notify`（缺省 showToast）提示一次「本机浏览器已连接」；
 * - 点击外部或 Esc 关闭浮层；卸载时清定时器与事件（#005-03）。
 */

import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { showToast } from "@/utils/toast"
import {
  createBrowserApi,
  type BrowserApi,
  type BrowserOutcome,
  type BrowserPairingCode,
  type BrowserStatus,
} from "./browser-api"
import { BROWSER_CONNECTION_COPY } from "./copy"
import { BrowserOnboardingCard } from "./onboarding-card"

export interface BrowserConnectionStatusProps {
  readonly api?: BrowserApi
  readonly onDownload?: (pairing: BrowserPairingCode) => void | Promise<void>
  readonly pollIntervalMs?: number
  readonly readyPollIntervalMs?: number
  readonly now?: () => number
  readonly fetch?: typeof fetch
  readonly saveFile?: (blob: Blob, fileName: string) => void
  /** 测试注入；缺省用全局 showToast。 */
  readonly notify?: (message: string) => void
}

const 按钮样式 =
  "flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover"

export function BrowserConnectionStatus(props: BrowserConnectionStatusProps = {}): JSX.Element {
  let 默认api: BrowserApi | undefined
  const api = () => props.api ?? (默认api ??= createBrowserApi())
  const 基础轮询 = () => Math.max(1, props.pollIntervalMs ?? 2_000)
  const 就绪轮询 = () => Math.max(1, props.readyPollIntervalMs ?? 15_000)
  const 通知 = (message: string) => (props.notify ?? ((m: string) => void showToast(m)))(message)

  const [状态, set状态] = createSignal<BrowserStatus | undefined>(undefined)
  const [已尝试, set已尝试] = createSignal(false)
  const [轮询失败, set轮询失败] = createSignal(false)
  const [打开, set打开] = createSignal(false)
  let 连续失败 = 0
  let 已卸载 = false
  let 状态序号 = 0
  let 轮询定时: ReturnType<typeof setTimeout> | undefined
  let 根节点: HTMLDivElement | undefined

  const 停止轮询 = () => {
    if (轮询定时 !== undefined) {
      clearTimeout(轮询定时)
      轮询定时 = undefined
    }
  }

  const 健康 = () => {
    const 当前 = 状态()
    return !轮询失败() && 当前 !== undefined && 当前.enabled && 当前.state === "ready" && 当前.diagnostic === undefined
  }

  const 可见 = () => {
    const 当前 = 状态()
    if (当前 !== undefined && !当前.enabled) return false
    return 已尝试() || 当前 !== undefined
  }

  const 下一次延时 = () => {
    if (连续失败 > 0) return Math.min(基础轮询() * 2 ** Math.min(连续失败 - 1, 3), 15_000)
    if (健康()) return 就绪轮询()
    return 基础轮询()
  }

  const 安排轮询 = () => {
    if (已卸载 || 轮询定时 !== undefined) return
    const 当前 = 状态()
    if (当前 !== undefined && !当前.enabled) return
    轮询定时 = setTimeout(() => {
      轮询定时 = undefined
      void 刷新状态(false)
    }, 下一次延时())
  }

  async function 刷新状态(手动: boolean): Promise<void> {
    if (已卸载) return
    停止轮询()
    const 序号 = ++状态序号
    if (手动) {
      连续失败 = 0
    }
    let 回包: BrowserOutcome<BrowserStatus>
    try {
      回包 = await api().status(手动 ? { recheck: true } : undefined)
    } catch (error) {
      回包 = { kind: "failed", message: error instanceof Error ? error.message : String(error) }
    }
    if (已卸载 || 序号 !== 状态序号) return
    set已尝试(true)
    if (回包.kind !== "ok") {
      连续失败 += 1
      set轮询失败(true)
      安排轮询()
      return
    }
    const 前 = 状态()
    const 曾失败 = 轮询失败()
    set轮询失败(false)
    连续失败 = 0
    const 下一个 = 回包.value
    set状态(下一个)
    if (!下一个.enabled) {
      set打开(false)
      停止轮询()
      return
    }
    const 现健康 = 下一个.state === "ready" && 下一个.diagnostic === undefined
    const 前健康 = 前 !== undefined && 前.enabled && 前.state === "ready" && 前.diagnostic === undefined
    if (现健康 && !前健康 && ((前 !== undefined && 前.enabled) || 曾失败)) {
      通知(BROWSER_CONNECTION_COPY.toastConnected)
    }
    安排轮询()
  }

  onMount(() => {
    const 外界点击 = (事件: Event) => {
      if (!打开()) return
      const 目标 = 事件.target
      if (根节点 !== undefined && 目标 instanceof Node && 根节点.contains(目标)) return
      set打开(false)
    }
    const 按键 = (事件: KeyboardEvent) => {
      if (事件.key === "Escape") set打开(false)
    }
    document.addEventListener("pointerdown", 外界点击)
    window.addEventListener("keydown", 按键)
    onCleanup(() => {
      document.removeEventListener("pointerdown", 外界点击)
      window.removeEventListener("keydown", 按键)
    })
    void 刷新状态(false)
  })

  onCleanup(() => {
    已卸载 = true
    状态序号 += 1
    停止轮询()
  })

  const 终端名 = () => {
    const 当前 = 状态()
    if (当前 !== undefined && 当前.enabled && 当前.terminalName !== undefined && 当前.terminalName.trim() !== "") {
      return 当前.terminalName.trim()
    }
    return BROWSER_CONNECTION_COPY.defaultTerminalName
  }

  return (
    <Show when={可见()}>
      <div ref={根节点} data-slot="browser-connection" class="relative shrink-0">
        <button
          type="button"
          data-slot="browser-connection-trigger"
          data-state={健康() ? "ready" : "not-ready"}
          aria-expanded={打开()}
          class={按钮样式}
          title={健康() ? BROWSER_CONNECTION_COPY.readyTitle : BROWSER_CONNECTION_COPY.trigger.connect}
          onClick={() => set打开((v) => !v)}
        >
          <span
            data-slot="browser-connection-dot"
            data-color={健康() ? "green" : "yellow"}
            aria-hidden="true"
            class={
              健康()
                ? "inline-block h-2 w-2 rounded-full bg-[var(--v2-state-fg-success)]"
                : "inline-block h-2 w-2 rounded-full bg-[var(--v2-state-fg-warning)]"
            }
          />
          <span>{健康() ? BROWSER_CONNECTION_COPY.trigger.connected : BROWSER_CONNECTION_COPY.trigger.connect}</span>
        </button>

        <Show when={打开()}>
          <div
            data-slot="browser-connection-popover"
            role="dialog"
            aria-label={BROWSER_CONNECTION_COPY.trigger.connect}
            class="absolute right-0 top-full z-50 mt-1 w-[320px] max-w-[min(320px,calc(100vw-24px))] rounded-lg border border-v2-border-border-muted bg-v2-background-bg-base p-3 text-[12px] text-v2-text-text-base shadow-lg"
          >
            <Show when={轮询失败()}>
              <div class="flex flex-col gap-2">
                <p data-slot="browser-connection-diagnostic" role="alert" class="text-v2-state-fg-danger">
                  {BROWSER_CONNECTION_COPY.statusFailed}
                </p>
                <div>
                  <button
                    type="button"
                    data-slot="browser-connection-retry"
                    class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base"
                    onClick={() => void 刷新状态(true)}
                  >
                    {BROWSER_CONNECTION_COPY.retry}
                  </button>
                </div>
              </div>
            </Show>

            <Show when={!轮询失败() && 健康()}>
              <div data-slot="browser-connection-ready" class="flex flex-col gap-1.5">
                <div class="flex items-center gap-1.5 font-semibold text-v2-text-text-base">
                  <span class="inline-block h-2 w-2 rounded-full bg-[var(--v2-state-fg-success)]" aria-hidden="true" />
                  {BROWSER_CONNECTION_COPY.readyTitle}
                </div>
                <p class="text-v2-text-text-muted">{BROWSER_CONNECTION_COPY.terminalLabel(终端名())}</p>
                <p class="text-v2-text-text-muted">{BROWSER_CONNECTION_COPY.readyHint}</p>
                <div>
                  <button
                    type="button"
                    data-slot="browser-connection-check-again"
                    class="rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base"
                    onClick={() => void 刷新状态(true)}
                  >
                    {BROWSER_CONNECTION_COPY.checkAgain}
                  </button>
                </div>
              </div>
            </Show>

            <Show when={!轮询失败() && !健康()}>
              <BrowserOnboardingCard
                api={api()}
                onDownload={props.onDownload}
                pollIntervalMs={props.pollIntervalMs}
                readyPollIntervalMs={props.readyPollIntervalMs}
                now={props.now}
                fetch={props.fetch}
                saveFile={props.saveFile}
              />
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  )
}
