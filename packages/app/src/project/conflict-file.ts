import { createSignal } from "solid-js"
import type { LoadFileContent } from "@/center/file-content"
import { 案件伪路径 } from "@/center/case-route"
import { currentProject } from "@/project/current-project"

/**
 * `.conflicts.json` 的前端读取 / 校验 / 计数 / 路径 / 变更信号（026-Knowledge-Conflict）。
 *
 * 枚举与结构口径的唯一权威是
 * `docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json`；
 * 本文件按其 `storage` 段逐条实现**界面侧** fail-closed 校验（`contracts/conflict-ui.md` §1）：
 * 任一不满足即整份视为读取失败，绝不展示部分记录。
 *
 * 编号 / 指纹的重算由 Python 脚本负责；界面只校验格式与唯一性，不重算哈希。
 *
 * 解析 / 计数 / 路径是纯逻辑；模块级变更信号与 `订阅冲突重读` 的窗口兜底
 * （focus / visibilitychange）与 `center/session-edits.ts` 同模式。
 */

export const 冲突文件名 = ".conflicts.json"

const 状态们 = ["待处理", "待核实", "已处理"] as const
const 类型们 = ["硬冲突", "结论矛盾", "新旧替代", "重复"] as const
const 置信度们 = ["须处理", "建议复核", "重复"] as const
const 选择们 = ["以新为准", "以旧为准", "暂存待核实", "非冲突"] as const
const 操作类型们 = [
  "oral_entry",
  "z_d",
  "person_report",
  "closeout_plan",
  "stage_board",
  "register_docs",
  "create_page",
] as const

export type 冲突状态 = (typeof 状态们)[number]
export type 冲突类型 = (typeof 类型们)[number]
export type 冲突置信度 = (typeof 置信度们)[number]
export type 冲突选择 = (typeof 选择们)[number]
export type 冲突操作类型 = (typeof 操作类型们)[number]

export interface 冲突双方 {
  path: string
  location: string
  quote: string
}

export interface 冲突操作 {
  kind: 冲突操作类型
  label: string
  session_id: string | null
}

export interface 冲突处理结果 {
  choice: 冲突选择
  date: string
  operator: string
  note: string
}

export interface 冲突记录 {
  id: string
  key: string
  status: 冲突状态
  type: 冲突类型
  confidence: 冲突置信度
  new_side: 冲突双方
  old_side: 冲突双方
  evidence: string[]
  discovered_at: string
  operation: 冲突操作
  fingerprint: string
  resolution: 冲突处理结果 | null
}

export type 冲突文件失败原因 =
  | "missing_or_unreadable"
  | "invalid_json"
  | "unsupported_version"
  | "invalid_structure"
  | "unknown_enum"
  | "invalid_id"
  | "duplicate_id"
  | "inconsistent_status"

export type 冲突文件解析结果 =
  | { ok: true; project: string; records: 冲突记录[] }
  | { ok: false; reason: 冲突文件失败原因 }

const 顶层字段 = ["version", "project", "records"] as const
const 记录字段 = [
  "id",
  "key",
  "status",
  "type",
  "confidence",
  "new_side",
  "old_side",
  "evidence",
  "discovered_at",
  "operation",
  "fingerprint",
  "resolution",
] as const
const 双方字段 = ["path", "location", "quote"] as const
const 操作字段 = ["kind", "label", "session_id"] as const
const 处理结果字段 = ["choice", "date", "operator", "note"] as const
const 已处理选择: readonly 冲突选择[] = ["以新为准", "以旧为准", "非冲突"]

const 编号正则 = /^cf-[0-9a-f]{16}$/
const 指纹正则 = /^sha256:[0-9a-f]{64}$/
const 带时区时间正则 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const 日期正则 = /^\d{4}-\d{2}-\d{2}$/

function 是对象(值: unknown): 值 is Record<string, unknown> {
  return typeof 值 === "object" && 值 !== null && !Array.isArray(值)
}

function 非空串(值: unknown): 值 is string {
  return typeof 值 === "string" && 值.trim().length > 0
}

function 是枚举<T extends string>(值: unknown, 表: readonly T[]): 值 is T {
  return typeof 值 === "string" && (表 as readonly string[]).includes(值)
}

