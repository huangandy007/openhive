# Research · .md / .txt 文档编辑语音输入（030）

- 日期：2026-12-25
- 输入：`spec.md`（澄清后）、`docs/superpowers/specs/2026-12-25-文档编辑语音输入-design.md`
- 结论：**复用 025 语音采集/转写/校对基础设施，复用 `RichtextView` 现有草稿写入链路**；新增只落在「文档侧草稿区交互 + 按文档路径的内存草稿 + 单路采集协调 + 整段文本校对编排」四处，**不改后端 STT/校对协议，不新增依赖**。

## 0. 现有实现盘点与复用清单

| 需求 | 已有实现（复用/适配） | 本 feature 的处理（不重造） |
|---|---|---|
| 麦克风采集、WS 帧、状态机、错误码、取消/epoch 保护 | `packages/app/src/ai-session/voice/controller.ts`（`createVoiceController`） | **原样复用**；仅增加可选 `onStateChange` 回调，让文档侧感知 `finalizing → idle` 自然收尾；右栏既有路径不变 |
| 浏览器能力探测与真实运行时工厂 | `packages/app/src/ai-session/voice/support.ts`（`isVoiceSupported`、`浏览器语音依赖`） | **原样复用**；仅迁移到共享层 |
| LLM 校对客户端与超时 | `packages/app/src/ai-session/voice/proofread-api.ts`（`createProofreadApi`、`ProofreadApi`、35s 超时） | **原样复用**；文档侧直接用 `ProofreadApi`，不另写 fetch/超时 |
| 40px 语音预览条（实时 stable/volatile、计时、取消） | `packages/app/src/ai-session/voice/voice-preview-strip.tsx`（`VoicePreviewStrip`） | **原样复用**在文档语音面板顶部；不新画第二条预览 UI |
| 40px 校对状态条 | `packages/app/src/ai-session/voice/voice-proofread-strip.tsx`（`VoiceProofreadStrip`） | **适配复用**：增加可选 `text` 覆盖与 `unavailable` 相位；未传时保持右栏旧文案/旧行为 |
| 麦克风按钮 | `packages/app/src/ai-session/voice/voice-button.tsx`（`VoiceButton`） | **适配复用**（右栏）：增加可选 `disabled` / `hint`，承载互斥禁用与可访问提示；右栏默认输出不变 |
| 右栏 final 插入队列 / 局部唯一片段校对替换 / contenteditable 光标兜底 | `ai-session/voice/{insert-queue,proofread-run,proofread-replace,caret}.ts` | **保留在右栏**，不改行为；文档侧是 `<textarea>` + 整段草稿替换，不走 contenteditable 配方 |
| 文档草稿写入、自动保存、STALE 冲突、原生撤销 | `packages/app/src/center/views/richtext/draft-store.ts`（`取草稿/改草稿/开始编辑/立即保存/切预览`） | **原样复用**；「插入」只调 `改草稿(path, value, selection)`，不新建保存链路 |
| `.md/.txt` 编辑态与工具栏、预览切换、阅读字号 | `packages/app/src/center/views/richtext-view.tsx`、`richtext-toolbar.tsx` | **接入点**：编辑态工具栏下方、正文上方挂语音入口/面板；不改工具栏按钮，不改预览/保存逻辑 |
| 标记/插入配方 | `packages/session-ui/.../prompt-input/insert.ts`（`insertPromptInputText`） | 面向 contenteditable，不能直接用于 `<textarea>`；抽取**同语义的 textarea 版本**：`execCommand("insertText")` 优先 → `setRangeText` 回退，并复用 `改草稿` |
| 右栏模型来源 | `packages/app/src/ai-session/ai-session-slot.tsx` 的 `现在认的模型`（`local.model.current()`） | **复用同一个 getter**：新增共享 model-source 注册表，右栏挂载时登记、卸载时注销；文档侧只读，不复制模型解析逻辑 |
| 身份语音开关 | `identity.features.voice === true`（`useAuthSession`） | 复用；`RichtextView` 读可选的 auth context，测试走工厂注入 |
| i18n / Toast / 错误文案 | `i18n/en.ts`、`zh.ts`、`utils/toast.ts`、`VOICE_ERROR` 键 | 复用既有 `voice.error.*` 与 toast；新增文档面板固定中文键（en 仅类型占位） |
| 测试替身 | `voice/*.test.ts(x)` 的假媒体/假 WS/假 AudioContext；`richtext-view.test.tsx` 挂载模式；`e2e/voice` 假麦克风 | 复用既有测试装置与 `chromium-voice` project，不引入新测试框架 |

