# Contract · 文档语音 UI 与文档侧模块

- 日期：2026-12-25
- 范围：`packages/app/src/center/views/richtext/`、`richtext-view.tsx`
- 约束：仅 `.md` / `.txt` 的编辑态；预览态与其他编辑器不渲染；不改工具栏既有按钮；不改 `draft-store` 既有对外语义。

## 1. `RichtextView` 工厂与语音可用性

```ts
// richtext-view.tsx
export interface RichtextVoiceOptions {
  /** 覆盖默认「身份 features.voice === true && isVoiceSupported()」判定；测试注入。 */
  available?: () => boolean
  runtime?: VoiceRuntimeDeps
  proofreadApi?: ProofreadApi
  currentModel?: () => VoiceModelRef | undefined
  coordinator?: VoiceCaptureCoordinator
}
export function 创建RichtextView(voice?: RichtextVoiceOptions): ViewComponent
export const RichtextView: ViewComponent // = 创建RichtextView()
```

- 默认 `available`：`useAuthSession()?.identity?.features?.voice === true && isVoiceSupported()`（`useAuthSession` 无 Provider 时返回 `undefined`，不抛）。
- 默认 `currentModel`：`currentVoiceModel()`；默认 `coordinator`：`voiceCaptureCoordinator`；默认 `runtime`：`浏览器语音依赖()`；默认 `proofreadApi`：`createProofreadApi()`。
- 语音入口渲染条件（全部满足）：`props.save` 存在 && `可编辑()` && `改着()` && `extensionOf(props.path) ∈ {".md", ".txt"}` && `available() === true`。
- 渲染位置：编辑态工具栏下方、正文 `<textarea>` 上方；预览态（`改着() === false`）不渲染（`BinaryView` 分支不含）。
- 中栏分屏/栏隐藏（`center/pane-visibility.ts`）：`CenterContent` 经 context 告知所在栏、是否分屏与此刻可见性；
  `RichtextView` 把 `split` / `paneVisible` 交给 `DocumentVoice`。裸挂（无 Provider）按「可见、无分屏」处理。
  分屏变化（`split` 改变）或所在栏被隐藏（`paneVisible` 变为 false，右栏收起时只 `display:none` 不卸载）时，
  `DocumentVoice` MUST 执行 `cancelForLifecycle()`、收起面板并保留草稿（FR-016）；不得留下隐藏录音。

## 2. 文档路径草稿 store（`voice-draft-store.ts`）

```ts
export type VoiceProofreadStatus = "idle" | "checking" | "corrected" | "skipped" | "failed" | "unavailable"
export interface VoiceDraft {
  readonly text: string
  readonly proofread: { readonly status: VoiceProofreadStatus }
}

/** 读取某路径草稿；不存在返回 undefined。读取建立 Solid 响应式依赖。 */
export function 取语音草稿(path: string): VoiceDraft | undefined
export function 设语音草稿文本(path: string, text: string): void
export function 设语音草稿校对(path: string, status: VoiceProofreadStatus): void
/** 删除当前路径草稿（文本与校对状态一起清）。 */
export function 清空语音草稿(path: string): void
/** 清空全部路径（换项目/工作区卸载/测试隔离）；同时清路径代次映射（全局计数不回拨）。 */
export function 清空全部语音草稿(): void
/** Unicode 码点计数（含空白/换行；emoji 计 1）。 */
export function 语音草稿字数(text: string): number
/** 按路径校对代次：未推进为 0；跨控制器实例共享。 */
export function 取校对代次(path: string): number
/** 推进并返回该路径新代次（全局计数单调递增，旧令牌不会与新令牌碰撞）。 */
export function 推进校对代次(path: string): number
```

- `设语音草稿文本(path, "")` 且状态为 `idle` 时可删除条目（无待插入草稿）；控制器清空用 `清空语音草稿`。
- `设语音草稿校对` 对不存在条目无操作或创建空文本条目？约定：**不创建**（返回无操作），由控制器先设文本/或按状态管理；避免出现无文本的残留状态。
- 校对代次按路径存于 store，供同路径分屏的两个控制器实例共享（复审修复：同路径 A 在途校对 → B 录音/编辑/清空 → A 旧回包必须作废）。
- 不读写 `localStorage`/`IndexedDB`。

