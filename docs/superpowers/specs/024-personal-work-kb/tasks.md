---
description: "个人业务知识库 Skill 的实现任务清单（TDD，2–5 分钟微步骤）"
---

# Tasks: 个人业务知识库 Skill

**Input**: `docs/superpowers/specs/024-personal-work-kb/`（plan.md / spec.md / data-model.md / contracts/ / research.md / quickstart.md）

**Prerequisites**: plan.md、spec.md、data-model.md、contracts/skill-cli.md、contracts/ledger-and-files.md、contracts/asset-release.md

**Tests**: 本 feature 明确要求 TDD（spec 的 TDD-001～TDD-010），因此每个任务都**先写会红的用例**。

## 粒度约定（重要）

- 每个 `T0xx` 是一个**主题任务**（单一职责、可独立验证、可单独提交），统一 18 个。
- 每个主题任务内部拆成 4–6 条**微步骤**，每条控制在 **2–5 分钟**；微步骤有明确产出。
- 顺序：**写红用例 → 跑红并记录 → 最小实现 → 跑绿 → 变异验证 → 门禁**。
- 完成判据一律是**命令 + 实际输出**；没跑的命令写「未跑」，不得写成已通过。
- 文件路径均相对仓库根 `D:\project\study\openhive\openhive`。
- 测试命令统一从仓库根执行，首段 `cd skills/personal-work-kb`；用 `unittest discover -s scripts/tests -p '<文件>.py'` 选单个测试文件，不用包路径导入。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 不同文件、无未完成依赖，可并行
- **[Story]**: US1～US9，对应 spec.md 的用户故事
- Setup / Foundational / Polish 不带 Story 标签

---

## Phase 1: Setup（共享骨架）

**Purpose**: 建立可测试的包骨架；此阶段结束时 `test_package` 全绿，`test_traceability` 作为**全程红灯**先落地（列出缺失 FR，直到 T017 才允许转绿）。

- [ ] T001 建立技能包骨架与法务文件，路径 `skills/personal-work-kb/`（SKILL.md、LICENSE、NOTICE.md、references/）
  - **入参**：plan.md 的目录树；`skills/llm-wiki-VENDORED.md` 的上游信息（仓库 / commit / v3.7.0 / 2026-12-05）
  - **出参**：`SKILL.md`（frontmatter 仅 `name: 个人业务知识库` + `description`）、MIT 全文 `LICENSE`、`NOTICE.md`（上游归属 + 改动说明）、`references/` 10 个空文件占位
  - **微步骤（每条 2–5 分钟）**：
    1. 建目录 `skills/personal-work-kb/{references,assets,scripts/lib,scripts/tests}` → `find` 可见 4 个子目录
    2. 写 `SKILL.md` frontmatter（精确两键）→ `head -5 SKILL.md` 只有两键
    3. 贴 MIT 全文到 `LICENSE` → 含 `MIT License`
    4. 写 `NOTICE.md` 上游三要素 → grep 到仓库 URL、commit、版本
    5. 建 `references/` 10 个文件（先写一级标题）→ `ls references | wc -l` = 10
  - **验证**：`cd skills/personal-work-kb && python -m unittest discover -s scripts/tests -p 'test_package.py' -v`（T002 后生效）；包内无 `.git/`、`node_modules/`

- [ ] T002 落地共享常量与移植库，路径 `skills/personal-work-kb/scripts/lib/{constants,fsops,blocks}.py` 与 `scripts/tests/{test_package,test_traceability}.py`
  - **入参**：data-model.md §1（目录/文件）、§3（列名）、§2（上限）；case-staff 的 `fsops.py` / `blocks.py`
  - **出参**：`constants.py`（版本、16 列名、枚举、20 目录、25 文件、上限，全部单一出处）、`fsops.py`（`resolve_within`/`atomic_write`）、`blocks.py`（AUTO 块读写）、两个守护测试
  - **微步骤**：
    1. 写 `test_package.py` 六类断言（<80 文件 / <2MB / frontmatter 两键 / references 精确集合 / 禁用目录 / 无网络 import）→ 先红
    2. 写 `test_traceability.py`（扫描测试源码的 `FR-0\d\d`，46 个编号）→ 此时只命中少数，**记录 45 条缺口，故意保持红**
    3. 抄常量表进 `constants.py`（只允许此处出现枚举字面量）→ import 通过
    4. 移植 `fsops.py` 并补 `path_outside_root` 用例 → 用例绿
    5. 移植 `blocks.py` 并补「缺 END 报错」用例 → 用例绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_package.py' -v`；另跑 `test_traceability.py` 并把「46 条中缺 N 条」写入 T002 提交信息（T017 才要求它转绿）

