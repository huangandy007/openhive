# 031 语音转写说话人分离与分段 · 交付与验收运行报告（T023）

- **日期**：2026-12-27
- **分支 / worktree**：`feat/031-voice-speaker-segmentation`（`D:/project/study/openhive/openhive/.worktrees/031-voice-speaker-segmentation`）
- **提交范围**：基线 `3af6cd07d8` → T001–T022 `f73be5ba50`（30 个提交）；T023 为本次验收/文档提交
- **权威口径**：`spec.md`（TDD-009、SC-001..SC-012、US1–US4）、`quickstart.md` §2–§6、`deploy/voice/README.md`
- **原则**：只写本机实际跑过的命令与输出；跑不了的逐项写「未跑（原因：…，命令：…）」；不以单测/假夹具冒充真实模型、真实 2h 录音或目标机部署验收。

---

## 1. 交付范围与完成度

### 1.1 任务完成情况

- **T001–T022 已实现并提交**（共 30 个提交，`3af6cd07d8..f73be5ba50`）：两遍 STT 启动层迁移、会话元数据/查询通道、cam++ 段 embedding、部署资产、前端纯逻辑/接口客户端、内核 `/paragraph` 与 `/record`（含事实校验/fallback）、三模式 UI/控制器、审讯双层笔录、双人对话/可选整理、长时/降级/隐私/只读集成、右栏与 030 隔离、FR 覆盖守卫、全量门禁、TDD 证据、真浏览器 e2e。
- **T023 本次完成**：可运行项实跑（Python pytest、部署静态断言、脚本语法、smoke dry）、环境盘点、真实 2h/真实审讯样本/目标机部署缺口登记、SC 映射、回滚引用、验收报告。
- **最终评审 Fix Wave（2026-12-27，同分支追加提交）**：修复 1 Critical + 6 Important（`/stt/diarization/` nginx 独立限流 + 停止先释放 WS；自定义角色保留语义角色；录音中 `clear()`/分屏模式快照；事实校验否定/确定性双向；长会话段落分块/整理分批/聚类精确堆优化/2h 真实分布夹具；同说话人长沉默拆轮次；cam++ 本地模型目录解析）。逐项 RED/GREEN/变异与实测见 `tdd-evidence.md` §5；任务级完整报告见 `.superpowers/sdd/tasks/final-fix-report.md`。
- **评审 Review Fix Round 2（2026-12-27，同分支追加提交）**：修复后端/nginx 2 项——**C1** 移除 `location /stt/diarization/` 的 Origin 403 门（浏览器同源 GET 不发送 Origin；保留 auth_request/内部 Bearer/独立限流/审计，`/stt/` WS 的 Origin 403 不变），静态断言由「要求 Origin 403」改为「不得有 Origin 403 门」并补 README/契约/quickstart；**I1** 事实校验补裸 `没/没有/未/未曾` + 常见动作动词（说/拿/给/带/看/听/做…，屈折形优先）、中文时刻（`下午三点`/`上午十时十分`，含时段前缀归一）与相对日期词（今天/昨天/次日/今晚/明早…）双向比对、`有+一个` 存在量词不计数值（「有一个人」↔「有人」放行；五万/十万/三个/只有一个人仍保护），并在 spec/契约/数据模型写明任意人名/地名/单位名仅在配置 glossary 时受确定保护（离线不做自由文本 NER/新事实语义推断）。逐项 RED/GREEN/变异与实测见 `tdd-evidence.md` §6 与 `.superpowers/sdd/review-fix-backend-report.md`。
- **前端评审修复（2026-12-27，同分支追加提交）**：I2/I4/I5（自定义语义角色与必填角色、混合轮次分段拆分、整理层编辑与手动备注，报告 `.superpowers/sdd/review-fix-frontend1-report.md`）；I3（`status:"failed"` 带 fallback 块时保留并可在整理层查看原因/来源，仍不可插入/编辑）；I6（多模式未插入草稿时拒绝开始新录音并提示，不丢会话/旧文本）；I7（逐轮校对有界并发上限 3，2h/1440 轮约 480 批）；glossary 配置接线（`文档语音控制器依赖` / `DocumentVoiceProps` / `RichtextVoiceOptions.glossary` → 校对/段落/整理请求，FR-028）。逐项 RED/GREEN/变异与门禁见 `.superpowers/sdd/review-fix-frontend2-report.md`。
- **未改变生产代码**（T023 自身）；`bun.lock` 未变；未运行 `bun install`；未运行根目录 `bun test`；未推送。

### 1.2 改动文件（T023）

- 新增 `docs/superpowers/specs/031-voice-speaker-segmentation/run-report.md`（本文件）
- 修改 `docs/superpowers/specs/031-voice-speaker-segmentation/tasks.md`（仅勾选 T023）
- 修改 `docs/superpowers/specs/031-voice-speaker-segmentation/tdd-evidence.md`（仅修正 T017 GREEN 占位措辞，见 §2.4）

### 1.3 自动化门禁摘要

- **T021（本报告引用其记录）**：FR 覆盖守卫 30/30（守卫测试 `7 pass / 0 fail`）；前端单元/组件/控制器/回归、`packages/opencode` 结构/proofread 测试、两包 typecheck、Python pytest、部署静态断言与 `sh -n` 均退出码 0；根 `bun run lint` 仍有 1 个**预存**错误（见 §3.3）。
- **T022（本报告引用其记录）**：真 Chromium e2e（假 STT/diarization/structure）`36 passed (1.4m)`，退出码 0；3 项针对性变异均红并已还原；新增/适配 e2e 文件无 TS 错误。
- **T023（本次实跑）**：Python pytest `60 passed`（退出 0）；`assert-assets.ts` `全部通过：149 项静态断言`（退出 0）；`sh -n` 三脚本均 0；`smoke.ts --dry` 退出 0。
- **最终评审 Fix Wave（2026-12-27 实跑）**：Python pytest `65 passed`；`assert-assets.ts` `全部通过：162 项静态断言`（新增 `/stt/diarization/` 独立限流/保护断言）；APP/opencode 两包 typecheck 0；`sh -n` 三脚本 0；受影响 app/opencode 测试与既有 025/030 回归全绿（命令与计数见 §3.1/`tdd-evidence.md` §5）。真浏览器 e2e 是否重跑记录于 §3.2。
- **评审 Review Fix Round 2（2026-12-27 实跑）**：opencode 结构三文件 `108 pass / 0 fail / 656 expect()`；proofread 五文件 `49 pass / 0 fail / 163 expect()`；`cd packages/opencode && bun run typecheck` 0；`assert-assets.ts` `全部通过：164 项静态断言`；`sh -n deploy/voice/entrypoint.sh` / `nginx/entrypoint.sh` 均 0（命令/输出与变异记录见 §3.5 与 `tdd-evidence.md` §6）。

