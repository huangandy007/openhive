# Tasks: 内网系统浏览器自动化（内网系统浏览器自动化 MVP）

**Input**: Design documents from `docs/superpowers/specs/028-browser-automation/`
**Prerequisites**: plan.md（必需）、spec.md（必需）、research.md、data-model.md、contracts/、quickstart.md

**Tests**: 本 feature 的 spec.md 含 `Test-First Contract (TDD)`（TDD-001..010），**所有任务测试先行**：先写会红的用例（用例名/标题含 `FR-NNN`），跑出失败原因=功能缺失，再写最小实现到绿；每个任务完成后做一次对应变异验证（拆掉关键实现 → 对应用例必须红）。

**Organization**: 按「主题 + 用户故事」分阶段。每个任务单一职责、可单独测试、明确入参/出参，粒度约 2–5 分钟；共 **18 个子任务**（T001–T018）。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行（改不同文件、不依赖未完成任务）
- **[Story]**: 所属用户故事（US1–US8）；Setup / Foundational / Polish 阶段不带
- 每个任务下方给出 **入参 / 出参 / 测试先行 / 完成判据 / 依赖**；实现必须带 `【保留的定制 · 同步上游时不要丢】` 注释

## Path Conventions

Bun monorepo：后端 `packages/opencode/src`，共享 `packages/auth/src` / `packages/core/src`，前端 `packages/app/src`，本机助手 `packages/browser-bridge`，技能 `skills/browser-automation/`，文档 `docs/superpowers/specs/028-browser-automation/`。测试命令一律在受影响 package 内跑（根目录 `bun test` 禁止）。

---

## Phase 1: Setup（共享常量）

**Goal**: 常量单一出处与 env 读口，后续任务不再各写一份字符串/默认值。

- [x] T001 创建共享常量与 env 配置读口 `packages/auth/src/browser-automation.ts`，并补测试 `packages/auth/src/browser-automation.test.ts`
  - 入参：plan/research 约定的名字与默认值（`BROWSER_MCP_SERVER="openhive-browser"`、读/填/写工具名集、写工具集 `submit_form/save_record/delete_record/click_write_button`、Pairing TTL 600s、快照上限 32768、队列超时 60000、env 名 `OPENHIVE_BROWSER_*`）。
  - 出参：导出的常量与纯函数（`browserAutomationEnabled(env)`、`snapshotMaxBytes(env)`、`pairingTtlSeconds(env)`、`queueTimeoutMs(env)`、`writeToolNames()` / `isWriteTool()`）。
  - 测试先行：`browser-automation.test.ts` 断言默认值、环境变量覆盖、非法值回落默认（覆盖 FR-008 / FR-024 常量口径）。
  - 完成判据：测试绿；拆掉 env 解析默认值 → 用例红（先红后绿已记录）。
  - 依赖：无。

---

## Phase 2: Foundational（阻塞性基座：绑定存储 / 能力放行 / 审计 / 写门禁）

**Goal**: 任何用户故事开始前必须完成的数据、权限、审计与内核写门禁接缝。

- [x] T002 新增迁移 `packages/auth/src/migrations/0052_browser_bridge.sql`（及 `.down.sql`）与绑定存储 `packages/auth/src/browser-bridge.ts`，并补测试 `packages/auth/src/browser-bridge.test.ts`
  - 入参：`{ userId, terminalName, code }` / `{ token }`；表结构按 data-model §1（`auth.browser_bridge` + 部分唯一索引 `user_id WHERE revoked_at IS NULL`）。
  - 出参：`pairBrowserBridge`（单事务撤销旧有效绑定 + 插入新绑定 + 仅存 token 的 SHA-256）、`verifyBridgeToken`、`touchLastSeen`、`revokeBridge`。
  - 测试先行：迁移测试（表/索引存在）；同一用户重复配对旧行 `revoked_at` 置位且仅一条有效；明文 token 不入库；错误 token 校验失败；用户级联删除。
  - 完成判据：测试绿；去掉部分唯一索引或改存明文 → 对应用例红。
  - 依赖：T001。

