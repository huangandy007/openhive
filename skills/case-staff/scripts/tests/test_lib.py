"""脚本共用件（``scripts/lib/``）的行为测试。

五个模块各钉住一组行为，断言用精确集合 / 布尔比较（``#013-12``），
不断言自由文本措辞（TR-011）：

- ``tables``：表头逐列精确匹配，不一致/缺失抛 ``TableError``，不猜列序；
- ``ids``：同前缀 max+1、三位零填充；``allocate_id`` 在取号后**重读**再取一次
  （TR-008 第二对：写前重读）；
- ``blocks``：只认 ``<!-- AUTO:BEGIN 名称 -->`` / ``<!-- AUTO:END 名称 -->``，
  同名唯一、不嵌套、成对且顺序正确；``replace_block`` 只换块内；
- ``fingerprint``：§5.2 规范化后取 sha256 前 16 位小写十六进制；按源顺序，
  同一输入稳定，输入顺序不同则指纹不同；
- ``fsops``：``atomic_write`` 整份写入 UTF-8，失败时旧文件不变、目录内无
  ``.tmp`` 残留；临时文件名按目标文件名生成（research R7）。

指纹的期望值是用规范文字独立算出的金标准（不是从实现回读），
规范见 ``docs/superpowers/specs/017-case-staff/data-model.md`` §5.2。
"""

import hashlib
import io
import os
import tempfile
import unittest
from unittest import mock

from scripts.lib import blocks, fingerprint, fsops, ids, tables


PEOPLE_TEXT = """# 人员台账

> 状态：在逃 / 已到案 / 已处理 / 待定。

| P编号 | 姓名 | 角色 |
|---|---|---|
| P001 | 张三 | 主犯 |
| P002 | 李四 | 从犯 |
"""

PADDED_TEXT = """|   P编号 | 姓名   |
|:---|---:|
|  P001  | 张   三 |
"""

FENCED_TEXT = """# 含代码块的文档

```markdown
| 假编号 | 假姓名 |
|---|---|
| X001 | 不在表里 |
```

| E编号 | 证据名称 |
|---|---|
| E001 | 转账记录 |
"""


class TableParseTest(unittest.TestCase):
    def test_parse_tables_returns_header_and_row_dicts(self):
        parsed = tables.parse_tables(PEOPLE_TEXT)
        self.assertEqual(1, len(parsed))
        table = parsed[0]
        self.assertEqual(("P编号", "姓名", "角色"), table.header)
        self.assertEqual(
            [
                {"P编号": "P001", "姓名": "张三", "角色": "主犯"},
                {"P编号": "P002", "姓名": "李四", "角色": "从犯"},
            ],
            table.rows,
        )

    def test_parse_tables_tolerates_padding_and_alignment_markers(self):
        parsed = tables.parse_tables(PADDED_TEXT)
        self.assertEqual(1, len(parsed))
        self.assertEqual(("P编号", "姓名"), parsed[0].header)
        self.assertEqual([{"P编号": "P001", "姓名": "张   三"}], parsed[0].rows)

    def test_parse_tables_skips_fenced_code_blocks(self):
        headers = [table.header for table in tables.parse_tables(FENCED_TEXT)]
        self.assertEqual([("E编号", "证据名称")], headers)

    def test_shorthand_cell_and_separator_recognizers(self):
        self.assertEqual(("A", "B"), tables.split_cells(" | A | B | "))
        self.assertEqual(None, tables.split_cells("没有竖线"))
        self.assertEqual(True, tables.is_separator("|---|---|"))
        self.assertEqual(True, tables.is_separator("| :--- | ---: |"))
        self.assertEqual(False, tables.is_separator("| 甲 | 乙 |"))


