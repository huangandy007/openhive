# Tasks: 知识冲突提示（026）

**Feature**: `026-knowledge-conflict`  
**Input**: [spec.md](spec.md)、[plan.md](plan.md)、[data-model.md](data-model.md)、[contracts/](contracts/)、[quickstart.md](quickstart.md)  
**Prerequisites**: plan.md（必需）、spec.md（必需）、research.md、data-model.md、contracts/、quickstart.md

**Tests**: REQUIRED（spec 与 plan 明确 TDD）。每个任务按「先写会红的用例 → 最小实现转绿 → 记录变异/缺口」执行；测试命令一律带 `timeout`，禁止在仓库根执行 `bun test`。

**Organization**: 按用户故事组织；每个任务为单一职责、可单独测试、入参/出参明确的 2–5 分钟 TDD 小步。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: 所属用户故事（US1–US7）；Setup / Foundational 无标签
- 每个任务行含精确文件路径；其下「入参 / 出参 / 验证」给出可独立执行的边界

## Path Conventions

- Skill 脚本与测试从各自 skill 根运行：`skills/case-staff/`、`skills/personal-work-kb/`
- 平台代码：`packages/app/src/`
- 共享口径源头：`docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json`

---

## Phase 1: Setup

**Purpose**: 建立两个 skill 自包含的口径薄副本与逐字同步闸门。

- [x] T001 [P] 建立两份口径薄副本与逐字同步测试，文件：`skills/case-staff/scripts/lib/conflict_definition.json`、`skills/personal-work-kb/scripts/lib/conflict_definition.json`、`skills/case-staff/scripts/tests/test_conflict_definition_sync.py`
  - 入参：源头 `docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-definition.json`
  - 出参：两份逐字节相同副本；同步测试断言源头与两份副本一致，任一副本改动即红
  - 验证：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_conflict_definition_sync -v`（先红后绿；临时改副本验证变红后还原）

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: 专案侧冲突存储与原子提交基础设施，支撑 US1–US3 及后续口径复用。

**CRITICAL**: 本阶段完成前不开始专案脚本与节点任务。

- [x] T002 实现专案 `conflict_store.py` 记录模型与纯规则（读取/校验/损坏判定/规范化/编号/key/指纹/project/operator），文件：`skills/case-staff/scripts/lib/conflict_store.py`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：`root`、definition JSON、记录/候选数据、`--project`/`--operator`/环境变量或默认值
  - 出参：`ConflictFile` 读取结果或 `conflicts_corrupted` 错误、规范化函数、`cf-` 确定性 id、key、`sha256:` 指纹、project/operator 解析值
  - 验证：在 `skills/case-staff` 运行 `timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖同输入重复 id 一致、未知/缺失字段/非法枚举/重复 id/状态不一致判损坏、project_mismatch 拒绝）

- [x] T003 实现专案冲突原子写、日志成对提交与损坏拒绝覆盖，文件：`skills/case-staff/scripts/lib/conflict_store.py`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：`root`、新的 `.conflicts.json` 内容、待追加的 `变更日志.md` 行
  - 出参：成功提交或 `commit_failed`（退出 4），失败时两文件回滚到旧字节；损坏 JSON 直接拒绝且零写入
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖临时故障注入成对回滚、`--dry-run` 零变更、损坏文件不被覆盖）

**Checkpoint**: 专案存储、校验、原子提交可用。

---

## Phase 3: User Story 2 - 判定口径防误报 (Priority: P1)

**Goal**: 零 LLM 候选抽取 + 固定结构语义判定校验，宁漏勿扰、不判真伪。

**Independent Test**: 固定专案夹具运行 `conflicts.py check`：候选每条带双方原文与出处；硬冲突脚本直接定级；缺任一侧原文/出处的判定被丢弃；置信映射正确；非冲突指纹抑制；输出不新增真伪结论或改写。

