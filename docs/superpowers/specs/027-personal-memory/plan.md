# Implementation Plan: 个人记忆（用户级 · 跨项目）

**Branch**: `027-personal-memory` | **Date**: 2026-12-20 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/027-personal-memory/spec.md`（已澄清修订版）

**Note**: 本文件由 `/speckit-plan` 生成。Phase 0 研究结论见 [research.md](./research.md)；Phase 1 设计见 [data-model.md](./data-model.md)、[contracts/](./contracts/)、[quickstart.md](./quickstart.md)。本阶段**不创建 tasks.md、不改源码、不提交**。

---

## Summary

为每个登录用户提供**用户级、跨项目、只装非事实内容**的个人记忆层：存储位于 `/workspaces/{userId}/.openhive/personal-memory/`，以 Markdown + frontmatter 文件为真相、索引可重建；9 类闭集（常驻 5 类落 `rules/`，资料 4 类落 `memory/`）；三层作用域（`global / scenario:<标签> / project:<projectId>`，优先级 `project > scenario > global`）。

技术路径（复用优先）：
- **领域层**：新增 `packages/opencode/src/personal-memory/` 单一实现，供工具、注入、HTTP 路由、处理器共用；不新增平台表/账号/权限行。
- **注入**：复用 `session/system.ts` contributor 模式与 `prompt.ts` 每请求重建 system 的现成结构，只加一个 contributor（固定标题/声明、`[本项目]→[场景]→[全局]` 分组、≤1500 字 / ≤30 条整条截取、mtime+版本缓存、字节稳定）。
- **工具**：用 `Tool.define` 新增四个内置工具（`memory_search / memory_get / memory_propose / work_footprint_summary`），在 `tool/registry.ts` 「加」式注册；直接复用 `Tool.Context` 的 `sessionID/messageID` 与 `User.Service` 身份，不新造 MCP server。
- **系统 skill**：仓库内 `skills/personal-memory/`，挂载到内核固定系统目录（新增最高档 `TIER.system` + 保留名防遮蔽 + 009 草稿/提交保留名校验），不走 009。
- **写入**：三条通道（显式维护直接生效 / 说「记住」经确认卡 / AI 主动提议进 `_inbox/` 后本人确认）；非事实闸与长度/预算校验下沉到工具与路由执行层；四动作 CREATE / CORROBORATE / REFINE / CORRECT；冲突四选一不自动覆盖。
- **隐私与治理**：身份只认 `User.Service`；审计追加 7 个 `personal_memory.*` 动作；偏好追加 2 个账号级开关；管理员查看、提升、批量确认、平台备份等整体属第二期，本期只留契约位置不实现。
- **前端**：头像菜单最上方「我的记忆」（带「新」标）→ 复用「AI 资产」同款三段式整页（左栏 `MemoryNav`、中栏 `PersonalMemoryCenter`、右栏会话面板原样保留）；右栏提醒行复用 026 三态；确认卡/冲突卡/轻量生效提示挂 `SessionTurn` 的 `children` 槽位，不写消息历史、不弹窗；固定短语集中定义并逐条测试。

---

## Technical Context

**Language/Version**: TypeScript（Bun monorepo，`bun@1.4.4`，SolidJS 1.9.10 + Vite 7.1.4 + Tailwind CSS v4，Hono 4.10.7 + Effect 4.0.0-beta.83）；系统 skill 包为 Markdown + 可选 Python 3 标准库结构校验脚本（零第三方依赖，同 024 约定）。

**Primary Dependencies**（全部复用现有，不引新第三方库）:
- `@opencode-ai/auth`：`audit`（`recordAuditEvent`、`AUDIT_ACTIONS`）、`preference`（`PREFERENCE_KEYS`）、`workspace`（`workspaceRoot`、`assertSafeUserId`、新增 `personalMemoryDirectory`）、`db.connect`（场景标签读 `auth.project_meta.type`，按 env 指纹惰性建池，沿用 `permission/openhive-audit-denied.ts` 先例）、`project-member`（既有 `projectMetaOf(db, projectIds)` 只读复用，不改该文件）。
- `@opencode-ai/core`：`User.Service`、`FSUtil`、`InstanceRef`、新增 `skill/reserved.ts`。
- opencode 内核：`tool/tool.ts`（`Tool.define`）、`tool/registry.ts`、`session/system.ts`、`session/prompt.ts`、`session/processor.ts`、`session/session.ts`（`Session.Service.setMetadata`）、`session/status.ts`（`SessionStatus.Event.Idle`）、`skill/index.ts`、`server/routes/instance/httpapi/server.ts`、`server/openhive/preferences.ts`（路由与校验范本）、`server/openhive/assets.ts`（草稿/提交保留名校验）、`server/openhive/archive.ts`（归档前检查点）、`server/openhive/case-extract-ai.ts`（模型调用 `建调用模型` 模式）、`background/job.ts`（`BackgroundJob.Service`）。
- 前端：`packages/app` 的 `topbar/*`、`workspace/*`、`center/*`、`ai-assets/*`（`asset-catalog-api.ts` 三态客户端范式、`preferences-api.ts`）、`ai-session/*`、`project/conflict-entry.tsx`、`packages/session-ui` 的 `SessionTurn`（`children` 槽位）。
- 不新增第三方 npm 依赖；不新增 MCP server；不新增数据库迁移。

**Storage**:
- 个人记忆：用户级文件目录 `/workspaces/{userId}/.openhive/personal-memory/`（Markdown + frontmatter 条目、`_inbox/*.json`、`_archive/`、`_conflicts.json`、`_promotions.json`、`_index.json`）；原子写（临时文件 + rename）、乐观并发（`updated_at`）、索引可重建。
- 场景标签：`auth.project_meta.type`（`private`/`shared`，现有表，不可变；不新表、不新字段）。
- 运行期会话状态：`session.metadata["oh_personal_memory"]` + 进程内镜像；生效提示 UI 元数据：assistant 消息 `info.metadata["oh_personal_memory"]`；**不新增平台数据库表或账号**。
- 审计：现有 `auth.audit_event`（`recordAuditEvent`）；偏好：现有偏好存储（`PREFERENCE_KEYS`）。

**Testing**:
- 后端：`cd packages/opencode && bun test ...`（受影响 package，根目录禁 `bun test`）；前端：`cd packages/app && bun test ...`；门禁：`bun run lint`、`bun run typecheck`。
- 模型判定一律确定性桩注入（`PersonalMemoryJudge` 接口），不联网、不调真实模型、脱敏夹具（TDD-008）。
- 若 skill 包附带 Python 校验脚本：`python -m unittest discover -s scripts/tests -v`。
- TDD 契约：FR-001..060 每条至少一条自动化用例；TS 测试标题含 `FR-NNN`（Python `test_frNNN_<slug>`）；仓库有 FR 覆盖校验测试；先红后绿；列明变异验证拆点；测试分层（单元/组件/集成/skill 夹具/真栈/契约权限）；断言固定 UI 短语与结构化字段。

**Target Platform**: 平台服务端 Linux（部署默认 `/workspaces`、`/assets` 可配）；开发/测试兼容 Windows 10（`node:path` 统一处理，临时目录与目标同父目录保证 rename 同卷）；浏览器为平台现有桌面 Web（浅色、仅中文、SolidJS）。

**Project Type**: Bun monorepo 内的全栈 Web 功能（后端 `packages/opencode` + 内核插件位 + `packages/auth` 共享辅助 + 前端 `packages/app` + 仓库技能包 `skills/personal-memory`）。

**Performance Goals**:
- 常驻注入渲染：缓存命中时每请求近零开销（返回缓存字符串）；未命中时扫描 `rules/`（通常 ≤30 条）在毫秒级完成；注入段落 ≤1500 字硬上限、≤30 条。
- 工具调用：`memory_search` / `memory_get` / `work_footprint_summary` 常在 100ms 级（本地文件 + 索引）；模型判定（`memory_propose` 非事实闸）受现有模型出口耗时影响，设超时（默认 120s，同 026）。
- 页面首屏：概览 + 列表由本地文件与 `_index.json` 提供，目标 < 1s（不含网络/模型）。

**Constraints**:
- 宪法 I：最小化上游冲突——所有对既有文件改动为「加」式最小 diff，标「【保留的定制 · 同步上游时不要丢】」，不改 `sql.ts` 等高频文件。
- 上下文预算护栏：注入 ≤1500 字 / ≤30 条；工具返回硬上限（search ≤1000 字/次、get ≤2000 字/次、footprint ≤300 字/次）与会话累计 ≤6000 字；卡片/提示/待确认/审计不写会话消息历史、不进 system；`memory_propose` 每会话 ≤3 次、确认卡 ≤2 张（仅 AI 主动提议）。
- 隐私：个人层只装非事实；案件事实/证据/业务数据永不进入；管理员默认只看元数据，正文查看须理由 + 二次确认 + 留痕且不能改删（整体第二期）；全部本地/内网运行（FR-060）。
- 离线可测：所有自动化测试不依赖网络与真实模型。
- 单次写不落半条；读取失败不显示 0 条且不阻塞会话。

**Scale/Scope**:
- 每用户个人记忆典型规模：几十到几百条；硬约束常驻 ≤30 条、1500 字；资料单条 ≤2000 字；导入包上限默认 50MB / 5000 文件 / 5000 条目。
- 覆盖 13 个用户故事：MVP = US1–US10（P1）；US11–US13 = 第二期（P2，本期只预留契约、不实现）。
- 60 条 FR（FR-001..060，其中 FR-054..059 属第二期、`admin_view`/`promote_*` 为预留）、20 条 SC、TDD-001..010。

---

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### Phase 0 前检查（设计开始前）

| 宪法条款（`../.specify/memory/constitution.md` v1.3.1） | 判定 | 说明 |
|---|---|---|
| 边界：必须能持续合并 upstream；非公有云 SaaS；非实时协同（禁 WebSocket/CRDT/presence）；非移动端 | ✅ PASS | 全部运行时本地/内网；不引 WebSocket/CRDT/presence；不改前端为移动端；改动均为「加」式并可标保留定制 |
| 核心原则 I：最小化上游合并冲突（NON-NEGOTIABLE；禁侵入 `sql.ts` 等高频文件） | ✅ PASS | 不改 `sql.ts`；不新增迁移；对既有文件只做最小增项（见「最小上游 diff 清单」） |
| 核心原则 II：品牌化走配置 | ✅ PASS | 不涉及品牌硬编码（琥珀色走主题变量） |
| 核心原则 III：物理隔离优先（OS 权限 + 每用户独立 db） | ✅ PASS | 个人记忆在每用户沙箱 `{root}/{userId}/.openhive/personal-memory/` 下；身份只认 `User.Service`；路径经 `assertSafeUserId` + `personalMemoryDirectory` 单一出处 |
| 核心原则 IV：权限下沉执行层（工具清单过滤 + 工具执行鉴权 + DB GRANT/RLS 三层） | ✅ PASS | 非事实闸、长度/预算校验、身份归属在工具与路由执行层完成；不依赖模型自觉或前端隐藏；个人记忆不涉业务 PG 表读写（除只读项目类型） |
| 核心原则 V：侵入是「加」不是「改」 | ✅ PASS | 新目录 + 既有文件加 import/加方法/加数组项/加 case；保留定制注释 |
| 架构：Bun monorepo `packages/*`；前端不 import 后端内部；数据两条轴（core 每用户 SQLite / 业务数据 PG+RLS） | ✅ PASS | 领域库在 opencode 内；前端只走 HTTP 契约；个人记忆文件不进入每用户 SQLite，也不进业务 PG；不新增 PG 表 |
| 禁止模式：改 sql.ts、硬编码品牌、前端隐藏代替权限、信任 AI SQL、业务数据进 SQLite、一个 PR 混合重构与功能 | ✅ PASS | 均不触发；不做顺手重构；功能按单个能力拆分提交（实现期） |
| 质量门禁：`bun run lint`、`bun run typecheck`、受影响 package `bun test`、隔离测试；根 `bun test` 禁止 | ✅ PASS | 测试命令见 quickstart；只跑受影响 package |
| 治理：plan.md 必须含「Constitution Compliance」自查段逐条确认 | ✅ PASS | 见下节 |
| 前端设计系统：唯一真理来源 `openhive-DESIGN.md` + `theme.css` 变量；SolidJS 原生 `packages/app` 换皮（禁 React）；浅色、仅中文；薄界面 + 厚 skill；三栏信息架构；参考 `docs/superpowers/specs/design-reference/figma-export/` | ✅ PASS | 复用现有三段式与组件；新元素用主题变量（琥珀 `#e8972a` 系）；不引 React；固定中文短语集中定义；不加新弹窗/图标栏 |
| TDD、tasks 勾选、commit 后等待 | ✅ PASS（流程承诺） | 本阶段只出 plan 产物；实现期严格先红后绿、test_frNNN / FR-NNN 命名与覆盖校验，commit 后等待用户确认 |

**Gate 结论**：Phase 0 前无违反项，无需 Complexity Tracking 例外。

### Phase 1 后复核（设计完成后）

| 检查点 | 判定 | 说明 |
|---|---|---|
| 存储是否引入业务数据到每用户 SQLite / 新增 PG 表？ | ✅ 否 | 个人记忆只落用户级文件目录；`session.metadata` 是现有字段；仅只读 `auth.project_meta.type` |
| 是否改了 core `sql.ts` 或高频文件？ | ✅ 否 | 改动文件清单已收敛，均为「加」式最小 diff |
| 是否用前端隐藏替代权限？ | ✅ 否 | 所有写/读/导出/导入/停用都在后端校验身份与归属；提醒行 fail-closed 只是显示层降级 |
| 注入/检索是否可能让上下文随时间膨胀？ | ✅ 否 | 每请求替换重建、字节稳定、整条截取、硬上限、会话预算、卡片/提示不进消息历史与 system、检查点无变化零消息 |
| 是否新增账号/权限/表？ | ✅ 否 | 复用 `User.Service`、现有偏好与审计表；不新增 RBAC 资源 |
| 是否触碰实时协同 / 移动端 / 公有云？ | ✅ 否 | 无 |
| 前端是否遵守设计系统？ | ✅ 是 | 复用 `AssetCenter` 三段式骨架、`CaseAlertEntry` 三态、`SessionTurn.children`；新组件在 `packages/app/src/personal-memory/`；文案集中 `memory-copy.ts` |
| 隐私底线是否可执行验证？ | ✅ 是 | 非事实闸在 `memory_propose` 执行层；审计 detail 不含正文；检索/注入不含 `source.ref`；工作足迹只聚合；`C-SEC-1` 不变量由测试钉住 |
| 第二期能力是否误入 MVP？ | ✅ 否 | 提升、管理员查看、批量确认、平台备份、冲突清单页、`review_at` 主动提醒都不注册路由、不产生审计动作；契约中明确标「预留」 |
| 是否违反「仅做要求范围内」？ | ✅ 否 | 未新增 spec 之外的 UI 控件/弹窗/图标/表/接口 |

**复核结论**：通过，无违例。

### Constitution Compliance（自查段）

- **I. 最小化上游合并冲突**：✅ 符合。本方案对上游/既有文件仅做「加」式最小改动：后端/共享 12 个文件（`skill/index.ts`、`tool/registry.ts`、`session/system.ts`、`session/prompt.ts`、`session/processor.ts`、`server/routes/instance/httpapi/server.ts`、`server/openhive/preferences.ts`、`server/openhive/assets.ts`、`server/openhive/archive.ts`、`auth/{workspace,audit,preference}.ts`）+ 前端 11 个接线文件（`workspace-view.ts`、`workspace-entry.tsx`、`topbar/{menu,user-menu-actions,topbar-connected,topbar}.ts(x)`、`pages/layout-new.tsx`、`ai-session/{ai-session-slot,session-panel,projection-module}.tsx`、`openhive-module-dirs.test.ts`）+ 主题两处（`theme.css` 追加变量并重新生成 `oc-2.json`；既有测试 `menu.test.ts`/`user-menu-actions.test.ts` 随菜单项更新），全部标「【保留的定制 · 同步上游时不要丢】」，不新增迁移、不改 `sql.ts`、不做重构混合。
- **II. 品牌化走配置**：✅ 符合。不硬编码品牌名/环境值；主题颜色走 `theme.css` 变量；目录与环境默认值集中在 `constants.ts` 与环境变量。
- **III. 物理隔离优先**：✅ 符合。个人记忆位于每用户 `{root}/{userId}` 目录下；所有路径经 `assertSafeUserId` 与 `personalMemoryDirectory` 单一出处；身份只从 `User.Service` 取，不读 `session.metadata` 当身份。
- **IV. 权限下沉执行层**：✅ 符合。非事实闸（确定性扫描 + 模型判定）、三问闸必填校验、长度/预算校验、作用域合法性与「系统不得自动停用铁律/手填条目」都在领域库/工具/路由执行层强制；不存在「前端隐藏代替权限」；无跨用户路径。
- **V. 侵入是「加」不是「改」**：✅ 符合。新模块 `src/personal-memory/`、`tool/personal-memory.ts`、`server/openhive/personal-memory.ts`、`skills/personal-memory/`、前端 `src/personal-memory/`；既有文件只加 import/方法/数组项/校验分支，并以「保留的定制」注释标识。
- **架构与数据轴**：✅ 符合。前端不 import 后端内部（只走 `/openhive/personal-memory/*` HTTP 契约）；不把个人记忆塞进每用户 SQLite 或业务 PG；不新增表/账号/权限资源。
- **禁止模式**：✅ 未触发。不改 `sql.ts`、不硬编码品牌、不用前端隐藏代替权限、不信任模型 SQL（不涉 SQL）、不把业务数据塞进 SQLite、不混合重构与功能。
- **质量门禁**：✅ 计划符合。`bun run lint`、`bun run typecheck`、只跑受影响 package 的 `bun test`；根 `bun test` 禁止；测试脱敏、不联网、确定性模型桩；真栈/真实模型人工冒烟如实列为缺口。
- **治理与分期**：✅ 符合。US1–US10 = 本期；US11–US13 与 FR-054..059 只写预留、不实现；`admin_view`/`promote_*` 审计动作本期不加入闭集（第二期上线时追加）；不实现 spec 范围之外的任何能力（本阶段不创建 tasks.md、不改源码）。
- **前端设计系统**：✅ 符合。SolidJS 原生 `packages/app`，无 React；浅色、仅中文；薄界面 + 厚 skill（模型行为规则在 skill，界面只做浏览与操作）；复用三段式布局与既有交互；不新增图标栏入口、不新增弹窗；固定短语集中在 `memory-copy.ts`。
- **TDD**：✅ 符合。每条 FR 有自动化用例与编号（TS 标题含 `FR-NNN`，Python `test_frNNN_<slug>`），仓库加 FR 覆盖校验测试；先红后绿、最小实现、列明变异验证拆点；分层测试；断言固定短语与结构化字段；无外部依赖；未跑即未覆盖；缺陷回归先补用例。

---

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/027-personal-memory/
├── spec.md                    # 已澄清的功能规格（输入）
├── plan.md                    # 本文件（/speckit-plan 输出）
├── research.md                # Phase 0：接缝核对 + 技术决策 + 复用矩阵 + 缺口
├── data-model.md              # Phase 1：实体、校验、状态机、预算/元数据/导入导出格式
├── quickstart.md              # Phase 1：验证场景与测试命令
├── contracts/
│   ├── storage-format.md      # 存储格式、原子写、校验错误码、导出/导入包契约
│   ├── tools.md               # 四个内置工具契约（入参/返回/上限/错误码）
│   ├── injection.md           # 常驻注入、缓存、触发提示、生效提示标记协议
│   ├── http-api.md            # /openhive/personal-memory/* 端点与错误码
│   ├── ui.md                  # 界面结构、固定短语、三态与组件断言口径
│   └── audit-preferences.md   # 审计动作、偏好键、会话元数据、系统 skill 契约
├── checklists/
│   └── requirements.md        # 规格质量清单（16/16 通过）
└── tasks.md                   # Phase 2 输出（/speckit-tasks；本阶段不创建）
```

### Source Code (repository root)

> 标记：**新建** = 全新文件/目录；**适配既有** = 在现有文件上做最小「加」式改动（全部加「【保留的定制 · 同步上游时不要丢】」注释）。

```text
# ── 共享层（packages/auth、packages/core）──────────────────────────
packages/core/src/skill/reserved.ts                        # 新建：RESERVED_SKILL_NAMES = ["personal-memory"]（内核与 009 同源）
packages/auth/src/workspace.ts                             # 适配既有：+personalMemoryDirectory(root,userId)（单一路径出处）
packages/auth/src/audit.ts                                 # 适配既有：AUDIT_ACTIONS 追加 7 个 personal_memory.*（预留注释）
packages/auth/src/preference.ts                            # 适配既有：PREFERENCE_KEYS 追加 personalMemory.applyHint / workFootprint
packages/auth/src/project-member.ts                        # 复用不改：既有 projectMetaOf(db, projectIds) 批量读 {name,type}（已核对，无需新增函数）

# ── 后端领域库（新增模块，唯一业务实现）──────────────────────────
packages/opencode/src/personal-memory/
├── constants.ts            # 新建：9 类闭集/中文标签、目录名、默认上限与环境变量读取、固定短语（后端侧）
├── types.ts                # 新建：Entry / Proposal / Conflict / Judge 接口与结果类型
├── identity.ts             # 新建：从 User.Service + InstanceRef.directory 解析 userId/projectId（纯函数可测）
├── scenario.ts             # 新建：scenarioTagsOf(projectId)（读 auth.project_meta.type，进程缓存，fail-safe 空集）
├── paths.ts                # 新建：基于 personalMemoryDirectory 的受控路径构造 + 路径段校验
├── frontmatter.ts          # 新建：YAML 子集 frontmatter 读写（固定键序、原子序列化）
├── storage.ts              # 新建：原子写（临时文件+rename）、乐观并发、目录扫描、读失败分类（empty/read_failed）
├── index-store.ts          # 新建：_index.json 读写、重建、版本号、旁路 stats 合并
├── entries.ts              # 新建：条目 CRUD（新增/编辑/更正/停用/启用/删除/找回/作用域）、长度与常驻预算校验
├── proposals.ts            # 新建：_inbox 读写、fingerprint、状态机、确认/拒绝/改一改/只留本项目/延后
├── actions.ts              # 新建：四动作 CREATE / CORROBORATE / REFINE / CORRECT 落盘与回滚
├── conflicts.ts            # 新建：_conflicts.json 读写、四选一处理、可回滚
├── gates.ts                # 新建：非事实确定性扫描（证件号/手机号/银行账号/金额/本地专名）+ 三问必填校验
├── judge.ts                # 新建：PersonalMemoryJudge 接口 + 测试用确定性桩工厂
├── judge-ai.ts             # 新建：生产实现（仿 case-extract-ai.ts 的 建调用模型 + generateObject，现有模型出口）
├── inject.ts               # 新建：常驻规则渲染（固定标题/声明/分组/优先级/整条截取/字节稳定）+ 注入统计
├── inject-cache.ts         # 新建：userId+指纹 缓存与失效
├── marker.ts               # 新建：生效提示标记解析/剥离（stripApplyHintMarker）+ 提示过滤规则
├── session-state.ts        # 新建：session.metadata["oh_personal_memory"] 合并读写 + 进程内镜像计数
├── budget.ts               # 新建：FR-034 单会话预算累计/截断/budget_exhausted
├── search.ts               # 新建：memory_search 匹配排序、摘要、截断、同会话结果未变判定
├── get.ts                  # 新建：memory_get 作用域/状态校验、2000 字上限、未变判定
├── triggers.ts             # 新建：记住指令短语表匹配、回合检查点判断、有界检查点 runner（空闲/归档前）
├── audit-adapter.ts        # 新建：7 个审计动作的 event 构造（detail 白名单，不含正文）
├── footprint.ts            # 新建：工作足迹派生（12 个月聚合、过滤专名、开关、≤300 字摘要）
├── tidy.ts                 # 新建：整理建议（≤5 条、四类、铁律/人设不可降级）
├── checkup.ts              # 新建：体检六类问题（只报告不修复）
├── export-import.ts        # 新建：zip/markdown 导出、manifest、导入 validate/commit、回滚点、zip slip 防护
└── (实现期可拆 helpers；所有文件遵守 ≤ 单职责)

# ── 内核接线（适配既有，全部最小 diff）────────────────────────────
packages/opencode/src/tool/personal-memory.ts              # 新建：四个 Tool.define 包装，委托领域库；身份用 User.Service
packages/opencode/src/tool/registry.ts                     # 适配既有：+import、+Tool.init、+builtin 数组 4 项
packages/opencode/src/session/system.ts                    # 适配既有：Interface +personalMemory(...) contributor
packages/opencode/src/session/prompt.ts                    # 适配既有：system 数组 + 一项（含触发提示行入参）
packages/opencode/src/session/processor.ts                 # 适配既有：text-end 处调 stripApplyHintMarker + 写消息 UI 元数据
packages/opencode/src/skill/index.ts                       # 适配既有：TIER.system 最高档 + 固定系统目录扫描 + 保留名防遮蔽

# ── HTTP 路由（新增）与既有路由（适配）─────────────────────────────
packages/opencode/src/server/openhive/personal-memory.ts   # 新建：全部 /openhive/personal-memory/* 路由（仿 preferences.ts）
packages/opencode/src/server/routes/instance/httpapi/server.ts # 适配既有：+import OpenhivePersonalMemory + router.use（一行）
packages/opencode/src/server/openhive/preferences.ts       # 适配既有：值合法 switch + 2 个偏好键分支
packages/opencode/src/server/openhive/assets.ts            # 适配既有：draft/submit 处 +保留名校验
packages/opencode/src/server/openhive/archive.ts           # 适配既有：项目归档前发一次有界检查点（非阻断）

# ── 系统内置 skill 包（仓库版本化）────────────────────────────────
skills/personal-memory/
├── SKILL.md                 # 新建：≤1500 字（name: personal-memory；调用流程概览）
├── AGENTS.md                # 新建：≤800 字（给模型的精简使用原则）
└── references/
    ├── kind-judgment.md     # 新建：9 类判定表、易混对、兜底规则、常见内容归属
    ├── three-questions.md   # 新建：三问闸、非事实去事实化改写指引
    ├── tools.md             # 新建：四工具何时用/如何解读、禁止每轮自动检索
    ├── write-actions.md     # 新建：四动作与冲突说明
    ├── tidy-checkup.md      # 新建：整理四类 / 体检六类说明
    └── footprint.md         # 新建：工作足迹口径（只聚合不落条目）

# ── 前端（packages/app）──────────────────────────────────────────
packages/app/src/personal-memory/                          # 新建目录（模块边界，遵循 openhive-module-dirs.test.ts 约定）
├── memory-copy.ts           # 新建：全部固定短语/文案的唯一出处
├── memory-api.ts            # 新建：HTTP 客户端（仿 asset-catalog-api.ts：超时 10s、三态、严格解析、可注入 send）
├── memory-nav.tsx           # 新建：左栏（我的记忆 / 分段 / 类别计数 / 待确认徽标 / 导出导入体检整理）
├── memory-center.tsx        # 新建：中栏（顶部、搜索、用量卡、统计、卡片列表、空状态）
├── memory-card.tsx          # 新建：条目卡片（引用次数、超期标记、操作菜单）
├── memory-form.tsx          # 新建：新增/编辑/更正/改作用域表单（定位语、口诀、占位、指针提示）
├── memory-pending.tsx       # 新建：待确认区
├── memory-confirm-card.tsx  # 新建：会话内确认卡（四按钮无默认）
├── memory-conflict-card.tsx # 新建：冲突卡（复用 026 交互模式、四选项无默认）
├── memory-apply-hint.tsx    # 新建：回复下方浅灰提示行（查看/停用/不再提示）
├── memory-footprint.tsx     # 新建：折叠条 + 时间线 + 关闭开关
├── memory-tidy-panel.tsx    # 新建：整理建议面板（≤5 条，复用 026 面板模式）
├── memory-checkup.tsx       # 新建：体检六类报告
├── memory-import-dialog.tsx # 新建：导入校验摘要 + 二次确认（既有导入弹窗模式；不新造全屏模态）
├── memory-alert-entry.tsx   # 新建：右栏提醒行组件（三态）
└── memory-alert-entry-connected.tsx # 新建：数据接线（GET /alerts，fail-closed）
packages/app/src/workspace/workspace-view.ts               # 适配既有：+PERSONAL_MEMORY_MODULE（"personal-memory"）与 WorkspaceView 成员
packages/app/src/workspace/workspace-entry.tsx             # 适配既有：接收布局传入的视图信号 → createEffect 调 center.switchModule；左栏/中栏按 视图() 分派 MemoryNav / PersonalMemoryCenter
packages/app/src/topbar/menu.ts                            # 适配既有：UserMenuItem +badge?；USER_MENU_ITEMS 顶部 +{ id:"memory", label:"我的记忆", badge:"新" }
packages/app/src/topbar/user-menu-actions.ts               # 适配既有：动作闭集 +"打开我的记忆"
packages/app/src/topbar/topbar-connected.tsx               # 适配既有：props +onOpenMemory? 与 handle 分支
packages/app/src/topbar/topbar.tsx                         # 适配既有：菜单项渲染 item.badge（条件徽标，无 badge 不渲染）
packages/app/src/pages/layout-new.tsx                      # 适配既有：信号 onOpenMemory 置真 → 传 prop 给 WorkspaceEntry（TopbarConnected 在 CenterTabsProvider 之外，不能直接调 switchModule）
packages/app/src/ai-session/ai-session-slot.tsx            # 适配既有：提醒入口并列 +<MemoryAlertEntryConnected/>
packages/app/src/ai-session/session-panel.tsx              # 适配既有：SessionTurn children 槽挂载确认卡/冲突卡/生效提示
packages/app/src/ai-session/projection-module.tsx          # 适配既有：ProjectionModuleProvider 忽略 PERSONAL_MEMORY_MODULE（否则右栏投影会切走）
packages/app/src/openhive-module-dirs.test.ts              # 适配既有：moduleDirs +"personal-memory"（不变量测试）
packages/app/src/topbar/menu.test.ts                       # 适配既有：菜单项 label / 可见 id 列表随新增项更新
packages/app/src/topbar/user-menu-actions.test.ts          # 适配既有：动作闭集与菜单键集对齐测试随新增项更新
packages/ui/src/v2/styles/theme.css                        # 适配既有：追加琥珀色系变量（:root 与 [data-color-scheme="light"] 同改；运行 packages/ui/script/build-oc2-v2-overrides.ts 重新生成生成物）
packages/ui/src/theme/themes/oc-2.json                     # 重新生成（构建脚本产物；运行时真正生效的是它；不改 colors.css）
# 复用不改：packages/app/src/project/conflict-entry.tsx、center/case-views/conflicts.tsx、ai-assets/*、rail/entries.ts（不加图标）、session-ui/SessionTurn（只用 children 槽）、auth/src/project-member.ts（projectMetaOf）

# ── 测试（新建，按受影响 package）─────────────────────────────────
packages/opencode/test/personal-memory/                    # 新建：领域库单元测试（storage/frontmatter/entries/gates/inject/search/get/budget/actions/conflicts/tidy/checkup/footprint/export-import/audit-adapter）
packages/opencode/test/server/openhive-personal-memory*.test.ts   # 新建：HTTP 路由契约 + 身份/权限/错误码/导入导出
packages/opencode/test/tool/personal-memory*.test.ts      # 新建：四工具契约（上限、预算、未变、非事实闸、限制）
packages/opencode/test/session/personal-memory*.test.ts   # 新建：注入 contributor、缓存、触发提示、标记剥离、元数据不回流、100 回合仿真
packages/opencode/test/skill/personal-memory*.test.ts     # 新建：系统 skill 发现、TIER.system 防遮蔽、保留名
packages/opencode/test/server/openhive-personal-memory-traceability.test.ts # 新建：FR-001..060 覆盖校验（扫描测试标题）
packages/app/src/personal-memory/*.test.tsx                # 新建：组件测试（固定短语、三态、无默认、空状态、表单、提示行）
packages/app/src/topbar/user-menu-actions.test.ts          # 适配既有：动作闭集测试随新增动作更新
skills/personal-memory/scripts/tests/                      # 新建（可选）：Python 结构/长度校验 test_frNNN_<slug>
```

**Structure Decision**: 复用现有 Bun monorepo 布局：
- 业务实现集中在 `packages/opencode/src/personal-memory/`（新模块，向下被 tool / session / server 依赖，避免 `src/tool|session → src/server` 反向依赖）；
- 系统能力扩展点走既有最小接线（tool registry、system contributor、processor text-end、skill loader、httpapi server router、preferences、assets、archive）；
- 前端在既有 `packages/app` 内新增 `personal-memory` 模块目录，复用 `ai-assets` 三段式骨架、`ai-session` 右栏与 `session-ui` 槽位；
- 系统 skill 放仓库 `skills/personal-memory/`（随代码版本化），部署安装到固定系统目录。

---

## 设计接缝核对结论（摘要，详见 research.md）

| 接缝 | 结论 |
|---|---|
| 注入 contributor | 在 `session/system.ts` 加 `personalMemory` contributor（复刻 `sys.skills` 的权限合并风格）；`prompt.ts` 的 `system` 数组只加一项；不写消息历史、不改项目 `AGENTS.md` |
| 009 提升通道 | 第二期前核对；MVP 不实现提升，不动 009 审核流；只加保留名校验 |
| 备份 | 现有项目级 MinIO 备份不覆盖用户级目录；MVP 用导出/导入；第二期再纳入平台定时备份 |
| 场景标签 | 仅 `auth.project_meta.type`（`private`/`shared`）；无警种字典、不新造；无标签项目只应用 `global` |
| 系统 skill 挂载 | 仓库 `skills/personal-memory/`；固定系统目录 `OPENHIVE_SYSTEM_SKILLS_ROOT`（默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`）；内核新增 `TIER.system` + 保留名防遮蔽；009 草稿/提交拒绝保留名 |
| `AGENTS.md` 自动加载 | `instruction.ts` 只向上找项目/全局 AGENTS.md，不会加载 `.openhive/personal-memory/AGENTS.md`（已核对） |
| 会话元数据落点 | `session.metadata["oh_personal_memory"]`（平台合并写 + 进程镜像）+ assistant 消息 `info.metadata["oh_personal_memory"]`（UI 元数据，不回流模型）；不新增表 |

---

## 详细技术方案

### 7.1 总体架构与数据流

```text
用户 / 页面（packages/app/personal-memory）
   │  HTTP /openhive/personal-memory/*（User.Service 身份）
   ▼
server/openhive/personal-memory.ts  ──▶  src/personal-memory/*（领域库，唯一实现）
   ▲                                          ▲         ▲
   │ 工具调用（Tool.Context：sessionID/messageID）        │
内核 tool/personal-memory.ts ────────────────┘         │ 每请求渲染
内核 session/system.ts + prompt.ts（contributor）──────┤（缓存：userId+指纹）
内核 session/processor.ts（text-end 剥离标记）──────────┘
   │
   ▼
/workspaces/{userId}/.openhive/personal-memory/   ← 文件真相 + _index.json 旁路
   │
   └──▶ auth.audit_event（7 个动作，detail 无正文）、preferences（2 个键）、auth.project_meta.type（只读场景）
```

- 所有入口共享同一个领域库：存储校验、作用域判定、非事实闸、审计适配、固定短语（后端）集中定义，避免「多套判定」（`LEARNINGS #002-06`）。
- 身份：工具里 `User.Service` 由 `EffectBridge` 捕获的全量 context 提供；HTTP 里由 `server/routes/instance/httpapi/middleware/user-identity.ts` 注入；绝不读 `session.metadata` 当身份（沿用 `mcp/openhive-identity.ts` 警告）。
- 模型判定：`PersonalMemoryJudge`（`judge.ts` 接口）在 `judge-ai.ts` 实现（现有模型出口 + `case-extract-ai.ts` 的 `建调用模型` 模式），测试注入确定性桩；不联网、不调真实模型。

### 7.2 存储层与原子写（详见 `contracts/storage-format.md`）

- `personalMemoryDirectory(root, userId)` 单一出处；读取分类 `empty`（目录缺失）/ `ok` / `read_failed`（权限/损坏）。
- 条目 frontmatter 固定键序与时间格式；原子写（同目录临时文件 → fsync → rename）；乐观并发（写前比对 `updated_at`，不等 `409`）；失败清理临时文件不落半条。
- 每次写后重建/更新 `_index.json`（bump `version`、统计旁路 `stats`），索引失败不影响条目真相；读取时索引损坏则重建。
- 长度与预算校验统一在 `entries.ts`（+ `proposals.ts` 确认路径），错误码与中文提示见契约表；写入期常驻预算是**全量 `active` 常驻条目（所有作用域）**的 1500 字 / 30 条，超限拒绝新增或扩大范围，编辑缩小、停用、删除、降级作用域始终允许；渲染期仍按当前上下文整条截取（见 `contracts/injection.md` C-INJ-2）。
- 「系统永不自动停用全局铁律与手填条目」在 `entries.ts` / `actions.ts` / `tidy.ts` 的统一守卫里实现（以 `kind === "iron_rule" && scope === "global"` 或 `source.type === "manual"` 判定）。

### 7.3 系统 skill 与保留名（详见 `contracts/audit-preferences.md` C-SKILL-1）

- `skills/personal-memory/`：`SKILL.md` ≤1500 字、`AGENTS.md` ≤800 字、`references/` 细则按需读；内容只讲「模型怎么判 / 何时调用 / 怎么表述」，业务逻辑唯一实现在 TS 领域库。
- `packages/core/src/skill/reserved.ts` 导出 `RESERVED_SKILL_NAMES`。
- `skill/index.ts`：新增 `TIER.system = 5`；`discoverSkills` 扫描固定系统目录并以其作为最高档；保留名被低档同名来源挑战时丢弃低档来源并 `logWarning`（不遮蔽系统版）。
- `assets.ts` 草稿创建与提交：读取 SKILL.md 名称命中保留名 ⇒ `400 reserved_name`。
- 部署：安装脚本/部署文档把 `skills/personal-memory` 放到 `OPENHIVE_SYSTEM_SKILLS_ROOT/personal-memory`；`skills.paths` 保持既有 `/assets/global/skills` 用途，互不混用。

### 7.4 常驻注入 contributor（详见 `contracts/injection.md`）

- `session/system.ts` 增 `personalMemory(input)`（输入含 session/permission/最后用户消息/agent 等），返回渲染后的段落字符串（或 `undefined`）；内部委托 `src/personal-memory/inject.ts` + `inject-cache.ts` + `triggers.ts`。
- `session/prompt.ts`：`system` 数组中追加该项（固定追加在 `skills` 之后、`STRUCTURED_OUTPUT_SYSTEM_PROMPT` 之前，不改动既有项顺序）；同时把「记住指令命中 / 检查点到期」结果交给 contributor 追加临时提示行；不写消息历史。
- 缓存：`userId + 指纹`（`_index.json.version/mtime/size` + `rules/*` stat 摘要）；未命中重渲染；命中返回缓存字节。缓存按实例（InstanceState）持有，避免跨测试污染；缓存值附 `entryIds: string[]`（本次注入的条目 id 集合），供同进程的 processor 做生效提示交集（见 `contracts/injection.md` C-INJ-3）。
- 渲染严格按契约：固定标题与声明（逐字）、分组 `[本项目] → [场景] → [全局]`、条目行含类目标签与 `（id: …）`、不输出来源/时间/引用次数；相同磁盘状态字节一致；预算 1500 字/30 条按整条截取（优先级 铁律→行为准则→人设→偏好→习惯→最近更新，同类别新者优先）；`truncated_count` 只给页面与日志。
- 日志字段固定（不记正文）：`user_id/session_id/injected_chars/injected_count/truncated_count/cache/project_id/scenario_tags`。

### 7.5 四个内置工具（详见 `contracts/tools.md`）

- `tool/personal-memory.ts`：四个 `Tool.define`，入参 schema 校验、错误统一为结构化返回；调用领域库；`ctx.sessionID` / `ctx.messageID` 用于预算与提议挂消息；身份取 `User.Service`（无则 `unauthenticated`，不写文件）。
- `tool/registry.ts`：+import、+`Tool.init`、+`builtin` 数组 4 项（加保留定制注释）。
- `memory_search`：资料类 active 兼容作用域；确定性匹配排序；K 默认 5 上限 10；摘要 ≤150 字；总长 ≤1000 字尾部截断附 `total/truncated`；同会话同条件且 `_index.version` 未变 ⇒「结果未变，见前次」。
- `memory_get`：仅资料类 active 兼容条目；总长 ≤2000 字；重复未变 ⇒「未变化，见前文」；其余一律 `not_found`。
- `memory_propose`：调用上限（3 次；第 3 次只进 `_inbox/` 不弹卡；之后 `session_limit_reached` 不接收不保存）→ fingerprint 去重（命中仍计调用次数）→ 非事实闸（确定性扫描 + 模型判定，命中一律拒绝且 `deterministicHits` 只记类型名）→ 必填三问字段校验 → 写 `_inbox/`（含 `project_id`）+ 审计 `propose` → 返回仅 `proposal_id/state/card`，绝不回显正文。`card` 判定按 `contracts/tools.md` C-TOOL-3 写死的公式：会话内前 2 次调用且（用户主动「记住」命中 `rememberActive`，或 `cardsShown < 2 && rejectStreak < 2`）；`cardsShown` 只统计 AI 主动提议，用户主动「记住」卡不受 2 张卡与连续拒绝静默限制、也不累加 `rejectStreak`。
- `work_footprint_summary`：开关关 ⇒ `disabled`；开 ⇒ ≤300 字聚合摘要、无明细；计入 FR-034 预算。
- 预算（`budget.ts`）：三工具共享会话累计 ≤6000 字（可配）；剩余 ≤0 直接 `budget_exhausted`；单次返回（含预算说明）超剩余时整体截断到剩余并耗尽；计数落会话元数据 + 进程镜像，不写会话消息。
- 不新增 RBAC 资源/权限行：工具默认对登录用户可见（`resolveTools` 只按 `Permission.disabled` 与 `user.tools` 过滤）。

### 7.6 提议触发、非事实闸、四动作与冲突（详见 `data-model.md` §2–§4、`contracts/http-api.md`）

- 触发点（`triggers.ts`）：
  1. 用户说「记住 / 沉淀一下 / 记一下」→ `prompt.ts` 检测最后一条用户消息命中短语表 → system 追加固定提示行（不落消息）；
  2. 每 N 个用户回合（默认 10，可配）→ 读 `turnCount`/`lastCheckpointTurn`，到点追加固定检查点提示行；
  3. 会话空闲 / 结束 → 订阅 `SessionStatus.Event.Idle`，投递单次有界 `BackgroundJob`（超时 120s、不重试、不轮询）；
  4. 项目归档前 → `archive.ts` 归档前投递同类单次有界检查点；
  5. 手动「整理一下」→ `POST /tidy/suggest`（只返回建议）。
  无变化 ⇒ 零消息零文件；不做 7×24 后台强跑。
- 确认卡状态机与四动作在 `proposals.ts` / `actions.ts`：确认/改一改（重校验）/只留本项目/不要；`CORRECT` 只生成冲突记录不自动改旧条目；冲突四选一在 `conflicts.ts`（新替旧旧版归档可回滚 / 留旧 / 两条都留 / 暂缓）；每次写审计。
- 节制：`proposeCalls / cardsShown / rejectStreak / rememberActive` 存会话元数据（+镜像）；每会话最多 2 张卡（仅 AI 主动提议；用户主动「记住」命中 `rememberActive` 时不受 2 张卡上限与连续 2 次「不要」静默限制，且不计入 `cardsShown`、不累加 `rejectStreak`）、连续 2 次「不要」本会话不再弹 AI 主动新卡（下一会话重置）；fingerprint 抑制已拒绝/已确认候选。`rememberActive` 由 `prompt.ts` 按「最后一条用户消息是否命中记住短语表」写入（下一条非记住用户消息清除；后台检查点不置真）。
- 首次「记住」说明由 confirm 响应返回一次性文案：判定口径为「本次确认**前** `_inbox/` 中不存在 `state=confirmed` 的提议」（无单独用户级标记；`overview.first_remember_explained` 同口径推导），前端在 AI 回复末尾附注，不额外写消息。

### 7.7 轻量生效提示（详见 `contracts/injection.md` C-INJ-7）

- 注入段落约定模型在回复末尾回传 `<!--oh-pm:used=pm_x,pm_y-->`。
- `session/processor.ts` 的 `text-end`（`session.updatePart` 之前）调用 `stripApplyHintMarker(text)`：剥离标记写回 part；解析 id 与本次注入过的条目求交；按偏好/每会话 ≤2/同条目当天一次过滤；写入 assistant 消息 `info.metadata["oh_personal_memory"].applyHints`（消息级，**不放 part.metadata**）；日志只记 id/数量。
- 不回流：`toModelMessagesEffect` 不读消息级 metadata（测试断言）。前端在 `SessionTurn` children 槽位渲染一行浅灰提示：`已按你的偏好：{标题} · 查看 / 停用`；「查看」跳条目高亮；「停用」调接口 + 审计；「不再提示」写偏好 `personalMemory.applyHint=off`；流式层做标记兜底隐藏。

### 7.8 会话元数据与预算（详见 `data-model.md` §6、`contracts/audit-preferences.md` C-META-1）

- 会话级 `session.metadata["oh_personal_memory"]` 字段：`searchBudgetChars / lastSearchCache / lastGetCache / proposeCalls / cardsShown / rejectStreak / rememberActive / turnCount / lastCheckpointTurn / applyHintsShown / applyHintByEntry`（无 `firstRememberExplained` 字段，首次说明由 `_inbox/` 是否已有 `state=confirmed` 推导）。
- 读写：`session-state.ts` 用 `Session.Service.setMetadata` 合并写入（读-合并-写，保留其它键）；进程内维护同构镜像，读取时取较大值/合并，防止客户端整列覆写清零（护栏，不是安全边界）。
- 消息级 `info.metadata["oh_personal_memory"]` 只由 processor 写、前端读。
- 不新增表/账号；不写会话消息。

### 7.9 HTTP API 与领域库（详见 `contracts/http-api.md`）

- `server/openhive/personal-memory.ts`：`HttpRouter.use` 注册全部端点（prefix `/openhive/personal-memory`）；`server/routes/instance/httpapi/server.ts` 加一行 `router.use`；身份取 `User.Service`（无 401）；目录只经 `personalMemoryDirectory`；统一错误码与中文文案；读失败 `500 read_failed`。
- 端点：overview、alerts、entries（list/detail/create/patch/correct/disable/enable/delete/restore）、pending（list/detail/confirm/reject/keep-in-project/defer）、conflicts（list/resolve）、tidy/suggest、checkup、export、import/validate+commit、footprint。
- 偏好开关与生效提示关闭走现有 `/openhive/preferences`（`preferences.ts` 加两条合法值校验）。
- 第二期端点（提升、管理员查看、批量确认、冲突清单页、到期提醒、平台备份）不注册、不实现。

### 7.10 前端入口与页面（详见 `contracts/ui.md`）

- 入口：`topbar/menu.ts` 的 `UserMenuItem` 增 `badge?: string`，`USER_MENU_ITEMS` 顶部加 `{ id: "memory", label: "我的记忆", badge: "新" }`；`topbar/topbar.tsx` 菜单项渲染 `item.badge`（无 badge 不渲染）；`user-menu-actions.ts` 加 `"打开我的记忆"`；`topbar-connected.tsx` 加 `onOpenMemory?` 与分支。接线必须分两步：`TopbarConnected` 在 `CenterTabsProvider`（位于 `WorkspaceEntry` 内）之外，`layout-new.tsx` 只能持有一个信号（仿现有 `治理后台` 信号）经 prop 传给 `WorkspaceEntry`，由 `WorkspaceBody` 内 `createEffect` 调 `center.switchModule(PERSONAL_MEMORY_MODULE)` 后再清信号；不能从 `layout-new.tsx` 直接调 `switchModule`。
- 视图：`workspace-view.ts` 加 `PERSONAL_MEMORY_MODULE = "personal-memory"` 与 `WorkspaceView` 成员（`workspaceView(module)` 返回该值）；`workspace-entry.tsx` 的 `视图()` 据此分派：左栏 `MemoryNav`、中栏 `PersonalMemoryCenter`、右栏 `props.right?.()` 原样；`左栏可见()` 与 `ai-assets` 一样在 `personal-memory` 视图常显；`ai-session/projection-module.tsx` 的 `ProjectionModuleProvider` 忽略该模块（与 `AI_ASSETS_MODULE` 同列），避免右栏投影被切走；`rail/entries.ts` 不变、无新弹窗、既有控件不改。
- 模块组件（`src/personal-memory/`）：`memory-copy.ts` 固定短语唯一出处（定位语、引导语、示例、确认卡/冲突卡/提醒/空状态/错误/提示行等，全部被测试断言，不出现内部术语）；`memory-api.ts` 三态客户端（ok/rejected/failed，超时 10s，严格解析，可注入 `send`）；`MemoryNav`、`PersonalMemoryCenter`（用量卡 `1200 / 1500 字 · 12 / 30 条` + 进度条 + 琥珀警告 + 「有 N 条未加载」+ 空状态三部分 + 示例点「用这个」只预填表单）、`MemoryCard`、`MemoryForm`（口诀、占位、知识/方法指针提示）、待确认区、体检、整理面板、导入对话框、工作足迹（折叠条 + 时间线 + 关闭开关）。
- 颜色：`packages/ui/src/v2/styles/theme.css` 按文件头约定**三处同改**：`:root` 与 `[data-color-scheme="light"]` 追加同一组琥珀色系变量（优先复用既有 `--v2-brand-gold*` 等语义槽），再运行 `bun packages/ui/script/build-oc2-v2-overrides.ts` 重新生成 `packages/ui/src/theme/themes/oc-2.json`（运行时真正生效的是生成物）；不手改 `colors.css`，不手改 `oc-2.json`。
- `openhive-module-dirs.test.ts` 的 `moduleDirs` 加 `"personal-memory"`。

### 7.11 会话内 UI

- 右栏提醒行：`ai-session/ai-session-slot.tsx` 的提醒入口只挂一条统一 `MemoryAlertBand`，通过 `前置` 嵌入 `CaseAlertEntryConnected`（单行横带、各段等宽可点）；三态严格按 `GET /alerts`（`pending_count > 0` →「记忆提议：N」；0 →「记忆提议：0」；失败/不合法 →「记忆提议：失败」，不显示 0），各段经 `TooltipV2` 提供只含状态 / 数量 / 点击提示的悬停详情卡。
- `session-panel.tsx`：`SessionTurn` 的 `messageID` 是 **user 消息 id**，assistant 消息以 `parentID === userMsg.id` 归属该 turn；据此按提议/冲突记录的 assistant `message_id` 找到其 `parentID`，在对应 user turn 的 `SessionTurn children` 槽位挂载 `MemoryConfirmCard` / `MemoryConflictCard` / `MemoryApplyHint`（生效提示直接取该 assistant 消息的 `info.metadata["oh_personal_memory"].applyHints`）；卡片数据来自接口与消息 UI 元数据，不写消息历史；操作后最多显示一行 ≤20 字本地状态（如「已保存到我的记忆」）。
- 确认卡：头部「记忆提议 · AI 想记住」、四按钮「确认 / 改一改 / 只留本项目 / 不要」无默认选中、底部固定说明文字、无倒计时催办。冲突卡：头部「记忆冲突 · 与已有条目不一致」、左右并排、四选项文案按 spec FR-020（不使用 026 旧文案）、无默认、底部「不设默认；不选就保持原样」。

### 7.12 工作足迹 / 整理 / 体检

- 工作足迹（`footprint.ts` + `memory-footprint.tsx`）：从 `auth.project_meta.type`、现有项目/会话/文档聚合派生；12 个月明细 + 更早年度折叠；只显示月份/项目类型/时间范围/文档类型与数量；不落条目、不进索引、不进注入；关闭偏好立即停派生与展示；`work_footprint_summary` ≤300 字、受开关与预算约束。
- 整理（`tidy.ts` + 面板）：≤5 条建议，四类（合并近似 / 降级作用域 / 停用归档 / 修正矛盾），每条有理由；铁律与人设不参与降级；只建议不落盘；确认后走既有条目接口 + 审计；复用 026 面板模式；人工触发（或待确认阈值提示后触发）。
- 体检（`checkup.ts`）：六类问题（断链 `supersedes`、无效场景标签、指向已归档项目、缺来源、超预算常驻、重复标题）；只报告不修复；无问题明确返回。

### 7.13 导出 / 导入（详见 `contracts/storage-format.md` C-STORAGE-6/7）

- 导出：zip 含 `manifest.json`（版本、计数、逐文件 sha256）与整目录；markdown 为阅读版不可导入。
- 导入：`validate`（zip 安全校验、白名单路径、manifest/sha256、frontmatter 合法性、长度/闭集/限额）→ 返回摘要与 warning → 用户二次确认 → `commit`：现有目录复制到回滚点 `{root}/{userId}/.openhive/personal-memory-rollback/<YYYYMMDD-HHmmss>/` → 新内容解压到 `personalMemoryDir` 同父临时目录并重建索引 → 旧目录改名为临时备份 → 新目录 rename 为 `personalMemoryDir` → 清理临时备份（任一步失败恢复旧目录并清理临时目录）→ 写导入审计 `personal_memory.update`（`change_type:"import"`，不含正文）。校验失败/取消现有零改动；zip slip 防护；默认限额 50MB/5000 文件/2MB 单文件/5000 条目（可配）。

### 7.14 审计与偏好（详见 `contracts/audit-preferences.md`）

- `packages/auth/src/audit.ts`：`AUDIT_ACTIONS` 仅追加本期 `personal_memory.propose / confirm / reject / create / update / disable / delete` 7 个值；第二期 `admin_view`、`promote_*` 只写注释预留，本期不加入闭集、不产生事件（与 `contracts/audit-preferences.md` C-AUDIT-1 一致）。
- 写审计统一经 `audit-adapter.ts`：actor 取 `User.Service`；`detail` 白名单字段（不含正文、不含 `source.ref` 原值）；失败 catch+warn 不阻断业务。
- `packages/auth/src/preference.ts`：`PREFERENCE_KEYS` 追加 `personalMemory.applyHint`、`personalMemory.workFootprint`；`preferences.ts` `值合法` switch 加两个分支（仅 `"on" | "off"`）。

### 7.15 最小上游 diff 清单（全部加「【保留的定制 · 同步上游时不要丢】」）

| 文件 | 改动性质 | 最小 diff 要点 |
|---|---|---|
| `packages/opencode/src/skill/index.ts` | 适配既有 | 新增 `TIER.system`；`discoverSkills` 扫描固定系统目录；保留名低档来源丢弃 + logWarning |
| `packages/opencode/src/tool/registry.ts` | 适配既有 | +import；+`Tool.init`；builtin 数组 +4 项 |
| `packages/opencode/src/session/system.ts` | 适配既有 | Interface +`personalMemory`；实现委托领域库（权限合并风格仿 `skills`） |
| `packages/opencode/src/session/prompt.ts` | 适配既有 | system 数组 +1 项（含触发提示入参）；不改其它逻辑 |
| `packages/opencode/src/session/processor.ts` | 适配既有 | `text-end` 处调用 `stripApplyHintMarker` + 写消息 UI 元数据（在 `updatePart` 前） |
| `packages/opencode/src/server/routes/instance/httpapi/server.ts` | 适配既有 | +import + `router.use(OpenhivePersonalMemory...)` 一行 |
| `packages/opencode/src/server/openhive/preferences.ts` | 适配既有 | `值合法` switch +2 分支 |
| `packages/opencode/src/server/openhive/assets.ts` | 适配既有 | 草稿创建与提交 +保留名校验（共用函数） |
| `packages/opencode/src/server/openhive/archive.ts` | 适配既有 | 归档前调用有界检查点（try/catch，不阻断） |
| `packages/auth/src/workspace.ts` | 适配既有 | +`personalMemoryDirectory` 导出 |
| `packages/auth/src/audit.ts` | 适配既有 | `AUDIT_ACTIONS` +7 值（+预留注释） |
| `packages/auth/src/preference.ts` | 适配既有 | `PREFERENCE_KEYS` +2 值 |
| `packages/app` 接线 11 文件（含不变量测试）+ 2 既有测试更新 | 适配既有 | `topbar/{menu,user-menu-actions,topbar-connected,topbar}.ts(x)`、`pages/layout-new.tsx`、`workspace/{workspace-view,workspace-entry}.ts(x)`、`ai-session/{ai-session-slot,session-panel,projection-module}.tsx`、`openhive-module-dirs.test.ts`；既有测试 `topbar/menu.test.ts`、`topbar/user-menu-actions.test.ts` 随菜单项更新 |
| `packages/ui/src/v2/styles/theme.css` + `packages/ui/src/theme/themes/oc-2.json` | 适配既有 / 重新生成 | theme.css `:root` 与 `[data-color-scheme="light"]` 追加同一组琥珀变量；运行 `packages/ui/script/build-oc2-v2-overrides.ts` 重新生成 oc-2.json（不手改生成物） |

> 不改 `sql.ts`、不改 `session/instruction.ts`、不改 `session-ui` 核心、不改 `colors.css`、不新增迁移、`packages/auth/src/project-member.ts` 复用不改。

---

## 测试策略与 TDD 映射

### 测试分层（TDD-006）

| 层 | 范围 | 代表文件（实现期命名可微调，需含 FR 编号） |
|---|---|---|
| 领域单元 | frontmatter、条目校验、预算、作用域兼容、四动作、非事实扫描、标记剥离、导入校验 | `packages/opencode/test/personal-memory/*.test.ts` |
| 工具契约 | 四工具字段/上限/去重/预算/限制/非事实闸 | `packages/opencode/test/tool/personal-memory*.test.ts` |
| 会话集成 | contributor 渲染/缓存/字节稳定、触发提示、processor 剥离、元数据不回流、100 回合仿真 | `packages/opencode/test/session/personal-memory*.test.ts`（TS 测试标题含 `FR-029`、`FR-034` 等编号） |
| HTTP / 权限契约 | 所有端点、401、错误码、乐观并发、跨用户隔离、读失败、导入替换与回滚 | `packages/opencode/test/server/openhive-personal-memory*.test.ts` |
| skill 夹具 | 系统目录发现、`TIER.system` 防遮蔽、保留名 009 拒绝、SKILL.md/AGENTS.md 长度 | `packages/opencode/test/skill/personal-memory*.test.ts` |
| 前端组件 | 固定短语逐条断言、三态、无默认选中、空状态、表单、提醒行、导入二次确认 | `packages/app/src/personal-memory/*.test.tsx` + 既有 `user-menu-actions.test.ts` 更新 |
| skill 包校验（如带脚本） | 夹具结构、长度上限、FR 映射 | `skills/personal-memory/scripts/tests/test_frNNN_<slug>.py` |
| 覆盖校验（TDD-001） | 扫描测试标题（`FR-NNN` / `test_frNNN_`）确认 FR-001..060 每条至少一条用例 | `openhive-personal-memory-traceability.test.ts` |
| 真栈 / 真实模型 | 人工冒烟（quickstart §4）；不进入自动化断言 | 缺口表如实列 |

- **先红后绿**：每个任务先写失败用例（实得值记录），再最小实现到绿；**变异验证**：对关键约束（如「系统不得自动停用铁律」「预算整条截取」「非事实闸」「不回流模型」「保留名防遮蔽」「注入字节稳定」「导入失败现有不变」）列出拆点，拆掉实现用例必须变红。
- **无外部依赖（TDD-008）**：模型判定全走确定性桩；不联网、不调真实模型；夹具脱敏。
- **断言口径（TDD-007）**：结构化字段（错误码、返回字段、文件内容）与固定 UI 短语（`memory-copy.ts` 常量直接引用断言）；组件存在性断言用布尔比较避免 `toBeNull()` 假绿（`LEARNINGS #013-12`）。
- **未跑即未覆盖 / 缺陷回归先补用例（TDD-009/010）**：本 plan 阶段未跑任何测试；实现期每条缺陷先补失败用例。

### 用户故事 → 测试映射（MVP = US1–US10；第二期 US11–US13 不实现、不测试，仅契约预留）

| 用户故事 | 独立测试内容 | 层级 | FR |
|---|---|---|---|
| US1 显式维护与冷启动 | 空状态、示例不落盘、增改停删更正找回、长度/预算拒绝、读取失败 | 单元 + 组件 + 集成 | FR-002～009、023、040、042、044–045、051 |
| US2 说「记住」确认卡 | 非事实闸、归类/`kind_reason`、四按钮、改类别重校验、拒绝 fingerprint、首次说明、审计 | 单元 + 集成 + 组件 | FR-011～017、022、043、044 |
| US3 规矩常驻注入 | 作用域过滤、优先级分组、固定声明、预算整条截取、下一回合生效、归档恢复、生效提示 | 单元 + 集成 + 真栈（人工） | FR-024～029、041 |
| US4 资料按需检索 | 三工具字段/上限/去重/预算/未变/不返回内部数据/不自动召回 | 单元 + 集成 | FR-030～034 |
| US5 AI 主动提议与节制 | 触发点、三问闸、最窄作用域、卡/调用上限、2 次拒绝静默、fingerprint、无变化零消息 | 单元 + 集成 | FR-012～015、018、021、035 |
| US6 四动作与冲突四选一 | 四动作落盘、冲突卡双方原文/四选项无默认/不自动覆盖、归档可回滚 | 单元 + 组件 + 集成 | FR-019～020、023 |
| US7 长期上下文不膨胀 | 100 回合仿真：注入恒 ≤1500 字/≤30 条、历史无卡片/标记、检索 ≤6000、调用封顶、待确认不进 system、日志指标 | 单元 + 集成 + 真栈（人工） | FR-026、028–029、032–035 |
| US8 隐私、个人权利与审计 | 身份隔离、导出、导入（校验后替换+回滚）、软硬删除、审计闭集、跨用户拒绝、目录不随项目归档 | 单元 + 集成 + 权限 | FR-001、003、009、022–023、051–053、060 |
| US9 我的记忆页与会话 UI | 菜单入口、三段式、左栏/中栏/空状态/表单、提醒行三态、确认卡位置、固定短语、无默认 | 组件 + 集成 | FR-002、016、036–045 |
| US10 工作足迹/整理/体检 | 足迹聚合与开关与工具、整理 ≤5 建议与不自动改、体检六类只报告 | 单元 + 组件 + 集成 | FR-046～050 |
| US11–US13（第二期） | 不实现；契约预留；无测试 | — | FR-054～059（预留） |

### 缺口（如实列，不伪装覆盖）

- 真实模型判定 / 真实 LLM 触发「记住」与检查点：自动化测试用桩；实现完成后真栈 + 真实模型人工冒烟（quickstart §4），结果记 `state.md`。
- 真栈端到端（多窗口会话、浏览器截图、实际持久化）：`quickstart.md` 列出步骤；本阶段未起栈、未跑。
- 第二期全部功能（管理员审计查看、提升、批量确认、平台定时备份、冲突清单页、`review_at` 主动提醒）：仅契约预留。
- 警种标签字典：当前无字段；MVP 场景标签只用 `project_meta.type`。
- 平台定时备份覆盖用户级目录：第二期 FR-056；MVP 用导出/导入。
- Windows 与 Linux 的 rename/权限差异：实现期用临时目录+同父 rename 并在测试中覆盖；真实部署目录需真栈核对。

---

## 风险、边界与第二期预留

1. **上游合并冲突**：所有既有文件改动集中在 7.15 清单，均为「加」式并带保留定制注释；实现期按能力（存储→注入→工具→路由→前端→导入导出）拆分提交，不混重构；`bun install` 后检查 `bun.lock` 未被镜像污染（本期无需新增依赖，理论上 `bun.lock` 不变）。
2. **上下文膨胀**：多层硬上限 + 不落消息 + 字节稳定 + 检查点零消息；测试以 100 回合仿真钉住。
3. **隐私与合规**：非事实闸在 `memory_propose` 执行层；检索/注入/摘要不含 `source.ref` 与事实；审计不含正文；管理员查看第二期前无任何路径。
4. **系统 skill 被遮蔽**：新增 `TIER.system` 最高档 + 保留名防遮蔽 + 009 保留名拦截；测试钉住同名项目 skill 不生效。
5. **文件系统可靠性**：原子写、乐观并发、索引可重建、导入回滚点与 zip slip 防护；读取失败不显示 0、不阻塞会话。
6. **第二期预留（本期不实现、不注册、不产生数据）**：管理员审计查看（`personal_memory.admin_view`、治理台只读界面）、提升为单位共享接 009（`personal_memory.promote_*`、`_promotions.json` 写入）、批量确认、平台定时备份、冲突清单页与批量处理、`review_at` 主动提醒。`_promotions.json` 结构先定、始终空数组。

---

## Complexity Tracking

> **无 Constitutional Check 违例，无需例外表。**

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| （无） | — | — |

**说明**：本方案未触发任何宪法违例。所有新增均落在既有架构与设计系统内：领域库为单个新目录、工具走现有 registry、注入走现有 system contributor、路由走现有 HttpRouter 模式、skill 走现有内核发现机制（仅加最高档与保留名保护）、前端走现有三段式骨架与 session-ui 槽位、数据落用户级文件与现有会话/消息元数据（不新增表/账号/权限资源/第三方依赖）。

---

## Phase 0 / Phase 1 产物与下一步

- **Phase 0**：[research.md](./research.md)（14 项决策、接缝逐条结论、复用矩阵、缺口、风险）
- **Phase 1**：[data-model.md](./data-model.md)、[contracts/](./contracts/)（6 份契约）、[quickstart.md](./quickstart.md)
- **本阶段未做**：未创建 `tasks.md`（待 `/speckit-tasks`）；未改任何源码；未运行测试（本阶段仅文档）；未 commit / push。
- **下一步**：用户审阅本 plan 与契约 → `/speckit-tasks` 拆分任务（按 TDD 先红后绿、逐任务可验证） → `/speckit-implement`（或 `run-feature`）实现。
