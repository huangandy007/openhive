// 临时探针（不进仓库）：真浏览器 + 假麦克风 + 假 STT WS，但页面/内核/模型都是真栈。
// 目标：语音定稿后触发真内核 /openhive/voice/proofread，UI 出现校对状态带并把「肌肤」改成「几乎」。
import { chromium } from "@playwright/test"
import { readFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"

const stack = JSON.parse(readFileSync(path.join(tmpdir(), "openhive-real-stack.json"), "utf8"))
const FRONT = `http://127.0.0.1:${stack.front}`
const KERNEL = `http://127.0.0.1:${stack.kernel}`
const COOKIE = `openhive_session=${stack.token}`
const directory = path.join(stack.sandbox, "workspaces", stack.alice)
const server = FRONT
const b64 = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")
const 原句 = "现代工作的特点是肌肤持续不断的上下文切换。"
const 期望 = "现代工作的特点是几乎持续不断的上下文切换。"
const 开始 = "语音输入"
const 停止 = "结束语音输入"

const res = await fetch(`${KERNEL}/api/session?directory=${encodeURIComponent(directory)}`, {
  method: "POST",
  headers: { Cookie: COOKIE, "content-type": "application/json" },
  body: JSON.stringify({ title: "校对UI验收" }),
})
if (!res.ok) throw new Error(`建会话失败 ${res.status}`)
const sessionID = (await res.json()).data.id
console.log("session", sessionID)

const browser = await chromium.launch({
  executablePath: process.env.E2E_BROWSER,
  headless: true,
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"] })
await context.addCookies([{ name: "openhive_session", value: stack.token, url: FRONT }])
const page = await context.newPage()
page.on("console", (m) => {
  console.log("[console]", m.type(), m.text().slice(0, 200))
})
page.on("request", (r) => {
  if (r.url().includes("proofread")) console.log("[req]", r.method(), r.url())
  if (r.url().includes("config")) console.log("[cfg-req]", r.method(), r.url())
})
page.on("response", (r) => {
  if (r.url().includes("proofread")) console.log("[res]", r.status())
})
let wsSeen = false
await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
  wsSeen = true
  ws.onMessage((message) => {
    if (typeof message !== "string") return
    console.log("[ws up]", message)
    if (message !== JSON.stringify({ type: "input_done" })) return
    // 真服务端定稿要几百毫秒；面板靠 100ms 轮询看 finalizing→idle。假后端即时回包会让
    // finalizing 短于一拍、被轮询跳过（真栈验收里反而测不到校对）。延迟 500ms 贴近真实。
    setTimeout(() => {
      ws.send(JSON.stringify({ type: "final", text: 原句 }))
      ws.send(JSON.stringify({ type: "session.closed", reason: "done" }))
    }, 500)
  })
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
  { directory, server, sessionID },
)

await page.goto(`${FRONT}/server/${b64(server)}/session/${sessionID}`)
const 面板 = page.locator('[data-component="session-panel"]')
await 面板.waitFor({ state: "visible", timeout: 60_000 })
const 编辑器 = 面板.locator('[data-component="prompt-input"]')
await 编辑器.waitFor({ state: "visible", timeout: 30_000 })
await 编辑器.click()

// 记录校对状态带的每次出现（checking 可能只持续 1 秒左右）
await page.exposeFunction("__proofreadSeen", (t) => console.log("[strip]", t))
await page.exposeFunction("__previewSeen", (t) => console.log("[preview]", t))
await page.evaluate(() => {
  const 校对 = new Set()
  const 预览 = new Set()
  new MutationObserver(() => {
    const el = document.querySelector('[data-slot="voice-proofread-strip"]')
    const t = el?.textContent ?? ""
    if (t && !校对.has(t)) {
      校对.add(t)
      window.__proofreadSeen(t)
    }
    const p = document.querySelector('[data-slot="voice-preview-strip"]')?.textContent ?? ""
    if (p && !预览.has(p)) {
      预览.add(p)
      window.__previewSeen(p)
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true })
})

// 真模型，预热一次保证不是冷启动
const warm = await fetch(`${KERNEL}/openhive/voice/proofread`, {
  method: "POST",
  headers: { Cookie: COOKIE, "content-type": "application/json" },
  body: JSON.stringify({ text: 原句, providerID: "deepseek", modelID: "deepseek-flash" }),
})
console.log("[warm]", warm.status, JSON.stringify(await warm.json()))

await 面板.getByRole("button", { name: 开始 }).click()
await 面板.locator('[data-slot="voice-preview-strip"]').waitFor({ state: "visible", timeout: 15_000 })
console.log("录音中，wsSeen =", wsSeen)
await 面板.getByRole("button", { name: 停止 }).click()

// 等编辑器出现校对后的文本（真模型往返）；同时状态带应出现 checking 与 corrected
const deadline = Date.now() + 45_000
let text = ""
while (Date.now() < deadline) {
  text = (await 编辑器.textContent()) ?? ""
  if (text.includes("几乎")) break
  await page.waitForTimeout(300)
}
console.log("[editor]", JSON.stringify(text))
console.log("[panel]", (await 面板.innerText()).replace(/\s+/g, " ").slice(0, 500))
const 改过 = text !== 原句
console.log("[result]", 改过 ? "PASS 模型已改动（校对生效）" : `FAIL 原文未变 ${JSON.stringify(text)}`)

// 终态带 2 秒后消失、工具条回来
await page.waitForTimeout(2500)
const strip = await page.locator('[data-slot="voice-proofread-strip"]').count()
const tools = await 面板.locator('[data-slot="session-tools"]').count()
console.log("[after]", { strip, tools })

await browser.close()
process.exit(text !== 原句 ? 0 : 1)
