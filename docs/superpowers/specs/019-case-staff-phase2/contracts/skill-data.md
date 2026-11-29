# 契约 · 技能脚本与数据契约（init / ids / validate / digest / 模板）

**对应需求**: FR-014～FR-025（US4/US5）
**落点**: `skills/case-staff/{assets,scripts}`；只动列出的五处 ＋ 一份模板 ＋ 用例
**纪律**: 长在既有表驱动机制上（`LEDGER_SPECS` / `INDEX_ROW_SPECS` / `CHECKS` / `fsops`），不新建脚本、不新增 CLI 子命令。

---

## 0. 术语澄清（先说，避免读串）

| 词 | 在本契约里指 |
|---|---|
| **协同台账** | `专案协同/00-协同台账.md`（017 的「看板六段」指它；`DASHBOARD` 常量） |
| **索引** | `01-展示区/案件索引.md`（`INDEX`） |
| **看板（本期）** | `01-展示区/看板.html`（新增的打印件，`BOARD`）。凡 019 文档写「看板」均指它 |

不改既有常量名（`DASHBOARD` 保持不变），避免把「协同台账」的历史叫法一起翻掉。

---

## 1. `init_case.py`

### 1.1 清单 delta

```python
DIRECTORIES = (..., "摘录")                                  # 41 → 42
TEMPLATE_FILES = (..., ("摘录/00-材料摘录台账.md", "材料摘录台账.template.md"))   # 24 → 25
GITKEEP_DIRECTORIES = (... 不变 ...)                         # 26
```

- `摘录/` 不进 `GITKEEP_DIRECTORIES`：目录里有台账，不需要占位文件。
- 目标路径与模板名都用 `/`，与其他条目同写法。

### 1.2 行为（不改）

- `--root / --case-name / --case-no / --dry-run / --json` 全部保持；`--dry-run` 不写盘。
- 已存在项进 `kept_*`，不覆盖、不删除 ⇒ **即增量升级**（P2-4 用它验，不存在 `--upgrade` 旗标）。
- `--json` payload 字段不变；`created_directories` / `created_files` 里会多出上面两项。

### 1.3 模板 `assets/材料摘录台账.template.md`

```markdown
# 材料摘录台账

> 从材料里摘出可引用的条目：AI 起草、人核对。草稿可缺「原文定位」，已核对必须齐「要点（事实）」与「原文定位」。
> 材料类型只取：言词 / 书证 / 电子数据 / 鉴定意见；可作证据只取：待评估 / 是 / 否；状态只取：草稿 / 已核对。
> 要点只写事实，不写推断；推断进「研判/」，不进本表。资金与话单是结构化数据，不摘。

| 摘录号 | M编号 | 材料类型 | 时间 | 主体 | 要点（事实） | 原文定位 | 可作证据 | 状态 |
|---|---|---|---|---|---|---|---|---|
```

- 只有表头、无数据行（空台账合法）。
- 行尾 CRLF，与既有 `assets/*.template.md` 一致；`Z_HEADER` 与表头逐字相同（`tables.require_table` 精确匹配）。
- 模板里不出现示例 `Z001` 行：避免被当成真实摘录统计（`INDEX_ROW_SPECS` 只数数据行，但「空台账」语义更干净）。

---

## 2. `lib/ids.py`

```python
ID_PREFIXES = ("M", "E", "F", "A", "L", "V", "T", "C", "P", "O", "D", "Z")
```

- `next_id("Z", 文本)`：取文本内 `Z\d{3,}` 最大值 +1；零填充 3 位起 ⇒ `Z999 → Z1000`。
- 非 `ID_PREFIXES` 成员仍抛 `ValueError`（既有行为）。
- 12 个前缀的元组顺序**追加在末尾**，不重排（既有用例可能断言元组）。

---

## 3. `lib/constants.py`

```python
Z_LEDGER = "摘录/00-材料摘录台账.md"
Z_HEADER = ("摘录号", "M编号", "材料类型", "时间", "主体", "要点（事实）", "原文定位", "可作证据", "状态")
Z_TYPES = ("言词", "书证", "电子数据", "鉴定意见")
Z_EVIDENCE = ("待评估", "是", "否")
Z_STATUSES = ("草稿", "已核对")
```

