import { describe, expect, test } from "bun:test"
import {
  BROWSER_REMINDER_TEXT,
  shouldInjectBrowserReminder,
} from "../../src/session/reminders"

const allowBrowser = [{ permission: "openhive-browser_*" }]

describe("028 · 浏览器提醒注入条件", () => {
  test("会话已放行浏览器工具且用户提到 URL/网页 ⇒ 注入", () => {
    expect(shouldInjectBrowserReminder(allowBrowser, "请查看 https://www.mckinsey.com/insights")).toBe(true)
    expect(shouldInjectBrowserReminder(allowBrowser, "我已经在浏览器中打开了这个页面")).toBe(true)
    expect(BROWSER_REMINDER_TEXT).toContain("openhive-browser_open_page")
    expect(BROWSER_REMINDER_TEXT).toContain("已过时")
  })

  test("无浏览器工具权限或普通文字 ⇒ 不注入", () => {
    expect(shouldInjectBrowserReminder([{ permission: "skill" }], "请查看 https://example.com")).toBe(false)
    expect(shouldInjectBrowserReminder(undefined, "https://example.com")).toBe(false)
    expect(shouldInjectBrowserReminder(allowBrowser, "帮我整理今天的会议纪要")).toBe(false)
  })
})
