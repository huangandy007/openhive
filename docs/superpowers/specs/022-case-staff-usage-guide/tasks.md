# Tasks: 专案内勤使用说明（初始化生成 + 对话式教练）

**Input**: Design documents from `docs/superpowers/specs/022-case-staff-usage-guide/`
**Prerequisites**: `plan.md`、`spec.md`、`research.md`、`data-model.md`、`contracts/usage-guide-contract.md`、`quickstart.md`

**Tests**: 本 feature 明确要求 TDD。T-001 ~ T-008 必须先有会红的用例，再写最小实现；T-009 是手工 diff 审计；T-010 是真栈手工验收。不得把 T-009/T-010 写成“单测已覆盖”。

**Organization**: 按用户故事分阶段；测试与实现分开成任务，保证每个任务有明确入参、出参和独立验证命令。

**粒度约束**: 每项按 2–5 分钟的单次改动估算（不含首次环境安装与真栈等待）。T-018 若真栈可跑，可能超过 5 分钟。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可与同阶段其它任务并行（不同文件、无未完成依赖）
- **[Story]**: 仅用户故事阶段使用（US1/US2/US3/US4）
- 每个任务都带精确文件路径；入参 / 出参 / 验证见「Task I/O & Verification」表

## Path Conventions

- 技能包：`skills/case-staff/`
- 模板：`skills/case-staff/assets/`
- 脚本：`skills/case-staff/scripts/`
- 测试：`skills/case-staff/scripts/tests/`
- 本文档：`docs/superpowers/specs/022-case-staff-usage-guide/`

---

## Phase 1: Setup

**Purpose**: 记录改动前基线，避免把既有失败误算成本 feature 的红。

- [x] T001 在 `skills/case-staff` 跑全量单元测试，记录基线 `Ran N tests`、`assets=35`、`TEMPLATE_FILES=25`、`落盘=53`、当前分支/提交；不改任何文件。

**Checkpoint**: 基线可复现；若基线本身不是全绿，先停下报告，不进入 T002。

---

## Phase 2: Foundational（阻塞 US1 的共享契约）

**Purpose**: 把「资产集合 / 初始化计数 / 补建与回执 / 校验豁免」的红用例先钉住。T002、T004 完成后 US1 才能开始；T003 可与它们并行。

- [x] T002 更新精确期望：`skills/case-staff/scripts/tests/test_templates.py` 的 `INIT_TEMPLATES` 加入 `使用说明.template.md`，35/25 期望改为 36/26；`skills/case-staff/scripts/tests/test_init_case.py` 的 `EXPECTED_TEMPLATE_FILES` 加入 `使用说明.md`，25/53/97/52 期望改为 26/54/98/53；跑目标用例确认红。
- [x] T003 [P] 在 `skills/case-staff/scripts/tests/test_validate_core.py` 的 `ReferenceTest` 增加用例：干净工作区根的 `使用说明.md` 含 `P999/E999/M999/L999/T999/A999/V999` → `run_clean()`，确认 `REF_MISSING` 红；再在 `skills/case-staff/scripts/validate_case.py` 的 `EXCLUDED_BASENAMES` 加 `"使用说明.md"`，同用例转绿。
- [x] T004 在 `skills/case-staff/scripts/tests/test_init_case.py` 增加三组用例：老工作区删说明后重跑只补该文件且其它哈希不变；第二次运行零新增；人类回执在新工作区含引导句、第二次运行与 `--dry-run` 不含；确认红。

**Checkpoint**: T002/T004 的红已记录；T003 已独立红转绿。

---

## Phase 3: User Story 1 - 第一次用的人能开始 (Priority: P1)

**Goal**: 新工作区根目录生成《使用说明》，首屏三步可独立完成上手。

**Independent Test**: 临时目录初始化后，根目录出现 `使用说明.md`；只读首屏包含标题/定位、三步、教练句、“不用记编号”；T005/T007/T008 目标用例全绿。

### Tests for User Story 1

- [x] T005 [US1] 在 `skills/case-staff/scripts/tests/test_templates.py` 新增 `UsageGuideTest` 首屏用例：H1、定位、`## 30 秒上手` 三步、`## 不知道从哪开始，先问这一句`、教练句、“不用记编号”顺序；首屏 ≤350 个非空白字符；确认因模板不存在而红。

### Implementation for User Story 1

