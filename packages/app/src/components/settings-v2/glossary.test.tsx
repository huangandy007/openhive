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
import type {
  GlobalGlossarySnapshot,
  GlobalUnusedGlossarySnapshot,
  GlossaryApi,
  GlossaryCleanupResult,
  GlossaryMutationInput,
  GlossaryRestoreResult,
  GlossaryResult,
} from "@/voice/glossary-api"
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
  unusedGlobal: Array<number | undefined>
  cleanup: Array<{ scope: "project" | "global"; projectId: string | undefined; terms: string[] }>
  restore: Array<{ scope: "project" | "global"; projectId: string | undefined; terms: string[] }>
}

function 建假API(
  覆盖: {
    global?: () => Promise<GlossaryResult<GlobalGlossarySnapshot>>
    saveGlobal?: (terms: readonly string[]) => Promise<GlossaryResult<GlobalGlossarySnapshot>>
    unusedGlobal?: (days?: number) => Promise<GlossaryResult<GlobalUnusedGlossarySnapshot>>
    cleanup?: (input: GlossaryMutationInput) => Promise<GlossaryResult<GlossaryCleanupResult>>
    restore?: (input: GlossaryMutationInput) => Promise<GlossaryResult<GlossaryRestoreResult>>
  } = {},
): { api: GlossaryApi; 调用: 假API调用 } {
  const 调用: 假API调用 = { global: 0, saveGlobal: [], unusedGlobal: [], cleanup: [], restore: [] }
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
    unusedProject() {
      return Promise.resolve({ kind: "failed" })
    },
    unusedGlobal(days) {
      调用.unusedGlobal.push(days)
      return (
        覆盖.unusedGlobal ??
        (() => Promise.resolve<GlossaryResult<GlobalUnusedGlossarySnapshot>>({ kind: "failed" }))
      )(days)
    },
    cleanup(input) {
      调用.cleanup.push({ scope: input.scope, projectId: input.projectId, terms: [...input.terms] })
      return (
        覆盖.cleanup ?? (() => Promise.resolve<GlossaryResult<GlossaryCleanupResult>>({ kind: "failed" }))
      )(input)
    },
    restore(input) {
      调用.restore.push({ scope: input.scope, projectId: input.projectId, terms: [...input.terms] })
      return (
        覆盖.restore ?? (() => Promise.resolve<GlossaryResult<GlossaryRestoreResult>>({ kind: "failed" }))
      )(input)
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

function 挂设置(
  api: GlossaryApi,
  props: { 下载文件?: (文件名: string, 文本: string) => void; 读取文件?: (文件: File) => Promise<string> } = {},
): HTMLElement {
  return 挂应用(() => <SettingsGlossaryV2 api={api} {...props} />)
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

  test("[FR-006][FR-008] 超限实时提醒：输入超过上限时显示警告并禁用保存（不发保存请求）；删减后恢复可保存", async () => {
    const 假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: ["现有词"], counts: { global: 1 }, limits: { global: 3, termMin: 2, termMax: 30 } }),
        }),
    })
    挂设置(假.api)
    await 等加载完()
    expect(取槽("settings-glossary-counts").textContent).toBe(计数文案(1, 3))

    const 超限文本 = "词甲\n词乙\n词丙\n词丁"
    输入(文本域("settings-glossary-terms"), 超限文本)
    await 等到(() => 槽("settings-glossary-limit-warning") !== null)
    const 警告 = 取槽("settings-glossary-limit-warning")
    expect(警告.textContent).toBe(中文词典["voice.glossary.limitWarning"].replace("{{limit}}", "3"))
    expect(警告.getAttribute("role")).toBe("alert")
    expect(按钮("settings-glossary-save").disabled).toBe(true)
    expect(取槽("settings-glossary-live-count").textContent).toBe(
      中文词典["voice.glossary.liveCount"].replace("{{count}}", "4").replace("{{limit}}", "3"),
    )
    按钮("settings-glossary-save").click()
    await 歇一拍()
    expect(假.调用.saveGlobal).toHaveLength(0)

    // 删减到上限以内：警告消失、保存重新可用。
    输入(文本域("settings-glossary-terms"), "词甲\n词乙\n词丙")
    await 等到(() => 槽("settings-glossary-limit-warning") === null)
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


