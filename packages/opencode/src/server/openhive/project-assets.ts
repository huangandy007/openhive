export * as OpenhiveProjectAssets from "./project-assets"

/**
 * 项目级 skill 启用（2026-10-27，用户裁定）。
 *
 * ## 它补的是哪一段
 *
 * 「发布」把 skill 复制进共享卷，但内核从不读共享卷（`skill/index.ts` 的扫描根只有
 * 项目 `.opencode`、全局配置目录、`.claude/skills`、`.agents/skills`）⇒ 发布 ≠ 能用。
 * 本模块把「启用」落成两件事：**库里的关系行** ＋ **项目目录里的一条链接**。
 *
 * ## 顺序：先写库、再改链接、最后丢缓存
 *
 * 库是事实、目录是投影。反过来（先链接后写库）一旦写库失败，就留下一条对不上的链接，
 * 而没有任何记录说它该存在。今天这个顺序的残余是「库有、链接没建」（磁盘故障），
 * 由下一次 `GET` 的对账（`reconcileSkillLinks`）自动补上。
 *
 * ## 丢缓存：`InstanceStore.disposeDirectory`
 *
 * 内核的 skill 清单是 `InstanceState` 按**目录**缓存一次（`skill/index.ts:259-266`）。
 * 不丢缓存，这次启用在本进程内**永远**不生效——用户会看到「点了启用、问了还是不会用」。
 * 丢缓存后下一次请求重建实例、重扫目录 ⇒ **下一条消息生效**。
 *
 * ⚠️ **「立即生效」只对操作者自己的沙箱成立**（R8）：启停改的是操作者自己那份项目目录；
 * 其他成员要「自己的 GET 对账」**且**「自己的实例重建」两件事都发生，才看得见 / 看不见。
 * 不做成员广播——那会打断别人正在跑的会话，需要单独的产品决策。
 *
 * ⚠️ 丢缓存会打断在跑实例：正在生成的会话会经历一次实例重建（表现为前端收到
 * `server.instance.disposed` 后重拉该目录的状态）。所以它只落在**目录真的变了**的时候：
 * 显式启停各一次，以及 `GET` 对账里 `created/removed > 0` 的那次（需求 5a：自动送达
 * 第一次建链接、关掉开关摘链接）。**不要**改成「每次 GET 都丢」——那会打断别人正在跑的会话。
 *
 * ## 自动送达（需求 5a，2026-10-27 用户裁定）
 *
 * 审核通过的 skill **不用点启用**：读者打开自己的项目时，`对账并读()` 把他读得到的
 * 已发布 skill 一并链进沙箱。规则细节在 `auto-delivery.ts`（候选集）与这里的三句话：
 *
 * - 预算是 `ENABLEMENT_LIMIT` **减去**该项目已手动启用的条数——手动装满就不再自动送；
 * - 自动送达**不写启用行**：它不是「替用户点了启用」，关掉开关时靠目录对账还原；
 * - 关掉后立刻摘链接（`对账并读()` 重算 `desired` 时不再含自动候选并丢缓存）。
 *
 * `global` 档不在候选集：它走内核配置的 `skills.paths`（`/assets/global/skills`），
 * 一份配置全单位生效，不吃个人预算。
 *
 * ## 谁能启用
 *
 * 项目**成员**（owner 或 member）都能启用/停用（本计划 R2）：启用是干活不是治理。
 * 判定只有一份（`#002-06`）：`./project-actor` 的 `成员角色()`——先问 PG `auth.project_member`
 * （`rolesOf`），只对**PG 完全不认识**的老项目再问「调用者自己库里有没有 `project_ext` 行」
 * （2026-10-28 修：多租户改造前建的项目只在每用户 SQLite 里，只问 PG 会把用户自己的项目
 * 判成「不是该项目成员」，真栈实测 13 条清单里 11 条如此；2026-10-29 备份出口也改用同一份）。
 *
 * ## 能启用哪一份
 *
 * 必须**同时**满足：`type='skill'`、`status='published'`、当前读者 `canReadAsset()` 放行
 * ⇒ 否则 409 / 403。前者是没有可链接的落点（草稿停在作者沙箱，`publishDirectory` 直接拒），
 * 后者是「不能看的东西不能装」。
 *
 * 个人空间的资产**也**不可启用：它的文件留在作者沙箱，没有共享发布目录
 * （`publishDirectory` 对 personal 直接抛 `PersonalAssetDirectoryError`）。拦截必须发生在
 * 调 `skillLinkTarget` 之前，否则出口以 500 收场；对账与同名比对两处也各跳过一份
 * （历史遗留行 / 直接写库的兜底）。
 */

import { assetById } from "@opencode-ai/asset-service/asset"
import {
  autoDeliverableAssets,
  autoDeliveryOf,
  setAutoDelivery,
} from "@opencode-ai/asset-service/auto-delivery"
import { canReadAsset } from "@opencode-ai/asset-service/authorization"
import type { AssetStatus } from "@opencode-ai/asset-service/metadata"
import {
  disableAsset,
  enabledAssetIds,
  enableAsset,
  enablementOf,
  ENABLEMENT_LIMIT,
} from "@opencode-ai/asset-service/enablement"
import { 读入库包id, 校验入库包 } from "@opencode-ai/asset-service/ingest-gate"
import {
  linkSkill,
  reconcileSkillLinks,
  skillLinkTarget,
  unlinkSkill,
} from "@opencode-ai/asset-service/project-skill-link"
import { SHARED_STATUSES } from "@opencode-ai/asset-service/readable-sql"
import { assetsRoot } from "@opencode-ai/asset-service/storage"
import { grantsFor } from "@opencode-ai/auth/rbac"
import { projectDirectory } from "@opencode-ai/auth/workspace"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { readSkillUse, recordSkillUse } from "@opencode-ai/auth/skill-use"
import { Database } from "@opencode-ai/core/database/database"
import { User } from "@opencode-ai/core/user"
import { InstanceStore } from "@/project/instance-store"
import { ConfigMarkdown } from "@/config/markdown"
import { AnchorWorkspace } from "@/server/routes/instance/httpapi/middleware/anchor-workspace"
import { Skill } from "@/skill"
import { sql } from "drizzle-orm"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { readdir, stat } from "node:fs/promises"
import nodePath, { join } from "node:path"
import { 记治理 } from "./audit"
import { 属性归属们, 属性键们 } from "./case-attribute-registry"
import { disposeInstanceDirectory } from "./instance-cache"
import { OpenhivePg } from "./pg"
import { 成员角色 as 成员角色共享, 项目属主 } from "./project-actor"

export const PREFIX = "/openhive/project/assets"

export const PATH = {
  state: PREFIX,
  enable: `${PREFIX}/enable`,
  disable: `${PREFIX}/disable`,
  /** 需求 5a：自动送达开关（按「人 × 项目」记）。 */
  autoDelivery: `${PREFIX}/auto-delivery`,
  /** 021：右栏技能快捷按钮的一次使用（点击 / 拖拽插入）。 */
  skillUse: `${PREFIX}/skill-use`,
} as const

/**
 * 内核视角的一条技能。
 *
 * **不含 `content`**：`Skill.Info.content` 是 SKILL.md 全文，进 HTTP 回包既浪费又是泄露面。
 *
 * `assetId` = `location` 倒数第二段目录名，本项目自带的技能同样有（就是它的目录名）；
 * `assetName` 来自库里的标题表。**「在不在库里」只认 `assetStatus` 有没有这个键**——
 * `assetId` 既有条目也有，`enabled` 又漏掉草稿（2026-11-01，见下）。
 */
