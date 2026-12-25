---
description: "Task list for .md / .txt 文档编辑语音输入（030）"
---

# Tasks: .md / .txt 文档编辑语音输入

**Input**: Design documents from `docs/superpowers/specs/030-document-voice-input/`
**Prerequisites**: `plan.md`（必读）、`spec.md`（澄清后，FR-001..FR-022 / TDD-001..TDD-010）、`research.md`、`data-model.md`、`contracts/`、`quickstart.md`
**Tests**: 本 feature **强制 TDD**（见 `spec.md` Test-First Contract）。每条实现任务 MUST：先写会红的用例（用例标题含对应 `FR-NNN`）→ 确认失败原因是功能缺失 → 写最小实现到绿 → 做一次变异验证（拆掉关键改动，对应用例必须红并记录）；根目录 `bun test` 禁止，测试一律在 `packages/app` 内带 `timeout` 运行。

**Organization**: 按 user story 分组（US1–US4 均为 P1）；Setup / Foundational / Polish 不带 story 标签。共 **18 个子任务**，每个任务单一职责、可单独测试、明确入参/出参；同一文件的改动严格串行，不同文件可并行。
**MVP**: US1（录入草稿）+ US2（自动校对）+ US3（插入正文）+ US4（跨文档保留与单路采集）；全部为 P1，建议按 US1→US2→US3→US4 顺序交付。
**TDD 证据**：原始逐任务草稿日志未入库；复审 A/B 后的变异证据、命令与红用例列表见同目录 `tdd-evidence.md`（含 Fix A 记录索引与本次实测），SC-009 口径以该文件为准。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 不同文件、无未完成依赖，可并行
- **[Story]**: 所属用户故事（US1–US4）；Setup/Foundational/Polish 不带 story 标签
- 每条任务含：精确文件路径、明确入参/出参、先红测试点（含 `FR-NNN`）、验证命令
- 约定：`packages/app/src/voice/` 为共享语音层；`packages/app/src/center/views/richtext/` 为文档侧；`voice-*.test.*` 为 030 自有测试（FR 覆盖守卫扫描 `richtext/voice-*.test.*` + `ai-session/session-panel.test.tsx` 的 `[FR-018]`）

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: 先把既有通用语音模块搬到共享层（纯重构、逻辑零变化），为文档侧复用铺路；此步不混入任何新功能。

- [x] T001 搬迁共享语音层（纯重构）：把 `packages/app/src/ai-session/voice/{types.ts,controller.ts,controller.test.ts,pcm-worklet.js,pcm-worklet.d.ts,pcm-worklet.test.ts,support.ts,support.test.ts,proofread-api.ts,proofread-api.test.ts,voice-button.tsx,voice-button.test.tsx,voice-preview-strip.tsx,voice-preview-strip.test.tsx,voice-proofread-strip.tsx,voice-proofread-strip.test.tsx}` 迁到 `packages/app/src/voice/`；`ProofreadPhase` 类型上移到 `voice/types.ts`，`ai-session/voice/proofread-run.ts` 改从 `@/voice/types` 引入并保留 `export type { ProofreadPhase }`；右栏专属 `insert-queue/proofread-run/proofread-replace/caret` 留在原位并改共享 import；更新 `ai-session/session-panel.tsx`、`session-panel.test.tsx`、`ai-session-slot.tsx` 的 import。**入参**：现有 `ai-session/voice/*` 文件与全部引用点；**出参**：共享模块位于 `src/voice/`、右栏专属仅剩 4 组、所有既存 025 语音测试与 typecheck 全绿、git diff 无逻辑变化。验证：`cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts --path-ignore-patterns="**/*.test.tsx" src/voice && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice/voice-button.test.tsx src/voice/voice-preview-strip.test.tsx src/voice/voice-proofread-strip.test.tsx src/ai-session/session-panel.test.tsx && timeout 300 bun run typecheck`。

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: 所有用户故事共用的共享能力与文档内存状态契约（类型/回调、采集协调、模型源、草稿 store）。
**CRITICAL**: 不完成本阶段，US1–US4 不得开始实现。

