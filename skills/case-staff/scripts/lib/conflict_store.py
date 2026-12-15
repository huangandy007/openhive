"""专案冲突存储记录模型、纯规则、原子写与日志成对提交（feat 026，case-staff）。

口径全部读本 skill 的薄副本 ``conflict_definition.json``。只依赖 Python 标准库
与本 skill 的 ``lib``/``sync_docs``；不联网、不调用外部命令。

公开接口：

- ``ConflictStoreError(code, message, path=..., details=...)``：业务错误；
  业务拒绝码：文件损坏 ``conflicts_corrupted``、项目标识不一致
  ``project_mismatch``；提交/回滚失败 ``commit_failed``（CLI 退出码 4）。
  存储层用法错误 ``invalid_root`` / ``invalid_project`` 由后续 CLI 映射为
  退出码 2。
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
  双侧字段/路径、evidence、时间、operation、fingerprint 格式），失败抛
  ``conflicts_corrupted``。
- ``validate_conflict_data(data, path=None, definition=None, requested_project=None)``：
  校验整个 ``.conflicts.json`` 顶层对象并返回 ``ConflictFile``。
- ``read_conflict_file(root, project=None, definition=None)``：
  读 ``<root>/.conflicts.json``；不存在返回 ``exists=False`` 的虚拟空文件；
  存在但损坏抛 ``conflicts_corrupted``；已有文件 ``project`` 与传入不一致抛
  ``project_mismatch``。只读，不创建/不修改任何文件。
- ``render_conflict_json(data, definition=None)``：校验并渲染规范
  ``.conflicts.json`` 文本（UTF-8 无 BOM、``ensure_ascii=False``、末尾换行）。
- ``build_changelog_text(existing_text, row, template_text=None)``：把一行
  （5 列字符串或 5 元组）追加到 ``变更日志.md`` 表尾；``existing_text=None``
  时按技能模板创建表头。行形状错误抛 ``ValueError``（调用方用法错误）。
- ``write_conflict_file(root, data, *, project=None, definition=None, dry_run=False)``：
  单文件原子写（临时文件 + fsync + ``os.replace``）；写前完整校验旧文件与
  新内容，旧文件损坏拒绝覆盖（``conflicts_corrupted``，零写）；失败抛
  ``commit_failed``（退出码 4）。返回结果字典（含 ``file_created`` /
  ``written`` / ``conflicts_text`` 等）。
- ``commit_conflict_with_log(root, data, changelog_row, *, project=None, definition=None, dry_run=False)``：
  ``.conflicts.json`` 与 ``变更日志.md`` 成对提交：两份新内容先各自写同目录
  临时文件并 fsync，再依次替换；替换任一失败按旧字节回滚两个文件并抛
  ``commit_failed``。``dry_run=True`` 只计算预览，零写盘。
- ``commit_conflict_with_log_rows(root, data, changelog_rows, *, project=None, definition=None, dry_run=False)``：
  同上成对提交，但在同一次原子提交中按顺序追加多行变更日志（批量裁决逐条留痕）。

只依赖 Python 标准库；不联网、不调用外部命令。
"""

import codecs
import datetime
import getpass
import hashlib
import json
import os
import re
import tempfile
import unicodedata

try:
    from scripts import sync_docs
    from scripts.lib import tables
except ImportError:  # 直接以脚本方式执行时 scripts 不是包
    import sync_docs
    from lib import tables

CONFLICTS_FILENAME = ".conflicts.json"
CHANGELOG_FILENAME = "变更日志.md"
CHANGELOG_HEADER = tuple(sync_docs.CHANGELOG_HEADER)
DEFINITION_FILENAME = "conflict_definition.json"
OPERATOR_ENV = "OPENHIVE_OPERATOR"
_CHANGELOG_TEMPLATE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "assets",
    "变更日志.template.md",
)

