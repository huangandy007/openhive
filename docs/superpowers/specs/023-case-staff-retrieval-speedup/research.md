# Research: 专案内勤检索提速

**Date**: 2026-12-02 ｜ **Plan**: [plan.md](./plan.md) ｜ **Spec**: [spec.md](./spec.md)

本文件只记录**会改变实现方式**的决策，以及「为什么用现有代码而不是新写」。所有结论来自仓库实读，不凭印象。

## 0. 已核实的事实（实现前的前提）

| 事实 | 证据 |
|---|---|
| 项目级 `AGENTS.md` 会自动进 system prompt | `packages/opencode/src/session/instruction.ts` 的 `instructionFiles`（`AGENTS.md` 先于 `CLAUDE.md`）；本功能不改内核 |
| 初始化已幂等、非覆盖，重复跑不碰已有 `AGENTS.md` | `scripts/init_case.py:11` 文档串；`apply_plan` 只写 `created_files` |
| 半工作区已有统一错误码 | `scripts/init_case.py:329-340`，`WORKSPACE_INCOMPLETE` |
| 已有可写性实写探针 | `scripts/init_case.py:268-300`，`probe_root_writable` |
| 变更日志表头已有唯一常量 | `scripts/sync_docs.py:66`，`CHANGELOG_HEADER` |
| 表格追加已处理 CRLF 与表后正文 | `scripts/lib/tables.py:122-166`，`append_row` |
| 围栏代码块已有识别正则 | `scripts/lib/tables.py`，`FENCE_RE` |
| `blocks.py` 只解析 `AUTO:` 托管块，没有「按二级标题提取」 | `scripts/lib/blocks.py` 仅有 `parse_blocks` / `get_block` / `replace_block` |
| 018 契约描述过 `--upgrade`，但当前代码未实现 | `grep -rn "upgrade" scripts/init_case.py scripts/tests/test_init_case.py` 无命中；契约见 `docs/superpowers/specs/018-case-staff-three-zones/contracts/init-case-cli.md` |
| 导入 `sync_docs` 约 153ms（本机实测） | `python -c "… import sync_docs"` 输出 `153 ms` |

> 018 契约中的复用组合（`precheck` + `sync_docs.CHANGELOG_HEADER` + `tables.append_row`）与本计划一致；差异只在开关名与追加语义（018 是补建清单，本轮是追加检索约定）。因此**沿用其模式，不实现 018 的 `--upgrade`**。

## R1. 预检：复用 `precheck`，不新写

**Decision**: 升级模式先自行判断 `案件信息.md` 与 `AGENTS.md` 是否同时在；随后调用 `precheck(root, None, None, dry_run)` 复用可写性、写探针、符号链接越界检查。

**Rationale**: `precheck` 已经包含平台技能挂载放行、Windows ACL 实写探针、`SYMLINK_OUTSIDE` 等 fail-closed 逻辑。新写一套必然产生第二套语义。

**Alternatives considered**:

- 完全复用 `precheck` 并在 `fresh` 模式下把错误翻译成 `WORKSPACE_INCOMPLETE`：会被 `UNRELATED_ENTRY` / `CASE_NAME_MISSING` 抢先，文案不稳定。
- 升级模式跳过预检：`AGENTS.md` 可能不可写，失败方式不可控。

## R2. 变更日志：复用 `tables.append_row`

**Decision**: 读取现有 `变更日志.md` 文本，用 `sync_docs.CHANGELOG_HEADER` 调 `tables.append_row`，再写回。

**Rationale**: `append_row` 已实现「表头唯一匹配、插入到表格末尾、表后正文保留、换行跟随最后一行（CRLF 保持）」。自己写一遍会漏掉其中至少一项。

**Alternatives considered**:

- 手工在文件末尾拼一行：会插到「表后正文」之后，破坏台账结构。
- 用 `sync_docs.run --apply`：会触发 D 表联动，远超本功能范围。

## R3. 表头常量：惰性导入 `sync_docs.CHANGELOG_HEADER`

**Decision**: 在 `_append_changelog` 内部 `from sync_docs import CHANGELOG_HEADER`。

**Rationale**: 常量唯一出处（`#002-06`）；惰性导入让常规初始化不付 153ms 的 `sync_docs`/`validate_case` 导入成本。

