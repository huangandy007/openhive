"""个人业务知识库知识冲突 CLI（feat 026，T010 ``check`` + T011 ``resolve``）。

本文件实现 ``conflicts.py check``：
- 无 ``--judgments``：只从 KB 的 ``台账.tsv`` live 行、``wiki/`` 页与必要时
  ``raw/`` 原文抽取旧侧，产出硬冲突 / 语义候选，**零写**；
- 带 ``--judgments``：校验 AI 固定结构判定（非法逐条丢弃并写 ``warnings``），
  合并硬冲突与合法语义记录，按存储契约处理指纹抑制 / 待核实闭环 / 幂等，
  经 T009 的 ``write_conflict_file`` 单次 journal 事务持久化 ``.conflicts.json``，
  输出 ``session_block`` / 无冲突回执 / 固定失败短语。

本文件同时实现 ``conflicts.py resolve``：
- 四选项裁决（① 以新为准 / ② 以旧为准 / ③ 暂存待核实 / ④ 非冲突），支持
  ``--id`` 批量与 ``--all-pending``（仅 ①），状态迁移与幂等按数据模型；
- 经 T009 的 ``commit_conflict_with_log`` 在**一次 journal 事务**内更新
  ``.conflicts.json``、``log.md`` 与（仅 KB + ①）旧 wiki 页 ``## 不同说法``；
- ②/③ 不把结论写入页面；④ 仅留审计与指纹；失败整批零写，提交失败退出 4。

权威序：``raw/ > wiki/ > 工作区/``；``工作区/`` 草稿与台账已删除行不作既定
结论。口径全部读本 skill 的 ``lib/conflict_definition.json`` 薄副本；零 LLM、
零网络、只用 Python 标准库与 KB ``lib``。

契约见 ``docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-cli.md``
与 ``contracts/conflict-json.md``、``data-model.md``。
"""

import argparse
import copy
import datetime
import hashlib
import json
import os
import re
import sys

# ``python -I`` 或直接执行脚本时把 scripts 目录放进 sys.path，便于导入 ``lib/``。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts.lib import (
        blocks,
        conflict_store,
        constants,
        frontmatter,
        fsops,
        index,
        journal,
        schema,
        tsv,
    )
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from lib import (
        blocks,
        conflict_store,
        constants,
        frontmatter,
        fsops,
        index,
        journal,
        schema,
        tsv,
    )


_FIXED_FAILURE_PREFIX = "本次未完成冲突比对"
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_ID_LIKE_RE = re.compile(r"^[A-Za-z]+[-_]?\d+$")
_ALIAS_SPLIT_RE = re.compile(r"[,，、;；/\s]+")
_CJK_RE = re.compile(r"[㐀-䶿一-鿿豈-﫿]")
_ASCII_ALNUM_RE = re.compile(r"[A-Za-z0-9]")
_ACTIVE_DEFINITION = None
_RESOLVE_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
_RESOLVE_LOG_TRANSLATION = {
    ord(char): " "
    for char in (
        chr(10),
        chr(13),
        chr(11),
        chr(12),
        chr(0x1C),
        chr(0x1D),
        chr(0x1E),
        chr(0x85),
        chr(0x2028),
        chr(0x2029),
    )
}
_PAGE_SECTION_TITLE = "不同说法"
_PAGE_ANCHOR_TITLES = ("待核实", "待解问题")
_HEADING_RE = re.compile(r"^##[ \t]+(.+?)[ \t]*$")

_OPERATION_LABELS = {
    "register_docs": "登记文档确认",
    "create_page": "页面整理确认",
}
_RAW_PREFIX = "raw/"
_WORKSPACE_PREFIX = "工作区/"
_WORKSPACE_LOCATION = "工作区"
_DRAFT_STATUS = "草稿"

# 旧侧匹配只读这些台账关键列，避免把密级/来源等通用词当锚点。
_MATCH_COLUMNS = ("标题", "文号", "摘要页", "原文路径", "正文路径")
_RAW_MATCH_COLUMNS = ("标题", "文号", "摘要页", "原文路径", "正文路径", "发文机关")
_WIKI_DIRECTORIES = ("wiki/sources", "wiki/topics", "wiki/entities")
_WIKI_SOURCE_FIELDS = ("source_path", "sources", "source")

_COLUMN_ALIASES = {
    "时间": ("日期",),
    "文号": ("文号",),
    "状态": ("状态",),
    "标题": ("标题",),
}

# 候选与判定按 definition 的固定字段；这些是契约结构的本地校验用名。
_CANDIDATE_KEYS = (
    "candidate_id",
    "anchor",
    "attribute",
    "mode",
    "new_side",
    "old_side",
    "evidence",
    "hard",
)


class ConflictCliError(Exception):
    """CLI 可控错误：``code`` / 面向人的 ``message`` / ``exit_code``。"""

    def __init__(self, code, message, exit_code=1):
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code


class _JsonArgumentParser(argparse.ArgumentParser):
    """argparse 错误/帮助转成 JSON 信封，不往 stdout/stderr 打纯文本。"""

    def error(self, message):
        raise ConflictCliError("invalid_arguments", message, exit_code=2)

    def print_help(self, file=None):
        raise _HelpRequested(self.format_help())


class _HelpRequested(Exception):
    """``--help`` 请求；由 ``main`` 包装成 JSON 成功信封。"""

    def __init__(self, text):
        super().__init__(text)
        self.text = text


def _build_parser():
    parser = _JsonArgumentParser(prog="conflicts.py")
    subparsers = parser.add_subparsers(dest="command")
    subparsers.required = True
    check = subparsers.add_parser("check")
    check.add_argument("--root", required=True)
    check.add_argument("--operation", required=True)
    check.add_argument("--input", required=True)
    check.add_argument("--judgments")
    check.add_argument("--dry-run", action="store_true")
    check.add_argument("--project")
    check.add_argument("--operator")
    check.add_argument("--session-id", dest="session_id")
    check.add_argument("--json", action="store_true")
    resolve = subparsers.add_parser("resolve")
    resolve.add_argument("--root", required=True)
    resolve.add_argument("--id", dest="ids", action="append")
    resolve.add_argument("--all-pending", dest="all_pending", action="store_true")
    resolve.add_argument("--choice", required=True)
    resolve.add_argument("--note")
    resolve.add_argument("--date")
    resolve.add_argument("--page")
    resolve.add_argument("--dry-run", action="store_true")
    resolve.add_argument("--project")
    resolve.add_argument("--operator")
    resolve.add_argument("--json", action="store_true")
    return parser


# --------------------------------------------------------------------------- #
# 输出信封
# --------------------------------------------------------------------------- #


def _write_stdout(payload):
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    stream = sys.stdout
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        buffer.write(text.encode("utf-8"))
        buffer.flush()
    else:
        stream.write(text)
        stream.flush()


def _emit_success(data, warnings=None):
    _write_stdout(
        {
            "ok": True,
            "code": "ok",
            "message": "",
            "data": data,
            "warnings": list(warnings or []),
            "errors": [],
        }
    )
    return 0


def _failure_message(detail):
    if isinstance(detail, str) and detail.startswith(_FIXED_FAILURE_PREFIX):
        return detail
    return "%s：%s" % (_FIXED_FAILURE_PREFIX, detail)


def _emit_failure(code, message, exit_code):
    _write_stdout(
        {
            "ok": False,
            "code": code,
            "message": _failure_message(message),
            "data": {},
            "warnings": [],
            "errors": [],
        }
    )
    return exit_code


def _store_error_exit(code):
    if code in ("invalid_root", "invalid_project"):
        return 2
    if code == "commit_failed":
        return 4
    return 1


def _journal_error_mapping(code):
    """把 T009 原样上抛的 ``journal.JournalError`` 映射进契约错误码。"""
    if code in ("commit_failed", "journal_unrecoverable", "journal_too_large"):
        return "commit_failed", 4
    return "invalid_input", 2


# --------------------------------------------------------------------------- #
# 输入解析与校验
# --------------------------------------------------------------------------- #


def _nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def _load_input_document(input_arg):
    if input_arg == "-":
        try:
            raw = sys.stdin.read()
        except Exception as exc:  # 读取 stdin 失败按解析/环境错误处理
            raise ConflictCliError(
                "invalid_json", "读取标准输入失败：%s" % exc, exit_code=2
            )
        if isinstance(raw, bytes):
            try:
                raw = raw.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise ConflictCliError(
                    "invalid_json", "标准输入不是合法 UTF-8：%s" % exc, exit_code=2
                )
    else:
        try:
            with open(input_arg, "rb") as handle:
                data = handle.read()
        except OSError as exc:
            raise ConflictCliError(
                "invalid_json",
                "无法读取输入文件 %r：%s" % (input_arg, exc),
                exit_code=2,
            )
        try:
            raw = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ConflictCliError(
                "invalid_json", "输入文件不是合法 UTF-8：%s" % exc, exit_code=2
            )
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise ConflictCliError(
            "invalid_json", "输入 JSON 无法解析：%s" % exc, exit_code=2
        )


