# Contract: HTTP API（`/openhive/personal-memory/*`）

**Feature**: `027-personal-memory` | **FR**: 023、036–053 | **Entities**: [../data-model.md](../data-model.md)

实现位置：`packages/opencode/src/server/openhive/personal-memory.ts`（路由注册，仿 `preferences.ts` 的 `HttpRouter.use` + `User.Service` 身份 + `ok/fail/unauthorized` 风格）。所有端点：
- **身份**：每请求从 `User.Service` 取当前登录用户（由 `server/routes/instance/httpapi/middleware/user-identity.ts` 注入）；`Option.isNone` ⇒ `401 { ok:false, code:"unauthenticated", error:"未登录" }`。**不接受客户端传 userId**；目录只由 `personalMemoryDirectory(workspaceRoot(process.env), user.id)` 推出。
- **响应**：成功 `{ "ok": true, ... }`；失败 `{ "ok": false, "code": "<code>", "error": "<中文说明>" }`（`error` 不含内部术语，遵循 FR-044 文案口径）。
- **读失败**：目录存在但读取/解析失败 ⇒ `500 { ok:false, code:"read_failed", error:"读取失败" }`（页面显示「读取失败」，不显示 0 条 / 空清单 / 无提醒）；目录不存在 ⇒ 正常空结果（不是错误）。
- 所有写操作：先校验，再落盘，再写审计；失败不留半条（见 `storage-format.md`）。
- 第二期接口（提升、管理员查看、批量确认、冲突清单页独立页、`review_at` 主动提醒）**不在 MVP 注册**，见文末「预留」。

---

## C-API-1 总览与读取状态

### `GET /openhive/personal-memory/overview`
用于页面顶部统计条、左栏计数与「有 N 条未加载」提示。

响应：
```json
{
  "ok": true,
  "state": "ok",
  "usage": {
    "rules_chars": 1200,
    "rules_count": 12,
    "rules_budget_chars": 1500,
    "rules_budget_count": 30,
    "truncated_count": 2,
    "scope_distribution": { "global": 8, "scenario": 3, "project": 1 }
  },
  "pending_count": 3,
  "deferred_count": 1,
  "conflict_open_count": 1,
  "duplicate_title_count": 2,
  "overdue_review_count": 1,
  "first_remember_explained": false,
  "search_budget": { "limit": 6000 }
}
```
- `usage` 口径统一为**全量 `status=active` 常驻条目（所有作用域）**（与写入期预算校验同口径，见 data-model §5）；`truncated_count` 按当前上下文（可选 `project` 查询参数或默认全局口径）计算未加载条数，即「有 N 条未加载」的 N。
- `first_remember_explained`：**推导字段**（不持久化）——「当前 `_inbox/` 中是否存在 `state=confirmed` 的提议」；无则 `false`（还会有一次首次说明），有则 `true`。
- `overdue_review_count`：`review_at` 已到期且 `status=active` 的条目数（只计数，不自动删停，FR-050）。
- `state`: `"ok"` | `"empty"`（目录不存在或零条目且无需报错）。

### `GET /openhive/personal-memory/alerts`
右栏提醒行三态来源（FR-037）：
```json
{ "ok": true, "state": "ok", "pending_count": 3 }
```
- `state="ok"` 且 `pending_count > 0` ⇒ 前端横带紧凑显示「记忆提议：N」（悬停详情卡显示待确认数量与进入提示）；`pending_count === 0` ⇒ 「记忆提议：0」；读取失败 ⇒ 路由返回 `500 { code:"read_failed" }`，前端横带显示「记忆提议：失败」并在悬停详情卡说明读取失败（不显示 0；页面级读取失败仍显示「读取失败」）。前端 fail-closed：拿不到 `ok:true` 一律按失败处理。
- 仅返回计数，不返回提议内容。

---

## C-API-2 条目（显式维护，FR-023、FR-039、FR-040）

### `GET /openhive/personal-memory/entries`
Query：`group=rules|memory|all`（默认 all）、`kind=<9类>`、`scope=global|scenario:<t>|project:<id>`、`status=active|disabled|superseded|archived`（默认 active；`archived` 时从 `_archive/` 读出）、`q=<搜索词>`（标题/正文/标签，≤100 字）、`include_truncated=true`（可选，标记哪些未加载）。

