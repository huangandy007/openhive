"""``digest.py`` 的行为测试（T008 / US6 / FR-084）。

每条用例只钉一条结构化行为（TR-011）：六段标题与顺序、积压/逾期来自
``validate_case`` 的同一判据、主数据只读（运行前后逐文件 sha256 不变）、
整文件重生且稳定、读取/表格解析失败退出码 2 且磁盘零改动、``--json`` 单对象、
``--open`` 失败只警告。

夹具用 ``init_case`` 建完整工作区；基准日一律经 ``--date`` 注入固定日期，
不依赖真实时钟。
"""

import datetime
import hashlib
import io
import json
import os
import re
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from scripts import digest
from scripts import validate_case
from scripts.lib import tables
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
    a_row,
    append_row,
    call_init,
    d_row,
    e_row,
    l_row,
    m_row,
    p_row,
    project_path,
    read_text,
    t_row,
    v_row,
    write_text,
)

BASE = datetime.date(2026, 11, 27)
BASE_TEXT = "2026-11-27"
DASHBOARD = "专案协同/00-协同台账.md"
INDEX = "01-展示区/案件索引.md"
BOARD = "01-展示区/看板.html"
STAGE_HEADER = (
    "阶段",
    "状态",
    "开始日期",
    "法定期限或节点",
    "负责人",
    "下一步",
    "阻塞或风险",
    "完成标志",
)
SECTION_TITLES = [
    "新增线索",
    "待办与逾期任务",
    "待决策",
    "风险",
    "收网准备度",
    "待归档与待归类积压",
]


def snapshot(root, skip=()):
    """返回 ``{项目相对路径: sha256}``；``skip`` 为要排除的相对路径序列。"""
    result = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(name for name in dirnames if not name.startswith("."))
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            relative = os.path.relpath(full, root).replace(os.sep, "/")
            if relative in skip:
                continue
            with open(full, "rb") as handle:
                result[relative] = hashlib.sha256(handle.read()).hexdigest()
    return result


def set_stage(root, stage, status=None, owner=None, next_step=None, risk=None):
    """改 ``案件信息.md`` 阶段看板的一行（其余单元格保持原样）。"""
    path = project_path(root, CASE_INFO)
    lines = read_text(path).splitlines()
    replaced = False
    for index, line in enumerate(lines):
        cells = tables.split_cells(line)
        if cells is None or len(cells) != len(STAGE_HEADER) or cells[0] != stage:
            continue
        cells = list(cells)
        if status is not None:
            cells[1] = status
        if owner is not None:
            cells[4] = owner
        if next_step is not None:
            cells[5] = next_step
        if risk is not None:
            cells[6] = risk
        lines[index] = "| " + " | ".join(cells) + " |"
        replaced = True
        break
    if not replaced:
        raise AssertionError("案件信息.md 缺少阶段行：%s" % stage)
    write_text(path, "\n".join(lines) + "\n")


def dashboard_headings(text):
    return [line[3:].strip() for line in text.splitlines() if line.startswith("## ")]


# --- 索引统计夹具（T008）：行内容可定制的台账行构造器 -------------------------


def m_row_at(mid, upload, status="已归档", name="说明.txt"):
    """M 行：上传时间可定制（recent 用）。"""
    path = "材料/99-其他/" + name
    return "| %s | %s | %s | 书证 | %s | | %s | |" % (
        mid,
        name,
        path,
        upload,
        status,
    )


def e_row_at(eid, extracted, confirmed="", status="已确认", name="证据名称"):
    cells = [
        eid,
        "书证",
        name,
        "M001",
        "民警",
        extracted,
        "某地",
        "",
        "内容",
        "事实",
        "",
        "",
        "",
        "",
        "",
        status,
        "民警",
        confirmed,
    ]
    return "| " + " | ".join(cells) + " |"


def a_row_at(aid, date, theme, status="分析中"):
    cells = [aid, date, theme, "", "推理", "", "", "中", status, "", ""]
    return "| " + " | ".join(cells) + " |"


def l_row_at(lid, date, status="待核查", content="线索内容"):
    cells = [lid, date, content, "E001", status, "", "", ""]
    return "| " + " | ".join(cells) + " |"


def v_row_at(vid, date, result="证实", content="核实内容"):
    cells = [vid, date, "L001", content, result, "E001", "", ""]
    return "| " + " | ".join(cells) + " |"


def p_row_at(
    pid,
    name,
    status,
    related="",
    alias="",
    object_page="",
    identity="嫌疑人",
    role="主犯",
):
    # 10 列顺序与 ``validate_case.P_HEADER`` 一致（020 data-model §1）。
    cells = [pid, name, alias, identity, role, "某单位", status, related, object_page, ""]
    return "| " + " | ".join(cells) + " |"


def d_row_at(did, path, review_time="", status="已签发", name="文书"):
    cells = [did, name, path, "", "通用", status, "", "", review_time]
    return "| " + " | ".join(cells) + " |"


Z_LEDGER = "摘录/00-材料摘录台账.md"


def z_row_at(zid, status="草稿"):
    """Z 行：九列顺序与 ``constants.Z_HEADER`` 一致（`#013-07` 喂真行原文）。"""
    cells = [
        zid,
        "M001",
        "言词",
        "2026-11-27",
        "张三",
        "张三称当日收到转账",
        "询问笔录第3页第2段",
        "待评估",
        status,
    ]
    return "| " + " | ".join(cells) + " |"


def set_file_mtime(path, date):
    """把文件 mtime 固定到某日中午（避开时区跨日）。"""
    stamp = datetime.datetime(date.year, date.month, date.day, 12, 0).timestamp()
    os.utime(path, (stamp, stamp))


class DigestTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self._tmp.name, "case")
        os.mkdir(self.root)
        code, payload, stderr = call_init(self.root)
        self.assertEqual(0, code, msg="stderr=%s" % stderr)
        self.assertTrue(payload["ok"])

    def tearDown(self):
        self._tmp.cleanup()

    def call_digest(self, extra=None, date=BASE_TEXT):
        argv = ["--root", self.root]
        if date is not None:
            argv.extend(["--date", date])
        argv.append("--json")
        if extra:
            argv.extend(extra)
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = digest.main(argv)
        return code, out.getvalue(), err.getvalue()

    def payload(self, extra=None, date=BASE_TEXT):
        code, stdout, stderr = self.call_digest(extra=extra, date=date)
        decoder = json.JSONDecoder()
        payload, end = decoder.raw_decode(stdout)
        self.assertEqual("", stdout[end:].strip(), msg="stdout 只允许一个 JSON 对象")
        return code, payload, stderr

    def read_dashboard(self):
        with io.open(
            project_path(self.root, DASHBOARD), "r", encoding="utf-8", newline=""
        ) as handle:
            return handle.read()

    def dashboard_bytes(self):
        with open(project_path(self.root, DASHBOARD), "rb") as handle:
            return handle.read()


class IndexCollectTestBase(DigestTestBase):
    """直接调 ``_collect``，不依赖 T009/T010 的渲染与 payload。"""

    def collect(self):
        vctx = validate_case.Context(self.root, BASE)
        ledgers, stages = digest._load_sources(vctx)
        return digest._collect(ledgers, stages, vctx)

    def make_workspace_dir(self, name):
        write_text(
            project_path(self.root, "00-工作区/%s/思路.md" % name),
            "草稿\n",
        )