def _validate_relative_path(path, label):
    if not isinstance(path, str) or not path.strip():
        raise ConflictCliError("invalid_input", "%s 必须是非空字符串" % label, 1)
    if "\\" in path:
        raise ConflictCliError(
            "invalid_input", "%s 必须使用 / 分隔：%r" % (label, path), 1
        )
    if path.startswith("/") or _DRIVE_RE.match(path):
        raise ConflictCliError(
            "invalid_input", "%s 不得是绝对路径：%r" % (label, path), 1
        )
    if ".." in path.split("/"):
        raise ConflictCliError(
            "invalid_input", "%s 不得包含 .. 段：%r" % (label, path), 1
        )


def _validate_items(document):
    if not isinstance(document, dict):
        raise ConflictCliError("invalid_input", "输入 JSON 顶层必须是对象", 1)
    if "items" not in document or not isinstance(document["items"], list):
        raise ConflictCliError("invalid_input", "输入缺少 items 数组", 1)
    items = []
    for index, raw_item in enumerate(document["items"]):
        label = "items[%d]" % index
        if not isinstance(raw_item, dict):
            raise ConflictCliError("invalid_input", "%s 必须是对象" % label, 1)
        anchor = raw_item.get("anchor")
        if not isinstance(anchor, dict):
            raise ConflictCliError(
                "invalid_input", "%s.anchor 必须是对象" % label, 1
            )
        if not _nonempty(anchor.get("kind")):
            raise ConflictCliError(
                "invalid_input", "%s.anchor.kind 必须是非空字符串" % label, 1
            )
        if not _nonempty(anchor.get("id")):
            raise ConflictCliError(
                "invalid_input", "%s.anchor.id 必须是非空字符串" % label, 1
            )
        attribute = raw_item.get("attribute")
        if not _nonempty(attribute):
            raise ConflictCliError(
                "invalid_input", "%s.attribute 必须是非空字符串" % label, 1
            )
        side = raw_item.get("side")
        if not isinstance(side, dict):
            raise ConflictCliError(
                "invalid_input", "%s.side 必须是对象" % label, 1
            )
        _validate_relative_path(side.get("path"), "%s.side.path" % label)
        if not _nonempty(side.get("location")):
            raise ConflictCliError(
                "invalid_input", "%s.side.location 必须是非空字符串" % label, 1
            )
        if not _nonempty(side.get("quote")):
            raise ConflictCliError(
                "invalid_input", "%s.side.quote 必须是非空字符串" % label, 1
            )
        evidence = raw_item.get("evidence")
        if not isinstance(evidence, list):
            raise ConflictCliError(
                "invalid_input", "%s.evidence 必须是字符串数组" % label, 1
            )
        for ev_index, evidence_item in enumerate(evidence):
            if not _nonempty(evidence_item):
                raise ConflictCliError(
                    "invalid_input",
                    "%s.evidence[%d] 必须是非空字符串" % (label, ev_index),
                    1,
                )
        facts_in = raw_item.get("facts", {})
        if facts_in is None:
            facts_in = {}
        if not isinstance(facts_in, dict):
            raise ConflictCliError(
                "invalid_input", "%s.facts 必须是对象" % label, 1
            )
        facts = {}
        for key, value in facts_in.items():
            if value is None:
                continue
            if not isinstance(value, str):
                raise ConflictCliError(
                    "invalid_input",
                    "%s.facts.%s 必须是字符串或 null" % (label, key),
                    1,
                )
            facts[key] = value
        items.append(
            {
                "anchor": {"kind": anchor["kind"], "id": anchor["id"]},
                "attribute": attribute,
                "side": {
                    "path": side["path"],
                    "location": side["location"],
                    "quote": side["quote"],
                },
                "facts": facts,
                "evidence": list(evidence),
            }
        )
    return items


# --------------------------------------------------------------------------- #
# 归一化与字段抽取
# --------------------------------------------------------------------------- #


def _norm(text, definition=None):
    if not isinstance(text, str):
        return ""
    active = definition if definition is not None else _ACTIVE_DEFINITION
    return conflict_store.normalize(text, active)


def _compare_key(text):
    value = _norm(text)
    if _ID_LIKE_RE.match(value):
        return value.upper().replace("-", "").replace("_", "")
    return value


def _same_token(left, right):
    if not _nonempty(left) or not _nonempty(right):
        return False
    return _compare_key(left) == _compare_key(right)


def _split_aliases(value):
    if not isinstance(value, str) or not value.strip():
        return []
    parts = [part for part in _ALIAS_SPLIT_RE.split(value.strip()) if part.strip()]
    if value.strip() not in parts:
        parts.insert(0, value.strip())
    return parts


def _normalize_vocabulary(values):
    """归一化已知姓名/别名词表，去重并按字典序稳定返回。"""
    seen = set()
    for value in values or ():
        if not isinstance(value, str):
            continue
        normalized = _norm(value)
        if normalized and len(normalized) >= 2:
            seen.add(normalized)
    return tuple(sorted(seen))


def _mentions(raw_text, token, known_tokens=()):
    """边界感知的实体提及：ID 禁贴 ASCII 字母数字；中文按已知更长词表消歧。

    ``known_tokens`` 为已归一化的工作区已知姓名/别名词表。中文散文允许相邻
    CJK 字（「经询问张三」「张三系……」），只有当匹配位置被更长的已知词
    （如已登记的「张三丰」）完整覆盖时才拒绝，避免短名命中长名。
    """
    raw_norm = _norm(raw_text)
    token_norm = _norm(token)
    if not raw_norm or len(token_norm) < 2:
        return False
    has_ascii_alnum = bool(_ASCII_ALNUM_RE.search(token_norm))
    has_cjk = bool(_CJK_RE.search(token_norm))
    longer_known = ()
    if has_cjk:
        longer_known = tuple(
            known
            for known in (known_tokens or ())
            if len(known) > len(token_norm) and token_norm in known
        )
    flags = re.IGNORECASE if has_ascii_alnum else 0
    for match in re.finditer(re.escape(token_norm), raw_norm, flags):
        start, end = match.span()
        prev_char = raw_norm[start - 1] if start > 0 else ""
        next_char = raw_norm[end] if end < len(raw_norm) else ""
        if has_ascii_alnum:
            if (prev_char and _ASCII_ALNUM_RE.match(prev_char)) or (
                next_char and _ASCII_ALNUM_RE.match(next_char)
            ):
                continue
        if longer_known:
            covered = False
            for known in longer_known:
                search_from = 0
                while True:
                    known_start = raw_norm.find(known, search_from)
                    if known_start < 0:
                        break
                    if (
                        known_start <= start
                        and known_start + len(known) >= end
                    ):
                        covered = True
                        break
                    search_from = known_start + 1
                if covered:
                    break
            if covered:
                continue
        return True
    return False


def _pattern_value(raw_text, attribute):
    if attribute == "身份证号":
        match = re.search(
            r"(?<![0-9A-Za-z])(\d{17}[\dXx])(?![0-9A-Za-z])", raw_text
        )
        return match.group(1) if match else None
    if attribute == "金额":
        match = re.search(
            r"((?:人民币|RMB|¥|￥)?\s*\d[\d,]*(?:\.\d+)?\s*(?:万元|元))",
            raw_text,
        )
        return match.group(1).strip() if match else None
    if attribute == "时间":
        match = re.search(
            r"(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?"
            r"(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)",
            raw_text,
        )
        return match.group(1) if match else None
    if attribute == "文号":
        match = re.search(
            r"([A-Za-z一-鿿0-9]{1,16}[〔\[（(]\d{4}[〕\]）)]\s*\d+\s*号"
            r"|第\s*\d+\s*号)",
            raw_text,
        )
        return match.group(1) if match else None
    if attribute == "状态":
        match = re.search(r"状态\s*[:：=]\s*([^\s|｜,，;；。]+)", raw_text)
        return match.group(1) if match else None
    if attribute == "标题":
        match = re.match(r"^#{1,6}\s*(.+)$", raw_text)
        return match.group(1).strip() if match else None
    return None


def _extract_row_value(record, attribute):
    cells = record.get("cells") or {}
    raw_text = record.get("text") or record.get("quote") or ""
    if attribute in cells:
        value = cells[attribute]
        if _nonempty(value):
            return value.strip()
    for column in _COLUMN_ALIASES.get(attribute, ()):
        if column in cells:
            value = cells[column]
            if _nonempty(value):
                return value.strip()
    match = re.search(
        re.escape(attribute) + r"\s*[:：=]\s*([^|｜,，;；。\s]+)", raw_text
    )
    if match:
        return match.group(1).strip()
    return _pattern_value(raw_text, attribute)


# --------------------------------------------------------------------------- #
# KB 旧侧索引（台账 live 行 > raw 原文 / wiki 页；工作区草稿排除）
# --------------------------------------------------------------------------- #


