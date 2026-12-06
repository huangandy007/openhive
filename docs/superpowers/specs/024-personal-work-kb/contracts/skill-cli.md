# 契约 · Skill CLI（11 个脚本）

**Feature**: 024-personal-work-kb | **Spec**: [../spec.md](../spec.md) | **Data model**: [../data-model.md](../data-model.md)

本契约是 AI（`SKILL.md` 的调用方）与脚本之间唯一的接口约定。脚本内部实现可换，
但这里的**参数、stdout 结构、退出码、错误码**不可单方面改动；变更须同步改测试与 `SKILL.md`。

---

## 0. 全局约定

### 0.1 调用形态

```bash
python scripts/<name>.py --root "<项目根>" [其他参数]
```

- 命令里的 `python`：容器内为 `python3`；两者等价，`SKILL.md` 注明「`python` 不存在则用 `python3`」；
- 脚本只用 **Python 3 标准库**（3.8+），不 import 任何第三方包；
- 不联网：禁止 `socket`、`urllib`、`http.client`、`requests`、`ftplib`、`smtplib`；
- 不调用外部命令：不用 `jq` / `perl` / `node` / `git`；
- 所有输入路径先 `os.path.realpath`，结果必须落在 `--root` 的 realpath 之内，否则 `path_outside_root`；
- 所有输出路径用**项目相对路径 + `/` 分隔**（Windows 上也输出 `/`）。

### 0.2 stdout 信封

成功与业务失败都在 stdout 打**一个 JSON 对象**（UTF-8、`ensure_ascii=False`、无缩进），
stderr 只留 Python traceback（正常路径为空）。禁止在 stdout 打日志/进度。

```json
{
  "ok": true,
  "code": "ok",
  "message": "一句话中文结果",
  "data": {},
  "warnings": [{"code": "classification_unmarked", "path": "raw/...", "message": "…"}],
  "errors": []
}
```

失败：

```json
{
  "ok": false,
  "code": "agents_conflict",
  "message": "项目根已存在 AGENTS.md 且不是本技能生成",
  "data": {"path": "AGENTS.md"},
  "warnings": [],
  "errors": [{"code": "agents_conflict", "path": "AGENTS.md", "message": "…"}]
}
```

- `code` 用 snake_case；`errors[]` 每项至少 `code` + `message`，可带 `path`；
- 未知异常也必须被捕获并输出 `{"ok":false,"code":"internal_error",...}`，退出 2；
- **不得吞异常**：`except` 必须带 `as e` 并把 `str(e)` 写进 message（`LEARNINGS #006-28`）。

### 0.3 退出码

| 码 | 含义 | 何时 |
|---|---|---|
| 0 | 成功（可有 warning） | 操作完成并已提交 |
| 1 | 拒绝 / 业务规则不满足 / 未做任何写入 | 冲突、缺确认、输入不合法业务值 |
| 2 | 用法错误 / 配置坏 / 环境不满足 / 未捕获异常 | 参数缺失、schema 坏、Python 版本低 |
| 3 | 部分成功 | 批量登记中部分文件失败；已完成部分已提交并在 `data` 报告 |
| 4 | 提交失败且已回滚 | journal 应用失败、`commit_failed` |

调用方（AI）必须检查 `ok`，不能只看退出码 0。

### 0.4 通用错误码

| code | 退出 | 含义 |
|---|---|---|
| `usage_error` | 2 | 参数缺失/互斥/非法 |
| `schema_missing` | 2 | 找不到 `.kb-schema.md` |
| `schema_invalid` | 2 | JSON 块缺失/非法/版本不支持 |
| `path_outside_root` | 1 | 路径 realpath 后不在项目根内 |
| `journal_invalid` | 2 | journal 条目结构/路径不合法（内部构造错误） |
| `journal_too_large` | 2 | journal 序列化超过 5MB 上限 |
| `journal_unrecoverable` | 2 | 残留 journal 无法解析，需人工处理 |
| `internal_error` | 2 | 未捕获异常 |
| `not_private_project` | 1 | `--project-type` 非 `private` |
| `agents_conflict` | 1 | AGENTS.md 冲突 |
| `root_missing` | 1 | `--root` 不存在或不是目录（零写入） |
| `init_failed` | 1 | 初始化部分失败（已创建项保留，重跑幂等补齐） |
| `ledger_invalid` | 2 | 表头/列数/枚举不合法 |
| `commit_failed` | 4 | 写入失败，已回滚 |
| `doc_not_found` | 1 | 台账无该行 |
| `page_exists` | 1 | 目标页已存在，不覆盖 |
| `confirm_required` | 1 | 缺少 `--yes` |
| `impact_confirmation_required` | 1 | 有页面引用，需 `--cascade-confirm` |

