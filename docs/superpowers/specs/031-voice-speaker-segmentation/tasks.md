---
description: "Task list for 语音转写说话人分离与分段（031）"
---

# Tasks: 语音转写说话人分离与分段（三模式）

**Input**: Design documents from `docs/superpowers/specs/031-voice-speaker-segmentation/`
**Prerequisites**: `plan.md`（必读）、`spec.md`（澄清后，FR-001..FR-030 / TDD-001..TDD-010）、`research.md`、`data-model.md`、`contracts/{stt-diarization,voice-structure-api,voice-ui-state}.md`、`quickstart.md`

**Tests**: 本 feature **强制 TDD**（见 `spec.md` Test-First Contract）。每条实现任务 MUST：先写会红的用例（用例标题含对应 `FR-NNN`）→ 确认失败原因是功能缺失 → 写最小实现到绿 → 做一次变异验证（拆掉关键改动，对应用例必须红并记录）；根目录 `bun test` 禁止，测试一律在受影响 package 内带 `timeout` 运行。Python 测试在 `deploy/voice/stt/2pass` 内用 `pytest` 并带 `timeout`。

**Organization**: 按 user story 分组（US1 P1 / US2 P1 / US4 P1 / US3 P2）；Setup/Foundational/Polish 不带 story 标签。共 **23 个主题任务**（横跨 Python STT、内核、前端、部署四端；按可独立测试的最小交付闭包合并极小改动，避免拆成碎片，不硬压到 18 条）。
**MVP**: 三模式核心（US1 单人口述分段 + US2 多人审讯双层 + US3 双人对话 + US4 长时/降级/隐私/回归）；反馈闭环/跨会话词表沉淀按 spec 后置。
**TDD 证据**：每个任务完成时记录红用例名（含 FR）、红灯输出摘要、绿灯命令、变异拆除点与变红用例；最终汇总到同目录 `tdd-evidence.md` 与运行报告，未跑真实 2h/真实样本/目标机部署逐项记「未跑」。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 不同文件、无未完成依赖，可并行
- **[Story]**: 所属用户故事（US1–US4）；Setup/Foundational/Polish 不带 story 标签
- 每条任务含：精确文件路径、明确入参/出参、先红测试点（含 `FR-NNN`）、验证命令
- 约定：新 031 前端测试统一前缀 `voice031-`（与旧 030 `voice-*.test.*` 覆盖守卫隔离）；后端新测试 `openhive-voice-structure*.test.ts`；Python 测试在 `deploy/voice/stt/2pass/tests/`

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: 把现有外层 `tools/stt-2pass` 项目定制迁入仓库（纯搬迁，行为不变），并准备三模式固定文案。

- [x] T001 迁移现有两遍 STT 启动层到仓库（纯迁移）：把外层 `D:/project/study/openhive/tools/stt-2pass/{stt_2pass.py,zh_numbers.py,configs/2pass.yaml}` 迁入 `deploy/voice/stt/2pass/`（含最小 `tests/test_legacy_import.py`：数字规范化/配置加载/模块导入），更新仓库内真栈/部署/文档引用路径（`deploy/voice/README.md`、相关 quickstart/脚本）；不改变现有 025/030 单人口述/两遍 STT 行为；外层旧目录不再作为源。**入参**：外层现有文件/config；**出参**：仓库内 `deploy/voice/stt/2pass` 可运行文件 + 路径引用更新 + 最小 Python 回归。验证：`cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q`；`bun deploy/voice/assert-assets.ts` 既有断言仍通过（新断言在 T005 加）。

- [x] T002 [P] 新增 031 前端固定文案与类型基础：在 `packages/app/src/i18n/en.ts`（英文占位）与 `zh.ts`（固定中文）增加三模式/状态/角色/按钮 key（如 `voice.mode.dictation`「单人口述」、`voice.mode.dialogue`「双人对话」、`voice.mode.interrogation`「多人审讯」、`voice.document.separating`、`voice.document.roleMapping`、`voice.document.rawView`、`voice.document.recordView`、`voice.document.dialogueSummary`、`voice.document.speakerRename`/`merge`/`split`、`voice.document.insertRaw`/`insertRecord`、`voice.document.separateUnavailable`、`voice.document.lowConfidence`、`voice.document.paragraphFailed`、`voice.document.recordFailed` 等；实际 key 以契约和实现为准），同步 `packages/app/src/i18n/voice.test.ts` 的 key 清单/数量与 en/zh 一致性断言；更新 `packages/app/src/voice/types.ts` 的必要共享类型仅作 031 公共类型出口（或引用 `voice-session-types.ts`），不破坏既有类型。**入参**：现有 voice i18n/types 机制；**出参**：en/zh key、更新后的 `voice.test.ts`、共享类型。验证：先改 `voice.test.ts` 期望与新增 `[FR-001][FR-021][FR-022]` 关键文案测试令其红，再补实现；`cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/i18n/voice.test.ts` 至绿。

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: STT 说话人元数据、部署配置、内核结构 API、前端会话纯逻辑/API/状态基础；**CRITICAL**：不完成本阶段，US1–US4 不得进入集成实现。

