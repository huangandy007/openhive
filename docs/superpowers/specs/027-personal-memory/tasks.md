---
description: "个人记忆（用户级 · 跨项目）的实现任务清单（TDD，2–5 分钟微步骤）"
---

# Tasks: 个人记忆（027）

**Feature**: `027-personal-memory`  
**Input**: [spec.md](spec.md)、[plan.md](plan.md)、[data-model.md](data-model.md)、[research.md](research.md)、[contracts/](contracts/)、[quickstart.md](quickstart.md)  
**Prerequisites**: plan.md（必需）、spec.md（必需）、research.md、data-model.md、contracts/、quickstart.md

**Tests**: REQUIRED（spec 与 plan 明确 TDD：TDD-001..010）。每个任务按「先写会红的用例并记录实得值 → 最小实现转绿 → 变异验证 → 门禁」执行；所有测试命令一律带 `timeout`，从受影响 package 目录运行，**禁止在仓库根执行 `bun test`**。TS 测试标题必须含 `FR-NNN`；模型判定一律用确定性桩（`createStubJudge`），不联网、不调真实模型；夹具全部脱敏、不放真实个人信息与案件数据。

**粒度约定**：每个 `T0xx` 是一个**主题任务**（单一职责、可独立验证、可单独提交），统一 **18 个**。每个主题任务内部拆成 4–6 条**微步骤**，每条控制在 **2–5 分钟**并有明确产出。完成判据一律是**命令 + 实际输出**；没跑的命令写「未跑」，不得写成已通过。文件路径均相对仓库根 `D:\project\study\openhive\openhive`。

**Organization**: 按用户故事与优先级组织（US1–US10 均为 P1；US11–US13 为第二期，只预留契约不实现）。因 US2/US6、US3/US5、US4/US5/US10 在代码层共享领域库与工具，这些故事的主题任务按能力合并为单一职责任务，并在「用户故事 → 任务映射」中逐条说明归属。

## Format: `[ID] [P?] [Story] Description with file path`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: 所属用户故事（`[US1]`–`[US10]`）；Setup / Foundational / Polish 无标签
- 每个任务行含精确文件路径；其下「入参 / 出参 / 微步骤 / 验证」给出可独立执行的边界

## Path Conventions

- 共享层：`packages/auth/src/`、`packages/core/src/`
- 后端领域库（唯一业务实现）：`packages/opencode/src/personal-memory/`
- 内核接线：`packages/opencode/src/{tool,session,skill}/`
- HTTP 路由：`packages/opencode/src/server/openhive/`、`packages/opencode/src/server/routes/instance/httpapi/server.ts`
- 系统内置 skill：`skills/personal-memory/`（仓库版本化；部署到 `OPENHIVE_SYSTEM_SKILLS_ROOT`）
- 前端：`packages/app/src/personal-memory/` 及既有接线文件；主题：`packages/ui/src/v2/styles/theme.css` → 运行 `packages/ui/script/build-oc2-v2-overrides.ts` 重新生成 `packages/ui/src/theme/themes/oc-2.json`
- 测试：`packages/opencode/test/{personal-memory,tool,session,skill,server}/`、`packages/app/src/personal-memory/*.test.tsx`、`packages/app/src/{topbar,workspace,ai-session}/`、`packages/auth/src/*.test.ts`、`packages/core/src/skill/*.test.ts`

### 用户故事 → 任务映射

| 用户故事 | 主题任务 | 说明 |
|---|---|---|
| US1 显式维护与冷启动 | T001–T009, T015, T017 | 共享契约、存储、条目 CRUD、HTTP 核心路由、页面核心、入口接线、导出导入、辅助 UI |
| US2 说「记住」确认卡 | T005, T006, T010, T012, T014 | 提议状态机/四动作、非事实闸、会话内确认卡、记住短语触发与 `rememberActive`、`memory_propose` |
| US3 规矩常驻注入 | T011, T012 | 注入渲染/缓存/标记、system contributor 与 processor 接线 |
| US4 资料按需检索 | T013, T014 | budget/search/get、四工具契约与注册 |
| US5 AI 主动提议与节制 | T006, T012, T014 | 三问/非事实闸、每 N 回合与空闲/归档检查点、调用与弹卡上限/静默 |
| US6 四动作与冲突四选一 | T005, T007, T010 | proposals/actions/conflicts、pending/conflicts 路由、会话内冲突卡 |
| US7 长期上下文不膨胀 | T012, T013, T018 | 不落消息、预算、100 回合仿真与日志指标 |
| US8 隐私、个人权利与审计 | T001, T004, T007, T015, T018 | 审计适配/闭集、身份隔离、导出导入与回滚、隐私声明与无外发静态检查 |
| US9 页面与会话交互 | T008, T009, T010, T017 | 页面核心组件、入口接线与主题、会话内 UI、页面辅助组件 |
| US10 工作足迹/整理/体检 | T014, T016, T017 | 第四工具、领域库与路由、前端组件 |
| US11–US13（第二期） | 不实现 | FR-054..059 只预留契约；T018 以「v1 不提供」断言确保未注册、未产生数据 |

---

## Phase 1: Setup（共享契约、身份/路径与系统 skill 基础）

**Purpose**: 建立所有后续任务依赖的共享层契约（审计动作/偏好键/保留名/目录路径）、领域常量与身份解析，以及系统内置 skill 包与防遮蔽机制。

**Checkpoint**: 共享常量、路径、身份、场景标签可独立单测；系统 skill 发现与保留名拦截可用。

### T001 共享层契约与领域常量/身份/路径/场景

