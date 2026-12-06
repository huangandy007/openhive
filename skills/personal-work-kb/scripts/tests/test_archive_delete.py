"""归档与删除（T013，FR-027～FR-030，contracts/skill-cli.md §8 / §9）。

断言对象是 CLI 契约行为，不是实现细节：

- 归档：台账按原文路径精确查找、category/year 缺省与校验、target_exists 不覆盖、
  dry-run 零写入、移动 + 台账 + index + log 一次提交，摘要页 / .kb-text / 缓存不动；
- 软删：confirm_required 零写入、回收站镜像布局、引用页改写（链接纯文本化、
  sources 移除、空列表降 UNVERIFIED、提示只加一次）、index/log/cache 一致；
- 确认两级：引用页 > 5 或唯一来源需要 ``--cascade-confirm``；
- 彻底删：文件 / 摘要页 / 无共享的 .kb-text / 缓存条目 / 台账行清理，
  log 写 16 列原值快照；大文件走 move 临时子树并在提交后清理；
- 失败安全：journal 注入异常回滚无半状态、page_invalid / already_deleted 零写入。
"""

import contextlib
import datetime
import hashlib
import io
import json
import os
import re
import shutil
import tempfile
import unittest
import unittest.mock

from scripts import archive_doc, delete_doc
from scripts.lib import constants, frontmatter, fsops, index, journal, tsv

TODAY = datetime.date.today()
TODAY_ISO = TODAY.isoformat()
TODAY_COMPACT = TODAY.strftime("%Y%m%d")
RECYCLE = "raw/_回收站/" + TODAY_COMPACT
GENERATED_AT = "2026-12-06T09:00:00+08:00"
JOURNAL_NAME = ".kb-journal.json"
SCHEMA_TEXT = (
    "# 知识库配置\n\n```json\n"
    + json.dumps(
        {"kb_schema_version": 1, "limits": dict(constants.SCHEMA_LIMITS)},
        ensure_ascii=False,
    )
    + "\n```\n"
)

