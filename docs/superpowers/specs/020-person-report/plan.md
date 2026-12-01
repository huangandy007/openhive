# Implementation Plan: 人员研判报告（收网下发版）

**Branch**: `multi-tenant`（工作分支）｜ feature id `020-person-report` ｜ **Date**: 2026-12-01

**Spec**: [spec.md](./spec.md) ｜ **设计来源**: [2026-12-01-人员研判报告-design.md](../2026-12-01-人员研判报告-design.md)

**Input**: `基于 docs/superpowers/specs/020-person-report/spec.md 生成技术方案；要求最大化复用仓库已有能力（会话/技能执行、文件树与编辑、案件工作区、右栏快捷动作、Word 排版脚本等），禁止重复造轮子。`

## Summary

本功能不是新子系统，而是**在既有的「专案内勤」技能里再加一条工作流**：机械层（解析、校验、渲染、切分、幂等）落成一个标准库 Python 脚本，语义判断（罪名/审讯要点建议、缺口补齐）仍由会话里的 AI 完成；Word 导出**调用既有两个技能脚本**，不另写一套转换器。

| 交付线 | 覆盖 | 实现方式（复用为主） |
|---|---|---|
| A. 主数据与模板 | FR-005～FR-010、US1 场景 8 | 在既有 `skills/case-staff/assets/` 上**改 1 份、加 3 份**模板；台账扩列只改 `validate_case.P_HEADER` 这一处源头 |
| B. `check`（预检/缺口） | FR-003、FR-004 | 新脚本 `person_report.py check`，复用 `lib/tables.py`、`lib/blocks.py`、`lib/fsops.py`；输出沿用 `validate_case` 的 `{ok, errors, warnings, counts}` 形状 |
| C. `render`（对象页 + 主档） | FR-011～FR-017、FR-001 | 新脚本 `person_report.py render`，同一份渲染函数产出对象页正文，主档直接内嵌同一段文本（FR-017 同源）；Markdown 原子写复用 `lib/fsops.atomic_write` |
| D. Word 导出 | FR-022～FR-026、US3 场景 4～7 | **调用** `skills/md-to-word` 的 `md_to_word.py` 与 `skills/word-format-proofread` 的 `docx_formatter.py`；本仓库只加一个薄适配层（补表格字体 + A4 页面），不 fork、不改上游技能 |
| E. 右栏快捷动作（第二刀） | FR-002、US1 场景 7 | 在 `packages/app/src/project/case-actions.ts` 的动作表加第 4 项；`session-panel` 的 `快捷动作` prop 自动渲染，无新组件 |
| F. 发放版/分册/标脏（第二刀） | FR-016、FR-018～FR-021、FR-027～FR-032 | 同一脚本再加 `finalize` 子命令与指纹比对；不在 MVP 内实现 |
| G. 存量项目兼容 | FR-006 扩列的副作用 | `person_report.py migrate` 机械把台账 8 列→10 列（不改语义）；新目录用既有 `init_case.py` 幂等重跑补齐 |

**MVP 发布边界**严格按 spec：对象页 + 全案主档 + 人工确认 AI 建议 + 对象页/主档 Word，自动一并导出；分册独立文件、发放版冻结、标脏更新、快捷动作放第二刀。

## Technical Context

**Language/Version**: Python 3.12（技能机械层：`check` / `migrate` / `render --no-word` **只用标准库**；只有 Word 步骤 import `python-docx`，属既有依赖而非新增包）；TypeScript 5.8（仅第二刀的快捷动作，SolidJS 1.9.10）

**Primary Dependencies**:
- 复用：`skills/case-staff/scripts/lib/{tables,blocks,fingerprint,fsops,ids,constants}.py`；`validate_case.py` 的表头常量与 `{ok, errors, warnings, counts}` 输出形状
- Word 链路（运行时按项目 `skills/` 目录调用，非 Python 包依赖）：`md_to_word.py`（`markdown-it-py` + `python-docx`）、`docx_formatter.py`
- 第二刀前端：`packages/app` 既有 `案件动作列表` + `SessionPanel.快捷动作` prop

**Storage**: 案件项目内 Markdown / `.docx` 文件；无数据库、无 DB schema 迁移（唯一的数据形态变更是台账表头 8→10 列，属文件级机械迁移，见交付线 G / research R15）；所有写入经 `fsops.atomic_write` 与项目根 `realpath` 校验

**Testing**:
- Python：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`（`scripts.tests` 是包，必须在该目录下跑）
- 前端（第二刀）：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/project/case-actions.test.ts src/ai-session/session-panel.test.tsx`
- 门禁：受影响 package 的 typecheck + 测试 + oxlint；Python 无 lint 门禁，按既有 `unittest` 全量

