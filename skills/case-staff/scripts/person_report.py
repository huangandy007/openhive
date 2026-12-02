"""人员研判报告 CLI（020-person-report）。

契约见 ``docs/superpowers/specs/020-person-report/contracts/person-report-cli.md``。
``migrate``（T005）把《人员台账》的 8 列旧表头机械升级为 10 列——改表头、给每行补
``别名`` / ``对象页`` 两个空单元格，**不改语义、不填内容**。``check``（T009）零写入
预检：读台账 / 档案 / 抓捕清单 / E 索引，按契约 §1 分级为阻断项与缺口。
``render``（T011）隐式跑同一遍 check，通过后原子写对象页 Markdown；全案渲染时
（T013）在对象页之后追加主档 ``REPORT_DIR/MAIN_DOC_NAME``，带 ``--person`` 只写
选中对象页。Markdown 全写完后再进 Word 阶段（T015）：逐份调
``lib/word_export.export_docx`` 出同目录同名 ``.docx``，``--no-word`` 跳过。
``finalize`` 按契约 §4 本期只保留子命令位：不写盘，返回 ``NOT_IMPLEMENTED``（退出码 2）。

退出码：0 成功（含已是 10 列的 skipped、check 仅有缺口）；1 check 有阻断项；
2 输入 / 解析 / 环境错误（migrate / check 零写入；``render`` 的 Word 阶段失败时
已写出的 ``.md`` 保留，回执 ``written`` 如实列出）。

只依赖 Python 3 标准库，不联网，不写 ``--root`` 以外。
"""

import argparse
import datetime
import io
import json
import os
import re
import sys

# ``python -I``（隔离模式）不把脚本目录放进 sys.path；直接执行脚本时靠这一行
# 才能导入同目录的 ``lib/``。以 ``scripts.person_report`` 导入时首行即可命中。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts import validate_case
    from scripts.lib import fsops, tables
    from scripts.lib.constants import (
        ARCHIVE_DIR,
        MAIN_DOC_NAME,
        OBJECT_DIR,
        REPORT_DIR,
    )
    from scripts.lib.person_report_model import (
        LoadError,
        archive_file_name,
        compute_gaps,
        load_arrest,
        load_org,
        load_people,
        load_plan,
        parse_archive,
        render_main_doc,
        render_object_page,
    )
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case
    from lib import fsops, tables
    from lib.constants import ARCHIVE_DIR, MAIN_DOC_NAME, OBJECT_DIR, REPORT_DIR
    from lib.person_report_model import (
        LoadError,
        archive_file_name,
        compute_gaps,
        load_arrest,
        load_org,
        load_people,
        load_plan,
        parse_archive,
        render_main_doc,
        render_object_page,
    )

# 台账路径 / 新表头以校验器的常量为唯一出处（#002-06），旧表头是迁移输入的字面量。
P_LEDGER = validate_case.P_LEDGER
ARREST_LIST = validate_case.ARREST_LIST
HEADER_OLD = ("P编号", "姓名", "身份", "角色/层级", "单位", "状态", "关联L/E", "备注")
HEADER_NEW = tuple(validate_case.P_HEADER)

# 契约 §1：级别 1 的阻断码进 errors；其余（FIELD_MISSING / ARCHIVE_MISSING /
# EVIDENCE_GAP / P_ARCHIVE_LINK_MISMATCH / AI_SUGGESTION_INCOMPLETE）一律缺口。
BLOCKING_CODES = (
    "ARREST_UNIT_MISSING",
    "P_ID_DUPLICATE",
    "P_NAME_AMBIGUOUS",
    "ARCHIVE_SECTION_MISSING",
    "ARCHIVE_TABLE_INVALID",
    "ARCHIVE_ID_MISMATCH",
)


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


# ---------------------------------------------------------------------------
# check：零写入预检（T009）
# ---------------------------------------------------------------------------


def _finding(code, file, line=0, field="", lookup="", message=""):
    """check 的统一发现项；``message`` 只在阻断级输出，便于人读。"""
    return {
        "code": code,
        "file": file,
        "line": int(line),
        "field": field,
        "lookup": lookup,
        "message": message,
    }


def _default_message(item):
    if item.get("field"):
        return "%s：%s" % (item["code"], item["field"])
    return item["code"]


