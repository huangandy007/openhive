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


## 7. 真实样本修复轮（2026-12-28：双人模式原始转写/聚类/整理/同时说话）

> 样本：`d:/project/study/openhive/tmp/stt-servers-voices/12月28日 刘承.m4a`（58.517s）。真实 8002 会话 `9ff8fe16-…` 暴露：短段离线解码丢上下文（集火/我现在还没必要）、低能量尾段「啊。」抢第二说话人簇、逐轮校对无相邻上下文、同时说话无检测/无段内拆分入口。命令均带 `timeout`；未动运行中的真栈 8002/3010、未改 `D:/openhive-stack-state`；真实链路回放用临时 8003（用完已停）。

### 7.1 RED / GREEN / MUTATION

- **STT 2pass（`deploy/voice/stt/2pass`）**
  - RED：新增 `tests/test_voice_quality_fixes.py` 10 例（rmsDbfs、speakerStability、短句上下文+时间戳剥离、无时间戳回退、上下文尾缓冲有界、手动标点、无 fsmn-vad/队列配置）→ 修复前 `7 failed / 1 passed`（缺字段/上下文/标点/配置不匹配）；补标点两例后再次 RED `2 failed`（无 fsmn 时 punc 未生效）。
  - GREEN：`PYTHONPATH=D:/stt-server/src PYTHONUTF8=1 pytest tests -q` → `76 passed in 0.93s`。
  - MUTATION（均还原复跑 76 passed）：① 禁用短句上下文（`use_context = False`）→ `3 failed`；② 禁用 `_punctuate` → `2 failed`；③ 禁用 `extract_details` stability → `1 failed`。
  - 语义：`vad_model: null` 去掉二次 VAD（保留 `_punctuate` 手动调 ct-punc）；短于等于 4s 的段用 4s 滚动 PCM 尾缓冲做上文解码并用 token timestamp 剥离上文；每段记录 `rmsDbfs`，≥4s 且 3 个等分块都有语音时记录 `speakerStability`（最小两两余弦，fail-open）；`audio_queue_chunks` 256→1024。
- **前端聚类/拆分/校对上下文（`packages/app`）**
  - RED：聚类夹具（合成 6 维复现真实相似度结构：A{1,4} 组内 0.646、B{2,3,5,6} 组内 0.93+、A↔B≈0.55、低能量 seg7、短 390ms 段、stability 0.2 混合段）与 `textOffset` 单段拆分、controller/UI、逐轮校对上下文共新增 9 例 → 修复前对应断言红（噪声段抢簇、混合段高置信、`result.segments` 缺失、请求无 context、UI 无 `text:3` 选项）。
  - GREEN：
    - `timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts <9 个 voice031/diarization 文件>` → `267 pass / 0 fail / 9422 expect()`；
    - `timeout 240 bun test --conditions=solid ... src/voice src/center/views/richtext` → `337 pass / 0 fail / 1609 expect()`（17 文件）；
    - `timeout 300 bun run typecheck` → `$ tsgo -b` 无报错。
  - MUTATION（均还原复跑绿）：① `不参与聚类核心` 恒 false → cluster 文件 `3 failed`（低能量/过短/stability 混合三例）；② 校对上下文改为 undefined → controller 文件 `2 failed`（相邻上下文/截断两例）。
  - 语义：缺 embedding/低能量（rmsDbfs≤-45）/过短（<800ms）/speakerStability<0.5 的段不参与聚类核心，按时间最近归簇并标 low；`拆分说话人` 新增 `textOffset`（按字符占比切段/估算时间）并返回 `segments`；UI 拆分点增加轮次原文标点后的 `text:<offset>`；对话逐轮 `contextBefore/contextAfter` 取相邻轮次原文（各截断 300 字，前文取尾/后文取头）。
