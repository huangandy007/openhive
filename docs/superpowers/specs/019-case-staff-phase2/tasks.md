---
description: "Task list for 019-case-staff-phase2"
---

# Tasks: 专案内勤二期（看得到 · 点得进 · 收得了口 · 摘得下 · 能带走 · 能代办）

**Input**: [plan.md](./plan.md) ｜ [spec.md](./spec.md) ｜ [data-model.md](./data-model.md) ｜ [research.md](./research.md) ｜ [contracts/](./contracts/) ｜ [quickstart.md](./quickstart.md)

**Prerequisites**: plan.md、spec.md（必读）；data-model.md、contracts/、research.md（字段与判据的唯一出处）

**Tests**: 本特性 spec 的 `Testing Discipline (TDD)` 是**强制**要求（TD-001～TD-008）：每条任务都**先写会红的用例**再实现，并记录「用例名 + 期望值 + 实得值」。任务内不再单列「写测试」条目，避免把同一职责拆成两条。

**Organization**: 按用户故事分阶段；每条任务单一职责、可单独跑测试、写明入参 → 出参。

## Format: `[ID] [P?] [Story] Description with file path`

- **[P]**: 可并行（不同文件、无未完成依赖）
- **[Story]**: 所属用户故事（US1…US7）；Setup / Foundational / Polish 不带
- 每条任务行含：职责 ＋ 入参 → 出参 ＋ 触碰文件 ＋ 验收命令

## 粒度口径（对「2-5 分钟」的落地方式）

顶层共 **18 条**任务，每条是一个**单一职责、可独立验收**的单元（一条通常 10–30 分钟）。每条任务内部固定三小步，最小步即 2–5 分钟：

1. **红**：写/改对应用例，跑出失败，记下实得值（TD-002）；
2. **绿**：只改到该用例转绿；
3. **变异**：把实现拆掉一行，对应用例必须红，按 `#003-03` 三类记录（TD-004）。

---

## Phase 1: Setup

- [ ] T001 记录一期基线：在 `packages/app`、`packages/opencode`、`skills/case-staff` 各跑一次既有测试并记下用例数与结果（作为 TD-008 对照），输出写入本目录 `运行报告.md` 的「基线」节
  - 入参：无 ｜ 出参：三条命令的退出码与用例数（写入 `运行报告.md`）
  - 验收：`cd packages/app && timeout 300 bun run test:unit && timeout 300 bun run test:components`；`cd packages/opencode && timeout 300 bun test`；`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests` —— 全部退出码 0，数字落盘
  - 依赖：无

---

## Phase 2: Foundational（两条共用接缝）

**Purpose**: 被多个故事共用、先立可防「同一前提两处实现」（`#002-06`）。

