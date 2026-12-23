/**
 * 028 本机助手入口（T015 骨架；T017 在此接入 CDP 驱动、页面工具执行面与 RelayClient handler）。
 *
 * `createBridgeRuntime` 暴露可注入的运行时工厂（桩驱动/站点技能/时钟），只构造对象不连浏览器/WS。
 *
 * 启动顺序（contracts/bridge-protocol.md §7）：
 * 1. 已有有效 bridge.json 且未显式给 `--pair`/环境变量配对码 → 复用 token 重连（下载文件名里残留的
 *    配对码是一次性的，不能每次启动都拿去重配）；
 * 2. 否则按 `--pair` → env → 自身文件名解析配对码 → `POST bridge/pair` → 写 bridge.json；
 * 3. 均无配对码 → 打印固定中文指引并非零退出（不常驻）；
 * 4. 配对/读取成功后连中继 WebSocket；收到 4001（被新连接替换）时终止并输出固定文案，
 *    收到 4401（配对失效）时清理陈旧 bridge.json、停止并提示重新配对。
 *
 * 不打印配对码与 bridge token。
 */

import { BRIDGE_VERSION, type BridgeDiagnostics } from "./constants"
import {
  ensureAutostartAfterPairing,
  isCompiledBridgeRuntime,
  type AutostartOutcome,
  type AutostartOptions,
} from "./autostart"
import { browserDriverOptionsFromEnv, createBrowserDriver, type BrowserDriver } from "./cdp"
import {
  loadBridgeConfig,
  pairOnStartup,
  planBridgeStartup,
  removeBridgeConfig,
  repairPairCodeAfterAuthFailure,
  type BridgeConfig,
} from "./pair"
import { RelayClient, type ToolHandlerRegistry } from "./relay-client"
import { loadLocalSiteSkill, type SiteSkillInfo } from "./site-skill"
import {
  createBridgeTools,
  type BridgeTools,
  type BridgeToolsOptions,
  type SiteSkillProvider,
  type UserActivityProvider,
} from "./tools"

/** 可注入的桥运行时参数（单测传桩驱动/站点技能/时钟，不启动真实浏览器或 WebSocket）。 */
export interface BridgeRuntimeOptions {
  readonly driver?: BrowserDriver
  readonly env?: Record<string, string | undefined>
  readonly siteSkillProvider?: SiteSkillProvider
  readonly userActivity?: UserActivityProvider
  readonly writeSettleTimeoutMs?: number
  readonly writePollIntervalMs?: number
  readonly sleep?: BridgeToolsOptions["sleep"]
  readonly now?: BridgeToolsOptions["now"]
  readonly screenshotMaxBytes?: number
  readonly generateSnapshotId?: BridgeToolsOptions["generateSnapshotId"]
  /** 自检诊断覆盖（测试/上层）；缺省取 driver.diagnostics()（如果驱动支持）。 */
  readonly diagnostics?: BridgeDiagnostics | (() => BridgeDiagnostics | undefined)
}

export interface BridgeRuntime {
  readonly driver: BrowserDriver
  readonly tools: BridgeTools
  readonly handlers: ToolHandlerRegistry
  /** 当前自检诊断读取器（best-effort；驱动不支持则为 undefined）。 */
  readonly diagnostics?: () => BridgeDiagnostics | undefined
}

/**
 * 构造桥运行时（驱动 + 工具执行面 + RelayClient handler 表）。
 * 只创建对象，不调用 `driver.connect()`、不建 WebSocket；首次工具调用才连浏览器。
 */
export function createBridgeRuntime(options: BridgeRuntimeOptions = {}): BridgeRuntime {
  const env = options.env ?? process.env
  const driver = options.driver ?? createBrowserDriver(browserDriverOptionsFromEnv(env))
  const siteSkillProvider: SiteSkillProvider =
    options.siteSkillProvider ?? ((system: string): SiteSkillInfo | null => loadLocalSiteSkill(system, env))
  const tools = createBridgeTools({
    driver,
    env,
    siteSkillProvider,
    ...(options.userActivity === undefined ? {} : { userActivity: options.userActivity }),
    ...(options.writeSettleTimeoutMs === undefined ? {} : { writeSettleTimeoutMs: options.writeSettleTimeoutMs }),
    ...(options.writePollIntervalMs === undefined ? {} : { writePollIntervalMs: options.writePollIntervalMs }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.screenshotMaxBytes === undefined ? {} : { screenshotMaxBytes: options.screenshotMaxBytes }),
    ...(options.generateSnapshotId === undefined ? {} : { generateSnapshotId: options.generateSnapshotId }),
  })
  const diagnostics =
    options.diagnostics === undefined
      ? driver.diagnostics === undefined
        ? undefined
        : () => {
            try {
              return driver.diagnostics!()
            } catch {
              return undefined
            }
          }
      : typeof options.diagnostics === "function"
        ? options.diagnostics
        : () => options.diagnostics as BridgeDiagnostics
  return {
    driver,
    tools,
    handlers: tools.handlers(),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  }
}

export interface StartRelayOutcome {
  readonly exitCode: number
  readonly authFailed: boolean
}

