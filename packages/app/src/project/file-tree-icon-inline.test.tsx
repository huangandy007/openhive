import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { FileIcon } from "@opencode-ai/ui/file-icon"

/**
 * 左栏文件树图标不再等外部 `sprite.svg` 请求（2026-12-23 用户实报：名称已显示，前面的图标要等更久）。
 *
 * 根因：`FileIcon` 把 `<use>` 指向外部 `sprite.svg`；页面启动时同源并发请求把 6 条连接占满，
 * 这条低优先级的图标资源要等约 1 秒才发出去，所以名字先出、图标后到。
 * 修法：把用到的符号一次性内联进文档，`<use>` 改指同文档 `#name`，图标随行同帧绘制。
 *
 * ⚠️ DOM 节点「在不在」用布尔比较（`LEARNINGS #013-12`：happy-dom 下 `toBeNull()` 会假绿）。
 */

const hosts: HTMLElement[] = []

function mount(element: () => ReturnType<typeof FileIcon>) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  hosts.push(host)
  render(element, host)
  return host
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove()
})

describe("FileIcon 内联符号表", () => {
  test("渲染的 <use> 指向同文档符号，且符号已内联进文档（不是外部 sprite URL）", () => {
    const host = mount(() => <FileIcon node={{ path: "报告.md", type: "file" }} />)
    const use = host.querySelector("use")

    expect(use?.getAttribute("href")).toBe("#Markdown")
    expect(document.querySelector("[data-file-icon-sprite]") !== null).toBe(true)
    expect(document.getElementById("Markdown") !== null).toBe(true)
  })

  test("展开态文件夹映射到 FolderOpen；mono 变体保留 currentColor 遮罩", () => {
    const folder = mount(() => <FileIcon node={{ path: "资料", type: "directory" }} expanded />)
    expect(folder.querySelector("use")?.getAttribute("href")).toBe("#FolderOpen")
    expect(document.getElementById("FolderOpen") !== null).toBe(true)

    const mono = mount(() => <FileIcon node={{ path: "话单.json", type: "file" }} mono />)
    expect(mono.querySelector("use")?.getAttribute("href")).toBe("#Json")
    expect(mono.querySelector("rect")?.getAttribute("fill")).toBe("currentColor")
    expect(document.getElementById("Json") !== null).toBe(true)
  })

  test("多次挂载只注入一份隐藏符号表（幂等）", () => {
    mount(() => <FileIcon node={{ path: "a.md", type: "file" }} />)
    mount(() => <FileIcon node={{ path: "b.csv", type: "file" }} />)
    expect(document.querySelectorAll("[data-file-icon-sprite]").length).toBe(1)
  })

  test("带内部渐变/引用 id 的图标（Maven）已改写引用，避免与页面其它 id 撞车", () => {
    const host = mount(() => <FileIcon node={{ path: "pom.xml", type: "file" }} />)
    expect(host.querySelector("use")?.getAttribute("href")).toBe("#Maven")
    const symbol = document.getElementById("Maven")
    expect(symbol !== null).toBe(true)
    expect(symbol?.innerHTML).toContain("file-icon-Maven-a")
    expect(symbol?.innerHTML).not.toContain("url(#a)")
  })
})
