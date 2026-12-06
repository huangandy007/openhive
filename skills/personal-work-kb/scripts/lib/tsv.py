"""台账 ``台账.tsv`` 的读写（contracts/ledger-and-files.md §1 / data-model §3）。

列名与枚举只从 :mod:`constants` 取，本文件不另抄字面量。行为：

- 表头必须逐字等于 ``constants.LEDGER_COLUMNS``（顺序 + 名称），否则
  :class:`LedgerError`（``code="ledger_invalid"``），不猜测、不补列；
- 数据行按表头名返回值字典，不按位置取列；
- 写入前把字段内 Tab / ``\\r\\n`` / ``\\n`` 归一为一个空格，UTF-8 无 BOM；
- ``原文路径`` 唯一；重复追加报 ``duplicate_path``；
- 写操作经 :func:`fsops.atomic_write` 原子落盘，并返回新的完整文件字节。
"""

import datetime
import json
import os
import re

from . import constants, fsops

LEDGER_NAME = constants.LEDGER_NAME
TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%S+08:00"
DATE_FORMAT = "%Y-%m-%d"
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class LedgerError(ValueError):
    """台账读写失败；``code`` 对应 contracts/skill-cli.md §0.4 的错误码。"""

    def __init__(self, code, message):
        super().__init__("%s: %s" % (code, message))
        self.code = code
        self.message = message


def _live_path_key(value):
    """live 判定用的路径键：``strip()`` → ``\\`` 转 ``/`` → ``os.path.normcase``。"""
    return os.path.normcase((value or "").strip().replace("\\", "/"))


def is_live_row(row):
    """台账行是否仍「在库」（口径唯一出处，data-model §8 / §12）。

    live = ``状态 != 已删除`` **且** ``原文路径`` 不在 ``raw/_回收站/`` 下。
    路径先归一（去空白、反斜杠转斜杠、``os.path.normcase``）再比较，
    Windows 下 ``Raw/_回收站/…`` 同样不算 live。
    """
    if row.get("状态") != "已删除":
        prefix = os.path.normcase(constants.RECYCLE_PREFIX)
        directory = prefix.rstrip("/\\")
        normalized = _live_path_key(row.get("原文路径"))
        return not (
            normalized == directory or normalized.startswith(prefix)
        )
    return False


def live_rows(rows):
    """过滤出台账里的 live 行（顺序不变）。"""
    return [row for row in rows if is_live_row(row)]


def _ledger_path(root):
    return fsops.resolve_within(root, LEDGER_NAME)


def _invalid(message):
    return LedgerError("ledger_invalid", message)


def _normalize_value(value):
    """字段值转字符串并归一：Tab / CRLF / LF → 一个空格。"""
    if value is None:
        return ""
    text = value if isinstance(value, str) else str(value)
    return text.replace("\r\n", " ").replace("\r", " ").replace("\n", " ").replace("\t", " ")


def _expected_header():
    return "\t".join(constants.LEDGER_COLUMNS)


def _load(root):
    """读取并校验台账，返回 ``(data_lines, rows, by_path)``；不改动任何文件。"""
    path = _ledger_path(root)
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        raise _invalid("找不到 %s" % LEDGER_NAME)

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise _invalid("%s 不是合法 UTF-8：%s" % (LEDGER_NAME, error))

    if "\r" in text:
        raise _invalid("%s 不得含 \\r（行尾必须为 \\n）" % LEDGER_NAME)
    if not text.endswith("\n"):
        raise _invalid("%s 必须以 \\n 结尾" % LEDGER_NAME)

    lines = text.split("\n")
    lines.pop()  # 末尾换行后的空串
    header = lines[0] if lines else ""
    if header != _expected_header():
        raise _invalid(
            "表头与契约不一致：期望 %r，实际 %r"
            % (_expected_header(), header)
        )

    data_lines = lines[1:]
    rows = []
    by_path = {}
    for offset, line in enumerate(data_lines):
        fields = line.split("\t")
        if len(fields) != len(constants.LEDGER_COLUMNS):
            raise _invalid(
                "第 %d 行有 %d 列，契约要求 %d 列"
                % (offset + 2, len(fields), len(constants.LEDGER_COLUMNS))
            )
        row = dict(zip(constants.LEDGER_COLUMNS, fields))
        path_value = row["原文路径"]
        if path_value in by_path:
            raise _invalid("原文路径重复：%r" % path_value)
        by_path[path_value] = row
        rows.append(row)
    return data_lines, rows, by_path


def _read_cache_by_sha(root, by_path):
    """从 ``.kb-cache.json`` 推导 ``{sha256: row}``；缺失/损坏一律返回空。

    缓存**不是事实源**：这里只做索引，sha 是否可信由调用方对真实文件重算后决定。
    """
    try:
        path = fsops.resolve_within(root, constants.CACHE_NAME)
        with open(path, "rb") as handle:
            payload = json.loads(handle.read().decode("utf-8"))
    except (fsops.OutsideRoot, OSError, UnicodeDecodeError, ValueError):
        return {}
    if not isinstance(payload, dict) or payload.get("version") != 1:
        return {}
    files = payload.get("files")
    if not isinstance(files, dict):
        return {}
    by_sha = {}
    for relative, entry in files.items():
        if not isinstance(relative, str) or not isinstance(entry, dict):
            continue
        sha = entry.get("sha256")
        if not isinstance(sha, str) or _SHA256_RE.fullmatch(sha) is None:
            continue
        row = by_path.get(relative)
        if row is not None:
            by_sha.setdefault(sha, row)
    return by_sha