/** 字段集合必须**恰好相等**（未知字段也算损坏，`conflict-json.md` §1）。 */
function 字段恰好一致(值: Record<string, unknown>, 字段们: readonly string[]): boolean {
  const 键们 = Object.keys(值)
  return 键们.length === 字段们.length && 字段们.every((字段) => Object.hasOwn(值, 字段))
}

function 合法相对路径(path: string): boolean {
  if (path.includes("\\")) return false
  if (path.startsWith("/")) return false
  if (/^[A-Za-z]:/.test(path)) return false
  return !path.split("/").includes("..")
}

function 校验双方(值: unknown): boolean {
  if (!是对象(值) || !字段恰好一致(值, 双方字段)) return false
  if (!非空串(值.path) || !合法相对路径(值.path)) return false
  return 非空串(值.location) && 非空串(值.quote)
}

function 校验操作(值: unknown): 冲突文件失败原因 | undefined {
  if (!是对象(值) || !字段恰好一致(值, 操作字段)) return "invalid_structure"
  if (!是枚举(值.kind, 操作类型们)) return "unknown_enum"
  if (!非空串(值.label)) return "invalid_structure"
  if (值.session_id !== null && typeof 值.session_id !== "string") return "invalid_structure"
  return undefined
}

function 是日期(值: string): boolean {
  if (!日期正则.test(值)) return false
  const 日 = new Date(`${值}T00:00:00Z`)
  return !Number.isNaN(日.getTime()) && 日.toISOString().slice(0, 10) === 值
}

function 是带时区时间(值: string): boolean {
  return 带时区时间正则.test(值) && !Number.isNaN(Date.parse(值))
}

function 校验记录(记录: unknown, 已见编号: Set<string>): 冲突文件失败原因 | undefined {
  if (!是对象(记录) || !字段恰好一致(记录, 记录字段)) return "invalid_structure"
  if (typeof 记录.id !== "string" || !编号正则.test(记录.id)) return "invalid_id"
  if (已见编号.has(记录.id)) return "duplicate_id"
  已见编号.add(记录.id)
  if (!非空串(记录.key)) return "invalid_structure"

  const 状态 = 记录.status
  const 类型 = 记录.type
  const 置信度 = 记录.confidence
  if (!是枚举(状态, 状态们)) return "unknown_enum"
  if (!是枚举(类型, 类型们)) return "unknown_enum"
  if (!是枚举(置信度, 置信度们)) return "unknown_enum"

  if (!校验双方(记录.new_side) || !校验双方(记录.old_side)) return "invalid_structure"
  const 依据们 = 记录.evidence
  if (!Array.isArray(依据们) || !依据们.every(非空串)) return "invalid_structure"
  if (typeof 记录.discovered_at !== "string" || !是带时区时间(记录.discovered_at)) return "invalid_structure"

  const 操作原因 = 校验操作(记录.operation)
  if (操作原因 !== undefined) return 操作原因
  if (typeof 记录.fingerprint !== "string" || !指纹正则.test(记录.fingerprint)) return "invalid_structure"

  let 选择: 冲突选择 | undefined
  const 处理 = 记录.resolution
  if (处理 !== null) {
    if (!是对象(处理) || !字段恰好一致(处理, 处理结果字段)) return "invalid_structure"
    if (!是枚举(处理.choice, 选择们)) return "unknown_enum"
    选择 = 处理.choice
    if (typeof 处理.date !== "string" || !是日期(处理.date)) return "invalid_structure"
    if (!非空串(处理.operator)) return "invalid_structure"
    if (typeof 处理.note !== "string") return "invalid_structure"
  }

  // 状态一致性：按 definition `storage.status_choices` 双向等价。
  if (状态 === "待处理") {
    if (处理 !== null) return "inconsistent_status"
  } else if (状态 === "待核实") {
    if (选择 !== "暂存待核实") return "inconsistent_status"
  } else if (选择 === undefined || !已处理选择.includes(选择)) {
    return "inconsistent_status"
  }
  return undefined
}

/**
 * 解析 `undefined` 表示文件缺失/读取失败。所有失败态都是 `ok:false`，
 * 不抛异常、不返回部分记录。
 */
