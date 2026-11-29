# Phase 0 · Research：复用面盘点与关键决策

**Feature**: 018-case-staff-three-zones
**日期**: 2026-11-29
**方法**: 逐条读现有源码（`skills/case-staff/scripts/**`、`assets/**`、`references/**`），先找现成能力，再决定「适配」还是「新建」。

本文件只记录**会改变实现形态**的决策；spec 已定死的产品口径不重复。

---

## R1. 展示区索引：扩展 `digest.py`，不新建 index 脚本

**Decision**: 在 `scripts/digest.py` 内新增 `_render_index()`，与现有 `_render()` 并列；`run()` 一次 `_load_sources` + 一次 `_collect`，渲染两份文件后分别原子写入。

**Rationale**:
- `digest.py` 已有完整的取数链（`_load_sources` → `_collect` → `_render`）与原子写（`_atomic_write`）；
- 索引的「要你处理」段明确要求直接引用 `专案协同/00-协同台账.md` 的六段计数（设计 §6.3），与看板同源才不会两处口径分叉（`#002-06`：同一前提单一出处）；
- 现有 `run(args, today=None)` 已支持时间注入，索引页头的「数据基准」可直接复用。

**Alternatives considered**:
- 新建 `index.py`：需要重复实现台账读取、超期/积压判据（`validate_case.check_overdue/check_backlog`）与原子写；且两份派生文件可能读到不同时刻的数据。
- 在 `validate_case` 里生成索引：校验器应当是只读的，读取即校验都做不到「先渲染后写盘」。

**改动边界**:
- `DASHBOARD` 保持不变；新增常量 `INDEX = "01-展示区/案件索引.md"`；
- `_load_sources` 扩到 E/A/V/P/D（表头直接引用 `validate_case.*_HEADER`，与 `sync_docs` 同一做法）；
- `_collect` 的返回值新增键，现有键不改名（看板渲染零回归）；
- `run()` 的 payload 增加 `index` 字段；`emit()` 的成功行追加索引路径。

---

## R2. 工作区豁免：落在 `validate_case` 的三个中心函数

**Decision**:
1. `check_naming` 遍历时先判路径前缀 `00-工作区/`，命中则走「轻量检查」分支；
2. `_name_issues(path, name, skip_reserved=False)` 新增 `skip_reserved` 参数，跳过 `constants.FORBIDDEN_FILENAME_WORDS` 与编号规则，保留 `ILLEGAL_NAME_CHARS`；
3. `_directory_allowed` 不参与工作区分支（工作区不进白名单判定）。

**Rationale**: 这三个函数是全树命名与目录校验的唯一收口；在入口分流比在每个规则里加例外更不易漏（`#004-09`：门在副作用之前）。

**Alternatives considered**:
- 把 `00-工作区` 加入 `EXCLUDED_DIRECTORIES`：会被台账遍历、`_walk_files` 等共用，导致工作区既不校验也未显式声明豁免，且非法字符也一并放过。
- 新建独立的工作区校验器：与全树遍历重复，且符号链接越界检查要再写一遍。

**必须保留的检查**：非法字符（`\ / : * ? " < > | ( ) （） #`）、符号链接越界。**必须跳过的检查**：目录白名单、禁用词、编号命名规则。

---

## R3. 专题文件夹：`_directory_allowed` 加规则 + 新增「有主」检查

**Decision**:
- `_directory_allowed` 三级白名单增加 `^A\d{3,}-.+$`（只在 `研判/01-专题研判` 与 `研判/02-综合研判` 下），四级增加 `图表/`；
- 新增 `check_topic_folders(ctx)`：遍历两个专题目录的一级子目录，凡形如 `A\d{3,}-.+` 且没有同名 `.md` 文件 → `TOPIC_FOLDER_ORPHAN` error；
- 现有 `FILE_NAME_RULES` 里 `研判/01-专题研判`、`/02-综合研判` 两条规则改引用 `\d{3,}` 版本。

