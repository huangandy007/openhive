import { describe, expect, test } from "bun:test"
import {
  冲突文件版本,
  冲突计数,
  冲突路径,
  解析冲突文件,
  记冲突文件变化,
  订阅冲突变更,
  订阅冲突重读,
  读取并解析冲突文件,
  type 冲突记录,
  type 冲突文件失败原因,
} from "./conflict-file"

/**
 * `.conflicts.json` 前端解析的纯逻辑测试。
 *
 * 校验口径来自 `docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-json.md` §1–§2
 * 与 `conflict-ui.md` §1；计数口径是 `status=待处理 && confidence=须处理`。
 * 用例名按 `spec.md` TDD-001（MUST）带 FR 编号；断言钉精确值 / 精确失败原因，
 * 不用子串、不用 `toBeNull`（`#006-22`、`#013-12`）。
 */

const 合法记录 = (覆盖: Record<string, unknown> = {}): 冲突记录 =>
  ({
    id: "cf-0123456789abcdef",
    key: "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三（P001）不涉案",
    status: "待处理",
    type: "结论矛盾",
    confidence: "须处理",
    new_side: {
      path: "研判/02-综合研判/05-人员研判报告.md",
      location: "结论",
      quote: "张三（P001）不涉案",
    },
    old_side: {
      path: "台账/人员台账.md",
      location: "P001",
      quote: "P001 状态=嫌疑人（2026-12-01 研判）",
    },
    evidence: ["Z-017", "M-023"],
    discovered_at: "2026-12-15T10:30:00+08:00",
    operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: null },
    fingerprint: `sha256:${"a".repeat(64)}`,
    resolution: null,
    ...覆盖,
  }) as 冲突记录

const 编号 = (n: number): string => `cf-${n.toString(16).padStart(16, "0")}`

const 文件 = (records: unknown[], 覆盖顶层: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, project: "case-2026-001", records, ...覆盖顶层 })

const 失败原因 = (内容: string | undefined): 冲突文件失败原因 | "ok" => {
  const 结果 = 解析冲突文件(内容)
  return 结果.ok ? "ok" : 结果.reason
}

describe("解析冲突文件 · 合法态（FR-034、FR-035）", () => {
  test("FR-034/FR-025：合法空文件 ⇒ ok，project 原样，records 为空，计数 0", () => {
    const 结果 = 解析冲突文件(文件([]))
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.project).toBe("case-2026-001")
    expect(结果.records.length).toBe(0)
    expect(冲突计数(结果.records)).toBe(0)
  })

  test("FR-035：合法记录字段原样保留", () => {
    const 记录 = 合法记录()
    const 结果 = 解析冲突文件(文件([记录]))
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.records).toEqual([记录])
  })

  test("FR-034：规范空文件带末尾换行也合法", () => {
    expect(失败原因(`${文件([])}\n`)).toBe("ok")
  })

  test("FR-035：operation.session_id 为空串或非空字符串均合法（string | null）", () => {
    const 结果 = 解析冲突文件(
      文件([
        合法记录({
          id: 编号(1),
          operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: "" },
        }),
        合法记录({
          id: 编号(2),
          key: "另一条",
          operation: { kind: "person_report", label: "人员研判报告生成确认", session_id: "sess-123" },
        }),
      ]),
    )
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.records.length).toBe(2)
    expect(结果.records[0].operation.session_id).toBe("")
    expect(结果.records[1].operation.session_id).toBe("sess-123")
  })

  test("FR-035：evidence 为空数组合法", () => {
    const 记录 = 合法记录({ evidence: [] })
    const 结果 = 解析冲突文件(文件([记录]))
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.records.length).toBe(1)
    expect(结果.records[0].evidence).toEqual([])
  })
})