describe("032 扩展 · 全局词表导出导入与 90 天清理", () => {
  test("[FR-006][FR-010] 管理员导出全局词表为 UTF-8 文本", async () => {
    const 下载: Array<{ 文件名: string; 文本: string }> = []
    const 管理员假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: ["全局词甲", "全局词乙"], limits: { global: 300, termMin: 2, termMax: 30 } }),
        }),
    })
    挂设置(管理员假.api, { 下载文件: (文件名, 文本) => 下载.push({ 文件名, 文本 }) })
    await 等到(() => 槽("settings-glossary-export") !== null)
    按钮("settings-glossary-export").click()
    expect(下载).toEqual([{ 文件名: "glossary-global.txt", 文本: "全局词甲\n全局词乙\n" }])
  })

  test("[FR-006] 非管理员只读态：导出/导入/清理均禁用", async () => {
    const 只读假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: ["全局词甲"], canManageGlobal: false }),
        }),
    })
    挂设置(只读假.api)
    await 等到(() => 按钮("settings-glossary-save").disabled)
    expect(按钮("settings-glossary-export").disabled).toBe(true)
    expect(按钮("settings-glossary-import").disabled).toBe(true)
    expect(按钮("settings-glossary-cleanup-open").disabled).toBe(true)
  })

  test("[FR-003][FR-010][FR-016] 全局导入预览：非法/超限拦截，合法确认只替换编辑框；读取失败提示", async () => {
    let 文件内容 = "全局甲\n一\n全局乙\n全局丙\n全局丁\n坏 词"
    let 读取失败 = false
    const 假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: ["全局甲"], counts: { global: 1 }, limits: { global: 3, termMin: 2, termMax: 30 } }),
        }),
    })
    挂设置(假.api, {
      读取文件: async () => {
        if (读取失败) throw new Error("read failed")
        return 文件内容
      },
    })
    await 等加载完()
    const 输入框 = 取槽("settings-glossary-import-input")
    expect(输入框 instanceof HTMLInputElement).toBe(true)
    if (!(输入框 instanceof HTMLInputElement)) throw new Error("缺少文件输入")
    const 触发 = () => {
      const 文件 = new File(["ignored"], "terms.txt", { type: "text/plain" })
      Object.defineProperty(输入框, "files", { value: [文件], configurable: true })
      输入框.dispatchEvent(new Event("change", { bubbles: true }))
    }

    触发()
    await 等到(() => 槽("settings-glossary-import-preview") !== null)
    expect(取槽("settings-glossary-import-invalid").textContent).toContain("2 条不合法")
    expect(取槽("settings-glossary-import-over-limit").textContent).toContain("超过上限 3 条")
    expect(按钮("settings-glossary-import-confirm").disabled).toBe(true)
    expect(假.调用.saveGlobal).toHaveLength(0)

    文件内容 = "全局甲\n新全局词\n新全局词\n"
    触发()
    await 等到(() => 槽("settings-glossary-import-invalid") === null)
    expect(取槽("settings-glossary-import-preview").textContent).toContain("共 3 条，去重后 2 条")
    按钮("settings-glossary-import-confirm").click()
    await 等到(() => 槽("settings-glossary-import-preview") === null)
    expect(文本域("settings-glossary-terms").value).toBe("全局甲\n新全局词")
    expect(假.调用.saveGlobal).toHaveLength(0)

    读取失败 = true
    触发()
    await 等到(() => 槽("settings-glossary-error") !== null)
    expect(取槽("settings-glossary-error").textContent).toContain(中文词典["voice.glossary.importFailed"])
  })

  test("[FR-006][FR-011] 全局 90 天未命中清理与恢复：仅传 scope=global、刷新词表并恢复", async () => {
    let 当前词 = ["保留全局词", "旧全局词"]
    const 假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ global: [...当前词], limits: { global: 300, termMin: 2, termMax: 30 } }),
        }),
      unusedGlobal: (days) =>
        Promise.resolve({
          kind: "ok",
          value: {
            days: days ?? 90,
            terms: [{ term: "旧全局词", matchCount: 0, lastMatchedAt: null, timeCreated: 100 }],
          },
        }),
      cleanup: (input) => {
        当前词 = 当前词.filter((词) => !input.terms.includes(词))
        return Promise.resolve({ kind: "ok", value: { scope: "global", cleaned: [...input.terms] } })
      },
      restore: (input) => {
        当前词 = [...当前词, ...input.terms]
        return Promise.resolve({ kind: "ok", value: { scope: "global", restored: [...input.terms] } })
      },
    })
    挂设置(假.api)
    await 等加载完()

    const 清理钮 = 按钮("settings-glossary-cleanup-open")
    expect(清理钮.disabled).toBe(false)
    输入(文本域("settings-glossary-terms"), "保留全局词\n未保存词")
    await 等到(() => 清理钮.disabled)
    expect(清理钮.getAttribute("title") === null).toBe(true)
    输入(文本域("settings-glossary-terms"), "保留全局词\n旧全局词")
    await 等到(() => !清理钮.disabled)

    清理钮.click()
    await 等到(() => 槽("settings-glossary-cleanup-list") !== null)
    expect(假.调用.unusedGlobal).toEqual([90])
    expect(取槽("settings-glossary-cleanup-item").textContent).toContain("旧全局词")
    按钮("settings-glossary-cleanup-confirm").click()
    await 等到(() => 槽("settings-glossary-restore") !== null)
    expect(假.调用.cleanup).toEqual([{ scope: "global", projectId: undefined, terms: ["旧全局词"] }])
    expect(文本域("settings-glossary-terms").value).toBe("保留全局词")

    按钮("settings-glossary-restore").click()
    await 等到(() => 槽("settings-glossary-restore") === null)
    expect(假.调用.restore).toEqual([{ scope: "global", projectId: undefined, terms: ["旧全局词"] }])
    expect(文本域("settings-glossary-terms").value).toBe("保留全局词\n旧全局词")
  })
})


