/**
 * 025 语音转写 · US1 假麦克风全流程（真 Chromium ＋ 假 WS 后端）。
 *
 * ## 这一层补的是什么
 *
 * T001–T009 的组件测试跑在 happy-dom 上：没有布局、没有 `execCommand` 的真实分支、也没有
 * 真的 `AudioWorklet`。本 spec 用**真 Chromium ＋ 假麦克风参数**把产品路径整条跑一遍：
 *
 * - 真 `getUserMedia`（`--use-fake-*-for-media-stream`）与真 `AudioContext`；
 * - `page.routeWebSocket` 假 WS 后端回放 `partial` / `final` / 关闭码，不发真音频；
 * - `/openhive/auth/me` 假身份回放（`features.voice` 决定按钮出现与否，FR-036）。
 *
 * 判据逐条对应 `docs/superpowers/specs/025-voice-transcription/quickstart.md` §2 的场景 1–6。
 * 几何只做粗检（预览带 40px，±1）；「消息区 ≥70px / 输入框上沿三者相等」归 T017。
 *
 * ## 明确不在本 spec 里的两件事
 *
 * 1. **关闭码 4429 → `voice.error.busy` / idle 已落地**（T015）：`controller.ts` 的
 *    `closeOutcome` 负责显式关闭码；握手期（connecting）拿不到 HTTP 状态时同样按 busy/idle
 *    兜底（FR-032）。本 spec 场景 6a 按此断言。
 * 2. **1006 不能出现在关闭帧里**（WebSocket 规范保留码）。这里用 Playwright 的
 *    `WebSocketRoute.close()` 模拟「服务端异常断开」；client 的 `onclose` 不按码分支，
 *    因此与 1006 走同一支（network）。报告里如实记这笔。
 *
 * ## LEARNINGS
 *
 * - `#006-31`：红先分真假——每条断言前先用夹具证据（WS 收到的帧 / 收到的文本）证明场景真发生了，
 *   不让「冷启动窗里的宽松断言」冒充通过。
 * - `#013-12`：DOM「不存在」用 `toHaveCount(0)` / 布尔比较，不用 `toBeNull()`。
 * - `#005-32`：几何（40px）只在真浏览器量；happy-dom 的零矩形不参与。
 */

import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { dict as zh } from "../../src/i18n/zh"
import { mockOpenCodeServer } from "../utils/mock-server"

declare global {
  interface Window {
    /** 场景 2 的输入事件计数器（只在页面内活，用于证明「预览不碰输入框」）。 */
    __voiceInputCount?: { 次数: number }
  }
}

const directory = "C:/OpenHive/VoiceE2E"
const projectID = "proj_voice_e2e"
const sessionID = "ses_voice_e2e"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

/** 会话面板（右栏）。语音 UI 全在它里面；中栏可能有另一份输入框，所以所有定位都先收进这里。 */
const 面板 = (page: Page) => page.locator('[data-component="session-panel"]')

/** 右栏输入框的 contenteditable。`data-component="prompt-input"` 是原生件的稳定记号。 */
const 编辑器 = (page: Page) => 面板(page).locator('[data-component="prompt-input"]')

interface 假后端 {
  /** 页面侧 WebSocket 连上后 resolve；用于在测试里主动发事件 / 关闭。 */
  连接: Promise<WebSocketRoute>
  /** 客户端上行文本帧。 */
  文本帧: string[]
  /** 客户端上行二进制帧的字节长度（每个元素是一帧，用来钉住「真的有音频上行」）。 */
  二进制帧长度: number[]
  /** 页面主动关闭或服务端关闭都会置真。 */
  关闭: { 已关闭: boolean; 关闭码?: number }
}

/**
 * 挂一个假 STT 后端。
 *
 * `onText` 在客户端每发来一个**文本**帧时调用；二进制音频帧只记字节长度，
 * 用来证明录音真的把 1280B 的 40ms 帧发上了 WS（而不是只进了录音态）。
 * 场景 4 用它「收到 input_done 才回 final + session.closed」，把假后端的反应钉在协议上，
 * 而不是靠墙钟等。
 */