## 3. 界面偏好（`voice-panel-prefs.ts`）

```ts
export const 语音框默认高度 = 120
export const 语音框最小高度 = 64
export const 语音框最大高度比例 = 0.5
export const 语音框默认字号 = 14
export const 语音框最小字号 = 12
export const 语音框最大字号 = 24
export const 语音框字号步进 = 2

export function 收语音框高度(值: number, 视口高: number): number
export function 步进语音框字号(当前: number, 方向: -1 | 1): number
export function 语音框高度(): number
export function 设语音框高度(值: number): void
export function 语音框字号(): number
export function 设语音框字号(值: number): void
/** 仅测试：恢复默认高度/字号。 */
export function 重置语音面板偏好仅测试(): void
```

- 高度范围 `[64, max(64, floor(视口高 * 0.5))]`；字号范围 `[12, 24]` 步进 2，越界钳制。
- 模块级信号，不持久化；组件卸载/切换文档不重置。
- 面板用原生 `resize-y` + `ResizeObserver` 把真实高度写回偏好；但实测高度顶在视口 50vh 上限且已存偏好更大时视为**视口钳制**，不写回（避免窗口恢复后偏好永久变小）；用户真实拖动到上限或以下仍写回。

## 4. 正文插入目标（`voice-insert-target.ts`）

```ts
export interface 选区 { start: number; end: number }

export function 解析语音插入选区(输入: {
  有焦点: boolean
  当前选区?: 选区
  上次选区?: 选区
  长度: number
}): 选区

/**
 * 在 textarea 的指定选区写入 text。
 * 优先 document.execCommand("insertText", false, text)；仅当返回 true **且框值确实变为期望文本**才算成功；
 * 否则（不可用/返回 false/抛错/谎报成功）回退 setRangeText(text, start, end, "end") 并再次校验值。
 * 回退后值仍不等于期望值 ⇒ 返回 false（不谎报成功、不擅动选区、调用方保留草稿）。
 * 成功后选区应为 { start: range.start + text.length, end: range.start + text.length }。
 */
export function 写入语音文本(框: HTMLTextAreaElement, text: string, 范围: 选区): boolean
```

- `解析语音插入选区` 优先级：有焦点且当前选区 ⇒ 当前；否则上次选区；否则 `{ len, len }`。
- 空 `text`：`写入语音文本` 返回 `false`。
- `写入语音文本` 校验写入结果（`框.value === 期望值`），不直接改 store；`RichtextView` 在成功后调用 `改草稿(path, 框.value, {start, end})`，确保自动保存/冲突检测生效。

`RichtextView` 侧接线：
- 维护视图本地 `上次选区: 选区 | undefined`；在 `onSelect`、`onInput`、`onBlur`（失焦时记录当前光标并同步 `draft-store` 的 `selection`）、工具栏 `落结论`、插图成功后更新。正文失焦是点击语音入口的必经点，用于记住只经 `selectionchange` 移动的光标（真实 Chromium 点光标/方向键/`Ctrl+Home/End` 不派发 `select`）。
- 插入函数：取当前 textarea；若不可编辑/无草稿 ⇒ 返回 `false`；按契约解析选区、聚焦并 `setSelectionRange`、调用 `写入语音文本`，成功后读新 `value` 与选区、`改草稿`、更新上次选区，返回 `true`。
- 操作栏与语音面板按钮：`onMouseDown={(e) => e.preventDefault()}`，不抢正文/语音文本框选区。

## 5. 文档语音控制器（`voice-draft-controller.ts`）

