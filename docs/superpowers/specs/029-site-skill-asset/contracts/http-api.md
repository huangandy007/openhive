# HTTP API Contract · 站点技能资产化（029）

- 日期：2026-12-24
- 复用现有资产 HTTP 出口，不新增独立审核发布 API。
- 鉴权、错误体形状、分页参数沿用 `packages/opencode/src/server/openhive/assets.ts` 与 `governance-assets.ts` 现有约定（未登录 401、无权限 403、字段/形状错误 400、冲突 409）。

## 1. 草稿创建：`POST /openhive/assets/draft`

沿用现有请求体，新增 `type: "site_skill"`（缺省仍 `"skill"`；`"mcp"` 走现有分支）。

请求体（skill / site_skill）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `type` | `"skill" \| "site_skill"`（可选） | `site_skill`：源目录 `SKILL.md` 按站点技能校验，不入普通项目 skill 链接 |
| `projectId` | string | 调用者所属项目（沿用 `成员角色` 校验） |
| `skillPath` | string | 项目内相对源目录；目录边界/符号链接真身校验沿用现状 |
| `name` / `description` / `category` / `visibility` | 同现有资产表单 | 分类必须在启用的 `auth.asset_category`；`visibility` 校验沿用 |

`type=site_skill` 的额外行为：

- 源目录必须含 `SKILL.md`（文件），读取后按 `parseSiteSkill(content)` + `SITE_SKILL_MAX_BYTES` 校验；
- 源目录不能是项目根（`skillPath="."`）；源目录树内不得包含任何符号链接（复制链路整树 dereference），`SKILL.md` 真身必须仍在项目内；
- 从 frontmatter 读取 `id` 作为 `site_id`；不执行普通 skill 的保留名拦截；
- 复用 `createDraftAsset` 复制到 `<assets>/draft/<assetId>/SKILL.md`，**不**建立 `<project>/.opencode/skill/<assetId>` 链接；
- 资产元数据 `type='site_skill'`、`site_id=<frontmatter id>`、`status='draft'`；
- 普通 `skill` / `mcp` 的既有源目录边界与符号链接行为保持不变（普通 `skill` 允许项目内合法符号链接）。

响应（200）：沿用现有草稿响应，包含 `assetId`（及现有字段）。

拒绝规则与副作用：

| 条件 | 状态码 / 错误 | 副作用 |
|---|---|---|
| 源目录不存在/不是目录/无 `SKILL.md` | 400 | 零新增（不复制、不建库） |
| 站点技能 `skillPath="."`（项目根） | 400 `site_skill_invalid` | 零新增 |
| 越界 / 符号链接越界 | 403 | 零新增 |
| 站点技能源目录树内含任意符号链接 | 403 | 零新增 |
| 站点技能格式非法/缺字段/未知字段/非法 `id`/非 http/https `entry_urls`/超 64KiB | 400（消息含 `parseSiteSkill` 原因） | 零新增 |
| 分类非法/表单缺失 | 400 | 零新增 |
| 普通 skill 保留名（`type=skill` 时） | 400 `reserved_name` | 零新增 |

## 2. 作者提交审核：`POST /openhive/assets/:id/submit`

沿用现有端点，允许 `asset.type = 'site_skill'`：

- 授权检查（`authorizeTransition`）先于类型/校验；
- 对 `site_skill`：不执行普通 skill 的保留名拦截；调用 `transitionAsset` 时传入 `siteSkillGate`（opencode 侧基于 `parseSiteSkill` 的读取校验实现）；校验闸同时扫描目录树，任何符号链接（含非 `SKILL.md` 文件）均拒绝；
- 校验 `draft/<assetId>/SKILL.md`：格式合法、大小 ≤ 64KiB、frontmatter `id === asset.siteId`；活跃状态 `site_id` 冲突（排除自身）→ 409 `site_id_conflict`（错误消息包含占用资产名称/状态/id）；
- 成功状态 `in_review`、版本不变；失败时状态/版本/`pending/` 目录不变。

错误映射：

| 错误码 | HTTP | 说明 |
|---|---|---|
| `site_skill_invalid` | 400 | 站点技能解析失败/内容超限/校验闸缺失 |
| `site_id_conflict` | 409 | 活跃站点技能已占用同 `site_id` |
| `site_id_immutable` | 400 | 迭代内容改了 frontmatter `id` |
| 既有错误（`invalid_source` 等） | 沿用现有映射 | 不改变普通 skill/mcp 行为 |

## 3. 迭代三端点（作者）

沿用现有：

- `POST /openhive/assets/:id/iteration`（`start_iteration`，body `{note, projectId}`）
- `POST /openhive/assets/:id/iteration/submit`（`submit_iteration`）
- `POST /openhive/assets/:id/iteration/abort`（`abort_iteration`）

`site_skill` 行为：

