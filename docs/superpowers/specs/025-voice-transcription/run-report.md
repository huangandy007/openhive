# 025 语音转写 · 开发运行报告

**Date**: 2026-12-13 | **Branch**: `worktree-025-voice-transcription`（worktree 隔离，分叉自 `multi-tenant` 的 `c5bcdec81c`）| **基线与范围**: 47 个提交、57 个文件、+8960 / −87（不含本报告提交）

本报告只写**实际跑过的命令与实得输出**。本机没有 docker/nginx、没有目标机与试点账号，运行期验收项一律记「未跑」，不写成已覆盖（`LEARNINGS #002-02`、`#006-29`）。

---

## 1. 交付内容

### 1.1 服务端 / 部署（US2）

| 文件 | 内容 |
|---|---|
| `packages/opencode/src/server/openhive/gateway.ts` | `features.voice`、`X-User-Id: policeNo`、`openhive_uid=<警号>.<hmac>` cookie（与会话 cookie 同数组下发）；内部头 `X-Openhive-Voice-Auth: 1` 下按 nginx 语义验签（原文逐字节相等 + 64 位小写十六进制规范形 + `timingSafeEqual`，匹配数 ≠ 1 fail-closed） |
| `deploy/voice/nginx/templates/voice.conf.template` | Origin 403 → preaccess 限流（键 `$cookie_openhive_uid`）→ `auth_request` → WS 升级 → 内部 Bearer；`/openhive/` 剥内部头；审计 8 列元数据；`auth_request_set` 在 http 层先于 `log_format` |
| `deploy/voice/{docker-compose.yaml,entrypoint.sh,nginx/entrypoint.sh,stt/openhive.yaml,models.sha256.example}` | stt-server 不发布宿主端口、token 只经 secret 注入、模型哈希只留 `.example`、stt-server 源码零改动 |
| `deploy/voice/{check.sh,smoke.ts,.env.example,MODELS.md,README.md}` | 11 项状态码矩阵、5–10 路合成音频冒烟、部署变量模板、模型来源说明、部署与验收文档 |
| `deploy/voice/assert-assets.ts` | 134 项静态断言（含 `sh -n` 实跑、变量声明顺序、哈希不入仓、SKIP 闸、未跑口径） |

### 1.2 浏览器端（US1 / US3 / US4）

| 文件 | 内容 |
|---|---|
| `packages/session-ui/src/v2/components/prompt-input/{insert.ts,interaction.ts,index.tsx}` | 抽出「插入文本到编辑器」单点；final 逐段插入并建立独立撤销边界（重置折叠 range、零 DOM 变更） |
| `packages/app/src/ai-session/voice/{pcm-worklet.js,controller.ts,support.ts,insert-queue.ts,voice-button.tsx,voice-preview-strip.tsx,types.ts}` | 16 kHz PCM 采集与 40ms 帧；状态机/WS/超时/背压/竞态 epoch；插入队列（组合态暂缓、失败保留）；麦克风按钮；40px 预览带（自动滚到最新、红色呼吸点） |
| `packages/app/src/ai-session/{session-panel.tsx,ai-session-slot.tsx}` | 录音期原地替换 `session-tools`、四条出口取消；0 轮卡片 / ≥1 轮「常用」菜单 |
| `packages/app/src/i18n/{zh,en}.ts`、`packages/app/src/auth/gateway.ts` | 8 个 `voice.error.*` key（冻结）与 `session.common.menu`；`features.voice` fail-closed 读取 |
| `packages/app/e2e/voice/{voice.spec.ts,voice-geometry.spec.ts}`、`playwright.config.ts` | 假麦克风全流程 9 条 + 右栏几何 2 条；`chromium-voice` project |

---

## 2. 实测门禁（2026-12-13）