- [x] T003 新增 STT 会话元数据与查询通道（Python）：在 `deploy/voice/stt/2pass/diarization.py` 实现进程内会话表（`MAX_DIARIZATION_SESSIONS=64`、`MAX_SEGMENTS_PER_SESSION=20000`、`DIARIZATION_TTL_MS=30*60*1000`、段 `{id,startMs,endMs,text,embedding?}`、只存元数据不存 PCM）、ASGI 包装中间件读取 WS query `diarizationSession` 并经 contextvar 传入后续 stream、`GET /diarization/sessions/{sessionId}` 查询路由（返回 `{sessionId,segments}` / 404 `session_not_found`）、删除/过期清理；在 `deploy/voice/stt/2pass/tests/test_diarization_sessions.py`、`test_middleware_context.py` 写红→绿测试（会话隔离/TTL/上限/无会话不创建/contextvar 传递/查询形状/404）。**入参**：WS query `diarizationSession`、段记录/查询 `sessionId`；**出参**：会话注册表 + ASGI 中间件/路由 + 测试。验证：`cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 180 python -m pytest tests -q`。

- [x] T004 在 `deploy/voice/stt/2pass/stt_2pass.py` 与 `configs/2pass.yaml` 接入 `cam++` 段 embedding：懒加载 `cam++`（仅首个带 `diarizationSession` 的会话；无会话参数/单人口述/右栏不加载、不提取）；`TwoPassStream` 记录每 VAD 段的 `startMs/endMs`（由 `audio_time_ms` 与 PCM 长度）、在 executor 中提取 192 维 embedding、**在发出 final 事件前**把段追加到 T003 注册表（`text` 与实际发出文本一致）；embedding 失败/模型不可用 fail-open（段保留时间/文本，`embedding` 省略）；配置 `spk_model: cam++`、`limits.max_session_seconds: 10800`；在 `deploy/voice/stt/2pass/tests/{test_embedding_segment.py,test_2pass_config.py}` 写红→绿测试（假模型断言懒加载/段先于 final/时间换算/失败降级/无会话不提取）。**入参**：VAD 段 PCM/audio_time_ms/会话 ID；**出参**：段记录+embedding、配置契约、测试。验证：`cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 180 python -m pytest tests -q`（不加载真实大模型）。

- [x] T005 适配部署资产与静态断言：更新 `deploy/voice/entrypoint.sh`（模型校验后 exec 仓库 `deploy/voice/stt/2pass` 启动层）、`deploy/voice/docker-compose.yaml`（挂载 2pass 代码/配置；`STT__LIMITS__MAX_SESSION_SECONDS: "10800"`）、`deploy/voice/stt/openhive.yaml`（如保留为配置则同步长会话/2pass 指引）、`deploy/voice/MODELS.md` 与 `models.sha256.example`（补充 `cam++` 模型来源/许可/路径示例）、`deploy/voice/assert-assets.ts`（新增 2pass/cam++/长会话断言，保留既有安全断言）、`deploy/voice/README.md`；不派生新镜像、不改 `stt-server` 上游源码。**入参**：T001/T004 的文件与配置；**出参**：部署资产 + 静态断言通过。验证：`timeout 120 bun deploy/voice/assert-assets.ts`、`sh -n deploy/voice/entrypoint.sh`、`sh -n deploy/voice/nginx/entrypoint.sh`。