**Target Platform**: Windows 10 开发机 + 真栈（内核 4711 / 前端 3010，状态根 `D:\openhive-stack-state`）；导出机安装公文所需字体（方正小标宋、黑体、楷体_GB2312、仿宋_GB2312、Times New Roman）

**Project Type**: Web 应用（Bun monorepo）＋ 随仓库分发的 Python 技能脚本；功能本身是「skill 承载能力」，界面只加一个预填按钮

**Performance Goals**: `check` < 5 秒（零写入、只解析）；单个对象页（含 `.docx`）< 5 秒；全案按 20 个对象估（每对象 2 次 Word 子进程）< 3 分钟；生成物 Markdown 单文件 < 500 KB。Word 是子进程逐文件转换，份数线性增长，不按「常数时间」承诺

**Constraints**:
- **不新增 Python 包**：`check` / `migrate` / `render --no-word` 只用标准库；Word 步骤需 `python-docx`（`md_to_word.py` 已依赖）与两个辅助脚本，缺失/未装 ⇒ 明确报错，不静默降级
- 同一输入 + 固定 `--date` 重跑，Markdown 必须字节一致（`.docx` 因文档元数据不承诺字节一致，见 research R8）
- 不新建第二套模板/第二套表头/第二套 Word 排版规则（`#002-06`）
- 不改上游 `packages/opencode` 核心；第二刀前端改动只在既有动作表与测试

**Scale/Scope**: 一个案件 1～100 名对象、1～20 个抓捕单位；新增 Python 脚本 1 个 + 库模块 2 个 + 模板 3 份 + 测试 1 个文件；第二刀前端 2 个源文件 + 2 个测试文件

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条目 | 检查 | 结论 |
|---|---|---|
| §1 最小化上游冲突（NON-NEGOTIABLE） | MVP 零改动 `packages/opencode`；仅在自有技能目录 `skills/case-staff/` 内加脚本/模板。第二刀前端改 `case-actions.ts`（本 fork 新增文件，非上游高频文件） | PASS |
| §2 品牌化走配置 | 不涉及品牌名/环境值；Word 辅助脚本路径走「项目 `skills/` 相对路径 + 环境变量覆盖」，不硬编码盘符 | PASS |
| §3 物理隔离 | 脚本只读写 `--root` 指定项目目录；写入前经 `fsops.realpath_within`，越界拒绝 | PASS |
| §4 权限下沉执行层 | 不引入新权限；技能只在已启用该技能的项目内可调用，文件读写仍受既有沙箱/成员权限约束 | PASS |
| §5 侵入是「加」不是「改」 | 模板新增为主；台账表头是既有单源，扩列必须改它（唯一必要修改），并同步测试与校验 | PASS（必要修改） |
| §6 质量门禁 | 每个任务跑 `unittest`；第二刀跑受影响前端测试 + typecheck + oxlint；先红后绿 | PASS |
| §7 治理 | 本文件含 Compliance 自查；只覆盖 spec 已定范围 | PASS |

**Constitution Compliance（自查）**：无 MUST 级违反。核心包 `packages/opencode` 零改动；技能内唯一必须改的既有常量是 `validate_case.P_HEADER` 扩列（连带 `P_ROLE/P_STATUS` 改为按名取列）——这是数据模型变更的必要落点，不是重构；其余改动均为新增文件或在既有白名单/清单里加条目，不做无关重命名。

## Phase 0 研究结论

完整证据见 [research.md](./research.md)。四条会改变实现路线的结论：

1. **台账表头是单源，但列索引是位置硬编码**：`validate_case.py:80` 定义 `P_HEADER`，`sync_docs.py:63` / `digest.py:68` 都从它导入；但 `validate_case.py:167-168` 用 `P_HEADER[3]` / `P_HEADER[5]` 取「角色/层级」「状态」。插入「别名」后位置会漂，必须改为按列名取（`P_HEADER.index("角色/层级")`），否则校验器会把「身份」当角色。
2. **Word 链路两个脚本都不处理页面尺寸，表格字体写死微软雅黑 11pt**：`md_to_word.py:708/716` 硬编码表格 `微软雅黑`、`11pt`；`docx_formatter.py` 只改标题/正文/页边距（`3.7/3.5/2.8/2.6cm`、`28pt`），不碰表格，也未设 A4。结论：不 fork 技能，加一个薄适配层——先调 `md_to_word`，再对 `.docx` 的表格做后处理（仿宋_GB2312 四号、表头加粗居中、西文 Times New Roman），设 A4，最后调 `docx_formatter format`（**必须显式 `-o`**，否则输出 `_格式调整.docx`）。
3. **设计稿的 `07-抓捕筹备/变更日志.md` 与既有布局冲突**：`init_case.py:80` 已在项目根创建 `变更日志.md`，且多份模板说明都要求「变更追加到 `变更日志.md`」。发放版的变更记录**复用根文件**，不在 07 下再造一个同名文件（`#002-06`）。
4. **台账表头是全局单源，扩列会波及所有存量案件**：`P_HEADER` 被 `validate_case` / `sync_docs` / `digest` 共用，扩列后 8 列旧台账在 `load_ledger` 直接 `TABLE_INVALID`。结论：同一提交提供 `person_report.py migrate`（机械 8→10 列），不搞双表头兼容（research R15）。

