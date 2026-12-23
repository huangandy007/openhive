# Contract · HTTP API（028 浏览器自动化）

前缀固定 `/openhive/browser-automation`，新增于 `packages/opencode/src/server/openhive/browser-automation.ts`（`HttpRouter.use` 风格，挂载进 `server/routes/instance/httpapi/server.ts`）。身份默认走 `User.Service`（cookie 验签）；仅 `bridge/pair` 与 `bridge/ws` 在 `user-identity.ts` 精确豁免，改用配对码 / bridge token 认证。

## 1. 状态（登录用户）

`GET /openhive/browser-automation/status`

```json
{
  "enabled": true,
  "state": "ready",            // unpaired | pairing | offline | ready
  "terminalName": "办公室电脑",
  "lastSeenAt": 1798000000,
  "diagnostic": "browser_unavailable"   // 可选；仅当在线桥自检上报浏览器不可用/被占用/未找到
}
```

- 功能关闭（`OPENHIVE_BROWSER_AUTOMATION_ENABLED !== "1"`）：返回 `200 { "enabled": false, "state": "unpaired" }`，前端隐藏引导卡。该 env 同时是 FR-024 模型合规的部署门控：开启即表示部署方已确认模型端点合规；M1 无运行期端点审批接口（现场验收记缺口表）。
- FR-005：本端点在接入引导卡片显示/检查时反映在线/配对状态；任务内首次浏览器操作类工具调用另由中继检查 `not_paired`/`bridge_offline`，首次读/操作页面以 `auth_required` 报告未登录。
- 不泄露其他用户信息；`state` 推导规则见 data-model §6.1。
- `diagnostic`（可选，FR-002）：桥在 auth/ping 帧上报 `diagnostics.browser` 时映射为
  `browser_unavailable` / `browser_busy` / `browser_not_found`；`available`/`unknown` 时省略。前端据此显示固定诊断与重试。

## 2. 生成配对码（登录用户）

`POST /openhive/browser-automation/pairing-codes`

```json
{
  "code": "7F3K9Q2A",
  "expiresAt": 1798000600,
  "downloadUrl": "/openhive/browser-automation/bridge/download?code=7F3K9Q2A"
}
```

- 每用户覆盖旧码；TTL 默认 600s（`OPENHIVE_BROWSER_PAIRING_TTL_SECONDS`）；返回一次性配对码。下载文件名包含同一配对码，助手首次运行时可从自身文件名自动读取（无需用户手抄）；卡片也展示配对码供无法读取文件名时手输。

## 3. 下载本机助手（登录用户）

`GET /openhive/browser-automation/bridge/download?code=<配对码>`

- 校验当前登录用户正是该配对码的持有者；服务器从部署配置的助手二进制路径（`OPENHIVE_BROWSER_BRIDGE_BIN`）流式返回，`Content-Type: application/octet-stream`，`Content-Disposition: attachment; filename="openhive-browser-bridge-<code>-s-<base64url(origin)>.exe"`（`origin` 为本请求的 `http(s)://host[:port]`，host 取 `x-forwarded-host` → `host` → 请求 URL，协议取 `x-forwarded-proto` → 请求 URL；仅暴露配对码与服务端 origin，不含 token）。远端终端上的助手据文件名内嵌 origin 找到配对服务端（FR-019）。
- 未配置二进制 → `404 { "ok": false, "code": "binary_unavailable", "message": "..." }`；下载不消费配对码（配对发生在助手运行后）。
- 该端点走 cookie 身份门（浏览器下载），不豁免。

## 4. 助手配对（无 cookie，配对码认证）

`POST /openhive/browser-automation/bridge/pair`

请求：`{ "code": "7F3K9Q2A", "terminalName": "办公室电脑", "version": "0.1.0" }`

成功 `200`：

```json
{ "ok": true, "bridgeId": "bbr_...", "token": "<bridgeToken 明文，仅此一次>", "serverUrl": "ws://<host>/openhive/browser-automation/bridge/ws" }
```

- `serverUrl` 的 `ws://` / `wss://` 与下载文件名 origin 同一协议判定：`x-forwarded-proto`（http/https）→ 请求 URL 协议 ⇒ http 部署给 `ws://`、https 部署给 `wss://`；host 取 `x-forwarded-host` → `host` → 请求 URL。反向代理须转发 host 与 proto 头。

失败：
- `401 { "ok": false, "code": "pairing_invalid", "message": "配对码无效或已过期" }`（过期、已消费、不存在统一同码，不泄露细节；错误尝试限流由实现按 IP/码记录日志）；
- `400 { "ok": false, "code": "bad_request", ... }`。

行为：单事务内把该用户所有 `revoked_at IS NULL` 的旧绑定置 `revoked_at = now`，插入新 `auth.browser_bridge` 行，配对码置已消费；返回新 token（库中只存 SHA-256）。

## 5. 助手长连接（无 cookie，bridge token 认证）

`GET /openhive/browser-automation/bridge/ws`（WebSocket upgrade，沿用 PTY 的 `request.upgrade` + `WebSocketTracker` 收尾模式）

- 连接建立后 **5s 内**必须发首帧 `{ "type": "auth", "token": "<bridgeToken>", "terminalName": "...", "version": "..." }`；校验 token 哈希对应未撤销绑定 → 回 `auth_ok` 并注册进 `BrowserHub`；否则关闭（4401）并不进入在线表。
- 协议详见 [bridge-protocol.md](./bridge-protocol.md)。

## 6. 操作日志查询（复用既有治理审计出口）

`GET /openhive/governance/audit-log`（现有，权限沿用 `audit-log` 板块授权；**M1 不新增界面**）

- 新增可选查询参数：`actorId`（精确用户 id）、`targetType`（如 `browser_system`）、`targetId`（站点 system id）；原有 `from/to/actor/action/result/q/page/pageSize` 不变。
- 浏览器写日志为 `action = "browser.write"`、`board = "browser-automation"`、`target_type = "browser_system"`、`target_id = <system>`，`detail` 字段见 data-model §5。
- 响应逐字复用现有 `AuditPage` 形状（`total/page/pageSize/items`）；不新增路由、不新增管理员界面（spec Clarifications Q3）。

## 7. 错误与边界

- 用户身份缺失 → 401（身份门）；跨用户访问他人配对码/绑定 → 404/403，不泄露存在性（下载端点用所属用户校验）。
- 所有响应 JSON；不返回 HTML 错误页；日志不回显配对码明文 / bridge token / 页面正文。
- 功能开关关闭时，除 `status`（`enabled:false`）外的业务端点返回 404。
