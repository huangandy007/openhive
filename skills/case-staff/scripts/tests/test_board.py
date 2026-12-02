"""US5 看板 ``_render_board``（T013 / data-model §3.2）与三份全有或全无（T014 / §3.3）。

看板是**纯函数**产出的一份单文件 HTML 打印件：五段与索引同列同数据、无链接、
无脚本、无外链、所有动态文本转义、单文件 < 300 KB、内联 ``BOARD_CSS``（A4）。

``run()`` 侧：一次运行写三份（协同台账 + 索引 + 看板）；顺序见 §3.3——
解析失败 ⇒ 三份都不写；三路径逐一预检；三份内存渲染完再写；``--json`` 增 ``board``；
``--open`` 只开索引。第 4 步三步之间被强杀仍可能只落前两份（已知边界，本文件不钉）。

每条用例只钉一条契约（TR-011）。
"""

import datetime
import hashlib
import io
import os
import re
import shutil
import unittest
from unittest import mock

from scripts import digest
from scripts.tests.test_digest import (
    BASE_TEXT,
    DASHBOARD,
    INDEX,
    Z_LEDGER,
    DigestTestBase,
    IndexCollectTestBase,
    a_row_at,
    d_row_at,
    e_row_at,
    l_row_at,
    m_row_at,
    p_row_at,
    set_file_mtime,
    snapshot,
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

    def test_people_table_includes_identity_role_and_priority_order(self):
        append_row(self.root, P_LEDGER, p_row_at("P003", "证人乙", "已到案", "E001", identity="证人", role=""))
        append_row(self.root, P_LEDGER, p_row_at("P001", "嫌疑低", "在逃", ""))
        append_row(self.root, P_LEDGER, p_row_at("P002", "嫌疑高", "在逃", "E001、E002、L001"))
        section = self.render().split("<h2>五、人员速览</h2>", 1)[1].split("</section>", 1)[0]
        self.assertIn(
            "<th>人</th><th>身份</th><th>角色/层级</th><th>状态</th>"
            "<th>关联 E</th><th>关联 L</th>",
            section,
        )
        self.assertLess(section.index("P002"), section.index("P001"))
        self.assertLess(section.index("P001"), section.index("P003"))
        self.assertIn("<td>P002 嫌疑高</td><td>嫌疑人</td><td>主犯</td>", section)

    def test_people_identity_and_role_are_escaped(self):
        append_row(
            self.root,
            P_LEDGER,
            p_row_at("P001", "张三", "在逃", "", identity="嫌疑<script>", role="主犯&"),
        )
        board = self.render()
        self.assertIn("嫌疑&lt;script&gt;", board)
        self.assertIn("主犯&amp;", board)
        self.assertNotIn("<script>", board)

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


# --- T014：把看板接进 run()，三份全有或全无（data-model §3.3） -----------------

INJECTED_STAMP = datetime.datetime(2026, 11, 29, 10, 5)
INJECTED_STAMP_TEXT = "2026-11-29 10:05"
ARTIFACTS = (DASHBOARD, INDEX, digest.BOARD)


def fingerprint(path):
    """``(sha256, mtime_ns)``：判断「有没有写」不看内容猜测，看字节与时间戳。"""
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest(), os.stat(path).st_mtime_ns


class BoardRunTest(DigestTestBase):
    """T014：``run()`` 一次运行写三份派生文件。"""

    def board_path(self):
        return project_path(self.root, digest.BOARD)

    def read_board(self):
        with io.open(self.board_path(), "r", encoding="utf-8", newline="") as handle:
            return handle.read()

    def run_injected(self, today):
        args = digest.build_parser().parse_args(["--root", self.root])
        return digest.run(args, today=today)

    def assert_three_absent(self):
        for relative in ARTIFACTS:
            self.assertFalse(
                os.path.isfile(project_path(self.root, relative)), msg=relative
            )

    # --- 成功路径 ----------------------------------------------------------

    def test_one_run_rewrites_all_three_with_same_stamp(self):
        # 预置可辨识旧内容 + 2000 年的 mtime：三份里任何一份没被重写都会红。
        for relative in ARTIFACTS:
            write_text(project_path(self.root, relative), "OLD-SENTINEL\n")
            set_file_mtime(
                project_path(self.root, relative), datetime.date(2000, 1, 1)
            )
        old_mtimes = {
            relative: os.stat(project_path(self.root, relative)).st_mtime_ns
            for relative in ARTIFACTS
        }

        code, payload = self.run_injected(INJECTED_STAMP)

        self.assertEqual(0, code, msg=payload)
        self.assertTrue(payload["ok"])
        for relative in ARTIFACTS:
            self.assertGreater(
                os.stat(project_path(self.root, relative)).st_mtime_ns,
                old_mtimes[relative],
                msg="未被重写：%s" % relative,
            )

        dashboard = self.read_dashboard()
        self.assertEqual("# 协同台账", dashboard.splitlines()[0])
        with io.open(
            project_path(self.root, INDEX), "r", encoding="utf-8", newline=""
        ) as handle:
            index = handle.read()
        self.assertEqual("# 案件索引 · 测试案件", index.splitlines()[0])
        board = self.read_board()
        self.assertTrue(board.startswith("<!DOCTYPE html>\n"))
        self.assertIn("<h1>案件索引 · 测试案件</h1>", board)
        self.assertNotIn("OLD-SENTINEL", board)

        # 页头 stamp 同源：索引第二行与看板 meta 行的两处时刻逐字相同。
        index_match = re.match(
            r"^> 生成于 (.+?) ｜ 数据基准 (.+?) ｜", index.splitlines()[1]
        )
        header_match = re.search(
            r'<p class="meta">生成于 (.+?) ｜ 数据基准 (.+?) ｜', board
        )
        self.assertIsNotNone(index_match)
        self.assertIsNotNone(header_match)
        self.assertEqual(
            (INJECTED_STAMP_TEXT, INJECTED_STAMP_TEXT), index_match.groups()
        )
        self.assertEqual(index_match.groups(), header_match.groups())

    def test_json_payload_board_is_verbatim_contract_path(self):
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertEqual("01-展示区/看板.html", payload["board"])
        self.assertEqual(DASHBOARD, payload["path"])
        self.assertEqual(INDEX, payload["index"])

    # --- 第 1 步：解析台账失败 ⇒ 三份都不写 --------------------------------

    def test_broken_source_header_exits_2_and_leaves_three_untouched(self):
        self.assertEqual(0, self.payload()[0])
        before = {relative: fingerprint(project_path(self.root, relative)) for relative in ARTIFACTS}

        ledger_path = project_path(self.root, "材料/00-材料登记表.md")
        text = read_text(ledger_path)
        broken = text.replace("| M编号 |", "| 坏表头 |", 1)
        self.assertNotEqual(text, broken, msg="夹具必须真的改坏 M 台账表头")
        write_text(ledger_path, broken)

        code, payload, _stderr = self.payload()

        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertIn(
            "TABLE_INVALID", {item["code"] for item in payload["errors"]}
        )
        after = {relative: fingerprint(project_path(self.root, relative)) for relative in ARTIFACTS}
        self.assertEqual(before, after, msg="解析失败不得写半份")

    # --- 第 2 步：三路径逐一预检 ------------------------------------------

    def test_missing_output_directory_exits_2_without_writing_any_file(self):
        shutil.rmtree(project_path(self.root, "01-展示区"))
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertIn("FILE_MISSING", {item["code"] for item in payload["errors"]})
        self.assert_three_absent()

    def test_board_path_link_outside_root_is_rejected_without_write(self):
        outside = os.path.join(self._tmp.name, "outside_board")
        os.mkdir(outside)
        outside_file = os.path.join(outside, "看板.html")
        with io.open(outside_file, "w", encoding="utf-8", newline="") as handle:
            handle.write("OUTSIDE\n")
        try:
            os.symlink(outside_file, self.board_path())
        except (OSError, NotImplementedError) as exc:
            self.skipTest("本机不能创建符号链接：%s" % exc)

        before = snapshot(self.root)
        code, payload, _stderr = self.payload()

        self.assertEqual(2, code, msg=payload)
        self.assertEqual(False, payload["ok"])
        self.assertEqual(
            [digest.BOARD],
            [
                item["file"]
                for item in payload["errors"]
                if item["code"] == "SYMLINK_OUTSIDE"
            ],
            msg="第三份（看板）的越界预检必须单独成立",
        )
        with io.open(outside_file, "r", encoding="utf-8", newline="") as handle:
            self.assertEqual("OUTSIDE\n", handle.read())
        self.assertEqual(before, snapshot(self.root))

    # --- 第 3 步：三份内存渲染完再写 --------------------------------------

    def test_board_render_failure_writes_none_of_the_three(self):
        self.assertEqual(0, self.payload()[0])
        for relative in ARTIFACTS:
            write_text(project_path(self.root, relative), "OLD-SENTINEL\n")
            set_file_mtime(
                project_path(self.root, relative), datetime.date(2000, 1, 1)
            )
        before = {relative: fingerprint(project_path(self.root, relative)) for relative in ARTIFACTS}

        with mock.patch.object(
            digest, "_render_board", side_effect=RuntimeError("boom")
        ):
            code, payload, _stderr = self.payload()

        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        after = {relative: fingerprint(project_path(self.root, relative)) for relative in ARTIFACTS}
        self.assertEqual(before, after, msg="看板渲染失败时前两份也不得落盘")

    # --- --open 行为不变 ---------------------------------------------------

    def test_open_still_opens_index_only(self):
        with mock.patch.object(digest, "_open_path") as opener:
            code, payload, _stderr = self.payload(extra=["--open"])
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        opener.assert_called_once_with(project_path(self.root, DASHBOARD))
        self.assertNotEqual(self.board_path(), opener.call_args.args[0])
        self.assertTrue(os.path.isfile(self.board_path()))


if __name__ == "__main__":
    unittest.main()
