# Implementation Plan: 站点技能资产化

**Branch**: `029-site-skill-asset` | **Date**: 2026-12-24 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/029-site-skill-asset/spec.md`（已澄清）

## Summary

把浏览器自动化的站点技能（site skill）纳入现有 AI 资产管理：新增独立资产类型 `site_skill`，复用现有 7 状态生命周期、双关审核、存储布局、可见性授权与治理 HTTP API；将 `browser-site-skill` 的站点技能读取改为「已发布/迭代中 + 当前用户可读」的资产来源，并保留 MVP 过渡期 legacy 文件回退。**不改**普通 Skill 的启用/自动送达/内核扫描，**不改**本机助手协议与 `_site_skill` 字段，**不新建**审核流或在线编辑器。

已确认的 MVP 边界（见 `spec.md` Clarifications）：

- **MVP** = P1 后端闭环（US1–US3 + legacy 过渡）：`site_skill` 类型/迁移/存储、生命周期校验、发布/迭代/下线/归档实时生效、运行时 resolver 与可见性、现有项目技能提交入口增加站点技能类型选项、治理审核通过现有资产/治理 HTTP API 完成、默认开启 legacy 回退。
- **M2** = 治理台站点技能 UI（US4）、存量迁移导入与清理（US5）、真栈全流程验收。
- 普通 AI 资产中心不展示 `site_skill`；`site_skill` 仅在治理台/审核管理列表与浏览器站点技能运行时出现。

## Technical Context

**Language/Version**: TypeScript（Bun 1.4.4；SolidJS 1.9.10 前端；Hono / Effect HTTP 服务端）

**Primary Dependencies**: 复用仓库既有依赖：`drizzle-orm`（PG/PGlite）、`@opencode-ai/asset-service`、`@opencode-ai/auth`、`@modelcontextprotocol/sdk`、`gray-matter`（opencode 已有）、`solid-js`、现有资产治理/前端 API 客户端。

**Storage**: PostgreSQL `auth.asset`（新增 `site_id` 列与部分唯一索引，新增 `site_skill` 类型约束）+ 共享资产根目录（`OPENHIVE_ASSETS_ROOT` 下 `draft/`、`pending/`、`global|dept|targeted/site-skills/`、`archive/`）；legacy 过渡读取 `OPENHIVE_SYSTEM_SKILLS_ROOT/browser-automation/sites/<id>.md`。

**Testing**: `bun test`（各受影响 package 内运行并带 `timeout`）；PGlite + 临时资产根夹具；happy-dom 组件测试；真栈 Playwright/HTTP 验收。

**Target Platform**: 内网部署的 openhive Web 服务（Linux/Windows 开发环境均可运行测试）；浏览器自动化用户终端在 028 范围不变。

**Project Type**: Bun monorepo（后端内核 `packages/opencode` + 资产服务 `packages/asset-service` + 认证/迁移 `packages/auth` + 前端 `packages/app`）。

**Performance Goals**:
- 运行时站点技能列表/读取按请求实时读取 PG 与发布文件，发布/迭代/下线后下一次工具调用生效（不重启内核）；
- 单站点技能文件受 64 KiB 上限约束；列表/派发不引入额外缓存同步机制。

**Constraints**:
- 最小化上游合并冲突：改动集中在 fork 自有模块；不修改上游核心 `sql.ts` / 内核 skill 扫描逻辑（`packages/opencode/src/skill/index.ts` 不改）；
- 不修改 028 本机助手协议、`_site_skill` 下发字段、桥侧 `forbidden_action`、写前确认卡；
- 站点技能校验规则唯一来源：`browser-site-skill.ts` 的 `parseSiteSkill`，asset-service 通过注入式 `SiteSkillGate` 复用（与现有 `ingestGate` 同模式）；
- 复用现有 `readableAssetCondition` / `publishDirectory` / `SKILL_TRANSITIONS` / `transitionAsset` / `createDraftAsset` / HTTP 出口，不新建平行实现。

**Scale/Scope**:
- 站点技能数量级为十来个内网/专网业务系统；资产规模沿用现有资产库；
- MVP 覆盖后端模型、生命周期、运行时解析、作者提交入口与 legacy 过渡；治理台 UI 与迁移清理为 M2。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原则/约束 | 检查结论 |
|---|---|
| I. 最小化上游合并冲突 | 通过：不改 `sql.ts`、不改内核 skill 扫描、不改桥协议；修改均为 fork 自有模块（asset-service、opencode/server/openhive、app 已有资产/能力面板） |
| II. 品牌化走配置 | 通过：legacy 过渡用 env `OPENHIVE_SITE_SKILL_LEGACY_FILES`，不硬编码环境值 |
| III. 物理隔离优先 | 通过：站点技能存储位于资产共享根、按资产可见范围目录布局；运行时通过 PG 可见性判据过滤；不新增绕过隔离的路径 |
| IV. 权限下沉到执行层 | 通过：`list_systems`/`get_site_skill`/`_site_skill` 在服务端 MCP 中继按 `readableAssetCondition(viewer)` 过滤；前端不承担权限判断 |
| V. 侵入是「加」不是「改」 | 通过：新增迁移/类型分支/来源层模块；复用并参数化现有 `createDraftAsset`、`transitionAsset`、`prepareStorageStep` 逻辑；不重写核心模块 |
| 质量门禁 | 计划要求：受影响 package `bun test`、typecheck、oxlint 0 error；PGlite/临时资产根隔离测试；TDD 红绿变异记录 |

**Post-Phase 1 re-check**: 设计产物（`research.md` / `data-model.md` / `contracts/` / `quickstart.md`）仍满足以上全部原则；无违反项。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/029-site-skill-asset/
├── plan.md              # 本文件
├── spec.md              # 澄清后的功能规格
├── research.md          # Phase 0 决策与复用盘点
├── data-model.md        # Phase 1 数据模型/状态/可见性矩阵
├── quickstart.md        # 验证场景与命令
├── contracts/
│   ├── http-api.md      # 资产/治理 HTTP 出口契约（site_skill 适配）
│   └── runtime-site-skill.md # 运行时来源/MCP 工具/legacy 回退契约
└── checklists/
    └── requirements.md
```

