export * as OpenhivePersonalMemory from "./personal-memory"

/**
 * 027 · 个人记忆核心 HTTP 出口（T007）：`/openhive/personal-memory/*`。
 *
 * 【保留的定制 · 同步上游时不要丢】—— openhive 个人记忆（027）。
 *
 * ## 这一层只做三件事
 *
 * 身份 → HTTP 输入收窄/根路径推导 → 调 `src/personal-memory/*` 领域模块 → 结果/错误映射。
 * 业务判定一律复用领域模块（`#002-06`）：不在这里重写长度/作用域/预算/状态机/去重逻辑，
 * 也不自己拼个人记忆目录（目录唯一出处 `personalMemoryDirectory`，由领域模块按 root 推导）。
 *
 * ## 身份与隔离
 *
 * 每请求从 `User.Service` 取已验签身份（`middleware/user-identity.ts` 注入）；**绝不**接受
 * 请求体/查询串里的 userId，也不读 `session.metadata` 当身份（C-SEC-1）。跨用户/伪造 id
 * 由领域层按「本人目录」自然查不到，统一回 `404 not_found`，不透露存在性。
 *
 * ## 读失败口径（C-API-7）
 *
 * 目录存在但读取/解析失败 ⇒ `500 { ok:false, code:"read_failed", error:"读取失败" }`；
 * 目录不存在 ⇒ 正常空结果（alerts 仍回 0，overview state=empty）。
 */

import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { User } from "@opencode-ai/core/user"
import type { SQL } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import type { PersonalMemoryAuditOptions } from "@/personal-memory/audit-adapter"
import {
  IMPORT_UPLOAD_HARD_CAP_BYTES,
  KIND_LABELS,
  isPersonalMemoryKind,
  isRuleKind,
  personalMemoryConfig,
} from "@/personal-memory/constants"
import {
  correctEntry,
  createEntry,
  deleteEntry,
  disableEntry,
  enableEntry,
  restoreEntry,
  updateEntry,
} from "@/personal-memory/entries"
import { charLength, isValidScope } from "@/personal-memory/frontmatter"
import { commitImport, exportPersonalMemory, validateImport } from "@/personal-memory/export-import"
import { createPgCheckupProjectReader, runCheckup } from "@/personal-memory/checkup"
import {
  createPgWorkFootprintSource,
  getWorkFootprintView,
  readWorkFootprintPreference,
} from "@/personal-memory/footprint"
import { suggestTidy } from "@/personal-memory/tidy"
import { projectIdOfDirectory } from "@/personal-memory/identity"
import { readIndex } from "@/personal-memory/index-store"
import { createAiJudgeFromModel } from "@/personal-memory/judge-ai"
import { collectPersonalMemoryKnownNames } from "@/personal-memory/known-names"
import { resolveTaskModelFactory } from "@/personal-memory/model"
import { isEntryId, isSafePathSegment } from "@/personal-memory/paths"
import {
  confirmProposal,
  deferProposal,
  keepProposalInProject,
  readProposal,
  rejectProposal,
} from "@/personal-memory/proposals"
import {
  computeResidentUsage,
  normalizeResidentTitle,
  residentGroupOf,
  selectResidentContextEntries,
  selectResidentIncluded,
} from "@/personal-memory/resident-usage"
import { scenarioTagsOf } from "@/personal-memory/scenario"
import { listProposalRecords } from "@/personal-memory/proposal-store"
import { listOpenConflicts, resolveConflict } from "@/personal-memory/conflicts"
import { probePersonalMemoryRoot, scanEntries } from "@/personal-memory/storage"
import type { Conflict, Entry, PersonalMemoryJudge, Proposal, UsageSummary } from "@/personal-memory/types"
import { OpenhivePg } from "./pg"

export const PREFIX = "/openhive/personal-memory"

export const PATH = {
  overview: `${PREFIX}/overview`,
  alerts: `${PREFIX}/alerts`,
  entries: `${PREFIX}/entries`,
  entry: `${PREFIX}/entries/:id`,
  entryCorrect: `${PREFIX}/entries/:id/correct`,
  entryDisable: `${PREFIX}/entries/:id/disable`,
  entryEnable: `${PREFIX}/entries/:id/enable`,
  entryDelete: `${PREFIX}/entries/:id/delete`,
  entryRestore: `${PREFIX}/entries/:id/restore`,
  pending: `${PREFIX}/pending`,
  pendingDetail: `${PREFIX}/pending/:proposalId`,
  pendingConfirm: `${PREFIX}/pending/:proposalId/confirm`,
  pendingReject: `${PREFIX}/pending/:proposalId/reject`,
  pendingKeepInProject: `${PREFIX}/pending/:proposalId/keep-in-project`,
  pendingDefer: `${PREFIX}/pending/:proposalId/defer`,
  conflicts: `${PREFIX}/conflicts`,
  conflictResolve: `${PREFIX}/conflicts/:id/resolve`,
  export: `${PREFIX}/export`,
  importValidate: `${PREFIX}/import/validate`,
  importCommit: `${PREFIX}/import/commit`,
  tidySuggest: `${PREFIX}/tidy/suggest`,
  checkup: `${PREFIX}/checkup`,
  footprint: `${PREFIX}/footprint`,
} as const