ROW_DEFAULTS = {
    "标题": "通知",
    "类型": "方案",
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


def _snapshot_tree(root):
    snapshot = {}
    for base, _dirnames, filenames in os.walk(root):
        for name in filenames:
            path = os.path.join(base, name)
            relative = os.path.relpath(path, root).replace(os.sep, "/")
            with open(path, "rb") as handle:
                snapshot[relative] = hashlib.sha256(handle.read()).hexdigest()
    return snapshot


class KbTestCase(unittest.TestCase):
    def setUp(self):
        self._root_tmp = tempfile.TemporaryDirectory(prefix="pwk-archive-")
        self.root = self._root_tmp.name
        self.addCleanup(self._root_tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))
        self.write(constants.LOG_NAME, "# 操作日志\n".encode("utf-8"))
        self.write_ledger()

    # ---- 辅助 -------------------------------------------------------------

    def abspath(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write(self, relative, data):
        path = self.abspath(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def read(self, relative):
        with open(self.abspath(relative), "rb") as handle:
            return handle.read()

    def read_text(self, relative):
        return self.read(relative).decode("utf-8")

    def exists(self, relative):
        return os.path.exists(self.abspath(relative))

    def remove(self, relative):
        os.unlink(self.abspath(relative))

    def snapshot(self):
        return _snapshot_tree(self.root)

    def write_ledger(self, *rows):
        self.write(constants.LEDGER_NAME, tsv.render_rows(list(rows)))
        self.write(
            constants.INDEX_NAME,
            index.render_index(list(rows), generated_at=GENERATED_AT).encode(
                "utf-8"
            ),
        )

    def ledger(self):
        return tsv.read_ledger(self.root)

    def ledger_rows(self):
        return self.ledger()["rows"]

    def ledger_row(self, path):
        return self.ledger()["by_path"][path]

    def run_main(self, main, argv):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = main(["--root", self.root] + list(argv))
        text = stdout.getvalue()
        envelope = json.loads(text) if text.strip() else None
        return code, envelope, stderr.getvalue()

    def archive(self, *argv):
        return self.run_main(archive_doc.main, argv)

    def delete(self, *argv):
        return self.run_main(delete_doc.main, argv)

    def assert_no_journal(self):
        self.assertFalse(self.exists(JOURNAL_NAME), "不得残留 journal")

    # ---- 页面夹具 ---------------------------------------------------------

    def make_page(self, relative, sources, link=None, prompt=None, confidence="EXTRACTED"):
        values = {
            "type": "topic",
            "title": "反诈",
            "created": "2026-01-01",
            "updated": "2026-01-01",
            "confidence": confidence,
            "sources": list(sources),
            "topic": "反诈",
        }
        body = "\n## 核心观点\n\n- 要点一\n"
        if link:
            body += "\n- 来源：[[sources/%s]]\n" % link
        if prompt:
            body += (
                "\n> 来源 %s 已于 2026-01-01 删除，相关结论请复核。\n" % prompt
            )
        self.write(relative, (frontmatter.render(values) + body).encode("utf-8"))
        return relative

    def make_source_page(self, relative, source_path, source_sha256=None):
        values = {
            "type": "source",
            "title": "通知",
            "created": "2026-03-12",
            "updated": "2026-03-12",
            "confidence": "EXTRACTED",
            "sources": ["台账.tsv"],
            "source_path": source_path,
            "source_sha256": source_sha256
            or hashlib.sha256(b"x").hexdigest(),
        }
        self.write(
            relative,
            frontmatter.render_document(values, "## 基本信息\n\n正文\n").encode(
                "utf-8"
            ),
        )
        return relative


# ---------------------------------------------------------------------------
# 归档 archive_doc.py
# ---------------------------------------------------------------------------


class ArchiveSuccessTest(KbTestCase):
    def setUp(self):
        super().setUp()
        self.source = "工作区/2026/通知.md"
        self.content = "# 通知\n\n归档内容\n".encode("utf-8")
        self.write(self.source, self.content)
        self.original_row = _row(
            原文路径=self.source, 摘要页="wiki/sources/2026-03-12-通知.md"
        )
        self.write_ledger(self.original_row)
        self.summary = self.make_source_page(
            "wiki/sources/2026-03-12-通知.md", self.source
        )
        self.text_path = ".kb-text/%s.txt" % ("a" * 64)
        self.write(self.text_path, b"derived text\n")
        self.cache = (
            '{"version":1,"built_at":"2026-01-01T00:00:00+08:00",'
            '"files":{"工作区/2026/通知.md":{"sha256":"%s","size":1,"mtime":1,'
            '"text_path":""}}}\n' % ("b" * 64)
        ).encode("utf-8")
        self.write(constants.CACHE_NAME, self.cache)

    def test_fr_027_archive_moves_file_updates_ledger_index_log_in_one_commit(self):
        before_cache = self.read(constants.CACHE_NAME)
        before_summary = self.read(self.summary)
        before_text = self.read(self.text_path)

        code, envelope, stderr = self.archive("--path", self.source)
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        target = "raw/documents/方案计划/2026/通知.md"
        self.assertEqual({"from": self.source, "to": target}, envelope["data"])

        self.assertFalse(self.exists(self.source), "工作区不得残留")
        self.assertEqual(self.content, self.read(target))
        self.assertFalse(self.exists(JOURNAL_NAME))

        row = self.ledger_row(target)
        self.assertEqual("归档", row["状态"])
        self.assertEqual("raw", row["存放位置"])
        self.assertEqual(target, row["原文路径"])
        self.assertNotEqual(ROW_DEFAULTS["更新时间"], row["更新时间"])
        for column in ("标题", "类型", "日期", "登记时间", "摘要页", "消化状态", "正文路径"):
            self.assertEqual(self.original_row[column], row[column], column)

        index_text = self.read_text(constants.INDEX_NAME)
        self.assertIn("| 文档总数 | 1 |", index_text)
        log_text = self.read_text(constants.LOG_NAME)
        self.assertIn(
            "archive %s -> %s" % (self.source, target), log_text
        )

        self.assertEqual(before_summary, self.read(self.summary), "摘要页不得改动")
        self.assertEqual(before_text, self.read(self.text_path), ".kb-text 不得改动")
        self.assertEqual(before_cache, self.read(constants.CACHE_NAME), "缓存不得改动")

    def test_custom_category_and_year_are_used(self):
        code, envelope, stderr = self.archive(
            "--path", self.source, "--category", "特殊目录", "--year", "2025"
        )
        self.assertEqual(0, code, stderr)
        target = "raw/documents/特殊目录/2025/通知.md"
        self.assertTrue(self.exists(target))
        self.assertEqual(target, self.ledger_rows()[0]["原文路径"])

    def test_dry_run_writes_nothing_and_reports_plan(self):
        before = self.snapshot()
        code, envelope, stderr = self.archive("--path", self.source, "--dry-run")
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual(
            {"from": self.source, "to": "raw/documents/方案计划/2026/通知.md"},
            envelope["data"],
        )
        self.assertEqual(before, self.snapshot(), "dry-run 零写入")
        self.assertFalse(self.exists(JOURNAL_NAME))


class ArchiveErrorTest(KbTestCase):
    def setUp(self):
        super().setUp()
        self.source = "工作区/通知.md"
        self.write(self.source, "内容\n".encode("utf-8"))

    def _assert_zero_write(self, expected_code, exit_code, *argv):
        before = self.snapshot()
        code, envelope, stderr = self.archive(*argv)
        self.assertEqual(exit_code, code, stderr)
        self.assertFalse(envelope["ok"])
        self.assertEqual(expected_code, envelope["code"])
        self.assertEqual(before, self.snapshot(), "拒绝时不得写任何文件")
        self.assert_no_journal()

    def test_missing_ledger_row_is_doc_not_found(self):
        self.write_ledger()
        self._assert_zero_write(
            "doc_not_found", 1, "--path", self.source
        )

    def test_ledger_row_without_file_is_doc_not_found(self):
        self.write_ledger(_row(原文路径="工作区/不存在的文件.md"))
        before = self.snapshot()
        code, envelope, _stderr = self.archive(
            "--path", "工作区/不存在的文件.md"
        )
        self.assertEqual(1, code)
        self.assertEqual("doc_not_found", envelope["code"])
        self.assertIn("盘上", envelope["message"])
        self.assertEqual(before, self.snapshot())

    def test_not_in_workspace_is_rejected(self):
        raw_path = "raw/documents/简报/通知.md"
        self.write(raw_path, "内容\n".encode("utf-8"))
        self.write_ledger(
            _row(原文路径=raw_path, 状态="归档", 存放位置="raw")
        )
        self._assert_zero_write(
            "source_not_in_workspace", 1, "--path", raw_path
        )

    def test_fr_005_existing_target_is_not_overwritten(self):
        """FR-005: raw 只追加——目标已存在时拒绝覆盖并说明（零写入）。"""
        target = "raw/documents/方案计划/2026/通知.md"
        self.write(target, "已有内容\n".encode("utf-8"))
        self.write_ledger(_row(原文路径=self.source))
        self._assert_zero_write(
            "target_exists", 1, "--path", self.source
        )
        self.assertEqual("已有内容\n".encode("utf-8"), self.read(target))
        self.assertTrue(self.exists(self.source))

    def test_dry_run_still_reports_target_exists(self):
        self.write(
            "raw/documents/方案计划/2026/通知.md", "已有\n".encode("utf-8")
        )
        self.write_ledger(_row(原文路径=self.source))
        self._assert_zero_write(
            "target_exists", 1, "--path", self.source, "--dry-run"
        )

    def test_bad_year_is_usage_error(self):
        self.write_ledger(_row(原文路径=self.source))
        for year in ("26", "202", "20260", "abcd", ""):
            with self.subTest(year=year):
                self._assert_zero_write(
                    "usage_error", 2, "--path", self.source, "--year", year
                )

    def test_bad_category_is_usage_error(self):
        self.write_ledger(_row(原文路径=self.source))
        for category in (
            "a/b",
            "a\\b",
            ".",
            "..",
            "",
            "  前导空格",
            "尾随空格 ",
            "尾随点.",
            "CON",
            "con.md",
            "LPT9",
            "a\x00b",
        ):
            with self.subTest(category=category):
                self._assert_zero_write(
                    "usage_error",
                    2,
                    "--path",
                    self.source,
                    "--category",
                    category,
                )

    def test_path_outside_root_is_rejected(self):
        outside = tempfile.mkdtemp(prefix="pwk-outside-")
        self.addCleanup(shutil.rmtree, outside, True)
        external = os.path.join(outside, "外部.md")
        with open(external, "wb") as handle:
            handle.write(b"x")
        before = self.snapshot()
        code, envelope, _stderr = self.archive("--path", external)
        self.assertEqual(1, code)
        self.assertEqual("path_outside_root", envelope["code"])
        self.assertEqual(before, self.snapshot())


class ArchiveJournalRollbackTest(KbTestCase):
    def setUp(self):
        super().setUp()
        self.source = "工作区/2026/通知.md"
        self.content = "# 通知\n\n归档内容\n".encode("utf-8")
        self.write(self.source, self.content)
        self.summary = "wiki/sources/2026-03-12-通知.md"
        self.make_source_page(self.summary, self.source)
        self.text_path = ".kb-text/%s.txt" % hashlib.sha256(self.content).hexdigest()
        self.write(self.text_path, b"derived\n")
        self.cache = b'{"version":1,"built_at":"2026-01-01T00:00:00+08:00","files":{}}\n'
        self.write(constants.CACHE_NAME, self.cache)
        self.write_ledger(
            _row(原文路径=self.source, 摘要页=self.summary, 正文路径=self.text_path)
        )

    def test_second_write_point_failure_rolls_back_without_half_state(self):
        before = self.snapshot()
        real = journal._apply_entry
        calls = {"count": 0}

        def flaky(root, entry):
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("injected archive failure")
            return real(root, entry)

        with unittest.mock.patch.object(journal, "_apply_entry", side_effect=flaky):
            code, envelope, _stderr = self.archive("--path", self.source)
        self.assertEqual(4, code, envelope)
        self.assertEqual("commit_failed", envelope["code"])
        self.assertIn("injected archive failure", envelope["message"])
        self.assertEqual(before, self.snapshot(), "归档回滚后必须零半状态")
        self.assertTrue(self.exists(self.source))
        self.assert_no_journal()


# ---------------------------------------------------------------------------
# 软删除 delete_doc.py
# ---------------------------------------------------------------------------


class SoftDeleteCase(KbTestCase):
    def setUp(self):
        super().setUp()
        self.source = "工作区/2026/通知.md"
        self.stem = "2026-03-12-通知"
        self.summary = "wiki/sources/%s.md" % self.stem
        self.content = "# 通知\n\n正文\n".encode("utf-8")
        self.write(self.source, self.content)
        self.text_path = ".kb-text/%s.txt" % hashlib.sha256(self.content).hexdigest()
        self.write(self.text_path, b"derived\n")
        self.write_ledger(
            _row(
                原文路径=self.source,
                摘要页=self.summary,
                正文路径=self.text_path,
                消化状态="已编译",
            )
        )
        self.make_source_page(self.summary, self.source)

    def recycle_path(self, relative):
        return RECYCLE + "/" + relative


class SoftDeleteConfirmTest(SoftDeleteCase):
    def test_without_yes_is_confirm_required_and_writes_nothing(self):
        self.make_page(
            "wiki/topics/反诈.md",
            ["sources/%s" % self.stem, "wiki/other.md"],
            link=self.stem,
        )
        before = self.snapshot()
        code, envelope, stderr = self.delete("--path", self.source)
        self.assertEqual(1, code, stderr)
        self.assertFalse(envelope["ok"])
        self.assertEqual("confirm_required", envelope["code"])
        impact = envelope["data"]["impact"]
        self.assertEqual(
            {
                "mode",
                "moved",
                "removed",
                "pages",
                "ledger",
                "requires_cascade",
                "reasons",
            },
            set(impact),
        )
        self.assertEqual("soft", impact["mode"])
        self.assertEqual("update", impact["ledger"])
        self.assertEqual(
            [self.recycle_path(self.source), self.recycle_path(self.summary)],
            impact["moved"],
        )
        self.assertEqual(
            [{"path": "wiki/topics/反诈.md", "rewritten": False}], impact["pages"]
        )
        self.assertFalse(impact["requires_cascade"])
        self.assertEqual(before, self.snapshot(), "未确认时零写入")
        self.assert_no_journal()

    def test_cascade_confirm_without_yes_is_usage_error(self):
        before = self.snapshot()
        code, envelope, _stderr = self.delete(
            "--path", self.source, "--cascade-confirm"
        )
        self.assertEqual(2, code)
        self.assertEqual("usage_error", envelope["code"])
        self.assertEqual(before, self.snapshot())


class SoftDeleteSuccessTest(SoftDeleteCase):
    def _prime_cache(self):
        payload = {
            "version": 1,
            "built_at": "2026-01-01T00:00:00+08:00",
            "files": {
                self.source: {
                    "sha256": hashlib.sha256(self.content).hexdigest(),
                    "size": len(self.content),
                    "mtime": 1,
                    "text_path": self.text_path,
                }
            },
        }
        self.write(
            constants.CACHE_NAME,
            (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"),
        )
        return self.read(constants.CACHE_NAME)

    def test_fr_028_soft_delete_moves_to_recycle_and_rewrites_references(self):
        """FR-028: 软删移入回收站、台账标已删除、扫描并改写引用不留悬挂。"""
        page = self.make_page(
            "wiki/topics/反诈.md", ["sources/%s" % self.stem], link=self.stem
        )
        cache_before = self._prime_cache()

        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual("soft", envelope["data"]["mode"])
        self.assertEqual(
            [self.recycle_path(self.source), self.recycle_path(self.summary)],
            envelope["data"]["moved"],
        )
        self.assertEqual(
            [{"path": page, "rewritten": True}], envelope["data"]["pages"]
        )
        self.assertEqual("log.md", envelope["data"]["log"])
        self.assert_no_journal()

        # 回收站镜像布局
        recycled_source = self.recycle_path(self.source)
        recycled_page = self.recycle_path(self.summary)
        self.assertFalse(self.exists(self.source))
        self.assertFalse(self.exists(self.summary))
        self.assertEqual(self.content, self.read(recycled_source))
        self.assertTrue(self.exists(recycled_page))

        row = self.ledger_row(recycled_source)
        self.assertEqual("已删除", row["状态"])
        self.assertEqual("回收站", row["存放位置"])
        self.assertEqual("", row["摘要页"])
        self.assertEqual(self.text_path, row["正文路径"], "正文路径保留")
        self.assertEqual("已编译", row["消化状态"], "消化状态保留")

        self.assertTrue(self.exists(self.text_path), ".kb-text 保留")
        self.assertEqual(cache_before, self.read(constants.CACHE_NAME), "缓存保留")

        index_text = self.read_text(constants.INDEX_NAME)
        self.assertIn("| 已删除 | 1 |", index_text)
        self.assertIn("| 文档总数 | 0 |", index_text)
        log_text = self.read_text(constants.LOG_NAME)
        self.assertIn("delete soft %s" % self.source, log_text)

        values, body = frontmatter.parse(self.read_text(page))
        self.assertEqual([], values["sources"])
        self.assertEqual("UNVERIFIED", values["confidence"])
        self.assertEqual(TODAY_ISO, values["updated"])
        self.assertIn(
            "sources/%s（来源已删除 %s）" % (self.stem, TODAY_ISO), body
        )
        self.assertNotIn("[[sources/%s" % self.stem, body)
        self.assertEqual(
            1, body.count("来源 %s 已于 %s 删除" % (self.stem, TODAY_ISO))
        )

    def test_existing_prompt_is_not_duplicated(self):
        page = self.make_page(
            "wiki/topics/反诈.md",
            ["sources/%s" % self.stem],
            link=self.stem,
            prompt=self.stem,
        )
        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        body = frontmatter.parse(self.read_text(page))[1]
        self.assertEqual(1, body.count("来源 %s 已于" % self.stem))

    def test_alias_link_is_flattened_to_plain_text(self):
        page = self.make_page("wiki/topics/别名.md", ["sources/%s" % self.stem])
        text = (
            self.read_text(page)
            + "\n- 参见：[[sources/%s|内部别名]]\n" % self.stem
        )
        self.write(page, text.encode("utf-8"))

        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        self.assertEqual(
            [{"path": page, "rewritten": True}], envelope["data"]["pages"]
        )
        values, body = frontmatter.parse(self.read_text(page))
        self.assertEqual([], values["sources"])
        self.assertEqual("UNVERIFIED", values["confidence"])
        self.assertEqual(TODAY_ISO, values["updated"])
        self.assertIn(
            "sources/%s（来源已删除 %s）" % (self.stem, TODAY_ISO), body
        )
        self.assertNotIn("[[sources/%s" % self.stem, body)
        self.assertNotIn("内部别名", body, "别名随链接一并丢弃")

    def test_bare_stem_and_md_suffix_sources_are_removed(self):
        bare = self.make_page("wiki/topics/裸来源.md", [self.stem])
        suffixed = self.make_page(
            "wiki/topics/带后缀.md", ["sources/%s.md" % self.stem]
        )

        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        self.assertEqual(
            sorted([bare, suffixed]),
            sorted(page["path"] for page in envelope["data"]["pages"]),
        )
        for page in (bare, suffixed):
            values, _body = frontmatter.parse(self.read_text(page))
            self.assertEqual([], values["sources"])
            self.assertEqual("UNVERIFIED", values["confidence"])
            self.assertEqual(TODAY_ISO, values["updated"])

    def test_summary_page_itself_is_excluded_from_reference_rewrite(self):
        summary_values = {
            "type": "source",
            "title": "通知",
            "created": "2026-03-12",
            "updated": "2026-03-12",
            "confidence": "EXTRACTED",
            "sources": ["台账.tsv"],
            "source_path": self.source,
            "source_sha256": hashlib.sha256(self.content).hexdigest(),
        }
        summary_body = "\n自引用：[[sources/%s]]\n" % self.stem
        before_summary = (
            frontmatter.render_document(summary_values, summary_body)
        ).encode("utf-8")
        self.write(self.summary, before_summary)

        code, envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        self.assertEqual([], envelope["data"]["pages"])
        recycled_summary = self.recycle_path(self.summary)
        self.assertEqual(before_summary, self.read(recycled_summary), "摘要页自身不改写")

    def test_missing_summary_page_is_not_an_error(self):
        self.remove(self.summary)
        code, envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual(
            [self.recycle_path(self.source)], envelope["data"]["moved"]
        )

    def test_recycle_target_collision_appends_suffix(self):
        collision = self.recycle_path(self.source)
        self.write(collision, b"old recycle\n")
        code, envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        expected = RECYCLE + "/工作区/2026/通知-2.md"
        self.assertIn(expected, envelope["data"]["moved"])
        self.assertEqual(self.content, self.read(expected))
        self.assertEqual(b"old recycle\n", self.read(collision), "旧文件不覆盖")

    def test_second_soft_delete_of_same_row_is_already_deleted(self):
        code, _envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        recycled = self.recycle_path(self.source)
        before = self.snapshot()
        code, envelope, _stderr = self.delete("--path", recycled, "--yes")
        self.assertEqual(1, code)
        self.assertEqual("already_deleted", envelope["code"])
        self.assertEqual(before, self.snapshot(), "already_deleted 零写入")
        self.assert_no_journal()


class SoftDeleteCascadeTest(SoftDeleteCase):
    def test_fr_030_more_than_five_pages_requires_cascade_confirm(self):
        pages = [
            self.make_page(
                "wiki/topics/页%d.md" % number,
                ["sources/%s" % self.stem, "wiki/other.md"],
                link=self.stem,
            )
            for number in range(6)
        ]
        before = self.snapshot()
        code, envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(1, code, stderr)
        self.assertEqual("impact_confirmation_required", envelope["code"])
        impact = envelope["data"]["impact"]
        self.assertTrue(impact["requires_cascade"])
        self.assertEqual(6, len(impact["pages"]))
        self.assertIn("超过 5", "".join(impact["reasons"]))
        self.assertEqual(before, self.snapshot(), "缺级联确认时零写入")

        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual(6, len(envelope["data"]["pages"]))
        for page in pages:
            values, _body = frontmatter.parse(self.read_text(page))
            self.assertEqual(["wiki/other.md"], values["sources"])
            self.assertEqual("EXTRACTED", values["confidence"])

    def test_only_source_of_a_page_requires_cascade_confirm(self):
        page = self.make_page("wiki/topics/唯一.md", ["sources/%s" % self.stem])
        before = self.snapshot()
        code, envelope, _stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(1, code)
        self.assertEqual("impact_confirmation_required", envelope["code"])
        impact = envelope["data"]["impact"]
        self.assertTrue(impact["requires_cascade"])
        self.assertEqual(
            [{"path": page, "rewritten": False}], impact["pages"]
        )
        self.assertEqual(before, self.snapshot())

        code, envelope, stderr = self.delete(
            "--path", self.source, "--yes", "--cascade-confirm"
        )
        self.assertEqual(0, code, stderr)
        values, _body = frontmatter.parse(self.read_text(page))
        self.assertEqual([], values["sources"])
        self.assertEqual("UNVERIFIED", values["confidence"])


class SoftDeletePageInvalidTest(SoftDeleteCase):
    def test_unparsable_reference_page_is_page_invalid_zero_writes(self):
        self.write(
            "wiki/topics/坏页.md",
            ("# 没有 frontmatter\n\n[[sources/%s]]\n" % self.stem).encode("utf-8"),
        )
        before = self.snapshot()
        code, envelope, _stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(1, code)
        self.assertEqual("page_invalid", envelope["code"])
        self.assertEqual("wiki/topics/坏页.md", envelope["data"]["path"])
        self.assertEqual(before, self.snapshot(), "page_invalid 零写入")
        self.assert_no_journal()


class SoftDeleteJournalRollbackTest(SoftDeleteCase):
    def test_injected_apply_failure_rolls_back_without_half_state(self):
        self.make_page(
            "wiki/topics/反诈.md", ["sources/%s" % self.stem], link=self.stem
        )
        self._prime_cache()
        before = self.snapshot()
        real = journal._apply_entry
        calls = {"count": 0}

        def flaky(root, entry):
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("injected failure")
            return real(root, entry)

        with unittest.mock.patch.object(journal, "_apply_entry", side_effect=flaky):
            code, envelope, _stderr = self.delete(
                "--path", self.source, "--yes", "--cascade-confirm"
            )
        self.assertEqual(4, code, envelope)
        self.assertEqual("commit_failed", envelope["code"])
        self.assertIn("injected failure", envelope["message"])
        self.assertEqual(before, self.snapshot(), "回滚后必须零半状态")
        self.assert_no_journal()

    def _prime_cache(self):
        payload = {
            "version": 1,
            "built_at": "2026-01-01T00:00:00+08:00",
            "files": {self.source: {"sha256": "0" * 64, "size": 1, "mtime": 1}},
        }
        self.write(
            constants.CACHE_NAME,
            (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"),
        )


# ---------------------------------------------------------------------------
# 彻底删除 delete_doc.py --purge
# ---------------------------------------------------------------------------


class PurgeCase(SoftDeleteCase):
    def _prime_cache(self):
        self.cache_payload = {
            "version": 1,
            "built_at": "2026-01-01T00:00:00+08:00",
            "files": {
                self.source: {
                    "sha256": hashlib.sha256(self.content).hexdigest(),
                    "size": len(self.content),
                    "mtime": 1,
                    "text_path": self.text_path,
                },
                "raw/documents/其他.docx": {
                    "sha256": "c" * 64,
                    "size": 2,
                    "mtime": 2,
                    "text_path": "",
                },
            },
        }
        self.write(
            constants.CACHE_NAME,
            (json.dumps(self.cache_payload, ensure_ascii=False) + "\n").encode(
                "utf-8"
            ),
        )


class PurgeSuccessTest(PurgeCase):
    def test_fr_029_purge_removes_files_row_cache_and_writes_snapshot(self):
        """FR-029: 彻底删除清理回收站文件、正文缓存、引用与缓存条目。"""
        self._prime_cache()
        topic = self.make_page(
            "wiki/topics/反诈.md",
            ["sources/%s" % self.stem, "wiki/other.md"],
            link=self.stem,
        )
        original = dict(self.ledger_rows()[0])

        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual("purge", envelope["data"]["mode"])
        self.assertEqual(
            sorted([self.source, self.summary, self.text_path]),
            sorted(envelope["data"]["removed"]),
        )
        self.assertEqual([], envelope["data"]["moved"])
        self.assertEqual(
            [{"path": topic, "rewritten": True}], envelope["data"]["pages"]
        )
        self.assert_no_journal()

        self.assertFalse(self.exists(self.source))
        self.assertFalse(self.exists(self.summary))
        self.assertFalse(self.exists(self.text_path))
        self.assertEqual([], self.ledger_rows(), "台账行移除")

        index_text = self.read_text(constants.INDEX_NAME)
        self.assertIn("| 文档总数 | 0 |", index_text)
        self.assertIn("| 已删除 | 0 |", index_text)

        cache = json.loads(self.read_text(constants.CACHE_NAME))
        self.assertEqual(["raw/documents/其他.docx"], list(cache["files"]))
        self.assertNotEqual("2026-01-01T00:00:00+08:00", cache["built_at"])

        log_text = self.read_text(constants.LOG_NAME)
        self.assertIn("delete purge %s" % self.source, log_text)
        match = re.search(r"^- snapshot: (.*)$", log_text, re.MULTILINE)
        self.assertIsNotNone(match, "log 必须含 16 列快照行")
        values = match.group(1).split("\t")
        self.assertEqual(len(constants.LEDGER_COLUMNS), len(values))
        self.assertEqual(
            [original[column] for column in constants.LEDGER_COLUMNS], values
        )

        page_values, page_body = frontmatter.parse(self.read_text(topic))
        self.assertEqual(["wiki/other.md"], page_values["sources"])
        self.assertEqual("EXTRACTED", page_values["confidence"])
        self.assertIn(
            "sources/%s（来源已删除 %s）" % (self.stem, TODAY_ISO), page_body
        )
        self.assertNotIn("[[sources/%s" % self.stem, page_body)

    def test_shared_text_file_is_kept_when_another_row_references_it(self):
        other = "raw/documents/简报/同正文.md"
        self.write(other, b"other\n")
        self.write_ledger(
            _row(
                原文路径=self.source,
                摘要页=self.summary,
                正文路径=self.text_path,
                消化状态="已编译",
            ),
            _row(
                标题="同正文",
                原文路径=other,
                状态="归档",
                存放位置="raw",
                正文路径=self.text_path,
                摘要页="",
                消化状态="已编译",
            ),
        )
        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(self.exists(self.text_path), "共享正文不得删除")
        self.assertNotIn(self.text_path, envelope["data"]["removed"])
        self.assertEqual([other], [row["原文路径"] for row in self.ledger_rows()])

    def test_purge_soft_deleted_row_removes_row_and_recycled_file(self):
        code, _envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        recycled = self.recycle_path(self.source)
        self.assertTrue(self.exists(recycled))

        code, envelope, stderr = self.delete(
            "--path", recycled, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertFalse(self.exists(recycled))
        self.assertEqual([], self.ledger_rows())

    def test_purge_soft_deleted_row_removes_recycled_summary(self):
        code, _envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        recycled_source = self.recycle_path(self.source)
        recycled_summary = self.recycle_path(self.summary)
        self.assertTrue(self.exists(recycled_source))
        self.assertTrue(self.exists(recycled_summary))

        code, envelope, stderr = self.delete(
            "--path", recycled_source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        self.assertFalse(self.exists(recycled_source))
        self.assertFalse(
            self.exists(recycled_summary), "回收站摘要页镜像必须一并删除"
        )
        self.assertIn(recycled_summary, envelope["data"]["removed"])
        self.assertEqual([], self.ledger_rows())
        self.assert_no_journal()

    def test_purge_keeps_unrelated_recycled_summary(self):
        other = (
            RECYCLE + "/wiki/sources/别人的摘要.md"
        )
        self.make_source_page(other, "工作区/其他/别人的.md")

        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        self.assertTrue(self.exists(other), "不属于本行的回收站摘要页不得误删")
        self.assertNotIn(other, envelope["data"]["removed"])

    def test_purge_matches_recycled_summary_by_sha(self):
        other = RECYCLE + "/wiki/sources/按哈希匹配.md"
        self.make_source_page(
            other,
            "工作区/其他/路径对不上.md",
            source_sha256=hashlib.sha256(self.content).hexdigest(),
        )

        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        self.assertFalse(self.exists(other), "source_sha256 命中即属于本行")
        self.assertIn(other, envelope["data"]["removed"])

    def test_unparsable_recycled_summary_is_skipped_with_warning(self):
        broken = RECYCLE + "/wiki/sources/坏摘要.md"
        self.write(broken, "# 没有 frontmatter\n".encode("utf-8"))

        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        self.assertTrue(self.exists(broken), "解析失败的候选页忽略，不拒删也不误删")
        self.assertIn(
            "summary_scan_skipped",
            [warning["code"] for warning in envelope["warnings"]],
        )

    def test_purge_without_cache_file_still_succeeds(self):
        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertFalse(self.exists(constants.CACHE_NAME))

    def test_purge_keeps_recycled_summary_shared_with_other_ledger_row(self):
        """回收站摘要页被另一台账行引用 ⇒ 保留并记 ``summary_scan_shared``。"""
        shared = RECYCLE + "/wiki/sources/共享镜像.md"
        self.make_source_page(shared, self.source)
        self.write_ledger(
            _row(
                原文路径=self.source,
                摘要页=self.summary,
                正文路径=self.text_path,
                消化状态="已编译",
            ),
            _row(
                标题="引用者",
                原文路径="工作区/其他/引用者.md",
                摘要页=shared,
                状态="归档",
                存放位置="raw",
                消化状态="已编译",
            ),
        )

        code, envelope, stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        self.assertTrue(self.exists(shared), "被其他行引用的回收站摘要页不得删除")
        self.assertNotIn(shared, envelope["data"]["removed"])
        self.assertIn(
            "summary_scan_shared",
            [warning["code"] for warning in envelope["warnings"]],
        )

    def test_unreadable_source_hash_is_skipped_with_warning(self):
        """``_row_source_hashes`` 不得静默吞 ``OSError``（LEARNINGS #006-28）。"""
        code, _envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        recycled = self.recycle_path(self.source)
        os.makedirs(self.abspath(self.source), exist_ok=True)

        code, envelope, stderr = self.delete(
            "--path", recycled, "--purge", "--yes"
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        warnings = [
            warning
            for warning in envelope["warnings"]
            if warning["code"] == "source_hash_unreadable"
        ]
        self.assertEqual(1, len(warnings))
        self.assertEqual(self.source, warnings[0]["path"])
        self.assertTrue(warnings[0]["message"])


class PurgeConfirmationTest(PurgeCase):
    def test_fr_029_purge_without_yes_is_confirm_required_and_zero_writes(self):
        """FR-029: ``--purge`` 不带 ``--yes`` 只报影响面，零写入。"""
        code, _envelope, stderr = self.delete("--path", self.source, "--yes")
        self.assertEqual(0, code, stderr)
        recycled = self.recycle_path(self.source)
        self.assertTrue(self.exists(recycled))
        self.assertEqual(1, len(self.ledger_rows()))
        before = self.snapshot()

        stdout = io.StringIO()
        stderr_buffer = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(
            stderr_buffer
        ):
            code = delete_doc.main(
                ["--root", self.root, "--path", recycled, "--purge"]
            )

        text = stdout.getvalue()
        self.assertEqual(1, code, stderr_buffer.getvalue())
        self.assertEqual(1, len(text.splitlines()), "stdout 必须恰好一行 JSON")
        envelope = json.loads(text)
        self.assertFalse(envelope["ok"])
        self.assertEqual("confirm_required", envelope["code"])
        self.assertTrue(envelope["data"]["impact"], "impact 不得为空")
        self.assertEqual(before, self.snapshot(), "未确认时零写入")
        self.assertTrue(self.exists(recycled), "回收站文件仍在")
        self.assertEqual(1, len(self.ledger_rows()), "台账行仍在")
        self.assert_no_journal()


class PurgePageInvalidTest(PurgeCase):
    def test_unparsable_wiki_page_makes_purge_page_invalid_zero_writes(self):
        self.write(
            "wiki/topics/坏页.md",
            ("# 没有 frontmatter\n\n[[sources/%s]]\n" % self.stem).encode("utf-8"),
        )
        before = self.snapshot()
        code, envelope, _stderr = self.delete(
            "--path", self.source, "--purge", "--yes"
        )
        self.assertEqual(1, code)
        self.assertEqual("page_invalid", envelope["code"])
        self.assertEqual("wiki/topics/坏页.md", envelope["data"]["path"])
        self.assertEqual(before, self.snapshot(), "page_invalid 零写入")
        self.assert_no_journal()


class PurgeInlineBudgetTest(PurgeCase):
    def test_inline_budget_is_cumulative_across_entries(self):
        entries = []
        real_commit = journal.commit

        def spy(root, op, items):
            entries.extend(items)
            return real_commit(root, op, items)

        def encoded_size(data):
            return 4 * ((len(data) + 2) // 3)

        budget = encoded_size(self.read(self.source)) + encoded_size(
            self.read(self.summary)
        ) - 1
        with unittest.mock.patch.object(
            delete_doc, "PURGE_INLINE_TOTAL_MAX_BYTES", budget
        ), unittest.mock.patch.object(
            delete_doc.journal, "commit", side_effect=spy
        ):
            code, envelope, stderr = self.delete(
                "--path", self.source, "--purge", "--yes"
            )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"], envelope)
        moves = [entry for entry in entries if entry["kind"] == "move"]
        deletes = [entry for entry in entries if entry["kind"] == "delete"]
        self.assertEqual(1, len(moves), "第二条累计后超预算，必须转 move")
        self.assertEqual(2, len(deletes), "首条与后续小文件留在内联预算内")
        self.assertEqual([self.summary], [entry["move_from"] for entry in moves])
        self.assertEqual(1, len(envelope["data"]["moved"]))
        self.assertEqual(2, len(envelope["data"]["removed"]))
        self.assertEqual([], self.ledger_rows())


class PurgeLargeFileTest(PurgeCase):
    def test_large_file_uses_move_entry_and_temp_subtree_is_cleaned(self):
        entries = []
        real_commit = journal.commit

        def spy(root, op, items):
            entries.extend(items)
            return real_commit(root, op, items)

        with unittest.mock.patch.object(
            delete_doc, "PURGE_INLINE_TOTAL_MAX_BYTES", 1
        ), unittest.mock.patch.object(
            delete_doc.journal, "commit", side_effect=spy
        ):
            code, envelope, stderr = self.delete(
                "--path", self.source, "--purge", "--yes"
            )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        moves = [entry for entry in entries if entry["kind"] == "move"]
        self.assertTrue(moves, "大文件必须走 move 条目")
        self.assertTrue(
            all("/.purge/" in entry["move_to"] for entry in moves)
        )
        self.assertTrue(envelope["data"]["moved"])
        self.assertEqual([], envelope["data"]["removed"])
        # 提交成功后 best-effort 清理临时子树：回收站日期目录下不再有 .purge
        purge_root = os.path.join(self.root, *RECYCLE.split("/"), ".purge")
        self.assertFalse(os.path.exists(purge_root), "临时子树应被清理")
        self.assertEqual([], self.ledger_rows())


if __name__ == "__main__":
    unittest.main()
