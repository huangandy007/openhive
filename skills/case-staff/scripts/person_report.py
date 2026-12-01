"""人员研判报告 CLI（020-person-report）。

契约见 ``docs/superpowers/specs/020-person-report/contracts/person-report-cli.md``。
本任务（T005）只实现 ``migrate`` 子命令：把《人员台账》的 8 列旧表头机械升级为
10 列——改表头、给每行补 ``别名`` / ``对象页`` 两个空单元格，**不改语义、不填内容**。
``check`` / ``render`` / ``finalize`` 由后续任务在同一子命令结构上补齐。

退出码：0 成功（含已是 10 列的 skipped）；2 输入 / 解析 / 环境错误（零写入）。

只依赖 Python 3 标准库，不联网，不写 ``--root`` 以外。
"""

import argparse
import io
import json
import os
import sys

# ``python -I``（隔离模式）不把脚本目录放进 sys.path；直接执行脚本时靠这一行
# 才能导入同目录的 ``lib/``。以 ``scripts.person_report`` 导入时首行即可命中。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts import validate_case
    from scripts.lib import fsops, tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case
    from lib import fsops, tables

# 台账路径 / 新表头以校验器的常量为唯一出处（#002-06），旧表头是迁移输入的字面量。
P_LEDGER = validate_case.P_LEDGER
HEADER_OLD = ("P编号", "姓名", "身份", "角色/层级", "单位", "状态", "关联L/E", "备注")
HEADER_NEW = tuple(validate_case.P_HEADER)


class LedgerError(Exception):
    """台账表头 / 结构不满足迁移前提；``line`` 为 1 起的行号（0 表示未知）。"""

    def __init__(self, message, line=0):
        Exception.__init__(self, message)
        self.message = message
        self.line = int(line)


def _error_payload(code, message, line=0):
    return {
        "ok": False,
        "written": [],
        "skipped": [],
        "errors": [
            {"code": code, "file": P_LEDGER, "line": int(line), "message": message}
        ],
        "counts": {"rows": 0, "written": 0, "skipped": 0, "errors": 1},
    }


def _counts(rows, written, skipped, errors):
    return {
        "rows": rows,
        "written": len(written),
        "skipped": len(skipped),
        "errors": len(errors),
    }


