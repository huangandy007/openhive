/**
 * T015 · 本机助手配对与配对码解析（FR-004 / FR-019 / FR-020）。
 *
 * 只测桥这一侧答应的事：
 * ① 配对码来源按 `--pair` → 环境变量 → 可执行文件名解析，均无则给出固定中文指引；
 * ② 配对请求体/路径严格按契约，401 / 400 / 网络失败不落 token；
 * ③ 成功后 token 只写进用户目录的 `openhive-browser-bridge/bridge.json`（0600 尽力收紧），不丢配对码。
 */

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_CLOSE_CODES,
  BRIDGE_PAIR_PATH,
  BRIDGE_PING_INTERVAL_MS,
  BRIDGE_RECONNECT_INITIAL_MS,
  BRIDGE_RECONNECT_MAX_MS,
  BRIDGE_REPLACED_MESSAGE,
  BRIDGE_VERSION,
  BRIDGE_WS_PATH,
  BROWSER_MCP_SERVER,
  BROWSER_SNAPSHOT_MAX_BYTES_ENV,
  BROWSER_TOOL_PREFIX,
  CONFIG_DIR_NAME,
  CONFIG_FILE_NAME,
  DEFAULT_SERVER_BASE_URL,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  DEFAULT_TERMINAL_NAME,
  PAIR_CODE_ARG,
  PAIR_CODE_ENV,
  PAIR_GUIDANCE,
  READ_FILL_TOOLS,
  SERVER_URL_ENV,
  WRITE_TOOLS,
} from "../src/constants"
import {
  bridgeConfigDir,
  bridgeConfigPath,
  loadBridgeConfig,
  pairBridge,
  pairOnStartup,
  parsePairCodeFromPath,
  parseServerOriginFromPath,
  planBridgeStartup,
  removeBridgeConfig,
  repairPairCodeAfterAuthFailure,
  resolvePairingCode,
  resolveServerBaseUrl,
  saveBridgeConfig,
  type BridgeConfig,
  type FetchLike,
} from "../src/pair"

const homes: string[] = []

async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), "openhive-bridge-pair-"))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true })
  }
})

interface FetchCall {
  readonly url: string
  readonly init?: Parameters<FetchLike>[1]
}

function fakeFetch(status: number, body: unknown, calls: FetchCall[]): FetchLike {
  return async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  }
}

const PAIR_CODE = "7F3K9Q2A"
const PAIR_URL = "https://openhive.example"
const PAIRED = {
  ok: true,
  bridgeId: "bbr_abc123",
  token: "tok_secret_once",
  serverUrl: "wss://openhive.example/openhive/browser-automation/bridge/ws",
}

