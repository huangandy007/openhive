# Implementation Plan: 语音专有名词表（全局默认 + 项目/案件）MVP

**Branch**: `032-voice-glossary` | **Date**: 2026-12-28 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/032-voice-glossary/spec.md`（基于 `docs/superpowers/specs/2026-12-28-voice-glossary-design.md`，经 2026-12-28 `/speckit-clarify` 明确 MVP 边界）

> **MVP 边界（澄清已锁定）**：本计划**不包含** STT 按会话热词下发链路（前端取热词、WS 配置消息、STT 启动层改造、STT 热词 80 条截取）；该部分是 Phase 2，设计文档已记录但不在本计划/任务内。本计划只做：PostgreSQL 词表存储 + kernel API/自动合并生效 + 语音面板弹窗 + 管理员全局表页 + 降级/旧兼容/清理/回归。

## Summary

为语音校对/段落排版/审讯整理/事实校验增加一个产品化的专有名词表：

- 一张逻辑表（专有名词 + 领域术语/固定表述），两个作用域：`global`（≤100 条）与 `project`（≤200 条，仅项目属主可写、普通成员只读；平台管理员仅写全局表）。
- 数据存储复用现有业务 PostgreSQL `auth` schema、`OpenhivePg` 连接池、auth 迁移体系、项目成员角色判定与用户身份/管理员判定；不新建数据库、不新建连接池、不新建权限模型。
- 内核新增 `/openhive/voice/glossary` 管理接口，并在既有 `/proofread`、`/paragraph`、`/record` 请求中自动读取“项目 → 全局 → 旧请求 glossary → 环境变量”合并词表（≤200，仍复用既有 `整理专名词表`/校对提示词/结构校验）；数据库/接口失败一律 fail-open，不阻塞语音与校对。
- 前端复用既有 `useDialog` + `DialogV2`、`settings-v2` Tabs、`currentProject`、`useAuthSession`、toast、i18n 与 API 客户端注入模式：文档语音面板新增“专有名词”弹窗；现有设置对话框增加全局词表管理员页；不新建项目设置页/项目侧栏入口、不新增前端框架或本地存储。
- 旧 `OPENHIVE_VOICE_GLOSSARY` 与请求 `glossary` 保持兼容读取，**不自动迁移/导入**到数据库；默认交付不含验证文章词条，交付前清理临时验证环境变量与 STT 验证配置。
- 所有实现按 TDD 先红后绿；FR 001–024 全覆盖，真实模型/人工/真栈验收单列缺口。

## Technical Context

**Language/Version**: TypeScript 5.8 / Bun 1.4.4 / SolidJS 1.9.10（前端）/ Python 3.12（现有 STT 启动层，不在 MVP 修改）

**Primary Dependencies**:
- 现有：`effect` 4.0.0-beta.83、`effect/unstable/http` HttpRouter、`drizzle-orm` + `@opencode-ai/auth`、`@opencode-ai/ui`（DialogV2/TabsV2/Icon/Button）、`@solidjs/router`、`ai` SDK（既有校对/整理调用）
- **不新增 npm/Python 依赖、不改上游高频文件、不改 STT 启动层/WS 协议**

**Storage**:
- PostgreSQL `auth` schema 新表 `auth.voice_glossary`（迁移 `packages/auth/src/migrations/0054_voice_glossary.sql` + down）
- 复用 `packages/opencode/src/server/openhive/pg.ts` 的 `OpenhivePg.Service` 共享连接池；不新建连接池
- 不使用项目文档、YAML/JSON 文件、localStorage/IndexedDB、每用户 SQLite

**Testing**:
- `packages/auth`：PGlite 兜底真实驱动（`@opencode-ai/auth/test-support` 的 `startProductionDb()`、`migrate()`）、`migrate.real-pg.test.ts` 表清单同步；纯函数单测
- `packages/opencode`：`bun test` + `testEffect` + 真 PGlite/HTTP 路由测试（复用 `startProductionDb`/`migrate`/`signToken`/`HttpApiApp.routes`/`ConfigProvider` 模式）；既有 `openhive-voice-proofread*.test.ts` / `openhive-voice-structure*.test.ts` 回归
- `packages/app`：happy-dom 组件测试 + 注入假 `GlossaryApi`/假 fetch；复用 `voice-panel.test.tsx`、`settings-v2` 测试模式与 `data-slot` 语义槽断言
- 真实/人工验收：真栈（真实 Chromium + 真内核/现有 STT）验证词表弹窗、保存即生效、项目隔离与清理；真实模型质量与多用户人工验证另记

**Target Platform**: 公安内网离线桌面浏览器（Windows 本机开发，Linux 容器/目标机部署）；内核与 STT 分离部署、STT 多 CPU 节点经 nginx 分发（MVP 不改 STT/nginx）

**Performance Goals**:
- 词表接口：单次读取/写入与少量行（≤300 行）操作，目标 P95 < 200ms（不含网络与 DB 建连）；不引入新缓存，保存后下一次请求立即可见
- 校对/段落/整理：每次请求仅增加一次/两次轻量 DB 查询（访问 `auth.voice_glossary`，按 scope/project 索引），失败 fail-open；不显著增加现有校对延迟
- 词表 UI：打开即读取一次；保存/错误反馈即时；不阻塞语音录音与既有校对流程

**Constraints**:
- 必须遵循 `D:/project/study/openhive/.specify/memory/constitution.md`：最小化上游冲突、品牌配置化、权限下沉执行层、侵入用“加”不改
- 不新增依赖；不修改 `sql.ts`/上游核心 `session`/`provider` 高频文件
- 词条原文不入日志/错误/URL/审计文本；不写 localStorage/IndexedDB；项目词表仅项目成员可见，全局词表仅登录用户可见
- 每次保存整表替换、事务原子、无半截写入；并发最后提交为准
- 项目词表写权限仅 `owner`（现有 `project_member` 只有 owner/member，不新增角色）；平台管理员 `User.Info.isAdmin` 仅管理全局表
- MVP 不做 STT 按会话热词下发、不做自动候选/纠错词对/个人词表/统计

**Scale/Scope**:
- 全局 ≤100 条、项目 ≤200 条、单条 2–30 字符；合并生效 ≤200 条
- 目标用户为一线民警，按项目/案件共享复用；1 个新增表、1 组后端路由、1 个前端弹窗、1 个设置页签、1 个 API 客户端；4 个用户故事 / 24 条 FR

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条款 | 本方案落点 | 结论 |
|---|---|---|
| I. 最小化上游合并冲突（不可违背） | 新增迁移/新文件；对 fork 自有语音文件只做最小适配（复用 `整理专名词表`/提示词）；不改上游 `sql.ts`、session/provider 核心高频文件；不改 STT 上游源码 | PASS |
| II. 品牌化走配置，不硬编码核心 | 无品牌名/环境值硬编码；词表为空时完全走既有行为；不写死文章词条 | PASS |
| III. 物理隔离优先 | 词表是项目级共享业务数据，按既有平台约定落共享 PG `auth` schema（同 `project_member`/`project_asset_enablement`）；不塞入每用户 SQLite/项目文件；项目/全局作用域隔离由表约束 + 服务端权限双守 | PASS |
| IV. 权限下沉到执行层 | 项目词表读写复用现有 `成员角色`/`过门`（含老项目归属 fallback）与 `User.Service`；全局写复用 `User.Info.isAdmin`；前端隐藏/置灰不作为授权；后端 401/403 兜底 | PASS |
| V. 侵入是「加」不是「改」 | 新表/新 auth 数据模块/新内核路由/新前端 API 与弹窗组件/新设置页签；仅在既有 `voice-proofread.ts`、`voice-structure.ts`、`voice-panel.tsx`、`settings-v2/dialog-settings-v2.tsx`、`server.ts` 等 fork 文件做最小增量接线 | PASS |
| 前端设计系统 | 复用既有 `DialogV2`、`TabsV2`、按钮/图标/toast/i18n token，不新增颜色/字号硬编码；组件复用现有设置/语音面板样式类 | PASS |
| 质量门禁 | TDD 证据（先红后绿 + 变异）、受影响 package 测试/typecheck/lint、真实环境未跑如实记录 | PASS（测试计划见下） |

**Post-Phase 1 re-check**: 设计未引入新依赖/新库/新权限模型/上游高频改点；仍然 PASS。

## 复用优先设计决策（Reuse-First Matrix）

> 用户硬约束：**新功能优先复用源码已有实现，已有能力适配而非重建，防止重复造轮子**。下列每一项均指明复用对象；新增仅限本功能确实不存在的能力。

| 需求/能力 | 复用的现有实现 | 本方案做法（适配/新增） |
|---|---|---|
| PostgreSQL 连接池 | `packages/opencode/src/server/openhive/pg.ts` 的 `OpenhivePg.Service` + `Layer` | 新路由与新词表解析器在层构造期 `yield* OpenhivePg.Service`，请求期调用 `pg()`；**不新建连接池/不直接 `connect()`** |
| DB 迁移与记账 | `packages/auth/src/migrations/`、`@opencode-ai/auth/migrate` 的 `migrate()`/`rowsOf()`；迁移写法与 `0053_asset_site_skill.sql` 风格 | 新增 `0054_voice_glossary.sql` + `.down.sql`；更新 `migrate.real-pg.test.ts` 预期表清单；不在事务中写 `CONCURRENTLY` |
| 项目成员/属主判定 | `packages/opencode/src/server/openhive/project-actor.ts` 的 `成员角色`、`case-ui-routes.ts` 的 `过门`（含 `要属主`）与 `@opencode-ai/auth/project-member` 的 `rolesOf`/老项目 `project_ext` fallback | 词表管理路由直接复用 `过门`/`成员角色`（含 400/401/403 语义与老项目属主）；**不另写 SQL 角色判断/老项目判断** |
| 系统管理员判定 | `User.Service` + `User.Info.isAdmin`（同 `case-trusted-skill.ts`、`governance` 路由口径） | 全局词表写接口用 `isAdmin` 判定；前端设置页签用 `useAuthSession()?.identity?.isAdmin` 控制可见；不新增角色/权限表 |
| 当前项目定位 | `AnchorWorkspace`/`ProjectLocation` 中间件已改写 `x-opencode-directory`；`voice-proofread.ts`/`voice-structure.ts` 已有 `目录(request)` + `InstanceStore.provide` + `InstanceRef` 模式 | 管理 API 采用既有项目路由的显式 `projectId` query/body 模式（前端读既有 `currentProject()?.id`）；自动校对/排版/整理沿用目录头 + `InstanceRef` 解析项目 ID；统一收进共享 resolver |
| 词条整理/合并/上限 | `packages/opencode/src/server/openhive/voice-proofread.ts` 的 `整理专名词表`（trim/去重/最多 200/合并请求+环境）与 `建校对提示`/`系统提示` | 继续复用 `整理专名词表` 完成去重/合并/200 上限；新 DB 词表按“项目→全局→请求→环境”拼入其入参，**不复制提示词/不新增第二套合并实现**；`voice-structure.ts` 复用同一解析结果 |
| 语音 API 客户端模式 | `packages/app/src/voice/proofread-api.ts`（同源 fetch、可注入、超时、无 SDK 依赖、路径字面量独立）与 `openhive-fetch.ts` | 新增 `glossary-api.ts` 照其模式；复用 `ProofreadFetch` 类型形状/注入方式；**不新增 SDK endpoint，不改生成协议** |
| 弹窗组件 | `@opencode-ai/ui/v2/dialog-v2` 的 `DialogV2/DialogHeader/DialogBody/DialogFooter/DialogTitle` + `useDialog()`（`big-file-dialog.tsx`、`file-create-dialog.tsx`、`file-delete-dialog.tsx` 已用模式） | 新 `VoiceGlossaryDialog` 复用同一 `useDialog`/DialogV2；挂在现有 `voice-panel.tsx` 操作栏；不新建 modal 基础设施 |
| 设置对话框页签 | `packages/app/src/components/settings-v2/dialog-settings-v2.tsx` 的 `TabsV2`（当前活跃设置入口由 `settings-dialog.tsx` 动态加载 `settings-v2/index.tsx`） | 新增 `SettingsGlossaryV2` 并在 `settings-v2` 增加管理员页签；复用现有样式类 `settings-v2-*` 与 `useAuthSession` 可见性；**不新建系统管理页面/项目设置页** |
| 当前项目信号 | `packages/app/src/project/current-project.ts` 的 `currentProject()`/`setCurrentProject`（唯一写点，Cookie/Header 已同步） | 弹窗/API 从 `currentProject()?.id` 取 `projectId`；不新增项目上下文/store/Cookie |
| i18n / 提示 | `packages/app/src/i18n/en.ts`、`zh.ts` 既有键；`@/utils/toast` 的 `showToast`；`useLanguage` | 新增 `voice.glossary.*` / `settings.glossary.*` 文案键并复用提示；不改语言切换机制 |
| 后端路由组织 | `packages/opencode/src/server/routes/instance/httpapi/server.ts` 的 `HttpApiApp.routes` 组合与 `Layer.provide(OpenhivePg.layer)` 既有写法；`voice-proofread.ts`/`voice-structure.ts` 的 `HttpRouter.use` + 构造期捕获依赖模式 | 新 `OpenhiveVoiceGlossary.routes.pipe(Layer.provide(OpenhivePg.layer))` 注册；现有 `OpenhiveVoiceProofread.routes`/`OpenhiveVoiceStructure.routes` 以最小方式注入词表解析器（仍用构造期捕获）；不改变路由框架 |
| 身份注入与测试夹具 | `startProductionDb()`/`migrate()`/`signToken`/`UserIdentity.COOKIE_NAME`/`testEffect`/`HttpApiApp.routes`（`openhive-voice-proofread-route.test.ts`、`openhive-categories.test.ts`） | 后端路由测试复用同一套 PGlite/HTTP 夹具；不造第二套登录/起库器 |
| 事务与原子写 | `packages/opencode/src/server/openhive/case-store.ts` 的 `inTransaction`（驱动 `transaction` + statement_timeout） | `PUT` 整表替换在同一事务内完成；必要时事务内 `pg_advisory_xact_lock` 保护上限计数；不新增事务封装 |
| 项目数据模型/时间 | `@opencode-ai/auth/project-member.ts` 的 `authSchema`/`drizzle` 表模型、`rowsOf`、`nowSeconds`（Unix 秒） | `packages/auth/src/voice-glossary.ts` 按同一模型/读取约定实现；时间统一秒级 |
| 旧兼容 | `整理专名词表(请求词表, process.env[词表环境变量])` 的既有实现/测试 | 保留请求 `glossary` + 环境变量合并逻辑与测试；数据库词表作为更高优先级来源插入；不自动导入 env |

**没有复用/新增的必要项（仅这些）**：
- PostgreSQL 新表 `auth.voice_glossary` 与对应 `auth` 数据访问模块（功能本身不存在）；
- 内核词表管理 API 路由（`GET/PUT /openhive/voice/glossary*`）；
- 前端 `glossary-api.ts` 客户端、专有名词弹窗、设置对话框全局词表页签（界面本身不存在）；
- 目录→项目 ID + 词表读取的共享 resolver（将既有 `目录`/`InstanceStore+InstanceRef` 模式收成一个共享函数，防止在 proofread/structure/glossary 三处各复制一份）。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/032-voice-glossary/
├── spec.md
├── plan.md              # 本文件
├── research.md          # Phase 0 决策与证据
├── data-model.md        # Phase 1 数据模型/DDL/合并算法
├── quickstart.md        # Phase 1 验收/命令/清理指南
├── contracts/
│   ├── glossary-http.md # 后端 HTTP 契约
│   └── glossary-ui.md   # 前端入口/槽位/文案/权限契约
├── checklists/
│   └── requirements.md  # spec 质量清单
└── tasks.md             # Phase 2 输出（/speckit-tasks 生成，不在本命令创建）
```

