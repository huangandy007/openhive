# Data Model: 个人记忆（用户级 · 跨项目）

**Feature**: `027-personal-memory` | **Date**: 2026-12-20 | **Plan**: [plan.md](./plan.md) | **Spec**: [spec.md](./spec.md)

本文件定义个人记忆的全部持久化实体、派生实体与运行期状态，以及校验规则、状态迁移与数量上限。**文件本体（Markdown + frontmatter）是真相，索引与统计都是可重建的旁路**（FR-003、FR-009）。不新增平台数据库表。

---

## 1. 存储根与目录布局

根目录单一出处：`personalMemoryDirectory(root, userId) = join(root, userId, ".openhive", "personal-memory")`，其中 `root = workspaceRoot(env)`（`OPENHIVE_WORKSPACE_ROOT`，默认 `/workspaces`）；入口先 `assertSafeUserId(userId)`。实现位于 `packages/auth/src/workspace.ts` 新增函数。

```text
/workspaces/{userId}/.openhive/personal-memory/
├── 使用说明.md                  # 对用户的说明（含三条隐私承诺、定位语、导出/导入/删除入口说明）
├── AGENTS.md                    # 目录自描述（给模型/维护者的短说明；不依赖内核 instruction 自动加载）
├── rules/                       # 常驻 5 类条目（persona / conduct / iron_rule / preference / habit）
│   └── <entryId>.md
├── memory/                      # 资料 4 类条目（按类别分子目录）
│   ├── experiences/<entryId>.md     # experience 经验
│   ├── procedures/<entryId>.md      # procedure 做事流程
│   ├── knowledge/<entryId>.md       # knowledge 知识
│   └── methods/<entryId>.md         # method 方法
├── _inbox/                      # AI 主动提议（待确认），每条一个 JSON
│   └── <proposalId>.json
├── _archive/                    # 软删除 / 被替换旧版（按条目类别保留文件）
│   └── <kindDir>/<entryId>.md
├── _conflicts.json              # 冲突记录（CORRECT 触发的待处理四选一）
├── _promotions.json             # 提升记录（第二期占位；MVP 始终为空数组，结构先定）
└── _index.json                  # 可重建索引 + 旁路使用统计（唯一允许放统计的元数据文件）
```

约束：
- 目录缺失（用户从未使用）视为「空记忆」，首次写入时按上述布局创建（`mkdir recursive`，权限尽力 0700）。
- 个人记忆目录 **MUST NOT** 归属任何项目、不随项目归档移动；账号整用户归档时随 `{root}/{userId}` 一起移动（现有 `sandbox-archive.ts` 行为）。
- `.openhive/` 不在内核 skill 扫描目录（`packages/asset-service/src/storage.ts` 注释确认），个人记忆目录不出现在任何项目文件树/项目知识库/资产扫描中。

---

## 2. 条目（Entry）— Markdown + frontmatter

**落点**：常驻类 → `rules/<id>.md`；资料类 → `memory/<类别目录>/<id>.md`。文件名 = `<id>.md`（id 格式见下）。

### 2.1 Frontmatter 字段（FR-006）

