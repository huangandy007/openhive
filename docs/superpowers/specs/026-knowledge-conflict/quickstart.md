# Quickstart：知识冲突提示（026）验证指南

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | 实现阶段按此逐段验证；本文件不是实现代码或完整测试套件。

前置：

- 仓库根 `D:\project\study\openhive\openhive`（或等价 checkout），分支/工作区包含 026 实现产物；
- Python 3.8+（仅标准库）、Bun 可用；全程本地/内网，不联网；
- 测试命令带 `timeout`；禁止在仓库根执行 `bun test`；不新增 npm/Python 依赖；如执行过 `bun install`，核对 `git diff --stat bun.lock` 为空。

## 1. 共用口径与同步测试（FR-002）

```bash
cd skills/case-staff
timeout 120 python -m unittest scripts.tests.test_conflict_definition_sync -v
```

预期：

- 通过；用例分别断言源头 `docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json` 与两份副本逐字节相同：
  - `skills/case-staff/scripts/lib/conflict_definition.json`
  - `skills/personal-work-kb/scripts/lib/conflict_definition.json`
- 手工变异验证：临时改动任一 skill 副本一个字符后重跑 ⇒ 对应用例变红；还原后恢复绿（验证完确认 `git diff` 无副本残留改动）。

## 2. 专案侧 A 线（US1 / US2 / US3 / US7 脚本与数据，MVP）

### 2.1 初始化与空态

```bash
cd skills/case-staff
python scripts/init_case.py --root <临时案件目录> --case-name 测试案 --json
```

预期：退出 0；`<临时案件目录>/.conflicts.json` 存在且为规范空文件（`version: 1`、非空 `project`、`records: []`），非零字节；再次运行 `init_case.py` 不覆盖已有文件。

### 2.2 候选生成（零 LLM、零写）

准备一份输入 JSON（结构见 [contracts/conflict-cli.md](contracts/conflict-cli.md) §1.2），在临时案件目录运行：

```bash
python scripts/conflicts.py check --root <临时案件目录> \
  --operation person_report --input <输入.json> --dry-run --json
```

预期：`ok:true`、`data.mode == "candidates"`；`candidates` 每条都有非空 `new_side` / `old_side` 的 `path/location/quote` 与 `evidence`；硬冲突候选 `mode == "hard"` 且带 `hard.type == "硬冲突"`、`confidence == "须处理"`；语义候选 `mode == "semantic"`；不传 `--judgments` 时不写、不创建 `.conflicts.json`；`--dry-run` 后文件哈希不变。

### 2.3 判定、留痕、幂等与回执

```bash
python scripts/conflicts.py check --root <临时案件目录> \
  --operation person_report --input <输入.json> --judgments <判定.json> --json
```

预期：

- 合法判定生成 `待处理` 记录，`id` 符合 `cf-[0-9a-f]{16}`，可由 `project/type/key` 重算一致；`records` 无重复 `id`。
- `session_block` 含冲突编号、类型、置信分级、本次/已有、依据与四个固定选项；`receipt` 在有冲突时为 `null`。
- 无冲突判定（`judgments: []` 且无硬冲突）时 `data.conflicts == []`，`receipt` 精确等于：
  - `已比对：与专案台账无冲突（比对 <N> 个对象）`
  - 且 `.conflicts.json` 被创建为合法空文件。
- 缺任一侧原文/出处、引用不是候选子串、出处与候选不符的判定被丢弃，顶层 `warnings` 有记录且不生成冲突记录。
- 重复运行同一输入/判定：不新增第二条；新记录数 `new_ids` 为空，既有 `待处理` 保持在 `conflicts` 中。
- `--dry-run` 返回相同计算但磁盘零改动。

### 2.4 四选项与日志同步

```bash
# ③ 暂存待核实
python scripts/conflicts.py resolve --root <临时案件目录> \
  --id <cf-id> --choice 暂存待核实 --operator 验证人 --json
# 再次检查：待核实闭环不新增记录
python scripts/conflicts.py check --root <临时案件目录> \
  --operation closeout_plan --input <输入.json> --judgments <判定.json> --json
# 批量全部选①
python scripts/conflicts.py resolve --root <临时案件目录> \
  --all-pending --choice 以新为准 --operator 验证人 --json
```

预期：