- [ ] T006 [P] 前端纯逻辑：新增 `packages/app/src/center/views/richtext/voice-session-types.ts`（`VoiceMode/SegmentRecord/SpeakerLabel/VoiceTurn/SilenceGap/VoiceRecordBlock/VoiceSessionDraft` 等契约类型）、`voice-speaker-cluster.ts`（确定性余弦平均连接层次聚类；dialogue=2、interrogation 默认 3/可配 2–4；缺 embedding/低置信标记；合并/拆分输入输出）、`voice-turns.ts`（同说话人连续段合并轮次、时间戳、沉默缺口 `SILENCE_GAP_MIN_MS`）；新增 `voice031-speaker-cluster.test.ts`、`voice031-turns.test.ts` 写红→绿测试（2/3/4 人夹具、缺 embedding/低置信、确定性、轮次合并/切换、沉默缺口、无伪造）。**入参**：segments/embedding/presetSpeakers/merge-split 指令；**出参**：speaker 分配+confidence、turns/silences 纯函数与类型。验证：`cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/center/views/richtext/voice031-speaker-cluster.test.ts src/center/views/richtext/voice031-turns.test.ts`。

- [ ] T007 前端接口客户端：新增 `packages/app/src/voice/diarization-api.ts` + `diarization-api.test.ts`（`GET /stt/diarization/sessions/{id}`、超时/非 200/形状非法失败语义、返回段数组）与 `packages/app/src/voice/structure-api.ts` + `structure-api.test.ts`（`/openhive/voice/paragraph` 与 `/openhive/voice/record` 请求/响应、timeout、fail-open、glossary 透传，复用 `proofread-api.ts` 的 fetch/timeout 风格与 `voice-session-types` 类型）；不复制校对客户端逻辑、不改 `proofread-api.ts`。**入参**：sessionId、文本/轮次/speakers/mode/模型/glossary；**出参**：上述 API 客户端与结果类型。验证：先写红用例覆盖路径/方法/body形状/超时/失败/形状；`cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/voice/diarization-api.test.ts src/voice/structure-api.test.ts` 至绿。

- [ ] T008 内核 `/paragraph` 与共享模型复用：新增 `packages/opencode/src/server/openhive/voice-structure.ts`（先实现 `POST /openhive/voice/paragraph`：输入 `{text, providerID, modelID, glossary?}`，输出 `{status:"formatted"|"unchanged"|"failed", text}`；复用 `voice-proofread.ts` 导出的 `建模型调用`/`整理专名词表`/`词表环境变量` 与模型解析/超时 fail-open；提示词只允许插段落分隔符并返回 JSON `{"text":"..."}`；后端严格验证只在原文基础上插入 `\n`，删除/改写/新增非换行字符即 failed 保原文）；在 `packages/opencode/src/server/routes/instance/httpapi/server.ts` 注册路由；新增 `packages/opencode/test/server/openhive-voice-structure.test.ts`（段落校验/纯函数/提示词/上下文/失败）与 `openhive-voice-structure-prompt.test.ts`（段落提示词契约）写红→绿。**入参**：校对后文本/provider/model/glossary；**出参**：校验后段落文本/状态与路由。验证：`cd packages/opencode && timeout 180 bun test ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-prompt.test.ts && timeout 300 bun run typecheck`。

- [ ] T009 内核 `/record` 对话/审讯结构与事实校验：在 `voice-structure.ts` 实现 `POST /openhive/voice/record`（请求 `{mode, speakers, turns, providerID, modelID, glossary?}`，复用 T008 模型辅助与词表；输出 `{status, blocks}`，块类型 `qa|dialogue|note|fallback`；提示词覆盖对话整理与审讯问答/复述确认归并/沉默不编造/不确定 `〔?原词〕`/不增事实；后端解析 + 块 schema + `sourceTurnIds` 存在性/角色校验 + 受保护事实校验（数字/日期/金额/账号/电话/证件号/编号/数量、专名词表、`〔?原词〕`、否定/确定性短语、来源不存在的新事实）+ 校验失败块转 `fallback`/整批失败 fail-open）；在 `packages/opencode/test/server/openhive-voice-structure.test.ts`（continue）与 `openhive-voice-structure-route.test.ts` 写红→绿（对话/审讯块、确认归并、事实校验放行/拒绝、fallback、鉴权/400/模型不可用）。**入参**：结构轮次/手动角色/模型/词表；**出参**：结构块与状态/路由。验证：`cd packages/opencode && timeout 240 bun test ./test/server/openhive-voice-structure.test.ts ./test/server/openhive-voice-structure-route.test.ts ./test/server/openhive-voice-proofread.test.ts && timeout 300 bun run typecheck`。

