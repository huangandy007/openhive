/**
 * T017 · 桥工具执行面与写后回读（FR-007 / FR-009 / FR-012 / FR-013 / FR-014 / FR-015 / FR-016）。
 *
 * 全部用桩驱动（页面原始快照序列）与注入的时钟/站点技能，不启动真实浏览器、不触网：
 * ① 读/填/导航/读表/截图工具：结构化结果、分页、导航按钮限制、截图上限；
 * ② 写工具：严格 BrowserWritePayload 校验、changes 填值 + target 点击一次、写后等待并回读
 *    verification（成功/不符/写失败/认证中断）、不自动重试；
 * ③ 首页/写入页认证检测、用户接管、page_fingerprint / auth_signals 与本地站点技能读取；
 * ④ index 工厂可注入桩驱动、不启动真实 WS/浏览器。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { BrowserDriverError, type BrowserDriver, type PageInfo, type ScreenshotResult } from "../src/cdp"
import { createBridgeRuntime } from "../src/index"
import { PAGE_SNAPSHOT_SCRIPT, buildPageSnapshot, type PageSnapshot, type RawPageSnapshot } from "../src/snapshot"
import { loadLocalSiteSkill } from "../src/site-skill"
import {
  BRIDGE_TOOL_NAMES,
  BridgeTools,
  buildWriteVerificationResult,
  createBridgeTools,
  isValidPageSnapshot,
  parseWritePayload,
  type BridgeToolsOptions,
  type WriteVerification,
} from "../src/tools"
import { BridgeToolError } from "../src/relay-client"

// ---------------------------------------------------------------------------
// 页面夹具与桩驱动
// ---------------------------------------------------------------------------

interface RawPage extends RawPageSnapshot {
  readonly url: string
  readonly title: string
  readonly text: string
}

function recordsPage(overrides: Partial<RawPage> = {}): RawPage {
  return {
    url: "https://pilot.example/records",
    title: "记录查询",
    text: "记录查询 编号 名称 甲 乙 张三 查询成功",
    forms: [
      {
        ref: "form_search",
        name: "查询表单",
        fields: [
          { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
          { ref: "field_remark", label: "备注", type: "text", value: "旧备注", readonly: false, required: false },
        ],
      },
    ],
    tables: [
      {
        ref: "table_records",
        caption: "记录列表",
        headers: ["编号", "名称"],
        rows: [
          ["1", "甲"],
          ["2", "乙"],
        ],
        rowCount: 2,
        truncated: false,
      },
    ],
    buttons: [
      { ref: "btn_view", label: "查看详情", tag: "a", href: "/detail/1", type: "" },
      { ref: "btn_save", label: "保存", tag: "button", type: "submit" },
      { ref: "btn_unknown", label: "高级操作", tag: "button", type: "" },
    ],
    notices: [],
    ...overrides,
  }
}

function loginPage(overrides: Partial<RawPage> = {}): RawPage {
  return {
    url: "https://pilot.example/login",
    title: "用户登录",
    text: "请先登录 用户名 密码 登录",
    forms: [
      {
        ref: "form_login",
        fields: [
          { ref: "field_login_user", label: "用户名", type: "text", value: "" },
          { ref: "field_login_pwd", label: "密码", type: "password", value: "secret", name: "password" },
        ],
      },
    ],
    tables: [],
    buttons: [{ ref: "btn_login", label: "登录", tag: "button", type: "submit" }],
    notices: ["请先登录"],
    ...overrides,
  }
}

interface StubErrors {
  connect?: unknown
  evaluate?: unknown
  navigate?: unknown
  click?: unknown
  fill?: unknown
  screenshot?: unknown
}

class StubDriver implements BrowserDriver {
  readonly kind = "owned" as const
  connected = true
  readonly connects: number[] = []
  readonly closes: number[] = []
  readonly evaluateExpressions: string[] = []
  readonly navigates: string[] = []
  readonly clicks: string[] = []
  readonly fills: { ref: string; value: string }[] = []
  readonly screenshotCalls: number[] = []
  readonly pages: unknown[]
  readonly errors: StubErrors
  readonly pageInfo: PageInfo
  readonly shot: ScreenshotResult
  readonly failEvaluateAt: number[]

  constructor(
    pages: unknown[] = [],
    options: { errors?: StubErrors; pageInfo?: PageInfo; shot?: ScreenshotResult; failEvaluateAt?: number[] } = {},
  ) {
    this.pages = [...pages]
    this.errors = options.errors ?? {}
    this.pageInfo = options.pageInfo ?? { url: "https://pilot.example/records", title: "记录查询" }
    this.shot = options.shot ?? { mimeType: "image/png", data: "QUJD" }
    this.failEvaluateAt = options.failEvaluateAt ?? []
  }

  private nextPage(): unknown {
    if (this.pages.length > 1) return this.pages.shift()
    if (this.pages.length === 1) return this.pages[0]
    throw new Error("桩驱动未提供页面")
  }

  async connect(): Promise<void> {
    this.connects.push(this.connects.length)
    if (this.errors.connect !== undefined) throw this.errors.connect
    this.connected = true
  }

  isConnected(): boolean {
    return this.connected
  }

  async close(): Promise<void> {
    this.closes.push(this.closes.length)
  }

  async evaluate(expression: string): Promise<unknown> {
    this.evaluateExpressions.push(expression)
    if (this.errors.evaluate !== undefined) throw this.errors.evaluate
    if (this.failEvaluateAt.includes(this.evaluateExpressions.length)) {
      throw new BrowserDriverError("cdp_error", "页面脚本执行失败（注入故障）")
    }
    return this.nextPage()
  }

  async navigate(url: string): Promise<PageInfo> {
    this.navigates.push(url)
    if (this.errors.navigate !== undefined) throw this.errors.navigate
    return this.pageInfo
  }

  async currentPage(): Promise<PageInfo> {
    return this.pageInfo
  }

  async click(ref: string): Promise<void> {
    this.clicks.push(ref)
    if (this.errors.click !== undefined) throw this.errors.click
  }

  async fill(ref: string, value: string): Promise<void> {
    this.fills.push({ ref, value })
    if (this.errors.fill !== undefined) throw this.errors.fill
  }

  async screenshot(): Promise<ScreenshotResult> {
    this.screenshotCalls.push(this.screenshotCalls.length)
    if (this.errors.screenshot !== undefined) throw this.errors.screenshot
    return this.shot
  }
}

/**
 * 有状态桩驱动：fill 真实改写页面字段值（像真 DOM 一样），click 默认无效果或按回调改变页面，
 * 用来钉住「填值已改 DOM 但点击无效果不得判成功」。
 */
class StatefulPageDriver implements BrowserDriver {
  readonly kind = "owned" as const
  readonly clicks: string[] = []
  readonly fills: { ref: string; value: string }[] = []
  readonly navigates: string[] = []
  page: RawPage
  onClick: (page: RawPage) => void

  constructor(page: RawPage, onClick: (page: RawPage) => void = () => {}) {
    this.page = structuredClone(page)
    this.onClick = onClick
  }

  async connect(): Promise<void> {}

  async close(): Promise<void> {}

  async evaluate(): Promise<unknown> {
    return structuredClone(this.page)
  }

  async navigate(url: string): Promise<PageInfo> {
    this.navigates.push(url)
    return { url: this.page.url, title: this.page.title }
  }

  async currentPage(): Promise<PageInfo> {
    return { url: this.page.url, title: this.page.title }
  }

  async click(ref: string): Promise<void> {
    this.clicks.push(ref)
    this.onClick(this.page)
  }

  async fill(ref: string, value: string): Promise<void> {
    this.fills.push({ ref, value })
    const forms = this.page.forms ?? []
    for (const form of forms) {
      for (const field of form.fields ?? []) {
        if (field.ref === ref) (field as { value?: string }).value = value
      }
    }
  }

  async screenshot(): Promise<ScreenshotResult> {
    return { mimeType: "image/png", data: "QUJD" }
  }
}

function makeTools(
  driver: BrowserDriver,
  overrides: Partial<BridgeToolsOptions> = {},
): BridgeTools {
  return createBridgeTools({
    driver,
    writeSettleTimeoutMs: 0,
    writePollIntervalMs: 10,
    sleep: async () => {},
    now: () => 0,
    ...overrides,
  })
}

function sequentialIdGenerator(ids: string[]): () => string {
  let index = 0
  return () => ids[Math.min(index++, ids.length - 1)] ?? "snap_fallback"
}

async function expectToolError(promise: Promise<unknown>, code: string): Promise<BridgeToolError> {
  try {
    await promise
  } catch (error) {
    if (!(error instanceof BridgeToolError)) {
      throw new Error(`期望 BridgeToolError(${code})，实际抛出：${String(error)}`, { cause: error })
    }
    expect(error.code).toBe(code)
    return error
  }
  throw new Error(`期望 BridgeToolError(${code})，实际成功返回`)
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecordValue(value)) throw new Error(`期望结果为对象，实际：${String(value)}`)
  return value
}

function pageSnapshotOf(value: unknown): PageSnapshot {
  if (!isValidPageSnapshot(value)) throw new Error("期望结果为合法 PageSnapshot")
  return value
}

function verificationOf(result: Record<string, unknown>): WriteVerification {
  const raw = result.verification
  if (!isRecordValue(raw) || raw.status !== "ok" || typeof raw.evidence !== "string" || typeof raw.snapshotId !== "string") {
    throw new Error("期望结果含合法 verification")
  }
  return { status: "ok", evidence: raw.evidence, snapshotId: raw.snapshotId }
}

const WRITE_PAYLOAD = {
  system: "pilot-system",
  object: "表单：修改记录",
  operation: "update",
  target: "btn_save",
  changes: [{ field: "备注", before: "旧备注", after: "新备注" }],
  basis: "用户提供的修改内容",
  snapshotId: "snap_prev",
}

// ---------------------------------------------------------------------------
// FR-007 / FR-009 读、填、导航、读表、截图
// ---------------------------------------------------------------------------

