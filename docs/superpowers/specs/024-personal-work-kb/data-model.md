# Phase 1 · 数据模型（024-personal-work-kb）

**Date**: 2026-12-06 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

本文件定义技能在项目根创建的**全部持久结构**：目录、配置、台账、缓存、正文、页面、索引、日志、
两阶段日志。所有字段与枚举都是脚本与测试的共同契约；同一字面量只允许出现在
`scripts/lib/constants.py` 一处（`LEARNINGS #002-06`）。

---

## 1. 初始化产物（精确集合）

`init_kb.py` 在项目根创建以下内容（顺序：顶层 → 二级 → 三级；已存在的目录/文件一律保留）：

### 1.1 目录（20）

```text
工作区/
工作区/_模板/
raw/
raw/documents/
raw/documents/上级文件/
raw/documents/本人文章/
raw/documents/方案计划/
raw/documents/简报/
raw/documents/考核数据/
raw/notes/
raw/assets/
raw/_回收站/
.kb-text/
wiki/
wiki/sources/
wiki/topics/
wiki/entities/
wiki/synthesis/
wiki/synthesis/sessions/
wiki/queries/
```

### 1.2 文件（25）

| 文件 | 来源 | 说明 |
|---|---|---|
| `AGENTS.md` | `assets/AGENTS.template.md` | AI 常驻合同；首行标记 `<!-- personal-work-kb:agents:v1 -->` |
| `使用说明.md` | `assets/使用说明.template.md` | 面向民警；零技术术语 |
| `purpose.md` | `assets/purpose.template.md` | 岗位/警种、收什么、常回答什么 |
| `index.md` | `assets/index.template.md` | 由 `rebuild_index.py` 生成，初始为全零 |
| `台账.tsv` | `assets/ledger.template.tsv` | 仅表头；UTF-8、Tab 分隔 |
| `.kb-schema.md` | `assets/schema.template.md` | 机器配置（JSON 块）+ 人类说明 |
| `.kb-cache.json` | 脚本生成 | `{"version":1,"built_at":null,"files":{}}` |
| `log.md` | `assets/log.template.md` | 追加式操作日志 |
| `工作区/_模板/文章.template.md` | `assets/工作区-模板/` | 写文章骨架 |
| `工作区/_模板/方案.template.md` | 同上 | 方案骨架 |
| `工作区/_模板/简报.template.md` | 同上 | 简报骨架 |
| `.kb-text/.gitignore` | 脚本生成 | 内容 `*` + `!.gitignore`；正文缓存不进 git |
| 13 个 `.gitkeep` | 脚本生成 | 空叶子目录：5 个 raw/documents 分类、`raw/notes`、`raw/assets`、`raw/_回收站`、`wiki/sources`、`wiki/topics`、`wiki/entities`、`wiki/synthesis/sessions`、`wiki/queries` |

**不创建**：`raw/documents/<年度>/` 等年度子目录——由归档时按需创建（FR-006 任意层级）。

### 1.3 幂等与冲突

| 现状 | 行为 |
|---|---|
| 任一知识库标记存在（`.kb-schema.md` / `台账.tsv` / 带标记的 `AGENTS.md`） | 输出 `status=exists`，**零写入**，报告缺失项为 warning |
| 存在 `AGENTS.md` 但无知识库标记 | `agents_conflict`，退出 1，**零写入**，不覆盖/改名/删除 |
| 目录非空但没有任何知识库标记 | 允许初始化；已有同名目录/文件保留并列入 `kept` |
| `--project-type` 缺失或非 `private` | `not_private_project`，退出 1，零写入 |
| `--dry-run` | 只输出 `plan`，零写入 |

---

## 2. `.kb-schema.md`（机器配置 + 人类说明）