---

## 2. T023 实跑命令与结果

所有命令均在 worktree 根或对应子目录执行，带 `timeout`；未向外部上传音频，未修改 `/d/stt-server` 或 `D:/openhive-stack-state`。

### 2.1 Python 2pass 测试（quickstart §2.3）

```bash
cd deploy/voice/stt/2pass
PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 180 python -m pytest tests -q
```

实际输出：

```text
............................................................             [100%]
60 passed in 2.54s
PYTEST_EXIT=0
```

说明：测试使用假 ASR/假 embedding，不加载真实 cam++/FunASR；覆盖会话查询、contextvar、段形状、embedding fail-open、TTL/上限、2pass 配置等。

### 2.2 部署静态断言（quickstart §2.4）

```bash
timeout 120 bun deploy/voice/assert-assets.ts
```

实际输出摘要：

```text
全部通过：164 项静态断言
运行期项（docker compose config / 起容器 / 11 项状态码矩阵）本机无 docker/nginx，未跑。
ASSERT_ASSETS_EXIT=0
（PASS 行 164，FAIL 行 0）
```

静态断言覆盖（本机实跑通过）：compose 中 stt-server 无 `ports:`、2pass 只读挂载、`MODELSCOPE_CACHE=/app/models`、`STT__LIMITS__MAX_SESSION_SECONDS="10800"`；`stt/openhive.yaml` 中 `limits.max_sessions=24`、`limits.max_session_seconds=10800`；`2pass.yaml` 中 `backends.funasr.type=funasr-2pass`、`spk_model=cam++`、`max_session_seconds ≥ 10800`；nginx 模板 `/stt/` 的 Origin/auth_request/限流/`/metrics` 不暴露，新增 `location /stt/diarization/`（先于 `/stt/`、**不设 Origin 403**（浏览器同源 GET 不发送 Origin）、auth_request/Bearer/审计、独立 `voice_diarization_conn`/`voice_diarization_req` 限流桶且不套 `limit_conn voice_conn 1`）；`/stt/` 原有单连接限流与 Origin/auth 保护断言保持；README 记录同源 GET 行为与目标机 `nginx -t`/GET 检查；cam++ 相对路径样例；entrypoint 的 token 闸门、`models.sha256` 逐文件校验、cam++ 硬闸门先于 `sys.exit(1)`/`exec` 2pass 启动层。

### 2.3 Shell 语法与 smoke dry

```bash
sh -n deploy/voice/entrypoint.sh            # ENTRYPOINT_SH_N_EXIT=0（无输出）
sh -n deploy/voice/nginx/entrypoint.sh      # NGINX_ENTRYPOINT_SH_N_EXIT=0（无输出）
sh -n deploy/voice/check.sh                 # CHECK_SH_N_EXIT=0（无输出）
timeout 60 bun deploy/voice/smoke.ts --dry   # SMOKE_DRY_EXIT=0
```

`smoke.ts --dry` 实际输出摘要：

```text
[smoke] dry-run（不连网、不读取文件，只打印计划）
  连接数     : 5（上限 10）
  每路时长   : 10s（250 帧 × 40ms）
  分片       : 16000 Hz / PCM16 / 单声道 / 1280 bytes
  429 口径   : 账号数 < 连接数时记「限流（预期）」，否则失败
SMOKE_DRY_EXIT=0
```

### 2.4 文档清理（T021 遗留占位措辞）

将 `tdd-evidence.md` §1 T017 的 GREEN 占位行：

> `B`（4 文件：controller/panel/richtext/workspace? 报告 110 pass）→ `110 pass / 0 fail`

修正为与 T017 报告实际命令一致：

> `B`（`voice031-session-controller` / `voice031-panel` / `voice031-richtext` / `voice-draft-store`）→ `110 pass / 0 fail`；`workspace-entry.test.tsx` → `278 pass / 0 fail`；typecheck 0。

### 2.5 环境盘点（quickstart §4 前置条件）

| 检查项 | 实得结果 |
|---|---|
| Bun | `1.4.4` |
| Python | `Python 3.12.4` |
| Python 包 | `funasr 1.3.1`、`modelscope 1.30.0` 可导入 |
| ffmpeg | 可用（`/c/Windows/system32/ffmpeg`） |
| docker | **不可用**：`command -v docker` 退出 1；`docker compose config` 退出 127 |
| nginx | **不可用**：`command -v nginx` 退出 1；`nginx -t` 退出 127（No such file or directory） |
| 目标机部署输入 | `deploy/voice/models`、`deploy/voice/models.sha256`、`deploy/voice/secrets`、`deploy/voice/nginx/certs` 均**不存在**（目标机生成/部署方提供） |
| cam++ 本机模型缓存 | **存在**：`D:/stt-server/models/models/iic/speech_campplus_sv_zh-cn_16k-common/campplus_cn_common.bin`（28,036,335 bytes）及 `config.yaml`；仅记录缓存存在，未拷入仓库、未与目标机 `models.sha256` 对照（该文件不存在），报告不复制模型哈希 |
| 其余 FunASR 缓存 | 存在 `speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-online`、`speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch`、`speech_fsmn_vad_zh-cn-16k-common-pytorch`、`punc_ct-transformer_cn-en-common-vocab471067-large` 目录（同 `D:/stt-server/models/models/iic/`） |
| 音频样本 | `D:/stt-server/benchmarks/data/http` 仅 60 个 10–20s **英文 LibriSpeech** WAV，`ws` 为 30–60s 英文拼接片段；`D:/stt-server` 下未发现 >5MB 音频文件，无真实 2 小时录音、无真实中文单麦审讯音频 |
| 工作区状态 | `git diff --stat bun.lock` 为空；测试后 `git status --short` 为空（本任务 T023 文档改动另行提交） |