### Source Code (repository root)

```text
packages/auth/src/
├── migrations/
│   ├── 0054_voice_glossary.sql          [新增] 表/约束/索引/注释
│   └── 0054_voice_glossary.down.sql     [新增] 回滚
├── voice-glossary.ts                    [新增] 表模型/限额常量/验证规范化/查询与原子替换 SQL
├── voice-glossary.test.ts               [新增] PGlite + 纯函数测试
├── migrate.real-pg.test.ts              [改] 真 PG 预期表清单加 voice_glossary
├── project-member.ts                    [复用] rolesOf/projectMeta 等
├── migrate.ts / time.ts / test-support.ts [复用] 迁移/秒级时间/起库夹具

packages/opencode/src/server/openhive/
├── voice-glossary-store.ts              [新增] 共享 resolver：目录解析/InstanceRef 项目 ID/成员校验/DB 读取（无循环依赖，供 proofread/structure/routes 复用）
├── voice-glossary.ts                    [新增] HTTP 路由 + 词表快照/管理/权限接线（复用 store + 过门 + 整理专名词表）
├── voice-proofread.ts                   [改] 最小适配：复用 store 读取 DB 词表并拼入既有 整理专名词表/提示词；目录解码收进 store 复用；保留旧 glossary/env 兼容与 fail-open
├── voice-structure.ts                   [改] 最小适配：复用同一 resolver/合并来源；不复制词表合并逻辑
├── project-actor.ts                     [复用] 成员角色判定（含老项目）
├── case-ui-routes.ts                    [复用] 过门（401/403/属主校验）
├── pg.ts                                [复用] OpenhivePg 共享连接池
├── case-store.ts                        [复用] inTransaction
├── server.ts（routes/instance/httpapi） [改] 注册 OpenhiveVoiceGlossary.routes + 为 voice 路由提供 OpenhivePg.layer
└── 其它（categories/assets 等）          [复用] 路由/错误响应/管理员/过门模式参考，不修改

packages/opencode/test/server/
├── openhive-voice-glossary.test.ts        [新增] 规则/合并/API/权限/限额/fail-open
├── openhive-voice-glossary-route.test.ts  [新增] 真 PGlite + HTTP 路由（401/403/400/409/200）
├── openhive-voice-proofread*.test.ts      [改/扩] DB 词表合并顺序/即时生效/fail-open/旧兼容
└── openhive-voice-structure*.test.ts      [改/扩] paragraph/record 同源词表

packages/app/src/
├── voice/glossary-api.ts                  [新增] 同源 fetch 客户端（注入/超时/解析）
├── voice/glossary-api.test.ts             [新增]
├── center/views/richtext/voice-glossary-dialog.tsx       [新增] 项目/全局词表弹窗（复用 DialogV2）
├── center/views/richtext/voice-glossary-dialog.test.tsx  [新增]
├── center/views/richtext/voice-panel.tsx  [改] 增加“专有名词”按钮 + 注入 glossaryApi/projectId；复用既有操作栏
├── center/views/richtext/voice-panel.test.tsx [改] 新入口/权限/失败态
├── center/views/richtext-view.tsx         [改] 可选注入 glossaryApi/projectId 透传（保持现有 props 兼容）
├── components/settings-v2/glossary.tsx    [新增] 管理员全局词表页
├── components/settings-v2/glossary.test.tsx [新增]
├── components/settings-v2/dialog-settings-v2.tsx [改] 增加管理员可见的“专有名词表”页签
└── i18n/en.ts / zh.ts                     [改] 新增 voice.glossary.* / settings.glossary.* 键
```

