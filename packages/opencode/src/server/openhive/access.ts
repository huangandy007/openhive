export * as OpenhiveAccess from "./access"

import { BROWSER_MCP_SERVER, writeToolNames } from "@opencode-ai/auth/browser-automation"
import { BUILTIN_MCP_SERVERS } from "@opencode-ai/auth/builtin-mcp"
import { connect } from "@opencode-ai/auth/db"
import { rowsOf } from "@opencode-ai/auth/migrate"
import { grantsFor } from "@opencode-ai/auth/rbac"
import { assetsRoot } from "@opencode-ai/asset-service/storage"
import { AccessSession } from "@opencode-ai/core/access/session"
import { RESERVED_SKILL_NAMES } from "@opencode-ai/core/skill/reserved"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Config } from "@/config/config"
import { McpCatalog } from "@/mcp/catalog"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { OpenhiveMcpAvailability } from "./mcp-availability"
import { OpenhiveSkillAvailability } from "./skill-availability"

/**
 * 一个 MCP server 的**工具名通配**（`fund.db` → `fund_db_*`）——T007 的「opencode 出名字」那一半。
 *
 * 刻意**不自己拼** `sanitize(server) + "_"`：分隔符住在 `McpCatalog.toolName`
 * （`sanitize(clientName) + "_" + sanitize(name)`，`src/mcp/catalog.ts`）。上游哪天换掉那个 `_`，
 * 自己拼的那份会**静默失配**——规则还在、list 里也看得到，就是永远匹配不上真工具名（不报错、
 * 不变红）。传一个空名字给**真函数**取前缀，分隔符就永远与它一致：这是把 `LEARNINGS #003-05`
 * 那个镜像**消掉**，而不是复刻一份。
 */
const toolPatternOf = (server: string) => McpCatalog.toolName(server, "") + "*"

/**
 * `Config.mcp` 的键 → core 要的 `McpServerNaming[]`（T014）。
 *
 * 抽成纯函数是为了**能单独验**「内建标记从哪来」：整条 `capabilityFor` 要在真应用里跑，
 * 而真应用的依赖面很大；这一段是「配置键 → 名字 + 标记」，不需要 Effect / 建库就能钉住。
 *
 * `builtin` 只认共享名单里的**精确名字**（`BUILTIN_MCP_SERVERS.includes`），不做前缀匹配——
 * 否则 `openhive-governance-copy` 这种名字就能蹭到放行。名单的信任边界见
 * `@opencode-ai/auth/builtin-mcp` 的文件头。
 */
export function mcpServerNaming(
  mcp: Readonly<Record<string, unknown>> | undefined,
): AccessSession.McpServerNaming[] {
  const browserWrites = writeToolNames()
  return Object.keys(mcp ?? {}).map((server) => ({
    server,
    toolPattern: toolPatternOf(server),
    builtin: BUILTIN_MCP_SERVERS.includes(server),
    // 【保留的定制 · 同步上游时不要丢】028 T003（FR-009 / FR-011）：浏览器写工具在 server
    // allow 之后逐条 ask；完整工具名来自 auth 的唯一常量表（连字符原样保留，见该文件头）。
    ...(server === BROWSER_MCP_SERVER ? { askTools: browserWrites } : {}),
  }))
}

/** 读者部门（`AssetViewer` 判「同部门」要用它）。读不到 ⇒ 空串：只剩全局那一支。 */
async function departmentOf(db: OpenhiveSkillAvailability.SkillAvailabilityTarget, userId: string) {
  const rows = rowsOf(await db.execute(sql`select dept from auth.user where id = ${userId}`))
  const 部门 = rows[0]?.["dept"]
  return typeof 部门 === "string" ? 部门 : ""
}

