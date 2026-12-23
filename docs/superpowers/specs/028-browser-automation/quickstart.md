# Quickstart · 内网系统浏览器自动化（028）

本文件只列**可运行的验证场景**与命令，不重复实现细节；契约见 [contracts/](./contracts/)，实体见 [data-model.md](./data-model.md)。

## 0. 环境变量（默认关闭，fail-closed）

| 变量 | 默认 | 含义 |
|---|---|---|
| `OPENHIVE_BROWSER_AUTOMATION_ENABLED` | 未设（关） | `=1` 才启用中继/端点/卡片；部署方需先确认模型端点为内网或已批准服务（FR-024） |
| `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES` | `32768` | 单次页面快照字节上限（测试可设小值如 `512`） |
| `OPENHIVE_BROWSER_PAIRING_TTL_SECONDS` | `600` | 配对码有效期 |
| `OPENHIVE_BROWSER_QUEUE_TIMEOUT_MS` | `60000` | 单用户排队等待上限 |
| `OPENHIVE_BROWSER_BROKER` | `local` | 多副本用 `pg`（M1 默认本地）；`pg` 下调用方实例无本地在线桥时经 broker 跨实例派发到 owner，owner 经同一 FIFO/会话队列执行（假 PG 总线端到端已测，真实多副本仍属部署验收） |
| `OPENHIVE_BROWSER_BRIDGE_BIN` | 未设 | 服务端下发下载的助手 exe 路径（未设时下载端点 404） |

本机助手侧（`packages/browser-bridge` 独立进程，非内核 env）：

| 变量 / 参数 | 默认 | 含义 |
|---|---|---|
| `--server <url>` | 无 | 显式指定 openhive 服务端基地址（http/https）；优先级高于环境变量与文件名内嵌 origin |
| `OPENHIVE_BRIDGE_SERVER_URL` | 无 | 服务端基地址覆盖；未设时用下载文件名内嵌 origin，最后兜底 `http://127.0.0.1:4096` |
| `OPENHIVE_BRIDGE_PAIR_CODE` | 无 | 配对码覆盖（优先级低于 `--pair`） |

## 1. 自动化测试（TDD：先红后绿，命令在受影响 package 内跑）

> 根目录 `bun test` 被禁止；必须 `cd` 进 package。

```bash
# 共享常量/迁移/审计查询
cd packages/auth && bun test src/browser-bridge.test.ts src/audit.test.ts

# core：sessionRuleset askTools、保留 skill 名
cd packages/core && bun test src/access/session.test.ts src/skill/reserved.test.ts

# 内核：中继 HTTP/MCP、身份门、hub/队列、桥 WS 路由、写确认 metadata、系统 skill
cd packages/opencode && bun test test/browser-automation/

# 前端：引导卡、确认卡组件、权限 dock 分支、右栏挂载
cd packages/app && bun test src/browser-automation/ src/pages/session/composer/session-permission-dock.test.tsx

# 本机助手：配对码/服务端地址解析、快照裁剪、工具分类、协议信封、写后回读基线、URL 协议边界
cd packages/browser-bridge && bun test

# 门禁（仓库根）
bun run lint
bun run typecheck
```

### 必跑的关键场景（均用脱敏 fixture 页面 + 确定性桩，不联网/不调真实模型/不碰真实内网系统）

