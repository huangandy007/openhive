# Implementation Plan: 语音转写说话人分离与分段（三模式）

**Branch**: `031-voice-speaker-segmentation`（当前按 spec 阶段文档推进；分支创建与 worktree 留在实现阶段） | **Date**: 2026-12-27 | **Spec**: [spec.md](./spec.md)

**Input**: `docs/superpowers/specs/031-voice-speaker-segmentation/spec.md`（已澄清）
（设计来源：`docs/superpowers/specs/2026-12-27-语音转写说话人分离与分段-design.md`；澄清后的 spec 为唯一需求口径）

**说明**：生成前特征目录仅有 `spec.md` 与 `checklists/requirements.md`，无既有 `plan.md`；本次为首次生成并自检。

## Summary

在 `.md` / `.txt` 文档编辑态语音面板（`DocumentVoice`）把现有单人口述扩展为三种模式：

- **单人口述**：不启用说话人分离；沿用 030 校对，增加「只插段落换行」的排版 pass 与一致性校验；
- **双人对话**：停止后按 2 人聚类说话人，合并同说话人轮次；默认展示带说话人/时间/段落的原始转写，支持改名/合并拆分/低置信提示；提供按需「整理对话」生成对话纪要；
- **多人审讯**：停止后默认 3 人（可配置 2–4）聚类，匿名标签 → 用户**手动角色映射**（未映射只出原始转写）→ 原始转写层 + 问答体整理笔录层（确认归并、沉默不编造、事实校验、来源轮次追溯）；双层可切换，分别插入；
- **两阶段长时处理**：录音中保持现有流式预览与离线识别；每 VAD 段增量提取 `cam++` embedding 并只在内存保存段元数据；停止后聚类/校对/排版/整理；MVP 验收 2 小时连续录音；
- **右栏 AI 交互输入保持不变**（仅单人口述），不出现模式选择、说话人分离或整理界面；
- **隐私/降级**：不落盘音频、不建声纹库、不自动实名；模型/聚类/整理任一步失败可降级并保留原文。

**复用优先（用户硬约束）**：复用现有 `packages/app/src/voice/*` 语音采集/状态机/校对客户端/协调器/模型源/预览条，`center/views/richtext` 的草稿 store/控制器/面板/分段校对/插入目标，`richtext-view.tsx` 的 `改草稿` 自动保存/冲突/撤销链路，`packages/opencode` 已有校对模型接入与 `建模型调用`/专名表机制，`tools/stt-2pass` 两遍 STT 启动层与 FunASR VAD/离线模型；不新建第二套语音引擎/录音与 WS、不复制模型解析、不新建保存/冲突机制、不新增 npm 依赖、不改 `stt-server` 上游源码。逐项见 [research.md](./research.md) 与下方复用清单。

## Technical Context

**Language/Version**: TypeScript 5.8；SolidJS 1.9.10（非 React）；Vite 7.1.4 + Tailwind v4；Bun 1.4.4；内核 Hono 4.10.7 + Effect 4.0.0-beta.83；Python 3.12（FunASR 1.3.1，现有两遍 STT 自定义启动层）。

**Primary Dependencies**:
- 前端复用：`solid-js`、既有 `@/voice/*`、`@/center/views/richtext/*`、`@/i18n`、`@/utils/toast`；不新增 npm 依赖。
- 内核复用：`voice-proofread.ts` 已导出的 `建模型调用`/`整理专名词表`/`词表环境变量`/`生成请求`/`applyEdits` 等模型与护栏能力；`ai`/`effect` 既有依赖。
- 说话人分离：FunASR `cam++`（`speech_campplus_sv_zh-cn_16k-common`，约 27MB，CPU；已在本机 spike 验证可加载与聚类）；通过现有 `tools/stt-2pass` 自定义启动层接入，不修改 `D:/stt-server` 上游源码。
- 部署：复用现有 `deploy/voice`（stt-server 上游镜像 `openhive/stt-server:9bd5e41c` 不派生新镜像），通过挂载自定义 2pass 启动代码/配置与模型运行；补充 cam++ 模型清单/校验与长会话配置。
- 聚类算法：前端 TypeScript 纯函数（层次聚类余弦平均连接，无新依赖），不引入 sklearn 到运行时。

**Storage**: **无持久化**。语音会话草稿（段/轮次/说话人/沉默/整理块/状态）、embedding 仅存内存；STT 进程会话元数据仅内存 + TTL；不写项目文件、不写 localStorage/IndexedDB、不落盘音频；点击「插入」后才进入文档保存链路。