class TableHeaderGuardTest(unittest.TestCase):
    def test_require_table_returns_rows_keyed_by_exact_header(self):
        rows = tables.parse_rows(PEOPLE_TEXT, ("P编号", "姓名", "角色"))
        self.assertEqual(["P001", "P002"], [row["P编号"] for row in rows])

    def test_require_table_rejects_reordered_header_without_guessing(self):
        with self.assertRaises(tables.TableError):
            tables.require_table(PEOPLE_TEXT, ("姓名", "P编号", "角色"))

    def test_require_table_rejects_renamed_header(self):
        with self.assertRaises(tables.TableError):
            tables.require_table(PEOPLE_TEXT, ("P编号", "姓名", "身份"))

    def test_require_table_rejects_absent_header(self):
        with self.assertRaises(tables.TableError):
            tables.require_table(PEOPLE_TEXT, ("E编号", "证据名称"))

    def test_find_table_returns_none_instead_of_guessing(self):
        self.assertEqual(None, tables.find_table(PEOPLE_TEXT, ("姓名", "P编号", "角色")))
        self.assertIsNotNone(tables.find_table(PEOPLE_TEXT, ("P编号", "姓名", "角色")))


class IdAllocationTest(unittest.TestCase):
    def test_next_id_starts_at_001_when_text_is_empty(self):
        self.assertEqual("M001", ids.next_id("M", ""))

    def test_next_id_uses_max_plus_one_not_row_count(self):
        text = "| M002 | 甲 |\n| M005 | 乙 |\n"
        self.assertEqual("M006", ids.next_id("M", text))

    def test_next_id_zero_pads_to_three_digits(self):
        self.assertEqual("M010", ids.next_id("M", "| M009 |"))
        self.assertEqual("M100", ids.next_id("M", "| M099 |"))

    def test_next_id_ignores_other_prefixes(self):
        text = "| E099 |\n| L050 |\n| P090 |\n| M002 |\n"
        self.assertEqual("M003", ids.next_id("M", text))

    def test_next_id_supports_every_declared_prefix(self):
        for prefix in ids.ID_PREFIXES:
            with self.subTest(prefix=prefix):
                self.assertEqual(prefix + "003", ids.next_id(prefix, "%s002 号" % prefix))

    def test_next_id_rejects_unknown_prefix(self):
        with self.assertRaises(ValueError):
            ids.next_id("Z", "Z001")

    def test_allocate_id_rereads_before_write(self):
        # 第一次读到的文本最大号 T006（⇒ T007），写入前重读时外部已追加 T007
        # （⇒ T008）。只取一次 max+1 会撞号，返回 T007。
        snapshots = iter(
            [
                "| T006 | 现场勘查 |\n",
                "| T006 | 现场勘查 |\n| T007 | 外部线程追加 |\n",
            ]
        )

        def read_text():
            return next(snapshots)

        self.assertEqual("T008", ids.allocate_id("T", read_text))


BLOCK_TEXT = """# 抓捕对象清单

## 抓捕对象

<!-- AUTO:BEGIN 抓捕对象 -->
| 序号 | P编号 |
|---|---|
| 1 | P001 |
<!-- AUTO:END 抓捕对象 -->

块外正文一字不动。
"""


class CloseoutSessionsTest(unittest.TestCase):
    """digest 判定已收口与 closeout 追加前查重共用的一条解析（#002-06）。"""

    def test_session_values_are_normalized_to_names(self):
        text = (
            "## 收口 · 2026-11-29\n\n"
            "- 会话文件夹：00-工作区/会话甲/\n"
            "- 会话文件夹: 会话乙\\\n"
            "- 会话文件夹：会话丙\n"
        )
        self.assertEqual(
            {"会话甲", "会话乙", "会话丙"}, blocks.closeout_sessions(text)
        )

    def test_only_closeout_blocks_count(self):
        text = (
            "## 今日工作\n\n- 会话文件夹：块外\n\n"
            "## 收口后补充\n\n- 会话文件夹：伪块\n\n"
            "## 收口\n\n- 会话文件夹：真块\n\n## 另一节\n\n- 会话文件夹：后续\n"
        )
        self.assertEqual({"真块"}, blocks.closeout_sessions(text))