def _read_ledger(path):
    # newline="" 保留原换行风格（CRLF 检出不被改写）。
    with io.open(path, "r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _line_ending(line):
    if line.endswith("\r\n"):
        return "\r\n"
    if line.endswith("\n"):
        return "\n"
    if line.endswith("\r"):
        return "\r"
    return ""


def _render_row(cells, ending):
    return "| " + " | ".join(cells) + " |" + ending


def _locate_table(text):
    """返回 ``(lines, header_index, header, rows)``；``rows`` 是 ``(行下标, 单元格)``。

    只认逐列相等的 8 / 10 列表头，不按位置猜列（tables 模块同一前提）。
    """
    lines = text.splitlines(True)
    header_index = None
    in_fence = False
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        cells = tables.split_cells(line)
        if cells is None:
            continue
        if cells in (HEADER_OLD, HEADER_NEW):
            if header_index is not None:
                raise LedgerError("P 台账表头出现多次，无法确定目标表", index + 1)
            header_index = index
    if header_index is None:
        raise LedgerError("找不到 8 列或 10 列的《人员台账》表头")

    header = tables.split_cells(lines[header_index])
    if header_index + 1 >= len(lines) or not tables.is_separator(
        lines[header_index + 1]
    ):
        raise LedgerError("表头下一行不是 Markdown 表格分隔行", header_index + 2)
    separator = tables.split_cells(lines[header_index + 1])
    if separator is None or len(separator) != len(header):
        raise LedgerError("分隔行列数与表头不一致", header_index + 2)

    rows = []
    index = header_index + 2
    while index < len(lines):
        cells = tables.split_cells(lines[index])
        if cells is None:
            break
        if len(cells) != len(header):
            raise LedgerError(
                "第 %d 行有 %d 列，表头 %d 列" % (index + 1, len(cells), len(header)),
                index + 1,
            )
        rows.append((index, cells))
        index += 1
    return lines, header_index, header, rows


def _upgrade(text):
    """返回 ``(新文本, 数据行数, 是否改动)``；已是 10 列时原样返回。"""
    lines, header_index, header, rows = _locate_table(text)
    if header == HEADER_NEW:
        return text, len(rows), False

    out = list(lines)
    out[header_index] = _render_row(HEADER_NEW, _line_ending(lines[header_index]))
    # 分隔行必须跟表头同列数，否则 Markdown 表格结构不合法；原有对齐标记保留。
    separator = list(tables.split_cells(lines[header_index + 1]))
    separator[2:2] = ["---"]
    separator.insert(len(separator) - 1, "---")
    out[header_index + 1] = _render_row(
        separator, _line_ending(lines[header_index + 1])
    )
    for index, cells in rows:
        # 映射逐字：姓名后插「别名」，备注前插「对象页」，两个单元格留空。
        upgraded = [
            cells[0],
            cells[1],
            "",
            cells[2],
            cells[3],
            cells[4],
            cells[5],
            cells[6],
            "",
            cells[7],
        ]
        out[index] = _render_row(upgraded, _line_ending(lines[index]))
    return "".join(out), len(rows), True


def run_migrate(args):
    root = os.path.abspath(args.root or os.getcwd())
    if not os.path.isdir(root):
        return 2, _error_payload("ROOT_MISSING", "项目根不存在或不是目录：%s" % root)

    path = os.path.join(root, *P_LEDGER.split("/"))
    if not fsops.realpath_within(root, path):
        return 2, _error_payload(
            "PATH_OUTSIDE_ROOT", "台账路径越出项目根：%s" % P_LEDGER
        )
    if not os.path.isfile(path):
        return 2, _error_payload("LEDGER_MISSING", "人员台账不存在：%s" % P_LEDGER)

    try:
        text = _read_ledger(path)
    except (OSError, UnicodeDecodeError) as exc:
        return 2, _error_payload("LEDGER_INVALID", "台账读取失败：%s" % exc)
    try:
        tables.parse_tables(text)
    except tables.TableError as exc:
        return 2, _error_payload("LEDGER_INVALID", "台账无法解析：%s" % exc)
    try:
        upgraded, rows, changed = _upgrade(text)
    except LedgerError as exc:
        return 2, _error_payload("LEDGER_INVALID", exc.message, exc.line)

    if not changed:
        written, skipped = [], [P_LEDGER]
    else:
        written, skipped = [P_LEDGER], []
        if not getattr(args, "dry_run", False):
            try:
                fsops.atomic_write(path, upgraded)
            except OSError as exc:
                return 2, _error_payload("INTERNAL_ERROR", "台账写入失败：%s" % exc)

    return 0, {
        "ok": True,
        "written": written,
        "skipped": skipped,
        "errors": [],
        "counts": _counts(rows, written, skipped, []),
    }


def build_parser():
    parser = argparse.ArgumentParser(
        prog="person_report.py", description="人员研判报告：台账迁移 / 预检 / 渲染"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    migrate_parser = subparsers.add_parser(
        "migrate", help="《人员台账》8 列 → 10 列机械升级（幂等、原子写）"
    )
    migrate_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    migrate_parser.add_argument(
        "--dry-run", action="store_true", help="只报告将写哪些台账，不写盘"
    )
    migrate_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    return parser


# 后续任务（T009 check / T011 render）在同一结构上追加，不改 main。
_RUNNERS = {"migrate": run_migrate}


def _write_stream(stream, text):
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        try:
            stream.flush()
        except (AttributeError, ValueError):
            pass
        buffer.write(text.encode("utf-8"))
        buffer.flush()
    else:
        stream.write(text)


def emit(payload, as_json, dry_run=False):
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    if payload["ok"]:
        for path in payload["written"]:
            verb = "将升级" if dry_run else "已升级"
            _write_stream(sys.stdout, "%s：%s（8 → 10 列）\n" % (verb, path))
        for path in payload["skipped"]:
            _write_stream(sys.stdout, "已跳过：%s（已是 10 列）\n" % path)
        return
    for item in payload["errors"]:
        _write_stream(
            sys.stderr,
            "- [%s] %s %s\n" % (item["code"], item["file"], item["message"]),
        )


def main(argv=None):
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 2

    try:
        code, payload = _RUNNERS[args.command](args)
    except Exception as exc:  # noqa: BLE001 - 内部异常统一转退出码 2
        code = 2
        payload = _error_payload(
            "INTERNAL_ERROR", "%s: %s" % (type(exc).__name__, exc)
        )
    emit(payload, getattr(args, "json", False), getattr(args, "dry_run", False))
    return code


if __name__ == "__main__":
    sys.exit(main())