- [x] T002 [P] 适配共享语音接口：在 `packages/app/src/voice/types.ts` 增加 `VoiceProofreadStatus = "idle" \| "checking" \| "corrected" \| "skipped" \| "failed" \| "unavailable"`（`ProofreadPhase` 保留四态）；`voice/controller.ts` 的 `VoiceControllerDeps` 增加可选 `onStateChange?: (state: VoiceState) => void`，在 `setPhase()` 后通知（既有调用方不传则零变化）；`voice/voice-proofread-strip.tsx` 增加可选 `text?: string` 与 `phase?: ProofreadPhase \| "unavailable"`（传 `text` 原样显示；不传保持 025 旧文案；`unavailable` 无 `text` 回退 `voice.document.proofreadUnavailable`）。**入参**：既有 `createVoiceController` 状态机、`VoiceState`、旧 `VoiceProofreadStrip` props；**出参**：新增类型/可选回调/可选文案覆盖，旧行为不变。验证：先补 `voice/controller.test.ts`（`onStateChange` 各相位触发、取消后不再触发）与 `voice/voice-proofread-strip.test.tsx`（旧四相位文案不变 + `text` 覆盖 + `unavailable` 回退）红用例，跑 `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts src/voice/controller.test.ts && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice/voice-proofread-strip.test.tsx` 至绿。

- [x] T003 [P] 新增单路采集协调器 `packages/app/src/voice/capture-coordinator.ts` 与 `capture-coordinator.test.tsx`：导出 `VoiceCaptureOwner`、`VoiceCaptureCoordinator`（`activeOwner()/isBlocked(owner)/tryAcquire(owner)/release(owner)`）、`createVoiceCaptureCoordinator()` 与模块级单例 `voiceCaptureCoordinator`；内部用 Solid signal 使 `activeOwner` 响应式；同 owner `tryAcquire` 幂等，他者占用返回 false 且不改状态，错误 owner `release` 无操作。**入参**：owner 字符串；**出参**：上述导出接口；不持有音频资源、不调用 getUserMedia。验证：先写红用例覆盖唯一 owner、并发第二方被拒、错误 owner 释放无效、释放后可重新获取、signal 变化驱动；跑 `cd packages/app && timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice/capture-coordinator.test.tsx` 至绿。

- [x] T004 [P] 新增模型来源注册表 `packages/app/src/voice/model-source.ts` 与 `model-source.test.ts`：导出 `VoiceModelRef`、`VoiceModelSource`、`registerVoiceModelSource(source): () => void`、`currentVoiceModel()`；重复登记以后登记者为准，注销只清理自己那一份（不误清后来者）；每次调用实时求值。**入参**：右栏 `现在认的模型` getter；**出参**：共享读取函数；不复制 `local.model.current()` 规则、不读持久化键。验证：先写红用例（登记后可读、注销后 undefined、旧注销不误清新登记、实时求值）；跑 `cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/voice/model-source.test.ts` 至绿。

- [x] T005 [P] 新增按文档路径内存草稿 store `packages/app/src/center/views/richtext/voice-draft-store.ts` 与 `voice-draft-store.test.tsx`：导出 `VoiceProofreadStatus`（复用 `@/voice/types` 或本地同形）、`VoiceDraft { text; proofread:{status} }`、`取语音草稿(path)`、`设语音草稿文本(path,text)`、`设语音草稿校对(path,status)`、`清空语音草稿(path)`、`清空全部语音草稿()`、`语音草稿字数(text)`，以及复审 A 增加的按路径共享校对代次 `取校对代次(path)`/`推进校对代次(path)`；模块级 Solid signal Map；不写 localStorage/IndexedDB；状态 setter 对不存在条目无操作；`语音草稿字数` 用 `Array.from(text).length`（Unicode 码点，emoji 计 1）。**入参**：`path`/`text`/`status`；**出参**：读取与变更接口 + 码点计数。验证：先写含 `[FR-016]`（路径隔离/清空全部）、`[FR-020]`（无持久存储写入）、`[FR-003]`（N 字码点）红用例；跑 `cd packages/app && timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-store.test.tsx` 至绿。

**Checkpoint**: 共享适配、协调器、模型源、草稿 store 就绪，US1–US4 可开始。

---

## Phase 3: User Story 1 - 在文档编辑态用语音草稿区连续录入 (Priority: P1, MVP)

**Goal**: 语音入口/面板出现与 gating 正确；`final` 只追加到语音文本框（不写正文）；再次录音继续追加；取消/清空/输入法组合/选区/高度字号符合规格。
**Independent Test**: `document-voice-controller.test.tsx` 用假 `VoiceController` 驱动 `final/preview/状态`；`voice-panel.test.tsx` 验证入口/面板结构/固定文案/按钮；`voice-richtext.test.tsx` 挂载 `创建RichtextView` 验证仅 `.md/.txt` 编辑态显示、预览态不显示、正文不变。

