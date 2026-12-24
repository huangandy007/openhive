# Data Model · 站点技能资产化（029）

- 日期：2026-12-24
- 归属：`auth.asset`（复用现有资产元数据表）与资产共享根下的 `site-skills` 目录
- 关联文件：`packages/auth/src/migrations/0053_asset_site_skill.sql`（新增）、`packages/asset-service/src/metadata.ts`、`asset.ts`、`storage.ts`

## 1. 实体

### 1.1 Site Skill Asset（站点技能资产）

沿用 `auth.asset` 行，新增 `type = 'site_skill'` 与列 `site_id`。

| 字段（DB 列） | 类型/约束 | 说明 |
|---|---|---|
| `id`（`id`） | text PK | 资产稳定 id（`asset_<uuid>` 或迁移导入给定），存储路径用它 |
| `type`（`type`） | text；CHECK 增加 `'site_skill'` | 资产类型；仅生命周期/权限按既有资产规则处理 |
| `site_id`（`site_id`） | text NULL | `type='site_skill'` 时必填（由 frontmatter `id` 解析）；`site_skill` 规范系统标识，运行时 `system` 字段使用它 |
| `name`, `description`, `icon`, `category`, `tags`, `owner_id`, `owner_name`, `department`, `visibility`, `version`, `status`, `*_count`, `created_at`, `updated_at`, `published_at`, `archived_at`, `iteration_note`, `iteration_workspace` | 沿用现有列 | 语义沿用 009；`visibility` 复用 global/department/targeted（personal 对 site_skill 不可发布） |

新增约束：

```sql
-- 0053_asset_site_skill.sql（编号按当时最新迁移顺延）
ALTER TABLE auth.asset DROP CONSTRAINT asset_type_check;
ALTER TABLE auth.asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('skill', 'site_skill', 'mcp', 'knowledge_base'));

ALTER TABLE auth.asset ADD COLUMN site_id text;

CREATE UNIQUE INDEX asset_site_skill_active_site_id
  ON auth.asset (site_id)
  WHERE type = 'site_skill'
    AND status IN ('in_review', 'pending_tech', 'published', 'iterating', 'offline');

-- 注释与 down.sql：DROP INDEX / DROP COLUMN / 还原旧 asset_type_check
```

规则：

- `draft` 不参与唯一索引（允许作者对同一系统做多份试验草稿）；
- 提交审核、迭代提交、发布、重新上线前做应用层 `site_id` 冲突检查（排除自身），冲突返回 `site_id_conflict`（409）；部分唯一索引作为并发兜底；
- `archived` 从索引条件下消失，释放 `site_id` 供后续新资产使用；
- `site_id` 创建后不可变：迭代提交时 frontmatter `id` 必须等于资产 `site_id`，否则 `site_id_immutable`。

### 1.2 Site Skill Document（站点技能文档）

资产内容目录中固定文件名为 `SKILL.md`，Markdown 格式：

```yaml
---
id: <site_id>               # 必须匹配 [a-z0-9_-]+
name: <显示名称>
entry_urls: [<url>, ...]    # http/https 绝对 URL 字符串数组；其余列表字段允许空数组
page_fingerprint: [<文本>, ...]
auth_signals: [<文本>, ...]
forbidden: [<规则>, ...]
writes: [<“按钮「X」→ save_record”>, ...]
---
<自由正文：字段语义对照、常见流程、禁止事项、降级策略>
```

- 唯一校验器：`packages/opencode/src/server/openhive/browser-site-skill.ts` 的 `parseSiteSkill(content, expectedId?)`；序列化/反序列化不改写正文；`entry_urls` 仅接受 `http/https` 绝对 URL，其余列表字段沿用现有规则允许空数组。
- 大小上限：`SITE_SKILL_MAX_BYTES = 64 * 1024`，草稿创建、提交审核、提交迭代、技术发布、重新上线共用同一常量。
- 资产元数据中的 `name/description/category/visibility` 仍由作者表单提供（`name` 为资产显示名；`list_systems` 返回 frontmatter `name` 与 `id`，与现行站点技能列表口径一致）。

### 1.3 Site Skill Source（运行时解析结果）

| 字段 | 来源 | 说明 |
|---|---|---|
| `system` / `id` | 资产 `site_id`（与 frontmatter `id` 校验一致） | `list_systems` 的 `id`、`get_site_skill(system)` 的键 |
| `name` | frontmatter `name` | `list_systems` 的显示名 |
| `content` | 发布目录 `SKILL.md` 原文 | `get_site_skill` 返回，不裁剪 |
| `_site_skill` 子集 | `entry_urls/page_fingerprint/auth_signals/forbidden/writes` | 随 `open_page` / 写工具派发到桥；字段与 028 现行一致 |
| `source`（内部） | `asset` 或 `legacy` | 仅日志/告警区分，不进入工具返回 |

## 2. 存储布局