---

## 3. 自动化门禁记录（T021 / T022 引用，未在 T023 重跑）

> 以下 T021/T022 结果来自 `.superpowers/sdd/tasks/task-21-report.md`、`task-22-report.md` 与 `tdd-evidence.md` §3；**未在 T023 重跑**（T023 只重跑了 §2 的 pytest、静态断言、`sh -n`、`smoke --dry`）。

### 3.1 T021 全量门禁（记录）

| 命令（摘要） | 实际输出 | 退出码 |
|---|---|---|
| app solid 测试（proofread-api + voice031-turns + voice031-speaker-cluster） | `44 pass / 0 fail / 317 expect()` | 0 |
| app solid 测试（diarization-api + structure-api + controller + i18n voice） | `104 pass / 0 fail / 959 expect()` | 0 |
| app browser 测试（draft store/controller、mode-store、panel、session controller/view、richtext） | `252 pass / 0 fail / 5038 expect()` | 0 |
| FR 覆盖守卫（031 + 030） | `12 pass / 0 fail`（031 7 + 030 5） | 0 |
| 既有 025/030 回归（session-panel / voice-panel / voice-richtext / voice-fr-coverage） | `244 pass / 0 fail / 1835 expect()` | 0 |
| workspace-entry 回归 | `278 pass / 0 fail / 856 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b`，无报错 | 0 |
| opencode 结构测试（structure / prompt / route） | `96 pass / 0 fail / 546 expect()` | 0 |
| opencode proofread 回归（5 文件） | `49 pass / 0 fail / 163 expect()` | 0 |
| `cd packages/opencode && bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| Python pytest（同 §2.1） | T021 记录 `60 passed in 0.79s`；T023 重跑 `60 passed in 2.54s` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：149 项静态断言` | 0 |
| `sh -n` 两 entrypoint | 无输出 | 0 / 0 |
| `bun run lint`（根） | **`Found 8493 warnings and 1 error.`** | **1（预存）** |

- **FR 覆盖守卫**：`FR-001..FR-030` 30/30 均有直接标题覆盖；变异把 `FR-017` 标题改掉后守卫 `6 pass / 1 fail`（期望空串、实得 `"FR-017"`），还原后 `7 pass / 0 fail`。
- **根 lint 预存错误**：`packages/session-ui/src/v2/components/prompt-input/index.tsx:179:19` 的 `'\200B'` 零前缀八进制转义（`'0'-prefixed octal literals ... deprecated`）；该文件自基线 `3af6cd07d8` 未改动，不属 031 范围，未修、未隐藏。
- **预存缺口（非 031 新增）**：`i18n/parity.test.ts` 中 `ar` locale 缺少 voice key（031 前已有缺口）。

### 3.2 T022 真浏览器 e2e（记录）

```bash
cd packages/app && E2E_BROWSER="C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe" \
  timeout 540 bunx playwright test --project=chromium-voice \
  e2e/voice/voice031-three-modes.spec.ts e2e/voice/document-voice.spec.ts --reporter=line
```

- 实际输出：`Running 36 tests using 2 workers` → **`36 passed (1.4m)`**，退出码 0（**T022 记录，未在 T023 重跑**）。
- **Fix Wave 重跑（2026-12-27）**：同一命令重跑，首次 `34 passed / 2 failed`——暴露段落控制器「后端 formatted 但文本逐字同原文」被新分块逻辑误判 `skipped`（030 文档语音两例）；修正为「全部块 unchanged 才 skipped，任一 formatted 即 done」后重跑 → **`36 passed (1.4m)`**，退出码 0。
- 新 spec（`voice031-three-modes.spec.ts`）13 条单独运行 `13 passed`（两次，约 1.0–1.1m）；3 项变异（只读、diarizationSession query、右栏模式槽）均使对应 e2e 变红并已还原。
- 夹具性质：真实 Chromium + `page.routeWebSocket` 假 STT + `page.route` 假 diarization/structure/paragraph；**不连真实 STT/LLM/外部网络，不传真实音频**。
- 030 `document-voice.spec.ts` 为对齐 031 T012 段落排版做了最小适配（补段落假接口、2 处状态条预期改为「已整理段落」），原有关键断言保留。
- `typecheck:e2e` 退出码 2，仅 4 条既有 `e2e/real-stack/*` 错误（与本次改动无关）；新/改 voice spec 用 oxlint 检查 `68 warnings / 0 errors`（T022 记录；Fix Wave 未改 e2e 文件）。

### 3.3 未在 T023 重跑项说明

- T021 的完整 app/opencode 测试矩阵与两包 typecheck、根 lint：引用 T021 记录，未重复执行（Fix Wave 已按 §3.4 重跑相关矩阵）。
- T022 的 1.4m 真浏览器 e2e：引用 T022 记录（36/36），未在 T023 重跑（Fix Wave 已重跑，见 §3.2）。

### 3.4 最终评审 Fix Wave 实跑矩阵（2026-12-27，提交 07e7b2cf22 后）

> 完整 RED/GREEN/变异证据与输出见 `tdd-evidence.md` §5 与 `.superpowers/sdd/tasks/final-fix-report.md`。所有命令带 `timeout`；均在 worktree 内执行；未运行根 `bun test`；`bun.lock` 未变。

