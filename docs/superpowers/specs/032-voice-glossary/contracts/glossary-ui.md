# Contract: 语音专有名词表 UI / 客户端

**Feature**: `032-voice-glossary` | **Date**: 2026-12-28 | **Plan**: [../plan.md](../plan.md)

> 复用既有 `useDialog` + `@opencode-ai/ui/v2/dialog-v2`、`settings-v2` 的 `TabsV2`、现有按钮/图标/toast/i18n 与设计 token；不新建弹窗框架、项目设置页、系统管理页或前端状态库。

## 1. 入口与槽位

### 1.1 文档语音面板（项目/案件词表入口）

- 现有展开态语音面板（`DocumentVoice`，`data-slot="document-voice-panel"`）操作栏增加一个按钮：
  - `data-slot="document-voice-glossary-open"`
  - 文案 key：`voice.glossary.open`（中文“专有名词”，英文“Glossary”）
  - 复用现有 `动作钮类` 样式与 `onMouseDown preventDefault`；不新开第二行/不改变现有按钮顺序（置于操作栏末端，仍单行 `flex-nowrap`）。
- 点击后用 `useDialog().show(() => <VoiceGlossaryDialog ... />)` 打开弹窗并持有返回的关闭句柄（`DialogProvider` 的弹窗 root 不随调用方 owner 自动销毁）：`DocumentVoice` 卸载、切换 `props.path`、分屏变化/所在栏隐藏、面板收起时显式关闭本弹窗（只关本弹窗，不误关堆叠在上面的其他弹窗），不取消录音/不清理草稿——与打开弹窗前的语音状态正交。
- 无当前项目 ID（`currentProject()?.id` 为空）时：弹窗仍可打开并显示定位失败提示（`voice.glossary.projectUnavailable`），禁用保存；不抛错。
- 弹窗打开/关闭不改变录音状态、不触发额外校对、不阻断语音采集互斥。

### 1.2 弹窗 `VoiceGlossaryDialog`

使用 `DialogV2`（`@opencode-ai/ui/v2/dialog-v2` 的 `DialogV2/DialogHeader/DialogBody/DialogFooter/DialogTitle`）与 `@opencode-ai/ui/button`；可注入 `api?: GlossaryApi`（默认 `createGlossaryApi()`）与 `projectId?: string`（默认由调用方从既有 `currentProject()?.id` 解析后传入）。

必需槽位（`data-slot`）：

| 槽位 | 说明 |
|---|---|
| `voice-glossary-dialog` | 弹窗根 |
| `voice-glossary-counts` | 项目/全局/生效计数与上限（`已用 x/200 · 全局 y/100 · 生效 z/200`） |
| `voice-glossary-project-terms` | 项目词表编辑区（文本域：一行一个；批量粘贴支持换行/中英文逗号/顿号） |
| `voice-glossary-global-terms` | 全局默认表只读列表（继承展示） |
| `voice-glossary-save` | 保存按钮 |
| `voice-glossary-cancel` | 取消/关闭按钮 |
| `voice-glossary-error` | 加载失败/保存失败/权限提示（错误态可见；不显示词条原文以外的服务端内部细节） |
| `voice-glossary-loading` | 加载中状态 |
| `voice-glossary-overwrite-confirm` | 保存前重拉发现他处已改且提交词不同：覆盖确认区（`voice-glossary-overwrite-cancel` / `voice-glossary-overwrite-confirm-button`） |

行为：
1. 打开：调用 `api.project(projectId)`；加载中禁用编辑/保存；成功后渲染 `project` 到编辑区、`global` 只读列表、`counts/limits`。
2. 编辑：`canManageProject === false` 时编辑区只读、保存禁用，并显示只读提示（`voice.glossary.readonlyProject`）；隐藏/禁用不作为授权，直接调写接口仍由后端 403。
3. 保存：前端仅按换行/逗号/顿号切分文本并 trim 掉空项，组装 `terms: string[]`；保存前先重拉 `api.project(projectId)` 做覆盖确认（若最新 ≠ 基线且提交词 ≠ 最新，则先显示覆盖确认，确认后才提交）；保存成功后刷新快照并关闭弹窗、toast `voice.glossary.saved`；保存失败保留编辑内容并按安全 code 分级显示 `voice-glossary-error`（403 转只读），不丢用户输入；保存中保存与取消按钮都禁用，不可重复提交。
4. 加载失败：非 403 失败显示 `voice.glossary.loadFailed`（重试按钮可选，MVP 可通过关闭重开）；加载返回 403 转只读态（文本域只读、保存禁用、显示 `voice.glossary.readonlyProject`，不显示 loadFailed）；不写任何本地存储。
5. `VoiceGlossaryDialog` 内不写 localStorage/IndexedDB；不请求 STT/WS；不修改当前语音草稿。
6. 取消/关闭：丢弃未保存编辑，不调用保存 API（保存中禁用取消按钮）。

### 1.3 管理员全局词表页

- 新增 `SettingsGlossaryV2`（`packages/app/src/components/settings-v2/glossary.tsx`）并挂到 `settings-v2/dialog-settings-v2.tsx` 的 `TabsV2`：
  - 页签仅 `useAuthSession()?.identity?.isAdmin === true` 时显示（非管理员不显示入口；`GET /global` 仍登录可读、`PUT /global` 后端 403 兜底）；
  - 页签文案 key：`settings.glossary.title`（“专有名词表”）；
  - 页签 `TabsV2.Content value="glossary"`；组件样式复用 `settings-v2-*` 面板/列表/按钮样式；
  - 必需槽位：`settings-glossary`（根）、`settings-glossary-terms`（全局词编辑区）、`settings-glossary-counts`（`x/100`）、`settings-glossary-save`、`settings-glossary-error`、`settings-glossary-loading`；
  - 打开/切到页签时调 `api.global()`；仅管理员可编辑保存（`canManageGlobal`）；保存调用 `api.saveGlobal(terms)`，成功后刷新并 toast；失败保留输入并显示错误；非管理员/403 时只读；
  - 不修改其他设置页；不新建独立页面/路由。
