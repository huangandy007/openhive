# Implementation Plan: .md / .txt 文档编辑语音输入

**Branch**: `feat/030-document-voice-input`（隔离 worktree `.claude/worktrees/030-document-voice-input`，基线 `14bfdfabfc`；主检出 `multi-tenant` 未改） | **Date**: 2026-12-25 | **Spec**: [spec.md](./spec.md)

**Input**: `docs/superpowers/specs/030-document-voice-input/spec.md`（已澄清）
（设计来源：`docs/superpowers/specs/2026-12-25-文档编辑语音输入-design.md`；澄清后的 spec 为唯一需求口径）

**说明**：本文件由 `/speckit-plan` 生成并已逐节自检；生成前特征目录仅有 `spec.md` 与 `checklists/requirements.md`，无既有 `plan.md` 可复用。

## Summary

在 `.md` / `.txt` 文档正文编辑器（`RichtextView`）的编辑态增加「语音草稿区 → 确认/自动校对 → 插入正文」能力：

- 语音识别 `final` **只追加到语音面板文本框**，不直接改正文；用户可人工编辑、再次录音继续追加；
- 关闭话筒并自然定稿后，对文本框**全部文字**自动调用既有 LLM 校对接口（`/openhive/voice/proofread`），成功替换、失败/无模型/空白保护原文；
- 点击「插入」时把全文插入正文当前光标/选区（焦点在按钮用上次光标；从未定位则末尾），走既有 `draft-store` 的 `改草稿` → 自动保存/冲突检测/原生撤销；成功后清空该文档语音草稿并收起面板；
- 语音草稿**按文档路径在内存中保留**，切换文档/预览/卸载自动取消录音与在途校对但不丢草稿、不串文档；页面刷新不保留；
- 同一页面右栏 AI 输入框与文档语音入口**单路采集互斥**：共享采集协调器，被阻止方禁用并提示「另一处正在语音输入」，不发起录音或权限请求。

**复用优先（用户硬约束）**：复用 025 语音状态机/WS/音频采集/能力探测/校对客户端/预览条/校对状态条、右栏 `local.model.current()` 模型来源、`RichtextView` 既有 `draft-store` 与自动保存/撤销链路、i18n/Toast/既有测试装置；**不新建第二套语音引擎、不复制校对 HTTP 客户端、不新建保存/冲突机制、不新增 npm 依赖、不改后端 STT/校对协议**。逐项见 [research.md](./research.md) 与下方「复用与适配清单」。

## Technical Context

**Language/Version**: TypeScript 5.8；SolidJS 1.9.10（非 React）；Vite 7.1.4 + Tailwind v4；Bun 1.4.4。

**Primary Dependencies**: 复用仓库既有：`solid-js`、`@opencode-ai/ui/v2`（`Icon`/`IconButtonV2`）、`@opencode-ai/session-ui` 的 `insertPromptInputText` 语义（仅作 textarea 版参考，不直接用于 textarea）、`@/context/language`、`@/utils/toast`、025 语音模块与 `createProofreadApi`。**不新增依赖**。

**Storage**: **无持久化**。语音草稿与校对状态仅存前端内存（模块级 Solid signal Map，按 `props.path` 键控）；界面高度/字号仅模块级会话内信号；不写项目文件、不写 localStorage/IndexedDB。只有点击「插入」后经既有 `改草稿` 进入文档保存链路。

**Testing**: `bun test`（`packages/app` 内，带 `timeout`）：纯逻辑单元 happy-dom（`--conditions=solid`，不含 `.test.tsx`）+ 组件与需要 Solid 客户端构建的测试（`.test.tsx`，`--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`）；Playwright 真 Chromium（`chromium-voice` 假麦克风 + `routeWebSocket` 假 STT + mock 校对/文件接口）与真栈 e2e；FR-001..FR-022 覆盖检查测试；变异验证按 TDD-004，证据见 `tdd-evidence.md`。根目录 `bun test` 禁止。

