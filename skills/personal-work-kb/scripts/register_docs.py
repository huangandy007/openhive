#!/usr/bin/env python3
"""批量登记文档到知识库（FR-007～FR-017，contracts/skill-cli.md §3）。

调用形态::

    python scripts/register_docs.py --root <项目根>
        (--paths <p>... | --dir <dir>) [--recursive] [--dry-run]

行为要点：

- 逐文件独立：单文件抽取失败不回滚其他文件（FR-014）；
- 去重永远对**真实文件**重算 SHA256；缓存只用于省一次哈希，不参与正确性判定；
- 同一 ``原文路径`` 内容未变 ⇒ ``skipped(unchanged)``；变了 ⇒ ``updated``，
  消化状态置 ``需复核``、保留 ``摘要页``；同哈希不同路径 ⇒
  ``skipped(duplicate_hash)`` 且不新增行；
- 失败文件也写台账行（``消化状态=需人工处理``），并列进 ``failed``；
- 抽取成功且非 PDF 时先写 ``.kb-text/<sha>.txt``（派生、不入 journal），
  然后**一次** journal 提交 ``台账.tsv`` + ``index.md`` + ``log.md``；
- ``--dry-run`` 完成全部读取与判定但零写入，恒退出 0。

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
    text_extract,
    tsv,
)

TEXT_DIRECTORY = ".kb-text"
ALLOWED_TOP_DIRECTORIES = ("raw", "工作区")
SKIPPED_PREFIXES = (
    ".kb-text",
    "wiki",
    constants.RECYCLE_PREFIX.rstrip("/"),
    "工作区/_模板",
    ".opencode",
    ".git",
)

DATE_IN_FILENAME_RE = re.compile(
    r"(20\d{2})[-_.年]?(\d{1,2})[-_.月]?(\d{1,2})"
)
DOC_NO_RE = re.compile(
    r"[一-龥A-Za-z]{1,12}[〔\[（(]\s*20\d{2}\s*[〕\]）)]\s*\d{1,4}\s*号"
)
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

# 密级按严重程度从高到低匹配（data-model §3.3）。
CLASSIFICATION_ORDER = ("绝密", "机密", "秘密", "内部", "公开")
SENSITIVE_PATTERNS = (
    ("sensitive_id_card", re.compile(r"(?<!\d)\d{17}[\dXx](?!\d)")),
    ("sensitive_mobile", re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")),
    ("sensitive_bank_card", re.compile(r"(?<!\d)(?:\d{16}|\d{19})(?!\d)")),
)
TYPE_BY_CATEGORY = {
    "上级文件": "上级文件",
    "本人文章": "文章",
    "方案计划": "方案",
    "简报": "简报",
    "考核数据": "考核数据",
}
REVIEW_FIELD_ORDER = (
    "标题",
    "类型",
    "来源",
    "日期",
    "文号",
    "发文机关",
    "业务条线/警种",
)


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


def _success(message, data, warnings=None, errors=None):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": warnings or [],
        "errors": errors or [],
    }


def _failure(code, message, data, exit_code, warnings=None, errors=None):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": warnings or [],
            "errors": errors or [{"code": code, "message": message}],
        }
    )
    return exit_code


def _parse(argv):
    parser = _Parser(prog="register_docs.py", description="批量登记文档")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--paths", nargs="+", help="1 个或多个文件（项目相对或绝对）")
    parser.add_argument("--dir", help="目录；默认只扫本层")
    parser.add_argument("--recursive", action="store_true", help="递归扫描目录")
    parser.add_argument("--dry-run", action="store_true", help="只判定，不写文件")
    return parser.parse_args(argv)


def _relative(root, target):
    return os.path.relpath(target, root).replace(os.sep, "/")


def _join(base, name):
    return name if base in ("", ".") else base + "/" + name


def _top(relative):
    return relative.split("/", 1)[0]


def _is_skipped(relative):
    relative = relative.strip("/")
    if not relative:
        return False
    for prefix in SKIPPED_PREFIXES:
        if relative == prefix or relative.startswith(prefix + "/"):
            return True
    return False


def _is_scannable_file(relative):
    """``.gitkeep`` 与点文件不是资料，不参与登记（``--paths`` / ``--dir`` 同口径）。"""
    name = os.path.basename(relative)
    return name != ".gitkeep" and not name.startswith(".")


def _collect_inputs(root, args):
    """把参数解析成项目相对文件列表（排序去重）；写入前完成全部越界检查。"""
    if args.paths and args.dir:
        raise UsageError("--paths 与 --dir 只能二选一")
    if not args.paths and not args.dir:
        raise UsageError("必须提供 --paths 或 --dir")
    if args.paths and args.recursive:
        raise UsageError("--recursive 只能与 --dir 一起使用")

    candidates = set()
    if args.paths:
        for item in args.paths:
            target = fsops.resolve_within(root, item)
            if not os.path.isfile(target):
                raise UsageError("文件不存在：%s" % item)
            relative = _relative(root, target)
            if _top(relative) not in ALLOWED_TOP_DIRECTORIES:
                raise UsageError(
                    "--paths 必须位于 raw/ 或 工作区/ 内：%s" % relative
                )
            if not _is_scannable_file(relative):
                continue
            candidates.add(relative)
    else:
        target = fsops.resolve_within(root, args.dir)
        if not os.path.isdir(target):
            raise UsageError("目录不存在或不是目录：%s" % args.dir)
        relative_dir = _relative(root, target)
        if _is_skipped(relative_dir):
            return []
        if args.recursive:
            for base, dirnames, filenames in os.walk(target):
                relative_base = _relative(root, base)
                dirnames[:] = sorted(
                    name
                    for name in dirnames
                    if not _is_skipped(_join(relative_base, name))
                )
                for name in sorted(filenames):
                    relative = _join(relative_base, name)
                    if (
                        _top(relative) in ALLOWED_TOP_DIRECTORIES
                        and _is_scannable_file(relative)
                    ):
                        candidates.add(relative)
        else:
            for name in sorted(os.listdir(target)):
                path = os.path.join(target, name)
                if os.path.isfile(path):
                    relative = _join(relative_dir, name)
                    if (
                        _top(relative) in ALLOWED_TOP_DIRECTORIES
                        and _is_scannable_file(relative)
                    ):
                        candidates.add(relative)

    ordered = sorted(candidates)
    for relative in ordered:  # symlink 逃逸在写任何文件之前拒绝
        fsops.resolve_within(root, relative)
    return ordered


def _state_for(relative):
    if relative.startswith("raw/"):
        return "归档", "raw"
    return "草稿", "工作区"


def _doc_type(relative, needs_review):
    segments = relative.split("/")
    if len(segments) >= 3 and segments[0] == "raw" and segments[1] == "documents":
        doc_type = TYPE_BY_CATEGORY.get(segments[2])
        if doc_type is not None:
            return doc_type
    needs_review.add("类型")
    return "其他"


def _doc_source(relative, needs_review):
    directories = relative.split("/")[:-1]  # 文件名不参与来源判定
    if directories and directories[0] == "工作区":
        return "本人撰写"
    if "本人文章" in directories:
        return "本人撰写"
    if "上级文件" in directories:
        return "上级下发"
    if relative:
        return "收集"
    needs_review.add("来源")
    return ""


def _filename_date(relative, needs_review):
    stem = text_extract.filename_stem(relative)
    match = DATE_IN_FILENAME_RE.search(stem)
    if match is not None:
        try:
            value = datetime.date(
                int(match.group(1)), int(match.group(2)), int(match.group(3))
            )
        except ValueError:
            value = None
        if value is not None:
            return "%04d-%02d-%02d" % (value.year, value.month, value.day)
    needs_review.add("日期")
    return ""


def _title(relative, format_name, title_hint, text, needs_review):
    stem = text_extract.filename_stem(relative)
    if isinstance(title_hint, str) and title_hint.strip():
        title = title_hint.strip().splitlines()[0].strip()[: text_extract.TITLE_MAX_CHARS]
        if format_name not in ("pdf", "xlsx") and not (text or "").strip():
            needs_review.add("标题")
        return title
    needs_review.add("标题")
    return stem[: text_extract.TITLE_MAX_CHARS]


def _doc_no(text, needs_review):
    if text:
        match = DOC_NO_RE.search(text[:5000])
        if match is not None:
            return match.group(0)
    needs_review.add("文号")
    return ""


def _unit(relative, units, needs_review):
    if not units:
        return ""
    segments = relative.split("/")
    if (
        len(segments) >= 3
        and segments[0] == "raw"
        and segments[1] == "documents"
        and segments[2] in units
    ):
        return segments[2]
    needs_review.add("业务条线/警种")
    return ""


def _classification(text, relative, reminders):
    head = (text or "")[:2000]
    for level in CLASSIFICATION_ORDER:
        if level in head:
            if level in constants.MARKED_CLASSIFICATIONS:
                reminders.append(
                    {
                        "path": relative,
                        "code": "classification_marked",
                        "message": "该文件标注为 %s 级，请确认是否允许进入知识库"
                        % level,
                    }
                )
            return level
    reminders.append(
        {
            "path": relative,
            "code": "classification_unmarked",
            "message": "正文未标注密级，请人工确认后再流转",
        }
    )
    return "未标注"


def _collect_sensitive(text, relative, reminders):
    if not text:
        return
    messages = {
        "sensitive_id_card": "疑似身份证号，请确认是否需脱敏",
        "sensitive_mobile": "疑似手机号，请确认是否需脱敏",
        "sensitive_bank_card": "疑似银行卡号，请确认是否需脱敏",
    }
    for code, pattern in SENSITIVE_PATTERNS:
        if pattern.search(text):
            reminders.append(
                {"path": relative, "code": code, "message": messages[code]}
            )


def _metadata(relative, format_name, title_hint, text, units, reminders):
    """按 data-model §3.3 推导元数据；返回 ``(values, review_fields)``。"""
    needs_review = set()
    values = {
        "标题": _title(relative, format_name, title_hint, text, needs_review),
        "类型": _doc_type(relative, needs_review),
        "来源": _doc_source(relative, needs_review),
        "日期": _filename_date(relative, needs_review),
        "文号": _doc_no(text, needs_review),
        "发文机关": "",  # v1 不从上下文猜：永远留空 + 需复核
        "业务条线/警种": _unit(relative, units, needs_review),
        "密级": _classification(text, relative, reminders),
    }
    needs_review.add("发文机关")
    _collect_sensitive(text, relative, reminders)
    fields = [field for field in REVIEW_FIELD_ORDER if field in needs_review]
    return values, fields


def _read_file(root, relative, limits):
    target = fsops.resolve_within(root, relative)
    size = os.path.getsize(target)
    if size > limits["max_file_bytes"]:
        raise text_extract.ExtractError(
            "file_too_large",
            "文件 %d 字节，超过上限 %d 字节" % (size, limits["max_file_bytes"]),
        )
    with open(target, "rb") as handle:
        payload = handle.read()
    return payload, hashlib.sha256(payload).hexdigest(), size


def _extract_payload(relative, payload, limits):
    format_name = text_extract.detect_format(relative)
    if format_name is None:
        extension = os.path.splitext(relative)[1].lower() or "无扩展名"
        raise text_extract.ExtractError(
            "unsupported_format",
            "不支持的文件格式（%s），请另存为 .docx/.xlsx 后再登记" % extension,
        )
    if format_name == "pdf":
        return {
            "format": "pdf",
            "text": None,
            "title": text_extract.filename_stem(relative),
            "sheets": [],
            "warnings": [],
        }

    warnings = []
    if format_name == "docx":
        text, title = text_extract.extract_docx(payload, limits, relative)
    elif format_name == "xlsx":
        text, title, sheets, extraction_warnings = text_extract.extract_xlsx(
            payload, limits, relative
        )
        warnings.extend(extraction_warnings)
    elif format_name == "html":
        text, title = text_extract.extract_html(payload, relative)
    else:  # md / txt / csv
        text, title = text_extract.extract_plain(payload, relative)

    limit = min(
        limits["max_text_chars"], constants.SCHEMA_LIMITS["max_text_chars"]
    )
    original_chars = len(text)
    if original_chars > limit:
        text = text[:limit]
        warnings.append(
            {
                "code": "text_too_large",
                "path": relative,
                "message": "正文 %d 字符，超过上限 %d，已截断"
                % (original_chars, limit),
            }
        )
    return {
        "format": format_name,
        "text": text,
        "title": title,
        "sheets": sheets if format_name == "xlsx" else [],
        "warnings": warnings,
    }


def _text_path_for(sha256):
    return "%s/%s.txt" % (TEXT_DIRECTORY, sha256)


def _write_text(root, sha256, text):
    relative = _text_path_for(sha256)
    target = fsops.resolve_within(root, relative)
    if os.path.exists(target):
        return relative
    os.makedirs(os.path.dirname(target), exist_ok=True)
    fsops.atomic_write(target, text.encode("utf-8"))
    return relative


def _sha_from_text_path(value):
    prefix = TEXT_DIRECTORY + "/"
    if not value or not value.startswith(prefix) or not value.endswith(".txt"):
        return None
    candidate = value[len(prefix) : -4]
    return candidate if SHA256_RE.fullmatch(candidate) else None


def _prior_sha(row, by_sha):
    """同路径上次登记的 SHA：优先 ``正文路径``（台账自带），否则查缓存索引。"""
    derived = _sha_from_text_path(row["正文路径"])
    if derived is not None:
        return derived
    for sha, candidate in by_sha.items():
        if candidate is row:
            return sha
    return None


def _build_row(relative, metadata, digest, text_path, now):
    status, location = _state_for(relative)
    return {
        "标题": metadata["标题"],
        "类型": metadata["类型"],
        "来源": metadata["来源"],
        "日期": metadata["日期"],
        "文号": metadata["文号"],
        "发文机关": metadata["发文机关"],
        "业务条线/警种": metadata["业务条线/警种"],
        "密级": metadata["密级"],
        "状态": status,
        "存放位置": location,
        "原文路径": relative,
        "正文路径": text_path or "",
        "摘要页": "",
        "消化状态": digest,
        "登记时间": now,
        "更新时间": now,
    }


def _comparable(row):
    """判断「上次内容未知」时是否等价：忽略时间、摘要页与消化状态。"""
    ignored = {"登记时间", "更新时间", "摘要页", "消化状态"}
    return {column: row[column] for column in constants.LEDGER_COLUMNS if column not in ignored}


def _changed_fields(old, new, sha_changed=True):
    changed = ["sha256"] if sha_changed else []
    for column in constants.LEDGER_COLUMNS:
        if column in ("登记时间", "更新时间"):
            continue
        if old[column] != new[column]:
            changed.append(column)
    return changed


def _sha_map(root, rows, by_sha, limits):
    """SHA -> 原文路径，用于跨路径去重。

    台账的 ``正文路径`` 只覆盖有正文的文件；PDF / 抽取失败行没有 SHA。
    这些行在登记时读取现存文件补哈希，因此删掉缓存也不影响跨路径去重
    （正确性不依赖 ``.kb-cache.json``）。补出来的哈希只用于识别**别的**
    路径，不当作该路径自己的历史 SHA（同路径是否变化见 ``_prior_sha``）。
    """
    mapping = {}
    known_paths = set()
    for row in rows:
        if not tsv.is_live_row(row):
            continue
        sha = _sha_from_text_path(row["正文路径"])
        if sha is not None:
            mapping.setdefault(sha, row["原文路径"])
            known_paths.add(row["原文路径"])
    for sha, row in by_sha.items():
        if tsv.is_live_row(row):
            mapping.setdefault(sha, row["原文路径"])
            known_paths.add(row["原文路径"])

    for row in rows:
        relative = row["原文路径"]
        if not tsv.is_live_row(row) or relative in known_paths:
            continue
        try:
            target = fsops.resolve_within(root, relative)
        except fsops.OutsideRoot:
            continue
        if not os.path.isfile(target):
            continue
        try:
            if os.path.getsize(target) > limits["max_file_bytes"]:
                continue  # 超限文件本就不可能成功登记，不整块读入内存
            with open(target, "rb") as handle:
                sha = hashlib.sha256(handle.read()).hexdigest()
        except OSError:
            continue
        mapping.setdefault(sha, relative)
    return mapping


def _drop_path_from_sha_map(mapping, relative):
    for sha, path in list(mapping.items()):
        if path == relative:
            del mapping[sha]


def _one_line(value):
    return (
        str(value)
        .replace("\r\n", " ")
        .replace("\r", " ")
        .replace("\n", " ")
        .replace("\t", " ")
    )


def _render_log(old_text, now, added, updated, skipped, failed):
    failed_paths = {item["path"] for item in failed}
    successful_updates = [
        item for item in updated if item["path"] not in failed_paths
    ]
    lines = [
        "",
        "## %s register 成功 %d / 跳过 %d / 失败 %d"
        % (
            now,
            len(added) + len(successful_updates),
            len(skipped),
            len(failed),
        ),
    ]
    for item in added:
        lines.append("- 成功：%s" % _one_line(item["path"]))
    for item in successful_updates:
        detail = "、".join(item["changed"]) or "历史 SHA 未知，按 updated 保守处理"
        lines.append("- 更新：%s（%s）" % (_one_line(item["path"]), detail))
    for item in skipped:
        if item["reason"] == "duplicate_hash":
            lines.append(
                "- 跳过（已存在）：%s → 与 %s 同内容"
                % (_one_line(item["path"]), _one_line(item["same_as"]))
            )
        elif item["reason"] == "deleted_row":
            lines.append("- 跳过（已删除）：%s" % _one_line(item["path"]))
        else:
            lines.append("- 跳过（未变）：%s" % _one_line(item["path"]))
    for item in failed:
        lines.append(
            "- 失败：%s（%s：%s）"
            % (
                _one_line(item["path"]),
                item["code"],
                _one_line(item["message"]),
            )
        )
    if not old_text.endswith("\n"):
        old_text += "\n"
    return old_text + "\n".join(lines) + "\n"


def _read_optional(root, relative):
    try:
        with open(fsops.resolve_within(root, relative), "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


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
        limits, units = schema.load(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except schema.SchemaError as error:
        return _failure(error.code, error.message, {}, 2)

    try:
        candidates = _collect_inputs(root, args)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)

    try:
        ledger = tsv.read_ledger(root)
    except tsv.LedgerError as error:
        return _failure(error.code, error.message, {}, 2)

    rows = ledger["rows"]
    by_path = ledger["by_path"]
    by_sha = ledger["by_sha"]
    sha_map = _sha_map(root, rows, by_sha, limits)

    now = index.now_timestamp()
    added = []
    updated = []
    skipped = []
    failed = []
    needs_review_items = []
    reminders = []
    pending_text = []
    warnings = []

    for relative in candidates:
        format_name = text_extract.detect_format(relative)
        sha256 = None
        extraction = None
        failure = None
        try:
            payload, sha256, _size = _read_file(root, relative, limits)
            extraction = _extract_payload(relative, payload, limits)
        except text_extract.ExtractError as error:
            failure = (error.code, error.message)
        except OSError as error:
            failure = ("read_failed", str(error))

        text = extraction["text"] if extraction is not None else None
        title_hint = (
            extraction["title"]
            if extraction is not None
            else text_extract.filename_stem(relative)
        )
        metadata, review_fields = _metadata(
            relative, format_name, title_hint, text, units, reminders
        )
        if extraction is not None:
            warnings.extend(extraction["warnings"])

        if failure is not None:
            digest = "需人工处理"
        elif review_fields:
            digest = "需复核"
        else:
            digest = "已登记"

        existing = by_path.get(relative)
        if existing is not None and existing["状态"] == "已删除":
            skipped.append({"path": relative, "reason": "deleted_row"})
            continue

        if existing is not None:
            prior_sha = _prior_sha(existing, by_sha)
            if sha256 is not None and prior_sha is not None and sha256 == prior_sha:
                skipped.append({"path": relative, "reason": "unchanged"})
                continue
            candidate = _build_row(
                relative,
                metadata,
                digest,
                _text_path_for(sha256) if sha256 is not None and failure is None
                and format_name != "pdf" else "",
                now,
            )
            if (
                sha256 is not None
                and prior_sha is None
                and failure is not None
                and existing["消化状态"] == "需人工处理"
                and _comparable(existing) == _comparable(candidate)
            ):
                # 失败行没有正文路径/缓存 SHA；内容仍坏时保持幂等。
                # 正常文件（含 PDF）无法证明未变，按 updated 处理。
                skipped.append({"path": relative, "reason": "unchanged"})
                continue
            if (
                sha256 is not None
                and sha256 in sha_map
                and sha_map[sha256] != relative
            ):
                skipped.append(
                    {
                        "path": relative,
                        "reason": "duplicate_hash",
                        "same_as": sha_map[sha256],
                    }
                )
                continue

            new_row = dict(candidate)
            new_row["登记时间"] = existing["登记时间"]
            new_row["摘要页"] = existing["摘要页"]
            new_row["更新时间"] = now
            new_row["消化状态"] = (
                "需人工处理" if failure is not None else "需复核"
            )
            changed = _changed_fields(
                existing,
                new_row,
                sha_changed=prior_sha is not None and sha256 is not None,
            )
            existing.update(new_row)
            _drop_path_from_sha_map(sha_map, relative)
            if sha256 is not None:
                sha_map[sha256] = relative
            updated.append({"path": relative, "changed": changed})
            if review_fields:
                needs_review_items.append(
                    {"path": relative, "fields": review_fields}
                )
            if (
                failure is None
                and sha256 is not None
                and format_name != "pdf"
            ):
                pending_text.append(
                    {"path": relative, "sha256": sha256, "text": text}
                )
            if failure is not None:
                failed.append(
                    {
                        "path": relative,
                        "code": failure[0],
                        "message": failure[1],
                    }
                )
            continue

        if sha256 is not None and sha256 in sha_map:
            skipped.append(
                {
                    "path": relative,
                    "reason": "duplicate_hash",
                    "same_as": sha_map[sha256],
                }
            )
            continue

        text_path = (
            _text_path_for(sha256)
            if sha256 is not None and failure is None and format_name != "pdf"
            else ""
        )
        new_row = _build_row(relative, metadata, digest, text_path, now)
        rows.append(new_row)
        by_path[relative] = new_row
        if sha256 is not None:
            sha_map[sha256] = relative
        if failure is not None:
            failed.append(
                {
                    "path": relative,
                    "code": failure[0],
                    "message": failure[1],
                }
            )
        else:
            added.append(
                {
                    "path": relative,
                    "sha256": sha256 or "",
                    "title": metadata["标题"],
                    "digest": digest,
                }
            )
            if review_fields:
                needs_review_items.append(
                    {"path": relative, "fields": review_fields}
                )
            if format_name != "pdf":
                pending_text.append(
                    {"path": relative, "sha256": sha256, "text": text}
                )

    if not args.dry_run:
        for item in pending_text:
            try:
                _write_text(root, item["sha256"], item["text"])
            except OSError as error:
                path = item["path"]
                row = by_path[path]
                row["正文路径"] = ""
                row["消化状态"] = "需人工处理"
                failed.append(
                    {
                        "path": path,
                        "code": "text_write_failed",
                        "message": str(error),
                    }
                )
                added[:] = [entry for entry in added if entry["path"] != path]
                needs_review_items[:] = [
                    entry for entry in needs_review_items if entry["path"] != path
                ]
                for entry in updated:
                    if entry["path"] == path and "消化状态" not in entry["changed"]:
                        entry["changed"].append("消化状态")

        try:
            ledger_bytes = tsv.render_rows(rows)
        except tsv.LedgerError as error:
            return _failure("ledger_invalid", error.message, {}, 2)
        index_bytes = index.render_index(rows, generated_at=now).encode("utf-8")
        old_log = _read_optional(root, constants.LOG_NAME)
        old_log_text = (
            old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
        )
        log_bytes = _render_log(
            old_log_text, now, added, updated, skipped, failed
        ).encode("utf-8")
        entries = [
            journal.write_entry(root, constants.LEDGER_NAME, ledger_bytes),
            journal.write_entry(root, constants.INDEX_NAME, index_bytes),
            journal.write_entry(root, constants.LOG_NAME, log_bytes),
        ]
        try:
            journal.commit(root, "register", entries)
        except journal.JournalError as error:
            return _failure(
                error.code, error.message, {}, _exit_code_for_journal(error)
            )

    data = {
        "scanned": len(candidates),
        "added": added,
        "updated": updated,
        "skipped": skipped,
        "failed": failed,
        "needs_review": needs_review_items,
        "reminders": reminders,
    }

    errors = [
        {
            "code": item["code"],
            "path": item["path"],
            "message": item["message"],
        }
        for item in failed
    ]
    warnings.extend(reminders)
    message = "登记完成：成功 %d / 更新 %d / 跳过 %d / 失败 %d" % (
        len(added),
        len(updated),
        len(skipped),
        len(failed),
    )
    if args.dry_run:
        message = "[dry-run] " + message
    _emit(_success(message, data, warnings, errors))
    if args.dry_run:
        return 0
    return 3 if failed else 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
