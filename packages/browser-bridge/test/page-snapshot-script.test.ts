/**
 * 028 fix wave2 · 在生产 `PAGE_SNAPSHOT_SCRIPT` 上用 happy-dom 真执行 DOM 抽取（FR-006 / FR-008 / FR-016 / FR-023）。
 *
 * 既有 snapshot.test.ts 走内置 fixture HTML 解析器；本文件直接把生产脚本注入 happy-dom 窗口，
 * 覆盖真实 DOM API 差异（forms.elements / caption 归属 / notices 选择器 / trusted 输入监听 / 恶意 href）。
 */

import { describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import {
  PAGE_SNAPSHOT_SCRIPT,
  buildPageSnapshot,
  extractSnapshotFromHtml,
  type PageSnapshot,
  type RawPageSnapshot,
} from "../src/snapshot"

interface RunOptions {
  readonly url?: string
  readonly evaluateTwice?: boolean
}

async function runScript(html: string, options: RunOptions = {}): Promise<RawPageSnapshot> {
  const window = new Window({ url: options.url ?? "https://pilot.example/records" })
  try {
    window.document.write(html)
    window.document.close()
    const raw = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
    if (options.evaluateTwice === true) {
      const second = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      expect(typeof second.lastUserInputAt).toBe("number")
    }
    return raw
  } finally {
    await window.happyDOM.close()
  }
}

async function snapshotFromScript(html: string, options: RunOptions = {}): Promise<PageSnapshot> {
  const raw = await runScript(html, options)
  return buildPageSnapshot(raw, { maxBytes: 65_536 })
}

describe("028 fix wave2 · PAGE_SNAPSHOT_SCRIPT 在 happy-dom 真执行（FR-006/FR-008/FR-016/FR-023）", () => {
  test("FR-008 表单字段与密码清空：真实 DOM 表单字段类型/值/只读必填/密码值恒为空，隐藏控件与隐藏字段不出现", async () => {
    const html = `<!doctype html><html><head><title>线索登记</title></head><body>
      <form name="线索表单">
        <label for="f_name">姓名</label><input id="f_name" name="name" type="text" value="张三" required>
        <label>备注 <textarea name="remark" readonly>旧备注</textarea></label>
        <label for="f_pw">密码</label><input id="f_pw" name="pw" type="password" value="SECRET_123">
        <label for="f_sel">类别</label>
        <select id="f_sel" name="kind">
          <option value="a">甲</option>
          <option value="b" selected>乙</option>
        </select>
        <input type="date" name="day" value="2026-12-23">
        <input type="checkbox" name="agree" checked>
        <input type="hidden" name="csrf" value="hidden-token">
        <input type="text" name="ghost" value="no" style="display:none">
      </form>
    </body></html>`

    const snapshot = await snapshotFromScript(html)
    expect(snapshot.title).toBe("线索登记")
    expect(snapshot.url).toBe("https://pilot.example/records")
    const form = snapshot.forms[0]
    expect(form?.ref).toBe("form_1")
    expect(form?.name).toBe("线索表单")
    const fields = Object.fromEntries((form?.fields ?? []).map((field) => [field.label, field]))
    expect(fields["姓名"]).toMatchObject({ type: "text", value: "张三", required: true, readonly: false })
    expect(fields["备注"]).toMatchObject({ type: "textarea", value: "旧备注", readonly: true })
    expect(fields["密码"]).toMatchObject({ type: "password", value: "" })
    expect(fields["类别"]).toMatchObject({ type: "select", value: "b" })
    expect(fields["day"]).toMatchObject({ type: "date", value: "2026-12-23" })
    expect(fields["agree"]).toMatchObject({ type: "checkbox", value: "on" })
    const names = (form?.fields ?? []).map((field) => field.label)
    expect(names.some((name) => name.includes("csrf") || name.includes("hidden"))).toBe(false)
    expect(names.some((name) => name === "ghost" || name === "no")).toBe(false)
    // 密码原文绝不出现在序列化快照里。
    expect(JSON.stringify(snapshot)).not.toContain("SECRET_123")
  })

  test("FR-006 表格：caption 只归属最近的 table（嵌套表不串 caption）、表头/行排除嵌套表行", async () => {
    const html = `<!doctype html><html><head><title>表格</title></head><body>
      <table id="outer">
        <caption>线索列表</caption>
        <thead><tr><th>编号</th><th>名称</th><th>明细</th></tr></thead>
        <tbody>
          <tr><td>1</td><td>甲</td><td>
            <table id="inner">
              <caption>内层明细</caption>
              <tr><th>项</th><th>值</th></tr>
              <tr><td>金额</td><td>100</td></tr>
            </table>
          </td></tr>
          <tr><td>2</td><td>乙</td><td>无</td></tr>
        </tbody>
      </table>
      <table id="no-caption">
        <caption>临时</caption>
        <tr><td>占位</td></tr>
      </table>
    </body></html>`

    const snapshot = await snapshotFromScript(html)
    const outer = snapshot.tables.find((table) => table.caption === "线索列表")
    expect(outer).toBeDefined()
    expect(outer?.headers).toEqual(["编号", "名称", "明细"])
    expect(outer?.rows.map((row) => [row[0], row[1]])).toEqual([
      ["1", "甲"],
      ["2", "乙"],
    ])
    expect(outer?.rowCount).toBe(2)

    const inner = snapshot.tables.find((table) => table.caption === "内层明细")
    expect(inner).toBeDefined()
    expect(inner?.headers).toEqual(["项", "值"])
    expect(inner?.rows).toEqual([["金额", "100"]])
    expect(snapshot.tables).toHaveLength(3)
  })

  test("FR-006 表格嵌套无 caption 的外表不继承内层 caption（与 fixture 同口径）", async () => {
    const html = `<!doctype html><html><head><title>嵌套无标题</title></head><body>
      <table id="outer">
        <tr><td>外层</td><td>
          <table id="inner"><caption>内层标题</caption><tr><td>内层</td></tr></table>
        </td></tr>
      </table>
    </body></html>`

    const raw = await runScript(html)
    const outer = raw.tables?.[0]
    const inner = raw.tables?.[1]
    expect(outer?.caption === undefined || outer?.caption === "").toBe(true)
    expect(inner?.caption).toBe("内层标题")
    const snapshot = buildPageSnapshot(raw, { maxBytes: 65_536 })
    const outerSnap = snapshot.tables.find((table) => table.rows.some((row) => row[0] === "外层"))
    expect(outerSnap?.caption === undefined || outerSnap?.caption.trim() === "").toBe(true)
  })

  test("FR-009/FR-023 按钮分类：提交/保存类为 write，http(s) 链接为 navigate，javascript/data/file/控制字符 href 不标 navigate", async () => {
    const html = `<!doctype html><html><head><title>按钮</title></head><body>
      <a href="https://pilot.example/detail/1">查看详情</a>
      <a href="/records?page=2">下一页</a>
      <a href="javascript:alert(1)">恶意脚本</a>
      <a href="java&#10;script:alert(1)">换行绕过</a>
      <a href="data:text/html,<script>alert(1)</script>">数据地址</a>
      <a href="file:///C:/Windows/win.ini">本地文件</a>
      <button type="button">查询</button>
      <button type="submit">保存</button>
      <button>删除</button>
      <input type="submit" value="提交">
      <div role="button">未知按钮</div>
    </body></html>`

    const snapshot = await snapshotFromScript(html)
    const byLabel = (label: string) => snapshot.buttons.find((button) => button.label === label)
    expect(byLabel("查看详情")?.kind).toBe("navigate")
    expect(byLabel("下一页")?.kind).toBe("navigate")
    expect(byLabel("恶意脚本")?.kind).toBe("unknown")
    expect(byLabel("换行绕过")?.kind).toBe("unknown")
    expect(byLabel("数据地址")?.kind).toBe("unknown")
    expect(byLabel("本地文件")?.kind).toBe("unknown")
    expect(byLabel("查询")?.kind).toBe("navigate")
    expect(byLabel("保存")?.kind).toBe("write")
    expect(byLabel("删除")?.kind).toBe("write")
    expect(byLabel("提交")?.kind).toBe("write")
    expect(byLabel("未知按钮")?.kind).toBe("unknown")
  })

  test("FR-006 提示文本（notices）：role=alert / aria-live / class token 命中，aria-live=off、隐藏、非词边界 class 不误收，嵌套去重", async () => {
    const html = `<!doctype html><html><head><title>提示</title></head><body>
      <div role="alert">保存失败：服务器错误</div>
      <div aria-live="polite">正在加载</div>
      <div aria-live="off">静默区域</div>
      <div class="form-error">编号不能为空</div>
      <div id="toast_box">操作成功</div>
      <div class="errorMessage">不应作为提示</div>
      <div class="message-box" hidden>隐藏提示</div>
      <div class="message-box">外层提示 <span class="error">内层重复</span></div>
      <div class="notice">操作成功</div>
    </body></html>`

    const snapshot = await snapshotFromScript(html)
    expect(snapshot.notices).toEqual([
      "保存失败：服务器错误",
      "正在加载",
      "编号不能为空",
      "操作成功",
      "外层提示 内层重复",
    ])
    // 与 fixture 抽取口径一致（同一份 DOM 的 notices 对齐）。
    const fixture = extractSnapshotFromHtml(html, { maxBytes: 65_536 })
    expect(fixture.notices).toEqual(snapshot.notices)
  })

  test("FR-016 trusted 输入监听：程序化事件不更新 lastUserInputAt，可信 keydown/pointerdown 更新且二次注入不重复绑定", async () => {
    const window = new Window({ url: "https://pilot.example/records" })
    try {
      window.document.write("<!doctype html><html><body><input id='name'></body></html>")
      window.document.close()
      const first = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      expect(first.lastUserInputAt).toBe(0)

      // 程序化事件（isTrusted=false）不误报接管。
      const synthetic = new window.Event("keydown", { bubbles: true })
      window.document.dispatchEvent(synthetic)
      const afterSynthetic = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      expect(afterSynthetic.lastUserInputAt).toBe(0)

      const before = Date.now()
      const trusted = new window.Event("keydown", { bubbles: true })
      Object.defineProperty(trusted, "isTrusted", { value: true })
      window.document.dispatchEvent(trusted)
      const afterTrusted = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      expect(typeof afterTrusted.lastUserInputAt).toBe("number")
      expect((afterTrusted.lastUserInputAt ?? 0) >= before).toBe(true)

      const trustedPointer = new window.Event("pointerdown", { bubbles: true })
      Object.defineProperty(trustedPointer, "isTrusted", { value: true })
      window.document.dispatchEvent(trustedPointer)
      const afterPointer = window.eval(PAGE_SNAPSHOT_SCRIPT) as RawPageSnapshot
      expect((afterPointer.lastUserInputAt ?? 0) >= (afterTrusted.lastUserInputAt ?? 0)).toBe(true)
    } finally {
      await window.happyDOM.close()
    }
  })

  test("FR-008 生产脚本与 fixture 抽取在组合页面上同口径（表单/表格/按钮/提示）", async () => {
    const html = `<!doctype html><html><head><title>记录查询</title></head><body>
      <form name="查询表单">
        <label for="q">关键词</label><input id="q" name="q" value="张三">
        <label for="p">口令</label><input id="p" name="p" type="password" value="pw">
      </form>
      <div class="notice">查询成功</div>
      <table><caption>记录列表</caption>
        <tr><th>编号</th><th>姓名</th></tr>
        <tr><td>1</td><td>张三</td></tr>
      </table>
      <a href="https://pilot.example/detail/1">查看详情</a>
      <button type="submit">保存</button>
    </body></html>`

    const scripted = await snapshotFromScript(html)
    const fixture = extractSnapshotFromHtml(html, { maxBytes: 65_536 })
    const shape = (snapshot: PageSnapshot) => ({
      title: snapshot.title,
      forms: snapshot.forms,
      tables: snapshot.tables,
      buttons: snapshot.buttons,
      notices: snapshot.notices,
      truncated: snapshot.truncated,
    })
    expect(shape(scripted)).toEqual(shape(fixture))
  })
})
