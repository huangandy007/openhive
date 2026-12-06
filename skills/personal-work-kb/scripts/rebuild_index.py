#!/usr/bin/env python3
"""重建 / 校验 ``index.md``（FR-010，contracts/skill-cli.md §4）。

调用形态::

    python scripts/rebuild_index.py --root <项目根> [--check]

stdout 只输出一个 JSON 信封（§0.2）；``--check`` 无漂移退出 0，有漂移
``code=index_drift`` 退出 1。写盘走 journal（``op="index"``）。

启动顺序同 §0.5：``--root`` 取 realpath（不存在 ⇒ ``root_missing`` 退出 1）→
``journal.recover(root)`` → ``schema.load(root)`` → 读台账；配置缺失/非法 ⇒
``schema_missing`` / ``schema_invalid`` 退出 2，零写入。
"""

import argparse
import json
import os
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import fsops, index, journal, schema, tsv  # noqa: E402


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
    parser = _Parser(prog="rebuild_index.py", description="从台账重建或校验 index.md")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--check", action="store_true", help="只比对，不写")
    return parser.parse_args(argv)


def main(argv=None):
    _configure_stdout()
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
        schema.load(root)
        rows = tsv.read_ledger(root)["rows"]
        if args.check:
            drift = index.is_drift(root, rows)
            data = {
                "counts": index.compute_counts(rows),
                "drift": drift,
                "path": index.INDEX_NAME,
                "rebuilt": False,
            }
            if drift:
                return _failure(
                    "index_drift", "index.md 与台账不一致，请重建索引", data, 1
                )
            _emit(_success("index.md 与台账一致", data))
            return 0

        counts = index.rebuild(root, rows)
        data = {
            "counts": counts,
            "drift": False,
            "path": index.INDEX_NAME,
            "rebuilt": True,
        }
        _emit(_success("index.md 已重建", data))
        return 0
    except journal.JournalError as error:
        if error.code in ("path_outside_root",):
            exit_code = 1
        elif error.code == "commit_failed":
            exit_code = 4
        else:
            exit_code = 2
        return _failure(error.code, error.message, {}, exit_code)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)
    except tsv.LedgerError as error:
        exit_code = 1 if error.code == "doc_not_found" else 2
        return _failure(error.code, error.message, {}, exit_code)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
