"""两阶段日志 ``.kb-journal.json``（T004，FR-021）。

断言对象是 journal 的契约行为（data-model §10），不是实现细节：

- ``prepare``：version 1 / state=``prepared`` / ISO+08:00 / 条目校验 /
  序列化超过 5MB 报 ``journal_too_large``；
- ``apply``：按 entries 顺序写（临时文件 + replace）、move、delete；任一步异常
  ⇒ **逆序**回滚、删除 journal、抛 ``commit_failed`` 并带原始异常信息；
- ``recover``：无 journal 不做任何事；``prepared`` 回滚后删除；``applied``
  只删 journal；无法解析 / 未知状态 ⇒ ``journal_unrecoverable`` 且原文件不动；
- 写 / 移动 / 删除三类条目的回滚都能还原到操作前。
"""

import base64
import hashlib
import json
import os
import shutil
import tempfile
import unittest
import unittest.mock

from scripts.lib import constants, fsops, journal

JOURNAL_NAME = ".kb-journal.json"
CREATED_AT = "2026-12-06T16:02:00+08:00"


def _b64(data):
    return base64.b64encode(data).decode("ascii")


def _sha(data):
    return hashlib.sha256(data).hexdigest()


class JournalTestCase(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="pwk-journal-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def abspath(self, rel):
        return os.path.join(self.root, *rel.split("/"))

    def write(self, rel, data):
        path = self.abspath(rel)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)

    def read(self, rel):
        with open(self.abspath(rel), "rb") as handle:
            return handle.read()

    def exists(self, rel):
        return os.path.exists(self.abspath(rel))

    def journal_path(self):
        return os.path.join(self.root, JOURNAL_NAME)

    def assert_no_journal(self):
        self.assertFalse(
            os.path.exists(self.journal_path()), "journal 应已删除"
        )

    def write_journal(self, payload):
        fsops.atomic_write(
            self.journal_path(),
            json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        )

    def read_journal_bytes(self):
        with open(self.journal_path(), "rb") as handle:
            return handle.read()

    def write_entry(self, path, new, old=None):
        return {
            "kind": "write",
            "path": path,
            "old_sha256": _sha(old) if old is not None else None,
            "old_content_b64": _b64(old) if old is not None else None,
            "new_sha256": _sha(new),
            "new_content_b64": _b64(new),
        }

    def delete_entry(self, path, old):
        return {
            "kind": "delete",
            "path": path,
            "old_sha256": _sha(old),
            "old_content_b64": _b64(old),
        }

    def move_entry(self, move_from, move_to, old):
        return {
            "kind": "move",
            "move_from": move_from,
            "move_to": move_to,
            "old_sha256": _sha(old),
        }

    def flaky_apply(self, fail_on):
        """把 ``journal._apply_entry`` 换成第 ``fail_on`` 次调用抛异常的版本。"""
        calls = {"count": 0}
        real = journal._apply_entry

        def flaky(root, entry):
            calls["count"] += 1
            if calls["count"] == fail_on:
                raise RuntimeError("injected failure")
            return real(root, entry)

        return unittest.mock.patch.object(
            journal, "_apply_entry", side_effect=flaky
        )


class PrepareTest(JournalTestCase):
    def test_fr021_prepare_writes_prepared_journal_schema(self):
        entry = self.write_entry("wiki/sources/a.md", b"hello")
        returned = journal.prepare(self.root, "compile", [entry])
        self.assertEqual(1, returned["version"])
        self.assertEqual("prepared", returned["state"])
        self.assertEqual("compile", returned["op"])
        self.assertRegex(
            returned["created_at"],
            r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$",
        )
        stored = json.loads(self.read_journal_bytes().decode("utf-8"))
        self.assertEqual(returned, stored)
        self.assertEqual([entry], stored["entries"])

    def test_fr021_prepare_rejects_journal_over_5mb(self):
        content = b"x" * constants.JOURNAL_MAX_BYTES
        entry = self.write_entry("wiki/sources/big.md", content)
        with self.assertRaises(journal.JournalError) as caught:
            journal.prepare(self.root, "compile", [entry])
        self.assertEqual("journal_too_large", caught.exception.code)
        self.assert_no_journal()

    def test_fr021_prepare_rejects_path_outside_root(self):
        with self.assertRaises(journal.JournalError) as caught:
            journal.prepare(
                self.root, "compile", [self.write_entry("../escape.md", b"x")]
            )
        self.assertEqual("path_outside_root", caught.exception.code)
        self.assertIn("../escape.md", str(caught.exception))
        self.assert_no_journal()

    def test_fr021_prepare_rejects_absolute_path_as_invalid(self):
        # 绝对路径即使落在根内也违反「路径一律项目相对」，码为 journal_invalid。
        path = os.path.join(self.root, "absolute.md")
        with self.assertRaises(journal.JournalError) as caught:
            journal.prepare(self.root, "compile", [self.write_entry(path, b"x")])
        self.assertEqual("journal_invalid", caught.exception.code)
        self.assert_no_journal()

    def test_fr_021_prepare_rejects_move_target_that_already_exists(self):
        """move 目标已存在 ⇒ journal_invalid（target_exists），零写入。"""
        self.write("工作区/a.docx", b"A")
        self.write("raw/documents/方案计划/a.docx", b"existing")
        entry = self.move_entry(
            "工作区/a.docx", "raw/documents/方案计划/a.docx", b"A"
        )
        with self.assertRaises(journal.JournalError) as caught:
            journal.prepare(self.root, "archive", [entry])
        self.assertEqual("journal_invalid", caught.exception.code)
        self.assertIn("target_exists", str(caught.exception))
        self.assert_no_journal()
        self.assertEqual(b"A", self.read("工作区/a.docx"))
        self.assertEqual(
            b"existing", self.read("raw/documents/方案计划/a.docx")
        )