## 1. 决策记录（Decision / Rationale / Alternatives）

### D1. 通用语音模块提升到 `packages/app/src/voice/`（先重构提交）

- **Decision**：把 `types.ts`、`controller.ts`、`pcm-worklet.js/.d.ts`、`support.ts`、`proofread-api.ts`、`voice-button.tsx`、`voice-preview-strip.tsx`、`voice-proofread-strip.tsx` 及其测试从 `packages/app/src/ai-session/voice/` 迁到 `packages/app/src/voice/`；右栏专属 `insert-queue.ts`、`proofread-run.ts`、`proofread-replace.ts`、`caret.ts` 留在原位。`ProofreadPhase` 类型上移到共享 `voice/types.ts`，`proofread-run.ts` 保留 re-export 兼容。
- **Rationale**：设计文档 §5.1 明确共享语音层；文档编辑器位于 `center/views`，不应反向依赖 `ai-session` 特性目录。搬迁的是既有实现（不是复制/新写），逻辑零变化，测试随文件移动后先全绿，再开始新功能。
- **Alternatives considered**：
  - 直接让 `center/views` import `@/ai-session/voice/*`：改动更小，但形成跨特性依赖，后续第二/第三个入口继续扩散。
  - 在 `center/views/richtext` 内复制一份 controller/proofread-api：违背「防止重复造轮子」，两份会各自漂移，拒绝。
- **约束**：重构提交与新功能提交分开（符合宪法「不混合重构与新功能」）；搬迁后 grep 全仓引用，确认只更新 `session-panel.tsx`、`ai-session-slot.tsx`、相关测试及右栏剩余 voice 文件的相对 import。

### D2. 单路采集协调器：共享、纯状态、可注入

- **Decision**：新增 `packages/app/src/voice/capture-coordinator.ts`，接口 `activeOwner() / isBlocked(owner) / tryAcquire(owner) / release(owner)`；内部用一个 Solid signal 保证 UI 响应式；导出模块级单例 `voiceCaptureCoordinator` 与工厂 `createVoiceCaptureCoordinator()`（测试注入独立实例）。
- **Owner 语义**：右栏每实例唯一 `prompt#<n>`（模块级计数，同页多实例互斥且卸载只释放自己的锁）；文档每个挂载实例唯一 `document:<path>#<实例序号>`（同一文档分屏两视图也不互相放行）。持有期从「发起录音（含 requesting_permission/connecting）」到「自然收尾、取消、出错、卸载」；**校对不持有**。
- **Rationale**：设计 §4.7 与澄清 Q1/Q4 要求右栏与文档互斥且纳入 MVP；纯状态协调器不碰音频资源，便于单测；用 signal 让被阻止方的按钮/入口自动禁用与恢复。
- **Alternatives considered**：在 `VoiceController` 内部直接加全局锁 —— 会污染 025 通用控制器且无法区分入口；用 DOM 事件总线 —— 无类型且难测。

### D3. 右栏兼容：只加协调，不改既有语音行为

