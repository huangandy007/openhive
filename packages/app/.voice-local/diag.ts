import { chromium } from "@playwright/test"

const browser = await chromium.launch({
  executablePath: "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe",
  headless: true,
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
page.on("console", (m) => console.log("console", m.type(), m.text()))
page.on("pageerror", (e) => console.log("pageerror", e.message))
page.on("response", (r) => {
  if (r.url().includes("/openhive/auth")) console.log("resp", r.status(), r.url())
})
await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(10_000)
console.log("url", page.url())
console.log("login-page", await page.locator("[data-component='login-page']").count())
console.log("login-error", JSON.stringify(await page.locator("[data-slot='login-error']").innerText().catch(() => "none")))
console.log("session-panel", await page.locator("[data-component='session-panel']").count())
console.log("prompt-input", await page.locator("[data-component='prompt-input']").count())
console.log("body", (await page.locator("body").innerText()).slice(0, 1200))
await page.screenshot({ path: "D:/project/study/openhive/openhive/packages/app/.voice-local/diag.png", fullPage: true })
await browser.close()
