# Contract: 内核语音结构 API（段落 / 对话整理 / 审讯笔录）

**Feature**: `031-voice-speaker-segmentation`

## 1. 模块与复用

- 新内核模块：`packages/opencode/src/server/openhive/voice-structure.ts`，导出 `OpenhiveVoiceStructure`，在 `packages/opencode/src/server/routes/instance/httpapi/server.ts` 与 `OpenhiveVoiceProofread.routes` 并列注册。
- 复用 `packages/opencode/src/server/openhive/voice-proofread.ts` 已导出的 `建模型调用`、`整理专名词表`、`词表环境变量`（以及 provider/model 解析、deepseek thinking disabled、abort timeout、`x-opencode-directory` 实例上下文等既有模式）；不重写模型调用/词表逻辑。
- 新增路由均沿用既有 `POST` JSON + 身份校验 + fail-open 风格；不修改 `/openhive/voice/proofread` 既有契约。

## 2. `POST /openhive/voice/paragraph`

### 请求

```json
{
  "text": "校对后的单人口述全文",
  "providerID": "deepseek",
  "modelID": "deepseek-flash",
  "glossary": ["可选专名词表"]
}
```

- `text`：必填非空字符串；空/仅空白直接返回 unchanged；沿用校对长度上限约束（与 proofread 一致的单次文本限制；前端单人口述已按现有长文本校对后传入）。
- `providerID` / `modelID`：非空字符串；缺失 400；无凭证 401；模型不可用/失败按 fail-open 返回 failed。

### 响应

```json
{ "status": "formatted" | "unchanged" | "failed", "text": "…" }
```

- 200 总是返回：模型失败/超时/解析失败/校验失败 → `{"status":"failed","text":原文}`；
- 模型输出合法且仅插入段落分隔符 → `formatted` + 新文本；无插入 → `unchanged` + 原文；
- 提示词要求模型只输出 JSON `{"text":"..."}`（带段落换行）；后端解析后**严格校验只插入 `\n`**：按双指针扫描结果，允许跳过结果中额外的 `\n`，其他字符必须逐字匹配原文；任何删除/改写/增删非换行字符 → 拒绝为 `failed`（保留原文）。
- 不返回草稿/落盘；不改变既有校对状态。

## 3. `POST /openhive/voice/record`

### 请求

```json
{
  "mode": "dialogue",
  "speakers": [
    { "id": "s1", "label": "侦查员甲", "role": "investigator", "roleLabel": "侦查员甲" },
    { "id": "s2", "label": "犯罪嫌疑人", "role": "suspect", "roleLabel": "犯罪嫌疑人" }
  ],
  "turns": [
    { "id": "t1", "speakerId": "s1", "startMs": 0, "endMs": 3500, "text": "……" }
  ],
  "providerID": "deepseek",
  "modelID": "deepseek-flash",
  "glossary": ["可选专名词表"]
}
```

- `mode`：`"dialogue"` 或 `"interrogation"`；其他 400。
- `speakers`：非空，`id` 唯一；`role` 为 `"investigator" | "suspect" | "other"`（仅审讯问答角色校验用，对话可省略/匿名）；`label`/`roleLabel` 为展示名；审讯模式下游角色应已由用户手动映射（前端保证仅映射完成后调用；后端对 qa 块做角色满足校验）。
- `turns`：非空，`id` 唯一，`speakerId` 必须存在于 speakers；`startMs/endMs` 有限且 `endMs >= startMs`；`text` 非空（可包含 `〔?原词〕`）；长度上限与 token/预算控制由实现常量定义并测试（超限 400 或 failed，不静默截断事实）。
- 请求可附 `glossary`；与 `OPENHIVE_VOICE_GLOSSARY` 环境词表合并去重（复用 `整理专名词表`），只用于提示与事实校验，不改写原文。
- 空/缺字段 → 400；无凭证 401。

### 响应

```json
{
  "status": "ok" | "partial" | "failed",
  "blocks": [
    {
      "kind": "qa",
      "sourceTurnIds": ["t1", "t2"],
      "question": "……",
      "answer": "……",
      "confirmations": ["侦查员复述后，嫌疑人确认……"]
    },
    { "kind": "note", "sourceTurnIds": ["t9"], "text": "……" },
    { "kind": "fallback", "sourceTurnIds": ["t3", "t4"], "reasons": ["关键事实未保留"] }
  ]
}
```

- **块类型**：
  - `qa`：仅 `interrogation`；`question`/`answer` 非空；`confirmations` 可选（保留复述确认事实）；`sourceTurnIds` 非空且引用本会话 turns，至少覆盖问答双方角色（由角色映射后来源判断）；
  - `dialogue`：仅 `dialogue`；`text` 非空，不强制问答结构；
  - `note`：备注/说明块；`text` 非空；
  - `fallback`：后端校验拒收的模型块，保留原 `sourceTurnIds` + 中文原因（前端用原始 turns 展示并提示）。