interface Deps {
  readonly pg: OpenhivePg.Interface["pg"]
  readonly session: Option.Option<Session.Interface>
  readonly judge: PersonalMemoryJudge
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const session = yield* Effect.serviceOption(Session.Service)
    // 请求期拿不到 app 服务：层构造期捕获 task 模型工厂；缺模型时判定器 fail-closed。
    const modelFactory = yield* resolveTaskModelFactory()
    const judge = createAiJudgeFromModel(modelFactory ?? (() => undefined))
    const deps: Deps = { pg: openhivePg.pg, session, judge }
    yield* router.add("GET", PATH.overview, (request) => handleOverview(request, deps))
    yield* router.add("GET", PATH.alerts, () => handleAlerts())
    yield* router.add("GET", PATH.entries, (request) => handleListEntries(request, deps))
    yield* router.add("POST", PATH.entries, (request) => handleCreateEntry(request, deps))
    yield* router.add("GET", PATH.entry, (request) => handleGetEntry(request, deps))
    yield* router.add("PATCH", PATH.entry, (request) => handleUpdateEntry(request, deps))
    yield* router.add("POST", PATH.entryCorrect, (request) => handleCorrectEntry(request, deps))
    yield* router.add("POST", PATH.entryDisable, (request) => handleDisableEntry(request, deps))
    yield* router.add("POST", PATH.entryEnable, (request) => handleEnableEntry(request, deps))
    yield* router.add("POST", PATH.entryDelete, (request) => handleDeleteEntry(request, deps))
    yield* router.add("POST", PATH.entryRestore, (request) => handleRestoreEntry(request, deps))
    yield* router.add("GET", PATH.pending, (request) => handleListPending(request, deps))
    yield* router.add("POST", PATH.pendingConfirm, (request) => handleConfirmPending(request, deps))
    yield* router.add("POST", PATH.pendingReject, (request) => handleRejectPending(request, deps))
    yield* router.add("POST", PATH.pendingKeepInProject, (request) => handleKeepPending(request, deps))
    yield* router.add("POST", PATH.pendingDefer, (request) => handleDeferPending(request, deps))
    yield* router.add("GET", PATH.pendingDetail, (request) => handleGetPending(request, deps))
    yield* router.add("GET", PATH.conflicts, () => handleListConflicts())
    yield* router.add("POST", PATH.conflictResolve, (request) => handleResolveConflict(request, deps))
    yield* router.add("GET", PATH.export, (request) => handleExport(request))
    yield* router.add("POST", PATH.importValidate, (request) => handleImportValidate(request))
    yield* router.add("POST", PATH.importCommit, (request) => handleImportCommit(request, deps))
    yield* router.add("POST", PATH.tidySuggest, (request) => handleTidySuggest(request))
    yield* router.add("GET", PATH.checkup, () => handleCheckup(deps))
    yield* router.add("GET", PATH.footprint, () => handleFootprint(deps))
  }),
)

const 身份 = Effect.serviceOption(User.Service)

function 当前用户() {
  return 身份.pipe(Effect.map((user) => (Option.isNone(user) ? null : user.value)))
}

function ok(value: Record<string, unknown>, status = 200) {
  return HttpServerResponse.jsonUnsafe({ ok: true, ...value }, { status })
}

function fail(status: number, code: string, error: string, extra: Record<string, unknown> = {}) {
  return HttpServerResponse.jsonUnsafe({ ok: false, code, error, ...extra }, { status })
}

function 未登录() {
  return fail(401, "unauthenticated", "未登录")
}

type DomainFailureLike = {
  readonly code: string
  readonly message: string
  readonly field?: string
  readonly current_updated_at?: string | null
  readonly usage?: UsageSummary
}

function mapFailure(failure: DomainFailureLike) {
  switch (failure.code) {
    case "not_found":
      return fail(404, "not_found", failure.message, failure.field !== undefined ? { field: failure.field } : {})
    case "invalid_state":
      return fail(409, "invalid_state", failure.message)
    case "conflict":
      return fail(409, "conflict", failure.message, {
        ...(failure.current_updated_at !== undefined
          ? { current_updated_at: failure.current_updated_at, updated_at: failure.current_updated_at }
          : {}),
        ...(failure.field !== undefined ? { field: failure.field } : {}),
      })
    case "rules_budget_exceeded":
      return fail(409, "rules_budget_exceeded", failure.message, {
        ...(failure.usage !== undefined ? { usage: failure.usage } : {}),
        ...(failure.field !== undefined ? { field: failure.field } : {}),
      })
    case "protected_entry":
      return fail(409, "protected_entry", failure.message)
    case "read_failed":
      return fail(500, "read_failed", "读取失败")
    case "write_failed":
      return fail(500, "write_failed", failure.message)
    default:
      // 写入校验类错误码（frontmatter / confirm_required / no_project_context / non_fact_blocked 等）⇒ 400。
      return fail(400, failure.code, failure.message, failure.field !== undefined ? { field: failure.field } : {})
  }
}

function parseBody(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (value: unknown) => value,
    }),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function 根目录() {
  return workspaceRoot(process.env)
}

// ── C-API-1 总览与提醒 ───────────────────────────────────────────────

function handleOverview(request: HttpServerRequest.HttpServerRequest, _deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const userId = user.id
    const root = 根目录()
    const config = personalMemoryConfig(process.env)
    const params = new URL(request.url, "http://localhost").searchParams
    const rawProject = params.get("project")
    const projectId =
      rawProject !== null && rawProject !== "" && isSafePathSegment(rawProject) ? rawProject : null

    const scan = yield* Effect.promise(() => scanEntries(root, userId))
    if (scan.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: scan.message })
    }
    const allEntries = scan.status === "ok" ? scan.entries.filter((item) => !item.archived).map((item) => item.entry) : []

    const proposals = yield* Effect.promise(() => listProposalRecords(root, userId))
    if (!proposals.ok) return mapFailure({ code: "read_failed", message: proposals.message })

    const conflicts = yield* Effect.promise(() => listOpenConflicts(root, userId))
    if (!conflicts.ok) return mapFailure(conflicts)

    const activeRules = allEntries.filter((entry) => entry.status === "active" && isRuleKind(entry.kind))
    const baseUsage = computeResidentUsage(activeRules, config)
    const scenarioTags =
      projectId !== null ? yield* Effect.promise(() => scenarioTagsOf(projectId, { env: process.env })) : []
    const eligible = selectResidentContextEntries(activeRules, { projectId, scenarioTags })
    const selection = selectResidentIncluded(eligible, config)
    const scopeDistribution = { global: 0, scenario: 0, project: 0 }
    for (const entry of activeRules) scopeDistribution[residentGroupOf(entry.scope)] += 1

    const titleCounts = new Map<string, number>()
    for (const entry of allEntries) {
      if (entry.status !== "active") continue
      const key = normalizeResidentTitle(entry.title)
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1)
    }
    let duplicateTitleCount = 0
    for (const count of titleCounts.values()) if (count > 1) duplicateTitleCount += count - 1

    const now = Date.now()
    const overdueReviewCount = allEntries.filter((entry) => {
      if (entry.status !== "active") return false
      if (entry.review_at === null) return false
      const due = Date.parse(entry.review_at)
      return Number.isFinite(due) && due <= now
    }).length

    const pendingCount = proposals.proposals.filter((item) => item.state === "pending").length
    const deferredCount = proposals.proposals.filter((item) => item.state === "deferred").length
    const firstRememberExplained = proposals.proposals.some((item) => item.state === "confirmed")

    return ok({
      state: scan.status === "ok" && scan.entries.length > 0 ? "ok" : "empty",
      usage: {
        rules_chars: baseUsage.rules_chars,
        rules_count: baseUsage.rules_count,
        rules_budget_chars: baseUsage.rules_budget_chars,
        rules_budget_count: baseUsage.rules_budget_count,
        truncated_count: selection.truncatedCount,
        scope_distribution: scopeDistribution,
      },
      pending_count: pendingCount,
      deferred_count: deferredCount,
      conflict_open_count: conflicts.conflicts.length,
      duplicate_title_count: duplicateTitleCount,
      overdue_review_count: overdueReviewCount,
      first_remember_explained: firstRememberExplained,
      search_budget: { limit: config.sessionSearchBudget },
    })
  })
}