### Source Code（沿用现有仓库结构，按接缝改动）

```text
packages/auth/src/migrations/
├── 0053_asset_site_skill.sql          # 新增：asset_type_check 加 site_skill；site_id 列 + 部分唯一索引
└── 0053_asset_site_skill.down.sql     # 回滚

packages/asset-service/src/
├── metadata.ts                        # ASSET_TYPES 加 site_skill；AssetMetadata 加 siteId；标签/校验
├── asset.ts                           # COLUMNS/toMetadata/insertAsset 加 site_id；listAssets 支持 excludeTypes；活跃 site_id 冲突查询
├── storage.ts                         # ASSET_TYPE_DIRS 加 site_skill: "site-skills"
├── site-skill-gate.ts                 # 新增（纯接口/错误类型）：SiteSkillGate、site_id 冲突判定辅助
├── lifecycle.ts                       # 复用 SKILL_TRANSITIONS；TransitionErrorCode 加 site_skill_invalid / site_id_conflict / site_id_immutable
├── service.ts                         # createDraftAsset 支持 type/siteId（site_skill 不建项目链接）；transitionAsset 放行 site_skill、迭代条件、注入 siteSkillGate 校验与冲突检查；发布/迭代/上线校验
├── auto-delivery.ts                   # 不改（保持 type='skill'）；补回归测试
└── governance.ts                      # 保持只处理普通 skill；更新 TransitionErrorCode 映射（不误放行）

packages/opencode/src/server/openhive/
├── browser-site-skill.ts              # 保留 parseSiteSkill/isValidSiteSkillId/SITE_SKILL_FIELDS/大小上限；legacy 文件读取保留作过渡/兼容导出
├── browser-site-skill-source.ts       # 新增：资产 resolver（published/iterating + readableAssetCondition + 发布目录 + legacy 回退 + 告警）
├── browser-mcp-server.ts              # BrowserMcpDeps.siteSkills 注入；list_systems/get_site_skill/dispatchedSiteSkill 走同一 resolver + viewer
├── browser-relay-http.ts              # createLayer 中用 OpenhivePg 构造 resolver 并注入；BrowserRelayHttpOptions 加 siteSkills（测试注入）
├── assets.ts                          # POST /assets/draft 支持 type=site_skill；handleSubmit/handleIteration 放行并注入 siteSkillGate；普通资产中心列表 excludeTypes:["site_skill"]；错误映射
├── governance-assets.ts               # 治理 API 支持 site_skill（类型筛选天然支持）；handleTransition 注入 siteSkillGate；错误映射；发布范围 personal 拒绝沿用
├── project-assets.ts                  # 不改（仅回归测试确认 site_skill 不可启用/不自动送达）
├── skill-availability.ts              # 不改（type='skill' 回归）
└── access.ts                          # 不改（系统技能 browser-automation 保持原样）

packages/app/src/
├── project/capability-submit-dialog.tsx  # 复用现有提交弹窗：增加站点技能类型/入口与项目内源目录输入（MVP）
├── project/capability-action-api.ts      # 入库入参增加可选 type；透传 POST /assets/draft
├── project/capability-panel.tsx          # 提供“提交站点技能”入口（复用同一弹窗；不新建页面/编辑器）
├── ai-assets/asset-catalog-api.ts / filter.ts / asset-nav.tsx / asset-visual.ts / card-meta.ts
│                                     # 适配 ASSET_TYPES 新增值：普通 AI 资产中心类型导航/解析排除 site_skill
├── governance/asset-api.ts / asset-governance.tsx # M2：site_skill 类型标签/筛选/详情摘要（MVP 先保证类型闭集同步与编译）
└── ... 现有测试       # 新增/更新组件与 API 测试
```

