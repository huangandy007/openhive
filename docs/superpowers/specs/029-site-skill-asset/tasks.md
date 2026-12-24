---
description: "Task list for 站点技能资产化（029）"
---

# Tasks: 站点技能资产化

**Input**: Design documents from `docs/superpowers/specs/029-site-skill-asset/`
**Prerequisites**: `plan.md`、`spec.md`（澄清后）、`research.md`、`data-model.md`、`contracts/`、`quickstart.md`
**Tests**: 本 feature 强制 TDD（见 `spec.md` Test-First Contract）。每条任务 MUST 先写会红的用例（用例标题含对应 `FR-NNN`），再实现到绿，并做一次变异验证；根目录 `bun test` 禁止，测试在受影响 package 内带 `timeout` 运行。

**Organization**: 按 user story 分组。MVP = US1–US3 + legacy 过渡 + 现有提交入口；US4（治理台 UI）与 US5（存量迁移清理）为 M2，不阻塞 MVP 验收。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 不同文件、无未完成依赖，可并行
- **[Story]**: 所属用户故事（US1–US5）；Setup/Foundational/Polish 不带 story 标签
- 每条任务含：精确文件路径、明确入参/出参、TDD 验证命令

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: 数据库迁移是全部实现的前置。

- [ ] T001 新增 `auth.asset` 站点技能迁移：在 `packages/auth/src/migrations/0053_asset_site_skill.sql` 与 `0053_asset_site_skill.down.sql` 中把 `asset_type_check` 扩展为含 `'site_skill'`、新增 `site_id text` 列与部分唯一索引 `asset_site_skill_active_site_id`（条件 `type='site_skill' AND status IN ('in_review','pending_tech','published','iterating','offline')`，`archived` 释放），补中文注释。入参：现有 `0052_browser_bridge` 之后的迁移编号与 `0009_asset.sql` 约定；出参：迁移文件可在 PGlite 上执行/回滚且约束生效。验证：`cd packages/auth && timeout 120 bun test`（或迁移测试）先红后绿，并确认 `asset.test.ts` 防漂移断言通过。

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: 所有用户故事共用的类型、模型、存储与校验契约。
**CRITICAL**: 不完成本阶段，US1–US5 均不得开始实现。

- [ ] T002 [P] 扩展资产模型/元数据/存储与筛选：修改 `packages/asset-service/src/metadata.ts`（`ASSET_TYPES` 加 `site_skill`、`ASSET_TYPE_LABELS` 加「站点技能」、`AssetMetadata` 加 `siteId: string | null` 及必要校验）、`packages/asset-service/src/asset.ts`（`COLUMNS`/`toMetadata`/`insertAsset` 读写 `site_id`；新增活跃 `site_id` 冲突查询；`AssetListFilters` 增 `excludeTypes` 并下推 `type not in (...)`）、`packages/asset-service/src/storage.ts`（`ASSET_TYPE_DIRS.site_skill = "site-skills"`），同步更新 `packages/asset-service/src/*.test.ts` 夹具。入参：T001 表结构；出参：导出类型/查询/目录映射。验证：先写带 `FR-001/FR-003/FR-009` 红用例，再跑 `cd packages/asset-service && timeout 240 bun test src/metadata.test.ts src/asset.test.ts src/storage.test.ts` 至绿。

- [ ] T003 [P] 站点技能校验上限与注入闸契约：在 `packages/opencode/src/server/openhive/browser-site-skill.ts` 导出 `SITE_SKILL_MAX_BYTES = 64 * 1024`（并在解析/读取校验处使用，保持现有 `parseSiteSkill` 规则唯一）；新增 `packages/asset-service/src/site-skill-gate.ts` 定义 `SiteSkillGate`（`inspect(dir): Promise<{ok:true; siteId:string} | {ok:false; problems: readonly string[]}>`）与输入/错误类型；不改 asset-service→opencode 依赖方向。入参：现有 `parseSiteSkill` 与 `ingest-gate.ts` 风格；出参：可被调用方注入的校验闸类型 + 大小上限常量。验证：先写 `FR-002/FR-004` 红用例（超 64KiB/非法 frontmatter/缺 gate 类型断言），跑 `cd packages/opencode && timeout 180 bun test test/browser-automation/site-skill.test.ts` 与 `cd packages/asset-service && timeout 120 bun run typecheck`。

