# Research · 内网系统浏览器自动化（028）

本文件记录 Phase 0 的代码调研结论与关键技术决策。所有「复用」结论均以仓库源码为准，实施前按 tasks.md 复核行号。

## 0. 调研基线（仓库现状）

- 内核原生 MCP 客户端与服务治理：`packages/opencode/src/mcp/index.ts`、`mcp/catalog.ts`、`mcp/openhive-identity.ts`、`packages/opencode/src/server/openhive/access.ts`、`packages/core/src/access/session.ts`、`packages/auth/src/builtin-mcp.ts`。
- 内建 MCP 服务既有形态：`server/openhive/case-mcp-http.ts`（`WebStandardStreamableHTTPServerTransport` 无状态 HTTP）、`case-mcp-identity.ts`（`_meta` 身份门）、`case-mcp-supervisor.ts` + `governance-mcp-supervisor.ts`（loopback 端口、配置补丁、串行写）、`mcp-config-writer.ts`、`config.ts` 的 `replaceGlobalMcp` 受保护键逻辑。
- 工具权限：`session/tools.ts` 对**所有** MCP 工具执行 `ctx.ask({ permission: key, patterns: ["*"], always: ["*"] })`，未命中规则默认 `ask`（`permission/index.ts` 的 `evaluate`）；capability 规则由 `AccessSession.sessionRuleset` 生成并冻结进会话；`visibleTools` 通过 `deny *` 隐藏未授权工具。
- 权限 UI：右栏 `SessionDocks`（`packages/app/src/ai-session/session-docks.tsx`）渲染 `SessionPermissionDock` 与 `SessionQuestionDock`；`PermissionRequest.metadata` 已存在于 SDK/schema（`packages/schema/src/permission.ts`），但当前权限 dock 未渲染 metadata。
- WebSocket：Effect `HttpServerRequest.upgrade` 已有 PTY 用例（`server/routes/instance/httpapi/handlers/pty.ts`），`WebSocketTracker` 管服务器关闭时收尾；`packages/app` 语音已有 WS 客户端先例。
- 审计：`packages/auth/src/audit.ts` 的 `auth.audit_event`（`recordAuditEvent` / `listAuditEvents`），`server/openhive/audit.ts`（`记治理`）与 `governance-audit.ts` 检索出口；审计动作闭集 `AUDIT_ACTIONS`，结果闭集 `ok/failed/denied`；当前筛选支持 `actor`（姓名/警号子串）/`action`/`result`/`q`，不支持 `actorId` / `targetType` / `targetId` 精确过滤。
- 身份门与豁免：`server/routes/instance/httpapi/middleware/user-identity.ts` 默认 401；豁免只有公共 UI、登录/登出、外壳等精确路径，默认受保护。
- 系统内置 skill：027 已落 `TIER.system`（`OPENHIVE_SYSTEM_SKILLS_ROOT` 默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`）+ 保留名 `RESERVED_SKILL_NAMES`（`packages/core/src/skill/reserved.ts`，当前 `["personal-memory"]`）；仓库 `skills/personal-memory/` 为范本。
- 前端右栏挂载点：`packages/app/src/ai-session/ai-session-slot.tsx` 的 `提醒入口`（`MemoryAlertBand`）与 `dock`（`SessionDocks`）；`packages/app/src/personal-memory/*` 提供了 API 客户端、确认卡、提醒带、固定文案的组件与测试范本。
- 浏览器自动化：仓库无现成实现——`packages/plugin-browser/` 只有空的 `node_modules/.turbo` 痕迹（`git ls-files` 为空），不能当已有能力复用；`@playwright/test` 仅 devDependency（E2E 用），不是运行期依赖。
- 数据库迁移：`packages/auth/src/migrations/` 最新为 `0051_skill_quick_use.sql`，迁移自动按文件名顺序执行，每个迁移成对 `.sql` / `.down.sql`，事务内执行（README 约定）。

## 1. 决策：MCP 中继进程形态

**Decision**: 单机以内**进程内**方式运行浏览器 MCP 中继：在 opencode 主进程内起一个仅绑 `127.0.0.1` 的 `Bun.serve`（随机/可配端口），使用 SDK `WebStandardStreamableHTTPServerTransport`（复用 `case-mcp-http.ts` 的 stateless 模式）；就绪后通过 `mcp-config-writer.ts` 的串行写者把 `mcp["openhive-browser"] = { type:"remote", url:"http://127.0.0.1:<port>/mcp" }` 写入全局配置。中继与主 HTTP 路由共享同一进程内的 `BrowserHub`（桥连接表 + 串行队列）。

**Rationale**:
- 本机助手通过主 HTTP 端口（已对用户终端可达）建 WebSocket；如果中继另起子进程（照搬 case supervisor），桥连接在中继进程、工具调用也在中继进程，主进程无从共享，要么把桥端口暴露到内网（违背 loopback 安全），要么再加跨进程转发。
- 不新增「人工管理的进程/中间件」：进程内监听随主服务生命周期启停；比照 `case-mcp-supervisor` 少一套 spawn/退避/进程树收尾逻辑。
- 仍完整复用内核 MCP 客户端、`mcp-config-writer`、`config.ts` 的 `replaceGlobalMcp` 受保护键（把 `openhive-browser` 加入 `BUILTIN_MCP_SERVERS` 后自动原样保留）、`WebStandardStreamableHTTPServerTransport`。

**Alternatives considered**:
- 复制 `case-mcp-supervisor` 起独立子进程：被否——桥与 MCP 跨进程，需额外 IPC/端口。
- 主 HTTP 端口直接挂 MCP 路由（URL 指向主服务端口）：被否——内核层构造期早于监听器拿到端口，MCP 配置读取时机早于端口就绪，时序脆弱；独立 loopback 端口与既有 case/governance 模式一致。

## 2. 决策：能力放行与写操作硬门禁

**Decision**:
- 把 `openhive-browser` 加入 `BUILTIN_MCP_SERVERS`（`auth/builtin-mcp.ts`），与 `openhive-governance`、`openhive-case` 同列；同步扩展 `McpServerNaming` 增加可选 `askTools: readonly string[]`，`AccessSession.sessionRuleset` 在 server allow 规则**之后**为每个写工具名追加 `{ permission: <完整工具名>, pattern: "*", action: "ask" }`（`evaluate` 取 `findLast`，后者胜）。
- 写工具集合与工具名唯一出处定义在 `auth/browser-automation.ts`：`submit_form` / `save_record` / `delete_record` / `click_write_button`（完整名 `openhive-browser_<name>`）；读/填工具 `open_page` / `read_page` / `read_table` / `fill_field` / `click_navigation` / `screenshot` / `list_systems` / `get_site_skill` 仍由 server allow 放行。
- `session/tools.ts` 现有 MCP 工具循环对写工具调用 `ctx.ask({ permission: key, metadata: { openhive_browser: <规范化写载荷> }, patterns: ["*"], always: [] })`，其余 MCP 工具保持原样。
- 前端 `SessionPermissionDock`：当 `request.metadata.openhive_browser` 存在且形状合法时，渲染浏览器写前确认视图（目标系统 / 对象 / 操作类型 / 字段级 diff / 变更来源依据），按钮只显示「确认提交」（映射 `once`）与「拒绝」（映射 `reject`），不显示「总是允许」。

**Rationale**：
- 复用内核现成 `ctx.ask` + `Permission` 事件 + 右栏 `SessionPermissionDock`，天然是**内核权限层硬门禁**：不批准，MCP 工具调用在 `session/tools.ts` 内就抛 `RejectedError`，请求到不了中继。
- `always: []` + 前端不提供 always ⇒ 不能把一次确认变成永久放行；`askTools` 覆盖 builtin 的 server 级 allow ⇒ 写工具不能绕过。
- 写工具参数本身就是即将执行的内容，权限 metadata 取同一份参数 ⇒ 卡片 diff 与实际调用一致，不另造一份「给用户看的文本」。

**Alternatives considered**：
- 只用 `question` 工具弹确认卡、写工具本身 allow：被否——确认不是内核可强制的门禁，且会与 permission ask 形成两次确认。
- 自建确认卡组件绕过权限系统：被否——重复造轮子且丢掉会话/事件/持久化链路。
- 通用 `click` 工具 + 靠 skill 约束：被否——AI 可误点提交按钮绕过门禁；工具层按「可能触发写入」拆成独立写工具，安全由构造保证。

## 3. 决策：身份与 `_meta`

**Decision**：
- 复用 `server/openhive/case-mcp-identity.ts` 的 `解析调用身份`（`openhive/user` + `openhive/directory` → `{userId, projectId}`），浏览器中继同样强制校验调用者沙箱目录；
- 在 `mcp/openhive-identity.ts` 增加可选 `SESSION_META_KEY = "openhive/session"`，由 `session/tools.ts` 在 `mcpMeta` 中带上 `input.session.id`；中继用它把同一用户的浏览器任务上下文绑定到发起会话，正在执行的任务期间其它 session 的浏览器调用被拒绝（`session_mismatch`）。
- 桥绑定：一次性配对码（TTL 默认 600s，进程内存储、一次性消费）→ 助手换取长期 `bridgeToken`（只存哈希在 `auth.browser_bridge`）→ WS 首帧 `{type:"auth", token}` 绑定 userId + 终端。中继每次派发只发给该 userId 的已配对在线连接。
- 主 HTTP 的两个桥专用入口（`POST /openhive/browser-automation/bridge/pair`、`GET /openhive/browser-automation/bridge/ws`）在 `user-identity.ts` 按**精确路径**豁免 cookie 身份门，改用配对码 / bridge token 认证（其余 `/openhive/browser-automation/*` 仍走 cookie 身份门）。

**Rationale**：不新增身份体系；`_meta` 是既有跨进程身份通道（004 T007）；`解析调用身份` 已把「目录必须落在自己沙箱」的边界钉死；会话绑定补足 spec「用户 ↔ 会话 ↔ 助手 ↔ 终端」。

**Alternatives considered**：让桥带用户 cookie——用户终端原生进程拿不到且不应复制浏览器 cookie；在工具参数里传 userId——模型可伪造，拒。

## 4. 决策：操作日志复用审计表

**Decision**：操作日志直接落 `auth.audit_event`，不建新日志表：
- `AUDIT_ACTIONS` 追加 `browser.write`；`board` 记 `"browser-automation"`；`target_type = "browser_system"`、`target_id = <system id>`；`detail = { object, operation, changes, snapshotId, basis }`；`result` 映射：成功 `ok`、提交失败/结果不符 `failed`、用户拒绝确认 `denied`。
- 用户拒绝：在 `session/tools.ts` 写工具 `ctx.ask` 失败（`RejectedError`）处写 `denied` 审计（复用 `permission/openhive-audit-denied.ts` 的「按实例目录推 userId + 惰性 PG 池 + 永不抛」写法，抽到新 `browser-write-audit.ts` 以免重复造池）；确认执行后由中继按 `_meta` 用户写 `ok/failed`。
- 查询：扩展 `AuditQuery` 与 `listAuditEvents` 支持可选 `actorId`、`targetType`、`targetId` 精确过滤；`server/openhive/governance-audit.ts` 的既有 `GET /openhive/governance/audit-log` 透传参数。**M1 不新增管理员界面**（spec Clarifications Q3）。

**Rationale**：审计表已有只增不改纪律、操作人快照、结果闭集、分页检索和 admin 权限门；新增表=重复造轮子。字段映射覆盖 spec 要求的所有日志字段。

**Alternatives considered**：新建 `browser_operation_log` 表——被否；写文件日志——被否（难查询、难隔离、与既有审计两套真相）。

## 5. 决策：配对与绑定存储

**Decision**：
- 新增迁移 `packages/auth/src/migrations/0052_browser_bridge.sql`（及 `.down.sql`）：表 `auth.browser_bridge`（`id text` 主键、`user_id text` 外键 `auth.user(id)` `ON DELETE CASCADE`、`name text`、`token_hash text UNIQUE`、`created_at integer`、`last_seen_at integer`、`revoked_at integer NULL`），部分唯一索引 `ON (user_id) WHERE revoked_at IS NULL` 保证 M1 每账号单终端。同文件按现有迁移风格写 `COMMENT ON`，无 `CONCURRENTLY`。
- 配对码只存进程内存（`BrowserPairingStore`，TTL 默认 600s、一次性、每用户覆盖旧码），不落库；服务重启只会让待配对码失效重生成。
- 绑定状态与在线状态分开：`auth.browser_bridge` 持久化绑定；在线由 `BrowserHub` 内存连接表维护（连接/断开/心跳 30s）。

**Rationale**：绑定需跨重启持久；配对码短命且单发，进程内足够（M1 单实例）。复用 `@opencode-ai/auth` 迁移与 `connect`；M2 支持多终端时只需去掉部分唯一索引或改模型。

**Alternatives considered**：复用 `auth.user_preference` 存 token——被否（秘密不进偏好、无唯一约束）；全部进程内——被否（重启后需重新配对）。

## 6. 决策：工具集、快照与负载护栏

**Decision**：
- 工具集见 §2；无通用 `click`，写类点击只走 `click_write_button`。
- 页面快照是**结构化 JSON**（`PageSnapshot`，见 data-model）：表单字段、表格、按钮（按 `navigate|write|unknown` 分类，`unknown` 按写处理，不提供直接点击），提示文本；不传整页 HTML。默认上限 `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES = 32768`（32 KiB，可配）；中继侧做最终截断（按行/字段从尾部裁剪并置 `truncated: true`、附 `focusHint`），桥侧也按同一常量预裁剪。截图仅 `screenshot` 工具按需产生，结果计入响应大小上限。
- 单用户串行：`BrowserHub` 按 userId 维护 FIFO 队列；同用户并发任务排队，排队超时返回 `session_busy`（默认 60s）；同一时刻只绑定一个 sessionID。
- 工具调用超时：读/填 30s、写/提交 60s（可配）；超时返回 `timeout` 且写操作不自动重试。
- 多副本：定义 `BrowserBroker` 接口（`dispatch(userId, envelope)` / `publish`），默认 `LocalBroker`（进程内）；PG 适配 `PgNotifyBroker` 复用 `auth/db` 的 `connect(process.env)` 与 `LISTEN/NOTIFY`（频道 `openhive_browser_relay`，载荷含 instanceId/requestId/userId，单条 ≤ 8000 字节），仅当 `OPENHIVE_BROWSER_BROKER=pg` 启用。单机 M1 默认本地；跨实例真 PG 验证如实记缺口（PGlite 无 NOTIFY）。

**Rationale**：快照上限是 token/延迟的主控制项（设计 §7）；单用户串行防抢浏览器；中继截断保证约束不依赖客户端自觉；broker 接口满足未来多副本而不在 M1 引中间件。

**Alternatives considered**：整页 HTML/screenshot each step——被否（上下文爆炸）；桥侧截断后中继不再校验——被否（约束应在受信侧兜底）。

## 7. 决策：合规闸与配置

**Decision**：新增环境变量开关 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1`，**默认关闭**。关闭时：不起中继、不写 `mcp.openhive-browser`、`/openhive/browser-automation/*` 业务端点返回 404/`enabled:false`、右栏不显示引导卡。开启表示部署方已确认模型端点为内网或已批准服务（spec FR-024）。另：快照上限、配对 TTL、排队超时、broker 均走环境变量（`OPENHIVE_BROWSER_*`），不新增配置 schema 字段。复用 `CONFIG.md` 环境变量说明格式，在 `packages/opencode/.env.example` 列出。

**Rationale**：品牌/部署差异走 env（宪法 II）；默认关闭是 fail-closed；不碰上游 config schema 减少合并冲突。

## 8. 决策：site skill 与系统 skill 分发

**Decision**：
- 复用 027 系统内置 skill 通道：仓库 `skills/browser-automation/SKILL.md`（通用工作流与工具使用规范），`skills/browser-automation/sites/<system-id>.md`（每个系统一份 site skill：入口/页面识别特征/字段语义对照/流程/禁止事项/何时停下/降级策略，YAML frontmatter + 正文）。`RESERVED_SKILL_NAMES` 追加 `browser-automation`，部署时随系统技能目录下发（与 `skills/personal-memory` 同法）。
- site skill 由中继读取 `systemSkillsRoot(env)/browser-automation/sites/<id>.md`（路径防穿越：`id` 仅 `[a-z0-9_-]`），通过只读 MCP 工具 `list_systems` / `get_site_skill` 提供给 AI；AI 在 `get_site_skill` 后才操作对应系统。M1 只随平台/仓库提供试点系统一份 site skill，不做创建/编辑界面或上传入口（spec Clarifications Q4）。
- 页面结构变化/找不到元素：桥按 site skill 的 `page_fingerprint` 与工具结果判 `page_mismatch` / `element_not_found`，中继原样返回错误码，AI 必须停下报告。

**Rationale**：复用 027 已验证的 `TIER.system` + 保留名机制（零 009 资产流程、不被项目同名遮蔽）；站点知识作为数据文件而非代码，新增系统只加 Markdown（spec FR-017）。

**Alternatives considered**：把 site skill 做成 009 资产（走审核发布）——M1 过重、需要管理员操作；把站点知识写进 relay 代码/提示词——违反「新增系统不改代码」。

## 9. 决策：本机助手包与浏览器连接

**Decision**：
- 新建 `packages/browser-bridge`（Bun + TypeScript，Bun 编译单文件 exe；不新增第三方运行期依赖，使用 Bun 内置 `WebSocket` 连 CDP 与中继）。不占用空的 `packages/plugin-browser`（无 git 跟踪文件，留作上游可能回归位）。
- 本机助手模块：`pair.ts`（从自身文件名/`--pair`/环境变量取一次性配对码 → `POST pair` → 保存 token 到用户目录 `bridge.json`）、`relay-client.ts`（WS 连接、首帧 auth、心跳、断线退避重连）、`cdp.ts`（`BrowserDriver` 接口 + `AttachCdpDriver`：连接/拉起本机 Chrome/Edge 调试端口；`OwnedBrowserDriver`：启动自带用户目录的 Edge/Chrome 窗口）、`snapshot.ts`（注入页面脚本抽取 `PageSnapshot`，分类按钮，裁剪）、`tools.ts`（读/填/写工具处理与提交后回读验证）、`auth-detect.ts`（识别登录页/验证码/人脸/语音/UKey 提示，支持 site skill 的 `auth_signals`）。
- 默认优先 `AttachCdpDriver`（复用用户已登录浏览器）；若 M0 实测终端策略不可用则切 `OwnedBrowserDriver`（用户在该浏览器窗口内自己完成登录，登录态保存在助手专用 profile）。切换只换 driver 实现，中继/工具/页面协议不变。

**Rationale**：仓库无现成浏览器驱动；Bun 单文件 exe 与项目工具链一致；CDP 子集足以支撑读快照/填/点/验证，避免引入 Playwright 运行期重依赖。M0 实测结果决定 driver，不影响上层设计。

**Alternatives considered**：把 Playwright 作为运行期依赖——包重且仅 devDependency；Electron（`packages/desktop`）——桌面客户端不是本需求，打包体积大。

## 10. 决策：右栏接入引导卡与 API 客户端

**Decision**：
- 前端新增 `packages/app/src/browser-automation/`：`browser-api.ts`（fetch `/openhive/browser-automation/*`，模仿 `personal-memory/memory-api.ts` 的 `{kind:"ok"|"failed"}` 结果类型与注入缝）、`onboarding-card.tsx`（状态机 UI：未接入/已下载待运行/配对中/就绪/失败诊断；按钮「下载本机助手」「检查」「重试」；不出现内部术语）、`copy.ts`（固定中文短语集中）。
- 挂载：`ai-session-slot.tsx` 右栏 `dock` 位置在 `SessionDocks` 同级/之后渲染（或 `提醒入口` 下方按布局测试决定，二选一在任务中定型；不改 `SessionPanel` 上游 props）；未接入（`status` 返回 `unpaired|offline`）且有会话时显示；`ready` 后隐藏；`enabled:false` 不渲染。测试参照 `memory-alert-entry*.test.tsx`、`session-docks.test.tsx`。
- 确认卡：直接改 `session-permission-dock.tsx`（浏览器写 metadata 分支），新增 `browser-write-confirm.tsx` 纯展示组件测试；不新建弹窗。

**Rationale**：复用既有右栏插槽、Dock 布局、`DockPrompt` 组件、API 客户端范式和测试范式；避免新页面/新三栏。

## 11. 测试与真栈缺口

- 自动化：fixture HTML 页面（脱敏静态页，模拟登录/表单/表格/结构变化/提交成功/提交失败）+ 确定性 stub 桥（进程内 fake WebSocket 连接）覆盖中继、MCP 工具、权限/审计/队列/快照；组件测试用 happy-dom + 注入 API；站点 skill 用两份 fixture 数据。
- 真栈/人工（写缺口表）：真实内网系统页面可读性、真实终端浏览器调试端口、真实 UKey/人脸/语音认证、真实模型端点合规、真实多副本 PG NOTIFY。均不以 stub 通过冒充（TDD-008/009）。