- **真实回放（临时 8003，更新后 2pass）**
  - `liucheng.wav` 58.517s 流式回放：`audio_seconds=58.517`、**0 次 `audio.dropped`**；输出 `呃，沙市沙市1个民房起火。`（原「集火/救火」）与 `火现在还没灭，但是火势…`（原「我现在还没必要」）；
  - 8 段质量字段：seg-4 `rms=-24.7/stability=0.642`、seg-6 `-26.0/0.748`、seg-7 `-25.9/0.196`（疑似含对方「哦好的」→标低置信）、seg-8 `rms=-38.2/dur=390ms`（过短→不入核心）；前端 `聚类说话人` 实跑得到 2 说话人、seg-7/seg-8 低置信；**未自动分离真实同时说话**（031 范围外，保留低置信+手动段内拆分）。
  - 已知残余：真实麦克风采集音频仍可能把「搞不蛮清/抓肉/扛腊肉」等识别错；段内拆分在设置 correctedText 后会使受影响轮次校对重置；时间戳仍是 ingest 近似。

### 7.2 本轮门禁

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `P` `cd deploy/voice/stt/2pass && PYTHONPATH=D:/stt-server/src PYTHONUTF8=1 pytest tests -q` | `76 passed in 0.93s` | 0 |
| `B` 9 个 voice031/diarization 测试文件（browser + happydom + solid-jsx） | `267 pass / 0 fail / 9422 expect()` | 0 |
| `B` `packages/app` unit-mode `src/voice src/center/views/richtext`（solid） | `337 pass / 0 fail / 1609 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b` 无报错 | 0 |
| `bunx oxlint` 5 个改动生产文件（根目录） | `Found 65 warnings and 0 errors` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：164 项静态断言` | 0 |
| 临时 8003 回放 `liucheng.wav` | `SESSION summary audio_seconds=58.517`、无 `audio.dropped`；关键句「起火/火现在还没灭」 | 0 |


## 8. 用户复测反馈轮（2026-12-29：空段抢簇 + 语气词残留）

> 复测环境确认：内核 4711 08:07:55 启动、前端 3010 08:08:51 启动、STT 8002 08:07:57 启动（外层启动 shim 已将 `--config` 重写到仓库最新 `deploy/voice/stt/2pass/configs/2pass.yaml`）；08:12 会话 `dd9a56da-…` 已带 `rmsDbfs`/`speakerStability`，确认跑上一轮最新代码。

### 8.1 RED / GREEN / MUTATION

- **说话人分不开（08:12 会话 seg-8 空文本段抢第二簇）**
  - 证据：`dd9a56da…` 8 段中 seg-8 `dur=2010ms / rms=-36.3 / text="" / embedding 与所有人正交`；旧过滤只拦 rms≤-45、dur<800ms、stability<0.5，seg-8 通过并独占第二簇，其余 7 段全归说话人1。
  - RED：Python 新增空 final 文本不写会话表用例；前端聚类新增空文本段/纯语气词段夹具 → 修复前红。
  - GREEN：后端 final 文本无字母/数字/汉字时不 append 段；前端聚类在有其它有文本候选时排除空文本/纯语气词段（全空时回退旧行为保持既有空文本用例），仍按时间最近低置信归属；真实 08:12 会话 JSON 重算 → 说话人2={seg1 low, seg2 问「哪里又发生了火灾」, seg5 问「什么原因」}，说话人1={seg3/4/6 回答, seg7 low 混合, seg8 low 空段}。
  - MUTATION：去掉后端 `_has_text_content` 守卫 → Python 1 failed；去掉前端 `文本候选` 过滤 → cluster 2 failed；均还原复跑绿。
- **语气词残留（嗯/啊/哦/额/呃）**
  - RED：`清理语气词` 及 proofread 集成、提示词契约、controller 空校对结果用例先红（导出缺失/断言不符）。
  - GREEN：
    - `voice-proofread.ts` 新增确定性 `清理语气词`：删除独立/连续重复语气词（嗯/呃/额/哦/噢/喔/唉/哎/诶/啊/呀）、句末语气词与「好的好的」类提示词约束；保护「金额/名额/余额」等词中的「额」；全语气词文本返回空串；
    - 提示词规则 15 + 对话整理规则明确必须删除；controller 接受 `corrected=true, text=""` 的已清理轮次（空白 `"   "` 响应仍按失败），原始层插入跳过空轮；
    - 前端 `纯语气词段` 不参与聚类核心，低置信归时间最近簇（§9 已改为有有效 embedding 时按中心化相似度归属）。
  - MUTATION：禁用 proofread 的 `清理语气词` 调用 → proofread 集成 1 failed；回退 controller 空文本分支 → controller 1 failed；均还原复跑绿。
- **残余边界**：确定性清理不处理「沙市沙市/了了/到到场」等复词（交给提示词模型）；整轮空文本卡片在原始层仍占一行时间/说话人（插入文本已跳过）；当前运行中的内核/8002 是本轮改动前启动的旧进程，需重启后真栈才加载新代码。

### 8.2 本轮门禁

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `P` `deploy/voice/stt/2pass`: `PYTHONPATH=D:/stt-server/src PYTHONUTF8=1 pytest tests -q` | `77 passed in 1.00s` | 0 |
| `O` 8 个 `openhive-voice-proofread*.test.ts` + `openhive-voice-structure*.test.ts` | `199 pass / 0 fail / 1016 expect()` | 0 |
| `cd packages/opencode && bun run typecheck` | `$ tsgo --noEmit` 无报错 | 0 |
| `B` 9 个 voice031/diarization 测试文件（browser + happydom + solid-jsx） | `270 pass / 0 fail / 9445 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b` 无报错 | 0 |
| `cd packages/app` unit-mode `src/voice src/center/views/richtext` | `339 pass / 0 fail / 1626 expect()`（17 文件） | 0 |
| `bunx oxlint` 7 个改动生产文件（根目录） | `Found 66 warnings and 0 errors` | 0 |
| 真实 08:12 会话 JSON 重算 `聚类说话人` | `clustered 2`：s2={seg1 low, seg2, seg5}；s1={seg3, seg4, seg6, seg7 low, seg8 low} | 0 |


## 9. 用户反馈轮（2026-12-29：短接话分离 / 借鉴 pyannote-audio）

> 用户指出：说话人分离比上一轮好一些，但“说的不多的情况下另一人又接话”仍难分离正确；要求先学习本机 `D:/project/study/openhive/pyannote-audio-main` 再决定借鉴。
> 参考 pyannote 源码：`src/pyannote/audio/pipelines/clustering.py`（`filter_embeddings` / `assign_embeddings` / `AgglomerativeClustering` / `VBxClustering`）、`src/pyannote/audio/pipelines/speaker_diarization.py`（按 chunk/local speaker 提 embedding、聚类、`reconstruct`）、`src/pyannote/audio/core/plda.py` + `utils/vbx.py`（x-vector 变换：中心化/白化/LDA + PLDA）。

### 9.1 借鉴与取舍

- **借鉴 1（核心）**：pyannote 聚类前对 embedding 做 PLDA/x-vector 变换（含去均值/白化/LDA），并在 `BaseClustering.assign_embeddings` 中把所有 embedding（含未参与拟合的）按质心余弦归属。我们没有 cam++ 对应的预训练 `xvec_transform.npz` / `plda.npz`，因此采用无模型的**会话均值中心化 + 单位化**近似（去同一录音/麦克风的共模分量），聚类与质心归属都在中心化空间进行。
- **借鉴 2**：所有有效主维度 embedding（短段/空白/纯语气词/疑似混合等非核心段）一律按中心化余弦归属最近簇，仅缺 embedding/非法向量/低能量噪声回退时间最近；修复“短接话紧邻上一说话人时按时间最近必错”的问题。
- **借鉴 3**：不再一味用 800ms 硬切短段；400–800ms 短句可进入聚类核心（400–800ms 一律低置信），使“另一人只说一两句短话”也能形成自己的簇。
- **未照搬**：VBx/PLDA 软聚类（缺 cam++ 预训练变换与调参数据）、神经 segmentation/speech separation（本机无模型；单 VAD 段内完全重叠/抢话的自动拆分仍留待下一步词级对齐）、固定人数 preset 仍保留（对话=2/审讯=3 可配）。
- 文件：`packages/app/src/center/views/richtext/voice-speaker-cluster.ts`；契约同步 `contracts/stt-diarization.md`、`contracts/voice-ui-state.md`。

### 9.2 证据（真实样本 / 同录音标记切片）

- 取自 `liucheng.wav`（与 08:12 会话同一录音）的说话人标记切片（A=提问者、B=回答者；含 0.5–0.8s 短切片）：原始余弦平均连接准确率 `0.58`，中心化后 `0.92`；真实 08:12 会话 core5 同人/异人余弦均值差 `0.257 → 0.758`；`session-9ff8fe16` 含尾段“啊。”时原始余弦把 6 段并成 1 簇（该尾段单独成簇），中心化后稳定分出 A{seg1,seg4,seg7}/B{seg2,3,5,6}。
- 旧实现复现场景（用实际 `聚类说话人` 跑）：A 有 2 段长句 + B 只有 4 段 0.5–0.8s 短接话 → 旧逻辑仅 1/4 B 正确（B_s2 成 s2，其余并入 A）；A 有 2 段 + B 仅 1 段 500ms → 旧逻辑把 B 排除核心、强制 K=2 把 A 两段拆成两个说话人。新实现：前者 4/4 正确，后者 A 全归 s1、B 单独 s2 低置信；真实 08:12 会话 JSON 重算 `clustered 2`：s2={seg1 low, seg2 high, seg5 high, seg8 low}，s1={seg3 high, seg4 high, seg6 high, seg7 low}。
- **RED**：新增 3 条用例 + 更新纯语气词段归属断言（`voice031-speaker-cluster.test.ts`）→ 修复前 `31 pass / 4 fail`（中心化共模夹具把 B1 混入 A；短接话被时间最近归 A；600ms 短句被 800ms 切掉致 A 被拆；纯语气词段按时间归 B 而非按 embedding 归 A）。
- **GREEN**：`voice031-speaker-cluster.test.ts` → `35 pass / 0 fail / 470 expect()`。
- **MUTATION**（均还原）：
  - M1 关闭会话中心化（居中向量直接返回原始向量）→ `1 failed / 34 pass`（中心化共模夹具红）；
  - M2 关闭非核心段相似度归属（改回时间最近）→ `2 failed / 33 pass`（短接话 + 纯语气词归属红）；
  - M3 核心时长阈值改回 800ms → `1 failed / 34 pass`（600ms 短句用例红）；
  - M4 去掉 400–800ms 低置信时长守卫 → `1 failed / 34 pass`（600ms 短句置信红）。

### 9.3 本轮门禁

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `B` 9 个 voice031/diarization 测试文件（browser + happydom + solid-jsx） | `273 pass / 0 fail / 9469 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b` 无报错 | 0 |
| `bunx oxlint` 7 个改动生产文件（根目录） | `Found 81 warnings and 0 errors` | 0 |

> 本轮仅改前端聚类/契约文档；后端 Python 与内核代码未改。前端 Vite 3010 刷新页面即加载新代码，无需重启内核/STT。残余边界见 §9.1：单个 VAD 段内两人完全重叠/连续抢话仍不自动拆分（`speakerStability` 低置信 + 手工 `textOffset` 拆分）；纯语气词/空白/极短 <400ms 段仍不入核心；对话模式仍按预设强制 2 簇（单人录音会拆成 2 簇）。


## 10. 前端交互优化轮（2026-12-29：先选模式再录音 / 停止后列表滚动）

### 10.1 需求与实现

- **先选模式再开始录音**：编辑态此前只显示 `document-voice-entry`「🎤 语音输入」，点击即按默认 `dictation` 起录；用户要双人对话/多人审讯只能先停录再切模式。现在 `DocumentVoice` 收起态入口区直接展示 `document-voice-mode-select` 三模式按钮（默认单人口述），可先选模式；再点入口才按所选模式开始录音（无草稿时展开 + 起录，有草稿时只展开）；收起态也显示未插入草稿切换被拒提示 `document-voice-mode-hint`。展开面板内模式选择保持不变；右栏 025 隔离不变（仍无模式选择）。
- **停止后识别内容垂直滚动**：`document-voice-raw-view` 与 `document-voice-record-view` 增加 `max-h-[40vh] overflow-y-auto pr-1`，长对话/整理块列表在面板内垂直滚动，不再被裁切到只剩几条。
- 文件：`packages/app/src/center/views/richtext/voice-panel.tsx`、`packages/app/src/center/views/richtext/voice-session-view.tsx`；契约同步 `contracts/voice-ui-state.md`。

### 10.2 RED / GREEN / MUTATION

- **RED**：修改/新增用例（收起态出现模式选择、收起态先选双人对话再点入口以对话模式起录、收起态草稿切换提示、原始/整理层滚动容器类）→ 实现前 3 个文件 `82 pass / 6 fail`。
- **GREEN**：3 个文件 `88 pass / 0 fail / 2288 expect()`。
- **MUTATION**（均还原）：
  - M5 去掉收起态 `{模式选择区()}` → `5 failed / 40 pass`（panel + richtext 收起态/先选模式/入口建连用例红）；
  - M6 去掉收起态 `{模式提示区()}` → `1 failed / 22 pass`（收起态草稿切换提示红）；
  - M7 去掉原始/整理层 `overflow-y-auto` → `1 failed`（垂直滚动容器用例红）。

### 10.3 本轮门禁

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `B` 9 个 voice031/diarization 测试文件（browser + happydom + solid-jsx） | `276 pass / 0 fail / 9507 expect()` | 0 |
| `B` 6 个 voice 面板/富文本/生命周期测试文件（含 030 `voice-panel.test.tsx`） | `168 pass / 0 fail / 3392 expect()` | 0 |
| `B` 右栏隔离 2 个 `session-panel` 用例 | `2 pass / 0 fail / 342 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b` 无报错 | 0 |
| `bunx oxlint` 8 个改动生产文件（根目录） | `Found 81 warnings and 0 errors` | 0 |

> 本轮仅改前端组件/样式与契约/测试；Vite 前端刷新即生效，无需重启内核/STT。happy-dom 只断言滚动容器类名与模式流程；真实浏览器里的滚动条视觉与布局几何需刷新页面目视确认（未做真浏览器几何探针）。未提交、未推送。


## 11. 说话人分离升级：pyannote 启发 + 后端混合分离（2026-12-29）

### 11.1 背景 / 调研证据（CPU，无需 GPU）

- 下载模型到 `D:/stt-server/models/openhive-diarization/`（公共镜像 / HF，不入 git）：WeSpeaker ResNet34（约 26.6MB，CC-BY-4.0，与 `pyannote/wespeaker-voxceleb-resnet34-LM` 权重逐元素一致）、PLDA (`plda.npz` / `xvec_transform.npz`，约 0.3MB，CC-BY-4.0)、community-1 分割/embedding 权重（约 33MB）。环境 `pyannote.audio 4.0.4` + `torch 2.10 CPU`。
- 官方样例 `pyannote-audio-main/src/pyannote/audio/sample/sample.wav`（30s 有 RTTM）：community-1 管线输出与标注基本逐段一致，证明权重/环境正常；CPU 推理 `9.3s`（RTF≈0.31）。
- 真实 `liucheng.wav`（58.5s，2 人交替 + 短接话）：community-1 自动把几乎全部语音判为 `SPEAKER_00`（仅 4 处重叠碎片为 `SPEAKER_01`），强制 `num_speakers=2` 只按时间切成两半；3.1 风格管线（segmentation-3.0 + WeSpeaker + AHC）同样失败。结论：直接套完整 pyannote 分割模型在本场景不可用。
- 改用 **WeSpeaker 滑窗 embedding + PLDA + VBx** 后，`liucheng.wav` 自动得到 2 人且能把「什么原因？起火的？」「火灭了吗？」等短句从长回答中分出；`王兴宇` 等录音同样 2 人。CPU 全流水线（community-1）22s/58.5s（RTF≈0.38），滑窗 embedding 冷启 9.35s / 热启 2.33s（58.5s 音频，RTF≈0.04，99 窗）。

### 11.2 实现（后端混合分离 + 前端消费）

- `deploy/voice/stt/2pass/speaker_diarization.py`（新）：`build_window_slices`（1500ms/500ms 滑窗，短段整段一窗、低能量过滤）、`PldaVbxClusterer`（纯 numpy PLDA 变换 + VBx EM；与 pyannote 参考实现输出一致；VBx 自动人数与预设不一致时退回确定性 KMeans 强制人数）、`reconstruct_speaker_turns`（三角权重聚合 + Viterbi + 短轮合并）、`build_word_spans`（把 ASR token 时间戳对齐到最终文本字符跨度）、`split_segments_by_turns`（按词级时间戳切分跨说话人段，标点归前词）、`DiarizationEngine` / `LazyHybridDiarizer`（懒加载，任何失败 fail-open）。
- `deploy/voice/stt/2pass/wespeaker_model.py`（新）：独立 WeSpeaker ResNet34 推理（不依赖生产镜像未安装的 pyannote.audio）；与 pyannote 输出逐元素 `max diff = 0.0`。
- `diarization.py`：会话表新增 `append_windows`（最多 20k 窗）、`append_segment(words=...)`、`set_speaker_diarizer`；`snapshot(session_id, num_speakers=...)` 在锁外执行混合分离并输出 `speakerDiarization`（`speakers` + 覆盖全部返回段的 `assignments`）；失败/缺资产保持旧形状；内部 `words` 不下发。HTTP 中间件解析 `GET .../sessions/{id}?speakers=N`（1–8，非法忽略）。
- `stt_2pass.py`：`TwoPassStream.finalize` 并行执行离线解码（新增 `_offline_decode_with_tokens`，保持既有 `_offline_text*` 兼容）、cam++ embedding、混合滑窗 embedding；写入段 `words` 与窗口；`TwoPassBackend` 新增 `diarization_model`/`diarization_model_dir`/`diarization_plda_dir`/`diarization_window_ms`/`diarization_hop_ms`/`diarization_min_turn_ms` 选项并解析本地资产（缺失 fail-open）；`configs/2pass.yaml` 默认 `diarization_model: wespeaker`、1500/500/600。
- 前端：`diarization-api.ts` 解析可选 `speakerDiarization`（分段覆盖/置信/关系严格校验）+ `speakers` 查询参数；`voice-draft-controller.ts` 优先使用后端分配（跳过前端聚类，低置信传递），覆盖不完整回退 `聚类说话人`。
- 部署资产：`MODELS.md`、`models.sha256.example`、`assert-assets.ts`（新增 2pass 文件读取与 `diarization_model` 配置断言，共 165 项静态断言）；本地模型缓存已放置 `D:/stt-server/models/openhive-diarization/{wespeaker,plda}`。

### 11.3 真实回放（临时 8003，CPU，真实模型 + 真实 2pass WS 链路）

- `liucheng.wav`（58.5s，实时速率 1.0 回放）：`8 finals / 14 segments / 2 speakers`；后端按词级时间戳切出并分配：
  - s2（问/接话）：`那个哪里又发生了火灾啊？`、`没问题吧，`、`什么原因？起火的？`、`是扛腊肉吧。`、`火灭了吗？`
  - s1（回答）：`那个哎哎。`、`沙市沙市1个民房起火。`、`没有人员被困。然后现在是消防已经到场了……`、`呃，原那个杂物啊……`、`又`、`对，估计是这个哦……`、`火现在还没灭，但是火势是减小了……`
  - 已知残余：`呃，`（7.0-7.6s）被边界切到 s2；`哦，好的好的` 仍留在 s1 未单独分出；边界为 1.5s 滑窗平滑结果（±1s）。
- `12月14日 王兴宇.wav`（56.3s，实时回放）：`3 finals / 13 segments / 2 speakers`，按轮次交替（与滑窗原型一致）；短边界文字切分粒度偏粗，后续词级对齐阶段继续打磨。
- 前端真实解析器消费 8003 实际响应：`createDiarizationApi().session("replay-hybrid-2",{speakers:2})` → `ok`，14 段 + `speakerDiarization`（2 speakers / 14 assignments 全部覆盖）。

### 11.4 RED / GREEN / MUTATION

- **RED**：新增 Python 核心/注册表/流测试与前端 API/控制器测试先行；前端 3 个新用例红（非法 `speakerDiarization` 未拒绝、合法字段/查询参数未透传、控制器未走后端分配），随后全绿。
- **GREEN**：Python `98 passed`；前端 9 文件 `281 pass / 0 fail / 9529 expect()`。
- **MUTATION**（均还原）：
  - M8 `stt_2pass` 不传 `words` → stream 测试 `1 failed / 3 passed`；
  - M9 关闭强制人数 KMeans 回退 → `1 failed / 8 passed`；
  - M10 registry 跳过 diarizer → registry + middleware `4 failed / 28 passed`；
  - M11 中间件忽略 `speakers` 查询参数 → middleware `1 failed / 25 passed`；
  - M12 前端解析器忽略 `speakerDiarization` → API `2 failed / 13 passed`；
  - M13 控制器忽略后端分配 → controller `1 failed / 1 passed`；
  - M14 API 丢弃 `?speakers=` → API `1 failed / 14 passed`。

### 11.5 本轮门禁

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `P` `deploy/voice/stt/2pass`: `PYTHONPATH=D:/stt-server/src;. PYTHONUTF8=1 pytest tests -q` | `98 passed in 2.49s` | 0 |
| `B` 9 个 voice031/diarization 测试文件（browser + happydom + solid-jsx） | `281 pass / 0 fail / 9529 expect()` | 0 |
| `B` 030 面板/富文本/生命周期 + 右栏隔离（过滤用例） | `9 pass / 0 fail / 402 expect()` | 0 |
| `cd packages/app && bun run typecheck` | `$ tsgo -b` 无报错 | 0 |
| `bunx oxlint` 5 个改动前端生产文件（根目录） | `Found 81 warnings and 0 errors` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：165 项静态断言` | 0 |
| 临时 8003 真实回放（liucheng / 王兴宇） | 均 2 speakers；liucheng 14 段、王兴宇 13 段；前端解析器消费成功 | 0 |

