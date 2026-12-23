/**
 * 028 本机助手：配对码解析、一次性配对与本地 bridge.json 持久化（T015 / FR-004 / FR-019 / FR-020）。
 *
 * 配对码来源优先级（contracts/bridge-protocol.md §7）：
 * `--pair <code>` 参数 → env `OPENHIVE_BRIDGE_PAIR_CODE` → 自身可执行文件名
 * `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`（旧无 -s- 也兼容）。均无则返回固定中文指引，
 * 由入口打印后非零退出（本模块不直接打印，也不记录配对码或 token）。
 *
 * 服务端基地址优先级：显式注入 > `--server <url>` > env `OPENHIVE_BRIDGE_SERVER_URL` >
 * 下载文件名内嵌 origin（远端终端据此发现配对服务端）> 已有配置 origin > 本机缺省 `http://127.0.0.1:4096`。
 *
 * 配对成功只把 `{ token, serverUrl, bridgeId, terminalName }` 写进
 * `<用户目录>/openhive-browser-bridge/bridge.json`，目录按需创建、文件权限尽力 `.chmod 0600`；
 * 配对码与 token 明文绝不出现在错误信息、日志或配置文件里（配置文件只有 token，没有配对码）。
 */

import { chmod as fsChmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  BRIDGE_PAIR_PATH,
  BRIDGE_VERSION,
  CONFIG_DIR_NAME,
  CONFIG_FILE_NAME,
  DEFAULT_SERVER_BASE_URL,
  DEFAULT_TERMINAL_NAME,
  PAIR_CODE_ARG,
  PAIR_CODE_ENV,
  PAIR_CODE_FILENAME_REGEX,
  PAIR_GUIDANCE,
  SERVER_URL_ARG,
  SERVER_URL_ENV,
} from "./constants"

export type Env = Record<string, string | undefined>

export interface PairingCodeResolution {
  readonly code: string
  readonly source: "argv" | "env" | "filename"
}

export interface ResolvePairingCodeInput {
  readonly argv?: readonly string[]
  readonly env?: Env
  readonly executablePath?: string
}

export interface BridgeConfig {
  readonly token: string
  readonly serverUrl: string
  readonly bridgeId: string
  readonly terminalName: string
}

export interface BridgeConfigLocation {
  readonly homeDir?: string
  readonly configDir?: string
}

export interface BridgeConfigSaveOptions extends BridgeConfigLocation {
  /** 测试可注入 chmod；缺省用 node:fs/promises 的 chmod，失败按 best-effort 忽略。 */
  readonly chmod?: (path: string, mode: number) => Promise<void>
}

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<Response>

export type PairFailure =
  | { readonly ok: false; readonly kind: "missing_code"; readonly message: string }
  | { readonly ok: false; readonly kind: "http"; readonly status: number; readonly code: string; readonly message: string }
  | { readonly ok: false; readonly kind: "network"; readonly message: string }
  | { readonly ok: false; readonly kind: "invalid_response"; readonly message: string }
  | { readonly ok: false; readonly kind: "persist"; readonly message: string }

export type PairResult =
  | { readonly ok: true; readonly config: BridgeConfig; readonly configPath: string }
  | PairFailure

export interface PairBridgeOptions extends BridgeConfigLocation {
  readonly code: string
  readonly serverBaseUrl?: string
  readonly argv?: readonly string[]
  readonly executablePath?: string
  readonly env?: Env
  /** 已有 bridge 配置（重配对时用于回退服务端 origin；不覆盖显式/env 地址）。 */
  readonly config?: BridgeConfig | null
  readonly terminalName?: string
  readonly version?: string
  readonly fetch?: FetchLike
  readonly chmod?: (path: string, mode: number) => Promise<void>
}

