import { chromium } from "@playwright/test"

const executablePath = "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe"
const audioFile = "D:/stt-server/models/models/iic/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-online/example/asr_example.wav"

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${audioFile}`,
    "--autoplay-policy=no-user-gesture-required",
  ],
})
const context = await browser.newContext({ baseURL: "http://127.0.0.1:3012" })
const page = await context.newPage()
const logs: string[] = []
page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`))
page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`))
const wsMessages: string[] = []
page.on("websocket", (ws) => {
  if (!ws.url().includes("/stt/")) return
  console.log("WS OPEN", ws.url())
  ws.on("framesent", (f) => {
    if (typeof f.payload === "string") wsMessages.push(`SENT ${f.payload}`)
  })
  ws.on("framereceived", (f) => {
    if (typeof f.payload === "string") {
      wsMessages.push(`RECV ${f.payload}`)
      console.log("WS RECV", f.payload)
    }
  })
  ws.on("close", () => console.log("WS CLOSE"))
})

await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(6_000)

const row = page.locator("div.group\\/project").filter({ hasText: "FDE学习测试" }).first()
await row.locator("[data-component='home-project-row']").click({ force: true })
await page.waitForTimeout(2_000)
await page.getByText("测试语音入口", { exact: true }).last().click()
await page.waitForTimeout(5_000)
console.log("url after session click", page.url())
const editor = page.locator("[contenteditable='true']:visible").first()
await editor.waitFor({ timeout: 30_000 })
console.log("session url", page.url())
const voice = page.getByRole("button", { name: "语音输入" })
console.log("voice buttons:", await voice.count(), "visible:", await voice.first().isVisible())
// 与 e2e 场景 4 同款前置：真实用户先把光标放进输入框再点麦克风
await editor.click()
await voice.first().click()
await page.locator("[data-slot='voice-preview-strip']").waitFor({ timeout: 20_000 })
console.log("recording; preview visible")
await page.waitForTimeout(9_000)
const preview = await page.locator("[data-slot='voice-preview-text']").innerText().catch(() => "")
console.log("preview:", JSON.stringify(preview))
await page.getByRole("button", { name: "结束语音输入" }).click()
await page.waitForTimeout(6_000)
console.log("prompt text:", JSON.stringify(await editor.innerText().catch(() => "")))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/check.png", fullPage: true })
console.log("ws messages:", wsMessages.slice(-12).join("\n"))
console.log("recent logs:", logs.slice(-10).join("\n"))
await browser.close()