**Checkpoint**: 资产类型/存储/校验契约就绪，可开始 US1。

---

## Phase 3: User Story 1 - 作者提交站点技能并走审核发布 (Priority: P1, MVP)

**Goal**: `site_skill` 可通过草稿 → 业务审核 → 技术发布流转，并支持迭代/下线/归档；非法/冲突/改 id 被拒绝且无副作用；作者可通过现有项目技能提交入口提交草稿。
**Independent Test**: PGlite + 临时资产根 + 测试用户走 `POST /openhive/assets/draft` → `/submit` → 治理 API `approve_business`/`publish_tech`，验证目录、状态、错误码与拒绝零副作用；再走一遍迭代/下线/归档。

### Tests/Implementation for User Story 1

- [ ] T004 [US1] 让 `createDraftAsset` 支持 `site_skill`：修改 `packages/asset-service/src/service.ts` 的 `CreateDraftAssetInput` 增加可选 `type?: "skill" \| "site_skill"`、`siteId?: string`（默认行为完全兼容 skill）；`site_skill` 复制源目录到 `<assets>/draft/<id>/SKILL.md` 但**跳过** `linkSkill`/`unlinkSkill`（不建项目 `.opencode/skill` 链接），失败补偿只清理副本。入参：`db/root/sourceDirectory/type/siteId/...`；出参：`AssetMetadata`（`type='site_skill'`、`siteId` 写入、`status='draft'`）。验证：先加 `FR-006` 红用例于 `packages/asset-service/src/service.test.ts`（site_skill 无项目链接、普通 skill 仍链接），跑 `timeout 240 bun test` 至绿。

- [ ] T005 [US1] 让 `transitionAsset` 支持 `site_skill` 生命周期与校验闸：修改 `packages/asset-service/src/service.ts`（`TransitionAssetInput` 加 `siteSkillGate`；放行 `site_skill`；迭代条件纳入 `site_skill`；在 `submit_review/submit_iteration/publish_tech/publish_iteration/bring_online` 文件步骤/写库前调用 gate 校验内容与大小、`id===siteId`（迭代不一致→`site_id_immutable`）、活跃 `site_id` 冲突（排除自身→`site_id_conflict`）；gate 缺失 fail-closed）；`packages/asset-service/src/lifecycle.ts` 的 `TransitionErrorCode` 加 `site_skill_invalid`/`site_id_conflict`/`site_id_immutable`；`prepareStorageStep` 发布收尾仅对 `type='skill'` 重指项目链接；同步更新 `assets.ts`/`governance-assets.ts`/`asset-service/src/governance.ts` 的 exhaustive 错误映射。入参：`action`、`viewer`、`siteSkillGate`、现有流动输入；出参：合法流转返回更新后 `AssetMetadata`，非法/冲突在副作用前抛 `AssetTransitionError`。验证：先加 `FR-003/FR-004/FR-005/FR-007/FR-008/FR-011` 红用例于 `service.test.ts`/`lifecycle.test.ts`（缺 gate、非法内容、冲突、迭代改 id、personal 拒绝、文件/状态回滚），再跑 `cd packages/asset-service && timeout 240 bun test` 至绿。

