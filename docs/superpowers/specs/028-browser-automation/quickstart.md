# Quickstart · 内网系统浏览器自动化（028）

本文件只列**可运行的验证场景**与命令，不重复实现细节；契约见 [contracts/](./contracts/)，实体见 [data-model.md](./data-model.md)。

## 0. 环境变量（默认关闭，fail-closed）

| 变量 | 默认 | 含义 |
|---|---|---|
| `OPENHIVE_BROWSER_AUTOMATION_ENABLED` | 未设（关） | `=1` 才启用中继/端点/卡片；同时是 FR-024 模型合规的部署门控（开启即视为部署方已确认模型端点为内网或已批准服务；无运行期端点审批，启动期固定告警提醒，现场合规记缺口表） |
| `OPENHIVE_BROWSER_SNAPSHOT_MAX_BYTES` | `32768` | 单次页面快照字节上限（测试可设小值如 `512`） |
| `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES` | `4194304` | 单次截图字节上限（4 MiB，独立于 32KiB 快照上限；失败附图同受此上限约束） |
| `OPENHIVE_BROWSER_PAIRING_TTL_SECONDS` | `600` | 配对码有效期 |
| `OPENHIVE_BROWSER_QUEUE_TIMEOUT_MS` | `60000` | 单用户排队等待上限 |
| `OPENHIVE_BROWSER_BROKER` | `local` | 多副本用 `pg`（M1 默认本地）；`pg` 下调用方实例无本地在线桥时经 broker 跨实例派发到 owner，owner 经同一 FIFO/会话队列执行；>8000 字节通知自动分片（≤8000/片，≤8MiB 整条，5500 字节原始切片，10s 重组超时、最多 64 半成品），假 PG 总线多片/大快照端到端已测，真实多副本仍属部署验收 |
| `OPENHIVE_BROWSER_BRIDGE_BIN` | 未设 | 服务端下发下载的助手 exe 路径（未设时下载端点 404） |
| `OPENHIVE_BROWSER_METRICS_INTERVAL_MS` | `60000` | FR-028 进程内指标周期日志间隔；`startBrowserRelayHttp` 默认真实输出到 `console.log("[openhive-browser-metrics]", JSON)`（可注入 logger），`stop()` 补最终快照；不持久化、重启归零 |
| `OPENHIVE_SYSTEM_SKILLS_ROOT` | `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills` | 系统技能根目录；部署 site skill 时把仓库 `skills/browser-automation/` 拷贝到 `<该根>/browser-automation/` |

本机助手侧（`packages/browser-bridge` 独立进程，非内核 env）：

| 变量 / 参数 | 默认 | 含义 |
|---|---|---|
| `--server <url>` | 无 | 显式指定 openhive 服务端基地址（http/https）；优先级高于环境变量与文件名内嵌 origin |
| `OPENHIVE_BRIDGE_SERVER_URL` | 无 | 服务端基地址覆盖；未设时用下载文件名内嵌 origin，最后兜底 `http://127.0.0.1:4096` |
| `OPENHIVE_BRIDGE_PAIR_CODE` | 无 | 配对码覆盖（优先级低于 `--pair`） |
| `OPENHIVE_BRIDGE_DRIVER` / `OPENHIVE_BRIDGE_CDP_PORT` / `OPENHIVE_BRIDGE_BROWSER_EXEC` | `auto` / `9222`（auto 回退 owned 用 `9333`） / 自动查找 | 本机助手浏览器驱动模式：`auto` 先尝试接管 9222 上已开调试端口的本机浏览器，不可用时回退 `owned` 专用 profile 独立窗口；`attach` 仅复用/拉起调试端口浏览器；`owned` 仅专用 profile 拉起。`OPENHIVE_BRIDGE_CDP_PORT` 显式指定端口，`OPENHIVE_BRIDGE_BROWSER_EXEC` 指定浏览器可执行文件 |
| `--no-autostart` / `OPENHIVE_BRIDGE_NO_AUTOSTART=1` | 无 | 关闭 Windows 开机自启（HKCU Run）并清理已有启动项；亦支持 `OPENHIVE_BRIDGE_AUTOSTART=0`；非 Windows 记录不支持。**仅编译后的单文件助手启用自启**：源码/开发运行（`bun src/index.ts`）记录 skipped 且不写注册表（绝不注册 bun.exe）；升级/重装后首次以新编译 exe 启动 best-effort 覆盖 HKCU Run 指向新 exe 路径 |

