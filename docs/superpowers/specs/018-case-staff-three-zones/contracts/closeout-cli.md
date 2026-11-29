# 契约 · `scripts/closeout.py`（新增）

**对应需求**: FR-026…FR-037（显式触发）、FR-012、FR-030、FR-032
**定位**: 只做收口的**机械层**。语义判断（去向选择、合并判断、收口单措辞）由 AI 在会话内完成，本脚本不实现分类器。

---

## 1. 子命令

```text
python scripts/closeout.py plan  --root DIR --session NAME
                                 [--decisions FILE] [--date YYYY-MM-DD] [--json]

python scripts/closeout.py apply --root DIR --manifest FILE --confirm
                                 [--confirm-delete PATH …] [--date YYYY-MM-DD] [--json]
```

| 子命令 | 写盘 | 退出码 |
|---|---|---|
| `plan` | **零写入** | 0 成功；2 输入/结构错误 |
| `apply` | 六动作 + 收口单 + 索引 + 校验 | 0 全部完成；2 任一步失败；1 预检失败（快照变了 / 未确认 / 删除未确认） |

---

## 2. `plan`

### 2.1 输入

| 输入 | 说明 |
|---|---|
| `--session` | `00-工作区/` 下一级目录名；必须存在 |
| `--decisions` | AI 产出的决策 JSON（`{items:[...], topic:{...}}`，无 `snapshot`）；缺省时按「会话内全部文件 → 自动列候选，处置默认 `留草稿`」生成草稿清单，供人补全 |
| `--date` | 基准日；默认今天 |

### 2.2 输出（`--json`）

```json
{
  "ok": true,
  "manifest": { "version": 1, "...": "见 data-model §6" },
  "checklist_markdown": "## 归档清单 · …",
  "warnings": ["疑似原始材料：旧流水.xlsx（请走上传口，未搬动）"],
  "errors": []
}
```

### 2.3 校验（结构，不判语义）

| 代码 | 条件 |
|---|---|
| `SESSION_MISSING` | `00-工作区/<session>` 不存在或不是目录 |
| `ITEM_FIELDS_MISSING` | 任一条目四字段不全 |
| `DISPOSAL_INVALID` | 处置不是三值之一 |
| `TARGET_MISSING` | `处置=归档` 但去向目录不存在 |
| `NO_TOPIC_TARGET` | 无同名 A 专题却给了目录去向 |
| `TARGET_DUPLICATE` | 两个条目落到同一「去向 + 成为」 |
| `MATERIAL_SUSPECT` | 数据类扩展名文件被标记为归档/删除（只允许留草稿）→ error；若 AI 给的是留草稿则不报 |

### 2.4 零写入证据

`plan` 执行前后，对 `00-工作区/<session>` 子树做「路径 + sha256」快照比对；不一致属于实现 bug，用例必须钉住。

---

## 3. `apply`

### 3.1 前置检查（全部通过才动第一下）

| 检查 | 失败码 |
|---|---|
| `--confirm` 存在 | `NOT_CONFIRMED` |
| manifest `version == 1` | `MANIFEST_VERSION` |
| 快照与当前工作区一致 | `WORKSPACE_CHANGED` |
| 所有 `disposal=删除` 都在 `--confirm-delete` 中 | `DELETE_NOT_CONFIRMED` |
| 条目结构复检（同 `plan`） | 同 `plan` |

任一失败：**零写入**，退出码 1。

### 3.2 六动作（顺序固定，不可交换）

