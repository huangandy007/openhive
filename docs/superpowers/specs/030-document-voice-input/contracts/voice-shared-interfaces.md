# Contract · 共享语音层与适配接口

- 日期：2026-12-25
- 范围：`packages/app/src/voice/`（共享）、`packages/app/src/ai-session/voice/`（右栏专属）
- 约束：除注明「新增」外，均为 025 既有实现搬迁/适配；不得改变右栏既有对外行为。

## 1. 共享层模块布局

```text
packages/app/src/voice/
├── types.ts                 [移] VoicePhase、VoiceState、VoiceFeatures；新增 ProofreadPhase、VoiceProofreadStatus
├── controller.ts            [移+适配] createVoiceController；Deps 新增可选 onStateChange
├── controller.test.ts       [移+增]
├── pcm-worklet.js/.d.ts     [移]（controller 同目录相对 URL）
├── pcm-worklet.test.ts      [移]
├── support.ts               [移] isVoiceSupported / 浏览器语音依赖 / VoiceRuntimeDeps
├── support.test.ts          [移]
├── proofread-api.ts         [移] createProofreadApi / ProofreadApi / ProofreadRequest / ProofreadOutcome / PATH / TIMEOUT_MS
├── proofread-api.test.ts    [移]
└── （2026-12-26）ProofreadRequest 可选 contextBefore / contextAfter（分段校对前后文）、glossary（专名词表）；旧调用方不传时请求体不变
├── voice-button.tsx         [移+适配] 可选 disabled / hint
├── voice-button.test.tsx    [移+增]
├── voice-preview-strip.tsx  [移]（不改行为）
├── voice-preview-strip.test.tsx [移]
├── voice-proofread-strip.tsx [移+适配] 可选 text / phase 支持 unavailable
├── voice-proofread-strip.test.tsx [移+增]
├── capture-coordinator.ts   [新]
├── capture-coordinator.test.tsx [新]
├── model-source.ts          [新]
└── model-source.test.ts     [新]

packages/app/src/ai-session/voice/
├── insert-queue.ts / .test.ts       [留] 右栏 contenteditable final 队列
├── proofread-run.ts / .test.ts      [留] 右栏局部唯一片段校对
├── proofread-replace.ts / .test.ts  [留] 右栏 DOM 片段替换
└── caret.ts                         [留]
```

右栏剩余文件对共享模块的 import 改为 `@/voice/*`；`proofread-run.ts` 从 `@/voice/types` 引入 `ProofreadPhase` 并保留 `export type { ProofreadPhase }` 以兼容既有引用。

## 2. `VoiceController` 适配

```ts
// packages/app/src/voice/controller.ts
export interface VoiceControllerDeps {
  // 既有字段不变：getUserMedia / createWebSocket / createAudioContext /
  // onFinal / onPreview / onError / now? / document?
  /** 新增：每次 setPhase 后通知当前状态快照（同一会话不额外去重；既有调用方不传即无行为变化）。 */
  onStateChange?: (state: VoiceState) => void
}
```

- 通知时机：`requesting_permission`、`connecting`、`recording`、`finalizing`、`idle`、`error` 每次 `setPhase` 后调用一次。
- 错误路径仍按 025 约定只调用一次 `onError(key)`；`onStateChange` 不替代 `onError`。
- 不改 `toggle/cancel/dispose/state/elapsedMs/droppedFrames` 签名与语义。

## 3. `VoiceCaptureCoordinator`（新增）

```ts
// packages/app/src/voice/capture-coordinator.ts
export type VoiceCaptureOwner = string

export interface VoiceCaptureCoordinator {
  /** 当前持有者；无则 undefined。读取时建立 Solid 响应式依赖。 */
  activeOwner(): VoiceCaptureOwner | undefined
  /** 是否被别的 owner 占用（自己持有不算 blocked）。 */
  isBlocked(owner: VoiceCaptureOwner): boolean
  /** 空闲或同一 owner ⇒ true；被别人占用 ⇒ false（状态不变）。 */
  tryAcquire(owner: VoiceCaptureOwner): boolean
  /** 只有当前 owner 匹配才释放；否则无操作。 */
  release(owner: VoiceCaptureOwner): void
}

export function createVoiceCaptureCoordinator(): VoiceCaptureCoordinator
export const voiceCaptureCoordinator: VoiceCaptureCoordinator
```