**Structure Decision**: 单仓库全栈 feature，后端数据层放 `packages/auth`（与 `project_member`/迁移同一真相层），内核业务放 `packages/opencode/src/server/openhive`，前端放现有 `packages/app/src/voice` + `richtext` + `settings-v2`；不新增 package/service/构建入口。所有路径复用现有 monorepo 分层与依赖方向（前端不 import 后端内部；API 路径字面量各自独立）。

## Detailed Design

### 1. 数据层（`packages/auth`）

1. **迁移 `0054_voice_glossary.sql`**：
   - 建表 `auth.voice_glossary`：`id text PRIMARY KEY`、`scope text NOT NULL CHECK (scope IN ('global','project'))`、`project_id text`、`term text NOT NULL CHECK (char_length(term) BETWEEN 2 AND 30)`、`created_by text REFERENCES auth.user(id) ON DELETE SET NULL`、`time_created integer NOT NULL`、`time_updated integer NOT NULL`；
   - `CHECK ((scope='global' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL))`；
   - 唯一索引：`voice_glossary_global_term_unique ON auth.voice_glossary(term) WHERE scope='global'`；`voice_glossary_project_term_unique ON auth.voice_glossary(project_id, term) WHERE scope='project'`；查询索引 `voice_glossary_project_idx(project_id) WHERE scope='project'`；
   - 注释说明字段/时间秒/`project_id` 无外键原因（项目本体在每用户 SQLite）；遵循 `migrations/README.md`：无 `CONCURRENTLY`、`--> statement-breakpoint` 单独成行、多语句向下兼容；down 文件 `DROP TABLE IF EXISTS auth.voice_glossary`；
   - 更新 `migrate.real-pg.test.ts` 预期表清单（新增 `voice_glossary`）。