| # | 命令（摘要） | 实际输出 | 退出码 |
|---|---|---|---|
| 1 | `S proofread-api.test.ts voice031-turns.test.ts voice031-speaker-cluster.test.ts` | `47 pass / 0 fail / 336 expect()`；聚类基准 `1500×192 耗时 299ms`、`3000×4 耗时 227ms` | 0 |
| 2 | `S diarization-api.test.ts structure-api.test.ts controller.test.ts i18n/voice.test.ts` | `105 pass / 0 fail / 965 expect()` | 0 |
| 3 | `B voice-draft-store.test.tsx voice-draft-controller.test.tsx voice031-mode-store.test.tsx voice031-panel.test.tsx voice031-session-controller.test.tsx voice031-session-view.test.tsx voice031-richtext.test.tsx` | `262 pass / 0 fail / 8777 expect()` | 0 |
| 4 | `B voice031-fr-coverage.test.ts voice-fr-coverage.test.ts` | `12 pass / 0 fail / 23 expect()`（031 7 + 030 5） | 0 |
| 5 | `B session-panel.test.tsx voice-panel.test.tsx voice-richtext.test.tsx voice-fr-coverage.test.ts`（025/030 回归） | `244 pass / 0 fail / 1835 expect()` | 0 |
| 6 | `B workspace-entry.test.tsx` | `278 pass / 0 fail / 856 expect()` | 0 |
| 7 | `O openhive-voice-structure{,-prompt,-route}.test.ts` | `98 pass / 0 fail / 569 expect()` | 0 |
| 8 | `O openhive-voice-proofread*.test.ts`（5 文件） | `49 pass / 0 fail / 163 expect()` | 0 |
| 9 | `cd packages/app && bun run typecheck` | `$ tsgo -b`，无报错 | 0 |
| 10 | `cd packages/opencode && bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| 11 | `cd deploy/voice/stt/2pass && P`（Python 全量） | `65 passed in 0.82s` | 0 |
| 12 | `bun deploy/voice/assert-assets.ts` | `全部通过：162 项静态断言` | 0 |
| 13 | `sh -n` entrypoint / nginx entrypoint / check.sh | 均无输出 | 0 / 0 / 0 |
| 14 | `B` e2e：`chromium-voice` `voice031-three-modes.spec.ts` + `document-voice.spec.ts` | `36 passed (1.4m)`（修复段落同文状态后重跑） | 0 |
| 15 | 根 `bun run lint` | `Found 8548 warnings and 1 error.`；唯一 error 为预存 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（非 031）；改动 8 个生产文件 scoped lint `61 warnings / 0 errors` | 1（预存） |

- **仍未跑**：目标机真实 nginx `/stt/diarization/` 运行期（`nginx -t`/WS 关闭期间查询不 429/保护矩阵）、真实只读缓存 cam++ 加载、真实 2h 录音 CPU/内存/停止耗时、真实中文审讯样本归属与人工抽查、真实 LLM 质量、目标机 Docker/compose/11 项矩阵/回滚（见 §7.1）。

### 3.5 评审 Review Fix Round 2 实跑矩阵（2026-12-27，C1 + I1）

> 完整 RED/GREEN/变异输出见 `.superpowers/sdd/review-fix-backend-report.md` 与 `tdd-evidence.md` §6。均在 worktree 内执行，带 `timeout`；未运行根 `bun test`；未执行 `bun install`；`git diff --stat bun.lock` 为空。nginx 仅静态验证，运行期仍「未跑（目标机）」。

| # | 命令（摘要） | 实际输出 | 退出码 |
|---|---|---|---|
| 1 | `O openhive-voice-structure{,-prompt,-route}.test.ts` | `108 pass / 0 fail / 656 expect()`（新增 12 条探针/回归用例） | 0 |
| 2 | `O openhive-voice-proofread*.test.ts`（5 文件） | `49 pass / 0 fail / 163 expect()` | 0 |
| 3 | `cd packages/opencode && bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| 4 | `bun deploy/voice/assert-assets.ts` | `全部通过：164 项静态断言` | 0 |
| 5 | `sh -n deploy/voice/entrypoint.sh` / `sh -n deploy/voice/nginx/entrypoint.sh` | 均无输出 | 0 / 0 |

- RED：`assert-assets.ts` → `断言失败：2 项（通过 162 项）`（新断言要求 `/stt/diarization/` 无 Origin 403 门 + README 说明同源 GET）；`O structure/route` → route 探针实得 `status:"ok"`（未拒绝中文时刻/裸没改写），纯函数新导出缺失；均属功能缺失。
- MUTATION（均还原并复跑 GREEN）：① 否定基础动词删「说/拿」→ `83 pass / 4 fail`；② 中文时刻正则去掉「点/时」→ `83 pass / 4 fail`；③ `有+一个` 跳过分支禁用 → `85 pass / 2 fail`；④ `/stt/diarization/` 加回 `if ($voice_origin_ok = 0) return 403` → assert `断言失败：1 项（通过 163 项）`。
- 静态断言改动：删除「`/stt/diarization/` 必设 Origin 403」；新增「不得含 `$voice_origin_ok`/`return 403`」且保留 auth_request/auth_request_set/Bearer/独立限流桶/审计/位于 `/stt/` 之前；新增 README 同源 GET 说明与 `nginx -t`/`/stt/diarization/sessions/` 命令断言；`/stt/` WS 的 Origin 403/auth/限流断言原样保留。
- 文档口径：`spec.md` Clarifications 增「事实校验口径（评审修订）」；`contracts/voice-structure-api.md`、`data-model.md §5.5`、`contracts/stt-diarization.md`、`quickstart.md`、`deploy/voice/README.md` 同步更新。

---

## 4. 真实验收状态

### 4.1 真实 2 小时连续录音（CPU/内存/停止耗时）

- **自动化合成证据（T017，已跑；Fix Wave 升级为真实 5s 段分布）**：
  - 7200s / **1440 段（每段 5s，192 维 embedding）**段级夹具：录音中 1440 次 final 只追加草稿；停止后仅查询一次说话人分离、逐轮 1440 次单轮校对（不整场重跑 ASR）、不调段落/整理、不插入正文；会话数组与序列化体积线性有界；递归扫描无音频/二进制载体。
  - 3001 段（>3000 上限）用真实 `聚类说话人` 验证确定性降级 `too_many_segments`：保留实时文本与段列表，`rawStatus:"failed"` + 提示，`speakers/turns/silences` 为空，不调校对，不 OOM；新增 3000 段上限内可聚类与 1500×192 性能/确定性用例。
  - **长文本与长会话补充**：>1500 字单人口述段落分块（每块 ≤1500，并发 ≤3，逐块只插换行校验后合并）；>400 轮（430 轮）整理按 ≤350 轮/≤50000 字分批并按批次合并/失败回退。
  - T017 命令：`cd packages/app && timeout 420 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-draft-store.test.tsx` → `110 pass / 0 fail`（T017 记录）；Fix Wave 后同范围扩展为 83+40+... 全绿（见 §3.1）；`workspace-entry.test.tsx` → `278 pass / 0 fail`（T021 记录）。
