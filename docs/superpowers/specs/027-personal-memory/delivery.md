# 027「个人记忆」交付说明（feat/027-personal-memory）

> 基线：`fafa6d9057`（multi-tenant）→ HEAD `4d85bd1a7d`，40 个提交。
> 范围：027 MVP（US1–US10、FR-001..FR-052 实际实现；FR-053..FR-059 仅预留契约，未注册第二期端点、未写 `_promotions.json`）。
> 本文件记录本次开发的主要交付、功能实现详情、验证结果与已知遗留缺口。

## 1. 主要交付

### 1.1 后端领域层（`packages/opencode/src/personal-memory/`，37 个模块）

- **存储与索引**：frontmatter 解析/序列化、原子文件存储、文件真相与 `_index/` 索引底座、路径与归属（`paths.ts`、`storage.ts`、`index-store.ts`、`transaction.ts`）。
- **条目与作用域**：条目 CRUD、`global` / `scenario:<tag>` / `project:<id>` 作用域、常驻使用量与预算（`entries.ts`、`budget.ts`、`resident-usage.ts`、`scenario.ts`）。
- **提议与冲突**：提议收件箱、四动作落盘、fingerprint 去重、冲突四选一（`proposals.ts`、`proposal-store.ts`、`proposal-support.ts`、`conflicts.ts`、`propose-flow.ts`、`actions.ts`）。
- **非事实前置闸**：确定性扫描 + 模型判定接缝，fail-closed；`judge.ts` / `judge-ai.ts` / `gates.ts` / `known-names.ts`。
- **注入与检索**：常驻注入渲染、注入缓存（按指纹失效、TOCTOU 防护、旁路桶上限）、生效提示标记、单会话预算、检索/读取核心（`inject.ts`、`inject-cache.ts`、`marker.ts`、`search.ts`、`get.ts`、`session-state.ts`）。
- **触发与检查点**：Idle/归档检查点真实 worker（`checkpoint-worker.ts`、`triggers.ts`、`model.ts`），替换 noop 默认接线。
- **数据权利与审计**：导出/导入（zip + markdown、回滚点、50MB 上限、故障注入回滚）、审计适配与白名单（`export-import.ts`、`audit-adapter.ts`）。
- **工作足迹/整理/体检**：`footprint.ts`、`tidy.ts`、`checkup.ts`。
- **常量/类型/身份**：`constants.ts`、`types.ts`、`identity.ts`、`frontmatter.ts`。

### 1.2 服务端与工具接线

- `packages/opencode/src/server/openhive/personal-memory.ts`：核心 HTTP 路由（条目、提议、冲突、偏好、导入导出、整理、体检、足迹等），挂载于 `httpapi/server.ts`。
- 平台集成：`archive.ts`（归档前检查点、读写上下文）、`governance-projects.ts`、`assets.ts`（系统 skill 保留名）、`preferences.ts`（偏好校验）、`handlers/session.ts`（删除会话清理注入缓存）。
- 会话接线：`session/processor.ts`、`session/prompt.ts`、`session/system.ts`（常驻注入、触发检查点、上下文传递）。
- 工具与技能：`tool/personal-memory.ts`（4 个内置工具：propose / search / get / card-ish，注册于 `tool/registry.ts`）；`skill/index.ts` 内置系统 `personal-memory` skill；`skills/personal-memory/**` 文案；`core/skill/reserved.ts` 保留名防遮蔽。
- 模型统一入口：`case-extract-ai.ts` 复用现有模型出口；`schema/v1/session.ts` 增加可选 `metadata`。
- 多租户偏好：`auth/preference.ts`、`auth/audit.ts`、`auth/workspace.ts` 扩展个人记忆偏好键与审计动作。

### 1.3 前端（`packages/app/src/personal-memory/`，18 个组件/模块 + 入口接线）

