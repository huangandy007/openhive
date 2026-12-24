# Research · 站点技能资产化（029）

- 日期：2026-12-24
- 输入：`spec.md`（澄清后）、`docs/superpowers/specs/2026-12-24-站点技能资产化-design.md`
- 结论：优先复用现有 AI 资产服务、生命周期、存储布局、可见性判据与治理 API，只在「站点技能」独有的类型、校验闸与运行时解析上做最小适配。

## 0. 现有实现盘点与复用清单

| 需求 | 已有实现（复用） | 本 feature 的适配（不重造） |
|---|---|---|
| 资产 7 状态生命周期、两道审核、迭代/下线/归档 | `packages/asset-service/src/lifecycle.ts`、`service.ts`、`review.ts`、`notify.ts` | 新增 `site_skill` 类型进入同一张 `SKILL_TRANSITIONS`；发布/迭代前插站点技能校验闸；迭代工作副本/目录逻辑允许 `site_skill` |
| 资产元数据与存储布局 | `packages/asset-service/src/metadata.ts`、`asset.ts`、`storage.ts` | 类型枚举加 `site_skill`；新增 `site_id` 与部分唯一索引；`publishDirectory` 加 `site-skills` 目录 |
| 可见性/授权（global/department/targeted） | `packages/asset-service/src/readable-sql.ts`（`readableAssetCondition`）、`authorization.ts`、`review.ts` | 运行时直接复用 `readableAssetCondition` + `status in ('published','iterating')`；不另写一套权限判断 |
| 草稿创建/复制/项目内草稿 | `service.ts` `createDraftAsset`、`storage.ts` `draftDirectory`/`copyDirectory`、`assets.ts` `handleCreateDraft` | `createDraftAsset` 参数化 `type/siteId`；`site_skill` 只复制草稿目录、不建 `.opencode/skill` 链接；`handleCreateDraft` 按类型走 `parseSiteSkill` 校验 |
| 资产提交/迭代/审核发布 HTTP 出口 | `packages/opencode/src/server/openhive/assets.ts`（作者出口：draft/submit/iteration）、`governance-assets.ts`（治理出口：审核/发布/下线/归档） | 放行 `site_skill`、透传站点技能校验闸、映射新错误码；`governance-assets.ts` 的类型筛选/列表来自 `ASSET_TYPES` 自动支持 |
| 治理台资产列表/审核发布 API | `packages/app/src/governance/asset-api.ts`、`asset-governance.tsx`、`packages/app/src/ai-assets/*` | M2 增加 `site_skill` 标签/筛选/详情摘要；普通 AI 资产中心列表不展示 `site_skill`（API 过滤 + 前端类型导航排除） |
| 站点技能格式与读取 | `packages/opencode/src/server/openhive/browser-site-skill.ts`（`parseSiteSkill`、7 字段、legacy 文件读） | 保留 `parseSiteSkill` 为唯一校验器；新增资产 resolver（发布目录 + 可见性 + 状态筛选 + legacy 回退）；legacy 文件函数复用作为过渡 |
| 浏览器 MCP 工具与派发 | `packages/opencode/src/server/openhive/browser-mcp-server.ts`（`list_systems`/`get_site_skill`/`dispatchedSiteSkill`） | 通过 `BrowserMcpDeps` 注入站点技能 resolver（生产在 `browser-relay-http.ts` 用 `OpenhivePg` 构造；测试注入 fake/PGlite）；三处共用同一 resolver |
| 治理 MCP（asset-service `governance.ts`） | 现有 `submit_skill_for_review`/`publish_skill`/`create_skill_draft` 只服务普通 skill | **不改**（MVP 治理审核走 HTTP API；该工具继续只处理 `skill`，不误放行 `site_skill`） |
| 普通 skill 的启用/自动送达/内核扫描 | `project-assets.ts`、`auto-delivery.ts`、`skill-availability.ts`、`skill/index.ts` 均按 `type='skill'` 或 `type==='skill'` 筛选 | 不改它们；用回归测试钉住 `site_skill` 不进入这些路径（类型隔离天然成立） |

## 1. 决策记录

### D1：新增独立资产类型 `site_skill`，复用 Skill 生命周期

- **Decision**：`ASSET_TYPES` 增加 `site_skill`（显示「站点技能」）；生命周期、审核动作、通知、迭代、发布/归档搬目录全部复用现有 Skill 实现。
- **Rationale**：站点技能不是内核加载的普通 skill，不进入项目启用/自动送达/内核扫描；独立类型用显式分派隔离，避免逐个消费者补排除漏网。复用生命周期避免第二套状态机与第二套审核流。
- **Alternatives considered**：
  - 重载 `type='skill'`：需在 `auto-delivery`、`skill-availability`、`project-assets`、内核扫描、保留名等多处排除，漏一处就错用；否。
  - 新建独立表/状态机：重复 009 全套生命周期与审核权限；否。

### D2：站点技能文件固定 `SKILL.md`，格式与校验规则不复制

