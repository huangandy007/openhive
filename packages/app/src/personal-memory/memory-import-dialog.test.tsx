/**
 * 027 · 导入记忆弹窗（T017 / C-UI-8 / C-UI-9 / FR-051）。
 *
 * 复用既有 `DialogV2` + `useDialog()` 弹窗壳（不新造全屏模态）：
 * 选包 → `validate` → 摘要与警告 → **二次确认** → `commit` → 回滚点。
 * - 二次确认前绝不调用 `commit`；
 * - 校验失败展示可定位错误列表（路径 + 说明），不显示摘要 / 确认按钮；
 * - 提交失败保留已校验摘要与警告、显示错误、不显示完成 / 回滚点；
 * - 取消不改动任何数据。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { DialogProvider, useDialog } from "@opencode-ai/ui/context/dialog"
import { render } from "solid-js/web"
import type {
  ImportCommitResult,
  ImportSummary,
  ImportValidation,
  ImportValidationError,
  MemoryApi,
  MemoryOutcome,
} from "./memory-api"
import { MemoryImportDialog, type MemoryImportDialogProps } from "./memory-import-dialog"

const 挂过的: Array<() => void> = []

afterEach(() => {
  while (挂过的.length) 挂过的.pop()!()
  document.body.innerHTML = ""
})

const 取 = <T extends HTMLElement = HTMLElement>(slot: string) =>
  document.body.querySelector<T>(`[data-slot="${slot}"]`)
const 取全部 = <T extends HTMLElement = HTMLElement>(slot: string) =>
  [...document.body.querySelectorAll<T>(`[data-slot="${slot}"]`)]
const 文 = (node: Element | null) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()

async function 等(条件: () => boolean, 上限 = 80) {
  for (let i = 0; i < 上限; i += 1) {
    if (条件()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
  throw new Error("等待界面更新超时")
}

const 弹窗在 = () => 取("memory-import-dialog") !== null

const 等它没了 = async (上限 = 25) => {
  for (let i = 0; i < 上限 && 弹窗在(); i += 1) await new Promise((r) => setTimeout(r, 20))
  return !弹窗在()
}

function 触发器(props: MemoryImportDialogProps) {
  const dialog = useDialog()
  return (
    <button
      data-slot="open-import"
      onClick={() => dialog.show(() => <MemoryImportDialog {...props} />)}
    >
      开
    </button>
  )
}

async function 打开(props: MemoryImportDialogProps) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <DialogProvider>{触发器(props)}</DialogProvider>, host)
  挂过的.push(() => {
    dispose()
    host.remove()
  })
  const 按钮 = host.querySelector<HTMLButtonElement>("[data-slot='open-import']")
  expect(按钮 !== null).toBe(true)
  按钮!.click()
  await 等(() => 弹窗在())
}

function 选文件(name = "记忆导出.zip") {
  const 输入 = 取<HTMLInputElement>("memory-import-file")
  expect(输入 !== null).toBe(true)
  expect(输入!.type).toBe("file")
  Object.defineProperty(输入, "files", {
    configurable: true,
    value: [new File(["PK-记忆导出-内容"], name, { type: "application/zip" })],
  })
  输入!.dispatchEvent(new Event("change", { bubbles: true }))
}

const 摘要: ImportSummary = {
  entries: 12,
  rules: 5,
  memories: 7,
  pending: 3,
  archived: 2,
  conflicts: 1,
}

const 校验结果 = (overrides: Partial<ImportValidation> = {}): MemoryOutcome<ImportValidation> => ({
  kind: "ok",
  value: {
    importId: "imp_batch_001",
    summary: 摘要,
    warnings: ["有 1 条旧版本记录会被归档", "有 2 条待确认提议需要重新确认"],
    expiresAt: "2026-12-21T12:00:00.000Z",
    ...overrides,
  },
})

const 提交结果 = (rollbackId = "rb_20261220_0001"): MemoryOutcome<ImportCommitResult> => ({
  kind: "ok",
  value: { importId: "imp_batch_001", rollbackId, summary: 摘要 },
})

interface 替身选项 {
  readonly validate?: (file: File) => Promise<MemoryOutcome<ImportValidation>>
  readonly commit?: (importId: string) => Promise<MemoryOutcome<ImportCommitResult>>
}

function 造替身(选项: 替身选项 = {}) {
  const 调用: string[] = []
  const 校验文件: string[] = []
  const api: Pick<MemoryApi, "validateImport" | "commitImport"> = {
    validateImport: async (file) => {
      调用.push("validate")
      校验文件.push(file.name)
      return 选项.validate ? 选项.validate(file) : 校验结果()
    },
    commitImport: async (importId) => {
      调用.push(`commit:${importId}`)
      return 选项.commit ? 选项.commit(importId) : 提交结果()
    },
  }
  return { api, 调用, 校验文件 }
}

describe("MemoryImportDialog 校验与二次确认（C-UI-8 / FR-051）", () => {
  test("选包后只调 validate：展示摘要与警告；二次确认前不调 commit，确认后才提交并展示回滚点", async () => {
    const { api, 调用, 校验文件 } = 造替身()
    let 导入回调次数 = 0
    await 打开({ api, onImported: () => { 导入回调次数 += 1 } })

    expect(文(取("memory-import-title"))).toBe("导入记忆")
    expect(取("memory-import-file") !== null).toBe(true)
    expect(取("memory-import-summary") === null).toBe(true)

    选文件("我的记忆-20261220.zip")
    await 等(() => 取("memory-import-summary") !== null)

    expect(调用).toEqual(["validate"])
    expect(校验文件).toEqual(["我的记忆-20261220.zip"])
    expect(文(取("memory-import-summary"))).toContain("条目 12 · 待确认 3 · 归档 2")
    expect(文(取("memory-import-summary"))).toContain("规矩 5 · 资料 7 · 冲突 1")
    const 警告 = 取全部("memory-import-warning")
    expect(警告.length).toBe(2)
    expect(文(警告[0]!)).toBe("有 1 条旧版本记录会被归档")
    expect(文(警告[1]!)).toBe("有 2 条待确认提议需要重新确认")
    expect(文(取<HTMLButtonElement>("memory-import-confirm"))).toBe("确认导入")
    expect(文(取<HTMLButtonElement>("memory-import-cancel"))).toBe("取消")
    expect(文(取("memory-import-confirm-note")).includes("回滚点")).toBe(true)

    // 二次确认：等待一段时间后仍然没有 commit
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(调用).toEqual(["validate"])
    expect(取("memory-import-done") === null).toBe(true)
    expect(导入回调次数).toBe(0)

    取<HTMLButtonElement>("memory-import-confirm")!.click()
    await 等(() => 取("memory-import-done") !== null)

    expect(调用).toEqual(["validate", "commit:imp_batch_001"])
    expect(文(取("memory-import-done"))).toContain("导入完成")
    expect(文(取("memory-import-rollback"))).toBe("回滚点：rb_20261220_0001")
    expect(导入回调次数).toBe(1)
    expect(取("memory-import-error") === null).toBe(true)
  })

  test("校验失败（invalid_export）：展示可定位错误列表，不显示摘要 / 确认按钮、不调 commit", async () => {
    const 错误们: ImportValidationError[] = [
      { path: "rules/iron_rule.md", code: "bad_frontmatter", message: "开头信息缺失" },
      { path: "entries/pm_a.md", code: "invalid_kind", message: "类别无法识别" },
    ]
    const { api, 调用 } = 造替身({
      validate: async () => ({
        kind: "rejected",
        code: "invalid_export",
        error: "导出包校验失败",
        errors: 错误们,
      }),
    })
    await 打开({ api })

    选文件("坏包.zip")
    await 等(() => 取("memory-import-errors") !== null)

    expect(调用).toEqual(["validate"])
    expect(文(取("memory-import-error-title"))).toBe("导出包校验失败")
    const 行 = 取全部("memory-import-error-item")
    expect(行.length).toBe(2)
    expect(文(行[0]!)).toContain("rules/iron_rule.md")
    expect(文(行[0]!)).toContain("开头信息缺失")
    expect(文(行[1]!)).toContain("entries/pm_a.md")
    expect(文(行[1]!)).toContain("类别无法识别")
    expect(取("memory-import-summary") === null).toBe(true)
    expect(取<HTMLButtonElement>("memory-import-confirm") === null).toBe(true)
    expect(取("memory-import-done") === null).toBe(true)
  })

  test("校验其他失败（如 too_large）：显示服务端错误文案，不显示摘要与确认按钮", async () => {
    const { api, 调用 } = 造替身({
      validate: async () => ({
        kind: "rejected",
        code: "too_large",
        error: "导出包超过大小限制",
      }),
    })
    await 打开({ api })

    选文件("太大.zip")
    await 等(() => 取("memory-import-error") !== null)

    expect(调用).toEqual(["validate"])
    expect(文(取("memory-import-error"))).toBe("导出包超过大小限制")
    expect(取("memory-import-summary") === null).toBe(true)
    expect(取<HTMLButtonElement>("memory-import-confirm") === null).toBe(true)
  })

  test("重新选包校验失败：清掉旧摘要与确认按钮，不能拿旧批次提交", async () => {
    let 第几次 = 0
    const { api, 调用 } = 造替身({
      validate: async () => {
        第几次 += 1
        if (第几次 === 1) return 校验结果()
        return {
          kind: "rejected",
          code: "invalid_export",
          error: "导出包校验失败",
          errors: [{ path: "manifest.json", code: "bad_manifest", message: "缺少清单" }],
        }
      },
    })
    await 打开({ api })

    选文件("好包.zip")
    await 等(() => 取("memory-import-summary") !== null)
    选文件("坏包.zip")
    await 等(() => 取("memory-import-errors") !== null)

    expect(调用).toEqual(["validate", "validate"])
    expect(取("memory-import-summary") === null).toBe(true)
    expect(取<HTMLButtonElement>("memory-import-confirm") === null).toBe(true)
    expect(文(取("memory-import-error-item"))).toContain("缺少清单")
  })
})

describe("MemoryImportDialog 提交失败与取消（失败不改展示、取消不写数据）", () => {
  test("commit 失败：保留摘要与警告、显示错误、不显示完成 / 回滚点、不回调；重试成功", async () => {
    let 提交次数 = 0
    const { api, 调用 } = 造替身({
      commit: async (importId) => {
        提交次数 += 1
        if (提交次数 === 1) {
          return { kind: "rejected", code: "write_failed", error: "写入失败，已恢复原数据" }
        }
        return 提交结果("rb_retry_0002")
      },
    })
    let 导入回调次数 = 0
    await 打开({ api, onImported: () => { 导入回调次数 += 1 } })

    选文件("记忆导出.zip")
    await 等(() => 取("memory-import-summary") !== null)
    取<HTMLButtonElement>("memory-import-confirm")!.click()
    await 等(() => 取("memory-import-error") !== null)

    expect(调用).toEqual(["validate", "commit:imp_batch_001"])
    expect(文(取("memory-import-error"))).toBe("写入失败，已恢复原数据")
    expect(取("memory-import-error")!.getAttribute("role")).toBe("alert")
    // 「失败不改展示」：已校验摘要与警告原样保留，确认按钮仍可重试
    expect(文(取("memory-import-summary"))).toContain("条目 12 · 待确认 3 · 归档 2")
    expect(取全部("memory-import-warning").length).toBe(2)
    expect(取("memory-import-done") === null).toBe(true)
    expect(取("memory-import-rollback") === null).toBe(true)
    expect(导入回调次数).toBe(0)
    const 确认 = 取<HTMLButtonElement>("memory-import-confirm")
    expect(确认 !== null).toBe(true)
    expect(确认!.disabled).toBe(false)

    确认!.click()
    await 等(() => 取("memory-import-done") !== null)
    expect(调用).toEqual(["validate", "commit:imp_batch_001", "commit:imp_batch_001"])
    expect(文(取("memory-import-rollback"))).toBe("回滚点：rb_retry_0002")
    expect(导入回调次数).toBe(1)
  })

  test("取消：校验通过后点取消不调 commit，通知 onCancel 并关闭弹窗", async () => {
    const { api, 调用 } = 造替身()
    let 取消次数 = 0
    await 打开({ api, onCancel: () => { 取消次数 += 1 } })

    选文件("记忆导出.zip")
    await 等(() => 取("memory-import-summary") !== null)
    取<HTMLButtonElement>("memory-import-cancel")!.click()
    await 等(() => 取消次数 === 1)

    expect(调用).toEqual(["validate"])
    expect(取("memory-import-done") === null).toBe(true)
    expect(await 等它没了()).toBe(true)
  })

  test("尚未选包就取消：一次接口都不调用", async () => {
    const { api, 调用 } = 造替身()
    await 打开({ api })
    取<HTMLButtonElement>("memory-import-cancel")!.click()
    expect(await 等它没了()).toBe(true)
    expect(调用).toEqual([])
  })

  test("提交进行中重复点击只提交一次", async () => {
    let 解决问题: ((value: MemoryOutcome<ImportCommitResult>) => void) | undefined
    const 在飞 = new Promise<MemoryOutcome<ImportCommitResult>>((resolve) => {
      解决问题 = resolve
    })
    const { api, 调用 } = 造替身({ commit: async () => 在飞 })
    await 打开({ api })

    选文件("记忆导出.zip")
    await 等(() => 取("memory-import-summary") !== null)
    const 确认 = 取<HTMLButtonElement>("memory-import-confirm")!
    确认.click()
    确认.click()
    await 等(() => 确认.disabled)

    expect(调用.filter((x) => x.startsWith("commit:")).length).toBe(1)
    expect(取("memory-import-done") === null).toBe(true)

    解决问题!(提交结果())
    await 等(() => 取("memory-import-done") !== null)
    expect(调用.filter((x) => x.startsWith("commit:")).length).toBe(1)
    expect(文(取("memory-import-rollback"))).toBe("回滚点：rb_20261220_0001")
  })

  test("弹窗内容超高时封顶到视口高度、由 body 纵向滚动：底部确认/取消按钮不被裁掉", async () => {
    const { api } = 造替身()
    await 打开({ api })

    const 容器 = 取("dialog-container")!
    expect(容器.classList.contains("max-h-[calc(100vh-2rem)]")).toBe(true)
    const 体 = 取("dialog-body")!
    expect(体.classList.contains("!overflow-y-auto")).toBe(true)
    expect(体.classList.contains("min-h-0")).toBe(true)
  })
})
