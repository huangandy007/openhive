# TDD 证据、验收记录与清理确认：032-voice-glossary

**Date**: 2026-12-28 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md) | **Quickstart**: [quickstart.md](./quickstart.md)

> 本文是 T017 交付证据的持久记录：逐任务 TDD 红/绿/变异摘要、FR 覆盖映射、自动化门禁、`quickstart.md §3` 验收记录、清理确认与缺口/未跑清单。
> 所有结论均来自 `.superpowers/sdd/tasks/task-1-report.md` … `task-16-report.md`、T016 门禁输出与 T017 本机只读探针/守卫实跑；未执行项一律写「未跑」，不以单测或替身冒充真栈/真实模型/人工验收（TDD-009）。

## 1. 元信息与结论摘要

- 分支/工作树：`032-voice-glossary` @ `D:\project\study\openhive\openhive\.claude\worktrees\032-voice-glossary`
- 功能范围：T001–T017（US1–US4 + 交付证据）；T017 为 docs-only，无代码行为变更、无新增依赖、无 STT/WS/数据库变更。
- **自动化覆盖**：T016 覆盖守卫 `packages/opencode/test/server/voice032-fr-coverage.test.ts` 通过（评审修复轮后 5 pass / 0 fail / 72 expect；19 文件清单），FR-001..FR-024 在 032 自有测试定义名中均有直接覆盖；受影响各 package 测试/typecheck 与定向 oxlint 通过（明细见 §3 与 §8）。
- **预存问题（非 032 引入）**：`packages/app/src/i18n/parity.test.ts` 基线失败（4 pass / 1 fail）；仓库根全量 `bun run lint` 既有 1 个无关 error（`packages/session-ui/src/v2/components/prompt-input/index.tsx:179`）。定向 oxlint 0 errors。
- **真栈/人工验收**：**未跑**。运行中的真栈内核进程启动于 2026-12-28 08:42，早于 032 分支/工作树实现；T017 未重启内核/真栈、未改动 `D:\openhive-stack-state`、未做真实浏览器/真实模型/真实文章验收；仅做只读端口/健康探针与配置清理（事实见 §5、§6）。
- **清理**：主检出 `.env.local` 已无 `OPENHIVE_VOICE_GLOSSARY` 且保留 PG_* 配置；`%TEMP%/2pass-verify.yaml` 不存在；8002 指向仓库正式配置、`/readyz` HTTP 200、最新启动日志 `hotword_count=0`；工作树默认 `hotwords: []`；默认值守卫测试通过；陈旧临时启动脚本已删除（见 §6）。

## 2. 逐任务 TDD 证据摘要（T001–T017）

### T001 迁移与约束（提交 `2f76f4ac2a`、`945b8c256d`）

- **RED**：`cd packages/auth && timeout 300 bun test src/voice-glossary.test.ts`
  - 实得：`0 pass / 7 fail / 2 expect() calls`（[8.14s]）。
  - 失败摘要：已应用迁移止于 `0053_asset_site_skill`，不含 `0054_voice_glossary`；约束/空表用例报 `relation "auth.voice_glossary" does not exist`（42P01）。属功能缺失。
- **GREEN**：`timeout 300 bun test src/voice-glossary.test.ts src/migrate.test.ts` → `27 pass / 0 fail / 63 expect`；含 `asset-site-skill-migration.test.ts` 时 `34 pass / 0 fail / 106 expect`。修复轮后 `voice-glossary.test.ts` `7 pass / 0 fail / 23 expect`。`bun run typecheck`（`tsgo --noEmit`）退出 0。
- **变异**：去掉全局唯一索引 `WHERE scope = 'global'` → `6 pass / 1 fail`；红：`[FR-023] 项目内唯一：同项目重复词条被拒，跨项目同词与全局同名均允许`（跨项目同名撞 `23505`）。还原后 `7 pass / 0 fail`。
- **缺失/部分**：仅变异了部分唯一索引过滤；scope/长度 CHECK 未单独变异（已记录为 deferred minor）。真 PG 未跑（`migrate.real-pg.test.ts` 0 pass / 3 skip）。

### T002 词条规则与限额纯函数（提交 `665c19fe3d`）

- **RED**：`cd packages/auth && timeout 180 bun test src/voice-glossary.test.ts`
  - 实得：`0 pass / 1 fail / 1 error`；`Cannot find module './voice-glossary'`。属功能缺失。
- **GREEN**：同命令 `24 pass / 0 fail / 65 expect`（T001 7 + T002 17）。`bun run typecheck` 退出 0。
- **变异 1**：`Array.from(term).length` → `term.length` → `23 pass / 1 fail`；红：`[FR-003][FR-004] 长度边界…按 Array.from 码点计数`，期望 `invalid_term`，实得 `{"ok":true,"terms":["𠀀"]}`。
- **变异 2**：`terms.length > limit` → `> limit + 1` → `22 pass / 2 fail`；红：`[FR-004] 作用域上限…`、`[FR-004][FR-007] 错误对象不泄漏词条原文…`。
- **缺失/部分**：无单独 FR-001 变异；行为由 schema/scope 与规则用例覆盖。

### T003 PG 读写与原子整表替换（提交 `0f7625f7ba`）

- **RED**：`cd packages/auth && timeout 300 bun test src/voice-glossary.test.ts`
  - 实得：`0 pass / 1 fail / 1 error`；`SyntaxError: Export named 'VoiceGlossaryInputError' not found`。属功能缺失。
- **GREEN**：同命令 `35 pass / 0 fail / 161 expect`（T001 7 + T002 17 + T003 11）。`bun run typecheck` 退出 0；定向 oxlint 0 errors / 11 warnings。
- **变异 1**：拆掉 `pg_advisory_xact_lock` → `34 pass / 1 fail`；红：`[FR-011] 事务内先取 pg_advisory_xact_lock…`（首条收到 `select id, term ...`）。
- **变异 2**：保留行更新时多写 `created_by` → `34 pass / 1 fail`；红：`[FR-002][FR-007][FR-011] 整表替换…`（`betaAfter.createdBy` 期望 `gl-u1` 实得 `gl-u2`）。
- **缺失/部分**：PGlite 单会话只断言语句顺序与锁键，未验证真实并发抢占 `pg_advisory_xact_lock`；真 PG 未跑。

### T004 共享 resolver（提交 `4e0a585b44`）

- **RED**：`cd packages/opencode && timeout 240 bun test test/server/openhive-voice-glossary-store.test.ts`
  - 实得：`0 pass / 1 fail / 1 error`；`Cannot find module '../../src/server/openhive/voice-glossary-store'`。属功能缺失。
- **GREEN**：同命令 `12 pass / 0 fail / 28 expect`；`bun run typecheck` 退出 0；定向 oxlint 0/0。
- **变异**：成员分支判断 `角色 === undefined` → `角色 === "__never__"` → `10 pass / 2 fail`；红：`[FR-006][FR-014] 非成员只读全局词…`（实得项目词）、`[FR-006] 非成员不发起项目词表查询…`。
- **缺失/部分**：变异只覆盖成员分支，未单独变异 DB fail-open 分支（后续 T013/T015 覆盖 FR-019）。

### T005 合并与快照规则（提交 `c5e0742dad`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-store.test.ts`
  - 实得：`0 pass / 1 fail / 1 error`；`SyntaxError: Export named 'MAX_GLOSSARY_TERMS' not found`。属功能缺失。
- **GREEN**：同命令 `19 pass / 0 fail / 53 expect`。回归：`proofread-prompt` 26 pass、`proofread` 28 pass、`structure-prompt` 21 pass；`bun run typecheck` 退出 0；定向 oxlint 0/0。
- **变异**：`[...project, ...global, ...(request ?? [])]` 改为全局在前 → `15 pass / 4 fail`；红：顺序、200 截断、项目满 200 排除全局、与 `整理专名词表` 复用组合断言。
- **缺失/部分**：快照 helper 未独立变异，但行为测试覆盖优先级。

### T006 项目词表读取快照接口（提交 `1ab5accc47`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts`
  - 实得：`0 pass / 10 fail / 11 expect`；新路由未注册，落 UI catch-all 返回 HTML 200，JSON 解析失败/状态码不符。属功能缺失。
