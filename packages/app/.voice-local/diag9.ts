import { chromium } from "@playwright/test"

const browser = await chromium.launch({
  executablePath: "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe",
  headless: true,
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
page.on("response", (r) => {
  if (r.status() >= 400) console.log("HTTP", r.status(), r.url())
})
await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(8_000)
const row = page.locator("div.group\\/project").filter({ hasText: "FDE学习测试" }).first()
const btn = row.locator("[data-component='home-project-row']")
console.log("row count", await row.count(), "disabled", await btn.getAttribute("disabled"))
await btn.click({ force: true })
await page.waitForTimeout(8_000)
console.log("url after click", page.url())
console.log("session-panel", await page.locator("[data-component='session-panel']").count(), "editor", await page.locator("[contenteditable='true']").count())
console.log((await page.locator("body").innerText()).slice(0, 1200))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/diag9.png", fullPage: true })
await browser.close()
