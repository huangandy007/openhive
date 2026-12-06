"""``extract_text.py`` 正文抽取行为（T008，FR-012 / FR-015 / FR-016）。

覆盖 docx / xlsx / html / md / txt / csv / pdf、标题推导、``.kb-text`` 写入
与不重写、截断 warning、路径限制、错误码与 journal 启动恢复。

全部用例在 ``tempfile.TemporaryDirectory`` 内运行，不读、不写仓库。
"""

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest

from scripts import extract_text
from scripts.tests import fixtures


def _run(argv):
    """跑 ``main``，返回 ``(exit_code, envelope, stderr)``。"""
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = extract_text.main(argv)
    payload = stdout.getvalue()
    envelope = json.loads(payload) if payload.strip() else None
    return code, envelope, stderr.getvalue()


class _RootCase(unittest.TestCase):
    def setUp(self):
        self._temp = tempfile.TemporaryDirectory(prefix="pwk-extract-")
        self.root = self._temp.name
        self.addCleanup(self._temp.cleanup)
        # 契约 §0.5：所有脚本启动即要求合法 schema；默认写一份全量 limits 的配置。
        self.schema({})

    def write(self, relative, data):
        return fixtures.write_bytes(
            os.path.join(self.root, *relative.split("/")), data
        )

    def read_text_file(self, relative):
        path = os.path.join(self.root, *relative.split("/"))
        with open(path, "rb") as handle:
            return handle.read()

    def schema(self, limits, version=1):
        payload = {"limits": limits}
        if version is not None:
            payload["kb_schema_version"] = version
        self.write(
            ".kb-schema.md",
            (
                "# 知识库配置\n\n```json\n%s\n```\n"
                % json.dumps(payload, ensure_ascii=False)
            ).encode("utf-8"),
        )

    def extract(self, relative, *extra):
        return _run(["--root", self.root, "--path", relative] + list(extra))

    def extracted_text(self, envelope):
        return self.read_text_file(envelope["data"]["text_path"]).decode("utf-8")