- [ ] T010 前端状态与控制器基础扩展：在 `packages/app/src/center/views/richtext/voice-draft-store.ts` 加可选 mode/session/paragraph 字段与 getter/setter（保持旧 `{text,proofread}` 形状与既有测试深相等）；`packages/app/src/voice/controller.ts` 加可选 `diarizationSessionId?: () => string | undefined` 并在 `buildWsUrl` 有值时追加 query（默认 URL 不变）；`packages/app/src/center/views/richtext/voice-draft-controller.ts` 加 mode/session 依赖、单人口述分支保持原流程、多模式录音中只读守卫、sessionId 生成/生命周期清理；新增 `voice031-mode-store.test.tsx`、`voice031-session-controller.test.tsx` 基础红→绿用例（默认单人口述、参数不传旧行为、模式切换草稿保护、过期任务作废、只读守卫、清理），既有 `voice-draft-store.test.tsx`/`voice-draft-controller.test.tsx`/`voice/controller.test.ts` 全绿。**入参**：mode/sessionId/既有 store/controller deps；**出参**：可选状态字段/接口与会话基础编排。验证：`cd packages/app && timeout 240 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-store.test.tsx src/center/views/richtext/voice-draft-controller.test.tsx src/center/views/richtext/voice031-mode-store.test.tsx src/center/views/richtext/voice031-session-controller.test.tsx && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/voice/controller.test.ts`。

**Checkpoint**: STT 会话/embedding 通道、部署配置、内核结构 API、前端纯逻辑/API/store/controller 基础就绪，US1–US4 可开始。

---

## Phase 3: User Story 1 - 单人口述自动分段与模式入口 (Priority: P1)

**Goal**: 文档语音面板出现三模式选择（默认单人口述、右栏无）；单人口述不触发说话人分离；校对后只插换行分段并校验/失败保留；既有 030 单人口述行为无回归。

**Independent Test**: `voice031-panel.test.tsx` 验证模式选择/默认值/草稿切换保护/录音中只读；`voice031-session-controller.test.tsx` 验证单人口述不调用 diarization、校对后调用 paragraph、失败保留；既有 `voice-panel.test.tsx`/`voice-richtext.test.tsx` 回归。

- [ ] T011 [US1] 文档语音模式选择与录音中只读 UI：在 `packages/app/src/center/views/richtext/voice-panel.tsx` 增加模式选择（`document-voice-mode-select` / `data-mode`：单人口述/双人对话/多人审讯，默认单人口述）、未插入草稿切换保护提示（保持当前草稿模式）、双人/审讯录音中 `document-voice-text` 只读展示；保留既有 030 全部 `data-slot`/操作栏/尺寸字号/预览条/校对条；右栏不出现任何模式入口；新增 `voice031-panel.test.tsx` 写红→绿（`[FR-001][FR-002][FR-003][FR-004][FR-023]`），既有 `voice-panel.test.tsx` 全绿。**入参**：DocumentVoice props/store/controller mode；**出参**：模式选择 UI/只读行为/提示与测试。验证：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice-panel.test.tsx`。

- [ ] T012 [US1] 单人口述段落排版 pass 编排：在 `voice-draft-controller.ts` 单人口述分支，校对成功/跳过（未被编辑/取消/生命周期作废）后调用 `structure-api.paragraph`；`paragraph` 状态 processing/done/failed/skipped 写入 store；成功更新文本、失败/校验失败保留校对文本并提示；用户编辑/清空/重录/取消/切走/卸载/插入推进 token 作废回包；面板复用状态条显示段落进度/失败提示；新增/扩展 `voice031-session-controller.test.tsx` 与 `voice031-panel.test.tsx` 红→绿（`[FR-005][FR-006][FR-007][FR-008][FR-021][FR-025]`），既有 030 校对测试全绿。**入参**：校对结果、model、StructureApi、path token；**出参**：段落文本/状态与失败保留行为。验证：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice-draft-controller.test.tsx`。

**Checkpoint**: US1 可独立验证：文档面板三模式入口/默认单人口述/只读规则正确；单人口述校对+只插换行段落与失败保留完成；右栏无变化。

---

## Phase 4: User Story 2 - 多人审讯双层笔录输出 (Priority: P1)

**Goal**: 审讯模式停止后拉取 diarization 段、聚类（默认3/2–4）、轮次/沉默、逐轮校对；手动角色映射（未映射只出原始转写）；整理层问答块/确认归并/事实校验/fallback/来源引用；双层切换与编辑、插入两个出口。

**Independent Test**: 假 `DiarizationApi`/`StructureApi` + 3 人轮次/沉默夹具驱动控制器/视图：聚类→轮次→原始层→未映射不调 record→映射→问答/确认/fallback→来源定位→插入。

