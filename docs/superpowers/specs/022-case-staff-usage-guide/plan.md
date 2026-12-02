# Implementation Plan: 专案内勤使用说明（初始化生成 + 对话式教练）

**Branch**: `022-case-staff-usage-guide`（实际工作分支仍为 `multi-tenant`） | **Date**: 2026-12-02 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/docs/superpowers/specs/022-case-staff-usage-guide/spec.md`
**Design**: [2026-12-02-case-staff-usage-guide-design.md](../2026-12-02-case-staff-usage-guide-design.md)

## Summary

在**不新增任何脚本、参考文件、运行时依赖、前端或数据库改动**的前提下，把一份静态《使用说明》接入专案内勤既有链路：

1. 新增 `skills/case-staff/assets/使用说明.template.md`，作为唯一内容源；
2. 在既有 `init_case.TEMPLATE_FILES` 清单加一条，复用 `build_plan` / `apply_plan` 完成生成、幂等与老工作区补建；
3. 在既有 `validate_case.EXCLUDED_BASENAMES` 加一个 basename，复用引用扫描豁免；文件名规则已由 `TEMPLATE_BY_TARGET` 自动豁免；
4. 在既有 `SKILL.md` 加入口五与触发词，复用现有入口/规则文件模式，不新增 reference；
5. 把 25/35/53 的现行口径同步为 26/36/54，并更新既有 unittest 的精确集合与精确字符串。

本功能是「**加一份模板 + 在既有清单/豁免/入口/测试里各加一条**」，不是新建子系统。

## Technical Context

**Language/Version**: Python 3（标准库）；Markdown（模板与文档）。不涉及 TypeScript。

**Primary Dependencies**: 无新增。仅使用既有 `unittest`、`scripts/lib/constants.py`、`scripts/lib/tables.py`。

**Storage**: 案件项目目录内的 Markdown 文件；无数据库、无迁移。

**Testing**: `cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`；既有精确集合/精确字符串断言风格。

**Target Platform**: 仓库检出环境（Windows / Linux 均可）；模板按字节复制，保留检出时的 CRLF/LF。

**Project Type**: skill 包 + Python CLI 脚本维护；不是 web service、不是前端功能。

**Performance Goals**: 无吞吐/延迟目标；仅文档长度约束——首屏 ≤ 350、全文 ≤ 4000 个非空白字符。

**Constraints**:
- 模板静态，不替换案名/案号；落盘与模板逐字节一致；
- 初始化保持幂等：已有文件不覆盖，第二次运行新增为 0；
- 只动 `skills/case-staff/**` 与 feature 文档，不碰上游高频文件；
- 不新增运行时依赖、前端源码、数据库迁移、界面改动；
- 计数必须精确：44 目录 / 26 初始化模板 / 36 assets / 28 `.gitkeep` / 54 落盘文件。

**Scale/Scope**: 每个案件工作区一份 ≤4000 非空白字符的说明；8 个分组、47 条场景；无多用户/并发写入语义。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条款 | 结论 | 依据 |
|---|---|---|
| I. 最小化上游合并冲突（NON-NEGOTIABLE） | PASS | 改动全部落在 `skills/case-staff/**`（fork 自有资产）与 `docs/**`；不触 `packages/**`、不改 `sql.ts` 等上游高频文件。 |
| II. 品牌化走配置 | PASS | 无品牌名/环境值写入源码；本功能不涉及品牌。 |
| III. 物理隔离优先 | PASS | 说明只写入当前案件项目根，沿用初始化既有的项目根边界与符号链接检查。 |
| IV. 权限下沉到执行层 | PASS | 教练入口只读，不新增权限面；不涉及工具清单/GRANT/RLS。 |
| V. 侵入是「加」不是「改」 | PASS | 新增一份模板、一个清单项、一个豁免项、一个 SKILL 入口；对既有文件的修改是清单/计数/文档同步，不是重写模块。 |
| 前端设计系统（SolidJS 换皮） | PASS（N/A） | 无前端源码或界面改动。 |
| 质量门禁：lint / typecheck | PASS（N/A） | 无 TS 改动，不触发 oxlint/typecheck；仍按仓库规则不在根目录跑 `bun test`。 |
| 质量门禁：受影响 package 测试 | PASS | 受影响范围是 Python 技能包，跑 `skills/case-staff` 的 unittest；报告实际 `Ran N tests`。 |
| 治理：plan 含合规自查 | PASS | 本节即自查；无 CRITICAL 违反。 |

**Post-design re-check**: Phase 1 产物（research/data-model/contracts/quickstart）未引入新依赖、新服务或跨模块接口，结论不变。

## Reuse Map（防止重复造轮子）

| 需要的能力 | 既有实现（唯一出处） | 本功能如何复用 | 是否新建 |
|---|---|---|---|
| 初始化文件清单 | `init_case.TEMPLATE_FILES`（`scripts/init_case.py:89`） | 加一条 `("使用说明.md", "使用说明.template.md")` | 否 |
| 创建/保留清单计算 | `init_case.build_plan`（`:358`） | 遍历 `TEMPLATE_BY_TARGET + GITKEEP_FILES`，新条目自动进入 `created_files` / `kept_files` | 否 |
| 落盘与占位替换 | `init_case.apply_plan`（`:408`） | 新模板不在 `IDENTITY_TEMPLATE_FILES`，走既有 `_read_bytes` → `_write_bytes` 逐字节复制 | 否 |
| 老工作区模式 | `init_case.precheck`（`:302`）`workspace` 分支 | 已有 `案件信息.md` + `AGENTS.md` 时只补缺失项 | 否 |
| 模板缺失预检 | `init_case._check_templates`（`:386`） | 新模板缺失时沿用既有 `模板缺失` 退出码与零写入 | 否 |
| 人类可读回执 | `init_case.emit`（`:490`） | 仅当本次创建了 `使用说明.md` 时追加一句引导 | 否（加一行） |
| 引用扫描豁免 | `validate_case.EXCLUDED_BASENAMES`（`:166`） | 加 `"使用说明.md"`；`check_references`（`:507`）自动跳过 | 否 |
| 文件名规则豁免 | `validate_case.file_name_issues`（`:1314`） | 加入 `TEMPLATE_BY_TARGET` 后自动 `return []` | 否 |
| SKILL 入口与路由 | `SKILL.md` 的「何时使用」+ 入口一~四 | 按同一格式加入口五；不新增 reference | 否 |
| 初始化文档口径 | `references/初始化.md` | 在既有文件清单/计数/无脚本步骤/自检里同步 26/36/54 | 否 |
| 模板结构扫描 | `test_templates.py` 的 H1/BOM/法条/表格列数扫描 | 新模板加入 `INIT_TEMPLATES` 后自动被扫 | 否 |
| 平台状态字面量扫描 | `test_constants.py`（`:106-120`） | 新模板自动纳入禁用词扫描 | 否 |
| 模板内路径校验 | `test_package.AssetPathTest` | 新模板里的 `侦查/…` 路径自动纳入校验 | 否 |
| 测试夹具与快照 | `test_init_case.py` 的 `snapshot` / `init_ok` / `InitCaseTestBase` | 直接复用；新用例照 `test_old_project_backfills_only_z` 模式写 | 否 |
| 校验夹具 | `test_validate_core.py` 的 `ValidateTestBase` / `run_clean` | 直接复用 | 否 |

**明确不新建**：不新增安装器/迁移脚本、不新增校验器、不新增 reference 文件、不新增 CLI 参数、不新增前端组件、不新增依赖、不新增测试框架、不把 47 条场景拆成独立数据文件（模板即唯一内容源）。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/022-case-staff-usage-guide/
├── spec.md              # 已澄清的规格
├── plan.md              # 本文件
├── research.md          # Phase 0：复用决策与证据
├── data-model.md        # Phase 1：文档/场景/初始化清单/测试契约
├── quickstart.md        # Phase 1：单测与真栈验证步骤
├── contracts/
│   └── usage-guide-contract.md
└── tasks.md             # /speckit-tasks 生成，本命令不创建
```

### Source Code (repository root)

```text
skills/case-staff/
├── SKILL.md                                  # 改：触发词 + 入口五 + 入口一回执
├── assets/
│   ├── 使用说明.template.md                  # 新增（唯一内容源）
│   └── …既有 35 份模板…
├── references/
│   └── 初始化.md                             # 改：清单 + 26/36/54 + 无脚本步骤 + 自检
└── scripts/
    ├── init_case.py                          # 改：TEMPLATE_FILES + docstring + emit
    ├── validate_case.py                      # 改：EXCLUDED_BASENAMES
    └── tests/
        ├── test_init_case.py                 # 改：精确集合/计数 + 补建/回执用例
        ├── test_templates.py                 # 改：INIT_TEMPLATES + 文档契约用例
        ├── test_package.py                   # 改：SKILL 小节集合/文本 + 计数断言
        ├── test_validate_core.py             # 改：引用豁免用例
        └── test_constants.py                 # 不改（自动覆盖新模板）
```

**Structure Decision**: 只改专案内勤技能包内的既有文件与一份新增模板；feature 文档放在 `docs/superpowers/specs/022-*`。不新增顶层目录，不动 `packages/**`。

## Implementation Phases

### Phase 0 — Research（已完成，见 research.md）

结论：生成、幂等、补建、校验豁免、SKILL 入口、测试夹具均有现成实现，本功能只需要「加一条」并在既有测试里钉住。无 NEEDS CLARIFICATION。

### Phase 1 — Design（已完成，见 data-model.md / contracts / quickstart）

产出文档契约、初始化契约、校验契约、教练契约与测试映射，作为 Phase 2 写红用例的依据。

### Phase 2 — RED：先写会失败的用例

> 顺序按「先改测试期望 → 跑出红 → 再改实现」。每步记录实际红输出，不只写「已失败」。

| 步骤 | 改动 | 预期红 |
|---|---|---|
| R1 | `test_templates.py`：`INIT_TEMPLATES` 加 `使用说明.template.md`；`test_templates_partition_into_26_init_and_10_on_demand`（25→26）；`test_assets_contains_exactly_the_36_templates`（35→36）；docstring/注释同步 | 集合差一份、计数 25≠26，`Ran … FAILED` |
| R2 | `test_templates.py` 新增 `UsageGuideTest`（T-004）：首屏顺序、编号速查 12 前缀、8 组标题、7 张场景表行数 7/5/10/7/5/7/6=47、每组主题关键词、硬边界 7 条（覆盖 FR-008 六类语义）、文件速查 10 项、长度上限、无第二刀入口 | 模板文件不存在 → 读取失败；补占位模板后逐项红 |
| R3 | `test_init_case.py`：`EXPECTED_TEMPLATE_FILES` 加 `使用说明.md`；`test_exact_template_file_set_is_created` 25→26；`test_created_files_total_is_53_and_sorted` 53→54（方法名同步）；`test_root_snapshot_keys_are_exactly_44_dirs_and_53_files` 97→98；`test_all_templates_are_copied_or_substituted_byte_for_byte` 25→26；dry-run `kept_files` 52→53 | `created_files` 少 `使用说明.md`；计数与集合不等 |
| R4 | `test_init_case.py` 新增：老工作区删说明后重跑只补该文件（T-007）；新工作区人类回执含引导句、第二次运行与 dry-run 不含（T-005 的回执部分） | 重跑不补说明；回执缺句 |
| R5 | `test_validate_core.py` 新增：写含 `P999`/`E999`/`M999`/`L999`/`T999`/`A999`/`V999` 的 `使用说明.md` → `run_clean()`（T-006） | 当前未豁免 → 报 `REF_MISSING` |
| R6 | `test_package.py`：`EXPECTED_SKILL_SECTIONS` 加 `入口五：使用说明（只读）`；`test_init_reference_counts_and_excerpt_rows` 的 25/35/53 改 26/36/54 并加 `使用说明.md` 行断言；新增 SKILL 教练契约用例（5 触发词、只读不写、两类缺失提示、入口一回执） | 小节集合不等；精确字符串找不到 |

记录方式：每步跑 `cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`，把实际 `FAILED (failures=N)`、失败用例名与关键断言值贴进实现记录。

### Phase 3 — GREEN：最小实现

| 步骤 | 文件 | 具体改动 | 验证 |
|---|---|---|---|
| G1 | `skills/case-staff/assets/使用说明.template.md` | 新增静态模板：一个 H1；首屏四要素按序；`## 编号速查` 12 前缀；8 个**分组** `##`（首屏与速查小节不计入）；前 7 组各一张 `场景 / 你可以这样说 / AI 会先做什么` 表，行数 7/5/10/7/5/7/6；第 8 组写 7 条硬边界 + 10 项文件速查；全文 ≤4000、首屏 ≤350 个非空白字符 | R2 转绿；`test_templates` 结构扫描通过 |
| G2 | `scripts/init_case.py` | `TEMPLATE_FILES` 加 `("使用说明.md", "使用说明.template.md")`；模块 docstring 与 `TEMPLATE_FILES` 上方注释的 25→26、35→36、53→54；`emit` 在 `ok`、非 `dry_run`、`created_files` 含 `使用说明.md` 时追加回执句 | R1/R3/R4 转绿 |
| G3 | `scripts/validate_case.py` | `EXCLUDED_BASENAMES` 加 `"使用说明.md"`；不新增函数 | R5 转绿 |
| G4 | `references/初始化.md` | 文件清单加一行 `使用说明.md`；`25 个模板文件`→`26`；`35 份模板`→`36`、`写盘 25 份`→`26`；无脚本步骤第 5 步「25 项」→「26 项」并明确包含 `使用说明.md`；自检 `25 个模板文件`→`26`、`53 个（25 份模板…）`→`54 个（26 份模板…）` | R6 计数断言转绿 |
| G5 | `SKILL.md` | `description` 与「何时使用」加 5 个触发词；新增 `## 入口五：使用说明（只读）`（先判工作区 → 再读说明/阶段看板 → 只回三样 → 只读不写）；入口一第 4 步补回执句（仅创建时） | R6 SKILL 契约转绿 |
| G6 | 测试文件 | 仅在确实需要时同步注释/docstring/方法名；不放松任何断言 | 全套绿 |

**实现顺序说明**：G1 先于 G2 是因为 `apply_plan` 会读模板；测试期望（Phase 2）先于两者，保证每条都有红→绿。G3 与 G2 互不依赖，可按 R5/G3、R3/G2 分别闭环。

### Phase 4 — 变异验证

| 变异 | 必须变红 |
|---|---|
| 从 `TEMPLATE_FILES` 删掉 `使用说明.md` | 初始化集合/计数、老工作区补建、模板字节复制 |
| 删除 `assets/使用说明.template.md` | 模板集合、初始化 `模板缺失`、文档契约 |
| 从 `EXCLUDED_BASENAMES` 删掉 `使用说明.md` | T-006 引用豁免 |
| 把 26/54/36 改回 25/53/35 | 精确集合/精确字符串/计数用例 |
| 从 `SKILL.md` 删掉 `入口五：使用说明（只读）` | `EXPECTED_SKILL_SECTIONS` |
| 从 `SKILL.md` 删掉「只读不写」或两类缺失提示 | SKILL 教练契约用例 |
| 删掉模板中一个分组或一行场景 | `UsageGuideTest`（组数/行数） |
| 删掉 `emit` 的引导句 | 回执用例（仅新工作区红） |
| 把首屏或全文写超长 | 长度用例 |

记录：拆哪一行 → 红哪几条 → 红成什么（按 `LEARNINGS #003-03` 三类据实记）。

### Phase 5 — 门禁

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests
```

- 记录实际 `Ran N tests`、耗时、失败数；
- `grep -rn "25 个模板\|25 份模板\|25 份初始化\|35 份模板\|53 个\|合计 53\|写入 \*\*25\|25 项" skills/case-staff --include=*.py --include=*.md` 必须只剩历史/无关命中（目标：0）；
- `git diff --stat` 只应出现本计划「Detailed Change List」中的路径；
- 无 TS 改动 ⇒ 不跑 `bun run lint` / `bun run typecheck`，在报告中明说「不适用」，不写成已通过；
- 不在仓库根跑 `bun test`。

### Phase 6 — T-010 真栈手工验收（能跑则跑，跑不了记缺口）

1. 新建案件工作区 → 根目录出现 `使用说明.md`，首屏不滚动可读完；
2. 8 个分组各抽 1 条话术发给真模型 → 回执与「AI 会先做什么」一致；
3. 整篇拖入右栏 → 只插入 `@使用说明.md` 引用；
4. 老工作区删说明后重跑 → 只补该文件；
5. 教练入口说「我现在该做什么」→ 当前阶段 + 1–3 个下一步，且无文件变更（用文件快照对比）。

跑不了的项（真模型行为、应用内预览排版）写入缺口表；**不得写成“单测已覆盖”**。

### Phase 7 — T-009 范围门禁（手工 diff 审计）

T-009 无法写成一条「实现前会红」的单元测试而不变成同义反复；按项目红线，明确它是 **diff 审计**，不是自动化用例：

```bash
git diff --name-only <base>..HEAD
```

通过标准：只出现 `skills/case-staff/**` 与 `docs/superpowers/specs/022-case-staff-usage-guide/**`；不出现 `packages/**`、`*.ts`、`package.json`、`bun.lock`、迁移文件、前端资源。

## Detailed Change List

| 文件 | 改动 | 钉住它的用例 |
|---|---|---|
| `skills/case-staff/assets/使用说明.template.md` | 新增静态模板（8 组 / 47 场景 / 首屏 / 边界 / 文件速查） | `test_templates.UsageGuideTest`、`TemplateSetTest`、`test_constants` 状态词扫描 |
| `skills/case-staff/scripts/init_case.py` | `TEMPLATE_FILES` 加一条；docstring 26/36/54；`emit` 条件回执 | `test_init_case` 集合/计数/补建/回执 |
| `skills/case-staff/scripts/validate_case.py` | `EXCLUDED_BASENAMES` 加 `使用说明.md` | `test_validate_core.ReferenceTest` |
| `skills/case-staff/SKILL.md` | 触发词、入口五、入口一回执 | `test_package.SkillRoutingTest` + 教练契约用例 |
| `skills/case-staff/references/初始化.md` | 文件清单 + 计数 + 无脚本步骤 + 自检 | `test_package.test_init_reference_counts_and_excerpt_rows` |
| `skills/case-staff/scripts/tests/test_init_case.py` | 精确集合/计数 + 补建 + 回执 | 自身 |
| `skills/case-staff/scripts/tests/test_templates.py` | `INIT_TEMPLATES` + 计数 + `UsageGuideTest` | 自身 |
| `skills/case-staff/scripts/tests/test_package.py` | 小节集合 + 精确文本 + SKILL 契约 | 自身 |
| `skills/case-staff/scripts/tests/test_validate_core.py` | 引用豁免用例 | 自身 |
| `docs/superpowers/specs/022-*/**` | spec/plan/research/data-model/contracts/quickstart | 文档审阅 |

## Document Content Plan（T-004）

### 首屏（顺序固定，≤350 非空白字符）

1. `# 使用说明` + 一句话定位（材料放 `材料/00-待归档/`，右栏说一句话）；
2. `## 30 秒上手` 三步：建工作区 → 放材料 → 说“扫描待归档材料并登记”；注明已有工作区跳过第一步；
3. `## 不知道从哪开始，先问这一句`：教练句；
4. “不用记编号，直接说人话；编号由 AI 从台账推导”。

