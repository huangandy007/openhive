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
| T018 | FR 覆盖校验测试、交付门禁、缺口表、文档同步 | 本提交 |

## 2. FR 覆盖校验（TDD-001）

- 入口：`packages/opencode/test/browser-automation/fr-coverage.test.ts`（只扫 028 自有测试文件，提取 `test/it` 标题中的 `FR-NNN`；不扫自身）。
- 初始 RED：`缺少 FR 用例标题（共 3 条）：FR-005, FR-023, FR-028`（`0 pass / 1 fail`）。
- 补齐（均为针对性断言，未弱化既有用例）：
  - `FR-005`：`packages/opencode/test/browser-automation/relay-tools.test.ts` —— 任务开始先查在线/配对/登录态：未连接提示接入、未配对提示重新配对、登录页 `auth_required` 提示本人登录。
  - `FR-023`：`packages/browser-bridge/test/tools.test.ts` —— 桥只注册 10 个网页工具，无通用 click/JS、本地文件/软件/桌面/其他程序入口；全部未注册工具被拒且不触碰驱动。
  - `FR-028`：`packages/auth/src/audit.test.ts` —— 确认拒绝率可由 `result=denied` 审计计数除以 `browser.write` 总数统计；`packages/opencode/test/browser-automation/relay-tools.test.ts` —— 在线连接数可查、每次转发恰一帧、单次快照返回精确 `bytes` 且 ≤ 上限。**注意：转发请求量与任务步数/耗时无独立聚合计数器，见缺口表。**
- 最终 GREEN：`2 pass / 0 fail / 52 expect() calls — 1.74s`（`cd packages/opencode && timeout 120 bun test test/browser-automation/fr-coverage.test.ts`）。
- 覆盖校验变异：临时把 `FR-005` 标题改为 `MUTANT-005` → 覆测红：`缺少 FR 用例标题（共 1 条）：FR-005`（`1 pass / 1 fail`，EXIT=1）；还原后绿。

## 3. 门禁实得输出

| 门禁 | 命令 | 实得 |
|---|---|---|
| auth 受影响 | `cd packages/auth && timeout 240 bun test src/browser-automation.test.ts src/browser-bridge.test.ts src/audit.test.ts` | `38 pass / 0 fail / 189 expect()`（3 files，13.89s）EXIT=0 |
| core 受影响 | `cd packages/core && timeout 180 bun test test/access-session.test.ts test/skill/reserved.test.ts` | `15 pass / 0 fail / 21 expect()`（2 files，15ms）EXIT=0 |
| opencode 全部 browser-automation | `cd packages/opencode && timeout 300 bun test test/browser-automation` | `106 pass / 0 fail / 1089 expect()`（9 files，12.55s）EXIT=0 |
| opencode 相关回归 | `cd packages/opencode && timeout 300 bun test test/config/openhive-mcp-replace.test.ts test/server/openhive-access-mcp.test.ts test/server/openhive-governance-audit-log.test.ts test/session/openhive-mcp-identity.test.ts` | `54 pass / 0 fail / 143 expect()`（4 files，8.77s）EXIT=0 |
| app 单元 | `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts --path-ignore-patterns="**/*.test.tsx" src/browser-automation` | `36 pass / 0 fail / 55 expect()`（2 files，135ms）EXIT=0 |
| app 组件 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/browser-automation/onboarding-card.test.tsx src/browser-automation/browser-write-confirm.test.tsx src/pages/session/composer/session-permission-dock.test.tsx src/ai-session/session-docks.test.tsx src/ai-session/session-panel.test.tsx` | `206 pass / 0 fail / 812 expect()`（5 files，4.66s）EXIT=0 |
| browser-bridge | `cd packages/browser-bridge && timeout 180 bun test` | `99 pass / 0 fail / 897 expect()`（5 files，92ms）EXIT=0 |
| 类型检查 | 仓库根 `timeout 600 bun run typecheck` | `Tasks: 33 successful, 33 total`（11.8s）EXIT=0 |
| lint（根） | 仓库根 `timeout 300 bun run lint` | EXIT=1：`Found 8241 warnings and 1 error`。唯一 error 为既有无关项 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'\200B'` octal escape）；本 feature 未触碰该文件 |
| lint（028 改动） | `bunx oxlint` 扫 028 全部 65 个改动 TS/TSX 文件 | `30 warnings and 0 errors` EXIT=0（均为既有类型断言类 warning）；T018 本次改动 4 文件 `0 warnings and 0 errors` |

