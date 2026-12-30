/**
 * T016 · 认证/接管检测（FR-014 / FR-016；FR-015「结构不符/找不到元素停下」由驱动用例覆盖）。
 *
 * 纯逻辑用例：fixture HTML / 结构化快照 / site skill `auth_signals`。
 * 只做识别与暂停信号，不填表、不提交、不绕过任何认证；命中后返回固定错误码与固定中文提示。
 */

import { describe, expect, test } from "bun:test"
import {
  AUTH_REQUIRED_MESSAGE,
  USER_TAKEOVER_MESSAGE,
  detectAuth,
  detectUserTakeover,
  type AuthDetectionInput,
} from "../src/auth-detect"
import { extractSnapshotFromHtml } from "../src/snapshot"

describe("T016 auth-detect · FR-014 登录/认证页识别", () => {
  test("FR-014 密码输入框的登录页判定为 auth_required 并返回固定提示", () => {
    const html = `<html><head><title>用户登录</title></head><body>
      <form>
        <label for="u">用户名</label><input id="u" name="username">
        <label for="p">密码</label><input id="p" name="password" type="PASSWORD">
        <button type="submit">登录</button>
      </form>
    </body></html>`
    const result = detectAuth({ html, url: "https://example.test/login" })
    expect(result.status).toBe("auth_required")
    expect(result.code).toBe("auth_required")
    expect(result.kind).toBe("login")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    expect(result.message).toBe("请先在浏览器中完成登录/认证，完成后告诉我继续")
    expect(result.matched.length > 0).toBe(true)
  })

  test("FR-014 URL/title/提示语任一命中登录特征即暂停（无需密码框）", () => {
    for (const input of [
      { url: "https://example.test/auth/login.aspx" },
      { title: "统一身份认证平台" },
      { text: "登录已过期，请重新登录" },
      { snapshot: extractSnapshotFromHtml(`<html><head><title>请先登录</title></head><body></body></html>`) },
    ] satisfies AuthDetectionInput[]) {
      const result = detectAuth(input)
      expect(result.status).toBe("auth_required")
      expect(result.code).toBe("auth_required")
      expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    }
  })

  test("FR-014 普通业务页面（含退出登录入口）不误判", () => {
    const html = `<html><head><title>线索列表</title></head><body>
      <p>暂无数据</p>
      <form>
        <label for="q">关键字</label><input id="q" name="keyword">
        <button type="button">查询</button>
      </form>
      <a href="/logout">退出登录</a>
      <span>登录日志</span>
    </body></html>`
    const result = detectAuth({ html, url: "https://example.test/cases" })
    expect(result.status).toBe("ok")
    expect(result.code === null).toBe(true)
    expect(result.message === null).toBe(true)
    expect(result.matched.length).toBe(0)
  })

  test("FR-014 公开内容页页眉含 Sign In 入口不误判为登录页", () => {
    const html = `<html><head><title>Insights on People and Organizations | McKinsey &amp; Company</title></head><body>
      <nav>
        <a href="/login">Sign In</a>
        <a href="/subscribe">Subscribe</a>
      </nav>
      <main>
        <h1>Our Insights</h1>
        <a href="/insight-a">Fit for the race: The anatomy of an AI-native organization</a>
        <a href="/insight-b">AI is changing work. Now it has to change the organization</a>
      </main>
    </body></html>`
    const result = detectAuth({
      html,
      url: "https://www.mckinsey.com/capabilities/people-and-organization/our-insights/",
    })
    expect(result.status).toBe("ok")
    expect(result.code === null).toBe(true)
    expect(result.matched.length).toBe(0)
  })

  test("FR-014 公开内容页正文出现热搜新闻「拔U盾」+ 页眉登录入口不误判（百度搜索误报）", () => {
    const html = `<html><head><title>浏阳公安黄怡群_百度搜索</title></head><body>
      <form>
        <input type="hidden" name="ie" value="utf-8">
        <input type="hidden" name="tn" value="baidu">
        <input id="kw" name="wd" value="浏阳公安黄怡群">
        <button type="submit">百度一下</button>
      </form>
      <nav><button>登录</button><a>设置</a></nav>
      <div>热搜榜：有银行紧急通知拔U盾 2026总书记治国理政的难忘瞬间 湖南耒阳供水注入有害物质系谣言</div>
      <main><h1>浏阳公安黄怡群</h1><p>搜索结果：浏阳市公安局政治工作办公室主任。</p></main>
    </body></html>`
    const result = detectAuth({
      html,
      url: "https://www.baidu.com/s?wd=%E6%B5%8F%E9%98%B3%E5%85%AC%E5%AE%89%E9%BB%84%E6%80%A1%E7%BE%A4",
    })
    expect(result.status).toBe("ok")
    expect(result.code === null).toBe(true)
    expect(result.matched.length).toBe(0)
  })

  test("FR-014 已登录业务页的状态文本不误判为登录页（当前登录用户/最后登录时间/已登录/登录状态）", () => {
    const cases: AuthDetectionInput[] = [
      { text: "当前登录用户：张三" },
      { text: "最后登录时间：2026-01-01" },
      { text: "已登录" },
      { text: "登录状态：已登录" },
      { title: "当前登录用户：张三" },
      { title: "最后登录时间" },
      { title: "已登录" },
      {
        html: `<html><head><title>工作台</title></head><body>
          <p>当前登录用户：张三</p>
          <p>最后登录时间：2026-01-01</p>
          <p>登录状态：已登录</p>
          <a href="/logout">退出登录</a>
        </body></html>`,
        url: "https://example.test/home",
      },
    ]
    for (const input of cases) {
      const result = detectAuth(input)
      expect(result.status).toBe("ok")
      expect(result.code === null).toBe(true)
      expect(result.matched.length).toBe(0)
    }
  })

  test("FR-014 已登录状态/登录日志等业务文本不误判：您已登录系统/用户登录日志/账号登录记录等", () => {
    const falsePositives: AuthDetectionInput[] = [
      { text: "您已登录系统" },
      { text: "欢迎使用，您已登录系统" },
      { text: "用户登录日志" },
      { text: "账号登录记录" },
      { text: "用户登录日志 账号登录记录 登录状态：已登录" },
      { title: "欢迎使用，您已登录系统" },
      { title: "用户登录日志" },
      { title: "账号登录记录" },
      {
        html: `<html><head><title>工作台</title></head><body>
          <p>欢迎使用，您已登录系统</p>
          <p>用户登录日志：共 3 条</p>
          <p>账号登录记录</p>
          <a href="/logout">退出登录</a>
        </body></html>`,
        url: "https://example.test/dashboard",
      },
    ]
    for (const input of falsePositives) {
      const result = detectAuth(input)
      expect(result.status).toBe("ok")
      expect(result.code === null).toBe(true)
      expect(result.matched.length).toBe(0)
    }

    for (const input of [
      { text: "请登录系统查看详情" },
      { text: "请先登录后继续操作" },
      { text: "登录已过期，请重新登录" },
      { text: "请输入账号和密码" },
    ] satisfies AuthDetectionInput[]) {
      const result = detectAuth(input)
      expect(result.status).toBe("auth_required")
      expect(result.kind).toBe("login")
    }
  })

  test("FR-014 登录表单上下文（用户名 + 登录按钮，无密码框）仍判定 login", () => {
    const html = `<html><head><title>系统入口</title></head><body>
      <form>
        <label for="u">用户名</label><input id="u" name="username">
        <button type="submit">登录</button>
      </form>
    </body></html>`
    const result = detectAuth({ html, url: "https://example.test/entry" })
    expect(result.status).toBe("auth_required")
    expect(result.code).toBe("auth_required")
    expect(result.kind).toBe("login")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    expect(result.matched.some((item) => item.startsWith("login:"))).toBe(true)
  })

  test("FR-014 验证码页：图形/滑块/人机验证特征判定 captcha", () => {
    for (const html of [
      `<html><head><title>安全验证</title></head><body><p>请输入验证码</p><img alt="验证码" src="a.png"></body></html>`,
      `<html><head><title>人机验证</title></head><body><div>请拖动滑块完成验证</div></body></html>`,
      `<html><body><label for="code">短信验证码</label><input id="code" name="captcha"></body></html>`,
    ]) {
      const result = detectAuth({ html, url: "https://example.test/verify" })
      expect(result.status).toBe("auth_required")
      expect(result.code).toBe("auth_required")
      expect(result.kind).toBe("captcha")
      expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    }
  })

  test("FR-014 人脸识别页判定 face", () => {
    const result = detectAuth({
      html: `<html><head><title>人脸核验</title></head><body><p>请正对屏幕完成人脸识别</p><button>开始检测</button></body></html>`,
      url: "https://example.test/face",
    })
    expect(result.status).toBe("auth_required")
    expect(result.kind).toBe("face")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
  })

  test("FR-014 语音认证页判定 voice", () => {
    const result = detectAuth({
      html: `<html><head><title>身份认证</title></head><body><p>请朗读数字完成语音验证</p></body></html>`,
      url: "https://example.test/voice",
    })
    expect(result.status).toBe("auth_required")
    expect(result.kind).toBe("voice")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
  })

  test("FR-014 UKey/数字证书弹窗判定 ukey", () => {
    for (const html of [
      `<html><head><title>证书登录</title></head><body><p>请插入UKey并输入PIN码</p></body></html>`,
      `<html><body><p>未检测到U盾，请插入USB Key</p></body></html>`,
      `<html><body><p>请使用数字证书登录</p></body></html>`,
    ]) {
      const result = detectAuth({ html })
      expect(result.status).toBe("auth_required")
      expect(result.code).toBe("auth_required")
      expect(result.kind).toBe("ukey")
      expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    }
  })

  test("FR-014 site skill auth_signals 支持自然语句/引号词/顿号或列表解析，并在任一具体特征命中时暂停", () => {
    const quoted = detectAuth({
      text: "记录查询 请输入口令",
      authSignals: ["页面出现登录表单或「账号」「口令」输入框"],
    })
    expect(quoted.status).toBe("auth_required")
    expect(quoted.kind).toBe("site_skill")
    expect(quoted.matched.some((item) => item.includes("site_skill:"))).toBe(true)

    const split = detectAuth({
      text: "记录查询 请提供动态口令",
      authSignals: ["出现验证码、动态口令、UKey、人脸或语音认证提示"],
    })
    expect(split.status).toBe("auth_required")
    expect(split.kind).toBe("site_skill")

    const scoped = detectAuth({
      html: `<html><head><title>业务</title></head><body><p>请输入口令</p></body></html>`,
      authSignals: ["text:请输入口令", "field:不存在的字段"],
    })
    expect(scoped.status).toBe("auth_required")
    expect(scoped.kind).toBe("site_skill")

    const miss = detectAuth({
      text: "记录查询 编号 名称",
      authSignals: ["出现验证码、动态口令、UKey、人脸或语音认证提示"],
    })
    expect(miss.status).toBe("ok")
  })

  test("FR-014 site skill auth_signals 命中同样暂停，并保留命中的特征", () => {
    const input: AuthDetectionInput = {
      html: `<html><head><title>业务系统</title></head><body><p>请使用CA扫码完成身份核验</p></body></html>`,
      authSignals: ["CA扫码", "不存在的特征"],
    }
    const result = detectAuth(input)
    expect(result.status).toBe("auth_required")
    expect(result.code).toBe("auth_required")
    expect(result.kind).toBe("site_skill")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
    expect(result.matched.some((item) => item.includes("CA扫码"))).toBe(true)

    const viaSkill = detectAuth({
      html: `<html><body><p>请使用CA扫码完成身份核验</p></body></html>`,
      siteSkill: { auth_signals: ["ca扫码"] },
    })
    expect(viaSkill.status).toBe("auth_required")
    expect(viaSkill.kind).toBe("site_skill")

    const combined = detectAuth({
      html: `<html><body><p>请使用CA扫码登录</p></body></html>`,
      authSignals: ["CA扫码"],
    })
    expect(combined.status).toBe("auth_required")
    expect(combined.matched.some((item) => item.includes("site_skill:CA扫码"))).toBe(true)

    const miss = detectAuth({
      html: `<html><head><title>线索列表</title></head><body><p>正常业务</p></body></html>`,
      authSignals: ["CA扫码"],
    })
    expect(miss.status).toBe("ok")
    expect(miss.code === null).toBe(true)
  })

  test("FR-014 结构化快照（无 HTML）也能识别登录页/验证码/UKey 信号", () => {
    const loginSnapshot = extractSnapshotFromHtml(
      `<html><head><title>登录</title></head><body>
        <form><label for="p">密码</label><input id="p" type="password"></form>
      </body></html>`,
    )
    expect(detectAuth({ snapshot: loginSnapshot }).status).toBe("auth_required")
    expect(detectAuth({ snapshot: loginSnapshot }).kind).toBe("login")

    const captchaSnapshot = extractSnapshotFromHtml(
      `<html><head><title>业务</title></head><body><div role="alert">请输入验证码</div></body></html>`,
    )
    const captcha = detectAuth({ snapshot: captchaSnapshot })
    expect(captcha.status).toBe("auth_required")
    expect(captcha.kind).toBe("captcha")

    const ukey = detectAuth({ title: "业务", text: "请插入UKey" })
    expect(ukey.status).toBe("auth_required")
    expect(ukey.kind).toBe("ukey")
  })
})

