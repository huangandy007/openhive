# Quickstart · 三区模型端到端验证

**用途**: 实现完成后，按本文件从零跑一遍，证明「建项目 → 工作区写 → 说收口 → 产物进专题 → 索引刷新」整条链路可用。
**不包含**: 实现代码、完整测试套件（见 `contracts/` 与 `acceptance-收口.md`）。

---

## 0. 前置

| 项 | 要求 |
|---|---|
| Python | 3.12（`python --version` 实测 `Python 3.12.4`） |
| 工作目录 | 仓库内 `skills/case-staff/` |
| 依赖 | 无第三方包；不联网 |
| 环境 | Windows / macOS / Linux 均可；路径统一用 `/` |

```bash
cd <repo>/skills/case-staff
python --version
```

---

## 1. 单测（受影响范围）

```bash
# 全量受影响范围（带超时，防挂死）
timeout 300 python -m unittest discover -s scripts/tests -v

# 焦点：收口机械层
timeout 120 python -m unittest scripts.tests.test_closeout -v

# 焦点：索引生成
timeout 120 python -m unittest scripts.tests.test_digest -v

# 焦点：初始化精确清单
timeout 120 python -m unittest scripts.tests.test_init_case -v
```

**期望**: 退出码 0，`OK`。禁止在仓库根运行 `bun test`（被脚本强制失败）。

---

## 2. 场景 A · 新项目初始化（US1）

```bash
TMP=$(mktemp -d)
mkdir -p "$TMP/案件"
python scripts/init_case.py --root "$TMP/案件" --case-name "张三案" --case-no "A2026-001" --json
```

**期望**（用 `python -c` 或 `jq` 检查）：

1. 顶层目录前两项依次为 `00-工作区`、`01-展示区`，共 9 个；
2. `created_directories` 数量 = 41；
3. `created_files` 数量 = 50（模板 24 + `.gitkeep` 26）；
4. 存在 `00-工作区/README.md`、`01-展示区/案件索引.md`；
5. 不存在 `侦查/收网抓捕/02-现场笔录`、`03-扣押移交`；
6. 再跑一次：`created_*` 为空，全部进 `kept_files`，文件哈希不变。

---

## 3. 场景 B · 工作区自由写 + 校验放行（US2）

在工作区里建一个「不守规矩」的结构：

```bash
mkdir -p "$TMP/案件/00-工作区/2026-11-29-张三资金分析/李四账户截图"
printf '思路\n' > "$TMP/案件/00-工作区/2026-11-29-张三资金分析/思路.md"
printf '最终版\n' > "$TMP/案件/00-工作区/2026-11-29-张三资金分析/最终版.md"
printf '[[fact:张三-2026-03-05-取现40万]]\n' > "$TMP/案件/00-工作区/2026-11-29-张三资金分析/第一轮分析.md"
printf 'png\n' > "$TMP/案件/00-工作区/2026-11-29-张三资金分析/李四账户截图/2026-11-29-流水.png"
```

```bash
python scripts/validate_case.py --root "$TMP/案件" --json
```

**期望**：

1. 退出码 0；
2. 无 `NAME_ILLEGAL`（`最终版.md` 不报：工作区跳过禁用词；`FORBIDDEN_FILENAME_WORDS` 是禁用词表，不是错误码）；
3. 有一条 `WORKSPACE_FACT_MARKER` warning；
4. 工作区文件未出现在任何台账；
5. 把 `思路.md` 改成含 `?` 的名字 → 报 `NAME_ILLEGAL`（非法字符仍拦）。Windows 上 `?` 会被文件系统映射为 `U+F03F`、校验器识别不到，改用同属非法字符集的 `#`（如 `思路#1.md`）验证同一规则。

---

## 4. 场景 C · 索引生成（US3）

```bash
python scripts/digest.py --root "$TMP/案件" --date 2026-11-29 --json
cat "$TMP/案件/01-展示区/案件索引.md"
```

**期望**：

1. payload 有 `path` 与 `index` 两个键；
2. 索引含 5 个区块、9 行数据（含 `| 工作区 | 1 个文件夹 |`）；
3. 页头有「生成于」「数据基准」；
4. 手动改一个台账的 mtime（或用 `os.utime`）→ `validate_case` 出 `INDEX_STALE` warning，退出码仍 0；
5. 再跑一次 `digest` → 索引内容除时间外不变（幂等）。

---

## 5. 场景 D · 一次收口（US4 + US5 最小切片）