async function 挂假语音后端(page: Page, options: { onText?: (message: string, ws: WebSocketRoute) => void } = {}): Promise<假后端> {
  const 文本帧: string[] = []
  const 二进制帧长度: number[] = []
  const 关闭: 假后端["关闭"] = { 已关闭: false }
  let 接上!: (ws: WebSocketRoute) => void
  const 连接 = new Promise<WebSocketRoute>((resolve) => (接上 = resolve))

  await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
    ws.onMessage((message) => {
      // 上行音频是 ArrayBuffer → Playwright 给 Buffer；文本帧入文本列表，二进制帧只记长度。
      if (typeof message !== "string") {
        二进制帧长度.push(message.byteLength)
        return
      }
      文本帧.push(message)
      options.onText?.(message, ws)
    })
    ws.onClose((code) => {
      关闭.已关闭 = true
      关闭.关闭码 = code
    })
    接上(ws)
  })

  return { 连接, 文本帧, 二进制帧长度, 关闭 }
}

/**
 * 准备一个「已登录 ＋ 右栏会话可见」的页面。
 *
 * 身份 mock 必须**后注册**（Playwright 路由后注册先匹配）：`mockOpenCodeServer` 对
 * `/openhive/*` 走 `route.fallback()`，这条才盖得住它。形状逐字来自 quickstart §2。
 * 关闭态把 `features.voice` 置 `false`（FR-036）。
 */
async function 准备页面(page: Page, options: { voice: boolean }) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "voice-e2e",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: { test: { id: "test", name: "Test", limit: { context: 200_000 } } },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "test" },
    },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID,
        directory,
        title: "语音验收会话",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })

  await page.route("**/openhive/auth/me", (route) =>
    route.fulfill({
      json: {
        id: "user-1",
        policeNo: "000001",
        name: "测试民警",
        isAdmin: false,
        mustChangePw: false,
        governance: [],
        features: { voice: options.voice },
      },
    }),
  )

  await page.addInitScript(
    ({ directory, server }) => {
      localStorage.setItem(
        "settings.v3",
        // `shouldDisplayTabsToast: false`：布局右上角的「标签页功能介绍」浮层是
        // `fixed bottom-5 end-5 z-50`，会盖住右栏输入框，真实点击被它拦截（实测）。
        // 它只是新功能引导，不属于 025 的验收面，钉死关闭。
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
      )
      // 界面文案是中文（产品面向民警）；不钉死会吃 headless 的 en-US。
      localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: "zh" }))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: "ses_voice_e2e" }]),
      )
    },
    { directory, server },
  )

  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expect(面板(page)).toBeVisible({ timeout: 30_000 })
}

/** 点麦克风开始录音，并等预览带出现（＝ WS 已 open、controller 进入 recording）。 */
async function 开始录音(page: Page) {
  await 面板(page).getByRole("button", { name: zh["voice.button.label"] }).click()
  await expect(面板(page).locator('[data-slot="voice-preview-strip"]')).toBeVisible()
}

/** 该会话输入框发生过的 `input` 事件次数（证明「预览不碰输入框」这类性质）。 */
async function 挂输入计数器(page: Page) {
  await 编辑器(page).evaluate((element) => {
    const 计数 = { 次数: 0 }
    window.__voiceInputCount = 计数
    element.addEventListener("input", () => {
      计数.次数 += 1
    })
  })
}
async function 输入次数(page: Page) {
  return page.evaluate(() => window.__voiceInputCount?.次数 ?? -1)
}

