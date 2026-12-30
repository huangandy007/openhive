/**
 * 031 语音说话人分离与三模式 · 真 Chromium ＋ 假麦克风/假 WS/假 diarization/假结构接口
 * （`chromium-voice` 投影）。
 *
 * 覆盖 `quickstart.md` §3 的 e2e 场景：
 * 1. `.md`/`.txt` 编辑态模式选择（3 模式、默认单人口述）；预览/非目标代码视图/右栏无模式入口；
 * 2. 单人口述：录音/停止 → 校对 → 段落只插换行 / 失败保留 → 插入；无说话人分离请求；
 * 3. 双人对话：2 人聚类原始层（标签/时间/轮次/沉默）→ 改名 → 显式「整理对话」
 *    （dialogue/note/fallback）→ 双层切换/来源定位 → 整理稿/原始转写插入；整理失败保留与重试；
 * 4. 多人审讯：3 人匿名聚类 → 未映射只出原文/不调 `/record` → 手动映射 → 问答/确认/fallback →
 *    来源高亮/双层切换/插入整理稿；失败保留与重试/插入原始转写；
 * 5. 录音只读（双人/审讯）/单人口述可编辑；模式切换保护（草稿/录音锁）；
 *    说话人分离 404/500 降级；右栏 025 无 031 UI/无分离请求；
 *    插入前无 localStorage/IndexedDB 写入、无项目写请求、无音频/embedding 上传。
 *
 * 夹具口径：全部走产品真实取数路径（`mockOpenCodeServer` 打底，再覆写 `/openhive/*`、`/stt/*`），
 * WS 用 `page.routeWebSocket` 假 STT，保留并校验 `diarizationSession` query 与假 diarization 会话
 * 查询一一对应；不连真实 STT/LLM/外部网络。DOM「不存在」用 `toHaveCount(0)` / 布尔比较
 *（`LEARNINGS #013-12`）；不依赖固定 sleep（`LEARNINGS #006-31` 夹具证据优先）。
 */

import { expect, test, type Page, type Request, type Route, type WebSocketRoute } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { dict as zh } from "../../src/i18n/zh"
import { mockOpenCodeServer } from "../utils/mock-server"

declare global {
  interface Window {
    __voice031Probe?: {
      reset(): void
      snapshot(): {
        storageWrites: Array<{ storage: string; op: string; key: string }>
        idbOpens: string[]
        storagePatched: boolean
        idbPatched: boolean
      }
    }
  }
}

const directory = "C:/OpenHive/Voice031E2E"
const projectID = "proj_voice031_e2e"
const sessionID = "ses_voice031_e2e"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

const DOC_MD = "卷宗/纪要.md"
const DOC_TXT = "卷宗/摘录.txt"
const DOC_TS = "卷宗/脚本.ts"

const 初始文件: Record<string, string> = {
  [DOC_MD]: "# 纪要\n\n第一行",
  [DOC_TXT]: "摘录第一行\n摘录第二行",
  [DOC_TS]: "export const answer = 42\n",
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

interface 段落请求 {
  text: string
  providerID: string
  modelID: string
}

interface 记录请求 {
  mode: "dialogue" | "interrogation"
  speakers: Array<{ id: string; label: string; role?: string; roleLabel?: string }>
  turns: Array<{ id: string; speakerId: string; startMs: number; endMs: number; text: string }>
  providerID: string
  modelID: string
}

interface 分离请求记录 {
  sessionId: string
  url: string
}

interface 回复 {
  status: number
  body: unknown
}

interface 假环境 {
  files: Map<string, string>
  /** 成功的写请求（盘已更新）。 */
  writes: 写请求[]
  /** 所有到达写口的请求（含被 STALE 拒绝的）。 */
  attempts: 写请求[]
  proofreads: 校对请求[]
  paragraphs: 段落请求[]
  records: 记录请求[]
  diarizations: 分离请求记录[]
  /** 收到 `input_done` 时按顺序发回的下行帧；默认只回 session.closed。 */
  stopReply: string[]
  ws: WebSocketRoute[]
  wsUrls: string[]
  wsClosed: number[]
  proofreadReply: (body: 校对请求) => 回复
  paragraphReply: (body: 段落请求) => 回复
  recordReply: (body: 记录请求) => 回复
  diarizationReply: (sessionId: string) => 回复
  /** 可选：整理请求挂起闸门（验证 processing 状态/迟到回包用）。 */
  recordGate?: Promise<void>
}

const 面板 = (page: Page) => page.locator('[data-component="session-panel"]')
const 编辑器 = (page: Page) => page.locator('[data-slot="richtext-editor"]')
const 语音入口 = (page: Page) => page.locator('[data-slot="document-voice-entry"]')
const 语音面板 = (page: Page) => page.locator('[data-slot="document-voice-panel"]')
const 语音框 = (page: Page) => page.locator('[data-slot="document-voice-text"]')
const 语音预览 = (page: Page) => page.locator('[data-slot="voice-preview-strip"]')
const 校对条 = (page: Page) => page.locator('[data-slot="voice-proofread-strip"]')
const 模式选择 = (page: Page) => page.locator("[data-slot='document-voice-mode-select']")
const 模式钮 = (page: Page, mode: string) =>
  page.locator(`[data-slot='document-voice-mode-select'] [data-mode='${mode}']`)
const 行 = (page: Page, path: string) =>
  page.locator(`[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='${path}']`)

const 规范路径 = (path: string) => path.replace(/\\/g, "/")

function 拼JSON(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
}

function 造闸门() {
  let 开!: () => void
  const 等 = new Promise<void>((resolve) => (开 = resolve))
  return { 等, 开 }
}

/** 对话 2 人夹具：段/embedding/时间（含 14s 沉默缺口）。 */
const 对话段 = [
  { id: "seg-d1", startMs: 0, endMs: 3000, text: "你好我是甲", embedding: [1, 0, 0] },
  { id: "seg-d2", startMs: 4000, endMs: 7000, text: "你好我是乙", embedding: [0, 1, 0] },
  { id: "seg-d3", startMs: 8000, endMs: 11000, text: "我们开始吧", embedding: [1, 0, 0] },
  { id: "seg-d4", startMs: 25000, endMs: 28000, text: "好的", embedding: [0, 1, 0] },
]

/** 审讯 3 人夹具：3 段 3 个正交 embedding，按时间顺序聚为 s1/s2/s3。 */
const 审讯段 = [
  { id: "seg-i1", startMs: 0, endMs: 5000, text: "你叫什么名字", embedding: [1, 0, 0] },
  { id: "seg-i2", startMs: 6000, endMs: 11000, text: "我叫张三", embedding: [0, 1, 0] },
  { id: "seg-i3", startMs: 12000, endMs: 17000, text: "我认罪", embedding: [0, 0, 1] },
]

const 对话记录块 = [
  { kind: "dialogue", sourceTurnIds: ["t1", "t2"], text: "对话纪要内容" },
  { kind: "note", sourceTurnIds: ["t3"], text: "备注内容" },
  { kind: "fallback", sourceTurnIds: ["t4"], reasons: ["关键事实缺少原文依据"] },
]

const 审讯记录块 = [
  {
    kind: "qa",
    sourceTurnIds: ["t1", "t2"],
    question: "你叫什么名字？",
    answer: "我叫张三。",
    confirmations: ["嫌疑人确认身份信息"],
  },
  { kind: "fallback", sourceTurnIds: ["t3"], reasons: ["关键事实缺少原文依据"] },
]

const 对话原始插入 =
  "[00:00–00:03] 说话人1：已校对：你好我是甲\n" +
  "[00:04–00:07] 说话人2：已校对：你好我是乙\n" +
  "[00:08–00:11] 说话人1：已校对：我们开始吧\n" +
  "[00:25–00:28] 说话人2：已校对：好的"

const 对话整理插入 =
  "对话纪要内容\n\n" +
  "备注：备注内容\n\n" +
  "【该整理块未通过校验，已回退原始转写】\n" +
  "原因：关键事实缺少原文依据\n" +
  "来源原始转写：\n" +
  "[00:25–00:28] 说话人2：已校对：好的"

const 审讯原始插入 =
  "[00:00–00:05] 侦查员甲：已校对：你叫什么名字\n" +
  "[00:06–00:11] 侦查员乙：已校对：我叫张三\n" +
  "[00:12–00:17] 犯罪嫌疑人：已校对：我认罪"

const 审讯整理插入 =
  "问：你叫什么名字？\n" +
  "答：我叫张三。\n" +
  "确认说明：\n" +
  "- 嫌疑人确认身份信息\n\n" +
  "【该整理块未通过校验，已回退原始转写】\n" +
  "原因：关键事实缺少原文依据\n" +
  "来源原始转写：\n" +
  "[00:12–00:17] 犯罪嫌疑人：已校对：我认罪"

/**
 * 准备一个「已登录 ＋ 当前项目已还原 ＋ 右栏会话可见」的页面。
 *
 * `mockOpenCodeServer` 先注册全通配；Playwright 后注册先匹配，所以本函数里的 `/openhive/*`、
 * `/stt/diarization/*` 覆写都排在它之后。文件读口走 `mockOpenCodeServer` 的 `fileContent`，
 * 写口/校对/段落/整理/分离口单独拦。
 */
async function 准备页面(page: Page): Promise<假环境> {
  const 环境: 假环境 = {
    files: new Map(Object.entries(初始文件).map(([路径, 内容]) => [路径, 内容])),
    writes: [],
    attempts: [],
    proofreads: [],
    paragraphs: [],
    records: [],
    diarizations: [],
    stopReply: [JSON.stringify({ type: "session.closed", reason: "done" })],
    ws: [],
    wsUrls: [],
    wsClosed: [],
    proofreadReply: (body) => ({
      status: 200,
      body: { text: `已校对：${body.text}`, corrected: true },
    }),
    paragraphReply: (body) => ({
      status: 200,
      body: { status: "formatted", text: body.text },
    }),
    recordReply: () => ({ status: 200, body: { status: "failed", blocks: [] } }),
    diarizationReply: () => ({ status: 404, body: { error: "not found" } }),
  }

  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "voice031-e2e",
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
        title: "031 语音三模式验收会话",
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
      features: { voice: true },
    }),
  )

  await page.route("**/openhive/project", (route) =>
    拼JSON(route, [
      {
        id: projectID,
        name: "voice031-e2e",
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
        {
          error: "这份文件在你打开之后被改过（可能有人在别处改过）。为避免覆盖别人的改动，请关掉重新打开再改。",
          code: "STALE",
        },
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
    const 回复 = 环境.proofreadReply(body)
    return 拼JSON(route, 回复.body, 回复.status)
  })

  await page.route("**/openhive/voice/paragraph", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 段落请求
    环境.paragraphs.push(body)
    const 回复 = 环境.paragraphReply(body)
    return 拼JSON(route, 回复.body, 回复.status)
  })

  await page.route("**/openhive/voice/record", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const body = route.request().postDataJSON() as 记录请求
    环境.records.push(body)
    if (环境.recordGate !== undefined) await 环境.recordGate
    const 回复 = 环境.recordReply(body)
    return 拼JSON(route, 回复.body, 回复.status)
  })

  await page.route("**/stt/diarization/sessions/**", async (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    const url = new URL(route.request().url())
    const sessionId = decodeURIComponent(url.pathname.split("/").pop() ?? "")
    环境.diarizations.push({ sessionId, url: route.request().url() })
    const 回复 = 环境.diarizationReply(sessionId)
    return 拼JSON(route, 回复.body, 回复.status)
  })

  await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
    环境.ws.push(ws)
    try {
      const url = ws.url()
      if (typeof url === "string") 环境.wsUrls.push(url)
    } catch {
      环境.wsUrls.push("")
    }
    ws.onMessage((message) => {
      if (typeof message !== "string") return
      if (message !== JSON.stringify({ type: "input_done" })) return
      for (const frame of 环境.stopReply) ws.send(frame)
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

      const state = {
        storageWrites: [] as Array<{ storage: string; op: string; key: string }>,
        idbOpens: [] as string[],
        storagePatched: false,
        idbPatched: false,
      }
      window.__voice031Probe = {
        reset() {
          state.storageWrites.length = 0
          state.idbOpens.length = 0
        },
        snapshot() {
          return {
            storageWrites: [...state.storageWrites],
            idbOpens: [...state.idbOpens],
            storagePatched: state.storagePatched,
            idbPatched: state.idbPatched,
          }
        },
      }
      try {
        const 原set = Storage.prototype.setItem
        const 原remove = Storage.prototype.removeItem
        const 原clear = Storage.prototype.clear
        const 名 = (target: Storage) =>
          target === localStorage ? "local" : target === sessionStorage ? "session" : "other"
        Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
          state.storageWrites.push({ storage: 名(this), op: "set", key: String(key) })
          return 原set.call(this, key, String(value))
        }
        Storage.prototype.removeItem = function (this: Storage, key: string) {
          state.storageWrites.push({ storage: 名(this), op: "remove", key: String(key) })
          return 原remove.call(this, key)
        }
        Storage.prototype.clear = function (this: Storage) {
          state.storageWrites.push({ storage: 名(this), op: "clear", key: "" })
          return 原clear.call(this)
        }
        state.storagePatched = true
      } catch {
        // 探针装不上时 snapshot().storagePatched=false，由断言显式失败。
      }
      try {
        const 原open = IDBFactory.prototype.open
        IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
          state.idbOpens.push(String(name))
          return 原open.call(this, name, version)
        }
        state.idbPatched = true
      } catch {
        // 同上：装不上即断言失败，不能假绿。
      }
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