| 门禁 | 命令 | 实得 |
|---|---|---|
| 网关 | `cd packages/opencode && bun test test/server/openhive-gateway.test.ts` | **53 pass / 0 fail**（153 expect，72.07s） |
| 插入/编辑器 | `cd packages/session-ui && bun test src/v2/components/prompt-input` | **33 pass / 0 fail** |
| 语音纯逻辑 | app 内 `bun test --conditions=solid --preload ./happydom.ts`（voice 四个 .test.ts） | **79 pass / 0 fail** |
| 语音组件 | app 内 `bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`（button/preview/session-panel） | **162 pass / 0 fail** |
| 控制器（终审修复后） | 同上 browser conditions，`controller.test.ts` | **49 pass / 0 fail**（292 expect） |
| 假麦克风 e2e | `E2E_BROWSER=<chromium-1234> bunx playwright test --project=chromium-voice` | **11 passed**（`voice.spec.ts` 9 + `voice-geometry.spec.ts` 2） |
| 部署静态断言 | `bun deploy/voice/assert-assets.ts` | **全部通过：134 项**，EXIT=0 |
| 脚本语法 | `sh -n deploy/voice/check.sh` | 无输出，EXIT=0 |
| 冒烟 dry | `bun deploy/voice/smoke.ts --dry` | EXIT=0，仅打印计划、不读文件、不连网 |
| typecheck | `packages/opencode` / `packages/app` / `packages/session-ui` 各自 `bun run typecheck` | 三者 EXIT=0 |
| lint | 仓库根 `bun run lint` | EXIT=1：**1 个既有 error**（`packages/session-ui/src/v2/components/prompt-input/index.tsx:173` 八进制转义，基线 `c5bcdec81c` 已存在）+ 7818 warnings；本 feature 未新增 error |
| 锁文件 | `git diff --stat c5bcdec81c HEAD -- bun.lock` | 空（未新增依赖） |

> 本机不设 `E2E_BROWSER` 时，Playwright 1.59.1 期望 `chromium_headless_shell-1217`，本机只有 1208/1234，11 条全部在 `browserType.launch` 失败——属环境，不是用例缺陷。

---

## 3. 关键几何与撤销实测（真 Chromium 1280×800）

- 右栏几何：`H0=409px`、`H1=489px`，**净增 80px（判据 ≥70）**；卡片行 80px、卡片 2 张（测试侧注入的 P0 投影夹具，`toHaveCount(2)` 自检）。
- 录音三时刻输入框上沿：`A1=A2=A3=653px`（完全相等）；录音中预览带 40px、`session-tools` 不在 DOM；结束恢复。
- 撤销：两段 final 背靠背插入后，一次 `Control+z` 只删最后一段；删除 `建立撤销边界` 后同一用例**红**（`Expected "前缀第一段" / Received "前缀"`），证明护栏有牙。
- 技能快捷条：0 轮 / ≥1 轮两态均可点并预填；两条用例均收集 `pageerror` 并断言为空。

---

## 4. 安全验证（网关单测 + 变异）

- cookie 解析按 nginx 1.27.0 `ngx_http_parse_multi_header_lines` 逐条移植：头起点及每个 `;`/`,` 后重新认名、名后跳空格要求 `=`、值取到 `;`、取第一个匹配；**匹配数 ≠ 1 ⇒ 401**。
- 逐字节相等 + 规范形闸 + `timingSafeEqual`；`openhive_uid` 只作限流桶键，身份仍由会话 JWT 决定。
- 变异实红：把计数闸改成取第一个 ⇒ 2 条用例红（Expected 401 / Received 200）；把 `timingSafeEqual` 改成恒真 ⇒ 1 条红；把扫描改回 `split(";")` ⇒ 逗号绕过与正控制 2 条红；取最后一个匹配 ⇒ 2 条红。
- 终审独立复现：删 `建立撤销边界` 时**已提交的旧 3b 用例仍绿**（假绿），改为背靠背发送后即红——该假绿已在本轮修复并复评确认。

---

## 5. 未跑 / 缺口（如实记录）