脚本只读第一个 ` ```json ` 代码块；其余内容给人看。示例：

````markdown
# 知识库配置

<!-- 本文件由 init_kb.py 生成；机器读取下方 json 块，其余为说明。 -->

```json
{
  "kb_schema_version": 1,
  "generator": "personal-work-kb",
  "generator_version": "1.0.0",
  "language": "zh-CN",
  "created_at": "2026-12-06T15:30:00+08:00",
  "project_type": "private",
  "capabilities": {
    "docx": true,
    "xlsx": true,
    "html": true,
    "pdf_metadata": true
  },
  "limits": {
    "max_file_bytes": 20971520,
    "max_unzip_bytes": 52428800,
    "max_text_chars": 2000000,
    "max_xlsx_sheets": 8,
    "max_xlsx_rows_per_sheet": 200000,
    "max_xlsx_sheet_cells": 20000000,
    "max_xlsx_workbook_cells": 40000000
  }
}
```

## 目录职责
…

## 别名表

| 别名 | 规范名 |
|---|---|
| 反诈 | 电信网络诈骗 |
| 两卡 | 电话卡、银行卡 |
````

**校验**：`kb_schema_version` 必须为 `1`；缺 json 块 / JSON 非法 / 版本不支持 ⇒ 所有脚本退出 2，
报 `schema_invalid`，不猜、不修。

**别名表**：`catalog_query.py` 读取 `## 别名表` 的 Markdown 表格；别名与规范名都参与检索；
回答中说明「按规范名『X』检索」。

---

## 3. `台账.tsv`（唯一事实源）

### 3.1 列定义（16 列，顺序固定）

| # | 列名 | 必填 | 取值 / 格式 | 说明 |
|---|---|---|---|---|
| 1 | 标题 | 是 | ≤ 80 字符 | 文件名回退时标 `需复核` |
| 2 | 类型 | 是 | `文章` / `上级文件` / `方案` / `计划` / `简报` / `考核数据` / `其他` | 目录映射，见 §3.3 |
| 3 | 来源 | 否 | `本人撰写` / `上级下发` / `收集` / 空 | 不确定留空 |
| 4 | 日期 | 否 | `YYYY-MM-DD` / 空 | 只从文件名或正文明确处取 |
| 5 | 文号 | 否 | 原文照录 / 空 | 正则命中才填，绝不生成 |
| 6 | 发文机关 | 否 | 原文照录 / 空 | v1 默认留空 + `需复核` |
| 7 | 业务条线/警种 | 否 | 见 schema `units` / 空 | 目录段命中才填 |
| 8 | 密级 | 是 | `公开` / `内部` / `秘密` / `机密` / `绝密` / `未标注` | 命中正文才填，否则 `未标注` |
| 9 | 状态 | 是 | `草稿` / `定稿` / `报送` / `归档` / `已删除` | 见 §4 |
| 10 | 存放位置 | 是 | `工作区` / `raw` / `回收站` | 见 §4 |
| 11 | 原文路径 | 是 | 项目相对、`/` 分隔 | 回收站阶段指向回收站路径 |
| 12 | 正文路径 | 否 | `.kb-text/<sha256>.txt` / 空 | PDF/图片/失败为空 |
| 13 | 摘要页 | 否 | `wiki/sources/...md` / 空 | 编译后填 |
| 14 | 消化状态 | 是 | `已登记` / `已编译` / `需复核` / `需人工处理` | 见 §4 |
| 15 | 登记时间 | 是 | `YYYY-MM-DDTHH:MM:SS+08:00` | 首次入库 |
| 16 | 更新时间 | 是 | 同上 | 任一次变更 |

> 前 14 列是设计文档 5.1 的字段；`登记时间` / `更新时间` 是为 FR-010 追加的列
> （research D5）。FR-008 只要求「包含」这 14 项，追加列不改变其语义。

### 3.2 格式约定

- UTF-8（无 BOM），首行表头，`\t` 分隔，`\n` 换行；
- 字段内**不允许** Tab 和换行：写入前把 Tab → 一个空格、`\r\n`/`\n` → 一个空格；
- 空值写空串，不写 `-`、`NULL`、`无`；
- 按表头读取，不按位置硬编码；表头必须与 §3.1 完全一致（顺序 + 名称），否则 `ledger_invalid`；
- 一行一份文档；**同一 `原文路径` 只允许一行**；同一内容哈希只允许一行（首次入库者保留）。

### 3.3 元数据推导规则（FR-009：不编造）

