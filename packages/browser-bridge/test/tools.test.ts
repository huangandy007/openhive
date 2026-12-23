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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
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

      expect(loadLocalSiteSkill("../pilot-system", env)).toBeNull()
      expect(loadLocalSiteSkill("PILOT", env)).toBeNull()
      expect(loadLocalSiteSkill("missing", env)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