export interface 内核技能 {
  readonly name: string
  readonly description?: string
  readonly location: string
  readonly assetId?: string
  readonly assetName?: string
  /**
   * 库里那一行的状态（2026-11-01）。**有没有这个键才是「在不在库里」的权威判据**——
   * `assetId` 自带条目也有（它就是目录名），`enabled` 又漏掉草稿（草稿链进项目时不写启用行）。
   * 查不到 = 未入库。
   */
  readonly assetStatus?: AssetStatus
  /**
   * 只有库里那行存在时才有；「是不是我的」靠它判，不靠名字。
   *
   * 全链已贯通到前端合并层（`capability-source.ts` 的 `ownerId`），但**本期前端不消费**：
   * `currentUser` 只有 `policeId`，与 `owner_id` 不可比。留给 009「我的创作」，不要在这里
   * 或前端擅自把它与警号当同一套标识。
   */
  readonly assetOwnerId?: string
  /**
   * 最近一次业务驳回的理由（设计 §4.7）。只读通知表，不加列。
   * 缺行 = 没被驳回过，**不要编理由**。
   */
  readonly assetRejectReason?: string
  /**
   * 技能目录相对项目目录的路径（Task 6.5），一律正斜杠；技能目录就是项目根时是 `"."`。
   *
   * 只能由服务端算：沙箱根在服务端 env（`workspaceRoot`）里，前端拿不到；让它从绝对
   * `location` 反推，就等于把落盘布局泄露给浏览器，换落盘根时还会错（`#010-04`）。
   * 缺席 = 算不出来，**不猜**。
   */
  readonly skillPath?: string
}

/**
 * 「已启用、却被一份同名技能盖掉了」的报备（2026-10-28）。
 *
 * 第二态（库里有、内核没看见）有两种成因，面板要说清是哪一种：
 * - **链接丢了 / 没建**（文件系统事实）；
 * - **同名去重**：链接完好，但内核按 frontmatter name 去重时留了另一份（`Skill.TIER`）。
 *
 * 只报第一种会把第二种说成「项目里的快捷方式可能丢了」，劝用户在假故障上停用（实测现场）。
 * `location` 是**赢家**的 SKILL.md 落点——真栈里是项目外的同名副本（经 `skills.paths`），
 * 也可能是项目内用户自己写的同名副本。
 */
export interface 被覆盖技能 {
  readonly assetId: string
  readonly name: string
  readonly location: string
}

interface 状态基 {
  readonly enabled: readonly string[]
  readonly enabledCount: number
  readonly limit: number
}

/**
 * 把内核清单并进返回体。
 *
 * `内核 === undefined` ⇒ **整个 `skills` 键缺席**，不是空数组。空数组会被前端读成
 * 「内核一条都没看见」⇒ 把每条技能都标成「没生效」，而事实只是「这次没读到」（`#002-02`）。
 *
 * `被覆盖` 同样只在**读到了内核**时才有意义（没读到就无从判断谁盖了谁）⇒ 不传就缺席；
 * 空数组也不写，让「正常加载」与「被盖了」在回包形状上就分开。
 */
export function 带内核清单<T extends 状态基>(
  base: T,
  内核: readonly 内核技能[] | undefined,
  被覆盖?: readonly 被覆盖技能[],
): T & { skills?: readonly 内核技能[]; shadowed?: readonly 被覆盖技能[] } {
  if (内核 === undefined) return base
  if (被覆盖 === undefined || 被覆盖.length === 0) return { ...base, skills: 内核 }
  return { ...base, skills: 内核, shadowed: 被覆盖 }
}

const BOARD = "asset-governance"

interface Deps {
  readonly pg: OpenhivePg.Interface["pg"]
  /**
   * 每用户 SQLite（**调用者自己那份**）。只用来答一个问题：老项目的 `project_ext` 行在不在
   * （见 `成员角色()` 的第二道来源）。与 `project.ts` 同一个取法：层构造期取、请求期用，
   * 按 fiber 身份路由到本人的库。
   */
  readonly database: Database.Interface
  readonly root: string
  readonly store: Option.Option<InstanceStore.Interface>
  /**
   * 内核技能服务：**必须在层构造期取**，不能等到请求期再 `yield* Skill.Service`。
   *
   * `InstanceStore.provide()` 只往作用域里补 `InstanceRef`，**不补**实例服务：请求期的
   * environment 里没有 `Skill.Service`（实测 `Service not found: @opencode/Skill`），
   * 于是 `读内核清单` 每次都被 catch 折成「不知道」⇒ `skills` 键永远缺席、面板永远
   * 说「暂时读不到」。这与上游 handler 的写法一致（服务在层构造期捕获，请求体只跑副作用）。
   */
  readonly skill: Option.Option<Skill.Interface>
}

/**
 * 一次「完整启用」需要的依赖（2026-11-19，016 review R2）。
 *
 * 比 `Deps` 窄：`完整启用` 不读每用户 SQLite、也不碰内核技能服务，只有它要的三样。
 * 上传链（`file.ts`）拿得到 `pg` / `root`，拿不到 `InstanceStore`，按这个形状才接得上。
 */
export type 启用依赖 = Pick<Deps, "pg" | "root" | "store">

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const openhivePg = yield* OpenhivePg.Service
    const config = yield* AnchorWorkspace.Config
    // 测试里可能没有内核实例层（只挂路由的子集）：缺席时丢弃缓存这一步跳过并告警，不静默
    // 假装做了（`#002-02`）。
    const store = yield* Effect.serviceOption(InstanceStore.Service)
    // 同上：只挂路由子集的测试可能没有内核层；缺席时 `skills` 键整份缺席（「不知道」）。
    const skill = yield* Effect.serviceOption(Skill.Service)
    const database = yield* Database.Service
    const deps: Deps = { pg: openhivePg.pg, root: config.root, store, skill, database }

    yield* router.add("GET", PATH.state, (request) => handleState(request, deps))
    yield* router.add("POST", PATH.enable, (request) => handleToggle(request, deps, "enable"))
    yield* router.add("POST", PATH.disable, (request) => handleToggle(request, deps, "disable"))
    yield* router.add("POST", PATH.autoDelivery, (request) => handleAutoDelivery(request, deps))
    yield* router.add("POST", PATH.skillUse, (request) => handleSkillUse(request, deps))
  }),
)

function ok(value: unknown) {
  return HttpServerResponse.jsonUnsafe(value, { status: 200 })
}

function fail(status: number, error: string, code?: string, problems?: readonly string[]) {
  // 【保留的定制 · 016】识别卡校验失败带逐条 `problems`（`ingest_gate_failed`）。
  const 体: Record<string, unknown> = { error }
  if (code !== undefined) 体.code = code
  if (problems !== undefined) 体.problems = problems
  return HttpServerResponse.jsonUnsafe(体, { status })
}

const 身份 = Effect.serviceOption(User.Service)

/**
 * 这个人在这个项目里是什么角色；`undefined` = 不是成员（含项目不存在）。
 *
 * 判据**只有一份**，住在 `./project-actor`（`LEARNINGS #002-06` / `#010-06`）：2026-10-29
 * 备份出口也要用同一条「老项目回落」，于是从本文件搬了出去，两边各 import 一次。
 * 两道来源的取舍与「PG 认识的项目一字不放宽」那条规则，见该文件头。
 */
const 成员角色 = (deps: Deps, userId: string, projectId: string) =>
  成员角色共享({ pg: deps.pg(), database: deps.database }, userId, projectId)