| 字段 | 规则 | 失败时 |
|---|---|---|
| 标题 | docx 首个非空段落（≤ 80 字）→ 否则文件名去扩展名 | 文件名回退时 `需复核` |
| 类型 | 取 `原文路径` 中 `raw/documents/` 后的第一段：`上级文件`→上级文件、`本人文章`→文章、`方案计划`→方案、`简报`→简报、`考核数据`→考核数据；其余→其他 | 其他时 `需复核` |
| 来源 | `本人文章`/`工作区` → 本人撰写；`上级文件` → 上级下发；其余 → 收集 | 空路径时留空 + `需复核` |
| 日期 | 文件名匹配 `(20\d{2})[-_.年]?(\d{1,2})[-_.月]?(\d{1,2})` 的合法日期 | 留空 + `需复核` |
| 文号 | 正文前 5000 字匹配 `[一-龥A-Za-z]{1,12}[〔\[（(]\s*20\d{2}\s*[〕\]）)]\s*\d{1,4}\s*号`，取首个 | 留空 + `需复核` |
| 发文机关 | v1 不从上下文猜 | 留空 + `需复核` |
| 业务条线/警种 | `原文路径` 的 `raw/documents/` 后第一段命中 schema `units` 列表 | 留空 + `需复核` |
| 密级 | 正文前 2000 字按 `绝密` > `机密` > `秘密` > `内部` > `公开` 顺序命中 | `未标注`，报告提醒 |
| 敏感信息 | 身份证 18 位、手机号、银行卡号正则 | 只进报告 warning，不阻断、不改台账 |

**硬规则**：`文号`、`日期`、`发文机关` 未命中时写空串并标 `需复核`；任何脚本不得生成占位值
（`无`、`未知`、`0000-00-00`、`〔〕`）。

### 3.4 读取/写入 API（`lib/tsv.py`）

- `read_ledger(root) -> {header, rows, by_path, by_sha}`；
- `append_row(root, row)`：校验列集合与枚举，拒绝重复 `原文路径`；
- `update_row(root, path, patch)`：只改指定列，自动刷新 `更新时间`；
- `remove_row(root, path)`：彻底删除时使用；
- 所有写操作返回新的完整文件字节，交给 `journal` 提交。

---

## 4. 状态与转移

### 4.1 状态机

```text
（登记 raw）        → 状态=归档,  存放位置=raw,     消化=已登记（元数据有不确定项时取更严重者 需复核）
（登记 工作区）      → 状态=草稿,  存放位置=工作区,  消化=已登记（元数据有不确定项时取更严重者 需复核）
（抽取失败/超限）    → 状态=归档/草稿（按位置）, 消化=需人工处理
（元数据不确定）     → 消化=需复核（可与已登记并存：取更严重者）
（编译成功，EXTRACTED/INFERRED） → 消化=已编译, 摘要页=<path>
（编译成功，AMBIGUOUS/UNVERIFIED） → 消化=需复核, 摘要页=<path>
（编译后源文件变更） → 消化=需复核, 摘要页保留（lint 报 stale）
（归档）             → 状态=归档, 存放位置=raw, 原文路径=新路径
（软删除）           → 状态=已删除, 存放位置=回收站, 摘要页=""（页面移入回收站）
（彻底删除）         → 台账行移除；log.md 写完整行快照
```

**`已登记` 的实际可达性**：`已登记` 是元数据全部确定时的基础态。v1 不推断发文机关
（`register_docs.py` 固定留空并标需复核，FR-009 绑定：无法确定的字段 MUST 标需复核），
故**登记后实际必为 `需复核`**，当前 v1 没有落 `已登记` 的路径；不要为了让 `已登记`
出现而放宽元数据规则。

**删除的引用处理**：两种删除都扫描 `wiki/**`，把 `[[sources/<stem>]]` 改成纯文本
`sources/<stem>（来源已删除 <日期>）`、从页面 `sources` 列表移除该项（列表空则
`confidence=UNVERIFIED`），并在正文追加一行提示。引用页 > 5 或该文档是某页唯一来源时，
执行前必须要求 `--cascade-confirm`（FR-030）；≤ 5 且非唯一则 `--yes` 即可。

**不允许的转移**：`已删除` → 直接改回 `归档`（v1 无自动恢复命令：恢复 = 人工从回收站移回 +
按 `log.md` 记录重建台账行）；`需人工处理` → `已编译`（必须先重新登记成功）。

