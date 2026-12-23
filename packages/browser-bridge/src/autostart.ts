/**
 * 【保留的定制 · 同步上游时不要丢】028 fix wave1 · FR-004 普通用户 Windows 开机自启。
 *
 * 仅写当前用户注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（无需管理员权限）；
 * 全部外部副作用可注入（平台 / 可执行文件 / exec），单测不碰真实注册表。
 *
 * - 配对成功后 best-effort 启用；任何失败（reg 不存在 / 拒绝访问 / 抛错）只返回 `failed`，
 *   **绝不影响配对与中继连接**；
 * - `--no-autostart` 或 env `OPENHIVE_BRIDGE_NO_AUTOSTART=1`（亦支持 `OPENHIVE_BRIDGE_AUTOSTART=0`）
 *   为 opt-out：不注册并清理已有启动项；
 * - 非 Windows 返回 `unsupported`（由入口记录日志），不调用 exec。
 */

import { AUTOSTART_NO_FLAG, AUTOSTART_OPT_OUT_ENV, AUTOSTART_RUN_KEY, AUTOSTART_VALUE_NAME } from "./constants"

export { AUTOSTART_NO_FLAG, AUTOSTART_OPT_OUT_ENV, AUTOSTART_RUN_KEY, AUTOSTART_VALUE_NAME } from "./constants"

export type Env = Record<string, string | undefined>

export interface AutostartExecResult {
  readonly code: number
  readonly stderr?: string
}

export type AutostartExec = (
  command: string,
  args: readonly string[],
) => AutostartExecResult | Promise<AutostartExecResult>

export interface AutostartOptions {
  readonly platform?: string
  readonly executablePath?: string
  readonly argv?: readonly string[]
  readonly env?: Env
  readonly exec?: AutostartExec
  /** 是否编译后的单文件助手程序；缺省按 moduleDir/executablePath 推断（fix wave2）。 */
  readonly compiled?: boolean
  /** 运行时模块目录（编译后为 Bun 虚拟根如 `B:/~BUN/root` / `/$bunfs/root`；源码运行是真实路径）。 */
  readonly moduleDir?: string
}

export interface AutostartOutcome {
  readonly status: "enabled" | "disabled" | "opted_out" | "unsupported" | "failed" | "skipped"
  readonly message?: string
}

/**
 * 是否运行在 Bun 编译出的单文件可执行程序里（fix wave2）。
 *
 * 源码/开发运行（`bun src/index.ts`）时 `process.execPath` 是 `bun.exe`，若直接注册
 * HKCU Run 会把 bun.exe 写进开机自启；因此只允许编译二进制启用（`import.meta.dir` 落
 * Bun 虚拟根 `~BUN`/`$bunfs`）。显式 `moduleDir` 为真实路径时判否；未提供 moduleDir 的
 * 旧调用/测试按 executablePath 非 bun 兜底。
 */
export function isCompiledBridgeRuntime(input: { readonly executablePath?: string; readonly moduleDir?: string }): boolean {
  const dir = (input.moduleDir ?? "").split("\\").join("/")
  if (dir !== "") return dir.includes("~BUN") || dir.includes("$bunfs")
  const exe = (input.executablePath ?? "").split("\\").join("/").toLowerCase()
  if (exe === "") return false
  const base = exe.split("/").pop() ?? ""
  return base !== "bun" && base !== "bun.exe"
}

function defaultExec(command: string, args: readonly string[]): AutostartExecResult {
  try {
    const proc = Bun.spawnSync([command, ...args], { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
    const stderr =
      proc.stderr instanceof Uint8Array ? new TextDecoder().decode(proc.stderr).trim() : ""
    return { code: proc.exitCode, ...(stderr === "" ? {} : { stderr }) }
  } catch (error) {
    return { code: 1, stderr: error instanceof Error ? error.message : String(error) }
  }
}

const TRUTHY = new Set(["1", "true", "yes", "on"])
const FALSY = new Set(["0", "false", "no", "off"])

/** 是否显式 opt-out 开机自启（`--no-autostart` 参数或 env）。 */
export function isAutostartOptedOut(input: { readonly argv?: readonly string[]; readonly env?: Env }): boolean {
  const argv = input.argv ?? []
  if (argv.some((arg) => arg === AUTOSTART_NO_FLAG || arg.startsWith(`${AUTOSTART_NO_FLAG}=`))) return true
  const env = input.env ?? {}
  const no = (env[AUTOSTART_OPT_OUT_ENV] ?? "").trim().toLowerCase()
  if (TRUTHY.has(no)) return true
  const toggle = (env["OPENHIVE_BRIDGE_AUTOSTART"] ?? "").trim().toLowerCase()
  return FALSY.has(toggle)
}

function normalizeExec(outcome: AutostartExecResult): { ok: true } | { ok: false; message: string } {
  if (outcome.code === 0) return { ok: true }
  const stderr = (outcome.stderr ?? "").trim()
  return { ok: false, message: stderr !== "" ? stderr : `reg 退出码 ${outcome.code}` }
}

async function runReg(
  exec: AutostartExec,
  args: readonly string[],
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const outcome = await exec("reg", args)
    return normalizeExec(outcome)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 写入当前用户 Run 启动项（无管理员权限）；失败只返回 failed。 */
export async function enableAutostart(options: AutostartOptions = {}): Promise<AutostartOutcome> {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") {
    return { status: "unsupported", message: "开机自启仅支持 Windows（当前平台记录为不支持）" }
  }
  const exe = (options.executablePath ?? process.execPath).trim()
  if (exe === "") return { status: "failed", message: "缺少本机助手可执行文件路径" }
  const result = await runReg(options.exec ?? defaultExec, [
    "add",
    AUTOSTART_RUN_KEY,
    "/v",
    AUTOSTART_VALUE_NAME,
    "/t",
    "REG_SZ",
    "/d",
    `"${exe}"`,
    "/f",
  ])
  if (!result.ok) return { status: "failed", message: result.message }
  return { status: "enabled" }
}

/** 删除当前用户 Run 启动项（不存在/失败都视为已清理，不抛错）。 */
export async function disableAutostart(options: AutostartOptions = {}): Promise<AutostartOutcome> {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") {
    return { status: "unsupported", message: "开机自启仅支持 Windows（当前平台记录为不支持）" }
  }
  const result = await runReg(options.exec ?? defaultExec, [
    "delete",
    AUTOSTART_RUN_KEY,
    "/v",
    AUTOSTART_VALUE_NAME,
    "/f",
  ])
  if (!result.ok) {
    // 条目本来就不存在是常态，清理动作 best-effort。
    return { status: "disabled" }
  }
  return { status: "disabled" }
}

/**
 * 配对成功后的自启入口：opt-out ⇒ 清理旧条目；Windows ⇒ 写入；其它平台 ⇒ unsupported。
 * 永不以异常打断配对流程。
 */
export async function ensureAutostartAfterPairing(options: AutostartOptions = {}): Promise<AutostartOutcome> {
  try {
    const compiled =
      options.compiled ??
      (options.moduleDir === undefined
        ? true
        : isCompiledBridgeRuntime({ executablePath: options.executablePath, moduleDir: options.moduleDir }))
    if (!compiled) {
      return {
        status: "skipped",
        message: "当前为源码/开发运行模式，已跳过开机自启（仅编译后的本机助手程序启用）",
      }
    }
    if (isAutostartOptedOut({ argv: options.argv, env: options.env })) {
      await disableAutostart(options)
      return { status: "opted_out" }
    }
    return await enableAutostart(options)
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) }
  }
}
