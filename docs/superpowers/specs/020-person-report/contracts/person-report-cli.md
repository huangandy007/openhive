# Contract: `person_report.py` CLI

**Feature**: 020-person-report ｜ 脚本位置：`skills/case-staff/scripts/person_report.py`

命令形态与既有 `closeout.py` / `validate_case.py` 一致：`python scripts/person_report.py <子命令> --root <项目根> [--json]`。`--root` 缺省为当前目录（同 `validate_case.py:1828`），之后所有路径解析必须位于该根内（`fsops.realpath_within`）。

## 1. `check`（MVP）

零写入预检。读台账、档案、抓捕对象清单、组织架构、E 索引、L 索引；输出阻断项与缺口。

```bash
python scripts/person_report.py check --root <项目根> [--json]
```

### 输出（`--json`）

**直接沿用 `validate_case` 的载荷形状** `{ok, errors, warnings, counts}`（不新造一套报告格式）：阻断级进 `errors`；缺口级进 `warnings`，且**每条都带 `lookup`**（SC-003「找谁 / 去哪找」）。

```json
{
  "ok": false,
  "errors": [
    {"code": "ARREST_UNIT_MISSING", "file": "专案协同/07-抓捕筹备/00-抓捕对象清单.md", "line": 12, "message": "P001 缺抓捕单位"}
  ],
  "warnings": [
    {"code": "FIELD_MISSING", "file": "专案协同/06-人员与组织/02-人员档案/P001-张三.md", "line": 9, "field": "身份证号", "lookup": "找：户籍材料 M / 办案人"}
  ],
  "counts": {"errors": 1, "warnings": 3}
}
```

- `errors` 非空 ⇒ `ok=false`，`render` 必须拒绝执行：阻断类退出码 **1**；输入类（级别 2：根不存在 / 台账不可解析 / 参数错误）退出码 **2**。
- `warnings` 非空但 `errors` 为空 ⇒ 退出码 **0**（非阻断，FR-004）。

### 错误码（MVP 需要的全集）

级别列中 `1（阻断）` 与 `2` 的条目进 `errors`（只是退出码不同）；`缺口（警告）` 的条目进 `warnings`。

| code | 级别 | 含义 |
|---|---|---|
| `ROOT_MISSING` | 2 | `--root` 不存在或不是目录 |
| `LEDGER_MISSING` | 2 | 必需的台账/清单不存在 |
| `LEDGER_INVALID` | 2 | 表头不合法或内容无法解析 |
| `ARREST_UNIT_MISSING` | 1（阻断） | 抓捕对象缺「抓捕单位」 |
| `P_ID_DUPLICATE` | 1（阻断） | P 编号重复 |
| `P_NAME_AMBIGUOUS` | 1（阻断） | 重名且无别名/身份证等可区分信息 |
| `ARCHIVE_SECTION_MISSING` | 1（阻断） | 档案缺四大块之一 |
| `ARCHIVE_TABLE_INVALID` | 1（阻断） | 档案表格表头不符 |
| `ARCHIVE_ID_MISMATCH` | 1（阻断） | 档案 H1 的 P 编号与台账不一致 |
| `AI_SUGGESTION_INCOMPLETE` | 缺口（警告） | AI 建议缺要素；渲染跳过该条 |
| `FIELD_MISSING` | 缺口 | 身份/住址/家庭成员/手机号/车辆缺失 |
| `ARCHIVE_MISSING` | 缺口 | 对象无档案（非阻断） |
| `EVIDENCE_GAP` | 缺口 | 罪名要素无对应 E 证据 |
| `P_ARCHIVE_LINK_MISMATCH` | 缺口 | 台账「对象页」列的相对链接与档案实际文件名不一致 |
| `DATE_INVALID` | 2 | `render --date` 不是 `YYYY-MM-DD` 真实日历日期（入口校验，零写入） |
| `NOT_IMPLEMENTED` | 2 | `finalize` 本期只保留子命令位（见 §4），零写入 |

## 2. `render`（MVP）

生成对象页与主档；生成 Markdown 后**一并导出同名 `.docx`**（FR-026）。

