# TDD 证据 · 031 语音转写说话人分离与分段

- 日期：2026-12-27
- 分支/worktree：`feat/031-voice-speaker-segmentation`（`.worktrees/031-voice-speaker-segmentation`）
- 权威口径：`spec.md` TDD-001..TDD-010、`quickstart.md` §2/§6、SC-011；每条 FR 的自动化用例标题含 `FR-NNN` 并由 `voice031-fr-coverage.test.ts` 守卫。
- 证据来源：
  - T001–T020：逐任务报告 `.superpowers/sdd/tasks/task-{1..20}-report.md`（该目录不入库；本文件据实汇总其 RED/GREEN/MUTATION 与缺口记录，未执行的项不写成已覆盖）。
  - T021：本文件 §3 所列命令为 2026-12-27 本次实际重跑输出（含退出码与通过数）。

## 0. 命令简写与说明

- **P**：`cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 180 python -m pytest tests -q`
- **S**：`cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts <files>`
- **B**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts <files>`
- **O**：`cd packages/opencode && timeout 240 bun test <files>`
- 所有测试均带 `timeout`；根目录 `bun test` 未运行（禁止）；未执行 `bun install`，`bun.lock` 未变。

## 1. 逐任务 TDD 证据（T001–T020）

### T001 迁移两遍 STT 启动层到仓库（纯迁移）

- **RED**：`P`（`tests/test_legacy_import.py`）→ 收集失败 `ModuleNotFoundError: No module named 'stt_2pass'`，`1 error`，退出码 2；原因：仓库 `deploy/voice/stt/2pass` 尚无 `stt_2pass.py` / `zh_numbers.py` / `configs/2pass.yaml`。
- **GREEN**：`P` → `3 passed`（退出码 0）。
- **MUTATION**：`configs/2pass.yaml` 的 `max_offline_seconds: 120.0` 改为 `60.0` → `1 failed / 2 passed`（`test_legacy_config_loads`：`assert 60.0 == 120.0`）；还原后 `3 passed`。
- **文件/测试**：`deploy/voice/stt/2pass/{stt_2pass.py, zh_numbers.py, configs/2pass.yaml, tests/test_legacy_import.py, .gitignore}`、`deploy/voice/README.md`、`quickstart.md`。
- **缺口/备注**：未跑真实模型/2pass 启动；`assert-assets.ts` 当时 134 项全绿、`sh -n` 两脚本 0。

### T002 031 前端固定文案与 i18n 断言

- **RED**：`S src/i18n/voice.test.ts` → `3 pass / 8 fail`（退出码 1）；缺少新 key（`Expected: "语音模式" / Received: undefined` 等），属功能缺失。
- **GREEN**：同命令 → `11 pass / 0 fail / 454 expect()`。
- **MUTATION**：删 `zh.ts` 的 `voice.document.recordFallback` 一行 → `7 pass / 4 fail`（en/zh key 集合、80 key 清单、`[FR-021]` 文案等红）；恢复后 `11 pass / 0 fail`。
- **文件/测试**：`packages/app/src/i18n/{en.ts, zh.ts, voice.test.ts}`（voice key 31 → 80，新增 49 key）。
- **缺口/备注**：`i18n/parity.test.ts` 的 `ar` 缺少既有 voice key 为预存问题（不在 031 范围）；T002 当时未跑 typecheck。

### T003 STT 会话元数据与查询通道（Python）

- **RED**：`P`（全量）→ `2 collection errors`（`test_diarization_sessions.py` / `test_middleware_context.py` 导入 `diarization` 失败），退出码 2；功能缺失。
- **GREEN**：`P` → `37 passed`（12 会话表 + 22 中间件/路由 + 3 既有）。
- **MUTATION**：
  - M1 TTL `>=`→`>`：`4 failed / 33 passed`（TTL 刷新、清理、日志、404 用例）；
  - M2 容量淘汰 `>=`→`>`：`3 failed / 34 passed`（LRU/默认 64/清理计数）；
  - M3 contextvar `set(session_id)`→`set(None)`：`3 failed / 19 passed`（WS 传参/无会话不建/并发隔离）；
  - M4 查询形状 `"sessionId"`→`"session_id"`：`3 failed / 31 passed`（契约形状/段形状/隔离删除）；
  - 均还原并复跑 `37 passed`。
- **文件/测试**：`deploy/voice/stt/2pass/diarization.py`、`tests/test_diarization_sessions.py`、`tests/test_middleware_context.py`。
- **缺口/备注**：未跑真实 `stt-server`/模型；次要待办见 `progress.md`（embedding 校验上限、TTL 滑窗刷新、会话归属绑定等）。

### T004 cam++ 段 embedding 与 2pass 配置（+ Fix Round 1 会话全局时间轴）

- **RED**：`P`（`tests/test_2pass_config.py tests/test_embedding_segment.py`）→ `16 failed`；`spk_model` 未配置 / `TwoPassBackend` 不接受 `spk_model` / `LazySpeakerEmbedder` 不存在 / 中间件未包装等。
- **GREEN**：`P` → `53 passed`（假 loader/model，不加载真实 cam++/ASR）。
- **MUTATION（原轮）**：M1 去掉会话守卫 → `1 failed`（无会话误加载）；M2 段晚于 final → `1 failed`；M3 时间系数 `*1000`→`*100` → `1 failed`；M4 配置 10800→3600 → `1 failed`；恢复后 `53 passed`。
- **Fix Round 1（Critical：段 `startMs` 恒为 0）**：
  - RED：`P`（embedding + middleware 两文件）→ `7 failed / 35 passed`；缺 `SessionTimeline`/contextvar 通道，旧实现时间轴塌缩。
  - GREEN：`P` → `60 passed`。
  - MUTATION：F1 禁用 timeline 分支 → `1 failed`（`assert 0.0 == 3000.0 ± 0.003`）；F2 去掉 previous-end 夹紧 → `1 failed`；F3 中间件不创建 timeline → `2 failed`；F4 不重置 timeline contextvar → `2 failed`；恢复后 `60 passed`。
- **文件/测试**：`stt_2pass.py`、`configs/2pass.yaml`、`diarization.py`（Fix Round 1）、`tests/test_embedding_segment.py`、`tests/test_2pass_config.py`、`tests/test_middleware_context.py`、`contracts/stt-diarization.md`、`data-model.md`。
- **缺口/备注**：真实 cam++/ASR/uvicorn/Docker/2h 未跑；时间轴停顿缺口基于上行 chunk wall-clock `ingest_ts` 近似（契约已注明限制）；`max_sessions: 24` 未加。

### T005 适配部署资产与静态断言（+ Fix Round 1）

- **RED**：`cd <repo> && timeout 120 bun deploy/voice/assert-assets.ts` → `断言失败：11 项（通过 137 项）`（compose 挂载/环境、`openhive.yaml` 上限、entrypoint 闸门、README/MODELS 等）。
- **GREEN**：`assert-assets.ts` → 全部通过 **148** 项静态断言；`sh -n deploy/voice/entrypoint.sh` 与 `nginx/entrypoint.sh` 均 0。
- **MUTATION**：compose `MAX_SESSION_SECONDS` `"10800"`→`"300"` → `1 failed / 147 passed`；entrypoint `if spk_model...` 加 `False and` → `1 failed / 147 passed`（`sh -n` 仍 0，由静态断言补住）；均还原。
- **Fix Round 1**：GREEN 149 项；变异「旧正则可命中的 `and False` 短路」→ `2 failed / 147 passed`（新断言恰红）；`sh -n` 仍 0；还原后 149 项。
- **文件/测试**：`deploy/voice/{docker-compose.yaml, stt/openhive.yaml, entrypoint.sh, models.sha256.example, MODELS.md, README.md, assert-assets.ts}`。
- **缺口/备注**：目标机 Docker/nginx/compose 启动、容器内 cam++ 校验、`/stt/diarization/sessions/{id}` 经 nginx、2h 会话、`check.sh` 11 项矩阵均「未跑（目标机）」；cam++ 离线缓存加载路径移交 T023 实机确认。

### T006 前端纯逻辑（types / speaker-cluster / turns，+ Fix Round 1）

- **RED**：`S src/center/views/richtext/voice031-speaker-cluster.test.ts src/center/views/richtext/voice031-turns.test.ts` → `0 pass / 2 fail / 2 errors`（`Cannot find module './voice-speaker-cluster'`、`'./voice-turns'`）。
- **GREEN**：同命令 → `32 pass / 0 fail / 260 expect()`。
- **MUTATION**：破坏余弦相似度 → `6 failed`；破坏合并重指派 → `2 failed`；沉默阈值 `>=`→`>` → `2 failed`；低置信传播恒假 → `3 failed`；缺 embedding 标 `high` → `3 failed`；均还原为 `32 pass`。
- **Fix Round 1**：
  - RED：沉默加固新用例 → `34 pass / 1 failed`（零长度缺口被记录）；
  - GREEN：`35 pass / 0 fail / 294 expect`；
  - MUTATION：破坏 `correctedText` 保留匹配 → `2 failed`；放宽重置守卫 → `2 failed`；还原后 `35 pass`。
- **文件/测试**：`voice-session-types.ts`、`voice-speaker-cluster.ts`、`voice-turns.ts`、`voice031-speaker-cluster.test.ts`、`voice031-turns.test.ts`。
- **缺口/备注**：低置信阈值未校准；3000 段上限与同步聚类复杂度风险由 T017/T023 承担（T017 已钉 3001 段确定性降级）；`FR-010` 改名仅合并测试，T014/T019 补真实改名。

### T007 前端接口客户端（diarization-api / structure-api）

- **RED**：`S src/voice/diarization-api.test.ts src/voice/structure-api.test.ts` → `0 pass / 2 fail / 2 errors`（模块不存在）。
- **GREEN**：同命令 → `28 pass / 0 fail / 130 expect()`。
- **MUTATION**（每项各 `27 pass / 1 fail`，均还原为 28 pass）：路径未转义、去掉 `返回id !== sessionId` 校验、去掉超时 `abort()`（diarization）、glossary 透传条件反转、空整理不当失败、fallback 原因非空校验放松、structure 超时 abort、paragraph 路径写错、去掉 speaker `roleLabel` 透传。
- **文件/测试**：`packages/app/src/voice/{diarization-api.ts, diarization-api.test.ts, structure-api.ts, structure-api.test.ts}`。
- **缺口/备注**：只覆盖假 fetch 客户端语义，未接真实 STT/内核；严格形状校验为有意取向；`roleLabel` 为契约示例可选字段；oxlint 18 warnings / 0 errors。

### T008 内核 `/paragraph` 与共享模型复用

- **RED**：`O ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-prompt.test.ts` → `2 fail / 2 errors`（模块不存在）。
- **GREEN**：同命令 → `39 pass / 0 fail / 146 expect()`。
- **MUTATION**：M1 拆段落校验直接采纳模型 → `2 failed / 37 passed`；M2 削弱仅插换行校验 → `4 failed / 35 passed`；M3 失败时丢原文 → `1 failed / 38 passed`；M4 提示词允许改写 → `2 failed / 37 passed`；还原后 `39 pass`。
- **文件/测试**：`packages/opencode/src/server/openhive/voice-structure.ts`、`src/server/routes/instance/httpapi/server.ts`（注册路由）、`test/server/openhive-voice-structure.test.ts`、`openhive-voice-structure-prompt.test.ts`。
- **缺口/备注**：未跑真模型/真网络（假 `call`）；当时 worktree `node_modules` 链接导致 typecheck 两处既有 plugin 重复类型错误，后续按 `progress.md` 改为 `bun install --frozen-lockfile --ignore-scripts` 后 `packages/opencode` typecheck 退 0（T021 已复验）；超长输入返回 `failed` 保原文（与 proofread 约定不同，报告已记）。

### T009 内核 `/record` 对话/审讯结构与事实校验（+ Fix Round 1）

- **RED**：`O`（structure / structure-prompt / structure-route 三文件）→ `3 fail / 3 errors`（`Export named 'MAX_RECORD_SPEAKERS' not found` 等，模块未导出 `/record` API）。
- **GREEN**：`O`（structure / route / prompt / proofread 四文件）→ `119 pass / 0 fail / 564 expect()`。
- **MUTATION**：M1 关掉受保护事实校验 → `8 failed / 83 passed`；M2 fallback 丢来源 ids → `6 failed / 85 passed`；M3 关掉审讯 qa 双方角色校验 → `3 failed / 88 passed`；M4 无合法块仍报 partial → `4 failed / 87 passed`；还原全绿。
- **Fix Round 1**：
  - RED：新增回归（数字语义/否定短语/fallback 来源/请求校验）→ `10 failed / 86 passed`；
  - GREEN：`96 pass / 0 fail / 546 expect()`；
  - MUTATION（每条还原）：M1a 丢数字符号 / M1b 关无单位中文数字 / M1c 任意折叠 `-`/空格 → 各 `2 failed`；M2a 旧否定匹配 / M2b 删新增短语 → 各 `1 failed`；M3 无来源仍产 fallback → `3 failed`；M4 去掉 provider/model trim → `2 failed`；
  - 最终 `124 pass / 0 fail`（4 文件，含 proofread 回归）；proofread 全套 `49 pass`。
- **文件/测试**：`voice-structure.ts`、`openhive-voice-structure.test.ts`、`...-route.test.ts`、`...-prompt.test.ts`。
- **缺口/备注**：未跑真模型；事实校验为确定性 token 校验，不做自由文本「新事实」推断；日期/千分位/电话分组视为等价（报告已列口径）；数字/否定仍有 deferred minor 边角（见 `progress.md`）。

### T010 前端状态与控制器基础扩展（+ Fix Round 1）

- **RED**：`B`（`voice-draft-store.test.tsx`、`voice-draft-controller.test.tsx`、`voice031-mode-store.test.tsx`、`voice031-session-controller.test.tsx`）→ `94 pass / 2 fail / 2 errors`（`取会话代次`、`取语音会话` 导出缺失）；`S src/voice/controller.test.ts` → `63 pass / 2 fail`（`diarizationSession` URL query 用例红）。
- **GREEN**：前者 `121 pass / 0 fail / 857 expect()`；后者 `65 pass / 0 fail / 375 expect()`。
- **MUTATION**：删草稿保护 → `2 failed`；删过期令牌丢弃 → `3 failed`；WS query 条件取反 → `4 failed`；只读守卫恒假 → `1 failed`；sessionId getter 恒 undefined → `2 failed`；均还原。
- **Fix Round 1**：
  - RED：空文本保留可选字段 + `deps.mode` 初始值/归位 → `121 pass / 4 failed`；
  - GREEN：`125 pass / 0 fail / 915 expect()`，controller `65 pass`；
  - MUTATION：空文本分支改回无条件删条目 → `1 failed`；`当前模式` 恢复永久覆盖 → `3 failed`；还原后 `125 pass`。
- **文件/测试**：`voice-draft-store.ts`、`voice-draft-controller.ts`、`voice/controller.ts`、`voice/controller.test.ts`、`voice031-mode-store.test.tsx`、`voice031-session-controller.test.tsx`、`voice-panel.test.tsx`（假控制器补接口）。
- **缺口/备注**：停止即清 `sessionId()`，停止后用 `beginSessionTask()?.sessionId`（已写进 T013/T014 契约）；旧 `{text,proofread}` 形状与 030 行为保持；`deps.mode` 仅初始值。

### T011 文档语音模式选择与录音中只读 UI

- **RED**：`B src/center/views/richtext/voice031-panel.test.tsx` → `2 pass / 7 fail`（无 `document-voice-mode-select`/`[data-mode]` 按钮、无提示/只读实现）。
- **GREEN**：`B`（`voice031-panel.test.tsx src/center/views/richtext/voice-panel.test.tsx`）→ `37 pass / 0 fail`（9 新增 + 28 既有）。
- **MUTATION**：`readOnly={转写只读()}`→`false` → `1 failed`；隐藏双人/审讯模式项 → `6 failed`；放行未插入草稿切换 → `2 failed`；均还原。
- **文件/测试**：`voice-panel.tsx`、`voice031-panel.test.tsx`。
- **缺口/备注**：未跑真实麦克风/真浏览器；预览/非目标编辑器/不可用隐藏由 T018 补测；忙碌阶段提示常驻为有意实现选择；无新增 i18n key。

### T012 单人口述段落排版 pass 编排

- **RED**：`B`（`voice031-session-controller.test.tsx`、`voice031-panel.test.tsx`）→ `31 pass / 13 fail`（段落请求 0、无 `paragraphState`、状态条文案缺失）。
- **GREEN**：同命令 → `44 pass / 0 fail`。
- **MUTATION**：删段落回包 token 校验 → `2 failed`；跳过段落调用 → `13 failed`；失败时覆盖校对文本 → `3 failed`；拆换行校验 → `1 failed`；拆面板段落状态条 → `3 failed`；删用户编辑清理段落状态 → `2 failed`；均还原。
- **文件/测试**：`voice-draft-controller.ts`、`voice-panel.tsx`、`voice031-session-controller.test.tsx`、`voice031-panel.test.tsx`。
- **缺口/备注**：前端未传 `glossary`（deps 无词表来源；后端合并环境词表）；沿用校对开始时模型快照；未跑真实 `/paragraph` LLM/e2e。

### T013 审讯原始转写流水线（+ Fix Round 1）

- **RED**：`B src/center/views/richtext/voice031-session-controller.test.tsx` → `27 pass / 14 fail`（新增 11 + 更新 3；`rawStatus`/`session` undefined、校对请求 `[]`、`separating` 未落地）。
- **GREEN**：同命令 → `41 pass / 0 fail / 746 expect()`。
- **MUTATION**：拆令牌校验 → `7 failed`；失败伪造说话人/轮次 → `3 failed`；单轮失败拖垮整批 → `3 failed`；跳过沉默缺口 → `1 failed`；跳过长轮次分段 → `1 failed`；均还原。
- **Fix Round 1（Critical：沉默按段计算；Important：取消/生命周期/编辑中间态收口；minor：长轮次空白拼接）**：
  - RED：`B voice031-session-controller.test.tsx` → `39 pass / 3 failed`（同说话人跨长沉默 silences 为空 + 两条作废用例停在 separating/proofreading）；
  - GREEN：`43 pass / 0 fail / 621ms`；
  - MUTATION：沉默改按轮次算 → `1 failed`；拆终态收口 → `2 failed`；取消后仍留 `checking` → `1 failed`；还原后 `43 pass`。
- **文件/测试**：`voice-draft-controller.ts`、`voice031-session-controller.test.tsx`。
- **缺口/备注**：未跑真实 STT/diarization/cam++/LLM/2h；`rawError` 为中文短原因非 i18n key；空白轮不请求模型、直接 done；多轮校对顺序执行（轮内长文本并发 3）。

### T014 审讯原始层视图、手动角色映射与说话人修正（+ Fix Round 1）

- **RED**：`B`（`voice031-session-view.test.tsx` 等）→ `0 pass / 1 fail / 1 error`（`Cannot find module './voice-session-view'`）；实现首轮另发现来源高亮非响应式 1 条失败，改响应式后绿。
- **GREEN**：`B src/center/views/richtext/voice031-session-view.test.tsx` → `13 pass / 0 fail`。
- **MUTATION**：视图自动预选角色 → `3 failed`；映射确认自动调 record → `2 failed`；改名改写轮次文本 → `2 failed`；合并丢轮次 → `3 failed`；隐藏低置信提示 → `3 failed`；均还原。
- **Fix Round 1**：
  - 新增在途令牌作废/跨重挂持久化用例 + `splitSpeaker` label trim；RED 为 trim 用例 `15 pass / 1 failed`（另两条为回归锁）；
  - GREEN：`16 pass / 0 fail`；
  - MUTATION：删 `作废会话任务()` → `1 failed`（旧 `commitSession` 返回 true 并覆盖）；还原后 `16 pass`。
- **文件/测试**：`voice-session-view.tsx`、`voice-draft-controller.ts`、`voice031-session-view.test.tsx`、`voice-panel.tsx`、`voice-panel.test.tsx`。
- **缺口/备注**：未跑真实模型/e2e；自定义映射可能由标签推断角色、映射草稿在改名时重置等小项见 `progress.md`；角色映射后不自动调用 record（T015 显式确认）。

### T015 审讯整理层与后端串联

- **RED**：`B`（`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`）→ `56 pass / 22 fail`（controller 11 红 + view 11 红；整理层/状态/来源槽缺失、映射确认未触发 record）。
- **GREEN**：同命令 → `78 pass / 0 fail / 1589 expect()`。
- **MUTATION**：M1 映射门槛恒假 → `1 failed`；M2 请求 label 用匿名 → `3 failed`；M3 请求轮次 text 用原文 → `4 failed`；M4 partial 当失败 → `1 failed`；M5 过滤 fallback 块 → `1 failed`；M6 过期不改 idle → `6 failed`；M7 删记录代校验 → `1 failed`；M8 来源不高亮 → `1 failed`；均还原 `78 pass`。
- **文件/测试**：`voice-draft-controller.ts`、`voice-session-view.tsx`、`voice-panel.tsx`、`voice031-{session-controller,session-view}.test.tsx`、`voice-panel.test.tsx`（假控制器补接口）。
- **缺口/备注**：未跑真实 `/record`/e2e/2h；前端未传 `glossary`（后端合并环境词表）；空白轮次被过滤；**Important 延后（ruling）**：`status:"failed"` + fallback 块时只显示通用失败并保留原始层，不渲染 fallback 原因（T016/终审视情况再扩展）；中文 `recordError`、processing 状态仅在面板状态条显示等见报告。

### T016 审讯双层编辑、来源追溯与插入出口（+ Fix Round 1）

- **RED**：`B`（`voice031-richtext.test.tsx`、`voice031-session-controller.test.tsx`）→ `56 pass / 12 fail`（缺 `document-voice-insert-raw`、`insertLayer is not a function` 等）。
- **GREEN**：同命令 → `68 pass / 0 fail`；指定验证命令（richtext + session-controller）`47 pass / 0 fail`。
- **MUTATION**：`insertLayer` 恒取 raw → `2 failed`；成功不清草稿 → `6 failed`；失败清草稿 → `2 failed`；编辑轮次不使整理过期 → `4 failed`；来源不高亮 → `3 failed`；插入行去掉显示名 → `8 failed`；均还原。
- **Fix Round 1（Important：分离失败降级补通用插入槽；按钮/错误兜底 i18n）**：
  - RED：新增 3 条用例 红（`33 pass / 3 failed`）；补真实中文原因后英文用例仍 1 fail；
  - GREEN：`36 pass / 0 fail`，最终指定命令 `49 pass / 0 fail`；
  - MUTATION：M7 改回无会话才显示通用插入 → `2 failed`；M8 编辑按钮字面量 → `1 failed`；M9 绕过英文中文兜底 → `1 failed`；还原全绿。
- **文件/测试**：`voice-draft-controller.ts`、`voice-session-view.tsx`、`voice-panel.tsx`、`voice-insert-content.ts`、`voice031-richtext.test.tsx`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`、`voice-panel.test.tsx`。
- **缺口/备注**：R2 双人原始转写插入在实现前即绿（T016 既有路径回归锁，报告已注明）；T014/T015 其它中文兜底未全部 i18n 化；未跑真实 e2e/2h。