/** 在左栏文件树里双击打开一份任意文件（先不判断视图类型）。 */
async function 打开任意文件(page: Page, path: string) {
  await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
  await expect(行(page, "卷宗")).toBeVisible({ timeout: 20_000 })
  const 展开全部 = page.locator("[data-action='expand-all']")
  if (await 展开全部.isEnabled().catch(() => false)) await 展开全部.click()
  await expect(行(page, path)).toBeVisible({ timeout: 20_000 })
  await 行(page, path).dblclick()
}

/** 打开图文文件（`.md` / `.txt`），等 richtext 视图出现。 */
async function 打开文件(page: Page, path: string) {
  await 打开任意文件(page, path)
  await expect(page.locator("[data-component='richtext-view']")).toBeVisible({ timeout: 20_000 })
}

/** 进入编辑态，等正文框出现。 */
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
async function 取消当前录音(page: Page) {
  await 语音面板(page).getByRole("button", { name: zh["voice.preview.cancel"] }).click()
  await expect(语音预览(page)).toHaveCount(0)
  await expect(语音面板(page)).toBeVisible()
}

/** 点面板内话筒停止录音（等定稿完成、预览条消失）。 */
async function 停止录音(page: Page) {
  await 语音面板(page).locator("[data-slot='document-voice-mic']").click()
  await expect(语音预览(page)).toHaveCount(0)
}

/**
 * 展开面板并取消入口点击自动开始的初始单人口述录音，然后选定多模式并点话筒开始录音。
 * 返回录音 WS 与连接序号（用于断言初始单人口述 URL 无 diarizationSession、模式录音有）。
 */
async function 开始多模式录音(page: Page, 环境: 假环境, mode: "dialogue" | "interrogation") {
  const 初始序号 = 环境.ws.length + 1
  await 语音入口(page).click()
  await expect(语音面板(page)).toBeVisible()
  await expect(语音预览(page)).toBeVisible()
  await 等连接(page, 环境, 初始序号)
  await 取消当前录音(page)

  const 录音序号 = 环境.ws.length + 1
  await 模式钮(page, mode).click()
  await expect(模式钮(page, mode)).toHaveAttribute("aria-pressed", "true")
  await 语音面板(page).locator("[data-slot='document-voice-mic']").click()
  await expect(语音预览(page)).toBeVisible()
  const ws = await 等连接(page, 环境, 录音序号)
  return { ws, 初始序号, 录音序号 }
}

/** 选角色映射下拉值。 */
async function 选择角色(page: Page, speakerId: string, value: string) {
  await page
    .locator(`[data-slot='voice-role-mapping-select'][data-speaker-id='${speakerId}']`)
    .selectOption(value)
}

/** 光标放到正文末尾后点击按层/通用插入按钮。 */
async function 在正文末尾插入(page: Page, 按钮选择器: string) {
  await 编辑器(page).click()
  await page.keyboard.press("Control+End")
  await 语音面板(page).locator(按钮选择器).click()
}

interface RGBA {
  r: number
  g: number
  b: number
  a: number
}

function 解析颜色(值: string): RGBA {
  const 命中 = 值.match(/rgba?\(([^)]+)\)/)
  if (!命中) throw new Error(`无法解析颜色：${值}`)
  const 数字 = 命中[1].split(/[,\s/]+/).filter(Boolean).map(Number)
  if (数字.length < 3 || 数字.some((项) => !Number.isFinite(项))) {
    throw new Error(`颜色格式非法：${值}`)
  }
  return { r: 数字[0], g: 数字[1], b: 数字[2], a: 数字[3] ?? 1 }
}

