import { describe, expect, test } from "bun:test"
import { DEFAULT_CDP_PORT, browserDriverOptionsFromEnv } from "../src/cdp"
import { createBridgeRuntime } from "../src/index"

describe("FR-004 本机助手驱动运行配置（环境变量）", () => {
  test("缺省自动模式：优先 attach 9222，回退 owned 使用独立端口 9333", () => {
    const options = browserDriverOptionsFromEnv({})
    expect(options.mode).toBe("auto")
    expect(options.attach?.port).toBe(DEFAULT_CDP_PORT)
    expect(options.owned?.port).toBe(9333)
  })

  test("OPENHIVE_BRIDGE_DRIVER=owned 与 OPENHIVE_BRIDGE_CDP_PORT 生效", () => {
    const options = browserDriverOptionsFromEnv({
      OPENHIVE_BRIDGE_DRIVER: "OWNED",
      OPENHIVE_BRIDGE_CDP_PORT: "9333",
      OPENHIVE_BRIDGE_BROWSER_EXEC: "C:\\fake\\chrome.exe",
    })
    expect(options.mode).toBe("owned")
    expect(options.owned?.port).toBe(9333)
    expect(options.owned?.executable).toBe("C:\\fake\\chrome.exe")
    expect(options.owned?.env?.OPENHIVE_BRIDGE_DRIVER).toBe("OWNED")
  })

  test("非法模式/端口/路径回落安全默认", () => {
    const options = browserDriverOptionsFromEnv({
      OPENHIVE_BRIDGE_DRIVER: "bogus",
      OPENHIVE_BRIDGE_CDP_PORT: "70000",
      OPENHIVE_BRIDGE_BROWSER_EXEC: "   ",
    })
    expect(options.mode).toBe("auto")
    expect(options.attach?.port).toBe(DEFAULT_CDP_PORT)
    expect(options.owned?.executable).toBeUndefined()
  })

  test("createBridgeRuntime 按 env 选择驱动实现（不启动浏览器/WS）", () => {
    const runtime = createBridgeRuntime({ env: { OPENHIVE_BRIDGE_DRIVER: "owned", OPENHIVE_BRIDGE_CDP_PORT: "9333" } })
    expect(runtime.driver.kind).toBe("owned")
    const defaultRuntime = createBridgeRuntime({ env: {} })
    expect(defaultRuntime.driver.kind).toBe("auto")
  })
})