_ATTR_LABEL_START_RE = re.compile(
    r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?"
    r"(?:\*\*)?(?:状态|身份|身份证号?|金额|时间|日期|文号|标题)(?:\*\*)?"
    r"(?:\s*[:：=]\s*|\s+)"
)
_DATE_START_RE = re.compile(
    r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?"
    r"\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?"
)
_DOC_NO_START_RE = re.compile(
    r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?"
    r"[A-Za-z一-鿿0-9]{1,16}[〔\[（(]\d{4}[〕\]）)]\s*\d+\s*号"
)
_ID_CARD_START_RE = re.compile(
    r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?\d{17}[\dXx](?![0-9A-Za-z])"
)
_AMOUNT_START_RE = re.compile(
    r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?"
    r"(?:人民币|RMB|¥|￥)?\s*\d[\d,]*(?:\.\d+)?\s*(?:万元|元)"
)
_PAREN_ID_RE = re.compile(r"[（(][A-Za-z0-9._-]+[）)]")
_BARE_TRIM_RE = re.compile(
    r"[\s`#*_>\-:：,，。.;；!?！？()（）\[\]【】、/\\|]+"
)


def _is_heading_line(text):
    return text.lstrip().startswith("#")


def _is_attribute_context_line(line):
    if not isinstance(line, str):
        return False
    stripped = line.strip()
    if not stripped or _is_heading_line(stripped):
        return False
    return bool(
        _ATTR_LABEL_START_RE.match(stripped)
        or _DATE_START_RE.match(stripped)
        or _DOC_NO_START_RE.match(stripped)
        or _ID_CARD_START_RE.match(stripped)
        or _AMOUNT_START_RE.match(stripped)
    )


def _is_bare_anchor_line(text, tokens, allow_parenthetical_id=True):
    if not isinstance(text, str) or not text.strip():
        return False
    remainder = re.sub(
        r"^\s*(?:[-*+]\s+|\d+[.、)]\s+|>\s*)?", "", text
    )
    remainder = _norm(remainder)
    for token in tokens:
        token_norm = _norm(token)
        if not token_norm:
            continue
        flags = (
            re.IGNORECASE
            if _ASCII_ALNUM_RE.search(token_norm)
            else 0
        )
        remainder = re.sub(
            re.escape(token_norm), "", remainder, flags=flags
        )
    if allow_parenthetical_id:
        remainder = _PAREN_ID_RE.sub("", remainder)
    return _BARE_TRIM_RE.sub("", remainder) == ""


def _contextual_anchor_lines(
    layout_lines, tokens, skip_bare_mentions=False, known_tokens=()
):
    """只保留锚点关联行：命中行，或标题/裸锚点行同段落的属性上下行。"""
    entries = []
    for line_no, raw_line in layout_lines:
        stripped = (raw_line or "").strip()
        mention = bool(stripped) and any(
            _mentions(stripped, token, known_tokens) for token in tokens
        )
        entries.append(
            {
                "line_no": line_no,
                "text": stripped,
                "blank": not stripped,
                "heading": _is_heading_line(stripped),
                "mentions": mention,
            }
        )
    selected = {}
    for index, entry in enumerate(entries):
        if entry["blank"] or not entry["mentions"]:
            continue
        bare_context = _is_bare_anchor_line(entry["text"], tokens)
        bare_anchor = _is_bare_anchor_line(
            entry["text"], tokens, allow_parenthetical_id=False
        )
        if not entry["heading"] and not (
            bare_anchor and skip_bare_mentions
        ):
            selected[index] = {
                "line_no": entry["line_no"],
                "text": entry["text"],
                "mentions_anchor": True,
                "bare_anchor": bare_anchor,
                "context_anchor": False,
            }
        if not entry["heading"] and not bare_context:
            continue
        cursor = index + 1
        while cursor < len(entries):
            follower = entries[cursor]
            if follower["blank"] or follower["heading"]:
                break
            if follower["mentions"]:
                follower_bare = _is_bare_anchor_line(
                    follower["text"], tokens, allow_parenthetical_id=False
                )
                if not (follower_bare and skip_bare_mentions):
                    selected.setdefault(
                        cursor,
                        {
                            "line_no": follower["line_no"],
                            "text": follower["text"],
                            "mentions_anchor": True,
                            "bare_anchor": follower_bare,
                            "context_anchor": False,
                        },
                    )
                cursor += 1
                continue
            if _is_attribute_context_line(follower["text"]):
                selected.setdefault(
                    cursor,
                    {
                        "line_no": follower["line_no"],
                        "text": follower["text"],
                        "mentions_anchor": False,
                        "bare_anchor": False,
                        "context_anchor": True,
                    },
                )
                cursor += 1
                continue
            break
    return [selected[key] for key in sorted(selected)]


