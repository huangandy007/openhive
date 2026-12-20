# Contract: 四个内置工具

**Feature**: `027-personal-memory` | **Entities**: [../data-model.md](../data-model.md) | **FR**: 030–034、012–018、047

平台在 `packages/opencode/src/tool/personal-memory.ts` 用 `Tool.define` 定义并在 `tool/registry.ts` 注册四个内置工具。它们对模型可见、对登录用户默认可用（`user.tools` 未显式禁用且未被权限规则禁用）。**身份与目录只取 `User.Service` + `InstanceRef.directory` + `workspaceRoot(env)`，绝不接受模型传入的 userId / 路径，也绝不读 `session.metadata` 当身份。** 无 `User.Service`（CLI / 未登录）时返回 `{ ok:false, code:"unauthenticated" }` 且不写任何文件。

通用返回约定：`execute` 返回文本（给模型看的是紧凑 JSON 或固定短语），结构化字段稳定以便断言；不得在工具返回中包含 `source.ref`、来源项目名 / 会话内容、`rules/` 条目、`_inbox/`、`_archive/`、`_index.json` / `_conflicts.json` / `_promotions.json`、审计记录、工作足迹明细。

---

## C-TOOL-0 公共：作用域兼容与预算

- **作用域兼容**（注入/检索/摘要共用同一判定函数）：条目 `scope` 为 `global`，或 `scenario:<t>` 且 `t ∈ scenarioTagsOf(当前项目)`，或 `project:<id>` 且 `id == 当前项目 id`；无当前项目（非项目目录）只兼容 `global`。当前项目 id 取实例目录 `{root}/{ownerId}/{projectId}` 的最后一段（目录必须恰好在沙箱根下两层且 `projectId` 为安全路径段），无法解析则视为无项目。`scenarioTagsOf(projectId)` 读 `auth.project_meta.type`（`private`/`shared`，不可变），查不到返回空集；结果按 `projectId` 做进程内缓存。
- **单会话检索预算（FR-034）**：`memory_search + memory_get + work_footprint_summary` 三者**实际返回给模型的字符数**累计 ≤ `OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET`（默认 6000）。计数键为 `sessionID`，存 `session.metadata["oh_personal_memory"].searchBudgetChars`（+ 进程内镜像，见 data-model §6），**不写入会话消息**。
  - 调用前：若 `remaining = budget - used <= 0` ⇒ 立即返回：
    ```json
    { "ok": false, "code": "budget_exhausted", "message": "本次会话的查询额度已用完。可到「我的记忆」页查看，或新开一个会话再查。" }
    ```
    不返回任何条目正文，不增加计数。
  - 调用后：候选返回长度 > `remaining` 时截断，**截断后的返回正文连同尾部预算说明的总字符数 ≤ `remaining`**（预算说明本身也计入预算，保证累计严格 ≤ 上限）；若 `remaining` 连一条完整摘要加预算说明都放不下，则直接返回 `budget_exhausted`（不返回正文）；发生截断时本调用后 `used = budget`，之后调用返回 `budget_exhausted`。
- 所有「未找到」统一返回 `{ "ok": false, "code": "not_found", "message": "未找到相关内容" }`，不区分「不存在」与「不可见」（防探测，FR-031）。

---

## C-TOOL-1 `memory_search(query, kind?, scope?)`（FR-030）

**入参 schema**

| 参数 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `query` | string | 是 | 去空白后 1–200 字；空 ⇒ `bad_request` |
| `kind` | enum（仅资料 4 类：`experience / procedure / knowledge / method`） | 否 | 其他值忽略或 `bad_request`（实现取 `bad_request`） |
| `scope` | string | 否 | 合法 scope 字符串（`global` / `scenario:<标签>` / `project:<id>`）；作为**进一步过滤**，只在已兼容的 active 资料条目里匹配精确 scope |

