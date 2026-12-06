#!/usr/bin/env python3
"""把工作区文档归档到 ``raw/documents``（FR-027，contracts/skill-cli.md §8）。

调用形态::

    python scripts/archive_doc.py --root <项目根> --path <工作区内文件>
        [--category <目录名>] [--year YYYY] [--dry-run]

行为要点：

- 启动顺序同 §0.5：``--root`` realpath → 不存在 ⇒ ``root_missing`` 退出 1 →
  ``journal.recover`` → ``schema.load``；
- 台账按 ``原文路径``（统一 ``/``）精确查找：无行 / 盘上无文件 ⇒ ``doc_not_found``；
  ``存放位置 != 工作区`` ⇒ ``source_not_in_workspace``；
- ``category`` 缺省按台账 ``类型`` 映射（:data:`constants.ARCHIVE_CATEGORY_BY_TYPE`），
  自定义值只能是单个目录名（不含 ``/``、``\\``、``..``、空、Windows 保留名）；
- ``year`` 必须恰好 4 位数字，缺省取台账 ``日期`` 的年份，否则当前本地年份；
- 目标：``raw/documents/<category>/<year>/<basename>``；已存在 ⇒ ``target_exists``
  （不覆盖、不改名）；
- 移动 + 台账（状态/存放位置/原文路径/更新时间）+ ``index.md`` + ``log.md``
  一次 journal 提交；``--dry-run`` 完成全部校验（含 ``target_exists``）但零写入；
- 不动摘要页、``.kb-text`` 与 ``.kb-cache.json``（路径变了但 sha 没变，缓存可重建层）。

只依赖 Python 标准库。
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import (  # noqa: E402
    constants,
    fsops,
    index,
    journal,
    schema,
    tsv,
)

ARCHIVE_CATEGORY_BY_TYPE = constants.ARCHIVE_CATEGORY_BY_TYPE
YEAR_RE = re.compile(r"^\d{4}$")
DATE_YEAR_RE = re.compile(r"^(\d{4})")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class UsageError(Exception):
    """参数错误（映射 ``usage_error``，退出 2）。"""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def _configure_stdout():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # 非 TextIOWrapper / 已关闭
        pass


def _emit(payload):
    sys.stdout.write(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    sys.stdout.flush()


def _success(message, data):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": [],
        "errors": [],
    }


def _failure(code, message, data, exit_code):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": [],
            "errors": [{"code": code, "message": message}],
        }
    )
    return exit_code


def _parse(argv):
    parser = _Parser(prog="archive_doc.py", description="归档工作区文档")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--path", required=True, help="工作区内的文件")
    parser.add_argument("--category", help="raw/documents 下的单个目录名")
    parser.add_argument("--year", help="四位年份")
    parser.add_argument("--dry-run", action="store_true", help="只校验，不写文件")
    return parser.parse_args(argv)


def _relative(root, target):
    return os.path.relpath(target, root).replace(os.sep, "/")


def _abspath(root, relative):
    return os.path.join(root, *relative.split("/"))


def _validate_category(value):
    """自定义 category 只能是单个目录名（contracts §8）。"""
    if not isinstance(value, str) or not value:
        raise UsageError("--category 不能为空")
    if value != value.strip():
        raise UsageError("--category 不能以空白开头或结尾：%r" % value)
    if value in (".", ".."):
        raise UsageError("--category 不能是 . 或 ..")
    if "/" in value or "\\" in value:
        raise UsageError("--category 不能包含路径分隔符：%r" % value)
    if CONTROL_RE.search(value):
        raise UsageError("--category 不能包含控制字符：%r" % value)
    if value.endswith(".") or value.endswith(" "):
        raise UsageError("--category 不能以点或空格结尾：%r" % value)
    base = value.split(".", 1)[0]
    if base.upper() in constants.WINDOWS_RESERVED_NAMES:
        raise UsageError("--category 不能是 Windows 保留名：%r" % value)
    return value


def _category_for(row, requested):
    if requested is not None:
        return _validate_category(requested)
    return ARCHIVE_CATEGORY_BY_TYPE.get(row["类型"], "其他")


def _year_for(row, requested):
    if requested is not None:
        if YEAR_RE.fullmatch(requested) is None:
            raise UsageError("--year 必须是 4 位数字：%r" % requested)
        return requested
    value = row.get("日期", "")
    match = DATE_YEAR_RE.match(value or "")
    if match is not None:
        return match.group(1)
    return "%04d" % datetime.date.today().year


def _read_optional(root, relative):
    try:
        with open(fsops.resolve_within(root, relative), "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


def _render_log(old_text, now, source, target):
    if not old_text.endswith("\n"):
        old_text += "\n"
    return old_text + "\n## %s archive %s -> %s\n" % (now, source, target)


def _journal_exit(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


def _move_entry(root, source, target):
    with open(fsops.resolve_within(root, source), "rb") as handle:
        digest = hashlib.sha256(handle.read()).hexdigest()
    return {
        "kind": "move",
        "move_from": source,
        "move_to": target,
        "old_sha256": digest,
    }


def _execute(argv):
    try:
        args = _parse(argv)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    root = os.path.realpath(os.path.abspath(args.root))
    if not os.path.isdir(root):
        return _failure(
            "root_missing",
            "项目根不存在或不是目录：%s" % args.root,
            {"path": args.root},
            1,
        )

    try:
        journal.recover(root)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _journal_exit(error))

    try:
        schema.load(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        target = fsops.resolve_within(root, args.path)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    source = _relative(root, target)

    try:
        ledger = tsv.read_ledger(root)
    except (tsv.LedgerError, fsops.OutsideRoot) as error:
        code = getattr(error, "code", "path_outside_root")
        return _failure(code, str(error), {}, 2 if code == "ledger_invalid" else 1)

    row = ledger["by_path"].get(source)
    if row is None:
        return _failure("doc_not_found", "台账无该行：%r" % source, {}, 1)
    if not os.path.isfile(target):
        return _failure(
            "doc_not_found",
            "台账有该行，但盘上找不到文件：%r" % source,
            {"path": source},
            1,
        )
    if row["存放位置"] != "工作区":
        return _failure(
            "source_not_in_workspace",
            "源文件不在工作区（存放位置=%s），无需归档：%r"
            % (row["存放位置"], source),
            {"path": source, "location": row["存放位置"]},
            1,
        )

    try:
        category = _category_for(row, args.category)
        year = _year_for(row, args.year)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    basename = os.path.basename(source)
    destination = "raw/documents/%s/%s/%s" % (category, year, basename)
    try:
        destination_abs = fsops.resolve_within(root, destination)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    if os.path.exists(destination_abs):
        return _failure(
            "target_exists",
            "目标已存在，不覆盖、不改名：%r" % destination,
            {"from": source, "to": destination},
            1,
        )

    if args.dry_run:
        _emit(
            _success(
                "[dry-run] 将归档：%s -> %s" % (source, destination),
                {"from": source, "to": destination},
            )
        )
        return 0

    now = index.now_timestamp()
    rows = ledger["rows"]
    row["状态"] = "归档"
    row["存放位置"] = "raw"
    row["原文路径"] = destination
    row["更新时间"] = now

    try:
        ledger_bytes = tsv.render_rows(rows)
    except tsv.LedgerError as error:
        return _failure("ledger_invalid", error.message, {}, 2)
    index_bytes = index.render_index(rows, generated_at=now).encode("utf-8")
    old_log = _read_optional(root, constants.LOG_NAME)
    old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
    log_bytes = _render_log(old_text, now, source, destination).encode("utf-8")

    entries = [
        _move_entry(root, source, destination),
        journal.write_entry(root, constants.LEDGER_NAME, ledger_bytes),
        journal.write_entry(root, constants.INDEX_NAME, index_bytes),
        journal.write_entry(root, constants.LOG_NAME, log_bytes),
    ]
    try:
        journal.commit(root, "archive", entries)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _journal_exit(error))

    _emit(
        _success(
            "已归档：%s -> %s" % (source, destination),
            {"from": source, "to": destination},
        )
    )
    return 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