- [ ] T013 [US2] 审讯原始转写流水线：在 `voice-draft-controller.ts` 实现多模式自然收尾流程（仅 dialogue/interrogation）：获取当前 sessionId → `diarizationApi.session` → 失败/缺失降级保留实时文本+失败提示；成功 → `voice-speaker-cluster`（审讯默认3/2–4）→ `voice-turns`→轮次校对（复用 `proofread-api`/`voice-proofread-chunks`，保护说话人/时间/角色结构、单轮失败保原文）→ 写入 session store；进度阶段/生命周期作废；新增/扩展 `voice031-session-controller.test.tsx` 红→绿（`[FR-013][FR-015][FR-018][FR-021][FR-024][FR-025]`）。**入参**：sessionId、diarization/structure/ProofreadApi、模型、timer/path token；**出参**：segments/speakers/turns/silences/rawStatus/进度与降级结果。验证：`cd packages/app && timeout 360 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx`。

- [ ] T014 [US2] 审讯原始层视图、手动角色映射与说话人修正：新增 `packages/app/src/center/views/richtext/voice-session-view.tsx`（或拆分同目录视图模块）实现原始转写层：轮次/角色/时间/沉默缺口/低置信提示；角色映射区（说话人1/2/3 → 侦查员甲/侦查员乙/犯罪嫌疑人，可自定义；**未完成映射不出整理层/不调用 record**）；说话人改名、合并/拆分操作；来源轮次可定位高亮；新增 `voice031-session-view.test.tsx` 红→绿（`[FR-010][FR-013][FR-014][FR-015][FR-016][FR-024]`）。**入参**：session store/controller、角色映射/说话人命令；**出参**：原始层 DOM 槽/角色映射事件/修正结果与测试。验证：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-view.test.tsx`。

- [ ] T015 [US2] 审讯整理层与后端串联：控制器在手动角色映射确认后调用 `structureApi.record({mode:"interrogation",...})`；处理 `ok/partial/failed`、fallback 块、确认说明/问答/备注、`recordStatus`、超时/失败保留原始层；原始 turn 编辑/角色重映射/合并拆分使整理稿过期或同步（按 data-model §4.3）；`voice-session-view.tsx` 渲染整理层（Q/A/确认/fallback/来源跳转）与双层切换；测试 `voice031-session-controller.test.tsx`/`voice031-session-view.test.tsx` 红→绿（`[FR-011][FR-012][FR-016][FR-017][FR-018][FR-019][FR-025][FR-027][FR-028]`）。**入参**：手动映射后的 speakers/turns、StructureApi；**出参**：recordStatus/blocks/fallback 展示/过期规则。验证：`cd packages/app && timeout 360 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-session-view.test.tsx`。

- [ ] T016 [US2] 审讯双层编辑、来源追溯与插入出口：在 `voice-session-view.tsx` 支持原始 turn 编辑、双层切换、整理块来源定位、插入整理稿/插入原始转写；`voice-draft-controller.ts` 提供按层插入内容（成功清草稿/收起，失败保留+toast）；`richtext-view.tsx` 继续复用 `插入语音文本`→`改草稿`（自动保存/冲突/撤销）；新增 `voice031-richtext.test.tsx` 红→绿（`[FR-016][FR-020][FR-021][FR-028][FR-029]`），既有 `voice-richtext.test.tsx` 全绿。**入参**：当前视图层/块/角色/正文插入目标；**出参**：编辑/切换/插入链路与测试。验证：`cd packages/app && timeout 360 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-richtext.test.tsx`。

**Checkpoint**: US2 可独立验证：审讯原始层/手动映射/问答整理/确认归并/沉默/事实校验 fallback/来源跳转/双层插入全部通过。

---

## Phase 5: User Story 4 - 长时处理、降级、隐私与既有能力回归 (Priority: P1)

**Goal**: 2 小时会话增量处理、生命周期清理、只读/模式守卫、隐私无持久化、失败降级、右栏 025/030 回归。

**Independent Test**: 长时合成会话 store/controller 测试、故障注入、Storage/网络探针、既有 025/030 测试与右栏无模式入口断言。

- [ ] T017 [US4] 长时/生命周期/隐私与降级集成：在 `voice-draft-controller.ts`/`voice-draft-store.ts` 完成会话过期任务作废、取消/清空/切文档/分屏/卸载/换项目清理、2 小时段级内存边界（不保存音频、不整场重跑、2h 合成/分段夹具测试）、无 localStorage/IndexedDB/项目写入断言、模型/聚类/校对/整理失败降级（不伪造说话人/内容）、双人/审讯录音中只读守卫与模式切换草稿保护；补充 `voice031-session-controller.test.tsx`/`voice031-panel.test.tsx`/`voice031-richtext.test.tsx` 中 `[FR-021][FR-022][FR-023][FR-024][FR-025][FR-026][FR-029]` 用例；确认 `workspace-entry.tsx` 清空路径覆盖新状态（如 store 扩展在清空函数内统一处理）。**入参**：多模式 session/store/lifecycle、故障替身、Storage 探针；**出参**：清理/降级/长时会话测试通过。验证：`cd packages/app && timeout 420 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-draft-store.test.tsx`；`timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/workspace/workspace-entry.test.tsx`。

- [ ] T018 [US4] 右栏/030 隔离与回归守卫：补 `voice031-richtext.test.tsx`/`session-panel.test.tsx` 回归断言：右栏无模式选择/diarization 请求/整理界面，文档单人口述原 030 行为无回归（`[FR-002][FR-004][FR-029][FR-030]`）；检查 `voice/controller.ts` 无会话参数 URL/状态机行为与既有测试一致；校验 025 右栏语音、校对、取消、切会话、单路采集互斥全绿；不修改右栏行为。**入参**：既有右栏/文档语音测试装置；**出参**：回归测试集与隔离断言。验证：`cd packages/app && timeout 360 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-panel.test.tsx src/center/views/richtext/voice-richtext.test.tsx src/ai-session/session-panel.test.tsx src/center/views/richtext/voice-fr-coverage.test.ts`。

**Checkpoint**: US4 可独立验证：长时/生命周期/隐私/降级/右栏与 030 回归全部通过。

---

## Phase 6: User Story 3 - 双人对话说话人分段与可选整理 (Priority: P2)

**Goal**: 双人对话默认 2 人聚类、说话人分段原文、改名/修正；按需整理对话；原始层保留与失败回退；双出口插入。

**Independent Test**: 2 人夹具 + 假 Diarization/Structure API 驱动 dialogue 控制器/视图：原始层默认、改名、整理按钮、整理失败回退、原始/整理切换、插入。

- [ ] T019 [US3] 双人对话原始层与说话人修正：在 `voice-draft-controller.ts`/`voice-session-view.tsx`/`voice031-panel` 完成 dialogue 模式流程（聚类 2 人、轮次/时间/沉默/改名/合并拆分/低置信/降级；默认原始层，不强制问答；不生成审讯角色映射）；补 `voice031-session-controller.test.tsx`/`voice031-session-view.test.tsx` 红→绿（`[FR-009][FR-010][FR-012][FR-013][FR-014][FR-024]`）。**入参**：dialogue 会话/diarization 替身/说话人操作；**出参**：2 人原始层/状态/测试。验证：`cd packages/app && timeout 360 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-controller.test.tsx src/center/views/richtext/voice031-session-view.test.tsx`。

- [ ] T020 [US3] 双人对话可选整理与插入：在 `voice-session-view.tsx`/controller 增加「整理对话」按钮调用 `structureApi.record({mode:"dialogue",...})`、等待/错误/部分 fallback/原始层保留/原始↔整理切换、插入对话纪要与原始转写；复用 T016 插入链路；补 `voice031-session-view.test.tsx`/`voice031-richtext.test.tsx` 红→绿（`[FR-011][FR-012][FR-020][FR-025][FR-027][FR-028]`）。**入参**：dialogue 轮次/speakers/StructureApi/插入目标；**出参**：对话纪要块/切换/插入与测试。验证：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-session-view.test.tsx src/center/views/richtext/voice031-richtext.test.tsx`。

