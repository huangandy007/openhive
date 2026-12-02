# Implementation Plan: 专案内勤检索提速

**Branch**: `023-case-staff-retrieval-speedup` | **Date**: 2026-12-02 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `docs/superpowers/specs/023-case-staff-retrieval-speedup/spec.md`

## Summary

在 `skills/case-staff` 内做三件相互独立、都可单测的事：①`AGENTS.template.md` 增加「检索约定」一节（13 条路由 + 4 条规则），新专案初始化即带；②`init_case.py` 增加 `--upgrade-rules` 独立模式，把同一节**末尾追加**到存量专案的 `AGENTS.md`，幂等、可预演、留痕；③`SKILL.md` 与 `references/初始化.md` 补触发与说明。当前在用专案真实落盘一次；真栈三问补丁前后各测一次；M001 并行修正、不阻塞交付。

**技术路线：全部复用现有能力，只加胶水。** 预检/写探针/半工作区判定复用 `init_case.precheck`；变更日志追加复用 `sync_docs.CHANGELOG_HEADER` + `lib/tables.append_row`（已处理 CRLF 与表格末尾插入）；JSON 输出复用 `_write_stream`；测试复用 `InitCaseTestBase`/`call_json`/`snapshot`。生产代码净新增约 120 行，不新建模块、不新增依赖。

## Technical Context

**Language/Version**: Python 3（仅标准库；与 `skills/case-staff/scripts` 其余脚本一致，不引入第三方包）

**Primary Dependencies**: `argparse`、`os`、`re`、`json`、`sys`、`datetime`；内部依赖 `scripts/lib/tables.py`、`scripts/lib/constants.py`、`scripts/sync_docs.py`（仅惰性取 `CHANGELOG_HEADER`）

**Storage**: 文件系统 Markdown（`AGENTS.md`、`变更日志.md`），无数据库

**Testing**: `python -m unittest`；命令与门禁见 quickstart

**Target Platform**: Windows / Linux（沿用既有路径与换行处理）

**Project Type**: 技能包内的 CLI 脚本（skill package）

**Performance Goals**: 无吞吐要求；追加为 O(文件大小) 的尾部写，`AGENTS.md` 约 55→85 行

**Constraints**:

- 只改设计 §4 列出的文件；不碰 `digest.py` / `validate_case.py` / `closeout.py` / 目录清单 / 前端 / 内核；
- 模板是「检索约定」正文的唯一出处，代码里不得抄第二份（`#002-06`）；
- 变更日志表头不另定义，复用 `sync_docs.CHANGELOG_HEADER`；
- 追加只写文件尾部，原文逐字不变；不得整份重写 `AGENTS.md`；
- 不新增运行时依赖；不改变既有初始化模式的参数与输出字段含义。

**Scale/Scope**: 单个专案 1 份 `AGENTS.md`；变更日志 1 行/次；新增单测约 14 条

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪法条款 | 本计划如何满足 | 结论 |
|---|---|---|
| I. 最小化上游合并冲突 | 改动全部位于 `skills/case-staff/`（fork 自有内容），不触碰 `packages/` 与上游高频文件 | PASS |
| II. 品牌化走配置 | 不涉及品牌名/环境值 | N/A |
| III. 物理隔离优先 | 不涉及用户数据与存储边界 | N/A |
| IV. 权限下沉执行层 | 不涉及鉴权 | N/A |
| V. 侵入是「加」不是「改」 | 模板只增一节；补丁只追加文件尾部，不重写已有字节；既有初始化参数与 payload 不变 | PASS |
| 五. 质量门禁 | 受影响测试在 `skills/case-staff` 内跑；不涉及 bun/oxlint/typecheck（Python 脚本） | PASS |
| 禁止：一个 PR 混合重构与新功能 | 无重构；`_extract_section` 是新增私有函数，未搬运/改写既有逻辑 | PASS |
| 九. Implementation Discipline | 先红后绿、变异验证、真实命令与输出入报告 | PASS |