| 字段 | 类型 | 必填 | 说明 / 校验 |
|---|---|---|---|
| `id` | string | 是 | 形如 `pm_<12位小写字母数字>`（稳定、不含路径分隔符）；全局唯一（在用户目录内） |
| `kind` | enum 9 类 | 是 | `persona / conduct / iron_rule / preference / habit / experience / procedure / knowledge / method`；非法值拒绝 |
| `scope` | enum | 是 | `global` \| `scenario:<标签>` \| `project:<projectId>`；标签为空/非法拒绝；`project:` 后为 UUID/安全路径段 |
| `status` | enum | 是 | `active / disabled / superseded / archived`；新建为 `active`；见 §2.4 状态机 |
| `title` | string | 是 | 规矩类 ≤30 字；资料类 ≤50 字；去首尾空白后非空；不含换行 |
| 正文 | Markdown body | 是 | 规矩类 ≤150 字；资料类 ≤2000 字（按 Unicode 字符数计）；非空。**「正文」不是 frontmatter 键**，是 frontmatter 之后的正文区 |
| `source` | object | 是 | `{ type: "manual" \| "conversation" \| "project", ref: string }`；`ref` 只存 ID（项目 id / 会话 id / 导入批次 id）；**不进检索、不进注入、不进摘要** |
| `confidence` | enum | 是 | `CONFIRMED / INFERRED`；显式维护与确认转正为 `CONFIRMED`；仅 AI 推断未确认为 `INFERRED`（按语义只允许出现在待确认提议中；落盘条目一律 `CONFIRMED`） |
| `confirmed_by` | string \| null | 是 | 确认人 userId；显式维护 = 本人；AI 提议转正必填 |
| `confirmed_at` | ISO 8601 string \| null | 是 | AI 提议转正必填（不早于 created_at） |
| `created_at` | ISO 8601 string | 是 | 创建时间（UTC） |
| `updated_at` | ISO 8601 string | 是 | 最近修改时间（UTC）；**乐观并发令牌**：写前必须与磁盘当前值一致 |
| `supersedes` | string \| null | 否 | 被本条目更正/替换的旧条目 id（`REFINE` / `CORRECT` 选「用新的替换旧的」时写） |
| `superseded_by` | string \| null | 否 | 指向替换自己的新条目 id（写在旧条目上，旧条目同时 `status=superseded` 并移入 `_archive/`） |
| `review_at` | ISO 8601 string \| null | 否 | 可选复核时间（MVP 只存、被动显示超期标记；第二期才主动提醒） |
| `disable_reason` | string \| null | 否 | 可选：`manual` / 系统停用原因（系统永不自动停用全局铁律与用户手填条目，FR-050） |

> 额外键：允许保留未知键并在读回时原样保留（前向兼容导入件），但写入校验只认上表 + 禁止覆盖的保留键。

### 2.2 类别归属（FR-004 / FR-005）

| 组 | kind | 图 / 落点目录 | 中文名 | 正文 / 标题上限 |
|---|---|---|---|---|
| 常驻 | `iron_rule` | `rules/` | 铁律 | 150 / 30 |
| 常驻 | `conduct` | `rules/` | 行为准则 | 150 / 30 |
| 常驻 | `persona` | `rules/` | 人设 | 150 / 30 |
| 常驻 | `preference` | `rules/` | 我的偏好 | 150 / 30 |
| 常驻 | `habit` | `rules/` | 习惯 | 150 / 30 |
| 资料 | `experience` | `memory/experiences/` | 经验 | 2000 / 50 |
| 资料 | `procedure` | `memory/procedures/` | 做事流程 | 2000 / 50 |
| 资料 | `knowledge` | `memory/knowledge/` | 知识 | 2000 / 50 |
| 资料 | `method` | `memory/methods/` | 方法 | 2000 / 50 |

类别是 **9 类闭集**，不新增。类别判定表、兜底规则、常见内容归属（FR-005）由系统 skill 的 `references/` 与领域库常量共同承载；领域库只接受闭集值，拒绝一切越界 `kind`。AI 提议必须附 `kind_reason`（为什么归这类）。

### 2.3 作用域（FR-007）

| scope | 含义 | 匹配规则 |
|---|---|---|
| `global` | 所有项目生效 | 任何会话都命中 |
| `scenario:<标签>` | 按项目场景生效 | 当前项目场景标签集合包含 `<标签>` 时命中；MVP 标签闭集 = `private` / `shared`（来自 `auth.project_meta.type`） |
| `project:<projectId>` | 只在指定项目生效 | 当前项目 id == `<projectId>` 时命中 |

- 注入与检索的**作用域兼容**定义为：条目 `scope` 为 `global`，或为 `scenario:<t>` 且 `t ∈ scenarioTagsOf(当前项目)`，或为 `project:<id>` 且 `id == 当前项目 id`。不在项目内（无 projectId）时只命中 `global`。
- **命中优先级**：`project > scenario > global`（同主题冲突时，见注入契约）。AI 默认为候选选择**最窄**可用作用域：当前项目 → 项目场景 → 全局；无场景标签的项目不能选 `scenario:`。
- 项目归档后 `project:<projectId>` 条目不加载；项目找回后恢复；项目删除时相关条目转 `disabled` 并保留在 `_archive/`（可在页面找回/彻底删除）。

### 2.4 状态机（FR-023、FR-050）

