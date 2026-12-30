# Contract: 文档语音三模式 UI / Store / Controller

**Feature**: `031-voice-speaker-segmentation`

## 1. 适用范围与不变项

- 仅 `.md` / `.txt` 文档编辑态、语音可用时，在现有 `DocumentVoice` 中扩展三模式；
- 右栏 `SessionPanel` / `ai-session` 保持 025 单人口述：不加模式选择、不传 `diarizationSession`、不显示说话人/整理界面；
- 复用现有共享模块：`voice/controller.ts`、`voice/support.ts`、`voice/capture-coordinator.ts`、`voice/model-source.ts`、`voice/proofread-api.ts`、`voice/voice-preview-strip.tsx`、`voice/voice-proofread-strip.tsx`、`richtext/voice-proofread-chunks.ts`、`voice-insert-target.ts`、`voice-panel-prefs.ts`。

## 2. DocumentVoice 结构与槽位

保留 030 既有槽位与行为（默认单人口述）：

- `document-voice-entry`、`document-voice-panel`、`document-voice-text`、`document-voice-actions`、`document-voice-mic`、`document-voice-clear`、`document-voice-insert`、`voice-preview-strip`、`voice-proofread-strip`、`voice-capture-busy`。

新增语义槽位（实现可补充 details，但必须稳定可测）：

- `document-voice-mode-select`（或一组 `data-mode` 按钮）：仅在 `DocumentVoice` 收起态入口区与展开面板出现（收起态即可先选模式，再点入口按所选模式开始录音），选项值与文案：`dictation`「单人口述」、`dialogue`「双人对话」、`interrogation`「多人审讯」；默认 `dictation`。
  - 选中态使用深色实底 + 高对比前景（`bg-v2-background-bg-contrast` / `text-v2-text-text-contrast`，悬停保持深色实底，不回退为透明叠层），与未选中态形成鲜明对比且不使用纯黑背景；按钮为圆角矩形（`rounded-lg`）。
  - 右栏不得出现该槽位/该组按钮。
- 编辑区滚动（2026-12-30）：`.md` / `.txt` 文档编辑态容器为垂直滚动区（`overflow-y-auto`）；展开的 `document-voice-panel` 在滚动容器内保持自身高度（`shrink-0`），正文框 `min-h-[240px]`。语音处理区（含原始/整理层、角色映射、说话人修正）与文档正文均可通过同一垂直滚动条访问，不再把正文框压扁或裁出视口。
- `document-voice-session-status`：停止后的阶段/进度（分离说话人 / 校对 / 整理）；复用既有状态条样式与无障碍属性；单人口述原有校对条保留。
- `document-voice-recording-hint`（031 评审 I6）：多模式存在未插入草稿/会话时点话筒或程序化开始新录音被拒后的提示（`voice.document.newRecordingBlocked`）；草稿插入/清空或成功开始录音后消失。
- `document-voice-raw-view`：原始转写层（说话人轮次、时间、角色/标签、可编辑文本、沉默缺口、低置信提示、来源高亮）；列表容器为带最大高度（`max-h-[40vh]`）的垂直滚动区（`overflow-y-auto`），长对话可上下滚动浏览。
  - 2026-12-29（混合分离接入）：`/stt/diarization/sessions` 返回 `speakerDiarization` 且覆盖返回的全部段时，控制器直接采用后端分配（跳过前端 `聚类说话人`；低置信说话人/轮次沿用后端 confidence）；字段缺省/不完整时回退既有前端聚类。
  - 2026-12-28：低能量/过短/疑似混合段不参与聚类核心，按时间最近归簇并标低置信；单段或混合轮次可在 `voice-speaker-split-point` 选择段边界或段内标点切分点（value `text:<charOffset>`），提交时分别传 `fromMs` 或 `textOffset`。
  - 2026-12-29：文本为空/仅标点/仅语气词（且存在其它有文本候选）的段不参与聚类核心；校对后整轮仅剩语气词的轮次允许 `correctedText=""` 且 `proofreadStatus=done`，原始层插入跳过空轮。
  - 2026-12-29（pyannote 借鉴）：聚类前会话均值中心化；400–800ms 短句可入聚类核心但低置信（<400ms 不入核心仍按中心化余弦归属）；有有效 embedding 的非核心段按质心相似度归属，不再按时间最近。