**Rationale**: 白名单与「有主」是两件事：白名单管「允许出现」，有主管「出现得合理」。分开写才能单独测试与单独报错。

**Alternatives considered**: 在 `_directory_allowed` 内兼做「有主」判断——该函数签名只接收路径、不读文件系统，塞进去会破坏纯函数性质。

---

## R4. 收口机械层：新建 `scripts/closeout.py`

**Decision**: 新增一个脚本，两个子命令：

| 子命令 | 输入 | 写盘 |
|---|---|---|
| `plan` | `--session`（`00-工作区/` 顶层会话文件夹）、`--decisions <json>`、`--date` | **零写入**；输出人可读「归档清单」+ JSON manifest |
| `apply` | `--manifest <file>`、`--confirm`、`--date` | 六动作 + 收口单 + 索引刷新 + 校验；每步记录 |

**Rationale**:
- spec 测试纪律 §7 要求机械层可自动化断言，而现有 4 个脚本没有任何「收口」概念；
- 复用已有部件：`ids.allocate_id`（取号）、`tables.append_row`（台账/收口单追加）、`validate_case.load_ledger`（读台账）、`lib/fsops.atomic_write`（整份重写）。

**Alternatives considered**:
- 全由 AI 用文件工具完成：满足不了「确认前零写入」「六动作顺序」「失败即停」的可测断言，且每次行为漂移。
- 把收口塞进 `digest.py`：看板生成与文件搬迁是两种风险等级，混在一起会让「只读派生」的脚本获得写业务文件的能力。

**职责边界（防止语义分类写成脚本）**:
- AI 负责：判断哪个文件归档到哪个专题、哪份是「最终版 2」需要并入、收口单五问的措辞；
- 脚本负责：结构校验（四字段齐全、处置枚举、目标存在且唯一）、快照、执行动作、顺序、失败即停、幂等。

---

## R5. `--upgrade`：`init_case` 的薄包装，不写迁移引擎

**Decision**: `init_case.py` 增加 `--upgrade` 开关：
- 预检要求 `mode == "workspace"`（`案件信息.md` + `AGENTS.md`），否则 `UPGRADE_NOT_WORKSPACE` 非零退出、零写入；
- 复用现有 `build_plan`（已存在即 `kept_files`、缺失才 `created_*`）；
- 额外输出「待人工确认的迁移项」：旧布局目录是否仍在（只读判断，不搬）；
- 通过 `tables.append_row` 往 `变更日志.md` 追加一行。

**Rationale**: `precheck` 已经把「有 `案件信息.md` + `AGENTS.md`」识别为 `workspace` 模式，而 `build_plan` 本来就是「只补缺、不删旧」。所谓升级 = 显式声明「我知道这是旧项目，请只补」+ 迁移提示 + 留痕。

**Alternatives considered**:
- 新建 `upgrade_case.py`：会复制 `DIRECTORIES`/`build_plan`/`apply_plan` 全部逻辑。
- 在 `precheck` 里为升级单独开一条流水线：现有 `workspace` 分支已覆盖补建需求。

**注意**: 默认行为不变——不带 `--upgrade` 时，已有工作区重跑仍是现有的幂等补建语义。

---

## R6. 变更日志追加：`tables.append_row` 下沉共享

**Decision**: 把 `sync_docs._append_changelog_row` 的实现抽成 `lib/tables.append_row(text, header, row)`（纯函数，找不到表头抛 `TableError`）；`sync_docs` 保留同名私有函数作为包装，`TableError` 转 `SyncError("TABLE_INVALID", ...)`，错误码与文案不变。

**Rationale**:
- `--upgrade` 与 `sync_docs` 都要「往固定表头的表格末尾追加一行」，两处各写一份就是重复造轮子；
- 放在 `lib/tables.py` 不引入循环依赖（`init_case` 目前无内部依赖，`sync_docs` 已依赖 `tables`）。

