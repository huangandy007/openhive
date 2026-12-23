# Contract · MCP 工具、权限与审计（028）

## 1. MCP server 条目

- 名称：`openhive-browser`（常量 `BROWSER_MCP_SERVER`，`packages/auth/src/builtin-mcp.ts` 与工具名校验共用一份；**只此一处**）。
- 类型：`remote`，`url: http://127.0.0.1:<relayPort>/mcp`；由进程内中继启动后经 `mcp-config-writer.ts` 串行写者写入全局配置；`replaceGlobalMcp` 因它在 `BUILTIN_MCP_SERVERS` 中而原样保留。
- 中继 MCP server 实现复用 `@modelcontextprotocol/sdk/server` + `WebStandardStreamableHTTPServerTransport`（与 `case-mcp-http.ts` 相同的 stateless 每请求建 server 用法；不建会话表，关闭时机在响应体流完后）。工具清单与 `bridge-protocol.md §4` 一致，工具名前缀由 `McpCatalog.toolName("openhive-browser", name)` 生成。

## 2. capability 规则（`AccessSession.sessionRuleset` + `access.ts`）

- `McpServerNaming` 新增可选 `askTools?: readonly string[]`（由 `access.ts` 的 `mcpServerNaming` 对 `openhive-browser` 填入写工具完整名，来源常量）。
- 规则顺序（`evaluate` 取 `findLast`）：
  1. `{ permission: "openhive-browser_*", pattern: "*", action: "allow" }`（builtin server allow）
  2. 每个写工具：`{ permission: "openhive-browser_<writeTool>", pattern: "*", action: "ask" }`
  3. 其余既有规则不变（客户端规则仍排前、capability 在后：`Permission.merge` 规则不变）。
- 结果：读/填工具可见且直接执行；写工具可见（不 deny）但每次调用必然 `ask`；未知工具不在清单中，不可调用。
- `BUILTIN_MCP_SERVERS` 追加 `openhive-browser`；按 `auth/builtin-mcp.ts` 信任边界，本 server 内部（第③层）必须具备动作级硬拦：中继每次调用做 `_meta` 身份门 + 在线绑定校验 + 单用户会话绑定 + 写工具参数规范化校验；不满足即结构化拒绝。身份/会话门拒绝必须输出安全结构化日志（`{event:"browser.gate.rejected", reason, userId|null, sessionId|null, tool}`），不含目录路径/原始 `_meta`/token，且绝不把不可信 user id 写成审计操作人（FR-021 / US6 AS6）。
- FR-005：在线/配对检查在首次浏览器操作类工具调用（本地 `list_systems`/`get_site_skill` 除外）派发前完成；登录态在首次读/操作页面时由 `auth_required` 返回。FR-020：M1 每账号单终端，任务固定于该终端与当前标签页不漂移（M2 多终端）。FR-024：模型合规为部署 env 门控，无运行期端点审批。

## 3. 内核工具执行（`session/tools.ts` MCP 循环）

现有代码对每个 MCP 工具调用 `ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })`。**只对浏览器写工具**改为：

```ts
ctx.ask({
  permission: key,                       // 完整工具名 openhive-browser_submit_form 等
  metadata: { openhive_browser: normalizeWritePayload(args) }, // 与工具入参同一份
  patterns: ["*"],
  always: [],                            // 不允许"总是允许"持久放行
})
```

- `normalizeWritePayload` 校验 `{system, object, operation, target, changes, basis, snapshotId?}` 形状；形状非法时直接失败（不进入权限询问、不派发），避免展示一份与执行不一致的卡片。
- 写工具未获批准（用户点拒绝 / 权限层例外）→ `RejectedError` 抛出，MCP 工具不会执行；此时写一条 `denied` 操作审计（`browser-write-audit.ts`）。
- `mcpMeta` 追加可选的 `openhive/session`（`mcp/openhive-identity.ts` 新增常量；`session/tools.ts` 传 `input.session.id`），用于中继会话绑定。

