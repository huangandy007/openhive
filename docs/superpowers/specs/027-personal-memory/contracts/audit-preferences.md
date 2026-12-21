# Contract: 审计动作、账号偏好、会话元数据与系统 skill

**Feature**: `027-personal-memory` | **FR**: 010、022、029、046 | **Entities**: [../data-model.md](../data-model.md)

---

## C-AUDIT-1 审计动作闭集（FR-022）

实现：`packages/auth/src/audit.ts` 的 `AUDIT_ACTIONS` 追加以下 7 个值（前端动作筛选下拉直接读该常量，追加后自动出现）：

| 值 | 触发点 | targetType | detail 允许字段（**严禁正文**） |
|---|---|---|---|
| `personal_memory.propose` | `memory_propose` 成功入 `_inbox/` | `personal_memory_proposal` | `action, kind, kind_reason, scope, fingerprint, session_id` |
| `personal_memory.confirm` | 确认卡确认 / 改一改保存 / 只留本项目 / 冲突选新替旧或两条都留的提议侧 | `personal_memory_proposal` | `action, kind, scope, target_entry_id, entry_id` |
| `personal_memory.reject` | 点「不要」/ 冲突选保留旧 | `personal_memory_proposal` | `action, fingerprint, reason` |
| `personal_memory.create` | 显式新增 / 提议转正 CREATE / 冲突两条都留落新条目 | `personal_memory_entry` | `kind, scope, title_len, body_len, source_type` |
| `personal_memory.update` | 编辑 / 更正 / 改作用域 / 启用 / REFINE 确认 / 冲突新替旧（旧条目归档） / 导入提交 | `personal_memory_entry`（导入提交为 `personal_memory_import`） | `kind, scope, change_type: "edit"\|"refine"\|"rescope"\|"correct"\|"import"\|"enable"`（导入提交 `targetId` 为 `importId`，detail 为 `change_type:"import"` + `counts` + `rollback_id`） |
| `personal_memory.disable` | 停用（页面 / 轻量提示里的「停用」） | `personal_memory_entry` | `kind, scope, reason` |
| `personal_memory.delete` | 软删除 / 彻底删除 / 从归档找回 | `personal_memory_entry` | `kind, scope, mode: "soft"\|"hard"\|"restore", tombstone?: true` |

- 每条事件含：操作人快照（`actorId / actorName / actorPoliceNo`，来自 `User.Service`）、`targetType`、`targetId`（条目 id 或提议 id）、`result`（`ok` / `failed` / `denied`）、`detail`（上表字段）、时间（`occurredAt`）。
- **差异正文不重复进审计**：完整旧版保存在 `_archive/` 的 supersede 历史；`detail` 不得含标题正文、`body`、`source.ref` 原值（`session_id` 仅用于排查，不展示在普通界面审计列表）。
- 写审计用 `recordAuditEvent(pg, event)`，调用方 `catch + warn`，审计失败不阻断业务。
- 彻底删除只留不含正文的墓碑审计（`mode:"hard", tombstone:true`）。
- 预留（**第二期上线时再追加到闭集，MVP 不产生事件**）：`personal_memory.admin_view`、`personal_memory.promote_request`、`personal_memory.promote_approved`、`personal_memory.promote_rejected`。

---

## C-PREF-1 账号偏好键（FR-029、FR-046）

实现：`packages/auth/src/preference.ts` 的 `PREFERENCE_KEYS` 追加：

```ts
export const PREFERENCE_KEYS = ["asset.pageSize", "personalMemory.applyHint", "personalMemory.workFootprint"] as const
```

| 键 | 合法值 | 默认（缺省） | 行为 |
|---|---|---|---|
| `personalMemory.applyHint` | `"on"` \| `"off"` | `"on"` | `off`：回复下方不显示轻量生效提示（后端丢弃提示元数据、仍剥离模型标记）；可随时改回 |
| `personalMemory.workFootprint` | `"on"` \| `"off"` | `"on"` | `off`：立即停止工作足迹派生与展示，`GET /footprint` 返回 `enabled:false` 且空数组，`work_footprint_summary` 返回 `{ ok:false, code:"disabled" }`；可随时改回 |

- 校验：在 `packages/opencode/src/server/openhive/preferences.ts` 的 `值合法` switch 增加两个 case，仅接受 `"on" | "off"`，其他值 `400 bad_request`。
- 读/写复用现有 `GET /openhive/preferences` 与 `PUT /openhive/preferences`（全量映射返回），不另造偏好端点；前端 `personal-memory` 模块用 `packages/app/src/ai-assets/preferences-api.ts` 同款客户端或共用封装。

---

## C-META-1 会话与消息元数据命名空间

**会话级**：`session.metadata["oh_personal_memory"]`（由平台经 `Session.Service.setMetadata` 合并写入，保留其它键；客户端可写该列，故只当护栏、不作身份）：

```ts
{
  searchBudgetChars: number
  lastSearchCache: { query: string; kind?: string; scope?: string; indexVersion: number; ids: string[]; chars: number } | null
  lastGetCache: { id: string; updatedAt: string; indexVersion: number; chars: number } | null
  proposeCalls: number
  cardsShown: number        // 仅 AI 主动提议计入；用户主动「记住」卡不计入
  rejectStreak: number      // 仅 AI 主动提议被「不要」时累加
  rememberActive: boolean   // prompt.ts 按最后一条用户消息是否命中记住短语表写入；下一条非记住消息置假；后台检查点不置真
  turnCount: number
  lastCheckpointTurn: number
  applyHintsShown: number
  applyHintByEntry: Record<string, string> // entryId -> YYYY-MM-DD
}
```