- [x] T004 [US2] 实现专案 `conflicts.py check` 候选抽取、硬冲突定级与 `--dry-run`，文件：`skills/case-staff/scripts/conflicts.py`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：`--root`、`--operation <oral_entry|z_d|person_report|closeout_plan|stage_board>`、`--input <json|->`、`--dry-run`、可选 `--project/--operator`
  - 出参：JSON 信封 `{ok,code,message,data,warnings,errors}`；`data.mode="candidates"`、`candidates[]`（含 `new_side/old_side/evidence`）、`compared_count`；无 judgments 时零写、零 LLM
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖实体抽取、硬冲突直接定级、空输入/坏输入错误信封、重跑确定性一致、`--dry-run` 哈希不变）

- [x] T005 [US2] 实现 `conflicts.py check --judgments` 固定结构校验、置信映射、会话确认清单与无冲突/失败回执，文件：`skills/case-staff/scripts/conflicts.py`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：T004 的候选结果、`--judgments <json|->`（`{类型, 双方引用原文, 双方出处, 置信度}`）
  - 出参：`data.mode="judged"`、合并后的 `records`/`conflicts`、`session_block`、无冲突 `receipt`（精确「已比对：与专案台账无冲突（比对 N 个对象）」）、`warnings`、`suppressed`、`existing_pending`、`new_ids`；失败信封 `message` 以「本次未完成冲突比对」开头
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖缺引用/出处丢弃、引用非候选子串丢弃、置信三档映射、重复/建议复核/须处理、非冲突指纹抑制、待核实复现闭环、幂等与不生成真伪结论）

**Checkpoint**: US2 可独立用固定夹具验证。

---

## Phase 4: User Story 1 - 专案产出落盘前发现冲突并当场裁决 (Priority: P1) —— MVP 用户主流程

**Goal**: 四个选项与批量裁决落盘留痕；五个 A 线确认节点接入并给出固定回执。

**Independent Test**: 固定专案夹具在五个节点逐一触发：冲突清单结构/四选项、无冲突回执、脚本失败回执且原流程继续、选项①②③④动作、批量「全部选①」无默认选中。

- [x] T006 [US1] 实现专案 `conflicts.py resolve` 四选项状态机、批量 `--all-pending`、幂等与日志同步，文件：`skills/case-staff/scripts/conflicts.py`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：`--root`、`--id <cf-id>`（可多个）或 `--all-pending`、`--choice <以新为准|以旧为准|暂存待核实|非冲突>`、`--note/--date/--operator/--page/--dry-run`
  - 出参：成功信封（含 `changed`、更新后记录/dry-run 预览）；同选择幂等 `changed=false` 不重复日志；已处理改选拒绝 `conflict_already_resolved`；`--all-pending` 仅允许「以新为准」且逐条留痕；经 T003 同一步写 `.conflicts.json` 与 `变更日志.md`
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖四选项状态、②待澄清动作落点由夹具/调用方测试、③不造草稿、④只留指纹审计、批量与无默认选中、损坏 JSON 拒绝、提交失败回滚退出 4）

