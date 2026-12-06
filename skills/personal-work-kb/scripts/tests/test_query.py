"""``catalog_query.py`` 检索层（T012，FR-022～FR-026，contracts/skill-cli.md §5）。

断言对象是 CLI 契约行为，不是实现细节：

- 默认最多 5 条、``total`` 是截断前计数、第 6 条不返回；``--limit`` 只收 1–5；
- ``--keyword`` 对 标题/文号/发文机关/摘要页正文 做大小写不敏感子串匹配；
- 默认状态不含 ``已删除``；显式 ``--status 已删除`` 才查；
- 别名命中时别名与规范名同时参与，``data.query.aliases`` 回报规范名；
- 模式：``catalog`` 不读正文、``context`` 给前 4000 字、``reference`` 必须给
  ``--type`` 且不足 3 篇时给固定 hint；
- 无命中返回空集 + hint，退出 0；未编译行的 ``digest_page`` 为 null；
- 排序 score 降序 → 日期降序（空值最后）→ 标题升序；
- 只读：运行前后知识库文件哈希不变。
"""

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest

from scripts import catalog_query
from scripts.lib import constants, schema, tsv

SCHEMA_TEXT = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}}, ensure_ascii=False)
    + "\n```\n\n## 别名表\n\n| 别名 | 规范名 |\n|---|---|\n"
    + "| 反诈 | 电信网络诈骗 |\n| 两卡 | 电话卡、银行卡 |\n"
)

SCHEMA_NO_ALIASES = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}}, ensure_ascii=False)
    + "\n```\n"
)

SCHEMA_BAD_ALIAS_ROW = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}}, ensure_ascii=False)
    + "\n```\n\n## 别名表\n\n| 别名 | 规范名 |\n|---|---|\n"
    + "| 反诈 | 电信网络诈骗 |\n| 只有一列 |\n| 甲 | 乙 | 丙 |\n"
)


def make_row(path, title, **overrides):
    """构造合法台账行；``overrides`` 覆盖默认字段。"""
    values = {
        "标题": title,
        "类型": "其他",
        "来源": "收集",
        "日期": "2026-01-01",
        "文号": "",
        "发文机关": "",
        "业务条线/警种": "",
        "密级": "未标注",
        "状态": "归档",
        "存放位置": "raw",
        "原文路径": path,
        "正文路径": "",
        "摘要页": "",
        "消化状态": "已登记",
        "登记时间": "2026-01-01T10:00:00+08:00",
        "更新时间": "2026-01-01T10:00:00+08:00",
    }
    values.update(overrides)
    values["原文路径"] = path
    return values


class QueryTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-query-")
        self.root = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))

    # ---- 测试辅助 -------------------------------------------------

    def abspath(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write(self, relative, data):
        path = self.abspath(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)

    def write_text(self, relative, text):
        self.write(relative, text.encode("utf-8"))

    def write_text_cache(self, content):
        sha = hashlib.sha256(content.encode("utf-8")).hexdigest()
        relative = ".kb-text/%s.txt" % sha
        self.write_text(relative, content)
        return relative, sha

    def write_ledger(self, *rows):
        self.write(constants.LEDGER_NAME, tsv.render_rows(list(rows)))

    def read(self, relative):
        with open(self.abspath(relative), "rb") as handle:
            return handle.read()

    def snapshot(self):
        result = {}
        for base, _dirnames, filenames in os.walk(self.root):
            for name in filenames:
                path = os.path.join(base, name)
                relative = os.path.relpath(path, self.root).replace(os.sep, "/")
                with open(path, "rb") as handle:
                    result[relative] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def run_query(self, *extra):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = catalog_query.main(["--root", self.root] + list(extra))
        text = stdout.getvalue()
        envelope = json.loads(text) if text.strip() else None
        return code, envelope, stderr.getvalue()

    def ok_query(self, *extra):
        code, envelope, stderr = self.run_query(*extra)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"], envelope)
        self.assertEqual("ok", envelope["code"])
        return envelope["data"]


class DefaultLimitTest(QueryTestBase):
    def test_default_returns_five_and_sixth_is_not_returned(self):
        rows = [
            make_row(
                "raw/documents/其他/%d.md" % number,
                "文档%d" % number,
                日期="2026-06-0%d" % number,
            )
            for number in range(1, 7)
        ]
        self.write_ledger(*rows)

        data = self.ok_query()

        self.assertEqual(5, len(data["matches"]))
        self.assertEqual(6, data["total"])
        self.assertTrue(data["truncated"])
        self.assertEqual(
            ["2026-06-06", "2026-06-05", "2026-06-04", "2026-06-03", "2026-06-02"],
            [match["date"] for match in data["matches"]],
        )
        self.assertNotIn("文档1", [match["title"] for match in data["matches"]])
        self.assertTrue(data["hint"])

    def test_limit_outside_one_to_five_is_bad_limit_exit_two(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "通知"))
        for value in ("6", "0", "-1"):
            with self.subTest(limit=value):
                code, envelope, _ = self.run_query("--limit", value)
                self.assertEqual(2, code)
                self.assertFalse(envelope["ok"])
                self.assertEqual("bad_limit", envelope["code"])
                self.assertEqual("bad_limit", envelope["errors"][0]["code"])


