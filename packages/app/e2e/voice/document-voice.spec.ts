/**
 * 030 文档编辑语音输入 · 真 Chromium ＋ 假麦克风/假 WS/假文件后端（`chromium-voice` 投影）。
 *
 * 这一层覆盖 `quickstart.md` §3 的场景 1–8：入口显示条件、final 只进语音文本框、停止自动校对、
 * 编辑文本框与四种插入目标、自动保存/冲突、原生 `Ctrl+Z`、跨文档保留/不串文档、右栏与文档
 * 单路采集互斥、文本框高度拖动与字号上下限（真实 computed style/几何）。
 *
 * 夹具全部走产品真实取数路径（`mockOpenCodeServer` 打底，再按后注册优先覆写 `/openhive/*`
 * 与 `/openhive/file/write`）；不做实现细节断言、不用 `waitForTimeout`；不存在断言用
 * `toHaveCount(0)`（`LEARNINGS #013-12`）。
 */

import { expect, test, type Page, type Route, type WebSocketRoute } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { dict as zh } from "../../src/i18n/zh"
import { mockOpenCodeServer } from "../utils/mock-server"

declare global {
  interface Window {
    __docVoiceProbe?: { gumCalls: number; wsAttempts: number }
    __ctx?: { seen: boolean; prevented: boolean }
  }
}

const directory = "C:/OpenHive/DocVoiceE2E"
const projectID = "proj_doc_voice_e2e"
const sessionID = "ses_doc_voice_e2e"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

const DOC_MD = "卷宗/纪要.md"
const DOC_TXT = "卷宗/摘录.txt"
const DOC_OTHER = "卷宗/另一篇.md"

const 初始文件: Record<string, string> = {
  [DOC_MD]: "# 纪要\n\n第一行",
  [DOC_TXT]: "摘录第一行\n摘录第二行",
  [DOC_OTHER]: "# 另一篇\n\n另一篇正文",
}

interface 写请求 {
  path: string
  content: string
  base: string
}

interface 校对请求 {
  text: string
  contextBefore?: string
  contextAfter?: string
  providerID: string
  modelID: string
}

interface 段请求 {
  text: string
  providerID: string
  modelID: string
}

interface 假环境 {
  files: Map<string, string>
  /** 成功的写请求（盘已更新）。 */
  writes: 写请求[]
  /** 所有到达写口的请求（含被 STALE 拒绝的），用于断言冲突时确实尝试过保存。 */
  attempts: 写请求[]
  proofreads: 校对请求[]
  /** 031 T012：单人口述校对完成后的段落排版请求（只插换行）。 */
  paragraphs: 段请求[]
  ws: WebSocketRoute[]
  wsClosed: number[]
  /** 收到 `input_done` 时按顺序发回的下行帧；由测试在开始前/停止前设置。 */
  stopReply?: string[]
}

const 面板 = (page: Page) => page.locator('[data-component="session-panel"]')
const 编辑器 = (page: Page) => page.locator('[data-slot="richtext-editor"]')
const 语音入口 = (page: Page) => page.locator('[data-slot="document-voice-entry"]')
const 语音面板 = (page: Page) => page.locator('[data-slot="document-voice-panel"]')
const 语音框 = (page: Page) => page.locator('[data-slot="document-voice-text"]')
const 语音预览 = (page: Page) => page.locator('[data-slot="voice-preview-strip"]')
const 校对条 = (page: Page) => page.locator('[data-slot="voice-proofread-strip"]')
const 行 = (page: Page, path: string) =>
  page.locator(`[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='${path}']`)
const 文件标签 = (page: Page, 名: string) => page.locator("[data-slot='tab']").filter({ hasText: 名 })

const 规范路径 = (path: string) => path.replace(/\\/g, "/")

function 拼JSON(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
}

/**
 * 准备一个「已登录 ＋ 当前项目已还原 ＋ 右栏会话可见」的页面。
 *
 * `mockOpenCodeServer` 先注册全通配；Playwright 后注册先匹配，所以本函数里的 `/openhive/*`
 * 覆写都排在它之后。文件读口走 `mockOpenCodeServer` 的 `fileContent`，写口/校对口单独拦。
 */
