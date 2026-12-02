# Phase 0 Research: 专案内勤使用说明

**Feature**: `022-case-staff-usage-guide` | **Date**: 2026-12-02
**Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

> 目标不是“设计一个新系统”，而是回答：**哪些既有能力可以直接复用，哪些只需适配一处**。
> 所有“证据”均为本轮对仓库源码的实读行号；未运行真栈的部分另行标注。

## R1 — 初始化生成：复用 `TEMPLATE_FILES`，不新建安装器

**Decision**: 在 `init_case.TEMPLATE_FILES` 加一条 `("使用说明.md", "使用说明.template.md")`，由既有 `build_plan` / `apply_plan` 完成创建、幂等与补建。

**Rationale**:
- `build_plan` 已经把 `TEMPLATE_BY_TARGET` 与 `GITKEEP_FILES` 一起遍历：文件存在 → `kept_files`，缺失 → `created_files`（`scripts/init_case.py:358-383`）。
- `apply_plan` 对非 `IDENTITY_TEMPLATE_FILES` 的条目直接 `_read_bytes` → `_write_bytes`（`:408-429`），天然满足“静态模板、逐字节复制、不替换案名/案号”。
- `_check_templates` 对缺失模板沿用既有 `InitError("模板缺失…")`（`:386-395`），无需新增错误码。

**Evidence**: `init_case.py:89-116`（清单）、`:150`（`TEMPLATE_BY_TARGET`）、`:156`（仅两个身份文件替换占位）、`:358-383`、`:408-429`、`:446-474`。

**Alternatives rejected**:
- 新增 `install_usage_guide.py`：重复清单、幂等、错误码与项目根边界，且多一个入口要维护。
- 在 `apply_plan` 里特判写说明：破坏“静态模板走同一路径”的一致性。

## R2 — 老工作区补建：复用 `precheck` 的 `workspace` 模式

**Decision**: 不写迁移脚本；已有 `案件信息.md` + `AGENTS.md` 的工作区重跑初始化，由 `precheck` 返回 `workspace`，`build_plan` 只把缺失的 `使用说明.md` 放进 `created_files`。

**Rationale**: `precheck` 已把“两个身份文件都在”判为 `workspace`（`:328-331`）；`build_plan` 对已存在文件一律进 `kept_files`，不读取/不重写。已有测试 `test_old_project_backfills_only_z_and_keeps_existing_hashes`（`test_init_case.py:701-721`）已验证同一模式，可直接照写“删说明后重跑”。

**Evidence**: `init_case.py:302-355`、`:358-383`；`test_init_case.py:701-721`、`:723-731`。

**Alternatives rejected**:
- 单独迁移命令：违反“不做迁移脚本”的 spec 假设，并引入第二套幂等语义。
- 教练入口自动写盘补建：违反 FR-013“不得自行写盘”。

## R3 — 校验豁免：复用 `EXCLUDED_BASENAMES` + `TEMPLATE_BY_TARGET`

**Decision**: 只加 `EXCLUDED_BASENAMES += ("使用说明.md",)`；不新增校验器、不加新规则。

**Rationale**:
- 引用扫描在 `check_references` 里以 `name in EXCLUDED_BASENAMES` 跳过（`validate_case.py:507`）；`使用说明.md` 里的示例编号（`P999`/`E999` 等）因此不会报 `REF_MISSING`。
- 文件名规则在 `file_name_issues` 里对 `rel in init_case.TEMPLATE_BY_TARGET` 直接 `return []`（`:1314-1315`）；把说明加入 `TEMPLATE_FILES` 后自动获得同等待遇。
- 校验器没有“根目录文件白名单”；`使用说明.md` 不含非法字符/禁用词，仍是合法根文件。

**Evidence**: `validate_case.py:166`、`:494-515`、`:1303-1315`、`:1367-1385`；`validate_case.py:104-116`（`REQUIRED_FILES` 不排斥额外根文件）。

**Alternatives rejected**:
- 在 `_scan_references` 里按路径特判：分散且容易被后续重构遗漏。
- 要求说明避开所有编号：与设计“示例编号只作话术示例”冲突，也不利于民警理解。

## R4 — 教练入口：复用 `SKILL.md` 既有入口模式，不新增 reference

**Decision**: 在 `SKILL.md` 的 `description` 与「何时使用」加 5 个触发词，新增 `## 入口五：使用说明（只读）`，步骤按设计 §6.2 固定为“读说明 → 读阶段看板 → 只回三样 → 只读不写”。