- [x] T006 [P] [US1] 新增 i18n 文档语音固定文案：在 `packages/app/src/i18n/en.ts`（英文占位，仅类型源）与 `packages/app/src/i18n/zh.ts` 增加契约列出的 13 个 key：`voice.document.pending`（`语音草稿待插入 · {{n}} 字`）、`voice.document.start`（`开始录音`）、`voice.document.stop`（`停止录音`）、`voice.document.clear`（`清空`）、`voice.document.insert`（`插入`）、`voice.document.placeholder`（`语音识别文字会显示在这里`）、`voice.document.proofreadChecking`（`正在校对…`）、`voice.document.proofreadCorrected`（`已校对`）、`voice.document.proofreadSkipped`（`校对已跳过`）、`voice.document.proofreadUnavailable`（`未校对：未选择模型，已保留原文`）、`voice.capture.busy`（`另一处正在语音输入`）、`voice.document.fontSmaller`（`缩小字号`）、`voice.document.fontLarger`（`放大字号`）；复用 `voice.button.label`/`voice.preview.finalizing`/`voice.proofread.failed`/`voice.error.*`；同步更新 `packages/app/src/i18n/voice.test.ts` 的 key 清单与数量（17→30，保持 en/zh 键集合一致）。**入参**：现有 17 个 voice key 与 i18n 机制；**出参**：en/zh 新 key 与更新的清单断言。验证：先改 `voice.test.ts` 期望令其红，再补 key 至绿；跑 `cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/i18n/voice.test.ts`。

- [x] T007 [P] [US1] 新增语音面板界面偏好 `packages/app/src/center/views/richtext/voice-panel-prefs.ts` 与 `voice-panel-prefs.test.tsx`：导出常量（默认高度 120、最小 64、最大 50vh 比例 0.5、默认字号 14、范围 12–24、步进 2）、`收语音框高度(值,视口高)`、`步进语音框字号(当前,方向)`、`语音框高度()/设语音框高度`、`语音框字号()/设语音框字号`、`重置语音面板偏好仅测试()`；模块级信号、不写 localStorage；越界钳制、字号步进到边界停（复审 A 补 ResizeObserver 视口钳制守卫：实测顶在视口 50vh 上限且已存偏好更大时不写回）。**入参**：数值/方向/视口高；**出参**：钳制后的值与会话内信号。验证：先写 `[FR-008]` 红用例（默认值/上下限/步进/重置/无 localStorage 写入）；跑 `cd packages/app && timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel-prefs.test.tsx` 至绿。

- [x] T008 [US1] 新增文档语音草稿控制器核心 `packages/app/src/center/views/richtext/voice-draft-controller.ts` 与 `voice-draft-controller.test.tsx`：实现 `创建文档语音控制器(deps)`（deps 见 `contracts/document-voice-ui.md` §5），复用 `createVoiceController`（默认）与 `voiceCaptureCoordinator`；本任务实现采集/草稿部分：`state/elapsedMs/preview/blocked/toggleRecording/cancelRecording/userEditedText/setComposing/clear/cancelForLifecycle/dispose` 与 `onFinal` 追加；组合期间 final 入 `pendingFinals`，`setComposing(false)` 按序追加；追加只写 store 末尾、不碰正文；追加前读 `draftView.getSelection()`，仅折叠于旧末尾才跟随新末尾，否则保持原选区，并 `scrollToEnd()`；开始录音前 `blocked()` 检查 + **先** `tryAcquire(ownerId)`（失败直接返回，不动既有校对状态）再按阶段重置校对 `idle`/推进路径代次；`cancelRecording` 抑制校对、清队列、保留已入文本框 final、释放 owner；`clear` 清草稿/队列、不动正文、录音中不释放 owner；`onError` 复用 `toast(key)` 并释放 owner；生命周期取消释放 owner。**入参**：path/ownerId/coordinator/store/runtime/createVoiceController/draftView；**出参**：上述控制器接口（校对触发逻辑留 T011 补齐）。验证：先写含 `[FR-005]`（乒乓/定稿/final 不进正文）、`[FR-006]`（追加/选区/输入法/手动编辑清状态）、`[FR-007]`（取消保 final 不校对）、`[FR-012]`（清空不动正文/录音中继续）、`[FR-019]`（错误释放+保留）红用例；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx` 至绿。

- [x] T009 [US1] 新增文档语音面板 UI `packages/app/src/center/views/richtext/voice-panel.tsx` 与 `voice-panel.test.tsx`：实现 `DocumentVoice`（入口/展开面板/文本框/操作栏）及控制器创建接线、`useLanguage`/`showToast`、入口点击逻辑（无草稿展开并开始录音；有草稿只展开不自动录音；被占用禁用+可见提示 `voice-capture-busy`）、预览条复用 `VoicePreviewStrip`、文本框 `data-slot="document-voice-text"`/`placeholder`/高度字号 style/`resize-y min-h-16 max-h-[50vh]`/输入法事件、操作栏 `document-voice-actions`（话筒/`A-`/`A+`/清空/插入，全部原生 button + `onMouseDown preventDefault`）、插入按钮禁用规则（空文本/录音中/定稿中）；校对状态渲染可先按 store 状态接 `VoiceProofreadStrip`，精确文案与按钮规则在 T012 复核。**入参**：path、控制器、草稿 store、可注入 props（applyInsert/收起回调等）；**出参**：`DocumentVoice` 组件与 `data-slot` 锚点。验证：先写含 `[FR-003]`（入口文案/点击行为/N 字）、`[FR-004]`（结构/原生按钮/预览与状态互斥）、`[FR-008]`（A-/A+ 边界与高度 style）、`[FR-022]`（固定文案）红用例（组件挂 `PlatformProvider`+`LanguageProvider`）；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx` 至绿。

