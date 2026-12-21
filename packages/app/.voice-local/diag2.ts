import { chromium } from "@playwright/test"

const browser = await chromium.launch({
  executablePath: "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe",
  headless: true,
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(6_000)
const row = page.locator("div.group\\/project").filter({ hasText: "FDE学习测试" }).first()
console.log("rows", await row.count())
const newBtn = row.getByRole("button", { name: "新建会话" })
console.log("new buttons", await newBtn.count())
await newBtn.click({ force: true })
await page.waitForTimeout(10_000)
console.log("url", page.url())
for (const sel of ["[data-component='session-panel']", "[data-component='prompt-input']", "[data-slot='session-tools']", "textarea", "[contenteditable='true']"]) {
  console.log(sel, await page.locator(sel).count())
}
console.log("body", (await page.locator("body").innerText()).slice(0, 800))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/diag2.png", fullPage: true })
await browser.close()