```bash
python scripts/person_report.py render --root <项目根> \
  [--person P001]... [--date YYYY-MM-DD] [--no-word] \
  [--md-to-word <路径>] [--docx-formatter <路径>] [--json]
```

| 参数 | 语义 |
|---|---|
| `--root` | 项目根（缺省当前目录） |
| `--person P001` | 只重渲该对象页；可重复。不传 ⇒ 全案（对象页 + 主档） |
| `--date` | 固定生成日期，用于幂等测试；缺省当天 |
| `--no-word` | 只生成 Markdown（辅助技能缺失或排障时用） |
| `--md-to-word` / `--docx-formatter` | 覆盖辅助脚本路径（默认解析见 research R7） |
| `--json` | 机器可读回执 |

### 行为

1. 先隐式执行 `check`；有 `errors` ⇒ 退出码 1，零写入。
2. 对象页：`07-抓捕筹备/04-对象资料/P001-姓名.md`，内容见 format 契约。
3. 主档：`07-抓捕筹备/05-人员研判报告.md`，内嵌同一段对象页正文。
4. Word：每个生成的 `.md` 同目录同名出 `.docx`；字体回退记为不合规但不中断（退出码仍 0，回执里 `warnings`）。辅助脚本缺失 ⇒ `WORD_HELPER_MISSING`（退出码 2）：已写出的 `.md` 保留，目标 `.docx` 不产出；只出 Markdown 请用 `--no-word`。
5. 全部写盘用 `fsops.atomic_write`；中途异常时已写文件保留，回执列出 `written`。

### 输出（`--json`）

```json
{
  "ok": true,
  "written": ["专案协同/07-抓捕筹备/04-对象资料/P001-张三.md", "…/P001-张三.docx"],
  "skipped": [],
  "warnings": [{"code": "FONT_FALLBACK", "message": "标题回退为宋体"}]
}
```

退出码：0 成功；1 被阻断；2 输入/参数/环境错误（含 `WORD_HELPER_MISSING`）。

## 3. `migrate`（MVP，存量项目用）

只做一件事：把《人员台账》的 8 列旧表头机械升级为 10 列（见 data-model §1）。**不改语义、不填内容。**

```bash
python scripts/person_report.py migrate --root <项目根> [--dry-run] [--json]
```

| 现状 | 行为 | 退出码 |
|---|---|---|
| 已是 10 列表头 | 记入 `skipped`，不写盘 | 0 |
| 8 列旧表头 | 改表头（`单位`→`单位/组织`），数据行补 `别名`/`对象页` 两个空单元格，原子写 | 0 |
| 台账不存在 | `errors`: `LEDGER_MISSING`，零写入 | 2 |
| 其它表头 / 解析失败 | `errors` 说明，零写入 | 2 |

- 映射：`P编号 | 姓名 | 身份 | 角色/层级 | 单位 | 状态 | 关联L/E | 备注` → `P编号 | 姓名 | 别名 | 身份 | 角色/层级 | 单位/组织 | 状态 | 关联L/E | 对象页 | 备注`。
- `对象页` 留空：由 `check` 以 `P_ARCHIVE_LINK_MISMATCH` 进缺口，填链接属语义判断。
- 新增目录用 `init_case.py --root <项目根>` 幂等重跑补齐，本命令不重复实现。

## 4. `finalize`（第二刀，本期不实现）

```bash
python scripts/person_report.py finalize --root <项目根> [--unit XX单位] [--date YYYY-MM-DD]
```

冻结发放版、生成单位分册、写根 `变更日志.md`；未确认 AI 建议不阻断，保留「待确认」。细节留到第二刀规格，本期只保留子命令位与错误码 `NOT_IMPLEMENTED`（退出码 2）。

## 5. 与既有脚本的边界

- 不取代 `validate_case.py`：`check` 只做报告相关规则，命名/台账格式等仍由 `validate_case` 管。
- 不取代 `sync_docs.py`：台账 → 抓捕清单投影仍由 `sync_docs` 负责；`render` 只读投影结果。
- 不取代 `closeout.py`：收口动作与报告生成互不调用。
