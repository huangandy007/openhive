# 交付说明 / 运行报告 · 内网系统浏览器自动化（028）

- 分支：`028-browser-automation`
- 状态：T001–T018 全部完成；最终全分支评审修复（§4.1）、独立评审 fix wave1（C1–C4 / I1–I7，§4.2）、fix wave2（W2-1–W2-9 + minors，§4.3）与独立验证回归修复（§4.4）已落地；自动化测试、受影响包类型检查、FR 覆盖校验绿；根 lint 存在 1 条与本 feature 无关的既有 error（见 §3）
- 日期：2026-12-23

## 1. 任务范围与提交

| 任务 | 交付内容 | 提交 |
|---|---|---|
| T001 | 共享常量与 env 读口（`auth/browser-automation.ts`）；运行时工具名前缀统一 `openhive-browser_` | `4301741350`、`e3298493ff` |
| T002 | 绑定表迁移 `0052_browser_bridge.sql` 与绑定存储 | `e8c12d1964` |
| T003 | 能力放行 `askTools`、`openhive-browser` 加入 `BUILTIN_MCP_SERVERS` | `7b3abf038b` |
| T004 | `browser.write` 审计动作与 `actorId/targetType/targetId` 查询过滤 | `306c05c88d` |
| T005 | 内核写门禁接线（写工具 metadata、`always:[]`、拒绝写 `denied` 审计） | `5c3dc3f27d` |
| T006 | 配对接入 HTTP 流程（status / pairing-codes / download / pair） | `ec12e4f8d6` |
| T007 | 桥长连接接入（WS 首帧认证、心跳、替换旧连接、在线表） | `ae50d3e1f9`、`baf7fc2040` |
| T008 | 右栏「连接本机浏览器」接入引导前端 | `4ea8855f50` |
| T009 | 中继读/填 MCP 工具面、身份门与受信侧快照裁剪 | `fdbadfbded`、`1757fecd09` |
| T010 | 中继进程内启动（loopback MCP）与全局配置写入/清理 | `2486dc2d23` |
| T011 | 中继 4 个写工具、写后回读校验与执行审计 | `5a810cea62` |
| T012 | 前端写前确认卡与权限 dock metadata 分支 | `40cf090b98` |
| T013 | 系统技能与试点 site skill 文件分发/读取（`list_systems`/`get_site_skill`） | `723687e944` |
| T014 | 单用户 FIFO 串行队列、会话绑定与 `local`/`pg` broker 缝 | `ecb0abf648`、`2db2000009` |
| T015 | `packages/browser-bridge` 骨架、配对码解析与中继客户端 | `2999e4bf31`、`82377b260c` |
| T016 | 桥页面能力：CDP 驱动、结构化快照/裁剪、认证/接管检测 | `5ee23e6ae6`、`e2cc082e2d` |
| T017 | 桥工具执行面、写后回读、入口指纹与不自动重试 | `61e0544ef4`、`8b2e79f959` |
| T018 | FR 覆盖校验测试、交付门禁、缺口表、进程内基础指标、文档同步 | `69ba1fcb0c` + 本修复提交 |
| 最终评审修复 | finding 1–8：写后回读 afterFill 基线、远端桥服务端发现、默认页面用户接管、登录文本误判、站点技能解析/下发/合并、URL http(s) 边界、PG broker 跨实例派发、跨包写载荷矩阵；以及只读字段、指标步数门、畸形可选快照、click_navigation 回读失败等廉价 minor | 本修复提交（`fix(028): 最终评审修复…`） |

## 2. FR 覆盖校验（TDD-001）

- 入口：`packages/opencode/test/browser-automation/fr-coverage.test.ts`（动态发现 028 自有测试目录 `packages/opencode/test/browser-automation`、`packages/browser-bridge/test`、`packages/app/src/browser-automation` + 显式修改过的既有测试文件；去注释/字符串/正则后按 `test/it/describe` 解析块，**拒绝 `.skip/.only/.todo`、空回调、无 `expect/assert`**；不扫自身。fix wave2 加固）。
- 初始 RED：`缺少 FR 用例标题（共 3 条）：FR-005, FR-023, FR-028`（`1 pass / 1 fail / 23 expect() calls`，EXIT=1；第二条「覆盖清单只计入自有文件」用例本身通过）。
- 补齐（均为针对性断言，未弱化既有用例）：
  - `FR-005`：`packages/opencode/test/browser-automation/relay-tools.test.ts` —— 任务开始后**首次浏览器操作类工具调用**检查在线/配对/登录态：未连接提示接入、未配对提示重新配对、登录页 `auth_required` 提示本人登录；本地 `list_systems` 不要求在线（fix wave2 口径与 spec 对齐）。
  - `FR-023`：`packages/browser-bridge/test/tools.test.ts` —— 桥只注册字面量 10 个网页工具，无通用 click/JS、本地文件/软件/桌面/其他程序入口；全部未注册工具被拒且不触碰驱动。
  - `FR-028`：新增进程内指标模块 `packages/opencode/src/server/openhive/browser-metrics.ts`（零依赖单例，进程内快照可读/可打日志）与 `packages/opencode/test/browser-automation/metrics.test.ts`、`write-gate.test.ts` 计数用例；覆盖在线连接数（BrowserHub 推送）、转发请求量（派发器成功发帧）、任务步数与耗时（MCP 工具执行）、单次快照字节（读/导航/写回读快照 `bytes`）、确认询问/拒绝次数与拒绝率（内核 `session/tools.ts` 写工具 ask 与 `RejectedError`）。`packages/auth/src/audit.test.ts` 另保留审计拒绝率统计用例。
- 最终 GREEN（fix wave2 加固后）：`4 pass / 0 fail / 109 expect() calls`（`cd packages/opencode && timeout 120 bun test test/browser-automation/fr-coverage.test.ts`）；动态发现 32 个自有/修改测试文件（含新增 `page-snapshot-script.test.ts`）。
- 覆盖校验变异（本轮实跑）：T018 把 `FR-005` 标题改 `MUTANT-005` → 覆测红（缺 FR-005）；fix wave2 注入 `test.skip("FR-001 跳过占位")` + `test("FR-001 空转占位")` → 覆测红：`3 pass / 1 fail`，报告 4 条问题（`.skip`、无 expect/assert 等）；还原后绿。

## 3. 门禁实得输出

