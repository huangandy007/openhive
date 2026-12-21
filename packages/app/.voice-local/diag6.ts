import { chromium } from "@playwright/test"

const browser = await chromium.launch({
  executablePath: "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe",
  headless: true,
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
page.on("console", (m) => console.log("console", m.type(), m.text()))
page.on("pageerror", (e) => console.log("pageerror", e.message))
await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(6_000)
const row = page.locator("div.group\\/project").filter({ hasText: "FDE学习测试" }).first()
await row.getByRole("button", { name: "新建会话" }).click({ force: true })
const editor = page.locator("[contenteditable='true']").first()
await editor.waitFor({ timeout: 30_000 })
await editor.click()
await editor.pressSequentially("测试语音入口")
await editor.press("Enter")
await page.waitForTimeout(15_000)
console.log("url", page.url())
for (const sel of ["[data-component='session-panel']", "[data-slot='session-tools']", "[contenteditable='true']", "button[aria-label='语音输入']", "button[aria-label='结束语音输入']"]) {
  console.log(sel, await page.locator(sel).count())
}
console.log("body", (await page.locator("body").innerText()).slice(0, 1000))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/diag6.png", fullPage: true })
await browser.close()
