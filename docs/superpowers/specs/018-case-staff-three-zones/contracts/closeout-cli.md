# 契约 · `scripts/closeout.py`（新增）

**对应需求**: FR-026…FR-036（显式触发；FR-037 补录标注属第二批）、FR-012、FR-030、FR-032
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
| `apply` | 六动作 + 收口单 + 索引 + 校验 | 0 全部完成；1 预检失败（未确认 / manifest 版本 / 删除未确认 / 快照变了）；2 结构复检或任一步失败 |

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

| 代码 | 退出码 | 条件 |
|---|---|---|
| `SESSION_MISSING` | 2 | `00-工作区/<session>` 不存在或不是目录；`--session` 不是 `00-工作区/` 下一级单段目录名（含 `/`、`.`、`..`）；`--root` 不存在或不是目录 |
| `SYMLINK_OUTSIDE` | 2 | 项目内存在解析后指向项目根之外的符号链接 / junction（与 `init_case.find_symlinks_outside` 同一实现；`plan` 零写入） |
| `DECISIONS_INVALID` | 2 | `--decisions` 读不成 JSON，或顶层不是对象 |
| `DATE_INVALID` | 2 | `--date` 不是 `YYYY-MM-DD` |
| `COMMAND_UNSUPPORTED` | 2 | 子命令不是 `plan` / `apply` |
| `SUMMARY_MISSING` | 2 | 给了 `--decisions` 但缺 `summary`（无 `--decisions` 的草稿模式只记 warning） |
| `ITEM_FIELDS_MISSING` | 2 | `items` 不是数组，或任一条目不是对象 / 四字段不全 |
| `SOURCE_INVALID` | 2 | `source` 为空、`.`、会话文件夹本身，或根级 source 是目录 |
| `PATH_OUTSIDE` | 2 | `source` / `topic.folder` / `target` 含 `..`、绝对路径或盘符 |
| `SOURCE_DUPLICATE` | 2 | 同一清单内 `source` 重复 |
| `DISPOSAL_INVALID` | 2 | 处置不是 `归档 / 留草稿 / 删除` 三值之一 |
| `SOURCE_MISSING` | 2 | `plan` 时 `source` 不存在 |
| `MATERIAL_SUSPECT` | 2 / warning | 数据类扩展名（`.xlsx/.xls/.csv/.pdf`）文件被标记归档/删除 → error；若为留草稿 → warning |
| `BECOME_INVALID` | 2 | `处置=归档` 时「成为」不是裸文件名，也不是「并入 Axxx 修订记录」 |
| `NAME_ILLEGAL` | 2 | `处置=归档` 的「成为」或目录归档内文件名不符合去向目录的命名规则（与 `validate_case` 同一实现；如专题文件夹内须为 `YYYY-MM-DD-内容.md`） |
| `ITEM_SHAPE_INVALID` | 2 | `处置=归档` 的文件缺「成为」；目录归档带「成为」、目录为空、或目录含子目录（只支持单层文件）；或 `留草稿 / 删除` 时去向、成为不为 null |
| `TARGET_MISSING` | 2 | `处置=归档` 缺去向，或去向目录不存在 |
| `MATERIAL_TARGET_FORBIDDEN` | 2 | 去向目录落在 `材料/` 下 |
| `NO_TOPIC_TARGET` | 2 | 无同名 A 专题却给归档去向，或去向不在专题文件夹内 |
| `TARGET_DUPLICATE` | 2 | 两个条目落到同一「去向 + 成为」 |
| `TOPIC_INVALID` | 2 | `topic.folder` 为空、不是目录、不在两个专题目录下，或目录名不以 `id` 开头 |
| `LEDGER_ROW_INVALID` | 2 | `ledger` 非数组、台账键不在 A/L/E/T、字段不在表头、手填编号列、值含竖线或换行，或状态不在草稿受控值 |

未预期异常在 `main` 统一转 `INTERNAL_ERROR`（退出码 2，`plan` 与 `apply` 同）；`errors[]` 每项含 `code/file/line/message`。

### 2.4 零写入证据

`plan` 执行前后，对 `00-工作区/<session>` 子树做「路径 + sha256」快照比对；不一致属于实现 bug，用例必须钉住。

---

## 3. `apply`

### 3.1 前置检查（全部通过才动第一下）