| 门禁 | 命令 | 实得 |
|---|---|---|
| auth 受影响 | `cd packages/auth && timeout 240 bun test src/browser-automation.test.ts src/browser-bridge.test.ts src/audit.test.ts` | `42 pass / 0 fail / 240 expect()`（3 files，13.75s）EXIT=0 |
| core 受影响 | `cd packages/core && timeout 180 bun test test/access-session.test.ts test/skill/reserved.test.ts` | `15 pass / 0 fail / 21 expect()`（2 files，14ms）EXIT=0 |
| opencode 全部 browser-automation | `cd packages/opencode && timeout 300 bun test test/browser-automation` | `133 pass / 0 fail / 1419 expect()`（10 files，13.82s）EXIT=0 |
| opencode 相关回归 | `cd packages/opencode && timeout 300 bun test test/config/openhive-mcp-replace.test.ts test/server/openhive-access-mcp.test.ts test/server/openhive-governance-audit-log.test.ts test/session/openhive-mcp-identity.test.ts` | `54 pass / 0 fail / 143 expect()`（4 files，9.68s）EXIT=0 |
| app 单元 | `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts --path-ignore-patterns="**/*.test.tsx" src/browser-automation src/context/permission-auto-respond.test.ts` | `53 pass / 0 fail / 112 expect()`（3 files，146ms）EXIT=0 |
| app 组件 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/browser-automation/onboarding-card.test.tsx src/browser-automation/browser-write-confirm.test.tsx src/pages/session/composer/session-permission-dock.test.tsx src/ai-session/session-docks.test.tsx src/ai-session/session-panel.test.tsx` | `217 pass / 0 fail / 846 expect()`（5 files，4.88s）EXIT=0 |
| browser-bridge | `cd packages/browser-bridge && timeout 180 bun test` | `160 pass / 0 fail / 1420 expect()`（7 files，327ms）EXIT=0 |
| 类型检查 | 仓库根 `timeout 600 bun run typecheck` | `Tasks: 33 successful, 33 total`（33 cached，1.50s）EXIT=0 |
| lint（根） | 仓库根 `timeout 300 bun run lint` | T018 时 EXIT=1：`Found 8251 warnings and 1 error`。唯一 error 为既有无关项 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'\200B'` octal escape）；本 feature 未触碰该文件；fix wave2 未重跑根 lint |
| lint（028 改动） | `bunx oxlint` 扫本次 8 个改动 TS/TSX 文件 | `Found 27 warnings and 0 errors` EXIT=0（既有/测试类型断言警告，0 error） |

> 说明：app 测试首次误用裸 `bun test` 混跑 ts/tsx，出现 `jsxDEV not found`（`36 pass / 5 fail / 5 errors`）；按 `packages/app/package.json` 的 `test:unit`/`test:components` 口径加 `--conditions` 与 preload 后上述两行全绿。

## 4. 变异验证记录（本轮 T018 修复轮实跑）

> 以下每一行均为**本轮实际执行**：临时改源码 → 跑聚焦测试 → 记录红数 → 还原 → 后续全量复跑绿。
> 源码已全部还原（`grep -rn "MUTATION" packages/*/src` 无残留）。各任务报告中的历史变异记录不在此重复。

| 能力 | 改动（临时） | 命令与实得 |
|---|---|---|
| 写操作不自动重试（失败/超时） | `executeWriteCall` 在 `!outcome.ok` 后自动再 `dispatcher.call` 一次 | `bun test test/browser-automation/relay-write.test.ts` → `8 pass / 2 fail / 162 expect()`（`write_failed/auth_required`、`timeout` 两条红，EXIT=1） |
| 结果不符不重试（result_mismatch） | `executeWriteCall` catch 里对 `result_mismatch` 再发起一次 `dispatcher.call` | `bun test .../relay-write.test.ts -t "回读不符"` → `0 pass / 1 fail / 4 expect()`（`Expected length: 1 / Received length: 2`，EXIT=1） |
| 审计写入（执行结局 ok/failed） | `browser-audit.ts` 的 `createBrowserWriteAudit` 提前 return（no-op） | `bun test .../relay-write.test.ts` → `3 pass / 7 fail / 128 expect()`（4 写工具成功、回读不符、写失败、超时、写快照、审计失败 warn、身份门留痕等红，EXIT=1） |
| 审计写入（用户拒绝 denied） | `permission/browser-write-audit.ts` 的 `记浏览器写拒绝` 提前 return（no-op） | `bun test .../write-gate.test.ts` → `6 pass / 1 fail / 40 expect()`（`FR-011/FR-025 用户拒绝…denied 审计` 红，EXIT=1） |
| 开关门控（默认关闭） | `browser-relay-http.ts` 的 `startBrowserRelayHttp` 与 `createLayer` 均跳过 `browserAutomationEnabled` 判断（`false &&`） | `bun test .../relay-http.test.ts` → `8 pass / 2 fail / 66 expect()`（`FR-024 开关关闭：不监听、不写全局配置` 与 `FR-024 作用域层：开关关闭时不监听、不写配置` 红，EXIT=1） |
| 写操作确认门禁 | `session/tools.ts` 写工具分支绕过 `ctx.ask`（直接 `return Effect.void`） | `bun test .../write-gate.test.ts` → `3 pass / 4 fail / 23 expect()`（合规 once、用户拒绝、always 仍询问、FR-028 询问计数四条均因「2s 内没有挂起任何待确认请求」红，EXIT=1） |
| 写工具 `askTools` | `core/src/access/session.ts` 跳过 `askTools` 追加循环 | core `access-session.test.ts` → `13 pass / 1 fail / 18 expect()`；opencode `openhive-access-mcp.test.ts` → `17 pass / 2 fail / 63 expect()`（写工具变 allow / 规则顺序 `firstAskAt=-1`，EXIT=1） |
| 中继身份/目录门 | `browser-mcp-server.ts` 身份解析 catch 改为伪造 `user-a` 放行 | `bun test .../relay-tools.test.ts -t "FR-021 身份门"` → `0 pass / 1 fail / 2 expect()`（缺 `_meta` 未返回 `identity_required`，EXIT=1） |
| 认证暂停检测 | `browser-bridge/src/auth-detect.ts` 将 `if (matched.length > 0)` 改为 `false &&` | `bun test test/auth-detect.test.ts` → `4 pass / 10 fail / 52 expect()`（登录/验证码/人脸/语音/UKey/site skill/结构化快照/优先认证均红，EXIT=1） |
| 中继侧快照截断 | `browser-mcp-server.ts` `trimSnapshot` 的 `snapshotFits` 分支改为恒真（不裁剪） | `bun test .../relay-tools.test.ts -t "FR-008"` → `3 pass / 4 fail / 25 expect()`（超限未截断 / open_page / focusHint / click_navigation 四条红，EXIT=1） |
| 单用户串行队列 | `browser-relay.ts` `enqueue` 对已有同会话状态直接返回 `session_busy`（去掉 FIFO 排队） | `bun test .../queue-broker.test.ts` → `10 pass / 8 fail / 92 expect()`（FIFO/会话链/跨用户/离线/写超时/MCP 生产路径及两条远端入站用例红，EXIT=1） |
| site skill id 校验 | `browser-site-skill.ts` `getSiteSkill` 跳过 `isValidSiteSkillId` | `bun test .../site-skill.test.ts` → `15 pass / 1 fail / 157 expect()`（`FR-017 非法 id / 空 / 穿越 / 绝对路径…` 期望 `bad_input` 红，EXIT=1） |
| 范围边界（桥工具白名单） | `browser-bridge/src/tools.ts` `handlers()` 额外注册通用 `click` | `bun test test/tools.test.ts` → `27 pass / 3 fail / 322 expect()`（FR-009 未注册工具、FR-023 范围边界、index 10 个 handler 三条红，EXIT=1） |
| FR 覆盖校验 | `relay-tools.test.ts` 把 `FR-005` 标题改 `MUTANT-005` | `bun test .../fr-coverage.test.ts` → `1 pass / 1 fail / 23 expect()`（`缺少 FR 用例标题（共 1 条）：FR-005`，EXIT=1） |

