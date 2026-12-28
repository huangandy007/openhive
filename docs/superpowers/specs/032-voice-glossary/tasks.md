---
description: "Task list for 语音专有名词表（全局默认 + 项目/案件）MVP（032）"
---

# Tasks: 语音专有名词表（全局默认 + 项目/案件）

**Input**: Design documents from `docs/superpowers/specs/032-voice-glossary/`

**Prerequisites**: `plan.md`（必读）、`spec.md`（澄清后，FR-001..FR-024 / TDD-001..TDD-010）、`research.md`、`data-model.md`、`contracts/glossary-http.md` + `contracts/glossary-ui.md`、`quickstart.md`

**Tests**: 本 feature **强制 TDD**（见 `spec.md` Test-First Contract）。每条实现任务 MUST：先写会红的用例（用例标题含对应 `FR-NNN`）→ 运行并确认失败原因是「功能缺失」→ 写最小实现到绿 → 做一次变异验证（拆掉关键改动，对应用例必须红并记录）；根目录 `bun test` 禁止，测试一律在受影响 package 内带 `timeout` 运行。前端 tsx 测试按 `packages/app/package.json` 的 `--conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts` 方式运行。

**Organization**: 按用户故事分组（US1 P1 / US2 P1 / US3 P1 / US4 P1）；Setup/Foundational/Polish 不带 story 标签。共 **17 个主题任务**（12–18 目标范围内；按“单一职责 + 可独立测试 + 明确入参/出参”拆分，极小相邻改动合并，避免碎片化）。**MVP 边界**：不包含 STT 按会话热词下发链路（Phase 2）；不自动导入 `OPENHIVE_VOICE_GLOSSARY`；不写审计事件；项目词表仅 owner 可写。

