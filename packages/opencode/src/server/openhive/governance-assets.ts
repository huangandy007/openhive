export * as OpenhiveGovernanceAssets from "./governance-assets"

/**
 * 010 T007 · **AI 资产治理**的 HTTP 出口（FR-006 / US3）：待审列表 + 审核 / 发布 / 上下架。
 *
 * 能力全在 009：`listAssets` 负责列表，`transitionAsset` 负责 7 状态机、文件迁移、并发守卫
 * 与通知。本文件只做四件事——**身份、治理授权、载荷收窄、错误翻译**——状态与授权规则一条
 * 都不重写（`#002-06`：两份实现漂了不会报错）。
 *
 * ## 为什么要把治理授权「翻译」成资产授权行
 *
 * 009 的 `authorizeTransition()` 只认**逐资产**的授权行（`resource_type = asset.type`、
 * `resource_id = asset.id`），授权组也一样是「一份资产一条」，**没有通配**。而治理后台的权限是
 * 板块级的（`asset-governance` 的 `read` / `review` / `admin`）。两者是两套模型，
 * 直接拿板块权限去查资产授权永远是 0 行。
 *
 * 这里的翻译是**最小且不越权**的：先用 `authorizeGovernance(read)` 过进门那道门（它同时卡
 * `is_admin = 1`），再把本人在 `asset-governance` 上的 `review` / `admin` 行投影成**当前这一份
 * 资产**的授权行，交给 009 的 `authorizeTransition()` 派生角色。于是：
 *
 * - 业务专家（`review`）只能过业务关，发布时撞 `actor_not_allowed` ⇒ 403；
 * - 系统管理员（`admin`）只能过技术关 / 上下架，替业务审核同样 403；
 * - **不改 009 的判定**，也不给板块权限补通配（那会让「审」与「发」当场互相蕴含）。
 *
 * ## 动作是白名单，不是「转发一切」
 *
 * `submit_review` / `start_iteration` 是作者在编辑器里做的动作，走治理后台等于让管理员
 * 替作者提交——出口只收 `GOVERNANCE_ACTIONS`，作者动作 400。
 *
 * ## 授权先于读体
 *
 * 与账号 / 组织出口一致（`#004-09`）：民警递畸形 JSON 必须拿 403，而不是 400。
 *
 * ## 选人搜索（批次 3）
 *
 * `GET /openhive/governance/asset-readers` 只服务发布弹窗的「按人授权」：权限与发布同权
 * （`admin`），只回 `id / name / dept`，不借账号板块的 PII 列表。
 *
 * ## 分页（需求 6）
 *
 * 与使用面**同一份**参数解析（`paging.ts`）与同一份条件构造器（`listAssets` / `countAssets`
 * 共用一个 WHERE）——两处各写一遍会漂成「总数说有 25 条、翻到第 2 页只剩 3 条」。
 *
 * ## 站内信失败不回滚，也不谎报失败
 *
 * `transitionAsset()` 在流转提交后写通知，通知失败抛 `AssetNotificationError`——此时
 * 状态与文件**已经变了**。出口回 200 ＋ `notice`（而不是 500）：回 500 会让前端以为没生效、
 * 用户再点一次就撞 `concurrent_transition`（409），比「成功但通知没写进去」更难解释。
 */

import {
  assetById,
  countAssets,
  listAssets,
  updateAssetCategories,
  type AssetListFilters,
} from "@opencode-ai/asset-service/asset"
import { isEnabledCategory, OTHER_CATEGORY_ID } from "@opencode-ai/asset-service/category-store"
import {
  assertAssetReaders,
  setAssetReaders,
  UnknownAuthorizationGroupError,
} from "@opencode-ai/asset-service/authorization"
import { AssetTransitionError, type SkillAction } from "@opencode-ai/asset-service/lifecycle"
import {
  ASSET_STATUSES,
  ASSET_TYPES,
  type AssetMetadata,
  type AssetStatus,
  type AssetType,
} from "@opencode-ai/asset-service/metadata"
import {
  DELIVERABLE_STATUSES,
  removeAssetLinksAcrossWorkspaces,
} from "@opencode-ai/asset-service/asset-link-fanout"
import { AssetNotificationError } from "@opencode-ai/asset-service/notify"
import { authorizeTransition } from "@opencode-ai/asset-service/review"
import { assetLocation, transitionAsset } from "@opencode-ai/asset-service/service"
import {
  assetsRoot,
  draftDirectory,
  hasPendingContent,
  MissingSourceDirectoryError,
  pendingDirectory,
} from "@opencode-ai/asset-service/storage"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { governanceGrants } from "@opencode-ai/auth/governance"
import { workspaceRoot } from "@opencode-ai/auth/workspace"
import { rowsOf } from "@opencode-ai/auth/migrate"
import type { GrantRow } from "@opencode-ai/auth/rbac"
import { User } from "@opencode-ai/core/user"
import { Config } from "@/config/config"
import { InstanceStore } from "@/project/instance-store"
import { sql } from "drizzle-orm"
import { Effect, Option, Result } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { OpenhiveAudit } from "./audit"
import { parseSiteSkill, SITE_SKILL_MAX_BYTES, SITE_SKILL_TOO_LARGE_MESSAGE } from "./browser-site-skill"
import { createSiteSkillGate } from "./browser-site-skill-gate"
import { 属性归属们, 属性键们 } from "./case-attribute-registry"
import { GovernanceAuthz } from "./governance-authz"
import { disposeInstanceDirectory } from "./instance-cache"
import { OpenhiveMcpConfigSync } from "./mcp-config-sync"
import { offsetOf, parsePage } from "./paging"
import { OpenhivePg } from "./pg"

/** 板块 id（与 `@opencode-ai/auth/governance` 的闭集、前端 `sections.ts` 逐字相同）。 */
const BOARD = "asset-governance"

const PREFIX = "/openhive/governance/assets"

/**
 * 客户端契约。前端 `packages/app/src/governance/asset-api.ts` **另写一份字面量**，
 * 两边刻意不共享（前端不 import 内核源码；测试也不 import 本常量——`#003-05`）。
 */