function handleAlerts() {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const root = 根目录()
    // Windows 上「根路径被普通文件占住」时 readdir 会报 ENOENT（与目录不存在同码），
    // 先探测根目录把「不可用」判成 read_failed，避免读失败被当成空结果回 0（C-API-7）。
    const probe = yield* Effect.promise(() => probePersonalMemoryRoot(root, user.id))
    if (probe.status === "read_failed") return mapFailure({ code: "read_failed", message: probe.message })
    const proposals = yield* Effect.promise(() => listProposalRecords(root, user.id))
    if (!proposals.ok) return mapFailure({ code: "read_failed", message: proposals.message })
    const pendingCount = proposals.proposals.filter((item) => item.state === "pending").length
    return ok({ state: "ok", pending_count: pendingCount })
  })
}

// ── C-API-2 条目（显式维护） ─────────────────────────────────────────

type 来源字段 = {
  readonly type: Entry["source"]["type"] | Proposal["source"]["type"]
  readonly ref: string
}

export interface SourceLabelDeps {
  readonly session: Option.Option<Session.Interface>
}

function 会话日期(created: number): string | null {
  if (!Number.isFinite(created)) return null
  const date = new Date(created)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function 会话来源标签(ref: string, deps: SourceLabelDeps): Effect.Effect<string> {
  const fallback = "来自会话"
  if (!Schema.is(SessionID)(ref)) return Effect.succeed(fallback)
  if (Option.isNone(deps.session)) return Effect.succeed(fallback)
  return deps.session.value.get(SessionID.make(ref)).pipe(
    Effect.option,
    Effect.map((found) => {
      if (Option.isNone(found)) return fallback
      const info = found.value
      const title = typeof info.title === "string" ? info.title.trim() : ""
      const date = 会话日期(info.time.created)
      // 固定模板只显示标题与日期（UTC）；默认/空标题按无标题回退，绝不拼 ref。
      if (title === "" || Session.isDefaultTitle(title) || date === null) return fallback
      return `来自会话『${title}』· ${date}`
    }),
  )
}

/** 平台来源标签单一出处：会话按 Session.Service 解析标题/日期，项目/手动用固定文案。 */
export function resolveSourceLabel(
  source: 来源字段,
  deps: SourceLabelDeps,
): Effect.Effect<string> {
  switch (source.type) {
    case "manual":
      return Effect.succeed("手动添加")
    case "project":
      return Effect.succeed("来自项目")
    case "conversation":
      return 会话来源标签(source.ref, deps)
    default:
      return Effect.succeed("来自项目")
  }
}

function 项目IdOfScope(scope: unknown): string | null {
  if (typeof scope !== "string" || !scope.startsWith("project:")) return null
  const projectId = scope.slice("project:".length)
  return projectId.length > 0 && isSafePathSegment(projectId) ? projectId : null
}

function 收集已知专名(
  userId: string,
  projectId: string | null,
  deps: Deps,
  sessionId?: string,
): Effect.Effect<readonly string[]> {
  const sessions = Option.isSome(deps.session) ? deps.session.value : undefined
  return collectPersonalMemoryKnownNames({
    sessionID: sessionId ?? "",
    userId,
    projectId,
    ...(sessions !== undefined && sessionId !== undefined ? { sessions } : {}),
    pg: () => deps.pg(),
    env: process.env,
  })
}

function 条目作用域Of(root: string, userId: string, id: string): Effect.Effect<string | null> {
  if (!isEntryId(id)) return Effect.succeed(null)
  return Effect.promise(async () => {
    const scan = await scanEntries(root, userId)
    if (scan.status !== "ok") return null
    const found = scan.entries.find((item) => item.entry.id === id)
    return found?.entry.scope ?? null
  })
}

function 摘要(body: string, limit: number): string {
  return Array.from(body).slice(0, limit).join("")
}

function 条目详情(entry: Entry, usageCount: number, sourceLabel: string) {
  return {
    id: entry.id,
    kind: entry.kind,
    kind_label: KIND_LABELS[entry.kind],
    scope: entry.scope,
    status: entry.status,
    title: entry.title,
    body: entry.body,
    source: { type: entry.source.type, label: sourceLabel },
    confirmed_at: entry.confirmed_at,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    review_at: entry.review_at,
    supersedes: entry.supersedes,
    superseded_by: entry.superseded_by,
    confidence: entry.confidence,
    usage_count: usageCount,
    archive_meta: null,
  }
}

function 条目详情Effect(entry: Entry, usageCount: number, deps: Deps): Effect.Effect<ReturnType<typeof 条目详情>> {
  return resolveSourceLabel(entry.source, deps).pipe(Effect.map((label) => 条目详情(entry, usageCount, label)))
}

function 审计选项(
  user: { readonly id: string; readonly name: string; readonly policeNo: string },
  deps: Deps,
): PersonalMemoryAuditOptions {
  return {
    target: {
      execute: (query: SQL) => Promise.resolve().then(() => deps.pg().execute(query)),
    },
    actor: { actorId: user.id, actorName: user.name, actorPoliceNo: user.policeNo },
  }
}

function 读索引(root: string, userId: string) {
  return Effect.promise(() => readIndex(root, userId))
}

function 用量Of(index: { readonly stats: Record<string, { readonly injected_count: number }> }, id: string): number {
  return index.stats[id]?.injected_count ?? 0
}

const 条目状态闭集 = ["active", "disabled", "superseded", "archived"] as const

function 已过期(entry: Entry, now: number): boolean {
  if (entry.status !== "active" || entry.review_at === null) return false
  const due = Date.parse(entry.review_at)
  return Number.isFinite(due) && due <= now
}

function 条目卡片(entry: Entry, usageCount: number, loaded: boolean, now: number, sourceLabel: string) {
  return {
    id: entry.id,
    kind: entry.kind,
    kind_label: KIND_LABELS[entry.kind],
    scope: entry.scope,
    status: entry.status,
    title: entry.title,
    excerpt: 摘要(entry.body, 150),
    updated_at: entry.updated_at,
    review_at: entry.review_at,
    overdue: 已过期(entry, now),
    source_type: entry.source.type,
    source_label: sourceLabel,
    usage_count: usageCount,
    loaded,
    supersedes: entry.supersedes,
    superseded_by: entry.superseded_by,
  }
}

function handleListEntries(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = new URL(request.url, "http://localhost").searchParams
    const group = params.get("group") ?? "all"
    if (group !== "all" && group !== "rules" && group !== "memory") {
      return fail(400, "bad_request", "分组参数不合法")
    }
    const kind = params.get("kind")
    if (kind !== null && !isPersonalMemoryKind(kind)) {
      return fail(400, "invalid_kind", "类别不在可选范围内")
    }
    const scope = params.get("scope")
    if (scope !== null && !isValidScope(scope)) {
      return fail(400, "invalid_scope", "作用域不合法")
    }
    const status = params.get("status") ?? "active"
    if (!(条目状态闭集 as readonly string[]).includes(status)) {
      return fail(400, "invalid_status", "状态参数不合法")
    }
    const qRaw = params.get("q") ?? ""
    if (charLength(qRaw) > 100) return fail(400, "bad_request", "搜索词不能超过 100 字")
    const q = qRaw.trim().toLowerCase()
    const rawProject = params.get("project")
    const projectId =
      rawProject !== null && rawProject !== "" && isSafePathSegment(rawProject)
        ? rawProject
        : 项目IdOfScope(scope)
    const scenarioTag =
      scope !== null && scope.startsWith("scenario:") ? scope.slice("scenario:".length) : null
    const includeTruncated = params.get("include_truncated") === "true"

    const root = 根目录()
    const scan = yield* Effect.promise(() => scanEntries(root, user.id))
    if (scan.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: scan.message })
    }
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })

    const all = scan.status === "ok" ? scan.entries : []
    const config = personalMemoryConfig(process.env)
    const activeRules = all
      .filter((item) => !item.archived && item.entry.status === "active" && isRuleKind(item.entry.kind))
      .map((item) => item.entry)
    const scenarioTags =
      projectId !== null
        ? yield* Effect.promise(() => scenarioTagsOf(projectId, { env: process.env }))
        : scenarioTag !== null && scenarioTag.length > 0
          ? [scenarioTag]
          : []
    const eligible = selectResidentContextEntries(activeRules, { projectId, scenarioTags })
    const selection = selectResidentIncluded(eligible, config)
    const loadedOf = (entry: Entry): boolean => {
      if (entry.status !== "active") return false
      // memory 条目按需检索，不参与常驻截断，始终视为已加载。
      if (!isRuleKind(entry.kind)) return true
      return selection.includedIds.has(entry.id)
    }

    const filtered = all.filter((item) => {
      const entry = item.entry
      if (status === "archived" || status === "superseded") {
        if (!item.archived || entry.status !== status) return false
      } else if (item.archived || entry.status !== status) {
        return false
      }
      if (group === "rules" && !isRuleKind(entry.kind)) return false
      if (group === "memory" && isRuleKind(entry.kind)) return false
      if (kind !== null && entry.kind !== kind) return false
      if (scope !== null && entry.scope !== scope) return false
      if (status === "active" && isRuleKind(entry.kind) && !loadedOf(entry) && !includeTruncated) {
        return false
      }
      if (q !== "") {
        const haystack = `${entry.title}\n${entry.body}\n${KIND_LABELS[entry.kind]}\n${entry.scope}`.toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })

    const sorted = [...filtered].sort((left, right) => {
      if (left.entry.updated_at !== right.entry.updated_at) {
        return left.entry.updated_at < right.entry.updated_at ? 1 : -1
      }
      return left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0
    })
    const now = Date.now()
    const entries = yield* Effect.forEach(
      sorted,
      (item) => {
        const entry = item.entry
        return resolveSourceLabel(entry.source, deps).pipe(
          Effect.map((label) =>
            条目卡片(entry, 用量Of(index.index, entry.id), loadedOf(entry), now, label),
          ),
        )
      },
      { concurrency: "unbounded" },
    )
    return ok({ entries, total: entries.length })
  })
}