- [ ] T006 [US1] 扩展作者 HTTP 出口 `packages/opencode/src/server/openhive/assets.ts` 支持 `site_skill`：`handleCreateDraft` 接受 `type='site_skill'`（复制前校验目录边界/真身 + 读取 `SKILL.md` 调用 `parseSiteSkill`/64KiB 上限、跳过普通 skill 保留名拦截、传 `type/siteId` 给 `createDraftAsset`）；`handleSubmit`/`handleIteration` 放行 `site_skill` 并注入真实 `siteSkillGate`（opencode 侧读取目录 `SKILL.md` 调 `parseSiteSkill`）；错误映射补齐新码。入参：HTTP 用户身份、`type/skillPath/projectId/表单字段`；出参：现有响应形状 + 新错误码（`site_skill_invalid` 400 / `site_id_conflict` 409 / `site_id_immutable` 400），拒绝零副作用。验证：先写 `FR-006/FR-007/FR-008` 红用例于 `packages/opencode/test/server/openhive-assets*.test.ts`，跑 `timeout 300 bun test` 至绿。

- [ ] T007 [US1] 扩展治理 HTTP 出口 `packages/opencode/src/server/openhive/governance-assets.ts`：`handleTransition` 向 `transitionAsset` 注入同一 `siteSkillGate`，支持 `site_skill` 的 `approve_business`/`reject_business`/`publish_tech`/`publish_iteration`/`bring_online`/下线/归档并映射新错误码；保持 `personal` 发布拒绝、`targeted` 授权与现有审计/通知/`iterationSubmitted` 复用；确认 `asset-service/src/governance.ts` 仍只处理普通 skill。入参：治理用户身份、`POST /openhive/governance/assets/:id/transition` 请求体；出参：既有流转响应 + 新错误码；发布目录按 `site-skills` 落盘。验证：先写 `FR-007/FR-008/FR-020/FR-021` 红用例于治理测试，跑 `cd packages/opencode && timeout 300 bun test test/server/openhive-governance-assets*.test.ts` 至绿。