test.describe("025 语音 · 假麦克风全流程", () => {
  test("关闭态（FR-036）：features.voice=false ⇒ 麦克风按钮不渲染", async ({ page }) => {
    await 准备页面(page, { voice: false })
    // 先立「面板真的挂上了」这个前提，避免「元素还没渲染」冒充「按开关正确隐藏」。
    await expect(编辑器(page)).toBeVisible()
    await expect(面板(page).getByRole("button", { name: zh["voice.button.label"] })).toHaveCount(0)
  })

  test("[FR-001][FR-005] 场景 1：点麦克风 ⇒ 预览带出现（40px）、替换 session-tools、按钮进入录音态", async ({ page }) => {
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })

    const 按钮 = 面板(page).getByRole("button", { name: zh["voice.button.label"] })
    await expect(按钮).toBeVisible()
    await expect(按钮).toHaveAttribute("aria-pressed", "false")

    await 开始录音(page)

    // 真音频上行：假麦克风出流后，worklet 每 40ms 发一帧 1280B PCM16；没有这条断言，
    // 「录音态」可能只是 UI 进去了而采集链路是断的（评审 I-1）。
    await expect.poll(() => 后端.二进制帧长度[0], { timeout: 15_000 }).toBe(1280)

    const 预览带 = 面板(page).locator('[data-slot="voice-preview-strip"]')
    await expect(预览带).toHaveCount(1)
    await expect(面板(page).locator('[data-slot="session-tools"]')).toHaveCount(0)
    await expect(面板(page).getByRole("button", { name: zh["voice.button.stop"] })).toHaveAttribute("aria-pressed", "true")

    // 粗检：预览带 40px（39–41 容差）。其余几何（消息区 / 输入框上沿）归 T017。
    const 盒 = await 预览带.boundingBox()
    expect(盒).not.toBeNull()
    expect(Math.round(盒!.height)).toBeGreaterThanOrEqual(39)
    expect(Math.round(盒!.height)).toBeLessThanOrEqual(41)

    // 夹具证据（#006-31）：预览带出现必须伴随真的 WS 连上，否则可能只是按钮被点了。
    // 预览带只在 WS `onopen` 之后才进入 recording ⇒ 连接一定已建立，await 不会挂。
    const ws = await 后端.连接
    expect(ws.url()).toContain("/stt/ws/transcribe")
    expect(ws.url()).toContain("model=paraformer-zh-streaming")
  })

  test("[FR-008] 场景 2：三个 partial ⇒ 预览带 = stable+volatile；输入框内容与撤销栈不变", async ({ page }) => {
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })
    await 挂输入计数器(page)
    await 开始录音(page)

    const ws = await 后端.连接
    ws.send(JSON.stringify({ type: "partial", stable_text: "今天", volatile_text: "我们", seq: 1 }))
    ws.send(JSON.stringify({ type: "partial", stable_text: "今天天气", volatile_text: "不错", seq: 2 }))
    ws.send(JSON.stringify({ type: "partial", stable_text: "今天天气很好", volatile_text: "我们去", seq: 3 }))

    await expect(面板(page).locator('[data-slot="voice-preview-stable"]')).toHaveText("今天天气很好")
    await expect(面板(page).locator('[data-slot="voice-preview-volatile"]')).toHaveText("我们去")
    await expect(面板(page).locator('[data-slot="voice-preview-text"]')).toHaveText("今天天气很好我们去")

    // 预览只走预览带：输入框既没内容、也没收到 input 事件（撤销栈因此没被动过）。
    await expect(编辑器(page)).toHaveText("")
    expect(await 输入次数(page)).toBe(0)
  })

  test("[FR-010][FR-011] 场景 3a：两段 final 按序插入当前光标处（光标在中间）；焦点回输入框；不自动发送", async ({ page }) => {
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })

    const 输入框 = 编辑器(page)
    await 输入框.click()
    await page.keyboard.type("前缀")
    await expect(输入框).toHaveText("前缀")
    // 评审 Minor #2：把光标放到「前|缀」之间，证明插入用**当前选区**而不是追加到末尾。
    await page.keyboard.press("ArrowLeft")

    // 页面上不应因为语音插入而产生任何提交请求（FR-010：不自动发送）。
    const 提交请求: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/message")) 提交请求.push(request.url())
    })

    await 开始录音(page)
    const ws = await 后端.连接
    ws.send(JSON.stringify({ type: "final", text: "第一段" }))
    await expect(输入框).toHaveText("前第一段缀")
    ws.send(JSON.stringify({ type: "final", text: "第二段" }))
    await expect(输入框).toHaveText("前第一段第二段缀")

    // FR-011：不补标点 / 空格，逐字相等；FR-010：不自动发送、插入后焦点回输入框。
    await expect(输入框).toBeFocused()
    expect(提交请求).toEqual([])
  })

  test("场景 3b：FR-010 撤销边界 —— 每段 final 各自一步可撤销（背靠背插入不合并）", async ({ page }) => {
    // T019：背靠背 `execCommand("insertText")` 会落进 Chromium 同一个 typing 撤销组，
    // 一次 Ctrl+z 删掉两段。helper 在每次成功后打断撤销合并（`insert.ts`）。
    //
    // 2026-12-13 浏览器内探针对照：两段 final 背靠背插入后，第一次 Ctrl+z 曾删掉**两段**
    // （实得「前缀」）；把两次插入拉开 1.5s，才会得到两次独立的撤销。根因在插入 helper /
    // 队列，不在 e2e。
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })

    const 输入框 = 编辑器(page)
    await 输入框.click()
    await page.keyboard.type("前缀")
    await expect(输入框).toHaveText("前缀")

    await 开始录音(page)
    const ws = await 后端.连接
    // 两段 final 必须**背靠背**发送：中间夹 `await expect(...)` 会让 Chromium 的 typing
    // 合并窗口自然过期，撤销边界即使被删掉用例也仍 green（终审实测 #005-47 假绿）。
    // 断言统一放到两段都插入后，一次性验「一次 Ctrl+z 只删最后一段」。
    ws.send(JSON.stringify({ type: "final", text: "第一段" }))
    ws.send(JSON.stringify({ type: "final", text: "第二段" }))
    await expect(输入框).toHaveText("前缀第一段第二段")

    // I-1：语音落字后选区必须仍是折叠光标 —— `interaction.ts` 的上箭头历史导航与
    // `index.tsx` 的 `updateCursor` 在非折叠时都会早退。2026-12-13 实测：插入空文本节点
    // 的边界实现会把 range 扩成零宽非折叠区间，真 Chromium 与 happy-dom 一致。
    expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? null)).toBe(true)

    // FR-010 / quickstart §2 场景 3：每段 final 各自一次可撤销操作。
    await page.keyboard.press("Control+z")
    await expect(输入框).toHaveText("前缀第一段")
    await page.keyboard.press("Control+z")
    await expect(输入框).toHaveText("前缀")
  })

  test("[FR-009] 场景 4：结束 ⇒ 收到 input_done ⇒ final + session.closed ⇒ 预览带消失、工具条回来", async ({ page }) => {
    // 假后端按协议反应：只有真收到 input_done 才回 final 与收尾信号。
    const 后端 = await 挂假语音后端(page, {
      onText: (message, ws) => {
        if (message !== JSON.stringify({ type: "input_done" })) return
        ws.send(JSON.stringify({ type: "final", text: "最后一段" }))
        ws.send(JSON.stringify({ type: "session.closed", reason: "done" }))
      },
    })
    await 准备页面(page, { voice: true })
    // FR-010 的落点是「当前光标处」：没点过输入框就没有选区（实测 `rangeCount = 0`），
    // 插入会按 FR-070 进队列并提示。真实用户是先点进输入框再说话，这里补齐这一步。
    await 编辑器(page).click()
    await 开始录音(page)

    await 面板(page).getByRole("button", { name: zh["voice.button.stop"] }).click()

    await expect.poll(() => 后端.文本帧.includes(JSON.stringify({ type: "input_done" }))).toBe(true)
    await expect(面板(page).locator('[data-slot="voice-preview-strip"]')).toHaveCount(0)
    await expect(面板(page).locator('[data-slot="session-tools"]')).toBeVisible()
    await expect(编辑器(page)).toHaveText("最后一段")
    await expect(面板(page).getByRole("button", { name: zh["voice.button.label"] })).toHaveAttribute("aria-pressed", "false")
  })

  test("[FR-012] 场景 5：取消 ⇒ WS 关闭且未收到 input_done；半成品丢弃、已插入保留、工具条恢复", async ({ page }) => {
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })
    // 同场景 4：先把光标放进编辑器，才能验证「已插入的 final 保留」。
    await 编辑器(page).click()
    await 开始录音(page)

    const ws = await 后端.连接
    ws.send(JSON.stringify({ type: "final", text: "已插入的" }))
    await expect(编辑器(page)).toHaveText("已插入的")
    ws.send(JSON.stringify({ type: "partial", stable_text: "半成品", volatile_text: "还没定", seq: 1 }))
    await expect(面板(page).locator('[data-slot="voice-preview-stable"]')).toHaveText("半成品")

    await 面板(page).getByRole("button", { name: zh["voice.preview.cancel"] }).click()

    await expect(面板(page).locator('[data-slot="voice-preview-strip"]')).toHaveCount(0)
    await expect(面板(page).locator('[data-slot="session-tools"]')).toBeVisible()
    // 半成品丢弃、已插入的 final 保留。
    await expect(编辑器(page)).toHaveText("已插入的")
    // WS 真的关了，且客户端**没有**发 input_done（取消不是收尾）。
    await expect.poll(() => 后端.关闭.已关闭).toBe(true)
    expect(后端.文本帧.includes(JSON.stringify({ type: "input_done" }))).toBe(false)
  })

  test("[FR-032] 场景 6a：关闭码 4429 ⇒ 提示 busy（T015 映射）；页面不崩", async ({ page }) => {
    const 页面异常: string[] = []
    page.on("pageerror", (error) => 页面异常.push(error.message))
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })
    await 开始录音(page)

    const ws = await 后端.连接
    // 服务端主动关闭（stt-server 在 error 事件后随即关闭；这里只验关闭这一支）。
    await ws.close({ code: 4429, reason: "capacity" })

    // T015 已落：4429 ⇒ `voice.error.busy` / idle（`controller.ts` 的 `closeOutcome`；
    // 本用例写于 T015 之前，原断言的是旧的「一律 network」行为，故随 T015 更新）。
    // 选择器注意：`showToastV2(string)` 走 sonner 的默认渲染，描述节点是 `[data-description]`；
    // `[data-slot="toast-v2-description"]` 只有自定义 `toasterV2.show(render)` 才用（实测）。
    await expect(page.locator('.toast-v2 [data-description]').filter({ hasText: zh["voice.error.busy"] })).toBeVisible()
    await expect(面板(page).locator('[data-slot="voice-preview-strip"]')).toHaveCount(0)
    await expect(面板(page).locator('[data-slot="session-tools"]')).toBeVisible()
    await expect(面板(page)).toBeVisible()
    expect(页面异常).toEqual([])
  })

  test("[FR-035] 场景 6b：1011 模拟 1006/异常断开 ⇒ 提示 network；页面不崩", async ({ page }) => {
    const 页面异常: string[] = []
    page.on("pageerror", (error) => 页面异常.push(error.message))
    const 后端 = await 挂假语音后端(page)
    await 准备页面(page, { voice: true })
    await 开始录音(page)

    const ws = await 后端.连接
    // 1006 是 WebSocket 保留码，**不能出现在关闭帧里**（CloseEvent 构造会拒绝）；
    // 这里用 1011（服务端异常）模拟同一种「非正常断开」。client 的 onclose 不按码分支，
    // 与 1006 走同一支 → voice.error.network。
    await ws.close({ code: 1011, reason: "abnormal" })

    await expect(page.locator('.toast-v2 [data-description]').filter({ hasText: zh["voice.error.network"] })).toBeVisible()
    await expect(面板(page).locator('[data-slot="voice-preview-strip"]')).toHaveCount(0)
    await expect(面板(page).locator('[data-slot="session-tools"]')).toBeVisible()
    await expect(面板(page)).toBeVisible()
    expect(页面异常).toEqual([])
  })
})