| 序 | 动作 | 实现要点 |
|---|---|---|
| 1 | 归位 | 文件 `os.replace`；目录整体 `shutil.move`；目标已存在 → `TARGET_EXISTS` 失败 |
| 2 | 编号 | 需新编号时 `ids.allocate_id(prefix, read_text)`；编号与主题写入 manifest 的执行记录 |
| 3 | 台账草稿 | `tables.append_row` 追加到 A/L/E/T 台账；状态只取受控值 |
| 4 | A 速览与修订 | 重写 A 文件「速览」块；追加修订记录行；不修改已有结论文字 |
| 5 | 收口单 | 追加 `## 收口` 块到 `专案协同/01-每日动态/<date>-每日动态.md`（文件不存在则按模板建） |
| 6 | 索引与校验 | 调 `digest.run`；调 `validate_case`（warning 不阻断） |

### 3.3 失败输出

```json
{
  "ok": false,
  "done": ["归位（3 项）", "编号（A001）"],
  "pending": ["台账草稿", "A 速览与修订", "收口单", "索引与校验"],
  "failed": {"step": "台账草稿", "code": "LEDGER_ROW_INVALID", "message": "…"},
  "errors": [{"code": "…", "file": "…", "line": 0, "message": "…"}]
}
```

- 不做自动回滚（避免二次破坏）；已完成的动作在 `变更日志.md`？**否**——收口失败不写变更日志，只输出状态；
- 人可据 `done` 手工续做，或修正后用同一 manifest 重跑 `apply`（幂等）。

### 3.4 幂等

| 动作 | 幂等判据 |
|---|---|
| 归位 | 源不存在且目标存在且哈希 == manifest 快照 ⇒ 视为已完成 |
| 编号 | 台账已有同编号 + 同主题行 ⇒ 跳过 |
| 台账草稿 | 同编号 + 同内容行已存在 ⇒ 跳过 |
| A 速览/修订 | 同日 + 同摘要的修订行已存在 ⇒ 跳过 |
| 收口单 | 同日 + 同 `会话文件夹` 的 `## 收口` 块已存在 ⇒ 跳过 |
| 索引 | 整份重生，天然幂等 |

**断言**：同一 manifest 连续 `apply` 两次，第二次 `done` 全部命中「已完成」，台账行数不增。

---

## 4. 收口单生成（第 5 动作）

- 五问内容来自 manifest 的 `summary` 字段（AI 写，`plan` 原样带入）：
  ```json
  "summary": {
    "did": "…", "got": "…", "missing": ["…"], "decisions": ["…"], "next": "…"
  }
  ```
- 脚本只做格式拼装与固定两行（`会话文件夹`、`留草稿`），不生成语义内容；
- `summary` 缺失 ⇒ `SUMMARY_MISSING`，`plan` 即报错，不让 `apply` 到第 5 步才失败。

---

## 5. 与其它脚本的关系

| 脚本 | 关系 |
|---|---|
| `init_case` | 无直接调用 |
| `validate_case` | `apply` 第 6 步调用；台账读取复用 `load_ledger` |
| `digest` | `apply` 第 6 步调用 `run(args)`；原子写复用 `lib/fsops` |
| `sync_docs` | 不调用；材料类移动由 AI 调平台 `move_material`，不在此脚本 |

**硬边界**: `closeout.py` 不得写入 `材料/` 下任何路径；遇到 `材料/` 目标直接 `MATERIAL_TARGET_FORBIDDEN`。

---

## 6. 测试契约（机械层，spec 测试纪律 §7）

`test_closeout.py` 必须覆盖：

1. 清单每项含四字段；缺一字段 → 报错；
2. `plan` 前后工作区快照完全一致（路径集合 + sha256）；
3. 确认后六动作顺序（用 `mock` 或注入的调用记录断言调用序列）；
4. 任一步失败 → 停止、`pending` 完整、不再执行后续动作；
5. 同一 manifest 二次 `apply` → 无重复台账行；
6. `--confirm-delete` 未覆盖删除项 → 零写入；
7. 目标已存在 → `TARGET_EXISTS`，不覆盖；
8. 无同名 A 专题 + 目录去向 → `NO_TOPIC_TARGET`；
9. Windows 分隔符输入（`00-工作区\session\a.md`）被规范化后等价处理。
