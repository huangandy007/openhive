"""``index.md`` 从台账生成（T005，FR-010，data-model §8）。

- :func:`render_index` 是**唯一渲染器**：重建与体检必须复用同一函数，
  否则「手改 / 计数漂移」可能被两套口径同时放过；
- 计数口径：在库 = :func:`scripts.lib.tsv.is_live_row`（``状态 != 已删除``
  且原文路径不在回收站前缀下）；``已删除`` 单列，不计入总数与分类；
- 分类表按 :mod:`constants` 的枚举顺序输出全部类别（含 0 计数）；
  年度按数字升序、警种按名称排序，二者都把 ``未标注`` 放最后；
- ``生成时间`` 行由调用方传入：``--check`` 用盘上已有时间重渲染以保持幂等，
  ``--write`` 用当前时间。

只依赖 Python 标准库。
"""

import base64
import datetime
import hashlib
import re

from . import constants, fsops, journal, tsv

INDEX_NAME = constants.INDEX_NAME
UNMARKED = "未标注"
TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%S+08:00"
_GENERATED_RE = re.compile(
    r"^生成时间：(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00)$", re.MULTILINE
)
_YEAR_RE = re.compile(r"^(\d{4})-")


def now_timestamp():
    """当前北京时间（``YYYY-MM-DDTHH:MM:SS+08:00``）。"""
    zone = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(zone).strftime(TIMESTAMP_FORMAT)


def _ordered_years(counts):
    numeric = [year for year in counts if year != UNMARKED]
    ordered = {year: counts[year] for year in sorted(numeric, key=int)}
    ordered[UNMARKED] = counts.get(UNMARKED, 0)
    return ordered


def _ordered_units(counts):
    ordered = {name: counts[name] for name in sorted(counts) if name != UNMARKED}
    ordered[UNMARKED] = counts.get(UNMARKED, 0)
    return ordered


def compute_counts(rows):
    """按 data-model §8 的口径计算 ``index.md`` 的全部计数。

    返回 ``total`` / ``deleted`` / ``digest`` / ``types`` / ``years`` /
    ``units`` / ``classifications``；字典顺序即渲染顺序。
    """
    in_library = tsv.live_rows(rows)
    counts = {
        "total": len(in_library),
        "deleted": len(rows) - len(in_library),
        "digest": {status: 0 for status in constants.DIGEST_STATUSES},
        "types": {doc_type: 0 for doc_type in constants.DOC_TYPES},
        "classifications": {value: 0 for value in constants.CLASSIFICATIONS},
    }
    years = {UNMARKED: 0}
    units = {UNMARKED: 0}

    for row in in_library:
        digest = row["消化状态"]
        if digest in counts["digest"]:
            counts["digest"][digest] += 1

        doc_type = row["类型"]
        if doc_type in counts["types"]:
            counts["types"][doc_type] += 1

        classification = row["密级"] or UNMARKED
        if classification in counts["classifications"]:
            counts["classifications"][classification] += 1

        match = _YEAR_RE.match(row["日期"])
        year = match.group(1) if match else UNMARKED
        years[year] = years.get(year, 0) + 1

        unit = row["业务条线/警种"] or UNMARKED
        units[unit] = units.get(unit, 0) + 1

    counts["years"] = _ordered_years(years)
    counts["units"] = _ordered_units(units)
    return counts


def _cell(value):
    """表格单元格：转义竖线，避免标题里的 ``|`` 破坏 Markdown 表格。"""
    return str(value).replace("|", "\\|")


def _table(headers, rows):
    lines = [
        "| " + " | ".join(headers) + " |",
        "|" + "|".join("---" for _ in headers) + "|",
    ]
    for values in rows:
        lines.append("| " + " | ".join(_cell(value) for value in values) + " |")
    return lines


def _category_table(label, mapping):
    return _table((label, "数量"), [(key, value) for key, value in mapping.items()])


def _recent(rows, column):
    """按时间倒序取 10 条；空时间跳过，同一时刻按 ``原文路径`` 升序。"""
    candidates = [row for row in rows if row[column]]
    candidates.sort(key=lambda row: row["原文路径"])
    candidates.sort(key=lambda row: row[column], reverse=True)
    return candidates[:10]


def _recent_section(rows, column):
    recent = _recent(rows, column)
    if not recent:
        return ["无"]
    return _table(
        (column, "标题", "原文路径"),
        [(row[column], row["标题"], row["原文路径"]) for row in recent],
    )


