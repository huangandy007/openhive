# Research: 个人记忆（用户级 · 跨项目）

**Feature**: `027-personal-memory` | **Date**: 2026-12-20 | **Spec**: [spec.md](./spec.md)

本文件是 `/speckit-plan` 的 Phase 0 产物：把 spec 里留给 plan 阶段核对的接缝（设计文档 §12）逐条对照现有源码给出结论，并记录每项技术决策的「选择 / 理由 / 备选」。所有源码结论都来自本仓库当前工作区实读（未改任何源码）。

---

## 1. 待核对接缝（设计 §12、spec Assumptions「待定事项」）逐条结论

| # | 接缝 | 核对到的源码事实 | 结论 |
|---|---|---|---|
| 1 | 个人规矩注入 contributor 最小 diff | `packages/opencode/src/session/prompt.ts` 约 1307–1330 行：每个请求把 `[env, ...instructions, ...(mcpInstructions), ...(skills)]` 拼成 `system` 传给 `handle.process`；`system` 每请求重建、不落消息历史。`session/system.ts` 的 `Interface` 已有 `environment` / `skills(agent, permission?)` / `mcp(agent, permission?)` 三个 contributor，其中 `skills` 带 openhive 权限定制（`Permission.disabled`/`Permission.merge`）。 | **采用**：在 `session/system.ts` 增一个 `personalMemory(...)` contributor（复用「目录可见 ⟺ 工具可见」同款权限合并逻辑），`prompt.ts` 的 `system` 数组**只加一项**；不写消息历史、不碰项目 `AGENTS.md`。改动处加「【保留的定制 · 同步上游时不要丢】」。 |
| 2 | 009 资产类型与「提升为单位共享」审核通道 | 009（`server/openhive/assets.ts`、`project-assets.ts`、`packages/asset-service/*`）已有草稿→审核→发布→启用链路；`project-assets.ts` 的启用校验已有「项目里已启用同名 skill」冲突拒绝（`duplicate_skill_name`）。 | **第二期前核对**：MVP 不实现「提升为单位共享」（FR-054 属第二期），不动 009 审核通道；本期只做「保留名校验」（见下表 #5），不改既有状态机。第二期复用 009 草稿 + 审核 + 发布通道，在草稿创建处加「来源：个人记忆提升」标记字段，不新造审核流。 |
| 3 | 现有备份链路是否覆盖用户级个人记忆目录 | `server/openhive/backup*.ts` 的备份单元按 `projectId` / `projectDirectory(root, owner, projectId)` 走 MinIO；`packages/auth/src/sandbox-archive.ts` 只在「账号归档」时把整个 `{root}/{userId}` 移到 `{root}/.archived/{userId}`（包含 `.openhive/`）；项目归档（`archive.ts`）只动项目目录，不触碰用户级 `.openhive/`。 | **MVP**：项目级备份与项目归档都不覆盖用户级目录 ⇒ 整目录导出/导入是 MVP 的个人权利落点（FR-051，已澄清）。**第二期**：FR-056 需把用户级目录纳入平台定时备份——独立备份范围，不塞进项目级 MinIO 备份；本期只留接口位置与数据布局，不实现。 |
| 4 | 场景标签（警种 / 项目类型）来源 | `packages/auth/src/project-member.ts` 的 `projectMeta`（表 `auth.project_meta`，迁移 `0006_project_meta.sql`）只有 `project_id / name / type`，`type` CHECK 仅 `('private','shared')`，且全仓只有建项目时的 `insert`、没有 `update`（类型不可变）。`packages/core/src/project/ext.ts` 的 `PROJECT_TYPES = ["private","shared"]`。全仓没有警种字典、没有项目标签字段。 | **裁定**：MVP 场景标签唯一来源 = 现有项目类型 `auth.project_meta.type` ⇒ 合法场景标签为 `scenario:private`（私有项目）/ `scenario:shared`（共享项目）。**不新造警种字典**。查询不到 type、或当前不在任何项目（目录只有 `{root}/{userId}` 一层）⇒ 项目无标签，只应用 `global`（与 FR-007「无标签项目只应用 global」一致）。场景解析收口到单一函数 `scenarioTagsOf(projectId)`，未来有警种字段时只改这一处。 |
| 5 | 系统内置 `personal-memory` skill 挂载点与防遮蔽 | `packages/opencode/src/skill/index.ts`：`TIER = { builtIn:0, external:1, configured:2, opencode:3, project:4 }`，同名去重按 `(档位, 路径)` 全序、越贴近项目越优先；`skills.paths` 的目录以 `TIER.configured(2)` 扫描 ⇒ 项目 `.opencode/skill`（tier 4）**可以遮蔽** `skills.paths` 里的系统 skill。`packages/asset-service/src/storage.ts` 注释确认 `.openhive/` 不在 skill 扫描目录。仓内没有「每用户 opencode.json 写入器」（`downlink.ts:20` 明说），真实部署靠全局 `opencode.jsonc` 的 `"skills"` 字段手工/部署配置（`/assets/global/skills`）。 | **采用（最小「加」式定制）**：① 新增共享常量 `packages/core/src/skill/reserved.ts`：`RESERVED_SKILL_NAMES = ["personal-memory"]`；② 内核 `skill/index.ts` 新增最高档 `TIER.system`（如 `5`），在 `discoverSkills` 中扫描**固定系统目录**（`OPENHIVE_SYSTEM_SKILLS_ROOT`，默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`，与 `/assets/global/skills` 并列、互不混用）；系统目录里的保留名 skill 永不被低档遮蔽（同名低档来源被丢弃并 `logWarning`）；③ 009 草稿创建/提交处（`assets.ts` 的 `handleCreateDraft` 与 `handleSubmit` 共用的 skill 名校验点）拒绝保留名。测试钉住「项目同名 skill 不能遮蔽系统 `personal-memory`」与「009 草稿不能命名 `personal-memory`」。 |
| 6 | 内核不会自动加载 `.openhive/personal-memory/AGENTS.md` | `session/instruction.ts`：`relative()` 只从 `ctx.directory` 向上 `globUp` 找 `AGENTS.md / CLAUDE.md / CONTEXT.md`；`globalFiles` 只读 `global.config/AGENTS.md` 与 `~/.claude/CLAUDE.md`。个人记忆目录在 `/workspaces/{userId}/.openhive/personal-memory/`，不在向上路径上。 | **确认**：不会被上游 instruction 机制误加载。系统 skill 的 `AGENTS.md`（随 skill 目录挂载、由内核 skill 加载器按需读取）才是给模型看的「怎么用个人记忆」说明；个人记忆目录的 `AGENTS.md` 只作目录自描述与导入导出随件，不依赖内核加载。 |
| 7 | 会话元数据落点（检索预算计数、生效提示 UI 元数据） | `session/session.ts`：`Session.Info.metadata` 为可选 `Metadata`，服务方法 `setMetadata` 整列覆写（`mcp/openhive-identity.ts` 注释警告：客户端可通过 `SetMetadataInput` 写它，**不可当身份**）。`message-v2.ts`：assistant 消息 `Info.metadata` 存在（解析于消息 schema）；`toModelMessagesEffect` 只会把 `part.metadata` 当 `providerMetadata` / `providerExecuted` 传递，**不把消息级 `metadata` 喂回模型**。`processor.ts` 在 `text-end` 触发 `plugin.trigger("experimental.text.complete", { sessionID, messageID, partID }, { text })` 后 `session.updatePart(ctx.currentText)`。 | **采用**：① 检索/提议/提示预算计数放**会话级**元数据：`session.metadata["oh_personal_memory"]`（平台内部经 `Session.Service.setMetadata` 合并写）+ 同进程内存镜像（防客户端整列覆写把计数清零；计数是护栏、不是安全边界，身份仍只认 `User.Service`）；② 生效提示的条目 id 放 assistant 消息级 UI 元数据 `info.metadata["oh_personal_memory"]`，**不放 part.metadata**（part.metadata 会作为 providerMetadata 传给上游）；③ 标记剥离放在 `processor.ts` 的 `text-end` 分支（见 D4）。**不新增平台数据库表**（遵守 spec Out of Scope，且无需新账号/新权限）。 |
| 8 | 注入缓存失效依据（mtime / 版本） | 个人记忆文件由平台自己写（原子替换 + `_index.json` 每次变更重写）；目录 mtime 在 Windows 上不可靠。 | **采用**：缓存键 = `userId + 文件指纹`，指纹取 `_index.json` 的 `version` 字段 + `mtimeMs` + `size`（含 `rules/` 下每个条目文件 `path + mtimeMs + size` 的摘要；目录扫描失败时退化为不缓存）。任何写入口（页面写入、确认卡、导入、热重载式外部改动）都会重写 `_index.json` 并 bump `version`；若出现「外部直接改文件」导致指纹不一致，按指纹重算即下一回合生效。 |
| 9 | 会话空闲 / 回合事件复用 | `session/status.ts` 的 `SessionStatus` 服务已有 `idle` 事件（`Event.Idle`）与 `list()`；`prompt.ts` 有 `EventV2Bridge`；`BackgroundJob.Service` 已有后台任务基建；`auth` 已有 `touchActivity`；`case-proposals.ts` 已有「AI 只提议、状态闭集、提议落留痕」的状态机范式。 | **采用**：提议触发的「每 N 个用户回合」在 `prompt.ts` 进入用户回合时检查会话元数据里的回合计数（不额外调模型）；「会话结束 / 长时间空闲」订阅 `SessionStatus.Event.Idle` + 现有后台任务基建做**单次有界**检查点（无变化零消息、不做 7×24 轮询）；「项目归档前」挂在 `archive.ts` 归档动作前发一次有界检查点。所有触发器只产生「检查点提示」或调用现有模型出口，不常驻后台。 |
| 10 | 现有确认/冲突交互与提醒行 | `packages/app/src/project/conflict-entry.tsx`、`center/case-views/conflicts.tsx` 已实现 026 冲突提醒行（三态：有计数可点 / 0 不渲染 / 读取失败显示「读取失败」）与四选项交互（026 文案）；`ai-session/ai-session-slot.tsx` 右栏会话标题下已有 `提醒入口` 区域挂 `<CaseAlertEntryConnected>`；`session-ui` 的 `SessionTurn` 末尾有 `{props.children}` 槽位；`session-panel.tsx` 用 `<For>` 渲染 `SessionTurn`。 | **采用**：① 右栏提醒行扩为「多提醒槽」：保留 `CaseAlertEntryConnected`，并列挂个人记忆提醒（三态文案按 FR-037）；② 确认卡/冲突卡/生效提示借 `SessionTurn` 的 `children` 槽位按消息挂载（不弹窗、不写消息历史）；③ 冲突卡复用 026 的并排双栏与「无默认选中」交互模式，但四个选项文案统一以 spec FR-020 为准（设计 §5.2 的旧文案「以新为准/以旧为准/暂存待核实/非冲突」**不采用**，在 plan 中记为已知差异）。 |
| 11 | 前端三段式页面范式 | `packages/app/src/workspace/workspace-view.ts`：`WorkspaceView = "project" \| "ai-assets"`，`workspaceView(module)` 由 `CenterTabs.module` 推导；`workspace-entry.tsx` 已按 `视图()` 分派 `AssetNav`/项目侧栏、`AssetCenter`/`CenterSplit`，`left={...} right={props.right?.()}`，左栏收起逻辑 `左栏可见`。`packages/app/src/ai-assets/*` 已有 `AssetCenter`（左导航+中卡片+搜索/分页/严格解析三态 API 客户端，可注入 `send`）与 `preferences-api.ts`。`rail/entries.ts` 明确 5 个 rail 入口，设计不新增图标。`topbar/menu.ts` 的 `USER_MENU_ITEMS` + `user-menu-actions.ts` 的动作闭集是入口加项点。 | **采用**：新增 `PERSONAL_MEMORY_MODULE = "personal-memory"` 并入 `WorkspaceView`，`workspace-entry.tsx` 复用同一套三段式骨架（新增 `MemoryNav` 左栏与 `PersonalMemoryCenter` 中栏，右栏原样保留）；头像菜单最上方加「我的记忆」（带「新」标）并新增动作「打开我的记忆」；不新增 rail 图标、不新增弹窗、不改既有控件。 |
| 12 | 项目文件/目录 API 能否复用于个人记忆 | `server/openhive/file.ts` 的读写链一律走 `projectDirectory(root, userId, projectId)` 并校验项目内相对路径；`archive.ts` 同理。个人记忆位于用户级 `/workspaces/{userId}/.openhive/personal-memory/`，不属于任何项目。 | **新建路由模块** `/openhive/personal-memory/*`（仿 `preferences.ts`：`HttpRouter.use` + `User.Service` 身份 + 统一 JSON 错误），但**复用**：`@opencode-ai/auth/workspace`（新增 `personalMemoryDirectory` 单一出处）、`User.Service`、`OpenhivePg`、`recordAuditEvent`、`preferences.ts` 的校验风格。不走项目文件 API。 |
| 13 | 目录路径单一出处 | `packages/auth/src/workspace.ts`：`workspaceRoot(env)` 默认 `/workspaces`、`assertSafeUserId(userId, acting)`、`projectDirectory(root, userId, projectId)`。`sandbox-archive.ts` 整用户归档会移动 `{root}/{userId}`。 | **新增** `personalMemoryDirectory(root, userId)` = `join(root, userId, ".openhive", "personal-memory")`，入口先 `assertSafeUserId`；所有读写入口（路由、工具、注入）只经这一个函数。账号归档时该目录随 `{root}/{userId}` 一起移动（天然一致）；项目归档不触碰它（FR-003）。 |
| 14 | 模型判定 / 整理 / 冲突 / 体检的生产实现接缝 | `server/openhive/case-extract-ai.ts`、`case-header-ai.ts` 已有 `generateObject` + `建调用模型` 的可注入 seam（超时 120s、错误详情、DeepSeek json_object 需提示含 "json" 字样）；`case-proposals.ts` 已有提议状态机与「采纳≠执行」纪律；`server/openhive/audit.ts` + `packages/auth/src/audit.ts` 已有审计落库；`packages/auth/src/preference.ts` 已有账号偏好键表。 | **采用**：领域库定义 `PersonalMemoryJudge` 接口（非事实闸模型判定、冲突语义判断、整理建议），生产实现复用 `case-extract-ai.ts` 的 `建调用模型` 模式与现有模型出口（本地 / 内网，FR-060），测试注入确定性桩（不联网、不调真实模型）。审计动作追加 MVP 7 个 `personal_memory.*`；偏好追加 2 个键。 |

---

## 2. 技术决策（Decision / Rationale / Alternatives）

### D1 四个内置工具：内核内置工具 + 领域库，而不是新 MCP server
- **Decision**：新建 fork 自有内置工具文件 `packages/opencode/src/tool/personal-memory.ts`（用 `Tool.define` 定义 `memory_search / memory_get / memory_propose / work_footprint_summary`），在 `packages/opencode/src/tool/registry.ts` 只做最小「加」式 diff（+import、+Tool.init、+builtin 数组条目，加保留定制注释）。工具实现委托给领域库 `packages/opencode/src/personal-memory/*`。
- **Rationale**：
  - 内置工具的 `Tool.Context` 直接带 `sessionID / messageID / agent / abort`，Effect context 里已有 `User.Service` 身份（工具执行经 `EffectBridge` 捕获全量 context），`Session.Service` 可直接读会话元数据；无需跨进程。
  - 现有内建 MCP 路线（`server/openhive/case-mcp-*` + `mcp/openhive-identity.ts`）的 `_meta` 只注入 `openhive/user` 与 `openhive/directory`，**没有 sessionID**，要额外改协议与落点；且每用户一个子进程，对「个人记忆」这种平台自身文件读写属于绕远。
  - `resolveTools`（`session/llm/request.ts`）只过滤 `user.tools[k] === false` 与 `Permission.disabled` 的工具；个人记忆是本人自助能力、无 RBAC 资源项（不新增 004 权限资源），内置工具默认对登录用户可见。身份与归属**只用 `User.Service`**，绝不读模型参数里的 userId / 不读 `session.metadata` 当身份（沿用 `mcp/openhive-identity.ts` 的警告）。没有 `User.Service` 时执行返回明确错误、不落任何文件。
- **Alternatives**：
  - 新 MCP server（`personal-memory` MCP）：需要 `_meta` 扩展 sessionID + 子进程 + 配置注入；工具与平台文件写入仍绕一圈；不采用。
  - 只靠 skill 里的脚本（Python）：skill 不能直接拿到内核 sessionID / 身份 / 预算计数，且「平台执行层鉴权」要求（宪法 IV）必须落在平台代码里；不采用。

### D2 领域库落点：`packages/opencode/src/personal-memory/`（新目录，非 `server/`）
- **Decision**：把个人记忆的纯领域实现（存储读写、frontmatter/索引、类别与作用域判定、写入校验、四动作、非事实闸扫描、预算计算、注入渲染、导出导入、体检、整理、工作足迹派生、审计适配）放在 `packages/opencode/src/personal-memory/`。调用方：`tool/personal-memory.ts`、`session/system.ts`（注入）、`session/processor.ts`（标记剥离辅助）、`server/openhive/personal-memory*.ts`（HTTP 路由）。
- **Rationale**：`packages/core/src/access/session.ts` 的注释明确 `src/session/` → `src/server/` 是本仓今天不存在的反向边；把领域库放 `src/personal-memory/` 让 `src/tool/`、`src/session/`、`src/server/` 都向下依赖，不制造反向依赖。领域库不依赖路由层服务；PG 访问按 `permission/openhive-audit-denied.ts` 的既有先例（按 env 指纹惰性建池的只读查询）或由调用方注入 `pg`。
- **Alternatives**：放 `src/server/openhive/personal-memory/`（会让 tool/session 依赖 server，破坏依赖方向）；放 `packages/core`（core 不依赖 auth/DB，且个人记忆是 opencode 运行时能力，不是纯规则）；不采用。

### D3 系统 skill 包与固定目录、防遮蔽
- **Decision**：`skills/personal-memory/`（随仓库发布、版本化）包含 `SKILL.md`（≤1500 字）、`AGENTS.md`（≤800 字）、`references/`（9 类判定表、三问闸、非事实去事实化规则、工具调用口径、整理/冲突说明，按需读）。部署时放到固定系统目录：`OPENHIVE_SYSTEM_SKILLS_ROOT`（默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`）。内核 `skill/index.ts` 新增最高档 `TIER.system = 5` 扫描该系统目录；保留名（`packages/core/src/skill/reserved.ts` 的 `RESERVED_SKILL_NAMES`，当前 `["personal-memory"]`）的低档同名来源一律丢弃并 warn。009 草稿/提交拒绝保留名。技能包内可选带结构/夹具校验脚本（Python 标准库，自包含，测试命名 `test_frNNN_<slug>`，同 024/话单技能约定），但**业务判定与写入以平台 TS 领域库为唯一实现**，skill 只承载「模型怎么用、怎么判」的说明与流程。
- **Rationale**：FR-010 要求系统内置、不走 009、不被单项目停用；现有 `TIER` 顺序下 configured(2) < project(4)，必须加档才能防遮蔽；共享保留名常量让内核与 009 校验同源。
- **Alternatives**：只靠 `skills.paths` 配置 + 009 保留名（项目 `.opencode/skill` 仍能遮蔽，违反 FR-010）；把 skill 做成 009 资产（违反「不走 009」）；不采用。

### D4 轻量生效提示：模型标记 + `processor.ts` 剥离 + 消息级 UI 元数据
- **Decision**：
  - 注入段落末尾用固定约定让模型在回复**末尾**回传实际采用的条目 id，标记格式：`<!--oh-pm:used=pm_xxxx,pm_yyyy-->`（只允许出现在文末，正则锚定尾部、容忍尾随空白）。
  - `session/processor.ts` 的 `text-end` 分支在 `session.updatePart(ctx.currentText)` **之前**调用领域库的 `stripApplyHintMarker(text)`：有标记则剥离后写回 part 文本，并把解析出的 id 列表（与本次该消息注入时存在的条目校验后）写入 assistant 消息 UI 元数据 `info.metadata["oh_personal_memory"] = { applyHints: [{ entryId, title, at }] }`（消息级 `metadata`，**不放 part.metadata**，避免进入 `providerMetadata`）。
  - 前端只读该 UI 元数据渲染「已按你的偏好：…… · 查看 / 停用」；渲染层再做一次兜底剥离（防流式阶段短时可见）。`toModelMessagesEffect` 不读消息级 `metadata` ⇒ 不回流后续模型上下文。
  - 后端在写入提示记录时校验 FR-029 规则（每会话 ≤2 条、同条目当天只提示一次、账号偏好关闭则不写、模型未回传不提示），并记日志（只记条目 id / 数量，不记正文）。
- **Rationale**：无需改 session-ui 核心消息结构；`experimental.text.complete` 钩子在 `updatePart` 之前，正好是「落盘前剥离」的现成侵入点；消息级 metadata 不在传给模型的消息转换里。
- **Alternatives**：把提示写进 part.metadata（会被当 providerMetadata）；用独立会话事件推给前端（刷新后丢、无法与消息绑定）；不采用。

### D5 会话预算计数与提议计数落点
- **Decision**：统一放 `session.metadata["oh_personal_memory"]`：`{ searchBudgetChars, lastSearchCache, lastGetCache, proposeCalls, cardsShown, rejectStreak, rememberActive, turnCount, lastCheckpointTurn, applyHintsShown, applyHintByEntry }`（最终字段以 `contracts/audit-preferences.md` C-META-1 与 `data-model.md` §6 为准；首次「记住」说明不设独立标记，由 `_inbox/` 中有无 `state=confirmed` 推导）。领域库经 `Session.Service.setMetadata` 合并写入（读-合并-写，保留其它键）；同时在同进程维护 `Map<sessionID, 计数快照>`，取数时与元数据取较大值/合并，防止客户端整列覆写把计数清零。FR-034 的字符计数在每次工具返回时累加（`memory_search` 实际返回字数 + `memory_get` 实际返回字数 + `work_footprint_summary` 实际返回字数），达上限（默认 6000，部署可配）后返回 `budget_exhausted`。
- **Rationale**：spec 明确「计数按会话 id 记在平台元数据，不写入会话消息」「不新增平台数据库表或账号」；`session.metadata` 是现成的会话级元数据。
- **Alternatives**：新增 PG 表（违反 Out of Scope 默认约定，且需要迁移/权限）；写进会话消息（违反 FR-034/FR-035）；纯内存（重启即失，不符合「平台元数据」口径）；不采用。

### D6 非事实前置闸（FR-012）
- **Decision**：在 `memory_propose` 工具执行内、入 `_inbox/` 之前执行：
  1. **确定性扫描**（领域库纯函数，同步、可单测）：证件号（18/15 位身份证格式）、手机号、银行卡/账号长数字、金额数字（带币种或「元/万/亿」）、当前项目/会话已知专名（只与当前项目名、会话标题、已知项目列表做本地比对，**不入库**）。命中 ⇒ 一律拒绝入个人记忆（任意 scope 都拒绝，包括用户显式「记住」；返回结构化 `check_result`，`deterministicHits` 只记类型名，并提示改写为不含事实的方法或偏好）。
  2. **模型判定**（`PersonalMemoryJudge.classify`）：判断是事实还是方法/偏好；测试用确定性桩；生产走现有模型出口（`case-extract-ai.ts` 的 `建调用模型` 模式）。
  - **三问闸**（非事实；平台规则/项目 AGENTS.md/项目知识库/已有条目未写明；长期有效）由系统 skill 引导模型在调用前自检，平台在 `memory_propose` 入参/判定处记录 `check_result`；`kind_reason`、`applicable_when`、`not_applicable_when`、`confidence` 缺失或说不清时拒绝入 `_inbox/`（不落半条提议）。
- **Rationale**：「确定性 + 模型」双层是 spec 原文；安全相关拦截放执行层（宪法 IV），不靠模型自觉。
- **Alternatives**：只在 skill 里说明由模型自己判断（可被绕过、不可测）；不采用。

### D7 提议四动作与冲突落盘
- **Decision**：提议（`_inbox/*.json`）在确认时由领域库执行四动作：
  - `CREATE`：新条目写 `rules/` 或 `memory/`（按 kind 定目录），`confidence` 按提议，`confirmed_by/confirmed_at` 必填。
  - `CORROBORATE`：仅向目标条目 `source` 追加/合并来源（按 `source.type + ref` 去重），**正文不变**，`updated_at` 更新。
  - `REFINE`：旧版整条移入 `_archive/`（保留原文件，frontmatter 标 `status=superseded` 与 `superseded_by`），新版写 `supersedes` 指向旧 id。
  - `CORRECT`：不自动改旧条目；生成冲突记录写 `_conflicts.json`（状态 `open`），UI 用冲突卡四选一：新替旧（旧进 `_archive/` + `supersedes`，可回滚）、留旧（提议标 `rejected`）、两条都留（提议转正为新条目，scope 按场景区分，必要时 `scenario:` / `project:`）、先不改（`deferred`）。每条写审计。
- **Rationale**：spec FR-019/FR-020 与 026 口径；文件为真相（旧版在 `_archive/` 可回滚）。
- **Alternatives**：覆盖旧文件（不可回滚）；只存事件日志无归档文件（违反「旧版进 `_archive/`」）；不采用。

### D8 触发点实现（FR-015）
- **Decision**：
  - **用户说「记住 / 沉淀一下」**：`prompt.ts` 组装 system 时把「最后一条用户消息是否命中明确记忆指令」作为入参给个人记忆 contributor，命中则在注入段落之后追加一行固定指令（提示模型调用 `memory_propose`，由平台判定；**不改消息历史**）。
  - **每 N 个用户回合（默认 10，可配）**：领域库读会话元数据 `turnCount`，每次用户回合 +1；`turnCount - lastCheckpointTurn >= N` 时在同一回合的 system 里追加一行固定「检查点提醒」（让模型自行决定是否调用 `memory_propose`；无变化不输出任何内容，不额外调用模型）。检查点后写回 `lastCheckpointTurn`。
  - **会话结束 / 长时间空闲**：监听 `SessionStatus.Event.Idle`，按 Redis 式去抖（仅当该会话有新的用户内容且开启配置时）投递一个现有 `BackgroundJob` 有界任务：单次、有超时（默认 120s）、不重试、失败只记日志，不 7×24 轮询。无变化 → 零消息、零文件。
  - **项目归档前**：`archive.ts` 归档动作前投递同类有界检查点（同用户最近会话），失败不阻断归档。
  - **手动「整理一下」**：HTTP 路由同步触发一次有界判定（`PersonalMemoryJudge.suggestTidy`），最多 5 条建议，不落盘改动，只返回建议。
- **Rationale**：复用 `SessionStatus` / `BackgroundJob` / `prompt.ts` 现有 hook；「不做 7×24 后台强跑」= 只在真实事件上单次触发、无轮询、无定时强跑。
- **Alternatives**：独立 cron 全量扫描用户目录（违反 FR-015 与成本约束）；每回合都调模型（上下文/费用爆炸）；不采用。

### D9 工作足迹派生（FR-046/FR-047）
- **Decision**：纯函数派生（领域库 `footprint.ts`）：输入当前用户近 12 个月的项目元数据（`auth.project_meta.type`、项目归档/创建时间）、会话数量（现有每用户 SQLite 的 session 元数据或平台已有会话列表统计入口，按现有可用接口取聚合数）、产出文档类型/数量（项目目录内文档按扩展名归类计数，复用现有文件列表口径）。输出只含：月份、项目类型（私有/共享）、时间范围、产出文档类型与数量；**不输出案件名/项目名/人名/金额**。不写条目、不进索引、不参与注入。开关用账号偏好 `personalMemory.workFootprint`（默认开），关闭后接口返回「无足迹」且 `work_footprint_summary` 返回无结果。`work_footprint_summary` 只返回 ≤300 字聚合摘要，计入 FR-034 预算。
- **Rationale**：spec 明确「派生视图、不落条目」；项目类型可直接取 `project_meta.type`，避免新字典。
- **Alternatives**：模型生成摘要（不可控、可能泄露细节、计费）；不采用。

### D10 导出 / 导入（FR-051）
- **Decision**：
  - **导出**：路由 `GET /openhive/personal-memory/export?format=markdown|zip`（`zip` 默认）。导出件为整目录打包 zip：`manifest.json`（格式版本、导出时间、条目/待确认/归档计数、逐文件 sha256）、原样目录结构（`rules/`、`memory/`、`_inbox/`、`_archive/`、`_conflicts.json`、`_promotions.json`、`_index.json`、`使用说明.md`、`AGENTS.md`）。`markdown` 形式只导出条目 Markdown 合并包（不含运行元数据），用于阅读；**导入只接受 zip 导出件**（校验 `manifest.json`）。
  - **导入**：两步接口：① `POST /openhive/personal-memory/import/validate`（上传 zip → 校验结构版本、路径段安全、文件白名单、size/条目数上限、frontmatter 合法、类别/作用域闭集、长度上限、总量上限，返回 `{importId, summary, warnings}` 或拒绝原因）；② `POST /openhive/personal-memory/import/commit`（带二次确认标志 + importId：先把现有目录复制到回滚点 `{root}/{userId}/.openhive/personal-memory-rollback/<YYYYMMDD-HHmmss>/`，再以同父临时目录整目录原子替换并重建索引，写导入审计 `personal_memory.update`（`change_type:"import"`），返回结果与回滚点 id；任一步失败恢复旧目录，不留半换状态）。校验失败拒绝且现有不变；用户取消不改动。同一 importId 过期清理。
  - 回滚点仅保留最近 N 个（默认 3，可配），由用户级目录管理，不进入导出件。
- **Rationale**：spec 已澄清「校验后整目录替换」；原子替换依赖同目录 rename（临时目录与目标同挂载点）。
- **Alternatives**：逐条合并导入（复杂、易半途而废、与已确认语义不符）；不采用。

### D11 模型判定 seam 与测试桩
- **Decision**：领域库定义接口：
  ```ts
  interface PersonalMemoryJudge {
    classify(input): Promise<{ isFact: boolean; kind?: Kind; kindReason?: string; ... }>
    compareConflict?(oldEntry, candidate): Promise<"corroborate" | "refine" | "correct" | "unrelated">
    suggestTidy?(entries, pending): Promise<TidySuggestion[]> // ≤5
  }
  ```
  生产实现文件 `personal-memory/judge-ai.ts` 仿 `case-extract-ai.ts` 的 `建调用模型` + `generateObject`（不联网测试时替换）；测试文件用确定性桩（`createStubJudge`），断言结构化字段与固定短语，不调真实模型、不联网。真实模型调用列入人工冒烟缺口。
- **Rationale**：与现有 025/026 的 AI seam 模式一致；满足 TDD-008 无外部依赖。

### D12 审计与偏好
- **Decision**：
  - `packages/auth/src/audit.ts` 的 `AUDIT_ACTIONS` 追加 MVP 7 个动作：`personal_memory.propose / confirm / reject / create / update / disable / delete`。`admin_view`、`promote_request / promote_approved / promote_rejected` **不进本期闭集**（第二期上线时再加；或在同文件注释标注预留）。用 `recordAuditEvent` 写，`detail` 只含非正文元数据（类别、作用域、结果、长度、目标 id、动作类型；**不放正文差异**），调用方 catch+warn，不阻断业务。
  - `packages/auth/src/preference.ts` 的 `PREFERENCE_KEYS` 追加：`personalMemory.applyHint`（`on|off`，默认 `on`）与 `personalMemory.workFootprint`（`on|off`，默认 `on`）；`server/openhive/preferences.ts` 的 `值合法` switch 加对应校验（值域同现有 `asset.pageSize` 风格）。
- **Rationale**：闭集常量是前端动作筛选下拉的唯一来源；偏好表是现成账号级开关落点。

### D13 前端复用与入口
- **Decision**：
  - 入口：`packages/app/src/topbar/menu.ts` 的 `USER_MENU_ITEMS` 最上方加 `{ id: "memory", label: "我的记忆", badge: "新" }`（具体字段照现有 item 形状；`visibleUserMenuItems` 对全部登录用户可见）；`user-menu-actions.ts` 动作闭集加 `"打开我的记忆"`；`topbar-connected.tsx` 加 `onOpenMemory?`；`layout-new.tsx` 接线进入「我的记忆」视图。
  - 视图：`workspace/workspace-view.ts` 加 `PERSONAL_MEMORY_MODULE = "personal-memory"` 与 `WorkspaceView` 成员；`CenterTabsProvider` 在 `WorkspaceEntry` 内，`layout-new.tsx` 只能持信号经 prop 传给 `WorkspaceEntry`，由其内部 `WorkspaceBody` 的 `createEffect` 调 `center.switchModule(PERSONAL_MEMORY_MODULE)`；`workspace-entry.tsx` 按 `视图()` 分派：左栏 `<MemoryNav/>`、中栏 `<PersonalMemoryCenter/>`、右栏原 `props.right?.()` 不动；`ai-session/projection-module.tsx` 的 `ProjectionModuleProvider` 忽略该模块（同 `AI_ASSETS_MODULE`）；不新增 rail 图标（`RAIL_ENTRIES` 不变）。
  - 组件：`packages/app/src/personal-memory/` 新建：`memory-nav.tsx`、`memory-center.tsx`、`memory-card.tsx`、`memory-form.tsx`、`memory-api.ts`（仿 `ai-assets/asset-catalog-api.ts`：`TIMEOUT_MS=10_000`、`CatalogOutcome` 三态、严格解析、可注入 `send`）、`memory-copy.ts`（**固定短语集中定义**，FR-016/020/036–046 的文案全部从这里取并被测试断言）、`memory-pending.tsx`（待确认区）、`memory-conflict-card.tsx`（复用 026 冲突交互模式）、`memory-tidy-panel.tsx`（复用 026 现有面板模式）、`memory-footprint.tsx`（折叠条 + 时间线 + 开关）、`memory-checkup.tsx`、`memory-import-dialog.tsx`（上传→校验摘要→二次确认）、`memory-apply-hint.tsx`（回复下方一行浅灰提示）。
  - 会话内：`ai-session/session-panel.tsx` 在 `<SessionTurn>` 的 `children` 槽位按消息挂载：待确认/冲突卡（`SessionTurn.messageID` 是 user 消息 id，按记录的 assistant `message_id` 找到其 `parentID` 挂到对应 user turn；数据来自平台状态接口，不写消息历史）、生效提示（读消息 UI 元数据）；`ai-session/ai-session-slot.tsx` 右栏提醒行经统一 `MemoryAlertBand` 与 `CaseAlertEntryConnected` 同处一条单行横带并列挂 `<MemoryAlertEntryConnected/>`（三态紧凑文案：有提议「记忆提议：N」/「记忆提议：0」/「记忆提议：失败」，fail-closed，读取失败不显示 0；悬停经 `TooltipV2` 显示只含状态 / 数量 / 点击提示的详情卡）。
  - 颜色：新增元素用琥珀色 `#e8972a` 系变量（`theme.css` 按文件头约定三处同改：`:root`、`[data-color-scheme="light"]`、重新生成 `packages/ui/src/theme/themes/oc-2.json`；不改 `colors.css`）；入口「新」标通过 `UserMenuItem` 新增 `badge?: string` 并在 `topbar/topbar.tsx` 渲染。
- **Rationale**：最大化复用 `AssetCenter` 三段式骨架、`CaseAlertEntry` 三态、`SessionTurn.children`、`CenterTabs`；不新增弹窗/图标/控件；只改必要的「加」式接线。

### D14 HTTP API 路由模块
- **Decision**：新增 `packages/opencode/src/server/openhive/personal-memory.ts`（路由注册与错误封装，仿 `preferences.ts`），领域逻辑在 `src/personal-memory/`。所有路由：身份用 `User.Service`（无身份 401），路径只由 `personalMemoryDirectory(workspaceRoot(process.env), userId)` 推出，参数 `id` 做安全路径段校验；读失败返回 `read_failed`，写冲突返回 `409 conflict`（带当前 `updated_at`）；所有响应统一 `{ok: true, ...} | {ok: false, error, code}`。完整端点见 `contracts/http-api.md`。第二期接口（提升、管理员查看、批量确认、冲突清单页、到期提醒）**不在 MVP 注册**，仅在契约中标注预留。

---

## 3. 复用矩阵（新建 vs 适配既有）

| 能力 | 复用既有 | 新建（最小） | 说明 |
|---|---|---|---|
| 身份 / 用户目录 | `User.Service`、`auth/workspace.ts`（添加 `personalMemoryDirectory`）、`assertSafeUserId` | — | 单一出处 |
| 工具注册 | `tool/registry.ts`、`tool/tool.ts`、`session/tools.ts` | `tool/personal-memory.ts` | 内置工具「加」式挂载 |
| 注入段落 | `session/system.ts`、`session/prompt.ts`（system 每请求重建） | `session/personal-memory.ts` + 领域渲染 | 加一个 contributor |
| 生效提示剥离 | `session/processor.ts` `text-end` / `experimental.text.complete` | 领域 `stripApplyHintMarker` + UI 组件 | 落盘前剥离 |
| 会话元数据 | `Session.Info.metadata`、`Session.Service.setMetadata` | `oh_personal_memory` 命名空间约定 | 不建新表 |
| 会话空闲事件 | `SessionStatus.Event.Idle`、`BackgroundJob.Service` | 有界检查点 runner | 不做 7×24 |
| 项目类型 / 场景 | `auth.project_meta.type`（不可变）、`project-meta` 读辅助 | `scenarioTagsOf` 单一解析 | 不新造警种字典 |
| 审计 | `@opencode-ai/auth/audit` 的 `recordAuditEvent` | 7 个动作常量追加 | 闭集扩项 |
| 偏好 | `@opencode-ai/auth/preference`、`server/openhive/preferences.ts` | 2 个键 + 校验分支 | 账号级开关 |
| HTTP 路由模式 | `server/openhive/preferences.ts`（`HttpRouter.use` + 统一 ok/fail） | `personal-memory.ts` 路由模块 | 不碰项目文件链 |
| 模型调用 | `case-extract-ai.ts` 的 `建调用模型` + `generateObject` 模式 | `PersonalMemoryJudge` 接口 + 生产实现 | 测试注入桩 |
| 冲突 / 提醒 / 面板交互 | 026 `conflict-entry.tsx`、`conflicts.tsx`、提醒行三态、面板模式 | 个人记忆卡片组件（文案以 spec FR-020 为准） | 复用交互不新建弹窗 |
| 三段式整页 | `workspace-view.ts`、`workspace-entry.tsx`、`CenterTabs`、`ai-assets/*` 客户端模式 | `personal-memory/*` 组件 | 复用布局与 API 三态范式 |
| 会话回复下方挂载 | `session-ui` `SessionTurn` 的 `children` 槽 | 挂载组件 | 不改 session-ui 核心 |
| 头像菜单 | `topbar/menu.ts`、`user-menu-actions.ts`、`topbar-connected.tsx` | 「我的记忆」菜单项 + 动作 | 不新增 rail 图标 |
| 系统 skill | `skill/index.ts`（加 `TIER.system` + 保留名防遮蔽） | `skills/personal-memory/` 包 | 不走 009 |
| 目录归档 | `sandbox-archive.ts`（整用户归档自然包含 `.openhive`） | — | 项目归档不触及 |

---

## 4. 缺口清单（如实列，不伪装覆盖）

| 缺口 | 阶段 | 说明 / 本阶段处理 |
|---|---|---|
| 真实模型判定 / 真实 LLM 触发「记住」与检查点 | MVP 实现期人工冒烟 | 自动化测试全部用确定性桩；实现完成后在真栈 + 真实模型做人工冒烟并在 state.md 记结果 |
| 真栈端到端（服务端 + 浏览器 + 多窗口会话） | MVP 实现期 | `quickstart.md` 列出步骤；真栈需 `REAL_STACK_STATE_DIR` 起栈，按 `openhive-real-stack-lifecycle` 纪律执行，本 plan 阶段不跑 |
| 第二期功能（管理员审计查看、提升为单位共享、批量确认、平台定时备份、冲突清单页、`review_at` 主动提醒） | 第二期 | 本 plan 只写预留与不实现声明；对应契约标注「预留」 |
| 警种标签字典 | 未来 | 当前无字段；MVP 场景标签只来自 `project_meta.type`；未来加字段只需改 `scenarioTagsOf` |
| 平台定时备份覆盖用户级目录 | 第二期 FR-056 | 已核对现有项目级备份不覆盖；MVP 提供导出/导入 |
| Windows 开发环境路径 / 原子 rename 差异 | 实现期 | 领域库用 `node:path` 统一处理；临时目录与目标同父目录保证 rename 同卷；测试覆盖 |
| 真实用户账号的跨组织管理员查看权限 | 第二期 | 复用 010 治理台权限，本期不建 |

---

## 5. 风险与对策

1. **上游同步冲突**：会碰 `skill/index.ts`、`session/system.ts`、`session/prompt.ts`、`session/processor.ts`、`tool/registry.ts`、`auth/audit.ts`、`auth/workspace.ts`、`auth/preference.ts`、`server/openhive/preferences.ts`、`topbar/menu.ts`、`topbar/user-menu-actions.ts`、`workspace-view.ts`、`workspace-entry.tsx`、`ai-session-slot.tsx`、`session-panel.tsx` 等。对策：每处只做「加」式最小 diff，全部标「【保留的定制 · 同步上游时不要丢】」，单个功能单独提交；不碰 `sql.ts`。
2. **上下文膨胀**：注入段落整条截取 + 固定字节稳定；工具返回硬上限 + 会话累计预算；卡片/提示只在 UI 元数据、不进消息历史与 system；检查点无变化零消息。测试用 100 回合长会话仿真钉住（US7）。
3. **隐私底线**：非事实闸在 `memory_propose` 执行层；检索/注入永不含 `source.ref`、案件名、项目名；工作足迹只聚合类型/数量；管理员查看整体第二期。测试用脱敏夹具（无真实身份证/手机号）。
4. **遮蔽与伪造**：系统 skill 最高档 + 保留名；身份只认 `User.Service`；预算计数是护栏不是安全边界；所有写操作经路由鉴权 + 审计。
5. **文件系统可靠性**：原子写（临时文件 + rename）、乐观并发（`updated_at`）、失败即停不落半条、索引重建失败不影响条目真相。

---

**Phase 0 结论**：所有 NEEDS CLARIFICATION 已在上文决策与接缝结论中解决；无阻塞项。