def _normalize_rel_path(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    normalized = conflict_store.normalize_path(value).strip()
    if not normalized:
        return ""
    try:
        _validate_relative_path(normalized, "path")
    except ConflictCliError:
        return ""
    return normalized


class _KbIndex(object):
    """KB 只读旧侧索引：台账 live 行、wiki 页与按需读取的 raw 原文。"""

    def __init__(self, root, definition):
        self.root = os.path.realpath(root)
        self.definition = definition
        self.aliases = self._load_aliases()
        self.rows = self._load_ledger_rows()
        self.wiki_pages = self._load_wiki_pages()
        self.known_tokens = self._build_known_tokens()
        self._raw_text_cache = {}
        self._anchor_cache = {}

    def _build_known_tokens(self):
        values = []
        for alias, canonical in self.aliases.items():
            values.append(alias)
            values.append(canonical)
        for page in self.wiki_pages:
            values.extend(page.get("meta_tokens", ()))
        return _normalize_vocabulary(values)

    def _load_aliases(self):
        schema_path = fsops.resolve_within(self.root, ".kb-schema.md")
        if not os.path.isfile(schema_path):
            return {}
        try:
            aliases, _warnings = schema.load_aliases(self.root)
        except schema.SchemaError as exc:
            raise ConflictCliError(
                "invalid_input", "无法读取 .kb-schema.md：%s" % exc.message, 1
            )
        return aliases

    def _is_workspace_row(self, row):
        path = _normalize_rel_path(row.get("原文路径", ""))
        location = (row.get("存放位置") or "").strip()
        status = (row.get("状态") or "").strip()
        return (
            path.startswith(_WORKSPACE_PREFIX)
            or location == _WORKSPACE_LOCATION
            or status == _DRAFT_STATUS
        )

    def _load_ledger_rows(self):
        ledger_path = os.path.join(self.root, constants.LEDGER_NAME)
        if not os.path.isfile(ledger_path):
            return []
        try:
            ledger = tsv.read_ledger(self.root)
        except tsv.LedgerError as exc:
            raise ConflictCliError(
                "invalid_input", "无法读取台账 %s：%s" % (constants.LEDGER_NAME, exc), 1
            )
        records = []
        for order, (line_no, row) in enumerate(
            enumerate(tsv.live_rows(ledger["rows"]), 2)
        ):
            if self._is_workspace_row(row):
                continue
            raw_path = _normalize_rel_path(row.get("原文路径", ""))
            if not raw_path.startswith(_RAW_PREFIX):
                continue
            quote = "\t".join(
                row.get(column, "") for column in constants.LEDGER_COLUMNS
            )
            location = raw_path or ("第%d行" % line_no)
            records.append(
                {
                    "tier": "raw",
                    "kind": "ledger",
                    "path": constants.LEDGER_NAME,
                    "location": location,
                    "quote": quote,
                    "text": quote,
                    "cells": dict(row),
                    "raw_path": raw_path,
                    "summary_path": _normalize_rel_path(row.get("摘要页", "")),
                    "text_path": _normalize_rel_path(row.get("正文路径", "")),
                    "line_no": line_no,
                    "order": order,
                    "is_heading": False,
                }
            )
        return records

    def _walk_wiki(self):
        found = []
        for relative_dir in _WIKI_DIRECTORIES:
            base = os.path.join(self.root, *relative_dir.split("/"))
            if not os.path.isdir(base):
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames.sort()
                for name in sorted(filenames):
                    if not name.lower().endswith(".md"):
                        continue
                    full = os.path.join(dirpath, name)
                    relative = os.path.relpath(full, self.root).replace(
                        "\\", "/"
                    )
                    found.append(relative)
        return sorted(set(found))

    def _load_wiki_pages(self):
        pages = []
        for relative in self._walk_wiki():
            try:
                with open(
                    fsops.resolve_within(self.root, relative), "rb"
                ) as handle:
                    raw = handle.read()
                text = raw.decode("utf-8-sig")
            except (fsops.OutsideRoot, OSError, UnicodeDecodeError):
                continue
            pages.append(self._parse_wiki_page(relative, text))
        return pages

    def _parse_wiki_page(self, relative, text):
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        full_lines = normalized.split("\n")
        metadata = {}
        body_lines = []
        if full_lines and full_lines[0].lstrip("﻿").strip() == "---":
            try:
                metadata, _body = frontmatter.parse(text)
            except frontmatter.FrontmatterError:
                metadata = {}
            closing = None
            for index in range(1, len(full_lines)):
                if full_lines[index] == "---":
                    closing = index
                    break
            if closing is not None:
                body_lines = [
                    (index + 1, full_lines[index])
                    for index in range(closing + 1, len(full_lines))
                ]
        if not body_lines:
            body_lines = [
                (index + 1, line)
                for index, line in enumerate(full_lines)
            ]

        # 复用 blocks.py：解析并识别托管块哨兵行，正文行仍按原文件行号参与比对。
        marker_lines = set()
        try:
            parsed_blocks = blocks.parse_blocks(normalized)
        except blocks.BlockError:
            parsed_blocks = []
        for block in parsed_blocks:
            marker_lines.add(block.begin_line + 1)
            marker_lines.add(block.end_line + 1)
        content = []
        layout_lines = []
        for line_no, line in body_lines:
            stripped = line.strip()
            if line_no in marker_lines:
                continue
            if stripped.startswith("<!--") and stripped.endswith("-->"):
                continue
            layout_lines.append((line_no, line))
            if not stripped:
                continue
            content.append((line_no, stripped))

        meta_tokens = []
        for field in ("title", "topic", "aliases", "alias"):
            value = metadata.get(field)
            if isinstance(value, list):
                for part in value:
                    if isinstance(part, str) and part.strip():
                        meta_tokens.append(part.strip())
            elif isinstance(value, str) and value.strip():
                parts = (
                    _split_aliases(value)
                    if field in ("aliases", "alias")
                    else [value.strip()]
                )
                meta_tokens.extend(parts)
        stem = os.path.splitext(os.path.basename(relative))[0]
        if stem:
            meta_tokens.append(stem)

        source_paths = set()
        for field in _WIKI_SOURCE_FIELDS:
            value = metadata.get(field)
            values = value if isinstance(value, list) else [value]
            for entry in values:
                if not isinstance(entry, str):
                    continue
                normalized_path = _normalize_rel_path(entry)
                if normalized_path.startswith(_RAW_PREFIX):
                    source_paths.add(normalized_path)
        return {
            "path": relative,
            "metadata": metadata,
            "meta_tokens": meta_tokens,
            "source_paths": source_paths,
            "lines": content,
            "layout_lines": layout_lines,
        }

    def _tokens_for(self, anchor):
        tokens = []

        def add(token):
            if not _nonempty(token):
                return
            key = _compare_key(token)
            if all(_compare_key(existing) != key for existing in tokens):
                tokens.append(token.strip())

        add(anchor["id"])
        id_key = _compare_key(anchor["id"])
        for alias, canonical in self.aliases.items():
            if _compare_key(alias) == id_key:
                add(canonical)
            if _compare_key(canonical) == id_key:
                add(alias)
        return tokens

    @staticmethod
    def _text_matches(text, tokens, known_tokens=()):
        if not _nonempty(text):
            return False
        for token in tokens:
            if _same_token(text, token) or _mentions(
                text, token, known_tokens
            ):
                return True
        return False

    def _matched_wiki_pages(self, tokens):
        matched = []
        for page in self.wiki_pages:
            meta_match = any(
                self._text_matches(
                    token_value, tokens, self.known_tokens
                )
                for token_value in page["meta_tokens"]
            )
            line_match = any(
                any(
                    _mentions(line, token, self.known_tokens)
                    for token in tokens
                )
                for _line_no, line in page["lines"]
            )
            if meta_match or line_match:
                matched.append(page)
        return matched

    def _raw_text_for_row(self, row):
        candidates = [row["raw_path"]]
        if row["text_path"]:
            candidates.append(row["text_path"])
        for relative in candidates:
            if relative in self._raw_text_cache:
                cached = self._raw_text_cache[relative]
                if cached is not None:
                    return relative, cached
                continue
            text = None
            try:
                full = fsops.resolve_within(self.root, relative)
                if os.path.isfile(full):
                    with open(full, "rb") as handle:
                        raw = handle.read()
                    try:
                        text = raw.decode("utf-8-sig")
                    except UnicodeDecodeError:
                        text = None
            except (fsops.OutsideRoot, OSError):
                text = None
            self._raw_text_cache[relative] = text
            if text is not None:
                return relative, text
        return None, None

    def _row_matches_tokens(self, row, tokens):
        for column in _RAW_MATCH_COLUMNS:
            value = row["cells"].get(column, "")
            if self._text_matches(value, tokens, self.known_tokens):
                return True
        stem = os.path.splitext(os.path.basename(row["raw_path"]))[0]
        return self._text_matches(stem, tokens, self.known_tokens)

    def _raw_line_records(self, row, source_path, text, tokens):
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        layout_lines = [
            (line_no, line)
            for line_no, line in enumerate(normalized.split("\n"), 1)
        ]
        records = []
        for entry in _contextual_anchor_lines(
            layout_lines, tokens, known_tokens=self.known_tokens
        ):
            records.append(
                {
                    "tier": "raw",
                    "kind": "raw_line",
                    "path": source_path,
                    "location": "第%d行" % entry["line_no"],
                    "quote": entry["text"],
                    "text": entry["text"],
                    "cells": {},
                    "line_no": entry["line_no"],
                    "is_heading": False,
                    "mentions_anchor": entry["mentions_anchor"],
                    "bare_anchor": entry.get("bare_anchor", False),
                    "context_anchor": entry["context_anchor"],
                }
            )
        return records

    def _wiki_line_records(self, page, tokens):
        records = []
        for entry in _contextual_anchor_lines(
            page.get("layout_lines", page["lines"]),
            tokens,
            skip_bare_mentions=True,
            known_tokens=self.known_tokens,
        ):
            records.append(
                {
                    "tier": "wiki",
                    "kind": "wiki_line",
                    "path": page["path"],
                    "location": "第%d行" % entry["line_no"],
                    "quote": entry["text"],
                    "text": entry["text"],
                    "cells": {},
                    "line_no": entry["line_no"],
                    "is_heading": False,
                    "mentions_anchor": entry["mentions_anchor"],
                    "bare_anchor": entry.get("bare_anchor", False),
                    "context_anchor": entry["context_anchor"],
                    "metadata": page["metadata"],
                }
            )
        return records

    def _records_for_anchor(self, anchor):
        cache_key = (anchor["kind"], anchor["id"])
        if cache_key in self._anchor_cache:
            return self._anchor_cache[cache_key]
        tokens = self._tokens_for(anchor)
        matched_pages = self._matched_wiki_pages(tokens)
        matched_wiki_paths = {page["path"] for page in matched_pages}
        linked_raw_paths = set()
        for page in matched_pages:
            linked_raw_paths.update(page["source_paths"])

        raw_records = []
        for row in self.rows:
            metadata_match = self._row_matches_tokens(row, tokens)
            linked = (
                row["raw_path"] in linked_raw_paths
                or (
                    row["summary_path"]
                    and row["summary_path"] in matched_wiki_paths
                )
            )
            if not metadata_match and not linked:
                continue
            source_path, text = self._raw_text_for_row(row)
            line_records = []
            if text is not None:
                line_records = self._raw_line_records(
                    row, source_path, text, tokens
                )
            if not metadata_match and not line_records:
                continue
            raw_records.extend(line_records)
            raw_records.append(row)

        wiki_records = []
        for page in matched_pages:
            wiki_records.extend(self._wiki_line_records(page, tokens))

        result = (tokens, raw_records, wiki_records)
        self._anchor_cache[cache_key] = result
        return result

    @staticmethod
    def _pick(records, attribute):
        if not records:
            return None, None
        line_records = [
            record for record in records if record.get("kind") != "ledger"
        ]
        ledger_records = [
            record for record in records if record.get("kind") == "ledger"
        ]
        if line_records:
            for record in line_records:
                value = _extract_row_value(record, attribute)
                if _nonempty(value):
                    return record, value.strip()
            mention_lines = [
                record
                for record in line_records
                if record.get("mentions_anchor")
                and not record.get("bare_anchor")
            ]
            if mention_lines:
                return mention_lines[0], None
            context_lines = [
                record
                for record in line_records
                if record.get("context_anchor")
            ]
            if context_lines:
                return context_lines[0], None
            return None, None
        # raw 无任何锚点关联行时才回退结构化台账列；无列值则宁漏不产出。
        for record in ledger_records:
            value = _extract_row_value(record, attribute)
            if _nonempty(value):
                return record, value.strip()
        return None, None

    def select_old(self, anchor, attribute):
        _tokens, raw_records, wiki_records = self._records_for_anchor(anchor)
        record, value = self._pick(raw_records, attribute)
        if record is not None:
            return record, value
        return self._pick(wiki_records, attribute)


# --------------------------------------------------------------------------- #
# 硬冲突、候选构造
# --------------------------------------------------------------------------- #


def _known_status_values():
    return {_norm(value) for value in constants.DOC_STATUSES}


def _compare_hard(attribute, new_value, old_value, hard_attributes, known_statuses):
    """返回 True=机械不等 / False=相等 / None=不可机械比对（转语义候选）。"""
    if attribute not in hard_attributes:
        return None
    if not _nonempty(new_value) or not _nonempty(old_value):
        return None
    new_norm = _norm(new_value)
    old_norm = _norm(old_value)
    if attribute == "状态":
        if new_norm not in known_statuses or old_norm not in known_statuses:
            return None
    return new_norm != old_norm


def _candidate_id(project, candidate, definition):
    id_spec = definition["id"]
    parts = [
        _norm(project),
        _norm(candidate["anchor"]["kind"]),
        _norm(candidate["anchor"]["id"]),
        _norm(candidate["attribute"]),
        candidate["mode"],
        conflict_store.normalize_path(candidate["old_side"]["path"], definition)
        + "#"
        + _norm(candidate["old_side"]["location"]),
        conflict_store.normalize_path(candidate["new_side"]["path"], definition)
        + "#"
        + _norm(candidate["new_side"]["location"]),
        _norm(candidate["old_side"]["quote"]),
        _norm(candidate["new_side"]["quote"]),
    ]
    payload = "|".join(parts)
    length = int(id_spec.get("length", 16))
    prefix = id_spec.get("candidate_prefix", "cp-")
    return prefix + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:length]