**Testing**:
- `packages/app`（带 `timeout`）：纯逻辑（`--conditions=solid --preload ./happydom.ts`）与组件（`--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`）测试；Playwright 真 Chromium（`chromium-voice` 假麦克风/假 STT/假 diarization/假 structure 路由）；
- `packages/opencode`：`bun test`（带 `timeout`）测试新 `/openhive/voice/paragraph` 与 `/openhive/voice/record` 路由、提示词、事实校验与既有 proofread 回归；
- `deploy/voice/stt/2pass`：`pytest`（带超时；`PYTHONPATH=D:/stt-server/src;...`）测试会话存储、上下文接线、embedding 提取契约与配置；真实 cam++ 模型跑独立 spike/人工验收，不用单测冒充；
- `deploy/voice/assert-assets.ts`：部署静态断言；
- 真栈/人工：2 小时长时 CPU 验收、真实单麦审讯样本说话人归属与事实核对（未跑项如实记录）；
- TDD：新 031 测试文件统一前缀 `voice031-` 与旧 030 `voice-*.test.*` 覆盖守卫隔离；新增 `voice031-fr-coverage.test.ts` 检查 FR-001..FR-030。根目录 `bun test` 禁止。

**Target Platform**: PC 桌面 Chrome/Edge 100+；公安内网浅色中文界面；CPU-only、无 GPU、离线内网；生产 Linux 容器（沿用 `deploy/voice`），本机 Windows 开发/真栈；无移动端、无暗色新增。

**Project Type**: Bun monorepo：`packages/app` 前端、`packages/opencode` 内核路由、`deploy/voice/stt/2pass` 本地 Python STT 启动层与部署资产；不新增独立服务进程。

**Performance Goals**:
- 目标 CPU（i7-11700，8C16T，32GB，无 GPU）spike 基线：cam++ 加载约 1.2s（懒加载一次）；每 VAD 段 embedding 约 63ms（目标 P95 ≤100ms/段）；55s/15 段聚类约 0.06s；
- 2 小时连续录音：增量处理，内存仅段文本/时间戳/192 维 embedding（估计 MB 级）；停止后聚类/校对/整理按阶段进度展示，不阻塞页面、不整场重跑 ASR；
- 单人口述不触发 embedding/聚类，不因新功能增加说话人处理开销；
- LLM 段落/整理请求沿用 35s 超时与 fail-open，按轮次/主题分批控制并发，避免压垮内网模型。

**Constraints**:
- 三模式仅 `.md` / `.txt` 文档编辑态语音面板；右栏 025 语音行为零改动；
- 双人/审讯录音中语音文本框**只读**；停止后在原始层/整理层编辑；
- 审讯角色映射**手动**，未映射只出原始转写，不自动推断/声纹实名；
- 采用单麦轮流发言假设；重叠语音不做可靠分离承诺，低置信提示 + 手动修正；
- 不保存整场音频、不落盘、不上传外部、不建声纹库；
- 最小化上游冲突：主要集中在 fork 既有语音/文档模块与新增文件；不碰 `sql.ts`/上游核心；
- 无死循环/OOM；所有测试必须带 `timeout`；不自动提交/推送（除非用户明确要求）；
- 既有 025 右栏、030 单人口述与单路采集互斥必须回归通过。

**Scale/Scope**: 单页面单用户；2 小时连续录音（模拟段数千段）；3 种模式；3 个新 UI 结果视图/能力；不跨设备/跨刷新/多人协同。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条款 | 本 plan 的落实 | 结论 |
|---|---|---|
| §一 边界：fork 需持续并上游 | 改动集中在 fork 既有语音/文档模块、`deploy/voice` 与新文件；不碰 `packages/ui`、上游核心高频文件；`stt-server` 上游源码不改 | PASS |
| §一 边界：MUST NOT 实时协同 WebSocket | 复用 025 已有单向音频 WS（v1.3.1 裁定非协同不在此限）；新增仅本机会话元数据 HTTP 查询/LLM POST；无 CRDT/presence | PASS |
| §二-I 最小化上游冲突 | 不新建平行引擎/前端框架；`stt-2pass` 先纯迁移入仓库再扩展（两提交）；新增文件为主，既有文件只加可选字段/分支 | PASS |
| §二-II 品牌化走配置 | 无品牌/环境硬编码；模型/词表走配置与现有 `OPENHIVE_VOICE_GLOSSARY` | PASS |
| §二-III 物理隔离优先 | 不新增持久化/DB；音频/embedding/草稿仅内存；不触碰用户数据/DB 隔离 | PASS |
| §二-IV 权限下沉执行层 | 新内核路由挂在现有身份鉴权路由体系；STT 查询经既有 `/stt/` nginx auth_request/Bearer 边界；不以隐藏按钮代鉴权 | PASS |
| §二-V 侵入是「加」不是「改」 | 扩展 `DocumentVoice` 与语音共享层可选字段/模式分支；复用现有校对/插入/保存；右栏不接入新能力 | PASS |
| §三 依赖方向 | 前端只 import `@/voice` 与前端 richtext 模块；不 import 后端内部；新内核路由只 import `voice-proofread` 已导出模型辅助 | PASS |
| §三 数据分类 | 无业务数据/核心数据写入；无 SQLite/PG 写入；不混存储 | PASS |
| §四 禁止模式 | 不碰 `sql.ts`；不硬编码品牌；不以隐藏代权限；迁移与功能拆提交；无新 npm 依赖 | PASS |
| §五 质量门禁 | 计划：`bun run lint`、`packages/app`/`packages/opencode` typecheck、受影响测试 + 新测试全绿、真浏览器/e2e、Python STT 单测、部署静态断言；隔离（内存草稿/无音频落盘） | PASS |
| §八 前端设计 | 复用 SolidJS 原生组件与 v2 语义 token；仅中文；不引 React；不手改 colors.css | PASS |
| §六 治理 | 本表即 Constitution Compliance 自查；无 CRITICAL 违规 | PASS |