**Target Platform**: PC 桌面 Chrome/Edge 100+；公安内网浅色中文界面；无移动端、无暗色新增。

**Project Type**: Bun monorepo 中的前端特性（`packages/app`），后端零改动。

**Performance Goals**:
- 文档语音面板开关、入口/按钮状态切换、final 追加、草稿按路径读写均为主线程同步 O(n)（草稿文本量级为单次口述，通常 < 1500 字；不引入轮询渲染抖动，计时只在录音/定稿期更新）；
- 右侧/文档互斥状态响应式即时生效（同一 tick 禁用另一方）；
- 校对仅一次请求、35s 既有超时；不阻塞文本编辑、录音重开或插入（插入会取消在途校对）。

**Constraints**:
- 仅 `.md` / `.txt` 的编辑态；预览态、只读态与其他编辑器零入口；
- 最小化上游合并冲突：改动集中 fork 既有目录与新增文件，不碰 `packages/opencode`、不碰 `packages/ui`、不改 `sql.ts`、不改 `draft-store` 既有对外契约；
- 保持右栏 025 既有语音行为无回归（只加协调器与可选 disabled/hint）；
- 无死循环/OOM；测试必须带 `timeout`；不自动提交/推送（除非用户明确要求）；
- 隐私：音频走既有同源 STT；校对只发语音文本框文字；未插入草稿只在内存；页面刷新即清；换项目/工作区卸载清空。

**Scale/Scope**: 单页面单个用户；草稿条目数=同时打开过的文档数（个位数～几十），每次录音数百～数千字；不做跨设备/跨刷新/多人协同。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条款 | 本 plan 的落实 | 结论 |
|---|---|---|
| §一 边界：openhive 是 fork，需持续并上游 | 改动全在 `packages/app` fork 既有模块/新模块；不碰后端核心、`packages/ui`、上游高频文件；`RichtextView`/`SessionPanel` 为 fork 已有入口，仅增局部接线 | PASS |
| §一 边界：MUST NOT 实时协同 WebSocket | 复用 025 的单向音频 WS（宪法 §一 v1.3.1 裁定：非协同用途不在此限）；无文档协同/CRDT/presence | PASS |
| §二-I 最小化上游冲突 | 通用语音模块从 `ai-session/voice` 搬到 `voice/` 是**先独立重构提交**（逻辑不变）；新功能再提交；不新建平行资产/框架 | PASS |
| §二-II 品牌化走配置 | 无品牌/环境硬编码；i18n 走既有机制 | PASS |
| §二-III 物理隔离优先 | 不新增持久化/存储；语音草稿仅在当前页面内存，按路径隔离；不触碰用户数据/DB | PASS |
| §二-IV 权限下沉执行层 | 语音功能开关仍由 `identity.features.voice`（服务端）控制；本 feature 不改鉴权/权限；前端隐藏不作为权限替代 | PASS |
| §二-V 侵入是「加」不是「改」 | 新增文件为主；既有文件仅加可选 prop/可选回调/可选文案覆盖/单点挂载；右栏行为保持 | PASS |
| §三 依赖方向 | `center/views` 只 import 共享 `@/voice`，不 import 后端内部实现；`ai-session` 与 `center` 不互相依赖 | PASS |
| §三 数据分类 | 无业务数据/核心数据写入；不混存储 | PASS |
| §四 禁止模式 | 不碰 `sql.ts`；不硬编码品牌；不以隐藏代权限；**重构与新功能拆两提交**；无新依赖 | PASS |
| §五 质量门禁 | 计划：`bun run lint`、`packages/app` typecheck、受影响测试 + 新测试全绿、真浏览器验收；隔离（按路径草稿/项目切换清空） | PASS |
| §八 前端设计 | SolidJS 原生换皮；仅用既有语义 token（`v2-*`）；仅中文；不引 React；不手改 colors.css | PASS |
| §六 治理 | 本表即 Constitution Compliance 自查；无 CRITICAL 违规 | PASS |

