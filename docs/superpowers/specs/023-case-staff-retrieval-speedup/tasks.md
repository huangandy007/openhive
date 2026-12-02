# Tasks: 专案内勤检索提速

**Input**: Design documents from `docs/superpowers/specs/023-case-staff-retrieval-speedup/`

**Prerequisites**: [plan.md](./plan.md)、[spec.md](./spec.md)、[research.md](./research.md)、[data-model.md](./data-model.md)、[contracts/init-case-upgrade-rules.md](./contracts/init-case-upgrade-rules.md)、[quickstart.md](./quickstart.md)

**Tests**: **必需**。spec 明确要求 TDD（T-001 ~ T-009 先红后绿），每个实现任务前都有对应的红用例任务。

**Organization**: 按用户故事分组。执行顺序按依赖调整为 US3 → US2 → US4 → US1 → US5（模板是补丁的正文来源，必须先有）。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可与同阶段其他任务并行（不同文件、无未完成依赖）
- **[Story]**: 所属用户故事（US1 ~ US5）
- 每个任务都写明「入参 / 出参」，出参是可检查的产物或命令结果

## Path Conventions

所有路径相对仓库根 `D:\project\study\openhive\openhive\`。

---

## Phase 1: Setup

**Purpose**: 记录改动前基线，供收尾对比。

- [ ] T001 跑现有全量测试并记录基线与用例数。入参：当前 `skills/case-staff/` 工作树；出参：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests` 全绿，记录「基线用例数 / 耗时」到实现记录

**Checkpoint**: 基线与总用例数已记录，后续新增用例可对比。

---

## Phase 2: Foundational

**Purpose**: 本功能无新增共享基础设施；预检、表格追加、测试基类均复用现有代码（见 research.md R1–R10），不设任务。

**Checkpoint**: 无阻塞项，直接进入 US3。

---

## Phase 3: User Story 3 - 新专案初始化即带检索约定 (Priority: P3)

**Goal**: `AGENTS.template.md` 增加「检索约定」，新初始化与重复初始化行为正确。

**Independent Test**: 跑模板与初始化用例；空项目初始化后 `AGENTS.md` 含该节，重复初始化哈希不变。

### Tests for User Story 3

- [ ] T002 [US3] 先写会红的模板与初始化用例。入参：设计文档 §3.1 正文（只读）；出参：`skills/case-staff/scripts/tests/test_templates.py` 新增 `AgentsRetrievalRulesTest`（恰一节/位置/13 路由/4 规则/不含列定义），`skills/case-staff/scripts/tests/test_init_case.py` 新增 `AgentsTemplateInitTest`（T-002 新初始化带节；T-003 重复初始化哈希不变），运行两条命令均红并记录实际红输出

### Implementation for User Story 3

- [ ] T003 [US3] 在模板插入「检索约定」。入参：T002 红用例、设计 §3.1 全文；出参：`skills/case-staff/assets/AGENTS.template.md` 在「硬边界」与「编号与命名」之间恰有一节，T002 两组用例转绿

- [ ] T004 [P] [US3] 做模板/初始化变异验证。入参：T003 绿态；出参：删掉整节 → `AgentsRetrievalRulesTest` 红；把 13 行路由删 1 行 → 红；恢复后绿；记录「拆哪一行 → 红哪几条 → 实得输出」

**Checkpoint**: 新专案路径可独立验收；模板正文成为后续补丁唯一来源。

---

## Phase 4: User Story 2 - 存量专案一条命令补上检索约定 (Priority: P2)

**Goal**: `init_case.py --upgrade-rules` 末尾追加、幂等、可预演、留痕。

**Independent Test**: `UpgradeRulesTest` 全套通过；对最小工作区 dry-run 零写入、真实执行一次、二次 skipped。

### Tests for User Story 2

- [ ] T005 [US2] 先写章节检测/提取的红用例。入参：契约 §2、data-model §2.1；出参：`skills/case-staff/scripts/tests/test_init_case.py` 新增 `UpgradeRulesTestBase`（最小工作区、`call_upgrade()` 辅助）与 `SectionExtractTest`（围栏内伪标题不算；模板缺节 `TEMPLATE_SECTION_MISSING`），运行红并记录

