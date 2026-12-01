# Research: 人员研判报告（收网下发版）

**Date**: 2026-12-01 ｜ **Spec**: [spec.md](./spec.md) ｜ **Plan**: [plan.md](./plan.md)

每条结论都标注证据（文件:行或实测），不靠记忆。行号以本文件落盘时的仓库状态为准。

## R1 交付形态：技能脚本 + 会话 AI，不新建服务

**Decision**: 机械层全部落进 `skills/case-staff/scripts/person_report.py`，语义判断留在会话（AI 读档案/材料后写 AI 建议区，人逐项确认）。不新建后端服务、不加 HTTP 路由、不加 DB 表。

**Rationale**:
- 与 017～019 的技能交付形态一致：AI 以工具调用方式执行 `python scripts/...`，项目内 `skills/case-staff` 是符号链接，发布走资产目录覆盖。
- 设计 §6.1 明确「脚本只做机械层（解析、校验、渲染、切片、幂等）；语义判断全部留给会话里的 AI」。

**Alternatives rejected**:
- 后端 API：需要新的权限、会话上下文与任务队列，违反「薄界面 + 厚 skill」；
- 纯提示词工作流：无法保证幂等、缺口完整性、同源渲染。

## R2 复用既有脚本库，不重写解析/写入

**Decision**: 直接 import `lib/tables.py`、`lib/blocks.py`、`lib/fingerprint.py`、`lib/fsops.py`、`lib/ids.py`、`lib/constants.py`。

**Evidence**:
- `skills/case-staff/scripts/lib/tables.py`：`require_table` 逐列相等匹配、跳过围栏代码块；
- `lib/blocks.py`：`<!-- AUTO:BEGIN/END -->` 成对、名称唯一、不许嵌套；
- `lib/fsops.py`：`atomic_write` 先写临时文件再 `os.replace`；`realpath_within` 按真实路径判越界（链接绕不过）；
- `lib/fingerprint.py`：表格数据行规范化 + sha256 前 16 位（第二刀标脏直接复用）。

**Consequence**: `check`/`render` 不新增第三方依赖；所有写盘都走原子写与项目根校验。

## R3 台账扩列：单源在 `validate_case.P_HEADER`，但列索引必须改为按名取

**Decision**: 把 `P_HEADER` 扩为 10 列：

```
P编号 | 姓名 | 别名 | 身份 | 角色/层级 | 单位/组织 | 状态 | 关联L/E | 对象页 | 备注
```

同时把 `P_ROLE` / `P_STATUS` 从位置索引改为按列名取（`P_HEADER.index(...)`）。

**Evidence**:
- `validate_case.py:80` 定义 8 列 `P_HEADER`；
- `sync_docs.py:63`、`digest.py:68` 都 `P_HEADER = validate_case.P_HEADER`，**表头本身已是单源**；
- 但 `validate_case.py:167-168` 是 `P_ROLE = P_HEADER[3]`、`P_STATUS = P_HEADER[5]`。在「姓名」后插入「别名」后，第 3 列变成「身份」、第 5 列变成「单位/组织」——不改就会把身份当角色（实测推演，见 `test_person_report` 的红用例）。
- `digest.py:205` 的「人员」汇总用 `"状态"` 字面量列名，不受位置影响。

**Alternatives rejected**:
- 把「别名」放末尾：避免索引漂移，但破坏设计稿列序与可读性；且下次再加列仍会踩同一个坑；
- 在两处再抄一份新表头：违反 `#002-06`。

## R4 目录与命名：复用既有白名单机制

**Decision**:
- `init_case.DIRECTORIES` 增加 `专案协同/06-人员与组织/02-人员档案`（MVP）与 `专案协同/07-抓捕筹备/06-单位分册`（第二刀）；
- `init_case.GITKEEP_DIRECTORIES` 为上述空目录各加 `.gitkeep`；
- `validate_case.FILE_NAME_RULES` 增加两条：
  - `专案协同/06-人员与组织/02-人员档案` → `NAME_PERSON_RE`（`^P\d{3}-.+\.md$`），自证判定 `_claims_id(name, "P")`；
  - `专案协同/07-抓捕筹备/06-单位分册` → 新正则 `^\d{4}-\d{2}-\d{2}-.+-分册\.md$`（第二刀）。
