/**
 * 025 语音转写 · US4 右栏几何（T017，真 Chromium）。
 *
 * ## 这一层补的是什么
 *
 * T016 让「常用操作」卡片行只在 **0 轮**渲染、≥1 轮收进 `session-tools` 右端的「常用」菜单。
 * 本 spec 在真实 1280×800 布局下量它释放出来的高度，并钉住 FR-040 的「输入框不移动」：
 *
 * - 用例 A：同一会话 0 轮量 `H0`、≥1 轮量 `H1`（都是 `[data-slot="session-turns"]` 的
 *   `clientHeight`），断言 `H1 - H0 >= 70`。这是 spec D14 定的**可测代理**——该元素是
 *   `flex-1`，卡片行收起释放的高度全部转成消息区高度。
 * - 用例 B：录音前/中/后量 `[data-component="prompt-input-v2"]` 的上沿 `A1/A2/A3`，三者必须
 *   整数像素相等；录音中预览带高 39–41、`session-tools` 不在 DOM。
 * - 两态都点一次 021「更多」菜单里的技能，断言它真的把句子写进输入框（不是只有个空按钮）。
 *
 * ## 选择器从哪来（不猜）
 *
 * - `[data-component="session-panel"]`：右栏根（同 `voice.spec.ts`）。
 * - `[data-slot="session-turns"]`：消息区滚动盒（`session-panel.tsx:1136`）。
 * - `[data-slot="session-tools"]` / `[data-slot="voice-preview-strip"]`：录音期互斥的同一槽位。
 * - `[data-component="prompt-input-v2"]`：输入框表单；`[data-component="prompt-input"]` 是其中的
 *   contenteditable（`voice.spec.ts` 已用它做断言）。
 * - `[data-slot="skills-more"]` / `[data-slot="skill-more-item"][data-skill="…"]`：021「更多」技能菜单触发器与条目。
 * - `[data-slot="card-row"]`：卡片行（T016；≥1 轮时常用卡片收进「更多」菜单）。
 *
 * ## 投影夹具（为什么必须拦模块、而不是走 route mock）
 *
 * ⚠️ 本仓 `MANIFESTS` 的 `cards` 今天**全为空**（`capabilities.ts` 有意：006 只造机制、内容归 P0）。
 * 卡片行没有卡时只有标题与内边距（48px），「收起释放 ≥70px」这条判据在空内容下**不可达**。
 *
 * 而 `projection.common` 没有服务端来源：`ai-session-slot.tsx:354` 直接
 * `projectCapabilities(MANIFESTS, …)`，`MANIFESTS` 是静态 import。要让 e2e 拿到「有卡」的
 * 生产布局，只能用 Vite dev server 的模块出口做夹具：拦截 `/src/ai-session/capabilities.ts`，
 * 在模块求值末尾往通用清单追加两张常用卡。这是**测试侧注入**，不改 `src`；它模拟的正是
 * P0 把内容落进 `MANIFESTS` 后的布局。收紧判据的「0 轮卡片行在、≥1 轮卡片行不在」互斥断言
 * 仍然独立成立 —— 它不依赖卡片内容。
 *
 * P0 真正落卡后，本夹具可删（断言本身不需要它）；删之前不要放宽 ≥70。
 *
 * ## 021 快捷条为什么要在本 spec 里补两处 mock
 *
 * 仓库里没有现成的技能快捷条 e2e；这两个钮的数据来自生产出口
 * `GET /openhive/project/assets?projectId=…`（`enable-state.ts` 的 `bind`）。要让它真渲染，
 * 必须先有「当前项目」：本 spec 用 initScript 写 `openhive_project` cookie ＋ mock
 * `GET /openhive/project` 清单让 `workspace-entry` 还原当前项目。这是产品的真实取数路径，
 * 不是给测试开的后门。
 *
 * ## LEARNINGS
 *
 * - `#005-32`：几何只在真浏览器量；happy-dom 的零矩形不参与。
 * - `#013-12`：DOM「不存在」用 `toHaveCount(0)` / 布尔比较，不用 `toBeNull()`。
 * - `#006-30`：右栏是「外层滚动盒 ＋ 内层内容盒」两个盒子；这里量的是**外层**
 *   `[data-slot="session-turns"]` 的 `clientHeight`（内容盒 `session-turns-content` 不参与）。
 * - 不用 `waitForTimeout`（`e2e/AGENTS.md`）：等的是卡片行 / 菜单 / 预览带这些 UI 状态。
 */