describe("browser-bridge 协议常量镜像（独立 exe，不 import 服务端内部）", () => {
  test("与 auth/browser-automation.ts 的工具名/工具集/env 常量逐字一致", () => {
    expect(BROWSER_MCP_SERVER).toBe("openhive-browser")
    expect(BROWSER_TOOL_PREFIX).toBe("openhive-browser_")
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
    expect(WRITE_TOOLS).toEqual(["submit_form", "save_record", "delete_record", "click_write_button"])
    expect(BROWSER_SNAPSHOT_MAX_BYTES_ENV).toBe("OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES")
    expect(DEFAULT_SNAPSHOT_MAX_BYTES).toBe(32768)
  })

  test("FR-019/fix wave2：镜像常量与 auth/browser-automation.ts 真实导出逐项对齐（仅测试期跨包比对，生产不 import）", async () => {
    // 独立 exe 生产不 import 服务端；只在测试里动态读共享常量源，防两处手写漂移（#002-06）。
    const auth = await import("../../auth/src/browser-automation")
    const bridge = await import("../src/constants")
    expect(bridge.BROWSER_MCP_SERVER).toBe(auth.BROWSER_MCP_SERVER)
    expect(bridge.BROWSER_TOOL_PREFIX).toBe(auth.BROWSER_TOOL_PREFIX)
    expect([...bridge.READ_FILL_TOOLS]).toEqual([...auth.READ_FILL_TOOLS])
    expect([...bridge.WRITE_TOOLS]).toEqual([...auth.WRITE_TOOLS])
    expect(bridge.BROWSER_SNAPSHOT_MAX_BYTES_ENV).toBe(auth.BROWSER_SNAPSHOT_MAX_BYTES_ENV)
    expect(bridge.DEFAULT_SNAPSHOT_MAX_BYTES).toBe(auth.DEFAULT_SNAPSHOT_MAX_BYTES)
    expect(bridge.BROWSER_SCREENSHOT_MAX_BYTES_ENV).toBe(auth.BROWSER_SCREENSHOT_MAX_BYTES_ENV)
    expect(bridge.DEFAULT_SCREENSHOT_MAX_BYTES).toBe(auth.DEFAULT_SCREENSHOT_MAX_BYTES)
    expect([...bridge.BRIDGE_BROWSER_STATUSES]).toEqual([...auth.BRIDGE_BROWSER_STATUSES])
    const bridgeTools = await import("../src/tools")
    expect([...bridgeTools.BROWSER_WRITE_OPERATIONS]).toEqual([...auth.BROWSER_WRITE_OPERATIONS])
  })

  test("与 contracts/bridge-protocol.md、http-api.md 的路径/环境变量/时限一致", () => {
    expect(BRIDGE_PAIR_PATH).toBe("/openhive/browser-automation/bridge/pair")
    expect(BRIDGE_WS_PATH).toBe("/openhive/browser-automation/bridge/ws")
    expect(PAIR_CODE_ARG).toBe("--pair")
    expect(PAIR_CODE_ENV).toBe("OPENHIVE_BRIDGE_PAIR_CODE")
    expect(SERVER_URL_ENV).toBe("OPENHIVE_BRIDGE_SERVER_URL")
    expect(CONFIG_DIR_NAME).toBe("openhive-browser-bridge")
    expect(CONFIG_FILE_NAME).toBe("bridge.json")
    expect(DEFAULT_TERMINAL_NAME).toBe("本机助手")
    expect(BRIDGE_VERSION).toBe("0.1.0")
    expect(BRIDGE_AUTH_TIMEOUT_MS).toBe(5000)
    expect(BRIDGE_PING_INTERVAL_MS).toBe(30000)
    expect(BRIDGE_RECONNECT_INITIAL_MS).toBe(1000)
    expect(BRIDGE_RECONNECT_MAX_MS).toBe(60000)
    expect(DEFAULT_SERVER_BASE_URL).toBe("http://127.0.0.1:4096")
    expect(PAIR_GUIDANCE).toBe(
      "请在 openhive 右侧卡片复制配对码，重新运行本程序：openhive-browser-bridge.exe --pair <配对码>",
    )
    expect(BRIDGE_CLOSE_CODES).toEqual({
      normal: 1000,
      serverClosing: 1001,
      internalError: 1011,
      replaced: 4001,
      authFailed: 4401,
      heartbeatTimeout: 4408,
    })
    for (const reserved of [1004, 1005, 1006, 1015]) {
      expect(Object.values(BRIDGE_CLOSE_CODES)).not.toContain(reserved)
    }
    expect(BRIDGE_REPLACED_MESSAGE).toContain("本机助手已在另一处上线")
    expect(BRIDGE_REPLACED_MESSAGE).toContain("新连接替换")
  })
})

