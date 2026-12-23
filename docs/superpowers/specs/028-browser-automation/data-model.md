# Data Model · 内网系统浏览器自动化（028）

## 1. 持久化：`auth.browser_bridge`（新迁移 `0052_browser_bridge`）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `text` | PK | 绑定 id（`bbr_<随机>`） |
| `user_id` | `text` | NOT NULL, FK `auth.user(id)` ON DELETE CASCADE | 绑定的用户 |
| `name` | `text` | NOT NULL | 终端名称（助手自报，缺省「本机助手」） |
| `token_hash` | `text` | NOT NULL, UNIQUE | bridge token 的 SHA-256（**不存明文**） |
| `created_at` | `integer` | NOT NULL | Unix 秒 |
| `last_seen_at` | `integer` | NOT NULL | 最近一次认证/心跳时间（Unix 秒） |
| `revoked_at` | `integer` | NULL | 撤销时间；NULL = 有效 |

- 部分唯一索引：`CREATE UNIQUE INDEX browser_bridge_one_active_user ON auth.browser_bridge (user_id) WHERE revoked_at IS NULL` → **M1 每账号单终端**；重新配对时在同一事务内先把旧的有效行置 `revoked_at = now` 再插入新行。M2 多终端时去掉/调整该索引即可。
- 不存任何账号密码、UKey、强认证凭据、业务系统数据。
- 迁移成对：`packages/auth/src/migrations/0052_browser_bridge.sql` / `.down.sql`，沿用 `COMMENT ON` 与 `--> statement-breakpoint` 风格（不写 `CONCURRENTLY`）。

## 2. 进程内状态（不持久化）

### 2.1 `BrowserPairingStore`（主进程内存）

| 字段 | 说明 |
|---|---|
| `code` | 一次性配对码（随机高熵，展示/嵌入下载文件名用） |
| `userId` | 发起生成的登录用户 |
| `expiresAt` | 过期时间（默认 `now + 600s`，env 可配） |
| `consumedAt` | 消费时间；非空即失效 |

- 每用户同时只保留最新一个未过期码；校验 `expiresAt > now` 且 `consumedAt == null`；一次性消费（配对成功立即置位，事务/单线程保证只成功一次）。
- 绑定成功后返回 `bridgeToken`（只返回一次，库中只存哈希）。

### 2.2 `BrowserHub`（主进程内存，随服务生命周期）

| 实体 | 字段 | 说明 |
|---|---|---|
| 在线连接 `BridgeConnection` | `connectionId`、`userId`、`bridgeId`、`socket`、`connectedAt`、`lastHeartbeatAt`、`state: "authenticating" \| "online"` | 每用户 M1 至多一条 `online` 连接（M1 单终端；新连接上线替换旧连接并关闭旧连接）；一次任务固定绑定该连接所属终端与当前浏览器标签页，不漂移（M2 多终端选定） |
| 任务队列 `UserTaskQueue` | `userId`、`active?: { sessionId, requestId, startedAt }`、`waiting: requestId[]` | 单用户 FIFO 串行；排队超时返回 `session_busy` |
| 在途调用 `PendingCall` | `requestId`、`sessionId`、`tool`、`startedAt`、`timeoutMs`、`resolve/reject` | 桥响应按 `requestId` 回填 |
| 会话绑定 | `active.sessionId` | 同一时刻只绑定一个 sessionID；不同 sessionID 的调用在其上时被拒（`session_mismatch`） |