### 0.5 启动即执行的三件事（写脚本与查询/校验脚本）

1. 解析 `--root` 的 realpath（不存在 ⇒ `root_missing` 退出 1），后续所有路径以它为界；
2. `journal.recover(root)`：有残留先回滚/收尾；不可解析 ⇒ `journal_unrecoverable`；
3. 读 `.kb-schema.md` 的 JSON 块并校验 `kb_schema_version == 1`。

**例外一**：`init_kb.py` 建库前既没有 `.kb-schema.md` 也没有 journal，因此只做第 1 步
（解析 `--root`）与幂等标记检查，不执行 `journal.recover` / schema 校验。

**例外二**：`lint_kb.py` 是运行时脚本中**唯一**的绝对只读例外——只检测 journal 残留并报
`JOURNAL_PENDING`，绝不调用 `journal.recover`，也不写任何文件。其余写脚本与
`catalog_query.py` / `validate_step1.py` 等查询/校验脚本启动都会先 `journal.recover`
（异常态优先恢复，可能写盘）。

---

## 1. `init_kb.py`（FR-001～FR-006、FR-036、FR-037、FR-040、FR-041）

```bash
python scripts/init_kb.py --root <项目根> --project-type private [--dry-run]
```

| 参数 | 必填 | 说明 |
|---|---|---|
| `--root` | 是 | 项目根（不存在则创建？**否**：必须已存在，否则 `root_missing` 退出 1） |
| `--project-type` | 是 | 仅接受 `private`；其他值 ⇒ `not_private_project`，零写入 |
| `--dry-run` | 否 | 只输出将创建/保留的清单，零写入 |

`data`：

```json
{
  "status": "created|exists|planned",
  "root": ".",
  "created": ["工作区/", "AGENTS.md", "..."],
  "kept": ["已存在的目录或文件"],
  "missing": ["chmod 失败或无法创建的项"],
  "schema_version": 1,
  "generator_version": "1.0.0",
  "degraded": false
}
```

- 能力探测失败（缺 `zipfile`/`xml`/`html.parser`）⇒ 对应 `capabilities` 为 `false`、
  `degraded=true`、warning 明说「当前仅支持 md/txt」；**不得**在报告里声称支持 docx/xlsx（FR-040）；

- `status=exists`：检测到任一知识库标记，**零写入**，退出 0，`missing` 列出缺失项作为 warning；
- `status=created`：全部创建成功；部分失败 ⇒ `ok=false`、`code=init_failed`、退出 1，但**不删除**
  已创建项（下次重跑幂等补齐）；
- **不覆盖任何已存在文件**；AGENTS.md 无标记 ⇒ 直接拒绝（`agents_conflict`），不备份不改名；
- 权限错误（如只读）写进 `missing` 并退出 1。

---

## 2. `extract_text.py`（FR-012、FR-015、FR-016）

```bash
python scripts/extract_text.py --root <项目根> --path <项目相对路径> [--no-write] [--max-chars N]
```

| 参数 | 必填 | 说明 |
|---|---|---|
| `--path` | 是 | 必须落在 `raw/` 或 `工作区/` 内 |
| `--no-write` | 否 | 只抽取，不写 `.kb-text/` |
| `--max-chars` | 否 | 覆盖上限，只允许 ≤ 2,000,000 |

`data`：

```json
{
  "path": "raw/documents/上级文件/2026/a.docx",
  "format": "docx|xlsx|html|md|txt|csv|pdf|unsupported",
  "sha256": "<64 hex>",
  "size": 123456,
  "chars": 8123,
  "text_path": ".kb-text/<sha>.txt",
  "title_hint": "关于…的通知",
  "sheets": [{"name": "Sheet1", "rows": 100, "cols": 8}],
  "truncated": false,
  "warnings": []
}
```

错误（`ok=false`，退出 1）：