class DigestIndexRowsTest(IndexCollectTestBase):
    """T008/T012：十行数量、九行构成之和、人员四值、文书按路径二级目录。"""

    def seed(self):
        append_row(self.root, M_LEDGER, m_row_at("M001", "2026-11-25", "已归档"))
        append_row(self.root, M_LEDGER, m_row_at("M002", "2026-11-26", "待归档"))
        append_row(self.root, E_LEDGER, e_row_at("E001", "2026-11-20", "2026-11-21", "已确认"))
        append_row(self.root, E_LEDGER, e_row_at("E002", "2026-11-22", "", "草稿"))
        append_row(self.root, A_LEDGER, a_row_at("A001", "2026-11-23", "[证据] 张三资金去向"))
        append_row(self.root, L_LEDGER, l_row_at("L001", "2026-11-24"))
        append_row(self.root, V_LEDGER, v_row_at("V001", "2026-11-24"))
        append_row(self.root, T_LEDGER, t_row("T001", "待办", "持续"))
        append_row(self.root, P_LEDGER, p_row_at("P001", "张三", "已到案", "E001、L001"))
        append_row(self.root, P_LEDGER, p_row_at("P002", "李四", "在逃"))
        append_row(self.root, P_LEDGER, p_row_at("P003", "王五", "已处理"))
        append_row(self.root, P_LEDGER, p_row_at("P004", "赵六", "待定"))
        append_row(self.root, D_LEDGER, d_row_at("D001", "文书/报捕/提请批准逮捕书.md", "2026-11-25"))
        append_row(self.root, D_LEDGER, d_row_at("D002", "文书/起诉/起诉意见书.md"))
        append_row(self.root, D_LEDGER, d_row_at("D003", "文书/内部审批/审批表.md"))
        self.make_workspace_dir("2026-11-29-会话甲")

    def test_ten_rows_with_fixture_counts(self):
        self.seed()
        collected = self.collect()
        rows = collected["index_rows"]
        self.assertEqual(
            ["材料", "证据", "研判", "线索", "印证", "任务", "人员", "摘录", "文书", "工作区"],
            list(rows),
        )
        self.assertEqual(
            {"材料": 2, "证据": 2, "研判": 1, "线索": 1, "印证": 1, "任务": 1,
             "人员": 4, "摘录": 0, "文书": 3},
            {name: rows[name]["总"] for name in rows if name != "工作区"},
        )
        self.assertEqual(1, rows["工作区"]["文件夹数"])
        self.assertEqual(
            {"2026-11-29-会话甲": "待归档"},
            rows["工作区"]["构成"],
        )
        self.assertEqual("00-工作区/", rows["工作区"]["入口"])
        self.assertEqual("材料/00-材料登记表.md", rows["材料"]["入口"])
        self.assertEqual("文书/00-文书登记表.md", rows["文书"]["入口"])

    def test_composition_sums_equal_totals_for_nine_rows(self):
        self.seed()
        rows = self.collect()["index_rows"]
        for name in ("材料", "证据", "研判", "线索", "印证", "任务", "人员", "摘录", "文书"):
            self.assertEqual(
                rows[name]["总"],
                sum(rows[name]["构成"].values()),
                msg="%s 行构成之和必须等于总数" % name,
            )

    def test_empty_status_is_bucketed_as_unfilled(self):
        """空状态不得静默丢弃：显式记入「未填写」，保证构成之和 == 总数。"""
        append_row(self.root, M_LEDGER, m_row_at("M001", "2026-11-25", "已归档"))
        append_row(self.root, M_LEDGER, m_row_at("M002", "2026-11-26", ""))
        rows = self.collect()["index_rows"]
        self.assertEqual(1, rows["材料"]["构成"]["未填写"])
        self.assertEqual(2, rows["材料"]["总"])
        self.assertEqual(2, sum(rows["材料"]["构成"].values()))

    def test_unparseable_document_path_is_bucketed_as_unclassified(self):
        """畸形 D 路径不得静默丢弃：显式记入「未分类」，保证构成之和 == 总数。"""
        append_row(self.root, D_LEDGER, d_row_at("D001", "文书/起诉/起诉意见书.md"))
        append_row(self.root, D_LEDGER, d_row_at("D002", "报捕/提请批准逮捕书.md"))
        append_row(self.root, D_LEDGER, d_row_at("D003", ""))
        rows = self.collect()["index_rows"]
        self.assertEqual(1, rows["文书"]["构成"]["起诉"])
        self.assertEqual(2, rows["文书"]["构成"]["未分类"])
        self.assertEqual(3, rows["文书"]["总"])
        self.assertEqual(3, sum(rows["文书"]["构成"].values()))

    def test_composition_value_details(self):
        self.seed()
        rows = self.collect()["index_rows"]
        self.assertEqual({"待归档": 1, "已归档": 1, "待归类": 0}, rows["材料"]["构成"])
        self.assertEqual({"草稿": 1, "已确认": 1, "已排除": 0}, rows["证据"]["构成"])
        self.assertEqual(
            {"新发现": 0, "分析中": 1, "已证实": 0, "已排除": 0, "待补证": 0},
            rows["研判"]["构成"],
        )
        self.assertEqual({"证实": 1, "证伪": 0, "部分证实": 0}, rows["印证"]["构成"])
        self.assertEqual(
            {"待办": 1, "进行中": 0, "已完成": 0, "已取消": 0},
            rows["任务"]["构成"],
        )

    def test_people_four_statuses_counted_separately(self):
        self.seed()
        rows = self.collect()["index_rows"]
        people = rows["人员"]["构成"]
        self.assertEqual({"在逃": 1, "已到案": 1, "已处理": 1, "待定": 1}, people)
        self.assertEqual(4, sum(people.values()))
        # 「已处理」不得并入「已到案」。
        self.assertEqual(1, people["已到案"])
        self.assertEqual(1, people["已处理"])

    def test_documents_split_by_path_second_level(self):
        self.seed()
        rows = self.collect()["index_rows"]
        self.assertEqual({"报捕": 1, "起诉": 1, "内部审批": 1}, rows["文书"]["构成"])
        self.assertEqual(3, sum(rows["文书"]["构成"].values()))

    def test_people_related_counts_are_deduplicated(self):
        append_row(
            self.root,
            P_LEDGER,
            p_row_at("P001", "张三", "已到案", "E001、L001、E001/L001"),
        )
        append_row(
            self.root,
            P_LEDGER,
            p_row_at("P002", "李四", "在逃", "E002"),
        )
        collected = self.collect()
        by_id = {row["编号"]: row for row in collected["people"]}
        self.assertEqual(1, by_id["P001"]["关联E"])
        self.assertEqual(1, by_id["P001"]["关联L"])
        self.assertEqual(1, by_id["P002"]["关联E"])
        self.assertEqual(0, by_id["P002"]["关联L"])
        self.assertEqual("P001 张三", by_id["P001"]["人"])

    def test_people_expose_identity_role_and_relevance(self):
        append_row(
            self.root,
            P_LEDGER,
            p_row_at(
                "P001",
                "张三",
                "已到案",
                "E001、L001",
                identity="涉案人员（待定）",
                role="平台财务",
            ),
        )
        person = self.collect()["people"][0]
        self.assertEqual("涉案人员（待定）", person["身份"])
        self.assertEqual("平台财务", person["角色"])
        self.assertEqual(2, person["关联度"])

    def test_people_sorted_identity_then_relevance_then_role_then_id(self):
        append_row(self.root, P_LEDGER, p_row_at("P006", "空身份", "待定", "E001、E002、L001", identity="", role=""))
        append_row(self.root, P_LEDGER, p_row_at("P005", "嫌疑高", "在逃", "E001、E002、L001"))
        append_row(self.root, P_LEDGER, p_row_at("P002", "嫌疑从犯", "在逃", "E001", role="从犯"))
        append_row(self.root, P_LEDGER, p_row_at("P007", "嫌疑主犯", "在逃", "L001", role="主犯"))
        append_row(self.root, P_LEDGER, p_row_at("P001", "涉案待定", "待定", "", identity="涉案人员（待定）", role="从犯"))
        append_row(self.root, P_LEDGER, p_row_at("P003", "关系人甲", "已到案", "E001", identity="关系人", role=""))
        append_row(self.root, P_LEDGER, p_row_at("P004", "证人乙", "已到案", "E001、E002、L001、L002", identity="证人", role=""))
        self.assertEqual(
            ["P005", "P007", "P002", "P001", "P003", "P004", "P006"],
            [row["编号"] for row in self.collect()["people"]],
        )

    def test_existing_keys_keep_meaning(self):
        append_row(self.root, L_LEDGER, l_row_at("L001", "2026-11-24", "待核查"))
        append_row(self.root, L_LEDGER, l_row_at("L002", "2026-11-24", "已排除"))
        collected = self.collect()
        for key in (
            "new_clues",
            "open_tasks",
            "overdue_lines",
            "backlog_items",
            "decisions",
            "risks",
            "send_off",
        ):
            self.assertIn(key, collected)
        self.assertEqual(["L001"], [entry.row["L编号"] for entry in collected["new_clues"]])
        for key in (
            "index_rows",
            "topics",
            "recent",
            "people",
            "workspace_dirs",
            "unclosed",
        ):
            self.assertIn(key, collected)


