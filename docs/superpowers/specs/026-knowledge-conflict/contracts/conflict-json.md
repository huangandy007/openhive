# Contract: `.conflicts.json` 存储与日志

**Feature**: 026-knowledge-conflict | 规范枚举源：[conflict-definition.json](conflict-definition.json) | 模型说明：[../data-model.md](../data-model.md)

适用于两个位置，结构完全相同：

- `<专案工作区根>/.conflicts.json`（`case-staff`）
- `<知识库根>/.conflicts.json`（`personal-work-kb`）

不新增平台数据库表、账号或后端接口。

## 1. 文件结构（version 1，exact schema）

```json
{
  "version": 1,
  "project": "case-2026-001",
  "records": [
    {
      "id": "cf-0123456789abcdef",
      "key": "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三（P001）不涉案",
      "status": "待处理",
      "type": "结论矛盾",
      "confidence": "须处理",
      "new_side": {
        "path": "研判/02-综合研判/05-人员研判报告.md",
        "location": "结论",
        "quote": "张三（P001）不涉案"
      },
      "old_side": {
        "path": "台账/人员台账.md",
        "location": "P001",
        "quote": "P001 状态=嫌疑人（2026-12-01 研判）"
      },
      "evidence": ["Z-017", "M-023"],
      "discovered_at": "2026-12-15T10:30:00+08:00",
      "operation": {
        "kind": "person_report",
        "label": "人员研判报告生成确认",
        "session_id": null
      },
      "fingerprint": "sha256:<64 hex>",
      "resolution": null
    }
  ]
}
```

字段定义、状态机、编号与指纹算法、project/operator 取值见 [../data-model.md](../data-model.md) §2–§6，本契约只固定外部约束：

1. **top-level**：恰好 `version`（整数，仅 `1`）、`project`（非空字符串）、`records`（数组）；未知顶层字段视为损坏。
2. **record**：恰好 `storage.record_fields` 12 个字段（来自 definition）；`resolution=null` 或 `storage.resolution_fields` 4 字段对象。未知字段视为损坏。
3. **枚举**：`status` / `type` / `confidence` / `resolution.choice` 必须属于 definition 的对应列表。
4. **id**：`cf-` + 16 位小写十六进制；必须等于按 `project + "|" + type + "|" + key` 重算的结果；`records` 内不得重复。
5. **状态一致性**：按 definition `storage.status_choices`：
   - `待处理`：`resolution === null`；
   - `待核实`：`resolution.choice === "暂存待核实"`；
   - `已处理`：`resolution.choice ∈ {"以新为准","以旧为准","非冲突"}`。
6. **Side**：`path` 为项目相对路径、`/` 分隔、不含 `..` 或绝对路径；`location`/`quote` 非空。`evidence` 数组元素均非空字符串（可为 `[]`）。
7. **fingerprint**：`sha256:` + 64 位小写十六进制，等于按 §5 公式重算值（读取校验可只重算格式/长度，若校验指纹须与重算一致）。
8. **时间**：`discovered_at` 为带时区的 ISO 8601；`resolution.date` 为 `YYYY-MM-DD`。

## 2. 合法空态、缺失与损坏

| 情形 | 脚本（`check`/`resolve`） | 界面 |
|---|---|---|
| 文件不存在 | 新工作区或首次成功 `check` 创建规范空文件；`resolve` 返回业务错误 | 横带显示「冲突提示：失败」，清单页显示「读取失败」（不是 0/空清单） |
| 合法空文件（`records: []`） | 正常读取；可写新记录 | 不渲染冲突段（不显示「冲突提示：0」）；清单显示空状态 |
| 零字节 / 非法 JSON / 版本不支持 / 字段缺失或类型错 / 未知枚举 / 重复 id / id 重算不符 / 状态不一致 | 返回 `conflicts_corrupted`（退出 1），**不修改任何文件**，消息提示修复或备份；`--dry-run` 同样拒绝 | 横带显示「冲突提示：失败」，清单页显示「读取失败」 |
| 文件内容被手工改乱但仍是合法 JSON 且结构/枚举/一致性通过 | 按版本 1 正常处理 | 正常读取 |

- 规范空文件字节：`{"version": 1, "project": "<id>", "records": []}`（UTF-8、可带末尾换行），不得用零字节文件代表初始化结果。
- 写入文件均为 UTF-8、无 BOM；`ensure_ascii=False` 保留中文字面量。
- 损坏文件禁止自动备份后覆盖：必须先由人备份/修复（不在本期增加自动修复脚本）。

## 3. 原子写与同一步日志