**Alternatives considered**:
- `init_case` 里懒加载 `sync_docs`：会把 `validate_case`（1500+ 行）拖进初始化脚本，且形成 `init_case → sync_docs → validate_case → init_case` 的环。
- 在 `init_case` 内复制 15 行插入逻辑：正是用户明确禁止的重复。

**实现注意**: `init_case.py` 目前不 import 任何同目录模块，也没有 `sys.path` 引导；`python -I` 下直接执行时脚本目录不在 `sys.path`。需照抄 `sync_docs.py` 头部的引导块（`_SCRIPTS_DIR` 插入 + `try: from scripts.lib import … except ImportError: from lib import …`），并同步更新其模块 docstring 里的 41/22/28 计数为 41/24/26、设计来源改为 018。

---

## R7. 原子写：`lib/fsops.atomic_write`

**Decision**: 把 `digest._atomic_write` 原样移到 `lib/fsops.py`；`digest._atomic_write = fsops.atomic_write` 保留名字，`closeout` 直接 import。

**Rationale**: 收口要整份重写收口单（追加块）与索引（调用 digest），需要同一套「临时文件 + fsync + os.replace + 失败清理」保证；两份实现迟早分叉。

**实现注意**: 现有临时文件前缀写死为 `.00-协同台账.`；下沉后改为按目标文件名生成（`"." + basename + "."`），只影响临时文件名，不影响写盘结果与失败清理语义。

**Alternatives considered**: `closeout` 直接 import `digest` 取私有函数——语义上把「看板模块」变成「文件工具模块」，耦合方向错了。

---

## R8. 四位编号：只放宽校验与同步，不动分配器

**Decision**:

| 位置 | 现状 | 改为 |
|---|---|---|
| `validate_case.NAME_*_RE`（171–181） | `\d{3}` | `\d{3,}` |
| `validate_case.FILE_NAME_RULES`（215–216） | 引用三位版本 | 引用 `\d{3,}` 版本 |
| `sync_docs.ID_TOKEN_RE` / `D_TOKEN_RE`（112–113）与 3 处 `findall/search/match`（328/405/443） | `\d{3}` | `\d{3,}` |
| `references/命名与编号.md` | 三位正则 | 同上 |
| `lib/ids.py` | 已支持 `\d{3,}` + `%03d` | **零改动** |

**Rationale**: 分配器已就绪，瓶颈在「只认三位」的校验与渲染。放宽为「至少三位」后 `A001` 与 `A1000` 并存合法，无需迁移。

**Alternatives considered**: 把正则统一成 `\d+`——会把 `A01`、`A1` 也放过，破坏「至少三位」的既定口径。

---

## R9. 收口状态判据：不落状态文件，靠收口单的固定字段

**Decision**:
- 收口单追加到当日 `专案协同/01-每日动态/YYYY-MM-DD-每日动态.md`，块内固定两行：
  - `- 会话文件夹：<00-工作区 顶层文件夹名>`
  - `- 留草稿：<n> 条（<条目1>、<条目2>）`
- 进门/索引计算：
  - **未收口会话文件夹** = `00-工作区/` 顶层文件夹 − 已出现在任一收口单「会话文件夹」行里的名字；
  - **留草稿数** = 各收口单「留草稿」条目中，源文件当前仍存在于工作区的条目并集大小；
  - 没有任何收口单 → 全部会话文件夹计为未收口，并标「无收口记录」（FR-061）。

**Rationale**: spec 已定「不留状态文件」；收口单是唯一既落盘又与人可见的记录。按「每个会话文件夹各自的最近一次收口单」判定，可以避免第二次收口后第一次处理的文件夹重新冒成「未收口」。留草稿取「仍存在」的并集，才能让 FR-012「下次进门清单出现」成立。

**Alternatives considered**:
- 只认全局最近一张收口单：多文件夹场景会把历史已处理的文件夹重新算成未收口（可见错误）；
- 新建 `00-工作区/状态.json`：违反 spec 澄清结论。