def _make_candidate(
    project, item, attribute, mode, old_record, hard_reason, definition
):
    new_side = {
        "path": item["side"]["path"],
        "location": item["side"]["location"],
        "quote": item["side"]["quote"],
    }
    old_side = {
        "path": old_record["path"],
        "location": old_record["location"],
        "quote": old_record["quote"],
    }
    hard = None
    if mode == "hard":
        matching = definition.get("matching", {})
        hard = {
            "type": matching.get("hard_type", "硬冲突"),
            "confidence": matching.get("hard_confidence", "须处理"),
            "reason": hard_reason,
        }
    candidate = {
        "candidate_id": "",
        "anchor": {"kind": item["anchor"]["kind"], "id": item["anchor"]["id"]},
        "attribute": attribute,
        "mode": mode,
        "new_side": new_side,
        "old_side": old_side,
        "evidence": list(item["evidence"]),
        "hard": hard,
    }
    candidate["candidate_id"] = _candidate_id(project, candidate, definition)
    return candidate


def _candidates_for_item(
    index, item, project, definition, hard_attributes, known_statuses
):
    anchor = item["anchor"]
    attribute = item["attribute"]
    facts = item["facts"]
    candidates = []
    main_fact_resolved = False

    fact_attributes = sorted(
        name
        for name, value in facts.items()
        if name in hard_attributes and _nonempty(value)
    )
    for fact_attribute in fact_attributes:
        old_record, old_value = index.select_old(anchor, fact_attribute)
        if old_record is None:
            continue
        mismatch = _compare_hard(
            fact_attribute,
            facts[fact_attribute],
            old_value,
            hard_attributes,
            known_statuses,
        )
        if fact_attribute == attribute and mismatch in (True, False):
            main_fact_resolved = True
        if mismatch is True:
            reason = "%s机械差异：新「%s」≠ 旧「%s」（%s#%s）" % (
                fact_attribute,
                facts[fact_attribute],
                old_value,
                old_record["path"],
                old_record["location"],
            )
            candidates.append(
                _make_candidate(
                    project,
                    item,
                    fact_attribute,
                    "hard",
                    old_record,
                    reason,
                    definition,
                )
            )

    if main_fact_resolved:
        return candidates

    old_record, _ = index.select_old(anchor, attribute)
    if old_record is None:
        return candidates
    if _norm(old_record["quote"]) == _norm(item["side"]["quote"]):
        return candidates
    candidates.append(
        _make_candidate(
            project, item, attribute, "semantic", old_record, None, definition
        )
    )
    return candidates


# --------------------------------------------------------------------------- #
# 判定期（--judgments）
# --------------------------------------------------------------------------- #


def _judgment_warning(index, rule, detail):
    return (
        index,
        "judgments[%d] 已丢弃（%s）：%s" % (index, rule, detail),
    )


def _inspect_side_value(value, label, side_keys, side_keys_set):
    if not isinstance(value, dict) or set(value.keys()) != side_keys_set:
        return None, "%s 必须恰好包含 %s 的非空字符串" % (
            label,
            "、".join(side_keys),
        )
    for side in side_keys:
        if not _nonempty(value.get(side)):
            return None, "%s.%s 必须是非空字符串" % (label, side)
    return {side: value[side] for side in side_keys}, None


def _inspect_judgments(raw_judgments, definition):
    spec = definition.get("judgment", {})
    keys = list(spec.get("keys", ()))
    keys_set = set(keys)
    side_keys = list(spec.get("side_keys", ()))
    side_keys_set = set(side_keys)
    semantic_types = set(spec.get("semantic_types", ()))
    raw_confidences = set(spec.get("raw_confidence_values", ()))
    valid = []
    warning_entries = []
    for index, raw in enumerate(raw_judgments):
        if not isinstance(raw, dict):
            warning_entries.append(
                _judgment_warning(index, "missing_any_key", "判定必须是对象")
            )
            continue
        if set(raw.keys()) != keys_set:
            missing = [key for key in keys if key not in raw]
            extra = sorted(key for key in raw if key not in keys_set)
            detail = "判定必须恰好包含 %s" % "、".join(keys)
            if missing:
                detail += "；缺少 %s" % "、".join(missing)
            if extra:
                detail += "；多余 %s" % "、".join(extra)
            warning_entries.append(
                _judgment_warning(index, "missing_any_key", detail)
            )
            continue
        quotes, quote_error = _inspect_side_value(
            raw["双方引用原文"], "双方引用原文", side_keys, side_keys_set
        )
        if quote_error is not None:
            warning_entries.append(
                _judgment_warning(index, "missing_any_side_quote", quote_error)
            )
            continue
        sources, source_error = _inspect_side_value(
            raw["双方出处"], "双方出处", side_keys, side_keys_set
        )
        if source_error is not None:
            warning_entries.append(
                _judgment_warning(index, "missing_any_side_source", source_error)
            )
            continue
        ctype = raw["类型"]
        if not isinstance(ctype, str) or ctype not in semantic_types:
            warning_entries.append(
                _judgment_warning(
                    index,
                    "unknown_type",
                    "类型必须属于 %s：%r"
                    % ("、".join(spec.get("semantic_types", ())), ctype),
                )
            )
            continue
        confidence = raw["置信度"]
        if not isinstance(confidence, str) or confidence not in raw_confidences:
            warning_entries.append(
                _judgment_warning(
                    index,
                    "unknown_confidence",
                    "置信度必须属于 %s：%r"
                    % (
                        "、".join(spec.get("raw_confidence_values", ())),
                        confidence,
                    ),
                )
            )
            continue
        valid.append(
            {
                "index": index,
                "type": ctype,
                "raw_confidence": confidence,
                "quotes": quotes,
                "sources": sources,
            }
        )
    return valid, warning_entries


def _source_ref(side):
    return "%s#%s" % (side["path"], side["location"])


def _quote_in_candidate_side(judged_quote, candidate_quote, definition):
    normalized = _norm(judged_quote, definition)
    if not normalized:
        return False
    return normalized in _norm(candidate_quote, definition)


def _judgment_quotes_match(judgment, candidate, definition):
    return _quote_in_candidate_side(
        judgment["quotes"]["本次"], candidate["new_side"]["quote"], definition
    ) and _quote_in_candidate_side(
        judgment["quotes"]["已有"], candidate["old_side"]["quote"], definition
    )


def _judgment_matches_candidate(judgment, candidate, definition):
    return (
        _judgment_quotes_match(judgment, candidate, definition)
        and judgment["sources"]["本次"] == _source_ref(candidate["new_side"])
        and judgment["sources"]["已有"] == _source_ref(candidate["old_side"])
    )


def _match_judgments(valid_judgments, candidates, definition, warning_entries):
    semantic_positions = [
        pos
        for pos, candidate in enumerate(candidates)
        if candidate.get("mode") == "semantic"
    ]
    consumed = set()
    matched_positions = {}
    for pos in semantic_positions:
        candidate = candidates[pos]
        for judgment in valid_judgments:
            if judgment["index"] in consumed:
                continue
            if _judgment_matches_candidate(judgment, candidate, definition):
                consumed.add(judgment["index"])
                matched_positions[pos] = judgment
                break
    for judgment in valid_judgments:
        if judgment["index"] in consumed:
            continue
        if any(
            _judgment_matches_candidate(judgment, candidates[pos], definition)
            for pos in semantic_positions
        ):
            continue
        quotes_match_any = any(
            _judgment_quotes_match(judgment, candidates[pos], definition)
            for pos in semantic_positions
        )
        if quotes_match_any:
            warning_entries.append(
                _judgment_warning(
                    judgment["index"],
                    "source_mismatch_with_candidate",
                    "出处必须等于同一候选对应侧的 path#location",
                )
            )
        else:
            warning_entries.append(
                _judgment_warning(
                    judgment["index"],
                    "quote_not_substring_of_candidate",
                    "双方引文必须是同一候选对应侧 quote 的子串",
                )
            )
    return matched_positions