## Phase 1 设计产物

- [data-model.md](./data-model.md)：台账行、人员档案、对象页、主档四个数据形态；固定表头、章节顺序、AI 建议块格式、缺口映射；每条约束对应 FR。
- [contracts/person-report-cli.md](./contracts/person-report-cli.md)：`check` / `render` / `migrate`（MVP）与 `finalize`（第二刀）的参数、JSON 输出、退出码、错误码。
- [contracts/person-report-format.md](./contracts/person-report-format.md)：档案/对象页/主档的文件契约与 Word 排版契约。
- [quickstart.md](./quickstart.md)：脚本单测、夹具、真栈验收与 Word 版式核对步骤。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/020-person-report/
├── spec.md
├── plan.md                 # 本文件
├── research.md             # Phase 0
├── data-model.md           # Phase 1
├── quickstart.md           # Phase 1
├── contracts/
│   ├── person-report-cli.md
│   └── person-report-format.md
└── checklists/
    └── requirements.md
```

### Source Code (repository root)

```text
skills/case-staff/
├── SKILL.md                              # 加「人员研判报告」工作流入口（改）
├── assets/
│   ├── 人员台账.template.md               # 加「别名」「对象页」列，单位→单位/组织（改）
│   ├── 人员档案.template.md               # 新增
│   ├── 对象资料.template.md               # 新增
│   └── 人员研判报告-主档.template.md       # 新增
├── references/
│   ├── 人员研判报告.md                    # 新增：工作流、缺口→找谁、无脚本步骤
│   └── 内勤工作流.md                      # 加「档案与台账双写」「报告过期提示」两节（改）
└── scripts/
    ├── person_report.py                  # 新增：check / render / migrate（MVP），finalize（第二刀）
    ├── lib/
    │   ├── person_report_model.py        # 新增：档案/对象页/主档的解析与渲染（纯函数）
    │   ├── word_export.py                # 新增：薄适配层（调用两个技能脚本 + 表格/A4 后处理）
    │   └── constants.py                  # 加缺口映射与报告文件常量（改）
    ├── init_case.py                      # 加新目录与 .gitkeep 登记（改；3 份新模板是按需模板，不进 TEMPLATE_FILES）
    ├── validate_case.py                  # P_HEADER 扩列、按名取列、目录/命名白名单（改）
    └── tests/
        ├── test_person_report.py         # 新增：红→绿用例
        ├── test_templates.py             # 32→35、25+7→25+10，三处断言连同用例名（改）
        └── test_validate_rules.py 等     # 若夹具断言受表头影响（按需改）

packages/app/src/
├── project/case-actions.ts               # 第二刀：加第 4 个动作 + 联合类型 + 注释（改）
├── project/case-actions.test.ts          # 第二刀（改）
├── ai-session/session-panel.test.tsx     # 第二刀：3→4 断言（改）
└── ai-session/session-panel.tsx          # 不改（列表驱动）
```

**Structure Decision**: 能力放在**技能资产**里而非内核包：与 017～019 的「专案内勤」同一交付形态，AI 在会话里调用同一脚本；仓库 `skills/case-staff/` 是源，发布时覆盖到 `D:\assets\global\skills\asset_ab18e19f-...`（项目内是符号链接，SKILL.md 按签名重扫，无需重启内核）。

**新增 3 份模板的定位**（设计稿 §12 要求）：只进 `assets/` 作**按需模板**，不进 `TEMPLATE_FILES`、init 不写盘。`人员档案.template.md` 供 AI 按需复制成 `02-人员档案/P001-姓名.md`；`对象资料.template.md` 与 `人员研判报告-主档.template.md` 是**人工兜底/结构参照**（脚本不可用时照着写），**不作为生成的第二出处**——对象页与主档的结构唯一来源是 `data-model.md` + 渲染器，避免两套结构漂移（`#002-06`）。

## 实施顺序（TDD，细节留给 tasks.md）