其他测试文件：`packages/asset-service/src/*.test.ts`、`packages/opencode/test/server/openhive-*.test.ts`、`packages/opencode/test/browser-automation/site-skill*.test.ts`、`packages/app/src/**/*.test.tsx`。仓库根 `bun test` 不在门禁内。

**Structure Decision**：沿用现有 Bun monorepo 分层——数据模型/生命周期/存储放在已有 `asset-service`，身份/迁移放在 `auth`，HTTP 出口/运行时/MCP 放在 `opencode/server/openhive` 既有文件，提交与展示放在 `app` 既有能力面板/资产中心/治理台模块；不新建第二套资产服务或站点技能独立框架。

## 复用与适配清单（防重复造轮子）

| 能力 | 复用点 | 适配方式 |
|---|---|---|
| 7 状态生命周期 | `asset-service/lifecycle.ts` `SKILL_TRANSITIONS`、`service.ts` `transitionAsset` | `site_skill` 直接走同一状态机；只新增 type 放行、迭代条件与校验闸 |
| 审核角色/权限/通知 | `review.ts`、`notify.ts`、`governance-assets.ts` 授权映射 | 不改规则；`governance-assets.ts` 天然按 `asset.type` 合成授权行，`site_skill` 自动适用 |
| 可见性 | `readable-sql.ts` `readableAssetCondition` / `canReadAsset` | resolver 直接复用 SQL 条件 + 状态过滤，不另写规则 |
| 草稿/发布/归档目录 | `storage.ts` `draftDirectory`/`pendingDirectory`/`publishDirectory`/`archiveDirectory`/`replaceDirectory` | 类型目录增加 `site-skills`；草稿复制复用 `createDraftAsset` 并将普通 skill 链接分支隔离 |
| 站点技能格式校验 | `browser-site-skill.ts` `parseSiteSkill` | 保持唯一；通过注入式 `siteSkillGate` 供 asset-service 调用，避免跨包反向依赖/复制规则 |
| 站点技能 legacy 读取 | `browser-site-skill.ts` `listSystems`/`getSiteSkill`/`loadSiteSkillDocument` | 保留作为 legacy 读取实现；资产 resolver 优先资产、开关开启才回退 |
| 浏览器 MCP 工具与派发 | `browser-mcp-server.ts` 的 `list_systems`/`get_site_skill`/`dispatchedSiteSkill`；`browser-relay-http.ts` 依赖注入 | 只换数据来源为 resolver，工具返回形状与 `_site_skill` 5 字段不变 |
| 资产审核/发布 HTTP API | `assets.ts`（作者动作）、`governance-assets.ts`（治理动作） | 支持 `site_skill` 类型、校验闸与错误码，不新增审核流/接口 |
| 作者提交弹窗 | `capability-submit-dialog.tsx`、`capability-action-api.ts` | 增加站点技能类型选项/入口和源目录输入，复用两段式入库并提交 |
| 资产中心/治理台 | `ai-assets/*`、`governance/asset-api.ts`/`asset-governance.tsx` | 普通资产中心排除 `site_skill`；治理台（M2）增加类型标签/筛选/详情摘要 |