- 心跳：桥每 30s 发 `ping`，服务端 `pong`；90s 无消息判离线（关闭连接、队列中未开始任务返回 `bridge_offline`）。
- 连接断开/服务端关闭时：`WebSocketTracker` 风格关闭接入（沿用 `server/routes/instance/httpapi/websocket-tracker.ts`），未完成任务以 `bridge_offline` 失败；**写操作不自动重试**。
- 多副本 `pg` broker：调用方实例无本地在线桥时不直接判 `bridge_offline`，由 `BrowserCallDispatcher` 经 `PgNotifyBroker` 广播 dispatch；拥有连接的 owner 实例经 `acceptRemote` 把远端调用送入同一 FIFO/会话绑定队列执行并广播 result（调用方等待 `timeoutMs + queueTimeout` 宽限）。本地在线桥可短路；真实多副本 PG `LISTEN/NOTIFY` 仍是部署验收缺口（单测用假 PG 总线端到端覆盖）。
  - 大载荷分片（fix wave2 / FR-027）：PG NOTIFY 单条硬上限 8000 字节；`PgNotifyBroker` 对超过 8000 字节的通知按 5500 字节原始数据切片（base64url + `{"__openhive_broker_chunk":1,"transferId","seq","total","data"}`，每片 ≤8000 字节）发送，对端按 `transferId` 重组（≤ 8 MiB 整条上限、≤ 4096 片、最多 64 个半成品、默认 10s 重组超时；超限/畸形/不完整丢弃）；`publish` 任一片失败立即向调用方 reject（`bridge_offline`），不静默等超时；结果广播失败显式 warn。≤8000 字节仍单条发送（兼容）。

### 2.3 中继 MCP 配置条目（全局配置）

```jsonc
"mcp": {
  "openhive-browser": { "type": "remote", "url": "http://127.0.0.1:<relayPort>/mcp" }
}
```

- 仅在 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 时写入；`openhive-browser` 属于 `BUILTIN_MCP_SERVERS`，`Config.replaceGlobalMcp` 自动原样保留（见 `config.ts`）。
- FR-024 为该 env 的**部署门控**：开启表示部署方已确认模型端点为内网或已批准服务；M1 无运行期端点审批/探测接口或存储。
- FR-005 检查时机：`GET status`（接入引导卡片）检查在线/配对状态；首次浏览器操作类 MCP 工具调用在派发前检查未配对（`not_paired`）与无在线连接（`bridge_offline`），首次读/操作页面时以 `auth_required` 报告未登录；本地 `list_systems`/`get_site_skill` 不要求在线。
- FR-021 门拒绝记录：身份（`identity_required`）/会话（`session_mismatch`）拒绝输出安全结构化日志（`{event:"browser.gate.rejected", reason, userId|null, sessionId|null, tool}`，不含目录路径/原始 meta/token）；不可信身份不写审计操作人。

### 2.4 进程内指标（FR-028，fix wave2 生产导出）

- 模块 `packages/opencode/src/server/openhive/browser-metrics.ts`：无持久化、重启归零；`snapshotBrowserMetrics()` 返回
  `onlineConnections / forwardedRequests / taskSteps / taskDuration{Total,Max,Last}Ms / snapshotCount / snapshotBytes{Total,Max,Last} / confirmationAsks / confirmationRejects / confirmationRejectRate / tasks[]`。
