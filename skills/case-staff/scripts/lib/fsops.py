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