describe("T017 tools · FR-007/FR-009 只读与可逆填写", () => {
  test("FR-020 任务内页面/目标不漂移：open_page 后连续 read/fill/click_navigation 都落在同一页与同一目标，无隐式导航", async () => {
    const page = recordsPage({
      url: "https://pilot.example/records",
      title: "记录查询",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [{ ref: "field_remark", label: "备注", type: "text", value: "旧备注", readonly: false, required: false }],
        },
      ],
      buttons: [{ ref: "btn_detail", label: "查看详情", tag: "a", href: "https://pilot.example/detail/1" }],
    })
    const driver = new StubDriver([page, page, page, page], {
      pageInfo: { url: "https://pilot.example/records", title: "记录查询" },
    })
    const tools = makeTools(driver)
    const opened = recordOf(await tools.execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }))
    expect(driver.navigates).toEqual(["https://pilot.example/records"])
    expect(opened.url).toBe("https://pilot.example/records")

    const read = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(read.url).toBe("https://pilot.example/records")
    expect(read.forms[0]?.fields[0]?.ref).toBe("field_remark")
    expect(opened.title).toBe("记录查询")

    await tools.execute("fill_field", { ref: "field_remark", value: "新备注" })
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    await tools.execute("click_navigation", { ref: "btn_detail" })
    expect(driver.clicks).toEqual(["btn_detail"])
    // 只有显式 open_page 导航一次；任务内读/填/点击均作用于当前页/当前目标，不隐式切页。
    expect(driver.navigates).toEqual(["https://pilot.example/records"])
    expect(driver.clicks).toEqual(["btn_detail"])
  })

  test("FR-007 open_page 导航后返回 url/title/snapshot；缺省 url 取 site skill 入口", async () => {
    const driver = new StubDriver([recordsPage()], {
      pageInfo: { url: "https://pilot.example/records", title: "记录查询" },
    })
    const tools = makeTools(driver, {
      siteSkillProvider: () => ({ entry_urls: ["https://pilot.example/records"] }),
      generateSnapshotId: sequentialIdGenerator(["snap_open_1"]),
    })
    const result = recordOf(await tools.execute("open_page", { system: "pilot-system" }))
    expect(driver.navigates).toEqual(["https://pilot.example/records"])
    expect(driver.evaluateExpressions).toEqual([PAGE_SNAPSHOT_SCRIPT])
    expect(result.url).toBe("https://pilot.example/records")
    expect(result.title).toBe("记录查询")
    const snapshot = pageSnapshotOf(result.snapshot)
    expect(snapshot.snapshotId).toBe("snap_open_1")
    expect(snapshot.tables[0]?.headers).toEqual(["编号", "名称"])
  })

  test("通用网页只读：open_page 可不传 system 直接打开任意 URL，read_page 可读，fill_field 被拒", async () => {
    const article = recordsPage({
      url: "https://www.mckinsey.com/capabilities/people-and-organization/our-insights/",
      title: "Our Insights",
      text: "麦肯锡 People & Organization 洞察文章列表",
      forms: [
        {
          ref: "form_subscribe",
          name: "订阅",
          fields: [{ ref: "field_email", label: "邮箱", type: "text", value: "", readonly: false, required: false }],
        },
      ],
    })
    const driver = new StubDriver([article, article], {
      pageInfo: { url: article.url, title: article.title },
    })
    let skillLookups = 0
    const tools = makeTools(driver, {
      siteSkillProvider: () => {
        skillLookups += 1
        return { entry_urls: ["https://pilot.example/records"], page_fingerprint: ["记录查询"] }
      },
    })
    const opened = recordOf(await tools.execute("open_page", { url: article.url }))
    expect(driver.navigates).toEqual([article.url])
    expect(opened.title).toBe("Our Insights")
    expect(skillLookups).toBe(0)

    const read = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(read.url).toBe(article.url)
    expect(read.title).toBe("Our Insights")

    await expectToolError(tools.execute("fill_field", { ref: "field_email", value: "a@b.c" }), "bad_input")
    expect(driver.fills).toEqual([])

    await expectToolError(tools.execute("open_page", {}), "bad_input")
    await expectToolError(tools.execute("open_page", { url: "file:///C:/Windows/win.ini" }), "bad_input")
    expect(driver.navigates).toEqual([article.url])
  })

  test("浏览器连接断开后下一次工具调用自动重连", async () => {
    const driver = new StubDriver([recordsPage(), recordsPage()])
    const tools = makeTools(driver)
    await tools.execute("read_page", {})
    expect(driver.connects.length).toBe(1)

    driver.connected = false
    const snapshot = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(snapshot.title).toBe("记录查询")
    expect(driver.connects.length).toBe(2)
  })

  test("FR-007 open_page 缺 url 且无 site skill 入口 → bad_input，不调用驱动", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver)
    await expectToolError(tools.execute("open_page", { system: "pilot-system" }), "bad_input")
    expect(driver.connects).toEqual([])
    expect(driver.navigates).toEqual([])
    expect(driver.evaluateExpressions).toEqual([])
  })

  test("FR-007 read_page 返回结构化 PageSnapshot（不含整页 HTML）；参数非法 bad_input 不触驱动", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver, { generateSnapshotId: sequentialIdGenerator(["snap_read_1"]) })
    const snapshot = pageSnapshotOf(await tools.execute("read_page", { focus: "记录列表" }))
    expect(snapshot.snapshotId).toBe("snap_read_1")
    expect(snapshot.forms[0]?.fields[0]?.label).toBe("姓名")
    expect(snapshot.tables[0]?.rows).toEqual([
      ["1", "甲"],
      ["2", "乙"],
    ])
    expect("html" in snapshot).toBe(false)

    const fresh = new StubDriver([recordsPage()])
    const freshTools = makeTools(fresh)
    await expectToolError(freshTools.execute("read_page", { focus: "x", extra: 1 }), "bad_input")
    await expectToolError(freshTools.execute("read_page", { focus: "   " }), "bad_input")
    expect(fresh.connects).toEqual([])
    expect(fresh.evaluateExpressions).toEqual([])
  })

  test("FR-007 read_table 按 offset/limit 分页并保留 rowCount/truncated；缺表 element_not_found", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver)

    const pageOne = recordOf(
      await tools.execute("read_table", {
        ref: "table_records",
        offset: 0,
        limit: 1,
      }),
    )
    expect(pageOne).toEqual({
      headers: ["编号", "名称"],
      rows: [["1", "甲"]],
      rowCount: 2,
      truncated: true,
    })

    const all = recordOf(await tools.execute("read_table", { ref: "table_records" }))
    expect(all).toEqual({
      headers: ["编号", "名称"],
      rows: [
        ["1", "甲"],
        ["2", "乙"],
      ],
      rowCount: 2,
      truncated: false,
    })

    const missing = makeTools(new StubDriver([recordsPage()]))
    await expectToolError(missing.execute("read_table", { ref: "table_missing" }), "element_not_found")
    const invalid = new StubDriver([recordsPage()])
    const invalidTools = makeTools(invalid)
    await expectToolError(invalidTools.execute("read_table", { ref: "table_records", limit: 0 }), "bad_input")
    await expectToolError(invalidTools.execute("read_table", { ref: "table_records", offset: -1 }), "bad_input")
    await expectToolError(invalidTools.execute("read_table", { ref: "" }), "bad_input")
    expect(invalid.connects).toEqual([])
  })

  test("FR-007/FR-009 fill_field 仅调用 driver.fill 设值，不点击/不导航/不触发提交", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver)
    const result = await tools.execute("fill_field", { ref: "field_name", value: "张三" })
    expect(result).toEqual({ ok: true, ref: "field_name" })
    expect(driver.fills).toEqual([{ ref: "field_name", value: "张三" }])
    expect(driver.clicks).toEqual([])
    expect(driver.navigates).toEqual([])
    expect(driver.evaluateExpressions).toEqual([PAGE_SNAPSHOT_SCRIPT])

    const missing = new StubDriver([recordsPage()])
    await expectToolError(makeTools(missing).execute("fill_field", { ref: "field_missing", value: "x" }), "element_not_found")
    expect(missing.fills).toEqual([])
    expect(missing.clicks).toEqual([])

    const invalid = new StubDriver([recordsPage()])
    await expectToolError(makeTools(invalid).execute("fill_field", { ref: "field_name" }), "bad_input")
    await expectToolError(makeTools(invalid).execute("fill_field", { ref: "field_name", value: 1 }), "bad_input")
    expect(invalid.connects).toEqual([])
  })

  test("FR-007/FR-009 click_navigation 仅 navigate 按钮可点；write/unknown/缺失 ref 一律 element_not_found 且不点击", async () => {
    const detail = recordsPage({
      url: "https://pilot.example/detail/1",
      title: "详情",
      text: "记录详情",
      notices: [],
    })
    const driver = new StubDriver([recordsPage(), detail])
    const tools = makeTools(driver, {
      generateSnapshotId: sequentialIdGenerator(["snap_before", "snap_after"]),
    })
    const result = recordOf(await tools.execute("click_navigation", { ref: "btn_view" }))
    expect(result.ok).toBe(true)
    const postSnapshot = pageSnapshotOf(result.snapshot)
    expect(postSnapshot.snapshotId).toBe("snap_after")
    expect(postSnapshot.url).toBe("https://pilot.example/detail/1")
    expect(driver.clicks).toEqual(["btn_view"])
    expect(driver.evaluateExpressions.length).toBe(2)

    for (const ref of ["btn_save", "btn_unknown", "btn_missing"]) {
      const fresh = new StubDriver([recordsPage()])
      await expectToolError(makeTools(fresh).execute("click_navigation", { ref }), "element_not_found")
      expect(fresh.clicks).toEqual([])
      expect(fresh.fills).toEqual([])
    }
  })

  test("FR-007 click_navigation 点击后回读失败不静默成功：返回 browser_unavailable", async () => {
    const driver = new StubDriver([recordsPage()], { failEvaluateAt: [2] })
    const tools = makeTools(driver)
    await expectToolError(tools.execute("click_navigation", { ref: "btn_view" }), "browser_unavailable")
    expect(driver.clicks).toEqual(["btn_view"])
    expect(driver.evaluateExpressions.length).toBe(2)
  })

  test("FR-023 open_page 只允许 http/https：file/data/blob/about/javascript 一律 bad_input 且不导航", async () => {
    for (const url of [
      "file:///C:/Windows/win.ini",
      "data:text/html,<h1>x</h1>",
      "blob:https://pilot.example/abc",
      "about:blank",
      "javascript:alert(1)",
      "  ftp://pilot.example/records  ",
    ]) {
      const driver = new StubDriver([recordsPage()])
      await expectToolError(
        makeTools(driver).execute("open_page", { system: "pilot-system", url }),
        "bad_input",
      )
      expect(driver.navigates).toEqual([])
      expect(driver.connects).toEqual([])
    }

    const skillDriver = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(skillDriver, {
        siteSkillProvider: () => ({ entry_urls: ["file:///C:/secret.html"] }),
      }).execute("open_page", { system: "pilot-system" }),
      "bad_input",
    )
    expect(skillDriver.navigates).toEqual([])

    const okDriver = new StubDriver([recordsPage()])
    await recordOf(
      makeTools(okDriver).execute("open_page", { system: "pilot-system", url: "http://pilot.example/records" }),
    )
    expect(okDriver.navigates).toEqual(["http://pilot.example/records"])
  })

  test("FR-007/FR-008 screenshot 返回 {mimeType,data}；超上限 snapshot_limited；认证页 auth_required 不截图", async () => {
    const driver = new StubDriver([recordsPage()], { shot: { mimeType: "image/png", data: "QUJD" } })
    const tools = makeTools(driver)
    const shot = await tools.execute("screenshot", { reason: "核对页面" })
    expect(shot).toEqual({ mimeType: "image/png", data: "QUJD" })
    expect(driver.screenshotCalls.length).toBe(1)

    const oversize = new StubDriver([recordsPage()], { shot: { mimeType: "image/png", data: "QUJD" } })
    await expectToolError(
      makeTools(oversize, { screenshotMaxBytes: 2 }).execute("screenshot", { reason: "核对页面" }),
      "snapshot_limited",
    )
    expect(oversize.screenshotCalls.length).toBe(1)

    const login = new StubDriver([loginPage()])
    await expectToolError(makeTools(login).execute("screenshot", { reason: "核对页面" }), "auth_required")
    expect(login.screenshotCalls).toEqual([])

    const invalid = new StubDriver([recordsPage()])
    await expectToolError(makeTools(invalid).execute("screenshot", { reason: "  " }), "bad_input")
    expect(invalid.connects).toEqual([])
  })
})