export const PATH = {
  list: PREFIX,
  transition: `${PREFIX}/:id/transition`,
  /** 需求 2：把资产批量挪出「其他」兜底桶（管理员维护分类的收尾动作）。 */
  batchCategory: `${PREFIX}/batch-category`,
  /** 批次 3：发布弹窗的选人搜索（只回 id / name / dept，不借账号板块的 PII）。 */
  readers: "/openhive/governance/asset-readers",
  /** 【保留的定制 · 029】治理台站点技能详情预览（T015 / FR-019）：只读，治理 `read` 即可。 */
  siteSkill: `${PREFIX}/:id/site-skill`,
} as const

/**
 * 一次最多改多少条（需求 2）。
 *
 * 使用面每页最多 100 条（`paging.ts` 的白名单），批量条也按同一上限收：再大就是「一次改
 * 全表」的口子，审计也会一次写爆。超了回 400，让前端分批。
 */
const BATCH_LIMIT = 100

/**
 * 【保留的定制 · 029】治理出口复用的真实站点技能校验闸（FR-007 / FR-008 / FR-020）。
 *
 * 与作者出口（`assets.ts`）同一份 `createSiteSkillGate()` 实现——`parseSiteSkill`（含
 * 64KiB 上限）是唯一规则来源，治理台不另写第二套解析（`#002-06`）。无状态只读，
 * 模块级一份即可；`transitionAsset` 不校验类型，注入对普通 skill / MCP 无副作用。
 */
const siteSkillGate = createSiteSkillGate()

/**
 * 治理后台能执行的动作：业务审核两道关 ＋ 技术发布 ＋ 上下架 ＋ 归档，
 * 以及**放弃迭代**（系统管理员兜底）。
 *
 * `abort_iteration` 的 `actors` 本来就写了 `system_admin`（作者离职后不能永久卡在 iterating），
 * 但白名单不收它时那条兜底**不可达**。业务规则不改，只把门打开。
 *
 * `submit_review` / `start_iteration` / `submit_iteration` 归作者，**不在**这里（见文件头）。
 */
export const GOVERNANCE_ACTIONS = [
  "approve_business",
  "reject_business",
  "publish_tech",
  "publish_iteration",
  "abort_iteration",
  "take_offline",
  "bring_online",
  "archive",
] as const satisfies readonly SkillAction[]

type GovernanceAction = (typeof GOVERNANCE_ACTIONS)[number]

const BAD_REQUEST = 400
const UNAUTHORIZED = 401
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409

/**
 * `auth.user.status` 的启用值。
 *
 * 语义以 `login.ts`（`record.status !== 1` 即拒）与 `register.ts`（`InvalidStatusError`：
 * 「只允许 1 启用 / 0 停用」）为准——**1 是启用**，与「按 0 选人」的直觉相反。
 */
const ENABLED_USER_STATUS = 1

interface Deps {
  readonly pg: OpenhivePg.Interface["pg"]
  /** 下线撤回后要丢这些目录的实例缓存（测试里可能没有内核实例层 ⇒ Option）。 */
  readonly store: Option.Option<InstanceStore.Interface>
  /** MCP 配置同步用（设计 §3.3.4 触发点 2）；没有 Config 服务的装配里为 none。 */
  readonly config: Option.Option<Config.Interface>
}

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const store = yield* Effect.serviceOption(InstanceStore.Service)
    const config = yield* Effect.serviceOption(Config.Service)
    const deps: Deps = { pg: openhivePg.pg, store, config }

    yield* router.add("GET", PATH.list, (request) => handleList(request, deps))
    yield* router.add("GET", PATH.siteSkill, (request) => handleSiteSkillDetail(request, deps))
    yield* router.add("POST", PATH.transition, (request) => handleTransition(request, deps))
    yield* router.add("POST", PATH.batchCategory, (request) => handleBatchCategory(request, deps))
    yield* router.add("GET", PATH.readers, (request) => handleReaders(request, deps))
  }),
)

function ok(value: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(value, { status })
}

function fail(status: number, message: string, field?: string, problems?: readonly string[], code?: string) {
  // 【保留的定制 · 016】识别卡校验失败的响应带 `code` ＋ 逐条 `problems`（`ingest_gate_failed`）。
  if (problems !== undefined) {
    return HttpServerResponse.jsonUnsafe({ error: message, code: "ingest_gate_failed", problems }, { status })
  }
  return HttpServerResponse.jsonUnsafe(
    { error: message, ...(field === undefined ? {} : { field }), ...(code === undefined ? {} : { code }) },
    { status },
  )
}

function unauthorized() {
  return HttpServerResponse.empty({ status: UNAUTHORIZED })
}

function forbidden(message = "没有资产治理权限") {
  return fail(FORBIDDEN, message)
}

/** 请求期取身份（`Option.none` = 无凭证）。 */
const 身份 = Effect.serviceOption(User.Service)

/** 本板块的记账方法（`board` 焊在闭包里）。 */
const 记账 = OpenhiveAudit.板块(BOARD)

/** 本模块的审计基底（板块已由 `板块()` 焊住）。 */
type 审计基底 = Pick<OpenhiveAudit.板块审计输入, "action" | "targetType" | "targetId">

/** 每请求查一次治理授权（不缓存进会话：改授权应立即生效）；拒绝当场留痕（`governance-authz.ts`）。 */
function 有权(deps: Deps, userId: string, perm: "read" | "write" | "review" | "admin") {
  return GovernanceAuthz.进(deps, userId, BOARD, perm)
}

/** 记一笔失败结局 ＋ 回同一个错误响应（与账号 / 组织出口同形）。 */
function 失败(
  deps: Deps,
  userId: string,
  base: 审计基底,
  status: number,
  message: string,
  field?: string,
  extra?: Record<string, unknown>,
  problems?: readonly string[],
  code?: string,
) {
  return 记账.记失败(deps, userId, base, { status, message, ...(field === undefined ? {} : { field }) }, extra).pipe(
    Effect.as(fail(status, message, field, problems, code)),
  )
}

function 是状态(value: string): value is AssetStatus {
  return (ASSET_STATUSES as readonly string[]).includes(value)
}

function 是类型(value: string): value is AssetType {
  return (ASSET_TYPES as readonly string[]).includes(value)
}