function 相对亮度(颜色: RGBA): number {
  const 线性 = (通道: number) => {
    const 值 = 通道 / 255
    return 值 <= 0.03928 ? 值 / 12.92 : ((值 + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * 线性(颜色.r) + 0.7152 * 线性(颜色.g) + 0.0722 * 线性(颜色.b)
}

function 对比度(甲: RGBA, 乙: RGBA): number {
  const 亮 = Math.max(相对亮度(甲), 相对亮度(乙))
  const 暗 = Math.min(相对亮度(甲), 相对亮度(乙))
  return (亮 + 0.05) / (暗 + 0.05)
}

/**
 * 编辑区必须成为垂直滚动容器：语音处理区完整可滚到、正文框保有可读高度、
 * 目标（说话人角色/修正区）与正文都能滚入可见范围。
 * 不能只看 `toBeVisible()`——它不检查元素是否被父级裁到视口外（本次实报缺陷）。
 */
async function 断言编辑区可滚动访问(page: Page, 目标们: string[]) {
  const 结果 = await page.evaluate((选择器们) => {
    const 取元素 = (选择器: string): HTMLElement | null => {
      const 元素 = document.querySelector(选择器)
      return 元素 instanceof HTMLElement ? 元素 : null
    }
    const 正文 = 取元素("[data-slot='richtext-editor']")
    const 区域 = 正文?.parentElement ?? null
    if (!正文 || !区域) throw new Error("缺少正文框或编辑区")
    const 区域样式 = getComputedStyle(区域)
    const 取区域框 = () => 区域.getBoundingClientRect()
    const 可滚动 = 区域.scrollHeight > 区域.clientHeight + 1
    区域.scrollTop = 0
    const 目标结果 = 选择器们.map((选择器) => {
      const 元素 = 取元素(选择器)
      if (!元素) return { 选择器, 存在: false, 在视口内: false }
      const 偏移 = 元素.getBoundingClientRect().top - 取区域框().top + 区域.scrollTop
      区域.scrollTop = Math.max(0, 偏移 - 16)
      const 框 = 元素.getBoundingClientRect()
      const 区 = 取区域框()
      const 在视口内 = 框.top >= 区.top - 1 && 框.bottom <= 区.bottom + 1
      return { 选择器, 存在: true, 在视口内 }
    })
    区域.scrollTop = 区域.scrollHeight
    const 正文框 = 正文.getBoundingClientRect()
    const 区 = 取区域框()
    return {
      overflowY: 区域样式.overflowY,
      可滚动,
      实际滚动位置: 区域.scrollTop,
      clientHeight: 区域.clientHeight,
      scrollHeight: 区域.scrollHeight,
      正文高度: Math.round(正文框.height),
      正文可见: 正文框.top >= 区.top - 1 && 正文框.bottom <= 区.bottom + 1,
      目标结果,
    }
  }, 目标们)

  expect(结果.overflowY === "auto" || 结果.overflowY === "scroll", "编辑区必须启用垂直滚动").toBe(true)
  expect(结果.可滚动, `编辑区内容应溢出可滚动（${结果.scrollHeight} > ${结果.clientHeight}）`).toBe(true)
  expect(结果.实际滚动位置, "编辑区滚动位置应能实际移动").toBeGreaterThan(0)
  expect(结果.正文高度, "正文框不能被打字/处理区压扁").toBeGreaterThanOrEqual(200)
  expect(结果.正文可见, "滚到底后应能看到文档正文").toBe(true)
  for (const 目标 of 结果.目标结果) {
    expect(目标.存在, `缺少 ${目标.选择器}`).toBe(true)
    expect(目标.在视口内, `${目标.选择器} 应能滚入可见区域`).toBe(true)
  }
}

/** 右栏不得出现任何 031 槽位/模式按钮/031 文案（025 右栏只有单人口述）。 */
const 右栏禁止槽 = [
  "document-voice-entry",
  "document-voice-panel",
  "document-voice-mode-select",
  "document-voice-mode-hint",
  "document-voice-text",
  "document-voice-raw-view",
  "document-voice-record-view",
  "document-voice-view-switch",
  "document-voice-organize-dialogue",
  "document-voice-role-mapping",
  "document-voice-session-inserts",
  "document-voice-insert-raw",
  "document-voice-insert-record",
  "document-voice-speaker-actions",
  "voice-record-block",
  "voice-turn",
  "voice-silence-gap",
]

async function 断言右栏无031(page: Page) {
  const 右栏 = 面板(page)
  await expect(右栏).toBeVisible()
  for (const 槽 of 右栏禁止槽) {
    await expect(右栏.locator(`[data-slot='${槽}']`), `右栏不应出现 ${槽}`).toHaveCount(0)
  }
  await expect(右栏.locator("[data-slot^='document-voice-']")).toHaveCount(0)
  await expect(右栏.locator("[data-mode]")).toHaveCount(0)
  const 文本 = (await 右栏.evaluate((el) => el.textContent ?? "")) ?? ""
  for (const 词 of [
    "整理对话",
    "插入原始转写",
    "插入整理稿",
    "角色映射",
    "语音模式",
    "单人口述",
    "双人对话",
    "多人审讯",
    "对话纪要",
    "原始转写",
    "整理稿",
  ]) {
    expect(文本.includes(词), `右栏不应出现 031 文案「${词}」`).toBe(false)
  }
}

interface 网络请求记录 {
  method: string
  url: string
  postData: string | undefined
  resourceType: string
}

function 挂网络记录(page: Page) {
  const list: 网络请求记录[] = []
  page.on("request", (request: Request) => {
    list.push({
      method: request.method(),
      url: request.url(),
      postData: request.postData() ?? undefined,
      resourceType: request.resourceType(),
    })
  })
  return { list }
}

async function 读存储快照(page: Page) {
  return page.evaluate(async () => {
    const 读 = (storage: Storage) =>
      Object.fromEntries(Object.keys(storage).sort().map((key) => [key, storage.getItem(key)]))
    let idbNames: string[] | null = null
    const factory = indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }
    if (typeof factory.databases === "function") {
      try {
        idbNames = (await factory.databases()).map((item) => item.name ?? "").sort()
      } catch {
        idbNames = null
      }
    }
    return { local: 读(localStorage), session: 读(sessionStorage), idbNames }
  })
}

async function 开始隐私观测(page: Page) {
  const 网络 = 挂网络记录(page)
  const 基线 = await 读存储快照(page)
  await page.evaluate(() => window.__voice031Probe?.reset())
  return { 网络, 基线 }
}

function 收集键(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) 收集键(item, out)
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      out.add(key)
      收集键(item, out)
    }
  }
  return out
}

function 断言无音频载荷(body: unknown) {
  const 键们 = 收集键(body)
  for (const 禁 of ["audio", "audioData", "pcm", "wav", "base64", "embedding", "embeddings", "glossary"]) {
    expect(键们.has(禁), `请求体不应包含 ${禁}`).toBe(false)
  }
}

/**
 * 插入前隐私断言：
 * - localStorage / sessionStorage / IndexedDB 零写入且内容与基线一致；
 * - 无项目写请求（`/openhive/file/write`）、无外部源请求、无上传/归档路径；
 * - 语音请求体均为 JSON 且不含 audio/pcm/embedding/glossary 等音频或特征键。
 */
