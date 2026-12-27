# 031 语音转写说话人分离与分段 · 最终交付说明

- 分支：`feat/031-voice-speaker-segmentation`
- 基线：`multi-tenant @ 3af6cd07d8`
- 合并前 HEAD：本次交付说明提交（基于 `d07ed8a5ab`，共 41 个实现/评审/文档提交 + 本交付说明）
- 范围：仅 `.md` / `.txt` 文档编辑态语音面板三模式；右栏 AI 交互输入保持 025 单人口述行为不变。

## 1. 主要交付内容

### 1.1 STT 两遍启动层与说话人元数据（Python / deploy）
- 将原有两遍 STT 启动层纯迁移入仓库 `deploy/voice/stt/2pass/`（`stt_2pass.py`、`zh_numbers.py`、`configs/2pass.yaml` + 最小回归），不修改上游 `stt-server` 源码。
- 新增 `diarization.py`：进程内会话表（上限 64 会话 / 20000 段 / 30 分钟 TTL、LRU/过期清理）、WebSocket query `diarizationSession` 经 `ContextVar` 跨任务传递、`GET /diarization/sessions/{id}` 查询路由、只存段元数据不存 PCM 与原文日志。
- `stt_2pass.py` 接入 cam++ 192 维段 embedding（仅带 `diarizationSession` 的会话懒加载，失败 fail-open）、连接级会话时间轴（基于 `ingest_ts` + PCM 时长生成单调不重叠的 `startMs/endMs` 并保留停顿缺口）、段记录先于 final 事件写入。
- 部署资产：entrypoint 在模型哈希校验（含 cam++ 硬闸门）后执行仓库内 2pass 启动层；compose 只读挂载 2pass 代码/配置并设 `STT__LIMITS__MAX_SESSION_SECONDS=10800`；`MODELS.md`/`models.sha256.example`/`assert-assets.ts` 增补 cam++ 与长会话断言；nginx 新增独立 `/stt/diarization/` location（保留 auth_request、内部 Bearer、Cookie 限流和审计；不再对同源 GET 施加 Origin 403，`/stt/` WebSocket 的 Origin 403 保持）。
- cam++ 模型加载优先解析本地 `MODELSCOPE_CACHE` 路径，保留回退与 fail-open。

### 1.2 内核结构 API（TypeScript / opencode）
- 新增 `packages/opencode/src/server/openhive/voice-structure.ts` 并注册到 `POST /openhive/voice/paragraph` 与 `POST /openhive/voice/record`：
  - `/paragraph`：复用 proofread 的模型解析/超时/词表辅助，仅允许模型插入换行，后端双指针严格校验非换行字符逐字一致，失败 fail-open 保留原文；控制器对 >1500 字长文自动分块调用并校验合并。
  - `/record`：支持 `dialogue` / `interrogation`，请求 schema/长度上限校验；提示词覆盖对话纪要、审讯问答/确认归并/沉默不编造/存疑 `〔?原词〕`/来源引用；逐块 schema 与 `sourceTurnIds` 存在性/角色校验；确定性受保护事实校验覆盖数字/日期/金额/账号/电话/证件号/编号/数量、中文时刻/相对日期、专名词表、`〔?原词〕`、否定/确定性表达双向检查；被拒块转为 `fallback`（保留有效来源与中文原因），不返回未校验模型块；模型调用失败/超时 fail-open。
  - 明确边界：任意自由文本人名/地名/单位名需配置 `OPENHIVE_VOICE_GLOSSARY` 或请求 `glossary` 才受程序确定性保护；离线不做通用中文 NER/新事实语义推断（详见 `spec.md`、`run-report.md` G-11）。

### 1.3 前端三模式（SolidJS / app）
- 三模式入口：仅 `.md`/`.txt` 编辑态文档语音面板显示 `单人口述/双人对话/多人审讯`，默认单人口述；右栏无模式入口；模式切换遇草稿/录音保护（`FR-003`）；多模式录音中文本框只读，单人口述保持可编辑。
- 单人口述：保留 030 校对/分段/插入全链路；校对成功/跳过后调用 `/paragraph`，只插换行校验、失败保留校对文本并提示，长文分块并发、代次作废处理竞态。
- 双人对话：固定 2 人余弦平均连接聚类（O(n²) 精确最近邻簇实现，3000 段安全上限，确定性排序）、轮次合并/长沉默拆分、沉默缺口、逐轮校对（有界并发上限 3，单轮失败隔离）；默认原始转写层，改名/合并/按段或时间拆分、低置信提示、降级不伪造；用户显式点击「整理对话」才调用 `/record` 生成对话纪要，原始层始终保留并双层切换；失败/空结果/校验失败回退原始层。
- 多人审讯：默认 3 人（2–4 可配逻辑；生产固定 3 的配置入口仍为后续项）、匿名聚类 → 手动角色映射（视图+控制器校验至少一名侦查员 + 一名嫌疑人；自定义名称可显式选择语义角色，不自动推断）→ 未映射只展示原始转写且不调用 `/record`；映射确认后生成问答体整理层（问/答/确认说明/备注/fallback），支持来源轮次点击切回原始层并高亮、双层切换、整理层块编辑与手动添加备注、重试、原始/整理两层插入出口；原始轮次编辑使整理稿过期；录音/定稿中 `clear()` 保留录音模式与只读，停止后流水线按开始模式执行。
- 插入链路：原始层/整理层文本分别格式化后复用既有 `applyInsert`→`改草稿` 自动保存/冲突/撤销；成功清草稿/收起面板，失败保留草稿/会话并 toast；`/record` 多批整理（≤350 轮/≤50000 字）合并 blocks，任一批失败整体 failed 保原始层。
- 状态/隐私/失败：路径代次 + 会话令牌 + 记录代 + 段落/校对 token 确保迟到回包丢弃；全流程内存态，不写 localStorage/IndexedDB/项目文件、不保存/上传音频；失败阶段逐项保留可用结果并明确提示。
- 文案与类型：新增 031 固定 i18n 文案（en/zh 同步）、`voice-session-types.ts`、API 客户端 `diarization-api.ts` / `structure-api.ts`、插入文本纯函数 `voice-insert-content.ts`。