function handleList(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()
    if (!(yield* 有权(deps, user.value.id, "read"))) return forbidden()

    const params = new URL(request.url, "http://localhost").searchParams
    const status = params.get("status") ?? ""
    const type = params.get("type") ?? ""
    const search = (params.get("q") ?? "").trim()

    // 闭集在出口收窄：库里的 CHECK 只保证「列里都是合法值」，不保证「客户端传的这个词合法」。
    if (status !== "" && !是状态(status)) return fail(BAD_REQUEST, `未知资产状态：${status}`)
    if (type !== "" && !是类型(type)) return fail(BAD_REQUEST, `未知资产类型：${type}`)

    // 分页参数与使用面共用一份解析（`paging.ts`）：治理后台一次拖全量同样会压垮出口。
    const 分页 = parsePage(params)
    if ("error" in 分页) return fail(BAD_REQUEST, 分页.error)

    const filters: AssetListFilters = {
      ...(status === "" ? {} : { status }),
      ...(type === "" ? {} : { type }),
      ...(search === "" ? {} : { search }),
    }
    // 顺序查而不是 Promise.all：PGlite 夹具是单连接（`PG_POOL_MAX=1`），并发两条会撞 42P05。
    const assets = yield* Effect.promise(() =>
      listAssets(deps.pg(), filters, { limit: 分页.pageSize, offset: offsetOf(分页) }),
    )
    const total = yield* Effect.promise(() => countAssets(deps.pg(), filters))

    /**
     * 版本迭代（2026-11-01）：迭代中但作者还没提交 ⇒ `iterationSubmitted: false`，
     * 治理台据此禁用「发布新版本」。
     *
     * 这一列**不在库里**（它描述的是文件系统的当下状态），所以只能在出口算；前端再判一次
     * 就是两份口径（`#002-06`）。只对 `iterating` 的行做文件判据：其它状态没有 pending 的
     * 语义（`pending_tech` 的 `pending/` 是流转的正常状态，拿它当「作者交了」会误标），
     * 逐行 stat 一遍是白花 I/O。并发跑（`concurrency: "unbounded"`）：一页最多 100 条，
     * 串行会让列表慢一个量级。
     *
     * **逐行兜底**：`pendingDirectory()` 对非法 id 会**同步抛**（`assertSafeSegment`），
     * 文件系统在并发写者 / 杀毒软件下也可能抛 ENOENT / EPERM。一行出错只把这行的
     * `iterationSubmitted` 降级成 false，**不能**让整页列表 500（一个坏 id 让所有人翻不了页）。
     * 兜底必须包住**整条表达式**（含 `pendingDirectory`），只包 `hasPendingContent` 漏掉同步抛。
     * 降级记 `Effect.logWarning` 而不是裸 `catch {}`——吞掉原因就永远查不出那行数据为什么坏（`#006-28`）。
     * `hasPendingContent` 本身一个字不动：它同时是发布前置的严格判据（`service.ts`），
     * 在这里放宽会把「发布前必须验 pending」一起废掉。
     */
    const 补迭代状态 = yield* Effect.forEach(
      assets,
      (资产行) =>
        Effect.gen(function* () {
          if (资产行.status !== "iterating") return { ...资产行, iterationSubmitted: false }
          const 已提交 = yield* Effect.tryPromise(() =>
            hasPendingContent(pendingDirectory(assetsRoot(process.env), 资产行.id)),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("列表算 iterationSubmitted 失败，按未提交处理", {
                assetId: 资产行.id,
                cause,
              }).pipe(Effect.as(false)),
            ),
          )
          return { ...资产行, iterationSubmitted: 已提交 }
        }),
      { concurrency: "unbounded" },
    )
    return ok({ assets: 补迭代状态, total, page: 分页.page, pageSize: 分页.pageSize })
  })
}

/**
 * 【保留的定制 · 029】治理台站点技能详情预览（T015 / FR-019）：只读，治理 `read` 权限即可。
 *
 * - 内容按资产状态取现有落盘目录（单一来源 `assetLocation`，草稿补 `draftDirectory`）；
 *   `iterating` 先看 `pending/`（作者已提交的新版本），没有则回退旧发布目录；
 * - 解析唯一来源仍是 `parseSiteSkill`（`#002-06`）：frontmatter 7 字段与正文原样由内核解析，
 *   前端不再写第二套 YAML 解析；
 * - 不做权限外推：`site_skill` 的详情只在治理台出现，普通资产中心不调用这里。
 */
function handleSiteSkillDetail(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()
    if (!(yield* 有权(deps, user.value.id, "read"))) return forbidden()

    const params = yield* HttpRouter.params
    const assetId = params.id ?? ""
    const asset = yield* Effect.promise(() => assetById(deps.pg(), assetId))
    if (!asset) return fail(NOT_FOUND, `资产不存在：${assetId}`)
    if (asset.type !== "site_skill") return fail(BAD_REQUEST, "该资产不是站点技能，无法预览站点技能详情")
    if (asset.siteId === null) {
      return fail(BAD_REQUEST, `站点技能资产缺少系统标识：${assetId}`, undefined, undefined, "site_skill_invalid")
    }

    const 读取 = yield* Effect.promise(() => 读取站点技能详情内容(assetsRoot(process.env), asset))
    if (!读取.ok) {
      if (读取.reason === "unreadable") {
        yield* Effect.logWarning("读取站点技能详情失败", { assetId, message: 读取.message, cause: 读取.cause })
      }
      if (读取.reason === "invalid") {
        return fail(BAD_REQUEST, `站点技能内容不合法：${读取.message}`, undefined, undefined, "site_skill_invalid")
      }
      return fail(CONFLICT, 读取.message)
    }

    const 解析 = parseSiteSkill(读取.content, asset.siteId)
    if (!解析.ok) {
      return fail(BAD_REQUEST, `站点技能内容不合法：${解析.message}`, undefined, undefined, "site_skill_invalid")
    }
    return ok({
      siteId: 解析.skill.id,
      id: 解析.skill.id,
      name: 解析.skill.name,
      entry_urls: 解析.skill.entry_urls,
      page_fingerprint: 解析.skill.page_fingerprint,
      auth_signals: 解析.skill.auth_signals,
      forbidden: 解析.skill.forbidden,
      writes: 解析.skill.writes,
      body: 解析.body,
    })
  })
}