def _classify(findings):
    """按 ``BLOCKING_CODES`` 分流：阻断进 errors（带 message），其余进 warnings。"""
    errors, warnings = [], []
    for item in findings:
        if item["code"] in BLOCKING_CODES:
            error = {
                "code": item["code"],
                "file": item["file"],
                "line": int(item["line"]),
                "message": item.get("message") or _default_message(item),
            }
            if item.get("field"):
                error["field"] = item["field"]
            errors.append(error)
        else:
            warnings.append(
                {
                    "code": item["code"],
                    "file": item["file"],
                    "line": int(item["line"]),
                    "field": item.get("field", ""),
                    "lookup": item.get("lookup", ""),
                }
            )
    return errors, warnings


def _check_input_error(code, file, line, message):
    """输入类错误（退出码 2、零写入）；载荷形状与 check 一致。"""
    return {
        "ok": False,
        "errors": [
            {"code": code, "file": file, "line": int(line), "message": message}
        ],
        "warnings": [],
        "counts": {"errors": 1, "warnings": 0},
    }


def _require_ledger(root, relative, header):
    """读必需台账并校验表头（fail-closed）。

    缺失 ⇔ ``LEDGER_MISSING``；读不了 / 表头不符 ⇔ ``LEDGER_INVALID``（均为
    级别 2）。check 读必需台账时靠它，不能静默当「空表」继续。
    """
    path = os.path.join(root, *relative.split("/"))
    if not os.path.isfile(path):
        raise LoadError("LEDGER_MISSING", relative, 0, "台账不存在：%s" % relative)
    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        raise LoadError("LEDGER_INVALID", relative, 0, "台账读取失败：%s" % exc)
    try:
        return tables.require_table(text, header)
    except tables.TableError as exc:
        raise LoadError("LEDGER_INVALID", relative, 0, "表头不合法：%s" % exc)


def _evidence_ids(root):
    """证据索引里的 E 编号集合（缺失 / 坏表头按级别 2，fail-closed）。"""
    table = _require_ledger(root, validate_case.E_LEDGER, validate_case.E_HEADER)
    column = validate_case.E_HEADER[validate_case.E_HEADER.index("E编号")]
    ids = set()
    for row in table.rows:
        value = (row.get(column) or "").strip()
        if value:
            ids.add(value)
    return ids


def _arrest_findings(arrest):
    """抓捕对象清单里缺「抓捕单位」的行 ⇒ 阻断。"""
    findings = []
    for pid, entry in arrest.by_pid.items():
        if entry.get("unit_missing"):
            findings.append(
                _finding(
                    "ARREST_UNIT_MISSING",
                    ARREST_LIST,
                    entry["line"],
                    "抓捕单位",
                    message="%s 缺抓捕单位" % pid,
                )
            )
    return findings


def _undistinguished(person):
    """别名与关联信息都为空 ⇒ 该人无可区分信息。"""
    return person.alias.strip() == "" and person.related.strip() == ""


def _identity_number(archive):
    """档案 1.1 身份信息里的身份证号；档案缺失 / 未填时为空串。"""
    if archive is None:
        return ""
    for row in archive.identity:
        if (row.get("字段") or "").strip() == "身份证号":
            return (row.get("内容") or "").strip()
    return ""


def _distinguished_by_identity(states, left, right):
    """两人档案的身份证号都非空且不同 ⇒ 足以区分（data-model §1）。

    档案缺失、任一方未填、或号码相同都不算可区分（fail-closed）。
    """
    left_archive = states.get(left.pid, (None, []))[0]
    right_archive = states.get(right.pid, (None, []))[0]
    left_number = _identity_number(left_archive)
    right_number = _identity_number(right_archive)
    return bool(left_number) and bool(right_number) and left_number != right_number


def _ambiguous_pair(persons, states):
    """同名组内任一「对」都无可区分信息 ⇒ 重名歧义（逐对判定）。

    ``persons`` 已按 P 编号去重，故每一对都来自不同 pid。
    """
    for index, left in enumerate(persons):
        for right in persons[index + 1 :]:
            if _distinguished_by_identity(states, left, right):
                continue
            if _undistinguished(left) and _undistinguished(right):
                return True
    return False


