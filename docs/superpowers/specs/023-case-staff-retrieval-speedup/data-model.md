# Data Model: 专案内勤检索提速

**Feature**: 023-case-staff-retrieval-speedup ｜ **Plan**: [plan.md](./plan.md)

本功能没有数据库。数据模型描述四类「文件内结构」：检索约定章节、存量补丁操作、升级输出、变更日志行。

## 1. 检索约定章节（RetrievalRulesSection）

**位置**：`skills/case-staff/assets/AGENTS.template.md`，二级标题。

| 字段 | 类型 | 约束 |
|---|---|---|
| `heading` | 字符串 | 精确等于 `## 检索约定`；全文（跳过围栏代码块后）恰好 1 次 |
| `intro` | 字符串 | 「回答案件问题先查下表定位到**唯一**文件，再下钻…」 |
| `route_table` | 表 | 表头精确为 `你要查 \| 先读 \| 主键`；数据行**恰好 13 行** |
| `rules` | 列表 | 恰好 4 条有序列表，编号 1–4；分别覆盖：先查表/兜底/唯一源、派生视图新鲜度、先读台账行、对象页为空不读不建 |
| `position` | 约束 | 模板中位于 `## 硬边界` 之后、`## 编号与命名` 之前 |
| `line_ending` | LF | 模板文件无 BOM、LF（沿用现有 36 份模板约定） |

**13 条路由（主键 → 先读）**：现状/盯办 → `专案协同/00-协同台账.md`；阶段 → `案件信息.md`「阶段看板」；家底 → `01-展示区/案件索引.md`；某人是谁 → 案件索引「人员速览」；某人细节 → `专案协同/06-人员与组织/02-人员档案/P0xx-姓名.md`（对象页列有路径才读）；线索 → `专案协同/04-线索流转/00-线索台账.md`；任务 → `专案协同/03-任务盯办/00-任务台账.md`；印证 → `专案协同/05-印证核实/00-印证台账.md`；研判 → `研判/00-研判索引.md`；材料 → `材料/00-材料登记表.md`；证据 → `证据/证据索引.md`；摘录 → `摘录/00-材料摘录台账.md`；文书 → `文书/00-文书登记表.md`。

**显式不含**：各台账列定义、编号分配规则、目录白名单（这些已有章节/参考文件负责）。

## 2. 存量补丁操作（WorkspacePatch）

| 字段 | 类型 | 约束 |
|---|---|---|
| `mode` | 枚举 | 固定 `upgrade-rules`；与初始化模式互斥 |
| `root` | 绝对路径 | 存在且是目录 |
| `preconditions` | 布尔 | 根目录同时存在 `案件信息.md` 与 `AGENTS.md` |
| `target` | 相对路径 | 固定 `AGENTS.md` |
| `template_source` | 相对路径 | 固定 `assets/AGENTS.template.md` |
| `section_text` | 字节 | 从模板提取；含标题；不含尾随空行；换行与原文一致 |
| `original_bytes` | 整数 | 追加前 `AGENTS.md` 的字节长度（回滚用） |
| `original_prefix` | 字节 | 写后校验「原文是新内容的前缀」 |
| `newline` | 枚举 | `\r\n` 或 `\n`；由原文首个换行决定 |
| `has_bom` | 布尔 | 原文是否以 UTF-8 BOM 开头；为真时追加不带 BOM |
| `changelog_row` | 5 元组 | 见 §4 |

### 2.1 章节检测（`_find_section`）

- 逐行扫描，维护 `in_fence`（复用 `tables.FENCE_RE`，``` 与 ~~~ 都切换）。
- 只在 `in_fence == False` 时匹配：`line.strip() == "## 检索约定"`。
- 章节结束于下一个 `in_fence == False` 且以 `## ` 开头（且不以 `### ` 开头）的行，或 EOF。
- 返回 `None` 表示不存在；存在时返回 `(start_index, end_index)`。

### 2.2 追加规则（`_append_section_bytes`）

设 `NL` 为检测到的换行（空文件默认 `\n`），`data` 为原字节：

1. `data` 为空 → 直接追加章节，不加前导空行；
2. `data` 非空且末尾不是换行 → 先补一个 `NL`；
3. 再补一个 `NL`（形成空行分隔）；
4. 追加 `section_text` 的字节（内部换行统一为 `NL`；末尾恰好一个 `NL`）；
5. 不写 BOM；不与原文既有的 BOM 重复。

### 2.3 写后校验与回滚

1. `open(path, "rb")` 读回；
2. 断言 `new_data.startswith(original_data)`；
3. 断言围栏外 `## 检索约定` 恰好一节（`_count_unfenced_sections`）；
4. 任一失败 → `open(path, "r+b").truncate(original_size)`，返回错误、退出 1。

