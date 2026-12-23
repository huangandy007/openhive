/**
 * T016 · 页面结构化快照、裁剪与驱动接口（FR-006 / FR-008 / FR-015：找不到元素停下）。
 *
 * 纯逻辑用例：fixture HTML / stub eval，不启动真实浏览器、不触网、不使用真实计时等待。
 * - FR-006：结构化抽取表单/表格/按钮/提示；按钮 navigate|write|unknown，unknown 不可走 click_navigation；
 * - FR-008：密码类字段值恒为空（含大写与未知类型）、不泄露 HTML/脚本/隐藏字段、超限裁剪到上限；
 * - 驱动：Attach/Owned 可通过同一 `BrowserDriver` 接口切换；Owned 启动受注入 finder 门控。
 */

import { describe, expect, test } from "bun:test"
import {
  AttachCdpDriver,
  AutoBrowserDriver,
  BrowserDriverError,
  ELEMENT_NOT_FOUND_MESSAGE,
  OwnedBrowserDriver,
  createBrowserDriver,
  selectBrowserDriver,
  browserCandidatePaths,
  defaultBrowserFinder,
  type BrowserDriver,
  type BrowserSpawn,
  type CdpFetch,
  type CdpSocket,
} from "../src/cdp"
import {
  DEFAULT_SNAPSHOT_MAX_BYTES,
  BROWSER_SNAPSHOT_MAX_BYTES_ENV,
} from "../src/constants"
import {
  buildPageSnapshot,
  extractSnapshotFromHtml,
  isNavigableHref,
  isNavigationClickable,
  parseFixtureHtml,
  snapshotMaxBytesFromEnv,
} from "../src/snapshot"

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")

function htmlWithFormAndTable(rowCount: number, cellLength = 500): string {
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const id = String(index + 1).padStart(3, "0")
    const name = `${"长文本".repeat(Math.ceil(cellLength / 9))}${index}`
    return `<tr><td>${id}</td><td>${name}</td></tr>`
  }).join("")
  return `<!doctype html>
<html><head><title>线索列表</title></head><body>
  <form name="线索登记">
    <label for="person-name">姓名</label>
    <input id="person-name" name="name" value="张三" required>
    <label for="person-phone">联系电话</label>
    <input id="person-phone" name="phone" value="13800000000" readonly>
    <label for="person-desc">描述</label>
    <textarea id="person-desc" name="desc">线索描述</textarea>
  </form>
  <div role="alert">加载完成</div>
  <button type="submit">提交</button>
  <table>
    <caption>线索列表</caption>
    <thead><tr><th>编号</th><th>名称</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body></html>`
}

