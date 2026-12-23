/**
 * 028 · 浏览器写工具确认卡 metadata 形状校验（T012 / FR-010 / data-model §3.2）。
 *
 * 前端不能 import 后端 `@opencode-ai/auth`（包边界），故在 app 内保留一份**形状逐字段一致**的
 * 严格校验；本文件钉住「合法 → 规范化对象、非法 → undefined（回落原权限 dock）」。
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { BROWSER_WRITE_OPERATIONS, readBrowserWriteMetadata } from "./write-payload"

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

describe("readBrowserWriteMetadata 合法形状（FR-010 / data-model §3.2）", () => {
  test("合法 openhive_browser：返回规范化对象，字段逐一保留", () => {
    const 载荷 = 合法载荷()
    const 结果 = readBrowserWriteMetadata({ openhive_browser: 载荷 })
    expect(结果).toEqual({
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
  })

  test("operation 闭集五个值全部接受", () => {
    for (const operation of BROWSER_WRITE_OPERATIONS) {
      const 结果 = readBrowserWriteMetadata({
        openhive_browser: { ...合法载荷(), operation },
      })
      expect(结果?.operation).toBe(operation)
    }
    expect([...BROWSER_WRITE_OPERATIONS]).toEqual(["create", "update", "delete", "submit", "confirm"])
  })

  test("snapshotId 缺省 / null 归一为 null；空白必填串被 trim；before/after 保留原样", () => {
    const 缺省 = 合法载荷() as Record<string, unknown>
    delete 缺省.snapshotId
    expect(readBrowserWriteMetadata({ openhive_browser: 缺省 })?.snapshotId).toBe(null)

    const 结果 = readBrowserWriteMetadata({
      openhive_browser: {
        ...合法载荷(),
        system: "  sys-1  ",
        object: " 对象 ",
        target: " ref ",
        basis: " 依据 ",
        snapshotId: " snap ",
        changes: [{ field: " 字段 ", before: " 旧 ", after: " 新 " }],
      },
    })
    expect(结果).toEqual({
      system: "sys-1",
      object: "对象",
      operation: "create",
      target: "ref",
      changes: [{ field: "字段", before: " 旧 ", after: " 新 " }],
      basis: "依据",
      snapshotId: "snap",
    })
  })

  test("空的 changes 数组合法（click_write_button 无字段变更）", () => {
    const 结果 = readBrowserWriteMetadata({ openhive_browser: { ...合法载荷(), changes: [] } })
    expect(结果?.changes).toEqual([])
  })

  test("不原地修改入参，metadata 里的其他键不影响解析", () => {
    const 载荷 = 合法载荷()
    const 原样 = JSON.stringify(载荷)
    const metadata = { trace: "x", openhive_browser: 载荷 }
    readBrowserWriteMetadata(metadata)
    expect(JSON.stringify(载荷)).toBe(原样)
    expect(readBrowserWriteMetadata({ openhive_browser: 载荷 })?.system).toBe("zj-suspect")
  })
})

describe("与 @opencode-ai/auth 共享写载荷样本矩阵（FR-010：防跨包校验漂移）", () => {
  interface MatrixCase {
    readonly name: string
    readonly input: unknown
    readonly expected?: unknown
  }
  const parsed: unknown = JSON.parse(
    readFileSync(
      resolve(
        import.meta.dir,
        "../../../../docs/superpowers/specs/028-browser-automation/fixtures/write-payload-matrix.json",
      ),
      "utf8",
    ),
  )
  const fixture = parsed as { valid: MatrixCase[]; invalid: MatrixCase[] }

  test("FR-010 共享矩阵：合法样本规范化结果与 auth 侧期望一致", () => {
    expect(fixture.valid.length).toBeGreaterThan(0)
    for (const item of fixture.valid) {
      expect(readBrowserWriteMetadata({ openhive_browser: item.input }) as unknown).toEqual(item.expected)
    }
  })

  test("FR-010 共享矩阵：非法样本一律返回 undefined", () => {
    expect(fixture.invalid.length).toBeGreaterThan(0)
    for (const item of fixture.invalid) {
      expect(readBrowserWriteMetadata({ openhive_browser: item.input }) === undefined).toBe(true)
    }
  })
})

describe("readBrowserWriteMetadata 非法/缺失形状一律 undefined（回落原权限 dock）", () => {
  const 非法: Array<[string, unknown]> = [
    ["metadata 不是对象（null）", null],
    ["metadata 不是对象（字符串）", "openhive_browser"],
    ["metadata 不是对象（数组）", []],
    ["缺少 openhive_browser", {}],
    ["openhive_browser 为 null", { openhive_browser: null }],
    ["openhive_browser 为数组", { openhive_browser: [] }],
    ["未知顶层字段", { openhive_browser: { ...合法载荷(), extra: 1 } }],
    ["缺少 system", { openhive_browser: { ...合法载荷(), system: undefined } }],
    ["system 非字符串", { openhive_browser: { ...合法载荷(), system: 1 } }],
    ["system 为空白", { openhive_browser: { ...合法载荷(), system: "   " } }],
    ["object 为空白", { openhive_browser: { ...合法载荷(), object: "" } }],
    ["target 为空白", { openhive_browser: { ...合法载荷(), target: " " } }],
    ["basis 为空白", { openhive_browser: { ...合法载荷(), basis: "" } }],
    ["operation 不在闭集", { openhive_browser: { ...合法载荷(), operation: "approve" } }],
    ["operation 非字符串", { openhive_browser: { ...合法载荷(), operation: 1 } }],
    ["changes 非数组", { openhive_browser: { ...合法载荷(), changes: {} } }],
    ["changes 项非对象", { openhive_browser: { ...合法载荷(), changes: ["x"] } }],
    ["change 未知字段", { openhive_browser: { ...合法载荷(), changes: [{ field: "a", before: null, after: "b", x: 1 }] } }],
    ["change.field 为空白", { openhive_browser: { ...合法载荷(), changes: [{ field: " ", before: null, after: "b" }] } }],
    ["change.before 为数字", { openhive_browser: { ...合法载荷(), changes: [{ field: "a", before: 1, after: "b" }] } }],
    ["change.after 为数字", { openhive_browser: { ...合法载荷(), changes: [{ field: "a", before: null, after: 1 }] } }],
    ["snapshotId 非字符串非 null", { openhive_browser: { ...合法载荷(), snapshotId: 1 } }],
    ["snapshotId 为空白", { openhive_browser: { ...合法载荷(), snapshotId: "  " } }],
  ]

  for (const [名称, metadata] of 非法) {
    test(`非法：${名称} ⇒ undefined`, () => {
      expect(readBrowserWriteMetadata(metadata) === undefined).toBe(true)
    })
  }
})
