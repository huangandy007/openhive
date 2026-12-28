# Phase 0 Research：032-voice-glossary

**Date**: 2026-12-28 | **Feature**: `032-voice-glossary` | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

本文件记录技术方案已核对的代码事实与决策（Decision / Rationale / Alternatives considered），供实现计划与审查追溯。所有结论均有本仓库现有源码或本次验证实测依据；未验项标记为待真栈/目标机验收。

## 1. 存储与迁移

### Decision D-01：词表存储用现有业务 PostgreSQL `auth` schema 新表 `auth.voice_glossary`

- **Rationale**：
  - 词条是项目级/平台级共享业务状态，需跨用户、跨成员、跨设备共享；项目共享态在仓库中统一落 PG `auth` schema（`auth.project_member`、`auth.project_meta`、`auth.project_asset_enablement`，见 `packages/auth/src/migrations/0005_project_member.sql`、`0021_project_asset_enablement.sql`）。
  - 复用现有迁移运行器（`@opencode-ai/auth/migrate`）与连接池（`packages/opencode/src/server/openhive/pg.ts` 的 `OpenhivePg.Service`）；无需新库/新驱动/新连接池。
  - 不使用项目文档/文件：跨项目与跨设备不便、无事务/权限、易覆盖；不使用 localStorage/IndexedDB：非事实来源且跨设备不可见。
- **Alternatives considered**：
  - 项目目录内 JSON/YAML 配置文件：被现有项目 git 同步覆盖、并发冲突、权限/一致性差；否。
  - localStorage/每用户 SQLite：无法共享（物理隔离体系里属于个人态，词表是项目共享态）；否。
  - 新独立词表数据库/Redis：增加部署与运维面，且查询低频无需缓存层；否（MVP）。

### Decision D-02：迁移编号 `0054_voice_glossary.sql` 与 down；事务内无 `CONCURRENTLY`

- **Rationale**：`packages/auth/src/migrations/README.md` 明确整轮迁移包在事务中，禁止 `CREATE INDEX CONCURRENTLY`；最新迁移是 `0053_asset_site_skill`；`migrate.real-pg.test.ts` 对 `auth` 表清单有精确断言，需同步加入 `voice_glossary`。
- **Alternatives considered**：改既有迁移文件（禁止：README §5 已提交迁移冻结）；使用 ORM 生成迁移（项目约定手写 SQL 迁移，与 0019/0021/0053 风格一致）；否。

### Decision D-03：词条规则唯一权威在 `packages/auth/src/voice-glossary.ts`（纯函数）与数据库约束双守

- **Rationale**：
  - 现有模式如 `auth/browser-automation.ts` 把跨前后端/多调用方的规范化放在 auth 包共享；词条长度/禁用字符/去重/上限/排序规则集中实现，路由/测试都调用同一份，避免 `#002-06`（同一前提两处写）。
  - DB 约束只放稳定事实：`scope` 闭集、`scope/project_id` 一致性、`char_length(term) BETWEEN 2 AND 30`、唯一部分索引；条数上限（100/200）按产品参数在服务层事务中校验（同 `0021_project_asset_enablement` 的 `ENABLEMENT_LIMIT` 做法：上限是产品参数，不写死 CHECK）。
  - 原生 SQL 走 `rowsOf`、时间走 `nowSeconds`（Unix 秒），与 auth 既有表一致；`id` 由后端 `crypto.randomUUID()` 生成。
- **Alternatives considered**：把所有验证放前端（不可信、后端口径缺失）；DB 写死全部字符规则/条数 trigger（迁移复杂且产品上限应可调）；只在路由内写规则（auth 数据层测试无法直接复用且易漂）；否。

### Decision D-04：原子整表替换复用 `inTransaction`

- **Rationale**：`packages/opencode/src/server/openhive/case-store.ts` 的 `inTransaction` 已在多模块复用（连接驱动提供 transaction，失败响亮失败），并统一设置 statement_timeout；整表替换需“校验+上限+删旧+插新”原子性，复用该 helper 不另造事务包装。事务内用 `pg_advisory_xact_lock` 按 scope/project 串行化并发保存，保证上限判定与替换原子；并发以最后提交为准。
- **Alternatives considered**：多条自动提交语句（失败留半截，违反 FR-004/011）；乐观版本号（MVP 明确不做，最后提交为准）；否。

## 2. 权限与身份

### Decision D-05：权限判定复用既有单一来源

- **Rationale**：
  - 项目成员/属主判定：`project-actor.ts` 的 `成员角色`（含老项目 `project_ext` fallback 与“PG 认识的项目一字不放宽”）与 `case-ui-routes.ts` 的 `过门`（401/403/400 与 `要属主` 附加校验）已经是多个项目级出口的共同门（`case-ingest-routes` 等复用）；词表路由直接复用，不重新写 `rolesOf` JOIN 或老项目判定。
  - 系统管理员：`User.Info.isAdmin`（`packages/core/src/user.ts`），与 `case-trusted-skill.ts`、治理路由同口径；不在 SQL 里另 join 用户表。
  - 前端入口可见性复用 `useAuthSession()?.identity?.isAdmin`（`packages/app/src/auth/session-context.ts`，`richtext-view.tsx` 已用）；按钮置灰/隐藏不替代后端 401/403。
