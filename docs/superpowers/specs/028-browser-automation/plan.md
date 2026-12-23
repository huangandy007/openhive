# Implementation Plan: 内网系统浏览器自动化

**Branch**: `028-browser-automation` | **Date**: 2026-12-23 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/028-browser-automation/spec.md`（已澄清修订版）

**Note**: 本文件由 `/speckit-plan` 生成（此前只有 setup-plan 复制的模板，无既有 plan）。Phase 0 研究结论见 [research.md](./research.md)；Phase 1 设计见 [data-model.md](./data-model.md)、[contracts/](./contracts/)、[quickstart.md](./quickstart.md)。本阶段**不创建 tasks.md、不改源码、不提交**。

---

## Summary

让民警在 openhive 对话里用自然语言完成内网/专网业务系统的重复网页操作（打开、读、理解、填、新增/修改/删除并提交），同时守住「认证本人完成、写操作必须本人确认、多租户隔离、系统压力可控、不碰核心上游稳定性」五条底线。

**技术路径（复用优先）**：

- **浏览器能力走内核原生 MCP，不新造工具框架**：复用 `packages/opencode/src/mcp/*`（remote MCP 客户端、`_meta` 身份注入 `openhive/user`+`openhive/directory`、`McpCatalog.toolName` 命名）；新增唯一 MCP server `openhive-browser`，**进程内**起 loopback HTTP MCP（复用 `case-mcp-http.ts` 的 `WebStandardStreamableHTTPServerTransport` 无状态模式），经 `mcp-config-writer.ts` 串行写进全局配置（`BUILTIN_MCP_SERVERS` 受保护键自动保留），不新增子进程/中间件。
- **写操作硬门禁复用内核权限链**：`session/tools.ts` 现有 MCP 工具循环本就对每个 MCP 工具 `ctx.ask`；只对 4 个写工具传 `metadata.openhive_browser`（字段级 diff）且 `always: []`；capability 通过 `AccessSession.sessionRuleset` 新增的 `askTools` 对写工具显式发 `ask`（读/填放行）；前端 `SessionPermissionDock` 依据该 metadata 渲染「确认提交 / 拒绝」确认卡——不新造确认卡流程、不新造权限系统。
- **本机助手 ↔ 服务端**：主 HTTP 端口新增 WebSocket 路由（复用 PTY 的 `HttpServerRequest.upgrade` + `WebSocketTracker` 模式），桥主动外连并用配对码换 bridge token；进程内 `BrowserHub` 按 `_meta` 用户路由并串行单任务。
- **身份与会话**：复用 `case-mcp-identity.ts` 的 `解析调用身份`（`_meta` 用户 + 沙箱目录）；`openhive-identity.ts` 加可选 `openhive/session` 把任务绑定到发起会话；`user-identity.ts` 只对 pair/ws 两个精确路径豁免 cookie 门，内部用配对码 / token 认证。
- **操作日志复用审计表**：写 `auth.audit_event`（新增 `browser.write` 动作；`board=browser-automation`、`target_type=browser_system`、`target_id=<system>`、`detail` 含 object/operation/changes/snapshotId/basis；`ok/failed/denied`），不建新日志表；扩展既有 `GET /openhive/governance/audit-log` 的 `actorId/targetType/targetId` 过滤，M1 不做管理员界面。
- **配对/绑定**：新增最小迁移 `0052_browser_bridge.sql`（`auth.browser_bridge` 单表，部分唯一索引保证 M1 每账号单终端）；配对码只进程内存、一次性、TTL 默认 600s。不引入新中间件。
- **site skill 复用 027 系统内置 skill 通道**：仓库 `skills/browser-automation/SKILL.md` + `sites/<system>.md`，走 `OPENHIVE_SYSTEM_SKILLS_ROOT` / `TIER.system` / `RESERVED_SKILL_NAMES`；中继以只读工具 `list_systems` / `get_site_skill` 提供；新增系统只加 Markdown 不改代码。
- **本机助手**：新建 `packages/browser-bridge`（Bun 编译绿色单文件 exe，零新运行期依赖），驱动本机浏览器（优先连接本机 Chrome/Edge 调试端口，M0 不可用则切换助手自带浏览器窗口 driver）；工具按「只读 / 可逆填写 / 写操作」三类暴露，**不提供通用 click**，写类只走 4 个写工具。
- **前端接入引导**：新增 `packages/app/src/browser-automation/`（API 客户端 + 引导卡 + 固定文案），挂在 `ai-session-slot.tsx` 右栏既有槽位；复用 `DockPrompt`、`personal-memory/*` 组件/测试范式与主题变量；不新增页面/弹窗/菜单。
- **合规闸**：`OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 默认关闭（配置走 env，fail-closed，不碰上游 config schema）；快照上限默认 32 KiB（env 可配，中继二次截断兜底）。

---

## Technical Context

**Language/Version**: TypeScript（Bun monorepo，`bun@1.4.4`，SolidJS 1.9.10 + Vite 7.1.4 + Tailwind CSS v4，Hono 4.10.7 + Effect 4.0.0-beta.83 + Drizzle ORM 1.0.0-rc.2）；本机助手为 Bun 编译的单文件可执行程序（Bun + TypeScript，零第三方运行期依赖）。

**Primary Dependencies**（全部复用现有 + 新增包仅用 Bun 内置能力）:
- `@opencode-ai/auth`：`builtin-mcp.ts`（内建 MCP 名单）、`audit.ts`（`recordAuditEvent` / `listAuditEvents` / `AUDIT_ACTIONS`）、`db.connect`、`user`（`usersByIds`）、`workspace`（`assertSafeUserId` / `workspaceRoot`）、迁移 `packages/auth/src/migrations/0052_browser_bridge.sql`。
- `@opencode-ai/core`：`User.Service`、`AccessSession.sessionRuleset`（消费 `askTools`）、`skill/reserved.ts`、`Permission`（`evaluate` / `ask` / `reply` 既有链路）。
- `@opencode-ai/schema`：`Permission`（`metadata`）、`Question`、`Session` 既有 schema（不改 schema 字段）。
- `@opencode-ai/sdk` / `packages/app`：`PermissionRequest`、`SessionDocks`、`DockPrompt`、`ai-session-slot` 槽位；`personal-memory/memory-api.ts` / `memory-alert-entry*.tsx` / `memory-confirm-card.tsx` 作为组件与测试范本。
- opencode 内核：`mcp/index.ts`、`mcp/catalog.ts`、`mcp/openhive-identity.ts`、`session/tools.ts`、`server/openhive/case-mcp-http.ts`、`case-mcp-identity.ts`、`server/openhive/access.ts`、`server/openhive/audit.ts`、`permission/openhive-audit-denied.ts`、`server/openhive/governance-audit.ts`、`server/openhive/mcp-config-writer.ts`、`server/routes/instance/httpapi/websocket-tracker.ts`、`server/routes/instance/httpapi/handlers/pty.ts`（upgrade 范式）、`server/routes/instance/httpapi/server.ts`、`middleware/user-identity.ts`。
- 第三方：`@modelcontextprotocol/sdk`（已有，`server/index.js` + `webStandardStreamableHttp.js`，同 case-mcp）；**不新增 npm 依赖**（桥用 Bun 内置 `WebSocket`/`fetch`/`Bun.serve`/`Bun.build --compile`）。

**Storage**:
- 持久化：`auth.browser_bridge`（0052 迁移：`id/user_id/name/token_hash/created_at/last_seen_at/revoked_at`，部分唯一索引 `user_id WHERE revoked_at IS NULL`）。操作日志写既有 `auth.audit_event`；无其他新表。
- 进程内：配对码（TTL/一次性）、`BrowserHub`（用户→在线连接、单用户 FIFO 队列、active sessionId、pending calls）、中继 loopback 监听（随主服务启停）。
- 文件：site skill `skills/browser-automation/sites/<system-id>.md`（部署到系统技能目录）；桥本地 token 存用户目录 `openhive-browser-bridge/bridge.json`。

**Testing**:
- 后端/共享：`cd packages/auth && bun test ...`、`cd packages/core && bun test ...`、`cd packages/opencode && bun test test/browser-automation/`；桥：`cd packages/browser-bridge && bun test`；前端：`cd packages/app && bun test src/browser-automation/ ...`；门禁：`bun run lint`、`bun run typecheck`（仓库根）。
- TDD 契约（TDD-001..010）：FR-001..FR-028 每条至少一条自动化用例、编号入用例名；覆盖校验测试；先红后绿；变异验证；独立测试；分层（单元/组件/集成/skill 夹具/真栈人工/契约权限）；断言固定短语与结构化字段；**脱敏 fixture 页面 + 确定性桩，不联网/不调真实模型/不碰真实内网系统**；真实终端/真实模型/真实内网系统/真实认证/真实多副本 PG 验证如实记缺口表。

**Target Platform**: 平台服务端 Linux（可配 `/workspaces`、`/assets`），开发/测试 Windows 10 兼容；用户终端 Windows 桌面为主（绿色 exe，普通用户权限，可开机自启）；前端为平台既有浅色中文 SolidJS 桌面 Web。

**Project Type**: Bun monorepo 全栈 Web 功能（后端 `packages/opencode` + 共享 `packages/auth` / `packages/core` + 前端 `packages/app` + 新增本机助手 `packages/browser-bridge` + 仓库技能包 `skills/browser-automation/`）。

**Performance Goals**:
- 页面快照：单次序列化 ≤ `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES`（默认 32 KiB）；中继二次校验截断；截图仅按需。
- 单用户任务串行 FIFO；工具调用超时读/填 30s、写 60s（env 可配）；排队等待上限默认 60s（超时 `session_busy`）。
- 中继只做 JSON 转发与身份/队列/截断校验；服务端不运行 headless 浏览器（不增加每用户 Chrome 内存/CPU）；每用户一条 WS 长连接 + 心跳 30s。
- 注册到内核的 MCP 工具数量固定（约 12 个），不随系统数量增长。

**Constraints**:
- 宪法 I：最小化上游冲突——对既有文件只做「加」式最小 diff 并标「【保留的定制 · 同步上游时不要丢】」，不碰 `sql.ts` 等高频文件；不新增迁移以外 DB 改动、不做顺手重构。
- 宪法 II：品牌化/部署开关走 env（`OPENHIVE_BROWSER_*`），不硬编码、不新增 config schema。
- 宪法 III/IV：隔离与权限下沉执行层——身份只从 `User.Service` / `_meta` 取；中继/工具层做身份门 + 绑定校验 + 会话绑定 + 形状校验；写工具由内核权限 ask 硬拦；不靠前端隐藏。
- 宪法 V：侵入是「加」不是「改」。
- 安全底线：不存账号密码/强认证凭据；不提供通用 click/任意 JS；写工具参数即确认卡内容；`always:[]` 不允许持久放行；`auth_required`/结构不符/结果不符一律停下不猜不重试。
- 合规：默认关闭；开启前部署方确认模型端点为内网或已批准服务（FR-024）；页面内容不进公网模型。实现以 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 作为唯一运行期门控，**不做运行期端点审批/探测**；现场合规由部署验收并记缺口表。
- 范围：M1 = 1 试点系统 + 每账号单终端 + 用户引导下载运行 + 已在线已配对跳过下载；M2 = 第二系统通用性、多终端、IT 零接触预装、监控接入、异常打磨；本期不做见 spec Out of Scope。
- 任务/页面口径（fix wave2 对齐）：FR-005 的在线/配对/登录态检查落在**首次浏览器操作类工具调用**（本地 `list_systems`/`get_site_skill` 除外）与接入引导卡片 `GET status`；登录态在首次读/操作页面时由 `auth_required` 判定。FR-020 的 M1 为每账号单终端，一次任务固定作用于该终端与当前标签页、不漂移；多终端绑定/选定归 M2。

**Scale/Scope**:
- 目标场景：约十来个内网系统（半固定流程）；单实例几十到几百在线用户、每用户 0/1 条 WS 长连接；每任务典型 5–20 步；快照默认 ≤32 KiB。
- 覆盖 8 个 P1 用户故事（M1/M2 边界见 spec Clarifications）；28 条 FR、12 条 SC、TDD-001..010；只交付 M1 范围及其独立测试，M2 不阻塞 M1。

---

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### Phase 0 前检查

| 宪法条款（`../.specify/memory/constitution.md` v1.3.1） | 判定 | 说明 |
|---|---|---|
| 边界：持续合并 upstream；非公有云 SaaS；**禁 WebSocket/CRDT/presence 用于实时协同**；非移动端 | ✅ PASS | 本功能不使用实时协同（无 CRDT/presence/共享编辑）；WS 仅用于「用户终端本机助手↔服务端」单向控制通道，属「非协同用途」（同 025 语音侧车先例）；内网 Web；桌面端 |
| 核心原则 I：最小化上游合并冲突（禁侵入 `sql.ts` 等高频文件） | ✅ PASS | 不改 `sql.ts`；只对既有文件加小片段并标保留定制；新增独立模块/包；不改上游 MCP 协议/schema 字段 |
| 核心原则 II：品牌化走配置 | ✅ PASS | 开关/上限/路径/ broker 全部 env；无品牌硬编码 |
| 核心原则 III：物理隔离优先（OS 权限 + 每用户独立 db） | ✅ PASS | `auth.browser_bridge` 按 `user_id` 外键隔离；中继按 `_meta` 用户 + 沙箱目录 + bridge token 绑定路由；桥只存在用户终端、不存凭据 |
| 核心原则 IV：权限下沉执行层（工具清单过滤 + 执行鉴权 + DB GRANT/RLS） | ✅ PASS | capability 显式 `askTools` 写工具 + 内核 `ctx.ask` 硬门禁；中继身份门/会话绑定/参数形状校验；操作审计复用 `auth.audit_event`；前端不承担安全判定 |
| 核心原则 V：侵入是「加」不是「改」 | ✅ PASS | 新目录 `server/openhive/browser-*`、`packages/browser-bridge`、`skills/browser-automation`、`packages/app/src/browser-automation`；既有文件只加分支/字段/常量/路由项 |
| 架构：Bun monorepo；前端不 import 后端内部；数据两条轴 | ✅ PASS | 桥独立包；前端只走 HTTP 契约与既有 SDK；浏览器数据/日志不进每用户 SQLite 业务表，审计走既有 PG |
| 禁止模式 | ✅ PASS | 不改 `sql.ts`、不硬编码品牌、不用前端隐藏代替权限、不信任模型 SQL、不把业务数据塞 SQLite、不混合重构与功能 |
| 质量门禁 | ✅ PASS | 受影响 package `bun test` + `bun run lint` + `bun run typecheck`；隔离测试：跨用户 `_meta`/目录/配对码必须被拒 |
| 治理：plan 含 Constitution Compliance | ✅ PASS | 见下节 |
| 前端设计系统：真理来源 `openhive-DESIGN.md` + `theme.css`；SolidJS 换皮（禁 React）；浅色、仅中文；薄界面 + 厚 skill；三栏 | ✅ PASS | 复用右栏既有槽位与 `DockPrompt`/主题变量；新增元素用现有 token；固定中文短语集中 `copy.ts`；不改三栏与导航；不新增弹窗/页面 |
| TDD 纪律 | ✅ PASS（流程承诺） | 本阶段只出 plan；实现期按 TDD-001..010 先红后绿与变异验证，commit 后等待 |

**Gate 结论**：Phase 0 前无违反项，无需例外。

### Phase 1 后复核

| 检查点 | 判定 | 说明 |
|---|---|---|
| 是否改了 core `sql.ts` 或高频文件？ | ✅ 否 | 仅 `core/src/access/session.ts`（加可选 `askTools`）、`core/src/skill/reserved.ts`（加保留名）；其余为 opencode/auth/app 的低频定制文件 |
| 是否用前端隐藏替代权限？ | ✅ 否 | 写门禁在 capability + `Permission.ask`；中继身份门在服务端；前端确认卡只是展示 |
| 是否新增子进程/中间件/运维步骤？ | ✅ 否 | 中继进程内 loopback 监听随主服务启停；无新中间件；PG broker 为可选未来开关 |
| 是否重复造轮子？ | ✅ 否 | 复用 MCP 客户端/配置治理/capability/权限 ask/dock/审计表/WS upgrade/系统 skill/提醒卡范式（详见「Reuse First 清单」） |
| 是否把业务数据塞进每用户 SQLite？ | ✅ 否 | 操作日志在 `auth.audit_event`；绑定在 `auth.browser_bridge`；页面快照只在内存/工具结果中按上限流转 |
| 是否引入实时协同 / 公网暴露？ | ✅ 否 | WS 仅本机助手↔服务端控制通道；中继 MCP 只绑 `127.0.0.1`；桥 token 认证 |
| 是否越出 M1 范围（IT 零接触、多终端、管理界面、批量确认）？ | ✅ 否 | 均不实现；契约中标注「M2/后续」 |
| 模型合规开关是否默认关闭？ | ✅ 是 | `OPENHIVE_BROWSER_AUTOMATION_ENABLED` 未设即关；关闭时不起中继、不写配置、端点 404、卡片不渲染 |
| 是否违反「仅做要求范围内」？ | ✅ 否 | 未新增 spec 之外的页面/菜单/表/依赖 |

**复核结论**：通过，无违例。

### Constitution Compliance（自查段）

- **I. 最小化上游合并冲突**：✅ 对既有文件仅「加」式小 diff：`auth/{builtin-mcp,audit}.ts`、`core/src/access/session.ts`、`core/src/skill/reserved.ts`、`opencode/src/mcp/openhive-identity.ts`、`opencode/src/session/tools.ts`、`opencode/src/server/openhive/{access,governance-audit}.ts`、`opencode/src/server/routes/instance/httpapi/{server.ts,middleware/user-identity.ts}`、`app/src/pages/session/composer/session-permission-dock.tsx`、`app/src/ai-session/ai-session-slot.tsx`；全部标「【保留的定制 · 同步上游时不要丢】」；新增模块独立成文件；不碰 `sql.ts`、不改 schema 字段、不新增第三方依赖。
- **II. 品牌化走配置**：✅ 开关/上限/TTL/队列/broker/助手路径均 env；无硬编码品牌/环境值。
- **III. 物理隔离优先**：✅ 每用户一行绑定 + FK 级联；中继按 `_meta` 用户 + 沙箱目录（`解析调用身份`）+ bridge token 绑定派发；token 只存哈希；桥只存本人 token 于用户目录。
- **IV. 权限下沉执行层**：✅ 写工具 capability 显式 `ask` + 内核 `ctx.ask` 硬门禁 + 中继身份/会话/形状校验 + 审计；不依赖模型自觉；`always:[]` 与前端无 always 按钮防持久放行；桥不暴露通用 click/JS 执行。
- **V. 侵入是「加」不是「改」**：✅ 新模块为主；既有文件仅接线/新增可选参数/常量/分支。
- **架构与数据轴**：✅ 前端不 import 后端内部；桥独立 package；操作日志走 `auth.audit_event`；无业务数据进 SQLite。
- **禁止模式**：✅ 未触发。
- **前端**：✅ SolidJS + 既有主题变量 + 既有右栏槽位/Dock 组件；仅中文；不新增页面/导航/弹窗。
- **范围**：✅ 仅 M1 范围；M2/Out of Scope 项不实现、不注册路由、不产生 UI/审计。

---

## Reuse First 清单（既有实现 → 适配方式；禁止重复造轮子）

| 需求 | 已有实现（文件） | 本方案如何复用/适配 | 是否新建 |
|---|---|---|---|
| 浏览器工具接入内核 | `opencode/src/mcp/index.ts`、`session/tools.ts`、capability/remote MCP | 新增唯一 remote MCP server 条目 `openhive-browser`；由内核既有 MCP 客户端自动连接；不改建工具框架 | 仅新增 server 配置与工具定义 |
| MCP 身份（用户/目录） | `mcp/openhive-identity.ts`、`server/openhive/case-mcp-identity.ts` | 复用 `_meta` 注入与 `解析调用身份`；加可选 `openhive/session` 键 | 仅加一个键 |
| 内建 MCP 服务治理（受保护配置键、capability 放行） | `auth/builtin-mcp.ts`、`config.ts` `replaceGlobalMcp`、`server/openhive/access.ts`、`core/src/access/session.ts` | 把 `openhive-browser` 加入 `BUILTIN_MCP_SERVERS`；`McpServerNaming` 加可选 `askTools` 在 allow 后追加写工具 ask 规则 | 不新建治理机制，只加一个可选字段 |
| 内建 MCP HTTP 服务传输 | `server/openhive/case-mcp-http.ts`（SDK `WebStandardStreamableHTTPServerTransport`） | 复用同一无状态每请求建 server 模式与关闭时机；进程内 `Bun.serve` 仅绑 `127.0.0.1` | 新建 `browser-relay-http.ts`（因生命周期/依赖不同），不复制 SDK 使用方式 |
| 配置写入串行化 | `server/openhive/mcp-config-writer.ts`（`串行写Effect`） | 中继启动就绪后走同一个串行写者写 `mcp["openhive-browser"]` | 复用 |
| 写操作确认与硬门禁 | `session/tools.ts` 既有 `ctx.ask`；`Permission.ask`/事件；`app/.../session-dock.tsx`/`session-permission-dock.tsx` | 仅写工具传 `metadata.openhive_browser` + `always: []`；权限 dock 加 metadata 分支渲染 diff 卡（确认提交/拒绝） | 新建纯展示子组件 `browser-write-confirm.tsx`，不新建确认流程 |
| 用户消息/问题卡（不新增） | `SessionQuestionDock`、`DockPrompt`、`Question` 工具 | 不使用新弹窗；确认卡复用 `DockPrompt` 布局；`Question` 工具保持不动 | 复用 |
| 长连接（桥控制通道） | `handlers/pty.ts` 的 `request.upgrade`、`websocket-tracker.ts`、`WebSocketTracker.register` | 新路由用同一 upgrade 模式与关闭收尾 | 新建路由文件，复用底座 |
| 用户身份与路由豁免 | `User.Service`、`user-identity.ts` 精确路径豁免、`AuthGateway` | 仅对 `bridge/pair`、`bridge/ws` 加精确豁免，内部用配对码/token 认证 | 不新建认证系统 |
| 数据库迁移/审计 | `auth/src/migrations/*`、`auth/src/audit.ts`、`server/openhive/audit.ts`、`governance-audit.ts` | 新增迁移 `0052` 一表；操作日志写既有 `auth.audit_event`；查询扩展既有 `AuditQuery`+既有路由参数 | 不新建日志表/查询页 |
| 一次性凭据存储模式 | `auth/src/token.ts`（JWT/HMAC）、`auth/src/password.ts`（哈希） | 配对码进程内 TTL；bridge token 只存 SHA-256（沿用 auth 的节点 crypto 用法） | 新增小模块 `browser-bridge.ts` |
| 系统内置 skill 分发 | 027：`systemSkillsRoot`、`TIER.system`、`RESERVED_SKILL_NAMES`、`skills/personal-memory/` | 仓库 `skills/browser-automation/`；保留名追加 `browser-automation`；同法部署 | 新增 skill 目录，不新建 skill 系统 |
| 右栏卡片/提醒入口/API 客户端/固定文案 | `personal-memory/{memory-api,memory-alert-band,memory-alert-entry-connected,memory-confirm-card,memory-copy}.tsx` | 仿其注入缝/三态/固定文案/测试范式实现引导卡与确认展示 | 新组件 `browser-automation/*`，不新建页面 |
| 启用开关 | 025 语音 `OPENHIVE_VOICE_ENABLED` 等 env 先例 | `OPENHIVE_BROWSER_AUTOMATION_ENABLED` 默认关；端点/中继/卡片同时受控 | 无 |
| 浏览器驱动 | 仓库无既有实现（`packages/plugin-browser` 为空目录，未跟踪） | 新建 `packages/browser-bridge`，用 Bun 内置 WS 实现最小 CDP 子集；不引 Playwright 运行期依赖 | 新建包（已论证无现成轮子） |

---

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/028-browser-automation/
├── spec.md
├── plan.md                 # 本文件
├── research.md             # Phase 0
├── data-model.md           # Phase 1
├── quickstart.md           # Phase 1
├── contracts/
│   ├── http-api.md
│   ├── bridge-protocol.md
│   └── mcp-tools-and-permissions.md
└── checklists/requirements.md
```

### Source Code（新增 + 最小改动）

```text
# 共享（auth）
packages/auth/src/
├── browser-automation.ts          # 新：常量单一出处（server 名、工具名/写工具集、TTL、上限、环境变量名）
├── browser-bridge.ts              # 新：绑定表 CRUD/哈希校验/配对事务（复用 connect/migrate）
├── audit.ts                       # 改：AUDIT_ACTIONS 加 browser.write；AuditQuery/listAuditEvents 加 actorId/targetType/targetId
├── builtin-mcp.ts                 # 改：BROWSER_MCP_SERVER + 加入 BUILTIN_MCP_SERVERS
└── migrations/
    ├── 0052_browser_bridge.sql    # 新表 auth.browser_bridge + 部分唯一索引
    └── 0052_browser_bridge.down.sql

# 共享（core）
packages/core/src/
├── access/session.ts              # 改：McpServerNaming.askTools；sessionRuleset 追加 ask 规则
└── skill/reserved.ts              # 改：RESERVED_SKILL_NAMES 追加 browser-automation

# 内核（opencode）
packages/opencode/src/
├── mcp/openhive-identity.ts       # 改：可选 SESSION_META_KEY
├── session/tools.ts               # 改：浏览器写工具 ask metadata/always:[]；写工具拒绝审计；mcpMeta 带 session
├── permission/browser-write-audit.ts # 新：用户拒绝写审计（复用 openhive-audit-denied 惰性池/目录推 userId 模式）
├── server/openhive/
│   ├── browser-relay.ts           # 新：BrowserHub（连接表/串行队列/session 绑定/派发）+ 中继服务
│   ├── browser-relay-http.ts      # 新：loopback HTTP MCP（复用 case-mcp-http 的 SDK 传输模式）+ 配置补丁
│   ├── browser-mcp-server.ts      # 新：MCP Server 工具定义（~12 工具、结构化错误、身份门）
│   ├── browser-automation.ts      # 新：HTTP 路由（status/pairing-codes/download/pair/ws）
│   ├── browser-pairing.ts         # 新：进程内配对码存储（TTL/一次性）
│   ├── browser-audit.ts           # 新：写工具执行审计（复用 auth/audit）
│   ├── browser-broker.ts          # 新：BrowserBroker 接口 + LocalBroker + 可选 PgNotifyBroker
│   ├── access.ts                  # 改：mcpServerNaming 对 browser server 填 askTools
│   ├── governance-audit.ts        # 改：透传 actorId/targetType/targetId
│   └── ...
├── server/routes/instance/httpapi/
│   ├── server.ts                  # 改：挂载 OpenhiveBrowserAutomation.routes + 启动中继层（受 env 控制）
│   └── middleware/user-identity.ts # 改：精确豁免 bridge/pair 与 bridge/ws
└── skill/index.ts                 # 复用既有 TIER.system 逻辑（不改，或仅注释）

# 本机助手（新包）
packages/browser-bridge/
├── package.json                   # 私有包；无新第三方运行期依赖
├── src/{index,pair,relay-client,cdp,snapshot,tools,auth-detect,constants}.ts
└── test/*.test.ts                 # 配对码文件名解析、快照裁剪、写分类、协议信封

# 系统技能（仓库，随部署下发）
skills/browser-automation/
├── SKILL.md                       # 通用工作流/工具规范/停下规则
└── sites/<pilot-system>.md        # 试点系统 site skill（新增系统只加文件）

# 前端（app）
packages/app/src/
├── browser-automation/
│   ├── browser-api.ts             # 新：/openhive/browser-automation/* 客户端（仿 memory-api 注入缝）
│   ├── onboarding-card.tsx        # 新：接入引导卡状态机 UI
│   ├── browser-write-confirm.tsx  # 新：写前确认纯展示组件（字段级 diff）
│   └── copy.ts                    # 新：固定中文短语集中
├── pages/session/composer/session-permission-dock.tsx # 改：metadata.openhive_browser 分支
└── ai-session/ai-session-slot.tsx # 改：右栏挂载引导卡（既有槽位）
```

**Structure Decision**: 沿用 Bun monorepo `packages/*`：服务端与共享逻辑在既有包内以新模块 + 最小接线落地；本机助手独立成 `packages/browser-bridge`（Bun 编译 exe）；前端只在既有右栏槽位加组件。不新增数据库表以外的基础设施，不新增 npm 依赖。

---

## 关键流程（实现期对照）

1. **接入**：右栏卡片 `POST pairing-codes` → 用户点下载（`bridge/download`，文件名内嵌配对码）→ 双击运行助手：`pair` 换 token → 助手连 `/bridge/ws` 首帧 auth → `BrowserHub` 上线 → 卡片轮询 `status` 变 `ready`。
2. **只读任务**：会话中 AI 用 `get_site_skill(system)` 读站点 skill → `open_page` / `read_page`（结构化快照，≤32 KiB 截断）→ `fill_field`（可逆，不确认）→ 汇报。
3. **写任务**：AI 调 `submit_form` 等（带 `BrowserWritePayload`）→ capability `ask` + `session/tools.ts` `ctx.ask(metadata.openhive_browser, always:[])` → 右栏权限 dock 渲染确认卡 → 拒绝：`denied` 审计 + 中止；确认：中继按 `_meta` 用户派发桥 → 回读验证 → `ok/failed` 审计 → 汇报；失败不重试。
4. **认证/异常**：桥检测 `auth_signals` / 页面指纹不符 / 元素缺失 / 结果不符 → 对应错误码 → 中继原样返回 → AI 停下提示本人，不代填不绕过。
5. **队列/多终端边界**：同用户串行 FIFO；排队超时 `session_busy`；M1 新配对撤销旧绑定；跨用户/目录越界/非当前 session → 拒绝。

---

## 阶段与实施顺序（供 `/speckit-tasks` 拆分，不在此生成 tasks.md）

- **A. 共享基座**：`auth/browser-automation.ts`、`0052` 迁移、`browser-bridge.ts`、`audit` 扩展、`builtin-mcp` 名单、`core` 的 `askTools` / 保留名（带单测，先红后绿）。
- **B. 内核中继与工具**：`browser-pairing` / `browser-relay` / `browser-broker` / `browser-mcp-server` / `browser-relay-http` / `browser-audit`，`access.ts`、`session/tools.ts`、`openhive-identity.ts`、`governance-audit.ts` 接线；fixture 桥与 fixture 页面测试。
- **C. 主 HTTP 接入**：`browser-automation.ts` 路由、`user-identity.ts` 精确豁免、`server.ts` 挂载与启动（env 门控）；WS 首帧认证与 `WebSocketTracker`；HTTP/WS 契约测试。
- **D. 系统技能与登录/异常规则**：`skills/browser-automation/{SKILL.md,sites/...}`、工具描述与固定失败文案。
- **E. 前端**：`browser-api`、`onboarding-card`、`browser-write-confirm`、权限 dock 分支、右栏挂载、固定文案与组件/回归测试。
- **F. 本机助手**：`packages/browser-bridge`（pair/relay-client/cdp/snapshot/tools/auth-detect）+ bun 编译脚本；单测（协议/快照/分类/配对解析）。
- **G. 验收**：全量 FR 覆盖校验、变异验证清单、lint/typecheck/受影响 package 测试、M0/真栈人工验收与缺口表。

**M2（不在本期实现）**：第二系统 site skill 通用性验证、多终端绑定与终端选择、IT 批量预装/免配对自动绑定、独立监控接入、异常处理打磨。

---

## Complexity Tracking

| 项 | 为什么需要 | 更简替代为何拒绝 |
|---|---|---|
| 新增 `packages/browser-bridge` 包 | 仓库无浏览器驱动/本机助手，且需在用户终端以绿色 exe 运行 | 复用 `plugin-browser`（空壳未跟踪）；把浏览器放服务端（强认证终端绑定不可行 + 每用户 Chrome 内存高） |
| 新增迁移 `0052` 一表 | 绑定需跨重启持久且必须只存 token 哈希、每账号单终端约束 | 仅进程内绑定（重启丢）；塞进偏好表（不适合秘密/唯一约束） |
| 新增 `askTools` 字段与 `AccessSession` 小改 | 写工具需要「单工具级 ask」而 server 级 builtin allow 覆盖全部；无此字段则只能新建确认流程或放宽门禁 | 自建确认卡绕过权限系统（丢硬门禁与会话链路）；写工具走普通资产授权（系统能力无资产 id） |
| 中继进程内第二 loopback 监听 | 内核 MCP 客户端按 URL 连接，主服务端口在内核构造期尚未知；复用既有 case/governance loopback 模式 | 复制 supervisor 子进程（桥连接不可共享，或暴露内网端口）；主端口挂 MCP 路由（端口时序脆弱） |
| `browser.write` 追加审计动作 + 查询过滤 | 日志字段与查询需求无法由现有动作/过滤穷尽 | 新建日志表/页面（重复造轮子，M1 明确不做界面） |

---

## 风险与缺口（实施与验收须如实记账）

| 项 | 类型 | 处理 |
|---|---|---|
| 真实内网老系统页面可读性（iframe/旧框架/特殊控件） | M0 实测 | 不可读则不硬做，退回半自动/人工；结果记缺口表 |
| 终端浏览器调试端口 / AttachCdpDriver 可用性 | M0 实测 | 不可用切 `OwnedBrowserDriver`（用户窗口内自登录）；记缺口表 |
| 真实 UKey/人脸/语音认证、真实模型端点合规 | 人工验收 | 只用 fixture/stub 验逻辑；真实环境验证结果如实记，不以桩冒充 |
| 真实多副本 PG `LISTEN/NOTIFY` | 实现边界 | M1 默认 LocalBroker；PgNotifyBroker 单测 + 真 PG 缺口表 |
| 「AI 不自动重试写操作」 | 模型行为 | 工具结果 `isError` + `result_mismatch` + 每次重试必再过权限 ask；skill 固定文案；确定性桩断言不二次调用 |
| 确认卡字段 diff 与桥实际执行一致性 | 设计不变量 | 写工具参数即 metadata；`normalizeWritePayload` 校验形状；测试钉一致 |
| 真实 Windows 终端 exe 分发/杀软拦截 | 部署 | 普通用户运行已确认；内网分发细节由部署/IT 决定，记部署前提 |