| code | 触发 |
|---|---|
| `unsupported_format` | 扩展名不在白名单 |
| `file_too_large` | 原始文件 > 20MB |
| `unzip_too_large` | 解压后 > 50MB |
| `text_too_large` | 正文字符 > 2,000,000（截断并 `truncated=true` 不算错误） |
| `docx_invalid` | 非 zip / 缺 `word/document.xml` |
| `xlsx_invalid` | 非 zip / 缺 workbook |
| `pdf_metadata_only` | PDF 只返回 `format=pdf`、`chars=0`、`text_path=null`，**ok=true** |
| `encoding_failed` | 文本 UTF-8/GBK 均失败，或解码后疑为二进制（NUL / 控制字符比例 > 1%） |

- `--path` 不存在（realpath 后在根内）⇒ `usage_error` 退出 2；
- warning 码：`text_too_large`（正文超上限已截断）、`xlsx_sheets_truncated`、
  `xlsx_rows_truncated`、`xlsx_sheet_cells_truncated`、`xlsx_workbook_cells_truncated`
  （xlsx 各上限截断）；
- PDF 不抽正文（FR-015），`title_hint` 取文件名；
- 表格摘要进 `sheets`，正文取前 8 个 sheet、每表前 200,000 行，超限截断并 warning；
- 同内容已存在 `.kb-text/<sha>.txt` ⇒ 不重复写，`text_path` 照常返回；
- 写入用「临时文件 + `os.replace`」，`.kb-text` 不参与 journal（纯派生，可重建）。

---

## 3. `register_docs.py`（FR-007～FR-017）

```bash
python scripts/register_docs.py --root <项目根> (--paths <p>... | --dir <dir>) [--recursive] [--dry-run]
```

| 参数 | 必填 | 说明 |
|---|---|---|
| `--paths` | 二选一 | 1 个或多个文件路径（项目相对或绝对，须在根内） |
| `--dir` | 二选一 | 目录；默认只扫本层 |
| `--recursive` | 否 | 递归；自动跳过 `.kb-text/`、`wiki/`、`raw/_回收站/`、`工作区/_模板/`、`.opencode/`、`.git/` |
| `--dry-run` | 否 | 完成全部读取与判定，**不写任何文件**，输出将发生的变化 |

`data`：

```json
{
  "scanned": 16,
  "added": [{"path": "raw/.../a.docx", "sha256": "…", "title": "…", "digest": "需复核"}],
  "updated": [{"path": "工作区/…/b.md", "changed": ["sha256", "正文路径"]}],
  "skipped": [{"path": "raw/.../c.docx", "reason": "duplicate_hash", "same_as": "raw/.../a.docx"}],
  "failed": [{"path": "raw/.../d.docx", "code": "docx_invalid", "message": "…"}],
  "needs_review": [{"path": "raw/.../a.docx", "fields": ["日期", "文号"]}],
  "reminders": [{"path": "…", "code": "classification_unmarked"}]
}
```

规则：

- 逐文件独立；单文件失败**不回滚**其他文件（FR-014）；
- 同一 `原文路径` 再次登记：内容哈希未变 ⇒ `skipped(unchanged)`；变了 ⇒ `updated`，
  且 `消化状态=需复核`、`摘要页` 保留（lint 报 stale）；无法证明未变（PDF / 无历史 SHA /
  无缓存）⇒ `updated`；
- 同哈希不同路径 ⇒ `skipped(duplicate_hash)`，**不新增行**（FR-013）；
- 批量提交：全部文件先抽取到内存/临时区；`.kb-text` 为派生文件，先于 journal 写入；
  journal 只含台账 + `index.md` + `log.md`；提交失败整体回滚（FR-021）；
- 退出：无 `failed` ⇒ 0；有 ⇒ 3（`ok=true` 但 `errors` 非空）；
  `--dry-run` 恒 0；
- 每次运行尾部追加 `log.md` 一条摘要。

---

## 4. `rebuild_index.py`（FR-010）

```bash
python scripts/rebuild_index.py --root <项目根> [--check]
```

| 参数 | 说明 |
|---|---|
| `--check` | 只比对，不写；返回 `drift=true/false` |

`data`：`{"counts": {...}, "drift": false, "path": "index.md", "rebuilt": true}`

- 计数口径见 data-model §8；
- `--check` 退出：无漂移 0，有漂移 1（`code=index_drift`）；
- 写 `index.md` 走 journal（`op=index`）。

---

## 5. `catalog_query.py`（FR-022～FR-026 的可测部分）