## 4.1 最终评审修复（fix wave，2026-12-23）

| # | 发现 | 修复（文件） | 测试 / RED→GREEN / 变异（本轮实跑） |
|---|---|---|---|
| 1 | 写后回读假成功：fill 改 DOM + click 无效果被判 ok | `packages/browser-bridge/src/tools.ts`：fill 后取 `afterFill` 基线；点击后须相对 `afterFill` 有可观察结果（新提示/URL 标题/列表/表单变化/值落只读或结果区），`pre` 只用于排除写前已有值 | 新增 `tools.test.ts` stateful 桩（fill 改 DOM + click no-op → `result_mismatch`；click 加提示/列表新行 → ok），既有写用例补 afterFill 夹具；RED：`期望 BridgeToolError(result_mismatch)，实际成功返回`；变异：`evaluateWriteReadback(pre, afterFill, …)` 改回 `pre` → 1 fail（`0 pass / 1 fail`，`填值已改 DOM 但点击无效果…`） |
| 2 | 远端终端桥无法发现服务端地址 | `packages/opencode/src/server/openhive/browser-automation.ts` 下载文件名改 `openhive-browser-bridge-<code>-s-<base64url(origin)>.exe`；`packages/browser-bridge/src/{constants,pair}.ts` 支持 `-s-` 解析、`--server <url>`、`OPENHIVE_BRIDGE_SERVER_URL`，优先级 显式>--server>env>文件名 origin>已有配置>缺省 | `http-pairing.test.ts` 文件名断言；`pair.test.ts` origin 反解/优先级/带 `-s-` 文件名配对；RED（实现前）：`content-disposition` 不含 `-s-`、`parseServerOriginFromPath` 缺失；变异：`resolveServerBaseUrl` 忽略文件名 origin → `2 fail`（`Expected https://remote.example:9443, Received https://cfg.example` / `Received http://127.0.0.1:4096`） |
| 3 | 用户接管只有测试注入来源 | `packages/browser-bridge/src/snapshot.ts` `PAGE_SNAPSHOT_SCRIPT` 安装 trusted `pointerdown`/`mousedown`/`keydown` 监听（`isTrusted !== true` 排除程序化事件），返回 `lastUserInputAt`；`tools.ts` 默认把页面时间戳与 provider 合并取较近者，并传 `now` 给 `detectAuth` | 新增 `tools.test.ts` 默认 provider / `createBridgeRuntime` 触发 `user_takeover`、过期时间戳不触发、脚本含 trusted 事件监听；RED：期望 `user_takeover` 实际成功；变异：`readUserActivity(state.raw)` 改 `readUserActivity()` → `2 fail` |
| 4 | 登录文本误判（您已登录系统/用户登录日志/账号登录记录） | `packages/browser-bridge/src/auth-detect.ts`：匹配登录提示前剥离 `LOGIN_STATUS_PATTERN` 会话状态上下文，并对「用户登录/账号登录/登录系统」排除日志/记录/历史/统计后缀；保留 URL/标题/密码框/登录按钮/验证码/强认证 | `auth-detect.test.ts` 新增 8 条假阳性 + 4 条真登录真阳性；RED：`Expected ok, Received auth_required`；变异：去掉 `stripLoginStatusContext` → `已登录状态/登录日志…` 1 fail |
| 5 | site skill `auth_signals` 与试点文件不匹配 + 远端桥拿不到站点技能 | `auth-detect.ts` 按引号词/引导词/顿号或列表解析并 OR 命中；`skills/browser-automation/sites/pilot-system.md` 改具体短信号并修正 forbidden/writes 删除矛盾；`browser-site-skill.ts` 增 `loadSiteSkillDocument`；`browser-mcp-server.ts` 在 `open_page`/写工具派发附带 `_site_skill`（缺失/非法 `console.warn` 并继续）；`browser-bridge/src/tools.ts` 接受内部字段、与本地技能合并缓存 | `auth-detect.test.ts` 自然语句/引号/前缀/真实 pilot 解析；`tools.test.ts` 真实 `pilot-system.md` 加载 + 远端 `_site_skill` 合并/缓存/写门/未知字段仍拒；`relay-tools.test.ts`/`relay-write.test.ts` 真实 pilot 技能下发进 call args、不落审计、缺失告警继续；`site-skill.test.ts` 试点短信号/无矛盾断言。RED：工具报 `不认识的参数：_site_skill`、call args 缺 `_site_skill`、标题 `自然语句` 未触发；变异：① `matchSiteSkill` 不解析整句 → `支持自然语句` 1 fail；② 桥忽略 serverSkillRaw → `远端桥…` 1 fail；③ 服务端不附 `_site_skill` → `中继下发站点技能…` 1 fail |
| 6 | 非 http/https 地址可被打开（file/data/blob/about/javascript） | `browser-bridge/src/tools.ts` `open_page`、`cdp.ts` `navigate`、`snapshot.ts` 可导航链接分类只允许 http/https（相对路径继承当前页）；`browser-mcp-server.ts` 中继侧 `open_page` 参数校验同口径；桥侧只读字段拒填并新增 `bad_input` 到中继错误码 | `tools.test.ts` open_page 6 个非法协议 + 站点入口非法；`snapshot.test.ts` 链接协议矩阵 + `Page.navigate` 拒绝；`relay-tools.test.ts` 中继负例；RED：`bad_input` 实际成功/链接被标 navigate/驱动未报错；变异：去掉 `open_page` `isHttpUrl` 检查 → `FR-023 open_page 只允许 http/https` 1 fail |
| 7 | PG broker 跨实例派发经生产 `BrowserCallDispatcher` 不可达 | `packages/opencode/src/server/openhive/browser-relay.ts`：`enqueue`/`startEntry` 在 `pg` 模式且无本机在线桥时不直接 `bridge_offline`，交 broker 广播；owner 经 `acceptRemote` 入同一 FIFO/会话队列；本地在线仍短路 | `queue-broker.test.ts` 新增两个 `BrowserCallDispatcher` + 假 PG 总线端到端（sender 无桥、owner 有桥，断言 dispatch/result 通知与结果）；RED/变异：`canRemoteDispatch` 改 `false` → `跨实例调用未到达 owner 桥`（`0 pass / 1 fail`，1509ms 超时） |
| 8 | app/auth 写载荷校验器漂移 | 新增共享样本矩阵 `docs/superpowers/specs/028-browser-automation/fixtures/write-payload-matrix.json`（5 合法含 trim/nullable/省略 snapshotId、**21 非法**）；`packages/auth/src/browser-automation.test.ts` 与 `packages/app/src/browser-automation/write-payload.test.ts` 各自读取断言（无运行期跨包 import） | 两包各自矩阵测试绿（auth 15 pass / app 38 pass）；变异：app `readBrowserWriteMetadata` 放行未知顶层字段 → `共享矩阵：非法样本一律返回 undefined` 1 fail |
| Minor | 只读字段、指标步数、试点矛盾、畸形可选快照、`click_navigation` 回读失败、page_fingerprint 短词边界、metrics.test.ts 纳入 FR 覆盖清单 | 只读字段 `fill_field`/写 changes → `bad_input`；`browser-mcp-server.ts` `recordTaskStep` 仅在门禁（身份/会话/工具名/参数/未配对）之后计步（`wrapStep`），门失败不计数；`fr-coverage.test.ts` 加入 `metrics.test.ts`；畸形可选快照丢弃并保留 verification+审计 ok；`click_navigation` 回读失败抛 `browser_unavailable`；ASCII 短词按词边界匹配 | 对应 `tools.test.ts`/`metrics.test.ts`/`relay-write.test.ts` 用例；`metrics.test.ts` 断言身份/会话/未知工具/坏参数 `taskSteps=0`、通过门后 `=1`；`click_navigation` 注入第 2 次 evaluate 失败断言报错 |