describe("028 fix wave1 · read_table 读取原始未裁剪大表（US2 / FR-006/007/008）", () => {
  const bigRows = Array.from({ length: 200 }, (_, i) => [`${i + 1}`, `记录名称-${String(i + 1).padStart(3, "0")}`, "备注说明内容"])
  const bigTablePage = () =>
    recordsPage({
      text: "记录查询 大表",
      tables: [
        {
          ref: "table_big",
          caption: "大记录列表",
          headers: ["编号", "名称", "备注"],
          rows: bigRows,
          rowCount: 200,
          truncated: false,
        },
      ],
      forms: [],
      buttons: [],
    })

  test("FR-006/FR-007/FR-008 大表：read_page 按上限裁剪后仍是 truncated 子集，read_table 可读全量与 offset 分页", async () => {
    const driver = new StubDriver([bigTablePage()])
    const tools = makeTools(driver, { env: { OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES: "512" } })

    const snapshot = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.tables.length === 0 || snapshot.tables[0]!.rows.length < 200).toBe(true)

    const all = recordOf(await tools.execute("read_table", { ref: "table_big" }))
    expect(all.rowCount).toBe(200)
    expect((all.rows as string[][]).length).toBe(200)
    expect((all.rows as string[][])[0]).toEqual(["1", "记录名称-001", "备注说明内容"])
    expect(all.truncated).toBe(false)

    const page = recordOf(await tools.execute("read_table", { ref: "table_big", offset: 20, limit: 5 }))
    expect(page.rowCount).toBe(200)
    expect(page.rows).toEqual(bigRows.slice(20, 25))
    expect(page.truncated).toBe(true)
  })

  test("FR-007 表格被裁剪掉的极页面：raw 里仍在的 ref 仍可 read_table；raw 不存在的 ref 才 element_not_found", async () => {
    const page = recordsPage({
      text: "记录查询 大表 " + "x".repeat(2000),
      tables: [
        {
          ref: "table_big",
          caption: "大记录列表",
          headers: ["编号", "名称"],
          rows: bigRows.map((row) => [row[0]!, row[1]!]),
          rowCount: 200,
          truncated: false,
        },
      ],
      forms: [],
      buttons: [{ ref: "btn_only", label: "保存", tag: "button", type: "submit" }],
    })
    const driver = new StubDriver([page])
    const tools = makeTools(driver, { env: { OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES: "300" } })
    const snapshot = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.tables.length).toBe(0)

    const pageResult = recordOf(await tools.execute("read_table", { ref: "table_big", offset: 199, limit: 1 }))
    expect(pageResult.rows).toEqual([["200", "记录名称-200"]])
    expect(pageResult.rowCount).toBe(200)

    await expectToolError(tools.execute("read_table", { ref: "table_missing" }), "element_not_found")
  })
})

// ---------------------------------------------------------------------------
// FR-009 / FR-012 / FR-013 写工具与回读
// ---------------------------------------------------------------------------