- **Decision**：`SessionPanel` 增加可选 `语音采集协调器` prop（默认共享单例）；owner 为每实例唯一 `prompt#<n>`；仅在「之前阶段为 `idle`」真正开始新一轮录音前 `tryAcquire(owner)`，失败直接返回（不调 `toggle()`、不申请权限）；之前为 `error` 时仍按 025 既有语义只 dismiss、不申请采集权；自然收尾/取消/错误/卸载时 `release(owner)`。`VoiceButton` 增加可选 `disabled/hint`；被文档占用时 `disabled`、`title` 与 `aria-label` 含「另一处正在语音输入」。命令 `voice.toggle` 仍走 `语音切换()`，由内部 guard 拦截。
- **Rationale**：FR-017/FR-018 要求右栏体验不变，只在互斥时置灰并提示；失败/取消/卸载统一释放，避免幽灵锁。
- **风险**：右栏收尾目前靠 100ms 轮询感知 `finalizing → idle`；自然收尾释放最多延迟 100ms。可接受，且既有右栏测试不要求改轮询。若测试需确定性，用假定时器/等待；不在本次改右栏状态机架构。

### D4. 文档校对模型来源：注册右栏同一个 `local.model.current()` getter

- **Decision**：新增 `packages/app/src/voice/model-source.ts`：`registerVoiceModelSource(source): () => void`（**登记即预热**，求值一次更新回退）、`prewarmVoiceModelSource()`、生产安全重置 `清空语音模型来源()`、测试别名 `重置语音模型来源仅测试()`、`currentVoiceModel()`。`ai-session-slot.tsx` 的 `右栏主体`（在 `LocalProvider` 内）用 `createEffect` 跟踪 `现在认的模型`，模型变化时注销旧登记并重新登记；`onCleanup` 注销自己那次。`workspace-entry.tsx` 工作区卸载与换项目时在清空语音草稿同一拍调用 `清空语音模型来源()`。文档侧默认读 `currentVoiceModel()`；测试通过 `创建RichtextView({ currentModel })` 注入。
- **Rationale**：`RichtextView` 位于根布局的中栏（`WorkspaceEntry`），不在 `LocalProvider` 子树内，直接 `useLocal()` 会抛错；右栏自挂的 `LocalProvider` 才是既有模型判断的出处。注册 getter 复用同一条 `local.model.current()` 判断（`#002-06` 同一前提单一出处），不重算模型、不读持久化键。登记即预热让「右栏选完模型就折叠、从未打开过文档校对」仍能沿用最近模型；换项目/卸载清空避免旧项目/旧用户模型串用。
- **Alternatives considered**：
  - 在中栏再挂一层 `LocalProvider`：需要 SDK/Sync/Providers 一整套 provider，会改变裸挂测试前提并可能产生第三份 signal 分叉，拒绝。
  - 自己解析 `model-selection` localStorage：复制了上游模型选择规则，易漂移，拒绝。
- **降级**：右栏未挂载/未选到模型 → `currentVoiceModel()` 为 `undefined` → 不调校对、保留原文、显示「未校对：未选择模型，已保留原文」（FR-010）。

### D5. `VoiceController` 加可选 `onStateChange`

- **Decision**：`VoiceControllerDeps` 增加可选 `onStateChange?: (state: VoiceState) => void`，在 `setPhase()` 后通知；既有调用方不传则行为完全一致。
- **Rationale**：文档控制器需要确定性地识别「`finalizing` 自然收尾到 `idle`」来触发校对，并据此释放协调器；右栏当前用 100ms 轮询，文档侧若也轮询会让测试变慢且不确定。加一个可选回调是「适配既有能力」，不重写状态机。
- **注意**：`fail()`/`finish()` 内会先 `setPhase` 再 `release`；文档回调只更新信号/释放协调器/异步启动校对，不重入 controller 方法。测试需覆盖「回调按阶段触发、取消后不触发校对」。

### D6. 文档校对编排不复用右栏 `proofread-run`

