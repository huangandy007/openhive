#!/usr/bin/env python3
"""抽取单份文档正文并写入 ``.kb-text/<sha>.txt``（FR-012、FR-015、FR-016）。

调用形态::

    python scripts/extract_text.py --root <项目根> --path <项目相对路径>
        [--no-write] [--max-chars N]

约定（contracts/skill-cli.md §0、§2）：

- stdout 只输出一个 JSON 信封；``--path`` 必须 realpath 后落在根内，且位于
  ``raw/`` 或 ``工作区/`` 下（后者不满足 ⇒ ``usage_error`` 退出 2）；
- 启动先 ``journal.recover(root)``，残留 journal 不可解析 ⇒ ``journal_unrecoverable``
  退出 2；
- 上限读根内 ``.kb-schema.md`` 首个 json 块的 ``limits``；文件不存在时回退
  ``constants.SCHEMA_LIMITS``；
- PDF 只返回元数据（``code=pdf_metadata_only``、``chars=0``、``text_path=null``）；
- 正文超上限截断并记 ``text_too_large`` warning（不算错误，退出 0）；
- ``.kb-text/<sha>.txt`` 为纯派生数据：UTF-8 无 BOM、临时文件 + ``os.replace``；
  已存在则不重写；``--no-write`` 时 ``text_path=null``。

只依赖 Python 标准库。
"""

import argparse
import hashlib
import json
import os
import re
import sys

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(SCRIPTS_DIR)
if SKILL_ROOT not in sys.path:
    sys.path.insert(0, SKILL_ROOT)

from scripts.lib import constants, fsops, journal, text_extract  # noqa: E402

SCHEMA_JSON_BLOCK_RE = re.compile(
    r"```json[ \t]*\r?\n(?P<body>.*?)\r?\n```", re.DOTALL
)
ALLOWED_TOP_DIRECTORIES = ("raw", "工作区")
TEXT_DIRECTORY = ".kb-text"


class UsageError(Exception):
    """参数错误（映射 ``usage_error``，退出 2）。"""


class SchemaError(Exception):
    """``.kb-schema.md`` 缺失 json 块/结构非法（映射 ``schema_invalid``，退出 2）。"""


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