- `07-抓捕筹备` 根目录的文件只要不自称「发放版」就只查非法字符，因此 `05-人员研判报告.md` 无需新规则；`04-对象资料` 已用 `NAME_PERSON_RE`。

**Evidence**:
- `init_case.py:56-58` 目录清单；`init_case.py:104-135` `.gitkeep` 清单；
- `validate_case.py:245-261` `FILE_NAME_RULES`；`_directory_allowed` 用 `rel in init_case.DIRECTORIES` 放行（`validate_case.py:1198` 附近）；
- `validate_case.py:207-211` 既有 `NAME_PERSON_RE` / `NAME_RELEASE_RE`。

**Note**: 模板总数由 32 → 35；`tests/test_templates.py` 有**三处**要同步（LEARNINGS `#006-22` 精确集合 / `#002-06` 同一前提全部落点）：① `EXPECTED_TEMPLATES` 集合（`test_assets_contains_exactly_the_32_templates` 连同用例名）；② `ON_DEMAND_TEMPLATES` 由 7 项变 10 项，`test_templates_partition_into_25_init_and_7_on_demand` 的 7→10 断言与用例名；③ 文件头注释「32 份 / 7 份按需」。

## R5 变更日志复用项目根文件，不在 07 下新建

**Decision**: 发放版换版记录写既有根 `变更日志.md`；设计稿目录树里的 `07-抓捕筹备/变更日志.md` 视为笔误，不落地。

**Evidence**:
- `init_case.py:80` 已创建根 `("变更日志.md", "变更日志.template.md")`；
- `assets/抓捕方案.template.md` 与 `assets/抓捕对象清单.template.md` 的说明都写「追加到 `变更日志.md`」；
- 两个同名文件会产生「同一前提两处」的分叉（`#002-06`）。

## R6 Word 链路：调用两个既有技能脚本 + 薄适配层

**Decision**: `lib/word_export.py` 固定三步：

```
person_report.py render 产出 .md
  ① python <skills/md-to-word>/scripts/md_to_word.py <md> <tmp1.docx>
  ② 适配层后处理（python-docx，本仓库模块）：设 A4；所有表格单元格 → 仿宋_GB2312 四号（14pt），表头加粗居中，西文 Times New Roman → 存 <tmp2.docx>
  ③ python <skills/word-format-proofread>/scripts/docx_formatter.py format <tmp2.docx> \
       -o <tmp3.docx> --report <report.json> --title "<标题>"
  ④ os.replace(<tmp3.docx>, <与 .md 同目录同名的 .docx>)
```

**必须显式传 `-o`**：`docx_formatter.py:558-561` 在缺 `-o` 时输出 `<原名>_格式调整.docx`，直接调用会产出与「同目录同名」契约不符的文件。中间产物一律用临时名，最后 `os.replace` 落到目标名，失败时目标文件不出现（不留半成品）。

**Evidence**:
- `md_to_word.py:695-720`：表格用 `Table Grid` 样式，但字写死 `微软雅黑`、`11pt`（`base_font_name='微软雅黑'`、`run.font.name='微软雅黑'`）——不满足 FR-023；
- `docx_formatter.py:29/457-461`：`LINE_PT = 28`，页边距 `3.7/3.5/2.8/2.6cm`；`format_document` 只遍历 `doc.paragraphs`，表格单元格段落不在其中（表格不被处理，与技能说明一致）；
- 两个脚本均无 `page_width/page_height` 设置（grep 无命中）⇒ 默认模板是 Letter，必须由适配层设 A4（21×29.7cm）；
- 设计 §11.2 明确「优先在调用侧传样式参数，不 fork 上游技能」。

**Alternatives rejected**:
- 改 `md_to_word.py` 加 `--table-font`：该脚本是全局技能、且资产目录存在两份副本，改它会把定制扩散到本项目之外；
- 自己在 `person_report.py` 里用 python-docx 重建表格：等于重写 Markdown→Word 的表格能力（用户明确禁止造轮子）。