def _todo_items(rows, digest):
    items = [row for row in rows if row["消化状态"] == digest]
    items.sort(key=lambda row: row["原文路径"])
    return items


def _todo_lines(rows):
    lines = []
    for label, digest in (
        ("未编译", "已登记"),
        ("需复核", "需复核"),
        ("需人工处理", "需人工处理"),
    ):
        items = _todo_items(rows, digest)
        lines.append("- %s：%d 条" % (label, len(items)))
        if not items:
            lines.append("  - 无")
            continue
        for row in items[:20]:
            lines.append("  - %s（%s）" % (row["标题"], row["原文路径"]))
        if len(items) > 20:
            lines.append("  - 等 %d 条" % (len(items) - 20))
    return lines


def render_index(rows, generated_at=None):
    """把台账行渲染为 ``index.md`` 全文（``str``，``\\n`` 换行，UTF-8 无 BOM）。"""
    if generated_at is None:
        generated_at = now_timestamp()
    counts = compute_counts(rows)
    in_library = tsv.live_rows(rows)

    lines = [
        "# 知识库索引",
        "",
        "> 本文件由 rebuild_index.py 从 台账.tsv 生成，请勿手工修改。",
        "",
        "生成时间：%s" % generated_at,
        "",
        "## 总览",
    ]
    lines.extend(
        _table(
            ("指标", "数量"),
            [
                ("文档总数", counts["total"]),
                ("已登记", counts["digest"]["已登记"]),
                ("已编译", counts["digest"]["已编译"]),
                ("需复核", counts["digest"]["需复核"]),
                ("需人工处理", counts["digest"]["需人工处理"]),
                ("已删除", counts["deleted"]),
            ],
        )
    )

    lines.append("")
    lines.append("## 按类型")
    lines.extend(_category_table("类型", counts["types"]))

    lines.append("")
    lines.append("## 按年度")
    lines.extend(_category_table("年度", counts["years"]))

    lines.append("")
    lines.append("## 按警种")
    lines.extend(_category_table("警种", counts["units"]))

    lines.append("")
    lines.append("## 按密级")
    lines.extend(_category_table("密级", counts["classifications"]))

    lines.append("")
    lines.append("## 最近登记（10）")
    lines.extend(_recent_section(rows, "登记时间"))

    lines.append("")
    lines.append("## 最近编译（10）")
    lines.extend(_recent_section(rows, "更新时间"))

    lines.append("")
    lines.append("## 待办")
    lines.extend(_todo_lines(in_library))

    return "\n".join(lines) + "\n"


def read_generated_at(text):
    """取 ``生成时间`` 行的时间戳；缺失或格式不合法返回 ``None``。"""
    match = _GENERATED_RE.search(text)
    if match is None:
        return None
    stamp = match.group(1)
    try:
        datetime.datetime.strptime(stamp, TIMESTAMP_FORMAT)
    except ValueError:
        return None
    return stamp


def is_drift(root, rows=None):
    """比对盘上 ``index.md`` 与用其自身时间戳重渲染的结果。"""
    if rows is None:
        rows = tsv.read_ledger(root)["rows"]
    path = fsops.resolve_within(root, INDEX_NAME)
    try:
        with open(path, "rb") as handle:
            current = handle.read()
    except FileNotFoundError:
        return True
    try:
        text = current.decode("utf-8")
    except UnicodeDecodeError:
        return True
    stamp = read_generated_at(text)
    if stamp is None:
        return True
    expected = render_index(rows, generated_at=stamp).encode("utf-8")
    return expected != current


def rebuild(root, rows=None, generated_at=None):
    """重建 ``index.md``（经 journal，``op="index"``），返回计数。"""
    if rows is None:
        rows = tsv.read_ledger(root)["rows"]
    data = render_index(rows, generated_at=generated_at).encode("utf-8")
    path = fsops.resolve_within(root, INDEX_NAME)
    try:
        with open(path, "rb") as handle:
            old = handle.read()
    except FileNotFoundError:
        old = None
    entry = {
        "kind": "write",
        "path": INDEX_NAME,
        "old_sha256": hashlib.sha256(old).hexdigest() if old is not None else None,
        "old_content_b64": base64.b64encode(old).decode("ascii")
        if old is not None
        else None,
        "new_sha256": hashlib.sha256(data).hexdigest(),
        "new_content_b64": base64.b64encode(data).decode("ascii"),
    }
    journal.commit(root, "index", [entry])
    return compute_counts(rows)