---

## Phase 2: Foundational（阻塞所有用户故事）

**Purpose**: 台账、两阶段日志、索引三个共享底座；未完成前任何用户故事都不能开始。

**CRITICAL**: T003/T004/T005 完成前不得进入 Phase 3。

- [ ] T003 [P] 实现台账读写，路径 `skills/personal-work-kb/scripts/lib/tsv.py` 与 `scripts/tests/test_register_docs.py`
  - **入参**：contracts/ledger-and-files.md §1（16 列表头、枚举、转义）；data-model.md §3
  - **出参**：`read_ledger()` / `append_row()` / `update_row()` / `remove_row()`；表头不符时报 `ledger_invalid`；同步补 `references/目录与台账.md`
  - **微步骤**：
    1. 在 `test_register_docs.py` 写 `test_header_exact`（逐字 16 列）→ 先红
    2. 写 Tab/换行转义用例（字段内 Tab→空格）→ 先红
    3. 实现 `read_ledger`（按表头取列，不按位置）→ 前两条绿
    4. 实现 `append_row`（重复 `原文路径` 拒绝）→ 用例绿
    5. 实现 `update_row`（自动刷新 `更新时间`）→ 用例绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_register_docs.py' -v`

- [ ] T004 [P] 实现两阶段日志，路径 `skills/personal-work-kb/scripts/lib/journal.py` 与 `scripts/tests/test_journal.py`
  - **入参**：data-model.md §10（journal schema、`prepared/applied`、5MB 上限）
  - **出参**：`prepare()` / `apply()` / `recover()`；支持 write / move / delete；异常逆序回滚
  - **微步骤**：
    1. 写「写页面后注入异常，恢复后文件不存在」用例 → 先红
    2. 写「手写 `prepared` journal，启动 recover 回滚」用例 → 先红
    3. 实现 `prepare` + `apply`（每步 fsync）→ 第 1 条绿
    4. 实现 `recover`（prepared 回滚 / applied 只删）→ 第 2 条绿
    5. 写「journal 无法解析 ⇒ `journal_unrecoverable`」用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_journal.py' -v`

- [ ] T005 实现索引生成与重建，路径 `skills/personal-work-kb/scripts/lib/index.py`、`scripts/rebuild_index.py` 与 `scripts/tests/test_register_docs.py`
  - **入参**：data-model.md §8（计数口径、固定标题）；台账行
  - **出参**：`render_index(rows)`、`rebuild_index.py --check`（漂移退出 1）；`index.md` 八个固定二级标题
  - **微步骤**：
    1. 写空台账 → 全零表格用例 → 先红
    2. 写「手改 index 后 `--check` 报 drift」用例 → 先红
    3. 实现计数（在库数 / 已删除 / 按类型/年度/警种/密级）→ 第 1 条绿
    4. 实现 `--check` 比对与 `--write` 重建 → 第 2 条绿
    5. 断言标题顺序与「请勿手工修改」提示 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_register_docs.py' -v`

**Checkpoint**: `tsv` / `journal` / `index` 全绿，用户故事可以并行开始。

---

## Phase 3: User Story 1 - 建库与上手（Priority: P1）MVP

**Goal**: 空白私有项目一键建库；重复执行零改动；冲突 `AGENTS.md` 拒绝。
**Independent Test**: quickstart §2（`status=created` → 20 目录 + 25 文件 → 二次 `exists` mtime 不变 → `agents_conflict`）。

