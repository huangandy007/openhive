# 契约 · `scripts/init_case.py`（增量）

**版本**: 018 增量（在现有契约上追加，不改变既有参数与输出字段的含义）
**对应需求**: FR-001…FR-007、FR-056…FR-060

---

## 1. 命令行

```text
python scripts/init_case.py [--root DIR] [--case-name NAME] [--case-no NO]
                            [--dry-run] [--json] [--upgrade]
```

| 参数 | 行为 |
|---|---|
| `--root` | 项目根；默认当前目录 |
| `--case-name` / `--case-no` | 仅新建（`fresh`）必填案名 |
| `--dry-run` | 只预演，零写入 |
| `--json` | 机器可解析输出 |
| `--upgrade` | **新增**。要求 `precheck` 返回 `mode == "workspace"`；只补建缺失项，不删任何东西 |

既有参数语义不变。

---

## 2. 模式判定（复用现有 `precheck`）

| 根目录状态 | mode | `--upgrade` 行为 |
|---|---|---|
| 不存在 / 空 / 只有基础项 | `fresh` | 拒绝：`UPGRADE_NOT_WORKSPACE`，退出码 1，零写入 |
| 有 `案件信息.md` + `AGENTS.md` | `workspace` | 允许升级 |
| 只有其中一个 | `workspace` | 现有 `WORKSPACE_INCOMPLETE` 错误不变 |

---

## 3. 初始化输出（`fresh` 或 `workspace` 补建）

### 3.1 成功 payload（`--json`）

```json
{
  "ok": true,
  "root": "D:\\…",
  "dry_run": false,
  "created_directories": ["00-工作区", "01-展示区", "…"],
  "created_files": ["00-工作区/README.md", "01-展示区/案件索引.md", "…"],
  "kept_files": ["案件信息.md", "…"],
  "warnings": [],
  "errors": []
}
```

`--upgrade` 额外字段：

```json
{
  "upgrade": {
    "migration_items": [
      {"path": "侦查/落地侦查", "reason": "旧布局目录：新文件请落到 侦查/01-落地侦查"}
    ],
    "changelog_line": "2026-11-29 | 升级到三区布局：补建 N 项 | 00-工作区、01-展示区、… | AI | 旧目录保留"
  }
}
```

### 3.2 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功（含 dry-run） |
| 1 | 预检失败 / 路径冲突 / 升级模式不符 |
| 2 | 内部异常 |

---

## 4. 清单相等断言

初始化后的入口集合必须精确等于：

```text
DIRECTORIES             41 项
TEMPLATE_FILES          24 项
GITKEEP_DIRECTORIES     26 项
落盘文件               = 24 + 26 = 50
```

用例（`test_init_case.py`）保持现有「集合相等」写法，只替换期望值；`00-工作区/README.md` 与 `01-展示区/案件索引.md` 必须在 `created_files` 中。

---

## 5. 幂等

- 第二次普通运行：`created_*` 为空，`kept_files` 覆盖全部 50 个文件，既有文件内容哈希不变（FR-005）；
- 第二次 `--upgrade`：`created_*` 为空，`migration_items` 与首次相同（只读判断），**不重复写变更日志**（以「同一日期 + 同一 `变更内容` 前缀」判重，FR-059）。

---

## 6. 变更日志

- 模板与表头复用现有 `assets/变更日志.template.md` 与 `sync_docs.CHANGELOG_HEADER`；
- 追加实现走 `lib/tables.append_row(text, header, row)`；
- 一行格式：`| 日期 | 升级到三区布局：补建 N 项 | 影响文件（顿号分隔，最多列 5 项 + 等） | AI | 旧目录保留、未自动迁移 |`；
- `--dry-run` 不写日志，只在 payload 的 `changelog_line` 里给出将写内容。

---

## 7. 迁移项判定（只读）

以下旧路径存在时进入 `migration_items`（FR-058）：

| 旧路径 | 建议 |
|---|---|
| `侦查/落地侦查` | 新文件落 `侦查/01-落地侦查`；旧目录保留封存 |
| `侦查/收网抓捕` | 新文件落 `侦查/02-收网抓捕` |
| `侦查/收网抓捕/04-案后处理` | 新文件落 `侦查/02-收网抓捕/02-案后处理`（随父目录改名） |
| `侦查/询问讯问` | 新文件落 `侦查/03-询问讯问` |
| `侦查/沟通对接` | 新文件落 `侦查/04-沟通对接` |
| `侦查/收网抓捕/02-现场笔录` | 不再新建；内容按材料走上传口 |
| `侦查/收网抓捕/03-扣押移交` | 不再新建；内容按材料走上传口 |

**不移动、不删除、不改名**任何旧路径。
