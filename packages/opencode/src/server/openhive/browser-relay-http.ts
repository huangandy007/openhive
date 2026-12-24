export * as OpenhiveBrowserRelay from "./browser-relay-http"

/**
 * 028 · 内网系统浏览器自动化：中继进程内 HTTP MCP 入口与配置写入（T010）。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 浏览器自动化（028）。
 *
 * ## 形态（research §1 / FR-022 / FR-027）
 *
 * - **进程内**起一个 `Bun.serve`，只绑 `127.0.0.1`（loopback 是唯一访问控制，绝不改
 *   `0.0.0.0`）；端口默认 `0`（系统分配），可用 `OPENHIVE_BROWSER_RELAY_PORT` 指定。
 * - `/mcp` 复用 `case-mcp-http.ts` 的 SDK 无状态模式：每个请求新建 `Server` +
 *   `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })`，
 *   **响应体流完后**再关 transport/server（提前关会把 SSE 掐成半截）。
 * - 每请求 `Server` 由 T009 `createBrowserMcpServer` 建；生产侧在启动时只构造**一份**
 *   `BrowserCallDispatcher` 注入所有请求——它构造时把派发回调挂到 `BrowserHub`，多个派发器
 *   会互相覆盖（`setHandlers` 后注册为准）。T014 扩队列/会话绑定请直接扩这个派发器，
 *   不要在同一个 Hub 上再挂第二个。
 * - 就绪后经 `mcp-config-writer.ts` 的 `串行写Effect` 写全局配置
 *   `mcp["openhive-browser"] = { type:"remote", url:"http://127.0.0.1:<port>/mcp" }`；
 *   关闭时经同一串行写者移除该键（`updateGlobal` 的 `undefined` 即删除）。`openhive-browser`
 *   已列入 `BUILTIN_MCP_SERVERS`，所以 `replaceGlobalMcp` 整段替换 mcp 时会原样保留它。
 * - 开关 `browserAutomationEnabled(env)`（`OPENHIVE_BROWSER_AUTOMATION_ENABLED=1`，默认关）：
 *   关闭时不监听、不写配置；已有的 `/openhive/browser-automation/*` 路由（T006）自行 404 /
 *   `status.enabled=false`。
 * - 收尾：`server.stop(true)` 关监听并断开活跃 HTTP 连接，再移除全局配置键；桥 WS 长连接
 *   归 T007 的 `WebSocketTracker` / 主服务收尾，本模块不重复关 `BrowserHub`。
 * - `isPaired` 由生产层注入 T002 `getActiveBridgeByUser`：未配对/绑定已撤销在派发前以
 *   `not_paired` 拒绝（与「本机助手未在线」的 `bridge_offline` 区分开）。
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  BROWSER_MCP_SERVER,
  browserAutomationEnabled,
  metricsIntervalMs as metricsIntervalMsOf,
} from "@opencode-ai/auth/browser-automation"
import { getActiveBridgeByUser } from "@opencode-ai/auth/browser-bridge"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { workspaceRoot as workspaceRootOf } from "@opencode-ai/auth/workspace"
import { sql } from "drizzle-orm"
import { Cause, Effect, Layer } from "effect"
import { Config } from "@/config/config"
import { createBrowserWriteAudit, type BrowserWriteAuditSink } from "./browser-audit"
import { createBrowserMcpServer, type SiteSkillViewer } from "./browser-mcp-server"
import { createSiteSkillSource, type SiteSkillSource } from "./browser-site-skill-source"
import { snapshotBrowserMetrics, type BrowserMetricsSnapshot } from "./browser-metrics"
import type { BrowserBroker, LocalBrokerBridge } from "./browser-broker"
import { BrowserCallDispatcher, browserHub, type BrowserHub } from "./browser-relay"
import { 串行写Effect } from "./mcp-config-writer"
import { OpenhivePg } from "./pg"

/** 显式指定监听端口；缺省 / 非法 / 0 均由系统分配。 */
export const PORT_ENV = "OPENHIVE_BROWSER_RELAY_PORT"
export const MCP_PATH = "/mcp"
/** 无鉴权 loopback 服务：绑定地址就是访问控制，绝不能改成 `0.0.0.0`。 */
export const LOOPBACK_HOSTNAME = "127.0.0.1"
/**
 * 工具调用可能跑 30s（读）/ 60s（写）；Bun 默认 `idleTimeout` 10s 会提前切断连接。
 * 255 是 Bun 允许的上限（与 `case-mcp-http.ts` 同一条实测理由）。
 */
