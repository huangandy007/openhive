// 临时探针（不进仓库）：只读地验证「右栏 AI 输入框发消息」在真栈上能否走通。
import { chromium } from "@playwright/test"
import { readFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"

const stack = JSON.parse(readFileSync(path.join(tmpdir(), "openhive-real-stack.json"), "utf8"))
const FRONT = `http://127.0.0.1:${stack.front}`
const KERNEL = `http://127.0.0.1:${stack.kernel}`
const COOKIE = `openhive_session=${stack.token}`
const directory = path.join(stack.sandbox, "workspaces", stack.alice)
const b64 = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")

const res = await fetch(`${KERNEL}/api/session?directory=${encodeURIComponent(directory)}`, {
  method: "POST",
  headers: { Cookie: COOKIE, "content-type": "application/json" },
  body: JSON.stringify({ title: "右栏探针" }),
})
if (!res.ok) throw new Error(`建会话失败 ${res.status}: ${await res.text()}`)
const sessionID = (await res.json()).data.id
console.log("[session]", sessionID)

const browser = await chromium.launch({
  executablePath: process.env.E2E_BROWSER,
  headless: true,
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"] })
await context.addCookies([{ name: "openhive_session", value: stack.token, url: FRONT }])
const page = await context.newPage()
page.on("console", (m) => {
  const t = m.text()
  if (m.type() === "error" || /model|provider|告警|warn/i.test(t)) console.log("[console]", m.type(), t.slice(0, 300))
})
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 300)))
let posted = 0
page.on("request", (r) => {
  if (r.method() === "POST") {
    posted++
    console.log("[post]", r.url())
  }
})
page.on("response", async (r) => {
  if (r.request().method() === "POST") console.log("[post-res]", r.status(), r.url())
})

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
    localStorage.setItem(
      "opencode.window.browser.dat:tabs",
      JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
    )
  },
  { directory, server: FRONT, sessionID },
)

await page.goto(`${FRONT}/server/${b64(FRONT)}/session/${sessionID}`)
const 面板 = page.locator('[data-component="session-panel"]')
await 面板.waitFor({ state: "visible", timeout: 60_000 })
const 编辑器 = 面板.locator('[data-component="prompt-input"]')
await 编辑器.waitFor({ state: "visible", timeout: 30_000 })
console.log("[panel-before]", (await 面板.innerText()).replace(/\s+/g, " ").slice(0, 400))

// 等模型解析出来（底栏模型钮的文案不再是「选择模型」占位）
const 模型钮 = 面板.locator('[data-action="prompt-model"]')
await 模型钮.waitFor({ state: "visible", timeout: 60_000 })
let 模型文案 = ""
const 模型期限 = Date.now() + 60_000
while (Date.now() < 模型期限) {
  模型文案 = (await 模型钮.innerText()).replace(/\s+/g, " ").trim()
  if (模型文案 && 模型文案 !== "选择模型") break
  await page.waitForTimeout(200)
}
console.log("[model-label]", JSON.stringify(模型文案))

await 编辑器.click()
await page.keyboard.type("请只回复两个字：收到")
const 发送按钮 = 面板.locator('[data-action="prompt-submit"]')
console.log("[submit-btn]", await 发送按钮.count(), await 发送按钮.first().isEnabled().catch(() => "?"))
await 发送按钮.first().click().catch((e) => console.log("[click-err]", String(e).slice(0, 200)))
await page.waitForTimeout(2000)
const toast = await page.evaluate(() =>
  [...document.querySelectorAll('[role="status"], [data-slot*="toast"], [data-component*="toast"]')]
    .map((n) => n.textContent)
    .join(" | "),
)
console.log("[toast]", JSON.stringify(toast))
console.log("[body-hit]", await page.evaluate(() => {
  const t = document.body.innerText
  const i = t.indexOf("模型")
  return i === -1 ? "" : t.slice(Math.max(0, i - 80), i + 120).replace(/\s+/g, " ")
}))

const deadline = Date.now() + 60_000
let text = ""
while (Date.now() < deadline) {
  text = (await 面板.innerText()).replace(/\s+/g, " ")
  if (text.includes("收到") && text.indexOf("收到") !== text.lastIndexOf("收到")) break
  await page.waitForTimeout(500)
}
console.log("[panel-after]", text.slice(0, 600))
console.log("[result]", text.includes("收到") ? "PASS 助手已回复" : "FAIL 无回复")
console.log("[posted]", posted)

await browser.close()
