"""台账 TSV 读写（T003，FR-008）。

断言对象是 ``lib/tsv.py`` 的契约行为，不是实现细节：

- 表头逐字 16 列、按表头名取列；表头/列数不符报 ``ledger_invalid``；
- 写入前把字段内 Tab / ``\\r\\n`` / ``\\n`` 归一为一个空格，UTF-8 无 BOM；
- 重复 ``原文路径`` 拒绝（``duplicate_path``）；
- ``update_row`` 只改指定列并自动刷新 ``更新时间``，其余行字节不变；
- ``remove_row`` 只删一行，缺失报 ``doc_not_found``。
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

from scripts.lib import constants, fsops, index, tsv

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


class RebuildIndexCliTest(LedgerTestCase):
    """FR-010：rebuild_index.py 的 --check / --write 与 journal 提交。"""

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


if __name__ == "__main__":
    unittest.main()