## 1. 自动化测试（TDD：先红后绿，命令在受影响 package 内跑）

> 根目录 `bun test` 被禁止；必须 `cd` 进 package。

```bash
# 共享常量/迁移/审计查询（browser-automation 含写载荷矩阵与 metrics env）
cd packages/auth && timeout 240 bun test src/browser-automation.test.ts src/browser-bridge.test.ts src/audit.test.ts

# core：sessionRuleset askTools、保留 skill 名（路径在 test/，不是 src/）
cd packages/core && timeout 180 bun test test/access-session.test.ts test/skill/reserved.test.ts

# 内核：中继 HTTP/MCP、身份门、hub/队列、桥 WS 路由、写确认 metadata、系统 skill、FR 覆盖校验
cd packages/opencode && timeout 300 bun test test/browser-automation

# 前端单元（需 --conditions=solid + preload；不要裸 bun test）
cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts --path-ignore-patterns="**/*.test.tsx" src/browser-automation

# 前端组件（需 --conditions=browser + 两个 preload）
cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/browser-automation/onboarding-card.test.tsx src/browser-automation/browser-write-confirm.test.tsx \
  src/pages/session/composer/session-permission-dock.test.tsx src/ai-session/session-docks.test.tsx src/ai-session/session-panel.test.tsx

# 本机助手：配对/启动决策、快照裁剪、PAGE_SNAPSHOT_SCRIPT happy-dom 真执行、工具分类、协议信封、写后回读基线、URL 协议边界
cd packages/browser-bridge && timeout 180 bun test

# 门禁（仓库根；根 lint 有 1 条与本 feature 无关的既有 error，改动文件可单独 bunx oxlint）
bun run typecheck
bunx oxlint <改动文件>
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
12. **fix wave1 回归**：① 自动放行（含 config `permission=allow`）不吞浏览器写确认卡，仍弹确认且非浏览器权限照旧自动放行；② 配对 serverUrl 按部署协议生成 `ws://`（http）/`wss://`（https/`x-forwarded-proto`），桥 `RelayClient` 同口径归一，真栈 Vite 代理对桥 WS 开启 `ws:true`；③ `read_table` 从原始未裁剪表分页（大表裁剪后仍可读全量/offset），表格被裁剪弹出仍可读；④ Windows 普通用户开机自启（HKCU Run）best-effort，`--no-autostart`/env opt-out，非 Windows 不支持不阻断；⑤ 引导卡服务端 offline 清除本地配对码、就绪后低频轮询可发现桥离线；⑥ 默认下载先 `fetch` 校验 ok/octet-stream/非空 blob 再保存，失败映射固定诊断；桥 auth/ping 上报 `diagnostics.browser`，`/status` 暴露 `diagnostic`，卡片显示对应诊断；⑦ `page_mismatch`/`element_not_found` 失败附有界快照 + 截图（超截图上限省略标记），`auth_required` 只附快照；⑧ delete/`after:null` 仅描述性 diff 不填/不清字段、只读字段仅编辑时拒，桥与共享写载荷矩阵一致；⑨ site skill `forbidden`/`writes` 下发并经 `forbidden_action` 硬拦（页面/按钮/字段/URL），读/填/点击可带 `system`；⑩ 截图上限独立 env；⑪ URL 控制字符绕过、写目标非 http(s) 锚点、`system` 格式校验、失败提示词 `暂无错误` 不误判、`read_page focus` 裁剪优先。
13. **最终评审修复回归**：① `fill` 改 DOM 但点击无效果 → `result_mismatch`（点击后才出现成功提示/列表变化才 ok）；② 下载文件名 `-s-<base64url(origin)>` 与 `--server`/env 优先级，远端桥可发现服务端；③ 默认页面监听 trusted 输入触发 `user_takeover`；④ 「您已登录系统/用户登录日志/账号登录记录」不误判 `auth_required`；⑤ 中继把站点技能 `_site_skill` 下发桥（缺失显式告警继续），桥合并/缓存，真实 pilot 技能 `auth_signals` 命中；⑥ `open_page` 与可导航链接/`Page.navigate` 只允 http/https（file/data/blob/about/javascript 拒绝）；⑦ pg 模式两个 `BrowserCallDispatcher` + 假 PG 总线跨实例派发；⑧ app/auth 共用 `fixtures/write-payload-matrix.json` 校验漂移。
14. **fix wave2 回归**：① FR-028 生产中继 `startBrowserRelayHttp` 周期日志 + `stop()` 最终快照交给注入 logger，任务级 `tasks[]` 按 sessionId 聚合步数/耗时；② FR-021 身份/会话门拒绝输出安全结构化日志（`browser.gate.rejected`，不含目录/不可信 userId），不可信身份不写审计操作人；③ FR-027 PG broker >8000 字节请求/32KiB 快照结果自动分片（每片 ≤8000、可重组、≤8MiB 上限、10s 重组超时丢弃、publish 失败立即 reject）；④ FR-012 写成功含确定性 `summary`（桥与中继双端输出，跨包 DTO 对齐），写工具结果按 summary 汇报；⑤ FR-005 首次浏览器操作调用查在线/配对/登录态（本地技能工具除外）、FR-020 M1 单终端固定页/不漂移、FR-024 为部署 env 门控无运行期审批（启动告警）；⑥ FR 覆盖校验拒绝 `.skip/.only/.todo`、空体、无 `expect/assert`（注释/字符串内不算）并动态发现测试文件；⑦ `PAGE_SNAPSHOT_SCRIPT` 在 happy-dom 真执行（表单/密码清空、嵌套表 caption、notices 选择器、按钮分类、trusted 输入、恶意 href）；⑧ 桥常量与 `auth/browser-automation.ts` 测试期跨包逐项比对；⑨ 配对 DB 失败回滚消费可重试、失败尝试安全日志、`isPaired` 抛错仍写 `failed` 审计；⑩ 桥陈旧 `bridge.json` 换 origin 优先新文件名配对码、4401 清理后文件名有码即时重配；引导 dock 组件真实渲染测试；⑪ 独立验证回归：forbidden 无前缀仅匹配操作目标（真实 pilot + 真 DOM 含批量删除/权限管理正文时允许 open/fill/click/save 成功，禁止目标仍拦，显式 `page:` 规则才拦整页），`与/和` 不拆单字；⑫ `auth_required` 恶意附带截图在桥/中继/受信侧被强制丢弃；⑬ 源码运行（bun.exe）跳过开机自启注册，仅编译 exe 启用并在升级首启刷新 HKCU Run 路径。