## 3. 升级输出（PatchResult）

### 3.1 JSON payload

| 字段 | 类型 | 出现条件 | 含义 |
|---|---|---|---|
| `ok` | bool | 总是 | 是否成功（`skipped` 也算成功） |
| `root` | string | 总是 | 绝对路径（沿用现有 payload 约定） |
| `dry_run` | bool | 总是 | 是否预演 |
| `changed_files` | string[] | 总是 | 本次实际写入的项目相对路径；成功追加为 `["AGENTS.md"]` |
| `skipped` | string[] | 总是 | 已有该节时为 `["AGENTS.md"]`，否则 `[]` |
| `warnings` | string[] | 总是 | 变更日志问题等非阻断信息 |
| `errors` | string[] | 总是 | 失败原因，形如 `CODE: 说明` |
| `preview` | string | 仅 `--dry-run` | 将追加的完整正文（含标题） |

### 3.2 人读输出

- 成功追加：`已补建 AGENTS.md「检索约定」` + 变更日志结果/警告；
- `skipped`：`AGENTS.md 已有「检索约定」，未改动`；
- `dry-run`：`将追加到 AGENTS.md：` + 正文；
- 失败：stderr 逐条列 `errors`，标题为「升级失败（详见 errors）」；回滚是否
  完成由消息中的「，已回滚」/「，回滚未完成（…）」注明。

### 3.3 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功（含 dry-run、skipped） |
| 1 | 参数冲突 / 前置不满足 / 模板缺节 / 文件不可读 / 回读失败 |
| 2 | 内部异常（沿用现有约定） |

### 3.4 错误码

| 错误码 | 触发 | 写入 |
|---|---|---|
| `ARG_CONFLICT` | 同时传 `--upgrade-rules` 与 `--case-name`/`--case-no` | 零 |
| `WORKSPACE_INCOMPLETE` | 缺 `案件信息.md` 或 `AGENTS.md` | 零 |
| `TEMPLATE_SECTION_MISSING` | 模板文件缺失或找不到 `## 检索约定` | 零 |
| `AGENTS_UNREADABLE` | 读/写 `AGENTS.md` 抛 `OSError` | 零（写失败时截断回滚） |
| `ROOT_MISSING` / `ROOT_NOT_DIR` / `ROOT_NOT_WRITABLE` / `SYMLINK_OUTSIDE` | 复用 `precheck` | 零 |
| `APPEND_VERIFY_FAILED` | 回读校验失败（已回滚） | 零（净） |

## 4. 变更日志行（ChangelogRow）

**表头**：`（日期, 变更内容, 影响文件, 操作人, 备注）`，来自 `sync_docs.CHANGELOG_HEADER`。

| 列 | 值 |
|---|---|
| 日期 | 运行当天，`YYYY-MM-DD`（`run_upgrade(..., today=...)` 可注入，便于测试） |
| 变更内容 | `补建 AGENTS.md「检索约定」` |
| 影响文件 | `AGENTS.md` |
| 操作人 | `AI` |
| 备注 | `init_case.py --upgrade-rules` |

**写入规则**：

- 用 `tables.append_row(text, CHANGELOG_HEADER, row)`；表头缺失/重复 → `warnings`，不写、不失败；
- 文件不存在 → `warnings`，不创建；
- 无法导入 `sync_docs`（环境损坏）→ `warnings`，不失败；
- 第二次执行走 `skipped`，不碰日志（天然无重复）；
- 读用 `utf-8-sig`（记下是否有 BOM），写回用 `newline=""` 保留逐行结尾；原文件有 BOM 时写回恢复 BOM，保证既有行字节不变。

## 5. 状态转移

```text
[无检索约定]
  ├─ --dry-run ──────────────► [preview]（零写入，结束）
  ├─ 前置失败 ───────────────► [error]（零写入，结束）
  └─ --upgrade-rules ────────► [追加中]
                                 ├─ 回读失败 ─► [rolled_back]（截断，退出 1）
                                 └─ 成功 ────► [已追加]
                                                 └─ 变更日志失败 ─► [已追加 + warning]

[已有检索约定] ── 任意模式 ──► [skipped]（零写入，结束）
```

## 6. 不变量（测试必须钉住）

1. 追加成功后：`new_bytes[:len(old_bytes)] == old_bytes`。
2. 追加成功后：围栏外的 `## 检索约定` 恰好 1 处。
3. 第二次执行：`AGENTS.md` 与 `变更日志.md` 字节均不变，`changed_files == []`，`skipped == ["AGENTS.md"]`。
4. `--dry-run`：整棵工作区快照不变。
5. 失败路径：整棵工作区快照不变（回滚后）。
6. 变更日志：追加前后既有行的字节逐字不变；表头仍唯一匹配。