export interface PairOnStartupOptions extends Omit<PairBridgeOptions, "code"> {
  readonly argv?: readonly string[]
  readonly executablePath?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

/** 从自身可执行文件名（basename）解析 8 位配对码；支持 `.exe`、无扩展名与 `-s-<origin>` 段。 */
export function parsePairCodeFromPath(filePath: string): string | null {
  const base = filePath.split(/[\\/]/).pop() ?? ""
  const match = PAIR_CODE_FILENAME_REGEX.exec(base)
  return match?.[1] === undefined ? null : match[1].toUpperCase()
}

/**
 * 从下载文件名解析服务端 origin（`openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`）。
 * 只接受 http/https origin；缺段、畸形 base64 或非 http(s) 一律返回 null。
 */
export function parseServerOriginFromPath(filePath: string): string | null {
  const base = filePath.split(/[\\/]/).pop() ?? ""
  const match = PAIR_CODE_FILENAME_REGEX.exec(base)
  const encoded = match?.[2]
  if (encoded === undefined || encoded === "") return null
  let decoded: string
  try {
    decoded = Buffer.from(encoded, "base64url").toString("utf8").trim()
  } catch {
    return null
  }
  try {
    const parsed = new URL(decoded)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.origin
  } catch {
    return null
  }
}

/** 解析 `--server <url>` / `--server=<url>`（只接受 http/https 绝对地址）。 */
export function parseServerFlag(argv: readonly string[] | undefined): string | null {
  if (argv === undefined) return null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    let value: string | null = null
    if (arg === SERVER_URL_ARG) {
      const next = argv[index + 1]
      if (typeof next === "string" && !next.startsWith("-") && next.trim() !== "") value = next.trim()
    } else if (arg.startsWith(`${SERVER_URL_ARG}=`)) {
      const raw = arg.slice(SERVER_URL_ARG.length + 1).trim()
      if (raw !== "") value = raw
    }
    if (value === null) continue
    try {
      const parsed = new URL(value)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return stripTrailingSlash(value)
    } catch {
      // 非绝对 URL：忽略该参数，继续落到下一来源。
    }
  }
  return null
}

/**
 * 按契约优先级解析配对码：`--pair`（含 `--pair=<code>`）→ env → 自身文件名。
 * 空白/缺值视为未提供，继续落到下一来源；返回的 code 做 trim + 大写归一。
 */
export function resolvePairingCode(input: ResolvePairingCodeInput): PairingCodeResolution | null {
  const argv = input.argv ?? []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === PAIR_CODE_ARG) {
      const next = argv[index + 1]
      if (typeof next === "string" && !next.startsWith("-") && next.trim() !== "") {
        return { code: next.trim().toUpperCase(), source: "argv" }
      }
      continue
    }
    if (arg.startsWith(`${PAIR_CODE_ARG}=`)) {
      const value = arg.slice(PAIR_CODE_ARG.length + 1).trim()
      if (value !== "") return { code: value.toUpperCase(), source: "argv" }
    }
  }

  const fromEnv = nonEmptyString((input.env ?? {})[PAIR_CODE_ENV])
  if (fromEnv !== null) return { code: fromEnv.toUpperCase(), source: "env" }

  if (input.executablePath !== undefined) {
    const fromPath = parsePairCodeFromPath(input.executablePath)
    if (fromPath !== null) return { code: fromPath, source: "filename" }
  }
  return null
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "")
}

function httpOriginFromServerUrl(serverUrl: string): string | null {
  try {
    const parsed = new URL(serverUrl)
    if (parsed.protocol === "wss:") parsed.protocol = "https:"
    else if (parsed.protocol === "ws:") parsed.protocol = "http:"
    else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.origin
  } catch {
    return null
  }
}

/**
 * 解析配对请求的服务端基地址优先级：
 * 显式注入 > `--server <url>` > env `OPENHIVE_BRIDGE_SERVER_URL` > 下载文件名内嵌 origin
 * > 已有配置里 `serverUrl` 的 origin（ws→http / wss→https）> 本机缺省。
 */
export function resolveServerBaseUrl(options: {
  readonly serverBaseUrl?: string
  readonly argv?: readonly string[]
  readonly env?: Env
  readonly executablePath?: string
  readonly config?: BridgeConfig | null
}): string {
  const explicit = nonEmptyString(options.serverBaseUrl)
  if (explicit !== null) return stripTrailingSlash(explicit)

  const fromArgv = parseServerFlag(options.argv)
  if (fromArgv !== null) return fromArgv

  const fromEnv = nonEmptyString((options.env ?? {})[SERVER_URL_ENV])
  if (fromEnv !== null) return stripTrailingSlash(fromEnv)

  const fromFilename =
    options.executablePath === undefined ? null : parseServerOriginFromPath(options.executablePath)
  if (fromFilename !== null) return fromFilename

  const fromConfig = options.config ? httpOriginFromServerUrl(options.config.serverUrl) : null
  if (fromConfig !== null) return fromConfig

  return DEFAULT_SERVER_BASE_URL
}

