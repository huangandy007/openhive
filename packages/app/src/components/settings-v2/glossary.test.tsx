/**
 * 管理员全局专有名词表设置页（032 T012 / 契约 glossary-ui.md §1.3、§3、§4 / FR-006、FR-008）。
 *
 * 用假 `GlossaryApi` 驱动（不碰网络 / STT / WS）；真实 `LanguageProvider`（zh）+
 * 真实 `AuthSessionProvider` + 真实 `TabsV2` + 真实 `ToastRegion`。判据：
 * - 设置页签只在 `useAuthSession()?.identity?.isAdmin === true` 时可见（非管理员/无会话不可见）；
 * - 管理员打开页签调 `api.global()`；加载中禁用编辑/保存；成功后渲染词表 / 计数 / 保存；
 * - 批量粘贴只做换行/中英文逗号/顿号切分 + trim + 去空项，前端不复制长度/字符/数量校验；
 * - 保存成功刷新快照/输入并 toast；保存失败保留输入并显示通用错误（不回显词条原文）；
 * - `canManageGlobal=false` 或接口 403 时只读并禁用保存；加载失败显示 loadFailed 不崩溃；
 * - 保存中禁用保存按钮，重复点击不会二次提交；不写 localStorage/sessionStorage/IndexedDB。
 *
 * 「不存在」一律断布尔或 `=== null`（`LEARNINGS #013-12`）；轮询等条件不写死 sleep（`#006-31`）。
 */

import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { TabsV2 } from "@opencode-ai/ui/v2/tabs-v2"
import { toaster } from "@opencode-ai/ui/toast"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { AuthSessionProvider, type AuthSession } from "@/auth/session-context"
import type { Identity } from "@/auth/gateway"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { setV2Toast, ToastRegion } from "@/utils/toast"
import type { GlobalGlossarySnapshot, GlossaryApi, GlossaryResult } from "@/voice/glossary-api"
import { SettingsGlossaryV2 } from "./glossary"
import { SettingsGlossaryTabContent, SettingsGlossaryTabTrigger } from "./dialog-settings-v2"

const 挂过的: Array<() => void> = []

beforeAll(async () => {
  setV2Toast(false)
  await loadLocaleDict("zh")
})

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
  toaster.clear()
})

const 民警: Identity = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  policeNo: "020601",
  name: "张三",
  isAdmin: false,
  mustChangePw: false,
  governance: [],
}
const 管理员: Identity = { ...民警, id: "550e8400-e29b-41d4-a716-446655440001", name: "李四", isAdmin: true }

// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `Platform` 是巨型联合类型，本文件只用到 `platform` 字段。
const 假平台 = { platform: "web" } as unknown as Platform

/** 一个可控的 Promise（加载中 / 保存中态用）。 */
function 延迟<T>() {
  let 兑现!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    兑现 = resolve
  })
  return { promise, 兑现 }
}

function 快照(覆盖: Partial<GlobalGlossarySnapshot> = {}): GlobalGlossarySnapshot {
  const 全局词 = 覆盖.global ?? ["证据行动组织", "帕克兰"]
  return {
    global: 全局词,
    limits: 覆盖.limits ?? { global: 100, termMin: 2, termMax: 30 },
    counts: 覆盖.counts ?? { global: 全局词.length },
    canManageGlobal: 覆盖.canManageGlobal ?? true,
  }
}

interface 假API调用 {
  global: number
  saveGlobal: string[][]
}

function 建假API(
  覆盖: {
    global?: () => Promise<GlossaryResult<GlobalGlossarySnapshot>>
    saveGlobal?: (terms: readonly string[]) => Promise<GlossaryResult<GlobalGlossarySnapshot>>
  } = {},
): { api: GlossaryApi; 调用: 假API调用 } {
  const 调用: 假API调用 = { global: 0, saveGlobal: [] }
  const 成功 = () => Promise.resolve<GlossaryResult<GlobalGlossarySnapshot>>({ kind: "ok", value: 快照() })
  const api: GlossaryApi = {
    project() {
      return Promise.resolve({ kind: "failed" })
    },
    saveProject() {
      return Promise.resolve({ kind: "failed" })
    },
    global() {
      调用.global++
      return (覆盖.global ?? 成功)()
    },
    saveGlobal(terms) {
      调用.saveGlobal.push([...terms])
      return (覆盖.saveGlobal ?? 成功)(terms)
    },
  }
  return { api, 调用 }
}