- [ ] T008 [US1] 作者提交入口适配（MVP）：修改 `packages/app/src/project/capability-submit-dialog.tsx`、`capability-action-api.ts`、`capability-panel.tsx`，复用现有提交弹窗增加「站点技能」类型选项/入口及项目内相对源目录 `skillPath` 输入，`入库入参` 增加可选 `type` 并透传 `POST /openhive/assets/draft`；普通技能提交路径不变，不新建在线编辑器。入参：表单 `type/skillPath/name/description/category/visibility/projectId`；出参：`入库提交结果`（既有 `{assetId}`/`{error,assetId?}` 语义）。验证：先写组件/API 红用例于 `packages/app/src/project/capability-*-test.tsx`（站点技能提交传 `type=site_skill`、普通技能仍不传/默认 skill），跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/project/capability-submit-dialog.test.tsx ./src/project/capability-panel.test.tsx ./src/project/capability-action-api.test.ts` 至绿。

**Checkpoint**: US1 可独立走通草稿/审核/发布/迭代与提交入口。

---

## Phase 4: User Story 2 - 运行时按已发布资产提供站点技能 (Priority: P1, MVP)

**Goal**: `list_systems` / `get_site_skill` / `_site_skill` 统一从已发布（或 `iterating` 旧发布版本）资产解析；发布/迭代/下线/归档下一次调用即生效；legacy 回退在过渡期可用。
**Independent Test**: PGlite + 临时资产根构造多状态站点技能，经 resolver 与 MCP 工具验证列表/读取/派发字段一致，迭代发布/中止/下线/归档与文件损坏 fail-open 行为。

### Tests/Implementation for User Story 2

- [ ] T009 [US2] 新增资产来源核心 `packages/opencode/src/server/openhive/browser-site-skill-source.ts`：实现 `SiteSkillSource`（`listSystems(viewer)` / `getSiteSkill(viewer,system)` / `loadSiteSkillDocument(viewer,system)`）；查询 `auth.asset` 条件 `type='site_skill' AND status IN ('published','iterating') AND readableAssetCondition(viewer)`；按 `publishDirectory(root,'site_skill',{visibility,department}, assetId)/SKILL.md` 读取并用 `parseSiteSkill(content, site_id)` 复核；文件缺失/非法记录告警并隔离（list 跳过、get `site_skill_invalid`、load 失败；不存在/不可见 `site_skill_not_found`）；不做长期缓存。入参：`db/viewer/env/assetsRoot`；出参：`SiteSkillResult` 三方法结果。验证：先写 `FR-012/FR-013/FR-014/FR-016/FR-017` 红用例于 `packages/opencode/test/browser-automation/site-skill-source.test.ts`（PGlite + 临时根：状态过滤、`iterating` 旧版、publish_iteration/abort、文件损坏），跑 `timeout 300 bun test` 至绿。

- [ ] T010 [US2] 在 `browser-site-skill-source.ts` 加 legacy 过渡回退：读取 `OPENHIVE_SITE_SKILL_LEGACY_FILES`（MVP 默认开、仅显式 `"0"` 关）；资产库存在同 `site_id` 的已发布/迭代记录时资产优先且坏资产不回落旧文件；资产库无该 `site_id` 且开关开启时复用 `browser-site-skill.ts` 现有 legacy 文件读取（`systemSkillsRoot/browser-automation/sites/<id>.md`）并记录 legacy/冲突告警；list 合并 legacy 中未出现的 id；开关关闭时 legacy 不可读。入参：`env` 开关、资产查询结果、legacy 目录；出参：list/get/load 同上 + 可注入告警日志。验证：先写 `FR-022` 红用例（资产优先、仅 legacy、`"0"` 关闭、坏资产不回落、list 合并）于 `site-skill-source.test.ts`，跑至绿。

- [ ] T011 [US2] 接线浏览器 MCP 与中继：修改 `packages/opencode/src/server/openhive/browser-mcp-server.ts`（`BrowserMcpDeps` 加 `siteSkills?: SiteSkillSource`；`list_systems`/`get_site_skill`/`dispatchedSiteSkill` 统一使用 resolver 并以可信 `identity.userId` 构造 viewer+部门；未注入时保持 legacy 默认行为兼容 028 测试；`_site_skill` 仍仅 5 字段；身份/会话门与 `not_paired`/`bridge_offline` 顺序不变）与 `browser-relay-http.ts`（`createLayer` 用 `OpenhivePg` 惰性构造 resolver 注入 `startBrowserRelayHttp`/`createBrowserMcpServer`，选项可测试注入）。入参：身份门后的 `userId`、系统 id、环境；出参：与 028 相同的 MCP JSON/错误形状。验证：先写 `FR-012/FR-013/FR-014/FR-016/FR-018` 红用例（工具读取与派发一致、未注入保持 legacy、未配对/离线行为不变），跑 `cd packages/opencode && timeout 300 bun test test/browser-automation` 至绿。

**Checkpoint**: US2 运行时读取闭环可独立验证。

---

## Phase 5: User Story 3 - 站点技能按资产可见范围隔离 (Priority: P1, MVP)

**Goal**: 只向有权用户提供系统列表/读取/下发；其他部门或未授权用户不可见不可读；`personal` 不可发布；普通 Skill 路径完全不出现 `site_skill`。
**Independent Test**: 多用户/部门/授权行夹具与已发布站点技能验证 global/department/targeted 与普通技能入口隔离。

### Tests/Implementation for User Story 3

- [ ] T012 [US3] 完成运行时可见性矩阵与 viewer 解析：在 `browser-site-skill-source.ts` 与 `browser-relay-http.ts` 中按 `auth.user.dept` 构造 `AssetViewer` 并保证 `readableAssetCondition` 过滤生效；测试覆盖 `global` 全员、`department` 同部门、`targeted` 仅授权/作者、`personal` 发布拒绝、未授权返回 `site_skill_not_found`，且 `list_systems`/`get_site_skill`/`dispatchedSiteSkill` 使用同一可见集合。入参：`userId`、测试用户/部门/授权行、已发布资产；出参：按权限过滤后的列表/读取/`_site_skill` 或统一错误。验证：先写 `FR-011/FR-015` 红用例于 `site-skill-source.test.ts` 与 `browser-automation/site-skill.test.ts`，跑 `cd packages/opencode && timeout 300 bun test test/browser-automation` 至绿。

- [ ] T013 [US3] 隔离普通资产中心与普通 Skill 消费面（含前端类型适配）：在 `packages/opencode/src/server/openhive/assets.ts` 普通 `GET /openhive/assets` 固定传 `excludeTypes:["site_skill"]`；用回归测试钉住 `project-assets.ts` 启用/自动送达、`asset-service/src/auto-delivery.ts`、`skill-availability.ts`、`packages/opencode/src/skill/index.ts` 均不出现 `site_skill`；同步 `packages/app/src/ai-assets/asset-catalog-api.ts`、`filter.ts`、`asset-nav.tsx`、`asset-visual.ts`、`card-meta.ts` 适配 `ASSET_TYPES` 新值并确保普通 AI 资产中心不展示/不提供站点技能类型入口（治理台入口仅 M2）。入参：资产列表过滤参数、现有前端资产类型联合；出参：普通资产中心列表为空/排除、其他普通 Skill 行为零变化、前端类型检查通过。验证：先写 `FR-001/FR-010` 红用例（普通列表排除、启用/自动送达/内核扫描不含、前端导航排除），跑 `cd packages/opencode && timeout 300 bun test test/server/openhive-assets*.test.ts test/server/openhive-project-assets*.test.ts`、`cd packages/app && timeout 300 bun run typecheck` 及对应组件测试至绿。

**Checkpoint**: US3 可见性与普通 Skill 隔离可独立验证；MVP（US1–US3）完成。

---

## Phase 6: User Story 4 - 治理台展示与审核站点技能资产 (Priority: P2, M2)

**Goal**: 治理台可识别/筛选 `site_skill`，详情展示 7 字段摘要与正文预览，审核发布人员按角色执行现有动作并看到冲突提示。
**Independent Test**: 治理台组件/API 夹具验证 `site_skill` 类型标签/筛选、详情字段与角色动作；不影响 MVP 验收。

### Tests/Implementation for User Story 4

- [ ] T014 [US4] 治理台类型支持与筛选：修改 `packages/app/src/governance/asset-api.ts`（`ASSET_TYPES`/`TYPE_LABELS` 加 `site_skill`/「站点技能」，列表请求支持 type 过滤）与 `packages/app/src/governance/asset-governance.tsx`（类型标签/筛选呈现）；复用现有审核/发布动作与按钮权限。入参：治理用户身份、列表筛选参数；出参：治理列表包含/筛选 `site_skill`，API 请求 `type=site_skill` 正确。验证：先写 `FR-001/FR-019` 红用例于 `packages/app/src/governance/asset-api.test.ts`/`asset-governance.test.tsx`，跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/governance/asset-api.test.ts ./src/governance/asset-governance.test.tsx` 至绿。