class DigestExcerptIndexTest(IndexCollectTestBase):
    """T012 / US4：索引统计接摘录台账 Z（data-model §2.5）。"""

    def seed_z(self, count=5):
        for index in range(1, count + 1):
            append_row(self.root, Z_LEDGER, z_row_at("Z%03d" % index))

    def test_index_row_after_people_with_total_and_composition(self):
        self.seed_z()
        rows = self.collect()["index_rows"]
        labels = list(rows)
        self.assertEqual("人员", labels[labels.index("摘录") - 1])
        self.assertEqual("文书", labels[labels.index("摘录") + 1])
        self.assertEqual(
            {
                "总": 5,
                "构成": {"草稿": 5, "已核对": 0},
                "入口": Z_LEDGER,
            },
            rows["摘录"],
        )

    def test_render_index_shows_excerpt_row_in_units_of_entries(self):
        self.seed_z()
        collected = self.collect()
        body = digest._render_index("2026-11-29 10:00", collected).splitlines()
        self.assertIn(
            "| 摘录 | 5 条 | 草稿 5 / 已核对 0 "
            "| [`摘录/00-材料摘录台账.md`](../摘录/00-材料摘录台账.md) |",
            body,
        )

    def test_json_index_section_derives_excerpt_total(self):
        self.seed_z()
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertEqual(
            {"总": 5, "构成": {"草稿": 5, "已核对": 0}},
            payload["index_sections"]["摘录"],
        )

    def test_missing_z_exits_2_and_leaves_both_artifacts_untouched(self):
        os.remove(project_path(self.root, Z_LEDGER))
        write_text(project_path(self.root, DASHBOARD), "OLD-DASHBOARD\n")
        write_text(project_path(self.root, INDEX), "OLD-INDEX\n")
        before = snapshot(self.root)
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        missing = [
            item
            for item in payload["errors"]
            if item["code"] == "FILE_MISSING" and item["file"] == Z_LEDGER
        ]
        self.assertEqual(1, len(missing))
        self.assertEqual(before, snapshot(self.root))


class DigestTopicsTest(IndexCollectTestBase):
    """T008：专题主线（目的标签、产物数、最近日期）。"""

    def seed(self):
        append_row(self.root, A_LEDGER, a_row_at("A001", "2026-11-20", "[证据] 张三资金去向"))
        append_row(self.root, A_LEDGER, a_row_at("A002", "2026-11-22", "[画像] 李四活动轨迹"))
        append_row(self.root, A_LEDGER, a_row_at("A003", "2026-11-23", "[关系] 王五与张三往来"))
        append_row(self.root, A_LEDGER, a_row_at("A004", "2026-11-24", "张三资金去向"))
        append_row(self.root, A_LEDGER, a_row_at("A005", "2026-11-25", "[推断] 未知专题"))
        append_row(self.root, A_LEDGER, a_row_at("A006", "2026-11-26", "[证据] 综合专题"))

    def test_purpose_tags_are_parsed_from_prefix_only(self):
        self.seed()
        topics = self.collect()["topics"]
        purposes = {row["编号"]: row["目的"] for row in topics}
        self.assertEqual("证据", purposes["A001"])
        self.assertEqual("画像", purposes["A002"])
        self.assertEqual("关系", purposes["A003"])
        self.assertEqual("未标注", purposes["A004"])
        self.assertEqual("未标注", purposes["A005"])

    def test_topic_label_is_stripped_from_display_title(self):
        self.seed()
        topics = self.collect()["topics"]
        titles = {row["编号"]: row["专题"] for row in topics}
        self.assertEqual("A001 张三资金去向", titles["A001"])
        self.assertEqual("A005 未知专题", titles["A005"])
        self.assertEqual(["A001", "A002", "A003", "A004", "A005", "A006"],
                         [row["编号"] for row in topics])

    def test_product_count_recurses_into_chart_folder(self):
        self.seed()
        write_text(
            project_path(self.root, "研判/01-专题研判/A001-张三资金去向/2026-11-19-分析.md"),
            "分析\n",
        )
        write_text(
            project_path(self.root, "研判/01-专题研判/A001-张三资金去向/图表/资金流向.png"),
            "png\n",
        )
        write_text(
            project_path(self.root, "研判/02-综合研判/A006-综合专题/2026-11-18-综合.md"),
            "综合\n",
        )
        set_file_mtime(
            project_path(self.root, "研判/01-专题研判/A001-张三资金去向/2026-11-19-分析.md"),
            datetime.date(2026, 11, 19),
        )
        set_file_mtime(
            project_path(self.root, "研判/01-专题研判/A001-张三资金去向/图表/资金流向.png"),
            datetime.date(2026, 11, 21),
        )
        set_file_mtime(
            project_path(self.root, "研判/02-综合研判/A006-综合专题/2026-11-18-综合.md"),
            datetime.date(2026, 11, 18),
        )
        topics = {row["编号"]: row for row in self.collect()["topics"]}
        self.assertEqual(2, topics["A001"]["产物"])
        self.assertEqual("2026-11-21", topics["A001"]["最近"])
        self.assertEqual(1, topics["A006"]["产物"])
        self.assertEqual("2026-11-18", topics["A006"]["最近"])

    def test_missing_folder_falls_back_to_a_row_date(self):
        self.seed()
        topics = {row["编号"]: row for row in self.collect()["topics"]}
        self.assertEqual(0, topics["A002"]["产物"])
        self.assertEqual("2026-11-22", topics["A002"]["最近"])
        self.assertEqual("分析中", topics["A002"]["状态"])


