import type { ServerConnection } from "@/context/server"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { 造开案件会话, type 开案件会话依赖 } from "./case-session"

function 建(覆盖: Partial<开案件会话依赖> = {}) {
  const 草案: { 配置: { server: ServerConnection.Key; directory: string }; 话术: string }[] = []
  const 提示: string[] = []
  const 依赖: 开案件会话依赖 = {
    server: () => "srv" as ServerConnection.Key,
    projectList: () => [{ id: "p1", directory: "D:/沙箱/u1/p1" }],
    currentProjectId: () => "p1",
    newDraft: (配置, 话术) => 草案.push({ 配置, 话术 }),
    showToast: (文本) => 提示.push(文本),
    ...覆盖,
  }
  return { 开: 造开案件会话(依赖), 草案, 提示 }
}

describe("开案件会话：FR-011 的唯一接线逻辑", () => {
  test("当前项目有目录 ⇒ newDraft 收到 {server, directory} 与话术原文（只预填）", () => {
    const { 开, 草案, 提示 } = 建()
    开("帮我梳理资金流向")
    expect(草案.length).toBe(1)
    expect(草案[0].配置).toEqual({
      server: "srv" as ServerConnection.Key,
      directory: "D:/沙箱/u1/p1",
    })
    expect(草案[0].话术).toBe("帮我梳理资金流向")
    expect(提示.length).toBe(0)
  })

  test("清单未回（undefined）⇒ 一句可读 toast，不退化到别的目录", () => {
    const { 开, 草案, 提示 } = 建({ projectList: () => undefined })
    开("话术")
    expect(草案.length).toBe(0)
    expect(提示).toEqual(["找不到这个项目的目录，请重新选择项目"])
  })

  test("当前项目不在清单里 ⇒ 同上，不拿别的项目目录顶替", () => {
    const { 开, 草案, 提示 } = 建({ currentProjectId: () => "p2" })
    开("话术")
    expect(草案.length).toBe(0)
    expect(提示.length).toBe(1)
  })

  test("项目在清单里但没有目录 ⇒ 同上", () => {
    const { 开, 草案, 提示 } = 建({ projectList: () => [{ id: "p1" }] })
    开("话术")
    expect(草案.length).toBe(0)
    expect(提示.length).toBe(1)
  })

  test("接线护栏：layout-new 用这个工厂并把结论交给 caseAction", () => {
    const 源 = readFileSync(new URL("../pages/layout-new.tsx", import.meta.url), "utf8")
    expect(源.includes("造开案件会话(")).toBe(true)
    expect(源.includes("caseAction={开案件会话}")).toBe(true)
    // 旧写法留下的第二份实现：闭包里不得再自己 `newDraft`（`#002-06`）。
    expect(/const 开案件会话 = \(话术: string\) =>/.test(源)).toBe(false)
  })
})