- 首次「记住」一次性说明**不设**独立会话/用户级标记（`firstRememberExplained` 不在本命名空间）：由 `_inbox/` 中是否存在 `state=confirmed` 的提议推导；`overview.first_remember_explained` 同口径。

**消息级（仅 assistant 消息）**：`info.metadata["oh_personal_memory"]`：

```ts
{
  applyHints: Array<{ entryId: string; kind: string; title: string; shown: boolean; at: number }>
}
```

- 消息级字段**不进入** `MessageV2.toModelMessagesEffect` 输出（测试断言下一轮模型请求上下文不含 `oh_personal_memory` 与 `<!--oh-pm:`）。
- 会话级字段**不写入会话消息**；进程内镜像与元数据合并取较大值（`searchBudgetChars / proposeCalls / cardsShown / rejectStreak / turnCount / applyHintsShown`），`rememberActive` 以当次请求 `prompt.ts` 写入的元数据为准（不是计数），进程重启后以元数据为准。
- 不新增数据库表、不新增账号与权限行。

---

## C-SKILL-1 系统内置 skill 契约（FR-010）

**包位置（仓库内，随代码版本化）**：`skills/personal-memory/`

```text
skills/personal-memory/
├── SKILL.md            # ≤ 1500 字（frontmatter: name: personal-memory, description: …）
├── AGENTS.md           # ≤ 800 字：给模型的简短使用原则
└── references/
    ├── kind-judgment.md     # 9 类判定表、易混对、兜底规则、常见内容归属
    ├── three-questions.md   # 三问闸、非事实去事实化改写指引
    ├── tools.md             # 四个工具何时调用、返回如何解读、禁止每轮自动检索
    ├── write-actions.md     # CREATE/CORROBORATE/REFINE/CORRECT、冲突四选一说明
    ├── tidy-checkup.md      # 整理建议四类与体检六类问题说明
    └── footprint.md         # 工作足迹口径（只聚合、不落条目）
```

- **不做业务逻辑的唯一实现**：非事实确定性扫描、长度/预算校验、四动作落盘、审计与权限都在平台 TS 领域库执行；skill 只承载「模型怎么判、何时调用、怎么表述」的说明；模型若绕过 skill 直接调工具，平台仍按契约拦截。
- 技能包自包含（同 024 约定：不跨技能 import）；如附带 Python 结构/夹具校验脚本，只用标准库、测试命名 `test_frNNN_<slug>`，且通过 `python -m unittest discover -s scripts/tests -v` 可跑（仅作为补充校验，不替代 TS 领域库实现）。
- `SKILL.md`、`AGENTS.md` 的长度上限写进测试（`test_fr010_skill_size_limits` 等）。

**固定系统目录（挂载点，FR-010）**：
- 目录：`OPENHIVE_SYSTEM_SKILLS_ROOT`，默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`；部署把仓库 `skills/personal-memory/` 安装到该目录下的 `personal-memory/`。**与 `/assets/global/skills` 并列、互不混用**（009 的 global 资产写入 `/assets/global/skills`，不写系统目录）。
- 内核扫描（`packages/opencode/src/skill/index.ts` 最小定制）：新增最高档 `TIER.system = 5`，`discoverSkills` 额外扫描该固定系统目录并以 `TIER.system` 入表；同名去重按 `(tier, path)` 全序，`TIER.system` 永远胜出。
- **保留名防遮蔽**：`packages/core/src/skill/reserved.ts` 导出 `RESERVED_SKILL_NAMES = ["personal-memory"]`（单一出处）。内核：系统目录中保留名 skill 被更低档同名来源挑战时，丢弃低档来源并 `logWarning`（保留系统版本）；测试：把一份同名 skill 放进项目 `.opencode/skill/personal-memory/`，断言发现结果 `location` 仍指向系统目录且 `tier=system`。
- **009 保留名校验**：`packages/opencode/src/server/openhive/assets.ts` 的草稿创建（`POST /openhive/assets/draft`）与提交（`POST /openhive/assets/:id/submit`）读取 SKILL.md 名称后，若在 `RESERVED_SKILL_NAMES` 中 ⇒ `400 { code:"reserved_name" }`，不产生草稿/不改状态。前端错误文案「该名称为系统保留，不能作为资产」。测试：`test_fr010_asset_reserved_name_rejected`。
- 系统 skill **不走 009**、不占项目 20 个启用预算、不可被单项目停用或作为普通资产下架；`/openhive/assets` 列表不把它当资产（系统目录不在资产根下）。
- 真实部署配置核对：内核现有 `skills.paths` 配置仍可保留 `/assets/global/skills` 作为全局资产技能入口；系统目录由内核固定扫描，不依赖每用户 `opencode.json` 写入（仓内无该写入器，见 `asset-service/src/downlink.ts`）。

---

## C-SEC-1 身份与隐私不变量（测试必须钉住）

1. 所有工具与路由只从 `User.Service` 取身份；模型参数与 `session.metadata` 永不参与身份判定。
2. 任何返回给模型或页面的内容不含 `source.ref` 原值、案件事实、项目名/案件名/人名/金额（工作足迹与摘要聚合口径）。
3. 个人记忆目录路径只经 `personalMemoryDirectory(root, userId)`；`..`/分隔符/其他用户 id 被拒绝。
4. 系统永不自动停用全局铁律与用户手填条目；`review_at` 超期只标记不删停；第二期主动提醒也不自动删停。
5. 管理员查看能力 MVP 不存在（无路由、无动作），不存在跨组织读取路径。
6. 个人记忆目录不进入项目文件树、项目知识库、资产扫描、项目备份；不随项目归档移动；账号整用户归档时随 `{root}/{userId}` 一起移动（现有行为，测试覆盖）。