describe("T016 auth-detect · FR-016 用户接管检测", () => {
  test("FR-016 近期用户输入/显式接管标记判定 user_takeover 并返回固定提示", () => {
    expect(detectAuth({ userActivity: { manualTakeover: true } }).status).toBe("user_takeover")
    const result = detectAuth({ userActivity: { recentUserInput: true } })
    expect(result.status).toBe("user_takeover")
    expect(result.code).toBe("user_takeover")
    expect(result.kind).toBe("user_takeover")
    expect(result.message).toBe(USER_TAKEOVER_MESSAGE)
    expect(result.message).toBe("用户已接管浏览器，请等待用户操作完成后再继续。")

    const withinWindow = detectAuth({
      userActivity: { lastUserInputAt: 10_000 },
      now: 11_000,
      takeoverWindowMs: 2_000,
    })
    expect(withinWindow.status).toBe("user_takeover")
    expect(withinWindow.code).toBe("user_takeover")
  })

  test("FR-016 超出窗口或没有用户活动时不判定接管", () => {
    expect(
      detectAuth({
        userActivity: { lastUserInputAt: 1_000 },
        now: 10_000,
        takeoverWindowMs: 2_000,
      }).status,
    ).toBe("ok")
    expect(detectAuth({ userActivity: {} }).status).toBe("ok")
    expect(detectAuth({}).status).toBe("ok")
    expect(detectUserTakeover(undefined)).toBe(false)
    expect(detectUserTakeover({ lastUserInputAt: 100 }, { now: 200, windowMs: 50 })).toBe(false)
    expect(detectUserTakeover({ lastUserInputAt: 100 }, { now: 150, windowMs: 50 })).toBe(true)
  })

  test("FR-014 认证页与用户接管同时出现时优先认证暂停（固定 auth_required）", () => {
    const result = detectAuth({
      title: "登录",
      text: "请输入验证码",
      userActivity: { recentUserInput: true },
    })
    expect(result.status).toBe("auth_required")
    expect(result.code).toBe("auth_required")
    expect(result.message).toBe(AUTH_REQUIRED_MESSAGE)
  })
})