### T017 长时/生命周期/隐私与降级集成

- **RED**：
  - `B voice031-panel.test.tsx`（T017 新用例）→ `3 pass / 2 fail`（`DocumentVoice` 未透传 `diarizationApi`，停止后直接 failed，等 `separating/ready` 超时）；
  - 其余新增用例在现有实现上先行通过（controller `4 pass / 1 fail` 属用例自身期望写法已修正；richtext/workspace 全绿，作为既有清理/降级锁）。
- **GREEN**：`B`（`voice031-session-controller` / `voice031-panel` / `voice031-richtext` / `voice-draft-store`）→ `110 pass / 0 fail`；`workspace-entry.test.tsx` → `278 pass / 0 fail`；typecheck 0。
- **MUTATION**：M1 去掉 `diarizationApi` 透传 → `1 pass / 14 filtered out / 2 failed`（透传用例 + 在途取消用例超时）；M2 去掉过期任务守卫模式/代次双重校验 → `4 pass / 59 filtered out / 1 failed`（清空全部后迟到回包写回 ready）；均还原复跑 GREEN。
- **文件/测试**：`voice-panel.tsx`（+4 行接线）、`voice031-panel.test.tsx`、`voice031-session-controller.test.tsx`、`voice031-richtext.test.tsx`、`workspace/workspace-entry.test.tsx`。
- **缺口/备注**：只跑合成的 7200s/240 段夹具（低于 3000 上限；另钉 3001 段降级 `too_many_segments`），**真实 2 小时 CPU/内存未跑**；IndexedDB 探针注入假实现，真实浏览器零写入归 T022；**Important 延后（ruling）**：录音中 `clear()` 仍把 store mode 归位 dictation 而本次录音快照保持 dialogue/interrogation，停止后不走任何流水线（T010 遗留契约边角）；根 lint 既有 1 错误与本任务无关。