- **GREEN**：同命令 `10 pass / 0 fail / 66 expect`；`bun run typecheck` 退出 0；定向 oxlint 0/0。
- **变异 A**：`canManageProject: role === "owner"` → `role !== undefined` → `8 pass / 2 fail`；红：普通成员只读快照、平台管理员非 owner 的 `canManageProject=false`。
- **变异 B**：权限门拒绝分支改为读项目词返回 200 → `7 pass / 3 fail`；红：非法 `projectId` 400、非成员 403、日志探针 403。
- **缺失/部分**：`OPENHIVE_REQUIRE_USER_ID=1` 时全局身份门先回空体 401，路由 JSON 401 在无门 app 上验证；老项目仅 `project_ext` 属主路由路径未单测。

### T007 项目词表保存接口（提交 `e091f27bad`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts`
  - 实得：`10 pass / 11 fail / 77 expect`；PUT 路由未注册，新用例状态不符（500/200 等），原有 GET 10 条仍绿。属功能缺失。
- **GREEN**：同命令 `21 pass / 0 fail / 296 expect`；`bun run typecheck` 退出 0；定向 oxlint 0/0。
- **变异 A**：`过门(...,{要属主:true})` → `false` → `18 pass / 3 fail`；红：非属主 403、权限先于规范化 403、日志探针 403。
- **变异 B**：路由与 store 上限放宽到 `10000` → `19 pass / 2 fail`；红：超过 200 条 409 整次拒绝、日志探针 409。
- **变异 C**：拆掉 `inTransaction` 改为直接写 → `20 pass / 1 fail`；红：`DB 约束/内部错误…事务回滚原词表不变`（实得旧词表只剩 `基线词一`）。
- **缺失/部分**：仅 PGlite；未在真实 PG 重跑 23505/40001 分支；提交后读回失败返回 500 的边界仅记录。

### T008 前端词表 API 客户端（提交 `7c56614354`）

- **RED**：`cd packages/app && timeout 240 bun test --conditions=solid --preload ./happydom.ts src/voice/glossary-api.test.ts`
  - 实得：`0 pass / 1 fail / 1 error`；`Cannot find module './glossary-api'`。实现中途形状校验漏洞产生 `16 pass / 1 fail`（全局解析器放行项目快照多余字段），随后按契约改为严格字段。
- **GREEN**：同命令 `17 pass / 0 fail / 112 expect`；`bun run typecheck`（`tsgo -b`）退出 0；定向 oxlint 0/0。
- **变异**：删除 `credentials: "same-origin"` → `13 pass / 4 fail`；红：project/saveProject/global/saveGlobal 四条请求用例。
- **缺失/部分**：无超时/错误形状的行为级变异；4 条失败路径标题未带 FR 标签（其余 13 条有）。

### T009 专有名词弹窗与 i18n（提交 `325a66fab9`）

- **RED**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-glossary-dialog.test.tsx`
  - 实得：`0 pass / 1 fail / 1 error`；`Cannot find module './voice-glossary-dialog'`。属功能缺失。
- **GREEN**：同命令 `11 pass / 0 fail / 110 expect`（评审修复轮后 `23 pass / 0 fail / 219 expect`）；`bun test --conditions=solid --preload ./happydom.ts src/i18n/voice.test.ts` `11 pass / 0 fail / 557 expect`（评审修复轮后 `12 pass / 0 fail / 595 expect`）；typecheck 退出 0；定向 oxlint 0/0。
- **变异**（逐条 `-t` 单跑，均 0 pass / 1 fail）：
  1. `readOnly={只读() || 保存中()}` 去掉 `只读()` → 只读断言红；
  2. 保存失败分支追加 `设文本("")` → 保存失败保留输入红（diff `- "有效词条\n另一个"` / `+ ""`）；
  3. 删除成功 toast → `[FR-010][FR-011] owner 编辑保存成功…` toast 断言红；
  4. `可编辑` 去掉 `&& !保存中()` → 保存中禁用用例超时红。
- **缺失/部分**：Escape/遮罩关闭未直接测；无真实浏览器焦点验证（happy-dom 仅断言 `autofocus` property）；`i18n/parity.test.ts` 为既有基线失败。

### T010 语音面板入口接线（提交 `39bf8da00f`、`2b71d11210`）

- **RED**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-panel.test.tsx src/center/views/richtext/voice-richtext.test.tsx`
  - 实得：`66 pass / 7 fail`；新增 7 条全红（按钮缺失/顺序、点击无法打开弹窗、无 projectId 提示、richtext 透传/旧 prop 兼容）。
- **GREEN**：同命令 `73 pass / 0 fail / 1048 expect`；修复轮 6 文件 `161 pass / 0 fail / 3323 expect`；`session-panel` 挂载用例 `1 pass / 0 fail`；typecheck 退出 0。
- **变异**：
  - M1 点击按钮改为空操作 → `67 pass / 6 fail`（4 条 panel 打开弹窗/状态 + 2 条 richtext，等待 `voice-glossary-dialog` 超时；按钮存在/顺序用例仍绿）。
  - M2 点击额外调用 `控制器().cancelRecording()` → `72 pass / 1 fail`（`[FR-009][FR-024] 录音/草稿/校对中打开并关闭弹窗…`）。
- **修复轮**：移除 `useDialog()` 静默降级，旧 harness 补 `DialogProvider`；移除 fallback 不改入口行为。
- **缺失/部分**：未做真实浏览器/真栈验证；`ai-session/session-panel.test.tsx` 仅跑挂载用例。

### T011 全局词表接口（提交 `dce6618587`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-route.test.ts`
  - 实得：`21 pass / 13 fail / 314 expect`；13 条新增 T011 全部失败（全局路由未实现），既有 T006/T007 21 条绿。
- **GREEN**：同命令 `34 pass / 0 fail / 538 expect`；typecheck 退出 0；定向 oxlint 0/0。
- **变异**：
  1. 管理员校验 `isAdmin !== true` 改为恒不成立 → `32 pass / 2 fail`；红：非管理员 PUT 全局 403（权限先于词条校验）、日志探针。
  2. 全局上限误传 `project`(200) → `32 pass / 2 fail`；红：100/101 边界 409、日志探针。
  3. GET 全局把 `OPENHIVE_VOICE_GLOSSARY` 词条追加进响应 → `33 pass / 1 fail`；红：`[FR-021] 环境变量…不自动导入全局表/项目快照`。
- **缺失/部分**：日志断言为负向（删 `console.warn` 仍绿）；文档校验顺序已在 T017 对账。

### T012 管理员全局词表设置页（提交 `69553fef5c`）

- **RED**：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/components/settings-v2/glossary.test.tsx`
  - 实得：`0 pass / 1 fail / 1 error`；`Cannot find module './glossary'`。属功能缺失。
- **GREEN**：同命令 `13 pass / 0 fail / 148 expect`；`bun run typecheck` 退出 0；定向 oxlint 0/0。
- **变异**：
  1. `AdminOnly` 的 `when` 改恒真 → `12 pass / 1 fail`；红：非管理员与无会话不显示页签。
  2. 只读态仍允许保存 → `9 pass / 4 fail`；红：非管理员只读、加载失败只读、加载 403 只读、保存 403 转只读。
  3. 删除保存成功 toast → `10 pass / 3 fail`；红：批量保存刷新 toast、保存中防重复 toast、存储探针等 toast。
  4. 保存失败清空输入 → `11 pass / 2 fail`；红：超限失败保留输入、保存失败保留输入。
- **缺失/部分**：页签可见性用真实 `AuthSessionProvider` + `TabsV2`；完整 `DialogSettings` 弹窗接线未测；切词函数与 T009 重复；toast 测试用 v1 region；无真实浏览器/真栈联调。

### T013 校对接入数据库词表（提交 `5cdf453bee`、`88e6df4a4c`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-proofread-context.test.ts`
  - 实得：`5 pass / 8 fail / 17 expect`；`OpenhiveVoiceProofread.建路由 is not a function` 及新增 8 条功能缺失断言失败；既有 5 条上下文用例绿。
- **GREEN**：同命令（GREEN 用 4 文件）`54 pass / 0 fail / 182 expect`；修复轮后 `55 pass / 0 fail / 190 expect`；typecheck 退出 0；定向 oxlint 0/0。额外回归 `thinking + structure-route + store` `35 pass / 0 fail / 143 expect`。
- **变异**：
  1. 交换项目/全局优先级 → `9 pass / 4 fail`（顺序、无前端 glossary、即时生效、200 截断）。
  2. 忽略读取器结果 → `8 pass / 5 fail`（同上 4 条 + 非成员仅全局词）。
  3. 拆掉读取器后 `catchCause` → `12 pass / 1 fail`；红：`[FR-019][FR-021] 词表读取异常 ⇒ 200 原文…`（实得 500）。
  4. 合并时丢掉 request/env → `10 pass / 3 fail`（旧请求/环境兼容等）。
  5. 加模块级陈旧缓存 → `0 pass / 1 fail`（`-t "FR-018"`；第二次提示词仍为旧词）。
  6. 修复轮正线分支：`建词表读取依赖` → `空词表读取器()` → 路由 `5 pass / 1 fail`（`正线项目词` 期望包含，实得 `[]`）。
