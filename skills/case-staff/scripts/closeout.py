"""收口机械层（018-case-staff-three-zones / T013 / T014 / T015 / T016）。

``plan`` 子命令：读 ``--decisions``（AI 在会话内产出的决策 JSON）或按工作区
自动列草稿候选，做**结构校验**并渲染归档清单与 manifest；**零写入**。

``apply`` 子命令实现六动作——归位 / 编号 / 台账草稿 / A 速览与修订 / 当日动态 /
索引刷新与校验——顺序固定、失败即停。语义判断（去向选择、合并判断、收口单措辞）
由 AI 完成。

契约见 ``docs/superpowers/specs/018-case-staff-three-zones/contracts/closeout-cli.md``
§1–§5，字段口径见 ``data-model.md`` §2 / §6 / §7。

只依赖 Python 3 标准库，不联网。
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import sys

# ``python -I`` 不把脚本目录放进 sys.path；直接执行脚本时靠这一行导入同目录模块。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts import digest, init_case, validate_case
    from scripts.lib import blocks, fsops, ids, tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import digest
    import init_case
    import validate_case
    from lib import blocks, fsops, ids, tables

MANIFEST_VERSION = 1

WORKSPACE_ROOT = "00-工作区"
MATERIAL_ROOT = "材料"

ARCHIVE = "归档"
DRAFT = "留草稿"
DELETE = "删除"
DISPOSALS = (ARCHIVE, DRAFT, DELETE)
ITEM_FIELDS = ("source", "target", "become", "disposal")

# data-model §2.2 #6：工作区里的数据类文件只允许留草稿，走平台上传口。
MATERIAL_EXTENSIONS = (".xlsx", ".xls", ".csv", ".pdf")

# data-model §6.2：专题文件夹只能落在两个专题目录下。
TOPIC_PARENTS = ("研判/01-专题研判", "研判/02-综合研判")
# data-model §2.1：「成为」的第二种合法取值。
BECOME_MERGED_RE = re.compile(r"^并入 .+ 修订记录$")

# 动作 4：A 文件溯源块与修订记录行（data-model §3.3 / 研判报告模板）。
TRACE_BLOCK = "研判溯源"
TRACE_HEADER = ("溯源项", "内容")
TRACE_REVISION_LABEL = "修订记录"

# 动作 5：收口单落点与模板（data-model §3.1/§3.2）。
DAILY_DIR = "专案协同/01-每日动态"
DAILY_TEMPLATE_REL = "assets/每日动态.template.md"
SKILL_ROOT = os.path.dirname(_SCRIPTS_DIR)

# 控制者裁定（T014；2026-11-30 扩 P/O/V）：台账草稿只允许这七本，状态只取 data-model §7 的草稿值。
# P 只允许「待定」：到案/在逃是办案人的事实认定，AI 不写。
# O 没有「状态」列（组织只编号、不建目录），按表头缺列处理，不填默认状态。
# V 也没有「状态」列，受控的是「结果」；对应L/依据E 必填（前提与校验器同源，见 V_REQUIRED_COLUMNS）。
LEDGER_KEYS = ("A", "L", "E", "T", "P", "O", "V")
LEDGER_STATUS_COLUMN = "状态"
LEDGER_DEFAULT_STATUS = {
    "A": "新发现",
    "L": "待核查",
    "E": "草稿",
    "T": "待办",
    "P": "待定",
}
LEDGER_DRAFT_STATUSES = {
    "A": ("新发现", "分析中"),
    "L": ("待核查",),
    "E": ("草稿",),
    "T": ("待办",),
    "P": ("待定",),
}
_LEDGER_BY_KEY = {
    prefix: (rel, header, id_column)
    for prefix, rel, header, id_column in validate_case.LEDGER_SPECS
    if prefix in LEDGER_KEYS
}

# 没有「状态」列、改用别的受控值落闸的台账：列名 + 允许值（取值处唯一：constants）。
LEDGER_RESULT_COLUMNS = {"V": ("结果", validate_case.constants.V_RESULTS)}
# 这些台账的行必须带上的引用列（前提与校验器同源）。
LEDGER_REQUIRED_COLUMNS = {"V": validate_case.V_REQUIRED_COLUMNS}


def _finding(code, file, message, line=0):
    return {"code": code, "file": file, "line": int(line), "message": message}


def _sorted(findings):
    return sorted(
        findings,
        key=lambda item: (item["file"], item["line"], item["code"], item["message"]),
    )


def _warning_texts(warnings):
    """契约 §2.2：``warnings`` 是字符串数组，``CODE：message`` 前缀保留机器可读码。"""
    return sorted(
        "%s：%s" % (finding["code"], finding["message"]) for finding in warnings
    )


def _error_payload(errors, warnings):
    return {
        "ok": False,
        "manifest": None,
        "checklist_markdown": "",
        "warnings": _warning_texts(warnings),
        "errors": _sorted(errors),
    }


def _normalize_ref(value):
    """路径输入统一成 ``/`` 分隔的项目内相对路径；非字符串返回 None（列 7）。"""
    if not isinstance(value, str):
        return None
    return validate_case._normalize_rel(value)


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _file_digests(root):
    """``root`` 子树下每个文件的 ``(相对路径, sha256)``，按路径排序。

    目录内容哈希与 manifest ``snapshot[].files`` 共用这一份取数口径
    （``#002-06``：同一前提只写一处）。
    """
    rows = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            relative = os.path.relpath(full, root).replace(os.sep, "/")
            rows.append((relative, _sha256_file(full)))
    rows.sort()
    return rows


def _content_hash(path):
    """文件取内容 sha256；目录取「(相对路径, 文件 sha256) 排序后拼接」的 sha256。"""
    if os.path.isfile(path):
        return _sha256_file(path)
    digest = hashlib.sha256()
    for relative, value in _file_digests(path):
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(value.encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


def _find_material_file(path):
    """递归找目录内第一个数据类扩展名文件（相对路径）；没有返回 None。

    目录删除允许嵌套子目录，故与需要哈希的 ``_file_digests`` 分开：这里只扫
    扩展名，不读文件内容。
    """
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames.sort()
        for name in sorted(filenames):
            if os.path.splitext(name)[1].lower() in MATERIAL_EXTENSIONS:
                full = os.path.join(dirpath, name)
                return os.path.relpath(full, path).replace(os.sep, "/")
    return None


def _iter_files(root, base):
    """``base`` 子树下全部文件的项目内相对路径，排序后返回。"""
    files = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            files.append(os.path.relpath(full, root).replace(os.sep, "/"))
    return sorted(files)


def _topic_note_rel(folder):
    """专题文件夹的同名 A 文件相对路径：``<父目录>/<folder 的 basename>.md``。"""
    parent, _, name = folder.rpartition("/")
    note = name + ".md"
    return parent + "/" + note if parent else note


def _topic_ready(ws, topic):
    """专题可用 = 有 topic、有 folder、且 folder 的同级存在同名 A 文件。"""
    if not topic:
        return False
    folder = topic.get("folder")
    if not folder:
        return False
    return ws.isfile(_topic_note_rel(folder))


def _within(path, folder):
    return path == folder or path.startswith(folder + "/")


def _path_outside(value):
    """含 ``..`` 段、盘符或绝对路径 ⇒ 越出项目根（data-model §6.2）。

    Windows 上 ``C:x`` 是盘符相对路径（``os.path.isabs`` 为假），交给
    ``splitdrive`` 兜住，避免 ``os.path.join`` 丢掉项目根。
    """
    drive, _rest = os.path.splitdrive(value)
    return bool(drive) or os.path.isabs(value) or ".." in value.split("/")


def _session_invalid(session_name):
    """data-model §6.2：session 必须是 ``00-工作区/`` 下一级单段目录名。"""
    return (
        not session_name
        or "/" in session_name
        or session_name in (".", "..")
    )


def _manifest_date_ok(value):
    """manifest ``date`` 必须是规范化的 ``YYYY-MM-DD``（结构复检与动作 5 共用）。

    ``_parse_date`` 只认 ``YYYY-MM-DD``；再要求与 ``isoformat`` 逐字相等，
    才能拒绝带换行 / 竖线等会被拼进路径或收口单的字符。
    """
    if not isinstance(value, str):
        return False
    parsed = validate_case._parse_date(value)
    return parsed is not None and value == parsed.isoformat()


def _source_allowed(source, session_name):
    """source 只允许在 ``00-工作区/<session>/`` 下，或是项目根的单文件。"""
    if source.startswith("%s/%s/" % (WORKSPACE_ROOT, session_name)):
        return True
    return "/" not in source


def _become_invalid(value):
    """「成为」只允许裸文件名或「并入 Axxx 修订记录」（data-model §2.1）。"""
    if BECOME_MERGED_RE.match(value):
        return False
    drive, _rest = os.path.splitdrive(value)
    if drive or os.path.isabs(value):
        return True
    if "/" in value or "\\" in value:
        return True
    return value in ("", ".", "..")


def _topic_structure_ok(ws, topic):
    """data-model §6.2：folder 存在且是目录、位于专题目录下、basename 以 id 开头。"""
    folder = topic.get("folder")
    topic_id = topic.get("id")
    if not folder or not os.path.isdir(ws.rel_path(folder)):
        return False
    parent = next(
        (
            candidate
            for candidate in TOPIC_PARENTS
            if folder.startswith(candidate + "/")
            and folder.count("/") == candidate.count("/") + 1
        ),
        None,
    )
    if parent is None:
        return False
    if not topic_id or not os.path.basename(folder).startswith(topic_id):
        return False
    return True


def _normalize_topic(raw):
    if not isinstance(raw, dict):
        return None
    topic_id = raw.get("id")
    theme = raw.get("theme")
    return {
        "id": topic_id if isinstance(topic_id, str) else None,
        "theme": theme if isinstance(theme, str) else None,
        "folder": _normalize_ref(raw.get("folder")),
    }


def _read_decisions(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError, UnicodeError) as exc:
        return None, "无法读取决策 JSON：%s: %s" % (type(exc).__name__, exc)
    if not isinstance(data, dict):
        return None, "决策 JSON 顶层必须是对象"
    return data, None


def _plan_ledger(decisions, decisions_ref, draft_mode, root=None):
    """校验并归一化 ``decisions.ledger``（T014 裁定 1/2），返回 ``(rows, errors)``。

    只做机械校验：台账键、列名、编号列不可手填、状态受控值；语义内容由 AI 提供。
    草稿模式（无 ``--decisions``）一律空列表。
    ``root`` 给出时加查 P 重名（见 ``_duplicate_people_errors``），plan 与 apply 复检共用。
    """
    if draft_mode:
        return [], []
    raw = decisions.get("ledger")
    if raw is None:
        return [], []
    if not isinstance(raw, list):
        return [], [_finding("LEDGER_ROW_INVALID", decisions_ref, "ledger 必须是数组")]
    rows = []
    errors = []
    for index, entry in enumerate(raw):
        label = "ledger 第 %d 条" % (index + 1)
        if not isinstance(entry, dict):
            errors.append(
                _finding("LEDGER_ROW_INVALID", decisions_ref, label + "不是对象")
            )
            continue
        key = entry.get("ledger")
        spec = _LEDGER_BY_KEY.get(key) if isinstance(key, str) else None
        if spec is None:
            errors.append(
                _finding(
                    "LEDGER_ROW_INVALID",
                    decisions_ref,
                    label + "的台账必须是 %s：%r" % ("/".join(LEDGER_KEYS), key),
                )
            )
            continue
        _rel, header, id_column = spec
        fields = entry.get("fields")
        if not isinstance(fields, dict):
            errors.append(
                _finding(
                    "LEDGER_ROW_INVALID", decisions_ref, label + "的 fields 必须是对象"
                )
            )
            continue
        resolved = {}
        broken = False
        for column, value in fields.items():
            if not isinstance(column, str) or column not in header:
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 的字段不在 %s 表头：%r" % (label, key, column),
                    )
                )
                broken = True
                continue
            if column == id_column:
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 不能手填编号列 %s（由脚本分配）" % (label, column),
                    )
                )
                broken = True
                continue
            if not isinstance(value, str):
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 的字段 %s 值必须是字符串" % (label, column),
                    )
                )
                broken = True
                continue
            text = value.strip()
            if "|" in text or "\n" in text or "\r" in text:
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 的字段 %s 值不能包含 | 或换行" % (label, column),
                    )
                )
                broken = True
                continue
            resolved[column] = text
        if broken:
            continue
        if LEDGER_STATUS_COLUMN in header:
            status = resolved.get(LEDGER_STATUS_COLUMN)
            if not status:
                resolved[LEDGER_STATUS_COLUMN] = LEDGER_DEFAULT_STATUS[key]
            elif status not in LEDGER_DRAFT_STATUSES[key]:
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 的状态只允许：%s（实得 %r）"
                        % (key, "、".join(LEDGER_DRAFT_STATUSES[key]), status),
                    )
                )
                continue
        if key in LEDGER_RESULT_COLUMNS:
            result_column, allowed_results = LEDGER_RESULT_COLUMNS[key]
            result = resolved.get(result_column)
            if result not in allowed_results:
                errors.append(
                    _finding(
                        "LEDGER_ROW_INVALID",
                        decisions_ref,
                        "%s 的%s只允许：%s（实得 %r）"
                        % (key, result_column, "、".join(allowed_results), result),
                    )
                )
                continue
        missing_columns = [
            column
            for column in LEDGER_REQUIRED_COLUMNS.get(key, ())
            if not resolved.get(column)
        ]
        if missing_columns:
            errors.append(
                _finding(
                    "LEDGER_ROW_INVALID",
                    decisions_ref,
                    "%s 行缺必填列：%s" % (key, "、".join(missing_columns)),
                )
            )
            continue
        # 按表头顺序输出，提交给 action 3 时缺列补空串（裁定 4）。
        rows.append(
            {
                "ledger": key,
                "fields": {
                    column: resolved[column] for column in header if column in resolved
                },
            }
        )
    errors.extend(_duplicate_people_errors(rows, root, decisions_ref))
    return rows, errors


def _draft_items(root, session_name):
    """无 ``--decisions``：会话内全部文件列候选，处置默认留草稿，供人补全。"""
    base = os.path.join(root, *("%s/%s" % (WORKSPACE_ROOT, session_name)).split("/"))
    return [
        {"source": relative, "target": None, "become": None, "disposal": DRAFT}
        for relative in _iter_files(root, base)
    ]


def _plan_items(root, session_name, decisions, decisions_ref, draft_mode, check_fs=True):
    """结构校验 + 归一化，返回 ``(items, summary, topic, errors, warnings)``。

    ``check_fs=False`` 供 ``apply`` 复检：不要求 source 仍存在（首次 apply 已归位后
    重跑需要幂等），其余规则与 ``plan`` 相同。
    """
    errors = []
    warnings = []
    ws = validate_case.Workspace(root)

    topic = _normalize_topic(decisions.get("topic"))
    topic_broken = False
    if topic is not None:
        folder = topic.get("folder")
        if folder is None:
            errors.append(_finding("TOPIC_INVALID", decisions_ref, "topic.folder 为空"))
            topic_broken = True
        elif _path_outside(folder):
            errors.append(
                _finding(
                    "PATH_OUTSIDE",
                    decisions_ref,
                    "专题文件夹越界：%s" % folder,
                )
            )
            topic_broken = True
        elif not _topic_structure_ok(ws, topic):
            errors.append(
                _finding(
                    "TOPIC_INVALID",
                    decisions_ref,
                    "专题文件夹不合法：%s" % folder,
                )
            )
            topic_broken = True
        if topic_broken:
            # 不再读越界/非法路径；也不再叠加 NO_TOPIC_TARGET 噪声。
            topic = None
    summary = decisions.get("summary")
    if not isinstance(summary, dict):
        if draft_mode:
            warnings.append(
                _finding(
                    "SUMMARY_MISSING",
                    decisions_ref,
                    "未提供 --decisions，清单为草稿，summary 待补全",
                )
            )
        else:
            errors.append(
                _finding("SUMMARY_MISSING", decisions_ref, "决策 JSON 缺少 summary（五问）")
            )
        summary = None

    topic_ready = _topic_ready(ws, topic)
    if not topic_ready and not topic_broken:
        # FR-027：本次工作没有同名 A 专题 ⇒ 处置只给 留草稿 / 先立 A / 删除，
        # 清单必须把「先立 A」作为选项说出来（R2-1）。建 A 正本与目录由人确认后
        # 执行，plan 本身仍零写入。
        warnings.append(
            _finding(
                "NO_TOPIC_OPTIONS",
                topic["folder"] if topic else WORKSPACE_ROOT + "/" + session_name,
                "无同名 A 专题：处置可选 留草稿 / 先立 A / 删除；"
                "先立 A 请先建 A 正本与同名文件夹后重跑 plan",
            )
        )
    raw_items = decisions.get("items")
    if not isinstance(raw_items, list):
        errors.append(
            _finding("ITEM_FIELDS_MISSING", decisions_ref, "items 必须是条目数组")
        )
        return [], summary, topic, errors, warnings

    items = []
    seen_sources = set()
    seen_targets = {}
    for index, raw in enumerate(raw_items):
        label = "第 %d 条" % (index + 1)
        if not isinstance(raw, dict):
            errors.append(
                _finding("ITEM_FIELDS_MISSING", decisions_ref, label + "不是对象")
            )
            continue
        missing = [field for field in ITEM_FIELDS if field not in raw]
        if missing:
            errors.append(
                _finding(
                    "ITEM_FIELDS_MISSING",
                    decisions_ref,
                    "%s缺少字段：%s" % (label, "、".join(missing)),
                )
            )
            continue
        source = _normalize_ref(raw.get("source"))
        # F1：source 只能是「会话内部路径」或「项目根普通文件」，任何根级目录 /
        # 会话文件夹本身 / '.' 都会让动作 1 删除或搬走整棵子树，必须前置拦下。
        if not source or source == ".":
            errors.append(
                _finding(
                    "SOURCE_INVALID",
                    decisions_ref,
                    "%s的 source 无效：%r" % (label, raw.get("source")),
                )
            )
            continue
        if source == WORKSPACE_ROOT + "/" + session_name:
            errors.append(
                _finding(
                    "SOURCE_INVALID",
                    source,
                    "source 必须是会话文件夹内部路径：%s" % source,
                )
            )
            continue
        if _path_outside(source) or not _source_allowed(source, session_name):
            errors.append(_finding("PATH_OUTSIDE", source, "源路径越界：%s" % source))
            continue
        if "/" not in source:
            root_level_path = ws.rel_path(source)
            # 幂等：根级 source 不存在时放行（二次 apply 场景）；存在却不是普通文件
            # ⇒ 根级目录，禁止。
            if os.path.exists(root_level_path) and not os.path.isfile(root_level_path):
                errors.append(
                    _finding(
                        "SOURCE_INVALID",
                        source,
                        "根级 source 必须是普通文件：%s" % source,
                    )
                )
                continue
        if source in seen_sources:
            errors.append(
                _finding("SOURCE_DUPLICATE", source, "同一清单内文件重复：%s" % source)
            )
            continue
        seen_sources.add(source)
        disposal = raw.get("disposal")
        if disposal not in DISPOSALS:
            errors.append(
                _finding(
                    "DISPOSAL_INVALID",
                    source,
                    "处置必须是 归档/留草稿/删除：%r" % (disposal,),
                )
            )
            continue

        target = _normalize_ref(raw.get("target")) or None
        raw_become = raw.get("become")
        if raw_become is None:
            become = None
        elif isinstance(raw_become, str):
            become = raw_become.strip() or None
        else:
            become = raw_become  # 非字符串非 null，留给结构校验报 BECOME_INVALID

        source_path = ws.rel_path(source)
        if check_fs and not os.path.exists(source_path):
            errors.append(_finding("SOURCE_MISSING", source, "源不存在：%s" % source))
            continue
        is_file = os.path.isfile(source_path)
        is_dir = os.path.isdir(source_path)

        suffix = os.path.splitext(source)[1].lower()
        if is_file and suffix in MATERIAL_EXTENSIONS:
            message = "疑似原始材料：%s（请走上传口，未搬动）" % os.path.basename(source)
            if disposal == DRAFT:
                warnings.append(_finding("MATERIAL_SUSPECT", source, message))
            else:
                errors.append(
                    _finding(
                        "MATERIAL_SUSPECT",
                        source,
                        message + "；只允许留草稿",
                    )
                )

        if disposal == ARCHIVE:
            directory_files = None
            if is_dir:
                # 目录归档 = 目录内单层文件逐个并入去向目录（contracts §3.2）。
                if become is not None:
                    errors.append(
                        _finding(
                            "ITEM_SHAPE_INVALID",
                            source,
                            "目录归档不能指定成为：%s" % source,
                        )
                    )
                    continue
                directory_files = sorted(os.listdir(source_path))
                if not directory_files:
                    errors.append(
                        _finding(
                            "ITEM_SHAPE_INVALID",
                            source,
                            "目录为空，无法归档：%s" % source,
                        )
                    )
                    continue
                subdirectories = [
                    name
                    for name in directory_files
                    if os.path.isdir(os.path.join(source_path, name))
                ]
                if subdirectories:
                    errors.append(
                        _finding(
                            "ITEM_SHAPE_INVALID",
                            source,
                            "目录归档只支持单层文件：%s（子目录 %s）"
                            % (source, subdirectories[0]),
                        )
                    )
                    continue
                # 单层检查已先拒绝子目录；材料扫描仍复用同一份递归实现
                # （``#002-06``：扩展名判定只留一处）。
                material = _find_material_file(source_path)
                if material is not None:
                    errors.append(
                        _finding(
                            "MATERIAL_SUSPECT",
                            source,
                            "疑似原始材料：%s（请走上传口，未搬动）；目录不能整体归档"
                            % material,
                        )
                    )
                    continue
            else:
                if become is not None and (
                    not isinstance(become, str) or _become_invalid(become)
                ):
                    errors.append(
                        _finding(
                            "BECOME_INVALID",
                            source,
                            "「成为」只能是文件名或「并入 Axxx 修订记录」：%r"
                            % (become,),
                        )
                    )
                    continue
                if is_file and become is None:
                    errors.append(
                        _finding(
                            "ITEM_SHAPE_INVALID",
                            source,
                            "归档文件必须给出「成为」文件名",
                        )
                    )
                    continue
            if target is None:
                errors.append(_finding("TARGET_MISSING", source, "归档条目缺少去向"))
            elif _path_outside(target):
                errors.append(_finding("PATH_OUTSIDE", source, "去向越界：%s" % target))
                continue
            else:
                if target == MATERIAL_ROOT or target.startswith(MATERIAL_ROOT + "/"):
                    errors.append(
                        _finding(
                            "MATERIAL_TARGET_FORBIDDEN",
                            source,
                            "不得写入 材料/ 目录：%s" % target,
                        )
                    )
                if not os.path.isdir(ws.rel_path(target)):
                    errors.append(
                        _finding("TARGET_MISSING", source, "去向目录不存在：%s" % target)
                    )
                if not topic_ready:
                    if not topic_broken:
                        errors.append(
                            _finding(
                                "NO_TOPIC_TARGET",
                                source,
                                "无同名 A 专题，归档条目必须留在草稿",
                            )
                        )
                elif not _within(target, topic["folder"]):
                    errors.append(
                        _finding(
                            "NO_TOPIC_TARGET",
                            source,
                            "去向不属于专题文件夹：%s" % topic["folder"],
                        )
                    )
                if is_dir:
                    keys = [(target, name) for name in directory_files]
                elif become is None and not is_file:
                    # 缺源目录条目（二次 apply）：源已被展开归位，跳过落点计算。
                    keys = []
                else:
                    keys = [(target, _archive_final_name(source, become))]
                # F1：落点名字必须先在零写入阶段按校验器同一份规则预检，否则
                # plan 放行、apply 第六步的 validate 才报 NAME_ILLEGAL。并入修订
                # 记录不产生新文件（动作 1 不搬动），名字不参与此项。
                name_keys = (
                    []
                    if isinstance(become, str) and BECOME_MERGED_RE.match(become)
                    else keys
                )
                name_errors = []
                for target_dir, final_name in name_keys:
                    issues = validate_case.file_name_issues(target_dir, final_name)
                    if issues:
                        name_errors.append(
                            _finding(
                                "NAME_ILLEGAL",
                                target_dir + "/" + final_name,
                                "「%s」不符合去向目录命名规则：%s"
                                % (final_name, "；".join(issues)),
                            )
                        )
                if name_errors:
                    errors.extend(name_errors)
                    continue
                duplicate = next(
                    (
                        (key, seen_targets[key])
                        for key in keys
                        if key in seen_targets
                    ),
                    None,
                )
                if duplicate is not None:
                    errors.append(
                        _finding(
                            "TARGET_DUPLICATE",
                            source,
                            "与 %s 落到同一「去向 + 成为」" % duplicate[1],
                        )
                    )
                else:
                    for key in keys:
                        seen_targets[key] = source
        else:
            # 留草稿 / 删除：去向与成为必须为 null（data-model §2.2 #3）。
            if target is not None or become is not None:
                errors.append(
                    _finding(
                        "ITEM_SHAPE_INVALID",
                        source,
                        "处置=%s 时去向与成为必须为 null" % disposal,
                    )
                )
                continue
            target = None
            become = None
            if disposal == DELETE and is_dir:
                material = _find_material_file(source_path)
                if material is not None:
                    errors.append(
                        _finding(
                            "MATERIAL_SUSPECT",
                            source,
                            "疑似原始材料：%s（请走上传口，未搬动）；目录不能整体删除"
                            % material,
                        )
                    )

        items.append(
            {
                "source": source,
                "target": target,
                "become": become,
                "disposal": disposal,
            }
        )
    return items, summary, topic, errors, warnings


def _snapshot(root, items):
    """每个 source 的「路径 + sha256」；目录另附文件清单，按路径排序（零写入）。

    目录条目带 ``files``（目录内文件相对路径 + sha256），供 ``apply`` 在源已被
    展开归位后逐文件确认（契约 §3.4）。文件条目维持只有 ``path`` / ``sha256``。
    """
    entries = {}
    for item in items:
        path = os.path.join(root, *item["source"].split("/"))
        if not os.path.exists(path):
            continue
        entry = {"path": item["source"], "sha256": _content_hash(path)}
        if os.path.isdir(path):
            entry["files"] = [
                {"path": relative, "sha256": value}
                for relative, value in _file_digests(path)
            ]
        entries[item["source"]] = entry
    return [entries[path] for path in sorted(entries)]


def _render_checklist(session_name, date_text, topic, items, warnings):
    lines = [
        "## 归档清单 · %s（%s）" % (session_name, date_text),
    ]
    if topic and topic.get("id"):
        lines.append("> 专题：%s %s" % (topic["id"], topic.get("theme") or ""))
    lines.extend(["", "| 文件 | 去向 | 成为 | 处置 |", "|---|---|---|---|"])
    for item in items:
        lines.append(
            "| %s | %s | %s | %s |"
            % (
                item["source"],
                item["target"] or "—",
                item["become"] or "—",
                item["disposal"],
            )
        )
    counts = {disposal: 0 for disposal in DISPOSALS}
    for item in items:
        counts[item["disposal"]] += 1
    lines.extend(
        [
            "",
            "确认后我将：处理 %d 项（归档 %d / 留草稿 %d / 删除 %d）"
            % (
                len(items),
                counts[ARCHIVE],
                counts[DRAFT],
                counts[DELETE],
            ),
        ]
    )
    no_topic = [
        finding for finding in warnings if finding["code"] == "NO_TOPIC_OPTIONS"
    ]
    if no_topic:
        # 与 warnings 共用同一句（`#002-06`：同一前提只写一份措辞）。
        lines.append(no_topic[0]["message"])
    deletes = [item["source"] for item in items if item["disposal"] == DELETE]
    if deletes:
        lines.append("删除需单独确认：%s" % "、".join(deletes))
    suspects = [
        os.path.basename(finding["file"])
        for finding in warnings
        if finding["code"] == "MATERIAL_SUSPECT"
    ]
    if suspects:
        lines.append("疑似原始材料，请走上传口：%s" % "、".join(suspects))
    return "\n".join(lines).rstrip("\n") + "\n"


def _resolve_date(args, today):
    if today is not None:
        if isinstance(today, datetime.datetime):
            today = today.date()
        return today, today.isoformat(), None
    raw = getattr(args, "date", None)
    if raw is None:
        today = datetime.date.today()
        return today, today.isoformat(), None
    parsed = validate_case._parse_date(raw)
    if parsed is None:
        return None, raw, _finding(
            "DATE_INVALID", "", "--date 需为 YYYY-MM-DD：%r" % raw
        )
    return parsed, raw, None


def plan(root, session_arg, decisions_path, date_text):
    """返回 ``(退出码, payload)``；只读，不写任何文件。"""
    errors, warnings = [], []

    session_name = _normalize_ref(session_arg or "")
    session_name = (session_name or "").strip("/")
    session_rel = WORKSPACE_ROOT + "/" + session_name if session_name else ""
    session_path = os.path.join(root, *session_rel.split("/")) if session_rel else root
    if _session_invalid(session_name):
        errors.append(
            _finding(
                "SESSION_MISSING",
                session_rel or WORKSPACE_ROOT,
                "会话文件夹必须是 %s/ 下一级目录名：%r"
                % (WORKSPACE_ROOT, session_arg),
            )
        )
        return 2, _error_payload(errors, warnings)
    if not os.path.isdir(session_path):
        errors.append(
            _finding("SESSION_MISSING", session_rel, "会话目录不存在：%s" % session_rel)
        )
        return 2, _error_payload(errors, warnings)

    # I1：链接解析后越出项目根 ⇒ 零写入拒跑（与 init / validate 同一实现，`#002-06`）。
    outside_links = init_case.find_symlinks_outside(root)
    if outside_links:
        for relative in outside_links:
            errors.append(
                _finding("SYMLINK_OUTSIDE", relative, "链接指向项目根之外：%s" % relative)
            )
        return 2, _error_payload(errors, warnings)

    if decisions_path is not None:
        decisions_ref = os.path.abspath(decisions_path)
        decisions, message = _read_decisions(decisions_ref)
        if decisions is None:
            errors.append(_finding("DECISIONS_INVALID", decisions_ref, message))
            return 2, _error_payload(errors, warnings)
        draft_mode = False
    else:
        decisions_ref = session_rel
        decisions = {
            "items": _draft_items(root, session_name),
            "topic": None,
            "summary": None,
        }
        draft_mode = True

    items, summary, topic, item_errors, item_warnings = _plan_items(
        root, session_name, decisions, decisions_ref, draft_mode
    )
    errors.extend(item_errors)
    warnings.extend(item_warnings)
    ledger_rows, ledger_errors = _plan_ledger(decisions, decisions_ref, draft_mode, root)
    errors.extend(ledger_errors)
    if errors:
        return 2, _error_payload(errors, warnings)

    manifest = {
        "version": MANIFEST_VERSION,
        "date": date_text,
        "session": session_name,
        "topic": topic,
        "summary": summary,
        "items": items,
        "confirm_delete": [],
        "ledger": ledger_rows,
        "snapshot": _snapshot(root, items),
    }
    return 0, {
        "ok": True,
        "manifest": manifest,
        "checklist_markdown": _render_checklist(
            session_name, date_text, topic, items, warnings
        ),
        "warnings": _warning_texts(warnings),
        "errors": [],
    }


class StepFailure(Exception):
    """apply 某一步的受控失败：``code`` 进 ``failed.code``，消息原样上报。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _apply_failure(done, pending, step, code, message, errors=None):
    findings = errors if errors is not None else [_finding(code, "", message)]
    return {
        "ok": False,
        "done": list(done),
        "pending": list(pending),
        "failed": {"step": step, "code": code, "message": message},
        "errors": _sorted(findings),
    }


