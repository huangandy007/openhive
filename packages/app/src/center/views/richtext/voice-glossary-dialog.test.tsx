/**
 * 语音专有名词弹窗（032 T009 / 契约 glossary-ui.md §1.2、§3、§4 / FR-009、FR-010、FR-011、FR-013、FR-016）。
 *
 * 用假 `GlossaryApi` 驱动（不碰网络 / STT / WS）；真实 `DialogProvider` + `LanguageProvider`（zh）+
 * 真实 `ToastRegion`。判据：
 * - 打开即调 `api.project(projectId)`，加载中禁止编辑/保存；成功后渲染项目词表 / 全局词表 / 计数；
 * - 缺 projectId 显示定位失败且不调 API；加载失败显示通用错误；`canManageProject=false` 只读；
 * - 保存仅切分（换行/中英文逗号/顿号）+ trim + 去空项，不在前端复制长度/字符/数量校验；
 * - 保存成功关闭弹窗并 toast；失败保留输入、显示错误、不关闭；保存中不可重复提交；
 * - 取消关闭且不保存；不写 localStorage/sessionStorage/IndexedDB。
 *
 * 「不存在」一律断布尔或 `=== null`（`LEARNINGS #013-12`）；轮询等条件不写死 sleep（`#006-31`）。
 */

import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { DialogProvider, useDialog } from "@opencode-ai/ui/context/dialog"
import { toaster } from "@opencode-ai/ui/toast"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider, loadLocaleDict } from "@/context/language"
import { PlatformProvider, type Platform } from "@/context/platform"
import { dict as 中文词典 } from "@/i18n/zh"
import { setV2Toast, ToastRegion } from "@/utils/toast"
import type {
  GlossaryApi,
  GlossaryCleanupResult,
  GlossaryMutationInput,
  GlossaryRestoreResult,
  GlossaryResult,
  GlossarySnapshot,
  ProjectUnusedGlossarySnapshot,
} from "@/voice/glossary-api"
import { VoiceGlossaryDialog, type VoiceGlossaryDialogProps } from "./voice-glossary-dialog"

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

function 快照(覆盖: Partial<GlossarySnapshot> = {}): GlossarySnapshot {
  const 项目词 = 覆盖.project ?? ["循证行动", "无淡季"]
  const 全局词 = 覆盖.global ?? ["证据行动组织", "帕克兰"]
  const 生效词 = 覆盖.effective ?? [...项目词, ...全局词]
  return {
    projectId: "proj-1",
    project: 项目词,
    global: 全局词,
    effective: 生效词,
    limits: { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 },
    counts: { project: 项目词.length, global: 全局词.length, effective: 生效词.length },
    canManageProject: true,
    canManageGlobal: false,
    ...覆盖,
  }
}

interface 假API调用 {
  project: string[]
  saveProject: Array<{ projectId: string; terms: string[] }>
  global: number
  saveGlobal: number
  unusedProject: Array<{ projectId: string; days: number | undefined }>
  cleanup: Array<{ scope: "project" | "global"; projectId: string | undefined; terms: string[] }>
  restore: Array<{ scope: "project" | "global"; projectId: string | undefined; terms: string[] }>
}