**Post-Phase 1 re-check**：设计产物（`research.md` / `data-model.md` / `contracts/` / `quickstart.md`）仍满足以上全部原则；无违规项，无需 Complexity Tracking 豁免。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/030-document-voice-input/
├── spec.md              # 已完成（含 5 条澄清）
├── plan.md              # 本文件
├── research.md          # Phase 0：复用盘点 / 12 条决策 / 风险
├── data-model.md        # Phase 1：草稿/偏好/采集 owner/插入目标/状态机/生命周期
├── contracts/
│   ├── voice-shared-interfaces.md   # 共享语音层 + 协调器 + 模型源 + 右栏适配
│   └── document-voice-ui.md         # RichtextView 接入 + 文档 store/控制器/UI 契约
├── quickstart.md        # 验证命令、e2e 场景、人工验收清单、TDD 口径
├── tdd-evidence.md      # 复审 B 直接重跑的 TDD 变异证据 + Fix A 记录索引 + SC-009 口径
└── checklists/
    └── requirements.md  # spec 质量清单（已 16/16）
```

### Source Code（按提交拆分的文件清单）

```text
# ── 提交 1：纯重构（先合入，逻辑零变化）──────────────────────────────
packages/app/src/voice/                      [新目录]
├── types.ts                                 [移] 原 ai-session/voice/types.ts；新增 ProofreadPhase/VoiceProofreadStatus 类型
├── controller.ts / .test.ts                 [移]
├── pcm-worklet.js / .d.ts / .test.ts        [移]
├── support.ts / .test.ts                    [移]
├── proofread-api.ts / .test.ts              [移]
├── voice-button.tsx / .test.tsx             [移]（提交 1 仅搬位置，行为不变）
├── voice-preview-strip.tsx / .test.tsx      [移]
└── voice-proofread-strip.tsx / .test.tsx    [移]
packages/app/src/ai-session/voice/           [留]
├── insert-queue.ts / .test.ts               [改 import] 引共享 controller 的 VOICE_ERROR
├── proofread-run.ts / .test.ts              [改 import] ProofreadPhase 来自 @/voice/types；保留 re-export
├── proofread-replace.ts / .test.ts          [留]
└── caret.ts                                 [留]
packages/app/src/ai-session/session-panel.tsx [改 import]
packages/app/src/ai-session/session-panel.test.tsx [改 import]
packages/app/src/ai-session/ai-session-slot.tsx [改 import]

# ── 提交 2：共享语音能力适配 + 单路采集协调 + 模型源 ─────────────────
packages/app/src/voice/
├── controller.ts                            [改] Deps 增可选 onStateChange；setPhase 通知
├── capture-coordinator.ts / .test.tsx       [新] 唯一 owner / blocked / 响应式
├── model-source.ts / .test.ts               [新] 注册右栏同一模型 getter
├── voice-button.tsx / .test.tsx             [改] 可选 disabled/hint
├── voice-proofread-strip.tsx / .test.tsx    [改] 可选 text / unavailable
└── types.ts                                 [改] 补类型
packages/app/src/ai-session/
├── session-panel.tsx                        [改] 协调器接入、guard、释放、blocked 传 VoiceButton
├── session-panel.test.tsx                   [改+新] 新增 [FR-018] 互斥/释放/回归
└── ai-session-slot.tsx                      [改] 注册/注销 model source

# ── 提交 3：文档语音草稿与控制器（纯逻辑/存储，先测后写）────────────
packages/app/src/center/views/richtext/
├── voice-draft-store.ts / voice-draft-store.test.tsx             [新] 按路径内存草稿 + 校对状态/路径代次 + 码点计数
├── voice-panel-prefs.ts / voice-panel-prefs.test.tsx             [新] 高度/字号范围/步进/会话内记忆（不持久化）
├── voice-insert-target.ts / voice-insert-target.test.ts         [新] 选区解析 + textarea 插入配方（值校验回退）
└── voice-draft-controller.ts / voice-draft-controller.test.tsx   [新] 采集/追加/输入法队列/共享校对代次/插入守卫/清空/插入/生命周期

