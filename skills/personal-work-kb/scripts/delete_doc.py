#!/usr/bin/env python3
"""软删除 / 彻底删除文档并清理引用（FR-028～FR-030，contracts/skill-cli.md §9）。

调用形态::

    python scripts/delete_doc.py --root <项目根> --path <文件>
        [--purge] [--yes] [--cascade-confirm]

确认分两级：

1. 不带 ``--yes``：只做影响面分析，``confirm_required`` 退出 1，零写入；
2. 带 ``--yes`` 但引用页 > 5 或某页的来源列表移除本项后为空，且无
   ``--cascade-confirm``：``impact_confirmation_required`` 退出 1，零写入；
3. ``--cascade-confirm`` 必须同时带 ``--yes``，否则 ``usage_error`` 退出 2。

引用处理（软删与彻底删都做）：``wiki/**/*.md`` 中 ``[[sources/<stem>]]`` 改成
纯文本 ``sources/<stem>（来源已删除 <日期>）``，frontmatter ``sources`` 移除匹配项
（移除后为空则 ``confidence=UNVERIFIED``），``updated`` 改为今天，正文末尾追加一次
提示；扫描到的任一 wiki 页解析失败 ⇒ ``page_invalid`` 退出 1，零写入。

软删：原文与摘要页移到 ``raw/_回收站/<YYYYMMDD>/`` 镜像路径，台账改
「已删除 / 回收站 / 摘要页空」，``.kb-text`` 与缓存保留。
彻底删：删除原文、摘要页（含回收站镜像）、无其他行共享的 ``.kb-text/<sha>.txt``、
缓存条目与台账行，``log.md`` 写完整 16 列原值快照。内联 delete 条目按累计 base64
大小受预算约束（``PURGE_INLINE_TOTAL_MAX_BYTES``），超出者改 move 到
``raw/_回收站/<YYYYMMDD>/.purge/<uuid>/``，提交后 best-effort 删除临时子树。

只依赖 Python 标准库。
"""

import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import shutil
import sys
import uuid

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import (  # noqa: E402
    constants,
    frontmatter,
    fsops,
    index,
    journal,
    schema,
    tsv,
)

RECYCLE_PREFIX = constants.RECYCLE_PREFIX
TEXT_PATH_RE = re.compile(
    r"^" + re.escape(constants.TEXT_PREFIX) + r"[0-9a-f]{64}\.txt$"
)
PURGE_INLINE_TOTAL_MAX_BYTES = constants.PURGE_INLINE_TOTAL_MAX_BYTES
CASCADE_PAGE_THRESHOLD = constants.DELETE_CASCADE_PAGE_THRESHOLD


class UsageError(Exception):
    """参数错误（映射 ``usage_error``，退出 2）。"""


class PageInvalid(Exception):
    """引用页无法解析（映射 ``page_invalid``，退出 1）。"""

    def __init__(self, path, message):
        super().__init__(message)
        self.path = path
        self.message = message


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


def _success(message, data, warnings=None):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": warnings or [],
        "errors": [],
    }


def _failure(code, message, data, exit_code, warnings=None):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": list(warnings or []),
            "errors": [{"code": code, "message": message}],
        }
    )
    return exit_code


def _parse(argv):
    parser = _Parser(prog="delete_doc.py", description="软删除 / 彻底删除文档")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--path", required=True, help="台账内的文件")
    parser.add_argument("--purge", action="store_true", help="彻底删除")
    parser.add_argument("--yes", action="store_true", help="确认执行")
    parser.add_argument(
        "--cascade-confirm", action="store_true", help="确认级联改写大量引用页"
    )
    return parser.parse_args(argv)


# ---- 路径 / 日期 ------------------------------------------------------------


def _relative(root, target):
    return os.path.relpath(target, root).replace(os.sep, "/")


def _abspath(root, relative):
    return os.path.join(root, *relative.split("/"))


def _normkey(relative):
    return os.path.normcase(relative)