function 是合法段(value: unknown): value is string {
  return typeof value === "string" && value !== "" && User.isSafePathSegment(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 体不是 JSON / 不是对象 ⇒ `undefined`（客户端的事，不是服务端故障；同 `member.ts` 的 `bodyOf`）。 */
function 读体(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.match({ onFailure: () => undefined, onSuccess: (value: unknown) => (isRecord(value) ? value : undefined) }),
  )
}

function 项目目录(deps: 启用依赖, userId: string, projectId: string): string {
  return projectDirectory(deps.root, userId, projectId)
}

/** 丢掉该项目的实例缓存：让下一次请求重扫 skill 目录（见文件头「丢缓存」）。 */
function 丢缓存(deps: 启用依赖, directory: string) {
  return disposeInstanceDirectory(deps.store, directory, "实例层缺席，跳过缓存丢弃；启用在重启前不生效")
}

/** 内核扫技能的两个根（`skill/index.ts` 的 `OPENCODE_SKILL_PATTERN`：`{skill,skills}` 下的 SKILL.md）。 */
const 技能根 = ["skill", "skills"] as const

/**
 * 项目技能目录的签名（2026-11-01）：判断「目录变没变」的唯一判据。
 *
 * 只认内核真正会扫的东西：两个根下的**条目名**，加每个条目的 `SKILL.md`（跟随链接）的
 * `mtime + size`。所以三类变化会改签名：新增/删除条目、改 SKILL.md 的内容；
 * 而往技能目录里塞素材（`assets/theme.css`）**不会**——那不是「技能变了」，不该触发重扫。
 *
 * 目录不存在 ⇒ 记 `-`，与「空目录」区分开（`readdir` 成功但没条目 ⇒ 空串）。
 */
export async function 技能目录签名(目录: string): Promise<string> {
  const 段: string[] = []
  for (const 根名 of 技能根) {
    const 根 = join(目录, ".opencode", 根名)
    let 条目: string[]
    try {
      条目 = (await readdir(根)).toSorted()
    } catch {
      段.push(`${根名}:-`)
      continue
    }
    const 行: string[] = []
    for (const 名字 of 条目) {
      let 指纹 = "-"
      try {
        const info = await stat(join(根, 名字, "SKILL.md"))
        指纹 = `${info.mtimeMs}:${info.size}`
      } catch {
        // 没有 SKILL.md（或读不到）：它是不是目录由条目名本身的变化体现，这里不编造。
      }
      行.push(`${名字}|${指纹}`)
    }
    段.push(`${根名}=${行.join(",")}`)
  }
  return 段.join(";")
}

/**
 * 按项目目录记住「上次重扫时的签名」。**进程内**即可：重启后第一次 GET 必然重扫一次，
 * 那一份带出来的就是新的事实，不必持久化。
 */
const 上次技能签名 = new Map<string, string>()

/**
 * 技能目录变了 ⇒ 只重扫技能清单（2026-11-01）。
 *
 * 为什么不用 `丢缓存`：那条路是 `InstanceStore.disposeDirectory`，连带 MCP / LSP / 在跑实例
 * 一起重建。启停那种「用户明确按了一下」的动作付得起，**每次打开面板**付不起。
 * `Skill.reload()` 只丢技能快照，代价是一次目录扫描 + SKILL.md 解析。
 *
 * ⚠️ **先重扫成功、再记签名**：反过来的话，一次失败就会让签名永久停在「已是最新」，
 * 之后再也不重试（用户看到的是「一直不生效」却没有任何痕迹）。
 *
 * 失败只告警、不影响 GET：本次按旧快照返回，下一次 GET 签名仍不等 ⇒ 会再试一次。
 */
function 刷新内核技能快照(deps: Deps, 目录: string) {
  const store = deps.store
  const skill = deps.skill
  // 读不到内核（只挂路由子集的测试）⇒ 无从刷新，也不谎称刷了。
  if (Option.isNone(store) || Option.isNone(skill)) return Effect.void
  return Effect.promise(() => 技能目录签名(目录)).pipe(
    Effect.flatMap((签名) => {
      if (上次技能签名.get(目录) === 签名) return Effect.void
      return store.value
        .provide({ directory: 目录 }, skill.value.reload())
        .pipe(Effect.tap(() => Effect.sync(() => 上次技能签名.set(目录, 签名))))
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("技能目录变化后重扫失败，本次按旧快照返回", { 目录, cause }).pipe(Effect.asVoid),
    ),
  )
}

/** 从内核技能的 location 里取最后一级目录名（= assetId，或用户自己的目录名）。 */
function 目录名(location: string): string | undefined {
  const 段 = location.split(/[\\/]/).filter((s) => s.length > 0)
  // 期望形态：<沙箱>/.opencode/(skill|skills)/<名>/SKILL.md —— 取倒数第二段。
  if (段.length < 2) return undefined
  return 段[段.length - 2]
}

/**
 * 技能目录相对项目目录的路径（Task 6.5）。只喂给「一键入库」的 `POST /openhive/assets/draft`。
 *
 * - 一律正斜杠：win32 的 `relative()` 会给 `\`，前端拿去拼请求就成了转义；
 * - 空串 ⇒ `"."`：`location` 就是 `<项目目录>/SKILL.md` 时，技能目录确实是项目根。
 *   有没有 SKILL.md、能不能入库由调用方判，这一层不拒也不猜。
 *
 * ⚠️ **两个入参先统一成 `/` 再算**（2026-11-01 修复轮 1）：`属于项目()` 会把 `\` 归一后放行，
 * 但 POSIX 的 `relative` / `dirname` 不认 `\`。入参形态不一致时（一边正斜杠、一边反斜杠），
 * 整串反斜杠会被当成一个文件名：
 *
 * - 一边反斜杠 ⇒ `skillPath` 算成 `..` / 带盘符的路径（实测 `../../../..`、`../D:/s/1/p/...`）；
 * - 两边都反斜杠 ⇒ 实测 `".."`（**不是** `"."` 整项目）。
 *
 * 这两种形态递到「一键入库」都会被 `resolveSourceDirectory()` 拒掉（`..` 与绝对路径一律
 * `source_outside_workspace` ⇒ draft 端点回 **403**），不会静默把整个项目入库。真实 POSIX
 * 内核不会回反斜杠，所以生产今天不可触发——这里是**契约硬化**，不是线上缺陷。
 *
 * 契约是「全部转成 `/` 分隔」，归一必须发生在算之前，不能只归一输出。
 *
 * 第三参 `实现` **只为让 POSIX 语义在本机（win32）可测**，生产不传：默认 `node:path`
 * 跟随平台，行为与传入前一致。
 */
export function 技能相对路径(
  目录: string,
  location: string,
  实现: Pick<typeof nodePath, "relative" | "dirname"> = nodePath,
): string {
  const 正 = (s: string) => s.replace(/\\/g, "/")
  const 相对 = 实现.relative(正(目录), 实现.dirname(正(location))).replace(/\\/g, "/")
  return 相对 === "" ? "." : 相对
}

/** `location` 是否落在本项目沙箱内。全局 / 内置技能一律落在外面，不该进「本项目自带」。 */
export function 属于项目(location: string, 目录: string): boolean {
  // 前缀比较只在 **win32** 忽略大小写：`项目目录()` 与内核 `location` 虽同源，win32 盘符
  // 大小写（`D:\` vs `d:\`）或 env 拼出的根可能不同形；不忽略就会把整个清单筛空 ⇒
  // 前端把每条已启用技能都误标成「没生效」。
  //
  // POSIX 下路径**大小写敏感**：在那边也折小写，会把 `/w/u/P` 与 `/w/u/p`（两个真目录）
  // 当成同一个根，把别人项目里的技能并进「本项目自带」（终审 M1）。
  //
  // ⚠️ 大小写**按平台判定**，不是按文件系统：macOS 默认 APFS 大小写不敏感但 `process.platform`
  // 是 `darwin`，在那里不折小写同样能匹配（同一路径的两种写法本来就指向同一个 inode）。
  // 反过来的坑在这儿：**若将来给 `location` 加 `realpath` 之类的归一化**，在「大小写不敏感但
  // 非 win32」的文件系统上，内核给回的盘符/目录大小写可能与 `项目目录()` 拼出来的不同形 ⇒
  // 前缀比较静默失败、整片清单被筛空（面板把每条已启用技能都标成「没生效」，正是 #002-02 里
  // 「不知道 ≠ 没有」最坏的那种误报）。真要做，归一化必须**同时**处理大小写，别再各改各的。
  const 规整 = (s: string) => {
    const 正斜杠 = s.replace(/\\/g, "/").replace(/\/+$/, "")
    return process.platform === "win32" ? 正斜杠.toLowerCase() : 正斜杠
  }
  const 根 = 规整(目录)
  const 文 = 规整(location)
  // 带分隔符比较：`/w/u/p` 不能吞下 `/w/u/p2/...`。
  return 文 === 根 || 文.startsWith(根 + "/")
}

/**
 * 把内核返回的技能列表筛成「本项目内的」，并映射成回包形状。
 *
 * `功能描述` 是库里 `auth.asset.summary` 的表（2026-10-31）：**非空白时优先于** SKILL.md 的
 * `description`。悬停浮层给中文同事看，SKILL.md 多半是英文原文；作者填了功能描述就用作者的，
 * 没填才回落。空白串按「没填」处理——只填空格不该把英文顶掉又显示成一片空白。
 */
export function 映射内核清单(
  列表: readonly { name: string; description?: string; location: string }[],
  目录: string,
  标题: ReadonlyMap<string, string>,
  功能描述: ReadonlyMap<string, string>,
): 内核技能[] {
  return 列表
    .filter((info) => 属于项目(info.location, 目录))
    .map((info) => {
      // 查表用原样的目录名（大小写敏感）：assetId 是库里的真实 id。
      const id = 目录名(info.location)
      const 名 = id === undefined ? undefined : 标题.get(id)
      const 描述 = id === undefined ? undefined : 功能描述.get(id)
      const 最终描述 = 描述 !== undefined && 描述.trim() !== "" ? 描述 : info.description
      return {
        name: info.name,
        ...(最终描述 === undefined ? {} : { description: 最终描述 }),
        location: info.location,
        ...(id === undefined ? {} : { assetId: id }),
        ...(名 === undefined ? {} : { assetName: 名 }),
        // 项目内技能的相对目录一定能算（`属于项目()` 已保证它落在 `目录` 下）。
        skillPath: 技能相对路径(目录, info.location),
      }
    })
}

/**
 * 给内核清单补「它在不在库里」的权威信号（2026-11-01，设计 §4.1）。
 *
 * 一次批量查：内核看得见的技能可能几十条，逐条查会变成 N 次往返。
 * **不回落、不猜测**：查不到就是查不到，前端据此显示「未入库」。
 */
export async function 补资产状态(
  db: { execute(query: ReturnType<typeof sql>): PromiseLike<unknown> },
  列表: readonly 内核技能[],
  读者: string,
): Promise<内核技能[]> {
  const ids = [...new Set(列表.flatMap((条) => (条.assetId === undefined ? [] : [条.assetId])))]
  if (ids.length === 0) return [...列表]
  const 占位 = sql.join(ids.map((id) => sql`${id}`), sql`, `)

  const rows = rowsOf(await db.execute(sql`
    select id, status, owner_id from auth.asset where id in (${占位})
  `))
  const 表 = new Map(
    rows.map((row) => [
      String(row["id"]),
      // 断言安全：`auth.asset.status` 有 `asset_status_check`（`0009_asset.sql:44-46`），
      // 库里的值只可能是 `ASSET_STATUSES` 这 7 个，绕不过去。
      { status: String(row["status"]) as AssetStatus, ownerId: String(row["owner_id"]) },
    ]),
  )

  // 驳回理由（设计 §4.7）：同一个批量里再查一次通知表。按 created_at 倒序，
  // JS 里取每个 asset 的第一条——不用 PG 的 `distinct on`，PGlite 上也一样跑。
  //
  // `created_at` 只到**秒**，同秒两条驳回没有先后。补一个稳定次级键（`id desc`）让顺序
  // 不再随数据库返回顺序漂：同秒内的取舍仍是任意的（不是「谁更晚」），但同一份数据每次
  // 读到的是同一条。不为此加列（设计 §4.7：不加列）。
  const 通知行 = rowsOf(await db.execute(sql`
    select asset_id, body from auth.asset_notification
    where action = 'reject_business' and recipient_id = ${读者} and asset_id in (${占位})
    order by created_at desc, id desc
  `))
  const 最近驳回 = new Map<string, string>()
  for (const row of 通知行) {
    const id = String(row["asset_id"])
    if (!最近驳回.has(id)) 最近驳回.set(id, String(row["body"]))
  }

  return 列表.map((条) => {
    const 行 = 条.assetId === undefined ? undefined : 表.get(条.assetId)
    if (行 === undefined) return 条
    const 理由 = 最近驳回.get(条.assetId!)
    return {
      ...条,
      assetStatus: 行.status,
      assetOwnerId: 行.ownerId,
      ...(理由 === undefined ? {} : { assetRejectReason: 理由 }),
    }
  })
}

/**
 * 在算好的项目目录上读内核技能清单（`Skill.Service.available()`）。
 *
 * `store` / `skill` 缺席（只挂路由子集的测试）⇒ 返回 `undefined`：**不知道**，不谎报为空。
 * 读失败同理——告警并返回 `undefined`，让前端说「暂时读不到」，而不是把每条技能标成没生效。
 *
 * ⚠️ `skill` 是层构造期捕获的（见 `Deps.skill`）：请求期取不到它。
 *
 * ⚠️ 必须在对账**之后**调（见 `对账并读` 末尾）。反过来的话，新成员第一次进项目时
 * 沙箱里还没有链接，全部技能都会被误报成「没生效」。
 */
function 读内核清单(
  deps: Deps,
  directory: string,
  标题: ReadonlyMap<string, string>,
  功能描述: ReadonlyMap<string, string>,
) {
  const store = deps.store
  const skill = deps.skill
  if (Option.isNone(store) || Option.isNone(skill))
    return Effect.succeed<{ 项目内: 内核技能[]; 全量: { name: string; location: string }[] } | undefined>(undefined)
  return store.value
    .provide({ directory }, skill.value.available())
    .pipe(
      // `全量` 是**未过滤**的清单：判「谁盖了谁」必须看得到项目外的赢家——`属于项目()` 一过就把
      // 它滤掉了，而它恰恰是解释损失的那一条（2026-10-28 现场：赢家经 `skills.paths` 落在项目外）。
      Effect.map((list) => ({
        项目内: 映射内核清单(list, directory, 标题, 功能描述),
        全量: list.map((info) => ({ name: info.name, location: info.location })),
      })),
      Effect.catchCause((cause) =>
        Effect.logWarning("读内核技能清单失败，本次不回报（不谎报为空）", { directory, cause }).pipe(
          Effect.as<{ 项目内: 内核技能[]; 全量: { name: string; location: string }[] } | undefined>(undefined),
        ),
      ),
    )
}

/**
 * 找出「链接在、启用行也在，但内核清单里没有它」的资产，并把**赢家**是谁说出来。
 *
 * 判据（三条同时成立才算被覆盖）：
 * ① 它在 `desired` 里（链接确实要建、且建了）；
 * ② 内核清单里没有它的 `assetId`（去重后那份没赢）；
 * ③ 全量清单里有一条**同名**、但 `location` 的目录名不是它（即赢家另有其人）。
 *
 * 只有 ①② 才是「链接丢了 —— 这次真的没建/建了没被扫到」；③ 缺位时**不报** shadowed，
 * 让面板继续按原来的「快捷方式可能丢了」说——宁可说旧话，也不编一个赢家（`#002-02`）。
 */
function 找被覆盖(
  内核: { 项目内: readonly 内核技能[]; 全量: readonly { name: string; location: string }[] },
  desired: ReadonlyMap<string, string>,
  目录: string,
) {
  const 已加载 = new Set(内核.项目内.flatMap((skill) => (skill.assetId === undefined ? [] : [skill.assetId])))
  const 缺 = Array.from(desired.keys()).filter((assetId) => !已加载.has(assetId))
  if (缺.length === 0) return Effect.succeed<被覆盖技能[]>([])
  return Effect.forEach(
    缺,
    (assetId) =>
      读名字(desired.get(assetId)!).pipe(
        Effect.map((name): 被覆盖技能 | undefined => {
          if (name === undefined) return undefined
          const 赢家 = 内核.全量.find((info) => info.name === name && 目录名(info.location) !== assetId)
          if (赢家 === undefined) return undefined
          return { assetId, name, location: 赢家.location }
        }),
      ),
    { discard: false },
  ).pipe(
    Effect.map((list) => list.filter((item): item is 被覆盖技能 => item !== undefined)),
    Effect.catchCause((cause) =>
      Effect.logWarning("判定同名覆盖失败，本次不回报 shadowed", { 目录, cause }).pipe(
        Effect.as<被覆盖技能[]>([]),
      ),
    ),
  )
}

/** 读者部门（`AssetViewer` 要它判部门/个人空间）。 */
function 取部门(deps: 启用依赖, userId: string) {
  return Effect.promise(async (): Promise<string> => {
    const rows = rowsOf(await deps.pg().execute(sql`select dept from auth.user where id = ${userId}`))
    const 部门 = rows[0]?.["dept"]
    return typeof 部门 === "string" ? 部门 : ""
  })
}

/** 发布目录在不在。**只把 ENOENT 当「不在」**：权限 / IO 故障要暴露，不折成「文件缺失」。 */
async function 路径存在(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return false
    throw error
  }
}

/**
 * 读 SKILL.md frontmatter 的 `name`（内核也按它去重）。
 *
 * 读不到（文件缺失 / 解析失败）⇒ `undefined`，并**告警**——没有名字就做不了同名拦截，
 * 那意味着「两个同名 skill 可能同时装进项目」，不该安静地当没这回事（`#002-02`）。
 */
function 读名字(target: string) {
  return Effect.promise(() => ConfigMarkdown.parse(join(target, "SKILL.md"))).pipe(
    Effect.map((md) => {
      const name: unknown = md.data["name"]
      return typeof name === "string" ? name : undefined
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("读不到 SKILL.md 的 name，跳过同名检查", { target, cause }).pipe(Effect.as(undefined)),
    ),
  )
}

/** 已启用集合 + 把目录对账到与库一致。`GET` 也顺手对账：用户换机器 / 目录被清理都靠它自愈。 */
function 对账并读(deps: Deps, userId: string, projectId: string) {
  return Effect.gen(function* () {
    const state = yield* Effect.promise(() => enablementOf(deps.pg(), projectId))
    // 落点＝**项目属主**的沙箱（2026-11-15 用户裁定：共享项目里只有属主能动项目技能，
    // 成员只读）。共享项目的文件住在属主那份目录里，内核也只扫那一份 `.opencode/skill`；
    // 按调用者拼落点有两个后果，都实测过：① 成员启用写进一棵没人扫的树 ⇒ 对谁都不生效；
    // ② 对账第一步就 `mkdir` ⇒ **凭空建出 `{根}/{成员}/{项目}`**，归档时被当数据备份走。
    // `可写` 是**唯一**的授权判据（属主本人才能改），下面三处写盘/写库都挂在它上面。
    const 属主 = yield* Effect.promise(() => 项目属主(deps.pg(), userId, projectId))
    const 可写 = 属主 === userId
    const 目录 = 项目目录(deps, 属主, projectId)
    const 根 = assetsRoot(process.env)
    const 部门 = yield* 取部门(deps, userId)
    // 「启用」是项目级事实（库里的行），「看得见哪些」仍是读者级授权：`enabled` 只回**调用者
    // 读得到**的 id，否则会泄露项目启用了哪些。⚠️ 但**落盘不是读者级的**（2026-11-15 起）：
    // 共享项目的链接全链在**属主**那一份目录里，由属主的对账写（见 `可写`）。
    const viewer = { userId, department: 部门 }
    // R6：授权组（「指定人员」档）的读权**只**来自授权行。不把读者命中的 grant 传进
    // `canReadAsset()`，就会「列表看得见、送达/启用全无」——判据仍只有那一份。
    const grants = yield* Effect.promise(() => grantsFor(deps.pg(), userId))
    const 可见: string[] = []
    /** 内核清单里的中文名来源：与 `可见` 同一批资产，不额外查库。 */
    const 标题 = new Map<string, string>()
    /** 悬停文案来源（2026-10-31）：同上，取自 `auth.asset.summary`。 */
    const 功能描述 = new Map<string, string>()
    let 收回 = 0

    const desired = new Map<string, string>()
    for (const assetId of state.enabled) {
      const asset = yield* Effect.promise(() => assetById(deps.pg(), assetId))
      // 真的**不可送达**的行：资产已删 / 不是 skill / 个人空间（没有共享发布目录）/ 不在
      // 共享状态集。留着它们，计数条会显示 N/20 而卡片一张都点不到，攒到 20 就永久卡死。
      // R7：GET 顺手自愈——先删行、再记审计（`asset.disable` + `reason = "asset_unavailable"`）。
      if (
        asset === undefined ||
        asset.type !== "skill" ||
        asset.visibility === "personal" ||
        !SHARED_STATUSES.has(asset.status)
      ) {
        // 收回是**写项目级事实**：成员只读 ⇒ 不替他改库（连审计都不写）。
        if (!可写) continue
        const 删了 = yield* Effect.promise(() => disableAsset(deps.pg(), { projectId, assetId })).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("收回不可送达的启用行失败，配额待下次自愈", { projectId, assetId, cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        )
        // 删失败不记审计（没有「已收回」这件事可说），更不能把 GET 变成 500。
        if (删了 === undefined) continue
        收回 += 1
        yield* 记治理(deps, userId, {
          board: BOARD,
          action: "asset.disable",
          targetType: "asset",
          targetId: assetId,
          result: "ok",
          detail: { projectId, reason: "asset_unavailable" },
        })
        continue
      }
      // 读者读不到 ⇒ 不链、也不回给前端。只影响 `enabled`，不影响库里的启用事实。
      if (!canReadAsset(viewer, asset, grants)) continue
      // 先记「看得见」再判目录：`enabled` 的语义是**授权**，不是「文件齐不齐」。
      // 发布目录缺失时链接照样建不了（下面 `continue`），但前端仍要能把那份资产标成「已启用」，
      // 否则会出现「已占 1/20 但列表里一份都标不出来」——用户既看不见也点不掉。
      可见.push(assetId)
      标题.set(assetId, asset.name)
      功能描述.set(assetId, asset.summary)
      const target = skillLinkTarget(根, asset)
      if (!(yield* Effect.promise(() => 路径存在(target)))) continue
      desired.set(assetId, target)
    }

    // 收回过行 ⇒ 配额已经变了，重读一次库（服务端权威），别把旧计数回给前端。
    const 最新 = 收回 > 0 ? yield* Effect.promise(() => enablementOf(deps.pg(), projectId)) : state

    // ---- 需求 5a：自动送达（2026-10-27，用户裁定）----
    //
    // 预算 = 20 − 该项目已手动启用的条数（**项目真相**，不是「我看得见几个」）：
    // 手动装满就不再自动送，避免「自动一送就超 20」。
    // 开关按「人 × 项目」记，但共享项目里只有**属主**那一行有意义（成员改不了，见 `handleAutoDelivery`）。
    // 成员的 `auto` 恒空：「自动送达**给我**了什么」的答案是「没有」——他们共用的就是属主那份目录，
    // 那里的链接由属主的对账负责，成员面板通过 `skills` 照样看得见它们。
    const 自动开关 = yield* Effect.promise(() => autoDeliveryOf(deps.pg(), { userId: 属主, projectId }))
    const auto: string[] = []
    if (自动开关.enabled && 可写) {
      const 预算 = ENABLEMENT_LIMIT - 最新.enabledCount
      if (预算 > 0) {
        // 候选集读失败不能把 GET 变成 500：手动那部分状态仍要能读出来。
        const 候选 = yield* Effect.promise(() =>
          autoDeliverableAssets(deps.pg(), viewer, { limit: 预算, exclude: state.enabled }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("自动送达候选集读取失败，本次不送", { projectId, cause }).pipe(Effect.as([])),
          ),
        )
        // 同名只留第一份：内核按 SKILL.md 的 frontmatter name 去重，第二份会被静默丢掉
        // ——那正是「说好了自动送、会话里却少一份」的成因（`#005-47` 的同一类）。
        const 已用名字 = new Set<string>()
        for (const assetId of 可见) {
          const 已链 = desired.get(assetId)
          if (已链 === undefined) continue
          const name = yield* 读名字(已链)
          if (name !== undefined) 已用名字.add(name)
        }
        for (const 候选项 of 候选) {
          const target = skillLinkTarget(根, {
            id: 候选项.id,
            visibility: 候选项.visibility,
            department: 候选项.department,
          })
          // 没有落点（发布目录缺失）⇒ 不送、也不回显：`auto` 的含义是「这次真的会出现」。
          if (!(yield* Effect.promise(() => 路径存在(target)))) continue
          const name = yield* 读名字(target)
          if (name !== undefined && 已用名字.has(name)) continue
          if (name !== undefined) 已用名字.add(name)
          auto.push(候选项.id)
          desired.set(候选项.id, target)
        }
      }
    }

    // 对账失败不能把整个 GET 变成 500：库里的启用状态仍要能读出来，目录留到下次自愈。
    //
    // ⚠️ **成员只读 ⇒ 不对账**，而且这不是省一次 IO：`desired` 是按**调用者**的可见性算的，
    // 拿它去对账属主目录会把「属主读得到、成员读不到」的链接当成多余项**删掉**。
    // 给一个成功的空结果而不是 `undefined`——后者在半分钟后被读成「对账失败」，整个内核清单缺席。
    const 结果 = !可写
      ? { created: 0, removed: 0, skipped: [] as string[] }
      : yield* Effect.promise(() => reconcileSkillLinks(目录, desired, 根)).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("对账失败，目录状态待下次修复", { projectId, 目录, cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        )
    if (结果 !== undefined && 结果.skipped.length > 0) {
      yield* Effect.logWarning("项目目录里有不是链接的 skill 目录，未动", { skipped: 结果.skipped })
    }
    // 目录真的变了才丢缓存：自动送达第一次建链接 / 关掉开关时都靠这一下让内核重扫。
    // 没变就不打断在跑实例——「立即生效」的代价只付在真正改了目录的那一次。
    if (结果 !== undefined && (结果.created > 0 || 结果.removed > 0)) {
      yield* 丢缓存(deps, 目录)
    }
    // 目录还可能被**人**改过（用户在会话里让 AI 往项目里放了一份技能，2026-11-01）：
    // 那条路不经过启停，`丢缓存` 永远不会被触发。这里补一条只重扫技能的路——
    // 签名没变就什么都不做，所以放在每次 GET 上也不打断在跑实例。
    if (结果 !== undefined) yield* 刷新内核技能快照(deps, 目录)
    // `enabled` 只回**当前读者可见**的 id，而 `enabledCount` 保持项目真相（库里的启用条数）。
    // 两者不等是刻意的：配额按项目算，不是按「我看得见几个」算。
    // 顺序是设计的一部分：先对账（上面已做完）再读内核。反了会把「沙箱还没同步」
    // （新成员第一次进项目）误报成「已启用但没生效」。
    //
    // ⚠️ 对账失败（`结果 === undefined`）⇒ 清单传 `undefined`（键缺席），**不读**内核。
    // 此刻目录还是旧状态：读出来的是一份「缺链接」的清单，前端会把每条已启用 skill 画成
    // 「已启用但 AI 没加载到——停用后可在资产中心重新启用」，在一次临时文件系统故障上
    // 引导用户做破坏性操作。读不到就说读不到，让用户点重试。
    const 内核原始 = 结果 === undefined ? undefined : yield* 读内核清单(deps, 目录, 标题, 功能描述)
    // **先补状态，再找人盖人**：否则 `被覆盖` 用的是没补过的清单。
    //
    // 补状态失败 ⇒ 与「内核清单读不到」走**同一条路**：整个 `内核` 置 `undefined`，
    // `skills` 键缺席，面板说「暂时读不到」。
    // ⚠️ 不许吞成「原样返回列表」：没有 `assetStatus` 键在前端就是「未入库」，会把库里的
    // 已发布资产画成未入库、还可能被重复入库（`#002-02` 最坏的那种误报）。
    const 项目内 =
      内核原始 === undefined
        ? undefined
        : yield* Effect.promise(() =>
            // `userId` = 本端点已经解出来的登录用户（它本来就要用来读启用状态，别再取第二次）。
            补资产状态(deps.pg(), 内核原始.项目内, userId),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("补资产状态失败，本次整个内核清单不回报（不谎报未入库）", {
                projectId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          )
    const 内核 = 内核原始 === undefined || 项目内 === undefined ? undefined : { ...内核原始, 项目内 }
    // 第二态再分一次因：链接在却被同名技能盖掉（`TIER` 去重）≠ 链接丢了。只在读到内核时判。
    const 被覆盖 = 内核 === undefined ? undefined : yield* 找被覆盖(内核, desired, 目录)
    // 两条定制的交叉点：`auto` / `autoDelivery` 来自 5a（自动送达），`带内核清单` 来自
    // 能力面板。两者都长在同一份回包上，所以合成一个 return，谁都不许吞掉另一边。
    // 021：右栏技能快捷按钮的频次。按**人**记、跨项目全局；与 `enabled` 不同，它不需要
    // 项目成员判定之外的任何授权——只影响这个人自己的按钮顺序。
    //
    // ⚠️ 频次只是「排序辅料」，读失败**不许连坐** `skills` / `enabled` / `canManage`：
    // 一张表故障不该让整个能力面板 500。失败时 `usage` 键**缺席**（不是 `{}`）——
    // 「不知道顺序」与「都没用过」是两回事，空统计会把常用技能打回名称序（`#002-02`）。
    const usage = yield* Effect.promise(() => readSkillUse(deps.pg(), userId)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("技能使用频次读取失败，本次不回报 usage（不伪造空统计）", {
          projectId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    )
    // `canManage`：面板据此把启用/停用/自动送达置灰（成员只读）。判据是服务端这一份
    // `可写`，前端不再自己比对成员名单——同一个「谁说了算」不许两处各判一次（`#002-06`）。
    return 带内核清单(
      {
        ...最新,
        enabled: 可见,
        auto,
        autoDelivery: 自动开关.enabled,
        canManage: 可写,
        ...(usage === undefined ? {} : { usage }),
      },
      内核?.项目内,
      被覆盖,
    )
  })
}

function handleState(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return HttpServerResponse.empty({ status: 401 })
    const params = new URL(request.url, "http://localhost").searchParams
    const projectId = params.get("projectId") ?? ""
    if (!是合法段(projectId)) return fail(400, "projectId 非法", "bad_request")
    if ((yield* 成员角色(deps, user.value.id, projectId)) === undefined)
      return fail(403, "不是该项目成员", "forbidden")
    return ok(yield* 对账并读(deps, user.value.id, projectId))
  })
}

/**
 * 需求 5a：自动送达开关（按「人 × 项目」记）。
 *
 * 关掉之后**立刻摘链接**：`对账并读()` 重算 `desired` 时不再包含自动候选，
 * `reconcileSkillLinks()` 会把上次的链接摘掉并丢缓存。打开则反过来。
 */
function handleAutoDelivery(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return HttpServerResponse.empty({ status: 401 })
    const userId = user.value.id

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const projectId = body["projectId"]
    const enabled = body["enabled"]
    if (!是合法段(projectId)) return fail(400, "projectId 非法", "bad_request")
    if (typeof enabled !== "boolean") return fail(400, "enabled 必须是布尔", "bad_request")

    if ((yield* 成员角色(deps, userId, projectId)) === undefined)
      return fail(403, "不是该项目成员", "forbidden")
    // 自动送达也是**往项目目录里写链接**，同一份权力（2026-11-15 裁定）。开关按属主那一行记
    // （`对账并读` 里已经这么读了），成员没有自己那一行可关。
    if ((yield* Effect.promise(() => 项目属主(deps.pg(), userId, projectId))) !== userId)
      return fail(403, "只有项目属主能改自动送达", "forbidden")

    yield* Effect.promise(() => setAutoDelivery(deps.pg(), { userId, projectId, enabled }))
    const state = yield* 对账并读(deps, userId, projectId)
    yield* 记治理(deps, userId, {
      board: BOARD,
      action: "asset.auto_delivery",
      targetType: "project",
      targetId: projectId,
      result: "ok",
      detail: { enabled },
    })
    return ok(state)
  })
}

/**
 * 021：记一次技能快捷按钮的使用（点击 / 拖拽插入）。
 *
 * 只写 `auth.skill_quick_use`，**不写审计**——它是界面偏好，不是治理动作；也**不碰**
 * `auth.asset.usage_count`——那是「AI 真的执行了」的统计，插入一句提示词不是执行。
 *
 * 只判项目成员：计数只影响这个人自己的按钮顺序，不构成任何授权。技能名不要求当前已启用
 * （拖拽可以把未启用的技能拖进来；顺序只在它被启用后才有意义）。
 */
function handleSkillUse(request: HttpServerRequest.HttpServerRequest, deps: Deps) {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return HttpServerResponse.empty({ status: 401 })
    const userId = user.value.id

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const projectId = body["projectId"]
    const skillName = body["skillName"]
    if (!是合法段(projectId)) return fail(400, "projectId 非法", "bad_request")
    // 空名 / 超长在碰库之前拒绝：技能名是 frontmatter name，不是文档。
    if (typeof skillName !== "string" || skillName.trim() === "")
      return fail(400, "skillName 非法", "bad_request")
    if (skillName.length > 200) return fail(400, "skillName 过长", "bad_request")

    if ((yield* 成员角色(deps, userId, projectId)) === undefined)
      return fail(403, "不是该项目成员", "forbidden")

    yield* Effect.promise(() => recordSkillUse(deps.pg(), { userId, skillName }))
    return ok({ recorded: true })
  })
}

/** 启用内核的失败：形状直接喂给出口的 `fail(status, error, code, problems)`。 */
type 启用内核失败 = {
  readonly ok: false
  readonly status: number
  readonly error: string
  readonly code?: string
  readonly problems?: readonly string[]
}

function 内核失败(status: number, error: string, code?: string, problems?: readonly string[]): 启用内核失败 {
  return {
    ok: false,
    status,
    error,
    ...(code === undefined ? {} : { code }),
    ...(problems === undefined ? {} : { problems }),
  }
}

/**
 * 启用前置内核（2026-11-19 从 `handleToggle` 原样抽出，行为零变化）。
 *
 * 只判「这份资产能不能装进项目」：成员与属主仍在出口判（权限先于一切副作用，`#004-09`），
 * 上限与写库 / 建链接也留在出口。末尾追加 M10 识别卡校验（016）：坏包不进项目，
 * `problems` 原样交给出口逐条列出。
 */
export function 启用内核(deps: 启用依赖, userId: string, projectId: string, assetId: string) {
  return Effect.gen(function* () {
    const asset = yield* Effect.promise(() => assetById(deps.pg(), assetId))
    if (asset === undefined) return 内核失败(404, "资产不存在", "not_found")
    if (asset.type !== "skill") return 内核失败(409, "只有 skill 能装进项目", "asset_not_skill")
    if (asset.status !== "published") return 内核失败(409, "只有已发布的 skill 能启用", "asset_not_published")
    // 个人空间的资产**留在作者沙箱**，没有共享发布目录：`publishDirectory` 对 personal 直接抛
    // `PersonalAssetDirectoryError`（`storage.ts:98-100`）。不在这里拦住，就会以 500 收场，
    // 而产品口径要的是可读的 409。等「个人资产也进共享卷」那天再放开。
    if (asset.visibility === "personal")
      return 内核失败(409, "个人空间的 skill 还不能装进项目，请先发布到部门或全局", "personal_not_linkable")

    const 部门 = yield* 取部门(deps, userId)
    const viewer = { userId, department: 部门 }
    // R6：授权组必须进可见性判定（否则「列表看得见、启用 403」）。判据仍只有
    // `canReadAsset()` 一份，`对账并读` 那边传的是同一批 grant。
    const grants = yield* Effect.promise(() => grantsFor(deps.pg(), userId))
    if (!canReadAsset(viewer, asset, grants)) return 内核失败(403, "无权使用该资产", "forbidden")

    const target = skillLinkTarget(assetsRoot(process.env), asset)
    if (!(yield* Effect.promise(() => 路径存在(target))))
      return 内核失败(409, "资产文件缺失，请重新发布", "asset_files_missing")

    // 同名拦截：以 SKILL.md 的 frontmatter name 为准（内核也按它去重）
    const 新名 = yield* 读名字(target)
    const 已启用 = yield* Effect.promise(() => enabledAssetIds(deps.pg(), projectId))
    // 本项目已启用包里的 adapter id（判「同 id 装两份」的唯一性）。读不到 id 的包不占位。
    const 已占用id: string[] = []
    for (const 已有 of 已启用) {
      if (已有 === assetId) continue
      const 另一份 = yield* Effect.promise(() => assetById(deps.pg(), 已有))
      if (另一份 === undefined || 另一份.visibility === "personal") continue
      const 另一目标 = skillLinkTarget(assetsRoot(process.env), 另一份)
      // 同名拦截仍按可见性：读不到的不拿来比名（R6：不能把无权读者看不到的资产名回显给他）。
      if (新名 !== undefined && canReadAsset(viewer, 另一份, grants)) {
        const 另一名 = yield* 读名字(另一目标)
        if (新名 === 另一名) return 内核失败(409, `项目里已启用同名 skill：${新名}`, "duplicate_skill_name")
      }
      // A11：adapter id 占位**不看可见性**——同项目已启用即占位。过滤掉看不见的包，内核里
      // 就会同时装进两份同 id 适配器（启用者看不到另一份，不等于它不在这个项目里）。
      const 占用 = yield* Effect.promise(() => 读入库包id(另一目标))
      if (占用 !== undefined) 已占用id.push(占用)
    }

    // 【保留的定制 · 016】M10：入库包识别卡校验（词表由 opencode 侧注入，见 `ingest-gate.ts`）。
    const 校验 = yield* Effect.promise(() =>
      校验入库包({ assetType: asset.type, dir: target, 词汇: { 归属: 属性归属们, 键: 属性键们 }, 已占用id }),
    )
    if (!校验.ok) {
      return 内核失败(409, `入库包识别卡校验未过：${校验.problems.join("；")}`, "ingest_gate_failed", 校验.problems)
    }

    return { ok: true as const, target }
  })
}

export type 完整启用结果 =
  | { readonly ok: true; readonly 结果: "enabled" | "already_enabled"; readonly target: string }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string; readonly problems?: readonly string[] }

/**
 * 「启用」的**唯一一份实现**（2026-11-19，016 review R2，`#002-06`）。
 *
 * 人工启用（`handleToggle`）与上传链的自动启用（`file.ts` 的 `自动启用尽力`）都走这里，
 * 顺序是：校验（`启用内核`）⇒ 写启用行（20 上限在库层）⇒ 建链接 ⇒ 丢缓存 ⇒ 审计。
 *
 * **审计只记 `enabled`（Ruling BV，2026-11-19 控制器裁定）**：`already_enabled` 仍补链接
 * （幂等修复缺失链接）与丢缓存，但**不**再记 `asset.enable`。理由是上传链每次都会把全部
 * 白名单资产重走一遍：无条件记的话，每次成员上传都产出「属主启用了某资产」的假记录，而
 * `detail` 只有 `{projectId}`，没有任何字段能区分「真启用」与「幂等重跑」。
 *
 * 权限（成员 / 属主）**不在这里**：那是出口的事（`#004-09` 权限先于一切副作用），
 * 调用方自己判完再把属主身份交进来。
 */
export function 完整启用(
  deps: 启用依赖,
  userId: string,
  projectId: string,
  assetId: string,
): Effect.Effect<完整启用结果> {
  return Effect.gen(function* () {
    const 内核 = yield* 启用内核(deps, userId, projectId, assetId)
    if (!内核.ok) return 内核

    // 上限是 `ENABLEMENT_LIMIT` 常量，由库层自己带（`enablement.ts`），这里不传
    const 结果 = yield* Effect.promise(() => enableAsset(deps.pg(), { projectId, assetId, userId }))
    if (结果 === "limit_reached")
      return {
        ok: false as const,
        status: 409,
        error: `每个项目最多启用 ${ENABLEMENT_LIMIT} 个 skill，请先停用一个`,
        code: "enablement_limit",
      }

    const 目录 = 项目目录(deps, userId, projectId)
    yield* Effect.promise(() => linkSkill(目录, assetId, 内核.target)).pipe(
      Effect.catchCause((cause) => Effect.logError("链接失败，等待下一次对账修复", { projectId, assetId, cause })),
    )
    yield* 丢缓存(deps, 目录)
    // Ruling BV（2026-11-19 控制器裁定，修正 brief §1.3 的「无论哪种都记治理」）：
    // `already_enabled` 只补链接/丢缓存，不记审计——否则每次成员上传都会伪造一条
    // 「属主启用了该资产」的记录，且 `detail` 无法区分真启用与幂等重跑。
    if (结果 === "enabled") {
      yield* 记治理(deps, userId, {
        board: BOARD,
        action: "asset.enable",
        targetType: "asset",
        targetId: assetId,
        result: "ok",
        detail: { projectId },
      })
    }
    return { ok: true as const, 结果, target: 内核.target }
  })
}

function handleToggle(request: HttpServerRequest.HttpServerRequest, deps: Deps, 动作: "enable" | "disable") {
  return Effect.gen(function* () {
    const user = yield* 身份
    if (Option.isNone(user)) return HttpServerResponse.empty({ status: 401 })
    const userId = user.value.id

    const body = yield* 读体(request)
    if (body === undefined) return fail(400, "请求体不是 JSON 对象", "bad_request")
    const projectId = body["projectId"]
    const assetId = body["assetId"]
    if (!是合法段(projectId) || !是合法段(assetId)) return fail(400, "projectId / assetId 非法", "bad_request")

    if ((yield* 成员角色(deps, userId, projectId)) === undefined) return fail(403, "不是该项目成员", "forbidden")
    // 一份目录一份权力（2026-11-15 用户裁定）：共享项目的技能目录只有属主那一份、内核也只扫它，
    // 所以「启用 / 停用」只有属主能按。成员在这里被**服务端**拒——前端置灰只是省一次往返，
    // 不是权限（Anti-Pattern：用隐藏资源替代校验）。
    if ((yield* Effect.promise(() => 项目属主(deps.pg(), userId, projectId))) !== userId)
      return fail(403, "只有项目属主能启用或停用技能", "forbidden")

    if (动作 === "enable") {
      // 【保留的定制 · 016】成员 / 属主由本出口判；「能不能装 + 写库 + 建链接 + 缓存 + 审计」
      // 只有 `完整启用()` 一份（上传链的自动启用也走它）。
      //
      // Ruling BV（R2c）：重复启用（`already_enabled`）只补链接 + 丢缓存，**不**再记
      // `asset.enable`——上传链每次都把白名单重走一遍，若重记就会给每次成员上传伪造一条
      // 「属主启用了该资产」（detail 只有 projectId、actor 却是属主）。这与下面停用侧
      // 「幽灵 id 也留痕」的方向**刻意相反**：停用留痕是为了追「谁按了什么」，启用留痕
      // 只在事实真的新增时才有意义。停用行为不动。
      const 结果 = yield* 完整启用(deps, userId, projectId, assetId)
      if (!结果.ok) return fail(结果.status, 结果.error, 结果.code, 结果.problems)
    } else {
      // 停用对「库里没有这条」的 assetId 也回 200 + 审计，这是刻意的幂等：用户连点两次、
      // 或两台机器同时点，不该第二次报错。幽灵 id 也留一条审计，便于追「谁按了什么」。
      yield* Effect.promise(() => disableAsset(deps.pg(), { projectId, assetId }))
      const 目录 = 项目目录(deps, userId, projectId)
      yield* Effect.promise(() => unlinkSkill(目录, assetId)).pipe(
        Effect.catchCause((cause) => Effect.logError("摘链接失败，等待下一次对账修复", { projectId, assetId, cause })),
      )
      yield* 丢缓存(deps, 目录)
      yield* 记治理(deps, userId, {
        board: BOARD,
        action: "asset.disable",
        targetType: "asset",
        targetId: assetId,
        result: "ok",
        detail: { projectId },
      })
    }

    return ok(yield* 对账并读(deps, userId, projectId))
  })
}