```text
           编辑 / 改作用域（active 自环，updated_at 变）
                ┌───────────────┐
                ▼               │
  新建 ──▶ active ──停用──▶ disabled ──启用──▶ active
                │               │
                │ 更正/REFINE   │ 软删除
                ▼               ▼
           superseded ──▶ _archive/ ◀── archived（软删除）
                │                       │
                └──── 找回 ──▶ active（status 恢复 active，updated_at 更新）
                                        │
                                   彻底删除（二次确认）──▶ 物理删除（无条目文件；仅墓碑审计）
```

规则：
- `active`：可注入、可检索、可编辑。
- `disabled`：不注入、不检索、不可被 AI 提议命中为 target（除非显式查看）；可启用回 `active`；保留在原位置（`rules/` 或 `memory/`）。
- `superseded` / `archived`：文件移入 `_archive/<类别目录>/<id>.md`，不注入、不检索；可「找回」恢复为 `active`（文件移回原位、`status="active"`、`superseded_by=null`；若原 `superseded_by` 指向的新条目仍为 `active`，两者并存并在响应中返回 `warning:"superseded_by_active"`，由本人决定是否再停用/删除，不自动改新条目）。
- 彻底删除：仅对已软删除或任意本人条目经二次确认执行；删除条目文件、从 `_index.json` 移除、清检索缓存/命中记录；只留不含正文的墓碑审计（`personal_memory.delete` 且 `detail.tombstone = true`）。
- **系统不得自动停用**：全局 `iron_rule` 与 `source.type = "manual"`（用户手填）条目永不被任何系统动作改为 `disabled` / `archived` / `superseded`；只能本人操作（测试钉住）。
- 项目归档不改变条目本身状态，只在渲染/检索时按「项目已归档」过滤并计入体检「指向已归档项目」。

### 2.5 写入校验与原子性（FR-008、FR-009）

1. 写前校验：类别闭集、scope 格式与场景标签合法、标题与正文长度上限、`updated_at` 相等（乐观并发；不等返回 409 并带磁盘当前 `updated_at`）、`rules/` 常驻预算（见 §5；满则拒绝新增并引导合并/降级/替换）。
2. 原子写：在目标同目录写临时文件（`<name>.tmp-<random>`）→ `fsync` → `rename` 覆盖目标；失败清理临时文件，**不产生半条**。
3. 每次条目变更（创建/编辑/停用/启用/更正/归档/找回/彻底删除/导入/冲突处理）后：
   - 重建/增量更新 `_index.json`（失败只记日志与告警，**不影响条目真相**，下次读取可重建）；
   - bump `_index.json.version`（供注入缓存失效）；
   - 写审计。
4. 使用统计（被检索命中次数 / 被引用次数 / 被注入次数）只累积到 `_index.json.stats`，**绝不改条目文件**（不改 `updated_at`、不写 frontmatter）。

---

## 3. 待确认提议（Proposal）— `_inbox/<proposalId>.json`