**口径说明**: 本决策把 FR-061 的「最近一次收口单」实现为「每个会话文件夹最近一次收口单」的并集语义；若后续认为应严格按全局最新一张，只需改 `digest`/`closeout` 的一个取数函数，不影响落盘格式。

---

## R10. 索引过期判定：页头时间戳 vs 台账 mtime

**Decision**: 索引页头写两行固定文本：
```
> 生成于 YYYY-MM-DD HH:MM ｜ 数据基准 YYYY-MM-DD HH:MM ｜ 由 scripts/digest.py 生成，请勿手改
```
`validate_case` 解析「数据基准」，与 9 张台账（存在才比）的 `mtime` 比较；任一更新 → `INDEX_STALE` warning，**不改变退出码**。

**Rationale**: 设计 §6.5 已规定该判据；mtime 比较不依赖内容解析，且台账被任何工具修改都会刷新 mtime。

**Alternatives considered**: 用台账内容哈希比较——索引就要记录 9 个哈希，页头可读性变差，收益为零。

**注意**: 页头内容本身是被生成的，解析失败（手写/占位模板）→ 不报 stale，只报 `INDEX_HEADER_UNREADABLE` warning，避免新项目一建就红。

---

## R11. 测试与夹具

**Decision**:
- 测试全部 `unittest`，位于 `scripts/tests/`；新增 `test_closeout.py` 与 `fixtures/收口-*` 目录；
- 每个用例用 `tempfile.mkdtemp()` 建独立项目根，`tearDown` 清理；
- 时间通过 `run(args, today=...)` / 显式 `--date` 注入，不用 `mock.patch(datetime)`；
- 命令固定在 `skills/case-staff` 下执行 `python -m unittest discover -s scripts/tests`（命名空间包导入 `scripts.*`）。

**Rationale**: 与现有 12 个测试文件完全同构，不引入 pytest。

**运行纪律**: 只跑焦点文件或受影响范围，每个用例带超时；不跑根目录 `bun test`。

---

## R12. 技能文档改动点（严格最小）

| 文件 | 改什么 | 不改什么 |
|---|---|---|
| `SKILL.md` | 入口表增加「入口三：收口」；按需加载表增加 `references/内勤工作流.md` 的收口小节指向；硬边界补「工作区不是台账区」 | 不重写入口一/二、不改硬边界既有两条 |
| `references/初始化.md` | 目录清单、文件清单、`.gitkeep` 计数改为新值；新增 `--upgrade` 段落 | 不改预检与幂等说明的结构 |
| `references/内勤工作流.md` | 新增「收口：一次分析结束」一节（触发、清单、六动作、收口单）；第二批时补材料 10 类表 | 不新建 `收口.md` 文件（`test_package.py` 断言 references 精确 9 份） |
| `references/命名与编号.md` | 三位 → 至少三位 | 不改编号分配规则与历史编号说明 |
| `assets/` | 新增 2 个模板 | 其余 28 个模板不动 |

**Rationale**: 技能资产的加载方式是「按需读规则文件」，新增文件会让 AI 多一次选择；把收口写进 `内勤工作流.md` 与现有入口一致。

---

## R13. 明确不做（防止顺手扩大）

- 不做 `--migrate-zone`（设计 §12.3 人工指引，本期不实现）；
- 不做摘录台账 Z、`摘录/` 顶层目录（二期）；
- 不做产物→事实自动回链、解析代办、看板 HTML、平台首页渲染（依赖平台工具）；
- 不改 `packages/**`、不改 `bun.lock`；
- 不新建状态文件、不新增台账类型、不新增顶层目录；
- 不为语义判断写分类器。

---

## 结论

所有 Phase 1 设计输入已确定，无 `[NEEDS CLARIFICATION]` 残留。唯一需要显式说明的口径是 **R9 对 FR-061「最近一次收口单」的多文件夹解释**：`data-model.md` §5 给出计算式，`acceptance-收口.md` 夹具 R5 给出可观察验证方法。若评审认为应严格按「全局最新一张收口单」执行，只需改 `digest`/`closeout` 的取数函数，落盘格式不变。
