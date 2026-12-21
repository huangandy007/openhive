import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { charLength } from "../../src/personal-memory/frontmatter"
import {
  getWorkFootprintSummary,
  getWorkFootprintView,
  WORK_FOOTPRINT_DISABLED_CODE,
  WORK_FOOTPRINT_DISABLED_MESSAGE,
  WORK_FOOTPRINT_EMPTY_SUMMARY,
  WORK_FOOTPRINT_MAX_CHARS,
  WORK_FOOTPRINT_READ_FAILED_CODE,
  WORK_FOOTPRINT_READ_FAILED_MESSAGE,
  type WorkFootprintSource,
  type WorkFootprintSourceContext,
  type WorkFootprintSourceData,
} from "../../src/personal-memory/footprint"
import type { StorageDeps } from "../../src/personal-memory/storage"

/**
 * 027 · 工作足迹领域模块（T016 / FR-046、FR-047 / data-model §9）。
 *
 * 全部用可注入 source 与固定时钟，不联网、不碰真实 PG/模型，离线确定性。
 */

const USER_ID = "u_t016_footprint"
const NOW = new Date("2026-12-20T08:00:00.000Z")
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oh-pm-t016-footprint-"))
  tempDirs.push(dir)
  return dir
}

function makeDepsSpy() {
  const writes: string[] = []
  const deps: StorageDeps = {
    openFile: async () => {
      writes.push("openFile")
      throw new Error("不应写盘")
    },
    renameFile: async () => {
      writes.push("renameFile")
      throw new Error("不应写盘")
    },
    removeFile: async () => {
      writes.push("removeFile")
      throw new Error("不应写盘")
    },
    mkdirPath: async () => {
      writes.push("mkdirPath")
      throw new Error("不应写盘")
    },
  }
  return { deps, writes }
}

function fixtureSource(): { source: WorkFootprintSource; calls: WorkFootprintSourceContext[] } {
  const calls: WorkFootprintSourceContext[] = []
  const data: WorkFootprintSourceData = {
    projects: [
      // 当下 12 个月窗口内
      {
        projectId: "p_alpha",
        type: "private",
        joinedAt: "2026-12-02T00:00:00.000Z",
        // 以下均为敏感哨兵，绝不能出现在任何输出
        name: "星河专案-项目名哨兵",
        caseName: "案件名哨兵-2026",
        personName: "人名哨兵-张三",
        amount: "金额哨兵-1234567.89元",
        path: "/secret/path/哨兵文件.xlsx",
      },
      {
        projectId: "p_beta",
        type: "shared",
        joinedAt: "2026-11-11T00:00:00.000Z",
        name: "共享项目名哨兵",
      },
      {
        projectId: "p_gamma",
        type: "星河专案-未知类型哨兵",
        joinedAt: "2026-01-15T00:00:00.000Z",
      },
      // 窗口外更早年度
      { projectId: "p_old_2025", type: "private", joinedAt: "2025-06-01T00:00:00.000Z" },
      { projectId: "p_old_2024_a", type: "shared", joinedAt: "2024-03-10T00:00:00.000Z" },
      { projectId: "p_old_2024_b", type: "private", joinedAt: "2024-09-09T00:00:00.000Z" },
    ],
    sessions: [
      { projectId: "p_alpha", at: "2026-12-02T01:00:00.000Z", title: "会话标题哨兵" },
      { projectId: "p_alpha", at: "2026-12-18T23:00:00.000Z" },
      { projectId: "p_beta", at: "2026-12-05T10:00:00.000Z" },
      { projectId: "p_beta", at: "2026-11-12T10:00:00.000Z" },
      { projectId: "p_gamma", at: "2026-01-16T10:00:00.000Z" },
      { projectId: "p_old_2025", at: "2025-06-02T10:00:00.000Z" },
      { projectId: "p_old_2024_a", at: "2024-03-11T10:00:00.000Z" },
      { projectId: "p_old_2024_a", at: "2024-04-11T10:00:00.000Z" },
    ],
    documents: [
      {
        projectId: "p_alpha",
        at: "2026-12-03T00:00:00.000Z",
        extension: "xlsx",
        fileName: "案件名哨兵-涉案资金表.xlsx",
        path: "/secret/路径哨兵/案件名哨兵-涉案资金表.xlsx",
      },
      { projectId: "p_alpha", at: "2026-12-19T00:00:00.000Z", extension: ".PDF" },
      { projectId: "p_beta", at: "2026-12-06T00:00:00.000Z", extension: "docx" },
      { projectId: "p_beta", at: "2026-11-13T00:00:00.000Z", extension: "xlsx" },
      { projectId: "p_gamma", at: "2026-01-17T00:00:00.000Z", extension: "md" },
      { projectId: "p_old_2025", at: "2025-06-03T00:00:00.000Z", extension: "xlsx" },
      { projectId: "p_old_2024_a", at: "2024-03-12T00:00:00.000Z", extension: "docx" },
    ],
  }
  return {
    calls,
    source: async (context) => {
      calls.push(context)
      return data
    },
  }
}

const ON = async () => "on" as const