/**
 * 详情预览的候选目录：草稿看副本，迭代中先看 pending、再回退当前发布目录，其余按 `assetLocation`。
 * 目录计算失败（如非法路径段 / 个人资产无共享目录）把错误带回调用方记告警，不静默吞掉。
 */
function 站点技能详情候选目录(
  root: string,
  asset: AssetMetadata,
):
  | { readonly ok: true; readonly directories: readonly string[] }
  | { readonly ok: false; readonly error: unknown } {
  try {
    if (asset.status === "draft") return { ok: true, directories: [draftDirectory(root, asset.id)] }
    const 当前 = assetLocation(root, asset)
    const 当前们 = 当前 === undefined ? [] : [当前]
    if (asset.status === "iterating") {
      return { ok: true, directories: [pendingDirectory(root, asset.id), ...当前们] }
    }
    return { ok: true, directories: 当前们 }
  } catch (error) {
    return { ok: false, error }
  }
}

function 文件错误码(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

type 详情读取结果 =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: "missing"; readonly message: string }
  | { readonly ok: false; readonly reason: "unreadable"; readonly message: string; readonly cause: unknown }
  | { readonly ok: false; readonly reason: "invalid"; readonly message: string }

/** 读取站点技能 `SKILL.md`：缺失 ⇒ `missing`，读取错误 ⇒ `unreadable`，超限 ⇒ `invalid`（都不抛到 500）。 */
async function 读取站点技能详情内容(root: string, asset: AssetMetadata): Promise<详情读取结果> {
  const 候选 = 站点技能详情候选目录(root, asset)
  if (!候选.ok) {
    return { ok: false, reason: "unreadable", message: `站点技能内容目录不可用：${asset.id}`, cause: 候选.error }
  }
  if (候选.directories.length === 0) {
    return { ok: false, reason: "missing", message: `站点技能内容不存在：${asset.id}` }
  }
  for (const 目录 of 候选.directories) {
    const 文件 = join(目录, "SKILL.md")
    try {
      const info = await lstat(文件)
      if (info.isSymbolicLink() || !info.isFile()) {
        return {
          ok: false,
          reason: "unreadable",
          message: `站点技能内容不可用：${asset.id}`,
          cause: new Error("SKILL.md 不是普通文件"),
        }
      }
      if (info.size > SITE_SKILL_MAX_BYTES) {
        return { ok: false, reason: "invalid", message: SITE_SKILL_TOO_LARGE_MESSAGE }
      }
      return { ok: true, content: await readFile(文件, "utf8") }
    } catch (error) {
      const code = 文件错误码(error)
      if (code === "ENOENT" || code === "ENOTDIR") continue
      return { ok: false, reason: "unreadable", message: `读取站点技能内容失败：${asset.id}`, cause: error }
    }
  }
  // 走到这里：所有候选目录都缺 SKILL.md。细节只回一句人话，不泄露内部路径。
  return { ok: false, reason: "missing", message: `站点技能内容不存在：${asset.id}` }
}

/**
 * 需求 5a 验收「下线后立即从所有人的项目里消失」：资产不再处于可送达状态时，
 * 把它从**所有**沙箱里摘掉，并丢掉这些目录的实例缓存。
 *
 * 为什么不能只靠下次对账：对账按读者触发，三天没打开资产中心的人那里链接会一直留着，
 * 而内核只认目录里有没有 `SKILL.md`——「已下线」对内核没有任何意义。
 *
 * 失败不回滚、也不回 500：状态已经变了，回 500 是谎报「没生效」；逐个记日志（`#002-02`）。
 */
function 撤回已下线(deps: Deps, assetId: string, status: AssetStatus) {
  return Effect.gen(function* () {
    if (DELIVERABLE_STATUSES.has(status)) return
    const 结果 = yield* Effect.promise(() =>
      removeAssetLinksAcrossWorkspaces(workspaceRoot(process.env), assetId),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("下线撤回失败，沙箱里可能还留着链接", { assetId, cause }).pipe(Effect.as(undefined)),
      ),
    )
    if (结果 === undefined) return
    for (const directory of 结果.removed) yield* disposeInstanceDirectory(deps.store, directory)
    for (const 失败 of 结果.failed)
      yield* Effect.logError("下线撤回：某个沙箱没摘成", {
        assetId,
        directory: 失败.directory,
        error: String(失败.error),
      })
  })
}

/**
 * 授权目标 id 清单的解析（`groupIds` / `userIds` 共用）：非数组 / 项不是非空字符串 ⇒ 400 的
 * 文案；否则 `trim` ＋ 去重（`Set` 判重，保留插入顺序）。
 *
 * 抽成一处是评审 F2：两段循环逐字相同，注释却声称「同一前提不写两套解析」（`#002-06`）。
 * 错误文案里的字段名保留（`groupIds 必须是授权组 id 的数组` / `userIds 必须是用户 id 的数组`）。
 */
function 解析id数组(raw: unknown, field: "groupIds" | "userIds"): { readonly ids: string[] } | { readonly error: string } {
  const 名词 = field === "groupIds" ? "授权组 id" : "用户 id"
  if (!Array.isArray(raw)) return { error: `${field} 必须是${名词}的数组` }

  const items: readonly unknown[] = raw
  const 已见 = new Set<string>()
  const ids: string[] = []
  for (const item of items) {
    if (typeof item !== "string" || item.trim() === "") {
      return { error: `${field} 里每一项都必须是非空字符串` }
    }
    const id = item.trim()
    if (已见.has(id)) continue
    已见.add(id)
    ids.push(id)
  }
  return { ids }
}