- ③ 后记录 `status == "待核实"`、`resolution.choice == "暂存待核实"`；`变更日志.md` 追加一行（含日期、编号、双方摘要、选择、依据），与 JSON 同一步完成（人为让日志写入失败时返回退出 4 `commit_failed`，两文件保持原状）。
- 再次 `check` 命中同一 `id`：`existing_pending` 含该 id，`new_ids` 为空，不新增第二条。
- `--all-pending --choice 以新为准` 把所有未决（待处理+待核实）改为 `已处理`，每条追加日志；再次同选择执行返回 `ok:true, changed:false`，不重复追加日志。
- `已处理` 记录改选其它选项 → 退出 1 `conflict_already_resolved`，零写入。
- `.conflicts.json` 被写成 `{` 等损坏内容时：`check`/`resolve` 退出 1、`code == "conflicts_corrupted"`、`message` 以 `本次未完成冲突比对` 开头、不覆盖损坏文件；界面场景显示 `读取失败`。

### 2.5 五个 A 线确认节点夹具

```bash
cd skills/case-staff
timeout 300 python -m unittest scripts.tests.test_conflicts -v
timeout 300 python -m unittest discover -s scripts/tests -v
```

预期：`oral_entry`、`z_d`、`person_report`、`closeout_plan`、`stage_board` 各有文档步骤断言 + 固定夹具按 operation 调 `conflicts.py check` 的用例（节点脚本本身不调用 conflicts.py，真实 LLM / 会话按 SKILL 执行属缺口）；口供/笔录走 `z_d`；已签发/已发放文档只读识别；无冲突与脚本失败回执固定短语；`SKILL.md` 标题集合与 10 份 references 精确断言仍绿（未新增标题/文件）；`init_case` 精确计数断言随空文件更新并全绿。

## 3. 知识库侧 B 线（US4，第二期）

```bash
cd skills/personal-work-kb
python scripts/init_kb.py --root <临时知识库目录> --project-type private --json
timeout 300 python -m unittest scripts.tests.test_conflicts -v
timeout 300 python -m unittest discover -s scripts/tests -v
```

预期：

- 初始化生成规范空 `.conflicts.json`；`test_package.py` 中顶层脚本数量断言更新为 12（新增 `conflicts.py`）、初始化文件数更新为 26（新增 `.conflicts.json`），其余包结构（`<80` 文件、LICENSE/NOTICE、禁网 import 扫描、references 10 份等）全绿。
- 夹具使用 `register_docs` / `create_page` 两个 operation（直接调 `conflicts.py check`；`register_docs.py` / `create_page.py` 未改），候选来源覆盖 `台账.tsv` live 行、`wiki/` 摘要/主题/实体页、`raw/` 原文；权威序与草稿排除断言通过。
- `resolve --choice 以新为准`：同一次 `journal.commit` 更新 `.conflicts.json`、`log.md` 与旧 wiki 页 `## 不同说法`（含之前说法、原因、依据编号、`已被取代` 标记）；失败回滚后三处保持原状。
- 选项②/③不写定论，只在记录/日志及页面既有待核/矛盾位置留标记；摘要/主题页模板补 `## 不同说法` 后相关模板断言通过；查询夹具可追到「张三曾被列嫌疑人、因何排除、依据材料」。
- `lint_kb.py` 未新增悬空检查（第三期不做）。

## 4. 平台展示（US5 / US6 / US7 界面部分，第二期）

组件/单元测试（在受影响 package 内，带 `timeout`）：

```bash
cd packages/app
timeout 300 bun test --isolate --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/project/conflict-entry.test.tsx \
  src/project/conflict-file.test.ts \
  src/project/conflict-surface.test.ts \
  src/center/case-views/conflicts.test.tsx \
  src/center/case-view.test.tsx \
  src/center/session-edits.test.ts \
  src/pages/layout-new.test.tsx \
  src/pages/layout-new-wiring.test.tsx \
  src/ai-session/session-panel.test.tsx \
  src/ai-session/send-to-session.test.ts
```

预期：