def _judged_specs(candidates, matched_positions, definition):
    matching = definition.get("matching", {})
    confidence_map = definition.get("judgment", {}).get(
        "semantic_type_confidence", {}
    )
    specs = []
    for pos, candidate in enumerate(candidates):
        if candidate.get("mode") == "hard":
            hard = candidate.get("hard") or {}
            specs.append(
                {
                    "candidate": candidate,
                    "type": hard.get(
                        "type", matching.get("hard_type", "硬冲突")
                    ),
                    "confidence": hard.get(
                        "confidence", matching.get("hard_confidence", "须处理")
                    ),
                }
            )
        elif pos in matched_positions:
            judgment = matched_positions[pos]
            ctype = judgment["type"]
            specs.append(
                {
                    "candidate": candidate,
                    "type": ctype,
                    "confidence": confidence_map[ctype][
                        judgment["raw_confidence"]
                    ],
                }
            )
    return specs


def _now_iso():
    return index.now_timestamp()


def _operation_record(args):
    return {
        "kind": args.operation,
        "label": _OPERATION_LABELS.get(args.operation, args.operation),
        "session_id": args.session_id,
    }


def _build_conflict_record(spec, project, operation, discovered_at, definition):
    candidate = spec["candidate"]
    new_side = dict(candidate["new_side"])
    old_side = dict(candidate["old_side"])
    key = conflict_store.make_key(
        candidate["anchor"],
        candidate["attribute"],
        old_side,
        new_side,
        definition,
    )
    ctype = spec["type"]
    return {
        "id": conflict_store.make_conflict_id(project, ctype, key, definition),
        "key": key,
        "status": "待处理",
        "type": ctype,
        "confidence": spec["confidence"],
        "new_side": new_side,
        "old_side": old_side,
        "evidence": list(candidate["evidence"]),
        "discovered_at": discovered_at,
        "operation": dict(operation),
        "fingerprint": conflict_store.make_fingerprint(
            new_side, old_side, definition
        ),
        "resolution": None,
    }


def _merge_judged_records(specs, conflict_file, project, operation, definition):
    existing_records = list(conflict_file.records)
    working_records = list(existing_records)
    working_by_id = {record["id"]: record for record in working_records}
    non_conflict_records = sorted(
        (
            record
            for record in existing_records
            if record.get("status") == "已处理"
            and isinstance(record.get("resolution"), dict)
            and record["resolution"].get("choice") == "非冲突"
        ),
        key=lambda record: record["id"],
    )
    discovered_at = _now_iso()
    new_ids = []
    existing_pending = []
    suppressed = []
    suppressed_seen = set()
    display = {}
    for spec in specs:
        candidate = spec["candidate"]
        fingerprint = conflict_store.make_fingerprint(
            candidate["new_side"], candidate["old_side"], definition
        )
        suppressed_record = None
        for record in non_conflict_records:
            if record["fingerprint"] == fingerprint:
                suppressed_record = record
                break
        if suppressed_record is not None:
            entry_key = (candidate["candidate_id"], suppressed_record["id"])
            if entry_key not in suppressed_seen:
                suppressed_seen.add(entry_key)
                suppressed.append(
                    {
                        "candidate_id": candidate["candidate_id"],
                        "conflict_id": suppressed_record["id"],
                    }
                )
            continue
        record = _build_conflict_record(
            spec, project, operation, discovered_at, definition
        )
        record_id = record["id"]
        existing = working_by_id.get(record_id)
        if existing is not None:
            status = existing.get("status")
            if status == "待处理":
                display[record_id] = existing
            elif status == "待核实":
                if record_id not in existing_pending:
                    existing_pending.append(record_id)
                display[record_id] = existing
            continue
        working_records.append(record)
        working_by_id[record_id] = record
        new_ids.append(record_id)
        display[record_id] = record
    conflicts = [display[record_id] for record_id in sorted(display)]
    return (
        working_records,
        sorted(new_ids),
        sorted(existing_pending),
        suppressed,
        conflicts,
    )


def _render_session_block(conflicts, definition):
    if not conflicts:
        return ""
    messages = definition.get("messages", {})
    header_template = messages.get(
        "session_block_header", "### 冲突 {index} · {type} · {confidence}"
    )
    field_templates = messages.get("session_block_fields", {})
    blocks_text = []
    for index, record in enumerate(conflicts, 1):
        new_side = record["new_side"]
        old_side = record["old_side"]
        new_desc = "%s：%s#%s「%s」" % (
            record["id"],
            new_side["path"],
            new_side["location"],
            new_side["quote"],
        )
        old_desc = "%s#%s「%s」" % (
            old_side["path"],
            old_side["location"],
            old_side["quote"],
        )
        evidence = "、".join(record.get("evidence") or []) or "无"
        header = (
            header_template.replace("{index}", str(index))
            .replace("{type}", record["type"])
            .replace("{confidence}", record["confidence"])
        )
        lines = [header]
        for field_name, template in field_templates.items():
            line = template
            if field_name == "本次":
                line = line.replace("{new_desc}", new_desc)
            elif field_name == "已有":
                line = line.replace("{old_desc}", old_desc)
            elif field_name == "依据":
                line = line.replace("{evidence}", evidence)
            lines.append(line)
        blocks_text.append("\n".join(lines))
    return "\n\n".join(blocks_text)


def _validate_judgments_document(document):
    if (
        not isinstance(document, dict)
        or set(document.keys()) != {"judgments"}
        or not isinstance(document.get("judgments"), list)
    ):
        raise ConflictCliError(
            "invalid_input",
            "判定 JSON 顶层必须恰好包含 judgments 数组",
            exit_code=2,
        )


def _run_judged_check(
    args, definition, conflict_file, items, candidates, judgments_document
):
    valid_judgments, warning_entries = _inspect_judgments(
        judgments_document["judgments"], definition
    )
    matched_positions = _match_judgments(
        valid_judgments, candidates, definition, warning_entries
    )
    specs = _judged_specs(candidates, matched_positions, definition)
    operation = _operation_record(args)
    (
        working_records,
        new_ids,
        existing_pending,
        suppressed,
        conflicts,
    ) = _merge_judged_records(
        specs, conflict_file, conflict_file.project, operation, definition
    )
    need_write = (not conflict_file.exists) or bool(new_ids)
    file_created = False
    if need_write:
        conflict_data = {
            "version": conflict_file.version,
            "project": conflict_file.project,
            "records": working_records,
        }
        result = conflict_store.write_conflict_file(
            args.root,
            conflict_data,
            project=conflict_file.project,
            definition=definition,
            dry_run=bool(args.dry_run),
        )
        file_created = bool(result.get("file_created")) and not args.dry_run
    compared_count = len(items)
    messages = definition.get("messages", {})
    if conflicts:
        receipt = None
    else:
        receipt = (
            messages.get("no_conflict", {}).get(
                "kb", "已比对：与知识库无冲突（比对 {count} 个对象）"
            ).replace("{count}", str(compared_count))
        )
    session_block = _render_session_block(conflicts, definition)
    data = {
        "mode": "judged",
        "dry_run": bool(args.dry_run),
        "project": conflict_file.project,
        "operation": args.operation,
        "compared_count": compared_count,
        "file_created": file_created,
        "new_ids": new_ids,
        "existing_pending": existing_pending,
        "suppressed": suppressed,
        "conflicts": conflicts,
        "session_block": session_block,
        "receipt": receipt,
    }
    warnings = [
        message
        for _, message in sorted(warning_entries, key=lambda entry: entry[0])
    ]
    return _emit_success(data, warnings=warnings)


# --------------------------------------------------------------------------- #
# check 入口
# --------------------------------------------------------------------------- #


def _run_check(args):
    global _ACTIVE_DEFINITION
    definition = conflict_store.load_definition()
    previous = _ACTIVE_DEFINITION
    _ACTIVE_DEFINITION = definition
    try:
        return _run_check_loaded(args, definition)
    finally:
        _ACTIVE_DEFINITION = previous


def _recover_journal_before_read(args):
    """非 dry-run 且将要写盘时，在读取现有冲突文件前恢复残留 journal。

    `check --judgments` 与 `resolve` 会基于现有 `.conflicts.json` 的 project /
    records 合并或裁决并写盘；残留 journal 若不先回滚，可能读到崩溃中间态。
    候选期（`check` 无 `--judgments`）是零写路径，不得恢复 journal 或改动磁盘。
    """
    if args.dry_run:
        return
    try:
        conflict_store.recover_journal(args.root)
    except OSError as exc:
        raise ConflictCliError(
            "commit_failed",
            "恢复残留 journal 失败：%s" % exc,
            exit_code=4,
        )