```bash
python scripts/catalog_query.py --root <项目根> [--keyword K]... [--type T] [--year Y]
    [--unit U] [--classification C] [--status S] [--limit N]
    [--mode search|catalog|context|reference]
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--keyword` | 无 | 可重复；对 标题/文号/发文机关/摘要页正文 做子串匹配；`search`/`context`/`reference` 还匹配 `.kb-text` 正文（`catalog` 不读正文）（大小写不敏感） |
| `--type` | 无 | 仅接受台账枚举 |
| `--year` | 无 | 4 位年份，匹配 `日期` 前缀 |
| `--unit` | 无 | 警种精确匹配 |
| `--classification` | 无 | 密级精确匹配 |
| `--status` | `归档,草稿,报送,定稿` | 逗号分隔；`已删除` 必须显式指定才查 |
| `--limit` | 5 | 1–5；>5 ⇒ `bad_limit` 退出 2 |
| `--mode` | `search` | `catalog` 只返回元数据；`context` 额外读 `.kb-text` 前 4000 字；`reference` 最多 5 篇同类型旧文（必须先给 `--type`，不足 3 篇时给 `hint`） |

`data`：

```json
{
  "query": {"keywords": ["反诈"], "filters": {}},
  "matches": [{
    "title": "…", "type": "方案", "date": "2026-03-12", "doc_no": "…",
    "unit": "刑侦", "classification": "内部", "status": "归档",
    "source_path": "raw/...", "text_path": ".kb-text/….txt", "sha256": "…",
    "digest_page": "wiki/sources/2026-03-12-xxx.md",
    "excerpt": "…（≤200 字）", "score": 3, "matched_in": ["标题", "摘要页"]
  }],
  "total": 1,
  "truncated": false,
  "hint": "如需更多，请加 --keyword 或 --year 缩小范围"
}
```

- 无命中：`ok=true`、`code=ok`、`matches=[]`、`hint="没有找到…可换关键词或放宽条件"`，退出 0；
- **只读**：不写索引、不写缓存；
- 排序：`score` 降序 → `日期` 降序 → `标题` 升序；`score` 只由命中字段数决定（不做语义分）；
- 全文命中只做确定性扫描：每个关键词最多取 3 段、总段数 ≤ 15；不做分词、不做语义模型；
- `--mode reference` 缺 `--type` ⇒ `bad_mode` 退出 2；库内同类型不足 3 篇时返回实际条数 +
  `hint="同类旧文不足 3 篇，可放宽类型或先登记更多"`；结构与常用表述由 AI 从摘录归纳，
  脚本只给候选（FR-025）；
- 不联网、不调模型——检索层只返回候选与摘录，语义判断由 AI 完成（FR-023）。

---

## 6. `validate_step1.py`（FR-018、FR-020、FR-022）

```bash
python scripts/validate_step1.py --root <项目根> (--input <json文件> | --stdin)
```

输入 schema（AI 生成的分析结果）：

```json
{
  "mode": "compile|query|synthesis|session",
  "confidence": "EXTRACTED|INFERRED|AMBIGUOUS|UNVERIFIED",
  "sources": [{"path": "raw/...", "sha256": "…", "pages": [1, 2]}],
  "claims": [{"text": "…", "confidence": "EXTRACTED", "evidence": "原文…"}],
  "topics": [{"name": "反诈", "confidence": "INFERRED", "evidence": "…"}],
  "entities": [{"name": "市局", "type": "单位", "confidence": "EXTRACTED", "evidence": "…"}],
  "connections": [{"from": "反诈", "to": "两卡", "relation": "关联", "confidence": "INFERRED", "evidence": "…"}],
  "contradictions": [{"text": "…", "sources": ["…", "…"]}],
  "new_vs_existing": [{"topic": "…", "status": "new|extends|contradicts", "note": "…"}]
}
```

校验：

- `confidence` ∈ 闭集；`EXTRACTED` / `INFERRED` 的每条 claim/topic/entity **必须有非空 `evidence`**；
- `sources[].path` 必须存在于台账（或 `sources` 明示为 `台账.tsv`）；
- `sources[].sha256` 若给，必须与当前文件哈希一致；
- `query` 模式必须有 `question` 且 `sources` 非空；
- 未知字段允许（前向兼容），未知 `confidence` 拒绝。
- 不合法时顶层统一 `code=analysis_invalid`；逐项原因进 `errors[].code`：
  `evidence_missing` / `unknown_confidence` / `confidence_missing` / `invalid_list` / `invalid_item` /
  `mode_missing` / `mode_invalid` / `question_missing` / `sources_empty` / `source_not_found` /
  `source_sha_mismatch` / `source_sha_invalid` / `path_outside_root` / `input_invalid`。