async function 断言插入前隐私(page: Page, 观测: Awaited<ReturnType<typeof 开始隐私观测>>, 环境: 假环境) {
  const 快照 = await 读存储快照(page)
  const 探针 = await page.evaluate(() => window.__voice031Probe?.snapshot())
  expect(探针?.storagePatched, "localStorage/sessionStorage 探针应已装上").toBe(true)
  expect(探针?.idbPatched, "IndexedDB 探针应已装上").toBe(true)
  expect(探针?.storageWrites, "插入前不应写 localStorage/sessionStorage").toEqual([])
  expect(探针?.idbOpens, "插入前不应打开 IndexedDB").toEqual([])
  expect(快照, "存储内容应与插入前基线一致").toEqual(观测.基线)
  expect(环境.writes, "插入前不应有成功写盘").toEqual([])
  expect(环境.attempts, "插入前不应尝试写盘").toEqual([])

  const 允许写路径 = new Set([
    "/openhive/voice/proofread",
    "/openhive/voice/paragraph",
    "/openhive/voice/record",
  ])
  const 允许源 = new Set([new URL(page.url()).origin, new URL(server).origin])
  const 写请求 = 观测.网络.list.filter((r) => r.method !== "GET" && r.method !== "HEAD" && r.method !== "OPTIONS")
  for (const r of 观测.网络.list) {
    const u = new URL(r.url)
    expect(允许源.has(u.origin), `不应请求外部源 ${u.origin}`).toBe(true)
    expect(/upload|archive/i.test(u.pathname), `不应有上传/归档路径 ${u.pathname}`).toBe(false)
  }
  for (const r of 写请求) {
    const path = new URL(r.url).pathname
    expect(允许写路径.has(path), `插入前非预期写请求 ${r.method} ${path}`).toBe(true)
    expect(typeof r.postData, `写请求 ${path} 应为 JSON 请求体`).toBe("string")
    const body = JSON.parse(r.postData ?? "null") as unknown
    断言无音频载荷(body)
  }
  expect(
    写请求.some((r) => new URL(r.url).pathname === "/openhive/file/write"),
    "插入前不应请求 /openhive/file/write",
  ).toBe(false)
}