class ApplyTest(JournalTestCase):
    def test_fr_011_fr_021_apply_overwrite_with_injected_exception_leaves_no_half_state(self):
        """FR-011: 台账 / 索引写入原子化，中途失败不留半状态。"""
        self.write("台账.tsv", b"old")
        entries = [
            self.write_entry("wiki/sources/new.md", b"created"),
            self.write_entry("台账.tsv", b"new", old=b"old"),
        ]
        journal.prepare(self.root, "compile", entries)

        with self.flaky_apply(fail_on=2):
            with self.assertRaises(journal.JournalError) as caught:
                journal.apply(self.root)

        self.assertEqual("commit_failed", caught.exception.code)
        self.assertIn("injected failure", str(caught.exception))
        self.assertFalse(
            self.exists("wiki/sources/new.md"), "新建文件应被删除"
        )
        self.assertEqual(b"old", self.read("台账.tsv"), "旧内容应恢复")
        self.assert_no_journal()

    def test_fr_021_apply_rechecks_move_target_and_does_not_overwrite(self):
        """prepare 后目标被抢注：apply 报 commit_failed、不覆盖、源文件仍在。"""
        self.write("工作区/a.docx", b"A")
        entry = self.move_entry(
            "工作区/a.docx", "raw/documents/方案计划/a.docx", b"A"
        )
        journal.prepare(self.root, "archive", [entry])
        # prepare 与 apply 之间，另一个进程创建了同名目标。
        self.write("raw/documents/方案计划/a.docx", b"intruder")

        with self.assertRaises(journal.JournalError) as caught:
            journal.apply(self.root)
        self.assertEqual("commit_failed", caught.exception.code)
        self.assertIn("target_exists", str(caught.exception))
        self.assert_no_journal()
        self.assertTrue(self.exists("工作区/a.docx"))
        self.assertEqual(b"A", self.read("工作区/a.docx"))
        self.assertEqual(
            b"intruder", self.read("raw/documents/方案计划/a.docx")
        )

    def test_fr021_apply_rolls_back_move_and_delete(self):
        self.write("工作区/a.docx", b"A")
        self.write("raw/gone.txt", b"G")
        entries = [
            self.write_entry("wiki/sources/new.md", b"created"),
            self.move_entry("工作区/a.docx", "raw/documents/方案计划/a.docx", b"A"),
            self.delete_entry("raw/gone.txt", b"G"),
            self.write_entry("wiki/sources/boom.md", b"boom"),
        ]
        journal.prepare(self.root, "archive", entries)

        with self.flaky_apply(fail_on=4):
            with self.assertRaises(journal.JournalError) as caught:
                journal.apply(self.root)
        self.assertEqual("commit_failed", caught.exception.code)

        self.assertFalse(self.exists("wiki/sources/new.md"))
        self.assertEqual(b"A", self.read("工作区/a.docx"))
        self.assertFalse(self.exists("raw/documents/方案计划/a.docx"))
        self.assertEqual(b"G", self.read("raw/gone.txt"))
        self.assertFalse(self.exists("wiki/sources/boom.md"))
        self.assert_no_journal()

    def test_fr021_incomplete_rollback_keeps_prepared_journal(self):
        # 第一条覆盖已有二进制：old_sha256 非空但 old_content_b64=null，无法回滚；
        # 第二条 apply 时注入失败。回滚不完整 ⇒ 保留 prepared journal 供 recover 重试。
        self.write("raw/blob.bin", b"binary-old")
        entries = [
            {
                "kind": "write",
                "path": "raw/blob.bin",
                "old_sha256": _sha(b"binary-old"),
                "old_content_b64": None,
                "new_sha256": _sha(b"new"),
                "new_content_b64": _b64(b"new"),
            },
            self.write_entry("wiki/sources/boom.md", b"boom"),
        ]
        journal.prepare(self.root, "compile", entries)

        real = journal._apply_entry

        def flaky(root, entry):
            if entry.get("path") == "wiki/sources/boom.md":
                raise RuntimeError("injected failure")
            return real(root, entry)

        with unittest.mock.patch.object(
            journal, "_apply_entry", side_effect=flaky
        ):
            with self.assertRaises(journal.JournalError) as caught:
                journal.apply(self.root)

        self.assertEqual("journal_unrecoverable", caught.exception.code)
        self.assertIn("injected failure", str(caught.exception))
        self.assertIn("无法恢复", str(caught.exception))
        self.assertTrue(
            os.path.exists(self.journal_path()), "回滚不完整时 journal 必须保留"
        )
        stored = json.loads(self.read_journal_bytes().decode("utf-8"))
        self.assertEqual("prepared", stored["state"])
        self.assertEqual(b"new", self.read("raw/blob.bin"))

    def test_fr021_rollback_is_reverse_order(self):
        # 同一路径连续两次写：逆序回滚应回到最初内容；正序会停在中间版本。
        self.write("台账.tsv", b"one")
        entries = [
            self.write_entry("台账.tsv", b"two", old=b"one"),
            self.write_entry("台账.tsv", b"three", old=b"two"),
            self.write_entry("wiki/sources/boom.md", b"boom"),
        ]
        journal.prepare(self.root, "compile", entries)

        with self.flaky_apply(fail_on=3):
            with self.assertRaises(journal.JournalError) as caught:
                journal.apply(self.root)
        self.assertEqual("commit_failed", caught.exception.code)
        self.assertEqual(b"one", self.read("台账.tsv"))
        self.assert_no_journal()

    def test_fr021_apply_success_removes_journal(self):
        self.write("raw/a.txt", b"A")
        entries = [
            self.write_entry("wiki/sources/new.md", b"created"),
            self.move_entry("raw/a.txt", "raw/b.txt", b"A"),
        ]
        journal.prepare(self.root, "compile", entries)
        journal.apply(self.root)

        self.assertEqual(b"created", self.read("wiki/sources/new.md"))
        self.assertFalse(self.exists("raw/a.txt"))
        self.assertEqual(b"A", self.read("raw/b.txt"))
        self.assert_no_journal()

    def test_fr021_commit_applies_and_removes_journal(self):
        journal.commit(
            self.root, "compile", [self.write_entry("wiki/sources/c.md", b"c")]
        )
        self.assertEqual(b"c", self.read("wiki/sources/c.md"))
        self.assert_no_journal()