```ts
export interface 文档语音控制器依赖 {
  path: string
  ownerId: string
  coordinator: VoiceCaptureCoordinator
  runtime?: VoiceRuntimeDeps
  createVoiceController?: (deps: VoiceControllerDeps) => VoiceController // 测试可注入假 controller；默认 createVoiceController
  proofreadApi: ProofreadApi
  currentModel: () => VoiceModelRef | undefined
  toast: (key: string) => void // 传 i18n key（如 voice.error.insertFailed），由 UI 翻译/现有 showToast
  applyInsert: (text: string) => boolean
  /** 可选：语音文本框选区/滚动回调（测试注入假实现）。 */
  draftView?: {
    getSelection(): 选区 | undefined
    setSelection(range: 选区): void
    scrollToEnd(): void
  }
  /** 可选草稿存储替身；默认读写 `voice-draft-store`。需实现 proofreadToken/bumpProofreadToken。 */
  store?: 文档语音草稿存储
}

export interface 文档语音控制器 {
  state(): VoiceState
  elapsedMs(): number
  preview(): { stable: string; volatile: string }
  blocked(): boolean
  /** 话筒乒乓：idle/error 开始（error 先 dismiss 再试）；recording 结束定稿；其余阶段按契约忽略。 */
  toggleRecording(): void
  /** 预览条取消：取消当前录音/定稿，丢弃组合队列，不触发校对；保留已入文本的 final；面板保持展开由视图决定。 */
  cancelRecording(): void
  /** 文本框人工编辑：写 store；推进该路径校对代次并重置 idle；旧校正状态失效。 */
  userEditedText(text: string): void
  /** 输入法组合态：true 暂存 final，false 按序 flush 并按需补触发校对（响应式信号）。 */
  setComposing(composing: boolean): void
  /** 当前是否处于输入法组合中（响应式）。 */
  composing(): boolean
  /** 此刻能否插入：采集非忙碌、草稿非空、且不在组合中/无待定稿队列（响应式）。 */
  canInsert(): boolean
  /** 清空当前文档草稿与校对状态，取消在途校对；录音中继续，后续 final 从空文本追加；不动正文。 */
  clear(): void
  /**
   * 插入当前草稿全文：采集忙碌阶段、空文本、或输入法组合中/待定稿未冲刷时返回 false（不 toast、不丢待定稿）；
   * 成功清草稿返回 true；失败保留并 toast。
   */
  insert(): boolean
  /** 切换文档/切预览/分屏变化/所在栏隐藏/卸载：取消录音与组合队列、取消在途校对并重置 checking→idle、保留文本/已完成状态、释放采集权。 */
  cancelForLifecycle(): void
  dispose(): void
}
```

- 校对代次不再由控制器实例私有保存，而是经注入 store 的 `proofreadToken(path)` / `bumpProofreadToken(path)` 按路径共享；同路径两个控制器实例因此能互相作废旧回包。

### 行为契约（按 FR 映射）