- **任务口径**：一次「任务」= 一个 `openhive/session` sessionId；`tasks[]` 按 sessionId 聚合 `{ sessionId, steps, durationTotalMs, durationMaxMs, durationAvgMs }`（最多保留最近 256 个；步数 = 通过身份/会话/工具名/参数/未配对门之后的 MCP 工具执行次数，耗时 = 中继侧单步墙钟毫秒）。全局 `taskSteps`/`taskDuration*` 仍保留。
- **生产出口**：中继随服务端启动后按 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS`（默认 60000ms）周期调用注入 logger（`startBrowserRelayHttp` 的 `metricsLogger`，默认 `console.log("[openhive-browser-metrics]", JSON)`），`stop()` 时补打一次最终快照（`reason:"stop"`，幂等）；logger 抛错不影响转发/收尾。M1 无持久化/HTTP 指标端点/监控界面（归 M2）。

## 3. 协议 DTO

### 3.1 `PageSnapshot`（`read_page` / `read_table` 返回的结构化快照）

| 字段 | 类型 | 约束 |
|---|---|---|
| `snapshotId` | `string` | 服务端生成（`snap_<随机>`），写入写确认 metadata 与操作日志 |
| `url` | `string` | 当前页 URL |
| `title` | `string` | 页面标题 |
| `forms` | `FormSnapshot[]` | 每个表单 `{ ref, name?, fields: FieldSnapshot[] }` |
| `FieldSnapshot` | `{ ref, label, type, value, readonly, required }` | `type`: `text\|textarea\|select\|checkbox\|radio\|date\|file\|password\|unknown`；`password` 字段值恒为空串 |
| `tables` | `TableSnapshot[]` | `{ ref, caption?, headers: string[], rows: string[][], rowCount, truncated }` |
| `buttons` | `ButtonSnapshot[]` | `{ ref, label, kind: "navigate"\|"write"\|"unknown" }`；`unknown` 视为写、不提供直接点击 |
| `notices` | `string[]` | 页面可见提示/错误文本（截断） |
| `truncated` | `boolean` | 是否被裁剪 |
| `focusHint` | `string \| null` | 截断时提示聚焦的目标区域/表单 |
| `bytes` | `number` | 序列化后字节数，`≤ OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES`（默认 32768） |

- 截断规则：先保留表单字段与提示文本，再保留表格前 N 行（按剩余预算），从尾部丢弃并置 `truncated: true`；`read_table` 可单独取某张表的分页行（**从原始未裁剪表分页**，快照裁剪丢行/弹表不影响 read_table）。`read_page` 的 `focus` 作为裁剪优先级：匹配的表单/表格排在前面优先保留，`focusHint` 指向 focus 目标。
- 快照**不含**整页 HTML、脚本、样式、隐藏字段值；密码类字段值不返回。

### 3.2 `BrowserWritePayload`（写工具参数 & 确认卡 metadata `openhive_browser`）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `system` | `string` | 是 | site skill 的系统 id |
| `object` | `string` | 是 | 对象描述（哪条记录/哪个表单，如「表单：新增线索登记」） |
| `operation` | `"create" \| "update" \| "delete" \| "submit" \| "confirm"` | 是 | 操作类型 |
| `target` | `string` | 是 | 页面元素 ref 或按钮 ref（桥执行用） |
| `changes` | `{ field, before, after }[]` | 是 | 字段级 diff；新增时 `before` 为空串或 `null` |
| `basis` | `string` | 是 | 变更来源依据（用户输入/页面数据/材料来源摘要） |
| `snapshotId` | `string \| null` | 否 | 最近一次读取的 `snapshotId`，用于留痕回链 |

- `submit_form` / `save_record` / `delete_record` / `click_write_button` 的入参都包含以上字段（`click_write_button` 无字段变更时 `changes` 可为 `[]`，仍须 `basis` 与 `object`）。
- 权限 metadata 与工具入参是同一份规范化对象（`session/tools.ts` 写入），确认卡展示与执行内容一致。

### 3.3 桥消息（WebSocket JSON 文本帧）

| 类型 | 方向 | 形状 |
|---|---|---|
| `auth` | 桥 → 服务端 | `{ type:"auth", token, terminalName, version }` |
| `auth_ok` | 服务端 → 桥 | `{ type:"auth_ok", connectionId }` |
| `ping` / `pong` | 双向 | `{ type:"ping" \| "pong", ts }` |
| `call` | 服务端 → 桥 | `{ type:"call", requestId, tool, args, timeoutMs }` |
| `result` | 桥 → 服务端 | `{ type:"result", requestId, ok, data?, error?: { code, message, snapshot?, screenshot?, screenshotOmitted? } }`（失败附件见 data-model §3.4；FR-015） |
| `event` | 桥 → 服务端 | `{ type:"event", event: "auth_required" \| "tab_closed", ... }`（可选诊断） |

### 3.4 错误码（工具结果 `error.code`，前后端统一）

| code | 含义 | 是否可重试（相同操作） |
|---|---|---|
| `bad_input` | 工具参数/目标字段不合规（含只读字段、非 http/https 链接、畸形写载荷） | 否（修正参数/目标后再由用户决定） |
| `bridge_offline` | 无在线助手/连接断开 | 否（需重新接入） |
| `not_paired` | 未配对/绑定已撤销 | 否（需重新配对） |
| `session_mismatch` | 非当前执行会话的调用 | 否 |
| `session_busy` | 同用户队列等待超时 | 否（提示稍后） |
| `auth_required` | 登录页/验证码/人脸/语音/UKey 弹窗 | 否（交还本人完成） |
| `page_mismatch` | 页面与 site skill 识别特征不符 | 否（停下报告） |
| `element_not_found` | 找不到目标元素/不可见 | 否（停下报告） |
| `write_failed` | 提交动作失败（页面报错/网络错） | 否（不自动重试） |
| `result_mismatch` | 提交后回读与预期不符 | 否（立刻停止报告） |
| `snapshot_limited` | 快照超上限（随 `data` 附截断结果，不是失败） | — |
| `timeout` | 调用超时 | 写操作否；只读可人工重发 |
| `browser_unavailable` | 浏览器未启动/调试端口不可用 | 否（诊断提示） |
| `user_takeover` | 用户已接管浏览器（默认来自页面可信输入监听时间戳，或上层注入活动标记） | 否（等待用户结束） |
| `forbidden_action` | 命中 site skill `forbidden` 禁止项（按钮/字段/页面/URL），已拒绝执行 | 否（停下报告） |

- 失败附件（FR-015）：`page_mismatch` / `element_not_found` 的失败结果可带 `snapshot`（有界 `PageSnapshot`，≤ 快照上限）与 `screenshot: { mimeType, data }`（≤ `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES`，默认 4 MiB；超限/不可用省略并置 `screenshotOmitted: true`）；`auth_required` 仅带快照摘要不带截图。中继只对这三个错误码透传附件，保持 `isError: true` 与 `code`/`message`。

## 4. 站点 skill 文件

- 路径：`skills/browser-automation/sites/<system-id>.md`（部署到 `OPENHIVE_SYSTEM_SKILLS_ROOT/browser-automation/sites/`）；`<system-id>` 仅允许 `[a-z0-9_-]`，读取时做路径段校验防穿越。
- Frontmatter（字段名固定在 `auth/browser-automation.ts` 或 relay 常量，测试断言形状）：

| 字段 | 说明 |
|---|---|
| `id` | 系统 id（与文件名一致） |
| `name` | 系统中文名 |
| `entry_urls` | 入口 URL 列表/特征 |
| `page_fingerprint` | 页面识别特征（标题/关键字段/URL 片段） |
| `auth_signals` | 登录/认证页识别特征 |
| `forbidden` | 禁止自动操作的对象/按钮/页面 |
| `writes` | 写操作按钮/表单映射说明 |
| 正文 | 字段语义对照表 + 常见操作流程 + 结构变化降级策略 |

- M1 只交付试点系统一份；`list_systems` 列出可用 site skill，`get_site_skill(system)` 返回原文（只读工具）。
- 远端桥终端可能没有本地站点技能文件：中继在派发 `open_page` / 写工具以及带可选 `system` 参数的 `read_page` / `read_table` / `fill_field` / `click_navigation` 时把 `{ entry_urls, page_fingerprint, auth_signals, forbidden, writes }` 作为内部参数 `_site_skill` 下发，桥与本地技能合并缓存后用于入口指纹/认证信号/禁止项硬拦（不进入用户入参/审计 detail）；服务端技能缺失或非法时显式告警并按无技能继续派发（桥退回本地技能/通用启发式）。`forbidden` 匹配形状见 bridge-protocol §5；命中即 `forbidden_action` 且不执行动作。无前缀 forbidden 规则仅匹配本次操作目标（按钮/字段/target ref），不匹配整页正文；页面级禁止须显式 `page:`/`title:`/`url:`/`text:` 前缀。

## 5. 操作日志（复用 `auth.audit_event`）

| 审计列 | 取值 |
|---|---|
| `occurred_at` | Unix 秒（系统写入） |
| `actor_id`/`actor_name`/`actor_police_no` | 写入时快照（复用 `OpenhiveAudit.写一行` / `usersByIds`） |
| `board` | `"browser-automation"` |
| `action` | `"browser.write"`（追加进 `AUDIT_ACTIONS`） |
| `target_type` | `"browser_system"` |
| `target_id` | 站点 `system` id |
| `result` | `ok`（成功）/ `failed`（失败或结果不符）/ `denied`（用户拒绝确认） |
| `detail` | `{ object, operation, changes, snapshotId, basis, code? }`（失败附错误码；绝不放页面正文或认证信息） |

- 写入点：
  - 中继执行写工具后：成功 / 失败 / 结果不符 → `ok` / `failed`（`server/openhive/browser-audit.ts` 复用 `auth/audit.recordAuditEvent`，失败只 `console.warn` 不改变工具结果）。
  - 内核 `session/tools.ts` 写工具权限询问被用户拒绝 → `denied`（`browser-write-audit.ts`，复用 `permission/openhive-audit-denied.ts` 的惰性池 + 目录推 userId 模式，永不抛）。
- 查询：`AuditQuery` 增加可选 `actorId` / `targetType` / `targetId`；`GET /openhive/governance/audit-log` 透传同名查询参数（管理端权限沿用现有 `audit-log` 板块授权）。

## 6. 状态机

### 6.1 接入引导（前端卡片 + 服务端 status）

```
unpaired ──(生成配对码+下载)──▶ pairing ──(桥 pair 成功 & WS auth_ok)──▶ ready
   ▲                              │                                        │
   └────────(配对超时/失败/撤销)──┴────────────(连接断开/心跳超时)──▶ offline（可检查/重连）