class DigestRecentTest(IndexCollectTestBase):
    """T008：最近变动（六源、E 回退、倒序、≤10、T/P 不参与）。"""

    def test_collects_six_sources_in_date_descending_order(self):
        append_row(self.root, M_LEDGER, m_row_at("M001", "2026-11-10"))
        append_row(self.root, E_LEDGER, e_row_at("E001", "2026-11-12", "2026-11-13"))
        append_row(self.root, A_LEDGER, a_row_at("A001", "2026-11-14", "[证据] 主题"))
        append_row(self.root, L_LEDGER, l_row_at("L001", "2026-11-15"))
        append_row(self.root, V_LEDGER, v_row_at("V001", "2026-11-16"))
        append_row(self.root, D_LEDGER, d_row_at("D001", "文书/起诉/起诉意见书.md", "2026-11-17"))
        append_row(
            self.root,
            T_LEDGER,
            t_row("T001", status="待办", deadline="2026-11-30"),
        )
        append_row(self.root, P_LEDGER, p_row_at("P001", "张三", "在逃"))
        recent = self.collect()["recent"]
        self.assertEqual(
            ["D001", "V001", "L001", "A001", "E001", "M001"],
            [item["编号"] for item in recent],
        )
        self.assertNotIn("T001", [item["编号"] for item in recent])
        self.assertNotIn("P001", [item["编号"] for item in recent])
        by_id = {item["编号"]: item for item in recent}
        self.assertEqual("2026-11-17", by_id["D001"]["日期"])
        self.assertEqual("文书", by_id["D001"]["名称"])
        self.assertEqual("已签发", by_id["D001"]["状态"])
        self.assertEqual("已确认", by_id["E001"]["状态"])
        self.assertEqual("主题", by_id["A001"]["名称"])
        self.assertEqual("证实", by_id["V001"]["状态"])

    def test_same_day_sorted_by_id_descending(self):
        append_row(self.root, M_LEDGER, m_row_at("M001", "2026-11-10"))
        append_row(self.root, M_LEDGER, m_row_at("M002", "2026-11-10"))
        append_row(self.root, M_LEDGER, m_row_at("M010", "2026-11-10"))
        recent = self.collect()["recent"]
        self.assertEqual(["M010", "M002", "M001"], [item["编号"] for item in recent])

    def test_confirmation_time_empty_falls_back_to_extraction_time(self):
        append_row(self.root, E_LEDGER, e_row_at("E001", "2026-11-15", ""))
        append_row(self.root, E_LEDGER, e_row_at("E002", "2026-11-10", "2026-11-16"))
        by_id = {item["编号"]: item for item in self.collect()["recent"]}
        self.assertEqual("2026-11-15", by_id["E001"]["日期"])
        self.assertEqual("2026-11-16", by_id["E002"]["日期"])

    def test_rows_without_dates_are_excluded(self):
        append_row(self.root, D_LEDGER, d_row_at("D001", "文书/起诉/起诉意见书.md", ""))
        append_row(self.root, M_LEDGER, m_row_at("M001", ""))
        self.assertEqual([], self.collect()["recent"])

    def test_at_most_ten_items(self):
        for day in range(1, 13):
            append_row(
                self.root,
                M_LEDGER,
                m_row_at("M%03d" % day, "2026-11-%02d" % day),
            )
        recent = self.collect()["recent"]
        self.assertEqual(10, len(recent))
        self.assertEqual(
            ["M012", "M011", "M010", "M009", "M008", "M007", "M006", "M005", "M004", "M003"],
            [item["编号"] for item in recent],
        )


class DigestWorkspaceTest(IndexCollectTestBase):
    """T008：工作区顶层计数与未收口差集。"""

    def seed_sessions(self):
        for name in ("会话甲", "会话乙", "会话丙"):
            self.make_workspace_dir(name)
        write_text(project_path(self.root, "00-工作区/随手记.md"), "顶层文件不计\n")
        write_text(
            project_path(self.root, "00-工作区/会话甲/深层/再深层/笔记.md"),
            "只数顶层目录\n",
        )

    def write_daily(self, name, text):
        write_text(
            project_path(self.root, "专案协同/01-每日动态/" + name),
            text,
        )

    def test_workspace_counts_top_level_directories_only(self):
        self.seed_sessions()
        collected = self.collect()
        self.assertEqual(sorted(["会话甲", "会话乙", "会话丙"]), collected["workspace_dirs"])
        self.assertEqual(3, collected["index_rows"]["工作区"]["文件夹数"])

    def test_unclosed_is_workspace_minus_closeout_sessions(self):
        self.seed_sessions()
        self.write_daily(
            "2026-11-29-每日动态.md",
            "# 2026-11-29-每日动态\n\n"
            "## 收口 · 2026-11-29 会话乙\n\n"
            "- 会话文件夹：会话乙\n"
            "- 留草稿：1 条（a.md）\n\n"
            "### 做了什么\n\n做了。\n\n"
            "## 今日工作\n\n"
            "- 会话文件夹：会话甲\n",
        )
        collected = self.collect()
        self.assertEqual(sorted(["会话甲", "会话丙"]), collected["unclosed"])
        self.assertTrue(collected["has_closeout_records"])

    def test_no_closeout_records_means_all_unclosed(self):
        self.seed_sessions()
        collected = self.collect()
        self.assertEqual(sorted(["会话甲", "会话乙", "会话丙"]), collected["unclosed"])
        self.assertFalse(collected["has_closeout_records"])

    def test_closeout_suffix_heading_is_not_a_closeout_block(self):
        # M5：「## 收口后补充」不是收口块，不得产生「已收口」。
        self.seed_sessions()
        self.write_daily(
            "2026-11-29-每日动态.md",
            "## 收口后补充\n\n- 会话文件夹：会话乙\n",
        )
        collected = self.collect()
        self.assertEqual(
            sorted(["会话甲", "会话乙", "会话丙"]), collected["unclosed"]
        )
        self.assertFalse(collected["has_closeout_records"])

    def test_closeout_line_outside_daily_files_is_ignored(self):
        self.seed_sessions()
        self.write_daily(
            "说明.md",
            "## 收口 · 2026-11-29 会话甲\n\n- 会话文件夹：会话甲\n",
        )
        collected = self.collect()
        self.assertEqual(3, len(collected["unclosed"]))
        self.assertFalse(collected["has_closeout_records"])


class DigestSectionsTest(DigestTestBase):
    def test_six_sections_present_in_fixed_order(self):
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(DASHBOARD, payload["path"])
        self.assertEqual(BASE_TEXT, payload["date"])
        self.assertEqual(SECTION_TITLES, dashboard_headings(self.read_dashboard()))

    def test_empty_sections_use_placeholder(self):
        self.payload()
        text = self.read_dashboard()
        placeholders = [line for line in text.splitlines() if line.strip() == "无"]
        # 新增线索 / 待办与逾期任务 / 待决策 / 风险 / 积压 五段为空；
        # 收网准备度有阶段状态「未开始」。
        self.assertEqual(5, len(placeholders))
        self.assertIn("收网抓捕阶段状态：未开始", text)

    def test_success_json_shape_is_exact(self):
        _code, payload, _stderr = self.payload()
        self.assertEqual(
            {"ok", "path", "index", "board", "date", "sections", "index_sections"},
            set(payload),
        )
        self.assertEqual(INDEX, payload["index"])
        self.assertEqual(
            {"新增线索", "逾期任务", "待决策", "风险", "收网准备度", "积压"},
            set(payload["sections"]),
        )

    def test_injected_date_is_echoed(self):
        code, payload, _stderr = self.payload(date="2026-11-20")
        self.assertEqual(0, code)
        self.assertEqual("2026-11-20", payload["date"])
        self.assertIn("基准日：2026-11-20", self.read_dashboard())