- **缺失/部分**：未跑真实模型/真栈；FR-020 提示词护栏由断言与既有 prompt 测试覆盖，无独立行为级护栏变异（见 §4.1）。

### T014 段落与整理接入数据库词表（提交 `8e55d0c425`）

- **RED**：`cd packages/opencode && timeout 300 bun test test/server/openhive-voice-structure.test.ts test/server/openhive-voice-structure-prompt.test.ts test/server/openhive-voice-structure-route.test.ts`
  - 实得：`112 pass / 15 fail`（127 tests）；旧 `建路由` 不识别选项对象、DB 词表合并/顺序/fail-open 断言失败，PGlite 夹具正常。属功能缺失。
- **GREEN**：同命令 `127 pass / 0 fail / 740 expect`；校对 4 文件 `55 pass / 0 fail / 190 expect`；`store + glossary-route` `53 pass / 0 fail / 591 expect`；typecheck 退出 0；定向 oxlint 0/0。
- **变异**：
  - A `从层构造词表读取器` 恒返回空读取器 → 结构 3 文件 1 fail + 校对路由 1 fail（两条生产正线用例）。
  - B 两处处理器改用空目录词表、不调 `read` → 结构 3 文件 `14 fail`。
  - C 交换项目/全局 → 结构 3 文件 `8 fail`。
  - D 移除两处 `catchCause` → 结构 3 文件 `4 fail`（段落/整理读取异常 200 fallback）。
- **缺失/部分**：FR-018 在 T014 用可变闭包模拟「保存后下一次请求」，真实 PUT→下一请求由路由/store 层另行覆盖；未跑真实模型/真 PG/真栈。

### T015 降级/空表/旧兼容/越权回归与默认清理（提交 `fa87e09003`）

- **RED**：
  - `cd packages/opencode && timeout 300 bun test test/server/voice032-defaults.test.ts` → `1 pass / 1 fail`；`[FR-023][FR-024] 默认 2pass.yaml 的 hotwords 为空数组…` 期望 `"[]"` 实得 `""`。
  - `cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q`（期望已改 `[]`、配置未改）→ `2 failed / 63 passed`（`test_2pass_config.py::test_t004_config_declares_spk_model_and_long_session_limit`、`test_legacy_import.py::test_legacy_config_loads`，实得旧演示热词列表）。
  - **说明**：新增的跨层用例复用 T013/T014 既有正确实现为靶，未逐条先红；其有效性由下方变异 M7a/M7b/M8/M9a/M9b/M12 证明（据实记录）。
- **GREEN**：
  - auth：`src/voice-glossary.test.ts src/migrate.test.ts` → `55 pass / 0 fail / 201 expect`。
  - opencode：10 文件（store/route/proofread×4/structure×3/defaults）→ `242 pass / 0 fail / 1552 expect`。
  - pytest → `65 passed in 0.75s`；`assert-assets.ts` → `164 项静态断言` 退出 0；typecheck 退出 0；定向 oxlint 0/0。
- **变异（M1–M12，均已还原）**：
  - M1 `hotwords: [循证行动]` → defaults `0 pass / 2 fail`；M2 `.env.example` 加 `2pass-verify` → `1 pass / 1 fail`；M3 `src/index.ts` 加 `// 帕克兰` → `1 pass / 1 fail`。
  - M4a 项目保存 `要属主:true`→`false` → 路由 `31 pass / 3 fail`；M4b `过门` 非成员分支 `&& false` → `30 pass / 4 fail`。
  - M5 快照混入环境变量 → `52 pass / 2 fail`；M6 合并运行词表丢 `env` → `17 pass / 5 fail`。
  - M7a 拆校对路由 `catchCause` → `13 pass / 1 fail`；M7b 成员判定失败分支泄露词 → `25 pass / 3 fail`；M8 拆空 `project.id` 守卫 → `19 pass / 1 fail`。
  - M9a 校对插 `console.warn` → `7 pass / 1 fail`；M9b 段落/整理插 `console.warn` → `106 pass / 2 fail`。
  - M10 空表 `effective` 塞兜底词 → `32 pass / 2 fail`；M11 4 处未登录改 403 → `31 pass / 3 fail`；M12 读路径偷插词条行 → `7 pass / 1 fail`。
- **缺失/部分**：根级 lint 既有无关 error；真 PG/真栈/真实模型未跑；默认守卫仅扫指定运行时配置/生产源码范围（见 §7）。

### T016 FR 覆盖守卫与受影响门禁（提交 `0a2d1a0c33`、`2cd8559a74`）

- 守卫：`packages/opencode/test/server/voice032-fr-coverage.test.ts`，固定 7 个 032 新增测试文件 + 10 个共享测试文件（共享文件仅计带 `[032]` 标记的 032 自有标题），扫描 `test/it` 定义标题中 `FR-NNN`，含清单/分母/解析器/旧标签污染自测。
- **RED（变异）**：
  - 移除 store 测试全部 `[FR-005]` 标签 → 守卫 `3 pass / 1 fail`（`MUTANT_EXIT=1`，缺 `FR-005`）。
  - 修复轮移除共享文件 FR-020 标题的 `[032]` 标记 → 守卫 `4 pass / 1 fail`（缺 `FR-020`）。
- **GREEN**：
  - 初版守卫 `4 pass / 0 fail / 54 expect`；修复轮最终 `5 pass / 0 fail / 68 expect`。
  - FR 新增/补标签：无（过滤旧标签后 24/24 FR 仍由 032 自有测试满足）；共给 6 个共享文件 40 条 032 新测试标题加 `[032]`。
- **缺失/部分**：当时守卫只扫描固定 17 文件清单（评审修复轮后扩为 19 文件，见 §8）；FR-020/FR-024 的守卫变异为标签移除，不代表提示词/范围行为级变异（见 §4）。

### T017 真栈/人工验收与交付证据（docs-only，本文件所在提交）

- **代码/测试变更**：无（仅文档：本文件 + `data-model.md` §2/§5/§3 对账 + `quickstart.md` §2.4/链接）。
- **RED/GREEN/变异**：不适用（无实现代码）。新增验证实跑：默认值守卫 `cd packages/opencode && timeout 300 bun test test/server/voice032-defaults.test.ts` → `2 pass / 0 fail / 7 expect`（1.67s）。
- **真栈/人工/真实模型**：未跑；本机运行中的真栈/内核未重启，启动时间早于 032 代码（见 §5）。清理与只读探针事实见 §5/§6。

## 3. 自动化门禁结果汇总

来源：T013/T014/T015/T016 报告中的实跑命令/输出，以及 T017 重跑默认守卫。所有命令均带 `timeout` 并在对应 package 目录执行。

