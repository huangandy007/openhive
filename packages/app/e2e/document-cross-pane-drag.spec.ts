/**
 * 中栏分屏 · 跨栏把选中文字拖进另一栏 `.md/.txt` 编辑框（真 Chromium）。
 *
 * 验证：左右分屏与上下分屏各一次；拖入内容插到目标文档上次光标处（未聚焦也能用），
 * 源文档内容不变；拖过目标时出现「松手插入到光标位置」高亮。
 */

import { expect, test, type Page, type Route } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "./utils/mock-server"

const directory = "C:/OpenHive/CrossPaneDragE2E"
const projectID = "proj_cross_pane_drag"
const sessionID = "ses_cross_pane_drag"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
// 本机 playwright 版本与已装 chromium 版本不一致时用 E2E_BROWSER 指到可用浏览器（同 chromium-voice 配置）。
test.use({
  launchOptions: process.env.E2E_BROWSER ? { executablePath: process.env.E2E_BROWSER } : {},
})

const 甲路径 = "卷宗/来源.md"
const 乙路径 = "卷宗/目标.md"
const 文件 = new Map<string, string>([
  [甲路径, "来源文字"],
  [乙路径, "目标正文"],
])

function 拼JSON(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
}

async function 准备(page: Page) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "cross-pane-drag",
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
        title: "跨栏拖放验收会话",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
    fileContent: (path) => ({ type: "text", content: 文件.get(path) ?? "" }),
  })

  await page.route("**/openhive/auth/me", (route) =>
    拼JSON(route, {
      id: "user-1",
      policeNo: "000001",
      name: "测试民警",
      isAdmin: false,
      mustChangePw: false,
      governance: [],
      features: { voice: false },
    }),
  )
  await page.route("**/openhive/project", (route) =>
    拼JSON(route, [
      { id: projectID, name: "cross-pane-drag", type: "private", lastAccessedAt: 1700000000000, directory },
    ]),
  )
  await page.route("**/openhive/project/tree**", (route) =>
    拼JSON(route, { paths: [甲路径, 乙路径], truncated: false }),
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
    const path = new URL(route.request().url()).searchParams.get("path") ?? ""
    return 拼JSON(route, { size: (文件.get(path) ?? "").length })
  })
  await page.route("**/openhive/file/write", async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const 原始: unknown = route.request().postDataJSON()
    if (typeof 原始 !== "object" || 原始 === null) return route.fallback()
    const path = Reflect.get(原始, "path")
    const content = Reflect.get(原始, "content")
    const base = Reflect.get(原始, "base")
    if (typeof path !== "string" || typeof content !== "string" || typeof base !== "string") {
      return route.fallback()
    }
    if (文件.get(path)?.trim() !== base) {
      return 拼JSON(route, { error: "文件已变更", code: "STALE" }, 400)
    }
    文件.set(path, content.trim())
    return 拼JSON(route, { path, base: content.trim() })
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
        JSON.stringify({ projects: { local: [{ worktree: directory, expanded: true }] }, lastProject: { local: directory } }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
      )
      document.cookie = "openhive_project=" + projectID + "; Path=/; SameSite=Lax"
    },
    { directory, server, projectID, sessionID },
  )
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-panel"]')).toBeVisible({ timeout: 30_000 })
  await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
  const 展开 = page.locator("[data-action='expand-all']")
  await expect(page.locator("[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='卷宗']")).toBeVisible({
    timeout: 20_000,
  })
  if (await 展开.isEnabled().catch(() => false)) await 展开.click()
}

const 行 = (page: Page, 路径: string) =>
  page.locator(`[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='${路径}']`)

async function 打开并编辑(page: Page, 路径: string) {
  await expect(行(page, 路径)).toBeVisible({ timeout: 20_000 })
  await 行(page, 路径).dblclick()
}

/** 打开两篇文档到两个分屏栏，并把两栏都切到编辑态。 */
async function 双栏编辑(page: Page, 排列: "左右" | "上下") {
  await 打开并编辑(page, 甲路径)
  await expect(page.locator("[data-pane='0'] [data-component='richtext-view']")).toBeVisible({ timeout: 20_000 })
  await page.locator("[data-pane='0'] [data-action='edit']").click()
  await expect(page.locator("[data-pane='0'] [data-slot='richtext-editor']")).toBeVisible({ timeout: 20_000 })

  await page.locator("[data-slot='split-button']").click()
  await page.locator(`[data-slot='split-menu-item'][data-split='${排列}']`).click()
  const 右栏 = page.locator("[data-slot='center-pane'][data-pane='1']")
  await expect(右栏).toBeVisible({ timeout: 10_000 })
  await 右栏.click()
  await 打开并编辑(page, 乙路径)
  await expect(page.locator("[data-pane='1'] [data-component='richtext-view']")).toBeVisible({ timeout: 20_000 })
  await page.locator("[data-pane='1'] [data-action='edit']").click()
  await expect(page.locator("[data-pane='1'] [data-slot='richtext-editor']")).toBeVisible({ timeout: 20_000 })
}