- **Decision**：新增 `voice-draft-controller.ts` 内的整段校对编排，但复用 `ProofreadApi` / `createProofreadApi`、`VoiceProofreadStatus` 与状态条组件。右栏 `proofread-run` 绑定「contenteditable 根节点 + 本轮 final 拼接片段 + 唯一片段替换」语义，不适用于文档「文本框全文替换」。
- **规则**：
  - 仅在话筒关闭后从 `finalizing` **自然收尾**到 `idle`、且所有待追加 final 已入文本框时触发；取消/清空/切换/卸载/出错不触发。
  - 输入 = 文本框当前全部文字；仅发送到 `/openhive/voice/proofread`。
  - 空/仅空白草稿：不调用、不显示状态；空/仅空白结果：按失败处理，保留原文并显示「校对未完成，已保留原文」。
  - 模型解析不到：不调用，显示「未校对：未选择模型，已保留原文」。
  - 代次 + 快照保护：用户编辑、清空、重新录音、切换文档、卸载都会使在途结果作废；**状态重置为未校对（`idle`）**。代次按**路径**存于 store 并由同路径所有控制器实例共享（同路径分屏 A 在途 → B 录音/编辑/清空 → A 旧回包作废）。
  - 插入与输入法：组合中或存在待定稿 final 时禁用/拒绝插入（`composing()` / `canInsert()`），不丢弃已识别 final；`compositionend` 前先把提交后的 textarea 文本同步进草稿再 flush 待定稿。
  - 特别说明：设计文档 §4.5 曾写「用户已编辑但未取消时状态记『校对已跳过』」，与澄清 Q5 / spec FR-011 的「重置为未校对」冲突；**以澄清后的 spec 为准**（编辑导致旧校对作废并回未校对，不显示过期跳过/失败）。
  - 结果处理顺序：请求失败 → `failed`；`kind==="ok"` 且 `text.trim()===""` → `failed`；`!corrected` 或 `text === snapshot` → `skipped`；否则替换全文为 `result.text` 并置 `corrected`。
  - 后端既有 `MAX_INPUT_CHARS = 1500` 保护保持不变：超长时服务端按 `corrected: false` 返回，文档侧自然落到「校对已跳过」并保留原文；本 feature 不改协议/上限。
- **Rationale**：避免为复用而伪造 DOM 节点/唯一片段，同时共享真正的网络/超时与状态展示组件。

### D7. 插入正文：复用 `改草稿`，新增 textarea 插入配方

- **Decision**：新增 `voice-insert-target.ts`，纯函数：
  - `解析语音插入选区({ 有焦点, 当前选区, 上次选区, 长度 })`：当前焦点在正文则用当前选区；否则有上次选区用上次；都没有返回末尾折叠选区。
  - `写入语音文本(框, text, range)`：聚焦并选中 range；优先 `document.execCommand("insertText", false, text)`，**仅当返回 true 且 `框.value === 期望值` 才算成功**（防撒谎的浏览器/环境）；失败/不可用/值没变则 `setRangeText(text, start, end, "end")` 并再次校验，仍不匹配返回 `false`；返回是否写入成功。
  - `RichtextView` 在插入成功后读 `框.value` + 新选区，调用既有 `改草稿(path, value, selection)`（自动保存/脏状态/冲突检测全部沿用），并更新「上次选区」。
- **选区记忆**：`onSelect` / `onInput` / 工具栏落结论 / 插图后更新上次选区；操作栏按钮 `onMouseDown` 一律 `preventDefault` 防止抢焦点。`draft-store` 的 `selection` 仍是文档落盘选区；视图本地「上次选区」用于「焦点在按钮时回退」与「从未定位过」区分，插入后两者同步，不复制 `draft-store` 的正文/保存状态机。
- **失败**：正文框不存在、非编辑态或 `改草稿` 不可用 ⇒ 返回 `false`；面板保留草稿/面板并 toast 既有 `voice.error.insertFailed`。
- **Rationale**：`insertPromptInputText` 要求 `Selection` 位于 contenteditable 内，不能用于 `<textarea>`；但「`execCommand` 优先保撤销栈、失败回退」的配方语义一致，故写 textarea 版并放在文档模块，不污染 025 的 session-ui helper。
- **测试边界**：happy-dom 没有真实 `execCommand` 撤销栈；结构/回退用单测与组件测试，真实选区和 `Ctrl+Z` 由真浏览器 e2e 钉（`#005-32`）。

