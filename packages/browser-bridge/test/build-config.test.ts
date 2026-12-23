import { describe, expect, test } from "bun:test"
import pkg from "../package.json"

describe("FR-004 本机助手单文件构建配置", () => {
  test("Windows 构建禁用控制台窗口（双击运行不出现黑色窗口）", () => {
    expect(pkg.scripts.build.includes("--windows-hide-console")).toBe(true)
    expect(pkg.scripts.build.includes("--compile")).toBe(true)
  })
})