**Rationale**:
- `test_package.EXPECTED_REFERENCES` 精确要求 10 份 reference（`test_package.py:26-37`）；新增 reference 会无谓扩大包结构。
- SKILL 的入口格式（编号步骤 + 硬边界引用）已经稳定；入口五只读，不需要脚本。
- `EXPECTED_SKILL_SECTIONS` 是精确集合（`test_package.py:39-48`），加入口五只需同步一处。

**Evidence**: `SKILL.md:3`（description）、`:11-17`（何时使用）、`:19-25`（入口一）、`:100-113`（硬边界）；`test_package.py:26-48`、`:192-196`。

**Alternatives rejected**:
- 新建 `references/使用说明.md`：说明内容已经是给民警看的静态文档，再写一份 AI 规则会形成第二内容源。
- 新建独立 skill：触发词与专案内勤高度重叠，违背“一个 skill 一句话触发”。

## R5 — 回执引导：复用 `emit`，只在“本次创建”时追加

**Decision**: 在 `init_case.emit` 的人类可读成功分支追加一句；条件为 `payload["ok"] and not payload["dry_run"] and "使用说明.md" in payload["created_files"]`。无脚本路径的回执由 `SKILL.md` 入口一第 4 步承担同一句话。

**Rationale**:
- `emit` 是唯一的人读回执出口（`:490-517`）；`--json` 分支不动，避免给机器接口加字段。
- “只在本次创建时”避免第二次运行/预演时重复提示；也让用例能钉住三种分支。
- 无脚本路径没有脚本可改，SKILL 必须写明同一句话；两处文本由测试同时钉住，防止漂移。

**Evidence**: `init_case.py:490-517`；`SKILL.md:19-25`；`test_init_case.py:895-908`（人读输出断言只钉首行与计数，追加一行不破坏既有用例）。

**Alternatives rejected**:
- 在 `--json` payload 加 `usage_guide_created`：机器接口无此需求，属多余字段。
- 只写在 SKILL：有解释器时脚本回执会缺这句话，违反 FR-014。

## R6 — 计数单源：以初始化清单为准，逐处同步

**Decision**: 现行口径 44 目录 / 26 初始化模板 / 36 assets / 28 `.gitkeep` / 54 落盘文件；只改 `init_case.py` docstring、`references/初始化.md`、三个测试文件的现行口径，不回写 019/020 历史规格。

**Rationale**:
- 目录与 `.gitkeep` 不变；模板 +1 直接推出 assets 36、落盘 54。
- 旧计数在技能包内共 6 处（见下表），全部是“现行口径”而非历史快照；`grep` 可清零。

**Evidence**（本轮 grep 的实际命中）:
- `init_case.py:7-8`、`:88`
- `references/初始化.md:51`、`:81`、`:113`（无脚本步骤第 5 步）、`:123`、`:125`
- `test_init_case.py:88`、`:549`、`:560`、`:638`、`:828`
- `test_templates.py:1`、`:4`、`:22`、`:303`
- `test_package.py:464`、`:471`、`:477-479`、`:482`、`:484`

**Alternatives rejected**:
- 把计数抽成常量再让文档引用：Markdown 文档无法执行常量；为 5 个数字引入生成器得不偿失。
- 回写 019/020：它们是历史验收快照，回写会篡改当时结论。

## R7 — 文档契约测试：放进 `test_templates.py`，不新建测试框架/模块

**Decision**: 在既有 `test_templates.py` 新增 `UsageGuideTest`；复用该文件的 `_read`、`_section_text`、`_table_blocks` 与 unittest discovery。

**Rationale**:
- 该文件已经按模板分组做内容断言（`CaseInfoTest`、`DailyReportTest`、`ResearchReportTest`），把说明的场景表、首屏、长度放进去符合既有组织方式。
- 不新增测试文件就不需要新的导入/路径样板；仍由同一条 `unittest discover` 跑。
- 直接用 `_section_text` 按 `##` 切组，用 `_table_blocks` 数场景行，不把 47 条文案抄进测试。

**Evidence**: `test_templates.py:1-13`、`:214-278`（helper）、`:297-326`（集合/结构）、`:354-390`（按模板内容断言）。

**Alternatives rejected**:
- 新建 `test_usage_guide.py`：同样可行，但多一份样板，且与 `test_templates` 的资产读取逻辑重复。
- 把 47 条话术逐字写进测试：会把文案钉死，违背“话术可按口语微调”；改为钉“行数 + 三列非空 + 主题关键词”。

## R8 — 场景覆盖判据：行数 + 表头 + 主题关键词