- 解析/计数：只数 `status=待处理 && confidence=须处理`；建议复核/重复/待核实不混入；合法空 `records` 显示 `冲突提示：0`（不是读取失败）；缺失、损坏、读失败（`undefined`）横带显示紧凑固定短语 `冲突提示：失败`（悬停详情卡说明读取失败），清单页显示 `读取失败`。
- 门控：`enablement.skills()` 为 `undefined` 或未含 `专案内勤`/`个人业务知识库` 时不渲染冲突段且不读文件；普通项目不显示。既有案件提醒（「新提醒 N 条」默认态 / 并列态「案件提醒：N / 0 / 失败」）行为、点击、计数测试零回归。
- 路由：点击 `冲突提示：N` 或 `冲突提示：失败` 打开 `case://<projectId>/conflicts/all`；`CaseView` 在 `api` 缺省（无 `CaseDetailApi`）时仍可渲染冲突清单页；提醒页与冲突页数据/计数互不影响；悬停或键盘聚焦约 400ms 显示 `TooltipV2` 详情卡（只含状态 / 数量 / 点击提示，不拦截点击）。
- 清单页：三组、每条四要素与四选项、建议复核标记、重复低优先；读取失败与空状态区分；「去会话处理」预填文本含冲突编号与选项/已选选择、不调用自动发送；记录有 `session_id` 时会话导航/一次性待预填槽按契约工作。
- 重读：模拟 `.conflicts.json` 变更事件信号、窗口焦点恢复、重新进入页面、完成裁决后文件变化 ⇒ 横带计数与清单重新读取更新；迟到回包被版本守卫丢弃；不调用提醒刷新 API。

真栈/手工验收（按仓库既有真栈启动与验收流程执行）：

1. 打开启用了 `专案内勤` 或 `个人业务知识库` 的项目；在项目根放置含 3 条待处理+须处理、2 条待核实、若干建议复核/重复的合法 `.conflicts.json`。
2. 右栏顶部横带与「案件提醒：N」等宽并列显示 `冲突提示：3`，悬停显示详情卡「待处理冲突 3 条（仅统计须处理）」+「点击打开冲突清单」；建议复核/重复/待核实不混入；只含非须处理记录时显示 `冲突提示：0`；点击打开中栏「冲突」清单页，三组展示正确。
3. 删除/写坏 `.conflicts.json` ⇒ 横带显示 `冲突提示：失败`（悬停详情卡说明读取失败，不是 0），中栏清单页显示 `读取失败`（不是空清单）；打开未启用两技能的项目 ⇒ 不渲染冲突段。
4. 在会话/中栏完成一条裁决（文件更新）或切回页面焦点 ⇒ 横带重读数字随之变化；提醒横带既有刷新不受影响；右栏 AI 对话交互既有用例/手工回归通过。
5. 核对改动面：`git diff --name-only` 无 `packages/opencode/**`、无新增平台数据库表/后端路由、右栏 `session-panel.tsx` 未改。

## 5. 质量门禁

```bash
# 受影响 package（仓库根）
bun run typecheck
bun run lint

# skills（各自目录）
cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests -v
cd ../personal-work-kb && timeout 300 python -m unittest discover -s scripts/tests -v
```

- 所有命令按实得输出记录；未跑/环境跑不了的写入缺口表；
- 变异验证按 spec TDD-004 的 11 项逐项做并记录「拆哪一处 → 红哪几条」；真实模型语义判定冒烟单列缺口，不用确定性桩测试冒充。

## 6. T018 实测证据与缺口表（2026-12-15，本机 Windows；含修复轮 1、final-review 修复轮与 code review 修复轮）

以下均为本次实际执行命令与实得输出摘要（工作区 `026-knowledge-conflict`；T018 基线 `1306a40e62`，final-review 基线 `8ea72e19aa`，code review 修复提交 `32238c8002`、`7c318807e0`；命令均带 `timeout 300`，未跑 `bun install`）。

### 6.1 两 skill 全量 unittest（含 code review 修复轮重跑）

```bash
cd skills/case-staff
PYTHONIOENCODING=utf-8 timeout 300 python -m unittest discover -s scripts/tests -v
# 实得：Ran 1034 tests in 78.765s — OK（退出 0）

cd ../personal-work-kb
PYTHONIOENCODING=utf-8 timeout 300 python -m unittest discover -s scripts/tests -v
# 实得（packages/app 提交后）：Ran 683 tests in 35.365s — OK（退出 0）
# 注：packages/app 提交前同命令实得 Ran 683 tests in 35.336s — FAILED (failures=1)，
# 唯一失败为 ZeroSourceDiffTest 断言 packages/ 工作区为空（当时本轮 packages/app 改动尚未提交）；
# 提交后重跑全量 OK。
```

