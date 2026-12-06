"""台账 TSV 读写（T003，FR-008）。

断言对象是 ``lib/tsv.py`` 的契约行为，不是实现细节：

- 表头逐字 16 列、按表头名取列；表头/列数不符报 ``ledger_invalid``；
- 写入前把字段内 Tab / ``\\r\\n`` / ``\\n`` 归一为一个空格，UTF-8 无 BOM；
- 重复 ``原文路径`` 拒绝（``duplicate_path``）；
- ``update_row`` 只改指定列并自动刷新 ``更新时间``，其余行字节不变；
- ``remove_row`` 只删一行，缺失报 ``doc_not_found``。
"""

import os
import re
import shutil
import tempfile
import unittest

from scripts.lib import constants, fsops, tsv

LEDGER_NAME = "台账.tsv"
HEADER = "\t".join(constants.LEDGER_COLUMNS)
TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$")

ROW_ONE = {
    "标题": "夏季治安整治方案",
    "类型": "方案",
    "来源": "本人撰写",
    "日期": "2026-01-02",
    "文号": "",
    "发文机关": "",
    "业务条线/警种": "治安",
    "密级": "内部",
    "状态": "草稿",
    "存放位置": "raw",
    "原文路径": "raw/documents/方案计划/夏季治安整治方案.docx",
    "正文路径": "",
    "摘要页": "",
    "消化状态": "已登记",
    "登记时间": "2026-01-02T10:00:00+08:00",
    "更新时间": "2026-01-02T10:00:00+08:00",
}

ROW_TWO = dict(
    ROW_ONE,
    **{
        "标题": "上级反诈通报",
        "类型": "上级文件",
        "来源": "上级下发",
        "原文路径": "raw/documents/上级文件/反诈通报.docx",
        "登记时间": "2026-01-03T09:00:00+08:00",
        "更新时间": "2026-01-03T09:00:00+08:00",
    }
)


def _serialize(row):
    return "\t".join(row[column] for column in constants.LEDGER_COLUMNS)


def _ledger_bytes(*rows):
    lines = [HEADER] + [_serialize(row) for row in rows]
    return ("\n".join(lines) + "\n").encode("utf-8")


class LedgerTestCase(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="pwk-tsv-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.path = os.path.join(self.root, LEDGER_NAME)

    def write_ledger(self, *rows):
        fsops.atomic_write(self.path, _ledger_bytes(*rows))

    def read_bytes(self):
        with open(self.path, "rb") as handle:
            return handle.read()


class ReadHeaderTest(LedgerTestCase):
    def test_header_exact(self):
        self.write_ledger()
        ledger = tsv.read_ledger(self.root)
        self.assertEqual(list(constants.LEDGER_COLUMNS), ledger["header"])
        self.assertEqual([], ledger["rows"])
        self.assertEqual({}, ledger["by_path"])
        first_line = self.read_bytes().split(b"\n")[0]
        self.assertEqual(HEADER.encode("utf-8"), first_line)

    def test_read_returns_row_values_keyed_by_header_name(self):
        self.write_ledger(ROW_ONE)
        ledger = tsv.read_ledger(self.root)
        self.assertEqual(1, len(ledger["rows"]))
        row = ledger["rows"][0]
        for column in constants.LEDGER_COLUMNS:
            self.assertEqual(ROW_ONE[column], row[column], column)
        self.assertIs(row, ledger["by_path"][ROW_ONE["原文路径"]])

    def test_wrong_header_order_raises_ledger_invalid(self):
        columns = list(constants.LEDGER_COLUMNS)
        columns[0], columns[1] = columns[1], columns[0]
        fsops.atomic_write(
            self.path, ("\t".join(columns) + "\n").encode("utf-8")
        )
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.read_ledger(self.root)
        self.assertEqual("ledger_invalid", caught.exception.code)

    def test_wrong_column_count_raises_ledger_invalid_without_padding(self):
        line = "\t".join(ROW_ONE[column] for column in constants.LEDGER_COLUMNS[:-1])
        fsops.atomic_write(self.path, (HEADER + "\n" + line + "\n").encode("utf-8"))
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.read_ledger(self.root)
        self.assertEqual("ledger_invalid", caught.exception.code)

    def test_bom_is_rejected(self):
        fsops.atomic_write(self.path, b"\xef\xbb\xbf" + _ledger_bytes())
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.read_ledger(self.root)
        self.assertEqual("ledger_invalid", caught.exception.code)


class AppendRowTest(LedgerTestCase):
    def test_append_normalizes_tab_and_newlines_to_single_spaces(self):
        self.write_ledger()
        row = dict(ROW_ONE, 标题="反\t诈\r\n月\n报")
        returned = tsv.append_row(self.root, row)
        self.assertEqual(self.read_bytes(), returned)
        ledger = tsv.read_ledger(self.root)
        self.assertEqual("反 诈 月 报", ledger["rows"][0]["标题"])
        raw = self.read_bytes()
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "不得写 BOM")
        self.assertNotIn(b"\r", raw)
        data_line = raw.split(b"\n")[1]
        self.assertEqual(len(constants.LEDGER_COLUMNS), len(data_line.split(b"\t")))

    def test_append_rejects_duplicate_source_path(self):
        self.write_ledger(ROW_ONE)
        before = self.read_bytes()
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.append_row(self.root, dict(ROW_ONE, 标题="另一份"))
        self.assertEqual("duplicate_path", caught.exception.code)
        self.assertEqual(before, self.read_bytes(), "拒绝时不得改动文件")

    def test_append_rejects_invalid_enum_with_column_and_value(self):
        self.write_ledger()
        before = self.read_bytes()
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.append_row(self.root, dict(ROW_ONE, 状态="审核中"))
        self.assertEqual("ledger_invalid", caught.exception.code)
        self.assertIn("状态", str(caught.exception))
        self.assertIn("审核中", str(caught.exception))
        self.assertEqual(before, self.read_bytes())

    def test_append_requires_every_ledger_column(self):
        self.write_ledger()
        row = dict(ROW_ONE)
        del row["摘要页"]
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.append_row(self.root, row)
        self.assertEqual("ledger_invalid", caught.exception.code)

    def test_append_rejects_bad_date_and_timestamp_formats(self):
        cases = (
            ("日期", "2026/01/02"),
            ("日期", "2026-13-01"),
            ("登记时间", "2026-01-02 10:00:00"),
            ("更新时间", "2026-01-02T10:00:00"),
        )
        for column, value in cases:
            with self.subTest(column=column, value=value):
                self.write_ledger()
                before = self.read_bytes()
                with self.assertRaises(tsv.LedgerError) as caught:
                    tsv.append_row(self.root, dict(ROW_ONE, **{column: value}))
                self.assertEqual("ledger_invalid", caught.exception.code)
                self.assertIn(column, str(caught.exception))
                self.assertEqual(before, self.read_bytes())

    def test_append_allows_empty_date_and_timestamps(self):
        self.write_ledger()
        tsv.append_row(
            self.root, dict(ROW_ONE, 日期="", 登记时间="", 更新时间="")
        )
        row = tsv.read_ledger(self.root)["rows"][0]
        self.assertEqual("", row["日期"])
        self.assertEqual("", row["登记时间"])
        self.assertEqual("", row["更新时间"])


