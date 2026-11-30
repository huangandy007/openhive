import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { 收口话术, 归档话术, 刷新索引话术, 案件动作列表 } from "./case-actions"

/**
 * 案件动作话术常量（019 T008 / US3，契约 `frontend-seams.md` §2）。
 *
 * 这一层**只有常量**：话术的唯一出处在这里，`WorkspaceEntry` 的动作条与 T009 的注入实现都读它，
 * 不许各写一份字面量（`#002-06`：同一前提单一出处）。
 */
describe("案件动作话术常量（019 T008 / US3）", () => {
  test("三句话术逐字：收口 / 归档 材料/00-待归档/ / 刷新索引", () => {
    expect(收口话术).toBe("收口")
    expect(归档话术).toBe("归档 材料/00-待归档/")
    expect(刷新索引话术).toBe("刷新索引")
  })

  test("动作条三个按钮：顺序、data-action、按钮文字、回调话术", () => {
    expect(案件动作列表.map((动作) => 动作.dataAction)).toEqual(["收口", "归档", "刷新索引"])
    // 按钮文字是简短版（spec 里的省略号是文案示意，不是字面量）；话术才是完整的一句。
    expect(案件动作列表.map((动作) => 动作.文字)).toEqual(["收口", "归档", "刷新索引"])
    expect(案件动作列表.map((动作) => 动作.话术)).toEqual(["收口", "归档 材料/00-待归档/", "刷新索引"])
  })

  test("纯常量模块：源码零 import、不调 newDraft（只预填，不发送）", () => {
    const 源 = readFileSync(new URL("./case-actions.ts", import.meta.url), "utf8")
    // 注释里可以提到 `newDraft`（解释为什么不调它），这里查的是**调用/引入形态**。
    expect(/newDraft\s*\(/.test(源)).toBe(false)
    expect(/from\s+["']/.test(源)).toBe(false)
    expect(/require\s*\(/.test(源)).toBe(false)
  })
})