- [ ] T002 [P] 实现相对引用唯一判据 `resolveOpen`（入参：当前文件、href、项目文件清单 → 出参：项目内路径 或 `undefined`），先红用例后实现
  - 文件：`packages/app/src/center/open-relative.ts`、`packages/app/src/center/open-relative.test.ts`
  - 判据（逐条用例）：正常相对路径通过；`../` 越界不通过；清单外路径不通过；目录（不在清单）不通过；`#锚点` 与绝对 URL 不通过；`\` 分隔符与 `%20` 编码经 `引用路径` 归一后能通过
  - 验收：`cd packages/app && timeout 300 bun test --conditions=solid ./src/center/open-relative.test.ts` 全绿；变异：删掉「清单 includes」一行 ⇒ 至少 2 条红
  - 依赖：无（可与其他并行）

- [ ] T003 [P] 把 `case-parse.ts` 私有 `读盘文件` 提取为 `file.ts` 导出的 `读项目内文件`（入参：root、属主 userId、projectId、项目相对路径 → 出参：`{绝对, 字节, 文件名}` 或 `{错误, code, status}`），`case-parse.ts` 改为转调，行为零变化
  - 文件：`packages/opencode/src/server/openhive/file.ts`、`packages/opencode/src/server/openhive/case-parse.ts`
  - 验收：`cd packages/opencode && timeout 300 bun test test/server/`（既有 case-parse 用例全绿，无新增回归）；新增一条直测：越界路径 → `bad_request`、不存在的文件 → `file_missing`
  - 变异：把 `realInside` 那一步拆掉 ⇒ 新增直测与既有链接越界用例红
  - 依赖：无

**Checkpoint**: T002/T003 合并后，US1/US2/US6/US7 都可以开始。

---

## Phase 3: User Story 1 - 打开案子就看到家底 (Priority: P1) 🎯 MVP

**Goal**: 案件项目打开即在中栏看到索引（只读），普通项目保持原提示。
**Independent Test**: 假 `load` + 假清单挂 `CaseOverview` 四态；再挂 `WorkspaceEntry` 验替换与请求清单。

- [ ] T004 [US1] 实现 `CaseOverview` 四态组件（入参：`{projectId, 索引存在, load?, onOpen?}` → 出参：四态 DOM，点索引链接经 `resolveOpen` 后回调 `onOpen`），含 `是案件项目(清单)` 纯函数
  - 文件：`packages/app/src/workspace/case-overview.tsx`、`packages/app/src/workspace/case-overview.test.tsx`
  - 用例（先红）：四态文案互斥；失败态含 `01-展示区/案件索引.md`；正文含 `数据基准 —` ⇒ 按「还没生成」；就绪态渲染出「案件索引」；`load` 只被调 1 次；点 `../材料/00-材料登记表.md` ⇒ `onOpen("材料/00-材料登记表.md")`，越界/清单外 ⇒ 不调；`是案件项目(undefined)===false`
  - 验收：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/workspace/case-overview.test.tsx` 全绿；`bun run typecheck`
  - 变异：去掉占位判定 ⇒ 占位用例红；去掉 `resolveOpen` ⇒ 链接两档红
  - 依赖：T002

- [ ] T005 [US1] 在 `WorkspaceEntry` 的 children 槽接首页（入参：新增可选 `首页可见?: () => boolean` 与既有 `loadFile`；出参：`/` 且案件项目时渲染 `CaseOverview`，否则 `props.children` 原样），并在清单为 `undefined` 时拨一次 `请求文件清单()`；`layout-new.tsx` 注入 `首页可见`
  - 文件：`packages/app/src/workspace/workspace-entry.tsx`、`packages/app/src/workspace/workspace-entry.test.tsx`、`packages/app/src/pages/layout-new.tsx`
  - 用例（先红）：首页可见 + 清单含 `案件信息.md` ⇒ 出现 `case-overview`；普通项目 ⇒ `props.children`（原内容仍在）；清单 `undefined` ⇒ 原样且清单请求计数 +1；`首页可见` 省略 ⇒ 与今日一致
  - 验收：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/workspace/workspace-entry.test.tsx` 全绿；`bun run typecheck`
  - 变异：把条件改成 `首页可见() || …` 或去掉清单请求 ⇒ 对应用例红
  - 依赖：T004

**Checkpoint**: 案件项目打开即见索引；US1 可独立演示。

---

## Phase 4: User Story 2 - 索引里的台账点得进 (Priority: P1)

**Goal**: 索引（与任意文件预览）里的相对链接在应用内打开；目录/越界/不存在不跳。
**Independent Test**: 组件用例点链接开 tab；digest 输出链接形态用例。

- [ ] T006 [P] [US2] 给渲染器与文件视图接入相对链接回调（入参：`onOpenRelative?: (路径: string) => void`；出参：相对链接被拦截并回调，未传回调时保持 `console.warn`），`ViewProps` 增可选字段，`CenterContent` 文件视图分支多传一行
  - 文件：`packages/app/src/center/view-registry.ts`、`packages/app/src/center/views/richtext-view.tsx`、`packages/app/src/center/views/richtext-view.test.tsx`、`packages/app/src/center/center-content.tsx`
  - 用例（先红）：传回调 ⇒ 点 `[x](../材料/00-材料登记表.md)` 调回调且 `defaultPrevented`；不传 ⇒ 仅 warn（既有断言不回归）；协议 URL 仍 `window.open`；锚点仍交浏览器
  - 验收：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/center/views/richtext-view.test.tsx ./src/center/center-content.test.tsx` 全绿；`bun run typecheck`
  - 变异：回调分支写成只 warn ⇒ 新用例红
  - 依赖：T002