def _original_from_recycle(relative):
    """从回收站路径还原原文相对路径；不在回收站返回 ``None``。"""
    if not relative.startswith(RECYCLE_PREFIX):
        return None
    rest = relative[len(RECYCLE_PREFIX):]
    if "/" not in rest:
        return None
    _day, original = rest.split("/", 1)
    return original or None


def _unique_target(root, relative):
    """目标已存在时追加 ``-2`` / ``-3``（保留扩展名）。"""
    if not os.path.exists(_abspath(root, relative)):
        return relative
    directory, name = os.path.split(relative)
    stem, extension = os.path.splitext(name)
    number = 2
    while True:
        candidate = "%s/%s-%d%s" % (directory, stem, number, extension)
        if not os.path.exists(_abspath(root, candidate)):
            return candidate
        number += 1


def _read_optional(root, relative):
    try:
        with open(fsops.resolve_within(root, relative), "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _today():
    return datetime.date.today()


# ---- 引用页扫描与改写 -------------------------------------------------------


def _tokens_for(row, stem):
    tokens = {row["原文路径"]}
    original = _original_from_recycle(row["原文路径"])
    if original is not None:
        tokens.add(original)
    if stem:
        tokens.update(
            {stem, "sources/%s" % stem, "sources/%s.md" % stem}
        )
    return tokens


def _link_pattern(stem):
    return re.compile(
        r"\[\[sources/%s(?:\|[^\]]*)?\]\]" % re.escape(stem)
    )


def _scan_references(root, row, summary_relative, stem):
    """只读扫描 ``wiki/**/*.md``；返回 ``(pages, requires_cascade, reasons)``。

    每个 page 是 ``{"path", "values", "body", "matched_sources"}``。
    解析失败的页面抛 :class:`PageInvalid`。
    """
    tokens = _tokens_for(row, stem)
    pattern = _link_pattern(stem) if stem else None
    wiki_root = os.path.join(root, "wiki")
    pages = []
    reasons = []
    if not os.path.isdir(wiki_root):
        return pages, False, reasons

    for base, dirnames, filenames in os.walk(wiki_root):
        dirnames.sort()
        for name in sorted(filenames):
            if not name.endswith(".md"):
                continue
            absolute = os.path.join(base, name)
            relative = _relative(root, absolute)
            if summary_relative and _normkey(relative) == _normkey(summary_relative):
                continue  # 本文件自己的摘要页不参与引用改写
            try:
                with open(absolute, "rb") as handle:
                    text = handle.read().decode("utf-8")
            except (OSError, UnicodeDecodeError) as error:
                raise PageInvalid(relative, "引用页读取失败：%s" % error)
            try:
                values, body = frontmatter.parse(text)
            except frontmatter.FrontmatterError as error:
                raise PageInvalid(relative, "引用页无法解析：%s" % error)
            raw_sources = values.get("sources")
            if raw_sources is None:
                sources = []
            elif isinstance(raw_sources, list):
                sources = list(raw_sources)
            else:
                raise PageInvalid(
                    relative, "引用页 frontmatter sources 不是数组，拒绝静默清空"
                )
            body_match = bool(pattern is not None and pattern.search(body))
            matched_sources = [item for item in sources if item in tokens]
            if not body_match and not matched_sources:
                continue
            remaining = [item for item in sources if item not in tokens]
            pages.append(
                {
                    "path": relative,
                    "values": values,
                    "body": body,
                    "matched_sources": matched_sources,
                }
            )
            if matched_sources and not remaining:
                reasons.append(
                    "%s 的来源列表移除本项后为空" % relative
                )

    if len(pages) > CASCADE_PAGE_THRESHOLD:
        reasons.insert(
            0,
            "引用页 %d 个，超过 %d 个" % (len(pages), CASCADE_PAGE_THRESHOLD),
        )
    return pages, bool(reasons), reasons


def _rewrite_page(page, stem, date, tokens):
    """按 §9 改写一页：链接纯文本化、sources 移除、降置信度、追加提示。"""
    values = dict(page["values"])
    body = page["body"]
    if stem:
        plain = "sources/%s（来源已删除 %s）" % (stem, date)
        body = _link_pattern(stem).sub(plain, body)

    raw_sources = values.get("sources")
    if isinstance(raw_sources, list):
        remaining = [item for item in raw_sources if item not in tokens]
        values["sources"] = remaining
        if raw_sources and not remaining:
            values["confidence"] = "UNVERIFIED"

    values["updated"] = date
    if stem:
        marker = "来源 %s 已于" % stem
        if marker not in body:
            body = (
                body.rstrip("\n")
                + "\n\n> 来源 %s 已于 %s 删除，相关结论请复核。\n"
                % (stem, date)
            )
    return frontmatter.render(values) + body


# ---- 影响面 / 计划 ----------------------------------------------------------


def _plan_soft(root, row, summary_relative, summary_exists, date_compact):
    source_relative = row["原文路径"]
    source_exists = os.path.isfile(_abspath(root, source_relative))
    source_target = _unique_target(
        root, RECYCLE_PREFIX + date_compact + "/" + source_relative
    )
    summary_target = None
    if summary_relative and summary_exists:
        summary_target = _unique_target(
            root, RECYCLE_PREFIX + date_compact + "/" + summary_relative
        )
    moved = [source_target]
    if summary_target is not None:
        moved.append(summary_target)
    return {
        "source_exists": source_exists,
        "source_target": source_target,
        "summary_exists": summary_exists,
        "summary_target": summary_target,
        "moved": moved,
    }


def _purge_temp_target(root, relative, date_compact):
    base = RECYCLE_PREFIX + date_compact + "/.purge/" + uuid.uuid4().hex
    return base + "/" + os.path.basename(relative)


def _recycle_summary_paths(root):
    """列出 ``raw/_回收站/<日期>/wiki/sources/*.md``（排序，保证确定性）。"""
    recycle_root = _abspath(root, RECYCLE_PREFIX.rstrip("/"))
    if not os.path.isdir(recycle_root):
        return []
    paths = []
    for day in sorted(os.listdir(recycle_root)):
        sources = os.path.join(recycle_root, day, "wiki", "sources")
        if not os.path.isdir(sources):
            continue
        for name in sorted(os.listdir(sources)):
            absolute = os.path.join(sources, name)
            if name.endswith(".md") and os.path.isfile(absolute):
                paths.append(_relative(root, absolute))
    return paths


def _row_source_hashes(root, row, warnings):
    """本行原文的当前哈希与缓存记录哈希（用于识别回收站摘要页归属）。"""
    relatives = {row["原文路径"]}
    original = _original_from_recycle(row["原文路径"])
    if original is not None:
        relatives.add(original)
    hashes = set()
    for relative in relatives:
        try:
            with open(_abspath(root, relative), "rb") as handle:
                hashes.add(_sha256_bytes(handle.read()))
        except OSError as error:
            warnings.append(
                {
                    "code": "source_hash_unreadable",
                    "path": relative,
                    "message": "原文哈希不可读，已跳过：%s" % error,
                }
            )
    payload = _cache_payload(root)
    if payload is not None:
        for relative in relatives:
            entry = payload["files"].get(relative)
            recorded = entry.get("sha256") if isinstance(entry, dict) else None
            if isinstance(recorded, str):
                hashes.add(recorded)
    return hashes


def _referenced_by_other(candidate_relative, values, remaining_rows):
    candidate_key = _normkey(candidate_relative)
    page_source = values.get("source_path")
    for other in remaining_rows:
        if other["摘要页"] and _normkey(other["摘要页"]) == candidate_key:
            return True
        other_paths = {other["原文路径"]}
        original = _original_from_recycle(other["原文路径"])
        if original is not None:
            other_paths.add(original)
        if isinstance(page_source, str) and page_source in other_paths:
            return True
    return False


def _purge_recycle_summaries(root, row, remaining_rows, warnings):
    """找出属于本行的回收站摘要页镜像；解析失败跳过并记 warning。"""
    source_paths = {row["原文路径"]}
    original = _original_from_recycle(row["原文路径"])
    if original is not None:
        source_paths.add(original)
    hashes = _row_source_hashes(root, row, warnings)
    matched = []
    for relative in _recycle_summary_paths(root):
        try:
            with open(_abspath(root, relative), "rb") as handle:
                text = handle.read().decode("utf-8")
            values, _body = frontmatter.parse(text)
        except (OSError, UnicodeDecodeError, frontmatter.FrontmatterError) as error:
            warnings.append(
                {
                    "code": "summary_scan_skipped",
                    "path": relative,
                    "message": "回收站摘要页无法解析，已跳过：%s" % error,
                }
            )
            continue
        page_source = values.get("source_path")
        page_sha = values.get("source_sha256")
        belongs = (isinstance(page_source, str) and page_source in source_paths) or (
            isinstance(page_sha, str) and page_sha in hashes
        )
        if not belongs:
            continue
        if _referenced_by_other(relative, values, remaining_rows):
            warnings.append(
                {
                    "code": "summary_scan_shared",
                    "path": relative,
                    "message": "回收站摘要页被其他台账行引用，已跳过",
                }
            )
            continue
        matched.append(relative)
    return matched


def _plan_purge(
    root,
    row,
    remaining_rows,
    summary_relative,
    summary_exists,
    date_compact,
    warnings,
):
    candidates = []
    if os.path.isfile(_abspath(root, row["原文路径"])):
        candidates.append(row["原文路径"])
    if summary_relative and summary_exists:
        candidates.append(summary_relative)
    candidates.extend(
        _purge_recycle_summaries(root, row, remaining_rows, warnings)
    )
    text_relative = row["正文路径"]
    if TEXT_PATH_RE.fullmatch(text_relative or ""):
        shared = any(
            other["正文路径"] == text_relative for other in remaining_rows
        )
        if not shared and os.path.isfile(_abspath(root, text_relative)):
            candidates.append(text_relative)

    files = []
    seen = set()
    inline_used = 0
    for relative in candidates:
        if relative in seen:
            continue
        seen.add(relative)
        # 只取大小估算 base64 预算，避免大文件为算长度再整读一遍。
        encoded_size = 4 * ((os.path.getsize(_abspath(root, relative)) + 2) // 3)
        if inline_used + encoded_size > PURGE_INLINE_TOTAL_MAX_BYTES:
            files.append(
                {
                    "path": relative,
                    "kind": "move",
                    "move_to": _purge_temp_target(root, relative, date_compact),
                }
            )
        else:
            inline_used += encoded_size
            files.append({"path": relative, "kind": "delete"})
    return files


def _cache_payload(root):
    """读取合法 v1 缓存；不存在 / 损坏 / 结构不符返回 ``None``。"""
    raw = _read_optional(root, constants.CACHE_NAME)
    if raw is None:
        return None
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(payload, dict) or payload.get("version") != 1:
        return None
    if not isinstance(payload.get("files"), dict):
        return None
    return payload


def _cache_plan(root, row, now):
    """返回要写回的缓存字节（不存在 / 损坏 / 非 v1 时返回 ``None``）。"""
    payload = _cache_payload(root)
    if payload is None:
        return None
    files = payload["files"]
    removable = {row["原文路径"]}
    original = _original_from_recycle(row["原文路径"])
    if original is not None:
        removable.add(original)
    kept = {
        relative: entry
        for relative, entry in files.items()
        if relative not in removable
    }
    updated = {"version": 1, "built_at": now, "files": kept}
    return (
        json.dumps(updated, ensure_ascii=False, separators=(",", ":")) + "\n"
    ).encode("utf-8")


def _impact(mode, moved, removed, pages, ledger_action, requires, reasons):
    return {
        "mode": mode,
        "moved": list(moved),
        "removed": list(removed),
        "pages": [{"path": page["path"], "rewritten": False} for page in pages],
        "ledger": ledger_action,
        "requires_cascade": requires,
        "reasons": list(reasons),
    }


# ---- journal 条目 -----------------------------------------------------------


def _move_entry(root, source, target):
    with open(fsops.resolve_within(root, source), "rb") as handle:
        payload = handle.read()
    return {
        "kind": "move",
        "move_from": source,
        "move_to": target,
        "old_sha256": _sha256_bytes(payload),
    }


def _delete_entry(root, relative):
    with open(fsops.resolve_within(root, relative), "rb") as handle:
        payload = handle.read()
    return {
        "kind": "delete",
        "path": relative,
        "old_sha256": _sha256_bytes(payload),
        "old_content_b64": base64.b64encode(payload).decode("ascii"),
    }


def _journal_exit(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


def _append_log(old_text, lines):
    if not old_text.endswith("\n"):
        old_text += "\n"
    return old_text + "\n" + "\n".join(lines) + "\n"


# ---- 执行 ------------------------------------------------------------------


def _execute_soft(root, row, rows, plan, pages, tokens, stem, now):
    date = _today().isoformat()
    entries = []
    if plan["source_exists"]:
        entries.append(
            _move_entry(root, row["原文路径"], plan["source_target"])
        )
    if plan["summary_target"] is not None:
        entries.append(
            _move_entry(root, row["摘要页"], plan["summary_target"])
        )
    for page in pages:
        text = _rewrite_page(page, stem, date, tokens)
        entries.append(
            journal.write_entry(root, page["path"], text.encode("utf-8"))
        )

    source_relative = row["原文路径"]
    row["状态"] = "已删除"
    row["存放位置"] = "回收站"
    row["原文路径"] = plan["source_target"]
    row["摘要页"] = ""
    row["更新时间"] = now

    ledger_bytes = tsv.render_rows(rows)
    index_bytes = index.render_index(rows, generated_at=now).encode("utf-8")
    old_log = _read_optional(root, constants.LOG_NAME)
    old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
    log_bytes = _append_log(
        old_text, ["## %s delete soft %s" % (now, source_relative)]
    ).encode("utf-8")

    entries.extend(
        [
            journal.write_entry(root, constants.LEDGER_NAME, ledger_bytes),
            journal.write_entry(root, constants.INDEX_NAME, index_bytes),
            journal.write_entry(root, constants.LOG_NAME, log_bytes),
        ]
    )
    journal.commit(root, "delete", entries)
    return _success(
        "已软删除：%s" % source_relative,
        {
            "mode": "soft",
            "moved": plan["moved"],
            "removed": [],
            "pages": [
                {"path": page["path"], "rewritten": True} for page in pages
            ],
            "log": constants.LOG_NAME,
        },
    )


def _execute_purge(
    root, row, remaining_rows, files, pages, tokens, stem, now, warnings
):
    date = _today().isoformat()
    entries = []
    moved = []
    removed = []
    for item in files:
        if item["kind"] == "move":
            entries.append(_move_entry(root, item["path"], item["move_to"]))
            moved.append(item["move_to"])
        else:
            entries.append(_delete_entry(root, item["path"]))
            removed.append(item["path"])
    for page in pages:
        text = _rewrite_page(page, stem, date, tokens)
        entries.append(
            journal.write_entry(root, page["path"], text.encode("utf-8"))
        )

    source_relative = row["原文路径"]
    snapshot = "\t".join(row[column] for column in constants.LEDGER_COLUMNS)
    ledger_bytes = tsv.render_rows(remaining_rows)
    index_bytes = index.render_index(remaining_rows, generated_at=now).encode("utf-8")
    old_log = _read_optional(root, constants.LOG_NAME)
    old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
    log_bytes = _append_log(
        old_text,
        [
            "## %s delete purge %s" % (now, source_relative),
            "- snapshot: " + snapshot,
        ],
    ).encode("utf-8")

    entries.append(journal.write_entry(root, constants.LEDGER_NAME, ledger_bytes))
    entries.append(journal.write_entry(root, constants.INDEX_NAME, index_bytes))
    cache_bytes = _cache_plan(root, row, now)
    if cache_bytes is not None:
        entries.append(journal.write_entry(root, constants.CACHE_NAME, cache_bytes))
    entries.append(journal.write_entry(root, constants.LOG_NAME, log_bytes))

    journal.commit(root, "delete", entries)

    # 提交成功后 best-effort 清理 .purge 临时子树；失败只记 warning。
    purge_roots = set()
    for item in files:
        if item["kind"] != "move":
            continue
        temporary = os.path.dirname(_abspath(root, item["move_to"]))
        purge_roots.add(os.path.dirname(temporary))
        try:
            shutil.rmtree(temporary)
        except OSError as error:
            warnings.append(
                {
                    "code": "purge_cleanup_failed",
                    "path": _relative(root, temporary),
                    "message": "临时子树未清理：%s" % error,
                }
            )
    for purge_root in purge_roots:
        try:
            os.rmdir(purge_root)
        except OSError:
            pass
    return _success(
        "已彻底删除：%s" % source_relative,
        {
            "mode": "purge",
            "moved": moved,
            "removed": removed,
            "pages": [{"path": page["path"], "rewritten": True} for page in pages],
            "log": constants.LOG_NAME,
        },
        warnings,
    )


def _execute(argv):
    try:
        args = _parse(argv)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    if args.cascade_confirm and not args.yes:
        return _failure(
            "usage_error",
            "--cascade-confirm 必须同时带 --yes",
            {},
            2,
        )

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
    relative = _relative(root, target)

    try:
        ledger = tsv.read_ledger(root)
    except (tsv.LedgerError, fsops.OutsideRoot) as error:
        code = getattr(error, "code", "path_outside_root")
        return _failure(code, str(error), {}, 2 if code == "ledger_invalid" else 1)

    row = ledger["by_path"].get(relative)
    if row is None:
        return _failure("doc_not_found", "台账无该行：%r" % relative, {}, 1)

    mode = "purge" if args.purge else "soft"
    if mode == "soft" and row["状态"] == "已删除":
        return _failure(
            "already_deleted",
            "该行已是「已删除」状态，无需再次软删：%r" % relative,
            {"path": relative, "status": row["状态"]},
            1,
        )

    summary_relative = row["摘要页"] or ""
    summary_exists = bool(summary_relative) and os.path.isfile(
        _abspath(root, summary_relative)
    )
    stem = (
        os.path.splitext(os.path.basename(summary_relative))[0]
        if summary_relative
        else None
    )

    try:
        pages, requires_cascade, reasons = _scan_references(
            root, row, summary_relative, stem
        )
    except PageInvalid as error:
        return _failure(
            "page_invalid",
            error.message,
            {"path": error.path},
            1,
        )

    date_compact = _today().strftime("%Y%m%d")
    warnings = []
    if mode == "soft":
        plan = _plan_soft(
            root, row, summary_relative, summary_exists, date_compact
        )
        moved = plan["moved"]
        removed = []
        ledger_action = "update"
    else:
        remaining_rows = [item for item in ledger["rows"] if item is not row]
        files = _plan_purge(
            root,
            row,
            remaining_rows,
            summary_relative,
            summary_exists,
            date_compact,
            warnings,
        )
        moved = [item["move_to"] for item in files if item["kind"] == "move"]
        removed = [item["path"] for item in files if item["kind"] == "delete"]
        ledger_action = "remove"

    impact = _impact(
        mode, moved, removed, pages, ledger_action, requires_cascade, reasons
    )

    if not args.yes:
        return _failure(
            "confirm_required",
            "删除会改动 %d 个文件、%d 个引用页，请确认后加 --yes"
            % (len(moved) + len(removed), len(pages)),
            {"impact": impact},
            1,
            warnings,
        )
    if requires_cascade and not args.cascade_confirm:
        return _failure(
            "impact_confirmation_required",
            "影响面需要级联确认：%s" % "；".join(reasons),
            {"impact": impact},
            1,
            warnings,
        )

    now = index.now_timestamp()
    tokens = _tokens_for(row, stem)
    try:
        if mode == "soft":
            result = _execute_soft(
                root, row, ledger["rows"], plan, pages, tokens, stem, now
            )
        else:
            result = _execute_purge(
                root,
                row,
                remaining_rows,
                files,
                pages,
                tokens,
                stem,
                now,
                warnings,
            )
    except tsv.LedgerError as error:
        return _failure("ledger_invalid", error.message, {}, 2)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _journal_exit(error))
    result["warnings"] = warnings
    _emit(result)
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