describe("冲突计数 · 仅 status=待处理 && confidence=须处理（FR-025）", () => {
  test("FR-025：3 条待处理+须处理 计入；建议复核、重复、待核实、已处理均排除", () => {
    const records = [
      合法记录({ id: 编号(1) }),
      合法记录({ id: 编号(2) }),
      合法记录({ id: 编号(3) }),
      合法记录({ id: 编号(4), confidence: "建议复核" }),
      合法记录({ id: 编号(5), confidence: "重复" }),
      合法记录({
        id: 编号(6),
        status: "待核实",
        confidence: "须处理",
        resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "张警官", note: "" },
      }),
      合法记录({
        id: 编号(7),
        status: "已处理",
        confidence: "须处理",
        resolution: { choice: "以新为准", date: "2026-12-15", operator: "张警官", note: "依据 Z-017" },
      }),
      合法记录({
        id: 编号(8),
        status: "已处理",
        confidence: "建议复核",
        resolution: { choice: "非冲突", date: "2026-12-15", operator: "张警官", note: "" },
      }),
    ]
    const 结果 = 解析冲突文件(文件(records))
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.records.length).toBe(8)
    expect(冲突计数(结果.records)).toBe(3)
  })

  test("FR-025：仅建议复核/重复/待核实 ⇒ 计数 0", () => {
    const records = [
      合法记录({ id: 编号(1), confidence: "建议复核" }),
      合法记录({ id: 编号(2), confidence: "重复" }),
      合法记录({
        id: 编号(3),
        status: "待核实",
        resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "张警官", note: "" },
      }),
    ]
    const 结果 = 解析冲突文件(文件(records))
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(冲突计数(结果.records)).toBe(0)
  })

  test("FR-025：冲突计数只看过滤条件，不改动入参记录", () => {
    const records = [合法记录({ id: 编号(1) })]
    const 快照 = JSON.stringify(records)
    expect(冲突计数(records)).toBe(1)
    expect(JSON.stringify(records)).toBe(快照)
  })
})

describe("解析冲突文件 · 失败态（fail-closed，不展示部分记录）（FR-034/FR-035/FR-036/FR-037/FR-039/FR-046）", () => {
  const 用例: Array<[string, string | undefined, 冲突文件失败原因, string]> = [
    ["undefined（缺失/读取失败）", undefined, "missing_or_unreadable", "FR-046"],
    ["零字节文件", "", "invalid_json", "FR-046"],
    ["非法 JSON", "{oops", "invalid_json", "FR-046"],
    ["顶层是数组", "[]", "invalid_structure", "FR-034"],
    ["顶层是 null", "null", "invalid_structure", "FR-034"],
    ["缺少 version", JSON.stringify({ project: "p", records: [] }), "invalid_structure", "FR-034"],
    ["版本不支持（version=2）", 文件([], { version: 2 }), "unsupported_version", "FR-034"],
    ["版本不支持（version 为字符串）", 文件([], { version: "1" }), "unsupported_version", "FR-034"],
    ["未知顶层字段", 文件([], { extra: true }), "invalid_structure", "FR-034"],
    ["project 为空串", 文件([], { project: "" }), "invalid_structure", "FR-034"],
    ["project 非字符串", 文件([], { project: 7 }), "invalid_structure", "FR-034"],
    ["records 非数组", 文件([], { records: {} }), "invalid_structure", "FR-034"],
    ["记录缺少字段", 文件([合法记录({ key: undefined })]), "invalid_structure", "FR-035"],
    ["记录含未知字段", 文件([合法记录({ extra: 1 })]), "invalid_structure", "FR-035"],
    ["未知 status", 文件([合法记录({ status: "处理中" })]), "unknown_enum", "FR-037"],
    ["未知 type", 文件([合法记录({ type: "疑似" })]), "unknown_enum", "FR-014"],
    ["未知 confidence", 文件([合法记录({ confidence: "必须" })]), "unknown_enum", "FR-019"],
    [
      "未知 resolution.choice",
      文件([
        合法记录({
          status: "待核实",
          resolution: { choice: "乱选", date: "2026-12-15", operator: "张警官", note: "" },
        }),
      ]),
      "unknown_enum",
      "FR-035",
    ],
    [
      "未知 operation.kind",
      文件([合法记录({ operation: { kind: "unknown_op", label: "操作", session_id: null } })]),
      "unknown_enum",
      "FR-035",
    ],
    ["operation 含未知字段", 文件([合法记录({ operation: { kind: "person_report", label: "操作", session_id: null, extra: 1 } })]), "invalid_structure", "FR-035"],
    ["id 格式非法", 文件([合法记录({ id: "cf-XYZ" })]), "invalid_id", "FR-036"],
    ["id 重复", 文件([合法记录({ id: 编号(1) }), 合法记录({ id: 编号(1), key: "另一条" })]), "duplicate_id", "FR-036"],
    ["side.path 绝对路径", 文件([合法记录({ new_side: { path: "/etc/passwd", location: "x", quote: "y" } })]), "invalid_structure", "FR-035"],
    ["side.path 含 ..", 文件([合法记录({ old_side: { path: "台账/../秘密.md", location: "x", quote: "y" } })]), "invalid_structure", "FR-035"],
    ["side.path 用反斜杠", 文件([合法记录({ old_side: { path: "台账\\人员台账.md", location: "x", quote: "y" } })]), "invalid_structure", "FR-035"],
    ["side.quote 为空串", 文件([合法记录({ new_side: { path: "研判/a.md", location: "结论", quote: "" } })]), "invalid_structure", "FR-035"],
    ["side 含未知字段", 文件([合法记录({ new_side: { path: "研判/a.md", location: "结论", quote: "q", extra: 1 } })]), "invalid_structure", "FR-035"],
    ["evidence 非数组", 文件([合法记录({ evidence: "Z-017" })]), "invalid_structure", "FR-035"],
    ["evidence 含空串", 文件([合法记录({ evidence: ["Z-017", ""] })]), "invalid_structure", "FR-035"],
    ["fingerprint 格式非法", 文件([合法记录({ fingerprint: "sha256:short" })]), "invalid_structure", "FR-035/FR-039"],
    ["discovered_at 无时区", 文件([合法记录({ discovered_at: "2026-12-15T10:30:00" })]), "invalid_structure", "FR-035"],
    ["operation.session_id 类型错", 文件([合法记录({ operation: { kind: "person_report", label: "x", session_id: 1 } })]), "invalid_structure", "FR-035"],
    ["operation.label 为空", 文件([合法记录({ operation: { kind: "person_report", label: "", session_id: null } })]), "invalid_structure", "FR-035"],
    [
      "resolution.date 格式非法",
      文件([
        合法记录({
          status: "已处理",
          resolution: { choice: "以新为准", date: "2026/12/15", operator: "张警官", note: "" },
        }),
      ]),
      "invalid_structure",
      "FR-035",
    ],
    [
      "resolution.operator 为空",
      文件([
        合法记录({
          status: "已处理",
          resolution: { choice: "以新为准", date: "2026-12-15", operator: "", note: "" },
        }),
      ]),
      "invalid_structure",
      "FR-035",
    ],
    [
      "resolution.note 非字符串",
      文件([
        合法记录({
          status: "已处理",
          resolution: { choice: "以新为准", date: "2026-12-15", operator: "张警官", note: 1 },
        }),
      ]),
      "invalid_structure",
      "FR-035",
    ],
    [
      "resolution 含未知字段",
      文件([
        合法记录({
          status: "已处理",
          resolution: { choice: "以新为准", date: "2026-12-15", operator: "张警官", note: "", extra: 1 },
        }),
      ]),
      "invalid_structure",
      "FR-035",
    ],
    [
      "待处理 却有 resolution",
      文件([
        合法记录({
          status: "待处理",
          resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "张警官", note: "" },
        }),
      ]),
      "inconsistent_status",
      "FR-037",
    ],
    ["待核实 却 resolution=null", 文件([合法记录({ status: "待核实" })]), "inconsistent_status", "FR-037"],
    [
      "待核实 却 choice=以新为准",
      文件([
        合法记录({
          status: "待核实",
          resolution: { choice: "以新为准", date: "2026-12-15", operator: "张警官", note: "" },
        }),
      ]),
      "inconsistent_status",
      "FR-037",
    ],
    [
      "已处理 却 choice=暂存待核实",
      文件([
        合法记录({
          status: "已处理",
          resolution: { choice: "暂存待核实", date: "2026-12-15", operator: "张警官", note: "" },
        }),
      ]),
      "inconsistent_status",
      "FR-037",
    ],
    ["已处理 却 resolution=null", 文件([合法记录({ status: "已处理" })]), "inconsistent_status", "FR-037"],
  ]

  for (const [名, 内容, 期望, FR] of 用例) {
    test(`${名}（${FR}） ⇒ ${期望}`, () => {
      expect(失败原因(内容)).toBe(期望)
    })
  }
})