**数据来源**：仅 `memory/{experiences,procedures,knowledge,methods}` 下 `status=active` 且作用域兼容的资料条目；**不含** `rules/`、`_inbox/`、`_archive/`、`superseded`、`disabled`、元数据文件、`memory/` 之外任何内容。条目按当前 `_index.json` 索引（缺失则即时扫描文件重建）。

**匹配与排序（确定性）**：关键词对标题/正文做不区分大小写的包含匹配（多关键词按空格拆，任一命中即可，按命中数、标题命中优先计分）；得分降序 → `updated_at` 降序 → `id` 升序。

**K 与输出上限**：`K` 默认 5，硬上限 10（无 `limit` 参数；若未来加参数也不得超 10）。每条输出字段**只有**：
`id`、`title`、`kind`、`scope`、`summary`（正文摘要 ≤150 字，取开头截断加「…」）、`updated_at`（ISO 8601 UTC）。不输出 `source`、`ref`、`confidence`、`version` 等。

**总长**：单次返回（含外层 JSON 与 `total` / `truncated` 字段）总字符数 ≤ **1000**。超出时从**尾部**整条截断（不截半条 JSON 字段；若单条摘要过长按 150 字上限已限），附 `"total": <命中总数>` 与 `"truncated": true`；叠加 FR-034 会话剩余预算时再按 C-TOOL-0 截断到 `remaining` 以内。

**去重/未变检测**：同会话（`sessionID`）上一次成功的 `memory_search` 若 `query`、`kind`、`scope` 完全相同，且期间 `_index.json.version` 未变（条目无增删改）⇒ 返回固定短语（不计内容正文，仍计字符数）：
```json
{ "ok": true, "unchanged": true, "message": "结果未变，见前次", "ids": ["…"] }
```
版本变化则正常重新返回。

**成功形状**
```json
{
  "ok": true,
  "query": "…",
  "total": 7,
  "returned": 5,
  "truncated": false,
  "items": [
    { "id": "pm_xxx", "title": "…", "kind": "experience", "scope": "global", "summary": "≤150字…", "updated_at": "2026-12-20T10:00:00Z" }
  ]
}
```
空结果：`{ "ok": true, "total": 0, "returned": 0, "items": [] }`（「未找到」也返回 0 条，不泄密）。

**不自动召回**：工具描述写明「仅在用户提到个人习惯/常用口径、或需要的资料不在项目上下文里时按需调用；不要每轮调用、不要一次列举全部」（FR-033）。

---

## C-TOOL-2 `memory_get(id)`（FR-031）

**入参**：`id`（string，必填，`pm_...` 格式校验）。

**行为**：仅允许读取本人 `memory/` 资料类、`status=active`、作用域兼容的条目。`rules/`、`disabled`、`superseded`、`archived`、`_inbox`、其他用户、不存在的 id 一律返回 `not_found`（同一文案，不泄露存在性）。

**输出**：1 条，字段 `{ id, title, kind, scope, body, updated_at }`；**完整输出（含外层 JSON）≤ 2000 字**。正常条目正文上限本身是 2000 字，若 JSON 包装导致超限，则保持字段完整但将 `body` 视为必然 ≤2000 的总预算内截断——**契约**：`total_chars = 序列化后 JSON 的字符数 ≤ 2000`，实现时 `body` 单独按 2000 上限读取，外层固定字段长度在预算中扣除；无法同时满足时以总长 2000 硬上限为准并置 `truncated: true`（不截半字符）。不输出 `source` / `ref` / 审计信息。

**未变检测**：同会话重复读取同一 `id`，且该条目 `updated_at` 未变 ⇒ 返回固定短语：
```json
{ "ok": true, "unchanged": true, "message": "未变化，见前文", "id": "pm_xxx" }
```

**成功形状**：
```json
{ "ok": true, "id": "pm_xxx", "title": "…", "kind": "method", "scope": "global", "body": "…", "updated_at": "…" }
```

---

## C-TOOL-3 `memory_propose(...)`（FR-032、FR-012～018）