class BlockParseTest(unittest.TestCase):
    def test_parse_blocks_returns_name_and_inner_content(self):
        parsed = blocks.parse_blocks(BLOCK_TEXT)
        self.assertEqual(1, len(parsed))
        self.assertEqual("抓捕对象", parsed[0].name)
        self.assertEqual(
            "| 序号 | P编号 |\n|---|---|\n| 1 | P001 |",
            parsed[0].content,
        )

    def test_get_block_by_name(self):
        self.assertEqual(
            "| 序号 | P编号 |\n|---|---|\n| 1 | P001 |",
            blocks.get_block(BLOCK_TEXT, "抓捕对象"),
        )

    def test_text_without_blocks_parses_to_empty_list(self):
        self.assertEqual([], blocks.parse_blocks("# 没有托管块\n\n正文\n"))

    def test_unpaired_begin_raises(self):
        text = "<!-- AUTO:BEGIN 甲 -->\n内容\n"
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)

    def test_unpaired_end_raises(self):
        text = "内容\n<!-- AUTO:END 甲 -->\n"
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)

    def test_end_name_mismatch_raises(self):
        text = "<!-- AUTO:BEGIN 甲 -->\n内容\n<!-- AUTO:END 乙 -->\n"
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)

    def test_duplicate_block_name_raises(self):
        text = (
            "<!-- AUTO:BEGIN 甲 -->\n1\n<!-- AUTO:END 甲 -->\n"
            "<!-- AUTO:BEGIN 甲 -->\n2\n<!-- AUTO:END 甲 -->\n"
        )
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)

    def test_nested_block_raises(self):
        text = (
            "<!-- AUTO:BEGIN 外 -->\n"
            "<!-- AUTO:BEGIN 内 -->\n"
            "<!-- AUTO:END 内 -->\n"
            "<!-- AUTO:END 外 -->\n"
        )
        with self.assertRaises(blocks.BlockError):
            blocks.parse_blocks(text)

    def test_replace_block_changes_only_the_inside(self):
        new_inner = "| 序号 | P编号 |\n|---|---|\n| 2 | P002 |"
        replaced = blocks.replace_block(BLOCK_TEXT, "抓捕对象", new_inner)
        self.assertEqual(new_inner, blocks.get_block(replaced, "抓捕对象"))
        self.assertEqual(
            BLOCK_TEXT.split("<!-- AUTO:BEGIN")[0],
            replaced.split("<!-- AUTO:BEGIN")[0],
        )
        self.assertEqual(
            "\n块外正文一字不动。\n",
            replaced.split("<!-- AUTO:END 抓捕对象 -->\n")[1],
        )
        self.assertEqual(False, "| 1 | P001 |" in replaced)

    def test_replace_block_preserves_crlf_outside_the_block(self):
        text = BLOCK_TEXT.replace("\n", "\r\n")
        replaced = blocks.replace_block(text, "抓捕对象", "| 9 |")
        self.assertEqual(
            text.split("<!-- AUTO:BEGIN")[0],
            replaced.split("<!-- AUTO:BEGIN")[0],
        )
        self.assertEqual(replaced.count("\n"), replaced.count("\r\n"))


FINGERPRINT_TEXT = """# 人员台账

<!-- AUTO:BEGIN 抓捕对象 -->
| 序号 | P编号 |
|---|---|
| 1 | P001 |
<!-- AUTO:END 抓捕对象 -->

> 状态：在逃 / 已到案

| P编号 | 姓名 | 角色 |
|---|---|---|
| P001 | 张三 | 主犯 |
| P002 | 李四 | 从犯 |
"""


class FingerprintNormalizeTest(unittest.TestCase):
    def test_extract_data_rows_skips_header_separator_comments_and_blank(self):
        self.assertEqual(
            [
                "| 1 | P001 |",
                "| P001 | 张三 | 主犯 |",
                "| P002 | 李四 | 从犯 |",
            ],
            fingerprint.extract_data_rows(FINGERPRINT_TEXT),
        )

    def test_normalize_line_collapses_padding_and_internal_whitespace(self):
        self.assertEqual(
            "|P001|张 三|主犯|",
            fingerprint.normalize_line("  |  P001 |  张   三  |  主犯 |  "),
        )

    def test_normalize_line_strips_outer_whitespace_of_plain_lines(self):
        self.assertEqual("普通 文本", fingerprint.normalize_line("  普通   文本  "))


