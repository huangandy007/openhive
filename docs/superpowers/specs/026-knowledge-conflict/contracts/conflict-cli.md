# Contract: `conflicts.py` CLI（case-staff / personal-work-kb）

**Feature**: 026-knowledge-conflict | 口径源：[conflict-definition.json](conflict-definition.json) | 存储契约：[conflict-json.md](conflict-json.md)

两个 skill 各自提供 `scripts/conflicts.py`，**不新增第三个 skill、不修改既有脚本的流程逻辑**：

```text
skills/case-staff/scripts/conflicts.py
skills/personal-work-kb/scripts/conflicts.py
skills/case-staff/scripts/lib/conflict_store.py
skills/personal-work-kb/scripts/lib/conflict_store.py
skills/<skill>/scripts/lib/conflict_definition.json   # 与源头逐字节相同的薄副本
```

调用约定遵循两个 skill 既有文档：`python scripts/conflicts.py ... --root <项目根>`（无 `python` 时用 `python3`）；仅用 Python 标准库；`scripts/**/*.py` 不得 import `socket`/`urllib`/`requests`/`http`/`client`/`ftplib`/`smtplib`，不得调用外部命令、不得联网。脚本始终在 stdout 输出 UTF-8 JSON 信封（`ensure_ascii=False`）：

```json
{ "ok": true, "code": "ok", "message": "", "data": {}, "warnings": [], "errors": [] }
```

`--json` 参数为兼容调用可接受，不改变输出格式（始终为 JSON 信封）。

## 0. 通用选项与退出码

| 选项 | 适用 | 说明 |
|---|---|---|
| `--root <DIR>` | 全部 | 项目根 / 知识库根；realpath 必须存在且为目录，否则退出 2 |
| `--project <ID>` | 全部 | 仅首次创建 `.conflicts.json` 时作为 `project`；与已有文件不一致 → `project_mismatch` 退出 1 |
| `--operator <NAME>` | resolve / 需要写日志 | 操作人标识；缺省按 `data-model.md` §5 取值 |
| `--dry-run` | 全部 | 零写：不创建/不修改 `.conflicts.json`、日志、页面、journal 状态；计算并返回将发生的结果 |
| `--json` | 全部 | 兼容标志，无额外效果 |

退出码（沿用 KB `skill-cli.md` 约定）：

| 退出码 | 含义 |
|---|---|
| 0 | 成功（含 `--dry-run`、同选择幂等 `changed=false`） |
| 1 | 业务拒绝 / 校验失败，**零写入**（输入不合法、损坏文件拒绝覆盖、项目不一致、记录不存在、已处理改选、选项非法等） |
| 2 | 用法、环境或参数错误（未知子命令/选项、未知 operation、根目录不存在、无法解析 JSON） |
| 4 | 提交/回滚失败（写盘或 journal commit 失败） |

未知异常统一输出 `code: "internal_error"`（退出 2），`message` 不含未处理栈（调试信息可入 `errors` 但不得含数据内容）。

## 1. `check` 子命令

```text
python scripts/conflicts.py check \
  --root <ROOT> --operation <KIND> \
  --input <JSON_PATH|-> [--judgments <JSON_PATH|->] \
  [--dry-run] [--project <ID>] [--operator <NAME>] [--session-id <ID>] [--json]
```

### 1.1 operation 合法值（由各自 skill 限定）

- case：`oral_entry`、`z_d`、`person_report`、`closeout_plan`、`stage_board`
- kb：`register_docs`、`create_page`

跨 skill 的操作名（如给 case 传 `register_docs`）→ 退出 2、`code: "unknown_operation"`。

### 1.2 `--input` JSON（调用方按各自 skill 的新内容构造）

```json
{
  "items": [
    {
      "anchor": { "kind": "person", "id": "P001" },
      "attribute": "状态",
      "side": {
        "path": "研判/02-综合研判/05-人员研判报告.md",
        "location": "结论",
        "quote": "张三（P001）不涉案"
      },
      "facts": {
        "身份": "群众",
        "状态": "不涉案",
        "身份证号": null,
        "金额": null,
        "时间": null,
        "文号": null
      },
      "evidence": ["Z-017", "M-023"]
    }
  ]
}
```