T018 及 code review 修复轮新增用例（均已包含在全量中；Python 用例名 `test_frNNN_<slug>`，TS 用例标题含 `FR-NNN`，覆盖由 traceability 机器校验）：
- code review 修复轮新增：KB 候选期（无 `--judgments`）残留 journal 不恢复（FR-038）、KB lint 忽略 `.conflicts.json`（FR-013）、case 候选期 advisory 退出 0 不阻塞（FR-028）、case 选项渲染与只做矛盾判定（FR-021/FR-023）、路径保护当前项目 fail-closed（FR-045）、FR-001/FR-003 定义同步与 traceability 审计（`test_conflict_traceability.py` 校验 FR-001..FR-051 直接覆盖）。
- final-review 修复轮新增/调整用例（FR-006/FR-010/FR-015/FR-038/FR-047）已包含在上述全量中：malformed 结构化台账 fail closed、CJK 散文姓名与更长已登记姓名消歧、单一 event.listen 与 root-only `.conflicts.json`、KB check 判定期（`--judgments`）读取前恢复 residual journal；候选期零写不恢复、SSR no-op 订阅清理；详细红/绿与变异记录见任务报告。
- 静态零 LLM / 零网络 / 无外部命令 AST 扫描：种子文件先逐一校验存在且为文件（缺失/目录直接失败）；本地 import 闭包解析覆盖绝对 `import a.b` / `from a.b import x`、相对 `from . import x` / `from .mod import x`、包目录与 `__init__.py`（正确定位模块文件、包 `__init__.py`、namespace 目录与包导出名）；任何本地/相对 import 无法解析会收集并显式失败，不静默忽略。断言完整闭包精确集合：专案侧 10 个文件（`scripts/conflicts.py`、`init_case.py`、`sync_docs.py`、`validate_case.py`、`lib/__init__.py`、`lib/conflict_store.py`、`lib/constants.py`、`lib/tables.py`、`lib/blocks.py`、`lib/fingerprint.py`），KB 侧 11 个文件（`scripts/conflicts.py`、`lib/__init__.py`、`lib/blocks.py`、`lib/conflict_store.py`、`lib/constants.py`、`lib/frontmatter.py`、`lib/fsops.py`、`lib/index.py`、`lib/journal.py`、`lib/schema.py`、`lib/tsv.py`）。扫描器合成自检覆盖：种子缺失/非文件报错、相对与包 `__init__.py` 正样本、missing 本地/相对 import 反样本、植入禁用 import、动态导入调用（`importlib.import_module` / `__import__` / `builtins.__import__`）、外部执行（`os.startfile` / `os.posix_spawn` / `os.spawn*`）；注释、字符串、docstring 不误报。
- 断网确定性与运行期守卫：**本修复轮所谓「断网验证」= Python 运行期 import 守卫（拦截 `builtins.__import__` 与 `importlib.import_module`，禁用根与静态扫描集合同步，含 urllib3/websockets/pty/模型库等，并自检拦截 `socket`/`openai`/`urllib3`、放行 `json`）+ AST 静态扫描闭包；不是操作系统级真断网或抓包。** 候选期两次运行 stdout 逐字节一致且零写；判定期硬冲突固定 `_now_iso` 后两份独立 root 的 stdout 与 `.conflicts.json` 逐字节一致（金标准独立计算 key/id）。
- 故障注入：损坏 JSON（非法 JSON / 结构错误 / 版本错误）⇒ 退出 1 `conflicts_corrupted`、固定前缀、零写；`check`/`resolve` 注入运行时异常 ⇒ 退出 2 `internal_error`、固定前缀、无 Traceback、零写；提交阶段注入第二文件/第二条目失败 ⇒ 退出 4 `commit_failed`、原文件字节不变、无 `.tmp` 残留、KB 无残留 `.kb-journal.json`。
- 变异 / 对照验证（临时改源、跑完按字节还原并核对 `RESTORED_BYTE_IDENTICAL=True`；`#003-03` 三类结论均为**类①：精确命中目标用例，无连带/空转**）：
  1. 植入 import（专案）：`skills/case-staff/scripts/conflicts.py` 末尾加 `import urllib3` ⇒ 静态用例红：`{} != {'scripts/conflicts.py': ['urllib3']}`；
  2. 植入 import（KB）：`skills/personal-work-kb/scripts/lib/journal.py` 末尾加 `import subprocess` ⇒ KB 静态用例红：`{} != {'scripts/lib/journal.py': ['subprocess']}`；
  3. fail-open 对照 A（未解析本地 import）：KB `scripts/lib/index.py` 末尾加 `from . import t018_missing_mutation_helper` ⇒ KB 静态用例红：`[] != ['scripts/lib/index.py: from . import t018_missing_mutation_helper (alias t018_missing_mutation_helper)']`；
  4. fail-open 对照 B（预期闭包集合断言）：临时从专案 `_T018_EXPECTED_CLOSURE` 删去 `"scripts/sync_docs.py"` ⇒ 静态用例红：`缺少 []，多出 ['scripts/sync_docs.py']`；
  5. fail-open 对照 C（删未解析报错）：临时把专案解析器返回值改为 `return found, []` ⇒ 合成 missing 用例红：`5 != 0 : unresolved=[]`。
  - 首轮已验证据保留：专案末尾植入 `import socket`、KB `journal.py` 植入 `import subprocess`、专案去掉固定前缀（本轮未重复固定前缀探针）。