test.describe("031 三模式语音 · 真 Chromium 假后端", () => {
  test("[模式入口] .md/.txt 编辑态显示三模式且默认单人口述；预览/非目标代码视图/右栏无模式入口与整理 UI", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)

    // `.md` 预览态：入口/面板/模式选择都不渲染。
    await 打开文件(page, DOC_MD)
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await expect(语音面板(page)).toHaveCount(0)
    await expect(模式选择(page)).toHaveCount(0)

    // 编辑态收起态：入口与三模式选择同处，可先选模式再点入口（默认单人口述）。
    await 进入编辑(page)
    await expect(语音入口(page)).toBeVisible()
    await expect(模式选择(page)).toHaveCount(1)
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")

    // 展开面板：三模式出现、默认单人口述（入口点击会开始初始录音，取消后保留面板）。
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await expect(模式选择(page)).toBeVisible()
    const 模式按钮们 = 模式选择(page).locator("[data-mode]")
    await expect(模式按钮们).toHaveCount(3)
    expect(await 模式按钮们.evaluateAll((els) => els.map((el) => el.getAttribute("data-mode")))).toEqual([
      "dictation",
      "dialogue",
      "interrogation",
    ])
    expect(await 模式按钮们.allTextContents()).toEqual([
      zh["voice.mode.dictation"],
      zh["voice.mode.dialogue"],
      zh["voice.mode.interrogation"],
    ])
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "false")
    await expect(模式钮(page, "interrogation")).toHaveAttribute("aria-pressed", "false")
    await 等连接(page, 环境, 1)
    await 取消当前录音(page)

    // 回到预览态：入口/面板/模式选择全部消失。
    await page.locator("[data-action='preview']").click()
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(编辑器(page)).toBeHidden()
    await expect(语音入口(page)).toHaveCount(0)
    await expect(语音面板(page)).toHaveCount(0)
    await expect(模式选择(page)).toHaveCount(0)

    // `.txt` 同样：预览无入口，编辑态展开面板显示三模式且默认单人口述。
    await 打开文件(page, DOC_TXT)
    await expect(page.locator("[data-component='richtext-view']")).toBeVisible()
    await expect(语音入口(page)).toHaveCount(0)
    await expect(模式选择(page)).toHaveCount(0)
    await 进入编辑(page)
    await expect(编辑器(page)).toHaveValue("摘录第一行\n摘录第二行")
    await 语音入口(page).click()
    await expect(模式选择(page)).toBeVisible()
    await expect(模式选择(page).locator("[data-mode]")).toHaveCount(3)
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")
    await 等连接(page, 环境, 2)
    await 取消当前录音(page)

    // 非目标（`.ts` 代码视图）：无语音入口、无模式选择槽/data-mode。
    await 打开任意文件(page, DOC_TS)
    await expect(page.locator("[data-component='code-view']")).toBeVisible({ timeout: 20_000 })
    await expect(语音入口(page)).toHaveCount(0)
    await expect(语音面板(page)).toHaveCount(0)
    await expect(模式选择(page)).toHaveCount(0)
    await expect(page.locator("[data-mode]")).toHaveCount(0)

    // 右栏 AI 输入：无模式/整理/角色映射/双层插入 UI。
    await 断言右栏无031(page)

    // 单人口述建连不带 diarizationSession。
    expect(环境.wsUrls.length).toBeGreaterThanOrEqual(2)
    for (const url of 环境.wsUrls) {
      expect(new URL(url).searchParams.has("diarizationSession")).toBe(false)
    }
  })

  test("[模式选中态] 选中项为深色实底+高对比前景，非纯黑；切换后选中态跟随", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    await 语音入口(page).click()
    await expect(语音面板(page)).toBeVisible()
    await 等连接(page, 环境, 1)
    await 取消当前录音(page)

    const 读状态 = (选中模式: "dictation" | "dialogue") =>
      page.evaluate((选中模式) => {
        const 取元素 = (选择器: string): HTMLElement | null => {
          const 元素 = document.querySelector(选择器)
          return 元素 instanceof HTMLElement ? 元素 : null
        }
        const 取 = (mode: string) => {
          const 元素 = 取元素(`[data-slot='document-voice-mode-select'] [data-mode='${mode}']`)
          if (!元素) throw new Error(`缺少模式按钮 ${mode}`)
          const 样式 = getComputedStyle(元素)
          return {
            background: 样式.backgroundColor,
            color: 样式.color,
            pressed: 元素.getAttribute("aria-pressed"),
            radius: 样式.borderRadius,
          }
        }
        const 面板 = 取元素("[data-slot='document-voice-panel']")
        if (!面板) throw new Error("缺少语音面板")
        const 另一个 = 选中模式 === "dictation" ? "dialogue" : "dictation"
        return {
          selected: 取(选中模式),
          unselected: 取(另一个),
          panelBackground: getComputedStyle(面板).backgroundColor,
        }
      }, 选中模式)

    const 校验 = (读数: {
      selected: { background: string; color: string; pressed: string | null; radius: string }
      unselected: { background: string; color: string; pressed: string | null; radius: string }
      panelBackground: string
    }) => {
      expect(读数.selected.pressed).toBe("true")
      expect(读数.unselected.pressed).toBe("false")
      expect(parseFloat(读数.selected.radius), "模式按钮应为圆角矩形").toBeGreaterThanOrEqual(6)
      expect(parseFloat(读数.unselected.radius), "未选中模式也保持圆角矩形").toBeGreaterThanOrEqual(6)
      const 背景 = 解析颜色(读数.selected.background)
      const 前景 = 解析颜色(读数.selected.color)
      const 未选背景 = 解析颜色(读数.unselected.background)
      const 面板背景 = 解析颜色(读数.panelBackground)
      expect(背景.a, "选中背景必须是实底，不能是透明/极淡叠层").toBe(1)
      expect(背景.r + 背景.g + 背景.b, "不能使用纯黑背景").toBeGreaterThan(0)
      expect(Math.min(背景.r, 背景.g, 背景.b), "背景应是深灰而非纯黑").toBeGreaterThanOrEqual(16)
      expect(对比度(前景, 背景), "选中文字与背景对比度应≥4.5").toBeGreaterThanOrEqual(4.5)
      expect(对比度(背景, 面板背景), "选中背景与面板背景应有鲜明对比").toBeGreaterThanOrEqual(3)
      expect(
        背景.a === 未选背景.a &&
          背景.r === 未选背景.r &&
          背景.g === 未选背景.g &&
          背景.b === 未选背景.b,
        "选中与未选中背景不能相同",
      ).toBe(false)
    }

    校验(await 读状态("dictation"))

    await 模式钮(page, "dialogue").click()
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "true")
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "false")
    校验(await 读状态("dialogue"))
  })

  test("[单人口述] 录音/停止→校对→段落只插换行→插入自动保存；无说话人分离请求", async ({ page }) => {
    const 环境 = await 准备页面(page)
    环境.paragraphReply = (body) => ({
      status: 200,
      body: { status: "formatted", text: `已校对：\n${body.text.replace("已校对：", "")}` },
    })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()
    const 观测 = await 开始隐私观测(page)

    const ws = await 开始文档录音(page, 环境)
    expect(new URL(ws.url()).searchParams.has("diarizationSession")).toBe(false)
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")
    ws.send(JSON.stringify({ type: "final", text: "今天天气很好" }))
    await expect(语音框(page)).toHaveValue("今天天气很好")

    await 停止录音(page)
    await expect.poll(() => 环境.proofreads.length, { timeout: 15_000 }).toBe(1)
    await expect.poll(() => 环境.paragraphs.length, { timeout: 15_000 }).toBe(1)
    expect(环境.proofreads[0]!.text).toBe("今天天气很好")
    expect(环境.paragraphs[0]!.text).toBe("已校对：今天天气很好")
    expect(环境.proofreads[0]!.providerID).toBe("opencode")
    expect(环境.proofreads[0]!.modelID).toBe("test")

    const 排版 = "已校对：\n今天天气很好"
    await expect(语音框(page)).toHaveValue(排版)
    // 只插入换行：去掉换行后与校对文本逐字一致。
    expect(排版.replaceAll("\n", "")).toBe("已校对：今天天气很好")
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.paragraphDone"],
    )
    expect(环境.diarizations).toEqual([])
    expect(环境.records).toEqual([])
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-role-mapping']")).toHaveCount(0)

    await 断言插入前隐私(page, 观测, 环境)

    await 在正文末尾插入(page, "[data-slot='document-voice-insert']")
    await expect(编辑器(page)).toHaveValue(原正文 + 排版)
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]).toMatchObject({ path: DOC_MD, content: 原正文 + 排版, base: 原正文 })
    await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[单人口述] 段落结果改写原文被拒（仅插换行校验失败）：保留校对文本与提示，插入仍可用", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    环境.paragraphReply = () => ({
      status: 200,
      body: { status: "formatted", text: "改写了原文" },
    })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "今天天气很好" }))
    await expect(语音框(page)).toHaveValue("今天天气很好")
    await 停止录音(page)

    await expect.poll(() => 环境.paragraphs.length, { timeout: 15_000 }).toBe(1)
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.paragraphFailed"],
    )
    // 改写内容被拒：校对文本原样保留，不出错替换。
    await expect(语音框(page)).toHaveValue("已校对：今天天气很好")
    await expect(模式选择(page)).toBeVisible()
    expect(环境.diarizations).toEqual([])

    await 在正文末尾插入(page, "[data-slot='document-voice-insert']")
    await expect(编辑器(page)).toHaveValue(原正文 + "已校对：今天天气很好")
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
  })

  test("[单人口述] 段落接口返回 failed：保留校对文本与失败提示，插入仍可用", async ({ page }) => {
    const 环境 = await 准备页面(page)
    环境.paragraphReply = () => ({ status: 200, body: { status: "failed" } })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()

    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "今天天气很好" }))
    await expect(语音框(page)).toHaveValue("今天天气很好")
    await 停止录音(page)

    await expect.poll(() => 环境.paragraphs.length, { timeout: 15_000 }).toBe(1)
    await expect(校对条(page).locator("[data-slot='voice-proofread-status']")).toHaveText(
      zh["voice.document.paragraphFailed"],
    )
    await expect(语音框(page)).toHaveValue("已校对：今天天气很好")
    expect(环境.diarizations).toEqual([])

    await 在正文末尾插入(page, "[data-slot='document-voice-insert']")
    await expect(编辑器(page)).toHaveValue(原正文 + "已校对：今天天气很好")
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
  })

  test("[双人对话] 2人聚类原始层→改名→整理对话（dialogue/note/fallback）→双层切换/来源定位→插入整理稿", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    环境.diarizationReply = (sessionId) => ({
      status: 200,
      body: { sessionId, segments: 对话段 },
    })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()
    const 观测 = await 开始隐私观测(page)

    const { ws, 初始序号, 录音序号 } = await 开始多模式录音(page, 环境, "dialogue")
    expect(new URL(环境.wsUrls[初始序号 - 1]!).searchParams.has("diarizationSession")).toBe(false)
    expect(环境.wsUrls[录音序号 - 1]).toBe(ws.url())
    const 会话ID = new URL(ws.url()).searchParams.get("diarizationSession")
    expect(会话ID).toBeTruthy()

    ws.send(JSON.stringify({ type: "final", text: "双人实时" }))
    await expect(语音框(page)).toHaveValue("双人实时")
    await 停止录音(page)

    // 原始层就绪（默认层 = raw；不自动整理；无角色映射）。
    await expect(page.locator("[data-slot='document-voice-organize-dialogue']")).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => 环境.diarizations.length, { timeout: 15_000 }).toBe(1)
    expect(环境.diarizations[0]!.sessionId).toBe(会话ID!)
    expect(环境.records).toEqual([])
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-view-switch']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-role-mapping']")).toHaveCount(0)
    await 断言编辑区可滚动访问(page, ["[data-slot='document-voice-speaker-actions']"])

    const 轮次 = page.locator("[data-slot='document-voice-raw-view'] [data-slot='voice-turn']")
    await expect(轮次).toHaveCount(4)
    expect(await 轮次.locator("[data-slot='voice-turn-speaker']").allTextContents()).toEqual([
      "说话人1",
      "说话人2",
      "说话人1",
      "说话人2",
    ])
    expect(await 轮次.locator("[data-slot='voice-turn-time']").allTextContents()).toEqual([
      "00:00–00:03",
      "00:04–00:07",
      "00:08–00:11",
      "00:25–00:28",
    ])
    expect(await 轮次.locator("[data-slot='voice-turn-text']").allTextContents()).toEqual([
      "已校对：你好我是甲",
      "已校对：你好我是乙",
      "已校对：我们开始吧",
      "已校对：好的",
    ])
    await expect(page.locator("[data-slot='voice-silence-gap']")).toHaveCount(1)
    await expect(page.locator("[data-slot='voice-silence-gap']")).toHaveText("沉默 00:14")

    // 说话人改名：s1 → 甲方，原始层轮次即时显示最新标签。
    await page.locator("[data-slot='voice-speaker-rename-input'][data-speaker-id='s1']").fill("甲方")
    await page.locator("[data-slot='voice-speaker-rename'][data-speaker-id='s1']").click()
    await expect(轮次.nth(0).locator("[data-slot='voice-turn-speaker']")).toHaveText("甲方")
    await expect(轮次.nth(2).locator("[data-slot='voice-turn-speaker']")).toHaveText("甲方")

    // 点击「整理对话」：processing 状态可见；请求形状核对。
    const 门 = 造闸门()
    环境.recordGate = 门.等
    环境.recordReply = () => ({ status: 200, body: { status: "partial", blocks: 对话记录块 } })
    await page.locator("[data-slot='document-voice-organize-dialogue']").click()
    await expect(page.locator("[data-slot='document-voice-session-status']")).toHaveText(
      zh["voice.document.structuringDialogue"],
    )
    await expect(page.locator("[data-slot='document-voice-organize-dialogue']")).toBeDisabled()
    await expect.poll(() => 环境.records.length, { timeout: 15_000 }).toBe(1)
    const 记录请求 = 环境.records[0]!
    expect(记录请求.mode).toBe("dialogue")
    expect(记录请求.speakers).toEqual([
      { id: "s1", label: "甲方" },
      { id: "s2", label: "说话人2" },
    ])
    expect(记录请求.turns.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4"])
    expect(记录请求.turns.map((t) => t.text)).toEqual([
      "已校对：你好我是甲",
      "已校对：你好我是乙",
      "已校对：我们开始吧",
      "已校对：好的",
    ])
    expect(Object.keys(记录请求).sort()).toEqual(["mode", "modelID", "providerID", "speakers", "turns"])
    断言无音频载荷(记录请求)
    门.开()
    环境.recordGate = undefined

    // 整理完成：仍默认原始层；切换出现，可查看 dialogue/note/fallback 块。
    await expect(page.locator("[data-slot='document-voice-view-switch']")).toBeVisible({ timeout: 15_000 })
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-view-switch'] [data-view='raw']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(page.locator("[data-slot='document-voice-view-switch'] [data-view='record']")).toHaveAttribute(
      "aria-pressed",
      "false",
    )

    await page.locator("[data-slot='document-voice-view-switch'] [data-view='record']").click()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='voice-record-dialogue-text']")).toHaveText("对话纪要内容")
    await expect(page.locator("[data-slot='voice-record-note-text']")).toHaveText("备注内容")
    await expect(page.locator("[data-slot='voice-record-fallback-label']")).toHaveText(
      zh["voice.document.recordFallback"],
    )
    await expect(page.locator("[data-slot='voice-record-fallback-reason']")).toHaveText("关键事实缺少原文依据")
    await expect(page.locator("[data-slot='document-voice-record-partial']")).toHaveText(
      zh["voice.document.recordPartial"],
    )
    await expect(page.locator("[data-slot='voice-record-block']")).toHaveCount(3)
    await expect(page.locator("[data-slot='voice-record-block'][data-kind='dialogue']")).toHaveCount(1)
    await expect(page.locator("[data-slot='voice-record-block'][data-kind='note']")).toHaveCount(1)
    await expect(page.locator("[data-slot='voice-record-block'][data-kind='fallback']")).toHaveCount(1)
    await expect(page.locator("[data-slot='voice-record-question']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-role-mapping']")).toHaveCount(0)

    // 来源点击：切回原始层并高亮对应轮次。
    await page.locator("[data-slot='voice-record-source'][data-turn-id='t4']").click()
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='voice-turn'][data-turn-id='t4']")).toHaveAttribute(
      "data-highlighted",
      "true",
    )
    await expect(page.locator("[data-slot='voice-turn'][data-turn-id='t1']")).toHaveAttribute(
      "data-highlighted",
      "false",
    )

    await 断言插入前隐私(page, 观测, 环境)

    // 插入整理稿：按整理块输出，自动保存；面板收起。
    await 在正文末尾插入(page, "[data-slot='document-voice-insert-record']")
    await expect(编辑器(page)).toHaveValue(原正文 + 对话整理插入)
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]).toMatchObject({
      path: DOC_MD,
      content: 原正文 + 对话整理插入,
      base: 原正文,
    })
    await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[双人对话] 整理失败保留原始层与提示、可重试；插入原始转写成功", async ({ page }) => {
    const 环境 = await 准备页面(page)
    环境.diarizationReply = (sessionId) => ({
      status: 200,
      body: { sessionId, segments: 对话段 },
    })
    环境.recordReply = () => ({ status: 200, body: { status: "failed", blocks: [] } })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()

    const { ws } = await 开始多模式录音(page, 环境, "dialogue")
    ws.send(JSON.stringify({ type: "final", text: "双人失败用例" }))
    await expect(语音框(page)).toHaveValue("双人失败用例")
    await 停止录音(page)

    await expect(page.locator("[data-slot='document-voice-organize-dialogue']")).toBeVisible({ timeout: 20_000 })
    await page.locator("[data-slot='document-voice-organize-dialogue']").click()
    await expect(page.locator("[data-slot='document-voice-record-status'][data-status='failed']")).toHaveText(
      "整理未完成，已保留原始转写",
      { timeout: 15_000 },
    )
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-view-switch']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-raw-view'] [data-slot='voice-turn']")).toHaveCount(4)
    await expect(page.locator("[data-slot='document-voice-insert-record']")).toBeDisabled()
    await expect(page.locator("[data-slot='document-voice-insert-raw']")).toBeEnabled()
    await expect(page.locator("[data-slot='document-voice-record-retry']")).toBeVisible()
    expect(环境.records.length).toBe(1)

    // 重试成功：整理就绪后对话仍默认原始层，切换出现。
    环境.recordReply = () => ({
      status: 200,
      body: {
        status: "ok",
        blocks: [{ kind: "dialogue", sourceTurnIds: ["t1"], text: "重试后的纪要" }],
      },
    })
    await page.locator("[data-slot='document-voice-record-retry']").click()
    await expect(page.locator("[data-slot='document-voice-view-switch']")).toBeVisible({ timeout: 15_000 })
    expect(环境.records.length).toBe(2)
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)

    // 插入原始转写：按轮次时间/标签/校对文本输出，自动保存。
    await 在正文末尾插入(page, "[data-slot='document-voice-insert-raw']")
    await expect(编辑器(page)).toHaveValue(原正文 + 对话原始插入)
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]).toMatchObject({
      path: DOC_MD,
      content: 原正文 + 对话原始插入,
      base: 原正文,
    })
    await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
  })

  test("[多人审讯] 3人匿名聚类→未映射只出原文/不调 /record→手动映射→问答/确认/fallback/来源→双层切换→插入整理稿", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    环境.diarizationReply = (sessionId) => ({
      status: 200,
      body: { sessionId, segments: 审讯段 },
    })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()
    const 观测 = await 开始隐私观测(page)

    const { ws, 初始序号, 录音序号 } = await 开始多模式录音(page, 环境, "interrogation")
    expect(new URL(环境.wsUrls[初始序号 - 1]!).searchParams.has("diarizationSession")).toBe(false)
    expect(环境.wsUrls[录音序号 - 1]).toBe(ws.url())
    const 会话ID = new URL(ws.url()).searchParams.get("diarizationSession")
    expect(会话ID).toBeTruthy()

    ws.send(JSON.stringify({ type: "final", text: "审讯实时" }))
    await expect(语音框(page)).toHaveValue("审讯实时")
    await 停止录音(page)

    // 未映射：原始层就绪（3 个匿名说话人），只出原文、不出现整理层/不调 /record。
    await expect(page.locator("[data-slot='document-voice-role-mapping']")).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => 环境.diarizations.length, { timeout: 15_000 }).toBe(1)
    expect(环境.diarizations[0]!.sessionId).toBe(会话ID!)
    expect(环境.records).toEqual([])
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-view-switch'] [data-view='record']")).toBeDisabled()
    await expect(page.locator("[data-slot='document-voice-insert-record']")).toBeDisabled()
    await expect(page.locator("[data-slot='document-voice-insert-raw']")).toBeEnabled()
    await expect(page.locator("[data-slot='document-voice-role-mapping-pending']")).toHaveText(
      zh["voice.document.roleMappingPending"],
    )
    await 断言编辑区可滚动访问(page, [
      "[data-slot='document-voice-role-mapping']",
      "[data-slot='document-voice-speaker-actions']",
    ])

    const 轮次 = page.locator("[data-slot='document-voice-raw-view'] [data-slot='voice-turn']")
    await expect(轮次).toHaveCount(3)
    expect(await 轮次.locator("[data-slot='voice-turn-speaker']").allTextContents()).toEqual([
      "说话人1",
      "说话人2",
      "说话人3",
    ])
    expect(await 轮次.locator("[data-slot='voice-turn-text']").allTextContents()).toEqual([
      "已校对：你叫什么名字",
      "已校对：我叫张三",
      "已校对：我认罪",
    ])

    // 手动角色映射：未完成时确认按钮禁用；全部选完才可提交。
    await expect(page.locator("[data-slot='document-voice-role-mapping-confirm']")).toBeDisabled()
    await 选择角色(page, "s1", "investigator_a")
    await 选择角色(page, "s2", "investigator_b")
    await expect(page.locator("[data-slot='document-voice-role-mapping-confirm']")).toBeDisabled()
    await 选择角色(page, "s3", "suspect")
    await expect(page.locator("[data-slot='document-voice-role-mapping-confirm']")).toBeEnabled()

    // 确认映射即自动触发整理（审问流程）：processing 状态可见 + 请求形状核对。
    const 门 = 造闸门()
    环境.recordGate = 门.等
    环境.recordReply = () => ({ status: 200, body: { status: "partial", blocks: 审讯记录块 } })
    await page.locator("[data-slot='document-voice-role-mapping-confirm']").click()
    await expect(page.locator("[data-slot='document-voice-session-status']")).toHaveText(
      zh["voice.document.structuringInterrogation"],
    )
    await expect.poll(() => 环境.records.length, { timeout: 15_000 }).toBe(1)
    const 记录请求 = 环境.records[0]!
    expect(记录请求.mode).toBe("interrogation")
    expect(记录请求.speakers).toEqual([
      { id: "s1", label: "侦查员甲", role: "investigator", roleLabel: "侦查员甲" },
      { id: "s2", label: "侦查员乙", role: "investigator", roleLabel: "侦查员乙" },
      { id: "s3", label: "犯罪嫌疑人", role: "suspect", roleLabel: "犯罪嫌疑人" },
    ])
    expect(记录请求.turns.map((t) => t.id)).toEqual(["t1", "t2", "t3"])
    expect(记录请求.turns.map((t) => t.text)).toEqual([
      "已校对：你叫什么名字",
      "已校对：我叫张三",
      "已校对：我认罪",
    ])
    expect(Object.keys(记录请求).sort()).toEqual(["mode", "modelID", "providerID", "speakers", "turns"])
    断言无音频载荷(记录请求)
    门.开()
    环境.recordGate = undefined

    // 审讯整理就绪：默认主视图 = 整理层（qa/确认/fallback/来源），原始层可切。
    await expect(page.locator("[data-slot='document-voice-record-view']")).toBeVisible({ timeout: 15_000 })
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-view-switch'] [data-view='record']")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(page.locator("[data-slot='document-voice-view-switch'] [data-view='raw']")).toHaveAttribute(
      "aria-pressed",
      "false",
    )
    await expect(page.locator("[data-slot='voice-record-question']")).toHaveText("你叫什么名字？")
    await expect(page.locator("[data-slot='voice-record-answer']")).toHaveText("我叫张三。")
    await expect(page.locator("[data-slot='voice-record-confirmation']")).toHaveText("嫌疑人确认身份信息")
    await expect(page.locator("[data-slot='voice-record-fallback-label']")).toHaveText(
      zh["voice.document.recordFallback"],
    )
    await expect(page.locator("[data-slot='voice-record-fallback-reason']")).toHaveText("关键事实缺少原文依据")
    await expect(page.locator("[data-slot='document-voice-record-partial']")).toHaveText(
      zh["voice.document.recordPartial"],
    )
    await expect(page.locator("[data-slot='voice-record-block']")).toHaveCount(2)
    await expect(page.locator("[data-slot='voice-record-block'][data-kind='qa']")).toHaveCount(1)
    await expect(page.locator("[data-slot='voice-record-block'][data-kind='fallback']")).toHaveCount(1)

    // 双层切换：整理层 → 原始层（显示映射后的角色名）→ 再回整理层。
    await page.locator("[data-slot='document-voice-view-switch'] [data-view='raw']").click()
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    const 原始轮次 = page.locator("[data-slot='document-voice-raw-view'] [data-slot='voice-turn']")
    await expect(原始轮次).toHaveCount(3)
    expect(await 原始轮次.locator("[data-slot='voice-turn-speaker']").allTextContents()).toEqual([
      "侦查员甲",
      "侦查员乙",
      "犯罪嫌疑人",
    ])
    expect(
      await 原始轮次
        .locator("[data-slot='voice-turn-speaker']")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-role"))),
    ).toEqual(["investigator", "investigator", "suspect"])
    await page.locator("[data-slot='document-voice-view-switch'] [data-view='record']").click()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toBeVisible()

    // 来源点击：切回原始层并高亮该轮次。
    await page.locator("[data-slot='voice-record-source'][data-turn-id='t1']").click()
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='voice-turn'][data-turn-id='t1']")).toHaveAttribute(
      "data-highlighted",
      "true",
    )
    await expect(page.locator("[data-slot='voice-turn'][data-turn-id='t2']")).toHaveAttribute(
      "data-highlighted",
      "false",
    )

    await 断言插入前隐私(page, 观测, 环境)

    // 插入整理稿：问/答/确认说明 + fallback 回退原始转写；自动保存并收起。
    await 在正文末尾插入(page, "[data-slot='document-voice-insert-record']")
    await expect(编辑器(page)).toHaveValue(原正文 + 审讯整理插入)
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]).toMatchObject({
      path: DOC_MD,
      content: 原正文 + 审讯整理插入,
      base: 原正文,
    })
    await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
    await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
  })

  test("[多人审讯] 整理失败保留原始层与提示、可重试；插入原始转写成功（含映射角色名）", async ({ page }) => {
    const 环境 = await 准备页面(page)
    环境.diarizationReply = (sessionId) => ({
      status: 200,
      body: { sessionId, segments: 审讯段 },
    })
    环境.recordReply = () => ({ status: 200, body: { status: "failed", blocks: [] } })
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)
    const 原正文 = await 编辑器(page).inputValue()

    const { ws } = await 开始多模式录音(page, 环境, "interrogation")
    ws.send(JSON.stringify({ type: "final", text: "审讯失败用例" }))
    await expect(语音框(page)).toHaveValue("审讯失败用例")
    await 停止录音(page)
    await expect(page.locator("[data-slot='document-voice-role-mapping']")).toBeVisible({ timeout: 20_000 })

    await 选择角色(page, "s1", "investigator_a")
    await 选择角色(page, "s2", "investigator_b")
    await 选择角色(page, "s3", "suspect")
    await page.locator("[data-slot='document-voice-role-mapping-confirm']").click()

    await expect(page.locator("[data-slot='document-voice-record-status'][data-status='failed']")).toHaveText(
      "整理未完成，已保留原始转写",
      { timeout: 15_000 },
    )
    await expect(page.locator("[data-slot='document-voice-record-view']")).toHaveCount(0)
    await expect(page.locator("[data-slot='document-voice-raw-view']")).toBeVisible()
    await expect(page.locator("[data-slot='document-voice-raw-view'] [data-slot='voice-turn']")).toHaveCount(3)
    await expect(page.locator("[data-slot='document-voice-insert-record']")).toBeDisabled()
    await expect(page.locator("[data-slot='document-voice-insert-raw']")).toBeEnabled()
    await expect(page.locator("[data-slot='document-voice-record-retry']")).toBeVisible()
    expect(环境.records.length).toBe(1)

    // 重试成功：审讯整理就绪后默认整理层。
    环境.recordReply = () => ({
      status: 200,
      body: {
        status: "ok",
        blocks: [
          { kind: "qa", sourceTurnIds: ["t1", "t2"], question: "问？", answer: "答。" },
        ],
      },
    })
    await page.locator("[data-slot='document-voice-record-retry']").click()
    await expect(page.locator("[data-slot='document-voice-record-view']")).toBeVisible({ timeout: 15_000 })
    expect(环境.records.length).toBe(2)

    // 插入原始转写：映射后的角色名 + 时间 + 校对文本。
    await 在正文末尾插入(page, "[data-slot='document-voice-insert-raw']")
    await expect(编辑器(page)).toHaveValue(原正文 + 审讯原始插入)
    await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
    expect(环境.writes[0]).toMatchObject({
      path: DOC_MD,
      content: 原正文 + 审讯原始插入,
      base: 原正文,
    })
    await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
  })

  test("[录音只读] 单人口述录音中可编辑；双人/审讯录音中只读、键入不改内容，取消后恢复可编辑", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 单人口述：录音中文本框可编辑。
    const 口述连接 = await 开始文档录音(page, 环境)
    expect(new URL(口述连接.url()).searchParams.has("diarizationSession")).toBe(false)
    口述连接.send(JSON.stringify({ type: "final", text: "口述可编辑" }))
    await expect(语音框(page)).toHaveValue("口述可编辑")
    await expect(语音框(page)).toHaveJSProperty("readOnly", false)
    await 语音框(page).click()
    await page.keyboard.press("Control+End")
    await page.keyboard.type("加字")
    await expect(语音框(page)).toHaveValue("口述可编辑加字")
    await 取消当前录音(page)

    // 清空草稿后切双人对话。
    await page.locator("[data-slot='document-voice-clear']").click()
    await expect(语音框(page)).toHaveValue("")
    await 模式钮(page, "dialogue").click()
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "true")

    const 双人序号 = 环境.ws.length + 1
    await 语音面板(page).locator("[data-slot='document-voice-mic']").click()
    await expect(语音预览(page)).toBeVisible()
    const 双人连接 = await 等连接(page, 环境, 双人序号)
    expect(new URL(双人连接.url()).searchParams.has("diarizationSession")).toBe(true)
    双人连接.send(JSON.stringify({ type: "final", text: "双人只读" }))
    await expect(语音框(page)).toHaveValue("双人只读")
    await expect(语音框(page)).toHaveJSProperty("readOnly", true)
    await expect(语音框(page)).toHaveAttribute("aria-readonly", "true")
    await expect(page.locator("[data-slot='document-voice-readonly-hint']")).toHaveText(
      zh["voice.document.recordingReadonly"],
    )
    await 语音框(page).click()
    await page.keyboard.press("Control+End")
    await page.keyboard.type("篡改")
    await page.keyboard.press("Backspace")
    await expect(语音框(page)).toHaveValue("双人只读")
    await 取消当前录音(page)
    await expect(语音框(page)).toHaveJSProperty("readOnly", false)
    await expect(语音框(page)).not.toHaveAttribute("aria-readonly", "true")
    await 语音框(page).fill("停止后可编辑")
    await expect(语音框(page)).toHaveValue("停止后可编辑")

    // 清空后切审讯：录音中同样只读，键入不改内容；取消后恢复可编辑。
    await page.locator("[data-slot='document-voice-clear']").click()
    await expect(语音框(page)).toHaveValue("")
    await 模式钮(page, "interrogation").click()
    await expect(模式钮(page, "interrogation")).toHaveAttribute("aria-pressed", "true")
    const 审讯序号 = 环境.ws.length + 1
    await 语音面板(page).locator("[data-slot='document-voice-mic']").click()
    await expect(语音预览(page)).toBeVisible()
    const 审讯连接 = await 等连接(page, 环境, 审讯序号)
    expect(new URL(审讯连接.url()).searchParams.has("diarizationSession")).toBe(true)
    审讯连接.send(JSON.stringify({ type: "final", text: "审讯只读" }))
    await expect(语音框(page)).toHaveValue("审讯只读")
    await expect(语音框(page)).toHaveJSProperty("readOnly", true)
    await expect(语音框(page)).toHaveAttribute("aria-readonly", "true")
    await expect(page.locator("[data-slot='document-voice-readonly-hint']")).toBeVisible()
    await 语音框(page).click()
    await page.keyboard.press("Control+End")
    await page.keyboard.type("篡改")
    await expect(语音框(page)).toHaveValue("审讯只读")
    await 取消当前录音(page)
    await expect(语音框(page)).toHaveJSProperty("readOnly", false)
  })

  test("[模式切换] 录音中模式锁定并提示；有草稿切换被拒且保留；清空后可切", async ({ page }) => {
    const 环境 = await 准备页面(page)
    await 打开文件(page, DOC_MD)
    await 进入编辑(page)

    // 点击入口开始单人口述录音。
    const ws = await 开始文档录音(page, 环境)
    ws.send(JSON.stringify({ type: "final", text: "草稿文本" }))
    await expect(语音框(page)).toHaveValue("草稿文本")

    // 录音中：三个模式按钮禁用，提示先停止录音；被禁用按钮点击无效。
    await expect(模式钮(page, "dictation")).toBeDisabled()
    await expect(模式钮(page, "dialogue")).toBeDisabled()
    await expect(模式钮(page, "interrogation")).toBeDisabled()
    await expect(page.locator("[data-slot='document-voice-mode-hint']")).toHaveText(
      zh["voice.document.modeRecordingLocked"],
    )
    await 模式钮(page, "dialogue").evaluate((el) => (el as HTMLButtonElement).click())
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "false")

    // 取消录音（草稿保留）：有草稿切换被拒，提示先插入或清空；草稿与模式不变。
    await 取消当前录音(page)
    await expect(page.locator("[data-slot='document-voice-mode-hint']")).toHaveCount(0)
    await 模式钮(page, "dialogue").click()
    await expect(page.locator("[data-slot='document-voice-mode-hint']")).toHaveText(
      zh["voice.document.modeSwitchBlocked"],
    )
    await expect(模式钮(page, "dictation")).toHaveAttribute("aria-pressed", "true")
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "false")
    await expect(语音框(page)).toHaveValue("草稿文本")

    // 清空后可切换，提示自动清除。
    await page.locator("[data-slot='document-voice-clear']").click()
    await expect(语音框(page)).toHaveValue("")
    await expect(page.locator("[data-slot='document-voice-mode-hint']")).toHaveCount(0)
    await 模式钮(page, "dialogue").click()
    await expect(模式钮(page, "dialogue")).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator("[data-slot='document-voice-mode-hint']")).toHaveCount(0)
  })

  for (const 状态 of [404, 500] as const) {
    test(`[降级] 说话人分离 ${状态}：保留实时文本与提示、不伪造说话人/轮次、通用插入可用`, async ({ page }) => {
      const 环境 = await 准备页面(page)
      环境.diarizationReply = () => ({ status: 状态, body: { error: "diarization unavailable" } })
      await 打开文件(page, DOC_MD)
      await 进入编辑(page)
      const 原正文 = await 编辑器(page).inputValue()
      const 观测 = await 开始隐私观测(page)

      const { ws, 录音序号 } = await 开始多模式录音(page, 环境, "dialogue")
      const 会话ID = new URL(ws.url()).searchParams.get("diarizationSession")
      expect(会话ID).toBeTruthy()
      ws.send(JSON.stringify({ type: "final", text: "降级实时文本" }))
      await expect(语音框(page)).toHaveValue("降级实时文本")
      await 停止录音(page)

      await expect(page.locator("[data-slot='document-voice-raw-error']")).toBeVisible({ timeout: 20_000 })
      await expect(page.locator("[data-slot='document-voice-raw-error']")).toHaveText(
        zh["voice.document.separateUnavailable"],
      )
      // 实时文本保留、不伪造说话人/轮次。
      await expect(语音框(page)).toHaveValue("降级实时文本")
      await expect(page.locator("[data-slot='voice-turn']")).toHaveCount(0)
      await expect(page.locator("[data-slot='document-voice-speaker-actions']")).toHaveCount(0)
      await expect(page.locator("[data-slot='document-voice-role-mapping']")).toHaveCount(0)
      await expect(page.locator("[data-slot='document-voice-insert-raw']")).toBeDisabled()
      await expect(page.locator("[data-slot='document-voice-insert-record']")).toBeDisabled()
      await expect(page.locator("[data-slot='document-voice-insert']")).toBeVisible()
      await expect(page.locator("[data-slot='document-voice-insert']")).toBeEnabled()
      await expect(page.locator("[data-slot='document-voice-organize-dialogue']")).toHaveCount(0)
      expect(环境.diarizations.length).toBe(1)
      expect(环境.diarizations[0]!.sessionId).toBe(会话ID!)
      expect(环境.wsUrls[录音序号 - 1]).toBe(ws.url())
      expect(环境.records).toEqual([])
      expect(环境.paragraphs).toEqual([])

      await 断言插入前隐私(page, 观测, 环境)

      await 在正文末尾插入(page, "[data-slot='document-voice-insert']")
      await expect(编辑器(page)).toHaveValue(原正文 + "降级实时文本")
      await expect.poll(() => 环境.writes.length, { timeout: 15_000 }).toBe(1)
      expect(环境.writes[0]).toMatchObject({
        path: DOC_MD,
        content: 原正文 + "降级实时文本",
        base: 原正文,
      })
      await expect(page.locator("[data-slot='document-voice-panel']")).toHaveCount(0)
      await expect(语音入口(page)).toHaveText(`🎤 ${zh["voice.button.label"]}`)
    })
  }

  test("[右栏] 右栏无模式选择/整理/角色映射/双层插入 UI；录音不启用说话人分离、无额外网络", async ({
    page,
  }) => {
    const 环境 = await 准备页面(page)
    await 断言右栏无031(page)
    const 观测 = await 开始隐私观测(page)

    // 右栏 025 单人口述：先让输入框有光标，再录音/定稿/自然收尾。
    await 面板(page).locator('[data-component="prompt-input"]').click()
    const 按钮 = 面板(page).getByRole("button", { name: zh["voice.button.label"] })
    await expect(按钮).toBeVisible()
    const 序号 = 环境.ws.length + 1
    await 按钮.click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toBeVisible({ timeout: 15_000 })
    const ws = await 等连接(page, 环境, 序号)
    expect(ws.url()).toContain("/stt/ws/transcribe")
    expect(new URL(ws.url()).searchParams.has("diarizationSession")).toBe(false)
    await 断言右栏无031(page)

    ws.send(JSON.stringify({ type: "final", text: "右栏口述" }))
    await expect(面板(page).locator('[data-component="prompt-input"]')).toHaveText("右栏口述")
    await 面板(page).getByRole("button", { name: zh["voice.button.stop"] }).click()
    await expect(面板(page).locator("[data-slot='voice-preview-strip']")).toHaveCount(0)
    await expect.poll(() => 环境.proofreads.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

    // 右栏全程无模式/整理/分离：无 031 请求与外部请求/存储写入。
    expect(环境.diarizations).toEqual([])
    expect(环境.records).toEqual([])
    expect(环境.paragraphs).toEqual([])
    for (const url of 环境.wsUrls) {
      expect(new URL(url).searchParams.has("diarizationSession")).toBe(false)
    }
    const 写入 = 观测.网络.list.filter((r) => r.method !== "GET" && r.method !== "HEAD" && r.method !== "OPTIONS")
    for (const r of 写入) {
      const path = new URL(r.url).pathname
      expect(path, `右栏只应有 025 校对请求，不应有 ${path}`).toBe("/openhive/voice/proofread")
    }
    expect(观测.网络.list.some((r) => /\/stt\/diarization\//.test(r.url))).toBe(false)
    await 断言右栏无031(page)
  })
})