def _read_manifest(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError, UnicodeError) as exc:
        return None, "无法读取 manifest：%s: %s" % (type(exc).__name__, exc)
    if not isinstance(data, dict):
        return None, "manifest 顶层必须是对象"
    return data, None


def _confirmation_set(raw):
    """``confirm_delete`` / ``--confirm-delete`` 归一化成集合；非数组按空集处理。"""
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return set()
    values = set()
    for entry in raw:
        value = _normalize_ref(entry)
        if value:
            values.add(value)
    return values


def _snapshot_hashes(manifest):
    """manifest.snapshot → ``{path: entry}``；结构不合法时按空表（T016 会复检）。

    entry 是整条快照记录：文件只有 ``sha256``，目录另带 ``files``。动作 1 的
    幂等判据要按目录逐文件确认，故这里不再只取哈希。路径与
    ``_snapshot_problem`` 同口径归一（``\\`` → ``/``），否则 manifest 里带
    反斜杠的 snapshot 会让二次 apply 误报 ``TARGET_EXISTS``。
    """
    hashes = {}
    raw = manifest.get("snapshot")
    if not isinstance(raw, list):
        return hashes
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        path = _normalize_ref(entry.get("path"))
        if path and isinstance(entry.get("sha256"), str):
            hashes[path] = entry
    return hashes