- 不持有音频资源、不调用 getUserMedia、不监听 DOM。
- 单例在页面生命周期内存在；测试使用 `createVoiceCaptureCoordinator()` 注入独立实例。

## 4. `VoiceModelSource`（新增）

```ts
// packages/app/src/voice/model-source.ts
export interface VoiceModelRef {
  readonly providerID: string
  readonly modelID: string
}
export type VoiceModelSource = () => VoiceModelRef | undefined

/** 登记当前模型解析器；登记即预热（求值一次更新回退）；返回注销函数（仅注销自己登记的那一份）。 */
export function registerVoiceModelSource(source: VoiceModelSource): () => void
/** 重新预热当前登记来源的回退缓存（无活动登记时无操作）。 */
export function prewarmVoiceModelSource(): void
/** 生产安全重置：清空活动登记与回退缓存（换用户/换项目/工作区卸载）。 */
export function 清空语音模型来源(): void
/** 仅测试：清空登记与回退缓存（别名）。 */
export function 重置语音模型来源仅测试(): void
/**
 * 当前模型：有活动登记时实时求值并返回（解析器返回 undefined / 抛错 ⇒ undefined）；
 * 无活动登记时回退到最近一次成功解析的模型引用（含登记预热产生的值）；从未成功解析 ⇒ undefined。
 */
export function currentVoiceModel(): VoiceModelRef | undefined
```

- `ai-session-slot.tsx` 的 `右栏主体`（`LocalProvider` 内）用 `createEffect` 跟踪 `现在认的模型`：模型变化时注销旧登记并重新 `registerVoiceModelSource`（登记即预热）；组件 `onCleanup` 注销自己的登记。
- 活动登记期间**不缓存单个返回值**：每次 `currentVoiceModel()` 实时调用 source，不复制 `local.model.current()` 规则。
- 同时保留**最近一次成功解析**的模型引用作为注销后的回退：右栏折叠/卸载会注销登记，但文档语音自动校对
  仍需沿用用户刚选过的模型（FR-010）。
  - 登记即预热；模型切换由 effect 重新登记/`prewarmVoiceModelSource()` 更新回退。
  - 只有成功解析出对象才更新回退；source 返回 undefined / 抛错按「当前无法解析」返回 undefined，
    **不回落旧缓存**，也**不擦除**已有合法回退。
  - 注销后不再调用已注销的 source（`currentVoiceModel()` 仅返回回退）；重复注销幂等。
  - 新登记的活动来源优先；其成功解析覆盖旧回退。新登记本身不清空旧回退（右栏短暂重挂尚未读取模型时，
    折叠后的回退不应丢失）；若新来源从未解析成功而注销，回退仍是最近一次合法解析值（含登记预热值；
    旧「从未读取即注销为 undefined」行为已改变）。
  - 从未成功解析过任何模型（如从未进入会话路由）：`currentVoiceModel()` 为 undefined，
    自动校对按 `unavailable` 处理（可接受口径）。
- `workspace-entry.tsx` 的工作区卸载 `onCleanup` 与换项目 effect 在清空语音草稿同一拍调用 `清空语音模型来源()`，避免旧项目/旧用户模型串用。

## 5. `VoiceButton` 适配（右栏）

```ts
export interface VoiceButtonProps {
  state: VoiceState
  available: boolean
  onToggle: () => void
  /** 新增：被其他入口占用等禁用态；默认 false，保持旧 DOM。 */
  disabled?: boolean
  /** 新增：可访问/悬停提示，如「另一处正在语音输入」；默认 undefined。 */
  hint?: string
}
```

- 默认（不传 `disabled/hint`）输出与 025 完全一致（`IconButtonV2`、`data-component="icon-button-v2"`、原 `aria-label`、`aria-pressed`）。
- `disabled=true`：原生 `disabled` 属性；点击不触发 `onToggle`；`title={hint}`；传 `hint` 时 `aria-label` 为 `${基础标签}${分隔}${hint}`，中文 locale 用全角 `，`、其他 locale 用 `, `（包含提示文案，测试按包含/精确断言）。
- 键盘激活仍由原生 `<button>` 负责，不新增 `keydown` 处理器。