- 全部为 tuple，与既有 `M_STATUSES` 等一致（顺序即直方图/构成展示顺序）。
- 名字、取值不另起同义词（校验、digest、技能文档三处只认这些常量）。

---

## 4. `validate_case.py`

### 4.1 接入

```python
LEDGER_SPECS = (..., ("Z", Z_LEDGER, Z_HEADER, "摘录号"))     # 编号列的列名 = "摘录号"
REQUIRED_FILES = (..., Z_LEDGER)
CHECKS = (..., check_excerpts, ...)                            # 放在 check_numbering 之后
```

`Data.ids["Z"]` 由统一加载循环自动填充（`run()` 遍历 `LEDGER_SPECS`），不需要另写加载代码。

### 4.2 `check_excerpts(ctx, data)`

逐行按 §2.4 的判定表产出 `Z_*` 码；实现要点：

- 材料台账集合：`data.ids.get("M", set())`（材料台账没加载成功 ⇒ 空集 ⇒ 所有行报 `Z_M_REF_UNKNOWN`）。
- `材料类型` / `可作证据` / `状态` 的空值不判越界；只有非空才判。
- `已核对` 的判定用精确字符串（`"已核对"`），`草稿` 与空都走草稿口径（缺定位 ⇒ `Z_LOCATOR_DRAFT` warning）。
- 报错行号用 `entry.line`（表体行号，与既有 `check_*` 一致）。

### 4.3 退出码与输出（不改）

| 情形 | 退出码 |
|---|---|
| 无错误 | 0 |
| 有警告且 `--strict` | 1 |
| 任一错误（含 `Z_*`） | 2 |
| 结构错误（表头不匹配 / 文件缺失） | 2（走既有 `TABLE_INVALID` / `FILE_MISSING`） |

JSON 形状 `{ok, errors, warnings, counts}` 不变；新增错误就是 `errors[]` 里的 `{file,line,code,message}`。

### 4.4 不做的两件事（明确记录）

1. **不把 `Z` 加进 `ANY_ID_RE`**：本期不校验其他文档里引用的 Z 编号是否存在（加前缀会改变所有既有项目的检查结果）。
2. **不校验 `时间` 的日期格式**（非空即可；表格解析只认 `|` 结构）。理由：材料原文时间形态多（`2026.03.05`、`3月5日`），强行统一会把「如实摘录」判成错。

---

## 5. `digest.py`

### 5.1 数据源

```python
for prefix, rel, header in (... 8 项 ..., ("Z", Z_LEDGER, Z_HEADER)):   # 9 张台账
```

- 缺 `摘录/00-材料摘录台账.md`（旧项目未升级）⇒ `FILE_MISSING`，退出码 2，三份都不写（提示先升级）。
- 表头不匹配 ⇒ `TABLE_INVALID`（与既有台账同一条路）。

### 5.2 索引行

```python
INDEX_ROW_SPECS = (
    ... 既有 7 行不动 ...,
    ("摘录", "Z", "状态", constants.Z_STATUSES, "摘录/00-材料摘录台账.md"),
)
INDEX_ROW_UNITS["摘录"] = "条"
```

- 顺序：追加在「人员」之后（不插队、不重排；既有索引版式的其余行零变化）。
- 「数量」列：`N 条`；「构成」列按 `Z_STATUSES` 顺序 `草稿 n / 已核对 n`（0 也写，与既有口径一致）。
- `--json` 的 `index_sections` 自动多 `"摘录"`；`sections`（协同台账六段）不变。

### 5.3 相对链接

见 data-model §3.1。实现放在 `_render_index` 内：

```python
def _entry_link(入口: str) -> str:
    href = posixpath.relpath(入口, start=posixpath.dirname(INDEX))
    return "[`%s`](%s)" % (入口, href)
```

- 只对 `INDEX_ROW_SPECS` 的 `入口` 与「二、要你处理」末行的协同台账应用；`00-工作区/` 入口保持纯文本。
- href 一律 `/` 分隔；不 URL 编码中文（Markdown/浏览器都直接接受；`引用路径` 也会原样处理）。