describe("FR-047 · 工作足迹（footprint.ts）", () => {
  it("聚合近 12 个月：月份/项目类型/时间范围/文档类型数量，更早折年度汇总，过滤专名金额路径", async () => {
    const source = fixtureSource()
    const view = await getWorkFootprintView({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: ON,
      source: source.source,
    })

    expect(view.ok).toBe(true)
    if (!view.ok) return
    expect(view.enabled).toBe(true)
    if (!view.enabled) return

    expect(source.calls.length).toBe(1)
    expect(view.summary_line).toBe("3 个项目 · 5 次会话 · 5 份成果")
    expect(view.months.map((m) => [m.month, m.project_type])).toEqual([
      ["2026-12", "private"],
      ["2026-12", "shared"],
      ["2026-11", "shared"],
      ["2026-01", "未知"],
    ])

    const decPrivate = view.months.find((m) => m.month === "2026-12" && m.project_type === "private")
    expect(decPrivate).toEqual({
      month: "2026-12",
      project_type: "private",
      range: "2026-12-02 ~ 2026-12-19",
      docs: [
        { type: "表格", count: 1 },
        { type: "PDF", count: 1 },
      ],
    })
    const decShared = view.months.find((m) => m.month === "2026-12" && m.project_type === "shared")
    expect(decShared?.range).toBe("2026-12-05 ~ 2026-12-06")
    expect(decShared?.docs).toEqual([{ type: "文档", count: 1 }])
    const novShared = view.months.find((m) => m.month === "2026-11")
    expect(novShared?.docs).toEqual([{ type: "表格", count: 1 }])
    const janUnknown = view.months.find((m) => m.month === "2026-01")
    expect(janUnknown?.docs).toEqual([{ type: "文档", count: 1 }])

    // 严格字段投影：每项只允许契约字段
    for (const month of view.months) {
      expect(Object.keys(month).sort()).toEqual(["docs", "month", "project_type", "range"])
      for (const doc of month.docs) {
        expect(Object.keys(doc).sort()).toEqual(["count", "type"])
      }
    }

    expect(view.yearly_rollup).toEqual([
      { year: 2025, project_count: 1, session_count: 1, artifact_count: 1 },
      { year: 2024, project_count: 2, session_count: 2, artifact_count: 1 },
    ])

    const serialized = JSON.stringify(view)
    for (const sentinel of [
      "星河专案",
      "案件名哨兵",
      "人名哨兵",
      "张三",
      "金额哨兵",
      "1234567.89",
      "secret",
      "路径哨兵",
      "项目名哨兵",
      "会话标题哨兵",
      "涉案资金表",
      "p_alpha",
      "p_beta",
      "p_gamma",
      "p_old_2025",
    ]) {
      expect(serialized.includes(sentinel)).toBe(false)
    }
  })

  it("偏好 off 立即停止派生：不调用 source、不读/写磁盘、返回空结果", async () => {
    const root = await tempDir()
    const deps = makeDepsSpy()
    let sourceCalls = 0
    const result = await getWorkFootprintView({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      deps: deps.deps,
      readPreference: async () => "off",
      source: async () => {
        sourceCalls += 1
        return fixtureSource().source({ root, userId: USER_ID, env: {}, now: NOW })
      },
    })

    expect(result).toEqual({ ok: true, enabled: false, months: [], yearly_rollup: [] })
    expect(sourceCalls).toBe(0)
    expect(deps.writes).toEqual([])
    expect(await readdir(root)).toEqual([])
  })

  it("摘要接口偏好 off 返回 disabled（不调用 source），缺少偏好读源时按默认开启（未配置 PG）", async () => {
    let sourceCalls = 0
    const off = await getWorkFootprintSummary({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: async () => "off",
      source: async () => {
        sourceCalls += 1
        return { projects: [], sessions: [], documents: [] }
      },
    })
    expect(off).toEqual({
      ok: false,
      code: WORK_FOOTPRINT_DISABLED_CODE,
      message: WORK_FOOTPRINT_DISABLED_MESSAGE,
    })
    expect(sourceCalls).toBe(0)

    const empty = await getWorkFootprintSummary({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      source: async () => ({ projects: [], sessions: [], documents: [] }),
    })
    expect(empty).toEqual({ ok: true, summary: WORK_FOOTPRINT_EMPTY_SUMMARY })
  })

  it("工具摘要 ≤300 字、只含聚合数字与类型、不带任何专名/金额/路径", async () => {
    const source = fixtureSource()
    const result = await getWorkFootprintSummary({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: ON,
      source: source.source,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(charLength(result.summary)).toBeLessThanOrEqual(WORK_FOOTPRINT_MAX_CHARS)
    expect(result.summary.includes("3 个项目")).toBe(true)
    expect(result.summary.includes("5 次会话")).toBe(true)
    expect(result.summary.includes("5 份产出文档")).toBe(true)
    for (const sentinel of [
      "星河专案",
      "案件名哨兵",
      "人名哨兵",
      "张三",
      "金额哨兵",
      "1234567.89",
      "secret",
      "路径哨兵",
      "项目名哨兵",
      "会话标题哨兵",
      "涉案资金表",
    ]) {
      expect(result.summary.includes(sentinel)).toBe(false)
    }
  })

  it("派生全过程不写盘：StorageDeps 写原语零调用，沙箱目录零新增文件", async () => {
    const root = await tempDir()
    const deps = makeDepsSpy()
    const before = await readdir(root)
    const result = await getWorkFootprintSummary({
      root,
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: ON,
      source: fixtureSource().source,
      deps: deps.deps,
    })
    expect(result.ok).toBe(true)
    expect(deps.writes).toEqual([])
    expect(await readdir(root)).toEqual(before)
  })

  it("source 读取失败返回固定 read_failed 文案且日志只记固定字段与错误码", async () => {
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const context = {
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: ON,
      log: (message: string, details?: Record<string, unknown>) => {
        logs.push(details === undefined ? { message } : { message, details })
      },
      source: async () => {
        const error = new Error("星河专案敏感错误正文") as Error & { code?: string }
        error.code = "ECONNRESET"
        throw error
      },
    }

    const view = await getWorkFootprintView(context)
    expect(view).toEqual({
      ok: false,
      code: WORK_FOOTPRINT_READ_FAILED_CODE,
      message: WORK_FOOTPRINT_READ_FAILED_MESSAGE,
    })
    const summary = await getWorkFootprintSummary(context)
    expect(summary).toEqual({
      ok: false,
      code: WORK_FOOTPRINT_READ_FAILED_CODE,
      message: WORK_FOOTPRINT_READ_FAILED_MESSAGE,
    })
    const logText = JSON.stringify(logs)
    expect(logText.includes("星河专案")).toBe(false)
    expect(logText.includes("敏感错误正文")).toBe(false)
    expect(logs.length).toBeGreaterThan(0)
    for (const entry of logs) {
      expect(entry.details?.["error_code"]).toBe("ECONNRESET")
    }
  })

  it("偏好读取失败按默认开启处理并记固定日志（不记异常正文）", async () => {
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const result = await getWorkFootprintSummary({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      now: () => NOW,
      readPreference: async () => {
        throw new Error("偏好读取失败：星河专案敏感正文")
      },
      log: (message: string, details?: Record<string, unknown>) => {
        logs.push(details === undefined ? { message } : { message, details })
      },
      source: fixtureSource().source,
    })
    expect(result.ok).toBe(true)
    const text = JSON.stringify(logs)
    expect(text.includes("偏好读取失败")).toBe(true)
    expect(text.includes("星河专案")).toBe(false)
    expect(text.includes("敏感正文")).toBe(false)
  })

  it("未注入 log 时读取失败走默认固定字段日志（不泄露异常正文）", async () => {
    const originalWarn = console.warn
    const calls: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      calls.push(args)
    }
    try {
      const view = await getWorkFootprintView({
        root: "D:/sandbox/test-root",
        userId: USER_ID,
        env: {},
        now: () => NOW,
        readPreference: ON,
        source: async () => {
          const error = new Error("星河专案敏感默认日志正文") as Error & { code?: string }
          error.code = "EACCES"
          throw error
        },
      })
      expect(view).toEqual({
        ok: false,
        code: WORK_FOOTPRINT_READ_FAILED_CODE,
        message: WORK_FOOTPRINT_READ_FAILED_MESSAGE,
      })
    } finally {
      console.warn = originalWarn
    }
    const failureCalls = calls.filter(
      (args) => typeof args[0] === "string" && args[0].includes("工作足迹读取失败"),
    )
    expect(failureCalls.length).toBeGreaterThan(0)
    const text = JSON.stringify(failureCalls)
    expect(text.includes("星河专案")).toBe(false)
    expect(text.includes("敏感默认日志正文")).toBe(false)
    for (const args of failureCalls) {
      expect(args[1]).toEqual({ error_code: "EACCES" })
    }
  })

  it("now() 抛出异常时回退当前时间并记固定字段日志（不泄露异常正文）", async () => {
    const logs: Array<{ message: string; details?: Record<string, unknown> }> = []
    const result = await getWorkFootprintSummary({
      root: "D:/sandbox/test-root",
      userId: USER_ID,
      env: {},
      readPreference: ON,
      now: () => {
        const error = new Error("时钟敏感正文") as Error & { code?: string }
        error.code = "E_CLOCK"
        throw error
      },
      log: (message: string, details?: Record<string, unknown>) => {
        logs.push(details === undefined ? { message } : { message, details })
      },
      source: async () => ({ projects: [], sessions: [], documents: [] }),
    })
    expect(result).toEqual({ ok: true, summary: WORK_FOOTPRINT_EMPTY_SUMMARY })
    expect(logs.length).toBeGreaterThan(0)
    const text = JSON.stringify(logs)
    expect(text.includes("时钟敏感正文")).toBe(false)
    expect(logs.some((entry) => entry.details?.["error_code"] === "E_CLOCK")).toBe(true)
    for (const entry of logs) {
      expect(entry.details?.["error_code"]).toBe("E_CLOCK")
    }
  })
})
