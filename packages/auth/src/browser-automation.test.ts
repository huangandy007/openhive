import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  normalizeWritePayload,
  BROWSER_BRIDGE_BIN_ENV,
  BROWSER_BROKER_ENV,
  BROWSER_METRICS_INTERVAL_MS_ENV,
  BROWSER_MCP_SERVER,
  BROWSER_PAIRING_TTL_SECONDS_ENV,
  BROWSER_QUEUE_TIMEOUT_MS_ENV,
  BROWSER_SNAPSHOT_MAX_BYTES_ENV,
  BROWSER_TOOL_PREFIX,
  BROWSER_AUTOMATION_ENABLED_ENV,
  DEFAULT_BROWSER_BROKER,
  DEFAULT_METRICS_INTERVAL_MS,
  DEFAULT_PAIRING_TTL_SECONDS,
  DEFAULT_QUEUE_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  READ_FILL_TOOLS,
  WRITE_TOOLS,
  browserAutomationEnabled,
  isWriteTool,
  metricsIntervalMs,
  pairingTtlSeconds,
  queueTimeoutMs,
  readFillToolNames,
  snapshotMaxBytes,
  writeToolNames,
} from "./browser-automation"

describe("browser-automation 共享常量（T001）", () => {
  test("server 名与工具集口径固定（FR-008 / FR-024 常量口径）", () => {
    expect(BROWSER_MCP_SERVER).toBe("openhive-browser")
    expect(WRITE_TOOLS).toEqual(["submit_form", "save_record", "delete_record", "click_write_button"])
    expect(READ_FILL_TOOLS).toEqual([
      "open_page",
      "read_page",
      "read_table",
      "fill_field",
      "click_navigation",
      "screenshot",
      "list_systems",
      "get_site_skill",
    ])
    // 真实内核工具名由 McpCatalog.toolName(server, name) 生成，sanitize 保留连字符。
    expect(BROWSER_TOOL_PREFIX).toBe("openhive-browser_")
    expect(writeToolNames()).toEqual([
      "openhive-browser_submit_form",
      "openhive-browser_save_record",
      "openhive-browser_delete_record",
      "openhive-browser_click_write_button",
    ])
    expect(readFillToolNames()).toContain("openhive-browser_open_page")
    expect(readFillToolNames()).toContain("openhive-browser_get_site_skill")
    expect(readFillToolNames()).toHaveLength(8)
  })

  test("isWriteTool 只认写工具，且不按前缀模糊匹配（FR-009 常量口径）", () => {
    for (const name of WRITE_TOOLS) {
      expect(isWriteTool(name)).toBe(true)
      expect(isWriteTool(`${BROWSER_TOOL_PREFIX}${name}`)).toBe(true)
    }
    for (const name of READ_FILL_TOOLS) {
      expect(isWriteTool(name)).toBe(false)
      expect(isWriteTool(`${BROWSER_TOOL_PREFIX}${name}`)).toBe(false)
    }
    expect(isWriteTool("openhive-browser_submit_form_copy")).toBe(false)
    expect(isWriteTool("submit_form_extra")).toBe(false)
    expect(isWriteTool("")).toBe(false)
  })

  test("env 名常量全是 OPENHIVE_BROWSER_*（FR-024 部署开关口径）", () => {
    expect(BROWSER_AUTOMATION_ENABLED_ENV).toBe("OPENHIVE_BROWSER_AUTOMATION_ENABLED")
    expect(BROWSER_SNAPSHOT_MAX_BYTES_ENV).toBe("OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES")
    expect(BROWSER_PAIRING_TTL_SECONDS_ENV).toBe("OPENHIVE_BROWSER_PAIRING_TTL_SECONDS")
    expect(BROWSER_QUEUE_TIMEOUT_MS_ENV).toBe("OPENHIVE_BROWSER_QUEUE_TIMEOUT_MS")
    expect(BROWSER_BROKER_ENV).toBe("OPENHIVE_BROWSER_BROKER")
    expect(BROWSER_BRIDGE_BIN_ENV).toBe("OPENHIVE_BROWSER_BRIDGE_BIN")
    expect(BROWSER_METRICS_INTERVAL_MS_ENV).toBe("OPENHIVE_BROWSER_METRICS_INTERVAL_MS")
    expect(DEFAULT_BROWSER_BROKER).toBe("local")
  })
})

describe("browserAutomationEnabled（FR-024）", () => {
  test("FR-024 未设即关闭（fail-closed）", () => {
    expect(browserAutomationEnabled({})).toBe(false)
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: "" })).toBe(false)
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: "0" })).toBe(false)
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: "true" })).toBe(false)
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: "yes" })).toBe(false)
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: " 1 " })).toBe(false)
  })

  test("FR-024 仅 =1 开启", () => {
    expect(browserAutomationEnabled({ [BROWSER_AUTOMATION_ENABLED_ENV]: "1" })).toBe(true)
  })
})