1. **快照裁剪**（FR-008）：`OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES=512` 读 fixture 大表格 → `truncated=true`、`focusHint` 非空、序列化字节 ≤ 512；把中继侧再次校验去掉 → 用例红（变异验证）。
2. **写入硬门禁**（FR-009/010/011）：写工具调用 → 权限 `ask` 收到 `metadata.openhive_browser`，字段齐全；用户 `reject` → 桥 0 次收到 `call`、页面未变、审计 `denied`；去掉 capability 的 `askTools` 或 `session/tools.ts` 的 ask → 用例红。
3. **可逆填写不确认**（FR-007）：`fill_field` 直接执行、0 次权限询问；`fill_field` 后不产生提交、无写审计。
4. **拒绝后确认**（FR-012/013）：确认 `once` → 桥执行 → 回读成功 → 审计 `ok`；回读返回不符 → 停止、审计 `failed`、无自动重试（桩若被调用第二次即红）。
5. **认证/异常**（FR-014/015/016）：fixture 登录页/验证码/人脸/UKey → `auth_required`，0 次代填/绕过；页面改版 → `page_mismatch`/`element_not_found` 停下报告；接管/登出/超时同理。
6. **身份与绑定**（FR-019/020/021）：跨用户 `_meta` / 目录越界 / 未配对 → 拒绝且不派发；一次性配对码复用/过期失败；重配对撤销旧绑定；不同 sessionID 在任务执行中被 `session_mismatch` 拒绝。
7. **队列**（FR-026/027）：同一用户两个任务串行、顺序为 FIFO；等待超时 `session_busy`；服务关闭时在途写调用 `bridge_offline` 且不重试。
8. **site skill**（FR-017/018）：`list_systems` / `get_site_skill` 按 system id 返回对应 fixture 文件；非法 id/路径穿越拒绝；缺 `auth_signals` 或结构不符仍能停下。
9. **操作日志查询**（FR-025）：`GET /openhive/governance/audit-log?action=browser.write&actorId=...&targetType=browser_system&targetId=...` 能按用户/系统过滤出 ok/failed/denied；不再额外新建界面（断言无新页面路由）。
10. **开关**（FR-024）：未设 `OPENHIVE_BROWSER_AUTOMATION_ENABLED` 时：配置无 `openhive-browser`、业务端点 404、`status.enabled=false`、前端 0 渲染引导卡；设为 `=1` 后重新验证。
11. **前端**：引导卡状态机 `unpaired→pairing→ready/offline` 与失败诊断；按钮「下载本机助手」「检查」；固定文案无内部术语；权限 dock 仅在 metadata 含 `openhive_browser` 时切换为「确认提交/拒绝」（无「总是允许」），普通权限请求零回归。
12. **最终评审修复回归**：① `fill` 改 DOM 但点击无效果 → `result_mismatch`（点击后才出现成功提示/列表变化才 ok）；② 下载文件名 `-s-<base64url(origin)>` 与 `--server`/env 优先级，远端桥可发现服务端；③ 默认页面监听 trusted 输入触发 `user_takeover`；④ 「您已登录系统/用户登录日志/账号登录记录」不误判 `auth_required`；⑤ 中继把站点技能 `_site_skill` 下发桥（缺失显式告警继续），桥合并/缓存，真实 pilot 技能 `auth_signals` 命中；⑥ `open_page` 与可导航链接/`Page.navigate` 只允 http/https（file/data/blob/about/javascript 拒绝）；⑦ pg 模式两个 `BrowserCallDispatcher` + 假 PG 总线跨实例派发；⑧ app/auth 共用 `fixtures/write-payload-matrix.json` 校验漂移。

## 2. 本机手工联调（不接真实内网系统，先用 fixture 页）

1. 起真栈（按仓库既有真栈启动命令），设置 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 与 `OPENHIVE_BROWSER_BRIDGE_BIN=<编译出的 exe>`。
2. 浏览器打开 openhive → 右栏出现「连接本机浏览器」引导卡 → 点「下载本机助手」→ 双击运行 `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`（文件名携带配对码与服务端 origin；远端终端无需预置地址，也可显式 `--server <url>` 或 `OPENHIVE_BRIDGE_SERVER_URL`）→ 卡片自动变「就绪」。若桥所在终端没有本地站点技能文件，中继会在 `open_page`/写工具派发时随 `_site_skill` 下发入口指纹与认证信号；服务端技能缺失/非法时日志告警并继续，由桥本地技能/通用启发式兜底。
3. 在本地用 fixture 页（模拟登录后表单/表格）打开一个标签页，在会话里让 AI 读取并填写；确认卡出现时核对 diff 与依据，点「确认提交」；检查操作日志有 `browser.write`。
4. 打开 fixture 登录页/验证码页，再让 AI 操作 → 确认自动暂停并提示本人，无任何填写/点击。

## 3. 真实试点验收（人工，必记缺口表，不得用桩冒充）

- 在**试点内网系统 + 真实终端**按 spec SC-010 走通：本人登录（UKey/验证码/人脸/语音视系统而定）→ 读 → 理解 → 填 → 确认 → 提交 → 回读验证 → 留痕；并演练登录中断/结构不符/拒绝确认/结果不符。
- 同时记录：手工对照步数/耗时 vs AI 辅助步数/耗时；终端浏览器调试连接方式是否可用（决定 `AttachCdpDriver` vs `OwnedBrowserDriver`）；老系统页面（iframe/旧框架/特殊控件）快照可读性。
- 真实模型端点合规、真实多副本 PG `LISTEN/NOTIFY` 路由验证结果如实写入交付说明缺口表；未跑写「未跑」。