function 建假API(
  覆盖: {
    project?: (projectId: string) => Promise<GlossaryResult<GlossarySnapshot>>
    saveProject?: (projectId: string, terms: readonly string[]) => Promise<GlossaryResult<GlossarySnapshot>>
    unusedProject?: (
      projectId: string,
      days?: number,
    ) => Promise<GlossaryResult<ProjectUnusedGlossarySnapshot>>
    cleanup?: (input: GlossaryMutationInput) => Promise<GlossaryResult<GlossaryCleanupResult>>
    restore?: (input: GlossaryMutationInput) => Promise<GlossaryResult<GlossaryRestoreResult>>
  } = {},
): { api: GlossaryApi; 调用: 假API调用 } {
  const 调用: 假API调用 = {
    project: [],
    saveProject: [],
    global: 0,
    saveGlobal: 0,
    unusedProject: [],
    cleanup: [],
    restore: [],
  }
  const 成功 = () => Promise.resolve<GlossaryResult<GlossarySnapshot>>({ kind: "ok", value: 快照() })
  const api: GlossaryApi = {
    project(projectId) {
      调用.project.push(projectId)
      return (覆盖.project ?? 成功)(projectId)
    },
    saveProject(projectId, terms) {
      调用.saveProject.push({ projectId, terms: [...terms] })
      return (覆盖.saveProject ?? 成功)(projectId, terms)
    },
    global() {
      调用.global++
      return Promise.resolve({ kind: "failed" })
    },
    saveGlobal() {
      调用.saveGlobal++
      return Promise.resolve({ kind: "failed" })
    },
    unusedProject(projectId, days) {
      调用.unusedProject.push({ projectId, days })
      return (
        覆盖.unusedProject ??
        (() => Promise.resolve<GlossaryResult<ProjectUnusedGlossarySnapshot>>({ kind: "failed" }))
      )(projectId, days)
    },
    unusedGlobal() {
      return Promise.resolve({ kind: "failed" })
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

function 触发器(props: { 内容: () => JSX.Element }) {
  const 对话框 = useDialog()
  return (
    <button type="button" data-slot="打开词表" onClick={() => void 对话框.show(props.内容)}>
      open
    </button>
  )
}

function 挂应用() {
  const 宿主 = document.createElement("div")
  document.body.appendChild(宿主)
  let 已卸 = false
  let 当前弹窗: (() => JSX.Element) | undefined
  const 停 = render(
    () => (
      <PlatformProvider value={假平台}>
        <LanguageProvider locale="zh">
          <DialogProvider>
            <>
              <ToastRegion v2={false} />
              <触发器 内容={() => 当前弹窗!()} />
            </>
          </DialogProvider>
        </LanguageProvider>
      </PlatformProvider>
    ),
    宿主,
  )
  const 卸载 = () => {
    if (已卸) return
    已卸 = true
    停()
    宿主.remove()
  }
  挂过的.push(卸载)
  return {
    宿主,
    打开(弹窗: () => JSX.Element) {
      当前弹窗 = 弹窗
      const 钮 = 宿主.querySelector<HTMLElement>("[data-slot='打开词表']")
      if (钮 === null) throw new Error("缺少打开词表按钮")
      钮.click()
    },
  }
}

const 歇一拍 = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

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

async function 打开(应用: ReturnType<typeof 挂应用>, props: VoiceGlossaryDialogProps) {
  应用.打开(() => <VoiceGlossaryDialog {...props} />)
  await 等到(() => 槽("voice-glossary-dialog") !== null)
}

const 等加载完 = () => 等到(() => 文本域("voice-glossary-project-terms").value.length > 0)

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

describe("VoiceGlossaryDialog", () => {
  test("[FR-009] 打开先显示加载态：加载中禁用编辑/保存，完成后渲染项目词表", async () => {
    const 项目结果 = 延迟<GlossaryResult<GlossarySnapshot>>()
    const 假 = 建假API({ project: () => 项目结果.promise })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等到(() => 槽("voice-glossary-loading") !== null)

    expect(取槽("voice-glossary-loading").textContent).toBe(中文词典["voice.glossary.loading"])
    expect(假.调用.project).toEqual(["proj-1"])
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    expect(文本域("voice-glossary-project-terms").disabled).toBe(true)

    项目结果.兑现({ kind: "ok", value: 快照() })
    await 等到(() => 槽("voice-glossary-loading") === null && 文本域("voice-glossary-project-terms").value.length > 0)

    expect(文本域("voice-glossary-project-terms").value).toBe("循证行动\n无淡季")
    expect(按钮("voice-glossary-save").disabled).toBe(false)
  })

  test("[FR-009][FR-013] 加载成功渲染项目词表与计数/上限（不再显示全局默认表只读区块），无全局写调用", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()

    expect(槽("voice-glossary-dialog") !== null).toBe(true)
    const 编辑框 = 文本域("voice-glossary-project-terms")
    expect(编辑框.value).toBe("循证行动\n无淡季")
    expect(编辑框.readOnly).toBe(false)
    expect(编辑框.getAttribute("placeholder")).toBe(中文词典["voice.glossary.placeholder"])

    expect(槽("voice-glossary-global-terms") === null).toBe(true)
    expect(取槽("voice-glossary-dialog").textContent?.includes("全局默认表（只读继承）") ?? false).toBe(false)

    const 计数 = 取槽("voice-glossary-counts").textContent ?? ""
    expect(计数).toContain("2/1000")
    expect(计数).toContain("4/2000")
    expect(计数).toContain("全局")
    expect(计数).toContain("生效")

    const 保存 = 按钮("voice-glossary-save")
    expect(保存.type).toBe("button")
    expect(保存.disabled).toBe(false)
    const 取消 = 按钮("voice-glossary-cancel")
    expect(取消.type).toBe("button")
    expect(取消.autofocus).toBe(true)
    expect(假.调用.project).toEqual(["proj-1"])
    expect(假.调用.global).toBe(0)
    expect(假.调用.saveGlobal).toBe(0)
  })

  test("[FR-009][FR-013] 缺少 projectId：显示定位失败提示、禁用编辑/保存、不调用 API", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api })
    await 等到(() => 槽("voice-glossary-error") !== null)

    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toBe(中文词典["voice.glossary.projectUnavailable"])
    expect(错误.getAttribute("role")).toBe("alert")
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    expect(文本域("voice-glossary-project-terms").disabled).toBe(true)
    expect(假.调用.project).toEqual([])
    expect(假.调用.saveProject).toEqual([])
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-009][FR-016] 加载失败：显示 loadFailed、编辑/保存禁用、不崩溃", async () => {
    const 假 = 建假API({
      project: () => Promise.resolve({ kind: "failed", status: 500, error: "internal_error" }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等到(() => 槽("voice-glossary-error") !== null)

    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toContain(中文词典["voice.glossary.loadFailed"])
    expect(错误.getAttribute("role")).toBe("alert")
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    expect(文本域("voice-glossary-project-terms").disabled).toBe(true)
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-010][FR-011] owner 编辑保存成功：提交 terms、关闭弹窗并 toast saved", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()
    let 已关闭 = 0

    await 打开(应用, { api: 假.api, projectId: "proj-1", onClose: () => (已关闭++) })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "新的词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["新的词条"] }])
    expect(已关闭).toBe(1)
    expect((document.body.textContent ?? "").includes(中文词典["voice.glossary.saved"])).toBe(true)
  })

  test("[FR-010] 批量粘贴按换行/中英文逗号/顿号切分、trim 并丢弃空项后原样提交", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), " 循证行动 \n无淡季，帕克兰, 证据行动组织、\r\n ， 、 ")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(假.调用.saveProject).toEqual([
      { projectId: "proj-1", terms: ["循证行动", "无淡季", "帕克兰", "证据行动组织"] },
    ])
  })

  test("[FR-010][FR-016] 保存返回 invalid_term：显示具体安全错误、不回显原始正文/词条、保留输入且不关闭", async () => {
    const 假 = 建假API({
      saveProject: () =>
        Promise.resolve({ kind: "failed", status: 400, error: "词条 坏词条 不合法", code: "invalid_term" }),
    })
    const 应用 = 挂应用()
    let 已关闭 = 0

    await 打开(应用, { api: 假.api, projectId: "proj-1", onClose: () => (已关闭++) })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "有效词条\n另一个")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["有效词条", "另一个"] }])
    expect(框.value).toBe("有效词条\n另一个")
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
    expect(已关闭).toBe(0)
    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toContain(中文词典["voice.glossary.invalidTerm"])
    expect(错误.textContent?.includes("词条 坏词条 不合法")).toBe(false)
    expect(错误.textContent?.includes("坏词条")).toBe(false)
    expect(错误.getAttribute("role")).toBe("alert")
    expect(按钮("voice-glossary-save").disabled).toBe(false)
  })

  test("[FR-010][FR-016] 保存返回 too_many_terms：显示带快照上限的翻译文案、不回显原文/词条", async () => {
    const 限快照 = () =>
      快照({ limits: { global: 100, project: 180, effective: 200, termMin: 2, termMax: 30 } })
    const 假 = 建假API({
      project: () => Promise.resolve({ kind: "ok", value: 限快照() }),
      saveProject: () =>
        Promise.resolve({ kind: "failed", status: 409, error: "最多 180 条：敏感词条", code: "too_many_terms" }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "有效词条\n敏感词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toContain(中文词典["voice.glossary.tooManyTerms"].replace("{{limit}}", "180"))
    expect(错误.textContent?.includes("敏感词条")).toBe(false)
    expect(错误.textContent?.includes("最多 180 条：敏感词条")).toBe(false)
    expect(框.value).toBe("有效词条\n敏感词条")
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-010][FR-016] 保存返回 constraint_conflict：显示冲突提示并保留输入", async () => {
    const 假 = 建假API({
      saveProject: () =>
        Promise.resolve({ kind: "failed", status: 409, error: "服务端冲突详情XYZ", code: "constraint_conflict" }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toContain(中文词典["voice.glossary.conflict"])
    expect(错误.textContent?.includes("XYZ")).toBe(false)
    expect(框.value).toBe("新词条")
  })

  test("[FR-010][FR-016] 保存返回未知 code：回退 saveFailed 且不回显原始错误正文", async () => {
    const 假 = 建假API({
      saveProject: () =>
        Promise.resolve({ kind: "failed", status: 500, error: "原始内部错误XYZ", code: "internal_error" }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    const 错误 = 取槽("voice-glossary-error")
    expect(错误.textContent).toContain(中文词典["voice.glossary.saveFailed"])
    expect(错误.textContent?.includes("XYZ")).toBe(false)
  })

  test("[FR-006][FR-011] 保存返回 403 forbidden：转只读、保留输入、显示只读提示且不关闭", async () => {
    const 假 = 建假API({
      saveProject: () => Promise.resolve({ kind: "failed", status: 403, error: "forbidden", code: "forbidden" }),
    })
    const 应用 = 挂应用()
    let 已关闭 = 0

    await 打开(应用, { api: 假.api, projectId: "proj-1", onClose: () => (已关闭++) })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(true)
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    expect(取槽("voice-glossary-error").textContent).toBe(中文词典["voice.glossary.readonlyProject"])
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["新词条"] }])
    expect(已关闭).toBe(0)
  })

  test("[FR-011] 保存前重新拉取最新词表：预取中禁用保存且不提前提交；无漂移时直接保存", async () => {
    const 预取 = 延迟<GlossaryResult<GlossarySnapshot>>()
    let 次数 = 0
    const 假 = 建假API({
      project: () => (次数++ === 0 ? Promise.resolve({ kind: "ok", value: 快照() }) : 预取.promise),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), "新词条")
    const 保存 = 按钮("voice-glossary-save")
    保存.click()

    await 等到(() => 假.调用.project.length === 2)
    expect(保存.disabled).toBe(true)
    expect(假.调用.saveProject).toEqual([])

    预取.兑现({ kind: "ok", value: 快照() })
    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(假.调用.project.length).toBe(2)
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["新词条"] }])
    expect(槽("voice-glossary-overwrite-confirm") === null).toBe(true)
  })

  test("[FR-011] 预取发现漂移：先显示覆盖确认且不保存；确认后提交当前待保存词条", async () => {
    let 次数 = 0
    const 假 = 建假API({
      project: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "ok", value: 快照({ project: ["最新词条"] }) },
        ),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), "我的词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-overwrite-confirm") !== null)
    expect(取槽("voice-glossary-overwrite-confirm").textContent).toContain(
      中文词典["voice.glossary.overwriteConfirm"],
    )
    expect(假.调用.saveProject).toEqual([])
    expect(假.调用.project.length).toBe(2)

    const 确认钮 = 按钮("voice-glossary-overwrite-confirm-button")
    const 取消钮 = 按钮("voice-glossary-overwrite-cancel")
    expect(确认钮.type).toBe("button")
    expect(取消钮.type).toBe("button")
    expect(确认钮.textContent?.trim()).toBe(中文词典["voice.glossary.overwriteConfirmAction"])
    expect(取消钮.textContent?.trim()).toBe(中文词典["voice.glossary.overwriteCancel"])

    确认钮.click()
    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["我的词条"] }])
  })

  test("[FR-011] 漂移确认取消：不保存、保留输入、清除确认且恢复保存", async () => {
    let 次数 = 0
    const 假 = 建假API({
      project: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "ok", value: 快照({ project: ["最新词条"] }) },
        ),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "我的词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-overwrite-confirm") !== null)
    按钮("voice-glossary-overwrite-cancel").click()
    await 等到(() => 槽("voice-glossary-overwrite-confirm") === null)

    expect(假.调用.saveProject).toEqual([])
    expect(框.value).toBe("我的词条")
    expect(框.readOnly).toBe(false)
    expect(按钮("voice-glossary-save").disabled).toBe(false)
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-011] 漂移但提交词与最新词一致：不提示覆盖，直接保存", async () => {
    let 次数 = 0
    const 假 = 建假API({
      project: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照({ project: ["旧词条"] }) }
            : { kind: "ok", value: 快照({ project: ["新词条"] }) },
        ),
      saveProject: () =>
        Promise.resolve({ kind: "ok", value: 快照({ project: ["新词条"], effective: ["新词条", "证据行动组织", "帕克兰"] }) }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等到(() => 文本域("voice-glossary-project-terms").value === "旧词条")
    输入(文本域("voice-glossary-project-terms"), "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(槽("voice-glossary-overwrite-confirm") === null).toBe(true)
    expect(假.调用.saveProject).toEqual([{ projectId: "proj-1", terms: ["新词条"] }])
  })

  test("[FR-011] 预取返回 403：转只读并显示只读提示，不调用保存接口", async () => {
    let 次数 = 0
    const 假 = 建假API({
      project: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "failed", status: 403, error: "forbidden", code: "forbidden" },
        ),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    expect(取槽("voice-glossary-error").textContent).toBe(中文词典["voice.glossary.readonlyProject"])
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(true)
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    expect(假.调用.saveProject).toEqual([])
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-011] 预取失败（非 403）：不保存、保留输入、显示 saveFailed", async () => {
    let 次数 = 0
    const 假 = 建假API({
      project: () =>
        Promise.resolve(
          次数++ === 0
            ? { kind: "ok", value: 快照() }
            : { kind: "failed", status: 500, error: "internal_error" },
        ),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    const 框 = 文本域("voice-glossary-project-terms")
    输入(框, "新词条")
    按钮("voice-glossary-save").click()

    await 等到(() => 槽("voice-glossary-error") !== null)
    expect(取槽("voice-glossary-error").textContent).toContain(中文词典["voice.glossary.saveFailed"])
    expect(框.value).toBe("新词条")
    expect(框.readOnly).toBe(false)
    expect(假.调用.saveProject).toEqual([])
    expect(按钮("voice-glossary-save").disabled).toBe(false)
    expect(槽("voice-glossary-dialog") !== null).toBe(true)
  })

  test("[FR-009] canManageProject=false：文本域只读、保存禁用、显示只读提示，不能越权提交", async () => {
    const 假 = 建假API({
      project: () => Promise.resolve({ kind: "ok", value: 快照({ canManageProject: false }) }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()

    const 框 = 文本域("voice-glossary-project-terms")
    expect(框.readOnly).toBe(true)
    expect(框.disabled).toBe(false)
    expect(按钮("voice-glossary-save").disabled).toBe(true)
    const 提示 = 取槽("voice-glossary-error")
    expect(提示.textContent).toBe(中文词典["voice.glossary.readonlyProject"])
    expect(提示.getAttribute("role")).toBe("alert")

    输入(框, "越权修改")
    按钮("voice-glossary-save").click()
    await Promise.resolve()
    expect(假.调用.saveProject).toEqual([])
  })

  test("[FR-009][FR-013] 取消：关闭弹窗、丢弃未保存编辑、不调用保存 API", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()
    let 已关闭 = 0

    await 打开(应用, { api: 假.api, projectId: "proj-1", onClose: () => (已关闭++) })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), "丢弃我")
    按钮("voice-glossary-cancel").click()

    await 等到(() => 槽("voice-glossary-dialog") === null)
    expect(已关闭).toBe(1)
    expect(假.调用.saveProject).toEqual([])
    expect((document.body.textContent ?? "").includes(中文词典["voice.glossary.saved"])).toBe(false)
  })

  test("[FR-011] 保存中禁用保存按钮，快速重复点击不会二次提交", async () => {
    const 保存结果 = 延迟<GlossaryResult<GlossarySnapshot>>()
    const 假 = 建假API({ saveProject: () => 保存结果.promise })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等加载完()
    输入(文本域("voice-glossary-project-terms"), "新词条")
    const 保存 = 按钮("voice-glossary-save")
    保存.click()

    await 等到(() => 保存.disabled)
    expect(保存.disabled).toBe(true)
    expect(按钮("voice-glossary-cancel").disabled).toBe(true)
    expect(保存.textContent).toContain(中文词典["voice.glossary.saving"])
    保存.click()
    await 歇一拍()
    expect(假.调用.saveProject.length).toBe(1)

    保存结果.兑现({ kind: "ok", value: 快照() })
    await 等到(() => 槽("voice-glossary-dialog") === null)
  })

  test("[FR-009][FR-011] 打开/编辑/保存/关闭不写 localStorage/sessionStorage/IndexedDB", async () => {
    const 假 = 建假API()
    const 应用 = 挂应用()
    // 等 provider 自己的初始化落定后再挂探针，只量弹窗行为。
    await 歇一拍()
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
      await 打开(应用, { api: 假.api, projectId: "proj-1" })
      await 等加载完()
      输入(文本域("voice-glossary-project-terms"), "新词条")
      按钮("voice-glossary-save").click()
      await 等到(() => 槽("voice-glossary-dialog") === null)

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

  test("[FR-009][FR-016] 加载返回 403：转只读并显示只读提示（不是 loadFailed），文本域可读但不可编辑", async () => {
    const 假 = 建假API({
      project: () => Promise.resolve({ kind: "failed", status: 403, error: "forbidden", code: "forbidden" }),
    })
    const 应用 = 挂应用()

    await 打开(应用, { api: 假.api, projectId: "proj-1" })
    await 等到(() => 槽("voice-glossary-error") !== null)

    expect(取槽("voice-glossary-error").textContent).toBe(中文词典["voice.glossary.readonlyProject"])
    const 框 = 文本域("voice-glossary-project-terms")
    expect(框.readOnly).toBe(true)
    expect(框.disabled).toBe(false)
    expect(按钮("voice-glossary-save").disabled).toBe(true)
  })

  test("[FR-009][FR-012] 未注入 api 时默认使用 createGlossaryApi()（请求路径与 same-origin 凭证）", async () => {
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
      const 应用 = 挂应用()
      await 打开(应用, { projectId: "proj-default" })
      await 等到(() => 文本域("voice-glossary-project-terms").value.length > 0)

      expect(调用.length).toBe(1)
      expect(调用[0]?.url).toBe("/openhive/voice/glossary?projectId=proj-default")
      expect(调用[0]?.init?.credentials).toBe("same-origin")
      expect(取槽("voice-glossary-dialog") !== null).toBe(true)
    } finally {
      globalThis.fetch = 原fetch
    }
  })
})