- **真实 2 小时样本 CPU/内存/停止耗时/真实 >3000 段分布：未跑**
  - **原因**：本机无真实 2h 音频（仅有 10–20s/30–60s 英文 LibriSpeech）；无目标机容器/真实 FunASR + cam++ + LLM 运行环境；docker/nginx 不可用。
  - **待执行命令（目标机/具备环境）**：按 `quickstart.md §4.5` 录制或回放 2 小时音频，记录 embedding、ASR、校对、整理耗时与内存峰值、停止后等待时间；确认不整场重跑 ASR、音频不落盘、内存无无界增长。聚类已从 O(n³) 全对扫描优化为精确的每簇最近邻 + 索引堆（与旧实现逐位一致；1500×192 实测约 0.30s，3000×4 约 0.16s），3000 段安全上限保留（2h 按 5s/段约 1440 段，2.5s/段约 2880 段）；真实 2h 若常态超上限仍需评估调参或分段策略。
  - **不以合成夹具冒充真实 2h 验收。**

### 4.2 真实单麦审讯样本验收

- **自动化夹具/e2e 证据（已跑）**：T006/T013–T020 单测/组件/集成替身覆盖 3 人聚类、角色映射、双层、确认归并、沉默、事实校验、fallback、来源跳转、说话人合并/拆分/低置信；T022 e2e 用假 STT/diarization/structure 覆盖三模式完整链路（36/36）。
- **真实单麦审讯样本验收：未跑**
  - 未跑项：真实中文 2–3 人轮流发言样本的说话人归属准确率/混淆记录；交叉/重叠发言失败矩阵；审讯整理稿「关键数字/专名/否定/存疑 `〔?原词〕` 保留、确认说明保留、口癖精简」人工抽查；真实 `/record` fallback 提示与来源跳转核对。
  - **原因**：环境中无真实中文审讯音频样本，无真实部署栈（本机无 docker/nginx，deploy 运行输入不存在）；只有单测/假夹具结果，按 TDD-009 不写成真实音频已验证。
  - **待执行命令（目标机/具备环境）**：按 `quickstart.md §4.1–§4.4`，启动 2pass STT 后用 2–3 人中文样本核对说话人归属并记录准确率/混淆；用审讯样本人工抽查整理稿关键事实、fallback 与来源定位；用注入校验失败样本确认拒绝与提示。

### 4.3 真实模型 / 离线 spike 复核

- **未跑**：未在本机加载真实 cam++/FunASR/LLM，也未执行 `quickstart.md §5` 可选 spike 脚本；没有把真实 2h 或真实音频归属写成已覆盖。
- **环境存在性（仅记录）**：本机 `funasr 1.3.1`、`modelscope 1.30.0` 可导入；cam++ 缓存文件存在（约 28MB）及上述 4 个 FunASR 模型缓存目录存在；但这不等于目标机离线/只读容器内可加载。
- **T004/T005（Fix Wave 已改为本地目录优先；目标机运行期仍未验证）**：`stt_2pass.load_speaker_model` 现先经 `resolve_speaker_model_source` 解析本地目录：`OPENHIVE_SPK_MODEL_DIR` → `<MODELSCOPE_CACHE>/models/iic/speech_campplus_sv_zh-cn_16k-common`（亦支持 `<cache>/iic/...` 与直接传入本地路径），找到目录时把该路径交给 `AutoModel(model=<dir>, device="cpu", disable_update=True)`，避免离线只读缓存下的 hub 解析/缓存写入；本地目录不存在才回退型号名 `cam++`。Python 单测（假 `AutoModel`/临时目录，不加载真实模型）覆盖本地优先、显式覆盖、回退名、路径直传与加载失败 fail-open（`65 passed`）。**目标机仍需实测**离线只读缓存下真实 cam++ 加载成功与日志 `two_pass.spk_model_ready`；`assert-assets.ts` 的 162 项只证明静态配置/挂载/入口文本，不覆盖运行期加载。入口硬闸门仍要求 `/app/models.sha256` 含 cam++ 校验项且哈希匹配，否则拒绝启动（启动前校验失败，不是运行时 fail-open）。

---

## 5. 目标机部署 / 容器 / 回滚缺口

### 5.1 目标机部署（未跑）

- **未跑项**：`docker compose config` / 起容器、容器内 2pass 启动层 + cam++ 模型加载、`models.sha256` 真实哈希校验、`deploy/voice/check.sh` 11 项状态码矩阵、`smoke.ts` 真实 5–10 路、`/stt/diarization/sessions/{id}` 经 nginx 前门查询、回滚演练。
- **原因**：本机 Windows 无 docker/nginx；`deploy/voice/models`、`models.sha256`、`secrets/`、`nginx/certs/` 均未生成；没有目标机业务栈与试点账号。
- **本机已完成的可跑项**：`assert-assets.ts` 149 项静态断言通过（Fix Wave 后 162 项）；两个 entrypoint 与 `check.sh` 的 `sh -n` 通过；`smoke.ts --dry` 通过；Python pytest 60 项通过（Fix Wave 后 65 项）。
- **目标机后续命令**：

```bash
cd <仓库根>
bun deploy/voice/assert-assets.ts
sh -n deploy/voice/entrypoint.sh
sh -n deploy/voice/nginx/entrypoint.sh
sh -n deploy/voice/check.sh
# 部署后（按 README §3 设置 BASE_URL/COOKIE_FILE/TOKEN_FILE/STT_HOST/STT_PORT/KERNEL_URL 等）
bash deploy/voice/check.sh
# 真实 5–10 路冒烟（多账号）
BASE_URL=... COOKIE_FILE=... N=5 SECONDS=10 bun deploy/voice/smoke.ts
```

### 5.2 回滚证据 / 命令引用（未执行演练）

口径来源：`deploy/voice/README.md` §6、§7.2；权威见 `docs/superpowers/specs/025-voice-transcription/contracts/deployment-config.md §7`。

| 级别 | 操作 | 期望 | 本次状态 |
|---|---|---|---|
| 一级（入口） | 内核 `OPENHIVE_VOICE_ENABLED=0` + 重启内核 + 刷新 | 语音按钮消失，其他功能零影响 | **未跑**（目标机/真栈） |
| 二级（服务） | `docker compose stop stt-server nginx` | 语音不可用；主业务（不经 nginx 时）正常 | **未跑**（本机无 docker） |
| 三级（应急） | 把流量切回应急直连 openhive 端口 | 语音消失；主业务恢复原路径（上线前保留） | **未跑**（目标机） |