**Post-Phase 1 re-check**：`research.md` / `data-model.md` / `contracts/*` / `quickstart.md` 不引入额外持久化、新服务进程、新前端框架或上游核心改动；全部原则仍 PASS；无 Complexity Tracking 豁免项。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/031-voice-speaker-segmentation/
├── spec.md                  # 已澄清（含 5 项 MVP 边界）
├── plan.md                  # 本文件
├── research.md              # Phase 0：复用盘点 / 关键技术决策 / 风险
├── data-model.md            # Phase 1：模式/段/说话人/轮次/沉默/整理块/状态机
├── contracts/
│   ├── stt-diarization.md   # STT 自定义启动层会话元数据 + 查询接口
│   ├── voice-structure-api.md # 内核 /paragraph 与 /record + 事实校验
│   └── voice-ui-state.md    # 文档语音三模式 UI/Store/Controller 契约
├── quickstart.md            # 验证命令、e2e、Python/部署/人工验收
└── checklists/requirements.md
```

### Source Code（按提交拆分的文件清单）

```text
# ── 提交 1：STT 自定义启动层迁入仓库（纯搬迁，保持现有行为）────────
deploy/voice/stt/2pass/                       [新目录，源：外层 tools/stt-2pass]
├── stt_2pass.py                              [移] 现有 2pass 启动层（流式+离线+标点+数字规范化+热词）
├── zh_numbers.py                             [移] 数字规范化
├── configs/2pass.yaml                        [移] 现有配置（后续本功能再改）
└── tests/                                    [新] 纯搬迁后补最小回归（数字/配置/导入）
# 说明：外层 tools/stt-2pass 为当前未进 git 的项目定制；迁入后真栈/部署/文档指向仓库路径
# （旧外层目录不再作为源，避免两副本漂移）。

# ── 提交 2：STT 说话人元数据（Python，TDD）──────────────────────────
deploy/voice/stt/2pass/
├── diarization.py                            [新] 懒加载 cam++；会话注册表（内存/TTL）；ASGI 中间件
│                                             （WS query `diarizationSession`）+ 查询路由
│                                             `GET /diarization/sessions/{id}`；段记录（append 先于 final 事件）
├── stt_2pass.py                              [改] 配置 spk_model、可选 embedding 提取（仅带会话参数）、
│                                             时间戳计算、失败 fail-open、把段写入注册表
├── configs/2pass.yaml                        [改] spk_model、limits.max_session_seconds ≥ 10800
└── tests/
    ├── test_diarization_sessions.py          [新] 会话隔离/TTL/清理/无会话不提取/失败 fail-open
    ├── test_embedding_segment.py             [新] 段起止时间与 embedding 形状/顺序
    └── test_middleware_context.py            [新] WS query 会话 ID 传递到 stream
deploy/voice/
├── entrypoint.sh                             [改] 校验模型含 cam++ 后 exec 自定义 2pass 启动层
├── docker-compose.yaml                       [改] 挂载 2pass 代码/配置；max_session_seconds 调至 10800
├── stt/openhive.yaml                         [改/调] 长会话限制与 2pass 配置引用（按部署形态）
├── MODELS.md                                 [改] 增加 cam++ 模型来源/许可/校验说明
├── models.sha256.example                     [改] 增加 cam++ 模型路径示例
├── assert-assets.ts                          [改] 新部署断言（无端口、cam++ 配置、长会话限制、入口路径）
└── README.md                                 [改] 自定义 2pass 启动与验收说明