export function bridgeConfigDir(location: BridgeConfigLocation = {}): string {
  const configDir = nonEmptyString(location.configDir)
  if (configDir !== null) return configDir
  const home = nonEmptyString(location.homeDir) ?? homedir()
  return join(home, CONFIG_DIR_NAME)
}

export function bridgeConfigPath(location: BridgeConfigLocation = {}): string {
  return join(bridgeConfigDir(location), CONFIG_FILE_NAME)
}

function parseBridgeConfig(value: unknown): BridgeConfig | null {
  if (!isRecord(value)) return null
  const token = nonEmptyString(value.token)
  const serverUrl = nonEmptyString(value.serverUrl)
  const bridgeId = nonEmptyString(value.bridgeId)
  const terminalName = nonEmptyString(value.terminalName)
  if (token === null || serverUrl === null || bridgeId === null || terminalName === null) return null
  return { token, serverUrl, bridgeId, terminalName }
}

/** 读取本地 bridge.json；不存在、损坏或缺字段一律视为未配对（返回 null）。 */
export async function loadBridgeConfig(location: BridgeConfigLocation = {}): Promise<BridgeConfig | null> {
  try {
    const text = await readFile(bridgeConfigPath(location), "utf8")
    return parseBridgeConfig(JSON.parse(text))
  } catch {
    return null
  }
}