export function 解析冲突文件(内容: string | undefined): 冲突文件解析结果 {
  if (内容 === undefined) return { ok: false, reason: "missing_or_unreadable" }

  let 原始: unknown
  try {
    原始 = JSON.parse(内容)
  } catch {
    return { ok: false, reason: "invalid_json" }
  }

  if (!是对象(原始)) return { ok: false, reason: "invalid_structure" }
  if (!Object.hasOwn(原始, "version")) return { ok: false, reason: "invalid_structure" }
  if (原始.version !== 1) return { ok: false, reason: "unsupported_version" }
  if (!字段恰好一致(原始, 顶层字段)) return { ok: false, reason: "invalid_structure" }
  if (!非空串(原始.project)) return { ok: false, reason: "invalid_structure" }
  if (!Array.isArray(原始.records)) return { ok: false, reason: "invalid_structure" }

  const 已见编号 = new Set<string>()
  for (const 记录 of 原始.records) {
    const 原因 = 校验记录(记录, 已见编号)
    if (原因 !== undefined) return { ok: false, reason: 原因 }
  }

  return { ok: true, project: 原始.project, records: 原始.records as 冲突记录[] }
}

/**
 * 从项目根读取 `.conflicts.json` 并解析。沿用既有 `LoadFileContent`（生产为
 * `LOAD_PROJECT_FILE`，打 `GET /file/content` 带项目头）；不新增后端接口。
 *
 * 返回 `undefined`、`type !== "text"`、抛错、解析/校验失败统一为失败态。
 */
export async function 读取并解析冲突文件(
  projectId: string,
  读文件: LoadFileContent,
): Promise<冲突文件解析结果> {
  const 当前 = currentProject()?.id
  if (当前 !== undefined && 当前 !== projectId) {
    return { ok: false, reason: "missing_or_unreadable" }
  }
  try {
    const 文件 = await 读文件(冲突文件名)
    if (文件 === undefined || 文件.type !== "text") {
      return { ok: false, reason: "missing_or_unreadable" }
    }
    return 解析冲突文件(文件.content)
  } catch {
    return { ok: false, reason: "missing_or_unreadable" }
  }
}

/** 横带计数口径：仅 `status=待处理 && confidence=须处理`（`conflict-definition.json` `ui.badge_count_filter`）。 */
export function 冲突计数(records: readonly 冲突记录[]): number {
  return records.filter((记录) => 记录.status === "待处理" && 记录.confidence === "须处理").length
}

/** 中栏「冲突」清单页伪路径；唯一构造器是 `案件伪路径`，不手拼 `case://`。 */
export function 冲突路径(projectId: string): string {
  return 案件伪路径({ projectId, view: "conflicts", arg: "all" })
}

/**
 * 模块级变更信号与版本（与 `center/session-edits.ts` 同模式）。
 *
 * `记冲突文件变化(路径或项目)` 递增版本并同步通知 `订阅冲突变更` 的订阅者；
 * 横带与清单订阅后重读 `.conflicts.json`。
 */
const [版本, 设版本] = createSignal(0)
const 订阅者们 = new Set<(版本号: number) => void>()

export function 冲突文件版本(): number {
  return 版本()
}

export function 记冲突文件变化(路径或项目: string): void {
  void 路径或项目
  const 下一个 = 版本() + 1
  设版本(下一个)
  for (const 回调 of Array.from(订阅者们)) 回调(下一个)
}

export function 订阅冲突变更(回调: (版本号: number) => void): () => void {
  订阅者们.add(回调)
  return () => {
    订阅者们.delete(回调)
  }
}

/**
 * 横带与清单共用的「重读一拍」触发（`#002-06` 单一前提，避免两处各写一份）：
 * - `.conflicts.json` 变化信号；
 * - 窗口重新获得焦点；
 * - 页面由隐藏变为可见（`visibilityState === "visible"` 才触发）。
 *
 * 返回的退订函数必须挂 `onCleanup`（`createEffect` 不执行返回值，`#005-03`）。
 */
export function 订阅冲突重读(回调: () => void): () => void {
  // SSR / 非浏览器环境没有窗口事件：不订阅信号也不挂监听，调用方仍可照常 onCleanup。
  if (typeof window === "undefined" || typeof document === "undefined") return () => {}
  const 退信号 = 订阅冲突变更(() => 回调())
  const 聚焦 = () => 回调()
  const 可见 = () => {
    if (document.visibilityState === "visible") 回调()
  }
  window.addEventListener("focus", 聚焦)
  document.addEventListener("visibilitychange", 可见)
  return () => {
    退信号()
    window.removeEventListener("focus", 聚焦)
    document.removeEventListener("visibilitychange", 可见)
  }
}
