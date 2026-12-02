# 023 运行报告 · 专案内勤检索提速

> 执行日期：2026-12-03 ｜ 分支：`023-case-staff-retrieval-speedup`（基于 `multi-tenant` @ `5fc557ca48`）
> 工作树：`D:/project/study/openhive/openhive/.claude/worktrees/023-case-staff-retrieval-speedup`
> 计划：`tasks.md`（T001–T018）｜ 执行方式：superpowers subagent-driven-development（逐任务实现 + 评审 + 变异）

## 1. 结论摘要

| 项 | 结果 |
|---|---|
| 模板新增「检索约定」 | 完成（13 条路由 + 4 条规则，+25 行），新专案初始化即带 |
| `init_case.py --upgrade-rules` | 完成（追加 / 幂等 / dry-run / 日志 / 回读 / 回滚 / 恰一节） |
| SKILL.md 与 references | 完成（「升级工作区」「补检索约定」触发词 + 存量升级小节） |
| 单测门禁 | **849 tests / 56.228s / OK**（基线 816，+33） |
| 真实存量专案落盘 | 完成（`c780cc02-…`；前缀字节一致、日志恰一行、二次 skipped） |
| 真栈三问（补丁后） | Q1 **8 次 > 2**；Q2 3 次 ≤3；Q3 1 次 ≤1；误读 0；空案件、无真实 P/L 行 |
| 补丁前基线 | **未采集（缺口）**，不声称任何提速 |
| 发布资产送达 | 7/7 文件已同步到 asset 目录，但专案侧是旧副本非链接 ⇒ **未送达** |
| M001 | 专案为空模板台账，**无 M001**，按闸门未改数据（缺口） |

**代码可收口，验收未收口**：技能与补丁逻辑全部通过单测、变异与真实落盘；US1（真栈提速）因基线缺失、Q1 超限与空案件数据，不能判定达标。

## 2. 交付物

### 2.1 代码与文档（7 个既有文件，无新模块/依赖）

| 文件 | 变更 |
|---|---|
| `skills/case-staff/assets/AGENTS.template.md` | +25：`## 检索约定`（硬边界之后、编号与命名之前） |
| `skills/case-staff/scripts/init_case.py` | +~430：`--upgrade-rules` 全流程与私有函数 |
| `skills/case-staff/scripts/tests/test_init_case.py` | +~550：章节提取 / 追加 / 前置 / 幂等 / 回滚 / 恰一节 |
| `skills/case-staff/scripts/tests/test_templates.py` | +~200：一节 / 位置 / 13 路由 / 4 规则 / 主键列 / 无列定义泄漏 |
| `skills/case-staff/scripts/tests/test_package.py` | +44：触发词与参考文档断言 |
| `skills/case-staff/SKILL.md` | description 与「何时使用」加触发词与命令 |
| `skills/case-staff/references/初始化.md` | 新增「存量工作区升级」 |

### 2.2 主要提交（19 个）

```
75d3ec61fa docs(023): 导入检索提速 spec/plan/tasks
b05b75359c test(023): 检索约定模板与初始化红用例
f5cf257471 test(023): 补强检索约定规则子句与列定义泄漏断言
dda5613df5 feat(023): 模板新增检索约定章节
eec768b564 test(023): 升级模式章节检测红用例
845ea306b8 test(023): 升级模式追加语义红用例
5b4227f281 test(023): BOM 追加用例补非空转断言
424b955acd test(023): 升级模式参数与前置红用例
767b070012 test(023): 升级模式幂等与变更日志红用例
b46e9b1148 feat(023): 章节检测与提取函数
83ecffce58 feat(023): 升级模式 CLI 骨架与前置/跳过/预演
4c9aa83feb feat(023): 升级模式追加、回读校验与回滚
b0c6badd64 feat(023): 升级模式变更日志留痕
7b0b110597 test(023): 追加校验失败回滚用例
b068285e74 docs(023): 技能触发词与存量升级说明
97b1a03353 docs(023): 修正升级说明口径（评审 minor）
d77ea0349c fix(023): 回读校验恰一节并补评审 minor
a66082585a fix(023): 部分写失败也能截断回滚（评审 important）
cfdcaa2b75 docs(023): 对齐回滚失败文案与用例注释（评审 minor）
```

## 3. TDD 与门禁证据

- 每个实现任务前均有红用例；红因「CLI 未实现」时为 `JSONDecodeError`，已如实记录，未伪装为行为断言（T005–T008）。
- T-003（重复初始化哈希不变）是回归钉，报告未写「先红后绿」。
- 变异验证 7 项全部有红：
  1. 删 skipped → 1 红；2. 删冲突 → 2 红；3. 固定 LF → 1 红；4. BOM 处理 → 1 红；5. 围栏不跳过 → 1 红；
  6. 去回读/截断 → 初测 **0 红（无覆盖）**，补 `UpgradeRollbackTest` 后 1 红；7. 日志整份覆盖 → 1 红。