- **Decision**：站点技能资产目录沿用 `draft/<id>/SKILL.md`、`pending/<id>/SKILL.md`、发布目录 `site-skills/<id>/SKILL.md`、`archive/<id>/SKILL.md`；内容仍是 7 字段 frontmatter + 自由正文。`parseSiteSkill` 保留在 `browser-site-skill.ts` 作为唯一规则。
- **Rationale**：复用 `copyDirectory`/`replaceDirectory`/草稿提交流程，不需要第二套文件命名；`parseSiteSkill` 已由 028 测试钉住 7 字段与越界防护，复制一份必然漂移。
- **Alternatives considered**：
  - 发布为 `<siteId>.md`：需改所有搬目录/替换/草稿提交路径；否。
  - 把 parser 下沉到 auth/asset-service：需给 auth 增加 `gray-matter` 依赖或重写 YAML 解析；改为在 `asset-service` 通过注入式 `siteSkillGate` 调用 opencode 侧 parser（与现有 `ingestGate` 同一模式），单一规则且零新依赖。

### D3：站点技能校验闸注入 `transitionAsset`，不依赖反向包引用

- **Decision**：在 `packages/asset-service` 定义 `SiteSkillGate`（类似 `IngestGateInput`）：`inspect(dir): Promise<{ok:true; siteId:string} | {ok:false; problems:string[]}>`；`TransitionAssetInput` 增加可选 `siteSkillGate`。`site_skill` 的 `submit_review` / `submit_iteration` / `publish_tech` / `publish_iteration` / `bring_online` 在文件步骤与写库之前调用该闸；缺失时 fail-closed（`site_skill_invalid`）。`opencode` 的 `assets.ts` / `governance-assets.ts` 注入基于 `parseSiteSkill` 的实现。
- **Rationale**：`asset-service` 不依赖 `opencode`；现有 `ingestGate` 已证明「校验规则在 opencode、发布编排在 asset-service」的注入模式可用（service.ts 发布前校验）。保证唯一校验源，同时把校验放在副作用之前。
- **Alternatives considered**：
  - 在两个 HTTP 出口各写一次校验：双份实现易漂移；否。
  - 在 asset-service 内置 parser：需新依赖/复制规则；否。

### D4：规范 `site_id` 唯一性用 DB 列 + 部分唯一索引 + 应用层冲突检查

- **Decision**：`auth.asset` 新增 `site_id text`；部分唯一索引覆盖 `type='site_skill' AND status IN ('in_review','pending_tech','published','iterating','offline')`；`draft` 可并存、`archived` 释放。提交/迭代/发布前先查冲突（排除自身）并返回 `site_id_conflict`（409）；唯一索引做并发兜底。
- **Rationale**：`site_id` 是运行时 `system` 身份，必须稳定唯一；避免两个已发布系统同 id 引发解析歧义。允许重复草稿不阻碍作者试验，活跃流转时统一收口。
- **Alternatives considered**：
  - 用资产 id 当 system id：现有业务系统 id（如 `pilot-system`）与语义化调用绑定；不宜改写存量调用；否。
  - 仅应用层检查：并发发布可能双成功；否。

### D5：草稿创建复用 `createDraftAsset`，适配 `type/siteId` 且跳过普通项目技能链接

- **Decision**：`CreateDraftAssetInput` 增加可选 `type?: "skill" | "site_skill"`、`siteId?: string`；默认行为不变。`site_skill` 仍复制到 `<assets>/draft/<id>`，但不调用 `linkSkill`（不建 `<project>/.opencode/skill/<id>`），失败补偿只删副本。`assets.ts handleCreateDraft` 接受 `type=site_skill`，复制前完成源目录边界与 `parseSiteSkill` 校验，跳过普通 skill 的保留名拦截。
- **Rationale**：`createDraftAsset` 已处理草稿目录、复制失败回滚、元数据校验；只差类型与「不挂项目 skill 链接」两处。避免复制一份几乎相同的草稿函数。
- **Alternatives considered**：新建 `createSiteSkillDraft`：重复复制/补偿/校验逻辑；否。

### D6：运行时 resolver 复用 `readableAssetCondition` 与发布目录，注入浏览器 MCP

- **Decision**：新增 `packages/opencode/src/server/openhive/browser-site-skill-source.ts`（或在原文件内拆分导出，但独立来源层更清晰）：
  - 查询 `auth.asset`：`type='site_skill'`、`status IN ('published','iterating')`、`readableAssetCondition(viewer)`；用 `site_id` 作为 system 标识，读取 `publishDirectory(root,'site_skill',{visibility,department}, assetId)/SKILL.md` 并用 `parseSiteSkill(content, site_id)` 复核；
  - viewer 由调用者 `userId` + `auth.user.dept` 构造（复用各出口已有的 `select dept from auth.user` 查询模式）；
  - resolver 暴露 `listSystems(viewer)`、`getSiteSkill(viewer, system)`、`loadSiteSkillDocument(viewer, system)`；三处共用一个 resolver 实例，保证判据一致；
  - 通过 `BrowserMcpDeps.siteSkills` 注入；`browser-relay-http.ts` 生产注入 asset resolver（`OpenhivePg` + `assetsRoot`），测试可注入 fake/PGlite；未注入时保留现有 legacy 文件读取作为兼容默认（既有 028 测试不变）。生产注入的 resolver 内部先读资产，再按开关回退 legacy。