### 6.2 前端回归（受影响 package，含 code review 修复轮重跑 10 文件）

```bash
cd packages/app
timeout 300 bun test --isolate --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts \
  src/project/conflict-entry.test.tsx \
  src/project/conflict-file.test.ts \
  src/project/conflict-surface.test.ts \
  src/center/case-views/conflicts.test.tsx \
  src/center/case-view.test.tsx \
  src/center/session-edits.test.ts \
  src/pages/layout-new.test.tsx \
  src/pages/layout-new-wiring.test.tsx \
  src/ai-session/session-panel.test.tsx \
  src/ai-session/send-to-session.test.ts
# 实得：379 pass / 0 fail / 976 expect() calls / Ran 379 tests across 10 files. [8.05s]
# 注：`--isolate` 是必需的——`layout-new-wiring.test.tsx` 使用 `mock.module`（Bun 进程级全局注册，
# 不能靠 `mock.restore()` 撤销）；不带 `--isolate` 同进程跑全部 10 文件时，它污染后续文件的真实模块导入，
# 实得 370 pass / 9 fail（layout-new.test 8 条、conflicts.test 1 条）。加 `--isolate` 后全绿。
```

### 6.3 仓库根门禁与改动面（code review 修复轮重跑）

```bash
# 仓库根
timeout 300 bun run typecheck
# 实得：Tasks: 32 successful, 32 total；Cached: 31 cached, 32 total；Time: 5.343s，退出 0

timeout 300 bun run lint
# 实得：Found 7838 warnings and 1 error. Finished in 33.5s on 4495 files；退出 1
# 唯一 error（已单独 grep 复核）：packages/session-ui/src/v2/components/prompt-input/index.tsx:173:19
#   x '0'-prefixed octal literals and octal escape sequences are deprecated
#   （class 字符串里的 `content-['\200B']`，属既有无关错误，本 feature 未改未修）

timeout 300 bun run lint:openhive
# 实得：Found 1272 warnings and 0 errors. Finished in 2.7s on 561 files；退出 0

git diff --name-only 1306a40e62..HEAD
# 实得：71 个文件；无 packages/opencode/**，无 packages/app/src/ai-session/session-panel.tsx，
# packages/ 下仅 packages/app 改动（无后端/DB/路由文件），skills 下仅两 skill 与 docs。
git diff --stat bun.lock
# 实得：空（锁文件未污染）
```

### 6.4 缺口表（未跑 / 本机验不了）