**Complexity Tracking**: 无违规项。唯一新增抽象是 `_extract_section`（约 20 行）与 `emit_upgrade`（约 25 行），均因现有代码没有对应能力；理由见 `research.md` R4 / R7。

## Project Structure

### Documentation (this feature)

```text
docs/superpowers/specs/023-case-staff-retrieval-speedup/
├── spec.md
├── plan.md                  # 本文件
├── research.md              # Phase 0：复用决策与被否方案
├── data-model.md            # Phase 1：实体、校验规则、状态转移
├── contracts/
│   └── init-case-upgrade-rules.md   # CLI 契约（参数/退出码/JSON/错误码）
├── quickstart.md            # 可运行验证步骤
└── checklists/requirements.md
```

### Source Code (repository root)

```text
skills/case-staff/
├── SKILL.md                                  # 改：何时使用 + description 触发词
├── references/初始化.md                       # 改：新增「存量工作区升级」小节
├── assets/AGENTS.template.md                  # 改：新增「检索约定」一节
├── scripts/init_case.py                       # 改：--upgrade-rules + 提取/追加/留痕
│   ├── lib/tables.py                          # 不改：复用 append_row / FENCE_RE
│   ├── lib/constants.py                       # 不改
│   └── sync_docs.py                           # 不改：惰性取 CHANGELOG_HEADER
└── scripts/tests/
    ├── test_init_case.py                      # 改：UpgradeRulesTest
    ├── test_templates.py                      # 改：AgentsRetrievalRulesTest
    └── test_package.py                        # 改：触发词与参考文档断言
```

**Structure Decision**: 本功能不新增生产模块或目录；所有生产改动落在既有 4 个文件内，测试落在既有 3 个测试文件内。契约/设计文档放本 feature 目录。

## 复用清单（用户约束：能复用不新建）

| 需要的能力 | 已有实现 | 本计划如何用 | 不新建的理由 |
|---|---|---|---|
| 项目根/可写/符号链接预检 | `init_case.precheck`（含 `probe_root_writable`） | 升级模式先用自己的两文件判定，再调用 `precheck(root, None, None, dry_run)` 复用环境检查 | 已有同一套 fail-closed 语义与错误码 |
| 半工作区判定 | `precheck` 的 `WORKSPACE_INCOMPLETE` | 升级模式保持同一错误码与文案风格 | 平台与文档已引用该错误码 |
| 项目相对路径拼接 | `init_case._project_path` | 直接调用 | 避免手写 `os.path.join(*split)` |
| JSON 单对象输出 | `init_case._write_stream` + `json.dumps` | `emit_upgrade` 调用 `_write_stream` | 编码/stream 分支已处理 |
| 变更日志表头 | `sync_docs.CHANGELOG_HEADER` | 函数内惰性 `from sync_docs import CHANGELOG_HEADER` | 常量唯一出处；避免 init 启动多付 153ms 导入 |
| 表格追加（含 CRLF） | `lib/tables.append_row` | 直接调用，插入变更日志表末尾 | 已处理 CRLF、表后正文、表头唯一性 |
| 围栏代码块识别 | `lib/tables.FENCE_RE` | `_extract_section` / `_has_section` 复用 | 不重复写围栏正则 |
| 测试工作区与快照 | `test_init_case.snapshot/call_json/InitCaseTestBase` | 新测试类继承/调用 | 零写入断言与哈希快照已就绪 |
| 模板结构断言 | `test_templates` 的读取/断行写法 | 新测试类复用 | 同一套断言风格 |

## Phase 0：Research（决策摘要，详见 research.md）

