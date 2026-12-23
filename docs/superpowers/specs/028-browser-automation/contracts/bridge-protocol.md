# Contract · 本机助手 ↔ 服务端 WS 协议（028）

传输：`/openhive/browser-automation/bridge/ws` 上的 WebSocket JSON 文本帧；一用户 M1 至多一条 online 连接（新连接认证成功时替换并关闭旧连接）。

## 1. 握手

```
桥 → 服务: {"type":"auth","token":"<bridgeToken>","terminalName":"办公室电脑","version":"0.1.0"}
服务 → 桥: {"type":"auth_ok","connectionId":"bcon_..."}
```

- 首帧 5s 内未到 / token 不匹配 / 绑定已撤销 → 服务端关闭连接（4401），不入在线表。
- 认证成功后服务端刷新 `auth.browser_bridge.last_seen_at`（节流写入）。

## 2. 心跳

- 桥每 30s 发 `{"type":"ping","ts":<epochMs>}`；服务端回 `{"type":"pong","ts":<同值>}`。
- 90s 未收到任何消息 → 判离线，关闭连接（4408），未完成调用以 `bridge_offline` 失败。

## 3. 调用 / 结果

```
服务 → 桥: {"type":"call","requestId":"req_...","tool":"<工具名>","args":{...},"timeoutMs":30000}
桥 → 服务: {"type":"result","requestId":"req_...","ok":true,"data":{...}}
桥 → 服务: {"type":"result","requestId":"req_...","ok":false,"error":{"code":"auth_required","message":"请先在浏览器完成登录"}}
```

- `requestId` 由服务端生成；同一连接内唯一；桥按到达顺序处理（单线程脚本），服务端对同一用户串行派发，一次只有一个在途调用。
- 服务端超时（读/填 30s、写 60s，可配）→ 不等待迟到结果（按 requestId 丢弃），返回 `timeout`；写工具超时**不自动重试**。
- 工具名 = 中继 MCP 工具名去掉 `openhive-browser_` 前缀的短名（与 `auth/browser-automation.ts` 常量一致，避免两处手写漂移）。

## 4. 工具（桥执行面）

只读 / 导航 / 可逆填写（由 capability allow，不弹确认）：

| 工具 | args | data |
|---|---|---|
| `open_page` | `{ system, url? }` | `{ url, title, snapshot }`（超上限按上限裁剪） |
| `read_page` | `{ focus?: string }` | `PageSnapshot` |
| `read_table` | `{ ref: string, offset?: number, limit?: number }` | `{ headers, rows, rowCount, truncated }` |
| `fill_field` | `{ ref: string, value: string }` | `{ ok: true, ref }`（仅填/选，不触发提交） |
| `click_navigation` | `{ ref: string }` | `{ ok: true, snapshot? }`（仅链接/标签页类） |
| `screenshot` | `{ reason: string }` | MCP image content（按需；大小受限） |
| `list_systems` | `{}` | `{ systems: [{ id, name }] }` |
| `get_site_skill` | `{ system: string }` | `{ system, content }`（site skill 原文；只读） |

写操作（capability 显式 `ask`，必须经内核确认卡；参数含 `BrowserWritePayload`）：

| 工具 | 语义 |
|---|---|
| `submit_form` | 提交表单 |
| `save_record` | 保存记录 |
| `delete_record` | 删除记录 |
| `click_write_button` | 确认/删除/保存类按钮点击 |

写工具 `args` 必含 `{ system, object, operation, target, changes, basis, snapshotId? }`（见 data-model §3.2）；执行后桥必须**回读页面**并在 `data` 返回：

```json
{
  "ok": true,
  "verification": { "status": "ok", "evidence": "列表出现新行 / 成功提示「保存成功」", "snapshotId": "snap_..." },
  "snapshot": { "...": "可选裁剪后的最新快照" }
}
```

- 回读与预期不符 → `ok:false, error:{ code:"result_mismatch", message }`（写入审计为 `failed`，不自动重试）。
- 提交动作本身失败 → `code:"write_failed"`。
- 任何写工具执行前发现登录/认证页 → `code:"auth_required"`，不执行写入。

## 5. 认证中断与异常

- 桥检测到登录页 / 验证码 / 人脸 / 语音 / UKey 弹窗（通用特征 + site skill `auth_signals`）→ 立即停止任何后续页面操作，当前调用返回 `auth_required`；中继与 AI 不代填、不重试。
- 页面与 site skill `page_fingerprint` 不符 → `page_mismatch`；找不到元素 → `element_not_found`；二者都要求 AI 停止并报告（附快照摘要/截图）。
- 用户手动接管浏览器：桥在操作前检测焦点/用户活动标记，返回 `user_takeover`（可选错误码，复用 `auth_required` 同级暂停语义：暂停等待用户结束）。
- 禁止工具：桥**不实现**通用 `click` / 任意 JS 执行 / 表单 Enter 提交；`fill_field` 不得触发提交（CDP 层只 set value + input/change 事件，不派发 Enter）。

## 6. 快照裁剪（桥与中继同一规则）

- 上限取 `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES`（默认 32768 字节）；序列化后超过上限时按 data-model §3.1 规则截断并置 `truncated:true`、`focusHint`。
- 中继在返回工具结果前**再次校验**字节数（受信侧兜底），超限按同一规则截断；测试钉「中继不依赖桥自觉」。

## 7. 配对码在文件名中的约定

- 下载文件名 `openhive-browser-bridge-<code>.exe`；桥启动时依次取：`--pair <code>` 参数 → 环境变量 `OPENHIVE_BRIDGE_PAIR_CODE` → 自身文件名匹配 `openhive-browser-bridge-([A-Z0-9]{8})`。均无则打印一行中文指引「请在 openhive 右侧卡片复制配对码，重新运行本程序：openhive-browser-bridge.exe --pair <配对码>」并退出（不常驻）。
- 配对成功后 token 保存在用户目录 `openhive-browser-bridge/bridge.json`（仅本人可读写；权限收紧），后续启动直接复用token 重连。