describe("snapshotMaxBytes（FR-008）", () => {
  test("FR-008 默认 32768，env 可覆盖", () => {
    expect(DEFAULT_SNAPSHOT_MAX_BYTES).toBe(32768)
    expect(snapshotMaxBytes({})).toBe(32768)
    expect(snapshotMaxBytes({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: "512" })).toBe(512)
    expect(snapshotMaxBytes({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: " 1024 " })).toBe(1024)
  })

  test("FR-008 非法值回落默认 32768", () => {
    for (const raw of ["", "abc", "0", "-1", "12.5", "1e4", "0x100", "NaN", "Infinity", "999999999999999999999"]) {
      expect(snapshotMaxBytes({ [BROWSER_SNAPSHOT_MAX_BYTES_ENV]: raw })).toBe(32768)
    }
  })
})

describe("pairingTtlSeconds（FR-002）", () => {
  test("默认 600s，env 可覆盖", () => {
    expect(DEFAULT_PAIRING_TTL_SECONDS).toBe(600)
    expect(pairingTtlSeconds({})).toBe(600)
    expect(pairingTtlSeconds({ [BROWSER_PAIRING_TTL_SECONDS_ENV]: "120" })).toBe(120)
  })

  test("非法值回落默认 600", () => {
    for (const raw of ["", "abc", "0", "-10", "3.5", "NaN"]) {
      expect(pairingTtlSeconds({ [BROWSER_PAIRING_TTL_SECONDS_ENV]: raw })).toBe(600)
    }
  })
})

describe("metricsIntervalMs（FR-028 fix wave2）", () => {
  test("默认 60000ms，env 可覆盖，非法值回落默认", () => {
    expect(DEFAULT_METRICS_INTERVAL_MS).toBe(60_000)
    expect(metricsIntervalMs({})).toBe(60_000)
    expect(metricsIntervalMs({ [BROWSER_METRICS_INTERVAL_MS_ENV]: "2500" })).toBe(2500)
    for (const raw of ["", "abc", "0", "-5", "1.5", "NaN"]) {
      expect(metricsIntervalMs({ [BROWSER_METRICS_INTERVAL_MS_ENV]: raw })).toBe(60_000)
    }
  })
})

describe("write payload 跨包样本矩阵（FR-010 / data-model §3.2）", () => {
  interface MatrixCase {
    readonly name: string
    readonly input: unknown
    readonly expected?: unknown
  }
  const parsed: unknown = JSON.parse(
    readFileSync(
      resolve(import.meta.dir, "../../../docs/superpowers/specs/028-browser-automation/fixtures/write-payload-matrix.json"),
      "utf8",
    ),
  )
  const fixture = parsed as { valid: MatrixCase[]; invalid: MatrixCase[] }

  test("FR-010 共享矩阵：合法样本全部规范化成功且结果与 app 侧一致期望相同", () => {
    expect(fixture.valid.length).toBeGreaterThan(0)
    for (const item of fixture.valid) {
      expect(normalizeWritePayload(item.input) as unknown).toEqual(item.expected)
    }
  })

  test("FR-010 共享矩阵：非法样本全部抛错拒绝", () => {
    expect(fixture.invalid.length).toBeGreaterThan(0)
    for (const item of fixture.invalid) {
      expect(() => normalizeWritePayload(item.input)).toThrow()
    }
  })
})

describe("queueTimeoutMs（FR-026）", () => {
  test("默认 60000ms，env 可覆盖", () => {
    expect(DEFAULT_QUEUE_TIMEOUT_MS).toBe(60000)
    expect(queueTimeoutMs({})).toBe(60000)
    expect(queueTimeoutMs({ [BROWSER_QUEUE_TIMEOUT_MS_ENV]: "1500" })).toBe(1500)
  })

  test("非法值回落默认 60000", () => {
    for (const raw of ["", "abc", "0", "-1", "2.5", "NaN", "Infinity"]) {
      expect(queueTimeoutMs({ [BROWSER_QUEUE_TIMEOUT_MS_ENV]: raw })).toBe(60000)
    }
  })
})

describe("screenshotMaxBytes（fix wave1 · 独立截图上限）", () => {
  test("FR-002 默认 4 MiB，env 可覆盖，独立于 32KiB 快照上限；非法值回落默认", async () => {
    const mod = await import("./browser-automation")
    expect(mod.BROWSER_SCREENSHOT_MAX_BYTES_ENV).toBe("OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES")
    expect(mod.DEFAULT_SCREENSHOT_MAX_BYTES).toBe(4 * 1024 * 1024)
    expect(mod.screenshotMaxBytes({})).toBe(4 * 1024 * 1024)
    expect(mod.screenshotMaxBytes({ OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: "1024" })).toBe(1024)
    expect(mod.screenshotMaxBytes({ OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: " 2048 " })).toBe(2048)
    for (const raw of ["", "abc", "0", "-1", "1.5", "NaN", "999999999999999999999"]) {
      expect(mod.screenshotMaxBytes({ OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: raw })).toBe(4 * 1024 * 1024)
    }
    // 快照上限保持 32768 不变。
    expect(mod.snapshotMaxBytes({ OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES: "1024" })).toBe(32768)
  })
})