class DigestItemsTest(DigestTestBase):
    def seed(self):
        write_text(project_path(self.root, "材料/00-待归档/未归档.txt"), "待归档\n")
        write_text(
            project_path(self.root, "专案协同/00-原始记录/2026-11-26-手记.md"),
            "手记原文\n",
        )
        append_row(self.root, M_LEDGER, m_row(mid="M001", status="待归类"))
        append_row(self.root, L_LEDGER, l_row(lid="L001", status="待核查"))
        append_row(self.root, L_LEDGER, l_row(lid="L002", status="已排除"))
        append_row(self.root, T_LEDGER, t_row(tid="T001", status="待办", deadline="2026-11-20"))
        append_row(self.root, T_LEDGER, t_row(tid="T002", status="进行中", deadline="持续"))
        append_row(self.root, T_LEDGER, t_row(tid="T003", status="已完成", deadline="2026-11-01"))
        set_stage(
            self.root,
            "落地侦查",
            status="受阻",
            owner="民警甲",
            next_step="补材料",
            risk="等待法制审核",
        )
        set_stage(
            self.root,
            "收网抓捕",
            status="进行中",
            owner="民警乙",
            next_step="推进方案",
            risk="等审批",
        )

    def test_counts_come_from_ledgers(self):
        self.seed()
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertEqual(
            {
                "新增线索": 1,
                "逾期任务": 1,
                "待决策": 2,
                "风险": 1,
                "收网准备度": "进行中",
                "积压": 3,
            },
            payload["sections"],
        )

    def test_items_are_rendered(self):
        self.seed()
        self.payload()
        text = self.read_dashboard()
        for expected in (
            "L001",
            "T001",
            "T002",
            "收件箱还有 1 份未归档",
            "M001 状态为待归类",
            "原始记录缺「已整理」标记",
            "等待法制审核",
            "等审批",
        ):
            self.assertIn(expected, text)
        self.assertNotIn("L002", text)
        self.assertNotIn("T003", text)

    def test_overdue_flag_matches_validate_case(self):
        self.seed()
        _code, payload, _stderr = self.payload()
        self.assertEqual(1, payload["sections"]["逾期任务"])
        text = self.read_dashboard()
        task_lines = [line for line in text.splitlines() if line.startswith("| T00")]
        self.assertEqual(2, len(task_lines))
        overdue = [line for line in task_lines if line.rstrip().endswith("| 是 |")]
        self.assertEqual(1, len(overdue))
        self.assertIn("T001", overdue[0])


class DigestLoadSourcesTest(DigestTestBase):
    """``_load_sources`` 取数范围：9 张台账（T007/T012 / US3 / US4）。"""

    def seed_nine_ledgers(self):
        append_row(self.root, M_LEDGER, m_row(mid="M001"))
        append_row(self.root, M_LEDGER, m_row(mid="M002"))
        append_row(self.root, E_LEDGER, e_row(eid="E001"))
        append_row(self.root, A_LEDGER, a_row(aid="A001"))
        append_row(self.root, L_LEDGER, l_row(lid="L001"))
        append_row(self.root, L_LEDGER, l_row(lid="L002"))
        append_row(self.root, V_LEDGER, v_row(vid="V001"))
        append_row(self.root, T_LEDGER, t_row(tid="T001"))
        append_row(self.root, P_LEDGER, p_row(pid="P001"))
        append_row(self.root, D_LEDGER, d_row(did="D001"))
        append_row(self.root, Z_LEDGER, z_row_at("Z001"))

    def load(self):
        vctx = validate_case.Context(self.root, BASE)
        return digest._load_sources(vctx), vctx

    def test_loads_all_nine_ledgers_with_row_counts(self):
        self.seed_nine_ledgers()
        (ledgers, stages), _vctx = self.load()
        self.assertEqual({"M", "E", "A", "L", "V", "T", "P", "D", "Z"}, set(ledgers))
        self.assertEqual(
            {"M": 2, "E": 1, "A": 1, "L": 2, "V": 1, "T": 1, "P": 1, "D": 1, "Z": 1},
            {prefix: len(ledger.entries) for prefix, ledger in ledgers.items()},
        )
        self.assertEqual(STAGE_HEADER, stages.header)
        self.assertEqual(7, len(stages.entries))

    def test_missing_ledger_key_absent_without_raising(self):
        self.seed_nine_ledgers()
        os.remove(project_path(self.root, A_LEDGER))
        (ledgers, stages), vctx = self.load()
        self.assertNotIn("A", ledgers)
        self.assertEqual({"M", "E", "L", "V", "T", "P", "D", "Z"}, set(ledgers))
        self.assertEqual(STAGE_HEADER, stages.header)
        self.assertEqual(7, len(stages.entries))
        self.assertTrue(
            any(
                item["code"] == "FILE_MISSING" and item["file"] == A_LEDGER
                for item in vctx.errors
            ),
            msg=vctx.errors,
        )


class DigestStageMissingTest(DigestTestBase):
    """评审 Minor⑧：阶段看板缺「收网抓捕」行必须记 STAGE_MISSING。"""

    def test_missing_send_off_stage_is_reported(self):
        path = project_path(self.root, CASE_INFO)
        text = read_text(path)
        row = "| 收网抓捕 |"
        self.assertIn(row, text)
        lines = [line for line in text.splitlines() if not line.startswith(row)]
        write_text(path, "\n".join(lines) + "\n")
        vctx = validate_case.Context(self.root, BASE)
        ledgers, stages = digest._load_sources(vctx)
        self.assertIsNotNone(stages)
        digest._collect(ledgers, stages, vctx)
        self.assertEqual(["STAGE_MISSING"], [item["code"] for item in vctx.errors])


class DigestReadOnlyTest(DigestTestBase):
    def test_main_data_hashes_unchanged(self):
        write_text(project_path(self.root, "材料/00-待归档/未归档.txt"), "待归档\n")
        append_row(self.root, T_LEDGER, t_row(tid="T001", status="待办", deadline="2026-11-20"))
        before = snapshot(self.root, skip=(DASHBOARD, INDEX, BOARD))
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        after = snapshot(self.root, skip=(DASHBOARD, INDEX, BOARD))
        self.assertEqual(before, after, msg="主数据文件哈希必须精确不变")
        self.assertTrue(os.path.isfile(project_path(self.root, DASHBOARD)))
        self.assertTrue(os.path.isfile(project_path(self.root, INDEX)))

    def test_second_run_is_byte_identical(self):
        self.payload()
        first = self.dashboard_bytes()
        _code, payload, _stderr = self.payload()
        self.assertEqual(True, payload["ok"])
        self.assertEqual(first, self.dashboard_bytes())


