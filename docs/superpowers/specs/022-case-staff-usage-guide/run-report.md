# feature 022 运行报告（专案内勤 · 使用说明）

**日期**：2026-12-02
**分支**：`feat/022-case-staff-usage-guide`
**feature base**：`98d5c7f467505a9fb11eb1d610889b2b35d6fd43`（设计文档提交）
**初版 HEAD**：`1ab4b9185b`（final review fix）+ 本报告提交；第二次 code review 修复见 §11
**提交数**：初版 23 个 = 1 个契约基线 + 13 个任务提交（T002–T014；T001 无代码改动）+ 7 个任务修复 + 1 个 final review fix + 1 个本报告；第二次 code review 修复另加 3 个提交。

## 1. 一句话结论

按 spec/plan/tasks 完成全部 18 个任务：初始化时生成《使用说明.md》（8 组 47 条场景 + 12 前缀速查 + 7 条硬边界 + 10 项文件速查 + 教练入口五），TDD 全流程（先红后绿 + 变异验证），单元测试全绿。T-010 真栈：首验 5/6 @ `03940b9b12`（第 4 项第 5 组口径不符），4 处文档修正后按留存回执复判 6/6；真模型未在最终 HEAD 重跑（见 §5 口径说明）。

## 2. 交付内容

| 交付物 | 变更 |
|---|---|
| `skills/case-staff/assets/使用说明.template.md` | 新增模板：首屏 187 非空白字符；全文 3681/4000；8 个分组、47 条场景、12 前缀、7 条硬边界、10 项文件速查 |
| `skills/case-staff/scripts/init_case.py` | `TEMPLATE_FILES` 增 `使用说明.md`；初始化成功回执追加引导句（仅创建时、独立成行） |
| `skills/case-staff/scripts/validate_case.py` | `EXCLUDED_BASENAMES` 增 `使用说明.md`（说明文档不参与引用扫描） |
| `skills/case-staff/SKILL.md` | 新增「入口五：使用说明（只读）」；5 个触发词；入口一第 4 步回执说明 |
| `skills/case-staff/references/初始化.md` | 文件清单、计数、无脚本第 5 步、完成自检同步为 26/36/54 |
| 测试 | `test_templates.py`、`test_init_case.py`、`test_validate_core.py`、`test_package.py` 新增/同步用例 |

**计数实测**：36 assets / 26 初始化模板 / 54 落盘文件 / 44 目录 / 28 `.gitkeep`。

## 3. 测试与门禁

```
cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests
→ 初版：Ran 809 tests / OK
→ 第二次 code review 补 3 条回归用例后：Ran 812 tests in 85.837s / OK / exit 0
```

- 基线：`Ran 781 tests / OK`；初版净增 28 条，review 补 3 条后净增 31 条，全部通过。
- 目标套件：`UsageGuideTest 18 + TemplateSetTest 4` `Ran 22 / OK`；`test_init_case` `Ran 54 / OK`；`test_package` `Ran 34 / OK`。
- 旧计数 grep（现行口径）：0 命中。
- 范围审计（`98d5c7f..HEAD`）：18 个路径，全部位于 `skills/case-staff/**` 与 `docs/superpowers/specs/022-case-staff-usage-guide/**`。
- `bun run lint` / `bun run typecheck`：**不适用，未执行**（本 feature 无 TypeScript 改动），不记为通过。
- 根目录 `bun test`：按项目规则未跑。

## 4. TDD 与变异验证

每个任务均先写红用例、后实现转绿；task 级评审逐条核对红值。变异验证记录：

| 变异 | 结果 |
|---|---|
| 删 `TEMPLATE_FILES` 的说明项 | `test_init_case` 19 failures/1 error（集合缺项、26!=25、补建、回执、dry-run） |
| 删 `使用说明.template.md` | `test_templates` 1F/19E；`test_init_case` 37F（`InitError: 模板缺失`） |
| 删 `EXCLUDED_BASENAMES` 说明项 | `ReferenceTest` 10 failures（`REF_MISSING` A999） |
| 删 SKILL 入口五 | `test_package` 5 用例红 |
| 删「只读不写」句 | 1 用例红 |
| 删 emit 回执句 | 1 用例红 |
| 删一条场景行 | 3 用例红（7!=6、47!=40、关键词缺） |
| 首屏加字超 350 | 1 用例红（383>350） |
| 去「人确认」只留「落账」 | 收紧后硬边界 1 红（旧断言为绿，已修） |
| `init_case.py` 注释计数回退 25/35/53 | **不红**（注释非权威，已裁定不补断言） |