> 说明：app 测试首次误用裸 `bun test` 混跑 ts/tsx，出现 `jsxDEV not found`（`36 pass / 5 fail / 5 errors`）；按 `packages/app/package.json` 的 `test:unit`/`test:components` 口径加 `--conditions` 与 preload 后上述两行全绿。

## 4. 变异验证记录（来自各任务报告）

| 能力 | 拆掉/变异 | 结果摘要 |
|---|---|---|
| 快照默认上限（T001） | `DEFAULT_SNAPSHOT_MAX_BYTES` 32768→16384 | 2 条 FR-008 红（9 pass / 2 fail） |
| 每用户单有效绑定（T002） | 删除部分唯一索引 | 2 条红；改存明文 token → 7 fail |
| 写工具 `askTools`（T003） | 删除 `sessionRuleset` ask 追加循环 | core 1 fail；opencode 2 fail（写工具变 allow） |
| 审计过滤（T004） | 去掉 `targetId` 条件 | auth 2 fail（3→4）；governance 1 fail |
| `always:[]` 防持久放行（T005） | 改为 `always:["*"]` | 2 条红（always 断言 / 第二次仍询问） |
| 一次性配对码与下载归属（T006） | 删 `consumedAt` 置位；下载去掉 `userId` | 各 1 条红（复用 401→200；非本人 404→200） |
| 桥 WS 首帧认证（T007） | 无效 token 不立即 4401 | 2 条红（2012ms / 5012ms 超时） |
| 引导卡就绪隐藏（T008） | 去掉 `state === "ready"` 隐藏分支 | 就绪隐藏用例红 |
| 中继侧快照截断（T009） | `trimSnapshot` 提前返回；跳过目录校验 | 各 2/1 条红（超限未截断 / 越界被派发） |
| 中继开关/loopback（T010） | 监听改绑 `0.0.0.0` | 1 条红（hostname 期望 127.0.0.1） |
| 回读校验（T011） | 去掉 `verification` 严格校验 | 1 条红（期望错误实得成功） |
| 权限 dock 确认卡（T012） | 拆掉 metadata 分支 | 4 条红（合法请求退回原 dock 3 按钮） |
| site skill id 校验（T013） | 短路 `isValidSiteSkillId` | 1 条红（期望 `bad_input` 实得 `site_skill_not_found`） |
| 单用户串行队列（T014） | 去掉 FIFO 排队；绕过 owner 队列；跳过 pg `listen()` | 6 fail / 4 fail / 1 fail；还原后全绿 |
| token 持久化（T015） | 不写 `bridge.json` | 2 条红（chmod/重配对覆盖） |
| 密码清空/快照裁剪/认证检测（T016） | 去掉密码清空；去掉裁剪；去掉认证命中 | 2 fail / 2 fail / 10 fail |
| 写 payload/回读/指纹（T017） | 去掉 operation 校验；回读跳过预期可见；指纹放回子页；去掉写前对比 | 1 fail / 3 fail / 1 fail / 1 fail |
| FR 覆盖校验（T018） | 标题暂改 `MUTANT-005` | 1 条红：缺失 FR-005 |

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
| FR-028 全部指标可观测 | **部分缺口** | 在线连接数（Hub 诊断/status）、单次快照 `bytes`、确认拒绝率（审计查询）有测试；转发请求量、任务步数与耗时无独立聚合计数器/指标出口（监控接入归 M2） |
| 生产 PG 接线端到端 | **部分未跑** | T010 `isPaired` 生产闭包、T011 `createLayer` 真实 PG 写审计流程只有类型检查/桩层；真 PG 端到端未跑 |
| 既有审查 deferred minors | 已登记 | 详见各任务报告：配对限流/代理头信任、路由级 5s auth 超时仅 Hub 单测、`read_table` limit 边界、配置写失败不重试、可选非法 snapshot 丢快照、前端 `write-payload` 跨包漂移未加契约测试、`listSystems` 静默跳过损坏文件、PG 结果 >8000 字节超时边界、auth-detect 文本误判残余、site skill fail-open、写后通知匹配偏宽等（均不阻塞 M1 自动化门禁） |

## 6. 未运行项汇总

- 根目录 `bun test`：按仓库规则禁止，未跑。
- 未跑全量 `packages/auth`、`packages/core`、`packages/app`、`packages/opencode` 全包测试（只跑受影响测试与相关回归）。
- 真栈/真浏览器/真桥 exe/真实内网系统/真实模型/真实 PG 多副本/真实强认证：未跑。
- 根 `bun run lint` 未能整体通过：唯一 error 为既有无关文件 `packages/session-ui` 的 `\200B`；028 文件 0 error。
