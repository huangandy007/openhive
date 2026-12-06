#!/usr/bin/env python3
"""可重建加速层 ``.kb-cache.json``（FR-013，contracts/skill-cli.md §11）。

调用形态::

    python scripts/cache.py --root <项目根> --action rebuild|verify|clear

- ``rebuild``：遍历台账行（未删除、且不在 ``raw/_回收站`` 下、文件存在），
  对真实文件重算 sha/size/mtime，**一次** journal 提交整个缓存文件；
- ``verify``：只读比对，返回 ``stale``（size/mtime/sha 任一不同）、
  ``missing``（台账路径在盘上不存在）、``orphans``（缓存里没有对应台账行）；
- ``clear``：删除 ``.kb-cache.json``（经 journal，可回滚）。

缓存**不是事实源**：去重仍由 ``register_docs.py`` 对真实文件算哈希。
只依赖 Python 标准库。
"""

import argparse
import base64
import hashlib
import json
import os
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

RECYCLE_PREFIX = constants.RECYCLE_PREFIX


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
    parser = _Parser(prog="cache.py", description="重建 / 校验 / 清空正文缓存")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument(
        "--action", required=True, choices=("rebuild", "verify", "clear")
    )
    return parser.parse_args(argv)


def _read_cache(root):
    """读缓存；缺失/损坏返回 ``{"files": {}}``（缓存不参与正确性判定）。"""
    try:
        path = fsops.resolve_within(root, constants.CACHE_NAME)
        with open(path, "rb") as handle:
            payload = json.loads(handle.read().decode("utf-8"))
    except (fsops.OutsideRoot, OSError, UnicodeDecodeError, ValueError):
        return {"files": {}}
    if not isinstance(payload, dict) or payload.get("version") != 1:
        return {"files": {}}
    files = payload.get("files")
    if not isinstance(files, dict):
        return {"files": {}}
    return {"files": files}


def _live_rows(rows):
    return [
        row
        for row in rows
        if row["状态"] != "已删除"
        and not row["原文路径"].startswith(RECYCLE_PREFIX)
    ]


def _file_facts(root, relative):
    target = fsops.resolve_within(root, relative)
    with open(target, "rb") as handle:
        payload = handle.read()
    stat = os.stat(target)
    return {
        "sha256": hashlib.sha256(payload).hexdigest(),
        "size": stat.st_size,
        "mtime": int(stat.st_mtime),
    }


def _data(action, entries, stale=None, missing=None, orphans=None, rebuilt=False):
    return {
        "action": action,
        "entries": entries,
        "stale": stale or [],
        "missing": missing or [],
        "orphans": orphans or [],
        "rebuilt": rebuilt,
    }


def _rebuild(root):
    rows = tsv.read_ledger(root)["rows"]
    files = {}
    for row in rows:
        relative = row["原文路径"]
        if row["状态"] == "已删除" or relative.startswith(RECYCLE_PREFIX):
            continue
        try:
            target = fsops.resolve_within(root, relative)
        except fsops.OutsideRoot:
            continue
        if not os.path.isfile(target):
            continue
        facts = _file_facts(root, relative)
        files[relative] = dict(
            facts, text_path=row["正文路径"]
        )
    payload = {
        "version": 1,
        "built_at": index.now_timestamp(),
        "files": {relative: files[relative] for relative in sorted(files)},
    }
    data = (
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    ).encode("utf-8")
    journal.commit(
        root, "cache", [journal.write_entry(root, constants.CACHE_NAME, data)]
    )
    return _data("rebuild", len(files), rebuilt=True)


def _verify(root):
    rows = tsv.read_ledger(root)["rows"]
    live = {row["原文路径"]: row for row in _live_rows(rows)}
    cached = _read_cache(root)["files"]

    missing = []
    for relative in sorted(live):
        try:
            target = fsops.resolve_within(root, relative)
        except fsops.OutsideRoot:
            missing.append({"path": relative})
            continue
        if not os.path.isfile(target):
            missing.append({"path": relative})

    stale = []
    for relative in sorted(cached):
        if relative not in live:
            continue
        try:
            actual = _file_facts(root, relative)
        except (OSError, fsops.OutsideRoot):
            continue  # 文件不在盘上时归 missing（若它是台账行）
        entry = cached[relative]
        fields = []
        if not isinstance(entry, dict):
            fields = ["sha256", "size", "mtime"]
        else:
            if entry.get("size") != actual["size"]:
                fields.append("size")
            if entry.get("mtime") != actual["mtime"]:
                fields.append("mtime")
            if entry.get("sha256") != actual["sha256"]:
                fields.append("sha256")
        if fields:
            stale.append({"path": relative, "fields": fields})

    orphans = [
        {"path": relative} for relative in sorted(cached) if relative not in live
    ]
    return _data(
        "verify",
        len(cached),
        stale=stale,
        missing=missing,
        orphans=orphans,
    )


def _clear(root):
    try:
        target = fsops.resolve_within(root, constants.CACHE_NAME)
    except fsops.OutsideRoot:
        return _failure("path_outside_root", "缓存路径越出项目根", {}, 1)
    if os.path.isfile(target):
        with open(target, "rb") as handle:
            old = handle.read()
        entry = {
            "kind": "delete",
            "path": constants.CACHE_NAME,
            "old_sha256": hashlib.sha256(old).hexdigest(),
            "old_content_b64": base64.b64encode(old).decode("ascii"),
        }
        journal.commit(root, "cache", [entry])
    return _data("clear", 0)


def _exit_code_for_journal(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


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
        return _failure(error.code, error.message, {}, _exit_code_for_journal(error))

    try:
        schema.load(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        if args.action == "rebuild":
            data = _rebuild(root)
            message = "缓存已重建：%d 个文件" % data["entries"]
        elif args.action == "verify":
            data = _verify(root)
            message = "缓存校验完成：%d 条" % data["entries"]
        else:
            data = _clear(root)
            message = "缓存已清空"
    except tsv.LedgerError as error:
        return _failure(error.code, error.message, {}, 2)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _exit_code_for_journal(error))
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    _emit(_success(message, data))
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