`data`：`{"mode":"…","checked":{"claims":12,"topics":3},"errors":[],"warnings":[]}`；
不合法 ⇒ `ok=false`、`code=analysis_invalid`、退出 1。**只读**。

---

## 7. `create_page.py`（FR-018～FR-021、FR-031、FR-032、FR-035）

```bash
python scripts/create_page.py --root <项目根> --kind <source|topic|entity|synthesis|session|query>
    --input <json文件> [--update-blocks]
```

`--input` 结构（各 kind 必填项）：

| kind | 必填 | 输出目录 |
|---|---|---|
| `source` | `title`、`source_path`、`source_sha256`、`confidence`、`sections{基本信息,核心观点,关键概念,关联,原文摘录,待核实}`；可选 `topics[]` / `entities[]`（`title`、`confidence`、`block`、可选 `sections`） | `wiki/sources/`（同一次提交还会创建/更新 topic/entity 页） |
| `topic` | `title`、`confidence`、`sources[]`、`sections{核心观点,来源,关键概念,待解问题}` | `wiki/topics/` |
| `entity` | `title`、`entity_type`、`confidence`、`sources[]`、`sections{简介,关键信息,详情,不同说法}` | `wiki/entities/` |
| `synthesis` | `title`、`format`、`sources[]`、`confirm_sources: true`、`sections{来源集,正文,待核实}` | `wiki/synthesis/` |
| `session` | `title`、`sources[]`、`confirm_summary: true`、`sections{背景,核心洞见,关键决策与原因,出处,后续}` | `wiki/synthesis/sessions/` |
| `query` | `question`、`title`、`sources[]`、`sections{问题,回答,出处}` | `wiki/queries/` |

- `confidence` 闭集；`sources` 为项目相对路径或页面 stem，必须全部存在；
- `synthesis` 的 `confirm_sources` 必须为 `true`（FR-031：先确认来源集）；`session` 的
  `confirm_summary` 必须为 `true`（FR-035：保存前确认）；缺省或 `false` ⇒
  `sources_not_confirmed` / `summary_not_confirmed`，退出 1，零写入；
- `source` 页 `source_sha256` 必须等于台账当前哈希，否则 `source_stale` 退出 1；
- **不覆盖**：目标已存在 ⇒ `code=page_exists`、`data.path` 给出已有页，退出 1；
- `topic`/`entity` 的 `--update-blocks`：文件已存在时只替换/新增
  `<!-- AUTO:BEGIN source:<stem> -->…<!-- AUTO:END source:<stem> -->` 块与 frontmatter `sources`，
  块外内容不动；无该参数仍按 `page_exists` 处理；
- `--kind source` 的 `topics[]` / `entities[]` 与摘要页**同一 journal**处理：页面不存在则按
  契约小节建骨架（缺失小节留空标题），存在则只增/替换该来源的 AUTO 块与 frontmatter `sources`；
  这样 FR-020 与 FR-021 不靠第二次调用来「补一致性」；
- `synthesis` / `query` / `session` 成功时与页面**同一次 journal** 追加 `log.md`；不写台账、
  不改 `index.md`。失败路径不写任何文件；
- `synthesis` 的 `sources` 必须非空（空数组或缺键 ⇒ `sources_empty` 退出 1，零写入）；
  正文 `来源集` 的**来源列表由脚本自动生成**：按已校验 `sources` 确定性渲染，每项一行
  `- <原样 source>`，保持输入顺序；输入 `sections.来源集` 只放**补充说明**文本，
  脚本在自动列表后空一行追加——调用方不要重复列来源；
- `query` 允许 `sources: []`（FR-024：查询允许无来源）；此时正文 `出处` 写「无」是
  **调用方义务**，`create_page.py` 不自动渲染 `出处`；
- `session` 的 `sources` 必须非空且为显式传入（空数组/缺键 ⇒ `sources_not_confirmed`
  退出 1，零写入；不扫描会话历史、不自动补来源）；