class DocxExtractionTest(_RootCase):
    def test_fr_012_docx_maps_tab_break_paragraph_and_table_to_text(self):
        """FR-012: docx 段落、``w:tab``、``w:br`` 与表格行都要抽出。"""
        self.write(
            "raw/documents/上级文件/通知.docx",
            fixtures.build_docx(
                paragraphs=[
                    "关于测试的通知",
                    ["甲", fixtures.TAB, "乙", fixtures.BR, "丙"],
                ],
                table=[["A1", "B1"], ["A2", "B2"]],
            ),
        )
        code, envelope, _ = self.extract("raw/documents/上级文件/通知.docx")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("ok", envelope["code"])
        data = envelope["data"]
        self.assertEqual("raw/documents/上级文件/通知.docx", data["path"])
        self.assertEqual("docx", data["format"])
        self.assertEqual(64, len(data["sha256"]))
        self.assertEqual([], data["sheets"])
        self.assertFalse(data["truncated"])
        text = self.extracted_text(envelope)
        self.assertIn("关于测试的通知", text)
        self.assertIn("甲\t乙\n丙", text)
        self.assertIn("A1\tB1\nA2\tB2", text)
        self.assertEqual(len(text), data["chars"])

    def test_fr_012_docx_title_hint_is_first_non_empty_paragraph(self):
        """FR-012 / data-model §3.3: 标题取首个非空段落，且 ≤ 80 字。"""
        self.write(
            "raw/documents/上级文件/通知.docx",
            fixtures.build_docx(paragraphs=["   ", "  关于测试的通知  ", "正文"]),
        )
        code, envelope, _ = self.extract("raw/documents/上级文件/通知.docx")
        self.assertEqual(0, code, envelope)
        self.assertEqual("关于测试的通知", envelope["data"]["title_hint"])

    def test_docx_title_hint_is_capped_at_eighty_characters(self):
        long_title = "字" * 100
        self.write(
            "raw/notes/长标题.docx", fixtures.build_docx(paragraphs=[long_title])
        )
        code, envelope, _ = self.extract("raw/notes/长标题.docx")
        self.assertEqual(0, code, envelope)
        self.assertEqual(long_title[:80], envelope["data"]["title_hint"])
        self.assertEqual(80, len(envelope["data"]["title_hint"]))

    def test_docx_title_hint_falls_back_to_filename_stem(self):
        """data-model §3.3: 无可用段落时回退文件名去扩展名。"""
        self.write(
            "raw/notes/会议纪要.docx",
            fixtures.build_docx(paragraphs=["", "   "]),
        )
        code, envelope, _ = self.extract("raw/notes/会议纪要.docx")
        self.assertEqual(0, code, envelope)
        self.assertEqual("会议纪要", envelope["data"]["title_hint"])
        self.assertEqual(0, envelope["data"]["chars"])
        self.assertEqual(b"", self.read_text_file(envelope["data"]["text_path"]))

    def test_docx_sdt_content_control_paragraphs_and_tables_are_kept(self):
        """docx 内容控件 ``w:sdt/w:sdtContent`` 内的段落/表格不得丢失。"""
        self.write(
            "raw/notes/控件.docx",
            fixtures.build_docx(
                paragraphs=[],
                sdt={
                    "paragraphs": [
                        "控件内段落",
                        ["控", fixtures.TAB, "件"],
                    ],
                    "table": [["C1", "C2"]],
                },
            ),
        )
        code, envelope, _ = self.extract("raw/notes/控件.docx")
        self.assertEqual(0, code, envelope)
        text = self.extracted_text(envelope)
        self.assertIn("控件内段落", text)
        self.assertIn("控\t件", text)
        self.assertIn("C1\tC2", text)
        self.assertEqual("控件内段落", envelope["data"]["title_hint"])

    def test_docx_invalid_when_file_is_not_a_zip(self):
        self.write("raw/notes/坏.docx", fixtures.bad_zip_bytes())
        code, envelope, _ = self.extract("raw/notes/坏.docx")
        self.assertEqual(1, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("docx_invalid", envelope["code"])
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-text")),
            "失败时不得写 .kb-text",
        )

    def test_docx_invalid_when_document_xml_is_missing(self):
        self.write(
            "raw/notes/缺正文.docx",
            fixtures.build_zip({"word/other.xml": "<x/>"}),
        )
        code, envelope, _ = self.extract("raw/notes/缺正文.docx")
        self.assertEqual(1, code)
        self.assertEqual("docx_invalid", envelope["code"])

    def test_unzip_too_large_is_rejected_before_extracting(self):
        self.schema({"max_unzip_bytes": 64})
        self.write(
            "raw/notes/压缩包.docx", fixtures.build_docx(paragraphs=["标题"])
        )
        code, envelope, _ = self.extract("raw/notes/压缩包.docx")
        self.assertEqual(1, code)
        self.assertEqual("unzip_too_large", envelope["code"])

    def test_file_too_large_uses_schema_limit(self):
        self.schema({"max_file_bytes": 16})
        self.write(
            "raw/notes/大文件.docx", fixtures.build_docx(paragraphs=["标题"])
        )
        code, envelope, _ = self.extract("raw/notes/大文件.docx")
        self.assertEqual(1, code)
        self.assertEqual("file_too_large", envelope["code"])