### D8. 按文档路径内存草稿 store 与界面偏好

- **Decision**：`voice-draft-store.ts` 模块级 `Map<path, { text, proofread: { status } }>` 用 Solid signal 暴露；提供读取/设文本/设校对状态/清空单路径/清空全部/字数（Unicode 码点）及按路径共享校对代次 `取校对代次/推进校对代次`。不写 `localStorage`、不写项目文件。项目切换复用 `workspace-entry.tsx` 的 `清空草稿()` 触发点同时调用 `清空全部语音草稿()`（并清模型来源）；工作区卸载时同样清理，避免登出换人残留。`清空全部语音草稿()` 清路径代次映射但全局代次计数不回拨，旧令牌不会撞新令牌。
- **草稿存在判定**：`text !== ""` 视为存在待插入草稿（入口显示「语音草稿待插入 · N 字」）；空白文本也算文本（N 计入空白，遵循 spec 假设）；空字符串视为无草稿。
- **界面偏好**：`voice-panel-prefs.ts` 模块级信号保存高度（默认 120，范围 64–50vh）与字号（默认 14，范围 12–24，步进 2）；**不写 localStorage**；测试可重置；原生 `resize-y` + `ResizeObserver`（可用时）把拖动后的高度写回信号；实测高度顶在视口 50vh 上限且已存偏好更大时视为视口钳制、不写回（避免窗口恢复后偏好永久变小）。**不复用** `reading-size.ts`：它持久化到 localStorage 且固定 5 档（14–22），与「12–24 步进 2 / 不跨刷新持久化」语义不同。
- **Rationale**：中栏视图换文件/分屏会重挂，草稿必须活得比组件久（与 `draft-store` 同因）；内存态满足隐私要求（刷新即失）。

### D9. 文档语音 UI 挂载在编辑态专用子组件

- **Decision**：`richtext-view.tsx` 导出工厂 `创建RichtextView(voice?)`，默认导出 `RichtextView = 创建RichtextView()`；仅当 `可编辑() && 改着() && 语音可用() && 扩展名为 .md/.txt` 时渲染 `<DocumentVoice ... />`。`DocumentVoice`（`voice-panel.tsx`）内部调用 `useLanguage()` 并创建文档控制器，从而：
  - 现有 `richtext-view.test.tsx` 裸挂且无 voice 能力时不会触发 `useLanguage()`；
  - 切换预览/切文件/卸载时 `DocumentVoice` 卸载，天然执行取消录音、取消校对、释放协调器、保留草稿；
  - 切回原文档时面板默认收起，入口按 store 里的草稿显示「语音草稿待插入 · N 字」。
- **语音可用**：默认 `useAuthSession()?.identity?.features?.voice === true && isVoiceSupported()`；工厂可注入 `available` 供测试；`useAuthSession` 无 provider 时返回 `undefined`（安全）。
- **Rationale**：避免给裸挂的现有组件测试增加 Provider 前提（`#005-27`），同时复用 `创建HgraphView` 同款的工厂注入范式。

### D10. 校对状态条与固定文案

- **Decision**：`VoiceProofreadStrip` 增加可选 `text?: string` 与 `phase?: ProofreadPhase | "unavailable"`；传入 `text` 时原样显示，未传时沿用旧 key 映射（右栏回归零变化）。文档侧新增 `voice.document.*` 键并按 FR-022 精确复用/新增：
  - 入口复用 `voice.button.label` = 「语音输入」；
  - 新增：待插入 `语音草稿待插入 · {{n}} 字`、开始/停止 `开始录音`/`停止录音`、`清空`、`插入`、校对中 `正在校对…`、`已校对`、`校对已跳过`、未选模型 `未校对：未选择模型，已保留原文`、互斥 `另一处正在语音输入`、占位 `语音识别文字会显示在这里`、字号按钮无障碍标签；
  - 复用：`voice.proofread.failed` = 「校对未完成，已保留原文」、`voice.preview.*`、`voice.error.*`。