- [x] T007 [US1] 接入专案 A 线五个确认节点文档与固定夹具测试，文件：`skills/case-staff/SKILL.md`、`skills/case-staff/references/内勤工作流.md`、`skills/case-staff/references/人员研判报告.md`、`skills/case-staff/scripts/tests/test_conflicts.py`
  - 入参：T004–T006 的 CLI 与回执契约；现有专案台账/案件信息/研判索引夹具
  - 出参：仅在既有小节内补充 `oral_entry`、`z_d`（口供/笔录走 Z，D 表只读识别）、`person_report`（check 后 render 前）、`closeout_plan`、`stage_board` 调用步骤与回执处理；不新增标题/确认节点/references 文件
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests -v`（覆盖五节点文档步骤与固定夹具 operation check、清单结构、无冲突/失败固定回执、已签发/发放只读、选项②带「与已有知识不一致，待澄清」不落定论、批量全部选①；`test_package.py` 既有标题/references 精确断言仍绿）

**Checkpoint**: US1 + US2 构成专案侧可独立验收闭环；US3 的留痕能力由 T002/T003/T006 测试保证。

---

## Phase 5: User Story 3 - 留痕可回溯与初始化空文件 (Priority: P1)

**Goal**: 两个 skill 初始化生成规范空 `.conflicts.json`，并保持精确结构断言。

**Independent Test**: 临时工作区初始化后两处均有合法空文件（非零字节、`version=1`、非空 `project`、`records=[]`）；重复初始化不覆盖；相关精确计数测试更新并全绿。

- [x] T008 [US3] 适配双 skill 初始化生成规范空 `.conflicts.json` 与精确测试，文件：`skills/case-staff/scripts/init_case.py`、`skills/case-staff/scripts/tests/test_init_case.py`、`skills/case-staff/scripts/tests/test_package.py`、`skills/personal-work-kb/scripts/init_kb.py`、`skills/personal-work-kb/scripts/lib/constants.py`、`skills/personal-work-kb/scripts/tests/test_init_kb.py`、`skills/personal-work-kb/scripts/tests/test_package.py`
  - 入参：`init_case.py --root/--case-name`、`init_kb.py --root/--project-type`；KB `build_file_bytes` 增加可选 `root` 参数并由 `create()` 传入
  - 出参：`<root>/.conflicts.json` 规范空文件（`project=basename(realpath(root))`，已有文件不覆盖）；既有三参调用与测试兼容；KB 初始化文件计数 25→26，case 相关精确计数/快照同步
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests -v`；`cd skills/personal-work-kb && timeout 300 python -m unittest scripts.tests.test_init_kb scripts.tests.test_package -v`

**Checkpoint**: 两 skill 初始化空态与 FR-034 一致。

---

## Phase 6: User Story 4 - 文件转入知识库时比对并留下「不同说法」 (Priority: P2)

**Goal**: B 线在 `register_docs` / `create_page` 节点比对，裁决同事务写 `.conflicts.json` + `log.md` + 旧 wiki 页「不同说法」，模板与查询可追认知演变。

**Independent Test**: KB 夹具覆盖 `台账.tsv` live 行、`wiki/` 摘要/主题/实体页、`raw/` 原文与权威序；`resolve --choice 以新为准` 三处同事务更新；②/③不写成定论；`catalog_query.py --keyword 张三` 可追旧说法/原因/依据。

- [x] T009 [P] [US4] 实现 KB `conflict_store.py` 校验与 `journal` 原子提交基础，文件：`skills/personal-work-kb/scripts/lib/conflict_store.py`、`skills/personal-work-kb/scripts/tests/test_conflicts.py`
  - 入参：知识库 `root`、定义 JSON、记录更新与待写条目（json/log/页面）
  - 出参：与专案同构的读取/校验/编号/指纹函数；写盘前 `journal.recover`，写盘走一次 `journal.commit`，失败逆序回滚并返回 `commit_failed`（退出 4）
  - 验证：`cd skills/personal-work-kb && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（先红后绿；覆盖损坏拒绝、单事务失败回滚、指纹/编号与专案口径一致）

- [x] T010 [US4] 实现 KB `conflicts.py check` 候选生成、判定校验与回执，文件：`skills/personal-work-kb/scripts/conflicts.py`、`skills/personal-work-kb/scripts/tests/test_conflicts.py`、`skills/personal-work-kb/scripts/tests/test_package.py`
  - 入参：`--root`、`--operation <register_docs|create_page>`、`--input <json|->`、可选 `--judgments`/`--dry-run`
  - 出参：复用 `tsv.py`/`schema.py`/`blocks.py`/`index.py` 读取 live 行与 wiki 页；权威序 `raw/ > wiki/ > 工作区/`（草稿排除）；`session_block`、无冲突精确回执「已比对：与知识库无冲突（比对 N 个对象）」、失败固定短语；包结构断言更新顶层脚本 11→12
  - 验证：`cd skills/personal-work-kb && timeout 300 python -m unittest discover -s scripts/tests -v`（覆盖 register_docs/create_page 两 operation 固定夹具、权威序、缺引用/出处丢弃、零写候选模式、`test_package.py` 禁网/包文件数<80 等全绿）

- [x] T011 [US4] 实现 KB `conflicts.py resolve` 四选项与「不同说法」同事务更新，文件：`skills/personal-work-kb/scripts/conflicts.py`、`skills/personal-work-kb/scripts/tests/test_conflicts.py`
  - 入参：`--root`、`--id/--all-pending`、`--choice`、`--note/--date/--operator/--page/--dry-run`
  - 出参：`resolve` 结果信封；选项①在同一 `journal.commit` 更新 `.conflicts.json`、`log.md` 与旧 wiki 页 `## 不同说法`（含之前说法/原因/依据/已被取代）；②/③不写定论仅在既有待核/待解问题或记录留标记；④指纹审计
  - 验证：`cd skills/personal-work-kb && timeout 300 python -m unittest scripts.tests.test_conflicts -v`（覆盖同事务三处一致、回滚原状、②/③不定论、幂等与批量限制）

