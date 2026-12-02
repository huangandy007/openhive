# feature 022 运行报告（专案内勤 · 使用说明）

**日期**：2026-12-02
**分支**：`feat/022-case-staff-usage-guide`
**feature base**：`98d5c7f467505a9fb11eb1d610889b2b35d6fd43`（设计文档提交）
**HEAD**：`1ab4b9185b`（final review fix）+ 本报告提交
**提交数**：23 个（19 个任务提交 + T005/T009/T010/T011/T012 修复 + final review fix + 本报告）

## 1. 一句话结论

按 spec/plan/tasks 完成全部 18 个任务：初始化时生成《使用说明.md》（8 组 47 条场景 + 12 前缀速查 + 7 条硬边界 + 10 项文件速查 + 教练入口五），TDD 全流程（先红后绿 + 变异验证），单元测试全绿，真栈手工验收 6/6。

## 2. 交付内容

| 交付物 | 变更 |
|---|---|
| `skills/case-staff/assets/使用说明.template.md` | 新增模板：首屏 187 非空白字符；全文 3663/4000；8 个分组、47 条场景、12 前缀、7 条硬边界、10 项文件速查 |
| `skills/case-staff/scripts/init_case.py` | `TEMPLATE_FILES` 增 `使用说明.md`；初始化成功回执追加引导句（仅创建时、独立成行） |
| `skills/case-staff/scripts/validate_case.py` | `EXCLUDED_BASENAMES` 增 `使用说明.md`（说明文档不参与引用扫描） |
| `skills/case-staff/SKILL.md` | 新增「入口五：使用说明（只读）」；5 个触发词；入口一第 4 步回执说明 |
| `skills/case-staff/references/初始化.md` | 文件清单、计数、无脚本第 5 步、完成自检同步为 26/36/54 |
| 测试 | `test_templates.py`、`test_init_case.py`、`test_validate_core.py`、`test_package.py` 新增/同步用例 |

**计数实测**：36 assets / 26 初始化模板 / 54 落盘文件 / 44 目录 / 28 `.gitkeep`。

## 3. 测试与门禁

```
cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests
→ Ran 809 tests in 78.773s / OK / exit 0（收尾复验）
```

- 基线：`Ran 781 tests / OK`，本 feature 净增 28 条，全部通过。
- 目标套件：`UsageGuideTest + TemplateSetTest` `Ran 20 / OK`；`test_init_case` `Ran 53 / OK`；`test_package` `Ran 34 / OK`。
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

## 5. 真栈手工验收（T-010）：通过 6/6

| 项 | 结果 | 证据 |
|---|---|---|
| 新工作区生成 | 通过 | 44 目录 / 54 文件，含 `使用说明.md`，与模板逐字节 `cmp` 一致 |
| 老工作区补建 | 通过 | `created_files == ["使用说明.md"]`，其余 53 文件哈希不变 |
| 回执三态 | 通过 | 首次含契约句；第二次与 `--dry-run` 不含；dry-run 零改动 |
| 8 组抽样 | 通过 | 7/7 抽样与「AI 会先做什么」一致 + 第八组人工阅读；修正 3 处文档口径后复判 |
| 整篇拖拽 | 通过 | 输入框仅 `@使用说明.md`（9 字符），未灌全文 |
| 教练入口只读 | 通过 | 有/无工作区、说明存在/缺失四情形；文件快照 `NO_FILE_CHANGES` |

真栈探测：3010/4711 在听，`/openhive/auth/me` 200；未删状态目录、未杀进程、未起第二套栈。

## 6. 过程中修正的文档与行为不一致（真栈/评审发现）

| 位置 | 原内容 | 修正 |
|---|---|---|
| 编号速查 P 行 | 「涉案人员才编号」 | 「涉案人员与关系人才编号；证人/被害人/民警写姓名不编号」（对齐 `references/命名与编号.md:20`） |
| 第五组「校验」 | 「只报不改」 | 「跑校验器并刷新派生展示…；主数据不改，协同台账/索引/看板按最新数据重生成」（对齐 `SKILL.md:40`、`内勤工作流.md:8,359-362`） |
| 第四组「开专题」 | 「按溯源块写清引用了哪些 M/E/L」 | 「E/F/A（证据、待证事实、研判）」（对齐 `references/研判规则.md:22,29`） |
| 第四组「报告过期」 | 「对照来源哈希/日期报过期项」 | 「报告是生成时的快照；MVP 不检测是否过期、不主动提示…人工重跑生成」（MVP 不承诺第二刀） |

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
5. 契约「AI 会先做什么必须是确认点而非功能名」无语义断言（仅三列非空）。
6. 初始化失败分支不出现回执句无显式用例（结构上不可达）。
7. 测试侧仍存在存在性子串通道（如硬边界 6 `("不内置法律全文","法律全文")`），当前文本未踩。
8. T013 测试 4 条健壮性 Minor（`_section` 不跳围栏等）。
9. 栈进程早于 HEAD；022 无内核改动，未重启栈验证。

## 9. 复现命令

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests          # 全量：809 / OK
timeout 300 python -m unittest scripts.tests.test_templates.UsageGuideTest
timeout 300 python -m unittest scripts.tests.test_init_case
timeout 300 python -m unittest scripts.tests.test_package
timeout 300 python -m unittest scripts.tests.test_validate_core.ReferenceTest
```

## 10. 评审结论

- 每任务均经「规格符合性 + 任务质量」双评审；修复轮均含限定复审。
- 最终全分支评审（最强模型）：NEEDS FIXES → 1 Important（报告过期口径）+ 1 Minor（边界 1 断言）已修复；限定复审 **CLEAN**。
- 残留 Minor 3/4 已按 Ruling 记为缺口，不影响合入。
