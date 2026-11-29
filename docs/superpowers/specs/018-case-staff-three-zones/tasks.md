---

description: "Task list for 018-case-staff-three-zones"
---

# Tasks: 专案内勤三区模型（工作区 / 展示区 / 存放区）

**Input**: Design documents from `docs/superpowers/specs/018-case-staff-three-zones/`
**Prerequisites**: plan.md、spec.md、research.md、data-model.md、contracts/、quickstart.md、acceptance-收口.md

**测试纪律（强制）**: 每个任务先写会红的用例并运行确认红（给出实际失败输出），再实现到绿；修口径类任务做变异验证。只跑受影响包：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`。

**范围**: 本文件只拆 **MVP 批次**（plan §4 Phase 1–4：US1、US2、US3、US4 显式收口、US5 的 FR-038/039/040）。第二批、第三批见文末「后续批次」，不在本次任务内。

**粒度约定**: 每项 2–5 分钟；单一职责；可单独跑用例；每项都写明入参、出参、验证方式。

## Format: `[ID] [P?] [Story] 描述（文件路径）`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: US1–US5
- 所有路径相对 `skills/case-staff/`

## Path Conventions

- 生产代码：`scripts/*.py`、`scripts/lib/*.py`
- 测试：`scripts/tests/test_*.py`
- 技能资产：`assets/*.template.md`、`references/*.md`、`SKILL.md`
- 设计文档：`docs/superpowers/specs/018-case-staff-three-zones/`

---

## Phase 1: Foundational（共享底座，阻塞后续）

**Purpose**: 两个被多处复用的纯工具函数；只动 `lib/`，不动任何业务规则。

- [x] T001 [P] 新增 `scripts/lib/fsops.py` 的 `atomic_write(path, text)`，并让 `scripts/digest.py` 的 `_atomic_write` 委托它（保留原名）
  - 入参：`path`（目标绝对路径）、`text`（str，UTF-8）
  - 出参：`None`；异常原样抛出，临时文件已清理
  - 验证：`test_lib.py` 新增用例——写入后内容等于 text；写失败（目录不可写/目标被锁）时旧文件不变、目录内无 `.tmp` 残留
  - 依赖：无
  - ≈5 min

- [x] T002 在 `scripts/lib/tables.py` 新增 `append_row(text, header, row)`，并让 `scripts/sync_docs.py` 的 `_append_changelog_row` 委托它（错误码 `TABLE_INVALID` 与文案不变）
  - 入参：`text`（整份 Markdown）、`header`（列名元组）、`row`（单元格列表，长度 == len(header)）
  - 出参：新的整份文本（str）；表头缺失/不唯一抛 `TableError`
  - 验证：`test_lib.py` 新增用例——插到表格末尾且在后续正文之前；CRLF 文件保持 CRLF；`test_sync_docs.py` 原用例不改仍全绿
  - 依赖：无功能依赖；与 T001 同改 `test_lib.py`，按序执行（不加 [P]）
  - ≈5 min

**Checkpoint**: 两个共享函数可用，`test_lib.py`、`test_sync_docs.py`、`test_digest.py` 全绿。

---

## Phase 2: User Story 1 - 新项目一眼看到三个区（P1）

**Goal**: `init_case.py` 产出 41 目录 / 24 文件 / 26 `.gitkeep`，顶层前两项是 `00-工作区`、`01-展示区`，`侦查/` 瘦身改名。

**Independent Test**: 临时目录初始化 → 顶层 9 目录、前两项顺序、精确集合相等、二次运行零新增。

- [x] T003 [US1] 改 `scripts/init_case.py` 的 `DIRECTORIES` 与 `GITKEEP_DIRECTORIES`，并更新 `scripts/tests/test_init_case.py` 的期望集合
  - 入参：无（常量修改）
  - 出参：`DIRECTORIES` 41 项（+`00-工作区`、+`01-展示区`、−`侦查/收网抓捕/02-现场笔录`、−`03-扣押移交`、4 个侦查子目录改名）；`GITKEEP_DIRECTORIES` 26 项
  - 验证：先改 `test_init_case.py` 期望值到 41/26 并跑红（实得旧值），再改常量到绿；「名次前两项」用例通过
  - 依赖：无
  - ≈4 min

- [x] T004 [US1] 新增 `assets/00-工作区-README.template.md` 与 `assets/案件索引.template.md`，注册进 `TEMPLATE_FILES`，同步 `test_templates.py` 与 `test_init_case.py`
  - 入参：两个模板文件的正文（三区怎么用 / 索引占位）
  - 出参：`TEMPLATE_FILES` 24 项；`assets/` 精确 31 份模板；落盘文件 50 个
  - 验证：`test_templates.py` 的 `INIT_TEMPLATES` 22→24、总数 29→31，先红后绿；两个新模板满足「唯一 H1、表格列数一致、无 BOM」
  - 依赖：T003
  - ≈5 min

**Checkpoint**: US1 独立可验收（quickstart 场景 A）。

---

## Phase 3: User Story 2 - 在工地随手落笔（P1）

**Goal**: `00-工作区/` 子树只拦非法字符与越界符号链接；`[[fact:` 出 warning；工作区不进台账。

**Independent Test**: 工作区三层目录 + `最终版.md` + `[[fact:` 文件 → 退出码 0、仅 1 条 warning；含 `?` 的文件名仍被拦。

- [x] T005 [US2] 在 `scripts/validate_case.py` 的 `check_naming` 增加 `00-工作区/` 分流，并给 `_name_issues` 加 `skip_reserved` 参数
  - 入参：`path`、`name`、`skip_reserved=False`
  - 出参：工作区路径跳过目录白名单/禁用词/编号规则，保留 `ILLEGAL_NAME_CHARS` 与保留名
  - 验证：`test_validate_rules.py` 新增 4 条——三层自由结构通过；`最终版.md` 不报；`a?b.md` 报 `NAME_ILLEGAL`；工作区文件不进任何台账
  - 依赖：无
  - ≈5 min

- [x] T006 [US2] 在 `scripts/validate_case.py` 新增 `check_workspace_markers` 并注册进 `CHECKS`
  - 入参：`ctx`、`data`
  - 出参：每个含 `[[fact:` 的工作区文件一条 `WORKSPACE_FACT_MARKER` warning
  - 验证：`test_validate_rules.py` —— 有标记 → 1 条 warning 且退出码 0；无标记 → 0 条；`--strict` 下退出码 1（既有语义）
  - 依赖：T005
  - ≈3 min

**Checkpoint**: US2 独立可验收（quickstart 场景 B）。

---

## Phase 4: User Story 3 - 一页看懂家里有什么（P1）

**Goal**: `digest.py` 一次取数渲染两份；索引五区块九行；过期只 warning。

**Independent Test**: 固定台账夹具 → 索引九行数字与台账一致、构成之和=总数；空项目全 0；台账改后出 `INDEX_STALE` 且退出码 0。

- [x] T007 [US3] 扩 `scripts/digest.py` 的 `_load_sources` 到 M/E/A/L/V/T/P/D
  - 入参：`vctx`（`validate_case.Context`）
  - 出参：`ledgers` 含 8 个前缀；`stages` 不变
  - 验证：`test_digest.py` 新增用例——夹具 8 张台账全被读到；台账缺失时该键缺省不抛错
  - 依赖：无
  - ≈3 min

- [x] T008 [US3] 扩 `scripts/digest.py` 的 `_collect` 产出索引所需统计（状态直方图、工作区顶层数、专题行与目的标签、最近变动、人员关联计数）
  - 入参：`ledgers`、`stages`、`vctx`
  - 出参：既有键不变；新增 `index_rows`、`topics`、`recent`、`people`、`workspace_dirs`、`unclosed`
  - 验证：`test_digest.py` —— 九行数量与夹具一致；八行构成之和=总数；`[证据]/[画像]/[关系]` 解析正确、无前缀得「未标注」；最近变动 ≤10 且倒序；人员关联 E/L 去重
  - 依赖：T007
  - ≈5 min

- [x] T009 [US3] 在 `scripts/digest.py` 新增 `_render_index(date_text, collected)`（五区块固定版式）
  - 入参：`date_text`、`collected`
  - 出参：整份 Markdown 字符串；标题逐字固定；入口用反引号路径文本
  - 验证：`test_digest.py` —— 5 个区块标题、9 行数据；空项目全 0 且行不省略；无「驾驶舱/仪表盘/中枢/大脑」；无平台侧事实（未解析/请复核）
  - 依赖：T008
  - ≈5 min

- [x] T010 [US3] 改 `scripts/digest.py` 的 `run()` 与 `emit()`：先渲染两份再写盘，payload 增加 `index`
  - 入参：`args`、`today`
  - 出参：`(退出码, payload{path, index, sections, index_sections})`；两份文件各自原子写
  - 验证：`test_digest.py` —— 两份文件都生成；渲染失败时两份都不写、旧文件完整；`sections` 旧字段名不变；`--json` 含 `index`
  - 依赖：T009
  - ≈4 min

- [x] T011 [US3] 在 `scripts/validate_case.py` 新增 `check_index_freshness` 并注册进 `CHECKS`
  - 入参：`ctx`、`data`
  - 出参：`INDEX_STALE` / `INDEX_HEADER_UNREADABLE` warning，不改变退出码
  - 验证：`test_validate_rules.py` —— 台账 mtime 晚于页头 → 1 条 `INDEX_STALE` 且退出码 0；页头坏 → `INDEX_HEADER_UNREADABLE` 且不报 stale；索引缺失 → 不报
  - 依赖：T010（需要正确页头格式）
  - ≈4 min

**Checkpoint**: US3 独立可验收（quickstart 场景 C）。

---

## Phase 5: User Story 5（最小切片）+ User Story 4 - 收口

**Goal**: 专题文件夹有主、命名合规；说「收口」→ 清单零写入 → 确认 → 六动作 → 收口单。

**Independent Test**: quickstart 场景 D + `acceptance-收口.md` R1；机械层由 `test_closeout.py` 守住。

- [x] T012 [US5] 在 `scripts/validate_case.py` 放行专题文件夹并新增 `check_topic_folders`
  - 入参：`ctx`、`data`
  - 出参：`研判/{01-专题研判,02-综合研判}/A\d{3,}-*/` 与其下 `图表/` 通过；无同名 A 文件 → `TOPIC_FOLDER_ORPHAN` error
  - 验证：`test_validate_rules.py` —— 有主通过；孤立报错；`图表/` 通过；`最终版.md` 报禁用词；四级越界仍报错
  - 依赖：无
  - ≈5 min

- [x] T013 [US4] 新建 `scripts/closeout.py` 的 `plan` 子命令与 manifest 结构校验
  - 入参：`--root`、`--session`、`--decisions <json>`、`--date`
  - 出参：`(0, {manifest, checklist_markdown, warnings, errors})`；**零写入**
  - 验证：`test_closeout.py` —— 四字段缺失/处置非法/去向不存在/无同名 A 给目录/去向重复/材料类被归档 → 各自错误码；`plan` 前后工作区「路径+sha256」快照完全相等
  - 依赖：无（`plan` 只读，不调用 `tables.append_row`）
  - ≈5 min

- [x] T014 [US4] 在 `scripts/closeout.py` 实现 `apply` 的动作 1–3（归位 / 编号 / 台账草稿）与顺序、失败即停
  - 入参：`--manifest`、`--confirm`、`--date`
  - 出参：`(0|2, {done, pending, failed{step,code,message}})`
  - 验证：`test_closeout.py` —— 三动作按序执行（调用记录断言）；第 2 步失败时第 3 步不执行且 `pending` 完整；目标已存在 → `TARGET_EXISTS` 不覆盖；`材料/` 目标 → `MATERIAL_TARGET_FORBIDDEN`
  - 依赖：T013、T002（动作 3 用 `tables.append_row`）
  - ≈5 min

- [x] T015 [US4] 在 `scripts/closeout.py` 实现动作 4–5（A 速览与修订记录 / 收口单追加每日动态）与幂等
  - 入参：manifest（含 `topic`、`summary`）
  - 出参：A 文件「修订记录」行（**不写**速览块，速览属第二批）；每日动态追加 `## 收口` 块（含「会话文件夹」「留草稿」两行 + 五问）
  - 验证：`test_closeout.py` —— 五问标题齐全；两个机器行格式可被正则解析；同 manifest 二次 apply 不重复追加；已确认结论文字一字未改
  - 依赖：T014
  - ≈5 min