## 2. 本机手工联调（不接真实内网系统，先用 fixture 页）

1. **构建本机助手**（仓库根）：`cd packages/browser-bridge && bun run build` → 生成 `dist/openhive-browser-bridge.exe`（Bun `--compile --windows-hide-console` 单文件；Windows 双击/开机自启后无黑色控制台窗口、静默后台运行；运行期无第三方依赖）。把该 exe 路径写入服务端 env `OPENHIVE_BROWSER_BRIDGE_BIN`（未设时下载端点 404）。
2. **部署 site skill**：把仓库 `skills/browser-automation/`（含 `SKILL.md` 与 `sites/pilot-system.md`）拷贝/同步到 `${OPENHIVE_SYSTEM_SKILLS_ROOT:-<assets>/system/skills}/browser-automation/`（如 `D:\assets\system\skills\browser-automation\`）；需重启内核（真栈不热重载）。可用 `list_systems` / `get_site_skill` 自检。
3. 起真栈（按仓库既有真栈启动命令），设置 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1`（确认模型端点合规，FR-024）与 `OPENHIVE_BROWSER_BRIDGE_BIN=<编译出的 exe>`；可选 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS=10000` 便于观察指标日志。
4. 浏览器打开 openhive → 右栏**提醒横带最右端**出现紧凑「● 连接」按钮（黄点＝未接入/配对中/离线/异常）→ 点击展开小浮层 → 点「下载本机助手」（前端先 fetch 校验二进制）→ 双击运行 `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`（文件名携带配对码与服务端 origin，**自动配对，无需手动输入配对码**；远端终端无需预置地址，也可显式 `--server <url>` 或 `OPENHIVE_BRIDGE_SERVER_URL`）→ 小浮层与按钮自动轮询（配对中 2s、瞬时失败退避重试）变绿「● 已连接」并弹一次「本机浏览器已连接」提示；大引导卡不再占右栏正文。若桥所在终端没有本地站点技能文件，中继会在 `open_page`/写工具派发时随 `_site_skill` 下发入口指纹与认证信号；服务端技能缺失/非法时日志告警并继续，由桥本地技能/通用启发式兜底。重装换服务端（新文件名 origin 不同）会优先新配对码；旧绑定 4401 会清理陈旧 `bridge.json` 并在文件名带码时即时重配。
5. 在本地用 fixture 页（模拟登录后表单/表格）打开一个标签页，在会话里让 AI 读取并填写（读/填/点击工具可传 `system` 以便下发 site skill 的 `forbidden`/`writes`）；确认卡出现时核对 diff 与依据，点「确认提交」；写工具结果含确定性 `summary`（system/object/operation/verification/evidence/snapshotId），应据此汇报；检查操作日志有 `browser.write`。配对成功后 Windows 普通用户会 best-effort 注册开机自启（无需管理员；仅编译 exe 启用，源码/开发运行跳过）；升级后首次运行会 best-effort 刷新 HKCU Run 指向当前 exe；不希望自启时以 `--no-autostart` 运行或设 `OPENHIVE_BRIDGE_NO_AUTOSTART=1`。
6. 打开 fixture 登录页/验证码页，再让 AI 操作 → 确认自动暂停并提示本人，无任何填写/点击。
7. 观察指标：中继每 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS` 在日志打印 `[openhive-browser-metrics] {reason, onlineConnections, forwardedRequests, taskSteps, tasks:[{sessionId,steps,durationTotalMs,...}], snapshotBytes*, confirmationRejects/Asks/RejectRate}`，`stop()` 时补打一次 `reason:"stop"`；M1 无持久化/监控界面（归 M2）。

## 3. 真实试点验收（人工，必记缺口表，不得用桩冒充）

- 在**试点内网系统 + 真实终端**按 spec SC-010 走通：本人登录（UKey/验证码/人脸/语音视系统而定）→ 读 → 理解 → 填 → 确认 → 提交 → 回读验证 → 留痕；并演练登录中断/结构不符/拒绝确认/结果不符。
- 同时记录：手工对照步数/耗时 vs AI 辅助步数/耗时；终端浏览器调试连接方式是否可用（决定 `AttachCdpDriver` vs `OwnedBrowserDriver`）；老系统页面（iframe/旧框架/特殊控件）快照可读性。
- 真实模型端点合规、真实多副本 PG `LISTEN/NOTIFY` 路由验证结果如实写入交付说明缺口表；未跑写「未跑」。