## 4.2 独立评审 fix wave1（C1–C4 / I1–I7，2026-12-23）

> 证据（RED/GREEN/变异命令与输出）详见 worktree `.superpowers/fix-028/wave1-report.md`。

| # | 发现 | 修复（文件） | 测试 / 变异 |
|---|---|---|---|
| C1 | 自动放行可绕过浏览器写确认（FR-011/SC-003） | `packages/app/src/context/permission-auto-respond.ts`：按完整/短工具名与 `metadata.openhive_browser` 双重识别，浏览器写权限永不自动回应（会话/目录/config allow 一视同仁）；`permission.tsx` 的 `sessionAutoAccept` 覆盖与 `respondPending` 同门 | `permission-auto-respond.test.ts` 3 条 + `session-docks.test.tsx` 2 条（自动放行+写权限仍渲染确认卡且 0 次自动回话）+ `write-gate.test.ts` config `permission=allow` 排在 capability 前仍 `ask`；变异：`isBrowserWritePermission` 恒 false → 2 fail |
| C2 | HTTP 部署配对返回硬编码 `wss://`，桥连不上（FR-001/003/022） | `browser-automation.ts` `bridgeServerUrl` 复用 `bridgeServerOrigin` 的 host/proto（`x-forwarded-proto`→URL）→ `ws://`/`wss://`；`relay-client.ts` `normalizeRelayServerUrl` 把 http/https 归一并校验 ws/wss；真栈 `e2e/real-stack/stack.ts` 为桥 WS 路径显式 `ws:true` | `http-pairing.test.ts` 更新为 `ws://` 并新增 `x-forwarded-proto:https` 用例＋跨包 serverUrl→`RelayClient` 不触网；`relay-client.test.ts` 归一矩阵；变异：server 硬编码 wss → 1 fail |
| C3 | `read_table` 只读裁剪后快照，大表丢行/弹表后读不到（US2/FR-006/007/008） | `snapshot.ts` 新增 `rawTablesFromPage`（与快照规范化同源、不裁剪）；`tools.ts` `readTable` 从原始表分页，`element_not_found` 只看 raw | `tools.test.ts` 2 条（200 行 + `maxBytes=512` 裁剪后 read_page 子集、read_table 全量/offset 20；表格被弹出仍可读）；变异：退回 `state.snapshot.tables` → 2 fail |
| C4 | FR-004 未实现开机自启 | 新增 `browser-bridge/src/autostart.ts`（HKCU Run `reg add/delete`，普通用户、无管理员；失败只 `failed` 不影响配对；`--no-autostart`/`OPENHIVE_BRIDGE_NO_AUTOSTART=1`/`OPENHIVE_BRIDGE_AUTOSTART=0` opt-out 并清理；非 Windows `unsupported`）；`index.ts` 配对成功后调用，复用已有配对时若 opt-out 清理 | 新增 `autostart.test.ts` 8 条：单文件编译/零运行期依赖 manifest、bridge.json 无账号口令/强认证凭据 + 0600、enable/disable/失败 best-effort/非 Windows/opt-out/ensure 不抛；变异：ensure 不启用 → 2 fail |
| I1 | 引导卡状态机：本地配对码遮盖服务端 offline；就绪后不再轮询看不到桥掉线（FR-001/003/005） | `onboarding-card.tsx`：offline/unpaired/无诊断就绪清除本地配对码与超时；新增 `readyPollIntervalMs`（默认 15s）就绪后低频轮询，卸载清定时器；status 支持 `diagnostic` | `onboarding-card.test.tsx` 4 条（配对中→offline 清码、ready→offline 重新显示→ready 隐藏、offline→ready、就绪轮询卸载清理）；变异：就绪改回停止轮询 → 1 fail |
| I2 | FR-002 诊断生产不可达/仅 mock；桥自检缺失 | 默认下载改为 `downloadBridgeBinary`：`fetch` 校验 `response.ok` + `application/octet-stream` + 非空 blob 后保存，失败按固定码映射诊断/重试（卡片注入 fetch/saveFile 可测）；桥驱动/`RelayClient`/Hub/status 贯通 `diagnostics.browser` → `diagnostic` 码（`browser_unavailable`/`browser_busy`/`browser_not_found`）；卡片映射真实码 | `onboarding-card.test.tsx` 4 条（默认下载成功/失败分类/生产路径注入/诊断码映射）、`relay-client.test.ts`、`tools.test.ts` 运行时诊断、`bridge-ws.test.ts` 路由级 status.diagnostic；变异：跳过 content-type 校验 → 1 fail |
| I3 | FR-015 stop 未附快照摘要 + 截图 | 桥 `BridgeToolError` 增 attachments；`tools.ts` 在 `page_mismatch`/`element_not_found`（及 `auth_required` 仅快照）附有界快照 + 截图（超截图上限省略并 `screenshotOmitted`）；`relay-client` 错帧透传；`browser-relay.ts` 按码白名单透传；`browser-mcp-server.ts` `failureResult` 受信侧裁剪快照/校验截图并保持 `isError/code/message` | `tools.test.ts` 2 条、`relay-client.test.ts` 1 条、`relay-tools.test.ts` 2 条（含超限省略与无关错误丢弃伪造附件）；变异：中继丢弃 snapshot → 2 fail |
| I4 | delete/`after:null`/只读字段写载荷语义 | `tools.ts` `isFillChange`：仅 `operation !== delete` 且 `after` 为非空意图变更字符串才 fill（与 `before` 不同）；delete/`after:null` 仅描述性 diff，不填/不清、不因只读拒；`expectedChanges` 同步；桥 `parseWritePayload` 对共享矩阵一致 | `tools.test.ts` 3 条（共享矩阵逐条 parse + 逐条执行、delete after:null、after:null/只读/before===after）；变异：delete 仍 fill → 2 fail |
| I5 | site skill `forbidden`/`writes` 未下发/未硬拦；读/填/点击无法用站点技能 | 服务端 `_site_skill` 增 `forbidden/writes`；`read_page`/`read_table`/`fill_field`/`click_navigation` 增可选 `system`（`[a-z0-9_-]+`）并下发 `_site_skill`；桥解析/合并/缓存 `forbidden/writes`，按文档化匹配形状在 open_page（URL 预检+页面）、click/fill/write（页面+目标）硬拦 `forbidden_action`；SKILL/pilot 文档化 | `tools.test.ts` 4 条（真实 pilot 批量删除被拦/允许保存、URL 预检/页面/按钮/字段、system+`_site_skill` 直达缓存、非法 system）、`relay-tools.test.ts` 1 条（读/填/点击/读表下发含 forbidden/writes）；变异：关闭 forbidden 匹配 → 3 fail |
| I6 | 截图上限复用 32KiB 快照上限，默认不可用 | auth 新增 `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES`（默认 4 MiB）与 `screenshotMaxBytes`；桥 `constants/snapshot/tools` 同口径；中继 `screenshot` 工具与失败附图只受截图上限；CONFIG/.env.example/contracts 同步 | `auth/browser-automation.test.ts` 默认/覆盖/非法/独立于快照；`tools.test.ts` 32B 快照上限下 1KB 截图成功、env 覆盖受限；`relay-tools.test.ts` 中继同口径；变异：中继改用快照上限 → 1 fail |
| I7 | 安全/正确性 minors | ① URL 控制字符（`\t`/`\n`/`\r`/NUL）先剥离再判协议（`snapshot.ts` 导出 `isHttpAbsoluteUrl`/`isNavigableHref`，tools/cdp 共用）；② 写目标锚点解析后非 http(s) 拒（`resolvedAnchorIsHttp`）；③ `system` 格式校验（中继 open_page/写/读填点击 + 桥复核）；④ 失败提示词收窄 + 剥离 `暂无错误/无异常/0 个错误` 等良性上下文；⑤ `read_page focus` 作为裁剪优先级并生成对应 `focusHint` | `snapshot.test.ts` 控制字符矩阵 + focus 裁剪、`tools.test.ts` open_page 控制字符/写目标非 http 锚点/失败词良性/真实失败/read_page focus；变异：`isNavigableHref` 不剥控制字符 → 1 fail |