| 范围 | 命令（摘要） | 实得结果 | 退出码 |
|---|---|---|---|
| auth 测试 | `cd packages/auth && timeout 300 bun test src/voice-glossary.test.ts src/migrate.test.ts` | 55 pass / 0 fail / 201 expect / 2 files / 28.91s | 0 |
| auth 真 PG（默认 skip） | `cd packages/auth && timeout 120 bun test src/migrate.real-pg.test.ts` | 0 pass / 3 skip / 0 fail | 0 |
| auth typecheck | `cd packages/auth && timeout 300 bun run typecheck` | `$ tsgo --noEmit`，无错误 | 0 |
| opencode 相关测试（含守卫，最终） | `cd packages/opencode && timeout 300 bun test test/server/openhive-voice-glossary-store.test.ts test/server/openhive-voice-glossary-route.test.ts test/server/openhive-voice-proofread.test.ts test/server/openhive-voice-proofread-prompt.test.ts test/server/openhive-voice-proofread-route.test.ts test/server/openhive-voice-proofread-context.test.ts test/server/openhive-voice-structure.test.ts test/server/openhive-voice-structure-prompt.test.ts test/server/openhive-voice-structure-route.test.ts test/server/voice032-defaults.test.ts test/server/voice032-fr-coverage.test.ts` | 247 pass / 0 fail / 1620 expect / 11 files / 12.07s（T016 修复轮；初版 246 pass） | 0 |
| opencode 恢复/思考回归 | `cd packages/opencode && timeout 120 bun test test/server/openhive-voice-proofread-thinking.test.ts` | 4 pass / 0 fail | 0 |
| opencode typecheck | `cd packages/opencode && timeout 300 bun run typecheck` | `$ tsgo --noEmit` | 0 |
| app glossary API | `cd packages/app && timeout 300 bun test --conditions=solid --preload ./happydom.ts src/voice/glossary-api.test.ts` | 17 pass / 0 fail / 112 expect | 0 |
| app 弹窗/面板/富文本 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-glossary-dialog.test.tsx src/center/views/richtext/voice-panel.test.tsx src/center/views/richtext/voice-richtext.test.tsx` | 84 pass / 0 fail / 1158 expect / 3 files | 0 |
| app 031 面板/富文本/草稿控制器 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice031-panel.test.tsx src/center/views/richtext/voice031-richtext.test.tsx src/center/views/richtext/voice-draft-controller.test.tsx` | 121 pass / 0 fail / 1591 expect / 3 files | 0 |
| app 设置页词表 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/components/settings-v2/glossary.test.tsx` | 22 pass / 0 fail / 241 expect（评审修复轮后；初版 13） | 0 |
| app 既有守卫 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/center/views/richtext/voice-fr-coverage.test.ts src/center/views/richtext/voice031-fr-coverage.test.ts` | 12 pass / 0 fail / 23 expect / 2 files | 0 |
| app 额外回归 | `voice.test.ts`；`voice031-session-view.test.tsx + voice-split-lifecycle.test.tsx` | 12 pass / 595 expect（评审修复轮后）；45 pass / 1199 expect | 0 |
| app typecheck | `cd packages/app && timeout 300 bun run typecheck` | `$ tsgo -b` | 0 |
| 定向 oxlint（032 变更文件） | `timeout 120 bunx oxlint <T016 变更 35 文件 + 新守卫>`；修复轮 7 文件 | 24 warnings / 0 errors（35 files）；修复轮 4 warnings / 0 errors | 0 |
| STT Python 回归（§2.4 基线） | `cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q` | 66 passed in 0.73s | 0 |
| 静态资产断言（§2.4 基线） | `timeout 120 bun deploy/voice/assert-assets.ts` | 164 项静态断言全部通过；运行期 docker/nginx 项未跑（本机无 docker/nginx） | 0 |
| 默认值守卫（T017 实跑） | `cd packages/opencode && timeout 300 bun test test/server/voice032-defaults.test.ts` | 2 pass / 0 fail / 7 expect / 1.67s | 0 |

**预存失败 / 非 032 回归（如实记录）**：

- `packages/app/src/i18n/parity.test.ts`：`4 pass / 1 fail`，退出码 1。基线 `d0fe1ca22e` 已因非英文 locale 缺 88 个英文 key（1 个 `session.common.menu` + 87 个既有 `voice.*`）失败；032 最终在 en/zh 新增 35 个 glossary key（初版 23 + 最终评审 12：21 个 `voice.glossary.*` + 14 个 `settings.glossary.*`），当前全部 60 个非英文 locale 各缺 123 个（88 旧 + 35 新）。按 plan/contract 只落 en/zh、运行期回落英文；正式登记为已知例外，不为 60 个 locale 批量改上游字典文件（避免扩大同步冲突面）。
- 仓库根全量 lint：`timeout 120 bun run lint` → `8571 warnings / 1 error`，退出码 1；唯一 error 在既有无关文件 `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`（`'0'-prefixed octal literals...`）。032 目标文件 oxlint 0 errors。

## 4. FR-001..FR-024 覆盖映射与变异覆盖

### 4.1 FR 覆盖映射表

> 覆盖来源：T016 FR 覆盖守卫（标题定义名） + 各任务报告用例。变异列标注实际拆改点与红项；标「部分/缺口」者为未做行为级变异或仅间接覆盖。

| FR | 主要自动化测试（文件 / 标题关键字） | 变异覆盖 | 缺口/说明 |
|---|---|---|---|
| FR-001 | auth `voice-glossary.test.ts`：迁移 `[FR-002][FR-023]`、纯函数 `[FR-001][FR-003][FR-004]`（scope 闭集/规则）；评审修复轮新增 `[FR-001]` 闭集常量 = global/project 且写入 personal 被拒且不落库 | 迁移变异仅覆盖唯一索引过滤（T001）；无 FR-001 专属变异 | 行为级 scope 闭集已补测；`personal`/未知 scope DB CHECK 仍未单独变异 |
| FR-002 | auth `voice-glossary.test.ts`：`[FR-002][FR-023]` 表/列/索引/注释、`[FR-002][FR-011]` 读写、`[FR-002][FR-007][FR-011]` 整表替换 | T001 唯一索引过滤 → 1 fail；T003 保留行 `created_by` 变异 → 1 fail | 真 PG 未跑（PGlite 驱动） |
| FR-003 | auth `[FR-003][FR-004]` 长度/码点/字符边界、trim/去重/禁用字符（T002 17 条） | T002 `Array.from`→`term.length` → 1 fail | — |
| FR-004 | auth T002 `[FR-004]` 上限/错误对象；T003 `[FR-004][FR-011]` 非法整拒、上限、事务回滚；T007 `[FR-004]` 超 200 拒绝/回滚；T011 全局 100/101；评审修复轮 T007 23503 外键违例 → 500 非 409（§8.3 变异复验：拆窄映射 → 1 fail） | T002 off-by-one → 2 fail；T007 上限绕过 → 2 fail；T007 拆事务 → 1 fail；T011 错上限 → 2 fail | 强覆盖 |
| FR-005 | opencode T005 合并顺序/去重/200/项目优先/满 200；T006 快照 effective；T013/T014 校准 prompt | T005 项目/全局对调 → 4 fail；T013 对调 → 4 fail；T014 对调 → 8 fail | 强覆盖；快照 helper 未独立变异 |
| FR-006 | T004 成员/非成员；T006 owner/canManage；T007 非属主 403/权限先于规范化；T011 非管理员 403；T012 页签/只读；T015 M4a/M4b/M11 | T006 A/B → 2/3 fail；T007 A → 3 fail；T011 管理员校验 → 2 fail；T012 页签/只读 → 1/4 fail；T015 M4a/M4b/M11 → 3/4/3 fail | 强覆盖；`OPENHIVE_REQUIRE_USER_ID=1` 空体 401 边界仅说明 |
| FR-007 | T003 `[FR-007]` 行内元数据/无 audit_event/无原文；T004/T006/T007/T011 日志探针；T015 M9a/M9b/M12 日志/不写库探针 | T015 M9a → 1 fail；M9b → 2 fail；M12 → 1 fail | 部分日志断言为负向（T011） |
| FR-008 | T011 全局 API；T012 设置页 13 条（管理员页签/批量保存/上限/403） | T012 页签/只读/toast/清空 4 处变异 → 1/4/3/2 fail；T011 3 处 → 2/2/1 fail | 完整 `DialogSettings` 弹窗接线未单测 |
| FR-009 | T009 弹窗 11 条（项目/全局/计数/只读/无 projectId）；T010 面板入口 + richtext 透传 | T009 只读/保留/清空（4 处）各 1 fail；T010 M1 → 6 fail、M2 → 1 fail | 无真实浏览器 |
| FR-010 | T009 批量保存/失败保留输入/不前端校验；T007 批量 trim/去重/非法拒绝；最终评审：T009/T012 保存错误分级（`invalid_term` / `too_many_terms` 带上限 / `constraint_conflict` / 未知 code 回退 `saveFailed`），不回显服务端原文或词条、保留输入 | T009 失败清空输入 → 1 fail；T012 失败清空 → 2 fail；T007 上限/非法变异；最终评审折叠错误分级映射 → 6 fail（dialog 3 + settings 3：`invalid_term`、`too_many_terms`、`constraint_conflict`） | 强覆盖；旧泛化错误断言已改为具体安全文案（未知 code 仍测 `saveFailed` 回退） |
| FR-011 | T003 整表替换/保留行/新行/锁；T007 顺序保存/清空/回滚；T013 FR-018 即时生效；最终评审：T009/T012 保存前重拉最新词表、无漂移直存、漂移覆盖确认（确认/取消、提交词==最新直存）、预取失败/403 不保存 | T003 锁 → 1 fail；T007 拆事务 → 1 fail；T013 陈旧缓存 → 1 fail；最终评审改用缓存快照跳过预取 → dialog 5 fail / settings 5 fail（预取、漂移确认/取消、预取 403/非 403）；禁用漂移确认判定 → 4 fail（dialog 2 + settings 2：漂移确认与取消） | 并发锁未真并发验证；UI 预取/覆盖确认仅组件级，未做真栈双写并发验收 |
| FR-012 | T006 项目隔离；T007 隔离/非属主；T004 非成员不触项目词 | T004 成员分支 → 2 fail；T006 B → 3 fail；T007 A → 3 fail | — |
| FR-013 | T006 `[FR-013][FR-015]` 空表；T007 清空；T005 空合并；T015 M10 空表兜底 | T015 M10 → 2 fail | — |
| FR-014 | T005 快照/运行合并；T004 成员读两层；T011 继承；T013/T014 prompt | T005/T013/T014 对调 → 4/4/8 fail | — |
| FR-015 | T006 快照精确字段/计数/权限；T008 严格 API 形状；T011 全局快照 | T006 A → 2 fail；T008 无 FR-015 行为变异（有 credentials 变异） | T008 部分 |
| FR-016 | T006/T007/T011 状态码与错误体（401/400/403/409/500）；T008 非 2xx 解析 | T007 A/B/C；T011 权限/上限；T012 403 只读 | — |
| FR-017 | T013 校对顺序/无前端传参/200；T014 段落/整理顺序/200/正线；T005 纯合并 | T013 忽略读取器 → 5 fail；T014 忽略读取器 → 14 fail；T013/T014 对调 | 强覆盖（假模型捕获 prompt） |
| FR-018 | T013 `[FR-018]` 下一次请求立即生效；T014 段落/整理即改即生效；T007 保存后 GET 读回；评审修复轮真实 PUT→`/proofread`/`/paragraph`/`/record` 跨层 e2e（真实 HttpApiApp + PGlite + InstanceStore） | T013 模块级陈旧缓存 → 1 fail；e2e 移除 proofread `Layer.provide(OpenhivePg.layer)` → 1 fail（真实正线红） | 真实 PUT→下一请求跨层已由 e2e 钉住；真 PG/真模型仍未跑 |
| FR-019 | T004 多组 DB/实例/成员判定 fail-open；T013 读取异常 200；T014 读取异常 200；T015 生产正线 DB 故障 + 空 project.id | T013 拆 `catchCause` → 1 fail（500）；T014 拆除 fail-open → 4 fail；T015 M7a/M7b/M8 → 1/3/1 fail | 强覆盖 |
| FR-020 | T013 `[FR-020]` 提示词护栏/分隔；既有 proofread/structure prompt 回归 | 仅 T016 覆盖守卫移除 `[032]` FR-020 标签 → 守卫 1 fail；**无提示词护栏行为级变异** | 部分：行为断言在，缺独立行为变异 |
| FR-021 | T005 旧 glossary/env；T011 env 不自动导入；T013 旧请求/env 兼容；T015 只读兼容不写库/日志 | T011 注入 env → 1 fail；T013 丢 request/env → 3 fail；T015 M5/M6/M12 → 2/5/1 fail | 强覆盖 |
| FR-022 | T014 段落/整理共用合并/fail-open/事实校验；T015 结构日志探针 | T014 B/C/D → 14/8/4 fail | — |
| FR-023 | T001 迁移 up/down/约束/空表；T015 T001 类默认守卫；T011 env 不导入 | T001 部分唯一索引 → 1 fail；T015 M1/M2/M3 → 2/1/1 fail | 部分：scope/长度 CHECK 未单独变异；真 PG 未跑 |
| FR-024 | T016 覆盖守卫（24 FR 自有测试）；T015 默认守卫/回归；STT pytest 66 + assert-assets 164；T010 状态隔离；既有 030/031 回归 | T015 M1–M3 默认配置变异；T016 标签移除变异（FR-005/FR-020）；**无 FR-024 专属功能范围变异** | 部分：无未要求功能的行为级变异；范围由静态守卫与测试清单守护 |