## 6. `VoiceProofreadStrip` 适配

```ts
export interface VoiceProofreadStripProps {
  readonly phase: ProofreadPhase | "unavailable" | undefined
  /** 新增：传入时直接显示该文案（文档侧固定中文）；不传时沿用原 voice.proofread.* 映射。 */
  readonly text?: string
}
```

- `phase === undefined` ⇒ 不渲染（旧行为）。
- 不传 `text` 时四相位文案与 025 完全一致（右栏回归）；`phase === "unavailable"` 且未传 `text` 时回退到 `voice.document.proofreadUnavailable`（仅文档侧会用到）。
- 传入 `text` 时按 `text` 渲染，保留 `data-slot="voice-proofread-strip"` / `voice-proofread-status`、`h-10`、`aria-live="polite"`。

## 7. 右栏 `SessionPanel` 接线契约

- 新增可选 prop：`语音采集协调器?: VoiceCaptureCoordinator`（默认 `voiceCaptureCoordinator`）。
- owner 改为**每实例唯一** `prompt#<n>`（模块级计数单调递增）；`isBlocked` / `tryAcquire` / `release` 全部使用该唯一 owner。同页两个 `SessionPanel` 实例共享协调器时互斥；一方卸载只释放自己的锁，不得释放另一方的锁（dev 双挂载/多实例安全）。
- 启动（仅当 `语音切换` 之前阶段为 `idle`，即真正开始新一轮录音）：
  1. 若 `coordinator.isBlocked(owner)` ⇒ 直接返回（不 toggle、不 getUserMedia）。
  2. `if (!coordinator.tryAcquire(owner)) return`。
  3. 调用 `语音控制器.toggle()`。
- 之前阶段为 `error` 时仍按 025 既有语义：`toggle()` 仅 dismiss 回 `idle`，**不申请**采集权、不发起权限请求；下一次从 `idle` 点击才走上面的启动分支。
- 之前阶段为 `recording` / `finalizing` / `requesting_permission` / `connecting` 时保持 025 既有 toggle 语义，不重新 acquire。
- 释放：
  - `语音取消()`、`onCleanup`、会话切换清理；
  - `同步语音状态` 观察到阶段为 `idle` 或 `error` 时（自然收尾 / 失败落点）；
  - 所有释放均调用 `coordinator.release(owner)`（仅当前 owner 匹配才释放；非持有者时无操作）。
- 被占用时：`VoiceButton` 传 `disabled={coordinator.isBlocked(owner)}`、`hint={language.t("voice.capture.busy")}`；「开始」分支被 guard 拦截，确保不申请权限。
- `voice.toggle` 命令不变，仍只转调 `语音切换()`。

## 8. i18n 契约

- 复用：
  - `voice.button.label`（「语音输入」）
  - `voice.preview.listening` / `voice.preview.finalizing` / `voice.preview.cancel`
  - `voice.proofread.failed`（「校对未完成，已保留原文」）
  - 全部 `voice.error.*`（权限/网络/限流/超时/插入失败等）
- 新增（仅 `en.ts` 类型占位 + `zh.ts` 中文；更新 `i18n/voice.test.ts` 清单）：

| key | zh |
|---|---|
| `voice.document.pending` | `语音草稿待插入 · {{n}} 字` |
| `voice.document.start` | `开始录音` |
| `voice.document.stop` | `停止录音` |
| `voice.document.clear` | `清空` |
| `voice.document.insert` | `插入` |
| `voice.document.placeholder` | `语音识别文字会显示在这里` |
| `voice.document.proofreadChecking` | `正在校对…` |
| `voice.document.proofreadCorrected` | `已校对` |
| `voice.document.proofreadSkipped` | `校对已跳过` |
| `voice.document.proofreadUnavailable` | `未校对：未选择模型，已保留原文` |
| `voice.capture.busy` | `另一处正在语音输入` |
| `voice.document.fontSmaller` | `缩小字号` |
| `voice.document.fontLarger` | `放大字号` |

- `voice.document.pending` 的 `n` 由调用方填入 `Array.from(draft.text).length`；模板占位与 `language.t(key, { n })` 的既有机制保持一致（`{{n}}` 与已有多语言占位同形）。