import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { dict as zh } from "../../src/i18n/zh"
import { mockOpenCodeServer } from "../utils/mock-server"

const directory = "C:/OpenHive/VoiceGeometryE2E"
const projectID = "proj_voice_geom"
const sessionID = "ses_voice_geom"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

/** 任务口径：1280×800。 */
const 视口 = { width: 1280, height: 800 }

/** 会话面板（右栏）。语音 UI 全在它里面，所有定位先收进这里。 */
const 面板 = (page: Page) => page.locator('[data-component="session-panel"]')
/** 消息区外层滚动盒——D14 的高度代理就量它。 */
const 轮次区 = (page: Page) => 面板(page).locator('[data-slot="session-turns"]')
/** 输入框表单（视觉上的输入框上沿）。 */
const 输入框 = (page: Page) => 面板(page).locator('[data-component="prompt-input-v2"]')
/** 输入框的 contenteditable（021 预填断言读它）。 */
const 编辑器 = (page: Page) => 面板(page).locator('[data-component="prompt-input"]')
const 工具条 = (page: Page) => 面板(page).locator('[data-slot="session-tools"]')
const 预览带 = (page: Page) => 面板(page).locator('[data-slot="voice-preview-strip"]')

/** 021 技能快捷条的固定组技能（`skill-buttons.ts` 的 `固定快捷技能名`）。 */
const 固定技能 = "专案内勤"
/** 点击技能钮后应写进输入框的整句（`skill-drop.ts` 的 `技能句子`）。 */
const 技能预填 = `请使用“${固定技能}”技能帮我：`

/**
 * 投影夹具：两张 `layer: "common"` 的卡（形状照 `InstructionCard`）。
 *
 * 句子刻意避开状态机三个特殊分支（`!` / 整句 `/…` / 空白领起的 `@…`，见 `capabilities.ts`
 * 的 `prompt` 注释）——即使本 spec 不点它们，也别让夹具本身是个坏样本。
 */
const 常用卡夹具 = [
  { label: "资金流向分析", prompt: "分析资金流向：", layer: "common" },
  { label: "关联账户", prompt: "找出关联账户：", layer: "common" },
] as const

/**
 * 在 Vite 模块出口追加常用卡（详见文件头「投影夹具」）。
 *
 * 必须在 `mockOpenCodeServer` **之后**注册：它先注册了全通配兜底路由，Playwright 后注册先匹配，
 * 这一条才轮得到。匹配不到时不会静默失败——用例 A 会因卡片数不是 2 当场红。
 */
async function 注入常用卡夹具(page: Page) {
  await page.route(/\/src\/ai-session\/capabilities\.ts(\?.*)?$/, async (route) => {
    const 响应 = await route.fetch()
    const 源 = await 响应.text()
    // 模块已求值到 `export const MANIFESTS`，追加的语句在同一模块作用域执行。
    const 追加 = `\nMANIFESTS[0].capabilities[0].cards.push(...${JSON.stringify(常用卡夹具)});\n`
    await route.fulfill({ response: 响应, body: 源 + 追加 })
  })
}

/** 一条用户消息（v1 legacy 分页的 `{ info, parts }` 包封，`fetchMessages` 直接读 `info`）。 */
const 用户消息 = {
  info: {
    id: "msg_voice_geom_user",
    sessionID,
    role: "user",
    time: { created: 1700000000000 },
    agent: "build",
    model: { providerID: "opencode", modelID: "test" },
    summary: { diffs: [] },
  },
  parts: [
    {
      id: "prt_voice_geom_user_text",
      sessionID,
      messageID: "msg_voice_geom_user",
      type: "text",
      text: "这是一个已有轮次的会话。",
    },
  ],
}