- **Alternatives considered**：新增“项目管理员”角色（澄清已否决：现有 `project_member` 仅 owner/member，扩大 MVP 权限模型）；让平台管理员可写项目词表（澄清否决：仅属主写、平台管理员仅全局表）；否。

### Decision D-06：项目管理接口显式 `projectId`；自动词表读取按当前目录上下文

- **Rationale**：
  - 管理接口是项目设置类操作，复用现有项目路由模式（`case-ui-routes`/`case-ingest-routes` 的 query/body `projectId` + `过门`）；前端从现有 `currentProject()?.id`（`packages/app/src/project/current-project.ts` 唯一项目信号）拿 `projectId`，不新增项目上下文/store。
  - 校对/段落/整理是既有目录作用域语音请求，没有显式 `projectId`；且 `AnchorWorkspace`/`ProjectLocation` 中间件已把 `x-opencode-directory` 改写为目标项目目录。沿用 `voice-proofread.ts`/`voice-structure.ts` 现有 `目录(request)` + `InstanceStore.provide({directory}, ...)` + `InstanceRef` 取 `project.id`；再用 `成员角色` 确认成员后读取项目词表；全局词表对所有登录用户可读；DB/解析异常 fail-open 为空词表。
  - 共享 resolver 统一放在新 `voice-glossary.ts`（导出 `目录`/读取函数）供两处复用，避免在三个文件中各写一份 header 解码/项目解析。
- **Alternatives considered**：给 proofread/paragraph/record 增加 `projectId` 必填参数（改变既有 API/前端入参，违反旧兼容与“后端自动读取”）；从目录路径字符串硬拆 projectId（与 `ProjectLocation` 重写规则耦合、脆弱）；让前端传 DB 词表（spec 明确不要求前端传词表/有绕过风险）；否。

## 3. 词表合并与校对生效

### Decision D-07：复用现有 `整理专名词表` 与其 200 上限，不重写提示词/合并器

- **Rationale**：
  - `voice-proofread.ts` 已导出 `整理专名词表(请求词表?, 环境词表?)`：trim、去空、去重、最多 200 项；`建校对提示`/`系统提示`/`paragraph`/`record` 共用同一词表概念与既有 prompt 护栏（2026-12-28 已按验证更新）。
  - DB 词表只需在调用前拼成同一数组：运行期顺序 `[...项目词, ...全局词, ...(请求 glossary 原数组)]` 作为 `请求词表`，环境变量仍作第二参传入，完全复用既有去重/上限/提示注入逻辑；管理快照 `effective` 用 `整理专名词表([...项目, ...全局])`。
  - `voice-structure.ts` 已 import `整理专名词表`/`MAX_INPUT_CHARS` 等自 `voice-proofread.ts`；继续复用，不创建第二套合并/提示逻辑。
- **Alternatives considered**：在新模块重写合并/limit/prompt 拼装（重复实现，测试双份）；改提示词（已在前置验证中更新，无需本次再改）；自动把 env 导入数据库（澄清否决：不自动迁移，避免临时验证词进入全局表）；否。

### Decision D-08：DB/词表读取失败 fail-open

- **Rationale**：与现有语音校对/结构 fail-open 原则一致（`voice-proofread.ts`/`voice-structure.ts` 模型调用失败保留原文）；词表是增强不是关卡；`Effect.catchCause` 捕获 DB/实例解析失败返回空 `{project:[],global:[]}`，继续用旧请求/环境词表；不在日志/错误中输出词条原文。
- **Alternatives considered**：返回 500（打断口述/校对，违反 FR-019）；重试/缓存（增加延迟与一致性问题，DB 查询很轻且需保存即生效）；否。

## 4. 前端入口与组件复用

### Decision D-09：弹窗复用 `useDialog` + `DialogV2`，语音面板只加按钮

- **Rationale**：`center/big-file-dialog.tsx`、`project/file-create-dialog.tsx`、`project/file-delete-dialog.tsx` 已用 `useDialog()` + `@opencode-ai/ui/v2/dialog-v2`（`DialogV2/DialogHeader/DialogBody/DialogFooter/DialogTitle`）；新 `VoiceGlossaryDialog` 同模式。语音面板操作栏已有 `动作钮类` 与 `onMouseDown preventDefault` 约定；新增“专有名词”按钮不改变现有录音/校对流程。
- **Alternatives considered**：新建独立路由页面/设置页（MVP 澄清明确不做）；自己写 modal/portal（重复轮子）；在右侧/其他栏加入口（spec 限定文档语音面板）；否。

