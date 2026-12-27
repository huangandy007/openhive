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
- **未改变生产代码**；`bun.lock` 未变；未运行 `bun install`；未运行根目录 `bun test`；未推送。

### 1.2 改动文件（T023）

- 新增 `docs/superpowers/specs/031-voice-speaker-segmentation/run-report.md`（本文件）
- 修改 `docs/superpowers/specs/031-voice-speaker-segmentation/tasks.md`（仅勾选 T023）
- 修改 `docs/superpowers/specs/031-voice-speaker-segmentation/tdd-evidence.md`（仅修正 T017 GREEN 占位措辞，见 §2.4）

### 1.3 自动化门禁摘要

- **T021（本报告引用其记录）**：FR 覆盖守卫 30/30（守卫测试 `7 pass / 0 fail`）；前端单元/组件/控制器/回归、`packages/opencode` 结构/proofread 测试、两包 typecheck、Python pytest、部署静态断言与 `sh -n` 均退出码 0；根 `bun run lint` 仍有 1 个**预存**错误（见 §3.3）。
- **T022（本报告引用其记录）**：真 Chromium e2e（假 STT/diarization/structure）`36 passed (1.4m)`，退出码 0；3 项针对性变异均红并已还原；新增/适配 e2e 文件无 TS 错误。
- **T023（本次实跑）**：Python pytest `60 passed`（退出 0）；`assert-assets.ts` `全部通过：149 项静态断言`（退出 0）；`sh -n` 三脚本均 0；`smoke.ts --dry` 退出 0。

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
全部通过：149 项静态断言
运行期项（docker compose config / 起容器 / 11 项状态码矩阵）本机无 docker/nginx，未跑。
ASSERT_ASSETS_EXIT=0
（PASS 行 149，FAIL 行 0）
```

静态断言覆盖（本机实跑通过）：compose 中 stt-server 无 `ports:`、2pass 只读挂载、`MODELSCOPE_CACHE=/app/models`、`STT__LIMITS__MAX_SESSION_SECONDS="10800"`；`stt/openhive.yaml` 中 `limits.max_sessions=24`、`limits.max_session_seconds=10800`；`2pass.yaml` 中 `backends.funasr.type=funasr-2pass`、`spk_model=cam++`、`max_session_seconds ≥ 10800`；nginx 模板 Origin/auth_request/限流/`/metrics` 不暴露；cam++ 相对路径样例；entrypoint 的 token 闸门、`models.sha256` 逐文件校验、cam++ 硬闸门先于 `sys.exit(1)`/`exec` 2pass 启动层。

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
- 新 spec（`voice031-three-modes.spec.ts`）13 条单独运行 `13 passed`（两次，约 1.0–1.1m）；3 项变异（只读、diarizationSession query、右栏模式槽）均使对应 e2e 变红并已还原。
- 夹具性质：真实 Chromium + `page.routeWebSocket` 假 STT + `page.route` 假 diarization/structure/paragraph；**不连真实 STT/LLM/外部网络，不传真实音频**。
- 030 `document-voice.spec.ts` 为对齐 031 T012 段落排版做了最小适配（补段落假接口、2 处状态条预期改为「已整理段落」），原有关键断言保留。
- `typecheck:e2e` 退出码 2，仅 4 条既有 `e2e/real-stack/*` 错误（与本次改动无关）；新/改 voice spec 用 oxlint 检查 `68 warnings / 0 errors`。

### 3.3 未在 T023 重跑项说明

- T021 的完整 app/opencode 测试矩阵与两包 typecheck、根 lint：引用 T021 记录，未重复执行。
- T022 的 1.4m 真浏览器 e2e：引用 T022 记录（36/36），未在 T023 重跑。

---

## 4. 真实验收状态

### 4.1 真实 2 小时连续录音（CPU/内存/停止耗时）

- **自动化合成证据（T017，已跑）**：
  - 7200s / 240 段（每段 30s，192 维 embedding）段级夹具：录音中 240 次 final 只追加草稿；停止后仅查询一次说话人分离、逐轮 240 次单轮校对（不整场重跑 ASR）、不调段落/整理、不插入正文；会话数组与序列化体积线性有界；递归扫描无音频/二进制载体。
  - 3001 段（>3000 上限）用真实 `聚类说话人` 验证确定性降级 `too_many_segments`：保留实时文本与段列表，`rawStatus:"failed"` + 提示，`speakers/turns/silences` 为空，不调校对，不 OOM。
  - T017 命令：`cd packages/app && timeout 420 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-draft-store.test.tsx` → `110 pass / 0 fail`；`workspace-entry.test.tsx` → `278 pass / 0 fail`。
- **真实 2 小时样本 CPU/内存/停止耗时/真实 >3000 段分布：未跑**
  - **原因**：本机无真实 2h 音频（仅有 10–20s/30–60s 英文 LibriSpeech）；无目标机容器/真实 FunASR + cam++ + LLM 运行环境；docker/nginx 不可用。
  - **待执行命令（目标机/具备环境）**：按 `quickstart.md §4.5` 录制或回放 2 小时音频，记录 embedding、ASR、校对、整理耗时与内存峰值、停止后等待时间；确认不整场重跑 ASR、音频不落盘、内存无无界增长。注意 T006 已知风险：聚类 O(n³)/O(n²) 内存、3000 段上限（合成外推 2000/3000 段约 2.8s/9.5s），真实 2h 若常态超上限需评估调参或分段策略。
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
- **T004/T005 遗留风险（重要）**：`stt_2pass.py` 的 `load_speaker_model` 调用 `AutoModel(model="cam++", device="cpu", disable_update=True)`，依赖 `MODELSCOPE_CACHE` 解析模型；在**离线只读**的 `MODELSCOPE_CACHE` 下，ModelScope/FunASR 仍可能尝试联网解析或写入缓存元数据。`assert-assets.ts` 的 149 项只证明静态配置/挂载/入口文本，不覆盖运行期加载。目标机必须实测 cam++ 在离线只读缓存下确实加载成功；若失败，需改为显式本地路径加载，或在部署文档中明确要求可写/在线缓存（并评估内网离线约束）。同时入口硬闸门要求 `/app/models.sha256` 含 cam++ 校验项且哈希匹配，否则拒绝启动（这是启动前校验失败，不是运行时 fail-open）。

---

## 5. 目标机部署 / 容器 / 回滚缺口

### 5.1 目标机部署（未跑）

- **未跑项**：`docker compose config` / 起容器、容器内 2pass 启动层 + cam++ 模型加载、`models.sha256` 真实哈希校验、`deploy/voice/check.sh` 11 项状态码矩阵、`smoke.ts` 真实 5–10 路、`/stt/diarization/sessions/{id}` 经 nginx 前门查询、回滚演练。
- **原因**：本机 Windows 无 docker/nginx；`deploy/voice/models`、`models.sha256`、`secrets/`、`nginx/certs/` 均未生成；没有目标机业务栈与试点账号。
- **本机已完成的可跑项**：`assert-assets.ts` 149 项静态断言通过；两个 entrypoint 与 `check.sh` 的 `sh -n` 通过；`smoke.ts --dry` 通过；Python pytest 60 项通过。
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
| §4.1 | 启动自定义 2pass STT，`/healthz`/WS，单人口述不传 `diarizationSession` 行为不变且 cam++ 未懒加载 | **未跑** | 需目标机/真实服务；本机静态配置断言 149 项通过，单测覆盖无会话不提取 |
| §4.2 | 多模式 WS 带 `diarizationSession`；GET 返回段/embedding；404/失败 UI 降级 | **自动化已跑 / 真栈未跑** | T022 e2e 假 STT/假 diarization（36/36）覆盖；真实 2pass/cam++/nginx 路径未跑 |
| §4.3 | 2–3 人中文样本说话人归属准确率/混淆 | **未跑** | 无真实中文审讯音频；命令见 quickstart §4.3 |
| §4.4 | 审讯手动映射→整理稿人工核对（确认/口癖/关键事实/fallback/来源） | **未跑（真实 LLM/人工）** | 假夹具/假 LLM 自动化覆盖；人工抽查未跑 |
| §4.5 | 2 小时连续录音 CPU/内存/停止耗时 | **合成自动化已跑 / 真实 2h 未跑** | T017 7200s/240 段 + 3001 段降级；真实 2h 目标机/真实音频未跑 |
| §4.6 | 目标机部署静态断言、`check.sh` 11 项、回滚、cam++ 哈希 | **静态通过 / 运行期未跑** | 149 项 + `sh -n` 通过；容器/nginx/矩阵/回滚/真实哈希校验未跑（目标机） |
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
| SC-005 关键事实保真/失败回退 | T009 事实校验单测（数字/否定/来源/fallback）+ T015/T016/T020 组件 + T022 fallback 场景通过 | 真实 LLM 质量与人工抽查未跑；确定性校验边角 minor 见缺口表 |
| SC-006 降级无伪造 | T017 降级矩阵 + T022 分离 404/500 场景 11–12 通过（假模型） | 真实 cam++/ASR/LLM 故障目标机未跑 |
| SC-007 隐私边界（无落盘/存储/上传/声纹） | T017 假 IndexedDB/localStorage 探针 + T022 真实浏览器探针（假 STT，零写入/无音频 HTTP 上传）通过 | 真栈全链路零落盘/零上传未跑（目标机） |
| SC-008 长时 2h/有界/不重跑/不阻塞 | T017 7200s/240 段夹具 + 3001 段降级 + T022 只读/录音流程通过 | **真实 2h CPU/内存未跑**；真实 >3000 段分布未评估 |
| SC-009 录音中只读/单人口述可编辑 | T011/T017 组件 + T022 场景 9/10 通过 | 真实麦克风/真栈交互未跑（自动化覆盖） |
| SC-010 目标模板约束/不增事实/无跨会话反馈沉淀 | T008/T009 提示词/路由测试 + T014/T015/T016/T019/T020 组件 + T022 模板断言通过 | 真实 LLM 遵循度未跑 |
| SC-011 TDD 证据完整/缺口如实 | 覆盖守卫 30/30（7 pass）+ `tdd-evidence.md` + 本报告缺口表；T017 占位措辞已修正 | 真实音频/CPU/人工验收缺口已登记（本报告 §4/§7） |
| SC-012 范围守卫/025/030 回归 0 | T018 隔离用例、T021 回归（244 + 262 等）、T022 右栏/030 e2e（36/36）通过 | 真栈 025/030 运行期回归未跑 |

---

## 7. 缺口表与继承的延后项

### 7.1 未跑 / 未验证项（TDD-009 登记）

| ID | 项 | 状态 | 原因 | 下一步 / 命令 | 责任 |
|---|---|---|---|---|---|
| G-01 | 真实 2 小时连续录音 CPU/内存/停止后耗时/真实段数分布 | **未跑** | 无真实 2h 音频；无目标机容器/真实模型 | 目标机按 `quickstart.md §4.5` 执行并记录耗时/RSS/段数 | 部署方 / 目标机 |
| G-02 | 真实单麦中文审讯样本说话人归属准确率/混淆、重叠发言失败矩阵 | **未跑** | 无真实中文审讯音频 | 目标机按 `quickstart.md §4.3` 执行，记录准确率与失败样本 | 部署方 / 业务验收 |
| G-03 | 审讯整理稿关键事实/人工抽查（确认说明、口癖、数字/专名/否定/`〔?原词〕`、来源定位）；人工金标准（gold）核对 | **未跑** | 真实 LLM 与真实音频未运行 | 目标机按 `quickstart.md §4.4` 人工抽查；注入失败样本确认 fallback，记录金标准核对结果 | 业务验收 / 部署方 |
| G-04 | 真实 FunASR / cam++ / LLM 加载与离线可用性；真实模型（gold/real models）评测 | **未跑** | 本机有缓存但未真实加载；不修改 `/d/stt-server`；无目标容器 | 目标机离线容器启动后验证日志 `two_pass.spk_model_ready`、段 embedding 与 `/healthz`；另行记录真实模型评测 | 部署方 / 目标机 |
| G-05 | 目标机 Docker/nginx/compose 启动、`check.sh` 11 项矩阵、`smoke.ts` 5–10 路、回滚演练、cam++ 哈希校验 | **未跑** | 本机无 docker/nginx；`deploy/voice/{models,models.sha256,secrets,nginx/certs}` 不存在 | 目标机执行 §5.1 命令与 README §2–§7，生成真实 `models.sha256` 后校验 | 部署方 / 目标机 |
| G-06 | `/stt/diarization/sessions/{id}` 经 nginx 前门查询与超限/404 真栈行为 | **未跑** | 无 nginx/docker；仅假 STT e2e 与单测覆盖 | 目标机按 `quickstart.md §4.2` 验证 | 部署方 / 目标机 |
| G-07 | T004/T005：离线只读 `MODELSCOPE_CACHE` + `AutoModel(model="cam++")` 可能尝试网络/写缓存 | **未验证（风险）** | 静态断言不覆盖运行期；本机缓存为可写目录 | 目标机只读离线缓存实测；失败则改显式本地路径加载或明确可写/在线缓存要求并评估内网合规 | 开发者 / 部署方 |
| G-08 | 真实浏览器零写入/无音频上传的真栈（real-stack）版本 | **未跑** | T022 为假 STT/假路由 e2e；真栈未跑 | 目标机真栈跑真浏览器验收，配合网络/存储探针 | 部署方 / QA |
| G-09 | 根 `bun run lint` 全绿 | **未通过（预存）** | 唯一 error 在 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'\200B'` 八进制转义），自基线未改，非 031 范围；另有 8493 warnings | 另立任务修上游/session-ui；本次未修、未隐藏 | 上游/后续任务 |
| G-10 | `typecheck:e2e` 全绿 | **未通过（预存）** | 4 条既有 `e2e/real-stack/*` 错误（`sidebar-project-switch-real.spec.ts:195/232`、`slash-probe-real.spec.ts:129`、`stack.ts:125`），与 031 voice spec 无关 | 后续清理 real-stack e2e 类型；本次 voice spec 无 TS 错误 | 后续任务 |

### 7.2 已知 deferred / minor/ruling（继承自 `progress.md`、`tdd-evidence.md`）

| ID | 项 | 状态 / 影响 | 后续建议 |
|---|---|---|---|
| D-01 | **T015 Important（ruling 延后）**：`status:"failed"` 且含 fallback 块时只显示通用失败并保留原始层，不渲染各块被拒原因 | 功能可用、原文不丢；用户看不到逐块拒绝原因 | 在 T015 视图补 fallback reason 渲染与测试；不阻塞本次交付 |
| D-02 | **T017 Important（ruling 延后）**：录音中 `clear()` 将 store mode 归位 `dictation`，本次录音快照仍为多模式，停止后不进入任何流水线 | 清空录音后停止可能无分离/校对/整理路径；不影响正常录音 | 后续统一 clear 与录音模式快照语义；补生命周期测试 |
| D-03 | **T006 性能风险**：3000 有效段上限 + 同步平均连接聚类 O(n³)/O(n²) 内存；超出确定性降级 `too_many_segments` | 超限不会 OOM/伪造，但真实 2h 若常态超限会降级或偏慢 | G-01 目标机评估真实段数分布；必要时优化聚类/调参（需保持精度与测试） |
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

- **可运行项**：本机 Python pytest `60 passed`、部署静态断言 `149/149`、`sh -n` 3 脚本、`smoke --dry` 全部通过；T021/T022 记录的自动化测试、两包 typecheck、真浏览器假夹具 e2e `36/36` 均通过（e2e 为 T022 记录，未在 T023 重跑）。无新增运行失败。
- **不声称通过项**：真实 2 小时连续录音 CPU/内存、真实单麦审讯样本归属/重叠/关键事实人工抽查、真实模型/离线 cam++ 加载、目标机 Docker/nginx/compose/11 项矩阵/5–10 路冒烟/回滚演练、真实 LLM 质量与真实栈隐私回归均**未跑**，已逐项登记在 §4–§7。
- **交付口径**：自动化验收（假 STT/假 diarization/假 LLM + 合成夹具 + 真浏览器假后端）已齐；真实世界验收需在目标机按本报告 §4、§5、§7 与 `quickstart.md §4–§6` 补跑后再判定上线绿。
- **T023 验收清单**：

  | 项 | 结果 |
  |---|---|
  | Python pytest 实跑并记录 | [x] `60 passed`，退出 0 |
  | 部署静态断言实跑并记录 | [x] `149 项`，退出 0 |
  | `sh -n` entrypoint/nginx/check 实跑记录 | [x] 均退出 0 |
  | `smoke.ts --dry` 实跑记录 | [x] 退出 0 |
  | 环境盘点（docker/nginx/模型缓存/音频样本） | [x] 已记录（docker/nginx 缺失、cam++ 缓存存在、无 2h/中文审讯样本） |
  | 合成 7200s/240 段与 3001 段降级证据引用 | [x] 已引用 T017 |
  | 真实 2h / 真实审讯样本 / 目标机部署缺口登记 | [x] 已登记 §4、§5、§7 |
  | SC-001..SC-012 映射，不宣称全真实验证 | [x] §6 |
  | 回滚程序引用（未执行演练） | [x] §5.2 |
  | 继承 deferred/minor 项登记 | [x] §7.2 |
  | 不修改生产代码 | [x] 本任务仅文档/报告 |