响应：
```json
{
  "ok": true,
  "entries": [
    {
      "id": "pm_xxx", "kind": "preference", "kind_label": "偏好", "scope": "global",
      "status": "active", "title": "结论先行", "excerpt": "先给结论…",
      "updated_at": "…", "review_at": null, "overdue": false,
      "source_type": "conversation", "source_label": "来自会话『周例会记录』· 2026-12-20",
      "usage_count": 3, "loaded": true, "supersedes": null, "superseded_by": null
    }
  ],
  "total": 42
}
```
- `source_label` 由平台按固定口径生成（只显示会话标题 / 时间；`ref` 原值不外泄给页面；无标题时用「来自会话」）；来源不含案情。
- `usage_count` 取自 `_index.json.stats`（旁路统计，不读条目文件写入统计）。
- 卡片正文展示用 `excerpt`（≤150 字）；完整正文由详情接口取。

### `GET /openhive/personal-memory/entries/:id`
返回完整条目（本人条目，含 `superseded` / `archived` 可查）：
```json
{
  "ok": true,
  "entry": {
    "id": "pm_xxx", "kind": "preference", "kind_label": "偏好", "scope": "global", "status": "active",
    "title": "结论先行", "body": "先给结论，再给依据。",
    "source": { "type": "conversation", "label": "来自会话『周例会记录』· 2026-12-20" },
    "confirmed_at": "…", "created_at": "…", "updated_at": "…", "review_at": null,
    "supersedes": null, "superseded_by": null, "confidence": "CONFIRMED",
    "usage_count": 3, "archive_meta": null
  }
}
```
不存在或非本人 ⇒ `404 { code:"not_found" }`。

### `POST /openhive/personal-memory/entries`
新增（表单保存即生效，FR-040）。body：
```json
{ "kind": "preference", "scope": "global", "title": "…", "body": "…", "review_at": null }
```
校验：见 `storage-format.md` C-STORAGE-5（类别、作用域、长度、常驻预算；资料类不走常驻预算）；`source = { type:"manual", ref: user.id }`、`confidence="CONFIRMED"`、`confirmed_by/at` = 本人/now、`status="active"`。成功 `201` 返回 `{ ok:true, entry:{ id, ... } }` + 审计 `personal_memory.create`。拒绝示例：
- `400 title_too_long` / `400 body_too_long` / `400 invalid_kind` / `400 invalid_scope` / `409 rules_budget_exceeded`（带 `{ usage }` 供页面提示合并/降级/替换）。

### `PATCH /openhive/personal-memory/entries/:id`
编辑（标题/正文/类别/作用域调整），body：
```json
{ "title": "…", "body": "…", "kind": "…", "scope": "…", "expected_updated_at": "…" }
```
- 校验同新增；`expected_updated_at` 必须等于磁盘当前值，否则 `409 { code:"conflict", current_updated_at:"…" }`。
- 改 `kind` 跨常驻/资料组时按目标目录与目标组上限校验（例如规矩→资料需满足资料上限；资料→规矩需满足常驻预算与 150 字上限），文件按新类别移动（原子写新位置 → 删旧位置）。
- 成功返回更新后的 `entry`；审计 `personal_memory.update`（`change_type: "edit"` 或 `"rescope"`）。

### `POST /openhive/personal-memory/entries/:id/correct`
更正（走 `supersedes`，FR-023）：body `{ "title": "…", "body": "…", "kind": "…?", "scope": "…?", "expected_updated_at": "…" }`。
- 创建新条目 `supersedes = 旧 id`；旧条目 `status="superseded"`、`superseded_by = 新 id`，文件移入 `_archive/<类别目录>/`。两步原子完成（失败回滚，旧条目保持 active）。
- 返回 `{ ok:true, entry: 新条目, superseded_entry_id }`；审计 `personal_memory.update`（`change_type: "correct"`；`detail.supersedes` 记旧条目 id）。

### `POST /openhive/personal-memory/entries/:id/disable` / `enable`
body 可空（`{ "reason": "manual" }`）。`disable`：仅 `active` 可停用（`superseded/archived` ⇒ `409 invalid_state`）；**全局铁律与用户手填条目不会被系统自动停用，但本人可经此接口停用**（FR-050）。写审计 `personal_memory.disable`；`enable` 写 `personal_memory.update`。

### `POST /openhive/personal-memory/entries/:id/delete`
body `{ "hard": false, "confirm": false }`。
- `hard=false`（默认软删除）：`status="archived"`，文件移入 `_archive/`，可从 `status=archived` 列表找回；审计 `personal_memory.delete`（`mode:"soft"`）。
- `hard=true`：必须 `confirm === true`（前端二次确认后传），否则 `400 { code:"confirm_required" }`；物理删除条目文件、从 `_index.json` 与检索缓存移除；写不含正文的墓碑审计 `personal_memory.delete`（`mode:"hard", tombstone:true`）。