- [x] T006 [US1] 创建 `skills/case-staff/assets/使用说明.template.md` 骨架：UTF-8 无 BOM、恰好一个 H1、按设计 §4.2 写首屏四要素；本任务只写首屏，不写场景表；T005 转绿，T002 的资产集合部分转绿。
- [x] T007 [US1] 在 `skills/case-staff/scripts/init_case.py` 的 `TEMPLATE_FILES` 增加 `("使用说明.md", "使用说明.template.md")`，同步模块 docstring 与清单注释的 25→26、35→36、53→54；T002 的初始化集合/计数/字节复制用例转绿。
- [x] T008 [US1] 在 `skills/case-staff/scripts/init_case.py` 的 `emit` 成功分支增加条件回执：仅 `ok && !dry_run && "使用说明.md" in created_files` 时追加契约句；T004 的回执三态转绿。

**Checkpoint**: US1 可独立验收；此时 T-001/T-002/T-003 的 US1 部分已完成。

---

## Phase 4: User Story 2 - 按场景查全部功能 (Priority: P2)

**Goal**: 一份模板覆盖 8 个分组、47 条场景、12 个编号前缀、7 条硬边界与 10 项文件速查。

**Independent Test**: `UsageGuideTest` 全绿：8 个分组、7 张场景表行数 7/5/10/7/5/7/6=47、三列非空、主题关键词齐全、长度与禁用词合规。

### Tests for User Story 2

- [x] T009 [US2] 在 `skills/case-staff/scripts/tests/test_templates.py` 的 `UsageGuideTest` 增加文档契约用例：`## 编号速查` 12 前缀、8 个分组标题、7 张场景表的精确表头与行数、每行三列非空、每组必含主题关键词、第八组 7 条硬边界 + 10 项文件速查、全文 ≤4000、首屏 ≤350、禁用词；确认红。

### Implementation for User Story 2

- [x] T010 [US2] 在 `skills/case-staff/assets/使用说明.template.md` 写 `## 编号速查`（12 前缀）与第一~三组场景（7+5+10=22 行），话术从设计 §5.1–5.3 抄录并按民警口语微调；跑该三组的表头/行数断言转绿。
- [x] T011 [US2] 在 `skills/case-staff/assets/使用说明.template.md` 写第四~七组场景（7+5+7+6=25 行），话术从设计 §5.4–5.7 抄录；跑该四组的表头/行数断言转绿。
- [x] T012 [US2] 在 `skills/case-staff/assets/使用说明.template.md` 写第八组：7 条硬边界 + 10 项文件速查；压缩措辞使全文 ≤4000、首屏 ≤350 个非空白字符；T009 全绿，且无禁用词。

**Checkpoint**: US2 可独立验收；47/47 条场景齐全。

---

## Phase 5: User Story 3 - 对话式教练入口 (Priority: P3)

**Goal**: 用户说“怎么用 / 使用说明 / 我能问什么 / 第一次用 / 我现在该做什么”时，AI 只读说明与阶段看板并给下一步，不写盘。

**Independent Test**: `test_package` 的教练契约用例全绿；`SKILL.md` 有 5 触发词、入口五、只读约束、两类缺失提示、入口一回执句。

### Tests + Implementation for User Story 3

- [x] T013 [P] [US3] 先改 `skills/case-staff/scripts/tests/test_package.py`：`EXPECTED_SKILL_SECTIONS` 加 `入口五：使用说明（只读）`，新增教练契约用例（5 触发词、入口五步骤、只读不写、两类缺失提示、入口一回执），确认红；再改 `skills/case-staff/SKILL.md` 的 `description`、「何时使用」、新增入口五、入口一第 4 步回执，转绿。

**Checkpoint**: US3 可独立验收；教练入口不产生写操作。

---

## Phase 6: User Story 4 - 老工作区补建与重复初始化 (Priority: P4)

**Goal**: 存量工作区只补缺失的《使用说明》，已有文件哈希不变；重复初始化零新增。

**Independent Test**: T004 的补建/幂等用例全绿；`test_package` 的 26/36/54 精确字符串断言全绿；删说明后重跑只新增该文件。

### Tests + Implementation for User Story 4

- [x] T014 [US4] 先在 `skills/case-staff/scripts/tests/test_package.py` 的 `test_init_reference_counts_and_excerpt_rows` 把 25/35/53 期望改为 26/36/54，并增加 `使用说明.md` 行断言；确认红；再改 `skills/case-staff/references/初始化.md` 的文件清单、计数、无脚本步骤第 5 步、完成自检，转绿。