| 项 | 状态 | 说明 |
|---|---|---|
| 操作系统级真断网 / 抓包断言（US7 Independent Test：断网/抓包确认全过程无外部网络请求） | 未执行（证据缺口） | 本轮断网证据仅 = Python 运行期 import 守卫 + AST 静态扫描闭包，**不是 OS 防火墙/网络命名空间断网，也不是抓包工具实测**；US7 Independent Test 的 OS 级断网/抓包证据仍缺失 |
| 真栈 + Playwright E2E：冲突横带/清单页、文件变更事件重读、去会话处理与一次性待预填槽 | 未跑 | T016/T017 既有验收缺口；本任务仅跑 `packages/app` 组件/集成用例，不用组件绿冒充真栈绿 |
| 真实 LLM 语义判定期（`--judgments` 含语义判定） | 未跑 | T018 静态/断网范围只验证零网络候选与硬冲突；真实模型语义判定需模型/网关，单列缺口，不用确定性桩冒充 |
| 真实 PostgreSQL / 多租户账号 / DB 授权 | 不涉及 | 026 数据落项目根 `.conflicts.json` / `log.md` / 变更日志，无 DB/账号/后端路由改动 |
| POSIX/Linux 行为（路径、权限、原子替换语义） | 未跑 | 本机仅 Windows 10；脚本为 stdlib 跨平台写法，但未在 Linux 实测 |
| 官方/仓库 CI | 未跑 | 本机未触发 CI；仅本地门禁 |
| 根 `bun run lint` 既有 1 error | 未修 | 位于 `packages/session-ui/.../prompt-input/index.tsx:173`，与本 feature 无关且超出 T018 允许改动面；`lint:openhive` 为 0 errors |
| 真栈手工验收 §4（放 `.conflicts.json`、焦点/会话裁决重读） | 未跑 | 需启动真栈与浏览器；本任务未启动真栈 |
| 全 feature 11 项 TDD 变异矩阵 | 未重跑 | 修复轮 1 执行 5 项（2 植入 import + 3 fail-open 对照），首轮另 3 项保留证据；final-review 修复轮另做 6 项点对点变异；code review 修复轮做 15 项点对点变异（见 §6.5）；其余为既有任务证据，不在此重复声称 |
| 真实节点脚本 / LLM 会话驱动端到端冒烟（FR-005 / FR-010） | 未自动化（人工冒烟缺口） | 五节点与两 operation 的自动化射程 = 文档步骤断言 + 固定夹具按 `--operation` 调 `conflicts.py check`；节点脚本本身不内嵌冲突调用，真实 LLM/会话驱动节点需人工验收，不用固定夹具通过冒充 |
| 本机 Windows symlink 能力相关用例触发 `skipTest` | 未覆盖（环境缺口） | case `test_init_case.py` 4 处、KB `test_init_kb.py` 2 处、`test_package.py` 1 处；未修改用例，待 POSIX/有建链接权限 CI 覆盖 |
| `_mentions` 性能优化（审查提到的可选优化） | 未做（非阻断） | 属可选的匹配性能优化，不影响 FR 验收与当前测试；如实保留为待后续处理 |

### 6.5 code review 修复轮证据（2026-12-15）

审查基线：`e338437cde`（全量新增代码审查：Critical 0 / Important 5 / Minor 5）。本轮逐项修复并补自动测试/守卫，修复提交 `32238c8002`（app）与 `7c318807e0`（两 skill）；全部临时变异均在跑完后按字节还原并核对 `RESTORED_BYTE_IDENTICAL=True`。

**Important 逐项落地**：

1. **KB `check` 候选模式零写**：仅 `args.judgments is not None` 时在读取前恢复 residual journal；候选期（无 `--judgments`）不恢复、不写盘。新增 FR-038 用例：候选期放置残留 journal，检查零写且 journal 保留；判定期恢复仍通过。
2. **生产布局真实装配行为测试**：新增 `packages/app/src/pages/layout-new-wiring.test.tsx`，渲染真实 `NewLayout`，断言挂载即登记唯一冲突消费、只把 `conflict-file` 的根 `.conflicts.json` 回调交给监听，且注入的 `去会话` 执行同会话替换 / 跨会话导航并预填。多文件同进程跑必须加 `--isolate`（见 §6.2 说明）。
3. **TDD 命名/覆盖声明对齐**：`spec.md` TDD-001 改为 Python `test_frNNN_<slug>`、TS `FR-NNN` 并由 `skills/case-staff/scripts/tests/test_conflict_traceability.py` 机器校验 FR-001..FR-051 在 026 自有测试定义名中有直接覆盖；`plan.md`/`quickstart.md` 措辞同步修正；新增定义同步与 traceability 用例。
4. **节点触发测试射程如实对齐**：FR-005 / FR-010 用例文档化并固定夹具按 `--operation` 调 `conflicts.py check`（节点脚本本身未改、不内嵌冲突调用），真实 LLM/会话驱动列为人工冒烟缺口；`spec.md` TDD-006、`plan.md`、`quickstart.md` 同步更新。
5. **FR-028 / FR-051 自动守卫**：新增冲突清单无弹窗/不阻断行为用例（`window.alert/confirm` 调用计数 0）；新增 `packages/app/src/project/conflict-surface.test.ts` 静态守卫扫描 026 冲突面禁止 `fetch(`/`saveFile(`/`writeFile(`/POST/PUT/DELETE`，并修复初版测试自身把 `\b` 写成 U+0008 的假绿（`#013-12`），变异 `conflict-file.ts` 植入 `fetch(` 确认可报红；静态守卫不是完整 diff 审计，T018/quickstart 手工步骤仍必需。