## 4.3 独立评审 fix wave2（W2-1–W2-9 + minors，2026-12-23）

> 证据（RED/GREEN/变异命令与输出）详见 worktree `.superpowers/fix-028/wave2-report.md`。所有变异均实际执行后还原。

| # | 发现 | 修复（文件） | 测试 / 变异（本轮实跑） |
|---|---|---|---|
| W2-1 | FR-028 指标仅测试调用、无生产出口；无任务级聚合 | `browser-metrics.ts` 新增按 sessionId 的 `tasks[]`（steps/total/max/avg，最多 256，任务=sessionId 口径写入注释与 data-model §2.4）；`browser-relay-http.ts` 启动后按 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS`（默认 60s，auth 新增 `metricsIntervalMs` 读口）周期调用注入 `metricsLogger`（默认 `console.log`），`stop()` 幂等补最终快照，logger 抛错不影响主流程；metrics 计数传 sessionId | `metrics.test.ts` 4 条（初始/单项/任务聚合/生产中继周期+stop 注入 logger 幂等）；auth `metricsIntervalMs` 默认/覆盖/非法；变异：`emitMetrics` 提前 return → `0 pass / 1 fail`（周期指标日志未触发） |
| W2-2 | FR-021 身份/会话门拒绝无记录（US6 AS6） | `browser-mcp-server.ts` 新增 `BrowserGateRejectRecord`/`log` 注入缝（默认 `console.warn`）：身份/目录失败 `userId:null`、缺会话/活跃会话冲突带可信 userId/sessionId/tool，字段有界、不含目录路径/原始 meta/token/不可信 userId；写/读会话冲突均记录；不可信身份不写审计操作人 | `relay-tools.test.ts` FR-021 身份门断言 4 条拒绝记录且不含 USER_B/目录；`relay-write.test.ts` 缺会话留安全日志且审计仍空；活跃会话冲突用例沿用；变异：`recordGateReject` 不调用 logger → `0 pass / 1 fail`（`rejects` 预期 4 条实得 `[]`） |
| W2-3 | FR-027 PG NOTIFY >8000 字节载荷失败/超时 | `browser-broker.ts` 新增分片传输：≤8000 单条保持；>8000 按 5500 字节原始数据 base64url 切片 + chunk 头（每片 ≤8000），`transferId` 重组；常量上限 8MiB/4096 片/64 半成品/10s 超时（可注入）；`publish` 任一片失败立即抛错 → dispatch 立即 `bridge_offline`（不静默等超时），结果广播失败显式 warn；`decodePgBrokerPayload` 单条契约不变；LocalBroker 不变 | `queue-broker.test.ts` 新增 4 条：大请求 + 32KiB 快照结果经假 PG 总线多片跨实例往返（每片 ≤8000、0 半成品）；分片超时丢弃不 accept；publish 第 2 片失败立即 reject 且 <800ms；编码边界/畸形拒绝。既有惰性连接测试改断多片重组 + 超 8MiB 抛 `BrowserBrokerPayloadError`。变异：分片关闭返回单条 → `0 pass / 1 fail`（bridge_offline） |
| W2-4 | FR-012 汇报无确定性摘要字段 | 桥 `tools.ts` 新增 `WriteSummary`/`buildWriteSummary` 并随写成功 `data.summary` 返回；中继 `browser-mcp-server.ts` 用已校验 payload + 回读 verification 重建 `summary` 输出（不信任桥自由文本），纳入字节预算裁剪（summary→verification）；SKILL.md 要求按 summary 汇报；契约/数据模型同步 | 桥 `tools.test.ts` 精确断言 summary；`relay-write.test.ts` 4 写工具精确 summary、超限裁剪仍含 summary、跨包 DTO 测试（真实桥 `buildWriteVerificationResult` 输出被中继接受）；变异：中继 `writeSummaryOf.operation` 写死 `submit` → `0 pass / 1 fail`（Expected create Received submit） |
| W2-5 | FR-005/FR-020/FR-024 规格与实现/分期不一致 | spec/plan/data-model/contracts 统一：FR-005 为「首次浏览器操作类工具调用」查在线/配对 + 首次读页 `auth_required`、本地技能工具除外；FR-020 M1 每账号单终端的固定终端/标签页不漂移、多终端选定归 M2；FR-024 明确为部署 env 门控、无运行期端点审批，`createLayer` 启动期固定告警；US/SC/TDD 映射同步 | `relay-tools.test.ts` FR-005 标题/断言更新并补离线 `list_systems` 成功；`browser-bridge/test/tools.test.ts` 新增 FR-020 任务内页面/目标不漂移（open_page 后 read/fill/click 同页同目标、无隐式导航） |
| W2-6 | TDD-001 覆盖校验可被空/跳过用例绕过、清单硬编码 | `fr-coverage.test.ts` 重写：动态发现 3 个目录 + 显式修改测试清单（排除自身）；屏蔽注释/字符串/模板/正则后解析 test/it/describe 块；拒绝 `.skip/.only/.todo`、空回调、无 `expect/assert`（注释/字符串内不算）；自测 4 条 | 实得覆盖新测试文件与全 FR；自测含占位/空体/注释 expect/正则模板/skip/only/todo/describe.skip；变异：在 owned 测试注入 `test.skip("FR-001 跳过占位")` + `test("FR-001 空转占位")` → `3 pass / 1 fail`，列出 4 条问题（`.skip`、无 expect/assert） |
| W2-7 | PAGE_SNAPSHOT_SCRIPT 未真执行 DOM，notices/caption 与 fixture 漂移 | 新增 `browser-bridge/test/page-snapshot-script.test.ts`（happy-dom 20.12.0 既有 workspace 版本作 devDependency，无新第三方包）；脚本修复：表格 caption 只认最近的 table（嵌套不串）、`tr` 用 ownerTable 归属、notices 与 fixture 同 token/aria-live=off 规则、密码值在页面内即清空 | 7 条场景：表单/密码清空/隐藏、嵌套表 caption/行、无 caption 外不继承内层、按钮分类含恶意 href、notices 同 fixture、trusted 输入监听/程序化不误报/二次注入、组合页与 fixture 同形。变异：`aria-live` 忽略 off 去掉 → `6 pass / 1 fail`（多出「静默区域」）；caption 归属检查绕过 → `2 pass / 1 fail`（外表继承内层 caption） |
| W2-8 | 桥常量/写载荷校验跨包漂移 | 桥 `pair.test.ts` 动态 import `auth/src/browser-automation.ts` 测试期逐项比对 server/工具集/env/默认值/诊断枚举/写操作闭集（生产不跨包）；桥 `parseWritePayload` 继续对接共享矩阵（21 非法/5 合法）；`relay-write.test.ts` 新增真实桥 `buildWriteVerificationResult` 输出交给中继处理的跨包 DTO 用例 | `pair.test.ts` 20 pass；`tools.test.ts` 共用矩阵；`relay-write.test.ts` 13 pass |
| W2-9 | 文档/quickstart/交付计数不一致 | `quickstart.md` 修正测试命令路径/conditions/preload、补桥 exe 构建与 site skill 部署步骤（`OPENHIVE_SYSTEM_SKILLS_ROOT/browser-automation/`）、补 metrics env 与 fix wave2 回归场景；`delivery.md` 修正矩阵非法样本 21、同步状态/缺口/本表；`CONFIG.md`/`.env.example` 增 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS` 与 FR-024/4401 说明；`contracts`/`data-model`/`SKILL.md` 同步 summary/分片/指标/门日志/FR 口径 | 文档对账（见本文件与各自文件 diff） |
| Minor | 配对消费回滚/失败日志、写 isPaired 抛错留痕、下载流中断日志、桥陈旧配置重装、引导 dock 渲染、速率限制 | ① `BrowserPairingStore.release` + pair 路由持久化失败回滚消费（用 `matchCause` 兜住 defect）；失败尝试安全 warn `browser.pair.rejected` 不回显码；② `executeWriteCall` isPaired 抛错仍 `failed("browser_unavailable")` 写审计；③ 下载流 `catchCause` 显式 warn；④ `planBridgeStartup` 换 origin 优先文件名新码、4401 清理后文件名有码即时重配（`repairPairCodeAfterAuthFailure`）；⑤ 新增 `onboarding-dock.tsx` 并从 `ai-session-slot` 接入，测试真实渲染 dock children+卡片顺序与就绪隐藏（真 slot 整挂仍受活服务器依赖，记缺口） | ① `http-pairing.test.ts` DB 外键失败 500 → 重试仍 500（非 401）→ 恢复用户后同码 200；失败日志 spy 断言不含配对码；② `relay-write.test.ts` isPaired 抛错审计 failed/code；③ 无自动化（日志路径）；④ `pair.test.ts` 启动决策/4401 恢复码 2 条；⑤ `onboarding-card.test.tsx` 25 pass。配对速率限制未实现（仅安全日志，见缺口） |