### 4.2 `需复核` vs `需人工处理`

| 值 | 含义 | 触发 | 后续 |
|---|---|---|---|
| `需复核` | 已入库，但某些字段不可确定，或编译内容低置信度 | 元数据规则未命中；`UNVERIFIED`/`AMBIGUOUS` | 用户/ AI 补字段后重编译 |
| `需人工处理` | 正文抽取失败（损坏、加密、超限、不支持格式） | `extract_text` 返回 `ok=false` | 用户修文件/另存后重跑登记 |

失败原因写 `log.md`（路径 + 错误码 + 一句话），不写进台账（保持 14 字段稳定）。

---

## 5. `.kb-cache.json`（可重建加速层）

```json
{
  "version": 1,
  "built_at": "2026-12-06T15:40:00+08:00",
  "files": {
    "raw/documents/上级文件/2026/xxx.docx": {
      "sha256": "<64 hex>",
      "size": 123456,
      "mtime": 1765000000,
      "text_path": ".kb-text/<sha256>.txt"
    }
  }
}
```

- **不是事实源**：去重时先按 `原文路径` 查台账，再对真实文件算 SHA256；缓存不参与去重，也不省哈希；
- 删除/损坏后 `cache.py rebuild`：遍历台账每行 `原文路径`，存在的文件重新哈希，重建 `files`；
- `cache.py verify`：对比缓存与真实文件，输出 `stale` / `missing` / `orphans`；
- 软删除保留缓存条目；`cache.py verify` 将其列为 `orphans`；`cache.py rebuild`
  （只遍历 live 行）与彻底删除（purge）时清除。

---

## 6. `.kb-text/<sha256>.txt`（派生正文）

- 文件名 = 原文内容 SHA256 全 64 位小写 + `.txt`；
- 内容 = `extract_text` 的正文，UTF-8 无 BOM；表格转 TSV 行；
- 同一内容只写一次；台账 `正文路径` 指向它；
- PDF / 图片 / 音视频 / 抽取失败：不写文件，台账留空；
- `.kb-text/.gitignore` 内容：

```gitignore
*
!.gitignore
```

- 可整目录删除，`register_docs.py` 或 `cache.py rebuild` 可按台账重新抽取。

---

## 7. `wiki/` 页面

### 7.1 通用 frontmatter

所有页面必须含：`type`、`title`、`created`、`updated`、`confidence`、`sources`（数组）。
`confidence` 闭集：`EXTRACTED` / `INFERRED` / `AMBIGUOUS` / `UNVERIFIED`。

### 7.2 `wiki/sources/<YYYY-MM-DD>-<slug>.md`

```yaml
---
type: source
title: 2026 年全市反诈宣传工作方案
created: 2026-12-06
updated: 2026-12-06
confidence: EXTRACTED
sources:
  - 台账.tsv
source_path: raw/documents/方案计划/2026/xxx.docx
source_sha256: <64 hex>
doc_no: X公通〔2026〕12号
date: 2026-03-12
tags: [反诈, 宣传]
---
```

必备二级标题：`基本信息`、`核心观点`、`关键概念`、`关联`、`原文摘录`、`待核实`。
`待核实` 列出所有 `AMBIGUOUS`/`UNVERIFIED` 条目；为空时写「无」。

### 7.3 `wiki/topics/<slug>.md`

frontmatter 增加 `topic: <规范名>`；正文必备：`核心观点`、`来源`、`关键概念`、`待解问题`。
topic/entity 页的 AUTO 托管块按来源 stem 一份；来源编译与 `--update-blocks` 合并都会产生：

```markdown
<!-- AUTO:BEGIN source:<source-page-stem> -->
- 来源：[[sources/<stem>]]
- 要点：…
<!-- AUTO:END source:<source-page-stem> -->
```

`create_page.py` 只增/改托管块与 frontmatter 的 `sources`，块外人工文字不动。
`--kind source` 的输入可带 `topics[]`/`entities[]`，与摘要页在同一次 journal 里创建/更新
（FR-020 与 FR-021 的落点），不靠第二次调用补一致性。