/** 021 的启用状态回包（形状由 `enable-api.ts` 的 `解析状态` 校验）。 */
const 启用状态 = {
  enabled: [],
  enabledCount: 0,
  limit: 20,
  auto: [],
  autoDelivery: true,
  canManage: true,
  skills: [
    { name: 固定技能, location: ".opencode/skills/专案内勤/SKILL.md", description: "专案内勤技能简要说明" },
    { name: "话单分析", location: ".opencode/skills/话单分析/SKILL.md", description: "碰撞话单共同联系人" },
    { name: "资金分析", location: ".opencode/skills/资金分析/SKILL.md", description: "汇总资金流向" },
    { name: "关系图谱", location: ".opencode/skills/关系图谱/SKILL.md", description: "梳理人物关系" },
  ],
  shadowed: [],
  usage: {},
}

/**
 * 准备一个「已登录 ＋ 右栏会话可见 ＋ 当前项目已还原」的页面。
 *
 * `轮次()` 读的是会话消息；`轮次数` 由测试的闭包控制，翻转后 `page.reload()` 即可在同一会话里
 * 换到 ≥1 轮状态。
 */
async function 准备页面(page: Page, options: { 轮次数: () => number }) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "voice-geometry-e2e",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: { test: { id: "test", name: "Test", limit: { context: 200_000 } } },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "test" },
    },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID,
        directory,
        title: "几何验收会话",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: options.轮次数() > 0 ? [用户消息] : [] }),
  })

  // 投影夹具必须在 mock 兜底之后注册（后注册先匹配）。
  await 注入常用卡夹具(page)

  // 身份 mock 必须**后注册**（Playwright 路由后注册先匹配）：`mockOpenCodeServer` 对
  // `/openhive/*` 走 `route.fallback()` / 空对象，这条才盖得住它。
  await page.route("**/openhive/auth/me", (route) =>
    route.fulfill({
      json: {
        id: "user-1",
        policeNo: "000001",
        name: "测试民警",
        isAdmin: false,
        mustChangePw: false,
        governance: [],
        features: { voice: true },
      },
    }),
  )

  // 当前项目的清单（`workspace-entry` 的 `拉清单并还原` 读完清单后按 cookie 还原）。
  await page.route("**/openhive/project", (route) =>
    route.fulfill({
      json: [{ id: projectID, name: "voice-geometry-e2e", type: "private", lastAccessedAt: 1700000000000, directory }],
    }),
  )

  // 021：启用状态（固定组技能 ＋ 其余技能），点击后的记使用回包同一条路由。
  await page.route("**/openhive/project/assets**", (route) =>
    route.fulfill({
      json: route.request().method() === "POST" ? { recorded: true } : 启用状态,
    }),
  )

  // 假麦克风由 `chromium-voice` project 的 launchOptions 提供；这里只挂假 STT 后端。
  await page.routeWebSocket(/stt\/ws\/transcribe/, (ws) => {
    ws.onMessage((message) => {
      // 上行音频是 ArrayBuffer；只认 `input_done` 文本帧。收尾只回 `session.closed`，
      // 不插任何文字（本 spec 只量布局，不需要 final）。
      if (typeof message !== "string") return
      if (message !== JSON.stringify({ type: "input_done" })) return
      ws.send(JSON.stringify({ type: "session.closed", reason: "done" }))
    })
  })

  await page.addInitScript(
    ({ directory, server, projectID }) => {
      localStorage.setItem(
        "settings.v3",
        // 右上角「标签页功能介绍」浮层会盖住右栏输入框（实测），钉死关闭。
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
      )
      // 界面文案中文（产品面向民警）。
      localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: "zh" }))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: "ses_voice_geom" }]),
      )
      // 让 `workspace-entry` 启动时还原当前项目 ⇒ `enablement.bind` 才会拉 021 的技能清单。
      document.cookie = `openhive_project=${projectID}; Path=/; SameSite=Lax`
    },
    { directory, server, projectID },
  )

  await page.setViewportSize(视口)
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expect(面板(page)).toBeVisible({ timeout: 30_000 })
}