function handleTransition(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()
    const userId = user.value.id
    // 授权排在读取请求体之前（`#004-09`）。
    if (!(yield* 有权(deps, userId, "read"))) return forbidden()

    // 解析出 `transition` 之前的失败，`targetId` 还是 null（还不知道对象是谁）。
    const 未知对象 = { action: "asset.transition", targetType: "asset", targetId: null } as const
    const body = yield* 读取体(request)
    if (!isRecord(body)) return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, "请求体不是 JSON 对象")

    const action = body["action"]
    if (typeof action !== "string" || action === "") {
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, "缺少 action")
    }
    const 动 = 治理动作(action)
    if (!动) {
      if (作者动作(action)) {
        return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, `${action} 是作者动作，不在治理后台执行`)
      }
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, `未知生命周期动作：${action}`)
    }

    const reason = body["reason"]
    if (reason !== undefined && typeof reason !== "string") {
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, "reason 必须是字符串", undefined, { transition: 动 })
    }

    // 可见范围闭集在出口收窄：客户端传的词是否合法不归库的 CHECK 管（与 list 的 status 同理）。
    // `personal` 是合法词；它能否用于本次目标取决于资产类型，等读到 `asset` 再判（裁定 D-9）。
    const visibility = body["visibility"]
    if (
      visibility !== undefined &&
      visibility !== "personal" &&
      visibility !== "department" &&
      visibility !== "global" &&
      visibility !== "targeted"
    ) {
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, `未知可见范围：${JSON.stringify(visibility)}`, "visibility")
    }
    const 范围 =
      visibility === "personal" || visibility === "department" || visibility === "global" || visibility === "targeted"
        ? visibility
        : undefined

    // 「指定人员」（需求 3b ＋ 批次 3 按人授权）：读只来自授权行，所以必须**至少一个授权组
    // 或一个人**。载荷在出口收窄（`string[]`、非空、无空白项），组 / 人是否真的存在在流转
    // 之前单独验。
    const rawGroupIds = body["groupIds"]
    let 组: string[] | undefined
    if (rawGroupIds !== undefined) {
      const 解析 = 解析id数组(rawGroupIds, "groupIds")
      if ("error" in 解析) {
        return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, 解析.error, "groupIds")
      }
      组 = 解析.ids
    }
    if (组 !== undefined && 范围 !== "targeted") {
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, "groupIds 只能配合「指定人员」使用", "groupIds")
    }

    // 按人授权与 groupIds **逐条同规则**（`#002-06`：同一前提只有一份解析，见 `解析id数组`）。
    const rawUserIds = body["userIds"]
    let 人: string[] | undefined
    if (rawUserIds !== undefined) {
      const 解析 = 解析id数组(rawUserIds, "userIds")
      if ("error" in 解析) {
        return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, 解析.error, "userIds")
      }
      人 = 解析.ids
    }
    if (人 !== undefined && 范围 !== "targeted") {
      return yield* 失败(deps, userId, 未知对象, BAD_REQUEST, "userIds 只能配合「指定人员」使用", "userIds")
    }

    const 有组 = 组 !== undefined && 组.length > 0
    const 有人 = 人 !== undefined && 人.length > 0
    if (范围 === "targeted" && !有组 && !有人) {
      return yield* 失败(
        deps,
        userId,
        未知对象,
        BAD_REQUEST,
        "「指定人员」发布必须至少选一个授权组或一个人",
        "groupIds",
        { visibility: 范围 },
      )
    }

    const params = yield* HttpRouter.params
    const assetId = params.id ?? ""
    const base = { action: "asset.transition", targetType: "asset", targetId: assetId } as const
    // 资产流转的审计要能回答「哪个生命周期动作」——只在 `action` 列写 `asset.transition` 不够。
    const 补充 = { transition: 动 } as const
    const asset = yield* Effect.promise(() => assetById(deps.pg(), assetId))
    if (!asset) return yield* 失败(deps, userId, base, NOT_FOUND, `资产不存在：${assetId}`, undefined, 补充)

    const department = yield* 取部门(deps, userId)
    const grants = yield* 合成授权行(deps, userId, asset.type, asset.id)
    const viewer = { userId, department }

    // 授权先于「类型 / 状态」判定（`#004-09` 在资产层的落点）：`transitionAsset()` 先查类型、
    // 再查授权，于是只有 read 的人对一份知识库资产会拿到 400 而不是 403——那 200 毫秒的差别
    // 就是「资产是什么类型」的探针。这里用**同一个** `authorizeTransition()` 先过一遍门；
    // 服务层随后会再算一次（确定性函数、无副作用），不是两份规则。
    const 预检 = yield* Effect.result(
      Effect.try({
        try: () => authorizeTransition(viewer, asset, grants, 动),
        catch: (error) => error,
      }),
    )
    if (Result.isFailure(预检)) return yield* 翻译(预检.failure, deps, userId, base, 补充)

    // 可见范围的类型前提也在预检**之后**（`#004-09`）：无发布权的人对 skill 得 403、
    // 对 MCP 也 403，不能靠 400/403 的差别探出「这份资产是什么类型」。
    // MCP 允许个人档（裁定 D-9）：它不落共享目录，个人档在语义上成立；
    // skill / 知识库仍要求共享范围。
    if (范围 === "personal" && asset.type !== "mcp") {
      return yield* 失败(
        deps,
        userId,
        base,
        BAD_REQUEST,
        "发布范围必须是本部门、全局或指定人员",
        "visibility",
        { visibility: 范围 },
      )
    }

    // 组 / 人前提在**流转之前**验（顺序：授权 → 前提 → 副作用）：不存在的组或人若等到发布
    // 成功之后才发现，资产已经变成「指定人员但没有任何读者」——组员 / 被选的人看不见、
    // 作者以外谁都看不见的坏状态。
    if (范围 === "targeted") {
      const 验读者 = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            assertAssetReaders(deps.pg(), {
              assetId,
              ...(组 === undefined ? {} : { groupIds: 组 }),
              ...(人 === undefined ? {} : { userIds: 人 }),
            }),
          catch: (error) => error,
        }),
      )
      if (Result.isFailure(验读者)) return yield* 翻译(验读者.failure, deps, userId, base, { ...补充, visibility: 范围 })
    }

    const result = yield* Effect.result(
      Effect.tryPromise({
        try: () =>
          transitionAsset({
            db: deps.pg(),
            root: assetsRoot(process.env),
            assetId,
            action: 动,
            viewer,
            grants,
            // 【保留的定制 · 同步上游时不要丢】版本迭代（2026-11-01）：`abort_iteration` 要
            // 按库里那一段还原工作副本路径（`迭代目标()` 缺它会当编码错误直接炸 ⇒ 500）。
            // 其余治理动作不碰工作副本，多传一个值无副作用。
            workspaceRoot: workspaceRoot(process.env),
            ...(reason === undefined ? {} : { reason }),
            ...(范围 === undefined ? {} : { visibility: 范围 }),
            // 【保留的定制 · 016】入库包识别卡校验（M10）：词表由本侧注入（asset-service
            // 不依赖 opencode）。发布没有项目作用域 ⇒ 已占用 id 为空；id 唯一在
            // 「本项目已启用包」内判（启用闸，`project-assets.ts`）。
            ingestGate: {
              词汇: { 归属: 属性归属们, 键: 属性键们 },
              已占用id: [],
            },
            // 【保留的定制 · 029】站点技能校验闸（FR-007 / FR-008 / FR-020）：与作者出口同一份
            // 实现；只有 `site_skill` 的受闸动作消费，其它类型忽略。
            siteSkillGate,
          }),
        catch: (error) => error,
      }),
    )
    if (Result.isSuccess(result)) {
      // 「指定人员」的授权行在流转**之后**写：发布没成就不该留下授权行（授权行不受状态门
      // 限制——先写等于提前把一份待审资产发给那几个人）。
      //
      // 写失败时不回 500：状态与目录已经变了，回 500 是谎报「没生效」；按站内信失败的同一条
      // 口径回 200 ＋ `notice`。此时是 **fail-closed**（读者看不见），不是越权。
      // `setAssetReaders` 用的是「设成」语义：重设时没勾选的人 / 组会被一并清掉。
      const 写读者 =
        范围 === "targeted"
          ? yield* Effect.result(
              Effect.tryPromise({
                try: () =>
                  setAssetReaders(deps.pg(), {
                    assetId,
                    ...(组 === undefined ? {} : { groupIds: 组 }),
                    ...(人 === undefined ? {} : { userIds: 人 }),
                  }),
                catch: (error) => error,
              }),
            )
          : undefined
      const 通知 =
        写读者 !== undefined && Result.isFailure(写读者)
          ? `资产已发布为「指定人员」，但授权未写入：${写读者.failure instanceof Error ? 写读者.failure.message : String(写读者.failure)}`
          : undefined

      yield* 记账.记(deps, userId, {
        ...base,
        result: "ok",
        detail: {
          transition: 动,
          ...(reason === undefined ? {} : { reason }),
          ...(范围 === undefined ? {} : { visibility: 范围 }),
          ...(组 === undefined ? {} : { groupIds: 组 }),
          // 审计只放 id：姓名 / 部门是 PII，审计日志的读者比发布操作者多。
          ...(人 === undefined ? {} : { userIds: 人 }),
          ...(通知 === undefined ? {} : { notice: 通知 }),
        },
      })
      // 下线 / 归档 / 退回 ⇒ 从所有人的沙箱里撤回（需求 5a 验收）。
      yield* 撤回已下线(deps, result.success.id, result.success.status)
      // 【保留的定制 · 同步上游时不要丢】MCP 配置同步（设计 §3.3.4 触发点 2）：
      // 只对 MCP 资产、只在同步开关打开时跑；失败只记日志——状态已经变了，回 500 是谎报。
      yield* OpenhiveMcpConfigSync.触发同步({
        type: result.success.type,
        db: deps.pg(),
        config: Option.getOrUndefined(deps.config),
      })
      return ok({ asset: result.success, ...(通知 === undefined ? {} : { notice: 通知 }) })
    }

    const error = result.failure
    if (error instanceof AssetNotificationError) {
      // 流转已生效、通知没写进去：回 200 ＋ notice，不回 500（文件头最后一段）。
      // 审计同样记 `ok`——状态确实变了，`notice` 说明附带损伤。
      const updated = yield* Effect.promise(() => assetById(deps.pg(), assetId))
      yield* 记账.记(deps, userId, {
        ...base,
        result: "ok",
        detail: { transition: 动, notice: error.message },
      })
      if (updated !== undefined) {
        yield* 撤回已下线(deps, updated.id, updated.status)
        yield* OpenhiveMcpConfigSync.触发同步({
          type: updated.type,
          db: deps.pg(),
          config: Option.getOrUndefined(deps.config),
        })
      }
      return ok({ asset: updated, notice: error.message })
    }
    return yield* 翻译(error, deps, userId, base, 补充)
  })
}

