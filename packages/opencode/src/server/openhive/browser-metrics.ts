export * as BrowserMetrics from "./browser-metrics"

/**
 * 【保留的定制 · 同步上游时不要丢】028 T018（FR-028）：浏览器自动化进程内基础指标。
 *
 * ## 为什么是一个无依赖的小模块
 *
 * FR-028 要求可观测「在线连接数、转发请求量、单次快照字节数、任务步数与耗时、确认拒绝率」。
 * 这些计数分散在中继 Hub/派发器（`browser-relay.ts`）、中继工具面（`browser-mcp-server.ts`）
 * 与内核权限询问（`session/tools.ts`）三处；M1 不做管理员界面/独立监控接入（归 M2），
 * 因此把计数集中在此模块，供进程内代码与测试通过 `snapshotBrowserMetrics()` 读取（也可由调用方
 * 直接打日志）。**不引 HTTP 路由、不引 UI、不建定时上报**，也不新增加任何依赖。
 *
 * 模块保持**零 import**（除本文件外）：避免 `session/tools.ts` ↔ `server/openhive/*` 的循环依赖，
 * 并让计数写入是 O(1) 同步操作，绝不改变工具执行的结果与失败语义。
 *
 * ## 口径
 *
 * - `onlineConnections`：由 `BrowserHub` 在在线表变化时推送（生产单进程单 Hub 即在线连接数）；
 * - `forwardedRequests`：派发器真正向桥发出 `call` 帧的次数（本地/远端最终都落到桥发送处，避免重复计）；
 * - `taskSteps` / `taskDuration*Ms`：中继 MCP 工具调用执行步数与单步耗时（`performance.now` 毫秒）；
 * - `snapshotBytes*`：中继返回快照（读/导航/写回读快照）的 `bytes` 计数；
 * - `confirmationAsks` / `confirmationRejects`：内核写工具确认询问次数与用户拒绝（`RejectedError`）次数，
 *   `confirmationRejectRate = rejects / asks`（无询问时为 0）。
 *
 * 计数进程内累加、无持久化；重启归零。测试用 `resetBrowserMetrics()` 隔离断言。
 */

export interface BrowserMetricsSnapshot {
  readonly onlineConnections: number
  readonly forwardedRequests: number
  readonly taskSteps: number
  readonly taskDurationTotalMs: number
  readonly taskDurationMaxMs: number
  readonly taskDurationLastMs: number | null
  readonly taskDurationSamples: number
  readonly snapshotCount: number
  readonly snapshotBytesTotal: number
  readonly snapshotBytesMax: number
  readonly snapshotBytesLast: number
  readonly confirmationAsks: number
  readonly confirmationRejects: number
  readonly confirmationRejectRate: number
  /** 按 sessionId 聚合的任务级步数/耗时（按首次出现顺序；最多 256 个）。 */
  readonly tasks: readonly TaskMetricsSnapshot[]
}

export interface TaskMetricsSnapshot {
  readonly sessionId: string
  readonly steps: number
  readonly durationTotalMs: number
  readonly durationMaxMs: number
  readonly durationAvgMs: number
}

interface TaskMetricsState {
  steps: number
  durationTotalMs: number
  durationMaxMs: number
}

interface MetricsState {
  onlineConnections: number
  forwardedRequests: number
  taskSteps: number
  taskDurationTotalMs: number
  taskDurationMaxMs: number
  taskDurationLastMs: number | null
  taskDurationSamples: number
  snapshotCount: number
  snapshotBytesTotal: number
  snapshotBytesMax: number
  snapshotBytesLast: number
  confirmationAsks: number
  confirmationRejects: number
  tasks: Map<string, TaskMetricsState>
}

function emptyState(): MetricsState {
  return {
    onlineConnections: 0,
    forwardedRequests: 0,
    taskSteps: 0,
    taskDurationTotalMs: 0,
    taskDurationMaxMs: 0,
    taskDurationLastMs: null,
    taskDurationSamples: 0,
    snapshotCount: 0,
    snapshotBytesTotal: 0,
    snapshotBytesMax: 0,
    snapshotBytesLast: 0,
    confirmationAsks: 0,
    confirmationRejects: 0,
    tasks: new Map<string, TaskMetricsState>(),
  }
}

