# Tasks: 人员研判报告（收网下发版）

**Input**: [plan.md](./plan.md) ｜ [spec.md](./spec.md) ｜ [data-model.md](./data-model.md) ｜ [contracts/](./contracts/) ｜ [research.md](./research.md)

**Tests**: 必写（项目铁律 + plan）。每个任务都是**一次红→绿**：先写会红的用例，再实现到绿。

**Organization**: 按 plan 交付线切分；US1–US4 对应 spec 四个用户故事。

## 粒度约定

- 一个任务 = **一个函数 / 一个子命令 / 一组同源断言**，单一职责、可单独跑用例。
- 每个任务写清 **入参 → 出参 → 验收命令**；验收必须给出「红在哪、绿成什么样」。
- 预计 18 个任务。LLM 实耗时间按「一次红→绿」估，个别任务（T003/T004/T006）会超过 5 分钟——**不再往下拆**，因为再拆就变成「写一行代码」的碎片任务，反而失去可测试边界。
- 第二刀（分册、发放版、标脏、快捷动作）**不在本期**，见文末。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: 仅用户故事阶段标注

---

## Phase 1: Foundational（所有故事的前置）

### T001 [P] 建测试夹具与最小案件根

- [ ] T001 在 `skills/case-staff/scripts/tests/test_person_report.py` 建夹具：`make_case()` 调 `init_case`、经 `validate_fixtures.append_row` 写台账/档案/抓捕清单，返回 `root`；`read(root, rel)` 读生成物
- **入参**：`tmp` 目录（`tempfile.mkdtemp`）；无业务输入
- **出参**：`make_case(people=N) -> str(root)`、`read(root, rel) -> str`
- **验收（红→绿）**：`test_fixture_smoke` 先红（`make_case` 未定义）；实现后绿——断言 `init_case` 退出 0、`人员台账.md` 存在、追加一行后表体行数 +1。**表头 10 列的断言不在本任务**（T003/T004 负责，避免一个任务跨两个前提）
- **依赖**：无

### T002 [P] 缺口映射与报告路径常量

- [ ] T002 在 `skills/case-staff/scripts/lib/constants.py` 加 `GAP_LOOKUP`（字段→「找谁/去哪找」）、`REPORT_DIR`、`OBJECT_DIR`、`MAIN_DOC_NAME`、`ARCHIVE_DIR`
- **入参**：data-model §1/§2.4、research R13
- **出参**：`GAP_LOOKUP: dict[str,str]`；未命中兜底 `"找办案人核实"`（由取用方 `get`，不在常量里写死兜底逻辑）
- **验收（红）**：`test_constants.py` 新增用例断言 `GAP_LOOKUP["身份证号"]` 非空、`OBJECT_DIR == "专案协同/07-抓捕筹备/04-对象资料"` → 现在 `AttributeError`，**红**
- **依赖**：无

### T003 [P] 台账扩为 10 列并改按名取列

- [ ] T003 改 `skills/case-staff/scripts/validate_case.py`：`P_HEADER` 10 列；`P_ROLE/P_STATUS` 改 `P_HEADER.index("角色/层级")`/`index("状态")`；同步 3 个行构造器 `tests/validate_fixtures.py:p_row`、`tests/test_digest.py:p_row_at`、`tests/test_sync_docs.py:p_row`
- **入参**：data-model §1 的列序；现有 8 列夹具
- **出参**：`P_HEADER` 10 元组；`P_ROLE == "角色/层级"`、`P_STATUS == "状态"`
- **验收（红）**：先把 `P_HEADER` 改成 10 列 ⇒ 新用例 `test_role_column_survives_alias_insert`（对 10 单元格行断言 `row[P_ROLE] == "主犯"`）**红**——索引仍是 `P_HEADER[3]`，取到「身份」；再改按名取列 + 同步 3 个夹具构造器 ⇒ 绿，全量 `timeout 300 python -m unittest discover -s scripts/tests` 绿
- **依赖**：无（与 T002 不同文件，可并行）

### T004 模板、目录与命名白名单

- [ ] T004 改 `assets/人员台账.template.md` 为 10 列；新增 `assets/人员档案.template.md`、`assets/对象资料.template.md`、`assets/人员研判报告-主档.template.md`；`init_case.py` 加 `06-人员与组织/02-人员档案`、`07-抓捕筹备/06-单位分册` 到 `DIRECTORIES` 与 `GITKEEP_DIRECTORIES`；`validate_case.FILE_NAME_RULES` 加两条；`test_templates.py` 同步 3 处（集合 32→35、`ON_DEMAND` 7→10、注释/用例名）
- **入参**：data-model §1/§2/§3、plan「新增模板定位」
- **出参**：init 后存在 `02-人员档案/.gitkeep`；模板集合精确 35 份（25 初始化 + 10 按需）
- **验收（红）**：`test_assets_contains_exactly_the_35_templates`、`test_templates_partition_into_25_init_and_10_on_demand`、`test_person_archive_dir_whitelisted`（init 后目录存在）→ **红**；改后绿
- **依赖**：T003（10 列表头）