/** 写入本地 bridge.json（创建目录、目录 0700 / 文件 0600 尽力收紧），返回文件路径。 */
export async function saveBridgeConfig(config: BridgeConfig, options: BridgeConfigSaveOptions = {}): Promise<string> {
  const dir = bridgeConfigDir(options)
  const file = bridgeConfigPath(options)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const chmodImpl = options.chmod ?? ((path: string, mode: number) => fsChmod(path, mode))
  try {
    await chmodImpl(dir, 0o700)
  } catch {
    // 权限收紧是 best-effort：Windows/特殊文件系统可能不支持，不阻断配对。
  }
  const payload = JSON.stringify(
    {
      token: config.token,
      serverUrl: config.serverUrl,
      bridgeId: config.bridgeId,
      terminalName: config.terminalName,
    },
    null,
    2,
  )
  await writeFile(file, `${payload}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    await chmodImpl(file, 0o600)
  } catch {
    // 同上：文件权限收紧 best-effort。
  }
  return file
}

/** 删除本地 bridge.json（配对失效时清理陈旧 token）；不存在或删除失败不抛错。 */
export async function removeBridgeConfig(location: BridgeConfigLocation = {}): Promise<void> {
  try {
    await unlink(bridgeConfigPath(location))
  } catch {
    // 文件不存在/不可删一律忽略：清理是辅助动作。
  }
}

function defaultHttpMessage(status: number): string {
  if (status === 401) return "配对码无效或已过期"
  if (status === 400) return "配对请求无效"
  return "配对失败，请重试"
}

function defaultHttpCode(status: number): string {
  if (status === 401) return "pairing_invalid"
  if (status === 400) return "bad_request"
  return `http_${status}`
}

async function parseJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/**
 * `POST {serverBaseUrl}/openhive/browser-automation/bridge/pair` 换取 bridge token，
 * 成功写入本地 bridge.json 并返回配置；任何失败都不落盘、不把配对码写进错误。
 */
export async function pairBridge(options: PairBridgeOptions): Promise<PairResult> {
  const code = options.code.trim().toUpperCase()
  if (code === "") return { ok: false, kind: "missing_code", message: PAIR_GUIDANCE }

  const serverBaseUrl = resolveServerBaseUrl({
    serverBaseUrl: options.serverBaseUrl,
    ...(options.argv === undefined ? {} : { argv: options.argv }),
    env: options.env,
    ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
    config: options.config,
  })
  const url = `${serverBaseUrl}${BRIDGE_PAIR_PATH}`
  const terminalName = nonEmptyString(options.terminalName) ?? DEFAULT_TERMINAL_NAME
  const version = nonEmptyString(options.version) ?? BRIDGE_VERSION
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init))

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, terminalName, version }),
    })
  } catch {
    return { ok: false, kind: "network", message: "无法连接 openhive 服务端，请检查网络后重试" }
  }

  const body = await parseJsonBody(response)
  if (!response.ok) {
    const record = isRecord(body) ? body : {}
    const codeText = nonEmptyString(record.code) ?? defaultHttpCode(response.status)
    const message = nonEmptyString(record.message) ?? defaultHttpMessage(response.status)
    return { ok: false, kind: "http", status: response.status, code: codeText, message }
  }

  if (!isRecord(body) || body.ok !== true) {
    return { ok: false, kind: "invalid_response", message: "服务端返回格式无效" }
  }
  const token = nonEmptyString(body.token)
  const serverUrl = nonEmptyString(body.serverUrl)
  const bridgeId = nonEmptyString(body.bridgeId)
  if (token === null || serverUrl === null || bridgeId === null) {
    return { ok: false, kind: "invalid_response", message: "服务端返回格式无效" }
  }

  const config: BridgeConfig = { token, serverUrl, bridgeId, terminalName }
  try {
    const configPath = await saveBridgeConfig(config, options)
    return { ok: true, config, configPath }
  } catch {
    return { ok: false, kind: "persist", message: "保存本机配对信息失败，请检查用户目录权限后重试" }
  }
}

/** 按来源解析配对码后调用 `pairBridge`；无码时返回固定中文指引（不请求服务端）。 */
export async function pairOnStartup(options: PairOnStartupOptions): Promise<PairResult> {
  const resolved = resolvePairingCode({
    argv: options.argv,
    env: options.env,
    executablePath: options.executablePath,
  })
  if (resolved === null) return { ok: false, kind: "missing_code", message: PAIR_GUIDANCE }
  return pairBridge({ ...options, code: resolved.code })
}

function originOfServerUrl(serverUrl: string): string | null {
  try {
    const parsed = new URL(serverUrl)
    if (parsed.protocol === "ws:") parsed.protocol = "http:"
    else if (parsed.protocol === "wss:") parsed.protocol = "https:"
    else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.origin
  } catch {
    return null
  }
}

export type BridgeStartupPlan =
  | { readonly kind: "connect"; readonly config: BridgeConfig }
  | { readonly kind: "pair"; readonly reason: "explicit" | "no_config" | "filename_new_origin" }

/**
 * 【保留的定制 · 同步上游时不要丢】028 fix wave2：启动决策（可单测的纯函数）。
 *
 * - `--pair`/env 显式配对码 → 配对；
 * - 无 bridge.json → 配对（`pairOnStartup` 会再按文件名解析，必要时给固定指引）；
 * - 有 bridge.json 且下载文件名带 `-s-<origin>`，但 origin 与已有配置不同（重装/换服务端）
 *   → **优先新文件名配对码** 重新配对，避免沿用陈旧绑定；
 * - 其余复用已有 bridge.json；若旧绑定已失效，服务端 4401 → 自动清理陈旧配置后
 *   若文件名仍带配对码立即再配对（见 `index.ts` 启动循环与 `repairPairCodeAfterAuthFailure`）。
 */
export function planBridgeStartup(input: {
  readonly existing: BridgeConfig | null
  readonly argv?: readonly string[]
  readonly env?: Env
  readonly executablePath?: string
}): BridgeStartupPlan {
  const explicit = resolvePairingCode({ argv: input.argv, env: input.env })
  if (explicit !== null) return { kind: "pair", reason: "explicit" }
  if (input.existing === null) return { kind: "pair", reason: "no_config" }
  if (input.executablePath !== undefined && parsePairCodeFromPath(input.executablePath) !== null) {
    const filenameOrigin = parseServerOriginFromPath(input.executablePath)
    const existingOrigin = originOfServerUrl(input.existing.serverUrl)
    if (filenameOrigin !== null && existingOrigin !== null && filenameOrigin !== existingOrigin) {
      return { kind: "pair", reason: "filename_new_origin" }
    }
  }
  return { kind: "connect", config: input.existing }
}

/** 4401 清理陈旧 bridge.json 后可从当前可执行文件名/参数拿到的配对码（无则 null）。 */
export function repairPairCodeAfterAuthFailure(input: {
  readonly argv?: readonly string[]
  readonly env?: Env
  readonly executablePath?: string
}): string | null {
  const resolved = resolvePairingCode(input)
  return resolved === null ? null : resolved.code
}
