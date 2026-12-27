# Data Model: 语音转写说话人分离与分段（031）

**Date**: 2026-12-27 | **Feature**: `031-voice-speaker-segmentation` | **Spec**: [spec.md](./spec.md)

本模型描述**内存态**语音会话数据、边界校验与状态迁移；不引入数据库/磁盘持久化。

## 1. 类型定义（规划契约，落点见 contracts）

```ts
export type VoiceMode = "dictation" | "dialogue" | "interrogation"

export type SpeakerLabelId = string
export type TurnId = string
export type SegmentId = string

export interface VoiceSegmentRecord {
  readonly id: SegmentId
  readonly startMs: number
  readonly endMs: number
  readonly text: string
  /** 仅双人/审讯模式由 STT 启动层返回；192 维 cam++ embedding；不持久化。 */
  readonly embedding?: readonly number[]
}

export interface SpeakerLabel {
  readonly id: SpeakerLabelId
  /** 匿名默认标签：说话人1 / 说话人2 / 说话人3 */
  readonly label: string
  /** 审讯手动映射的语义角色（问答校验用）；未映射/对话为空 */
  readonly role?: "investigator" | "suspect" | "other"
  /** 展示名：侦查员甲 / 侦查员乙 / 犯罪嫌疑人 / 自定义（缺省显示 label） */
  readonly roleLabel?: string
  /** 低置信聚类标记（供 UI 提示） */
  readonly confidence?: "high" | "low"
}

export interface VoiceTurn {
  readonly id: TurnId
  readonly speakerId: SpeakerLabelId
  readonly startMs: number
  readonly endMs: number
  /** ASR/段原始文本 */
  readonly text: string
  /** 校对后文本；失败时回退为 text */
  readonly correctedText?: string
  readonly proofreadStatus?: "idle" | "checking" | "done" | "failed"
  readonly confidence?: "high" | "low"
}

export interface SilenceGap {
  readonly startMs: number
  readonly endMs: number
}

export interface VoiceRecordBlock {
  readonly kind: "qa" | "dialogue" | "note" | "fallback"
  readonly sourceTurnIds: readonly TurnId[]
  /** kind=qa */
  readonly question?: string
  readonly answer?: string
  readonly confirmations?: readonly string[]
  /** kind=dialogue/note */
  readonly text?: string
  /** kind=fallback：拒绝原因（中文短原因/i18n key） */
  readonly reasons?: readonly string[]
}

export interface VoiceParagraphState {
  readonly status: "idle" | "processing" | "done" | "failed" | "skipped"
  readonly message?: string
}

export interface VoiceSessionDraft {
  readonly mode: VoiceMode
  readonly segments: readonly VoiceSegmentRecord[]
  readonly speakers: readonly SpeakerLabel[]
  readonly turns: readonly VoiceTurn[]
  readonly silences: readonly SilenceGap[]
  readonly rawStatus: "idle" | "separating" | "proofreading" | "ready" | "failed"
  readonly rawError?: string
  readonly recordStatus?: "idle" | "processing" | "ready" | "failed" | "unavailable"
  readonly recordError?: string
  readonly record?: readonly VoiceRecordBlock[]
  readonly roleMappingConfirmed?: boolean
}
```

既有 030 `VoiceDraft` 扩展（保持旧形状）：

```ts
export interface VoiceDraft {
  readonly text: string
  readonly proofread: VoiceProofreadState // 既有字段不变
  // 新增可选字段（旧测试/旧单人口述未写入时不出现，深相等保持）
  readonly mode?: VoiceMode
  readonly session?: VoiceSessionDraft
  readonly paragraph?: VoiceParagraphState
}
```

## 2. 实体与关系

| 实体 | 字段/职责 | 关系/约束 |
|---|---|---|
| **VoiceSessionDraft** | 一场录音的完整会话状态（按文档路径存于内存草稿） | 1 个 path → 1 个当前会话；`mode` 决定是否启用 diarization/整理 |
| **VoiceSegmentRecord** | STT 启动层返回的 VAD 段（时间/文本/可选 embedding） | 按 `startMs` 排序；同会话内 `id` 唯一；不持久化；不含音频 |
| **SpeakerLabel** | 匿名说话人簇与手动角色映射 | 对话默认 2 个、审讯默认 3 个（范围 2–4）；匿名标签唯一；角色可自定义；不做实数身份 |
| **VoiceTurn** | 同一说话人连续段合并后的轮次 | 引用 speakerId；`startMs/endMs` 覆盖其段；`text` 来自段文本；校对失败保留 `text` |
| **SilenceGap** | 长时间无语音缺口 | 由相邻 segment/turn 时间差计算；仅记录时间，不生成文本 |
| **VoiceRecordBlock** | 整理层输出块 | 后端返回块 `sourceTurnIds` 必须指向本会话已有 turn（去重）；`qa` 仅审讯、`dialogue/note` 对话/审讯；`fallback` 用于事实/结构校验失败块；**本地手动备注例外**：前端 `addRecordNote` 追加的 `note` 允许 `sourceTurnIds: []`（无来源，不渲染来源槽） |
| **VoiceParagraphState** | 单人口述段落排版状态 | 只在 dictation 模式；成功更新 `text`；失败保留校对文本 |
| **DiarizationSession**（STT 进程内存） | 一场录音的段列表 | 按 `diarizationSession` key；TTL/上限；仅内存；不含 PCM |
| **SpeakerClusterResult** | 聚类纯函数结果 | 输入 segments+preset count；输出 assignments/confidence/cluster count；可确定复现 |