class FilterTest(QueryTestBase):
    def test_keyword_matches_title_doc_no_unit_and_digest_body(self):
        digest = "wiki/sources/digest.md"
        self.write_text(digest, "# 摘要页\n\n正文提到反诈工作。\n")
        rows = [
            make_row("raw/documents/其他/a.md", "反诈整治方案"),
            make_row("raw/documents/其他/b.md", "普通方案", 文号="反诈字〔2026〕1号"),
            make_row("raw/documents/其他/c.md", "普通方案", 发文机关="反诈中心"),
            make_row("raw/documents/其他/d.md", "普通方案", 摘要页=digest),
            make_row("raw/documents/其他/e.md", "普通方案"),
        ]
        self.write_ledger(*rows)

        data = self.ok_query("--keyword", "反诈")

        self.assertEqual(4, data["total"])
        by_source = {match["source_path"]: match for match in data["matches"]}
        self.assertEqual(["标题"], by_source["raw/documents/其他/a.md"]["matched_in"])
        self.assertEqual(["文号"], by_source["raw/documents/其他/b.md"]["matched_in"])
        self.assertEqual(
            ["发文机关"], by_source["raw/documents/其他/c.md"]["matched_in"]
        )
        self.assertEqual(["摘要页"], by_source["raw/documents/其他/d.md"]["matched_in"])
        self.assertNotIn("raw/documents/其他/e.md", by_source)

    def test_keyword_is_case_insensitive(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "ABC 工作通报"))
        data = self.ok_query("--keyword", "abc")
        self.assertEqual(1, data["total"])
        self.assertEqual(["标题"], data["matches"][0]["matched_in"])

    def test_status_default_excludes_deleted_and_explicit_status_includes_it(self):
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "归档通知"),
            make_row(
                "raw/_回收站/b.md",
                "已删除通知",
                状态="已删除",
                存放位置="回收站",
            ),
        )

        default = self.ok_query()
        self.assertEqual(1, default["total"])
        self.assertEqual("归档通知", default["matches"][0]["title"])

        explicit = self.ok_query("--status", "已删除")
        self.assertEqual(1, explicit["total"])
        self.assertEqual("已删除通知", explicit["matches"][0]["title"])

        both = self.ok_query("--status", "归档,已删除")
        self.assertEqual(2, both["total"])
        self.assertEqual(set(["归档通知", "已删除通知"]), {m["title"] for m in both["matches"]})

    def test_type_year_unit_and_classification_filters(self):
        self.write_ledger(
            make_row(
                "raw/documents/方案计划/a.md",
                "甲",
                **{
                    "类型": "方案",
                    "日期": "2026-03-01",
                    "业务条线/警种": "刑侦",
                    "密级": "内部",
                }
            ),
            make_row(
                "raw/documents/上级文件/b.md",
                "乙",
                **{
                    "类型": "上级文件",
                    "日期": "2025-03-01",
                    "业务条线/警种": "治安",
                    "密级": "公开",
                }
            ),
        )
        checks = (
            (("--type", "方案"), ["甲"]),
            (("--year", "2026"), ["甲"]),
            (("--unit", "治安"), ["乙"]),
            (("--classification", "公开"), ["乙"]),
        )
        for extra, expected in checks:
            with self.subTest(extra=extra):
                data = self.ok_query(*extra)
                self.assertEqual(expected, [match["title"] for match in data["matches"]])

    def test_invalid_type_classification_year_or_status_is_usage_error(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "通知"))
        checks = (
            ("--type", "不存在的类型"),
            ("--classification", "不存在的密级"),
            ("--year", "26"),
            ("--year", "20266"),
            ("--status", "不存在的状态"),
            ("--status", ""),
        )
        for extra in checks:
            with self.subTest(extra=extra):
                code, envelope, _ = self.run_query(*extra)
                self.assertEqual(2, code)
                self.assertFalse(envelope["ok"])
                self.assertEqual("usage_error", envelope["code"])


class AliasTest(QueryTestBase):
    def test_alias_and_canonical_both_participate_and_mapping_is_reported(self):
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "反诈宣传方案"),
            make_row("raw/documents/其他/b.md", "电信网络诈骗整治方案"),
        )

        data = self.ok_query("--keyword", "反诈")

        self.assertEqual(2, data["total"])
        self.assertEqual(
            {"反诈宣传方案", "电信网络诈骗整治方案"},
            {match["title"] for match in data["matches"]},
        )
        self.assertEqual({"反诈": "电信网络诈骗"}, data["query"]["aliases"])

    def test_canonical_keyword_does_not_report_alias_mapping(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "电信网络诈骗整治方案"))
        data = self.ok_query("--keyword", "电信网络诈骗")
        self.assertEqual(1, data["total"])
        self.assertEqual({}, data["query"]["aliases"])


class LoadAliasesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-alias-")
        self.root = self._tmp.name
        self.addCleanup(self._tmp.cleanup)

    def write_schema(self, text):
        with open(os.path.join(self.root, ".kb-schema.md"), "wb") as handle:
            handle.write(text.encode("utf-8"))

    def test_missing_alias_section_means_no_aliases(self):
        self.write_schema(SCHEMA_NO_ALIASES)
        self.assertEqual(({}, []), schema.load_aliases(self.root))

    def test_valid_and_invalid_rows(self):
        self.write_schema(SCHEMA_BAD_ALIAS_ROW)
        aliases, warnings = schema.load_aliases(self.root)
        self.assertEqual({"反诈": "电信网络诈骗"}, aliases)
        self.assertEqual(["alias_row_invalid"] * 2, [item["code"] for item in warnings])


class ModeTest(QueryTestBase):
    def test_unknown_mode_and_reference_without_type_are_bad_mode(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "通知"))
        for extra in (("--mode", "unknown"), ("--mode", "reference")):
            with self.subTest(extra=extra):
                code, envelope, _ = self.run_query(*extra)
                self.assertEqual(2, code)
                self.assertEqual("bad_mode", envelope["code"])

    def test_reference_returns_same_type_and_hints_when_fewer_than_three(self):
        self.write_ledger(
            make_row("raw/documents/方案计划/a.md", "方案甲", 类型="方案"),
            make_row("raw/documents/方案计划/b.md", "方案乙", 类型="方案"),
            make_row("raw/documents/上级文件/c.md", "上级丙", 类型="上级文件"),
        )
        data = self.ok_query("--mode", "reference", "--type", "方案")
        self.assertEqual(2, data["total"])
        self.assertEqual(2, len(data["matches"]))
        self.assertEqual("同类旧文不足 3 篇，可放宽类型或先登记更多", data["hint"])
        self.assertTrue(all(match["type"] == "方案" for match in data["matches"]))

    def test_reference_respects_limit(self):
        rows = [
            make_row("raw/documents/方案计划/%d.md" % number, "方案%d" % number, 类型="方案")
            for number in range(1, 5)
        ]
        self.write_ledger(*rows)
        data = self.ok_query("--mode", "reference", "--type", "方案", "--limit", "3")
        self.assertEqual(4, data["total"])
        self.assertEqual(3, len(data["matches"]))
        self.assertTrue(data["truncated"])

    def test_catalog_returns_metadata_only_without_excerpt(self):
        text_path, _sha = self.write_text_cache("通知正文\n")
        self.write_ledger(
            make_row(
                "raw/documents/其他/a.md",
                "通知",
                正文路径=text_path,
                摘要页="wiki/sources/a.md",
            )
        )
        self.write_text("wiki/sources/a.md", "摘要页正文\n")
        before = self.snapshot()

        data = self.ok_query("--mode", "catalog", "--keyword", "通知")

        self.assertEqual(1, data["total"])
        self.assertIsNone(data["matches"][0]["excerpt"])
        self.assertEqual(before, self.snapshot())

    def test_context_appends_first_four_thousand_characters(self):
        content = "通知" + "甲" * 5000
        text_path, _sha = self.write_text_cache(content)
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "通知", 正文路径=text_path)
        )

        data = self.ok_query("--mode", "context", "--keyword", "通知")

        match = data["matches"][0]
        self.assertEqual(content[:4000], match["context"])
        self.assertEqual(4000, len(match["context"]))
        self.assertIn("通知", match["excerpt"])

    def test_search_excerpt_is_at_most_two_hundred_chars_around_first_hit(self):
        content = "甲" * 300 + "反诈关键词" + "乙" * 300 + "\n"
        text_path, _sha = self.write_text_cache(content)
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "反诈标题", 正文路径=text_path)
        )
        data = self.ok_query("--keyword", "反诈")
        excerpt = data["matches"][0]["excerpt"]
        self.assertLessEqual(len(excerpt), constants.QUERY_EXCERPT_CHARS)
        self.assertIn("反诈关键词", excerpt)
        self.assertNotEqual(excerpt, content.strip())

    def test_search_excerpt_falls_back_to_digest_page(self):
        digest = "wiki/sources/a.md"
        self.write_text(digest, "摘要页正文提到反诈。\n")
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "反诈标题", 摘要页=digest)
        )
        data = self.ok_query("--keyword", "反诈")
        self.assertIn("反诈", data["matches"][0]["excerpt"])

    def test_uncompiled_digest_page_and_absent_text_are_null(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "反诈标题"))
        data = self.ok_query("--keyword", "反诈")
        match = data["matches"][0]
        self.assertIsNone(match["digest_page"])
        self.assertIsNone(match["text_path"])
        self.assertIsNone(match["sha256"])

    def test_text_path_and_sha256_come_from_ledger(self):
        text_path, sha = self.write_text_cache("反诈正文\n")
        self.write_ledger(
            make_row(
                "raw/documents/其他/a.md",
                "反诈标题",
                正文路径=text_path,
                摘要页="wiki/sources/a.md",
            )
        )
        self.write_text("wiki/sources/a.md", "摘要\n")
        data = self.ok_query("--keyword", "反诈")
        match = data["matches"][0]
        self.assertEqual(text_path, match["text_path"])
        self.assertEqual(sha, match["sha256"])
        self.assertEqual("wiki/sources/a.md", match["digest_page"])

    def test_no_match_is_ok_with_empty_matches_and_hint(self):
        self.write_ledger(make_row("raw/documents/其他/a.md", "通知"))
        code, envelope, _ = self.run_query("--keyword", "库里没有的主题")
        self.assertEqual(0, code)
        self.assertTrue(envelope["ok"])
        self.assertEqual([], envelope["data"]["matches"])
        self.assertEqual(0, envelope["data"]["total"])
        self.assertFalse(envelope["data"]["truncated"])
        self.assertIn("没有找到", envelope["data"]["hint"])