- [x] T012 [US4] 补齐 KB 文档、模板「不同说法」与查询验证夹具，文件：`skills/personal-work-kb/SKILL.md`、`skills/personal-work-kb/references/存资料.md`、`skills/personal-work-kb/references/整理.md`、`skills/personal-work-kb/references/查询与写作.md`、`skills/personal-work-kb/assets/source-page.template.md`、`skills/personal-work-kb/assets/topic-page.template.md`、`skills/personal-work-kb/scripts/tests/test_conflicts.py`
  - 入参：T010/T011 的 CLI 与既有 `create_page.py` sections 机制；既有 `catalog_query.py`
  - 出参：两个节点既有小节补调用步骤；source/topic 模板补 `## 不同说法` 节（entity 已有）；查询与写作既有回答纪律补一条；不新增标题/references 文件；测试断言 `catalog_query.py --keyword 张三` 命中摘要/主题页并可读出旧说法/原因/依据，②/③不写成定论
  - 验证：`cd skills/personal-work-kb && timeout 300 python -m unittest discover -s scripts/tests -v`（既有模板/文档/包结构断言与新增夹具全绿）

**Checkpoint**: US4 独立可验证；知识库侧 A/B 共用口径一致。

---

## Phase 7: User Story 5 - 右栏横带「冲突提示：N」 (Priority: P2)

**Goal**: 复用现有提醒横带与项目读文件链路，紧凑显示冲突计数、失败态与悬停详情卡，并门控启用的项目。

**Independent Test**: 组件测试与真栈：合法 3 条待处理+须处理显示「冲突提示：3」并悬停显示详情卡；建议复核/重复/待核实不计入；0 不渲染；缺失/损坏横带显示「冲突提示：失败」（清单页显示「读取失败」）；普通项目不渲染；与「案件提醒：N / 0 / 失败」等宽并列且零回归。

- [x] T013 [P] [US5] 实现 `conflict-file.ts` 解析、计数、路径构造与变更信号，文件：`packages/app/src/project/conflict-file.ts`、`packages/app/src/project/conflict-file.test.ts`
  - 入参：从项目根读取的 `.conflicts.json` 原始内容/加载结果（`undefined` 表示缺失/失败）
  - 出参：解析后的记录/状态/计数（仅 `status=待处理 && confidence=须处理`）；`冲突路径(projectId)`；缺失/非法/版本不支持/未知枚举的失败态；模块级变化信号与版本号
  - 验证：`cd packages/app && timeout 300 bun test src/project/conflict-file.test.ts`（覆盖合法空、3 条计数、建议复核/重复/待核实排除、损坏/缺失、信号递增；断言不使用 `toBeNull`）

