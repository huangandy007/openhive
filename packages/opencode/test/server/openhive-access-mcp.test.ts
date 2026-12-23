import { describe, expect, it } from "bun:test"
import {
  BROWSER_MCP_SERVER,
  readFillToolNames,
  writeToolNames,
} from "@opencode-ai/auth/browser-automation"
import { GOVERNANCE_MCP_SERVER } from "@opencode-ai/auth/builtin-mcp"
import { AccessRbac } from "@opencode-ai/core/access/rbac"
import { AccessSession } from "@opencode-ai/core/access/session"
import { mcpServerNaming } from "../../src/server/openhive/access"
import { evaluate as evaluateV1, Permission } from "../../src/permission"

/**
 * T007（FR-005 / FR-006 的连接级那一半）：**`mcp` 授权行 → 链 A 会话规则集**。
 *
 * ## 这条补的是哪个洞
 *
 * T006 的 `sessionRuleset` 只投影 `skill`：给一条 `mcp` 授权行，它**产不出任何规则**
 * （`AccessRbac.TOOL_OF` 里没有 `mcp`）。后果是**两个方向同时漏**：
 * - **授过的 server**：没有任何 allow ⇒ 落回上游 `ask` ⇒ 界面上给民警一个「总是允许」按钮
 *   （`always: ["*"]`，`packages/opencode/src/session/tools.ts` 的 MCP 工具循环）；
 * - **没授的 server**：一样落回 `ask` ⇒ **民警自己把自己批进去**。这正是 T006 用一条整体
 *   `deny skill:*` 堵掉的那个形状（宪法反模式「用前端隐藏资源替代权限校验」），只是换了资源类型。
 *
 * ## 为什么 MCP 要**两套形状**（同一个 server 出两条规则）
 *
 * 因为它的两个出口在链 A 里是**两条不同的权限通道**（`src/session/tools.ts` 实测）：
 *
 * | 出口 | `ask({permission, patterns})` | 可隐藏？ |
 * |---|---|---|
 * | **server 工具**（`tools/call`） | `{ permission: "<工具名>", patterns: ["*"] }` —— 工具名是 `sanitize(server) + "_" + sanitize(name)`（`McpCatalog.toolName`） | ✅ `Permission.disabled` 认工具名 |
 * | **资源工具**（`resources/read`） | `{ permission: "read", patterns: ["mcp:<server>:*"] }` | ❌ **与文件读取同名** |
 *
 * 资源那一半**不能**隐藏：`Permission.disabled` 把三个 `*_mcp_resource*` 工具名先归一成 `read`
 * 再判（`src/permission/index.ts:206`），给它一条整体 `deny read:*` 会**把民警读文件一起拒掉**。
 * 所以：资源那一半只有**执行期**的 `deny` 兜底，**看不见那一层做不到**——这是本 feature 的
 * 一处已知不对称，③ 用断言把它钉在明面上（不是漏了，是确认过做不到）。
 *
 * ## 为什么两套名字要分别翻译
 *
 * 工具前缀要用 **sanitize 过**的名字（`fund.db` → `fund_db_*`），资源 pattern 要用**原样**名字
 * （`mcp:fund.db:*`）。而 `sanitize` 住在 `packages/opencode/src/mcp/catalog.ts`——**core 够不着它**
 * （core 不依赖 opencode）。所以 core 里**绝不复制一份 sanitize**：调用方把**算好的名字**传进来，
 * core 只拼规则形状（`LEARNINGS #003-05`：镜像的两侧只要有一条不覆盖的写法，这个镜像就是假的）。
 * 本文件的 `FUND_DB` 就照这个契约手写「已翻译」的两个名字——翻译本身由接线测试盯着
 * （`packages/opencode/test/server/openhive-access-mcp-wiring.test.ts`）。
 *
 * ## 判据用**真**判决器
 *
 * `evaluateV1` / `Permission.disabled` 都是生产函数（`src/permission/index.ts`），
 * 不是这里复刻的镜像——断言写成「链 A 到底放不放」，而不是「列表里有没有某条字符串」。
 */

const grant = (resourceType: string, resourceId: string, perm: string): AccessRbac.Grant => ({
  resourceType,
  resourceId,
  perm,
})

/** 一个配好的 server：`server` 原样（资源 pattern 用）、`toolPattern` 已翻译（工具名用）。 */
const FUND_DB: AccessSession.McpServerNaming = { server: "fund.db", toolPattern: "fund_db_*" }

/** 该 server 的一个工具在链 A 里的名字（`McpCatalog.toolName("fund.db", "query")`）。 */
const FUND_QUERY = "fund_db_query"