- [ ] T006 [US2] 先写追加语义的红用例。入参：契约 §5、data-model §2.2/§2.3；出参：同文件新增 `UpgradeAppendTest`（原文前缀不变、CRLF 保持、BOM 不重复、末尾无换行、dry-run 快照不变），运行红并记录

- [ ] T007 [US2] 先写参数与前置的红用例。入参：契约 §1.1/§2；出参：同文件新增 `UpgradePrecheckTest`（`ARG_CONFLICT`、缺 AGENTS/缺案件信息 `WORKSPACE_INCOMPLETE`，均退出 1 且快照不变），运行红并记录

- [ ] T008 [US2] 先写幂等与变更日志的红用例。入参：契约 §6/§7；出参：同文件新增 `UpgradeIdempotencyTest`（二次 skipped 且两文件字节不变；日志恰一行且旧行不变；日志缺失只 warning），运行红并记录

### Implementation for User Story 2

- [ ] T009 [US2] 实现章节检测/提取。入参：T005 红用例；出参：`skills/case-staff/scripts/init_case.py` 新增 `_iter_unfenced_lines` / `_find_section` / `_extract_section`（复用 `lib.tables.FENCE_RE`），T005 转绿

- [ ] T010 [US2] 实现 CLI 骨架与前置/跳过/预演。入参：T007 红用例、契约 §1–§3；出参：`init_case.py` 增加 `--upgrade-rules`、`run_upgrade`（冲突→前置→`precheck` 复用→已节 skipped→dry-run preview）、`emit_upgrade`，T007 转绿且 T008 中 skipped 用例转绿

- [ ] T011 [US2] 实现追加、回读校验与回滚。入参：T006 红用例、data-model §2.2/§2.3；出参：`init_case.py` 新增 `_detect_newline` / `_append_section_bytes`，追加后回读校验前缀与章节，失败按原长度 `truncate`，T006 转绿

- [ ] T012 [US2] 实现变更日志留痕。入参：T008 红用例、契约 §6；出参：`init_case.py` 新增 `_append_changelog`（惰性导入 `sync_docs.CHANGELOG_HEADER`，调用 `tables.append_row`，异常转 warning），T008 全绿

- [ ] T013 [US2] 做补丁变异验证。入参：T009–T012 绿态；出参：按 quickstart §4 的 7 项逐条拆改（删 skipped、删冲突、固定 LF、忽略 BOM、围栏不跳过、去回读、日志整份覆盖），每项记录红用例与实得输出，恢复后全绿

**Checkpoint**: 存量专案路径可独立验收；`--upgrade-rules` 可对任意最小工作区安全执行。

---

## Phase 5: User Story 4 - 技能能识别「升级工作区」并说明补丁 (Priority: P4)

**Goal**: `SKILL.md` 与 `references/初始化.md` 能路由到补丁命令。

**Independent Test**: 文档断言用例通过；人工阅读 SKILL 能找到触发词与命令。

### Tests + Implementation for User Story 4

- [ ] T014 [P] [US4] 先写文档红用例，再改两份文档到绿。入参：spec FR-024/FR-025、设计 §3.4 配套文案；出参：`skills/case-staff/scripts/tests/test_package.py` 新增 `RetrievalRulesDocTest`（description 与「何时使用」均含「升级工作区」「补检索约定」且指向 `--upgrade-rules`；`references/初始化.md` 含 `## 存量工作区升级` 与幂等/dry-run/变更日志），先红后改 `skills/case-staff/SKILL.md`、`skills/case-staff/references/初始化.md` 至绿

**Checkpoint**: 用户说「升级工作区」能由技能说明路由到补丁。

---

## Phase 6: User Story 1 - 右栏提问先查表 (Priority: P1)

**Goal**: 补丁后真栈三问按路由命中、调用数达标、误读为 0。

**Independent Test**: 各问新开会话，读/搜调用 ≤2/≤3/≤1；基线先测。

### Verification for User Story 1