- `items` 必须为数组（可为空数组，此时 `compared_count=0`）；每个 item 必有非空 `anchor.kind`/`anchor.id`、非空 `attribute`、`side.path`/`side.location`/`side.quote` 非空且 `path` 为根内相对路径（不得 `..`），`evidence` 为字符串数组；`facts` 可缺省为 `{}`，非空字段用于硬冲突机械比对。
- `side`（新侧）即 `new_side`；旧侧由各自 skill 从自己的知识源解析：
  - **case**：读专案工作区 Markdown 台账、案件信息、研判索引与已定稿结论文档、材料摘录/文书登记；旧侧按权威序选取（结构化台账 > 已定稿结论文档 > 材料原文只读依据），已签发/已发放按 plan §6 裁定识别为只读，只引用不改写；
  - **kb**：读 `台账.tsv` live 行、`wiki/` 摘要/主题/实体页、必要时 `raw/` 原文；权威序 `raw/` > `wiki/` > `工作区/`；`工作区/` 草稿不作为既定结论作旧侧。
- **零 LLM、零网络**：候选生成只用标准库字符串/正则/表格解析；候选对必须带双方 `path/location/quote` 与 `evidence`；同一实体锚点可产出多条不同 `attribute` 候选；无法同时拿出双方原文与出处的不产出候选（宁漏勿扰）。

### 1.3 无 `--judgments`：仅出候选（零写）

不读判定期望、不写 `.conflicts.json`（即使文件不存在也不创建）、不输出无冲突回执。`data`：

```json
{
  "mode": "candidates",
  "dry_run": false,
  "project": "case-2026-001",
  "operation": "person_report",
  "compared_count": 12,
  "candidates": [
    {
      "candidate_id": "cp-0123456789abcdef",
      "anchor": { "kind": "person", "id": "P001" },
      "attribute": "状态",
      "mode": "semantic",
      "new_side": { "path": "…", "location": "结论", "quote": "…" },
      "old_side": { "path": "台账/人员台账.md", "location": "P001", "quote": "…" },
      "evidence": ["Z-017", "M-023"],
      "hard": null
    }
  ]
}
```

- `mode: "hard"` 的候选 `hard` 非空：`{ "type": "硬冲突", "confidence": "须处理", "reason": "…机械差异摘要…" }`，这些不需要 AI 判定。
- `mode: "semantic"` 的候选交会话 AI 按固定结构判定（见 §1.4）；`session_block` 不在此模式输出。

### 1.4 `--judgments` JSON 与校验

```json
{
  "judgments": [
    {
      "类型": "结论矛盾",
      "双方引用原文": { "本次": "张三（P001）不涉案", "已有": "P001 状态=嫌疑人" },
      "双方出处": { "本次": "研判/02-综合研判/05-人员研判报告.md#结论", "已有": "台账/人员台账.md#P001" },
      "置信度": "高"
    }
  ]
}
```

- 顶层必须为对象且恰好含 `judgments` 数组；每个判定结构须恰好含 definition `judgment.keys` 四键；`双方引用原文`/`双方出处` 均恰好含 `本次`/`已有` 两个非空字符串；`类型 ∈ {结论矛盾, 新旧替代, 重复}`；`置信度 ∈ {高, 中, 低}`。
- 逐条校验（对应 definition `judgment.reject_rules`）：双方引文（空白折叠后）必须是同一候选 `new_side.quote` / `old_side.quote` 的子串，双方出处必须等于该候选的 `path#location`；缺任一侧或匹配不到即丢弃并写入顶层 `warnings`（含下标与原因），**不生成冲突记录**。不会因单条非法使整批失败（合法条目继续）；但 `judgments` 文件本身不存在/JSON 非法/顶层形状不对 → 退出 2。
- 硬冲突由脚本从 `mode:"hard"` 候选直接生成，不受 AI 判断影响（`类型=硬冲突` 不出现在合法 judgments 中）。
- 置信映射与记录构造按 definition `judgment.semantic_type_confidence`：`重复` → `confidence: 重复`；`结论矛盾/新旧替代` 高 → `须处理`，中/低 → `建议复核`；`硬冲突` 固定 `须处理`。禁止改写 `new_side.quote`/`old_side.quote`（AI 引用只用于匹配，记录用候选原文），不生成任何结论/真伪判断。
- 同一候选被多条合法判定命中时按 `candidates` 确定性顺序取第一条；一条判定最多生成一条记录。