- [x] T003 [P] 能力放行适配：`packages/auth/src/builtin-mcp.ts` 追加 `openhive-browser`，`packages/core/src/access/session.ts` 给 `McpServerNaming` 加可选 `askTools` 并在 allow 后追加 `ask` 规则，`packages/opencode/src/server/openhive/access.ts` 为浏览器 server 填入写工具名；补测试 `packages/core/src/access/session.test.ts`、`packages/opencode/test/server/openhive-access-mcp.test.ts`
  - 入参：`McpServerNaming[]`（含 `builtin:true, askTools:[4 个完整写工具名]`）。
  - 出参：`sessionRuleset` 生成的规则集：`openhive-browser_*` allow 且 4 个写工具各有后置 `ask`；非写工具无额外 ask；原有用例零回归。
  - 测试先行：断言规则顺序与 `Permission.evaluate` 结果（读/填=allow、写=ask、未知=不可见/deny）；断言 `replaceGlobalMcp` 保留 `openhive-browser` 配置键。
  - 完成判据：测试绿；把 `askTools` 规则删掉或放在 allow 之前 → 用例红。
  - 依赖：T001（可与 T004 并行）。

- [x] T004 [P] 审计动作与查询扩展：`packages/auth/src/audit.ts` 的 `AUDIT_ACTIONS` 追加 `browser.write`、`AuditQuery`/`listAuditEvents` 支持 `actorId`/`targetType`/`targetId`；`packages/opencode/src/server/openhive/governance-audit.ts` 透传同名参数；补测试 `packages/auth/src/audit.test.ts`、对应 route 测试
  - 入参：`AuditQuery { actorId?, targetType?, targetId? }` 与既有路由 query 参数。
  - 出参：按用户 id/目标类型/目标系统过滤的 `AuditPage`（`total/page/pageSize/items`），既有行为不变。
  - 测试先行：插入 `browser.write`（ok/failed/denied）三行后按 `actorId+targetType+targetId` 精确过滤能取到对应行，其他用户/系统不命中。
  - 完成判据：测试绿；移除任一过滤条件 → 用例红。
  - 依赖：T001。

- [x] T005 内核写门禁接线：`packages/opencode/src/mcp/openhive-identity.ts` 加可选 `SESSION_META_KEY="openhive/session"`，`packages/opencode/src/session/tools.ts` 对写工具传 `metadata:{openhive_browser: normalizeWritePayload(args)}`、`always:[]` 并带 session meta，新增 `packages/opencode/src/permission/browser-write-audit.ts` 在用户拒绝（`RejectedError`）时写 `denied` 审计；补测试 `packages/opencode/test/browser-automation/write-gate.test.ts`
  - 入参：MCP 工具名 + args；`ctx.ask` 的 metadata/always；拒绝分支的 `{ directory, sessionID, payload }`。
  - 出参：写工具调用前必走 `ctx.ask`（metadata 含 `system/object/operation/changes/basis`，`always:[]`）；`RejectedError` 时 0 次下游执行且写 `browser.write/denied` 审计；读/填工具不弹确认。
  - 测试先行：合规 shape 通过并进入下游 stub；畸形 shape 直接失败不询问；拒绝 → 审计 denied 且下游 stub 0 次调用；拆掉 always:[] 断言回复 always 不产生持久 allow（FR-010/011/019/025）。
  - 完成判据：测试绿；去掉 metadata 或 always:[] → 用例红。
  - 依赖：T001、T003。

**Checkpoint**: 共享基座就绪；测试命令 `cd packages/auth && bun test src/browser-automation.test.ts src/browser-bridge.test.ts src/audit.test.ts`、`cd packages/core && bun test src/access/session.test.ts`、`cd packages/opencode && bun test test/browser-automation/write-gate.test.ts` 全绿。

