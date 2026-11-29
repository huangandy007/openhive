"""US5 看板 ``_render_board``（T013 / data-model §3.2）。

看板是**纯函数**产出的一份单文件 HTML 打印件：五段与索引同列同数据、无链接、
无脚本、无外链、所有动态文本转义、单文件 < 300 KB、内联 ``BOARD_CSS``（A4）。

每条用例只钉一条契约（TR-011）。本文件不碰 ``run()`` / 写盘 / ``--json``（T014）。
"""

import re
import unittest

from scripts import digest
from scripts.tests.test_digest import (
    Z_LEDGER,
    IndexCollectTestBase,
    a_row_at,
    d_row_at,
    e_row_at,
    l_row_at,
    m_row_at,
    p_row_at,
    v_row_at,
    z_row_at,
)
from scripts.tests.validate_fixtures import (
    A_LEDGER,
    CASE_INFO,
    D_LEDGER,
    E_LEDGER,
    L_LEDGER,
    M_LEDGER,
    P_LEDGER,
    T_LEDGER,
    V_LEDGER,
    append_row,
    project_path,
    read_text,
    t_row,
    write_text,
)

STAMP = "2026-11-29 10:00"
# 故意与 stamp 不同：页头两处时刻同源取 stamp，不取统计基准日。
DATE_TEXT = "2026-11-27"

SECTION_TITLES = [
    "一、家里有什么",
    "二、要你处理",
    "三、专题主线",
    "四、最近变动",
    "五、人员速览",
]