- 一次提交：页面（含 topic/entity）+ 台账（`摘要页`；`消化状态`：`AMBIGUOUS`/`UNVERIFIED`
  ⇒ `需复核`，其余 ⇒ `已编译`）+ `index.md` + `log.md`，同一 journal；失败整体回滚；
- 成功 `data`：`{"status":"created|updated","path":"wiki/sources/….md","kind":"source","journal":"committed","reminders":[…]}`；
- `--kind source` 的 `data.reminders[]` 按台账该行 `密级` 给出编译前提醒（**不阻断**）：
  `秘密`/`机密`/`绝密` ⇒ `{"code":"classification_marked","message":"该文件标注为 X 级，请确认是否允许进入知识库"}`；
  `未标注` ⇒ `{"code":"classification_unmarked","message":"该文件未标注密级，请人工确认后再流转"}`；其余密级为空数组。

---

## 8. `archive_doc.py`（FR-027）

```bash
python scripts/archive_doc.py --root <项目根> --path <工作区内文件>
    [--category <上级文件|本人文章|方案计划|简报|考核数据|自定义子目录>] [--year YYYY] [--dry-run]
```

- 源必须 `存放位置=工作区`，否则 `source_not_in_workspace` 退出 1；
- 目标：`raw/documents/<category>/<year>/<basename>`；`category` 缺省按台账 `类型` 映射
  （文章→本人文章、上级文件→上级文件、方案/计划→方案计划、简报→简报、考核数据→考核数据、
  其他→其他）；自定义值只能是**单个目录名**（不含 `/`、`..`、空、Windows 保留名）；
- 年度缺省取台账 `日期` 的年份，否则当前年；目标已存在 ⇒ `target_exists`（不覆盖、不改名）；
- 移动 + 台账（`状态=归档`、`存放位置=raw`、`原文路径`、`更新时间`）+ `index.md` + `log.md` 一次提交；
- `--dry-run` 输出 `{"from":"…","to":"…"}`，零写入；
- 不动摘要页与 `.kb-text`（路径变了但 sha 没变，摘要页仍有效）。

---

## 9. `delete_doc.py`（FR-028～FR-030）

```bash
python scripts/delete_doc.py --root <项目根> --path <文件> [--purge] [--yes] [--cascade-confirm]
```

确认分两级（严格对齐 FR-030）：

1. 不带 `--yes`：只做影响面分析，`ok=false`、`code=confirm_required`，`data.impact` 列出
   「将被移动/删除的文件、引用它的页面、台账行操作」，退出 1；
2. 带 `--yes`，但**引用页 > 5** 或该文档是某页的**唯一来源**，且无 `--cascade-confirm`：
   `impact_confirmation_required`，退出 1；
3. 满足上述条件才执行；引用 ≤ 5 且非唯一来源时，`--yes` 即可。

**引用处理（软删与彻底删都做，FR-028/029 不留悬挂引用）**：

- 扫描 `wiki/**` 中 `[[sources/<stem>]]` 与 frontmatter `sources` 列表；
- 命中页里：链接替换为纯文本 `sources/<stem>（来源已删除 <YYYY-MM-DD>）`，
  从 `sources` 列表移除该项；若移除后列表为空，保留页面并把 `confidence` 降为 `UNVERIFIED`；
- 正文中追加一行 `> 来源 <stem> 已于 <日期> 删除，相关结论请复核。`（已有同类行不重复加）；
- 改写引用页时同步把 `updated` 改为当天；
- **扫描到的任一 wiki 页解析失败 ⇒ `page_invalid` 退出 1，零写入**；
- 上述改写与删除动作同一 journal。

**软删除**（默认）：

- 原文 → `raw/_回收站/<YYYYMMDD>/<原相对路径>`；
- 摘要页 → 同目录镜像路径（如 `raw/_回收站/<YYYYMMDD>/wiki/sources/….md`）；
- 台账：`状态=已删除`、`存放位置=回收站`、`原文路径=<回收站路径>`、`摘要页=""`；
- `.kb-text` 保留（可重建）；`index.md` 重建；`log.md` 追加；
- 行状态已是 `已删除` 时再次软删 ⇒ `already_deleted` 退出 1，零写入；
  `--purge` 允许对已删除行直接执行（无需先软删）。

**彻底删除**（`--purge`）：