describe("032 扩展 · 编辑限额实时提醒、导出导入与 90 天清理", () => {
  const 新限 = { global: 300, project: 3, effective: 1000, termMin: 2, termMax: 30 } as const

  test("[FR-004][FR-010] 实时数量与上限提醒：超过项目上限时显示警告并禁用保存；删减后恢复", async () => {
    const { api } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ project: ["词甲"], limits: { ...新限 } }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()
    expect(取槽("voice-glossary-live-count").textContent).toBe(
      中文词典["voice.glossary.liveCount"].replace("{{count}}", "1").replace("{{limit}}", "3"),
    )
    expect(按钮("voice-glossary-save").disabled).toBe(false)

    输入(文本域("voice-glossary-project-terms"), "词甲\n词乙\n词丙\n词丁")
    await 等到(() => 槽("voice-glossary-limit-warning") !== null)
    expect(取槽("voice-glossary-limit-warning").textContent).toBe(
      中文词典["voice.glossary.limitWarning"].replace("{{limit}}", "3"),
    )
    expect(取槽("voice-glossary-live-count").textContent).toBe(
      中文词典["voice.glossary.liveCount"].replace("{{count}}", "4").replace("{{limit}}", "3"),
    )
    expect(按钮("voice-glossary-save").disabled).toBe(true)

    输入(文本域("voice-glossary-project-terms"), "词甲\n词乙\n词丙")
    await 等到(() => 槽("voice-glossary-limit-warning") === null)
    expect(按钮("voice-glossary-save").disabled).toBe(false)
  })

  test("[FR-005][FR-015] 项目与全局合并后超过生效上限：显示生效警告但项目未超限仍可保存", async () => {
    const { api } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({
            project: ["项目甲"],
            global: ["全局甲", "全局乙"],
            limits: { global: 300, project: 10, effective: 2, termMin: 2, termMax: 30 },
          }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()
    // 初始项目 1 + 全局 2 = 3 > 生效上限 2，已有生效警告。
    输入(文本域("voice-glossary-project-terms"), "项目甲")
    await 等到(() => 槽("voice-glossary-effective-warning") !== null)
    expect(取槽("voice-glossary-effective-warning").textContent).toBe(
      中文词典["voice.glossary.effectiveWarning"].replace("{{count}}", "3").replace("{{limit}}", "2"),
    )
    expect(按钮("voice-glossary-save").disabled).toBe(false)
  })

  test("[FR-006][FR-010] 导出已保存项目词表为 UTF-8 文本；成员只读仍可导出，导入/清理禁用", async () => {
    const 下载: Array<{ 文件名: string; 文本: string }> = []
    const { api } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ project: ["词甲", "词乙"], canManageProject: false }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, {
      api,
      projectId: "proj-1",
      下载文件: (文件名, 文本) => 下载.push({ 文件名, 文本 }),
    })
    await 等加载完()
    const 导出钮 = 按钮("voice-glossary-export")
    expect(导出钮.disabled).toBe(false)
    导出钮.click()
    expect(下载).toEqual([{ 文件名: "glossary-project-proj-1.txt", 文本: "词甲\n词乙\n" }])
    expect(按钮("voice-glossary-import").disabled).toBe(true)
    expect(按钮("voice-glossary-cleanup-open").disabled).toBe(true)
  })

  test("[FR-003][FR-010][FR-016] 导入预览：先校验/去重/超限拦截，确认后只替换编辑框不自动保存；读取失败提示", async () => {
    let 文件内容 = "词甲\n一\n词乙\n词丙\n词丁\n坏 词"
    let 读取失败 = false
    const { api, 调用 } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ project: ["词甲"], limits: { ...新限 } }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, {
      api,
      projectId: "proj-1",
      读取文件: async () => {
        if (读取失败) throw new Error("read failed")
        return 文件内容
      },
    })
    await 等加载完()
    const 输入框 = 取槽("voice-glossary-import-input")
    expect(输入框 instanceof HTMLInputElement).toBe(true)
    if (!(输入框 instanceof HTMLInputElement)) throw new Error("缺少文件输入")

    const 触发 = (名 = "terms.txt") => {
      const 文件 = new File(["ignored"], 名, { type: "text/plain" })
      Object.defineProperty(输入框, "files", { value: [文件], configurable: true })
      输入框.dispatchEvent(new Event("change", { bubbles: true }))
    }

    触发()
    await 等到(() => 槽("voice-glossary-import-preview") !== null)
    expect(取槽("voice-glossary-import-preview").textContent).toContain("共 6 条，去重后 4 条")
    expect(取槽("voice-glossary-import-invalid").textContent).toContain("2 条不合法")
    expect(取槽("voice-glossary-import-over-limit").textContent).toContain("超过上限 3 条")
    expect(按钮("voice-glossary-import-confirm").disabled).toBe(true)
    expect(调用.saveProject).toHaveLength(0)

    文件内容 = "词甲\n新词甲\n新词甲\n"
    触发("ok.txt")
    await 等到(() => 槽("voice-glossary-import-invalid") === null)
    expect(取槽("voice-glossary-import-preview").textContent).toContain("共 3 条，去重后 2 条")
    expect(按钮("voice-glossary-import-confirm").disabled).toBe(false)
    按钮("voice-glossary-import-confirm").click()
    await 等到(() => 槽("voice-glossary-import-preview") === null)
    expect(文本域("voice-glossary-project-terms").value).toBe("词甲\n新词甲")
    expect(调用.saveProject).toHaveLength(0)

    读取失败 = true
    触发("bad.txt")
    await 等到(() => 槽("voice-glossary-error") !== null)
    expect(取槽("voice-glossary-error").textContent).toContain(中文词典["voice.glossary.importFailed"])
  })

  test("[FR-006][FR-011] 90 天未命中清理与恢复：确认后调用清理、刷新词表、展示恢复入口并恢复", async () => {
    let 当前词 = ["保留词", "旧词甲", "旧词乙"]
    const { api, 调用 } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ project: [...当前词], limits: { ...新限, project: 1000 } }),
        }),
      unusedProject: () =>
        Promise.resolve({
          kind: "ok",
          value: {
            projectId: "proj-1",
            days: 90,
            terms: [
              { term: "旧词甲", matchCount: 0, lastMatchedAt: null, timeCreated: 100 },
              { term: "旧词乙", matchCount: 2, lastMatchedAt: 1700000000, timeCreated: 100 },
            ],
          },
        }),
      cleanup: (input) => {
        当前词 = 当前词.filter((词) => !input.terms.includes(词))
        return Promise.resolve({
          kind: "ok",
          value: { scope: "project", cleaned: [...input.terms] },
        })
      },
      restore: (input) => {
        当前词 = [...当前词, ...input.terms]
        return Promise.resolve({
          kind: "ok",
          value: { scope: "project", restored: [...input.terms] },
        })
      },
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()

    按钮("voice-glossary-cleanup-open").click()
    await 等到(() => 槽("voice-glossary-cleanup-list") !== null)
    expect(调用.unusedProject).toEqual([{ projectId: "proj-1", days: 90 }])
    const 项 = Array.from(document.querySelectorAll<HTMLElement>("[data-slot='voice-glossary-cleanup-item']"))
    expect(项.map((元素) => 元素.textContent ?? "")).toEqual([
      "旧词甲从未命中",
      "旧词乙最近命中 2023-11-14",
    ])
    const 确认 = 按钮("voice-glossary-cleanup-confirm")
    expect(确认.textContent).toBe(中文词典["voice.glossary.cleanupConfirm"].replace("{{count}}", "2"))
    确认.click()

    await 等到(() => 槽("voice-glossary-restore") !== null)
    expect(调用.cleanup).toEqual([
      { scope: "project", projectId: "proj-1", terms: ["旧词甲", "旧词乙"] },
    ])
    expect(槽("voice-glossary-cleanup-panel") === null).toBe(true)
    expect(文本域("voice-glossary-project-terms").value).toBe("保留词")
    expect(按钮("voice-glossary-restore").textContent).toBe(
      中文词典["voice.glossary.restore"].replace("{{count}}", "2"),
    )

    按钮("voice-glossary-restore").click()
    await 等到(() => 槽("voice-glossary-restore") === null)
    expect(调用.restore).toEqual([
      { scope: "project", projectId: "proj-1", terms: ["旧词甲", "旧词乙"] },
    ])
    expect(文本域("voice-glossary-project-terms").value).toBe("保留词\n旧词甲\n旧词乙")
  })

  test("[FR-009][FR-011] 有未保存编辑时禁用清理并提示先保存/撤销；无未命中时显示空态", async () => {
    const { api, 调用 } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ project: ["词甲"], limits: { ...新限, project: 1000 } }),
        }),
      unusedProject: () => Promise.resolve({ kind: "ok", value: { projectId: "proj-1", days: 90, terms: [] } }),
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()

    const 清理钮 = 按钮("voice-glossary-cleanup-open")
    expect(清理钮.disabled).toBe(false)
    输入(文本域("voice-glossary-project-terms"), "词甲\n新词")
    await 等到(() => 清理钮.disabled)
    expect(清理钮.getAttribute("title") === null).toBe(true)
    输入(文本域("voice-glossary-project-terms"), "词甲")
    await 等到(() => !清理钮.disabled)

    清理钮.click()
    await 等到(() => 槽("voice-glossary-cleanup-empty") !== null)
    expect(取槽("voice-glossary-cleanup-empty").textContent).toBe(中文词典["voice.glossary.cleanupEmpty"])
    expect(槽("voice-glossary-cleanup-confirm") === null).toBe(true)
    expect(调用.unusedProject.every((调用项) => 调用项.days === 90)).toBe(true)
  })
})


