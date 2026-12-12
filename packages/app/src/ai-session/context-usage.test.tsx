import { afterEach, describe, expect, test } from "bun:test"
import type { Message } from "@opencode-ai/sdk/v2"
import { DataProvider } from "@opencode-ai/session-ui/context"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import { 右栏上下文用量 } from "./context-usage"

/**
 * 右栏底栏那颗上下文环（2026-12-12 用户裁定 A＋D）：
 * 常驻在模型钮右侧，≥80% 变色并在气泡里给一句提醒。
 *
 * 口径（分母 / 等级边界）由 `context-usage.test.ts` 钉住；本文件钉**接线与呈现**：
 * 数据从 `DataProvider` 里取、模型走访问器、悬停气泡文案。
 */

const 挂过的: Array<() => void> = []

afterEach(() => {
  // 顺序：先 dispose、再清 body（同 `session-panel.test.tsx` 的口径）。
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

function 挂(内容: () => JSX.Element): HTMLElement {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  挂过的.push(render(内容, 宿主))
  return 宿主
}

const assistant = (tokens: { input: number; output?: number }) =>
  ({
    id: "msg_a",
    role: "assistant",
    providerID: "deepseek",
    modelID: "deepseek-flash",
    cost: 0,
    tokens: {
      input: tokens.input,
      output: tokens.output ?? 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: 1 },
  }) as unknown as Message

const 数据 = (消息: Message[] = []) => ({
  session: [],
  session_status: {},
  session_diff: {},
  message: (消息.length ? { ses_1: 消息 } : {}) as Record<string, Message[]>,
  part: {},
})

/** deepseek-flash 实测窗口：可用 1,016,576。 */
const 模型 = () => ({ limit: { context: 1_048_576, output: 393_216 } })

const 摆好 = (消息: Message[] = []) =>
  挂(() => (
    <DataProvider data={数据(消息)} directory="/case" sessionID="ses_1">
      <右栏上下文用量 模型={模型} />
    </DataProvider>
  ))

const 取 = (选择器: string) => document.querySelector(选择器)

/** 悬停要落在 TooltipV2 的 Trigger 元素本身（`pointerenter` 不冒泡）。先例 `hgraph/toolbar.test.tsx:116-122`。 */
async function 悬停(宿主: HTMLElement) {
  const 触发器 = 宿主.querySelector('[data-component="tooltip-v2-trigger"]')
  expect(触发器 === null).toBe(false)
  触发器!.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }))
  // TooltipV2 的 openDelay 是 400ms。
  await new Promise<void>((解) => setTimeout(解, 500))
  return 取('[data-component="tooltip-v2"]')
}

describe("右栏上下文用量", () => {
  test("模型未解析 ⇒ 不画（不拿 0% 冒充「窗口未知」）", () => {
    const 宿主 = 挂(() => (
      <DataProvider data={数据()} directory="/case" sessionID="ses_1">
        <右栏上下文用量 模型={() => undefined} />
      </DataProvider>
    ))
    // ⚠️ 「不存在」用布尔比较，不用 `toBeNull()`（LEARNINGS #013-12）。
    expect(宿主.querySelector('[data-slot="context-usage"]') === null).toBe(true)
  })

  test("窗口为 0 ⇒ 不画", () => {
    const 宿主 = 挂(() => (
      <DataProvider data={数据()} directory="/case" sessionID="ses_1">
        <右栏上下文用量 模型={() => ({ limit: { context: 0, output: 32_000 } })} />
      </DataProvider>
    ))
    expect(宿主.querySelector('[data-slot="context-usage"]') === null).toBe(true)
  })

  test("还没回复 ⇒ 0% 常驻环（这正是「常驻」的含义）", () => {
    const 宿主 = 摆好()
    const 环 = 宿主.querySelector('[data-slot="context-usage"]')
    expect(环 === null).toBe(false)
    expect(环!.getAttribute("data-percent")).toBe("0")
    expect(环!.getAttribute("data-level")).toBe("normal")
  })

  test("上一轮 50 万 token ⇒ 49%，气泡写明使用率 / 已用与可用 / 统计口径", async () => {
    const 宿主 = 摆好([assistant({ input: 500_000 })])
    const 环 = 宿主.querySelector('[data-slot="context-usage"]')
    expect(环!.getAttribute("data-percent")).toBe("49")
    expect(环!.getAttribute("data-level")).toBe("normal")

    const 提示 = await 悬停(宿主)
    expect(提示 === null).toBe(false)
    const 文案 = 提示!.textContent ?? ""
    expect(文案).toContain("49%")
    expect(文案).toContain("500,000")
    expect(文案).toContain("1,016,576")
    expect(文案).toContain("按上一轮完整回复统计")
    // 没到 80% 不许出现警示句（不然警示就没意义了）。
    expect(文案.includes("接近上限")).toBe(false)
  })

  test("≥80% ⇒ 琥珀等级，环变色，气泡给一句提醒", async () => {
    // 810,000 / 1,016,576 ≈ 79.68% ⇒ 80。
    const 宿主 = 摆好([assistant({ input: 810_000 })])
    const 环 = 宿主.querySelector('[data-slot="context-usage"]')
    expect(环!.getAttribute("data-level")).toBe("warning")

    // CSS 变量挂在 svg 上（`ProgressCircle` 把 style 铺到根），不在 circle 上。
    const 环svg = 宿主.querySelector('[data-component="progress-circle"]')
    expect((环svg!.getAttribute("style") ?? "").includes("--v2-state-fg-warning")).toBe(true)

    const 提示 = await 悬停(宿主)
    expect(提示!.textContent ?? "").toContain("接近上限")
  })

  test("≥90% ⇒ 危险等级，环用危险色", () => {
    // 950,000 / 1,016,576 ≈ 93.45% ⇒ 93。
    const 宿主 = 摆好([assistant({ input: 950_000 })])
    const 环 = 宿主.querySelector('[data-slot="context-usage"]')
    expect(环!.getAttribute("data-level")).toBe("danger")

    const 环svg = 宿主.querySelector('[data-component="progress-circle"]')
    expect((环svg!.getAttribute("style") ?? "").includes("--v2-state-fg-danger")).toBe(true)
  })
})