| 场景 | 必须行为 | FR |
|---|---|---|
| `toggleRecording` 开始 | 若 `blocked()` 直接返回（不 acquire/toggle）；**先** `tryAcquire(ownerId)`，失败直接返回（不触碰既有校对状态）；成功后再按阶段重置校对 `idle` + 推进路径代次；随后调用 controller.toggle；`error` 阶段允许重试（dismiss 后启动） | FR-005/006/017/019 |
| `onFinal` | 组合中入 `pendingFinals`；否则追加到 store `text` 末尾（不覆盖）；追加前读 `draftView.getSelection()`，仅在折叠于旧末尾时跟随新末尾，否则保持原选区；`scrollToEnd`；不触碰正文 | FR-005/006 |
| `compositionend` | 面板先把 textarea 当前值（Chromium 提交后的文本）同步进草稿（若与草稿不同），再 `setComposing(false)`：依次 flush `pendingFinals`；若自然收尾已等待则触发校对一次 | FR-006/009 |
| 自然收尾 | `onStateChange` 观察到 `finalizing→idle` 且未抑制、未出错：释放 coordinator；若组合队列空则 `startProofread()`，否则置 `needProofread`；取消/清空/切走/卸载抑制 | FR-009/016/017 |
| `startProofread` | 文本 `trim()===""` ⇒ 不调用不显状态；模型 undefined ⇒ `unavailable` 不调用；否则：≤600 字走全文单次（捕获路径代次 + `checking` + 请求全文；失败/空白→`failed`；`!corrected` 或等文本→`skipped`；改文→替换+`corrected`；路径代次已变或快照不符丢弃）；>600 字按语义切 ≤500 字分段、带各 ≤120 字前后文、最多 3 路并发，`checking` 带 `progress {done,total}`，逐段校验落回（失败段保留原文；用户已改段丢弃），汇总 `corrected/skipped/failed/idle` | FR-009/010/011 |
| `userEditedText` | 设 store 文本；全文单次校对或已完成状态 ⇒ 推进路径代次并置 `idle`；长文本分段校对进行中 ⇒ 保留 `checking` 与其它段进度，被编辑段的旧回包按片段定位丢弃、未改段仍可落地 | FR-006/011 |
| `clear` | 推进路径代次并取消在途校对（`checking→idle`）；清空当前路径草稿；清空 `pendingFinals`；不动正文；若在录音不释放采集权；后续 final 从空文本追加 | FR-012 |
| `cancelRecording` | 抑制校对；controller.cancel；释放 coordinator；推进路径代次；清空 `pendingFinals`；预览清空；保留已入文本框文本；不触发校对 | FR-007 |
| `insert` | 采集忙碌阶段（`requesting_permission`/`connecting`/`recording`/`finalizing`）、文本 `""`、**输入法组合中或待定稿未冲刷**均返回 false（按钮同步禁用）+ 不 toast、不清草稿、不丢弃待定稿；若 `checking` 取消在途校对并置 `idle`；调用 `applyInsert(text)`；成功 → `清空语音草稿(path)` 返回 true（调用方收起面板）；失败 → 保留草稿/状态并 `toast("voice.error.insertFailed")` 返回 false | FR-015/019 |
| `cancelForLifecycle` / dispose | 抑制校对；controller.cancel/dispose；释放 owner；清 `pendingFinals` 并复位组合态；推进路径代次且 `checking→idle`；`corrected/skipped/failed/unavailable` 保留；文本保留；触发点含切换文档/切预览/分屏变化/所在栏隐藏/卸载 | FR-016 |
| 失败 | `onError(key)` → `toast(key)`（既有 `voice.error.*`）；释放 coordinator；保留草稿/面板；允许重试 | FR-019 |

## 6. `DocumentVoice` UI 契约（`voice-panel.tsx`）

### 6.1 入口（面板收起时）

- `data-slot="document-voice-entry"`，原生 `<button type="button">`，`aria-label` 含当前入口文案。
- 无草稿：文案 = `🎤 ` + `language.t("voice.button.label")`（可见文本包含「语音输入」）。
- 有草稿：文案 = `language.t("voice.document.pending", { n: 语音草稿字数(text) })`（即「语音草稿待插入 · N 字」）。
- 点击：
  - 有草稿 ⇒ 仅展开面板（不自动录音）；
  - 无草稿 ⇒ 展开面板并 `toggleRecording()` 开始录音（若被占用，入口禁用且不触发）。
- 被其他入口占用：`disabled`；在入口旁渲染可见提示 `<span data-slot="voice-capture-busy">{t("voice.capture.busy")}</span>`（「另一处正在语音输入」），同时入口 `title` / `aria-describedby` 指向该提示。
- 无 `语音可用` 时整个组件不挂载（由 `RichtextView` 条件保证）。

### 6.2 面板（展开时）

- 根：`data-slot="document-voice-panel"`。
- 顶部状态槽（互斥）：
  - `phase` 为 `recording|finalizing` ⇒ `<VoicePreviewStrip phase=... stable=... volatile=... elapsedMs=... onCancel={cancelRecording} />`；
  - 否则若 `draft.proofread.status !== "idle"` ⇒ `<VoiceProofreadStrip phase={status} text={对应固定中文} />`；长文本分段校对 `checking` 且带 `progress` 时，文案为 `voice.document.proofreadProgress`（「正在校对…（done/total 段）」）；
  - 否则不渲染状态槽。