def _people_findings(people, states):
    """台账级阻断：P 编号重复 / 重名且无别名、关联或身份证可区分。"""
    findings = []
    by_pid = {}
    for person in people:
        by_pid.setdefault(person.pid, []).append(person)
    for pid, group in by_pid.items():
        if len(group) > 1:
            findings.append(
                _finding(
                    "P_ID_DUPLICATE",
                    P_LEDGER,
                    0,
                    "P编号",
                    message="P编号重复：%s（%d 行）" % (pid, len(group)),
                )
            )

    by_name = {}
    for person in people:
        name = person.name.strip()
        if name:
            by_name.setdefault(name, []).append(person)
    for name, group in by_name.items():
        # 同一 P 编号的重复行只算 P_ID_DUPLICATE，不参与「重名」判定。
        distinct = {}
        for person in group:
            distinct.setdefault(person.pid, person)
        if _ambiguous_pair(list(distinct.values()), states):
            findings.append(
                _finding(
                    "P_NAME_AMBIGUOUS",
                    P_LEDGER,
                    0,
                    "姓名",
                    message="重名且无别名/关联信息可区分：%s" % name,
                )
            )
    return findings


def _archive_findings(root, person, evidence_ids):
    """返回 ``(archive_or_None, findings)``；Ruling 18：有阻断级 warning 时跳过缺口。

    档案缺失 / 读不了时 ``archive`` 为 ``None``，``findings`` 仍按缺口口径给出。
    """
    relative = "%s/%s" % (
        ARCHIVE_DIR,
        archive_file_name(person.pid, person.name),
    )
    path = os.path.join(root, *relative.split("/"))
    if not os.path.isfile(path):
        return None, compute_gaps(person, None, evidence_ids)

    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        return None, [
            _finding(
                "ARCHIVE_TABLE_INVALID",
                relative,
                0,
                message="档案读取失败：%s" % exc,
            )
        ]

    archive, warnings = parse_archive(text, relative)
    findings = list(warnings)
    if archive.pid != person.pid:
        findings.append(
            _finding(
                "ARCHIVE_ID_MISMATCH",
                relative,
                1,
                "P编号",
                message="档案 H1 P编号 %r 与台账 %r 不一致"
                % (archive.pid, person.pid),
            )
        )
    if any(item["code"] in BLOCKING_CODES for item in findings):
        return archive, findings
    findings.extend(compute_gaps(person, archive, evidence_ids))
    return archive, findings


def _analyze(root):
    """唯一分析通道：读台账 / 清单，逐档案解析一次。

    返回 ``(people, arrest, states, findings)``。

    ``states[pid] = (archive_or_None, person_findings)``。``check`` 与 ``render``
    共用这一遍，避免同一档案被解析两次（同档案的 findings 也只有一份）；``render``
    也直接复用这里读好的 ``arrest``，不再二次 ``load_arrest``。
    ``LoadError`` 原样抛给调用方转退出码 2。
    """
    people = load_people(root)
    arrest = load_arrest(root)
    evidence_ids = _evidence_ids(root)

    findings = []
    findings.extend(_arrest_findings(arrest))
    states = {}
    for person in people:
        archive, person_findings = _archive_findings(root, person, evidence_ids)
        states[person.pid] = (archive, person_findings)
        findings.extend(person_findings)
    # 重名判定要看档案身份证号，故放在逐档案解析之后（同档案仍只解析一次）。
    findings.extend(_people_findings(people, states))
    return people, arrest, states, findings


def run_check(args):
    root = os.path.abspath(args.root or os.getcwd())
    if not os.path.isdir(root):
        return 2, _check_input_error(
            "ROOT_MISSING", "", 0, "项目根不存在或不是目录：%s" % root
        )

    try:
        _people, _arrest, _states, findings = _analyze(root)
        # 契约 §1：check 读组织架构与 L 索引；缺失 / 坏表头在预检即转级别 2
        # （与 E 索引同一口径），不能等 render 走到主档阶段才失败。
        _require_ledger(root, validate_case.O_LEDGER, validate_case.O_HEADER)
        _require_ledger(root, validate_case.L_LEDGER, validate_case.L_HEADER)
    except LoadError as exc:
        return 2, _check_input_error(exc.code, exc.file, exc.line, exc.message)

    errors, warnings = _classify(findings)
    return (1 if errors else 0), {
        "ok": not errors,
        "errors": errors,
        "warnings": warnings,
        "counts": {"errors": len(errors), "warnings": len(warnings)},
    }


# ---------------------------------------------------------------------------
# render：隐式 check 后原子写对象页（T011）/ 全案追加主档（T013）
# ---------------------------------------------------------------------------


