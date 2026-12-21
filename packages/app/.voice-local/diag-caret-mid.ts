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

// 先在编辑器里放「前|缀」，光标停在中间
await editor.click()
await page.keyboard.type("前缀")
await page.evaluate(() => {
  const ed = Array.from(document.querySelectorAll<HTMLElement>("[contenteditable='true']")).find(
    (el) => el.offsetParent !== null,
  )!
  const text = ed.firstChild!
  const range = document.createRange()
  range.setStart(text, 1)
  range.collapse(true)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
})
console.log("before record:", JSON.stringify(await editor.innerText()))

await page.getByRole("button", { name: "语音输入" }).first().click()
await page.waitForTimeout(6_000)
await page.getByRole("button", { name: "结束语音输入" }).click({ force: true })
await page.waitForTimeout(5_000)
console.log("after insert:", JSON.stringify(await editor.innerText()))
await browser.close()