- 语音文本框：
  - `data-slot="document-voice-text"`；`<textarea>`，`value={draft.text}`；
  - `placeholder={t("voice.document.placeholder")}`；
  - `style={{ height: `${语音框高度()}px`, "font-size": `${语音框字号()}px` }}`；
  - class 含 `resize-y min-h-16 max-h-[50vh]`；
  - `onInput` → `controller.userEditedText(el.value)`；
  - `onCompositionStart` → `controller.setComposing(true)`；`onCompositionEnd` 先把 `event.currentTarget.value`（Chromium 提交后的文本）同步进草稿（若与当前草稿不同），再 `controller.setComposing(false)`，避免基于旧组合中间态拼接；
  - `ref` 绑定到 controller 的 `draftView`（读取/恢复选区、滚到底）；`onSelect` 可记录但不改文本；
  - 高度 ResizeObserver 写回偏好时遵守 §3 的视口钳制守卫（被测实顶在 50vh 上限且已有更大偏好 ⇒ 不写回）。
- 操作栏 `data-slot="document-voice-actions"`，同一行：
  - 话筒开关：`data-slot="document-voice-mic"`，原生 button；文案：`finalizing` →「正在完成…」、`recording` →「停止录音」、其余 →「开始录音」；`aria-pressed` 仅 recording true；`finalizing`/被占用禁用；被占用时显示可见 `<span data-slot="voice-capture-busy">{t("voice.capture.busy")}</span>`（与入口同一条提示，可放在操作栏/面板内），并给话筒 `title`/`aria-describedby` 含「另一处正在语音输入」；点击 `controller.toggleRecording()`；`onMouseDown preventDefault`。
  - 字号：`data-action="voice-font-smaller"`（文案 `A-`，`aria-label`「缩小字号」）与 `data-action="voice-font-larger"`（文案 `A+`，`aria-label`「放大字号」）；到边界 `disabled`；点击调 prefs 步进。
  - 清空：`data-slot="document-voice-clear"`，文案「清空」；点击 `controller.clear()`；`onMouseDown preventDefault`。
  - 插入：`data-slot="document-voice-insert"`，文案「插入」；`disabled` 条件：文本为 `""`、`phase` 为 `requesting_permission/connecting/recording/finalizing`（采集忙碌，插入会清草稿/收起面板而麦克风随后启动造成隐藏录音），或 `!controller.canInsert()`（输入法组合中/待定稿未冲刷，避免静默丢掉已识别 final）；点击 `controller.insert()`；成功 → 视图收起面板（`setOpen(false)`）；`onMouseDown preventDefault`。
- 所有按钮为原生 `<button type="button">`，键盘可达；固定中文文案与 FR-022 一致。

### 6.3 失败与提示

- 语音错误 key 经 `toast(key)` 交回现有错误提示策略（视图用 `language.t` + `showToast`）。
- 插入失败：保留草稿/面板，toast `voice.error.insertFailed`（「文字插入失败，已保留识别结果，可手动复制」）。

## 7. 测试断言锚点（TDD-007）

- DOM 槽/动作：`document-voice-entry`、`document-voice-panel`、`document-voice-text`、`document-voice-actions`、`document-voice-mic`、`document-voice-clear`、`document-voice-insert`、`data-action="voice-font-smaller|larger"`、`voice-preview-strip`、`voice-proofread-strip`。
- 可观察结果：草稿 store 文本/状态、正文 textarea 值与选区、`save` 替身调用、`draft-store` 状态（`conflict` 保留）、`proofread` 替身请求文本与次数、采集协调器 `activeOwner()`、model source 调用、按钮 `disabled`/`aria-label`/`title`、固定文案。
- 禁止：断言私有函数名/内部实现细节；真实麦克风/网络/LLM；`toBeNull()` 断不存在（用布尔或 `querySelector === null` 比较，见 `#013-12`）。