### T018 右栏/030 隔离与回归守卫

- **RED**：本任务无生产实现改动（既有行为已满足）；报告按变异演示补 RED（见下），新增回归用例对既有行为直接 GREEN。
- **GREEN**：指定验证命令 `B voice031-richtext.test.tsx voice-panel.test.tsx voice-richtext.test.tsx ai-session/session-panel.test.tsx voice-fr-coverage.test.ts` → `262 pass / 0 fail / 2285 expect()`；`S src/voice/controller.test.ts` → `65 pass / 0 fail`；typecheck 0。
- **MUTATION**（临时改生产/测试 → 跑对应用例红 → 还原）：
  - M1 右栏加模式选择槽 → `2 failed`（T018 右栏隔离 2 条）；
  - M2 右栏发起 diarization fetch → `1 failed / 1 pass`；
  - M3 去掉 richtext 扩展名闸 → 非 `.md`/`.txt` 用例红；
  - M4 预览态挂 `DocumentVoice` → 预览用例红；
  - M5 默认 WS URL 追加 `diarizationSession` → `3 failed / 5 pass`（richtext 单人口述 URL + 右栏 2 条）；
  - M6 `capture-coordinator` 永不阻塞/永不放行 → 跨入口互斥用例红；
  - M7 单人口述通用插入槽恒隐藏 → 缺 `document-voice-insert` 红；
  - 均已还原，`git status` 仅见测试与 `tasks.md`。
