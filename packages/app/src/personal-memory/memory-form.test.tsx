/**
 * 新增 / 编辑 / 更正 / 改作用域表单（T008 / C-UI-6 / FR-040）。
 *
 * 断言纪律：存在性布尔比较（`#013-12`）；文案逐字（`#006-22`）；夹具避开默认值（`#005-47`）。
 */

import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { MemoryForm, type MemoryFormProps, type MemoryFormValues } from "./memory-form"

function 挂(props: MemoryFormProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <MemoryForm {...props} />, host)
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

function 输入(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

function 选择(el: HTMLSelectElement, value: string) {
  el.value = value
  el.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("MemoryForm 默认态与字段", () => {
  test("新增默认：标题/定位语/占位/取消，无更正说明", () => {
    let 取消 = 0
    const { host, dispose } = 挂({ onCancel: () => (取消 += 1) })
    expect(取(host, "memory-form-title-heading")?.textContent?.trim()).toBe("新增记忆")
    expect(取(host, "memory-form-positioning")?.textContent?.trim()).toBe(
      "项目知识库跟项目走 · 单位共享资产大家共用 · 我的记忆跟我走",
    )
    expect(取<HTMLInputElement>(host, "memory-form-title")?.getAttribute("placeholder")).toBe(
      "例：结论先行，先给结果再给依据",
    )
    expect(取<HTMLTextAreaElement>(host, "memory-form-body")?.getAttribute("placeholder")).toBe(
      "例：先给结论和依据，再给细节。",
    )
    expect(取(host, "memory-form-submit")?.textContent?.trim()).toBe("保存")
    expect(取(host, "memory-form-correct-note") === null).toBe(true)

    const 取消按钮 = 取<HTMLButtonElement>(host, "memory-form-cancel")!
    expect(取消按钮 === null).toBe(false)
    expect(取消按钮.textContent?.trim()).toBe("取消")
    取消按钮.click()
    expect(取消).toBe(1)
    dispose()
  })

  test("默认类别是我的偏好、默认作用域是全局（不做静默覆盖）", () => {
    const { host, dispose } = 挂({})
    const 选中 = host.querySelector<HTMLButtonElement>(
      '[data-slot="memory-form-kind"][aria-checked="true"]',
    )!
    expect(选中 === null).toBe(false)
    expect(选中.getAttribute("data-kind")).toBe("preference")
    expect(取<HTMLSelectElement>(host, "memory-form-scope")?.value).toBe("global")
    expect(取(host, "memory-form-scope")?.textContent).toBe("全局（所有项目）")
    dispose()
  })

  test("9 类选项按顺序列出，每类带标签与判定口诀", () => {
    const { host, dispose } = 挂({ initial: { kind: "knowledge", title: "口径", body: "正文" } })
    const 类 = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-form-kind"]')]
    expect(类.map((b) => b.getAttribute("data-kind"))).toEqual([
      "persona",
      "conduct",
      "iron_rule",
      "preference",
      "habit",
      "experience",
      "procedure",
      "knowledge",
      "method",
    ])
    expect(类.map((b) => b.querySelector('[data-slot="memory-form-kind-label"]')?.textContent?.trim())).toEqual([
      "人设",
      "行为准则",
      "铁律",
      "我的偏好",
      "习惯",
      "经验",
      "做事流程",
      "知识",
      "方法",
    ])
    expect(类.map((b) => b.querySelector('[data-slot="memory-form-kind-mnemonic"]')?.textContent?.trim())).toEqual([
      "对 AI 角色、称呼、口吻的设定",
      "默认做法，可按场景或用户指令放宽",
      "任何情况都不可违反的红线",
      "对回答 / 成果的具体喜好（含文风、详略、是否用表格）",
      "AI 观察到的重复行为，确认后才生效",
      "第一人称、带条件的教训或判断",
      "有固定顺序、可照着执行的步骤",
      "客观口径、规范、概念，不带个人经历",
      "需要判断和变通的研判思路 / 套路",
    ])
    dispose()
  })

  test("点击类别切换选中态并回调；知识与方法显示指针提示，其余隐藏", () => {
    const 变更: string[] = []
    const { host, dispose } = 挂({
      initial: { kind: "persona", title: "标题", body: "正文" },
      onKindChange: (k) => 变更.push(k),
    })
    expect(取(host, "memory-form-pointer-hint") === null).toBe(true)

    const 点 = (kind: string) =>
      host.querySelector<HTMLButtonElement>(`[data-slot="memory-form-kind"][data-kind="${kind}"]`)!.click()

    点("knowledge")
    expect(
      host.querySelector('[data-slot="memory-form-kind"][data-kind="knowledge"]')?.getAttribute("aria-checked"),
    ).toBe("true")
    expect(
      host.querySelector('[data-slot="memory-form-kind"][data-kind="persona"]')?.getAttribute("aria-checked"),
    ).toBe("false")
    const 提示 = 取(host, "memory-form-pointer-hint")
    expect(提示 === null).toBe(false)
    expect(提示?.textContent?.trim()).toBe("规范或模板只留平台 / 项目内已有内容的指针，不复述正文")

    点("method")
    expect(取(host, "memory-form-pointer-hint")?.textContent?.trim()).toBe(
      "规范或模板只留平台 / 项目内已有内容的指针，不复述正文",
    )

    点("preference")
    expect(取(host, "memory-form-pointer-hint") === null).toBe(true)
    expect(变更).toEqual(["knowledge", "method", "preference"])
    dispose()
  })

  test("新增记忆：类别选择区与信息编辑区是两个独立分区，编辑区标题随所选类别变化", () => {
    const { host, dispose } = 挂({
      initial: { kind: "preference", title: "标题", body: "正文" },
    })
    const 类别区 = 取(host, "memory-form-kind-section")
    const 编辑区 = 取(host, "memory-form-edit-section")
    expect(类别区 === null).toBe(false)
    expect(编辑区 === null).toBe(false)
    expect(类别区!.contains(编辑区!)).toBe(false)
    expect(编辑区!.contains(类别区!)).toBe(false)
    expect(取(host, "memory-form-kind-heading")?.textContent?.trim()).toBe("选择类别")
    expect(取(host, "memory-form-kind-hint")?.textContent?.trim()).toBe(
      "先选一个最贴近的类别，下面的填写提示和字数上限会跟着切换。",
    )
    expect(取(host, "memory-form-edit-heading")?.textContent?.trim()).toBe("填写「我的偏好」")
    expect(取(host, "memory-form-edit-subtitle")?.textContent?.trim()).toContain(
      "对回答 / 成果的具体喜好",
    )

    // 类别按钮只在类别区；标题/正文/作用域只在编辑区。
    expect(类别区!.querySelector('[data-slot="memory-form-kind"][data-kind="iron_rule"]') !== null).toBe(true)
    expect(编辑区!.querySelector('[data-slot="memory-form-kind"]') === null).toBe(true)
    expect(编辑区!.querySelector('[data-slot="memory-form-title"]') !== null).toBe(true)
    expect(编辑区!.querySelector('[data-slot="memory-form-body"]') !== null).toBe(true)
    expect(编辑区!.querySelector('[data-slot="memory-form-scope"]') !== null).toBe(true)

    // 点击另一个类别 ⇒ 编辑区标题与说明跟着切换到「铁律」。
    类别区!.querySelector<HTMLButtonElement>('[data-slot="memory-form-kind"][data-kind="iron_rule"]')!.click()
    expect(取(host, "memory-form-edit-heading")?.textContent?.trim()).toBe("填写「铁律」")
    expect(取(host, "memory-form-edit-subtitle")?.textContent?.trim()).toContain("任何情况都不可违反的红线")
    dispose()
  })

  test("改作用域模式：不显示类别选择区，只显示编辑区", () => {
    const { host, dispose } = 挂({
      mode: "rescope",
      initial: { kind: "experience", scope: "project:p-9", title: "教训", body: "正文" },
      scopeOptions: [
        { value: "global", label: "全局（所有项目）" },
        { value: "project:p-9", label: "当前项目" },
      ],
    })
    expect(取(host, "memory-form-kind-section") === null).toBe(true)
    expect(取(host, "memory-form-edit-section") === null).toBe(false)
    expect(取(host, "memory-form-edit-heading")?.textContent?.trim()).toBe("调整作用域")
    dispose()
  })
})

describe("MemoryForm 长度限制与禁用态", () => {
  test("标题/正文超限：显示提示与计数、禁用保存；切换类别后上限变化", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      initial: { kind: "preference", scope: "global", title: "一二三", body: "正文" },
      onSubmit: (v) => 提交.push(v),
    })
    expect(取(host, "memory-form-title-count")?.textContent?.trim()).toBe("3 / 30 字")
    expect(取(host, "memory-form-body-count")?.textContent?.trim()).toBe("2 / 150 字")

    const 标题 = 取<HTMLInputElement>(host, "memory-form-title")!
    输入(标题, "字".repeat(31))
    expect(取(host, "memory-form-title-count")?.textContent?.trim()).toBe("31 / 30 字")
    expect(取(host, "memory-form-title-too-long")?.textContent?.trim()).toBe("标题过长：最多 30 字")
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(true)

    // 切到知识（50 / 2000）后同一内容合法
    host.querySelector<HTMLButtonElement>('[data-slot="memory-form-kind"][data-kind="knowledge"]')!.click()
    expect(取(host, "memory-form-title-too-long") === null).toBe(true)
    expect(取(host, "memory-form-title-count")?.textContent?.trim()).toBe("31 / 50 字")
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(false)

    // 正文超限（偏好 150）
    host.querySelector<HTMLButtonElement>('[data-slot="memory-form-kind"][data-kind="preference"]')!.click()
    输入(取<HTMLInputElement>(host, "memory-form-title")!, "正常标题")
    输入(取<HTMLTextAreaElement>(host, "memory-form-body")!, "文".repeat(151))
    expect(取(host, "memory-form-body-count")?.textContent?.trim()).toBe("151 / 150 字")
    expect(取(host, "memory-form-body-too-long")?.textContent?.trim()).toBe("内容超出上限请拆条：最多 150 字")
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(true)

    // 禁用态下即使派发 submit 也不回调
    取<HTMLFormElement>(host, "memory-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    expect(提交).toHaveLength(0)
    dispose()
  })

  test("标题或正文为空白、或 busy 时禁用保存", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      initial: { kind: "knowledge", title: "   ", body: "正文" },
      onSubmit: (v) => 提交.push(v),
    })
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(true)

    输入(取<HTMLInputElement>(host, "memory-form-title")!, "有标题")
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(false)

    输入(取<HTMLTextAreaElement>(host, "memory-form-body")!, " \n ")
    expect(取<HTMLButtonElement>(host, "memory-form-submit")?.disabled).toBe(true)
    dispose()

    const 忙 = 挂({
      initial: { kind: "knowledge", title: "有标题", body: "有正文" },
      busy: true,
    })
    expect(取<HTMLButtonElement>(忙.host, "memory-form-submit")?.disabled).toBe(true)
    expect(取<HTMLButtonElement>(忙.host, "memory-form-submit")?.textContent?.trim()).toBe("保存")
    忙.dispose()
  })
})