export const IDLE_TIMEOUT_SECONDS = 255

/** 首启端口：缺省 / 非整数 / 超出 1..65535 ⇒ 0（系统分配）。 */
export function relayPortOf(env: Record<string, string | undefined>): number {
  const raw = env[PORT_ENV]
  if (raw === undefined || raw.trim() === "") return 0
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0
}

/** 就绪后写进全局配置的补丁（单独导出以便钉住形状）。 */
export function relayConfigPatch(port: number) {
  return {
    mcp: {
      [BROWSER_MCP_SERVER]: { type: "remote" as const, url: `http://${LOOPBACK_HOSTNAME}:${port}${MCP_PATH}` },
    },
  }
}

/** 关闭时移除配置键的补丁（`patchJsonc` / `mergeDeep` 的 `undefined` 即删除）。 */
export function relayClearConfigPatch() {
  return { mcp: { [BROWSER_MCP_SERVER]: undefined } } as unknown as Config.Info
}

/** 等配置写入完成的 `Effect`：失败只记日志（类型名），绝不让启动/收尾抛出去。 */
function writeGlobalConfig(
  config: Pick<Config.Interface, "updateGlobal">,
  patch: Config.Info,
  label: string,
): Effect.Effect<boolean> {
  return 串行写Effect(Effect.suspend(() => config.updateGlobal(patch))).pipe(
    Effect.tap((result) => Effect.logInfo(label, { changed: result.changed })),
    Effect.map(() => true),
    Effect.catchCause((cause) =>
      // 只记类型名：全局 mcp 段可能含凭据，配置解析失败消息会整段嵌入原文。
      Effect.logError(`${label}失败`, {
        error: Cause.prettyErrors(cause).map((error) => error.name),
      }).pipe(Effect.map(() => false)),
    ),
  )
}

function jsonError(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

/** 收尾失败只记不漏：连接已经交回，抛出去会变成未处理拒绝。 */
async function closeQuietly(server: Server, transport: WebStandardStreamableHTTPServerTransport): Promise<void> {
  try {
    await transport.close()
  } catch (error) {
    void error
  }
  try {
    await server.close()
  } catch (error) {
    void error
  }
}

/**
 * 把响应体包一层：**流结束（或消费方取消）后**再关 transport / server。
 * 不能在 `handleRequest` 返回后立刻关——`response.body` 可能还是未消费的 SSE 流。
 */
function closeAfterBody(response: Response, close: () => void): Response {
  const body = response.body
  if (body === null) {
    close()
    return response
  }
  const reader = body.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          close()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        close()
        controller.error(error)
      }
    },
    cancel() {
      close()
      void reader.cancel().catch(() => {})
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/**
 * 处理一次 `/mcp` 请求（无状态：每请求一套 server + transport）。
 * 收尾恰好一次：① 响应体流完/取消；② 异常 ⇒ 收尾后原样抛出；③ 无 body（如 202）当场收尾。
 */
async function handleMcp(createServer: () => Server, request: Request): Promise<Response> {
  if (request.method === "GET") {
    // 无状态模式没有可回放事件流，SDK 要求 GET 回 405（否则客户端会卡在等 SSE）。
    return new Response(null, { status: 405, headers: { allow: "POST" } })
  }
  const server = createServer()
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    void closeQuietly(server, transport)
  }
  try {
    await server.connect(transport)
    const response = await transport.handleRequest(request)
    return closeAfterBody(response, close)
  } catch (error) {
    close()
    throw error
  }
}

/** 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-028）：生产中继指标日志注入缝。 */
export type BrowserMetricsLogger = (snapshot: BrowserMetricsSnapshot, reason: "interval" | "stop") => void

function defaultMetricsLogger(snapshot: BrowserMetricsSnapshot, reason: "interval" | "stop"): void {
  console.log("[openhive-browser-metrics]", JSON.stringify({ reason, ...snapshot }))
}