每文件一条 JSON（UTF-8，格式化输出），字段来自 FR-014：

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `id` | string | 是 | `pr_<12位>`，文件名一致 |
| `fingerprint` | string | 是 | 规范化指纹（sha256 of 规范化 kind + scope + 归一化标题 + 归一化正文主体）；用于去重与「已拒绝/已确认不再提议」 |
| `action` | enum | 是 | `create / corroborate / refine / correct` |
| `kind` | enum 9 类 | 是 | 同条目闭集 |
| `kind_reason` | string | 是 | ≤100 字；缺/空拒绝 |
| `scope` | enum | 是 | 同条目；AI 默认最窄；`scenario:` 需当前有匹配标签 |
| `title` | string | 是 | 同条目上限（200 字展示可折叠，但落盘仍按类别上限校验） |
| `body` | string | 是 | 同条目上限；判定失败不落半条 |
| `source` | object | 是 | `{ type: "conversation" \| "project", ref }`；`ref` 只存 ID |
| `confidence` | enum | 是 | `CONFIRMED / INFERRED`（AI 主动提议为 `INFERRED`；用户口述「记住」可 `CONFIRMED` 待确认） |
| `applicable_when` | string | 是 | ≤100 字；空/说不清拒绝 |
| `not_applicable_when` | string | 是 | ≤100 字；空/说不清拒绝 |
| `target_entry_id` | string \| null | 否 | `corroborate / refine / correct` 必填且必须指向本人 active 条目 |
| `check_result` | object | 是 | `{ nonFact: "pass" \| "blocked", deterministicHits: string[], modelFact?: boolean, threeQuestions?: { notFact, notStated, longLived }, reason?: string }`；`nonFact != "pass"` 的不允许转正 |
| `created_at` | ISO 8601 | 是 | — |
| `state` | enum | 是 | `pending / confirmed / rejected / deferred` |
| `decided_at` | ISO 8601 \| null | 否 | 状态迁移时间 |
| `decided_by` | string \| null | 否 | 操作人 |
| `message_id` | string \| null | 否 | 触发它的 assistant 消息 id（用于确认卡挂在回复下方；只存 id，不存内容） |
| `session_id` | string \| null | 否 | 触发它的会话 id（用于卡片来源文案与「只留本项目」回退） |
| `project_id` | string \| null | 否 | 落盘时当前会话所在项目 id（无项目为 `null`）；供「只留本项目」、来源文案与审计排查；**不存案件内容** |
| `pre_approved` | boolean | 是 | 平台落盘时写入：是否为用户主动「记住」触发（取自会话状态 `rememberActive`）；决定弹卡是否受 2 张卡上限/连续拒绝静默约束，以及 `reject` 是否累加 `rejectStreak`（见 `contracts/tools.md` C-TOOL-3） |

**状态机**：

```text
memory_propose（过非事实闸 + 三问闸 + 长度校验）
        │
        ▼
     pending ──确认──▶ confirmed（执行 action：落盘/补来源/旧版归档/生成冲突）
        │
        ├──改一改→ 平台打开预填表单 → 保存（视为 confirmed，校验后落盘；不合法保持 pending 并提示）
        ├──只留本项目→ scope=project:<当前项目>，等同确认（校验后）
        ├──不要──▶ rejected（记 fingerprint；仅 AI 主动提议（`pre_approved=false`）时本会话拒绝计数 +1）
        └──保持不动──▶ 一直 pending（无默认、不催办、不逾期提醒）
CORRECT 冲突卡选「先不改，记为待定」──▶ deferred（可在待确认区再处理）
```

- `pending` 计数即右栏提醒行「记忆提议：N」与左栏徽标的来源；`confirmed/rejected/deferred` 不计入 N（`deferred` 在待确认区单独分组显示或标注「待定」）。
- 提议落盘后 `confirmed/rejected` 的文件可保留在 `_inbox/`（作为确认/拒绝记录与 fingerprint 抑制来源），不进入注入/检索；由导出件一并包含（FR-051 要求 `_inbox/` 按导出内容还原）。
- 提议节制状态（会话级，不落 `_inbox`）：见 §6。

---

## 4. 冲突记录 / 提升记录 / 索引

### 4.1 `_conflicts.json`

```json
{
  "version": 1,
  "conflicts": [
    {
      "id": "cf_<12位>",
      "proposal_id": "pr_xxx",
      "target_entry_id": "pm_xxx",
      "kind": "experience",
      "scope": "global",
      "title_new": "…",
      "body_new_snapshot": "…（冲突卡双方原文快照；≤ 各自上限）",
      "title_old_snapshot": "…",
      "body_old_snapshot": "…",
      "old_confirmed_at": "…",
      "old_usage_count": 3,
      "state": "open | new_replaces_old | keep_old | keep_both | deferred",
      "resolution": { "chosen": "…", "by": "userId", "at": "…", "archived_entry_id": "…" },
      "created_at": "…"
    }
  ]
}
```

- `CORRECT` 提议在确认时创建一条 `open` 冲突，但**不修改旧条目**；四选一处理后写 `resolution`：
  - `new_replaces_old`：新版落盘（`supersedes: oldId`），旧条目 `status=superseded`、`superseded_by` 指向新版并移入 `_archive/`（可回滚：找回旧版、回滚新版的动作把两者恢复并写审计）。
  - `keep_old`：旧条目不动；提议标 `rejected`（或 `deferred` 视选择）。
  - `keep_both`：新版落盘为新条目（scope 按选择区分场景），旧条目不动；冲突标 `keep_both`。
  - `deferred`：冲突 `state=deferred`，提议 `deferred`；不自动改。
