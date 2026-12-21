# Quickstart: 个人记忆（验证指南）

**Feature**: `027-personal-memory` | **Plan**: [plan.md](./plan.md) | **Contracts**: [contracts/](./contracts/) | **Data Model**: [data-model.md](./data-model.md)

本文件只给「怎么跑、跑什么、期望看到什么」；不包含实现代码、迁移或完整测试套件。实现与任务拆分由后续 `/speckit-tasks` 产出。

---

## 1. 前置条件

- 仓库：`D:\project\study\openhive\openhive`（内层 git 仓库，分支 `multi-tenant` 的 feature 分支按团队约定创建；本 plan 阶段不切分支、不改代码）。
- 运行时：`bun@1.4.4`、Node 兼容环境（现有仓库要求）；Python 3（仅当 skill 包附带结构校验脚本时需要）。
- 测试数据一律用临时目录 + 脱敏夹具（合成 id、合成标题正文、明显假的号码格式），**不使用真实个人信息 / 案件数据**。
- 测试不联网、不调用真实模型：所有模型判定通过确定性桩（`PersonalMemoryJudge` 测试实现）注入。

> ⚠️ 根目录禁止 `bun test`（根 `test` script 会 `exit 1`）。只在受影响 package 内跑。`bun install` 后检查 `git diff --stat bun.lock` 应为空（或仅本次有意新增依赖）。

---

## 2. 自动化测试怎么跑（实现完成后）

| 层 | 命令（在仓库根执行） | 对应契约 / 覆盖 |
|---|---|---|
| 后端领域/路由/工具/注入（opencode） | `cd packages/opencode && bun test test/server/openhive-personal-memory*.test.ts test/tool/personal-memory*.test.ts test/session/personal-memory*.test.ts` | `contracts/storage-format.md`、`tools.md`、`injection.md`、`http-api.md`、`audit-preferences.md`；FR-001..060 中 MVP 覆盖 |
| 系统 skill 发现与防遮蔽 | `cd packages/opencode && bun test test/skill/personal-memory*.test.ts` | `contracts/audit-preferences.md` C-SKILL-1（FR-010） |
| 前端组件（app） | `cd packages/app && bun test src/personal-memory/*.test.tsx src/topbar/*.test.ts src/workspace/*.test.ts`（按实际新增文件名） | `contracts/ui.md`（固定短语、三态、无默认、空状态） |
| 门禁 | `bun run lint`、`bun run typecheck`、受影响包测试 | 宪法质量门禁 |
| skill 包（如带 Python 校验脚本） | `cd skills/personal-memory && python -m unittest discover -s scripts/tests -v` | SKILL.md / AGENTS.md 长度、FR 映射 |

> 具体测试文件名在 `/speckit-tasks` 与实现期按 `TDD-001..010` 落定；测试命名遵循 TDD 契约：Python `test_frNNN_<slug>`、TS 标题含 `FR-NNN`，并有 FR 覆盖校验测试。

---

## 3. 分层验证场景（跑测试时应验证什么）

### 3.1 存储与显式维护（US1，FR-002..009、023、040、042、044–045、051）

- 空白目录打开页面：显示定位语 + 引导语 + 3 条示例卡片；点「用这个」只打开预填表单，**不落盘**（目录里没有新文件）。
- 新增 / 编辑 / 停用 / 启用 / 更正（旧版进 `_archive/`，新条目 `supersedes`）/ 改作用域 / 软删除（`_archive/` 可找回）/ 彻底删除（二次确认，文件与索引清除，墓碑审计无正文）。
- 长度上限：规矩正文 151 字 / 标题 31 字、资料正文 2001 字 / 标题 51 字 ⇒ 拒绝保存且目录无半条。
- `rules/` 预算满：再加一条导致 >1500 字或 >30 条 ⇒ 拒绝并提示合并/降级/替换。
- 并发：两个写请求带同一 `expected_updated_at` ⇒ 一个成功，另一个 `409 conflict`，磁盘一致。
- 读取失败（模拟目录权限/损坏）：概览/列表/注入显示「读取失败」，不显示 0 条。

### 3.2 说「记住」与确认卡（US2，FR-011..017、022、043–044）

- 用确定性模型桩 + 临时目录：用户消息含「记住：结论先行」→ 产生 `_inbox/pr_*.json`，返回只含 `proposal_id/state` 与 `card:true`，不返回正文。
- 非事实闸：含 18 位身份证号 / 手机号 / 金额数字 / 当前项目名 ⇒ `non_fact_blocked`，不入 `_inbox`，不写条目，`deterministicHits` 只记录类型名。
- 确认卡四按钮「确认 / 改一改 / 只留本项目 / 不要」无默认选中；改一改跨组（偏好→经验）按资料上限重校验；只留本项目把 scope 改成 `project:<当前项目>`；不要记 fingerprint 且同候选不再提议。
- 首次确认后响应含一次性说明文案；第二次确认不再返回（按「确认前 `_inbox/` 有无 `state=confirmed` 提议」推导，只出现一次）。
- 审计动作出现 `propose / confirm / reject / create / update / disable / delete`，`detail` 不含正文。