export interface BrowserRelayHttpOptions {
  /** 进程内共享的在线连接表（生产为 `browserHub` 单例）。 */
  readonly hub: BrowserHub
  readonly workspaceRoot: string
  readonly env?: Record<string, string | undefined>
  readonly config: Pick<Config.Interface, "updateGlobal">
  /** 未配对/绑定已撤销探测；生产层注入 T002 `getActiveBridgeByUser`。 */
  readonly isPaired?: (userId: string) => boolean | Promise<boolean>
  /** 单次调用超时覆盖（测试用）；缺省读/填 30s、写 60s。 */
  readonly timeoutMs?: number
  /** 显式端口覆盖；缺省读 `OPENHIVE_BROWSER_RELAY_PORT`（0=随机）。 */
  readonly port?: number
  /** 测试可注入独立派发器；缺省启动时按 hub 建一份并注入所有请求。 */
  readonly dispatcher?: BrowserCallDispatcher
  /** 测试可注入 broker；缺省按 env 构建（local / pg）。 */
  readonly broker?: BrowserBroker
  /** 测试可注入 broker 工厂（需要把 dispatcher 的本地队列入口交给 Pg broker 时用）。 */
  readonly brokerFactory?: (
    env: Record<string, string | undefined>,
    local: LocalBrokerBridge,
  ) => BrowserBroker
  /** 【保留的定制 · 同步上游时不要丢】028 T011：写工具执行审计写入器（缺省不写；层注入 PG 实现）。 */
  readonly audit?: BrowserWriteAuditSink
  /** 【保留的定制 · 同步上游时不要丢】029 T011：站点技能资产来源（测试可注入）；缺省保持 legacy 文件读取。 */
  readonly siteSkills?: SiteSkillSource
  /** 029 T011：可信 `userId` → 读者（含部门；测试可注入）；缺省只带 `userId`、部门空串。 */
  readonly siteSkillViewer?: SiteSkillViewer
  /** 测试可注入 MCP server 工厂；缺省用 T009 `createBrowserMcpServer` + 生产依赖。 */
  readonly createServer?: () => Server
  /**
   * 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-028）：生产指标日志输出（默认 console.log），
   * 周期为 `metricsIntervalMs`（默认 env `OPENHIVE_BROWSER_METRICS_INTERVAL_MS`=60s），stop 时补一次最终快照。
   * 注入 logger 便于测试且不改变中继主流程；logger 抛错不影响转发/收尾。
   */
  readonly metricsLogger?: BrowserMetricsLogger
  /** 指标周期日志间隔（毫秒；0 关闭周期日志，stop 仍输出最终快照）。 */
  readonly metricsIntervalMs?: number
}

export interface BrowserRelayHttpHandle {
  readonly enabled: boolean
  readonly hostname: string | null
  readonly port: number
  readonly url: string | null
  readonly configWritten: boolean
  /** 幂等：关闭监听（含活跃连接）并移除全局配置键。 */
  stop(): Promise<void>
}

interface ResolvedRelayServer {
  readonly createServer: () => Server
  readonly dispatcher: BrowserCallDispatcher | undefined
}

function resolveServerFactory(
  options: BrowserRelayHttpOptions,
  env: Record<string, string | undefined>,
): ResolvedRelayServer {
  if (options.createServer !== undefined) {
    return { createServer: options.createServer, dispatcher: options.dispatcher }
  }
  // 同一 Hub 只挂一份派发器：T009 的 createBrowserMcpServer 默认按 hub 缓存，
  // 这里显式建好一份再注入，确保「启动时只接线一次」。
  // 【保留的定制 · 同步上游时不要丢】028 T014：队列/会话绑定/broker 就在这个实例内生效
  // （传 env 以读取 OPENHIVE_BROWSER_QUEUE_TIMEOUT_MS / BROWSER_BROKER）。
  const dispatcher =
    options.dispatcher ??
    new BrowserCallDispatcher(options.hub, {
      env,
      ...(options.broker === undefined ? {} : { broker: options.broker }),
      ...(options.brokerFactory === undefined ? {} : { brokerFactory: options.brokerFactory }),
    })
  const createServer = () =>
    createBrowserMcpServer({
      hub: options.hub,
      workspaceRoot: options.workspaceRoot,
      env,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.isPaired === undefined ? {} : { isPaired: options.isPaired }),
      ...(options.audit === undefined ? {} : { audit: options.audit }),
      ...(options.siteSkills === undefined ? {} : { siteSkills: options.siteSkills }),
      ...(options.siteSkillViewer === undefined ? {} : { siteSkillViewer: options.siteSkillViewer }),
      dispatcher,
    })
  return { createServer, dispatcher }
}