def read_ledger(root):
    """读取台账，返回 ``{"header", "rows", "by_path", "by_sha"}``。

    ``rows`` 是按行序排列的字典列表（键为表头名）；``by_path`` 以唯一
    ``原文路径`` 索引同一批字典；``by_sha`` 由 ``.kb-cache.json`` 推导
    （缺失或损坏时为空字典）。表头/列数不符抛 ``ledger_invalid``。
    """
    _, rows, by_path = _load(root)
    return {
        "header": list(constants.LEDGER_COLUMNS),
        "rows": rows,
        "by_path": by_path,
        "by_sha": _read_cache_by_sha(root, by_path),
    }


def _validate_row(row):
    missing = [column for column in constants.LEDGER_COLUMNS if column not in row]
    extra = [key for key in row if key not in constants.LEDGER_COLUMNS]
    if missing or extra:
        raise _invalid(
            "列集合不符：缺 %r，多 %r" % (missing, extra)
        )
    for column, allowed in constants.LEDGER_ENUMS.items():
        value = _normalize_value(row[column])
        if column == "来源" and value == "":
            continue
        if value not in allowed:
            raise _invalid("列 %s 的非法值 %r（允许：%s）" % (column, value, " / ".join(allowed)))
    date_value = _normalize_value(row["日期"])
    if date_value and not _is_date(date_value):
        raise _invalid("列 日期 的非法值 %r（要求 %s 或空）" % (date_value, "YYYY-MM-DD"))
    for column in ("登记时间", "更新时间"):
        value = _normalize_value(row[column])
        if value and not _is_timestamp(value):
            raise _invalid(
                "列 %s 的非法值 %r（要求 YYYY-MM-DDTHH:MM:SS+08:00 或空）"
                % (column, value)
            )


def _is_date(value):
    if _DATE_RE.fullmatch(value) is None:
        return False
    try:
        datetime.datetime.strptime(value, DATE_FORMAT)
    except ValueError:
        return False
    return True


def _is_timestamp(value):
    if _TIMESTAMP_RE.fullmatch(value) is None:
        return False
    try:
        datetime.datetime.strptime(value, TIMESTAMP_FORMAT)
    except ValueError:
        return False
    return True


def _new_timestamp():
    zone = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(zone).strftime(TIMESTAMP_FORMAT)


def _serialize(row):
    return "\t".join(_normalize_value(row[column]) for column in constants.LEDGER_COLUMNS)


def render_rows(rows):
    """把完整行列表序列化为台账字节（UTF-8 无 BOM、``\\n`` 结尾）。

    供需要**单次 journal 提交**的批量脚本使用；逐行校验列集合与枚举，
    不落盘。调用方负责把字节放进 journal 条目。
    """
    for row in rows:
        _validate_row(row)
    return (
        "\n".join([_expected_header()] + [_serialize(row) for row in rows]) + "\n"
    ).encode("utf-8")


def _write(root, data_lines):
    data = ("\n".join([_expected_header()] + data_lines) + "\n").encode("utf-8")
    fsops.atomic_write(_ledger_path(root), data)
    return data


def append_row(root, row):
    """追加一行；校验 16 列与枚举，重复 ``原文路径`` 报 ``duplicate_path``。"""
    _validate_row(row)
    data_lines, _, by_path = _load(root)
    path_value = _normalize_value(row["原文路径"])
    if path_value in by_path:
        raise LedgerError("duplicate_path", "原文路径已存在：%r" % path_value)
    return _write(root, data_lines + [_serialize(row)])


def update_row(root, path, changes):
    """按唯一 ``原文路径`` 更新指定列，并自动刷新 ``更新时间``。"""
    data_lines, rows, by_path = _load(root)
    index = None
    for offset, row in enumerate(rows):
        if row["原文路径"] == path:
            index = offset
            break
    if index is None:
        raise LedgerError("doc_not_found", "台账无该行：%r" % path)
    unknown = [key for key in changes if key not in constants.LEDGER_COLUMNS]
    if unknown:
        raise _invalid("未知列：%r" % unknown)

    merged = dict(rows[index])
    for column, value in changes.items():
        merged[column] = _normalize_value(value)
    merged["更新时间"] = _new_timestamp()
    _validate_row(merged)

    new_path = merged["原文路径"]
    if new_path != path and new_path in by_path:
        raise LedgerError("duplicate_path", "原文路径已存在：%r" % new_path)

    # ``by_path`` 的值字典按行序插入，索引与 data_lines 对齐。
    data_lines[index] = _serialize(merged)
    return _write(root, data_lines)


def remove_row(root, path):
    """彻底删除一行；找不到报 ``doc_not_found``。"""
    data_lines, rows, _ = _load(root)
    index = None
    for offset, row in enumerate(rows):
        if row["原文路径"] == path:
            index = offset
            break
    if index is None:
        raise LedgerError("doc_not_found", "台账无该行：%r" % path)
    del data_lines[index]
    return _write(root, data_lines)