> 残余/未验：尚无人工标注 ground truth，当前为真实回放 + 语义核对；边界精度受 1.5s 窗限制，`呃`/句首短语气词可能切到相邻说话人，个别短轮会被平滑合并/切分；长句内极端短附和（<1s）仍可能漏检；2 小时真实验收与目标机部署（真实镜像内加载 WeSpeaker/PLDA、模型哈希清单）未跑。当前真栈 8002/内核为旧进程，需重启 8002 加载新 2pass 代码与模型资产后才能在前端验证；前端刷新加载新解析器。

## 12. 切点首字归属修复：标点回吸（2026-12-29）

### 12.1 现象与根因

- 用户实测转写出现切点晚一个字：`…十三皇子。陛` | `下再问100遍…`、`…由着你？既` | `然父子…`、`…厌弃皇家，朕` | `便让你…`。
- 根因：`split_segments_by_turns` 按每个 ASR 字 token 的时间区间与 turn 取最大重叠直接归属；turn 边界来自 1.5s 滑窗 / 500ms hop / 250ms 帧 + Viterbi 平滑，天然有几个字的时间误差（±几百 ms）。当估计边界晚落一个字，标点后的首字就会被分给上一说话人。
- 复现（单测合成 token）：`朕恢复玉牒。陛下再问` + turn 边界 620ms（字步长 100ms）→ 实际输出 `['朕恢复玉牒。陛', '下再问']`，与用户反馈形态一致。

