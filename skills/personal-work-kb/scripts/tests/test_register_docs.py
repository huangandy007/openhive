"""台账 TSV 读写（T003，FR-008）。

断言对象是 ``lib/tsv.py`` 的契约行为，不是实现细节：

- 表头逐字 16 列、按表头名取列；表头/列数不符报 ``ledger_invalid``；
- 写入前把字段内 Tab / ``\\r\\n`` / ``\\n`` 归一为一个空格，UTF-8 无 BOM；
- 重复 ``原文路径`` 拒绝（``duplicate_path``）；
- ``update_row`` 只改指定列并自动刷新 ``更新时间``，其余行字节不变；
- ``remove_row`` 只删一行，缺失报 ``doc_not_found``。
"""

import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

from scripts import cache as cache_module
from scripts import init_kb, register_docs
from scripts.lib import constants, fsops, index, tsv
from scripts.tests import fixtures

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


INDEX_NAME = "index.md"
GENERATED_AT = "2026-12-06T15:40:00+08:00"
SKILL_ROOT = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
REBUILD_SCRIPT = os.path.join(SKILL_ROOT, "scripts", "rebuild_index.py")
INDEX_HEADINGS = (
    "## 总览",
    "## 按类型",
    "## 按年度",
    "## 按警种",
    "## 按密级",
    "## 最近登记（10）",
    "## 最近编译（10）",
    "## 待办",
)


def _row(number, **changes):
    """以 ROW_ONE 为底，生成编号唯一的台账行。"""
    row = dict(ROW_ONE)
    row["标题"] = "文档%02d" % number
    row["原文路径"] = "raw/documents/索引/%02d.docx" % number
    row.update(changes)
    return row


def _section(text, heading, next_heading=None):
    start = text.index(heading)
    if next_heading is None:
        return text[start:]
    return text[start : text.index(next_heading, start)]


class RenderIndexTest(LedgerTestCase):
    """FR-010：从台账渲染 index.md（计数口径与固定标题）。"""

    def test_fr010_empty_ledger_renders_zero_tables_and_fixed_headings(self):
        text = index.render_index([], generated_at=GENERATED_AT)
        self.assertTrue(text.startswith("# 知识库索引\n"))
        self.assertIn(
            "> 本文件由 rebuild_index.py 从 台账.tsv 生成，请勿手工修改。", text
        )
        self.assertIn("生成时间：%s" % GENERATED_AT, text)

        positions = [text.index(heading) for heading in INDEX_HEADINGS]
        self.assertEqual(sorted(positions), positions, "八个二级标题必须按序出现")

        overview = _section(text, "## 总览", "## 按类型")
        for metric in ("文档总数", "已登记", "已编译", "需复核", "需人工处理", "已删除"):
            self.assertIn("| %s | 0 |" % metric, overview)

        types = _section(text, "## 按类型", "## 按年度")
        for doc_type in constants.DOC_TYPES:
            self.assertIn("| %s | 0 |" % doc_type, types)

        years = _section(text, "## 按年度", "## 按警种")
        self.assertIn("| 未标注 | 0 |", years)

        units = _section(text, "## 按警种", "## 按密级")
        self.assertIn("| 未标注 | 0 |", units)

        classifications = _section(text, "## 按密级", "## 最近登记（10）")
        for classification in constants.CLASSIFICATIONS:
            self.assertIn("| %s | 0 |" % classification, classifications)

        self.assertIn("- 未编译：0 条", text)
        self.assertIn("- 需复核：0 条", text)
        self.assertIn("- 需人工处理：0 条", text)
        self.assertEqual(text, index.render_index([], generated_at=GENERATED_AT))

    def test_fr010_counts_in_library_only_and_keeps_deleted_separate(self):
        rows = [
            _row(
                1,
                类型="方案",
                日期="2025-03-01",
                **{
                    "业务条线/警种": "治安",
                    "密级": "内部",
                },
                状态="归档",
                消化状态="已登记",
                登记时间="2026-01-05T10:00:00+08:00",
                更新时间="2026-01-06T10:00:00+08:00",
            ),
            _row(
                2,
                类型="上级文件",
                日期="2026-02-01",
                **{
                    "业务条线/警种": "刑侦",
                    "密级": "未标注",
                },
                状态="归档",
                消化状态="已编译",
                登记时间="2026-01-07T10:00:00+08:00",
                更新时间="2026-01-08T10:00:00+08:00",
            ),
            _row(
                3,
                类型="方案",
                日期="",
                **{
                    "业务条线/警种": "",
                    "密级": "公开",
                },
                状态="草稿",
                消化状态="需复核",
                登记时间="",
                更新时间="",
            ),
            _row(
                4,
                类型="简报",
                日期="2026-05-01",
                **{
                    "业务条线/警种": "治安",
                    "密级": "秘密",
                },
                状态="归档",
                消化状态="需人工处理",
                登记时间="2026-01-09T10:00:00+08:00",
                更新时间="2026-01-09T10:00:00+08:00",
            ),
            _row(
                5,
                类型="简报",
                日期="2024-01-01",
                **{
                    "业务条线/警种": "治安",
                    "密级": "公开",
                },
                状态="已删除",
                消化状态="已登记",
                登记时间="2026-01-01T10:00:00+08:00",
                更新时间="2026-01-01T10:00:00+08:00",
            ),
        ]
        text = index.render_index(rows, generated_at=GENERATED_AT)

        overview = _section(text, "## 总览", "## 按类型")
        self.assertIn("| 文档总数 | 4 |", overview)
        self.assertIn("| 已登记 | 1 |", overview)
        self.assertIn("| 已编译 | 1 |", overview)
        self.assertIn("| 需复核 | 1 |", overview)
        self.assertIn("| 需人工处理 | 1 |", overview)
        self.assertIn("| 已删除 | 1 |", overview)

        types = _section(text, "## 按类型", "## 按年度")
        self.assertIn("| 方案 | 2 |", types)
        self.assertIn("| 上级文件 | 1 |", types)
        self.assertIn("| 简报 | 1 |", types, "已删除行不得计入在库分类")
        self.assertNotIn("| 简报 | 2 |", types)

        years = _section(text, "## 按年度", "## 按警种")
        self.assertIn("| 2025 | 1 |", years)
        self.assertIn("| 2026 | 2 |", years)
        self.assertLess(years.index("| 2025 |"), years.index("| 2026 |"))
        self.assertLess(
            years.index("| 2026 |"), years.index("| 未标注 |"), "未标注必须最后"
        )

        units = _section(text, "## 按警种", "## 按密级")
        self.assertIn("| 刑侦 | 1 |", units)
        self.assertIn("| 治安 | 2 |", units)
        self.assertLess(units.index("| 刑侦 |"), units.index("| 治安 |"))
        self.assertLess(
            units.index("| 治安 |"), units.index("| 未标注 |"), "未标注必须最后"
        )

        classifications = _section(text, "## 按密级", "## 最近登记（10）")
        ordered = [
            classifications.index("| %s |" % value)
            for value in constants.CLASSIFICATIONS
        ]
        self.assertEqual(sorted(ordered), ordered, "密级必须按 constants 顺序")
        self.assertIn("| 内部 | 1 |", classifications)
        self.assertIn("| 未标注 | 1 |", classifications)

    def test_fr010_recent_lists_skip_empty_timestamps_and_break_ties_by_path(self):
        rows = [
            _row(1, 标题="登记靠后", 登记时间="2026-01-02T10:00:00+08:00"),
            _row(2, 标题="同刻B", 登记时间="2026-01-03T10:00:00+08:00",
                 原文路径="raw/b.docx"),
            _row(3, 标题="同刻A", 登记时间="2026-01-03T10:00:00+08:00",
                 原文路径="raw/a.docx"),
            _row(4, 标题="空登记时间", 登记时间=""),
            _row(5, 标题="编译靠后", 更新时间="2026-01-04T10:00:00+08:00"),
            _row(6, 标题="空更新时间", 更新时间=""),
        ]
        text = index.render_index(rows, generated_at=GENERATED_AT)

        recent = _section(text, "## 最近登记（10）", "## 最近编译（10）")
        self.assertNotIn("空登记时间", recent)
        self.assertLess(recent.index("同刻A"), recent.index("同刻B"))
        self.assertLess(recent.index("同刻B"), recent.index("登记靠后"))

        compiled = _section(text, "## 最近编译（10）", "## 待办")
        self.assertNotIn("空更新时间", compiled)
        self.assertLess(compiled.index("编译靠后"), compiled.index("登记靠后"))

    def test_fr010_todo_lists_are_capped_at_20_with_overflow_line(self):
        rows = [
            _row(number, 消化状态="已登记", 原文路径="raw/documents/%02d.docx" % number)
            for number in range(25)
        ]
        text = index.render_index(rows, generated_at=GENERATED_AT)
        todo = _section(text, "## 待办")
        self.assertIn("- 未编译：25 条", todo)
        self.assertIn("等 5 条", todo)
        self.assertIn("00.docx", todo)
        self.assertIn("19.docx", todo)
        self.assertNotIn("20.docx", todo)
        self.assertEqual(
            20,
            len(
                [
                    line
                    for line in todo.splitlines()
                    if line.startswith("  - ") and line.endswith(".docx）")
                ]
            ),
        )


    def test_recycle_bin_row_is_not_counted_as_live(self):
        """状态非已删除但原文路径在回收站前缀下 ⇒ 不计入总数。"""
        normal = dict(ROW_ONE, 原文路径="raw/documents/方案计划/在库.md")
        recycle = dict(
            ROW_ONE,
            状态="归档",
            存放位置="回收站",
            原文路径="raw/_回收站/20261206/旧.md",
        )
        counts = index.compute_counts([normal, recycle])
        self.assertEqual(1, counts["total"])
        text = index.render_index([normal, recycle], generated_at=GENERATED_AT)
        self.assertIn("| 文档总数 | 1 |", text)

    @unittest.skipUnless(sys.platform == "win32", "大小写不敏感只在 Windows 成立")
    def test_recycle_prefix_comparison_is_case_insensitive_on_windows(self):
        normal = dict(ROW_ONE, 原文路径="raw/documents/方案计划/在库.md")
        recycle = dict(
            ROW_ONE,
            状态="归档",
            存放位置="回收站",
            原文路径="Raw/_回收站/20261206/旧.md",
        )
        self.assertEqual(1, index.compute_counts([normal, recycle])["total"])