- [ ] T015 [US1] 全量测试与范围检查。入参：T004/T013/T014 完成后的工作树；出参：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests` 全绿（记录总数）；`git diff --stat` 只含设计 §4 的 7 个文件；无新增依赖

- [ ] T016 [US2] 当前存量专案真实落盘。入参：当前在用案件专案根 `<项目根>`；出参：`init_case.py --root <项目根> --upgrade-rules --dry-run` 正文核对通过后真实执行一次；`AGENTS.md` 前缀未变、`变更日志.md` 恰一行、二次执行 `skipped`

- [ ] T017 [US1] 真栈三问补丁前后对照。入参：已同步的发布资产 `/d/assets/global/skills/asset_ab18e19f-3513-49f0-ae64-08f820855159/`（项目侧符号链接）、T016 后的专案；出参：补丁前基线 + 补丁后各问新开会话的读/搜序列与次数；三问 ≤2/≤3/≤1、误读 0，或按 SC-008 如实报告「基线已达标，未观测到提速」

**Checkpoint**: 用户故事 1 的验收数据齐全；未达标项如实记缺口。

---

## Phase 7: User Story 5 - 修掉会污染检索的数据错误 (Priority: P5)

**Goal**: 修正 M001 路径/状态；并行收尾，不阻塞技能交付。

**Independent Test**: 登记表路径与磁盘一致、状态合法、留痕，其他行不变。

- [ ] T018 [P] [US5] 按确认闸门修正 M001。入参：当前专案 `材料/00-材料登记表.md` 的 M001 行、磁盘实际位置；出参：先给「编号+摘要+来源」清单确认，再改路径/状态并留痕；验收为路径与磁盘一致、状态合法、其他行哈希不变；未完成时记缺口

**Checkpoint**: 真栈验收数据干净（或缺口已记录）。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: 无依赖，先跑 T001
- **Foundational (Phase 2)**: 无任务
- **US3 (Phase 3)**: 依赖 T001；T002 → T003 → T004
- **US2 (Phase 4)**: 依赖 T003（模板必须有节）；T005 → T009；T006 → T011；T007 → T010；T008 → T012；T013 依赖 T009–T012
- **US4 (Phase 5)**: 依赖 T001，可与 US2 并行（不同文件）
- **US1 (Phase 6)**: T015 依赖 T013 + T014；T016 依赖 T015；T017 依赖 T016 + 发布资产同步
- **US5 (Phase 7)**: 仅依赖 T001，可与任意阶段并行

### Parallel Opportunities

- **T004**（变异，只读+临时改）可与 T005 并行（不同文件）
- **T014**（`test_package.py` / `SKILL.md` / `references/初始化.md`）可与 Phase 4 全部实现任务并行
- **T018**（案件数据文件）可与所有任务并行
- 其余任务串行：T002/005–008 都改 `test_init_case.py`，T009–012 都改 `init_case.py`，不能并行

### Within Each Story

- 测试任务必须先跑红，再进入实现任务
- 实现任务按「提取 → 骨架 → 追加 → 留痕」顺序，每步只让对应红用例转绿
- 每个实现任务完成后只跑该任务对应的测试类，不跑全量（全量留给 T015）

## Parallel Example: Phase 4

```bash
# T014 与 Phase 4 并行（不同文件）：
Task: "写 test_package.RetrievalRulesDocTest 红用例并改 SKILL.md/references 到绿"
Task: "实现 init_case.py 的章节提取/追加/日志"

# T004 可与 T005 并行（只读验证 vs 写测试文件）：
Task: "模板变异验证"
Task: "写 SectionExtractTest 红用例"
```

## Implementation Strategy

### MVP First

1. T001 基线
2. T002–T004：模板带节（新专案路径）
3. T005–T013：存量补丁
4. T015–T017：验收（真实落盘 + 真栈三问）

### Incremental Delivery

- **增量 1**（T001–T004）：新专案初始化即带检索约定 → 可单独交付
- **增量 2**（T005–T013）：存量专案可一条命令补上 → 可单独交付
- **增量 3**（T014）：技能触发与说明
- **增量 4**（T015–T017）：真实专案与真栈验收
- **并行**（T018）：M001 数据修正，不阻塞 1–4

## Notes

- 所有测试命令必须带 `timeout`；全量命令在 `skills/case-staff` 下跑
- **T-003 是回归钉**：当前幂等行为已满足，T002 中的该用例不要求先红；报告不得写「先红后绿」
- 每个实现任务只改一个文件、只对一组红用例负责；跨文件改动拆给不同任务
- 手工任务（T016–T018）如实记录命令与输出；跑不了的项记为缺口，不写成已覆盖
- 提交信息标注「本 feature 定制点」与命中的 `#002-06`（单一出处）
