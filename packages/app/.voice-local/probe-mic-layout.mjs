// 临时探针（不进仓库）：真栈量「麦克风在发送钮左侧、两者间距 18px」。
import { chromium } from "@playwright/test"
import { readFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"

const stack = JSON.parse(readFileSync(path.join(tmpdir(), "openhive-real-stack.json"), "utf8"))
const FRONT = `http://127.0.0.1:${stack.front}`
const KERNEL = `http://127.0.0.1:${stack.kernel}`
const directory = path.join(stack.sandbox, "workspaces", stack.alice)
const b64 = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")

// ready 文件里的 token 只有 2 小时寿命；过期后建会话会 401。每次现登一次拿新 cookie。
const 登录 = await fetch(`${KERNEL}/openhive/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ policeNo: stack.policeNo, password: stack.password }),
})
if (!登录.ok) throw new Error(`登录失败 ${登录.status}`)
const token = /openhive_session=([^;]+)/.exec(登录.headers.get("set-cookie") ?? "")?.[1]
if (!token) throw new Error("登录响应没有 openhive_session cookie")
const COOKIE = `openhive_session=${token}`

const res = await fetch(`${KERNEL}/api/session?directory=${encodeURIComponent(directory)}`, {
  method: "POST",
  headers: { Cookie: COOKIE, "content-type": "application/json" },
  body: JSON.stringify({ title: "麦克风布局探针" }),
})
if (!res.ok) throw new Error(`建会话失败 ${res.status}`)
const sessionID = (await res.json()).data.id

const browser = await chromium.launch({
  executablePath: process.env.E2E_BROWSER,
  headless: true,
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"] })
await context.addCookies([{ name: "openhive_session", value: token, url: FRONT }])
const page = await context.newPage()
page.on("console", (m) => {
  if (m.type() === "error") console.log("[console]", m.text().slice(0, 300))
})

await page.addInitScript(
  ({ directory, server, sessionID }) => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
    )
    localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem(
      "opencode.global.dat:server",
      JSON.stringify({ projects: { local: [{ worktree: directory, expanded: true }] }, lastProject: { local: directory } }),
    )
    localStorage.setItem(
      "opencode.window.browser.dat:tabs",
      JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
    )
  },
  { directory, server: FRONT, sessionID },
)

await page.goto(`${FRONT}/server/${b64(FRONT)}/session/${sessionID}`)
const 面板 = page.locator('[data-component="session-panel"]')
await 面板.waitFor({ state: "visible", timeout: 60_000 })

const 麦克风 = 面板.locator('button[aria-label="语音输入"], button[aria-label="Voice input"]')
await 麦克风.waitFor({ state: "visible", timeout: 30_000 })
const 发送 = 面板.locator('[data-action="prompt-submit"]')
await 发送.waitFor({ state: "visible", timeout: 30_000 })

const 几何 = await page.evaluate(() => {
  const mic = document.querySelector('button[aria-label="语音输入"], button[aria-label="Voice input"]')
  const send = document.querySelector('[data-action="prompt-submit"]')
  if (!mic || !send) return { ok: false, why: "缺元素" }
  const m = mic.getBoundingClientRect()
  const s = send.getBoundingClientRect()
  const 工具行 = send.parentElement
  return {
    ok: true,
    mic: { left: m.left, right: m.right, top: m.top, bottom: m.bottom, w: m.width, h: m.height },
    send: { left: s.left, right: s.right, top: s.top, bottom: s.bottom, w: s.width, h: s.height },
    间隔: s.left - m.right,
    // 麦克风包在尾部槽里：槽是工具栏 row 的最后一个「非发送钮」子元素，且紧挨发送钮。
    尾部槽在发送钮左侧: mic.parentElement?.parentElement === 工具行 && mic.parentElement?.nextElementSibling === send,
    垂直居中差: Math.abs((m.top + m.bottom) / 2 - (s.top + s.bottom) / 2),
    视图宽: window.innerWidth,
    右栏宽: document.querySelector("[data-slot='three-pane-right']")?.getBoundingClientRect().width ?? null,
  }
})
console.log("[几何]", JSON.stringify(几何, null, 2))
const pass =
  几何.ok &&
  几何.mic.right <= 几何.send.left &&
  几何.间隔 >= 16 &&
  几何.间隔 <= 20 &&
  几何.尾部槽在发送钮左侧 &&
  几何.垂直居中差 <= 1
console.log("[result]", pass ? "PASS 麦克风在发送钮左侧、间距 18±2px" : "FAIL")

// 窄栏回归（右栏拖到下限 240）：加了尾部槽后左侧控件组更窄，复量重叠与命中。
const 量窄栏 = () =>
  page.evaluate(() => {
    const aside = document.querySelector("[data-slot='three-pane-right']")
    if (!aside) return { ok: false, why: "右栏没了" }
    const mic = aside.querySelector('button[aria-label="语音输入"], button[aria-label="Voice input"]')
    const send = aside.querySelector("[data-action='prompt-submit']")
    const model = aside.querySelector("[data-action='prompt-model']")
    if (!mic || !send || !model) return { ok: false, why: "缺元素" }
    const 盒 = (el) => {
      const b = el.getBoundingClientRect()
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width, h: b.height }
    }
    const 命中 = (el) => {
      const b = el.getBoundingClientRect()
      const 栈 = document.elementsFromPoint(b.left + b.width / 2, b.top + b.height / 2)
      const 归谁 = 栈.map((n) => n.closest("[data-action], button[aria-label]")).find((n) => n !== null)
      return 归谁?.getAttribute("data-action") ?? 归谁?.getAttribute("aria-label") ?? null
    }
    const m = 盒(mic)
    const s = 盒(send)
    const mo = 盒(model)
    return {
      ok: true,
      栏宽: aside.getBoundingClientRect().width,
      mic: m,
      send: s,
      间隔: s.left - m.right,
      模型发送重叠: Math.min(mo.right, s.right) - Math.max(mo.left, s.left),
      发送钮中心归谁: 命中(send),
      麦克风中心归谁: 命中(mic),
    }
  })

// 拖右栏左侧手柄到 240（同 right-pane-narrow-submit-real.spec.ts 的手法）。
let 窄 = { ok: false, why: "未拖" }
for (let i = 0; i < 6; i++) {
  const 当前 = await page.evaluate(() => {
    const aside = document.querySelector("[data-slot='three-pane-right']")
    return aside ? Math.round(aside.getBoundingClientRect().width) : -1
  })
  if (Math.abs(当前 - 240) <= 1) break
  const 手柄 = page.locator("[data-slot='three-pane-right-group'] [data-component='resize-handle']")
  const 盒 = await 手柄.boundingBox().catch(() => null)
  if (!盒) {
    窄 = { ok: false, why: "手柄没找到", 当前 }
    break
  }
  const cx = 盒.x + 盒.width / 2
  const cy = 盒.y + 盒.height / 2
  const 步 = Math.max(-200, Math.min(200, 当前 - 240))
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  for (let k = 1; k <= 8; k++) {
    await page.mouse.move(cx + (步 * k) / 8, cy)
    await page.waitForTimeout(20)
  }
  await page.mouse.up()
  await page.waitForTimeout(120)
}
窄 = await 量窄栏()
console.log("[窄栏]", JSON.stringify(窄, null, 2))
const 窄过 =
  窄.ok &&
  窄.间隔 >= 16 &&
  窄.间隔 <= 20 &&
  窄.模型发送重叠 <= 0 &&
  窄.发送钮中心归谁 === "prompt-submit" &&
  窄.麦克风中心归谁 === "语音输入"
console.log("[窄栏结果]", 窄过 ? "PASS 240px 下发送/麦克风都没有被模型钮盖住" : "FAIL")

await browser.close()
process.exit(pass && 窄过 ? 0 : 1)