| 项 | 原因 | 归属 |
|---|---|---|
| `check.sh` 11 项运行期矩阵 | 本机 Windows 无 docker/nginx | 目标机执行（命令见 `quickstart.md §3.3`、`deploy/voice/README.md §3`） |
| 5–10 路真实冒烟、`stt_audio_dropped_total`、p95 | 需目标机与多账号 | 目标机（`quickstart.md §3.5`） |
| 9 步真实听写与隔离、FR-030 抽检 | 需已部署前门 + 麦克风 + 试点账号 | 目标机（`quickstart.md §3.4`；抽检命令见 §3.6） |
| 一级/二级/三级回滚演练 | 需目标机内核/容器 | 目标机（`quickstart.md §4`） |
| CER 盲测 | 无真实民警录音 | 上线门禁 |
| 20 / 40 路压测 | 无 32 核/64GB 目标硬件 | M2 |
| 握手期 HTTP 429 的精确原因文案 | 浏览器 WS API 不暴露握手状态码；按契约给组合文案「语音服务繁忙，另一个窗口可能正在使用，请稍后重试」并回 idle | 平台限制，已按契约处理 |
| FR-070「已保留识别结果，可手动复制」的复制出口 | 失败段保留在内存队列并可下次重试，但界面暂无复制按钮/展示入口（终审 M4，按裁定 park） | 后续增强；当前文案已如实说明 |
| e2e 真栈链路 | e2e 用 `routeWebSocket` 假后端 + mock `/openhive/auth/me`，只验证前端契约；真网关 cookie/`openhive_uid` → nginx `_auth` → WS 升级 → 真 STT 协议无自动化证据。收口后 e2e 已断言**二进制音频帧真上行**（首帧 1280B），但声音是假麦克风信号，不证明识别质量 | 目标机人工/冒烟验证 |
| 既有基线红 | `packages/app` `test:unit` 33 个 jsxDEV 假红；i18n parity 既有缺口（13 个 voice key + `session.common.menu` 未进其余 locale） | 非本 feature 引入 |

`check.sh` 的假证据风险已在终审修复：第 7/8 项只有显式 `EXTERNAL_HOST=1` 才 PASS（否则 SKIP），第 10 项必须显式 `RATE_COOKIE_FILE`（不再回落 `COOKIE_FILE`）。

---

## 6. 开发期裁定与契约修订

| 事项 | 裁定 / 修订 |
|---|---|
| nginx cookie 逗号分隔绕过 | 契约 `auth-me.md §3.1` 补逗号语义；网关按 nginx 源码扫描规则实现，匹配数 ≠ 1 即 401 |
| `log_format` 变量未注册 | 契约 `nginx-security.md §5` 补声明顺序；模板把 `auth_request_set` 提到 http 层，并加静态顺序断言 |
| 2024 草案 key 名与冻结 8 key 不一致 | 以 T002 冻结的 8 个 key 为准，data-model 草案旧命名不作数（报告已记偏差） |
| `openhive_uid` 名字后 `=` 前空格 | 保留严格拒绝（fail-closed）——nginx 桶不会分叉，只会拒绝自己人；记最终报告 |
| `content_type_of` 提前终止 | 函数内 `|| true` 恒返回 0；当前调用图因 `|| bad=1` 抑制 errexit 无法端到端复现，修复为防未来裸调用的纵深防御 |
| 第 11 项 SKIP | SKIP ≠ PASS；必须设 `KERNEL_URL` 实跑 PASS 才计绿（契约「未过不得上线」，FR-057） |
| M4 复制出口 | park 为已知缺口，不在本次扩面 |

---

## 7. 评审与修复轨迹

- 每个任务：实现 → 独立 task review（Spec + 质量双 verdict）→ 修复轮 → scoped re-review。
- 重点修复轮：网关验签 4 轮（规范形 → 原始文本 → nginx 语义 → 计数闸护栏）、撤销边界 2 轮、T015 错误映射 1 轮、T013 部署资产 1 轮、T014 验收脚本 1 轮、T017 几何夹具 + pageerror 2 轮、T018 验收口径 1 轮。
- 整分支终审（opus）：无 Critical；3 条 Important 已修并经 scoped 复评 **Clean**；4 条 Minor 中 3 条已修（M1/M2/M3），M4 park。