### `POST /openhive/personal-memory/entries/:id/restore`
从 `_archive/`（`archived` 或 `superseded` 均可）找回：文件移回原类别目录（`rules/` 或 `memory/<类别>/`），`status="active"`、`superseded_by=null`、`updated_at` 更新；若原 `superseded_by` 指向的条目当前仍为 `active`，两者并存并在响应带 `{ warning: "superseded_by_active" }`（不自动改新条目，由本人决定）；仅 `archived` / `superseded` 可找回（`active`/`disabled` ⇒ `409 invalid_state`）；审计 `personal_memory.delete`（`mode:"restore"`）。

---

## C-API-3 待确认区与确认卡（FR-016～020、FR-037）

### `GET /openhive/personal-memory/pending`
返回本人 `_inbox/` 中 `state ∈ {pending, deferred}` 的提议（UI 渲染确认卡用；**不写入会话消息**）：
```json
{
  "ok": true,
  "pending": [
    {
      "id": "pr_xxx", "action": "create", "kind": "preference", "kind_label": "偏好",
      "kind_reason": "用户表达了固定输出偏好", "scope": "global",
      "title": "结论先行", "body": "…", "body_excerpt": "≤200字…", "body_truncated": false,
      "source_label": "来自会话『周例会记录』· 2026-12-20",
      "applicable_when": "…", "not_applicable_when": "…", "confidence": "INFERRED",
      "target_entry_id": null, "created_at": "…", "state": "pending",
      "message_id": "msg_xxx", "session_id": "ses_xxx", "card_available": true
    }
  ],
  "pending_count": 1,
  "tidy_hint": false
}
```
- `body_excerpt` ≤200 字（超出 `body_truncated=true`，卡片折叠，点开看全文由详情取 `body`）。
- `tidy_hint`: 待确认累计 ≥ `OPENHIVE_PERSONAL_MEMORY_TIDY_PENDING_THRESHOLD`（默认 5）时为 `true`（仅提示「整理一下」，不自动运行）。
- 读取失败 ⇒ `500 read_failed`。

### `GET /openhive/personal-memory/pending/:proposalId`
单条提议完整内容（确认卡展开 / 改一改预填）。

### `POST /openhive/personal-memory/pending/:proposalId/confirm`
确认生效（含「改一改」保存：把修改后的字段一起提交，服务端重新校验）；body：
```json
{ "edits": { "title": "…", "body": "…", "kind": "…", "scope": "…" } }
```
- `edits` 可省略；提供时等同「改一改」：按目标类别/作用域重新校验长度、常驻预算、场景标签；不合法保持 `pending` 并返回 `400`/`409` 错误（不落半条）。
- 执行对应 `action`（CREATE / CORROBORATE / REFINE / CORRECT）：`CORRECT` **不直接改旧条目**，而是创建冲突记录并返回 `{ ok:true, state:"pending", conflict_id:"cf_xxx" }`（提议保持 `pending`，UI 切冲突卡四选一）；其余动作落盘并返回 `{ ok:true, state:"confirmed", entry_id:"pm_xxx" }`。
- 写审计 `personal_memory.confirm`（+ `create`/`update`）；首次「记住」说明判定：**本次确认前 `_inbox/` 中不存在 `state=confirmed` 的提议** ⇒ 响应附 `one_time_note: "以后每个项目里的会话都会按这条来；可在头像菜单 → 我的记忆里改或停用"`；否则不附（无单独用户级标记；`overview.first_remember_explained` 同口径推导）。

### `POST /openhive/personal-memory/pending/:proposalId/reject`
body `{}`。仅 `pending` 可拒绝（其他状态 ⇒ `409 invalid_state`，幂等重试同状态返回 `{ ok:true, state:"rejected" }` 不再累加）。状态 → `rejected`（记 fingerprint 抑制）；**仅当提议 `pre_approved === false`（AI 主动提议）时** `rejectStreak += 1`（用户主动「记住」卡点「不要」不累加）；写审计 `personal_memory.reject`；返回 `{ ok:true, state:"rejected" }`。