class RebuildIndexCliTest(LedgerTestCase):
    """FR-010：rebuild_index.py 的 --check / --write 与 journal 提交。"""

    def setUp(self):
        super().setUp()
        fsops.atomic_write(
            os.path.join(self.root, ".kb-schema.md"),
            (
                "# 知识库配置\n\n```json\n%s\n```\n"
                % json.dumps(
                    {
                        "kb_schema_version": 1,
                        "limits": dict(constants.SCHEMA_LIMITS),
                    },
                    ensure_ascii=False,
                )
            ).encode("utf-8"),
        )

    def index_path(self):
        return os.path.join(self.root, INDEX_NAME)

    def run_cli(self, *arguments):
        result = subprocess.run(
            [sys.executable, REBUILD_SCRIPT, "--root", self.root] + list(arguments),
            cwd=SKILL_ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        payload = json.loads(result.stdout.decode("utf-8"))
        return result.returncode, payload, result.stderr.decode("utf-8", "replace")

    def run_cli_at(self, root, *arguments):
        return subprocess.run(
            [sys.executable, REBUILD_SCRIPT, "--root", root] + list(arguments),
            cwd=SKILL_ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )

    def read_index(self):
        with open(self.index_path(), "rb") as handle:
            return handle.read()

    def write_index_text(self, text):
        fsops.atomic_write(self.index_path(), text.encode("utf-8"))

    def test_fr010_cli_write_builds_index_and_check_is_clean(self):
        self.write_ledger(ROW_ONE)
        code, payload, stderr = self.run_cli()
        self.assertEqual(0, code, stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual("ok", payload["code"])
        self.assertEqual("index.md", payload["data"]["path"])
        self.assertTrue(payload["data"]["rebuilt"])
        self.assertFalse(payload["data"]["drift"])
        self.assertEqual(1, payload["data"]["counts"]["total"])

        written = self.read_index()
        self.assertTrue(written.startswith("# 知识库索引\n".encode("utf-8")))
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-journal.json")),
            "提交成功后不得留下 journal",
        )

        code, payload, stderr = self.run_cli("--check")
        self.assertEqual(0, code, stderr)
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["data"]["drift"])
        self.assertFalse(payload["data"]["rebuilt"])
        self.assertEqual(written, self.read_index(), "--check 不得改写文件")

    def test_rebuild_index_missing_root_is_root_missing_exit_one(self):
        """§0.5/错误表：``--root`` 不存在 ⇒ root_missing 退出 1，零写入。"""
        missing = os.path.join(self.root, "不存在", "nope")
        result = self.run_cli_at(missing)
        stdout = result.stdout.decode("utf-8")
        stderr = result.stderr.decode("utf-8", "replace")
        self.assertEqual(1, result.returncode, stderr)
        self.assertEqual(1, len(stdout.strip().splitlines()), stdout)
        payload = json.loads(stdout)
        self.assertFalse(payload["ok"])
        self.assertEqual("root_missing", payload["code"])
        self.assertEqual("root_missing", payload["errors"][0]["code"])
        self.assertFalse(os.path.exists(missing), "root_missing 必须零写入")

    def test_missing_schema_is_schema_missing_exit_two_zero_writes(self):
        """§0.5：rebuild_index 也必须在读台账/写索引前过 schema 闸。"""
        self.write_ledger(ROW_ONE)
        os.unlink(os.path.join(self.root, ".kb-schema.md"))
        before = _snapshot_tree(self.root)
        code, payload, _stderr = self.run_cli()
        self.assertEqual(2, code)
        self.assertFalse(payload["ok"])
        self.assertEqual("schema_missing", payload["code"])
        self.assertEqual(before, _snapshot_tree(self.root), "schema 缺失必须零写入")
        self.assertFalse(os.path.exists(self.index_path()))

    def test_fr010_cli_check_reports_drift_after_manual_edit(self):
        self.write_ledger(ROW_ONE)
        self.run_cli()
        with open(self.index_path(), "rb") as handle:
            original = handle.read()
        self.write_index_text(original.decode("utf-8") + "\n手工追加\n")

        code, payload, stderr = self.run_cli("--check")
        self.assertEqual(1, code, stderr)
        self.assertFalse(payload["ok"])
        self.assertEqual("index_drift", payload["code"])
        self.assertTrue(payload["data"]["drift"])
        self.assertFalse(payload["data"]["rebuilt"])
        self.assertIn("手工追加", self.read_index().decode("utf-8"))

    def test_fr010_cli_check_without_index_or_timestamp_reports_drift(self):
        self.write_ledger(ROW_ONE)
        code, payload, stderr = self.run_cli("--check")
        self.assertEqual(1, code, stderr)
        self.assertTrue(payload["data"]["drift"])
        self.assertFalse(os.path.exists(self.index_path()), "--check 不得创建文件")

        self.run_cli()
        stamped = self.read_index().decode("utf-8")
        self.write_index_text(stamped.replace("生成时间：", "生成时间不对："))
        code, payload, stderr = self.run_cli("--check")
        self.assertEqual(1, code, stderr)
        self.assertTrue(payload["data"]["drift"], "生成时间行缺失即视为漂移")

    def test_fr010_cli_rebuild_uses_journal_and_recovers_stale_prepared(self):
        self.write_ledger(ROW_ONE)
        self.run_cli()
        snapshot = self.read_index()
        corrupt = "这不是索引".encode("utf-8")

        import base64
        import hashlib

        from scripts.lib import journal

        # 上一轮 journal 半状态：旧内容（合法索引）已备份，新内容（坏文本）已落盘。
        journal.prepare(
            self.root,
            "index",
            [
                {
                    "kind": "write",
                    "path": "index.md",
                    "old_sha256": hashlib.sha256(snapshot).hexdigest(),
                    "old_content_b64": base64.b64encode(snapshot).decode("ascii"),
                    "new_sha256": hashlib.sha256(corrupt).hexdigest(),
                    "new_content_b64": base64.b64encode(corrupt).decode("ascii"),
                }
            ],
        )
        fsops.atomic_write(self.index_path(), corrupt)

        code, payload, stderr = self.run_cli("--check")
        self.assertEqual(0, code, stderr)
        self.assertTrue(payload["ok"])
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-journal.json")),
            "启动 recover 后不得残留 journal",
        )
        self.assertEqual(snapshot, self.read_index(), "prepared journal 应回滚旧内容")

        code, payload, stderr = self.run_cli()
        self.assertEqual(0, code, stderr)
        self.assertTrue(payload["data"]["rebuilt"])