function handleGetEntry(_request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    if (!isEntryId(id)) return fail(404, "not_found", "未找到这条记忆")
    const root = 根目录()
    const scan = yield* Effect.promise(() => scanEntries(root, user.id))
    if (scan.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: scan.message })
    }
    const all = scan.status === "ok" ? scan.entries : []
    const skipped = scan.status === "ok" ? scan.skipped : []
    if (all.length === 0 && skipped.some((item) => item.relativePath.endsWith(`/${id}.md`))) {
      return mapFailure({ code: "read_failed", message: "读取条目失败" })
    }
    const matched =
      all.find((item) => !item.archived && item.entry.id === id) ??
      all.find((item) => item.archived && item.entry.id === id)
    if (matched === undefined) {
      if (skipped.some((item) => item.relativePath.endsWith(`/${id}.md`))) {
        return mapFailure({ code: "read_failed", message: "读取条目失败" })
      }
      return fail(404, "not_found", "未找到这条记忆")
    }
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(matched.entry, 用量Of(index.index, matched.entry.id), deps)
    return ok({ entry })
  })
}

function handleCreateEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const body = yield* parseBody(request)
    if (!isRecord(body)) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const kind = body["kind"]
    const scope = body["scope"]
    const title = body["title"]
    const bodyText = body["body"]
    if (
      typeof kind !== "string" ||
      typeof scope !== "string" ||
      typeof title !== "string" ||
      typeof bodyText !== "string"
    ) {
      return fail(400, "bad_request", "缺少必填字段")
    }
    const reviewAt = body["review_at"]
    if (reviewAt !== undefined && reviewAt !== null && typeof reviewAt !== "string") {
      return fail(400, "bad_request", "复核时间格式不正确")
    }
    const root = 根目录()
    const knownNames = yield* 收集已知专名(user.id, 项目IdOfScope(scope), deps)
    const result = yield* Effect.promise(() =>
      createEntry(
        root,
        user.id,
        {
          kind,
          scope,
          title,
          body: bodyText,
          ...(reviewAt !== undefined ? { review_at: reviewAt } : {}),
        },
        { audit: 审计选项(user, deps), knownNames },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok(
      {
        entry,
        ...(result.warning !== undefined ? { warning: result.warning } : {}),
      },
      201,
    )
  })
}

function handleUpdateEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const body = yield* parseBody(request)
    if (!isRecord(body)) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const expected = body["expected_updated_at"]
    if (typeof expected !== "string" || expected === "") {
      return fail(400, "bad_request", "缺少更新时间，请刷新后再试")
    }
    const title = body["title"]
    const bodyText = body["body"]
    const kind = body["kind"]
    const scope = body["scope"]
    const reviewAt = body["review_at"]
    if (title !== undefined && typeof title !== "string") return fail(400, "bad_request", "标题格式不正确")
    if (bodyText !== undefined && typeof bodyText !== "string") return fail(400, "bad_request", "正文格式不正确")
    if (kind !== undefined && typeof kind !== "string") return fail(400, "bad_request", "类别格式不正确")
    if (scope !== undefined && typeof scope !== "string") return fail(400, "bad_request", "作用域格式不正确")
    if (reviewAt !== undefined && reviewAt !== null && typeof reviewAt !== "string") {
      return fail(400, "bad_request", "复核时间格式不正确")
    }
    const root = 根目录()
    const targetScope = scope !== undefined ? scope : yield* 条目作用域Of(root, user.id, id)
    const knownNames = yield* 收集已知专名(user.id, 项目IdOfScope(targetScope), deps)
    const result = yield* Effect.promise(() =>
      updateEntry(
        root,
        user.id,
        id,
        {
          ...(title !== undefined ? { title } : {}),
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(reviewAt !== undefined ? { review_at: reviewAt } : {}),
          expected_updated_at: expected,
        },
        { audit: 审计选项(user, deps), knownNames },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

function handleCorrectEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const body = yield* parseBody(request)
    if (!isRecord(body)) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const title = body["title"]
    const bodyText = body["body"]
    const expected = body["expected_updated_at"]
    if (typeof title !== "string" || typeof bodyText !== "string") {
      return fail(400, "bad_request", "缺少标题或正文")
    }
    if (typeof expected !== "string" || expected === "") {
      return fail(400, "bad_request", "缺少更新时间，请刷新后再试")
    }
    const kind = body["kind"]
    const scope = body["scope"]
    const reviewAt = body["review_at"]
    if (kind !== undefined && typeof kind !== "string") return fail(400, "bad_request", "类别格式不正确")
    if (scope !== undefined && typeof scope !== "string") return fail(400, "bad_request", "作用域格式不正确")
    if (reviewAt !== undefined && reviewAt !== null && typeof reviewAt !== "string") {
      return fail(400, "bad_request", "复核时间格式不正确")
    }
    const root = 根目录()
    const targetScope = scope !== undefined ? scope : yield* 条目作用域Of(root, user.id, id)
    const knownNames = yield* 收集已知专名(user.id, 项目IdOfScope(targetScope), deps)
    const result = yield* Effect.promise(() =>
      correctEntry(
        root,
        user.id,
        id,
        {
          title,
          body: bodyText,
          ...(kind !== undefined ? { kind } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(reviewAt !== undefined ? { review_at: reviewAt } : {}),
          expected_updated_at: expected,
        },
        { audit: 审计选项(user, deps), knownNames },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      superseded_entry_id: result.superseded_entry_id,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

function 空体或对象(raw: unknown): Record<string, unknown> | null | undefined {
  if (raw === undefined) return {}
  if (!isRecord(raw)) return null
  return raw
}

function handleDisableEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const raw = yield* parseBody(request)
    const body = 空体或对象(raw)
    if (body === null || body === undefined) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const reason = body["reason"]
    if (reason !== undefined && typeof reason !== "string") {
      return fail(400, "bad_request", "停用原因格式不正确")
    }
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      disableEntry(
        root,
        user.id,
        id,
        reason !== undefined ? { reason } : {},
        { audit: 审计选项(user, deps) },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

function handleEnableEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const raw = yield* parseBody(request)
    const body = 空体或对象(raw)
    if (body === null || body === undefined) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      enableEntry(root, user.id, id, {}, { audit: 审计选项(user, deps) }),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

function handleDeleteEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const raw = yield* parseBody(request)
    const body = 空体或对象(raw)
    if (body === null || body === undefined) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const hard = body["hard"]
    const confirm = body["confirm"]
    const expected = body["expected_updated_at"]
    if (hard !== undefined && typeof hard !== "boolean") return fail(400, "bad_request", "参数格式不正确")
    if (confirm !== undefined && typeof confirm !== "boolean") return fail(400, "bad_request", "参数格式不正确")
    if (expected !== undefined && typeof expected !== "string") {
      return fail(400, "bad_request", "更新时间格式不正确")
    }
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      deleteEntry(
        root,
        user.id,
        id,
        {
          ...(hard !== undefined ? { hard } : {}),
          ...(confirm !== undefined ? { confirm } : {}),
          ...(expected !== undefined ? { expected_updated_at: expected } : {}),
        },
        { audit: 审计选项(user, deps) },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

function handleRestoreEntry(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const raw = yield* parseBody(request)
    const body = 空体或对象(raw)
    if (body === null || body === undefined) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const expected = body["expected_updated_at"]
    if (expected !== undefined && typeof expected !== "string") {
      return fail(400, "bad_request", "更新时间格式不正确")
    }
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      restoreEntry(
        root,
        user.id,
        id,
        expected !== undefined ? { expected_updated_at: expected } : {},
        { audit: 审计选项(user, deps) },
      ),
    )
    if (!result.ok) return mapFailure(result)
    const index = yield* 读索引(root, user.id)
    if (!index.ok) return mapFailure({ code: "read_failed", message: index.message })
    const entry = yield* 条目详情Effect(result.entry, 用量Of(index.index, result.entry.id), deps)
    return ok({
      entry,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

// ── C-API-3 待确认区与确认卡 ─────────────────────────────────────────

function 提议视图(proposal: Proposal, sourceLabel: string) {
  return {
    id: proposal.id,
    action: proposal.action,
    kind: proposal.kind,
    kind_label: KIND_LABELS[proposal.kind],
    kind_reason: proposal.kind_reason,
    scope: proposal.scope,
    title: proposal.title,
    body: proposal.body,
    body_excerpt: 摘要(proposal.body, 200),
    body_truncated: charLength(proposal.body) > 200,
    source_label: sourceLabel,
    applicable_when: proposal.applicable_when,
    not_applicable_when: proposal.not_applicable_when,
    confidence: proposal.confidence,
    target_entry_id: proposal.target_entry_id,
    created_at: proposal.created_at,
    state: proposal.state,
    message_id: proposal.message_id,
    session_id: proposal.session_id,
    card_available: true,
  }
}

function 提议视图Effect(
  proposal: Proposal,
  deps: Deps,
): Effect.Effect<ReturnType<typeof 提议视图>> {
  return resolveSourceLabel(proposal.source, deps).pipe(
    Effect.map((label) => 提议视图(proposal, label)),
  )
}

function handleListPending(_request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const root = 根目录()
    const probe = yield* Effect.promise(() => probePersonalMemoryRoot(root, user.id))
    if (probe.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: probe.message })
    }
    const listed = yield* Effect.promise(() => listProposalRecords(root, user.id))
    if (!listed.ok) return mapFailure({ code: "read_failed", message: listed.message })
    const visible = listed.proposals
      .filter((item) => item.state === "pending" || item.state === "deferred")
      .sort((left, right) => {
        if (left.created_at !== right.created_at) return left.created_at < right.created_at ? 1 : -1
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
      })
    const pendingCount = visible.filter((item) => item.state === "pending").length
    const config = personalMemoryConfig(process.env)
    const pending = yield* Effect.forEach(
      visible,
      (item) => 提议视图Effect(item, deps),
      { concurrency: "unbounded" },
    )
    return ok({
      pending,
      pending_count: pendingCount,
      tidy_hint: pendingCount >= config.tidyPendingThreshold,
    })
  })
}

function handleGetPending(_request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const proposalId = params.proposalId ?? ""
    const root = 根目录()
    const probe = yield* Effect.promise(() => probePersonalMemoryRoot(root, user.id))
    if (probe.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: probe.message })
    }
    const read = yield* Effect.promise(() => readProposal(root, user.id, proposalId))
    if (!read.ok) return mapFailure(read)
    const proposal = yield* 提议视图Effect(read.proposal, deps)
    return ok({ proposal })
  })
}

function 解析提议体(raw: unknown): Record<string, unknown> | null {
  const body = 空体或对象(raw)
  if (body === null || body === undefined) return null
  return body
}

function 确认成功响应(result: {
  readonly state: "confirmed" | "pending"
  readonly entry_id?: string
  readonly conflict_id?: string
  readonly one_time_note?: string
}) {
  if (result.state === "confirmed") {
    return ok({
      state: "confirmed",
      entry_id: result.entry_id,
      ...(result.one_time_note !== undefined ? { one_time_note: result.one_time_note } : {}),
    })
  }
  return ok({ state: "pending", conflict_id: result.conflict_id })
}

function handleConfirmPending(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const proposalId = params.proposalId ?? ""
    const body = 解析提议体(yield* parseBody(request))
    if (body === null) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const input = body["edits"] !== undefined ? { edits: body["edits"] } : {}
    const root = 根目录()
    const read = yield* Effect.promise(() => readProposal(root, user.id, proposalId))
    if (!read.ok) return mapFailure(read)
    const proposal = read.proposal
    const 会话项目 = proposal.project_id === null ? yield* 会话项目Id(root, user, proposal, deps) : null
    const projectId = proposal.project_id ?? 项目IdOfScope(proposal.scope) ?? 会话项目
    const sessionId =
      proposal.session_id !== null && Schema.is(SessionID)(proposal.session_id)
        ? proposal.session_id
        : undefined
    const knownNames = yield* 收集已知专名(user.id, projectId, deps, sessionId)
    const result = yield* Effect.promise(() =>
      confirmProposal(root, user.id, proposalId, input, {
        audit: 审计选项(user, deps),
        judge: deps.judge,
        knownNames,
      }),
    )
    if (!result.ok) return mapFailure(result)
    return 确认成功响应(result)
  })
}