### `POST /openhive/personal-memory/pending/:proposalId/keep-in-project`
body `{}`（「只留本项目」，FR-017）：项目 id 取值顺序 = 提议落盘时记录的 `project_id`（优先）→ 当前会话上下文项目（`session_id` 对应项目）；仍无 ⇒ `400 { code:"no_project_context" }`；把 `scope` 设为 `project:<projectId>` 后执行确认流程（同 confirm）。返回同 confirm。

### `POST /openhive/personal-memory/pending/:proposalId/defer`
body `{}`。状态 → `deferred`（冲突卡选「先不改，记为待定」也走此状态）；不执行动作。

### 冲突四选一（FR-020）

### `GET /openhive/personal-memory/conflicts`
返回 `state="open"` 的冲突（双方原文快照、出处标签、确认日期、引用次数）：
```json
{ "ok": true, "conflicts": [ { "id": "cf_xxx", "proposal_id": "pr_xxx", "target_entry_id": "pm_xxx",
  "new": { "title": "…", "body": "…", "kind": "…", "scope": "…", "confirmed_at": null },
  "old": { "title": "…", "body": "…", "kind": "…", "scope": "…", "confirmed_at": "…", "usage_count": 3 },
  "created_at": "…" } ] }
```

### `POST /openhive/personal-memory/conflicts/:id/resolve`
body `{ "choice": "new_replaces_old" | "keep_old" | "keep_both" | "defer", "scope"?: "…" }`（无默认，缺 `choice` ⇒ `400`）。
- `new_replaces_old`：新版落盘（`supersedes: oldId`；写 `personal_memory.create` + `personal_memory.confirm`），旧版进 `_archive/`（`status=superseded`、`superseded_by: newId`；写 `personal_memory.update`，`change_type:"refine"`）；可回滚（`POST /entries/:oldId/restore`，恢复旧版并写审计）。
- `keep_old`：旧条目不改；提议 `state=rejected`；写 `personal_memory.reject`。
- `keep_both`：新版落盘为新条目（`scope` 可由 body 指定，需合法场景/项目；缺省用提议 scope），旧条目不动；写 `personal_memory.create` + `personal_memory.confirm`（旧条目不改，不写 update）。
- `defer`：冲突 `state=deferred`，提议 `state=deferred`；不改任何条目。
- 返回 `{ ok:true, conflict_id, state, entry_id? }`。

---

## C-API-4 整理 / 体检（FR-048、FR-049）

### `POST /openhive/personal-memory/tidy/suggest`
body `{}`（或 `{ "focus": "…" }` 可选）。调用有界整理判定（`PersonalMemoryJudge.suggestTidy`，测试注入桩；生产走现有模型出口，超时 120s）。返回最多 **5** 条建议：
```json
{
  "ok": true,
  "suggestions": [
    { "id": "tg_xxx", "type": "merge_similar", "entry_ids": ["pm_a","pm_b"], "reason": "两条表达相近，可合并为一条",
      "proposed_changes": { "action": "edit", "target_entry_id": "pm_a", "title": "…", "body": "…" } }
  ]
}
```
- `type ∈ {merge_similar, downgrade_scope, archive_disable, fix_contradiction}`；`iron_rule` 与 `persona` 不进入 `downgrade_scope` 建议。
- **只建议不落盘**；确认某条建议由前端调用相应 `entries` 接口（`PATCH` / `disable` / `delete` / `correct`）完成并写审计；「一键拒绝」仅本地关闭面板，不写数据。
- 不后台强跑；必须由人工点击「整理一下」触发（或待确认阈值提示后点击）。

### `GET /openhive/personal-memory/checkup`
返回体检六类问题报告（FR-049）：
```json
{ "ok": true, "checked_count": 42, "issues": [ { "type": "broken_supersedes", "entry_ids": ["pm_x"], "message": "…" } ] }
```
- `type ∈ {broken_supersedes, invalid_scenario_tag, archived_project_ref, missing_source, over_budget_rules, duplicate_title}`（固定枚举）。
- **只报告、不静默修复**；无问题返回 `issues: []`，前端显示「没有发现问题」。

---

## C-API-5 导出 / 导入（FR-051）
详见 `storage-format.md` C-STORAGE-6 / C-STORAGE-7。

- `GET /openhive/personal-memory/export?format=zip|markdown` → 二进制/文本下载；导出为只读，**不写审计**（不改变数据）。
- `POST /openhive/personal-memory/import/validate` → `{ ok, importId, summary, warnings, expiresAt }` 或校验错误（现有不变）。
- `POST /openhive/personal-memory/import/commit` → `{ ok, importId, rollbackId, summary }`；写审计 `personal_memory.update`（`change_type:"import"`）。