function 挂应用(内容: () => JSX.Element): HTMLElement {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale="zh">
          <ToastRegion v2={false} />
          {内容()}
        </LanguageProvider>
      </PlatformProvider>
    ),
    宿主,
  )
  const 卸载 = () => {
    停()
    宿主.remove()
  }
  挂过的.push(卸载)
  return 宿主
}

function 挂设置(api: GlossaryApi): HTMLElement {
  return 挂应用(() => <SettingsGlossaryV2 api={api} />)
}

function 挂页签(身份: Identity | undefined, api: GlossaryApi, 默认页签: string = "general"): HTMLElement {
  const 会话: AuthSession = { identity: 身份, signOut: async () => {} }
  return 挂应用(() => (
    <AuthSessionProvider value={会话}>
      <TabsV2 defaultValue={默认页签} class="settings-v2">
        <TabsV2.List>
          <TabsV2.Trigger value="general">general</TabsV2.Trigger>
          <SettingsGlossaryTabTrigger />
        </TabsV2.List>
        <TabsV2.Content value="general">general-content</TabsV2.Content>
        <SettingsGlossaryTabContent api={api} />
      </TabsV2>
    </AuthSessionProvider>
  ))
}

const 歇一拍 = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

const 计数文案 = (数量: number, 上限 = 100) =>
  中文词典["settings.glossary.counts"].replace("{{count}}", String(数量)).replace("{{limit}}", String(上限))

async function 等到(条件: () => boolean, 上限毫秒 = 2000) {
  const 起 = Date.now()
  while (!条件()) {
    if (Date.now() - 起 > 上限毫秒) throw new Error("等到超时")
    await 歇一拍()
  }
}

const 槽 = (名: string) => document.querySelector<HTMLElement>(`[data-slot='${名}']`)

function 取槽(名: string): HTMLElement {
  const 元素 = 槽(名)
  expect(元素 !== null).toBe(true)
  if (元素 === null) throw new Error(`缺少 [data-slot='${名}']`)
  return 元素
}

function 按钮(名: string): HTMLButtonElement {
  const 元素 = 槽(名)
  expect(元素 instanceof HTMLButtonElement).toBe(true)
  if (!(元素 instanceof HTMLButtonElement)) throw new Error(`缺少 button[data-slot='${名}']`)
  return 元素
}

function 文本域(名: string): HTMLTextAreaElement {
  const 元素 = 槽(名)
  expect(元素 instanceof HTMLTextAreaElement).toBe(true)
  if (!(元素 instanceof HTMLTextAreaElement)) throw new Error(`缺少 textarea[data-slot='${名}']`)
  return 元素
}

function 输入(框: HTMLTextAreaElement, 值: string) {
  框.value = 值
  框.dispatchEvent(new Event("input", { bubbles: true }))
}

const 等加载完 = () => 等到(() => !文本域("settings-glossary-terms").disabled)

function 挂存储探针(存储: Storage) {
  const 原写 = 存储.setItem.bind(存储)
  const 原删 = 存储.removeItem.bind(存储)
  const 原清 = 存储.clear.bind(存储)
  const 写 = mock((name: string, value: string) => 原写(name, value))
  const 删 = mock((name: string) => 原删(name))
  const 清 = mock(() => 原清())
  const 定义 = (键: "setItem" | "removeItem" | "clear", 值: unknown) => {
    Object.defineProperty(存储, 键, { value: 值, configurable: true, writable: true })
  }
  定义("setItem", 写)
  定义("removeItem", 删)
  定义("clear", 清)
  return {
    写,
    删,
    清,
    还原() {
      定义("setItem", 原写)
      定义("removeItem", 原删)
      定义("clear", 原清)
    },
  }
}