- **`status`**：
  - `ok`：模型成功、全部块合法；
  - `partial`：至少一个块合法、其他被拒为 `fallback`；
  - `failed`：模型不可用/调用失败/超时/输出非 JSON/无合法块；`blocks` 可为空（前端保留原始转写并提示）。
- 后端不返回模型的原始未校验块；不自动无限重试；不改既有 `/proofread` 接口。

### 后端校验（必须在返回前执行）

1. JSON 解析与块 schema 检查（复用/扩展与 `voice-proofread.ts` 同风格的安全解析）。
2. `sourceTurnIds` 必须均存在、去重；空块拒绝。
3. 受保护事实校验（对每块引用的来源 turn 文本）：
   - 数字/日期/金额/账号/电话/证件号/编号/数量 token（规范化后）必须保留，且不得引入来源不存在的数值 token；中文时刻（如「下午三点」「上午十时十分」，含时段前缀，`点钟`/`时` 归一为 `点`）与常见相对日期词（今天/昨天/明天/当天/次日/今晚/明早等）单独抽取并双向比对；阿拉伯时刻（如「下午3点」）仍由数字 token 保护；无时段前缀且无分钟后缀的单字「一点/一时」不抽，避免误伤「一点也不」「有一点」；
   - 存在量词：`有 + 一个`（如「现场有一个人」↔「现场有人」）不抽为受保护数值 token；「只有/共有/各有/均有/都有 + 一个」及「两个/三个/五万/十万」等计数仍受保护；
   - 专名词表词项（请求 glossary + `OPENHIVE_VOICE_GLOSSARY` 环境词表）如来源出现必须保留；块中出现来源没有的词表词项拒绝；**任意人名/地名/单位名仅当列入词表时受确定性保护**（离线不做自由文本 NER/新事实语义推断，由提示词与人工抽查兜底）；
   - `〔?原词〕` 标记不得静默删除；
   - 否定/确定性表达：固定短语表 + 裸 `没/没有/未/未曾` + 常见动作动词（基础形与 `过` 屈折形，长词优先；`没有↔没`、`未曾↔未` 归一）不得被删改反转；A-not-A 问句（是不是/有没有）、「未来」及「没关系/没办法/没问题/未成年」等固定短语不误判；
   - 拒绝该模型块 → 生成 `fallback` 块（原 `sourceTurnIds` + reasons），不丢来源。
4. 角色检查（仅 interrogation）：`qa` 块来源应包含侦查员角色与嫌疑人角色（按 speakers.role 映射判断）；未映射/角色不足 → 拒绝/fallback；`dialogue` 不做问答角色硬校验。
5. 提示词要求：
   - 公共：不改数字/专名/否定/存疑；不新增未说事实；不删关键事实；保留来源引用；只输出 JSON；
   - `dialogue`：合并重复确认/口语重复/口癖，保留说话人与关键事实，不强制问答；
   - `interrogation`：按角色生成问答；侦查员复述/确认归并但保留「已复述确认」；不把沉默变成回答；不下结论；来源引用。
6. 模型调用复用 `建模型调用` 的 provider 解析、超时/abort/重试上限；模型输出不合法时按 fail-open 处理。

## 4. 前端客户端契约

新增 `packages/app/src/voice/structure-api.ts`（复用 `proofread-api.ts` 的 timeout/fetch/失败两态风格）：

```ts
export interface ParagraphRequest { text: string; providerID: string; modelID: string; glossary?: readonly string[] }
export type ParagraphOutcome =
  | { kind: "ok"; status: "formatted" | "unchanged"; text: string }
  | { kind: "failed" }

export interface RecordRequest {
  mode: "dialogue" | "interrogation"
  speakers: readonly { id: string; label: string; role?: string }[]
  turns: readonly { id: string; speakerId: string; startMs: number; endMs: number; text: string }[]
  providerID: string
  modelID: string
  glossary?: readonly string[]
}
export type RecordOutcome =
  | { kind: "ok"; status: "ok" | "partial" | "failed"; blocks: readonly VoiceRecordBlock[] }
  | { kind: "failed" }

export interface StructureApi {
  paragraph(input: ParagraphRequest): Promise<ParagraphOutcome>
  record(input: RecordRequest): Promise<RecordOutcome>
}
export function createStructureApi(send?: ProofreadFetch, timeoutMs?: number): StructureApi
```

- 客户端响应形状不合法（非 200/JSON 坏/字段缺失）一律 `failed`，调用方保留原文/原始转写并提示；
- 模型来源继续用 `currentVoiceModel()`；不新增独立模型选择器；
- 前端不重复实现事实校验（以后端为准），但只接受合法 `blocks` 并保留 `fallback` 展示。