1. **R1 复用 `precheck` 而不是新写预检**：升级模式唯一新增判定是「两文件是否同时在」，其余环境检查原样复用。
2. **R2 变更日志追加走 `tables.append_row`**：已验证它保留 CRLF、在表格末尾/正文前插入，正好覆盖需求。
3. **R3 表头不复制**：惰性导入 `sync_docs.CHANGELOG_HEADER`，避免常量与 `sync_docs` 漂移；也避免 init 常规路径付 153ms 导入成本。
4. **R4 章节提取新增 `_extract_section`**：现有 `blocks.py` 只解析 `AUTO:` 托管块，无「按二级标题提取」能力；新函数约 20 行，复用 `FENCE_RE`，跳过围栏代码块，返回 `(heading_index, section_text)`。
5. **R5 换行与 BOM**：读原始字节判断首个换行；追加只用同一风格；BOM 只在原文件存在时保留，不重复写。
6. **R6 回滚**：追加前记录原始字节长度；写后回读校验；失败用 `r+b.truncate(original_size)` 回滚，不做整份重写。
7. **R7 变更日志失败策略**：文件不存在 → warning；表头缺失/重复 → warning；两种情况都不阻断补丁成功（日志是留痕，不是前置条件）。
8. **R8 参数互斥**：`--upgrade-rules` 与 `--case-name` / `--case-no` 同传 → `ARG_CONFLICT`，退出 1，零写入；`--dry-run` / `--json` / `--root` 是修饰参数，允许组合。
9. **R9 触发词落两处**：`SKILL.md` 的 description（技能匹配实际读它）与「何时使用」各补触发词，测试同时断言两处。

## Phase 1：Design（详见 data-model.md / contracts/ / quickstart.md）

### 1. 模板改动（T-001 / T-002 / T-003）

- 在 `assets/AGENTS.template.md` 的「硬边界」第 8 条之后、「编号与命名」之前插入设计 §3.1 全文。
- 不新增任何占位符；初始化原样复制该模板（`IDENTITY_TEMPLATE_FILES` 不变）。
- T-002 用例在改模板前必红；T-003 是回归钉（当前幂等行为已满足，不要求先红，变异拆掉幂等才红）。

### 2. `init_case.py` 改动（T-004 / T-005 / T-006）

**参数**：`build_parser` 增加 `--upgrade-rules`（`action="store_true"`）。

**流程**（`run_upgrade(args, today=None)`，由 `run` 在 `args.upgrade_rules` 为真时分派）：

```text
1. 冲突检查：case_name/case_no 非空 → 返回 1 + ARG_CONFLICT
2. 根目录存在且是目录（否则 ROOT_MISSING / ROOT_NOT_DIR）
   且 案件信息.md、AGENTS.md 同时存在（否则 WORKSPACE_INCOMPLETE）
   均零写入
3. 调 precheck(root, None, None, dry_run) 复用可写/符号链接检查
   有错 → 返回 1（零写入）
4. 读 AGENTS.md 原始字节；_has_section(原文) 为真 → 返回 0 + skipped
   （先判已有节：模板坏了也不该让幂等重跑失败）
5. _extract_section(读 AGENTS.template.md)
   无 → 返回 1 + TEMPLATE_SECTION_MISSING（零写入）
6. dry-run → 返回 0 + preview，零写入
7. 二进制追加：原文 + (必要时补换行) + 空行 + 章节正文（沿用换行风格，不重复 BOM）
8. 回读校验：新内容含该节且旧字节是前缀；失败 → truncate 回原长度并返回 1
9. 变更日志追加（失败只 warning）；返回 0 + changed_files
```

**新增私有函数**（均在 `init_case.py` 内，不新建模块）：

| 函数 | 职责 | 约行数 |
|---|---|---|
| `_iter_unfenced_lines(text)` | 逐行给出 `(line, in_fence)`，复用 `tables.FENCE_RE` | 10 |
| `_find_section(text, heading)` | 返回章节起止行号；无则 `None` | 10 |
| `_extract_section(text, heading)` | 返回含标题的章节文本（去掉尾部空行） | 15 |
| `_detect_newline(data)` | 首个 `\r\n` / `\n` 定风格 | 5 |
| `_append_section_bytes(data, section)` | 计算追加字节（补分隔空行、统一换行、不重复 BOM） | 15 |
| `_append_changelog(root, today)` | 惰性取表头 + `tables.append_row` + 写回；异常转 warning | 30 |
| `emit_upgrade(payload, as_json)` | 人读/JSON 输出；JSON 复用 `_write_stream` | 25 |

**payload（升级模式）**：