---

## 8. 下一步（目标机）

1. 按 `quickstart.md §3.1–3.2` 准备模型/镜像并起栈。
2. 在**另一台主机**设 `EXTERNAL_HOST=1`，用独立测试账号设 `RATE_COOKIE_FILE`，执行 `deploy/voice/check.sh`，结果回填 `quickstart.md §3.6`。
3. 执行 §3.4 九步人工验收与 §4 三级回滚演练，FR-030 抽检命令见 §3.6。
4. 5 路冒烟与 p95 记录；20/40 路与 CER 按 M2/上线门禁另行安排。
5. P0 把常用卡真正落进 `projection.common` 后，删除 `voice-geometry.spec.ts` 的模块夹具并把 `toHaveCount(2)` 改为真实卡数。

---

## 9. 评审后修复（2026-12-13）

本批为整分支评审后追加的修复，逐条对应评审意见；§1–§8 的历史统计（含 47 个提交基线）不改，仅在此记录新增提交。

| 主题 | 提交 |
|---|---|
| FR-034 浏览器能力探测（getUserMedia/AudioWorklet 一次性给出原因） | `e23cd3e` |
| FR-015 忽略的下行事件补记 debug 日志 | `a79f4f3` |
| AudioWorklet `process()` 主循环改为可测工厂并补执行级用例 | `bdc80d3` |
| FR-003 采集参数用例改写字面量期望值 | `c2cfdad` |
| fail-closed「features 缺失」用例夹具真的去掉 features | `083288c` |
| e2e 文案定位改从 zh 词典取值 | `35bd05d` |
| `wsThrow` 429/普通错误与 `buildWsUrl` http/https 单测 | `fc47112` |
| check.sh SKIP ⇒ exit 2、验收口径同步、静态断言 134 项 | `9a28de9` |
| spec 内部冲突裁定（US1-7/FR-052）与实现词典对齐 | `4142549` |
| 本报告 §5/§9 与 tasks.md 勾选（本批 docs 提交） | `33b76aa` |
| FR 追溯：测试标题/断言消息补 `[FR-XXX]`（不改断言与生产逻辑） | `ca6a7d2` |
| TDD 证据与 72 条 FR↔用例矩阵（`evidence/tdd-evidence.md`） | `85cceeb` |
| **收口（评审 I-1/I-2 + Minor）**：e2e 断言二进制音频帧；补 `source.connect(node)`（真 Chromium 抓到「录音图不闭环」Critical）；worklet 48k 跨调用用例；AudioWorklet 探测去掉 insecure 误判 + `console.info`；T018 口径、证据基线、spec 引文 | `5172fe0`（代码/测试）＋ 本条（文档） |

> **收口后门禁复跑（2026-12-13）**：app 纯逻辑 **131 pass / 560 expect**；`controller.test.ts` **57 pass**；语音组件子集 **30 pass**；e2e **11 passed (33.0s)**；`packages/app` typecheck EXIT=0；改动文件 oxlint **0 errors / 26 warnings**（均为测试里的类型断言告警，仓库根基线 error 未新增）；`bun.lock` 无改动。收口新增的红/绿/变异记录见 `evidence/tdd-evidence.md §7`。

---

## 10. 交付总览（合并前）

**一句话**：025 把「民警按住麦克风说话 → 文字落进当前会话输入框」做成同源、可回滚、可验收的完整链路；浏览器只依赖 `/stt/ws/transcribe` 同源路径，stt-server 不暴露宿主端口，内部 Bearer 浏览器不可见。

### 10.1 服务端与部署（US2）