- **文件/测试**：`packages/app/src/ai-session/session-panel.test.tsx`、`voice031-richtext.test.tsx`（未改生产源码）。
- **缺口/备注**：未为右栏既有取消/切会话等分支逐条加 031 重复断言（由既有用例守护）；未跑真浏览器/真实模型（T022/T023）。

### T019 双人对话原始层与说话人修正

- **RED**：新增用例在既有实现上**首次运行即全绿**（报告说明按 brief 允许以变异演示补 RED 证据；面板用例首跑 1 fail 属展开顺序夹具问题，非产品缺陷，调整后绿）：controller `5 pass`，view `4 pass`，panel `1 pass`；基线 2 文件 `89 pass`。
- **GREEN**：指定命令 `B voice031-session-controller.test.tsx voice031-session-view.test.tsx` → `98 pass / 0 fail / 2994 expect()`；相关 11 文件 `259 pass / 0 fail`；typecheck 0。
- **MUTATION**（临时破坏生产实现 → 对应用例红 → `git checkout --` 还原）：
  - M1 dialogue 预设人数不固定 2 → 自然收尾红（preset 期望 `[2]` 实得 `[4]`）；
  - M2 降级会话伪造 speaker/turn → 双人降级矩阵红；
  - M3 对话也显示角色映射 → 默认原始层视图红；
  - M4 放开 dialogue record → 自然收尾 `generateRecord().ok` 红；
  - M5 改名同步改轮次 text → 说话人修正红；
  - M6 低置信恒假 → 默认原始层视图红（缺 `voice-turn-low-confidence`）；
  - M7 dialogue `层可插入` 恒 false → 原始层就绪红；
  - M8 沉默置空 → 自然收尾红（`silences` 空）；
  - 均已还原，生产文件 diff 为空。