**Minor 逐项落地**：

1. `--dry-run` 契约统一：`resolve` data 增加 `would_log`，`log_appended = changed && !dry_run`；`contracts/conflict-cli.md` 同步，case/KB 测试断言更新。
2. 跨会话预填槽时序：`send-to-session.ts` 在目标路由未到达时做有界重试（10ms × 最多 50 次 ≈ 500ms，仍 fail-closed 清槽）；`conflicts.tsx` 默认登记包装传 `等待到达=true`；新增异步路由 FR-027 用例。
3. `读取并解析冲突文件(projectId, 读文件)`：`currentProject()?.id` 存在且不等于 `projectId` 时 fail-closed 不读文件；新增 FR-045 用例（当前项目不符返回 undefined 且读文件 0 次）。
4. `tasks.md` T001–T018 复选框全部勾选，并追加「执行状态（2026-12-15）」说明射程与缺口（未跑项仍留在缺口表，不写已覆盖）。
5. 本机 Windows symlink `skipTest` 已如实记入 §6.4 缺口表（case 4 处、KB 3 处），未改用例。
6. 另审查提到的可选 `_mentions` 性能优化未做，已记入缺口表（非阻断）。

**本轮点对点变异验证（均类①精确命中目标用例，`#003-03`；无连带/空转）**：

| # | 拆掉哪一处（临时变异） | 红哪几条 / 实得 |
|---|---|---|
| 1 | KB `conflicts.py` 删去 `args.judgments is not None` 恢复条件 | FR-038：`'case-2026-001' != 'case-stale'`（候选期仍恢复/写盘） |
| 2 | `layout-new.tsx` 删 `监听会话改过({ 冲突文件变化: 记冲突文件变化 })` | `layout-new-wiring.test.tsx` FR-045：`Expected: 1 Received: 0` |
| 3 | `layout-new.tsx` 删 `去会话={去会话}` props 注入 | `layout-new-wiring.test.tsx` FR-034：`Expected function Received undefined` |
| 4 | `conflicts.tsx` 默认登记包装参数 `true → false` | FR-027 异步路由用例红 |
| 5 | `conflict-file.ts` 植入 `fetch(` | `conflict-surface.test.ts` FR-004：违规列表含 `packages/app/src/project/conflict-file.ts → /\bfetch\s*\(/` |
| 6 | `session-edits-wiring.ts` 植入额外 `.event.listen(` | `conflict-surface.test.ts` FR-051：`Expected 1 Received 2` |
| 7 | `conflicts.tsx` 选择函数植入 `window.alert("mutation")` | FR-028：`alert: 1` |
| 8 | `case-alert-entry-connected.tsx` 改成 `<Show when={false}>` | FR-024 等超时红 |
| 9 | case 用例名 `test_fr023_… → test_xx023_…` | traceability：`[23] != []` |
| 10 | case `_render_session_block` 过滤「请选择」 | FR-023 缺 `- 请选择：...` |
| 11 | KB `_render_session_block` 过滤「请选择」 | FR-012 缺 choice 行 |
| 12 | KB `lint_kb` 临时把 `.conflicts.json` 当报告文件 | FR-013 findings 非空含 `UNPROCESSED` |
| 13 | case `--choice` 改为 `required=False` 默认暂存待核实 | FR-021：`0 != 2` |
| 14 | case 候选路径改为返回 failure=1 | FR-028 case：`1 != 0` |
| 15 | case dry-run 去掉 `and not bool(args.dry_run)` | FR-038：`True is not false` |

**门禁实得**：见 §6.1（case 1034 OK、KB 683 OK）、§6.2（10 文件 379 pass 0 fail，`--isolate`）、§6.3（typecheck 通过；`lint:openhive` 0 error；根 `lint` 仍仅既有无关 1 error；`bun.lock` 无污染；改动面 71 文件且无禁止路径）。**仍有未跑/验不了项**：OS 级真断网/抓包、真栈 + Playwright E2E、真实 LLM 语义判定与真实节点/会话驱动冒烟、POSIX/Linux、官方 CI，全部保留在 §6.4，不以本地组件/固定夹具绿冒充已覆盖。