describe("032 界面修复 · 全局设置计数、操作说明与可滚动布局", () => {
  test("[FR-008][FR-015] 全局计数与实时编辑数使用快照限额 1000", async () => {
    const 六词 = ["甲词", "乙词", "丙词", "丁词", "戊词", "己词"]
    const 假 = 建假API({
      global: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({
            global: 六词,
            counts: { global: 6 },
            limits: { global: 1000, termMin: 2, termMax: 30 },
          }),
        }),
    })
    挂设置(假.api)
    await 等加载完()
    expect(取槽("settings-glossary-counts").textContent).toBe(
      中文词典["settings.glossary.counts"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
    )
    expect(取槽("settings-glossary-live-count").textContent).toBe(
      中文词典["voice.glossary.liveCount"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
    )
  })

  test("[FR-008] 全局导出/导入/清理按钮套 TooltipV2 说明，无原生 title；未保存编辑时清理禁用", async () => {
    const 假 = 建假API()
    挂设置(假.api)
    await 等加载完()
    for (const 名 of ["settings-glossary-export", "settings-glossary-import", "settings-glossary-cleanup-open"]) {
      const 钮 = 按钮(名)
      expect(钮.closest("[data-component='tooltip-v2-trigger']") === null).toBe(false)
      expect(钮.getAttribute("title") === null).toBe(true)
    }
    输入(文本域("settings-glossary-terms"), "新增未保存词")
    await 等到(() => 按钮("settings-glossary-cleanup-open").disabled)
    expect(按钮("settings-glossary-cleanup-open").getAttribute("title") === null).toBe(true)
  })

  test("[FR-008] 设置页内容区独立滚动、文本框固定高度自带垂直滚动条", async () => {
    const 假 = 建假API()
    挂设置(假.api)
    await 等加载完()
    const 根 = 取槽("settings-glossary")
    expect(根.className).toContain("h-full")
    expect(根.className).toContain("min-h-0")
    const 内容区 = 根.querySelector<HTMLElement>(".settings-v2-tab-body")
    expect(内容区 === null).toBe(false)
    expect(内容区!.className).toContain("overflow-y-auto")
    expect(内容区!.className).toContain("min-h-0")
    const 框 = 文本域("settings-glossary-terms")
    expect(框.className).toContain("h-52")
    expect(框.className).toContain("resize-none")
    expect(框.className).toContain("overflow-y-auto")
    expect(框.className).toContain("scrollbar-width:auto")
  })
})
