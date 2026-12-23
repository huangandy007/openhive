# 交付说明 / 运行报告 · 内网系统浏览器自动化（028）

- 分支：`028-browser-automation`
- 状态：T001–T018 全部完成；自动化测试、受影响包类型检查、FR 覆盖校验绿；根 lint 存在 1 条与本 feature 无关的既有 error（见 §3）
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

## 2. FR 覆盖校验（TDD-001）

- 入口：`packages/opencode/test/browser-automation/fr-coverage.test.ts`（只扫 028 自有测试文件，去注释后按行首锚定提取 `test/it` 标题中的 `FR-NNN`；不扫自身）。
- 初始 RED：`缺少 FR 用例标题（共 3 条）：FR-005, FR-023, FR-028`（`1 pass / 1 fail / 23 expect() calls`，EXIT=1；第二条「覆盖清单只计入自有文件」用例本身通过）。
- 补齐（均为针对性断言，未弱化既有用例）：
  - `FR-005`：`packages/opencode/test/browser-automation/relay-tools.test.ts` —— 任务开始先查在线/配对/登录态：未连接提示接入、未配对提示重新配对、登录页 `auth_required` 提示本人登录。
  - `FR-023`：`packages/browser-bridge/test/tools.test.ts` —— 桥只注册字面量 10 个网页工具，无通用 click/JS、本地文件/软件/桌面/其他程序入口；全部未注册工具被拒且不触碰驱动。
  - `FR-028`：新增进程内指标模块 `packages/opencode/src/server/openhive/browser-metrics.ts`（零依赖单例，进程内快照可读/可打日志）与 `packages/opencode/test/browser-automation/metrics.test.ts`、`write-gate.test.ts` 计数用例；覆盖在线连接数（BrowserHub 推送）、转发请求量（派发器成功发帧）、任务步数与耗时（MCP 工具执行）、单次快照字节（读/导航/写回读快照 `bytes`）、确认询问/拒绝次数与拒绝率（内核 `session/tools.ts` 写工具 ask 与 `RejectedError`）。`packages/auth/src/audit.test.ts` 另保留审计拒绝率统计用例。
- 最终 GREEN：`2 pass / 0 fail / 52 expect() calls — 1.76s`（`cd packages/opencode && timeout 120 bun test test/browser-automation/fr-coverage.test.ts`）。
- 覆盖校验变异（本轮实跑）：临时把 `FR-005` 标题改为 `MUTANT-005` → 覆测红：`缺少 FR 用例标题（共 1 条）：FR-005`（`1 pass / 1 fail / 23 expect() calls`，EXIT=1）；还原后绿。

## 3. 门禁实得输出

| 门禁 | 命令 | 实得 |
|---|---|---|
| auth 受影响 | `cd packages/auth && timeout 240 bun test src/browser-automation.test.ts src/browser-bridge.test.ts src/audit.test.ts` | `38 pass / 0 fail / 189 expect()`（3 files，14.08s）EXIT=0 |
| core 受影响 | `cd packages/core && timeout 180 bun test test/access-session.test.ts test/skill/reserved.test.ts` | `15 pass / 0 fail / 21 expect()`（2 files，14ms）EXIT=0 |
| opencode 全部 browser-automation | `cd packages/opencode && timeout 300 bun test test/browser-automation` | `109 pass / 0 fail / 1119 expect()`（10 files，12.62s）EXIT=0 |
| opencode 相关回归 | `cd packages/opencode && timeout 300 bun test test/config/openhive-mcp-replace.test.ts test/server/openhive-access-mcp.test.ts test/server/openhive-governance-audit-log.test.ts test/session/openhive-mcp-identity.test.ts` | `54 pass / 0 fail / 143 expect()`（4 files，8.70s）EXIT=0 |
| app 单元 | `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts --path-ignore-patterns="**/*.test.tsx" src/browser-automation` | `36 pass / 0 fail / 55 expect()`（2 files，131ms）EXIT=0 |
| app 组件 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/browser-automation/onboarding-card.test.tsx src/browser-automation/browser-write-confirm.test.tsx src/pages/session/composer/session-permission-dock.test.tsx src/ai-session/session-docks.test.tsx src/ai-session/session-panel.test.tsx` | `206 pass / 0 fail / 812 expect()`（5 files，4.56s）EXIT=0 |
| browser-bridge | `cd packages/browser-bridge && timeout 180 bun test` | `99 pass / 0 fail / 908 expect()`（5 files，92ms）EXIT=0 |
| 类型检查 | 仓库根 `timeout 600 bun run typecheck` | `Tasks: 33 successful, 33 total`（10.38s）EXIT=0 |
| lint（根） | 仓库根 `timeout 300 bun run lint` | EXIT=1：`Found 8241 warnings and 1 error`。唯一 error 为既有无关项 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'\200B'` octal escape）；本 feature 未触碰该文件 |
| lint（028 改动） | `bunx oxlint` 扫 028 全部 65 个改动 TS/TSX 文件 | `30 warnings and 0 errors` EXIT=0；T018 修复轮改动 8 文件 `7 warnings and 0 errors`（均在既有测试/代码行），新增 `browser-metrics.ts` 与 `metrics.test.ts` `0 warnings and 0 errors` |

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