- 迭代条件纳入 `site_skill`（工作副本沿用 `.openhive/iterations/<assetId>`）；
- `submit_iteration` 传入 `siteSkillGate` 校验工作副本（含整树无符号链接）；frontmatter `id !== asset.siteId` → 400 `site_id_immutable`；活跃 `site_id` 冲突（排除自身）→ 409 `site_id_conflict`；
- `abort_iteration` 沿用删除 pending、清迭代字段、保留旧发布目录；
- `start_iteration` 后运行时仍从旧发布目录读取；`publish_iteration` 后读取新版本。
- MVP 作者侧 UI 不提供站点技能迭代界面，作者通过上述既有迭代 HTTP 端点操作（M2 再补界面）。

## 4. 治理审核/发布/下线/归档：`POST /openhive/governance/assets/:id/transition`

沿用现有治理出口（`packages/opencode/src/server/openhive/governance-assets.ts`）：

- 动作白名单不变（`approve_business` / `reject_business` / `publish_tech` / `publish_iteration` / `abort_iteration` / `take_offline` / `bring_online` / `archive`）；
- `type=site_skill` 资产可被授权治理人员流转；`personal` 发布范围仍对非 mcp 拒绝（400）；
- `publish_tech` / `publish_iteration` / `bring_online` 传入 `siteSkillGate`，校验内容/大小/`id` 不可变/活跃冲突；发布目录按 `site-skills` 落盘；
- 复用现有审计、站内信、`iterationSubmitted` 计算；`site_skill` 发布后沿用现有重指/清理逻辑但**不**触碰普通项目 skill 链接（仅 `skill` 需要重指；草稿副本按现有收尾策略清理）；
- 错误映射新增 `site_skill_invalid` / `site_id_conflict` / `site_id_immutable`（状态码同 §2）。

## 5. 普通资产列表（AI 资产中心）：`GET /openhive/assets`

- 维持现有分页/搜索/分类/可见性/可读下推逻辑；
- **固定排除 `type='site_skill'`**（新增 `AssetListFilters.excludeTypes` 下推 `type not in (...)`）；即使请求 `type=site_skill`，返回空列表（不向普通资产中心暴露站点技能）；
- 普通 Skill 的草稿/迭代列表、项目技能启用/自动送达等行为零变化。

## 6. 治理资产列表：`GET /openhive/governance/assets`

- `ASSET_TYPES` 更新后，`type=site_skill` 合法并可按该类型筛选；无 `type` 时返回包含 `site_skill` 的待审/发布列表；
- 列表项/详情沿用 `AssetMetadata` 序列化，新增 `siteId` 字段（可为 null，仅 site_skill 有值）；
- 治理台 UI 的 `site_skill` 类型标签/筛选/详情摘要属 M2（`packages/app/src/governance/asset-api.ts` 的 `ASSET_TYPES` 与 `TYPE_LABELS` 同步扩展）。

## 6.1 治理台站点技能详情预览：`GET /openhive/governance/assets/:id/site-skill`

只读端点，鉴权沿用治理 `read` 权限（未登录 401；无权限 403；非 `site_skill` 400；不存在 404）。

- 候选内容目录按资产状态选择：`draft → draft/<id>`；`in_review/pending_tech → pending/<id>`；`published/offline → 发布目录`；`iterating → 优先 pending/<id>，缺失则回退旧发布目录`；`archived → archive/<id>`；
- 读取 `SKILL.md` 前 `lstat` 拒绝符号链接/非普通文件，并按 `SITE_SKILL_MAX_BYTES` 预检大小；内容经 `parseSiteSkill` 解析（唯一规则来源）；
- 成功 200 返回 `siteId/id/name/entry_urls/page_fingerprint/auth_signals/forbidden/writes/body`；内容缺失 409；内容非法/超限 400 `site_skill_invalid`；读取失败消息不泄露绝对路径（细节只记服务端日志）。

## 7. 前端作者提交入口

- 复用 `packages/app/src/project/capability-submit-dialog.tsx` 与 `capability-action-api.ts`：
  - 增加站点技能提交入口/类型选择；`site_skill` 模式允许填写项目内相对源目录 `skillPath`（表单校验非空、仍由服务端做边界与格式校验）；
  - `入库入参` 增加可选 `type?: "skill" | "site_skill"` 并原样传给 `POST /openhive/assets/draft`；既有普通技能提交行为不变；
  - 两段式提交中第一段草稿已建、第二段 `submit` 失败时，弹窗保留并切为「重试提交」；重试只调用 `POST /openhive/assets/:id/submit`（`existingAssetId`），不重复创建草稿；
  - 站点技能入口禁止切回普通技能（无 `skillPath` 会形成不可提交的死胡同）；
  - MVP 不新建在线编辑器；驳回草稿复用入口、站点技能迭代作者界面与治理台详情/筛选 UI 属 M2（治理台详情/筛选已随本分支先行实现）。