class XlsxExtractionTest(_RootCase):
    def test_fr_016_xlsx_outputs_sheet_name_header_row_count_and_rows(self):
        """FR-016: 至少输出工作表名、表头、行数与前若干行。"""
        self.write("raw/documents/考核数据/统计.xlsx", fixtures.build_xlsx())
        code, envelope, _ = self.extract("raw/documents/考核数据/统计.xlsx")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("xlsx", data["format"])
        self.assertEqual("统计", data["title_hint"])
        self.assertEqual(
            [
                {"name": "Sheet1", "rows": 2, "cols": 3},
                {"name": "Sheet2", "rows": 2, "cols": 2},
            ],
            data["sheets"],
        )
        text = self.extracted_text(envelope)
        self.assertIn("Sheet1", text)
        self.assertIn("姓名\t年龄\t金额", text)
        self.assertIn("张三\t30\t1000.5", text)
        self.assertIn("Sheet2", text)
        self.assertIn("项目\t值", text)
        self.assertIn("甲\t乙", text)

    def test_xlsx_sheets_follow_workbook_order(self):
        self.write(
            "raw/notes/顺序.xlsx",
            fixtures.build_xlsx(
                sheets=[
                    {"name": "第二表", "rows": [["k"], ["v"]]},
                    {"name": "第一表", "rows": [["x"]]},
                ]
            ),
        )
        code, envelope, _ = self.extract("raw/notes/顺序.xlsx")
        self.assertEqual(0, code, envelope)
        self.assertEqual(
            ["第二表", "第一表"],
            [sheet["name"] for sheet in envelope["data"]["sheets"]],
        )

    def test_xlsx_reads_inline_string_and_formula_string_cells(self):
        self.write(
            "raw/notes/特殊单元格.xlsx",
            fixtures.build_xlsx(
                sheets=[
                    {
                        "name": "特殊",
                        "rows": [
                            ["类型", "值"],
                            [
                                fixtures.inline_cell("内联"),
                                fixtures.str_cell("公式结果"),
                            ],
                        ],
                    }
                ]
            ),
        )
        code, envelope, _ = self.extract("raw/notes/特殊单元格.xlsx")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual(
            [{"name": "特殊", "rows": 2, "cols": 2}], data["sheets"]
        )
        self.assertIn("内联\t公式结果", self.extracted_text(envelope))

    def test_empty_xlsx_body_is_not_an_error(self):
        """裁定：xlsx 抽到空正文不是错误，chars=0、标题回退文件名。"""
        self.write("raw/notes/空簿.xlsx", fixtures.build_xlsx(sheets=[]))
        code, envelope, _ = self.extract("raw/notes/空簿.xlsx")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        data = envelope["data"]
        self.assertEqual(0, data["chars"])
        self.assertEqual("空簿", data["title_hint"])
        self.assertFalse(data["truncated"])

    def test_xlsx_invalid_when_file_is_not_a_zip(self):
        self.write("raw/notes/坏.xlsx", fixtures.bad_zip_bytes())
        code, envelope, _ = self.extract("raw/notes/坏.xlsx")
        self.assertEqual(1, code)
        self.assertEqual("xlsx_invalid", envelope["code"])

    def test_xlsx_invalid_when_workbook_is_missing(self):
        self.write(
            "raw/notes/缺工作簿.xlsx",
            fixtures.build_zip({"xl/worksheets/sheet1.xml": "<worksheet/>"}),
        )
        code, envelope, _ = self.extract("raw/notes/缺工作簿.xlsx")
        self.assertEqual(1, code)
        self.assertEqual("xlsx_invalid", envelope["code"])

    def test_xlsx_truncates_sheets_and_rows_with_warnings(self):
        self.schema(
            {
                "max_xlsx_sheets": 1,
                "max_xlsx_rows_per_sheet": 1,
                "max_xlsx_sheet_cells": 100,
                "max_xlsx_workbook_cells": 100,
            }
        )
        self.write("raw/notes/截断.xlsx", fixtures.build_xlsx())
        code, envelope, _ = self.extract("raw/notes/截断.xlsx")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertTrue(data["truncated"])
        codes = {warning["code"] for warning in data["warnings"]}
        self.assertIn("xlsx_sheets_truncated", codes)
        self.assertIn("xlsx_rows_truncated", codes)
        self.assertEqual(1, len(data["sheets"]))
        self.assertEqual(1, data["sheets"][0]["rows"])
        self.assertNotIn("张三", self.extracted_text(envelope))

    def test_xlsx_truncates_when_sheet_cells_exceed_limit(self):
        self.schema({"max_xlsx_sheet_cells": 2})
        self.write("raw/notes/格数.xlsx", fixtures.build_xlsx())
        code, envelope, _ = self.extract("raw/notes/格数.xlsx")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertTrue(data["truncated"])
        codes = {warning["code"] for warning in data["warnings"]}
        self.assertIn("xlsx_sheet_cells_truncated", codes)
        self.assertEqual(0, data["sheets"][0]["rows"])

    def test_xlsx_truncates_when_workbook_cells_exceed_limit(self):
        self.schema(
            {
                "max_xlsx_sheet_cells": 100,
                "max_xlsx_workbook_cells": 3,
            }
        )
        self.write("raw/notes/全簿.xlsx", fixtures.build_xlsx())
        code, envelope, _ = self.extract("raw/notes/全簿.xlsx")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertTrue(data["truncated"])
        codes = {warning["code"] for warning in data["warnings"]}
        self.assertIn("xlsx_workbook_cells_truncated", codes)