class RecoverTest(JournalTestCase):
    def test_fr021_recover_rolls_back_prepared_journal(self):
        self.write("台账.tsv", b"old")
        self.write("raw/a.txt", b"A")
        self.write("raw/gone.txt", b"G")
        payload = {
            "version": 1,
            "state": "prepared",
            "op": "compile",
            "created_at": CREATED_AT,
            "entries": [
                self.write_entry("台账.tsv", b"new", old=b"old"),
                self.write_entry("wiki/sources/new.md", b"created"),
                self.move_entry("raw/a.txt", "raw/b.txt", b"A"),
                self.delete_entry("raw/gone.txt", b"G"),
            ],
        }
        self.write_journal(payload)
        # 模拟日志写完、条目已应用到盘上的中间状态。
        self.write("台账.tsv", b"new")
        self.write("wiki/sources/new.md", b"created")
        os.replace(self.abspath("raw/a.txt"), self.abspath("raw/b.txt"))
        os.unlink(self.abspath("raw/gone.txt"))

        journal.recover(self.root)

        self.assertEqual(b"old", self.read("台账.tsv"))
        self.assertFalse(self.exists("wiki/sources/new.md"))
        self.assertEqual(b"A", self.read("raw/a.txt"))
        self.assertFalse(self.exists("raw/b.txt"))
        self.assertEqual(b"G", self.read("raw/gone.txt"))
        self.assert_no_journal()

    def test_fr021_recover_applied_deletes_journal_only(self):
        self.write("wiki/sources/kept.md", b"kept")
        payload = {
            "version": 1,
            "state": "applied",
            "op": "compile",
            "created_at": CREATED_AT,
            "entries": [self.write_entry("wiki/sources/kept.md", b"kept")],
        }
        self.write_journal(payload)

        journal.recover(self.root)

        self.assert_no_journal()
        self.assertEqual(b"kept", self.read("wiki/sources/kept.md"))

    def test_fr021_recover_without_journal_is_noop(self):
        journal.recover(self.root)
        self.assert_no_journal()

    def test_fr021_recover_unparsable_preserves_file(self):
        raw = b"{not-json"
        fsops.atomic_write(self.journal_path(), raw)
        with self.assertRaises(journal.JournalError) as caught:
            journal.recover(self.root)
        self.assertEqual("journal_unrecoverable", caught.exception.code)
        self.assertEqual(raw, self.read_journal_bytes(), "文件必须原样保留")

    def test_fr021_recover_unknown_journal_preserves_file(self):
        cases = (
            {"version": 2, "state": "prepared", "entries": []},
            {"version": 1, "state": "weird", "entries": []},
        )
        for payload in cases:
            with self.subTest(payload=payload):
                self.write_journal(payload)
                before = self.read_journal_bytes()
                with self.assertRaises(journal.JournalError) as caught:
                    journal.recover(self.root)
                self.assertEqual("journal_unrecoverable", caught.exception.code)
                self.assertEqual(before, self.read_journal_bytes())


if __name__ == "__main__":
    unittest.main()