## 实施阶段（先红后绿，逐阶段门禁）

### 阶段 A：数据模型、存储与生命周期（`auth` + `asset-service`）

1. 迁移 `0053_asset_site_skill.sql/.down.sql`：扩展 `asset_type_check`、增加 `site_id` 列、部分唯一索引（活跃状态含 `offline`，`archived` 释放）；补中文注释。
2. `metadata.ts`：`ASSET_TYPES` 加 `site_skill`、`ASSET_TYPE_LABELS` 加「站点技能」、`AssetMetadata` 加 `siteId`（null/string）及校验；同步 `asset.test.ts` 的表约束防漂移与夹具。
3. `asset.ts`：`COLUMNS`/`toMetadata`/`insertAsset` 写入 `site_id`；新增 `activeSiteSkillConflict(db, siteId, excludeAssetId)`（或等价查询）；`AssetListFilters` 增加 `excludeTypes`，`assetConditions` 下推 `type not in (...)`。
4. `storage.ts`：`ASSET_TYPE_DIRS.site_skill = "site-skills"`；验证 `publishDirectory` 行为（global/dept/targeted）。
5. `service.ts`：
   - `createDraftAsset` 参数化 `type`/`siteId`（默认 skill 兼容）：`site_skill` 跳过 `linkSkill`/`unlinkSkill`，保留复制/回滚；
   - `transitionAsset` 放行 `site_skill`；`迭代` 条件纳入 `site_skill`；`TransitionAssetInput` 增加 `siteSkillGate`；在 `submit_review`/`submit_iteration`/`publish_tech`/`publish_iteration`/`bring_online` 的文件步骤/写库之前调用 gate 并检查 `site_id` 唯一（排除自身）与 `id` 不可变；
   - `prepareStorageStep` 发布收尾仅对 `type='skill'` 重指项目技能链接（`site_skill` 仅按现有策略清理草稿副本）；
   - `withPublishScope` 继续拒绝 personal 非 mcp；错误码新增并映射。
6. 测试：metadata/storage/lifecycle/service/API 相关测试先写红后实现；断言发布/归档目录、冲突、迭代、回滚、普通 skill 回归。

### 阶段 B：运行时资产来源与 MCP 接线（`opencode`）