### 4.2 TDD-004 必需变异覆盖表

| TDD-004 要求 | 实际变异（拆哪 → 红哪） | 结论 |
|---|---|---|
| 权限校验（FR-006） | T004 成员分支 `undefined`→`__never__` → 2 fail；T006 owner 判定放宽 → 2 fail、权限门绕过 → 3 fail；T007 `要属主:true`→`false` → 3 fail；T011 管理员校验绕过 → 2 fail；T012 页签/只读 → 1/4 fail；T015 M4a/M4b/M11 权限门/未登录 → 3/4/3 fail | 已覆盖 |
| 额度/非法词条原子拒绝（FR-004） | T002 去重后上限 off-by-one → 2 fail；T007 路由+store 上限放宽 → 2 fail；T007 拆 `inTransaction` → 1 fail（旧行删除已持久化）；T011 全局上限误用 200 → 2 fail | 已覆盖 |
| 合并顺序/项目优先/生效 200 截断（FR-005） | T005 项目/全局对调 → 4 fail；T013 对调 → 4 fail；T014 对调 → 8 fail；T005 满 200 项目词排除全局用例 | 已覆盖 |
| 保存后下一次请求生效（FR-018） | T013 加模块级陈旧缓存 → `-t FR-018` 1 fail（第二次仍旧词）；T014 即改即生效用例；T007 保存后 GET 读回 | 已覆盖（T013 变异） |
| DB/接口失败 fail-open（FR-019） | T013 拆 `catchCause` → 1 fail（500）；T014 拆两处 fail-open → 4 fail；T015 M7a 拆 `catchCause` → 1 fail、M7b 失败分支泄露 → 3 fail、M8 空 id 守卫 → 1 fail | 已覆盖 |
| 旧 glossary/env 兼容（FR-021） | T011 把 env 注入全局响应 → 1 fail；T013 丢 request/env → 3 fail；T015 M5 快照混 env → 2 fail、M6 丢 env → 5 fail、M12 读路径写库 → 1 fail | 已覆盖 |
| 默认配置无验证文章词条与临时清理（FR-023） | T015 M1 `hotwords: [循证行动]` → 2 fail；M2 `.env.example` 加 `2pass-verify` → 1 fail；M3 源码加 `// 帕克兰` → 1 fail；T001 唯一索引过滤 → 1 fail | 已覆盖（默认守卫）；真 PG/scope-length CHECK 单列缺口 |
| 范围守卫无未要求功能（FR-024） | T015 M1–M3 默认配置守卫变异；T016 覆盖守卫移除 `[FR-005]` / `[FR-020]` 标签 → 守卫各 1 fail；STT 回归 66 passed + assert-assets 164；既有 030/031 回归 161/121 passing | 部分覆盖：无「新增未要求功能」行为级变异，靠静态守卫/回归/审查守护 |

## 5. 真栈/人工验收记录（quickstart §3）

### 5.1 本机真栈只读探针事实（2026-12-28，T017）

- **3010（前门）**：`127.0.0.1:3010` 监听，PID `27704`，创建时间 `2026-12-28 08:42:33`，命令行 `"...\bun.exe" e2e/real-stack/stack.ts`；`GET http://127.0.0.1:3010/` → HTTP 200（Vite HTML）。
- **4711（内核）**：`127.0.0.1:4711` 监听，PID `9276`，创建时间 `2026-12-28 08:42:36`，命令行 `"...\bun.exe" run test/real-stack/serve.ts`；未登录 `GET /global/health` 与 `/health` → HTTP 401（空体）。未登录调用不具验收意义，未尝试登录/写操作。
- **8002（STT）**：`127.0.0.1:8002` 监听，PID `23028`，创建时间 `2026-12-28 11:29:23`，命令行：
  `D:\pythoninstall\python.exe -m stt_2pass --config D:\project\study\openhive\openhive\deploy\voice\stt\2pass\configs\2pass.yaml --host 127.0.0.1 --port 8002`；
  `GET http://127.0.0.1:8002/readyz` → HTTP 200 `{"status":"ready"}`；`D:\stt-server\logs\stt-8002.log` 最新 `two_pass.offline_model_loading` 行：`{"model":"paraformer-zh","hotword_count":0,...,"timestamp":"2026-12-28T03:29:42.394708Z"}`（与进程启动时间对应；更早 00:40 行 `hotword_count: 10` 为清理前验证配置，不是当前进程）。