- 冲突卡展示的「引用次数」来自 `_index.json.stats`（旁路统计）。

### 4.2 `_promotions.json`（第二期占位）

```json
{
  "version": 1,
  "promotions": []
}
```

MVP 结构先定、始终为空数组；第二期「提升为单位共享」时写入提升申请/审核状态（`requested / approved / rejected`）与对应 009 资产 id，供审计查看记录向本人展示。**MVP 不实现任何写入路径与接口**。

### 4.3 `_index.json`（可重新生成）

```json
{
  "version": 42,
  "generated_at": "2026-12-20T10:00:00Z",
  "entries": {
    "pm_xxx": {
      "id": "pm_xxx",
      "kind": "preference",
      "scope": "global",
      "status": "active",
      "title": "结论先行",
      "path": "rules/pm_xxx.md",
      "title_len": 4,
      "body_len": 42,
      "updated_at": "…",
      "review_at": null,
      "supersedes": null,
      "superseded_by": null,
      "source_type": "conversation"
    }
  },
  "stats": {
    "pm_xxx": { "search_hits": 1, "get_hits": 2, "injected_count": 10, "last_injected_at": "…", "last_hit_at": "…" }
  },
  "usage": {
    "rules_chars": 860,
    "rules_count": 12,
    "rules_budget_chars": 1500,
    "rules_budget_count": 30,
    "rules_truncated_count": 0
  }
}
```

- `version`：单调递增整数，每次条目/索引重建 +1；注入缓存与检索「结果未变」判定都用它。
- `entries` 仅用于快速列表/搜索/体检，**条目真相以各 Markdown 文件为准**；索引缺失/损坏时从文件全量重建（不阻断注入与检索，只记日志）。
- `stats` 是**唯一**使用统计来源（页面「引用次数」取自这里）；构建索引时为缺失条目补零，不写回条目文件。
- `usage` 是最近一次计算出的常驻预算快照（页面用量条与「有 N 条未加载」可读它，但以实时计算为准，索引只作缓存）。

---

## 5. 常驻预算模型（FR-028）

**预算对象**：
- **写入期**：`rules/` 中**全量 `status=active` 常驻条目（所有作用域）**——用于新增/扩大范围校验（口径单一，避免只算当前项目导致其它项目的常驻条目失控）。
- **渲染期（注入）**：当前上下文兼容的 `status=active` 常驻条目（按当前项目/场景/全局过滤后计算，见注入契约）。
- **页面用量条**：与写入期同口径（全量 active 常驻条目），`overview.usage` 即此口径。

- **默认上限**：`1500` 字（部署可配，环境变量 `OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET`，默认 1500）；`30` 条（`OPENHIVE_PERSONAL_MEMORY_RULES_MAX_ENTRIES`，默认 30）。
- **字数口径**：写入期估算 = 把全量 active 常驻条目按渲染契约（固定标题、固定声明、组标题、类别标签、标题、正文、id 标注与连接符）合成一段后的总字符数（按 Unicode 字符计）；渲染期 = 实际注入段落全文。不把「未加载」计数放进 system。
- **条数上限**：常驻 active 条目数（写入期：全量；渲染期：本次注入）≤ 上限；同一条目整条纳入，不截半条。
- **截取优先级**（FR-027）：`iron_rule` → `conduct` → `persona` → `preference` → `habit`，同优先级按 `updated_at` 新者优先（仅用于决定纳入顺序，**不输出时间**）；组内渲染按「类别优先级 + 条目 id」排序，保证未改时段落字节稳定。
- **超限行为**：
  - 写入期（页面/确认卡保存常驻条目）：若写入后**全量 active 常驻条目**按上限将超出字/条上限，**拒绝保存**并引导合并 / 降级作用域 / 替换（FR-028），不产生半条；**编辑缩小正文、停用、删除、降级作用域（缩小适用范围）始终允许**。
  - 渲染期：按优先级整条纳入直到下一个整条会超限，停止；记录未加载条数 `N`（仅页面与日志可读）；页面显眼提示「有 N 条未加载」。
  - 不静默丢弃：未加载条目仍在 `_index.json.entries` 与本人物件中，页面完整可见。

---