class DigestFailureTest(DigestTestBase):
    def test_missing_source_exits_2_without_writing(self):
        os.remove(project_path(self.root, L_LEDGER))
        before = snapshot(self.root)
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertEqual(before, snapshot(self.root))
        self.assertFalse(os.path.isfile(project_path(self.root, DASHBOARD)))

    def test_bad_table_exits_2_and_keeps_existing_dashboard(self):
        _code, _payload, _stderr = self.payload()
        previous = self.dashboard_bytes()
        append_row(self.root, L_LEDGER, "| 坏行 |")
        before = snapshot(self.root)
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertEqual(before, snapshot(self.root), msg="解析失败不得写半份")
        self.assertEqual(previous, self.dashboard_bytes())

    def test_invalid_date_exits_2(self):
        code, payload, _stderr = self.payload(date="2026-02-30")
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertFalse(os.path.isfile(project_path(self.root, DASHBOARD)))


class DigestOpenTest(DigestTestBase):
    def test_open_invokes_system_opener_with_absolute_path(self):
        with mock.patch.object(digest, "_open_path") as opener:
            code, payload, _stderr = self.payload(extra=["--open"])
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        opener.assert_called_once_with(project_path(self.root, DASHBOARD))

    def test_open_failure_only_warns(self):
        with mock.patch.object(digest, "_open_path", side_effect=OSError("no opener")):
            code, payload, stderr = self.payload(extra=["--open"])
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        self.assertIn("警告", stderr)
        self.assertTrue(os.path.isfile(project_path(self.root, DASHBOARD)))


class DigestDualWriteTest(DigestTestBase):
    """T010：一次运行整份重生看板 + 展示区索引（契约 index-render.md §1/§2/§7）。"""

    def read_index(self):
        with io.open(
            project_path(self.root, INDEX), "r", encoding="utf-8", newline=""
        ) as handle:
            return handle.read()

    def index_bytes(self):
        with open(project_path(self.root, INDEX), "rb") as handle:
            return handle.read()

    def test_success_writes_both_files_from_their_renderers(self):
        with mock.patch.object(
            digest, "_render", return_value="DASH-SENTINEL\n"
        ) as dash, mock.patch.object(
            digest, "_render_index", return_value="INDEX-SENTINEL\n"
        ) as index:
            code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertTrue(payload["ok"])
        self.assertEqual("DASH-SENTINEL\n", self.read_dashboard())
        self.assertEqual("INDEX-SENTINEL\n", self.read_index())
        self.assertEqual(1, dash.call_count)
        self.assertEqual(1, index.call_count)
        self.assertIn("case_name", index.call_args.args[1])

    def test_both_files_hold_real_render_output(self):
        code, _payload, _stderr = self.payload()
        self.assertEqual(0, code)
        dashboard = self.read_dashboard()
        self.assertEqual("# 协同台账", dashboard.splitlines()[0])
        self.assertIn("基准日：%s" % BASE_TEXT, dashboard)
        index = self.read_index()
        self.assertEqual("# 案件索引 · 测试案件", index.splitlines()[0])
        self.assertIn("## 一、家里有什么", index)
        self.assertIn("## 五、人员速览", index)
        self.assertNotIn("占位版", index, msg="模板占位内容必须被整份替换")
        self.assertTrue(index.endswith("\n"))

    def test_payload_keeps_sections_and_adds_index_sections(self):
        append_row(self.root, M_LEDGER, m_row(mid="M001", status="已归档"))
        code, payload, _stderr = self.payload()
        self.assertEqual(0, code)
        self.assertEqual(
            {"新增线索", "逾期任务", "待决策", "风险", "收网准备度", "积压"},
            set(payload["sections"]),
        )
        self.assertEqual(INDEX, payload["index"])
        index_sections = payload["index_sections"]
        self.assertEqual(
            [
                "材料",
                "证据",
                "研判",
                "线索",
                "印证",
                "任务",
                "人员",
                "摘录",
                "文书",
                "工作区",
                "待收口",
            ],
            list(index_sections),
        )
        self.assertEqual(
            {"总": 1, "构成": {"待归档": 0, "已归档": 1, "待归类": 0}},
            index_sections["材料"],
        )
        self.assertEqual({"文件夹数": 0}, index_sections["工作区"])
        self.assertEqual(0, index_sections["待收口"])
        for label in ("证据", "研判", "线索", "印证", "任务", "人员", "摘录", "文书"):
            self.assertEqual({"总", "构成"}, set(index_sections[label]), msg=label)

    def test_render_failure_writes_neither_and_keeps_old_files(self):
        self.assertEqual(0, self.payload()[0])
        # 预置可辨识的旧文件：任何一次重写都会让断言变红（同内容重写也能抓到）。
        write_text(project_path(self.root, DASHBOARD), "OLD-DASHBOARD\n")
        write_text(project_path(self.root, INDEX), "OLD-INDEX\n")
        old_dashboard = self.dashboard_bytes()
        old_index = self.index_bytes()
        for target in ("_render", "_render_index"):
            with self.subTest(target=target):
                with mock.patch.object(digest, target, side_effect=RuntimeError("boom")):
                    code, payload, _stderr = self.payload()
                self.assertEqual(2, code)
                self.assertEqual(False, payload["ok"])
                self.assertEqual(old_dashboard, self.dashboard_bytes())
                self.assertEqual(old_index, self.index_bytes())

    def test_second_write_failure_keeps_new_dashboard_and_old_index(self):
        write_text(project_path(self.root, INDEX), "OLD-INDEX\n")
        real_write = digest._atomic_write
        calls = {"count": 0}

        def flaky(path, text):
            calls["count"] += 1
            if calls["count"] == 2:
                raise OSError("disk full")
            real_write(path, text)

        with mock.patch.object(digest, "_atomic_write", side_effect=flaky):
            code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertEqual("# 协同台账", self.read_dashboard().splitlines()[0])
        self.assertEqual("OLD-INDEX\n", self.read_index())

    def test_missing_index_directory_exits_2_without_writing_dashboard(self):
        shutil.rmtree(project_path(self.root, "01-展示区"))
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])
        self.assertIn("FILE_MISSING", [item["code"] for item in payload["errors"]])
        self.assertFalse(os.path.isfile(project_path(self.root, DASHBOARD)))
        self.assertFalse(os.path.isfile(project_path(self.root, INDEX)))

    def test_plain_output_keeps_two_lines_and_adds_index_path(self):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = digest.main(["--root", self.root, "--date", BASE_TEXT])
        self.assertEqual(0, code)
        self.assertEqual("", err.getvalue())
        lines = out.getvalue().splitlines()
        self.assertEqual(3, len(lines))
        self.assertTrue(lines[0].startswith("协同台账已生成："))
        self.assertIn("新增线索", lines[1])
        self.assertIn(INDEX, lines[2])

    def run_injected(self, today):
        args = digest.build_parser().parse_args(["--root", self.root])
        return digest.run(args, today=today)

    def test_injected_date_uses_midnight_stamp(self):
        code, payload = self.run_injected(datetime.date(2026, 11, 29))
        self.assertEqual(0, code)
        self.assertEqual("2026-11-29", payload["date"])
        self.assertEqual(
            "> 生成于 2026-11-29 00:00 ｜ 数据基准 2026-11-29 00:00 "
            "｜ 由 scripts/digest.py 生成，请勿手改",
            self.read_index().splitlines()[1],
        )
        self.assertIn("基准日：2026-11-29", self.read_dashboard())

    def test_injected_datetime_uses_minute_stamp(self):
        code, _payload = self.run_injected(datetime.datetime(2026, 11, 29, 10, 5))
        self.assertEqual(0, code)
        self.assertEqual(
            "> 生成于 2026-11-29 10:05 ｜ 数据基准 2026-11-29 10:05 "
            "｜ 由 scripts/digest.py 生成，请勿手改",
            self.read_index().splitlines()[1],
        )

    def test_date_option_does_not_change_head_stamp(self):
        code, payload, _stderr = self.payload(date="2026-11-20")
        self.assertEqual(0, code)
        self.assertEqual("2026-11-20", payload["date"])
        header = self.read_index().splitlines()[1]
        self.assertRegex(
            header, r"^> 生成于 \d{4}-\d{2}-\d{2} \d{2}:\d{2} ｜ 数据基准 "
        )
        self.assertNotIn("2026-11-20 00:00", header)
        self.assertIn("基准日：2026-11-20", self.read_dashboard())