- **结论**：运行中的 3010/4711 启动于 08:42，早于 032 分支/工作树实现；**T017 未重启内核/真栈，运行中的进程不加载 032 代码**。因此下列真实浏览器/真栈/真实模型验收一律 **未跑**；不得据此宣称真栈通过。

### 5.2 验收项记录表（quickstart §3）

| § | 验收项 | 自动化覆盖（已通过） | 真栈/人工/真实模型 | 说明 |
|---|---|---|---|---|
| 3.1.1 | 真栈/测试库运行 0054 迁移；`auth.voice_glossary` 空表、无预置文章词条 | auth PGlite 迁移/空表/up-down 测试通过；默认守卫通过 | **未跑**（真实 PG/真栈迁移未执行） | 运行内核早于 032 且未重启；未对真库执行迁移 |
| 3.1.2 | 管理员设置对话框看到「专有名词表」页签；非管理员不显示；批量保存/重开可见；非管理员 PUT global 403 | T012 13 条组件测试（页签可见性/批量/403/只读/上限）；T011 路由 34 条含 401/403/100/101 | **未跑** | 无真实浏览器登录/截图；未对真栈发请求 |
| 3.1.3 | 普通用户 PUT global 403；GET global 登录可读 | T011 路由测试 | **未跑** | 同上 |
| 3.2.1 | 项目属主在 `.md`/`.txt` 编辑态语音面板打开「专有名词」弹窗；项目/全局/生效计数；批量粘贴去重；下次校对立即使用无需重启；非法/超限明确报错且原词表不变 | T009 11 条弹窗 + T010 73 条接线 + T007 21 条路由（非法/超限/清空）+ T013/T014 假模型即时生效 | **未跑**（真实浏览器/真栈） | 自动化断言通过；无真实浏览器操作/截图 |
| 3.2.2 | 普通成员只读、保存禁用；直接 PUT project 403 | T009 只读用例；T007 非属主 403 | **未跑**（真实浏览器/真栈） | — |
| 3.2.3 | 非成员 GET/PUT project 403 不泄露；两项目互不影响 | T006/T007/T004 隔离与 403 用例 | **未跑**（真实浏览器/真栈） | — |
| 3.2.4 | 平台系统管理员非 owner 可读写全局，但 PUT 该项目词表 403 | T007 拒绝矩阵；T006 admin 快照 | **未跑**（真实浏览器/真栈） | — |
| 3.3.1 | 真栈同一篇 `.md` 录音：词表专名正确、无 `〔?原词〕` 过度标注；修改词表后下一次录音/校对立即变化、不重启内核/STT | 假模型 prompt 捕获（T013/T014）验证词表进入提示词与顺序/截断/即改即生效 | **未跑**（真栈文章/真实模型/人工质量） | 不以单测冒充真实模型质量；运行内核不含 032 代码 |
| 3.3.2 | 清空项目/全局词表回退无词表基线；旧 env/请求 `glossary` 兼容且管理界面不展示 env 词条 | T005/T011/T013/T014/T015（空表、env 不导入/只读兼容、旧请求） | **未跑**（真栈/真实模型） | 自动化覆盖通过 |
| 3.4 | 清理与交付检查（`.env.local`/临时 yaml/8002 仓库配置/默认 hotwords/仓库不含验证词/D:\openhive-stack-state） | 默认守卫 2 pass；清理命令实测见 §6 | **已执行清理检查**（非真栈验收） | 事实见 §6；未改 `D:\openhive-stack-state` |

## 6. 清理确认（quickstart §3.4，T017 实际命令与结果）

以下均为本机只读检查（`.env.local` 不打印任何值）与允许的临时文件清理：

1. **主检出 `D:\project\study\openhive\openhive\packages\opencode\.env.local`**
   - 命令：`grep -o '^[A-Za-z_][A-Za-z0-9_]*' <file> | sort`；`grep -c '^OPENHIVE_VOICE_GLOSSARY' <file>`；`wc -l < <file>`
   - 实得：键名仅 `PG_DATABASE`、`PG_HOST`、`PG_PASSWORD`、`PG_POOL_MAX`、`PG_PORT`、`PG_USER`（PG_* 保留）；`OPENHIVE_VOICE_GLOSSARY` 计数 `0`；文件 11 行。未输出任何值/密钥。
2. **`C:\Users\Administrator\AppData\Local\Temp\2pass-verify.yaml`**
   - 检查存在性：**ABSENT**（不存在）。T015 已删除，T017 复核仍不存在。
3. **8002 运行配置与状态**
   - 进程命令行（Win32_Process）：`D:\pythoninstall\python.exe -m stt_2pass --config D:\project\study\openhive\openhive\deploy\voice\stt\2pass\configs\2pass.yaml --host 127.0.0.1 --port 8002`（指向仓库正式配置，不指向临时 yaml）。
   - `GET http://127.0.0.1:8002/readyz` → HTTP 200 `{"status":"ready"}`。
   - 最新 STT 启动日志：`"hotword_count": 0`（`2026-12-28T03:29:42.394708Z`，对应当前 8002 进程 11:29:23 启动）。
   - 未重启/未杀 8002 进程；仅只读探针。
4. **工作树默认配置 `deploy/voice/stt/2pass/configs/2pass.yaml`**
   - 实得第 41 行：`hotwords: []`；主检出同文件第 42 行同为 `hotwords: []`（只读检查，未改动）。
   - 工作树 `deploy/voice/stt/2pass/configs` 与 `packages/opencode/.env.example` 检索验证文章词条（`循证行动|无淡季|帕克兰|弗雷德·塞里斯|梅赫兰·阿萨迪|2pass-verify`）→ 无命中。
   - 工作树 `packages/opencode/.env.example` 检索 `OPENHIVE_VOICE_GLOSSARY` → 无命中；`.env` 不存在（未命中/无此文件；仅兼容读取源码/测试夹具出现，非默认配置）。
5. **默认值守卫测试**
   - `cd packages/opencode && timeout 300 bun test test/server/voice032-defaults.test.ts`
   - 实得：`2 pass / 0 fail / 7 expect() calls`，1.67s，退出码 0。
6. **临时启动脚本清理**
   - 已删除陈旧临时脚本：`C:\Users\Administrator\AppData\Local\Temp\start-openhive-stt-8002-verify.cmd`、`C:\Users\Administrator\AppData\Local\Temp\start-openhive-stt-8002-compat.cmd`（实得 `DELETED`）。
   - 保留当前可用脚本 `C:\Users\Administrator\AppData\Local\Temp\start-openhive-stt-8002.cmd`（指向仓库正式配置；未删运行中进程，未删任何仓库文件）。
7. **持久状态根**
   - T017 未对 `D:\openhive-stack-state` 执行任何写入/删除/配置修改；未重启真栈/内核，未改主检出受版本控制文件。

## 7. 缺口、未跑与延迟 minor

