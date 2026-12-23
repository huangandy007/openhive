import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { 侧栏会话上限 } from "./sidebar-constants"

describe("左栏会话 Tab · 全量会话加载", () => {
  test("侧栏会话上限足以覆盖项目会话列表（不再只截前 5 条 + 4 小时内）", () => {
    expect(侧栏会话上限).toBeGreaterThanOrEqual(500)
  })

  test("SidebarSessions 对当前项目目录以高上限加载会话", () => {
    const source = readFileSync(new URL("./sidebar-sessions.tsx", import.meta.url), "utf8")
    expect(source).toContain("loadSessions(现在, { limit: 侧栏会话上限 })")
  })
})