- [x] T016 [US4] 在 `scripts/closeout.py` 实现动作 6（刷新索引 + 校验）与前置检查（快照、删除确认、`apply` 幂等）
  - 入参：同上 + `--confirm-delete`
  - 出参：动作 6 结果写入 payload；失败 → 退出码 2 且 `done/pending` 准确
  - 验证：`test_closeout.py` —— 快照被改 → `WORKSPACE_CHANGED` 零写入；删除未确认 → `DELETE_NOT_CONFIRMED` 零写入；二次 apply 台账行数不增；索引文件 mtime 更新
  - 依赖：T015、T010
  - ≈5 min

**Checkpoint**: 收到 MVP 判定线——收口后产物在 `A00x-主题/` 里，索引数字变化。

---

## Phase 6: Polish

- [x] T017 同步技能文档与包结构测试（`SKILL.md`、`references/内勤工作流.md`、`references/初始化.md`、`scripts/tests/test_package.py`）
  - 改动：`SKILL.md` 增加「入口三：收口」、硬边界补一条；`references/内勤工作流.md` 增加「收口：一次分析结束」；`references/初始化.md` 更新 41/24/26 与新目录；`scripts/init_case.py` 模块 docstring 计数与设计来源改 018
  - 出参：文档与实现一致
  - 验证：`test_package.py` 的两个期望集合同步更新（SKILL.md 小节、内勤工作流小节），先红后绿
  - 依赖：T004、T006、T016
  - ≈5 min