# ── 提交 4：文档面板 UI + RichtextView 接入 + 文案 ──────────────────
packages/app/src/center/views/richtext/
├── voice-panel.tsx / voice-panel.test.tsx   [新] DocumentVoice：入口/面板/预览条/校对条/操作栏
├── voice-richtext.test.tsx                  [新] 挂载 创建RichtextView + 真实 draft-store 的组件集成
└── voice-fr-coverage.test.ts                [新] FR-001..FR-022 测试名覆盖守卫
packages/app/src/center/views/richtext-view.tsx [改] 导出 创建RichtextView(voice?)；编辑态挂 DocumentVoice；记忆选区；插入目标
packages/app/src/i18n/en.ts / zh.ts         [改] 新增 voice.document.* / voice.capture.busy
packages/app/src/i18n/voice.test.ts         [改] key 清单/数量同步
packages/app/src/workspace/workspace-entry.tsx [改] 换项目/卸载时清空语音草稿
packages/app/src/workspace/workspace-entry.test.tsx [改] 换项目清空回归
# 右栏兼容：在既有 ai-session/session-panel.test.tsx 追加 [FR-018] 用例（不新建重型 fixture）

# ── 提交 5：真浏览器验收资产（按环境可跑）──────────────────────────
packages/app/e2e/voice/document-voice.spec.ts          [新] 真 Chromium + 假麦克风/WS + 校对替身
packages/app/e2e/real-stack/richtext-voice-real.spec.ts [新] 真栈真保存/撤销/切换/互斥（test.use 假麦克风 + 拦 /openhive/auth/me 补 features.voice）
packages/app/e2e/real-stack/playwright.config.ts       [改] 仅说明注释；不放全局 OPENHIVE_VOICE_ENABLED / 假麦克风参数
packages/app/e2e/tsconfig.json                          [改] 纳入 ./voice/**/*.ts 及其 i18n 依赖，voice spec 纳入 typecheck:e2e
```

**后端**：`packages/opencode/**`、`packages/ui/**`、STT/nginx/DB **零改动**。

**Structure Decision**：沿用现有 `packages/app` 模块边界——共享语音在 `src/voice/`；右栏专属留在 `src/ai-session/voice/`；文档专属放 `src/center/views/richtext/`；`RichtextView` 只增加一层条件挂载与插入目标接线；i18n/Toast/测试装置全部用既有机制。

## 复用与适配清单（防重复造轮子）

| 能力 | 已有实现 | 处理 |
|---|---|---|
| 录音/WS/音频 worklet/状态机/取消/错误映射 | `ai-session/voice/controller.ts`、`pcm-worklet.js` | 搬迁共享后**直接复用**，只加可选 `onStateChange` |
| 浏览器能力探测/运行时工厂 | `ai-session/voice/support.ts` | 搬迁后直接复用 |
| 校对 HTTP 客户端/超时/返回形状 | `ai-session/voice/proofread-api.ts` | 搬迁后直接复用；文档只按 `ok/failed` 与 `corrected/text` 处理 |
| 预览条（实时文字/计时/取消） | `voice-preview-strip.tsx` | 直接复用 |
| 校对状态条 | `voice-proofread-strip.tsx` | 适配可选 `text`/`unavailable`，旧行为不变 |
| 右栏话筒按钮 | `voice-button.tsx` | 适配可选 `disabled/hint`；文档操作栏用文字按钮复用同一 `VoiceState` 判据 |
| 右栏模型解析 | `ai-session-slot.tsx` `现在认的模型`（`local.model.current()`） | 用 `model-source` 注册表复用同一 getter，不重写判断 |
| 文档草稿写入/自动保存/冲突/撤销 | `richtext/draft-store.ts` `改草稿` | 插入只调 `改草稿`，不新建保存链路 |
| `.md/.txt` 编辑态、工具栏、预览切换 | `richtext-view.tsx`、`richtext-toolbar.tsx` | 挂载语音入口/面板；不改工具栏与预览逻辑 |
| contenteditable 文本插入配方 | `session-ui/.../insert.ts` | 复用「execCommand 优先 + 回退」思路；因 `<textarea>` 不能用 Selection，新增 textarea 版小函数 |
| i18n / Toast / 错误文案 | `i18n/en.ts`、`zh.ts`、`utils/toast.ts`、`VOICE_ERROR` | 直接复用；新增文档固定中文 key |
| 测试装置 | `voice/*.test.ts(x)` 假媒体/WS/AudioContext；`richtext-view.test.tsx`；`e2e/voice` 假麦克风 | 复用；新增文档测试沿用同套模式 |
| 音频协议/校对接口/身份开关 | `/stt/ws/transcribe`、`/openhive/voice/proofread`、`identity.features.voice` | 零改动复用 |

**新建的只有**：`capture-coordinator.ts`（跨入口互斥，源码无对应物）、`model-source.ts`（共享右栏模型 getter）、文档侧 `voice-draft-store/prefs/insert-target/draft-controller/voice-panel`（文档专属状态与 UI）。

## 实现顺序（TDD：先红后绿 + 变异）

| 步 | 范围 | 完成判据（命令 → 结果） |
|---|---|---|
| S0 | 搬迁共享语音层（纯重构提交） | 移动后的 025 语音测试 + 右栏测试全绿；`bun run typecheck` 绿；`git diff` 无逻辑变化 |
| S1 | 共享适配：`onStateChange`、`capture-coordinator`、`model-source`、`VoiceButton` disabled/hint、`VoiceProofreadStrip` text/unavailable | 各单测/组件测试红→绿；既有 025 测试保持全绿 |
| S2 | 右栏协调接线 + 互斥提示/释放 | `session-panel.test.tsx` 新增 FR-018 用例红→绿；既有右栏语音/校对/取消/切会话用例全绿；导出/导入命令不受影响 |
| S3 | 文档 store / prefs / insert-target / controller（含输入法队列、共享校对代次/竞态、清空、插入守卫、生命周期） | `richtext/voice-*.test.ts(x)` 先红后绿（store/prefs/controller 为 `.test.tsx`，browser 条件）；覆盖 FR-003/005/006/007/008/009/010/011/012/013/014/015/016/017/019/020 |
| S4 | `DocumentVoice` UI + `RichtextView` 接入 + i18n + 项目切换清空 | `voice-panel.test.tsx`、`voice-richtext.test.tsx`、`voice.test.ts`、workspace-entry 回归红→绿；`richtext-view.test.tsx`/`draft-store.test.ts` 全绿 |
| S5 | FR 覆盖守卫 + 全量门禁 + 变异验证 | `voice-fr-coverage.test.ts` 通过（22/22）；`bun run lint`、`packages/app` typecheck、受影响测试全绿；按 spec TDD-004 逐项拆实现记录红用例 |
| S6 | 真浏览器 e2e + 真栈验收 | `chromium-voice` 的 `document-voice.spec.ts` 全绿（含真实撤销/几何/互斥）；真栈 `richtext-voice-real.spec.ts` 按环境执行并如实记录；未跑项进缺口表 |

**提交拆分**：S0 单独重构提交；S1–S2 右栏共享/协调；S3–S4 文档语音（可按 store/controller/UI 再拆）；S5 测试/门禁；S6 e2e。提交信息标注「这是要保留的定制」并引用命中的 `LEARNINGS`（如 `#002-06` 单一出处、`#013-12` DOM 不存在断言、`#005-32` 几何归真浏览器、`#005-27` 挂载前提、`#005-03` cleanup、`#010-05` 后到不覆盖、`#008-04` 状态可达性）。

## FR 覆盖矩阵（实现落点 / 测试落点）

| FR | 实现落点 | 测试落点（测试名含 `FR-NNN`） |
|---|---|---|
| FR-001 | `richtext-view.tsx` 渲染条件（仅 `.md/.txt` 编辑态） | `voice-richtext.test.tsx`（编辑/预览/范围外扩展名） |
| FR-002 | `RichtextView` 默认 `available`（身份 + `isVoiceSupported`） | `voice-richtext.test.tsx`（不可用不渲染）；既有 `support.test.ts` 能力矩阵 |
| FR-003 | `voice-panel.tsx` 入口条（无草稿点击开始 / 有草稿只展开 / N 字） | `voice-panel.test.tsx`、`voice-richtext.test.tsx` |
| FR-004 | `voice-panel.tsx` 结构、原生按钮、预览/校对条互斥、mousedown | `voice-panel.test.tsx` |
| FR-005 | `voice-draft-controller.ts` 乒乓开关 + `onFinal` 追加（不写正文） | `voice-draft-controller.test.tsx`、`voice-richtext.test.tsx` |
| FR-006 | 控制器追加/输入法队列/选区跟随/编辑重置状态 | `voice-draft-controller.test.tsx`、`voice-panel.test.tsx` |
| FR-007 | `cancelRecording()`（保留 final、不校对、面板展开） | `voice-draft-controller.test.tsx`、`voice-panel.test.tsx` |
| FR-008 | `voice-panel-prefs.ts` 高度/字号范围步进；面板 style/按钮禁用 | `voice-panel-prefs.test.tsx`、`voice-panel.test.tsx`、`voice-richtext.test.tsx` |
| FR-009 | 控制器自然收尾触发、全文输入、空/空白不调用、重录再校对 | `voice-draft-controller.test.tsx` |
| FR-010 | `model-source.ts` + 既有 `createProofreadApi`；无模型 `unavailable` | `voice/model-source.test.ts`、`voice-draft-controller.test.tsx`；`proofread-api.test.ts` 既有 |
| FR-011 | 控制器结果处理/代次快照/取消归 `idle`/编辑清已校对 | `voice-draft-controller.test.tsx`、`voice-panel.test.tsx` |
| FR-012 | `clear()` 清草稿/状态/取消校对，不动正文；录音中继续 | `voice-draft-controller.test.tsx`、`voice-richtext.test.tsx` |
| FR-013 | `voice-insert-target.ts` 选区解析 + `RichtextView` 上次选区/末尾回退 | `voice-insert-target.test.ts`、`voice-richtext.test.tsx` |
| FR-014 | `RichtextView` 插图后调 `改草稿`（自动保存/冲突/撤销）+ 选区 | `voice-richtext.test.tsx`（保存替身/冲突/选区）；e2e 真撤销 |
| FR-015 | `insert()` 成功清草稿并收起/失败保留提示；按钮禁用态 | `voice-draft-controller.test.tsx`、`voice-panel.test.tsx`、`voice-richtext.test.tsx` |
| FR-016 | `voice-draft-store.ts` 按路径隔离；生命周期 `cancelForLifecycle()` | `voice-draft-store.test.tsx`、`voice-draft-controller.test.tsx`、`voice-richtext.test.tsx` |
| FR-017 | `capture-coordinator.ts`；右栏与文档接入、禁用提示、释放 | `voice/capture-coordinator.test.tsx`、`session-panel.test.tsx`（`[FR-018]` 同套互斥断言）、`voice-richtext.test.tsx` |
| FR-018 | `SessionPanel` 只加协调 guard/释放与 `VoiceButton` 可选 disabled/hint | `session-panel.test.tsx` 既有语音用例 + 新增 `[FR-018]` |
| FR-019 | `onError` 复用 key/toast、释放协调器、保留草稿/面板；插入失败 toast | `voice-draft-controller.test.tsx`、`voice-panel.test.tsx`、`session-panel.test.tsx` 既有错误路径 |
| FR-020 | 仅内存 store + 校对仅发文本框全文 + 后端零改动 | `voice-draft-store.test.tsx`（无 localStorage）、`voice-draft-controller.test.tsx`（请求文本）、gate 无后端 diff |
| FR-021 | 现有 `RichtextView` 编辑/保存/预览/撤销不改语义；仅条件挂载 | 既有 `richtext-view.test.tsx`、`draft-store.test.ts` 全绿 + `voice-richtext.test.tsx` 切预览用例 |
| FR-022 | 新增 i18n key + 面板固定文案 + `VoiceProofreadStrip` 文案覆盖 | `voice-panel.test.tsx`、`i18n/voice.test.ts`、`voice-proofread-strip.test.tsx` |

> 覆盖守门：`voice-fr-coverage.test.ts` 扫描 `richtext/voice-*.test.*`（以及 `ai-session/session-panel.test.tsx` 的 `[FR-018]`）中的 `FR-NNN`，缺任一即红。

## 关键实现决策摘要（详见 research）

1. **先搬迁后开发**：共享语音模块先纯搬迁合并，避免「重构+新功能」混提交；`ProofreadPhase` 类型上移，右栏专属逻辑不动。
2. **采集中枢复用**：文档侧直接实例化 `createVoiceController`，不自研录音/WS/定稿；只加可选 `onStateChange` 感知自然收尾。
3. **单路采集协调器**：全局纯状态 + Solid signal；右栏 owner `"prompt"`、文档每实例唯一 owner；校对不占麦；所有出口 release。
4. **模型源**：右栏在 `LocalProvider` 内注册 `现在认的模型` getter；文档只读；拿不到 => 未校对/保留原文。
5. **文档校对自编排但复用客户端**：全文替换语义与右栏唯一片段替换不同，故不复用 `proofread-run`；复用 `ProofreadApi`、状态条与代次模式；编辑/切走状态按澄清回 `idle`。
6. **插入复用 `改草稿`**：「execCommand 优先 + setRangeText 回退」仅覆盖 textarea 写入；自动保存/冲突/撤销由既有链路负责。
7. **内存草稿按 path**：模块级 Solid signal Map；`N 字` 用 Unicode 码点；换项目/工作区卸载清空；不写任何持久存储。
8. **UI 隔离挂载**：`DocumentVoice` 仅 `编辑态 && .md/.txt && 语音可用` 时挂载，避免给既有 `RichtextView` 裸挂测试加 Provider 前提；工厂注入便于测试。
9. **固定文案精确**：文档专用 i18n key；`VoiceProofreadStrip` 可选 `text` 覆盖；右栏旧文案保持不变。
10. **真浏览器验证**：happy-dom 不验布局与撤销；撤销/拖动/互斥/真保存由 Playwright 真 Chromium 与真栈补。

## Complexity Tracking

> 无 Constitution Check 违规项，无需豁免。

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| 无 | — | — |

## 自检（plan 完成后）

- Spec 覆盖：FR-001..FR-022 均有对应模块/测试落点（见 `contracts/document-voice-ui.md` 行为契约与 `quickstart.md`）；TDD-001..TDD-010 在 S5/S6 落地；SC-001..SC-011 可由组件/单元/e2e 断言。
- 范围守卫：无后端/STT/协议修改；无其他编辑器/语音命令/快捷键/移动端/暗色/跨刷新持久化；不新增依赖。
- 产物：`plan.md`、`research.md`、`data-model.md`、`contracts/voice-shared-interfaces.md`、`contracts/document-voice-ui.md`、`quickstart.md`。