function handleRejectPending(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const proposalId = params.proposalId ?? ""
    const body = 解析提议体(yield* parseBody(request))
    if (body === null) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      rejectProposal(root, user.id, proposalId, { audit: 审计选项(user, deps) }),
    )
    if (!result.ok) return mapFailure(result)
    return ok({ state: "rejected" })
  })
}

function handleDeferPending(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const proposalId = params.proposalId ?? ""
    const body = 解析提议体(yield* parseBody(request))
    if (body === null) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      deferProposal(root, user.id, proposalId, { audit: 审计选项(user, deps) }),
    )
    if (!result.ok) return mapFailure(result)
    return ok({ state: "deferred" })
  })
}

function 会话项目Id(
  root: string,
  user: { readonly id: string },
  proposal: Proposal,
  deps: Deps,
): Effect.Effect<string | null> {
  return Effect.gen(function* () {
    const sessionId = proposal.session_id
    if (sessionId === null || !Schema.is(SessionID)(sessionId)) return null
    if (Option.isNone(deps.session)) return null
    const found = yield* deps.session.value.get(SessionID.make(sessionId)).pipe(Effect.option)
    if (Option.isNone(found)) return null
    return projectIdOfDirectory(found.value.directory, root, user.id)
  })
}

function handleKeepPending(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const proposalId = params.proposalId ?? ""
    const body = 解析提议体(yield* parseBody(request))
    if (body === null) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const root = 根目录()
    const read = yield* Effect.promise(() => readProposal(root, user.id, proposalId))
    if (!read.ok) return mapFailure(read)
    const 会话项目 =
      read.proposal.project_id === null ? yield* 会话项目Id(root, user, read.proposal, deps) : null
    const input = {
      ...(body["edits"] !== undefined ? { edits: body["edits"] } : {}),
      projectId: 会话项目,
    }
    const projectId = read.proposal.project_id ?? 项目IdOfScope(read.proposal.scope) ?? 会话项目
    const sessionId =
      read.proposal.session_id !== null && Schema.is(SessionID)(read.proposal.session_id)
        ? read.proposal.session_id
        : undefined
    const knownNames = yield* 收集已知专名(user.id, projectId, deps, sessionId)
    const result = yield* Effect.promise(() =>
      keepProposalInProject(root, user.id, proposalId, input, {
        audit: 审计选项(user, deps),
        judge: deps.judge,
        knownNames,
      }),
    )
    if (!result.ok) return mapFailure(result)
    return 确认成功响应(result)
  })
}