/**
 * T006 · **接线**：按身份取授权行（FR-004）。
 *
 * 分工分在两处，别混：
 * - **形状**（授权行怎么说成一条链 A 规则集）在 core —— `@opencode-ai/core/access/session`。
 *   它是纯函数，两条链都看得到，且 `src/session/prompt.ts` 也要调它——若把形状放在本目录，
 *   `prompt.ts` 就得 import `src/server/…`，那是一条**今天全仓不存在的边**（实测零命中）、
 *   方向还是反的。
 * - **取行**（user → 角色 → 授权 的 join）只能在这里做：全仓只有本包同时依赖 `auth` 与 `core`（实测）。
 *
 * ## 为什么连接是「每层一个、惰性建、建一次就留着」
 *
 * `connect()` 每次调用都新建一个连接池——**按请求建 = 按请求泄漏**（plan.md 风险点 R2）。
 * 与 `@/server/openhive/gateway` 的写法同款、理由同款（那里有两条同名闭包并存的完整说明）：
 * 放到**模块级**会让同一进程里多个 `app()` 共用一条已经关掉的连接，测试直接失真
 * （见 `@opencode-ai/auth/test-support` 的文件头）。所以闭包由调用方在**层构造期**建一次——
 * 本模块只提供工厂，自己不持有状态。
 *
 * 代价照 gateway 的话说清楚：一个进程里 auth 库现在有**三个池**（gateway 刷活跃 / gateway
 * 登录面 / 这里会话创建），各按需增长，不是泄漏。
 *
 * ## 什么时候**不该**调它
 *
 * 身份门关着、或这次请求没有身份 ⇒ 调用方根本不调 ⇒ 连池都不会建，与加这道门之前逐字相同。
 */