**Decision**: T-004 不逐字比对话术，而是断言：
1. 前 7 个 `##` 组各有一张表头为 `("场景", "你可以这样说", "AI 会先做什么")` 的表；
2. 每组数据行数精确为 `7/5/10/7/5/7/6`，合计 47；
3. 每行三列均非空；
4. 用一张“组 → 必含主题关键词”的映射表核对场景主题不缺失（关键词来自设计 §5）。

**Rationale**: 既满足 FR-007“不得只有功能名、必须有话术+确认点”，又允许后续润色话术；行数是 47 条覆盖的硬判据，不依赖人工数。

**Evidence**: 设计 §5.1-5.7 的表格行数（7/5/10/7/5/7/6）；本轮实测设计原文 47 行三列（含表格竖线）非空白字符合计 **2242**，单行最大 82，远低于 4000 总预算；`test_templates.py:337-343` 已有表格列数一致性检查可复用。

**Alternatives rejected**:
- 只检查“47”这个总数：某组少一行、另一组多一行会漏检。
- 逐条精确匹配全文：文案一改就红，维护成本高且与“口语微调”冲突。

## R9 — 长度口径：非空白字符，首屏以“不用记编号”行为界

**Decision**: `len(re.sub(r"\s", "", text))`；全文 ≤4000；首屏从 H1 起、到包含“不用记编号”的那一行止 ≤350。

**Rationale**: spec FR-009 已定“非空白字符”；以“不用记编号”行为界比“前 N 行”稳定，且与设计 §4.2 的四要素顺序一致。换行/空格不计数，避免 CRLF 与排版差异造成假红。

**Evidence**: spec FR-009；设计 §4.2、§4.4；`test_templates.py:248-261`（按行解析的既有写法）。

**Alternatives rejected**:
- 按字节数：UTF-8 中文 3 字节，口径与用户感知不符。
- 按“前 20 行”：排版一改就漂。

## R10 — 既有扫描器自动接管新模板，不新写检查

**Decision**: 把新模板加入 `INIT_TEMPLATES` 后，以下既有测试自动覆盖它，无需新增：
- `test_templates.test_every_template_is_utf8_without_bom_and_has_one_h1`
- `test_templates.test_templates_do_not_embed_legal_article_text`
- `test_templates.test_all_tables_have_consistent_column_counts`
- `test_constants.test_platform_parse_statuses_are_spec_only_and_never_copied_into_templates`
- `test_package.AssetPathTest`（只扫 `侦查/` 字面量）

**Rationale**: 这些扫描都遍历 `EXPECTED_TEMPLATES` 或 `assets/*.template.md`，集合扩一项即自动纳入；重复实现等于第二套规则。

**Evidence**: `test_templates.py:308-343`；`test_constants.py:106-120`；`test_package.py:22`、`:237-267`。

**Alternatives rejected**:
- 为说明单独写法条/状态词检查：同一前提两处实现，后续必漂移（`#002-06`）。

## R11 — T-009 范围检查：diff 审计，不伪装成单测

**Decision**: T-009 以 `git diff --name-only <base>..HEAD` 的手工审计执行，通过标准是“只出现技能包与 feature 文档路径”。不写“实现前会红”的单元测试。

**Rationale**: 要让一条单测在实现前红，只能断言一个尚不存在的文件清单，属同义反复；项目红线要求“不把测不了的写成已覆盖”。因此明确它是门禁，不是自动化用例。

**Evidence**: spec T-009 / SC-008；`CLAUDE.md` 的「三条红线」。

**Alternatives rejected**:
- 用测试扫描 `git diff`：依赖 base ref 与 CI 环境，单测不稳定。
- 声称“已有测试覆盖”：不实。

## R12 — 真栈行为：只做手工验收并记缺口

**Decision**: 真模型是否按说明给建议、应用内预览排版，均归入 T-010 手工验收；跑不了就写缺口。

**Rationale**: 单元测试只能验证模板文本与脚本行为，无法验证模型遵从度；设计 §9.4 已明确这一点。

**Evidence**: 设计 §9.4；spec FR-021 / SC-007。

**Alternatives rejected**:
- 用固定 mock 模型断言“建议内容”：测的是 mock，不是产品行为。

## 未决 / 需在实现期确认

无 `NEEDS CLARIFICATION`。以下为执行期记录项，不阻塞设计：
1. 模板实际写完后的非空白字符数（目标 ≤4000，首屏 ≤350）；
2. 全量测试实际 `Ran N tests` 与耗时；
3. T-010 真栈是否可跑（跑不了则记缺口）。