class BoardRenderTest(IndexCollectTestBase):
    """T013：看板渲染契约。"""

    def seed_full(self):
        append_row(self.root, M_LEDGER, m_row_at("M001", "2026-11-25", "已归档"))
        append_row(self.root, M_LEDGER, m_row_at("M002", "2026-11-26", "待归档"))
        append_row(self.root, E_LEDGER, e_row_at("E001", "2026-11-20", "2026-11-21", "已确认"))
        append_row(self.root, E_LEDGER, e_row_at("E002", "2026-11-22", "", "草稿"))
        append_row(self.root, A_LEDGER, a_row_at("A001", "2026-11-23", "[证据] 张三资金去向"))
        append_row(self.root, L_LEDGER, l_row_at("L001", "2026-11-24", "待核查"))
        append_row(self.root, L_LEDGER, l_row_at("L002", "2026-11-24", "已排除"))
        append_row(self.root, V_LEDGER, v_row_at("V001", "2026-11-24"))
        append_row(self.root, T_LEDGER, t_row("T001", "待办", "持续"))
        append_row(self.root, P_LEDGER, p_row_at("P001", "张三", "已到案", "E001、L001"))
        append_row(self.root, P_LEDGER, p_row_at("P002", "李四", "在逃"))
        append_row(self.root, D_LEDGER, d_row_at("D001", "文书/报捕/提请批准逮捕书.md", "2026-11-25"))
        append_row(self.root, D_LEDGER, d_row_at("D002", "文书/起诉/起诉意见书.md"))
        self.make_workspace_dir("2026-11-29-会话甲")

    def render(self, collected=None):
        if collected is None:
            collected = self.collect()
        return digest._render_board(DATE_TEXT, STAMP, collected)

    # --- 文件名 / 结构 -----------------------------------------------------

    def test_board_constant_is_contract_path(self):
        self.assertEqual("01-展示区/看板.html", digest.BOARD)

    def test_output_is_a_single_complete_html_document(self):
        text = self.render()
        self.assertTrue(text.startswith("<!DOCTYPE html>\n"))
        self.assertIn('<html lang="zh-CN">', text)
        self.assertIn('<meta charset="utf-8">', text)
        self.assertTrue(text.endswith("</html>\n"))
        self.assertFalse(text.endswith("\n\n"))

    def test_inline_css_is_printable_and_self_contained(self):
        text = self.render()
        self.assertIn("<style>", text)
        self.assertIn(digest.BOARD_CSS, text)
        self.assertIn("@page { size: A4; margin: 12mm }", digest.BOARD_CSS)
        self.assertIn("font-family: -apple-system", digest.BOARD_CSS)
        self.assertNotIn("@import", digest.BOARD_CSS)
        self.assertNotIn("url(", digest.BOARD_CSS)
        self.assertNotIn("<link", text)

    # --- 五段标题与顺序 ----------------------------------------------------

    def test_five_section_titles_verbatim_in_order(self):
        titles = re.findall(r"<h2>([^<]+)</h2>", self.render())
        self.assertEqual(SECTION_TITLES, titles)

    # --- 页头 --------------------------------------------------------------

    def test_header_echoes_case_name_and_generation_stamp(self):
        text = self.render()
        self.assertIn("<title>案件索引 · 测试案件</title>", text)
        self.assertIn("<h1>案件索引 · 测试案件</h1>", text)
        self.assertIn(
            '<p class="meta">生成于 %s ｜ 数据基准 %s ｜ '
            "由 scripts/digest.py 生成，请勿手改</p>" % (STAMP, STAMP),
            text,
        )

    def test_header_stamp_is_same_source_as_index(self):
        collected = self.collect()
        board = digest._render_board(DATE_TEXT, STAMP, collected)
        index = digest._render_index(STAMP, collected)
        stamp_line = "生成于 %s ｜ 数据基准 %s" % (STAMP, STAMP)
        self.assertIn(stamp_line, index)
        self.assertIn(stamp_line, board)

    # --- 无链接 / 无脚本 / 无外链 -----------------------------------------

    def test_no_links_scripts_or_external_resources(self):
        text = self.render()
        lowered = text.lower()
        for needle in (
            "href",
            "src=",
            "<script",
            "@import",
            "url(",
            "](",
            "<link",
            "<a ",
        ):
            self.assertNotIn(needle, lowered, msg=needle)
        self.assertIsNone(
            re.search(r"\son[a-z]+\s*=", text, re.IGNORECASE),
            msg="不得出现内联事件处理器",
        )

    def test_entry_paths_are_plain_text_cells(self):
        self.seed_full()
        text = self.render()
        self.assertIn("<td>材料/00-材料登记表.md</td>", text)
        self.assertIn("<p>→ 详情见 专案协同/00-协同台账.md</p>", text)
        self.assertNotIn("../", text)

    # --- 转义 --------------------------------------------------------------

    def test_dynamic_case_name_and_cells_are_escaped(self):
        self.seed_full()
        case_path = project_path(self.root, CASE_INFO)
        write_text(
            case_path,
            read_text(case_path).replace(
                "| 测试案件 |", "| 张<script>alert(1)</script>&三 |"
            ),
        )
        append_row(
            self.root,
            L_LEDGER,
            l_row_at("L009", "2026-11-25", "待核查", "线索<b>&值"),
        )
        text = self.render()
        self.assertIn("张&lt;script&gt;alert(1)&lt;/script&gt;&amp;三", text)
        self.assertIn("线索&lt;b&gt;&amp;值", text)
        self.assertNotIn("<script", text.lower())
        self.assertNotIn("<b>", text)

    def test_pipe_and_markdown_link_shapes_are_neutralized(self):
        """``|`` 与 ``](`` 在动态文本里也不得原样落进看板（T007 裁定）。"""
        self.seed_full()
        collected = self.collect()
        collected["case_name"] = "甲](乙|丙"
        collected["index_rows"]["工作区"]["构成"] = {"会话](x|y": "待归档"}
        text = self.render(collected)
        self.assertIn("甲]&#40;乙&#124;丙", text)
        self.assertNotIn("](", text)
        self.assertNotIn("|", text)

    # --- 数据一致性 --------------------------------------------------------

    def test_excerpt_counts_match_index_under_same_stamp(self):
        for index in range(1, 6):
            append_row(self.root, Z_LEDGER, z_row_at("Z%03d" % index))
        collected = self.collect()
        board = digest._render_board(DATE_TEXT, STAMP, collected)
        index_text = digest._render_index(STAMP, collected)
        self.assertIn("| 摘录 | 5 条 | 草稿 5 / 已核对 0 |", index_text)
        self.assertIn(
            "<td>摘录</td><td>5 条</td><td>草稿 5 / 已核对 0</td>"
            "<td>摘录/00-材料摘录台账.md</td>",
            board,
        )

    def test_sections_mirror_index_data(self):
        self.seed_full()
        collected = self.collect()
        board = digest._render_board(DATE_TEXT, STAMP, collected)
        self.assertIn(digest._handling_summary(collected), board)
        for topic in collected["topics"]:
            for key in ("专题", "目的", "状态"):
                self.assertIn(topic[key], board, msg=topic)
        for item in collected["recent"]:
            self.assertIn(item["名称"], board, msg=item)
        for person in collected["people"]:
            self.assertIn(person["人"], board, msg=person)

    def test_empty_project_keeps_zero_rows_and_placeholder(self):
        text = self.render()
        self.assertIn("<td>摘录</td><td>0 条</td><td>草稿 0 / 已核对 0</td>", text)
        self.assertIn("<p>暂无变动</p>", text)

    # --- 尺寸 --------------------------------------------------------------

    def test_board_stays_under_300_kb(self):
        people = "".join(
            p_row_at("P%04d" % index, "张三", "在逃") + "\n"
            for index in range(1, 3001)
        )
        append_row(self.root, P_LEDGER, people.rstrip("\n"))
        clues = "".join(
            l_row_at("L%04d" % index, "2026-11-20", "待核查") + "\n"
            for index in range(1, 3001)
        )
        append_row(self.root, L_LEDGER, clues.rstrip("\n"))
        excerpts = "".join(
            z_row_at("Z%04d" % index) + "\n" for index in range(1, 3001)
        )
        append_row(self.root, Z_LEDGER, excerpts.rstrip("\n"))
        for index in range(1, 41):
            self.make_workspace_dir("2026-11-29-会话%03d" % index)
        text = self.render()
        self.assertLess(len(text.encode("utf-8")), 300 * 1024)


if __name__ == "__main__":
    unittest.main()
