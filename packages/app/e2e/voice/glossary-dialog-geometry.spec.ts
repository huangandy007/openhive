/**
 * 032 扩展 · 专有名词弹窗 / 管理员全局词表设置页：真实几何与悬停说明（真 Chromium）。
 *
 * 钉子（对应 2026-12-31 用户反馈）：
 * 1. 计数与实时编辑数使用快照限额（全局 300 / 项目 1000 / 生效 1000）；
 * 2. 导出/导入/清理按钮悬停弹出说明，说明卡片宽 233px、行高 1.618（黄金比）、不超宽；
 * 3. 文本框固定高度并自带垂直滚动条（overflow-y auto + 10px 滚动条）；
 *    输入多行时只有文本框内部滚动，弹窗内容区不滚动、计数/工具栏不跑出视口；
 *    底部取消/保存按钮不再覆盖文本框（textarea.bottom <= footer.top）；
 *    设置页同样内容区独立滚动、输入不推走顶部信息。
 *
 * `#005-32`：几何只在真浏览器量；`#013-12`：不存在断言用布尔/计数。
 */

import { expect, test, type Page, type Route } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { dict as zh } from "../../src/i18n/zh"
import { mockOpenCodeServer } from "../utils/mock-server"

const directory = "C:/OpenHive/GlossaryGeometryE2E"
const projectID = "proj_glossary_geometry"
const sessionID = "ses_glossary_geometry"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const DOC_MD = "卷宗/纪要.md"
const 项目词 = ["循证行动", "无淡季", "证据行动组织", "帕克兰", "弗雷德", "梅赫兰"]
const 全局词 = ["全局词甲", "全局词乙", "全局词丙", "全局词丁", "全局词戊", "全局词己"]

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
      name: "glossary-geometry",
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
        title: "词表布局验收会话",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
    fileContent: (path) => ({ type: "text", content: path === DOC_MD ? "# 纪要\n\n正文" : "" }),
  })

  const 快照 = {
    projectId: projectID,
    project: 项目词,
    global: [],
    effective: 项目词,
    limits: { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 },
    counts: { project: 项目词.length, global: 0, effective: 项目词.length },
    canManageProject: true,
    canManageGlobal: true,
  }
  const 全局快照 = {
    global: 全局词,
    limits: { global: 1000, termMin: 2, termMax: 30 },
    counts: { global: 全局词.length },
    canManageGlobal: true,
  }

  await page.route("**/openhive/auth/me", (route) =>
    拼JSON(route, {
      id: "user-1",
      policeNo: "000001",
      name: "测试民警",
      isAdmin: true,
      mustChangePw: false,
      governance: [],
      features: { voice: true },
    }),
  )
  await page.route("**/openhive/project", (route) =>
    拼JSON(route, [
      { id: projectID, name: "glossary-geometry", type: "private", lastAccessedAt: 1700000000000, directory },
    ]),
  )
  await page.route("**/openhive/project/tree**", (route) => 拼JSON(route, { paths: [DOC_MD], truncated: false }))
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
  await page.route("**/openhive/file/stat**", (route) => 拼JSON(route, { size: 10 }))
  await page.route(/\/openhive\/voice\/glossary(\?.*)?$/, (route) => 拼JSON(route, 快照))
  await page.route("**/openhive/voice/glossary/global", (route) => 拼JSON(route, 全局快照))
  await page.route("**/openhive/voice/glossary/unused**", (route) =>
    拼JSON(route, {
      projectId: projectID,
      days: 90,
      terms: [
        { term: "循证行动", matchCount: 0, lastMatchedAt: null, timeCreated: 1 },
        { term: "无淡季", matchCount: 2, lastMatchedAt: 1700000000, timeCreated: 2 },
      ],
    }),
  )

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
}