describe("032 界面修复 · 计数限额、操作说明与可滚动布局", () => {
  test("[FR-004][FR-015] 计数与实时编辑数使用快照限额（全局 1000 / 项目 1000 / 生效 2000）", async () => {
    const 六词 = ["甲词", "乙词", "丙词", "丁词", "戊词", "己词"]
    const { api } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({
            project: 六词,
            global: [],
            effective: 六词,
            limits: { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 },
          }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()
    expect(取槽("voice-glossary-counts").textContent).toBe(
      中文词典["voice.glossary.counts"]
        .replace("{{project}}", "6")
        .replace("{{projectLimit}}", "1000")
        .replace("{{global}}", "0")
        .replace("{{globalLimit}}", "1000")
        .replace("{{effective}}", "6")
        .replace("{{effectiveLimit}}", "2000"),
    )
    expect(取槽("voice-glossary-live-count").textContent).toBe(
      中文词典["voice.glossary.liveCount"].replace("{{count}}", "6").replace("{{limit}}", "1000"),
    )
  })

  test("[FR-010] 导出/导入/清理按钮套 TooltipV2 说明；未保存编辑时清理按钮无原生 title 且禁用", async () => {
    const { api } = 建假API({
      project: () =>
        Promise.resolve({
          kind: "ok",
          value: 快照({ limits: { global: 1000, project: 1000, effective: 2000, termMin: 2, termMax: 30 } }),
        }),
    })
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()
    for (const 名 of ["voice-glossary-export", "voice-glossary-import", "voice-glossary-cleanup-open"]) {
      const 钮 = 按钮(名)
      expect(钮.closest("[data-component='tooltip-v2-trigger']") === null).toBe(false)
      expect(钮.getAttribute("title") === null).toBe(true)
    }
    输入(文本域("voice-glossary-project-terms"), "循证行动\n未保存新词")
    const 清理钮 = 按钮("voice-glossary-cleanup-open")
    await 等到(() => 清理钮.disabled)
    expect(清理钮.getAttribute("title") === null).toBe(true)
  })

  test("[FR-009] 弹窗为限高可滚动布局：文本框固定高度并自带垂直滚动条，body 可滚动", async () => {
    const { api } = 建假API()
    const 应用 = 挂应用()
    await 打开(应用, { api, projectId: "proj-1" })
    await 等加载完()
    const 根 = document.querySelector<HTMLElement>("[data-component='dialog-v2']")
    expect(根 === null).toBe(false)
    expect(根!.hasAttribute("data-fit")).toBe(true)
    const 容器 = document.querySelector<HTMLElement>("[data-component='dialog-v2'] [data-slot='dialog-container']")
    expect(容器 === null).toBe(false)
    expect(容器!.className).toContain("max-h-[calc(100vh-48px)]")
    const 体 = document.querySelector<HTMLElement>("[data-slot='dialog-body']")
    expect(体 === null).toBe(false)
    expect(体!.className).toContain("overflow-y-auto")
    expect(体!.className).toContain("pb-1")
    const 框 = 文本域("voice-glossary-project-terms")
    expect(框.className).toContain("h-52")
    expect(框.className).toContain("resize-none")
    expect(框.className).toContain("overflow-y-auto")
    expect(框.className).toContain("scrollbar-width:auto")
  })
})