# ── 提交 3：内核结构 API（TDD）──────────────────────────────────────
packages/opencode/src/server/openhive/
├── voice-structure.ts                        [新] `/openhive/voice/paragraph` 与 `/openhive/voice/record`
│                                             + prompt + 纯函数解析/事实校验/失败回退块
└── voice-proofread.ts                        [改 optional] 导出共享模型辅助（若无已有导出）
packages/opencode/src/server/routes/instance/httpapi/server.ts [改] 注册 OpenhiveVoiceStructure.routes
packages/opencode/test/server/
├── openhive-voice-structure.test.ts          [新] 段落纯换行校验/record 结构/确认归并/沉默/事实校验/回退
├── openhive-voice-structure-prompt.test.ts   [新] 三模板提示词契约
└── openhive-voice-structure-route.test.ts    [新] 鉴权/400/fail-open/模型不可用
# 既有 openhive-voice-proofread*.test.ts 保持全绿回归

# ── 提交 4：前端纯逻辑（TDD）────────────────────────────────────────
packages/app/src/center/views/richtext/
├── voice-speaker-cluster.ts / voice031-speaker-cluster.test.ts   [新] 余弦层次聚类/人数先验/低置信
├── voice-turns.ts / voice031-turns.test.ts                       [新] 段→轮次合并/沉默缺口
├── voice-session-types.ts                                       [新] VoiceMode/Segment/Speaker/Turn/Record 类型
├── voice-draft-store.ts / voice-draft-store.test.tsx            [改 optional] 会话/模式/段落状态扩展（旧字段不改）
├── voice-draft-controller.ts / voice031-session-controller.test.tsx [改] 模式分支、会话 token、
│                                                                 停止后流程、段落/整理编排、编辑/插入/生命周期
├── voice-proofread-chunks.ts                                    [复用] 长轮次/长文本校对分段
└── voice-insert-target.ts                                       [复用] 插入目标/选区/写入

packages/app/src/voice/
├── controller.ts / controller.test.ts        [改 optional] `diarizationSessionId` getter → WS query
├── diarization-api.ts / diarization-api.test.ts [新] `GET /stt/diarization/sessions/:id` 客户端
├── structure-api.ts / structure-api.test.ts  [新] `/openhive/voice/paragraph` 与 `/record` 客户端
└── types.ts / voice-proofread-strip.tsx      [复用/可选] 状态类型与进度条文案复用

# ── 提交 5：文档语音 3 模式 UI 与接线（TDD）──────────────────────────
packages/app/src/center/views/richtext/
├── voice-panel.tsx / voice031-panel.test.tsx [改] 模式选择、录音中只读、双层/角色映射/进度/失败提示
├── voice-session-view.tsx / voice031-session-view.test.tsx [新] 原始转写/整理笔录、改名、合并拆分、来源跳转、插入
├── voice031-richtext.test.tsx                [新] 真实 RichtextView/草稿/插入/保存链路三模式集成
├── voice031-fr-coverage.test.ts              [新] FR-001..FR-030 覆盖守卫（扫描 voice031-*）
└── voice-panel-prefs.ts                      [复用] 高度/字号/视口钳制
packages/app/src/center/views/richtext-view.tsx [改] 插入入口支持原始/整理内容；其余复用 030
packages/app/src/i18n/en.ts / zh.ts / i18n/voice.test.ts [改] 新增模式/状态/角色/按钮中文 key
packages/app/src/workspace/workspace-entry.tsx / .test.tsx [改/test] 换项目清空会话数据（若 store 扩展字段）