### 辅助小节：编号速查（设计 §4.4）

首屏之后、八组之前放一张 `## 编号速查` 表，表头固定 `前缀 / 含义 / 用在哪`，覆盖 12 个前缀：`M` `E` `L` `T` `P` `O` `V` `C` `D` `Z` `F` `A`。该小节不计入 8 个分组，但由 `UsageGuideTest` 钉住 12 行齐全。

### 8 组与 47 条场景

| 组（`##` 标题） | 场景数 | 来源 |
|---|---|---|
| 一、材料进来怎么处理 | 7 | 设计 §5.1 |
| 二、每天记动态 | 5 | §5.2 |
| 三、台账、人员与证据 | 10 | §5.3 |
| 四、研判与法律适用 | 7 | §5.4 |
| 五、阶段、时限与自检 | 5 | §5.5 |
| 六、抓捕筹备、收网与报告 | 7 | §5.6 |
| 七、收口、变更与刷新 | 6 | §5.7 |
| 八、边界与文件速查 | 0（7 条边界 + 10 项速查） | §5.8 |
| **合计** | **47** | |

每行三列固定为 `场景` / `你可以这样说` / `AI 会先做什么`；三列均不得为空。话术可按民警口语微调，场景主题不得缺失；与 `SKILL.md` 冲突时以 `SKILL.md` 为准。