- **文件/测试**：`voice031-panel.test.tsx`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`（未改生产源码）。
- **缺口/备注**：对话整理层属 T020；未跑真实环境/e2e/2h；控制器中文短原因在 zh 直显、en 视图兜底；聚类降级保留 `segments` 不伪造。

### T020 双人对话可选整理与插入

- **RED**：
  - controller：`B voice031-session-controller.test.tsx` → `68 pass / 7 fail`（T020 6 新增 + T019 更新 1；`generateRecord().ok` 期望 true 实得 false，受「仅审讯」门槛阻断）；
  - view/richtext：`B`（两文件）→ `47 pass / 6 fail`（缺 `document-voice-organize-dialogue`/视图切换/对话纪要槽）。
- **GREEN**：`B`（两文件）→ `53 pass / 0 fail`；controller `75 pass / 0 fail`；controller + panel `94 pass / 0 fail`。
- **MUTATION**：M1 对话默认整理层 → `4 failed`；M2 fallback 不渲染 → `2 failed`；M3 失败丢原始层 → `11 failed`；M4 整理插入提前启用 → `6 failed`；M5 对话显示角色映射 → `8 failed`；M6 整理对话点击失效 → `2 failed`；M7 请求模式写死审讯 → `3 failed`；M8 partial 当失败 → `5 failed`；M9 迟到回包不丢弃 → `2 failed`；M10 停止后自动整理 → `4 failed`；M11 对话编辑/合并/拆分不过期 → `3 failed`；均还原复跑 `53 pass` / `75 pass`。
- **文件/测试**：`voice-draft-controller.ts`、`voice-session-view.tsx`、`voice031-richtext.test.tsx`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`。
- **缺口/备注**：未跑真实 e2e/真实 `/record` LLM/2h；失败/过期时「整理对话」与「重新整理」两个入口同时可见（未去重，报告列待裁定）；英文 locale 对话 failed 未额外兜底中文 `recordError`；R2 先绿（T016 既有 raw 插入路径）。

## 2. 跨任务遗留 / 未关闭项（如实，不在 T021 擅自改动）

以下来自 `progress.md` / 各任务报告，均非门禁失败，亦未在 T021 修复；影响最终验收时须知晓：

- **T015 Important（ruling 延后）**：`status:"failed"` 且含 fallback 块时不渲染被拒原因，仅通用失败提示并保留原始层。
- **T017 Important（Fix Wave 已修复，见 §5）**：录音中 `clear()` 将 store mode 归位 dictation，而本次录音快照保持多模式，停止后不进入任何流水线（T010 契约边角）。
- **T019/T020 minor**：失败/过期时两个整理入口并存；英文 locale 部分控制器中文短原因在视图未全部兜底；T014/T015/T016 仍有中文回退文案。
- **T002 minor（预存）**：`i18n/parity.test.ts` 的 `ar` 缺少既有 voice key（031 前已有缺口）。
- **T006/T017（Fix Wave 已修复，见 §5）**：3000 段聚类上限同步复杂度；真实 2h 段数若常态超限需 T023 评估（T017 已钉超限确定性降级、不 OOM）。
- 其余各任务 deferred minor（如 T003 会话归属绑定、T004 `max_sessions: 24` 未加、T007 严格响应校验、T009 数字/否定边角、T012 未传 glossary 等）详见 `progress.md`。

## 3. T021 覆盖守卫与全量门禁（本次实际运行）

### 3.1 FR 覆盖守卫设计与结果

- 新增 `packages/app/src/center/views/richtext/voice031-fr-coverage.test.ts`（仅扫描同目录 `voice031-*.test.ts(x)`，排除自身与旧 030 `voice-*` 文件）：
  - 复用 030 守卫的源码文本解析思路：只解析 `test(...)` / `it(...)` 标题；排除注释/字符串、`describe` 标题、`.skip/.todo/.only/.skipIf/.todoIf/.if/.onlyIf/.failing/.failingIf`、`x*/f*` 前缀及禁用 describe 内测试；独立断言扫描范围内无禁用定义；
  - 导出 `提取测试标题` / `提取被禁用测试定义` / `提取FR编号` / `汇总覆盖` / `计算缺失FR` 供 fixture 自检：全 30 条 fixture 无缺失、缺 `FR-017` fixture 精确返回 `["FR-017"]`、注释/describe/skip 的 `FR-030` 不算覆盖（缺失 30 条）；另断言所有扫描到的 FR 编号均在 `FR-001..FR-030` 内。
- **首次运行（对当前 suite）**：`cd packages/app && timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext/voice031-fr-coverage.test.ts` → **7 pass / 0 fail / 15 expect()，EXIT=0**。
  - 结果：**30/30 均已由既有测试标题直接覆盖，无缺失 FR，未新增行为测试、未删除或弱化任何断言**（FR-017/FR-022 各 2 条，其余 ≥3 条；7 个自有测试文件共 193 条 `test(...)`）。
  - 说明：因当前 suite 已满足全部 FR，守卫不存在「缺 FR」自然 RED；以负向 fixture 自检 + 下列变异验证证明守卫非恒绿。
- **守卫变异验证**：临时把 `voice031-session-controller.test.tsx:2513` 与 `voice031-session-view.test.tsx:1556` 标题中的 `[FR-017]` 改为 `[被变异]`（备份后替换）→ 运行同一守卫命令 → **6 pass / 1 fail**，失败输出 `Expected: "" / Received: "FR-017"`（`FR-001..FR-030 在每个 FR 的用例定义名中均有直接覆盖`），**EXIT=1**；用备份还原两文件后复跑 → **7 pass / 0 fail，EXIT=0**。

### 3.2 全量门禁输出（2026-12-27 实跑）

