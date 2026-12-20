/**
 * 中栏（T008 / C-UI-2 / C-UI-5 / C-UI-9 / FR-036..045）：顶部、搜索、用量卡与琥珀警告、
 * 统计、分组卡片、空状态三部分、示例「用这个」只预填不落盘、读取失败 ≠ 0 条。
 *
 * 断言纪律：存在性布尔比较（`#013-12`）；文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）。
 */

import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { MemoryEntryCard, MemoryOverview, MemoryUsage } from "./memory-api"
import {
  PersonalMemoryCenter,
  type MemoryCenterSaveContext,
  type PersonalMemoryCenterProps,
} from "./memory-center"
import type { MemoryFormValues } from "./memory-form"

function 挂(props: PersonalMemoryCenterProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <PersonalMemoryCenter {...props} />, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const 取 = <T extends HTMLElement = HTMLElement>(host: HTMLElement, slot: string) =>
  host.querySelector<T>(`[data-slot="${slot}"]`)

const 用量: MemoryUsage = {
  rulesChars: 1200,
  rulesCount: 12,
  rulesBudgetChars: 1500,
  rulesBudgetCount: 30,
  truncatedCount: 2,
  scopeDistribution: { global: 9, scenario: 4, project: 2 },
}

const 概览 = (overrides: Partial<MemoryOverview> = {}): MemoryOverview => ({
  state: "ok",
  usage: 用量,
  pendingCount: 7,
  deferredCount: 1,
  conflictOpenCount: 3,
  duplicateTitleCount: 4,
  overdueReviewCount: 5,
  firstRememberExplained: false,
  searchBudget: { limit: 6000 },
  ...overrides,
})

const 空概览 = (): MemoryOverview => ({
  state: "empty",
  usage: {
    rulesChars: 0,
    rulesCount: 0,
    rulesBudgetChars: 1500,
    rulesBudgetCount: 30,
    truncatedCount: 0,
    scopeDistribution: { global: 0, scenario: 0, project: 0 },
  },
  pendingCount: 0,
  deferredCount: 0,
  conflictOpenCount: 0,
  duplicateTitleCount: 0,
  overdueReviewCount: 0,
  firstRememberExplained: false,
  searchBudget: { limit: 6000 },
})

const 条目 = (overrides: Partial<MemoryEntryCard> = {}): MemoryEntryCard => ({
  id: "pm_center0001",
  kind: "iron_rule",
  kindLabel: "铁律",
  scope: "global",
  status: "active",
  title: "数字必须标注来源",
  excerpt: "引用金额时写明来源文件与页码。",
  updatedAt: "2026-12-20T10:00:00.000Z",
  reviewAt: null,
  overdue: false,
  sourceType: "conversation",
  sourceLabel: "来自会话『周例会记录』· 2026-12-20",
  usageCount: 3,
  loaded: true,
  supersedes: null,
  supersededBy: null,
  ...overrides,
})

describe("PersonalMemoryCenter 顶部与搜索", () => {
  test("标题、胶囊、新增/导出按钮、搜索占位；点新增打开空白表单并回调 onAdd", () => {
    let 新增 = 0
    let 导出 = 0
    const { host, dispose } = 挂({
      overview: 概览(),
      entries: [条目()],
      onAdd: () => (新增 += 1),
      onExport: () => (导出 += 1),
    })
    expect(取(host, "memory-center-title")?.textContent?.trim()).toBe("我的记忆")
    expect(取(host, "memory-center-privacy-pill")?.textContent?.trim()).toBe("仅自己可见 · 跨项目")
    expect(取<HTMLInputElement>(host, "memory-center-search")?.getAttribute("placeholder")).toBe(
      "搜索记忆（标题 / 内容 / 标签）",
    )

    const 新增按钮 = 取<HTMLButtonElement>(host, "memory-center-add")!
    expect(新增按钮.textContent?.trim()).toBe("＋ 新增记忆")
    expect(取(host, "memory-form") === null).toBe(true)
    新增按钮.click()
    expect(新增).toBe(1)
    expect(取(host, "memory-form") === null).toBe(false)
    expect(取(host, "memory-form-title-heading")?.textContent?.trim()).toBe("新增记忆")
    expect(取<HTMLInputElement>(host, "memory-form-title")?.value).toBe("")

    const 导出按钮 = 取<HTMLButtonElement>(host, "memory-center-export")!
    expect(导出按钮.textContent?.trim()).toBe("导出")
    导出按钮.click()
    expect(导出).toBe(1)
    dispose()
  })

  test("搜索受控：按键回传 onSearchChange；按关键词过滤条目；无匹配给提示不落空状态", () => {
    const 变更: string[] = []
    const 甲 = 条目({ id: "pm_a", title: "数字必须标注来源", kind: "iron_rule", kindLabel: "铁律" })
    const 乙 = 条目({
      id: "pm_b",
      title: "金额统一折算为万元",
      excerpt: "涉及金额统一折算为万元。",
      kind: "preference",
      kindLabel: "我的偏好",
    })
    const { host, dispose } = 挂({
      overview: 概览(),
      entries: [甲, 乙],
      search: "万元",
      onSearchChange: (v) => 变更.push(v),
    })
    const 搜索框 = 取<HTMLInputElement>(host, "memory-center-search")!
    expect(搜索框.value).toBe("万元")
    const 卡片 = [...host.querySelectorAll<HTMLElement>('[data-slot="memory-card"]')]
    expect(卡片.length).toBe(1)
    expect(卡片[0]?.querySelector('[data-slot="memory-card-title"]')?.textContent?.trim()).toBe("金额统一折算为万元")
    搜索框.value = "来源"
    搜索框.dispatchEvent(new Event("input", { bubbles: true }))
    expect(变更).toEqual(["来源"])
    dispose()

    const 无 = 挂({ overview: 概览(), entries: [甲, 乙], search: "不存在的词" })
    expect(无.host.querySelectorAll('[data-slot="memory-card"]').length).toBe(0)
    expect(取(无.host, "memory-center-no-match")?.textContent?.trim()).toBe("没有找到匹配的记忆")
    expect(取(无.host, "memory-center-empty") === null).toBe(true)
    expect(取(无.host, "memory-center-positioning") === null).toBe(true)
    无.dispose()
  })
})

describe("PersonalMemoryCenter 用量卡、琥珀警告与统计", () => {
  test("用量行逐字、进度条 aria/宽度、接近上限提示、未加载条数与统计逐字", () => {
    const { host, dispose } = 挂({ overview: 概览(), entries: [条目()] })
    expect(取(host, "memory-center-usage-title")?.textContent?.trim()).toBe(
      "常驻规则用量（每次对话都会注入）",
    )
    expect(取(host, "memory-center-usage-line")?.textContent?.trim()).toBe("1200 / 1500 字 · 12 / 30 条")

    const 进度 = 取(host, "memory-center-usage-progress")!
    expect(进度 === null).toBe(false)
    expect(进度.getAttribute("role")).toBe("progressbar")
    expect(进度.getAttribute("aria-valuemin")).toBe("0")
    expect(进度.getAttribute("aria-valuenow")).toBe("1200")
    expect(进度.getAttribute("aria-valuemax")).toBe("1500")
    expect(取(host, "memory-center-usage-fill")?.style.width).toBe("80%")

    const 警告 = 取(host, "memory-center-usage-warning")!
    expect(警告 === null).toBe(false)
    expect(警告.textContent?.trim()).toBe(
      "接近上限：还剩 300 字。建议合并 4 条相近的偏好，或把常用经验降级为按需检索",
    )
    expect(警告.className.includes("--v2-brand-gold")).toBe(true)

    expect(取(host, "memory-center-truncated")?.textContent?.trim()).toBe("有 2 条未加载")

    expect(取(host, "memory-center-stat-pending")?.textContent?.trim()).toBe("待确认 7")
    // 控制器 Ruling：重复 / 冲突数 = duplicateTitleCount(4) + conflictOpenCount(3)
    expect(取(host, "memory-center-stat-conflict")?.textContent?.trim()).toBe("重复 / 冲突 7")
    expect(取(host, "memory-center-stat-overdue")?.textContent?.trim()).toBe("超期未复核 5")
    expect(取(host, "memory-center-stat-scope")?.textContent?.trim()).toBe(
      "作用域分布：全局 9 · 场景 4 · 项目 2",
    )
    dispose()
  })

  test("超出上限：显示已达上限警告、进度封顶 100%、未加载 N 条；未超限且无截断时无警告/无未加载行", () => {
    const 超 = 挂({
      overview: 概览({
        usage: {
          ...用量,
          rulesChars: 1600,
          rulesCount: 31,
          truncatedCount: 3,
        },
      }),
      entries: [条目()],
    })
    // 超预算时 aria-valuenow 封顶到 max，避免 now > max 的非法无障碍状态
    expect(取(超.host, "memory-center-usage-progress")?.getAttribute("aria-valuenow")).toBe("1500")
    expect(取(超.host, "memory-center-usage-progress")?.getAttribute("aria-valuemax")).toBe("1500")
    expect(取(超.host, "memory-center-usage-fill")?.style.width).toBe("100%")
    expect(取(超.host, "memory-center-usage-warning")?.textContent?.trim()).toBe(
      "已达上限：超出 100 字。建议合并相近的偏好，或把常用经验降级为按需检索",
    )
    expect(取(超.host, "memory-center-truncated")?.textContent?.trim()).toBe("有 3 条未加载")
    超.dispose()

    const 正常 = 挂({
      overview: 概览({
        usage: {
          rulesChars: 420,
          rulesCount: 4,
          rulesBudgetChars: 1500,
          rulesBudgetCount: 30,
          truncatedCount: 0,
          scopeDistribution: { global: 9, scenario: 4, project: 2 },
        },
        duplicateTitleCount: 4,
      }),
      entries: [条目()],
    })
    expect(取(正常.host, "memory-center-usage-line")?.textContent?.trim()).toBe("420 / 1500 字 · 4 / 30 条")
    expect(取(正常.host, "memory-center-usage-warning") === null).toBe(true)
    expect(取(正常.host, "memory-center-truncated") === null).toBe(true)
    正常.dispose()
  })

  test("仅条数超预算：显示按条数的已达上限警告，不落成字数剩余/负数", () => {
    const { host, dispose } = 挂({
      overview: 概览({
        usage: { ...用量, rulesChars: 1200, rulesCount: 31, rulesBudgetCount: 30 },
      }),
      entries: [条目()],
    })
    expect(取(host, "memory-center-usage-warning")?.textContent?.trim()).toBe(
      "已达上限：超出 1 条。建议合并相近的偏好，或把常用经验降级为按需检索",
    )
    dispose()
  })

  test("重复 / 冲突数取两项之和；合并提示仍用重复标题数", () => {
    const { host, dispose } = 挂({
      overview: 概览({ conflictOpenCount: 2, duplicateTitleCount: 5 }),
      entries: [条目()],
    })
    expect(取(host, "memory-center-stat-conflict")?.textContent?.trim()).toBe("重复 / 冲突 7")
    expect(取(host, "memory-center-usage-warning")?.textContent?.trim()).toBe(
      "接近上限：还剩 300 字。建议合并 5 条相近的偏好，或把常用经验降级为按需检索",
    )
    dispose()
  })
})

describe("PersonalMemoryCenter 分组与卡片", () => {
  test("按规矩类/资料类分组、标题带条数、提示逐字，卡片操作回调带整条", () => {
    const 调用: string[] = []
    const 铁律 = 条目({ id: "pm_r1", title: "铁律标题", kind: "iron_rule", kindLabel: "铁律" })
    const 偏好 = 条目({ id: "pm_r2", title: "偏好标题", kind: "preference", kindLabel: "我的偏好" })
    const 经验 = 条目({
      id: "pm_l1",
      title: "经验标题",
      kind: "experience",
      kindLabel: "经验",
      scope: "project:p-9",
      overdue: true,
      loaded: false,
    })
    const { host, dispose } = 挂({
      overview: 概览(),
      entries: [铁律, 偏好, 经验],
      onEdit: (e) => 调用.push(`edit:${e.id}`),
      onDisable: (e) => 调用.push(`disable:${e.id}`),
      onEnable: (e) => 调用.push(`enable:${e.id}`),
      onCorrect: (e) => 调用.push(`correct:${e.id}`),
      onDelete: (e) => 调用.push(`delete:${e.id}`),
      onRescope: (e) => 调用.push(`rescope:${e.id}`),
    })

    expect(取(host, "memory-center-section-rules-title")?.textContent?.trim()).toBe("规矩类 · 常驻 2")
    expect(取(host, "memory-center-section-rules-hint")?.textContent?.trim()).toBe(
      "每次对话都注入：全局 + 当前场景 + 本项目",
    )
    expect(取(host, "memory-center-section-library-title")?.textContent?.trim()).toBe(
      "资料类 · 按需检索 1",
    )
    expect(取(host, "memory-center-section-library-hint")?.textContent?.trim()).toBe(
      "不常驻，AI 需要时按需检索取用",
    )

    const 规矩区 = 取(host, "memory-center-section-rules")!
    const 资料区 = 取(host, "memory-center-section-library")!
    expect(
      [...规矩区.querySelectorAll('[data-slot="memory-card-title"]')].map((n) => n.textContent?.trim()),
    ).toEqual(["铁律标题", "偏好标题"])
    expect(
      [...资料区.querySelectorAll('[data-slot="memory-card-title"]')].map((n) => n.textContent?.trim()),
    ).toEqual(["经验标题"])

    // 卡片标记来自 payload
    expect(资料区.querySelector('[data-slot="memory-card-overdue"]')?.textContent?.trim()).toBe("已超期")
    expect(资料区.querySelector('[data-slot="memory-card-unloaded"]')?.textContent?.trim()).toBe("未加载")

    // 操作回调带整条 entry
    规矩区.querySelector<HTMLButtonElement>('[data-slot="memory-card-menu-toggle"]')!.click()
    const 项 = [
      ...规矩区.querySelectorAll<HTMLButtonElement>('[data-slot="memory-card-action"]'),
    ]
    项.find((b) => b.textContent?.trim() === "编辑")!.click()
    expect(调用).toEqual(["edit:pm_r1"])
    dispose()
  })

  test("highlightedEntryId 只给匹配条目加 data-highlighted=true，且不把内部 id 渲染进文本", () => {
    const 铁律 = 条目({ id: "pm_r1", title: "铁律标题", kind: "iron_rule", kindLabel: "铁律" })
    const 经验 = 条目({
      id: "pm_l1",
      title: "经验标题",
      kind: "experience",
      kindLabel: "经验",
    })
    const { host, dispose } = 挂({
      overview: 概览(),
      entries: [铁律, 经验],
      highlightedEntryId: "pm_l1",
    })
    const 卡们 = [...host.querySelectorAll<HTMLElement>('[data-slot="memory-card"]')]
    expect(卡们.length).toBe(2)
    const 高亮 = 卡们.filter((卡) => 卡.getAttribute("data-highlighted") === "true")
    expect(高亮.length).toBe(1)
    expect(高亮[0]!.querySelector('[data-slot="memory-card-title"]')?.textContent?.trim()).toBe("经验标题")
    expect((host.textContent ?? "").includes("pm_l1")).toBe(false)
    dispose()
  })
})

describe("PersonalMemoryCenter 空状态（C-UI-5）", () => {
  test("三部分齐全：定位语、引导语、3 条示例；三条隐私承诺逐字", () => {
    const { host, dispose } = 挂({ overview: 空概览(), entries: [] })
    const 空 = 取(host, "memory-center-empty")
    expect(空 === null).toBe(false)
    expect(取(host, "memory-center-positioning")?.textContent?.trim()).toBe(
      "项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走",
    )
    expect(取(host, "memory-center-guidance")?.textContent?.trim()).toBe(
      "在任意项目里对 AI 说『记住：……』，或点下面的示例，或点『＋ 新增记忆』",
    )
    expect(取(host, "memory-center-examples-note")?.textContent?.trim()).toBe(
      "示例内置、不含任何用户数据；点「用这个」打开预填好的新建表单，本人保存后才生效，不会自动写入。",
    )

    const 示例 = [...host.querySelectorAll<HTMLElement>('[data-slot="memory-center-example"]')]
    expect(示例.map((n) => n.getAttribute("data-example"))).toEqual(["conclusion", "source", "amount"])
    expect(
      示例.map((n) => n.querySelector('[data-slot="memory-center-example-title"]')?.textContent?.trim()),
    ).toEqual([
      "结论先行：先给结果，再给依据",
      "数字和结论必须标注来源文件和页码",
      "金额统一折算为万元、保留两位小数",
    ])
    expect(
      示例.map((n) => n.querySelector('[data-slot="memory-center-example-body"]')?.textContent?.trim()),
    ).toEqual([
      "先给结果和依据，再给细节。",
      "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处，宁可不写。",
      "涉及金额时统一折算为万元，并保留两位小数。",
    ])
    for (const 卡 of 示例) {
      expect(卡.querySelector('[data-slot="memory-center-example-use"]')?.textContent?.trim()).toBe("用这个")
      expect(卡.querySelector('[data-slot="memory-center-example-skip"]')?.textContent?.trim()).toBe("不用")
    }

    expect(取(host, "memory-center-privacy-title")?.textContent?.trim()).toBe("三条隐私承诺")
    const 隐私 = [...host.querySelectorAll<HTMLElement>('[data-slot="memory-center-privacy-line"]')]
    expect(隐私.map((n) => n.textContent?.trim())).toEqual([
      "仅本人可见（管理员默认只看元数据）",
      "案件事实、证据、业务数据永不进入",
      "随时可导出、停用、删除，彻底删除会清空文件、索引与检索缓存",
    ])
    dispose()
  })

  test("点示例「用这个」只预填表单并回调 onPrefillExample，绝不调用 onSave；保存由本人点击触发", () => {
    const 保存: Array<{ values: MemoryFormValues; context: MemoryCenterSaveContext }> = []
    const 预填: unknown[] = []
    const { host, dispose } = 挂({
      overview: 空概览(),
      entries: [],
      onSave: (values, context) => 保存.push({ values, context }),
      onPrefillExample: (prefill) => 预填.push(prefill),
    })
    expect(取(host, "memory-form") === null).toBe(true)

    const 来源示例 = host.querySelector<HTMLElement>('[data-slot="memory-center-example"][data-example="source"]')!
    来源示例.querySelector<HTMLButtonElement>('[data-slot="memory-center-example-use"]')!.click()

    // 只预填，不落盘
    expect(保存).toHaveLength(0)
    expect(预填).toEqual([
      {
        exampleKey: "source",
        kind: "iron_rule",
        title: "数字和结论必须标注来源文件和页码",
        body: "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处，宁可不写。",
      },
    ])
    const 表单 = 取(host, "memory-form")
    expect(表单 === null).toBe(false)
    expect(取(host, "memory-form-title-heading")?.textContent?.trim()).toBe("新增记忆")
    expect(取<HTMLInputElement>(host, "memory-form-title")?.value).toBe(
      "数字和结论必须标注来源文件和页码",
    )
    expect(取<HTMLTextAreaElement>(host, "memory-form-body")?.value).toBe(
      "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处，宁可不写。",
    )
    expect(
      host
        .querySelector('[data-slot="memory-form-kind"][data-kind="iron_rule"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true")
    expect(保存).toHaveLength(0)

    // 本人点保存才回调 onSave（带示例上下文）
    取<HTMLButtonElement>(host, "memory-form-submit")!.click()
    expect(保存).toHaveLength(1)
    expect(保存[0]?.values).toEqual({
      kind: "iron_rule",
      scope: "global",
      title: "数字和结论必须标注来源文件和页码",
      body: "引用任何金额、数量、结论，都必须写明来源文件和页码；没有出处，宁可不写。",
      reviewAt: null,
    })
    expect(保存[0]?.context).toEqual({ mode: "add", entryId: null, exampleKey: "source" })
    dispose()
  })

  test("点示例「不用」只隐藏该示例卡片，不打开表单、不回调 onSave", () => {
    const 保存: unknown[] = []
    const 跳过: string[] = []
    const { host, dispose } = 挂({
      overview: 空概览(),
      entries: [],
      onSave: (values, context) => 保存.push({ values, context }),
      onSkipExample: (key) => 跳过.push(key),
    })
    const 第一张 = host.querySelector<HTMLElement>('[data-slot="memory-center-example"][data-example="conclusion"]')!
    第一张.querySelector<HTMLButtonElement>('[data-slot="memory-center-example-skip"]')!.click()

    expect(
      host.querySelector('[data-slot="memory-center-example"][data-example="conclusion"]') === null,
    ).toBe(true)
    expect(host.querySelectorAll('[data-slot="memory-center-example"]').length).toBe(2)
    expect(取(host, "memory-form") === null).toBe(true)
    expect(保存).toHaveLength(0)
    expect(跳过).toEqual(["conclusion"])
    dispose()
  })
})

describe("PersonalMemoryCenter 读取失败与加载态（C-UI-9）", () => {
  test("读取失败：显示「读取失败」，不显示空状态/0 条/用量/统计", () => {
    const { host, dispose } = 挂({
      loadState: "read_failed",
      overview: 空概览(),
      entries: [],
    })
    const 失败 = 取(host, "memory-center-read-failed")
    expect(失败 === null).toBe(false)
    expect(失败?.textContent?.trim()).toBe("读取失败")

    // 与「0 条 / 空记忆」区分：空状态三部分一律不出现
    expect(取(host, "memory-center-empty") === null).toBe(true)
    expect(取(host, "memory-center-positioning") === null).toBe(true)
    expect(取(host, "memory-center-guidance") === null).toBe(true)
    expect(host.querySelectorAll('[data-slot="memory-center-example"]').length).toBe(0)
    expect(取(host, "memory-center-usage") === null).toBe(true)
    expect(取(host, "memory-center-stats") === null).toBe(true)
    expect(取(host, "memory-center-usage-line") === null).toBe(true)
    expect(host.querySelectorAll('[data-slot="memory-card"]').length).toBe(0)
    // 不出现「0 / … 字」「0 / … 条」这类伪零值
    expect((host.textContent ?? "").includes("0 /")).toBe(false)
    expect((host.textContent ?? "").includes("0 条")).toBe(false)
    // 顶部仍在，可重试/新增
    expect(取(host, "memory-center-title")?.textContent?.trim()).toBe("我的记忆")
    dispose()
  })

  test("读取失败与正常空状态切换（同一断言口径对照）", () => {
    const 败 = 挂({ loadState: "read_failed", overview: 空概览(), entries: [] })
    expect(取(败.host, "memory-center-positioning") === null).toBe(true)
    败.dispose()

    const 空 = 挂({ loadState: "ok", overview: 空概览(), entries: [] })
    expect(取(空.host, "memory-center-positioning") === null).toBe(false)
    expect(取(空.host, "memory-center-read-failed") === null).toBe(true)
    空.dispose()
  })

  test("加载中显示「正在加载…」，不显示读取失败或空状态", () => {
    const { host, dispose } = 挂({ loadState: "loading" })
    expect(取(host, "memory-center-loading")?.textContent?.trim()).toBe("正在加载…")
    expect(取(host, "memory-center-read-failed") === null).toBe(true)
    expect(取(host, "memory-center-empty") === null).toBe(true)
    dispose()
  })
})

/**
 * 左栏「＋」唤起新增表单（027 T009b）。
 *
 * 左栏与中栏是两个组件：中栏自己的新增按钮在内部开表单；左栏那颗要让中栏开同一张新增表单，
 * 只能由父级递增 `addRequest` 通知中栏。初值不自动开表单（避免一进页面就弹表单）。
 */
describe("PersonalMemoryCenter 外部唤起新增（027 T009b）", () => {
  test("addRequest 初值不开表单；递增后打开新增表单（标题逐字「新增记忆」）", async () => {
    const [请求, set请求] = createSignal(0)
    const host = document.createElement("div")
    document.body.append(host)
    const dispose = render(
      () => (
        <>
          <button type="button" data-slot="外部新增" onClick={() => set请求((n) => n + 1)}>
            ＋
          </button>
          <PersonalMemoryCenter overview={概览()} entries={[条目()]} addRequest={请求()} />
        </>
      ),
      host,
    )

    expect(取(host, "memory-form") === null).toBe(true)

    host.querySelector<HTMLButtonElement>('[data-slot="外部新增"]')!.click()
    await Promise.resolve()

    expect(取(host, "memory-form") === null).toBe(false)
    expect(取(host, "memory-form-title-heading")?.textContent?.trim()).toBe("新增记忆")

    dispose()
    host.remove()
  })
})
