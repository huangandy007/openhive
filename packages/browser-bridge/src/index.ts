/**
 * 028 本机助手入口（T015 骨架；T016/T017 在此接入 CDP 驱动、快照与工具执行面）。
 *
 * 启动顺序（contracts/bridge-protocol.md §7）：
 * 1. 已有有效 bridge.json 且未显式给 `--pair`/环境变量配对码 → 复用 token 重连（下载文件名里残留的
 *    配对码是一次性的，不能每次启动都拿去重配）；
 * 2. 否则按 `--pair` → env → 自身文件名解析配对码 → `POST bridge/pair` → 写 bridge.json；
 * 3. 均无配对码 → 打印固定中文指引并非零退出（不常驻）；
 * 4. 配对/读取成功后连中继 WebSocket；收到 4401（配对失效/被替换）时停止并提示重新配对。
 *
 * 不打印配对码与 bridge token。
 */

import { BRIDGE_VERSION } from "./constants"
import { loadBridgeConfig, pairOnStartup, resolvePairingCode, type BridgeConfig } from "./pair"
import { RelayClient } from "./relay-client"

async function startRelay(config: BridgeConfig): Promise<number> {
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
      // T016/T017：在此注册页面工具 handler（setHandler / options.handlers）；
      // 未注册的工具由 RelayClient 统一回 `{ ok:false, error:{ code:"unknown_tool" } }`。
      handlers: {},
      onAuthFailed: (info) => {
        // 4401 = token 不匹配/绑定已撤销/被新配对替换：重连不会自愈，停下让用户重新配对。
        if (info.reason === "closed_4401") {
          console.error("本机助手配对已失效，请回到 openhive 右侧卡片重新配对。")
          finish(1)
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