describe("读取并解析冲突文件（FR-045、FR-046）", () => {
  test("FR-045：当前项目已切到别的项目 ⇒ fail-closed，不读取文件", async () => {
    const { setCurrentProject } = await import("@/project/current-project")
    setCurrentProject({ id: "p2", name: "项目二" })
    let 读次数 = 0
    try {
      const 结果 = await 读取并解析冲突文件("p1", async () => {
        读次数 += 1
        return { type: "text", content: 文件([合法记录()]) }
      })
      expect(读次数).toBe(0)
      expect(结果.ok).toBe(false)
      if (结果.ok) throw new Error("期望失败")
      expect(结果.reason).toBe("missing_or_unreadable")
    } finally {
      setCurrentProject(undefined)
    }
  })

  test("FR-045：读取 .conflicts.json 文本 ⇒ 解析成功", async () => {
    const 读过的路径: string[] = []
    const 结果 = await 读取并解析冲突文件("case-2026-001", async (路径) => {
      读过的路径.push(路径)
      return { type: "text", content: 文件([合法记录()]) }
    })
    expect(读过的路径).toEqual([".conflicts.json"])
    expect(结果.ok).toBe(true)
    if (!结果.ok) throw new Error(`期望成功，实得 ${结果.reason}`)
    expect(结果.project).toBe("case-2026-001")
    expect(冲突计数(结果.records)).toBe(1)
  })

  test("FR-046：读取返回 undefined ⇒ missing_or_unreadable", async () => {
    const 结果 = await 读取并解析冲突文件("p", async () => undefined)
    expect(结果.ok).toBe(false)
    if (结果.ok) throw new Error("期望失败")
    expect(结果.reason).toBe("missing_or_unreadable")
  })

  test("FR-046：读取返回 binary ⇒ missing_or_unreadable", async () => {
    const 结果 = await 读取并解析冲突文件("p", async () => ({
      type: "binary",
      content: "AAAA",
      encoding: "base64",
    }))
    expect(结果.ok).toBe(false)
    if (结果.ok) throw new Error("期望失败")
    expect(结果.reason).toBe("missing_or_unreadable")
  })

  test("FR-046：读取抛错 ⇒ missing_or_unreadable（不向调用方抛）", async () => {
    const 结果 = await 读取并解析冲突文件("p", async () => {
      throw new Error("网络断了")
    })
    expect(结果.ok).toBe(false)
    if (结果.ok) throw new Error("期望失败")
    expect(结果.reason).toBe("missing_or_unreadable")
  })

  test("FR-046：读取到损坏内容 ⇒ invalid_json", async () => {
    const 结果 = await 读取并解析冲突文件("p", async () => ({ type: "text", content: "{oops" }))
    expect(结果.ok).toBe(false)
    if (结果.ok) throw new Error("期望失败")
    expect(结果.reason).toBe("invalid_json")
  })
})

