import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { JSX } from "solid-js"
import { CaseView } from "./case-view"
import type { CaseDetailApi, 实体档案 } from "./case-detail-api"
import type { CaseAlertsApi } from "../project/case-alerts-api"
import type { CaseTemplateApi } from "../project/case-template-api"
import { CenterTabsProvider } from "./tab-context"

function mount(element: () => JSX.Element) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  render(() => <CenterTabsProvider initialModule="project">{element()}</CenterTabsProvider>, host)
  return host
}
afterEach(() => {
  document.body.innerHTML = ""
})

async function 等(条件: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    if (条件()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("等超时：条件始终没成立")
}

const 档 = {
  id: "e-张", type: "人", canonical_value: "张三", aliases: [], attrs: {},
  trust_state: "自动抽取", created_at: 1, 关系: [], 事件: [], 引用: [], 关系总数: 0, 关系数据总数: 0, 关系人总数: 0, 事件总数: 0, 对方数: 0, 待确认: { 实体: 0, 关系: 0, 事件: 0, 合计: 0 }, 引用总数: 0, 一句话: "张三。",
} as 实体档案

const api: CaseDetailApi = {
  profile: async () => ({ kind: "ok", value: 档 }),
  materialFacts: async () => ({ kind: "error", message: "未用" }),
  timeline: async () => ({ kind: "ok", value: { 数据: [] } }),
  money: async () => ({ kind: "ok", value: { 数据: {} } }),
  graph: async () => ({ kind: "ok", value: { 节点: [], 边: [], 缺口: [] } }),
  review: async () => ({ kind: "error", message: "本用例不取复核" }),
  trust: async () => ({ kind: "error", message: "本用例不裁决" }),
  confirmFieldAlias: async () => ({ kind: "error", message: "本用例不写别名" }),
}

const 冲突测试文件 = JSON.stringify({
  version: 1,
  project: "case-001",
  records: [
    {
      id: "cf-0000000000000001",
      key: "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三不涉案",
      status: "待处理",
      type: "结论矛盾",
      confidence: "须处理",
      new_side: { path: "研判/人员研判报告.md", location: "结论", quote: "张三不涉案" },
      old_side: { path: "台账/人员台账.md", location: "P001", quote: "P001 状态=嫌疑人" },
      evidence: ["Z-017"],
      discovered_at: "2026-12-15T10:30:00+08:00",
      operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
      fingerprint: `sha256:${"a".repeat(64)}`,
      resolution: null,
    },
  ],
})

describe("案件视图外壳", () => {
  test("路径解析不了 ⇒ 说「打不开这个视图」，不去猜是谁", () => {
    const host = mount(() => <CaseView path="case://p-1/other/x" api={api} />)
    expect(host.querySelector("[data-slot='case-view-unopenable']")).not.toBeNull()
  })

  test("没注入 api ⇒ 说「案件视图未接入」，不偷偷发请求", () => {
    const host = mount(() => <CaseView path="case://p-1/entity/e-%E5%BC%A0" />)
    expect(host.querySelector("[data-slot='case-view-not-wired']")).not.toBeNull()
  })

  test("实体路径 ⇒ 渲染实体档案", async () => {
    const host = mount(() => <CaseView path="case://p-1/entity/e-%E5%BC%A0" api={api} />)
    await 等(() => host.querySelectorAll("[data-slot='entity-profile-title']").length === 1)
    expect(host.querySelector("[data-slot='entity-profile-title']")!.textContent).toContain("张三")
  })

  test("材料路径 ⇒ 渲染材料抽取结果；标题取 file_name，api 收到解码后的路径", async () => {
    // ⚠️ `file_name` 与 `path` **必须不同**，否则「标题渲染的是哪一个」这条断言分辨不出来。
    const 收到: string[] = []
    const 材料api: CaseDetailApi = {
      ...api,
      materialFacts: async (_projectId, path) => {
        收到.push(path)
        return {
          kind: "ok",
          value: {
            材料: { id: "m-1", path: "材料/话单.xlsx", file_name: "话单（甲）.xlsx", kind: "话单", parse_status: "已解析", parse_detail: null },
            分组: [],
            缺口: [],
          },
        }
      },
    }
    const host = mount(() => (
      <CaseView path={`case://p-1/material/${encodeURIComponent("材料/话单.xlsx")}`} api={材料api} />
    ))
    await 等(() => host.querySelectorAll("[data-slot='material-facts-title']").length === 1)
    expect(host.querySelector("[data-slot='material-facts-title']")!.textContent).toContain("话单（甲）.xlsx")
    // 传下去的必须是解码后的 `arg`，不是 tab 里那串 `%E6%9D%90%E6%96%99…`。
    expect(收到).toEqual(["材料/话单.xlsx"])
  })

  test("档案页点「时间线」⇒ 通过 open 交出一条新 tab 的标题与路径", async () => {
    const 收到: Array<{ title: string; path: string }> = []
    const host = mount(() => (
      <CaseView path="case://p-1/entity/e-%E5%BC%A0" api={api} open={(输入) => 收到.push(输入)} />
    ))
    await 等(() => host.querySelectorAll("[data-slot='entity-open-timeline']").length === 1)
    host.querySelector<HTMLElement>("[data-slot='entity-open-timeline']")!.click()
    expect(收到).toEqual([{ title: "张三 · 时间线", path: "case://p-1/timeline/e-%E5%BC%A0" }])
  })

  test("时间线 / 资金 / 关系图路径各自渲染对应视图", async () => {
    for (const [view, slot] of [
      ["timeline", "timeline-event"],
      ["money", "money-summary"],
      ["graph", "graph-node"],
    ] as const) {
      const host = mount(() => (
        <CaseView
          path={`case://p-1/${view}/e-%E5%BC%A0`}
          api={{
            ...api,
            timeline: async () => ({
              kind: "ok",
              value: { 数据: [{ id: "ev-1", type: "见面", occurred_at: 1, participants: [], summary: "见面" }] },
            }),
            money: async () => ({ kind: "ok", value: { 数据: { 汇总: [{ 方向: "出", 笔数: 1, 合计: "1.00" }] } } }),
            graph: async () => ({
              kind: "ok",
              value: {
                节点: [
                  { id: "e-张", type: "人", value: "张三", trust_state: "自动抽取", 中心: true, 跳数: 0, 关联数: 1, 度数: 1 },
                  { id: "e-李", type: "人", value: "李四", trust_state: "自动抽取", 中心: false, 跳数: 1, 关联数: 1, 度数: 1 },
                ],
                边: [{ id: "r-1", from: "e-张", to: "e-李", type: "通话", times: 1, amount: null, trust_state: "自动抽取", 明细数: 1 }],
                缺口: [],
              },
            }),
          }}
        />
      ))
      await 等(() => host.querySelectorAll(`[data-slot='${slot}']`).length > 0)
      document.body.innerHTML = ""
    }
  })

  test("关系图点节点 ⇒ 面板「打开档案」交出实体档案；「以此为中心」**不开新 tab**，原地换中心", async () => {
    // 「打开档案」要另一栏（分屏时并排看）；「以此为中心」是钻取，2026-11-07 裁定留在同一张图里
    // ⇒ 图上自己重新取数，`open` 一次都不该被调用（否则就是开一条新 tab，正是被否掉的那个行为）。
    const 收到: Array<{ title: string; path: string; 选项?: unknown }> = []
    const 取数: string[] = []
    const host = mount(() => (
      <CaseView
        path="case://p-1/graph/e-%E5%BC%A0"
        api={{
          ...api,
          graph: async (_projectId, id) => {
            取数.push(id)
            return {
              kind: "ok",
              value: {
                节点: [
                  { id: "e-张", type: "人", value: "张三", trust_state: "自动抽取", 中心: true, 跳数: 0, 关联数: 1, 度数: 1 },
                  { id: "e-李", type: "人", value: "李四", trust_state: "自动抽取", 中心: false, 跳数: 1, 关联数: 1, 度数: 1 },
                ],
                边: [{ id: "r-1", from: "e-张", to: "e-李", type: "通话", times: 1, amount: null, trust_state: "自动抽取", 明细数: 1 }],
                缺口: [],
              },
            }
          },
        }}
        open={(输入, 选项) => 收到.push({ ...输入, 选项 })}
      />
    ))
    await 等(() => host.querySelectorAll("[data-slot='graph-node']").length === 2)
    // SVG 的 `<g>` 在 happy-dom 里没有 `.click()`，走真实事件派发（同 `graph.test.tsx`）。
    host.querySelector<SVGGElement>("[data-slot='graph-node'][data-node-id='e-李']")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    )
    // 点节点只开检视面板，不直接跳档案（改版后的交互：hover 聚焦、点选钉住、面板里再动）。
    expect(收到).toEqual([])
    host.querySelector<HTMLElement>("[data-slot='graph-panel-open']")!.click()
    expect(收到).toEqual([
      { title: "李四 · 人", path: "case://p-1/entity/e-%E6%9D%8E", 选项: { 另一栏: true } },
    ])

    host.querySelector<HTMLElement>("[data-slot='graph-panel-focus']")!.click()
    // 原地换中心 ⇒ 图自己按新 id 再取一次数，`open` 一条都不多
    await 等(() => 取数.length === 2)
    expect(取数).toEqual(["e-张", "e-李"])
    expect(收到).toHaveLength(1)
  })

  test("提醒路径 ⇒ 渲染提醒清单（注入的提醒 api）", async () => {
    const 提醒api: CaseAlertsApi = {
      list: async () => ({
        kind: "ok",
        value: [
          {
            id: "al-1",
            rule_id: "资金对称",
            标题: "张三 短期资金进出高度对称",
            内容: "出 2 笔、入 2 笔",
            事实: null,
            created_at: 1,
            read_at: null,
            handled_at: null,
          },
        ],
      }),
      refresh: async () => ({ kind: "ok", value: { 新建: 0, 提醒: [] } }),
      markRead: async () => ({ kind: "ok", value: { 已读: 1 } }),
    }
    const host = mount(() => <CaseView path="case://p-1/alerts/all" api={api} 提醒api={提醒api} />)
    await 等(() => host.querySelectorAll("[data-slot='alert-row']").length === 1)
    expect(host.textContent).toContain("张三 短期资金进出高度对称")
  })

  test("模板路径 ⇒ 渲染卡片模板列表（api 可注入，页面里不建真客户端）", async () => {
    const 模板api: CaseTemplateApi = {
      list: async () => ({
        kind: "ok",
        value: [
          { id: "用户:1", name: "通话模板", event_type: "通话", slots: {}, required: ["谁"], version: 1, verified_at: null, hit_count: 0, disabled_at: null },
        ],
      }),
      vocab: async () => ({ kind: "error", message: "本用例不取词表" }),
      create: async () => ({ kind: "error", message: "未用" }),
      update: async () => ({ kind: "error", message: "未用" }),
      disable: async () => ({ kind: "error", message: "未用" }),
      restore: async () => ({ kind: "error", message: "未用" }),
      preview: async () => ({ kind: "error", message: "未用" }),
      verify: async () => ({ kind: "error", message: "未用" }),
    }
    const host = mount(() => <CaseView path="case://p-1/templates/all" api={api} 模板api={模板api} />)
    await 等(() => host.querySelectorAll("[data-slot='card-templates-title']").length === 1)
    expect(host.querySelector("[data-slot='card-templates-title']")!.textContent).toContain("卡片模板")
  })

  test("冲突路径 ⇒ 不提供 CaseDetailApi 也能渲染冲突清单（FR-045/FR-027）", async () => {
    const host = mount(() => (
      <CaseView path="case://p-1/conflicts/all" 读文件={async () => ({ type: "text", content: 冲突测试文件 })} />
    ))
    await 等(() => host.querySelectorAll("[data-slot='case-conflict-item']").length === 1)
    expect(document.body.contains(host)).toBe(true)
    expect(host.querySelector("[data-slot='case-view-not-wired']") === null).toBe(true)
    expect(host.querySelector("[data-component='conflicts']") !== null).toBe(true)
    expect(host.textContent).toContain("本次写的")
    expect(host.querySelector("[data-slot='case-conflict-item']")!.getAttribute("data-conflict-id")).toBe(
      "cf-0000000000000001",
    )
  })

  test("冲突路径 ⇒ 注入的 去会话 透传到按钮出口（无 api 分支；FR-027 修复轮 1）", async () => {
    const 收到: Array<{ 文本: string; sessionId: string | null | undefined }> = []
    const host = mount(() => (
      <CaseView
        path="case://p-1/conflicts/all"
        读文件={async () => ({ type: "text", content: 冲突测试文件 })}
        去会话={(文本, sessionId) => 收到.push({ 文本, sessionId })}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-conflict-go-session']") !== null)
    expect(host.querySelector("[data-slot='case-view-not-wired']") === null).toBe(true)
    host.querySelector<HTMLButtonElement>("[data-slot='case-conflict-go-session']")!.click()
    expect(收到).toEqual([
      {
        文本: "冲突 cf-0000000000000001：请回复选择（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突）",
        sessionId: null,
      },
    ])
  })

  test("冲突路径 ⇒ 不调用 CaseDetailApi，也不调用提醒 API（与提醒页独立；FR-045/FR-048）", async () => {
    let 详情调用 = 0
    let 提醒调用 = 0
    const 计次详情api: CaseDetailApi = {
      profile: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      materialFacts: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      timeline: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      money: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      graph: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      review: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      trust: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
      confirmFieldAlias: async () => {
        详情调用 += 1
        return { kind: "error", message: "不该调用" }
      },
    }
    const 提醒api: CaseAlertsApi = {
      list: async () => {
        提醒调用 += 1
        return { kind: "ok", value: [] }
      },
      refresh: async () => {
        提醒调用 += 1
        return { kind: "ok", value: { 新建: 0, 提醒: [] } }
      },
      markRead: async () => {
        提醒调用 += 1
        return { kind: "ok", value: { 已读: 0 } }
      },
    }
    const host = mount(() => (
      <CaseView
        path="case://p-1/conflicts/all"
        api={计次详情api}
        提醒api={提醒api}
        读文件={async () => ({ type: "text", content: JSON.stringify({ version: 1, project: "case-001", records: [] }) })}
      />
    ))
    await 等(() => host.querySelector("[data-slot='case-conflicts-empty']") !== null)
    expect(document.body.contains(host)).toBe(true)
    expect(详情调用).toBe(0)
    expect(提醒调用).toBe(0)
    expect(host.querySelectorAll("[data-slot='alert-row']").length).toBe(0)
  })
})