## 4.4 独立验证回归修复（2026-12-23）

| # | 发现 | 修复（文件） | 测试 / 变异（本轮实跑） |
|---|---|---|---|
| R1 | **FAIL 回归**：forbidden 无前缀规则匹配整页正文，真实 pilot + 真实 DOM（正文含「批量删除」「权限管理」导航/按钮文案）时 open/fill/click/save(target=保存) 全被拦；`与/和` 拆词产生单字「参」 | `browser-bridge/src/tools.ts`：默认无前缀 scope 改为 `target`（仅本次操作目标：按钮标签/字段标签/target ref），不匹配整页正文；页面级禁止仅显式 `page:`/`title:`/`url:`/`text:` 生效（`open_page` 导航前 URL 预检 + 到达后页面检查；`targetForbiddenHaystacks` 保留 page 字段供显式规则但不再并入 target）；`all:` 显式整页+目标；短语安全：先按 `、,，/;；|` 与 `或` 拆，`与/和` 仅两侧片段都 ≥2 字时拆，非引号短语 <2 字丢弃，引号单字仍保留，去后缀增场景/选项；`targetForbiddenHaystacks` 增加 `target` ref；`openPage` 预检上下文补全字段。文档：SKILL.md/pilot-system.md/bridge-protocol §5/data-model §4 | 新增 `tools.test.ts` 两条：① 用 happy-dom 真执行 `PAGE_SNAPSHOT_SCRIPT` 抽出含禁止按钮/导航文案的真实 DOM + 真实 pilot 技能：open_page 成功、查看详情 click 成功、备注 fill 成功、保存 save_record 成功回读；权限管理 click → forbidden_action 0 click；批量删除 delete → forbidden_action 0 fill/click；追加显式 `page:权限管理、用户管理与系统配置页面` 规则才拦整页；② 短语安全：`参与` 不拦目标「参」，`「删」` 仍拦。变异：默认 scope 改用 `haystacks.all` → 回归用例 `0 pass / 1 fail`（`命中：批量删除入口`）；还原后 `160 pass` |
| R2 | Minor：`auth_required` 附件只白名单了错误码，恶意桥夹带 screenshot 会透传 | `browser-relay.ts` `bridgeAttachments` 与 `browser-mcp-server.ts` `failureResult` 双层按码过滤：`auth_required` 仅保留 snapshot，丢弃 `screenshot` 与 `screenshotOmitted` | `relay-tools.test.ts` 新增用例：假桥 auth_required 带 snapshot+screenshot+screenshotOmitted → 仅 snapshot；伪造 dispatcher 绕过中继 → 受信侧仍丢弃。变异：单拆中继仍绿（受信侧兜住，双层防御）；同时拆中继+受信侧 → `0 pass / 1 fail`（`"screenshot" in body` true） |
| R3 | Minor：源码运行 `bun src/index.ts` 时 `process.execPath` 是 bun.exe，Windows 会把 bun.exe 注册进 HKCU Run | `autostart.ts` 新增 `isCompiledBridgeRuntime`（moduleDir 落 `~BUN`/`$bunfs` 才判编译；真实源码路径/未给 moduleDir 时按 exe 非 bun 兜底），`ensureAutostartAfterPairing` 非编译 → `skipped` 且不执行 exec；`AutostartOutcome` 增 `skipped`；`index.ts` 统一 `runtimeAutostartOptions`（compiled 由 `import.meta.dir` 判定），复用已有配对也 best-effort 刷新 HKCU Run 指向当前编译 exe（升级首启覆盖旧路径），源码模式记录 skipped | `autostart.test.ts` 新增用例：源码 bun.exe+源码目录判否、`B:/~BUN/root` / `/$bunfs/root` 判真；源码运行/explicit compiled:false → `skipped` 且 0 exec；compiled:true 仍 `add`。变异：`if (!compiled)` 短路关闭 → `0 pass / 1 fail`（Expected skipped Received enabled）。文档：README/quickstart/CONFIG |