- **网关**（`packages/opencode/src/server/openhive/gateway.ts`）：`features.voice` 运行时开关；`/me` 下发 `X-User-Id: policeNo`；签发 `openhive_uid=<警号>.<hmac>` cookie；内部头 `X-Openhive-Voice-Auth: 1` 下按 nginx 1.27.0 cookie 解析语义验签（逐字节相等 + 64 位小写十六进制规范形 + `timingSafeEqual`，匹配数 ≠ 1 fail-closed）。
- **nginx 前门**（`deploy/voice/nginx/templates/voice.conf.template`）：Origin 403 → 按 `openhive_uid` 限流 → `auth_request` → WS 升级 → 注入内部 Bearer；`/openhive/` 剥内部头；审计 8 列仅元数据；`auth_request_set` 声明顺序有静态断言。
- **容器与模型**（`deploy/voice/{docker-compose.yaml,entrypoint.sh,stt/openhive.yaml,models.sha256.example,MODELS.md}`）：stt-server 不发布宿主端口；token 只经 compose secret；入口校验 token 非空 + 模型逐文件 sha256；**stt-server 源码零修改**，仓库只有哈希格式样例。
- **验收工具**（`check.sh` / `smoke.ts` / `assert-assets.ts` / README / quickstart）：11 项状态码矩阵（全 PASS=0、存在 SKIP=2、任一 FAIL=1）、5–10 路合成音频冒烟、134 项部署资产静态断言；运行期项本机无 docker/nginx，一律记「未跑」。

### 10.2 浏览器端（US1 / US3 / US4）

- **采集链路**：`getUserMedia`（单声道 / AEC / NS / AGC）→ `MediaStreamAudioSourceNode` → AudioWorklet（节点内降采样到 16k、PCM16、40ms=640 samples=1280B）→ WS 二进制帧。**麦克风源 → worklet → destination 已闭环**（收口时真 Chromium 抓出并修复的 Critical）。
- **状态机与连接**（`voice/controller.ts`）：idle → requesting_permission → connecting → recording → finalizing；epoch 防迟到回调；握手 3s 超时；`bufferedAmount > 64KB` 背压丢帧计数；401/429/4429/4408/断连/TrackEnded/页面隐藏/切会话/退出登录全部有出口；同一页面拒绝重入；同源 `http→ws`、`https→wss`。
- **UI**：麦克风按钮（能力探测 + `features.voice` fail-closed，不可用时给控制台原因）；40px 预览带（stable/volatile 分段、`aria-live` 只播 stable、自动滚到最新、红色呼吸点、取消）；录音期原地替换 `session-tools`，输入框上沿三时刻完全相等；0 轮/≥1 轮「常用」菜单保持可用。
- **插入与撤销**（`session-ui/.../prompt-input/{insert.ts,interaction.ts}`、`voice/insert-queue.ts`）：final 逐段在光标处插入、每段独立撤销边界、组合态暂缓、失败保留并提示、不补标点/空格/不自动发送、焦点回输入框。
- **国际化**：8 个 `voice.error.*` key 冻结，`zh`/`en` 键集合一致；e2e 断言词典值与行为，不焊死中文。

### 10.3 质量证据

- 72 条 FR 的「实现位置 ↔ 代表用例/静态断言 ↔ 实得结果」矩阵：`evidence/tdd-evidence.md`（含例外清单与变异记录）。
- 每条关键修复都有「红 → 绿 → 拆掉修复必红」记录；收口新增录音图、48k 余量、AudioWorklet insecure 三组变异。
- 合并前最终门禁：网关 53、session-ui 33、app 纯逻辑 131/560、app 组件 162/427、e2e 11、assert-assets 134、三包 typecheck 全 0、`bun.lock` 无改动。

### 10.4 明确未覆盖（不写成已验收）

- M1 运行期项（`check.sh` 11 项、真实 5 路冒烟、9 步听写、三级回滚、FR-030 抽检）需目标机与试点账号，当前记「未跑」。
- e2e 用假后端 + 假麦克风，只证明前端契约与音频帧上行，不证明真 STT 识别质量。
- 20/40 路压测属 M2；CER 盲测属上线门禁；FR-070 复制出口按裁定 park。