| # | 命令（worktree 内） | 实际输出摘要 | 退出码 |
|---|---|---|---|
| 1 | `cd packages/app && timeout 180 bun test --conditions=solid --preload ./happydom.ts ./src/voice/proofread-api.test.ts ./src/center/views/richtext/voice031-turns.test.ts ./src/center/views/richtext/voice031-speaker-cluster.test.ts` | `44 pass / 0 fail / 317 expect()`，3 文件，175ms | 0 |
| 2 | `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts ./src/voice/diarization-api.test.ts ./src/voice/structure-api.test.ts ./src/voice/controller.test.ts ./src/i18n/voice.test.ts` | `104 pass / 0 fail / 959 expect()`，4 文件，321ms | 0 |
| 3 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext/voice-draft-store.test.tsx ./src/center/views/richtext/voice-draft-controller.test.tsx ./src/center/views/richtext/voice031-mode-store.test.tsx ./src/center/views/richtext/voice031-panel.test.tsx ./src/center/views/richtext/voice031-session-controller.test.tsx ./src/center/views/richtext/voice031-session-view.test.tsx ./src/center/views/richtext/voice031-richtext.test.tsx` | `252 pass / 0 fail / 5038 expect()`，7 文件，2.67s | 0 |
| 4 | `cd packages/app && timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext/voice031-fr-coverage.test.ts ./src/center/views/richtext/voice-fr-coverage.test.ts` | `12 pass / 0 fail`（031 守卫 7 + 030 守卫 5），2 文件 | 0 |
| 5 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/ai-session/session-panel.test.tsx ./src/center/views/richtext/voice-panel.test.tsx ./src/center/views/richtext/voice-richtext.test.tsx ./src/center/views/richtext/voice-fr-coverage.test.ts` | `244 pass / 0 fail / 1835 expect()`，4 文件，5.63s | 0 |
| 6 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/workspace/workspace-entry.test.tsx` | `278 pass / 0 fail / 856 expect()`，1 文件，17.52s | 0 |
| 7 | `cd packages/app && timeout 300 bun run typecheck` | `$ tsgo -b`，无报错 | 0 |
| 8 | `cd packages/opencode && timeout 240 bun test ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-prompt.test.ts ./test/server/openhive-voice-structure-route.test.ts` | `96 pass / 0 fail / 546 expect()`，3 文件，2.18s | 0 |
| 9 | `cd packages/opencode && timeout 240 bun test ./test/server/openhive-voice-proofread.test.ts ./test/server/openhive-voice-proofread-prompt.test.ts ./test/server/openhive-voice-proofread-route.test.ts ./test/server/openhive-voice-proofread-context.test.ts ./test/server/openhive-voice-proofread-thinking.test.ts` | `49 pass / 0 fail / 163 expect()`，5 文件，8.50s | 0 |
| 10 | `cd packages/opencode && timeout 300 bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| 11 | `cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 180 python -m pytest tests -q` | `60 passed in 0.79s` | 0 |
| 12 | `timeout 120 bun deploy/voice/assert-assets.ts`（根） | `全部通过：149 项静态断言`；运行期项（docker compose config / 起容器 / 11 项状态码矩阵）本机无 docker/nginx，未跑 | 0 |
| 13 | `sh -n deploy/voice/entrypoint.sh`、`sh -n deploy/voice/nginx/entrypoint.sh` | 均无输出（语法通过） | 0 / 0 |
| 14 | `timeout 300 bun run lint`（根） | **`Found 8493 warnings and 1 error.`** — 唯一 error：`packages/session-ui/src/v2/components/prompt-input/index.tsx:179:19` 的 `'\200B'` 零前缀八进制转义（`'0'-prefixed octal literals ... are deprecated`）；该文件自基线 `3af6cd07d8` 未改动（`git diff --stat` 为空，最后提交 `fafa6d9057` 属 025）。`bun run lint packages/app/src/center/views/richtext/voice031-fr-coverage.test.ts` → `Found 0 warnings and 0 errors` | **1**（预存） |

- 说明：`bun.lock` 未变；未运行根 `bun test`；未新增依赖。根 lint 未通过属预存上游文件问题，本任务未修复（不属 031 范围），未隐藏或改写为「通过」。

## 4. 未跑 / 缺口（TDD-009 明确登记）