### T005 `migrate`：8 列 → 10 列机械升级

- [ ] T005 在 `skills/case-staff/scripts/person_report.py` 加 `migrate --root [--dry-run] [--json]`：改表头字面量、数据行插两个空单元格、幂等、原子写
- **入参**：`--root`；台账现状（8/10/其它）
- **出参**：`{"ok":true,"written":[...],"skipped":[...],"errors":[],"counts":{...}}`；退出码 0/2
- **验收（红）**：`test_migrate_8_to_10`（8 列输入→表头逐字 10 列、数据行内容不变）、`test_migrate_idempotent`（二次 `skipped`）、`test_migrate_bad_header_exit2`（零写入）→ **红**；改后绿
- **依赖**：T003、T004

### T006 档案解析（四大块 + AI 建议四要素）

- [ ] T006 新建 `skills/case-staff/scripts/lib/person_report_model.py`：`parse_archive(text, source) -> (Archive, list[Warning])`
- **入参**：档案 `.md` 全文、相对路径
- **出参**：`Archive`（身份表、家庭成员、同案、事实摘要、证据、轨迹、通讯、抓捕要点、搜查、线索、补证、待核实行、`ai_suggestions`）；`Warning` = `{code,file,line,field,lookup}`
- **验收（红）**：`test_parse_archive_ok`、`test_parse_archive_missing_section`（`ARCHIVE_SECTION_MISSING`）、`test_parse_archive_bad_table`（`ARCHIVE_TABLE_INVALID`）、`test_ai_suggestion_requires_four_fields`（缺一不收录）、`test_ai_suggestion_topic_default`（无「适用」按罪名建议）→ **红**；改后绿
- **依赖**：T004（模板/表头）、T002

### T007 台账与抓捕清单解析

- [ ] T007 在 `skills/case-staff/scripts/lib/person_report_model.py` 加 `load_people(root) -> list[Person]`、`load_arrest(root) -> ArrestView`（`units` 按清单首次出现顺序、`rows` 含抓捕单位/风险）
- **入参**：`root`（项目根）
- **出参**：`Person` = `{pid,name,alias,identity,role,org,status,related,archive_link}`；`ArrestView` = `{units: list[str], by_pid: dict[str,dict]}`
- **验收（红）**：`test_load_people_10_cols`、`test_units_order_is_first_appearance`（清单顺序非字典序）、`test_arrest_missing_unit`（该行标记待阻断）→ **红**；改后绿
- **依赖**：T003

### T008 缺口计算（含「找谁/去哪找」）

- [ ] T008 在 `skills/case-staff/scripts/lib/person_report_model.py` 加 `compute_gaps(person, archive, evidence_ids) -> list[Warning]`
- **入参**：台账行、档案（可为 `None`）、合法 E 编号集合
- **出参**：缺口列表；每条带 `lookup`；`ARCHIVE_MISSING` 不阻断
- **验收（红）**：`test_gap_field_missing_has_lookup`（身份证空 → 1 条 + 文案）、`test_gap_archive_missing_not_blocking`、`test_gap_evidence_gap`（有罪名无 E）→ **红**；改后绿
- **依赖**：T006、T007

### T009 `check` 子命令装配

- [ ] T009 在 `skills/case-staff/scripts/person_report.py` 加 `check --root [--json]`：聚合阻断项/缺口，输出 `{ok,errors,warnings,counts}`，零写入
- **入参**：`--root`
- **出参**：载荷 + 退出码（errors→1；仅 warnings→0；根/台账错误→2）
- **验收（红）**：`test_check_blocks_missing_unit_zero_write`（退出 1、磁盘零新增）、`test_check_gaps_exit0`、`test_check_root_missing_exit2` → **红**；改后绿
- **依赖**：T008

**Checkpoint**：`check` 可独立验收（零写入、阻断/缺口分级、退出码）。

---

## Phase 2: User Story 1 - 一句话生成单个对象的研判对象页 (P1)

**Goal**：`--person P001` 生成 `04-对象资料/P001-姓名.md`。
**Independent Test**：只生成该对象一个文件，四大块顺序与页脚逐字正确。

### T010 [US1] 对象页渲染器