1. `browser-site-skill.ts`：导出 `SITE_SKILL_MAX_BYTES = 64 * 1024`；在 `parseSiteSkill` 旁提供大小校验（或 `parseSiteSkill` 可选/调用处统一检查，保持现有测试兼容）；保留 legacy 读取函数。
2. 新增 `browser-site-skill-source.ts`：
   - 资产查询：`type='site_skill'`、`status IN ('published','iterating')`、`readableAssetCondition(viewer)`；按 `publishDirectory(...,'site_skill',...)` 读 `SKILL.md` 并用 `parseSiteSkill` 复核；
   - `viewer`：由 `userId` 查 `auth.user.dept`（复用 `assets.ts 取部门` 的 SQL 模式）；
   - legacy 回退逻辑（`OPENHIVE_SITE_SKILL_LEGACY_FILES` 默认开，`"0"` 关；资产存在但坏不回落；告警通过可注入 logger）；
   - 三个方法 `listSystems(viewer)` / `getSiteSkill(viewer, system)` / `loadSiteSkillDocument(viewer, system)`，失败隔离/fail-open 口径按 `contracts/runtime-site-skill.md`。
3. `browser-mcp-server.ts`：`BrowserMcpDeps.siteSkills?: SiteSkillSource`；无注入时保持现有 legacy 行为（兼容 028 测试）；三个调用点统一走 resolver（有注入用注入，否则 legacy）；身份/会话门顺序不变；`_site_skill` 5 字段不变。
4. `browser-relay-http.ts`：`BrowserRelayHttpOptions` 增加 `siteSkills`；`createLayer` 用 `OpenhivePg` 惰性构造资产 resolver 并注入 `startBrowserRelayHttp` → `createBrowserMcpServer`（测试可通过 `options.siteSkills` 注入 fake/PGlite）。
5. 测试：resolver 单元/集成（PGlite + 临时资产根）覆盖状态过滤、可见性、迭代旧/新版本、下线/归档、legacy 优先级与关闭、文件损坏 fail-open；MCP 工具与派发一致性；既有 028 `site-skill.test.ts` / `relay-tools.test.ts` / `relay-write.test.ts` 回归。

### 阶段 C：作者提交、HTTP 出口与普通资产中心隔离（`opencode` + `app`）

1. `assets.ts`：
   - `handleCreateDraft` 接受 `type=site_skill`：先做现有目录边界/真身校验，再读 `SKILL.md` 用 `parseSiteSkill` + 大小上限校验；跳过普通 skill 保留名拦截；`createDraftAsset({type:'site_skill', siteId, ...})`；失败零副作用；
   - `handleSubmit` / `handleIteration` 放行 `site_skill`，向 `transitionAsset` 注入真实 `siteSkillGate`（读取目标目录 `SKILL.md` 并调用 `parseSiteSkill` 与大小检查）；跳过普通 skill 的保留名拦截；
   - `handleList`（普通 AI 资产中心）固定传 `excludeTypes:["site_skill"]`；
   - 错误映射补全新错误码。
2. `governance-assets.ts`：`handleTransition` 注入 `siteSkillGate`；错误映射补新码；确认 `personal` 拒绝、targeted 授权、审计/通知复用；其余无需类型白名单改动（`ASSET_TYPES` 自动包含）。
3. `asset-service/governance.ts`（治理 MCP）：保持 skill-only 语义，补错误映射/测试确认 `site_skill` 不走该工具；MVP 审核发布继续走 HTTP API。
4. 前端（MVP 必需）：
   - `capability-submit-dialog.tsx` 增加站点技能入口/类型选项与项目内相对源目录输入（复用现有表单校验/两段式提交）；`capability-action-api.ts` 入库入参透传 `type`；
   - `capability-panel.tsx` 提供「提交站点技能」入口（复用弹窗，不新建页面/编辑器）；
   - `ai-assets/*` 适配 `ASSET_TYPES` 新值并确保普通资产中心不展示 `site_skill`（服务端已过滤 + 前端类型导航排除/图标兜底）；
   - 测试：提交弹窗站点技能路径、普通技能回归、普通资产中心排除。
5. 测试：HTTP 出口用例（draft/submit/iteration/transition/error codes）、普通列表排除、治理 API 支持；`packages/app` 组件测试与 typecheck。