## 3. 模式与模式相关的启用条件

| 模式 | 启用 diarization | 默认说话人数 | 默认视图 | 允许整理层 |
|---|---|---|---|---|
| `dictation` | 否 | N/A | 单文本 + 校对/段落 | 否 |
| `dialogue` | 是（单麦） | 2 | 原始转写（说话人轮次） | 可选对话整理 |
| `interrogation` | 是（单麦） | 3（范围 2–4） | 整理稿（角色映射完成后）；映射前仅原始转写 | 强制问答整理（映射后） |

- 模式只允许 `.md/.txt` 文档编辑态选择；右栏无模式概念。
- 模式与当前草稿：存在未插入草稿时切换模式 → 保持当前草稿模式并提示先插入/清空（FR-003）。
- 多模式开始新录音守卫（FR-003/FR-021）：`dialogue`/`interrogation` 且存在未插入草稿或会话（`session !== undefined` 或草稿文本非空）→ 拒绝开始新录音并提示先插入/清空，不清派生状态/不混旧文本；`dictation` 保持既有重新录音行为。
- 单人口述不传 `diarizationSession`；双人/审讯在每次开始录音生成唯一会话 ID。

## 4. 处理状态迁移

### 4.1 单人口述（dictation）

```text
idle
 ──自然收尾──> existing proofread running (checking)
proofread checking
 ├─ failed / unavailable ──> 保留原文/校对文本；paragraph 不运行；状态失败/未校对
 └─ corrected / skipped ──> paragraph processing
paragraph processing
 ├─ done ──> text := paragraphText（只插换行校验通过）；paragraph.status=done
 ├─ skipped ──> text 不变；paragraph.status=skipped
 └─ failed ──> text 保留校对文本；paragraph.status=failed（提示，不覆盖）
用户编辑 / 清空 / 重录 / 取消 / 生命周期 / 插入
 ──> 推进路径 token；在途 proofread/paragraph 回包作废；按既有 030 归位
```

### 4.2 双人对话（dialogue）

```text
录音中（textbox readOnly）：final 追加实时文本；STT 侧按会话记录段/embedding
自然收尾
 → rawStatus=separating：GET /stt/diarization/sessions/{sessionId}
 ├─ 查询失败/无 segments/embedding 全缺失 → rawStatus=failed 降级：保留原始合成文本，提示未分离（无伪造标签）
 └─ 成功 → 本地聚类(2) → 轮次合并 → silences → 轮次校对（proofreading）→ rawStatus=ready
rawStatus=ready
 → 默认显示原始转写层；speaker label 可改名；合并/拆分重算轮次
 → 用户点「整理对话」→ recordStatus=processing → POST /record(mode=dialogue)
      ├─ ok/partial → recordStatus=ready + blocks
      └─ failed → recordStatus=failed，保留原始层与提示
```

### 4.3 多人审讯（interrogation）

```text
录音中（textbox readOnly）
自然收尾
 → rawStatus=separating：拉取会话 segments
 ├─ 失败/缺失 → 降级原始文本 + 未分离提示
 └─ 成功 → 聚类(默认3/可配2-4) → 匿名 speakers → 轮次合并 → silences
 → 轮次校对 → rawStatus=ready
 → 角色映射（手动）：
     - 未完成：只展示原始转写；recordStatus=unavailable/idle；不调用 /record
     - 完成：roleMappingConfirmed=true → recordStatus=processing → POST /record(mode=interrogation)
          ├─ ok/partial → recordStatus=ready + blocks（含 fallback 块）
          └─ failed → recordStatus=failed；原始层仍可用
```