**Checkpoint**: US4 可独立验收；存量工作区升级路径成立。

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: 全量门禁、变异验证、范围审计与真栈验收边界。

- [x] T015 跑全量门禁 `cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`；跑旧计数 `grep`（现行口径命中目标 0）；跑 `git diff --name-only <base>..HEAD` 做 T-009 手工审计；记录实际命令与输出。
- [x] T016 变异 A（生成链）：依次从 `skills/case-staff/scripts/init_case.py` 的 `TEMPLATE_FILES` 删说明、删除 `skills/case-staff/assets/使用说明.template.md`、从 `skills/case-staff/scripts/validate_case.py` 的 `EXCLUDED_BASENAMES` 删说明；每次跑对应目标用例确认红，随后还原并确认绿；记录「拆哪行 → 红哪条」。
- [x] T017 变异 B（内容/教练/回执）：把 26/36/54 改回 25/35/53、从 `skills/case-staff/SKILL.md` 删入口五、删“只读不写”或两类缺失提示、删 `skills/case-staff/scripts/init_case.py` 的 `emit` 引导句、删 `skills/case-staff/assets/使用说明.template.md` 一个场景行或写超长；每次跑对应用例确认红，随后还原；记录实际红。
- [x] T018 按 `docs/superpowers/specs/022-case-staff-usage-guide/quickstart.md` 第 3–9 节做 T-010 真栈手工验收：新工作区生成、8 组各抽 1 条、整篇拖拽只插引用、老工作区只补说明、教练入口只读；能跑则记录通过数，跑不了或真模型行为无法验证则逐项记缺口，不写成单测覆盖。

**Checkpoint**: 全量绿、变异可复现、范围审计通过、真栈缺口如实记录。

---

## Task I/O & Verification

| ID | 入参 | 出参 | 验证 / 绿判据 | 估算 |
|---|---|---|---|---:|
| T001 | 改动前仓库；`skills/case-staff` | 基线记录（N、35/25/53、分支、提交） | 全量用例退出码 0；计数与 `init_case` 现况一致 | 3 min |
| T002 | `data-model.md` §6、contract §2.1、两个测试文件 | 测试期望改为 36/26、26/54/98/53 | 目标用例红：缺 `使用说明.template.md` / `使用说明.md`、计数不等 | 4 min |
| T003 | contract §3、`test_validate_core.py`、`validate_case.py` | 新豁免用例 + `EXCLUDED_BASENAMES` 一项 | 先报 `REF_MISSING`；加豁免后 `run_clean()` | 4 min |
| T004 | contract §2.3、spec FR-003/014/016 | 补建、幂等、回执三组用例 | 目标用例红：不补说明、回执缺句 | 5 min |
| T005 | plan 首屏顺序、contract §1.2 | `UsageGuideTest` 首屏用例 | 目标用例红：模板不存在或顺序/长度不符 | 4 min |
| T006 | 设计 §4.2 | 模板骨架：1 个 H1 + 首屏四要素 | T005 绿；资产集合含新模板 | 4 min |
| T007 | contract §2.1/§2.2、`init_case.py` | 清单一项 + docstring 26/36/54 | T002 的集合/计数/字节用例绿 | 3 min |
| T008 | contract §2.3、`emit` | 条件回执一句 | T004 回执三态绿：新工作区有、第二次/dry-run 无 | 3 min |
| T009 | contract §1.3–1.5、data-model §4 | `UsageGuideTest` 文档契约用例 | 目标用例红：缺分组/行数/边界/速查/超长 | 5 min |
| T010 | 设计 §4.4、§5.1–5.3 | 12 前缀表 + 22 行场景 | 前三组表头/行数断言绿 | 5 min |
| T011 | 设计 §5.4–5.7 | 25 行场景 | 第四~七组表头/行数断言绿 | 5 min |
| T012 | 设计 §5.8 | 7 边界 + 10 文件速查、长度达标 | T009 全绿；无禁用词 | 4 min |
| T013 | contract §4、`test_package.py`、`SKILL.md` | 教练用例 + SKILL 入口五/触发词/回执 | 先红（入口缺/触发词缺）；改 SKILL 后绿 | 5 min |
| T014 | contract §2.1、FR-017/018、`references/初始化.md` | 计数断言 + 文档 26/36/54 | 先红（旧计数）；改文档后绿 | 5 min |
| T015 | 全部实现 | 全量绿 + grep 清零 + diff 路径清单 | 退出码 0；旧计数现行命中 0；仅技能包/feature 文档 | 4 min |
| T016 | 生成链实现 | 变异记录（清单/模板/豁免） | 每次拆除后对应目标用例红；还原后绿 | 5 min |
| T017 | 内容/教练/回执实现 | 变异记录（计数/SKILL/emit/长度） | 每次拆除后对应目标用例红；还原后绿 | 5 min |
| T018 | `quickstart.md` 第 3–9 节、可用真栈 | T-010 验收记录 / 缺口表 | 能跑项通过；未跑项写“未验”，不写“已覆盖” | 5 min+ |

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (T001)**: 无依赖，先建立基线。
- **Phase 2 (T002–T004)**: T002、T004 完成后进入 US1；T003 与它们独立，可并行。
- **Phase 3 (US1, T005–T008)**: T005 依赖 T002；T006 依赖 T005；T007 依赖 T002/T006；T008 依赖 T004/T007。
- **Phase 4 (US2, T009–T012)**: T009 依赖 T005；T010 依赖 T006/T009；T011 依赖 T010；T012 依赖 T011。
- **Phase 5 (US3, T013)**: 可在 T001 后与 US1/US2 并行（不同文件）；不依赖模板内容。
- **Phase 6 (US4, T014)**: 依赖 T013（同一个 `test_package.py`）；文档修改不依赖 US2 内容。
- **Phase 7 (T015–T018)**: 依赖全部实现完成；T016/T017/T018 在同一工作树串行执行，避免变异互相污染。