- [ ] T010 [US1] 在 `skills/case-staff/scripts/lib/person_report_model.py` 加 `render_object_page(person, archive, gaps, date) -> str`
- **入参**：台账行、档案、缺口列表、`date`（`YYYY-MM-DD`）
- **出参**：对象页 Markdown 全文（四大块 + 待核实清单 + 页脚）
- **验收（红）**：`test_object_page_four_blocks_order`（标题逐字）、`test_object_page_footer`（`生成物，勿手改 ｜ 生成时间：…`）、`test_object_page_blank_cell_is_pending`（空值→待核实并进缺口）→ **红**；改后绿
- **依赖**：T008

### T011 [US1] `render --person` 写对象页

- [ ] T011 [US1] 在 `skills/case-staff/scripts/person_report.py` 加 `render --root [--person P001] [--date] [--json]`：隐式 `check`、原子写、`--person` 只写该对象
- **入参**：`--root`、`--person`、`--date`
- **出参**：`{"ok":true,"written":[...],"skipped":[],"warnings":[]}`；阻断时退出 1 零写入
- **验收（红）**：`test_render_person_writes_one_file`（目录里只有 P001 的两份）、`test_render_blocked_writes_nothing`、`test_render_date_used_in_footer` → **红**；改后绿
- **依赖**：T009、T010

**Checkpoint**：US1 可独立交付（Markdown 对象页）。

---

## Phase 3: User Story 2 - 生成全案主档 (P2，MVP 取主档、不含分册)

**Goal**：`05-人员研判报告.md`，六段、按抓捕单位分节、内嵌对象页正文（同源）。
**Independent Test**：主档内嵌段与对象页正文逐字相等；单位顺序＝清单首现顺序。

### T012 [US2] 主档渲染器

- [ ] T012 [US2] 在 `skills/case-staff/scripts/lib/person_report_model.py` 加 `render_main_doc(case_name, arrest, pages_by_pid, date) -> str`
- **入参**：案名、`ArrestView`、`{pid: 对象页正文}`、`date`
- **出参**：主档 Markdown（六段；第四段每单位 `###`，内嵌正文去 H1/页脚）
- **验收（红）**：`test_main_doc_six_sections`、`test_main_doc_embeds_same_text`（与 `render_object_page` 输出逐字相等）、`test_main_doc_unit_order` → **红**；改后绿
- **依赖**：T010

### T013 [US2] `render` 全案写主档

- [ ] T013 [US2] 在 `skills/case-staff/scripts/person_report.py` 的 `render` 不带 `--person` 时：全案对象页 + 主档，四份产物同目录同名
- **入参**：`--root`、`--date`
- **出参**：`written` 含 N 份对象页 + 1 份主档；退出码 0
- **验收（红）**：`test_render_full_case_four_artifacts`（2 人 → 5 个 .md，含主档）、`test_main_doc_only_once_footer` → **红**；改后绿
- **依赖**：T011、T012

**Checkpoint**：US1 + US2 可交付（Markdown 全套）。

---

## Phase 4: User Story 3 - Word 公文导出 (P3)

**Goal**：每个生成的 `.md` 同目录同名出 `.docx`，A4、表格仿宋四号。
**Independent Test**：生成后 `.docx` 存在且同名；缺辅助脚本时报 `WORD_HELPER_MISSING`。

### T014 [US3] Word 适配层

- [ ] T014 [US3] 新建 `skills/case-staff/scripts/lib/word_export.py`：`locate_helpers()`、`export_docx(md_path, title, out_path) -> list[Warning]`
- **入参**：`.md` 路径、标题、目标 `.docx` 路径；环境变量 `OPENHIVE_MD_TO_WORD`/`OPENHIVE_DOCX_FORMATTER` 可选
- **出参**：`warnings`（含 `FONT_FALLBACK`）；缺脚本抛 `WORD_HELPER_MISSING`；临时文件 + `os.replace`
- **验收（红）**：`test_locate_helpers_env_override`、`test_export_missing_helper`（`WORD_HELPER_MISSING`）、`test_export_sets_a4_and_table_font`（python-docx 读回断言 A4、表格仿宋 14pt/表头加粗居中）→ **红**；改后绿
- **依赖**：T004（技能挂载说明）

### T015 [US3] `render` 接线 Word

- [ ] T015 [US3] 在 `skills/case-staff/scripts/person_report.py` 的 `render` 生成 Markdown 后调 `export_docx`；支持 `--no-word`、`--md-to-word`、`--docx-formatter`
- **入参**：同上 + 三个开关
- **出参**：`written` 含 `.docx`；`--no-word` 时不含；缺 helper 退出 2 且 `.md` 保留
- **验收（红）**：`test_render_writes_docx_same_name`、`test_render_no_word_skips_docx`、`test_render_word_helper_missing_exit2` → **红**；改后绿
- **依赖**：T013、T014

