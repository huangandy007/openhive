import { chromium } from "@playwright/test"

const browser = await chromium.launch({
  executablePath: "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe",
  headless: true,
})
const page = await browser.newPage({ baseURL: "http://127.0.0.1:3012" })
page.on("response", (r) => {
  if (r.status() >= 400) console.log("HTTP", r.status(), r.request().method(), r.url())
})
await page.goto("/")
await page.locator("[data-component='login-page']").waitFor({ timeout: 30_000 })
await page.locator("input[name='policeNo']").fill("020601")
await page.locator("input[name='password']").fill("Deploy-Only-9527!")
await page.locator("button[type='submit']").click()
await page.waitForTimeout(8_000)
console.log("cookies", await page.context().cookies())
console.log("localStorage", await page.evaluate(() => Object.fromEntries(Object.entries(localStorage))))
const probes = await page.evaluate(async () => {
  const out: any = {}
  for (const [name, url] of [
    ["me-same", "/openhive/auth/me"],
    ["health-direct", "http://localhost:4711/global/health"],
    ["health-direct-ip", "http://127.0.0.1:4711/global/health"],
    ["session-direct", "http://localhost:4711/session?directory=/"],
  ] as const) {
    try {
      const r = await fetch(url, { credentials: "include" })
      out[name] = { status: r.status, body: (await r.text()).slice(0, 200) }
    } catch (e) {
      out[name] = { error: String(e) }
    }
  }
  return out
})
console.log(JSON.stringify(probes, null, 2))
await browser.close()