---

## Phase 3: User Story 1 - 通过右侧 AI 助手卡片接入本机浏览器 (Priority: P1)

**Goal**: 配对码 → 助手配对/长连接 → 右栏引导卡状态机（未接入/配对/就绪/离线）。
**Independent Test**: 用配对码/无绑定/已配对夹具 + fake WS 驱动 HTTP 路由与卡片组件，不依赖真实浏览器。

- [x] T006 [US1] 配对接入 HTTP 流程：新增 `packages/opencode/src/server/openhive/browser-pairing.ts`（进程内配对码 TTL/一次性/每用户覆盖），新增 `packages/opencode/src/server/openhive/browser-automation.ts` 的 `GET status`、`POST pairing-codes`、`GET bridge/download`、`POST bridge/pair`，并给 `packages/opencode/src/server/routes/instance/httpapi/middleware/user-identity.ts` 加 `pair` 精确豁免；补路由测试 `packages/opencode/test/browser-automation/http-pairing.test.ts`
  - 入参：登录用户 cookie（status/pairing-codes/download）；桥 `POST pair { code, terminalName, version }`；env `OPENHIVE_BROWSER_BRIDGE_BIN` / TTL。
  - 出参：`status { enabled, state, terminalName?, lastSeenAt? }`；`pairing-codes { code, expiresAt, downloadUrl }`；下载响应 `Content-Disposition: attachment; filename="openhive-browser-bridge-<code>.exe"`（未配置二进制 404）；pair 成功 `{ ok, bridgeId, token, serverUrl }` / 失败 `401 pairing_invalid`。
  - 测试先行：覆盖 FR-001/002/003/019 与 data-model §6.1 状态（unpaired→pairing→ready 推导、过期/复用拒绝、非本人下载 404、开关关闭 404/`enabled:false`）。
  - 完成判据：路由测试绿；去掉一次性消费或所属用户校验 → 用例红。
  - 依赖：T002、T003。

- [x] T007 [US1] 桥长连接接入：在 `browser-automation.ts` 加 `GET /openhive/browser-automation/bridge/ws`（复用 `HttpServerRequest.upgrade` + `WebSocketTracker`），新增 `packages/opencode/src/server/openhive/browser-relay.ts` 的在线连接表（首帧 5s auth、30s 心跳/90s 离线、替换旧连接），并挂载进 `packages/opencode/src/server/routes/instance/httpapi/server.ts`；补测试 `packages/opencode/test/browser-automation/bridge-ws.test.ts`
  - 入参：WebSocket 首帧 `{type:"auth", token, terminalName, version}`；`ping` 帧；`WebSocketTracker` 关闭事件。
  - 出参：`auth_ok { connectionId }`；在线表按 userId 可查；无效 token/超时关闭 4401；心跳超时离线 4408；`status.state` 反映 offline/ready；服务关闭触发连接收尾。
  - 测试先行：首帧认证成功/失败、替换旧连接、心跳超时判离线、关闭收尾（FR-020/021/022；拆掉 auth 校验或超时检测 → 用例红）。
  - 完成判据：测试绿；WS 路由与连接表可独立测试，无真实浏览器依赖。
  - 依赖：T002、T006。