> 本报告只记录回滚程序与引用，**不声称回滚演练已执行**。

### 5.3 quickstart §4–§6 人工清单勾选

| # | quickstart 项 | 状态 | 证据 / 说明 |
|---|---|---|---|
| §4.1 | 启动自定义 2pass STT，`/healthz`/WS，单人口述不传 `diarizationSession` 行为不变且 cam++ 未懒加载 | **未跑** | 需目标机/真实服务；本机静态配置断言 162 项通过，单测覆盖无会话不提取与本地模型目录解析 |
| §4.2 | 多模式 WS 带 `diarizationSession`；GET 返回段/embedding；404/失败 UI 降级 | **自动化已跑 / 真栈未跑** | T022 e2e 假 STT/假 diarization（36/36）覆盖；真实 2pass/cam++/nginx 路径未跑 |
| §4.3 | 2–3 人中文样本说话人归属准确率/混淆 | **未跑** | 无真实中文审讯音频；命令见 quickstart §4.3 |
| §4.4 | 审讯手动映射→整理稿人工核对（确认/口癖/关键事实/fallback/来源） | **未跑（真实 LLM/人工）** | 假夹具/假 LLM 自动化覆盖；人工抽查未跑 |
| §4.5 | 2 小时连续录音 CPU/内存/停止耗时 | **合成自动化已跑 / 真实 2h 未跑** | T017 7200s/1440×5s（Fix Wave 升级）+ 3001 段降级 + 段落分块/整理分批；真实 2h 目标机/真实音频未跑 |
| §4.6 | 目标机部署静态断言、`check.sh` 11 项、回滚、cam++ 哈希 | **静态通过 / 运行期未跑** | 162 项 + `sh -n` 通过；容器/nginx（含 `/stt/diarization/` 运行期）/矩阵/回滚/真实哈希校验未跑（目标机） |
| §5 | 真实模型/离线 spike（可选） | **未跑** | 仅记录本机缓存存在；未加载真实模型、未写真实归属 |
| §6 | 未跑/缺口登记 | **已完成** | 本报告 §6 及 `tdd-evidence.md` §4 |

---

## 6. SC-001..SC-012 证据映射

> 口径：自动化证据来自 T021/T022 已运行记录与 T023 静态实测；「未跑」项不代表通过。**不得将本报告解读为 100% 真实世界验证完成。**