class UpdateRowTest(LedgerTestCase):
    def test_update_only_changes_patch_and_refreshes_timestamp(self):
        self.write_ledger(ROW_ONE, ROW_TWO)
        returned = tsv.update_row(
            self.root, ROW_ONE["原文路径"], {"状态": "定稿", "摘要页": "wiki/sources/a.md"}
        )
        self.assertEqual(self.read_bytes(), returned)
        ledger = tsv.read_ledger(self.root)
        updated = ledger["by_path"][ROW_ONE["原文路径"]]
        self.assertEqual("定稿", updated["状态"])
        self.assertEqual("wiki/sources/a.md", updated["摘要页"])
        self.assertEqual(ROW_ONE["标题"], updated["标题"])
        self.assertEqual(ROW_ONE["登记时间"], updated["登记时间"])
        self.assertNotEqual(ROW_ONE["更新时间"], updated["更新时间"])
        self.assertRegex(updated["更新时间"], TIMESTAMP_RE)
        self.assertEqual(ROW_ONE["原文路径"], updated["原文路径"])
        # 另一行逐字节不变。
        raw_lines = self.read_bytes().split(b"\n")
        self.assertEqual(_serialize(ROW_TWO).encode("utf-8"), raw_lines[2])

    def test_update_missing_path_raises_doc_not_found(self):
        self.write_ledger(ROW_ONE)
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.update_row(self.root, "raw/documents/不存在.docx", {"状态": "定稿"})
        self.assertEqual("doc_not_found", caught.exception.code)

    def test_update_rejects_invalid_enum(self):
        self.write_ledger(ROW_ONE)
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.update_row(self.root, ROW_ONE["原文路径"], {"状态": "审核中"})
        self.assertEqual("ledger_invalid", caught.exception.code)


class RemoveRowTest(LedgerTestCase):
    def test_remove_deletes_only_the_matching_row(self):
        self.write_ledger(ROW_ONE, ROW_TWO)
        returned = tsv.remove_row(self.root, ROW_ONE["原文路径"])
        self.assertEqual(self.read_bytes(), returned)
        ledger = tsv.read_ledger(self.root)
        self.assertEqual([ROW_TWO["原文路径"]], [row["原文路径"] for row in ledger["rows"]])
        self.assertNotIn(ROW_ONE["原文路径"].encode("utf-8"), self.read_bytes())
        self.assertIn(ROW_TWO["原文路径"].encode("utf-8"), self.read_bytes())

    def test_remove_missing_path_raises_doc_not_found(self):
        self.write_ledger(ROW_ONE)
        before = self.read_bytes()
        with self.assertRaises(tsv.LedgerError) as caught:
            tsv.remove_row(self.root, "raw/documents/不存在.docx")
        self.assertEqual("doc_not_found", caught.exception.code)
        self.assertEqual(before, self.read_bytes())


if __name__ == "__main__":
    unittest.main()