class SourceDigestTest(unittest.TestCase):
    def test_source_digest_is_sixteen_lowercase_hex(self):
        digest = fingerprint.source_digest(["| P001 |"])
        self.assertEqual(16, len(digest))
        self.assertEqual(True, all(ch in "0123456789abcdef" for ch in digest))

    def test_source_digest_is_stable_for_the_same_input(self):
        rows = ["| P001 | 张三 | 主犯 |", "| P002 | 李四 | 从犯 |"]
        self.assertEqual(
            fingerprint.source_digest(rows),
            fingerprint.source_digest(list(rows)),
        )

    def test_source_digest_matches_gold_value(self):
        rows = ["| P001 | 张三 | 主犯 |", "| P002 | 李四 | 从犯 |"]
        self.assertEqual("e310a4a424b5b118", fingerprint.source_digest(rows))

    def test_source_digest_of_no_rows_is_sha256_of_empty_string(self):
        self.assertEqual(
            hashlib.sha256(b"").hexdigest()[:16],
            fingerprint.source_digest([]),
        )

    def test_source_digest_joins_rows_without_trailing_newline(self):
        self.assertEqual("29040eff2aeb0b28", fingerprint.source_digest(["| P001 |"]))
        self.assertEqual(
            "a95825ae0d05f77d",
            fingerprint.source_digest(["| P001 |", "| P002 |"]),
        )

    def test_source_digest_accepts_document_text(self):
        self.assertEqual(
            fingerprint.source_digest(
                [
                    "| 1 | P001 |",
                    "| P001 | 张三 | 主犯 |",
                    "| P002 | 李四 | 从犯 |",
                ]
            ),
            fingerprint.source_digest(FINGERPRINT_TEXT),
        )

    def test_source_digest_depends_on_source_order(self):
        forward = fingerprint.source_digest(["| P001 |", "| P002 |"])
        backward = fingerprint.source_digest(["| P002 |", "| P001 |"])
        self.assertEqual(False, forward == backward)

    def test_source_digest_ignores_cosmetic_padding(self):
        self.assertEqual(
            fingerprint.source_digest(["| P001 | 张三 |"]),
            fingerprint.source_digest(["  |  P001  |   张三   |  "]),
        )


class AtomicWriteTest(unittest.TestCase):
    """``fsops.atomic_write``：整份写入、失败清理、临时文件按目标名命名。"""

    def setUp(self):
        self._directory = tempfile.TemporaryDirectory()
        self.directory = self._directory.name

    def tearDown(self):
        self._directory.cleanup()

    def _target(self, name="00-协同台账.md"):
        return os.path.join(self.directory, name)

    def _read(self, path):
        with io.open(path, "r", encoding="utf-8", newline="") as handle:
            return handle.read()

    def _tmp_entries(self):
        return [name for name in os.listdir(self.directory) if name.endswith(".tmp")]

    def test_atomic_write_writes_exact_utf8_text(self):
        path = self._target()
        text = "# 协同台账\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 张三 |\n"
        self.assertIsNone(fsops.atomic_write(path, text))
        self.assertEqual(text, self._read(path))
        self.assertEqual([], self._tmp_entries())

    def test_atomic_write_replaces_existing_content(self):
        path = self._target()
        fsops.atomic_write(path, "旧内容\n")
        fsops.atomic_write(path, "新内容\n")
        self.assertEqual("新内容\n", self._read(path))
        self.assertEqual(["00-协同台账.md"], os.listdir(self.directory))

    def test_atomic_write_names_temp_file_after_target(self):
        path = self._target()
        captured = {}
        real_mkstemp = tempfile.mkstemp

        def spy(*args, **kwargs):
            captured.update(kwargs)
            return real_mkstemp(*args, **kwargs)

        with mock.patch("scripts.lib.fsops.tempfile.mkstemp", side_effect=spy):
            fsops.atomic_write(path, "内容\n")

        self.assertEqual(".00-协同台账.md.", captured.get("prefix"))
        self.assertEqual(".tmp", captured.get("suffix"))
        self.assertEqual(self.directory, captured.get("dir"))

    def test_atomic_write_failure_keeps_old_file_and_cleans_temp(self):
        path = self._target()
        fsops.atomic_write(path, "旧内容\n")
        # 目标被锁时 os.replace 抛 PermissionError（OSError 子类），异常原样上抛。
        error = PermissionError("目标被锁")
        with mock.patch("scripts.lib.fsops.os.replace", side_effect=error):
            with self.assertRaises(PermissionError) as caught:
                fsops.atomic_write(path, "新内容\n")
        self.assertIs(error, caught.exception)
        self.assertEqual("旧内容\n", self._read(path))
        self.assertEqual([], self._tmp_entries())
        self.assertEqual(["00-协同台账.md"], os.listdir(self.directory))