- [ ] T007 [P] [US2] 让 `digest.py` 的索引入口输出相对链接（入参：`collected` → 出参：入口形如「[`路径`](../路径)」，工作区目录入口保持纯文本）
  - 文件：`skills/case-staff/scripts/digest.py`、`skills/case-staff/scripts/tests/test_digest.py`
  - 用例（先红）：入口单元格精确匹配 ``[`材料/00-材料登记表.md`](../材料/00-材料登记表.md)``；七个台账入口全是 `../` 形态；`00-工作区/` 无链接；「二、要你处理」协同台账链路化
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_digest -v` 全绿
  - 变异：把 `_entry_link` 改成原样返回 ⇒ 链接用例红
  - 依赖：T001

**Checkpoint**: 首页与预览里的台账入口都能点开；US2 独立可验。

---

## Phase 5: User Story 3 - 收口、归档、刷新不用记话术 (Priority: P1)

**Goal**: 案件项目左栏常驻三个按钮，点了开一张已绑定当前项目、预填话术的新会话（不自动发送）。
**Independent Test**: 组件用例验按钮与回调；真栈验预填与绑定。

- [ ] T008 [US3] 实现三句话术常量与左栏动作条（入参：新增可选 `caseAction?: (话术: string) => void` → 出参：案件项目渲染 3 个按钮并回调常量话术；普通项目/未注入 ⇒ 不渲染）
  - 文件：`packages/app/src/project/case-actions.ts`、`packages/app/src/project/case-actions.test.ts`、`packages/app/src/workspace/workspace-entry.tsx`、`packages/app/src/workspace/workspace-entry.test.tsx`
  - 用例（先红）：三句话术逐字（`收口` / `归档 材料/00-待归档/` / `刷新索引`）；案件项目出现 3 个 `data-action`，逐个点击回调一次且参数正确；普通项目无按钮；`caseAction` 省略无按钮；动作条在文件树滚动区外（`project-sidebar` 内且非滚动容器后代）
  - 验收：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts ./src/project/case-actions.test.ts ./src/workspace/workspace-entry.test.tsx` 全绿
  - 变异：判据 `是案件项目` 恒 true ⇒ 普通项目用例红
  - 依赖：T004（共用判据）

- [ ] T009 [US3] 在 `layout-new.tsx` 注入 `caseAction`：按 `currentProject().id` 从 `projectList()` 取 `directory`，`tabs.newDraft({server, directory}, 话术)`；取不到目录 ⇒ `showToast` 可读原因
  - 文件：`packages/app/src/pages/layout-new.tsx`（＋能挂 `layout-new` 的既有夹具则补用例；没有则记真栈人工，写入缺口表）
  - 用例（先红，若夹具存在）：点击按钮 ⇒ `newDraft` 被调 1 次且 `directory` 是当前项目目录、prompt 是话术；目录缺失 ⇒ toast 文案出现且不调 `newDraft`
  - 验收：`cd packages/app && bun run typecheck`；有夹具则加跑该用例文件
  - 变异：把 `directory` 从 `currentProject` 取换成 `undefined` ⇒ 「绑定」用例红（有夹具时）
  - 依赖：T008

**Checkpoint**: MVP 三件套（US1+US2+US3）完成，可首发演示。

---

## Phase 6: User Story 4 - 摘录台账 Z (Priority: P2)

**Goal**: 新项目带摘录台账；编号、受控值、核对状态与缺定位可校验；索引显示摘录条数。
**Independent Test**: Python 单测逐条覆盖 P2-1～P2-4；digest 索引行。