async function 准备页面(
  page: Page,
  options: { model?: boolean; features?: { voice?: boolean } } = {},
): Promise<假环境> {
  const 环境: 假环境 = {
    files: new Map(Object.entries(初始文件).map(([路径, 内容]) => [路径, 内容])),
    writes: [],
    attempts: [],
    proofreads: [],
    paragraphs: [],
    ws: [],
    wsClosed: [],
  }

  const 模型 = options.model !== false
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "doc-voice-e2e",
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
      connected: 模型 ? ["opencode"] : [],
      default: 模型 ? { providerID: "opencode", modelID: "test" } : {},
    },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID,
        directory,
        title: "文档语音验收会话",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
    fileContent: (path) => ({ type: "text", content: 环境.files.get(规范路径(path)) ?? "" }),
  })

  await page.route("**/openhive/auth/me", (route) =>
    拼JSON(route, {
      id: "user-1",
      policeNo: "000001",
      name: "测试民警",
      isAdmin: false,
      mustChangePw: false,
      governance: [],
      features: options.features ?? { voice: true },
    }),
  )

  await page.route("**/openhive/project", (route) =>
    拼JSON(route, [
      {
        id: projectID,
        name: "doc-voice-e2e",
        type: "private",
        lastAccessedAt: 1700000000000,
        directory,
      },
    ]),
  )

  await page.route("**/openhive/project/tree**", (route) =>
    拼JSON(route, { paths: [...环境.files.keys()], truncated: false }),
  )
  await page.route("**/openhive/project/member**", (route) => 拼JSON(route, []))
  await page.route("**/openhive/project/assets**", (route) =>
    拼JSON(route, {
      enabled: [],
      enabledCount: 0,
      limit: 20,
      auto: [],
      autoDelivery: true,
      canManage: false,
      skills: [],
      shadowed: [],
      usage: {},
    }),
  )

  await page.route("**/openhive/file/stat**", (route) => {
    const path = 规范路径(new URL(route.request().url()).searchParams.get("path") ?? "")
    return 拼JSON(route, { size: (环境.files.get(path) ?? "").length })
  })

  // 写口：只对齐真内核的 CAS 比较（盘上原文 trim() 与 base 不等 ⇒ 400 STALE）与
  // `content.trim()` 正文；**不保留**真内核的首尾空白信封/BOM/CRLF 还原（本 spec 用例的
  // 文件内容均无首尾空白信封），所以回包 base 取 trim 后的内容。
  await page.route("**/openhive/file/write", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 写请求
    const path = 规范路径(body.path)
    环境.attempts.push({ path, content: body.content, base: body.base })
    const 盘上 = 环境.files.get(path)
    if (盘上 === undefined) return 拼JSON(route, { error: "文件不存在" }, 400)
    if (盘上.trim() !== body.base) {
      return 拼JSON(
        route,
        { error: "这份文件在你打开之后被改过（可能有人在别处改过）。为避免覆盖别人的改动，请关掉重新打开再改。", code: "STALE" },
        400,
      )
    }
    环境.writes.push({ path, content: body.content, base: body.base })
    环境.files.set(path, body.content.trim())
    return 拼JSON(route, { path, base: body.content.trim() })
  })

  await page.route("**/openhive/voice/proofread", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 校对请求
    环境.proofreads.push(body)
    return 拼JSON(route, { text: `已校对：${body.text}`, corrected: true })
  })

  // 031 T012：单人口述校对成功/跳过后必走段落排版；夹具原样返回（合法「不改写」）。
  await page.route("**/openhive/voice/paragraph", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 段请求
    环境.paragraphs.push(body)
    return 拼JSON(route, { status: "formatted", text: body.text })
  })

  await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
    环境.ws.push(ws)
    ws.onMessage((message) => {
      if (typeof message !== "string") return
      if (message !== JSON.stringify({ type: "input_done" })) return
      for (const frame of 环境.stopReply ?? []) ws.send(frame)
    })
    ws.onClose((code) => {
      环境.wsClosed.push(code ?? 0)
    })
  })

  await page.addInitScript(
    ({ directory, server, projectID, sessionID }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
      )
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
        JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
      )
      document.cookie = `openhive_project=${projectID}; Path=/; SameSite=Lax`

      // 探针：被阻止的一方 MUST NOT 发起 getUserMedia / 建语音 WS（FR-017）。
      const probe = { gumCalls: 0, wsAttempts: 0 }
      window.__docVoiceProbe = probe
      const media = navigator.mediaDevices
      if (media) {
        const 原 = media.getUserMedia.bind(media)
        media.getUserMedia = (...args) => {
          probe.gumCalls += 1
          return 原(...args)
        }
      }
      const 原WebSocket = window.WebSocket
      window.WebSocket = new Proxy(原WebSocket, {
        construct(target, args, newTarget) {
          if (String(args[0]).includes("/stt/ws/transcribe")) probe.wsAttempts += 1
          return Reflect.construct(target, args, newTarget)
        },
      })
    },
    { directory, server, projectID, sessionID },
  )

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expect(面板(page)).toBeVisible({ timeout: 30_000 })
  await expect(page.locator("[data-slot='project-anchor-name']")).not.toHaveAttribute("data-state", "empty", {
    timeout: 20_000,
  })
  return 环境
}

/** 在左栏文件树里双击打开一篇文档，等预览容器出现。 */
async function 打开文件(page: Page, path: string) {
  await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
  await expect(行(page, "卷宗")).toBeVisible({ timeout: 20_000 })
  const 展开全部 = page.locator("[data-action='expand-all']")
  if (await 展开全部.isEnabled().catch(() => false)) await 展开全部.click()
  await expect(行(page, path)).toBeVisible({ timeout: 20_000 })
  await 行(page, path).dblclick()
  await expect(page.locator("[data-component='richtext-view']")).toBeVisible({ timeout: 20_000 })
}

/** 进入编辑态，等正文框出现并（由视图 ref）完成初始聚焦。 */
async function 进入编辑(page: Page) {
  await page.locator("[data-action='edit']").click()
  await expect(编辑器(page)).toBeVisible({ timeout: 20_000 })
}

/** 等第 n 条假 WS 连接建立并返回它（`n` 从 1 起）。 */
async function 等连接(page: Page, 环境: 假环境, n: number): Promise<WebSocketRoute> {
  await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(n)
  return 环境.ws[n - 1]!
}

/** 点击入口开始录音，等预览带出现（＝ WS 已 open，进入 recording）。 */
async function 开始文档录音(page: Page, 环境: 假环境): Promise<WebSocketRoute> {
  const 序号 = 环境.ws.length + 1
  await 语音入口(page).click()
  await expect(语音面板(page)).toBeVisible()
  await expect(语音预览(page)).toBeVisible()
  return 等连接(page, 环境, 序号)
}

/** 点预览条取消：保留已入文本框的 final、面板保持展开、不触发校对。 */
async function 取消录音(page: Page) {
  await 语音面板(page).getByRole("button", { name: zh["voice.preview.cancel"] }).click()
  await expect(语音预览(page)).toHaveCount(0)
  await expect(语音面板(page)).toBeVisible()
}

/** 等当前语音框文本（poll 一点，避免「刚点完就断言」的时序抖动）。 */
async function 语音文本为(page: Page, text: string) {
  await expect(语音框(page)).toHaveValue(text)
}

