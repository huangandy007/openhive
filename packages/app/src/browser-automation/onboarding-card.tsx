/**
 * 028 · 右栏「连接本机浏览器」接入引导卡（T008 / US1 / FR-001/002/003/024）。
 *
 * 状态机完全由服务端 `GET /status` 驱动（data-model §6.1），前端只渲染：
 * - `enabled:false`（含部署合规门关闭）不渲染；`ready` 隐藏（FR-003：已在线且已配对跳过下载）；
 * - `unpaired` → 点「下载本机助手」生成配对码并交给下载回调 → `pairing` 展示配对码与运行/配对步骤；
 * - `offline`（已绑定但未在线）→ 离线诊断，可重新下载配对或点「检查」；
 * - 任何失败（取码 / 下载校验 / 检查 / 配对超时 / 浏览器未安装或被占用）显示固定诊断与「重试」。
 *
 * 生命周期：轮询只在卡片可见且未就绪时进行；卸载时清定时器并作废迟到回包（`LEARNINGS #005-03`）。
 * 注入缝：`api`、`onDownload`、`pollIntervalMs`、`now` 全部可注入，组件测试不触真实网络。
 */

import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import {
  createBrowserApi,
  type BrowserApi,
  type BrowserOutcome,
  type BrowserPairingCode,
  type BrowserStatus,
} from "./browser-api"
import { BROWSER_COPY } from "./copy"

export type BrowserOnboardingCardProps = {
  /** 测试替身缝；生产默认用 `createBrowserApi()`。 */
  readonly api?: BrowserApi
  /** 「下载本机助手」触发后交给调用方落盘；省略时用同源下载链接。 */
  readonly onDownload?: (pairing: BrowserPairingCode) => void | Promise<void>
  /** 状态轮询间隔（毫秒）；省略 5 秒。 */
  readonly pollIntervalMs?: number
  /** 就绪（卡片隐藏）后的低频状态轮询间隔（毫秒）；省略 15 秒，用于及时发现桥离线。 */
  readonly readyPollIntervalMs?: number
  /** 当前时间（毫秒）；测试注入以控制配对超时。 */
  readonly now?: () => number
  /** 测试注入的 fetch（生产默认全局 fetch），用于验证默认下载校验路径。 */
  readonly fetch?: typeof fetch
  /** 测试注入的落盘回调（默认走 ObjectURL + `<a download>`）。 */
  readonly saveFile?: (blob: Blob, filename: string) => void
}

type 诊断键 = keyof typeof BROWSER_COPY.diagnostics
type 失败 = {
  readonly diagnostic: 诊断键
  readonly retry: "download" | "check"
}
type 视图 = "unpaired" | "pairing" | "offline" | "failed"

const 按钮样式 =
  "rounded-md border border-[var(--v2-border-border-muted)] bg-v2-background-bg-base px-2.5 py-1 text-[12px] text-v2-text-text-base disabled:opacity-50"

const 诊断来自代码 = (code: string | undefined): 诊断键 | undefined => {
  if (code === "browser_unavailable" || code === "browser_not_found") return "browserUnavailable"
  if (code === "browser_busy") return "browserBusy"
  if (code === "pairing_timeout") return "pairingTimeout"
  if (code === "download_verify_failed") return "downloadVerifyFailed"
  if (code === "download_failed" || code === "binary_unavailable" || code === "unauthenticated") return "downloadRequestFailed"
  return undefined
}

const 错误代码 = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

export type BrowserDownloadErrorCode =
  | "download_verify_failed"
  | "download_failed"
  | "binary_unavailable"
  | "unauthenticated"

export class BrowserDownloadError extends Error {
  readonly code: BrowserDownloadErrorCode
  constructor(code: BrowserDownloadErrorCode, message: string) {
    super(message)
    this.name = "BrowserDownloadError"
    this.code = code
  }
}

export interface DownloadBridgeOptions {
  readonly fetch?: typeof fetch
  readonly saveFile?: (blob: Blob, filename: string) => void
}

function filenameFromDisposition(header: string | null): string {
  if (header === null) return "openhive-browser-bridge.exe"
  const match = /filename\*?=(?:UTF-8''|")?([^";]+)"?/i.exec(header)
  const name = match?.[1]?.trim()
  return name !== undefined && name !== "" ? name : "openhive-browser-bridge.exe"
}