| SC | 自动化证据（已跑） | 真实/人工状态 |
|---|---|---|
| SC-001 模式选择范围 100% | T011/T014/T018/T019/T020 组件/集成测试 + T022 e2e 场景 1/13（右栏 0、预览/非目标 0、默认单人口述）通过 | 真栈人工 UI 未跑（自动化覆盖完整） |
| SC-002 单人口述无分离/只插换行/失败保留/030 回归 0 | T012/T013/T018 等单测 + T022 场景 2–4 + 030 e2e 回归（36/36，均假 STT/LLM）通过 | 真实 LLM `/paragraph` 质量未跑 |
| SC-003 双人 ≥95% 归属/默认原文/可选整理/失败保留 | T006/T019/T020 夹具 + T022 场景 5–6 通过；自动化夹具路径验证，**未形成真实样本 ≥95% 统计** | **真实单麦样本准确率未跑**；真实 2 人中文样本未测 |
| SC-004 审讯 ≥95% 归属/映射/双层/确认/沉默/来源 | T006/T013–T016/T019 单测 + T022 场景 7–8 通过；夹具路径通过，**未形成真实样本 ≥95% 统计** | **真实 3 人审讯准确率/重叠失败矩阵未跑** |
| SC-005 关键事实保真/失败回退 | T009 事实校验单测（数字/时间/否定/确定性双向/来源/fallback）+ T015/T016/T020 组件 + T022 fallback 场景通过；Review Fix 后确定性校验覆盖裸 `没/没有/未/未曾`+常见动作动词（说/拿…）、中文时刻（下午三点/上午十时十分）与相对日期词（今天/昨天/次日…）、`有+一个`↔`有人` 存在量词；**任意人名、地名、单位名仅在配置进专名词表（`OPENHIVE_VOICE_GLOSSARY` 或请求 glossary）时才受程序确定性保护；离线不做自由文本中文 NER，也不做新事实语义推断**，未进词表的自由文本专名/新事实由 LLM 提示词 + 人工抽查兜底 | 真实 LLM 质量与人工抽查未跑；任意专名 NER/语义新事实不做（设计边界，见 G-11）；确定性校验边角 minor 见缺口表 |
| SC-006 降级无伪造 | T017 降级矩阵 + T022 分离 404/500 场景 11–12 通过（假模型） | 真实 cam++/ASR/LLM 故障目标机未跑 |
| SC-007 隐私边界（无落盘/存储/上传/声纹） | T017 假 IndexedDB/localStorage 探针 + T022 真实浏览器探针（假 STT，零写入/无音频 HTTP 上传）通过 | 真栈全链路零落盘/零上传未跑（目标机） |
| SC-008 长时 2h/有界/不重跑/不阻塞 | T017 7200s/**1440×5s** 夹具 + 3001 段降级 + >1500 字段落分块 + >400 轮整理分批 + T022 只读/录音流程通过 | **真实 2h CPU/内存未跑**；真实 >3000 段分布未评估 |
| SC-009 录音中只读/单人口述可编辑 | T011/T017 组件 + T022 场景 9/10 通过 | 真实麦克风/真栈交互未跑（自动化覆盖） |
| SC-010 目标模板约束/不增事实/无跨会话反馈沉淀 | T008/T009 提示词/路由测试 + T014/T015/T016/T019/T020 组件 + T022 模板断言通过 | 真实 LLM 遵循度未跑 |
| SC-011 TDD 证据完整/缺口如实 | 覆盖守卫 30/30（7 pass）+ `tdd-evidence.md` + 本报告缺口表；T017 占位措辞已修正 | 真实音频/CPU/人工验收缺口已登记（本报告 §4/§7） |
| SC-012 范围守卫/025/030 回归 0 | T018 隔离用例、T021 回归（244 + 262 等）、T022 右栏/030 e2e（36/36）通过 | 真栈 025/030 运行期回归未跑 |

---

## 7. 缺口表与继承的延后项

### 7.1 未跑 / 未验证项（TDD-009 登记）

| ID | 项 | 状态 | 原因 | 下一步 / 命令 | 责任 |
|---|---|---|---|---|---|
| G-01 | 真实 2 小时连续录音 CPU/内存/停止后耗时/真实段数分布 | **未跑** | 无真实 2h 音频；无目标机容器/真实模型；合成夹具已升级为 1440×5s，单测/假模型不冒充真实 2h | 目标机按 `quickstart.md §4.5` 执行并记录耗时/RSS/段数 | 部署方 / 目标机 |
| G-02 | 真实单麦中文审讯样本说话人归属准确率/混淆、重叠发言失败矩阵 | **未跑** | 无真实中文审讯音频 | 目标机按 `quickstart.md §4.3` 执行，记录准确率与失败样本 | 部署方 / 业务验收 |
| G-03 | 审讯整理稿关键事实/人工抽查（确认说明、口癖、数字/专名/否定/`〔?原词〕`、来源定位）；人工金标准（gold）核对 | **未跑** | 真实 LLM 与真实音频未运行；自由文本专名需配置 glossary 才受确定性保护（G-11） | 目标机按 `quickstart.md §4.4` 人工抽查（请求带专名词表）；注入失败样本确认 fallback，记录金标准核对结果 | 业务验收 / 部署方 |
| G-04 | 真实 FunASR / cam++ / LLM 加载与离线可用性；真实模型（gold/real models）评测 | **未跑** | 本机有缓存但未真实加载；不修改 `/d/stt-server`；无目标容器 | 目标机离线容器启动后验证日志 `two_pass.spk_model_ready`、段 embedding 与 `/healthz`；另行记录真实模型评测 | 部署方 / 目标机 |
| G-05 | 目标机 Docker/nginx/compose 启动、`check.sh` 11 项矩阵、`smoke.ts` 5–10 路、回滚演练、cam++ 哈希校验 | **未跑** | 本机无 docker/nginx；`deploy/voice/{models,models.sha256,secrets,nginx/certs}` 不存在 | 目标机执行 §5.1 命令与 README §2–§7，生成真实 `models.sha256` 后校验 | 部署方 / 目标机 |
| G-06 | `/stt/diarization/sessions/{id}` 经 nginx 前门（独立 `/stt/diarization/` location 与限流桶、不设 Origin 403）查询及超限/404 真栈行为 | **未跑（运行期）** | 无 nginx/docker；仅假 STT e2e、单测与 164 项静态断言覆盖；`nginx -t`/真实 429 矩阵未验证；浏览器同源 GET 不发送 Origin（静态已改，运行期待验） | 目标机按 `quickstart.md §4.2` 与 `deploy/voice/README.md` 验证 `nginx -t`、**无 Origin 的同源 GET 返回 200/404（不是 403）**、无 Cookie 401、WS 关闭期间并发查询不 429、auth_request/Bearer 保护 | 部署方 / 目标机 |
| G-07 | T004/T005：离线只读 `MODELSCOPE_CACHE` + cam++ 加载 | **代码已修复（本地目录优先）；目标机运行期未验证** | `load_speaker_model` 解析 `OPENHIVE_SPK_MODEL_DIR`/`MODELSCOPE_CACHE/models/iic/speech_campplus_sv_zh-cn_16k-common` 再回退名称；Python 单测假加载器通过；真实只读缓存运行期未跑 | 目标机只读离线缓存实测日志 `two_pass.spk_model_ready` 与段 embedding | 开发者 / 部署方 |
| G-08 | 真实浏览器零写入/无音频上传的真栈（real-stack）版本 | **未跑** | T022 为假 STT/假路由 e2e；真栈未跑 | 目标机真栈跑真浏览器验收，配合网络/存储探针 | 部署方 / QA |
| G-09 | 根 `bun run lint` 全绿 | **未通过（预存）** | 唯一 error 在 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'\200B'` 八进制转义），自基线未改，非 031 范围；另有 8493 warnings | 另立任务修上游/session-ui；本次未修、未隐藏 | 上游/后续任务 |
| G-10 | `typecheck:e2e` 全绿 | **未通过（预存）** | 4 条既有 `e2e/real-stack/*` 错误（`sidebar-project-switch-real.spec.ts:195/232`、`slash-probe-real.spec.ts:129`、`stack.ts:125`），与 031 voice spec 无关 | 后续清理 real-stack e2e 类型；本次 voice spec 无 TS 错误 | 后续任务 |
| G-11 | 任意自由文本人名/地名/单位名 NER 与新事实语义推断（未配置 glossary 的部分） | **不做（设计边界，按评审修订口径）** | 离线环境无法确定性实现任意中文 NER；按评审与 spec 明确：仅专名词表（请求 `glossary` + `OPENHIVE_VOICE_GLOSSARY`）内词项受程序校验，其余由 LLM 提示词约束 + 人工抽查兜底；不冒充 100% 任意专名识别 | 需要更强保护时把业务专名加入 `OPENHIVE_VOICE_GLOSSARY` 或请求 glossary；目标机人工抽查记录漏检案例 | 产品 / 部署方 |

### 7.2 已知 deferred / minor/ruling（继承自 `progress.md`、`tdd-evidence.md`）

| ID | 项 | 状态 / 影响 | 后续建议 |
|---|---|---|---|
| D-01 | **T015 Important（评审 I3 已修复）**：`status:"failed"` 且含 fallback 块时只显示通用失败并保留原始层，不渲染各块被拒原因 | 已修复：控制器保留 `record` fallback 块并置 `recordStatus:"failed"`；视图默认原始层+失败提示，可切换整理层查看逐块 `reasons`/来源；插入整理稿仍禁用（见 `.superpowers/sdd/review-fix-frontend2-report.md`） | 已修复；真栈真实模型失败样本的人工抽查仍归 G-03 目标机验收 |
| D-02 | **T017 Important（Fix Wave 已修复）**：录音中 `clear()` 归位 store mode 且停止后不进入流水线；分屏外部改模式竞态 | 已统一规则：录音/定稿中 `clear()` 清草稿/派生但保留录音模式、只读与会话 ID；`setMode` 在共享协调器被占用时拒绝；停止按开始模式恢复 store mode 并进入流水线（测试见 §3.1） | 已修复；目标机真栈交互仍归 G-05/G-10 验收 |
| D-03 | **T006 性能风险（Fix Wave 已修复）**：3000 有效段上限 + 旧平均连接聚类 O(n³) 扫描 | 已改为每簇最近邻 + 索引堆的精确平均连接（与旧实现逐位一致），1500×192 实测 ~0.30s、3000×4 ~0.16s；保留 3000 段安全上限（矩阵约 36MB；2h 按 5s/段约 1440 段）并保持 `too_many_segments` 降级 | 已修复；真实 2h 段数分布仍由 G-01 目标机评估 |
| D-04 | **T020 minor**：对话整理失败/过期时「整理对话」与「重新整理」两个入口同时可见 | 不丢数据、不阻塞操作，UI 稍冗余 | 后续去重入口并补用例 |
| D-05 | **T021 minor**：tdd-evidence T017 GREEN 占位措辞 | **已在 T023 修正**（见 §2.4）；其余 minor：覆盖守卫与 030 解析器约 280 行重复、守卫仅扫描 `voice031-*` | 后续可抽取共享解析；本次未重构 |
| D-06 | **T002 minor（预存）**：`i18n/parity.test.ts` 的 `ar` 缺少既有 voice key（031 前已有缺口） | 与 031 无关的既有 i18n 缺口 | 另立 i18n 补全任务 |
| D-07 | **T014/T015/T016/T019/T020 minor**：部分中文回退文案未全部 i18n（英文 locale 可能直显中文）；自定义映射可能从标签推断角色、映射草稿在改名时重置；3 人审讯等 fixture 复用/个别断言间接；失败/过期双按钮等 | 已记录、非门禁失败；不影响核心三模式链路与降级保原文 | 后续逐项整理 i18n/失败态文案与映射草稿行为 |
| D-08 | **T003/T004/T005 minor**：会话归属仅依赖 nginx 鉴权、embedding 校验上限、TTL 滑窗等；`max_sessions: 24` 只在 compose/openhive.yaml 设置而 2pass 配置未加；时间轴停顿缺口基于 wall-clock `ingest_ts` 近似；T005 静态断言未覆盖运行期 | 不影响当前单元/静态门禁；目标机需留意 | G-05/G-07 目标机验证；后续按需加固 |
| D-09 | **T007/T009/T010/T011/T012/T013/T018/T019/T022 minor**：客户端重复样板/严格校验；数字与否定边角（如 4 位范围、中文数字误匹配）；模式提示文案/旧草稿派生状态细节；T012 未传 glossary（后端合并环境词表）；T013/Dump 中文短原因；T018 部分守卫间接；T019 个别控制器断言范围；T022 dictation e2e 部分断言间接 | 已记录于 `progress.md`、`tdd-evidence.md` §2；不影响门禁 | 进入后续维护清单，按优先级处理 |
| D-10 | **单人口述/右栏/030 既有能力**：既有 025/030 单测与 e2e 已回归通过（假 STT/LLM）；真实 025/030 运行期回归未跑 | 自动化无回归；真栈待目标机 | 目标机按 025 quickstart 一并回归 |

> 说明：`progress.md` 中其余逐任务 minor 项仍作为继承待办保留；本报告不将它们遗漏为「已解决」。本次除 §2.4 的占位措辞外未改任何 deferred 行为。

---

## 8. 验收结论

- **可运行项**：本机 Python pytest `65 passed`（Fix Wave 后）、部署静态断言 `162/162`（Fix Wave 后）、`sh -n` 3 脚本、`smoke --dry` 全部通过；Fix Wave 重跑 app/opencode 受影响测试矩阵、两包 typecheck、025/030 回归、真浏览器假夹具 e2e `36/36` 均通过（详见 §3.4）。无新增运行失败（根 `bun run lint` 仍为预存 1 error，见 §3.4）。
- **Review Fix Round 2 可运行项**：opencode 结构三文件 `108 pass / 0 fail / 656 expect()`、proofread 五文件 `49 pass / 0 fail / 163 expect()`、`packages/opencode` typecheck 0、`assert-assets.ts` `164/164`、`sh -n` 两 entrypoint 0；4 项变异均红并已还原（详见 §3.5）。nginx 运行期（`nginx -t` / 同源 GET 不 403 / 限流矩阵）仍「未跑（目标机）」（G-06）。
- **不声称通过项**：真实 2 小时连续录音 CPU/内存、真实单麦审讯样本归属/重叠/关键事实人工抽查、真实模型/离线 cam++ 加载、目标机 Docker/nginx/compose/11 项矩阵/5–10 路冒烟/回滚演练、真实 LLM 质量与真实栈隐私回归均**未跑**，已逐项登记在 §4–§7。
- **交付口径**：自动化验收（假 STT/假 diarization/假 LLM + 合成夹具 + 真浏览器假后端）已齐；真实世界验收需在目标机按本报告 §4、§5、§7 与 `quickstart.md §4–§6` 补跑后再判定上线绿。
- **T023 验收清单**：

  | 项 | 结果 |
  |---|---|
  | Python pytest 实跑并记录 | [x] `60 passed`（T023）/ Fix Wave `65 passed`，退出 0 |
  | 部署静态断言实跑并记录 | [x] `149 项`（T023）/ Fix Wave `162 项`，退出 0 |
  | `sh -n` entrypoint/nginx/check 实跑记录 | [x] 均退出 0 |
  | `smoke.ts --dry` 实跑记录 | [x] 退出 0 |
  | 环境盘点（docker/nginx/模型缓存/音频样本） | [x] 已记录（docker/nginx 缺失、cam++ 缓存存在、无 2h/中文审讯样本） |
  | 合成 7200s/1440×5s 段与 3001 段降级证据引用 | [x] 已引用 T017（Fix Wave 升级） |
  | 真实 2h / 真实审讯样本 / 目标机部署缺口登记 | [x] 已登记 §4、§5、§7 |
  | SC-001..SC-012 映射，不宣称全真实验证 | [x] §6 |
  | 回滚程序引用（未执行演练） | [x] §5.2 |
  | 继承 deferred/minor 项登记 | [x] §7.2 |
  | 不修改生产代码 | [x] 本任务仅文档/报告 |