def _run_check_loaded(args, definition):
    operations = definition.get("operations", {})
    kb_operations = tuple(operations.get("kb", ()))
    if args.operation not in kb_operations:
        raise ConflictCliError(
            "unknown_operation", "未知 operation：%r" % args.operation, exit_code=2
        )

    if args.judgments is not None:
        _recover_journal_before_read(args)
    conflict_file = conflict_store.read_conflict_file(
        args.root, project=args.project, definition=definition
    )
    document = _load_input_document(args.input)
    items = _validate_items(document)
    judgments_document = None
    if args.judgments is not None:
        judgments_document = _load_input_document(args.judgments)
        _validate_judgments_document(judgments_document)

    matching = definition.get("matching", {})
    hard_attributes = tuple(matching.get("hard_attributes", ()))
    known_statuses = _known_status_values()

    candidates = []
    if items:
        index = _KbIndex(os.path.realpath(args.root), definition)
        for item in items:
            candidates.extend(
                _candidates_for_item(
                    index,
                    item,
                    conflict_file.project,
                    definition,
                    hard_attributes,
                    known_statuses,
                )
            )

    if args.judgments is not None:
        return _run_judged_check(
            args,
            definition,
            conflict_file,
            items,
            candidates,
            judgments_document,
        )

    data = {
        "mode": "candidates",
        "dry_run": bool(args.dry_run),
        "project": conflict_file.project,
        "operation": args.operation,
        "compared_count": len(items),
        "candidates": candidates,
    }
    return _emit_success(data)


# --------------------------------------------------------------------------- #
# resolve 入口（T011）
# --------------------------------------------------------------------------- #


def _resolve_cli_request(args, definition):
    ids = list(args.ids or [])
    if args.all_pending and ids:
        raise ConflictCliError(
            "invalid_arguments",
            "`--id` 与 `--all-pending` 互斥，必须且只能选一种",
            exit_code=2,
        )
    if not args.all_pending and not ids:
        raise ConflictCliError(
            "invalid_arguments",
            "必须提供至少一个 `--id` 或 `--all-pending`",
            exit_code=2,
        )
    for value in ids:
        if not isinstance(value, str) or not value.strip():
            raise ConflictCliError(
                "invalid_arguments",
                "`--id` 必须是非空字符串：%r" % (value,),
                exit_code=2,
            )
    choices = [
        item["key"] for item in definition["storage"]["choices"]
    ]
    if not isinstance(args.choice, str) or args.choice not in choices:
        raise ConflictCliError(
            "invalid_choice",
            "非法选项：%r（允许：%s）" % (args.choice, "、".join(choices)),
            exit_code=1,
        )
    if args.all_pending and args.choice != "以新为准":
        raise ConflictCliError(
            "batch_choice_not_allowed",
            "`--all-pending` 仅允许选择「以新为准」，得到：%r"
            % (args.choice,),
            exit_code=1,
        )
    if args.date is None:
        date_value = datetime.date.today().isoformat()
    else:
        date_value = args.date
        if not isinstance(date_value, str) or not _RESOLVE_DATE_RE.match(
            date_value
        ):
            raise ConflictCliError(
                "invalid_arguments",
                "`--date` 必须是 YYYY-MM-DD：%r" % (date_value,),
                exit_code=2,
            )
        try:
            datetime.date.fromisoformat(date_value)
        except ValueError:
            raise ConflictCliError(
                "invalid_arguments",
                "`--date` 不是合法日期：%r" % (date_value,),
                exit_code=2,
            )
    return ids, date_value


def _plan_resolve(records, ids, all_pending, choice, resolution):
    by_id = {record["id"]: (index, record) for index, record in enumerate(records)}
    targets = []
    if all_pending:
        targets = sorted(
            (
                (index, record)
                for index, record in enumerate(records)
                if record["status"] in ("待处理", "待核实")
            ),
            key=lambda pair: pair[1]["id"],
        )
    else:
        seen = set()
        for record_id in ids:
            if record_id in seen:
                continue
            seen.add(record_id)
            entry = by_id.get(record_id)
            if entry is None:
                raise ConflictCliError(
                    "conflict_not_found",
                    "冲突记录不存在：%s" % record_id,
                    exit_code=1,
                )
            targets.append(entry)

    updated = list(records)
    resolved_entries = []
    unchanged_ids = []
    changed_records = []
    for index, record in targets:
        status = record["status"]
        existing = record.get("resolution")
        current_choice = (
            existing.get("choice") if isinstance(existing, dict) else None
        )
        if status == "已处理":
            if current_choice == choice:
                unchanged_ids.append(record["id"])
                continue
            raise ConflictCliError(
                "conflict_already_resolved",
                "冲突 %s 已处理为「%s」，不能改选「%s」"
                % (record["id"], current_choice, choice),
                exit_code=1,
            )
        if status == "待核实" and choice == "暂存待核实":
            unchanged_ids.append(record["id"])
            continue
        new_status = "待核实" if choice == "暂存待核实" else "已处理"
        new_record = copy.deepcopy(record)
        new_record["status"] = new_status
        new_record["resolution"] = dict(resolution)
        updated[index] = new_record
        resolved_entries.append(
            {"id": new_record["id"], "status": new_status, "changed": True}
        )
        changed_records.append(new_record)
    return updated, resolved_entries, unchanged_ids, changed_records


def _resolve_log_line(record, resolution):
    new_side = record["new_side"]
    old_side = record["old_side"]
    evidence = "、".join(record.get("evidence") or []) or "无"
    note = resolution.get("note") or ""
    if not note.strip():
        note = "无"
    line = (
        "冲突 %s 裁决：%s（双方：本次「%s」 / 已有「%s」）；"
        "日期：%s；依据：%s；操作人：%s；备注：%s"
    ) % (
        record["id"],
        resolution["choice"],
        new_side["quote"],
        old_side["quote"],
        resolution["date"],
        evidence,
        resolution["operator"],
        note,
    )
    return line.translate(_RESOLVE_LOG_TRANSLATION).strip()


def _page_invalid_error(message):
    return ConflictCliError("page_invalid", message, exit_code=1)


def _validate_explicit_page(value, root_real):
    if not isinstance(value, str):
        raise _page_invalid_error("页面路径必须是字符串：%r" % (value,))
    if "\x00" in value:
        raise _page_invalid_error("页面路径不得包含 NUL 字符")
    if not value.strip() or value != value.strip():
        raise _page_invalid_error("页面路径必须是非空且无首尾空白的字符串")
    if "\\" in value:
        raise _page_invalid_error("页面路径必须使用 / 分隔：%r" % (value,))
    if value.startswith("/") or _DRIVE_RE.match(value):
        raise _page_invalid_error("页面路径必须是项目内相对路径：%r" % (value,))
    if ".." in value.split("/"):
        raise _page_invalid_error("页面路径不得包含 .. 段：%r" % (value,))
    if not value.endswith(".md"):
        raise _page_invalid_error("页面路径必须是 .md 文件：%r" % (value,))
    try:
        resolved = fsops.resolve_within(root_real, value)
    except (fsops.OutsideRoot, ValueError, OSError, TypeError) as exc:
        raise _page_invalid_error(
            "页面路径非法或越出项目根：%r（%s）" % (value, exc)
        )
    try:
        relative = os.path.relpath(resolved, root_real).replace("\\", "/")
    except ValueError as exc:
        raise _page_invalid_error("页面路径无法解析：%r（%s）" % (value, exc))
    if (
        not relative
        or relative in (".", "..")
        or relative.startswith("../")
        or not relative.startswith("wiki/")
        or not relative.endswith(".md")
    ):
        raise _page_invalid_error(
            "页面路径必须是根内 wiki/ 下存在的 .md：%r" % (value,)
        )
    if not os.path.isfile(resolved):
        raise _page_invalid_error("页面不存在或不是普通文件：%r" % (value,))
    return relative


def _default_page_path(record, root_real):
    old_path = record["old_side"]["path"]
    if not isinstance(old_path, str) or "\x00" in old_path:
        return None
    if "\\" in old_path or old_path.startswith("/") or _DRIVE_RE.match(old_path):
        return None
    if ".." in old_path.split("/"):
        return None
    normalized = os.path.normpath(old_path).replace("\\", "/")
    if not normalized.startswith("wiki/") or not normalized.endswith(".md"):
        return None
    try:
        resolved = fsops.resolve_within(root_real, old_path)
    except (fsops.OutsideRoot, ValueError, OSError, TypeError):
        return None
    try:
        relative = os.path.relpath(resolved, root_real).replace("\\", "/")
    except ValueError:
        return None
    if not relative.startswith("wiki/") or not relative.endswith(".md"):
        return None
    if not os.path.isfile(resolved):
        return None
    return relative


def _read_page_text_for_resolve(relative, root_real):
    path = os.path.join(root_real, *relative.split("/"))
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise ConflictCliError(
            "commit_failed",
            "读取页面 %s 失败：%s" % (relative, exc),
            exit_code=4,
        )
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ConflictCliError(
            "commit_failed",
            "页面 %s 不是合法 UTF-8：%s" % (relative, exc),
            exit_code=4,
        )