2. **`packages/auth/src/voice-glossary.ts`**（唯一数据/规则出口）：
   - 导出 `VOICE_GLOSSARY_LIMITS`（global:100/project:200/effective:200/termMin:2/termMax:30）与 `normalizeVoiceGlossaryTerms(raw)`（trim、去空、校验长度/禁用字符、同层精确去重、保留顺序、返回 `{ok:true,terms}` 或 `{ok:false, code, index?}`；**错误对象不携带词条文本**）；
   - `voiceGlossary` Drizzle `authSchema.table` 模型；
   - `listVoiceGlossary(db, {scope, projectId?})`：返回稳定排序（`time_created asc, term asc`）词条；`listGlobalVoiceGlossary(db)`；
   - `replaceVoiceGlossaryTerms(db, {scope, projectId?, terms, userId, now})`：在调用方事务内执行（复用 `inTransaction`）；`pg_advisory_xact_lock(hashtext(scope+':'+projectId))` 保护并发/计数；按差异删除旧行、插入新行（保留已有行 `time_created`，更新 `time_updated`；新增行 `id=crypto.randomUUID()`、`created_by=userId`、`time_created/time_updated=now`）；任何校验/约束错误抛出，调用方事务回滚；
   - `project_owner`/成员判定不在此模块（复用 `project-actor.ts` / `过门`），保持数据/权限分离；auth 模块不 import opencode。
