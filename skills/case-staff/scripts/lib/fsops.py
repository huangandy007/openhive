"""文件原语：整份原子写。

从 ``digest._atomic_write`` 下沉而来（research R7），供收官脚本与看板生成共用：
先写同目录临时文件并 ``fsync``，再 ``os.replace`` 原子替换目标；任何异常都先删掉
临时文件再原样抛出，目标旧内容保持不变。

临时文件前缀按目标文件名生成（``"." + basename + "."``），便于从残留定位来源。
只依赖 Python 标准库。
"""

import io
import os
import tempfile


def realpath_within(root, path):
    """``path`` 解析链接后是否等于或位于 ``root`` 内（realpath 口径，宁严勿宽）。

    字符串判据（``..`` / 盘符）看不到链接，写盘前一律以本函数兜底。
    """
    root_real = os.path.normcase(os.path.realpath(root))
    path_real = os.path.normcase(os.path.realpath(path))
    if path_real == root_real:
        return True
    try:
        return os.path.commonpath([root_real, path_real]) == root_real
    except ValueError:  # 不同盘符
        return False


def realpath_relative(root, path):
    """把 ``path`` 解析后表示为相对 ``root`` 的 ``/`` 分隔路径；越出根返回 ``None``。

    等于根的路径返回空串。判定沿用 :func:`realpath_within` 的同一前提
    （``#002-06``：越界判据只留一处）。
    """
    if not realpath_within(root, path):
        return None
    root_real = os.path.realpath(root)
    path_real = os.path.realpath(path)
    if os.path.normcase(path_real) == os.path.normcase(root_real):
        return ""
    return os.path.relpath(path_real, root_real).replace(os.sep, "/")


def atomic_write(path, text):
    """把 ``text`` 以 UTF-8 整份原子写入 ``path``。

    ``path`` 为目标绝对路径，``text`` 为 ``str``；返回 ``None``。
    写入失败时临时文件已清理，异常原样抛出。
    """
    directory = os.path.dirname(path)
    descriptor, temporary = tempfile.mkstemp(
        prefix="." + os.path.basename(path) + ".", suffix=".tmp", dir=directory
    )
    try:
        with io.open(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