### 12.2 修复

- `speaker_diarization.py` 新增 `_has_punctuation_between` / `_snap_group_boundaries`：分组后，对每个 speaker 切换点向前查看最多 `DEFAULT_BOUNDARY_SNAP_TOKENS=3` 个 token，在 `DEFAULT_BOUNDARY_SNAP_MS=800ms` 内选择距原始切换时间最近、且与前词之间存在标点/符号间隙的词边界；只向前吸附（不抢下一说话人的句首词）。无标点切点保持原样。
- 契约同步：`contracts/stt-diarization.md` §1。

### 12.3 RED / GREEN / MUTATION

- **RED**：`test_split_segments_by_turns_snaps_late_turn_boundary_to_preceding_punctuation` → `1 failed, 1 passed`，失败实得 `['朕恢复玉牒。陛', '下再问']`。
- **GREEN**：`tests/test_speaker_diarization.py` → `11 passed`；全量 2pass → `100 passed in 2.45s`。
- **MUTATION**（已还原）：删掉 `groups = _snap_group_boundaries(text, groups)` → 新用例 `1 failed / 10 passed`（同样红在 `朕恢复玉牒。陛`）。
- **同类落点 grep**：`split_segments_by_turns` 仅由 `diarization.py` registry 调用；前端/内核无词级文本切分逻辑，`charStart/charEnd` 仅在本文件与 registry 输入清洗使用。