```

- `GET /openhive/browser-automation/status` 返回 `{ enabled, state: "unpaired"|"pairing"|"offline"|"ready", terminalName?, lastSeenAt? }`。
- 服务端状态由「有无有效绑定 + 有无在线连接 + 有无未过期配对码」推导，前端只渲染。

### 6.2 一次写操作

```
准备(读快照→填字段，可逆) ──▶ 调用写工具(带 BrowserWritePayload)
   ──▶ 内核权限 ask(metadata.openhive_browser)
        ├─ 拒绝(reject) ⇒ 中止，页面不变，审计 denied
        └─ 确认(once) ⇒ 中继派发桥执行 ⇒ 回读结果
             ├─ 成功且一致 ⇒ 审计 ok，汇报结果
             ├─ 失败/结果不符 ⇒ 审计 failed，立刻停止报告，不自动重试
```

## 7. 不变量（测试须钉住）

1. `auth.browser_bridge` 明文 token 不存在；`token_hash` 唯一；每用户 M1 至多一条 `revoked_at IS NULL`。
2. 写工具未经 `ctx.ask` 批准不会到达中继；`always` 不能把写工具变成永久 allow（前端无该按钮、服务端 `always: []`、capability 规则含显式 `ask`）。
3. 中继只向 `_meta.openhive/user` 对应的在线连接派发；目录必须在 `<workspaceRoot>/<user>/<project>`；无在线连接时绝不静默落到别的连接。
4. 单次快照序列化字节 ≤ 配置上限；超限结果 `truncated = true` 且有 `focusHint`。
5. 同用户同时只有一个 active 任务；不同 sessionID 不能并发/接管。
6. 会话历史中不存确认卡全文；审计 detail 不含页面正文/凭据。
7. 无有效绑定/在线连接时，所有浏览器工具返回结构化错误，不抛未捕获异常；`auth_required` / `page_mismatch` / `result_mismatch` 不触发任何自动重试。