实际执行顺序固定为：**确认 → 版本 → 删除确认 → 结构复检 → 快照**。快照放在结构复检之后，避免用坏路径算哈希。

| 序 | 检查 | 失败码 | 退出码 |
|---|---|---|---|
| 0 | `--manifest` 存在且可读、顶层是对象 | `MANIFEST_INVALID` | 2 |
| 0 | `--date` 合法 | `DATE_INVALID` | 2 |
| 1 | `--confirm` 存在 | `NOT_CONFIRMED` | 1 |
| 2 | manifest `version == 1` | `MANIFEST_VERSION` | 1 |
| 3 | 所有 `disposal=删除` 都在 `confirm_delete ∪ --confirm-delete` 中 | `DELETE_NOT_CONFIRMED` | 1 |
| 4a | 项目内无指向根外的链接（`init_case.find_symlinks_outside`；先于下列结构检查，同时存在时优先报此码） | `SYMLINK_OUTSIDE` | 2 |
| 4b | 条目结构复检（同 `plan`，含 `session` / `date` / `topic` / `ledger` / `confirm_delete` 形状） | 同 §2.3 | 2 |
| 5 | 快照与当前工作区一致（见 §3.4） | `WORKSPACE_CHANGED` | 1 |

- 第 0–5 任一失败都 **零写入**；
- manifest `date` 必须是规范化 `YYYY-MM-DD`（`isinstance(str)`、能被 `validate_case._parse_date` 解析，且与 `date.isoformat()` 逐字相等），否则结构复检报 `MANIFEST_INVALID`；`session` 必须是 `00-工作区/` 下一级单段目录名（无 `/`、非 `.` / `..`），否则同样报 `MANIFEST_INVALID`；
- 预检失败（`NOT_CONFIRMED` / `MANIFEST_VERSION` / `DELETE_NOT_CONFIRMED` / `WORKSPACE_CHANGED`）退出码 1；
- 结构复检失败退出码 2；manifest 读取失败、顶层不是对象也归这里。

### 3.2 六动作（顺序固定，不可交换）

| 序 | 动作 | 实现要点 |
|---|---|---|
| 1 | 归位 | 文件 `os.replace`；目录：单层文件逐个 `os.replace` 并入去向目录，成功后删除空源目录；目录内目标同名先整体拒绝（`TARGET_EXISTS`，一件不搬）；搬动任何文件前对 `target` 目录与最终落点做 `realpath` containment（越界 `PATH_OUTSIDE`、首段落 `材料/` 为 `MATERIAL_TARGET_FORBIDDEN`） |
| 2 | 编号 | 需新编号时 `ids.allocate_id(prefix, read_text)`；编号与主题写入 manifest 的执行记录 |
| 3 | 台账草稿 | `tables.append_row` 追加到 A/L/E/T 台账；状态只取受控值 |
| 4 | A 速览与修订 | **只**在 A 文件「研判溯源」块的「修订记录」单元格追加 `YYYY-MM-DD <摘要>`，多条以 `<br>` 分隔；**不新建、不改写 `## 速览`**（速览块属第二批，见 spec 第 43/168 行），其余八行与正文一字不动；读写前对 A 文件路径做同一 `realpath` containment |
| 5 | 当日动态 | 追加 `## 收口` 块到 `专案协同/01-每日动态/<date>-每日动态.md`（文件不存在则按模板建）；摘要、标题、正文先经单行化（换行 / `<br>` / 竖线净化），「会话文件夹」「留草稿」两行机器字段可精确解析 |
| 6 | 索引刷新与校验 | 调 `digest.run`；调 `validate_case`（warning 不阻断） |

### 3.3 失败输出

```json
{
  "ok": false,
  "done": ["归位（3 项）", "编号（A001）"],
  "pending": ["台账草稿", "A 速览与修订", "当日动态", "索引刷新与校验"],
  "failed": {"step": "台账草稿", "code": "LEDGER_ROW_INVALID", "message": "…"},
  "errors": [{"code": "…", "file": "…", "line": 0, "message": "…"}]
}
```

- 不做自动回滚（避免二次破坏）；已完成的动作在 `变更日志.md`？**否**——收口失败不写变更日志，只输出状态；
- 人可据 `done` 手工续做，或修正后用同一 manifest 重跑 `apply`（幂等）。

### 3.4 幂等