def _render_payload(ok, written, warnings, errors=()):
    """Ruling 23 的 render 回执；成功时不含 ``errors`` 键。"""
    payload = {
        "ok": ok,
        "written": list(written),
        "skipped": [],
        "warnings": list(warnings),
    }
    if not ok:
        payload["errors"] = list(errors)
    return payload


def _render_error(code, file, message, line=0):
    return _render_payload(
        False,
        [],
        [],
        [{"code": code, "file": file, "line": int(line), "message": message}],
    )


def _selected_people(people, requested):
    """按台账顺序返回选中人员；``requested`` 为空 ⇒ 全案。未知 pid ⇒ ``None``。

    先去重、先验全部 pid（Ruling 24：写盘前一个都不许漏验），再按台账顺序取。
    """
    if not requested:
        return list(people)

    by_pid = {}
    for person in people:
        by_pid.setdefault(person.pid, person)
    wanted = set()
    for pid in requested:
        if pid not in by_pid:
            return None
        wanted.add(pid)
    return [person for person in people if person.pid in wanted]


def _case_name(root):
    """《案件信息》「基本信息」段内「案件名称」的第二列。

    只在段首到下一个 ``##`` 标题之间找**首个**首列为「案件名称」的行；该行第二列
    为空或段内没有该行 ⇒ 空串（不向后扫，段外同名行一律不采用）。文件缺失 / 读不了
    同样返回空串。主档 H1 与封面用它（空案名由 ``render_main_doc`` 兜成「—」）。
    分区标题的判定（含前置编号 / 全角空格变体）与 ``validate_case`` 共用一处。
    """
    path = os.path.join(root, *validate_case.CASE_INFO.split("/"))
    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        return ""
    in_section = False
    for line in text.splitlines():
        stripped = line.strip()
        if validate_case.LEVEL_TWO_HEADING_RE.match(stripped):
            in_section = (
                validate_case.BASIC_INFO_HEADING_RE.match(stripped) is not None
            )
            continue
        if not in_section:
            continue
        cells = tables.split_cells(line)
        if cells is None or len(cells) < 2 or cells[0] != "案件名称":
            continue
        return cells[1].strip()
    return ""


