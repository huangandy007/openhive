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
await page.waitForTimeout(8_000)
const data = await page.evaluate(async () => {
  const r = await fetch("/api/session?limit=10&order=desc", { credentials: "include" })
  return { status: r.status, body: await r.text() }
})
console.log("sessions status", data.status)
console.log(data.body.slice(0, 3000))
await browser.close()