async function startRelay(config: BridgeConfig, runtime: BridgeRuntime = createBridgeRuntime()): Promise<StartRelayOutcome> {
  return await new Promise<StartRelayOutcome>((resolve) => {
    let settled = false
    const finish = (exitCode: number, authFailed = false) => {
      if (settled) return
      settled = true
      client.stop()
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      resolve({ exitCode, authFailed })
    }
    const onSignal = () => finish(0)

    const client = new RelayClient({
      serverUrl: config.serverUrl,
      token: config.token,
      terminalName: config.terminalName,
      version: BRIDGE_VERSION,
      // T017：桥执行面 handler 由 createBridgeRuntime 统一注册（页面读/填/写工具）；
      // list_systems / get_site_skill 由中继本地读取站点技能，不在此注册。
      handlers: runtime.handlers,
      ...(runtime.diagnostics === undefined ? {} : { diagnostics: runtime.diagnostics }),
      recheck: async () => {
        const driver = runtime.driver
        if (driver.isConnected === undefined || !driver.isConnected()) await driver.connect()
      },
      onReplaced: (info) => {
        // 4001 = 同账号新连接上线替换本终端：RelayClient 已终止重连，输出固定中文文案后干净退出。
        console.error(info.message)
        finish(0)
      },
      onAuthFailed: (info) => {
        // 4401 = token 不匹配/绑定已撤销：重连不会自愈；先停掉重连并清掉陈旧 bridge.json。
        // fix wave2：清完再由 main 尝试用当前文件名配对码即时重配（若存在），否则退出提示重新配对。
        if (info.reason === "closed_4401") {
          client.stop()
          console.error("本机助手配对已失效，请回到 openhive 右侧卡片重新配对。")
          void removeBridgeConfig().finally(() => finish(1, true))
        }
      },
    })

    process.once("SIGINT", onSignal)
    process.once("SIGTERM", onSignal)
    client.start()
  })
}

/**
 * 配对/启动成功后 best-effort 注册 Windows 开机自启（FR-004）；任何失败只记录日志，不阻断配对/连接。
 * 非 Windows 记录 unsupported；源码/开发运行（`bun src/index.ts`）记录 skipped 且不碰注册表；
 * opt-out 时清理已有启动项。升级后首次以新编译 exe 启动会覆盖 HKCU Run 值指向新 exe 路径。
 */
async function applyAutostart(
  options: AutostartOptions,
  log: (message: string) => void = (message) => console.error(message),
): Promise<AutostartOutcome> {
  const outcome = await ensureAutostartAfterPairing(options)
  if (outcome.status === "failed") log(`本机助手开机自启设置失败（不影响使用）：${outcome.message ?? "未知原因"}`)
  else if (outcome.status === "unsupported") log("本机助手开机自启：当前平台不支持，已跳过（仅 Windows 支持）")
  else if (outcome.status === "skipped") log(outcome.message ?? "当前运行模式跳过开机自启")
  return outcome
}

function runtimeAutostartOptions(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  platform: string = process.platform,
  executablePath: string = process.execPath,
  moduleDir: string = import.meta.dir,
): AutostartOptions {
  return {
    argv,
    env,
    platform,
    executablePath,
    moduleDir,
    compiled: isCompiledBridgeRuntime({ executablePath, moduleDir }),
  }
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const env = process.env
  const existing = await loadBridgeConfig()
  const decision = planBridgeStartup({ existing, argv, env, executablePath: process.execPath })
  const autostartOptions = runtimeAutostartOptions(argv, env)

  let config: BridgeConfig
  if (decision.kind === "connect") {
    config = decision.config
    // 复用已有配对时也 best-effort 刷新自启条目：升级/重装后首次运行把 HKCU Run 指向当前编译 exe；
    // 用户显式 opt-out 时清理旧条目；源码/开发运行由 ensure 跳过（不写 bun.exe）。
    await applyAutostart(autostartOptions)
  } else {
    const paired = await pairOnStartup({
      argv,
      env,
      executablePath: process.execPath,
      config: existing,
      // 重配对保留已有终端名（避免用户每配对一次就变回「本机助手」）。
      terminalName: existing?.terminalName,
    })
    if (!paired.ok) {
      console.error(paired.message)
      return 1
    }
    config = paired.config
    await applyAutostart(autostartOptions)
  }

  // fix wave2：陈旧 bridge.json 连上即 4401 时，startRelay 已清理配置；若当前可执行文件名带新配对码
  // （重装/重新下载），立即用它配对一次再连接，无需用户手动重跑。
  const first = await startRelay(config)
  if (!first.authFailed) return first.exitCode
  const repairCode = repairPairCodeAfterAuthFailure({ argv, env, executablePath: process.execPath })
  if (repairCode === null) return first.exitCode
  const repaired = await pairOnStartup({
    argv,
    env,
    executablePath: process.execPath,
    config: existing,
    terminalName: existing?.terminalName,
  })
  if (!repaired.ok) {
    console.error(repaired.message)
    return 1
  }
  await applyAutostart(autostartOptions)
  return (await startRelay(repaired.config)).exitCode
}

if (import.meta.main) {
  const code = await main()
  if (code !== 0) process.exit(code)
}
