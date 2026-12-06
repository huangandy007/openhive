"""文件原语：项目根内的路径解析与整份原子写。

- :func:`resolve_within` 先用 ``realpath`` 消掉 ``..``、符号链接与 junction，
  再判断结果是否仍在根内；越界抛 :class:`OutsideRoot`（口径宁严勿宽）。
- :func:`atomic_write` 先写同目录临时文件并 ``fsync``，再 ``os.replace`` 原子替换；
  任何异常都先删掉临时文件再原样抛出，目标旧内容保持不变。

只依赖 Python 标准库。
"""

import os
import tempfile


class OutsideRoot(ValueError):
    """路径解析后越出项目根（对应错误码 ``path_outside_root``）。"""


def _is_within(root_real, path_real):
    root_key = os.path.normcase(root_real)
    path_key = os.path.normcase(path_real)
    if path_key == root_key:
        return True
    try:
        return os.path.commonpath([root_key, path_key]) == root_key
    except ValueError:  # 不同盘符
        return False


def resolve_within(root, path):
    """把 ``path`` 解析成 ``root`` 内的绝对真实路径；越界抛 ``OutsideRoot``。

    ``path`` 可为相对 ``root`` 的路径或绝对路径。判定只看 ``realpath`` 结果，
    因此 ``..``、指向根外的绝对路径、symlink / junction 逃逸都会被拒绝。
    """
    root_real = os.path.realpath(root)
    candidate = path if os.path.isabs(path) else os.path.join(root_real, path)
    resolved = os.path.realpath(candidate)
    if not _is_within(root_real, resolved):
        raise OutsideRoot("path_outside_root: %s" % path)
    return resolved


def atomic_write(path, data):
    """把 ``bytes`` 类型的 ``data`` 原子写入 ``path``。

    ``path`` 为目标绝对路径；写入失败时临时文件已清理，异常原样抛出。
    """
    if not isinstance(data, (bytes, bytearray)):
        raise TypeError("atomic_write 只接受 bytes，收到 %r" % type(data).__name__)
    directory = os.path.dirname(path)
    descriptor, temporary = tempfile.mkstemp(
        prefix="." + os.path.basename(path) + ".", suffix=".tmp", dir=directory
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(bytes(data))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
