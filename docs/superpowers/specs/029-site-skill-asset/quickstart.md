# Quickstart · 站点技能资产化（029）验证指南

- 日期：2026-12-24
- 本文件只列可运行的验证场景与命令，不重复实现细节；接口/数据结构见 [contracts/](./contracts/) 与 [data-model.md](./data-model.md)。
- 测试纪律：根目录 `bun test` 禁止；在受影响 package 内运行并带 `timeout`；TDD 先红后绿并记录变异结果。

## 0. 前置

- 代码落在 `multi-tenant` 分支；需要 PG 迁移 `0053_asset_site_skill.sql`。
- 测试不读写真实 `D:\assets`、不连真实远端 PG：使用临时资产根 + PGlite 夹具；真栈验收单独进行。
- 站点技能解析/legacy 验证命令（028 既有测试继续作为回归）：

```bash
cd packages/opencode && timeout 300 bun test test/browser-automation/site-skill.test.ts
```

## 1. 资产服务/生命周期验证（`packages/asset-service`）

命令（示例，具体测试文件名以计划/任务为准）：

```bash
cd packages/asset-service && timeout 240 bun test src/metadata.test.ts src/storage.test.ts src/service.test.ts src/lifecycle.test.ts
cd packages/asset-service && timeout 240 bun run typecheck
```

必跑场景：

1. **类型与迁移**：`ASSET_TYPES` 含 `site_skill`；迁移后 `asset_type_check` 接受 `site_skill`、拒绝未知类型；`asset.test.ts` 表约束防漂移通过。
2. **草稿**：`createDraftAsset({ type: "site_skill", siteId })` 在 `<assets>/draft/<id>/SKILL.md` 落盘且**不**建项目 `.opencode/skill` 链接；普通 skill 默认行为不变。
3. **发布/迭代/归档路径**：`publishDirectory(root,"site_skill",...)` 落 `global/site-skills/<id>`、`dept/<dept>/site-skills/<id>`、`targeted/site-skills/<id>`；`personal` 发布被拒（`personal_asset_not_shared`）；归档落 `archive/<id>`。
4. **校验闸**：注入 fake `siteSkillGate`：
   - 缺失 gate 对 `site_skill` 的提交/发布 fail-closed；
   - gate 返回非法 → 状态/版本/目录不变（先于文件步骤与写库）；
   - `submit_iteration`/`publish_iteration` 的 `id !== siteId` → `site_id_immutable`；
   - 活跃 `site_id` 冲突 → `site_id_conflict`，发布失败且发布目录不变；`archived` 后释放。
5. **迭代语义**：`iterating` 状态发布目录仍保留旧版；`publish_iteration` 替换为新版；`abort_iteration` 保留旧版并回退版本号。
6. **普通 skill 隔离**：`auto-delivery` 候选、`skill-availability` 查询、`project-assets` 启用/自动送达均不包含 `site_skill`。

## 2. HTTP 出口验证（`packages/opencode`）

```bash
cd packages/opencode && timeout 300 bun test test/server/openhive-assets*.test.ts test/server/openhive-governance-assets*.test.ts test/server/openhive-project-assets*.test.ts
cd packages/opencode && timeout 300 bun test test/browser-automation
cd packages/opencode && timeout 300 bun run typecheck
```

必跑场景：

1. `POST /openhive/assets/draft` `type=site_skill`：
   - 合法站内目录 → 200，生成 `site_skill` 草稿（`site_id` 写入，无项目 skill 链接）；
   - 非法 frontmatter/缺字段/非法 id/超 64KiB → 400，且资产表/草稿目录零新增；
   - 路径越界/符号链接越界 → 403；普通 skill 保留名检查不误伤站点技能。
2. `POST /openhive/assets/:id/submit`：
   - 合法 → `in_review`；非法/缺 gate → 400 `site_skill_invalid`；冲突 → 409 `site_id_conflict`；迭代改 id → 400 `site_id_immutable`。
3. `POST /openhive/governance/assets/:id/transition`：
   - 业务审核 `approve_business` → `pending_tech`；技术发布 `publish_tech`（带 `visibility=global/department/targeted`）→ `published` 并落对应 `site-skills` 目录；
   - 发布时注入校验闸，pending 内容被篡改/非法 → 拒绝且发布目录不变；
   - 下线 `take_offline` / 归档 `archive` 生效并能再上线（重新校验）。
4. `GET /openhive/assets`（普通资产中心）：即使库内存在已发布 `site_skill`，列表/总数不包含它；请求 `type=site_skill` 返回空页。
5. `GET /openhive/governance/assets?type=site_skill` 能列出站点技能资产（M2 UI 之前 API 先可用）。

## 3. 运行时 resolver 与 MCP 工具验证（`packages/opencode`）

```bash
cd packages/opencode && timeout 300 bun test test/browser-automation/site-skill*.test.ts test/browser-automation/site-skill-source.test.ts
```

必跑场景（PGlite + 临时资产根 + 测试用户/部门/授权行）：