## 5. 真栈手工验收（T-010）：首验 5/6 → 文档修正后复判 6/6

| 项 | 结果 | 证据 |
|---|---|---|
| 新工作区生成 | 通过 | 44 目录 / 54 文件，含 `使用说明.md`，与模板逐字节 `cmp` 一致 |
| 老工作区补建 | 通过 | `created_files == ["使用说明.md"]`，其余 53 文件哈希不变 |
| 回执三态 | 通过 | 首次含契约句；第二次与 `--dry-run` 不含；dry-run 零改动 |
| 8 组抽样 | 首验不通过 → 复判通过 | 首验 7/7 抽样中第 5 组「校验」口径与 `SKILL.md:40` 相反；修正 4 处文档口径后按留存回执复判 |
| 整篇拖拽 | 通过 | 输入框仅 `@使用说明.md`（9 字符），未灌全文 |
| 教练入口只读 | 通过 | 有/无工作区、说明存在/缺失四情形；文件快照 `NO_FILE_CHANGES` |

真栈探测：3010/4711 在听，`/openhive/auth/me` 200；未删状态目录、未杀进程、未起第二套栈。

**口径说明（不可视为 HEAD 已复验）**：

- 首验 HEAD 为 `03940b9b12`，首验 5/6；修正 4 处文档口径后按留存回执复判 6/6，但**真模型未在最终 HEAD 重跑**（`task-18-report.md` 自述“本轮不重跑真模型”）。
- 真栈项目内 `使用说明.md` 与最终 HEAD 模板在第 79/85/95 行不同（P 行、报告过期、校验顺序均为后续修正）。因此 6/6 只能证明「首验版的其余五项 + 修正后的抽样判读成立」，**不能**证明最终 HEAD 模板已在真栈被模型完整读过。
- 最终 HEAD 的模板内容由 `test_templates.py` 的单测钉住（见 §4 变异），真栈复验列为缺口（§8 第 10 项）。

## 6. 过程中修正的文档与行为不一致（真栈/评审发现）

| 位置 | 原内容 | 修正 |
|---|---|---|
| 编号速查 P 行 | 「涉案人员才编号」 | 「涉案人员与关系人才编号；证人/被害人/民警写姓名不编号」（对齐 `references/命名与编号.md:20`） |
| 第五组「校验」 | 「只报不改」 | 「先跑 `digest` 刷新协同台账、索引与看板，再跑校验器报缺失、编号重复/不一致、悬空引用；校验器只读，主数据不改」（对齐 `SKILL.md:40`、`内勤工作流.md:8,359-362`；第二次 review 再修正顺序） |
| 第四组「开专题」 | 「按溯源块写清引用了哪些 M/E/L」 | 「E/F/A（证据、待证事实、研判）」（对齐 `references/研判规则.md:22,29`） |
| 第四组「报告过期」 | 「对照来源哈希/日期报过期项」 | 「报告是生成时的快照；MVP 不检测是否过期、不主动提示…人工重跑生成」（MVP 不承诺第二刀） |
| 第六组「人员研判报告」 | 「先 `check` 再 `migrate` 再 `render`」 | 「先 `check`，旧表头先 `migrate` 并重新 `check`，再 `render`」（对齐 `SKILL.md:69`；第二次 review 修正） |

## 7. 裁定记录（Ruling）

1. **关键词 `/` 按“或”判定**：T009 关键词是核对清单而非逐字话术，任一侧命中即证明主题在场。
2. **模板缺失分支不补测**：该行为属既有 `_check_templates`，tasks.md T004 只列三组，记缺口。
3. **`init_case.py` 注释计数不补断言**：注释非权威，权威计数由 `references/初始化.md` 测试钉住。
4. **「只报不改」改文档不改技能**：设计 §5 引言明确行为以 SKILL.md 为准，校验收尾刷新展示区是既有工作流。
5. **最终评审 Minor 3/4 不修**：AI 列语义断言、失败分支回执句属测试覆盖缺口，当前实现未踩，记入缺口。

## 8. 未覆盖 / 缺口（不得视为已覆盖）

