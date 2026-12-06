"""CLI 契约参数化用例：启动闸、journal.recover、错误信封与零写入。

覆盖三块此前成片未测的入口分支（contracts/skill-cli.md §0.2 / §0.5）：

- ``root_missing``：11 个命令行脚本统一 ``exit=1`` + 单行 JSON 信封；
- 启动 ``journal.recover``：除 ``init_kb`` / ``lint_kb`` 外的 9 个脚本恰调用 1 次，
  实参为项目根 realpath；``catalog_query`` / ``validate_step1`` 另有真实回滚用例；
- ``internal_error``（退出 2）与 ``commit_failed``（退出 4）：单行信封、``ok=false``，
  后者台账 / index / log 零写入。

断言对象是 CLI 契约行为，不依赖实现细节；不修改生产代码。
"""

import base64
import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
import unittest.mock

from scripts import (
    archive_doc,
    cache,
    catalog_query,
    create_page,
    delete_doc,
    extract_text,
    init_kb,
    lint_kb,
    rebuild_index,
    register_docs,
    validate_step1,
)
from scripts.lib import constants, fsops, index, journal, tsv

GENERATED_AT = "2026-12-06T09:00:00+08:00"
JOURNAL_NAME = ".kb-journal.json"

ROW_DEFAULTS = {
    "标题": "通知",
    "类型": "简报",
    "来源": "本人撰写",
    "日期": "2026-03-12",
    "文号": "",
    "发文机关": "",
    "业务条线/警种": "",
    "密级": "内部",
    "状态": "草稿",
    "存放位置": "工作区",
    "原文路径": "工作区/2026/通知.md",
    "正文路径": "",
    "摘要页": "",
    "消化状态": "已登记",
    "登记时间": "2026-03-12T09:00:00+08:00",
    "更新时间": "2026-03-12T09:00:00+08:00",
}


def _row(**overrides):
    row = dict(ROW_DEFAULTS)
    row.update(overrides)
    return row


def _run(module, argv):
    """进程内调用 ``main``，返回 ``(exit_code, stdout, stderr)``。"""
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = module.main(list(argv))
    return code, stdout.getvalue(), stderr.getvalue()