- [ ] T001 建立共享层契约与领域基础模块（常量/类型/身份/场景/路径）并先落红追溯测试，文件：`packages/auth/src/workspace.ts`、`packages/auth/src/audit.ts`、`packages/auth/src/preference.ts`、`packages/core/src/skill/reserved.ts`、`packages/opencode/src/personal-memory/{constants,types,identity,scenario,paths}.ts`、`packages/auth/src/{audit,preference,workspace}.test.ts`、`packages/opencode/test/personal-memory/{constants,identity,scenario,paths}.test.ts`、`packages/opencode/test/server/openhive-personal-memory-traceability.test.ts`
  - **入参**：`contracts/storage-format.md`（C-STORAGE-1、8）、`contracts/audit-preferences.md`（C-AUDIT-1、C-PREF-1、C-SKILL-1）、`data-model.md`（§1、§3、§4、§6）、现有 `packages/auth/src/workspace.ts` 的 `assertSafeUserId` / `createWorkspace` / `WORKSPACE_ROOT_ENV`、`packages/opencode/src/instance/` 的 `InstanceRef.directory`
  - **出参**：`workspace.ts` 导出 `personalMemoryDirectory(root, userId)`（`{root}/{userId}/.openhive/personal-memory`，唯一路径出处，含安全路径段校验）；`audit.ts` 的 `AUDIT_ACTIONS` 追加 7 个 `personal_memory.{propose,confirm,reject,create,update,disable,delete}`（第二期 `admin_view`/`promote_*` 仅注释预留，不入闭集）；`preference.ts` 的 `PREFERENCE_KEYS` 追加 `personalMemory.applyHint`、`personalMemory.workFootprint`；`reserved.ts` 导出 `RESERVED_SKILL_NAMES = ["personal-memory"]`；`constants.ts` 导出 9 类闭集/中文标签、常驻 5 类、资料 4 类、目录名、环境变量读取（`OPENHIVE_PERSONAL_MEMORY_RULES_BUDGET=1500`、`RULES_MAX_ENTRIES=30`、`PROPOSE_CALL_LIMIT=3`、`CARDS_PER_SESSION=2`、`SESSION_SEARCH_BUDGET=6000`、`CHECKPOINT_TURNS=10`、`APPLY_HINTS_PER_SESSION=2`、`SYSTEM_SKILLS_ROOT` 默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`）；`types.ts` 导出 Entry/Proposal/Conflict/Judge 等类型；`identity.ts` 导出纯函数身份解析（userId 来自 `User.Service`，projectId 取实例目录最后一段且必须在沙箱根下两层、安全路径段，否则无项目）；`scenario.ts` 导出 `scenarioTagsOf(projectId)`（读 `auth.project_meta.type`，进程内按 projectId 缓存，fail-safe 返回空集）；`paths.ts` 导出受控路径构造与路径段校验；`traceability.test.ts` 扫描 `packages/opencode/test/**` 与 `skills/personal-memory/**` 测试标题，FR-001..060 缺失项保持红
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`constants.test.ts` 断言 9 类闭集/类别中文标签/环境变量默认值；`identity.test.ts` 断言合法目录、越界目录、非法 projectId、无 User 场景；`scenario.test.ts` 断言 private/shared/查不到→空集；`paths.test.ts` 断言合法路径与 `../` 拒绝。跑红并记录实得失败信息。
    2. 最小实现 `constants.ts`、`types.ts`、`paths.ts`，跑绿。
    3. 最小实现 `identity.ts`、`scenario.ts`（含进程缓存），跑绿；补一条缓存命中不重复查库断言。
    4. 写红并实现 `workspace.ts` 的 `personalMemoryDirectory`、`audit.ts` 的 7 动作闭集、`preference.ts` 的 2 个键、`reserved.ts`；跑 `packages/auth` 对应测试绿。
    5. 创建 `traceability.test.ts`，先断言存在性扫描逻辑并跑一次，记录「当前红的 FR 清单」（预期红，留给 T018 转绿）。
    6. 变异验证：临时去掉 `assertSafeUserId` 调用或 `identity.ts` 的路径段校验，对应测试必须红，记录红用例名后还原。
  - **验证**：
    - `cd packages/auth && timeout 180 bun test src/audit.test.ts src/preference.test.ts src/workspace.test.ts`
    - `cd packages/opencode && timeout 180 bun test test/personal-memory/constants.test.ts test/personal-memory/identity.test.ts test/personal-memory/scenario.test.ts test/personal-memory/paths.test.ts`
    - 实得输出：待实现期填写（当前仅任务清单，未跑）。

---

### T002 系统内置 skill 包与保留名防遮蔽

- [ ] T002 建立 `skills/personal-memory/` 系统 skill 包并实现内核 `TIER.system` 防遮蔽与 009 保留名校验，文件：`skills/personal-memory/SKILL.md`、`skills/personal-memory/AGENTS.md`、`skills/personal-memory/references/{kind-judgment,three-questions,tools,write-actions,tidy-checkup,footprint}.md`、`packages/opencode/src/skill/index.ts`、`packages/opencode/src/server/openhive/assets.ts`、`packages/opencode/test/skill/personal-memory*.test.ts`、`packages/opencode/test/server/openhive-personal-memory-skill.test.ts`
  - **入参**：`contracts/audit-preferences.md` C-SKILL-1、`plan.md` §7.3、现有 `skill/index.ts` 的 `TIER`/`discoverSkills`/同名去重逻辑、现有 `server/openhive/assets.ts` 的 draft/submit 路径
  - **出参**：`SKILL.md` ≤1500 字（name: personal-memory，只讲模型怎么判/何时调用/怎么表述）；`AGENTS.md` ≤800 字；6 个 references 文件；`skill/index.ts` 新增 `TIER.system = 5`、扫描 `OPENHIVE_SYSTEM_SKILLS_ROOT`（默认 `${OPENHIVE_ASSETS_ROOT:-/assets}/system/skills`）并作为最高档、保留名被低档同名来源挑战时丢弃低档来源并 `logWarning`（不遮蔽系统版）；`assets.ts` 草稿创建与提交读取 SKILL.md 名称命中 `RESERVED_SKILL_NAMES` ⇒ `400 reserved_name`（共用函数、拒绝发生在复制/状态变更之前）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`skill/personal-memory.test.ts` 构造临时系统目录 + 项目同名 skill，断言系统版胜出、低档被丢弃并产生 warning、SKILL.md/AGENTS.md 长度不超限、缺失系统目录时 fail-safe。跑红记录。
    2. 最小实现 `TIER.system`、系统目录扫描与保留名防遮蔽逻辑（带「【保留的定制 · 同步上游时不要丢】」注释），跑绿。
    3. 写红：`openhive-personal-memory-skill.test.ts` 断言 assets draft/submit 对 `personal-memory` 返回 `400 reserved_name` 且资产根零新增；实现 `assets.ts` 两处保留名校验，跑绿。
    4. 写 `SKILL.md` 与 `AGENTS.md`（控制在长度上限内，内容不含业务逻辑实现细节）。
    5. 写 6 个 `references/*.md` 细则文件（9 类判定表/三问/工具/四动作/整理体检/足迹）。
    6. 变异验证：临时移除 `TIER.system` 或保留名丢弃分支，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/skill/personal-memory*.test.ts test/server/openhive-personal-memory-skill.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

## Phase 2: Foundational（文件真相、条目/提议/冲突、非事实闸）

**Purpose**: 领域库核心底座，所有用户故事共享。本阶段完成前不开始 HTTP、前端、工具与会话接线任务。

**CRITICAL**: 存储原子写、条目校验与常驻预算、提议状态机/四动作/冲突、非事实闸必须全部可用并可单测。

### T003 文件真相与索引底座

- [ ] T003 实现 frontmatter、原子存储、`_index.json` 与目录初始化，文件：`packages/opencode/src/personal-memory/{frontmatter,storage,index-store}.ts`、`packages/opencode/test/personal-memory/{frontmatter,storage,index}.test.ts`
  - **入参**：`contracts/storage-format.md` C-STORAGE-1..5、`data-model.md` §1/§2/§5、FR-002/004/005/006/009/051/052、`personalMemoryDirectory`
  - **出参**：`frontmatter.ts` 固定键序与 ISO 8601 UTC 时间序列化/解析（非法 frontmatter 返回错误）；`storage.ts` 读取分类 `empty`（目录缺失）/`ok`/`read_failed`（权限/损坏）、原子写（同目录临时文件 → fsync → rename，失败清理临时文件且不落半条）、乐观并发（写前比对 `updated_at`，不等返回冲突）；`index-store.ts` `_index.json` 读写/重建/`version` bump/`stats` 旁路合并/索引损坏时读取可重建且不影响条目真相；目录初始化创建 `rules/`、`memory/{experiences,procedures,knowledge,methods}/`、`_inbox/`、`_archive/`、`使用说明.md`（三条隐私承诺，FR-052）与 `AGENTS.md`（≤800 字）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`frontmatter.test.ts` 断言固定键序、ISO UTC、round-trip、缺字段/非法枚举解析失败；实现 `frontmatter.ts` 跑绿。
    2. 写红：`storage.test.ts` 注入写失败，断言无半条文件、临时文件清除；写正常原子写与读取分类 `empty/ok/read_failed`；实现 `storage.ts` 跑绿。
    3. 写红：并发用例两个写请求带同一 `updated_at` ⇒ 一个成功、一个返回冲突且磁盘一致；实现乐观并发跑绿。
    4. 写红：`index.test.ts` 断言写后 `version+1`、`stats` 合并保留、损坏索引可重建；实现 `index-store.ts` 跑绿。
    5. 写红：初始化断言目录树、`使用说明.md` 三条隐私承诺、`AGENTS.md` ≤800 字；实现初始化并跑绿。
    6. 变异验证：临时删掉失败清理临时文件或 `updated_at` 比对分支，测试必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/frontmatter.test.ts test/personal-memory/storage.test.ts test/personal-memory/index.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T004 条目 CRUD、写入校验与审计适配

- [ ] T004 实现条目生命周期管理、常驻预算校验与 7 个审计动作适配，文件：`packages/opencode/src/personal-memory/{entries,audit-adapter}.ts`、`packages/opencode/test/personal-memory/{entries,audit-adapter}.test.ts`
  - **入参**：`contracts/storage-format.md` C-STORAGE-2..5、`contracts/audit-preferences.md` C-AUDIT-1、`data-model.md` §2、FR-004..009/022/023/051/052/053、T003 的存储与索引接口、T001 的 `AuditTarget`/`recordAuditEvent`
  - **出参**：`entries.ts` 条目 CRUD（新建/编辑/更正/停用/启用/删除/找回/改作用域）；校验错误码 `invalid_kind`/`invalid_scope`/`title_too_long`/`body_too_long`（规矩标题 30/正文 150 字，资料标题 50/正文 2000 字）；写入期常驻预算按**全量 active 常驻条目（所有作用域）** 1500 字/30 条，超限拒绝新增或扩大范围，编辑缩小/停用/删除/降级作用域始终允许；守卫「系统永不自动停用全局铁律与手填条目」（`kind==="iron_rule" && scope==="global"` 或 `source.type==="manual"`）；软删除进 `_archive/` 可找回、彻底删除清文件+索引+检索缓存并留墓碑审计；更正/精炼旧版进 `_archive/` 且新条目 `supersedes`；每次写后更新索引并 bump version；`audit-adapter.ts` 构造 7 个动作事件，`detail` 白名单不含正文与 `source.ref` 原值，写审计失败 catch+warn 不阻断业务
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`entries.test.ts` 覆盖 9 类合法/非法 kind、作用域合法/非法、标题/正文长度边界（恰好上限通过、+1 拒绝）、错误码精确匹配；实现校验跑绿。
    2. 写红：常驻预算满（1500 字/30 条）拒绝新增与 scope 扩大；编辑缩小、停用、删除、降级作用域通过；实现预算判定（单一函数）跑绿。
    3. 写红：软删除→`_archive/` 可找回；彻底删除清文件与索引；更正/精炼旧版归档且 `supersedes` 指向正确；守卫禁止系统自动停用铁律/手填条目；实现跑绿。
    4. 写红：`audit-adapter.test.ts` 断言 7 动作名、detail 白名单字段、正文与 `source.ref` 原值绝不出现、审计失败被吞并记 warn；实现 `audit-adapter.ts` 跑绿。
    5. 变异验证：临时移除预算判定或铁律守卫，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/entries.test.ts test/personal-memory/audit-adapter.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T005 提议收件箱、四动作与冲突四选一

- [ ] T005 实现 `_inbox/` 提议状态机、四动作落盘与 `_conflicts.json` 四选一，文件：`packages/opencode/src/personal-memory/{proposals,actions,conflicts}.ts`、`packages/opencode/test/personal-memory/{proposals,actions,conflicts}.test.ts`
  - **入参**：`contracts/tools.md` C-TOOL-3、`contracts/http-api.md` pending/conflicts 端点、`data-model.md` §3/§4/§5、FR-011..023、T003/T004 的存储、索引、条目接口
  - **出参**：`proposals.ts` `_inbox/<proposalId>.json` 读写、规范化字段 fingerprint、状态机 `pending/confirmed/rejected/deferred`（`confirm/reject/keep-in-project/defer`，非法迁移返回 `invalid_state`）、首次说明推导（本次确认前 `_inbox/` 不存在 `state=confirmed` 提议 ⇒ 返回一次性 `one_time_note`；已存在不返回）、`rejectStreak` 仅对 `pre_approved=false` 的 AI 主动提议累加；`actions.ts` CREATE/CORROBORATE/REFINE/CORRECT 落盘（CORRECT 只生成冲突记录、不自动改旧条目），任一步失败回滚不留半成品；`conflicts.ts` `_conflicts.json` 读写与四选一 `new_replaces_old`（旧版归档可回滚）/`keep_old`/`keep_both`/`defer`，每次写审计
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`proposals.test.ts` 断言 `_inbox/` 文件 schema（`project_id`/`pre_approved`/`message_id`/`session_id`/`state`/`check_result`/`created_at`）、fingerprint 相同去重、状态迁移合法/非法；实现基础读写与 fingerprint 跑绿。
    2. 写红：确认/拒绝/只留本项目/延后四条路径、首次说明推导（第一次确认有、第二次无）、`pre_approved=false` 拒绝才累加 `rejectStreak`；实现状态机跑绿。
    3. 写红：`actions.test.ts` 断言 CREATE 新条目、CORROBORATE 仅追加来源且正文不变、REFINE 旧版归档并 `supersedes`、CORRECT 不修改旧条目只生成冲突；实现跑绿。
    4. 写红：`conflicts.test.ts` 断言四选一各自磁盘结果，`new_replaces_old` 旧版可恢复，无默认选项/不自动覆盖；实现 `conflicts.ts` 跑绿。
    5. 写红：动作中途故障注入 ⇒ 回滚到操作前字节（无半条/无部分索引）；实现回滚跑绿。
    6. 变异验证：临时绕过 CORRECT 不改旧条目或回滚分支，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/proposals.test.ts test/personal-memory/actions.test.ts test/personal-memory/conflicts.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T006 非事实前置闸与模型判定接缝

- [ ] T006 实现非事实确定性扫描、三问必填校验与可注入的模型判定接缝，文件：`packages/opencode/src/personal-memory/{gates,judge,judge-ai}.ts`、`packages/opencode/test/personal-memory/{gates,judge}.test.ts`
  - **入参**：`contracts/tools.md` C-TOOL-3 第 3 步、`data-model.md` §3、FR-012/013/014/032、现有 `case-extract-ai.ts` 的 `建调用模型` 模式、现有模型配置出口
  - **出参**：`gates.ts` 确定性扫描（证件号 18 位、手机号、银行卡/账号长数字、金额数字、当前项目已知专名——项目名/会话标题/已知项目列表本地比对不入库），命中返回 `check_result.nonFact="blocked"` 且 `deterministicHits` 只记**类型名**（绝不记原值）；`kind_reason`/`applicable_when`/`not_applicable_when` 必填且 ≤100 字校验；三问闸第②③问输入字段缺失即拒绝；`judge.ts` `PersonalMemoryJudge` 接口 + 测试确定性桩工厂 `createStubJudge`；`judge-ai.ts` 用现有模型出口实现 `classify`（超时 120s，不新增第三方依赖、不联网测试）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`gates.test.ts` 覆盖证件号/手机号/银行账号/金额/当前项目专名命中、脱敏合成夹具；断言 `deterministicHits` 只含类型名且不含原值；实现扫描跑绿。
    2. 写红：三问必填字段缺失/空白/超 100 字 ⇒ 拒绝；合法输入通过；实现校验跑绿。
    3. 写红：`judge.test.ts` 断言 `createStubJudge` 对固定输入返回确定结果、可注入分类结果；实现接口与桩跑绿。
    4. 写红：`judge-ai.ts` 用注入的模型工厂断言调用参数、输出解析、超时/异常降级（不联网、不调真实模型）；实现跑绿。
    5. 变异验证：临时让 `deterministicHits` 记录原值或绕过金额扫描，测试必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/gates.test.ts test/personal-memory/judge.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

## Phase 3: User Story 1 - 显式维护与冷启动 (Priority: P1)

**Goal**: 用户可从头像菜单进入「我的记忆」，页面列/增/改/停/删/更正/找回条目，冷启动空状态引导不落盘，读取失败如实显示，权限与错误码契约完整。

**Independent Test**: 空目录打开概览返回空状态数据；通过 HTTP 新增/编辑/停用/启用/更正/软删/找回/彻底删除，长度与常驻预算超限拒绝且目录无半条；两个并发写同 `updated_at` 一个 409；跨用户读取返回 not_found；未登录 401；页面组件固定短语、空状态、表单、用量卡、三态全部通过组件测试。

### T007 [US1] 核心 HTTP 路由与偏好校验

- [ ] T007 [US1] 实现 `/openhive/personal-memory/*` 核心端点（overview/alerts/entries/pending/conflicts）与偏好值校验并挂载路由，文件：`packages/opencode/src/server/openhive/personal-memory.ts`、`packages/opencode/src/server/routes/instance/httpapi/server.ts`、`packages/opencode/src/server/openhive/preferences.ts`、`packages/opencode/test/server/openhive-personal-memory-routes.test.ts`
  - **入参**：`contracts/http-api.md` C-API-1..3、C-API-7、`contracts/audit-preferences.md` C-PREF-1、`data-model.md` §5/§6、FR-036..040/044/045、T003–T006 领域库、现有 `server/openhive/preferences.ts` 的 `HttpRouter`/`值合法`/`fail` 模式、`user-identity.ts` 中间件注入的 `User.Service`
  - **出参**：端点 `GET /overview`（用量按全量 active 常驻条目、`truncated_count`、`first_remember_explained` 按未确认前 `_inbox/` 无 confirmed 推导）、`GET /alerts`（`pending_count`）；`GET/POST/PATCH /entries`、`GET /entries/:id`、`POST /entries/:id/{correct,disable,enable,delete,restore}`；`GET /pending`、`GET /pending/:proposalId`、`POST /pending/:proposalId/{confirm,reject,keep-in-project,defer}`；`GET /conflicts`、`POST /conflicts/:id/resolve`；统一响应 `{ok:true,...}` / `{ok:false,error,code}`；错误码 `unauthenticated`(401)、`read_failed`(500)、`conflict`(409 带 `updated_at`)、`invalid_state`、`no_project_context`、`not_found`（不区分不存在与不可见）、`bad_request` 等按错误码总表；目录只经 `personalMemoryDirectory`，身份只取 `User.Service`，不读 `session.metadata` 当身份；`preferences.ts` 的 `值合法` switch 增加 `personalMemory.applyHint`、`personalMemory.workFootprint`（仅 `"on" | "off"`，其他 400）；`server.ts` 仅加 `import` 与一行 `router.use(...)`（带保留定制注释）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`openhive-personal-memory-routes.test.ts` 覆盖 `GET /overview`/`GET /alerts`（空目录、有数据、用量与 `truncated_count`、`first_remember_explained` 两种推导、alerts 0/N）；实现 overview/alerts 路由跑绿。
    2. 写红：entries 全部端点（创建成功/校验错误/编辑/更正/停用/启用/软删/找回/彻底删除/乐观并发 409 `conflict`/不存在 `not_found`）；实现 entries 路由跑绿。
    3. 写红：pending 列表/详情/confirm（含 `one_time_note` 第一次有第二次无）/reject/keep-in-project（无项目上下文 `no_project_context`）/defer 与非法状态 `invalid_state`；实现 pending 路由跑绿。
    4. 写红：conflicts 列表与 resolve 四选一、非法选项 400；实现 conflicts 路由跑绿。
    5. 写红：未登录 401 `unauthenticated`、跨用户伪造 id ⇒ `not_found`、模拟目录不可读 ⇒ `read_failed`；实现错误映射与身份接线跑绿。
    6. 写红：`preferences` 两个键 `"on"/"off"` 接受、其他值与未知键 400；实现 `值合法` 两分支；并在 `server.ts` 加 `router.use` 后用一条路由可达性用例钉住挂载。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/server/openhive-personal-memory-routes.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T008 [US1] 前端页面核心组件

- [ ] T008 [US1] 实现固定短语、三态 API 客户端与「我的记忆」页面核心组件（导航/中栏/卡片/表单/空状态），文件：`packages/app/src/personal-memory/{memory-copy,memory-api}.ts`、`packages/app/src/personal-memory/{memory-nav,memory-center,memory-card,memory-form}.tsx`、`packages/app/src/personal-memory/{memory-copy,memory-api}.test.ts`、`packages/app/src/personal-memory/{memory-nav,memory-center,memory-card,memory-form}.test.tsx`
  - **入参**：`contracts/ui.md` C-UI-2/5/6/9、`contracts/http-api.md` C-API-1..3、FR-002/036..045、现有 `asset-catalog-api.ts` 的三态/超时 10s/可注入 `send` 模式与前端设计系统（`theme.css` 变量、浅色、仅中文、SolidJS）
  - **出参**：`memory-copy.ts` 作为全部固定短语/定位语/引导语/示例/确认与错误/空状态文案**唯一出处**且不出现内部术语（`rules/`、`_inbox`、`id` 字段名等）；`memory-api.ts` 客户端 `ok/rejected/failed` 三态、超时 10s、严格解析、可注入 `send`（可测）；`MemoryNav` 左栏（我的记忆/分段/类别计数/待确认徽标/导出导入体检整理入口）；`PersonalMemoryCenter`（顶部、搜索、用量卡 `1200 / 1500 字 · 12 / 30 条` + 进度条 + 琥珀警告 +「有 N 条未加载」、统计、卡片列表、空状态三部分、示例点「用这个」**只预填表单不落盘**、读取失败显示「读取失败」≠ 0 条）；`MemoryCard`（来源数量/超期标记/操作菜单）；`MemoryForm`（新增/编辑/更正/改作用域，9 类口诀、占位、知识与方法指针提示、长度限制与禁用态）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`memory-copy.test.ts` 断言固定短语逐字、无内部术语；实现 `memory-copy.ts` 跑绿。
    2. 写红：`memory-api.test.ts` 断言 ok/rejected/failed 三态、超时 10s、非预期 JSON 归 failed、注入 `send` 不触网；实现 `memory-api.ts` 跑绿。
    3. 写红：`memory-nav.test.tsx` 与 `memory-card.test.tsx` 断言分段/计数/徽标/操作与超期标记；组件存在性断言一律用布尔比较（`expect(x === null).toBe(true)`，`#013-12`）；实现组件跑绿。
    4. 写红：`memory-center.test.tsx` 断言用量卡/进度条/琥珀警告/「有 N 条未加载」、空状态三部分、点示例「用这个」只调用表单预填且不调用创建接口、读取失败不显示 0；实现 `memory-center.tsx` 跑绿。
    5. 写红：`memory-form.test.tsx` 断言 9 类选择与对应口诀/占位/指针提示、超长禁用与提示；实现 `memory-form.tsx` 跑绿。
    6. 变异验证：临时让读取失败落入 0 条或让「用这个」直接提交，对应组件用例必须红，记录后还原。
  - **验证**：
    - `cd packages/app && timeout 300 bun test src/personal-memory/memory-copy.test.ts src/personal-memory/memory-api.test.ts src/personal-memory/memory-nav.test.tsx src/personal-memory/memory-center.test.tsx src/personal-memory/memory-card.test.tsx src/personal-memory/memory-form.test.tsx`
    - 实得输出：待实现期填写（当前未跑）。

---

### T009 [US1] 前端入口、三段式接线与主题

- [ ] T009 [US1] 接通头像菜单「我的记忆」入口、三段式工作区视图与主题变量，文件：`packages/app/src/topbar/{menu,user-menu-actions}.ts`、`packages/app/src/topbar/{topbar-connected,topbar}.tsx`、`packages/app/src/pages/layout-new.tsx`、`packages/app/src/workspace/{workspace-view.ts,workspace-entry.tsx}`、`packages/app/src/ai-session/projection-module.tsx`、`packages/app/src/openhive-module-dirs.test.ts`、`packages/app/src/topbar/{menu,user-menu-actions}.test.ts`、`packages/app/src/topbar/topbar-connected.test.tsx`、`packages/app/src/workspace/workspace-entry.test.tsx`、`packages/app/src/ai-session/projection-module.test.tsx`、`packages/ui/src/v2/styles/theme.css`、`packages/ui/src/theme/themes/oc-2.json`
  - **入参**：`contracts/ui.md` C-UI-1/2、`plan.md` §7.10/§7.15、FR-036/037、T008 的 `MemoryNav`/`PersonalMemoryCenter`、现有 `topbar/menu.ts` 的 `UserMenuItem`/`USER_MENU_ITEMS`、`user-menu-actions.ts` 动作闭集、`layout-new.tsx` 现有「治理后台」信号模式、`workspace-entry.tsx` 的三段式分派、`openhive-module-dirs.test.ts` 的 `moduleDirs`
  - **出参**：`UserMenuItem` 增 `badge?: string`，`USER_MENU_ITEMS` 顶部加 `{ id:"memory", label:"我的记忆", badge:"新" }`，`topbar.tsx` 条件渲染 `item.badge`（无 badge 不渲染）；`user-menu-actions.ts` 动作闭集加 `"打开我的记忆"`；`topbar-connected.tsx` 增 `onOpenMemory?` 与分支；`layout-new.tsx` 持有信号置真并传 prop 给 `WorkspaceEntry`，`WorkspaceBody` 内 `createEffect` 调 `center.switchModule(PERSONAL_MEMORY_MODULE)` 后清信号（不跨 `CenterTabsProvider` 直接调用）；`workspace-view.ts` 增 `PERSONAL_MEMORY_MODULE = "personal-memory"` 与 `WorkspaceView` 成员；`workspace-entry.tsx` 左栏 `MemoryNav`、中栏 `PersonalMemoryCenter`、右栏 `props.right?.()` 原样，`左栏可见()` 在该视图常显；`projection-module.tsx` 的 `ProjectionModuleProvider` 忽略该模块；`openhive-module-dirs.test.ts` 的 `moduleDirs` 加 `"personal-memory"`；既有 `menu.test.ts`、`user-menu-actions.test.ts` 随新增项更新；`theme.css` 在 `:root` 与 `[data-color-scheme="light"]` 同改追加同一组琥珀色系变量（优先复用既有语义槽），运行 `bun packages/ui/script/build-oc2-v2-overrides.ts` 重新生成 `oc-2.json`；**不手改 `colors.css`、不手改 `oc-2.json`**
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：更新/新增 `menu.test.ts`、`user-menu-actions.test.ts`，断言顶部菜单项带 `badge:"新"`、无 badge 项不渲染徽标、动作闭集含「打开我的记忆」且与菜单键集对齐；实现 `menu.ts`/`user-menu-actions.ts`/`topbar.tsx` 跑绿。
    2. 写红：`topbar-connected.test.tsx` 断言点击「我的记忆」调用 `onOpenMemory`；实现 `topbar-connected.tsx` 跑绿。
    3. 写红：`workspace-entry.test.tsx` 断言视图信号置真只触发一次 `switchModule("personal-memory")` 并清信号、三段式分派正确、左栏常显；实现 `layout-new.tsx`/`workspace-view.ts`/`workspace-entry.tsx` 跑绿。
    4. 写红：`projection-module.test.tsx` 断言忽略 `personal-memory`；更新 `openhive-module-dirs.test.ts`；实现并跑绿。
    5. 修改 `theme.css` 两处同改，运行 `timeout 120 bun packages/ui/script/build-oc2-v2-overrides.ts` 重新生成 `oc-2.json`；核对 diff 仅主题相关文件、`colors.css` 未改。
    6. 变异验证：临时移除 `badge` 条件渲染或 `createEffect` 清信号，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/app && timeout 300 bun test src/topbar/menu.test.ts src/topbar/user-menu-actions.test.ts src/topbar/topbar-connected.test.tsx src/openhive-module-dirs.test.ts src/workspace/workspace-entry.test.tsx src/ai-session/projection-module.test.tsx`
    - `cd D:/project/study/openhive/openhive && timeout 120 bun packages/ui/script/build-oc2-v2-overrides.ts && git diff --stat -- packages/ui/src/v2/styles/theme.css packages/ui/src/theme/themes/oc-2.json packages/ui/src/v2/styles/colors.css`
    - 实得输出：待实现期填写（当前未跑）。

**Checkpoint**: US1 可独立验证——后端领域库 + 核心 HTTP 路由 + 前端页面与入口全部可用。

---

## Phase 4: User Story 2 - 说「记住」确认卡 (Priority: P1)（覆盖 US6 会话内冲突卡）

**Goal**: 会话内出现 AI 确认卡/冲突卡/轻量生效提示，右栏提醒行三态；卡片不写入消息历史、四按钮/四选项无默认、不由系统替用户选择。

**Independent Test**: 组件夹具断言确认卡/冲突卡固定文案与无默认选中、固定底部说明；生效提示行「查看/停用/不再提示」且偏好 off 不显示；提醒行三态紧凑文案（记忆提议：N / 记忆提议：0 / 记忆提议：失败 fail-closed）与悬停详情卡；session-panel 按 assistant `message_id` 找 `parentID` 挂到 user turn 的 `SessionTurn children`。

### T010 [US2] 会话内确认卡/冲突卡/生效提示/提醒行与 SessionTurn 挂载

- [ ] T010 [US2] 实现会话内交互组件与右栏提醒行并挂载到 SessionTurn 槽位，文件：`packages/app/src/personal-memory/{memory-confirm-card,memory-conflict-card,memory-apply-hint,memory-alert-entry,memory-alert-entry-connected}.tsx`、`packages/app/src/ai-session/{session-panel,ai-session-slot}.tsx`、`packages/app/src/personal-memory/{memory-confirm-card,memory-conflict-card,memory-apply-hint,memory-alert-entry}.test.tsx`、`packages/app/src/ai-session/session-panel.test.tsx`
  - **入参**：`contracts/ui.md` C-UI-3/4、`contracts/injection.md` C-INJ-7、`contracts/http-api.md` C-API-3/4、FR-011..020/022/029/041、T008 的 `memory-copy.ts`/`memory-api.ts`、T009 的视图接线、现有 `SessionTurn`（只用 `children` 槽、不改核心）与 `ai-session-slot.tsx` 的 `CaseAlertEntryConnected`
  - **出参**：`MemoryConfirmCard` 头部「记忆提议 · AI 想记住」、四按钮「确认 / 改一改 / 只留本项目 / 不要」无默认选中、底部固定说明、无倒计时催办、操作后最多一行 ≤20 字本地状态；`MemoryConflictCard` 头部「记忆冲突 · 与已有条目不一致」、左右并排、四选项文案按 FR-020、无默认、底部「不设默认；不选就保持原样」；`MemoryApplyHint` 浅灰行「已按你的偏好：{title} · 查看 / 停用」+「不再提示」（写偏好 `personalMemory.applyHint=off`，停用调接口并写审计）；`MemoryAlertEntry` 三态紧凑文案（`pending_count>0` →「记忆提议：N」；0 →「记忆提议：0」；失败/不合法 →「记忆提议：失败」，不显示 0）+ `TooltipV2` 悬停详情卡（只含状态 / 数量 / 点击提示），`MemoryAlertEntryConnected` 接线 `GET /alerts` 且 fail-closed；`session-panel.tsx` 按 assistant `message_id` 找 `parentID` 定位 user turn，在 `SessionTurn children` 挂载确认卡/冲突卡/生效提示，卡片数据来自接口与消息 UI 元数据，不写消息历史；`ai-session-slot.tsx` 并列挂 `<MemoryAlertEntryConnected/>` 并保留 `CaseAlertEntryConnected`
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`memory-confirm-card.test.tsx` 断言固定文案、四按钮无默认、底部说明、提交只调一次接口并显示 ≤20 字状态；实现确认卡跑绿。
    2. 写红：`memory-conflict-card.test.tsx` 断言双方并排、四选项按 FR-020、无默认、底部固定说明、不自动覆盖；实现冲突卡跑绿。
    3. 写红：`memory-apply-hint.test.tsx` 断言类别词（偏好/铁律/行为准则/习惯）、查看/停用/不再提示、偏好 off 不渲染；实现提示行跑绿。
    4. 写红：`memory-alert-entry.test.tsx` 三态 + fail-closed；实现提醒行与 connected 跑绿。
    5. 写红：`session-panel.test.tsx` 构造 user 消息与 `parentID` 指向它的 assistant 消息，断言卡片挂到正确 user turn 的 `SessionTurn children`、历史消息不新增文本；实现 `session-panel.tsx`/`ai-session-slot.tsx` 跑绿（带保留定制注释）。
    6. 变异验证：临时给确认卡任一按钮加默认选中或让提醒行失败显示 0，对应组件用例必须红（存在性断言用布尔比较，`#013-12`），记录后还原。
  - **验证**：
    - `cd packages/app && timeout 300 bun test src/personal-memory/memory-confirm-card.test.tsx src/personal-memory/memory-conflict-card.test.tsx src/personal-memory/memory-apply-hint.test.tsx src/personal-memory/memory-alert-entry.test.tsx src/ai-session/session-panel.test.tsx`
    - 实得输出：待实现期填写（当前未跑）。

**Checkpoint**: US2 与 US6 的会话内交互可独立验证。

---

## Phase 5: User Story 3 - 规矩常驻注入 (Priority: P1)（T012 同时覆盖 US5 触发检查点）

**Goal**: 每个请求重新组装 system 时注入个人规矩段落（替换式、不累积），固定标题与声明、`[本项目]→[场景]→[全局]`、1500 字/30 条整条截取、字节稳定、缓存按指纹失效；生效提示标记在落盘前剥离且不回流模型；记住短语/检查点/空闲/归档前触发遵循无变化零消息。

**Independent Test**: 多作用域夹具渲染出固定标题、3 行声明、正确分组与类别标签、无时间戳/来源/引用次数；相同磁盘两次渲染字节一致；超 1500 字/30 条时整条截取且 `truncated_count` 只进页面/日志；改文件后指纹变化重建；`<!--oh-pm:used=...-->` 被剥离、元数据写入 assistant 消息且下一轮模型请求不含；记住短语命中写临时提示行与 `rememberActive`，每 N 回合检查点与空闲/归档有界任务可用。

### T011 [US3] 注入渲染、缓存与标记解析

- [ ] T011 [P] [US3] 实现常驻注入渲染、缓存失效与生效提示标记处理，文件：`packages/opencode/src/personal-memory/{inject,inject-cache,marker}.ts`、`packages/opencode/test/personal-memory/{inject,inject-cache,marker}.test.ts`
  - **入参**：`contracts/injection.md` C-INJ-1..5、C-INJ-7、`data-model.md` §5、FR-024..029/035、T001 常量/作用域、T003 存储/索引、T004 条目状态
  - **出参**：`inject.ts` 渲染固定标题「## 个人规矩（来自『我的记忆』）」+ 3 行固定声明（含 `<!--oh-pm:used=...-->` 约定行）+ 分组 `[本项目]→[场景]→[全局]`（空组不输出）+ 类别固定中文标签 + `（id: pm_xxx）` + 优先级 `iron_rule→conduct→persona→preference→habit` + 同规范化标题只取最窄作用域 + 1500 字/30 条整条截取（纳入顺序铁律→…→最近更新，同类别 `updated_at` 降序→id 升序，输出按组/类别/id 字节稳定）+ 无条目返回 `undefined` + 固定字段结构化日志（不记正文/标题/来源）+ 注入统计合并 `_index.json.stats`；`inject-cache.ts` 缓存键 `userId+指纹`（`_index.json` `version+mtimeMs+size` 与 `rules/*` 文件 stat 排序摘要），缓存值 `{fingerprint,rendered,injectedCount,truncatedCount,entryIds}`，按 `sessionID` 进程内旁路记录 `entryIds`，指纹读取失败不缓存；`marker.ts` `stripApplyHintMarker` 只匹配文末标记（其后仅空白/换行）、最多 5 个 id 且匹配 `pm_[a-z0-9]{12}`、非法不回传不报错、始终剥离标记；提示过滤：与本次注入 `entryIds` 取交集、偏好 `applyHint==="off"` 丢弃、每会话默认 ≤2、同条目当天（本地时区 `YYYY-MM-DD`）一次
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`inject.test.ts` 断言固定标题/3 行声明逐字、分组顺序、类别中文标签、`（id: …）`、不含时间戳/来源/引用次数、同一磁盘两次渲染字节完全一致、无条目返回 undefined；实现基础渲染跑绿。
    2. 写红：多作用域兼容（global、scenario 命中/不命中、project 当前/已归档）、同规范化标题只取最窄作用域；实现过滤/去重跑绿。
    3. 写红：构造超 1500 字与超 30 条夹具，断言整条截取（不截半条）、纳入优先级、`truncated_count`、日志字段固定无正文；实现预算与日志跑绿。
    4. 写红：`inject-cache.test.ts` 断言未改命中磁盘不重渲染、改 `rules/*` 后指纹失效重建、`entryIds` 按 `sessionID` 旁路、读取失败不缓存；实现跑绿。
    5. 写红：`marker.test.ts` 断言尾部标记解析/剥离、非尾部不匹配、>5 个 id 或非法 id 不提示但剥离、交集/偏好 off/每会话上限/当天一次过滤；实现跑绿。
    6. 变异验证：临时改为截半条、去掉字节稳定排序、或让标记残留；对应测试必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/inject.test.ts test/personal-memory/inject-cache.test.ts test/personal-memory/marker.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T012 [US3] 会话系统接线、元数据与触发检查点

- [ ] T012 [US3] 接入 system contributor、prompt/processor 与触发检查点（覆盖 US5），文件：`packages/opencode/src/session/{system,prompt,processor}.ts`、`packages/opencode/src/personal-memory/{session-state,triggers}.ts`、`packages/opencode/src/server/openhive/archive.ts`、`packages/opencode/test/session/personal-memory-*.test.ts`
  - **入参**：`contracts/injection.md` C-INJ-4/6/7、`contracts/audit-preferences.md` C-META-1、`plan.md` §7.4/§7.6/§7.8、FR-015/024/029/033/035/043、T011 注入/缓存/标记、现有 `session/system.ts` 的 `skills` contributor 权限合并风格、`session/prompt.ts` 的 `system` 数组位置、`session/processor.ts` 的 `text-end`、`session-state` 相关 `Session.Service.setMetadata`
  - **出参**：`session/system.ts` 增 `personalMemory(...)` contributor，委托 `inject.ts`/`inject-cache.ts`/`triggers.ts`，读取失败不阻塞会话（`C-INJ-4`）；`session/prompt.ts` 在 `system` 数组固定追加一项（`skills` 之后、`STRUCTURED_OUTPUT_SYSTEM_PROMPT` 之前），传入触发提示行，写会话元数据 `rememberActive`（最后一条用户消息命中记住短语表置真，下一条非记住消息置假）；`session/processor.ts` 的 `text-end` 在 `session.updatePart` 前调 `stripApplyHintMarker`，按 `marker.ts` 过滤结果合并写 assistant 消息级 `info.metadata["oh_personal_memory"] = { applyHints:[{entryId,kind,title,shown:true,at}] }`（消息级 metadata，非 part.metadata），不回流模型；`session-state.ts` 合并读写 `session.metadata["oh_personal_memory"]`（`searchBudgetChars/lastSearchCache/lastGetCache/proposeCalls/cardsShown/rejectStreak/rememberActive/turnCount/lastCheckpointTurn/applyHintsShown/applyHintByEntry`）并维护进程内镜像护栏；`triggers.ts` 固定记住短语表（测试覆盖）、每 N 回合检查点（`turnCount-lastCheckpointTurn>=N` 默认 10）追加固定行并写 `lastCheckpointTurn`、`SessionStatus.Event.Idle` 单次有界 `BackgroundJob`（超时 120s、不重试、不轮询）、项目归档前检查点；无变化零消息零文件；`archive.ts` 归档前投递有界检查点 try/catch 不阻断；所有适配处带「【保留的定制 · 同步上游时不要丢】」注释
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`session/personal-memory-inject.test.ts` 断言 contributor 返回渲染段落、无条目/目录缺失不输出且不报错、读取失败不阻塞、system 数组中位置固定；实现 `system.ts` 接线跑绿。
    2. 写红：`session/personal-memory-prompt.test.ts` 断言记住短语命中追加固定提示行并写 `rememberActive=true`、下一条普通消息置假、每 N 回合检查点追加一次并推进 `lastCheckpointTurn`；实现 `prompt.ts` + `session-state.ts` 跑绿。
    3. 写红：`session/personal-memory-processor.test.ts` 断言 `text-end` 剥离标记且落盘文本不含标记、写入 assistant 消息级 `applyHints`、偏好 off 不写但仍剥离、每会话/当天过滤、`toModelMessagesEffect` 下一轮请求不含 `oh_personal_memory` 字段与标记文本；实现 `processor.ts` 接线跑绿。
    4. 写红：`triggers.test.ts` 断言记住短语表逐条、回合检查点、Idle 单次有界任务（超时/失败不重试）、无变化零消息零文件；实现 `triggers.ts` 跑绿。
    5. 写红：`archive.ts` 归档前检查点被调用一次且失败不阻断归档；实现最小接线跑绿。
    6. 变异验证：临时把标记剥离移到 `updatePart` 之后或不写 `rememberActive`，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/session/personal-memory-*.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

**Checkpoint**: US3 与 US5 的会话侧注入、触发、标记协议可独立验证。

---

## Phase 6: User Story 4 - 资料按需检索 (Priority: P1)

**Goal**: 模型可按需调用三个查询工具获取个人资料，不自动召回、不泄露内部数据、严格受限并共享单会话预算。

**Independent Test**: 工具夹具验证 `memory_search` 仅资料 4 类 active 兼容条目、字段固定、摘要 ≤150、总长 ≤1000、K≤10、未变短语；`memory_get` 仅允许资料类有效兼容条目且统一 `not_found`、总长 ≤2000、未变短语；`work_footprint_summary` 关开关 `disabled`、开 ≤300 字；三工具共享累计 ≤6000 字并在超限时截断/耗尽；`memory_propose` 上限/计数/去重/非事实闸/返回不回显正文；四工具在 registry 注册且工具描述含按需与不存事实提示。

### T013 [US4] 单会话预算与检索/读取核心

- [ ] T013 [US4] 实现单会话检索预算、`memory_search` 与 `memory_get` 领域逻辑，文件：`packages/opencode/src/personal-memory/{budget,search,get}.ts`、`packages/opencode/test/personal-memory/{budget,search,get}.test.ts`
  - **入参**：`contracts/tools.md` C-TOOL-0/1/2、FR-030..034、T001 作用域兼容判定、T003 索引/存储、T012 的 `session-state`
  - **出参**：`budget.ts` 三工具共享按 `sessionID` 累计实际返回字符数 ≤ `OPENHIVE_PERSONAL_MEMORY_SESSION_SEARCH_BUDGET`（6000），`remaining<=0` 立即返回 `budget_exhausted`（不返回正文不增计数），候选超 `remaining` 时截断后正文连同尾部预算说明总长 ≤ `remaining`，放不下则直接 `budget_exhausted`，截断后 `used=budget`；`search.ts` 仅资料 4 类 active 作用域兼容条目、关键词不区分大小写包含匹配（多词任一命中、按命中数与标题命中排序：得分降序→`updated_at` 降序→`id` 升序）、K 默认 5 硬上限 10、输出字段仅 `id/title/kind/scope/summary/updated_at`、`summary` ≤150、返回总长 ≤1000 尾部整条截断并附 `total/truncated`、同会话同 `query/kind/scope` 且 `_index.version` 未变返回「结果未变，见前次」+ `ids`、空结果 0 条不泄密；`get.ts` 仅资料类 active 兼容条目、统一 `not_found`（含 `rules/`/待确认/归档/其他用户/不存在）、输出总长 ≤2000（保持字段完整必要则置 `truncated:true`）、同会话重复同 id 且 `updated_at` 未变返回「未变化，见前文」
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`budget.test.ts` 断言累计、`budget_exhausted`、截断后总长（含预算说明）≤ `remaining`、截断即耗尽、不写会话消息；实现 `budget.ts` 跑绿。
    2. 写红：`search.test.ts` 断言只含资料 4 类 active 兼容作用域、不含 `rules/`/待确认/归档/停用、排序确定性、K 默认 5 上限 10、摘要 ≤150；实现匹配与排序跑绿。
    3. 写红：总长 ≤1000 尾部截断与 `total/truncated`、空结果 0 条、同条件未变短语与版本变化重新返回；实现跑绿。
    4. 写红：`get.test.ts` 断言不可见与不存在同一 `not_found`、总长 ≤2000、未变短语、不输出 `source/ref`；实现跑绿。
    5. 变异验证：临时去掉预算截断或允许 `memory_get` 读 `rules/`，对应测试必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/budget.test.ts test/personal-memory/search.test.ts test/personal-memory/get.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

### T014 [US4] 四个内置工具与注册

- [ ] T014 [US4] 实现并注册四个内置工具（`memory_search`/`memory_get`/`memory_propose`/`work_footprint_summary`），文件：`packages/opencode/src/tool/personal-memory.ts`、`packages/opencode/src/tool/registry.ts`、`packages/opencode/test/tool/personal-memory*.test.ts`
  - **入参**：`contracts/tools.md` C-TOOL-0..5、`contracts/http-api.md` 错误码总表、`data-model.md` §6、FR-012..018/030..034/047、T004–T006 领域库、T012 `session-state`、T013 `budget/search/get`、T016 计划中的 `footprint` 接口（先以接口占位/函数签名对接，在 T016 补齐实现）、现有 `tool/registry.ts` 的 `Tool.define`/`Tool.init`/`builtin` 注册模式、`User.Service`
  - **出参**：四个 `Tool.define` 工具，身份只取 `User.Service` + 实例目录，无则 `{ok:false,code:"unauthenticated"}` 且不写文件，绝不接受模型传入 userId/路径、不读 `session.metadata` 当身份；`memory_search`/`memory_get` 委托 T013 并执行预算、校验 `query` 1–200 字、`kind` 非资料类 `bad_request`、`scope` 精确过滤、未变检测；`memory_propose` 执行顺序：① 读 `proposeCalls`，`>=3` 返回 `session_limit_reached` 不接收不保存，否则立即 `proposeCalls+=1` 并写回元数据（后续被拒同样计数）；② fingerprint 去重返回 `{ok:true,deduped:true,state,message:"已有相同的提议"}`（不新增文件/不弹卡/不写新审计）；③ 非事实闸（确定性扫描 + 模型判定；`blocked` 不入 `_inbox` 返回 `non_fact_blocked` 含固定改写提示；`deterministicHits` 只记类型名）；④ 三问必填 `kind_reason/applicable_when/not_applicable_when` 与 `title/body` 长度、`target_entry_id` 校验；⑤ 写入 `_inbox/` 自动补 `project_id`/`pre_approved`（=`rememberActive`）/`message_id`/`session_id`/`state:"pending"`/`created_at`/`check_result`，写审计 `personal_memory.propose`；⑥ `card` 公式在领域库单一函数实现：`card = (proposeCalls_after <= 2) && (preApproved || (cardsShown < CARDS_PER_SESSION && rejectStreak < 2))`，仅 `card && !preApproved` 时 `cardsShown+=1`，第 3 次调用仍入 `_inbox` 但 `card=false`；返回只含 `proposal_id/state/card`，绝不回显标题正文；`work_footprint_summary` 无入参，偏好 off → `{ok:false,code:"disabled"}` 不计预算，on → 委托 `footprint.ts` 返回 ≤300 字聚合（无明细），计入预算；所有工具失败返回结构化 `{ok:false,code,message}` 不抛未捕获异常、日志不记正文；工具描述包含用途、按需调用（`memory_search`/`memory_get` 禁止每轮）、不用于保存案件事实（`memory_propose`）、只返回聚合（`work_footprint_summary`）；`registry.ts` 加 `import`、`Tool.init` 与 `builtin` 4 项（带保留定制注释），不新增 RBAC 资源/权限行
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`tool/personal-memory-search-get.test.ts` 断言字段/上限/未变/预算/统一 `not_found`/无身份 `unauthenticated` 不写文件/工具描述含按需提示；实现 search/get 工具跑绿。
    2. 写红：`tool/personal-memory-propose.test.ts` 断言调用上限与第 3 次不弹卡、`proposeCalls` 在通过上限检查后立即计入、fingerprint 去重（仍计次）、非事实闸拒绝不入 `_inbox` 且提示文案固定、三问必填 `bad_request`、`pre_approved/project_id/message_id` 自动补齐、返回仅 `proposal_id/state/card`；实现 propose 工具跑绿。
    3. 写红：`card` 公式逐项（前 2 次、第 3 次、用户主动「记住」不受 2 张卡与连续拒绝限制且不累加 `cardsShown`/`rejectStreak`、连续 2 次「不要」后 AI 主动提议 `card=false`）；实现领域库单一公式并接入跑绿。
    4. 写红：`tool/personal-memory-footprint.test.ts` 断言 off→`disabled` 不计预算、on→≤300 字无明细且计入预算、达上限 `budget_exhausted`；实现工具（对接 `footprint.ts` 接口；若 T016 未完成，用最小桩接口并在 T016 后回跑本用例）跑绿。
    5. 写红：`tool/personal-memory-registry.test.ts` 断言 registry 列出 4 工具、默认可见、描述固定要点、日志不含正文、异常不崩溃；实现 `registry.ts` 接线跑绿。
    6. 变异验证：临时让 `proposeCalls` 只在成功时计数或让工具返回回显标题，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/tool/personal-memory*.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

**Checkpoint**: US4（及 US2/US5/US10 的工具侧约束）可独立验证。

---

## Phase 7: User Story 8 - 隐私、个人权利与审计留痕 (Priority: P1)

**Goal**: 目录位于用户级路径，导出 zip/markdown 可用，导入先校验后整目录替换并可回滚，失败/取消零改动，导入审计不含正文，任何路径不把个人记忆内容发往部署环境外。

**Independent Test**: 导出 zip 含 `manifest.json`（版本、计数、逐文件 sha256）与整目录，markdown 为只读阅读版；`validate` 拒绝非法路径/zip slip/超限额/非法 frontmatter；`commit` 前校验失败与取消目录字节不变；确认后生成回滚点、原子替换、失败恢复旧目录、写 `personal_memory.update`（`change_type:"import"`、`targetType:"personal_memory_import"`、`targetId: importId`、`detail` 仅 counts+rollback_id）；导出不写审计。

### T015 [US8] 导出/导入与路由

- [ ] T015 [P] [US8] 实现导出/导入领域模块与端点（zip/markdown、manifest、validate/commit、回滚点与审计），文件：`packages/opencode/src/personal-memory/export-import.ts`、`packages/opencode/src/server/openhive/personal-memory.ts`、`packages/opencode/test/personal-memory/export-import.test.ts`、`packages/opencode/test/server/openhive-personal-memory-export-import.test.ts`
  - **入参**：`contracts/storage-format.md` C-STORAGE-6/7、`contracts/http-api.md` export/import 端点与错误码（`invalid_export`、`import_expired`、`too_large`、`bad_request`、`read_failed`/`write_failed`）、`contracts/audit-preferences.md` C-AUDIT-1、FR-051..053/060、T003 存储/索引、T004 审计适配、T007 路由文件与错误信封模式
  - **出参**：`GET /export?format=zip|markdown`（只读、不写审计）：zip 含 `manifest.json`（版本、计数、条目/文件、逐文件 sha256）与 `personal-memory/` 整目录，markdown 为阅读版且标记不可导入；`POST /import/validate`：白名单路径、zip slip 防护、限额默认 50MB/5000 文件/2MB 单文件/5000 条目（可配环境变量）、frontmatter/闭集/长度校验、manifest 与 sha256 核对，返回摘要与 warnings、`importId`/过期信息，失败 `invalid_export`；`POST /import/commit`：重新校验，回滚点 `{root}/{userId}/.openhive/personal-memory-rollback/<YYYYMMDD-HHmmss>/` 保留最近 3 份，新内容解压到 `personalMemoryDir` 同父临时目录并重建索引，旧目录改名临时备份，新目录 `rename` 为 `personalMemoryDir`，清理临时备份；任一步失败恢复旧目录并清理临时目录；校验失败/取消/过期零改动；写审计 `personal_memory.update`（`change_type:"import"`、`targetType:"personal_memory_import"`、`targetId:importId`、`detail` 只含 `change_type/counts/rollback_id`，不含正文）；`personal-memory.ts` 增加 export/import 路由（不注册任何第二期端点）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`export-import.test.ts` 导出 zip 结构/manifest/sha256 可独立校验、markdown 不可导入、导出过程零审计写入；实现导出跑绿。
    2. 写红：validate 覆盖合法包、非法路径/zip slip、超限（大小/文件数/单文件/条目数）、manifest 不匹配、非法 frontmatter/未知 kind/超长、过期 `import_expired`、失败 `invalid_export`；实现 validate 跑绿。
    3. 写红：commit 成功路径断言回滚点目录与保留 3 份、同父临时目录、索引重建、审计 detail 字段白名单；实现 commit 跑绿。
    4. 写红：故障注入各阶段（改名失败/索引失败/解压中断）断言旧目录恢复、临时目录清理、无半成品；校验失败与未确认零改动；实现回滚跑绿。
    5. 写红：`openhive-personal-memory-export-import.test.ts` 端点契约（401、format 非法、validate→commit 两步、错误码与中文文案、跨用户不可见）；实现路由跑绿。
    6. 变异验证：临时去掉 zip slip 校验或失败恢复分支，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/export-import.test.ts test/server/openhive-personal-memory-export-import.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

## Phase 8: User Story 10 - 工作足迹/整理/体检 (Priority: P1)

**Goal**: 工作足迹 12 个月聚合（过滤专名/金额、更早年度折叠、可关闭、不落条目）；整理 ≤5 条四类建议（铁律/人设不降级、只建议不自动改）；体检六类问题只报告不修复；对应 HTTP 端点可用。

**Independent Test**: 夹具验证 footprint 仅月/项目类型/时间范围/文档类型数量，关闭偏好后返回空且不落条目；tidy 输出 ≤5 条四类带理由且磁盘零变更、无铁律/人设降级建议；checkup 六类问题各检出且无问题明确返回、磁盘零变更；路由返回正确。

### T016 [US10] 工作足迹/整理/体检领域与路由

- [ ] T016 [US10] 实现工作足迹、整理建议、体检报告领域模块与路由，文件：`packages/opencode/src/personal-memory/{footprint,tidy,checkup}.ts`、`packages/opencode/src/server/openhive/personal-memory.ts`、`packages/opencode/test/personal-memory/{footprint,tidy,checkup}.test.ts`、`packages/opencode/test/server/openhive-personal-memory-us10.test.ts`
  - **入参**：`contracts/http-api.md` tidy/checkup/footprint 端点、`data-model.md` §9、FR-046..050、T001 偏好/场景、T003 存储/索引、T004 条目、T007 路由文件
  - **出参**：`footprint.ts` 从 `auth.project_meta.type` 与现有项目/会话/文档聚合近 12 个月（更早年度折叠），只保留月份/项目类型/时间范围/文档类型与数量，过滤案件名/项目名/人名/金额/路径，账号偏好 `personalMemory.workFootprint==="off"` 立即停止派生返回空，≤300 字聚合摘要导出给工具复用，不落条目/不进索引/不进注入；`tidy.ts` 最多 5 条建议，四类（合并近似/降级作用域/停用归档/修正矛盾）每条带理由，铁律（`iron_rule`）与人设（`persona`）不参与自动降级建议，只读不改盘；`checkup.ts` 六类问题（断链 `supersedes`、无效场景标签、指向已归档项目、缺来源、超预算常驻、重复标题），只报告不修复，无问题明确返回；`personal-memory.ts` 增加 `POST /tidy/suggest`、`GET /checkup`、`GET /footprint` 路由并接审计/偏好读取
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`footprint.test.ts` 断言 12 个月聚合、专名/金额过滤、更早年度折叠、开关 off 空结果、无落盘、摘要 ≤300 字；实现 `footprint.ts` 跑绿。
    2. 写红：`tidy.test.ts` 断言 ≤5 条、四类、每条理由、铁律/人设不出现降级建议、零写盘；实现 `tidy.ts` 跑绿。
    3. 写红：`checkup.test.ts` 六类问题逐类夹具检出、合法数据返回无问题、只报告不改盘；实现 `checkup.ts` 跑绿。
    4. 写红：`openhive-personal-memory-us10.test.ts` 三个端点契约、错误码、跨用户不可见、偏好 off 行为；实现路由跑绿。
    5. 回跑 T014 的 `work_footprint_summary` 用例确认与 `footprint.ts` 对接全绿；变异验证：临时让 tidy 给出铁律降级建议或让 footprint 输出项目名，对应用例必须红，记录后还原。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/personal-memory/footprint.test.ts test/personal-memory/tidy.test.ts test/personal-memory/checkup.test.ts test/server/openhive-personal-memory-us10.test.ts test/tool/personal-memory*.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

---

## Phase 9: User Story 9 - 我的记忆页与会话 UI（页面辅助组件）(Priority: P1)

**Goal**: 待确认区、工作足迹、整理面板、体检报告、导入对话框可用，读取失败态一致，无新全屏模态、复用既有 026 面板/导入弹窗模式。

**Independent Test**: 组件测试断言待确认区确认/改一改/只留本项目/不要无默认与本地状态；足迹折叠条/时间线/关闭开关；整理 ≤5 条且确认后走既有条目接口；体检六类报告与「没有发现问题」；导入校验摘要 + 二次确认；读取失败显示「读取失败」而非 0。

### T017 [US9] 页面辅助组件

- [ ] T017 [P] [US9] 实现待确认区、工作足迹、整理面板、体检报告与导入对话框组件，文件：`packages/app/src/personal-memory/{memory-pending,memory-footprint,memory-tidy-panel,memory-checkup,memory-import-dialog}.tsx`、`packages/app/src/personal-memory/{memory-pending,memory-footprint,memory-tidy-panel,memory-checkup,memory-import-dialog}.test.tsx`、`packages/app/src/workspace/workspace-entry.tsx`
  - **入参**：`contracts/ui.md` C-UI-3/7/8/9、`contracts/http-api.md` pending/tidy/checkup/footprint/import 端点、FR-044..050/052、T008 的 `memory-copy.ts`/`memory-api.ts`、T015/T016 路由、现有 026 面板模式与既有导入弹窗模式
  - **出参**：`MemoryPending` 待确认区（不催办、不倒计时、无默认、操作后 ≤20 字状态）；`MemoryFootprint` 折叠条 + 时间线 + 关闭开关（关闭即写偏好并停展示，无明细项目名/人名/金额）；`MemoryTidyPanel` ≤5 条四类建议带理由、确认后调用既有条目接口并刷新，只建议不自动改；`MemoryCheckup` 六类报告与「没有发现问题」；`MemoryImportDialog` 复用既有导入弹窗样式（不新造全屏模态）：选包 → `validate` 摘要与 warning → 二次确认 → `commit` → 展示回滚点；读取失败统一「读取失败」；`workspace-entry.tsx` 在 `personal-memory` 视图按入口挂载这些辅助视图（保留定制注释）
  - **微步骤（每条 2–5 分钟）**：
    1. 写红：`memory-pending.test.tsx` 断言无默认、不催办、四动作与状态文案；实现组件跑绿。
    2. 写红：`memory-footprint.test.tsx` 断言折叠条/时间线/关闭开关调用偏好接口并停展示、无敏感明细；实现跑绿。
    3. 写红：`memory-tidy-panel.test.tsx` 断言 ≤5 条、四类、理由、确认走既有条目接口、无自动保存；实现跑绿。
    4. 写红：`memory-checkup.test.tsx` 与 `memory-import-dialog.test.tsx` 断言六类报告/无问题文案/校验摘要/二次确认前不调 commit/失败不改展示；实现跑绿。
    5. 接入 `workspace-entry.tsx` 并跑现有模块目录不变量测试；变异验证：临时让导入跳过二次确认或让读取失败显示 0，用例必须红（存在性断言用布尔比较），记录后还原。
  - **验证**：
    - `cd packages/app && timeout 300 bun test src/personal-memory/memory-pending.test.tsx src/personal-memory/memory-footprint.test.tsx src/personal-memory/memory-tidy-panel.test.tsx src/personal-memory/memory-checkup.test.tsx src/personal-memory/memory-import-dialog.test.tsx src/openhive-module-dirs.test.ts`
    - 实得输出：待实现期填写（当前未跑）。

**Checkpoint**: US9 全部页面与会话 UI 可独立验证。

---

## Phase 10: Polish（US7 仿真、追溯性、隐私审计与收尾验收）

**Purpose**: 跨切面验收与门禁，确保长期上下文不膨胀、FR 全覆盖、隐私/审计/权限契约成立、无外部发送、上游 diff 受控、缺口如实记录。

### T018 长会话仿真、追溯性与收尾验收

- [ ] T018 完成 100 回合长会话仿真、FR 追溯性转绿、隐私/审计/权限静态验收、门禁与缺口记录，文件：`packages/opencode/test/session/personal-memory-long-session.test.ts`、`packages/opencode/test/server/openhive-personal-memory-traceability.test.ts`、`docs/superpowers/specs/027-personal-memory/quickstart.md`（证据缺口更新，不改需求口径）
  - **入参**：`plan.md` §7.15 与测试策略、`spec.md` FR-001..060 与 TDD-001..010、`quickstart.md` §3/§4、T001–T017 全部实现与测试
  - **出参**：100 回合仿真用例转绿（每回合注入 ≤1500 字/≤30 条；会话消息历史无卡片/提示/待确认内容与 `oh_personal_memory` 回流；单会话工具返回累计 ≤6000 字；`memory_propose` 调用封顶；100 条待确认不进 system；日志无正文）；`openhive-personal-memory-traceability.test.ts` 转绿（FR-001..060 每条至少命中一条含 `FR-NNN` 的测试标题；FR-054..059 第二期项以「v1 不提供 / 路由未注册 / 无 `_promotions.json` 写入」断言覆盖）；隐私/审计/权限验收（跨用户隔离、管理员无正文查看路径、审计闭集 7 动作且 detail 无正文、FR-052 三条隐私承诺、FR-060 静态检查业务代码无外发调用与不调真实模型）；`bun run lint`、`bun run typecheck` 与受影响 package 全量测试通过；`git diff --stat bun.lock` 为空（或仅有意新增）；`quickstart.md` 更新实现期实际测试证据与未跑缺口表（真栈/真实模型人工冒烟未执行则明确列「未跑」，不得写成已通过）
  - **微步骤（每条 2–5 分钟）**：
    1. 写 100 回合仿真测试（确定性桩、脱敏夹具、可控时钟/循环有界），先跑并记录；若失败先补会红用例再最小修复转绿（不修改测试来迁就实现）。
    2. 跑 `openhive-personal-memory-traceability.test.ts`，补齐缺失的 `FR-NNN` 标题或第二期「不提供」断言，使其转绿。
    3. 增加隐私与审计验收用例：跨用户、管理员无路径、审计 7 动作 detail 白名单、三条隐私承诺文案逐字；以及静态检查（扫描 `personal-memory` 与相关路由/工具不得出现向部署环境外发送的调用路径、不得使用真实模型除非显式注入）。
    4. 关键契约变异验证（预算截断/标记剥离/非事实闸/保留名防遮蔽/注入字节稳定/导入失败现有不变），逐项拆掉实现确认对应用例变红，记录红用例清单后还原。
    5. 门禁：仓库根跑 `timeout 600 bun run lint`、`timeout 600 bun run typecheck`；按受影响 package 跑本清单各验证命令；检查 `git diff --stat bun.lock` 与 `git diff --stat` 只含预期文件（最小上游 diff 清单）。
    6. 更新 `quickstart.md` 的「实现期证据 / 缺口」节：记录实际命令输出摘要；真栈与真实模型人工冒烟（quickstart §4）若未执行，明确列缺口与原因。
  - **验证**：
    - `cd packages/opencode && timeout 300 bun test test/session/personal-memory-long-session.test.ts test/server/openhive-personal-memory-traceability.test.ts`
    - `cd D:/project/study/openhive/openhive && timeout 600 bun run lint && timeout 600 bun run typecheck && git diff --stat bun.lock`
    - 实得输出：待实现期填写（当前未跑）。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 Setup（T001–T002）**：无前置；T002 依赖 T001 的 `RESERVED_SKILL_NAMES`（`packages/core/src/skill/reserved.ts`）。可先串行完成再进入 Foundational。
- **Phase 2 Foundational（T003–T006）**：依赖 T001（常量/身份/路径/类型/审计/偏好）；内部顺序 T003 → T004 → T005/T006（T004 依赖 T003；T005 依赖 T003+T004；T006 依赖 T001/T003 常量与类型）。全部完成才进入各用户故事实现。
- **Phase 3 US1（T007–T009）**：T007 依赖 T003–T006；T008 依赖 T007 契约（也可先按 `contracts/http-api.md` 并行写组件）；T009 依赖 T008 与 `contracts/ui.md`。
- **Phase 4 US2/US6（T010）**：依赖 T008（`memory-copy`/`memory-api`）与 T009（挂载位置）。
- **Phase 5 US3/US5（T011–T012）**：T011 依赖 T001/T003/T004；T012 依赖 T011 + T005/T006（触发/状态机/闸）。
- **Phase 6 US4（T013–T014）**：T013 依赖 T003/T004/T011（缓存接口）/T012（`session-state`）；T014 依赖 T013 + T005/T006 + T016 的 `footprint` 接口（可先用接口桩，T016 后回跑）。
- **Phase 7 US8（T015）**：依赖 T004/T007（路由文件与错误信封）。
- **Phase 8 US10（T016）**：依赖 T004/T007（路由文件）；与 T015 共享 `personal-memory.ts`，应在 T015 之后串行改同一文件。
- **Phase 9 US9（T017）**：依赖 T008（`memory-copy`/`memory-api`）、T015（导入端点）、T016（足迹/整理/体检端点）。
- **Phase 10 Polish（T018）**：依赖 T001–T017 全部完成。

### User Story Dependencies

- US1 是 MVP 基础闭环（显式维护 + 页面 + 入口），建议最先交付。
- US2/US6 依赖 US1 的页面基础组件与 US3 的会话挂载位置（T010 可在 T009 后并行于 T011 先行完成组件部分，联调需 T012 的元数据）。
- US3/US5 依赖 Foundational 的存储与提议/闸，会话接线依赖 T011；US4 依赖 US3 的缓存旁路与会话元数据；US7 是跨切面，由 T018 集中验证。
- US8 导出/导入依赖 US1 的存储与路由；US10 依赖 US1 路由；US9 页面辅助组件依赖 US1/US8/US10 的端点契约。

### Within Each User Story

1. 先写红用例并记录实得失败（不跳过、不写「已通过」）。
2. 最小实现转绿（单一职责文件，禁止顺手重构无关代码）。
3. 变异验证：拆掉关键守卫/分支，对应用例必须红。
4. 跑本任务「验证」命令并记录实际输出；涉及既有文件的适配必须确认改动带「【保留的定制 · 同步上游时不要丢】」注释且 diff 最小。
5. 完成后才进入该故事的下一个任务。

### Parallel Opportunities

- **T010（`packages/app` 会话内 UI）与 T011（`packages/opencode` 注入/缓存/标记）**：不同 package、不同文件、无相互依赖（T010 只依赖 T008/T009），可并行。
- **T015（导出/导入后端）与 T013/T014（预算/检索/工具）**：不同文件、无相互依赖（T015 只依赖 T004/T007），可并行；但 T016 与 T015 同改 `server/openhive/personal-memory.ts`，须串行。
- **T017（前端辅助组件）与 T016（后端 US10 领域/路由）**：不同 package，可按已定契约先行组件开发，联调在 T016 路由完成后进行。
- Setup/Foundational 内部无真正并行（T001→T002、T003→T004→T005/T006），不要强行并行以免常量/类型漂移。

### Parallel Example: T010 与 T011

```bash
# 窗口 A：前端会话内 UI（T010）
cd packages/app && timeout 300 bun test src/personal-memory/memory-confirm-card.test.tsx \
  src/personal-memory/memory-conflict-card.test.tsx \
  src/personal-memory/memory-apply-hint.test.tsx \
  src/personal-memory/memory-alert-entry.test.tsx \
  src/ai-session/session-panel.test.tsx

# 窗口 B：后端注入/缓存/标记（T011）
cd packages/opencode && timeout 300 bun test test/personal-memory/inject.test.ts \
  test/personal-memory/inject-cache.test.ts test/personal-memory/marker.test.ts
```

### Parallel Example: T015 与 T013/T014

```bash
# 窗口 A：导出/导入（T015）
cd packages/opencode && timeout 300 bun test test/personal-memory/export-import.test.ts \
  test/server/openhive-personal-memory-export-import.test.ts

# 窗口 B：预算/检索/读取与四工具（T013/T014）
cd packages/opencode && timeout 300 bun test test/personal-memory/budget.test.ts \
  test/personal-memory/search.test.ts test/personal-memory/get.test.ts \
  test/tool/personal-memory*.test.ts
```

---

## Implementation Strategy

### MVP First（按故事增量交付）

1. 完成 Phase 1 Setup（T001–T002）与 Phase 2 Foundational（T003–T006）：共享契约、系统 skill、存储/条目/提议/冲突/非事实闸全部可单测。
2. 完成 Phase 3 US1（T007–T009）：显式维护闭环（HTTP + 页面 + 入口 + 主题），形成可独立验收的第一个增量。
3. 依次交付 US2/US6（T010）、US3/US5（T011–T012）、US4（T013–T014）、US8（T015）、US10（T016）、US9 辅助 UI（T017）。
4. 最后执行 T018：100 回合仿真、FR 追溯性、隐私/审计/权限验收、lint/typecheck/锁文件核查、quickstart 证据与缺口表。

### Incremental Delivery

- 每个任务（T0xx）独立提交，提交信息注明命中的 LEARNINGS 条目号与「保留的定制」范围；不混合重构与新功能。
- 每个 Phase 末尾对照「独立测试」判据自测，未通过不进入下一 Phase。
- 任何缺陷回归先补会红的用例（TDD-010），再修复；模型判定始终走确定性桩，真栈/真实模型只做 quickstart §4 人工冒烟并如实记缺口。
- 不实现、不注册、不产生数据的第二期项（US11–US13：管理员查看、提升、批量确认、平台定时备份、冲突清单页、`review_at` 提醒）在 T018 以「v1 不提供」断言锁定。

---

## Notes

- 任务格式：全部任务行为 `- [ ] Txxx [P?] [USx?] 描述 + 精确文件路径`；Setup / Foundational / Polish 无 `[USx]`；用户故事阶段任务带对应 `[USx]`。
- 测试命令必须在受影响 package 目录内执行并带 `timeout`；根目录 `bun test` 被禁止。
- 组件存在性断言用布尔比较（如 `expect(el === null).toBe(true)`），避免 `#013-12` 的 `toBeNull()` 假绿；先立「元素在文档里」前提。
- 同一前提单一出处（`#002-06`）：9 类闭集、作用域兼容、常驻预算、`card` 公式、固定注入文本、固定短语均只定义一次；前端/后端不得各写一套判定。
- 上游 diff 纪律：所有既有文件适配仅做「加」式最小改动，并加「【保留的定制 · 同步上游时不要丢】」注释；不手改 `colors.css` 与 `oc-2.json`（运行脚本生成）；不新增迁移、不新增表/账号/权限资源、不新增第三方依赖。
- 隐私红线：案件事实/证据/业务数据永不进入个人记忆（任何 scope 都拒绝）；不把个人记忆内容发送出部署环境；测试夹具脱敏、不联网、不调真实模型；日志只记 id/长度/错误码，不记正文/标题/来源。
- 当前状态：本文件为 `/speckit-tasks` 产物；本阶段**未改任何源码、未运行任何测试、未 commit/push**。实现期请逐项勾选并把「实得输出」替换为实际命令输出；未跑的命令如实写「未跑」。
