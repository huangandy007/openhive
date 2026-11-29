"""收口机械层（018-case-staff-three-zones / T013）。

本阶段只实现 ``plan`` 子命令：读 ``--decisions``（AI 在会话内产出的决策 JSON）
或按工作区自动列草稿候选，做**结构校验**并渲染归档清单与 manifest；
**零写入**——运行前后工作区（乃至整个项目根）的「路径 + sha256」必须完全一致。

语义判断（去向选择、合并判断、收口单措辞）由 AI 完成，本脚本不实现分类器。
契约见 ``docs/superpowers/specs/018-case-staff-three-zones/contracts/closeout-cli.md``
§2 / §4 / §5 / §6，字段口径见 ``data-model.md`` §2 / §6。

只依赖 Python 3 标准库，不联网，不写任何文件。
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import sys

# ``python -I`` 不把脚本目录放进 sys.path；直接执行脚本时靠这一行导入同目录模块。
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

try:
    from scripts import validate_case
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import validate_case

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


def _content_hash(path):
    """文件取内容 sha256；目录取「(相对路径, 文件 sha256) 排序后拼接」的 sha256。"""
    if os.path.isfile(path):
        return _sha256_file(path)
    rows = []
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            relative = os.path.relpath(full, path).replace(os.sep, "/")
            rows.append((relative, _sha256_file(full)))
    rows.sort()
    digest = hashlib.sha256()
    for relative, value in rows:
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(value.encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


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


def _draft_items(root, session_name):
    """无 ``--decisions``：会话内全部文件列候选，处置默认留草稿，供人补全。"""
    base = os.path.join(root, *("%s/%s" % (WORKSPACE_ROOT, session_name)).split("/"))
    return [
        {"source": relative, "target": None, "become": None, "disposal": DRAFT}
        for relative in _iter_files(root, base)
    ]


def _plan_items(root, session_name, decisions, decisions_ref, draft_mode):
    """结构校验 + 归一化，返回 ``(items, summary, topic, errors, warnings)``。"""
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
        if not source:
            errors.append(
                _finding("ITEM_FIELDS_MISSING", decisions_ref, label + "的 source 为空")
            )
            continue
        if _path_outside(source) or not _source_allowed(source, session_name):
            errors.append(_finding("PATH_OUTSIDE", source, "源路径越界：%s" % source))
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
        exists = os.path.exists(source_path)
        is_file = os.path.isfile(source_path)
        if not exists:
            errors.append(_finding("SOURCE_MISSING", source, "源不存在：%s" % source))
            continue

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
            if become is not None and (
                not isinstance(become, str) or _become_invalid(become)
            ):
                errors.append(
                    _finding(
                        "BECOME_INVALID",
                        source,
                        "「成为」只能是文件名或「并入 Axxx 修订记录」：%r" % (become,),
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
                key = (target, become if become is not None else os.path.basename(source))
                if key in seen_targets:
                    errors.append(
                        _finding(
                            "TARGET_DUPLICATE",
                            source,
                            "与 %s 落到同一「去向 + 成为」" % seen_targets[key],
                        )
                    )
                else:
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
    """每个 source 的「路径 + sha256」；按路径排序，供 ``apply`` 比对（零写入）。"""
    hashes = {}
    for item in items:
        path = os.path.join(root, *item["source"].split("/"))
        if os.path.exists(path):
            hashes[item["source"]] = _content_hash(path)
    return [
        {"path": path, "sha256": hashes[path]}
        for path in sorted(hashes)
    ]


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
    if not session_name or not os.path.isdir(session_path):
        errors.append(
            _finding("SESSION_MISSING", session_rel, "会话目录不存在：%s" % session_rel)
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


def run(args, today=None):
    """返回 ``(退出码, payload)``；``plan`` 零写入。"""
    command = getattr(args, "command", "plan")
    _base_date, date_text, date_error = _resolve_date(args, today)
    if date_error is not None:
        return 2, _error_payload([date_error], [])

    if command != "plan":
        return 2, _error_payload(
            [_finding("COMMAND_UNSUPPORTED", "", "未知子命令：%r" % (command,))], []
        )

    root = os.path.abspath(getattr(args, "root", None) or os.getcwd())
    if not os.path.isdir(root):
        return 2, _error_payload(
            [_finding("SESSION_MISSING", "", "项目根不存在或不是目录：%s" % root)], []
        )
    return plan(
        root,
        getattr(args, "session", None),
        getattr(args, "decisions", None),
        date_text,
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
        _write_stream(sys.stdout, payload["checklist_markdown"])
        return
    _write_stream(sys.stderr, "归档清单生成失败（退出码 2）\n")
    for item in payload.get("errors", []):
        _write_stream(
            sys.stderr,
            "- [%s] %s %s\n" % (item["code"], item["file"], item["message"]),
        )


def build_parser():
    parser = argparse.ArgumentParser(
        prog="closeout.py", description="收口机械层：生成归档清单（零写入）"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    plan_parser = subparsers.add_parser("plan", help="生成归档清单与 manifest（零写入）")
    plan_parser.add_argument("--root", default=None, help="项目根，默认当前目录")
    plan_parser.add_argument("--session", required=True, help="00-工作区/ 下一级目录名")
    plan_parser.add_argument("--decisions", default=None, help="AI 产出的决策 JSON")
    plan_parser.add_argument("--date", default=None, help="基准日 YYYY-MM-DD，默认今天")
    plan_parser.add_argument("--json", action="store_true", help="输出机器可解析 JSON")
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
        payload = _error_payload(
            [
                _finding(
                    "INTERNAL_ERROR",
                    "",
                    "%s: %s" % (type(exc).__name__, exc),
                )
            ],
            [],
        )
        code = 2
    emit(payload, getattr(args, "json", False))
    return code


if __name__ == "__main__":
    sys.exit(main())