let state: MetricsState = emptyState()

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 在线连接数（由 BrowserHub 推送）。 */
export function setOnlineConnections(count: number): void {
  state.onlineConnections = Math.floor(nonNegative(count))
}

/** 一次 `call` 帧成功交给桥传输（转发请求量 +1）。 */
export function recordForwardedRequest(): void {
  state.forwardedRequests += 1
}

const MAX_TRACKED_TASKS = 256

/** 一次工具执行步数 + 单步耗时（毫秒；非法/负数按 0 计，不改变调用结果）。 */
export function recordTaskStep(durationMs: number, sessionId?: string): void {
  const duration = nonNegative(durationMs)
  state.taskSteps += 1
  state.taskDurationSamples += 1
  state.taskDurationTotalMs += duration
  state.taskDurationLastMs = duration
  if (duration > state.taskDurationMaxMs) state.taskDurationMaxMs = duration
  if (sessionId === undefined || sessionId.trim() === "") return
  const key = sessionId.trim()
  let task = state.tasks.get(key)
  if (task === undefined) {
    if (state.tasks.size >= MAX_TRACKED_TASKS) {
      const oldest = state.tasks.keys().next().value
      if (oldest !== undefined) state.tasks.delete(oldest)
    }
    task = { steps: 0, durationTotalMs: 0, durationMaxMs: 0 }
    state.tasks.set(key, task)
  }
  task.steps += 1
  task.durationTotalMs += duration
  if (duration > task.durationMaxMs) task.durationMaxMs = duration
}

/** 一次返回快照的序列化字节数（`PageSnapshot.bytes`）。 */
export function recordSnapshotBytes(bytes: number): void {
  const size = nonNegative(bytes)
  state.snapshotCount += 1
  state.snapshotBytesTotal += size
  state.snapshotBytesLast = size
  if (size > state.snapshotBytesMax) state.snapshotBytesMax = size
}

/** 一次浏览器写工具确认询问（内核 `ctx.ask`）。 */
export function recordConfirmationAsk(): void {
  state.confirmationAsks += 1
}

/** 一次用户拒绝浏览器写工具确认（`RejectedError`）。 */
export function recordConfirmationReject(): void {
  state.confirmationRejects += 1
}

/** 只读快照（含由拒绝率派生值；无询问时拒绝率为 0）。 */
export function snapshotBrowserMetrics(): BrowserMetricsSnapshot {
  return Object.freeze({
    onlineConnections: state.onlineConnections,
    forwardedRequests: state.forwardedRequests,
    taskSteps: state.taskSteps,
    taskDurationTotalMs: state.taskDurationTotalMs,
    taskDurationMaxMs: state.taskDurationMaxMs,
    taskDurationLastMs: state.taskDurationLastMs,
    taskDurationSamples: state.taskDurationSamples,
    snapshotCount: state.snapshotCount,
    snapshotBytesTotal: state.snapshotBytesTotal,
    snapshotBytesMax: state.snapshotBytesMax,
    snapshotBytesLast: state.snapshotBytesLast,
    confirmationAsks: state.confirmationAsks,
    confirmationRejects: state.confirmationRejects,
    confirmationRejectRate: state.confirmationAsks > 0 ? state.confirmationRejects / state.confirmationAsks : 0,
    tasks: Array.from(state.tasks.entries()).map(([sessionId, task]) => ({
      sessionId,
      steps: task.steps,
      durationTotalMs: task.durationTotalMs,
      durationMaxMs: task.durationMaxMs,
      durationAvgMs: task.steps > 0 ? task.durationTotalMs / task.steps : 0,
    })),
  })
}

/** 归零（仅测试/诊断用；生产随进程启动为全零、重启归零）。 */
export function resetBrowserMetrics(): void {
  state = emptyState()
}