- [ ] T010 [US4] 落 Z 数据契约与落盘（入参：无 → 出参：新项目 42 目录/25 模板/51 文件 + `Z` 编号能力）
  - 文件：`skills/case-staff/scripts/lib/constants.py`、`scripts/lib/ids.py`、`scripts/init_case.py`、`assets/材料摘录台账.template.md`、`scripts/tests/test_init_case.py`、`scripts/tests/test_ids.py`（新增）
  - 用例（先红）：三清单长度 42/25/26 与并集 51；Z 台账由模板生成且逐字节一致；`next_id("Z","| Z999 |")== "Z1000"`、空文本 `Z001`；二次 init `created_*` 为空且 mtime 不变；旧项目（删掉 `摘录/`）再跑只补 Z、既有文件 sha256 不变
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_init_case scripts.tests.test_ids -v` 全绿；`timeout 300 python -m unittest discover -s scripts/tests` 无回归
  - 变异：删掉 `DIRECTORIES` 的 `摘录` ⇒ 计数与升级用例红
  - 依赖：T001

- [ ] T011 [P] [US4] 接校验：`LEDGER_SPECS`/`REQUIRED_FILES` 加 Z，新增 `check_excerpts`（入参：`ctx, data` → 出参：6 个错误码 + 1 个警告码）
  - 文件：`skills/case-staff/scripts/validate_case.py`、`scripts/tests/test_validate_rules.py`
  - 用例（先红，每码一条，喂**真行原文** `#013-07`）：`Z_M_REF_UNKNOWN` / `Z_TYPE_INVALID` / `Z_EVIDENCE_INVALID` / `Z_STATUS_INVALID` / `Z_FACT_MISSING` / `Z_LOCATOR_MISSING` 进 errors；草稿缺定位只进 warnings（退出码 0，`--strict` 退出码 1）；空台账 0 错 0 警；表头错 1 字 ⇒ `TABLE_INVALID`
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_validate_rules -v` 全绿
  - 变异：删掉 `Z_EVIDENCE_INVALID` 分支 ⇒ 该码用例红（#003-03 记录红法）
  - 依赖：T010

- [ ] T012 [P] [US4] 让索引统计 Z（入参：`collected` → 出参：索引「摘录」行 `N 条` + `index_sections.摘录`）
  - 文件：`skills/case-staff/scripts/digest.py`、`scripts/tests/test_digest.py`
  - 用例（先红）：Z 表 5 行 ⇒ 索引「摘录 | 5 条」；`--json` 的 `index_sections.摘录.总 == 5`；Z 台账缺失 ⇒ 退出码 2 且三份文件零改动
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_digest -v` 全绿
  - 变异：不把 Z 加进 `_load_sources` ⇒ 「5 条」用例红
  - 依赖：T010

**Checkpoint**: Z 台账从建项目到校验、到索引统计全部可独立验收。

---

## Phase 7: User Story 5 - 看板：能打印、能带走 (Priority: P2)

**Goal**: 每次刷新索引同时重生单文件 `看板.html`；三份派生文件全有或全无。
**Independent Test**: 新用例文件 `test_board.py` 覆盖内容/转义/尺寸/一致性/失败不写。

- [ ] T013 [US5] 实现看板渲染纯函数（入参：`date_text, stamp, collected` → 出参：完整 HTML 字符串；`BOARD_CSS` 内联、A4、无外链无脚本）
  - 文件：`skills/case-staff/scripts/digest.py`（`BOARD` 常量 + `_render_board`）、`skills/case-staff/scripts/tests/test_board.py`（新增）
  - 用例（先红）：五段标题齐全且顺序固定；页头含案名/生成时间/数据基准；案名与单元格含 `<script>`、`&`、`|` 时被转义、无 `href=`/`src=`/`<script`/`@import`；字节 < 300 KB；「摘录」数值与索引一致（同一 `stamp`）
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_board -v` 全绿
  - 变异：把 `html.escape` 拆掉 ⇒ 转义用例红
  - 依赖：T012（数据源含 Z）

- [ ] T014 [US5] 把三份派生文件接进 `run()`：三路径预检（父目录 + `realpath_within`）、三份内存渲染完再写、`--json` 增 `board`（入参：`args` → 出参：退出码 + payload + 三个文件）
  - 文件：`skills/case-staff/scripts/digest.py`、`skills/case-staff/scripts/tests/test_board.py`
  - 用例（先红）：一次运行三份 mtime 都变、页头 `stamp` 一致；任一源台账表头坏 ⇒ 退出码 2 且三份 sha256 与 mtime 不变；输出目录缺失 / 链接越界 ⇒ 对应 code 且零写入；`--json.board == "01-展示区/看板.html"`；`--open` 行为不变
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_board scripts.tests.test_digest -v` 全绿
  - 变异：只预检两份、把看板渲染挪到写之后 ⇒ 「失败不写」用例红
  - 依赖：T013