**Alternatives considered**:

- 在 `init_case.py` 再写一份表头：两处会漂移。
- 移到 `lib/constants.py` 并改 `sync_docs`：多改一个不在设计影响面内的文件。
- 解析 `assets/变更日志.template.md` 的表头：模板可被用户改动，且要多写解析分支。

## R4. 章节提取：新增 `_extract_section`（唯一新增抽象）

**Decision**: 在 `init_case.py` 内新增约 20 行的私有函数：按行扫描，跳过围栏代码块，精确匹配 `## 检索约定`，返回到下一个 `## `（或 EOF）之间的文本。

**Rationale**: 现有 `blocks.py` 面向 `<!-- AUTO:BEGIN -->` 托管块，没有标题级提取；跨文件复用一个不匹配的抽象比 20 行局部函数更贵。

**Alternatives considered**:

- 正则 `^## 检索约定[\s\S]*?(?=^## )`：会命中围栏内的示例，且要重复写围栏处理。
- 新建 `lib/sections.py`：只有一处调用，属于为单次使用造抽象。

## R5. 换行与 BOM

**Decision**: 读原始字节；以首个出现的 `\r\n` 判定 CRLF，否则 LF；BOM 仅在原文件存在时保留，追加内容不带 BOM。

**Rationale**: 设计 §5 明确要求「不改变原文件 BOM 状态」「追加沿用换行风格」。二进制追加是唯一不触碰既有字节的做法。

**Alternatives considered**:

- 文本模式 `open("a")`：Windows 下会把 `\n` 翻成 `\r\n`，混入既有 CRLF/LF 文件会得到混合换行。
- 统一转成 LF 再整份写回：违反「原文逐字不变」。

## R6. 回滚：记录原长度 + `truncate`

**Decision**: 写前记录原始字节数；写后读回校验「原字节是前缀 + 新内容含该节」；失败则 `open(path, "r+b").truncate(original_size)`。

**Rationale**: 设计 §5 明确不用 `os.replace` 整份替换；截断只撤销自己追加的字节。

## R7. 变更日志失败策略

**Decision**: 文件不存在、表头缺失/重复、写回失败 → 记 `warnings`，补丁仍算成功。

**Rationale**: 留痕是附随动作；`AGENTS.md` 已正确追加时，不能因为日志格式坏掉就报告失败，否则用户会重复执行。spec 只要求「文件不存在只告警」，表头坏按同类处理。

**Alternatives considered**:

- 先写日志再写 AGENTS：日志写失败会阻断核心补丁。
- 回滚 AGENTS：违背「已完成的事不倒退」，且日志不是前置条件。

## R8. 模式互斥

**Decision**: `--upgrade-rules` 与 `--case-name` / `--case-no` 同传 → `ARG_CONFLICT`、退出 1、零写入；`--root` / `--dry-run` / `--json` 允许组合。

**Rationale**: 一次调用只产生一个后果，测试矩阵与用户预期都最简单。spec FR-032 已确认。

## R9. 触发词落点

**Decision**: `SKILL.md` 的 frontmatter description 与「何时使用」都补「升级工作区」「补检索约定」；`references/初始化.md` 增加升级小节。

**Rationale**: 技能是否被唤起主要看 description；只写正文可能导致触发词不生效。两处都断言，成本只有两行。

**Alternatives considered**:

- 只改「何时使用」：满足字面需求，但真栈可能根本不会加载该技能。

## R10. 测试复用

**Decision**: 新测试类继承 `InitCaseTestBase`，用 `call_json` 断言 payload、用 `snapshot` 断言零写入、用 `read_bytes` 断言原字节前缀；模板测试沿用 `test_templates.py` 的逐行断言风格。

**Rationale**: 这些辅助已覆盖「零写入」「哈希不变」「Windows 链接」等坑，重写等于重新踩坑。

## 未决 / 交实现期确认

- 真实专案（当前使用中的案件）的路径在实施时由用户确认；`--root` 以实际为准。
- `AGENTS.md` 不可读的用例在 Windows 上难以稳定构造，实施时若无法构造，按缺口记录，不写成「已覆盖」。
- 真栈三问依赖发布资产同步与内核是否重启；实施时按既有发布流程，以实测为准。