## 6. 运行期会话状态（不落新表，落 `session.metadata["oh_personal_memory"]` + 进程内镜像）

| 字段 | 类型 | 说明 |
|---|---|---|
| `searchBudgetChars` | number | FR-034 本会话累计消耗（默认上限 6000，`OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET` 可配）；`memory_search + memory_get + work_footprint_summary` 每次实际返回字符数累加 |
| `lastSearchCache` | object \| null | 最近一次 `memory_search` 的 `{query, kind, scope, indexVersion, resultIds, resultChars}` 与最近一次 `memory_get` 的 `{id, indexVersion, resultChars}`（用于「结果未变，见前次」/「未变化，见前文」；条目 `updated_at`/索引版本变化即失效） |
| `proposeCalls` | number | `memory_propose` 本会话调用次数：0→1（可弹卡）→2（可弹卡）→3（只进 `_inbox/` 不弹卡）→之后返回 `session_limit_reached` 不接收不保存（默认 3，`OPENHIVE_PERSONAL_MEMORY_PROPOSE_CALL_LIMIT` 可配） |
| `cardsShown` | number | 本会话已弹出确认卡数（默认上限 2，`OPENHIVE_PERSONAL_MEMORY_CARDS_PER_SESSION` 可配）；**仅统计 AI 主动提议**：用户主动「记住：……」命中的确认卡不计入本字段、不受 2 张卡上限限制（规则写死于 `contracts/tools.md` C-TOOL-3） |
| `rejectStreak` | number | 本会话连续「不要」次数（**仅统计 AI 主动提议的拒绝**；用户主动「记住」卡的「不要」不累加）；达 2 后本会话 AI 主动提议不再弹新卡、`memory_propose` 只入 `_inbox/` 不展示；下一会话重置 |
| `rememberActive` | boolean | 本轮最后一条用户消息是否命中记住短语表（`prompt.ts` 每请求按最后一条用户消息重算：命中置真，下一条非记住用户消息置假；后台检查点不置真）；供 `memory_propose` 判定是否「用户主动记住」流程（`card` 公式见 C-TOOL-3） |
| `turnCount` | number | 本会话用户回合数（用于每 N 回合检查点，默认 N=10，`OPENHIVE_PERSONAL_MEMORY_CHECKPOINT_TURNS` 可配） |
| `lastCheckpointTurn` | number | 上次检查点的 `turnCount`；差值 ≥ N 时触发一次检查点提醒 |
| `applyHintsShown` | number | 本会话已显示的轻量生效提示条数（默认上限 2，`OPENHIVE_PERSONAL_MEMORY_APPLY_HINTS_PER_SESSION` 可配） |
| `applyHintByEntry` | Record<entryId, "YYYY-MM-DD"> | 同条目当天只提示一次（部署本地时区日期） |

> 首次「记住」一次性说明**不设独立用户级标记**：判定口径为「本次确认前 `_inbox/` 中不存在 `state=confirmed` 的提议」（`overview.first_remember_explained` 同口径推导），跨会话只出现一次。

- **进程内镜像**：领域库在内存中为每个 `sessionID` 保留一份同构计数（只增不减）；`Session.Service.setMetadata` 整列覆写风险由「取数时取镜像与元数据较大者」兜底。进程重启后镜像清空，元数据仍在（计数是上下文护栏，不是安全边界）。
- 预算计数**不写入会话消息**；卡片、提示、待确认列表都不写会话消息历史（FR-034、FR-035）。

### 6.1 生效提示消息元数据（FR-029）

assistant 消息级 `info.metadata["oh_personal_memory"]`：

```json
{
  "applyHints": [
    { "entryId": "pm_xxx", "kind": "preference", "title": "结论先行", "shown": true, "at": 1790000000000 }
  ]
}
```

- 由 `processor.ts` 的 `text-end` 剥离标记后写入（见注入契约）；只存条目 id、类别、标题快照（用于展示提示文案）与时间，**不存正文**。
- 不进入 `toModelMessagesEffect`（不回流后续模型上下文，测试钉住）；前端只读它渲染提示行。
- `shown=false` 表示因「每会话 ≤2 条 / 同条目当天只提示一次 / 账号偏好关闭」被抑制，仅留记录供调试日志，不渲染。