### 1.5 判定期持久化与输出

- 启动：读 `--root` 内 `.conflicts.json`（若存在则完整校验；损坏 → `conflicts_corrupted` 退出 1，零写并提示修复/备份）；不存在 → 按 project 规则准备创建规范空文件（`--dry-run` 不创建）。
- 对每条硬冲突/合法语义判定计算 `key`/`id`/`fingerprint`，按存储契约 §5–§6 处理：
  - 指纹命中已有「非冲突」记录 → 进入 `suppressed`（`{"candidate_id","conflict_id"}`），不进入 `conflicts`；
  - 同 `id` 已存在且 `待核实` → 不改记录，ID 进入 `existing_pending` 并同时出现在 `conflicts`（供会话闭环提示，带完整记录）；
  - 同 `id` 已存在且 `待处理` → 不重复创建，记录进入 `conflicts`；
  - 同 `id` 已存在且 `已处理`（①/②）→ 不提示、不改状态；
  - 新 `id` → 创建 `status:"待处理"` 记录，`id` 进入 `new_ids` 并出现在 `conflicts`；
  - 本次无任何新记录/无合法冲突时，仍确保创建规范空 `.conflicts.json`（若非 `dry-run`）；`file_created` 如实标记。
- 写入方式见 `conflict-json.md` §3（KB 一次 journal commit；case 单文件原子写）；`--dry-run` 不创建不写，不输出 `file_created:true`。
- `data` 形状：

```json
{
  "mode": "judged",
  "dry_run": false,
  "project": "case-2026-001",
  "operation": "person_report",
  "compared_count": 12,
  "file_created": false,
  "new_ids": ["cf-…"],
  "existing_pending": ["cf-…"],
  "suppressed": [{ "candidate_id": "cp-…", "conflict_id": "cf-…" }],
  "conflicts": [ /* 完整 ConflictRecord 列表：new + 既存待处理 + 待核实闭环 */ ],
  "session_block": "### 冲突 1 · 结论矛盾 · 须处理\n- 本次：…\n- 已有：…\n- 依据：…\n- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）",
  "receipt": "已比对：与专案台账无冲突（比对 12 个对象）"
}
```

- `conflicts` 排序确定性（`id` 升序），每条含 `id`、`type`、`confidence`、`status`、`new_side`、`old_side`、`evidence`、`resolution`（如待核实已有）；会话 AI 用 definition `messages.session_block_*` 渲染每条块，`session_block` 字段提供脚本按同一模板生成的结果以供直接展示/测试。
- `receipt`：当 `conflicts` 为空时输出固定短语——case：`已比对：与专案台账无冲突（比对 {compared_count} 个对象）`；kb：`已比对：与知识库无冲突（比对 {compared_count} 个对象）`；有冲突时 `receipt` 为 `null`（显示 `session_block`）。
- `--dry-run` 时 `session_block`/`receipt` 仍按“若真实执行会得到什么”计算并标记 `dry_run:true`，但文件零变更。
- **失败回执**：`check` 任何非 0 退出（业务拒绝/损坏/输入错/提交失败）的 `message` 均以固定短语 `本次未完成冲突比对` 开头（可附原因），调用方必须原样回执该固定短语，不阻塞原技能流程，也不输出“无冲突”回执。提交失败退出 4。

## 2. `resolve` 子命令