- `document-voice-record-view`：整理层（对话纪要/审讯问答块/fallback 块）；与原始层同样为带最大高度（`max-h-[40vh]`）的垂直滚动区（`overflow-y-auto`）。`recordStatus="failed"` 但后端仍返回合法 `fallback` 块（全部块被拒）时保留块与拒绝原因：默认视图仍可停在原始层并显示失败提示，用户可切到整理层查看每个 fallback 块的 `reasons` 与来源；`document-voice-insert-record` 仍禁用、无编辑/备注入口。
- `document-voice-role-mapping`：审讯手动角色映射区域（说话人1/2/3 → 角色输入/选择；未确认前不能生成问答整理）。
  - 自定义角色（`choice=custom`）额外显示 `voice-role-mapping-custom-role`（语义角色：`investigator`「侦查员」/`suspect`「犯罪嫌疑人」/`other`「其他」；不按文本推断，未显式选择前不可提交）。
  - `document-voice-role-mapping-needs-roles`：已填满全部说话人但缺少侦查员或犯罪嫌疑人时显示，确认按钮同时禁用（控制器 `applyRoleMapping` 同样拒绝）。
- `document-voice-speaker-actions`：说话人改名、合并/拆分操作入口。
  - `voice-speaker-split-point` 候选：多段轮次的第二段及之后语音段起点（value 为时间，提交传 `fromMs`），以及轮次原文中「。！？；，、!?;,」后的段内字符偏移（value `text:<offset>`，提交传 `textOffset`）；`""`=整轮拆分。单段轮次无标点时仍不显示拆分点。
- `document-voice-insert-raw` / `document-voice-insert-record`（或等价选择）：审讯/对话两个插入出口；单人口述保持原 `document-voice-insert`。
- 整理层编辑（`recordStatus=ready`）：`voice-record-edit`（`data-block-index`）→ `voice-record-edit-question` / `voice-record-edit-answer` / `voice-record-edit-confirmations`（qa）或 `voice-record-edit-text`（dialogue/note）→ `voice-record-edit-save` / `voice-record-edit-cancel` / `voice-record-edit-error`；`fallback` 块只读保留 `reasons`。
- 整理层手动备注（`recordStatus=ready`）：`document-voice-add-note` 展开 `voice-record-note-input` + `voice-record-note-save` / `voice-record-note-cancel` / `voice-record-note-error`；生成 `note` 块 `sourceTurnIds: []`，无来源时不渲染 `voice-record-sources`。

### 2.1 模式选择规则

- 默认 `dictation`；切换模式只影响下一次录音/停止后的流程；
- 若当前存在未插入草稿：显示提示并保持当前草稿模式；不允许静默切换/覆盖（FR-003）；用户可先插入/清空；
- 多模式（`dialogue`/`interrogation`）存在未插入草稿或会话（`session !== undefined` 或草稿文本非空）时，开始新录音（`toggleRecording` / 话筒 / 入口）一律拒绝并提示先插入或清空，不清会话派生状态、不混入旧文本；单人口述保持 030 既有重新录音行为（031 评审 I6）；
- 录音中模式选择禁用或提示先停止；
- 模式选择不可用/隐藏：右栏、预览态、非 `.md/.txt`、语音能力不可用/身份未开放。

### 2.2 录音中文本框

- `dictation`：现有可编辑行为不变（`onInput`/IME/选区/滚动等）；
- `dialogue` / `interrogation`：`data-slot="document-voice-text"` 为只读展示（`readOnly`），不可人工输入；不承诺/不保留录音中编辑；停止后由原始层/整理层编辑；
- 界面明确只读状态（无光标编辑交互；文案/属性可测）。

## 3. Store / Controller 契约

### 3.1 `voice-draft-store.ts` 扩展（保持旧契约）

保留现有函数与 `VoiceDraft` 必填字段 `{text, proofread}`（旧测试深相等不变）；新增可选字段/函数：

```ts
export type VoiceMode = "dictation" | "dialogue" | "interrogation"

export function 取语音模式(path: string): VoiceMode            // 无记录默认 dictation
export function 设语音模式(path: string, mode: VoiceMode): void
export function 取语音会话(path: string): VoiceSessionDraft | undefined
export function 设语音会话(path: string, session: VoiceSessionDraft | undefined): void
export function 取语音段落状态(path: string): VoiceParagraphState | undefined
export function 设语音段落状态(path: string, state: VoiceParagraphState | undefined): void
```