- [x] T008 [US1] 右栏接入引导前端：新增 `packages/app/src/browser-automation/browser-api.ts`（请求 status/pairing-codes）、`copy.ts`（固定中文短语集中）、`onboarding-card.tsx`（状态机：未接入→下载→运行/配对→检查→就绪/失败诊断；按钮「下载本机助手」「检查」「重试」），并在 `packages/app/src/ai-session/ai-session-slot.tsx` 右栏既有槽位挂载；补组件测试 `packages/app/src/browser-automation/onboarding-card.test.tsx`
  - 入参：注入的 `BrowserApi` 替身返回 `{ enabled, state, ... }`、下载/检查回调。
  - 出参：按状态渲染卡片/隐藏（`enabled:false` 不渲染、`ready` 隐藏）；文案无「端口/调试/扩展」内部术语；按钮触发对应 API；失败显示诊断提示。
  - 测试先行：覆盖 FR-001/002/003/024 对应状态与文案（「连接本机浏览器」「未接入」「下载本机助手」「运行」「配对」「自检」「就绪」）；断言 `SessionPanel` 既有 props/布局不变、非浏览器场景零回归。
  - 完成判据：组件测试绿；拆掉状态机分支或固定文案 → 用例红。
  - 依赖：T006（API 契约）。

---

## Phase 4: User Story 2 - 在已登录的内网系统里完成只读任务 (Priority: P1)

**Goal**: 中继进程内启动并暴露只读/可逆填写 MCP 工具；结构化快照、大小上限截断、`_meta` 身份门。
**Independent Test**: 用进程内 fake 桥连接 + fixture 快照驱动 MCP 工具调用，不连真实浏览器。

- [x] T009 [US2] 中继 MCP 工具面（读/填）与身份门：新增 `packages/opencode/src/server/openhive/browser-mcp-server.ts`（工具 `open_page/read_page/read_table/fill_field/click_navigation/screenshot` 的中继侧定义，复用 `解析调用身份` 校验 `_meta`，按 data-model §3.1 在受信侧二次裁剪快照并置 `truncated/focusHint`，失败返回结构化 `{ok:false, code, message}`）；补测试 `packages/opencode/test/browser-automation/relay-tools.test.ts`
  - 入参：MCP 工具名 + args + `_meta { openhive/user, openhive/directory, openhive/session }`；fake 桥返回 fixture 快照。
  - 出参：规范化工具结果（只读/可逆填写直接成功；快照 ≤ 上限；身份/目录越界、无在线桥、会话不符、超时/桥离线返回对应错误码）。
  - 测试先行：断言 FR-006/007/008/018/021 核心场景；把中继侧截断去掉 → 超限快照用例红；把目录校验去掉 → 越界身份用例红。
  - 完成判据：测试绿；工具分类与错误码与 `contracts/bridge-protocol.md` 一致。
  - 依赖：T007、T001。

- [x] T010 [US2] 中继进程内启动与配置写入：新增 `packages/opencode/src/server/openhive/browser-relay-http.ts`（`Bun.serve` 仅绑 `127.0.0.1`，复用 `WebStandardStreamableHTTPServerTransport` 无状态模式 + `mcp-config-writer.ts` 串行写 `mcp["openhive-browser"]`，响应体流完后关闭），并在 `server.ts` 以 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 门控启动/收尾；补测试 `packages/opencode/test/browser-automation/relay-http.test.ts`
  - 入参：env 开关/端口（0=随机）；`BrowserMcpServer` 工厂；关闭信号。
  - 出参：loopback `http://127.0.0.1:<port>/mcp`；全局配置写入/保留 `openhive-browser`；关闭时释放端口与配置项清理；开关关闭时不监听、不写配置。
  - 测试先行：覆盖 FR-022/024/027：开关关闭 0 监听 0 配置；开启后 MCP 握手 + 调只读工具成功；重启配置键仍由 `replaceGlobalMcp` 保留。
  - 完成判据：测试绿；把 env 门控去掉或改绑 `0.0.0.0` → 用例红。
  - 依赖：T003、T009。

---

## Phase 5: User Story 3 - 写操作前确认卡与硬门禁 (Priority: P1)

**Goal**: 4 个写工具经确认卡 metadata 硬门禁，执行后回读验证并写操作审计，失败不自动重试。
**Independent Test**: fake 桥返回成功/失败/结果不符，验证工具结果、审计与前端确认卡渲染。