# ---------------------------------------------------------------------------
# T009：批量登记、元数据、去重、缓存（FR-007～FR-017）
# ---------------------------------------------------------------------------

CACHE_NAME = ".kb-cache.json"
LOG_NAME = "log.md"
DATA_KEYS = {
    "scanned",
    "added",
    "updated",
    "skipped",
    "failed",
    "needs_review",
    "reminders",
}


def _run_main(main, argv):
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = main(argv)
    raw = stdout.getvalue()
    envelope = json.loads(raw) if raw.strip() else None
    return code, envelope, stderr.getvalue()


def _snapshot_tree(root):
    snapshot = {}
    for base, _dirnames, filenames in os.walk(root):
        for name in filenames:
            path = os.path.join(base, name)
            relative = os.path.relpath(path, root).replace(os.sep, "/")
            with open(path, "rb") as handle:
                snapshot[relative] = hashlib.sha256(handle.read()).hexdigest()
    return snapshot


class RegisterCase(LedgerTestCase):
    """初始化一个知识库，提供登记与缓存 CLI 的进程内调用夹具。"""

    def setUp(self):
        super().setUp()
        code, envelope, stderr = _run_main(
            init_kb.main, ["--root", self.root, "--project-type", "private"]
        )
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])

    def write(self, relative, data):
        return fixtures.write_bytes(
            os.path.join(self.root, *relative.split("/")), data
        )

    def remove(self, relative):
        os.unlink(os.path.join(self.root, *relative.split("/")))

    def register(self, *arguments):
        return _run_main(register_docs.main, ["--root", self.root] + list(arguments))

    def cache(self, action):
        return _run_main(
            cache_module.main, ["--root", self.root, "--action", action]
        )

    def ledger(self):
        return tsv.read_ledger(self.root)

    def row(self, relative):
        return self.ledger()["by_path"][relative]

    def cache_path(self):
        return os.path.join(self.root, CACHE_NAME)

    def read_text(self, relative):
        with open(os.path.join(self.root, *relative.split("/")), "rb") as handle:
            return handle.read().decode("utf-8")

    def read_cache(self):
        with open(self.cache_path(), "rb") as handle:
            return json.loads(handle.read().decode("utf-8"))

    def write_cache(self, payload):
        fsops.atomic_write(
            self.cache_path(),
            (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"),
        )

    def write_schema(self, units=None, max_file_bytes=None):
        limits = dict(constants.SCHEMA_LIMITS)
        if max_file_bytes is not None:
            limits["max_file_bytes"] = max_file_bytes
        payload = {
            "kb_schema_version": 1,
            "generator": "personal-work-kb",
            "project_type": "private",
            "limits": limits,
        }
        if units is not None:
            payload["units"] = list(units)
        text = "# 知识库配置\n\n```json\n%s\n```\n" % json.dumps(
            payload, ensure_ascii=False
        )
        fsops.atomic_write(
            os.path.join(self.root, ".kb-schema.md"), text.encode("utf-8")
        )


class RegisterDedupTest(RegisterCase):
    def test_fr_013_same_content_different_filenames_adds_one_row(self):
        """FR-013: 同一内容重复入库被识别并跳过，只保留一行。"""
        first = "raw/documents/简报/2026-01-01-甲.md"
        second = "raw/documents/简报/2026-01-02-乙.md"
        content = fixtures.build_md("同一份内容\n")
        self.write(first, content)
        self.write(second, content)

        code, envelope, stderr = self.register("--paths", first, second)
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["ok"])
        self.assertEqual(2, envelope["data"]["scanned"])
        self.assertEqual(1, len(envelope["data"]["added"]))
        self.assertEqual(1, len(envelope["data"]["skipped"]))
        skipped = envelope["data"]["skipped"][0]
        self.assertEqual(second, skipped["path"])
        self.assertEqual("duplicate_hash", skipped["reason"])
        self.assertEqual(first, skipped["same_as"])
        self.assertEqual([first], [row["原文路径"] for row in self.ledger()["rows"]])

    def test_repeated_path_with_same_content_is_unchanged(self):
        relative = "raw/documents/简报/2026-01-03-稳定.md"
        self.write(relative, fixtures.build_md("稳定内容\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        before = self.row(relative)

        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(0, len(envelope["data"]["added"]))
        self.assertEqual(1, len(envelope["data"]["skipped"]))
        self.assertEqual("unchanged", envelope["data"]["skipped"][0]["reason"])
        self.assertEqual(before, self.row(relative), "unchanged 不得改台账行")
        self.assertEqual(1, len(self.ledger()["rows"]))

    def test_changed_same_path_updates_review_and_keeps_digest_page(self):
        relative = "工作区/2026/2026-01-04-草稿.md"
        self.write(relative, fixtures.build_md("第一版标题\n正文一\n"))
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        tsv.update_row(
            self.root, relative, {"摘要页": "wiki/sources/2026-01-04-草稿.md"}
        )

        self.write(relative, fixtures.build_md("第一版标题\n正文一\n正文二\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["updated"]))
        updated = envelope["data"]["updated"][0]
        self.assertEqual(relative, updated["path"])
        self.assertIn("sha256", updated["changed"])
        self.assertIn("正文路径", updated["changed"])

        row = self.row(relative)
        self.assertEqual("需复核", row["消化状态"])
        self.assertEqual("wiki/sources/2026-01-04-草稿.md", row["摘要页"])
        self.assertEqual("草稿", row["状态"])
        self.assertEqual("工作区", row["存放位置"])

    def test_deleted_rows_are_not_touched(self):
        relative = "raw/documents/简报/2026-01-05-已删.md"
        self.write(relative, fixtures.build_md("已删内容\n"))
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        tsv.update_row(
            self.root, relative, {"状态": "已删除", "存放位置": "回收站"}
        )

        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["skipped"]))
        row = self.row(relative)
        self.assertEqual("已删除", row["状态"])
        self.assertEqual("回收站", row["存放位置"])


    def test_cross_run_same_pdf_bytes_different_name_is_duplicate(self):
        first = "raw/documents/上级文件/2026-01-30-扫描.pdf"
        second = "raw/documents/上级文件/2026-01-31-扫描副本.pdf"
        payload = fixtures.build_pdf()
        self.write(first, payload)
        code, _envelope, stderr = self.register("--paths", first)
        self.assertEqual(0, code, stderr)
        if os.path.exists(self.cache_path()):
            self.remove(CACHE_NAME)

        self.write(second, payload)
        code, envelope, stderr = self.register("--paths", second)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["skipped"]))
        skipped = envelope["data"]["skipped"][0]
        self.assertEqual(second, skipped["path"])
        self.assertEqual("duplicate_hash", skipped["reason"])
        self.assertEqual(first, skipped["same_as"])
        self.assertEqual(
            [first], [row["原文路径"] for row in self.ledger()["rows"]]
        )

    def test_same_path_pdf_unchanged_without_cache_does_not_claim_sha_change(self):
        relative = "raw/documents/上级文件/2026-02-14-扫描未变.pdf"
        payload = fixtures.build_pdf()
        self.write(relative, payload)
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        if os.path.exists(self.cache_path()):
            self.remove(CACHE_NAME)

        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["updated"]))
        self.assertEqual([], envelope["data"]["updated"][0]["changed"])
        self.assertEqual(1, len(self.ledger()["rows"]))

    def test_backfill_skips_files_over_limit_without_reading(self):
        self.write_schema(max_file_bytes=8)
        big = "raw/documents/上级文件/2026-02-15-超大.pdf"
        self.write(big, fixtures.build_pdf() + b"x" * 64)
        row = dict(
            ROW_ONE,
            标题="超大 PDF",
            类型="上级文件",
            来源="上级下发",
            日期="",
            文号="",
            发文机关="",
            密级="未标注",
            状态="归档",
            存放位置="raw",
            原文路径=big,
            正文路径="",
            摘要页="",
            消化状态="需人工处理",
        )
        row["业务条线/警种"] = ""
        tsv.append_row(self.root, row)
        small = "raw/documents/简报/2026-02-16-小文件.md"
        self.write(small, b"ok\n")
        big_path = os.path.normcase(
            os.path.realpath(os.path.join(self.root, *big.split("/")))
        )
        real_open = open
        opened = []

        def tracking_open(file, *args, **kwargs):
            try:
                opened.append(os.path.normcase(os.path.realpath(os.fspath(file))))
            except TypeError:
                pass
            return real_open(file, *args, **kwargs)

        with unittest.mock.patch("builtins.open", side_effect=tracking_open):
            code, envelope, stderr = self.register("--paths", small)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["added"]))
        self.assertNotIn(big_path, opened, "超限文件不得被读入内存")

    def test_same_path_pdf_changed_bytes_is_updated(self):
        relative = "raw/documents/上级文件/2026-02-01-扫描改.pdf"
        self.write(relative, fixtures.build_pdf())
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)

        self.write(relative, fixtures.build_pdf() + b"\n% changed")
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["updated"]))
        self.assertEqual(0, len(envelope["data"]["skipped"]))
        self.assertEqual(relative, envelope["data"]["updated"][0]["path"])
        row = self.row(relative)
        self.assertEqual("需复核", row["消化状态"])
        self.assertEqual("", row["正文路径"])
        self.assertEqual(1, len(self.ledger()["rows"]))