- `清空语音草稿(path)` / `清空全部语音草稿()` 同时清 mode/session/paragraph；
- 所有数据仅内存；不写 localStorage/IndexedDB/项目文件；
- 按路径代次 `proofreadToken` 继续用于作废过期回包（会话任务可增加独立 token/任务身份，但不得回写过期结果）。

### 3.2 `voice-draft-controller.ts` 扩展

新增可选依赖（不传时行为与 030 完全一致）：

```ts
export interface 文档语音控制器依赖 {
  // 既有字段全部保留
  mode?: VoiceMode
  sessionId?: () => string | undefined        // 仅 dialogue/interrogation 传给底层 VoiceController
  diarizationApi?: DiarizationApi             // 取会话 segments
  structureApi?: StructureApi                 // 段落 + 整理
  cluster?: (segments, presetSpeakers) => SpeakerClusterResult
  onSessionChange?: (session: VoiceSessionDraft | undefined) => void // 可选
  glossary?: readonly string[]                 // 031 I1 后续 / FR-028：显式专名词表（人名/地名/单位名等）
}
```

- **`glossary`（FR-028）**：`文档语音控制器依赖.glossary` / `DocumentVoiceProps.glossary` / `RichtextVoiceOptions.glossary` 为显式专名词表配置入口；非空时透传 `proofreadApi.proofread`、`structureApi.paragraph`、`structureApi.record` 请求的 `glossary`（与内核环境词表 `OPENHIVE_VOICE_GLOSSARY` 合并去重由后端完成）；缺省/空数组不发送 `glossary` 键。这是任意专名的显式确定性保护路径。

控制器新增行为：

- **单人口述**：不改既有 `toggleRecording`/`onFinal`/校对/插入流程；校对结束后（corrected/skipped 且未被取消）调用 `structureApi.paragraph`，成功则更新 text/paragraph 状态，失败/校验失败保留校对文本并标记 failed；用户编辑/清空/重录/取消/切换/卸载/插入沿用既有 token 作废段落回包。
- **开始新录音守卫（FR-003/FR-021，031 评审 I6）**：`toggleRecording(): { ok: boolean; reason?: "draft_pending" }`；多模式且 `存在未插入草稿`（`session !== undefined` 或草稿文本非空）时返回 `{ ok:false, reason:"draft_pending" }`，不取采集权、不启动底层录音、不清会话派生状态/旧文本、不作废在途任务；插入/清空（或切回单人口述）后才可重新开始。程序化调用与面板点击同走该守卫。
- **逐轮校对并发（FR-022，031 评审 I7）**：原始层轮次校对有界并发，常量 `轮次校对并发上限 = 3`；单轮失败隔离、按轮次索引写回乱序回包、每完成一轮提交一次 `proofreading` 进度；令牌过期/取消/清空后停止派发新轮并忽略在途回包，不写入/不重试。长轮次内部再按 `分段并发上限`(3) 拆段，最坏同时在途请求 ≤ 3×3 = 9。
- **整理失败保留 fallback 块（FR-012/FR-019，031 评审 I3）**：`/record` 返回 `kind:"ok"`、`status:"failed"` 且 `blocks` 非空（全部块被拒的 fallback 块）时，控制器保留 `record` 块并置 `recordStatus:"failed"`/`recordError`，原始层不动；`status:"failed"` 且无块时按原行为清空 `record`。视图允许切到整理层查看 fallback 原因/来源，但整理稿插入保持禁用、不可编辑/加备注。
- **双人/审讯**：
  - 录音中 `onFinal` 保持实时文本展示；不自动触发校对；
  - 自然收尾（`finalizing→idle`，未抑制、未出错）启动会话流水线：
    1. 取当前会话 `sessionId`；调用 `diarizationApi.session(sessionId)`；失败/缺失 → 降级：保留实时文本为原始文本、设置失败状态并提示，不伪造说话人；
    2. 成功 → 调用聚类纯函数（dialogue=2；interrogation=3/2–4）→ 合并轮次/沉默；
    3. 原始层轮次校对（复用 `ProofreadApi` + `voice-proofread-chunks`；每轮/组校对，保护结构化字段；单轮失败保留该轮原文）；完成后 `rawStatus=ready`、生成 speakers/turns/silences；
    4. `dialogue`：完成即 ready，默认原始层；整理由显式 `整理对话` 触发 `structureApi.record({mode:"dialogue",...})`；
    5. `interrogation`：完成即原始层 ready；**未完成手动角色映射不调用 `/record`、不生成问答整理**；角色映射完成动作由 UI 调用控制器 `applyRoleMapping(...)` 后触发 `structureApi.record({mode:"interrogation",...})`；模型失败/部分校验失败按返回状态展示（fallback 块）；
  - 说话人改名/合并/拆分、原始 turn 编辑：更新 session；整理稿按规则标记过期/失效（参见 data-model §4.3）；清空/重录/取消/切换/卸载作废在途 diarization/校对/整理任务；
  - 角色映射校验（FR-014）：所有说话人均须有非空 `roleLabel` 与合法 `role`，且至少一名 `investigator` + 一名 `suspect`（`other` 允许额外存在）；不满足时 `applyRoleMapping` 拒绝且不调用 `/record`；
  - 整理层手工编辑/备注（FR-023/FR-018）：`editRecordBlock(index, update)` 更新 qa 问/答/确认说明或 dialogue/note 文本（保留 `kind`/`sourceTurnIds`、必填非空、fallback 拒绝），`addRecordNote(text, sourceTurnIds?)` 追加手动 `note` 块（缺省 `sourceTurnIds: []`，传入时须存在并去重）；二者仅 `recordStatus=ready` 可用、不调用后端、`recordStatus` 保持 ready，作废会话/整理代次防旧回包覆盖；原始轮次编辑仍按原规则把整理稿置 `idle`；
  - `canInsert`/`insert`：返回/插入目标由 UI 选择（raw 或 record）；单人口述保持原签名；多模式插入文本按选中的层（raw 按轮次格式/record 按块格式）生成；成功清草稿并收起面板，失败保留并提示；原有保存/冲突/撤销走 `applyInsert`→`RichtextView` `改草稿`。
