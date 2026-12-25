/**
 * 030 文档编辑语音输入 · 真栈验收（真内核 ＋ 真前端 ＋ PGlite/真磁盘 ＋ 假麦克风/假 WS/假校对）。
 *
 * 覆盖 `quickstart.md` §4 的场景 1–5：
 * 1. `.md` / `.txt` 真项目文件：预览态无入口、编辑态入口可见；
 * 2. 录入 → 停止自动校对 → 插入 → 真自动保存落盘（读盘字节）→ `Ctrl+Z` 撤销 → 再保存落盘；
 * 3. 外部改盘后插入 ⇒ 保留冲突提示、不静默覆盖盘上版本；
 * 4. 切换文档保留草稿、切回入口提示；刷新后草稿不保留；
 * 5. 右栏与文档单路采集互斥（被阻止方禁用并提示「另一处正在语音输入」、不发起权限请求）。
 *
 * 夹具抄自同族 `richtext-edit-save-real.spec.ts`（`#004-12`），保留 PGlite `42P05` 伪影的
 * 认领守卫；语音链路只把 STT/校对/模型用页面路由替身，文件读写与保存走真实内核与真实磁盘。
 *
 * ## 030 开关与假麦克风只作用于本 spec
 *
 * 真栈配置的全局 env 不再开 `OPENHIVE_VOICE_ENABLED`、也不再给所有真栈 spec 加假麦克风参数/
 * 权限（那会改到 ~40 条既有 spec）。这里用 `test.use` 在本文件内自带假麦克风（`launchOptions`
 * 在 `test.use` 里是整份替换，必须重写 `E2E_BROWSER` 的 `executablePath`，同
 * `session-nav-real.spec.ts`），并在 `备项目并进页面` 里拦 `/openhive/auth/me` 只补
 * `features.voice=true`。
 */

import { expect, test, type BrowserContext, type Page, type Route, type WebSocketRoute } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mkdirSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"

/**
 * 假麦克风参数与权限只给本文件（与 `playwright.config.ts` 项目级 `executablePath` 对齐）。
 * `test.use` 的 `launchOptions` 是整份替换、不是深合并（同 `session-nav-real.spec.ts`）。
 */
test.use({
  launchOptions: {
    ...(process.env.E2E_BROWSER ? { executablePath: process.env.E2E_BROWSER } : {}),
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  },
  permissions: ["microphone"],
})

declare global {
  interface Window {
    __docVoiceProbe?: { gumCalls: number; wsAttempts: number }
  }
}

/** FR-022 固定中文文案（真栈 tsconfig 不引 `src/i18n`，这里按契约字面量断言）。 */
const 文案 = {
  语音输入: "语音输入",
  停止录音: "停止录音",
  取消: "取消语音输入",
  互斥: "另一处正在语音输入",
} as const

const readStack = () =>
  JSON.parse(readFileSync(path.join(tmpdir(), "openhive-real-stack.json"), "utf8")) as {
    kernel: number
    front: number
    token: string
    sandbox: string
    alice: string
  }

const FRONT = () => `http://127.0.0.1:${readStack().front}`
const KERNEL = () => `http://127.0.0.1:${readStack().kernel}`
const COOKIE = () => `openhive_session=${readStack().token}`
const 会话目录 = () => path.join(readStack().sandbox, "workspaces", readStack().alice)

const DOC_MD = "卷宗/纪要.md"
const DOC_TXT = "卷宗/摘录.txt"
const DOC_OTHER = "卷宗/另一篇.md"

interface 写请求 {
  path: string
  content: string
  base: string
}

interface 校对请求 {
  text: string
  providerID: string
  modelID: string
}

interface 假环境 {
  ws: WebSocketRoute[]
  wsClosed: number[]
  proofreads: 校对请求[]
  writes: 写请求[]
  stopReply?: string[]
}

const 面板 = (page: Page) => page.locator('[data-component="session-panel"]')
const 编辑器 = (page: Page) => page.locator("[data-slot='richtext-editor']")
const 语音入口 = (page: Page) => page.locator("[data-slot='document-voice-entry']")
const 语音面板 = (page: Page) => page.locator("[data-slot='document-voice-panel']")
const 语音框 = (page: Page) => page.locator("[data-slot='document-voice-text']")
const 语音预览 = (page: Page) => page.locator("[data-slot='voice-preview-strip']")
const 校对条 = (page: Page) => page.locator("[data-slot='voice-proofread-strip']")
const 行 = (page: Page, 路径: string) =>
  page.locator(`[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='${路径}']`)