- **Rationale**：资产可见性规则已有单一来源 `readableAssetCondition`（SQL 投影）与 `canReadAsset` 双投影测试；运行时直接复用即可得到 global/department/targeted 与作者/授权行语义。发布目录复用 `publishDirectory` 同一算法，避免路径漂移。
- **Alternatives considered**：
  - 在浏览器 MCP 里另写权限过滤：重复规则；否。
  - 读取 DB 后仍扫描旧 sites 目录合并：长期双真相；仅过渡期作为明确 fallback。

### D7：legacy 回退显式开关，资产优先

- **Decision**：新增 env `OPENHIVE_SITE_SKILL_LEGACY_FILES`；MVP 默认开启（未设或 `!= "0"` 视为开；显式 `"0"` 关闭）。解析顺序：
  1. 资产库存在该 `site_id` 的 `published/iterating` 资产（可读）→ 资产优先；资产文件缺失/非法时告警，不回落 legacy（避免坏资产被旧文件掩盖）；
  2. 资产库无该 `site_id` 记录且开关开启 → 走现有 `systemSkillsRoot/browser-automation/sites/<id>.md` 逻辑并记录 legacy 告警；
  3. 开关关闭或旧文件不存在 → 未找到。
  - `list_systems`：资产列表 + （开关开启时）legacy 中 `id` 不在资产库已发布集合的项；同 id 冲突时资产优先并告警。
- **Rationale**：满足澄清的 MVP 平滑迁移；同时保持单一权威优先级，导入完成后可关闭开关/清旧目录，M2 后移除 legacy 读。
- **Alternatives considered**：直接只读资产库（会中断存量试点）；长期双来源（违反单一事实）；否。

### D8：普通 AI 资产中心不展示 `site_skill`，仅治理台展示

- **Decision**：`AssetListFilters` 增加 `excludeTypes`（SQL `type not in (...)`）；`packages/opencode/src/server/openhive/assets.ts` 的 `GET /openhive/assets` 固定排除 `site_skill`（即使请求 type=site_skill 也返回空页）。前端普通资产中心的类型导航/解析列表排除 `site_skill`；治理台 `governance/asset-api.ts` 的 `ASSET_TYPES` 与 `TYPE_LABELS` 增加 `site_skill`，M2 补列表筛选/详情预览。
- **Rationale**：澄清 Q3 明确普通资产中心不展示；治理台需要管理站点技能。服务端过滤是权威，前端过滤避免类型导航出现空入口。

### D9：错误码与出口映射

- **Decision**：`TransitionErrorCode` 增加：
  - `site_skill_invalid`（站点技能解析/大小超限/校验闸缺失）→ 400；
  - `site_id_conflict`（活跃状态 `site_id` 冲突/DB 唯一约束）→ 409；
  - `site_id_immutable`（迭代中 frontmatter `id` 与资产 `site_id` 不一致）→ 400。
  - 在 `assets.ts`、`governance-assets.ts`、`asset-service/governance.ts`（如触发）的错误映射补全，TypeScript `never` 兜底防漏。
- **Rationale**：符合 spec 行为与可测性；不改变既有 `ingest_gate_failed` 等错误的含义。

### D10：测试与验证策略

- **Decision**：
  - `asset-service`：PGlite + 临时资产根覆盖类型/存储/生命周期/校验闸/唯一冲突/迭代/错误码；
  - `opencode`：HTTP 出口测试（草稿/提交/迭代/治理流转）、resolver 测试（状态过滤、可见性、legacy 优先级、`_site_skill` 字段）、MCP `list_systems`/`get_site_skill` 身份过滤、普通技能隔离回归；
  - `app`：提交对话框类型选项/站点技能路径输入、普通资产中心排除、治理台筛选/详情（M2）；
  - 真栈验收：按 quickstart 手工/脚本验证发布、读取、迭代生效、下线消失、迁移清理。
- **Rationale**：spec 的 TDD-006 分层要求；现有仓库已在 asset-service/opencode/app 三处有成熟夹具，直接复用。

## 2. 待 plan 阶段确认的实现细节（已在本计划中定稿）

- 迁移编号：`0053_asset_site_skill`（当前最新 `0052_browser_bridge`）。
- 校验大小上限：`SITE_SKILL_MAX_BYTES = 64 * 1024`（单常量导出，草稿/提交/发布共用）。
- 旧文件开关：`OPENHIVE_SITE_SKILL_LEGACY_FILES`，MVP 默认开，`"0"` 关闭。
- 普通资产中心排除通过 `AssetListFilters.excludeTypes` 下推 SQL；不在内存过滤。
- 作者提交入口：扩展现有 `CapabilitySubmitDialog` 增加站点技能类型选项/入口（项目内源目录可输入/选择）；MVP 不新建在线编辑器；治理台站点技能详情/筛选为 M2。
