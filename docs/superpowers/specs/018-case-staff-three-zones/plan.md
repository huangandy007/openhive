# Implementation Plan: 专案内勤三区模型（工作区 / 展示区 / 存放区）

**Branch**: `multi-tenant`（当前分支；不新建分支） | **Date**: 2026-11-29 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/018-case-staff-three-zones/spec.md`
（设计来源：`docs/superpowers/specs/2026-11-29-专案内勤人机协同-design.md`）

**硬约束（用户明示）**：
1. 新功能优先复用源码已有能力，不新建平行实现；
2. 已有能力做**适配**（改清单项、放宽正则、扩取数源），不重复造轮子。

本方案对每个改动点都先回答「现成的在哪、改成什么」，见 §3「复用对照表」与 `research.md`。

---

## Summary

把 `skills/case-staff` 这个纯 Markdown 台账技能，升级为「三区两轨」工作法：工作区（草稿自由）→ 展示区（只读投影索引）→ 存放区（七类台账与专题文件夹）。技术落点全部在 `skills/case-staff/`：

| 能力 | 落点 | 性质 |
|---|---|---|
| 三区布局与初始化 | `scripts/init_case.py` 的 3 个元组 | **适配**（改清单） |
| 工作区豁免 / 专题文件夹 / 四位编号 / 新增警告 | `scripts/validate_case.py` | **适配**（3 个中心函数 + 正则） |
| 展示区索引 | `scripts/digest.py` 新增 `_render_index()` | **扩展**（复用取数与原子写） |
| 收口机械层 | `scripts/closeout.py`（新） | **新建**（无现成能力） |
| 旧项目升级 | `init_case.py --upgrade` | **薄包装**（复用 `mode=workspace` 的幂等补建） |
| 台账行追加 / 原子写 / 取号 | `lib/tables.py`、`lib/fsops.py`、`lib/ids.py` | **提取共享 / 复用** |
| 技能说明与规则 | `SKILL.md`、`references/*.md`、`assets/*.template.md` | **改文档 + 2 个新模板** |

不触碰 `packages/**`，不新增 Python 依赖，不联网。

---

## Technical Context

**Language/Version**: Python 3（本机 3.12）；纯标准库，与现有 4 个脚本一致。

**Primary Dependencies**: 无第三方依赖；复用 `scripts/lib/{tables,ids,fingerprint,blocks,constants}.py`。

**Storage**: 案件工作区的文件树 + Markdown 表格台账（无数据库）。

**Testing**: `unittest`，测试在 `skills/case-staff/scripts/tests/`；命令为在 `skills/case-staff/` 下执行
`python -m unittest discover -s scripts/tests`（可带 `-p "test_closeout.py"` 只跑焦点文件）。
仓库根 `bun test` 被脚本强制 `exit 1`，本特性不使用。

**Target Platform**: Windows / macOS / Linux 桌面（民警内网 PC）；离线可用。

**Project Type**: 技能包（CLI 脚本 + Markdown 规则资产），位于 Bun monorepo 的 `skills/` 下，不属于 `packages/**`。

**Performance Goals**: 单个案件（≤ 5000 台账行、≤ 5000 文件）索引重生成 ≤ 1 秒；全部脚本无网络调用。

**Constraints**:
- 只写目标案件项目根以内；符号链接越界已有检查（`init_case.find_symlinks_outside` / `validate_case._is_external_path`），必须沿用；
- 派生文件（看板、索引）整份重生成，先渲染后写盘，失败不留半份；
- `材料/` 只读，移动只走平台 `move_material`（脚本不得触碰 `材料/` 内容）；
- 所有时间来源可注入（`run(args, today=None)` 既有模式），用例确定性。

**Scale/Scope**: 单案件 9 个顶层目录、41 个固定目录、50 个初始文件；台账行数量级 10³–10⁴。

---

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

宪法在 `D:\project\study\openhive\.specify\memory\constitution.md`（外层工作区）。

| # | 原则 / 约束 | 本特性的符合情况 | 判定 |
|---|---|---|---|
| I | 最小化上游合并冲突（NON-NEGOTIABLE） | 全部改动位于 `skills/case-staff/**`（本项目自建资产，上游 opencode 无此目录）；`packages/**` 零改动；不修改 `bun.lock`、`bunfig.toml`、`.npmrc` | PASS |
| II | 品牌化走配置，不硬编码核心 | 不涉及品牌名；新增文案均为技能资产内容 | N/A |
| III | 物理隔离优先 | 不引入用户数据隔离面；脚本继续限制在项目根内并拒绝越界符号链接 | PASS |
| IV | 权限下沉到执行层 | 不新增工具/MCP/知识库权限面 | N/A |
| V | 侵入是「加」不是「改」 | 现有脚本以追加清单项、扩取数源、放宽正则为限；`closeout.py` 为新增文件；唯一「改」是把 `digest._atomic_write` 与 `sync_docs._append_changelog_row` 的实现下沉到 `lib/`，调用方行为不变（测试守住） | PASS |
| 四 | 禁止的代码模式 | 无 `sql.ts` 改动、无前端隐藏式权限、无业务数据入 SQLite（本特性不碰数据层） | PASS |
| 五 | 质量门禁 | 受影响范围 `python -m unittest discover -s scripts/tests` 全绿；仓库级 `bun run lint` / `bun run typecheck` 不覆盖 Python，但仍须保持绿色（本特性不改 TS） | PASS（见 §5 门禁口径） |
| 九 | Implementation Discipline | tasks 阶段逐条 TDD：先红后绿、变异验证、逐 task 勾选 | 约束已写入 spec「测试纪律」 |

**Gate 结论**：无 ERROR，无需要 `Complexity Tracking` 的豁免。

---

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/018-case-staff-three-zones/
├── spec.md                  # 需求（已完成澄清）
├── plan.md                  # 本文件
├── research.md              # Phase 0：逐条「复用 vs 新建」决策
├── data-model.md            # Phase 1：清单 / 索引 / 收口单 / manifest 的字段与约束
├── quickstart.md            # Phase 1：端到端手工验证脚本
├── acceptance-收口.md       # 语义层人工验收清单（spec 测试纪律 §7 要求）
├── contracts/
│   ├── init-case-cli.md     # init_case 初始化与 --upgrade 的命令契约
│   ├── index-render.md      # 展示区索引的区块/字段/过期判定契约
│   └── closeout-cli.md      # closeout plan/apply 子命令与 manifest 契约
├── checklists/
│   └── requirements.md      # 已有，spec 质量清单
└── tasks.md                 # 下一步 /speckit-tasks 生成（本阶段不创建）
```

### Source Code (repository root)

```text
skills/case-staff/
├── SKILL.md                                  # 改：入口一/二之外补「收口」入口与按需加载表
├── assets/
│   ├── 00-工作区-README.template.md           # 新增（FR-004）
│   ├── 案件索引.template.md                   # 新增（FR-004 占位版）
│   └── ...（既有 28 个模板，不动）
├── references/
│   ├── 初始化.md                              # 改：目录/文件/.gitkeep 清单、--upgrade 说明
│   ├── 内勤工作流.md                          # 改：新增「收口：一次分析结束」一节（复用现有文件，不新建）
│   └── 命名与编号.md                          # 改：三位 → 至少三位（\d{3,}）
├── scripts/
│   ├── init_case.py                           # 改：DIRECTORIES / TEMPLATE_FILES / GITKEEP_DIRECTORIES + --upgrade
│   ├── validate_case.py                       # 改：正则放宽、工作区豁免、专题文件夹归属、3 条 warning
│   ├── digest.py                              # 改：扩取数源 + _render_index() + 双文件原子写
│   ├── sync_docs.py                           # 小改：5 处 \d{3} → \d{3,}；_append_changelog_row 委托 lib
│   ├── closeout.py                            # 新增：收口机械层（plan / apply）
│   ├── lib/
│   │   ├── fsops.py                           # 新增：atomic_write（从 digest 提取，供两处复用）
│   │   └── tables.py                          # 改：+ append_row()（从 sync_docs 提取）
│   └── tests/
│       ├── test_init_case.py                  # 改：期望清单换成 41/24/26；+ --upgrade 用例
│       ├── test_validate_rules.py             # 改：工作区豁免、专题文件夹、四位、旧布局警告、索引过期
│       ├── test_digest.py                     # 改：索引内容/全空/过期/原子重生
│       ├── test_closeout.py                   # 新增：机械层五条硬规则 + 幂等
│       ├── test_lib.py                        # 改：append_row / atomic_write 用例
│       ├── test_templates.py                  # 改：29 → 31 份模板；INIT_TEMPLATES 22 → 24
│       ├── test_package.py                    # 改：SKILL.md 小节集合 + 内勤工作流.md 小节集合
│       └── fixtures/                          # 新增：收口固定夹具（工作区 6 项 + 台账）
└── ...
```

**Structure Decision**：不新建包、不新建顶层目录。新增生产代码只有 `scripts/closeout.py` 与 `scripts/lib/fsops.py`，其余全部是对现有模块的增量适配。测试与实现同目录（既有约定：`scripts/tests/` 靠命名空间包导入 `from scripts import ...`）。

---

## 3. 复用对照表（每一条都先找现成能力）

| 需求 | 现成的能力（文件:行） | 本方案怎么做 | 不新建什么 |
|---|---|---|---|
| 三区目录/文件清单（FR-001…007） | `init_case.DIRECTORIES` / `TEMPLATE_FILES` / `GITKEEP_DIRECTORIES` / `build_plan` / `apply_plan` | 改 3 个元组；新增 2 个模板；`build_plan` 的「已存在即保留」语义天然幂等 | 不改初始化流水线、不写第二套建目录逻辑 |
| 旧项目只加不删（FR-056…059，第三批） | `init_case.precheck` 已有 `mode="workspace"`（`案件信息.md`+`AGENTS.md`）与 `build_plan` 补建 | 新增 `--upgrade` 开关：强制要求 `mode="workspace"`；输出迁移项；追加变更日志一行 | 不写迁移引擎、不动 `--migrate-zone`（本期不做） |
| 工作区豁免（FR-008…012） | `validate_case._name_issues` / `_directory_allowed` / `check_naming` 三个中心函数 | 在 `check_naming` 遍历入口判前缀 `00-工作区`：只走非法字符与越界检查，跳过白名单/禁用词/编号；`_name_issues` 增加 `skip_reserved` 参数 | 不新建「工作区校验器」 |
| 专题文件夹（FR-038…040） | `_directory_allowed` 的三级白名单、`FILE_NAME_RULES`、`_name_issues` | 三级追加 `A\d{3,}-.+` 规则（须有同名 A 文件）+ 四级 `图表/`；新增「文件夹有主」检查函数 | 不新建目录扫描器（沿用 `check_naming` 全树遍历） |
| 四位编号（FR-044…048，第三批） | `lib/ids.next_id` 已支持 `\d{3,}`；`validate_case.NAME_*_RE`/`FILE_NAME_RULES`；`sync_docs` 5 处 `\d{3}` | 只把校验侧与同步侧正则放宽为 `\d{3,}`；`ids.py` 零改动 | 不改分配器、不迁移历史编号 |
| 展示区索引（FR-013…025） | `digest._load_sources` / `_collect` / `_render` / `_atomic_write` / `run` | 扩 `_load_sources` 到 E/A/V/P/D；`_collect` 增补索引所需统计；新增 `_render_index()`；一次收集渲染两份 | 不新建 index 脚本、不重复写看板逻辑 |
| 索引过期警告（FR-018） | `validate_case` 的 warning 通道、`digest` 页头「数据基准」 | 校验器解析索引页头时间，与各台账 mtime 比较 | 不新建 mtime 数据库 |
| 材料分类全表（FR-049…055，第二批） | `references/内勤工作流.md` 现有「先分类」小节 | 补齐为 10 类去向表 + 无法判断进 `99-其他/`；新增用例断言目标目录 ⊆ `init_case.DIRECTORIES` | 不新建分类规则文件、不让脚本做语义分类 |
| 台账草稿（FR-032） | `lib/constants.py` 的受控状态、`tables.append_row` | closeout 只写受控值 | 不新增状态字面量 |
| 收口单/收工单（FR-033/034/062） | `每日动态.template.md` 四段结构 | 追加固定块到当日每日动态，不新增文件类型 | 不新建台账、不新建文件类型 |
| 编号取号（FR-031 第 2 动作） | `lib/ids.allocate_id`（写入前重读取号） | 直接复用 | 不手写取号 |
| 原子写（FR-021） | `digest._atomic_write` | 提取到 `lib/fsops.atomic_write`，`digest` 与 `closeout` 共用 | 不写第二份临时文件+replace 逻辑 |
| 变更日志行（FR-057） | `sync_docs._append_changelog_row`（表格行插入） | 下沉为 `tables.append_row(text, header, row)`；`sync_docs` 保留同名包装抛 `SyncError` | 不写第二份 Markdown 行插入 |
| 位置标签解析（FR-023） | `研判索引.template.md` 的「主题/问题」列 | 从该列前缀解析 `[证据]/[画像]/[关系]`，无前缀「未标注」 | 不加新列、不加新文件 |

---

## 4. 分阶段实施（与 spec 的 MVP 切片一致）

spec 已把「价值优先级」与「构建顺序」分开；本方案按构建顺序排 Phase，Phase 1–4 构成 MVP。

### Phase 1 — 三区布局与初始化（US1）

- `init_case.py`：`DIRECTORIES` 加 `00-工作区`、`01-展示区`，删 `侦查/收网抓捕/02-现场笔录`、`03-扣押移交`，4 个侦查子目录改名（`01-落地侦查`、`02-收网抓捕`、`03-询问讯问`、`04-沟通对接`）；`TEMPLATE_FILES` 加 2 个；`GITKEEP_DIRECTORIES` 同步减 2。
- 新增 `assets/00-工作区-README.template.md`（三区怎么用、默认落点、`[[fact:` 提示）与 `assets/案件索引.template.md`（占位版）。
- `test_init_case.py` 期望清单改为 41 目录 / 24 文件 / 26 `.gitkeep`，并保留现有「精确集合相等」断言风格。
- `test_templates.py` 断言 `assets/` **精确** 29 份模板 → 同步改为 31 份、`INIT_TEMPLATES` 22 → 24；两个新模板必须满足既有结构断言（唯一 H1、表格列数一致、无 BOM）。
- `test_package.py` 断言 `references/` 精确 9 份、SKILL.md 与各规则的二级标题精确相等 → 收口只能写进 `references/内勤工作流.md`（不新增文件），并同步更新两个期望集合。

### Phase 2 — 工作区豁免（US2）

- `validate_case.check_naming` 入口分流：`00-工作区/` 子树只做非法字符 + 符号链接越界；`[[fact:` 产生 warning（FR-010）。
- 台账与编号不计工作区（FR-009）——现有台账定位基于固定路径，天然不计，需用例钉住。
- 索引的工作区行只数顶层会话文件夹（`os.scandir` 一层，不递归）。

### Phase 3 — 展示区索引（US3）

- `digest.py`：
  - `_load_sources` 从 L/T/M 扩到 M/E/A/L/V/T/P/D + 案件信息；
  - `_collect` 增补：各台账状态直方图、专题行（含目的标签解析）、最近变动（按日期倒序前 10）、人员关联计数、工作区顶层文件夹数；
  - 新增 `_render_index(date_text, collected)`，五个固定区块；
  - `run()`：先渲染两份，再依次 `atomic_write`；payload 增加 `index` 路径与 `sections`。
- 模板占位文件 `01-展示区/案件索引.md` 首次进门被整份覆盖。
- 过期判定在 `validate_case`（warning，不影响退出码）。

### Phase 4 — 收口机械层（US4，仅显式触发）+ 专题文件夹（US5 最小切片）

- 新增 `scripts/closeout.py`：
  - `plan`：读工作区快照与决策 JSON，产出「归档清单」（四字段）与人可读清单，**零写入**；
  - `apply`：校验快照未变 → 按固定顺序执行六动作 → 写收口单 → 调用 digest 刷新索引 → 调用 validate 校验；任一步失败即停并输出「已完成 / 未完成 / 待处理」。
- 语义判断（去向选择、合并判断、收口单措辞）由 AI 在会话内完成，脚本只做机械层；语义层用 `acceptance-收口.md` 的固定夹具人工验收。
- 专题文件夹校验落在 `validate_case`（Phase 2/3 已可先行）。

### Phase 5 — 第二批

- US5 其余：A 速览块与一致性校验；
- US7：材料分类 10 类全表 + 归档回执（扩 `references/内勤工作流.md`）；
- US4 半自动与兜底触发（AI 侧话术规则 + 进门扫描）。

### Phase 6 — 第三批

- US6 四位编号（正则放宽 + `sync_docs` 5 处 + 引用用例）；
- US8 `--upgrade`（薄包装 + 旧布局 warning + 变更日志）；
- US9 进门三桶 / 收工单（复用 closeout 的每日动态写入口）。

---

## 5. 质量门禁口径

| 门禁 | 命令 | 通过判据 |
|---|---|---|
| 受影响范围单测 | `cd skills/case-staff && python -m unittest discover -s scripts/tests` | 全绿；每个用例自带超时（见 `avoid-hangs-and-oom`） |
| 焦点用例 | `python -m unittest scripts.tests.test_closeout -v` | 红 → 绿记录 + 变异验证 |
| 端到端手工验证 | `quickstart.md` 的 4 个场景 | 产物位置与索引数字符合预期 |
| 仓库 TS 门禁 | `bun run lint` / `bun run typecheck`（如需） | 本特性不改 TS，应保持原状 |

**不跑**：仓库根 `bun test`（被脚本强制失败）；全仓库测试。

### 5.1 Success Criteria → 落点与验证

| SC | 验证落点 |
|---|---|
| SC-001 | `test_init_case.py` 精确清单断言 + quickstart 场景 A |
| SC-002 / SC-003 | `test_digest.py` 固定台账夹具：九行一致、构成之和；空项目全 0 |
| SC-004 | `acceptance-收口.md` R1（人工移动次数为 0、五问齐全）+ `test_closeout.py` |
| SC-005 | `test_validate_rules.py`：工作区三层结构通过、非法字符拦截、存放区禁用词拦截 |
| SC-006 | 第二批：材料分类用例 + `references/内勤工作流.md` 10 类表 |
| SC-007 | 第三批：`test_validate_rules.py` + `test_sync_docs.py` 四位编号 |
| SC-008 | 第三批：`test_init_case.py` 的 `--upgrade` 用例 |
| SC-009 | 每个 task 的红/绿记录 + 变异验证；`acceptance-收口.md` 逐条 |
| SC-010 | quickstart 场景 C/D：一页索引可读完 |
| SC-011 | 第三批：进门/收工用例 + `acceptance-收口.md` R5 |

---

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| `digest` 扩取数后索引与看板口径分叉 | 两处数字不一致 | 一次 `_collect` 渲染两份，禁止各自取数；用例断言同一 collected 驱动两份输出 |
| 工作区豁免过宽（跳过禁用词后把非法名也放过） | 坏文件名进工作区 | 豁免只跳过「白名单/禁用词/编号」，非法字符与越界检查保留；用反例用例钉住 |
| 收口 `apply` 中途失败留下半成品 | 文件与台账不一致 | 六动作顺序固定 + 每步记录 + 失败即停；`plan` 快照哈希保证确认后未被改动；幂等用例覆盖二次执行 |
| 提取 `atomic_write` / `append_row` 改动既有模块 | 017 已通过的用例回归 | 两个函数行为逐字保持；`test_digest` / `test_sync_docs` 原有断言不改，新增委托路径用例 |
| 收口单格式被 AI 自由发挥导致进门统计失效 | 未收口数/留草稿数算错 | 收口单固定两行机器可读字段（会话文件夹、留草稿），由 `closeout.py` 生成，不靠 AI 手写 |
| Windows 路径分隔符 | 测试机与民警机不一致 | 所有相对路径统一用 `/` 存储、`os.path.join` 拼接；用例覆盖 `\` 输入 |
| 「精确集合」类既有用例被漏改 | 加一个文件就红一片，误判为回归 | `test_templates`（29 份模板）、`test_package`（9 份规则、二级标题集合）、`test_init_case`（41/22/28）三处必须与本特性的清单改动同批更新 |

---

## 7. Constitution Re-check（Phase 1 设计后）

| 检查 | 结果 |
|---|---|
| 是否触碰 `packages/**` | 否 |
| 是否新增第三方依赖 | 否 |
| 是否新增顶层目录/包 | 否（仅 `scripts/closeout.py`、`scripts/lib/fsops.py`） |
| 是否违反「加」不改「改」 | 两处共享提取有既有测试守住，行为不变 |
| 质量门禁是否可执行 | 是（Python unittest，受影响范围） |

**结论**：设计后复检通过，无需 `Complexity Tracking`。

---

## Complexity Tracking

> 无宪法违规项，本节留空。