- [x] T010 [US1] `RichtextView` 基础接入：修改 `packages/app/src/center/views/richtext-view.tsx` 导出 `创建RichtextView(voice?: RichtextVoiceOptions)`（默认 `available = useAuthSession()?.identity?.features?.voice === true && isVoiceSupported()`、`runtime = 浏览器语音依赖()`、`proofreadApi = createProofreadApi()`、`currentModel = currentVoiceModel()`、`coordinator = voiceCaptureCoordinator`；`RichtextView = 创建RichtextView()`）；仅当 `props.save` 存在、`可编辑()`、`改着()`、扩展名为 `.md`/`.txt`、`available()` 为真时在工具栏下方/正文上方渲染 `<DocumentVoice ... />`；`DocumentVoice` 卸载/路径切换/`改着()` 变 false 时执行取消与 cleanup（草稿保留）；不改工具栏/预览/保存语义。**入参**：既有 `RichtextView` props + 可选 voice 注入；**出参**：工厂函数、条件挂载、生命周期 cleanup。验证：先新增 `packages/app/src/center/views/richtext/voice-richtext.test.tsx` 写 `[FR-001]`（仅 `.md/.txt` 编辑态、`.hgraph`/预览态不显示）、`[FR-002]`（`available:()=>false` 无入口/面板）、`[FR-021]`（既有预览切换/编辑仍正常且切预览取消录音）红用例；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-richtext.test.tsx src/center/views/richtext-view.test.tsx src/center/views/richtext/draft-store.test.ts` 至绿。

**Checkpoint**: US1 可独立验证：编辑态入口/面板/录音草稿/取消/清空/尺寸字号可用；正文不被自动修改。

---

## Phase 4: User Story 2 - 关闭话筒后自动对全文校对 (Priority: P1, MVP)

**Goal**: 自然定稿后仅对文本框全部文字发起一次校对；成功/跳过/失败/无模型/空文本/竞态按 FR-009..011 精确呈现；旧结果不覆盖新文本。
**Independent Test**: 假 `ProofreadApi` + 假模型 getter 驱动控制器 `checking → corrected/skipped/failed/unavailable` 与编辑/清空/重录/取消/切走分支；面板断言固定文案与按钮状态。

- [x] T011 [US2] 文档控制器校对编排：在 `packages/app/src/center/views/richtext/voice-draft-controller.ts` 补齐自然收尾触发与校对状态机（依赖 T002 `onStateChange`、T004 `currentVoiceModel`、既有 `ProofreadApi`）：`onStateChange` 识别 `finalizing→idle` 且未被抑制/未出错 ⇒ 释放 coordinator、若组合队列空则 `startProofread()` 否则置 `needProofread`；`startProofread` 对 `text.trim()===""` 不调用不显状态、无模型置 `unavailable`、否则 `checking` + 捕获路径代次（store `bumpProofreadToken`）+ 快照全文调用 `proofread({text: snapshot, providerID, modelID})`；响应处理：失败/超时或 `ok.text.trim()===""` ⇒ `failed`；`!corrected || ok.text === snapshot` ⇒ `skipped`；否则校验代次/快照一致后替换全文并 `corrected`；用户编辑/清空/重新录音/取消在途校对/生命周期/卸载均递增代次并重置 `checking→idle`，不显示过期状态；已完成状态在切换/卸载时保留。**入参**：T008 控制器 + `ProofreadApi` + `currentModel`；**出参**：`checking/corrected/skipped/failed/unavailable/idle` 状态迁移与请求内容控制。验证：先补 `[FR-009]`（仅自然收尾/全文/空草稿不调/重录再调）、`[FR-010]`（模型同源/无模型不调/只发草稿）、`[FR-011]`（成功替换/跳过/失败/空白结果失败/编辑清空重录切走作废/状态归 idle）红用例于 `voice-draft-controller.test.tsx`；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx` 至绿。