**Checkpoint**：US3 可交付（Markdown + Word）。

---

## Phase 5: User Story 4 - 同输入定日期重跑字节一致 (P4，MVP 只取场景 8)

**Goal**：同 `--date` 重跑 `.md` 字节相等；`check` 零写入。
**Independent Test**：跑两次后 `read_bytes` 相等。

### T016 [US4] 幂等与零写入验收

- [ ] T016 [US4] 在 `skills/case-staff/scripts/tests/test_person_report.py` 补幂等用例：全案跑两次比对 `.md` 字节；`check` 前后目录快照相等
- **入参**：同 T013 的夹具与参数
- **出参**：用例通过；不新增实现代码（发现差异则修渲染器排序/换行）
- **验收（红先确认能红）**：把 `--date` 写死两次跑，`assertEqual(bytes)`；再变异（去掉固定 date / 排序改用 `os.listdir`）必须红
- **依赖**：T015

**Checkpoint**：US4（幂等子集）可验收。

---

## Phase 6: Polish

### T017 技能接线（SKILL.md / references / 内勤工作流）

- [ ] T017 改 `skills/case-staff/SKILL.md` 加「人员研判报告」入口；新增 `references/人员研判报告.md`（工作流、`check`→`migrate`→`render` 顺序、`WORD_HELPER_MISSING` 处置、无脚本兜底）；`references/内勤工作流.md` 补「档案与台账双写」「报告过期提示（第二刀口径）」
- **入参**：quickstart §1/§2/§8、plan
- **出参**：三份文档；`SKILL.md` 含触发语与脚本命令
- **验收（红）**：`test_skill_mentions_person_report`（断言 `SKILL.md` 含「生成人员研判报告」与 `person_report.py`）→ **红**；改后绿
- **依赖**：T016

### T018 全量门禁与 quickstart 冒烟

- [ ] T018 跑 `cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`；按 quickstart §4 建夹具实跑 `check`/`render`；核对产物清单与 Word 版式清单
- **入参**：完整仓库
- **出参**：全量绿（基线 627 用例 + 本轮新增）；quickstart 产物 4 份 .md + 4 份 .docx；`docx_formatter inspect` 核对 A4/表格字体无回退
- **验收**：命令与实得输出写进提交信息；本机跑不了的（真栈、打印版式）进缺口表
- **依赖**：T017

---

## Dependencies & Execution Order

```
T001 ─┬─ T006 ─ T008 ─ T009 ─┐
T002 ─┤                      ├─ T010 ─ T011 ─ T013 ─ T015 ─ T016 ─ T017 ─ T018
T003 ─┼─ T004 ─ T005         │        └─ T012 ─┘
      └─ T007 ───────────────┘
```

- T001/T002/T003 可并行（不同文件）。
- T004 → T005 串行（同一台账与 init 清单）。
- T006 → T007 → T008 → T009 串行（同一模块 / `check` 装配）。
- T010/T011 → US1；T012/T013 → US2；T014/T015 → US3；T016 依赖 T015。
- T017 依赖全部功能；T018 最后跑。

## 并行示例

```bash
# 三个互不重叠的文件可同时开工：
T001: 写 scripts/tests/test_person_report.py 的夹具
T002: 写 scripts/lib/constants.py 的 GAP_LOOKUP
T003: 改 scripts/validate_case.py 的 P_HEADER

# 注意：test_person_report.py 是共享文件，T001 完成后其余测试任务串行写入。
```

## 实现策略

1. **先 Foundational（T001–T009）**：`check` 能跑通、零写入，这是所有故事的地基。
2. **US1（T010–T011）** → 单独验收对象页。
3. **US2（T012–T013）** → 主档同源。
4. **US3（T014–T015）** → Word。
5. **US4（T016）** → 幂等。
6. **T017–T018** 接线与收尾。
7. 每个任务结束即跑该任务用例 + 受影响套件，不攒批。

## 第二刀（本期不做）

| 项 | 对应 |
|---|---|
| 单位分册独立文件 | FR-016、US2 场景 5–7 |
| 发放版冻结/签收/换版 | FR-018～FR-021、US3 场景 1–3/8 |
| 来源指纹、标脏、一键更新 | FR-027～FR-032、US4 场景 1–7 |
| 右栏快捷动作（含 `dataAction` 联合类型 + 4 处断言） | FR-002、US1 场景 7 |

## Notes

- 每个任务都按「红→绿」验收；红不出来说明用例没钉住行为，先改用例。
- 路径全部相对仓库根；Python 用例统一在 `skills/case-staff` 下跑。
- 任务里出现的 `Warning` 字段与 contracts 的 `warnings` 条目同形：`{code,file,line,field?,lookup?}`。