3. 不自动导入 `OPENHIVE_VOICE_GLOSSARY`；不做审计事件（仅行内 `created_by/time_*`）。

### 2. 内核词表 API 与 resolver（`packages/opencode`）

1. **`voice-glossary-store.ts` + `voice-glossary.ts`**：
   - `voice-glossary-store.ts` 提供 `目录(request)` 与 `解析项目词表`/`建词表读取依赖`（无 route/无 HTTP 依赖）；`voice-glossary.ts` 提供路由。
   - `PATH = { projectGlossary: "/openhive/voice/glossary", projectWrite: "/openhive/voice/glossary/project", global: "/openhive/voice/glossary/global" }`（具体契约见 `contracts/glossary-http.md`）。
   - 依赖层构造期捕获：`OpenhivePg.Service`、`Database.Service`、`InstanceStore.Service`（自动解析用）；`User.Service` 在请求期 `Effect.serviceOption`（身份门会注入）。
   - **管理接口**：
     - `GET /openhive/voice/glossary?projectId=...`：校验登录/成员（复用 `过门` 的成员分支或 `成员角色`；建议直接复用 `过门(deps, projectId)`，`Deps` 为 `{ pg: openhivePg.pg(), database }`）；读项目+全局+合并快照，返回 `canManageProject = role === "owner"`、`canManageGlobal = user.isAdmin`；404/400/403 沿用 `过门` 语义。
     - `PUT /openhive/voice/glossary/project`：`body={projectId, terms}`；先身份 401 → 读体 400 → `过门(..., {要属主:true, 已知身份, 属主拒绝文案})` → `normalizeVoiceGlossaryTerms` → 超限 409 → `inTransaction(pg, tx => replaceVoiceGlossaryTerms(...))` → 返回最新快照；失败不改变原词表。
     - `GET /openhive/voice/glossary/global`：登录可读；返回 `{global, limits, counts, canManageGlobal}`。
     - `PUT /openhive/voice/glossary/global`：登录 → body 校验 → `user.isAdmin`（403）→ normalize → 上限 409 → 原子替换 → 返回全局快照。
   - **自动解析器**（在 `voice-glossary-store.ts`，供 proofread/structure/routes）：
     - `目录(request)` 兼容解码 `x-opencode-directory`（与现有 `voice-proofread.ts` 同口径；收成共享导出，避免三份复制）；
     - `解析项目词表(directory, userId)`：`InstanceStore.provide({directory}, InstanceRef)` 取 `project.id`（实例不可用/异常 → 无项目词表）；再用 `成员角色({pg,database}, userId, projectId)` 确认成员（非成员 → 不返回项目词；仍可返回全局）；用 `listGlobalVoiceGlossary` + `listVoiceGlossary(project)` 读取；任何 DB/解析异常 `Effect.catchCause` 返回空 `{project:[],global:[]}`（fail-open），不打印词条原文；
     - `建词表读取依赖` 返回 `{ read(request,userId): Promise<{project,global}> }` 供路由构造期注入；测试可注入假 resolver，不触网/不强行加载实例。
   - 管理接口的 `projectId` 采用显式 query/body（与 `case-ui-routes`/`case-ingest-routes` 既有项目入口一致）；自动校对/排版/整理无显式 projectId，复用现有目录上下文与 `InstanceRef`，不要求前端传词表/项目 ID。