- [ ] T015 [US4] 治理台站点技能详情预览与冲突提示：在 `packages/app/src/governance/asset-governance.tsx`（或现有资产详情组件复用）展示 `site_skill` 的 `siteId`、frontmatter `name/entry_urls/page_fingerprint/auth_signals/forbidden/writes` 摘要与正文预览；发布冲突 `site_id_conflict` 错误在界面显示并保持发布未生效；审核/发布/迭代/下线/归档角色按钮沿用既有权限。入参：资产详情数据/操作响应；出参：详情字段渲染、错误提示、动作请求结果。验证：先写 `FR-019/FR-020` 组件红用例，跑 `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/governance/asset-governance.test.tsx` 至绿。

**Checkpoint**: US4 治理台 UI 可用，不影响 MVP。

---

## Phase 7: User Story 5 - 存量站点技能平滑迁移并移除双来源 (Priority: P2, M2)

**Goal**: 现有 `sites/*.md` 经资产流程导入并发布；过渡期资产优先/legacy 回退；迁移完成后关闭并移除 legacy 读取。
**Independent Test**: 临时 legacy 目录 + 资产根测试及真栈手工迁移验证：导入发布前后读取一致、同 id 资产优先、开关关闭后旧来源不可读、通用 `browser-automation` 技能不受影响。