1. **状态过滤**：`draft`/`in_review`/`pending_tech`/`offline`/`archived` 在 `listSystems`、`getSiteSkill`、`loadSiteSkillDocument` 均不可见/未找到；`published` 可见可读。
2. **`iterating` 语义**：迭代中仍返回旧版；`publish_iteration` 后下一次调用返回新版；`abort_iteration` 后返回旧版。
3. **可见性隔离**：`global` 所有用户；`department` 仅同部门；`targeted` 仅授权用户/作者；跨部门/未授权用户返回 `site_skill_not_found`；`personal` 发布失败。
4. **统一判据**：`list_systems`、`get_site_skill`、`dispatchedSiteSkill` 对同一用户返回同一集合；`_site_skill` 只含 5 字段。
5. **legacy 回退**：资产与旧文件同 id → 资产优先并告警；仅旧文件存在且开关开 → 可读；开关 `"0"` 或资产存在但文件坏 → 不回落旧文件/不可读；告警可观测。
6. **文件损坏**：发布文件缺失/非法 → list 跳过并告警；get 返回 `site_skill_invalid`；派发按现有 fail-open 继续（不阻断普通页面工具）。
7. **MCP 身份门回归**：`list_systems`/`get_site_skill` 仍需身份/会话门，未配对/离线仍可本地读取；派发仍按现有 `not_paired`/`bridge_offline` 路径。

## 4. 前端验证（`packages/app`）

```bash
cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/project/capability-submit-dialog.test.tsx ./src/project/capability-panel.test.tsx ./src/ai-assets/asset-nav.test.tsx
cd packages/app && timeout 300 bun run typecheck
```

必跑场景：

- MVP：现有项目技能提交对话框增加站点技能入口/类型选项，可录入/提交 `type=site_skill` 草稿；普通 skill 提交路径回归不变；普通 AI 资产中心不出现站点技能类型入口/卡片。
- M2（治理台）：资产列表出现「站点技能」标签与筛选；详情展示 id/name/入口/指纹/认证信号/禁止项/写映射与正文预览；审核/发布动作按角色可用；发布冲突提示正确。

## 5. 真栈验收（M1/M2 收尾）

按仓库真栈唯一启动命令启动（带 `OPENHIVE_BROWSER_AUTOMATION_ENABLED=1` 与 `OPENHIVE_BROWSER_BRIDGE_BIN`），执行：

1. 管理员通过现有 API/前端提交一个测试站点技能草稿（`type=site_skill`）→ 提交审核 → 业务审核 → 技术发布；
2. 普通用户会话调用 `list_systems` 能看到该系统；`get_site_skill` 返回原文；带 `system` 调用 `open_page`/写工具时桥收到 `_site_skill` 5 字段；
3. 发起迭代 → 修改 `forbidden` 写新版本 → 提交迭代 → 发布迭代；**不重启内核**，下一次 `open_page` 立即命中新禁止项（`forbidden_action`）或读取到新内容；`abort_iteration` 演练保持旧版；
4. 技术下线 → 下一次 `list_systems` 不再出现、派发不再携带 `_site_skill`；归档后同样不可见；
5. 可见性验收：department 仅同部门可见、targeted 仅授权用户可见；普通 AI 资产中心与项目技能启用/自动送达均不出现该资产；
6. 迁移验收：旧 `systemSkillsRoot/browser-automation/sites/pilot-system.md` 仍可被 legacy 回退读取；导入并发布同 id 资产后资产优先；关闭 `OPENHIVE_SITE_SKILL_LEGACY_FILES=0` 并移除旧文件后仍可读取资产版本；通用 `browser-automation/SKILL.md` 不受影响。
7. 未在真栈执行的项（如真实多副本等）如实记缺口表，不以单测冒充。

### 5.1 存量站点技能迁移（T016）

自动化迁移验证（PGlite + 临时资产根 + 真实 HTTP 资产/治理出口 + 运行时 resolver；不触碰真实 `D:\assets`、不连远端 PG）：

```bash
cd packages/opencode && timeout 300 bun test test/browser-automation/site-skill-migration.test.ts
```

覆盖内容（`FR-022 / FR-023 / FR-024`）：

- 读取仓库 `skills/browser-automation/sites/pilot-system.md`，复制进项目目录后走 `POST /openhive/assets/draft`（`type=site_skill`）→ `POST /openhive/assets/:id/submit` → 业务专家 `approve_business` → 管理员 `publish_tech`（`visibility=global`）；发布目录落 `global/site-skills/<assetId>/SKILL.md`，站点技能草稿不建普通项目 skill 链接。
- 草稿/审核/待发布期间运行时仍回退旧文件；发布后 `listSystems` / `getSiteSkill` / `loadSiteSkillDocument` 全部切到资产发布版本，内容与旧文件原文一致；`loadSiteSkillDocument` 返回 7 字段（`id` / `name` + 5 个列表字段），其中 5 个列表字段即 `_site_skill` 下发子集（派发接线由 `site-skill-mcp-wiring.test.ts` 覆盖）；同 id 旧文件冲突被记录（`site_skill_legacy_conflict`），不再记 fallback。
- 同 id 旧文件改版后资产仍优先；关闭 `OPENHIVE_SITE_SKILL_LEGACY_FILES=0`（旧文件仍在 / 已移除两态）仍只读资产版本且不再探测旧文件。
- 通用系统技能 `browser-automation/SKILL.md` 不列入站点技能列表、不能按站点技能 id 读取，迁移前后文件原样保留。

真栈（真实部署资产根 / 远端 PG / 浏览器会话）迁移验收：**未跑**。真栈按 §5 执行时，管理员导入并发布的资产 id 以 `POST /openhive/assets/draft` 响应里的 `assetId` 为准（自动化测试每次运行随机生成，不写死）；建议按 §5 第 6 条顺序核对列表、原文、`_site_skill`、冲突告警与开关关闭后的行为，并把未执行项记入交付缺口表。