/**
 * 启动进程内中继（调用方负责在收尾时调用 `stop()`）。
 *
 * 开关关闭直接返回禁用句柄：不监听端口、不写配置。
 */
export async function startBrowserRelayHttp(
  options: BrowserRelayHttpOptions,
): Promise<BrowserRelayHttpHandle> {
  const env = options.env ?? process.env
  if (!browserAutomationEnabled(env)) {
    return {
      enabled: false,
      hostname: null,
      port: 0,
      url: null,
      configWritten: false,
      stop: async () => undefined,
    }
  }

  const resolved = resolveServerFactory(options, env)
  // 【保留的定制 · 同步上游时不要丢】028 T014 修复：pg broker 在启动时订阅频道（owner 实例
  // 必须 LISTEN 才能收到远端派发）；local broker 在 dispatcher.listen 内直接 no-op，保持懒连接。
  if (resolved.dispatcher !== undefined) {
    try {
      await resolved.dispatcher.listen()
    } catch (error) {
      try {
        await resolved.dispatcher.close()
      } catch (closeError) {
        void closeError
      }
      throw error
    }
  }
  const requestedPort = options.port ?? relayPortOf(env)
  let server: ReturnType<typeof Bun.serve>
  try {
    server = Bun.serve({
      hostname: LOOPBACK_HOSTNAME,
      port: requestedPort,
      idleTimeout: IDLE_TIMEOUT_SECONDS,
      fetch: (request) => {
        const url = new URL(request.url)
        if (url.pathname !== MCP_PATH) return jsonError(404, { error: "not_found" })
        return handleMcp(resolved.createServer, request)
      },
    })
  } catch (error) {
    if (resolved.dispatcher !== undefined) {
      try {
        await resolved.dispatcher.close()
      } catch (closeError) {
        void closeError
      }
    }
    throw error
  }
  const port = server.port ?? 0
  const url = `http://${LOOPBACK_HOSTNAME}:${port}${MCP_PATH}`

  const configWritten = await Effect.runPromise(
    writeGlobalConfig(options.config, relayConfigPatch(port) as Config.Info, "浏览器中继配置写入"),
  )

  // 【保留的定制 · 同步上游时不要丢】028 fix wave2（FR-028）：生产中继指标日志（可注入 logger）。
  const metricsLogger = options.metricsLogger ?? defaultMetricsLogger
  const metricsInterval = options.metricsIntervalMs ?? metricsIntervalMsOf(env)
  const emitMetrics = (reason: "interval" | "stop"): void => {
    try {
      metricsLogger(snapshotBrowserMetrics(), reason)
    } catch (error) {
      void error
    }
  }
  const metricsTimer =
    Number.isFinite(metricsInterval) && metricsInterval > 0
      ? setInterval(() => emitMetrics("interval"), Math.floor(metricsInterval))
      : undefined
  metricsTimer?.unref?.()

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    if (metricsTimer !== undefined) clearInterval(metricsTimer)
    try {
      await server.stop(true)
    } catch (error) {
      void error
    }
    emitMetrics("stop")
    // 【保留的定制 · 同步上游时不要丢】028 T014 修复：收尾关闭 broker（释放 LISTEN/连接/未决调用）。
    if (resolved.dispatcher !== undefined) {
      try {
        await resolved.dispatcher.close()
      } catch (error) {
        void error
      }
    }
    if (!configWritten) return
    await Effect.runPromise(
      writeGlobalConfig(options.config, relayClearConfigPatch(), "浏览器中继配置清理"),
    )
  }

  return {
    enabled: true,
    hostname: server.hostname ?? LOOPBACK_HOSTNAME,
    port,
    url,
    configWritten,
    stop,
  }
}