```text
python scripts/conflicts.py resolve \
  --root <ROOT> \
  (--id <CF_ID> [--id <CF_ID> ...] | --all-pending) \
  --choice <以新为准|以旧为准|暂存待核实|非冲突> \
  [--note <TEXT>] [--date <YYYY-MM-DD>] [--page <REL_PATH>] \
  [--dry-run] [--project <ID>] [--operator <NAME>] [--json]
```

- `--id` 可重复；与 `--all-pending` 互斥，必须且只能选一种，否则退出 2。`--choice` 必填，值取自 definition 四个选项之一，否则退出 1（`invalid_choice`）；**不设默认选项**。
- `--all-pending` 目标为当前所有未决记录：`status ∈ {待处理, 待核实}`，仅允许搭配 `--choice 以新为准`（等价「全部选①」）；其他选项搭配退出 1（`batch_choice_not_allowed`）。逐条留痕，不静默跳过；中途发现某条不可处理（如已经处理）在写盘前整体拒绝。
- 执行流程：
  1. 校验 root、项目标识、加载并校验 `.conflicts.json`（缺失 → `conflicts_not_found` 退出 1；损坏 → `conflicts_corrupted` 退出 1）；`--dry-run` 不修改。
  2. 逐条校验目标存在、状态/选择迁移合法（见 `data-model.md` §4）：
     - `待处理` + ①/②/④ → `已处理`；`待处理` + ③ → `待核实`；
     - `待核实` + ①/②/④ → `已处理`；`待核实` + ③ → 保持 `待核实`，`changed=false`（不重复写日志）；
     - `已处理` + 同 `choice` → 成功且 `changed=false`，不重复写日志；`已处理` + 不同 `choice` → `conflict_already_resolved` 退出 1，整批零写入；
     - 不存在的 `id` → `conflict_not_found` 退出 1。
  3. 生成新记录：更新 `status` 与 `resolution = {choice, date, operator, note}`（date 默认当天本地日期；note 缺省 `""`）；`待核实`+③ 不改记录。
  4. 生成日志追加内容与（仅 kb + `以新为准`）旧 wiki 页「不同说法」更新；以**一次原子提交**写 `.conflicts.json` + 日志（+ 页面）：
     - case：`.conflicts.json` + `变更日志.md` 成对提交/回滚；
     - kb：`.conflicts.json` + `log.md`（+ 页面）一次 `journal.commit`；
     - `--dry-run`：计算 `changed` 与 `would_log`（是否会追加日志），零写；`log_appended` 恒为 `false`（未实际写日志）。非 dry-run 时 `log_appended` 与 `would_log` 均为 `changed`。
  5. 原技能的权威源更新**不在本脚本执行**：① 以新为准由调用方按原技能确认清单/manifest/知识库脚本/`create_page.py` 更新（台账、已签发/发放只标注与写变更日志、知识库旧页由本脚本更新「不同说法」并标已被取代）；② 以旧为准新产物保留并标「与已有知识不一致，待澄清」不进定论；③ 暂存待核实不改任何结论、不新增线索/任务草稿；④ 非冲突只留审计与指纹。调用方在 `resolve` 成功后按原流程继续。
- 知识库 `不同说法` 页面更新规则（仅 kb、`--choice 以新为准`）：
  - 目标页：`--page` 给定（必须为根内 `wiki/` 下存在的 `.md` 相对路径；否则退出 1 `page_invalid`）或默认 `old_side.path` 当它位于 `wiki/` 下；`old_side` 为 `raw/` 或不存在 wiki 页时不做页面更新（`page_updated:null`，不写 raw、不报错）；
  - 在页面 `## 不同说法` 节内追加一条（已有该节则追加，不覆盖已有内容；无该节则按模板在 `## 待核实`/`## 待解问题` 前或文末新增该节），内容至少含：之前的说法（旧侧引文/出处）、为什么改了（备注否则默认「以新为准」原因）、依据编号（record.evidence 与冲突编号）、`已被取代（冲突 <id>，<date>）`；同一冲突编号条目已存在则不重复追加；
  - 仅做该页面局部更新，不改其它节、不改 frontmatter 无关字段；页面写入与 `.conflicts.json`、`log.md` 同一次 journal 事务。