def _heading_title(line):
    match = _HEADING_RE.match(line)
    if match is None:
        return None
    return match.group(1).strip()


def _blocked_line_indices(text):
    try:
        parsed = blocks.parse_blocks(text)
    except blocks.BlockError as exc:
        raise _page_invalid_error("页面托管块语法错误：%s" % exc)
    blocked = set()
    for block in parsed:
        for index in range(block.begin_line, block.end_line + 1):
            blocked.add(index)
    return blocked


def _detect_newline(text):
    if "\r\n" in text:
        return "\r\n"
    if "\r" in text and "\n" not in text:
        return "\r"
    return "\n"


def _prepend_separator(prefix, newline):
    if not prefix:
        return ""
    if not (prefix.endswith("\n") or prefix.endswith("\r")):
        return newline + newline
    if (
        prefix.endswith(newline + newline)
        or prefix.endswith("\n\n")
        or prefix.endswith("\r\n\r\n")
        or prefix.endswith("\r\r")
    ):
        return ""
    return newline


def _sanitize_page_field(value):
    return str(value).translate(_RESOLVE_LOG_TRANSLATION).strip()


def _resolve_wiki_entry(record, resolution):
    old_side = record["old_side"]
    evidence = "、".join(record.get("evidence") or []) or "无"
    note = _sanitize_page_field(resolution.get("note") or "")
    reason = note if note else "以新为准"
    lines = [
        "- 之前的说法：「%s」（出处：%s#%s）"
        % (
            _sanitize_page_field(old_side["quote"]),
            _sanitize_page_field(old_side["path"]),
            _sanitize_page_field(old_side["location"]),
        ),
        "  - 为什么改了：%s" % reason,
        "  - 依据：%s；冲突编号：%s"
        % (_sanitize_page_field(evidence), record["id"]),
        "  - 已被取代（冲突 %s，%s）" % (record["id"], resolution["date"]),
    ]
    return "\n".join(lines)


def _render_entry_block(entries, newline):
    rendered = []
    for entry in entries:
        normalized = (
            entry.replace("\r\n", "\n").replace("\r", "\n")
        )
        rendered.append(normalized.replace("\n", newline))
    return (newline + newline).join(rendered)


def _update_wiki_text(existing_text, entries):
    """在 ``## 不同说法`` 节内追加条目；返回 ``(new_text, changed)``。

    ``entries`` 为 ``[(conflict_id, entry_text), ...]``。沿用 ``blocks.py``
    托管块行范围：不把托管块内的 ``##`` 当节标题，也不在托管块内插入。
    """
    ignored = set(_blocked_line_indices(existing_text))
    plain_lines = existing_text.splitlines()
    raw_lines = existing_text.splitlines(keepends=True)
    newline = _detect_newline(existing_text)
    if plain_lines and plain_lines[0].lstrip("﻿").strip() == "---":
        for index in range(1, len(plain_lines)):
            if plain_lines[index] == "---":
                ignored.update(range(index + 1))
                break
    heading_index = None
    for index, line in enumerate(plain_lines):
        if index in ignored:
            continue
        if _heading_title(line) == _PAGE_SECTION_TITLE:
            heading_index = index
            break

    if heading_index is not None:
        section_end = len(plain_lines)
        for index in range(heading_index + 1, len(plain_lines)):
            if index in ignored:
                continue
            if _heading_title(plain_lines[index]) is not None:
                section_end = index
                break
        section_text = "\n".join(plain_lines[heading_index + 1:section_end])
        pending = []
        seen = set()
        for conflict_id, entry in entries:
            if conflict_id in seen or conflict_id in section_text:
                continue
            seen.add(conflict_id)
            pending.append(entry)
        if not pending:
            return existing_text, False
        insertion = section_end
        prefix = "".join(raw_lines[:insertion])
        suffix = "".join(raw_lines[insertion:])
        chunk = _prepend_separator(prefix, newline)
        chunk += _render_entry_block(pending, newline) + newline
        if suffix:
            chunk += newline
        return prefix + chunk + suffix, True

    anchor_index = None
    for index, line in enumerate(plain_lines):
        if index in ignored:
            continue
        if _heading_title(line) in _PAGE_ANCHOR_TITLES:
            anchor_index = index
            break
    insertion = anchor_index if anchor_index is not None else len(plain_lines)
    prefix = "".join(raw_lines[:insertion])
    suffix = "".join(raw_lines[insertion:])
    pending = []
    seen = set()
    for conflict_id, entry in entries:
        if conflict_id in seen:
            continue
        seen.add(conflict_id)
        pending.append(entry)
    if not pending:
        return existing_text, False
    chunk = _prepend_separator(prefix, newline)
    chunk += "## %s" % _PAGE_SECTION_TITLE + newline + newline
    chunk += _render_entry_block(pending, newline) + newline
    if suffix:
        chunk += newline
    return prefix + chunk + suffix, True


def _build_page_updates(changed_records, resolution, explicit_page, root_real):
    if resolution["choice"] != "以新为准":
        return [], None
    groups = {}
    order = []
    for record in changed_records:
        target = (
            explicit_page
            if explicit_page is not None
            else _default_page_path(record, root_real)
        )
        if not target:
            continue
        if target not in groups:
            groups[target] = []
            order.append(target)
        groups[target].append(record)
    page_updates = []
    page_updated = None
    for relative in order:
        existing = _read_page_text_for_resolve(relative, root_real)
        entries = [
            (record["id"], _resolve_wiki_entry(record, resolution))
            for record in groups[relative]
        ]
        new_text, did_change = _update_wiki_text(existing, entries)
        if not did_change:
            continue
        page_updates.append((relative, new_text))
        if page_updated is None:
            page_updated = relative
    return page_updates, page_updated


def _run_resolve(args):
    definition = conflict_store.load_definition()
    ids, date_value = _resolve_cli_request(args, definition)
    _recover_journal_before_read(args)
    conflict_file = conflict_store.read_conflict_file(
        args.root, project=args.project, definition=definition
    )
    if not conflict_file.exists:
        raise ConflictCliError(
            "conflicts_not_found",
            "冲突文件不存在：%s；请先执行 conflicts.py check 创建"
            % conflict_file.path,
            exit_code=1,
        )
    root_real = os.path.realpath(args.root)
    explicit_page = (
        _validate_explicit_page(args.page, root_real)
        if args.page is not None
        else None
    )
    operator = conflict_store.resolve_operator(args.operator)
    resolution = {
        "choice": args.choice,
        "date": date_value,
        "operator": operator,
        "note": args.note if args.note is not None else "",
    }
    (
        updated,
        resolved_entries,
        unchanged_ids,
        changed_records,
    ) = _plan_resolve(
        conflict_file.records,
        ids,
        args.all_pending,
        args.choice,
        resolution,
    )
    changed = bool(changed_records)
    page_updated = None
    if changed:
        page_updates, page_updated = _build_page_updates(
            changed_records, resolution, explicit_page, root_real
        )
        new_data = {
            "version": conflict_file.version,
            "project": conflict_file.project,
            "records": updated,
        }
        log_lines = [
            _resolve_log_line(record, resolution)
            for record in changed_records
        ]
        conflict_store.commit_conflict_with_log(
            args.root,
            new_data,
            log_date=date_value,
            log_lines=log_lines,
            page_updates=page_updates,
            project=conflict_file.project,
            definition=definition,
            dry_run=bool(args.dry_run),
        )
    data = {
        "dry_run": bool(args.dry_run),
        "changed": changed,
        "choice": args.choice,
        "date": date_value,
        "operator": operator,
        "resolved": resolved_entries,
        "unchanged": unchanged_ids,
        "log_appended": changed and not bool(args.dry_run),
        "would_log": changed,
        "page_updated": page_updated,
    }
    return _emit_success(data)


def main(argv=None):
    parser = _build_parser()
    try:
        args = parser.parse_args(argv)
        if args.command == "check":
            return _run_check(args)
        if args.command == "resolve":
            return _run_resolve(args)
        raise ConflictCliError(
            "unknown_operation", "未知子命令：%r" % args.command, exit_code=2
        )
    except _HelpRequested as exc:
        return _emit_success({"help": exc.text})
    except ConflictCliError as exc:
        return _emit_failure(exc.code, exc.message, exc.exit_code)
    except conflict_store.ConflictStoreError as exc:
        return _emit_failure(exc.code, exc.message, _store_error_exit(exc.code))
    except journal.JournalError as exc:
        code, exit_code = _journal_error_mapping(exc.code)
        return _emit_failure(code, exc.message, exit_code)
    except (ValueError, TypeError) as exc:
        return _emit_failure("invalid_input", str(exc), 2)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 2
        if code == 0:
            return 0
        return _emit_failure("invalid_arguments", "参数解析失败", code or 2)
    except Exception as exc:  # 未预期异常：不泄漏栈或数据内容
        return _emit_failure(
            "internal_error", "内部错误（%s）" % type(exc).__name__, 2
        )


if __name__ == "__main__":
    sys.exit(main())
