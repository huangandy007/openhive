"""两阶段日志 ``.kb-journal.json``（data-model §10，FR-021）。

提交分两步：

1. :func:`prepare` 把本次操作的全部条目写成 ``state="prepared"`` 的 journal
   （原子写；序列化超过 5MB 报 ``journal_too_large``）；
2. :func:`apply` 按顺序落盘（write：临时文件 + ``os.replace``；move：
   ``os.replace``；delete：``os.unlink``），每步 ``fsync``。全部成功改
   ``state="applied"`` 后删除 journal；任一步异常则**逆序**回滚（恢复旧内容 /
   移回原位 / 删除新建文件）。回滚完整 ⇒ 删除 journal 并抛 ``commit_failed``；
   回滚不完整 ⇒ 保留 ``prepared`` journal 并抛 ``journal_unrecoverable``。

:func:`recover` 在每个脚本启动时调用：``prepared`` 回滚，``applied`` 只删
journal，无法解析 / 版本或状态未知 ⇒ ``journal_unrecoverable`` 且原文件不动。

所有路径都经 :func:`fsops.resolve_within` 做 realpath 越界检查；只依赖标准库。
"""

import base64
import datetime
import hashlib
import json
import os
import re

from . import constants, fsops

JOURNAL_NAME = ".kb-journal.json"
JOURNAL_VERSION = 1
STATES = ("prepared", "applied")
TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%S+08:00"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

_ENTRY_REQUIRED = {
    "write": (
        "kind",
        "path",
        "old_sha256",
        "old_content_b64",
        "new_sha256",
        "new_content_b64",
    ),
    "move": ("kind", "move_from", "move_to", "old_sha256"),
    "delete": ("kind", "path", "old_sha256", "old_content_b64"),
}


class JournalError(ValueError):
    """journal 读写/提交失败；``code`` 对应 contracts/skill-cli.md §0.4。"""

    def __init__(self, code, message):
        super().__init__("%s: %s" % (code, message))
        self.code = code
        self.message = message


def _invalid(message):
    return JournalError("journal_invalid", message)


def _unrecoverable(message):
    return JournalError("journal_unrecoverable", message)


def _timestamp():
    zone = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(zone).strftime(TIMESTAMP_FORMAT)


def _journal_path(root):
    return fsops.resolve_within(root, JOURNAL_NAME)


def _entry_path(root, relative, field):
    if not isinstance(relative, str) or not relative:
        raise _invalid("%s 必须是非空字符串" % field)
    if os.path.isabs(relative):
        raise _invalid("%s 必须是项目相对路径：%r" % (field, relative))
    try:
        return fsops.resolve_within(root, relative)
    except fsops.OutsideRoot:
        raise JournalError(
            "path_outside_root",
            "%s 解析后越出项目根：%r" % (field, relative),
        )


def _check_sha(entry, field, nullable):
    value = entry[field]
    if value is None:
        if not nullable:
            raise _invalid("%s 不能为空" % field)
        return
    if not isinstance(value, str) or _SHA256_RE.fullmatch(value) is None:
        raise _invalid("%s 必须是 64 位小写十六进制：%r" % (field, value))


def _check_b64(entry, field, nullable):
    value = entry[field]
    if value is None:
        if not nullable:
            raise _invalid("%s 不能为空" % field)
        return
    if not isinstance(value, str):
        raise _invalid("%s 必须是 base64 字符串" % field)
    try:
        base64.b64decode(value, validate=True)
    except Exception as error:  # binascii.Error / ValueError
        raise _invalid("%s 不是合法 base64：%s" % (field, error))


def _validate_entry(root, entry, check_move_target=True):
    """校验一条 journal 条目并返回副本；不合法抛 ``journal_invalid``。

    ``check_move_target`` 只在 ``prepare`` 时开启：move 的目标必须尚不存在，
    否则拒绝提交（不覆盖既有文件）。``apply`` / ``recover`` 重读 journal 时关掉
    ——此时目标存在可能正是崩溃前已完成的移动，交给 apply 的 TOCTOU 检查或
    回滚逻辑处理。
    """
    if not isinstance(entry, dict):
        raise _invalid("条目必须是对象：%r" % (entry,))
    kind = entry.get("kind")
    if kind not in _ENTRY_REQUIRED:
        raise _invalid("未知条目 kind：%r" % (kind,))
    required = _ENTRY_REQUIRED[kind]
    missing = [field for field in required if field not in entry]
    extra = [field for field in entry if field not in required]
    if missing or extra:
        raise _invalid("条目 %s 字段不符：缺 %r，多 %r" % (kind, missing, extra))
    if kind == "write":
        _entry_path(root, entry["path"], "path")
        _check_sha(entry, "old_sha256", nullable=True)
        _check_b64(entry, "old_content_b64", nullable=True)
        _check_sha(entry, "new_sha256", nullable=False)
        _check_b64(entry, "new_content_b64", nullable=False)
    elif kind == "move":
        _entry_path(root, entry["move_from"], "move_from")
        target = _entry_path(root, entry["move_to"], "move_to")
        if check_move_target and os.path.lexists(target):
            raise _invalid(
                "move 目标已存在（target_exists）：%r" % entry["move_to"]
            )
        _check_sha(entry, "old_sha256", nullable=False)
    else:  # delete
        _entry_path(root, entry["path"], "path")
        _check_sha(entry, "old_sha256", nullable=True)
        _check_b64(entry, "old_content_b64", nullable=True)
    return dict(entry)