### 7.4 `wiki/entities/<slug>.md`

frontmatter 增加 `entity_type: 单位|法规|系统|人|其他`、`aliases: []`；
正文必备：`简介`、`关键信息`、`详情`、`不同说法`。合并规则同 topic。

### 7.5 `wiki/synthesis/<主题>-<格式>.md`

frontmatter：`type: synthesis`、`derived: true`、`format: report|compare|timeline|annual|writing-reference`、
`sources: [<source-page-stem 或台账路径>]`、`confidence: INFERRED`。
`sources` 必须非空（空数组或缺键 ⇒ `sources_empty`）。
正文必备：`来源集`、`正文`、`待核实`。`来源集` 由脚本按已校验 `sources` 确定性渲染：
每项一行 `- <原样 source>`（保持输入顺序），调用方提供的「来源集」文本在空行后追加。

### 7.6 `wiki/queries/<主题>-<日期>.md`

frontmatter：`type: query`、`derived: true`、`question`、`sources`、`confidence`。
正文必备：`问题`、`回答`、`出处`。查询允许无来源（`sources: []`，FR-024），
此时 `出处` 写「无」。

### 7.7 `wiki/synthesis/sessions/<主题>-<日期>.md`

frontmatter：`type: session`、`derived: true`、`confidence: INFERRED`、`sources: [<用户提供的项目内文件>]`。
正文必备：`背景`、`核心洞见`、`关键决策与原因`、`出处`、`后续`。

### 7.8 命名

- `slug`：标题去 `\/:*?"<>|`、空白→`-`、连续 `-` 合并、截 24 字；
- 日期：台账 `日期` 优先，否则登记日期；
- 同名即同页：source 返回 `page_exists`；topic/entity 合并（有 `--update-blocks` 时只增/替换 AUTO 块与 `sources`）。

---

## 8. `index.md`（从台账生成）

```markdown
# 知识库索引

> 本文件由 rebuild_index.py 从 台账.tsv 生成，请勿手工修改。

生成时间：2026-12-06T15:40:00+08:00

## 总览
| 指标 | 数量 |
|---|---|
| 文档总数 | 0 |
| 已登记 | 0 |
| 已编译 | 0 |
| 需复核 | 0 |
| 需人工处理 | 0 |
| 已删除 | 0 |

## 按类型
## 按年度
## 按警种
## 按密级
## 最近登记（10）
## 最近编译（10）
## 待办
- 未编译：…
- 需复核：…
- 需人工处理：…
```

**计数口径**：

- v1 下登记后必为 `需复核`（见 §4.1），因此「已登记」计数通常为 0；
  它是元数据全部确定时的基础态，当前 v1 无落此状态的路径；
- 总数 = **live 行**数（定义见 §12，本节不另写口径）；另列「已删除」；
- 年度 = `日期` 的年份，空为「未标注」；
- 警种 = 空为「未标注」；
- 密级 = `未标注` 单列；
- 「最近登记/编译」按 `登记时间`/`更新时间` 倒序取 10；
- 待办最多各列 20 条，超出写「等 N 条」。

**一致性**：`lint_kb.py` 用台账按 `index.md` 自身的 `生成时间` 重新渲染，与盘上整份文本
比对；计数/条目/标题等任一不一致报 `INDEX_DRIFT`（`生成时间` 不参与判定），不自动改
（FR-034）。重建由 `rebuild_index.py` 显式执行。

---

## 9. `log.md`（追加式审计）

```markdown
# 操作日志

## 2026-12-06T15:40:00+08:00 register 成功 12 / 跳过 3 / 失败 1
- 成功：raw/documents/.../a.docx
- 跳过（已存在）：.../b.docx → 与 .../a.docx 同内容
- 失败：.../c.docx（docx_invalid：不是有效 zip）

## 2026-12-06T16:02:00+08:00 compile wiki/sources/2026-03-12-xxx.md
- 台账：已编译；索引：已更新；主题：反诈；实体：市局政治部
```

- **只追加**，不修改历史行；
- 登记 / 编译 / 归档 / 删除 / 汇编 / 结晶 / 查询页创建，以及重新登记 / 重新编译，必须追加；`rebuild_index.py` 只重建 `index.md`，不追加 `log.md`。
- 失败原因写在这里（FR-014 的可追溯来源）；
- `journal` 把「追加」当作写操作的一部分，可回滚。

