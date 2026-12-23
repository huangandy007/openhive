import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { shouldPreloadProjectSessions } from "./layout-helpers"

describe("旧布局会话预加载开关", () => {
  test("新布局启用时不预加载所有已打开项目的会话", () => {
    expect(shouldPreloadProjectSessions(true)).toBe(false)
    expect(shouldPreloadProjectSessions(false)).toBe(true)
  })

  test("layout.tsx 的启动预加载走该判据", () => {
    const source = readFileSync(new URL("./layout.tsx", import.meta.url), "utf8")
    expect(source).toContain("shouldPreloadProjectSessions")
  })
})
