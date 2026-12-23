# Contract · 本机助手 ↔ 服务端 WS 协议（028）

传输：`/openhive/browser-automation/bridge/ws` 上的 WebSocket JSON 文本帧；一用户 M1 至多一条 online 连接（新连接认证成功时替换并关闭旧连接）。

## 1. 握手

```
桥 → 服务: {"type":"auth","token":"<bridgeToken>","terminalName":"办公室电脑","version":"0.1.0","diagnostics":{"browser":"unavailable"}}
服务 → 桥: {"type":"auth_ok","connectionId":"bcon_..."}
```

- `diagnostics`（可选，FR-002）：桥自检 `diagnostics.browser ∈ {available, unavailable, busy, not_found, unknown}`；best-effort，缺失/非法忽略，不阻断认证。

- 首帧 5s 内未到 / token 不匹配 / 绑定已撤销 → 服务端关闭连接（4401），不入在线表。
- 认证成功后服务端刷新 `auth.browser_bridge.last_seen_at`（节流写入）。

## 2. 心跳

- 桥每 30s 发 `{"type":"ping","ts":<epochMs>,"diagnostics":{...}}`（`diagnostics` 可选，同 §1）；服务端回 `{"type":"pong","ts":<同值>}`。
- 90s 未收到任何消息 → 判离线，关闭连接（4408），未完成调用以 `bridge_offline` 失败。

## 3. 调用 / 结果

```
服务 → 桥: {"type":"call","requestId":"req_...","tool":"<工具名>","args":{...},"timeoutMs":30000}
桥 → 服务: {"type":"result","requestId":"req_...","ok":true,"data":{...}}
桥 → 服务: {"type":"result","requestId":"req_...","ok":false,"error":{"code":"auth_required","message":"请先在浏览器完成登录"}}
桥 → 服务: {"type":"result","requestId":"req_...","ok":false,"error":{"code":"page_mismatch","message":"...","snapshot":{...},"screenshot":{"mimeType":"image/png","data":"<base64>"},"screenshotOmitted":false}}
```

- 失败附件（FR-015）：`page_mismatch` / `element_not_found` 的 `error` 可附带**有界快照** `snapshot`（≤ 快照上限）与**页面截图** `screenshot`（仅在截图上限 `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES` 内；超限/失败则省略并置 `screenshotOmitted:true`）；`auth_required` **只附快照摘要，不附截图**——即使桥被篡改/误带 `screenshot` 或 `screenshotOmitted`，中继与 MCP 受信侧也按错误码强制丢弃（不信任桥自报）。无关错误码不得附附件（中继侧按码白名单过滤）。

- `requestId` 由服务端生成；同一连接内唯一；桥按到达顺序处理（单线程脚本），服务端对同一用户串行派发，一次只有一个在途调用。
- 服务端超时（读/填 30s、写 60s，可配）→ 不等待迟到结果（按 requestId 丢弃），返回 `timeout`；写工具超时**不自动重试**。
- 工具名 = 中继 MCP 工具名去掉 `openhive-browser_` 前缀的短名（与 `auth/browser-automation.ts` 常量一致，避免两处手写漂移）。
- 内部参数 `_site_skill`：中继在派发 `open_page` / 写工具，以及带可选 `system` 参数的 `read_page` / `read_table` / `fill_field` / `click_navigation` 时附带的站点技能字段 `{ entry_urls, page_fingerprint, auth_signals, forbidden, writes }`（服务端读取站点技能文件后下发；**不是**用户入参，不进入写审计 detail）。桥校验时剥离该字段并合并本地站点技能（服务端非空字段优先）并缓存供后续调用复用；服务端技能缺失/非法时告警并按无技能继续派发，桥退回本地技能/通用启发式。
- FR-005 检查时机：中继在**首次浏览器操作类工具调用**派发前检查未配对（`not_paired`）与无在线连接（`bridge_offline`），首次读/操作系统页面时由桥以 `auth_required` 报告未登录/认证页；`list_systems` / `get_site_skill` 为本地只读工具，不要求在线。FR-020 固定页：一次任务固定作用于会话绑定的终端连接与当前页面/标签页，只有显式 `open_page` / `click_navigation` 会改变页面；M1 每账号单终端，M2 多终端选定。

## 4. 工具（桥执行面）