def _snapshot_is_directory(entry):
    """快照条目是不是目录：目录条目带 ``files`` 数组（唯一判据）。

    ``_snapshot_problem`` 与 ``_relocate_item`` 共用这一处（``#002-06``），
    避免同一份快照在两处按不同前提判目录。
    """
    return isinstance(entry, dict) and isinstance(entry.get("files"), list)


def _snapshot_file_relative(item):
    """``snapshot[].files[].path`` 归一成 ``/`` 分隔的合法相对路径。

    与 source 同口径走 ``_normalize_ref``：反斜杠写法（``..\\x``、
    ``a\\..\\..\\x``）在 ``_path_outside`` 的字面判断下会被放过，归一后
    才会露出 ``..``。结构校验与 ``_directory_archived`` 共用本函数。
    """
    return _normalize_ref(item.get("path"))


def _snapshot_files_problem(files, label):
    """``snapshot[].files`` 结构校验；合法返回 None，否则返回说明字符串。"""
    if not isinstance(files, list):
        return "%s的 files 不是数组" % label
    for position, item in enumerate(files, 1):
        if not isinstance(item, dict):
            return "%s files 第 %d 项不是对象" % (label, position)
        relative = _snapshot_file_relative(item)
        value = item.get("sha256")
        if not relative or _path_outside(relative):
            return "%s files 第 %d 项缺少合法 path" % (label, position)
        if not isinstance(value, str):
            return "%s files 第 %d 项缺少 sha256" % (label, position)
    return None