def _decode(value):
    if value is None:
        return None
    return base64.b64decode(value, validate=True)


def _fsync_file(path):
    # Windows 的 FlushFileBuffers 需要可写句柄，O_RDONLY 会报 EBADF。
    descriptor = os.open(path, os.O_RDWR)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _fsync_dir(path):
    # Windows 不允许以只读方式打开目录；目录 fsync 是 POSIX 的加强项。
    try:
        descriptor = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(descriptor)
    except OSError:
        pass
    finally:
        os.close(descriptor)


def _write_bytes(path, data):
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    fsops.atomic_write(path, data)
    _fsync_file(path)


def _unlink_if_exists(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        return
    _fsync_dir(os.path.dirname(path))


def prepare(root, op, entries):
    """校验条目并原子写入 ``prepared`` journal；超 5MB 报 ``journal_too_large``。"""
    if not isinstance(op, str) or not op:
        raise _invalid("op 必须是非空字符串")
    if not isinstance(entries, list):
        raise _invalid("entries 必须是列表")
    checked = [_validate_entry(root, entry) for entry in entries]
    payload = {
        "version": JOURNAL_VERSION,
        "state": "prepared",
        "op": op,
        "created_at": _timestamp(),
        "entries": checked,
    }
    data = json.dumps(
        payload, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    if len(data) > constants.JOURNAL_MAX_BYTES:
        raise JournalError(
            "journal_too_large",
            "journal 序列化 %d 字节，超过上限 %d"
            % (len(data), constants.JOURNAL_MAX_BYTES),
        )
    fsops.atomic_write(_journal_path(root), data)
    return payload


def _apply_entry(root, entry):
    kind = entry["kind"]
    if kind == "write":
        _write_bytes(
            _entry_path(root, entry["path"], "path"),
            _decode(entry["new_content_b64"]),
        )
    elif kind == "move":
        source = _entry_path(root, entry["move_from"], "move_from")
        target = _entry_path(root, entry["move_to"], "move_to")
        directory = os.path.dirname(target)
        if directory:
            os.makedirs(directory, exist_ok=True)
        os.replace(source, target)
        _fsync_file(target)
    else:  # delete
        target = _entry_path(root, entry["path"], "path")
        os.unlink(target)
        _fsync_dir(os.path.dirname(target))


def _rollback_entry(root, entry):
    kind = entry["kind"]
    if kind == "write":
        target = _entry_path(root, entry["path"], "path")
        old = _decode(entry["old_content_b64"])
        if old is not None:
            _write_bytes(target, old)
        elif entry["old_sha256"] is not None:
            raise RuntimeError(
                "write %r 有 old_sha256 但缺 old_content_b64，无法恢复旧内容"
                % entry["path"]
            )
        else:
            _unlink_if_exists(target)
    elif kind == "move":
        source = _entry_path(root, entry["move_from"], "move_from")
        target = _entry_path(root, entry["move_to"], "move_to")
        if os.path.exists(source):
            return  # 源仍在 ⇒ 移动未发生（含 TOCTOU 目标被抢注）
        directory = os.path.dirname(source)
        if directory:
            os.makedirs(directory, exist_ok=True)
        os.replace(target, source)
        _fsync_file(source)
    else:  # delete
        target = _entry_path(root, entry["path"], "path")
        old = _decode(entry["old_content_b64"])
        if old is not None:
            _write_bytes(target, old)
        elif os.path.exists(target):
            return  # 删除未发生
        elif entry["old_sha256"] is not None:
            raise RuntimeError(
                "delete %r 有 old_sha256 但缺 old_content_b64，无法恢复"
                % entry["path"]
            )


def _rollback(root, entries):
    errors = []
    for entry in reversed(entries):
        try:
            _rollback_entry(root, entry)
        except Exception as error:  # 单条失败不阻止继续回滚
            errors.append("%s: %s" % (entry.get("kind"), error))
    return errors


def _read_journal(root):
    """读取并做顶层校验；无文件返回 None，坏文件抛 ``journal_unrecoverable``。"""
    path = _journal_path(root)
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        return None
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise _unrecoverable("无法解析 %s：%s" % (JOURNAL_NAME, error))
    if not isinstance(payload, dict):
        raise _unrecoverable("%s 顶层必须是对象" % JOURNAL_NAME)
    if payload.get("version") != JOURNAL_VERSION:
        raise _unrecoverable(
            "不支持的 journal 版本：%r" % (payload.get("version"),)
        )
    if payload.get("state") not in STATES:
        raise _unrecoverable("未知 journal 状态：%r" % (payload.get("state"),))
    if not isinstance(payload.get("entries"), list):
        raise _unrecoverable("journal entries 必须是列表")
    return payload


def _checked_entries(root, payload, check_move_target=False):
    try:
        return [
            _validate_entry(root, entry, check_move_target=check_move_target)
            for entry in payload["entries"]
        ]
    except JournalError as error:
        raise _unrecoverable("journal 条目不合法：%s" % error)


def _delete_journal(root):
    _unlink_if_exists(_journal_path(root))


def apply(root):
    """应用 ``prepared`` journal；异常 ⇒ 逆序回滚。

    回滚完整：删 journal、报 ``commit_failed``（已回滚）；
    回滚不完整：保留 ``prepared`` journal（供下次 ``recover`` 重试）、报
    ``journal_unrecoverable``，message 同时带原始异常与回滚错误。
    """
    payload = _read_journal(root)
    if payload is None:
        raise JournalError("commit_failed", "找不到 %s" % JOURNAL_NAME)
    if payload["state"] != "prepared":
        raise _unrecoverable(
            "apply 只接受 prepared journal，实际 %r" % payload["state"]
        )
    entries = _checked_entries(root, payload)
    for index, entry in enumerate(entries):
        try:
            if entry["kind"] == "move":
                target = _entry_path(root, entry["move_to"], "move_to")
                if os.path.lexists(target):
                    # prepare 与 apply 之间目标被抢注：不覆盖，走回滚。
                    raise RuntimeError(
                        "move 目标已存在（target_exists）：%r"
                        % entry["move_to"]
                    )
            _apply_entry(root, entry)
        except Exception as error:
            rollback_errors = _rollback(root, entries[: index + 1])
            if rollback_errors:
                # 盘上可能残留半状态：保留 prepared journal，让 recover 重试。
                raise _unrecoverable(
                    "原始异常：%s；回滚失败：%s"
                    % (error, " | ".join(rollback_errors))
                ) from error
            _delete_journal(root)
            raise JournalError("commit_failed", str(error)) from error

    payload["state"] = "applied"
    payload["entries"] = entries
    fsops.atomic_write(
        _journal_path(root),
        json.dumps(
            payload, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8"),
    )
    _delete_journal(root)
    return payload


def recover(root):
    """启动恢复：``prepared`` 回滚，``applied`` 只删；坏 journal 保留并报错。"""
    payload = _read_journal(root)
    if payload is None:
        return None
    if payload["state"] == "applied":
        _delete_journal(root)
        return None
    entries = _checked_entries(root, payload)
    errors = _rollback(root, entries)
    if errors:
        raise _unrecoverable("回滚失败：" + " | ".join(errors))
    _delete_journal(root)
    return None


def commit(root, op, entries):
    """``prepare`` + ``apply`` 的便捷入口。

    回滚完整时 apply 已删 journal；回滚不完整时保留 prepared journal 供 recover。
    """
    prepare(root, op, entries)
    return apply(root)


def write_entry(root, relative, data):
    """把「整份写 ``relative``」构造成 journal write 条目（读旧内容做回滚备份）。"""
    target = _entry_path(root, relative, "path")
    try:
        with open(target, "rb") as handle:
            old = handle.read()
    except FileNotFoundError:
        old = None
    return {
        "kind": "write",
        "path": relative,
        "old_sha256": hashlib.sha256(old).hexdigest() if old is not None else None,
        "old_content_b64": base64.b64encode(old).decode("ascii")
        if old is not None
        else None,
        "new_sha256": hashlib.sha256(data).hexdigest(),
        "new_content_b64": base64.b64encode(data).decode("ascii"),
    }