---

## 10. `.kb-journal.json`（两阶段日志）

```json
{
  "version": 1,
  "state": "prepared",
  "op": "compile",
  "created_at": "2026-12-06T16:02:00+08:00",
  "entries": [
    {
      "kind": "write",
      "path": "wiki/sources/2026-03-12-xxx.md",
      "old_sha256": null,
      "new_sha256": "<64 hex>",
      "old_content_b64": null,
      "new_content_b64": "<base64 utf-8>"
    },
    {
      "kind": "move",
      "move_from": "工作区/a.docx",
      "move_to": "raw/documents/方案计划/2026/a.docx",
      "old_sha256": "<64 hex>"
    }
  ]
}
```

- 路径一律项目相对；`old_content_b64` / `new_content_b64` 只对文本文件存内容；
- 单个 journal 总大小上限 5MB；超限拒绝并报 `journal_too_large`（正常操作不会接近）；
- 应用顺序：按 `entries` 顺序；每步 `fsync`；
- 成功：状态改 `applied` → 删除 journal；
- 异常：按逆序恢复 `old_content` / 移回 `move_from` / 删除新建文件 → 删除 journal → 退出非 0；
- 启动恢复：`prepared` → 回滚；`applied` → 只删 journal；无法解析 → 退出 2 并保留文件，
  报告路径让人处理（不猜、不删）。

---

## 11. 校验规则矩阵（脚本 → 规则）

| 脚本 | 校验 | 失败码 |
|---|---|---|
| 全部脚本 | `.kb-schema.md` 存在、JSON 可解析、`kb_schema_version=1` | `schema_missing` / `schema_invalid` |
| 全部脚本 | 每个路径 `realpath` 后仍在 `--root` 内 | `path_outside_root` |
| 写脚本与查询/校验脚本 | journal 无残留（启动先 `recover`，异常态优先恢复；可能写盘） | `journal_unrecoverable` |
| `lint_kb.py` | 绝对只读：只检测 journal 残留，不 `recover`、不写任何文件 | （报 `JOURNAL_PENDING`，不退出 2） |
| `init_kb.py` | 项目类型、AGENTS 冲突、幂等标记 | `not_private_project` / `agents_conflict` / `exists` |
| `extract_text.py` | 扩展名、文件大小、解压大小、字符数、zip 结构 | `unsupported_format` / `file_too_large` / `unzip_too_large` / `text_too_large` / `docx_invalid` / `xlsx_invalid` |
| `register_docs.py` | 台账表头、列枚举、重复路径/哈希 | `ledger_invalid` / `duplicate_path` / `duplicate_hash`（后者不算错误，记为 skipped） |
| `validate_step1.py` | JSON 结构、confidence 闭集、evidence | `analysis_invalid` |
| `create_page.py` | 来源存在、摘要页不覆盖、sources 非空、journal 提交 | `source_not_found` / `page_exists` / `sources_empty` / `commit_failed` |
| `archive_doc.py` | 源在工作区、分类/年度合法、目标不冲突 | `source_not_in_workspace` / `target_exists` / `path_outside_root` / `commit_failed` |
| `delete_doc.py` | 行存在、确认旗标、影响面 | `doc_not_found` / `confirm_required` / `impact_confirmation_required` |
| `lint_kb.py` | 只读；见 §12 | 退出 0（无问题）/ 1（达到 `--fail-on`）/ 2（schema 坏、台账读不了、参数非法） |
| `catalog_query.py` | `--limit` ≤ 5、模式合法 | `bad_limit` / `bad_mode` |

---

## 12. 体检检查项（FR-033）