class RegisterCorruptTest(RegisterCase):
    def test_fr_014_corrupt_docx_does_not_block_batch_and_exits_3(self):
        """FR-014: 单个文件失败不阻塞整批，报告成功/跳过/失败与原因。"""
        good = "raw/documents/简报/2026-01-06-好.md"
        bad = "raw/documents/上级文件/2026-01-07-坏.docx"
        self.write(good, fixtures.build_md("好的内容\n"))
        self.write(bad, fixtures.bad_zip_bytes())

        code, envelope, stderr = self.register("--paths", good, bad)
        self.assertEqual(3, code, stderr)
        self.assertTrue(envelope["ok"], "部分成功仍 ok=true")
        self.assertEqual(1, len(envelope["data"]["failed"]))
        failed = envelope["data"]["failed"][0]
        self.assertEqual(bad, failed["path"])
        self.assertEqual("docx_invalid", failed["code"])
        self.assertTrue(envelope["errors"], "失败必须进 errors")
        self.assertEqual(1, len(envelope["data"]["added"]))

        ledger = self.ledger()
        self.assertEqual(2, len(ledger["rows"]))
        bad_row = ledger["by_path"][bad]
        self.assertEqual("需人工处理", bad_row["消化状态"])
        self.assertEqual("", bad_row["正文路径"])
        self.assertEqual("归档", bad_row["状态"])
        self.assertEqual("raw", bad_row["存放位置"])
        self.assertIn("| 文档总数 | 2 |", self.read_text("index.md"))

    def test_failed_update_counts_only_failure_in_log(self):
        relative = "raw/documents/上级文件/2026-02-02-更新失败.docx"
        self.write(
            relative,
            fixtures.build_docx(paragraphs=["更新失败标题", "第一版正文"]),
        )
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)

        self.write(relative, fixtures.bad_zip_bytes())
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(3, code, stderr)
        self.assertEqual(1, len(envelope["data"]["updated"]))
        self.assertEqual(1, len(envelope["data"]["failed"]))
        self.assertEqual("需人工处理", self.row(relative)["消化状态"])
        log = self.read_text(LOG_NAME)
        self.assertIn("register 成功 0 / 跳过 0 / 失败 1", log)
        latest = [part for part in log.split("\n## ") if part.strip()][-1]
        self.assertEqual(1, latest.count(relative), "失败更新不得同时计成功")
        self.assertNotIn("更新：", latest)
        self.assertIn("失败：", latest)

    def test_failure_wins_over_metadata_review(self):
        bad = "raw/documents/上级文件/坏文件.docx"
        self.write(bad, fixtures.bad_zip_bytes())
        code, envelope, stderr = self.register("--paths", bad)
        self.assertEqual(3, code, stderr)
        self.assertEqual("需人工处理", self.row(bad)["消化状态"])
        self.assertEqual(1, len(envelope["data"]["failed"]))
        self.assertEqual([], envelope["data"]["needs_review"])