/**
 * 需求 2（2026-10-27）：把资产批量挪到某个**启用**分类——管理员收拾「其他」兜底桶的出口。
 *
 * ## 权限是 `admin`，不是「能进后台」
 *
 * 分类维护（需求 4）同权：改资产的业务归类是管理动作，业务审核员（`review`）不做归类。
 * 只读角色能进后台看列表，但这条 403。
 *
 * ## 整批原子
 *
 * 有一个 id 不存在就 404、一个都不写（`updateAssetCategories` 的既有语义）：半截批量最难
 * 对账。上限 100 条与使用面每页同数（`BATCH_LIMIT`）。
 *
 * ## 只有真改了的行留审计
 *
 * 逐条记 `asset.category`（`detail.from` → `detail.to`）：审计要能回答「哪一份从哪类挪到
 * 哪类」。重复点「应用」不产生新行——否则审计里「没改也算改」，事后查不出真改动。
 *
 * ## 目标分类必须是**启用**分类
 *
 * 判据只有一份：`isEnabledCategory()`（`#002-06`）。`__other__` 是保留值、没有库行，
 * 显式拒（报一句人话，而不是「未知业务分类：__other__」这种内部黑话）。
 */
function handleBatchCategory(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()
    const userId = user.value.id
    // 授权先于读体（`#004-09`）：没有 admin 的人递畸形 JSON 也拿 403，不是 400。
    if (!(yield* 有权(deps, userId, "admin"))) return forbidden()

    const base = { action: "asset.category", targetType: "asset", targetId: null } as const
    const body = yield* 读取体(request)
    if (!isRecord(body)) return yield* 失败(deps, userId, base, BAD_REQUEST, "请求体不是 JSON 对象")

    const ids = body["ids"]
    if (!Array.isArray(ids) || ids.length === 0) {
      return yield* 失败(deps, userId, base, BAD_REQUEST, "ids 必须是非空的资产 id 数组", "ids")
    }
    if (!ids.every((id): id is string => typeof id === "string" && id.trim() !== "")) {
      return yield* 失败(deps, userId, base, BAD_REQUEST, "ids 里每一项都必须是非空字符串", "ids")
    }
    if (ids.length > BATCH_LIMIT) {
      return yield* 失败(deps, userId, base, BAD_REQUEST, `一次最多 ${BATCH_LIMIT} 条（实得 ${ids.length}）`, "ids")
    }

    const category = body["category"]
    if (typeof category !== "string" || category.trim() === "") {
      return yield* 失败(deps, userId, base, BAD_REQUEST, "category 必须是非空字符串", "category")
    }
    if (category === OTHER_CATEGORY_ID) {
      return yield* 失败(deps, userId, base, BAD_REQUEST, "「其他」不是分类，不能作为目标分类", "category")
    }
    if (!(yield* Effect.promise(() => isEnabledCategory(deps.pg(), category)))) {
      return yield* 失败(deps, userId, base, BAD_REQUEST, `未知业务分类：${category}`, "category")
    }

    const result = yield* Effect.promise(() => updateAssetCategories(deps.pg(), ids, category))
    if (result.missing.length > 0) {
      return yield* 失败(deps, userId, base, NOT_FOUND, `资产不存在：${result.missing.join("、")}`, "ids")
    }

    for (const 改动 of result.changed) {
      yield* 记账.记(deps, userId, {
        action: "asset.category",
        targetType: "asset",
        targetId: 改动.id,
        result: "ok",
        detail: { from: 改动.from, to: category },
      })
    }
    return ok({ updated: result.changed.length })
  })
}