**Checkpoint**: US4+US5 完成，Python 侧整条链路可交付（P2-1～P2-5）。

---

## Phase 8: User Story 6 - 解析代办 (Priority: P3)

**Goal**: `enqueue_ingest` 把 `材料/` 下一份材料送入解析队列，结果四态明确，不置顶、按调用者留痕。
**Independent Test**: `openhive-case-mcp-phase2.test.ts` 的 T1–T8/T13。

- [ ] T015 [US6] 新增工具 `enqueue_ingest`（入参：`{材料, 强制?}` → 出参：`{结果: 已入队|已解析|排队中|不能解析, 说明?, 材料id?}`，外套七字段信封）
  - 文件：`packages/opencode/src/server/openhive/case-mcp-server.ts`（TOOLS + 分发表，**不**加 `写工具名`）、`case-mcp-tools.ts`（实现）、`packages/opencode/test/server/openhive-case-mcp-phase2.test.ts`（新增）
  - 用例（先红）：未入队 ⇒ 已入队且作业 `queued_by` 是调用者；已解析 ⇒ 已解析且作业数不变；`强制` ⇒ 作业 +1；排队中 ⇒ 排队中不重复；`.pdf` ⇒ 不能解析；`材料/` 外/越界 ⇒ `bad_input`；归档 ⇒ `forbidden` 且零改动；代办作业不早于已有排队作业（不置顶）；未知参数键 ⇒ `bad_input`
  - 验收：`cd packages/opencode && timeout 300 bun test test/server/openhive-case-mcp-phase2.test.ts` 全绿；`bun run typecheck`
  - 变异：不传 `by` 或传 `置顶:true` ⇒ 留痕/不置顶用例红；去掉冻结闸 ⇒ 归档用例红
  - 依赖：T003

---

## Phase 9: User Story 7 - 产物回链 (Priority: P3)

**Goal**: `register_artifact` 把文本产物里的 `[[fact:…]]` 登记成回链，幂等、跳过逐条、非文本给可读原因。
**Independent Test**: 同一测试文件 T9–T14。

- [ ] T016 [US7] 新增工具 `register_artifact`（入参：`{产物}` → 出参：`{登记, 删除, 跳过[{原文,原因}], 材料id?}`）
  - 文件：`packages/opencode/src/server/openhive/case-mcp-server.ts`、`case-mcp-tools.ts`、`packages/opencode/test/server/openhive-case-mcp-phase2.test.ts`
  - 用例（先红）：带 1 条有效引用 ⇒ `登记 1` 且 `case_citation` +1；同路径同内容再调 ⇒ 登记不增长、引用数不变；不存在的事实 ⇒ 进 `跳过` 且整体成功；非文本（含 NUL）⇒ `bad_input` 不碰库；归档 ⇒ `forbidden`；未知参数 ⇒ `bad_input`
  - 验收：`cd packages/opencode && timeout 300 bun test test/server/openhive-case-mcp-phase2.test.ts` 全绿；`bun run typecheck`
  - 变异：去掉「严格 UTF-8 + NUL」判定 ⇒ 非文本用例红；改为每次插入不清旧 ⇒ 幂等用例红
  - 依赖：T003

**Checkpoint**: 两个代办工具独立可验（P2-9/P2-10）。

---

## Phase 10: Polish & Cross-Cutting

- [ ] T017 更新技能文档并加守护用例：`SKILL.md` 写摘录流程（AI 摘/人核对、草稿与已核对口径）、代办约定（分析发现未解析先问、批量前列清单）、收口步骤「逐个专题产物核对是否已登记」；`references/内勤工作流.md` 同步收口步骤
  - 文件：`skills/case-staff/SKILL.md`、`skills/case-staff/references/内勤工作流.md`、`skills/case-staff/references/初始化.md`、`skills/case-staff/references/命名与编号.md`、`skills/case-staff/scripts/tests/test_package.py`（或既有文档守护用例）
  - 用例（先红）：断言 `SKILL.md` 含「原文定位」「已核对」「逐个」「登记」关键步骤文本（FR-035 的文档守护）；断言台账表头与 `Z_HEADER` 一致（模板与常量同源）
  - 验收：`cd skills/case-staff && timeout 120 python -m unittest scripts.tests.test_package -v`
  - 依赖：T010（表头）＋ T016（登记称谓）