// ── 冲突四选一（FR-020 / C-API-3） ──────────────────────────────────

function 冲突视图(conflict: Conflict) {
  return {
    id: conflict.id,
    proposal_id: conflict.proposal_id,
    target_entry_id: conflict.target_entry_id,
    new: {
      title: conflict.title_new,
      body: conflict.body_new_snapshot,
      kind: conflict.kind,
      scope: conflict.scope,
      confirmed_at: null,
    },
    old: {
      title: conflict.title_old_snapshot,
      body: conflict.body_old_snapshot,
      kind: conflict.old_kind ?? conflict.kind,
      scope: conflict.old_scope ?? conflict.scope,
      confirmed_at: conflict.old_confirmed_at,
      usage_count: conflict.old_usage_count,
    },
    created_at: conflict.created_at,
  }
}

function handleListConflicts() {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const root = 根目录()
    const probe = yield* Effect.promise(() => probePersonalMemoryRoot(root, user.id))
    if (probe.status === "read_failed") {
      return mapFailure({ code: "read_failed", message: probe.message })
    }
    const listed = yield* Effect.promise(() => listOpenConflicts(root, user.id))
    if (!listed.ok) return mapFailure(listed)
    return ok({ conflicts: listed.conflicts.map(冲突视图) })
  })
}

function handleResolveConflict(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = yield* HttpRouter.params
    const id = params.id ?? ""
    const body = 解析提议体(yield* parseBody(request))
    if (body === null) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const rawChoice = body["choice"]
    const rawScope = body["scope"]
    const input = {
      ...(typeof rawChoice === "string" ? { choice: rawChoice } : {}),
      // 非字符串 scope 归一成必非法值，让领域层按既定顺序校验（缺/非法 choice 先于 scope）。
      ...(rawScope === undefined
        ? {}
        : { scope: typeof rawScope === "string" ? rawScope : "\u0000" }),
    }
    const root = 根目录()
    const result = yield* Effect.promise(() =>
      resolveConflict(root, user.id, id, input, { audit: 审计选项(user, deps) }),
    )
    if (!result.ok) return mapFailure(result)
    return ok({
      conflict_id: result.conflict_id,
      state: result.state,
      ...(result.entry_id !== undefined ? { entry_id: result.entry_id } : {}),
      ...(result.archived_entry_id !== undefined ? { archived_entry_id: result.archived_entry_id } : {}),
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    })
  })
}

// ── C-API-5 导出 / 导入（FR-051） ────────────────────────────────────

function disposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  const utf8 = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

function handleExport(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const params = new URL(request.url, "http://localhost").searchParams
    const format = params.get("format")
    const result = yield* Effect.promise(() =>
      exportPersonalMemory({
        root: 根目录(),
        userId: user.id,
        ...(format !== null ? { format } : {}),
        env: process.env,
      }),
    )
    if (!result.ok) {
      if (result.code === "bad_request") return fail(400, "bad_request", result.message)
      return fail(500, "read_failed", "读取失败")
    }
    return HttpServerResponse.uint8Array(result.bytes, {
      contentType: result.contentType,
      headers: { "content-disposition": disposition(result.filename) },
    })
  })
}

type UploadReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly response: HttpServerResponse.HttpServerResponse }

function 导出包过大() {
  return fail(413, "too_large", "导出包过大")
}

function 上传日志(message: string, fields: Record<string, string>): void {
  const suffix = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ")
  console.warn(suffix === "" ? `[personal-memory] ${message}` : `[personal-memory] ${message} (${suffix})`)
}

type CappedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" }
  | { readonly ok: false; readonly reason: "read_failed" }

async function readBodyCapped(body: ReadableStream<Uint8Array> | null): Promise<CappedBodyResult> {
  if (body === null) return { ok: true, bytes: new Uint8Array(0) }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const step = await reader.read()
      if (step.done) break
      total += step.value.byteLength
      if (total > IMPORT_UPLOAD_HARD_CAP_BYTES) {
        try {
          await reader.cancel()
        } catch {
          上传日志("取消上传流失败", { error_code: "cancel_failed" })
        }
        return { ok: false, reason: "too_large" }
      }
      chunks.push(step.value)
    }
  } catch {
    上传日志("读取上传流失败", { error_code: "read_failed" })
    return { ok: false, reason: "read_failed" }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes }
}