2. **接入 `voice-proofread.ts` / `voice-structure.ts`（最小改）**：
   - 保留 `整理专名词表(请求词表, 环境词表)` 与 `建校对提示`/`系统提示` 不变；在路由构造期捕获词表 resolver，把请求期读取结果与请求词表/环境变量按顺序传入：
     `${整理专名词表([...项目, ...全局, ...(请求词表 ?? [])], process.env[词表环境变量])}`（项目→全局→请求→环境，既有 trim/去重/200 上限复用；若 resolver 失败返回空数组也不会改变旧行为）；
   - 保持空文本/超长/模型失败 fail-open 原路径；空 DB/空词表时行为与当前完全一致；
   - `voice-structure.ts` 的 `paragraph`/`record` 同样复用解析结果（可把“读取+合并”抽成 `voice-proofread.ts` 导出或 `voice-glossary.ts` 提供纯函数，供两处各调用一次，不复制合并逻辑）；
   - 路由注册：`server.ts` 新增 `OpenhiveVoiceGlossary.routes.pipe(Layer.provide(OpenhivePg.layer))`（以及 `Database` 若未在应用层已有；按现有 `OpenhiveCaseUiRoutes` 同写法）；给 `OpenhiveVoiceProofread.routes`/`OpenhiveVoiceStructure.routes` 也提供 `OpenhivePg.layer`（同一 `Layer` 对象记忆化，不新增连接池）。
   - 不在内核层改 `voice-proofread` 的提示词规则（提示词已在前置修复中更新并测试）；本次只增加 DB 词表来源，无新 LLM 调用。

### 3. 前端 API 与入口（`packages/app`）

1. **`packages/app/src/voice/glossary-api.ts`**：
   - 类型：`GlossarySnapshot`、`GlobalGlossarySnapshot`、`GlossaryApi`；方法 `project(projectId)`, `saveProject(projectId, terms)`, `global()`, `saveGlobal(terms)`；
   - 复用 `proofread-api.ts` 的 `ProofreadFetch` 类型（或同形状类型）、同源 `fetch`、`credentials:"same-origin"`、可注入 fetch、超时（如 15s）与响应形状严格校验（形状不符返回 `failed`，不抛异常）；
   - 路径字面量与后端独立（`#003-05` 风格）；不写 localStorage/IndexedDB；错误解析 `{error, code}` 返回给 UI 展示（不显示词条原文）。