### Tests/Implementation for User Story 5

- [ ] T016 [US5] 存量迁移导入与真栈验证：按 `quickstart.md` §5 用现有资产/治理 HTTP API 将 `skills/browser-automation/sites/*.md`（先以 `pilot-system.md` 为例）以管理员身份走草稿/提交/审核/发布；核对资产版 `list_systems`/`get_site_skill`/`_site_skill` 与旧文件一致；验证同 id 资产优先与告警，通用系统技能 `browser-automation/SKILL.md` 不受影响；记录验证结果与未验证项（缺口表）。入参：管理员会话、旧站点文件、真栈环境；出参：已发布站点技能资产 id 列表 + 验证记录。验证：先由 T010/T012 的迁移相关测试覆盖优先/回退逻辑，真栈按 quickstart 执行并如实记录（未跑写「未跑」）。

- [ ] T017 [US5] 迁移后清理 legacy 来源（**台账裁定：本 feature 保留 legacy 回退实现与 `OPENHIVE_SITE_SKILL_LEGACY_FILES` 开关以满足 FR-022，不在本任务删除 resolver 回退代码**）：在 T016 迁移验证通过后交付部署期收口——关闭开关（`=0`）+ 移除旧 `sites/` 目录的操作说明与自动化验证（旧文件仍在/已移除两态均只读资产发布版本）；保留仓库 `skills/browser-automation/sites/` 作为模板/导入来源说明；更新 `site-skill-source.test.ts` 与 `docs`/`quickstart` 部署说明。入参：已迁移完成的资产库与旧目录清理结果；出参：关闭开关后运行时仅从资产库解析，测试/类型检查通过。验证：先调整 `FR-022/FR-023` 用例至红→绿，跑 `cd packages/opencode && timeout 300 bun test test/browser-automation` 与 `cd packages/opencode && timeout 300 bun run typecheck`。

**Checkpoint**: US5 完成迁移与单来源收口（M2）。

---

## Phase 8: Polish & Cross-Cutting Concerns

**Purpose**: TDD 覆盖审计、全量门禁与 quickstart 收尾。

- [ ] T018 [P] TDD 覆盖审计与门禁：新增 `packages/opencode/test/browser-automation/site-skill-coverage.test.ts` 覆盖审计测试（检查 `FR-001..FR-024` 在本 feature 自有测试标题中均出现，缺失即红；沿用 028 的覆盖校验模式）；运行受影响 package 测试与 typecheck（`packages/asset-service`、`packages/auth`、`packages/opencode`、`packages/app`，均带 `timeout`）、改动文件 `oxlint`；汇总红→绿与变异记录、真栈未跑缺口表。入参：本 feature 全部测试文件与改动文件；出参：覆盖审计通过、全部门禁输出、TDD 证据矩阵。验证：运行覆盖审计测试与 `quickstart.md` §1–§4 命令，全部通过（未跑项如实列出）。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Setup（T001）**：无依赖，先做。
- **Phase 2 Foundational（T002–T003）**：依赖 T001；阻塞所有用户故事；T002/T003 可并行（不同文件）。
- **Phase 3 US1（T004–T008）**：依赖 T002/T003；T004→T005→T006→T007→T008 顺序（T005/T006/T007 共享 `service.ts`/`assets.ts`/`governance-assets.ts` 相关类型与错误映射；T008 依赖 T006 API 契约）。
- **Phase 4 US2（T009–T011）**：依赖 T002/T003；T009→T010→T011 顺序（同一 resolver/来源层文件与 MCP 接线）。
- **Phase 5 US3（T012–T013）**：依赖 T009–T011（T012）；T013 依赖 T002/T006（可与 T012 并行，不同文件）。
- **Phase 6 US4（T014–T015）**：依赖 T007、T008 的接口契约；M2，不阻塞 MVP；T014→T015。
- **Phase 7 US5（T016–T017）**：T016 依赖 T010/T012（legacy 回退与可见性）；T017 依赖 T016 真栈迁移验证；M2。
- **Phase 8 Polish（T018）**：依赖所有已选范围任务完成。