### Decision D-10：管理员全局页复用 `settings-v2` Tabs，不修改旧设置对话框

- **Rationale**：`packages/app/src/components/settings-dialog.tsx` 动态 import `@/components/settings-v2`，当前活跃入口为 `settings-v2/dialog-settings-v2.tsx`（TabsV2 + 既有 `settings-v2-*` 样式）；增加一个 `TabsV2` 页签 + `SettingsGlossaryV2` 组件即可；`useAuthSession` 判定管理员控制页签可见。旧 `dialog-settings.tsx` 无生产调用，保持不动以减少改动面。
- **Alternatives considered**：新建治理后台独立页面（澄清否决：MVP 入口仅语音面板弹窗 + 既有设置/管理入口全局页）；修改旧 v1 设置对话框（非当前入口、增加重复维护）；否。

### Decision D-11：前端 API 客户端复用 `proofread-api.ts` 模式，不新增 SDK 端点

- **Rationale**：`packages/app/src/voice/proofread-api.ts` 的 `ProofreadFetch` 注入形状、同源 `credentials:"same-origin"`、超时与 fail 返回已在本项目验证；新 `glossary-api.ts` 复用该形状，路径字面量与后端独立（`#003-05` 风格），不做 SDK codegen（fork 裸 `HttpRouter` 路由不在上游 api schema，已有 `openhive-members.ts` 同先例）。
- **Alternatives considered**：扩展 `@opencode-ai/sdk` 生成 endpoint（改动大且非上游协议）；直连 PG/后端内部模块（前端分层禁止，违反宪法依赖方向）；localStorage 缓存（明确禁止/非事实来源）；否。

## 5. 测试夹具与验证

### Decision D-12：复用现有测试夹具，不新建起库/认证器

- **Rationale**：
  - auth 数据层测试用 `@opencode-ai/auth/test-support` 的 `startProductionDb()`（PGlite 经 TCP）+ `migrate()`；`migrate.real-pg.test.ts` 对真 PG 表清单精确断言，需加入 `voice_glossary`；`project-member.test.ts` / `migrate.test.ts` 同模式。
  - 内核路由测试用 `openhive-voice-proofread-route.test.ts` / `openhive-categories.test.ts` 同套 `beforeAll`（`startProductionDb`、`migrate`、插入 `auth.user`、`signToken`、`UserIdentity.COOKIE_NAME`、`HttpApiApp.routes` + `ConfigProvider` + `testEffect`）与 `PG_POOL_MAX=1` 注意事项（PGlite 连接级预编译缓存避免 42P05）。词表路由需要 fixture 项目/成员，用生产出口或表夹具；遵守 `#006-35`（尽量走生产出口）与测试隔离。
  - 前端组件测试沿用 `voice-panel.test.tsx`/settings-v2 测试与 `mockOpenCodeServer` 模式；网络 API 注入假 `GlossaryApi`/`ProofreadFetch`，不触网。
- **Alternatives considered**：自建临时 PG 服务/自写登录 cookie（已有夹具，重复且易漏 `PG_POOL_MAX` 坑）；真实 LLM 入单测（禁止，质量验收单列）；否。

### Decision D-13：MVP 排除 STT 链路、保留旧 env 兼容但不自动迁移、清理临时验证配置

- **Rationale**：`/speckit-clarify` 2026-12-28 已确认：STT 按会话热词（前端取热词/WS 配置消息/Python 启动层/80 条截取）列 Phase 2；MVP 不改 STT/Python/nginx；当前工作区有本次文章验证用的临时 `packages/opencode/.env.local` `OPENHIVE_VOICE_GLOSSARY` 与 `%TEMP%/2pass-verify.yaml`（及运行中的 8002 验证配置），交付前必须清理/切回仓库 `hotwords: []` 默认配置；既有 env/请求 glossary 兼容但绝不自动导入数据库。
- **Alternatives considered**：MVP 一起做 STT 配置下发（范围大、需改三端协议/部署；澄清否决）；自动导入 env（可能把验证文章词带入全局，澄清否决）；删除 env 兼容（会破坏既有测试/部署，spec FR-021 要求兼容）；否。

## 6. 实现阶段以测试固定的细节（非未决架构问题）

以下均不影响架构与 MVP 边界，留给 plan 契约/任务实现时用测试固定：

- 精确 HTTP 字段名/错误 code 已在 `contracts/glossary-http.md` 固化；路由实现按契约测试。
- 具体 UI 文案/键名在 `contracts/glossary-ui.md` 列出，实现时所有新增 i18n key 到 `en.ts`/`zh.ts`，不硬编码。
- 项目/全局词表并发写入的 advisory lock key 编码、SQL 语句文本以 auth 测试固定；不依赖 PGlite 与真 PG 行为差异之外未验证的细节。