describe("MemoryForm 提交与模式", () => {
  test("提交回传完整取值（复核日期归一为 UTC 时间戳、为空转 null），且只回调一次", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      initial: {
        kind: "knowledge",
        scope: "project:p-9",
        title: "参考文件",
        body: "见平台知识库对应规范。",
        reviewAt: "2026-12-25",
      },
      onSubmit: (v) => 提交.push(v),
    })
    expect(取<HTMLInputElement>(host, "memory-form-review-at")?.value).toBe("2026-12-25")
    取<HTMLButtonElement>(host, "memory-form-submit")!.click()
    expect(提交).toEqual([
      {
        kind: "knowledge",
        scope: "project:p-9",
        title: "参考文件",
        body: "见平台知识库对应规范。",
        reviewAt: "2026-12-25T00:00:00Z",
      },
    ])
    dispose()

    const 空复核: MemoryFormValues[] = []
    const 二 = 挂({
      initial: { kind: "method", title: "研判方法", body: "先看资金再看话单。" },
      onSubmit: (v) => 空复核.push(v),
    })
    取<HTMLButtonElement>(二.host, "memory-form-submit")!.click()
    expect(空复核).toEqual([
      {
        kind: "method",
        scope: "global",
        title: "研判方法",
        body: "先看资金再看话单。",
        reviewAt: null,
      },
    ])
    二.dispose()
  })

  test("已有完整 UTC 时间戳初始值：日期框显示前 10 位，未改直接提交仍为原 UTC 时间戳", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      initial: {
        kind: "experience",
        scope: "global",
        title: "教训",
        body: "正文",
        reviewAt: "2027-01-01T08:30:00Z",
      },
      onSubmit: (v) => 提交.push(v),
    })
    expect(取<HTMLInputElement>(host, "memory-form-review-at")?.value).toBe("2027-01-01")
    取<HTMLButtonElement>(host, "memory-form-submit")!.click()
    expect(提交).toEqual([
      {
        kind: "experience",
        scope: "global",
        title: "教训",
        body: "正文",
        reviewAt: "2027-01-01T08:30:00Z",
      },
    ])
    dispose()
  })

  test("改动复核日期生成 UTC 时间戳，清空转 null", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      initial: {
        kind: "experience",
        scope: "global",
        title: "教训",
        body: "正文",
        reviewAt: "2027-01-01T08:30:00Z",
      },
      onSubmit: (v) => 提交.push(v),
    })
    const 日期框 = 取<HTMLInputElement>(host, "memory-form-review-at")!
    输入(日期框, "2027-02-03")
    取<HTMLButtonElement>(host, "memory-form-submit")!.click()
    expect(提交[0]?.reviewAt).toBe("2027-02-03T00:00:00Z")

    输入(日期框, "")
    取<HTMLButtonElement>(host, "memory-form-submit")!.click()
    expect(提交[1]?.reviewAt === null).toBe(true)
    dispose()
  })

  test("作用域选项来自 props，切换回传 onScopeChange", () => {
    const 变更: string[] = []
    const { host, dispose } = 挂({
      initial: { kind: "conduct", scope: "project:p-9", title: "做法", body: "正文" },
      scopeOptions: [
        { value: "global", label: "全局（所有项目）" },
        { value: "project:p-9", label: "当前项目" },
        { value: "scenario:private", label: "当前场景" },
      ],
      onScopeChange: (s) => 变更.push(s),
    })
    const 下拉 = 取<HTMLSelectElement>(host, "memory-form-scope")!
    expect(下拉.value).toBe("project:p-9")
    expect([...下拉.querySelectorAll("option")].map((o) => o.textContent?.trim())).toEqual([
      "全局（所有项目）",
      "当前项目",
      "当前场景",
    ])
    选择(下拉, "scenario:private")
    expect(变更).toEqual(["scenario:private"])
    expect(下拉.value).toBe("scenario:private")
    dispose()
  })

  test("编辑 / 更正 / 改作用域三种模式：标题、按钮、更正说明", () => {
    const 编辑 = 挂({
      mode: "edit",
      initial: { kind: "experience", title: "教训", body: "正文" },
    })
    expect(取(编辑.host, "memory-form-title-heading")?.textContent?.trim()).toBe("编辑记忆")
    expect(取(编辑.host, "memory-form-submit")?.textContent?.trim()).toBe("保存")
    expect(取(编辑.host, "memory-form-correct-note") === null).toBe(true)
    编辑.dispose()

    const 更正 = 挂({
      mode: "correct",
      initial: { kind: "experience", title: "教训", body: "更正后的正文" },
    })
    expect(取(更正.host, "memory-form-title-heading")?.textContent?.trim()).toBe("更正记忆")
    expect(取(更正.host, "memory-form-submit")?.textContent?.trim()).toBe("保存更正")
    expect(取(更正.host, "memory-form-correct-note")?.textContent?.trim()).toBe("更正后旧版本会保留，可随时找回")
    更正.dispose()

    const 提交: MemoryFormValues[] = []
    const 改域 = 挂({
      mode: "rescope",
      initial: { kind: "experience", scope: "project:p-9", title: "教训", body: "正文" },
      scopeOptions: [
        { value: "global", label: "全局（所有项目）" },
        { value: "project:p-9", label: "当前项目" },
      ],
      onSubmit: (v) => 提交.push(v),
    })
    expect(取(改域.host, "memory-form-title-heading")?.textContent?.trim()).toBe("调整作用域")
    expect(取(改域.host, "memory-form-submit")?.textContent?.trim()).toBe("保存作用域")
    expect(取(改域.host, "memory-form-correct-note") === null).toBe(true)
    // 改作用域模式只改作用域：标题/正文/类别输入位不出现，但原值保留在提交里
    expect(取(改域.host, "memory-form-title") === null).toBe(true)
    expect(取(改域.host, "memory-form-body") === null).toBe(true)
    expect(改域.host.querySelectorAll('[data-slot="memory-form-kind"]').length).toBe(0)
    expect(取(改域.host, "memory-form-rescope-summary")?.textContent?.trim()).toBe("教训")
    expect(取(改域.host, "memory-form-kind") === null).toBe(true)
    const 下拉 = 取<HTMLSelectElement>(改域.host, "memory-form-scope")!
    选择(下拉, "global")
    取<HTMLButtonElement>(改域.host, "memory-form-submit")!.click()
    expect(提交).toEqual([
      { kind: "experience", scope: "global", title: "教训", body: "正文", reviewAt: null },
    ])
    改域.dispose()
  })

  test("改作用域模式只校验作用域：标题/正文为空也能提交，其余字段原样带回", () => {
    const 提交: MemoryFormValues[] = []
    const { host, dispose } = 挂({
      mode: "rescope",
      initial: {
        kind: "method",
        scope: "project:p-9",
        title: "",
        body: "",
        reviewAt: "2027-01-01T08:30:00Z",
      },
      scopeOptions: [
        { value: "global", label: "全局（所有项目）" },
        { value: "project:p-9", label: "当前项目" },
      ],
      onSubmit: (v) => 提交.push(v),
    })
    const 按钮 = 取<HTMLButtonElement>(host, "memory-form-submit")!
    expect(按钮.disabled).toBe(false)
    选择(取<HTMLSelectElement>(host, "memory-form-scope")!, "global")
    按钮.click()
    expect(提交).toEqual([
      {
        kind: "method",
        scope: "global",
        title: "",
        body: "",
        reviewAt: "2027-01-01T08:30:00Z",
      },
    ])
    dispose()
  })

  test("多个表单实例同时挂载时静态 DOM id 不冲突，每个 label 指向本实例控件", () => {
    const 甲 = 挂({ initial: { kind: "knowledge", title: "甲", body: "甲正文" } })
    const 乙 = 挂({ initial: { kind: "knowledge", title: "乙", body: "乙正文" } })
    const 收集 = (host: HTMLElement) =>
      [...host.querySelectorAll<HTMLLabelElement>("label[for]")].map((label) => {
        const id = label.getAttribute("for") ?? ""
        return { id, 命中: host.querySelector(`[id="${id}"]`) !== null }
      })
    const 甲对 = 收集(甲.host)
    const 乙对 = 收集(乙.host)
    expect(甲对.length).toBe(4)
    expect(乙对.length).toBe(4)
    expect(甲对.every((项) => 项.命中)).toBe(true)
    expect(乙对.every((项) => 项.命中)).toBe(true)
    const 甲ids = 甲对.map((项) => 项.id)
    const 乙ids = 乙对.map((项) => 项.id)
    expect(甲ids.includes("memory-form-title-input")).toBe(false)
    expect(甲ids.filter((id) => 乙ids.includes(id))).toEqual([])
    甲.dispose()
    乙.dispose()
  })

  test("服务端拒绝信息显示，用户输入不丢", () => {
    const { host, dispose } = 挂({
      initial: { kind: "preference", title: "不丢的标题", body: "不丢的正文" },
      error: "常驻达上限：请先停用或删除部分条目",
    })
    const 错误 = 取(host, "memory-form-error")
    expect(错误 === null).toBe(false)
    expect(错误?.textContent?.trim()).toBe("常驻达上限：请先停用或删除部分条目")
    expect(取<HTMLInputElement>(host, "memory-form-title")?.value).toBe("不丢的标题")
    expect(取<HTMLTextAreaElement>(host, "memory-form-body")?.value).toBe("不丢的正文")
    dispose()
  })
})