| 动作 | 幂等判据 |
|---|---|
| 归位 | 源不存在且目标存在且哈希（文件 sha256 / 目录内容哈希）== snapshot ⇒ 视为已完成；目录条目缺源时改为**逐文件核对**：`snapshot.files` 每项在 `target/<path>` 存在且 sha256 相等 ⇒ 已完成；`删除` 源不存在即视为已完成 |
| 编号 | 台账已有「除编号列外各列与请求一致」的行 ⇒ 复用其编号，不再分配 |
| 台账草稿 | 只追加本次新分配编号的行；已存在的行不重复追加 |
| A 修订 | 「修订记录」单元格按 `<br>` 切分后已有同一 `YYYY-MM-DD <摘要>` 条目 ⇒ 跳过（精确相等，不做前缀判断） |
| 当日动态 | 当日文件中已有 `## 收口` 块、且块内「会话文件夹」归一成会话名后等于本次 session ⇒ 跳过（归一与 digest 判定已收口同一实现 `lib/blocks.closeout_sessions`） |
| 索引刷新与校验 | 整份重生，天然幂等 |

**断言**：同一 manifest 连续 `apply` 两次，第二次归位不重复搬动；编号记「均已存在」、台账草稿 0 行、A 修订与当日动态「已完成」、索引刷新与校验「通过」，台账行数不增。

**快照口径**：