2. **`VoiceGlossaryDialog`**（`center/views/richtext/voice-glossary-dialog.tsx`）：
   - 使用 `useDialog` + `DialogV2/DialogHeader/DialogBody/DialogFooter/DialogTitle`，复用 `@opencode-ai/ui/button` / 既有 `钮类` 风格，不新建弹窗基础；
   - Props：`api?`（默认 `createGlossaryApi()`）、`projectId?: string`（默认由项目上下文/currentProject 传入）、`onClose?`；打开时调 `api.project(projectId)`；加载/错误/加载失败状态；
   - 展示：项目词条文本区（每行/逗号/顿号批量支持）、只读全局词列表、`counts`（项目/全局/生效 + limits）、`canManageProject` 权限（非 owner 只读并禁用保存）；保存按钮调 `api.saveProject`；保存成功刷新快照并 toast/内联提示；失败显示服务端错误且保留当前编辑内容；
   - 唯一输入规范化在客户端仅做“按换行/逗号/顿号切分为 terms 数组并 trim”；长度/字符/去重/上限由服务端最终校验（客户端不复制规则，服务端错误原样显示）；不写浏览器存储；
   - 首版不做自动候选导入/错词对/统计；在 UI 不承诺 STT 热词生效（MVP 无此通道）。
3. **语音面板入口**（`voice-panel.tsx` + `richtext-view.tsx`）：
   - 在现有展开态操作栏（话筒/字号/清空/插入同一行）末端增加“专有名词”按钮（`data-slot="document-voice-glossary-open"`），复用既有 `动作钮类` 与 `onMouseDown preventDefault` 约定；不挤压操作栏/不新增第二行动作栏；
   - `DocumentVoiceProps` 新增可选 `glossaryApi?`、`projectId?`/`currentProjectId?`（默认 `() => currentProject()?.id`）；`RichtextView`/`创建RichtextView` 增加对应可选注入（保持现有 `glossary` prop 兼容但不作为生产词表来源）；测试可注入假 API/projectId；
   - 录音/校对过程中打开弹窗不取消/不干扰状态；词条保存不修改当前草稿或正在进行的操作；无 `projectId` 时弹窗显示定位失败提示，不崩溃。
4. **管理员全局设置页**：
   - 新增 `components/settings-v2/glossary.tsx`（`SettingsGlossaryV2`），复用 `settings-v2` 样式与加载/保存/错误模式；调用 `GlossaryApi.global()/saveGlobal()`；展示全局词条、条数/上限、只读/可写；非管理员 403 时只读/提示；
   - 在 `settings-v2/dialog-settings-v2.tsx` 新增页签（仅 `useAuthSession()?.identity?.isAdmin === true` 时显示；复用 `TabsV2.Trigger/Content` 与现有 `Icon`；不改其他设置页）。不修改旧 `dialog-settings.tsx`（当前入口动态加载 `settings-v2`）。
5. **i18n**：在 `packages/app/src/i18n/en.ts` / `zh.ts` 增加 `voice.glossary.*`、`settings.glossary.*` 文案（其他语言按现有 fallback 机制；不新增语言系统）；所有按钮/状态/错误 key 单一出处，组件不硬编码中文 except tests?

### 3. 合并与校验算法（精确规则）
- 词条规范化（服务端唯一权威）：按输入顺序迭代；非字符串/空白跳过或报错（API 要求 `string[]`，数组项非字符串 → 400）；trim 后空串剔除；长度 <2 或 >30 → 400 `invalid_term`（不返回原词）；包含空白/中英文逗号/顿号/换行 → 400 `invalid_term`；同层精确去重保留首次；超过上限（global 100/project 200）→ 409 `too_many_terms`（服务端不部分写入）。数据库约束同时兜底 scope/project/长度/唯一。
- 排序：读取 `ORDER BY time_created ASC, term ASC`；保存时更新 `time_updated`；重新添加已删词视为新行（新时间）。
- 读取/合并：
  - 管理快照 `effective`：`整理专名词表([...项目, ...全局])`（项目优先、去重、≤200）；
  - LLM 运行词表：`整理专名词表([...项目, ...全局, ...(请求glossary ?? [])], 环境变量)`（顺序项目→全局→请求→环境，去重、≤200；不自动导入 env 到 DB）；
  - 任何 DB/解析异常：项目/全局取空（仍沿用请求/环境）；不返回错误、不阻塞业务。
- 权限矩阵：见 contracts/glossary-http.md，复用 `过门`/`成员角色` 与 `isAdmin`。

### 4. 失败/安全/部署约束
- 词条原文不写入日志、错误 body、访问日志 URL、审计文本；`console.warn` 只记错误类型/操作/作用域/数量，不记 terms。
- 返回错误不包含用户输入词条原文；输入项非法只返回 `code` 与安全索引（如 `index` 可不带原文；计划在 contract 定义）。
- DB 事务失败回滚；无部分写入；并发保存以最后提交为准。
- 多实例 openhive 共享同一 PG：无缓存，保存即下一次请求生效；STT 不与 PG 交互；不修改 STT 启动层/WS 协议/默认热词（MVP）。
- 031 diarization 多节点部署约束不在本功能实现，仅在验收/部署文档提醒（既有 Phase 2/独立项）。

## Testing Strategy (TDD)

> 每个任务必须先写红用例→运行确认失败→最小实现→绿→变异验证；测试名含 FR 编号；覆盖守卫检查 FR-001..FR-024。