- [x] T011 [US3] 中继写工具与执行审计：在 `browser-mcp-server.ts` 增加 `submit_form/save_record/delete_record/click_write_button`（校验 `BrowserWritePayload` 形状、派发桥、返回回读 `verification`；`result_mismatch`/`write_failed`/`auth_required` 结构化失败，不自动重试），新增 `packages/opencode/src/server/openhive/browser-audit.ts`（复用 `auth/audit.recordAuditEvent` 写 `browser.write` ok/failed，失败只 warn）；补测试 `packages/opencode/test/browser-automation/relay-write.test.ts`
  - 入参：写工具名 + `BrowserWritePayload` + `_meta` 身份；fake 桥响应（成功/回读不符/提交失败）。
  - 出参：工具结果 JSON；`auth.audit_event` 行（`board=browser-automation`、`target_type=browser_system`、`target_id=system`、`detail={object,operation,changes,snapshotId,basis,code?}`、result ok/failed）。
  - 测试先行：覆盖 FR-009/010/012/013/025：回读不符 → `result_mismatch` + 审计 failed + fake 桥第二次写调用 0 次；畸形 payload 直接失败不派发；写成功审计 ok。
  - 完成判据：测试绿；拆掉回读校验或自动重试 → 用例红。
  - 依赖：T005、T009、T010。

- [x] T012 [US3] 前端写前确认卡：新增纯展示组件 `packages/app/src/browser-automation/browser-write-confirm.tsx`（目标系统/对象/操作类型/字段级 diff 表/变更依据；按钮仅「确认提交」「拒绝」，无默认选中/不自动聚焦），并在 `packages/app/src/pages/session/composer/session-permission-dock.tsx` 增加 `metadata.openhive_browser` 形状校验分支；补组件测试
  - 入参：`PermissionRequest`（含合法/非法 `metadata.openhive_browser`）。
  - 出参：合法 → 浏览器确认卡渲染，`确认提交` 回调 `onDecide("once")`、`拒绝` 回调 `onDecide("reject")`，无「总是允许」；非法/缺失 → 走原权限 dock 原样渲染；普通权限请求零回归。
  - 测试先行：覆盖 FR-010/011：字段级 diff 文本、按钮语义、无 always、非法 metadata 不崩；拆掉 metadata 分支或保留 always 按钮 → 用例红。
  - 完成判据：组件测试绿；既有权限 dock 测试全绿。
  - 依赖：T005（metadata 契约）。

---

## Phase 6: User Story 5 - 用 site skill 扩展新系统 (Priority: P1)

**Goal**: 通用工作流 skill + 试点 site skill 文件经系统技能目录分发，中继以只读工具按系统 id 提供。
**Independent Test**: 用两份 fixture site skill 文件驱动 `list_systems` / `get_site_skill`，不依赖真实系统。

- [x] T013 [US5] 系统 skill 与 site skill 分发：在 `packages/core/src/skill/reserved.ts` 追加 `browser-automation`；新增 `packages/opencode/src/server/openhive/browser-site-skill.ts`（从 `systemSkillsRoot(env)/browser-automation/sites/<id>.md` 安全读取，id 仅 `[a-z0-9_-]`），在 `browser-mcp-server.ts` 注册只读工具 `list_systems`/`get_site_skill`；新增仓库文件 `skills/browser-automation/SKILL.md`（通用工作流/工具规范/认证停下/不重试规则）与 `skills/browser-automation/sites/<pilot-system>.md`（试点系统字段对照/流程/禁止/认证信号/降级）；补测试
  - 入参：system id（合法/非法/穿越）；系统技能目录 fixture；env `OPENHIVE_SYSTEM_SKILLS_ROOT`。
  - 出参：`list_systems` 列表；`get_site_skill` 原文（含 YAML frontmatter 固定字段）；非法 id/穿越/缺失返回结构化失败；保留名防项目同名遮蔽。
  - 测试先行：覆盖 FR-017/018：两份 fixture 系统加载正确原文；非法 id 拒绝；新增系统只加文件不改代码；失败停下规则出现在 SKILL.md 固定短语断言中。
  - 完成判据：测试绿；拆掉 id 校验或保留名 → 用例红。
  - 依赖：T009。