## 5. 缺口表（未跑即未覆盖，TDD-008/009）

| 缺口 | 状态 | 说明 |
|---|---|---|
| M0 可行性摸底 | **未跑** | 真实内网系统页面可读性（iframe/旧框架/特殊控件）、真实终端浏览器调试端口可用性、`AttachCdpDriver` vs `OwnedBrowserDriver` 选型，均只在桩驱动/ fixture 上验证 |
| 真实终端 + 真实浏览器 CDP | **未跑** | `PAGE_SNAPSHOT_SCRIPT` 真实 DOM 执行（happy-dom 真执行补齐 §4.3 W2-7，仍非真 Chromium）、点击后页面加载/回读轮询 5s 是否足够、不同框架 `fill` 状态更新、真实浏览器焦点/键盘导航 |
| 真实登录/强认证 | **未跑** | 真实 UKey、人脸、语音、验证码/动态口令与真实登录态仅用特征 fixture 验证 |
| 真实内网试点系统验收（SC-010） | **未跑** | 真实试点系统人工走通全流程、AI 辅助 vs 手工步数/耗时对照未做 |
| 真实模型端点合规（FR-024 部署前提） | **未跑** | fix wave2 明确为部署 env 门控 + 启动期固定告警（无运行期审批/探测）；仅用确定性桩/直接工具调用；模型端点是否为内网或已批准服务需现场验证 |
| 真实多副本 PG `LISTEN/NOTIFY` | **未跑** | PGlite 无 NOTIFY；假 PG 总线端到端覆盖单条/多片（>8000 字节请求与 32KiB 快照结果分片重组、超时、publish 失败、跨实例 FIFO/会话绑定）；**真实 PG NOTIFY 多副本分片传输未验**（§4.3 W2-3） |
| 真栈/真实 WS 联调与右栏真实视觉 | **未跑** | 组件用 happy-dom；右栏真实 DOM 呈现/视觉、真实 JSONC 配置写入与重启保留未在真栈验收；`AiSessionSlot` 整挂受活服务器依赖（`ai-session-slot.tsx` 文件头记录），只测到 `BrowserOnboardingDock` 组件真实渲染 + 源码结构 |
| 下载与引导端到端 | **部分已实现、真机未跑** | 下载端点用 fixture 二进制测（文件名已带 `-s-<base64url(origin)>`）；前端默认下载已改 `fetch` 校验 ok/octet-stream/非空 blob 并映射诊断（注入 fetch/saveFile 组件测），`binary_unavailable` 等诊断前端可观测（§4.2 I2）；fix wave2 补配对 DB 失败回滚消费、陈旧 `bridge.json` 换 origin 优先新码/4401 清理重配、失败安全日志；真实 exe 编译、双击运行、绿色单文件/普通权限未验；开机自启已实现 HKCU Run + 注入 exec 单测（enable/disable/opt-out/失败 best-effort，§4.2 C4），**真实 Windows 重启开机自启未验**；真实终端反解 origin 配对未在真机验收 |
| 浏览器真实自检探针（FR-002） | **部分已实现、真机未跑** | 桥驱动 `diagnostics()`（连接状态/可执行文件 not_found/busy）+ auth/ping 上报 + Hub 存储 + `/status.diagnostic` + 卡片映射均有单测（§4.2 I2）；**不实际拉起浏览器探测真实调试端口占用**（best-effort 状态，真实浏览器未安装/被占用仍属 M0 人工验收）；PAGE 真栈探针未跑 |
| FR-004 开机自启 | **已实现（wave1 + wave2 修复）、真机未验** | Windows 普通用户 best-effort 写 HKCU Run（`reg add`，无管理员；失败不影响配对）；**仅编译后的单文件 exe 启用**（源码/开发运行 `bun src/index.ts` 记录 skipped 且不注册 bun.exe）；升级首启/复用已有配对时 best-effort 刷新 HKCU Run 指向当前 exe；`--no-autostart`/env opt-out 清理；非 Windows `unsupported`；注入 exec 单测覆盖 enable/disable/失败/opt-out/源码跳过，**真实 Windows 重启开机自启未验** |
| FR-015 失败附件（快照摘要+截图） | **已实现（wave1）、真实浏览器未验** | `page_mismatch`/`element_not_found` 附有界快照 + 截图（超 `OPENHIVE_BROWSER_SCREENSHOT_MAX_BYTES` 省略并 `screenshotOmitted`），`auth_required` 只附快照；桥/中继按码白名单二次裁剪有单测；真实浏览器截图/失败页面未跑 |
| site skill 下发到远端桥终端 | **已实现（wave1 修复）** | 中继在 `open_page`/写工具派发附带 `_site_skill`（entry_urls/page_fingerprint/auth_signals/forbidden/writes），桥与本地技能合并并缓存；服务端技能缺失/非法时 `console.warn` 并按无技能继续（桥退回本地/通用启发式）。真实 pilot 文件解析与命中、两端合并/缓存/缺失告警均有单测；部署步骤见 quickstart §2（拷贝到 `OPENHIVE_SYSTEM_SKILLS_ROOT/browser-automation/`）；真实远端终端 + 真 pilot 页面未联调 |
| FR-028 指标出口边界 | **已实现生产中继导出（fix wave2）** | 在线连接数/转发请求量/任务步数与耗时（含按 sessionId 的 `tasks[]` 任务级聚合）/快照字节/确认询问与拒绝率在 `browser-metrics.ts` 进程内累计；`startBrowserRelayHttp` 按 `OPENHIVE_BROWSER_METRICS_INTERVAL_MS` 周期把快照交给注入 logger（默认 `console.log`），`stop()` 补最终快照；单测覆盖生产接线。M1 无持久化/HTTP 指标端点/监控界面（归 M2），重启归零；真实监控接入未跑 |
| 生产 PG 接线端到端 | **部分未跑** | T010 `isPaired` 生产闭包、T011 `createLayer` 真实 PG 写审计流程只有类型检查/桩层；`BrowserCallDispatcher` PG 跨实例派发（含分片）用假 PG 总线端到端覆盖，真实 PG 端到端仍未跑 |
| 既有审查 deferred minors | 已登记（本轮消化部分） | 本轮固定评审+fix wave1+fix wave2 已消化：只读字段拒填、指标步数门禁与 `metrics.test.ts` 纳入 FR 覆盖、试点 forbidden/writes 矛盾、畸形可选快照丢弃保 verification、`click_navigation` 回读失败不再静默成功、page_fingerprint 短英文词边界、app/auth 写载荷漂移矩阵、自动放行绕过、ws/wss 部署协议、大表 read_table、开机自启（真机未验）、引导卡状态机/低频轮询、默认下载校验与真实诊断映射、失败快照/截图附件、delete/after:null/readonly 载荷语义、site skill forbidden/writes 硬拦与 system 直达、截图独立上限、URL 控制字符/写目标锚点/system 格式/失败词/focus、FR-028 生产指标导出、FR-021 门拒绝日志、PG >8000 分片传输、FR-012 确定性 summary、FR-005/020/024 文档对齐、FR 覆盖校验加固、`PAGE_SNAPSHOT_SCRIPT` happy-dom 真执行、跨包常量/DTO 测试、配对 DB 失败回滚与安全失败日志、陈旧配置重装恢复、isPaired 抛错审计、下载流中断日志、onboarding dock 渲染测试；独立验证回归修复：forbidden 作用域/短语安全、auth_required 截图双层丢弃、自启仅编译 exe（§4.4）。仍余：配对失败**速率限制未实现**（仅安全日志与 DB 回滚）、代理头信任、路由级 5s auth 超时仅 Hub 单测、配置写失败不重试、`listSystems` 静默跳过损坏文件、写后通知匹配偏宽、真实远端技能下发联调、真实 PG 分片传输验收、真实 Windows 自启重启（均不阻塞 M1 自动化门禁） |

