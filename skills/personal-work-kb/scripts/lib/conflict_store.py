"""个人业务知识库冲突存储记录模型、纯规则与 journal 事务封装（feat 026，T009）。

口径全部读本 skill 的薄副本 ``conflict_definition.json``（两 skill 不共享代码，
但字段、key/id/指纹公式与专案侧同构）。只依赖 Python 标准库与本 skill 的
``lib``（``constants`` / ``fsops`` / ``journal``）；不联网、不调用外部命令。

公开接口（供 T010 ``conflicts.py check`` 与 T011 ``resolve`` 复用）：

- ``ConflictStoreError(code, message, path=..., details=...)``：业务错误；
  业务拒绝码：文件损坏 ``conflicts_corrupted``、项目标识不一致
  ``project_mismatch``、页面目标非法 ``page_invalid``；提交/回滚失败及
  journal 路径 ``OSError`` 包装为 ``commit_failed``（CLI 退出码 4）。
  存储层用法错误 ``invalid_root`` / ``invalid_project`` 由后续 CLI 映射为
  退出码 2。注意 ``journal.JournalError`` 继承 ``ValueError``：CLI 捕获时
  必须先捕 ``journal.JournalError``（含原样上抛的 ``journal_unrecoverable``），
  再捕 ``ValueError`` 映射用法错误。
- ``ConflictFile``：读取结果（``version`` / ``project`` / ``records`` /
  ``path`` / ``exists``，``to_dict()`` 返回 ``{.conflicts.json 顶层}``）。
- ``load_definition(path=None)``：读薄副本定义 JSON。
- ``normalize(text, definition=None)``：Unicode NFKC → 去首尾空白 → 连续空白
  折叠为单个空格；非 ``str`` 抛 ``TypeError``。
- ``normalize_path(value, definition=None)``：在 ``normalize`` 上把 ``\\``
  统一为 ``/``。
- ``make_key(anchor, attribute, old_side, new_side, definition=None)``：
  ``anchor_kind:anchor_id|attribute|old_path#old_location|normalize(old_quote)|normalize(new_quote)``；
  只有双方 ``quote`` 走 ``normalize``，其余字段原样拼接；``anchor`` 必须是
  ``{"kind": ..., "id": ...}`` 对象。
- ``make_conflict_id(project, conflict_type, key, definition=None)``：
  ``cf-`` + ``sha256(project + "|" + type + "|" + key)`` 前 16 位小写十六进制。
- ``make_fingerprint(new_side, old_side, definition=None)``：
  ``sha256:`` + ``sha256(normalize(new_quote) + "\\n" + normalize(old_quote) + "\\n" + normalize(old_path) + "#" + normalize(old_location))``。
- ``resolve_project(root, existing_project=None, requested_project=None, definition=None)``：
  已有文件 ``project`` 优先；传入 ``--project`` 与已有不一致抛
  ``project_mismatch``；无文件时取 ``--project`` 否则规范化根目录 basename。
- ``resolve_operator(explicit=None, env=None, system_user=None)``：
  ``--operator`` > ``OPENHIVE_OPERATOR`` > 系统用户名 > ``"unknown"``。
- ``validate_record(record, project, definition=None, *, path=None, index=None, seen_ids=None)``：
  严格校验单条记录（恰好 12 字段、枚举、id 重算与唯一、状态与裁决一致、
  双侧字段/路径、evidence、时间、KB operation、fingerprint 格式），失败抛
  ``conflicts_corrupted``。
- ``validate_conflict_data(data, path=None, definition=None, requested_project=None)``：
  校验整个 ``.conflicts.json`` 顶层对象并返回 ``ConflictFile``。
- ``read_conflict_file(root, project=None, definition=None)``：
  读 ``<root>/.conflicts.json``；不存在返回 ``exists=False`` 的虚拟空文件；
  存在但损坏抛 ``conflicts_corrupted``；已有文件 ``project`` 与传入不一致抛
  ``project_mismatch``。只读，不创建/不修改任何文件。
- ``render_conflict_json(data, definition=None)``：校验并渲染规范
  ``.conflicts.json`` 文本（UTF-8 无 BOM、``ensure_ascii=False``、末尾换行）。
- ``append_log_section(existing_text, date, lines, title="conflict resolve")``：
  把 ``## {date} {title}`` 与 ``- line`` 列表追加到知识库 ``log.md``；缺失
  文件（``existing_text=None``）按 ``# 操作日志`` 起头，保留已有历史；入参
  形状错误抛 ``ValueError``（调用方用法错误）。
- ``recover_journal(root)``：写前恢复 ``.kb-journal.json``（``prepared`` 回滚、
  ``applied`` 删除）；坏 journal 抛 ``journal.JournalError``；journal 路径
  ``OSError`` 包装为 ``commit_failed``。
- ``commit_conflict_update(root, data, *, project=None, definition=None, dry_run=False, op="conflict", log=None, page_updates=None)``：
  一次 ``journal.commit`` 原子提交 ``.conflicts.json``（必选）、``log.md``
  （可选，``log`` 为整份文本/字节或 ``existing_text -> new_text`` 回调）与旧
  wiki 页面更新（可选，``page_updates=[(相对路径, 变换或整份内容), ...]``）；
  页面目标按真实路径规范化后拒绝保留文件 ``.conflicts.json`` / ``log.md``、
  根自身或目录（``page_invalid``），并与保留目标统一去重；写前先
  ``journal.recover``；recover/write_entry/commit 的 ``OSError`` 与 journal
  的 ``commit_failed`` 均包装为 ``commit_failed``（退出码 4），
  ``journal_unrecoverable`` 原样上抛；旧 ``.conflicts.json`` 损坏拒绝覆盖
  （零写）。``dry_run=True`` 只返回预览，不恢复 journal、不写任何文件，且
  ``file_created`` 恒为 ``False``。
- ``write_conflict_file(root, data, *, project=None, definition=None, dry_run=False)``：
  ``commit_conflict_update`` 的仅 ``.conflicts.json`` 薄包装。
- ``commit_conflict_with_log(root, data, *, log_date, log_lines, log_title="conflict resolve", page_updates=None, project=None, definition=None, dry_run=False, op="conflict resolve")``：
  ``commit_conflict_update`` 便捷包装，按 KB ``log.md`` 约定生成追加段，供 T011
  ``resolve`` 一次提交 json + 日志 + 旧页面。
"""

