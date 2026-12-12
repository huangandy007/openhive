import { defineConfig, devices } from "@playwright/test"

const port = Number(process.env.PLAYWRIGHT_PORT ?? 3000)
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${port}`
const serverHost = process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"
const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const command = `bun run dev -- --host 0.0.0.0 --port ${port}`
const reuse = !process.env.CI
const workers = Number(process.env.PLAYWRIGHT_WORKERS ?? (process.env.CI ? 5 : 0)) || undefined
/**
 * 顶层要挡掉的东西（值不变，提成常量给下面的 project 复用）：
 * `real-stack/**` 必须挡在外面（2026-10-26 实测）：那 40 个 spec 读的是
 * `tmpdir()/openhive-real-stack.json`，要求**真内核 ＋ 真 PG** 已经在 `3010` 上；
 * 而本份配置的 `webServer` 只起一个**空 Vite**（后端由各 spec 自己 mock 掉）。
 * 混在一起时 `bun run test:e2e` 会把它们一并收集（改动前：226 条里 115 条属真栈，
 * 都会红）——真栈有自己的配置：`e2e/real-stack/playwright.config.ts`。
 */
const testIgnore = [
  process.env.OPENCODE_PERFORMANCE === "1" ? "performance/**/*.test.ts" : "performance/**",
  "real-stack/**",
]
export default defineConfig({
  testDir: "./e2e",
  testIgnore,
  outputDir: "./e2e/test-results",
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: process.env.PLAYWRIGHT_FULLY_PARALLEL === "1",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers,
  reporter: [["html", { outputFolder: "e2e/playwright-report", open: "never" }], ["line"]],
  webServer: {
    command,
    url: baseURL,
    reuseExistingServer: reuse,
    timeout: 120_000,
    env: {
      VITE_OPENCODE_SERVER_HOST: serverHost,
      VITE_OPENCODE_SERVER_PORT: serverPort,
    },
  },
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      // 025 T010：语音 spec 要假麦克风参数，独立成 `chromium-voice`；默认这组必须把它挡掉，
      // 否则同一条用例会被两个 project 各跑一遍（quickstart §2 的判据）。
      testIgnore: [...testIgnore, "voice/**"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium-voice",
      testMatch: /voice\/.*\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
          // 本机（2026-12）没装 1.59.1 期望的 chromium 1217，只有 1234；CI 不设
          // `E2E_BROWSER` ⇒ 这一项不出现，行为与上游完全一致（同 `right-pane-unavailable.spec.ts`）。
          ...(process.env.E2E_BROWSER ? { executablePath: process.env.E2E_BROWSER } : {}),
        },
        permissions: ["microphone"],
      },
    },
  ],
})