## 6. 未运行项汇总

- 根目录 `bun test`：按仓库规则禁止，未跑。
- 未跑全量 `packages/auth`、`packages/core`、`packages/app`、`packages/opencode` 全包测试（只跑受影响测试与相关回归）。
- 真栈/真浏览器/真桥 exe/真实内网系统/真实模型/真实 PG 多副本/真实强认证：未跑。
- 根 `bun run lint` 未能整体通过：唯一 error 为既有无关文件 `packages/session-ui` 的 `\200B`；028 文件 0 error。

## 7. 最终交付摘要（合并前汇总）

- 交付功能：内网系统浏览器自动化 M1 全链路——右栏连接引导与本机助手配对/WS 在线管理、进程内 loopback MCP 中继与内置浏览器工具（读/填/写分档）、写前确认卡与内核权限硬门禁、站点技能分发与运行期 forbidden 约束、操作审计与进程内指标、单用户串行队列/会话绑定/local+pg broker 缝、本机助手 CDP/快照/认证与用户接管检测/写后回读。
- 主要实现：`packages/auth`（常量/迁移 0052/绑定存储/审计扩展/内建 MCP 名单）、`packages/core`（askTools/保留 skill 名）、`packages/opencode`（身份会话 meta/写门禁/配对与 WS 路由/中继 MCP 与配置/队列 broker/指标审计/站点技能）、`packages/browser-bridge`（新包：配对/中继客户端/CDP/快照/认证检测/工具执行/自启）、`packages/app`（接入引导卡/写前确认卡/权限 dock 适配）、`skills/browser-automation`（SKILL + 试点 site skill）。
- 评审与修复：T001–T018 逐任务 TDD + 任务评审；最终全分支评审 8 项发现修复；独立代码评审批次 Critical 4 / Important 多项经 Wave1（`8710869adb`）、Wave2（`1cea47d24a`）、回归修复（`ab51a3acdb`）闭环；受影响自动化测试、FR 覆盖校验与 typecheck 全绿。
- 未验缺口：真实内网试点系统/真实终端 Chromium CDP/真实强认证/真实模型端点/真实 exe 下载运行与 Windows 重启自启/真实多副本 PG NOTIFY/真栈 E2E 与真实右栏视觉；详见 §5 缺口表。


## 8. 连接体验改版（2026-12-23）

- 右栏提醒横带最右端改为紧凑「● 连接 / ● 已连接」状态入口（绿点=就绪、黄点=未接入/配对中/离线/异常），点击展开小浮层（就绪展示终端名与后台运行提示；未就绪内嵌下载/配对/自检引导与诊断重试）；移除占右栏正文的大引导卡（`BrowserOnboardingDock` 下线）。
- 配对后自动轮询（配对中 2s、普通/就绪按间隔）；状态请求瞬时失败改为退避重试，不再永久停在「配对中/失败」；就绪时 Toast「本机浏览器已连接」。
- 本机助手构建加 `--windows-hide-console`（PE Subsystem=2 GUI），双击/开机自启无黑色控制台窗口。
- 修复真栈调试发现的 9222 被非调试浏览器占用导致 `browser_unavailable`：新增 `OPENHIVE_BRIDGE_DRIVER=attach|owned`、`OPENHIVE_BRIDGE_CDP_PORT`、`OPENHIVE_BRIDGE_BROWSER_EXEC`（提交 `4a148714e5`）。

## 9. 公开内容页误报 auth_required：热搜正文「拔U盾」（2026-12-30）

- **现象**：右栏 AI 调 `openhive-browser_open_page` 打开百度搜索结果页返回 `auth_required`「请先在浏览器中完成登录/认证」，但同一错误附带的 `snapshot` 已包含完整百度搜索结果。
- **根因取证**：内核 session `ses_d48192165ffee5rqkiGfjAy34w` 工具结果确认两次 `open_page` 均为 `code:"auth_required"`；从运行中的 CDP 浏览器抓取该页面 raw 文本后调用 `detectAuth`，实得 `{"status":"auth_required","kind":"ukey","matched":["ukey:U盾"]}`。页面正文热搜榜含「有银行紧急通知拔U盾」，旧 `UKEY_PATTERNS` 裸匹配 `/u盾/i` 导致整页正文误判。
- **修复**：`packages/browser-bridge/src/auth-detect.ts` 的 UKey/证书模式改为必须处于认证语境：`插入/连接/使用`、`未检测到/未识别到/未插入`、`证书/UKey/U盾/...` 与 `登录/认证/验证/核验` 组合，以及英文 insert/use + key、key + login 组合；普通资讯/热搜正文提及 U盾/数字证书不再暂停。
- **TDD / 验证**：
  - RED：`auth-detect.test.ts` 新增百度热搜页夹具 + 页眉「登录」按钮 → 修复前 `Expected ok, Received auth_required`（1 failed）。
  - GREEN：`auth-detect.test.ts` `18 pass / 0 fail / 164 expect()`；`packages/browser-bridge` 全量 `173 pass / 0 fail / 1470 expect()`；`tsgo --noEmit` 通过；oxlint `0 warnings / 0 errors`。
  - MUTATION（已还原）：在修复后的模式表末尾加回 `/u盾/i` → 新用例 `1 failed`；恢复后 18 pass。
  - 真页面复验：抓取的百度 raw 页面现返回 `{"status":"ok","kind":null,"matched":[]}`。
  - 重新编译 `dist/openhive-browser-bridge.exe` 并重启本机助手，`/openhive/browser-automation/status` 为 `state:"ready"`。