- [ ] T006 [US1] 写全 16 份模板与两份说明文件，路径 `skills/personal-work-kb/assets/` 与 `scripts/tests/test_templates.py`
  - **入参**：contracts/ledger-and-files.md §2（AGENTS 10 节）、§3（使用说明 10 节 + 禁用词）、§4/§5（purpose、工作区模板）
  - **出参**：`AGENTS.template.md`、`使用说明.template.md`、`purpose.template.md`、`schema.template.md`、`index.template.md`、`log.template.md`、`ledger.template.tsv`、6 份页面模板、`工作区-模板/` 3 份；同步补 `references/建库.md`
  - **微步骤**：
    1. 写 `test_templates.py` 断言 AGENTS 十个二级标题 → 先红
    2. 写使用说明十节 + §3.2 禁用词零命中用例 → 先红
    3. 写 `AGENTS.template.md`（10 节，含 §2.2 硬约束句）→ 第 1 条绿
    4. 写 `使用说明.template.md`（10 节、零术语）→ 第 2 条绿
    5. 写 `ledger.template.tsv`（逐字 16 列表头）与其余模板 → 模板用例绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_templates.py' -v`

- [ ] T007 [US1] 实现建库脚本，路径 `skills/personal-work-kb/scripts/init_kb.py` 与 `scripts/tests/{test_init_kb,test_safety}.py`
  - **入参**：data-model.md §1（20 目录 / 25 文件）、§1.3（幂等与冲突）；CLI 契约 §1
  - **出参**：`init_kb.py --root --project-type private [--dry-run]`；JSON `{status, created, kept, missing, degraded}`；退出码 0/1/2
  - **微步骤**：
    1. 写 `test_project_type`（缺省/shared ⇒ 退出 1 零写入）→ 先红
    2. 写 `test_idempotent`（二次执行 mtime 不变）→ 先红
    3. 写 `test_agents_conflict`（原文件字节不变）→ 先红
    4. 实现预检 + 三空间/根文件创建 + `.gitkeep` → 三条绿
    5. 写 `test_safety` 的 `..`/绝对路径逃逸用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 180 python -m unittest discover -s scripts/tests -p 'test_init_kb.py' -v && timeout 180 python -m unittest discover -s scripts/tests -p 'test_safety.py' -v`

**Checkpoint**: quickstart §2 全过，US1 可独立交付（MVP）。

---

## Phase 4: User Story 2 - 批量存资料（Priority: P1）

**Goal**: 混合格式批量登记；坏文件隔离；重复跳过；断点续跑。
**Independent Test**: quickstart §3（4 份混合 → 4 行台账、3 份正文、PDF 空正文、重复 skipped、坏 docx failed 1）。

- [ ] T008 [US2] 实现正文抽取，路径 `skills/personal-work-kb/scripts/extract_text.py`、`scripts/lib/text_extract.py` 与 `scripts/tests/{test_extract_text,fixtures}.py`
  - **入参**：research D4（移植 `case-text.ts`/`case-sheet.ts` 算法与上限）；data-model §6；CLI 契约 §2
  - **出参**：docx / xlsx / html / md / txt 正文 + PDF 仅元数据；`.kb-text/<sha>.txt`；错误码 `docx_invalid`、`xlsx_invalid`、`unsupported_format`、`file_too_large`、`unzip_too_large`
  - **微步骤**：
    1. 写 `fixtures.py` 生成最小 docx/xlsx/html/pdf + 坏 zip → 夹具可读
    2. 写 docx 抽段落/表格用例 → 先红
    3. 实现 docx（zip + `word/document.xml`，`w:tab`/`w:br`/`</w:p>` 映射）→ 绿
    4. 写 xlsx 表名/表头/行数用例 → 先红；实现 workbook/sharedStrings → 绿
    5. 写 md/txt（UTF-8→GBK 回退）与 PDF 元数据用例 → 绿
    6. 写上限用例（20MB / 50MB / 2M 字符）→ 绿
  - **验证**：`cd skills/personal-work-kb && timeout 180 python -m unittest discover -s scripts/tests -p 'test_extract_text.py' -v`

- [ ] T009 [US2] 实现批量登记与缓存，路径 `skills/personal-work-kb/scripts/register_docs.py`、`scripts/cache.py` 与 `scripts/tests/test_register_docs.py`
  - **入参**：data-model §3.3（元数据规则）、§4（状态）、§5（缓存）、§6（正文）；CLI 契约 §3、§11
  - **出参**：`register_docs.py --paths|--dir [--recursive] [--dry-run]`；`{scanned, added, updated, skipped, failed, needs_review, reminders}`；`cache.py rebuild|verify|clear`；同步补 `references/存资料.md`
  - **微步骤**：
    1. 写「同内容不同文件名只一行」用例 → 先红
    2. 写「坏 docx 不阻塞整批，退出 3」用例 → 先红
    3. 实现逐文件抽取 + SHA256 + 台账追加 → 两条绿
    4. 实现元数据规则（标题/日期/文号/密级，未命中留空 + 需复核）→ 绿
    5. 实现缓存 rebuild/verify（删除缓存后去重仍生效）→ 绿
    6. 写「断点续跑不重复」用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 180 python -m unittest discover -s scripts/tests -p 'test_register_docs.py' -v`