- 删除原文、摘要页、`.kb-text/<sha>.txt`（若无其他行引用同 sha）、`.kb-cache.json` 条目；
- 已软删的行：摘要页字段已清空，须扫描 `raw/_回收站/*/wiki/sources/*.md`，按
  frontmatter `source_path`（等于本行原文路径或回收站路径）或 `source_sha256`
  （等于本行原文当前/记录哈希）认定归属后删除；解析失败的候选页跳过并记
  `summary_scan_skipped` warning，不属于本行或被其他行引用的候选页不删；
- 台账行移除；
- `log.md` 写**完整行快照**（16 列原值），保证可追溯；
- 同样执行上面的「引用处理」，**不允许**留下 `LINK_BROKEN`。

`data`：`{"mode":"soft|purge","moved":[],"removed":[],"pages":[{"path":"…","rewritten":true}],"log":"…"}`。

---

## 10. `lint_kb.py`（FR-033、FR-034）

```bash
python scripts/lint_kb.py --root <项目根> [--format json|text] [--fail-on error|warning]
```

- **只读**：不写任何文件（测试用全量 SHA256 前后比对钉住）；
- 检查项与 code 见 data-model §12；
- `data`：

```json
{
  "findings": [{"code": "PAGE_STALE", "level": "warning", "path": "wiki/sources/….md", "message": "…"}],
  "counts": {"error": 1, "warning": 4, "by_code": {"PAGE_STALE": 2}},
  "confidence_counts": {"EXTRACTED": 3, "INFERRED": 1, "AMBIGUOUS": 1, "UNVERIFIED": 1, "missing": 0},
  "low_confidence_pages": ["wiki/sources/2026-03-12-x.md"]
}
```

- 退出：无达到阈值的项 ⇒ 0；有 ⇒ 1；`--fail-on warning` 时 warning 也算失败；配置坏 ⇒ 2；
- `--format text`：一行一项 `level code path: message`；findings 之后输出一行
  `confidence EXTRACTED=… INFERRED=… AMBIGUOUS=… UNVERIFIED=… missing=…`，仍以退出码表达结果；
  配置坏时**只输出文本**（含 `code` / `message`）并以退出码 2 结束，不追加 JSON 信封；
- 早退口径：`LedgerError` / `OutsideRoot` 早退信封**省略** `confidence_counts` /
  `low_confidence_pages`（只保留已收集的 `findings` / `counts`）；schema 失败路径
  携带已收集的部分统计；
- 不自动修（FR-034）；修复只能由 `rebuild_index.py` / 重新登记 / 重新编译完成。

---

## 11. `cache.py`（FR-013 的加速层）

```bash
python scripts/cache.py --root <项目根> --action rebuild|verify|clear
```

| action | 行为 |
|---|---|
| `rebuild` | 遍历台账每行 `原文路径`（存在且非回收站），重算 sha/size/mtime/text_path，覆盖 `.kb-cache.json` |
| `verify` | 只读比对，返回 `stale` / `missing` / `orphans` 三类 |
| `clear` | 删 `.kb-cache.json`（下次按需重建） |

`data`：`{"action":"verify","entries":12,"stale":[],"missing":[],"orphans":[],"rebuilt":false}`。

- 缓存**不参与去重判定**：`register_docs.py` 总是对真实文件算哈希，缓存不省哈希；
- `rebuild` 走 journal（单文件写）。

---

## 12. AI 调用顺序（`SKILL.md` 的硬约束）

| 用户意图 | 调用序列 |
|---|---|
| 建库 | `init_kb.py` → 报结果 → 让用户填 `purpose.md` |
| 登记一批 | `register_docs.py --dir … --recursive` → 失败项逐条报告 → 不自动编译 |
| 编译某文档 | `extract_text.py` / 读 `.kb-text` → `validate_step1.py` → `create_page.py --kind source` |
| 查资料 | `catalog_query.py` → 读命中 `text_path` / 摘要页 → 回答带出处；可 `create_page.py --kind query` |
| 汇编 | `catalog_query.py` 取全集 → `create_page.py --kind synthesis` |
| 归档 | `archive_doc.py` |
| 删除 | `delete_doc.py`（先看 impact，再确认） |
| 体检 | `lint_kb.py` → 只报不改 |

任何脚本返回 `ok=false`，AI **不得**继续下一步，也不得手工改文件绕过；按错误码解释给用户。