### User Story Dependencies

- **US1（P1, MVP）**：基础类型/存储/生命周期完成后可独立测试（HTTP API + 组件）。
- **US2（P1, MVP）**：依赖基础模型与 resolver 契约，可独立于 US1 测试（测试夹具可直接建资产行）；与 US1 完成后可跑端到端。
- **US3（P1, MVP）**：依赖 resolver 与普通资产列表过滤；可独立验证可见性与隔离。
- **US4（P2, M2）**：依赖治理 API（T007）与前端类型扩展（T013/T014），不阻塞 MVP。
- **US5（P2, M2）**：依赖 legacy 回退（T010）与可见性（T012），在 MVP 之后执行。

### Within Each User Story

- 每条任务先写含 `FR-NNN` 的红用例，确认失败原因是功能缺失，再实现到绿；随后做变异验证（拆掉该任务关键改动，对应用例必须红，记录结果）。
- 模型/契约先于服务，服务先于 HTTP/组件；核心实现先于集成。
- 每个 task 完成后运行该任务列出的验证命令，并在提交信息/进度记录中登记完成状态。

### Parallel Opportunities

- T002 与 T003 可并行（`asset-service` 模型/存储 vs 新 gate 类型 + `browser-site-skill` 大小上限）。
- T012 与 T013 可并行（resolver/MCP 可见性 vs 普通资产中心/前端类型隔离，文件不重叠）。
- T014/T015 与后端任务不文件冲突，但建议在 T007/T008 契约稳定后开始。
- 测试文件可用不同文件并行编写，但同一任务内不要并发修改共享源文件。

---

## Parallel Example: Foundational

```bash
# T002 与 T003 可同时进行（不同文件）：
Task: "T002 扩展 asset-service metadata/asset/storage 支持 site_skill"
Task: "T003 导出 SITE_SKILL_MAX_BYTES 与 SiteSkillGate 契约"
```

## Parallel Example: US3

```bash
# T012 与 T013 可同时进行（resolver/MCP vs 普通资产中心/前端）：
Task: "T012 运行时可见性矩阵与 viewer 解析"
Task: "T013 普通资产中心与普通 Skill 消费面隔离 + 前端类型适配"
```

---

## Implementation Strategy

### MVP First（按澄清边界）

1. 完成 Phase 1（T001）与 Phase 2（T002–T003）。
2. 完成 US1（T004–T008）→ 独立验证提交/审核/发布 API 与作者提交入口。
3. 完成 US2（T009–T011）→ 独立验证运行时解析、`_site_skill` 与 legacy 过渡。
4. 完成 US3（T012–T013）→ 独立验证可见性隔离与普通 Skill 路径零混入。
5. **STOP and VALIDATE**：按 `quickstart.md` §1–§4 的 MVP 场景验收；US4/US5 不作为 MVP 阻塞项。

### Incremental Delivery（M2）

1. 完成 US4（T014–T015）：治理台 `site_skill` 筛选/详情/冲突提示。
2. 完成 US5（T016–T017）：存量站点技能导入发布、验证后关闭并移除 legacy 来源。
3. 完成 T018：FR 覆盖审计、全量门禁与真栈验收记录。

## Notes

- `[P]` 仅标记可并行且无共享文件冲突的任务；同一文件（如 `service.ts`、`assets.ts`、`governance-assets.ts`、`browser-site-skill-source.ts`）的任务严格顺序执行。
- 所有任务禁止顺手添加设计/规格之外的功能；v1 非目标（项目级启用、在线编辑器、版本 diff、能力协议变更等）不实现。
- 测试必须使用临时资产根与 PGlite/夹具，不读写真实 `D:\assets` 或远端 PG；真栈验收在 T016/T018 单独记录，未跑项如实列入缺口表。
- 每条任务完成后记录：红用例名（含 `FR-NNN`）、红灯输出摘要、绿灯命令、变异拆除点与变红用例列表。