### 内容预算（防超长）

| 区块 | 预算（非空白字符） |
|---|---|
| 首屏 | ≤350 |
| `## 编号速查` 12 行 | ≤250 |
| 7 组标题 + 表头/分隔行 | ≤300 |
| 47 行场景 | ≤2400（约 51/行；设计原文实测 2242，单行最大 82） |
| 第八组边界 + 文件速查 | ≤450 |
| 合计余量 | ≥250 |

超限时压缩「AI 会先做什么」的措辞，**不得删场景、不得删确认点**。

### 禁止内容

- 法律条文正文（`第\s*\d+\s*条`）；
- 平台解析状态字面量：`未入队`/`排队中`/`解析中`/`已解析`/`有问题`/`已跳过`；
- 第二刀入口：`单位分册`、`冻结发放版`、`finalize`；
- 未交付能力承诺、脚本名/参数背诵要求。

## Test Strategy（TDD 映射）

| ID | 用例落点 | 红（实现前） | 绿（实现后） |
|---|---|---|---|
| T-001 | `test_templates.TemplateSetTest` + `UsageGuideTest` 结构部分 | 资产 35≠36；新模板缺失 | 36 份精确集合；H1/UTF-8/BOM/法条/表格列数全过 |
| T-002 | `test_init_case.CreationSetTest` / `PlaceholderTest` | 集合少 `使用说明.md`；25/53 计数 | 26/54/44/28；落盘与模板逐字节一致 |
| T-003 | `test_init_case.IdempotencyTest` | 第二次运行有新增或覆盖 | 新增 0、哈希不变 |
| T-004 | `test_templates.UsageGuideTest` | 首屏/分组/场景/主题关键词/边界/速查/长度任一缺失 | 全部存在且顺序正确，47/47 |
| T-005 | `test_package` SKILL 契约 + `test_init_case` 回执 | 触发词/入口/只读/两类缺失/回执缺失 | 全部存在 |
| T-006 | `test_validate_core.ReferenceTest` | 报 `REF_MISSING` | `run_clean()` |
| T-007 | `test_init_case` 老工作区补建 | 不补说明或改动其它文件 | 只新增说明，其它哈希不变 |
| T-008 | `test_package` 精确文本 + `test_init_case`/`test_templates` 集合 | 旧计数仍被断言 | 26/36/54 一致 |
| T-009 | 手工 diff 审计（不做单元测试） | diff 出现依赖/DB/前端/界面 | 路径只在技能包与 feature 文档 |
| T-010 | 真栈手工验收清单 | 任一场景失败或未记录 | 四项通过；跑不了记缺口 |