- 旧 `dialog-settings.tsx` 不修改（当前入口动态加载 `settings-v2`；测试需确认活跃路径）。

### 1.4 i18n 键（新增，位置 `packages/app/src/i18n/en.ts` / `zh.ts`）

至少包含（命名可按现有风格微调，但组件不得硬编码中文/英文）：

- `voice.glossary.open`
- `voice.glossary.title`
- `voice.glossary.projectSection`（本项目专有名词）
- `voice.glossary.globalSection`（全局默认表 / 只读继承）
- `voice.glossary.placeholder`（每行一个；支持逗号/顿号分隔批量粘贴）
- `voice.glossary.counts`（计数模板）
- `voice.glossary.save`
- `voice.glossary.saving`
- `voice.glossary.saved`
- `voice.glossary.cancel`
- `voice.glossary.loading`
- `voice.glossary.loadFailed`
- `voice.glossary.saveFailed`
- `voice.glossary.readonlyProject`
- `voice.glossary.projectUnavailable`
- `settings.glossary.title`
- `settings.glossary.placeholder`
- `settings.glossary.save`
- `settings.glossary.saved`
- `settings.glossary.loadFailed`
- `settings.glossary.saveFailed`
- `settings.glossary.readonly`
- `settings.glossary.counts`

（翻译提供中文/英文；其他 locale 按现有字典回退机制处理。032 新增的 35 个 key 只落 `en.ts`/`zh.ts`，其余 locale 运行期合并英文基线回退；`i18n/parity.test.ts` 对 032 新增 key 的缺口作为正式登记的已知例外记录在 `tdd-evidence.md`，不为 60 个 locale 批量补翻译以免扩大与上游的合并冲突面。）

## 2. 前端 API 客户端契约（`packages/app/src/voice/glossary-api.ts`）

```ts
import type { ProofreadFetch } from "./proofread-api" // 复用同形注入类型（不 import 服务端代码）

export interface GlossarySnapshot { /* 与 glossary-http.md §2 同形 */ }
export interface GlobalGlossarySnapshot { /* 同上 */ }

export interface GlossaryApi {
  project(projectId: string): Promise<GlossaryResult<GlossarySnapshot>>
  saveProject(projectId: string, terms: readonly string[]): Promise<GlossaryResult<GlossarySnapshot>>
  global(): Promise<GlossaryResult<GlobalGlossarySnapshot>>
  saveGlobal(terms: readonly string[]): Promise<GlossaryResult<GlobalGlossarySnapshot>>
}

export type GlossaryResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "failed"; readonly status?: number; readonly error?: string; readonly code?: string }
```

- 路径字面量（与后端契约逐字对应，独立写、不 import 内核源码）：
  - `/openhive/voice/glossary`
  - `/openhive/voice/glossary/project`
  - `/openhive/voice/glossary/global`
- 请求：同源 `fetch`、`credentials: "same-origin"`；`PUT` 带 `Content-Type: application/json` 与 `JSON.stringify({ projectId, terms })` / `{ terms }`。
- 超时：默认 15s（可由构造参数注入；`AbortController` + `Promise.race` 兜底不认 signal 的注入替身，模式同 `proofread-api.ts`；结束后清理 timer）。
- 响应解析：非 2xx / JSON 坏 / 形状不符（字段类型/path 校验）→ `{kind:"failed", status?, error?, code?}`，不抛异常；成功形状严格校验 `project/global/effective/counts/limits/canManageProject/canManageGlobal` 或 global 形状。
- 不写 localStorage/IndexedDB；不向其它域发请求；不自动重试。
- 错误信息只取服务端 `error`/`code`（服务端保证不含词条原文）；UI 显示翻译后的通用文案，可按 code 展示服务端安全文案。

## 3. 可访问性/交互约束

- 弹窗打开后焦点落入弹窗（DialogV2 既有 `autofocus` 机制；文本域/首按钮可使用 `autofocus`）；关闭后焦点交还触发按钮（DialogV2/useDialog 既有行为；复用，不自造）。
- 按钮为原生 `<button type="button">`；保存中禁用重复提交；错误槽位使用 `role="alert"` 或既有 toast（测试按 data-slot 断言）。
- 复用既有 design token/Tailwind 语义类（`v2-*` / `settings-v2-*`），不新增 hex 色值/硬编码字体；不改变现有语音面板在窄宽度下的单行滚动布局（新增按钮随操作栏横向滚动）。
- 不新增移动端布局/暗色主题重设计。

## 4. 验收断言（UI 层）

- 语音面板出现 `document-voice-glossary-open`；点击打开 `voice-glossary-dialog` 并加载项目/全局/计数；
- owner 可编辑保存；member/非 owner 只读且保存禁用；无 projectId 显示错误提示且不崩溃；
- 批量粘贴（换行/逗号/顿号）切分后提交数组；保存失败保留输入并显示 `voice-glossary-error`；保存成功刷新/关闭并 toast；
- 弹窗不触发 localStorage/IndexedDB 写入；不改变录音状态；
- 设置对话框仅管理员看见 `glossary` 页签；管理员可读取/保存全局词；非管理员直接调接口 403 且页面只读/不可写；
- 既有 `voice-panel`、`voice-draft-controller`、`richtext`、`settings-v2` 测试全绿。