- [x] T012 [US2] 校对状态 UI 与按钮状态：在 `packages/app/src/center/views/richtext/voice-panel.tsx` 将 store 的 `proofread.status` 映射到 `VoiceProofreadStrip`（传固定中文 `text`：正在校对… / 已校对 / 校对已跳过 / 校对未完成，已保留原文 / 未校对：未选择模型，已保留原文；`idle` 不渲染），确保与 `VoicePreviewStrip` 互斥；话筒按钮各阶段文案/禁用与 `aria-pressed`；插入按钮在 `checking` 时保持可点击（点击由 T014 实现取消校对并插入）、录音/定稿禁用；补充面板测试覆盖校对态/固定文案/按钮状态。**入参**：T005 store 状态、T009 面板；**出参**：校对状态条渲染与按钮可用性。验证：先补 `[FR-004]`（状态槽互斥/原生按钮）、`[FR-011]`（状态文案与归位）、`[FR-022]`（固定中文逐字）组件红用例于 `voice-panel.test.tsx`；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx` 至绿。

**Checkpoint**: US2 可独立验证：关闭话筒自然定稿触发一次全文校对，所有分支/竞态符合规格。

---

## Phase 5: User Story 3 - 确认草稿后插入正文光标位置 (Priority: P1, MVP)

**Goal**: 点击「插入」把文本框全文写入正文当前光标/选区/上次光标/末尾，复用 `draft-store` 保存与冲突检测，保留原生撤销；成功清草稿收起面板，失败保留草稿并提示。
**Independent Test**: `voice-insert-target.test.ts` 纯函数矩阵；`voice-richtext.test.tsx` 挂真实 `RichtextView` + `draft-store` + `save` 替身验证光标/选区/上次光标/末尾、自动保存、冲突、成功清空收起、失败保留、toast。

- [x] T013 [P] [US3] 新增正文插入纯函数 `packages/app/src/center/views/richtext/voice-insert-target.ts` 与 `voice-insert-target.test.ts`：导出 `选区 {start,end}`、`解析语音插入选区({有焦点,当前选区?,上次选区?,长度})`（有焦点当前选区 → 上次选区 → 末尾折叠 `{len,len}`）与 `写入语音文本(框, text, 范围)`（空文本 false；优先 `document.execCommand("insertText", false, text)`，不可用/返回 false 时 `框.setRangeText(text,start,end,"end")`；成功后选区移动到 `start+text.length`；不直接改 store）。**入参**：选区条件/textarea/文本/范围；**出参**：解析出的选区与布尔结果（选区更新由 textarea 体现）。验证：先写 `[FR-013]` 红用例（四种选区条件、execCommand 成功、execCommand 不可用回退、空文本）；跑 `cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/center/views/richtext/voice-insert-target.test.ts` 至绿。

- [x] T014 [US3] 接入插入与保存链路：在 `voice-draft-controller.ts` 增加 `insert(): boolean`（录音/定稿中、空文本或输入法组合中/待定稿未冲刷返回 false（按钮同步禁用，不丢待定稿）；`checking` 时取消在途校对并置 `idle`；调用 `applyInsert(text)`；成功 `清空语音草稿(path)` 返回 true；失败保留草稿/面板并 `toast("voice.error.insertFailed")` 返回 false）；在 `richtext-view.tsx` 实现 `上次选区`（`onSelect`/`onInput`/工具栏落结论/插入后更新）+ `插入语音文本(text)`（取框/校验编辑态与草稿 → 解析选区 → 聚焦及 setSelectionRange → `写入语音文本` → 读新 value/选区 → 既有 `改草稿(path,value,selection)` → 更新上次选区）；`DocumentVoice` 插入成功收起面板（`open=false`），失败保持；不修改工具栏/保存语义。**入参**：T013 函数、既有 `draft-store`、T009/T010 组件；**出参**：正文插入、自动保存/冲突/撤销路径、成功清草稿收起、失败提示。验证：先补 `[FR-012]`（清空不动正文）、`[FR-013]`（光标/选区/上次/末尾）、`[FR-014]`（自动保存/冲突保留/选区更新）、`[FR-015]`（成功清空收起/失败保留/按钮态）、`[FR-019]`（插入失败提示）红用例于 `voice-richtext.test.tsx` 与 `voice-draft-controller.test.tsx`（`save` 替身、真实 `draft-store`、`showToast`/错误替身）；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-controller.test.tsx && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-richtext.test.tsx src/center/views/richtext-view.test.tsx` 至绿。