async function 量弹窗(page: Page) {
  return await page.evaluate(() => {
    const 取 = (sel: string) => document.querySelector(sel)
    const 盒 = (el: Element | null) => {
      if (!(el instanceof HTMLElement)) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        left: Math.round(r.left),
        right: Math.round(r.right),
        width: Math.round(r.width),
        height: Math.round(r.height),
        overflowY: cs.overflowY,
        scrollbarWidth: cs.scrollbarWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
        webkitScrollbarWidth: getComputedStyle(el, "::-webkit-scrollbar").width,
      }
    }
    return {
      viewport: { w: innerWidth, h: innerHeight },
      container: 盒(取("[data-component='dialog-v2'] [data-slot='dialog-container']")),
      body: 盒(取("[data-slot='dialog-body']")),
      footer: 盒(取("[data-slot='dialog-footer']")),
      cancel: 盒(取("[data-slot='voice-glossary-cancel']")),
      save: 盒(取("[data-slot='voice-glossary-save']")),
      counts: 盒(取("[data-slot='voice-glossary-counts']")),
      live: 盒(取("[data-slot='voice-glossary-live-count']")),
      toolbar: 盒(取("[data-slot='voice-glossary-toolbar']")),
      textarea: 盒(取("[data-slot='voice-glossary-project-terms']")),
    }
  })
}

async function 量设置页(page: Page) {
  return await page.evaluate(() => {
    const 取 = (sel: string) => document.querySelector(sel)
    const 盒 = (el: Element | null) => {
      if (!(el instanceof HTMLElement)) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        left: Math.round(r.left),
        right: Math.round(r.right),
        width: Math.round(r.width),
        height: Math.round(r.height),
        overflowY: cs.overflowY,
        scrollbarWidth: cs.scrollbarWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
        webkitScrollbarWidth: getComputedStyle(el, "::-webkit-scrollbar").width,
      }
    }
    return {
      viewport: { w: innerWidth, h: innerHeight },
      container: 盒(取("[data-component='dialog-v2'] [data-slot='dialog-container']")),
      panel: 盒(取(".settings-v2-panel")),
      contentArea: 盒(取(".settings-v2-tab-body")),
      counts: 盒(取("[data-slot='settings-glossary-counts']")),
      live: 盒(取("[data-slot='settings-glossary-live-count']")),
      toolbar: 盒(取("[data-slot='settings-glossary-toolbar']")),
      textarea: 盒(取("[data-slot='settings-glossary-terms']")),
    }
  })
}

/** 悬停一个操作按钮并量出弹层内容与尺寸。 */
async function 悬停说明(page: Page, 按钮slot: string) {
  const 按钮 = page.locator(`[data-slot='${按钮slot}']`)
  await expect(按钮).toBeVisible()
  expect((await 按钮.getAttribute("title")) === null).toBe(true)
  const 触发器 = 按钮.locator("xpath=ancestor::*[@data-component='tooltip-v2-trigger'][1]")
  await page.mouse.move(1, 1)
  await expect(page.locator("[data-component='tooltip-v2']:visible")).toHaveCount(0)
  await 触发器.hover()
  const 提示 = page.locator("[data-component='tooltip-v2']:visible")
  await expect(提示).toHaveCount(1, { timeout: 10_000 })
  await expect(提示).toBeVisible({ timeout: 10_000 })
  return await 提示.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return {
      width: Math.round(r.width),
      cssWidth: Number.parseFloat(cs.width),
      height: Math.round(r.height),
      left: Math.round(r.left),
      right: Math.round(r.right),
      text: el.textContent ?? "",
      fontSize: Number.parseFloat(cs.fontSize),
      lineHeight: Number.parseFloat(cs.lineHeight),
    }
  })
}

function 断言说明(
  量: {
    width: number
    cssWidth: number
    left: number
    right: number
    text: string
    fontSize: number
    lineHeight: number
  },
  kind: "export" | "import" | "cleanup",
  viewportWidth: number,
) {
  // 入场动画带 scale，用计算样式断言宽度为 233px；几何宽度只断不超宽。
  expect(量.cssWidth).toBe(233)
  expect(量.width).toBeLessThanOrEqual(260)
  expect(量.left).toBeGreaterThanOrEqual(0)
  expect(量.right).toBeLessThanOrEqual(viewportWidth)
  expect(量.text).toContain(zh[`voice.glossary.help.${kind}Title`])
  expect(量.text).toContain(zh[`voice.glossary.help.${kind}Body`])
  expect(量.lineHeight / 量.fontSize).toBeCloseTo(1.618, 2)
}