**入参 schema**（全部必填除非标注可选；模型缺失必填 ⇒ `bad_request`，不入 `_inbox`）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `action` | `create / corroborate / refine / correct` | — |
| `kind` | 9 类闭集 | — |
| `kind_reason` | string（≤100 字，非空） | 为什么归这类 |
| `scope` | string | `global` / `scenario:<标签>` / `project:<id>`；AI 主动提议默认最窄；无标签项目不得填 `scenario:` |
| `title` | string | 按 `kind` 对应长度上限（与条目校验同口径，超出 `title_too_long` 拒绝） |
| `body` | string | 同上（`body_too_long`） |
| `source` | `{ type: "conversation" \| "project", ref: string }` | `ref` 只允许 id 形字符串，禁止把案情/正文塞进 ref（长度 ≤128） |
| `confidence` | `CONFIRMED / INFERRED` | 用户口述「记住」可 `CONFIRMED`；AI 主动提议为 `INFERRED` |
| `applicable_when` | string（≤100 字，非空） | 说不出 ⇒ 拒绝 |
| `not_applicable_when` | string（≤100 字，非空） | 说不出 ⇒ 拒绝 |
| `target_entry_id` | string \| null | `corroborate / refine / correct` 必填，且必须是本人 active 条目（否则 `not_found` / `bad_request`） |

> 平台写入 `_inbox/<proposalId>.json` 时自动补 `project_id`（取当前会话所在项目，无则 `null`）、`pre_approved`（= `rememberActive`）、`message_id` / `session_id` / `state:"pending"` / `created_at`，模型无需也不能传这些字段。

**执行顺序（平台执行层，工具内完成）**：

1. **会话调用上限（FR-018）**：读 `proposeCalls`。若 `>= OPENHIVE_PERSONAL_MEMORY_PROPOSE_CALL_LIMIT`（默认 3）⇒ 返回
   ```json
   { "ok": false, "code": "session_limit_reached", "message": "本次会话的提议次数已达上限，不再记录这条提议。" }
   ```
   **不接收不保存**（不写 `_inbox/`、不写审计、不增加计数）。否则本次调用**立即计入**：`proposeCalls += 1` 并写回会话元数据（后续被去重拦截/非事实闸拦截同样计数，防止模型反复试错）。注意：第 3 次调用（`proposeCalls_after = 3`）**仍接收**并只进 `_inbox/`，但 **不弹确认卡**（返回 `state:"pending", card:false`）。
2. **fingerprint 去重（FR-018）**：由规范化字段计算 fingerprint；若 `_inbox/` 中已存在同 fingerprint 且 `state ∈ {rejected, confirmed}` 的提议 ⇒ 返回 `{ "ok": true, "deduped": true, "state": "<已有状态>", "message": "已有相同的提议" }`（不新增文件、不弹卡、不写新审计；调用次数已在第 1 步计入）。
3. **非事实前置闸（FR-012）**：
   - 确定性扫描（领域库纯函数）：命中证件号 / 手机号 / 银行卡或账号长数字 / 金额数字 / 当前项目已知专名（当前项目名、会话标题、已知项目列表，本地比对不入库）⇒ `check_result.nonFact = "blocked"`，`deterministicHits` 记录命中的**类型名**（不记录命中的原值）。
   - 模型判定（`PersonalMemoryJudge.classify`；测试用确定性桩）：判断是事实还是方法/偏好。模型判为事实 ⇒ `nonFact = "blocked"`。
   - 若 `nonFact = "blocked"`：**不写入 `_inbox/`**，返回
     ```json
     { "ok": false, "code": "non_fact_blocked", "message": "这条内容涉及具体事实信息，不能存为跨项目记忆。可改写为不含事实的方法或偏好后再试，或在项目知识库中记录。" }
     ```
     （用户显式「记住」场景同样拦截事实；`scope` 为 `project:` 时是否允许仅留项目内由领域库按 `check_result` 决定：契约规定**案件事实、证据、业务数据永不进入个人记忆，任何 scope 都拒绝**。）
   - 三问闸第②③问（平台/项目文档/已有条目未写明；长期有效）由 skill 引导模型在调用前自检；平台在入参必填（`kind_reason` / `applicable_when` / `not_applicable_when`）与判定模型处兜底，不通过不入 `_inbox/`。