- [ ] T018 全量收尾：跑 quickstart §1 的全部门禁与 §2–§7 的手工路径，填写缺口表；按 7 条逻辑组拆提交（Z／看板／链接／首页／动作／两个工具／文档），提交信息标注「保留的定制」与命中条目号
  - 文件：本目录 `运行报告.md`（新增运行记录与缺口表）；源码不改（发现红先修再提交）
  - 入参：以上 17 条全部完成 ｜ 出参：`运行报告.md` 含每命令实际输出摘要、变异记录、缺口表
  - 验收：quickstart §1 四条门禁全绿；§8 真栈验收**未授权则不执行**并如实写「未执行」
  - 依赖：T005、T006、T007、T009、T014、T015、T016、T017

---

## Dependencies & Execution Order

### Phase 依赖

- **Setup（T001）**：无依赖，先做（基线是后面所有「不回归」的对照）。
- **Foundational（T002、T003）**：可并行；T002 解锁 US1/US2 的链接判据，T003 解锁 US6/US7。
- **US1（T004→T005）/ US2（T006、T007）/ US3（T008→T009）**：彼此可并行（除 T005 与 T008 都改 `workspace-entry.tsx`，必须先后做）。
- **US4（T010→T011、T012）**：T011/T012 只依赖 T010，可并行。
- **US5（T013→T014）**：依赖 T012。
- **US6（T015）/ US7（T016）**：都只依赖 T003，可并行。
- **Polish（T017、T018）**：T018 必须最后。

```text
T001 ─┬─ T002 ─┬─ T004 ─ T005 ────────────────┐
      │        ├─ T006 ────────────────────────┤
      │        └─ T008 ─ T009 ─────────────────┤
      ├─ T003 ─┬─ T015 ────────────────────────┤
      │        └─ T016 ─ T017 ─────────────────┤
      ├─ T007 ─────────────────────────────────┤
      ├─ T010 ─┬─ T011 ────────────────────────┤
      │        └─ T012 ─ T013 ─ T014 ──────────┤
      └─────────────────────────────────────── T018
```

### 并行示例

```text
# Foundational 两条
T002 open-relative 纯函数（packages/app）
T003 读盘闸提取（packages/opencode）

# 三条 P1 故事并行（注意 T005 与 T008 同文件，顺序执行）
T004 CaseOverview → T005 WorkspaceEntry 首页槽
T006 渲染器相对链接回调
T008 动作条常量与按钮

# Python 两条腿
T010 Z 契约落盘 → T011 校验 / T012 索引统计（并行）
T013 看板渲染 → T014 三份原子写
```

### 同一文件冲突（禁止并行）

| 文件 | 涉及任务 | 顺序 |
|---|---|---|
| `packages/app/src/workspace/workspace-entry.tsx` | T005、T008 | T005 → T008 |
| `packages/opencode/src/server/openhive/case-mcp-server.ts`、`case-mcp-tools.ts` | T015、T016 | 任一先后（不同函数/表项，但同文件） |
| `skills/case-staff/scripts/digest.py` | T007、T012、T013、T014 | T007 → T012 → T013 → T014 |

---

## Implementation Strategy

### MVP 优先（US1 + US2 + US3，对应 spec SC-010 首发）

1. T001 基线 → T002/T003；
2. T004→T005（首页）→ T006（链接）→ T008→T009（动作）；
3. 在 T005/T006/T009 各自 checkpoints 停下验收；三条全绿即 MVP 可演示。
4. US4/US5（T010–T014）与 US6/US7（T015–T016）作为第二刀，不阻塞首发。

### 增量交付

每一阶段收尾都跑该阶段验收命令，红了先修再继续（TD-008）；每条任务单独提交，提交信息标注「这是要保留的定制」＋命中条目号（如 `#002-06`、`#013-12`、`#003-03`）。

### 全流程红线

- 根目录 `bun test` 禁止；包内测试一律 `timeout 300`。
- 只报实际跑过的命令与真实输出；本机验不了的进 T018 缺口表（TD-006）。
- 不改 `bun.lock` 无关行；真栈不重启（T018 §8 需授权）。