**Checkpoint**: US3 可独立验证：双人默认原文、可选整理、修正/切换/插入全部完成；三模式核心全部可用。

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: FR 覆盖审计、全量门禁、真浏览器 e2e、真实 2h/部署/人工验收与未跑缺口记录。

- [ ] T021 FR 覆盖守卫与全量门禁：新增 `packages/app/src/center/views/richtext/voice031-fr-coverage.test.ts` 扫描 `voice031-*.test.ts(x)`（或实际 031 自有测试全部文件，不含旧 030）中 `test/it` 标题，断言 `FR-001..FR-030` 每条至少一条直接覆盖（缺任一红）；运行受影响前端单元/组件/控制器测试、`packages/opencode` 新结构测试与原 proofread 回归、Python pytest、`bun run lint`、两包 `typecheck`、`bun deploy/voice/assert-assets.ts`；记录 T001–T020 每任务红→绿→变异证据到 `docs/superpowers/specs/031-voice-speaker-segmentation/tdd-evidence.md`（无遗留 P0）。**入参**：全部实现与测试；**出参**：覆盖守卫 30/30 + 全量门禁输出 + TDD 证据。验证：按 `quickstart.md` §2/§4 命令执行；任一 FR 缺测试补测试不删断言。

- [ ] T022 真浏览器 e2e（假 STT/diarization/structure）：新增 `packages/app/e2e/voice/voice031-three-modes.spec.ts`（复用 `chromium-voice` 假麦克风/`routeWebSocket` 假 STT 保留 diarizationSession query、`page.route` 假 `/stt/diarization/sessions/**` 与 `/openhive/voice/{paragraph,record}`）：验证单人口述模式/pass/失败保留、双人原始层+可选整理、审讯未映射只出原文/手动映射/问答/确认/来源/fallback/双层切换、录音只读、模式切换保护、降级、右栏无模式/无整理、无 localStorage/IndexedDB 写入；保留 `e2e/voice/document-voice.spec.ts` 全量回归；必要时更新 `e2e/tsconfig.json`。**入参**：T021 全绿产物、Playwright Chromium；**出参**：新 e2e spec + 运行结果/未跑缺口。验证：`cd packages/app && E2E_BROWSER="<本机 chromium>" timeout 540 bunx playwright test --project=chromium-voice e2e/voice/voice031-three-modes.spec.ts e2e/voice/document-voice.spec.ts`。