- **i18n 测试**：`i18n/voice.test.ts` 现断言 `voice.*` 只有 17 个 key；实现时需同步扩展清单与数量，保持 en/zh 键集合一致，沿用「en 类型源 + zh 中文」既有约定（不改其他语言）。
- **Rationale**：右栏旧文案（「已校对，可按 Ctrl+Z 撤销」等）与文档新固定文案不同，直接改会破坏 FR-018；适配可选覆盖是零回归方案。

### D11. 后端与协议零改动

- **Decision**：不新增/修改任何 `packages/opencode`、STT、nginx、DB 代码；仅复用 `/stt/ws/transcribe`、`POST /openhive/voice/proofread`、`identity.features.voice`。
- **Rationale**：spec Out of Scope 与 FR-010/FR-020 明确禁止协议变化；`proofread-api` 已是稳定客户端契约。

### D12. 测试策略

- **单元**（solid 条件、happy-dom，不含 `.test.tsx`）：
  - `richtext/voice-draft-store.test.tsx`：路径隔离、清空、校对状态、码点计数、无 localStorage/sessionStorage 写入（实例级 `Object.defineProperty` 探针，顺序无关）、清空全部、按路径代次。
  - `richtext/voice-panel-prefs.test.tsx`：高度/字号默认值、上下限、步进、重置、不持久化（同样实例级探针）。
  - `voice/capture-coordinator.test.tsx`：唯一 owner、二次获取被拒、错误 owner 释放无效、释放后恢复、响应式状态。
  - `voice/model-source.test.ts`：登记即预热、注销/重复登记、注销不误清后来者、prewarm、生产安全重置。
  - `richtext/voice-draft-controller.test.tsx`：用假 `VoiceController`/假 `ProofreadApi`/假协调器/假插入目标覆盖开/关、追加、取消、清空、校对全分支与竞态（含同路径双控制器共享代次）、输入法队列与插入守卫、选区回调、错误释放、插入成功/失败。
  - `richtext/voice-insert-target.test.ts`：选区解析矩阵、execCommand 成功/谎报成功回退、空文本、选区更新。
  - `voice/controller.test.ts` 追加 `onStateChange` 用例（不改旧用例结论）。
  - 以上 `.test.tsx` 均跑 `--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts`（`bun run test:components`），不再用进程级 `mock.module("solid-js")`（`#009-02`，会泄漏到后续测试）。
- **组件**：
  - `richtext/voice-panel.test.tsx`：入口/待插入文案、面板结构/固定文案/按钮禁用态（含 `!canInsert()`）、预览条与校对条互斥、高度字号按钮边界、ResizeObserver 视口钳制守卫、互斥禁用+提示、按钮 mousedown 阻止默认、键盘可达原生按钮。
  - `richtext/voice-richtext.test.tsx`：用 `创建RichtextView` + 真实 `draft-store` + 保存替身：仅 `.md/.txt` 编辑态显示；预览态不显示；身份闸 `features.voice`；final 不改正文；插入光标/选区/上次光标/末尾；自动保存、冲突保留、插入成功清空收起、失败保留、撤销路径结构；切换文档保留草稿；切预览/卸载取消录音与校对；协调器互斥；`.txt` 插入自动保存。
  - `richtext/voice-split-lifecycle.test.tsx`：真实 `RichtextView` + `PaneVisibilityContext` 驱动分屏变化/栏隐藏取消录音、关 WS、释放 owner、收起面板、保留草稿。
  - `ai-session/session-panel.test.tsx` 追加 `[FR-018]` 用例：右栏被文档占用时禁用并提示、不申请麦克风、释放后恢复；同页双实例唯一 `prompt#<n>` owner 互斥；既有右栏语音用例全部保持绿。
  - `richtext/voice-fr-coverage.test.ts`：扫描本 feature 自有测试名（`richtext/voice-*.test.*` 与 `ai-session/session-panel.test.tsx` 中 `[FR-018]`），断言 `FR-001..FR-022` 均有直接覆盖（缺任一即红，TDD-001）。
