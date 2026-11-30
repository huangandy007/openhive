"""编号前缀与摘录台账 Z 的数据契约（T010 / data-model §2.2–§2.3）。

- ``ID_PREFIXES`` 追加 ``Z`` 后共 12 个，顺序追加在末尾（不重排既有前缀）；
- ``next_id("Z", 文本)`` 从 ``Z001`` 起、至少三位，``Z999 → Z1000``；
- 台账路径、9 列表头与三组受控值与 data-model §2.2 逐字一致
  （表头与模板共用同一份，``tables.require_table`` 是精确匹配）。

断言用精确元组 / 布尔比较（``#013-12``），不断言自由文本措辞（TR-011）。
"""

import unittest

from scripts.lib import constants, ids


class ZPrefixTest(unittest.TestCase):
    def test_z_is_appended_as_the_twelfth_prefix(self):
        self.assertEqual(12, len(ids.ID_PREFIXES))
        self.assertEqual("Z", ids.ID_PREFIXES[-1])
        self.assertEqual(len(ids.ID_PREFIXES), len(set(ids.ID_PREFIXES)))

    def test_next_id_starts_at_z001_for_empty_text(self):
        self.assertEqual("Z001", ids.next_id("Z", ""))

    def test_next_id_rolls_over_to_four_digits_after_z999(self):
        self.assertEqual("Z1000", ids.next_id("Z", "| Z999 |"))

    def test_next_id_uses_max_plus_one_not_row_count(self):
        text = "| Z002 | 甲 |\n| Z005 | 乙 |\n"
        self.assertEqual("Z006", ids.next_id("Z", text))

    def test_next_id_ignores_other_prefixes(self):
        text = "| M999 |\n| Z002 |\n| E050 |\n"
        self.assertEqual("Z003", ids.next_id("Z", text))

    def test_next_id_still_rejects_prefixes_outside_the_whitelist(self):
        with self.assertRaises(ValueError):
            ids.next_id("Q", "Q001")


class ZConstantsTest(unittest.TestCase):
    def test_ledger_path_points_at_the_excerpt_directory(self):
        self.assertEqual("摘录/00-材料摘录台账.md", constants.Z_LEDGER)

    def test_header_has_nine_columns_in_fixed_order(self):
        self.assertEqual(
            (
                "摘录号",
                "M编号",
                "材料类型",
                "时间",
                "主体",
                "要点（事实）",
                "原文定位",
                "可作证据",
                "状态",
            ),
            constants.Z_HEADER,
        )

    def test_controlled_values_are_exact_ordered_tuples(self):
        self.assertEqual(("言词", "书证", "电子数据", "鉴定意见"), constants.Z_TYPES)
        self.assertEqual(("待评估", "是", "否"), constants.Z_EVIDENCE)
        self.assertEqual(("草稿", "已核对"), constants.Z_STATUSES)


if __name__ == "__main__":
    unittest.main()