test("左右分屏：从一个文档拖选文字到另一文档的光标位置，源不变", async ({ page }) => {
  test.setTimeout(180_000)
  await 准备(page)
  await 双栏编辑(page, "左右")

  // 目标文档先记录光标位置 2（"目标|正文"），随后焦点移到来源文档。
  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    const 来源 = document.querySelector("[data-pane='0'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement) || !(来源 instanceof HTMLTextAreaElement)) throw new Error("缺编辑框")
    目标.focus()
    目标.setSelectionRange(2, 2)
    目标.dispatchEvent(new Event("select", { bubbles: true }))
    来源.focus()
    来源.setSelectionRange(0, 4)
    来源.dispatchEvent(new Event("select", { bubbles: true }))
  })

  // 拖过目标：出现高亮落点提示
  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement)) throw new Error("缺目标编辑框")
    const dt = new DataTransfer()
    dt.setData("text/plain", "来源文字")
    for (const 类型 of ["dragenter", "dragover"]) {
      目标.dispatchEvent(new DragEvent(类型, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 10, clientY: 10 }))
    }
  })
  const 提示 = page.locator("[data-pane='1'] [data-slot='richtext-drop-hint']")
  await expect(提示).toBeVisible()
  await expect(提示).toContainText("松手插入到光标位置")

  // 松手：插入到目标文档上次记录的光标位置（2），高亮撤掉
  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement)) throw new Error("缺目标编辑框")
    const dt = new DataTransfer()
    dt.setData("text/plain", "来源文字")
    目标.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(提示).toHaveCount(0)

  const 来源值 = await page
    .locator("[data-pane='0'] [data-slot='richtext-editor']")
    .evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : ""))
  const 目标值 = await page
    .locator("[data-pane='1'] [data-slot='richtext-editor']")
    .evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : ""))
  expect(来源值).toBe("来源文字")
  expect(目标值).toBe("目标来源文字正文")

  // 插入后目标获得焦点、光标落在插入文本末尾（2 + 4 = 6）
  const 选区 = await page
    .locator("[data-pane='1'] [data-slot='richtext-editor']")
    .evaluate((el) =>
      el instanceof HTMLTextAreaElement ? { start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el } : null,
    )
  expect(选区).toEqual({ start: 6, end: 6, focused: true })
})

test("上下分屏：拖入同样插到目标文档上次光标处", async ({ page }) => {
  test.setTimeout(180_000)
  await 准备(page)
  await 双栏编辑(page, "上下")

  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement)) throw new Error("缺目标编辑框")
    目标.focus()
    目标.setSelectionRange(1, 1)
    目标.dispatchEvent(new Event("select", { bubbles: true }))
  })

  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement)) throw new Error("缺目标编辑框")
    const dt = new DataTransfer()
    dt.setData("text/plain", "来源文字")
    目标.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
  })

  await expect
    .poll(async () =>
      page.locator("[data-pane='1'] [data-slot='richtext-editor']").evaluate((el) =>
        el instanceof HTMLTextAreaElement ? el.value : "",
      ),
    )
    .toBe("目来源文字标正文")
})


test("真实鼠标拖选：从来源文本选区拖到目标文档并松手（真 Chromium 原生拖放）", async ({ page }) => {
  test.setTimeout(180_000)
  文件.set(甲路径, "来源文字")
  文件.set(乙路径, "目标正文")
  await 准备(page)
  await 双栏编辑(page, "左右")

  // 目标文档先记录光标位置 2
  await page.evaluate(() => {
    const 目标 = document.querySelector("[data-pane='1'] [data-slot='richtext-editor']")
    if (!(目标 instanceof HTMLTextAreaElement)) throw new Error("缺目标编辑框")
    目标.focus()
    目标.setSelectionRange(2, 2)
    目标.dispatchEvent(new Event("select", { bubbles: true }))
  })

  const 源框 = page.locator("[data-pane='0'] [data-slot='richtext-editor']")
  const 目框 = page.locator("[data-pane='1'] [data-slot='richtext-editor']")
  // 在来源正文里选中「来源文字」，再按住选区拖到目标正文上松手
  await 源框.evaluate((el) => {
    if (!(el instanceof HTMLTextAreaElement)) throw new Error("缺来源编辑框")
    el.focus()
    el.setSelectionRange(0, 4)
    el.dispatchEvent(new Event("select", { bubbles: true }))
  })
  const 源盒 = await 源框.boundingBox()
  const 目盒 = await 目框.boundingBox()
  expect(源盒).not.toBeNull()
  expect(目盒).not.toBeNull()
  await page.mouse.move(源盒!.x + 22, 源盒!.y + 20)
  await page.mouse.down()
  await page.mouse.move(目盒!.x + 60, 目盒!.y + 60, { steps: 12 })
  await page.mouse.up()

  await expect
    .poll(async () => 目框.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : "")))
    .toBe("目标来源文字正文")
  expect(await 源框.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : ""))).toBe("来源文字")
})