def _directory_archived(root, target, files):
    """源已不存在时，确认目录内容已按快照逐文件落进 target 目录。

    空 ``files`` 一律视为「无法确认已处理」（fail-closed）：空目录本就
    不能归档，空清单只可能是坏快照。``path`` 先归一再说，防止反斜杠绕过。
    """
    if not target or not isinstance(files, list) or not files:
        return False
    target_path = os.path.join(root, *target.split("/"))
    if not os.path.isdir(target_path):
        return False
    for item in files:
        if not isinstance(item, dict):
            return False
        relative = _snapshot_file_relative(item)
        value = item.get("sha256")
        if not relative or _path_outside(relative) or not isinstance(value, str):
            return False
        final_path = os.path.join(target_path, *relative.split("/"))
        if not os.path.isfile(final_path):
            return False
        if _content_hash(final_path) != value:
            return False
    return True


def _snapshot_problem(root, manifest):
    """按 ``manifest.snapshot`` 与磁盘重算比对（T016 裁定 1/2）。

    一致返回 ``None``；否则返回失败说明（调用方转 ``WORKSPACE_CHANGED``）。
    只核对 snapshot 列出的 source，不扫整棵 ``00-工作区`` 子树。

    缺源豁免（二次 apply 幂等所需）：``删除`` 视为已删除；``归档`` 要求目标
    存在且哈希相同——目录条目（带 ``files``）改为逐文件核对 target 下的
    ``files[].path``。其余缺源（含 ``留草稿`` 与「并入 Axxx 修订记录」）一律
    视为工作区已变化。
    """
    raw = manifest.get("snapshot")
    if not isinstance(raw, list):
        return "manifest 缺少 snapshot 数组，无法核对工作区"
    recorded = {}
    for index, entry in enumerate(raw):
        if not isinstance(entry, dict):
            return "snapshot 第 %d 项不是对象" % (index + 1)
        label = "snapshot 第 %d 项" % (index + 1)
        path = _normalize_ref(entry.get("path"))
        value = entry.get("sha256")
        if not path or not isinstance(value, str):
            return label + "缺少 path 或 sha256"
        if "files" in entry:
            problem = _snapshot_files_problem(entry["files"], label)
            if problem is not None:
                return problem
        recorded[path] = entry
    for entry in manifest.get("items") or []:
        if not isinstance(entry, dict):
            continue
        source = entry.get("source")
        recorded_entry = recorded.get(source)
        if recorded_entry is None:
            return "snapshot 缺少 source：%s" % (source,)
        expected = recorded_entry.get("sha256")
        path = os.path.join(root, *source.split("/"))
        if os.path.exists(path):
            if _content_hash(path) != expected:
                return "工作区内容已变化：%s" % source
            continue
        disposal = entry.get("disposal")
        if disposal == DELETE:
            continue
        if disposal == ARCHIVE:
            become = entry.get("become")
            if not (isinstance(become, str) and BECOME_MERGED_RE.match(become)):
                target = entry.get("target")
                if _snapshot_is_directory(recorded_entry):
                    if _directory_archived(
                        root, target, recorded_entry["files"]
                    ):
                        continue
                elif target:
                    final_name = _archive_final_name(source, become)
                    final_path = os.path.join(
                        root, *target.split("/"), final_name
                    )
                    if (
                        os.path.exists(final_path)
                        and _content_hash(final_path) == expected
                    ):
                        continue
        return "源已不存在且无法确认已处理：%s" % source
    return None