const rulesetOf = (
  grants: readonly AccessRbac.Grant[],
  servers?: readonly AccessSession.McpServerNaming[],
  mcpVisible?: readonly string[],
) => AccessSession.sessionRuleset(grants, servers, [], mcpVisible)

describe("T007 · mcp 授权行 → 会话规则集（连接级，FR-005/FR-006）", () => {
  /**
   * 🔴 **没授的 server：工具与资源都拒。**
   *
   * 两条规则缺一不可：只有工具那条 ⇒ 资源工具照样能列、能读（`read` + `mcp:<server>:*` 落回 `ask`）；
   * 只有资源那条 ⇒ server 工具落回 `ask`。
   */
  it("未授权的 server ⇒ 工具被拒、资源被拒（各一条 deny）", () => {
    const ruleset = rulesetOf([], [FUND_DB])

    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("deny")
  })

  /** **对照**：授过 `read` ⇒ 两边都放行，且**不是**靠 `ask` 过的（`allow` 才不给民警自批的机会）。 */
  it("授过 read 的 server ⇒ 工具与资源都放行", () => {
    const ruleset = rulesetOf([grant("mcp", "fund.db", "read")], [FUND_DB])

    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("allow")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("allow")
  })

  /**
   * 🔴 **不误伤文件读取**——这是「资源那一半为什么不能整体 deny read」的对照：
   * 同一个规则集下，读文件仍然是上游的 `ask`（**不是** `deny`）。
   *
   * 少了这条，把资源规则偷懒写成 `{ permission: "read", pattern: "*", deny }` 也能让上面
   * 那条「资源被拒」的用例绿——而那样民警连 `Read` 工具都用不了了。
   */
  it("对照：资源 deny 不会误伤文件读取（读文件仍是上游的 ask）", () => {
    const ruleset = rulesetOf([], [FUND_DB])

    expect(evaluateV1("read", "/etc/passwd", ruleset).action).not.toBe("deny")
    expect(evaluateV1("read", "src/index.ts", ruleset).action).not.toBe("deny")
    expect(evaluateV1("read", "mcp:other-db:ledger", ruleset).action).not.toBe("deny")
  })

  /**
   * **「看不见」那一层：server 工具能被隐藏，资源工具不能。**
   *
   * 两个断言一起看才有意义：前者是 T005 那套「看不见」在 mcp 上的延续；后者是**已知不对称**的
   * 记录——`read_mcp_resource` 归一成 `read` 之后与文件读取同命，隐藏它就等于隐藏文件的读。
   * 所以未授权 server 的资源**可见但不可用**（执行期 `deny`）。这是取舍，不是遗漏。
   */
  it("未授权 server 的工具不出现在模型侧清单里；资源工具做不到这一点（已知不对称）", () => {
    const ungranted = rulesetOf([], [FUND_DB])

    expect(Permission.disabled([FUND_QUERY], ungranted).has(FUND_QUERY)).toBe(true)
    // 资源工具**不**被隐藏（隐藏它就会把文件读取一起隐藏——同一个 permission 名）。
    expect(Permission.disabled(["read_mcp_resource"], ungranted).has("read_mcp_resource")).toBe(false)
    // 但真去读就被拒——可见 ≠ 可用。
    expect(evaluateV1("read", "mcp:fund.db:ledger", ungranted).action).toBe("deny")
  })

  /** 授过 `read` ⇒ 两边的 deny 都不该冒出来（并入不是覆盖）。 */
  it("授过 read ⇒ 工具照旧可见", () => {
    const granted = rulesetOf([grant("mcp", "fund.db", "read")], [FUND_DB])

    expect(Permission.disabled([FUND_QUERY], granted).has(FUND_QUERY)).toBe(false)
  })

  /**
   * ⚠️ **别的动作不算数**：`write` / `review` / `admin` 是管理动作（改内容 / 批上线 / 上下架），
   * 不是「能不能调这个 server」。有行 ≠ 放行——与 `AccessRbac.resolve` 的 `perm === "read"`
   * 同一条裁定（用户 2026-10-04）。
   */
  it("只授了 write（不是 read）⇒ 照旧拒", () => {
    const ruleset = rulesetOf([grant("mcp", "fund.db", "write")], [FUND_DB])

    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("deny")
  })

  /**
   * **多 server 是个矩阵、不是一个例子**：授 A 不授 B ⇒ 同一条规则集里两边方向相反。
   * 单例测试挑不出「把整批 server 一起 allow/deny」这种错。
   */
  it("矩阵：授 A 不授 B ⇒ A 放行、B 拒绝，互不影响", () => {
    const CALL_DB: AccessSession.McpServerNaming = { server: "call-db", toolPattern: "call_db_*" }
    const ruleset = rulesetOf([grant("mcp", "fund.db", "read")], [FUND_DB, CALL_DB])

    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("allow")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("allow")
    expect(evaluateV1("call_db_ledger", "*", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:call-db:ledger", ruleset).action).toBe("deny")
  })

  /**
   * 🔴 **零回归**：不给 server 名单时，行为与 T006 逐字相同——一条 `mcp` 授权行仍然产不出任何
   * 规则（今天所有既有调用点都是这个形状，包括 `src/session/prompt.ts` 那条）。
   *
   * 这条同时钉住「不许拿 `Config.mcp` 去猜」：名单是**调用方给的**，不是 core 自己去哪读的。
   */
  it("不给 server 名单 ⇒ 与 T006 逐字相同（mcp 授权行产不出规则）", () => {
    expect(rulesetOf([grant("mcp", "fund.db", "read")])).toEqual([{ permission: "skill", pattern: "*", action: "deny" }])
    expect(rulesetOf([])).toEqual([{ permission: "skill", pattern: "*", action: "deny" }])
  })

  /**
   * **skill 与 mcp 互不干扰**（顺序即语义：链 A 取 `findLast`）。
   *
   * 两种资源类型的规则在同一个数组里共存时，各自仍要拿到自己的判决——skill 那条整体 deny
   * 绝不能被 mcp 的 allow 顶掉（或反过来）。这条是「加 mcp 时没把 skill 弄坏」的守门。
   */
  it("skill 与 mcp 共存时各判各的（整体 deny 不被 mcp 的 allow 顶掉）", () => {
    const ruleset = rulesetOf(
      [grant("skill", "fund-analysis", "read"), grant("mcp", "fund.db", "read")],
      [FUND_DB],
    )

    expect(evaluateV1("skill", "call-analysis", ruleset).action).toBe("deny")
    expect(evaluateV1("skill", "fund-analysis", ruleset).action).toBe("allow")
    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("allow")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("allow")
  })

  /** 资源 pattern 要用**原样** server 名：`mcp:fund.db:*`（不是 sanitize 后的 `mcp:fund_db:*`）。 */
  it("资源 pattern 用原样 server 名（`mcp:fund.db:*`），工具前缀用翻译后的名字", () => {
    const ruleset = rulesetOf([], [FUND_DB])

    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:fund_db:ledger", ruleset).action).not.toBe("deny")
    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("deny")
  })

  /**
   * 🔴 **C1 的实证（2026-10-05）：前缀碰撞真的会改授权** —— 这是「为什么调用方必须拒绝建会话」
   * 的证据，不是纸面担忧。
   *
   * `fund.db`（前缀 `fund_db_`）与 `fund.db.prod`（前缀 `fund_db_prod_`）互相覆盖：
   * 工具名 `fund_db_prod_query`（`McpCatalog.toolName("fund.db.prod", "query")`）**同时命中**
   * 两条方向相反的规则，而链 A 取 `findLast`（后者胜）⇒ **后写的那条赢**。于是「授了
   * `fund.db.prod`」这件事，在一种配置键序下是 `allow`、另一种下是 `deny`——**不报错、不变红**。
   *
   * 判据（`AccessSession.namingConflicts`）与后果（下面两行 `evaluateV1`）钉在**同一条测试**里：
   * 单看任何一半都可能是巧合——判定报冲突、结论却不翻，或者结论翻了但判定看不见。
   *
   * ⇒ 调用方必须在建会话**之前**跑判定并**拒绝**（fail-closed，见
   * `packages/opencode/src/server/openhive/access.ts`）。这条测试钉的是「不拒绝就会这样」。
   */
  /**
   * **内建 server（009 T014）**：治理 server 不是资产，没有 `role_resource` 行可授。
   * 它靠 `McpServerNaming.builtin = true` 在第①层恒 allow；**动作级**校验在 server 内第③层
   * （建草稿要账号有效、提交要该资产 `write`、发布要 `admin`）。
   *
   * 与上一条的碰撞判定不冲突：名字仍进 `namingConflicts` 的名单（它可能和某个资产 server
   * 撞前缀），只是授权方向不再看授权行。
   */
  it("内建治理 server：零授权也放行工具与资源（第①层只到 server 级）", () => {
    const GOVERNANCE: AccessSession.McpServerNaming = {
      server: GOVERNANCE_MCP_SERVER,
      toolPattern: "openhive-governance_*",
      builtin: true,
    }
    const ruleset = rulesetOf([], [GOVERNANCE])

    expect(evaluateV1("openhive-governance_create_skill_draft", "*", ruleset).action).toBe("allow")
    expect(evaluateV1("openhive-governance_publish_skill", "*", ruleset).action).toBe("allow")
    expect(evaluateV1("read", "mcp:openhive-governance:any", ruleset).action).toBe("allow")
    // 别的 server 不受影响：内建是**逐个 server** 的标记，不是「有内建就整批放行」。
    expect(evaluateV1(FUND_QUERY, "*", rulesetOf([], [GOVERNANCE, FUND_DB])).action).toBe("deny")
  })

  /**
   * **对照**：core 只认 `builtin` 标记，不认名字。否则「把任意 local MCP 改名成
   * `openhive-governance`」就能白拿 allow——那是把一个配置键变成放行后门。
   */
  it("对照：名字相同但没有 builtin 标记 ⇒ 仍按授权拒", () => {
    const NAMED_BUT_NOT_BUILTIN: AccessSession.McpServerNaming = {
      server: GOVERNANCE_MCP_SERVER,
      toolPattern: "openhive-governance_*",
    }
    const ruleset = rulesetOf([], [NAMED_BUT_NOT_BUILTIN])

    expect(evaluateV1("openhive-governance_create_skill_draft", "*", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:openhive-governance:any", ruleset).action).toBe("deny")
  })

  it("🔴 前缀碰撞：同一份授权，配置键序一换结论就翻（所以调用方必须 fail-closed 拒绝）", () => {
    const FUND: AccessSession.McpServerNaming = { server: "fund.db", toolPattern: "fund_db_*" }
    const PROD: AccessSession.McpServerNaming = { server: "fund.db.prod", toolPattern: "fund_db_prod_*" }
    // 只授 PROD，不授 FUND。
    const grants = [grant("mcp", "fund.db.prod", "read")]
    // PROD 的某个工具在链 A 里的名字——它同时匹配 `fund_db_*` 与 `fund_db_prod_*`。
    const PROD_QUERY = "fund_db_prod_query"

    // 键序 A：[fund.db, fund.db.prod] ⇒ PROD 的 allow 写在后面 ⇒ 授过的放行。
    const orderA = rulesetOf(grants, [FUND, PROD])
    // 键序 B：[fund.db.prod, fund.db] ⇒ FUND 的 deny 写在后面 ⇒ **同一个授权**被拒。
    const orderB = rulesetOf(grants, [PROD, FUND])

    expect(evaluateV1(PROD_QUERY, "*", orderA).action).toBe("allow")
    expect(evaluateV1(PROD_QUERY, "*", orderB).action).toBe("deny")

    // 判定与后果要对得上：这个碰撞确实被 `namingConflicts` 报出来了（两种键序都报）。
    expect(AccessSession.namingConflicts([FUND, PROD])).toEqual([["fund.db", "fund.db.prod"]])
    expect(AccessSession.namingConflicts([PROD, FUND])).toEqual([["fund.db.prod", "fund.db"]])

    /**
     * 🔴 **对照**：把 FUND 的名字换成**不碰撞**的（`fundx_db_*`），两种键序的结论就**一致**了。
     * 少了这半，「结论会翻」可能只是「这条规则集本来就判 deny」——对照证明翻转**确实来自碰撞**，
     * 而不是来自夹具里别的什么东西。
     */
    const FUND_NO_CLASH: AccessSession.McpServerNaming = { server: "fund.db", toolPattern: "fundx_db_*" }
    const controlA = rulesetOf(grants, [FUND_NO_CLASH, PROD])
    const controlB = rulesetOf(grants, [PROD, FUND_NO_CLASH])

    expect(evaluateV1(PROD_QUERY, "*", controlA).action).toBe(evaluateV1(PROD_QUERY, "*", controlB).action)
    expect(evaluateV1(PROD_QUERY, "*", controlA).action).toBe("allow") // 授过的照样放行
    expect(AccessSession.namingConflicts([FUND_NO_CLASH, PROD])).toEqual([])
  })

  /** 可见即可用（spec §3.4.2）：零授权行、但资产可见 ⇒ 两条 allow。 */
  it("可见名单命中、零授权行 ⇒ 工具与资源都放行（可见即可用）", () => {
    const ruleset = rulesetOf([], [FUND_DB], ["fund.db"])

    expect(evaluateV1(FUND_QUERY, "*", ruleset).action).toBe("allow")
    expect(evaluateV1("read", "mcp:fund.db:ledger", ruleset).action).toBe("allow")
    expect(Permission.disabled([FUND_QUERY], ruleset).has(FUND_QUERY)).toBe(false)
  })

  /** I6：配置里有、资产库里没有 ⇒ 即便别的 server 可见，它自己恒 deny。 */
  it("配置有、资产无 ⇒ 两条 deny（I6）", () => {
    const OTHER: AccessSession.McpServerNaming = { server: "call.db", toolPattern: "call_db_*" }
    const ruleset = rulesetOf([], [FUND_DB, OTHER], ["fund.db"])

    expect(evaluateV1("call_db_query", "*", ruleset).action).toBe("deny")
    expect(evaluateV1("read", "mcp:call.db:ledger", ruleset).action).toBe("deny")
  })
})

/**
 * 【保留的定制 · 同步上游时不要丢】028 T003（FR-007 / FR-009 / FR-011 / FR-021）：
 * 浏览器 server 的 capability 放行与写工具 `ask` 硬门禁。
 */
describe("FR-007/FR-009/FR-011/FR-021 浏览器 server：读/填 allow、写工具 ask、未授权不降级", () => {
  const BROWSER = (): AccessSession.McpServerNaming =>
    mcpServerNaming({ [BROWSER_MCP_SERVER]: { type: "remote", url: "http://127.0.0.1:9/mcp" } })[0]

  /**
   * 接线：`mcpServerNaming` 对浏览器 server 打 `builtin: true` 并填入 4 个完整写工具名；
   * 其它 server 不带 `askTools`（避免把写工具规则误铺到无关 server）。
   */
  it("FR-009 接线：浏览器 server 带 builtin + askTools=4 个写工具名；普通 server 无 askTools", () => {
    const namings = mcpServerNaming({
      [BROWSER_MCP_SERVER]: { type: "remote", url: "http://127.0.0.1:9/mcp" },
      "fund.db": { type: "remote", url: "http://127.0.0.1:9/mcp" },
    })

    expect(namings[0]).toEqual({
      server: BROWSER_MCP_SERVER,
      toolPattern: "openhive-browser_*",
      builtin: true,
      askTools: writeToolNames(),
    })
    expect(namings[1]).toEqual({ server: "fund.db", toolPattern: "fund_db_*", builtin: false })
    expect("askTools" in namings[1]).toBe(false)
  })

  it("FR-007/FR-009 读/填工具全部 allow、写工具全部 ask，且都可见（不被 deny 隐藏）", () => {
    const ruleset = rulesetOf([], [BROWSER()])

    for (const tool of readFillToolNames()) {
      expect(evaluateV1(tool, "*", ruleset).action).toBe("allow")
    }
    for (const tool of writeToolNames()) {
      expect(evaluateV1(tool, "*", ruleset).action).toBe("ask")
    }
    expect(Permission.disabled([...readFillToolNames(), ...writeToolNames()], ruleset).size).toBe(0)
    // 资源通道同属 builtin allow（与治理/案件同款）。
    expect(evaluateV1("read", `mcp:${BROWSER_MCP_SERVER}:doc`, ruleset).action).toBe("allow")
  })

  it("FR-011 规则顺序：写工具的 ask 在 server allow 之后（删掉或提前 ⇒ 变成 allow）", () => {
    const ruleset = rulesetOf([], [BROWSER()])
    const allowAt = ruleset.findIndex(
      (rule) => rule.permission === "openhive-browser_*" && rule.action === "allow",
    )
    const firstAskAt = ruleset.findIndex((rule) => rule.permission === writeToolNames()[0] && rule.action === "ask")

    expect(allowAt).toBeGreaterThanOrEqual(0)
    expect(firstAskAt).toBeGreaterThan(allowAt)
  })

  it("FR-021 未授权的非 builtin server 带 askTools：写工具仍 deny（ask 不把 deny 降级）", () => {
    const ungranted: AccessSession.McpServerNaming = {
      server: BROWSER_MCP_SERVER,
      toolPattern: "openhive-browser_*",
      askTools: writeToolNames(),
    }
    const OTHER: AccessSession.McpServerNaming = { server: "call.db", toolPattern: "call_db_*" }
    const ruleset = rulesetOf([], [ungranted, OTHER])

    for (const tool of writeToolNames()) {
      expect(evaluateV1(tool, "*", ruleset).action).toBe("deny")
    }
    // 对照：未知的其它 server 工具同样 deny。
    expect(evaluateV1("call_db_unknown", "*", ruleset).action).toBe("deny")
  })
})