---

## C-API-6 工作足迹与偏好（FR-046、FR-047、FR-029）

### `GET /openhive/personal-memory/footprint`
返回工作足迹派生视图（只读）：
```json
{
  "ok": true, "enabled": true,
  "summary_line": "4 个项目 · 37 次会话 · 12 份成果",
  "months": [ { "month": "2026-12", "project_type": "private", "range": "2026-12-01 ~ 2026-12-20",
                "docs": [ { "type": "表格", "count": 3 } ] } ],
  "yearly_rollup": [ { "year": 2026, "project_count": 6, "session_count": 40, "artifact_count": 15 } ]
}
```
- 关闭开关时 `{ "ok": true, "enabled": false, "months": [], "yearly_rollup": [] }`（不派生）。
- 不返回项目名 / 案件名 / 人名 / 金额 / 文件路径。
- 开关不在本模块单独开接口：用现有 `PUT /openhive/preferences` 写 `personalMemory.workFootprint`（`"on" | "off"`）。同理 `personalMemory.applyHint` 走现有偏好接口。
- 读取失败（项目元数据/会话聚合）⇒ 返回 `500 read_failed`（页面显示「读取失败」；不阻断会话）。

---

## C-API-7 错误码总表

| HTTP | code | 触发 | 端点范围 |
|---|---|---|---|
| 400 | `bad_request` | 参数缺失 / 格式错 / 空标题或空正文 / `choice` 缺失 | 全部写端点 |
| 400 | `confirm_required` | 彻底删除需 `confirm:true` | `entries/:id/delete`（hard=true） |
| 400 | `no_project_context` | 「只留本项目」无可用项目 | `pending/:id/keep-in-project` |
| 400 | `invalid_kind` / `invalid_scope` / `title_too_long` / `body_too_long` | 写入校验（见 `storage-format.md` C-STORAGE-5） | entries create/patch/correct、pending confirm（含 edits）、conflict resolve（keep_both/new_replaces_old） |
| 400 | `invalid_export` | 导出包校验失败（附 `errors[]`） | `import/validate` |
| 400 | `reserved_name` | 009 草稿创建/提交使用系统保留 skill 名（跨模块校验） | `/openhive/assets/draft`、`/openhive/assets/:id/submit` |
| 401 | `unauthenticated` | 无 `User.Service` | 全部端点 |
| 404 | `not_found` | 条目 / 提议 / 冲突不存在或非本人 | 带 `:id` 的端点 |
| 409 | `conflict` | 乐观并发 `expected_updated_at` 不一致（附 `current_updated_at`） | entries patch/correct |
| 409 | `invalid_state` | 状态不允许（如停用非 `active`、找回非 `archived/superseded`、重复 reject） | entries disable/enable/restore、pending、conflicts |
| 409 | `rules_budget_exceeded` | 写入后全量 active 常驻超 1500 字 / 30 条（附 `usage`） | entries、pending confirm |
| 409 | `import_expired` | 导入批次不存在或过期 | `import/commit` |
| 413 | `too_large` | 导入包或请求体超限 | `import/validate`、上传类端点 |
| 500 | `read_failed` | 目录存在但读取/解析失败（页面显示「读取失败」） | 全部读端点 |
| 500 | `write_failed` | 写盘失败（含导入替换失败已回退旧目录） | 全部写端点、`import/commit` |

---

## 预留（第二期，不在 MVP 注册）

以下契约仅作接口位置记录，**不实现、不注册路由**：

| 预留 | 说明（第二期） |
|---|---|
| `POST /openhive/personal-memory/promote` 等 | 提升为单位共享（接 009 草稿/审核）；生成带「来源：个人记忆提升」标记的待发布资产草稿；去事实化再检（FR-054） |
| `POST /openhive/personal-memory/pending/batch-confirm` | 仅低风险 `CREATE` 非铁律提议批量确认（FR-055，v1 不提供） |
| 治理台管理员查看接口 | 默认只返回元数据；正文查看须理由 + 二次确认 + `personal_memory.admin_view` 审计；只读（FR-053、FR-059） |
| 冲突清单页独立接口 | 按 026 口径分组 + 批量处理（FR-057） |
| `review_at` 主动提醒 | 以提示条 / 待办入口呈现（FR-058）；MVP 已有 `overdue` 字段与计数 |
| 平台定时备份对接 | 把用户级 `personal-memory` 目录纳入平台备份范围（FR-056） |
