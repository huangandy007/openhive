"""``init_kb.py`` 的路径越界护栏（T007，contracts §0.1 / data-model §11）。

重点：``..``、根外绝对路径、指向根外的符号链接祖先都必须在**任何写入之前**
被 ``realpath`` 拦截，且根外不出现任何文件（``LEARNINGS #009-03``）。
"""

import contextlib
import io
import json
import os
import tempfile
import unittest
import unittest.mock

from scripts import init_kb
from scripts.lib import constants, fsops


def _run(argv):
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = init_kb.main(argv)
    payload = stdout.getvalue()
    envelope = json.loads(payload) if payload.strip() else None
    return code, envelope, stderr.getvalue()


def _init(root):
    return _run(["--root", root, "--project-type", "private"])


class ResolveTargetTest(unittest.TestCase):
    def test_parent_traversal_is_refused(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            with self.assertRaises(fsops.OutsideRoot):
                init_kb.resolve_target(root, "../escape.txt")

    def test_absolute_path_outside_root_is_refused(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            outside = os.path.join(tempfile.gettempdir(), "pwk-escape-absolute.txt")
            with self.assertRaises(fsops.OutsideRoot):
                init_kb.resolve_target(root, outside)

    def test_path_inside_root_is_accepted(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            target = init_kb.resolve_target(root, "wiki/sources/note.md")
            self.assertTrue(
                os.path.commonpath([os.path.realpath(root), target])
                == os.path.realpath(root)
            )


class InitEscapeTest(unittest.TestCase):
    def _assert_zero_writes(self, root):
        self.assertEqual([], os.listdir(root), "越界被拒时不得在根内留下任何写入")

    def test_patched_parent_escape_target_is_refused_before_writing(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            parent = os.path.dirname(root)
            outside = os.path.join(parent, "pwk-escape-parent.txt")
            patched = constants.INIT_FILE_TARGETS + ("../pwk-escape-parent.txt",)
            with unittest.mock.patch.object(constants, "INIT_FILE_TARGETS", patched):
                code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("path_outside_root", envelope["code"])
            self.assertFalse(os.path.exists(outside), "根外文件被创建")
            self._assert_zero_writes(root)

    def test_patched_absolute_target_is_refused_before_writing(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            outside = os.path.join(tempfile.gettempdir(), "pwk-escape-abs-target.txt")
            with unittest.mock.patch.object(
                constants, "INIT_FILE_TARGETS", constants.INIT_FILE_TARGETS + (outside,)
            ):
                code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertEqual("path_outside_root", envelope["code"])
            self.assertFalse(os.path.exists(outside), "根外文件被创建")
            self._assert_zero_writes(root)

    def test_escape_target_under_existing_marker_is_refused(self):
        """已建库（exists）时任一目标越界也必须 fail-closed，不能降级为 warning。"""
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            marker = os.path.join(root, ".kb-schema.md")
            original = b"{}\n"
            with open(marker, "wb") as handle:
                handle.write(original)
            outside = tempfile.mkdtemp(prefix="pwk-safety-outside-")
            self.addCleanup(
                lambda: __import__("shutil").rmtree(outside, ignore_errors=True)
            )
            try:
                os.symlink(outside, os.path.join(root, "wiki"), target_is_directory=True)
            except (OSError, NotImplementedError) as error:
                self.skipTest("本机无法创建目录链接：%s" % error)

            code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("path_outside_root", envelope["code"])
            self.assertEqual([], os.listdir(outside), "根外的链接目标被写入")
            with open(marker, "rb") as handle:
                self.assertEqual(original, handle.read())
            self.assertEqual(
                {".kb-schema.md", "wiki"}, set(os.listdir(root)), "越界被拒时不得有任何写入"
            )

    def test_marker_symlink_pointing_outside_is_refused(self):
        """标记路径本身是越界符号链接 ⇒ ``path_outside_root`` 退出 1、零写入。"""
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            outside = tempfile.mkdtemp(prefix="pwk-safety-outside-")
            self.addCleanup(
                lambda: __import__("shutil").rmtree(outside, ignore_errors=True)
            )
            try:
                os.symlink(outside, os.path.join(root, ".kb-schema.md"), target_is_directory=True)
            except (OSError, NotImplementedError) as error:
                self.skipTest("本机无法创建目录链接：%s" % error)

            code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertEqual("path_outside_root", envelope["code"])
            self.assertEqual([], os.listdir(outside), "根外的链接目标被写入")
            self.assertEqual([".kb-schema.md"], os.listdir(root), "越界被拒时不得有任何写入")

    def test_symlinked_ancestor_pointing_outside_is_refused(self):
        with tempfile.TemporaryDirectory(prefix="pwk-safety-") as root:
            outside = tempfile.mkdtemp(prefix="pwk-safety-outside-")
            self.addCleanup(lambda: __import__("shutil").rmtree(outside, ignore_errors=True))
            try:
                os.symlink(outside, os.path.join(root, "wiki"), target_is_directory=True)
            except (OSError, NotImplementedError) as error:
                self.skipTest("本机无法创建目录链接：%s" % error)

            code, envelope, _ = _init(root)
            self.assertEqual(1, code)
            self.assertFalse(envelope["ok"])
            self.assertEqual("path_outside_root", envelope["code"])
            self.assertEqual([], os.listdir(outside), "根外的链接目标被写入")
            self.assertEqual(["wiki"], os.listdir(root), "越界被拒时不得在根内留下写入")


if __name__ == "__main__":
    unittest.main()