4. **入库**：写 `_inbox/<proposalId>.json`（含 `check_result`、`message_id`、`session_id`、`project_id`、`state:"pending"`）；写审计 `personal_memory.propose`。
5. **是否弹卡**：令 `preApproved = session.metadata["oh_personal_memory"].rememberActive === true`（由 `prompt.ts` 按最后一条用户消息是否命中记住短语表写入；后台检查点恒为 `false`），`proposeCalls_after` 为本调用计入后的值（第 1 步已 `+1`）：
   - `card = (proposeCalls_after <= 2) && (preApproved || (cardsShown < OPENHIVE_PERSONAL_MEMORY_CARDS_PER_SESSION && rejectStreak < 2))`
   - 仅当 `card === true && !preApproved` 时 `cardsShown += 1`（用户主动「记住」的确认卡不受 2 张卡上限与连续拒绝静默约束，也不计入 `cardsShown`、不累加 `rejectStreak`）。
   - 同一公式写进领域库单一函数，工具与 HTTP 确认路径共用（`#002-06`）。
6. **返回（FR-032）**：只返回 `proposal_id / state`（以及是否弹卡），**绝不回显标题 / 正文**：
   ```json
   { "ok": true, "proposal_id": "pr_xxx", "state": "pending", "card": true }
   ```
   连续 2 次「不要」后本会话：`card` 恒为 `false`（仍可入 `_inbox/`，但只 `state:"pending"`，不弹新卡；下一会话重置 `rejectStreak`）。

**确认卡/改一改/只留本项目/不要** 是平台 UI 动作，不走工具；它们调用 HTTP API（见 `http-api.md`），分别执行四动作与状态迁移、写审计；`reject` 仅对 AI 主动提议（提议记录 `pre_approved=false`，即落盘时 `rememberActive` 为假）累加 `rejectStreak`，用户主动「记住」卡点「不要」不累加。

---

## C-TOOL-4 `work_footprint_summary`（FR-047，MVP 新增）

**入参**：无（或空对象）。

**行为**：
- 先看账号偏好 `personalMemory.workFootprint`；为 `off` ⇒ 返回 `{ "ok": false, "code": "disabled", "message": "工作足迹已关闭" }`（不增加预算计数，不返回任何汇总）。
- 为 `on` ⇒ 派生近 12 个月聚合摘要（data-model §9），**只返回聚合文字，不返回项目明细**，输出（含外层 JSON）**≤ 300 字**，例如：
  ```json
  { "ok": true, "summary": "近12个月：4个项目、37次会话、12份产出文档（多为说明类与表格类）。" }
  ```
- 不返回案件名 / 项目名 / 人名 / 金额 / 文件路径。
- **计入 FR-034 单会话预算**（实际返回字符数累加；先检查 `budget_exhausted`，达上限返回 `budget_exhausted`）。
- 不落条目、不进索引、不进注入。

---

## C-TOOL-5 工具可见性与描述约束

- 四个工具在会话中的可见性走现有 `resolveTools` / `Permission.disabled` 机制；个人记忆是本人自助能力，**不新增 RBAC 资源类型**，不需授权行即可默认可见（与 `skill` 等受管资源不同）。
- 工具描述 MUST 含：用途一句话、**按需调用**提示（尤其 `memory_search` / `memory_get`，FR-033）、**不用于保存案件事实**提示（`memory_propose`）、`work_footprint_summary` 只返回聚合。
- 所有工具执行失败不得抛出未捕获异常导致会话崩溃（Effect 捕获后返回结构化 `{ ok:false, code, message }`）；不得记录正文到日志（只记 id / 长度 / 错误码）。