只读 / 导航 / 可逆填写（由 capability allow，不弹确认）：

| 工具 | args | data |
|---|---|---|
| `open_page` | `{ system, url? }`（`url` 与站点入口地址只允许 http/https） | `{ url, title, snapshot }`（超上限按上限裁剪） |
| `read_page` | `{ focus?: string, system?: string }`（`focus` 作为裁剪优先提示） | `PageSnapshot` |
| `read_table` | `{ ref: string, offset?: number, limit?: number, system?: string }`（始终从**未裁剪原始表**分页） | `{ headers, rows, rowCount, truncated }` |
| `fill_field` | `{ ref: string, value: string, system?: string }` | `{ ok: true, ref }`（仅填/选，不触发提交） |
| `click_navigation` | `{ ref: string, system?: string }` | `{ ok: true, snapshot? }`（仅链接/标签页类） |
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
  "summary": {
    "system": "pilot-system",
    "object": "表单：修改记录",
    "operation": "update",
    "target": "btn_save",
    "verification": "ok",
    "evidence": "列表出现新行 / 成功提示「保存成功」",
    "snapshotId": "snap_..."
  },
  "verification": { "status": "ok", "evidence": "列表出现新行 / 成功提示「保存成功」", "snapshotId": "snap_..." },
  "snapshot": { "...": "可选裁剪后的最新快照" }
}
```

- `summary`（FR-012 fix wave2）：确定性「做了什么 + 结果是什么」摘要，字段来自 payload 与回读 verification；桥构造并随成功结果返回，中继用已校验 payload + verification **重建**同名 `summary` 输出给模型（不信任桥/模型自由文本；超限时按 summary → verification 顺序裁剪长文本）。SKILL 要求直接按 `summary` 汇报。
- 回读与预期不符 → `ok:false, error:{ code:"result_mismatch", message }`（写入审计为 `failed`，不自动重试）。
- 写后回读判定（FR-012/013）：桥在 fill 之后、点击之前取一次基线快照；点击后必须有相对该基线的可观察结果（新成功提示、URL/标题/列表/表单变化、或预期值落到只读/结果区/新页面），否则即使输入框已被 fill 改成目标值也不得判成功（`result_mismatch`）。写前快照只用于排除预先存在的值。
- 提交动作本身失败 → `code:"write_failed"`。
- 任何写工具执行前发现登录/认证页 → `code:"auth_required"`，不执行写入。
- 只读字段（`FieldSnapshot.readonly=true`）拒填：`fill_field` 或写工具 `changes` **需要编辑**且指向只读字段 → `bad_input`，0 次 fill/click。
- 写载荷语义（FR-009/FR-012）：只有 `operation !== "delete"` 且 `changes[].after` 为非空意图变更字符串（与 `before` 不同）的字段才会在点击前 fill；`operation === "delete"` 或 `after === null` 仅作确认卡/审计的描述性 diff，**不填/不清**字段，也不因目标字段只读而拒；`click_write_button` / `delete_record` 可带空 `changes` 直接点击写目标。

## 5. 认证中断与异常

- 桥检测到登录页 / 验证码 / 人脸 / 语音 / UKey 弹窗（通用特征 + site skill `auth_signals`）→ 立即停止任何后续页面操作，当前调用返回 `auth_required`；中继与 AI 不代填、不重试。
- 页面与 site skill `page_fingerprint` 不符 → `page_mismatch`；找不到元素 → `element_not_found`；二者都要求 AI 停止并报告（附快照摘要/截图）。
- 用户手动接管浏览器：桥在操作前检测焦点/用户活动标记，返回 `user_takeover`（可选错误码，复用 `auth_required` 同级暂停语义：暂停等待用户结束）。默认来源是页面级监听：`PAGE_SNAPSHOT_SCRIPT` 记录 trusted `pointerdown`/`mousedown`/`keydown` 的时间戳并随页面状态返回（程序化 fill/click 不产生可信事件，不误报）；上层可另行注入活动 provider 合并取较近者。
- URL 协议边界（FR-023）：`open_page` 目标地址、驱动 `Page.navigate` 与可导航链接只允许 http/https（相对链接继承当前页协议）；先剥离 ASCII 控制字符（`\t`/`\n`/`\r`/NUL）再判协议，`java\nscript:` / `java\tscript:` / `da\nta:` 等绕过一律拒绝；`file:`/`data:`/`blob:`/`about:`/`javascript:` 等同样拒绝（open_page → `bad_input`，链接不标 `navigate`）。写目标若是锚点，其解析后的 href 亦必须为 http/https，否则按 `element_not_found` 拒绝且 0 次 fill/click。
- `system` 参数格式：`open_page` / 写载荷 `system` 与读/填/点击的可选 `system` 均须匹配 `^[a-z0-9_-]+$`，非法 → `bad_input`（中继在派发前校验，桥侧复核）。
- 站点技能 `forbidden` 运行期硬拦（FR-017/FR-018）：`open_page`（导航前按 URL 预检 + 到达后按页面检查）、`click_navigation` / `fill_field` / 写工具（按页面 + 目标按钮/字段标签）命中禁止项时返回 `forbidden_action` 且不执行点击/填写/导航（pre-URL 命中时）。**作用域**：无前缀默认只匹配本次操作目标（按钮标签/字段标签/target ref），不匹配整页正文；页面级禁止只对显式 `url:`/`title:`/`text:`/`page:` 生效（`page:`=URL+标题+可见正文+提示，`text:` 显式整页文本）；`button:`/`field:` 匹配目标标签；`all:` 显式整页+目标。**匹配形状**：引号词逐个为禁止词（允许单字）；非引号短语 <2 字丢弃；先按 `、,，/;；|` 与 `或` 拆词，`与/和` 仅在两侧片段都 ≥2 字时拆（避免「参与」拆出单字「参」），并去尾部「入口/按钮/控件/页面/区域/功能/操作/场景/选项」后缀，任一词命中即拦。
- 禁止工具：桥**不实现**通用 `click` / 任意 JS 执行 / 表单 Enter 提交；`fill_field` 不得触发提交（CDP 层只 set value + input/change 事件，不派发 Enter）。

## 6. 快照裁剪（桥与中继同一规则）

- 上限取 `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES`（默认 32768 字节）；序列化后超过上限时按 data-model §3.1 规则截断并置 `truncated:true`、`focusHint`。`read_page` 的 `focus` 参数用于裁剪优先保留匹配的表单/表格，并在 `focusHint` 指明目标。
- 截图上限独立取 `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES`（默认 4194304 = 4 MiB）；`screenshot` 工具与失败附件截图都只受该上限约束，不共享 32KiB 快照上限。
- 中继在返回工具结果前**再次校验**字节数（受信侧兜底），超限按同一规则截断；测试钉「中继不依赖桥自觉」。

## 7. 配对码与远端服务端地址发现

- 下载文件名 `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`（旧无 `-s-` 文件名仍兼容）：`<code>` 为一次性配对码，`-s-` 段是服务端 origin（`http(s)://host[:port]`，base64url 编码；不含 token 等秘密）。桥启动时从自身文件名同时解析配对码与 origin；服务端 origin 仅接受 http/https。
- 配对码来源依次取：`--pair <code>` 参数 → 环境变量 `OPENHIVE_BRIDGE_PAIR_CODE` → 自身文件名匹配 `openhive-browser-bridge-([A-Z0-9]{8})`。均无则打印一行中文指引「请在 openhive 右侧卡片复制配对码，重新运行本程序：openhive-browser-bridge.exe --pair <配对码>」并退出（不常驻）。
- 配对服务端基地址优先级：显式注入 > `--server <url>` 参数 → 环境变量 `OPENHIVE_BRIDGE_SERVER_URL` → 文件名内嵌 origin → 已有 `bridge.json` 的 `serverUrl` origin（ws→http / wss→https）→ 缺省 `http://127.0.0.1:4096`。
- 配对成功后 token 保存在用户目录 `openhive-browser-bridge/bridge.json`（仅本人可读写；权限收紧），后续启动直接复用 token 重连。
- 开机自启（FR-004）：配对成功后 best-effort 写当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（值名 `OpenHiveBrowserBridge`，无管理员权限）；任何失败只记录日志，不影响配对/连接。`--no-autostart` 或 env `OPENHIVE_BRIDGE_NO_AUTOSTART=1`（亦支持 `OPENHIVE_BRIDGE_AUTOSTART=0`）为 opt-out（不注册并清理已有启动项）；非 Windows 记录 `unsupported`。