### 1.4 评审修复（Review Round 1 + Round 2）
- 首轮最终评审修复 1 Critical + 6 Important：nginx 独立限流与停止先释放 WS、自定义角色语义、录音中 `clear()`/分屏模式快照、否定/确定性双向校验、长会话段落分块/整理分批/聚类精确堆优化/2h 真实分布夹具、同说话人长沉默拆轮次、cam++ 本地路径解析。
- 第二轮全面代码评审修复 C1 + I1–I7：
  - C1：移除 `/stt/diarization/` Origin 403 硬门（浏览器同源 GET 不发送 Origin），同步静态断言/文档；
  - I1：事实校验补裸「没/未 + 常见动词」、中文时刻/相对日期、`有+一个` 等价；前端接入 `glossary` 配置透传；同步 spec/契约/数据模型/run-report 限制口径；
  - I2：自定义角色显式语义角色 + 审讯角色组合校验；
  - I3：`/record` 全部块被拒时保留并展示 fallback 原因/来源（仍禁用整理稿插入）；
  - I4：说话人拆分支持按段/时间拆分混合轮次；
  - I5：整理层 qa/dialogue/note 编辑与手动添加说明备注；
  - I6：多模式未插入草稿/会话时阻止静默新录音并提示，不丢会话/旧文本；
  - I7：逐轮校对有界并发（上限 3），保持顺位落定、单轮失败隔离与过期中止。

### 1.5 测试、覆盖与证据
- 新增/扩展大量真实控制器 + 真实 store/DOM 单测、API 客户端测试、内核结构/提示词/路由测试、Python 测试、FR 覆盖守卫 `voice031-fr-coverage.test.ts`（扫描 `voice031-*` 测试标题，排除禁用/条件/注释，含负向 fixture 自检）、真 Chromium Playwright e2e（假 STT/diarization/structure）与部署静态断言。
- 证据文档：`tdd-evidence.md`（T001–T021 + 评审修复 RED/GREEN/变异）、`run-report.md`（门禁、未跑缺口、SC 映射、D/G 缺口表）、本交付说明。

## 2. 合并前验证摘要

- opencode 结构/提示词/路由测试：`108 pass / 0 fail / 656 expect()`；既有 proofread 回归 `49 pass / 0 fail`；opencode `typecheck` 通过。
- 前端评审修复轮记录：相关 18 个测试文件 `512 pass / 0 fail`；app `typecheck` 通过；真 Chromium `chromium-voice` e2e `36 passed`（修改后复跑）。
- Python `deploy/voice/stt/2pass` pytest：`65 passed`。
- 部署静态断言：`bun deploy/voice/assert-assets.ts` `164` 项全部通过；`sh -n deploy/voice/entrypoint.sh` 与 `deploy/voice/nginx/entrypoint.sh` 通过。
- `bun.lock` 未改动；025/030 既有语音测试与右栏隔离回归保持通过。

## 3. 未跑/上线前门禁（不冒充已覆盖）

- 目标机真实 nginx `nginx -t`、无 Origin 同源 GET 状态码/限流矩阵、Docker/compose 容器启动与 11 项检查/5–10 路冒烟/回滚演练。
- 真实 2 小时连续录音 CPU/内存/停止耗时；真实中文单麦审讯样本说话人归属/重叠失败矩阵/关键事实人工抽查；真实 LLM 整理质量；真实离线只读 cam++ 缓存加载。
- 已知非阻塞 minor/后续项（记录在 `run-report.md` §7 与各任务报告）：单轮 >4000 字限制、`configuredSpeakers` 生产配置入口、来源跳转滚动定位、覆盖守卫范围、多批整理部分成功保留等。

## 4. 合并方式

- 本分支在隔离 worktree `.worktrees/031-voice-speaker-segmentation` 开发完成并通过任务级/最终/全面评审修复；按用户指令合并回 `multi-tenant` 并清理 worktree 与功能分支。
- 提交历史保留任务级 TDD 提交、最终评审 Fix Wave 及 Review Fix Round 2（C1/I1–I7），便于审计与回滚。