const 文件标签 = (page: Page, 名: string) => page.locator("[data-slot='tab']").filter({ hasText: 名 })

async function kernelJson(url: string, init: RequestInit = {}) {
  const res = await fetch(`${KERNEL()}${url}`, {
    ...init,
    headers: { Cookie: COOKIE(), ...(init.headers ?? {}) },
  })
  return { status: res.status, body: res.ok ? await res.json() : await res.text() }
}

async function 建真项目(名: string): Promise<{ id: string; directory: string }> {
  const 建 = await kernelJson("/openhive/project", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: 名, type: "private" }),
  })
  expect(建.status, "真内核建项目应成功").toBe(200)
  const id = (建.body as { id?: string } | undefined)?.id
  expect(id, "建项目应当回一个服务端给的 id").toBeTruthy()

  const 列 = await kernelJson("/openhive/project")
  const 行 = (列.body as { id: string; directory?: string }[] | undefined)?.find((行) => 行.id === id)
  expect(行?.directory, "列项目应当给出这一行的 directory").toBeTruthy()
  return { id: id!, directory: 行!.directory! }
}

async function 建真会话(title: string): Promise<string> {
  const res = await fetch(`${KERNEL()}/api/session?directory=${encodeURIComponent(会话目录())}`, {
    method: "POST",
    headers: { Cookie: COOKIE(), "content-type": "application/json" },
    body: JSON.stringify({ title }),
  })
  expect(res.ok, `真内核建会话失败：${res.status}`).toBe(true)
  return ((await res.json()) as { data: { id: string } }).data.id
}

/**
 * 等「当前项目被认领」。PGlite 启动期 `42P05` 伪影的守卫逐字抄自 `richtext-edit-save-real.spec.ts`：
 * 撞上就重载，最多 3 次；用尽仍没认领上 = 这一轮环境不对（不是被测属性）。
 */
async function 等认领(page: Page): Promise<boolean> {
  try {
    await expect(page.locator("[data-slot='project-anchor-name']")).not.toHaveAttribute("data-state", "empty", {
      timeout: 20_000,
    })
    return true
  } catch {
    return false
  }
}

async function 等到认领上(page: Page) {
  let 认领上了 = false
  for (let 次 = 0; 次 <= 3 && !认领上了; 次 += 1) {
    if (次 > 0) {
      console.warn(`[真栈] 启动第 ${次} 次没认领上项目（挂具的 PGlite 42P05 伪影），重载再来一遍`)
      await page.reload()
    }
    认领上了 = await 等认领(page)
  }
  expect(
    认领上了,
    "重载 3 次仍没认领上项目 —— 那是真栈挂具的 PGlite 42P05 伪影（见 `等认领` 的注释），不是本 spec 的" +
      "被测属性。真到这步说明这一轮环境不对：重跑；重跑仍红，才轮到怀疑产品。",
  ).toBe(true)
}

/**
 * 只在本 spec 内打开身份语音开关：走真内核取原始 `/openhive/auth/me` 身份，再补
 * `features.voice=true`。真内核本身不带 `OPENHIVE_VOICE_ENABLED`，其余真栈 spec 不受影响。
 */
async function 打开身份语音开关(page: Page) {
  await page.route("**/openhive/auth/me", async (route) => {
    const 响应 = await route.fetch()
    if (!响应.ok()) return route.fulfill({ response: 响应 })
    const 体 = (await 响应.json()) as Record<string, unknown>
    const 原特性 =
      typeof 体.features === "object" && 体.features !== null
        ? (体.features as Record<string, unknown>)
        : {}
    体.features = { ...原特性, voice: true }
    return route.fulfill({
      status: 响应.status(),
      headers: { ...响应.headers(), "content-type": "application/json" },
      body: JSON.stringify(体),
    })
  })
}