1. **数据契约前置**：先把 `data-model.md` 里的表头/章节写进测试夹具，写红用例（缺单位阻断、缺身份证缺口、对象页四大块、幂等、主档同源）。
2. **模板与台账扩列**：改 `人员台账.template.md`、加 3 份按需模板；同步 `validate_case.P_HEADER`、按名取列、目录/命名白名单、`init_case` 目录与 `.gitkeep` 登记；更新受影响测试到绿。
3. **存量迁移 `migrate`**：8 列→10 列机械升级（幂等、原子写），与第 2 步同一提交落地——`P_HEADER` 一改，存量 8 列台账立即 `TABLE_INVALID`，迁移不能拖到后面。
4. **check**：解析台账/档案/抓捕清单/O 台账，产出阻断项与缺口；零写入；退出码契约。
5. **render**：对象页（四大块）→ 主档（六段、按抓捕单位分节、内嵌同一段对象页文本）；`--person` 单对象；`--date` 固定时间；原子写。
6. **Word 适配层**：调用 `md_to_word` → 表格后处理 + A4 → `docx_formatter format`（**显式 `-o`**，缺省会输出 `_格式调整.docx`）→ `os.replace` 落同名文件；`--report` 抓字体回退；中间产物用临时名，失败不留半成品。
7. **skill 接线**：`SKILL.md` 加入口、`references/人员研判报告.md` 写工作流与无脚本步骤、`内勤工作流.md` 补双写与过期提示口径（过期提示本身第二刀，但口径先写）。
8. **第二刀**：`finalize`、指纹/标脏、分册、快捷动作按钮。

## 复用与「不新建」清单

| 需求 | 复用什么 | 不做什么 |
|---|---|---|
| Markdown 表格解析 | `lib/tables.py`（逐列相等匹配、跳过围栏） | 不写第二套正则解析器 |
| AUTO 托管块 | `lib/blocks.py`（BEGIN/END 唯一性、成对校验） | 不手工切片字符串 |
| 原子写 | `lib/fsops.atomic_write` + `realpath_within` | 不直接 `open(...,"w")` |
| 表格内容指纹 | `lib/fingerprint.source_digest` | 不另算哈希（第二刀直接用） |
| 台账表头 | `validate_case.P_HEADER` 单源 | 不在脚本里再抄一份列名 |
| 校验输出形状 | `validate_case` 的 `{ok, errors, warnings, counts}` | 不新造一套报告格式 |
| 目录/命名白名单 | `init_case.DIRECTORIES` + `validate_case.FILE_NAME_RULES` | 不新增独立校验器 |
| MD→Word | 项目 `skills/md-to-word/scripts/md_to_word.py` | 不重写 Markdown 解析/图片嵌入 |
| 公文排版 | 项目 `skills/word-format-proofread/scripts/docx_formatter.py` | 不重写标题/行距/页边距/字体回退 |
| 右栏快捷动作（第二刀） | `案件动作列表` + `SessionPanel.快捷动作` | 不新建动作条/不改组件 |
| AI 建议确认 | 会话里直接编辑档案（现有文件编辑能力） | 不做新确认面板 |

## Risks & 未决

| 项 | 影响 | 处理 |
|---|---|---|
| Word 辅助技能未在项目启用 | 导出步骤找不到脚本 | `render` 报 `WORD_HELPER_MISSING`（退出码 2，`.md` 保留、`.docx` 不产出）；排障/缺字体时用 `--no-word` 只出 Markdown；quickstart §2 写清启用步骤 |
| 档案被人工改写导致结构漂移 | 渲染解析失败 | 档案契约固定标题+表头；`check` 把结构错误列为阻断并指出文件/行 |
| 台账「单位/组织」语义歧义 | 主档分节口径 | **分节只认《抓捕对象清单》的「抓捕单位」**；台账该列不参与分节 |
| `.docx` 字节幂等 | SC-008 | SC-008 口径限定 Markdown；docx 只承诺内容/版式一致（research R8） |
| 字体回退 | SC-007 不合规 | 导出后读 `docx_formatter --report` 的 `resolved_fonts`，有回退即报不合规 |
| 存量案件台账是 8 列 | `P_HEADER` 扩列后存量项目 `TABLE_INVALID`，波及所有案件校验（不止本功能） | 同一提交提供 `person_report.py migrate`；`SKILL.md` 在 `TABLE_INVALID` 时先提示迁移，再谈生成 |
| 真栈冷启动/预览鉴权 | 验收阻塞 | 按 quickstart 用 `E2E_BROWSER`、`REAL_STACK_*_PORT`，不杀残留进程 |

## Complexity Tracking

无。本期没有违反宪法的复杂度引入；新增模块均为单职责纯函数/薄适配层。