- [x] T014 [US5] 适配横带并实现冲突入口组件与启用门控，文件：`packages/app/src/project/conflict-entry.tsx`、`packages/app/src/project/conflict-entry.test.tsx`、`packages/app/src/project/case-alert-entry.tsx`、`packages/app/src/project/case-alert-entry-connected.tsx`、`packages/app/src/project/case-alert-entry.test.tsx`、`packages/app/src/ai-session/ai-session-slot.tsx`
  - 入参：`ProjectEnablement`（`skills()`，未加载/未含 `专案内勤` 或 `个人业务知识库` fail-closed）、`LoadFileContent`/项目文件读取能力、现有 `CaseAlertEntry` props
  - 出参：同横带等宽并排的「案件提醒：N / 0 / 失败」 + 「冲突提示：N / 失败」（均经 `TooltipV2` 悬停详情卡）；`CaseAlertEntry` 新增可选 `并列` prop 默认输出不变；读取失败/缺失/损坏横带显示「冲突提示：失败」，0 不渲染，清单页显示「读取失败」；点击跳 `case://<projectId>/conflicts/all`；`session-panel.tsx` 不改
  - 验证：`cd packages/app && timeout 300 bun test src/project/conflict-entry.test.tsx src/project/case-alert-entry.test.tsx`（覆盖并列布局、门控、四态、独立点击/计数、既有提醒零回归）

**Checkpoint**: US5 横带可独立测试与真栈验收。

---

## Phase 8: User Story 6 - 中栏「冲突」清单页与去会话处理 (Priority: P2)

**Goal**: 三组清单、四要素与选项、去会话预填不自动发送、处理后重读更新；与提醒页独立。

**Independent Test**: 组件测试与真栈：三类记录分组正确；每条四要素与四选项；预填选择且不自动发送；处理完成后横带与清单重读更新；读取失败 ≠ 空清单；提醒页独立。

- [x] T015 [US6] 实现中栏冲突清单路由、无 `CaseDetailApi` 渲染与三组清单页，文件：`packages/app/src/center/case-route.ts`、`packages/app/src/center/case-route.test.ts`、`packages/app/src/center/case-view.tsx`、`packages/app/src/center/case-view.test.tsx`、`packages/app/src/center/case-views/conflicts.tsx`、`packages/app/src/center/case-views/conflicts.test.tsx`、`packages/app/src/center/center-content.tsx`
  - 入参：`CaseView` props（可选 `loadFile`、`goSession` 注入）、路径 `view="conflicts"`、`.conflicts.json` 读取结果
  - 出参：`视图表` 增加 `"conflicts"`；`CaseView` 在 `Show when={props.api}` 前处理 conflicts 分支；三组（待处理/待核实/已处理）、建议复核标记、重复低优先、四要素与四选项文案、空态/读取失败区分；不依赖 `CaseDetailApi`；与提醒页独立
  - 验证：`cd packages/app && timeout 300 bun test src/center/case-route.test.ts src/center/case-view.test.tsx src/center/case-views/conflicts.test.tsx`（覆盖分组/四要素/空错态/无默认选中/批量「全部选①」入口/提醒独立）

- [x] T016 [US6] 实现「去会话处理」预填与跨会话一次性待预填槽，文件：`packages/app/src/ai-session/send-to-session.ts`、`packages/app/src/ai-session/send-to-session.test.ts`、`packages/app/src/center/case-views/conflicts.tsx`、`packages/app/src/center/case-views/conflicts.test.tsx`
  - 入参：选中记录的 `id`、选中项（无默认；已处理用原 `choice`）、`operation.session_id`、当前会话/会话路由
  - 出参：预填文本（选中「冲突 {id}：我选 {choice_label}」或未选中提示句）；复用 `发到会话(..., "替换")` 与 `sessionHref`/`会话路径` 导航；跨会话通过可选一次性槽在右栏下一次登记输入收件口消费；绝不自动发送；既有发送默认行为不变
  - 验证：`cd packages/app && timeout 300 bun test src/ai-session/send-to-session.test.ts src/center/case-views/conflicts.test.tsx`（覆盖选中/未选中/已处理预填、跨会话槽一次性消费、不调用发送、同会话不导航）