**Checkpoint**: quickstart §3 全过；US2 可独立交付。

---

## Phase 5: User Story 3 - 整理重点文档（Priority: P1）

**Goal**: 分析 JSON 校验 + 摘要页/主题/实体一次原子提交。
**Independent Test**: quickstart §4（validate 通过 → 摘要页字段齐全 → 台账已编译 → 再跑 `page_exists`）。

- [ ] T010 [US3] 实现分析结果校验，路径 `skills/personal-work-kb/scripts/validate_step1.py` 与 `scripts/tests/test_compile.py`
  - **入参**：CLI 契约 §6（claims/topics/entities/connections/contradictions）；FR-019
  - **出参**：合法返回 `ok=true`；`EXTRACTED/INFERRED` 缺 evidence ⇒ `evidence_missing` 退出 1；只读
  - **微步骤**：
    1. 写「缺 confidence ⇒ analysis_invalid」用例 → 先红
    2. 写「EXTRACTED 无 evidence ⇒ 拒绝」用例 → 先红
    3. 实现闭集校验与 evidence 规则 → 两条绿
    4. 写「降级为 UNVERIFIED 后通过」用例 → 绿
    5. 断言运行前后文件哈希不变 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_compile.py' -v`

- [ ] T011 [US3] 实现摘要页与主题/实体原子提交，路径 `skills/personal-work-kb/scripts/create_page.py` 与 `scripts/tests/test_compile.py`
  - **入参**：data-model §7.2–7.4（frontmatter/小节/AUTO 块）；CLI 契约 §7；`journal.py`
  - **出参**：`create_page.py --kind source --input`；页面 + 台账 `已编译/摘要页` + `index.md` + `log.md` 同一 journal；目标存在 ⇒ `page_exists`；同步补 `references/整理.md`
  - **微步骤**：
    1. 写「摘要页六个小节 + source_sha256」用例 → 先红
    2. 写「页面/台账/索引三方一致」用例 → 先红
    3. 实现 source 页写入（模板渲染 + 原子写）→ 前两条绿
    4. 实现 topics/entities 的 AUTO 块创建/合并（同一 journal）→ 绿
    5. 写「第 2 个写入点注入失败 ⇒ 无半状态」用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 180 python -m unittest discover -s scripts/tests -p 'test_compile.py' -v`

**Checkpoint**: quickstart §4 全过；US3 可独立交付。

---

## Phase 6: User Story 4 - 查找并带出处回答（Priority: P1）

**Goal**: 台账过滤 + 别名展开 + 全文命中，返回 ≤5 条带出处的候选。
**Independent Test**: quickstart §5（有命中 ≤5、无命中空集 + hint、`--limit 6` 拒绝、只读）。

- [ ] T012 [US4] 实现检索层，路径 `skills/personal-work-kb/scripts/catalog_query.py` 与 `scripts/tests/test_query.py`
  - **入参**：CLI 契约 §5（search/catalog/context/reference、limit ≤5、别名表）；data-model §2
  - **出参**：`{matches[], total, truncated, hint}`，每条含 `title/source_path/doc_no/date/excerpt/digest_page/matched_in`；同步补 `references/查询与写作.md`
  - **微步骤**：
    1. 写「默认最多 5 条、第 6 条不返回」用例 → 先红
    2. 写「`--limit 6` ⇒ bad_limit 退出 2」用例 → 先红
    3. 实现台账过滤 + 排序 + 截断 → 两条绿
    4. 实现别名表展开（回答注明规范名）→ 绿
    5. 实现 `--mode reference`（必须 `--type`，3–5 篇）→ 绿
    6. 写「无命中 matches=[] + hint」与「未编译 digest_page=null」用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_query.py' -v`

**Checkpoint**: quickstart §5 全过；US4 可独立交付。

---