### 5.1 准备专题

A 文件必须有 `研判溯源` 托管块（动作 4 只往块里的「修订记录」行追加），否则 `apply` 在「A 速览与修订」步报 `A_FILE_INVALID`：

```bash
cat > "$TMP/案件/研判/01-专题研判/A001-张三资金去向.md" <<'MD'
---
id: A001
type: 研判
status: 新发现
source:
created_by: ai
updated: 2026-11-29
---

# A001-张三资金去向

## 溯源块

<!-- AUTO:BEGIN 研判溯源 -->
| 溯源项 | 内容 |
|---|---|
| 问题 / 假设 | 张三取现 40 万流向何处 |
| 输入及用途 | 银行流水 |
| 推理链 | 三层转账 |
| 替代假设与排除理由 | 无 |
| 结论 | 取现后转入李四账户（置信度中） |
| 新线索 | 李四身份未核实 |
| 置信度 | 中 |
| 反证 / 矛盾 | 无 |
| 修订记录 | |
<!-- AUTO:END 研判溯源 -->

## 正文

取现后转入李四账户，置信度中。
MD
mkdir -p "$TMP/案件/研判/01-专题研判/A001-张三资金去向/图表"
```

`图表/` 必须先建好：下面的第二项以它为归档去向，`plan` 会校验去向目录存在（否则 `TARGET_MISSING`）。

### 5.2 写决策（AI 在会话里产出，此处用固定夹具）

把下面 JSON 存为 `$TMP/decisions.json`：

```json
{
  "topic": {"id": "A001", "theme": "张三资金去向",
            "folder": "研判/01-专题研判/A001-张三资金去向"},
  "items": [
    {"source": "00-工作区/2026-11-29-张三资金分析/第一轮分析.md",
     "target": "研判/01-专题研判/A001-张三资金去向",
     "become": "2026-11-29-第一轮分析.md", "disposal": "归档"},
    {"source": "00-工作区/2026-11-29-张三资金分析/李四账户截图",
     "target": "研判/01-专题研判/A001-张三资金去向/图表",
     "become": null, "disposal": "归档"},
    {"source": "00-工作区/2026-11-29-张三资金分析/思路.md",
     "target": null, "become": null, "disposal": "留草稿"},
    {"source": "00-工作区/2026-11-29-张三资金分析/最终版.md",
     "target": null, "become": null, "disposal": "删除"}
  ],
  "ledger": [
    {"ledger": "A", "fields": {"日期": "2026-11-29", "主题/问题": "张三资金去向", "状态": "新发现"}},
    {"ledger": "L", "fields": {"发现日期": "2026-11-29", "线索内容": "李四身份未核实", "来源": "A001", "状态": "待核查"}}
  ],
  "summary": {
    "did": "追了 3 层资金、比对 2 个对手方",
    "got": "A001 结论（置信度中）；产物 1 份",
    "missing": ["3 月 5 日另 18 万去向未追", "李四身份未核实"],
    "decisions": ["是否就李四调一次话单"],
    "next": "先核李四身份，再补 3 月缺口"
  }
}
```

### 5.3 出清单（零写入）

```bash
python scripts/closeout.py plan --root "$TMP/案件" \
  --session "2026-11-29-张三资金分析" --decisions "$TMP/decisions.json" --date 2026-11-29 --json \
  > "$TMP/plan.json"
```

`--json` 输出的是包着 `manifest` 的外层对象；`apply` 要的是内层 manifest，先取出：

```bash
python - "$TMP/plan.json" "$TMP/manifest.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
json.dump(data["manifest"], open(sys.argv[2], "w", encoding="utf-8"),
          ensure_ascii=False, indent=2)
PY
```

**期望**：

1. 输出四字段条目（文件/去向/成为/处置）；
2. `工作区` 子树快照前后完全一致（路径 + sha256）；
3. 清单末尾提示「删除需单独确认」。

### 5.4 确认执行

```bash
python scripts/closeout.py apply --root "$TMP/案件" --manifest "$TMP/manifest.json" \
  --confirm --confirm-delete "00-工作区/2026-11-29-张三资金分析/最终版.md" --date 2026-11-29 --json
```

**期望**：