describe("配对码来源解析（FR-019 / bridge-protocol §7）", () => {
  test("优先级：--pair 参数 > 环境变量 > 可执行文件名", () => {
    const env = { [PAIR_CODE_ENV]: "ENV23456" }
    const exe = "C:\\Downloads\\openhive-browser-bridge-FILE2345.exe"

    expect(resolvePairingCode({ argv: ["--pair", "ARGV2345"], env, executablePath: exe })).toEqual({
      code: "ARGV2345",
      source: "argv",
    })
    expect(resolvePairingCode({ argv: [], env, executablePath: exe })).toEqual({
      code: "ENV23456",
      source: "env",
    })
    expect(resolvePairingCode({ argv: [], env: {}, executablePath: exe })).toEqual({
      code: "FILE2345",
      source: "filename",
    })
  })

  test("支持 --pair=<code>、trim 与大小写归一，空白/缺值视为未提供并落到下一来源", () => {
    expect(resolvePairingCode({ argv: ["--pair=argv2345"], env: {}, executablePath: "" })).toEqual({
      code: "ARGV2345",
      source: "argv",
    })
    expect(
      resolvePairingCode({
        argv: [],
        env: { [PAIR_CODE_ENV]: "  env2345  " },
        executablePath: "",
      }),
    ).toEqual({ code: "ENV2345", source: "env" })
    expect(
      resolvePairingCode({
        argv: ["--pair", "   "],
        env: { [PAIR_CODE_ENV]: "ENV23456" },
        executablePath: "",
      }),
    ).toEqual({ code: "ENV23456", source: "env" })
    expect(
      resolvePairingCode({
        argv: ["--pair"],
        env: { [PAIR_CODE_ENV]: "ENV23456" },
        executablePath: "",
      }),
    ).toEqual({ code: "ENV23456", source: "env" })
  })

  test("文件名解析支持 .exe / .EXE / 无扩展名，只认 basename 且必须恰好 8 位", () => {
    expect(parsePairCodeFromPath("C:\\Users\\a\\Downloads\\openhive-browser-bridge-7f3k9q2a.exe")).toBe("7F3K9Q2A")
    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge-AB12CD34.EXE")).toBe("AB12CD34")
    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge-AB12CD34")).toBe("AB12CD34")

    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge.exe")).toBeNull()
    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge-AB12CD3.exe")).toBeNull()
    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge-AB12CD345.exe")).toBeNull()
    expect(parsePairCodeFromPath("/opt/bin/openhive-browser-bridge-AB12CD34.exe.bak")).toBeNull()
    expect(parsePairCodeFromPath("/opt/openhive-browser-bridge-AB12CD34.exe/bun")).toBeNull()
  })

  test("FR-019 下载文件名同时嵌入配对码与 base64url(server origin)：文件名可反解 origin，旧无 origin 文件名仍兼容", () => {
    const origin = "https://openhive.example:8443"
    const encoded = Buffer.from(origin, "utf8").toString("base64url")
    const withOrigin = `C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A-s-${encoded}.exe`
    expect(parsePairCodeFromPath(withOrigin)).toBe("7F3K9Q2A")
    expect(parseServerOriginFromPath(withOrigin)).toBe(origin)
    expect(parsePairCodeFromPath(`/opt/bin/openhive-browser-bridge-7F3K9Q2A-s-${encoded}`)).toBe("7F3K9Q2A")
    expect(parseServerOriginFromPath(`/opt/bin/openhive-browser-bridge-7F3K9Q2A-s-${encoded}`)).toBe(origin)

    expect(parseServerOriginFromPath("C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A.exe")).toBeNull()
    expect(parseServerOriginFromPath("C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A-s-@@@@.exe")).toBeNull()
    for (const badOrigin of ["file:///C:/x", "javascript:alert(1)", "not a url", "ftp://pilot.example"]) {
      const badEncoded = Buffer.from(badOrigin, "utf8").toString("base64url")
      expect(parseServerOriginFromPath(`openhive-browser-bridge-7F3K9Q2A-s-${badEncoded}.exe`)).toBeNull()
    }
  })

  test("三个来源都没有 → null；pairOnStartup 给出固定中文指引且不请求服务端、不建配置目录", async () => {
    expect(resolvePairingCode({ argv: [], env: {}, executablePath: "C:/tools/bun.exe" })).toBeNull()

    const home = await tempHome()
    const calls: FetchCall[] = []
    const result = await pairOnStartup({
      argv: [],
      env: {},
      executablePath: "C:/tools/bun.exe",
      homeDir: home,
      fetch: fakeFetch(200, PAIRED, calls),
    })

    expect(result).toEqual({ ok: false, kind: "missing_code", message: PAIR_GUIDANCE })
    expect(calls).toHaveLength(0)
    expect(existsSync(join(home, CONFIG_DIR_NAME))).toBe(false)
  })
})