## Phase 7: User Story 5 - 归档与删除（Priority: P2）

**Goal**: 工作区→raw 移动归档；软删到回收站；>5 页/唯一来源二次确认；彻底删清理引用与缓存。
**Independent Test**: quickstart §6（归档无残留 → 未确认拒绝 → 软删路径正确 → `--purge` 台账行消失）。

- [ ] T013 [US5] 实现归档与删除，路径 `skills/personal-work-kb/scripts/{archive_doc,delete_doc}.py` 与 `scripts/tests/test_archive_delete.py`
  - **入参**：CLI 契约 §8、§9；data-model §4（引用改写）、§9（回收站布局）
  - **出参**：`archive_doc.py --path --category --year --dry-run`；`delete_doc.py --path [--purge] [--yes] [--cascade-confirm]`；`impact` 清单；同步补 `references/归档与删除.md`
  - **微步骤**：
    1. 写归档用例（工作区无残留、raw 一份、台账路径正确）→ 先红
    2. 实现归档移动 + 台账 + 索引 + 日志（同一 journal）→ 绿
    3. 写「无 `--yes` ⇒ confirm_required 零写入」用例 → 先红
    4. 实现软删 + 引用改写（`[[sources/...]]` → 纯文本）→ 绿
    5. 写「>5 页 / 唯一来源 ⇒ 需 `--cascade-confirm`」用例 → 绿
    6. 实现 `--purge`（正文/缓存/行清理 + 16 列快照入 log）→ 绿
  - **验证**：`cd skills/personal-work-kb && timeout 180 python -m unittest discover -s scripts/tests -p 'test_archive_delete.py' -v`

**Checkpoint**: quickstart §6 全过；US5 可独立交付。

---

## Phase 8: User Story 6 - 汇编成稿（Priority: P2）

**Goal**: 来源集确认后生成五种格式，每个要点带出处。
**Independent Test**: quickstart §8（synthesis 页 frontmatter `derived=true`、来源集与输入一致）。

- [ ] T014 [US6] 实现汇编页生成，路径 `skills/personal-work-kb/scripts/create_page.py`（`--kind synthesis`）与 `scripts/tests/test_synthesis_crystallize.py`
  - **入参**：data-model §7.5；CLI 契约 §7（`confirm_sources: true`、`format` 五值）
  - **出参**：`wiki/synthesis/<主题>-<format>.md`；未确认 ⇒ `sources_not_confirmed` 零写入；来源不存在拒绝；补 `references/汇编与结晶.md` 的「汇编」小节
  - **微步骤**：
    1. 写「未确认来源集 ⇒ 退出 1 零写入」用例 → 先红
    2. 写「来源不存在 ⇒ 拒绝」用例 → 先红
    3. 实现 confirm 校验 + 来源存在校验 → 两条绿
    4. 实现五种 format 渲染与 frontmatter → 绿
    5. 写「来源集与输入完全一致」用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_synthesis_crystallize.py' -v`

**Checkpoint**: quickstart §8 的 synthesis 部分全过。

---

## Phase 9: User Story 7 - 知识库体检（Priority: P2）

**Goal**: 只读体检，分类报告断链/孤立页/台账漂移/索引漂移/说明缺失。
**Independent Test**: quickstart §7（3 类缺陷全检出、前后哈希不变、`--check` drift 退出 1）。

- [ ] T015 [US7] 实现体检脚本，路径 `skills/personal-work-kb/scripts/lint_kb.py` 与 `scripts/tests/test_lint.py`
  - **入参**：data-model §12（15 个 code 与级别）、§8（索引计数）
  - **出参**：`{findings[], counts}`；`--fail-on error|warning`；只读；退出 0/1/2；同步补 `references/体检.md`
  - **微步骤**：
    1. 写「断链/孤立页/台账路径不存在 3 类全检出」用例 → 先红
    2. 实现台账 vs 文件系统 + `[[...]]` 解析 → 绿
    3. 写「页面缺 confidence / 索引漂移」用例 → 先红；实现 → 绿
    4. 写「前后全量 SHA256 不变」用例 → 绿
    5. 写 `--fail-on warning` 退出码用例 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_lint.py' -v`

**Checkpoint**: quickstart §7 全过；US7 可独立交付。

---

## Phase 10: User Story 8 - 对话结晶（Priority: P3）