- 三段式页面：`memory-nav.tsx`、`memory-center.tsx`、`memory-card.tsx`、`memory-form.tsx`；入口 `workspace-entry.tsx`，头像菜单入口 `topbar/menu.ts`。
- 会话内体验：`ai-session/session-panel.tsx`（挂载确认卡/冲突卡/生效提示/提醒行，只读）、`ai-session-slot.tsx`、`projection-module.tsx`。
- 辅助视图：`memory-pending.tsx`、`memory-conflict-card.tsx`、`memory-confirm-card.tsx`、`memory-checkup.tsx`、`memory-tidy-panel.tsx`、`memory-footprint.tsx`、`memory-import-dialog.tsx`、`memory-alert-entry*.tsx`、`memory-apply-hint.tsx`。
- 客户端/控制器：`memory-api.ts`（三态客户端、AbortSignal）、`memory-controller.ts`、`memory-copy.ts`。
- 主题：`packages/ui/src/theme/themes/oc-2.json`、`packages/ui/src/v2/styles/theme.css`（个人记忆琥珀/金色体系）。

### 1.4 文档与测试

- Spec 全套：`docs/superpowers/specs/027-personal-memory/{spec,plan,tasks,quickstart,data-model,research}.md` + `contracts/`（http-api、storage-format、injection、tools、audit-preferences、ui）。
- 79 个测试文件（opencode 49 / app 26 / auth 3 / core 1）+ 1 个夹具 `export-import-fixture.ts`。
- 长会话仿真、FR 追溯性测试、验收测试（含静态守卫、隐私边界、回滚与并发用例）。

## 2. 功能实现详情（按任务）

| 任务 | 主要交付与实现 |
|---|---|
| T001 | 共享层契约、偏好键/值校验、领域常量、身份与路径、场景/作用域基础；保留名基础。 |
| T002 | 系统内置 `personal-memory` skill、保留名防遮蔽及测试。 |
| T003 | frontmatter 解析、原子存储、索引结构校验、索引读改写串行化。 |
| T004 | 条目 CRUD、常驻预算、写入校验、审计适配；提交后审计延迟与操作人兜底。 |
| T005 | 提议收件箱、确认/拒绝/编辑/更正四动作、冲突四选一、并发去重合并。 |
| T006 | 非事实前置闸：确定性扫描 + 模型判定接缝；三问字段强制、判定理由有界脱敏、闸门调用统一。 |
| T007 | 核心 HTTP 出口（条目/提议/冲突/偏好/体检/足迹/整理/导入导出），409 用量与时间戳对齐。 |
| T008 | 前端核心组件、固定文案、三态 API 客户端、控制器。 |
| T009 / T009b | 头像菜单入口、三段式视图、琥珀主题；页面接入真实 API 控制器。 |
| T010 | 会话内确认卡/冲突卡/生效提示/提醒行，挂载 SessionTurn；对象稳定与作用域定位修复。 |
| T011 | 常驻注入渲染、注入缓存（指纹失效、TOCTOU、旁路桶回收）、生效提示标记。 |
| T012 | 会话系统接线、元数据、触发检查点、处理器守卫、读取 fail-open。 |
| T013 | 单会话预算、检索/读取核心、上下文与权限过滤、预算超额路径。 |
| T014 | 4 个内置工具与注册、工具输入校验、调用计数与上限。 |
| T015 | 导出/导入（zip + markdown、manifest/counts/sha256、校验、回滚点、50MB 上限、并发锁、恢复语义）。 |
| T016 | 工作足迹、整理建议（确定性规则）、体检（预算/损坏条目/项目存在性）；修复共享目录归属、真实上下文体检、固定字段日志。 |
| T017 | 页面辅助组件（待确认/冲突/体检/整理/足迹/导入/提醒条/生效提示）、导入刷新、添加按钮切换修复。 |
| T014b | 真实 Idle/归档检查点 worker：确定性前置扫描 fail-closed、变更游标、有界 prompt、取消/超时透传、提议去重、成员归属与会话状态持久化；归档非阻塞投递。 |
| T018 | 长会话仿真、FR 追溯性（60 条）、验收测试（去注释静态扫描、如实静态标题、真实 app 行为测试引用）、quickstart 证据与缺口登记。 |
| fix wave | 写前非事实闸统一入口（手动与确认卡在副作用前拦截）、动态来源标签、路由契约与条目上下文加载、判定取消/超时 AbortSignal 与计次补偿、上游保留定制标记、会话删除缓存清理、固定日志字段与导入回滚等 minors。 |

## 3. 隐私与安全边界实现要点