- **知识库**：复用 `skills/personal-work-kb/scripts/lib/journal.py`。任何写盘命令先 `journal.recover(root)` 再 `journal.commit(root, op, entries)`：
  - `check`（带 judgments 且产生新记录或首次创建）：提交 `.conflicts.json` 单条目（不写日志，除非无冲突不写日志）；
  - `resolve`：**同一次 commit** 包含 `.conflicts.json`、`log.md`（追加条目）以及选项①指定的旧 wiki 页更新（若适用）；
  - 提交失败由 journal 逆序回滚，输出 `commit_failed`（退出 4 或按技能既有约定；本功能契约固定为退出 4），不出现「日志写了、数字没变」。
- **专案**：复用 `skills/case-staff/scripts/lib/fsops.py` 的 `atomic_write` 模式。
  - `.conflicts.json` 与 `变更日志.md` 的 `resolve` 做**成对提交**：先把新内容写同目录临时文件并 fsync；替换旧文件前保留旧字节；若替换第二个文件失败，用旧字节恢复第一个文件；任一失败返回 `commit_failed`（退出 4），不留下半写。
  - 首次创建空文件/新增记录的 `check` 也是单文件原子写；失败即停。
- **不产生半写**：任何失败路径返回错误信封，不更新内存计数；重跑从原文件一致状态开始。

## 4. 人读日志追加规则

### 4.1 专案 `变更日志.md`

沿用既有 5 列表头，只在表尾追加一行（不改历史行）：

```text
| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |
| 2026-12-15 | 冲突 cf-0123456789abcdef 裁决：以新为准（双方：本次「…」 / 已有「…」） | .conflicts.json；研判/...md | 张警官 | 依据 Z-017；备注… |
```

最低必须可识别：日期、冲突编号、双方摘要、处理选择、依据；`影响文件` 包含 `.conflicts.json` 与相关产物；备注保留 `--note`。日志文件缺失时按模板创建表头后追加；已存在不改表头/历史行。

### 4.2 知识库 `log.md`

复用既有 `log.md` 追加格式（日期 + 操作说明），每条裁决至少包含：日期、冲突编号、双方摘要、处理选择、依据编号、操作人、备注。与 `.conflicts.json` 同一 journal 事务写入。

## 5. 指纹与抑制规则

- `fingerprint = "sha256:" + sha256(normalize(new_quote) + "\n" + normalize(old_quote) + "\n" + normalize(old_path) + "#" + normalize(old_location))`。
- 仅 `status=已处理` 且 `resolution.choice=非冲突` 的记录触发抑制：`check` 对候选计算 fingerprint，命中即不进入 `conflicts` / `existing_pending` / 会话清单，只在 `data.suppressed` 中列出 `candidate_id` 与命中的冲突 `id` 供审计。
- 其它记录不因指纹命中而抑制（同 id 的 `待处理`/`待核实`/`已处理（①②）` 按 §6 幂等/闭环/终态处理）。

## 6. 重复运行与幂等

- 同一 `id` 已存在：
  - `待处理`：不新增第二条；输出既有记录；不把更早的状态回退；
  - `待核实`：在 `existing_pending` 与会话清单中提示闭环；不改状态、不新增；
  - `已处理`（①/②/④）：不回到待处理；①/② 不再提示；④ 走指纹抑制。
- `resolve` 同 `id` 同 `choice` 重复执行：返回 `ok:true, data.changed=false`，不追加日志；`待核实` 再次选择③同理。`已处理` 改选其它选项返回 `conflict_already_resolved`（退出 1，零写）。

## 7. 初始化适配（两 skill）

- `skills/case-staff/scripts/init_case.py`：新建工作区时额外生成根 `.conflicts.json` 规范空文件（无模板文件、由代码生成 `project = basename(realpath(root))`）；`PROJECT_BASE_ENTRIES` 无需改（现有 `_is_project_base_entry` 对 `.` 开头条目已放行）；同步更新 `test_init_case.py` 的精确计数/快照断言。
- `skills/personal-work-kb/scripts/init_kb.py`：在 `constants.INIT_CONTENT_FILE_TARGETS` / `INIT_FILE_TARGETS` 增加 `.conflicts.json`（生成规范空 JSON）；`build_file_bytes` 增加可选 `root` 参数（既有调用/测试三参不破坏）并由 `create()` 传入 `root`，使 `.conflicts.json` 的 `project = basename(realpath(root))` 与首次 `check` 一致；同步 `test_package.py` 初始化文件数 25→26 与 `test_init_kb.py` 精确断言。
- 已有工作区不自动补建：首次成功 `check` 时按本契约创建；界面读取已有但缺失文件显示「读取失败」，不擅自创建。