- `snapshot[].path` 先归一化（`\` → `/`）再与 `items[].source` 比对；
- 目录条目含 `files`（目录内文件相对路径 + sha256，按 `path` 排序）；文件条目只有 `path` / `sha256`；
- 只按 `items[].source` 驱动核对，`snapshot` 中多余条目忽略；
- `snapshot` 结构坏（不是数组 / 条目缺 `path` 或 `sha256`；`files` 不是数组、条目不是对象、缺 `path` / `sha256`、`path` 为空或越界）按预检 `WORKSPACE_CHANGED` 退出码 1；
- 缺源豁免：`删除` 视为已删除；`归档`（非「并入 Axxx 修订记录」）要求目标存在且哈希一致——目录条目要求 target 目录存在、`files` 每项在 `target/<path>` 存在且 sha256 相等；其余缺源（含留草稿与「并入」）一律视为工作区已变化。

### 3.5 `apply` 错误码总表

| 码 | 出现处 | 退出码 | 触发条件 |
|---|---|---|---|
| `MANIFEST_INVALID` | run / 前置 / 动作 5、6 | 2 | `--manifest` 缺失或读不成 JSON / 顶层非对象；`session` 非字符串或不是 `00-工作区/` 下一级单段目录名（含 `/`、`.`、`..`）；`date` 缺失 / 非字符串 / 非规范化 `YYYY-MM-DD`；`confirm_delete` 非数组；动作 5、6 缺 `date` / `session` |
| `SESSION_MISSING` | 结构复检 | 2 | manifest 的会话目录不存在；`--root` 不存在 |
| `SYMLINK_OUTSIDE` | 结构复检 | 2 | 项目内存在解析后指向项目根之外的链接（`init_case.find_symlinks_outside`，含平台技能挂载白名单）；早于台账读取，零写入 |
| `PATH_OUTSIDE` | 动作 1 / 动作 4 逐写守卫 | 2 | 去向目录 / 最终文件 / A 文件路径经 `os.path.realpath` 解析后越出项目根；在写盘前失败 |
| `NOT_CONFIRMED` | 前置 1 | 1 | 缺 `--confirm` |
| `MANIFEST_VERSION` | 前置 2 | 1 | `version != 1` |
| `DELETE_NOT_CONFIRMED` | 前置 3 | 1 | 删除项未被 `confirm_delete` / `--confirm-delete` 覆盖 |
| `WORKSPACE_CHANGED` | 前置 5 | 1 | snapshot 缺失或结构坏，或 source 内容 / 可确认落点与快照不一致 |
| `TARGET_EXISTS` | 动作 1 | 2 | 源仍存在且目标已存在即报，不比较哈希（目录条目按目录内每个文件名预检，同名即整体拒绝）；源不存在时目标哈希与 snapshot 不符也报，目录条目按 `files` 逐文件核对，不一致即报 |
| `MOVE_FAILED` | 动作 1 | 2 | 文件 `os.replace`、目录内文件逐个 `os.replace` 或删除空源目录失败 |
| `DELETE_FAILED` | 动作 1 | 2 | 删除源失败 |
| `SOURCE_INVALID` | 动作 1 | 2 | source 实际路径（realpath）越出项目根或等于项目根 |
| `SOURCE_MISSING` | 动作 1 | 2 | 源与目标都不存在 |
| `MATERIAL_TARGET_FORBIDDEN` | 动作 1 | 2 | 去向目录或最终文件名落在 `材料/` 下 |
| `TARGET_MISSING` | 动作 1 | 2 | 归档条目缺去向 |
| `LEDGER_ROW_INVALID` | 动作 2 / 3 | 2 | 台账读 / 解析 / 追加 / 写入失败 |
| `A_FILE_MISSING` | 动作 4 | 2 | 专题 A 文件不存在 |
| `A_FILE_INVALID` | 动作 4 | 2 | A 文件无「研判溯源」块、块内无「修订记录」，或 manifest 缺 `date` |
| `SUMMARY_MISSING` | 动作 4 / 5 | 2 | 动作 5：manifest 无 `summary`。动作 4：`did` / `got` 都为空时把字面量 `SUMMARY_MISSING` 写进修订记录，**不失败** |
| `DAILY_FILE_INVALID` | 动作 5 | 2 | 当日每日动态读 / 写失败 |
| `DAILY_TEMPLATE_MISSING` | 动作 5 | 2 | `assets/每日动态.template.md` 读不到 |
| `INDEX_FAILED` | 动作 6 | 2 | `digest.run` 抛 OSError 或返回非 0（含输出路径 realpath 越界时的 `SYMLINK_OUTSIDE`） |
| `VALIDATE_FAILED` | 动作 6 | 2 | `validate_case.run` 抛 OSError 或返回非 0/1 |
| `DATE_INVALID` | run 前置 | 2 | `--date` 非法 |
| `COMMAND_UNSUPPORTED` | run | 2 | 未知子命令 |
| `INTERNAL_ERROR` | 动作循环 / main 兜底 | 2 | 未预期异常（非 `StepFailure`）统一转成该码；`apply` 保留已完成 `done`、失败步及其后 `pending`，输出收口失败格式（不冒用 `plan` 的「归档清单生成失败」） |

- 结构复检阶段可能出现的 `TOPIC_INVALID` / `PATH_OUTSIDE` / `SOURCE_DUPLICATE` 等码，触发条件同 §2.3；
- 失败 payload 的 `failed.code` 取该步抛出的码（`StepFailure.code`）；`errors[]` 保留完整 finding 列表。

---

## 4. 收口单生成（第 5 动作）

- 五问内容来自 manifest 的 `summary` 字段（AI 写，`plan` 原样带入）：
  ```json
  "summary": {
    "did": "…", "got": "…", "missing": ["…"], "decisions": ["…"], "next": "…"
  }
  ```
- 脚本只做格式拼装与固定两行（`会话文件夹`、`留草稿`），不生成语义内容；
- `date` 与 `session` 同摘要字段一样先经 `_single_line`（换行 / `<br>` / 竖线净化），标题与「会话文件夹」行都只会出现一次；`date` 另在结构复检处以规范化 `YYYY-MM-DD` 校验（见 §3.1）；
- `summary` 缺失 ⇒ `SUMMARY_MISSING`，`plan` 即报错，不让 `apply` 到第 5 步才失败。

---

## 5. 与其它脚本的关系

| 脚本 | 关系 |
|---|---|
| `init_case` | 无直接调用 |
| `validate_case` | `apply` 第 6 步调用；台账读取复用 `load_ledger` |
| `digest` | `apply` 第 6 步调用 `run(args)`；原子写复用 `lib/fsops` |
| `sync_docs` | 不调用；材料类移动由 AI 调平台 `move_material`，不在此脚本 |

**硬边界**: `closeout.py` 不得写入 `材料/` 下任何路径；去向目录或最终文件名落在 `材料/` 下 ⇒ `MATERIAL_TARGET_FORBIDDEN`（`plan` 结构校验报错，`apply` 动作 1 再兜底）；链接解析后首段为 `材料/` 同样按该码拒绝。`digest` 写两份派生视图前对输出路径做 `realpath` containment：解析后越出项目根 ⇒ `SYMLINK_OUTSIDE`（退出 2，两份都不写）。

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