---

## 7. 账号偏好键（FR-029、FR-046）

追加到 `packages/auth/src/preference.ts` 的 `PREFERENCE_KEYS`（现有值长上限 256，`on|off` 满足）：

| 键 | 取值 | 默认 | 含义 |
|---|---|---|---|
| `personalMemory.applyHint` | `"on" \| "off"` | `"on"` | 关闭后不再在回复下方显示轻量生效提示（后端不再写 hint 元数据、模型标记仍剥离） |
| `personalMemory.workFootprint` | `"on" \| "off"` | `"on"` | 关闭后立即停止工作足迹派生与展示，`work_footprint_summary` 返回无结果 |

校验在 `packages/opencode/src/server/openhive/preferences.ts` 的 `值合法` switch 增加两个分支（照现有 `asset.pageSize` 风格）。

---

## 8. 审计事件（FR-022）

复用 `packages/auth/src/audit.ts` 的 `recordAuditEvent`，动作追加到 `AUDIT_ACTIONS` 闭集（MVP 7 个）：

| action | 何时 | targetType | targetId | detail（不含正文） |
|---|---|---|---|---|
| `personal_memory.propose` | 提议成功入 `_inbox/` | `personal_memory_proposal` | `proposalId` | `{ action, kind, kind_reason, scope, fingerprint, session_id }` |
| `personal_memory.confirm` | 待确认提议被确认（含改一改保存、只留本项目） | `personal_memory_proposal` | `proposalId` | `{ action, kind, scope, target_entry_id, entry_id? }` |
| `personal_memory.reject` | 「不要」/ 冲突选保留旧 | `personal_memory_proposal` | `proposalId` | `{ action, fingerprint, reason }` |
| `personal_memory.create` | 新建条目（显式新增、提议转正 CREATE） | `personal_memory_entry` | `entryId` | `{ kind, scope, title_len, body_len, source_type }` |
| `personal_memory.update` | 编辑 / 更正 / 改作用域 / 启用 / 冲突处理（新替旧/两条都留）/ 导入提交 | `personal_memory_entry`（导入提交为 `personal_memory_import`） | `entryId`（导入提交为 `importId`） | `{ kind, scope, change_type: "edit" \| "refine" \| "rescope" \| "correct" \| "import" \| "enable", supersedes? }`；导入提交只记 `{ change_type: "import", counts, rollback_id }`（`edit` = 改标题/正文；`rescope` = 改作用域或类别；`correct` = correct 端点；`refine` = REFINE 确认 / 新替旧 / 两条都留的新旧条目；`enable` = 启用） |
| `personal_memory.disable` | 停用（含从轻量提示点「停用」） | `personal_memory_entry` | `entryId` | `{ kind, scope, reason }` |
| `personal_memory.delete` | 软删除 / 彻底删除 / 找回 | `personal_memory_entry` | `entryId` | `{ kind, scope, mode: "soft" \| "hard" \| "restore", tombstone?: true }` |

预留（第二期上线时追加，MVP 不产生）：`personal_memory.admin_view`、`personal_memory.promote_request`、`personal_memory.promote_approved`、`personal_memory.promote_rejected`。

约束：`actorId / actorName / actorPoliceNo` 取 `User.Service`（缺失时不写假操作人）；差异正文不重复进审计（完整旧版在 `_archive/`）；写入失败 `catch + warn` 不阻断业务（同 `server/openhive/audit.ts`）。

---

## 9. 工作足迹（派生视图，不落条目）FR-046/047

| 字段 | 来源 | 说明 |
|---|---|---|
| `visible_months` | 滚动近 12 个月 | 更早折叠为年度汇总（仅计数） |
| `project_count` | 当前用户可见/参与的项目元数据 | 折叠条「N 个项目」 |
| `session_count` | 现有会话统计（按用户近 12 个月） | 折叠条「N 次会话」 |
| `artifact_count` | 项目目录产出文档类型与数量（按扩展名归类） | 「N 份成果」；只类型与数量，不含文件名/案件名/项目名 |
| `timeline[]` | `{ month: "YYYY-MM", project_type: "private"\|"shared"\|"未知", range, docs: [{ extType, count }] }` | 展开时间线；不显示项目名/案件名/人名/金额 |
| `enabled` | 账号偏好 `personalMemory.workFootprint` | 关闭后接口返回 `{ enabled: false, empty: true }` |