### 阶段 D：M2 治理台 UI、存量迁移与真栈验收

1. 治理台 UI（`governance/asset-api.ts`、`asset-governance.tsx` 等）：增加 `site_skill` 类型标签/筛选；详情展示 `siteId`、frontmatter 五类字段摘要与正文预览；审核/发布/下线按钮复用现有动作；冲突错误展示。
2. 迁移：将现有 `skills/browser-automation/sites/*.md` 经草稿/审核/发布导入资产库（可通过管理员 API/导入脚本创建草稿），确认与 legacy 一致；清理旧目录并设置 `OPENHIVE_SITE_SKILL_LEGACY_FILES=0`（M2 收尾后移除 legacy 读取代码）。
3. 真栈验收按 `quickstart.md` §5 全量执行并记录结果/缺口。

## Migration & Rollout

1. 部署含 `0053_asset_site_skill` 迁移与后端/前端（MVP）的版本；默认 legacy 回退开启，现有 `systemSkillsRoot/browser-automation/sites/*.md` 继续可用。
2. 管理员按现有资产/治理 API（或 M2 UI）创建站点技能草稿 → 审核 → 发布；发布后的资产按 `site-skills` 目录投影，运行时下一次工具调用即生效。
3. 存量站点技能逐个导入并发布后，核对资产版行为（`list_systems` / `get_site_skill` / `_site_skill` 一致）；将 `OPENHIVE_SITE_SKILL_LEGACY_FILES=0` 并清空旧 `sites/` 目录；后续移除 legacy 读取分支（只保留仓库模板/导入来源说明）。
4. 迁移失败/回滚：保留旧目录直到验证通过；数据库 down 迁移需先处理 `site_skill` 行（回滚前导出/清理），避免类型约束回退失败。

## Risks & Mitigations

| 风险 | 应对 |
|---|---|
| `asset-service` 无法直接引用 `parseSiteSkill` 导致规则复制 | 采用注入式 `SiteSkillGate`（沿用 `ingestGate` 模式）；测试断言缺失 gate fail-closed、非法内容拒绝 |
| `AssetMetadata` 新增 `siteId` 影响既有测试夹具 | 统一更新 asset-service 测试夹具与防漂移断言；`toMetadata` 对普通资产返回 `siteId: null`，保持行为显式 |
| 活跃 `site_id` 并发冲突 | 应用层预检 + DB 部分唯一索引双保险；映射唯一约束冲突到 `site_id_conflict` |
| 普通 Skill 消费面误收 `site_skill` | 依赖现有 `type='skill'` 过滤，并新增回归测试钉住普通资产中心/启用/自动送达/内核扫描均不出现 |
| 运行时 resolver 可见性漂移 | 复用 `readableAssetCondition` + 状态 `published/iterating`；列表/读取/派发三处同一 resolver 单测同时断言 |
| legacy/资产双来源产生旧版本覆盖新版本 | 明确资产优先；存在资产记录但文件损坏时告警且不回落；开关可一键关闭；M2 清理并移除 fallback |
| `iterating` 期间系统消失 | 运行时状态集合显式含 `iterating` 且读取发布目录（旧版）；测试覆盖 publish_iteration/abort_iteration |
| 前端 `AssetType` 联合新增导致类型/UI 地图缺项 | 全仓 typecheck 暴露；按「普通资产中心排除 + 治理台展示」补齐地图，不改变普通资产中心入口 |
| 旧文件导入期间同 id 资产与文件内容不一致 | 导入审核发布前 legacy 仍生效；发布后资产优先并记录冲突告警，验收确认一致 |

## Complexity Tracking

无 Constitution Check 违反项，无需额外复杂度豁免。所有新增均为最小接缝（一个迁移、一个新资产类型、一个注入式校验闸、一个运行时来源层），其余通过复用/参数化现有资产服务与浏览器 MCP 接线完成。
