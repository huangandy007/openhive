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

预期：`oral_entry`、`z_d`、`person_report`、`closeout_plan`、`stage_board` 各有触发用例；口供/笔录走 `z_d`；已签发/已发放文档只读识别；无冲突与脚本失败回执固定短语；`SKILL.md` 标题集合与 10 份 references 精确断言仍绿（未新增标题/文件）；`init_case` 精确计数断言随空文件更新并全绿。

## 3. 知识库侧 B 线（US4，第二期）

```bash
cd skills/personal-work-kb
python scripts/init_kb.py --root <临时知识库目录> --project-type private --json
timeout 300 python -m unittest scripts.tests.test_conflicts -v
timeout 300 python -m unittest discover -s scripts/tests -v
```

预期：

- 初始化生成规范空 `.conflicts.json`；`test_package.py` 中顶层脚本数量断言更新为 12（新增 `conflicts.py`）、初始化文件数更新为 26（新增 `.conflicts.json`），其余包结构（`<80` 文件、LICENSE/NOTICE、禁网 import 扫描、references 10 份等）全绿。
- 夹具在 `register_docs` / `create_page` 节点触发，候选来源覆盖 `台账.tsv` live 行、`wiki/` 摘要/主题/实体页、`raw/` 原文；权威序与草稿排除断言通过。
- `resolve --choice 以新为准`：同一次 `journal.commit` 更新 `.conflicts.json`、`log.md` 与旧 wiki 页 `## 不同说法`（含之前说法、原因、依据编号、`已被取代` 标记）；失败回滚后三处保持原状。
- 选项②/③不写定论，只在记录/日志及页面既有待核/矛盾位置留标记；摘要/主题页模板补 `## 不同说法` 后相关模板断言通过；查询夹具可追到「张三曾被列嫌疑人、因何排除、依据材料」。
- `lint_kb.py` 未新增悬空检查（第三期不做）。

## 4. 平台展示（US5 / US6 / US7 界面部分，第二期）

组件/单元测试（在受影响 package 内，带 `timeout`）：

```bash
cd packages/app
timeout 300 bun test src/project/conflict-file.test.ts src/project/conflict-entry.test.tsx src/center/case-views/conflicts.test.tsx src/ai-session/session-panel.test.tsx
```

预期：

- 解析/计数：只数 `status=待处理 && confidence=须处理`；建议复核/重复/待核实不混入；合法空 `records` 不显示 `冲突提示 0`；缺失、损坏、读失败（`undefined`）显示固定短语 `读取失败`。
- 门控：`enablement.skills()` 为 `undefined` 或未含 `专案内勤`/`个人业务知识库` 时不渲染冲突段且不读文件；普通项目不显示。既有「新提醒 N 条」行为、点击、计数测试零回归。
- 路由：点击 `冲突提示 N` 打开 `case://<projectId>/conflicts/all`；`CaseView` 在 `api` 缺省（无 `CaseDetailApi`）时仍可渲染冲突清单页；提醒页与冲突页数据/计数互不影响。
- 清单页：三组、每条四要素与四选项、建议复核标记、重复低优先；读取失败与空状态区分；「去会话处理」预填文本含冲突编号与选项/已选选择、不调用自动发送；记录有 `session_id` 时会话导航/一次性待预填槽按契约工作。
- 重读：模拟 `.conflicts.json` 变更事件信号、窗口焦点恢复、重新进入页面、完成裁决后文件变化 ⇒ 横带计数与清单重新读取更新；迟到回包被版本守卫丢弃；不调用提醒刷新 API。

真栈/手工验收（按仓库既有真栈启动与验收流程执行）：

1. 打开启用了 `专案内勤` 或 `个人业务知识库` 的项目；在项目根放置含 3 条待处理+须处理、2 条待核实、若干建议复核/重复的合法 `.conflicts.json`。
2. 右栏顶部横带与「新提醒 N 条」并列显示 `冲突提示 3`；建议复核/重复/待核实不混入；只含非须处理记录时不显示冲突数字；点击打开中栏「冲突」清单页，三组展示正确。
3. 删除/写坏 `.conflicts.json` ⇒ 显示 `读取失败`（不是 0/空清单）；打开未启用两技能的项目 ⇒ 不渲染冲突段。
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