**Checkpoint**: US3 可独立验证：插入位置/保存/冲突/成功清空收起/失败保留全部可测；原生撤销归 T018 真浏览器验证。

---

## Phase 6: User Story 4 - 跨文档保留语音草稿、生命周期与单路语音采集 (Priority: P1, MVP)

**Goal**: 按文档路径保留草稿不串文档；切换/预览/卸载取消录音与校对；右栏与文档单路采集互斥并给出禁用+「另一处正在语音输入」；右栏既有语音零回归；项目切换/工作区卸载清空内存草稿。
**Independent Test**: 多路径 + 协调器夹具驱动 `voice-richtext.test.tsx`/`voice-draft-store.test.tsx`/`workspace-entry.test.tsx`；右栏 `session-panel.test.tsx` 新增 `[FR-018]` 用例并保持既有语音用例全绿。

- [x] T015 [US4] 右栏单路采集协调与互斥提示：在 `packages/app/src/voice/voice-button.tsx` 增加可选 `disabled/hint`（默认输出不变；disabled 时原生 disabled、`title=hint`、`aria-label` 含 hint）；`packages/app/src/ai-session/session-panel.tsx` 增加可选 `语音采集协调器` prop（默认 `voiceCaptureCoordinator`），owner 每实例唯一 `prompt#<n>`：仅「之前阶段为 `idle`」开始录音前 `isBlocked(owner)`/`tryAcquire(owner)` 检查（失败不 toggle、不 getUserMedia），`error` 仍按 025 仅 dismiss；自然收尾到 `idle`/`error`、`语音取消`、会话切换、`onCleanup` 调 `release(owner)`；`VoiceButton` 传 `disabled=isBlocked(owner)`、`hint=language.t("voice.capture.busy")`；在 `voice-richtext.test.tsx` 增加文档被占用测试（协调器预持 `"prompt"` → 入口/话筒禁用 + 可见「另一处正在语音输入」，点击不申请麦克风；释放后恢复），并在 `session-panel.test.tsx` 追加 `[FR-018]` 用例（协调器预持文档 owner → 右栏禁用+提示且不 getUserMedia；释放恢复；既有右栏语音/校对/取消/切会话用例全绿）。**入参**：协调器、既有右栏语音接线、`VoiceButton`；**出参**：右栏/文档互斥状态与释放、可选按钮禁用/hint。验证：先写 `[FR-017]`（`voice-richtext.test.tsx`）与 `[FR-018]`（`session-panel.test.tsx`）红用例；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/voice/voice-button.test.tsx src/center/views/richtext/voice-richtext.test.tsx src/ai-session/session-panel.test.tsx` 至绿。

- [x] T016 [US4] 跨文档生命周期与项目切换清理：补齐并在测试中钉住——切换文档（同组件挂载变化/卸载）、切 Tab/分屏视图、切回预览、卸载时取消当前录音与在途校对（`checking→idle`）、释放 owner、收起面板、保留原路径草稿与已完成校对状态；同一文档分屏两视图共享 store 但 owner 唯一；切回原文档入口显示 `语音草稿待插入 · N 字`；页面刷新不保留（无持久化）；在 `packages/app/src/workspace/workspace-entry.tsx` 的换项目 `清空草稿()` 触发点同时调用 `清空全部语音草稿()`，并在 `WorkspaceBody` cleanup 清空（登出/卸载）；补 `workspace-entry.test.tsx` 换项目清空回归、`voice-richtext.test.tsx` 多文档/预览/卸载/分屏用例（含 `[FR-016]`/`[FR-020]`/`[FR-003]`）。**入参**：T005 store、T008 controller lifecycle、T010/T014 View/DocumentVoice 生命周期；**出参**：跨文档隔离/保留/取消与清空行为。验证：先写 `[FR-016]`（切换保留/不串/取消 checking 归 idle/刷新不保留）、`[FR-020]`（不写持久存储/不串项目）红用例；跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-richtext.test.tsx src/workspace/workspace-entry.test.tsx` 与 `timeout 120 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-draft-store.test.tsx` 至绿。

**Checkpoint**: US4 可独立验证：跨文档草稿隔离与生命周期、单路采集互斥、右栏回归与换项目清理全部通过；MVP（US1–US4）完成。

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: FR 覆盖审计、全量门禁、变异证据与真浏览器/真栈验收收尾。