export function capabilityFor() {
  let db: ReturnType<typeof connect> | undefined
  const database = () => (db ??= connect(process.env))

  /**
   * 这个用户名下的 capability 规则集。
   *
   * ⚠️ **失败就是失败**：PG 够不着 / 建连超时（`connect()` 有 3 秒连接超时）时这里会抛，
   * 调用方让会话创建整个失败。这是**故意的 fail-closed**——退回去造一条「没有 capability」
   * 的会话，等于把这次创建降级成上游兜底 `ask`，而 skill 带 `always`
   * （`src/tool/skill.ts`）⇒ 民警能自己批自己。宁可这次创建不成功，也不能造出一条可被自批的会话。
   * 读配置失败同理（T007 起 capability 还依赖 `Config.mcp`）。
   *
   * ## mcp 名单从 `Config.mcp` 来（T007 / FR-005）
   *
   * 会话创建时 MCP server 集合**只能是配置里声明的那些**：capability 是**建会话那一刻冻结**的
   * 规则集，按运行时的连接状态（`MCP.status()`）取名单会让它随「谁先连上」而变，且会把
   * 建会话这一步绑到 MCP 连接上（迟到、甚至挂住）。配置是声明式的、稳定的，也是**权威**的——
   * 能不能连上是 MCP 自己的事，**能不能调**由这里说了算。
   *
   * `POST /mcp`（上游的「动态加一个 server」端点）已于 2026-11-02 **关闭**（handler 恒返回 403，
   * spec §3.3.3）：运行期不会再出现「名单之外」的 server，此处不再挂残差。
   *
   * 名单是**键**（`Config.mcp` 的名字），翻译成一对名字交给 core（见模块头「分工分在两处」）：
   * 工具名通配走 {@link toolPatternOf}；资源 pattern 的**原样** server 名由 core 拼
   * （`mcp:<server>:*`，与 `src/session/tools.ts` 的 `ask` 逐字同形）。
   *
   * ## 可见资产的名字也要进规则集（2026-10-30）
   *
   * 除了授权行，本函数还按「读者读得到的、已发布的 skill 资产」出 allow（`skill-availability.ts`），
   * 因为**发布 + 自动送达**这条主路径一份授权行都不写，而授权的 `resource_id` 是资产 id、
   * 工具按 SKILL.md 的 `name` 发 `ask`。判据复用 `readableAssetCondition()`（`#004-02`）。
   * 它多依赖两样东西：`auth.user.dept`（判同部门）与 `assetsRoot(process.env)`（读 SKILL.md）。
   * 与 `Config` 同理，**任一步失败都拒绝建会话**——半个规则集不能用。
   *
   * ⚠️ **名单还要过一道命名检查**（C1）：两个 server 的工具名前缀若互相覆盖，授权会随
   * `Config.mcp` 的**键序**漂移（不报错、不变红）⇒ 这里**拒绝建会话**，见下面那段注释。
   */
  // ⚠️ 出参类型里**必须**写出 `Config.Service` 这个需求（T007 起）。
  // 少写它（= 声明成 `Effect<Ruleset>`）typecheck 当场红——别把它当成类型体操去绕：
  // 那条红正是「capability 现在依赖配置」这件事**唯一会被编译器看见**的地方，
  // 而它恰是本 task 的语义（名单来自 `Config.mcp`）。真正的失败仍按上面那条 fail-closed 走。
  return (userId: string): Effect.Effect<PermissionV1.Ruleset, never, Config.Service> =>
    Effect.gen(function* () {
      const config = yield* Config.Service
      const servers = mcpServerNaming((yield* config.get()).mcp)

      // 🔴 C1（2026-10-05）：名单里两个 server 的工具名前缀互相覆盖 ⇒ **拒绝建会话**。
      //
      // 为什么不能「挑个顺序继续」：撞键的两个 server 里**总有一个的工具被另一个的规则罩住**
      // （要么被误 deny、要么被误 allow），换个键序只是换个受害者——不报错、不变红，
      // 而结果是**授权随 `Config.mcp` 的键序漂移**（实证见
      // `test/server/openhive-access-mcp.test.ts` 那条「同一份授权，键序一换结论就翻」）。
      // 这是**配置错误**，只有配置能治好 ⇒ 在这里拒掉，把问题推回配置期。
      // 判定本身是纯函数，住在 core（`AccessSession.namingConflicts`，8 条用例）；
      // **这里只是它的强制点**——少了这一句，core 那 8 条照绿，全仓没有一条测试会红
      // （`test/server/openhive-access-naming.test.ts` 就是补这一句的）。
      const conflicts = AccessSession.namingConflicts(servers)
      if (conflicts.length > 0) {
        return yield* Effect.die(
          new Error(
            `openhive：MCP server 名互相覆盖，拒绝建会话 —— ${conflicts
              .map(([left, right]) => `${left} / ${right}`)
              .join("、")}` +
              "（净化后一个是另一个的前缀，工具名会互相覆盖 ⇒ 授权随配置键序漂移）。请改其中一个 server 名。",
          ),
        )
      }

      const grants = yield* Effect.promise(() => grantsFor(database(), userId))

      // ④ 可见资产的 skill 名字（2026-10-30）：授权行那一侧管不到「发布 + 自动送达」这条主路径，
      // 而且授权的 `resource_id` 是资产 id、工具按 SKILL.md 的 name 发 `ask`。判据仍只有一份
      // 可见性（`readableAssetCondition()`），「id → name」的翻译与读盘都在
      // `skill-availability.ts`。失败仍按上面那条 fail-closed 走（读到一半的规则集不给会话用）。
      const department = yield* Effect.promise(() => departmentOf(database(), userId))
      const 可用 = yield* Effect.promise(() =>
        OpenhiveSkillAvailability.scanUsableSkills(database(), { userId, department }, assetsRoot(process.env)),
      )
      // 读不到名字的资产**不放行**，但要说出来：静默少一条，用户看到的是「发布了却调不到」。
      if (可用.skipped.length > 0) {
        yield* Effect.logWarning("有 skill 资产拿不到 SKILL.md 的 name，本次不放行", {
          userId,
          skipped: 可用.skipped,
        })
      }

      // ⑤ 可见的 MCP 资产（2026-11-02，spec §3.4.1/§3.4.3）：授权行那一侧只认显式行，而
      // 产品口径是「谁能看见，谁就能用」。判据仍只有一份可见性（`readableAssetCondition()`），
      // 名单（资产 id = 配置键）由 `mcp-availability.ts` 产出。失败仍按 fail-closed 走。
      const 可用MCP = yield* Effect.promise(() =>
        OpenhiveMcpAvailability.scanUsableMcpServers(database(), { userId, department }),
      )
      // 读得到但 id 不能当配置键的资产**不放行**，但要说出来（同 skill 那段）。
      if (可用MCP.skipped.length > 0) {
        yield* Effect.logWarning("有 MCP 资产 id 不能当配置键，本次不放行", {
          userId,
          skipped: 可用MCP.skipped,
        })
      }

      // 【保留的定制 · 同步上游时不要丢】028：系统保留技能（如 browser-automation）随系统目录下发，
      // 不是资产、没有 role_resource 行；必须进入 skill allow 名单，否则被 `skill * deny` 遮住。
      return AccessSession.sessionRuleset(
        grants,
        servers,
        [...可用.names, ...RESERVED_SKILL_NAMES],
        可用MCP.names,
      )
    })
}