## Risks & Mitigations

| 风险 | 处理 |
|---|---|
| 47 行场景把全文推过 4000 字 | 内容预算表 + 长度用例；超限先压措辞，不删场景 |
| 计数散落多处，改漏一处 | Phase 5 `grep` 清零 + 精确字符串测试；历史规格（019/020）不回写 |
| 新模板触发既有结构扫描（法条/状态词/表格列数/路径） | 写作规则前置；新模板自动纳入扫描，不新写扫描器 |
| `emit` 回执在第二次运行或 dry-run 误出现 | 只在 `ok && !dry_run && 创建了使用说明` 时追加；用例钉住三种分支 |
| 老工作区重跑改动其它文件 | 复用 `build_plan` 的 `kept_files`；用例比对全量哈希 |
| 校验豁免开得过大 | 只豁免一个 basename；`TEMPLATE_BY_TARGET` 只豁免该文件，不影响其它根文件 |
| 与 `SKILL.md` 漂移 | 契约测试钉住 5 触发词、入口五、只读、两类缺失提示；说明不复述规则细节 |
| 真模型行为测不了 | T-010 手工验收；缺口如实记录，不写成已覆盖 |

## Complexity Tracking

无宪法违反项，无需豁免。复杂度的唯一来源是「47 条场景必须逐条落进模板并被测试钉住」；已用「单模板 + 行数/表头契约」实现，不引入额外数据结构或生成器。

## Out of Scope（与 spec 一致）

不做交互式向导、弹窗、视频教程、运行时编辑、版本管理；不改右栏拖拽/预览/技能启用；不新增第二刀入口；不回写历史规格计数。