- [x] T017 FR 覆盖守卫与全量门禁：新增 `packages/app/src/center/views/richtext/voice-fr-coverage.test.ts`，扫描同目录 `voice-*.test.ts(x)` 与 `packages/app/src/ai-session/session-panel.test.tsx` 中 `[FR-018]`，断言 `FR-001..FR-022` 均在本 feature 自有测试定义名中出现（缺失即红，TDD-001）；核对每条任务 T005–T016 的「红→绿→变异」记录（拆哪处→红哪几条）与 `quickstart.md` §6 / `tdd-evidence.md` 一致（原始逐任务草稿未入库，按提交历史/测试/本次实测重建并如实标注）；运行 `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts src/center/views/richtext/voice-fr-coverage.test.ts`、`timeout 300 bun run typecheck`、仓库根 `timeout 300 bun run lint`、受影响组件/单元测试（`src/voice`、`src/center/views/richtext/voice-*.test.*`、`src/center/views/richtext-view.test.tsx`、`src/center/views/richtext/draft-store.test.ts`、`src/ai-session/session-panel.test.tsx`、`src/workspace/workspace-entry.test.tsx`）。**入参**：本 feature 全部自有测试与改动文件；**出参**：覆盖守卫 22/22 通过、lint/typecheck/测试全绿、TDD 证据矩阵。验证：上述命令退出码均为 0；任一 FR 缺测试则补测试而非删断言。

- [x] T018 真浏览器/真栈 e2e 与交付口径：新增 `packages/app/e2e/voice/document-voice.spec.ts`（21 条：复用 `chromium-voice` 假麦克风/`routeWebSocket` 假 STT/`/openhive/voice/proofread` 替身/文件接口 mock：编辑态入口、身份闸、final 只进文本框、真实 Chromium IME 组合/尾随 input/选区/滚动、停止自动校对、编辑、插入光标/选区/上次光标/末尾、自动保存、`Ctrl+Z` 撤销、切换文档保留、预览取消不校对、右栏与文档互斥、拖动高度/字号几何）与 `packages/app/e2e/real-stack/richtext-voice-real.spec.ts`（真栈 `RichtextView` + 真 `execCommand`/自动保存/冲突/切换；**不改全局真栈配置**：spec 内 `test.use` 自带假麦克风参数/权限，并 `page.route("**/openhive/auth/me")` 补 `features.voice=true`；proofread/STT 用路由替身）；`e2e/tsconfig.json` 纳入 `./voice/**/*.ts` 与 i18n 依赖；按 `quickstart.md` §3–§5 运行并记录结果，本机未跑/环境不满足项如实写「未跑」进缺口表，不以组件测试冒充。**入参**：T017 全绿产物、真栈/Chromium 环境；**出参**：两份 e2e spec、e2e tsconfig 更新、验收记录/缺口表。验证：`cd packages/app && E2E_BROWSER="<本机 chromium>" timeout 540 bunx playwright test --project=chromium-voice e2e/voice/document-voice.spec.ts` 与 `E2E_BROWSER="<本机 chromium>" timeout 540 bunx playwright test --config e2e/real-stack/playwright.config.ts richtext-voice-real.spec.ts`（环境不满足则如实记录）。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Setup（T001）**：无依赖，先做；纯重构提交，独立合并。
- **Phase 2 Foundational（T002–T005）**：依赖 T001（共享层已在位）；阻塞 US1–US4。
  - T002（共享接口）、T003（协调器）、T005（草稿 store）可并行 [P]（不同文件）；T004（模型源）与 T003 可并行 [P]。
- **Phase 3 US1（T006–T010）**：依赖 T002–T005。
  - T006（i18n）、T007（prefs）可并行 [P]；T008（controller 核心）依赖 T002/T003/T005；T009（面板 UI）依赖 T006/T007；T010（RichtextView 基础接入）依赖 T009（及 T005）。
- **Phase 4 US2（T011–T012）**：依赖 T008/T004（T011）；T012 依赖 T009/T011（顺序执行）。
- **Phase 5 US3（T013–T014）**：T013 无依赖可先写；T014 依赖 T009/T010/T011/T012/T013（同 `voice-panel.tsx`/`voice-richtext.test.tsx` 顺序执行）。
- **Phase 6 US4（T015–T016）**：T015 依赖 T003/T004/T010/T014（同 `voice-richtext.test.tsx`，需在 T014 后合入）；T016 依赖 T005/T008/T010/T014/T015（顺序执行）。
- **Phase 7 Polish（T017–T018）**：T017 依赖 T005–T016；T018 依赖 T017 全绿（若环境不具备则记录缺口）。

### User Story Dependencies

- **US1（P1, MVP）**：依赖 Foundational；可独立用假 controller/假 runtime 测入口/面板/录音草稿。
- **US2（P1, MVP）**：依赖 US1 的控制器核心与 store；可在假 `ProofreadApi`/假模型下独立测试，不依赖 US3/4。
- **US3（P1, MVP）**：依赖 US1 控制器/store 与 `draft-store`；插入纯函数可先独立测试；不需要 US2 校对成功（允许原文插入）。
- **US4（P1, MVP）**：依赖 Foundational 协调器与 US1 入口/控制器；右栏兼容依赖既有 025；可独立测试互斥/生命周期/跨文档。

