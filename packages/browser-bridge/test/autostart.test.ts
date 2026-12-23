/**
 * 028 fix wave1 · FR-004 绿色单文件 / 无凭据 / 开机自启（普通用户 Windows，无管理员权限）。
 *
 * 全部注入 exec/平台/路径，不真写注册表、不启浏览器：
 * ① 单文件编译清单 + 零运行期依赖；
 * ② 配置仅 bridge token 等最小字段，不含账号口令/强认证凭据；
 * ③ 开机自启 enable/disable/失败 best-effort/非 Windows 记录不支持/opt-out。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  AUTOSTART_OPT_OUT_ENV,
  AUTOSTART_RUN_KEY,
  AUTOSTART_VALUE_NAME,
  disableAutostart,
  enableAutostart,
  ensureAutostartAfterPairing,
  isAutostartOptedOut,
  isCompiledBridgeRuntime,
  type AutostartExec,
} from "../src/autostart"
import { pairBridge, type FetchLike } from "../src/pair"

const EXE = "C:\\Users\\民警\\AppData\\Local\\openhive-browser-bridge\\openhive-browser-bridge.exe"

function recordingExec(result: { code: number; stderr?: string } = { code: 0 }) {
  const calls: Array<{ command: string; args: readonly string[] }> = []
  const exec: AutostartExec = async (command, args) => {
    calls.push({ command, args })
    return result
  }
  return { exec, calls }
}

describe("FR-004 单文件与无凭据约束", () => {
  test("FR-004 本机助手为零运行期依赖单文件编译产物（bun build --compile）", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dir, "../package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>
      scripts?: Record<string, string>
      private?: boolean
    }
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([])
    expect(pkg.scripts?.build ?? "").toContain("bun build ./src/index.ts --compile")
    expect(pkg.scripts?.build ?? "").toContain("--outfile")
  })

  test("FR-004 配对配置只存桥 token/地址/终端名，不存账号密码/强认证凭据", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          bridgeId: "bbr_1",
          token: "tok_1",
          serverUrl: "ws://127.0.0.1:4096/openhive/browser-automation/bridge/ws",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    const home = mkdtempSync(resolve(tmpdir(), "openhive-bridge-autostart-"))
    const chmodModes: number[] = []
    const result = await pairBridge({
      code: "7F3K9Q2A",
      serverBaseUrl: "http://127.0.0.1:4096",
      terminalName: "办公室电脑",
      env: {},
      homeDir: home,
      fetch: fetchImpl,
      chmod: async (_path, mode) => {
        chmodModes.push(mode)
      },
    })
    expect(result.ok).toBe(true)
    expect(chmodModes).toEqual([0o700, 0o600])
    if (!result.ok) return
    try {
      const saved = JSON.parse(readFileSync(result.configPath, "utf8")) as Record<string, unknown>
      expect(Object.keys(saved).sort()).toEqual(["bridgeId", "serverUrl", "terminalName", "token"])
      for (const forbidden of ["password", "passwd", "ukey", "captcha", "code", "账号", "口令"]) {
        expect(JSON.stringify(saved).toLowerCase().includes(forbidden.toLowerCase())).toBe(false)
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("FR-004 Windows 普通用户开机自启（HKCU Run，无管理员）", () => {
  test("FR-004 enable：写 HKCU Run 启动项，路径带引号，不需要管理员", async () => {
    const { exec, calls } = recordingExec()
    const outcome = await enableAutostart({ platform: "win32", executablePath: EXE, exec })
    expect(outcome.status).toBe("enabled")
    expect(calls).toEqual([
      {
        command: "reg",
        args: [
          "add",
          AUTOSTART_RUN_KEY,
          "/v",
          AUTOSTART_VALUE_NAME,
          "/t",
          "REG_SZ",
          "/d",
          `"${EXE}"`,
          "/f",
        ],
      },
    ])
    expect(AUTOSTART_RUN_KEY).toBe("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run")
  })

  test("FR-004 enable 失败 best-effort：非零退出/抛错都只返回 failed，不抛出", async () => {
    const failing = await enableAutostart({
      platform: "win32",
      executablePath: EXE,
      exec: async () => ({ code: 1, stderr: "拒绝访问" }),
    })
    expect(failing.status).toBe("failed")
    expect(failing.message ?? "").toContain("拒绝访问")

    const throwing = await enableAutostart({
      platform: "win32",
      executablePath: EXE,
      exec: async () => {
        throw new Error("spawn reg ENOENT")
      },
    })
    expect(throwing.status).toBe("failed")
    expect(throwing.message ?? "").toContain("ENOENT")
  })

  test("FR-004 disable：删除 HKCU Run 启动项（不存在/失败也不抛）", async () => {
    const { exec, calls } = recordingExec()
    const outcome = await disableAutostart({ platform: "win32", exec })
    expect(outcome.status).toBe("disabled")
    expect(calls).toEqual([
      {
        command: "reg",
        args: ["delete", AUTOSTART_RUN_KEY, "/v", AUTOSTART_VALUE_NAME, "/f"],
      },
    ])

    const missing = await disableAutostart({
      platform: "win32",
      exec: async () => ({ code: 1, stderr: "unable to find" }),
    })
    expect(missing.status).toBe("disabled")
  })

  test("FR-004 非 Windows：记录不支持且不调用 exec", async () => {
    const { exec, calls } = recordingExec()
    const outcome = await ensureAutostartAfterPairing({
      platform: "linux",
      executablePath: "/usr/bin/openhive-browser-bridge",
      argv: [],
      env: {},
      exec,
    })
    expect(outcome.status).toBe("unsupported")
    expect(calls).toEqual([])
  })

  test("FR-004 opt-out：--no-autostart 或 env 时不注册自启，并清理旧启动项；非 opt-out 配对后启用", async () => {
    expect(isAutostartOptedOut({ argv: ["--no-autostart"], env: {} })).toBe(true)
    expect(isAutostartOptedOut({ argv: [], env: { [AUTOSTART_OPT_OUT_ENV]: "1" } })).toBe(true)
    expect(isAutostartOptedOut({ argv: [], env: { OPENHIVE_BRIDGE_AUTOSTART: "0" } })).toBe(true)
    expect(isAutostartOptedOut({ argv: [], env: {} })).toBe(false)

    const optedOut = recordingExec()
    const optOutOutcome = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      argv: ["--no-autostart"],
      env: {},
      exec: optedOut.exec,
    })
    expect(optOutOutcome.status).toBe("opted_out")
    expect(optedOut.calls.map((call) => call.args[0])).toEqual(["delete"])

    const enabled = recordingExec()
    const enabledOutcome = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      argv: [],
      env: {},
      exec: enabled.exec,
    })
    expect(enabledOutcome.status).toBe("enabled")
    expect(enabled.calls.map((call) => call.args[0])).toEqual(["add"])

    const envOut = recordingExec()
    const envOutcome = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      argv: [],
      env: { [AUTOSTART_OPT_OUT_ENV]: "true" },
      exec: envOut.exec,
    })
    expect(envOutcome.status).toBe("opted_out")
    expect(envOut.calls.map((call) => call.args[0])).toEqual(["delete"])
  })

  test("FR-004 自启写入失败绝不影响配对流程（ensure 永不抛出）", async () => {
    const outcome = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      argv: [],
      env: {},
      exec: async () => {
        throw new Error("registry locked")
      },
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.message ?? "").toContain("registry locked")
  })

  test("FR-004/fix wave2 仅编译二进制启用自启：源码/测试运行跳过（绝不把 bun.exe 写进 HKCU Run）", async () => {
    // Bun 源码运行：execPath 是 bun.exe + moduleDir 是真实源码目录 → 判否。
    expect(
      isCompiledBridgeRuntime({
        executablePath: "D:\\Develop\\nodejs\\node_global\\node_modules\\bun\\bin\\bun.exe",
        moduleDir: "D:\\project\\openhive\\packages\\browser-bridge\\src",
      }),
    ).toBe(false)
    // Bun --compile 产物：moduleDir 落在 Bun 虚拟根（Windows ~BUN / Linux $bunfs）→ 判真。
    expect(
      isCompiledBridgeRuntime({
        executablePath: "C:\\Users\\民警\\Downloads\\openhive-browser-bridge.exe",
        moduleDir: "B:\\~BUN\\root",
      }),
    ).toBe(true)
    expect(
      isCompiledBridgeRuntime({
        executablePath: "/home/user/openhive-browser-bridge",
        moduleDir: "/$bunfs/root",
      }),
    ).toBe(true)

    const sourceRun = recordingExec()
    const skipped = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: "D:\\Develop\\nodejs\\node_global\\node_modules\\bun\\bin\\bun.exe",
      moduleDir: "D:\\project\\openhive\\packages\\browser-bridge\\src",
      argv: [],
      env: {},
      exec: sourceRun.exec,
    })
    expect(skipped.status).toBe("skipped")
    expect(skipped.message ?? "").toContain("源码")
    expect(sourceRun.calls).toEqual([])

    const explicitSkip = recordingExec()
    const skipped2 = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      compiled: false,
      argv: [],
      env: {},
      exec: explicitSkip.exec,
    })
    expect(skipped2.status).toBe("skipped")
    expect(explicitSkip.calls).toEqual([])

    // 编译运行（显式 compiled: true）仍正常启用。
    const compiledRun = recordingExec()
    const enabled = await ensureAutostartAfterPairing({
      platform: "win32",
      executablePath: EXE,
      compiled: true,
      argv: [],
      env: {},
      exec: compiledRun.exec,
    })
    expect(enabled.status).toBe("enabled")
    expect(compiledRun.calls.map((call) => call.args[0])).toEqual(["add"])
  })
})