function 读上传导出包(request: HttpServerRequest.HttpServerRequest): Effect.Effect<UploadReadResult> {
  return Effect.gen(function* () {
    const web = yield* HttpServerRequest.toWeb(request).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          上传日志("转换上传请求失败", { error_code: "to_web_failed" })
          return undefined
        }),
      ),
    )
    if (web === undefined) {
      return { ok: false as const, response: fail(400, "bad_request", "请求体读不出来") }
    }
    const rawContentType = web.headers.get("content-type") ?? ""
    const contentType = rawContentType.toLowerCase()
    const isMultipart = contentType.startsWith("multipart/form-data")
    const isOctetStream = contentType.startsWith("application/octet-stream")
    if (!isMultipart && !isOctetStream) {
      return {
        ok: false as const,
        response: fail(400, "bad_request", "请使用 multipart/form-data 或 application/octet-stream 上传导出包"),
      }
    }
    // content-length 同时覆盖 multipart 与 octet-stream：声明超限即拒绝，不读请求体
    const declaredRaw = web.headers.get("content-length")
    if (declaredRaw !== null) {
      const declared = Number(declaredRaw)
      if (Number.isFinite(declared) && declared > IMPORT_UPLOAD_HARD_CAP_BYTES) {
        return { ok: false as const, response: 导出包过大() }
      }
    }
    // 计数流式读取：无 content-length / chunked 时一旦累计超限立即中止并 413，内存有界
    const capped = yield* Effect.promise(() => readBodyCapped(web.body))
    if (!capped.ok) {
      if (capped.reason === "too_large") return { ok: false as const, response: 导出包过大() }
      return {
        ok: false as const,
        response: fail(400, "bad_request", isMultipart ? "读取上传文件失败" : "读取请求体失败"),
      }
    }
    if (isOctetStream) return { ok: true as const, bytes: capped.bytes }

    const formBody = capped.bytes.slice().buffer
    const form = yield* Effect.promise(() =>
      new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": rawContentType },
        body: formBody,
      })
        .formData()
        .then(
          (value) => value,
          () => {
            上传日志("解析 multipart 请求失败", { error_code: "multipart_parse_failed" })
            return undefined
          },
        ),
    )
    if (form === undefined) {
      return { ok: false as const, response: fail(400, "bad_request", "请求体不是合法的 multipart/form-data") }
    }
    const part = form.get("file")
    if (!(part instanceof File)) {
      return { ok: false as const, response: fail(400, "bad_request", "表单里缺少名为 file 的导出包文件") }
    }
    if (part.size > IMPORT_UPLOAD_HARD_CAP_BYTES) {
      return { ok: false as const, response: 导出包过大() }
    }
    let buffer: ArrayBuffer | undefined
    buffer = yield* Effect.promise(() => part.arrayBuffer()).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          上传日志("读取上传文件失败", { error_code: "file_read_failed" })
          return undefined
        }),
      ),
    )
    if (buffer === undefined) {
      return { ok: false as const, response: fail(400, "bad_request", "读取上传文件失败") }
    }
    const bytes = new Uint8Array(buffer)
    if (bytes.length > IMPORT_UPLOAD_HARD_CAP_BYTES) {
      return { ok: false as const, response: 导出包过大() }
    }
    return { ok: true as const, bytes }
  })
}

function handleImportValidate(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const upload = yield* 读上传导出包(request)
    if (!upload.ok) return upload.response
    const result = yield* Effect.promise(() =>
      validateImport({
        root: 根目录(),
        userId: user.id,
        bytes: upload.bytes,
        env: process.env,
      }),
    )
    if (result.ok) {
      return ok({
        importId: result.importId,
        summary: result.summary,
        warnings: [...result.warnings],
        expiresAt: result.expiresAt,
      })
    }
    switch (result.code) {
      case "too_large":
        return fail(413, "too_large", result.message)
      case "invalid_export":
        return fail(400, "invalid_export", "导出包校验失败", { errors: result.errors })
      case "write_failed":
        return fail(500, "write_failed", result.message)
      default:
        return fail(500, "write_failed", "导入失败")
    }
  })
}

function 个人记忆目标(deps: Deps) {
  return {
    execute: (query: SQL) => Promise.resolve().then(() => deps.pg().execute(query)),
  }
}

function handleTidySuggest(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const body = yield* parseBody(request)
    if (!isRecord(body)) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const focus = body["focus"]
    if (focus !== undefined && typeof focus !== "string") {
      return fail(400, "bad_request", "关注方向格式不正确")
    }
    const result = yield* Effect.promise(() =>
      suggestTidy({
        root: 根目录(),
        userId: user.id,
        env: process.env,
        now: () => new Date(),
        ...(focus !== undefined ? { focus } : {}),
      }),
    )
    if (!result.ok) return mapFailure(result)
    return ok({ suggestions: result.suggestions })
  })
}

function handleCheckup(deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const target = 个人记忆目标(deps)
    const result = yield* Effect.promise(() =>
      runCheckup({
        root: 根目录(),
        userId: user.id,
        env: process.env,
        now: () => new Date(),
        projectReader: createPgCheckupProjectReader(target),
      }),
    )
    if (!result.ok) return mapFailure(result)
    return ok({
      checked_count: result.checked_count,
      issues: result.issues,
      ...(result.message !== undefined ? { message: result.message } : {}),
    })
  })
}

function handleFootprint(deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const target = 个人记忆目标(deps)
    const result = yield* Effect.promise(() =>
      getWorkFootprintView({
        root: 根目录(),
        userId: user.id,
        env: process.env,
        now: () => new Date(),
        readPreference: (input) => readWorkFootprintPreference({ ...input, target }),
        source: createPgWorkFootprintSource(target),
      }),
    )
    if (!result.ok) return mapFailure(result)
    if (!result.enabled) {
      return ok({ enabled: false, months: [], yearly_rollup: [] })
    }
    return ok({
      enabled: true,
      summary_line: result.summary_line,
      months: result.months,
      yearly_rollup: result.yearly_rollup,
    })
  })
}

function handleImportCommit(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 当前用户()
    if (user === null) return 未登录()
    const body = yield* parseBody(request)
    if (!isRecord(body)) return fail(400, "bad_request", "请求体不是 JSON 对象")
    const importId = body["importId"]
    if (typeof importId !== "string" || importId.trim() === "") {
      return fail(400, "bad_request", "缺少导入批次编号")
    }
    const result = yield* Effect.promise(() =>
      commitImport({
        root: 根目录(),
        userId: user.id,
        importId,
        confirm: body["confirm"] === true,
        env: process.env,
        audit: 审计选项(user, deps),
      }),
    )
    if (result.ok) {
      return ok({
        importId: result.importId,
        rollbackId: result.rollbackId,
        summary: result.summary,
      })
    }
    switch (result.code) {
      case "confirm_required":
        return fail(400, "confirm_required", result.message)
      case "invalid_export":
        return fail(400, "invalid_export", "导出包校验失败", { errors: result.errors })
      case "import_expired":
        return fail(409, "import_expired", result.message)
      case "write_failed":
        return fail(500, "write_failed", result.message)
      default:
        return fail(500, "write_failed", "导入失败")
    }
  })
}