class DigestIndexRenderTest(IndexCollectTestBase):
    """T009：``_render_index`` 固定版式（契约 index-render.md §3–§6）。"""

    DATE_TEXT = "2026-11-29 10:00"
    INDEX_TITLES = [
        "一、家里有什么",
        "二、要你处理",
        "三、专题主线",
        "四、最近变动（按日期倒序，最多 10 条）",
        "五、人员速览",
    ]

    def seed_case_name(self):
        # init_case 已写入「| 案件名称 | 测试案件 |」。
        path = project_path(self.root, CASE_INFO)
        text = read_text(path)
        self.assertIn("| 案件名称 | 测试案件 |", text)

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
        return digest._render_index(self.DATE_TEXT, collected)

    @staticmethod
    def block(text, title):
        """取 ``## <title>`` 到下一个 ``## `` 之间的行（不含两端）。"""
        lines = text.splitlines()
        start = lines.index("## " + title)
        end = len(lines)
        for index in range(start + 1, len(lines)):
            if lines[index].startswith("## "):
                end = index
                break
        body = lines[start + 1:end]
        while body and body[0] == "":
            body = body[1:]
        while body and body[-1] == "":
            body = body[:-1]
        return body

    def test_header_is_fixed_and_echoes_date_text(self):
        text = self.render()
        lines = text.splitlines()
        self.assertEqual("# 案件索引 · 测试案件", lines[0])
        self.assertEqual(
            "> 生成于 %s ｜ 数据基准 %s ｜ 由 scripts/digest.py 生成，请勿手改"
            % (self.DATE_TEXT, self.DATE_TEXT),
            lines[1],
        )
        self.assertEqual(
            "> 任一台账比本页新 → 说「刷新索引」，先刷新再看", lines[2]
        )
        self.assertTrue(text.endswith("\n"))
        self.assertFalse(text.endswith("\n\n"))

    def test_five_block_titles_verbatim_in_order(self):
        text = self.render()
        headings = [line[3:].strip() for line in text.splitlines() if line.startswith("## ")]
        self.assertEqual(self.INDEX_TITLES, headings)

    def test_ten_rows_in_fixed_order_with_fixture_counts(self):
        self.seed_full()
        body = self.block(self.render(), "一、家里有什么")
        self.assertEqual(
            [
                "| 区 | 数量 | 构成 | 入口 |",
                "|---|---|---|---|",
                "| 材料 | 2 份 | 待归档 1 / 已归档 1 / 待归类 0 | [`材料/00-材料登记表.md`](../材料/00-材料登记表.md) |",
                "| 证据 | 2 份 | 草稿 1 / 已确认 1 / 已排除 0 | [`证据/证据索引.md`](../证据/证据索引.md) |",
                "| 研判 | 1 条 | 新发现 0 / 分析中 1 / 已证实 0 / 已排除 0 / 待补证 0 | [`研判/00-研判索引.md`](../研判/00-研判索引.md) |",
                "| 线索 | 2 条 | 待核查 1 / 核查中 0 / 已证实 0 / 已排除 1 / 转研判 0 | [`专案协同/04-线索流转/00-线索台账.md`](../专案协同/04-线索流转/00-线索台账.md) |",
                "| 印证 | 1 条 | 证实 1 / 证伪 0 / 部分证实 0 | [`专案协同/05-印证核实/00-印证台账.md`](../专案协同/05-印证核实/00-印证台账.md) |",
                "| 任务 | 1 条 | 待办 1 / 进行中 0 / 已完成 0 / 已取消 0 | [`专案协同/03-任务盯办/00-任务台账.md`](../专案协同/03-任务盯办/00-任务台账.md) |",
                "| 人员 | 2 人 | 在逃 1 / 已到案 1 / 已处理 0 / 待定 0 | [`专案协同/06-人员与组织/00-人员台账.md`](../专案协同/06-人员与组织/00-人员台账.md) |",
                "| 摘录 | 0 条 | 草稿 0 / 已核对 0 | [`摘录/00-材料摘录台账.md`](../摘录/00-材料摘录台账.md) |",
                "| 文书 | 2 份 | 报捕 1 / 起诉 1 / 内部审批 0 | [`文书/00-文书登记表.md`](../文书/00-文书登记表.md) |",
                "| 工作区 | 1 个文件夹 | 2026-11-29-会话甲（待归档） | `00-工作区/` |",
            ],
            body,
        )

    def test_empty_project_keeps_ten_zero_rows(self):
        body = self.block(self.render(), "一、家里有什么")
        data_rows = body[2:]
        self.assertEqual(10, len(data_rows))
        for row in data_rows:
            self.assertRegex(row, r"\| 0 (份|条|人|个文件夹) \|")
        self.assertIn("| 工作区 | 0 个文件夹 | 无 | `00-工作区/` |", body)

    def test_composition_numbers_sum_to_displayed_total(self):
        self.seed_full()
        body = self.block(self.render(), "一、家里有什么")
        for row in body[2:]:
            cells = [cell.strip() for cell in row.strip("|").split("|")]
            if cells[0] == "工作区":
                continue
            total = int(cells[1].split()[0])
            counts = [int(number) for number in re.findall(r"\d+", cells[2])]
            self.assertEqual(total, sum(counts), msg=row)

    def test_material_entry_cell_is_exact_relative_link(self):
        """T007：材料行入口精确等于相对链接形态（契约 §5.3）。"""
        self.seed_full()
        body = self.block(self.render(), "一、家里有什么")
        material = [
            row for row in body[2:] if row.startswith("| 材料 |")
        ]
        self.assertEqual(1, len(material))
        entry = [cell.strip() for cell in material[0].strip("|").split("|")][-1]
        self.assertEqual(
            "[`材料/00-材料登记表.md`](../材料/00-材料登记表.md)", entry
        )

    def test_seven_ledger_entries_are_relative_links(self):
        """T007：七个台账行入口全是 ``../`` 形态（逐行断言）。"""
        self.seed_full()
        body = self.block(self.render(), "一、家里有什么")
        entries = {
            row.strip("|").split("|")[0].strip(): [
                cell.strip() for cell in row.strip("|").split("|")
            ][-1]
            for row in body[2:]
        }
        for label, path in (
            ("材料", "材料/00-材料登记表.md"),
            ("证据", "证据/证据索引.md"),
            ("研判", "研判/00-研判索引.md"),
            ("线索", "专案协同/04-线索流转/00-线索台账.md"),
            ("印证", "专案协同/05-印证核实/00-印证台账.md"),
            ("任务", "专案协同/03-任务盯办/00-任务台账.md"),
            ("人员", "专案协同/06-人员与组织/00-人员台账.md"),
        ):
            self.assertEqual("[`%s`](../%s)" % (path, path), entries[label], msg=label)

    def test_workspace_entry_stays_plain_text(self):
        """T007：工作区目录入口点不进，保持纯文本反引号（无 ``](``）。"""
        self.seed_full()
        body = self.block(self.render(), "一、家里有什么")
        workspace = [
            row for row in body[2:] if row.startswith("| 工作区 |")
        ]
        self.assertEqual(1, len(workspace))
        entry = [cell.strip() for cell in workspace[0].strip("|").split("|")][-1]
        self.assertEqual("`00-工作区/`", entry)
        self.assertNotIn("](", entry)

    def test_every_entry_is_link_or_plain_directory_text(self):
        self.seed_full()
        text = self.render()
        for row in self.block(text, "一、家里有什么")[2:]:
            cells = [cell.strip() for cell in row.strip("|").split("|")]
            entry = cells[-1]
            if cells[0] == "工作区":
                self.assertEqual("`00-工作区/`", entry)
                self.assertNotIn("](", entry)
            else:
                self.assertRegex(entry, r"^\[`[^`]+`\]\(\.\./[^)]+\)$")

    def test_block_two_dashboard_entry_is_relative_link(self):
        """T007：第二段末行协同台账入口也走相对链接（前缀保留）。"""
        self.seed_full()
        body = self.block(self.render(), "二、要你处理")
        self.assertIn(
            "→ 详情见 [`专案协同/00-协同台账.md`](../专案协同/00-协同台账.md)",
            body,
        )

    def test_block_two_counts_and_closeout_annotation(self):
        self.seed_full()
        body = self.block(self.render(), "二、要你处理")
        self.assertEqual(
            [
                "待决策 0 ｜ 逾期任务 0 ｜ 待核查线索 1 ｜ 待归档材料 1 ｜ 待收口 1（无收口记录）",
                "→ 详情见 [`专案协同/00-协同台账.md`](../专案协同/00-协同台账.md)",
            ],
            body,
        )

    def test_closeout_annotation_absent_when_records_exist(self):
        self.seed_full()
        self.make_workspace_dir("会话乙")
        write_text(
            project_path(self.root, "专案协同/01-每日动态/2026-11-29-每日动态.md"),
            "## 收口 · 2026-11-29 会话乙\n\n- 会话文件夹：会话乙\n- 留草稿：0 条\n",
        )
        body = self.block(self.render(), "二、要你处理")
        self.assertEqual(
            "待决策 0 ｜ 逾期任务 0 ｜ 待核查线索 1 ｜ 待归档材料 1 ｜ 待收口 1",
            body[0],
        )

    def test_topics_table_rows(self):
        self.seed_full()
        body = self.block(self.render(), "三、专题主线")
        self.assertEqual(
            [
                "| 专题 | 目的 | 状态 | 产物 | 最近 |",
                "|---|---|---|---|---|",
                "| A001 张三资金去向 | 证据 | 分析中 | 0 | 2026-11-23 |",
            ],
            body,
        )

    def test_recent_rows_format_and_order(self):
        self.seed_full()
        body = self.block(self.render(), "四、最近变动（按日期倒序，最多 10 条）")
        self.assertEqual("- 2026-11-26 M002 说明.txt（待归档）", body[0])
        self.assertIn("- 2026-11-25 M001 说明.txt（已归档）", body)
        self.assertIn("- 2026-11-24 V001 核实内容（证实）", body)
        self.assertIn("- 2026-11-23 A001 张三资金去向（分析中）", body)

    def test_people_table_rows(self):
        self.seed_full()
        body = self.block(self.render(), "五、人员速览")
        self.assertEqual(
            [
                "| 人 | 身份 | 角色/层级 | 状态 | 关联 E | 关联 L |",
                "|---|---|---|---|---|---|",
                "| P001 张三 | 嫌疑人 | 主犯 | 已到案 | 1 | 1 |",
                "| P002 李四 | 嫌疑人 | 主犯 | 在逃 | 0 | 0 |",
            ],
            body,
        )

    def test_empty_blocks_keep_headers_and_placeholder(self):
        text = self.render()
        self.assertEqual(
            ["| 专题 | 目的 | 状态 | 产物 | 最近 |", "|---|---|---|---|---|"],
            self.block(text, "三、专题主线"),
        )
        self.assertEqual(
            ["暂无变动"], self.block(text, "四、最近变动（按日期倒序，最多 10 条）")
        )
        self.assertEqual(
            [
                "| 人 | 身份 | 角色/层级 | 状态 | 关联 E | 关联 L |",
                "|---|---|---|---|---|---|",
            ],
            self.block(text, "五、人员速览"),
        )

    def test_forbidden_words_and_platform_facts_absent(self):
        self.seed_full()
        text = self.render()
        for word in ("驾驶舱", "仪表盘", "中枢", "大脑", "未解析", "请复核"):
            self.assertNotIn(word, text)

    def test_collect_returns_case_name(self):
        self.seed_case_name()
        self.assertEqual("测试案件", self.collect()["case_name"])

    def test_missing_case_name_falls_back_and_warns(self):
        path = project_path(self.root, CASE_INFO)
        text = read_text(path).replace("| 案件名称 | 测试案件 |", "| 案件名称 |  |")
        write_text(path, text)
        vctx = validate_case.Context(self.root, BASE)
        ledgers, stages = digest._load_sources(vctx)
        collected = digest._collect(ledgers, stages, vctx)
        self.assertEqual("未命名案件", collected["case_name"])
        self.assertIn(
            "CASE_NAME_MISSING", [item["code"] for item in vctx.warnings]
        )
        self.assertEqual([], vctx.errors)
        self.assertEqual(
            "# 案件索引 · 未命名案件",
            self.render(collected).splitlines()[0],
        )


class DigestOutputSymlinkGuardTest(DigestTestBase):
    """I1：输出目录是指向根外的链接 ⇒ 退出 2、不写盘（两份都不写）。"""

    def _replace_with_symlink(self, link, target):
        try:
            os.symlink(target, link, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest("本机不能创建符号链接：%s" % exc)

    def test_index_directory_link_outside_root_is_rejected_without_write(self):
        outside = os.path.join(self._tmp.name, "outside_index")
        os.mkdir(outside)
        index_dir = project_path(self.root, "01-展示区")
        shutil.rmtree(index_dir, ignore_errors=True)
        self._replace_with_symlink(index_dir, outside)
        before = snapshot(self.root)
        code, payload, _stderr = self.payload()
        self.assertEqual(2, code, msg=payload)
        self.assertEqual(False, payload["ok"])
        self.assertIn("SYMLINK_OUTSIDE", {item["code"] for item in payload["errors"]})
        self.assertEqual([], os.listdir(outside))
        self.assertEqual(before, snapshot(self.root))


if __name__ == "__main__":
    unittest.main()