- **真浏览器端到端**：
  - `packages/app/e2e/voice/document-voice.spec.ts`（21 条）：复用 `chromium-voice` 假麦克风 + `routeWebSocket` 假 STT + mock provider + 文件接口；验证入口/身份闸、录入/组合（CDP 真 IME + 尾随 input）、自动校对、编辑、插入光标/选区/上次光标/末尾、自动保存、撤销、切换保留、右栏互斥、拖动高度/字号几何。
  - `packages/app/e2e/real-stack/richtext-voice-real.spec.ts`：真栈（PGlite）真前端/真 `execCommand`/真 autosave；**不改全局真栈配置**（不放 `OPENHIVE_VOICE_ENABLED`、不给所有 spec 加假麦克风）：spec 内 `test.use` 自带假麦克风参数/权限，并在 `page.route("**/openhive/auth/me")` 中补 `features.voice=true`；proofread/STT 用路由替身保证确定性；本机未跑时如实记缺口。`e2e/tsconfig.json` 已纳入 `./voice/**/*.ts` 及 i18n 依赖。
- **变异验证**：按 spec TDD-004 清单逐条拆实现，记录「拆哪处 → 红哪几条」；不伪造；复审 A/B 的实测记录见 `tdd-evidence.md`。

## 2. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 迁移共享语音模块漏改 import | 编译/测试失败 | 先做纯搬迁提交，grep 全仓引用，跑移动后的全部 025 语音测试与 typecheck 再进入功能 |
| `RichtextView` 裸挂测试缺 Provider | 既有 1422 行组件测试挂掉 | 语音 UI 放仅在可用时挂载的 `DocumentVoice` 子组件；工厂注入测试依赖；`useAuthSession` 可空 |
| 模型来源拿不到 | 校对恒不可用 | 注册右栏 `现在认的模型`；未注册/无模型按 FR-010 显示未选择模型并保留原文；测试注入覆盖 |
| 协调器泄漏导致永久禁用 | 两端都无法录音 | 所有出口（自然收尾/取消/错误/卸载/预览切换）统一 `release(owner)`；面板卸载兜底；单测覆盖释放后恢复 |
| 追加 final 破坏用户编辑/选区 | 丢字、光标乱跳 | 只追加末尾；输入法组合期间排队；根据追加前选区决定跟随末尾或保持；单测覆盖 |
| 迟到校对覆盖新文本 | 用户改字被覆盖 | 代次 + 快照；编辑/清空/重录/切换/卸载均递增代次并重置状态；单测覆盖 |
| 插入丢失选区/无法撤销 | 插错位置、不可撤销 | 操作栏 mousedown preventDefault；上次选区/末尾回退纯函数；`execCommand` 优先；真浏览器验证撤销 |
| 同文档分屏共享草稿 | 草稿串/双录音 | store 按路径共享；owner 按实例唯一；同一时刻单路采集；测试覆盖 |
| 退出/换项目残留敏感草稿 | 隐私 | store 仅内存；项目切换/工作区卸载调用清空；不写任何持久存储；测试断言无 localStorage 写入 |
| 固定文案与右栏冲突 | 回归或验收失败 | 文档专用 key + `VoiceProofreadStrip` 可选文案覆盖；i18n 测试更新；右栏旧测试保持 |
| happy-dom 无法验证真实撤销/几何 | 假绿 | 明确归真浏览器 e2e，组件只钉结构与调用；缺口如实记录 |

## 3. 未决澄清

无。`spec.md` 已完成 5 项澄清（MVP 含采集协调、录音中可编辑、空/空白校对保护、互斥提示、取消在途校对状态重置），本阶段无 `NEEDS CLARIFICATION`。