---

## Phase 7: User Story 6 + User Story 8 - 多租户隔离、串行队列与负载护栏 (Priority: P1)

**Goal**: `BrowserHub` 单用户 FIFO 队列、会话绑定、排队超时、broker 可替换缝；身份门拒绝跨用户/跨会话。
**Independent Test**: 双用户/双会话/并发请求夹具，直接驱动 `BrowserHub` 与 broker 接口。

- [x] T014 [US6] 队列、会话绑定与 broker 缝：在 `packages/opencode/src/server/openhive/browser-relay.ts` 实现单用户 FIFO 队列、active sessionId 绑定（不同 sessionID → `session_mismatch`）、排队超时 `session_busy`、写超时不重试；新增 `packages/opencode/src/server/openhive/browser-broker.ts`（`BrowserBroker` 接口 + `LocalBroker` + 可选 `PgNotifyBroker` 载荷编解码，复用 `auth/db.connect`，仅 `OPENHIVE_BROWSER_BROKER=pg` 启用）；补测试
  - 入参：`dispatch(userId, sessionId, envelope)`；并发任务、跨 session、跨用户请求；env broker 模式。
  - 出参：按 FIFO 串行的响应顺序；冲突/排队超时/离线错误码；PgNotifyBroker 纯函数编解码（频道/instanceId/requestId/userId/载荷 ≤ 8000 字节）；单测不联网。
  - 测试先行：覆盖 FR-020/021/026/027：两并发任务顺序执行且不并发进入桥；不同 session 被拒；跨用户只路由到本人在线助手；排队超时 `session_busy`；真 PG 多副本标缺口。
  - 完成判据：测试绿；去掉队列或会话绑定 → 用例红。
  - 依赖：T007、T009。

---

## Phase 8: User Story 4 - 本机助手（用户终端绿色 exe） (Priority: P1)

**Goal**: 新包 `packages/browser-bridge` 完成配对/重连、CDP 页面读取/快照/认证检测、工具执行与写后回读。
**Independent Test**: Bun 单测覆盖纯逻辑（配对码文件名解析、快照裁剪/分类、协议信封、认证检测、工具处理）；真实浏览器/终端行为列 M0 人工缺口。

- [x] T015 [US4] 本机助手骨架与配对/中继客户端：新建 `packages/browser-bridge/package.json`（私有包，无新第三方依赖）及 `src/constants.ts`、`src/pair.ts`（配对码来源：`--pair` / env / 文件名正则 → `POST pair` → 用户目录 `bridge.json` 保存 token，权限收紧）、`src/relay-client.ts`（WS 首帧 auth、ping/pong 30s、断线退避重连、`call`/`result` 信封）；补测试 `packages/browser-bridge/test/{pair,relay-client}.test.ts`
  - 入参：argv/env/可执行文件名；fake fetch/WS；配对码。
  - 出参：配对成功返回并保存 token；无配对码输出固定中文指引并退出；连接认证/心跳/重连/请求-响应关联顺序正确（requestId 匹配、超时丢弃迟到结果）。
  - 测试先行：覆盖 FR-004/019/020/022：文件名解析、一次性配对失败处理、首帧 auth 顺序、重连退避上限、信封结构；拆掉 token 持久化或 auth 帧 → 用例红。
  - 完成判据：`cd packages/browser-bridge && bun test` 绿。
  - 依赖：T001（可与服务端并行）。