### 3.3 常驻注入与生效提示（US3，FR-024..029、041）

- 多作用域夹具（global / scenario:private / scenario:shared / project:A）：项目 A（private）渲染段落只含 `[本项目]`、`[场景]`（private）、`[全局]` 三组；无标签项目只含 `[全局]`；已归档项目的 `project:` 条目不出现。
- 固定标题与两条固定声明逐字断言；段落不含时间戳、引用次数、来源；相同文件两次渲染**字节完全相同**。
- 预算：构造总长 >1500 字夹具 ⇒ 整条截取（不截半条），截取顺序为铁律→行为准则→人设→偏好→习惯→最近更新；页面 `overview.usage.truncated_count` = 未加载条数；system 中不出现「未加载」字样。
- 改一个文件 `updated_at` 后下一回合渲染变化（缓存指纹失效）；未改则缓存命中且字节不变。
- 标记协议：回复末尾附 `<!--oh-pm:used=pm_xxx-->` ⇒ 落盘 part 文本不含标记；消息 UI 元数据含该 id；下一轮模型请求不含该字段与标记；每会话第 3 条提示被抑制；同条目当天第二次被抑制；偏好 `off` 时完全不显示，但标记仍被剥离。

### 3.4 资料检索与预算（US4，FR-030..034）

- `memory_search`：只返回 `memory/` 资料类 active 且兼容作用域的条目；字段固定为 `id/title/kind/scope/summary/updated_at`；`summary ≤150` 字；返回总长 ≤1000 字且截断尾部附 `total/truncated`；同会话同条件未变 ⇒ 「结果未变，见前次」。
- `memory_get`：只读有效兼容条目 ≤2000 字；重复未变 ⇒ 「未变化，见前文」；不可见 / `rules/` / 待确认 / 归档 ⇒ 同一「未找到」。
- `work_footprint_summary`：关闭偏好时返回 `disabled`；开启时 ≤300 字、仅聚合、无项目明细。
- 单会话预算：连续调用累加至 6000 字后返回 `budget_exhausted`，不再返回正文；多次调用后会话消息中不含计数。
- 不自动召回：注入段落与工具描述不要求模型每轮调用（测试断言工具描述的固定短语）。

### 3.5 提议节制、触发点、四动作与冲突（US5–US6，FR-012..021）

- 每会话最多 2 张卡、`memory_propose` 最多 3 次（第 3 次只进 `_inbox/` 不弹卡，第 4 次 `session_limit_reached` 不保存）；连续 2 次「不要」本会话不再弹卡（仍可入 `_inbox`）。
- 触发点：说「记住 / 沉淀一下」追加固定提示行；每 N 回合（测试把 N 设小）检查点追加提示行；无变化时零消息零文件；空闲事件触发单次有界任务（不轮询）。
- 四动作：`CREATE` 新条目；`CORROBORATE` 只追加来源正文不变；`REFINE` 旧版进 `_archive/` 且 `supersedes`；`CORRECT` 生成冲突不自动改旧条目。
- 冲突四选一：四选项无默认；`new_replaces_old` 旧版归档且可恢复；`keep_old` 不改；`keep_both` 新旧都在；`defer` 不改。

### 3.6 隐私、导出导入与跨边界（US8，FR-001、003、009、022–023、051–053、060）

- 目录位于 `/workspaces/{userId}/.openhive/personal-memory/`；项目归档后目录原地不动；用户 A 的接口读取不到用户 B 的条目（用伪造 id 请求 ⇒ `not_found`）。
- 导出 zip：包含 `manifest.json` 与目录结构；导出 markdown 可读但不可导入。
- 导入：校验失败 ⇒ 现有目录字节不变；校验通过 + 未确认 ⇒ 不变；确认 ⇒ 整目录替换并可回滚；写导入审计。
- `read_failed` 时注入不生效、检索返回失败、会话不阻塞。

### 3.7 工作足迹 / 整理 / 体检 / 长会话（US9–US10，FR-046..050；US7，FR-033..035）