describe("T016 snapshot · FR-006 结构化抽取", () => {
  test("FR-006 抽取表单字段、表格、按钮分类与提示文本，且不泄露 HTML/脚本/隐藏字段", () => {
    const html = `<!doctype html>
<html><head><title>新增线索</title>
  <style>.secret-style { color: red }</style>
  <script>window.SCRIPT_SECRET = "SCRIPT_SECRET_VALUE"</script>
</head><body>
  <form name="新增线索登记">
    <label for="f-name">姓名</label>
    <input id="f-name" name="name" type="text" value="张三" required>
    <label for="f-type">类型</label>
    <select id="f-type" name="type" readonly>
      <option value="">请选择</option>
      <option value="case" selected>案件</option>
    </select>
    <label for="f-desc">描述</label>
    <textarea id="f-desc" name="desc">简要描述</textarea>
    <label for="f-check">已核实</label>
    <input id="f-check" name="verified" type="checkbox" value="yes" checked>
    <label for="f-date">日期</label>
    <input id="f-date" name="date" type="date" value="2026-12-23">
    <label for="f-file">附件</label>
    <input id="f-file" name="file" type="file">
    <input type="hidden" name="csrf" value="HIDDEN_SECRET_VALUE">
    <label for="f-pass">口令</label>
    <input id="f-pass" name="pass" type="PASSWORD" value="PASSWORD_SECRET_VALUE">
    <label for="f-weird">特殊控件</label>
    <input id="f-weird" name="weird" type="weird-widget" value="UNKNOWN_SECRET_VALUE">
    <label for="f-hint">二次口令</label>
    <input id="f-hint" name="userPassword" type="text" value="HINT_SECRET_VALUE">
  </form>
  <table>
    <caption>线索列表</caption>
    <thead><tr><th>编号</th><th>名称</th></tr></thead>
    <tbody>
      <tr><td>001</td><td>线索一</td></tr>
      <tr><td>002</td><td>线索二</td></tr>
    </tbody>
  </table>
  <a href="/list?page=2">下一页</a>
  <button type="submit">提交</button>
  <button type="button">帮助</button>
  <a href="javascript:void(0)">删除记录</a>
  <div role="alert">保存成功</div>
  <span class="error-msg">编号不能为空</span>
</body></html>`

    const snapshot = extractSnapshotFromHtml(html, { url: "https://example.test/new" })
    expect(snapshot.url).toBe("https://example.test/new")
    expect(snapshot.title).toBe("新增线索")
    expect(snapshot.snapshotId.startsWith("snap_")).toBe(true)
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.focusHint === null).toBe(true)
    expect(snapshot.bytes).toBe(bytesOf(snapshot))

    expect(snapshot.forms.length).toBe(1)
    expect(snapshot.forms[0]!.name).toBe("新增线索登记")
    const fields = snapshot.forms[0]!.fields
    const byLabel = (label: string) => fields.find((field) => field.label === label)
    expect(byLabel("姓名")).toMatchObject({ type: "text", value: "张三", required: true, readonly: false })
    expect(byLabel("类型")).toMatchObject({ type: "select", value: "case", readonly: true })
    expect(byLabel("描述")).toMatchObject({ type: "textarea", value: "简要描述" })
    expect(byLabel("已核实")).toMatchObject({ type: "checkbox", value: "yes" })
    expect(byLabel("日期")).toMatchObject({ type: "date", value: "2026-12-23" })
    expect(byLabel("附件")).toMatchObject({ type: "file", value: "" })
    // 隐藏字段不进入快照。
    expect(fields.some((field) => field.label === "csrf" || field.value === "HIDDEN_SECRET_VALUE")).toBe(false)

    expect(snapshot.tables.length).toBe(1)
    expect(snapshot.tables[0]!).toMatchObject({
      caption: "线索列表",
      headers: ["编号", "名称"],
      rowCount: 2,
      truncated: false,
    })
    expect(snapshot.tables[0]!.rows).toEqual([
      ["001", "线索一"],
      ["002", "线索二"],
    ])

    const buttonByLabel = (label: string) => snapshot.buttons.find((button) => button.label === label)
    expect(buttonByLabel("下一页")?.kind).toBe("navigate")
    expect(buttonByLabel("提交")?.kind).toBe("write")
    expect(buttonByLabel("帮助")?.kind).toBe("unknown")
    expect(buttonByLabel("删除记录")?.kind).toBe("write")
    expect(isNavigationClickable(buttonByLabel("下一页")!)).toBe(true)
    expect(isNavigationClickable(buttonByLabel("帮助")!)).toBe(false)
    expect(isNavigationClickable(buttonByLabel("提交")!)).toBe(false)

    expect(snapshot.notices).toContain("保存成功")
    expect(snapshot.notices).toContain("编号不能为空")

    const serialized = JSON.stringify(snapshot)
    expect(serialized.includes("SCRIPT_SECRET_VALUE")).toBe(false)
    expect(serialized.includes("HIDDEN_SECRET_VALUE")).toBe(false)
    expect(serialized.includes("PASSWORD_SECRET_VALUE")).toBe(false)
    expect(serialized.includes("UNKNOWN_SECRET_VALUE")).toBe(false)
    expect(serialized.includes("HINT_SECRET_VALUE")).toBe(false)
    expect(serialized.includes("<script")).toBe(false)
    expect(serialized.includes("<style")).toBe(false)
    expect(serialized.includes("<input")).toBe(false)
    expect(serialized.includes("secret-style")).toBe(false)
    // 结构化白名单字段之外不夹带全文/脚本字段。
    expect(Object.keys(snapshot).sort()).toEqual([
      "buttons",
      "bytes",
      "focusHint",
      "forms",
      "notices",
      "snapshotId",
      "tables",
      "title",
      "truncated",
      "url",
    ])
  })

  test("FR-006 无表单字段/表格时仍返回合法快照，未知按钮保持 unknown（按写处理）", () => {
    const snapshot = extractSnapshotFromHtml(
      `<html><head><title>空白页</title></head><body><button type="button">神秘操作</button></body></html>`,
      { maxBytes: 2048 },
    )
    expect(snapshot.forms.length).toBe(0)
    expect(snapshot.tables.length).toBe(0)
    expect(snapshot.buttons.length).toBe(1)
    expect(snapshot.buttons[0]!.kind).toBe("unknown")
    expect(isNavigationClickable(snapshot.buttons[0]!)).toBe(false)
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.bytes).toBe(bytesOf(snapshot))
    expect(snapshot.bytes <= 2048).toBe(true)
  })

  test("FR-006 表单标签关联：显式 label[for]、隐式 label、aria-label 与占位符", () => {
    const html = `<html><head><title>标签</title></head><body>
      <form>
        <label for="a">显式标签</label><input id="a" name="a">
        <label>隐式标签<input name="b"></label>
        <input name="c" aria-label="读屏标签">
        <input name="d" placeholder="占位标签">
      </form>
    </body></html>`
    const snapshot = extractSnapshotFromHtml(html)
    const labels = snapshot.forms[0]!.fields.map((field) => field.label)
    expect(labels).toEqual(["显式标签", "隐式标签", "读屏标签", "占位标签"])
  })
})