- 生命周期：路径切换/分屏/隐藏/卸载继续 `cancelForLifecycle()`；会话任务需按任务身份/代次丢弃返回，不得写回新会话或已清空路径。

### 3.3 `voice/controller.ts` 最小扩展

```ts
export interface VoiceControllerDeps {
  // 既有字段不变
  /** 仅多模式录音提供；返回 undefined 时 WS URL 与现状逐字一致 */
  diarizationSessionId?: () => string | undefined
}
```

- `buildWsUrl(sessionId?)` 仅当 `sessionId` 非空时追加 `&diarizationSession=<encodeURIComponent(id)>`；
- 既有测试 URL 断言不受影响（未传该依赖时无新 query）；
- 不改变 `toggle/cancel/dispose/state/elapsedMs/droppedFrames` 语义。

## 4. 存储、降级与隐私 UI 规则

- 未插入前：不写项目文件/localStorage/IndexedDB；无音频落盘/上传；
- 失败文案明确（不伪造）：说话人分离不可用/未分离、低置信提示、校对失败、整理失败/部分退回原文、角色映射未完成；
- 长时录音面板可滚动、不阻塞；阶段进度显式；错误可从状态重置/重试，不自动无限重试；
- 模式切换/清空/重录/切换文档/卸载/刷新行为与 030/025 既有生命周期一致，无残留旧结果。

## 5. 测试可断言锚点

- 模式选择：`data-slot`/`data-mode`、默认值、右栏不出现、未插入草稿切换提示、录音中只读；
- 会话视图：`document-voice-raw-view` / `document-voice-record-view` 内说话人标签/角色/时间/沉默/块/来源定位/fallback 提示；
- 角色映射：未映射只出 raw、不调用 record API（替身计数 0）；映射后调用且 speakers/roles 入参正确；
- Store/controller：结构化数据、状态迁移、过期回包丢弃、插入文本、清理；
- 隐私：Storage 探针/网络路由断言无写入/无音频上传；
- 既有 030/025 `data-slot` 与行为回归全绿。
