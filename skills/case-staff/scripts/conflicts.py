"""专案侧知识冲突 CLI（feat 026，T004 候选抽取 + T005 判定期）。

本文件实现 ``conflicts.py check`` 的两个阶段：
- 无 ``--judgments``：候选期（纯标准库、零 LLM、零网络、纯规则确定性；抽取旧侧，
  硬属性产出 ``mode="hard"``，其余产出 ``mode="semantic"``；不写 ``.conflicts.json``）；
- 带 ``--judgments``：判定期（按固定结构与候选匹配校验 AI 判定，合并硬冲突与合法
  语义记录，按存储契约处理指纹抑制/待核实闭环/幂等，单文件原子写 ``.conflicts.json``
  并输出 ``session_block`` / ``receipt``）。

契约见 ``docs/superpowers/specs/026-knowledge-conflict/contracts/conflict-cli.md``、
``contracts/conflict-json.md`` 与 ``data-model.md``。口径全部读
``scripts/lib/conflict_definition.json`` 薄副本，不另写受控状态字面量。

契约未写明的实现细节（最小确定性方案，详见 task-4-report.md / task-5-report.md）：
- ``compared_count`` 等于输入 ``items`` 条数；
- 每条候选 ``candidate_id`` = ``cp-`` + sha256(project|anchor|attribute|mode|
  old_path#old_location|new_path#new_location|normalize(old_quote)|
  normalize(new_quote))[:length]；
- ``attribute=状态`` 的机械硬比对仅在「新值、旧值均为受控状态值（constants.py）」时
  生效；自由文本式结论（如「不涉案」）按契约示例落为语义候选交 AI 判定；
- 对 ``facts`` 中每个非空硬属性按属性名稳定排序做硬比对，产出 hard 候选；当前
  ``attribute`` 未命中硬冲突时再按需产出一条 semantic 候选（``attribute`` 为硬属性
  且 facts 已机械判定相等时不产 semantic，避免误报）；输出候选顺序为同一 item 内
  hard 候选按属性稳定排序、其后 semantic 候选；
- 判定期：判定逐条校验，非法条目写入顶层 ``warnings``（含下标与 reject rule）并丢弃，
  其余继续；匹配按 ``candidates`` 顺序遍历、每条候选取首个未消费的完整匹配判定，
  每条判定最多生成一条记录；记录双方 quote 始终使用候选原文，不生成真伪结论；
- 输出候选顺序即输入 items 顺序；同一命令内复用已加载 definition，``_norm`` 不再
  每次重读定义文件。

退出码：0 成功（含 dry-run）；1 业务拒绝/校验失败（零写入）；2 用法/环境/解析错误；
4 提交/回滚失败（T005 判定期使用）。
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
    from scripts import validate_case
    from scripts.lib import conflict_store, constants, tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case
    from lib import conflict_store, constants, tables


_FIXED_FAILURE_PREFIX = "本次未完成冲突比对"
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_ID_LIKE_RE = re.compile(r"^[A-Za-z]+[-_]?\d+$")
_DOC_ID_RE = re.compile(r"^(A[-_]?\d+)", re.IGNORECASE)
_ALIAS_SPLIT_RE = re.compile(r"[,，、;；/\s]+")
_LABELED_RE = re.compile(r"^\s*status\s*:\s*(.+?)\s*$", re.IGNORECASE)

_FINALIZED_STATUSES = ("已证实", "已排除")
_CJK_RE = re.compile(r"[㐀-䶿一-鿿豈-﫿]")
_ASCII_ALNUM_RE = re.compile(r"[A-Za-z0-9]")
_ACTIVE_DEFINITION = None
_OPERATION_LABELS = {
    "oral_entry": "口述入账确认",
    "z_d": "材料摘录与文书登记确认",
    "person_report": "人员研判报告生成确认",
    "closeout_plan": "收口清单确认",
    "stage_board": "阶段看板核对确认",
}
_RAW_ENTITY_KINDS = (
    "身份证",
    "idcard",
    "id_card",
    "日期",
    "date",
    "金额",
    "amount",
    "文号",
    "document_no",
    "文书编号",
    "状态",
    "status",
)

# (prefix, 相对路径, 表头, 主键列)。主键列取表头首列，用于 location。
_STRUCTURED_SPECS = (
    ("P", validate_case.P_LEDGER, validate_case.P_HEADER, "P编号"),
    ("A", validate_case.A_LEDGER, validate_case.A_HEADER, "A编号"),
    ("E", validate_case.E_LEDGER, validate_case.E_HEADER, "E编号"),
    ("Z", validate_case.Z_LEDGER, validate_case.Z_HEADER, validate_case.Z_HEADER[0]),
    ("D", validate_case.D_LEDGER, validate_case.D_HEADER, "D编号"),
    ("L", validate_case.L_LEDGER, validate_case.L_HEADER, "L编号"),
    ("T", validate_case.T_LEDGER, validate_case.T_HEADER, "T编号"),
    ("V", validate_case.V_LEDGER, validate_case.V_HEADER, "V编号"),
    ("O", validate_case.O_LEDGER, validate_case.O_HEADER, "O编号"),
    ("M", validate_case.M_LEDGER, validate_case.M_HEADER, "M编号"),
    ("STAGE", validate_case.CASE_INFO, validate_case.STAGE_HEADER, "阶段"),
    ("BASIC", validate_case.CASE_INFO, ("项目", "内容"), "项目"),
)

_COLUMN_ALIASES = {
    "身份": ("身份",),
    "状态": ("状态",),
    "身份证号": ("身份证号", "身份证"),
    "金额": ("金额", "数额"),
    "时间": (
        "时间",
        "日期",
        "发现日期",
        "提取时间",
        "上传时间",
        "开始日期",
        "期限",
        "法定期限或节点",
        "复核时间",
        "确认时间",
    ),
    "文号": ("文号", "文书编号"),
    "结论": ("结论（事实说明什么）", "结论", "核实内容", "线索内容", "推理摘要"),
    "文句": (
        "结论（事实说明什么）",
        "结论",
        "证明内容",
        "要点（事实）",
        "核实内容",
        "线索内容",
        "推理摘要",
    ),
}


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
    if detail.startswith(_FIXED_FAILURE_PREFIX):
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
                "invalid_json", "无法读取输入文件 %r：%s" % (input_arg, exc), exit_code=2
            )
        try:
            raw = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ConflictCliError(
                "invalid_json", "输入文件不是合法 UTF-8：%s" % exc, exit_code=2
            )
    try:
        document = json.loads(raw)
    except ValueError as exc:
        raise ConflictCliError("invalid_json", "输入 JSON 无法解析：%s" % exc, exit_code=2)
    return document


def _validate_relative_path(path, label):
    if not isinstance(path, str) or not path.strip():
        raise ConflictCliError("invalid_input", "%s 必须是非空字符串" % label, 1)
    if "\\" in path:
        raise ConflictCliError("invalid_input", "%s 必须使用 / 分隔：%r" % (label, path), 1)
    if path.startswith("/") or _DRIVE_RE.match(path):
        raise ConflictCliError("invalid_input", "%s 不得是绝对路径：%r" % (label, path), 1)
    if ".." in path.split("/"):
        raise ConflictCliError("invalid_input", "%s 不得包含 .. 段：%r" % (label, path), 1)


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
            raise ConflictCliError("invalid_input", "%s.anchor 必须是对象" % label, 1)
        if not _nonempty(anchor.get("kind")):
            raise ConflictCliError("invalid_input", "%s.anchor.kind 必须是非空字符串" % label, 1)
        if not _nonempty(anchor.get("id")):
            raise ConflictCliError("invalid_input", "%s.anchor.id 必须是非空字符串" % label, 1)
        attribute = raw_item.get("attribute")
        if not _nonempty(attribute):
            raise ConflictCliError("invalid_input", "%s.attribute 必须是非空字符串" % label, 1)
        side = raw_item.get("side")
        if not isinstance(side, dict):
            raise ConflictCliError("invalid_input", "%s.side 必须是对象" % label, 1)
        _validate_relative_path(side.get("path"), "%s.side.path" % label)
        if not _nonempty(side.get("location")):
            raise ConflictCliError("invalid_input", "%s.side.location 必须是非空字符串" % label, 1)
        if not _nonempty(side.get("quote")):
            raise ConflictCliError("invalid_input", "%s.side.quote 必须是非空字符串" % label, 1)
        evidence = raw_item.get("evidence")
        if not isinstance(evidence, list):
            raise ConflictCliError("invalid_input", "%s.evidence 必须是字符串数组" % label, 1)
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
            raise ConflictCliError("invalid_input", "%s.facts 必须是对象" % label, 1)
        facts = {}
        for key, value in facts_in.items():
            if value is None:
                continue
            if not isinstance(value, str):
                raise ConflictCliError(
                    "invalid_input", "%s.facts.%s 必须是字符串或 null" % (label, key), 1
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
    if not _nonempty(value):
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
        match = re.search(r"(?<![0-9A-Za-z])(\d{17}[\dXx])(?![0-9A-Za-z])", raw_text)
        return match.group(1) if match else None
    if attribute == "金额":
        match = re.search(
            r"((?:人民币|RMB|¥|￥)?\s*\d[\d,]*(?:\.\d+)?\s*(?:万元|元))", raw_text
        )
        return match.group(1).strip() if match else None
    if attribute == "时间":
        match = re.search(
            r"(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)",
            raw_text,
        )
        return match.group(1) if match else None
    if attribute == "文号":
        match = re.search(
            r"([A-Za-z一-鿿0-9]{1,16}[〔\[（(]\d{4}[〕\]）)]\s*\d+\s*号|第\s*\d+\s*号)",
            raw_text,
        )
        return match.group(1) if match else None
    if attribute == "状态":
        match = re.search(r"状态\s*[:：=]\s*([^\s|｜,，;；。]+)", raw_text)
        return match.group(1) if match else None
    return None


def _extract_row_value(record, attribute):
    cells = record.get("cells") or {}
    raw_text = record.get("raw") or record.get("quote") or ""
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
# 工作区旧侧索引
# --------------------------------------------------------------------------- #


def _read_table_rows(text, header, rel_path):
    """返回 ``[(line_no, raw_line, row_dict), ...]``；找不到目标表返回 ``None``。"""
    expected = tuple(header)
    try:
        parsed = tables.parse_tables(text)
    except tables.TableError as exc:
        raise ConflictCliError(
            "invalid_input", "台账表格无法解析：%s（%s）" % (rel_path, exc), 1
        )
    matches = [table for table in parsed if table.header == expected]
    if not matches:
        return None
    if len(matches) > 1:
        raise ConflictCliError(
            "invalid_input", "台账表格表头出现多次：%s" % rel_path, 1
        )
    table = matches[0]
    lines = text.splitlines()
    header_idx = None
    for index in range(len(lines) - 1):
        cells = tables.split_cells(lines[index])
        if (
            cells is not None
            and tuple(cells) == expected
            and tables.is_separator(lines[index + 1])
        ):
            header_idx = index
            break
    if header_idx is None:
        raise ConflictCliError(
            "invalid_input", "台账表格无法定位表头：%s" % rel_path, 1
        )
    cursor = header_idx + 2
    rows = []
    for row_index, raw_row in enumerate(table.raw_rows):
        target = tuple(raw_row)
        while cursor < len(lines) and tables.split_cells(lines[cursor]) != target:
            cursor += 1
        if cursor >= len(lines):
            raise ConflictCliError(
                "invalid_input", "台账表格行无法定位：%s" % rel_path, 1
            )
        raw_line = lines[cursor]
        rows.append((cursor + 1, raw_line.strip(), table.rows[row_index]))
        cursor += 1
    return rows


def _frontmatter_status(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    for line in lines[1:]:
        if line.strip() == "---":
            break
        match = _LABELED_RE.match(line)
        if match:
            return match.group(1).strip().strip("'\"")
    return None


class _WorkspaceIndex(object):
    """现有专案工作区只读旧侧索引（结构化台账 + 已定稿结论文档）。"""

    def __init__(self, root):
        self.root = root
        self._text_cache = {}
        self.rows = []
        self.rows_by_prefix = {}
        self.docs = []
        self._load_rows()
        self.known_tokens = self._build_known_tokens()
        self.a_status_by_key = {}
        for record in self.rows_by_prefix.get("A", []):
            aid = record["cells"].get("A编号", "")
            status = record["cells"].get("状态", "")
            if _nonempty(aid):
                self.a_status_by_key[_compare_key(aid)] = _norm(status)
        self._load_docs()

    def _read_text(self, rel_path):
        if rel_path in self._text_cache:
            return self._text_cache[rel_path]
        full = os.path.join(self.root, *rel_path.split("/"))
        if not os.path.isfile(full):
            self._text_cache[rel_path] = None
            return None
        try:
            with open(full, "rb") as handle:
                data = handle.read()
        except OSError as exc:
            raise ConflictCliError(
                "invalid_input", "无法读取台账/文档 %s：%s" % (rel_path, exc), 1
            )
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ConflictCliError(
                "invalid_input", "台账/文档不是合法 UTF-8：%s（%s）" % (rel_path, exc), 1
            )
        self._text_cache[rel_path] = text
        return text

    def _load_rows(self):
        for prefix, rel_path, header, id_col in _STRUCTURED_SPECS:
            text = self._read_text(rel_path)
            if text is None:
                continue
            table_rows = _read_table_rows(text, header, rel_path)
            if table_rows is None:
                # plan §6.1：文件存在但缺少预期表格即不可解析，必须拒写而不是当空表继续。
                raise ConflictCliError(
                    "invalid_input",
                    "台账缺少预期表格：%s（表头 %s）" % (rel_path, "/".join(header)),
                    1,
                )
            bucket = self.rows_by_prefix.setdefault(prefix, [])
            for line_no, raw_line, row in table_rows:
                location = (row.get(id_col, "") or "").strip()
                if not location:
                    location = "第%d行" % line_no
                record = {
                    "prefix": prefix,
                    "path": rel_path,
                    "line_no": line_no,
                    "quote": raw_line,
                    "raw": raw_line,
                    "cells": dict(row),
                    "id_col": id_col,
                    "location": location,
                }
                self.rows.append(record)
                bucket.append(record)

    def _build_known_tokens(self):
        values = []
        for record in self.rows:
            cells = record["cells"]
            if record["prefix"] == "P":
                values.append(cells.get("姓名", ""))
                values.extend(_split_aliases(cells.get("别名", "")))
            elif record["prefix"] == "O":
                values.append(cells.get("名称", ""))
        return _normalize_vocabulary(values)

    def _walk_markdown(self, rel_dir):
        base = os.path.join(self.root, *rel_dir.split("/"))
        if not os.path.isdir(base):
            return []
        result = []
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames.sort()
            for name in sorted(filenames):
                if not name.lower().endswith(".md"):
                    continue
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, self.root).replace("\\", "/")
                result.append(rel)
        return sorted(result)

    def _doc_is_finalized(self, rel_path, text):
        # plan §6.1：frontmatter status 或对应 A 索引行状态属于受控终态，二者为 OR。
        frontmatter = _frontmatter_status(text)
        if frontmatter is not None and _norm(frontmatter) in _FINALIZED_STATUSES:
            return True
        match = _DOC_ID_RE.match(os.path.basename(rel_path))
        if not match:
            return False
        a_status = self.a_status_by_key.get(_compare_key(match.group(1)), "")
        return a_status in _FINALIZED_STATUSES

    def _load_docs(self):
        candidates = []
        for rel_path in self._walk_markdown("研判"):
            if os.path.basename(rel_path) == "00-研判索引.md":
                continue
            text = self._read_text(rel_path)
            if text is None:
                continue
            if self._doc_is_finalized(rel_path, text):
                candidates.append(rel_path)
        report_rel = constants.REPORT_DIR.rstrip("/") + "/" + constants.MAIN_DOC_NAME
        if os.path.isfile(os.path.join(self.root, *report_rel.split("/"))):
            report_text = self._read_text(report_rel)
            if report_text is not None and self._doc_is_finalized(report_rel, report_text):
                candidates.append(report_rel)
        for rel_path in self._walk_markdown(constants.OBJECT_DIR):
            object_text = self._read_text(rel_path)
            if object_text is not None and self._doc_is_finalized(rel_path, object_text):
                candidates.append(rel_path)
        seen = set()
        for rel_path in candidates:
            if rel_path in seen:
                continue
            seen.add(rel_path)
            text = self._read_text(rel_path)
            if text is not None:
                self.docs.append((rel_path, text))

    def _direct_match(self, record, anchor, kind_key):
        aid = anchor["id"]
        id_value = record["cells"].get(record["id_col"], "")
        if _same_token(id_value, aid):
            return True
        if record["prefix"] == "P":
            for column in ("姓名", "别名"):
                value = record["cells"].get(column, "")
                for part in _split_aliases(value):
                    if _same_token(part, aid):
                        return True
            if len(_norm(aid)) >= 6 and _mentions(
                record["raw"], aid, self.known_tokens
            ):
                return True
        if record["prefix"] == "O":
            if _same_token(record["cells"].get("名称", ""), aid):
                return True
        if kind_key in _RAW_ENTITY_KINDS and _mentions(
            record["raw"], aid, self.known_tokens
        ):
            return True
        return False

    def _tokens_for(self, anchor, direct_rows):
        tokens = []

        def add(token):
            if not _nonempty(token):
                return
            key = _compare_key(token)
            if all(_compare_key(existing) != key for existing in tokens):
                tokens.append(token.strip())

        add(anchor["id"])
        for record in direct_rows:
            if record["prefix"] != "P":
                continue
            add(record["cells"].get("P编号", ""))
            add(record["cells"].get("姓名", ""))
            for alias in _split_aliases(record["cells"].get("别名", "")):
                add(alias)
        return tokens

    def match_anchor(self, anchor):
        kind_key = _norm(anchor["kind"]).lower()
        direct = []
        for record in self.rows:
            if self._direct_match(record, anchor, kind_key):
                direct.append(record)
        tokens = self._tokens_for(anchor, direct)
        ordered = list(direct)
        seen = set(id(record) for record in direct)
        match_tokens = [token for token in tokens if len(_norm(token)) >= 2]
        for record in self.rows:
            if id(record) in seen:
                continue
            if any(
                _mentions(record["raw"], token, self.known_tokens)
                for token in match_tokens
            ):
                ordered.append(record)
                seen.add(id(record))
        return ordered, tokens

    def find_doc(self, tokens, attribute):
        match_tokens = [token for token in tokens if len(_norm(token)) >= 2]
        if not match_tokens:
            return None
        for rel_path, text in self.docs:
            first_hit = None
            attr_hit = None
            for line_no, line in enumerate(text.splitlines(), 1):
                stripped = line.strip()
                if not stripped:
                    continue
                if not any(
                    _mentions(stripped, token, self.known_tokens)
                    for token in match_tokens
                ):
                    continue
                if first_hit is None:
                    first_hit = (line_no, line)
                if attribute in stripped:
                    attr_hit = (line_no, line)
                    break
            chosen = attr_hit or first_hit
            if chosen is not None:
                line_no, line = chosen
                stripped = line.strip()
                return {
                    "prefix": "DOC",
                    "path": rel_path,
                    "line_no": line_no,
                    "location": "第%d行" % line_no,
                    "quote": stripped,
                    "raw": stripped,
                    "cells": {},
                    "id_col": "",
                }
        return None

    def select_old(self, anchor, attribute):
        ordered, tokens = self.match_anchor(anchor)
        for record in ordered:
            value = _extract_row_value(record, attribute)
            if _nonempty(value):
                return record, value.strip()
        # 权威序：只要存在命中的结构化台账记录，就优先于已定稿结论文档；
        # 同结构化层内优先能直接给出该属性值的行，否则取首条命中行原文。
        if ordered:
            record = ordered[0]
            return record, _extract_row_value(record, attribute)
        doc_record = self.find_doc(tokens, attribute)
        if doc_record is not None:
            return doc_record, _extract_row_value(doc_record, attribute)
        return None, None


# --------------------------------------------------------------------------- #
# 候选构造与硬冲突判定
# --------------------------------------------------------------------------- #


def _known_status_values():
    values = set()
    for name in (
        "M_STATUSES",
        "E_STATUSES",
        "A_STATUSES",
        "F_STATUSES",
        "L_STATUSES",
        "V_RESULTS",
        "T_STATUSES",
        "P_STATUSES",
        "D_STATUSES",
        "STAGE_STATUSES",
        "Z_STATUSES",
    ):
        for value in getattr(constants, name, ()):
            values.add(_norm(value))
    return values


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


def _make_candidate(project, item, attribute, mode, old_record, hard_reason, definition):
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
            # 同一候选的重复判定：按候选顺序取第一条，其余静默忽略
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
    return (
        datetime.datetime.now()
        .astimezone()
        .replace(microsecond=0)
        .isoformat()
    )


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
            # 已处理（①/②/④）不再提示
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
    blocks = []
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
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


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
                "case", "已比对：与专案台账无冲突（比对 {count} 个对象）"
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
# resolve 子命令（四选项状态机、批量、幂等、日志同步）
# --------------------------------------------------------------------------- #

_RESOLVE_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
_LOG_CELL_TRANSLATION = {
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
            "`--all-pending` 仅允许选择「以新为准」，得到：%r" % (args.choice,),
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
    if args.page is not None:
        raise ConflictCliError(
            "page_invalid",
            "case-staff resolve 不做 wiki 页面更新，不支持 --page：%r"
            % (args.page,),
            exit_code=1,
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


def _log_cell(value):
    return (
        str(value)
        .translate(_LOG_CELL_TRANSLATION)
        .replace("|", "｜")
        .strip()
    )


def _resolve_changelog_row(record, resolution):
    new_side = record["new_side"]
    old_side = record["old_side"]
    summary = "冲突 %s 裁决：%s（双方：本次「%s」 / 已有「%s」）" % (
        record["id"],
        resolution["choice"],
        new_side["quote"],
        old_side["quote"],
    )
    impact = ".conflicts.json；%s" % new_side["path"]
    evidence = "、".join(record.get("evidence") or []) or "无"
    remark = "依据 %s" % evidence
    if resolution["note"]:
        remark = "%s；备注 %s" % (remark, resolution["note"])
    return (
        _log_cell(resolution["date"]),
        _log_cell(summary),
        _log_cell(impact),
        _log_cell(resolution["operator"]),
        _log_cell(remark),
    )


def _run_resolve(args):
    definition = conflict_store.load_definition()
    ids, date_value = _resolve_cli_request(args, definition)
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
    if changed:
        new_data = {
            "version": conflict_file.version,
            "project": conflict_file.project,
            "records": updated,
        }
        rows = [
            _resolve_changelog_row(record, resolution)
            for record in changed_records
        ]
        conflict_store.commit_conflict_with_log_rows(
            args.root,
            new_data,
            rows,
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
        "page_updated": None,
    }
    return _emit_success(data)


# --------------------------------------------------------------------------- #
# 命令实现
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


def _run_check_loaded(args, definition):
    operations = definition.get("operations", {})
    case_operations = tuple(operations.get("case", ()))
    if args.operation not in case_operations:
        raise ConflictCliError(
            "unknown_operation", "未知 operation：%r" % args.operation, exit_code=2
        )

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
        index = _WorkspaceIndex(os.path.realpath(args.root))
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