_ID_RE = re.compile(r"^cf-[0-9a-f]{16}\Z")
_FINGERPRINT_RE = re.compile(r"^sha256:[0-9a-f]{64}\Z")
_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_WHITESPACE_RE = re.compile(r"\s+")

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
    root_path = _decode_root(root)
    if not os.path.isdir(root_path):
        raise ConflictStoreError(
            "invalid_root",
            "根目录不存在或不是目录：%r" % (root,),
            path=root_path,
        )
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
    derived = normalize(
        os.path.basename(os.path.realpath(root_path)), definition
    )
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
    segments = path.split("/")
    if ".." in segments:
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
    fields = storage["record_fields"]
    _require_exact_fields(record, fields, "record", fail)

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
    case_kinds = definition["operations"]["case"]
    if (
        not isinstance(operation_kind, str)
        or operation_kind not in case_kinds
    ):
        fail(
            "operation.kind 非法：%r（允许：%s）"
            % (operation_kind, ", ".join(case_kinds))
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
        fail(
            "id 与重算不一致：%r != %r" % (record_id, expected_id)
        )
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
    """读取并完整校验 ``<root>/.conflicts.json``（只读，不创建不修改）。

    ``root`` 接受 ``str`` / ``bytes`` / ``os.PathLike``（统一 ``os.fsdecode``）。
    文件存在但不可读（目录、权限等 OSError）按契约归为 ``conflicts_corrupted``。
    """
    definition = definition or load_definition()
    root_path = _decode_root(root)
    if not os.path.isdir(root_path):
        raise ConflictStoreError(
            "invalid_root",
            "根目录不存在或不是目录：%r" % (root,),
            path=root_path,
        )
    root_real = os.path.realpath(root_path)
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
# 原子写与日志成对提交（T003）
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


def _commit_failed(message, path=None, details=None):
    return ConflictStoreError(
        "commit_failed",
        message,
        path=path,
        details=list(details or []),
    )


_LINE_BREAK_CHARS = frozenset("\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029")


def _has_line_break(text):
    return any(char in _LINE_BREAK_CHARS for char in text)


def _row_cells(row):
    """把待追加日志行规范成 5 个单元格；形状不对抛 ``ValueError``。"""
    if isinstance(row, str):
        if _has_line_break(row):
            raise ValueError("变更日志行必须是单行：%r" % (row,))
        stripped = row.strip()
        if not stripped:
            raise ValueError("变更日志行必须是单行：%r" % (row,))
        cells = tables.split_cells(stripped)
        if cells is None or len(cells) != len(CHANGELOG_HEADER):
            raise ValueError(
                "变更日志行必须是 %d 列表格行：%r"
                % (len(CHANGELOG_HEADER), row)
            )
        return tuple(cell.strip() for cell in cells)
    if isinstance(row, (list, tuple)):
        cells = tuple(row)
        if len(cells) != len(CHANGELOG_HEADER):
            raise ValueError(
                "变更日志行必须有 %d 列，得到 %d 列：%r"
                % (len(CHANGELOG_HEADER), len(cells), row)
            )
        for cell in cells:
            if not isinstance(cell, str):
                raise ValueError("变更日志单元格必须是字符串：%r" % (cell,))
            if _has_line_break(cell) or "|" in cell:
                raise ValueError(
                    "变更日志单元格不得含换行或竖线：%r" % (cell,)
                )
        return tuple(cell.strip() for cell in cells)
    raise ValueError("变更日志行必须是字符串或 5 元组：%r" % (row,))


def _load_changelog_template():
    try:
        with open(
            _CHANGELOG_TEMPLATE_PATH, "r", encoding="utf-8-sig", newline=""
        ) as handle:
            return handle.read()
    except OSError as exc:
        raise _commit_failed(
            "读取变更日志模板失败：%s（%s）" % (_CHANGELOG_TEMPLATE_PATH, exc),
            path=_CHANGELOG_TEMPLATE_PATH,
        )


def build_changelog_text(existing_text, row, template_text=None):
    """把 ``row`` 追加到 ``变更日志.md`` 表尾，返回整份文本。

    ``existing_text=None`` 表示文件缺失：用 ``template_text``（缺省读技能
    模板）建表头后追加。已有正文 / 表头 / 历史行逐字不改。
    """
    cells = _row_cells(row)
    if existing_text is None:
        base = (
            _load_changelog_template()
            if template_text is None
            else template_text
        )
    else:
        if not isinstance(existing_text, str):
            raise TypeError("existing_text 必须是 str 或 None")
        base = existing_text
    try:
        return tables.append_row(base, CHANGELOG_HEADER, cells)
    except tables.TableError as exc:
        raise _commit_failed(
            "追加变更日志失败：%s" % exc, path=CHANGELOG_FILENAME
        )


def _existing_bytes(path):
    """读文件原始字节；不存在返回 ``None``；其它读失败抛 ``commit_failed``。"""
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise _commit_failed(
            "读取 %s 失败：%s" % (path, exc), path=path
        )


def _stage_temp(path, data_bytes):
    """在目标同目录写临时文件并 fsync；返回临时文件路径。"""
    directory = os.path.dirname(path)
    basename = os.path.basename(path)
    prefix = (basename + ".") if basename.startswith(".") else ("." + basename + ".")
    descriptor, temporary = tempfile.mkstemp(
        prefix=prefix,
        suffix=".tmp",
        dir=directory,
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data_bytes)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    return temporary


def _write_bytes_direct(path, data_bytes):
    """回滚用：直接覆写旧字节并 fsync（不依赖 ``os.replace``）。"""
    with open(path, "wb") as handle:
        handle.write(data_bytes)
        handle.flush()
        os.fsync(handle.fileno())


def _restore_file(path, old_bytes):
    if old_bytes is None:
        if os.path.lexists(path):
            os.unlink(path)
        return
    try:
        with open(path, "rb") as handle:
            current = handle.read()
    except OSError:
        current = None
    if current == old_bytes:
        return
    _write_bytes_direct(path, old_bytes)


def _commit_files(entries):
    """成对/单文件提交：先备齐全部临时文件，再逐个替换；失败回滚旧字节。

    ``entries`` 为 ``[(path, old_bytes_or_None, new_bytes), ...]``。
    """
    staged = []
    current_path = None
    try:
        for path, old_bytes, new_bytes in entries:
            current_path = path
            temporary = _stage_temp(path, new_bytes)
            staged.append([path, old_bytes, temporary])
    except BaseException as exc:
        for entry in staged:
            if entry[2] is not None:
                try:
                    os.unlink(entry[2])
                except OSError:
                    pass
        if isinstance(exc, ConflictStoreError):
            raise
        raise _commit_failed(
            "提交失败：准备临时文件出错（%s）" % exc,
            path=current_path,
            details=[str(exc)],
        ) from exc

    try:
        for entry in staged:
            current_path = entry[0]
            os.replace(entry[2], entry[0])
            entry[2] = None
    except BaseException as exc:
        for entry in staged:
            if entry[2] is not None:
                try:
                    os.unlink(entry[2])
                except OSError:
                    pass
        rollback_errors = []
        for path, old_bytes, _ in reversed(staged):
            try:
                _restore_file(path, old_bytes)
            except OSError as rollback_exc:
                rollback_errors.append("%s: %s" % (path, rollback_exc))
        if rollback_errors:
            message = "提交失败且回滚未完成：%s；%s" % (
                exc,
                "；".join(rollback_errors),
            )
        else:
            message = "提交失败，已回滚到原文件：%s" % exc
        raise _commit_failed(
            message,
            path=current_path,
            details=[str(exc)] + rollback_errors,
        ) from exc


def _result(dry_run, json_path, log_path, file_created, json_text, log_text):
    return {
        "dry_run": bool(dry_run),
        "written": not dry_run,
        "file_created": bool(file_created) and not dry_run,
        "conflicts_path": json_path,
        "changelog_path": log_path,
        "conflicts_text": json_text,
        "changelog_text": log_text,
    }


def _prepare_conflict_write(root, data, project, definition):
    requested = _clean_requested_project(project)
    existing = read_conflict_file(
        root, project=requested, definition=definition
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
    new_text = _render_conflict_file(new_file)
    old_json_bytes = (
        _existing_bytes(json_path) if existing.exists else None
    )
    if existing.exists and old_json_bytes is None:
        raise _commit_failed(
            "提交前 .conflicts.json 消失：%s" % json_path, path=json_path
        )
    return existing, json_path, new_text, old_json_bytes


def write_conflict_file(
    root, data, *, project=None, definition=None, dry_run=False
):
    """单文件原子写 ``.conflicts.json``；损坏旧文件拒绝覆盖且零写入。"""
    definition = definition or load_definition()
    existing, json_path, new_text, old_json_bytes = _prepare_conflict_write(
        root, data, project, definition
    )
    result = _result(
        dry_run, json_path, None, not existing.exists, new_text, None
    )
    if dry_run:
        return result
    _commit_files([(json_path, old_json_bytes, new_text.encode("utf-8"))])
    return result


def commit_conflict_with_log_rows(
    root,
    data,
    changelog_rows,
    *,
    project=None,
    definition=None,
    dry_run=False
):
    """``.conflicts.json`` 与多行 ``变更日志.md`` 一次成对提交。"""
    definition = definition or load_definition()
    if changelog_rows is None:
        raise ValueError("changelog_rows 不能为空")
    rows = list(changelog_rows)
    if not rows:
        raise ValueError("changelog_rows 不能为空")
    existing, json_path, new_json_text, old_json_bytes = (
        _prepare_conflict_write(root, data, project, definition)
    )
    root_real = os.path.realpath(_decode_root(root))
    log_path = os.path.join(root_real, CHANGELOG_FILENAME)
    old_log_bytes = _existing_bytes(log_path)
    if old_log_bytes is None:
        old_log_text = None
        had_bom = False
    else:
        had_bom = old_log_bytes.startswith(codecs.BOM_UTF8)
        try:
            old_log_text = old_log_bytes.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise _commit_failed(
                "变更日志.md 不是合法 UTF-8：%s" % exc, path=log_path
            ) from exc
    new_log_text = old_log_text
    for changelog_row in rows:
        new_log_text = build_changelog_text(new_log_text, changelog_row)
    new_log_bytes = new_log_text.encode("utf-8")
    if had_bom:
        new_log_bytes = codecs.BOM_UTF8 + new_log_bytes
    result = _result(
        dry_run,
        json_path,
        log_path,
        not existing.exists,
        new_json_text,
        new_log_text,
    )
    if dry_run:
        return result
    _commit_files(
        [
            (json_path, old_json_bytes, new_json_text.encode("utf-8")),
            (log_path, old_log_bytes, new_log_bytes),
        ]
    )
    return result


def commit_conflict_with_log(
    root, data, changelog_row, *, project=None, definition=None, dry_run=False
):
    """``.conflicts.json`` 与 ``变更日志.md`` 成对提交；失败两文件回滚。"""
    if changelog_row is None:
        raise ValueError("changelog_row 不能为空")
    return commit_conflict_with_log_rows(
        root,
        data,
        [changelog_row],
        project=project,
        definition=definition,
        dry_run=dry_run,
    )