- 个人层只装非事实内容；确定性 + 模型前置闸（fail-closed），已知缺口见 §5（导入/冲突解决尚未接入统一闸、手动写仅确定性扫描）。
- 所有流程本地/内网运行，不把个人记忆内容发往部署环境外；模型调用经既有统一出口，测试使用确定性桩/注入模型工厂，不联网、不调真实模型。
- 日志只记固定字段，不记正文/标题/来源/query；导入与回滚副作用前校验限额与路径（zip slip、白名单）。
- 文件归属判定使用 realpath/祖先回退；索引与存储写入串行化/事务辅助；删除/停用等操作留审计。

## 4. 验证结果（HEAD `4d85bd1a7d`，评审 D 实跑复现）

- opencode `test/personal-memory`：**524 pass / 0 fail / 8047 expects / 32 files**
- server 组（4 文件）：**57 pass / 0 fail / 1241 expects**；7 文件合计 71 pass / 1321 expects
- tool/skill/session 组（10 文件）：**63 pass / 0 fail / 7933 expects**
- app `src/personal-memory`（带的 browser 条件/preload）：**224 pass / 0 fail / 5529 expects / 16 files**
- archive checkpoint：4 pass；auth：29 pass / 1 既有 win32 skip；core：1 pass；ui brand-paint：18 pass
- typecheck：根 `bun run typecheck` 32/32（T018 报告）；D 复跑 opencode/auth/core/app 四包均 exit 0
- `bun.lock` 无改动；工作树干净；79 个变更测试无 `.skip/.todo/.only`

## 5. 已知遗留与审查发现（合并时尚未修复）

本分支收尾前已做四维全套代码评审（A 规格一致性、B TDD 真实性、C 功能链路、D 全局测试链路实跑），以下发现**未在本分支修复**，作为后续跟进项：

- **Critical**：
  1. 导入/冲突解决写入通道未接入非事实闸（`export-import.ts`、`conflicts.ts`）；
  2. 前端停用→启用 / 软删→找回 / 彻底删除链路未完整接线（`memory-controller.ts`、`workspace-entry.tsx`、`memory-center.tsx`）；
  3. 项目删除未将 `project:` 条目转停用保留 `_archive/`（FR-025，`archive.ts`）；
  4. FR-005 审计缺原始类别与最终类别字段（`audit-adapter.ts` 与 C-AUDIT-1/data-model 均需同步）；
  5. FR-048/C-API-4 整理建议无 `PersonalMemoryJudge.suggestTidy` 模型接缝（实现为 MVP 确定性，契约/规格未回写）；
  6. `session-panel.tsx` 注释含「冲突清单」触发 `conflict-surface.test.ts` 红灯（1 行注释即可修）。
- **Important**：手动写仅确定性扫描且 judge 缺三问字段；损坏条目页面提示缺失；导出 zip 根布局与契约偏差；检索/读取 stats 未累加；冲突视图来源字段不全；体检不存在项目分支不可达；会话 metadata checkpoint 游标可被客户端写；待确认页动作后不重载；disable/enable 未传 expected；`keep_both` 重复；`EntryQuery` 缺 project；页面搜索仅本地；Idle 检查点归属未交叉校验；`resolveConflict` 不校验提议状态；已有 open 冲突快照不更新；测试桩从生产导出且 5 条仅测桩；`acceptance.test.ts` 静态扫描未统一剥离注释；`personal-memory` 未纳入 `design-token-refs` 与 `lint:openhive`，且 `bg-v2-background-bg-accent-soft` 无 Tailwind 孪生；9 个变更生产文件无直接测试引用；HEAD 存在非 027 引入的既有/环境红灯（permission 两份守卫缺 `tree-sitter-powershell`、`openhive-access-skill-visible`、schema Windows 路径与事件清单漂移等）。
- **未执行/验证缺口**：quickstart §4 真栈 + 真实模型 9 步人工冒烟未跑；浏览器/视觉回归未跑；根 oxlint 因既有无关文件失败（`packages/session-ui/src/v2/components/prompt-input/index.tsx:179`）；`handlers/session.ts` 缓存清理无路由级断言、`governance-projects`/`archive` 路由级检查点透传无直接断言；全量包测试未跑。
- 详细评审报告位于工作区 `.superpowers/sdd/tasks/codereview-{A-spec,B-tdd,C-chains,D-testscan}.md`（未纳入版本控制）。