import datetime
import getpass
import hashlib
import json
import os
import re
import unicodedata

try:
    from . import constants, fsops, journal
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    from scripts.lib import constants, fsops, journal

CONFLICTS_FILENAME = constants.CONFLICTS_NAME
LOG_FILENAME = constants.LOG_NAME
_RESERVED_UPDATE_KEYS = frozenset(
    os.path.normcase(name).casefold()
    for name in (CONFLICTS_FILENAME, LOG_FILENAME)
)
DEFINITION_FILENAME = "conflict_definition.json"
OPERATOR_ENV = "OPENHIVE_OPERATOR"
DEFAULT_LOG_TEXT = "# 操作日志\n"
DEFAULT_LOG_TITLE = "conflict resolve"

_ID_RE = re.compile(r"^cf-[0-9a-f]{16}\Z")
_FINGERPRINT_RE = re.compile(r"^sha256:[0-9a-f]{64}\Z")
_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_WHITESPACE_RE = re.compile(r"\s+")
_LINE_BREAK_CHARS = frozenset("\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029")
_TOP_LEVEL_FIELDS = ("version", "project", "records")


class ConflictStoreError(Exception):
    """冲突存储的业务错误：``code`` + 面向人的 ``message``。"""

    def __init__(self, code, message, path=None, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.path = path
        self.details = list(details or [])


class ConflictFile(object):
    """``.conflicts.json`` 的读取结果（``exists=False`` 表示文件缺失）。"""

    __slots__ = ("version", "project", "records", "path", "exists")

    def __init__(self, version, project, records, path="", exists=True):
        self.version = version
        self.project = project
        self.records = list(records)
        self.path = path
        self.exists = exists

    def to_dict(self):
        return {
            "version": self.version,
            "project": self.project,
            "records": list(self.records),
        }

    def __repr__(self):
        return "ConflictFile(project=%r, records=%d, exists=%r)" % (
            self.project,
            len(self.records),
            self.exists,
        )


def definition_path():
    return os.path.join(
        os.path.dirname(os.path.abspath(__file__)), DEFINITION_FILENAME
    )


def load_definition(path=None):
    target = path or definition_path()
    with open(target, "r", encoding="utf-8") as handle:
        return json.load(handle)


def normalize(text, definition=None):
    """NFKC → 去首尾空白 → 连续空白折叠为一个空格。"""
    if not isinstance(text, str):
        raise TypeError(
            "normalize 需要 str，得到 %s" % type(text).__name__
        )
    spec = (definition or load_definition())["normalization"]
    value = unicodedata.normalize(spec.get("unicode", "NFKC"), text)
    if spec.get("trim", True):
        value = value.strip()
    if spec.get("collapse_whitespace", True):
        value = _WHITESPACE_RE.sub(" ", value)
    return value


def normalize_path(value, definition=None):
    """路径规范化：在文本规范化基础上把反斜杠统一为 ``/``。"""
    if not isinstance(value, str):
        raise TypeError(
            "normalize_path 需要 str，得到 %s" % type(value).__name__
        )
    return normalize(value, definition).replace("\\", "/")


def _require_side(side, label):
    if not isinstance(side, dict):
        raise ValueError("%s 必须是对象" % label)
    for field in ("path", "location", "quote"):
        value = side.get(field)
        if not isinstance(value, str) or not value.strip():
            raise ValueError("%s.%s 必须是非空字符串" % (label, field))
    return side


def _anchor_parts(anchor):
    if not isinstance(anchor, dict):
        raise TypeError("anchor 必须是包含 kind/id 的对象")
    kind = anchor.get("kind")
    ident = anchor.get("id")
    if not isinstance(kind, str) or not kind.strip():
        raise ValueError("anchor.kind 必须是非空字符串")
    if not isinstance(ident, str) or not ident.strip():
        raise ValueError("anchor.id 必须是非空字符串")
    return kind, ident


def make_key(anchor, attribute, old_side, new_side, definition=None):
    """按契约字面公式生成 key：只有双方 quote 走 ``normalize``。"""
    definition = definition or load_definition()
    kind, ident = _anchor_parts(anchor)
    if not isinstance(attribute, str) or not attribute.strip():
        raise ValueError("attribute 必须是非空字符串")
    old = _require_side(old_side, "old_side")
    new = _require_side(new_side, "new_side")
    old_quote = normalize(old["quote"], definition)
    new_quote = normalize(new["quote"], definition)
    return "%s:%s|%s|%s#%s|%s|%s" % (
        kind,
        ident,
        attribute,
        old["path"],
        old["location"],
        old_quote,
        new_quote,
    )


def _hash_hex(spec, payload):
    algorithm = spec.get("hash", "sha256")
    try:
        factory = getattr(hashlib, algorithm)
    except AttributeError:
        raise ValueError("不支持的哈希算法：%r" % (algorithm,))
    return factory(payload.encode("utf-8")).hexdigest()


def make_conflict_id(project, conflict_type, key, definition=None):
    """确定性冲突编号：``cf-`` + sha256(project|type|key) 前 16 位。"""
    definition = definition or load_definition()
    for label, value in (
        ("project", project),
        ("type", conflict_type),
        ("key", key),
    ):
        if not isinstance(value, str) or not value.strip():
            raise ValueError("%s 必须是非空字符串" % label)
    spec = definition["id"]
    payload = "%s|%s|%s" % (project, conflict_type, key)
    digest = _hash_hex(spec, payload)
    return spec["prefix"] + digest[: spec["length"]]


def make_fingerprint(new_side, old_side, definition=None):
    """候选对指纹：``sha256:`` + 64 位十六进制（新旧原句 + 旧侧出处）。"""
    definition = definition or load_definition()
    new = _require_side(new_side, "new_side")
    old = _require_side(old_side, "old_side")
    payload = (
        normalize(new["quote"], definition)
        + "\n"
        + normalize(old["quote"], definition)
        + "\n"
        + normalize_path(old["path"], definition)
        + "#"
        + normalize(old["location"], definition)
    )
    spec = definition["fingerprint"]
    digest = _hash_hex(spec, payload)
    return spec["prefix"] + digest[: spec["length"]]


def _clean_requested_project(value):
    if value is None:
        return None
    if not isinstance(value, str):
        raise ConflictStoreError(
            "invalid_project", "--project 必须是字符串：%r" % (value,)
        )
    stripped = value.strip()
    return stripped or None


def _decode_root(root):
    if not isinstance(root, (str, bytes, os.PathLike)):
        raise ConflictStoreError(
            "invalid_root", "根目录不存在或不是目录：%r" % (root,)
        )
    try:
        decoded = os.fsdecode(root)
    except TypeError as exc:
        raise ConflictStoreError(
            "invalid_root", "根目录路径非法：%s" % exc
        )
    if not decoded:
        raise ConflictStoreError(
            "invalid_root", "根目录不存在或不是目录：%r" % (root,)
        )
    return decoded


def _require_root_real(root):
    """校验并返回 ``realpath(root)``；不存在/不是目录抛 ``invalid_root``。"""
    root_path = _decode_root(root)
    if not os.path.isdir(root_path):
        raise ConflictStoreError(
            "invalid_root",
            "根目录不存在或不是目录：%r" % (root,),
            path=root_path,
        )
    return os.path.realpath(root_path)


def _project_mismatch_error(existing_project, requested, path=None):
    return ConflictStoreError(
        "project_mismatch",
        "项目标识不一致：文件 project=%r，传入 --project=%r；未写入任何文件"
        % (existing_project, requested),
        path=path,
    )


def resolve_project(
    root, existing_project=None, requested_project=None, definition=None
):
    """解析项目标识（已有文件顶层 project 为唯一权威）。"""
    definition = definition or load_definition()
    requested = _clean_requested_project(requested_project)
    root_real = _require_root_real(root)
    if existing_project is not None:
        if (
            not isinstance(existing_project, str)
            or not existing_project.strip()
        ):
            raise ConflictStoreError(
                "conflicts_corrupted", "project 必须是非空字符串"
            )
        if requested is not None and requested != existing_project:
            raise _project_mismatch_error(existing_project, requested)
        return existing_project
    if requested is not None:
        return requested
    derived = normalize(os.path.basename(root_real), definition)
    if not derived:
        raise ConflictStoreError(
            "invalid_project", "无法从根目录推导项目标识：%r" % (root,)
        )
    return derived


def _system_username(env_map):
    try:
        user = getpass.getuser()
    except Exception:
        user = ""
    if isinstance(user, str) and user.strip():
        return user
    if env_map is not None:
        for key in ("USERNAME", "USER"):
            value = env_map.get(key)
            if isinstance(value, str) and value.strip():
                return value
    return ""


def resolve_operator(explicit=None, env=None, system_user=None):
    """解析操作人：--operator > OPENHIVE_OPERATOR > 系统用户名 > unknown。"""
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    env_map = os.environ if env is None else env
    env_value = env_map.get(OPERATOR_ENV) if env_map is not None else None
    if isinstance(env_value, str) and env_value.strip():
        return env_value.strip()
    if system_user is None:
        system_user = _system_username(env_map)
    if isinstance(system_user, str) and system_user.strip():
        return system_user.strip()
    return "unknown"


def _corrupted(path, detail):
    location = path or CONFLICTS_FILENAME
    message = (
        "冲突文件损坏：%s：%s；请先备份并修复该文件（脚本不会覆盖损坏文件）"
        % (location, detail)
    )
    return ConflictStoreError(
        "conflicts_corrupted",
        message,
        path=location,
        details=[detail],
    )


def _commit_failed(message, path=None, details=None):
    return ConflictStoreError(
        "commit_failed",
        message,
        path=path,
        details=list(details or []),
    )


def _journal_oserror(action, exc, path=None):
    return _commit_failed(
        "提交失败，已回滚到原文件：%s：%s" % (action, exc),
        path=path,
        details=[str(exc)],
    )


def _page_invalid(message, path=None):
    return ConflictStoreError(
        "page_invalid",
        message,
        path=path,
        details=[message],
    )


def _require_exact_fields(value, expected, label, fail):
    if not isinstance(value, dict):
        fail("%s 必须是对象" % label)
    missing = [field for field in expected if field not in value]
    if missing:
        fail("%s 缺少字段：%s" % (label, ", ".join(missing)))
    unknown = [key for key in value.keys() if key not in expected]
    if unknown:
        fail(
            "%s 未知字段：%s"
            % (label, ", ".join(sorted(str(key) for key in unknown)))
        )


def _validate_side(value, label, definition, fail):
    _require_exact_fields(
        value, definition["storage"]["side_fields"], label, fail
    )
    path = value["path"]
    if not isinstance(path, str) or not path.strip():
        fail("%s.path 必须是非空字符串" % label)
    if "\\" in path:
        fail("%s.path 必须使用 / 分隔：%r" % (label, path))
    if path.startswith("/") or _DRIVE_RE.match(path):
        fail("%s.path 不得是绝对路径：%r" % (label, path))
    if ".." in path.split("/"):
        fail("%s.path 不得包含 .. 段：%r" % (label, path))
    for field in ("location", "quote"):
        field_value = value[field]
        if not isinstance(field_value, str) or not field_value.strip():
            fail("%s.%s 必须是非空字符串" % (label, field))


def _validate_resolution(resolution, definition, fail):
    _require_exact_fields(
        resolution, definition["storage"]["resolution_fields"], "resolution", fail
    )
    choice = resolution["choice"]
    allowed = [item["key"] for item in definition["storage"]["choices"]]
    if not isinstance(choice, str) or choice not in allowed:
        fail(
            "resolution.choice 非法：%r（允许：%s）"
            % (choice, ", ".join(allowed))
        )
    date_value = resolution["date"]
    if not isinstance(date_value, str) or not _DATE_RE.match(date_value):
        fail("resolution.date 必须是 YYYY-MM-DD：%r" % (date_value,))
    try:
        datetime.date.fromisoformat(date_value)
    except ValueError:
        fail("resolution.date 不是合法日期：%r" % (date_value,))
    operator = resolution["operator"]
    if not isinstance(operator, str) or not operator.strip():
        fail("resolution.operator 必须是非空字符串")
    if not isinstance(resolution["note"], str):
        fail("resolution.note 必须是字符串")


def _parse_iso_datetime(value):
    text = value.strip()
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed


def validate_record(
    record,
    project,
    definition=None,
    *,
    path=None,
    index=None,
    seen_ids=None
):
    """严格校验一条 ``ConflictRecord``；失败抛 ``conflicts_corrupted``。"""
    definition = definition or load_definition()

    def fail(detail):
        prefix = "records[%d] " % index if index is not None else ""
        raise _corrupted(path, prefix + detail)

    if not isinstance(project, str) or not project.strip():
        fail("project 必须是非空字符串")
    storage = definition["storage"]
    if not isinstance(record, dict):
        fail("记录必须是对象")
    _require_exact_fields(record, storage["record_fields"], "record", fail)

    record_id = record["id"]
    if not isinstance(record_id, str) or not _ID_RE.match(record_id):
        fail("id 格式非法：%r" % (record_id,))
    key = record["key"]
    if not isinstance(key, str) or not key.strip():
        fail("key 必须是非空字符串")

    status = record["status"]
    if not isinstance(status, str) or status not in storage["statuses"]:
        fail(
            "status 非法：%r（允许：%s）"
            % (status, ", ".join(storage["statuses"]))
        )
    conflict_type = record["type"]
    if (
        not isinstance(conflict_type, str)
        or conflict_type not in storage["types"]
    ):
        fail(
            "type 非法：%r（允许：%s）"
            % (conflict_type, ", ".join(storage["types"]))
        )
    confidence = record["confidence"]
    if (
        not isinstance(confidence, str)
        or confidence not in storage["confidences"]
    ):
        fail(
            "confidence 非法：%r（允许：%s）"
            % (confidence, ", ".join(storage["confidences"]))
        )

    _validate_side(record["new_side"], "new_side", definition, fail)
    _validate_side(record["old_side"], "old_side", definition, fail)

    evidence = record["evidence"]
    if not isinstance(evidence, list):
        fail("evidence 必须是数组")
    for item in evidence:
        if not isinstance(item, str) or not item.strip():
            fail("evidence 元素必须是非空字符串：%r" % (item,))

    discovered_at = record["discovered_at"]
    if not isinstance(discovered_at, str) or not discovered_at.strip():
        fail("discovered_at 必须是非空字符串")
    if _parse_iso_datetime(discovered_at) is None:
        fail(
            "discovered_at 必须是带时区的 ISO 8601：%r"
            % (discovered_at,)
        )

    operation = record["operation"]
    _require_exact_fields(
        operation, storage["operation_fields"], "operation", fail
    )
    operation_kind = operation["kind"]
    kb_kinds = definition["operations"]["kb"]
    if (
        not isinstance(operation_kind, str)
        or operation_kind not in kb_kinds
    ):
        fail(
            "operation.kind 非法：%r（允许：%s）"
            % (operation_kind, ", ".join(kb_kinds))
        )
    if (
        not isinstance(operation["label"], str)
        or not operation["label"].strip()
    ):
        fail("operation.label 必须是非空字符串")
    session_id = operation["session_id"]
    if session_id is not None and not isinstance(session_id, str):
        fail("operation.session_id 必须是字符串或 null")

    fingerprint = record["fingerprint"]
    if not isinstance(fingerprint, str) or not _FINGERPRINT_RE.match(
        fingerprint
    ):
        fail("fingerprint 格式非法：%r" % (fingerprint,))

    resolution = record["resolution"]
    if resolution is not None:
        _validate_resolution(resolution, definition, fail)
    if status == "待处理":
        if resolution is not None:
            fail("status=待处理 时 resolution 必须为 null")
    else:
        if resolution is None:
            fail("status=%s 时 resolution 不得为 null" % status)
        allowed_choices = storage["status_choices"].get(status, [])
        if resolution["choice"] not in allowed_choices:
            fail(
                "status=%s 与 resolution.choice=%r 不一致"
                % (status, resolution["choice"])
            )

    expected_id = make_conflict_id(
        project, conflict_type, key, definition=definition
    )
    if record_id != expected_id:
        fail("id 与重算不一致：%r != %r" % (record_id, expected_id))
    if seen_ids is not None:
        if record_id in seen_ids:
            fail("重复 id：%s" % record_id)
        seen_ids.add(record_id)
    return record


def validate_conflict_data(
    data, path=None, definition=None, requested_project=None
):
    """校验整个 ``.conflicts.json`` 顶层并返回 ``ConflictFile``。"""
    definition = definition or load_definition()
    storage = definition["storage"]
    if not isinstance(data, dict):
        raise _corrupted(path, "顶层必须是对象")
    missing = [field for field in _TOP_LEVEL_FIELDS if field not in data]
    if missing:
        raise _corrupted(path, "顶层缺少字段：%s" % ", ".join(missing))
    unknown = [key for key in data.keys() if key not in _TOP_LEVEL_FIELDS]
    if unknown:
        raise _corrupted(
            path,
            "顶层未知字段：%s"
            % ", ".join(sorted(str(key) for key in unknown)),
        )
    version = data["version"]
    if (
        isinstance(version, bool)
        or not isinstance(version, int)
        or version != storage["version"]
    ):
        raise _corrupted(path, "version 不支持：%r" % (version,))
    project = data["project"]
    if not isinstance(project, str) or not project.strip():
        raise _corrupted(path, "project 必须是非空字符串")
    records = data["records"]
    if not isinstance(records, list):
        raise _corrupted(path, "records 必须是数组")
    seen_ids = set()
    for index, record in enumerate(records):
        validate_record(
            record,
            project,
            definition=definition,
            path=path,
            index=index,
            seen_ids=seen_ids,
        )
    requested = _clean_requested_project(requested_project)
    if requested is not None and requested != project:
        raise _project_mismatch_error(project, requested, path=path)
    return ConflictFile(
        version=version,
        project=project,
        records=records,
        path=path or "",
        exists=True,
    )


def read_conflict_file(root, project=None, definition=None):
    """读取并完整校验 ``<root>/.conflicts.json``（只读，不创建不修改）。"""
    definition = definition or load_definition()
    root_real = _require_root_real(root)
    path = os.path.join(
        root_real, definition["storage"].get("file", CONFLICTS_FILENAME)
    )
    requested = _clean_requested_project(project)
    if not os.path.exists(path):
        project_value = resolve_project(
            root_real,
            existing_project=None,
            requested_project=requested,
            definition=definition,
        )
        return ConflictFile(
            version=definition["storage"]["version"],
            project=project_value,
            records=[],
            path=path,
            exists=False,
        )
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise _corrupted(path, "读取失败：%s" % exc)
    if len(raw) == 0:
        raise _corrupted(path, "文件为空（零字节）")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise _corrupted(path, "不是合法 UTF-8：%s" % exc)
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise _corrupted(path, "非法 JSON：%s" % exc)
    return validate_conflict_data(
        data,
        path=path,
        definition=definition,
        requested_project=requested,
    )


# --------------------------------------------------------------------------- #
# 渲染、log.md 追加与 journal 事务提交（T009）
# --------------------------------------------------------------------------- #


def _render_conflict_file(conflict_file):
    body = {
        "version": conflict_file.version,
        "project": conflict_file.project,
        "records": conflict_file.records,
    }
    return json.dumps(body, ensure_ascii=False, indent=2) + "\n"


def render_conflict_json(data, definition=None):
    """校验 ``data`` 并渲染规范 ``.conflicts.json`` 文本（UTF-8 无 BOM）。"""
    definition = definition or load_definition()
    validated = validate_conflict_data(data, definition=definition)
    return _render_conflict_file(validated)


def _has_line_break(text):
    return any(char in _LINE_BREAK_CHARS for char in text)


def _single_line(value, label):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("%s 必须是非空字符串" % label)
    if _has_line_break(value):
        raise ValueError("%s 不得包含换行：%r" % (label, value))
    return value.strip()


def append_log_section(
    existing_text, date, lines, title=DEFAULT_LOG_TITLE
):
    """把 ``## {date} {title}`` 与 ``- line`` 列表追加到 ``log.md`` 文本。

    ``existing_text=None`` 表示文件缺失：按 KB 默认 ``# 操作日志`` 起头。
    已有正文（含历史段）逐字保留；缺尾换行时先补一个换行再空一行起新段。
    """
    date_value = _single_line(date, "date")
    title_value = _single_line(title, "title")
    if not isinstance(lines, (list, tuple)) or not lines:
        raise ValueError("lines 必须是非空列表")
    rows = [_single_line(line, "log line") for line in lines]
    if existing_text is None:
        base = DEFAULT_LOG_TEXT
    else:
        if not isinstance(existing_text, str):
            raise TypeError("existing_text 必须是 str 或 None")
        base = existing_text
    if base and not base.endswith("\n"):
        base = base + "\n"
    section = "\n## %s %s\n" % (date_value, title_value)
    section += "".join("- %s\n" % row for row in rows)
    return base + section


def _read_existing_bytes(path, label):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise _commit_failed(
            "读取 %s 失败：%s" % (label, exc), path=path
        ) from exc


def _read_existing_text(path, label):
    """返回 ``(存在, 文本或 None, 是否带 BOM)``；读失败抛 ``commit_failed``。"""
    raw = _read_existing_bytes(path, label)
    if raw is None:
        return False, None, False
    had_bom = raw.startswith(b"\xef\xbb\xbf")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise _commit_failed(
            "%s 不是合法 UTF-8：%s" % (label, exc), path=path
        ) from exc
    return True, text, had_bom


def _encode_text(text, had_bom=False):
    raw = text.encode("utf-8")
    if had_bom:
        raw = b"\xef\xbb\xbf" + raw
    return raw


def _coerce_update_text(transform, existing_text, label):
    """把整份内容或 ``existing_text -> new_text`` 回调规范成 ``str``。"""
    value = transform(existing_text) if callable(transform) else transform
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        try:
            return bytes(value).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("%s 返回的字节不是合法 UTF-8：%s" % (label, exc))
    raise ValueError("%s 必须是 callable、str 或 bytes" % label)


def _is_update_content(value):
    return callable(value) or isinstance(value, (str, bytes, bytearray))


def _resolved_relative_path(root_real, resolved):
    relative = os.path.relpath(resolved, root_real).replace("\\", "/")
    if relative in ("", ".") or relative == ".." or relative.startswith("../"):
        return ""
    return relative


def _relative_update_path(root_real, value):
    """校验页面目标并返回 ``(规范相对路径, 真实绝对路径, 去重键)``。

    解析后按真实路径计算相对项目根的规范化相对路径，统一用 ``/``，并以
    ``normcase`` 比对保留目标；指向根自身、目录、保留文件或根外的页面更新
    抛业务错误 ``page_invalid``。
    """
    if not isinstance(value, str):
        raise ValueError("页面更新路径必须是字符串：%r" % (value,))
    if not value.strip():
        raise _page_invalid("页面更新路径必须是非空字符串", value)
    if value != value.strip():
        raise _page_invalid("页面更新路径不得含首尾空白：%r" % value, value)
    if "\\" in value:
        raise _page_invalid("页面更新路径必须使用 / 分隔：%r" % value, value)
    if value.startswith("/") or _DRIVE_RE.match(value):
        raise _page_invalid(
            "页面更新路径必须是项目相对路径：%r" % value, value
        )
    if ".." in value.split("/"):
        raise _page_invalid(
            "页面更新路径不得包含 .. 段：%r" % value, value
        )
    try:
        resolved = fsops.resolve_within(root_real, value)
    except fsops.OutsideRoot as exc:
        raise _page_invalid(
            "页面更新路径越出项目根：%r" % value, value
        ) from exc
    relative = _resolved_relative_path(root_real, resolved)
    if not relative:
        raise _page_invalid(
            "页面更新路径不得指向项目根本身：%r" % value, value
        )
    key = os.path.normcase(relative).casefold()
    if key in _RESERVED_UPDATE_KEYS:
        raise _page_invalid(
            "页面更新路径不得指向保留文件：%r -> %r"
            % (value, relative),
            value,
        )
    if os.path.isdir(resolved):
        raise _page_invalid("页面更新路径不得指向目录：%r" % value, value)
    return relative, resolved, key


def _normalize_page_updates(root_real, page_updates):
    if page_updates is None:
        return []
    if not isinstance(page_updates, (list, tuple)):
        raise ValueError("page_updates 必须是列表")
    normalized = []
    seen = set(_RESERVED_UPDATE_KEYS)
    for item in page_updates:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            raise ValueError(
                "page_updates 每项必须是 (path, 内容或变换) 二元组：%r"
                % (item,)
            )
        relative, transform = item
        path, resolved, key = _relative_update_path(root_real, relative)
        if not _is_update_content(transform):
            raise ValueError(
                "page_updates[%r] 的更新必须是 callable、str 或 bytes"
                % (path,)
            )
        if key in seen:
            raise _page_invalid(
                "page_updates 目标重复或与保留文件冲突：%r" % relative,
                relative,
            )
        seen.add(key)
        normalized.append((path, resolved, transform))
    return normalized


def recover_journal(root):
    """写前恢复 ``.kb-journal.json``；坏 journal 的 ``JournalError`` 原样抛出，
    ``OSError`` 包装为 ``commit_failed``（零写）。"""
    root_real = _require_root_real(root)
    try:
        journal.recover(root_real)
    except journal.JournalError:
        raise
    except OSError as exc:
        raise _journal_oserror(
            "journal 恢复失败",
            exc,
            path=os.path.join(root_real, journal.JOURNAL_NAME),
        ) from exc


def commit_conflict_update(
    root,
    data,
    *,
    project=None,
    definition=None,
    dry_run=False,
    op="conflict",
    log=None,
    page_updates=None
):
    """一次 ``journal.commit`` 原子提交冲突 json + 可选 log/page 更新。

    写前（非 dry-run）先 ``journal.recover``；旧 ``.conflicts.json`` 损坏拒绝
    覆盖且零写。``log`` 为整份文本/字节或 ``existing_text -> new_text`` 回调；
    ``page_updates`` 为 ``[(项目相对路径, 整份内容或变换), ...]``。只改
    ``.conflicts.json`` 时用 ``write_conflict_file``。
    """
    definition = definition or load_definition()
    requested = _clean_requested_project(project)
    root_real = _require_root_real(root)
    if not isinstance(op, str) or not op.strip():
        raise ValueError("op 必须是非空字符串")
    if log is not None and not _is_update_content(log):
        raise ValueError("log 必须是 callable、str 或 bytes")
    page_plan = _normalize_page_updates(root_real, page_updates)

    if not dry_run:
        try:
            journal.recover(root_real)
        except journal.JournalError:
            # JournalError 继承 ValueError 而非 OSError：原样上抛（含
            # journal_unrecoverable），CLI 需先捕 JournalError 再捕 ValueError。
            raise
        except OSError as exc:
            raise _journal_oserror(
                "journal 恢复失败",
                exc,
                path=os.path.join(root_real, CONFLICTS_FILENAME),
            ) from exc

    existing = read_conflict_file(
        root_real, project=requested, definition=definition
    )
    json_path = existing.path
    new_file = validate_conflict_data(
        data,
        path=json_path,
        definition=definition,
        requested_project=requested,
    )
    if new_file.project != existing.project:
        raise _project_mismatch_error(
            existing.project, new_file.project, path=json_path
        )
    new_json_text = _render_conflict_file(new_file)

    log_path = None
    new_log_text = None
    new_log_bytes = None
    if log is not None:
        log_path = os.path.join(root_real, LOG_FILENAME)
        _exists, old_log_text, had_bom = _read_existing_text(
            log_path, LOG_FILENAME
        )
        new_log_text = _coerce_update_text(log, old_log_text, "log")
        new_log_bytes = _encode_text(new_log_text, had_bom)

    pages = []
    for relative, path_abs, transform in page_plan:
        _exists, old_page_text, had_bom = _read_existing_text(
            path_abs, relative
        )
        new_text = _coerce_update_text(
            transform, old_page_text, "page %s" % relative
        )
        pages.append(
            {
                "path": relative,
                "path_abs": path_abs,
                "text": new_text,
                "bytes": _encode_text(new_text, had_bom),
            }
        )

    result = {
        "dry_run": bool(dry_run),
        "written": not dry_run,
        "file_created": bool(not existing.exists and not dry_run),
        "conflicts_path": json_path,
        "conflicts_text": new_json_text,
        "log_path": log_path,
        "log_text": new_log_text,
        "pages": [
            {
                "path": page["path"],
                "path_abs": page["path_abs"],
                "text": page["text"],
            }
            for page in pages
        ],
    }
    if dry_run:
        return result

    try:
        entries = [
            journal.write_entry(
                root_real, CONFLICTS_FILENAME, new_json_text.encode("utf-8")
            )
        ]
        if log is not None:
            entries.append(
                journal.write_entry(root_real, LOG_FILENAME, new_log_bytes)
            )
        for page in pages:
            entries.append(
                journal.write_entry(root_real, page["path"], page["bytes"])
            )
    except journal.JournalError:
        raise
    except OSError as exc:
        raise _journal_oserror(
            "构造 journal 条目失败", exc, path=json_path
        ) from exc
    try:
        journal.commit(root_real, op, entries)
    except journal.JournalError as exc:
        if exc.code == "commit_failed":
            raise _commit_failed(
                "提交失败，已回滚到原文件：%s" % exc.message,
                path=json_path,
                details=[exc.message],
            ) from exc
        raise
    except OSError as exc:
        raise _journal_oserror(
            "journal 提交失败", exc, path=json_path
        ) from exc
    return result


def write_conflict_file(
    root, data, *, project=None, definition=None, dry_run=False
):
    """仅原子写 ``.conflicts.json``（经 ``journal.commit``）；损坏拒绝覆盖。"""
    return commit_conflict_update(
        root,
        data,
        project=project,
        definition=definition,
        dry_run=dry_run,
        op="conflict",
    )


def commit_conflict_with_log(
    root,
    data,
    *,
    log_date,
    log_lines,
    log_title=DEFAULT_LOG_TITLE,
    page_updates=None,
    project=None,
    definition=None,
    dry_run=False,
    op="conflict resolve"
):
    """``.conflicts.json`` + ``log.md``（+ 可选旧页面）一次 journal 提交。

    ``log_lines`` 按顺序渲染为 ``- line`` 行；日志段标题为
    ``## {log_date} {log_title}``。T011 ``resolve`` 用它把裁决号、双方摘要、
    选项、依据、操作人与备注一次写入日志。
    """
    if not isinstance(log_lines, (list, tuple)) or not log_lines:
        raise ValueError("log_lines 必须是非空列表")

    def transform(existing_text):
        return append_log_section(
            existing_text, log_date, list(log_lines), title=log_title
        )

    return commit_conflict_update(
        root,
        data,
        project=project,
        definition=definition,
        dry_run=dry_run,
        op=op,
        log=transform,
        page_updates=page_updates,
    )