## 4. 前端确认卡（权限 dock 适配）

- `packages/app/src/pages/session/composer/session-permission-dock.tsx`：当 `request.metadata` 中存在形状合法的 `openhive_browser` 对象时走浏览器写确认视图（新纯展示组件 `browser-write-confirm.tsx`）：
  - 标题：「确认提交写操作」；
  - 正文：目标系统、对象、操作类型（中文标签）、字段级 diff 表格（字段 / 改前 / 改后）、变更来源依据；
  - 按钮：仅「确认提交」（映射 `onDecide("once")`）与「拒绝」（映射 `onDecide("reject")`）；**不显示「总是允许」**；无默认选中、不自动聚焦。
  - 既有非浏览器权限请求的渲染与文案原样不变（回归测试守住）。
- 确认卡展示数据全部来自 `request.metadata.openhive_browser`，不从自然语言回复解析。
- 固定中文短语集中在 `packages/app/src/browser-automation/copy.ts`，测试只断言这里定义的固定短语。

## 5. 操作审计（复用 `auth.audit_event`）

动作：`browser.write`（追加到 `packages/auth/src/audit.ts` 的 `AUDIT_ACTIONS`）。写入与查询字段映射见 data-model §5；查询参数新增 `actorId` / `targetType` / `targetId`（`AuditQuery`、`listAuditEvents`、`governance-audit.ts` 透传）。

| 事件 | 写入点 | result |
|---|---|---|
| 用户拒绝确认 | 内核 `session/tools.ts` 写工具 `ctx.ask` 失败分支 → `browser-write-audit.ts` | `denied` |
| 确认后提交并回读成功 | 中继写工具执行完成 → `browser-audit.ts` | `ok` |
| 提交失败 / 回读不符 / 超时 / 认证中断 | 中继写工具执行完成 → `browser-audit.ts` | `failed`（detail 附 `code`） |

- 审计写入失败只 `console.warn`，不改变操作结果（与 `server/openhive/audit.ts` 同口径）；`detail` 不含页面正文、密码、token。

## 6. 身份门与豁免（`user-identity.ts`）

- 精确豁免：`POST /openhive/browser-automation/bridge/pair`、`GET /openhive/browser-automation/bridge/ws`（不做前缀通配，遵循该文件既有注释口径）。
- 这两个端点内部自行校验：pair 用一次性配对码；ws 用首帧 bridge token。其他 `/openhive/browser-automation/*`（status、pairing-codes、download）仍受 cookie 身份门保护。

## 7. 工具返回约定（给模型）

- 成功：MCP text content 为 JSON 字符串 `{ "ok": true, ... }`（读快照为 `PageSnapshot`；写工具成功为 `{ "ok": true, "summary": { system, object, operation, target, verification: "ok", evidence, snapshotId }, "verification": {...}, "snapshot"?: ... }`，`summary` 由中继用已校验 payload + 回读 verification 确定性重建，供模型直接汇报「做了什么 + 结果是什么」）；失败：`{ "ok": false, "code": "<错误码>", "message": "<中文提示>" }`，同时工具结果作为错误（`isError`），避免模型把失败当成功继续点击。
- 失败附件（FR-015）：`page_mismatch` / `element_not_found` / `auth_required` 的失败 JSON 可附 `snapshot`（中继受信侧按 `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES` 二次裁剪）与 `screenshot`（仅 ≤ `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES`，超限省略并置 `screenshotOmitted: true`；`auth_required` 只带快照不带截图）；其余错误码不透传伪造附件。
- `forbidden_action`：命中 site skill `forbidden` 时返回固定文案「该操作命中站点技能禁止事项，已拒绝执行；请停下并报告。」。
- 可操作提示：`auth_required` 文案固定为「请先在浏览器中完成登录/认证，完成后告诉我继续」；`page_mismatch` / `element_not_found` / `result_mismatch` 文案固定为停下报告；工具描述与系统 skill 明确「失败不得自行重试写操作/不得猜着点」。