1. **`packages/auth`**：
   - 纯函数：规范化/校验/长度/非法字符/去重/上限、排序、错误不携带原文（FR-003/004）；
   - 迁移/PGlite：up/down、表约束/索引/唯一/`scope-project` 一致性、长度 CHECK、`created_by ON DELETE SET NULL`、事务替换/并发锁、条数上限事务守卫（FR-002/004/023）；
   - 更新 `migrate.real-pg.test.ts` 预期表清单；不绕过真驱动夹具（复用 `startProductionDb`/PGlite）。
2. **`packages/opencode` 路由/集成**：
   - 复用 `startProductionDb`+`migrate`+`signToken`+`HttpApiApp`：401/400/403/409/200 状态码；管理员全局读写；项目 owner 写/成员只读/非成员拒绝；平台管理员写项目 403；批量粘贴/去重/上限/原子回滚；GET 快照字段/计数/canManage；全局读取登录可见（FR-006/008/009/010/012/015/016）。
   - 校对/段落/整理：注入假模型捕获 prompt，断言合并顺序、去重、≤200、旧请求/env 兼容、保存后下一次请求生效、DB 故障 fail-open、无项目/空表行为不变（FR-017–022）；既有 `openhive-voice-proofread*`/`voice-structure*` 测试全绿。
   - 不触网/不调真实 LLM；测试 DB 用隔离 PGlite；不输出敏感词条到断言日志。
3. **`packages/app`**：
   - `glossary-api.test.ts`：路径字面量、同源 credentials、响应解析/失败态/超时、不写 localStorage/IndexedDB；
   - `voice-glossary-dialog.test.tsx`：加载/编辑/批量粘贴/保存/只读权限/错误保留输入/空表/计数/不回显词条错误；
   - `voice-panel.test.tsx`：入口按钮存在、点击开弹窗、无 projectId 提示、录音/校对状态不被打开弹窗破坏、既有语音测试回归；
   - `settings-v2` 测试：管理员 see tab/非管理员看不到、全局读写/错误/403 只读、Tabs 不回归。
4. **真实/人工验收（不由单测冒充）**：真栈登录管理员/项目 owner/成员/非成员验证权限；配置全局+项目词条后同一篇文章语音校对效果与无 `〔?原词〕` 过度标注（FR-020/SC-004）；保存后不重启立即生效；清除临时 `.env.local`/`%TEMP%/2pass-verify.yaml`；默认 `hotwords` 为空。真实模型质量、人工操作、目标机/多 STT 节点未跑项记入交付缺口表。
5. **变异验证（计划要求）**：至少权限判定（移除 owner 校验）、上限/原子写入（去掉事务或校验）、合并顺序（项目/全局颠倒）、保存即生效（加缓存/错误来源）、fail-open（DB 失败抛 500）、旧兼容（忽略 request/env）、scope 修正（项目词泄漏其他项目/全局写非管理员放行）、默认清理（重新写入验证文章词条）等，使对应 FR 用例变红，记录在 TDD 证据。

## Implementation Order（工作包，非 tasks.md）

1. **WP1 数据层**：`0054_voice_glossary` 迁移 + `packages/auth/src/voice-glossary.ts` + auth 测试/PGlite + real-pg 表清单同步（FR-002–004/023）。
2. **WP2 内核 API/resolver**：`/openhive/voice/glossary*` 路由、权限/校验/事务、统一 resolver（FR-006–016、019）。
3. **WP3 校对/结构接入**：`voice-proofread.ts`/`voice-structure.ts` 适配 DB 词表合并 + 旧兼容/fail-open + 路由 layer 注册（FR-017–022）。
4. **WP4 前端 API/弹窗/设置页**：`glossary-api.ts`、弹窗、语音面板按钮、settings-v2 管理员页、i18n（FR-008/009/010/012/015/016）。
5. **WP5 回归/验收/清理**：全量受影响测试/typecheck/lint、真栈验收、清理临时验证配置、文档/缺口记录（FR-023/024、SC-004/005）。

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| 无宪法违规 | 新增的 4 个源文件模块均对应缺失能力（词表数据/路由/API 客户端/弹窗与设置页），其余全部复用现有模块；仅对既有 fork 文件做最小增量接线；不触上游高频文件/不新增依赖 | 不新建会迫使重复实现连接池/迁移/权限/弹窗/提示词/合并逻辑，违反复用与单一出处；直接修改上游/核心文件会违反宪法 I/V |

## 待验证/缺口（如实记录）

- 真实案件文章效果与真实用户多轮人工验收需在真栈执行（TDD 单测只用假模型/夹具，不冒充）。
- 多 STT 节点/nginx 拓扑与按会话热词下发属于 Phase 2；本 MVP 不修改 STT/WS，只验证既有 STT 启动层测试与默认配置无文章词条。
- 真 PG 迁移测试按仓库约定默认 skip（PGlite 为本地门禁）；目标机真实 PG 迁移需在部署验收记录。