- 最终审查（opus）发现并修复：
  - Important：回读只判「存在」，未判契约要求的「恰一节」（并发双追加）→ 新增 `_count_unfenced_sections` 与重复节红用例；
  - Important（修复引入）：部分写失败时守卫拒绝截断 → 改为「已写前缀 == 尾段前缀」判定，部分写可回滚；
  - Minor：docstring/注释/文案/主键列/初始化一致性/AGENTS_UNREADABLE 用例均已补齐或对齐。
- 最终门禁实测：
  - `cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests` → `Ran 849 tests in 56.228s / OK / EXIT=0`
  - 范围：仅 7 个 `skills/case-staff/` 文件 + 023 文档；无 `packages/`、`bun.lock`、`package.json` 改动；无新依赖。

## 4. 真实专案落盘（T016）

专案：`D:/openhive-stack-state/workspaces/550e8400-e29b-41d4-a716-446655440000/c780cc02-372a-4815-8b00-dd74dd559ca4`

| 步 | 结果 |
|---|---|
| 前置 | `案件信息.md` + `AGENTS.md` 均在；围栏外无 `## 检索约定` |
| dry-run | exit 0；`ok=true`、`changed=[]`；preview 含章节/表头/4 规则；3825 文件 0 差异 |
| 真实执行 | exit 0；`changed=["AGENTS.md"]`；4544B → +6708B，**前 4544B 字节级一致**；章节围栏外恰 1 处 |
| 变更日志 | 353B → 454B；旧字节全保留；恰 +1 行：`2026-12-03 / 补建 AGENTS.md「检索约定」 / AGENTS.md / AI / init_case.py --upgrade-rules` |
| 二次执行 | exit 0；`changed=[]`、`skipped=["AGENTS.md"]`；两文件 sha 不变 |
| 其他文件 | 排除 `.git` 与两目标文件后 3823 文件 0 差异 |

## 5. 真栈三问（T017，补丁后）

真栈在运行（内核 4711、前门 3010）。每问新会话（`parentID=None`），模型 `deepseek-flash`。

| 问 | 首读命中 | 读/搜次数 | 上限 | 误读 | 墙钟 |
|---|---|---|---|---|---|
| Q1 进展/待办 | 是（协同台账） | 8（6 read + 2 bash） | ≤2 | 0 | 11.77s |
| Q2 P001 | 是（案件索引→人员台账） | 3 | ≤3 | 0 | 8.60s |
| Q3 L001 | 是（线索台账） | 1 | ≤1 | 0 | 2.89s |

**读法**：
- 路由本身生效：三问首读均命中期望文件，误读 0。
- Q1 超限：问句同时含「进展 / 待办 / 逾期 / 待决策」，模型读了多份台账；不是列错位或旧索引。
- Q2/Q3 的 P001/L001 **不是真实数据行**（该专案 0 人员、0 线索），只能证明路由与次数，不能证明真实人员/线索问答质量。
- 补丁前基线未采集（T016 先落盘），因此**不能声称「变快」**；SC-008 的「基线已达标」回退条件也不成立。US1 记为未验收。

## 6. 缺口与残留（如实记录）

| 缺口 | 说明 | 影响 |
|---|---|---|
| 补丁前基线 | 顺序错误，未在 T016 前测三问 | 无法量化提速幅度 |
| Q1 超限 | 8 次 > 2 | SC-001/FR-007 未达标 |
| 空案件数据 | 0 人员 / 0 线索，P001/L001 非真实行 | Q2/Q3 仅路由证据 |
| 发布资产未送达 | 专案 `.opencode/skill/case-staff` 是旧副本非链接 | 技能侧改动未进入运行专案；AGENTS.md 已生效 |
| M001 | 专案空台账，无 M001 | FR-026/SC-009 不适用/缺口 |
| 真并发 | 无文件锁，TOCTOU 窗口理论存在 | 仅「恰一节」回读兜底；未做双进程实测 |
| 写路径不可读 | `AGENTS_UNREADABLE` 仅覆盖读路径 | 写失败以 `_UpgradeWriteError` 覆盖 |
| 若干 Minor | 单 `\r` 行尾、空文件分支无用例、日志写回非原子、`sync_docs` 导入异常边界等 | 已记录，未阻塞 |

## 7. 需要用户裁定的事项

1. **是否补基线**：可在同一专案做一次受控 A/B（备份 AGENTS.md → 摘除章节 → 测基线三问 → 恢复 → 测补丁后），代价是再次改动真实文件与多次模型会话。
2. **Q1 是否调路由**：当前规则已命中协同台账；若要把 8 次压到 ≤2，需要收紧「进展类问题只读协同台账」的措辞，或换有真实数据的专案复测。
3. **发布资产送达方式**：专案侧旧副本是否改为指向 `asset_ab18e19f…` 的链接（涉及真实专案目录结构）。
4. **合并/推送**：分支尚未合并到 `multi-tenant`，也未推送 `origin`；按项目约定需显式操作。

## 8. 运行台账

完整过程记录（预检、裁定 R1–R9、逐任务评审与修复轮）见 `.superpowers/sdd/tasks/progress.md`（本地 gitignored）。