_DATE_ARG_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _valid_date(value):
    """``--date`` 只收 ``YYYY-MM-DD`` 的真实日历日期；非法返回 ``None``。

    先卡形状再交给 ``date.fromisoformat``：Python 3.11+ 的 ``fromisoformat`` 还认
    ``20261201`` / 周历日期，只靠它会把非 ``YYYY-MM-DD`` 的写法放进来。
    """
    if not _DATE_ARG_RE.match(value):
        return None
    try:
        return datetime.date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def run_render(args):
    root = os.path.abspath(args.root or os.getcwd())
    if not os.path.isdir(root):
        return 2, _render_error(
            "ROOT_MISSING", "", "项目根不存在或不是目录：%s" % root
        )

    # 入口校验：非法日期必须零写入退出 2，不能把 `2026/12/01` 原样写进页脚（M2）。
    date_arg = getattr(args, "date", None)
    if date_arg is None:
        date = datetime.date.today().isoformat()
    else:
        date = _valid_date(date_arg)
        if date is None:
            return 2, _render_error(
                "DATE_INVALID",
                "",
                "生成日期须为 YYYY-MM-DD 的真实日期：%r" % date_arg,
            )

    try:
        people, arrest, states, findings = _analyze(root)
    except LoadError as exc:
        return 2, _render_error(exc.code, exc.file, exc.message, exc.line)

    errors, _warnings = _classify(findings)
    if errors:
        # 案件级阻断：与选择无关，零写入（Ruling 24）。
        return 1, _render_payload(False, [], [], errors)

    requested = getattr(args, "person", None)
    selected = _selected_people(people, requested)
    if selected is None:
        return 2, _render_error(
            "PERSON_NOT_FOUND", P_LEDGER, "台账里没有选中的 P 编号"
        )

    plans = []
    pages_by_pid = {}
    for person in selected:
        archive, person_findings = states[person.pid]
        # 一次分类同源产出缺口与回执 warnings（不再手筛 BLOCKING_CODES）。
        _errors_i, warnings_i = _classify(person_findings)
        relative = "%s/%s" % (
            OBJECT_DIR,
            archive_file_name(person.pid, person.name),
        )
        target = os.path.join(root, *relative.split("/"))
        if not fsops.realpath_within(root, target):
            return 2, _render_error(
                "PATH_OUTSIDE_ROOT",
                relative,
                "对象页路径越出项目根：%s" % relative,
            )
        text = render_object_page(person, archive, warnings_i, date)
        plans.append((relative, target, text, warnings_i))
        pages_by_pid[person.pid] = text

    # 全案（未带 --person）：对象页之后追加主档，内嵌本次渲染的全部对象页；
    # 带 --person 时保持 T011 行为，不产主档。
    if not requested:
        relative = "%s/%s" % (REPORT_DIR, MAIN_DOC_NAME)
        target = os.path.join(root, *relative.split("/"))
        if not fsops.realpath_within(root, target):
            return 2, _render_error(
                "PATH_OUTSIDE_ROOT",
                relative,
                "主档路径越出项目根：%s" % relative,
            )
        # FR-015：主档二、三、六段要读《抓捕方案》与组织架构台账。
        try:
            plan_rows = load_plan(root)
            org_rows = load_org(root)
        except LoadError as exc:
            return 2, _render_error(exc.code, exc.file, exc.message, exc.line)
        text = render_main_doc(
            _case_name(root),
            arrest,
            pages_by_pid,
            date,
            plan_rows=plan_rows,
            org_rows=org_rows,
            people=people,
        )
        # 主档不新增 warnings：缺口只来自各对象页（Ruling 28）。
        plans.append((relative, target, text, []))

    # 回执只覆盖真正写成的文件：中途失败时已写文件与对应 warnings 保留，后续不报。
    written = []
    warnings = []
    for relative, target, text, warnings_i in plans:
        try:
            fsops.atomic_write(target, text)
        except Exception as exc:  # noqa: BLE001 - 契约 §2 行为 5：已写文件保留
            return 2, _render_payload(
                False,
                written,
                warnings,
                [
                    {
                        "code": "WRITE_FAILED",
                        "file": relative,
                        "line": 0,
                        "message": "%s: %s" % (type(exc).__name__, exc),
                    }
                ],
            )
        written.append(relative)
        warnings.extend(warnings_i)

    # 行为 1：Markdown 阶段全部成功后才进 Word；--no-word 整段跳过。
    if getattr(args, "no_word", False):
        return 0, _render_payload(True, written, warnings)

    # python-docx 按需导入：research R7 要求无 python-docx 时仍可用 --no-word。
    try:
        try:
            from scripts.lib import word_export
        except ImportError:
            from lib import word_export
    except ImportError as exc:
        # 依赖缺失是全局失败，但 file 仍指向首份未产出的 .docx，便于按目录定位。
        first_docx = (
            os.path.splitext(plans[0][0])[0] + ".docx" if plans else ""
        )
        return 2, _render_payload(
            False,
            written,
            warnings,
            [
                {
                    "code": "WORD_EXPORT_FAILED",
                    "file": first_docx,
                    "line": 0,
                    "message": "Word 导出不可用：%s" % exc,
                }
            ],
        )

    # 行为 2/3：保持 written 顺序逐份导出；先全部 .md 再各 .docx，同 md 同序。
    for relative, md_target, text, _warnings_i in plans:
        docx_relative = os.path.splitext(relative)[0] + ".docx"
        docx_target = os.path.join(root, *docx_relative.split("/"))
        first_line = text.splitlines()[0] if text else ""
        title = first_line[2:] if first_line.startswith("# ") else ""
        try:
            word_warnings = word_export.export_docx(
                md_target,
                title,
                docx_target,
                md_to_word=getattr(args, "md_to_word", None),
                docx_formatter=getattr(args, "docx_formatter", None),
            )
        except word_export.WordHelperMissing as exc:
            # 行为 4：缺 helper 退出 2；已写 .md 保留，磁盘零 docx。
            return 2, _render_payload(
                False,
                written,
                warnings,
                [
                    {
                        "code": "WORD_HELPER_MISSING",
                        "file": "",
                        "line": 0,
                        "message": str(exc),
                    }
                ],
            )
        except word_export.WordExportError as exc:
            # 行为 5：helper 失败同样退出 2，定位到该份 docx。
            return 2, _render_payload(
                False,
                written,
                warnings,
                [
                    {
                        "code": exc.code,
                        "file": docx_relative,
                        "line": 0,
                        "message": str(exc),
                    }
                ],
            )
        except Exception as exc:  # noqa: BLE001 - 行为 6：其余异常按 WRITE_FAILED
            return 2, _render_payload(
                False,
                written,
                warnings,
                [
                    {
                        "code": "WRITE_FAILED",
                        "file": docx_relative,
                        "line": 0,
                        "message": "%s: %s" % (type(exc).__name__, exc),
                    }
                ],
            )
        written.append(docx_relative)
        warnings.extend(word_warnings)
    return 0, _render_payload(True, written, warnings)