**Open risk**: 适配层需要 `python-docx`（本机已装 1.1.2，设计 §11.1 已确认）。`check`/`render` 的 Markdown 部分不依赖它；`--no-word` 可在无 python-docx 的环境下只出 Markdown。

## R7 辅助脚本定位：项目 `skills/` 相对路径 + 环境变量覆盖

**Decision**:
1. 先看环境变量 `OPENHIVE_MD_TO_WORD` / `OPENHIVE_DOCX_FORMATTER`（完整脚本路径）；
2. 否则以 `__file__` 为锚：`skills/case-staff/scripts/lib/word_export.py` → 上溯到 `skills/`，取 `skills/md-to-word/scripts/md_to_word.py` 与 `skills/word-format-proofread/scripts/docx_formatter.py`；
3. 都不存在 ⇒ 报 `WORD_HELPER_MISSING`（可读、含期望路径），不静默跳过。

**Evidence**:
- 真栈项目技能是挂在项目根的目录：实测 `D:/openhive-stack-state/workspaces/550e8400-.../4d0fe91f-.../skills/` 下有 `md-to-word/`、`archify/`；
- 内核把 `OPENHIVE_ASSETS_ROOT` 传给 AI 子进程（`packages/opencode/src/tool/shared-assets.ts:2`、`packages/opencode/test/mcp/openhive-child-env.test.ts:31`），但没必要依赖资产 UUID（`asset_c5095293-...` 会随重新发布变化）。

**Alternatives rejected**:
- 硬编码 `D:/assets/global/skills/asset_.../scripts/...`：UUID 不稳定，换机即断；
- 只在文档里让 AI 手动跑两条命令：无法满足「生成时一并导出」与单一出口。

## R8 幂等口径：Markdown 字节一致，docx 不承诺字节一致

**Decision**: `render --date YYYY-MM-DD` 时，同一输入生成的 Markdown 字节一致；`.docx` 只承诺内容与版式一致，不承诺字节一致（SC-008 的「产物」指 Markdown 源）。

**Evidence**:
- 设计 §10 写的是「同一输入重跑，除页脚生成时间外字节一致」，正文语境是 Markdown 生成物；
- `python-docx` 保存时写入 `core.xml` 的 `created/modified` 等元数据，且压缩包条目顺序/时间戳不受控；强行抹平属于额外复杂度，且不影响发放。

## R9 AI 建议确认：无新 UI，档案即界面

**Decision**: AI 在会话内逐项列出「建议/依据/推理/确认人」；用户回「确认 / 改 / 保持待确认」；AI 直接编辑档案：
- 未确认：留在「AI 建议区」，块首固定 `> 【AI 建议 · 待确认】`；
- 已确认：从 AI 建议区移入对应正式字段，并在该字段来源列记 `确认人 / 确认日期`。

渲染器只做机械判断：AI 建议区内每一条都按「待确认」渲染；正式字段有值就直接渲染。没有确认面板、没有新接口。

**Evidence**: spec Q2 答案；设计 §4.3、§6；现有文件编辑能力即会话工具。

## R10 右栏快捷动作（第二刀）：只加一行表项

**Decision**: 在 `packages/app/src/project/case-actions.ts` 的动作表末尾加：

```ts
{ dataAction: "人员研判报告", 文字: "人员研判报告", 说明: "生成收网下发的对象页与主档", 话术: "生成人员研判报告" }
```

`SessionPanel.快捷动作`（`packages/app/src/ai-session/session-panel.tsx:210`）按列表渲染，`ai-session-slot.tsx:362` 已自动传入 `案件动作列表`，因此**组件零改动**。

但**不是只加一行**，`#002-06` 的同类落点共 5 处：
1. `案件动作定义.dataAction` 的联合类型 `"收口" | "归档" | "刷新索引"`（`case-actions.ts:28`）要加 `"人员研判报告"`——不加直接 typecheck 红；
2. `case-actions.test.ts` 三处 `toEqual([...3 项])`（dataAction / 文字 / 话术）与 `说明` 的逐字数组；
3. 同文件用例名「动作条三个按钮」与 describe 文案；
4. `session-panel.test.tsx` 的 3→4 断言（按钮数量 / 文案）；
5. `case-actions.ts` 文件头注释「三句预设话术 / 三个按钮」与 `案件动作列表` 上方注释的「三个按钮」。