/** 量外层滚动盒的 `clientHeight`（整数）。字体先 ready，避免量到字体替换中的高度。 */
async function 量轮次区高(page: Page) {
  await page.evaluate(() => document.fonts.ready)
  return 轮次区(page).evaluate((element) => (element as HTMLElement).clientHeight)
}

/** 量输入框上沿（取整像素；量不到就是挂具坏了，直接抛）。 */
async function 量输入框上沿(page: Page) {
  const 盒 = await 输入框(page).boundingBox()
  if (盒 === null) throw new Error('没量到输入框（[data-component="prompt-input-v2"]）')
  return Math.round(盒.y)
}

/** 打开右端「更多」技能菜单并返回浮层定位器。 */
async function 打开更多技能菜单(page: Page) {
  const 更多 = 面板(page).locator('[data-slot="skills-more"]')
  await expect(更多).toBeVisible()
  await expect(更多).toBeEnabled()
  await 更多.click()
  const 菜单 = page.locator('[data-component="menu-v2-content"][data-slot="skills-more-content"]')
  await expect(菜单).toBeVisible()
  return 菜单
}

/**
 * 021 技能更多菜单：选一项，点完输入框里真有那句话。
 *
 * 不清空输入框——两处调用都在「本态的量取已经结束」之后（0 轮那次紧接着 `page.reload()`
 * 会清空；≥1 轮那次是本用例最后一步）。实测：contenteditable 里 `Control+a` 不生效，
 * 补一次 `Backspace` 只吃掉末尾一个字符，反而制造假红。
 */
async function 断言技能快捷条可用(page: Page, 技能名 = 固定技能, 预期 = 技能预填) {
  const 内联 = 面板(page).locator(
    `[data-slot="session-tools-skill-inline"] [data-skill="${技能名}"]`,
  )
  if ((await 内联.count()) > 0) {
    await expect(内联).toBeVisible()
    await 内联.click()
  } else {
    const 菜单 = await 打开更多技能菜单(page)
    const 项 = 菜单.locator(`[data-slot="skill-more-item"][data-skill="${技能名}"]`)
    await expect(项).toBeVisible()
    await 项.click()
  }
  await expect(编辑器(page)).toHaveText(预期)
}