describe("pairBridge：一次性配对与 token 持久化（FR-004 / FR-019 / FR-020）", () => {
  test("成功：POST pair 请求体/路径正确，token 写入用户目录 bridge.json 并 chmod 0600", async () => {
    const home = await tempHome()
    const calls: FetchCall[] = []
    const chmodCalls: { path: string; mode: number }[] = []

    const result = await pairBridge({
      code: PAIR_CODE,
      serverBaseUrl: `${PAIR_URL}/`,
      terminalName: "办公室电脑",
      version: BRIDGE_VERSION,
      env: {},
      homeDir: home,
      fetch: fakeFetch(200, PAIRED, calls),
      chmod: async (path, mode) => {
        chmodCalls.push({ path, mode })
      },
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${PAIR_URL}${BRIDGE_PAIR_PATH}`)
    expect(calls[0]!.init?.method).toBe("POST")
    expect(calls[0]!.init?.headers?.["content-type"]).toBe("application/json")
    expect(JSON.parse(calls[0]!.init?.body ?? "{}")).toEqual({
      code: PAIR_CODE,
      terminalName: "办公室电脑",
      version: "0.1.0",
    })

    const expected: BridgeConfig = {
      token: PAIRED.token,
      serverUrl: PAIRED.serverUrl,
      bridgeId: PAIRED.bridgeId,
      terminalName: "办公室电脑",
    }
    const dir = join(home, CONFIG_DIR_NAME)
    const file = join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME)
    expect(result).toEqual({ ok: true, config: expected, configPath: file })
    expect(chmodCalls).toEqual([
      { path: dir, mode: 0o700 },
      { path: file, mode: 0o600 },
    ])

    const text = await readFile(file, "utf8")
    expect(JSON.parse(text)).toEqual(expected)
    expect(text).not.toContain(PAIR_CODE)
    expect(await loadBridgeConfig({ homeDir: home })).toEqual(expected)
    if (process.platform !== "win32") {
      const dirInfo = await stat(dir)
      expect(dirInfo.mode & 0o777).toBe(0o700)
      const info = await stat(file)
      expect(info.mode & 0o777).toBe(0o600)
    }
  })

  test("chmod 失败不影响持久化（best-effort），且重配对覆盖旧 bridge.json", async () => {
    const home = await tempHome()
    await mkdir(join(home, CONFIG_DIR_NAME), { recursive: true })
    const file = join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME)
    await writeFile(file, JSON.stringify({ token: "old_token", serverUrl: "wss://old/ws", bridgeId: "bbr_old", terminalName: "旧电脑" }))

    const calls: FetchCall[] = []
    const result = await pairBridge({
      code: PAIR_CODE,
      serverBaseUrl: PAIR_URL,
      terminalName: "新电脑",
      env: {},
      homeDir: home,
      fetch: fakeFetch(200, PAIRED, calls),
      chmod: async () => {
        throw new Error("EPERM")
      },
    })

    expect(result.ok).toBe(true)
    expect(await loadBridgeConfig({ homeDir: home })).toEqual({
      token: PAIRED.token,
      serverUrl: PAIRED.serverUrl,
      bridgeId: PAIRED.bridgeId,
      terminalName: "新电脑",
    })
  })

  test("一次性配对失败（401 pairing_invalid / 400 bad_request）不落 token、不打印/返回配对码", async () => {
    for (const failure of [
      { status: 401, code: "pairing_invalid", message: "配对码无效或已过期" },
      { status: 400, code: "bad_request", message: "缺少配对码 code" },
    ]) {
      const home = await tempHome()
      const calls: FetchCall[] = []
      const chmodCalls: string[] = []
      const result = await pairBridge({
        code: PAIR_CODE,
        serverBaseUrl: PAIR_URL,
        terminalName: "办公室电脑",
        env: {},
        homeDir: home,
        fetch: fakeFetch(failure.status, { ok: false, code: failure.code, message: failure.message }, calls),
        chmod: async (path) => {
          chmodCalls.push(path)
        },
      })

      expect(result).toEqual({
        ok: false,
        kind: "http",
        status: failure.status,
        code: failure.code,
        message: failure.message,
      })
      expect(JSON.stringify(result)).not.toContain(PAIR_CODE)
      expect(JSON.stringify(result)).not.toContain("tok_secret_once")
      expect(calls).toHaveLength(1)
      expect(chmodCalls).toHaveLength(0)
      expect(existsSync(join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME))).toBe(false)
      expect(await loadBridgeConfig({ homeDir: home })).toBeNull()
    }
  })

  test("网络失败与 200 畸形响应均不落 token", async () => {
    const home = await tempHome()
    const network = await pairBridge({
      code: PAIR_CODE,
      serverBaseUrl: PAIR_URL,
      env: {},
      homeDir: home,
      fetch: async () => {
        throw new Error("ECONNREFUSED")
      },
    })
    expect(network.ok).toBe(false)
    if (!network.ok) {
      expect(network.kind).toBe("network")
      expect(network.message).not.toContain(PAIR_CODE)
    }

    const calls: FetchCall[] = []
    const malformed = await pairBridge({
      code: PAIR_CODE,
      serverBaseUrl: PAIR_URL,
      env: {},
      homeDir: home,
      fetch: fakeFetch(200, { ok: true, bridgeId: "bbr_x", token: "", serverUrl: "" }, calls),
    })
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.kind).toBe("invalid_response")
    expect(existsSync(join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME))).toBe(false)
  })

  test("FR-019 服务端地址优先取注入/--server/env，其次文件名内嵌 origin，再次已有配置 origin；缺省回环 4096", () => {
    const origin = "https://remote.example:9443"
    const encoded = Buffer.from(origin, "utf8").toString("base64url")
    const exe = `C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A-s-${encoded}.exe`
    const cfg = {
      token: "t",
      serverUrl: "wss://cfg.example/openhive/browser-automation/bridge/ws",
      bridgeId: "b",
      terminalName: "x",
    }
    // 显式参数 > --server > env > 文件名 origin > 已有配置 > 缺省。
    expect(
      resolveServerBaseUrl({
        serverBaseUrl: "http://explicit.example",
        argv: ["--server", "http://argv.example"],
        env: { [SERVER_URL_ENV]: "http://env.example" },
        executablePath: exe,
        config: cfg,
      }),
    ).toBe("http://explicit.example")
    expect(
      resolveServerBaseUrl({
        argv: ["--server=http://argv.example/"],
        env: { [SERVER_URL_ENV]: "http://env.example" },
        executablePath: exe,
        config: cfg,
      }),
    ).toBe("http://argv.example")
    expect(
      resolveServerBaseUrl({
        argv: ["--server"],
        env: { [SERVER_URL_ENV]: "http://env.example" },
        executablePath: exe,
        config: cfg,
      }),
    ).toBe("http://env.example")
    expect(resolveServerBaseUrl({ env: {}, executablePath: exe, config: cfg })).toBe(origin)
    expect(resolveServerBaseUrl({ env: {}, executablePath: "C:\\tools\\bun.exe", config: cfg })).toBe(
      "https://cfg.example",
    )
    expect(resolveServerBaseUrl({ env: {}, executablePath: exe })).toBe(origin)
    expect(resolveServerBaseUrl({ env: {} })).toBe(DEFAULT_SERVER_BASE_URL)
  })

  test("FR-019 pairOnStartup 从带 -s-<b64url(origin)> 的下载文件名取码并配对到该服务端", async () => {
    const home = await tempHome()
    const calls: FetchCall[] = []
    const origin = "https://remote.example:9443"
    const encoded = Buffer.from(origin, "utf8").toString("base64url")
    const result = await pairOnStartup({
      argv: [],
      env: {},
      executablePath: `C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A-s-${encoded}.exe`,
      homeDir: home,
      fetch: fakeFetch(200, PAIRED, calls),
    })
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${origin}${BRIDGE_PAIR_PATH}`)
    expect(JSON.parse(calls[0]!.init?.body ?? "{}").code).toBe("7F3K9Q2A")
  })

  test("服务端地址优先取注入/env，其次复用已有配置的 origin；缺省回环 4096", () => {
    expect(resolveServerBaseUrl({ serverBaseUrl: `${PAIR_URL}/`, env: { [SERVER_URL_ENV]: "http://env.example" } })).toBe(
      PAIR_URL,
    )
    expect(resolveServerBaseUrl({ env: { [SERVER_URL_ENV]: "http://env.example/" } })).toBe("http://env.example")
    expect(
      resolveServerBaseUrl({
        env: {},
        config: {
          token: "t",
          serverUrl: "wss://cfg.example:8443/openhive/browser-automation/bridge/ws",
          bridgeId: "b",
          terminalName: "x",
        },
      }),
    ).toBe("https://cfg.example:8443")
    expect(
      resolveServerBaseUrl({
        env: {},
        config: { token: "t", serverUrl: "ws://127.0.0.1:9999/ws", bridgeId: "b", terminalName: "x" },
      }),
    ).toBe("http://127.0.0.1:9999")
    expect(resolveServerBaseUrl({ env: {} })).toBe(DEFAULT_SERVER_BASE_URL)
  })

  test("pairOnStartup 可从可执行文件名取码，并用已有配置的 origin 作为服务端地址", async () => {
    const home = await tempHome()
    const calls: FetchCall[] = []
    const result = await pairOnStartup({
      argv: [],
      env: {},
      executablePath: "C:\\Downloads\\openhive-browser-bridge-7F3K9Q2A.exe",
      config: {
        token: "old",
        serverUrl: "wss://cfg.example/openhive/browser-automation/bridge/ws",
        bridgeId: "bbr_old",
        terminalName: "办公室电脑",
      },
      terminalName: "办公室电脑",
      homeDir: home,
      fetch: fakeFetch(200, PAIRED, calls),
    })

    expect(result.ok).toBe(true)
    expect(calls[0]!.url).toBe("https://cfg.example/openhive/browser-automation/bridge/pair")
    expect(JSON.parse(calls[0]!.init?.body ?? "{}").code).toBe("7F3K9Q2A")
  })
})

describe("bridge.json 位置与读取（FR-004）", () => {
  test("配置目录固定在 <home>/openhive-browser-bridge/bridge.json；损坏/缺字段视为未配对", async () => {
    const home = await tempHome()
    expect(bridgeConfigDir({ homeDir: home })).toBe(join(home, "openhive-browser-bridge"))
    expect(bridgeConfigPath({ homeDir: home })).toBe(join(home, "openhive-browser-bridge", "bridge.json"))
    expect(bridgeConfigPath({ configDir: join(home, "custom") })).toBe(join(home, "custom", "bridge.json"))

    expect(await loadBridgeConfig({ homeDir: home })).toBeNull()

    await mkdir(join(home, CONFIG_DIR_NAME), { recursive: true })
    const file = join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME)
    await writeFile(file, "{not json")
    expect(await loadBridgeConfig({ homeDir: home })).toBeNull()

    await writeFile(file, JSON.stringify({ token: "t", serverUrl: "wss://x/ws" }))
    expect(await loadBridgeConfig({ homeDir: home })).toBeNull()
  })

  test("removeBridgeConfig 删除陈旧配置；文件不存在也幂等不抛错", async () => {
    const home = await tempHome()
    const file = join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME)
    await saveBridgeConfig(
      { token: "tok", serverUrl: "wss://x/ws", bridgeId: "bbr_x", terminalName: "办公室电脑" },
      { homeDir: home, chmod: async () => {} },
    )
    expect(await loadBridgeConfig({ homeDir: home })).not.toBeNull()

    await removeBridgeConfig({ homeDir: home })
    expect(existsSync(file)).toBe(false)
    expect(await loadBridgeConfig({ homeDir: home })).toBeNull()

    await removeBridgeConfig({ homeDir: home })
  })
})

