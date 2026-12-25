import { batch, createSignal } from "solid-js"

/**
 * 文档语音面板的界面偏好（030 T007 / 契约 §3 / FR-008）。
 *
 * 高度（默认 120、范围 64–50vh）与字号（默认 14、范围 12–24、步进 2）是「界面偏好」，
 * 不是文档内容：只活在当前浏览器会话，切文档 / 组件重挂后保留，刷新即失。
 *
 * 刻意**不写 localStorage**（与 `reading-size.ts` 不同）：这里没有跨刷新记忆需求，
 * 也不能把任何内容写进持久存储。
 *
 * 模块级 `createSignal` 没有 owner（与 `reading-size.ts` 同一写法），跨用例活着 ⇒
 * 测试须在 `beforeEach` / `afterEach` 调 `重置语音面板偏好仅测试()` 归位。
 */

export const 语音框默认高度 = 120
export const 语音框最小高度 = 64
export const 语音框最大高度比例 = 0.5
export const 语音框默认字号 = 14
export const 语音框最小字号 = 12
export const 语音框最大字号 = 24
export const 语音框字号步进 = 2

/**
 * 高度钳制：范围 `[64, max(64, floor(视口高 * 0.5))]`。
 *
 * 非法视口高（NaN / ±Infinity / 非数值）无法给出可信的 50vh 上限 ⇒ 退回下限 64，
 * 保证结果始终有限且有界；值本身 NaN / 非数值退回默认高度，再按同一范围钳制。
 * ±Infinity 按普通越界值钳到对应端点。
 */
export function 收语音框高度(值: number, 视口高: number): number {
  const 上限 =
    typeof 视口高 === "number" && Number.isFinite(视口高)
      ? Math.max(语音框最小高度, Math.floor(视口高 * 语音框最大高度比例))
      : 语音框最小高度
  const 候选 = typeof 值 === "number" && !Number.isNaN(值) ? 值 : 语音框默认高度
  return Math.min(上限, Math.max(语音框最小高度, 候选))
}

/** 字号收进 `[12, 24]`；NaN / 非数值退回默认字号，±Infinity 钳到端点。 */
function 收字号值(值: number): number {
  const 候选 = typeof 值 === "number" && !Number.isNaN(值) ? 值 : 语音框默认字号
  return Math.min(语音框最大字号, Math.max(语音框最小字号, 候选))
}

/**
 * 字号步进：先收进范围，再加 `方向 * 2` 并收进范围 ⇒ 到边界就停住。
 * 方向参数按契约只有 -1 / 1；运行期遇到其它值按不步进处理（安全、不放大）。
 */
export function 步进语音框字号(当前: number, 方向: -1 | 1): number {
  const 步 = 方向 === 1 ? 1 : 方向 === -1 ? -1 : 0
  return 收字号值(收字号值(当前) + 步 * 语音框字号步进)
}

/** 浏览器里取当前视口高；无 window（SSR / 非 DOM 环境）按非法视口高处理。 */
function 当前视口高(): number {
  return typeof window === "undefined" ? Number.NaN : window.innerHeight
}

const [高度, 写高度] = createSignal(语音框默认高度)
const [字号, 写字号] = createSignal(语音框默认字号)

/** 当前会话的语音框高度（px）。读取建立 Solid 响应式依赖。 */
export function 语音框高度(): number {
  return 高度()
}

/** 设置语音框高度；按当前视口 50vh 上限与 64 下限钳制。 */
export function 设语音框高度(值: number): void {
  写高度(收语音框高度(值, 当前视口高()))
}

/** 当前会话的语音框字号（px）。读取建立 Solid 响应式依赖。 */
export function 语音框字号(): number {
  return 字号()
}

/** 设置语音框字号；收进 12–24（不要求对齐步进网格）。 */
export function 设语音框字号(值: number): void {
  写字号(收字号值(值))
}

/** 仅测试：恢复默认高度 / 字号（`batch` 让同时读两项的观察者只重算一次）。 */
export function 重置语音面板偏好仅测试(): void {
  batch(() => {
    写高度(语音框默认高度)
    写字号(语音框默认字号)
  })
}