- [x] T016 [US4] 桥页面能力：`src/cdp.ts`（`BrowserDriver` 接口 + `AttachCdpDriver` 连本机调试端口 + `OwnedBrowserDriver` 自带 profile 窗口；用 Bun 内置 WebSocket 实现最小 CDP 子集）、`src/snapshot.ts`（页面结构化快照抽取、按钮 `navigate|write|unknown` 分类、按上限裁剪、密码值清空）、`src/auth-detect.ts`（登录/验证码/人脸/语音/UKey 特征 + site skill `auth_signals` → `auth_required`/`user_takeover`）；补测试 `packages/browser-bridge/test/{snapshot,auth-detect}.test.ts`
  - 入参：DOM/快照 fixture HTML；driver stub；快照上限；site skill `auth_signals`。
  - 出参：`PageSnapshot`（≤上限、`truncated/focusHint`、`unknown` 按钮不标 `navigate`）；认证页/接管检测判定；错误码。
  - 测试先行：覆盖 FR-006/008/014/015：超限截断、密码字段空值、未知按钮按写处理、登录页/验证码/UKey 检测、DRIVER 接口切换不改变上层契约。
  - 完成判据：纯逻辑测试绿；拆掉裁剪或密码清空或认证检测 → 用例红；真实 CDP 进 M0 缺口表。
  - 依赖：T015。

- [x] T017 [US4] 桥工具执行与写后回读：`src/tools.ts` 实现 `open_page/read_page/read_table/fill_field/click_navigation/screenshot` 与 4 个写工具（`BrowserWritePayload` 形状校验、`fill_field` 不触发提交/Enter、写后等待并回读页面返回 `verification {status,evidence,snapshotId}`、不符 `result_mismatch`、提交失败 `write_failed`、认证中断 `auth_required`）；在 `src/index.ts` 串起 relay-client + driver + tools；补测试 `packages/browser-bridge/test/tools.test.ts`
  - 入参：工具名 + args；driver stub 页面变化序列。
  - 出参：结构化工具结果/错误码；写后 `verification`；不合规 payload 拒绝；两次写调用之间无隐式重试。
  - 测试先行：覆盖 FR-007/009/012/013/016：填写不提交、写后回读成功/不符、结果不符不自动重试、禁止通用 click/任意 JS；拆掉回读或 payload 校验 → 用例红。
  - 完成判据：单测绿；`src/index.ts` 不依赖真实浏览器即可 stub 验证；真实浏览器 M0 验收记缺口。
  - 依赖：T016（and T011 contract）。

---

## Phase 9: Polish & Cross-Cutting Concerns

- [x] T018 覆盖校验与交付门禁：新增 FR 覆盖校验测试（检查 FR-001..FR-028 在 028 自有测试名中均有 `FR-NNN` 直接覆盖）；按 quickstart §1 跑齐全部分层测试 + 变异验证记录（至少：去掉确认门禁 / askTools / 身份门 / 认证暂停 / 不重试 / 快照截断 / 串行队列 / 审计写入 / 开关门控 / 站点 id 校验）；执行 `bun run lint`、`bun run typecheck` 与受影响 package `bun test`；补 `docs/superpowers/specs/028-browser-automation/delivery.md` 缺口表（真实内网系统/真实终端/真实模型/真实认证/真实多副本 PG 未跑项如实列出）
  - 入参：前 17 个任务全部产物；quickstart 测试命令清单。
  - 出参：覆盖校验测试绿（缺任一 FR 红）；lint/typecheck/测试全绿输出；变异记录与缺口表。
  - 测试先行：先写覆盖校验测试（初始因缺实现/缺覆盖红）→ 逐项补齐到绿；未跑项写「未跑」，不写成「已覆盖」。
  - 完成判据：TDD-001/004/008/009 可审计；门禁命令实得输出附交付说明。
  - 依赖：T001–T017。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Setup (T001)**：无依赖，立即开始。