def run_finalize(args):
    """契约 §4：第二刀才实现；本期只保留子命令位，零写入、退出码 2。"""
    return 2, _render_error(
        "NOT_IMPLEMENTED",
        "",
        "finalize 留待第二刀实现（冻结发放版 / 单位分册 / 变更日志）",
    )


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

    check_parser = subparsers.add_parser(
        "check", help="零写入预检：聚合阻断项与缺口"
    )
    check_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    check_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")

    render_parser = subparsers.add_parser(
        "render", help="隐式预检后写对象页 / 主档并导出同名 Word（--no-word 只出 Markdown）"
    )
    render_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    render_parser.add_argument(
        "--person",
        action="append",
        default=None,
        help="只重渲该对象页（可重复，按台账顺序）；缺省全案",
    )
    render_parser.add_argument(
        "--date",
        default=None,
        help="生成日期 YYYY-MM-DD（须为真实日期），缺省当天，写入页脚",
    )
    render_parser.add_argument(
        "--no-word", action="store_true", help="只生成 Markdown，不导出 Word"
    )
    render_parser.add_argument(
        "--md-to-word", default=None, help="覆盖 md-to-word 脚本路径"
    )
    render_parser.add_argument(
        "--docx-formatter", default=None, help="覆盖 docx_formatter 脚本路径"
    )
    render_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")

    finalize_parser = subparsers.add_parser(
        "finalize",
        help="第二刀：冻结发放版 / 单位分册 / 变更日志（本期只保留子命令位）",
    )
    finalize_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    finalize_parser.add_argument("--unit", default=None, help="只处理该单位（第二刀）")
    finalize_parser.add_argument(
        "--date", default=None, help="生成日期 YYYY-MM-DD（第二刀）"
    )
    finalize_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    return parser


_RUNNERS = {
    "migrate": run_migrate,
    "check": run_check,
    "render": run_render,
    "finalize": run_finalize,
}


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


def _emit_check(payload):
    """check 的文本回执：errors → stderr，warnings → stdout（每条都带定位）。"""
    for item in payload["errors"]:
        _write_stream(
            sys.stderr,
            "- [%s] %s:%d %s\n"
            % (
                item["code"],
                item["file"],
                int(item.get("line", 0)),
                item.get("message", ""),
            ),
        )
    # 内部异常载荷（``_error_payload``）没有 ``warnings`` 键，这里必须容缺。
    for item in payload.get("warnings", []):
        _write_stream(
            sys.stdout,
            "- [%s] %s:%d %s %s\n"
            % (
                item["code"],
                item["file"],
                int(item.get("line", 0)),
                item.get("field", ""),
                item.get("lookup", ""),
            ),
        )


def _emit_render(payload):
    """render 的文本回执：已写路径 → stdout；errors / warnings → stderr。"""
    for path in payload["written"]:
        _write_stream(sys.stdout, "已生成：%s\n" % path)
    for item in payload.get("errors", []):
        _write_stream(
            sys.stderr,
            "- [%s] %s:%d %s\n"
            % (
                item["code"],
                item["file"],
                int(item.get("line", 0)),
                item.get("message", ""),
            ),
        )
    for item in payload.get("warnings", []):
        field = item.get("field", "")
        lookup = item.get("lookup", "")
        if field or lookup:
            line = "- [%s] %s %s\n" % (item["code"], field, lookup)
        else:
            line = "- [%s] %s\n" % (item["code"], item.get("message", ""))
        _write_stream(sys.stderr, line)


def emit(payload, as_json, dry_run=False, command=None):
    # Ruling 24：按子命令显式分派，不靠载荷里有没有某个键来猜。
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    if command == "check":
        _emit_check(payload)
        return
    if command == "render":
        _emit_render(payload)
        return
    if command == "finalize":
        _emit_check(payload)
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
    emit(
        payload,
        getattr(args, "json", False),
        getattr(args, "dry_run", False),
        command=args.command,
    )
    return code


if __name__ == "__main__":
    sys.exit(main())