class TextFormatTest(_RootCase):
    def test_fr_012_html_skips_script_and_style_and_unescapes_entities(self):
        """FR-012: html 用标准库解析，script/style 不进正文，实体解码。"""
        self.write("raw/notes/网页.html", fixtures.build_html())
        code, envelope, _ = self.extract("raw/notes/网页.html")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("html", data["format"])
        self.assertEqual("测试标题", data["title_hint"])
        text = self.extracted_text(envelope)
        self.assertIn("第一段 & 实体", text)
        self.assertIn("第二段", text)
        self.assertNotIn("secret", text)
        self.assertNotIn("color: red", text)

    def test_fr_012_md_extracts_plain_text(self):
        self.write("raw/notes/笔记.md", fixtures.build_md())
        code, envelope, _ = self.extract("raw/notes/笔记.md")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("md", data["format"])
        self.assertEqual("测试标题", data["title_hint"])
        self.assertEqual("# 测试标题\n正文第一段", self.extracted_text(envelope))

    def test_title_hint_strips_markdown_heading_marker(self):
        """M12: 行首 Markdown 标题标记（``#{1,6}`` + 可选空白）不进标题。"""
        cases = (
            ("raw/notes/一级.md", "# 工作简报\n正文\n", "工作简报"),
            ("raw/notes/三级.md", "### 三级标题\n正文\n", "三级标题"),
            ("raw/notes/无标记.md", "工作简报\n正文\n", "工作简报"),
            ("raw/notes/纯井号.md", "#\n正文标题\n", "正文标题"),
        )
        for relative, text, expected in cases:
            with self.subTest(relative=relative):
                self.write(relative, text.encode("utf-8"))
                code, envelope, _ = self.extract(relative)
                self.assertEqual(0, code, envelope)
                self.assertEqual(expected, envelope["data"]["title_hint"])

    def test_title_hint_keeps_hash_marker_for_non_markdown_formats(self):
        """M12 收窄：只有 .md 去 Markdown 标题标记；csv/txt 的 ``#`` 是正文。"""
        self.write("raw/notes/编号.csv", fixtures.build_csv("#编号,名称\n1,张三\n"))
        code, envelope, _ = self.extract("raw/notes/编号.csv")
        self.assertEqual(0, code, envelope)
        self.assertEqual("#编号,名称", envelope["data"]["title_hint"])

        self.write("工作区/备注.txt", fixtures.build_txt("#备注\n正文\n"))
        code, envelope, _ = self.extract("工作区/备注.txt")
        self.assertEqual(0, code, envelope)
        self.assertEqual("#备注", envelope["data"]["title_hint"])

    def test_fr_012_txt_extracts_plain_text(self):
        self.write("工作区/草稿.txt", fixtures.build_txt("普通文本\n第二行\n"))
        code, envelope, _ = self.extract("工作区/草稿.txt")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("txt", data["format"])
        self.assertEqual("普通文本", data["title_hint"])
        self.assertEqual("普通文本\n第二行", self.extracted_text(envelope))

    def test_fr_012_csv_extracts_plain_text(self):
        self.write("raw/notes/名单.csv", fixtures.build_csv())
        code, envelope, _ = self.extract("raw/notes/名单.csv")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("csv", data["format"])
        self.assertEqual("姓名,年龄", data["title_hint"])
        self.assertIn("张三,30", self.extracted_text(envelope))

    def test_encoding_falls_back_from_utf8_to_gbk(self):
        """research D4: 文本先 UTF-8、失败再 GBK。"""
        self.write("raw/notes/旧编码.txt", fixtures.build_gbk_txt("中文内容\n"))
        code, envelope, _ = self.extract("raw/notes/旧编码.txt")
        self.assertEqual(0, code, envelope)
        self.assertEqual("中文内容", envelope["data"]["title_hint"])
        self.assertEqual("中文内容", self.extracted_text(envelope))

    def test_encoding_failed_when_neither_utf8_nor_gbk_decodes(self):
        self.write("raw/notes/乱码.txt", b"\xff\xff")
        code, envelope, _ = self.extract("raw/notes/乱码.txt")
        self.assertEqual(1, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("encoding_failed", envelope["code"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_empty_text_falls_back_to_filename_stem_for_title(self):
        self.write("raw/notes/空文件.md", b"")
        code, envelope, _ = self.extract("raw/notes/空文件.md")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual(0, data["chars"])
        self.assertEqual("空文件", data["title_hint"])


class BinaryTextTest(_RootCase):
    """research D4 / case-text.ts:37-50：纯文本层要拦「疑似二进制」。"""

    def test_utf16le_text_is_rejected_as_binary(self):
        self.write(
            "raw/notes/utf16.txt", fixtures.build_utf16le_txt("plain text")
        )
        code, envelope, _ = self.extract("raw/notes/utf16.txt")
        self.assertEqual(1, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("encoding_failed", envelope["code"])
        self.assertIn("疑似二进制", envelope["message"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_nul_bytes_are_rejected_as_binary(self):
        # 文件名避开 Windows 保留名 NUL（否则 relpath 会把它当设备路径）。
        self.write("raw/notes/含零字节.txt", b"abc\x00def")
        code, envelope, _ = self.extract("raw/notes/含零字节.txt")
        self.assertEqual(1, code)
        self.assertEqual("encoding_failed", envelope["code"])
        self.assertIn("疑似二进制", envelope["message"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_control_character_ratio_above_one_percent_is_rejected(self):
        self.write("raw/notes/控制符.txt", b"a" * 50 + b"\x01" * 5)
        code, envelope, _ = self.extract("raw/notes/控制符.txt")
        self.assertEqual(1, code)
        self.assertEqual("encoding_failed", envelope["code"])

    def test_single_form_feed_in_long_log_is_not_rejected(self):
        """控制字符按比例判：单个 ``\\f`` 的老日志不得被拒。"""
        text = ("a" * 200) + "\f" + ("b" * 200) + "\n"
        self.write("raw/notes/老日志.txt", text.encode("utf-8"))
        code, envelope, _ = self.extract("raw/notes/老日志.txt")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual(401, envelope["data"]["chars"])


class PdfTest(_RootCase):
    def test_fr_015_pdf_returns_metadata_only_without_text(self):
        """FR-015: PDF 只记元数据，不抽正文、不声称全文索引。"""
        payload = fixtures.build_pdf()
        self.write("raw/documents/本人文章/论文.pdf", payload)
        code, envelope, _ = self.extract("raw/documents/本人文章/论文.pdf")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("pdf_metadata_only", envelope["code"])
        data = envelope["data"]
        self.assertEqual("pdf", data["format"])
        self.assertEqual(0, data["chars"])
        self.assertIsNone(data["text_path"])
        self.assertEqual("论文", data["title_hint"])
        self.assertEqual(len(payload), data["size"])
        self.assertEqual([], data["sheets"])
        self.assertFalse(data["truncated"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))


class WritingTest(_RootCase):
    def test_text_is_written_as_utf8_without_bom_under_sha_name(self):
        payload = fixtures.build_txt("内容\n")
        self.write("raw/notes/写入.txt", payload)
        code, envelope, _ = self.extract("raw/notes/写入.txt")
        self.assertEqual(0, code, envelope)
        expected_sha = hashlib.sha256(payload).hexdigest()
        data = envelope["data"]
        self.assertEqual(expected_sha, data["sha256"])
        self.assertEqual(".kb-text/%s.txt" % expected_sha, data["text_path"])
        raw = self.read_text_file(data["text_path"])
        self.assertEqual("内容".encode("utf-8"), raw)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))

    def test_no_write_skips_kb_text_directory(self):
        self.write("raw/notes/不写.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/不写.txt", "--no-write")
        self.assertEqual(0, code, envelope)
        self.assertIsNone(envelope["data"]["text_path"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_existing_text_file_is_not_rewritten(self):
        self.write("raw/notes/已存在.txt", fixtures.build_txt("原文\n"))
        code, first, _ = self.extract("raw/notes/已存在.txt")
        self.assertEqual(0, code, first)
        target = os.path.join(self.root, *first["data"]["text_path"].split("/"))
        fixtures.write_bytes(target, b"sentinel")
        before = os.stat(target).st_mtime_ns
        code, second, _ = self.extract("raw/notes/已存在.txt")
        self.assertEqual(0, code, second)
        with open(target, "rb") as handle:
            self.assertEqual(b"sentinel", handle.read(), "已存在的正文文件不得重写")
        self.assertEqual(before, os.stat(target).st_mtime_ns)
        self.assertEqual(first["data"]["text_path"], second["data"]["text_path"])

    def test_text_longer_than_max_chars_is_truncated_with_warning(self):
        self.write("raw/notes/截断.txt", fixtures.build_txt("0123456789"))
        code, envelope, _ = self.extract("raw/notes/截断.txt", "--max-chars", "5")
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual(5, data["chars"])
        self.assertTrue(data["truncated"])
        self.assertEqual(
            ["text_too_large"], [warning["code"] for warning in data["warnings"]]
        )
        self.assertEqual(b"01234", self.read_text_file(data["text_path"]))

    def test_schema_max_text_chars_is_used_when_smaller(self):
        self.schema({"max_text_chars": 4})
        self.write("raw/notes/上限.txt", fixtures.build_txt("0123456789"))
        code, envelope, _ = self.extract("raw/notes/上限.txt")
        self.assertEqual(0, code, envelope)
        self.assertEqual(4, envelope["data"]["chars"])
        self.assertTrue(envelope["data"]["truncated"])

    def test_max_chars_above_two_million_is_usage_error(self):
        self.write("raw/notes/参数.txt", fixtures.build_txt())
        code, envelope, _ = self.extract(
            "raw/notes/参数.txt", "--max-chars", "2000001"
        )
        self.assertEqual(2, code)
        self.assertEqual("usage_error", envelope["code"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_max_chars_zero_or_negative_is_usage_error(self):
        self.write("raw/notes/参数.txt", fixtures.build_txt())
        for value in ("0", "-1"):
            with self.subTest(max_chars=value):
                code, envelope, _ = self.extract(
                    "raw/notes/参数.txt", "--max-chars", value
                )
                self.assertEqual(2, code)
                self.assertEqual("usage_error", envelope["code"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))


class PathTest(_RootCase):
    def test_path_outside_root_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="pwk-outside-") as outside:
            target = os.path.join(outside, "外部.txt")
            with open(target, "wb") as handle:
                handle.write(fixtures.build_txt())
            code, envelope, _ = _run(
                ["--root", self.root, "--path", target]
            )
        self.assertEqual(1, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("path_outside_root", envelope["code"])

    def test_path_inside_root_but_outside_raw_and_workspace_is_usage_error(self):
        self.write("wiki/笔记.md", fixtures.build_md())
        code, envelope, _ = self.extract("wiki/笔记.md")
        self.assertEqual(2, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("usage_error", envelope["code"])

    def test_missing_path_is_usage_error_with_zero_writes(self):
        """裁定：--path 不存在 ⇒ usage_error 退出 2，不进入业务判定、零写入。"""
        self.write("台账.tsv", b"ledger")
        self.write(".kb-text/keep.txt", b"keep")
        before = sorted(os.listdir(os.path.join(self.root, ".kb-text")))
        code, envelope, _ = self.extract("raw/notes/不存在.txt")
        self.assertEqual(2, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("usage_error", envelope["code"])
        self.assertEqual(b"ledger", self.read_text_file("台账.tsv"))
        self.assertEqual(b"keep", self.read_text_file(".kb-text/keep.txt"))
        self.assertEqual(
            before, sorted(os.listdir(os.path.join(self.root, ".kb-text")))
        )

    def test_missing_root_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="pwk-root-") as directory:
            missing = os.path.join(directory, "nope")
            code, envelope, _ = _run(
                ["--root", missing, "--path", "raw/notes/a.txt"]
            )
        self.assertEqual(1, code)
        self.assertEqual("root_missing", envelope["code"])


class ErrorCodeTest(_RootCase):
    def test_fr_012_doc_and_xls_are_unsupported_with_save_as_hint(self):
        """FR-012: 不支持格式要给出「另存为 .docx/.xlsx」的下一步。"""
        self.write("raw/notes/旧文档.doc", b"old")
        self.write("raw/notes/旧表格.xls", b"old")
        for relative in ("raw/notes/旧文档.doc", "raw/notes/旧表格.xls"):
            with self.subTest(path=relative):
                code, envelope, _ = self.extract(relative)
                self.assertEqual(1, code)
                self.assertFalse(envelope["ok"])
                self.assertEqual("unsupported_format", envelope["code"])
                self.assertEqual("unsupported", envelope["data"].get("format"))
                self.assertIn("请另存为 .docx/.xlsx", envelope["message"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_unknown_extension_is_unsupported(self):
        self.write("raw/notes/幻灯片.pptx", b"old")
        code, envelope, _ = self.extract("raw/notes/幻灯片.pptx")
        self.assertEqual(1, code)
        self.assertEqual("unsupported_format", envelope["code"])

    def test_missing_schema_is_schema_missing_exit_two_zero_writes(self):
        """§0.5：没有 ``.kb-schema.md`` 必须失败，不得回退 constants。"""
        os.unlink(os.path.join(self.root, ".kb-schema.md"))
        self.write("raw/notes/a.txt", fixtures.build_txt())
        before = sorted(os.listdir(self.root))
        code, envelope, _ = self.extract("raw/notes/a.txt")
        self.assertEqual(2, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("schema_missing", envelope["code"])
        self.assertEqual(before, sorted(os.listdir(self.root)))
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))

    def test_schema_without_json_block_is_invalid(self):
        self.write(".kb-schema.md", b"# \xe6\xb2\xa1\xe6\x9c\x89 json\n")
        self.write("raw/notes/a.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/a.txt")
        self.assertEqual(2, code)
        self.assertEqual("schema_invalid", envelope["code"])

    def test_schema_missing_version_is_invalid(self):
        """契约 §0.5：``.kb-schema.md`` 存在时必须校验 ``kb_schema_version == 1``。"""
        self.schema({}, version=None)
        self.write("raw/notes/a.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/a.txt")
        self.assertEqual(2, code)
        self.assertEqual("schema_invalid", envelope["code"])

    def test_schema_version_other_than_one_is_invalid(self):
        self.schema({}, version=2)
        self.write("raw/notes/a.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/a.txt")
        self.assertEqual(2, code)
        self.assertEqual("schema_invalid", envelope["code"])

    def test_journal_recovery_runs_before_max_chars_validation(self):
        """契约 §0.5：启动即执行 journal.recover，早于参数值校验。"""
        self.write(".kb-journal.json", b"{broken")
        self.write("raw/notes/a.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/a.txt", "--max-chars", "0")
        self.assertEqual(2, code)
        self.assertEqual("journal_unrecoverable", envelope["code"])

    def test_journal_unrecoverable_exits_two_and_leaves_file_untouched(self):
        self.write(".kb-journal.json", b"{broken")
        self.write("raw/notes/a.txt", fixtures.build_txt())
        code, envelope, _ = self.extract("raw/notes/a.txt")
        self.assertEqual(2, code)
        self.assertEqual("journal_unrecoverable", envelope["code"])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-text")))


if __name__ == "__main__":
    unittest.main()