- 用户改名/角色映射：更新 speakers label/role，原始/整理展示使用最新 speaker 映射；若角色映射改变 Q/A 归属，整理稿重置/提示重新生成（不静默保留错误归属）。
- 用户编辑原始 turn 文本：更新 `correctedText`，引用该 turn 的整理稿标为过期/清空 record，提示可重新整理；不自动覆盖用户编辑。
- 用户编辑整理层块（qa 问/答/确认说明、dialogue/note 文本）或手动添加备注：原地更新/追加 `record`，保留 `kind`/`sourceTurnIds`（手动备注 `sourceTurnIds: []`）、校验必填非空、`recordStatus` 保持 `ready`、不调用 `/record`；作废会话/整理代次防止旧回包覆盖。
- 角色映射校验：全部说话人须有非空 `roleLabel` 与合法 `role`，且至少含一名 `investigator` 与一名 `suspect`（`other` 可额外存在），否则拒绝映射/不调用 `/record`（与后端 Q/A 角色闸门一致）。
- 合并/拆分说话人：重算 turns/silences 与 speaker 引用；整理稿视为过期（需重新整理）或保留并提示；MVP 选择**标记 recordStatus=`idle`（需重新生成）**，避免旧块引用错 speaker。
- 清空/重录/取消/切文档/切预览/分屏隐藏/卸载：取消在途 diarization/校对/整理任务（按任务身份+路径 token），保留/清理规则见 FR-021 与 030 既有规则；不把旧回包写入新状态。

## 5. 校验规则

### 5.1 Diarization / 段

- `startMs >= 0`，`endMs > startMs`（或允许零长度过滤）；`startMs` 按升序；同会话 `id` 唯一。
- 会话全局时间轴由启动层按 WS 连接维护（`SessionTimeline`，以连接首个 chunk `ingest_ts` 为原点；`startMs = max(上一段 endMs, ingest 偏移候选)`、`endMs = startMs + pcmMs`），相邻段不重叠、沉默缺口由 ingest 时间差近似保留；无连接时间轴/无 ingest 时回退本地 `audio_time_ms` 公式。非实时/批量上行会使停顿缺口只是近似。
- `embedding` 若存在：有限数值数组、维度由模型固定（192）；缺失不阻止段保存。
- 会话 ID：调用方生成非空字符串（UUID/随机 ID）；查询仅返回对应会话；创建/读取后 TTL 清理；不存音频。
- 段记录在 STT `final` 事件发出前写入；若有 offline pass 失败，仍用实际发出文本记录该段；embedding 失败允许省略，但段不丢。

### 5.2 聚类/轮次/沉默

- 预设人数：dialogue 固定 2；interrogation 2–4（默认 3）；无效配置回退默认并提示/测试。
- 聚类排序 deterministic（按簇大小、最小 startMs 等固定规则）；缺失 embedding 的段标记 `confidence:"low"`；全缺/聚类失败 → 降级未分离。
- 轮次合并：按时间排序，连续同 speaker 段合并为 turn；跨 speaker 强制拆；`turn.startMs = min(seg.startMs)`，`turn.endMs = max(seg.endMs)`；不丢段。
- 沉默缺口：相邻 turn/seg 间 gap ≥ `SILENCE_GAP_MIN_MS`（实现常量化，初始默认 10_000ms，可调；单测固定并在 quickstart 记常量值）记录；不生成文字。
- 手动合并/拆分的输入必须引用存在的 speaker/turn；结果保持段/轮次全覆盖且无重叠。拆分支持整轮（缺省）、`segmentIds`（目标轮次内真子集）与 `fromMs`（从该时间起的目标轮次内语音段，须产生真子集）；非法引用/空集/全选/越界/选项冲突拒绝且原样返回；受影响轮次 `correctedText` 重置，未受影响保留。

### 5.3 原始层校对

- 按 turn 或同 speaker 组校对；请求文本为目标 turn/组文本，可附前后文；模型不得改 speaker/role/timestamp 结构（结构字段在客户端维护，不发给模型或仅作上下文）。
- 校对失败/超时/返回空：该 turn 保留 `text`，`proofreadStatus=failed`，其他 turn 可正常完成；全部失败时 rawStatus 仍 ready（保留原文）或按失败提示约定。
- 逐轮校对有界并发（FR-022）：同时在途轮次 ≤ `轮次校对并发上限`（3）；乱序回包按轮次索引写回，单轮失败隔离，每完成一轮提交 `proofreading` 进度；令牌过期/取消/清空后停止派发并忽略在途回包，不写入/不重试。
- 文本更新后需保持 sourceTurnIds 引用稳定。

### 5.4 段落排版

- 输入校对文本；结果必须满足：从结果中删除新插入的 `\n` 可逐字符还原输入（只允许插入 `\n`，不得修改/删除原字符，包括原有换行）；其余非法返回 status=failed。
- `paragraph.status=failed` 时必须保留校对文本；不覆盖原文。