**Goal**: 只处理用户明确提供的内容，默认 `INFERRED`，保存前确认。
**Independent Test**: quickstart §8 的 session 部分（无来源拒绝、来源与置信度正确）。

- [ ] T016 [US8] 实现会话结晶，路径 `skills/personal-work-kb/scripts/create_page.py`（`--kind session`）与 `scripts/tests/test_synthesis_crystallize.py`
  - **入参**：data-model §7.7；CLI 契约 §7（`confirm_summary: true`、`sources[]`）
  - **出参**：`wiki/synthesis/sessions/<主题>-<日期>.md`；无来源 ⇒ 拒绝；未确认 ⇒ `summary_not_confirmed`；补 `references/汇编与结晶.md` 的「结晶」小节
  - **微步骤**：
    1. 写「无 sources ⇒ 拒绝」用例 → 先红
    2. 写「`confirm_summary=false` ⇒ 退出 1」用例 → 先红
    3. 实现两条校验 → 绿
    4. 实现页面五个小节 + `confidence: INFERRED` → 绿
    5. 断言只接受显式 sources，不扫描会话 → 绿
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_synthesis_crystallize.py' -v`

**Checkpoint**: quickstart §8 全过；US8 可独立交付。

---

## Phase 11: User Story 9 - 发布为可复用资产（Priority: P3）

**Goal**: 包门禁通过，走既有资产通道发布 global，启用后探针通过，回滚有据。
**Independent Test**: asset-release §6 的 P1–P10；`git diff --stat packages/` 为空。

- [ ] T017 [US9] 收口发布材料与包门禁，路径 `skills/personal-work-kb/{NOTICE.md,references/安全与边界.md,references/发布与回滚.md}` 与 `scripts/tests/{test_package,test_safety}.py`
  - **入参**：contracts/asset-release.md §1–§2；data-model §13
  - **出参**：包 <80 文件 / <2MB；无网络 import、无 `jq/perl/node`；`NOTICE.md` 保留上游仓库 / commit / 版本；快照与 `vendor-manifest.sha256` 已删除（2026-12-06 裁定）；`packages/` 零 diff
  - **微步骤**：
    1. 补 `NOTICE.md` 与两份 reference（安全边界、发布回滚）→ 文件齐全
    2. 写 `test_package` 的禁止目录/网络 import/外部命令断言 → 先红
    3. 跑 `test_traceability.py`，补齐缺失的 `FR-XXX` 用例名，直到 46/46 → 全程红灯转绿
    4. 删除 `skills/llm-wiki/` 与 `vendor-manifest.sha256`（2026-12-06 裁定，处置记录见 `skills/llm-wiki-VENDORED.md`）→ 两路径均不存在
    5. 写 `UpstreamAttributionTest`：断言快照/清单已删除且 `NOTICE.md` 仍含三要素 → 先红后绿
    6. 跑 `bun run lint`、`bun run typecheck`、两个 package 测试 → 记录实际输出
  - **验证**：`cd skills/personal-work-kb && timeout 120 python -m unittest discover -s scripts/tests -p 'test_package.py' -v && timeout 120 python -m unittest discover -s scripts/tests -p 'test_safety.py' -v && timeout 120 python -m unittest discover -s scripts/tests -p 'test_traceability.py' -v`；`git diff --stat packages/` 为空

- [ ] T018 [US9] 真栈发布、启用、探针与回滚记录，路径 `docs/superpowers/specs/024-personal-work-kb/RELEASE.md`
  - **入参**：contracts/asset-release.md §3–§8；quickstart §10；私有「技能发布」项目
  - **出参**：`RELEASE.md`（assetId、版本、tag、P1–P10 逐项结果、回滚点）；资产 `published` + `global`
  - **微步骤**：
    1. （人工）`create_skill_draft`：name/category/tags/visibility/sourceDirectory → 记录 assetId
    2. （人工）`submit_skill_for_review` → 状态 `in_review`
    3. （人工）治理台业务审核 → `pending_tech`；管理员 `publish_skill` → `published`
    4. 私有项目启用 → 执行 P1–P10，逐项写「通过 / 未跑 + 原因」
    5. 回滚演练：旧 tag → `start_iteration`→`submit_iteration`→`publish_iteration`，断言版本 +1
  - **验证**：`RELEASE.md` 存在且 P1–P10 无「已验证」式空话；未跑项明确写「未跑」