| 项 | 本机状态 | 说明/原因 |
|---|---|---|
| 真 PG `migrate.real-pg.test.ts` | **未跑（默认 skip）** | 实跑 `0 pass / 3 skip / 0 fail`；无目标 PG 环境，未执行 `test:real-pg`。表清单已静态更新，需目标机另行记录迁移见证。 |
| 真实浏览器/真栈人工验收（权限/弹窗/保存即生效/空表清理） | **未跑** | 运行中 3010/4711 启动于 08:42，早于 032 实现；按要求不重启、不改状态根；无真实浏览器截图/操作记录。自动化组件/路由覆盖不能替代真栈人工验收（TDD-009）。 |
| 真实模型/真实文章语音质量（专名与 `〔?原词〕` 表现） | **未跑** | 无真实模型调用/真实录音验收；只做了假模型 prompt 捕获。 |
| 多 STT 节点/nginx/STT 按会话热词/80 条截取 | **未跑 / 不适用 MVP** | 属 Phase 2 / Out of Scope；本 MVP 未改 STT 启动层/WS/队列；031 diarization 多节点部署约束亦在 Phase 2。 |
| 项目删除后的 `auth.voice_glossary` 孤儿行清理 | **已修复（评审修复轮）** | 评审前为已接受缺口；修复轮在 `archive.ts` 项目删除完整分支（删成员关系之前）调用 `removeVoiceGlossaryForProject(pg, projectId)`，只删目标项目 `scope='project'` 行，全局与其他项目不动；`openhive-voice-glossary 项目删除` 用例先红后绿（见 §8）。 |
| STT 运行期矩阵（docker compose/容器/状态矩阵） | **未跑** | 本机无 docker/nginx；`assert-assets.ts` 静态 164 项通过，运行期项未跑。 |
| `packages/app/src/i18n/parity.test.ts` | 预存基线失败（非 032） | 4 pass / 1 fail；基线缺 88 个 key（87 个既有 voice.*），032 新增 35 个 en/zh key（初版 23 + 最终评审 12）后 `ar` 缺 123；按契约只落 en/zh，回退英文。 |
| 根全量 oxlint | 预存无关 error | `packages/session-ui/src/v2/components/prompt-input/index.tsx:179`；032 目标文件 oxlint 0 errors。 |
| T001 迁移约束变异 | 部分 | 仅变异的全局唯一索引过滤；scope 闭集/长度 CHECK 未单独变异。 |
| T003/T007 真实并发/真 PG 错误分支 | 部分 | 锁已改为 64 位 `pg_advisory_xact_lock(hashtextextended(lockKey, 0))`（评审修复轮，PGlite 实测通过）；PGlite 单会话仍不能证明真实并发，真 PG 23505/40001 分支未跑。 |
| FR-020 提示词护栏行为变异 | 部分 | 有 prompt 断言与既有 prompt 回归；无本 feature 新增的护栏行为级变异（仅 T016 标签覆盖变异）。 |
| FR-024 未要求功能行为级变异 | 部分 | 由静态默认守卫、覆盖守卫、STT 回归与审查守护；无「新增 Out-of-Scope 功能」行为级变异。 |
| T006/T007 身份门空体 401 | **已修复（评审修复轮）** | `OPENHIVE_REQUIRE_USER_ID=1` 时 `user-identity.ts` 中间件改为回 `{error:"unauthorized",code:"unauthorized"}` JSON（先红后绿，见 §8）；路由无门 401 JSON 既有验证保留。 |
| T008 失败路径 FR 标签/存储探针清理 | 部分修复 | localStorage spies 已在 `finally` 恢复（评审修复轮）；4 条失败路径测试标题未带 `[FR-015]/[FR-016]` 仍保留（不影响覆盖守卫，因有其它带标签用例）。 |
| T009/T012 i18n 与前端小项 | 部分修复 | 评审修复轮：切词/相等/覆盖判定抽到 `voice/glossary-terms.ts` 共用并有单测；新增真实 `DialogSettings` 页签接线测试（管理员/非管理员，go 见 §8）；弹窗加载 403 转只读、保存中禁用取消；默认 `createGlossaryApi()` 分支两组件均有测试；i18n parity 正式登记例外。仍保留：Escape/遮罩关闭未直接测；toast 测试用 v1 region；英文文案 "enumeration commas" 待润色；覆盖确认 GET→PUT 间仍有 TOCTOU 窗口（无服务端版本号，AX 级保护，服务端以 advisory lock 串行化最终写入）。 |
| T010 真浏览器焦点/裸挂载 | 延迟 minor | 无 `DialogProvider` 会按仓库约定抛错（已移除静默降级）；真实浏览器焦点未验。 |
| T011 日志断言负向 | 延迟 minor | 只断言「不含词条原文」，删 `console.warn` 仍绿；文档顺序已在 T017 对账。 |
| T013/T014 注释/覆盖表述 | **已修复（评审修复轮）** | 新增 `openhive-voice-glossary-e2e.test.ts`：真实 `HttpApiApp.routes`（含 `server.ts` 的 `OpenhivePg.layer` 接线）＋ 真 PGlite ＋ 真 `POST /openhive/project` 建项目/目录 ＋ 真 `InstanceStore`/`Project.resolve` ＋ 真 PUT 词表 → `/proofread`、`/paragraph`、`/record` 模型提示词均带项目词与全局词，清空后项目词立即消失（并做过去接线变异：拆掉 proofread 的 `Layer.provide(OpenhivePg.layer)` ⇒ 该用例红）。 |
| T015 默认守卫范围/脚本 | 部分修复 | 评审修复轮：守卫扩至 `packages/app/src`、`packages/auth/src` 与 `.env.local`（存在即扫、跳过 `*.test.*`）；提示词示例只按原文片段豁免不整行豁免；`hotwords` 标量读取只看首个键；保留的 `start-openhive-stt-8002.cmd` 指向仓库配置。T017 已删除 verify/compat 两个陈旧脚本。 |
| T016 覆盖守卫范围 | 说明 | 评审修复轮后固定 19 文件显式清单（9 新增 + 10 共享 `[032]` 标题；新增 e2e 与 `dialog-settings-v2.test.tsx`）；排除 `i18n/voice.test.ts` 与守卫自身；分母/旧标签污染自测防假绿。 |

## 8. 代码评审修复轮（2026-12-28，`multi-tenant` 合并后）

> 评审对象：`git diff 14a96138ab..d0556b09bc`（032 全量）。本节记录按评审结论（1 Critical + 9 Important + 若干 Minor）完成修复后的实测事实；历史 T001–T017 摘要保留原貌，冲突处以本节为准。

### 8.1 Critical · 弹窗生命周期

- **修复**：`packages/ui/src/context/dialog.tsx` 的 `useDialog().show/push` 改为返回 `{close()}` 句柄（挂载前 close 取消挂载；`dismiss(id)` 只移除指定弹窗、不误关堆叠在上面的其他弹窗；仍保留原 100ms 关闭动画路径）；`DocumentVoice` 打开弹窗时捕获项目 ID 并持有句柄，在**卸载 / 切换 `props.path` / 分屏变化 / 所在栏隐藏 / 面板收起**时显式关闭。
- **RED→GREEN**：`voice-panel.test.tsx` 新增 3 条（卸载后不残留、切路径关闭旧项目且重开绑定新项目、隐藏/分屏关闭）；修复前 `33 pass / 3 fail`，修复后 `36 pass / 0 fail`（现含后续测试共 36 条）。
- 未改用全局 owner 自动销毁，避免误伤既有「菜单项打开弹窗后菜单卸载」类用法。

### 8.2 Important 修复与验证

| 评审项 | 修复/验证 | 证据 |
|---|---|---|
| `server.ts` 的 `Layer.provide(OpenhivePg.layer)` 生产接线无测试 | 新增真实 `HttpApiApp.routes` 端到端用例（真实 PGlite + 真实 `POST /openhive/project` 建项目/目录 + 真实 `InstanceStore`/`Project.resolve` + 真实 PUT 词表 → `/proofread`、`/paragraph`、`/record` 的模型提示词都带项目词＋全局词，清空后项目词立即消失） | 新增 `openhive-voice-glossary-e2e.test.ts`；做过去接线变异：把 `OpenhiveVoiceProofread.routes.pipe(Layer.provide(OpenhivePg.layer))` 拆成裸 `routes` ⇒ 该用例 `0 pass / 1 fail`（`Expected to contain: "端到端项目词"`），还原后通过 |
| FR-018 缺真实 PUT → 下一请求跨层测试 | 同上 e2e；该用例还覆盖浏览器生产通道（`openhive_project` cookie → project-location 改写目录），而非显式项目头 | 同上 |
| 自动词表读取无超时、串行查询 | `默认解析超时毫秒 = 2500`，整段 `解析项目词表` 用 `Effect.timeoutOrElse` 有界 fail-open；成员读路径项目词/全局词并行 `Effect.all`；测试注入 `超时毫秒: 25` 验证实例/成员/DB 挂起均返回空词表，另用闸门 Promise 证明两笔查询并行 | `openhive-voice-glossary-store.test.ts` 新增 4 条，先红（4 条超时失败）后绿，当前 `24 pass` |
| `OPENHIVE_REQUIRE_USER_ID=1` 时空体 401 | `middleware/user-identity.ts` 改为 `{error:"unauthorized",code:"unauthorized"}` JSON；`user-identity.test.ts` 新增 JSON 断言；`openhive-voice-glossary-route.test.ts` 三处门开断言同步改为 JSON | `user-identity.test.ts` `19 pass`；route 测试 34 pass |
| 默认值守卫范围窄、整行白名单 | `voice032-defaults.test.ts` 扩扫 `packages/app/src`、`packages/auth/src`、`.env.local`（存在即扫、跳过 `*.test.*`），分母守卫断言三类源码各有足够文件；提示词示例只抹掉原文片段 `前文「帕克兰健康中心」后文「怕柯南」应改为「帕克兰」`，同行其他位置出现词条仍命中 | 实跑 `2 pass / 0 fail / 10 expect` |
| i18n parity 与证据口径 | 正式登记例外：032 新增 35 key 只落 en/zh，其他 60 locale 缺 88 旧 key + 35 新 key = 123，运行期合并英文基线；contracts/evidence 数字统一为 35/123 | 见 §3 预存失败与 §7；`parity.test.ts` 仍为预存 4 pass / 1 fail |
| Resolver `InstanceRef.project.id` 与 `ProjectV2.resolve` 可能不一致 | 真实 e2e 已用 openhive 建项目流程（`.git/opencode` 缓存 UUID、无 remote）验证 `InstanceRef.project.id` 与 `project_member`/`project_ext` 一致；`voice-glossary-store.ts` 文件头写明该已验证边界与「未来接 remote 必须回改」的告警 | e2e 通过；remote-origin 场景本机未造夹具验证（已登记） |
| 项目删除不清理 `auth.voice_glossary` 孤儿行 | auth 新增 `removeVoiceGlossaryForProject`；`archive.ts` 项目删除完整分支在删成员关系**之前**清理仅本项目 `scope='project'` 行（全局与其他项目不动）；新增删除测试 | `openhive-project-delete.test.ts` 新用例先红（删除后本项目仍 1 行）后绿；全套 `13 pass / 102 expect` |
| TDD/证据缺口：默认 API 分支、DialogSettings 真实接线、FR-001 行为、FR-020/SC-006 | 弹窗/设置页新增未注入 `api` 时走默认 `createGlossaryApi()` 的 fetch 探针测试；新增 `dialog-settings-v2.test.tsx` 用真实 `DialogSettings` + 真实 `AuthSessionProvider`/`TabsV2`/`DialogProvider`（仅将无关设置标签页与 layout/tabs/server-sync 桩化），管理员可见并加载全局词、非管理员不出现页签/内容；auth 新增 FR-001 作用域闭集行为测试；SC-006 按实际把 FR-020/FR-024 仍标部分 | dialog `23 pass / 219 expect`；settings `22 pass / 241 expect`；dialog-settings `2 pass / 7 expect`；coverage 守卫清单扩为 9 新增 + 10 共享 = 19 文件，`5 pass / 72 expect` |