describe("SettingsGlossaryV2 设置页签与权限（FR-006/FR-008）", () => {
  test("[FR-006][FR-008] 管理员会话可见“专有名词表”页签，切换后挂载设置页并加载全局词表", async () => {
    const 假 = 建假API()
    const 宿主 = 挂页签(管理员, 假.api)

    const 触发器 = 宿主.querySelector<HTMLElement>("[data-slot='tabs-v2-trigger-wrapper'][data-value='glossary']")
    expect(触发器 !== null).toBe(true)
    expect(触发器?.textContent?.trim()).toBe(中文词典["settings.glossary.title"])
    expect(槽("settings-glossary") === null).toBe(true)
    expect(假.调用.global).toBe(0)

    const 按钮元素 = 触发器?.querySelector<HTMLButtonElement>("[data-slot='tabs-v2-trigger']")
    expect(按钮元素 !== null).toBe(true)
    按钮元素?.click()

    await 等到(() => 槽("settings-glossary") !== null)
    await 等到(() => 槽("settings-glossary-loading") === null)
    expect(假.调用.global).toBe(1)
    expect(文本域("settings-glossary-terms").value).toBe("证据行动组织\n帕克兰")
  })

  test("[FR-006][FR-008] 非管理员与无会话不显示专有名词表页签，也不渲染词表页内容", () => {
    const 假 = 建假API()
    const 非管理宿主 = 挂页签(民警, 假.api)
    expect(非管理宿主.querySelector("[data-value='glossary']") === null).toBe(true)
    expect(槽("settings-glossary") === null).toBe(true)
    expect(假.调用.global).toBe(0)

    while (挂过的.length) 挂过的.pop()!()
    document.body.innerHTML = ""

    const 无会话宿主 = 挂页签(undefined, 假.api)
    expect(无会话宿主.querySelector("[data-value='glossary']") === null).toBe(true)
    expect(槽("settings-glossary") === null).toBe(true)
    expect(假.调用.global).toBe(0)
  })

  test("[FR-006][FR-008] 非管理员即使直接挂载设置页内容也按快照 canManageGlobal=false 只读", async () => {
    const 假 = 建假API({
      global: () => Promise.resolve({ kind: "ok", value: 快照({ canManageGlobal: false }) }),
    })
    挂设置(假.api)
    await 等加载完()

    const 框 = 文本域("settings-glossary-terms")
    expect(框.readOnly).toBe(true)
    expect(框.getAttribute("aria-readonly")).toBe("true")
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    const 提示 = 取槽("settings-glossary-error")
    expect(提示.textContent).toBe(中文词典["settings.glossary.readonly"])
    expect(提示.getAttribute("role")).toBe("alert")

    输入(框, "越权修改")
    按钮("settings-glossary-save").click()
    await 歇一拍()
    expect(假.调用.saveGlobal).toEqual([])
  })
})

