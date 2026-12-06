#!/usr/bin/env python3
"""创建摘要页 / 主题页 / 实体页 / 派生页（FR-018～FR-021、FR-031、FR-032、FR-035，
contracts/skill-cli.md §7）。

调用形态::

    python scripts/create_page.py --root <项目根>
        --kind <source|topic|entity|synthesis|session|query> --input <json文件>
        [--update-blocks]

T011 实现 ``source`` / ``topic`` / ``entity``；T014 打开 ``synthesis`` /
``query``；T016 打开 ``session``。

行为要点：

- 启动顺序同 §0.5：``--root`` realpath → 不存在 ⇒ ``root_missing`` 退出 1 →
  ``journal.recover`` → ``schema.load``；
- ``--kind source`` 校验：``title`` / ``source_path``（台账内、未删除）/
  ``source_sha256``（64 位小写十六进制且与真实文件一致）/ ``confidence`` /
  ``sections`` 六个必需小节；``topics[]`` / ``entities[]`` 可同时创建或合并；
- 命名按 contracts §6.6：source ``<日期>-<slug>.md``，topic/entity ``<slug>.md``；
  日期取台账 ``日期``，缺失时取台账 ``登记时间`` 的日期；
- **一次** journal 提交：页面（含 topic/entity）+ ``台账.tsv``（``摘要页``、
  ``消化状态``：``AMBIGUOUS``/``UNVERIFIED`` 落 ``需复核``，其余 ``已编译``）+
  ``index.md`` + ``log.md``；任一步失败整体回滚（FR-021）；
- 目标已存在：source 一律 ``page_exists``；topic/entity 无 ``--update-blocks``
  ⇒ ``page_exists``，带上后只增/替换 ``<!-- AUTO:BEGIN source:<stem> -->`` 块与
  frontmatter ``sources``，块外内容不动；
- ``--kind source`` 不覆盖摘要页：目标存在 ⇒ ``page_exists``；
- ``--kind synthesis`` 必须有 ``confirm_sources: true``（否则
  ``sources_not_confirmed`` 退出 1），``format`` 是闭集；``--kind session``
  必须有 ``confirm_summary: true``（否则 ``summary_not_confirmed`` 退出 1），
  ``sources`` 非空且显式传入（空数组/缺键 ⇒ ``sources_not_confirmed`` 退出 1），
  只接受显式来源、不扫描会话历史；``--kind query`` 必填 ``question``，
  ``confidence`` 缺省 ``INFERRED``；三者不写台账、不改 ``index.md``，但成功时与
  页面同一次 journal 追加 ``log.md``；
- ``--update-blocks`` 只对 topic/entity 有意义；synthesis/session/query 传了也不
  合并，目标已存在仍按 ``page_exists`` 处理；
- 只依赖 Python 标准库。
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

from scripts.lib import (  # noqa: E402
    blocks,
    constants,
    frontmatter,
    fsops,
    index,
    journal,
    schema,
    tsv,
)

SUPPORTED_KINDS = ("source", "topic", "entity", "synthesis", "session", "query")
LEDGER_KINDS = ("source", "topic", "entity")
DERIVED_KINDS = ("synthesis", "session", "query")
SOURCE_DIRECTORY = "wiki/sources"
KIND_DIRECTORIES = {
    "topic": "wiki/topics",
    "entity": "wiki/entities",
    "synthesis": constants.SYNTHESIS_DIRECTORY,
    "session": constants.SESSION_DIRECTORY,
    "query": constants.QUERY_DIRECTORY,
}
TEMPLATE_FILES = {
    "source": "source-page.template.md",
    "topic": "topic-page.template.md",
    "entity": "entity-page.template.md",
    "synthesis": "synthesis-page.template.md",
    "session": "session-page.template.md",
    "query": "query-page.template.md",
}
ASSETS_DIR = os.path.join(SKILL_ROOT, "assets")
ENTITY_TYPES = ("单位", "法规", "系统", "人", "其他")
LEDGER_NAME = constants.LEDGER_NAME
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
FORBIDDEN_FILENAME_RE = re.compile(r'[\\/:*?"<>|]')
FORBIDDEN_TEXT_RE = re.compile(r"[\x00\r\n]")
# Windows 保留设备名（唯一出处 constants.WINDOWS_RESERVED_NAMES）。
RESERVED_NAMES = constants.WINDOWS_RESERVED_NAMES
_HEADINGS_CACHE = {}


class UsageError(Exception):
    """参数 / 输入读取错误（映射 ``usage_error``，退出 2）。"""


class PageError(Exception):
    """页面级业务错误（``code`` 直接进入信封）。"""

    def __init__(self, code, message):
        super().__init__("%s: %s" % (code, message))
        self.code = code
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


def _success(message, data):
    return {
        "ok": True,
        "code": "ok",
        "message": message,
        "data": data,
        "warnings": [],
        "errors": [],
    }


def _failure(code, message, data, exit_code, errors=None):
    _emit(
        {
            "ok": False,
            "code": code,
            "message": message,
            "data": data,
            "warnings": [],
            "errors": errors or [{"code": code, "message": message}],
        }
    )
    return exit_code


def _error(code, message, section=None, path=None):
    item = {"code": code, "message": message}
    if section is not None:
        item["section"] = section
    if path is not None:
        item["path"] = path
    return item


def _validate_single_line(value, field, errors, code="field_invalid"):
    """frontmatter 标量不得含换行/NUL；否则渲染期会变成 internal_error。"""
    if isinstance(value, str) and FORBIDDEN_TEXT_RE.search(value):
        errors.append(
            _error(code, "%s 不得包含换行或 NUL 字符：%r" % (field, value))
        )
        return False
    return True


def _parse(argv):
    parser = _Parser(prog="create_page.py", description="创建 wiki 页面")
    parser.add_argument("--root", required=True, help="知识库项目根")
    parser.add_argument(
        "--kind", required=True, help="source|topic|entity|synthesis|session|query"
    )
    parser.add_argument("--input", required=True, help="页面输入 JSON 文件")
    parser.add_argument(
        "--update-blocks", action="store_true", help="已存在 topic/entity 时合并托管块"
    )
    return parser.parse_args(argv)


def _read_payload(args):
    try:
        with open(os.path.abspath(args.input), "rb") as handle:
            raw = handle.read()
    except OSError as error:
        raise UsageError("无法读取输入文件 %s：%s" % (args.input, error))
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise UsageError("%s 不是合法 UTF-8：%s" % (args.input, error))
    try:
        payload = json.loads(text)
    except RecursionError:
        raise UsageError("%s 的 JSON 嵌套过深" % args.input)
    except ValueError as error:
        raise UsageError("%s 不是合法 JSON：%s" % (args.input, error))
    if not isinstance(payload, dict):
        raise UsageError("%s 顶层必须是 JSON 对象" % args.input)
    return payload


# ---- 命名（contracts §6.6） ------------------------------------------------


def _case_key(value):
    """文件系统判重键：Windows 大小写不敏感，NTFS 上 ABC.md 与 abc.md 同页。"""
    return os.path.normcase(value).casefold()


def _is_reserved_name(value):
    """Windows 保留名判定：大小写不敏感，带扩展名时看第一个点前的部分。"""
    base = value.split(".")[0].strip().rstrip(" ")
    return base.upper() in RESERVED_NAMES


def slugify(title):
    """按 §6.6 生成 slug：去非法字符/控制字符、空白转 ``-``、合并、截 24 字。

    Windows 保留设备名（``CON`` / ``NUL`` / ``COM1`` 等，含 ``CON.md`` 形式）
    必须中性化，否则写盘会失败并把知识库锁死；用 ``slug-`` 前缀避开。
    """
    text = CONTROL_RE.sub("", str(title))
    text = FORBIDDEN_FILENAME_RE.sub("", text)
    text = re.sub(r"\s+", "-", text)
    text = re.sub(r"-+", "-", text).strip("-")
    text = text[:24].strip("-")
    if not text:
        return "untitled"
    if _is_reserved_name(text):
        text = "slug-" + text
    return text[:24].strip("-") or "untitled"


def _date_for_source(row, now):
    value = row.get("日期", "")
    if isinstance(value, str) and DATE_RE.match(value):
        return value
    registered = row.get("登记时间", "")
    if isinstance(registered, str) and DATE_RE.match(registered[:10]):
        return registered[:10]
    return now[:10]


# ---- 模板 / 正文 -----------------------------------------------------------


def _required_headings(kind):
    if kind not in _HEADINGS_CACHE:
        path = os.path.join(ASSETS_DIR, TEMPLATE_FILES[kind])
        with open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
        _HEADINGS_CACHE[kind] = tuple(re.findall(r"^## (.+)$", text, re.MULTILINE))
    return _HEADINGS_CACHE[kind]


def _block_lines(block):
    if block is None:
        return []
    if isinstance(block, str):
        raw = block.splitlines()
    elif isinstance(block, list):
        raw = block
    else:
        return []
    lines = []
    for item in raw:
        text = str(item).strip()
        if not text:
            continue
        if text.startswith("- "):
            text = text[2:].strip()
        lines.append(text)
    return lines


def _auto_block(stem, block):
    """contracts §6.5 的托管块内容（不含 BEGIN/END 注释）。"""
    lines = ["- 来源：[[sources/%s]]" % stem, "- 要点："]
    lines.extend("  - %s" % line for line in _block_lines(block))
    return "\n".join(lines)


def _auto_markers(stem, block):
    name = "source:%s" % stem
    return (
        "<!-- AUTO:BEGIN %s -->\n%s\n<!-- AUTO:END %s -->"
        % (name, _auto_block(stem, block), name)
    ), name


def _new_body(kind, sections, block_stem=None, block=None):
    """按模板小节顺序生成正文；缺失小节留空标题。"""
    block_heading = "来源" if kind == "topic" else None
    tail = ""
    parts = []
    for heading in _required_headings(kind):
        content = sections.get(heading, "") if isinstance(sections, dict) else ""
        content = "" if content is None else str(content)
        content = content.strip("\n")
        if block_stem is not None and heading == block_heading:
            marker, _name = _auto_markers(block_stem, block)
            content = (content + "\n\n" + marker).strip()
        part = "## " + heading
        if content:
            part += "\n\n" + content
        parts.append(part)
    body = "\n\n".join(parts) + "\n"
    if block_stem is not None and kind == "entity":
        marker, _name = _auto_markers(block_stem, block)
        tail = "\n" + marker + "\n"
        body = body.rstrip("\n") + "\n" + tail
    return body


def _insert_block(body, kind, stem, block):
    marker, _ = _auto_markers(stem, block)
    if kind == "topic" and "## 来源" in body:
        start = body.index("## 来源")
        following = re.search(r"\n## ", body[start:])
        if following is not None:
            insert_at = start + following.start() + 1
            before = body[:insert_at].rstrip("\n")
            return before + "\n\n" + marker + "\n\n" + body[insert_at:]
    return body.rstrip("\n") + "\n\n" + marker + "\n"


def _merge_page(text, kind, stem, block):
    """已存在页：只改该来源的 AUTO 块与 frontmatter ``sources``。"""
    try:
        values, body = frontmatter.parse(text)
        parsed = blocks.parse_blocks(body)
    except (frontmatter.FrontmatterError, blocks.BlockError) as error:
        raise PageError("page_invalid", "已有页面无法解析：%s" % error)
    reference = "sources/%s" % stem
    raw_sources = values.get("sources")
    if raw_sources is None:
        sources = []
    elif not isinstance(raw_sources, list):
        raise PageError(
            "page_invalid", "已有页面 frontmatter sources 不是数组，拒绝静默清空"
        )
    else:
        sources = list(raw_sources)
    if reference not in sources:
        sources.append(reference)
    values["sources"] = sources
    name = "source:%s" % stem
    content = _auto_block(stem, block)
    if any(item.name == name for item in parsed):
        body = blocks.replace_block(body, name, content)
    else:
        body = _insert_block(body, kind, stem, block)
    return frontmatter.render_document(values, body)


# ---- 校验 ------------------------------------------------------------------


def _validate_confidence(value, errors, label="confidence"):
    if value is None:
        errors.append(
            _error(
                "confidence_missing",
                "%s 缺少 confidence（允许：%s）"
                % (label, " / ".join(constants.CONFIDENCE_LEVELS)),
            )
        )
        return False
    if not isinstance(value, str) or value not in constants.CONFIDENCE_LEVELS:
        errors.append(
            _error(
                "unknown_confidence",
                "%s 的 confidence %r 不在闭集内（允许：%s）"
                % (label, value, " / ".join(constants.CONFIDENCE_LEVELS)),
            )
        )
        return False
    return True


def _validate_sections(sections, kind, errors, label="sections", require_all=True):
    required = _required_headings(kind)
    if sections is None:
        if require_all:
            errors.append(
                _error("sections_missing", "%s 必须是对象：缺 %s" % (label, " / ".join(required)))
            )
        return {}
    if not isinstance(sections, dict):
        errors.append(_error("sections_invalid", "%s 必须是对象" % label))
        return {}
    cleaned = {}
    for heading in required:
        if heading not in sections:
            if require_all:
                errors.append(
                    _error(
                        "section_missing",
                        "%s 缺少小节：%s" % (label, heading),
                        section=heading,
                    )
                )
            continue
        value = sections[heading]
        if value is not None and not isinstance(value, str):
            errors.append(
                _error(
                    "section_invalid",
                    "%s 的小节 %s 必须是字符串" % (label, heading),
                    section=heading,
                )
            )
            continue
        cleaned[heading] = "" if value is None else value.strip("\n")
    for heading in sections:
        if heading not in required:
            errors.append(
                _error(
                    "section_unknown",
                    "%s 含未知小节：%s" % (label, heading),
                    section=heading,
                )
            )
    return cleaned


def _validate_title(value, errors, label="title"):
    if not isinstance(value, str) or not value.strip():
        errors.append(_error("title_missing", "%s 必须是非空字符串" % label))
        return None
    if not _validate_single_line(value, label, errors, code="title_invalid"):
        return None
    return value.strip()


def _normalize_source_path(root, value, ledger, errors):
    if not isinstance(value, str) or not value.strip():
        errors.append(_error("source_not_found", "source_path 不能为空"))
        return None
    if not _validate_single_line(value, "source_path", errors, code="source_path_invalid"):
        return None
    try:
        target = fsops.resolve_within(root, value)
    except fsops.OutsideRoot:
        errors.append(
            _error("path_outside_root", "来源路径解析后越出项目根：%r" % value)
        )
        return None
    relative = os.path.relpath(target, root).replace(os.sep, "/")
    row = ledger["by_path"].get(relative)
    if row is None or not tsv.is_live_row(row):
        errors.append(
            _error("source_not_found", "来源不在台账中（或已删除/在回收站）：%r" % value)
        )
        return None
    return relative, row


def _check_source_sha(root, relative, value, errors):
    if not isinstance(value, str) or SHA256_RE.fullmatch(value) is None:
        errors.append(
            _error(
                "source_sha_invalid",
                "source_sha256 必须是 64 位小写十六进制：%r" % (value,),
            )
        )
        return
    target = fsops.resolve_within(root, relative)
    if not os.path.isfile(target):
        errors.append(
            _error("source_stale", "来源文件不存在，无法校验哈希：%r" % relative)
        )
        return
    actual = _sha256_file(target)
    if actual != value:
        errors.append(
            _error(
                "source_stale",
                "source_sha256 与当前文件不一致：期望 %r，实际 %s" % (value, actual),
            )
        )


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _source_item_value(item, errors, label):
    """sources 单项的共同前置校验（空项 / 单行 / URL / 越界）。

    topic/entity 与 synthesis/query 共用；存在性检查再走
    :func:`_resolve_source_reference`，两者只在解析顺序与返回值形态上不同。
    """
    if not isinstance(item, str) or not item.strip():
        errors.append(_error("source_not_found", "%s 含空来源" % label))
        return None
    if not _validate_single_line(item, label, errors, code="source_invalid"):
        return None
    value = item.strip().replace("\\", "/")
    if "://" in value:
        errors.append(_error("source_invalid", "来源不得是 URL：%r" % value))
        return None
    if os.path.isabs(value) or value.startswith("/") or ".." in value.split("/"):
        errors.append(
            _error("path_outside_root", "来源路径越出项目根：%r" % value)
        )
        return None
    return value


def _resolve_source_reference(root, value, errors, derived):
    """共同存在性检查，返回 ``path`` / ``stem`` / ``page`` / ``None``。

    - ``derived=True``（汇编/查询）：先按项目相对路径找根内真实文件，找不到且
      不含 ``/`` 时再按页面 stem 找 ``wiki/sources/<stem>.md``；
    - ``derived=False``（topic/entity）：不含 ``/`` 时只按页面 stem 找，并额外支持
      ``sources/<stem>`` 别名（映射到 ``wiki/sources/<stem>.md``）。该别名
      **不回退**到根级同名真实文件——``wiki/sources/<stem>.md`` 不存在即
      ``source_not_found``。
    """
    def is_file(relative):
        return os.path.isfile(fsops.resolve_within(root, relative))

    try:
        if "/" not in value:
            if derived and is_file(value):
                return "path"
            if is_file("%s/%s.md" % (SOURCE_DIRECTORY, value)):
                return "stem"
            errors.append(_error("source_not_found", "来源不存在：%r" % value))
            return None
        if not derived and value.startswith("sources/"):
            # topic/entity 的 ``sources/<stem>`` 只映射到 wiki 页面，
            # 不得回退到根级 ``sources/<x>`` 真实文件。
            if is_file("wiki/%s.md" % value):
                return "page"
            errors.append(_error("source_not_found", "来源不存在：%r" % value))
            return None
        if is_file(value):
            return "path"
        errors.append(_error("source_not_found", "来源不存在：%r" % value))
        return None
    except fsops.OutsideRoot:
        errors.append(
            _error("path_outside_root", "来源路径越出项目根：%r" % value)
        )
        return None


def _validate_page_sources(root, values, errors, label="sources"):
    """校验 topic/entity 的 ``sources``；返回可写入 frontmatter 的规范化列表。"""
    if not isinstance(values, list):
        errors.append(_error("invalid_list", "%s 必须是数组" % label))
        return []
    result = []
    for item in values:
        value = _source_item_value(item, errors, label)
        if value is None:
            continue
        kind = _resolve_source_reference(root, value, errors, derived=False)
        if kind is None:
            continue
        if kind == "stem":
            value = "sources/%s" % value
        if value not in result:
            result.append(value)
    return result


def _validate_derived_sources(root, values, errors, label="sources"):
    """校验汇编/查询页的 ``sources``（项目相对文件或 ``wiki/sources/<stem>.md``）。

    与 topic/entity 的 ``_validate_page_sources`` 不同：返回值**严格等于输入列表**
    （顺序与原文都保留，不去重、不改写成 ``sources/<stem>``），因为 data-model §7.5
    要求「来源集与输入完全一致」；解析顺序也优先项目相对文件（``台账.tsv`` 这类
    根级文件可直接用），再去按页面 stem 找。
    """
    if not isinstance(values, list):
        errors.append(_error("invalid_list", "%s 必须是数组" % label))
        return []
    result = []
    for item in values:
        value = _source_item_value(item, errors, label)
        if value is None:
            continue
        if _resolve_source_reference(root, value, errors, derived=True) is None:
            continue
        result.append(item)
    return result


def _validate_synthesis_payload(root, payload, errors):
    title = _validate_title(payload.get("title"), errors)
    sections = _validate_sections(payload.get("sections"), "synthesis", errors)
    raw_sources = payload.get("sources")
    if raw_sources is None:
        errors.append(_error("sources_empty", "synthesis 的 sources 不能为空"))
        sources = []
    elif not isinstance(raw_sources, list):
        errors.append(_error("invalid_list", "sources 必须是数组"))
        sources = []
    elif not raw_sources:
        errors.append(_error("sources_empty", "synthesis 的 sources 不能为空"))
        sources = []
    else:
        sources = _validate_derived_sources(root, raw_sources, errors)
    return {"title": title, "sections": sections, "sources": sources}


def _validate_session_payload(root, payload, errors):
    title = _validate_title(payload.get("title"), errors)
    sections = _validate_sections(payload.get("sections"), "session", errors)
    # 空 / 缺失 sources 由调用方先行拒绝（sources_not_confirmed，优先于来源校验）；
    # 这里与 synthesis 共用同一存在性检查，返回值严格等于输入列表。
    sources = _validate_derived_sources(root, payload.get("sources"), errors)
    return {"title": title, "sections": sections, "sources": sources}


def _validate_query_payload(root, payload, errors):
    title = _validate_title(payload.get("title"), errors)
    question = payload.get("question")
    if not isinstance(question, str) or not question.strip():
        errors.append(_error("question_missing", "question 必须是非空字符串"))
        question = None
    elif not _validate_single_line(
        question, "question", errors, code="question_invalid"
    ):
        question = None
    else:
        question = question.strip()
    confidence = payload.get("confidence")
    if "confidence" not in payload or confidence is None:
        confidence = constants.DERIVED_PAGE_CONFIDENCE
    else:
        _validate_confidence(confidence, errors)
    sections = _validate_sections(payload.get("sections"), "query", errors)
    sources = _validate_derived_sources(root, payload.get("sources"), errors)
    return {
        "title": title,
        "question": question,
        "confidence": confidence,
        "sections": sections,
        "sources": sources,
    }


def _validate_block(value, errors, label, required=False):
    """block 只接受字符串或字符串数组，且不得夹带 AUTO 标记。"""
    if value is None:
        if required:
            errors.append(_error("block_missing", "%s 缺少 block" % label))
        return
    if isinstance(value, str):
        lines = value.splitlines()
    elif isinstance(value, list):
        lines = []
        for item in value:
            if not isinstance(item, str):
                errors.append(
                    _error("block_invalid", "%s 必须是字符串或字符串数组" % label)
                )
                return
            lines.extend(item.splitlines())
    else:
        errors.append(_error("block_invalid", "%s 必须是字符串或字符串数组" % label))
        return
    if any("AUTO:BEGIN" in line or "AUTO:END" in line for line in lines):
        errors.append(_error("block_invalid", "%s 不得包含 AUTO 标记" % label))


def _validate_topic_entity_item(item, kind, errors, index_label):
    label = "%s[%d]" % (kind, index_label)
    if not isinstance(item, dict):
        errors.append(_error("invalid_item", "%s 必须是对象" % label))
        return None
    title = _validate_title(item.get("title"), errors, "%s.title" % label)
    _validate_confidence(item.get("confidence"), errors, "%s.confidence" % label)
    _validate_block(item.get("block"), errors, "%s.block" % label, required=True)
    sections = _validate_sections(
        item.get("sections"),
        kind,
        errors,
        label="%s.sections" % label,
        require_all=False,
    )
    entity_type = None
    aliases = []
    if kind == "entity":
        entity_type = item.get("entity_type", "其他")
        if entity_type not in ENTITY_TYPES:
            errors.append(
                _error(
                    "entity_type_invalid",
                    "%s.entity_type 必须是 %s 之一：%r"
                    % (label, " / ".join(ENTITY_TYPES), entity_type),
                )
            )
        raw_aliases = item.get("aliases", [])
        if not isinstance(raw_aliases, list) or any(
            not isinstance(alias, str) for alias in raw_aliases
        ):
            errors.append(_error("aliases_invalid", "%s.aliases 必须是字符串数组" % label))
        else:
            for alias in raw_aliases:
                if _validate_single_line(
                    alias, "%s.aliases" % label, errors, code="alias_invalid"
                ):
                    aliases.append(alias)
    return {
        "title": title,
        "confidence": item.get("confidence"),
        "block": item.get("block"),
        "sections": sections,
        "entity_type": entity_type,
        "aliases": aliases,
    }


def _check_slug_collisions(items, kind, errors):
    """同一次请求里不同 title 经 slug 后相撞 ⇒ 拒绝，避免静默混页。"""
    seen = {}
    for item in items:
        if item is None or not item.get("title"):
            continue
        slug = slugify(item["title"])
        key = _case_key(slug)
        previous = seen.get(key)
        if previous is not None and previous != item["title"]:
            errors.append(
                _error(
                    "slug_collision",
                    "%s 标题 %r 与 %r 生成同名页面 %r（大小写不敏感）"
                    % (kind, previous, item["title"], slug),
                )
            )
        else:
            seen[key] = item["title"]


def _validate_source_payload(root, payload, ledger, errors):
    title = _validate_title(payload.get("title"), errors)
    normalized = _normalize_source_path(root, payload.get("source_path"), ledger, errors)
    if normalized is not None:
        relative, row = normalized
        _check_source_sha(root, relative, payload.get("source_sha256"), errors)
    else:
        relative, row = None, None
    _validate_confidence(payload.get("confidence"), errors)
    sections = _validate_sections(payload.get("sections"), "source", errors)

    topics = payload.get("topics", [])
    entities = payload.get("entities", [])
    for name, value in (("topics", topics), ("entities", entities)):
        if not isinstance(value, list):
            errors.append(_error("invalid_list", "%s 必须是数组" % name))
    topics = topics if isinstance(topics, list) else []
    entities = entities if isinstance(entities, list) else []
    topic_items = [
        _validate_topic_entity_item(item, "topic", errors, index)
        for index, item in enumerate(topics)
    ]
    entity_items = [
        _validate_topic_entity_item(item, "entity", errors, index)
        for index, item in enumerate(entities)
    ]
    _check_slug_collisions(topic_items, "topic", errors)
    _check_slug_collisions(entity_items, "entity", errors)

    for field in ("doc_no", "date"):
        value = payload.get(field)
        if value is not None and not isinstance(value, str):
            errors.append(_error("%s_invalid" % field, "%s 必须是字符串" % field))
        elif isinstance(value, str):
            _validate_single_line(value, field, errors, code="%s_invalid" % field)
    raw_tags = payload.get("tags", [])
    tags = []
    if not isinstance(raw_tags, list) or any(
        not isinstance(tag, str) for tag in raw_tags
    ):
        errors.append(_error("tags_invalid", "tags 必须是字符串数组"))
    else:
        for tag in raw_tags:
            if _validate_single_line(tag, "tags[]", errors, code="tags_invalid"):
                tags.append(tag)

    return {
        "title": title,
        "relative": relative,
        "row": row,
        "confidence": payload.get("confidence"),
        "sections": sections,
        "topics": topic_items,
        "entities": entity_items,
        "doc_no": payload.get("doc_no") or "",
        "date": payload.get("date") or "",
        "tags": tags,
    }


def _validate_standalone_payload(payload, kind, errors):
    title = _validate_title(payload.get("title"), errors)
    _validate_confidence(payload.get("confidence"), errors)
    _validate_block(payload.get("block"), errors, "block")
    sections = _validate_sections(payload.get("sections"), kind, errors)
    entity_type = None
    aliases = []
    if kind == "entity":
        entity_type = payload.get("entity_type")
        if entity_type is None:
            errors.append(_error("entity_type_missing", "entity 缺少 entity_type"))
        elif entity_type not in ENTITY_TYPES:
            errors.append(
                _error(
                    "entity_type_invalid",
                    "entity_type 必须是 %s 之一：%r"
                    % (" / ".join(ENTITY_TYPES), entity_type),
                )
            )
        raw_aliases = payload.get("aliases", [])
        if not isinstance(raw_aliases, list) or any(
            not isinstance(alias, str) for alias in raw_aliases
        ):
            errors.append(_error("aliases_invalid", "aliases 必须是字符串数组"))
        else:
            for alias in raw_aliases:
                if _validate_single_line(alias, "aliases", errors, code="alias_invalid"):
                    aliases.append(alias)
    return {
        "title": title,
        "confidence": payload.get("confidence"),
        "sections": sections,
        "entity_type": entity_type,
        "aliases": aliases,
        "block": payload.get("block"),
    }


# ---- 页面构造 --------------------------------------------------------------


def _source_page_text(context, now):
    values = {
        "type": "source",
        "title": context["title"],
        "created": now[:10],
        "updated": now[:10],
        "confidence": context["confidence"],
        "sources": [LEDGER_NAME],
        "source_path": context["relative"],
        "source_sha256": context["sha256"],
    }
    if context["doc_no"]:
        values["doc_no"] = context["doc_no"]
    if context["date"]:
        values["date"] = context["date"]
    values["tags"] = list(context["tags"])
    return frontmatter.render_document(
        values, _new_body("source", context["sections"])
    )


def _topic_entity_values(kind, item, now, sources):
    if kind == "topic":
        return {
            "type": "topic",
            "title": item["title"],
            "created": now[:10],
            "updated": now[:10],
            "confidence": item["confidence"],
            "sources": list(sources),
            "topic": item["title"],
        }
    return {
        "type": "entity",
        "title": item["title"],
        "created": now[:10],
        "updated": now[:10],
        "confidence": item["confidence"],
        "sources": list(sources),
        "entity_type": item["entity_type"] or "其他",
        "aliases": list(item["aliases"]),
    }


def _derived_values(kind, context, now, extra):
    values = {
        "type": kind,
        "title": context["title"],
        "created": now[:10],
        "updated": now[:10],
        "confidence": context["confidence"],
        "sources": list(context["sources"]),
        "derived": True,
    }
    values.update(extra)
    return values


def _synthesis_page_text(context, now):
    values = _derived_values(
        "synthesis",
        context,
        now,
        {"format": context["format"]},
    )
    # R2：来源集由脚本确定性渲染，保证每个已校验 source 都在正文出现且顺序与
    # frontmatter 一致；调用方文本只作补充，空行后追加，不能替代自动行。
    sections = dict(context["sections"])
    auto = "\n".join("- %s" % source for source in context["sources"])
    extra = sections.get("来源集", "")
    extra = "" if extra is None else str(extra).strip("\n")
    sections["来源集"] = "%s\n\n%s" % (auto, extra) if extra else auto
    return frontmatter.render_document(values, _new_body("synthesis", sections))


def _query_page_text(context, now):
    values = _derived_values(
        "query",
        context,
        now,
        {"question": context["question"]},
    )
    return frontmatter.render_document(values, _new_body("query", context["sections"]))


def _session_page_text(context, now):
    values = _derived_values("session", context, now, {})
    return frontmatter.render_document(values, _new_body("session", context["sections"]))


def _read_optional(root, relative):
    try:
        with open(fsops.resolve_within(root, relative), "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


def _render_log(old_text, now, page_relative):
    if not old_text.endswith("\n"):
        old_text += "\n"
    return old_text + "\n## %s compile %s\n" % (now, page_relative)


def _classification_reminders(row):
    """编译前密级提醒（FR-017）；只提醒、不阻断登记/编译。"""
    level = row.get("密级", "")
    if level in constants.MARKED_CLASSIFICATIONS:
        message = "该文件标注为 %s 级，请确认是否允许进入知识库" % level
        code = "classification_marked"
    elif level in ("", "未标注"):
        message = "该文件未标注密级，请人工确认后再流转"
        code = "classification_unmarked"
    else:
        return []
    return [{"path": row["原文路径"], "code": code, "message": message}]


def _journal_exit(error):
    if error.code == "path_outside_root":
        return 1
    if error.code == "commit_failed":
        return 4
    return 2


# 来源/路径类错误用具体码做顶层 code；小节/置信度类归 ``analysis_invalid``。
_SPECIFIC_CODES = (
    "path_outside_root",
    "sources_empty",
    "source_not_found",
    "source_stale",
    "source_sha_invalid",
    "source_invalid",
)


def _top_code(errors):
    for code in _SPECIFIC_CODES:
        if any(item.get("code") == code for item in errors):
            return code
    return "analysis_invalid"


def _input_failure(errors):
    code = _top_code(errors)
    return _failure(
        code,
        "页面输入不合法：共 %d 处问题" % len(errors),
        {"errors": errors},
        1,
        errors,
    )


def _commit(root, entries):
    journal.commit(root, "compile", entries)


def _create_derived_page(root, args, payload, now):
    """``--kind synthesis|session|query``：写页面 + 追加 log，不碰台账 / index。"""
    errors = []
    if args.kind == "synthesis":
        if payload.get("confirm_sources") is not True:
            return _failure(
                "sources_not_confirmed",
                "汇编前必须先确认来源集（confirm_sources: true）",
                {"kind": "synthesis"},
                1,
            )
        fmt = payload.get("format")
        if not isinstance(fmt, str) or fmt not in constants.SYNTHESIS_FORMATS:
            return _failure(
                "usage_error",
                "synthesis 的 format 必须是 %s 之一，收到 %r"
                % (" / ".join(constants.SYNTHESIS_FORMATS), fmt),
                {"kind": "synthesis", "format": fmt},
                2,
            )
        context = _validate_synthesis_payload(root, payload, errors)
        context["format"] = fmt
        context["confidence"] = constants.DERIVED_PAGE_CONFIDENCE
        if errors:
            return _input_failure(errors)
        page_relative = "%s/%s-%s.md" % (
            constants.SYNTHESIS_DIRECTORY,
            slugify(context["title"]),
            fmt,
        )
        text = _synthesis_page_text(context, now)
    elif args.kind == "session":
        if payload.get("confirm_summary") is not True:
            return _failure(
                "summary_not_confirmed",
                "结晶前必须先确认摘要（confirm_summary: true）",
                {"kind": "session"},
                1,
            )
        raw_sources = payload.get("sources")
        if raw_sources is None or (isinstance(raw_sources, list) and not raw_sources):
            return _failure(
                "sources_not_confirmed",
                "结晶必须显式提供来源（sources 非空数组）",
                {"kind": "session"},
                1,
            )
        if not isinstance(raw_sources, list):
            return _failure(
                "usage_error",
                "session 的 sources 必须是数组，收到 %r" % (raw_sources,),
                {"kind": "session", "sources": raw_sources},
                2,
            )
        context = _validate_session_payload(root, payload, errors)
        context["confidence"] = constants.DERIVED_PAGE_CONFIDENCE
        if errors:
            return _input_failure(errors)
        page_relative = "%s/%s-%s.md" % (
            constants.SESSION_DIRECTORY,
            slugify(context["title"]),
            now[:10],
        )
        text = _session_page_text(context, now)
    else:
        context = _validate_query_payload(root, payload, errors)
        if errors:
            return _input_failure(errors)
        page_relative = "%s/%s-%s.md" % (
            constants.QUERY_DIRECTORY,
            slugify(context["title"]),
            now[:10],
        )
        text = _query_page_text(context, now)

    if os.path.exists(fsops.resolve_within(root, page_relative)):
        return _failure(
            "page_exists",
            "目标页已存在，不覆盖",
            {"path": page_relative},
            1,
        )
    old_log = _read_optional(root, constants.LOG_NAME)
    old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
    log_bytes = _render_log(old_text, now, page_relative).encode("utf-8")
    entries = [
        journal.write_entry(root, page_relative, text.encode("utf-8")),
        journal.write_entry(root, constants.LOG_NAME, log_bytes),
    ]
    try:
        _commit(root, entries)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _journal_exit(error))
    _emit(
        _success(
            "页面已创建：%s" % page_relative,
            {
                "status": "created",
                "path": page_relative,
                "kind": args.kind,
                "journal": "committed",
            },
        )
    )
    return 0


# ---- 主流程 ----------------------------------------------------------------


def _execute(argv):
    try:
        args = _parse(argv)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    if args.kind not in SUPPORTED_KINDS:
        return _failure(
            "usage_error",
            "当前仅支持 --kind source|topic|entity|synthesis|session|query，收到 %r"
            % args.kind,
            {"kind": args.kind},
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
        payload = _read_payload(args)
    except UsageError as error:
        return _failure("usage_error", str(error), {}, 2)

    if args.kind in LEDGER_KINDS:
        try:
            ledger = tsv.read_ledger(root)
        except (tsv.LedgerError, fsops.OutsideRoot) as error:
            code = getattr(error, "code", "path_outside_root")
            return _failure(code, str(error), {}, 2 if code == "ledger_invalid" else 1)
    else:
        ledger = None

    now = index.now_timestamp()
    errors = []
    pending = {}
    status = "created"

    if args.kind in DERIVED_KINDS:
        return _create_derived_page(root, args, payload, now)

    if args.kind == "source":
        context = _validate_source_payload(root, payload, ledger, errors)
        if errors:
            return _input_failure(errors)
        date = _date_for_source(context["row"], now)
        slug = slugify(context["title"])
        source_stem = "%s-%s" % (date, slug)
        page_relative = "%s/%s.md" % (SOURCE_DIRECTORY, source_stem)
        if os.path.exists(fsops.resolve_within(root, page_relative)):
            return _failure(
                "page_exists",
                "目标摘要页已存在，不覆盖",
                {"path": page_relative},
                1,
            )
        context["sha256"] = payload.get("source_sha256")
        pending[page_relative] = _source_page_text(context, now)

        pending_keys = {}
        for kind, items in (("topic", context["topics"]), ("entity", context["entities"])):
            for item in items:
                if item is None:
                    continue
                relative = "%s/%s.md" % (KIND_DIRECTORIES[kind], slugify(item["title"]))
                # 同一目录内按大小写不敏感归一，避免 NTFS 上两个 pending 键写同一文件。
                relative = pending_keys.setdefault(_case_key(relative), relative)
                if relative in pending:
                    pending[relative] = _merge_page(
                        pending[relative], kind, source_stem, item["block"]
                    )
                elif os.path.exists(fsops.resolve_within(root, relative)):
                    try:
                        text = _read_optional(root, relative).decode("utf-8")
                    except UnicodeDecodeError as error:
                        return _failure(
                            "page_invalid", "已有页面不是 UTF-8：%s" % error, {"path": relative}, 1
                        )
                    try:
                        pending[relative] = _merge_page(
                            text, kind, source_stem, item["block"]
                        )
                    except PageError as error:
                        return _failure(error.code, error.message, {"path": relative}, 1)
                else:
                    values = _topic_entity_values(
                        kind, item, now, ["sources/%s" % source_stem]
                    )
                    pending[relative] = frontmatter.render_document(
                        values,
                        _new_body(
                            kind,
                            item["sections"],
                            block_stem=source_stem,
                            block=item["block"],
                        ),
                    )

        rows = ledger["rows"]
        row = context["row"]
        row["消化状态"] = (
            "需复核"
            if context["confidence"] in ("AMBIGUOUS", "UNVERIFIED")
            else "已编译"
        )
        row["摘要页"] = page_relative
        row["更新时间"] = now
        ledger_bytes = tsv.render_rows(rows)
        index_bytes = index.render_index(rows, generated_at=now).encode("utf-8")
        log_relative = constants.LOG_NAME
        old_log = _read_optional(root, log_relative)
        old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
        log_bytes = _render_log(old_text, now, page_relative).encode("utf-8")

        entries = [
            journal.write_entry(root, relative, text.encode("utf-8"))
            for relative, text in pending.items()
        ]
        entries.extend(
            [
                journal.write_entry(root, LEDGER_NAME, ledger_bytes),
                journal.write_entry(root, constants.INDEX_NAME, index_bytes),
                journal.write_entry(root, log_relative, log_bytes),
            ]
        )
        try:
            _commit(root, entries)
        except journal.JournalError as error:
            return _failure(error.code, error.message, {}, _journal_exit(error))
        _emit(
            _success(
                "摘要页已创建：%s" % page_relative,
                {
                    "status": "created",
                    "path": page_relative,
                    "kind": "source",
                    "journal": "committed",
                    "reminders": _classification_reminders(row),
                },
            )
        )
        return 0

    # ---- standalone topic / entity ----------------------------------------
    context = _validate_standalone_payload(payload, args.kind, errors)
    sources = _validate_page_sources(root, payload.get("sources"), errors, "sources")
    if errors:
        return _input_failure(errors)
    relative = "%s/%s.md" % (KIND_DIRECTORIES[args.kind], slugify(context["title"]))
    if os.path.exists(fsops.resolve_within(root, relative)):
        if not args.update_blocks:
            return _failure(
                "page_exists",
                "目标页已存在，不覆盖（如需合并请加 --update-blocks）",
                {"path": relative},
                1,
            )
        try:
            text = _read_optional(root, relative).decode("utf-8")
        except UnicodeDecodeError as error:
            return _failure("page_invalid", "已有页面不是 UTF-8：%s" % error, {"path": relative}, 1)
        stems = [
            value[len("sources/"):]
            for value in sources
            if value.startswith("sources/")
        ]
        try:
            for stem in stems:
                text = _merge_page(text, args.kind, stem, context["block"])
        except PageError as error:
            return _failure(error.code, error.message, {"path": relative}, 1)
        status = "updated"
    else:
        values = _topic_entity_values(args.kind, context, now, sources)
        text = frontmatter.render_document(
            values, _new_body(args.kind, context["sections"])
        )

    rows = ledger["rows"]
    index_bytes = index.render_index(rows, generated_at=now).encode("utf-8")
    old_log = _read_optional(root, constants.LOG_NAME)
    old_text = old_log.decode("utf-8") if old_log is not None else "# 操作日志\n"
    log_bytes = _render_log(old_text, now, relative).encode("utf-8")
    entries = [
        journal.write_entry(root, relative, text.encode("utf-8")),
        journal.write_entry(root, constants.INDEX_NAME, index_bytes),
        journal.write_entry(root, constants.LOG_NAME, log_bytes),
    ]
    try:
        _commit(root, entries)
    except journal.JournalError as error:
        return _failure(error.code, error.message, {}, _journal_exit(error))
    _emit(
        _success(
            "页面已%s：%s" % ("更新" if status == "updated" else "创建", relative),
            {
                "status": status,
                "path": relative,
                "kind": args.kind,
                "journal": "committed",
            },
        )
    )
    return 0


def main(argv=None):
    """CLI 入口：未知异常也必须走 ``internal_error`` 信封（契约 §0.2）。"""
    _configure_stdout()
    try:
        return _execute(argv)
    except frontmatter.FrontmatterError as error:
        # 兜底：任何漏网的不可渲染字段都按业务输入拒绝，不落到 internal_error。
        return _failure("analysis_invalid", "页面字段无法渲染：%s" % error, {}, 1)
    except Exception as error:  # noqa: BLE001 - 契约要求未知异常也走信封
        return _failure("internal_error", str(error), {}, 2)


if __name__ == "__main__":
    sys.exit(main())