### 5.5 整理块与事实校验（后端 `/record`）

- 块 schema：
  - `qa`：仅 interrogation；`question` 与 `answer` 非空字符串；`sourceTurnIds` 非空且均存在；`confirmations` 可选字符串数组；
  - `dialogue`/`note`：非空 `text`；`sourceTurnIds` 非空且均存在；
  - `fallback`：由后端校验失败时生成，`sourceTurnIds` 保留、`reasons` 非空。
- `sourceTurnIds` 去重、按请求 turns 存在；不得引用不存在 turn。
- 受保护事实校验（针对每个模型块的来源 turns 文本）：
  1. 数字/日期/金额/账号/电话/证件号/编号/数量：抽取规范化 token（保留数字序列/小数/年份等），要求均在块组合文本中出现且未被改写；块中新出现来源中不存在的数值 token → 拒绝；
  1a. 时间表达：中文时刻（`下午三点/上午十时十分` 等，保留时段前缀，`点钟/时→点` 归一）与相对日期词（`今天/昨天/明天/当天/次日/今晚/明早` 等）单独抽取并双向比对；无时段前缀的单字「一点/一时」不抽以避免「一点也不」误判；
  1b. 存在量词：`有 + 一个`（如「有一个人」）不抽作数值 token（与「有人」等价）；「只有/共有/各有/均有/都有 + 一个」及 `两个/三个/五万/十万` 等计数仍保护；块中新增其他数量 token 仍拒绝；
  2. 专名词表词项（请求 glossary + 环境词表）：来源 turn 中出现的词项须保留；块中新出现来源没有的词表词项 → 拒绝；**自由文本人名/地名/单位名仅当列入词表时受确定性保护**（离线不做任意 NER/新事实语义推断，提示词+人工抽查兜底）；
  3. `〔?原词〕` 存疑标记：来源含有的标记须保留（不得静默删）；
  4. 否定/确定性短语：固定短语表（没有/不是/未曾/并非/不能/不确定/可能 等）+ 裸 `没/没有/未/未曾` + 常见动作动词（基础形与 `过` 屈折形，长词优先匹配；如「没说」「没拿」「没去过」；`没有↔没`、`未曾↔未` 归一）；要求块保留对应表达（或规则明确的等价形式）；A-not-A 问句、「未来」与「没关系/没办法/没问题/未成年」等固定短语不误判；失败则拒绝；
  5. 空白/标点归一仅用于比较，不得改变数字/专名/时间/否定语义。
- 模型输出无法解析/非对象/无 blocks/整批失败 → response `status:"failed"`（fail-open，原文不丢）；部分块校验失败 → 这些块转为 `fallback` 块并保留来源 ids/reasons，`status:"partial"`。
- `status:"failed"` 但 `blocks` 非空（全部块被拒为 fallback）→ 前端保留 `record` 块并置 `recordStatus:"failed"`/`recordError` 供审阅，原始层保留；整理稿不可插入/编辑；`blocks` 为空时按原行为清空 `record`。
- 对话模式不执行问答角色校验，但保留事实与来源校验；不强制问答结构。
- 审讯 Q/A 角色校验：`qa` 块来源应包含问答双方（按请求 role 判断，若角色缺失/匿名不生成 Q/A 块——由前端在映射完成后调用保证）。

## 6. 内存与清理

- 所有前端草稿与会话数据存于模块级内存；`清空语音草稿(path)`/`清空全部语音草稿()` 清除 text/proofread/session/paragraph；换项目/工作区卸载沿用现有清理调用。
- STT 会话表仅存 `{id,startMs,endMs,text,embedding?}`；按会话 ID 访问；TTL（默认 30 分钟，可测常量）/最大会话数（默认 64）/单会话最大段数（默认 20,000）；超限淘汰最旧会话/段并记录元日志（不含文本）。
- 不持久化音频、embedding、turn/record、角色映射、词表偏好；不写 localStorage/IndexedDB/项目文件；外部网络调用仅既有内网 LLM 校对/结构接口（不发送音频）。
- 会话 ID 与路径绑定仅在当前页面生命周期；刷新/换项目后不保留。

## 7. 与 FR 的对应

- FR-001/002/003/004/005/006/007/008 → 模式启用、单人口述 store/controller/paragraph 状态；
- FR-009～012 → dialogue 段/轮次/说话人/原始层/可选整理/失败；
- FR-013～020 → interrogation 聚类/手动映射/原始/整理/确认/沉默/事实校验/来源/插入；
- FR-021～030 → 状态迁移/长时内存清理/只读/降级/隐私/模板/词表/回归与兼容。