| 项 | 状态 | 原因 / 计划 |
|---|---|---|
| 真实 2 小时连续录音 CPU/内存/停止耗时（合成或真实音频） | **未跑** | 本机仅合成夹具（Fix Wave 升级 7200s/1440×5s 段、3001 段降级、1500×192 聚类基准单测）；真实 2h 与内存峰值归 T023 人工/目标机验收 |
| 真实单麦审讯样本说话人归属准确率、重叠发言失败矩阵 | **未跑** | 需真实音频与 cam++ 模型；归 T023；单测/假夹具不冒充 |
| 真实 FunASR / cam++ 模型加载、离线 ModelScope 缓存路径、真实 LLM `/paragraph` `/record` 质量与提示词遵循度 | **未跑** | 单测全部假模型/假 call；Fix Wave 已改 cam++ 本地目录优先并用假 AutoModel 测本地优先/回退/fail-open；真实加载归 T023 真栈/目标机 |
| 真浏览器 e2e（031 三模式 + 030 回归，假 STT/diarization/structure、真实 Chromium） | **未跑** | 属 T022，独立任务；T021 仅 happy-dom/单测 |
| 真实浏览器 localStorage/IndexedDB 零写入 | **未跑** | 单测为注入假实现探针；由 T022 e2e 补真浏览器探针（TDD-009） |
| 目标机 Docker/nginx/compose 启动、`check.sh` 11 项矩阵、回滚演练、容器内 cam++ 哈希校验 | **未跑（目标机）** | 本机 Windows 无 docker/nginx；`assert-assets.ts` 静态 162 项通过不等于运行期验证；归 T023 |
| 根 `bun run lint` 全绿 | **未通过（预存）** | 唯一 error 在 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`，非 031 改动；未在 T021 修无关上游问题 |
| 真实模型/长时/人工验收结论 | **未跑** | 归 T023 运行报告与缺口表 |

## 5. 最终评审 Fix Wave（2026-12-27，同分支提交 07e7b2cf22）

> 逐项修复 1 Critical + 6 Important（任务级完整报告见 `.superpowers/sdd/tasks/final-fix-report.md`，目录不入库）。
> 所有命令带 `timeout`；根目录 `bun test` 未运行；未执行 `bun install`；`bun.lock` 未变。
> 每条修复均先新增/更新 RED 用例看到功能缺失失败，再实现到 GREEN，再故意拆掉修复做变异验证并还原。

### 5.1 RED / GREEN / MUTATION 记录

- **Critical 1：nginx `/stt/diarization/` 独立限流 + 停止先释放 WS**
  - RED：`assert-assets.ts` → `断言失败：4 项（通过 149 项）`（缺新 location/独立限流 zone）；`S controller.test.ts -t "先关闭 WS"` → `Expected: 1 / Received: 0`（idle 通知时 WebSocket 尚未 close）。
  - GREEN：`assert-assets.ts` → `全部通过：162 项静态断言`（退出 0）；`S controller.test.ts` → `66 pass / 0 fail / 381 expect()`。
  - MUTATION：`finish()` 改回先 `setPhase("idle")` 再 `release()` → 新用例 `0 pass / 1 fail`（`Expected: 1 Received: 0`）；nginx 把 `/stt/diarization/` 的 `limit_conn voice_diarization_conn 4;` 换回 `limit_conn voice_conn 1;` → `assert-assets` `断言失败：2 项（通过 160 项）`；均还原。
  - 覆盖：controller `先关闭 WS` 顺序用例；nginx 静态断言校验新 location 顺序/auth_request/Bearer/审计/独立桶/不套 `voice_conn 1`，并保留原 `/stt/` 断言（Review Fix Round 2 已改为 `/stt/diarization/` 不设 Origin 403，见 §6）。
  - 未跑：真实 nginx 运行期（`nginx -t`、WS 关闭期间 GET 不 429、11 项矩阵）目标机未验证（G-06）。
- **Important 2：自定义角色保留语义角色**
  - RED：`B voice031-session-view.test.tsx -t "自定义角色名保留已选语义角色"` → `0 pass / 1 fail`（张警官/王某落为 `other`）。
  - GREEN：同文件 `-t "手动角色映射"` → `3 pass / 0 fail / 82 expect()`；后端新增自定义角色 qa/record 用例 → `98 pass`（structure/prompt/route 三文件）。
  - MUTATION：`设自定义` 的 `role: 当前.role` 改回 `role: "other"`（等价旧行为）→ 新用例 `0 pass / 1 fail`（`suspect → other`）；还原。
  - 语义：保留用户已选 investigator/suspect/other，不按姓名文本推断/自动实名；默认映射与现有去重测试保持通过。
- **Important 3：录音中 clear/分屏模式竞态（D-02）**
  - RED：新增 3 例（录音中 clear 后继续 final→停止进入流水线；分屏共享协调器 setMode 被拒；外部把 store mode 改为 dictation 仍按快照走流水线并恢复）→ `0 pass / 3 fail`（mode 被改成 dictation / B 切模式返回 ok）。
  - GREEN：同组 `3 pass / 0 fail / 32 expect()`；完整 controller 文件 `83 pass / 0 fail / 6158 expect()`。
  - MUTATION：① busy clear 模式恢复改回 `dictation` → clear 用例失败；② `设置模式` 去掉 `coordinator.isBlocked(ownerId)` → 分屏用例失败（`ok: true`）；③ `当前模式` 改回只读 store → 外部竞态用例失败（`Expected dialogue / Received dictation`）；均还原。
- **Important 4：事实校验否定/确定性双向（T009）**
  - RED：`O structure.test.ts -t "事实校验对称"` → `0 pass / 1 fail`（来源「他去了」+ 块「他没有去」被放行为 `note`）。
  - GREEN：三文件 `98 pass / 0 fail / 569 expect()`（既有数字/否定/A-not-A/未来/高风险反转用例保持通过）。
  - MUTATION：禁用 `多否定` 检查 → 对称用例 `0 pass / 1 fail`（`Expected fallback / Received note`）；还原。
  - 语义：`没有+动词↔没+动词`、`未曾+动词↔未+动词` 归一；最长短语匹配避免「不确定」重复命中「确定」；删除来源否定仍拒绝；块新增否定/确定性拒绝。
- **Important 5：长会话 2h 能力（D-03 + A/C）**
  - RED：>1500 字段落分块（`-t "长文本段落"`）→ `0 pass / 2 fail`（单请求 1800 字/失败场景校验）；430 轮整理分批（`-t "长会话整理分批"`）→ `2 fail / 1 pass`（只发 1 个请求）；聚类 1500×192 基准旧实现实测 `970ms`（二次对比另算，总 1.94s）。
  - GREEN：`-t "长文本段落"` `2 pass`；`-t "长会话整理分批"` `3 pass / 0 fail / 38 expect()`；聚类全部 `22 pass / 0 fail / 264 expect()`，实测 `[cluster-bench] 1500×192 耗时 299–327ms`、`3000×4 耗时 161–227ms`；2h 夹具升级 1440×5s → 单测 `1 pass / 4348 expect()`（约 1.0s）。
  - 等价性：另用临时脚本对比旧全局贪心（归一化+Float32）与优化后实现：正交 4 簇 k=2/3/4 与 30 组随机连续夹具分簇全部一致（`ortho k 2/3/4 true`、`random allok true`）。
  - MUTATION：① `段落排版分段上限=1500` 改为 `1_000_000` → 分块用例失败（请求 1 < 2）；② `整理批次最大轮次数=350` 改为 `1000` → 分批用例失败（请求 1 ≠ 2）；③ 堆比较 `sa > sb` 翻为 `sa < sb` → 聚类 3 人夹具失败（`Expected 1 / Received 3`）；均还原。
  - 设计：段落每块 ≤1500（与后端 `MAX_INPUT_CHARS` 对齐），并发上限复用 `分段并发上限=3`；任一块失败/校验失败整体 failed 保留校对文本；全部 `unchanged` 才 skipped，任一 `formatted` 即 done（保留 030 旧语义）。整理按 ≤350 轮/≤50000 字连续分批，任一批 failed/throw → 整体 failed 保留原始层，记录代/令牌变化即停止后续批次；单批请求行为不变。聚类为与旧算法逐位等价的「每簇最近邻 + 索引堆」精确平均连接（保留 3000 段安全上限：2h@5s=1440 段、2.5s=2880 段；矩阵约 36MB；超限仍 `too_many_segments`）。
- **Important 6：同说话人长沉默拆轮次**
  - RED：`S voice031-turns.test.ts` → `14 pass / 2 fail`（长间隔仍合并 `0–17000`）；view DOM 顺序用例 `0 pass / 1 fail`（只渲染 1 个 turn）。
  - GREEN：turns+cluster `36 pass / 0 fail`；会话/视图/面板相关既有测试按新语义更新后全绿（controller `83 pass`、view `34 pass`、panel+richtext `40 pass`）。
  - MUTATION：`合并为轮次` 去掉 `seg.startMs - 当前.endMs < 有效阈值` 守卫（恢复无条件合并）→ turns `14 pass / 2 fail`（拆分与构建轮次用例红）；还原。
  - 语义：间隔 `< SILENCE_GAP_MIN_MS` 合并；`>=` 拆分，时间线 DOM 顺序为 `voice-turn → voice-silence-gap → voice-turn`，并补充 `data-start-ms`/`data-end-ms`。
- **Important 7：cam++ 离线只读缓存本地路径（G-07 / T005）**
  - RED：新增 5 个 Python 用例（假 `AutoModel` + 临时目录）→ `3 failed / 2 passed`（`Path('cam++')` ≠ 本地目录）。
  - GREEN：`P` 全量 → `65 passed in 0.82s`（退出 0，不加载真实模型）。
  - MUTATION：`load_speaker_model` 改回直接 `AutoModel(model=model_name, ...)` → `3 failed / 2 passed`（本地优先/显式覆盖/失败场景）；还原。
  - 语义：`OPENHIVE_SPK_MODEL_DIR` → `<MODELSCOPE_CACHE>/models/iic/speech_campplus_sv_zh-cn_16k-common`（兼容 `<cache>/iic/...` 与直接目录路径）优先；本地缺失回退 `cam++`；加载失败 fail-open 只尝试一次。目标机真实只读缓存运行期仍**未跑**（G-07）。

### 5.2 Fix Wave 最终门禁（2026-12-27 实跑，提交 07e7b2cf22 后）

| 命令（worktree 内，均带 timeout） | 实际输出 | 退出码 |
|---|---|---|
| `S proofread-api.test.ts voice031-turns.test.ts voice031-speaker-cluster.test.ts` | `47 pass / 0 fail / 336 expect()`（含 3000×4 与 1500×192 基准） | 0 |
| `S diarization-api.test.ts structure-api.test.ts controller.test.ts i18n/voice.test.ts` | `105 pass / 0 fail / 965 expect()` | 0 |
| `B voice-draft-store.test.tsx voice-draft-controller.test.tsx voice031-mode-store.test.tsx voice031-panel.test.tsx voice031-session-controller.test.tsx voice031-session-view.test.tsx voice031-richtext.test.tsx` | `262 pass / 0 fail / 8777 expect()` | 0 |
| `B voice031-fr-coverage.test.ts voice-fr-coverage.test.ts` | `12 pass / 0 fail / 23 expect()`（031 7 + 030 5） | 0 |
| `B session-panel.test.tsx voice-panel.test.tsx voice-richtext.test.tsx voice-fr-coverage.test.ts` | `244 pass / 0 fail / 1835 expect()` | 0 |
| `B workspace-entry.test.tsx` | `278 pass / 0 fail / 856 expect()` | 0 |
| `O openhive-voice-structure.test.ts openhive-voice-structure-prompt.test.ts openhive-voice-structure-route.test.ts` | `98 pass / 0 fail / 569 expect()` | 0 |
| `O proofread 5 文件` | `49 pass / 0 fail / 163 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b`，无报错 | 0 |
| `cd packages/opencode && bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| `P`（Python 2pass 全量） | `65 passed in 0.82s` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：162 项静态断言` | 0 |
| `sh -n` entrypoint / nginx entrypoint / check.sh | 均无输出 | 0 / 0 / 0 |
| `B` e2e：`chromium-voice` `voice031-three-modes.spec.ts` + `document-voice.spec.ts`（假 STT/LLM） | `36 passed (1.4m)`（首次运行暴露段落 `formatted+同文` 语义回归，修复后重跑通过） | 0 |
| 根 `bun run lint` | `Found 8548 warnings and 1 error.`（约 39.5s/4753 files）；唯一 error 仍为预存 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179` 的 `'\200B'` 八进制转义（自基线未改、非 031 范围）；Fix Wave 改动的 8 个生产文件 scoped lint：`61 warnings / 0 errors` | 1（预存） |