function defaultSaveBlob(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new BrowserDownloadError("download_verify_failed", "浏览器环境不支持保存文件")
  }
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement("a")
    link.href = url
    link.download = filename
    link.style.display = "none"
    document.body.append(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * FR-002 默认下载校验路径（生产由卡片调用，测试注入 fetch/saveFile）：
 * 先 `fetch(downloadUrl)` 校验 `response.ok` + `application/octet-stream` + 非空 blob，再触发保存；
 * 任何一步失败抛出带固定 code 的 `BrowserDownloadError`，卡片映射为固定诊断与「重试」。
 */
export async function downloadBridgeBinary(
  pairing: BrowserPairingCode,
  options: DownloadBridgeOptions = {},
): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  let response: Response
  try {
    response = await fetchImpl(pairing.downloadUrl)
  } catch {
    throw new BrowserDownloadError("download_failed", "下载本机助手失败")
  }
  if (!response.ok) {
    let bodyCode: string | undefined
    try {
      const body: unknown = await response.json()
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const code = (body as { code?: unknown }).code
        if (typeof code === "string" && code !== "") bodyCode = code
      }
    } catch {
      bodyCode = undefined
    }
    if (response.status === 401) {
      throw new BrowserDownloadError("unauthenticated", "登录状态已失效")
    }
    if (bodyCode === "binary_unavailable") {
      throw new BrowserDownloadError("binary_unavailable", "服务端未配置本机助手程序")
    }
    throw new BrowserDownloadError("download_failed", "下载本机助手失败")
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  if (!contentType.startsWith("application/octet-stream")) {
    throw new BrowserDownloadError("download_verify_failed", "下载内容类型不正确")
  }
  let blob: Blob
  try {
    blob = await response.blob()
  } catch {
    throw new BrowserDownloadError("download_verify_failed", "读取下载内容失败")
  }
  if (blob.size <= 0) {
    throw new BrowserDownloadError("download_verify_failed", "下载内容为空")
  }
  const filename = filenameFromDisposition(response.headers.get("content-disposition"))
  try {
    ;(options.saveFile ?? defaultSaveBlob)(blob, filename)
  } catch (error) {
    if (error instanceof BrowserDownloadError) throw error
    throw new BrowserDownloadError("download_verify_failed", "保存下载文件失败")
  }
}

