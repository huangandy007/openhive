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
const html = await page.getByText("FDE学习测试", { exact: true }).first().evaluate((el) => {
  let cur: Element | null = el
  for (let i = 0; i < 4 && cur; i++) cur = cur.parentElement
  return cur?.outerHTML.slice(0, 3000) ?? ""
})
console.log(html)
await browser.close()