def _first_segment(value):
    return value.split("/", 1)[0] if value else ""


def _archive_final_name(source, become):
    """归档落点文件名：给了「成为」用它，否则沿用 source 的 basename。

    plan 的重复去向判定、动作 1 的搬动、快照的缺源豁免共用这一条前提
    （``#002-06``：同一前提只写一处）。
    """
    return become if become is not None else os.path.basename(source)


def _material_target_forbidden(target, final_relative):
    return (
        _first_segment(target) == MATERIAL_ROOT
        or _first_segment(final_relative) == MATERIAL_ROOT
    )


def _guard_write_path(root, path, label):
    """逐写守卫：``path`` 解析链接后必须仍在项目根内，且首段不是 ``材料/``。

    字符串判据（``_path_outside`` / ``_material_target_forbidden``）看不到目录链接；
    这里在写盘前以 realpath 兜底（``PATH_OUTSIDE`` / ``MATERIAL_TARGET_FORBIDDEN``）。
    """
    relative = fsops.realpath_relative(root, path)
    if relative is None:
        raise StepFailure(
            "PATH_OUTSIDE",
            "写入路径越界（链接解析后不在项目根内）：%s" % label,
        )
    if _first_segment(relative) == MATERIAL_ROOT:
        raise StepFailure(
            "MATERIAL_TARGET_FORBIDDEN",
            "不得写入 %s/ 目录：%s" % (MATERIAL_ROOT, label),
        )


def _source_within_root(root, source_path):
    """动作 1 兜底：用 ``realpath`` 判定 source 实际位置在项目根内且不等于根。

    字符串判断（``_path_outside``）只看字面，链接 / 特殊路径可能绕过；
    这里以解析后的真实路径为准，宁严勿宽。
    """
    root_real = os.path.realpath(root)
    source_real = os.path.realpath(source_path)
    if source_real == root_real:
        return False
    try:
        return os.path.commonpath([root_real, source_real]) == root_real
    except ValueError:  # 不同盘符
        return False


def _relocate_directory(root, source, source_path, target, target_path):
    """目录归位：单层文件逐个 ``os.replace`` 并入 target，成功后删空源目录。

    目标同名整体预检在前（一件都不搬），再查 plan 之后新增的子目录；
    任一步 OSError ⇒ ``MOVE_FAILED``，不做回滚。
    """
    _guard_write_path(root, target_path, target)
    if not os.path.isdir(target_path):
        raise StepFailure("TARGET_MISSING", "去向目录不存在：%s" % target)
    names = sorted(os.listdir(source_path))
    for name in names:
        if os.path.exists(os.path.join(target_path, name)):
            raise StepFailure(
                "TARGET_EXISTS", "目标已存在，未覆盖：%s/%s" % (target, name)
            )
    for name in names:
        if os.path.isdir(os.path.join(source_path, name)):
            raise StepFailure(
                "ITEM_SHAPE_INVALID",
                "目录归档只支持单层文件：%s（子目录 %s）" % (source, name),
            )
    for name in names:
        destination = os.path.join(target_path, name)
        # 逐文件再核一次：target 目录本身合规，文件落点（可能是链接）仍须在根内。
        _guard_write_path(root, destination, "%s/%s" % (target, name))
        try:
            os.replace(os.path.join(source_path, name), destination)
        except OSError as exc:
            raise StepFailure(
                "MOVE_FAILED", "归位失败：%s（%s）" % (source, exc)
            )
    try:
        os.rmdir(source_path)
    except OSError as exc:
        raise StepFailure("MOVE_FAILED", "归位失败：%s（%s）" % (source, exc))
    return True


def _relocate_item(root, entry, hashes):
    """动作 1 单条：返回 True 表示「已处理/已完成」，留草稿返回 False。"""
    disposal = entry["disposal"]
    if disposal == DRAFT:
        return False
    source = entry["source"]
    source_path = os.path.join(root, *source.split("/"))
    if not _source_within_root(root, source_path):
        raise StepFailure(
            "SOURCE_INVALID", "source 越出项目根或等于项目根：%s" % source
        )

    if disposal == DELETE:
        if not os.path.exists(source_path):
            return True  # 幂等判据：源已不存在 ⇒ 视为已完成
        try:
            if os.path.isdir(source_path):
                shutil.rmtree(source_path)
            else:
                os.remove(source_path)
        except OSError as exc:
            raise StepFailure("DELETE_FAILED", "删除失败：%s（%s）" % (source, exc))
        return True

    target = entry.get("target")
    become = entry.get("become")
    if isinstance(become, str) and BECOME_MERGED_RE.match(become):
        # 「并入 Axxx 修订记录」由动作 4 消费；FR-030 禁止产生新文件，动作 1 不搬动。
        return False
    if not target:
        raise StepFailure("TARGET_MISSING", "归档条目缺少去向：%s" % source)
    target_path = os.path.join(root, *target.split("/"))
    final_name = _archive_final_name(source, become)
    final_path = os.path.join(target_path, final_name)
    final_relative = os.path.relpath(final_path, root).replace(os.sep, "/")
    if _material_target_forbidden(target, final_relative):
        raise StepFailure(
            "MATERIAL_TARGET_FORBIDDEN",
            "不得写入 %s/ 目录：%s" % (MATERIAL_ROOT, final_relative),
        )
    # I1：搬动任何文件之前，按 realpath 再核去向目录与最终落点（链接可能绕过字符串判据）。
    _guard_write_path(root, target_path, target)
    _guard_write_path(root, final_path, final_relative)

    source_exists = os.path.exists(source_path)
    if not source_exists:
        recorded = hashes.get(source)
        # 目录归档条目：``become is None`` 是「声明为目录」的形状兜底；是否真
        # 按目录核对幂等只认快照条目有没有 ``files`` 数组（``_snapshot_is_directory``）。
        declared_directory = become is None or _snapshot_is_directory(recorded)
        if declared_directory and not os.path.isdir(target_path):
            raise StepFailure(
                "SOURCE_MISSING", "源与目标都不存在：%s" % source
            )
        if _snapshot_is_directory(recorded):
            if _directory_archived(root, target, recorded["files"]):
                return True  # 幂等判据：源不存在 + 每个文件在 target 同哈希
            raise StepFailure("TARGET_EXISTS", "目标已存在，未覆盖：%s" % target)
        if become is None:
            # 声明为目录但快照没有 files 证据 ⇒ 不能视为已完成。
            raise StepFailure("TARGET_EXISTS", "目标已存在，未覆盖：%s" % target)
        if not os.path.exists(final_path):
            raise StepFailure(
                "SOURCE_MISSING", "源与目标都不存在：%s" % source
            )
        expected = recorded.get("sha256") if isinstance(recorded, dict) else None
        if expected is not None and _content_hash(final_path) == expected:
            return True  # 幂等判据：源不存在 + 目标同哈希 ⇒ 视为已完成
        raise StepFailure("TARGET_EXISTS", "目标已存在，未覆盖：%s" % final_relative)

    if os.path.isdir(source_path):
        return _relocate_directory(root, source, source_path, target, target_path)

    if os.path.exists(final_path):
        raise StepFailure("TARGET_EXISTS", "目标已存在，未覆盖：%s" % final_relative)
    try:
        os.replace(source_path, final_path)
    except OSError as exc:
        raise StepFailure("MOVE_FAILED", "归位失败：%s（%s）" % (source, exc))
    return True


def _step_relocate(state):
    hashes = _snapshot_hashes(state["manifest"])
    count = 0
    for entry in state["manifest"].get("items") or []:
        if _relocate_item(state["root"], entry, hashes):
            count += 1
    return "归位（%d 项）" % count