```json
{
  "ok": true,
  "root": "<abs>",
  "dry_run": false,
  "changed_files": ["AGENTS.md"],
  "skipped": [],
  "warnings": [],
  "errors": [],
  "preview": "<仅 dry-run 出现>"
}
```

**错误码**：`ARG_CONFLICT`、`WORKSPACE_INCOMPLETE`、`TEMPLATE_SECTION_MISSING`、`AGENTS_UNREADABLE`，均退出 1、零写入；内部异常沿用退出 2。

### 3. 文档改动（T-007）

- `SKILL.md`：description 追加「升级工作区」「补检索约定」；「何时使用」加一条 → `--upgrade-rules`。
- `references/初始化.md`：新增「存量工作区升级」小节（触发、前置、命令、幂等、dry-run、留痕、不改其他文件）。

### 4. 测试设计（TDD，详见 quickstart 的用例表）

- `test_templates.py::AgentsRetrievalRulesTest`：恰一节、位置、13 路由、4 规则、路由路径字面量、无列定义。
- `test_init_case.py::UpgradeRulesTest`：追加成功、原文前缀不变、二次 skipped、dry-run 零写入、缺前置、参数冲突、CRLF、BOM、末尾无换行、围栏内伪标题、模板缺节、变更日志一行/缺失/表头坏。
- `test_package.py::RetrievalRulesDocTest`：SKILL description 与「何时使用」含触发词；reference 含小节与命令。
- 手工：T-012 当前专案 dry-run→落盘；T-010 真栈三问；T-011 M001。

### 5. 变异验证（每条修复至少拆一次）

| 拆掉什么 | 期望变红的用例 |
|---|---|
| 删 `_has_section` 判断 | 二次执行 skipped/字节不变 |
| 删 `ARG_CONFLICT` 分支 | 参数冲突用例 |
| 追加固定用 `\n` | CRLF 用例 |
| 追加时忽略 BOM 判断 | BOM 用例 |
| 围栏内也当标题 | 围栏伪标题用例 |
| 去掉回读/截断 | 回滚用例（模拟写入后校验失败） |
| 变更日志改整份覆盖 | 变更日志保留历史行用例 |

## 落地顺序（每步都可独立验证）

1. 写 T-001/T-002 用例 → 红 → 改模板 → 绿；T-003 是回归钉（当前行为已满足，不要求先红），变异时拆掉幂等才红——报告按此口径写，不谎称先红；
2. 写 T-004/T-005/T-006 用例 → 红 → 实现 `--upgrade-rules` → 绿 → 变异；
3. 写 T-007 用例 → 红 → 改两份文档 → 绿；
4. 全量测试（T-008）+ 范围检查（T-009）；
5. 当前专案 `--dry-run` 比对正文 → 真实落盘（T-012）；
6. 同步发布资产 → 真栈三问补丁前后对照（T-010）；
7. M001 按确认闸门并行修正（T-011，不阻塞 1–6）。

## Risks & Mitigations

| 风险 | 缓解 |
|---|---|
| 提取章节时把围栏里的示例当成真标题 | `_iter_unfenced_lines` 复用 `FENCE_RE`；专用用例 |
| CRLF/BOM 文件被整份改写 | 只做二进制追加 + 回读前缀校验；用例钉住原字节前缀 |
| 变更日志表头与 `sync_docs` 漂移 | 惰性导入唯一常量；测试断言追加后表头不变 |
| 模板正文与设计 §3.1 漂移 | T-001 钉住 13 路由/4 规则与关键路径；实现时人工逐字对照设计文档（记为手工步骤，不写成单测覆盖） |
| `--upgrade-rules` 误触发初始化 | 参数互斥 + 专用用例；`run()` 在升级分支提前 return |
| 真栈指令遵循是概率性的 | T-010 独立会话、固定三问、记录实际工具序列；不达标如实报告 |

## Post-Design Constitution Re-check

重新核对后无新增违规：设计未引入新模块、新依赖、目录变更或上游文件改动；所有写入路径仍限定在项目根内，且不覆盖既有内容。