| 状态 | 路径（`<assets>` = `OPENHIVE_ASSETS_ROOT`） | 说明 |
|---|---|---|
| 草稿 | `<assets>/draft/<assetId>/SKILL.md` | 复用 `draftDirectory()`；`site_skill` 不建项目 `.opencode/skill` 链接 |
| 审核中/待技术发布 | `<assets>/pending/<assetId>/SKILL.md` | 复用 `pendingDirectory()` |
| 已发布 · global | `<assets>/global/site-skills/<assetId>/SKILL.md` | `publishDirectory(root,'site_skill',{visibility:'global'},assetId)` |
| 已发布 · department | `<assets>/dept/<department>/site-skills/<assetId>/SKILL.md` | 同 `publishDirectory` |
| 已发布 · targeted | `<assets>/targeted/site-skills/<assetId>/SKILL.md` | 同 `publishDirectory` |
| 已下线 | 仍留在发布目录（不搬目录） | 由运行时状态过滤排除 |
| 已归档 | `<assets>/archive/<assetId>/SKILL.md` | 复用 `archiveDirectory()` |
| 迭代工作副本 | `<workspace>/<userId>/<projectId>/.openhive/iterations/<assetId>/SKILL.md` | 复用 `iterationWorkspaceDirectory`；不进入内核 skill 扫描根 |

Legacy（迁移过渡）：

| 来源 | 路径 | 规则 |
|---|---|---|
| 旧文件 | `${OPENHIVE_SYSTEM_SKILLS_ROOT:-<assets>/system/skills}/browser-automation/sites/<id>.md` | 仅当 `OPENHIVE_SITE_SKILL_LEGACY_FILES` 开启（MVP 默认开）且资产库无该 `site_id` 的已发布/迭代资产时兜底读取；记录 legacy 告警 |

## 3. 状态与流转

复用 `SKILL_TRANSITIONS`（`packages/asset-service/src/lifecycle.ts`），`site_skill` 与 `skill` 共用：

| 动作 | 从 → 到 | 触发者 | 站点技能校验（在文件步骤/写库之前） |
|---|---|---|---|
| `submit_review` | draft → in_review | 作者 | `siteSkillGate` 校验 `draft/<id>/SKILL.md`；解析 `id === asset.siteId`；活跃 `site_id` 冲突检查（排除自身） |
| `approve_business` | in_review → pending_tech | 业务审核员 | 无（人工核对） |
| `reject_business` | in_review → draft | 业务审核员 | 无（沿用，需理由） |
| `publish_tech` | pending_tech → published | 系统管理员 | `siteSkillGate` 校验 `pending/<id>/SKILL.md`；`id === asset.siteId`；冲突检查；发布目录移到 `site-skills` |
| `start_iteration` | published → iterating | 作者 | 沿用；复制发布目录到工作副本（旧发布目录继续可用） |
| `submit_iteration` | iterating → iterating | 作者 | `siteSkillGate` 校验工作副本；`id === asset.siteId`（不可改）；冲突检查（排除自身） |
| `abort_iteration` | iterating → published | 作者/系统管理员 | 无；删 pending、清迭代记录、保留旧发布目录 |
| `publish_iteration` | iterating → published | 系统管理员 | `siteSkillGate` 校验 `pending/<id>/SKILL.md`；`id === asset.siteId`；冲突检查（排除自身）；替换发布目录 |
| `take_offline` | published → offline | 系统管理员 | 元数据 offline；不搬目录；运行时立即不可见 |
| `bring_online` | offline → published | 作者/系统管理员 | `siteSkillGate` 校验发布目录内容；`id === asset.siteId`；冲突检查（排除自身） |
| `archive` | published/offline → archived | 系统管理员 | 搬到 archive；释放 `site_id` 占用 |

状态与运行时关系：

| 资产状态 | 运行时可见 | 读取内容 |
|---|---|---|
| `draft` / `in_review` / `pending_tech` | 否 | — |
| `published` | 是（且当前用户可读） | 发布目录 |
| `iterating` | 是（且当前用户可读） | 发布目录（旧版本；新内容仍在 pending/工作副本） |
| `offline` / `archived` | 否 | — |

## 4. 运行时可见性矩阵

运行时查询条件：`type='site_skill' AND status IN ('published','iterating') AND readableAssetCondition(viewer)`。

| 可见范围 / 身份 | 结果 |
|---|---|
| `global` | 所有已登录用户可列可读可下发 |
| `department` | 仅 `auth.user.dept === asset.department` 的用户可列可读可下发 |
| `targeted` | 通过 `auth.role_resource`（`resource_type='site_skill'`, `resource_id=assetId`, perm∈read/write/review/admin）或作者本人可读；其余不可见/未找到 |
| `personal` | 发布被拒（`withPublishScope` 对非 mcp 拒绝 personal），运行时不存在 |
| 未登录 / 身份缺失 | `identity_required`（沿用浏览器 MCP 身份门） |
| 本机助手未配对/离线 | `list_systems`/`get_site_skill` 仍可读；派发浏览器工具走 028 既有错误 |

## 5. 普通 Skill 隔离约束

以下查询/入口 MUST 继续只匹配 `type='skill'`，不因新增 `site_skill` 改变：

- `packages/opencode/src/server/openhive/project-assets.ts` 的启用/自动送达（`asset.type !== "skill"` 拒绝 / 查询 `type='skill'`）；
- `packages/asset-service/src/auto-delivery.ts`（`auth.asset.type = 'skill'`）；
- `packages/opencode/src/server/openhive/skill-availability.ts`（`auth.asset.type = 'skill'`）；
- `packages/opencode/src/skill/index.ts`（只扫 `system/skills`、项目 `.opencode`、`skills.paths`；`site-skills` 不在这些目录）；
- `packages/opencode/src/server/openhive/assets.ts` 的普通资产中心列表（新增 `excludeTypes: ["site_skill"]`）。