class RegisterMetadataTest(RegisterCase):
    def test_metadata_from_docx_text_and_path(self):
        relative = "raw/documents/上级文件/2026-03-12-反诈通知.docx"
        self.write(
            relative,
            fixtures.build_docx(
                paragraphs=[
                    "关于加强反诈工作的通知",
                    "公通字〔2026〕12号",
                    "密级：机密",
                    "请各单位认真贯彻执行。",
                ]
            ),
        )
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        row = self.row(relative)
        self.assertEqual("关于加强反诈工作的通知", row["标题"])
        self.assertEqual("上级文件", row["类型"])
        self.assertEqual("上级下发", row["来源"])
        self.assertEqual("2026-03-12", row["日期"])
        self.assertEqual("公通字〔2026〕12号", row["文号"])
        self.assertEqual("", row["发文机关"])
        self.assertEqual("机密", row["密级"])
        self.assertEqual("需复核", row["消化状态"])
        self.assertEqual([], [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative and "标题" in item["fields"]
        ])
        review = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative
        ][0]
        self.assertEqual(["发文机关"], review["fields"])

    def test_markdown_heading_title_is_stripped_in_ledger(self):
        """M12: 首行 ``# 工作简报`` 登记后台账 ``标题`` 为 ``工作简报``。"""
        relative = "raw/documents/简报/2026-03-12-工作简报.md"
        self.write(relative, fixtures.build_md("# 工作简报\n正文内容。\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("工作简报", self.row(relative)["标题"])

    def test_title_falls_back_to_filename_and_marks_review(self):
        relative = "raw/documents/简报/无标题.txt"
        self.write(relative, fixtures.build_txt(""))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        row = self.row(relative)
        self.assertEqual("无标题", row["标题"])
        review = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative
        ][0]
        self.assertIn("标题", review["fields"])

    def test_unmarked_classification_adds_reminder_without_blocking(self):
        relative = "raw/documents/简报/2026-01-08-普通.md"
        self.write(relative, fixtures.build_md("这是一份普通材料。\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("未标注", self.row(relative)["密级"])
        codes = {
            item["code"]
            for item in envelope["data"]["reminders"]
            if item["path"] == relative
        }
        self.assertIn("classification_unmarked", codes)

    def test_sensitive_information_is_only_a_reminder(self):
        relative = "raw/documents/简报/2026-01-09-敏感.md"
        self.write(
            relative,
            fixtures.build_md(
                "身份证 110101199001011234 手机 13800138000 "
                "银行卡 6222021234567890\n"
            ),
        )
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        codes = {
            item["code"]
            for item in envelope["data"]["reminders"]
            if item["path"] == relative
        }
        self.assertIn("sensitive_id_card", codes)
        self.assertIn("sensitive_mobile", codes)
        self.assertIn("sensitive_bank_card", codes)
        self.assertEqual("需复核", self.row(relative)["消化状态"])

    def test_units_absent_leave_empty_without_review(self):
        relative = "raw/documents/上级文件/治安/2026-01-10-方案.md"
        self.write(relative, fixtures.build_md("治安材料\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("", self.row(relative)["业务条线/警种"])
        reviews = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative
        ]
        if reviews:
            self.assertNotIn("业务条线/警种", reviews[0]["fields"])

    def test_units_present_match_path_segment_else_mark_review(self):
        self.write_schema(units=["治安", "刑侦"])
        matched = "raw/documents/治安/2026-01-11-甲.md"
        unmatched = "raw/documents/综合/2026-01-12-乙.md"
        self.write(matched, fixtures.build_md("甲材料\n"))
        self.write(unmatched, fixtures.build_md("乙材料\n"))
        code, envelope, stderr = self.register(
            "--paths", matched, unmatched
        )
        self.assertEqual(0, code, stderr)
        self.assertEqual("治安", self.row(matched)["业务条线/警种"])
        self.assertEqual("", self.row(unmatched)["业务条线/警种"])
        review = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == unmatched
        ][0]
        self.assertIn("业务条线/警种", review["fields"])

    def test_source_uses_directory_segments_not_filename(self):
        relative = "raw/notes/关于上级文件的通知.md"
        self.write(relative, fixtures.build_md("普通收集材料\n"))
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("收集", self.row(relative)["来源"])
        self.assertEqual("其他", self.row(relative)["类型"])

    def test_source_ignores_a_filename_named_like_a_directory(self):
        relative = "raw/notes/上级文件"  # 无扩展名 ⇒ 失败行，但来源仍应只认目录段
        self.write(relative, b"x")
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(3, code, stderr)
        self.assertEqual("收集", self.row(relative)["来源"])

    def test_units_only_matches_first_segment_after_documents(self):
        self.write_schema(units=["治安"])
        relative = "raw/documents/上级文件/治安/2026-02-10-嵌套.md"
        self.write(relative, fixtures.build_md("嵌套警种目录\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("", self.row(relative)["业务条线/警种"])
        review = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative
        ][0]
        self.assertIn("业务条线/警种", review["fields"])

    def test_classification_uses_severity_order(self):
        cases = (
            ("公开 内部 秘密 机密 绝密", "绝密"),
            ("公开 内部 秘密 机密", "机密"),
            ("公开 内部 秘密", "秘密"),
            ("公开 内部", "内部"),
            ("公开", "公开"),
        )
        for offset, (text, expected) in enumerate(cases):
            relative = "raw/documents/简报/2026-01-%02d-密级%d.md" % (
                offset + 26,
                offset,
            )
            with self.subTest(expected=expected):
                self.write(relative, fixtures.build_md(text + "\n"))
                code, _envelope, stderr = self.register("--paths", relative)
                self.assertEqual(0, code, stderr)
                self.assertEqual(expected, self.row(relative)["密级"])

    def test_fr_017_marked_classification_adds_reminder_without_blocking(self):
        """命中绝密/机密/秘密时登记成功，并在 reminders 里给出密级提醒。"""
        for level in ("绝密", "机密", "秘密"):
            relative = "raw/documents/简报/2026-02-01-%s.md" % level
            with self.subTest(level=level):
                self.write(relative, fixtures.build_md("密级：%s\n" % level))
                code, envelope, stderr = self.register("--paths", relative)
                self.assertEqual(0, code, stderr)
                self.assertTrue(envelope["ok"])
                self.assertEqual(level, self.row(relative)["密级"])
                marked = [
                    item
                    for item in envelope["data"]["reminders"]
                    if item["code"] == "classification_marked"
                    and item["path"] == relative
                ]
                self.assertEqual(1, len(marked), envelope["data"]["reminders"])
                self.assertEqual(
                    "该文件标注为 %s 级，请确认是否允许进入知识库" % level,
                    marked[0]["message"],
                )

    def test_unmarked_classification_still_adds_unmarked_reminder(self):
        """未标注时保持原提醒，登记成功（FR-017 不阻断）。"""
        relative = "raw/documents/简报/2026-02-02-未标注.md"
        self.write(relative, fixtures.build_md("普通正文\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("未标注", self.row(relative)["密级"])
        unmarked = [
            item
            for item in envelope["data"]["reminders"]
            if item["code"] == "classification_unmarked"
            and item["path"] == relative
        ]
        self.assertEqual(1, len(unmarked), envelope["data"]["reminders"])
        self.assertEqual([], [
            item
            for item in envelope["data"]["reminders"]
            if item["code"] == "classification_marked"
        ])

    def test_fr_009_invalid_filename_date_is_left_empty_and_marked(self):
        """FR-009: 无法确定的日期留空并标「需复核」，不编造。"""
        relative = "raw/documents/简报/通知2026-13-45.md"
        self.write(relative, fixtures.build_md("日期非法\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("", self.row(relative)["日期"])
        review = [
            item for item in envelope["data"]["needs_review"]
            if item["path"] == relative
        ][0]
        self.assertIn("日期", review["fields"])

    def test_doc_no_takes_first_match_within_first_5000_chars(self):
        relative = "raw/documents/上级文件/2026-01-13-文号.md"
        self.write(
            relative,
            fixtures.build_md(
                "第一份 公通字〔2025〕1号\n第二份 公通字〔2026〕2号\n"
            ),
        )
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual("公通字〔2025〕1号", self.row(relative)["文号"])


class RegisterFormatsTest(RegisterCase):
    def test_pdf_records_metadata_only_without_text_file(self):
        relative = "raw/documents/上级文件/2026-01-14-扫描.pdf"
        self.write(relative, fixtures.build_pdf())
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        row = self.row(relative)
        self.assertEqual("2026-01-14-扫描", row["标题"])
        self.assertEqual("上级文件", row["类型"])
        self.assertEqual("上级下发", row["来源"])
        self.assertEqual("2026-01-14", row["日期"])
        self.assertEqual("", row["正文路径"])
        self.assertEqual("归档", row["状态"])
        self.assertEqual("raw", row["存放位置"])
        self.assertEqual("需复核", row["消化状态"])
        text_files = [
            name for name in os.listdir(os.path.join(self.root, ".kb-text"))
            if name.endswith(".txt")
        ]
        self.assertEqual([], text_files)
        codes = {
            item["code"]
            for item in envelope["data"]["reminders"]
            if item["path"] == relative
        }
        self.assertIn("classification_unmarked", codes)

    def test_xlsx_writes_sheet_summaries_to_text_file(self):
        relative = "raw/documents/考核数据/2026-01-15-统计.xlsx"
        self.write(relative, fixtures.build_xlsx())
        code, _envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        row = self.row(relative)
        self.assertEqual("2026-01-15-统计", row["标题"])
        self.assertTrue(row["正文路径"].startswith(".kb-text/"))
        text = self.read_text(row["正文路径"])
        self.assertIn("## 工作表：Sheet1（2 行 × 3 列）", text)
        self.assertIn("## 工作表：Sheet2（2 行 × 2 列）", text)
        self.assertIn("张三", text)


class RegisterBatchTest(RegisterCase):
    def test_fr_007_twenty_mixed_fixtures_register_in_one_batch(self):
        files = {}
        for number in range(6):
            files["raw/documents/简报/2026-01-%02d-甲.md" % (number + 1)] = (
                fixtures.build_md("# 标题%d\n正文%d\n" % (number, number))
            )
        for number in range(3):
            files["raw/documents/本人文章/2026-02-%02d-乙.txt" % (number + 1)] = (
                fixtures.build_txt("文章%d 第一行\n第二行\n" % number)
            )
        for number in range(2):
            files["raw/documents/考核数据/2026-03-%02d-丙.csv" % (number + 1)] = (
                fixtures.build_csv("列%d,值\n甲,%d\n" % (number, number))
            )
        for number in range(2):
            files["raw/documents/简报/2026-04-%02d-丁.html" % (number + 1)] = (
                fixtures.build_html(
                    title="网页标题%d" % number,
                    paragraphs=["网页正文%d" % number],
                )
            )
        for number in range(2):
            files["raw/documents/方案计划/2026-05-%02d-戊.docx" % (number + 1)] = (
                fixtures.build_docx(paragraphs=["方案标题%d" % number, "方案正文%d" % number])
            )
        for number in range(2):
            files["raw/documents/考核数据/2026-06-%02d-己.xlsx" % (number + 1)] = (
                fixtures.build_xlsx(
                    sheets=[{
                        "name": "表%d" % number,
                        "rows": [["项目", "值"], ["甲", "乙%d" % number]],
                    }]
                )
            )
        for number in range(3):
            files["raw/documents/上级文件/2026-07-%02d-庚.pdf" % (number + 1)] = (
                fixtures.build_pdf() + b"\n% unique " + str(number).encode("ascii")
            )
        for relative, data in files.items():
            self.write(relative, data)
        self.assertEqual(20, len(files))

        code, envelope, stderr = self.register("--dir", "raw/documents", "--recursive")
        self.assertEqual(0, code, stderr)
        self.assertEqual(20, envelope["data"]["scanned"])
        self.assertEqual(20, len(envelope["data"]["added"]))
        self.assertEqual([], envelope["data"]["failed"])
        self.assertEqual(20, len(self.ledger()["rows"]))
        text_files = [
            name for name in os.listdir(os.path.join(self.root, ".kb-text"))
            if name.endswith(".txt")
        ]
        self.assertEqual(17, len(text_files), "20 份中 3 份 PDF 不写正文")
        self.assertIn("| 文档总数 | 20 |", self.read_text("index.md"))


class RegisterContinuationTest(RegisterCase):
    def test_resume_after_partial_run_does_not_duplicate(self):
        first = "raw/documents/简报/2026-01-16-一.md"
        second = "raw/documents/简报/2026-01-17-二.md"
        third = "raw/documents/简报/2026-01-18-三.md"
        for relative, text in (
            (first, "内容一\n"),
            (second, "内容二\n"),
            (third, "内容三\n"),
        ):
            self.write(relative, fixtures.build_md(text))

        code, _envelope, stderr = self.register("--paths", first, second)
        self.assertEqual(0, code, stderr)
        self.assertEqual(2, len(self.ledger()["rows"]))

        code, envelope, stderr = self.register("--paths", first, second, third)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["added"]))
        self.assertEqual(2, len(envelope["data"]["skipped"]))
        self.assertEqual(
            [first, second, third],
            sorted(row["原文路径"] for row in self.ledger()["rows"]),
        )


class RegisterCacheTest(RegisterCase):
    def _register_two(self):
        first = "raw/documents/简报/2026-01-19-缓存一.md"
        second = "raw/documents/简报/2026-01-20-缓存二.md"
        self.write(first, fixtures.build_md("缓存一\n"))
        self.write(second, fixtures.build_md("缓存二\n"))
        code, _envelope, stderr = self.register("--paths", first, second)
        self.assertEqual(0, code, stderr)
        return first, second

    def test_rebuild_populates_cache_and_by_sha(self):
        first, second = self._register_two()
        self.assertEqual({}, tsv.read_ledger(self.root)["by_sha"])

        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertTrue(envelope["data"]["rebuilt"])
        self.assertEqual(2, envelope["data"]["entries"])
        cache = self.read_cache()
        self.assertEqual(1, cache["version"])
        self.assertEqual({"files", "version", "built_at"}, set(cache))
        for relative in (first, second):
            self.assertIn(relative, cache["files"])
            self.assertIn("sha256", cache["files"][relative])
            self.assertIn("size", cache["files"][relative])
            self.assertIn("mtime", cache["files"][relative])
            self.assertIn("text_path", cache["files"][relative])
        by_sha = tsv.read_ledger(self.root)["by_sha"]
        self.assertEqual(2, len(by_sha))
        for sha, row in by_sha.items():
            with open(
                os.path.join(self.root, *row["原文路径"].split("/")), "rb"
            ) as handle:
                self.assertEqual(sha, hashlib.sha256(handle.read()).hexdigest())
        self.assertFalse(os.path.exists(os.path.join(self.root, ".kb-journal.json")))

    def test_verify_reports_stale_missing_and_orphans(self):
        first, second = self._register_two()
        self.cache("rebuild")

        code, envelope, stderr = self.cache("verify")
        self.assertEqual(0, code, stderr)
        self.assertFalse(envelope["data"]["rebuilt"])
        self.assertEqual([], envelope["data"]["stale"])
        self.assertEqual([], envelope["data"]["missing"])
        self.assertEqual([], envelope["data"]["orphans"])

        with open(os.path.join(self.root, *first.split("/")), "ab") as handle:
            handle.write(b"changed\n")
        self.remove(second)
        cache = self.read_cache()
        cache["files"]["raw/documents/孤儿.md"] = {
            "sha256": "0" * 64,
            "size": 1,
            "mtime": 1,
            "text_path": "",
        }
        self.write_cache(cache)

        code, envelope, stderr = self.cache("verify")
        self.assertEqual(0, code, stderr)
        stale_paths = [item["path"] for item in envelope["data"]["stale"]]
        self.assertIn(first, stale_paths)
        stale_fields = [
            item["fields"] for item in envelope["data"]["stale"]
            if item["path"] == first
        ][0]
        self.assertTrue({"size", "sha256"} & set(stale_fields))
        self.assertEqual(
            [second], [item["path"] for item in envelope["data"]["missing"]]
        )
        self.assertEqual(
            ["raw/documents/孤儿.md"],
            [item["path"] for item in envelope["data"]["orphans"]],
        )

    def test_verify_lists_soft_deleted_entry_as_orphan(self):
        """M7: 软删除保留缓存条目；verify 将其列为 orphan，rebuild 时清除。"""
        first, _second = self._register_two()
        self.cache("rebuild")
        tsv.update_row(self.root, first, {"状态": "已删除"})

        code, envelope, stderr = self.cache("verify")
        self.assertEqual(0, code, stderr)
        self.assertEqual(
            [first], [item["path"] for item in envelope["data"]["orphans"]]
        )

        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertNotIn(first, self.read_cache()["files"])

    def test_clear_outside_root_emits_single_failure_envelope(self):
        """缓存路径越界时只输出一行失败信封，退出 1（不叠 success）。"""
        self.cache("rebuild")
        original = cache_module.fsops.resolve_within

        def guarded(root, relative):
            if relative == CACHE_NAME:
                raise fsops.OutsideRoot("缓存路径越出项目根")
            return original(root, relative)

        stdout = io.StringIO()
        with unittest.mock.patch.object(
            cache_module.fsops, "resolve_within", side_effect=guarded
        ), contextlib.redirect_stdout(stdout):
            code = cache_module.main(
                ["--root", self.root, "--action", "clear"]
            )
        lines = [line for line in stdout.getvalue().splitlines() if line.strip()]
        self.assertEqual(1, len(lines), stdout.getvalue())
        envelope = json.loads(lines[0])
        self.assertFalse(envelope["ok"])
        self.assertEqual("path_outside_root", envelope["code"])
        self.assertEqual(1, code)

    def test_clear_removes_cache_and_dedup_still_works(self):
        first, _second = self._register_two()
        self.cache("rebuild")
        code, envelope, stderr = self.cache("clear")
        self.assertEqual(0, code, stderr)
        self.assertEqual("clear", envelope["data"]["action"])
        self.assertFalse(os.path.exists(self.cache_path()))
        self.assertEqual({}, tsv.read_ledger(self.root)["by_sha"])

        duplicate = "raw/documents/简报/2026-01-21-缓存副本.md"
        self.write(duplicate, fixtures.build_md("缓存一\n"))
        code, envelope, stderr = self.register("--paths", duplicate)
        self.assertEqual(0, code, stderr)
        self.assertEqual("duplicate_hash", envelope["data"]["skipped"][0]["reason"])
        self.assertEqual(first, envelope["data"]["skipped"][0]["same_as"])

        code, envelope, stderr = self.register("--paths", first)
        self.assertEqual(0, code, stderr)
        self.assertEqual("unchanged", envelope["data"]["skipped"][0]["reason"])

    def test_corrupt_cache_is_ignored_for_by_sha(self):
        fsops.atomic_write(self.cache_path(), b"{not json")
        self.assertEqual({}, tsv.read_ledger(self.root)["by_sha"])
        relative = "raw/documents/简报/2026-01-24-坏缓存.md"
        self.write(relative, fixtures.build_md("坏缓存不影响登记\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["added"]))
        self.assertEqual({}, tsv.read_ledger(self.root)["by_sha"])

    def test_cache_requires_schema(self):
        self.remove(".kb-schema.md")
        before = _snapshot_tree(self.root)
        code, envelope, _stderr = self.cache("rebuild")
        self.assertEqual(2, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("schema_missing", envelope["code"])
        self.assertEqual(before, _snapshot_tree(self.root))

    def test_cache_rejects_schema_version_other_than_one(self):
        payload = {
            "kb_schema_version": 2,
            "generator": "personal-work-kb",
            "project_type": "private",
            "limits": dict(constants.SCHEMA_LIMITS),
        }
        text = "# 知识库配置\n\n```json\n%s\n```\n" % json.dumps(
            payload, ensure_ascii=False
        )
        fsops.atomic_write(
            os.path.join(self.root, ".kb-schema.md"), text.encode("utf-8")
        )
        code, envelope, _stderr = self.cache("verify")
        self.assertEqual(2, code)
        self.assertFalse(envelope["ok"])
        self.assertEqual("schema_invalid", envelope["code"])

    def test_rebuild_excludes_deleted_rows_outside_recycle_bin(self):
        deleted = "raw/documents/简报/2026-02-03-软删.md"
        self.write(deleted, fixtures.build_md("软删除内容\n"))
        tsv.append_row(
            self.root,
            dict(
                ROW_ONE,
                标题="软删除旧文件",
                原文路径=deleted,
                状态="已删除",
                存放位置="raw",
            ),
        )
        live = "raw/documents/简报/2026-02-04-在库二.md"
        self.write(live, fixtures.build_md("在库二\n"))
        code, _envelope, stderr = self.register("--paths", live)
        self.assertEqual(0, code, stderr)

        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, envelope["data"]["entries"])
        self.assertNotIn(deleted, self.read_cache()["files"])
        self.assertIn(live, self.read_cache()["files"])

    def test_rebuild_excludes_recycle_bin(self):
        recycled = "raw/_回收站/2026-01-01-旧.md"
        self.write(recycled, fixtures.build_md("回收站内容\n"))
        tsv.append_row(
            self.root,
            dict(
                ROW_ONE,
                标题="回收站旧文件",
                原文路径=recycled,
                状态="已删除",
                存放位置="回收站",
            ),
        )
        live = "raw/documents/简报/2026-01-25-在库.md"
        self.write(live, fixtures.build_md("在库内容\n"))
        code, _envelope, stderr = self.register("--paths", live)
        self.assertEqual(0, code, stderr)

        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, envelope["data"]["entries"])
        self.assertNotIn(recycled, self.read_cache()["files"])
        self.assertIn(live, self.read_cache()["files"])


    def test_rebuild_excludes_recycle_rows_even_when_status_is_not_deleted(self):
        """状态=归档 但原文路径在回收站前缀下，也不算 live（统一口径）。"""
        recycled = "raw/_回收站/2026-01-01-归档旧.md"
        self.write(recycled, fixtures.build_md("回收站内容\n"))
        tsv.append_row(
            self.root,
            dict(
                ROW_ONE,
                标题="回收站归档旧文件",
                原文路径=recycled,
                状态="归档",
                存放位置="回收站",
            ),
        )
        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertEqual(0, envelope["data"]["entries"])
        self.assertEqual({}, self.read_cache()["files"])

    @unittest.skipUnless(sys.platform == "win32", "大小写不敏感只在 Windows 成立")
    def test_rebuild_recycle_prefix_is_case_insensitive_on_windows(self):
        recycled = "Raw/_回收站/2026-01-01-大写.md"
        self.write(recycled, fixtures.build_md("大写回收站内容\n"))
        tsv.append_row(
            self.root,
            dict(
                ROW_ONE,
                标题="大写回收站文件",
                原文路径=recycled,
                状态="归档",
                存放位置="回收站",
            ),
        )
        code, envelope, stderr = self.cache("rebuild")
        self.assertEqual(0, code, stderr)
        self.assertEqual(0, envelope["data"]["entries"])


class RegisterDryRunTest(RegisterCase):
    def test_dry_run_writes_nothing_and_reports_plan(self):
        relative = "raw/documents/简报/2026-01-22-演练.md"
        self.write(relative, fixtures.build_md("演练内容\n"))
        before = _snapshot_tree(self.root)

        code, envelope, stderr = self.register("--dry-run", "--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(DATA_KEYS, set(envelope["data"]))
        self.assertEqual(1, envelope["data"]["scanned"])
        self.assertEqual(1, len(envelope["data"]["added"]))
        self.assertEqual(0, len(self.ledger()["rows"]))
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-journal.json"))
        )
        self.assertEqual(before, _snapshot_tree(self.root), "dry-run 不得写任何文件")

    def test_dry_run_with_failure_still_exits_zero(self):
        bad = "raw/documents/上级文件/坏演练.docx"
        self.write(bad, fixtures.bad_zip_bytes())
        before = _snapshot_tree(self.root)
        code, envelope, stderr = self.register("--dry-run", "--paths", bad)
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, len(envelope["data"]["failed"]))
        self.assertEqual(0, len(self.ledger()["rows"]))
        self.assertEqual(before, _snapshot_tree(self.root))


class RegisterCliTest(RegisterCase):
    def test_fr_006_recursive_skips_internal_directories(self):
        """FR-006: raw/ 下允许任意层级子目录，嵌套文件照常登记。"""
        wanted = (
            "raw/documents/上级文件/甲.md",
            "raw/documents/上级文件/子/乙.md",
        )
        skipped = (
            ".kb-text/正文.md",
            "wiki/页面.md",
            "raw/_回收站/回收.md",
            "工作区/_模板/模板.md",
            ".opencode/配置.md",
            ".git/对象.md",
        )
        for index, relative in enumerate(wanted + skipped):
            self.write(relative, fixtures.build_md("内容%d\n" % index))

        code, envelope, stderr = self.register(
            "--dir", "raw/documents", "--recursive"
        )
        self.assertEqual(0, code, stderr)
        self.assertEqual(2, envelope["data"]["scanned"])
        self.assertEqual(
            sorted(wanted),
            sorted(row["原文路径"] for row in self.ledger()["rows"]),
        )

    def test_non_recursive_only_scans_top_level(self):
        top = "raw/documents/顶层.md"
        nested = "raw/documents/子目录/嵌套.md"
        self.write(top, fixtures.build_md("顶层\n"))
        self.write(nested, fixtures.build_md("嵌套\n"))
        code, envelope, stderr = self.register("--dir", "raw/documents")
        self.assertEqual(0, code, stderr)
        self.assertEqual(1, envelope["data"]["scanned"])
        self.assertEqual([top], [row["原文路径"] for row in self.ledger()["rows"]])

    def test_path_outside_root_rejected_with_zero_writes(self):
        outside = tempfile.mkdtemp(prefix="pwk-outside-")
        self.addCleanup(shutil.rmtree, outside, True)
        outside_file = os.path.join(outside, "外部.md")
        with open(outside_file, "wb") as handle:
            handle.write(fixtures.build_md("外部\n"))
        before = _snapshot_tree(self.root)

        code, envelope, stderr = self.register("--paths", outside_file)
        self.assertEqual(1, code, stderr)
        self.assertFalse(envelope["ok"])
        self.assertEqual("path_outside_root", envelope["code"])
        self.assertEqual(before, _snapshot_tree(self.root))

    def test_explicit_paths_skip_gitkeep_and_dotfiles(self):
        hidden = "raw/documents/.隐藏.md"
        keep = "raw/documents/.gitkeep"
        self.write(hidden, fixtures.build_md("隐藏内容\n"))
        self.write(keep, b"")
        code, envelope, stderr = self.register("--paths", hidden, keep)
        self.assertEqual(0, code, stderr)
        self.assertEqual(0, envelope["data"]["scanned"])
        self.assertEqual([], envelope["data"]["added"])
        self.assertEqual([], self.ledger()["rows"])

    def test_text_write_failure_is_isolated_per_file(self):
        failing = "raw/documents/简报/2026-02-05-会失败.md"
        good = "raw/documents/简报/2026-02-06-正常.md"
        self.write(failing, fixtures.build_md("会失败的内容\n"))
        self.write(good, fixtures.build_md("正常内容\n"))
        original = register_docs._write_text

        def write_or_fail(root, sha, text):
            if "会失败" in text:
                raise OSError("disk full")
            return original(root, sha, text)

        with unittest.mock.patch.object(
            register_docs, "_write_text", side_effect=write_or_fail
        ):
            code, envelope, stderr = self.register("--paths", failing, good)
        self.assertEqual(3, code, stderr)
        self.assertEqual(
            [failing], [item["path"] for item in envelope["data"]["failed"]]
        )
        self.assertEqual("text_write_failed", envelope["data"]["failed"][0]["code"])
        self.assertEqual(
            [good], [item["path"] for item in envelope["data"]["added"]]
        )
        ledger = self.ledger()
        self.assertEqual(2, len(ledger["rows"]))
        self.assertEqual("需人工处理", ledger["by_path"][failing]["消化状态"])
        self.assertEqual("", ledger["by_path"][failing]["正文路径"])
        self.assertTrue(ledger["by_path"][good]["正文路径"].startswith(".kb-text/"))

    def test_render_rows_error_maps_to_ledger_invalid(self):
        relative = "raw/documents/简报/2026-02-11-坏行.md"
        self.write(relative, fixtures.build_md("坏行\n"))
        with unittest.mock.patch.object(
            register_docs.tsv,
            "render_rows",
            side_effect=tsv.LedgerError("ledger_invalid", "坏行"),
        ):
            code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(2, code, stderr)
        self.assertFalse(envelope["ok"])
        self.assertEqual("ledger_invalid", envelope["code"])
        self.assertEqual([], self.ledger()["rows"], "不得提交半截台账")
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-journal.json"))
        )

    def test_register_requires_schema(self):
        self.remove(".kb-schema.md")
        relative = "raw/documents/简报/2026-02-07-无配置.md"
        self.write(relative, fixtures.build_md("无配置\n"))
        before = _snapshot_tree(self.root)
        code, envelope, _stderr = self.register("--paths", relative)
        self.assertEqual(2, code)
        self.assertEqual("schema_missing", envelope["code"])
        self.assertEqual(before, _snapshot_tree(self.root))

    def test_log_appends_second_run(self):
        first = "raw/documents/简报/2026-02-08-日志一.md"
        second = "raw/documents/简报/2026-02-09-日志二.md"
        self.write(first, fixtures.build_md("日志一\n"))
        self.write(second, fixtures.build_md("日志二\n"))
        code, _envelope, stderr = self.register("--paths", first)
        self.assertEqual(0, code, stderr)
        code, _envelope, stderr = self.register("--paths", second)
        self.assertEqual(0, code, stderr)
        log = self.read_text(LOG_NAME)
        self.assertEqual(2, log.count("register 成功 1 / 跳过 0 / 失败 0"))
        self.assertLess(log.index(first), log.index(second))

    def test_paths_and_dir_are_mutually_exclusive(self):
        code, envelope, _stderr = self.register(
            "--paths", "raw/a.md", "--dir", "raw"
        )
        self.assertEqual(2, code)
        self.assertEqual("usage_error", envelope["code"])
        self.assertEqual([], self.ledger()["rows"])

    def test_missing_selection_is_usage_error(self):
        code, envelope, _stderr = self.register()
        self.assertEqual(2, code)
        self.assertEqual("usage_error", envelope["code"])

    def test_data_shape_log_and_index_are_committed_together(self):
        relative = "raw/documents/简报/2026-01-23-提交.md"
        self.write(relative, fixtures.build_md("提交内容\n"))
        code, envelope, stderr = self.register("--paths", relative)
        self.assertEqual(0, code, stderr)
        self.assertEqual(DATA_KEYS, set(envelope["data"]))
        added = envelope["data"]["added"][0]
        self.assertEqual({"path", "sha256", "title", "digest"}, set(added))
        log = self.read_text(LOG_NAME)
        self.assertIn("register 成功 1 / 跳过 0 / 失败 0", log)
        index_text = self.read_text("index.md")
        self.assertIn("| 文档总数 | 1 |", index_text)
        self.assertFalse(
            os.path.exists(os.path.join(self.root, ".kb-journal.json"))
        )


if __name__ == "__main__":
    unittest.main()