- **Phase 2 Foundational (T002–T005)**：依赖 T001；**阻塞**后续所有用户故事（T003/T004 可并行）。
- **Phase 3 US1 (T006–T008)**：T006 依赖 T002/T003；T007 依赖 T002/T006；T008 依赖 T006。
- **Phase 4 US2 (T009–T010)**：T009 依赖 T007/T001；T010 依赖 T003/T009。
- **Phase 5 US3 (T011–T012)**：T011 依赖 T005/T009/T010；T012 依赖 T005（可并行 T011，因文件不同）。
- **Phase 6 US5 (T013)**：依赖 T009（注册只读工具）。
- **Phase 7 US6/US8 (T014)**：依赖 T007/T009。
- **Phase 8 US4 (T015–T017)**：T015 只依赖 T001 与 `contracts/` 契约；T016 依赖 T015；T017 依赖 T016（与 T011 契约对齐，无需等服务器实现）。
- **Phase 9 Polish (T018)**：依赖 T001–T017。

### Parallel Opportunities

- T003 与 T004 在 T001 后并行（不同包/文件）。
- T015（browser-bridge 骨架）可与 Phase 3–7 服务端任务并行（独立 package；契约见 contracts/）。
- T006/T007 后端链路与 T008 前端可在 T006 契约落定后并行；T012 与 T011 可并行（app vs opencode）。
- 所有测试先行用例在同一任务内先写红再实现，不要先实现后补测。

---

## Parallel Example: Foundational

```bash
Task: "T003 capability askTools/builtin 名单 in packages/auth/src/builtin-mcp.ts, packages/core/src/access/session.ts, packages/opencode/src/server/openhive/access.ts"
Task: "T004 审计动作与查询过滤 in packages/auth/src/audit.ts, packages/opencode/src/server/openhive/governance-audit.ts"
```

## Implementation Strategy

### MVP First（M1 范围）

1. 完成 T001–T005 基座 → 跑 Phase 2 Checkpoint 测试。
2. 按依赖完成 T006–T008（US1 接入）→ 独立验证接入状态机与配对/WS。
3. 完成 T009–T012（US2 只读 + US3 写门禁）→ 独立验证写前确认卡、审计、失败不重试。
4. 完成 T013–T014（skill 分发 + 串行队列/身份隔离）→ 独立验证。
5. 完成 T015–T017（本机助手）→ 单测绿；随后 T018 门禁与缺口表。
6. 停止点：M1 全绿后按 quickstart §2 手工 fixture 联调、§3 真实试点人工验收；M2（第二系统通用性、多终端、IT 零接触预装、监控、异常打磨）不在本清单。

### Incremental Delivery

- 每个任务：先写含 `FR-NNN` 的失败用例（红）→ 最小实现（绿）→ 做 1 次变异验证（拆关键行必须红）→ 勾选 `[ ]`→`[x]` → 按仓库规则提交（commit 后等待用户指示下一个任务，按项目 TDD 纪律）。
- 不顺手添加 plan/spec 未覆盖的功能、页面、依赖；不碰 `sql.ts`；所有既有文件改动标「【保留的定制 · 同步上游时不要丢】」。

---

## Notes

- 总任务数：**18**（T001–T018）；Setup 1、Foundational 4、US1 3、US2 2、US3 2、US5 1、US6/US8 1、US4 3、Polish 1。
- 每个任务单一职责、可单独运行对应测试文件验证、入参/出参/完成判据已列；若实现中发现某任务超过 5 分钟，可在该任务下拆微步骤但保持任务 ID 与单一主题，不整体重编号。
- TDD 纪律：用例命名含 `FR-NNN`；先红后绿；变异验证三类结论据实记录（`LEARNINGS #003-03`）；真实内网系统/真实终端/真实模型/真实认证/真实多副本 PG 仅列入缺口表，不得用 fixture/桩通过冒充。
- 固定中文短语只断言 spec/design/contracts 明确规定的词（「连接本机浏览器」「未接入」「下载本机助手」「运行」「配对」「自检」「就绪」「确认提交」「拒绝」等）；不依赖 AI 自由文本。