**仍未跑（TDD-009 登记）**：目标机真实 nginx `/stt/diarization/` 运行期与限流/保护矩阵（G-06）、真实只读缓存 cam++ 加载（G-07）、真实 2h 音频 CPU/内存/停止耗时（G-01）、真实中文审讯样本归属/事实人工抽查（G-02/G-03）、真实 LLM 质量（G-04）、目标机 Docker/compose/11 项矩阵/回滚（G-05）。

## 6. 评审 Review Fix Round 2（2026-12-27，C1 + I1）

> 完整报告：`.superpowers/sdd/review-fix-backend-report.md`（不入库）。命令均带 `timeout`；未运行根 `bun test`、未执行 `bun install`、未推送；`bun.lock` 未变。nginx 仅静态验证，运行期仍「未跑（目标机）」。

### 6.1 RED / GREEN / MUTATION

- **C1：nginx `/stt/diarization/` 同源 GET 403**
  - RED：先改 `deploy/voice/assert-assets.ts`（要求 `/stt/diarization/` 不得含 `$voice_origin_ok`/`return 403`，并新增 README 说明断言）→ `timeout 120 bun deploy/voice/assert-assets.ts` 退出 1：`FAIL ...不设 Origin 403 门`、`FAIL README ...同源 GET`、`断言失败：2 项（通过 162 项）`。
  - GREEN：移除 `voice.conf.template` 中 `/stt/diarization/` 的 `if ($voice_origin_ok = 0) { return 403; }`，保留 auth_request/auth_request_set/内部 Bearer/独立限流/审计/位于 `/stt/` 之前；更新 README/契约/quickstart → 同命令 `全部通过：164 项静态断言`（退出 0）。`sh -n deploy/voice/entrypoint.sh`、`sh -n deploy/voice/nginx/entrypoint.sh` 均退出 0。
  - MUTATION：在 `/stt/diarization/` 加回 `if ($voice_origin_ok = 0) { return 403; }` → `assert-assets` 退出 1：`断言失败：1 项（通过 163 项）`（no-Origin 断言红）；还原后复跑 164/164。
  - 语义：浏览器同源 `fetch(GET, credentials:"same-origin")` 不发送 `Origin`（仅 Referer），只读已鉴权 GET 不设 Origin 门；`/stt/` WS 握手的 Origin 403/auth/单连接限流断言原样保留。
- **I1：FR-019 事实校验漏检与误拒**
  - RED：新增探针用例（`openhive-voice-structure.test.ts` 导出 `抽取否定确定性表达`/`抽取时间令牌`、裸没+说/拿、中文时刻/固定日期词、有+一个人↔有人、glossary 人名/地名/单位、record 探针；`-route.test.ts` 成功路径探针）→ `O structure/route/prompt` 退出 1：route 探针 `Expected: "failed"/"fallback", Received: "ok"/"qa"`；纯函数文件因新导出缺失报 `Export named '抽取否定确定性表达' not found`（功能缺失）。
  - GREEN：实现动词表（基础形+过屈折形最长优先、固定短语掩码）、中文时刻/固定日期词抽取与双向比对、`有+一个` 存在量词跳过（只有/共有/各有/均有/都有保留）→ `O structure/prompt/route` 退出 0：`108 pass / 0 fail / 656 expect()`；`O proofread 5 文件` 退出 0：`49 pass / 0 fail / 163 expect()`；`cd packages/opencode && bun run typecheck` 退出 0（`$ tsgo --noEmit`）。
  - MUTATION（均还原后复跑 108 pass）：① `否定基础动词` 删「说/拿」→ `83 pass / 4 fail`；② 中文时刻正则 `(点钟|点|时)` 改 `(点钟)` → `83 pass / 4 fail`；③ `有+一个` 跳过分支加 `&& false` 禁用 → `85 pass / 2 fail`。
  - 边界（如实）：任意自由文本人名/地名/单位名仅在配置进专名词表（`OPENHIVE_VOICE_GLOSSARY` 或请求 `glossary`）时受确定性校验；离线不做自由文本中文 NER/新事实语义推断，由提示词+人工抽查兜底（spec Clarifications / G-11）。

### 6.2 门禁记录

| 命令（worktree 内） | 实际输出 | 退出码 |
|---|---|---|
| `cd packages/opencode && timeout 240 bun test ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-prompt.test.ts ./test/server/openhive-voice-structure-route.test.ts` | `108 pass / 0 fail / 656 expect()`（3 文件） | 0 |
| `cd packages/opencode && timeout 240 bun test ./test/server/openhive-voice-proofread*.test.ts`（5 文件） | `49 pass / 0 fail / 163 expect()` | 0 |
| `cd packages/opencode && timeout 300 bun run typecheck` | `$ tsgo --noEmit`，无报错 | 0 |
| `timeout 120 bun deploy/voice/assert-assets.ts` | `全部通过：164 项静态断言` | 0 |
| `sh -n deploy/voice/entrypoint.sh` / `sh -n deploy/voice/nginx/entrypoint.sh` | 均无输出 | 0 / 0 |

**仍未跑**：目标机 nginx 运行期（`nginx -t`、无 Origin 同源 GET 返回 200/404、WS 关闭期间并发查询不 429、真实 429/保护矩阵、`check.sh` 11 项）记「未跑（目标机）」（G-06）；任意自由文本专名 NER/语义新事实不做（设计边界，G-11）。