export function BrowserOnboardingCard(props: BrowserOnboardingCardProps = {}): JSX.Element {
  let 默认api: BrowserApi | undefined
  const api = () => props.api ?? (默认api ??= createBrowserApi())
  const 轮询间隔 = () => Math.max(1, props.pollIntervalMs ?? 5_000)
  const 就绪轮询间隔 = () => Math.max(1, props.readyPollIntervalMs ?? 15_000)
  const 当前时间 = () => (props.now ?? Date.now)()

  const [状态, set状态] = createSignal<BrowserStatus | undefined>(undefined)
  const [配对, set配对] = createSignal<BrowserPairingCode | undefined>(undefined)
  const [失败, set失败] = createSignal<失败 | undefined>(undefined)
  const [检查中, set检查中] = createSignal(false)
  const [下载中, set下载中] = createSignal(false)

  let 已卸载 = false
  let 状态序号 = 0
  let 连续失败 = 0
  let 轮询定时: ReturnType<typeof setTimeout> | undefined
  let 超时定时: ReturnType<typeof setTimeout> | undefined

  /** 配对中（本地已生成配对码，或服务端 state=pairing）用更短间隔，尽快自动切到就绪。 */
  const 配对轮询间隔 = () => Math.min(轮询间隔(), 2_000)

  const 下次轮询延时 = () => {
    if (连续失败 > 0) return Math.min(轮询间隔() * 2 ** Math.min(连续失败 - 1, 3), 30_000)
    const 当前 = 状态()
    if (当前 !== undefined && 当前.enabled && 当前.state === "ready" && 当前.diagnostic === undefined) {
      return 就绪轮询间隔()
    }
    if (当前 !== undefined && 当前.enabled && 当前.state === "pairing") return 配对轮询间隔()
    if (配对() !== undefined) return 配对轮询间隔()
    return 轮询间隔()
  }

  const 停止轮询 = () => {
    if (轮询定时 !== undefined) {
      clearTimeout(轮询定时)
      轮询定时 = undefined
    }
  }

  const 清除超时 = () => {
    if (超时定时 !== undefined) {
      clearTimeout(超时定时)
      超时定时 = undefined
    }
  }

  onCleanup(() => {
    已卸载 = true
    状态序号 += 1
    停止轮询()
    清除超时()
  })

  /** 唯一可见判据：功能关闭（含合规门）或已就绪且无诊断 ⇒ 隐藏。 */
  const 可见状态 = (): Extract<BrowserStatus, { enabled: true }> | undefined => {
    const 当前 = 状态()
    if (当前 === undefined || !当前.enabled) return undefined
    if (当前.state === "ready" && 当前.diagnostic === undefined) return undefined
    return 当前
  }

  const 隐藏 = () => 状态() !== undefined && 可见状态() === undefined

  const 视图 = (): 视图 | undefined => {
    if (隐藏()) return undefined
    if (失败() !== undefined) return "failed"
    if (配对() !== undefined) return "pairing"
    const 当前 = 可见状态()
    if (当前 === undefined) return undefined
    if (当前.state === "unpaired") return "unpaired"
    if (当前.state === "pairing") return "pairing"
    if (当前.state === "ready" && 当前.diagnostic !== undefined) return "offline"
    return "offline"
  }

  const 状态徽标 = () => {
    const 当前视图 = 视图()
    if (当前视图 === "failed") return BROWSER_COPY.stateBadge.failed
    if (当前视图 === "pairing") return BROWSER_COPY.stateBadge.pairing
    if (当前视图 === "offline") return BROWSER_COPY.stateBadge.offline
    return BROWSER_COPY.stateBadge.unpaired
  }

  const 当前步骤 = () => {
    const 当前视图 = 视图()
    if (当前视图 === "pairing" || 当前视图 === "offline") return 2
    if (当前视图 === "failed") return 失败()?.retry === "download" ? 1 : 3
    return 0
  }

  const 提示 = () => {
    const 当前视图 = 视图()
    if (当前视图 === "pairing") {
      return 配对() !== undefined ? BROWSER_COPY.hints.pairing : BROWSER_COPY.hints.pairingNoCode
    }
    if (当前视图 === "offline") {
      const 当前 = 状态()
      const 终端名 = 当前 !== undefined && 当前.enabled ? 当前.terminalName : undefined
      return BROWSER_COPY.hints.offline(终端名)
    }
    return BROWSER_COPY.hints.unpaired
  }

  function 安排轮询() {
    if (已卸载 || 轮询定时 !== undefined) return
    const 当前 = 状态()
    if (当前 !== undefined && !当前.enabled) return
    // 初始状态未拿到（例如首查瞬时失败）但有本地配对或失败退避时仍要继续轮询。
    if (当前 === undefined && 配对() === undefined && 连续失败 === 0) return
    轮询定时 = setTimeout(() => {
      轮询定时 = undefined
      void 刷新状态(false)
    }, 下次轮询延时())
  }

  const 应用状态 = (下一个: BrowserStatus) => {
    const 当前配对 = 配对()
    set状态(下一个)
    if (!下一个.enabled) {
      set失败(undefined)
      set配对(undefined)
      清除超时()
      停止轮询()
      return
    }
    // 服务端状态优先于本地配对信号：offline/unpaired（以及无诊断的就绪）清掉本地配对码与超时。
    const 清本地配对 =
      下一个.state === "unpaired" ||
      下一个.state === "offline" ||
      (下一个.state === "ready" && 下一个.diagnostic === undefined)
    if (清本地配对) {
      set配对(undefined)
      清除超时()
    }
    if (下一个.state === "ready") {
      if (下一个.diagnostic !== undefined) {
        const 映射 = 诊断来自代码(下一个.diagnostic)
        if (映射 !== undefined) set失败({ diagnostic: 映射, retry: "check" })
        安排轮询()
        return
      }
      set失败(undefined)
      set配对(undefined)
      清除超时()
      安排轮询()
      return
    }
    const 诊断映射 = 下一个.diagnostic === undefined ? undefined : 诊断来自代码(下一个.diagnostic)
    if (诊断映射 !== undefined) {
      set失败({ diagnostic: 诊断映射, retry: "check" })
    } else {
      const 当前失败 = 失败()
      if (当前失败 !== undefined && 当前失败.retry === "check") set失败(undefined)
    }
    if (下一个.state === "pairing" && 当前配对 !== undefined && 当前时间() >= 当前配对.expiresAt * 1000) {
      const 未处理失败 = 失败()
      if (未处理失败 === undefined || 未处理失败.diagnostic === "pairingTimeout") {
        set失败({ diagnostic: "pairingTimeout", retry: "download" })
      }
      清除超时()
    }
    安排轮询()
  }

  async function 刷新状态(手动: boolean): Promise<void> {
    if (已卸载) return
    停止轮询()
    const 序号 = ++状态序号
    if (手动) set检查中(true)
    let 回包: BrowserOutcome<BrowserStatus>
    try {
      回包 = await api().status(手动 ? { recheck: true } : undefined)
    } catch (error) {
      回包 = { kind: "failed", message: error instanceof Error ? error.message : String(error) }
    }
    if (已卸载 || 序号 !== 状态序号) return
    if (手动) set检查中(false)
    if (回包.kind !== "ok") {
      const 映射 = 回包.kind === "rejected" ? 诊断来自代码(回包.code) : undefined
      const 诊断 = 映射 ?? (状态() === undefined ? "statusFailed" : "checkFailed")
      连续失败 += 1
      set失败({ diagnostic: 诊断, retry: "check" })
      安排轮询()
      return
    }
    连续失败 = 0
    应用状态(回包.value)
  }

  const 安排超时 = (当前配对: BrowserPairingCode) => {
    清除超时()
    if (已卸载) return
    const 剩余 = 当前配对.expiresAt * 1000 - 当前时间()
    if (剩余 <= 0) {
      set失败({ diagnostic: "pairingTimeout", retry: "download" })
      return
    }
    超时定时 = setTimeout(() => {
      超时定时 = undefined
      if (已卸载) return
      if (隐藏()) return
      if (配对()?.code !== 当前配对.code) return
      set失败({ diagnostic: "pairingTimeout", retry: "download" })
    }, Math.min(剩余, 2_147_483_647))
  }

  async function 开始下载(): Promise<void> {
    if (已卸载 || 下载中() || 检查中()) return
    停止轮询()
    set下载中(true)
    set失败(undefined)
    let 回包: BrowserOutcome<BrowserPairingCode>
    try {
      回包 = await api().createPairingCode()
    } catch (error) {
      回包 = { kind: "failed", message: error instanceof Error ? error.message : String(error) }
    }
    if (已卸载) return
    if (回包.kind !== "ok") {
      set下载中(false)
      const 映射 = 回包.kind === "rejected" ? 诊断来自代码(回包.code) : undefined
      set失败({ diagnostic: 映射 ?? "downloadRequestFailed", retry: "download" })
      return
    }
    const 新配对 = 回包.value
    set配对(新配对)
    安排超时(新配对)
    try {
      await (
        props.onDownload ??
        ((当前配对: BrowserPairingCode) =>
          downloadBridgeBinary(当前配对, {
            ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
            ...(props.saveFile === undefined ? {} : { saveFile: props.saveFile }),
          }))
      )(新配对)
    } catch (error) {
      if (已卸载) return
      清除超时()
      set下载中(false)
      const 映射 = 诊断来自代码(错误代码(error))
      set失败({ diagnostic: 映射 ?? "downloadVerifyFailed", retry: "download" })
      return
    }
    if (已卸载) return
    set下载中(false)
    安排轮询()
  }

  const 立即检查 = () => {
    if (已卸载 || 检查中() || 下载中()) return
    void 刷新状态(true)
  }

  const 重试 = () => {
    const 当前失败 = 失败()
    if (已卸载 || 当前失败 === undefined) return
    if (当前失败.retry === "download") void 开始下载()
    else void 刷新状态(true)
  }

  onMount(() => {
    void 刷新状态(false)
  })

  return (
    <Show when={视图()}>
      {(当前视图) => (
        <section
          data-slot="browser-onboarding-card"
          data-state={当前视图()}
          class="mx-3 my-2 flex shrink-0 flex-col gap-2 rounded-lg border border-l-2 border-[var(--v2-border-border-muted)] border-l-[var(--v2-brand-gold)] bg-v2-background-bg-base p-3 text-[12px] text-v2-text-text-base"
        >
          <header class="flex flex-wrap items-center gap-2">
            <h3
              data-slot="browser-onboarding-title"
              class="text-[13px] font-semibold text-[var(--v2-brand-gold-deep)]"
            >
              {BROWSER_COPY.title}
            </h3>
            <span
              data-slot="browser-onboarding-state"
              class="rounded-[4px] bg-v2-background-bg-layer-02 px-1.5 py-0.5 text-[11px] text-v2-text-text-muted"
            >
              {状态徽标()}
            </span>
          </header>

          <ol
            data-slot="browser-onboarding-steps"
            class="flex flex-wrap items-center gap-1 text-[11px] text-v2-text-text-muted"
          >
            <For each={BROWSER_COPY.steps}>
              {(步骤, 序号) => (
                <>
                  <li
                    data-slot="browser-onboarding-step"
                    data-step={步骤}
                    data-active={序号() === 当前步骤() ? "true" : "false"}
                    class={
                      序号() === 当前步骤()
                        ? "font-semibold text-[var(--v2-brand-gold-deep)]"
                        : "text-v2-text-text-muted"
                    }
                  >
                    {步骤}
                  </li>
                  <Show when={序号() < BROWSER_COPY.steps.length - 1}>
                    <li aria-hidden="true" class="text-v2-text-text-muted">
                      →
                    </li>
                  </Show>
                </>
              )}
            </For>
          </ol>

          <Show when={当前视图() === "pairing" ? 配对() : undefined}>
            {(当前配对) => (
              <p
                data-slot="browser-onboarding-code"
                class="self-start rounded-md bg-v2-background-bg-layer-02 px-2 py-1 font-mono text-[13px] font-semibold tracking-wider text-[var(--v2-brand-gold-deep)]"
              >
                {BROWSER_COPY.pairingCodeLabel(当前配对().code)}
              </p>
            )}
          </Show>

          <Show
            when={失败()}
            fallback={
              <p data-slot="browser-onboarding-hint" class="text-v2-text-text-muted">
                {提示()}
              </p>
            }
          >
            {(当前失败) => (
              <p data-slot="browser-onboarding-diagnostic" role="alert" class="text-v2-state-fg-danger">
                {BROWSER_COPY.diagnostics[当前失败().diagnostic]}
              </p>
            )}
          </Show>

          <div class="flex flex-wrap items-center gap-2">
            <Show when={当前视图() !== "failed"}>
              <button
                type="button"
                data-slot="browser-onboarding-download"
                class={按钮样式}
                disabled={下载中() || 检查中()}
                onClick={() => void 开始下载()}
              >
                {BROWSER_COPY.actions.download}
              </button>
              <button
                type="button"
                data-slot="browser-onboarding-check"
                class={按钮样式}
                disabled={检查中() || 下载中()}
                onClick={立即检查}
              >
                {BROWSER_COPY.actions.check}
              </button>
            </Show>
            <Show when={失败()}>
              <button
                type="button"
                data-slot="browser-onboarding-retry"
                class={按钮样式}
                disabled={检查中() || 下载中()}
                onClick={重试}
              >
                {BROWSER_COPY.actions.retry}
              </button>
            </Show>
            <Show when={下载中()}>
              <span data-slot="browser-onboarding-busy" class="text-[11px] text-v2-text-text-muted">
                {BROWSER_COPY.hints.downloading}
              </span>
            </Show>
            <Show when={检查中()}>
              <span data-slot="browser-onboarding-busy" class="text-[11px] text-v2-text-text-muted">
                {BROWSER_COPY.hints.checking}
              </span>
            </Show>
          </div>
        </section>
      )}
    </Show>
  )
}