/**
 * 批次 3（2026-11-02）· **选人搜索**：发布弹窗按姓名 / 警号 / 部门找人（spec §3.2.3）。
 *
 * ## 权限是 `admin`（与发布同权）
 *
 * 这是发布辅助动作（选出来的 id 随 `publish_tech` 的 `userIds` 提交），不是「进后台看看」；
 * 业务审核员（`review`）不发布，也就没有选人的场景。与 `handleBatchCategory` 同一口径。
 *
 * ## 只回 `id` / `name` / `dept`
 *
 * 不借账号管理板块的列表（那里带警号 / 状态 / 登录时间等 PII）：选人只需要能认出是谁。
 * `dept` 原样返回——`register.ts` 刻意不 trim，出口也不擅自改写。
 *
 * ## `q` 只做参数绑定，`%` / `_` 当字面量
 *
 * 与 `account-admin.ts` 的搜索同一口径：不转义的话搜一个 `%` 会把全库捞出来。`q` 为空时
 * **拼另一条不带 WHERE 的 SQL**，而不是把 `q === ""` 这种 boolean 塞进参数位——PG 推不出
 * 参数类型（PGlite 上会报 `could not determine data type of parameter`）。
 */
function handleReaders(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return unauthorized()
    if (!(yield* 有权(deps, user.value.id, "admin"))) return fail(FORBIDDEN, "需要资产治理管理员权限")

    const params = new URL(request.url, "http://localhost").searchParams
    const q = (params.get("q") ?? "").trim()
    // `Number(...) || 20` 把 NaN / 0 落回默认；**先截断再夹**到 1..50（评审 F1）。
    // 不截断的话 `?limit=2.5` 会把小数绑进 `limit $1`——PGlite 的驱动会报
    // `invalid input syntax for type bigint`（本仓的生产连接路径实测会隐式取整，但
    // 不能依赖驱动的宽容；驱动一换就是 500）。
    const limit = Math.min(Math.max(Math.trunc(Number(params.get("limit") ?? 20) || 20), 1), 50)

    const rows = yield* Effect.promise(async () => {
      const db = deps.pg()
      if (q === "") {
        return rowsOf(
          await db.execute(sql`
            select id, name, dept from auth.user
             where status = ${ENABLED_USER_STATUS}
             order by name, id limit ${limit}
          `),
        )
      }
      const pattern = `%${转义搜索通配符(q)}%`
      return rowsOf(
        await db.execute(sql`
          select id, name, dept from auth.user
           where status = ${ENABLED_USER_STATUS}
             and (name like ${pattern} or police_no like ${pattern} or dept like ${pattern})
           order by name, id limit ${limit}
        `),
      )
    })

    return ok({
      users: rows.map((row) => ({ id: String(row["id"]), name: String(row["name"]), dept: String(row["dept"]) })),
    })
  })
}