- `data` 输出：

```json
{
  "dry_run": false,
  "changed": true,
  "choice": "以新为准",
  "date": "2026-12-15",
  "operator": "张警官",
  "resolved": [
    { "id": "cf-0123456789abcdef", "status": "已处理", "changed": true }
  ],
  "unchanged": [],
  "log_appended": true,
  "would_log": true,
  "page_updated": "wiki/entities/张三.md"
}
```

- 失败：`conflicts_not_found` / `conflicts_corrupted` / `project_mismatch` / `conflict_not_found` / `conflict_already_resolved` / `invalid_choice` / `batch_choice_not_allowed` / `page_invalid` 退出 1 且零写；提交失败 `commit_failed` 退出 4（回滚后文件保持原状）；用法错误退出 2。

## 3. 各 skill 接入点（文档步骤，不改既有脚本逻辑）

### 3.1 case-staff（A 线五个既有确认节点）

均在既有 `SKILL.md` / `references/内勤工作流.md` / `references/人员研判报告.md` 的既有小节文字内补充调用步骤，不新增二级标题、不新增 references 文件、不新增确认节点：

| operation | 节点 | 新侧 `items` 来自 | 比对/写入时机 |
|---|---|---|---|
| `oral_entry` | 口述入账 / 线索 / 任务 / 证据 / 组织 / 人员登记前入账清单末尾 | 本次拟写的 E/L/T/P/O/V 行与相关口述内容 | 出确认清单前 `check`；确认后再走原台账写入 |
| `z_d` | 材料摘录 Z 与文书登记 D（合一组；口供/笔录冲突走 Z，不新增笔录整理节点） | 本次拟写 Z 摘录与 D 文书登记项；已签发/已发放按裁定只读识别 | 登记前确认清单调用 `check`；确认后走原 Z/D 写入 |
| `person_report` | `person_report.py check` 之后、`render` 之前 | 拟生成人员研判报告结论/要点 | `check` 通过后、生成报告前调用；冲突清单附确认消息末尾 |
| `closeout_plan` | `closeout.py plan` 清单之后、人确认 `apply` 之前 | 本次收口专题产物与 `decisions.ledger` 草稿行 | 输出/确认 plan 后调用；不修改 `closeout.py` 行为 |
| `stage_board` | 阶段看板核对（`案件信息.md` 阶段表） | 拟改阶段状态/进度行 | 核对建议确认前调用；只提示不改阶段 |

- 会话拿到 `check` 候选后仅对 `mode:"semantic"` 候选按固定结构判定并再次调用 `check --judgments`；用 `data.session_block` 或按 definition 模板列出冲突；用户答复后调用 `resolve`（可批量「全部选①」无默认），再按原技能写路径执行选项动作并写日志（由 `resolve` 同步）。
- `check --dry-run` 用于预检查；脚本失败时回执固定短语「本次未完成冲突比对」，原流程继续不阻塞、不宣称无冲突。

### 3.2 personal-work-kb（B 线两个既有节点）

| operation | 节点 | 新侧 `items` 来自 | 说明 |
|---|---|---|---|
| `register_docs` | `register_docs.py` 登记/编译摘要页前确认消息 | 新登记文档/抽取文本的要点、实体与出处 | 登记确认前列出冲突；确认后按原脚本登记与编译 |
| `create_page` | `create_page.py` 整理/编译摘要/主题/实体页入口确认消息 | 待编译页面的 `sections`/正文要点 | 确认前比对既有 wiki 页；`不同说法` 由页面 sections 传入，不新造写路径 |

- `resolve --choice 以新为准` 同时更新旧 wiki 页「不同说法」并标已被取代（同一 journal 事务）；`以旧为准`/`待核实` 不写成定论，页面用既有 `待核实`/`待解问题` 节保留待核/矛盾标记（由 `create_page.py` 既有 sections 输入传入，不修改其写入逻辑）。
- `register_docs.py` / `create_page.py` 本体不嵌入冲突逻辑、不新增调用参数；`lint_kb.py` 体检悬空检查本期不做。