## 5. 缺口表（未跑即未覆盖，TDD-008/009）

| 缺口 | 状态 | 说明 |
|---|---|---|
| M0 可行性摸底 | **未跑** | 真实内网系统页面可读性（iframe/旧框架/特殊控件）、真实终端浏览器调试端口可用性、`AttachCdpDriver` vs `OwnedBrowserDriver` 选型，均只在桩驱动/ fixture 上验证 |
| 真实终端 + 真实浏览器 CDP | **未跑** | `PAGE_SNAPSHOT_SCRIPT` 真实 DOM 执行、点击后页面加载/回读轮询 5s 是否足够、不同框架 `fill` 状态更新、真实浏览器焦点/键盘导航 |
| 真实登录/强认证 | **未跑** | 真实 UKey、人脸、语音、验证码/动态口令与真实登录态仅用特征 fixture 验证 |
| 真实内网试点系统验收（SC-010） | **未跑** | 真实试点系统人工走通全流程、AI 辅助 vs 手工步数/耗时对照未做 |
| 真实模型端点合规（FR-024 部署前提） | **未跑** | 仅用确定性桩/直接工具调用；模型端点是否为内网或已批准服务需现场验证 |
| 真实多副本 PG `LISTEN/NOTIFY` | **未跑** | PGlite 无 NOTIFY；仅用假客户端验证频道编解码、惰性连接、假回路与超时 |
| 真栈/真实 WS 联调与右栏真实视觉 | **未跑** | 组件用 happy-dom；右栏真实 DOM 呈现/视觉、真实 JSONC 配置写入与重启保留未在真栈验收 |
| 下载与引导端到端 | **未跑** | 下载端点用 fixture 二进制测；真实 exe 编译、双击运行、绿色单文件/普通权限/开机自启未验；默认 `<a download>` 使 `binary_unavailable` 前端诊断不可观测 |
| site skill 下发到远端桥终端 | **未解决** | 桥从同机 `OPENHIVE_SYSTEM_SKILLS_ROOT` 读取，服务端未把 site skill 下发到用户终端；试点部署前需定方案 |
| FR-028 指标出口边界 | **已实现进程内指标** | 在线连接数/转发请求量/任务步数与耗时/单次快照字节数/确认询问与拒绝率均在 `browser-metrics.ts` 进程内累加，`snapshotBrowserMetrics()` 程序化读取（可打日志），并有单测；M1 无独立监控接入/HTTP 指标端点/持久化，重启归零（独立监控与展示归 M2） |
| 生产 PG 接线端到端 | **部分未跑** | T010 `isPaired` 生产闭包、T011 `createLayer` 真实 PG 写审计流程只有类型检查/桩层；真 PG 端到端未跑 |
| 既有审查 deferred minors | 已登记 | 详见各任务报告：配对限流/代理头信任、路由级 5s auth 超时仅 Hub 单测、`read_table` limit 边界、配置写失败不重试、可选非法 snapshot 丢快照、前端 `write-payload` 跨包漂移未加契约测试、`listSystems` 静默跳过损坏文件、PG 结果 >8000 字节超时边界、auth-detect 文本误判残余、site skill fail-open、写后通知匹配偏宽等（均不阻塞 M1 自动化门禁） |

## 6. 未运行项汇总

- 根目录 `bun test`：按仓库规则禁止，未跑。
- 未跑全量 `packages/auth`、`packages/core`、`packages/app`、`packages/opencode` 全包测试（只跑受影响测试与相关回归）。
- 真栈/真浏览器/真桥 exe/真实内网系统/真实模型/真实 PG 多副本/真实强认证：未跑。
- 根 `bun run lint` 未能整体通过：唯一 error 为既有无关文件 `packages/session-ui` 的 `\200B`；028 文件 0 error。