describe("028 fix wave2 · 启动决策与陈旧配置恢复（FR-019 / FR-020）", () => {
  const existing: BridgeConfig = {
    token: "old_token",
    serverUrl: "wss://old.example/openhive/browser-automation/bridge/ws",
    bridgeId: "bbr_old",
    terminalName: "旧电脑",
  }
  const encodeOrigin = (origin: string) => Buffer.from(origin, "utf8").toString("base64url")

  test("FR-020 重装换服务端：陈旧 bridge.json 存在但下载文件名带新 origin 时优先新配对码；同 origin 复用已有配置", () => {
    const newExe = `C:\\Downloads\\openhive-browser-bridge-NEWCODE1-s-${encodeOrigin("https://new.example:9443")}.exe`
    expect(planBridgeStartup({ existing, executablePath: newExe })).toEqual({
      kind: "pair",
      reason: "filename_new_origin",
    })
    const sameOriginExe = `C:\\Downloads\\openhive-browser-bridge-OLDCODE1-s-${encodeOrigin("https://old.example")}.exe`
    expect(planBridgeStartup({ existing, executablePath: sameOriginExe })).toEqual({ kind: "connect", config: existing })
    expect(planBridgeStartup({ existing, argv: ["--pair", "ARGUCODE"], executablePath: sameOriginExe })).toEqual({
      kind: "pair",
      reason: "explicit",
    })
    expect(planBridgeStartup({ existing: null, executablePath: sameOriginExe })).toEqual({
      kind: "pair",
      reason: "no_config",
    })
  })

  test("FR-019 4401 清理陈旧配置后可从当前文件名/参数拿新配对码；无码返回 null", () => {
    const exe = `C:\\Downloads\\openhive-browser-bridge-NEWCODE1-s-${encodeOrigin("https://new.example:9443")}.exe`
    expect(repairPairCodeAfterAuthFailure({ executablePath: exe })).toBe("NEWCODE1")
    expect(repairPairCodeAfterAuthFailure({ argv: ["--pair", "ARGUCODE"], executablePath: exe })).toBe("ARGUCODE")
    expect(repairPairCodeAfterAuthFailure({ executablePath: "C:\\tools\\openhive-browser-bridge.exe" })).toBeNull()
    expect(repairPairCodeAfterAuthFailure({})).toBeNull()
  })
})