describe("冲突路径（FR-026）", () => {
  test("FR-026：项目 id 原样 ⇒ case://<id>/conflicts/all", () => {
    expect(冲突路径("case-2026-001")).toBe("case://case-2026-001/conflicts/all")
  })

  test("FR-026：项目 id 含空格与中文 ⇒ 按案件伪路径同一口径编码", () => {
    expect(冲突路径("项目 A")).toBe("case://%E9%A1%B9%E7%9B%AE%20A/conflicts/all")
  })
})

describe("模块级变更信号与版本（FR-047）", () => {
  test("FR-047：记冲突文件变化递增版本并按订阅分发；退订互不影响", () => {
    const 起始 = 冲突文件版本()
    const 收到甲: number[] = []
    const 收到乙: number[] = []
    const 退甲 = 订阅冲突变更((版本号) => 收到甲.push(版本号))
    const 退乙 = 订阅冲突变更((版本号) => 收到乙.push(版本号))

    记冲突文件变化("case-2026-001")
    expect(冲突文件版本()).toBe(起始 + 1)
    expect(收到甲).toEqual([起始 + 1])
    expect(收到乙).toEqual([起始 + 1])

    退甲()
    记冲突文件变化(".conflicts.json")
    expect(冲突文件版本()).toBe(起始 + 2)
    expect(收到甲).toEqual([起始 + 1])
    expect(收到乙).toEqual([起始 + 1, 起始 + 2])

    退乙()
    记冲突文件变化("case-2026-001")
    expect(冲突文件版本()).toBe(起始 + 3)
    expect(收到甲).toEqual([起始 + 1])
    expect(收到乙).toEqual([起始 + 1, 起始 + 2])
  })

  test("FR-047：SSR 无 window/document 时 订阅冲突重读 不订阅信号且返回 no-op cleanup", () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document")
    let 次数 = 0
    const 退订们: Array<() => void> = []
    try {
      Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true })
      Object.defineProperty(globalThis, "document", { value: undefined, configurable: true, writable: true })
      expect(typeof (globalThis as { window?: unknown }).window).toBe("undefined")
      expect(typeof (globalThis as { document?: unknown }).document).toBe("undefined")
      退订们.push(订阅冲突重读(() => {
        次数 += 1
      }))

      // 只缺 document 也要挡：否则会先往真实 window 挂上监听再在 document 处抛错/泄漏。
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
      expect(typeof (globalThis as { window?: unknown }).window).toBe("object")
      expect(typeof (globalThis as { document?: unknown }).document).toBe("undefined")
      退订们.push(订阅冲突重读(() => {
        次数 += 1
      }))
    } finally {
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
      if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor)
    }

    for (const 退订 of 退订们) expect(typeof 退订).toBe("function")
    记冲突文件变化("ssr-no-window")
    expect(次数).toBe(0)
    for (const 退订 of 退订们) 退订()
    记冲突文件变化("ssr-no-window-again")
    expect(次数).toBe(0)
  })
})
