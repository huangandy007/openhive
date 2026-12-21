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
  ],
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
page.on("websocket", (ws) => {
  if (!ws.url().includes("/stt/")) return
  ws.on("framereceived", (f) => {
    if (typeof f.payload === "string" && f.payload.includes('"final"')) console.log("WS FINAL", f.payload)
  })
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
const editor = page.locator("[contenteditable='true']:visible").first()
await editor.waitFor({ timeout: 30_000 })

// 复现用户路径：不点输入框，直接点麦克风
await page.getByRole("button", { name: "语音输入" }).first().click()
await page.waitForTimeout(6_000)
await page.getByRole("button", { name: "结束语音输入" }).click({ force: true })
await page.waitForTimeout(5_000)

const state = await page.evaluate(() => {
  const eds = Array.from(document.querySelectorAll<HTMLElement>("[contenteditable='true']"))
  const visible = eds.find((el) => el.offsetParent !== null)
  const sel = window.getSelection()
  const active = document.activeElement as HTMLElement | null
  return {
    editorCount: eds.length,
    activeTag: active?.tagName,
    activeLabel: active?.getAttribute("aria-label"),
    activeInsideEditor: visible ? visible.contains(active) : null,
    rangeCount: sel?.rangeCount ?? 0,
    anchorInsideEditor: visible && sel?.anchorNode ? visible.contains(sel.anchorNode) : null,
    anchorTag: sel?.anchorNode?.nodeName,
    collapsed: sel && sel.rangeCount > 0 ? sel.getRangeAt(0).collapsed : null,
    editorText: visible?.innerText ?? null,
    toastVisible: document.body.innerText.includes("文字插入失败"),
  }
})
console.log("STATE", JSON.stringify(state, null, 2))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/diag-insert.png", fullPage: true })
await browser.close()