- [ ] T023 真实 2h/部署/人工验收与报告：按 `quickstart.md` §4–§6 执行并记录：本机 Python pytest + 2pass 配置/静态部署检查（可跑项）；在目标/具备环境时执行 Docker/nginx 新断言与 2pass/cam++ 模型部署；2 小时连续录音合成/真实样本 CPU 耗时与内存验收；真实单麦审讯样本说话人归属/重叠发言失败/关键事实人工抽查；将未执行项（真实模型/真实 2h/目标机容器/nginx/人工）写入缺口表/运行报告（`docs/superpowers/specs/031-voice-speaker-segmentation/run-report.md` 或交付记录），不得以单测/假夹具冒充。**入参**：T021/T022 结果、2h/样本/部署环境；**出参**：验收记录、缺口表、部署/回滚证据（可跑项）。验证：按 quickstart 人工清单逐项勾选并保存命令/输出摘要。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Setup（T001–T002）**：无前置；T001/T002 文件不重叠可并行（T002 不依赖 T001）。T001 是后续 Python/部署前置。
- **Phase 2 Foundational（T003–T010）**：全部阻塞 US1–US4。
  - T003 → T004（Python 会话/embedding）；T004 → T005（部署断言依赖配置/文件）。
  - T006（纯逻辑）可先/并行；T007 依赖 T006 类型；T008 可并行（内核独立）；T009 依赖 T008（同 `voice-structure.ts`）；T010 依赖 T006/T007（store/controller 使用类型与 API）。
- **Phase 3 US1（T011–T012）**：依赖 T002/T010；T012 依赖 T008（paragraph API）与 T011（面板/只读）。
- **Phase 4 US2（T013–T016）**：T013 依赖 T006/T007/T010/T012；T014 依赖 T011/T013；T015 依赖 T009/T014；T016 依赖 T015。
- **Phase 5 US4（T017–T018）**：T017 依赖 T013/T016（及 T010/T012）；T018 依赖 T017 + 既有 025/030 基线（可在 T011/T013 后展开，最终随 T017 合入）。
- **Phase 6 US3（T019–T020）**：T019 依赖 T013/T014（raw 流程/视图）；T020 依赖 T015/T019。
- **Phase 7 Polish（T021–T023）**：T021 依赖 T001–T020；T022 依赖 T021；T023 依赖 T021/T022 与相应环境。

### User Story Dependencies

- **US1（P1）**：依赖 Foundational；可独立用单人口述/假 diarization 验证不调用分离 + 段落 pass。
- **US2（P1）**：依赖 US1 面板/控制器基础 + Foundational 内核/STT 契约；可独立用 3 人夹具/假 API 验证双层审讯。
- **US4（P1）**：横跨生命周期/长时/降级/隐私/回归；核心实现依赖 US1/US2，右栏/030 回归可与既有测试独立运行。
- **US3（P2）**：复用 US2 的 raw/整理/插入管线，仅对话 2 人/可选整理差异；可独立用 2 人夹具验证。