| code | 含义 | 级别 |
|---|---|---|
| `SCHEMA_MISSING` / `SCHEMA_INVALID` | 配置文件缺失/坏 | error |
| `DOC_MISSING` | `AGENTS.md` / `使用说明.md` 缺失 | error |
| `LEDGER_PATH_MISSING` | **live 行**的 `原文路径` 为空或在盘上不存在 | error |
| `FILE_UNREGISTERED` | `raw/`、`工作区/` 下的支持格式文件没有台账行（跳过 `raw/_回收站/`、`工作区/_模板/`） | warning |
| `DUP_HASH` | 两条 **live** 行的 `正文路径` 相同或真实文件哈希相同 | error |
| `PAGE_MISSING` | 消化=已编译但 `摘要页` 不存在 | error |
| `PAGE_UNLINKED` | 摘要页存在但台账未标已编译；或 `source_path` 指向**另一条 live 行**且本页不是其摘要页、页内 sha 也不等于该行当前文件哈希（指向归档前旧路径属正常，归档不改摘要页） | error |
| `PAGE_STALE` | 摘要页 `source_sha256` ≠ 台账当前文件哈希 | warning |
| `LINK_BROKEN` | `[[...]]` 或相对链接指向不存在页面（纯锚点/外链/行内 code 不算） | error |
| `ORPHAN_PAGE` | wiki 页没有被任何页面/台账引用 | warning |
| `INDEX_DRIFT` | `index.md` 与台账渲染结果不一致（计数/条目/标题等；`生成时间` 不参与） | warning |
| `CONFIDENCE_MISSING` | 页面 frontmatter 缺/非法 confidence | error |
| `CLASSIFICATION_MISSING` | live 行 `密级=未标注` | warning |
| `JOURNAL_PENDING` | `.kb-journal.json` 存在（上次操作未收尾）。存在 ≠ 不可解析；lint 不解析 journal | error |
| `UNPROCESSED` | **live** 行的 `需人工处理` / `需复核` 行数 | warning（只报数量与前 20 条） |

**置信度统计**（FR-033）：`data` 另带 `confidence_counts`
（`EXTRACTED` / `INFERRED` / `AMBIGUOUS` / `UNVERIFIED` 四级计数 + `missing`）与
`low_confidence_pages`（`AMBIGUOUS` / `UNVERIFIED` 页面路径，按页面扫描顺序）。
`--format text` 在 findings 之后固定输出一行
`confidence EXTRACTED=n INFERRED=n AMBIGUOUS=n UNVERIFIED=n missing=n`；
schema 失败信封同样携带已收集的统计。

**live 行**（唯一定义；登记 / 索引 / 缓存 / 体检 / 检索共用
`scripts/lib/tsv.py` 的 `is_live_row`）：`状态 != 已删除` 且 `原文路径` 不在
`raw/_回收站/` 下。路径比较先 `strip()`、反斜杠转 `/`，再按 `os.path.normcase`
比较（Windows 下 `Raw/_回收站/…` 同样不算 live）。

**路径比较**：台账与盘上路径按 `os.path.normcase` 比较（Windows 大小写不敏感）。

**schema 退出码**：`SCHEMA_MISSING` / `SCHEMA_INVALID` 仍附在 `data.findings` 中，但
`lint_kb.py` **无条件退出 2**，不受 `--fail-on` 影响；`--format text` 也先打印 findings。

**只读承诺**：`lint_kb.py` 不写任何文件；测试在运行前后对所有文件做 SHA256 快照比对。

---

## 13. 包清单（`test_package.py` 断言）

| 项 | 约束 |
|---|---|
| 文件数 | < 80 |
| 总字节 | < 2 × 1024 × 1024 |
| 必备文件 | `SKILL.md`、`LICENSE`、`NOTICE.md`、`references/` 10 份、`scripts/` 11 个 |
| `SKILL.md` frontmatter | 精确 `name` / `description` 两键；`name=个人业务知识库` |
| 禁止目录 | `deps/`、`workbench/`、`adapters/`、`platforms/`、`graph/`、`.git/`、`node_modules/` |
| 许可证 | `LICENSE` 含 MIT 全文；`NOTICE.md` 含上游仓库、commit、版本 |
| 网络 | `scripts/**/*.py` 不 import `socket` / `urllib` / `http.client` / `requests` |
| 外部命令 | 脚本不调用 `jq` / `perl` / `node` |
| 快照 | `skills/llm-wiki/` 存在时按 `docs/superpowers/specs/024-personal-work-kb/vendor-manifest.sha256` 校验；不存在则 `skipTest` 并打印原因 |