describe("SettingsGlossaryV2 加载/编辑/保存（FR-006/FR-008）", () => {
  test("[FR-006][FR-008] 加载中显示 loading，禁用编辑与保存；成功后渲染词表、计数、占位符并启用提交", async () => {
    const 结果 = 延迟<GlossaryResult<GlobalGlossarySnapshot>>()
    const 假 = 建假API({ global: () => 结果.promise })
    挂设置(假.api)

    await 等到(() => 槽("settings-glossary-loading") !== null)
    expect(取槽("settings-glossary-loading").textContent).toBe(中文词典["voice.glossary.loading"])
    expect(假.调用.global).toBe(1)
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    expect(文本域("settings-glossary-terms").disabled).toBe(true)

    结果.兑现({ kind: "ok", value: 快照() })
    await 等到(() => 槽("settings-glossary-loading") === null && !文本域("settings-glossary-terms").disabled)

    const 框 = 文本域("settings-glossary-terms")
    expect(框.value).toBe("证据行动组织\n帕克兰")
    expect(框.readOnly).toBe(false)
    expect(框.getAttribute("placeholder")).toBe(中文词典["settings.glossary.placeholder"])
    expect(取槽("settings-glossary-counts").textContent).toBe(计数文案(2))
    const 保存 = 按钮("settings-glossary-save")
    expect(保存.type).toBe("button")
    expect(保存.disabled).toBe(false)
    expect(保存.textContent?.trim()).toBe(中文词典["settings.glossary.save"])
    expect(槽("settings-glossary-error") === null).toBe(true)
  })

  test("[FR-006][FR-008] 管理员批量粘贴保存：按换行/中英文逗号/顿号切分、trim、去空项后提交，成功后刷新并 toast", async () => {
    const 假 = 建假API({
      saveGlobal: (terms) =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: [...terms], counts: { global: terms.length } }),
        }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), " 新词条A \n新词条B，新词条C, 新词条D、\r\n ， 、 ")
    按钮("settings-glossary-save").click()

    await 等到(() => 假.调用.saveGlobal.length === 1)
    await 等到(() => 文本域("settings-glossary-terms").value === "新词条A\n新词条B\n新词条C\n新词条D")

    expect(假.调用.saveGlobal).toEqual([["新词条A", "新词条B", "新词条C", "新词条D"]])
    expect(取槽("settings-glossary-counts").textContent).toBe(计数文案(4))
    expect(按钮("settings-glossary-save").disabled).toBe(false)
    expect(槽("settings-glossary-error") === null).toBe(true)
    expect((document.body.textContent ?? "").includes(中文词典["settings.glossary.saved"])).toBe(true)
  })

  test("[FR-006][FR-008] 清空词表：提交空数组并刷新为 0/100", async () => {
    const 假 = 建假API({
      saveGlobal: () => Promise.resolve({ kind: "ok", value: 快照({ global: [], counts: { global: 0 } }) }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "  \n ，、")
    按钮("settings-glossary-save").click()

    await 等到(() => 假.调用.saveGlobal.length === 1)
    await 等到(() => 取槽("settings-glossary-counts").textContent === 计数文案(0))
    expect(假.调用.saveGlobal).toEqual([[]])
    expect(文本域("settings-glossary-terms").value).toBe("")
  })

  test("[FR-006][FR-008] 服务端权威：前端不预检 100 条上限，超限失败保留输入并显示 tooManyTerms（带上限）", async () => {
    const 已有百条 = Array.from({ length: 100 }, (_, 序号) => `词条${String(序号).padStart(3, "0")}`)
    const 假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: 已有百条, counts: { global: 100 }, limits: { global: 100, termMin: 2, termMax: 30 } }),
        }),
      saveGlobal: () =>
        Promise.resolve({ kind: "failed", status: 409, error: "全局专有名词表最多 100 条：超限新词条", code: "too_many_terms" }),
    })
    挂设置(假.api)
    await 等加载完()
    expect(取槽("settings-glossary-counts").textContent).toBe(计数文案(100))

    const 新文本 = `${文本域("settings-glossary-terms").value}\n超限新词条`
    输入(文本域("settings-glossary-terms"), 新文本)
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    expect(假.调用.saveGlobal).toHaveLength(1)
    expect(假.调用.saveGlobal[0]?.length).toBe(101)
    const 错误 = 取槽("settings-glossary-error")
    expect(错误.textContent).toContain(中文词典["settings.glossary.tooManyTerms"].replace("{{limit}}", "100"))
    expect(错误.textContent?.includes("超限新词条")).toBe(false)
    expect(错误.textContent?.includes("词条000")).toBe(false)
    expect(错误.textContent?.includes("全局专有名词表最多 100 条")).toBe(false)
    expect(错误.getAttribute("role")).toBe("alert")
    expect(文本域("settings-glossary-terms").value).toBe(新文本)
    expect(按钮("settings-glossary-save").disabled).toBe(false)
  })

  test("[FR-006][FR-008] 保存返回 invalid_term：显示具体安全错误、保留输入、不回显词条原文且页面仍在", async () => {
    const 假 = 建假API({
      saveGlobal: () =>
        Promise.resolve({ kind: "failed", status: 400, error: "词条 坏 词条 不合法", code: "invalid_term" }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "有效词条\n坏 词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 错误 = 取槽("settings-glossary-error")
    expect(错误.textContent).toContain(中文词典["settings.glossary.invalidTerm"])
    expect(错误.textContent?.includes("词条 坏 词条 不合法")).toBe(false)
    expect(错误.textContent?.includes("坏 词条")).toBe(false)
    expect(错误.textContent?.includes("有效词条")).toBe(false)
    expect(错误.getAttribute("role")).toBe("alert")
    expect(文本域("settings-glossary-terms").value).toBe("有效词条\n坏 词条")
    expect(槽("settings-glossary") !== null).toBe(true)
    expect(按钮("settings-glossary-save").disabled).toBe(false)
    expect((document.body.textContent ?? "").includes(中文词典["settings.glossary.saved"])).toBe(false)
  })

  test("[FR-006][FR-008] 保存返回 constraint_conflict：显示冲突提示并保留输入", async () => {
    const 假 = 建假API({
      saveGlobal: () =>
        Promise.resolve({ kind: "failed", status: 409, error: "冲突详情XYZ", code: "constraint_conflict" }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 错误 = 取槽("settings-glossary-error")
    expect(错误.textContent).toContain(中文词典["settings.glossary.conflict"])
    expect(错误.textContent?.includes("XYZ")).toBe(false)
    expect(文本域("settings-glossary-terms").value).toBe("新词条")
  })

  test("[FR-006][FR-008] 保存返回未知 code：回退 saveFailed 且不回显原始错误正文", async () => {
    const 假 = 建假API({
      saveGlobal: () =>
        Promise.resolve({ kind: "failed", status: 500, error: "原始内部错误XYZ", code: "internal_error" }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 错误 = 取槽("settings-glossary-error")
    expect(错误.textContent).toContain(中文词典["settings.glossary.saveFailed"])
    expect(错误.textContent?.includes("XYZ")).toBe(false)
  })

  test("[FR-006][FR-008] 保存中禁用保存按钮，快速重复点击只提交一次；完成后 toast 并恢复", async () => {
    const 保存结果 = 延迟<GlossaryResult<GlobalGlossarySnapshot>>()
    const 假 = 建假API({ saveGlobal: () => 保存结果.promise })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    const 保存 = 按钮("settings-glossary-save")
    保存.click()

    await 等到(() => 保存.disabled)
    expect(保存.textContent?.trim()).toBe(中文词典["voice.glossary.saving"])
    保存.click()
    await 歇一拍()
    expect(假.调用.saveGlobal).toHaveLength(1)

    保存结果.兑现({ kind: "ok", value: 快照({ global: ["新词条"], counts: { global: 1 } }) })
    await 等到(() => !按钮("settings-glossary-save").disabled)
    expect(按钮("settings-glossary-save").textContent?.trim()).toBe(中文词典["settings.glossary.save"])
    expect(假.调用.saveGlobal).toEqual([["新词条"]])
    expect((document.body.textContent ?? "").includes(中文词典["settings.glossary.saved"])).toBe(true)
  })
})

describe("SettingsGlossaryV2 保存前重拉与覆盖确认（FR-011）", () => {
  test("[FR-011] 保存前先重新拉取全局词表，预取中禁用保存且不提前提交，无漂移时直接保存", async () => {
    const 预取 = 延迟<GlossaryResult<GlobalGlossarySnapshot>>()
    let 次数 = 0
    const 假 = 建假API({
      global: () => (次数++ === 0 ? Promise.resolve({ kind: "ok", value: 快照() }) : 预取.promise),
      saveGlobal: (terms) =>
        Promise.resolve({ kind: "ok", value: 快照({ global: [...terms], counts: { global: terms.length } }) }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    const 保存 = 按钮("settings-glossary-save")
    保存.click()

    await 等到(() => 假.调用.global === 2)
    expect(保存.disabled).toBe(true)
    expect(假.调用.saveGlobal).toEqual([])

    预取.兑现({ kind: "ok", value: 快照() })
    await 等到(() => 假.调用.saveGlobal.length === 1)
    await 等到(() => 文本域("settings-glossary-terms").value === "新词条")
    expect(假.调用.global).toBe(2)
    expect(假.调用.saveGlobal).toEqual([["新词条"]])
    expect(槽("settings-glossary-overwrite-confirm") === null).toBe(true)
    expect(按钮("settings-glossary-save").disabled).toBe(false)
  })

  test("[FR-011] 预取发现漂移：先显示覆盖确认且不保存；确认后提交当前待保存词条", async () => {
    let 次数 = 0
    const 假 = 建假API({
      global: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "ok", value: 快照({ global: ["最新词条"], counts: { global: 1 } }) },
        ),
      saveGlobal: (terms) =>
        Promise.resolve({ kind: "ok", value: 快照({ global: [...terms], counts: { global: terms.length } }) }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "我的词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-overwrite-confirm") !== null)
    expect(取槽("settings-glossary-overwrite-confirm").textContent).toContain(
      中文词典["settings.glossary.overwriteConfirm"],
    )
    expect(假.调用.saveGlobal).toEqual([])
    expect(假.调用.global).toBe(2)

    const 确认钮 = 按钮("settings-glossary-overwrite-confirm-button")
    const 取消钮 = 按钮("settings-glossary-overwrite-cancel")
    expect(确认钮.type).toBe("button")
    expect(取消钮.type).toBe("button")
    expect(确认钮.textContent?.trim()).toBe(中文词典["settings.glossary.overwriteConfirmAction"])
    expect(取消钮.textContent?.trim()).toBe(中文词典["settings.glossary.overwriteCancel"])

    确认钮.click()
    await 等到(() => 假.调用.saveGlobal.length === 1)
    await 等到(() => 文本域("settings-glossary-terms").value === "我的词条")
    expect(假.调用.saveGlobal).toEqual([["我的词条"]])
    expect(槽("settings-glossary-overwrite-confirm") === null).toBe(true)
  })

  test("[FR-011] 漂移确认取消：不保存、保留输入、清除确认且恢复保存", async () => {
    let 次数 = 0
    const 假 = 建假API({
      global: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "ok", value: 快照({ global: ["最新词条"], counts: { global: 1 } }) },
        ),
    })
    挂设置(假.api)
    await 等加载完()

    const 框 = 文本域("settings-glossary-terms")
    输入(框, "我的词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-overwrite-confirm") !== null)
    按钮("settings-glossary-overwrite-cancel").click()
    await 等到(() => 槽("settings-glossary-overwrite-confirm") === null)

    expect(假.调用.saveGlobal).toEqual([])
    expect(框.value).toBe("我的词条")
    expect(框.readOnly).toBe(false)
    expect(按钮("settings-glossary-save").disabled).toBe(false)
  })

  test("[FR-011] 漂移但提交词与最新词一致：不提示覆盖，直接保存", async () => {
    let 次数 = 0
    const 假 = 建假API({
      global: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照({ global: ["旧词条"], counts: { global: 1 } }) }
            : { kind: "ok", value: 快照({ global: ["新词条"], counts: { global: 1 } }) },
        ),
      saveGlobal: (terms) =>
        Promise.resolve({ kind: "ok", value: 快照({ global: [...terms], counts: { global: terms.length } }) }),
    })
    挂设置(假.api)
    await 等到(() => 文本域("settings-glossary-terms").value === "旧词条")

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 假.调用.saveGlobal.length === 1)
    await 等到(() => 文本域("settings-glossary-terms").value === "新词条")
    expect(槽("settings-glossary-overwrite-confirm") === null).toBe(true)
    expect(假.调用.saveGlobal).toEqual([["新词条"]])
  })

  test("[FR-006][FR-011] 预取返回 403：转只读并显示只读提示，不调用保存接口", async () => {
    let 次数 = 0
    const 假 = 建假API({
      global: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "failed", status: 403, error: "forbidden", code: "forbidden" },
        ),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 框 = 文本域("settings-glossary-terms")
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(true)
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    expect(取槽("settings-glossary-error").textContent).toBe(中文词典["settings.glossary.readonly"])
    expect(假.调用.saveGlobal).toEqual([])
  })

  test("[FR-011] 预取失败（非 403）：不保存、保留输入、显示 saveFailed", async () => {
    let 次数 = 0
    const 假 = 建假API({
      global: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "failed", status: 500, error: "internal_error" },
        ),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 框 = 文本域("settings-glossary-terms")
    expect(取槽("settings-glossary-error").textContent).toContain(中文词典["settings.glossary.saveFailed"])
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(false)
    expect(假.调用.saveGlobal).toEqual([])
    expect(按钮("settings-glossary-save").disabled).toBe(false)
  })
})

describe("SettingsGlossaryV2 失败与只读降级（FR-006/FR-008）", () => {
  test("[FR-006][FR-008] 加载失败显示 loadFailed，禁用编辑与保存，不崩溃", async () => {
    const 假 = 建假API({
      global: () => Promise.resolve({ kind: "failed", status: 500, error: "internal_error" }),
    })
    挂设置(假.api)
    await 等到(() => 槽("settings-glossary-error") !== null)

    const 错误 = 取槽("settings-glossary-error")
    expect(错误.textContent).toBe(中文词典["settings.glossary.loadFailed"])
    expect(错误.getAttribute("role")).toBe("alert")
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    expect(文本域("settings-glossary-terms").disabled).toBe(true)
    expect(槽("settings-glossary") !== null).toBe(true)
  })

  test("[FR-006][FR-008] 加载返回 403：只读文本域、保存禁用、显示只读提示，不崩溃", async () => {
    const 假 = 建假API({
      global: () => Promise.resolve({ kind: "failed", status: 403, error: "forbidden", code: "forbidden" }),
    })
    挂设置(假.api)
    await 等到(() => 槽("settings-glossary-loading") === null)

    const 框 = 文本域("settings-glossary-terms")
    expect(框.readOnly).toBe(true)
    expect(框.disabled).toBe(false)
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    const 提示 = 取槽("settings-glossary-error")
    expect(提示.textContent).toBe(中文词典["settings.glossary.readonly"])
    expect(提示.getAttribute("role")).toBe("alert")
  })

  test("[FR-006][FR-008] 保存返回 403：转为只读、保留输入、隐藏保存能力", async () => {
    const 假 = 建假API({
      saveGlobal: () => Promise.resolve({ kind: "failed", status: 403, error: "forbidden", code: "forbidden" }),
    })
    挂设置(假.api)
    await 等加载完()

    输入(文本域("settings-glossary-terms"), "新词条")
    按钮("settings-glossary-save").click()

    await 等到(() => 槽("settings-glossary-error") !== null)
    const 框 = 文本域("settings-glossary-terms")
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(true)
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    expect(取槽("settings-glossary-error").textContent).toBe(中文词典["settings.glossary.readonly"])
    expect(假.调用.saveGlobal).toEqual([["新词条"]])
  })

  test("[FR-006][FR-008] 打开/编辑/保存不写 localStorage/sessionStorage/IndexedDB", async () => {
    const 假 = 建假API()
    挂设置(假.api)
    // 等 provider 自己的初始化落定后再挂探针，只量设置页行为。
    await 歇一拍()
    await 等加载完()
    const 本地探针 = 挂存储探针(localStorage)
    const 会话探针 = 挂存储探针(sessionStorage)
    const idbOpen = mock(() => {
      throw new Error("不应打开 IndexedDB")
    })
    Object.defineProperty(globalThis, "indexedDB", {
      value: { open: idbOpen },
      configurable: true,
      writable: true,
    })

    try {
      输入(文本域("settings-glossary-terms"), "新词条")
      按钮("settings-glossary-save").click()
      await 等到(() => 假.调用.saveGlobal.length === 1)
      await 等到(() => (document.body.textContent ?? "").includes(中文词典["settings.glossary.saved"]))

      expect(本地探针.写.mock.calls.length).toBe(0)
      expect(本地探针.删.mock.calls.length).toBe(0)
      expect(本地探针.清.mock.calls.length).toBe(0)
      expect(会话探针.写.mock.calls.length).toBe(0)
      expect(会话探针.删.mock.calls.length).toBe(0)
      expect(会话探针.清.mock.calls.length).toBe(0)
      expect(idbOpen.mock.calls.length).toBe(0)
    } finally {
      Reflect.deleteProperty(globalThis, "indexedDB")
      本地探针.还原()
      会话探针.还原()
    }
  })

  test("[FR-006][FR-008] 未注入 api 时默认使用 createGlossaryApi()（请求路径与 same-origin 凭证）", async () => {
    const 原fetch = globalThis.fetch
    const 调用: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      调用.push({ url: String(input), init })
      return new Response(JSON.stringify(快照()), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as unknown as typeof fetch
    try {
      挂应用(() => <SettingsGlossaryV2 />)
      await 等到(() => 文本域("settings-glossary-terms").value.length > 0)

      expect(调用.length).toBe(1)
      expect(调用[0]?.url).toBe("/openhive/voice/glossary/global")
      expect(调用[0]?.init?.credentials).toBe("same-origin")
    } finally {
      globalThis.fetch = 原fetch
    }
  })
})
