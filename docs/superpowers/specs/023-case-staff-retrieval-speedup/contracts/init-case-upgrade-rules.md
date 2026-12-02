# 契约 · `init_case.py --upgrade-rules`

**版本**: 023 增量 ｜ **对应需求**: FR-013 ~ FR-023、FR-029、FR-032、T-004 ~ T-006、T-012

**总原则**: 在既有初始化命令上**只增不改**。不带 `--upgrade-rules` 时，参数、输出字段、退出码与现有行为完全不变。

---

## 1. 命令行

```text
python scripts/init_case.py [--root DIR] --upgrade-rules [--dry-run] [--json]
```

| 参数 | 行为 |
|---|---|
| `--root DIR` | 项目根，默认当前目录（既有参数，语义不变） |
| `--upgrade-rules` | **新增**。只补 `AGENTS.md` 的「检索约定」，不做目录/模板初始化 |
| `--dry-run` | 只输出将追加的正文，零写入（既有参数） |
| `--json` | 只向 stdout 打一个 JSON 对象，日志走 stderr（既有参数） |

### 1.1 互斥

| 组合 | 结果 |
|---|---|
| `--upgrade-rules` + `--case-name` / `--case-no` | `ARG_CONFLICT`，退出 1，零写入 |
| `--upgrade-rules` + `--root` / `--dry-run` / `--json` | 允许 |

不带 `--upgrade-rules` 时，`--case-name` / `--case-no` 的既有语义不变。

---

## 2. 执行顺序（固定，不跳步）

1. 参数冲突检查；
2. 根目录存在且为目录；
3. `案件信息.md` 与 `AGENTS.md` 同时存在，否则 `WORKSPACE_INCOMPLETE`；
4. 复用 `precheck(root, None, None, dry_run)`：可写性 / 写探针 / 符号链接越界；
5. 读 `AGENTS.md` 原始字节；围栏外已有该节 → `skipped`（先判已有，模板损坏不影响幂等重跑）；
6. 从 `assets/AGENTS.template.md` 提取 `## 检索约定`；缺失 → `TEMPLATE_SECTION_MISSING`；
7. `--dry-run` → 输出 `preview`，结束（零写入）；
8. 二进制追加；
9. 回读校验；失败 → 截断回滚；
10. 追加变更日志（失败只 warning）；
11. 输出 payload。

任何 1–3、5–6、8–9 的失败都在写入前或回滚后返回，**净写入为零**。

---

## 3. JSON payload

```json
{
  "ok": true,
  "root": "D:\\path\\to\\case",
  "dry_run": false,
  "changed_files": ["AGENTS.md"],
  "skipped": [],
  "warnings": [],
  "errors": []
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | boolean | 成功（含 skipped / dry-run）为 `true`；失败为 `false` |
| `root` | string | 项目根绝对路径 |
| `dry_run` | boolean | 是否为预演 |
| `changed_files` | string[] | 实际写入的项目相对路径；仅追加成功时为 `["AGENTS.md"]` |
| `skipped` | string[] | 已有该节时为 `["AGENTS.md"]` |
| `warnings` | string[] | 非阻断信息（如 `CHANGELOG_MISSING: 变更日志.md 不存在，本次未留痕`） |
| `errors` | string[] | 失败原因，`CODE: 说明` |
| `preview` | string | **仅 `--dry-run`**，将追加的完整正文 |

字段顺序不构成契约；`preview` 之外不保证有其他额外字段。

---

## 4. 错误码与退出码

| 错误码 | 退出码 | 写入 | 说明 |
|---|---|---|---|
| `ARG_CONFLICT` | 1 | 零 | 与初始化参数同传 |
| `WORKSPACE_INCOMPLETE` | 1 | 零 | 缺 `案件信息.md` 或 `AGENTS.md` |
| `TEMPLATE_SECTION_MISSING` | 1 | 零 | 模板缺失或缺节 |
| `AGENTS_UNREADABLE` | 1 | 零 | 读/写失败；写失败已截断回滚 |
| `APPEND_VERIFY_FAILED` | 1 | 零（净） | 回读校验失败，已截断 |
| `ROOT_MISSING` / `ROOT_NOT_DIR` / `ROOT_NOT_WRITABLE` / `SYMLINK_OUTSIDE` | 1 | 零 | 复用既有预检错误码 |
| `INTERNAL_ERROR` | 2 | 未保证 | 沿用现有内部异常约定 |

`ok=false` 时 `errors` 非空；`ok=true` 时 `errors=[]`。`skipped` 场景 `ok=true`、`changed_files=[]`。

---

## 5. 写入语义

1. **只追加**：`AGENTS.md` 原有字节是写入后内容的前缀，逐字不变。
2. **换行**：沿用原文件首个换行（CRLF/LF）；追加的章节内部统一为该风格。
3. **BOM**：原文件有 BOM 则保留且只保留一个；追加内容不带 BOM。
4. **分隔**：追加前保证新章节是独立二级标题（原文末尾无换行时补齐，并与前文空一行）。
5. **回读校验**：写入后读回，确认前缀不变且围栏外恰好一节；失败按原长度截断。
6. **不碰其他文件**：除 `AGENTS.md` 与 `变更日志.md` 外零改动；不跑 digest、不改台账。

---

## 6. 变更日志

成功追加后调用 `tables.append_row` 写一行：

```markdown
| 2026-12-02 | 补建 AGENTS.md「检索约定」 | AGENTS.md | AI | init_case.py --upgrade-rules |
```

- 表头常量来自 `sync_docs.CHANGELOG_HEADER`，不另定义；
- 文件不存在 / 表头缺失或重复 / 写回失败 → 只进 `warnings`，`ok` 仍为 `true`；
- `skipped` 与 `--dry-run` 不写日志。

---

## 7. 幂等与预演

| 场景 | 结果 |
|---|---|
| 第一次（无该节） | 追加一次，`changed_files=["AGENTS.md"]` |
| 第二次 | `skipped=["AGENTS.md"]`，两文件字节不变 |
| `--dry-run` | `preview` 有正文；整棵工作区快照不变 |
| 已有该节但内容不完整 | 视为已有，`skipped`，不修补（由人决定是否手工重写） |

---

## 8. 兼容性

- 既有初始化用例与 payload 字段（`created_directories` / `created_files` / `kept_files`）不变；
- 既有 `--dry-run` 语义不变；
- 新增开关不改变 `init_case.py` 的导入依赖（`sync_docs` 仅在升级路径惰性导入）。