describe("T016 snapshot · FR-008 密码清空与快照护栏", () => {
  test("FR-008 密码类字段值恒为空：大写类型、未知类型、名称提示密码均清空", () => {
    const html = `<html><head><title>密码</title></head><body>
      <form>
        <label for="p1">大写密码</label><input id="p1" name="p1" type="PASSWORD" value="SECRET_UPPER">
        <label for="p2">未知控件</label><input id="p2" name="p2" type="mystery" value="SECRET_UNKNOWN">
        <label for="p3">名称提示</label><input id="p3" name="userPassword" type="text" value="SECRET_HINT">
        <label for="p4">明文</label><input id="p4" name="plain" type="text" value="VISIBLE_OK">
      </form>
    </body></html>`
    const snapshot = extractSnapshotFromHtml(html)
    const fields = snapshot.forms[0]!.fields
    const byLabel = (label: string) => fields.find((field) => field.label === label)
    expect(byLabel("大写密码")).toMatchObject({ type: "password", value: "" })
    expect(byLabel("未知控件")).toMatchObject({ type: "unknown", value: "" })
    expect(byLabel("名称提示")).toMatchObject({ type: "password", value: "" })
    expect(byLabel("明文")).toMatchObject({ type: "text", value: "VISIBLE_OK" })
    const serialized = JSON.stringify(snapshot)
    expect(serialized.includes("SECRET_UPPER")).toBe(false)
    expect(serialized.includes("SECRET_UNKNOWN")).toBe(false)
    expect(serialized.includes("SECRET_HINT")).toBe(false)
  })

  test("FR-008 上限内不裁剪；超过上限按上限裁剪并保留表单字段/提示文本、表格前 N 行", () => {
    const html = htmlWithFormAndTable(120, 500)
    const full = extractSnapshotFromHtml(html)
    expect(full.forms.length).toBe(1)
    expect(full.forms[0]!.fields.length).toBe(3)
    expect(full.tables[0]!.rowCount).toBe(120)

    const maxBytes = 4096
    const trimmed = extractSnapshotFromHtml(html, { maxBytes })
    expect(trimmed.truncated).toBe(true)
    expect(trimmed.focusHint !== null).toBe(true)
    expect(Buffer.byteLength(trimmed.focusHint ?? "", "utf8") <= 120).toBe(true)
    expect(trimmed.bytes).toBe(bytesOf(trimmed))
    expect(trimmed.bytes <= maxBytes).toBe(true)

    // 先保留表单字段与提示文本。
    expect(trimmed.forms.length).toBe(1)
    expect(trimmed.forms[0]!.fields.map((field) => field.label)).toEqual(["姓名", "联系电话", "描述"])
    expect(trimmed.notices).toContain("加载完成")
    // 表格保留前 N 行且标记 truncated；rowCount 仍是原始总行数。
    expect(trimmed.tables.length).toBe(1)
    expect(trimmed.tables[0]!.rowCount).toBe(120)
    expect(trimmed.tables[0]!.truncated).toBe(true)
    expect(trimmed.tables[0]!.rows.length < 120).toBe(true)
    expect(trimmed.tables[0]!.rows.length > 0).toBe(true)

    // 未裁剪时 truncated=false 且完整保留。
    const generous = extractSnapshotFromHtml(html, { maxBytes: 1_000_000 })
    expect(generous.truncated).toBe(false)
    expect(generous.tables[0]!.rows.length).toBe(120)
    expect(generous.tables[0]!.truncated).toBe(false)
  })

  test("FR-008 512 字节上限下仍满足序列化字节 ≤ 上限、truncated 与 focusHint", () => {
    const html = htmlWithFormAndTable(80, 400)
    const snapshot = extractSnapshotFromHtml(html, { maxBytes: 512 })
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.focusHint !== null).toBe(true)
    expect(snapshot.bytes).toBe(bytesOf(snapshot))
    expect(snapshot.bytes <= 512).toBe(true)
  })

  test("FR-008 桥可控 focusHint 超长时按 120 字节截断并据实置 truncated", () => {
    const snapshot = buildPageSnapshot({
      snapshotId: "snap_fixed",
      url: "https://example.test/",
      title: "标题",
      forms: [],
      tables: [],
      buttons: [],
      notices: [],
      truncated: false,
      focusHint: "请聚焦".repeat(400),
    })
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.focusHint !== null).toBe(true)
    expect(Buffer.byteLength(snapshot.focusHint ?? "", "utf8") <= 120).toBe(true)
    expect((snapshot.focusHint ?? "").endsWith("…")).toBe(true)
    expect(snapshot.bytes).toBe(bytesOf(snapshot))
  })

  test("FR-008 单条超长提示文本截断到 512 字节并标记 truncated", () => {
    const snapshot = buildPageSnapshot({
      snapshotId: "snap_notice",
      url: "https://example.test/",
      title: "提示",
      forms: [],
      tables: [],
      buttons: [],
      notices: ["提示".repeat(600)],
      truncated: false,
      focusHint: null,
    })
    expect(snapshot.notices.length).toBe(1)
    expect(Buffer.byteLength(snapshot.notices[0] ?? "", "utf8") <= 512).toBe(true)
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.focusHint !== null).toBe(true)
    expect(snapshot.bytes).toBe(bytesOf(snapshot))
  })

  test("FR-008 上限 env 解析：合法正整数生效，缺失/非法回落默认 32768", () => {
    expect(snapshotMaxBytesFromEnv({})).toBe(DEFAULT_SNAPSHOT_MAX_BYTES)
    expect(snapshotMaxBytesFromEnv({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: " 512 " })).toBe(512)
    expect(snapshotMaxBytesFromEnv({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "0" })).toBe(DEFAULT_SNAPSHOT_MAX_BYTES)
    expect(snapshotMaxBytesFromEnv({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "abc" })).toBe(DEFAULT_SNAPSHOT_MAX_BYTES)
    expect(snapshotMaxBytesFromEnv({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "-10" })).toBe(DEFAULT_SNAPSHOT_MAX_BYTES)
  })

  test("FR-006 按钮关键词按词边界/上下文分类：Backup 不误判 navigate，Page Setup/Review 不误判，常见只读动作可导航", () => {
    const html = `<html><head><title>按钮</title></head><body>
      <button>Backup</button>
      <button>Page Setup</button>
      <button>Review</button>
      <button>Next Page</button>
      <button>查询</button>
      <button>搜索</button>
      <button>筛选</button>
      <button>重置</button>
      <button>保存查询</button>
    </body></html>`
    const snapshot = extractSnapshotFromHtml(html)
    const kindOf = (label: string) => snapshot.buttons.find((button) => button.label === label)?.kind
    expect(kindOf("Backup")).toBe("write")
    expect(kindOf("Page Setup")).toBe("unknown")
    expect(kindOf("Review")).toBe("unknown")
    expect(kindOf("Next Page")).toBe("navigate")
    expect(kindOf("查询")).toBe("navigate")
    expect(kindOf("搜索")).toBe("navigate")
    expect(kindOf("筛选")).toBe("navigate")
    expect(kindOf("重置")).toBe("write")
    expect(kindOf("保存查询")).toBe("write")
  })

  test("FR-023 可导航链接限制 http/https（相对链接按当前页继承）：file/data/blob/about/javascript 不得标成 navigate", () => {
    const html = `<html><head><title>链接</title></head><body>
      <a href="https://pilot.example/ok">查看</a>
      <a href="http://pilot.example/ok">打开</a>
      <a href="/records?page=2">下一页</a>
      <a href="records/detail">详情</a>
      <a href="file:///C:/Windows/win.ini">查看</a>
      <a href="data:text/html,<h1>x</h1>">打开</a>
      <a href="blob:https://pilot.example/abc">打开</a>
      <a href="about:blank">打开</a>
      <a href="javascript:alert(1)">查看</a>
      <a href="javascript:void(0)">删除记录</a>
      <a href="#section">下一页</a>
    </body></html>`
    const snapshot = extractSnapshotFromHtml(html, { url: "https://pilot.example/records" })
    const kinds = snapshot.buttons.map((button) => [button.label, button.kind] as const)
    expect(kinds).toEqual([
      ["查看", "navigate"],
      ["打开", "navigate"],
      ["下一页", "navigate"],
      ["详情", "navigate"],
      ["查看", "unknown"],
      ["打开", "unknown"],
      ["打开", "unknown"],
      ["打开", "unknown"],
      ["查看", "unknown"],
      ["删除记录", "write"],
      ["下一页", "unknown"],
    ])
    for (const button of snapshot.buttons) {
      if (button.kind === "navigate") expect(isNavigationClickable(button)).toBe(true)
      else expect(isNavigationClickable(button)).toBe(false)
    }
  })

  test("FR-006 页面抽取脚本可注入：parseFixtureHtml 产出原始结构且不含脚本/样式文本", () => {
    const raw = parseFixtureHtml(
      `<html><head><title>原始</title><script>const SECRET_SCRIPT = 1</script></head>
       <body><form><label for="x">字段</label><input id="x" value="值"></form></body></html>`,
      { url: "https://example.test/raw" },
    )
    expect(raw.url).toBe("https://example.test/raw")
    expect(raw.title).toBe("原始")
    expect(raw.forms?.length).toBe(1)
    expect(JSON.stringify(raw).includes("SECRET_SCRIPT")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 驱动接口切换与门控（stub CDP，不启动真实浏览器/不触网）
// ---------------------------------------------------------------------------

interface FakeCdpOptions {
  readonly onCommand?: (message: Record<string, unknown>) => Record<string, unknown> | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function paramsOf(message: Record<string, unknown> | undefined): Record<string, unknown> {
  if (message === undefined || !isRecord(message.params)) return {}
  return message.params
}

function expressionOf(message: Record<string, unknown> | undefined): string {
  const expression = paramsOf(message).expression
  return typeof expression === "string" ? expression : ""
}

function errorCodeOf(error: unknown): string | null {
  return error instanceof BrowserDriverError ? error.code : null
}

function errorMessageOf(error: unknown): string | null {
  return error instanceof BrowserDriverError ? error.message : null
}

function createFakeCdp(options: FakeCdpOptions = {}) {
  const sent: Array<Record<string, unknown>> = []
  const sockets: Array<{ url: string; closed: boolean; drop: () => void }> = []

  const socketFactory = (url: string): CdpSocket => {
    const entry = { url, closed: false, drop: () => {} }
    sockets.push(entry)
    const socket: CdpSocket = {
      send: (data: string) => {
        const parsed: unknown = JSON.parse(data)
        if (!isRecord(parsed)) return
        const message = parsed
        sent.push(message)
        const method = typeof message.method === "string" ? message.method : ""
        const id = message.id
        const custom = options.onCommand?.(message)
        let result: Record<string, unknown> | undefined = custom
        if (result === undefined) {
          if (method === "Target.getTargets") {
            result = { targetInfos: [{ targetId: "page-1", type: "page", url: "https://example.test/", title: "示例" }] }
          } else if (method === "Target.attachToTarget") {
            result = { sessionId: "session-1" }
          } else if (method === "Runtime.evaluate") {
            result = { result: { type: "object", value: { url: "https://example.test/", title: "示例" } } }
          } else {
            result = {}
          }
        }
        queueMicrotask(() => socket.onMessage?.(JSON.stringify({ id, result })))
      },
      close: () => {
        entry.closed = true
        socket.onClose?.(1000, "closed")
      },
    }
    entry.drop = () => socket.onClose?.(1006, "connection lost")
    queueMicrotask(() => socket.onOpen?.())
    return socket
  }
  return { sent, sockets, socketFactory }
}

const okFetch: CdpFetch = async () =>
  new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/fake" }), { status: 200 })

function sharedDriverContract(driver: BrowserDriver): { kind: string; url: string; title: string } {
  return { kind: driver.kind, url: driver.constructor.name, title: typeof driver.evaluate === "function" ? "ok" : "" }
}

describe("T016 cdp · 驱动接口切换与门控", () => {
  test("FR-006 切换 Attach/Owned 驱动不改变上层 BrowserDriver 契约", async () => {
    expect(typeof createBrowserDriver).toBe("function")
    expect(typeof selectBrowserDriver).toBe("function")

    const attach = createBrowserDriver({ mode: "attach" })
    const owned = createBrowserDriver({ mode: "owned" })
    expect(attach instanceof AttachCdpDriver).toBe(true)
    expect(owned instanceof OwnedBrowserDriver).toBe(true)
    expect(attach.kind).toBe("attach")
    expect(owned.kind).toBe("owned")
    for (const method of ["connect", "close", "evaluate", "navigate", "currentPage", "click", "fill", "screenshot"] as const) {
      expect(typeof attach[method]).toBe("function")
      expect(typeof owned[method]).toBe("function")
    }
    expect(sharedDriverContract(attach).kind).toBe("attach")
    expect(sharedDriverContract(owned).kind).toBe("owned")
  })

  test("FR-006 Owned 启动受注入 finder 门控：找不到浏览器时不 spawn 并报 browser_unavailable", async () => {
    let spawned = false
    const spawn: BrowserSpawn = () => {
      spawned = true
      return { pid: 1, kill: () => {} }
    }
    const driver = new OwnedBrowserDriver({
      finder: () => null,
      spawn,
      fetch: okFetch,
      socketFactory: createFakeCdp().socketFactory,
      profileDir: "C:/tmp/openhive-profile",
    })
    let caught: unknown
    try {
      await driver.connect()
    } catch (error) {
      caught = error
    }
    expect(caught instanceof BrowserDriverError).toBe(true)
    expect(errorCodeOf(caught)).toBe("browser_unavailable")
    expect(spawned).toBe(false)
  })

  test("FR-006 Owned 用专用 profile 启动浏览器并完成最小 CDP attach，close 回收进程", async () => {
    const cdp = createFakeCdp()
    let spawned: { command: string; args: readonly string[] } | null = null
    let killed = false
    const spawn: BrowserSpawn = (command, args) => {
      spawned = { command, args }
      return {
        pid: 4321,
        kill: () => {
          killed = true
        },
      }
    }
    const driver = new OwnedBrowserDriver({
      port: 9333,
      profileDir: "C:/tmp/openhive-profile",
      finder: () => "C:/Program Files/Edge/Application/msedge.exe",
      spawn,
      fetch: okFetch,
      socketFactory: cdp.socketFactory,
      now: () => 0,
      sleep: async () => {},
    })
    await driver.connect()
    expect(spawned !== null).toBe(true)
    expect(spawned!.command).toBe("C:/Program Files/Edge/Application/msedge.exe")
    expect(spawned!.args.includes("--remote-debugging-port=9333")).toBe(true)
    expect(spawned!.args.includes("--user-data-dir=C:/tmp/openhive-profile")).toBe(true)
    expect(cdp.sent.some((message) => message.method === "Target.getTargets")).toBe(true)
    const attachFrame = cdp.sent.find((message) => message.method === "Target.attachToTarget")
    expect(attachFrame !== undefined).toBe(true)
    expect(paramsOf(attachFrame).flatten).toBe(true)
    expect(paramsOf(attachFrame).targetId).toBe("page-1")

    const page = await driver.currentPage()
    expect(page).toEqual({ url: "https://example.test/", title: "示例" })
    const evalFrame = cdp.sent.find((message) => message.method === "Runtime.evaluate")
    expect(evalFrame !== undefined).toBe(true)
    expect(evalFrame?.sessionId).toBe("session-1")

    await driver.close()
    expect(killed).toBe(true)
    expect(cdp.sockets.every((socket) => socket.closed)).toBe(true)
  })

  test("FR-006 Attach 在调试端口不可用时按 launchIfNotRunning 拉起浏览器后重试连接", async () => {
    const cdp = createFakeCdp()
    let spawned: { command: string; args: readonly string[] } | null = null
    let killed = false
    const spawn: BrowserSpawn = (command, args) => {
      spawned = { command, args }
      return {
        pid: 99,
        kill: () => {
          killed = true
        },
      }
    }
    let discoveryAttempts = 0
    const fetchImpl: CdpFetch = async () => {
      discoveryAttempts += 1
      if (spawned === null) throw new Error("connect ECONNREFUSED")
      return new Response(
        JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/fake" }),
        { status: 200 },
      )
    }
    const driver = new AttachCdpDriver({
      port: 9222,
      finder: () => "C:/Program Files/Google/Chrome/Application/chrome.exe",
      spawn,
      fetch: fetchImpl,
      socketFactory: cdp.socketFactory,
      now: () => 0,
      sleep: async () => {},
      startupTimeoutMs: 500,
      pollIntervalMs: 1,
    })
    await driver.connect()
    expect(discoveryAttempts >= 2).toBe(true)
    expect(spawned !== null).toBe(true)
    expect(spawned!.args.includes("--remote-debugging-port=9222")).toBe(true)
    expect(await driver.currentPage()).toEqual({ url: "https://example.test/", title: "示例" })
    await driver.close()
    expect(killed).toBe(true)
  })

  test("FR-006 Attach 关闭自动拉起时调试端口不可用直接报 browser_unavailable", async () => {
    let spawned = false
    const driver = new AttachCdpDriver({
      fetch: async () => {
        throw new Error("connect ECONNREFUSED")
      },
      launchIfNotRunning: false,
      finder: () => "C:/Chrome/chrome.exe",
      spawn: () => {
        spawned = true
        return { pid: 1, kill: () => {} }
      },
      socketFactory: createFakeCdp().socketFactory,
      startupTimeoutMs: 10,
      pollIntervalMs: 1,
      sleep: async () => {},
    })
    let caught: unknown
    try {
      await driver.connect()
    } catch (error) {
      caught = error
    }
    expect(caught instanceof BrowserDriverError).toBe(true)
    expect(errorCodeOf(caught)).toBe("browser_unavailable")
    expect(spawned).toBe(false)
  })

  test("FR-006 Auto 驱动优先 attach 已开启调试端口的本机浏览器，不另起 owned 浏览器", async () => {
    const cdp = createFakeCdp()
    let spawned = false
    const driver = createBrowserDriver({
      mode: "auto",
      attach: {
        fetch: okFetch,
        socketFactory: cdp.socketFactory,
        now: () => 0,
        sleep: async () => {},
      },
      owned: {
        finder: () => "C:/Chrome/chrome.exe",
        spawn: () => {
          spawned = true
          return { pid: 1, kill: () => {} }
        },
        fetch: okFetch,
        socketFactory: createFakeCdp().socketFactory,
        profileDir: "C:/tmp/openhive-profile",
        now: () => 0,
        sleep: async () => {},
      },
    })
    expect(driver instanceof AutoBrowserDriver).toBe(true)
    await driver.connect()
    expect(spawned).toBe(false)
    expect(driver.kind).toBe("attach")
    expect(await driver.currentPage()).toEqual({ url: "https://example.test/", title: "示例" })
    await driver.close()
  })

  test("FR-006 Auto 驱动 attach 不可用（9222 被占用/未开调试端口）时回退 owned 独立浏览器", async () => {
    const cdp = createFakeCdp()
    let spawnedArgs: readonly string[] | null = null
    let attachAttempts = 0
    const driver = createBrowserDriver({
      mode: "auto",
      attach: {
        launchIfNotRunning: false,
        fetch: async () => {
          attachAttempts += 1
          throw new Error("connect ECONNREFUSED")
        },
        socketFactory: createFakeCdp().socketFactory,
        now: () => 0,
        sleep: async () => {},
      },
      owned: {
        port: 9333,
        finder: () => "C:/Chrome/chrome.exe",
        spawn: (_command, args) => {
          spawnedArgs = args
          return { pid: 9, kill: () => {} }
        },
        fetch: okFetch,
        socketFactory: cdp.socketFactory,
        profileDir: "C:/tmp/openhive-profile",
        now: () => 0,
        sleep: async () => {},
      },
    })
    await driver.connect()
    expect(attachAttempts).toBeGreaterThanOrEqual(1)
    expect(spawnedArgs !== null).toBe(true)
    expect(spawnedArgs!.includes("--remote-debugging-port=9333")).toBe(true)
    expect(driver.kind).toBe("owned")
    expect(await driver.currentPage()).toEqual({ url: "https://example.test/", title: "示例" })
    await driver.close()
    expect(cdp.sockets.every((socket) => socket.closed)).toBe(true)
  })

  test("FR-006 Owned 浏览器连接断开后 isConnected=false，重连会重新拉起浏览器", async () => {
    const cdp = createFakeCdp()
    let spawns = 0
    const driver = new OwnedBrowserDriver({
      finder: () => "C:/Chrome/chrome.exe",
      spawn: () => {
        spawns += 1
        return { pid: spawns, kill: () => {} }
      },
      fetch: okFetch,
      socketFactory: cdp.socketFactory,
      profileDir: "C:/tmp/openhive-profile",
      now: () => 0,
      sleep: async () => {},
    })
    await driver.connect()
    expect(driver.isConnected()).toBe(true)
    expect(spawns).toBe(1)

    cdp.sockets[0]!.drop()
    expect(driver.isConnected()).toBe(false)

    await driver.connect()
    expect(driver.isConnected()).toBe(true)
    expect(spawns).toBe(2)
    await driver.close()
  })

  test("FR-006 驱动按 ref 执行 click/fill（只派发 input/change，不含提交/Enter）与 screenshot", async () => {
    const cdp = createFakeCdp({
      onCommand: (message) => {
        const method = message.method
        if (method === "Page.captureScreenshot") return { data: "BASE64_PNG" }
        if (method === "Runtime.evaluate") {
          const expression = expressionOf(message)
          if (expression.includes("document.readyState")) return { result: { type: "string", value: "complete" } }
          if (expression.includes('querySelectorAll("[data-openhive-ref]")')) {
            return { result: { type: "boolean", value: true } }
          }
          return { result: { type: "object", value: { url: "https://example.test/", title: "示例" } } }
        }
        if (method === "Page.navigate") return {}
        return undefined
      },
    })
    const driver = new OwnedBrowserDriver({
      finder: () => "C:/Edge/msedge.exe",
      spawn: () => ({ pid: 7, kill: () => {} }),
      fetch: okFetch,
      socketFactory: cdp.socketFactory,
      profileDir: "C:/tmp/p",
      now: () => 0,
      sleep: async () => {},
    })
    await driver.connect()

    await driver.click("button_1")
    const clickFrame = [...cdp.sent].reverse().find((message) => message.method === "Runtime.evaluate")
    const clickExpression = expressionOf(clickFrame)
    expect(clickExpression.includes("data-openhive-ref")).toBe(true)
    expect(clickExpression.includes(".click()")).toBe(true)
    expect(clickExpression.includes(".submit(")).toBe(false)

    const value = '张三"值'
    await driver.fill("field_1_1", value)
    const fillFrame = [...cdp.sent].reverse().find((message) => message.method === "Runtime.evaluate")
    const fillExpression = expressionOf(fillFrame)
    expect(fillExpression.includes(JSON.stringify(value))).toBe(true)
    expect(fillExpression.includes('dispatchEvent(new Event("input"')).toBe(true)
    expect(fillExpression.includes('dispatchEvent(new Event("change"')).toBe(true)
    expect(fillExpression.includes("submit")).toBe(false)
    expect(fillExpression.includes("Enter")).toBe(false)

    await driver.navigate("https://example.test/next")
    const navigateFrame = cdp.sent.find((message) => message.method === "Page.navigate")
    expect(navigateFrame !== undefined).toBe(true)
    expect(paramsOf(navigateFrame).url).toBe("https://example.test/next")
    expect(navigateFrame?.sessionId).toBe("session-1")

    for (const blocked of [
      "file:///C:/Windows/win.ini",
      "data:text/html,x",
      "about:blank",
      "javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "da\nta:text/html,x",
    ]) {
      let caught: unknown
      try {
        await driver.navigate(blocked)
      } catch (error) {
        caught = error
      }
      expect(caught instanceof BrowserDriverError).toBe(true)
      expect(errorCodeOf(caught)).toBe("cdp_error")
    }
    expect(cdp.sent.filter((message) => message.method === "Page.navigate").map((m) => paramsOf(m).url)).toEqual([
      "https://example.test/next",
    ])

    expect(await driver.screenshot()).toEqual({ mimeType: "image/png", data: "BASE64_PNG" })
    await driver.close()
  })

  test("FR-015 click/fill 找不到 ref 或空 ref 返回 element_not_found 并停止", async () => {
    const cdp = createFakeCdp({
      onCommand: (message) => {
        if (message.method === "Runtime.evaluate") return { result: { type: "boolean", value: false } }
        return undefined
      },
    })
    const driver = new OwnedBrowserDriver({
      finder: () => "C:/Edge/msedge.exe",
      spawn: () => ({ pid: 8, kill: () => {} }),
      fetch: okFetch,
      socketFactory: cdp.socketFactory,
      profileDir: "C:/tmp/p",
      now: () => 0,
      sleep: async () => {},
    })
    await driver.connect()
    const evaluateCount = () => cdp.sent.filter((message) => message.method === "Runtime.evaluate").length
    const expectElementNotFound = (caught: unknown) => {
      expect(caught instanceof BrowserDriverError).toBe(true)
      expect(errorCodeOf(caught)).toBe("element_not_found")
      expect(errorMessageOf(caught)).toBe(ELEMENT_NOT_FOUND_MESSAGE)
    }

    let caught: unknown
    try {
      await driver.click("button_missing")
    } catch (error) {
      caught = error
    }
    expectElementNotFound(caught)
    expect(evaluateCount()).toBe(1)

    caught = undefined
    try {
      await driver.fill("field_missing", "值")
    } catch (error) {
      caught = error
    }
    expectElementNotFound(caught)
    expect(evaluateCount()).toBe(2)

    caught = undefined
    try {
      await driver.click("   ")
    } catch (error) {
      caught = error
    }
    expectElementNotFound(caught)
    expect(evaluateCount()).toBe(2)

    caught = undefined
    try {
      await driver.fill("", "值")
    } catch (error) {
      caught = error
    }
    expectElementNotFound(caught)
    expect(evaluateCount()).toBe(2)
    await driver.close()
  })

  test("FR-006 默认浏览器查找为纯函数（按注入平台/env/存在性判定）", () => {
    const env = { ProgramFiles: "P", "ProgramFiles(x86)": "X", LOCALAPPDATA: "L" }
    const candidates = browserCandidatePaths("win32", env)
    expect(candidates.length >= 5).toBe(true)
    expect(candidates[0]!.endsWith("msedge.exe")).toBe(true)
    expect(candidates.some((path) => path.endsWith("chrome.exe"))).toBe(true)
    const finder = defaultBrowserFinder("win32", env, (path) => path === candidates[2])
    expect(finder()).toBe(candidates[2]!)
    const emptyFinder = defaultBrowserFinder("win32", env, () => false)
    expect(emptyFinder() === null).toBe(true)
  })
})

describe("028 fix wave1 · URL 控制字符绕过与 focus 裁剪优先级（FR-023 / FR-006）", () => {
  test("FR-023 URL 控制字符/换行绕过：java\nscript:、java\tscript:、da\nta:、NUL 前缀一律不可导航", () => {
    for (const bad of [
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "java\rscript:alert(1)",
      "da\nta:text/html,<h1>x</h1>",
      "\u0000javascript:alert(1)",
      "blob:https://pilot.example/abc",
      "about:blank",
      "file:///C:/x",
      "ftp://pilot.example/x",
      "#hash",
    ]) {
      expect(isNavigableHref(bad)).toBe(false)
    }
    for (const ok of ["https://pilot.example/a", "http://pilot.example/a", "//pilot.example/a", "/detail/1", "detail"]) {
      expect(isNavigableHref(ok)).toBe(true)
    }
    const raw = parseFixtureHtml(`<a href="java&#10;script:alert(1)">下一步</a><a href="https://pilot.example/ok">下一页</a>`)
    const snapshot = buildPageSnapshot(raw, { snapshotId: "snap_ctrl" })
    expect(snapshot.buttons.map((button) => button.kind)).toEqual(["unknown", "navigate"])
  })

  test("FR-006/FR-008 read_page focus：裁剪优先保留匹配的表单/表格，focusHint 指向 focus 目标", () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i) => [`${i + 1}`, `内容-${i + 1}-${"x".repeat(30)}`])
    const raw = {
      url: "https://pilot.example/records",
      title: "记录查询",
      text: "记录查询",
      forms: [],
      tables: [
        { ref: "table_big", caption: "全量列表", headers: ["编号", "内容"], rows: rows(60), rowCount: 60 },
        { ref: "table_focus", caption: "重点列表", headers: ["编号", "内容"], rows: rows(2), rowCount: 2 },
      ],
      buttons: [],
      notices: [],
    }
    const withoutFocus = buildPageSnapshot(raw, { snapshotId: "s1", maxBytes: 500 })
    expect(withoutFocus.truncated).toBe(true)
    expect(withoutFocus.tables[0]?.ref).toBe("table_big")

    const withFocus = buildPageSnapshot(raw, { snapshotId: "s2", maxBytes: 500, focus: "重点列表" })
    expect(withFocus.truncated).toBe(true)
    expect(withFocus.tables[0]?.ref).toBe("table_focus")
    expect(withFocus.tables[0]?.rows.length).toBe(2)
    expect(withFocus.focusHint ?? "").toContain("重点列表")
  })
})