`work_footprint_summary` 工具输出：≤300 字的聚合文字（如「近 12 个月参与 4 个项目、37 次会话、产出 12 份文档（偏好多为说明类）」），不含明细；关闭开关返回无结果；返回字数计入 FR-034 预算。工作足迹不写条目、不进索引、不进注入。

---

## 10. 导出 / 导入包结构（FR-051）

导出 zip 条目（白名单）：

```text
personal-memory-export/
├── manifest.json            # { format: "openhive-personal-memory", version: 1, exported_at, userId 哈希或占位, counts, files: [{ path, sha256, bytes }] }
├── 使用说明.md
├── AGENTS.md
├── rules/*.md
├── memory/{experiences,procedures,knowledge,methods}/*.md
├── _inbox/*.json
├── _archive/**/*.md
├── _conflicts.json
├── _promotions.json
└── _index.json              # 可重建，导入时按条目重建覆盖
```

导入校验规则（`validate` 阶段，全部通过才允许进入二次确认）：
1. 合法 zip；解压后总大小 ≤ 上限（默认 50MB）、文件数 ≤ 上限（默认 5000）、单文件 ≤ 上限（默认 2MB）。
2. 路径段安全：无 `..`、无绝对路径、无反斜杠越界、只允许白名单目录与文件名格式（`pm_*.md` / `pr_*.json` / 固定元数据文件）。
3. `manifest.json` 格式与版本匹配、`files` 中每个文件的 sha256 与大小一致。
4. 每个条目文件 frontmatter 合法（§2.1 必填字段、id 与文件名一致、闭集 kind/scope/status、长度上限）；`_inbox/*.json` 符合 §3 结构。
5. 不校验「当前用户身份」一致性（导出件为用户自有；导入只进当前登录用户自己的目录，不跨用户）。
6. 校验失败：返回可定位的错误列表，现有目录不改动；用户取消：删除临时上传，不改动。

`commit` 阶段：再次校验摘要一致性 → 现有目录复制到回滚点 `{root}/{userId}/.openhive/personal-memory-rollback/<YYYYMMDD-HHmmss>/` → 新内容解压到 `personalMemoryDir` 同父目录临时目录并重建 `_index.json` → 旧目录改名为临时备份 → 新目录 rename 为 `personalMemoryDir`（同卷 rename）→ 清理临时备份；任一步失败恢复旧目录并清理临时目录，保证无半换状态 → 写导入审计 `personal_memory.update`（`change_type:"import"`，targetType `personal_memory_import`、targetId `importId`，detail 只记计数与回滚点 id，不含正文）→ 返回回滚点 id。回滚点保留最近 3 份（可配）。

---

## 11. 整理建议 / 体检报告（派生，不落盘记录以外的状态）

### 11.1 整理建议（FR-048）

```json
{
  "suggestions": [
    {
      "id": "tg_<12位>",
      "type": "merge_similar | downgrade_scope | archive_disable | fix_contradiction",
      "entry_ids": ["pm_a", "pm_b"],
      "reason": "≤100 字，不含内部术语",
      "proposed": { "action": "…", "scope": "…", "target_entry_id": "…" }
    }
  ]
}
```
- 一次最多 5 条；只建议不落盘；每条逐条确认或一键拒绝；铁律 `iron_rule` / 人设 `persona` 不进入 `downgrade_scope` 建议（也不参与自动降级）；用户确认某条建议后走普通写入校验 + 审计。
- 触发：手动「整理一下」；待确认区累计到阈值提示（默认阈值可配，如 ≥5 条 pending 时在待确认区显示提示；只提示不自动运行）。

### 11.2 体检报告（FR-049）

```json
{
  "ok": true,
  "checked_count": 42,
  "issues": [
    { "type": "broken_supersedes | invalid_scenario_tag | archived_project_ref | missing_source | over_budget_rules | duplicate_title", "entry_ids": ["…"], "message": "…" }
  ]
}
```
- 六类问题固定枚举；只报告不修复；无问题返回 `issues: []` 与明确文案「没有发现问题」。
- `over_budget_rules` 按当前生效作用域计算是否超出 §5 预算。