- [x] T018 端到端收尾（`docs/superpowers/specs/018-case-staff-three-zones/quickstart.md` 场景 A–E、`acceptance-收口.md` R1）
  - 执行：受影响范围全量测试；quickstart 场景 A–E；`acceptance-收口.md` R1 逐条勾选
  - 出参：测试全绿 + 验收记录表填好
  - 验证：报告只写实跑命令与实得输出；没跑的明说
  - 依赖：T017
  - ≈5 min

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1（T001–T002）**: 无依赖，可并行
- **Phase 2（T003–T004）**: T004 依赖 T003
- **Phase 3（T005–T006）**: T006 依赖 T005；与 Phase 2 无冲突（不同文件）
- **Phase 4（T007–T011）**: T007→T008→T009→T010→T011 链式；T007 可与 T003–T006 并行（不同文件）
- **Phase 5（T012–T016）**: T012 独立；T013→T014→T015→T016 链式；T016 依赖 T010
- **Phase 6（T017–T018）**: 全部前置完成

### 可并行示例

```text
并行组 A（无共享文件）：T001（lib/fsops）｜T002（lib/tables）｜T003（init_case）｜T005（validate_naming）｜T007（digest sources）｜T012（validate_topic）
并行组 B（validate_case 串行）：T005 → T006 → T011 → T012
并行组 C（digest 串行）：T007 → T008 → T009 → T010
并行组 D（closeout 串行）：T013 → T014 → T015 → T016
```