### 5.4 看板

```python
BOARD = "01-展示区/看板.html"
```

- `run()`：三份输出路径逐一做「父目录存在 + `fsops.realpath_within`」；三份内容（协同台账、索引、看板）**全部渲染完**再依次 `_atomic_write`。
- `_render_board(date_text, stamp, collected)`：纯函数，返回完整 HTML 字符串；所有动态文本 `html.escape`；无链接、无脚本、无外链。
- `--json` 成功 payload：`{ok, path, index, board, date, sections, index_sections}`。
- `--open` 只开索引（现状）。
- 页头与索引页头同源（同一 `stamp`），保证 P2-5「二者数据一致」。

### 5.5 失败路径（全有或全无）

| 失败点 | 表现 |
|---|---|
| 任一源台账读失败 / 表头错 | 退出码 2，磁盘零改动 |
| 输出目录不存在 | `FILE_MISSING`（`file` = 该派生文件路径），磁盘零改动 |
| 输出路径链接越界 | `SYMLINK_OUTSIDE`，磁盘零改动 |
| 渲染函数抛异常 | 退出码 2（`INTERNAL_ERROR`），磁盘零改动（渲染在写之前） |
| 三份原子写之间进程被强杀 | 可能部分落地；**已知边界**，记风险表 |

---

## 6. 测试（Python，`skills/case-staff` 下跑）

```bash
cd skills/case-staff
timeout 300 python -m unittest discover -s scripts/tests -v
timeout 120 python -m unittest scripts.tests.test_init_case -v
timeout 120 python -m unittest scripts.tests.test_validate_rules -v
timeout 120 python -m unittest scripts.tests.test_digest -v
timeout 120 python -m unittest scripts.tests.test_board -v      # 新增
timeout 120 python -m unittest scripts.tests.test_ids -v        # 新增
```

（既有 tests 是 `scripts.tests` 包，必须在 `skills/case-staff` 目录下跑；`-I` 隔离模式不加脚本目录进 `sys.path`，本目录跑法才是既有约定。）

| # | 用例 | 期望 |
|---|---|---|
| P1 | init：新项目 | 42/25/26；`摘录/00-材料摘录台账.md` 存在且内容 == 模板 |
| P2 | init：二次运行 | `created_*` 全空；所有文件 mtime 不变 |
| P3 | init：一期旧项目升级 | 只补 `摘录/` 与台账；既有文件 sha256 不变 |
| P4 | ids：`Z999 → Z1000`；空文本 `→ Z001` | 逐字断言 |
| P5 | validate：六个阻断码各一条 | `errors` 含对应 code，`file` 是 Z 台账，`line` 正确 |
| P6 | validate：草稿缺定位 | `warnings` 含 `Z_LOCATOR_DRAFT`，`errors` 为空，退出码 0 |
| P7 | validate：空台账 | 0 错 0 警 |
| P8 | digest：Z 有 5 行 | 索引「摘录」行「5 条」；`--json.index_sections.摘录.总 == 5` |
| P9 | digest：索引链接形态 | 入口单元格匹配 ``[`材料/00-材料登记表.md`](../材料/00-材料登记表.md)``；工作区入口无链接 |
| P10 | digest：三份同次 | 一次运行后 3 个文件 mtime 都变；内容含同一 `stamp` |
| P11 | digest：渲染失败 | 注入坏数据（如 Z 表头错）⇒ 退出码 2，三份文件字节与 mtime 均不变 |
| P12 | board：内容与转义 | 五段标题齐全；案名含 `<script>` 时输出转义为 `&lt;script&gt;`；无 `href=` / `src=` / `<script` |
| P13 | board：尺寸 | `< 300 * 1024` 字节 |
| P14 | board：数据一致 | 页头 `stamp` 与索引页头一致；「摘录」行数值与索引一致 |

- 变异记录：去掉 `check_excerpts` ⇒ P5/P6 红；去掉链接 ⇒ P9 红；去掉第二份预检 ⇒ P11 红（按 `#003-03` 三类记录）。
- 夹具：`init_case` 建完整工作区 + `--date` 固定基准日（既有 `test_digest.py` 的做法）；不联网、不碰真栈。