**Checkpoint**: 发布验收完成；US1–US9 全部可交付。

---

## FR 覆盖索引（46/46）

| 需求 | 任务 |
|---|---|
| FR-001～006、036、037、040、041 | T006、T007 |
| FR-007、009、013、014、017 | T009 |
| FR-008 | T003 |
| FR-010 | T005 |
| FR-011 | T004、T011、T013 |
| FR-012、015、016 | T008 |
| FR-018、020、021 | T011 |
| FR-019 | T010、T011 |
| FR-022～026 | T012 |
| FR-027～030 | T013 |
| FR-031、032 | T014 |
| FR-033、034 | T015 |
| FR-035 | T016 |
| FR-038、039、046（横切） | T002（traceability）、T007（路径逃逸）、T017（无网络 import） |
| FR-042～045 | T017、T018 |

> 每个 `FR-XXX` 的用例名必须含编号（FR-046）；`test_traceability.py` 断言 46 个编号全部出现。

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1（T001–T002）**：无依赖，立即开始。
- **Phase 2（T003–T005）**：依赖 T001/T002；**阻塞所有用户故事**。
- **Phase 3（US1，T006–T007）**：依赖 Phase 2；MVP。
- **Phase 4（US2，T008–T009）**：依赖 US1（需要建好的库与台账）。
- **Phase 5（US3，T010–T011）**：依赖 US2（需要已登记文档）。
- **Phase 6（US4，T012）**：依赖 US2；编译页可选（未编译也能查）。
- **Phase 7（US5，T013）**：依赖 US1/US2。
- **Phase 8（US6，T014）**：依赖 US2（来源集来自台账）与 T011（`create_page.py` 底座）。
- **Phase 9（US7，T015）**：依赖 US1/US2。
- **Phase 10（US8，T016）**：依赖 T011（`create_page.py` 底座）与 T006（页面模板）。
- **Phase 11（US9，T017–T018）**：依赖 US1–US8 全部完成。

### Parallel Opportunities

- T003 / T004 / T005 三个底座互不共享文件，可并行。
- Phase 2 完成后：US2、US5、US7 可并行（不同脚本/测试文件）。
- US3 与 US4 可在 US2 后并行（编译与查询互不阻塞）；US6/US8 需等 US3 的 `create_page.py` 底座。
- T017 的包门禁可在 US1–US8 结束后与 T018 的准备并行（T018 需 T017 通过才发布）。

### Parallel Example: Phase 2

```bash
# T003/T004 改不同文件，可同时开工；T005 依赖 T003 的台账读取
Task T003: scripts/lib/tsv.py + scripts/tests/test_register_docs.py
Task T004: scripts/lib/journal.py + scripts/tests/test_journal.py
```

---

## Implementation Strategy

### MVP First（US1）

1. 完成 T001–T002（骨架与共享库）
2. 完成 T003–T005（台账/日志/索引）
3. 完成 T006–T007（模板 + 建库）
4. **STOP + 验证**：quickstart §2 全过
5. 可演示「一键建库 + 二次幂等 + 冲突拒绝」

### Incremental Delivery

1. MVP（US1）→ 建库可用
2. US2 → 存量文档可入库（第二个价值点）
3. US3 + US4 → 「整理—查询—出处」闭环
4. US5 + US6 + US7 + US8 → 维护、汇编、体检、结晶
5. US9 → 发布给全平台

### 每个任务的完成判据

- 用例先红：记录命令 + 实际失败输出；
- 实现后绿：记录命令 + 实际通过数；
- 变异：拆掉关键一行，对应用例必须红，记录「拆哪行 → 红哪条」；
- 门禁：`python -m unittest ...` + 受影响仓库命令（T017 起）；
- 未跑项写「未跑」，不写成已覆盖。

---

## Notes

- [P] 只标在「不同文件、无未完成依赖」的任务上。
- 每个主题任务完成即可提交，提交信息带 `FR-xxx` 与命中的 `LEARNINGS` 编号。
- 单元/集成测试不联网、不调模型；真模型验证只在 T018 手工探针。
- 不新增 `packages/**` 文件；`git diff --stat packages/` 必须为空。
- 包内文件数/大小以 `test_package.py` 为准；本清单预计 62 文件、350–450KB。
