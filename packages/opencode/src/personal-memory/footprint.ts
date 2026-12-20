/**
 * 027 · 工作足迹领域接口（C-TOOL-4 / FR-046、FR-047；data-model §9）。
 *
 * ⚠️ T014 只对接**最小接口 + 最小桩**，真正的近 12 个月聚合、专名/金额/路径过滤与更早年度
 * 折叠由 T016 替换本文件的 `getWorkFootprintSummary` 实现（保持本文件对外导出的函数签名与
 * 偏好开关口径不变，替换后回跑 `test/tool/personal-memory-footprint.test.ts`）。
 *
 * 约束：
 * - 不落条目、不进索引、不进注入；
 * - 工具侧只拿聚合文字 `summary`（≤300 字，含外层 JSON），绝不放项目名/案件名/人名/金额/路径；
 * - 偏好键 `personalMemory.workFootprint` 默认 `on`，仅显式 `"off"` 关闭；
 * - 读取偏好失败由调用方（工具）fail-open 按开启处理并记固定日志。
 */

import { readPreferences, type PreferenceTarget } from "@opencode-ai/auth/preference"
import type { PersonalMemoryConfig } from "./constants"
import { scenarioPg } from "./scenario"
import type { LogFn, StorageDeps } from "./storage"

export const WORK_FOOTPRINT_PREFERENCE_KEY = "personalMemory.workFootprint" as const
export const WORK_FOOTPRINT_DISABLED_CODE = "disabled" as const
export const WORK_FOOTPRINT_DISABLED_MESSAGE = "工作足迹已关闭"
export const WORK_FOOTPRINT_READ_FAILED_CODE = "read_failed" as const
export const WORK_FOOTPRINT_READ_FAILED_MESSAGE = "读取工作足迹失败，请稍后再试"
export const WORK_FOOTPRINT_PREFERENCE_READ_FAILED_LOG_MESSAGE =
  "[personal-memory] 工作足迹偏好读取失败，按开启处理"

/** 含外层 JSON 的输出上限（C-TOOL-4）。 */
export const WORK_FOOTPRINT_MAX_CHARS = 300

/** 【T016 替换实现】最小桩的空聚合摘要（无数据时也保持非空合法聚合文字）。 */
export const WORK_FOOTPRINT_EMPTY_SUMMARY = "近 12 个月暂无工作足迹。"

export type WorkFootprintPreference = "on" | "off"

export interface WorkFootprintPreferenceInput {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
  /** 测试或调用方注入的读写句柄；省略时按 `PG_*` 环境变量建连（未配置视为默认开启）。 */
  readonly target?: PreferenceTarget
}

export type WorkFootprintPreferenceReader = (input: {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
}) => Promise<WorkFootprintPreference | boolean>

/** 仅显式 `"off"` / `false` 视为关闭；其余（`"on"` / `true` / 缺省）都默认开启。 */
export function isWorkFootprintPreferenceOff(value: unknown): boolean {
  return value === "off" || value === false
}

/**
 * 读取账号的 `personalMemory.workFootprint` 偏好（默认 `on`）。
 * PG 未配置 ⇒ 不查库，按默认 `on`；查询异常向上抛出，由工具捕获后 fail-open 记固定日志。
 */
export async function readWorkFootprintPreference(
  input: WorkFootprintPreferenceInput,
): Promise<WorkFootprintPreference> {
  const target = input.target ?? scenarioPg(input.env)
  if (target === undefined) return "on"
  const preferences = await readPreferences(target, input.userId)
  return isWorkFootprintPreferenceOff(preferences[WORK_FOOTPRINT_PREFERENCE_KEY]) ? "off" : "on"
}

export interface WorkFootprintSummaryInput {
  readonly root: string
  readonly userId: string
  readonly env: Record<string, string | undefined>
  readonly now?: () => Date
  readonly config?: PersonalMemoryConfig
  readonly deps?: StorageDeps
  readonly log?: LogFn
}

export type WorkFootprintSummaryResult =
  | { readonly ok: true; readonly summary: string }
  | {
      readonly ok: false
      readonly code: typeof WORK_FOOTPRINT_DISABLED_CODE | typeof WORK_FOOTPRINT_READ_FAILED_CODE
      readonly message: string
    }

export type WorkFootprintSummaryReader = (
  input: WorkFootprintSummaryInput,
) => Promise<WorkFootprintSummaryResult>

/**
 * 【T016 替换实现】最小桩：当前固定返回空聚合摘要，不读文件/数据库。
 * T016 在此实现近 12 个月聚合、专名/金额过滤、更早年度折叠与 off 早退，并保持签名兼容。
 */
export const getWorkFootprintSummary: WorkFootprintSummaryReader = async () => ({
  ok: true,
  summary: WORK_FOOTPRINT_EMPTY_SUMMARY,
})