def _read_ledger_text(path):
    with open(path, "r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _ledger_rows_or_fail(text, header, rel):
    try:
        return tables.require_table(text, header).rows
    except tables.TableError as exc:
        raise StepFailure("LEDGER_ROW_INVALID", "台账表头不合法：%s（%s）" % (rel, exc))


def _ledger_fields_match(row, fields, header, id_column):
    """除编号列外所有单元格与请求一致 ⇒ 同一行（裁定 3 的幂等判据）。"""
    for column in header:
        if column == id_column:
            continue
        if row.get(column, "") != fields.get(column, ""):
            return False
    return True


def _same_person(row, fields):
    """同名判定：双方都填了「单位/组织」且不同 ⇒ 视为同名不同人（规则：备注/单位区分）。"""
    provided = (fields.get("单位/组织") or "").strip()
    existing = (row.get("单位/组织") or "").strip()
    if provided and existing and provided != existing:
        return False
    return True


def _duplicate_people_errors(rows, root, decisions_ref):
    """P 决策与台账/同批重名但不是整行同一行 ⇒ 拒绝（F2 / ``#002-06``）。

    工具的去重判据是「整行相等」；规则承诺的「只补缺字段」不能靠再提交一行实现，
    补字段应直接改台账那一行。否则会静默新建重复人员行。
    """
    people = [
        record
        for record in rows
        if record["ledger"] == "P" and (record["fields"].get("姓名") or "").strip()
    ]
    if not people or root is None:
        return []
    spec = _LEDGER_BY_KEY.get("P")
    if spec is None:
        return []
    rel, header, id_column = spec
    try:
        text = _read_ledger_text(os.path.join(root, *rel.split("/")))
        existing_rows = tables.require_table(text, header).rows
    except (OSError, tables.TableError):
        return []
    errors = []
    seen = {}
    for record in people:
        fields = record["fields"]
        name = fields["姓名"].strip()
        for row in existing_rows:
            if (row.get("姓名") or "").strip() != name:
                continue
            if _ledger_fields_match(row, fields, header, id_column):
                break
            if not _same_person(row, fields):
                continue
            errors.append(
                _finding(
                    "LEDGER_ROW_DUPLICATE",
                    decisions_ref,
                    "人员 %s 已在台账 %s；不要重复建行，要补字段请直接改那一行"
                    % (name, (row.get(id_column) or "").strip() or "（无编号）"),
                )
            )
            break
        key = (name, (fields.get("单位/组织") or "").strip())
        if key in seen:
            errors.append(
                _finding(
                    "LEDGER_ROW_DUPLICATE",
                    decisions_ref,
                    "同一批决策里重复提交人员 %s；合并成一行再提交" % name,
                )
            )
        else:
            seen[key] = fields
    return errors


def _allocate_ledger_id(prefix, path, reserved):
    """``ids.allocate_id`` 的两次读均重新读文件；reserved 让同批多行连续取号。"""

    def read_text():
        text = _read_ledger_text(path)
        if reserved:
            return text + "\n" + "\n".join(reserved) + "\n"
        return text

    try:
        return ids.allocate_id(prefix, read_text)
    except (OSError, UnicodeError, ValueError) as exc:
        raise StepFailure(
            "LEDGER_ROW_INVALID", "台账取号失败：%s（%s）" % (path, exc)
        )


def _step_number(state):
    entries = state["manifest"].get("ledger") or []
    records = []
    reserved = {}
    for entry in entries:
        key = entry["ledger"]
        rel, header, id_column = _LEDGER_BY_KEY[key]
        path = os.path.join(state["root"], *rel.split("/"))
        try:
            text = _read_ledger_text(path)
        except OSError as exc:
            raise StepFailure(
                "LEDGER_ROW_INVALID", "无法读取台账：%s（%s）" % (rel, exc)
            )
        rows = _ledger_rows_or_fail(text, header, rel)
        fields = entry.get("fields") or {}
        existing = next(
            (
                row
                for row in rows
                if _ledger_fields_match(row, fields, header, id_column)
            ),
            None,
        )
        if existing is not None:
            id_value = existing.get(id_column, "")
            is_new = False
        else:
            reserved.setdefault(rel, [])
            id_value = _allocate_ledger_id(key, path, reserved[rel])
            reserved[rel].append(id_value)
            is_new = True
        records.append(
            {
                "rel": rel,
                "header": header,
                "id_column": id_column,
                "fields": fields,
                "id": id_value,
                "new": is_new,
            }
        )
    state["numbered"] = records
    if not records:
        return "编号（无）"
    new_ids = [record["id"] for record in records if record["new"]]
    if not new_ids:
        return "编号（均已存在）"
    return "编号（%s）" % "、".join(new_ids)


def _step_ledger_draft(state):
    grouped = {}
    for record in state.get("numbered") or []:
        if record["new"]:
            grouped.setdefault(record["rel"], []).append(record)
    appended = 0
    for rel, records in grouped.items():
        path = os.path.join(state["root"], *rel.split("/"))
        try:
            text = _read_ledger_text(path)
        except OSError as exc:
            raise StepFailure(
                "LEDGER_ROW_INVALID", "无法读取台账：%s（%s）" % (rel, exc)
            )
        for record in records:
            cells = [
                record["id"]
                if column == record["id_column"]
                else record["fields"].get(column, "")
                for column in record["header"]
            ]
            try:
                text = tables.append_row(text, record["header"], cells)
            except tables.TableError as exc:
                raise StepFailure(
                    "LEDGER_ROW_INVALID", "台账追加失败：%s（%s）" % (rel, exc)
                )
        try:
            fsops.atomic_write(path, text)
        except OSError as exc:
            raise StepFailure(
                "LEDGER_ROW_INVALID", "台账写入失败：%s（%s）" % (rel, exc)
            )
        appended += len(records)
    return "台账草稿（%d 行）" % appended


def _single_line(value):
    """把摘要 / 标题 / 正文压成单行，避免伪造机器行、标题或表格列。

    规则：``<br>``（含 ``<br/>`` / ``<BR>``）→ 空格；全部 Unicode 行边界
    （``str.splitlines()`` 认的 ``\\n \\r \\v \\f \\x1c-\\x1e \\x85 \\u2028 \\u2029``）
    与制表 → 空格；``|`` → ``／``；最后压连续空格并去首尾空白。非字符串返回空串。
    """
    if not isinstance(value, str):
        return ""
    text = re.sub(r"<br\s*/?>", " ", value, flags=re.IGNORECASE)
    text = " ".join(text.splitlines()).replace("\t", " ").replace("|", "／")
    return re.sub(r" {2,}", " ", text).strip()


def _summary_revision(summary):
    """修订摘要：``did`` → ``got`` → ``SUMMARY_MISSING``，经 ``_single_line`` 净化。"""
    for key in ("did", "got"):
        text = _single_line(summary.get(key) if isinstance(summary, dict) else None)
        if text:
            return text
    return "SUMMARY_MISSING"


def _revision_content(content, entry):
    """把``entry``追加进块内「修订记录」单元格；已含同一 entry ⇒ ``(content, False)``。"""
    try:
        table = tables.require_table(content, TRACE_HEADER)
    except tables.TableError as exc:
        raise StepFailure("A_FILE_INVALID", "溯源块表格不合法：%s" % exc)
    rows = [row for row in table.rows if row.get("溯源项") == TRACE_REVISION_LABEL]
    if not rows:
        raise StepFailure("A_FILE_INVALID", "溯源块缺少「%s」行" % TRACE_REVISION_LABEL)
    existing = rows[0].get("内容", "")
    # 只由脚本写入的 ``<br>`` 是条目分隔符；逐条精确相等，避免前缀被误判已完成。
    if entry in (existing.split("<br>") if existing else []):
        return content, False
    updated = entry if not existing else existing + "<br>" + entry
    lines = content.splitlines()
    for index, line in enumerate(lines):
        cells = tables.split_cells(line)
        if cells and len(cells) == len(TRACE_HEADER) and cells[0] == TRACE_REVISION_LABEL:
            lines[index] = "| %s | %s |" % (cells[0], updated)
            break
    else:
        raise StepFailure("A_FILE_INVALID", "溯源块缺少「%s」行" % TRACE_REVISION_LABEL)
    return "\n".join(lines), True


def _step_revision(state):
    """动作 4：只往 A 文件「研判溯源」块追加一条修订记录，其余一字不动。"""
    manifest = state["manifest"]
    topic = manifest.get("topic")
    if not topic:
        return "A 速览与修订（跳过：无专题）"
    folder = topic.get("folder")
    if not folder:
        raise StepFailure("A_FILE_INVALID", "topic 缺少 folder")
    rel = _topic_note_rel(folder)
    path = os.path.join(state["root"], *rel.split("/"))
    # I1：A 文件写成链接指向根外时，读写都会落到根外；写盘前先按 realpath 拦住。
    _guard_write_path(state["root"], path, rel)
    if not os.path.isfile(path):
        raise StepFailure("A_FILE_MISSING", "A 文件不存在：%s" % rel)
    try:
        with open(path, "r", encoding="utf-8", newline="") as handle:
            text = handle.read()
    except (OSError, UnicodeError) as exc:
        raise StepFailure("A_FILE_INVALID", "无法读取 A 文件：%s（%s）" % (rel, exc))
    try:
        content = blocks.get_block(text, TRACE_BLOCK)
    except blocks.BlockError as exc:
        raise StepFailure(
            "A_FILE_INVALID", "A 文件缺少「%s」块：%s（%s）" % (TRACE_BLOCK, rel, exc)
        )

    date_text = manifest.get("date")
    if not isinstance(date_text, str) or not date_text:
        raise StepFailure("A_FILE_INVALID", "manifest 缺少 date")
    entry = "%s %s" % (date_text, _summary_revision(manifest.get("summary")))
    new_content, changed = _revision_content(content, entry)
    if not changed:
        return "A 速览与修订（已完成）"
    try:
        new_text = blocks.replace_block(text, TRACE_BLOCK, new_content)
    except blocks.BlockError as exc:
        raise StepFailure(
            "A_FILE_INVALID", "「%s」块无法替换：%s（%s）" % (TRACE_BLOCK, rel, exc)
        )
    try:
        fsops.atomic_write(path, new_text)
    except OSError as exc:
        raise StepFailure("A_FILE_INVALID", "A 文件写入失败：%s（%s）" % (rel, exc))
    return "A 速览与修订（修订记录 +1）"


def _closeout_title(manifest):
    topic = manifest.get("topic")
    theme = _single_line(topic.get("theme")) if isinstance(topic, dict) else ""
    return theme or _single_line(manifest.get("session"))


def _summary_value(summary, key):
    return _single_line(summary.get(key))


def _summary_bullets(value):
    if isinstance(value, list):
        entries = [_single_line(item) for item in value]
        entries = [item for item in entries if item]
    else:
        entries = []
    return ["- " + item for item in entries] if entries else ["- 无"]


def _render_closeout(manifest):
    """data-model §3.2：收口单块，两行机器字段 + 五问；无 summary ⇒ ``SUMMARY_MISSING``。"""
    summary = manifest.get("summary")
    if not isinstance(summary, dict):
        raise StepFailure("SUMMARY_MISSING", "manifest 缺少 summary（五问）")
    counts = {disposal: 0 for disposal in DISPOSALS}
    drafts = []
    for entry in manifest.get("items") or []:
        disposal = entry.get("disposal")
        if disposal in counts:
            counts[disposal] += 1
        if disposal == DRAFT:
            drafts.append(os.path.basename(entry.get("source") or ""))
    lines = [
        "## 收口 · %s %s"
        % (_single_line(manifest.get("date")), _closeout_title(manifest)),
        "",
        "- 会话文件夹：%s" % _single_line(manifest.get("session")),
        "- 留草稿：%d 条（%s）" % (len(drafts), "、".join(drafts)),
        "- 处理：归档 %d / 留草稿 %d / 删除 %d"
        % (counts[ARCHIVE], counts[DRAFT], counts[DELETE]),
        "",
        "### 做了什么",
        _summary_value(summary, "did"),
        "",
        "### 得到什么",
        _summary_value(summary, "got"),
        "",
        "### 还缺什么",
    ]
    lines.extend(_summary_bullets(summary.get("missing")))
    lines.extend(["", "### 要你拍板"])
    lines.extend(_summary_bullets(summary.get("decisions")))
    lines.extend(["", "### 明天从哪接", _summary_value(summary, "next")])
    return "\n".join(lines)


def _closeout_block_has_session(text, session):
    """``## 收口`` 块内是否已有本会话；与 digest 判定已收口同一实现（#002-06）。"""
    return blocks.closeout_session_name(session) in blocks.closeout_sessions(text)


def _append_markdown(existing, block):
    """把 ``block`` 追加到既有文本末尾；既有文本逐字保留。"""
    if not existing:
        return block + "\n"
    if existing.endswith("\n\n"):
        return existing + block + "\n"
    if existing.endswith("\n"):
        return existing + "\n" + block + "\n"
    return existing + "\n\n" + block + "\n"


def _step_closeout(state):
    """动作 5：追加 ``## 收口`` 块到当日每日动态（缺失则按模板建）。"""
    manifest = state["manifest"]
    date_text = manifest.get("date")
    session = manifest.get("session")
    # C1：与结构复检同一判据（`_recheck_manifest` 已拦，这里防直接调动作 5）。
    if not _manifest_date_ok(date_text):
        raise StepFailure(
            "MANIFEST_INVALID", "manifest date 必须是 YYYY-MM-DD：%r" % (date_text,)
        )
    if not isinstance(session, str) or not session:
        raise StepFailure("MANIFEST_INVALID", "manifest 缺少 session")
    block = _render_closeout(manifest)

    rel = "%s/%s-每日动态.md" % (DAILY_DIR, date_text)
    path = os.path.join(state["root"], *rel.split("/"))
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8", newline="") as handle:
                existing = handle.read()
        except (OSError, UnicodeError) as exc:
            raise StepFailure(
                "DAILY_FILE_INVALID", "无法读取每日动态：%s（%s）" % (rel, exc)
            )
        if _closeout_block_has_session(existing, session):
            return "当日动态（已完成）"
    else:
        template_path = os.path.join(SKILL_ROOT, DAILY_TEMPLATE_REL)
        try:
            with open(template_path, "r", encoding="utf-8", newline="") as handle:
                # 模板在 Windows 工作区可能是 CRLF；生成文件统一 LF，避免混合换行。
                existing = (
                    handle.read()
                    .replace("\r\n", "\n")
                    .replace("\r", "\n")
                    .replace("{{日期}}", date_text)
                )
        except (OSError, UnicodeError) as exc:
            raise StepFailure(
                "DAILY_TEMPLATE_MISSING",
                "无法读取每日动态模板：%s（%s）" % (DAILY_TEMPLATE_REL, exc),
            )
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fsops.atomic_write(path, _append_markdown(existing, block))
    except OSError as exc:
        raise StepFailure("DAILY_FILE_INVALID", "每日动态写入失败：%s（%s）" % (rel, exc))
    return "当日动态（已追加）"


def _payload_error_text(payload):
    """从子脚本 payload 里取第一条错误，拼成``CODE：message``（无错误返回兜底）。"""
    errors = payload.get("errors") if isinstance(payload, dict) else None
    if isinstance(errors, list):
        for entry in errors:
            if isinstance(entry, dict):
                code = entry.get("code") or ""
                message = entry.get("message") or ""
                if code:
                    return "%s：%s" % (code, message)
                if message:
                    return message
    return "退出码非 0"


def _step_index_and_validate(state):
    """动作 6：重生成索引与协同台账，再跑校验；warning 不阻断（契约 §3.2）。

    日期取 manifest 的基准日（plan 时的日期），不读时钟、不读 ``args.date``。
    """
    manifest = state["manifest"]
    date_text = manifest.get("date")
    if not isinstance(date_text, str) or not date_text:
        raise StepFailure("MANIFEST_INVALID", "manifest 缺少 date")
    args = argparse.Namespace(root=state["root"], date=date_text, strict=False)
    try:
        status, payload = digest.run(args)
    except OSError as exc:
        raise StepFailure(
            "INDEX_FAILED", "索引重生成失败：%s（%s）" % (type(exc).__name__, exc)
        )
    if status != 0:
        raise StepFailure(
            "INDEX_FAILED", "索引重生成失败（%s）" % _payload_error_text(payload)
        )
    try:
        status, payload = validate_case.run(args)
    except OSError as exc:
        raise StepFailure(
            "VALIDATE_FAILED", "校验失败：%s（%s）" % (type(exc).__name__, exc)
        )
    if status not in (0, 1):
        raise StepFailure(
            "VALIDATE_FAILED", "校验失败（%s）" % _payload_error_text(payload)
        )
    return "索引刷新与校验（通过）"


# 契约 §3.2：顺序固定，不可交换。
STEPS = (
    ("归位", _step_relocate),
    ("编号", _step_number),
    ("台账草稿", _step_ledger_draft),
    ("A 速览与修订", _step_revision),
    ("当日动态", _step_closeout),
    ("索引刷新与校验", _step_index_and_validate),
)
STEP_NAMES = tuple(name for name, _step in STEPS)


def _recheck_manifest(root, manifest, manifest_ref):
    """apply 前置结构复检（同 plan 规则），返回 ``(items, topic, ledger, errors)``。"""
    errors = []
    # I1：任何指向根外的链接都拒跑（与 plan / init / validate 同一实现，`#002-06`）。
    # 先于读台账：避免顺着链接读到根外。
    outside_links = init_case.find_symlinks_outside(root)
    if outside_links:
        return [], None, [], [
            _finding("SYMLINK_OUTSIDE", relative, "链接指向项目根之外：%s" % relative)
            for relative in outside_links
        ]
    session_raw = manifest.get("session")
    session = _normalize_ref(session_raw) if isinstance(session_raw, str) else None
    session = (session or "").strip("/")
    if _session_invalid(session):
        errors.append(
            _finding(
                "MANIFEST_INVALID",
                manifest_ref,
                "session 必须是 %s/ 下一级目录名：%r"
                % (WORKSPACE_ROOT, session_raw),
            )
        )
    else:
        session_path = os.path.join(root, WORKSPACE_ROOT, *session.split("/"))
        if not os.path.isdir(session_path):
            errors.append(
                _finding(
                    "SESSION_MISSING",
                    WORKSPACE_ROOT + "/" + session,
                    "会话目录不存在：%s" % session,
                )
            )
    # C1：date 进路径与收口单标题，必须同 plan 的 `--date` 一样规范。
    if not _manifest_date_ok(manifest.get("date")):
        errors.append(
            _finding(
                "MANIFEST_INVALID",
                manifest_ref,
                "manifest date 必须是 YYYY-MM-DD：%r" % (manifest.get("date"),),
            )
        )
    items, _summary, topic, item_errors, _warnings = _plan_items(
        root, session, manifest, manifest_ref, False, check_fs=False
    )
    errors.extend(item_errors)
    ledger_rows, ledger_errors = _plan_ledger(
        {"ledger": manifest.get("ledger")}, manifest_ref, False, root
    )
    errors.extend(ledger_errors)
    confirm_delete = manifest.get("confirm_delete")
    if confirm_delete is not None and not isinstance(confirm_delete, list):
        errors.append(
            _finding("MANIFEST_INVALID", manifest_ref, "confirm_delete 必须是数组")
        )
    return items, topic, ledger_rows, errors


def apply(root, manifest, args, steps=None):
    """执行 manifest：前置检查 → 六动作（顺序固定、失败即停）。

    返回 ``(退出码, payload)``。前置检查失败退出码 1、结构复检失败 2，均零写入；
    动作失败退出码 2，``done`` 保留已完成动作、``pending`` 含失败步及其后各步。
    """
    if steps is None:
        steps = STEPS
    step_list = list(steps)
    manifest_ref = getattr(args, "manifest", "") or ""

    if not isinstance(manifest, dict):
        return 2, _apply_failure(
            [], STEP_NAMES, "清单复检", "MANIFEST_INVALID", "manifest 顶层必须是对象"
        )
    if not getattr(args, "confirm", False):
        return 1, _apply_failure(
            [], STEP_NAMES, "前置检查", "NOT_CONFIRMED", "缺少 --confirm"
        )
    if manifest.get("version") != MANIFEST_VERSION:
        return 1, _apply_failure(
            [],
            STEP_NAMES,
            "前置检查",
            "MANIFEST_VERSION",
            "manifest version 必须为 %d：%r"
            % (MANIFEST_VERSION, manifest.get("version")),
        )

    confirmed = _confirmation_set(manifest.get("confirm_delete")) | _confirmation_set(
        getattr(args, "confirm_delete", None)
    )
    for entry in manifest.get("items") or []:
        if not isinstance(entry, dict) or entry.get("disposal") != DELETE:
            continue
        source = _normalize_ref(entry.get("source"))
        if source and source not in confirmed:
            return 1, _apply_failure(
                [],
                STEP_NAMES,
                "前置检查",
                "DELETE_NOT_CONFIRMED",
                "删除未单独确认：%s" % source,
            )

    items, topic, ledger_rows, errors = _recheck_manifest(root, manifest, manifest_ref)
    if errors:
        first = _sorted(errors)[0]
        return 2, _apply_failure(
            [], STEP_NAMES, "清单复检", first["code"], first["message"], errors
        )

    clean = dict(manifest)
    clean["items"] = items
    clean["topic"] = topic
    clean["ledger"] = ledger_rows
    # 裁定 3：结构复检（退出 2）在前，快照检查（退出 1）在后——结构坏的
    # manifest 先拒，避免用坏路径算哈希。
    problem = _snapshot_problem(root, clean)
    if problem is not None:
        return 1, _apply_failure(
            [], STEP_NAMES, "前置检查", "WORKSPACE_CHANGED", problem
        )
    state = {"root": root, "manifest": clean, "args": args, "numbered": []}

    step_pairs = []
    for step_entry in step_list:
        if isinstance(step_entry, tuple) and len(step_entry) == 2:
            step_pairs.append((step_entry[0], step_entry[1]))
        else:
            step_pairs.append(
                (getattr(step_entry, "__name__", str(step_entry)), step_entry)
            )

    done = []
    for index, (name, function) in enumerate(step_pairs):
        try:
            result = function(state)
        except StepFailure as exc:
            pending = [pending_name for pending_name, _ in step_pairs[index:]]
            return 2, _apply_failure(done, pending, name, exc.code, exc.message)
        except Exception as exc:  # noqa: BLE001 - 内部异常同样保留 done / pending
            pending = [pending_name for pending_name, _ in step_pairs[index:]]
            return 2, _apply_failure(
                done,
                pending,
                name,
                "INTERNAL_ERROR",
                "%s: %s" % (type(exc).__name__, exc),
            )
        done.append(result if isinstance(result, str) and result else name)

    pending = STEP_NAMES[len(step_list):]
    return 0, {
        "ok": True,
        "done": done,
        "pending": list(pending),
        "failed": None,
        "errors": [],
    }


def run(args, today=None):
    """返回 ``(退出码, payload)``；``plan`` 零写入。"""
    command = getattr(args, "command", "plan")
    _base_date, date_text, date_error = _resolve_date(args, today)
    if date_error is not None:
        if command == "apply":
            return 2, _apply_failure(
                [], STEP_NAMES, "前置检查", date_error["code"], date_error["message"]
            )
        return 2, _error_payload([date_error], [])

    root = os.path.abspath(getattr(args, "root", None) or os.getcwd())
    if not os.path.isdir(root):
        finding = _finding("SESSION_MISSING", "", "项目根不存在或不是目录：%s" % root)
        if command == "apply":
            return 2, _apply_failure(
                [], STEP_NAMES, "前置检查", "SESSION_MISSING", finding["message"]
            )
        return 2, _error_payload([finding], [])

    if command == "plan":
        return plan(
            root,
            getattr(args, "session", None),
            getattr(args, "decisions", None),
            date_text,
        )
    if command == "apply":
        manifest_arg = getattr(args, "manifest", None)
        if not manifest_arg:
            return 2, _apply_failure(
                [], STEP_NAMES, "前置检查", "MANIFEST_INVALID", "缺少 --manifest"
            )
        manifest, message = _read_manifest(manifest_arg)
        if manifest is None:
            return 2, _apply_failure(
                [], STEP_NAMES, "前置检查", "MANIFEST_INVALID", message
            )
        return apply(root, manifest, args)

    return 2, _error_payload(
        [_finding("COMMAND_UNSUPPORTED", "", "未知子命令：%r" % (command,))], []
    )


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


def emit(payload, as_json):
    if as_json:
        _write_stream(
            sys.stdout, json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        )
        return
    if payload.get("ok"):
        if payload.get("checklist_markdown") is not None:
            _write_stream(sys.stdout, payload["checklist_markdown"])
        else:
            for line in payload.get("done", []):
                _write_stream(sys.stdout, "- %s\n" % line)
            for name in payload.get("pending", []):
                _write_stream(sys.stdout, "- 待执行：%s\n" % name)
        return
    if payload.get("failed") is not None:
        failed = payload["failed"]
        _write_stream(
            sys.stderr,
            "收口执行失败：%s [%s] %s\n"
            % (failed.get("step", ""), failed.get("code", ""), failed.get("message", "")),
        )
    else:
        _write_stream(sys.stderr, "归档清单生成失败（退出码 2）\n")
    for item in payload.get("errors", []):
        _write_stream(
            sys.stderr,
            "- [%s] %s %s\n" % (item["code"], item["file"], item["message"]),
        )


def build_parser():
    parser = argparse.ArgumentParser(
        prog="closeout.py", description="收口机械层：生成归档清单 / 执行收口"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    plan_parser = subparsers.add_parser("plan", help="生成归档清单与 manifest（零写入）")
    plan_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    plan_parser.add_argument("--session", required=True, help="00-工作区/ 下一级目录名")
    plan_parser.add_argument("--decisions", default=None, help="AI 产出的决策 JSON")
    plan_parser.add_argument("--date", default=None, help="基准日 YYYY-MM-DD，默认今天")
    plan_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    apply_parser = subparsers.add_parser("apply", help="按 manifest 执行收口（六动作）")
    apply_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    apply_parser.add_argument("--manifest", required=True, help="plan 产出的 manifest JSON")
    apply_parser.add_argument(
        "--confirm", action="store_true", help="确认执行（缺失即 NOT_CONFIRMED）"
    )
    apply_parser.add_argument(
        "--confirm-delete",
        action="append",
        default=[],
        dest="confirm_delete",
        metavar="PATH",
        help="单独确认的删除项，可重复",
    )
    apply_parser.add_argument("--date", default=None, help="基准日 YYYY-MM-DD，默认今天")
    apply_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
    return parser


def main(argv=None):
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 2

    try:
        code, payload = run(args)
    except Exception as exc:  # noqa: BLE001 - 内部异常统一转退出码 2
        message = "%s: %s" % (type(exc).__name__, exc)
        if getattr(args, "command", "plan") == "apply":
            # M4：apply 兜底也走收口失败格式，不冒出「归档清单生成失败」。
            payload = _apply_failure([], STEP_NAMES, "内部错误", "INTERNAL_ERROR", message)
        else:
            payload = _error_payload(
                [_finding("INTERNAL_ERROR", "", message)],
                [],
            )
        code = 2
    emit(payload, getattr(args, "json", False))
    return code


if __name__ == "__main__":
    sys.exit(main())