### Critical Path

`T001 → T002 → T005 → T006 → T009 → T010 → T011 → T012 → T015 → T016/T017 → T018`

### Parallel Opportunities

- T003 与 T002/T004 并行（`test_validate_core.py` 与 `validate_case.py` 不与它们冲突）。
- T013 的测试编写与 SKILL 修改可与 US1/US2 并行；但 `test_package.py` 在 T014 之前不要再被其它任务改动。
- 同一模板文件（T006/T010/T011/T012）必须串行；同一 `init_case.py`（T007/T008）必须串行；同一 `test_init_case.py`（T002/T004）必须串行。

---

## Independent Test Criteria

| Story | 独立验收 | 命令 / 证据 |
|---|---|---|
| US1 | 新工作区有说明；首屏四要素齐全、≤350；回执只在首次出现 | `test_templates.UsageGuideTest` 首屏 + `test_init_case` 生成/回执用例 |
| US2 | 8 组、47 行、12 前缀、7 边界、10 速查、≤4000 | `test_templates.UsageGuideTest` 全绿 |
| US3 | 5 触发词、入口五、只读、两类缺失、回执 | `test_package` 教练契约用例全绿 |
| US4 | 删说明重跑只补一份；第二次零新增；计数 26/36/54 | `test_init_case` 补建/幂等 + `test_package` 计数断言 |

---

## Implementation Strategy

### TDD 顺序

1. T002–T005、T009、T013、T014 的“先红”半段必须先跑出实际失败，记录失败用例名与关键断言值。
2. T006–T008、T010–T012、T013/T014 的“转绿”半段只写最小改动，不顺手重构。
3. T016/T017 是变异验证：拆掉修复必须重新红；红不出来说明用例没钉住，先补用例再继续。

### MVP / 增量

- spec 的 MVP 边界是 **US1–US4 全部**，不按故事拆发布批次。
- 最早可演示增量是 **US1（T001–T008）**：新工作区能生成说明并完成首屏上手。
- 完整交付按 US1 → US2 → US3 → US4 顺序推进；US3 可与 US1/US2 并行。

### 提交纪律

- 每个任务完成后单独提交，提交信息写清「本 feature 的定制点」。
- 提交信息附本任务实际命中的 LEARNINGS 条目（若有）。
- 不把“未跑”写成“已覆盖”；真栈与真模型行为只进 T-018 缺口表。

---

## Notes

- 所有任务都在 `skills/case-staff/**` 与 feature 文档内；不碰 `packages/**`、`*.ts`、`package.json`、`bun.lock`、迁移或前端资源。
- 不新增脚本、reference、CLI 参数、依赖、数据库表、前端组件。
- 不在仓库根跑 `bun test`；本 feature 只跑 `skills/case-staff` 的 Python unittest。
- 47 条文案不抄进测试；测试只钉行数、表头、三列非空、主题关键词（research R8）。
- T-009 是手工 diff 审计，T-010 是真栈手工验收；两者都不伪装成自动化覆盖。
