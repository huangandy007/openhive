/**
 * 028 · 权限 dock 的 `metadata.openhive_browser` 分支（T012 / FR-010 / FR-011 / contracts §4）。
 *
 * - 合法 metadata → 浏览器写前确认卡；「确认提交」→ `onDecide("once")`、「拒绝」→ `onDecide("reject")`；
 * - 非法 / 缺失 metadata → 原权限 dock 原样渲染（3 个按钮、含 always 语义、不崩）；
 * - 普通权限请求零回归。
 *
 * 断言纪律：不存在用布尔比较（`#013-12`）；卸载干净（`#005-03`）。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { SessionPermissionDock } from "./session-permission-dock"

const 挂过的: Array<() => void> = []

afterEach(() => {
  // ⚠️ 顺序：先 dispose、再清 body（`session-docks.test.tsx` 同款）。
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，这里只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

function 挂(内容: () => JSX.Element): HTMLElement {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(
    render(
      () => (
        <PlatformProvider value={假平台}>
          <LanguageProvider>{内容()}</LanguageProvider>
        </PlatformProvider>
      ),
      宿主,
    ),
  )
  return 宿主
}

const 取 = (host: ParentNode, slot: string) => host.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
const 取全部 = (host: ParentNode, slot: string) =>
  [...host.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`)]
const 文 = (node: HTMLElement | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()
const 全文 = (host: ParentNode) => (host.textContent ?? "").replace(/\s+/g, " ").trim()

const 合法载荷 = () => ({
  system: "zj-suspect",
  object: "表单：新增线索登记",
  operation: "create",
  target: "ref_12",
  changes: [
    { field: "姓名", before: null, after: "张三" },
    { field: "备注", before: "旧备注", after: "新备注" },
  ],
  basis: "用户提供的线索材料",
  snapshotId: "snap_1",
})

const 权限请求 = (overrides: Partial<PermissionRequest> = {}): PermissionRequest => {
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- 夹具只填用到的字段（同 `session-docks.test.tsx`）。
  return {
    id: "per_1",
    sessionID: "ses_1",
    permission: "openhive-browser_submit_form",
    patterns: ["*"],
    metadata: { openhive_browser: 合法载荷() },
    always: [],
    ...overrides,
  } as unknown as PermissionRequest
}

const 挂Dock = (request: PermissionRequest, 选项: { responding?: boolean } = {}) => {
  const 决策: Array<"once" | "always" | "reject"> = []
  const host = 挂(() => (
    <SessionPermissionDock
      request={request}
      responding={选项.responding ?? false}
      onDecide={(response) => {
        决策.push(response)
      }}
    />
  ))
  return { host, 决策 }
}

const 面板 = (host: ParentNode) => host.querySelector('[data-component="dock-prompt"]')

const 底部按钮 = (host: ParentNode) =>
  [...host.querySelectorAll<HTMLButtonElement>('[data-slot="permission-footer-actions"] button')]

describe("合法 openhive_browser metadata ⇒ 浏览器写确认卡（FR-010 / FR-011）", () => {
  test("FR-010 渲染浏览器确认卡，展示 payload 全部要点；不渲染原权限 dock 的 always", () => {
    const { host } = 挂Dock(权限请求())

    expect(取(host, "browser-write-confirm") !== null).toBe(true)
    expect(取(host, "permission-patterns") === null).toBe(true)
    expect(文(取(host, "permission-header-title"))).toBe("确认提交写操作")
    expect(文(取(host, "browser-write-confirm-system"))).toBe("zj-suspect")
    expect(文(取(host, "browser-write-confirm-object"))).toBe("表单：新增线索登记")
    expect(文(取(host, "browser-write-confirm-operation"))).toBe("新增")
    expect(文(取(host, "browser-write-confirm-basis"))).toBe("用户提供的线索材料")
    expect(取全部(host, "browser-write-confirm-diff-header").map(文)).toEqual(["字段", "改前", "改后"])
    expect(
      取全部(host, "browser-write-confirm-change-row").map((row) =>
        取全部(row, "browser-write-confirm-change-cell").map(文),
      ),
    ).toEqual([
      ["姓名", "（空）", "张三"],
      ["备注", "旧备注", "新备注"],
    ])

    expect(底部按钮(host).map(文)).toEqual(["拒绝", "确认提交"])
    const 文本 = 全文(host)
    expect(文本.includes("始终允许")).toBe(false)
    expect(文本.includes("Allow always")).toBe(false)
  })

  test("FR-011 「确认提交」⇒ onDecide(\"once\")（不发 always）", () => {
    const { host, 决策 } = 挂Dock(权限请求())
    host.querySelector<HTMLButtonElement>('[data-slot="browser-write-confirm-submit"]')!.click()
    expect(决策).toEqual(["once"])
  })

  test("FR-011 「拒绝」⇒ onDecide(\"reject\")", () => {
    const { host, 决策 } = 挂Dock(权限请求())
    host.querySelector<HTMLButtonElement>('[data-slot="browser-write-confirm-reject"]')!.click()
    expect(决策).toEqual(["reject"])
  })

  test("FR-011 在途（responding）时两个按钮不可点", () => {
    const { host, 决策 } = 挂Dock(权限请求(), { responding: true })
    const 按钮 = 底部按钮(host)
    expect(按钮.length).toBe(2)
    expect(按钮.every((项) => 项.hasAttribute("disabled"))).toBe(true)
    for (const 项 of 按钮) 项.click()
    expect(决策).toEqual([])
  })
})

describe("非法 / 缺失 openhive_browser ⇒ 原权限 dock 原样渲染", () => {
  const 非法场景: Array<[string, Record<string, unknown>]> = [
    ["缺 openhive_browser", {}],
    ["openhive_browser 非对象", { openhive_browser: "bad" }],
    ["缺 basis", { openhive_browser: { ...合法载荷(), basis: undefined } }],
    ["operation 非法", { openhive_browser: { ...合法载荷(), operation: "approve" } }],
    ["changes 非数组", { openhive_browser: { ...合法载荷(), changes: "x" } }],
    ["含未知字段", { openhive_browser: { ...合法载荷(), extra: true } }],
  ]

  for (const [名称, metadata] of 非法场景) {
    test(`非法：${名称} ⇒ 原权限 dock（3 按钮、always 语义仍在），页面不崩`, () => {
      const { host, 决策 } = 挂Dock(权限请求({ metadata }))

      expect(取(host, "browser-write-confirm") === null).toBe(true)
      expect(面板(host) !== null).toBe(true)
      const 按钮 = 底部按钮(host)
      expect(按钮.length).toBe(3)
      按钮[0].click() // 原次序：拒绝 / 始终允许 / 允许一次
      按钮[1].click()
      按钮[2].click()
      expect(决策).toEqual(["reject", "always", "once"])
    })
  }
})

describe("普通权限请求零回归（非浏览器）", () => {
  test("普通 bash 请求：原权限 dock 原样渲染，三个动作映射不变", () => {
    const { host, 决策 } = 挂Dock(
      权限请求({
        permission: "bash",
        patterns: ["rm -rf /tmp/x"],
        metadata: {},
      }),
    )

    expect(取(host, "browser-write-confirm") === null).toBe(true)
    expect(面板(host)?.getAttribute("data-kind")).toBe("permission")
    expect(文(取(host, "permission-patterns"))).toBe("rm -rf /tmp/x")
    const 按钮 = 底部按钮(host)
    expect(按钮.length).toBe(3)
    expect(文(取(host, "permission-header-title")) !== "确认提交写操作").toBe(true)
    按钮[0].click()
    按钮[1].click()
    按钮[2].click()
    expect(决策).toEqual(["reject", "always", "once"])
  })

  test("metadata 带其他键但无 openhive_browser ⇒ 仍走原权限 dock", () => {
    const { host } = 挂Dock(权限请求({ metadata: { trace: "x" } }))
    expect(取(host, "browser-write-confirm") === null).toBe(true)
    expect(底部按钮(host).length).toBe(3)
  })
})