### Within Each User Story

- 先写含对应 `FR-NNN` 的红用例 → 确认失败原因是功能缺失 → 最小实现至绿 → 做一次变异验证（拆掉关键改动必须红，记录拆除点与红用例）。
- 同一文件串行：`voice-draft-controller.ts`（T010→T012→T013→T015→T016→T017）；`voice-session-view.tsx`（T014→T015→T016→T019→T020）；`voice031-session-controller.test.tsx`（T010→T012→T013→T015→T017→T019）；`voice-structure.ts`（T008→T009）；`deploy/voice/stt/2pass`（T001→T003→T004→T005）；`richtext-view.tsx`（T016→T020）。
- 模型/契约先于服务、服务先于 UI、UI 先于集成；测试文件可并行但不要并发改共享源文件。

### Parallel Opportunities

- **Setup/Foundational**：T002 可与 T001 并行；T006（前端纯逻辑）与 T008（内核 paragraph）互不依赖，也可在 T001 后分别并行；T003→T004→T005 与 T006→T007 两条链可并行。
- **内部分支**：T008/T009 与 T004/T005 可并行推进（不同语言/文件）；T011 与 T012 有 UI/controller 依赖需串行。
- **US2/US3/US4**：US2 的 T014/T015 需在 T013 后顺序；US3 的 T019 可在 T013/T014 完成后与 T015/T016 并行开发（不同测试文件，但共享 `voice-session-view.tsx` 时需按 T014→T015→T016→T019→T020 合入）；T017/T018 与 US3 可并行测试设计但共享 controller 需串行合入。

---

## Parallel Example: Foundational

```bash
# T002 与 T001 可并行（不同文件）：
Task: "T001 迁移 tools/stt-2pass → deploy/voice/stt/2pass"
Task: "T002 新增 031 前端 i18n key 与类型出口"

# T001 后，Python 链与前端/内核链可并行：
Task: "T003 STT 会话元数据与查询通道（Python）"
Task: "T006 前端纯逻辑：cluster/turns/types"
Task: "T008 内核 /paragraph 与校验（voice-structure.ts）"
```

## Parallel Example: US2/US3

```bash
# T020 与 T017 测试设计可并行（最终按共享文件顺序合入）：
Task: "T017 US4 长时/生命周期/隐私/降级"
Task: "T020 US3 双人可选整理与插入"
```

---

## Implementation Strategy

### MVP First（三模式核心）

1. 完成 T001–T010（Setup + Foundational：STT 迁移/会话通道、部署配置、内核结构 API、前端纯逻辑/API/store/controller 基础）。
2. 完成 T011–T012（US1：模式入口 + 单人口述段落 pass）→ 独立验证单人口述与右栏无变化。
3. 完成 T013–T016（US2：审讯原始层→角色映射→整理层→双层/插入）→ 独立验证审讯双层。
4. 完成 T017–T018（US4：长时/生命周期/隐私/降级/右栏与 030 回归）。
5. 完成 T019–T020（US3：双人对话原文 + 可选整理/插入）→ **三模式 MVP 完成，STOP and VALIDATE**。
6. 完成 T021–T023（FR 覆盖/全量门禁/真浏览器 e2e/部署与 2h 人工验收/缺口表）。

### Incremental Delivery

1. T001 纯迁移独立提交；T002–T010 可分批提交；T011–T016、T017–T018、T019–T020 按 US 提交，提交信息标注「这是要保留的定制」并引用命中 `LEARNINGS`（`#002-06`、`#010-05`、`#003-03`、`#013-12`、`#005-03`、`#006-29` 等）。
2. 每完成一任务即更新本文件 `[ ]`→`[x]` 并记录红/绿/变异证据；不要提前勾选未跑项。
3. 未执行的真实样本/2h/目标机部署项按 TDD-009 如实写缺口，不以单测或假夹具冒充。

## Notes

- `[P]` 任务 = 不同文件、无未完成依赖；共享文件（`voice-draft-controller.ts`、`voice-panel.tsx`、`voice-session-view.tsx`、`voice-structure.ts`、`deploy/voice/stt/2pass/*`）严格按依赖顺序串行。
- 所有新增前端测试名必须含对应 `FR-NNN`；`voice031-fr-coverage.test.ts` 必须覆盖 FR-001..FR-030；旧 `voice-fr-coverage.test.ts` 继续守 030。
- 不修改右栏 025 行为；不新增 npm 依赖；不修改 `stt-server` 上游源码；不自动提交/推送。