---

## Implementation Strategy

### MVP 路径

1. Phase 1（T001–T002）→ 底座绿
2. Phase 2（T003–T004）→ US1 可验收
3. Phase 3（T005–T006）→ US2 可验收
4. Phase 4（T007–T011）→ US3 可验收
5. Phase 5（T012–T016）→ US4 可验收
6. Phase 6（T017–T018）→ 收尾

**判定线**：一次收口后，民警能在 `研判/01-专题研判/A001-主题/` 里找到产物，并在 `01-展示区/案件索引.md` 上看到数字变化。

---

## 后续批次（不在本次任务内）

| 批次 | 主题 | 依据 |
|---|---|---|
| 第二批 | A 速览块与一致性、材料 10 类归档全表与回执、半自动与兜底触发 | spec US5 其余 / US7 / FR-026 半自动、兜底 |
| 第三批 | 四位编号（validate + sync_docs 5 处 + 命名文档）、`--upgrade`、进门三桶与收工单 | spec US6 / US8 / US9 |

---

## Notes

- [P] = 不同文件、无未完成依赖
- 每个任务先写红用例并记录实际失败输出；实现到绿后再勾选
- 单任务改完只跑焦点文件；Phase 收尾跑受影响范围
- 不 commit、不 push（除非用户明确要求）