### Within Each User Story

- 先写含对应 `FR-NNN` 的红用例 → 确认失败原因是功能缺失 → 最小实现至绿 → 做一次变异验证（拆掉关键改动必须红，记录拆除点与红用例）。
- 同一文件串行：`voice-draft-controller.ts`（T008→T011→T014→T016）、`voice-panel.tsx`（T009→T012→T014）、`voice-richtext.test.tsx`（T010→T014→T015→T016）、`richtext-view.tsx`（T010→T014→T016）、`session-panel.tsx`（T015）、`workspace-entry.tsx`（T016）。
- 模型/契约先于服务、服务先于 UI、UI 先于集成；测试文件可并行但不要并发改共享源文件。

### Parallel Opportunities

- T002 / T003 / T004 / T005：四个 Foundational 任务文件互不重叠，可并行。
- T006 / T007：i18n 与 prefs 可并行。
- T013 可与 T011/T012 并行（纯函数文件独立）。
- T015 与 T014 都涉及 `voice-richtext.test.tsx`，需串行合入；T015 的 `session-panel`/`voice-button` 部分可与 T014 并行开发但最后统一跑测试。

---

## Parallel Example: Foundational

```bash
# T002–T005 可同时进行（不同文件）：
Task: "T002 适配共享语音接口 types/controller onStateChange/VoiceProofreadStrip"
Task: "T003 新增 capture-coordinator 与单测"
Task: "T004 新增 model-source 与单测"
Task: "T005 新增 voice-draft-store 与单测"
```

## Parallel Example: US1

```bash
# T006 与 T007 可同时进行：
Task: "T006 新增 voice.document.* / voice.capture.busy i18n 与测试"
Task: "T007 新增 voice-panel-prefs 高度/字号与测试"
```

---

## Implementation Strategy

### MVP First（按用户故事）

1. 完成 T001（纯重构）与 T002–T005（Foundational）。
2. 完成 T006–T010（US1：入口/面板/录音草稿/取消/清空/尺寸字号）→ `voice-richtext.test.tsx` 独立验证。
3. 完成 T011–T012（US2：自动校对与状态显示）→ 假 API 独立验证。
4. 完成 T013–T014（US3：插入正文/自动保存/冲突/成功收起/失败保留）。
5. 完成 T015–T016（US4：单路互斥/跨文档保留/生命周期/换项目清空）→ **STOP and VALIDATE**：按 `quickstart.md` §2–§5 验收 MVP。
6. 完成 T017（FR 覆盖守卫 + 全量门禁 + 变异审计）与 T018（真浏览器/真栈 e2e + 缺口表）。

### Incremental Delivery

1. T001 单独提交（重构），确认既有测试全绿后再进入新功能。
2. T002–T005 可拆提交；T006–T010 / T011–T012 / T013–T014 / T015–T016 按用户故事提交，每个提交标注「这是要保留的定制」并引用命中的 `LEARNINGS`（`#002-06` 单一出处、`#005-27` 挂载前提、`#005-03` cleanup、`#005-32` 几何归真浏览器、`#010-05` 后到不覆盖、`#013-12` DOM 不存在断言、`#008-04` 状态可达）。
3. 每个任务完成即更新本清单 `[x]` 并记录：红用例名（含 FR）、红灯输出摘要、绿灯命令、变异拆除点与变红用例列表。

## Notes

- **范围守卫**：只做 `.md` / `.txt` 编辑态；不碰仓库后端/STT/校对协议/`packages/ui`；不加新依赖、不加持久化、不做其他编辑器/语音命令/快捷键/移动端/暗色。
- **不重复造轮子**：录音/WS/校对客户端/预览条/模型来源/保存冲突全部复用既有实现；文档专属只是状态与 UI 适配。
- **测试隔离**：单元/组件用临时夹具与替身（假媒体/假 WS/假 `ProofreadApi`/假模型/假协调器/`save` 替身），不连真实麦克风/网络/LLM/用户文档；真浏览器与真栈单独在 T018 记录。
- **未跑即未覆盖**：没有实际运行的测试不得写成已覆盖；真浏览器/真栈未跑项进缺口表。
- **任务粒度**：每个任务是一个 2–5 分钟可验证的最小交付切片；如实现中单个任务超时，先保持其「红→绿→变异」闭环完成，再按同一文件内更小边界追加记录，不把多个任务混成一个提交。