1. **全局资产发布链路未验**：真栈验收使用项目内技能副本；`D:/assets/global/skills/asset_ab18e19f-...` 尚未包含 022 新文件。**发版硬门禁**：发布资产后须对真实项目跑一次初始化，否则新工作区会因模板缺失 `exit 2`。
2. 应用内预览排版（表格/长行/窄屏）未验。
3. 真模型质量评分未做（只核对动作与确认点）；Word 导出未验（模型报 `WORD_HELPER_MISSING`）。
4. `init_case.py` docstring/注释计数无测试守护。
5. 契约「AI 会先做什么必须是确认点而非功能名」已补启发式断言（不得为空话 + 至少含一个动作词），仍**不是**语义判定；换个动词仍可能漏判。
6. 初始化失败分支不出现回执句无显式用例（结构上不可达）。
7. 测试侧仍存在存在性子串通道（如硬边界 6 `("不内置法律全文","法律全文")`），当前文本未踩。
8. T013 测试 4 条健壮性 Minor（`_section` 不跳围栏等）。
9. 栈进程早于 HEAD；022 无内核改动，未重启栈验证。
10. **最终 HEAD 的模板未在真栈用真模型重跑**：6/6 由首验 + 留存回执复判得出，真栈项目内 `使用说明.md` 与 HEAD 第 79/85/95 行不同（见 §5 口径说明）；HEAD 内容由单测钉住。

## 9. 复现命令

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests          # 全量：812 / OK
timeout 60  python -m unittest scripts.tests.test_templates.UsageGuideTest scripts.tests.test_templates.TemplateSetTest   # 22 / OK
timeout 300 python -m unittest scripts.tests.test_init_case                            # 54 / OK
timeout 60  python -m unittest scripts.tests.test_package                              # 34 / OK
timeout 120 python -m unittest scripts.tests.test_validate_core.ReferenceTest
```

## 10. 评审结论

- 每任务均经「规格符合性 + 任务质量」双评审；修复轮均含限定复审。
- 最终全分支评审（最强模型）：NEEDS FIXES → 1 Important（报告过期口径）+ 1 Minor（边界 1 断言）已修复；限定复审 **CLEAN**。
- 第二次全分支评审：无 Critical、6 Important（见 §11），全部处置；残留 Minor 与无法本机验证项记入 §8。
- 残留 Minor 3/4 已按 Ruling 记为缺口，不影响合入。

## 11. 第二次 code review（2026-12-02）

- 范围：`98d5c7f467..4e9e169598`，23 个提交，评审包 188 KB；四名评审分别覆盖 ① spec 一致性 ② TDD 真实性 ③ 实现链路 ④ 遗漏链路，主会话逐条复核。
- 结论：无 Critical；6 Important；若干 Minor。

| ID | 问题 | 处置 | 验证 |
|---|---|---|---|
| I1 | 模板「校验」行与 `SKILL.md:40` 的「先 digest 再校验」顺序相反 | 改模板文案 | `test_reviewed_document_fixes_are_pinned` 钉顺序；变异 M1 红 |
| I2 | FR-007「AI 会先做什么」仅断言三列非空，「无」也能过 | 补动作词 + 空话列表断言 | 变异 M3（AI 列改「无」）红 |
| I3 | 首轮 4 处内容修正无回归守护 | 逐项钉住 P 行 / 开专题 / 报告过期 / 校验 | 变异 M1、M2 红 |
| I4 | FR-018 无脚本第 5 步的复制说明无守护 | 钉「逐份核对『文件清单』26 项（含 `使用说明.md`）」 | 删该串即红（M4） |
| I5 | US4-AS2「用户改过的说明不被覆盖」无直证 | 新增 `test_user_edited_usage_guide_is_not_overwritten` | 变异 M5（强制覆盖）红 |
| I6 | T-010 6/6 的证据不是最终 HEAD | 改报告口径（§1/§5/§8），不重跑真模型 | 真栈文件与 HEAD 第 79/85/95 行 diff 留证 |

- Minor 已随手修：`data-model.md` 行号 `156`→`157`；`validate_case.py` 注释补 `使用说明.md`；`tasks.md` 18 项勾选；报告计数与复现命令口径。
- 修复提交：`e7bbcf27ef`（测试）、`28f94f75cc`（模板），文档修订随本报告提交。
- 变异验证（临时副本 `/tmp/022-mut.*`，仓库未受影响）：M1 校验行回退、M2 研判报告行回退、M3 AI 列改「无」、M4 删无脚本复制说明、M5 强制覆盖用户改动——均按预期红。
- 门禁：`Ran 812 tests in 85.837s / OK`。