- 工作足迹：折叠条文案与时间线只含月份/项目类型/时间范围/文档类型与数量；关闭开关后接口返回空且 `work_footprint_summary` 无结果；不落条目、不进索引。
- 整理一下：最多 5 条建议，四种类型，每条有理由，不落盘；铁律/人设不出现降级建议。
- 检查记忆：六类问题各自夹具可检出；只报告不修复；无问题显示「没有发现问题」。
- 100 回合长会话仿真：每回合渲染注入段落恒 ≤1500 字且 ≤30 条；会话消息历史没有卡片/提示/待确认内容，也没有 `oh_personal_memory` 元数据回流；单会话工具返回累计 ≤6000 字；`memory_propose` 调用封顶。

---

## 4. 真栈与真实模型人工冒烟（实现期执行，plan 阶段不跑）

> **T018 状态（2026-12-21）：未跑。** T018 在离线/无真实模型凭证的 worktree 内完成确定性自动化验证（`stubs`、脱敏夹具、无网络、不调用真实模型）；本节 9 步需要真栈 + 真实模型 + 浏览器，留作实现期人工冒烟缺口，不谎称通过（证据见 §6）。

> 真栈按既有纪律起（`REAL_STACK_STATE_DIR` 固定状态目录；跑 real-stack/e2e 前确认不会影响他人会话；截图/断言用真浏览器）。测试数据用脱敏样例。

1. 部署系统 skill：把 `skills/personal-memory/` 复制到 `OPENHIVE_SYSTEM_SKILLS_ROOT/personal-memory`（或部署脚本负责）；在项目 `.opencode/skill/` 放一个同名假 skill，确认会话中加载的仍是系统版（无遮蔽）。
2. 登录测试账号，打开右上角头像菜单：最上方出现「我的记忆」并带「新」标；进入后为三段式整页，右栏会话面板保留。
3. 新建一条偏好「结论先行」：保存即生效，左栏/概览计数变化；打开新会话问一个普通问题：system 注入段落含该条（用日志 `injected_count`/`injected_chars` 佐证），回复若采用应出现一行浅灰提示且原文无 `<!--oh-pm:` 残留。
4. 在会话里发送「记住：金额统一折算为万元」：出现确认卡（无默认选中）；点确认后出现一次性说明；刷新页面提示不重复。
5. 在项目里放一个同名/重复偏好并触发一次冲突：出现冲突卡四选一；选「用新的替换旧的」后旧版可在归档找回。
6. 说一条含身份证格式的内容：平台拒绝「跨项目记忆」并给出改写提示，`_inbox/` 无新文件。
7. 打开工作足迹、关闭开关、再打开；上传导出包→校验→二次确认→替换→回滚点可用。
8. 长会话（或多次工具调用）验证预算耗尽后的 `budget_exhausted` 文案。
9. 真实模型判定稳定性、冷启动延迟、`personal-memory` skill 是否按预期被加载 —— 如实现期发现偏差，记入 `state.md` 缺口表，不谎称通过。

---

## 5. 第二期缺口（明确不在本期验证）

- 管理员审计查看（治理台、`personal_memory.admin_view`、理由 + 二次确认 + 本人可查记录）；
- 提升为单位共享接 009 审核通道；
- 批量确认低风险提议；
- 平台定时备份覆盖用户级目录；
- 个人记忆冲突清单页与批量处理；
- `review_at` 主动到期提醒。

以上在契约中均标注「预留 / 不实现」，本期不跑对应验证。

---

## 6. 实现期证据 / 缺口（2026-12-21 T018 收尾）

### 6.1 自动化命令与实得输出（均在本 worktree 执行）