- [x] T017 [US6] 接入 `.conflicts.json` 变化重读、窗口焦点/可见性兜底与竞态作废，文件：`packages/app/src/pages/layout-new.tsx`、`packages/app/src/pages/layout-new.test.tsx`、`packages/app/src/project/conflict-entry.test.tsx`、`packages/app/src/center/case-views/conflicts.test.tsx`
  - 入参：现有 `file.edited`/`message.part.updated` patch 事件路径、`conflict-file.ts` 变化信号与版本；挂载/切项目/进入清单/窗口 focus/visibility
  - 出参：命中 `.conflicts.json` 时触发模块级信号；横带与清单重读并丢弃迟到回包（`onCleanup` 版本守卫）；不轮询、不新增后端事件、不改提醒刷新；中栏裁决后清单与横带数字更新
  - 验证：`cd packages/app && timeout 300 bun test src/project/conflict-entry.test.tsx src/center/case-views/conflicts.test.tsx` 及 `layout-new` 对应测试（模拟事件/焦点/切项目/迟到回包；断言提醒 API 未被调用）

**Checkpoint**: US5 + US6 展示闭环完成。

---

## Phase 9: User Story 7 - 不谎称、不破坏、不外发 (Priority: P1)

**Goal**: 故障/损坏/断网/改动面与右栏回归验收，确保不谎称无冲突、不覆盖损坏文件、不外发且平台改动最小。

**Independent Test**: 故障注入夹具断言「本次未完成冲突比对」且原流程继续；损坏 `.conflicts.json` 脚本拒绝覆盖/界面显示「读取失败」；静态扫描与无网络执行断言无外部网络/模型调用；`git diff --name-only` 核对改动面且既有右栏 AI 用例零回归。