1. `done` 含六动作；
2. `研判/01-专题研判/A001-张三资金去向/2026-11-29-第一轮分析.md` 存在；
3. `研判/01-专题研判/A001-张三资金去向/图表/2026-11-29-流水.png` 存在（目录内容直接进 `图表/`，不落成五级目录 `图表/李四账户截图/`）；
4. `思路.md` 仍在工作区；
5. `最终版.md` 已删除；
6. `专案协同/01-每日动态/2026-11-29-每日动态.md` 有 `## 收口` 块，含「会话文件夹」「留草稿」两行与五问；
7. A/L 台账出现状态为 `新发现/分析中`、`待核查` 的草稿行（本夹具的 `decisions.ledger` 只给 A/L；E/T 行需在 `ledger` 中提供后同理出现）；
8. 索引中 A 行数字 +1、工作区行仍为 1 个文件夹；
9. 二次 `apply` → 台账行数不增。

### 5.5 无 A 专题的分支

删掉 `A001`（或换一个会话），`decisions.json` 里给目录去向 → `plan` 报 `NO_TOPIC_TARGET`；改为 `留草稿` 通过。两份 decisions 都要带 `summary` 五问，否则还会叠加 `SUMMARY_MISSING`（`留草稿` 那份也过不了）。

---

## 6. 场景 E · 专题文件夹校验（US5 最小切片）

```bash
mkdir -p "$TMP/案件/研判/01-专题研判/A002-孤立"
python scripts/validate_case.py --root "$TMP/案件" --json
```

**期望**：`TOPIC_FOLDER_ORPHAN` error（`A002-孤立` 无 `A002-孤立.md`）。补上同名 A 文件**并在研判索引登记 A002** 后退出码 0（只建文件会报 `ID_MISMATCH`：编号不在对应台账）：

```bash
printf 'x\n' > "$TMP/案件/研判/01-专题研判/A002-孤立.md"
printf '| A002 | 2026-11-29 | 孤立 | | | | | | 新发现 | | |\n' >> "$TMP/案件/研判/00-研判索引.md"
```

```bash
printf 'x\n' > "$TMP/案件/研判/01-专题研判/A001-张三资金去向/最终版.md"
```

**期望**：`NAME_ILLEGAL` error（message 含禁用词 `最终版`；`FORBIDDEN_FILENAME_WORDS` 是禁用词表，不是错误码）。

---

## 7. 场景 F · 旧项目升级（第三批，US8）

> **当前批次不可跑**：`init_case.py` 本批尚无 `--upgrade` 开关；本场景是第三批的验收
> 步骤，留作排期锚点，不要据此判定本批回归失败。

```bash
# 用旧布局造一个「已存在工作区」：有 案件信息.md + AGENTS.md
python scripts/init_case.py --root "$TMP/旧案" --case-name "旧案" --case-no "OLD-1"
mkdir -p "$TMP/旧案/侦查/落地侦查"
python scripts/init_case.py --root "$TMP/旧案" --upgrade --json
```

**期望**：

1. `created_directories` 只含新增的 `00-工作区`、`01-展示区` 等缺失项；
2. `migration_items` 列出 `侦查/落地侦查`；
3. `侦查/落地侦查` 仍存在（未删除、未改名）；
4. `变更日志.md` 追加一行；
5. 二次 `--upgrade` → `created_*` 为空，不重复写日志；
6. `validate_case` 对旧目录只报 `LEGACY_LAYOUT` warning。

---

## 8. 失败与恢复

| 场景 | 期望 |
|---|---|
| `apply` 中途目标已存在 | 停止，输出 `TARGET_EXISTS`；`done`/`pending` 准确；已移动文件不回滚 |
| `apply` 前有人动了工作区 | `WORKSPACE_CHANGED`，零写入 |
| 删除未单独确认 | `DELETE_NOT_CONFIRMED`，零写入 |
| 索引渲染异常 | 旧索引保持完整，退出码 2 |
| 校验发现 error | `apply` 仍完成？——**不**：第 6 步校验 error 时 `apply` 返回 2，但前 5 步不回滚，报告「已完成/待处理」 |

---

## 9. 清理

```bash
rm -rf "$TMP"
```

---

## 10. 与 spec 的对应

| 场景 | 覆盖 |
|---|---|
| A | US1 / FR-001…007 |
| B | US2 / FR-008…012 |
| C | US3 / FR-013…025 |
| D | US4 + US5 最小切片 / FR-026…036、038…040（FR-037 补录标注属第二批） |
| E | US5 / FR-039、041 |
| F | US8 / FR-056…060（第三批） |

语义层的固定夹具与人工验收条目见 `acceptance-收口.md`。