### 8.3 一并修复的 Minor

- 词条校验拒绝 Unicode 控制字符（`\p{Cc}`：NUL/BEL/DEL/C1）与未配对代理项，返回 400 `invalid_term` 而非落 PG 500；合法配对代理项（星面字）仍接受（auth 测试 `37 pass / 171 expect`）。
- 弹窗保存中禁用「取消」按钮（RED 后绿，dialog 测试断言 `voice-glossary-cancel.disabled === true`）。
- 加载 403 转只读（`VoiceGlossaryDialog` 新增 `readonly` 状态，文本域只读可读、显示 `voice.glossary.readonlyProject` 而非 `loadFailed`）；settings 原有 403 只读保留。
- 409 映射收窄：仅 `23505/23514/40001/40P01/55P03` → `409 constraint_conflict`，`23503` 外键等 → `500 internal_error`；路由测试新增 `fk-new` 触发器分支；变异复验：把映射改回 `startsWith("23")` ⇒ 该用例 `Expected 500 Received 409`，还原通过。
- 并发锁从 32 位 `hashtext(lockKey)` 改为 64 位 `hashtextextended(lockKey, 0)`（PGlite 实测支持；测试断言同步更新并先红后绿）。
- `MAX_GLOSSARY_TERMS` 改由 `VOICE_GLOSSARY_LIMITS.effective` 派生，消除双常量。
- GET 项目词表不再二次调用 `成员角色`：`过门` 返回值增加 `角色` 字段供 voice-glossary 复用；`openhive-case-ui-routes.test.ts` 回归 `24 pass`。
- 前端切分/相等/覆盖判定从弹窗与设置页重复实现抽到 `packages/app/src/voice/glossary-terms.ts`，新增 2 条单测（`glossary-api.test.ts` 现 `19 pass / 120 expect`）。
- `glossary-api.test.ts` 的 localStorage spies 在 `finally` 恢复；`quickstart.md` 修正不存在的 `openhive-voice-glossary.test.ts` 引用为 store/route/e2e 三条；contracts 更新 401 统一 JSON、非成员全局可读、超时/并行、弹窗生命周期/覆盖确认/403 只读/i18n 例外。

### 8.4 未修/接受的残余（如实登记）

- 覆盖确认的 GET→PUT 窗口仍是 TOCTOU：服务端无版本号/条件写协议；MVP 以服务端 advisory lock 串行化最终写入 + UI 二次确认缓解，未改 API 契约。
- 老项目 `project_ext` 属主经 voice-glossary HTTP 路由未新增专用用例（复用 `成员角色` 与既有项目成员/资产测试；store 层已有非成员/成员/每用户库路径）。
- 旧 `glossary` prop 经 `RichtextView` 传至控制器的链路仍由既有的 `voice031-panel`/`voice031-session-controller` 单测覆盖，未在 `voice-richtext` 重新断言；`DocumentVoice` 层保持不变。
- 真 PG（`migrate.real-pg.test.ts` 仍 0 pass / 3 skip）、真栈/真实模型/真实浏览器人工验收仍未跑；本节所有 PGlite/e2e 结果不得冒充真 PG/真栈。
- FR-020 仍为提示词契约/提示词回归级验证，无新增行为级变异；FR-024 无「新增 Out-of-Scope 功能」行为级变异；Escape/遮罩打开弹窗关闭仍未直接测。
- `DialogSettings` 测试对无关 tabs 子组件使用 `mock.module` 桩（`mock.restore()` 于 `afterAll`），真实被测对象是 `DialogSettings` 的电连接线 + `SettingsGlossaryTabTrigger/Content` + `SettingsGlossaryV2` + 默认 `createGlossaryApi()`。

### 8.5 本轮实跑门禁

| 范围 | 命令 | 结果 |
|---|---|---|
| auth 词表 | `cd packages/auth && timeout 240 bun test src/voice-glossary.test.ts` | `37 pass / 0 fail / 171 expect`（含新增控制字符与 FR-001 行为用例）；`project-member.test.ts` 联跑 `64 pass` |
| opencode 相关（含 e2e） | `cd packages/opencode && timeout 360 bun test --timeout 90000 test/server/openhive-voice-glossary-store.test.ts test/server/openhive-voice-glossary-route.test.ts test/server/openhive-voice-glossary-e2e.test.ts test/server/openhive-voice-proofread*.test.ts test/server/openhive-voice-structure*.test.ts test/server/voice032-defaults.test.ts test/server/voice032-fr-coverage.test.ts test/server/user-identity.test.ts` | `280 pass / 0 fail / 1740 expect / 14 files` |
| opencode 项目删除 / case UI 回归 | `bun test test/server/openhive-project-delete.test.ts`；`bun test test/server/openhive-case-ui-routes.test.ts` | `13 pass / 102 expect`；`24 pass / 111 expect` |
| app 单元 | `cd packages/app && timeout 240 bun test --conditions=solid --preload ./happydom.ts src/voice/glossary-api.test.ts src/i18n/voice.test.ts` | `31 pass / 0 fail / 715 expect`（glossary-api `19`；voice.test `12`） |
| app 组件 | `cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts voice-panel/voice-richtext/voice-glossary-dialog/components glossary/dialog-settings` | `123 pass / 0 fail / 1536 expect / 5 files`（单文件：dialog `23`、settings `22`、dialog-settings `2`） |
| typecheck | 四包 `bun run typecheck`（auth/ui/opencode `tsgo --noEmit`，app `tsgo -b`） | 全部退出 0 |
| oxlint（变更 24 文件） | `timeout 180 bunx oxlint <24 changed files>` | `29 warnings / 0 errors`（全为既有测试代码风格的 unsafe-assertion 类 warning，无 error） |
| STT pytest | `cd deploy/voice/stt/2pass && PYTHONUTF8=1 PYTHONPATH="D:/stt-server/src;." timeout 120 python -m pytest tests -q` | `66 passed in 0.73s` |
| FR 覆盖守卫 | `cd packages/opencode && timeout 120 bun test --timeout 30000 test/server/voice032-fr-coverage.test.ts` | `5 pass / 0 fail / 72 expect`（19 文件清单） |
| i18n parity（预存失败） | `cd packages/app && timeout 120 bun test --conditions=solid --preload ./happydom.ts src/i18n/parity.test.ts` | `4 pass / 1 fail / 797 expect`（缺 123 含 35 新增，正式例外） |