class OrderingTest(QueryTestBase):
    def test_score_then_date_then_title(self):
        self.write_ledger(
            make_row(
                "raw/documents/其他/a.md",
                "通知A",
                日期="2026-01-01",
                文号="通知字〔2026〕1号",
            ),
            make_row("raw/documents/其他/b.md", "通知B", 日期="2026-03-01"),
            make_row("raw/documents/其他/c.md", "通知C", 日期="2026-02-01"),
            make_row("raw/documents/其他/d.md", "通知D", 日期="2026-02-01"),
        )
        data = self.ok_query("--keyword", "通知")
        self.assertEqual(
            ["通知A", "通知B", "通知C", "通知D"],
            [match["title"] for match in data["matches"]],
        )
        self.assertEqual([2, 1, 1, 1], [match["score"] for match in data["matches"]])

    def test_empty_date_sorts_last(self):
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "通知有日期", 日期="2020-01-01"),
            make_row("raw/documents/其他/b.md", "通知无日期", 日期=""),
        )
        data = self.ok_query("--keyword", "通知")
        self.assertEqual(
            ["通知有日期", "通知无日期"],
            [match["title"] for match in data["matches"]],
        )


class ReadOnlyTest(QueryTestBase):
    def test_all_modes_leave_every_file_unchanged(self):
        text_path, _sha = self.write_text_cache("通知正文\n")
        self.write_text("wiki/sources/a.md", "摘要页正文\n")
        self.write_ledger(
            make_row(
                "raw/documents/其他/a.md",
                "通知",
                正文路径=text_path,
                摘要页="wiki/sources/a.md",
            )
        )
        before = self.snapshot()
        for extra in (
            ("--keyword", "通知", "--mode", "search"),
            ("--keyword", "通知", "--mode", "catalog"),
            ("--keyword", "通知", "--mode", "context"),
            ("--mode", "reference", "--type", "其他"),
        ):
            with self.subTest(extra=extra):
                self.ok_query(*extra)
                self.assertEqual(before, self.snapshot())


class StartupTest(QueryTestBase):
    def test_missing_schema_is_schema_missing_exit_two(self):
        os.remove(self.abspath(".kb-schema.md"))
        code, envelope, _ = self.run_query()
        self.assertEqual(2, code)
        self.assertEqual("schema_missing", envelope["code"])

    def test_bad_ledger_header_is_ledger_invalid_exit_two(self):
        self.write(constants.LEDGER_NAME, "坏表头\n".encode("utf-8"))
        code, envelope, _ = self.run_query()
        self.assertEqual(2, code)
        self.assertEqual("ledger_invalid", envelope["code"])

    def test_digest_page_path_outside_root_is_rejected(self):
        outside = os.path.join(tempfile.gettempdir(), "pwk-query-outside.md")
        with open(outside, "wb") as handle:
            handle.write("反诈\n".encode("utf-8"))
        self.addCleanup(os.remove, outside)
        self.write_ledger(
            make_row("raw/documents/其他/a.md", "反诈标题", 摘要页="../pwk-query-outside.md")
        )
        code, envelope, _ = self.run_query("--keyword", "反诈")
        self.assertEqual(1, code)
        self.assertEqual("path_outside_root", envelope["code"])


if __name__ == "__main__":
    unittest.main()