class _CliCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-cli-contract-")
        self.root = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        code, text, stderr = _run(
            init_kb, ["--root", self.root, "--project-type", "private"]
        )
        self.assertEqual(0, code, (text, stderr))

    # ---- 路径辅助 ---------------------------------------------------------

    def abspath(self, root, relative):
        return os.path.join(root, *relative.split("/"))

    def write(self, root, relative, data):
        path = self.abspath(root, relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def write_text(self, root, relative, text):
        return self.write(root, relative, text.encode("utf-8"))

    def read(self, root, relative):
        with open(self.abspath(root, relative), "rb") as handle:
            return handle.read()

    def write_ledger(self, root, *rows):
        self.write(root, constants.LEDGER_NAME, tsv.render_rows(list(rows)))
        self.write_text(
            root,
            constants.INDEX_NAME,
            index.render_index(list(rows), generated_at=GENERATED_AT),
        )

    def _fresh_kb(self):
        """每个 subTest 用独立的最小已初始化 KB，避免相互污染。"""
        directory = tempfile.TemporaryDirectory(prefix="pwk-cli-kb-")
        self.addCleanup(directory.cleanup)
        code, text, stderr = _run(
            init_kb, ["--root", directory.name, "--project-type", "private"]
        )
        self.assertEqual(0, code, (text, stderr))
        return directory.name

    # ---- 共用断言 ---------------------------------------------------------

    def assert_single_line_envelope(self, text, label=""):
        lines = text.splitlines()
        self.assertEqual(1, len(lines), "stdout 必须恰好一行 JSON：%r" % text)
        try:
            return json.loads(lines[0])
        except json.JSONDecodeError as error:  # pragma: no cover - 失败即契约破坏
            self.fail("%s 输出不是 JSON：%r（%s）" % (label, text, error))

    def assert_root_missing(self, label, module, argv):
        missing = os.path.join(self.root, "不存在的根")
        code, text, stderr = _run(module, ["--root", missing] + list(argv))
        self.assertEqual(1, code, (label, text, stderr))
        payload = self.assert_single_line_envelope(text, label)
        self.assertFalse(payload["ok"], label)
        self.assertEqual("root_missing", payload["code"], label)
        self.assertFalse(os.path.exists(missing), "%s 不得创建根目录" % label)


class RootMissingTest(_CliCase):
    """§0.5 第一步：``--root`` 不存在 ⇒ ``root_missing`` 退出 1。"""

    CASES = (
        ("init_kb", init_kb, []),
        ("extract_text", extract_text, ["--path", "raw/x.md"]),
        ("register_docs", register_docs, ["--paths", "raw/x.md"]),
        ("catalog_query", catalog_query, []),
        ("validate_step1", validate_step1, []),
        (
            "create_page",
            create_page,
            ["--kind", "source", "--input", "fixtures/x.json"],
        ),
        ("archive_doc", archive_doc, ["--path", "工作区/x.md"]),
        ("delete_doc", delete_doc, ["--path", "工作区/x.md"]),
        ("lint_kb", lint_kb, []),
        ("rebuild_index", rebuild_index, []),
        ("cache", cache, ["--action", "verify"]),
    )

    def test_every_cli_reports_root_missing_as_single_line_exit_one(self):
        for label, module, argv in self.CASES:
            with self.subTest(script=label):
                self.assert_root_missing(label, module, argv)


class StartupRecoverTest(_CliCase):
    """§0.5：写/读脚本启动恰 recover 一次，参数为项目根 realpath。"""

    def test_startup_recover_runs_once_with_realpath_for_each_script(self):
        cases = (
            ("extract_text", extract_text, self._extract_argv),
            ("register_docs", register_docs, self._register_argv),
            ("catalog_query", catalog_query, self._catalog_argv),
            ("validate_step1", validate_step1, self._validate_argv),
            ("create_page", create_page, self._create_argv),
            ("archive_doc", archive_doc, self._archive_argv),
            ("delete_doc", delete_doc, self._delete_argv),
            ("cache", cache, self._cache_argv),
            ("rebuild_index", rebuild_index, self._rebuild_argv),
        )
        for label, module, prepare in cases:
            with self.subTest(script=label):
                kb = self._fresh_kb()
                argv = prepare(kb)
                with unittest.mock.patch(
                    "scripts.%s.journal.recover" % label,
                    wraps=journal.recover,
                ) as recover:
                    code, text, stderr = _run(module, ["--root", kb] + argv)
                self.assertEqual(0, code, (label, text, stderr))
                self.assertEqual(
                    1, recover.call_count, "%s 启动应 recover 恰一次" % label
                )
                args, _kwargs = recover.call_args
                self.assertEqual(
                    os.path.realpath(os.path.abspath(kb)),
                    args[0],
                    "%s recover 实参应为项目根 realpath" % label,
                )

    # 每个脚本的「一条成功命令」夹具 -------------------------------------

    def _extract_argv(self, kb):
        self.write_text(kb, "raw/notes/x.md", "# 标题\n正文\n")
        return ["--path", "raw/notes/x.md"]

    def _register_argv(self, kb):
        self.write_text(kb, "raw/notes/new.md", "# 新文件\n正文\n")
        return ["--paths", "raw/notes/new.md"]

    def _catalog_argv(self, kb):
        return []

    def _validate_argv(self, kb):
        payload = {"mode": "compile", "confidence": "EXTRACTED"}
        path = self.abspath(kb, "analysis.json")
        self.write_text(kb, "analysis.json", json.dumps(payload, ensure_ascii=False))
        return ["--input", path]

    def _create_argv(self, kb):
        payload = {
            "title": "查询页",
            "question": "问什么？",
            "sources": [],
            "sections": {"问题": "问什么？", "回答": "答。", "出处": "无"},
        }
        path = self.abspath(kb, "query.json")
        self.write_text(kb, "query.json", json.dumps(payload, ensure_ascii=False))
        return ["--kind", "query", "--input", path]

    def _write_row_and_file(self, kb):
        self.write_text(kb, "工作区/2026/通知.md", "# 通知\n正文\n")
        self.write_ledger(kb, _row())
        return "工作区/2026/通知.md"

    def _archive_argv(self, kb):
        source = self._write_row_and_file(kb)
        return ["--path", source, "--category", "简报"]

    def _delete_argv(self, kb):
        source = self._write_row_and_file(kb)
        return ["--path", source, "--yes"]

    def _cache_argv(self, kb):
        return ["--action", "verify"]

    def _rebuild_argv(self, kb):
        return []

    # ---- 真实回滚（正常态只读、异常态先回滚） ---------------------------

    def _stale_index_journal(self, kb):
        """写一份 prepared journal：盘上已落坏文本，journal 记着旧内容。"""
        old = self.read(kb, constants.INDEX_NAME)
        corrupt = "这不是索引".encode("utf-8")
        journal.prepare(
            kb,
            "index",
            [
                {
                    "kind": "write",
                    "path": constants.INDEX_NAME,
                    "old_sha256": hashlib.sha256(old).hexdigest(),
                    "old_content_b64": base64.b64encode(old).decode("ascii"),
                    "new_sha256": hashlib.sha256(corrupt).hexdigest(),
                    "new_content_b64": base64.b64encode(corrupt).decode("ascii"),
                }
            ],
        )
        fsops.atomic_write(self.abspath(kb, constants.INDEX_NAME), corrupt)
        return old

    def test_catalog_query_recovers_stale_prepared_journal(self):
        kb = self._fresh_kb()
        old = self._stale_index_journal(kb)
        code, text, stderr = _run(catalog_query, ["--root", kb])
        self.assertEqual(0, code, (text, stderr))
        self.assertEqual(old, self.read(kb, constants.INDEX_NAME), "应回滚旧索引")
        self.assertFalse(os.path.exists(self.abspath(kb, JOURNAL_NAME)))

    def test_validate_step1_recovers_stale_prepared_journal(self):
        kb = self._fresh_kb()
        payload_path = self.abspath(kb, "analysis.json")
        self.write_text(
            kb,
            "analysis.json",
            json.dumps({"mode": "compile", "confidence": "EXTRACTED"}),
        )
        old = self._stale_index_journal(kb)
        code, text, stderr = _run(
            validate_step1, ["--root", kb, "--input", payload_path]
        )
        self.assertEqual(0, code, (text, stderr))
        self.assertEqual(old, self.read(kb, constants.INDEX_NAME), "应回滚旧索引")
        self.assertFalse(os.path.exists(self.abspath(kb, JOURNAL_NAME)))


class InternalErrorTest(_CliCase):
    """未捕获异常统一 ``internal_error`` 退出 2、单行 JSON、``ok=false``。"""

    def test_uncaught_exception_is_internal_error_exit_two(self):
        cases = (
            ("extract_text", extract_text, ["--path", "raw/x.md"], "recover"),
            ("register_docs", register_docs, ["--paths", "raw/x.md"], "recover"),
            ("catalog_query", catalog_query, [], "recover"),
            ("validate_step1", validate_step1, [], "recover"),
            (
                "create_page",
                create_page,
                ["--kind", "source", "--input", "fixtures/x.json"],
                "recover",
            ),
            ("archive_doc", archive_doc, ["--path", "工作区/x.md"], "recover"),
            ("delete_doc", delete_doc, ["--path", "工作区/x.md"], "recover"),
            ("lint_kb", lint_kb, [], "schema"),
            ("cache", cache, ["--action", "verify"], "recover"),
            ("rebuild_index", rebuild_index, [], "recover"),
        )
        for label, module, argv, target in cases:
            with self.subTest(script=label):
                kb = self._fresh_kb()
                if target == "schema":
                    patcher = unittest.mock.patch(
                        "scripts.lint_kb.schema.load",
                        side_effect=RuntimeError("boom"),
                    )
                else:
                    patcher = unittest.mock.patch(
                        "scripts.%s.journal.recover" % label,
                        side_effect=RuntimeError("boom"),
                    )
                with patcher:
                    code, text, stderr = _run(module, ["--root", kb] + argv)
                self.assertEqual(2, code, (label, text, stderr))
                payload = self.assert_single_line_envelope(text, label)
                self.assertFalse(payload["ok"], label)
                self.assertEqual("internal_error", payload["code"], label)


class CommitFailedTest(_CliCase):
    """journal 提交失败 ⇒ ``commit_failed`` 退出 4、单行信封、台账/index/log 零写入。"""

    def test_commit_failed_exit_four_and_no_ledger_index_log_writes(self):
        cases = (
            ("register_docs", register_docs, self._register_setup, ["--paths", "raw/notes/new.md"]),
            ("cache", cache, self._no_setup, ["--action", "rebuild"]),
            ("rebuild_index", rebuild_index, self._no_setup, []),
        )
        watched = (constants.LEDGER_NAME, constants.INDEX_NAME, constants.LOG_NAME)
        for label, module, prepare, argv in cases:
            with self.subTest(script=label):
                kb = self._fresh_kb()
                prepare(kb)
                before = {name: self.read(kb, name) for name in watched}
                with unittest.mock.patch(
                    "scripts.%s.journal.commit" % label,
                    side_effect=journal.JournalError("commit_failed", "磁盘写失败"),
                ):
                    code, text, stderr = _run(module, ["--root", kb] + argv)
                self.assertEqual(4, code, (label, text, stderr))
                payload = self.assert_single_line_envelope(text, label)
                self.assertFalse(payload["ok"], label)
                self.assertEqual("commit_failed", payload["code"], label)
                for name in watched:
                    self.assertEqual(
                        before[name],
                        self.read(kb, name),
                        "%s 提交失败后 %s 不得写入" % (label, name),
                    )
                self.assertFalse(
                    os.path.exists(self.abspath(kb, JOURNAL_NAME)),
                    "%s 不得残留 journal" % label,
                )

    def _register_setup(self, kb):
        self.write_text(kb, "raw/notes/new.md", "# 新文件\n正文\n")

    def _no_setup(self, kb):
        return None


if __name__ == "__main__":
    unittest.main()