export interface BrowserRelayLayerOptions {
  readonly env?: Record<string, string | undefined>
  readonly hub?: BrowserHub
  readonly workspaceRoot?: string
  readonly isPaired?: (userId: string) => boolean | Promise<boolean>
  readonly timeoutMs?: number
  readonly port?: number
  /** 【保留的定制 · 同步上游时不要丢】028 T011：写工具执行审计覆盖（测试用）；缺省基于 `OpenhivePg`。 */
  readonly audit?: BrowserWriteAuditSink
  /** 029 T011：站点技能资产来源覆盖（测试用）；缺省基于 `OpenhivePg` 惰性构造。 */
  readonly siteSkills?: SiteSkillSource
  /** 029 T011：读者解析覆盖（测试用）；缺省按 `auth.user.dept` 查部门。 */
  readonly siteSkillViewer?: SiteSkillViewer
}

/** 029 T011：按 `assets.ts 取部门` 同一 SQL 模式查 `auth.user.dept`（惰性 `pg()`）。 */
async function siteSkillDepartmentOf(pgService: OpenhivePg.Interface, userId: string): Promise<string> {
  const rows = rowsOf(await pgService.pg().execute(sql`select dept from auth.user where id = ${userId}`))
  const department = rows[0]?.["dept"]
  return typeof department === "string" ? department : ""
}

/** 029 T011：生产 `AssetViewer` 解析器（启动期不触库，请求期才查部门）。 */
function siteSkillViewerFromPg(pgService: OpenhivePg.Interface): SiteSkillViewer {
  return async (userId) => ({ userId, department: await siteSkillDepartmentOf(pgService, userId) })
}

/** 进程级「已挂载」标记，随作用域收尾复位（同治理/案件监督器：两份 routes 图不起两个中继）。 */
let mounted = false

/**
 * 服务端生命周期层：`OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 时启动本进程中继，作用域收尾
 * 时停监听并清理配置；关闭时是无操作。
 *
 * 依赖 `Config.Service`（全局配置写入）与 `OpenhivePg.Service`（`getActiveBridgeByUser`）。
 */
export function createLayer(options: BrowserRelayLayerOptions = {}) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const env = options.env ?? process.env
      if (!browserAutomationEnabled(env)) return
      if (mounted) {
        yield* Effect.logWarning("浏览器中继已挂载，跳过重复启动")
        return
      }
      mounted = true
      yield* Effect.addFinalizer(() => Effect.sync(() => void (mounted = false)))

      const config = yield* Config.Service
      const pgService = yield* OpenhivePg.Service
      const hub = options.hub ?? browserHub
      const workspaceRoot = options.workspaceRoot ?? workspaceRootOf(env)
      const isPaired =
        options.isPaired ??
        ((userId: string) =>
          getActiveBridgeByUser(pgService.pg(), { userId }).then((binding) => binding !== null))
      // 【保留的定制 · 同步上游时不要丢】028 T011：写工具执行审计复用业务 PG 服务（惰性取连接，
      // 不在模块里另建第二套连接池；启动期不取 `pg()`，避免未配 PG 的测试桩被提前触发）。
      const audit = options.audit ?? createBrowserWriteAudit(() => pgService.pg())
      // 【保留的定制 · 同步上游时不要丢】029 T011：站点技能资产来源与读者部门同样复用业务 PG
      // 且惰性取连接（启动期不触库）；`siteSkills` / `siteSkillViewer` 可测试注入。
      const siteSkills =
        options.siteSkills ??
        createSiteSkillSource({ db: { execute: (query) => pgService.pg().execute(query) }, env })
      const siteSkillViewer = options.siteSkillViewer ?? siteSkillViewerFromPg(pgService)

      const handle = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startBrowserRelayHttp({
            hub,
            workspaceRoot,
            env,
            config,
            isPaired,
            audit,
            siteSkills,
            siteSkillViewer,
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.port === undefined ? {} : { port: options.port }),
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("浏览器中继启动失败", {
              error: Cause.prettyErrors(cause).map((error) => error.name),
            }).pipe(Effect.as(null)),
          ),
        ),
        (started) => (started === null ? Effect.void : Effect.promise(() => started.stop())),
      )
      if (handle !== null && handle.enabled) {
        // FR-024：开启即视为部署方已确认模型端点合规；启动期固定告警提醒现场前提（无运行期审批接口）。
        yield* Effect.logWarning(
          "浏览器自动化已启用：请确认模型端点为内网或已批准的模型服务（FR-024 部署前提；无运行期端点审批）",
        )
        yield* Effect.logInfo("浏览器中继已启动", {
          port: handle.port,
          configWritten: handle.configWritten,
        })
      }
    }),
  )
}

export const layer = createLayer()