test.describe("030 文档语音 · 真 Chromium 假后端", () => {
  test("[FR-001][FR-003] .md 预览态无入口；编辑态显示入口且工具栏无话筒；入口在工具栏与正文之间", async ({ page }) => {
    await 准备页面(page)
    await 打开文件(page, DOC_MD)

    // 预览态：入口/面板都不渲染。
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await expect(语音面板(page)).toHaveCount(0)

    await 进入编辑(page)
    const 入口 = 语音入口(page)
    await expect(入口).toBeVisible()
    await expect(入口).toHaveText(`🎤 ${zh["voice.button.label"]}`)

    // 工具栏里没有话筒按钮，也没有语音入口。
    const 工具栏 = page.locator("[data-slot='richtext-editor-bar']")
    await expect(工具栏.locator("[data-slot='document-voice-entry']")).toHaveCount(0)
    await expect(工具栏.locator("[data-slot='document-voice-mic']")).toHaveCount(0)
    await expect(工具栏.getByRole("button", { name: /语音输入|开始录音|停止录音/ })).toHaveCount(0)

    // 几何：入口在工具栏之下、正文框之上（不是盖在正文上的浮层）。
    const 量 = await page.evaluate(() => {
      const 取 = (selector: string) => {
        const el = document.querySelector(selector)
        if (!el) return null
        const b = el.getBoundingClientRect()
        return { top: b.top, bottom: b.bottom }
      }
      return {
        工具栏: 取("[data-slot='richtext-editor-bar']"),
        入口: 取("[data-slot='document-voice-entry']"),
        正文: 取("[data-slot='richtext-editor']"),
      }
    })
    expect(量.工具栏, "工具栏应当可见").not.toBeNull()
    expect(量.入口, "语音入口应当可见").not.toBeNull()
    expect(量.正文, "正文框应当可见").not.toBeNull()
    expect(量.入口!.top).toBeGreaterThanOrEqual(量.工具栏!.bottom - 1)
    expect(量.正文!.top).toBeGreaterThanOrEqual(量.入口!.bottom - 1)
  })

  test("[FR-001] .txt 编辑态同样显示语音入口，预览态无入口", async ({ page }) => {
    await 准备页面(page)
    await 打开文件(page, DOC_TXT)
    await expect(page.locator("[data-component='richtext-view'] pre")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)

    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue("摘录第一行\n摘录第二行")
    await expect(语音入口(page)).toBeVisible()
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[FR-002] 服务端 features.voice=false ⇒ 真浏览器能力齐备也不显示入口/面板", async ({ page }) => {
    await 准备页面(page, { features: { voice: false } })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    await expect(编辑器(page)).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await expect(语音面板(page)).toHaveCount(0)
  })

  test("[FR-007] 预览条取消：保留已入 final、不触发校对（proofreads 为空）", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "取消前已定稿" }))
    await 语音文本为(page, "取消前已定稿")

    await 取消录音(page)
    await expect.poll(() => 环境.wsClosed.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

    await 语音文本为(page, "取消前已定稿")
    expect(环境.proofreads).toEqual([])
    await expect(语音面板(page)).toBeVisible()
  })

  test("[FR-005][FR-006][FR-022] 展开面板 → partial 只进预览带、final 只进语音文本框，正文不变", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    await expect(语音面板(page).locator("[data-slot='document-voice-mic']")).toHaveAttribute("aria-pressed", "true")
    await expect(语音面板(page).locator("[data-slot='document-voice-mic']")).toHaveAttribute(
      "aria-label",
      zh["voice.document.stop"],
    )

    ws.send(JSON.stringify({ type: "partial", stable_text: "今天天气", volatile_text: "很好", seq: 1 }))
    await expect(page.locator("[data-slot='voice-preview-stable']")).toHaveText("今天天气")
    await expect(page.locator("[data-slot='voice-preview-volatile']")).toHaveText("很好")
    await expect(page.locator("[data-slot='voice-preview-text']")).toHaveText("今天天气很好")
    // partial 不写语音文本框，更不写正文。
    await 语音文本为(page, "")
    await expect(编辑器(page)).toHaveValue(正文原值)

    ws.send(JSON.stringify({ type: "final", text: "今天天气很好" }))
    await 语音文本为(page, "今天天气很好")
    await expect(编辑器(page)).toHaveValue(正文原值)

    ws.send(JSON.stringify({ type: "final", text: "我们去公园" }))
    await 语音文本为(page, "今天天气很好我们去公园")
    await expect(编辑器(page)).toHaveValue(正文原值)
  })

  test("[FR-009][FR-010][FR-011][FR-022] 停止录音 → input_done → final + session.closed → 全文自动校对成功替换", async ({ page }) => {
    const 环境 = await 准备页面(page)
    环境.stopReply = [JSON.stringify({ type: "final", text: "。谢谢" }), JSON.stringify({ type: "session.closed", reason: "done" })]
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "今天天气很好" }))
    await 语音文本为(page, "今天天气很好")

    // 录音中人工编辑文本框：后续 final 追加到末尾，校对必须发送当前全文。
    await 语音框(page).fill("今天天气很好，去公园")
    await 语音文本为(page, "今天天气很好，去公园")

    await 语音面板(page).getByRole("button", { name: zh["voice.document.stop"] }).click()

    await expect
      .poll(() => 环境.proofreads.length, { timeout: 15_000 })
      .toBe(1)
    expect(环境.proofreads[0]!.text).toBe("今天天气很好，去公园。谢谢")
    expect(环境.proofreads[0]!.providerID).toBe("opencode")
    expect(环境.proofreads[0]!.modelID).toBe("test")

    await 语音文本为(page, "已校对：今天天气很好，去公园。谢谢")
    // 031 T012：校对完成后段落排版接管同一状态条（夹具原样返回 ⇒ 已整理段落）。
    await expect.poll(() => 环境.paragraphs.length, { timeout: 15_000 }).toBe(1)
    expect(环境.paragraphs[0]!.text).toBe("已校对：今天天气很好，去公园。谢谢")
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.paragraphDone"],
    )
    // 校对只作用于语音文本框：正文一个字都没动。
    await expect(编辑器(page)).toHaveValue(正文原值)
  })

  test("[FR-010][FR-011][FR-022] 无可用模型 → 停止后不请求校对，保留原文并显示未校对提示", async ({ page }) => {
    const 环境 = await 准备页面(page, { model: false })
    环境.stopReply = [JSON.stringify({ type: "session.closed", reason: "done" })]
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "保留原文" }))
    await 语音文本为(page, "保留原文")

    await 语音面板(page).getByRole("button", { name: zh["voice.document.stop"] }).click()

    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.proofreadUnavailable"],
    )
    await 语音文本为(page, "保留原文")
    expect(环境.proofreads).toEqual([])
  })

  test("[FR-013][FR-014][FR-015] 编辑文本框 → 光标处插入 → 自动保存 → 草稿清空且面板收起", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "插入文字" }))
    await 语音文本为(page, "插入文字")
    await 取消录音(page)
    // 人工编辑语音文本框：插入必须用编辑后的当前全文。
    await 语音框(page).fill("插入文字（改）")
    const 草稿 = await 语音框(page).inputValue()
    expect(草稿).toBe("插入文字（改）")

    // 真键盘定位光标到「第一行」内部（先到末尾，再左移两字）。
    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.press("ArrowLeft")
    const 落点 = await 框.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)

    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()

    const 期望 = 正文原值.slice(0, 落点) + 草稿 + 正文原值.slice(落点)
    await expect(框).toHaveValue(期望)
    // 插入后光标在插入文本末尾；焦点仍在正文框（按钮 mousedown preventDefault）。
    const 插入后 = await 框.evaluate((el) => {
      const t = el as HTMLTextAreaElement
      return { start: t.selectionStart, end: t.selectionEnd, focused: document.activeElement === t }
    })
    expect(插入后).toEqual({ start: 落点 + 草稿.length, end: 落点 + 草稿.length, focused: true })

    // 自动保存请求：内容是新正文，底本是打开时的原文。
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]!.path).toBe(DOC_MD)
    expect(环境.writes[0]!.content).toBe(期望)
    expect(环境.writes[0]!.base).toBe(正文原值)
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "clean")

    // 插入成功：清空草稿并收起面板，入口恢复无草稿文案。
    await expect(语音面板(page)).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[FR-013] 选区替换与无光标末尾回退", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    // 选区替换：选中「第一行」，插入草稿。
    const 框 = 编辑器(page)
    const 起 = 正文原值.indexOf("第一行")
    await 框.evaluate((el, { 起 }) => {
      const t = el as HTMLTextAreaElement
      t.focus()
      t.setSelectionRange(起, 起 + 3)
      t.dispatchEvent(new Event("select", { bubbles: true }))
    }, { 起 })
    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "替换后的" }))
    await 语音文本为(page, "替换后的")
    await 取消录音(page)
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()
    await expect(框).toHaveValue("# 纪要\n\n替换后的")
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "clean", {
      timeout: 15_000,
    })

    // 无光标末尾回退：切到另一篇，进入编辑后不定位正文，直接把焦点移到入口并开始/取消录音。
    await 打开文件(page, DOC_OTHER)
    await 进入编辑(page)
    const 另一原值 = await 编辑器(page).inputValue()
    const 另一框 = 编辑器(page)
    await 另一框.evaluate((el) => (el as HTMLTextAreaElement).blur())
    const ws2 = await 开始文档录音(page, 环境)
    ws2.send(JSON.stringify({ type: "final", text: "末尾追加" }))
    await 语音文本为(page, "末尾追加")
    await 取消录音(page)
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()
    await expect(另一框).toHaveValue(另一原值 + "末尾追加")
  })

  test("[FR-014][FR-015] 保存冲突态下插入：正文进入本地草稿并保留冲突提示，不覆盖盘上版本", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "冲突插入" }))
    await 语音文本为(page, "冲突插入")
    await 取消录音(page)

    // 打开之后、保存之前，别处把盘上那份改了（服务端 `base` 比对的就是它）。
    const 盘上被别人改 = "# 纪要\n\n别人改的"
    环境.files.set(DOC_MD, 盘上被别人改)

    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()

    await expect(框).toHaveValue(正文原值 + "冲突插入")
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "conflict", {
      timeout: 15_000,
    })
    await expect(page.locator("[data-slot='richtext-editor-note']")).toContainText("这份文件在你打开之后被改过")
    // 写口确实尝试过（base 是打开时的原文），被 STALE 拒绝后盘上仍是别人改的那份。
    expect(环境.attempts.length).toBe(1)
    expect(环境.attempts[0]!.base).toBe(正文原值)
    expect(环境.files.get(DOC_MD)).toBe(盘上被别人改)
    expect(环境.writes).toEqual([])

    // 插入本身成功：草稿清空、面板收起；冲突提示保持。
    await expect(语音面板(page)).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[FR-014][FR-015] 插入后真浏览器 Ctrl+Z 恢复插入前正文；语音草稿不恢复", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "UNDO" }))
    await 语音文本为(page, "UNDO")
    await 取消录音(page)

    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()

    await expect(框).toHaveValue(正文原值 + "UNDO")
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]!.content).toBe(正文原值 + "UNDO")

    // 真键盘 Ctrl+Z：浏览器原生撤销栈把插入整段退回去（不拦截）。
    await page.keyboard.press("Control+z")
    await expect(框).toHaveValue(正文原值)

    // 草稿不随撤销恢复：入口回到无草稿文案、面板不再出现。
    await expect(语音面板(page)).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)

    // 撤销后的正文同步回草稿 store 并再次自动保存（盘上回到插入前）。
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(2)
    expect(环境.writes[1]!.content).toBe(正文原值)
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "clean")
  })

  test("[FR-016][FR-022] 录音中切换文档：原文档草稿保留且不串文档；切回入口提示待插入、点击只展开不自动录音", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "草稿A" }))
    await 语音文本为(page, "草稿A")

    // 录音中打开另一篇：A 的录音被取消、WS 关闭；B 预览/编辑态都不出现 A 的草稿。
    await 打开文件(page, DOC_OTHER)
    await expect.poll(() => 环境.wsClosed.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await expect(语音入口(page)).toHaveCount(0)
    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue(初始文件[DOC_OTHER]!)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
    await expect(语音面板(page)).toHaveCount(0)

    // 切回 A：仍在编辑态，入口显示待插入字数。
    await 文件标签(page, "纪要.md").click()
    await expect(编辑器(page)).toHaveValue(正文原值, { timeout: 20_000 })
    await expect(语音入口(page)).toHaveText("语音草稿待插入 · 3 字")

    // 有草稿时点击入口只展开面板，不自动开始录音。
    const 连接数 = 环境.ws.length
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect(语音框(page)).toHaveValue("草稿A")
    await expect(语音预览(page)).toHaveCount(0)
    await expect(语音面板(page).locator("[data-slot='document-voice-mic']")).toHaveAttribute(
      "aria-label",
      zh["voice.document.start"],
    )
    expect(环境.ws.length).toBe(连接数)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(1)
  })

  test("[FR-016][FR-021] 录音中切回预览：取消录音、面板消失、草稿保留；再进编辑入口提示待插入", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "预览前草稿" }))
    await 语音文本为(page, "预览前草稿")

    await page.locator("[data-action='preview']").click()
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(编辑器(page)).toBeHidden()
    await expect(语音入口(page)).toHaveCount(0)
    await expect.poll(() => 环境.wsClosed.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

    await 进入编辑(page)
    await expect(语音入口(page)).toHaveText("语音草稿待插入 · 5 字")
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect(语音框(page)).toHaveValue("预览前草稿")
    await expect(语音预览(page)).toHaveCount(0)
    expect(环境.ws.length).toBe(1)
  })

  test("[FR-013] 焦点在操作栏时沿用正文上次光标（真键盘记录 onInput）", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 用真键盘把光标定位到「第一行」中间并输入一个字符：onInput 把该位置记为「上次选区」。
    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.type("X")
    await expect(框).toHaveValue("# 纪要\n\n第一X行")
    const 上次 = await 框.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "语音" }))
    await 语音文本为(page, "语音")
    await 取消录音(page)

    // 焦点此时不在正文框（在操作栏 / 面板里）：插入必须落到上次光标处，而不是末尾。
    await expect(框).not.toBeFocused()
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()
    await expect(框).toHaveValue("# 纪要\n\n第一X语音行")
    const 插入后 = await 框.evaluate((el) => {
      const t = el as HTMLTextAreaElement
      return { start: t.selectionStart, end: t.selectionEnd, focused: document.activeElement === t }
    })
    expect(插入后).toEqual({ start: 上次 + 2, end: 上次 + 2, focused: true })
  })

  test("[FR-013] 光标仅经 selectionchange 移动（无 input/select）：打开入口→录音→停止→插入仍落该光标", async ({ page }) => {
    const 环境 = await 准备页面(page, { model: false })
    环境.stopReply = [JSON.stringify({ type: "session.closed", reason: "done" })]
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 框 = 编辑器(page)
    const 原值 = await 框.inputValue()

    // 真实键盘只移动光标（Ctrl+Home 后右移一位），不输入任何字：只触发 selectionchange，
    // 不触发 select/input。若视图只认 select/input，上次选区会停在初始末尾。
    await 框.click()
    await page.keyboard.press("Control+Home")
    await page.keyboard.press("ArrowRight")
    const 落点 = await 框.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)
    expect(落点).toBe(1)
    expect(落点).toBeLessThan(原值.length)

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "光标插入" }))
    await 语音文本为(page, "光标插入")
    await 语音面板(page).getByRole("button", { name: zh["voice.document.stop"] }).click()
    await expect(语音预览(page)).toHaveCount(0)
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.proofreadUnavailable"],
    )

    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()
    await expect(框).toHaveValue(原值.slice(0, 落点) + "光标插入" + 原值.slice(落点))
  })

  test("[FR-017][FR-022] 文档录音中：右栏话筒禁用并提示「另一处正在语音输入」，不发起录音/权限请求；取消后恢复", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 被阻止时 aria-label 变成「语音输入，另一处正在语音输入」，所以用前缀正则而不是 exact。
    const 右栏话筒 = 面板(page).getByRole("button", { name: /语音输入/ })
    await expect(右栏话筒).toBeVisible()
    await expect(右栏话筒).toBeEnabled()

    await 开始文档录音(page, 环境)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(1)

    await expect(右栏话筒).toBeDisabled()
    await expect(右栏话筒).toHaveAttribute("title", zh["voice.capture.busy"])
    await expect(右栏话筒).toHaveAttribute("aria-label", `${zh["voice.button.label"]}，${zh["voice.capture.busy"]}`)

    // 被阻止方点击不得触发 getUserMedia / 建 WS / 进入录音。
    await 右栏话筒.evaluate((el) => (el as HTMLButtonElement).click())
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toHaveCount(0)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(1)
    expect(环境.ws.length).toBe(1)

    // 文档取消录音 ⇒ 采集权释放，右栏恢复可用。
    await 取消录音(page)
    await expect(右栏话筒).toBeEnabled()
    await expect(右栏话筒).toHaveAttribute("aria-label", zh["voice.button.label"])
    await expect(右栏话筒).not.toHaveAttribute("title", zh["voice.capture.busy"])
  })

  test("[FR-017][FR-022] 右栏录音中：文档入口禁用并显示「另一处正在语音输入」，点击不触发录音；释放后恢复", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 被阻止时 aria-label 变成「语音输入，另一处正在语音输入」，所以用前缀正则而不是 exact。
    const 右栏话筒 = 面板(page).getByRole("button", { name: /语音输入/ })
    await 右栏话筒.click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toBeVisible({ timeout: 15_000 })
    await 等连接(page, 环境, 1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)

    const 入口 = 语音入口(page)
    await expect(入口).toBeDisabled()
    await expect(入口).toHaveAttribute("title", zh["voice.capture.busy"])
    await expect(page.locator("[data-slot='voice-capture-busy']").filter({ hasText: zh["voice.capture.busy"] })).toBeVisible()

    // 被阻止方点击不得展开面板、不得发起权限请求或新 WS。
    await 入口.evaluate((el) => (el as HTMLButtonElement).click())
    await expect(语音面板(page)).toHaveCount(0)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(1)
    expect(环境.ws.length).toBe(1)

    // 右栏取消 ⇒ 文档恢复可用，点击能正常展开并开始自己的录音。
    await 面板(page).getByRole("button", { name: zh["voice.preview.cancel"] }).click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toHaveCount(0)
    await expect(入口).toBeEnabled()
    await expect(page.locator("[data-slot='voice-capture-busy']")).toHaveCount(0)
    await 入口.click()
    await expect(语音面板(page)).toBeVisible()
    await expect(语音预览(page)).toBeVisible()
    await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBe(2)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(2)
  })

  test("[FR-006] 真实 Chromium 输入法组合 + 组合期间 final：提交文本替换中间态，final 按序追加不丢", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const ws = await 开始文档录音(page, 环境)
    await 语音框(page).click()

    await 语音框(page).evaluate((el) => {
      const 记录: Array<{ t: string; value: string; data?: string; isComposing?: boolean }> = []
      ;(window as unknown as { __imeEvents: typeof 记录 }).__imeEvents = 记录
      for (const t of ["compositionstart", "compositionupdate", "compositionend", "input"]) {
        el.addEventListener(
          t,
          (e) => {
            const 输入 = e as InputEvent
            记录.push({
              t,
              value: (el as HTMLTextAreaElement).value,
              data: (e as CompositionEvent).data,
              isComposing: 输入.isComposing,
            })
          },
          true,
        )
      }
    })

    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 })
    await 语音文本为(page, "ni")

    // 组合进行中收到 final：只暂存，不得提前写入文本框。
    ws.send(JSON.stringify({ type: "final", text: "识别结果" }))
    ws.send(JSON.stringify({ type: "partial", stable_text: "处理完成", volatile_text: "", seq: 2 }))
    await expect(page.locator("[data-slot='voice-preview-stable']")).toHaveText("处理完成")
    await 语音文本为(page, "ni")

    await cdp.send("Input.imeSetComposition", { text: "你", selectionStart: 1, selectionEnd: 1 })
    await 语音文本为(page, "你")
    await cdp.send("Input.insertText", { text: "你" })

    await 语音文本为(page, "你识别结果")

    const 事件 = await page.evaluate(
      () =>
        (window as unknown as { __imeEvents: Array<{ t: string; value: string; isComposing?: boolean }> })
          .__imeEvents,
    )
    const 类型 = 事件.map((e) => e.t)
    expect(类型[0]).toBe("compositionstart")
    expect(类型.includes("compositionend")).toBe(true)
    expect(类型.lastIndexOf("compositionend")).toBeGreaterThan(类型.lastIndexOf("compositionstart"))
    expect(事件.filter((e) => e.t === "compositionend")[0]?.value).toBe("你")
    expect(事件.some((e) => e.t === "input" && e.isComposing === true && e.value === "ni")).toBe(true)
    expect(事件.some((e) => e.t === "input" && e.isComposing === true && e.value === "你")).toBe(true)
    // 组合期间没有任何事件值提前带上 final。
    expect(事件.some((e) => e.value.includes("识别结果"))).toBe(false)
  })

  test("[FR-006] 真实 Chromium 组合结束尾随 input：提交文本替换中间态，组合期间 final 不被覆盖", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const ws = await 开始文档录音(page, 环境)
    await 语音框(page).click()

    // 真实 Chromium 的 CDP 组合提交只发到 compositionend；这里补发紧随其后的 input（尾随 input），
    // 钉住「compositionend 后浏览器再派发一次 input」时的顺序与不丢字。
    await page.evaluate(() => {
      const el = document.querySelector("[data-slot='document-voice-text']") as HTMLTextAreaElement
      const 记录: Array<{ t: string; value: string; data?: string; isComposing?: boolean }> = []
      ;(window as unknown as { __imeEvents: typeof 记录 }).__imeEvents = 记录
      for (const t of ["compositionstart", "compositionupdate", "compositionend", "input"]) {
        el.addEventListener(
          t,
          (e) => {
            const 输入 = e as InputEvent
            记录.push({
              t,
              value: el.value,
              data: (e as CompositionEvent).data,
              isComposing: 输入.isComposing,
            })
          },
          true,
        )
      }
      el.value = "ni"
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }))
      el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "ni" }))
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertCompositionText",
          isComposing: true,
          data: "ni",
        }),
      )
    })
    await 语音文本为(page, "ni")

    ws.send(JSON.stringify({ type: "final", text: "识别结果" }))
    ws.send(JSON.stringify({ type: "partial", stable_text: "处理完成", volatile_text: "", seq: 2 }))
    await expect(page.locator("[data-slot='voice-preview-stable']")).toHaveText("处理完成")
    await 语音文本为(page, "ni")

    await page.evaluate(() => {
      const el = document.querySelector("[data-slot='document-voice-text']") as HTMLTextAreaElement
      el.value = "你"
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }))
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", isComposing: false, data: "你" }),
      )
    })

    await 语音文本为(page, "你识别结果")

    const 事件 = await page.evaluate(
      () =>
        (window as unknown as { __imeEvents: Array<{ t: string; value: string; isComposing?: boolean }> })
          .__imeEvents,
    )
    const 类型 = 事件.map((e) => e.t)
    expect(类型.slice(-2)).toEqual(["compositionend", "input"])
    expect(事件.at(-1)?.isComposing).toBe(false)
    expect(事件.at(-1)?.value).toBe("你识别结果")
  })

  test("[FR-006] 真实 Chromium final 追加：中间光标保持选区、末尾光标跟随新末尾、长文本滚动到底", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const ws = await 开始文档录音(page, 环境)

    await 语音框(page).click()
    ws.send(JSON.stringify({ type: "final", text: "甲乙丙丁" }))
    await 语音文本为(page, "甲乙丙丁")

    const 设选区 = (start: number, end: number) =>
      语音框(page).evaluate(
        (el, 范围) => {
          const t = el as HTMLTextAreaElement
          t.focus()
          t.setSelectionRange(范围.start, 范围.end)
        },
        { start, end },
      )
    const 读选区 = () =>
      语音框(page).evaluate((el) => {
        const t = el as HTMLTextAreaElement
        return { start: t.selectionStart, end: t.selectionEnd }
      })

    // 光标在中间：追加 final 不移动选区。
    await 设选区(2, 2)
    ws.send(JSON.stringify({ type: "final", text: "中间" }))
    await 语音文本为(page, "甲乙丙丁中间")
    expect(await 读选区()).toEqual({ start: 2, end: 2 })

    // 光标在旧末尾：追加 final 后跟随到新末尾。
    const 原长 = "甲乙丙丁中间".length
    await 设选区(原长, 原长)
    ws.send(JSON.stringify({ type: "final", text: "尾巴" }))
    await 语音文本为(page, "甲乙丙丁中间尾巴")
    const 尾长 = "甲乙丙丁中间尾巴".length
    expect(await 读选区()).toEqual({ start: 尾长, end: 尾长 })

    // 长文本：真实滚动条滚到底，选区继续跟随新末尾。
    const 长文 = Array.from({ length: 100 }, (_, i) => `第${i + 1}行`).join("\n")
    const 新全文 = "甲乙丙丁中间尾巴" + 长文
    ws.send(JSON.stringify({ type: "final", text: 长文 }))
    await expect.poll(() => 语音框(page).evaluate((el) => (el as HTMLTextAreaElement).value.length)).toBe(新全文.length)
    await expect
      .poll(() =>
        语音框(page).evaluate((el) => {
          const t = el as HTMLTextAreaElement
          return Math.abs(t.scrollTop - (t.scrollHeight - t.clientHeight))
        }),
      )
      .toBeLessThanOrEqual(2)

    const 几何 = await 语音框(page).evaluate((el) => {
      const t = el as HTMLTextAreaElement
      return {
        top: t.scrollTop,
        scrollHeight: t.scrollHeight,
        clientHeight: t.clientHeight,
        start: t.selectionStart,
        end: t.selectionEnd,
      }
    })
    expect(几何.scrollHeight).toBeGreaterThan(几何.clientHeight)
    expect(几何.top).toBeGreaterThan(0)
    expect(Math.abs(几何.top - (几何.scrollHeight - 几何.clientHeight))).toBeLessThanOrEqual(2)
    expect(几何.start).toBe(新全文.length)
    expect(几何.end).toBe(新全文.length)
  })

  test("[FR-008] 语音文本框默认 120px/14px；A-/A+ 步进 2 到 12/24 上下限并禁用；真拖动调高后跨文档保持", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    await 开始文档录音(page, 环境)
    await 取消录音(page)

    const 量框 = () =>
      语音框(page).evaluate((el) => {
        const style = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return {
          height: Math.round(rect.height),
          fontSize: Math.round(Number.parseFloat(style.fontSize)),
          maxHeight: style.maxHeight,
          resize: style.resize,
        }
      })

    const 初 = await 量框()
    expect(初).toMatchObject({ height: 120, fontSize: 14, resize: "vertical" })
    // 50vh：1280×900 视口 ⇒ 450px（这是真实 computed style，不是类名）。
    expect(Math.round(Number.parseFloat(初.maxHeight))).toBe(450)

    const 缩小 = 语音面板(page).locator("[data-action='voice-font-smaller']")
    const 放大 = 语音面板(page).locator("[data-action='voice-font-larger']")
    await 缩小.click()
    expect((await 量框()).fontSize).toBe(12)
    await expect(缩小).toBeDisabled()
    await expect(放大).toBeEnabled()

    // 从 12 逐档 +2 到 24：每档真实 computed fontSize 都按 2 递增。
    const 档位: number[] = []
    for (let i = 0; i < 6; i += 1) {
      await 放大.click()
      档位.push((await 量框()).fontSize)
    }
    expect(档位).toEqual([14, 16, 18, 20, 22, 24])
    await expect(放大).toBeDisabled()
    await expect(缩小).toBeEnabled()
    await 放大.evaluate((el) => (el as HTMLButtonElement).click())
    expect((await 量框()).fontSize).toBe(24)

    // 回到 16（跨文档保持用）。
    for (let i = 0; i < 4; i += 1) await 缩小.click()
    expect((await 量框()).fontSize).toBe(16)

    // 真鼠标拖动 `resize-y` 底边：高度变大，且不越过 50vh 上界。
    const 盒 = await 语音框(page).boundingBox()
    expect(盒).not.toBeNull()
    await page.mouse.move(盒!.x + 盒!.width - 4, 盒!.y + 盒!.height - 2)
    await page.mouse.down()
    await page.mouse.move(盒!.x + 盒!.width - 4, 盒!.y + 盒!.height + 120, { steps: 8 })
    await page.mouse.up()
    const 拖后 = await 量框()
    expect(拖后.height).toBeGreaterThan(150)
    expect(拖后.height).toBeLessThanOrEqual(450)
    expect(拖后.fontSize).toBe(16)

    // 切换文档再回来：偏好（高度/字号）在当前会话保留。
    await 打开文件(page, DOC_OTHER)
    await 进入编辑(page)
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBe(2)
    await 取消录音(page)
    const 回来 = await 量框()
    expect(Math.abs(回来.height - 拖后.height)).toBeLessThanOrEqual(2)
    expect(回来.fontSize).toBe(16)

    // 再切回原文档 A 并重新展开：偏好仍保持（会话内，不跨刷新）。
    await 文件标签(page, "纪要.md").click()
    await expect(编辑器(page)).toBeVisible({ timeout: 20_000 })
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBe(3)
    await 取消录音(page)
    const 再回来 = await 量框()
    expect(Math.abs(再回来.height - 拖后.height)).toBeLessThanOrEqual(2)
    expect(再回来.fontSize).toBe(16)
  })
  test("[FR-006] 语音文本框可编辑：选中/复制/删除/中间插入，右键放行浏览器原生菜单", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "第一行文字\n第二行文字" }))
    await 语音文本为(page, "第一行文字\n第二行文字")

    const 框 = 语音框(page)
    // 工作区根有 select-none，语音框必须仍是可选中的可编辑控件。
    expect(
      await 框.evaluate((el) => {
        if (!(el instanceof HTMLTextAreaElement)) return undefined
        return { userSelect: getComputedStyle(el).userSelect, readOnly: el.readOnly, disabled: el.disabled }
      }),
    ).toEqual({ userSelect: "text", readOnly: false, disabled: false })
    await 框.click()
    await page.keyboard.press("Control+Home")
    await page.keyboard.press("Shift+End")
    expect(
      await 框.evaluate((el) => {
        if (!(el instanceof HTMLTextAreaElement)) return undefined
        return { start: el.selectionStart, end: el.selectionEnd }
      }),
    ).toEqual({ start: 0, end: 5 })

    // 右键选中文字：浏览器原生菜单必须放行；中栏自定义右键菜单不得接管。
    await page.evaluate(() => {
      window.__ctx = { seen: false, prevented: false }
      document.addEventListener(
        "contextmenu",
        (事件) => {
          // 放到宏任务里读：冒泡到 Trigger 的 preventDefault 发生在当前派发过程内。
          setTimeout(() => {
            if (window.__ctx) {
              window.__ctx.seen = true
              window.__ctx.prevented = 事件.defaultPrevented
            }
          }, 0)
        },
        { capture: true, once: true },
      )
    })
    const 盒 = await 框.boundingBox()
    expect(盒).not.toBeNull()
    await page.mouse.click(盒!.x + 40, 盒!.y + 20, { button: "right" })
    await expect
      .poll(() =>
        page.evaluate(() => (window.__ctx?.seen === true ? window.__ctx.prevented : undefined)),
      )
      .toBe(false)
    await expect(page.locator("[data-component='context-menu-content']")).toHaveCount(0)

    // 原生快捷键：复制选中段、删除选中段。
    await page.keyboard.press("Control+c")
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("第一行文字")
    await page.keyboard.press("Backspace")
    await 语音文本为(page, "\n第二行文字")

    // 中间位置输入不跳光标（可正常编辑）。
    await 框.fill("甲乙丙丁")
    await 框.click()
    await page.keyboard.press("Home")
    await page.keyboard.press("ArrowRight")
    await page.keyboard.type("X")
    await 语音文本为(page, "甲X乙丙丁")

    await 取消录音(page)
  })

  test("[FR-009][FR-011] 长文本分段校对：并行带上下文、进度可见、逐段落回与失败保留", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    环境.stopReply = [JSON.stringify({ type: "session.closed", reason: "done" })]

    // 两个 450 字的段落：总计 901 字 > 600，按换行切成 2 段（451 + 450）。
    const 长文 = "甲".repeat(450) + "\n" + "乙".repeat(450)
    const 段0 = 长文.slice(0, 451)
    const 段1 = 长文.slice(451)
    const 放行: Array<() => void> = []
    await page.route("**/openhive/voice/proofread", async (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      const body = route.request().postDataJSON() as 校对请求
      环境.proofreads.push(body)
      await new Promise<void>((resolve) => 放行.push(resolve))
      return 拼JSON(route, { text: `已校对：${body.text}`, corrected: true })
    })

    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: 长文 }))
    await 语音文本为(page, 长文)

    await 语音面板(page).getByRole("button", { name: zh["voice.document.stop"] }).click()
    await expect.poll(() => 环境.proofreads.length, { timeout: 15_000 }).toBe(2)
    expect(环境.proofreads[0]?.text).toBe(段0)
    expect(环境.proofreads[1]?.text).toBe(段1)
    expect(环境.proofreads[0]?.contextBefore).toBeUndefined()
    expect(环境.proofreads[1]?.contextBefore).toBe(段0.slice(-120))

    const 状态 = () => 校对条(page).locator("[data-slot='voice-proofread-status']")
    await expect(状态()).toHaveText("正在校对…（0/2 段）")

    // 第一段先回：进度前进、只有第一段替换，第二段原文保留。
    放行.shift()?.()
    await expect(状态()).toHaveText("正在校对…（1/2 段）")
    await 语音文本为(page, `已校对：${段0}${段1}`)

    // 第二段回：整篇完成，两段都替换；随后段落排版（夹具原样返回）接管状态条。
    放行.shift()?.()
    await expect.poll(() => 环境.paragraphs.length, { timeout: 15_000 }).toBe(1)
    expect(环境.paragraphs[0]!.text).toBe(`已校对：${段0}已校对：${段1}`)
    await expect(状态()).toHaveText(zh["voice.document.paragraphDone"])
    await 语音文本为(page, `已校对：${段0}已校对：${段1}`)
  })

})