test.describe("025 右栏几何（US4 · T017）", () => {
  test("[FR-041][FR-042] 用例 A：0 轮 vs ≥1 轮消息区净增 ≥70px；021 快捷条两态都可点", async ({ page }) => {
    // 「可点且不报错」的后半句：Playwright 默认**不会**因页面未捕获异常判失败，
    // 必须自己收 `pageerror` 并在收尾断言为空（同 `voice.spec.ts` 场景 6a/6b）。
    const 页面异常: string[] = []
    page.on("pageerror", (error) => 页面异常.push(error.message))
    let 轮次数 = 0
    await 准备页面(page, { 轮次数: () => 轮次数 })

    // ── 0 轮：卡片行在、消息区量 H0；021 技能入口（横排或更多菜单）可用。 ──
    await expect(工具条(page)).toBeVisible()
    const 卡片行 = 面板(page).locator('[data-slot="card-row"]')
    await expect(卡片行).toBeVisible()
    // 夹具自检：卡必须真落进 `projection.common`（夹具没接上时在这里红，而不是让高度假绿）。
    await expect(卡片行.locator('[data-slot="card"]')).toHaveCount(2)
    // 诊断：卡片行自身多高、里面真有几张卡。一行卡（h-8）应让这行到 ~80px；
    // 它直接决定 H1−H0 能不能到 70。
    const 卡片行高 = Math.round((await 卡片行.boundingBox())!.height)
    const 卡片数 = await 卡片行.locator('[data-slot="card"]').count()
    const H0 = await 量轮次区高(page)
    await 断言技能快捷条可用(page)

    // ── ≥1 轮：翻转 mock 后重载同一会话（cookie / 路由都还在）。 ──
    轮次数 = 1
    await page.reload()
    await expect(面板(page)).toBeVisible({ timeout: 30_000 })
    // 等「收起」这个 UI 状态本身：卡片行没了、「更多」菜单在。
    await expect(面板(page).locator('[data-slot="card-row"]')).toHaveCount(0)
    await expect(面板(page).locator('[data-slot="skills-more"]')).toBeVisible()
    const H1 = await 量轮次区高(page)
    await 断言技能快捷条可用(page)

    // 「更多」菜单必须挂到最前层（不被右栏/输入框/审查浮层遮挡），且同时收着常用卡片。
    const 菜单 = await 打开更多技能菜单(page)
    const 层叠 = await 菜单.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const positioner = el.closest('[data-popper-positioner]')
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return {
        z: Number(getComputedStyle(positioner ?? el).zIndex || 0),
        topmost: el.contains(hit),
        text: el.textContent ?? "",
      }
    })
    expect(层叠.z).toBeGreaterThanOrEqual(1000)
    expect(层叠.topmost).toBe(true)
    expect(层叠.text).toContain("资金流向分析")

    // 实测值必须进日志：失败时报告要贴的就是这几个数（任务口径要求先量出当前值）。
    console.log(
      `[T017-A] H0=${H0}px H1=${H1}px 差值=${H1 - H0}px 卡片行=${卡片行高}px 卡片数=${卡片数}`,
    )
    // 先钉「收起方向」：收起后消息区只会变大。变异（恒渲染卡片）下这句先红，比 70 更能
    // 直接说明「T016 的互斥被破坏」——它不依赖卡片内容是否存在。
    expect(H1).toBeGreaterThan(H0)
    // FR-041 / D14 的可测代理。前提是 `projection.common` 里**真有卡**：本 spec 用文件头
    // 那套模块夹具注入两张（模拟 P0 后的内容），所以卡片行是「标题 + 一行卡」的 ~80px。
    expect(H1 - H0).toBeGreaterThanOrEqual(70)
    // 两态技能条都点过（0 轮 + ≥1 轮）：点完到收尾都不得有未捕获异常。
    expect(页面异常).toEqual([])
  })

  test("[FR-040] 用例 B：录音前/中/后输入框上沿相等；录音中预览带 39–41px、session-tools 不在 DOM", async ({ page }) => {
    // 同用例 A：语音交互路径也不得抛未捕获异常。
    const 页面异常: string[] = []
    page.on("pageerror", (error) => 页面异常.push(error.message))
    await 准备页面(page, { 轮次数: () => 0 })

    // 录音前：工具条在，量 A1。
    await expect(工具条(page)).toBeVisible()
    const A1 = await 量输入框上沿(page)

    // 录音中：点麦克风，等预览带出现（＝ WS 已连上、进入 recording）。
    await 面板(page).getByRole("button", { name: zh["voice.button.label"] }).click()
    await expect(预览带(page)).toBeVisible()
    await expect(工具条(page)).toHaveCount(0)
    const A2 = await 量输入框上沿(page)

    // 预览带高度 39–41（真布局；happy-dom 的零矩形不参与，`#005-32`）。
    const 盒 = await 预览带(page).boundingBox()
    expect(盒).not.toBeNull()
    const 预览高 = Math.round(盒!.height)
    expect(预览高).toBeGreaterThanOrEqual(39)
    expect(预览高).toBeLessThanOrEqual(41)

    // 录音后：结束 ⇒ 假后端回 session.closed ⇒ 预览带消失、工具条回来，量 A3。
    await 面板(page).getByRole("button", { name: zh["voice.button.stop"] }).click()
    await expect(预览带(page)).toHaveCount(0)
    await expect(工具条(page)).toBeVisible()
    const A3 = await 量输入框上沿(page)

    console.log(`[T017-B] A1=${A1}px A2=${A2}px A3=${A3}px 预览带=${预览高}px`)
    expect(A2).toBe(A1)
    expect(A3).toBe(A1)
    expect(页面异常).toEqual([])
  })

  test("用例 C：技能按右栏宽度自适应横排；放不下的进向上「更多」菜单（悬停左侧深灰说明、点击插入）", async ({
    page,
  }) => {
    const 页面异常: string[] = []
    page.on("pageerror", (error) => 页面异常.push(error.message))
    await 准备页面(page, { 轮次数: () => 0 })

    await expect(工具条(page)).toBeVisible()
    const 内联技能 = 面板(page).locator('[data-slot="session-tools-skill-inline"] [data-skill]')
    const 更多 = 面板(page).locator('[data-slot="skills-more"]')

    // 宽：4 个技能全部横排在左侧，不出现「更多」。
    await 工具条(page).evaluate((el) => el.setAttribute("style", "width: 360px"))
    await expect(内联技能).toHaveCount(4)
    await expect(更多).toHaveCount(0)

    // 窄：只留放得下的前缀，放不下的收进「更多」；无横向滚动条。
    await 工具条(page).evaluate((el) => el.setAttribute("style", "width: 180px"))
    await expect(内联技能).toHaveCount(1)
    await expect(内联技能.nth(0)).toHaveAttribute("data-skill", 固定技能)
    await expect(更多).toBeVisible()
    const 窄带 = await 工具条(page).evaluate((el) => ({
      wrap: getComputedStyle(el).flexWrap,
      overflowX: getComputedStyle(el).overflowX,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }))
    expect(窄带.wrap).toBe("wrap")
    expect(窄带.overflowX === "auto" || 窄带.overflowX === "scroll").toBe(false)
    expect(窄带.scrollWidth).toBeLessThanOrEqual(窄带.clientWidth + 1)

    const 更多盒 = await 更多.boundingBox()
    const 菜单 = await 打开更多技能菜单(page)
    const 菜单盒 = await 菜单.boundingBox()
    expect(更多盒).not.toBeNull()
    expect(菜单盒).not.toBeNull()
    // 「向上弹出」：菜单底边在触发钮上沿之上。
    expect(Math.round(菜单盒!.y + 菜单盒!.height)).toBeLessThanOrEqual(Math.round(更多盒!.y + 1))
    // 「更多」里只放收进的技能（固定组的专案内勤已经横排，不重复出现）。
    await expect(菜单.locator('[data-slot="skill-more-item"]')).toHaveCount(3)
    await expect(菜单.locator('[data-slot="skill-more-item"][data-skill="专案内勤"]')).toHaveCount(0)

    const 描述 = 菜单.locator('[data-slot="skill-more-description"]')
    const 话单 = 菜单.locator('[data-slot="skill-more-item"][data-skill="话单分析"]')
    await expect(话单).toBeVisible()
    await 话单.hover()
    await expect(描述).toContainText("碰撞话单共同联系人")

    const 颜色 = await 描述.evaluate((el) => {
      const 样式 = getComputedStyle(el)
      const 解析 = (值: string) => {
        const 命中 = 值.match(/rgba?\(([^)]+)\)/)
        if (!命中) throw new Error(`无法解析颜色：${值}`)
        const 数字 = 命中[1].split(/[,\s/]+/).filter(Boolean).map(Number)
        return { r: 数字[0], g: 数字[1], b: 数字[2], a: 数字[3] ?? 1 }
      }
      return { bg: 解析(样式.backgroundColor), fg: 解析(样式.color) }
    })
    expect(颜色.bg.a).toBe(1)
    // 深灰实底（非纯黑）+ 浅色前景，保证辨识度。
    expect(Math.min(颜色.bg.r, 颜色.bg.g, 颜色.bg.b)).toBeGreaterThan(0)
    expect(Math.max(颜色.bg.r, 颜色.bg.g, 颜色.bg.b)).toBeLessThan(120)
    expect(Math.min(颜色.fg.r, 颜色.fg.g, 颜色.fg.b)).toBeGreaterThan(200)

    await 话单.click()
    await expect(编辑器(page)).toHaveText("请使用“话单分析”技能帮我：")
    expect(页面异常).toEqual([])
  })
})