### 12.4 门禁与残余

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `P` `deploy/voice/stt/2pass`: `PYTHONPATH=D:/stt-server/src;. PYTHONUTF8=1 pytest tests -q` | `100 passed in 2.45s` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：165 项静态断言` | 0 |

> 本轮只修“标点后首字归属”；用户贴的转写中 16–37s / 37–58s 仍把多句不同角色合并为同一人（含「来人！奴才在」「该当死罪」「陛下，赵警元…」），属于说话人轮次漏检/人数不足（若音频实际 >2 人却在双人模式强制 K=2 会合并），不是单字吸附能解决的。未拿到该段原始录音/会话，未做该录音真机回归；需重启 8002 后再实测。未提交、未推送。

## 13. 复杂双人剧集转写的转换修复（2026-12-29）

### 13.1 真实会话取证（8002，session `479052b7-ed4f-4d0b-9b16-c1e073b6ab27`）

- 42s 录音、5 个 final；`seg-2` 为 3.28–33.28s（正好 30s，`max_utterance_ms=30000` 强制切分），能量 VAD 全程未检测到 800ms 静音（背景音/BGM 使能量高于 -40 dBFS）。
- 会话查询 `?speakers=2` 把 `seg-2` 及后续段切成 12 段，出现：
  - `野`（s1，32.39–32.59）| `兽若来。`+`该跑的不是我。`+`这里便是我下1个落脚点吗？`+`倒是比冷宫要好上不`（s2，32.59–39.40）| `少。`（s1，39.40–41.18）；
  - 同一会话 `?speakers=3` 时 `兽若来…不少。` 单独成簇 `s3`，说明 `?speakers=2` 的强制 KMeans 把长句并入了另一说话人；
  - 部分子段丢失 `embedding` 等原段字段（split 分支只构造了 id/startMs/endMs/text）。
- 文本侧：`to_arabic` 把「上一个守北门的」「下一个落脚点」改成「上1个」「下1个」。

### 13.2 本轮修复

- `speaker_diarization.py` 新增 `filter_windows_by_word_overlap`：按 ASR 词时间戳合并语音区间，聚类前丢弃与语音重叠 <200ms 的静音/BGM 窗口；无词段保留自身窗口；无词/全被过滤时 fail-open 返回原窗口。`diarization.py` snapshot 在调用 diarizer 前应用。
- `split_segments_by_turns` 的 split 子段改为保留原段其余字段（`**base`，仅覆盖 id/startMs/endMs/text，`words` 仍不下发）。
- `zh_numbers.py`：`一+个` 前接 `上下第另每某这那同单逐` 等序数/指代词时保持汉字「一个」；计数「一个」仍转「1个」。
- 评估但未改：Silero VAD（本机下载 `silero_vad.onnx`）在 `liucheng`/`王兴宇`/`刘翠兰` 上对比能量 VAD：阈 0.5/静音 800ms 时 utterance 反更少（liucheng 8→5，刘翠兰 8→6），`王兴宇` 仍顶到 29.9s 上限；故保留 2pass 现有能量 VAD 配置，不盲切。

### 13.3 RED / GREEN / MUTATION

- **RED**：新增 4 条用例先行，实得 4 failed：子段丢元数据、窗口未过滤（diarizer 收到 3 窗而非 2 窗）、`上1个` 未保持、过滤后的 fallback 断言。
- **GREEN**：全量 2pass `102 passed in 2.42s`。
- **MUTATION**（均还原）：
  - M15 snapshot 改用未过滤窗口 → registry 过滤用例 `1 failed`；
  - M16 split 子段去掉 `**base` → 元数据用例 `1 failed`；
  - M17 关闭序数「一个」例外 → 数字规范化用例 `1 failed`。
- 真实回放（临时 8003，`12月28日 刘承 2.wav` 11s，速度 1.0）：3 finals / 3 segments / 1 speaker，`ERRORS 0`，会话响应正常。

### 13.4 门禁与残余

| 命令 | 实际输出 | 退出码 |
|---|---|---|
| `P` `deploy/voice/stt/2pass`: `PYTHONPATH=D:/stt-server/src;. PYTHONUTF8=1 pytest tests -q` | `102 passed` | 0 |
| `bun deploy/voice/assert-assets.ts` | `全部通过：165 项静态断言` | 0 |

> 残余：本机没有这段剧集录音，无法对 `?speakers=2` 的错误长句归属做改后真机对比；已针对“静音/BGM 窗口污染聚类”加词时间过滤，需要重启 8002 后重录同一段验证。若仍有长句归属错，请提供该 42s 录音文件以便离线复现转的 turn/gamma 并调聚类。`爱你。`「屋里野够来了」属 ASR 同音误识，未做规则硬改。未提交、未推送。