# ── 提交 6：测试与真浏览器验收 ───────────────────────────────────────
packages/app/e2e/voice/voice031-three-modes.spec.ts       [新] 假 STT/diarization/structure：三模式主链路
packages/app/e2e/voice/document-voice.spec.ts             [留] 030 单人口述全量回归（含右栏无变化断言）
packages/app/e2e/tsconfig.json                            [改] 已含 voice/**，如新 spec 路径变化则同步
packages/app/src/ai-session/session-panel.test.tsx        [留/回归] 025 右栏语音不改行为
# 真栈/人工验收资产：不新增重型真栈 spec；2 小时 CPU 长时与真实样本记 quickstart §人工验收
```

**Structure Decision**：沿用现有分层——共享语音在 `packages/app/src/voice/`，文档语音专属在 `center/views/richtext/`；三模式只是文档语音面板的能力扩展，右栏不引入新目录/新入口。内核新增 `voice-structure.ts` 与现有 `voice-proofread.ts` 并列；STT 自定义启动层迁入 `deploy/voice/stt/2pass/`，不复用上游 `stt-server` 源码改动，不新增独立服务进程或 npm 依赖。

## 复用与适配清单（防重复造轮子）

| 能力 | 已有实现 | 处理 |
|---|---|---|
| 录音/音频采集/worklet/WS 状态机/错误映射 | `packages/app/src/voice/controller.ts`、`pcm-worklet.js` | **直接复用**；只加可选 `diarizationSessionId` getter 拼 WS query；无会话参数时 URL/行为不变 |
| 浏览器能力探测/运行时 | `packages/app/src/voice/support.ts` | 直接复用 |
| 单路采集互斥 | `voice/capture-coordinator.ts` | 直接复用；新增模式不得绕过 |
| 模型来源 | `voice/model-source.ts`、`ai-session-slot.tsx` 注册 | 直接复用 `currentVoiceModel()` |
| 校对 HTTP 客户端/超时/失败语义 | `voice/proofread-api.ts` | 直接复用；`ProofreadApi` 不改签名 |
| 长文本校对切分/局部落回 | `voice-proofread-chunks.ts` | 直接复用（单人口述及多模式轮次校对） |
| 校对状态条/预览条/按钮 | `voice/voice-preview-strip.tsx`、`voice-proofread-strip.tsx`、`voice-button.tsx` | 直接复用；进度/状态文案经既有 `text` prop 或新增 i18n key，不另造状态条组件 |
| 文档草稿/校对/插入/清理 | `voice-draft-store.ts`、`voice-draft-controller.ts`、`voice-insert-target.ts`、`richtext-view.tsx` `改草稿` | **扩展复用**：旧 `VoiceDraft` 字段与行为保持；新增可选 session/模式/段落字段；插入仍走 `改草稿` 自动保存/冲突/撤销 |
| 文档语音面板/尺寸字号/视口钳制 | `voice-panel.tsx`、`voice-panel-prefs.ts` | 扩展现有面板；保留既有 `data-slot`、布局与单人口述行为；新视图同面板内切换 |
| 既有校对 LLM 路由/模型解析/专名表 | `packages/opencode/src/server/openhive/voice-proofread.ts` 导出的 `建模型调用`/`整理专名词表`/`词表环境变量` 等 | 复用模型解析/abort/thinking 选项/词表；新增 `voice-structure.ts` 只写新 prompt/校验/路由 |
| 两遍 STT（流式+离线+标点+数字+热词） | 外层 `tools/stt-2pass/stt_2pass.py`、`zh_numbers.py`、`configs/2pass.yaml` | 迁入 `deploy/voice/stt/2pass/` 纯搬迁后扩展；不重写 ASR/标点/热词 |
| 离线/流式 ASR 模型、VAD、标点 | `/d/stt-server` 上游模型 + 既有配置 | 直接复用；新增 `cam++` 模型与懒加载 |
| 既有 025 右栏语音/030 单人口述测试装置 | `voice/*.test.*`、`session-panel.test.tsx`、`e2e/voice/document-voice.spec.ts` | 作为回归基线；新增 031 测试前缀 `voice031-` 避免覆盖混淆 |
| Toast/i18n/存储探针/假 WS | `utils/toast.ts`、`i18n/*`、`voice-draft-store.test.tsx` 探针、e2e `routeWebSocket` | 直接复用既有模式 |

**新建的只有**：`voice/speaker-cluster`、`voice/turns`（纯逻辑）；`voice/diarization-api`、`voice/structure-api`（新接口客户端）；`voice/session-view`（双层/角色/轮次 UI）；`voice-structure.ts`（新 LLM 结构能力与事实校验）；`deploy/voice/stt/2pass/diarization.py`（说话人会话/embedding）；`deploy/voice/stt/2pass` 的既有启动层迁入。其余均为既有模块适配。

## 关键实现决策摘要（详见 research）

1. **STT 自定义启动层迁入仓库**：现有 `D:\project\study\openhive\tools\stt-2pass` 不在 git 仓库；先纯搬迁到 `deploy/voice/stt/2pass/` 并更新真栈/部署路径，再在其上扩展，避免项目产物漂移在外层。
2. **会话元数据通道**：前端多模式录音在既有 WS URL 增加本地 query `diarizationSession`（右栏/单人不传，URL 不变）；自定义启动层 ASGI 中间件把会话 ID 通过 contextvar 传入现有 `TwoPassStream`；段记录写入进程内会话表，`GET /stt/diarization/sessions/{id}` 取回；不改 `stt-server` 上游源码，不另起第二路音频 WS。
3. **cam++ CPU 懒加载**：`TwoPassBackend` 在首次带 `diarizationSession` 的会话才加载 `cam++`；只对每 VAD 段 PCM 取 192 维 embedding；embedding 失败 fail-open（段仍保留文本/时间，无 embedding）；段记录在发出 final 前写入，避免停止查询竞态；会话表内存 TTL/上限清理，不存音频。
4. **聚类前端纯函数**：在 `voice-speaker-cluster.ts` 实现确定性余弦平均连接层次聚类（双人=2、审讯默认=3/可配 2–4）；缺 embedding/低分离度标记低置信；人工合并/拆分/改名由前端状态与轮次重算完成，不引入 ML 依赖。
5. **语音栈复用与扩展**：复用 `createVoiceController`、`capture-coordinator`、`model-source`、`proofread-api`、`voice-proofread-chunks`、`voice-draft-store/controller/panel`、`voice-insert-target`；仅在 `voice/controller` 加可选会话 getter，在 `voice-draft-controller` 加模式分支/会话流程；旧单人口述行为与右栏零变化。
6. **单人口述段落 pass**：校对完成后调用新内核 `/openhive/voice/paragraph`；提示词只要求插入换行，后端程序校验「原文本是结果删除新增 `\n` 后的精确前缀/序列」（只允许插入 `\n`，非换行字符不变）；校验失败保留校对文本并提示；复用现有 path token/用户编辑作废机制。
7. **笔录/对话整理层**：新内核 `/openhive/voice/record` 输入结构化轮次+手动角色，输出结构化块（qa/dialogue/note/fallback），复用 proofread 的模型解析/词表；事实校验（数字/日期/金额/账号/电话/证件号/数量/专名表/否定/存疑标记/来源引用）在后端执行，按块拒绝并回退 fallback 块，前端展示原始轮次与提示。
8. **录音中只读**：单人口述保持现有可选编辑；双人/审讯录音中文本框只读，停止后在原始/整理层编辑；模式切换遇未插入草稿保持当前草稿模式并提示先插入/清空。
9. **角色映射与未映射边界**：审讯手动映射角色，未完成前只展示原始转写、不调用 `/record` 生成问答整理；不做模型推断角色/自动实名；映射/改名/合并拆分后同步更新两层显示，编辑原始文本使已生成整理稿标记过期/可重新生成。
10. **长时会话与部署**：2pass 配置与 deploy 配置把 `limits.max_session_seconds` 调到 ≥10800（满足 2 小时验收）；nginx 既有 `/stt/` 鉴权/代理复用；`cam++` 模型纳入 `deploy/voice/MODELS.md`/哈希校验；不改上游 stt-server 镜像/源码。
11. **隐私与降级**：不存整场音频、不落盘/不 localStorage/不上传外部、不建声纹库；会话模型/聚类/校对/整理失败逐项回退并提示，不伪造说话人/回答；无新持久化字段（仅内存草稿）。
12. **测试与 TDD**：FR-001..FR-030 覆盖守卫新测试前缀 `voice031-`；单元（聚类/轮次/段落/校验/会话）→ 组件（模式/双层/角色/只读/进度）→ 集成（假 diarization/structure）→ e2e 假 STT → 部署/Python 测试 → 2 小时/真实样本人工验收；先红后绿、变异验证、未跑缺口登记。

## 实现顺序（TDD：先红后绿 + 变异）

| 步 | 范围 | 完成判据（命令 → 结果） |
|---|---|---|
| S0 | **纯搬迁**：外层 `tools/stt-2pass` 迁入 `deploy/voice/stt/2pass/`，更新部署/真栈路径与最小 Python 回归 | `pytest` 最小回归通过；`bun deploy/voice/assert-assets.ts` 通过（新路径断言）；现有测试无回归；独立提交（重构与功能分离） |
| S1 | 内核结构 API：`voice-structure.ts`（段落/record 提示词、纯函数校验、路由）+ 共享模型辅助复用 | `packages/opencode` 新测试先红后绿；既有 proofread 测试全绿；`typecheck` 绿 |
| S2 | Python STT 说话人元数据：`diarization.py` 会话表/中间件/路由 + `stt_2pass.py` 懒加载 cam++/段 embedding/时间戳 | `pytest` 新测试先红后绿（fake model/ASGI 客户端）；无会话参数不加载 cam++；2pass 配置/limits 更新；部署静态断言绿 |
| S3 | 前端纯逻辑：`voice-speaker-cluster`/`voice-turns`/`voice-session-types`/`diarization-api`/`structure-api` + store/controller 模式扩展 | 新 `voice031-*` 纯逻辑/控制器测试先红后绿；现有 030/025 测试全绿；`packages/app` typecheck 绿 |
| S4 | 文档语音 UI：模式选择、录音只读、进度/状态、原始层/整理层、角色映射、改名/合并拆分、来源跳转、插入两个出口 | `voice031-panel`/`voice031-session-view`/`voice031-richtext` 测试先红后绿；既有 `voice-panel`/`voice-richtext` 测试全绿 |
| S5 | 真浏览器 e2e + FR 覆盖守卫 + 回归/门禁 | `voice031-fr-coverage.test.ts` 30/30；`chromium-voice` 新 spec 全绿 + 既有 `document-voice.spec.ts` 全绿；`bun run lint`、两个包 typecheck、受影响测试全绿 |
| S6 | 长时/真实验收与部署验证（按环境执行） | 2 小时合成/真实录音 CPU 验收；真实单麦审讯样本人工核对；cam++ 模型/部署配置校验；未跑项写入缺口表 |

**提交拆分**：S0 纯迁移提交 → S1 内核结构 API → S2 STT 说话人元数据 → S3 前端逻辑/API → S4 UI → S5 测试/e2e/门禁 → S6 验收证据。每个提交标注「保留的定制」，引用命中 `LEARNINGS`（如 `#002-06` 单一出处、`#010-05` 过期回包不覆盖、`#003-03` 三类结论、`#013-12` DOM 断言、`#005-03` cleanup、`#006-29` 报告≠转述）。

## FR 覆盖矩阵（实现落点 / 测试落点）

| FR | 实现落点 | 测试落点（用例标题含 `FR-NNN`） |
|---|---|---|
| FR-001 | `voice-panel.tsx` 仅文档编辑态模式选择；默认单人口述 | `voice031-panel.test.tsx`、`voice031-richtext.test.tsx`（右栏/预览/不可用不出现） |
| FR-002 | 不改 `SessionPanel` 接口；`voice/controller` 新增字段可选；右栏不传会话参数 | `session-panel.test.tsx` 既有回归、`voice031-richtext.test.tsx` 右栏无入口断言 |
| FR-003 | 模式切换逻辑（store/panel/controller）：有未插入草稿时提示/保持模式 | `voice031-panel.test.tsx`、`voice031-richtext.test.tsx` |
| FR-004 | 复用 `capture-coordinator`/`isVoiceSupported`/`available` | 既有 `capture-coordinator.test.tsx`、`voice-richtext.test.tsx`、`voice031-richtext.test.tsx` |
| FR-005 | 控制器单人口述分支跳过 diarization；Python 无会话参数不提取 | `voice031-session-controller.test.tsx`、`deploy/voice/stt/2pass/tests/test_diarization_sessions.py`、`voice031-panel.test.tsx` |
| FR-006 | 复用 030 校对编排/`voice-proofread-chunks`/`proofread-api` | 既有 `voice-draft-controller.test.tsx` 全绿 + `voice031-session-controller.test.tsx` 单人口述回归 |
| FR-007 | 内核 `/paragraph` + 新增 `voice/structure-api.ts` + 控制器段后调用 | `openhive-voice-structure.test.ts`、`voice031-session-controller.test.tsx`、`voice031-panel.test.tsx` |
| FR-008 | 既有 `voice-panel`/`voice-draft-controller` 单人口述路径保留 | 既有 `voice-panel.test.tsx`、`voice-draft-controller.test.tsx`、`voice-richtext.test.tsx` 全绿 |
| FR-009 | `voice-speaker-cluster.ts`/`voice-turns.ts`/`voice031-session-controller`/`voice-session-view` | `voice031-speaker-cluster.test.ts`、`voice031-turns.test.ts`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-010 | `voice-session-view`/store 说话人标签改名同步两层 | `voice031-session-view.test.tsx`、`voice031-richtext.test.tsx` |
| FR-011 | `/record` dialogue 模式 + `voice-session-view` 整理按钮/切换 | `openhive-voice-structure.test.ts`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-012 | `/record` fail-open + `structure-api` 失败保留原始层 | `openhive-voice-structure-route.test.ts`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-013 | 聚类人数模式配置（dialogue=2/interrogation=3，2–4 range） | `voice031-speaker-cluster.test.ts`、`voice031-panel.test.tsx` |
| FR-014 | `voice-session-view` 手动角色映射/未映射只出原文/改名/合并拆分/低置信 | `voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`、`voice031-panel.test.tsx` |
| FR-015 | 轮次校对（复用 `proofread-api`/`voice-proofread-chunks`）+ 保留角色/时间 | `voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-016 | `/record` interrogation 结构化 Q/A 块 + `sourceTurnIds` + UI 来源跳转 | `openhive-voice-structure.test.ts`、`voice031-session-view.test.tsx`、`voice031-richtext.test.tsx` |
| FR-017 | interrogation 提示词规则 + `voice-structure` 输出解析/合并规则 | `openhive-voice-structure-prompt.test.ts`、`openhive-voice-structure.test.ts` |
| FR-018 | `voice-turns.ts` 沉默缺口 + 原始层展示；整理层不生成回答 | `voice031-turns.test.ts`、`voice031-session-view.test.tsx`、`voice031-session-controller.test.tsx` |
| FR-019 | `voice-structure.ts` 后端事实校验 + `fallback` 块 + UI 回退提示 | `openhive-voice-structure.test.ts`、`voice031-session-view.test.tsx`、`voice031-session-controller.test.tsx` |
| FR-020 | `voice-session-view` 两插入出口复用 `applyInsert`/`改草稿` | `voice031-richtext.test.tsx`、`voice031-session-view.test.tsx` |
| FR-021 | 控制器阶段状态/进度；生命周期清理复用现有 token/lifecycle | `voice031-session-controller.test.tsx`、`voice031-panel.test.tsx`、`voice031-richtext.test.tsx` |
| FR-022 | 增量会话 store/Python 元数据；2pass limits；控制器不整场重跑 | `deploy/voice/stt/2pass/tests/*`、`voice031-session-controller.test.tsx`、人工 2h 验收（quickstart） |
| FR-023 | `voice-panel.tsx` 多模式 textarea 只读；单人口述保持编辑 | `voice031-panel.test.tsx`、`voice031-richtext.test.tsx` |
| FR-024 | 会话流程降级（无 embedding/聚类失败→原始转写+提示）；UI 手动修正 | `voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx`、e2e |
| FR-025 | `structure-api`/控制器/UI fail-open；后端超时/无效 JSON | `openhive-voice-structure-route.test.ts`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-026 | 全内存 store/会话表；无音频落盘；结构测试探针/e2e 路由断言 | `voice-draft-store.test.tsx` 回归、`voice031-session-controller.test.tsx`、`voice031-richtext.test.tsx`；Python 会话表内存测试 |
| FR-027 | `/paragraph`、`/record` 输出模板/块结构校验；前端按模板渲染 | `openhive-voice-structure.test.ts`、`voice031-session-view.test.tsx` |
| FR-028 | 复用 `整理专名词表`/`OPENHIVE_VOICE_GLOSSARY`；会话内改名/编辑/重新整理 | `openhive-voice-structure.test.ts`、`voice031-session-controller.test.tsx`、`voice031-session-view.test.tsx` |
| FR-029 | 复用 030/025 模块与入口条件，不扩右栏/其他编辑器 | 既有 `document-voice.spec.ts`、`voice-panel.test.tsx`、`voice-richtext.test.tsx`、`session-panel.test.tsx` 全绿 |
| FR-030 | `voice/controller` 可选字段不改变默认路径；2pass 无会话参数不提取；既有协议/热词/数字逻辑保留 | `voice/controller.test.ts` 既有回归、`deploy/voice/stt/2pass/tests/*`、`voice031-session-controller.test.tsx` |

> 覆盖守卫：新增 `packages/app/src/center/views/richtext/voice031-fr-coverage.test.ts` 扫描 `voice031-*.test.ts(x)` 的 `test/it` 标题；旧 `voice-fr-coverage.test.ts` 只扫描 `voice-*.test.*`，两者文件前缀隔离、互不污染。

## 关键风险与缓解

| 风险 | 缓解 |
|---|---|
| 单麦远场/同性别/抢话导致聚类错误 | 先按轮流发言假设；低置信提示 + 手动合并/拆分/改名；不承诺重叠分离；真实验收记录失败矩阵 |
| 2 小时长时 CPU/内存/会话超时 | 增量段 embedding 不存音频；2pass `max_session_seconds` 调至 ≥10800；内存会话表 TTL/上限；2h 合成 + 人工验收；线程池避免阻塞事件循环 |
| 自定义 STT 启动层不在仓库导致漂移 | S0 纯搬迁进仓库；更新真栈/部署路径；加 Python 回归/静态部署断言 |
| 事实校验误杀或漏网 | 后端确定性受保护片段校验 + 按块 fallback + 原文可回看；真实样本人工抽查；不自动下结论 |
| 流式/停止查询竞态 | 段记录先于 final 事件写入会话表；前端停止后再取；会话缺失时降级原始文本 |
| 右栏/030 回归 | 只加可选字段/分支；默认路径测试/e2e 全绿；新测试前缀隔离 |
| 上游合并冲突 | `stt-server` 源码不动；新文件为主；现有文件只加可选接口/路由注册；迁移与功能拆提交 |

## Complexity Tracking

> 无 Constitution Check 违规项，无需豁免。

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| 无 | — | — |

## 自检（plan 完成后）

- Spec 覆盖：FR-001..FR-030 均有模块/测试落点（见矩阵与契约）；TDD-001..TDD-010 在 S0–S6 落实；SC-001..SC-012 可由单测/组件/接口/e2e/人工验收断言。
- 范围守卫：右栏不变、仅 `.md/.txt` 文档三模式、单人口述不分离、双人默认原文+可选整理、审讯手动映射双层、未映射只出原文、录音中只读、2 小时验收、反馈闭环后置、无新增持久化/音频落盘/外部上传/自动声纹。
- 复用约束：不新建第二套语音引擎/保存链路/模型调用实现；新增文件限定于聚类/轮次/接口客户端/结构视图/结构 API/STT diarization 模块。
- 产物：`plan.md`、`research.md`、`data-model.md`、`contracts/stt-diarization.md`、`contracts/voice-structure-api.md`、`contracts/voice-ui-state.md`、`quickstart.md`。