/** 挂一个假 STT 后端；`input_done` 时按 `环境.stopReply` 回帧。 */
async function 挂语音替身(page: Page, 环境: 假环境) {
  await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
    环境.ws.push(ws)
    ws.onMessage((message) => {
      if (typeof message !== "string") return
      if (message !== JSON.stringify({ type: "input_done" })) return
      for (const frame of 环境.stopReply ?? []) ws.send(frame)
    })
    ws.onClose((code) => 环境.wsClosed.push(code ?? 0))
  })
  await page.route("**/openhive/voice/proofread", (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 校对请求
    环境.proofreads.push(body)
    return route.fulfill({ json: { text: `已校对：${body.text}`, corrected: true } })
  })
}

/** 备一个项目 ＋ 指定文件（真磁盘）、一个真会话，并打开该会话路由（右栏可见 ⇒ 共享模型源已登记）。 */
async function 备项目并进页面(
  page: Page,
  context: BrowserContext,
  项目名: string,
  文件表: Record<string, string>,
  options: { withSession?: boolean } = {},
) {
  const 环境: 假环境 = { ws: [], wsClosed: [], proofreads: [], writes: [] }
  await 打开身份语音开关(page)
  await 挂语音替身(page, 环境)

  const 甲 = await 建真项目(项目名)
  const 目录 = path.join(甲.directory, "卷宗")
  mkdirSync(目录, { recursive: true })
  for (const [名, 内容] of Object.entries(文件表)) {
    mkdirSync(path.dirname(path.join(甲.directory, 名)), { recursive: true })
    writeFileSync(path.join(甲.directory, 名), 内容, "utf8")
  }

  const 会话 = options.withSession === false ? undefined : await 建真会话(`语音验收·${项目名}`)
  await context.addCookies([
    { name: "openhive_session", value: readStack().token, url: FRONT() },
    { name: "openhive_project", value: 甲.id, url: FRONT() },
  ])
  await page.addInitScript(
    ({ directory, server, sessionID }) => {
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
      if (sessionID) {
        localStorage.setItem(
          "opencode.window.browser.dat:tabs",
          JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
        )
      }
      // 探针：被阻止方不得发起 getUserMedia / 建语音 WS（FR-017）。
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
    { directory: 甲.directory, server: FRONT(), sessionID: 会话 },
  )

  if (会话) {
    await page.goto(`/server/${base64Encode(FRONT())}/session/${会话}`)
  } else {
    await page.goto("/")
  }
  await 等到认领上(page)
  await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
  await expect(行(page, "卷宗")).toBeVisible({ timeout: 30_000 })

  return { id: 甲.id, 文件: (名: string) => path.join(甲.directory, 名), 环境, 会话 }
}

/** 在文件树双击打开一篇文档，等预览容器出现。 */
async function 打开文件(page: Page, path: string) {
  // 先等树真的落下来（`卷宗` 行在），否则 `expand-all` 会在空树上点空（刷新后遇到）。
  await expect(行(page, "卷宗")).toBeVisible({ timeout: 30_000 })
  if (!(await 行(page, path).isVisible().catch(() => false))) {
    const 展开全部 = page.locator("[data-action='expand-all']")
    if (await 展开全部.isEnabled().catch(() => false)) await 展开全部.click()
  }
  await expect(行(page, path)).toBeVisible({ timeout: 30_000 })
  await 行(page, path).dblclick()
  await expect(page.locator("[data-component='richtext-view']")).toBeVisible({ timeout: 30_000 })
}

async function 进入编辑(page: Page) {
  await page.locator("[data-action='edit']").click()
  await expect(编辑器(page)).toBeVisible({ timeout: 30_000 })
}

async function 开始文档录音(page: Page, 环境: 假环境): Promise<WebSocketRoute> {
  const 序号 = 环境.ws.length + 1
  await 语音入口(page).click()
  await expect(语音面板(page)).toBeVisible()
  await expect(语音预览(page)).toBeVisible()
  await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(序号)
  return 环境.ws[序号 - 1]!
}

async function 取消录音(page: Page) {
  await 语音面板(page).getByRole("button", { name: 文案.取消 }).click()
  await expect(语音预览(page)).toHaveCount(0)
  await expect(语音面板(page)).toBeVisible()
}

// 每个用例独立真项目（项目名带时间戳＋序号），互不共享盘上状态。
let 序号 = 0
const 唯一名 = (前缀: string) => `${前缀}·${Date.now()}·${++序号}`

test.describe("030 文档语音 · 真栈", () => {
  test("[FR-001] .md / .txt 真项目文件：预览态无入口，编辑态显示入口", async ({ page, context }) => {
    const 甲 = await 备项目并进页面(page, context, 唯一名("语音·入口"), {
      [DOC_MD]: "# 纪要\n\n第一行\n",
      [DOC_TXT]: "摘录第一行\n摘录第二行\n",
    })

    await 打开文件(page, DOC_MD)
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await 进入编辑(page)
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)

    await 打开文件(page, DOC_TXT)
    await expect(page.locator("[data-component='richtext-view'] pre")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue("摘录第一行\n摘录第二行")
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)
    expect(甲.id).toBeTruthy()
  })

  test("[FR-005..FR-015] 录入 → 停止校对 → 插入 → 真自动保存落盘（字节）→ Ctrl+Z 撤销 → 再保存", async ({
    page,
    context,
  }) => {
    const 原始 = "# 纪要\n\n第一行\n"
    const 甲 = await 备项目并进页面(page, context, 唯一名("语音·保存"), { [DOC_MD]: 原始 })
    const 文件 = 甲.文件(DOC_MD)
    const 环境 = 甲.环境
    环境.stopReply = [JSON.stringify({ type: "session.closed", reason: "done" })]

    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue("# 纪要\n\n第一行")

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "语音结果" }))
    await expect(语音框(page)).toHaveValue("语音结果")

    await 语音面板(page).getByRole("button", { name: 文案.停止录音 }).click()

    await expect.poll(() => 环境.proofreads.length, { timeout: 15_000 }).toBe(1)
    expect(环境.proofreads[0]!.text).toBe("语音结果")
    await expect(语音框(page)).toHaveValue("已校对：语音结果")
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText("已校对")

    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()
    await expect(框).toHaveValue("# 纪要\n\n第一行已校对：语音结果")
    await expect(语音面板(page)).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)

    // 真自动保存落盘：按字节比较（LF ＋ 尾部空行由内核按盘上原文件保持）。
    const 期望落盘 = Buffer.from("# 纪要\n\n第一行已校对：语音结果\n", "utf8")
    await expect
      .poll(() => readFileSync(文件).equals(期望落盘), { timeout: 20_000 })
      .toBe(true)
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "clean", {
      timeout: 15_000,
    })

    // 真浏览器 Ctrl+Z 撤销插入：正文回到插入前；草稿不恢复。
    await page.keyboard.press("Control+z")
    await expect(框).toHaveValue("# 纪要\n\n第一行")
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)
    await expect(语音面板(page)).toHaveCount(0)

    // 撤销后再自动保存：盘上回到原字节。
    const 期望原样 = Buffer.from(原始, "utf8")
    await expect
      .poll(() => readFileSync(文件).equals(期望原样), { timeout: 20_000 })
      .toBe(true)
  })

  test("[FR-014][FR-015] 保存冲突态（外部改盘）插入：保留冲突提示、不静默覆盖盘上版本", async ({ page, context }) => {
    const 甲 = await 备项目并进页面(page, context, 唯一名("语音·冲突"), {
      [DOC_MD]: "# 纪要\n\n第一行\n",
    })
    const 文件 = 甲.文件(DOC_MD)
    const 环境 = 甲.环境

    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "冲突插入" }))
    await expect(语音框(page)).toHaveValue("冲突插入")
    await 取消录音(page)

    // 打开之后、保存之前，外部真的改了盘上这份文件。
    const 外部内容 = "# 纪要\n\n别人改的\n"
    writeFileSync(文件, 外部内容, "utf8")

    const 框 = 编辑器(page)
    await 框.click()
    await page.keyboard.press("Control+End")
    await 语音面板(page).locator("[data-slot='document-voice-insert']").click()

    await expect(框).toHaveValue(原值 + "冲突插入")
    await expect(page.locator("[data-slot='richtext-save-state']")).toHaveAttribute("data-status", "conflict", {
      timeout: 20_000,
    })
    await expect(page.locator("[data-slot='richtext-editor-note']")).toContainText("这份文件在你打开之后被改过")
    // 盘上仍是外部那份，未被静默覆盖。
    expect(readFileSync(文件, "utf8")).toBe(外部内容)
    // 插入成功本身已清草稿并收起面板。
    await expect(语音面板(page)).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)
  })

  test("[FR-016] 录音中切换文档：草稿保留不串文档、切回待插入；刷新后不保留", async ({ page, context }) => {
    const 甲 = await 备项目并进页面(page, context, 唯一名("语音·切换"), {
      [DOC_MD]: "# 纪要\n\n第一行\n",
      [DOC_OTHER]: "# 另一篇\n\n另一篇正文\n",
    })
    const 环境 = 甲.环境

    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 正文原值 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "草稿A" }))
    await expect(语音框(page)).toHaveValue("草稿A")

    await 打开文件(page, DOC_OTHER)
    await expect.poll(() => 环境.wsClosed.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await expect(语音入口(page)).toHaveCount(0)
    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue("# 另一篇\n\n另一篇正文")
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)

    await 文件标签(page, "纪要.md").click()
    await expect(编辑器(page)).toHaveValue(正文原值, { timeout: 20_000 })
    await expect(语音入口(page)).toHaveText("语音草稿待插入 · 3 字")

    const 连接数 = 环境.ws.length
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect(语音框(page)).toHaveValue("草稿A")
    await expect(语音预览(page)).toHaveCount(0)
    expect(环境.ws.length).toBe(连接数)

    // 刷新：未插入草稿不保留（内存态）。
    await page.reload()
    await 等到认领上(page)
    await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    await expect(语音入口(page)).toHaveText(`🎤 ${文案.语音输入}`)
    await expect(语音入口(page)).not.toHaveText(/语音草稿待插入/)
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect(语音框(page)).toHaveValue("")
  })

  test("[FR-017][FR-022] 右栏与文档单路采集互斥：被阻止方禁用并提示「另一处正在语音输入」，不发起权限请求", async ({
    page,
    context,
  }) => {
    const 甲 = await 备项目并进页面(page, context, 唯一名("语音·互斥"), {
      [DOC_MD]: "# 纪要\n\n第一行\n",
    })
    const 环境 = 甲.环境
    await expect(面板(page)).toBeVisible({ timeout: 30_000 })
    const 右栏话筒 = 面板(page).getByRole("button", { name: /语音输入/ })
    await expect(右栏话筒).toBeVisible({ timeout: 30_000 })

    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 方向 A：右栏先录音 ⇒ 文档入口禁用并显示互斥提示，点击不触发权限请求/WS。
    await 右栏话筒.click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => 环境.ws.length, { timeout: 15_000 }).toBe(1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)

    const 入口 = 语音入口(page)
    await expect(入口).toBeDisabled()
    await expect(page.locator("[data-slot='voice-capture-busy']").filter({ hasText: 文案.互斥 })).toBeVisible()
    await 入口.evaluate((el) => (el as HTMLButtonElement).click())
    await expect(语音面板(page)).toHaveCount(0)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(1)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(1)
    expect(环境.ws.length).toBe(1)

    // 右栏取消 ⇒ 文档恢复可用。
    await 面板(page).getByRole("button", { name: 文案.取消 }).click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toHaveCount(0)
    await expect(入口).toBeEnabled()

    // 方向 B：文档先录音 ⇒ 右栏话筒禁用并带互斥提示，点击不触发权限请求/新 WS。
    await 开始文档录音(page, 环境)
    await expect(右栏话筒).toBeDisabled()
    await expect(右栏话筒).toHaveAttribute("title", 文案.互斥)
    await expect(右栏话筒).toHaveAttribute("aria-label", `${文案.语音输入}，${文案.互斥}`)
    await 右栏话筒.evaluate((el) => (el as HTMLButtonElement).click())
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toHaveCount(0)
    expect(await page.evaluate(() => window.__docVoiceProbe?.gumCalls ?? 0)).toBe(2)
    expect(await page.evaluate(() => window.__docVoiceProbe?.wsAttempts ?? 0)).toBe(2)
    expect(环境.ws.length).toBe(2)

    // 文档取消 ⇒ 右栏恢复可用。
    await 取消录音(page)
    await expect(右栏话筒).toBeEnabled()
    await expect(右栏话筒).toHaveAttribute("aria-label", 文案.语音输入)
  })
})
