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

import { BRIDGE_VERSION } from "./constants"
import { createBrowserDriver, type BrowserDriver } from "./cdp"
import { loadBridgeConfig, pairOnStartup, removeBridgeConfig, resolvePairingCode, type BridgeConfig } from "./pair"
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
}

export interface BridgeRuntime {
  readonly driver: BrowserDriver
  readonly tools: BridgeTools
  readonly handlers: ToolHandlerRegistry
}

/**
 * 构造桥运行时（驱动 + 工具执行面 + RelayClient handler 表）。
 * 只创建对象，不调用 `driver.connect()`、不建 WebSocket；首次工具调用才连浏览器。
 */
export function createBridgeRuntime(options: BridgeRuntimeOptions = {}): BridgeRuntime {
  const env = options.env ?? process.env
  const driver = options.driver ?? createBrowserDriver()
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
  return { driver, tools, handlers: tools.handlers() }
}

async function startRelay(config: BridgeConfig, runtime: BridgeRuntime = createBridgeRuntime()): Promise<number> {
  return await new Promise<number>((resolve) => {
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      client.stop()
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      resolve(code)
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
      onReplaced: (info) => {
        // 4001 = 同账号新连接上线替换本终端：RelayClient 已终止重连，输出固定中文文案后干净退出。
        console.error(info.message)
        finish(0)
      },
      onAuthFailed: (info) => {
        // 4401 = token 不匹配/绑定已撤销：重连不会自愈；先停掉重连并清掉陈旧 bridge.json，再让用户重新配对。
        if (info.reason === "closed_4401") {
          client.stop()
          console.error("本机助手配对已失效，请回到 openhive 右侧卡片重新配对。")
          void removeBridgeConfig().finally(() => finish(1))
        }
      },
    })

    process.once("SIGINT", onSignal)
    process.once("SIGTERM", onSignal)
    client.start()
  })
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const env = process.env
  const existing = await loadBridgeConfig()
  const explicit = resolvePairingCode({ argv, env })

  let config: BridgeConfig
  if (explicit === null && existing !== null) {
    config = existing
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
  }

  return await startRelay(config)
}

if (import.meta.main) {
  const code = await main()
  if (code !== 0) process.exit(code)
}