describe("T017 tools · FR-009/FR-012/FR-013 写工具与写后回读", () => {
  test("FR-012 写工具应用 changes 并点击 target 一次，等待回读后返回 verification 与非空新 snapshotId", async () => {
    const pre = recordsPage({ text: "记录查询 旧备注" })
    const afterFill = recordsPage({
      text: "记录查询 旧备注",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const post = recordsPage({
      text: "记录查询 新备注 保存成功",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
      notices: ["保存成功"],
    })
    const driver = new StubDriver([pre, afterFill, post])
    const tools = makeTools(driver, {
      generateSnapshotId: sequentialIdGenerator(["snap_pre", "snap_after_fill", "snap_post"]),
      writeSettleTimeoutMs: 1000,
    })
    const result = recordOf(await tools.execute("submit_form", WRITE_PAYLOAD))
    const verification = verificationOf(result)
    expect(driver.connects.length).toBe(1)
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.clicks).toEqual(["btn_save"])
    expect(result.ok).toBe(true)
    expect(verification.status).toBe("ok")
    expect(verification.evidence).toContain("保存成功")
    expect(verification.evidence.trim() === "").toBe(false)
    expect(verification.snapshotId).toBe("snap_post")
    expect(verification.snapshotId === "").toBe(false)
    expect(pageSnapshotOf(result.snapshot).snapshotId).toBe("snap_post")
    // fix wave2 FR-012：成功结果带确定性 summary（做了什么 + 回读结果），不靠模型自由文本。
    expect(result.summary).toEqual({
      system: "pilot-system",
      object: "表单：修改记录",
      operation: "update",
      target: "btn_save",
      verification: "ok",
      evidence: verification.evidence,
      snapshotId: "snap_post",
    })
  })

  test("FR-012 写后等待页面稳定：首轮回读未出现预期值时轮询，直到出现后成功（点击仅 1 次）", async () => {
    const pre = recordsPage({ text: "记录查询 旧备注" })
    const filled = recordsPage({
      text: "记录查询 旧备注",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const waiting = filled
    const success = recordsPage({ text: "记录查询 新备注 保存成功", notices: ["保存成功"] })
    const driver = new StubDriver([pre, filled, waiting, success])
    let clock = 0
    const tools = makeTools(driver, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      writeSettleTimeoutMs: 1000,
      writePollIntervalMs: 100,
    })
    const result = recordOf(await tools.execute("save_record", WRITE_PAYLOAD))
    const verification = verificationOf(result)
    expect(clock).toBeGreaterThanOrEqual(100)
    expect(driver.clicks).toEqual(["btn_save"])
    expect(driver.evaluateExpressions.length).toBe(4)
    expect(verification.status).toBe("ok")
  })

  test("FR-009 四个写工具走同一执行面（click_write_button 允许空 changes）", async () => {
    for (const tool of ["submit_form", "save_record", "delete_record", "click_write_button"]) {
      const post = recordsPage({ notices: ["操作成功"], text: "记录查询 操作成功" })
      const driver = new StubDriver([recordsPage(), post])
      const tools = makeTools(driver)
      const result = recordOf(await tools.execute(tool, { ...WRITE_PAYLOAD, changes: [] }))
      const verification = verificationOf(result)
      expect(result.ok).toBe(true)
      expect(verification.status).toBe("ok")
      expect(verification.evidence).toContain("操作成功")
      expect(driver.fills).toEqual([])
      expect(driver.clicks).toEqual(["btn_save"])
    }
  })

  test("FR-012 写后回读不符 → result_mismatch，driver.click 仅 1 次（不自动重试）", async () => {
    const pre = recordsPage({ text: "记录查询 旧备注" })
    const unchanged = recordsPage({ text: "记录查询 旧备注" })
    const driver = new StubDriver([pre, unchanged])
    const tools = makeTools(driver)
    const error = await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "result_mismatch")
    expect(error.message).toBe("提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。")
    expect(driver.clicks).toEqual(["btn_save"])
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.evaluateExpressions.length).toBe(3)
  })

  test("FR-013 预期值写前已存在且写后未变化 → 不判成功（result_mismatch/write_failed）", async () => {
    const pre = recordsPage({
      text: "记录查询 1 张三 名称",
      tables: [
        {
          ref: "table_records",
          caption: "记录列表",
          headers: ["编号", "名称"],
          rows: [["1", "张三"]],
          rowCount: 1,
          truncated: false,
        },
      ],
    })
    const cases: { field: string; after: string }[] = [
      { field: "姓名", after: "1" },
      { field: "姓名", after: "张三" },
      { field: "姓名", after: "名称" },
      { field: "备注", after: "旧备注" },
    ]
    for (const entry of cases) {
      const driver = new StubDriver([pre, pre])
      const tools = makeTools(driver)
      const outcome = await tools
        .execute("submit_form", {
          ...WRITE_PAYLOAD,
          changes: [{ field: entry.field, before: null, after: entry.after }],
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      expect(outcome.ok).toBe(false)
      if (outcome.ok) continue
      expect(outcome.error instanceof BridgeToolError).toBe(true)
      if (!(outcome.error instanceof BridgeToolError)) continue
      expect(["result_mismatch", "write_failed"].includes(outcome.error.code)).toBe(true)
      expect(driver.clicks).toEqual(["btn_save"])
      expect(driver.fills.length).toBe(1)
    }
  })

  test("FR-012 目标字段实际改为 after（即使该值写前已在别处出现）仍判成功", async () => {
    const formFields = [
      { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
      { ref: "field_remark", label: "备注", type: "text", value: "旧备注", readonly: false, required: false },
    ]
    const pre = recordsPage({
      text: "记录查询 旧备注 新备注",
      forms: [{ ref: "form_search", name: "查询表单", fields: formFields }],
      tables: [
        {
          ref: "table_records",
          caption: "记录列表",
          headers: ["编号", "名称"],
          rows: [["1", "新备注"]],
          rowCount: 1,
          truncated: false,
        },
      ],
    })
    const afterFill = recordsPage({
      text: "记录查询 旧备注 新备注",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
      tables: [
        {
          ref: "table_records",
          caption: "记录列表",
          headers: ["编号", "名称"],
          rows: [["1", "新备注"]],
          rowCount: 1,
          truncated: false,
        },
      ],
    })
    const post = recordsPage({
      text: "记录查询 新备注 保存成功",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
      notices: ["保存成功"],
    })
    const driver = new StubDriver([pre, afterFill, post])
    const result = recordOf(await makeTools(driver).execute("submit_form", WRITE_PAYLOAD))
    expect(result.ok).toBe(true)
    expect(verificationOf(result).status).toBe("ok")
    expect(driver.clicks).toEqual(["btn_save"])
  })

  test("FR-013 页面报错提示且预期值未出现 → write_failed，不重试", async () => {
    const pre = recordsPage({ text: "记录查询 旧备注" })
    const afterFill = recordsPage({
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const failed = recordsPage({ text: "记录查询 旧备注 保存失败", notices: ["保存失败：服务器错误"] })
    const driver = new StubDriver([pre, afterFill, failed])
    const tools = makeTools(driver)
    const error = await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "write_failed")
    expect(error.message).toContain("保存失败")
    expect(driver.clicks).toEqual(["btn_save"])
    expect(driver.evaluateExpressions.length).toBe(3)
  })

  test("FR-013 回读既见预期值又见失败提示（冲突）→ result_mismatch", async () => {
    const pre = recordsPage({ text: "记录查询 旧备注" })
    const conflict = recordsPage({
      text: "记录查询 新备注 保存失败",
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
      notices: ["保存失败"],
    })
    const driver = new StubDriver([pre, conflict])
    await expectToolError(makeTools(driver).execute("submit_form", WRITE_PAYLOAD), "result_mismatch")
    expect(driver.clicks).toEqual(["btn_save"])
  })

  test("FR-013 提交点击本身失败 → write_failed，driver.click 仅 1 次", async () => {
    const driver = new StubDriver([recordsPage()], {
      errors: { click: new BrowserDriverError("cdp_error", "CDP 命令失败（Runtime.evaluate）") },
    })
    const tools = makeTools(driver)
    const error = await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "write_failed")
    expect(error.message).toBe("写操作执行失败，请停下并报告，不要自动重试。")
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.clicks).toEqual(["btn_save"])
    expect(driver.evaluateExpressions.length).toBe(2)
  })

  test("FR-013 写前填值失败 → write_failed / element_not_found 且不点击", async () => {
    const driver = new StubDriver([recordsPage()], {
      errors: { click: undefined, fill: new BrowserDriverError("cdp_error", "填值失败") },
    })
    const tools = makeTools(driver)
    await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "write_failed")
    expect(driver.clicks).toEqual([])
    expect(driver.fills.length).toBe(1)
  })

  test("FR-015 写工具缺失目标按钮、navigate 目标或 changes 字段找不到 → element_not_found，0 次 fill/click", async () => {
    const missingTarget = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(missingTarget).execute("submit_form", { ...WRITE_PAYLOAD, target: "btn_missing" }),
      "element_not_found",
    )
    expect(missingTarget.fills).toEqual([])
    expect(missingTarget.clicks).toEqual([])

    const missingField = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(missingField).execute("submit_form", {
        ...WRITE_PAYLOAD,
        changes: [{ field: "不存在的字段", before: null, after: "x" }],
      }),
      "element_not_found",
    )
    expect(missingField.fills).toEqual([])
    expect(missingField.clicks).toEqual([])

    const navigateTarget = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(navigateTarget).execute("submit_form", { ...WRITE_PAYLOAD, target: "btn_view", changes: [] }),
      "element_not_found",
    )
    expect(navigateTarget.clicks).toEqual([])
  })

  test("FR-012 填值已改 DOM 但点击无效果（无新提示/无列表变化）→ 不得判成功（result_mismatch）", async () => {
    const driver = new StatefulPageDriver(recordsPage(), () => {
      // 点击静默无效果：DOM 只在 fill 时改过值。
    })
    const tools = makeTools(driver)
    const error = await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "result_mismatch")
    expect(error.message).toBe("提交后回读结果与预期不符，请立刻停下并报告，不要自动重试。")
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.clicks).toEqual(["btn_save"])
  })

  test("FR-012 填值后点击出现成功提示才判成功（以 fill 后为基线比较）", async () => {
    const driver = new StatefulPageDriver(recordsPage(), (page) => {
      ;(page.notices as string[]).push("保存成功")
    })
    const tools = makeTools(driver)
    const result = recordOf(await tools.execute("submit_form", WRITE_PAYLOAD))
    const verification = verificationOf(result)
    expect(result.ok).toBe(true)
    expect(verification.status).toBe("ok")
    expect(verification.evidence).toContain("保存成功")
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.clicks).toEqual(["btn_save"])
  })

  test("FR-012 填值后点击只改变列表/新增行（无成功提示）仍判成功", async () => {
    const driver = new StatefulPageDriver(recordsPage(), (page) => {
      const table = page.tables?.[0]
      if (table) {
        const rows = table.rows as string[][]
        rows.push(["3", "新备注"])
        ;(table as { rowCount?: number }).rowCount = rows.length
      }
    })
    const tools = makeTools(driver)
    const result = recordOf(await tools.execute("submit_form", WRITE_PAYLOAD))
    expect(result.ok).toBe(true)
    expect(verificationOf(result).status).toBe("ok")
    expect(driver.clicks).toEqual(["btn_save"])
  })

  test("FR-009 只读字段拒绝填写：fill_field 与写工具 changes 目标是只读字段 → bad_input，0 次 fill/click", async () => {
    const readonlyPage = recordsPage({
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "旧备注", readonly: true, required: false },
          ],
        },
      ],
    })
    const fillDriver = new StubDriver([readonlyPage])
    await expectToolError(
      makeTools(fillDriver).execute("fill_field", { ref: "field_remark", value: "新备注" }),
      "bad_input",
    )
    expect(fillDriver.fills).toEqual([])
    expect(fillDriver.clicks).toEqual([])

    const writeDriver = new StatefulPageDriver(readonlyPage)
    await expectToolError(makeTools(writeDriver).execute("submit_form", WRITE_PAYLOAD), "bad_input")
    expect(writeDriver.fills).toEqual([])
    expect(writeDriver.clicks).toEqual([])
  })

  test("FR-012 可选快照形状非法时不随成功结果返回（保留 verification）", () => {
    const verification: WriteVerification = {
      status: "ok",
      evidence: "列表出现新行「张三」",
      snapshotId: "snap_after_1",
    }
    const validSnapshot = buildPageSnapshot(recordsPage(), { snapshotId: "snap_after_1" })
    expect(isValidPageSnapshot(validSnapshot)).toBe(true)

    const valid = buildWriteVerificationResult(verification, validSnapshot)
    expect(valid.ok).toBe(true)
    expect(valid.snapshot?.snapshotId).toBe("snap_after_1")

    const malformedCandidates: unknown[] = [
      undefined,
      null,
      [],
      "snapshot",
      { ...validSnapshot, snapshotId: "" },
      { ...validSnapshot, forms: "not-an-array" },
      { ...validSnapshot, tables: [{ ref: "t", rows: "bad" }] },
      { ...validSnapshot, buttons: [{ ref: "b", label: "x", kind: "click" }] },
      { ...validSnapshot, notices: [1, 2] },
      { ...validSnapshot, truncated: "false" },
      { ...validSnapshot, focusHint: 123 },
      { ...validSnapshot, bytes: "123" },
      (() => {
        const withoutBytes: Record<string, unknown> = { ...validSnapshot }
        delete withoutBytes.bytes
        return withoutBytes
      })(),
    ]
    for (const candidate of malformedCandidates) {
      expect(isValidPageSnapshot(candidate)).toBe(false)
      const result = buildWriteVerificationResult(verification, candidate)
      expect(result.ok).toBe(true)
      expect(result.verification).toEqual(verification)
      expect(Object.prototype.hasOwnProperty.call(result, "snapshot")).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// 参数校验（写 payload 严格同服务端）
// ---------------------------------------------------------------------------

describe("T017 tools · BrowserWritePayload 形状校验", () => {
  test("FR-009 不合规 payload 一律 bad_input，且不触碰驱动（connect/evaluate/fill/click 全 0）", async () => {
    const cases: Record<string, unknown>[] = [
      {},
      { ...WRITE_PAYLOAD, system: "  " },
      { ...WRITE_PAYLOAD, object: 1 },
      { ...WRITE_PAYLOAD, operation: "drop" },
      { ...WRITE_PAYLOAD, target: "" },
      { ...WRITE_PAYLOAD, basis: null },
      { ...WRITE_PAYLOAD, changes: "not-array" },
      { ...WRITE_PAYLOAD, changes: [{ field: "备注", before: "x" }] },
      { ...WRITE_PAYLOAD, changes: [{ field: "备注", before: "x", after: "y", extra: true }] },
      { ...WRITE_PAYLOAD, changes: [{ field: "", before: null, after: "y" }] },
      { ...WRITE_PAYLOAD, changes: [{ field: "备注", before: 1, after: "y" }] },
      { ...WRITE_PAYLOAD, snapshotId: 123 },
      { ...WRITE_PAYLOAD, extra: "field" },
    ]
    for (const payload of cases) {
      const driver = new StubDriver([recordsPage()])
      const tools = makeTools(driver)
      await expectToolError(tools.execute("submit_form", payload), "bad_input")
      expect(driver.connects).toEqual([])
      expect(driver.evaluateExpressions).toEqual([])
      expect(driver.fills).toEqual([])
      expect(driver.clicks).toEqual([])
      expect(driver.navigates).toEqual([])
    }
  })

  test("FR-009 未注册工具（含通用 click / 任意 JS / list_systems / get_site_skill）不可经桥执行", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver)
    const names = Object.keys(tools.handlers())
    expect(names.sort()).toEqual(
      [
        "open_page",
        "read_page",
        "read_table",
        "fill_field",
        "click_navigation",
        "screenshot",
        "submit_form",
        "save_record",
        "delete_record",
        "click_write_button",
      ].sort(),
    )
    for (const forbidden of ["click", "evaluate", "javascript", "list_systems", "get_site_skill"]) {
      expect(names.includes(forbidden)).toBe(false)
      await expectToolError(tools.execute(forbidden, {}), "bad_input")
    }
    expect(driver.connects).toEqual([])
    expect(driver.clicks).toEqual([])
  })

  test("FR-023 范围边界：只注册已接入浏览器网页工具，不提供本地文件/软件/桌面/其他程序执行入口", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver)
    const names = Object.keys(tools.handlers())
    const expectedNames = [
      "open_page",
      "read_page",
      "read_table",
      "fill_field",
      "click_navigation",
      "screenshot",
      "submit_form",
      "save_record",
      "delete_record",
      "click_write_button",
    ]
    expect(names.sort()).toEqual([...expectedNames].sort())
    expect([...BRIDGE_TOOL_NAMES].map(String).sort()).toEqual([...expectedNames].sort())

    for (const forbidden of [
      "click",
      "evaluate",
      "javascript",
      "exec",
      "shell",
      "read_file",
      "write_file",
      "delete_file",
      "open_file",
      "file_read",
      "file_write",
      "desktop",
      "mouse_move",
      "keyboard_type",
      "click_desktop",
      "screenshot_screen",
      "launch_app",
      "run_program",
      "system_command",
    ]) {
      expect(names.includes(forbidden)).toBe(false)
      await expectToolError(tools.execute(forbidden, {}), "bad_input")
    }
    expect(driver.connects).toEqual([])
    expect(driver.evaluateExpressions).toEqual([])
    expect(driver.fills).toEqual([])
    expect(driver.clicks).toEqual([])
    expect(driver.navigates).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// FR-014 / FR-015 / FR-016 认证中断、页面指纹与用户接管
// ---------------------------------------------------------------------------


describe("028 fix wave1 · 写载荷语义：delete / after:null / readonly / 共享矩阵（FR-009/FR-010/FR-012）", () => {
  interface MatrixCase {
    readonly name: string
    readonly input: Record<string, unknown>
    readonly expected?: Record<string, unknown>
  }
  const matrix = JSON.parse(
    readFileSync(
      resolve(import.meta.dir, "../../../docs/superpowers/specs/028-browser-automation/fixtures/write-payload-matrix.json"),
      "utf8",
    ),
  ) as { valid: MatrixCase[]; invalid: MatrixCase[] }

  test("FR-010 桥 parseWritePayload 与共享矩阵逐条一致（合法规范化 / 非法 bad_input）", () => {
    for (const item of matrix.valid) {
      expect(parseWritePayload(item.input) as unknown).toEqual(item.expected)
    }
    for (const item of matrix.invalid) {
      let caught: unknown
      try {
        parseWritePayload(item.input)
      } catch (error) {
        caught = error
      }
      expect(caught instanceof BridgeToolError).toBe(true)
      if (caught instanceof BridgeToolError) expect(caught.code).toBe("bad_input")
    }
  })

  test("FR-009/FR-012 共享矩阵合法样本可执行：delete after:null 不填/不清字段，readonly 字段不误拒；空 changes 写工具仍点击", async () => {
    const fillFieldsFor = (changes: readonly { field: string; after: string | null }[]) =>
      changes.map((change, index) => ({
        ref: `field_${index + 1}`,
        label: change.field,
        type: "text",
        value: change.field === "编号" ? "1" : change.field === "备注" ? "旧备注" : "",
        readonly: change.field === "编号",
        required: false,
      }))

    for (const item of matrix.valid) {
      const payload = item.expected as {
        operation: string
        target: string
        changes: { field: string; before: string | null; after: string | null }[]
      }
      const base = recordsPage({
        text: "记录查询 操作前",
        forms: [{ ref: "form_search", name: "查询表单", fields: fillFieldsFor(payload.changes) }],
        buttons: [{ ref: payload.target, label: "保存", tag: "button", type: "submit" }],
        notices: [],
      })
      const afterFields = payload.changes.map((change, index) => ({
        ref: `field_${index + 1}`,
        label: change.field,
        type: "text",
        value: change.after === null ? (change.field === "编号" ? "1" : "旧备注") : change.after,
        readonly: change.field === "编号",
        required: false,
      }))
      const afterFill = recordsPage({
        text: "记录查询 操作前",
        forms: [{ ref: "form_search", name: "查询表单", fields: afterFields }],
        buttons: [{ ref: payload.target, label: "保存", tag: "button", type: "submit" }],
        notices: [],
      })
      const post = recordsPage({
        text: "记录查询 操作前 操作成功",
        forms: [{ ref: "form_search", name: "查询表单", fields: afterFields }],
        buttons: [{ ref: payload.target, label: "保存", tag: "button", type: "submit" }],
        notices: ["操作成功"],
      })
      const fillable = payload.operation === "delete"
        ? []
        : payload.changes
            .map((change, index) => ({ change, index }))
            .filter(
              ({ change }) =>
                typeof change.after === "string" &&
                (change.before === null ? change.after !== "" : change.before !== change.after),
            )
            .map(({ change, index }) => ({ ref: `field_${index + 1}`, value: change.after as string }))
      const driver = new StubDriver(fillable.length > 0 ? [base, afterFill, post] : [base, post])
      const tools = makeTools(driver)
      const result = recordOf(await tools.execute("submit_form", item.input))
      expect(result.ok).toBe(true)
      expect(driver.clicks).toEqual([payload.target])
      expect(driver.fills).toEqual(fillable)
    }
  })

  test("FR-009 update after:null 不填/不清字段；只读字段仅在被编辑时 bad_input；before===after 不填", async () => {
    const postPage = recordsPage({ notices: ["保存成功"], text: "记录查询 旧备注 保存成功" })
    const driver = new StubDriver([recordsPage(), postPage])
    const tools = makeTools(driver)
    const result = recordOf(
      await tools.execute("save_record", {
        ...WRITE_PAYLOAD,
        operation: "update",
        changes: [{ field: "备注", before: "旧备注", after: null }],
      }),
    )
    expect(result.ok).toBe(true)
    expect(driver.fills).toEqual([])
    expect(driver.clicks).toEqual(["btn_save"])

    const noopDriver = new StubDriver([recordsPage(), postPage])
    await recordOf(
      await makeTools(noopDriver).execute("save_record", {
        ...WRITE_PAYLOAD,
        operation: "update",
        changes: [{ field: "备注", before: "旧备注", after: "旧备注" }],
      }),
    )
    expect(noopDriver.fills).toEqual([])

    const readonlyPage = recordsPage({
      forms: [
        {
          ref: "form_search",
          fields: [{ ref: "field_remark", label: "备注", type: "text", value: "旧备注", readonly: true, required: false }],
        },
      ],
    })
    const readonlyDriver = new StubDriver([readonlyPage])
    await expectToolError(
      makeTools(readonlyDriver).execute("save_record", {
        ...WRITE_PAYLOAD,
        operation: "update",
        changes: [{ field: "备注", before: "旧备注", after: "新备注" }],
      }),
      "bad_input",
    )
    expect(readonlyDriver.fills).toEqual([])
    expect(readonlyDriver.clicks).toEqual([])

    // delete 带 after:null 指向只读字段是描述性 diff，不应判 bad_input。
    const deleteDriver = new StubDriver([
      readonlyPage,
      recordsPage({ notices: ["删除成功"], text: "记录查询 删除成功" }),
    ])
    const deleted = recordOf(
      await makeTools(deleteDriver).execute("delete_record", {
        ...WRITE_PAYLOAD,
        operation: "delete",
        changes: [{ field: "备注", before: "旧备注", after: null }],
      }),
    )
    expect(deleted.ok).toBe(true)
    expect(deleteDriver.fills).toEqual([])
    expect(deleteDriver.clicks).toEqual(["btn_save"])
  })
})

describe("T017 tools · FR-014/FR-015/FR-016 认证与异常安全", () => {
  test("FR-014/FR-016 登录页在读/填/写前一律 auth_required，0 次 fill/click", async () => {
    const readDriver = new StubDriver([loginPage()])
    await expectToolError(makeTools(readDriver).execute("read_page", {}), "auth_required")
    expect(readDriver.evaluateExpressions.length).toBe(1)

    const fillDriver = new StubDriver([loginPage()])
    const fillError = await expectToolError(
      makeTools(fillDriver).execute("fill_field", { ref: "field_login_user", value: "张三" }),
      "auth_required",
    )
    expect(fillError.message).toBe("请先在浏览器中完成登录/认证，完成后告诉我继续")
    expect(fillDriver.fills).toEqual([])
    expect(fillDriver.clicks).toEqual([])

    const writeDriver = new StubDriver([loginPage()])
    await expectToolError(makeTools(writeDriver).execute("submit_form", WRITE_PAYLOAD), "auth_required")
    expect(writeDriver.fills).toEqual([])
    expect(writeDriver.clicks).toEqual([])
    expect(writeDriver.evaluateExpressions.length).toBe(1)

    const openDriver = new StubDriver([loginPage()], {
      pageInfo: { url: "https://pilot.example/login", title: "用户登录" },
    })
    await expectToolError(
      makeTools(openDriver).execute("open_page", {
        system: "pilot-system",
        url: "https://pilot.example/login",
      }),
      "auth_required",
    )
    expect(openDriver.navigates).toEqual(["https://pilot.example/login"])
    expect(openDriver.clicks).toEqual([])
  })

  test("FR-014 site skill auth_signals 命中 → auth_required（不依赖通用特征）", async () => {
    const page = recordsPage({ text: "记录查询 出现风控提示，请先核验" })
    const driver = new StubDriver([page])
    const tools = makeTools(driver, {
      siteSkillProvider: () => ({ auth_signals: ["风控提示"] }),
    })
    await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "auth_required")
    expect(driver.fills).toEqual([])
    expect(driver.clicks).toEqual([])
  })

  test("FR-015 site skill page_fingerprint 不符 → page_mismatch，不操作", async () => {
    const wrongPage = recordsPage({
      title: "系统首页",
      tables: [],
      text: "系统首页 欢迎使用",
    })
    const driver = new StubDriver([wrongPage], {
      pageInfo: { url: "https://pilot.example/home", title: "系统首页" },
    })
    const tools = makeTools(driver, {
      siteSkillProvider: () => ({
        entry_urls: ["https://pilot.example/home"],
        page_fingerprint: ["列表表头含「编号」「名称」"],
      }),
    })
    const error = await expectToolError(tools.execute("open_page", { system: "pilot-system" }), "page_mismatch")
    expect(error.message).toBe("页面结构与预期不符，请停下并报告，不要自行重试或猜测操作。")

    const matching = recordsPage()
    const okDriver = new StubDriver([matching], {
      pageInfo: { url: "https://pilot.example/records", title: "记录查询" },
    })
    const okTools = makeTools(okDriver, {
      siteSkillProvider: () => ({
        entry_urls: ["https://pilot.example/records"],
        page_fingerprint: ["列表表头含「编号」「名称」"],
      }),
    })
    const opened = recordOf(await okTools.execute("open_page", { system: "pilot-system" }))
    expect(pageSnapshotOf(opened.snapshot).title).toBe("记录查询")
  })

  test("FR-015 page_fingerprint 短英文词按词边界匹配：back 不误命中 Backup", async () => {
    const backupPage = recordsPage({ title: "Backup" })
    await expectToolError(
      makeTools(new StubDriver([backupPage]), {
        siteSkillProvider: () => ({ page_fingerprint: ["title:back"] }),
      }).execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
      "page_mismatch",
    )
    const backPage = recordsPage({ title: "Back 记录" })
    const okDriver = new StubDriver([backPage])
    const opened = recordOf(
      await makeTools(okDriver, {
        siteSkillProvider: () => ({ page_fingerprint: ["title:back"] }),
      }).execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
    )
    expect(pageSnapshotOf(opened.snapshot).title).toBe("Back 记录")
  })

  test("FR-015 page_fingerprint 仅用于 open_page 入口：无引号特征可匹配，子页与写回读结果页不被误拒", async () => {
    const skillProvider = () => ({
      page_fingerprint: ["页面标题含记录查询", "列表表头含编号、名称"],
    })
    const detail = recordsPage({
      url: "https://pilot.example/detail/1",
      title: "详情",
      text: "记录详情",
      tables: [],
      buttons: [],
      notices: [],
    })
    const driver = new StubDriver([recordsPage(), recordsPage(), detail])
    const tools = makeTools(driver, { siteSkillProvider: skillProvider })
    const opened = recordOf(
      await tools.execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
    )
    expect(pageSnapshotOf(opened.snapshot).title).toBe("记录查询")

    const clicked = recordOf(await tools.execute("click_navigation", { ref: "btn_view" }))
    expect(clicked.ok).toBe(true)
    expect(pageSnapshotOf(clicked.snapshot).title).toBe("详情")
    expect(driver.clicks).toEqual(["btn_view"])

    const subpage = pageSnapshotOf(await tools.execute("read_page", {}))
    expect(subpage.title).toBe("详情")

    const resultPage = recordsPage({
      url: "https://pilot.example/result",
      title: "操作结果",
      text: "操作结果 新备注 保存成功",
      forms: [
        {
          ref: "form_result",
          name: "结果",
          fields: [
            { ref: "field_remark_result", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
      tables: [],
      buttons: [],
      notices: ["保存成功"],
    })
    const filledRecords = recordsPage({
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const writeDriver = new StubDriver([recordsPage(), filledRecords, resultPage])
    const writeTools = makeTools(writeDriver, { siteSkillProvider: skillProvider })
    const written = recordOf(await writeTools.execute("submit_form", WRITE_PAYLOAD))
    expect(written.ok).toBe(true)
    expect(verificationOf(written).status).toBe("ok")
    expect(writeDriver.clicks).toEqual(["btn_save"])

    const wrongDriver = new StubDriver([recordsPage({ title: "别的页面", tables: [] })], {
      pageInfo: { url: "https://pilot.example/other", title: "别的页面" },
    })
    await expectToolError(
      makeTools(wrongDriver, {
        siteSkillProvider: () => ({ page_fingerprint: ["页面标题含不存在特征"] }),
      }).execute("open_page", { system: "pilot-system", url: "https://pilot.example/other" }),
      "page_mismatch",
    )
  })

  test("FR-016 用户接管（近期输入）→ user_takeover，暂停且不抢操作", async () => {
    const driver = new StubDriver([recordsPage()])
    const tools = makeTools(driver, {
      userActivity: () => ({ recentUserInput: true, now: 1_000 }),
    })
    const error = await expectToolError(
      tools.execute("fill_field", { ref: "field_name", value: "张三" }),
      "user_takeover",
    )
    expect(error.message).toBe("用户已接管浏览器，请等待用户操作完成后再继续。")
    expect(driver.fills).toEqual([])
    expect(driver.clicks).toEqual([])
  })

  test("FR-016 提交后会话失效落到登录页 → auth_required（不判成功、不重试）", async () => {
    const pre = recordsPage()
    const afterFill = recordsPage({
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const post = loginPage()
    const driver = new StubDriver([pre, afterFill, post])
    const tools = makeTools(driver)
    await expectToolError(tools.execute("submit_form", WRITE_PAYLOAD), "auth_required")
    expect(driver.fills).toEqual([{ ref: "field_remark", value: "新备注" }])
    expect(driver.clicks).toEqual(["btn_save"])
    expect(driver.evaluateExpressions.length).toBe(3)
  })

  test("FR-016 默认页面输入活动源：页面快照带近期可信用户输入时间戳 → user_takeover，且无需注入测试 provider", async () => {
    const recentPage = recordsPage({ lastUserInputAt: 9_500 } as Partial<RawPage>)
    const recentDriver = new StubDriver([recentPage])
    const recentTools = makeTools(recentDriver, { now: () => 10_000 })
    const error = await expectToolError(
      recentTools.execute("fill_field", { ref: "field_name", value: "张三" }),
      "user_takeover",
    )
    expect(error.message).toBe("用户已接管浏览器，请等待用户操作完成后再继续。")
    expect(recentDriver.fills).toEqual([])
    expect(recentDriver.clicks).toEqual([])

    const stalePage = recordsPage({ lastUserInputAt: 1_000 } as Partial<RawPage>)
    const staleDriver = new StubDriver([stalePage])
    const result = await makeTools(staleDriver, { now: () => 10_000 }).execute("fill_field", {
      ref: "field_name",
      value: "张三",
    })
    expect(result).toEqual({ ok: true, ref: "field_name" })

    const script = PAGE_SNAPSHOT_SCRIPT
    expect(script.includes("isTrusted")).toBe(true)
    expect(script.includes("pointerdown")).toBe(true)
    expect(script.includes("mousedown")).toBe(true)
    expect(script.includes("keydown")).toBe(true)
    expect(script.includes("lastUserInputAt")).toBe(true)
  })

  test("FR-016 默认 runtime（createBridgeRuntime 不注入 userActivity）也能从页面输入活动触发 user_takeover", async () => {
    const driver = new StubDriver([recordsPage({ lastUserInputAt: 9_900 } as Partial<RawPage>)])
    const runtime = createBridgeRuntime({
      driver,
      now: () => 10_000,
      writeSettleTimeoutMs: 0,
      writePollIntervalMs: 10,
      sleep: async () => {},
    })
    await expectToolError(runtime.tools.execute("read_page", {}), "user_takeover")
    expect(driver.clicks).toEqual([])
  })

  test("FR-014/FR-016 远端桥：中继下发的站点技能随 open_page/写工具参数到达，合并本地并缓存供后续调用使用", async () => {
    const remoteSkill = {
      page_fingerprint: ["列表表头含「编号」「名称」"],
      auth_signals: ["风控提示"],
    }
    const driver = new StubDriver([recordsPage(), recordsPage()])
    const tools = makeTools(driver)
    // 无本地站点技能 provider：仅凭服务端下发即可完成入口指纹校验。
    const opened = recordOf(
      await tools.execute("open_page", {
        system: "pilot-system",
        url: "https://pilot.example/records",
        _site_skill: remoteSkill,
      }),
    )
    expect(pageSnapshotOf(opened.snapshot).title).toBe("记录查询")

    // 缓存的服务端 auth_signals 对后续 read_page 生效。
    const riskDriver = new StubDriver([
      recordsPage(),
      recordsPage({ text: "记录查询 出现风控提示" }),
    ])
    const riskTools = makeTools(riskDriver)
    await recordOf(
      await riskTools.execute("open_page", {
        system: "pilot-system",
        url: "https://pilot.example/records",
        _site_skill: remoteSkill,
      }),
    )
    await expectToolError(riskTools.execute("read_page", {}), "auth_required")

    // 合并：本地提供入口地址/指纹，服务端下发 auth_signals。
    const mergeDriver = new StubDriver([recordsPage(), recordsPage({ text: "记录查询 出现风控提示" })])
    const mergeTools = makeTools(mergeDriver, {
      siteSkillProvider: () => ({
        entry_urls: ["https://pilot.example/records"],
        page_fingerprint: ["列表表头含「编号」「名称」"],
      }),
    })
    await recordOf(
      await mergeTools.execute("open_page", {
        system: "pilot-system",
        _site_skill: { auth_signals: ["风控提示"] },
      }),
    )
    expect(mergeDriver.navigates).toEqual(["https://pilot.example/records"])
    await expectToolError(mergeTools.execute("read_page", {}), "auth_required")

    // 写工具同样接受服务端下发的 _site_skill，并在填值前做认证门。
    const writeDriver = new StubDriver([recordsPage({ text: "记录查询 出现风控提示" })])
    await expectToolError(
      makeTools(writeDriver).execute("submit_form", {
        ...WRITE_PAYLOAD,
        _site_skill: { auth_signals: ["风控提示"] },
      }),
      "auth_required",
    )
    expect(writeDriver.fills).toEqual([])
    expect(writeDriver.clicks).toEqual([])

    // 未知字段仍严格拒绝，不能借 _site_skill 放宽 payload 形状。
    const badDriver = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(badDriver).execute("submit_form", { ...WRITE_PAYLOAD, extra: "field" }),
      "bad_input",
    )
    expect(badDriver.connects).toEqual([])
  })

  test("FR-014/FR-015/FR-016 真实试点站点技能：加载仓库 pilot-system.md，auth_signals 可命中且 page_fingerprint 可用于入口识别", async () => {
    const repoSkillsRoot = resolve(import.meta.dir, "../../../skills")
    const skill = loadLocalSiteSkill("pilot-system", { OPENHIVE_SYSTEM_SKILLS_ROOT: repoSkillsRoot })
    expect(skill !== null).toBe(true)
    if (skill === null) return
    expect(Array.isArray(skill.auth_signals)).toBe(true)
    expect((skill.auth_signals ?? []).length).toBeGreaterThan(0)
    expect((skill.page_fingerprint ?? []).length).toBeGreaterThan(0)

    const dynamicCodePage = recordsPage({ text: "记录查询 请提供动态口令" })
    const authDriver = new StubDriver([dynamicCodePage])
    const authTools = makeTools(authDriver, { siteSkillProvider: () => skill })
    await expectToolError(
      authTools.execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
      "auth_required",
    )
    expect(authDriver.fills).toEqual([])

    const normalPage = recordsPage()
    const okDriver = new StubDriver([normalPage])
    const okTools = makeTools(okDriver, { siteSkillProvider: () => skill })
    const opened = recordOf(
      await okTools.execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
    )
    expect(pageSnapshotOf(opened.snapshot).title).toBe("记录查询")
  })

  test("FR-015 本地站点技能读取：合法 id 解析列表字段；非法 id/缺失安全返回 null", () => {
    const root = mkdtempSync(join(tmpdir(), "openhive-bridge-skill-"))
    try {
      const sites = join(root, "browser-automation", "sites")
      mkdirSync(sites, { recursive: true })
      writeFileSync(
        join(sites, "pilot-system.md"),
        [
          "---",
          "id: pilot-system",
          "name: 试点业务系统",
          "entry_urls:",
          "  - https://pilot.example/records",
          "page_fingerprint:",
          "  - 列表表头含「编号」「名称」",
          "auth_signals:",
          "  - 风控提示",
          "forbidden:",
          "  - 删除",
          "writes:",
          "  - 保存",
          "---",
          "",
          "# 正文",
        ].join("\n"),
      )
      const env = { OPENHIVE_SYSTEM_SKILLS_ROOT: root }
      const skill = loadLocalSiteSkill("pilot-system", env)
      expect(skill).not.toBeNull()
      expect(skill?.entry_urls).toEqual(["https://pilot.example/records"])
      expect(skill?.page_fingerprint).toEqual(["列表表头含「编号」「名称」"])
      expect(skill?.auth_signals).toEqual(["风控提示"])
      expect(skill?.forbidden).toEqual(["删除"])
      expect(skill?.writes).toEqual(["保存"])

      expect(loadLocalSiteSkill("../pilot-system", env)).toBeNull()
      expect(loadLocalSiteSkill("PILOT", env)).toBeNull()
      expect(loadLocalSiteSkill("missing", env)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})


describe("028 fix wave1 · 站点技能 forbidden/writes 硬拦与 system 直达（FR-017/FR-018/FR-023）", () => {
  const repoSkillsRoot = () => resolve(import.meta.dir, "../../../skills")
  const pilotSkill = () => loadLocalSiteSkill("pilot-system", { OPENHIVE_SYSTEM_SKILLS_ROOT: repoSkillsRoot() })

  test("FR-018/fix wave2 短语安全：与/和不拆出单字词（「参与」不拦目标「参」）；引号单字仍按显式禁止词拦", async () => {
    const page = recordsPage({
      buttons: [
        { ref: "btn_shen", label: "参", tag: "a", href: "https://pilot.example/detail/2" },
        { ref: "btn_del", label: "删", tag: "a", href: "https://pilot.example/detail/3" },
      ],
    })
    const allowedDriver = new StubDriver([page, page])
    const allowedTools = makeTools(allowedDriver, { siteSkillProvider: () => ({ forbidden: ["参与"] }) })
    await recordOf(await allowedTools.execute("click_navigation", { ref: "btn_shen", system: "pilot-system" }))
    expect(allowedDriver.clicks).toEqual(["btn_shen"])

    const quotedDriver = new StubDriver([page])
    await expectToolError(
      makeTools(quotedDriver, { siteSkillProvider: () => ({ forbidden: ["「删」"] }) }).execute("click_navigation", {
        ref: "btn_del",
        system: "pilot-system",
      }),
      "forbidden_action",
    )
    expect(quotedDriver.clicks).toEqual([])
  })

  test("FR-017 本地站点技能解析 forbidden/writes 字段并保留", () => {
    const skill = pilotSkill()
    expect(skill !== null).toBe(true)
    expect((skill?.forbidden ?? []).length).toBeGreaterThan(0)
    expect((skill?.writes ?? []).length).toBeGreaterThan(0)
    expect(skill?.forbidden?.some((item) => item.includes("批量删除"))).toBe(true)
  })

  test("FR-018 真实 pilot forbidden：批量删除写目标被拒 forbidden_action，0 次 fill/click；允许的保存仍可用", async () => {
    const page = recordsPage({
      buttons: [
        { ref: "btn_bulk", label: "批量删除", tag: "button", type: "submit" },
        { ref: "btn_save", label: "保存", tag: "button", type: "submit" },
      ],
    })
    const blockedDriver = new StubDriver([page])
    const blocked = await expectToolError(
      makeTools(blockedDriver, { siteSkillProvider: () => pilotSkill() }).execute("delete_record", {
        ...WRITE_PAYLOAD,
        operation: "delete",
        target: "btn_bulk",
        changes: [{ field: "编号", before: "1", after: null }],
      }),
      "forbidden_action",
    )
    expect(blocked.message).toContain("禁止")
    expect(blockedDriver.fills).toEqual([])
    expect(blockedDriver.clicks).toEqual([])

    const allowedDriver = new StubDriver([
      page,
      recordsPage({ notices: ["保存成功"], text: "记录查询 保存成功" }),
    ])
    const ok = recordOf(
      await makeTools(allowedDriver, { siteSkillProvider: () => pilotSkill() }).execute("save_record", {
        ...WRITE_PAYLOAD,
        operation: "update",
        target: "btn_save",
        changes: [],
      }),
    )
    expect(ok.ok).toBe(true)
    expect(allowedDriver.clicks).toEqual(["btn_save"])
  })

  test("FR-018 forbidden 页面/按钮/字段：open_page URL 预检不导航、点击/填写命中即拒", async () => {
    // URL 预检（open_page 在导航前拒绝，不触碰驱动）。
    const urlDriver = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(urlDriver, {
        siteSkillProvider: () => ({ forbidden: ["url:https://pilot.example/admin"] }),
      }).execute("open_page", { system: "pilot-system", url: "https://pilot.example/admin" }),
      "forbidden_action",
    )
    expect(urlDriver.navigates).toEqual([])
    expect(urlDriver.connects).toEqual([])

    // open_page 页面内容命中页面级禁止词需要显式 page: 前缀（无前缀默认只匹配操作目标）。
    const pageDriver = new StubDriver([recordsPage({ title: "权限管理", text: "权限管理 用户列表" })])
    await expectToolError(
      makeTools(pageDriver, {
        siteSkillProvider: () => ({ forbidden: ["page:权限管理、用户管理与系统配置页面"] }),
      }).execute("open_page", {
        system: "pilot-system",
        url: "https://pilot.example/records",
      }),
      "forbidden_action",
    )

    // click_navigation 命中禁止按钮文案。
    const navDriver = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(navDriver, {
        siteSkillProvider: () => ({ forbidden: ["button:查看详情"] }),
      }).execute("click_navigation", { ref: "btn_view", system: "pilot-system" }),
      "forbidden_action",
    )
    expect(navDriver.clicks).toEqual([])

    // fill_field 命中禁止字段。
    const fillDriver = new StubDriver([recordsPage()])
    await expectToolError(
      makeTools(fillDriver, {
        siteSkillProvider: () => ({ forbidden: ["field:备注"] }),
      }).execute("fill_field", { ref: "field_remark", value: "x", system: "pilot-system" }),
      "forbidden_action",
    )
    expect(fillDriver.fills).toEqual([])
  })

  test("FR-017/FR-018 read_page/read_table/fill_field/click_navigation 接受可选 system + _site_skill，并沿用缓存", async () => {
    const remoteSkill = {
      auth_signals: ["风控提示"],
      forbidden: ["button:查看详情"],
    }
    // read_page：远端 auth_signals 生效。
    const readDriver = new StubDriver([recordsPage({ text: "记录查询 出现风控提示" })])
    await expectToolError(
      makeTools(readDriver).execute("read_page", { system: "pilot-system", _site_skill: remoteSkill }),
      "auth_required",
    )

    // read_table 接受 system/_site_skill，且缓存后后续无 system 的 click_navigation 也生效。
    const clickDriver = new StubDriver([recordsPage(), recordsPage()])
    const clickTools = makeTools(clickDriver)
    await recordOf(
      await clickTools.execute("read_table", {
        ref: "table_records",
        system: "pilot-system",
        _site_skill: remoteSkill,
      }),
    )
    await expectToolError(clickTools.execute("click_navigation", { ref: "btn_view" }), "forbidden_action")
    expect(clickDriver.clicks).toEqual([])

    // fill_field：远端 auth_signals 生效（0 次 fill）。
    const fillDriver = new StubDriver([recordsPage({ text: "记录查询 出现风控提示" })])
    await expectToolError(
      makeTools(fillDriver).execute("fill_field", {
        ref: "field_name",
        value: "张三",
        system: "pilot-system",
        _site_skill: { auth_signals: ["风控提示"] },
      }),
      "auth_required",
    )
    expect(fillDriver.fills).toEqual([])

    // 非法 system 格式 → bad_input，不触驱动。
    const badDriver = new StubDriver([recordsPage()])
    for (const system of ["Pilot", "a/b", "", "pilot system"]) {
      await expectToolError(
        makeTools(badDriver).execute("read_page", { system }),
        "bad_input",
      )
    }
    await expectToolError(
      makeTools(badDriver).execute("fill_field", { ref: "field_name", value: "x", system: "BAD" }),
      "bad_input",
    )
    await expectToolError(
      makeTools(badDriver).execute("submit_form", { ...WRITE_PAYLOAD, system: "BAD" }),
      "bad_input",
    )
    expect(badDriver.connects).toEqual([])
  })

  test("FR-018/fix wave2 真实 PAGE_SNAPSHOT_SCRIPT DOM：页面正文含禁止按钮/导航文案时，默认只拦目标，允许操作不被误杀；显式 page 规则才拦页", async () => {
    const html = `<!doctype html><html><head><title>记录查询</title></head><body>
      <h1>记录查询</h1>
      <nav>
        <a href="https://pilot.example/permissions">权限管理</a>
        <a href="https://pilot.example/users">用户管理</a>
        <a href="https://pilot.example/config">系统配置</a>
      </nav>
      <form name="记录表单">
        <label for="remark">备注</label>
        <input id="remark" name="remark" type="text" value="旧备注">
      </form>
      <table>
        <tr><th>编号</th><th>名称</th></tr>
        <tr><td>1</td><td>甲</td></tr>
      </table>
      <a href="https://pilot.example/detail/1">查看详情</a>
      <button type="button">保存</button>
      <button type="button">批量删除</button>
    </body></html>`
    const window = new Window({ url: "https://pilot.example/records" })
    let raw: RawPage
    try {
      window.document.write(html)
      window.document.close()
      const evaluated = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      raw = {
        ...evaluated,
        url: "https://pilot.example/records",
        title: evaluated.title ?? "记录查询",
        text: evaluated.text ?? "",
      }
    } finally {
      await window.happyDOM.close()
    }
    // 真 DOM 抽出的页面正文确实同时含禁止按钮与禁止导航文案（独立评审回归根因）。
    expect(raw.text).toContain("批量删除")
    expect(raw.text).toContain("权限管理")
    expect(raw.text).toContain("用户管理")
    expect(raw.text).toContain("系统配置")

    const skill = pilotSkill()
    expect(skill !== null).toBe(true)
    expect(skill?.forbidden?.length ?? 0).toBeGreaterThan(0)
    const pageInfo = { url: "https://pilot.example/records", title: "记录查询" }

    // 1) open_page 允许：默认无前缀规则不匹配整页正文（即便正文含「批量删除」「权限管理」）。
    const openDriver = new StubDriver([structuredClone(raw)], { pageInfo })
    const opened = recordOf(
      await makeTools(openDriver, { siteSkillProvider: () => skill }).execute("open_page", { system: "pilot-system" }),
    )
    const snapshot = pageSnapshotOf(opened.snapshot)
    const buttonLabel = (label: string) => {
      const button = snapshot.buttons.find((item) => item.label === label)
      if (button === undefined) throw new Error(`页面缺少按钮：${label}`)
      return button
    }
    const remark = snapshot.forms.flatMap((form) => form.fields).find((field) => field.label === "备注")
    if (remark === undefined) throw new Error("页面缺少字段：备注")
    const save = buttonLabel("保存")
    const bulk = buttonLabel("批量删除")
    const detail = buttonLabel("查看详情")
    const permissions = buttonLabel("权限管理")

    // 2) 允许的 click_navigation（查看详情）成功；点禁止导航（权限管理）被 forbidden_action 拦。
    const clickDriver = new StubDriver([structuredClone(raw), structuredClone(raw)])
    await recordOf(
      await makeTools(clickDriver, { siteSkillProvider: () => skill }).execute("click_navigation", {
        ref: detail.ref,
        system: "pilot-system",
      }),
    )
    expect(clickDriver.clicks).toEqual([detail.ref])

    const forbiddenNavDriver = new StubDriver([structuredClone(raw)])
    await expectToolError(
      makeTools(forbiddenNavDriver, { siteSkillProvider: () => skill }).execute("click_navigation", {
        ref: permissions.ref,
        system: "pilot-system",
      }),
      "forbidden_action",
    )
    expect(forbiddenNavDriver.clicks).toEqual([])

    // 3) 允许的 fill_field（备注）成功。
    const fillDriver = new StubDriver([structuredClone(raw)])
    await recordOf(
      await makeTools(fillDriver, { siteSkillProvider: () => skill }).execute("fill_field", {
        ref: remark.ref,
        value: "新备注",
        system: "pilot-system",
      }),
    )
    expect(fillDriver.fills).toEqual([{ ref: remark.ref, value: "新备注" }])

    // 4) 允许的 save_record（target=保存）成功回读；写禁止目标（批量删除）被 forbidden_action 拦且 0 fill/click。
    const saveDriver = new StatefulPageDriver(structuredClone(raw), (page) => {
      const mutable = page as unknown as { notices?: string[]; text?: string }
      mutable.notices = [...(mutable.notices ?? []), "保存成功"]
      mutable.text = `${mutable.text ?? ""} 保存成功`
    })
    const saved = recordOf(
      await makeTools(saveDriver, { siteSkillProvider: () => skill }).execute("save_record", {
        ...WRITE_PAYLOAD,
        object: "表单：修改记录",
        operation: "update",
        target: save.ref,
        changes: [{ field: "备注", before: "旧备注", after: "新备注" }],
      }),
    )
    expect(saved.ok).toBe(true)
    expect(saveDriver.clicks).toEqual([save.ref])

    const bulkDriver = new StatefulPageDriver(structuredClone(raw))
    await expectToolError(
      makeTools(bulkDriver, { siteSkillProvider: () => skill }).execute("delete_record", {
        ...WRITE_PAYLOAD,
        operation: "delete",
        target: bulk.ref,
        changes: [{ field: "编号", before: "1", after: null }],
      }),
      "forbidden_action",
    )
    expect(bulkDriver.fills).toEqual([])
    expect(bulkDriver.clicks).toEqual([])

    // 5) 显式 page: 规则才拦整页（同一真实 DOM：正文含权限管理/用户管理/系统配置）。
    const pageRuleSkill = {
      ...skill,
      forbidden: [...(skill?.forbidden ?? []), "page:权限管理、用户管理与系统配置页面"],
    }
    const explicitDriver = new StubDriver([structuredClone(raw)], { pageInfo })
    await expectToolError(
      makeTools(explicitDriver, { siteSkillProvider: () => pageRuleSkill }).execute("open_page", {
        system: "pilot-system",
      }),
      "forbidden_action",
    )
  })
})

// ---------------------------------------------------------------------------
// index 工厂接线（不启动真实 WS / 浏览器）
// ---------------------------------------------------------------------------

describe("T017 index · 工厂接线", () => {
  test("FR-009 createBridgeRuntime 注入桩驱动即可注册 10 个工具 handler，不启动浏览器/WS", async () => {
    const driver = new StubDriver([recordsPage()], {
      pageInfo: { url: "https://pilot.example/records", title: "记录查询" },
    })
    const runtime = createBridgeRuntime({
      driver,
      writeSettleTimeoutMs: 0,
      now: () => 0,
      sleep: async () => {},
    })
    expect(driver.connects).toEqual([])
    expect(Object.keys(runtime.handlers).length).toBe(10)
    expect(runtime.handlers.list_systems === undefined).toBe(true)
    expect(runtime.handlers.get_site_skill === undefined).toBe(true)

    const page = await runtime.handlers.read_page!({
      requestId: "req_1",
      tool: "read_page",
      args: {},
      timeoutMs: 30_000,
    })
    expect(pageSnapshotOf(page).title).toBe("记录查询")
    expect(driver.connects.length).toBe(1)
    expect(driver.evaluateExpressions).toEqual([PAGE_SNAPSHOT_SCRIPT])
  })
})

describe("028 fix wave1 · FR-002 桥运行时自检诊断", () => {
  test("FR-002 createBridgeRuntime 默认从驱动 diagnostics() 读取，驱动失败回落 undefined", () => {
    class DiagDriver extends StubDriver {
      current = "not_found" as const
      diagnostics() {
        return { browser: this.current }
      }
    }
    const driver = new DiagDriver([recordsPage()])
    const runtime = createBridgeRuntime({ driver })
    expect(runtime.diagnostics?.()).toEqual({ browser: "not_found" })

    const omni = new StubDriver([recordsPage()])
    const runtime2 = createBridgeRuntime({ driver: omni, diagnostics: { browser: "busy" } })
    expect(runtime2.diagnostics?.()).toEqual({ browser: "busy" })
    expect(createBridgeRuntime({ driver: omni }).diagnostics === undefined).toBe(true)
  })
})

describe("028 fix wave1 · 截图上限独立于快照上限（FR-002/FR-008）", () => {
  test("FR-002 快照上限很小（32B）时默认截图上限仍 4MiB：1KB 截图成功；env 覆盖小时 snapshot_limited", async () => {
    const bigShot = { mimeType: "image/png", data: "A".repeat(1024) }
    const driver = new StubDriver([recordsPage()], { shot: bigShot })
    const tools = makeTools(driver, { env: { OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES: "32" } })
    const shot = await tools.execute("screenshot", { reason: "核对" })
    expect(shot).toEqual(bigShot)

    const smallDriver = new StubDriver([recordsPage()], { shot: bigShot })
    const smallTools = makeTools(smallDriver, { env: { OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: "100" } })
    await expectToolError(smallTools.execute("screenshot", { reason: "核对" }), "snapshot_limited")
  })
})

describe("028 fix wave1 · FR-015 失败附带快照摘要与截图", () => {
  test("FR-015 page_mismatch / element_not_found 附有界快照 + 截图；auth_required 只附快照不截图", async () => {
    const mismatchDriver = new StubDriver([recordsPage()], { shot: { mimeType: "image/png", data: "QUJD" } })
    const mismatch = await expectToolError(
      makeTools(mismatchDriver, {
        env: { OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES: "600" },
        siteSkillProvider: () => ({ page_fingerprint: ["页面标题含不存在特征"] }),
      }).execute("open_page", { system: "pilot-system", url: "https://pilot.example/records" }),
      "page_mismatch",
    )
    expect(isRecordValue(mismatch.attachments)).toBe(true)
    expect(isRecordValue(mismatch.attachments?.snapshot)).toBe(true)
    expect(pageSnapshotOf(mismatch.attachments?.snapshot).truncated).toBe(true)
    expect(mismatch.attachments?.screenshot).toEqual({ mimeType: "image/png", data: "QUJD" })
    expect(Buffer.byteLength(JSON.stringify(mismatch.attachments?.snapshot), "utf8")).toBeLessThanOrEqual(600)

    const elementDriver = new StubDriver([recordsPage()], { shot: { mimeType: "image/png", data: "QUJD" } })
    const element = await expectToolError(
      makeTools(elementDriver).execute("read_table", { ref: "table_missing" }),
      "element_not_found",
    )
    expect(isRecordValue(element.attachments?.snapshot)).toBe(true)
    expect(element.attachments?.screenshot).toEqual({ mimeType: "image/png", data: "QUJD" })

    const loginDriver = new StubDriver([loginPage()], { shot: { mimeType: "image/png", data: "QUJD" } })
    const auth = await expectToolError(makeTools(loginDriver).execute("read_page", {}), "auth_required")
    expect(isRecordValue(auth.attachments?.snapshot)).toBe(true)
    expect(auth.attachments?.screenshot === undefined).toBe(true)
    expect(loginDriver.screenshotCalls).toEqual([])
  })

  test("FR-015 截图超过截图上限时省略并置 screenshotOmitted 标记；无关错误不附附件", async () => {
    const oversize = new StubDriver([recordsPage()], { shot: { mimeType: "image/png", data: "A".repeat(100) } })
    const error = await expectToolError(
      makeTools(oversize, { screenshotMaxBytes: 10 }).execute("read_table", { ref: "table_missing" }),
      "element_not_found",
    )
    expect(error.attachments?.screenshot === undefined).toBe(true)
    expect(error.attachments?.screenshotOmitted).toBe(true)
    expect(isRecordValue(error.attachments?.snapshot)).toBe(true)

    const bad = await expectToolError(
      makeTools(new StubDriver([recordsPage()])).execute("open_page", { system: "pilot-system", url: "file:///x" }),
      "bad_input",
    )
    expect(bad.attachments === undefined).toBe(true)
  })
})

describe("028 fix wave1 · I7 廉价安全/正确性（FR-023/FR-009/FR-012/FR-006）", () => {
  test("FR-023 open_page 控制字符协议绕过一律 bad_input 且不导航；Page.navigate 同口径", async () => {
    for (const url of [
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "da\nta:text/html,<h1>x</h1>",
      "\u0000javascript:alert(1)",
      "blob:https://pilot.example/x",
      "about:blank",
    ]) {
      const driver = new StubDriver([recordsPage()])
      await expectToolError(makeTools(driver).execute("open_page", { system: "pilot-system", url }), "bad_input")
      expect(driver.navigates).toEqual([])
      expect(driver.connects).toEqual([])
    }
  })

  test("FR-023 写目标锚点解析后非 http(s)（file/javascript/data/控制字符）拒绝；相对 http 链接允许", async () => {
    for (const href of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x"]) {
      const page = recordsPage({
        buttons: [{ ref: "btn_evil", label: "保存", tag: "a", href, type: "" }],
      })
      const driver = new StubDriver([page])
      await expectToolError(
        makeTools(driver).execute("save_record", {
          ...WRITE_PAYLOAD,
          operation: "update",
          target: "btn_evil",
          changes: [],
        }),
        "element_not_found",
      )
      expect(driver.fills).toEqual([])
      expect(driver.clicks).toEqual([])
    }

    const relative = recordsPage({
      buttons: [{ ref: "btn_rel", label: "保存", tag: "a", href: "/save", type: "" }],
    })
    const okDriver = new StubDriver([
      relative,
      recordsPage({ notices: ["保存成功"], text: "记录查询 保存成功" }),
    ])
    const ok = recordOf(
      await makeTools(okDriver).execute("save_record", {
        ...WRITE_PAYLOAD,
        operation: "update",
        target: "btn_rel",
        changes: [],
      }),
    )
    expect(ok.ok).toBe(true)
    expect(okDriver.clicks).toEqual(["btn_rel"])
  })

  test("FR-012 失败提示词收窄：成功页含「暂无错误/无异常」不误判 result_mismatch；真实失败提示仍失败", async () => {
    const benign = recordsPage({
      text: "记录查询 新备注 暂无错误 保存成功",
      notices: ["暂无错误，保存成功"],
      forms: [
        {
          ref: "form_search",
          name: "查询表单",
          fields: [
            { ref: "field_name", label: "姓名", type: "text", value: "", readonly: false, required: false },
            { ref: "field_remark", label: "备注", type: "text", value: "新备注", readonly: false, required: false },
          ],
        },
      ],
    })
    const afterFill = recordsPage({
      text: "记录查询 旧备注",
      notices: [],
      forms: benign.forms,
    })
    const driver = new StubDriver([recordsPage(), afterFill, benign])
    const result = recordOf(await makeTools(driver).execute("submit_form", WRITE_PAYLOAD))
    expect(result.ok).toBe(true)

    const realFailure = new StubDriver([
      recordsPage(),
      recordsPage({ text: "记录查询 新备注", forms: benign.forms }),
      recordsPage({ notices: ["记录不存在"], text: "记录查询 记录不存在" }),
    ])
    await expectToolError(makeTools(realFailure).execute("submit_form", WRITE_PAYLOAD), "write_failed")
  })

  test("FR-006 read_page focus 提示优先匹配表格（裁剪后仍在）", async () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, i) => [`${i + 1}`, `内容-${i + 1}-${"x".repeat(40)}`])
    const page = recordsPage({
      forms: [],
      buttons: [],
      text: "记录查询",
      tables: [
        { ref: "table_big", caption: "全量列表", headers: ["编号", "内容"], rows: rows(80), rowCount: 80 },
        { ref: "table_focus", caption: "重点列表", headers: ["编号", "内容"], rows: rows(2), rowCount: 2 },
      ],
    })
    const driver = new StubDriver([page])
    const snapshot = pageSnapshotOf(
      await makeTools(driver, { env: { OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES: "600" } }).execute("read_page", {
        focus: "重点列表",
      }),
    )
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.tables[0]?.ref).toBe("table_focus")
    expect(snapshot.focusHint ?? "").toContain("重点列表")
  })
})