**TDD 证据**：每个任务完成时记录红用例名（含 FR）、红灯输出摘要、绿灯命令、变异拆除点与变红用例；最终汇总到同目录 `tdd-evidence.md` 与交付报告，未跑项如实写「未跑」。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 不同文件、无未完成依赖，可并行
- **[Story]**: 所属用户故事（US1–US4）；Setup/Foundational/Polish 不带 story 标签
- 每条任务含：精确文件路径、明确 **入参**/**出参**、先红测试点（含 `FR-NNN`）、验证命令

## 约定与测试命名

- auth 新测试：`packages/auth/src/voice-glossary.test.ts`（可拆分纯函数/DB describe）；真 PG 迁移在 `packages/auth/src/migrate.real-pg.test.ts` 预期表清单同步。
- 内核新测试：`packages/opencode/test/server/openhive-voice-glossary*.test.ts`；既有语音校对/结构测试扩展保持原文件与用例命名。
- 前端新测试：`packages/app/src/voice/glossary-api.test.ts`、`packages/app/src/center/views/richtext/voice-glossary-*.test.tsx`、`packages/app/src/components/settings-v2/glossary.test.tsx`；新 UI 槽位按 `contracts/glossary-ui.md`。
- **不新增 STT/Python 测试或实现**（Phase 2 范围）；只保持既有 `deploy/voice/stt/2pass` pytest 与 `assert-assets.ts` 回归通过。

## Phase 1: Foundational (Blocking Prerequisites)

**Purpose**: 建立词表数据层、规则、事务读写与共享 resolver/合并逻辑；**CRITICAL**：不完成本阶段，US1–US4 不得进入集成实现。

- [x] T001 新增语音专有名词表迁移与真 PG 清单同步：按 `data-model.md` §2 创建 `packages/auth/src/migrations/0054_voice_glossary.sql`（表/scope-project CHECK/长度 CHECK/全局与项目部分唯一索引/项目索引/注释；无 `CONCURRENTLY`；独立 `--> statement-breakpoint`）与 `0054_voice_glossary.down.sql`；更新 `packages/auth/src/migrate.real-pg.test.ts` 的 auth 表名精确清单加入 `voice_glossary`；在 `packages/auth/src/voice-glossary.test.ts` 先写迁移/约束红测（表存在、scope/project 一致性拒绝、长度 1/31 拒绝、全局唯一、项目内唯一、跨项目同词允许、up/down 后可重跑、无文章默认词条）再跑迁移至绿。**入参**：`data-model.md` §2 DDL 与迁移约定；**出参**：`0054_voice_glossary.sql`/`.down.sql`、更新后的 `migrate.real-pg.test.ts`、迁移/约束测试。**验证**：`cd packages/auth && timeout 300 bun test src/voice-glossary.test.ts src/migrate.test.ts`；`timeout 300 bun run typecheck`（真 PG 测试默认 skip，目标机另跑并记录）。

- [x] T002 [P] 实现词条规则/限额纯函数（唯一权威）：在 `packages/auth/src/voice-glossary.ts` 先写红测再实现 `VOICE_GLOSSARY_LIMITS`（global 100 / project 200 / effective 200 / termMin 2 / termMax 30）、`normalizeVoiceGlossaryTerms(raw)`（字符串数组校验、trim、去空、2–30 字符按 `Array.from`、拒绝空白/中英文逗号/顿号/换行、同层精确去重保留顺序、超限分别 409 错误码、错误对象不含词条原文只可含安全 index）、稳定排序辅助（`time_created, term`）；错误/结果类型按 `data-model.md` §3；同步在 `packages/auth/src/voice-glossary.test.ts` 覆盖合法/非法/边界 2/30/1/31/空数组/重复/禁用字符/非字符串/上限/错误不泄漏原文（`[FR-001][FR-003][FR-004]`）。**入参**：`readonly string[]` 原始词条/scope 上限；**出参**：规范化结果 `{ok:true,terms}` 或 `{ok:false,code,index?}`、limits 常量、纯函数；**验证**：`cd packages/auth && timeout 180 bun test src/voice-glossary.test.ts`。

- [x] T003 实现 auth 词表 PG 读写与原子整表替换 SQL：在 `packages/auth/src/voice-glossary.ts` 增加 `voiceGlossary` Drizzle `authSchema.table` 模型、`listGlobalVoiceGlossary(db)`、`listVoiceGlossary(db, projectId)`（`ORDER BY time_created ASC, term ASC`）、`replaceVoiceGlossaryTerms(tx, {scope, projectId?, terms, userId, now})`（事务句柄内操作：按 `scope`/`projectId` 的 `pg_advisory_xact_lock` 串行化、差异删/插/更新、新行 `id=crypto.randomUUID()`/`created_by`/`time_created=time_updated=now`、保留行仅更新 `time_updated`、`created_by` 不改）；在 `packages/auth/src/voice-glossary.test.ts` 先写红测再跑 PGlite 真驱动（复用 `@opencode-ai/auth/test-support` 的 `startProductionDb()`/`migrate()`，含注入固定 `now`）：空/多条读取排序、替换原子性（非法/DB 错误回滚无半截）、删除+新增、保留已有行 `created_by/time_created`、上限 100/200 拒绝、`created_by` 用户删除后置空、仅行内元数据不写审计事件/无词条日志（`[FR-002][FR-004][FR-007][FR-011][FR-023]`）。**入参**：PG 句柄、scope/projectId、规范化 terms、userId、now；**出参**：词条数组/替换结果与数据库行；**验证**：`cd packages/auth && timeout 300 bun test src/voice-glossary.test.ts && timeout 300 bun run typecheck`。

- [x] T004 实现内核共享词表 resolver（目录→项目→成员→DB、fail-open）：新增 `packages/opencode/src/server/openhive/voice-glossary-store.ts`，先写红测（`packages/opencode/test/server/openhive-voice-glossary-store.test.ts` 或并入 `openhive-voice-glossary.test.ts`）再实现：从 `request.headers["x-opencode-directory"]` 解码的共享 `目录(request)` helper；`解析项目词表(directory,userId)` 复用 `InstanceStore.provide({directory})` + `InstanceRef.project.id` 与 `project-actor.ts` 的 `成员角色`（PG+Database）校验成员，再调用 T003 `listVoiceGlossary`/`listGlobalVoiceGlossary`；`建词表读取依赖` 供路由/校对/结构注入；DB/实例/非成员失败按空项目/全局（fail-open，不日志词条原文）；不 import `voice-proofread.ts`（无循环依赖）。测试用注入假 store/pg/database、成员/非成员、DB 抛错场景（`[FR-006][FR-019][FR-021]`）。**入参**：request/directory、userId、InstanceStore/OpenhivePg/Database 依赖；**出参**：`{project:string[], global:string[]}` 读取器与 `目录(request)` helper、测试；**验证**：先运行红测；实现后 `cd packages/opencode && timeout 240 bun test test/server/openhive-voice-glossary-store.test.ts && timeout 300 bun run typecheck`。

- [x] T005 实现共享词表合并/快照规则（复用 `整理专名词表`）：在 `voice-glossary-store.ts`（或同模块导出纯函数，不复制现有合并逻辑）增加：`合并运行词表({project,global,request,env})` 通过 `整理专名词表([...project, ...global, ...(request??[])], env)` 得到“项目→全局→请求→环境”去重 ≤200；`合并快照词表({project,global})` 通过 `整理专名词表([...project, ...global])` 得到 ≤200（项目优先、不含 env/request）；先写红测覆盖顺序/去重/项目优先/200 截断/空表/旧请求 env 兼容、以及不复制第二套规范化（`[FR-005][FR-014][FR-017][FR-018][FR-021]`）。**入参**：project/global/request 词条数组与环境变量字符串；**出参**：合并后的词条数组与快照 effective；**验证**：`cd packages/opencode && timeout 240 bun test test/server/openhive-voice-glossary-store.test.ts && timeout 300 bun run typecheck`。

**Checkpoint**: 迁移/规则/PG 读写/resolver/合并基础就绪，US1–US4 可开始。

---

## Phase 2: User Story 1 - 项目/案件专有名词表维护 (Priority: P1)

**Goal**: 项目属主在文档语音面板打开专有名词弹窗，维护本项目词表（≤200、批量粘贴、去重、非法/超限原子拒绝）；全局词只读继承；成员只读、非成员拒绝；保存后下一次校对/整理立即生效。

**Independent Test**: 假 `GlossaryApi` + PGlite/HTTP 路由夹具分别验证后端 401/400/403/409/200 与前端弹窗/权限/保存；既有语音面板测试回归。

- [x] T006 [US1] 内核项目词表读取快照接口（`GET /openhive/voice/glossary`）：在新增 `packages/opencode/src/server/openhive/voice-glossary.ts` 实现路由并注册到 `packages/opencode/src/server/routes/instance/httpapi/server.ts`（`OpenhiveVoiceGlossary.routes.pipe(Layer.provide(OpenhivePg.layer))`；`OpenhivePg`/`Database` 构造期捕获）；先写红测 `packages/opencode/test/server/openhive-voice-glossary-route.test.ts` 复用了现有 PGlite/`startProductionDb`/`migrate`/`signToken`/`HttpApiApp` 夹具，再实现：无凭证 401、projectId 缺失/非法 400、非成员 403、成员/owner 200；复用 `case-ui-routes.ts` 的 `过门`（不重写角色/老项目判断）与 `成员角色` 确认 `canManageProject = owner`、`canManageGlobal = user.isAdmin`；响应严格按 `contracts/glossary-http.md` `GlossarySnapshot`（project/global/effective 用 T005 快照、limits/counts）；`projectId` 从 query 显式传入（前端用 `currentProject()?.id`）；不返回词条日志。测试覆盖成员/owner/非成员/无项目/空表/项目隔离（FR-006/012/013/015/016）。**入参**：`GET /openhive/voice/glossary?projectId=...` + 登录 Cookie；**出参**：`GlossarySnapshot`/错误 JSON 与路由注册；**验证**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts && timeout 300 bun run typecheck`。

- [x] T007 [US1] 内核项目词表保存接口（`PUT /openhive/voice/glossary/project`）：在 `packages/opencode/src/server/openhive/voice-glossary.ts` 先写红测（扩展 `openhive-voice-glossary-route.test.ts`）再实现：无凭证 401 → JSON 体/字段校验 400 → `过门(...,{已知身份,要属主:true,属主拒绝文案:"只有项目属主能维护专有名词表"})`（成员/平台管理员非 owner 403）→ T002 normalize（非法 400 `invalid_term` 不回显词条、超 200 409 `too_many_terms`）→ 复用 `case-store.ts` 的 `inTransaction` 调 T003 原子替换（最后提交为准，失败回滚）→ 返回最新 `GlossarySnapshot`；先写红测覆盖 owner 保存/批量去重/非法/超限/非 owner/非成员/并发最后提交/空词表/项目隔离（FR-004/006/007/010/011/012/016；错误不回显词条原文、日志只记元数据）。**入参**：`PUT` JSON `{projectId, terms}` + 登录 Cookie；**出参**：最新 `GlossarySnapshot` 或错误 `{error,code}`；**验证**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts && timeout 300 bun run typecheck`。

- [x] T008 [P] [US1] 前端词表 API 客户端：新增 `packages/app/src/voice/glossary-api.ts` 与 `packages/app/src/voice/glossary-api.test.ts`，复用 `proofread-api.ts` 的 `ProofreadFetch` 类型/注入方式与同源 `credentials:"same-origin"`、超时与不抛异常失败语义（路径字面量独立，不 import 内核）：实现 `project(projectId)`、`saveProject(projectId, terms)`、`global()`、`saveGlobal(terms)` 与严格响应形状解析/错误 `{status,error,code}`；先写红测覆盖 4 条路径/方法/JSON body/同源凭据/超时/非 2xx/JSON 坏/形状不符/不写 localStorage/IndexedDB（FR-015/016）；**不得**先把 `glossary` 塞入 WS/URL 或 STT（MVP 无 STT 项）。**入参**：projectId/terms/注入 fetch；**出参**：上述 `GlossaryApi` 方法返回 `{kind:"ok",value}` 或 `{kind:"failed",status?,error?,code?}`；**验证**：先红后绿 `cd packages/app && timeout 240 bun test --conditions=solid --preload ./happydom.ts src/voice/glossary-api.test.ts`。

- [x] T009 [US1] 前端专有名词弹窗 `VoiceGlossaryDialog`（含 i18n）：新增 `packages/app/src/center/views/richtext/voice-glossary-dialog.tsx` 与 `voice-glossary-dialog.test.tsx`，复用 `useDialog`/`@opencode-ai/ui/v2/dialog-v2`（`DialogV2/DialogHeader/DialogBody/DialogFooter/DialogTitle`）与现有按钮/toast 风格、注入 `GlossaryApi`/`projectId`：先写红测（假 API 驱动）再实现加载/编辑项目词条文本域（换行/逗号/顿号批量切分提交 terms，前端不复制长度/上限规则）/全局只读列表/计数与上限/`canManageProject` 只读态/保存成功关闭弹窗并 toast/保存失败保留输入+错误槽/加载失败/无 projectId 定位失败提示/不写本地存储；补齐 `packages/app/src/i18n/en.ts`+`zh.ts` `voice.glossary.*` 键；槽位严格按 `contracts/glossary-ui.md`（`voice-glossary-dialog/project-terms/global-terms/counts/save/error/loading`）；测试覆盖（FR-009/010/011/013/016）。**入参**：`api: GlossaryApi`、`projectId?: string`；**出参**：受控弹窗组件与 i18n 文案；**验证**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-glossary-dialog.test.tsx`。

- [x] T010 [US1] 语音面板专有名词入口接线：修改 `packages/app/src/center/views/richtext/voice-panel.tsx`（展开态操作栏末尾新增 `data-slot="document-voice-glossary-open"` 按钮，复用 `动作钮类`/`onMouseDown preventDefault`；通过 `useDialog().show(() => <VoiceGlossaryDialog .../>)` 打开；`DocumentVoiceProps` 新增可选 `glossaryApi?` 与 `projectId?`/`currentProjectId?` 默认读取既有 `currentProject()?.id`；不改变录音/校对/草稿状态）与 `packages/app/src/center/views/richtext-view.tsx`（可选注入透传；保持旧 `glossary` prop 兼容但生产不作为词表来源、不删除旧 props）；先写/改红测 `voice-panel.test.tsx` 与 `voice-richtext.test.tsx` 验证按钮出现/点击打开弹窗/无 projectId 提示/弹窗不影响语音状态/既有 030/031 面板行为不回归（FR-009/012/024）；**入参**：`DocumentVoice` 现有 props + 可选 `glossaryApi`/`projectId`；**出参**：入口按钮、弹窗挂载与兼容 props 接线；**验证**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx src/center/views/richtext/voice-richtext.test.tsx`。

**Checkpoint**: US1 可独立验证：项目词表 API/权限/弹窗/语音面板入口可用，项目隔离与保存原子性通过；全局表/自动生效待后续故事。

---

## Phase 3: User Story 2 - 全局默认表维护与跨项目继承 (Priority: P1)

**Goal**: 管理员在现有设置/管理入口维护全局默认表（≤100），所有项目自动继承；非管理员只读/403；项目与全局合并去重项目优先。

**Independent Test**: 后端全局 GET/PUT 路由 + 前端 `SettingsGlossaryV2` 组件测试，两个项目夹具验证全局继承/合并/隔离。

- [x] T011 [US2] 内核全局词表接口（`GET/PUT /openhive/voice/glossary/global`）：在 `packages/opencode/src/server/openhive/voice-glossary.ts` 先写红测（扩展 `openhive-voice-glossary-route.test.ts`）再实现：GET 登录可读返回 `GlobalGlossarySnapshot`；PUT 身份 → body 校验 → `user.isAdmin !== true` 403 → T002 normalize（≤100 超限 409、非法 400）→ `inTransaction` + T003 原子替换 → 返回最新 global snapshot；测试 401/403/400/409/200、非管理员写拒绝、管理员保存/批量/删除、全局 ≤100 与空表、项目继承与项目/全局同名合并且项目优先、非成员项目读取权限仍保持（FR-006/008/014/015/016）；不得自动导入 env/请求词表（FR-021）。**入参**：`GET /global`、`PUT /global` JSON `{terms}` + 登录 Cookie；**出参**：`GlobalGlossarySnapshot`/错误响应与路由；**验证**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts && timeout 300 bun run typecheck`。

- [x] T012 [US2] 管理员“专有名词表”设置页：新增 `packages/app/src/components/settings-v2/glossary.tsx`（`SettingsGlossaryV2`）与 `glossary.test.tsx`，复用现有 `settings-v2` 样式/加载/保存模式与 T008 `GlossaryApi`：先写红测再实现加载 global/编辑/保存/计数上限/失败保留输入/403 只读/空表；在 `packages/app/src/components/settings-v2/dialog-settings-v2.tsx` 增加 `TabsV2` 页签（仅 `useAuthSession()?.identity?.isAdmin === true` 可见；复用现有 `TabsV2.Trigger/Content` 与 `Icon`）；补齐 `settings.glossary.*` en/zh i18n；不新建系统管理页/不改旧 `dialog-settings.tsx`；测试覆盖管理员可见/非管理员不显示页签、管理员读写、403 只读（FR-006/008）；**入参**：注入 `GlossaryApi`、`useAuthSession` 身份；**出参**：设置页组件 + 设置页签；**验证**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/components/settings-v2/glossary.test.tsx`（并回归设置相关既有测试）。

**Checkpoint**: US2 可独立验证：管理员全局表读写、上限/权限、项目继承与合并规则通过；US1/US2 前端入口互不破坏。

---

## Phase 4: User Story 3 - 校对 / 段落排版 / 整理自动使用合并词表 (Priority: P1)

**Goal**: `/proofread`、`/paragraph`、`/record` 自动读取项目→全局→旧请求→环境合并词表（≤200），保存后下一次请求立即生效；DB/解析失败 fail-open；旧 glossary/env 兼容；不要求前端传词表。

**Independent Test**: 假模型调用捕获 prompt，预置全局/项目词表测试合并顺序/即时生效/DB 故障 fail-open/旧请求兼容；既有 proofread/structure 测试全绿。

- [x] T013 [US3] 校对接口接入数据库词表（含顺序/即时生效/fail-open/旧兼容）：在 `packages/opencode/src/server/openhive/voice-proofread.ts` 以最小增量接入 T004 resolver/T005 合并：路由构造期捕获词表读取依赖（`OpenhivePg.layer` 通过 `server.ts` 提供）；`handle` 读取 `目录(request)` 对应用户/项目词表，按 `合并运行词表({project,global,request:请求词表,env:process.env[...]})` 得到词表并传入既有 `proofread`（不复制 `建校对提示`/`系统提示`）；保留旧 `建路由` 测试注入接口与无 DB/无实例时的 fail-open/空词表行为；先写/扩展红测 `packages/opencode/test/server/openhive-voice-proofread*.test.ts`：假模型捕获 prompt 验证项目→全局→请求→环境顺序/去重/≤200、保存词条后下一次请求生效、DB 抛错返回 200 原文 fallback、旧请求/env 兼容、无词表行为不变、非成员项目词不泄露；同时 `server.ts` 给 `OpenhiveVoiceProofread.routes` 提供 `OpenhivePg.layer`（同一模块层对象记忆化）；测试覆盖（FR-006/017/018/019/020/021）。**入参**：既有 proofread 请求 + `目录(request)`/用户/项目词表解析依赖；**出参**：合并后词表传入既有校对、路由层注入更新；**验证**：先红后绿 `cd packages/opencode && timeout 300 bun test test/server/openhive-voice-proofread.test.ts test/server/openhive-voice-proofread-prompt.test.ts test/server/openhive-voice-proofread-route.test.ts test/server/openhive-voice-proofread-context.test.ts && timeout 300 bun run typecheck`。

- [x] T014 [US3] 段落排版与审讯整理复用同一词表来源：在 `packages/opencode/src/server/openhive/voice-structure.ts` 接入与 T013 相同的 resolver/合并（复用导出函数，不复制合并/提示词），保留 `/paragraph`/`/record` 旧请求 `glossary` 与环境变量兼容、空表/无实例失败 fail-open；`server.ts` 给 `OpenhiveVoiceStructure.routes` 提供 `OpenhivePg.layer`；先写/扩展红测 `openhive-voice-structure*.test.ts`：假模型捕获 paragraph/record prompt 验证项目/全局词条生效、顺序项目优先、保存后下一次生效、DB 失败保持原文/空失败结构、旧请求/env 不回归（FR-017/019/021/022）。**入参**：既有 paragraph/record 请求 + resolver 依赖；**出参**：两接口使用同一合并词表、路由层注入更新；**验证**：先红后绿 `cd packages/opencode && timeout 300 bun test test/server/openhive-voice-structure.test.ts test/server/openhive-voice-structure-prompt.test.ts test/server/openhive-voice-structure-route.test.ts && timeout 300 bun run typecheck`。

**Checkpoint**: US3 可独立验证：保存词表后校对/段落/整理 prompt/行为即时使用合并词表；旧调用与 fail-open 不回归。

---

## Phase 5: User Story 4 - 降级、旧兼容、默认值与验收清理 (Priority: P1)

**Goal**: 空表/DB 异常/旧调用/无项目路径稳定降级；交付默认配置不含验证文章词条；临时验证配置清理；既有 025/030/031/STT 回归与 TDD 证据完整。

**Independent Test**: 故障注入与旧调用测试、默认配置/范围守卫静态测试、受影响门禁、真栈/人工验收记录。

- [x] T015 [US4] 降级/空表/旧兼容/越权回归与默认清理：补齐并运行跨层红→绿用例（可在既有 `openhive-voice-glossary.test.ts`/`route.test.ts`/`proofread*.test.ts`/前端测试中补充）：空全局/空项目/无项目目录/DB 故障/未登录/非成员/平台管理员写项目/成员写项目；确认旧 `OPENHIVE_VOICE_GLOSSARY`/请求 `glossary` 只兼容不写库，管理界面不显示 env 词条（FR-007/019/021/024；权限/日志隐私探针）；**清理验证环境**：移除 `packages/opencode/.env.local` 中临时 `OPENHIVE_VOICE_GLOSSARY` 行（保留其它本地配置）、删除 `%TEMP%/2pass-verify.yaml`、将 8002 切回仓库配置并确认 `hotwords: []`/`hotword_count=0`（不改 `D:\openhive-stack-state` 持久态）；新增静态/守卫测试断言默认 `deploy/voice/stt/2pass/configs/2pass.yaml` `hotwords: []`、仓库不含验证文章词条作为默认值与临时配置引用（FR-023/024）；**入参**：已实现词表功能、当前验证配置；**出参**：降级/回归用例全绿、清理后的默认配置与测试；**验证**：受影响包测试 + `cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q` + `timeout 120 bun deploy/voice/assert-assets.ts`。

- [x] T016 [US4] FR 覆盖守卫与受影响门禁回归：新增/维护 FR-001..FR-024 覆盖守卫测试（检查本 feature 测试名含各 `FR-NNN`，缺失即红；放在 `packages/opencode/test/server/voice032-fr-coverage.test.ts` 或等价位置并说明路径），运行受影响 package 测试/typecheck/oxlint（串行；仓库根执行 oxlint；不运行根 `bun test`）：`packages/auth`、`packages/opencode`（词表/校对/结构全部测试）、`packages/app`（新增+既有 voice/settings 组件测试）；确认既有 025/030/031 语音、校对、结构测试全绿；记录未跑的真 PG skip/目标机项（FR-024/SC-006；TDD-001/004）。**入参**：T001–T015 实现与测试；**出参**：覆盖守卫测试、门禁命令输出、回归结论与缺口记录；**验证**：按 `quickstart.md §2` 逐条实际执行并保存输出；不得谎称未跑项已覆盖。

- [x] T017 [US4] 真栈/人工验收与交付证据：在具备环境时按 `quickstart.md §3` 执行并如实记录：管理员全局页与非管理员 403、项目 owner 弹窗编辑/成员只读/非成员 403、批量/非法/超限原子拒绝、保存后不重启下一次校对/录音生效、空/清空词表回退、真栈同一篇文章配置项目词表后的专名与 `〔?原词〕` 表现；记录实际命令/截图/结果，清理临时验证配置（`.env.local`/`%TEMP%/2pass-verify.yaml`/8002 仓库配置）并确认默认配置无文章词条；汇总 TDD 红/绿/变异记录到同目录 `tdd-evidence.md`（未跑真实模型质量/多 STT 节点/目标机项写缺口表；STT 按会话热词属 Phase 2，不冒充本 MVP 覆盖）（SC-004/005/007/009、TDD-009）。**入参**：T001–T016 交付物、真栈/模型环境；**出参**：验收记录、清理确认、TDD 证据与缺口表；**验证**：按 `quickstart.md §3` 人工逐项执行并记录实际结果（未具备条件项写「未跑」）。

**Checkpoint**: MVP 全部交付物可验收；临时验证痕迹清理完毕；TDD 证据/缺口表齐全。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Foundational（T001–T005）**：T001 可独立开始；T002 可与 T001 并行（[P]）；T003 依赖 T001/T002；T004 依赖 T003（以及既有 InstanceStore/项目权限实现）；T005 依赖 T002/既有 `整理专名词表`（可与 T003 并行，但放同一 store 模块串行避免冲突）。**全部完成后**才进入 US1–US4。
- **US1（T006–T010）**：T006 依赖 T001–T005；T007 依赖 T006/T003/T002；T008 依赖契约/T002（可与 T006/T007 并行，新文件 [P]）；T009 依赖 T008；T010 依赖 T009 + 现有 voice-panel/richtext。
- **US2（T011–T012）**：T011 依赖 T001–T005/T006 的路由与鉴权模式（可与 T007/T008 部分并行但同文件路由需按顺序）；T012 依赖 T008/T011。
- **US3（T013–T014）**：均依赖 T004/T005；T013 依赖 T001–T005 与既有 proofread；T014 依赖 T013 的共享函数/模式（可复用 T013 导出的合并/then 接入 structure，避免重复）。
- **US4（T015–T017）**：依赖 T001–T014 全部完成；T016 依赖 T015；T017 依赖 T016。

### Parallel Opportunities

- T001/T002 可并行（不同文件；T002 不依赖迁移）。
- T004 完成后 T005 与 T006 的路由部分可相邻串行；T007/T008/T011 可在不同文件并行（注意同一 `voice-glossary.ts` 路由文件的 T006/T007/T011 需按顺序合并，不并发写同文件）。
- 前端 T008 可与后端路由 T006/T007 并行（文件分离）；T009 后 T010 与 T012 可并行（不同组件/文件）。
- T013/T014 后端语音适配文件不同，可并行，但 T014 需复用 T013 抽出的共享 helper，建议 T013 先落共享函数后 T014 接入。
- T015–T017 必须串行（清理/门禁/验收依赖实现完成）。

## Implementation Strategy

### MVP First（按优先级）

1. 完成 Phase 1 Foundational（迁移/规则/数据访问/resolver/合并）。
2. 完成 US1（项目词表 API/前端弹窗/入口）→ 独立验证权限/保存/隔离。
3. 完成 US2（全局表 API/管理员设置页）→ 验证继承/管理员权限。
4. 完成 US3（proofread/paragraph/record 自动生效）→ 验证立即生效/旧兼容/fail-open。
5. 完成 US4（降级清理/门禁/真栈验收/TDD 证据）。

### Incremental Delivery

- 每完成一个任务：先红测试证据→实现→绿→变异验证→受影响测试；不把未要求的功能（STT 热词链路、自动候选/纠错对/个人词表/统计、自动迁移 env、审计事件）带入实现。
- 每个 Story 结束做一次独立测试并在交付说明记录；全部完成后按 `quickstart.md` 清理临时配置并做真栈验收。

## Notes

- [P] = 不同文件、无未完成依赖，可并行；涉及同一文件的任务（如 `voice-glossary.ts` 的 T006/T007/T011）必须串行。
- 所有任务遵守 `spec.md` TDD 契约：用例标题含 `FR-NNN`；`FR-001..FR-024` 覆盖守卫；红→绿→变异；缺陷先补红回归。
- 不修改上游高频文件/不新增依赖/不改 STT 启动层与 WS 协议；不打印或记录词条原文到日志/错误/验收输出。
- 未具备条件的真 PG/真实模型/多节点/目标机验收项在交付报告写「未跑」；不拿单测冒充。