- [x] T018 [US7] 补齐零 LLM/断网静态扫描、故障注入与改动面/回归验收，文件：`skills/case-staff/scripts/tests/test_conflicts.py`、`skills/personal-work-kb/scripts/tests/test_conflicts.py`、`skills/personal-work-kb/scripts/tests/test_package.py`、`docs/superpowers/specs/026-knowledge-conflict/quickstart.md`（补实测证据/缺口表）
  - 入参：两 skill 脚本与全部测试、`git diff --name-only`、既有右栏 AI 测试
  - 出参：脚本无网络/模型/外部命令 import 的静态断言；无网络条件下候选生成与硬冲突确定性复现；脚本失败/损坏 JSON/提交失败故障注入用例；改动面无 `packages/opencode/**`、无新 DB/路由、`session-panel.tsx` 未改；`bun run typecheck`、`bun run lint`、两 skill unittest 与 `packages/app` 回归结果及缺口表
  - 验证：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests -v`；`cd skills/personal-work-kb && timeout 300 python -m unittest discover -s scripts/tests -v`；`cd packages/app && timeout 300 bun test ...`（既有右栏 AI 测试）；仓库根 `bun run typecheck`、`bun run lint`；逐项记录实得输出与未跑项

**Checkpoint**: US7 门禁通过，按 quickstart 可复验。

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: T001 无前置，可立即开始
- **Foundational (Phase 2)**: T002 依赖 T001；T003 依赖 T002；阻塞专案 US1–US3 脚本任务
- **US2 (Phase 3)**: T004 依赖 T001/T002；T005 依赖 T003/T004
- **US1 (Phase 4)**: T006 依赖 T003/T005；T007 依赖 T004–T006
- **US3 (Phase 5)**: T008 依赖 T001/T002（KB 侧仅需 T001；可并行）
- **US4 (Phase 6)**: T009 依赖 T001（可与专案任务并行）；T010 依赖 T009；T011 依赖 T009/T010；T012 依赖 T011
- **US5 (Phase 7)**: T013 仅依赖契约（可与脚本任务并行）；T014 依赖 T013
- **US6 (Phase 8)**: T015 依赖 T013；T016 依赖 T015；T017 依赖 T013/T014/T015
- **US7 (Phase 9)**: T018 依赖全部实现任务

### User Story Dependencies

- **US2 (P1)**: 检测口径是 US1 产出提示的前置；可用固定夹具独立验证
- **US1 (P1)**: 依赖 US2 候选/判定与存储基础；五节点夹具独立验证
- **US3 (P1)**: 存储留痕/初始化贯穿；`test_conflict_definition_sync`、T003/T006/T008 独立验证
- **US4 (P2)**: 依赖共用口径副本，不依赖专案实现代码；KB 文件独立验证
- **US5 (P2)**: 依赖 `.conflicts.json` 契约，可与 US4 并行开发；组件测试独立验证
- **US6 (P2)**: 依赖 T013 文件解析与 T015 清单；组件测试独立验证
- **US7 (P1)**: 跨切面验收，依赖所有实现完成

### Within Each User Story

- 所有测试先行，先观察到「功能缺失」型红再写最小实现转绿
- 存储/解析 → 脚本/组件 → 集成测试 → 夹具断言
- 每个任务完成后运行其「验证」命令并记录输出

### Parallel Opportunities

- T001 完成后，T008（初始化）、T009（KB 存储）、T013（前端文件解析）文件不重叠，可并行开始
- 专案脚本链 T002→T003→T004→T005→T006→T007 串行（共享文件/依赖）
- KB 链 T009→T010→T011→T012 串行（共享文件/依赖）
- 前端链 T013→T014 与 T013→T015→T016→T017 中，T014 与 T015 可并行（不同文件）
- T018 必须在所有实现及组件测试完成后执行

---

## Parallel Example: Setup + 独立主题

```bash
# T001 完成后可同时启动（不同文件，无共享写入）：
Task: "T008 双 skill 初始化空 .conflicts.json"
Task: "T009 KB conflict_store.py 与 journal 原子提交"
Task: "T013 packages/app/src/project/conflict-file.ts 解析/计数/信号"
```

---

## Implementation Strategy

### MVP First (T001–T008)

1. 完成 Phase 1–2：共用口径副本 + 专案存储基础
2. 完成 US2 检测（T004–T005）与 US1 裁决/五节点（T006–T007）
3. 完成 US3 双 skill 初始化空文件（T008）
4. **STOP and VALIDATE**：按 quickstart §1–§2 验证专案侧；零平台 UI 改动
5. 记录测试/变异证据与缺口表

### Incremental Delivery

1. MVP（T001–T008）：专案侧 A 线比对+裁决+初始化（US1/US2/US3 + US7 数据层）
2. US4（T009–T012）：知识库 B 线 + 模板「不同说法」 + 查询
3. US5/US6（T013–T017）：右栏横带 + 中栏清单 + 去会话预填 + 重读
4. US7（T018）：零 LLM/断网/故障/改动面/回归验收与证据补齐

---

## Notes

- 所有任务行严格采用 `- [ ] Txxx [P?] [Story?] 描述 + 文件路径` 格式；Setup/Foundational/Polish 不加故事标签
- 不实现第三期内容（待核实独立闭环提醒、`lint_kb.py` 悬空检查、界面直办卡片、实时审讯比对）
- 不改 `packages/opencode/**`、不新增平台 DB 表/账号/后端路由、不改 `session-panel.tsx` 右栏 AI 交互
- 测试命令必须带 `timeout`，不使用根目录 `bun test`；不新增依赖（若跑 `bun install` 后核对 `bun.lock` 无污染）
- 真实模型语义判定质量不能用确定性桩冒充，按缺口表人工冒烟并如实记录

## 执行状态（2026-12-15）

- T001–T018 全部勾选 = 对应实现、自动化用例与快速验证已执行完毕；未跑/环境验不了的项一律按实情留在 quickstart §6.4/§6.5 缺口表，**不把未跑写成已覆盖**。
- 五节点 / 两 operation 自动化射程：文档步骤断言 + 固定夹具按 operation 调 `conflicts.py check`；节点脚本本身不调用 conflicts，真实 LLM/会话驱动属人工冒烟缺口。
- 本机 Windows 下部分建目录链接用例触发 `skipTest`（case `test_init_case.py` 4 处、KB `test_init_kb.py` 2 处 / `test_package.py` 1 处）；未修改用例，记入缺口表待 POSIX/有权限 CI 覆盖。
- code review 修复轮（Important 1–5、Minor 1–5；另可选 `_mentions` 性能优化暂缓）证据见 quickstart §6.5。