CHANGELOG_HEADER = ("日期", "变更内容", "影响文件", "操作人", "备注")

LOG_TEXT = """# 变更日志

| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-01-01 | 旧记录 | 旧.md | ai | 指纹 1 |

## 后续正文

正文内容。
"""

LOG_TEXT_WITH_NEW_ROW = """# 变更日志

| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-01-01 | 旧记录 | 旧.md | ai | 指纹 1 |
| 2026-01-02 | 新记录 | 新.md | ai | 指纹 2 |

## 后续正文

正文内容。
"""


class TableAppendRowTest(unittest.TestCase):
    """``append_row``：插到目标表格末尾（后续正文之前），换行风格随原文。

    表头缺失 / 不唯一抛 ``TableError``，不猜目标表（与 ``require_table`` 同口径）。
    """

    def _row(self):
        return ["2026-01-02", "新记录", "新.md", "ai", "指纹 2"]

    def test_append_row_inserts_after_last_row_before_following_body(self):
        result = tables.append_row(LOG_TEXT, CHANGELOG_HEADER, self._row())
        self.assertEqual(LOG_TEXT_WITH_NEW_ROW, result)
        self.assertGreater(result.index("新记录"), result.index("旧记录"))
        self.assertLess(result.index("新记录"), result.index("## 后续正文"))

    def test_append_row_preserves_crlf(self):
        text = LOG_TEXT.replace("\n", "\r\n")
        result = tables.append_row(text, CHANGELOG_HEADER, self._row())
        new_row = "| 2026-01-02 | 新记录 | 新.md | ai | 指纹 2 |\r\n"
        self.assertIn(new_row, result)
        self.assertNotIn("\n", result.replace("\r\n", ""))

    def test_append_row_missing_header_raises_table_error(self):
        with self.assertRaises(tables.TableError):
            tables.append_row("# 无表格\n\n正文。\n", CHANGELOG_HEADER, self._row())

    def test_append_row_duplicate_header_raises_table_error(self):
        text = LOG_TEXT + "\n| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |\n|---|---|---|---|---|\n| 2026-01-01 | 重复表 | 旧.md | ai | 指纹 1 |\n"
        with self.assertRaises(tables.TableError):
            tables.append_row(text, CHANGELOG_HEADER, self._row())

    def test_append_row_rejects_row_with_wrong_cell_count(self):
        with self.assertRaises(tables.TableError):
            tables.append_row(LOG_TEXT, CHANGELOG_HEADER, ["2026-01-02", "新记录"])


class DigestAtomicWriteDelegationTest(unittest.TestCase):
    """``digest`` 保留 ``_atomic_write`` 这个名字，绑定到共享实现。"""

    def test_digest_private_name_binds_to_shared_implementation(self):
        from scripts import digest

        self.assertIs(fsops.atomic_write, digest._atomic_write)


if __name__ == "__main__":
    unittest.main()