def _success(message, data, warnings=None, code="ok"):
    return {
        "ok": True,
        "code": code,
        "message": message,
        "data": data,
        "warnings": warnings or [],
        "errors": [],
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


def load_limits(root):
    """读根内 ``.kb-schema.md`` 的 limits；文件不存在回退 constants。"""
    target = fsops.resolve_within(root, ".kb-schema.md")
    if not os.path.isfile(target):
        return dict(constants.SCHEMA_LIMITS)
    with open(target, "rb") as handle:
        raw = handle.read()
    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise SchemaError(".kb-schema.md 不是 UTF-8 编码：%s" % error)
    match = SCHEMA_JSON_BLOCK_RE.search(content)
    if match is None:
        raise SchemaError(".kb-schema.md 缺少 json 代码块")
    try:
        payload = json.loads(match.group("body"))
    except ValueError as error:
        raise SchemaError(".kb-schema.md 的 json 无法解析：%s" % error)
    if not isinstance(payload, dict):
        raise SchemaError(".kb-schema.md 的 json 顶层必须是对象")
    version = payload.get("kb_schema_version")
    if version != constants.SCHEMA_VERSION:
        raise SchemaError("不支持的 kb_schema_version：%r" % (version,))
    limits = payload.get("limits")
    if not isinstance(limits, dict):
        raise SchemaError(".kb-schema.md 缺少 limits 对象")

    merged = dict(constants.SCHEMA_LIMITS)
    for key, value in limits.items():
        if key not in merged:
            continue  # 未知键前向兼容
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            raise SchemaError("limits.%s 必须是正整数：%r" % (key, value))
        merged[key] = value
    return merged


def _project_relative(root, target):
    return os.path.relpath(target, root).replace(os.sep, "/")


def _write_text(root, sha256, text):
    """写 ``.kb-text/<sha>.txt``；已存在则原样返回路径，不重写。"""
    relative = "%s/%s.txt" % (TEXT_DIRECTORY, sha256)
    target = fsops.resolve_within(root, relative)
    if os.path.exists(target):
        return relative
    directory = os.path.dirname(target)
    os.makedirs(directory, exist_ok=True)
    fsops.atomic_write(target, text.encode("utf-8"))
    return relative


def _parse(argv):
    parser = _Parser(prog="extract_text.py", description="抽取文档正文")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument("--path", required=True, help="raw/ 或 工作区/ 内的文件")
    parser.add_argument("--no-write", action="store_true", help="只抽取，不写 .kb-text")
    parser.add_argument("--max-chars", type=int, help="覆盖正文上限（≤ 2,000,000）")
    return parser.parse_args(argv)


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
        if error.code == "path_outside_root":
            exit_code = 1
        elif error.code == "commit_failed":
            exit_code = 4
        else:
            exit_code = 2
        return _failure(error.code, error.message, {}, exit_code)

    hard_cap = constants.SCHEMA_LIMITS["max_text_chars"]
    if args.max_chars is not None and (
        args.max_chars <= 0 or args.max_chars > hard_cap
    ):
        return _failure(
            "usage_error",
            "--max-chars 必须是 1..%d 之间的整数，收到 %d"
            % (hard_cap, args.max_chars),
            {"max_chars": args.max_chars},
            2,
        )

    try:
        limits = load_limits(root)
    except fsops.OutsideRoot as error:
        return _failure("path_outside_root", str(error), {}, 1)
    except SchemaError as error:
        return _failure("schema_invalid", str(error), {}, 2)

    try:
        target = fsops.resolve_within(root, args.path)
    except fsops.OutsideRoot as error:
        return _failure(
            "path_outside_root", str(error), {"path": args.path}, 1
        )

    relative = _project_relative(root, target)
    top = relative.split("/", 1)[0]
    if top not in ALLOWED_TOP_DIRECTORIES:
        return _failure(
            "usage_error",
            "--path 必须位于 raw/ 或 工作区/ 内：%s" % relative,
            {"path": relative},
            2,
        )
    if not os.path.isfile(target):
        return _failure(
            "usage_error", "文件不存在：%s" % relative, {"path": relative}, 2
        )

    format_name = text_extract.detect_format(relative)
    if format_name is None:
        extension = os.path.splitext(relative)[1].lower() or "无扩展名"
        return _failure(
            "unsupported_format",
            "不支持的文件格式（%s），请另存为 .docx/.xlsx 后再登记" % extension,
            {"path": relative, "format": "unsupported"},
            1,
        )

    size = os.path.getsize(target)
    if size > limits["max_file_bytes"]:
        return _failure(
            "file_too_large",
            "文件 %d 字节，超过上限 %d 字节" % (size, limits["max_file_bytes"]),
            {"path": relative},
            1,
        )

    with open(target, "rb") as handle:
        payload = handle.read()
    sha256 = hashlib.sha256(payload).hexdigest()

    warnings = []
    truncated = False
    sheets = []
    text_path = None

    if format_name == "pdf":
        # FR-015：PDF 只记元数据，不抽正文、不声称全文索引。
        title = text_extract.filename_stem(relative)
        chars = 0
        code = "pdf_metadata_only"
        message = "PDF 仅记录元数据，未抽取正文"
    else:
        try:
            if format_name == "docx":
                text, title = text_extract.extract_docx(payload, limits, relative)
            elif format_name == "xlsx":
                text, title, sheets, extraction_warnings = (
                    text_extract.extract_xlsx(payload, limits, relative)
                )
                warnings.extend(extraction_warnings)
                truncated = any(
                    warning["code"].endswith("_truncated")
                    for warning in extraction_warnings
                )
            elif format_name == "html":
                text, title = text_extract.extract_html(payload, relative)
            else:  # md / txt / csv
                text, title = text_extract.extract_plain(payload, relative)
        except text_extract.ExtractError as error:
            return _failure(error.code, error.message, {"path": relative}, 1)

        limit = limits["max_text_chars"]
        if args.max_chars is not None:
            limit = min(limit, args.max_chars)
        limit = min(limit, hard_cap)
        original_chars = len(text)
        if original_chars > limit:
            text = text[:limit]
            truncated = True
            warnings.append(
                {
                    "code": "text_too_large",
                    "path": relative,
                    "message": "正文 %d 字符，超过上限 %d，已截断"
                    % (original_chars, limit),
                }
            )
        chars = len(text)
        if not args.no_write:
            text_path = _write_text(root, sha256, text)
        code = "ok"
        message = "已抽取 %s 正文 %d 字符" % (format_name, chars)

    data = {
        "path": relative,
        "format": format_name,
        "sha256": sha256,
        "size": size,
        "chars": chars,
        "text_path": text_path,
        "title_hint": title,
        "sheets": sheets,
        "truncated": truncated,
        "warnings": warnings,
    }
    _emit(_success(message, data, warnings, code=code))
    return 0


def main(argv=None):
    """CLI 入口：任何未捕获异常都必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