| 命令 | 实得输出 |
|---|---|
| `cd packages/opencode && timeout 300 bun test test/session/personal-memory-long-session.test.ts test/server/openhive-personal-memory-traceability.test.ts` | `4 pass / 0 fail / 7282 expect() calls / Ran 4 tests across 2 files. [2.99s]`（长会话 1 + 追溯性 3） |
| `cd packages/opencode && timeout 180 bun test test/personal-memory/acceptance.test.ts test/server/openhive-personal-memory-traceability.test.ts` | `23 pass / 0 fail / 3570 expect() calls / Ran 23 tests across 2 files. [2.48s]` |
| `cd packages/opencode && timeout 180 bun test test/personal-memory` | `463 pass / 0 fail / 7757 expect() calls / Ran 463 tests across 28 files. [12.32s]` |
| `cd packages/opencode && timeout 240 bun test test/session/personal-memory-inject.test.ts test/session/personal-memory-long-session.test.ts test/session/personal-memory-processor.test.ts test/session/personal-memory-prompt.test.ts test/skill/personal-memory.test.ts test/server/openhive-personal-memory-export-import.test.ts test/server/openhive-personal-memory-routes.test.ts test/server/openhive-personal-memory-skill.test.ts test/server/openhive-personal-memory-traceability.test.ts test/server/openhive-personal-memory-us10.test.ts` | `80 pass / 0 fail / 8506 expect() calls / Ran 80 tests across 10 files. [27.71s]` |
| `timeout 600 bun run typecheck`（worktree 根） | `Tasks: 32 successful, 32 total / Cached: 31 cached, 32 total / Time: 10.898s` |
| `timeout 600 bun run lint`（worktree 根） | **exit 1**：1 个既有无关 error，位于 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179:19`（八进制转义 `\200B`）；warning 数随运行波动（未钉死/省略）。T018 改动文件定向 `bunx oxlint` 为 0 errors（warning 数同随运行波动，不钉死） |
| `git diff --stat bun.lock` | 空（未跑 `bun install`，未改锁文件） |

### 6.2 追溯性与第二期负向断言

- 追溯性扫描（未放松 T001 扫描逻辑）：`FR-001..060` 共 60 条，未覆盖 `[]`，覆盖 60/60；测试标题按 `FR-NNN` 逐条命中。
- FR-054..059 由 `packages/opencode/test/personal-memory/acceptance.test.ts` 与 `packages/opencode/test/server/openhive-personal-memory-us10.test.ts` 以负向断言覆盖：v1 route not registered（10 条二期路径 POST 不返回 `ok:true`，现有 4 条 GET 正常）、无 `_promotions.json` 写入（字节不变/空占位）、无管理审计入口与 `admin_view` 动作。
- FR-052 三条隐私承诺逐字断言（说明 + 空状态）；FR-060 静态扫描 `packages/opencode/src/personal-memory/**`、工具与路由：除路由内本地 `http://localhost` 构造外无外发网络/遥测符号；模型调用仅经显式注入的工厂，默认 `() => undefined` 不创建真实模型；审计闭集 7 个动作且 detail 白名单不含正文。

### 6.3 关键契约变异验证（拆修复 → 红 → 还原，全部写盘已还原）

| 变异点 | 实得红用例 |
|---|---|
| `budget.ts` 去掉截断说明字数扣减 | `budget.test.ts` 5 pass / 4 fail（超 remaining 截断、代理对切片、放不下预算说明、shrink 整条收缩） |
| `marker.ts` 不切片正文（保留标记） | `marker.test.ts` 8 pass / 4 fail（C-INJ-7 四种标记场景） |
| `gates.ts` 关闭确定性非事实 blocked 短路 | `gates.test.ts` 24 pass / 1 fail（`FR-012 确定性命中直接 blocked 且不调用模型判定`） |
| `skill/index.ts` 关闭保留名防遮蔽 | `test/skill/personal-memory.test.ts` 4 pass / 1 fail（`FR-010 ... 低档来源被丢弃并告警`） |
| `inject-cache.ts` 命中路径改写返回字节 | `inject-cache.test.ts` 9 pass / 3 fail（C-INJ-3 命中字节一致、改 rules 失效重建、TOCTOU 不缓存） |
| `export-import.ts` 跳过失败恢复 | `export-import.test.ts` 27 pass / 2 fail（换入 rename 失败恢复旧目录、恢复失败不谎称已恢复） |

### 6.4 缺口（不谎称已覆盖）

- §4 真栈与真实模型人工冒烟 9 步：**未跑**（需真栈 + 真实模型 + 浏览器；T018 只跑离线确定性测试，不调用真实模型/不联网）。
- 根目录 `bun run lint`：**exit 1**，因既有无关 `packages/session-ui/src/v2/components/prompt-input/index.tsx` 的八进制转义 error；按最小改动原则未修，T018 改动文件定向 oxlint 为 0 errors（warning 数随运行波动，未钉死）。
- 视觉真机壳层（实际像素/主题切换/截图）：未跑浏览器截图，仅以源码/主题令牌断言覆盖。
- **长会话仿真覆盖边界（T018 Fix round 1）**：`personal-memory-long-session.test.ts` 的 100 回合消息历史/系统提示数组由测试按真实契约组装，不启动真实 SessionPrompt/SessionProcessor 装配管线；真实管线的无回流、标记剥离与 applyHints 元数据隔离由 T012 `packages/opencode/test/session/personal-memory-processor.test.ts`（约 L255 起）与 `packages/opencode/test/session/personal-memory-prompt.test.ts` 守护。
- FR-037..042 的 `acceptance.test.ts` 验收标题已改为「源码接线（静态）」，并分别引用真实 app 组件运行态测试：FR-037 `memory-alert-entry.test.tsx`；FR-038 `memory-nav.test.tsx`；FR-039 `memory-center.test.tsx` / `memory-pending.test.tsx` / `workspace-entry.test.tsx`；FR-040 `memory-form.test.tsx`；FR-041 `memory-apply-hint.test.tsx` / `session-panel.test.tsx`；FR-042 `memory-center.test.tsx`（文件均已核实存在）。