/** `%` / `_` / `\` 当字面量（PG 的 `like` 默认转义符是反斜杠）。 */
function 转义搜索通配符(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/** `GOVERNANCE_ACTIONS` 收窄；不在白名单回 `undefined`（调用方分「作者动作」与「未知动作」）。 */
function 治理动作(value: string): GovernanceAction | undefined {
  return GOVERNANCE_ACTIONS.find((action) => action === value)
}

/**
 * 作者在编辑器里做的动作（出口只用来把它们与拼错的动作区分开，不执行）。
 *
 * 版本迭代（2026-11-01）：`submit_iteration` 同属作者；漏了它会落进「未知生命周期动作」，
 * 同一个前提（治理台不替作者提交）在不同动作上给出两种解释。
 */
const AUTHOR_ACTIONS: ReadonlySet<string> = new Set(["submit_review", "start_iteration", "submit_iteration"])

function 作者动作(value: string): boolean {
  return AUTHOR_ACTIONS.has(value)
}

/**
 * 治理板块的权限行 → **当前这一份资产**的授权行。
 *
 * 只投影 `review` / `admin`（`read` 是进门那道门，不是动作权）；`write` 刻意不投影：
 * 后台没有「以作者身份改内容」的动作。同一份资产上重复的 perm 无害（`Set` 去重），
 * 保留原始顺序只为让下游的 `find()` 结果确定。
 */
function 合成授权行(deps: Deps, userId: string, resourceType: string, resourceId: string) {
  return Effect.promise(async (): Promise<GrantRow[]> => {
    const rows = await governanceGrants(deps.pg(), userId)
    return rows
      .filter((row) => row.board === BOARD && (row.perm === "review" || row.perm === "admin"))
      .map((row) => ({ resourceType, resourceId, perm: row.perm }))
  })
}

/** 资产授权的 `AssetViewer` 需要部门（个人 / 部门空间读判据）；治理动作不靠它，但别传假值。 */
function 取部门(deps: Deps, userId: string) {
  return Effect.promise(async (): Promise<string> => {
    const rows = rowsOf(await deps.pg().execute(sql`select dept from auth.user where id = ${userId}`))
    const 部门 = rows[0]?.["dept"]
    return typeof 部门 === "string" ? 部门 : ""
  })
}

/** `request.json` 失败（畸形 JSON / 空体）⇒ `undefined`（客户端的事，不是服务端故障）。 */
function 读取体(request: HttpServerRequest.HttpServerRequest) {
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

/**
 * 把领域错误翻成状态码 ＋ 给人看的一句话；认不出的继续炸（500），不吞。
 *
 * 409 覆盖「状态 / 配置 / 文件不允许」：`invalid_source`（当前状态不能做这个动作）、
 * `concurrent_transition`（别人先改了）、源目录 / 草稿副本缺失（文件与库不一致，需要人看一眼）、
 * `personal_asset_not_shared`（个人资产没有共享发布目录，先把可见范围改成部门 / 全局），
 * 以及 `department_missing`（选了本部门，但资产的部门为空 / 空白 / 不能作为目录名，只能发布为全局或先修正部门）。
 */
export function 映射错误(
  error: unknown,
):
  | {
      readonly status: number
      readonly message: string
      readonly field?: string
      /** 【保留的定制 · 016】`ingest_gate_failed` 的逐条问题项，出口原样列给用户。 */
      readonly problems?: readonly string[]
      /** 【保留的定制 · 029】站点技能校验的稳定业务码（与作者出口同一份契约）。 */
      readonly code?: string
    }
  | undefined {
  if (error instanceof AssetTransitionError) {
    switch (error.code) {
      case "asset_not_found":
        return { status: NOT_FOUND, message: error.message }
      case "actor_not_allowed":
        return { status: FORBIDDEN, message: error.message }
      case "reason_required":
        return { status: BAD_REQUEST, message: error.message, field: "reason" }
      case "unknown_action":
      case "unsupported_asset_type":
      case "visibility_not_applicable":
        return { status: BAD_REQUEST, message: error.message }
      case "invalid_source":
      case "concurrent_transition":
      case "source_directory_required":
      // 【保留的定制 · 同步上游时不要丢】提交审核只认草稿副本（2026-11-01 设计 §4.5）。
      case "draft_content_missing":
      case "personal_asset_not_shared":
      case "department_missing":
      // 【保留的定制 · 同步上游时不要丢】版本迭代（2026-11-01）：`publish_iteration` 的前置
      // 判据（作者还没提交 / pending 被 abort 删了）。缺这条 case 会落到下面的 `undefined`
      // ⇒ 出口 `Effect.die` ⇒ 500 且不落审计（Task 3 复审挂账）。
      case "iteration_not_submitted":
      // 【保留的定制 · 同步上游时不要丢】MCP 发布闸门（2026-11-02 设计 §5.4）：
      // 试连失败 / 连接规格缺失都是「发布前提不成立」，不是内部故障。
      case "mcp_probe_failed":
      case "mcp_connection_missing":
        return { status: CONFLICT, message: error.message }
      // 【保留的定制 · 016】入库包识别卡校验未过（M10）：发布前提不成立，409 ＋ 逐条问题项。
      case "ingest_gate_failed":
        return { status: CONFLICT, message: error.message, problems: error.problems ?? [] }
      // 【保留的定制 · 029】站点技能校验闸（FR-003 / FR-004 / FR-005）：
      // 内容非法 / 超限 / 校验闸缺失 / 迭代改 id 是输入问题（400）；活跃 site_id 冲突 409。
      case "site_skill_invalid":
      case "site_id_immutable":
        return { status: BAD_REQUEST, message: error.message, code: error.code }
      case "site_id_conflict":
        return { status: CONFLICT, message: error.message, code: error.code }
      default: {
        // 编译期闸门（与作者出口 `assets.ts` 的 `失败()` 同款）：`TransitionErrorCode` 新增了
        // 码却没在上面归类 ⇒ `error.code` 不是 `never` ⇒ typecheck 红。没有这道闸，漏映射的码
        // 会落到下面的 `undefined` ⇒ 出口 `Effect.die` ⇒ 500 且不落审计（`iteration_not_submitted`
        // 就是这么欠下的）。运行期走不到这里。
        const 未覆盖: never = error.code
        throw new Error(`未映射的流转错误码：${String(未覆盖)}`)
      }
    }
  }
  if (error instanceof MissingSourceDirectoryError) return { status: CONFLICT, message: error.message }
  // 需求 3b：「指定人员」发布挑了不存在 / 不是组的 id。这是发布前提不成立，不是内部故障。
  if (error instanceof UnknownAuthorizationGroupError) return { status: CONFLICT, message: error.message }
  // 批次 3：按人授权挑了不存在的用户。`assertUserExists()`（authorization.ts）抛的是**裸 Error**
  // （它没有专门的错误类，这里也不改 asset-service 的公共错误类型），消息前缀是唯一可用的判别式。
  // 不接住就会落到下面的 `undefined` ⇒ `Effect.die` ⇒ 500 且不落审计——与「组不存在」是同一类
  // 发布前提，必须同一个状态码。
  if (error instanceof Error && error.message.startsWith("用户不存在：")) {
    return { status: CONFLICT, message: error.message }
  }
  return undefined
}

/** 领域错误 → 状态码；承认得出的 4xx 都留一行 failed/denied（403 记 denied），认不出的继续炸（500）。 */
function 翻译(
  error: unknown,
  deps: Deps,
  userId: string,
  base: 审计基底,
  extra?: Record<string, unknown>,
) {
  const mapped = 映射错误(error)
  if (mapped) {
    return 失败(deps, userId, base, mapped.status, mapped.message, mapped.field, extra, mapped.problems, mapped.code)
  }
  return Effect.die(error)
}