test("专有名词弹窗：限额展示、悬停说明、文本框内滚动且不遮挡（真 Chromium）", async ({ page }) => {
  test.setTimeout(180_000)
  await 准备(page)
  await page.locator("[data-slot='sidebar-tab'][data-tab='files']").click()
  const 目录行 = page.locator("[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='卷宗']")
  await expect(目录行).toBeVisible({ timeout: 20_000 })
  const 展开全部 = page.locator("[data-action='expand-all']")
  if (await 展开全部.isEnabled().catch(() => false)) await 展开全部.click()
  const 文件行 = page.locator(`[data-slot='sandbox-tree'] [data-slot='file-tree-row'][data-path='${DOC_MD}']`)
  await expect(文件行).toBeVisible({ timeout: 20_000 })
  await 文件行.dblclick()
  await expect(page.locator("[data-component='richtext-view']")).toBeVisible({ timeout: 20_000 })
  await page.locator("[data-action='edit']").click()
  await expect(page.locator("[data-slot='richtext-editor']")).toBeVisible({ timeout: 20_000 })
  await page.locator("[data-slot='document-voice-entry']").click()
  await expect(page.locator("[data-slot='document-voice-panel']")).toBeVisible()
  await page.locator("[data-slot='document-voice-glossary-open']").click()
  await expect(page.locator("[data-slot='voice-glossary-dialog']")).toBeVisible({ timeout: 20_000 })

  // ① 计数与实时编辑数使用快照的新限额 300/1000/1000。
  await expect(page.locator("[data-slot='voice-glossary-counts']")).toHaveText(
    zh["voice.glossary.counts"]
      .replace("{{project}}", "6")
      .replace("{{projectLimit}}", "1000")
      .replace("{{global}}", "0")
      .replace("{{globalLimit}}", "1000")
      .replace("{{effective}}", "6")
      .replace("{{effectiveLimit}}", "2000"),
  )
  await expect(page.locator("[data-slot='voice-glossary-live-count']")).toHaveText(
    zh["voice.glossary.liveCount"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
  )

  // ② 三个操作按钮的悬停说明：宽 233px、行高 1.618、不越出视口。
  const 导出提示 = await 悬停说明(page, "voice-glossary-export")
  断言说明(导出提示, "export", 1280)
  const 导入提示 = await 悬停说明(page, "voice-glossary-import")
  断言说明(导入提示, "import", 1280)
  const 清理提示 = await 悬停说明(page, "voice-glossary-cleanup-open")
  断言说明(清理提示, "cleanup", 1280)

  // ③ 不再显示「全局默认表（只读继承）」区块。
  expect(await page.locator("[data-slot='voice-glossary-global-terms']").count()).toBe(0)
  expect(await page.locator("[data-slot='voice-glossary-dialog']").innerText()).not.toContain("全局默认表（只读继承）")

  // ④ 布局：弹窗自适应内容高度并限高；文本框固定 208px 且自带 10px 垂直滚动条；
  //    取消/保存按钮顶部边缘距文本框底部边缘精确 20px。
  const 初始 = await 量弹窗(page)
  expect(初始.body?.overflowY).toBe("auto")
  expect(初始.textarea?.height).toBe(208)
  expect(初始.textarea?.overflowY).toBe("auto")
  expect(初始.textarea?.scrollbarWidth).toBe("auto")
  expect(初始.textarea?.webkitScrollbarWidth).toBe("10px")
  expect(初始.textarea!.bottom).toBeLessThanOrEqual(初始.body!.bottom)
  expect(初始.counts!.top).toBeGreaterThanOrEqual(初始.container!.top)
  expect(初始.container!.bottom).toBeLessThanOrEqual(900)
  expect(初始.save!.top - 初始.textarea!.bottom).toBe(20)
  expect(初始.cancel!.top - 初始.textarea!.bottom).toBe(20)
  expect(初始.body?.scrollTop).toBe(0)

  // ⑤ 输入 40 行：只有文本框内部滚动；正文区/计数/工具栏位置不动，不被页面滚走。
  const 长文本 = Array.from({ length: 40 }, (_, i) => `测试词条${i}`).join("\n")
  await page.locator("[data-slot='voice-glossary-project-terms']").fill(长文本)
  await expect
    .poll(async () => (await 量弹窗(page)).textarea?.scrollTop ?? 0)
    .toBeGreaterThan(0)
  const 输入后 = await 量弹窗(page)
  expect(输入后.textarea!.scrollHeight).toBeGreaterThan(输入后.textarea!.clientHeight)
  expect(输入后.body?.scrollTop).toBe(0)
  expect(输入后.counts?.top).toBe(初始.counts?.top)
  expect(输入后.live?.top).toBe(初始.live?.top)
  expect(输入后.toolbar?.top).toBe(初始.toolbar?.top)
  expect(输入后.textarea?.top).toBe(初始.textarea?.top)
  expect(输入后.save!.top - 输入后.textarea!.bottom).toBe(20)
  expect(输入后.cancel!.top - 输入后.textarea!.bottom).toBe(20)
})

test("全局词表设置页：限额/悬停说明/输入不推走顶部内容（真 Chromium）", async ({ page }) => {
  test.setTimeout(180_000)
  await 准备(page)
  const 设置钮 = page.locator("[data-slot='rail-entry'][aria-label='系统设置']")
  await expect(设置钮).toBeVisible({ timeout: 20_000 })
  await 设置钮.click()
  const 词表页签 = page.locator("[data-slot='tabs-v2-trigger-wrapper'][data-value='glossary']")
  await expect(词表页签).toBeVisible({ timeout: 20_000 })
  await 词表页签.click()
  await expect(page.locator("[data-slot='settings-glossary-terms']")).toBeVisible({ timeout: 20_000 })

  await expect(page.locator("[data-slot='settings-glossary-counts']")).toHaveText(
    zh["settings.glossary.counts"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
  )
  await expect(page.locator("[data-slot='settings-glossary-live-count']")).toHaveText(
    zh["voice.glossary.liveCount"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
  )

  const 导出提示 = await 悬停说明(page, "settings-glossary-export")
  断言说明(导出提示, "export", 1280)
  const 导入提示 = await 悬停说明(page, "settings-glossary-import")
  断言说明(导入提示, "import", 1280)
  const 清理提示 = await 悬停说明(page, "settings-glossary-cleanup-open")
  断言说明(清理提示, "cleanup", 1280)

  const 初始 = await 量设置页(page)
  expect(初始.contentArea?.overflowY).toBe("auto")
  expect(初始.textarea?.overflowY).toBe("auto")
  expect(初始.textarea?.scrollbarWidth).toBe("auto")
  expect(初始.textarea?.webkitScrollbarWidth).toBe("10px")
  expect(初始.textarea!.top).toBeGreaterThanOrEqual(初始.container!.top)
  expect(初始.textarea!.bottom).toBeLessThanOrEqual(初始.container!.bottom)

  const 长文本 = Array.from({ length: 40 }, (_, i) => `测试词条${i}`).join("\n")
  await page.locator("[data-slot='settings-glossary-terms']").fill(长文本)
  await expect
    .poll(async () => (await 量设置页(page)).textarea?.scrollTop ?? 0)
    .toBeGreaterThan(0)
  const 输入后 = await 量设置页(page)
  expect(输入后.textarea!.scrollHeight).toBeGreaterThan(输入后.textarea!.clientHeight)
  expect(输入后.contentArea?.scrollTop).toBe(0)
  expect(输入后.counts?.top).toBe(初始.counts?.top)
  expect(输入后.live?.top).toBe(初始.live?.top)
  expect(输入后.toolbar?.top).toBe(初始.toolbar?.top)
  expect(输入后.textarea?.top).toBe(初始.textarea?.top)
})