**Evidence**: 2026-11-30 提交 `7a23d681f1` 已把动作条收敛到右栏；动作表是唯一出处（文件头注释明确）；`case-actions.test.ts:20-42` 是逐字数组断言，改一项必须同步。

## R11 主档分节口径：只认《抓捕对象清单》的「抓捕单位」

**Decision**: 分单位章节与「单位任务对照表」只读《抓捕对象清单》AUTO 块里的「抓捕单位」列；台账「单位/组织」列不参与分节（该列语义待业务裁定，避免两套口径）。

**Evidence**:
- `validate_case.py:182-186` `ARREST_HEADER` 含「抓捕单位」；`sync_docs.py:309-345` 从台账投影出 12 列表时保留人工填的「抓捕单位」；
- 设计 §6「主档按抓捕单位分节」；spec FR-003 把「缺抓捕单位」列为阻断。

## R12 档案缺失时的渲染行为

**Decision**: `check` 把「档案缺失」列为**非阻断缺口**并给「找谁/去哪找」；`render` 仍为该对象生成对象页（身份细节全部标「待核实」），并在主档缺口节列出，不静默跳过。

**Evidence**: spec FR-004/US1 场景 8；设计 §9「档案页缺失（check 列出，AI 起草草稿，人确认后建）」；`check` 是零写入，起草是会话 AI 动作。

## R13 缺口「找谁 / 去哪找」的来源

**Decision**: 在 `lib/constants.py` 增加固定映射表 `GAP_LOOKUP`（字段 → 找谁/去哪找），渲染与 check 共用同一份；未命中时输出兜底文案「找办案人核实」。

**Evidence**: spec FR-004 要求「每项写明找谁/去哪找」，且要求可测试、可重复；把文案放常量保证同一缺口每次同一句话（幂等），也避免 AI 每次自由发挥。

## R14 测试跑法与门禁

**Decision**:
- Python：`cd skills/case-staff && timeout 300 python -m unittest discover -s scripts/tests`；
- 新增用例一律先红后绿；变异验证按项目铁律第 ④ 步；
- 第二刀前端：`cd packages/app && timeout 300 bun test --conditions=browser --preload ./happydom.ts --preload ./solid-jsx.ts src/project/case-actions.test.ts src/ai-session/session-panel.test.tsx`，另跑 `bun run typecheck` 与 `bun run lint`。

**Evidence**: 019 plan 的同一跑法；`packages/app/package.json` 的 `test:components` 脚本；根 `bun test` 被禁止（项目 CLAUDE.md）。

## R15 存量项目升级：表头是全局单源，必须有机械迁移

**Decision**: 新增 `person_report.py migrate` 子命令，把存量案件的《人员台账》8 列表头机械升级为 10 列：
- `单位` → `单位/组织`（只改表头字面量，数据行不动）；
- `姓名` 后插 `别名`、`备注` 前插 `对象页`，数据行对应位置补空单元格；
- 已是 10 列 ⇒ 记入 `skipped`（幂等）；其它表头 ⇒ 退出码 2，零写入；
- 原子写 + `--dry-run` + `--json`；不做任何语义填值。新目录（`02-人员档案/`）用既有 `init_case.py` 幂等重跑补齐，不在 `migrate` 里重复实现。

**Rationale**:
- `validate_case.py:80` 的 `P_HEADER` 是单源，`sync_docs.py:63`、`digest.py:68` 都导入它；改成 10 列后，存量 8 列台账在 `load_ledger`（`validate_case.py:396-408`）抛 `TABLE_INVALID`——**即使不使用本功能，所有案件校验都会失败**。
- `require_table` 刻意按表头逐列相等匹配。不保留双表头：两套表头＝同一前提两处（`#002-06`），且下游读取会分裂。

**Evidence**: 上述 file:line；`init_case.py` 幂等（`build_plan`/`apply_plan` 只补缺失项）。

**Alternatives rejected**:
- 让 `validate_case` 同时接受 8/10 列：双表头会长期滞留，与「不按位置猜列」的解析契约冲突；
- 让会话 AI 手工改表头：每行插单元格易错、不可测、每次写法不同。
