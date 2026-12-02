"""``validate_case.py`` 规则类检查的行为测试（T006 / FR-080 ~ FR-083）。

覆盖 data-model §7 的剩余组：命名（§4.1 正则 / 禁用词 / 目录白名单 / 外部来件豁免）、
积压（待归档 / 待归类 / 原始记录已整理标记）、逾期 ``T_OVERDUE``、
跨文档矛盾 ``X_CONFLICT``，以及 ``--strict``（警告 → 退出码 1）。

「今天」一律经 ``call_run_at`` 注入固定日期，不依赖真实时钟；
「不存在」断言用精确集合（``#013-12`` / ``#006-22``）。
"""

import datetime
import os
import unittest
from unittest import mock

from scripts import validate_case
from scripts.lib import constants
from scripts.tests.validate_fixtures import (
    A_LEDGER,
    M_LEDGER,
    O_LEDGER,
    P_LEDGER,
    T_LEDGER,
    ValidateTestBase,
    a_row,
    append_row,
    arrest_row,
    call_json,
    call_main,
    call_run_at,
    codes_of,
    insert_before,
    m_row,
    o_row,
    p_row,
    project_path,
    read_text,
    t_row,
    write_text,
)

TODAY = datetime.date(2026, 11, 27)

ARREST_FILE = "专案协同/07-抓捕筹备/00-抓捕对象清单.md"
ARREST_END = "<!-- AUTO:END 抓捕对象 -->"
ARREST_RECORD = "侦查/02-收网抓捕/00-收网记录.md"
INBOX_DIR = "材料/00-待归档/"
ORIGINAL_RECORDS = "专案协同/00-原始记录/"
Z_LEDGER = "摘录/00-材料摘录台账.md"


def z_row(
    zid="Z001",
    m_ref="M001",
    ztype="言词",
    time="2026-11-27",
    subject="张三",
    fact="张三称当日收到转账",
    locator="询问笔录第3页第2段",
    evidence="待评估",
    status="草稿",
):
    """一整行 Markdown 台账原文（`#013-07`：夹具喂真行，不喂片段）。"""
    cells = [zid, m_ref, ztype, time, subject, fact, locator, evidence, status]
    return "| " + " | ".join(cells) + " |"


class NamingTest(ValidateTestBase):
    def test_illegal_characters_in_own_file_name(self):
        write_text(project_path(self.root, "汇报 (1).md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("汇报 (1).md", payload["errors"][0]["file"])
        self.assertIn("非法字符", payload["errors"][0]["message"])

    def test_forbidden_word_in_own_file_name(self):
        write_text(project_path(self.root, "最新汇报.md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("禁用词", payload["errors"][0]["message"])

    def test_one_finding_per_entry(self):
        write_text(project_path(self.root, "最新汇报 (1).md"), "")
        payload = self.run_with_errors()
        self.assertEqual(1, len(payload["errors"]))
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("非法字符", payload["errors"][0]["message"])
        self.assertIn("禁用词", payload["errors"][0]["message"])

    def test_second_level_directory_outside_whitelist(self):
        write_text(project_path(self.root, "研判/03-新分类/说明.md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("研判/03-新分类/", payload["errors"][0]["file"])

    def test_person_directory_and_contents_are_allowed(self):
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        write_text(
            project_path(self.root, "专案协同/06-人员与组织/P001-张三/备注.txt"),
            "对象资料\n",
        )
        self.run_ok()

    def test_legal_rule_named_file_is_clean(self):
        write_text(
            project_path(self.root, "专案协同/01-每日动态/2026-11-27-每日动态.md"),
            "---\nid: 2026-11-27-每日动态\n---\n\n# 每日动态\n",
        )
        self.run_ok()

    def test_type_claiming_file_with_wrong_extension_is_illegal(self):
        # 自证类型（含「每日动态」关键词）但扩展名不对 ⇒ 仍套该目录正则。
        write_text(
            project_path(self.root, "专案协同/01-每日动态/2026-11-27-每日动态.txt"),
            "",
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("命名规则", payload["errors"][0]["message"])

    def test_uncommon_file_name_in_rule_directory_is_allowed(self):
        # 未自证类型（无前缀/关键词）⇒ 只查硬规则，不套目录正则（评审 #7）。
        write_text(
            project_path(self.root, "侦查/03-询问讯问/讯问提纲-张三.md"),
            "提纲\n",
        )
        self.run_clean()

    def test_release_file_with_keyword_is_validated(self):
        # 带判别力的名：关键词「发放版」自证，但扩展名不对 ⇒ 必须报错。
        write_text(
            project_path(
                self.root, "专案协同/07-抓捕筹备/2026-11-27-第一次行动-发放版.txt"
            ),
            "快照\n",
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_task_prefix_without_number_is_illegal(self):
        # 类型字母开头（T 后接 `-`）即自证类型，缺 3 位编号 ⇒ 报错（修复轮 2）。
        write_text(project_path(self.root, "专案协同/03-任务盯办/T-任务.md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("命名规则", payload["errors"][0]["message"])

    def test_meeting_prefix_without_number_is_illegal(self):
        write_text(project_path(self.root, "专案协同/02-专案会议/C-会议.md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_person_prefix_without_number_is_illegal(self):
        write_text(project_path(self.root, "专案协同/06-人员与组织/P-张三.md"), "")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_person_archive_file_name_rule(self):
        # 020 data-model §2：档案目录用 P 编号命名，正例通过、缺 `-` 的反例报错。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        rel = constants.ARCHIVE_DIR + "/P001-张三.md"
        write_text(project_path(self.root, rel), "# P001 张三\n")
        self.run_ok()

        bad = constants.ARCHIVE_DIR + "/P001张三.md"
        write_text(project_path(self.root, bad), "# P001 张三\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn(bad, [item["file"] for item in payload["errors"]])

    def test_object_page_docx_is_allowed(self):
        # FR-026：对象页一并导出同名 `.docx`（同目录），命名规则必须两种扩展名都认。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        write_text(
            project_path(self.root, constants.OBJECT_DIR + "/P001-张三.md"),
            "# P001 张三 研判对象页\n",
        )
        write_text(
            project_path(self.root, constants.OBJECT_DIR + "/P001-张三.docx"), ""
        )
        self.run_ok()

    def test_archive_docx_is_still_illegal(self):
        # 只有对象页目录放行 `.docx`；档案目录仍只认 `.md`（FR-007）。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        write_text(
            project_path(self.root, constants.ARCHIVE_DIR + "/P001-张三.docx"), ""
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_person_org_dir_docx_is_still_illegal(self):
        # `06-人员与组织` 的规则不得被对象页的例外带偏。
        write_text(
            project_path(self.root, "专案协同/06-人员与组织/P001-张三.docx"), ""
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_duplicate_person_in_same_directory_is_dup_id(self):
        # C1 修复按父目录分作用域后，同一目录内同 P 两份仍是 DUP_ID。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        write_text(
            project_path(self.root, constants.ARCHIVE_DIR + "/P001-张三.md"),
            "# P001 张三\n",
        )
        write_text(
            project_path(self.root, constants.ARCHIVE_DIR + "/P001-李四.md"),
            "# P001 李四\n",
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"DUP_ID"})

    def test_archive_and_object_page_sharing_pid_are_not_duplicate(self):
        # FR-007 / FR-011：档案与对象页按规格同名同 P，跨目录不算重复。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        write_text(
            project_path(self.root, constants.ARCHIVE_DIR + "/P001-张三.md"),
            "# P001 张三\n",
        )
        write_text(
            project_path(self.root, constants.OBJECT_DIR + "/P001-张三.md"),
            "# P001 张三 研判对象页\n",
        )
        self.run_ok()

    def test_duplicate_person_under_nested_archive_subdir_is_dup_id(self):
        # M3：DUP_ID 的作用域是「档案根 / 对象页根」，不是「父目录」——同一根下
        # 嵌套子目录里的同 P 仍应报重复（嵌套子目录本身另报 NAME_ILLEGAL）。
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="张三"))
        for root_dir in (constants.ARCHIVE_DIR, constants.OBJECT_DIR):
            with self.subTest(root_dir=root_dir):
                flat = root_dir + "/P001-张三.md"
                write_text(project_path(self.root, flat), "# P001 张三\n")
                nested = root_dir + "/归档/P001-张三.md"
                write_text(project_path(self.root, nested), "# P001 张三\n")
                payload = self.run_with_errors()
                duplicates = [
                    item
                    for item in payload["errors"]
                    if item["code"] == "DUP_ID"
                ]
                self.assertEqual(1, len(duplicates), msg=payload["errors"])
                self.assertEqual(nested, duplicates[0]["file"])
                os.remove(project_path(self.root, flat))
                os.remove(project_path(self.root, nested))

    def test_unit_book_file_name_rule(self):
        # 020 data-model §3/§4：单位分册 `YYYY-MM-DD-XX单位-分册.md`。
        rel = constants.UNIT_BOOK_DIR + "/2026-12-01-第一抓捕组-分册.md"
        write_text(project_path(self.root, rel), "# 第一抓捕组\n")
        self.run_ok()

        bad = constants.UNIT_BOOK_DIR + "/分册-第一组.md"
        write_text(project_path(self.root, bad), "# 第一抓捕组\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn(bad, [item["file"] for item in payload["errors"]])

    def test_unit_book_rejects_wrong_date_format(self):
        bad = constants.UNIT_BOOK_DIR + "/2026-12-1-第一抓捕组-分册.md"
        write_text(project_path(self.root, bad), "# 第一抓捕组\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})

    def test_communication_record_with_forbidden_word_is_illegal(self):
        rel = ORIGINAL_RECORDS + "2026-11-27-沟通记录-最新碰头.md"
        write_text(project_path(self.root, rel), "正文\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("禁用词", payload["errors"][0]["message"])

    def test_bill_person_directory_is_allowed(self):
        # 2026-11-27 修订：`材料/06-话单与资金/{资金,话单}/<人名>/` 合法。
        path = "材料/06-话单与资金/资金/张三/张三建行流水.xlsx"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        self.run_clean()

    def test_call_record_person_directory_is_allowed(self):
        path = "材料/06-话单与资金/话单/李四/李四通话记录.csv"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        self.run_clean()

    def test_bill_multi_person_directory_is_allowed(self):
        path = "材料/06-话单与资金/资金/多人/汇总流水.xlsx"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(mid="M001", path=path, status="已归档"))
        self.run_clean()

    def test_bill_undetermined_person_directory_is_illegal(self):
        # FR-050：户名/机主无法确定 ⇒ 材料进 `材料/99-其他/`、台账「待归类」；
        # 不得在话单与资金下造 `待确认/` 人名目录（MUST NOT 猜）。
        path = "材料/06-话单与资金/资金/待确认/汇总流水.xlsx"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(mid="M001", path=path, status="已归档"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("材料/06-话单与资金/资金/待确认/", payload["errors"][0]["file"])

    def test_bill_unknown_class_directory_is_illegal(self):
        # 06 下只允许 `资金/`、`话单/` 两个分类目录，`流水/` 不在白名单。
        path = "材料/06-话单与资金/流水/说明.txt"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("材料/06-话单与资金/流水/", payload["errors"][0]["file"])

    def test_bill_flat_file_at_parent_is_illegal(self):
        # 归档必须落到 `{资金,话单}/<人名>/`；平铺在 06 根下由校验器兜底报错
        # （2026-11-27 真栈：旧技能把 75 份流水全平铺在 06 根下）。
        path = "材料/06-话单与资金/张三建行流水.xlsx"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"BILL_DIR_INVALID"})
        self.assertEqual(path, payload["errors"][0]["file"])

    def test_bill_person_directory_with_forbidden_word_is_illegal(self):
        path = "材料/06-话单与资金/资金/最新汇总/说明.txt"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("材料/06-话单与资金/资金/最新汇总/", payload["errors"][0]["file"])

    def test_bill_person_directory_at_fifth_level_is_illegal(self):
        path = "材料/06-话单与资金/资金/张三/2026/说明.txt"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path, status="已归档"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("材料/06-话单与资金/资金/张三/2026/", payload["errors"][0]["file"])

    def test_new_material_category_directory_is_illegal(self):
        # 外部来件豁免只作用于文件名；目录白名单照查（评审 #3）。
        path = "材料/09-新类别/说明.txt"
        write_text(project_path(self.root, path), "x")
        append_row(self.root, M_LEDGER, m_row(path=path))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertIn("材料/09-新类别/", [item["file"] for item in payload["errors"]])

    def test_communication_record_naming_is_legal(self):
        rel = ORIGINAL_RECORDS + "2026-11-27-沟通记录-收网碰头.md"
        write_text(project_path(self.root, rel), "碰头正文\n")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"M_PENDING"}, codes_of(payload["warnings"]))

    def test_original_record_md_with_wrong_name_is_illegal(self):
        rel = ORIGINAL_RECORDS + "碰头记录.md"
        write_text(project_path(self.root, rel), "碰头正文\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual(rel, payload["errors"][0]["file"])

    def test_original_record_non_md_keeps_original_name(self):
        rel = ORIGINAL_RECORDS + "转写稿 (1).docx"
        write_text(project_path(self.root, rel), "x")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"M_PENDING"}, codes_of(payload["warnings"]))

    def test_chart_directory_at_root_is_illegal(self):
        write_text(project_path(self.root, "图表/说明.md"), "x")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("图表/", payload["errors"][0]["file"])

    def test_chart_directory_at_third_level_is_allowed(self):
        # §4.2 只允许恰为三级：`侦查/01-落地侦查/图表/` 合法。
        write_text(
            project_path(self.root, "侦查/01-落地侦查/图表/关系图.png"),
            "x",
        )
        self.run_clean()

    def test_chart_directory_at_fourth_level_is_illegal(self):
        # 四级（如 `04-对象资料/图表/`）超出 §4.2，报 NAME_ILLEGAL（轮 2b 更正）。
        rel = "专案协同/07-抓捕筹备/04-对象资料/图表/"
        write_text(project_path(self.root, rel + "关系图.png"), "x")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual(rel, payload["errors"][0]["file"])

    def test_person_directory_at_root_is_illegal(self):
        write_text(project_path(self.root, "P009-某人/说明.txt"), "x")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual("P009-某人/", payload["errors"][0]["file"])

    def test_external_incoming_file_keeps_original_name(self):
        name = "现场照片 (1).jpg"
        path = INBOX_DIR + name
        write_text(project_path(self.root, path), "x")
        append_row(
            self.root,
            M_LEDGER,
            m_row(name=name, path=path, status="待归档"),
        )
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"M_PENDING"}, codes_of(payload["warnings"]))

    def test_registry_and_placeholder_files_are_not_flagged(self):
        payload = self.run_ok()
        flagged = [
            item
            for item in payload["warnings"] + payload["errors"]
            if item["code"] == "NAME_ILLEGAL"
        ]
        self.assertEqual([], flagged)


TOPIC_PARENTS = ("研判/01-专题研判", "研判/02-综合研判")


class TopicFolderTest(ValidateTestBase):
    """FR-038 ~ FR-041 / research R3：专题文件夹白名单 + 「有主」检查。"""

    def _assert_absent(self, payload, expected):
        found = codes_of(payload["errors"]) | codes_of(payload["warnings"])
        self.assertFalse(expected & found, msg=payload)

    def _assert_single_error(self, payload, code, file):
        self.assertEqual({code}, codes_of(payload["errors"]))
        self.assertEqual([file], [item["file"] for item in payload["errors"]])

    def _owned_topic(self, parent, name):
        """建同名 A 正本与文件夹，并在 A 台账登记（reverse 校验要求成对）。"""
        rel = parent + "/" + name
        write_text(project_path(self.root, rel + ".md"), "# 速览\n")
        append_row(self.root, A_LEDGER, a_row(aid=name.split("-", 1)[0]))
        return rel

    def test_folder_with_master_md_is_clean(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/2026-11-29-第一轮分析.md"), "分析\n")
        payload = self.run_ok()
        self._assert_absent(payload, {"TOPIC_FOLDER_ORPHAN", "NAME_ILLEGAL"})

    def test_orphan_folder_is_reported_once(self):
        rel = TOPIC_PARENTS[0] + "/A002-孤立"
        write_text(project_path(self.root, rel + "/2026-11-29-分析.md"), "x\n")
        payload = self.run_with_errors()
        self.assertEqual({"TOPIC_FOLDER_ORPHAN"}, codes_of(payload["errors"]))
        self.assertEqual([rel + "/"], [item["file"] for item in payload["errors"]])
        self.assertEqual(1, len(payload["errors"]))

    def test_chart_directory_inside_topic_folder_is_allowed(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/图表/资金流向.png"), "x")
        payload = self.run_ok()
        self._assert_absent(payload, {"TOPIC_FOLDER_ORPHAN", "NAME_ILLEGAL"})

    def test_directory_below_chart_is_illegal(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        deep = rel + "/图表/子目录"
        write_text(project_path(self.root, deep + "/图.png"), "x")
        payload = self.run_with_errors()
        self.assertEqual({"NAME_ILLEGAL"}, codes_of(payload["errors"]))
        self.assertEqual([deep + "/"], [item["file"] for item in payload["errors"]])

    def test_forbidden_word_inside_topic_folder_is_illegal(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/最终版.md"), "x\n")
        payload = self.run_with_errors()
        self.assertEqual({"NAME_ILLEGAL"}, codes_of(payload["errors"]))
        self.assertEqual([rel + "/最终版.md"], [item["file"] for item in payload["errors"]])
        self.assertIn("禁用词", payload["errors"][0]["message"])

    def test_four_digit_topic_folder_is_allowed(self):
        rel = self._owned_topic(TOPIC_PARENTS[1], "A0002-主题")
        write_text(project_path(self.root, rel + "/2026-11-29-分析.md"), "x\n")
        payload = self.run_ok()
        self._assert_absent(payload, {"TOPIC_FOLDER_ORPHAN", "NAME_ILLEGAL"})

    def test_both_topic_parents_are_checked(self):
        files = []
        for parent in TOPIC_PARENTS:
            rel = parent + "/A003-无主"
            write_text(project_path(self.root, rel + "/2026-11-29-分析.md"), "x\n")
            files.append(rel + "/")
        payload = self.run_with_errors()
        self.assertEqual({"TOPIC_FOLDER_ORPHAN"}, codes_of(payload["errors"]))
        self.assertEqual(sorted(files), sorted(item["file"] for item in payload["errors"]))

    # ---- 白名单作用域：专题目录形态只在两个专题父目录下放行 ----

    def test_topic_folder_shape_outside_topic_parents_is_illegal(self):
        # 同为合法二级目录，但其下不允许出现 `A###-主题/`（白名单限定两个专题父目录）。
        rel = "侦查/01-落地侦查/A001-主题"
        write_text(project_path(self.root, rel + "/2026-11-29-分析.md"), "x\n")
        payload = self.run_with_errors()
        self._assert_single_error(payload, "NAME_ILLEGAL", rel + "/")

    def test_non_chart_subdirectory_inside_topic_folder_is_illegal(self):
        # 四级只放行 `图表/`：`A001-主题/文档/` 仍报白名单外。
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        deep = rel + "/文档"
        write_text(project_path(self.root, deep + "/说明.md"), "x\n")
        payload = self.run_with_errors()
        self._assert_single_error(payload, "NAME_ILLEGAL", deep + "/")

    def test_same_number_different_name_does_not_own_folder(self):
        # 「有主」只认同名 `.md`：编号相同、主题不同不算有主。
        parent = TOPIC_PARENTS[0]
        rel = parent + "/A002-孤立"
        write_text(project_path(self.root, rel + "/2026-11-29-分析.md"), "x\n")
        write_text(project_path(self.root, parent + "/A002-另一个.md"), "x\n")
        append_row(self.root, A_LEDGER, a_row(aid="A002"))
        payload = self.run_with_errors()
        self._assert_single_error(payload, "TOPIC_FOLDER_ORPHAN", rel + "/")

    # ---- FR-040：专题文件夹内产物命名 ----

    def test_topic_product_without_date_prefix_is_illegal(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/随手.md"), "x\n")
        payload = self.run_with_errors()
        self._assert_single_error(payload, "NAME_ILLEGAL", rel + "/随手.md")

    def test_topic_product_with_date_prefix_is_allowed(self):
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/2026-11-29-第一轮.md"), "x\n")
        payload = self.run_ok()
        self._assert_absent(payload, {"TOPIC_FOLDER_ORPHAN", "NAME_ILLEGAL"})

    def test_non_markdown_at_topic_folder_root_is_illegal(self):
        # 图表必须进 `图表/`，不得直接放在专题文件夹根目录。
        rel = self._owned_topic(TOPIC_PARENTS[0], "A001-张三资金去向")
        write_text(project_path(self.root, rel + "/资金流向.png"), "x")
        payload = self.run_with_errors()
        self._assert_single_error(payload, "NAME_ILLEGAL", rel + "/资金流向.png")


class WorkspaceNamingTest(ValidateTestBase):
    """FR-008 ~ FR-011 / data-model §8：`00-工作区/` 命名豁免。

    工作区只保留非法字符与 Windows 保留名两条硬规则；目录白名单、禁用词、
    编号命名规则、台账登记一律跳过。
    """

    SESSION = "00-工作区/2026-11-29-张三资金分析/"

    def test_three_level_free_directory_structure_is_allowed(self):
        # 工作区任意深度自由目录结构：三层嵌套也不报白名单外。
        write_text(
            project_path(self.root, self.SESSION + "第一层/第二层/第三层/思路.md"),
            "随手记。\n",
        )
        write_text(
            project_path(self.root, self.SESSION + "新建文件夹/说明.txt"),
            "需要自建目录。\n",
        )
        self.run_clean()

    def test_forbidden_word_in_workspace_is_allowed(self):
        # `最终版.md` 在工作区不报禁用词（README 明确写「都不拦」）。
        write_text(project_path(self.root, self.SESSION + "最终版.md"), "结论草稿。\n")
        self.run_clean()

    def test_illegal_character_in_workspace_is_still_reported(self):
        # Windows 盘上不能建含 `?` 的文件，用同在 ILLEGAL_NAME_CHARS 内、可落盘的 `#`
        # 做端到端用例；`?` 由下一条走同一分流直接钉住。
        write_text(project_path(self.root, self.SESSION + "a#b.md"), "草稿\n")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"NAME_ILLEGAL"})
        self.assertEqual(self.SESSION + "a#b.md", payload["errors"][0]["file"])
        self.assertIn("非法字符", payload["errors"][0]["message"])

    def test_question_mark_in_workspace_file_name_is_still_illegal(self):
        # 不落盘：直接走 `_check_file_name` 的工作区分流，证明非法字符硬规则未被豁免。
        ctx = validate_case.Context(self.root)
        validate_case._check_file_name(ctx, "00-工作区/x", "a?b.md")
        self.assertEqual(["NAME_ILLEGAL"], [item["code"] for item in ctx.errors])
        self.assertIn("非法字符", ctx.errors[0]["message"])

    def test_windows_reserved_name_in_workspace_is_still_illegal(self):
        # Windows 保留名（CON 等）在工作区仍执行（data-model §8）。
        ctx = validate_case.Context(self.root)
        validate_case._check_file_name(ctx, "00-工作区/x", "CON.md")
        self.assertEqual(["NAME_ILLEGAL"], [item["code"] for item in ctx.errors])
        self.assertIn("保留名", ctx.errors[0]["message"])

    def test_reserved_name_check_is_workspace_only(self):
        # 保留名检查只在工作区分支执行，不扩大到存放区（评审 fix round 1 第 2 项）。
        outside = validate_case._name_issues("CON.md", False)
        self.assertFalse(any("保留名" in issue for issue in outside), outside)
        inside = validate_case._name_issues("CON.md", True)
        self.assertTrue(any("保留名" in issue for issue in inside), inside)

    def test_workspace_files_do_not_enter_any_ledger(self):
        # 文件名自带 M/E/A/L/V/T/P/D 编号也不进台账、不参与编号/人员/文书检查。
        names = (
            "M001-材料.md",
            "E001-证据.md",
            "A001-研判.md",
            "L001-线索.md",
            "V001-印证.md",
            "T001-任务.md",
            "P001-张三.md",
            "D001-文书.md",
        )
        for name in names:
            write_text(project_path(self.root, self.SESSION + name), "草稿，不登记。\n")
        self.run_clean()


class WorkspaceExemptionTest(ValidateTestBase):
    """FR-008：工作区「校验只拦非法字符与越界符号链接」，引用扫描也不进工作区。"""

    def test_workspace_references_are_not_scanned(self):
        # 草稿正文写 E999 不报 REF_MISSING（评审 fix round 1 第 3 项）。
        write_text(
            project_path(self.root, "00-工作区/2026-11-29-草稿/引用.md"),
            "草稿里提到 E999，但工作区不参与引用校验。\n",
        )
        self.run_clean()


class WorkspaceFactMarkerTest(ValidateTestBase):
    """FR-010 / data-model §8：工作区正文的 `[[fact:` 只出非阻断 warning。"""

    SESSION = "00-工作区/2026-11-29-张三资金分析/"
    MARKER = "[[fact:张三-2026-03-05-取现40万]]"

    @staticmethod
    def _marker_warnings(payload):
        return [
            item
            for item in payload["warnings"]
            if item["code"] == "WORKSPACE_FACT_MARKER"
        ]

    def test_marker_in_workspace_is_one_warning_and_exit_zero(self):
        rel = self.SESSION + "第一轮分析.md"
        write_text(project_path(self.root, rel), "正文\n" + self.MARKER + "\n")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual([], payload["errors"])
        found = self._marker_warnings(payload)
        self.assertEqual(1, len(found), payload["warnings"])
        self.assertEqual(rel, found[0]["file"])
        self.assertEqual(0, found[0]["line"])

    def test_workspace_without_marker_is_clean(self):
        write_text(project_path(self.root, self.SESSION + "思路.md"), "随手记。\n")
        self.run_clean()

    def test_generated_workspace_readme_is_not_flagged(self):
        # README 是 init 生成的规则说明，正文含示例 `[[fact:`（FR-004 / plan:170）。
        self.assertTrue(os.path.isfile(project_path(self.root, "00-工作区/README.md")))
        self.run_clean()

    def test_each_hit_file_gets_one_warning(self):
        first = self.SESSION + "甲.md"
        second = self.SESSION + "乙/乙.md"
        write_text(project_path(self.root, first), self.MARKER + "\n" + self.MARKER + "\n")
        write_text(project_path(self.root, second), "前文\n" + self.MARKER + "\n")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual(2, len(self._marker_warnings(payload)), payload["warnings"])

    def test_marker_warning_fails_strict_mode(self):
        write_text(
            project_path(self.root, self.SESSION + "第一轮分析.md"),
            self.MARKER + "\n",
        )
        code, payload, _ = call_json(self.root, ["--strict"])
        self.assertEqual(1, code)
        self.assertEqual([], payload["errors"])
        self.assertEqual(1, len(self._marker_warnings(payload)))

    def test_marker_outside_workspace_is_not_reported(self):
        # 存放区正文的 `[[fact:` 不属于本规则；用例同时钉住它不误报。
        write_text(project_path(self.root, "材料/99-其他/说明.txt"), self.MARKER + "\n")
        append_row(self.root, M_LEDGER, m_row())
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual([], payload["errors"])
        self.assertEqual([], self._marker_warnings(payload))

    def test_binary_workspace_file_is_skipped_silently(self):
        path = project_path(self.root, self.SESSION + "截图.bin")
        directory = os.path.dirname(path)
        if not os.path.isdir(directory):
            os.makedirs(directory)
        with open(path, "wb") as handle:
            handle.write(b"\xff\xfe" + self.MARKER.encode("utf-8"))
        self.run_clean()


class SymlinkCheckTest(ValidateTestBase):
    """FR-008：校验器必须拦指向项目根之外的符号链接（SYMLINK_OUTSIDE）。"""

    def test_symlink_outside_is_reported(self):
        with mock.patch(
            "scripts.init_case.find_symlinks_outside",
            return_value=["00-工作区/leak.md"],
        ):
            payload = self.run_with_errors()
        self.assert_only_codes(payload, {"SYMLINK_OUTSIDE"})
        self.assertEqual(1, len(payload["errors"]))
        self.assertEqual("00-工作区/leak.md", payload["errors"][0]["file"])
        self.assertEqual(0, payload["errors"][0]["line"])
        self.assertIn("项目根之外", payload["errors"][0]["message"])

    def test_real_symlink_outside_is_reported(self):
        outside = os.path.join(self._tmp.name, "outside")
        if not os.path.isdir(outside):
            os.mkdir(outside)
        write_text(os.path.join(outside, "secret.md"), "外部文件\n")
        link = project_path(self.root, "00-工作区/leak")
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest("本机无法创建符号链接：%s: %s" % (type(exc).__name__, exc))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"SYMLINK_OUTSIDE"})
        self.assertEqual(1, len(payload["errors"]))
        self.assertEqual("00-工作区/leak", payload["errors"][0]["file"])


class BacklogTest(ValidateTestBase):
    def test_inbox_file_is_pending(self):
        name = "未归档.pdf"
        path = INBOX_DIR + name
        write_text(project_path(self.root, path), "x")
        append_row(
            self.root,
            M_LEDGER,
            m_row(mid="M001", name=name, path=path, status="待归档"),
        )
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        items = [
            item for item in payload["warnings"] if item["file"] == INBOX_DIR
        ]
        self.assertEqual(1, len(items))
        self.assertEqual("M_PENDING", items[0]["code"])
        self.assertEqual("收件箱还有 1 份未归档", items[0]["message"])

    def test_material_row_pending_classification(self):
        write_text(project_path(self.root, "材料/99-其他/说明.txt"), "说明\n")
        append_row(
            self.root,
            M_LEDGER,
            m_row(mid="M001", path="材料/99-其他/说明.txt", status="待归类"),
        )
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        items = [
            item for item in payload["warnings"] if item["file"] == M_LEDGER
        ]
        self.assertEqual(1, len(items))
        self.assertEqual("M_PENDING", items[0]["code"])
        self.assertGreater(items[0]["line"], 0)

    def test_original_record_without_marker_is_pending(self):
        rel = ORIGINAL_RECORDS + "2026-11-27-沟通记录-碰头手记.md"
        write_text(project_path(self.root, rel), "手记正文，无整理标记。\n")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        items = [item for item in payload["warnings"] if item["file"] == rel]
        self.assertEqual(1, len(items))
        self.assertEqual("M_PENDING", items[0]["code"])

    def test_original_record_with_marker_is_clean(self):
        write_text(
            project_path(self.root, ORIGINAL_RECORDS + "2026-11-27-沟通记录-碰头手记.md"),
            "手记正文。\n\n已整理：C001 / T001 / L001（2026-11-27）\n",
        )
        self.run_clean()

    def test_original_record_binary_without_marker_is_pending(self):
        # 二进制 .docx 读不成 UTF-8，按「缺已整理标记」计积压（评审 #2）。
        rel = ORIGINAL_RECORDS + "转写稿.docx"
        path = project_path(self.root, rel)
        with open(path, "wb") as handle:
            handle.write(b"\x00\xff\xfe\x80PK\x03\x04")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        items = [item for item in payload["warnings"] if item["file"] == rel]
        self.assertEqual(1, len(items))
        self.assertEqual("M_PENDING", items[0]["code"])

    def test_gitkeep_is_not_counted_as_backlog(self):
        payload = self.run_ok()
        self.assertEqual([], payload["warnings"])


class OverdueTest(ValidateTestBase):
    def _warnings(self):
        code, payload = call_run_at(self.root, TODAY)
        self.assertEqual(0, code, msg=payload)
        return payload

    def test_pending_task_past_deadline_is_overdue(self):
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="待办", deadline="2026-11-26"),
        )
        payload = self._warnings()
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"T_OVERDUE"}, codes_of(payload["warnings"]))
        self.assertGreater(payload["warnings"][0]["line"], 0)
        self.assertIn("T001", payload["warnings"][0]["message"])

    def test_in_progress_task_past_deadline_is_overdue(self):
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="进行中", deadline="2026-01-01"),
        )
        payload = self._warnings()
        self.assertEqual({"T_OVERDUE"}, codes_of(payload["warnings"]))

    def test_deadline_today_or_later_is_not_overdue(self):
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="待办", deadline="2026-11-27"),
        )
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T002", status="进行中", deadline="2026-12-01"),
        )
        payload = self._warnings()
        self.assertEqual([], payload["warnings"])

    def test_non_date_deadline_does_not_participate(self):
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="待办", deadline="持续"),
        )
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T002", status="进行中", deadline="当日"),
        )
        payload = self._warnings()
        self.assertEqual([], payload["warnings"])

    def test_finished_task_past_deadline_is_not_overdue(self):
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="已完成", deadline="2026-01-01"),
        )
        payload = self._warnings()
        self.assertEqual([], payload["warnings"])


class CrossDocumentTest(ValidateTestBase):
    def _seed_people(self, *rows):
        for row in rows:
            append_row(self.root, P_LEDGER, row)

    def _seed_arrests(self, *rows):
        for index, row in enumerate(rows, 1):
            insert_before(self.root, ARREST_FILE, ARREST_END, row)

    def test_person_name_conflict_is_an_error(self):
        self._seed_people(p_row(pid="P001", name="张三", role="主犯"))
        self._seed_arrests(arrest_row(pid="P001", name="张三丰", role="主犯"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"X_CONFLICT"})
        self.assertEqual(ARREST_FILE, payload["errors"][0]["file"])
        self.assertIn("姓名", payload["errors"][0]["message"])

    def test_person_role_conflict_is_an_error(self):
        self._seed_people(p_row(pid="P001", name="张三", role="主犯"))
        self._seed_arrests(arrest_row(pid="P001", name="张三", role="从犯"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"X_CONFLICT"})
        self.assertIn("角色", payload["errors"][0]["message"])

    def test_matching_person_is_clean(self):
        self._seed_people(p_row(pid="P001", name="张三", role="主犯"))
        self._seed_arrests(arrest_row(pid="P001", name="张三", role="主犯"))
        self.run_clean()

    def test_broken_arrest_header_is_table_invalid(self):
        # 表头被改 ⇒ 结构化报错，不静默跳过（与 load_ledger 同先例；评审 #1）。
        path = project_path(self.root, ARREST_FILE)
        text = read_text(path)
        old = "| 序号 | P编号 | 抓捕对象 |"
        self.assertIn(old, text)
        write_text(path, text.replace(old, "| 编号 | P编号 | 抓捕对象 |", 1))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"TABLE_INVALID"})
        self.assertEqual(ARREST_FILE, payload["errors"][0]["file"])

    def test_unreadable_arrest_list_is_table_invalid(self):
        # 非 UTF-8 ⇒ TABLE_INVALID，不静默返回 None（修复轮 2 Minor 2）。
        path = project_path(self.root, ARREST_FILE)
        with open(path, "wb") as handle:
            handle.write(b"\x00\xff\xfe\x80")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"TABLE_INVALID"})
        self.assertEqual(ARREST_FILE, payload["errors"][0]["file"])

    def test_arrest_person_absent_from_ledger_is_ref_missing(self):
        self._seed_arrests(arrest_row(pid="P002", name="李四", role="从犯"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"REF_MISSING"})
        self.assertIn("P002", payload["errors"][0]["message"])

    def _write_summary(self, key, value):
        path = project_path(self.root, ARREST_RECORD)
        text = read_text(path)
        old = "| %s | |" % key
        self.assertIn(old, text)
        write_text(path, text.replace(old, "| %s | %d |" % (key, value), 1))

    def _write_summary_total(self, value):
        self._write_summary("对象总数", value)

    def test_summary_count_mismatch_is_a_warning(self):
        self._seed_people(
            p_row(pid="P001", name="张三", role="主犯"),
            p_row(pid="P002", name="李四", role="从犯"),
        )
        self._seed_arrests(
            arrest_row(seq="1", pid="P001", name="张三", role="主犯"),
            arrest_row(seq="2", pid="P002", name="李四", role="从犯"),
        )
        self._write_summary_total(3)
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"X_CONFLICT"}, codes_of(payload["warnings"]))
        self.assertEqual(ARREST_RECORD, payload["warnings"][0]["file"])
        self.assertIn("对象总数", payload["warnings"][0]["message"])

    def test_summary_count_match_is_clean(self):
        self._seed_people(p_row(pid="P001", name="张三", role="主犯"))
        self._seed_arrests(arrest_row(seq="1", pid="P001", name="张三", role="主犯"))
        self._write_summary_total(1)
        self.run_clean()

    def _seed_two_targets(self):
        self._seed_people(
            p_row(pid="P001", name="张三", role="主犯", status="已到案"),
            p_row(pid="P002", name="李四", role="从犯", status="在逃"),
        )
        self._seed_arrests(
            arrest_row(seq="1", pid="P001", name="张三", role="主犯"),
            arrest_row(seq="2", pid="P002", name="李四", role="从犯"),
        )

    def test_arrived_count_mismatch_is_a_warning(self):
        self._seed_two_targets()
        self._write_summary("到案人数", 2)
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"X_CONFLICT"}, codes_of(payload["warnings"]))
        self.assertIn("到案人数", payload["warnings"][0]["message"])

    def test_at_large_count_mismatch_is_a_warning(self):
        self._seed_two_targets()
        self._write_summary("在逃人数", 2)
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(set(), codes_of(payload["errors"]))
        self.assertEqual({"X_CONFLICT"}, codes_of(payload["warnings"]))
        self.assertIn("在逃人数", payload["warnings"][0]["message"])

    def test_arrived_and_at_large_counts_match_is_clean(self):
        self._seed_two_targets()
        self._write_summary("到案人数", 1)
        self._write_summary("在逃人数", 1)
        self.run_clean()

    def test_processed_person_counts_as_arrived(self):
        # 到案口径 = 已到案 ∪ 已处理（评审裁定；再改回只认已到案 ⇒ 本用例红）。
        self._seed_people(
            p_row(pid="P001", name="张三", role="主犯", status="已处理"),
            p_row(pid="P002", name="李四", role="从犯", status="在逃"),
        )
        self._seed_arrests(
            arrest_row(seq="1", pid="P001", name="张三", role="主犯"),
            arrest_row(seq="2", pid="P002", name="李四", role="从犯"),
        )
        self._write_summary("到案人数", 1)
        self._write_summary("在逃人数", 1)
        self.run_clean()


class StrictModeTest(ValidateTestBase):
    def _seed_warning(self):
        name = "未归档.pdf"
        path = INBOX_DIR + name
        write_text(project_path(self.root, path), "x")
        append_row(
            self.root,
            M_LEDGER,
            m_row(mid="M001", name=name, path=path, status="待归档"),
        )

    def test_warning_without_strict_exits_zero(self):
        self._seed_warning()
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(0, payload["counts"]["errors"])
        self.assertGreaterEqual(payload["counts"]["warnings"], 1)

    def test_warning_with_strict_exits_one(self):
        self._seed_warning()
        code, payload, _ = call_json(self.root, ["--strict"])
        self.assertEqual(1, code)
        self.assertEqual(True, payload["ok"])
        self.assertEqual(0, payload["counts"]["errors"])
        self.assertGreaterEqual(payload["counts"]["warnings"], 1)

    def test_error_still_exits_two_with_strict(self):
        write_text(project_path(self.root, "汇报 (1).md"), "")
        code, payload, _ = call_json(self.root, ["--strict"])
        self.assertEqual(2, code)
        self.assertEqual(False, payload["ok"])

    def test_strict_plain_text_does_not_claim_pass(self):
        # 只有警告且 --strict：纯文本不得写「校验通过」（评审 #9）。
        self._seed_warning()
        code, stdout, _ = call_main(["--root", self.root])
        self.assertEqual(0, code)
        self.assertIn("校验通过", stdout)
        code, stdout, _ = call_main(["--root", self.root, "--strict"])
        self.assertEqual(1, code)
        self.assertNotIn("校验通过", stdout)
        self.assertIn("警告", stdout)
        self.assertIn("strict", stdout)


class WarningContractTest(ValidateTestBase):
    def test_warnings_have_same_shape_and_are_sorted(self):
        write_text(project_path(self.root, "材料/99-其他/说明.txt"), "说明\n")
        name = "未归档.pdf"
        write_text(project_path(self.root, INBOX_DIR + name), "x")
        append_row(
            self.root,
            M_LEDGER,
            m_row(mid="M001", name=name, path=INBOX_DIR + name, status="待归档"),
        )
        append_row(
            self.root,
            M_LEDGER,
            m_row(
                mid="M002",
                path="材料/99-其他/说明.txt",
                status="待归类",
            ),
        )
        write_text(
            project_path(self.root, ORIGINAL_RECORDS + "2026-11-27-沟通记录-手记.md"),
            "正文\n",
        )
        append_row(
            self.root,
            T_LEDGER,
            t_row(tid="T001", status="待办", deadline="2026-11-26"),
        )
        code, payload = call_run_at(self.root, TODAY)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual(len(payload["warnings"]), payload["counts"]["warnings"])
        for item in payload["warnings"]:
            self.assertEqual({"file", "line", "code", "message"}, set(item))
        ordered = sorted(
            payload["warnings"],
            key=lambda item: (item["file"], item["line"], item["code"], item["message"]),
        )
        self.assertEqual(ordered, payload["warnings"])
        self.assertEqual(
            {"M_PENDING", "T_OVERDUE"},
            codes_of(payload["warnings"]),
        )


class IndexFreshnessTest(ValidateTestBase):
    """FR-018 / data-model §4.5：索引页头「数据基准」vs 台账 mtime，只 warning。

    口径：任一存在台账的 ``mtime`` 严格晚于数据基准 ⇒ **恰好一条** ``INDEX_STALE``；
    页头解析失败 ⇒ ``INDEX_HEADER_UNREADABLE`` 且不判 stale；索引缺失 ⇒ 不报；
    新项目占位模板（``数据基准 —``）尚未生成 ⇒ 静默跳过（data-model §8「占位版不误报」）。
    """

    INDEX_FILE = "01-展示区/案件索引.md"
    BASELINE = datetime.datetime(2026, 11, 29, 10, 0, 0)

    def _write_index_header(self, header_line):
        write_text(
            project_path(self.root, self.INDEX_FILE),
            "# 案件索引 · 测试案件\n"
            "%s\n"
            "> 任一台账比本页新 → 说「刷新索引」，先刷新再看\n" % header_line,
        )

    def _write_generated_header(self, baseline=None):
        baseline = baseline or self.BASELINE
        text = baseline.strftime("%Y-%m-%d %H:%M")
        self._write_index_header(
            "> 生成于 %s ｜ 数据基准 %s ｜ 由 scripts/digest.py 生成，请勿手改"
            % (text, text)
        )

    def _set_required_mtimes(self, when):
        for rel in validate_case.REQUIRED_FILES:
            path = project_path(self.root, rel)
            os.utime(path, (when.timestamp(), when.timestamp()))

    def _touch(self, relative, when):
        os.utime(
            project_path(self.root, relative),
            (when.timestamp(), when.timestamp()),
        )

    @staticmethod
    def _freshness_warnings(payload):
        return [
            item
            for item in payload["warnings"]
            if item["code"] in ("INDEX_STALE", "INDEX_HEADER_UNREADABLE")
        ]

    def test_newer_ledger_reports_exactly_one_stale_warning_exit_zero(self):
        self._set_required_mtimes(datetime.datetime(2026, 11, 29, 9, 0, 0))
        # 两份都更新，仍只许一条（最新那行进 message）。
        self._touch(M_LEDGER, datetime.datetime(2026, 11, 29, 10, 30, 0))
        self._touch(T_LEDGER, datetime.datetime(2026, 11, 29, 11, 0, 0))
        self._write_generated_header()
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        found = self._freshness_warnings(payload)
        self.assertEqual(1, len(found), payload["warnings"])
        self.assertEqual("INDEX_STALE", found[0]["code"])
        self.assertEqual(self.INDEX_FILE, found[0]["file"])
        self.assertEqual(2, found[0]["line"])
        self.assertIn("2026-11-29 10:00", found[0]["message"])
        self.assertIn(T_LEDGER, found[0]["message"])
        self.assertIn("11:00", found[0]["message"])

    def test_broken_header_is_unreadable_and_not_stale(self):
        self._touch(T_LEDGER, datetime.datetime(2026, 12, 1, 8, 0, 0))
        self._write_index_header("> 生成于 x")
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        found = self._freshness_warnings(payload)
        self.assertEqual(1, len(found), payload["warnings"])
        self.assertEqual("INDEX_HEADER_UNREADABLE", found[0]["code"])
        self.assertEqual(self.INDEX_FILE, found[0]["file"])
        self.assertEqual(2, found[0]["line"])
        self.assertNotIn("INDEX_STALE", codes_of(payload["warnings"]))

    def test_invalid_baseline_date_is_unreadable(self):
        self._write_index_header(
            "> 生成于 2026-11-29 09:00 ｜ 数据基准 2026-13-40 10:00 ｜ 由 scripts/digest.py 生成，请勿手改"
        )
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        found = self._freshness_warnings(payload)
        self.assertEqual(1, len(found), payload["warnings"])
        self.assertEqual("INDEX_HEADER_UNREADABLE", found[0]["code"])
        self.assertNotIn("INDEX_STALE", codes_of(payload["warnings"]))

    def test_missing_index_reports_nothing(self):
        os.remove(project_path(self.root, self.INDEX_FILE))
        self._touch(T_LEDGER, datetime.datetime(2026, 12, 1, 8, 0, 0))
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        self.assertEqual([], self._freshness_warnings(payload))

    def test_all_ledgers_older_than_baseline_is_clean(self):
        self._set_required_mtimes(datetime.datetime(2026, 11, 29, 9, 0, 0))
        self._write_generated_header()
        self.run_clean()

    def test_mtime_equal_to_baseline_is_not_stale(self):
        self._set_required_mtimes(self.BASELINE)
        self._write_generated_header()
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        self.assertEqual([], self._freshness_warnings(payload))

    def test_mtime_within_baseline_minute_is_not_stale(self):
        # apply 之后立即 validate：页头「数据基准」只到分钟，台账 mtime 带秒。
        self._set_required_mtimes(datetime.datetime(2026, 11, 29, 10, 0, 45))
        self._write_generated_header()
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        self.assertEqual([], self._freshness_warnings(payload))

    def test_next_minute_mtime_is_still_stale(self):
        # 截断到分钟不等于放宽：跨分钟的改动仍须报 INDEX_STALE。
        self._set_required_mtimes(datetime.datetime(2026, 11, 29, 10, 1, 0))
        self._write_generated_header()
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        found = self._freshness_warnings(payload)
        self.assertEqual(1, len(found), payload["warnings"])
        self.assertEqual("INDEX_STALE", found[0]["code"])

    def test_placeholder_header_is_silent(self):
        # 新项目占位模板（`数据基准 —`）尚未生成：即使台账更新也不误报（data-model §8）。
        self._touch(T_LEDGER, datetime.datetime(2099, 1, 1, 0, 0, 0))
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code, msg=payload)
        self.assertEqual([], payload["errors"])
        self.assertEqual([], self._freshness_warnings(payload))


class ExcerptLedgerTest(ValidateTestBase):
    """US4 / FR-018 / FR-019：摘录台账 Z 的逐行校验（data-model §2.4）。

    每码一条用例，喂完整 Markdown 行原文；同一行多个越界必须各报各的。
    """

    def _append_z(self, row):
        append_row(self.root, Z_LEDGER, row)
        lines = read_text(project_path(self.root, Z_LEDGER)).splitlines()
        return lines.index(row) + 1

    def _single_z_error(self, row, code):
        self.seed_basic()
        line = self._append_z(row)
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {code})
        found = payload["errors"][0]
        self.assertEqual(Z_LEDGER, found["file"])
        self.assertEqual(line, found["line"])
        return found

    def test_empty_ledger_is_clean(self):
        # 只有表头、无数据行 ⇒ 零错误零警告（spec Edge Case）。
        self.run_clean()

    def test_valid_draft_row_is_clean(self):
        self.seed_basic()
        self._append_z(z_row())
        self.run_clean()

    def test_valid_verified_row_is_clean(self):
        self.seed_basic()
        self._append_z(
            z_row(fact="张三称当日收到转账", locator="询问笔录第3页第2段", status="已核对")
        )
        self.run_clean()

    def test_blank_controlled_cells_are_not_out_of_range(self):
        # 空单元格按「空」处理：不报越界；定位非空 ⇒ 也不进草稿警告。
        self.seed_basic()
        self._append_z(z_row(ztype="", evidence="", status="", locator="询问笔录第1页"))
        self.run_clean()

    def test_unknown_m_reference(self):
        found = self._single_z_error(z_row(m_ref="M999"), "Z_M_REF_UNKNOWN")
        self.assertIn("M999", found["message"])

    def test_empty_m_reference(self):
        self._single_z_error(z_row(m_ref=""), "Z_M_REF_UNKNOWN")

    def test_invalid_material_type(self):
        found = self._single_z_error(z_row(ztype="笔录"), "Z_TYPE_INVALID")
        self.assertIn("笔录", found["message"])

    def test_invalid_evidence_flag(self):
        found = self._single_z_error(
            z_row(locator="询问笔录第1页", evidence="可能"), "Z_EVIDENCE_INVALID"
        )
        self.assertIn("可能", found["message"])

    def test_invalid_status(self):
        found = self._single_z_error(
            z_row(locator="询问笔录第1页", status="已核"), "Z_STATUS_INVALID"
        )
        self.assertIn("已核", found["message"])

    def test_verified_row_requires_fact(self):
        found = self._single_z_error(
            z_row(fact="", locator="询问笔录第3页第2段", status="已核对"),
            "Z_FACT_MISSING",
        )
        self.assertIn("要点", found["message"])

    def test_verified_row_requires_locator(self):
        found = self._single_z_error(
            z_row(fact="张三称当日收到转账", locator="", status="已核对"),
            "Z_LOCATOR_MISSING",
        )
        self.assertIn("原文定位", found["message"])

    def test_draft_without_locator_only_warns(self):
        self.seed_basic()
        line = self._append_z(z_row(locator="", status="草稿"))
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual([], payload["errors"])
        self.assertEqual({"Z_LOCATOR_DRAFT"}, codes_of(payload["warnings"]))
        found = payload["warnings"][0]
        self.assertEqual(Z_LEDGER, found["file"])
        self.assertEqual(line, found["line"])

    def test_empty_status_without_locator_only_warns(self):
        self.seed_basic()
        self._append_z(z_row(locator="", status=""))
        code, payload, _ = call_json(self.root)
        self.assertEqual(0, code)
        self.assertEqual([], payload["errors"])
        self.assertEqual({"Z_LOCATOR_DRAFT"}, codes_of(payload["warnings"]))

    def test_draft_warning_fails_only_under_strict(self):
        self.seed_basic()
        self._append_z(z_row(locator="", status="草稿"))
        code, payload, _ = call_json(self.root, ["--strict"])
        self.assertEqual(1, code)
        self.assertEqual([], payload["errors"])
        self.assertEqual({"Z_LOCATOR_DRAFT"}, codes_of(payload["warnings"]))

    def test_multiple_violations_on_same_row_are_all_reported(self):
        # 不短路：M 引用 + 类型 + 可作证据 + 状态各报各的（定位非空，避开草稿警告）。
        self.seed_basic()
        line = self._append_z(
            z_row(
                m_ref="M999",
                ztype="笔录",
                evidence="可能",
                status="已核",
                locator="询问笔录第1页",
            )
        )
        payload = self.run_with_errors()
        self.assertEqual(
            {
                "Z_M_REF_UNKNOWN",
                "Z_TYPE_INVALID",
                "Z_EVIDENCE_INVALID",
                "Z_STATUS_INVALID",
            },
            codes_of(payload["errors"]),
        )
        for item in payload["errors"]:
            self.assertEqual(Z_LEDGER, item["file"])
            self.assertEqual(line, item["line"])

    def test_unknown_m_reference_when_material_ledger_missing(self):
        # data-model §2.4：材料台账缺失时 Z_M_REF_UNKNOWN 照报，同时 FILE_MISSING 也在。
        self.seed_basic()
        line = self._append_z(z_row(m_ref="M001"))
        os.remove(project_path(self.root, M_LEDGER))
        payload = self.run_with_errors()
        self.assertEqual(
            {"FILE_MISSING", "Z_M_REF_UNKNOWN"}, codes_of(payload["errors"])
        )
        missing = [item for item in payload["errors"] if item["code"] == "FILE_MISSING"]
        self.assertEqual([M_LEDGER], [item["file"] for item in missing])
        found = [
            item for item in payload["errors"] if item["code"] == "Z_M_REF_UNKNOWN"
        ]
        self.assertEqual(1, len(found))
        self.assertEqual(Z_LEDGER, found[0]["file"])
        self.assertEqual(line, found[0]["line"])

    def test_broken_header_reports_table_invalid(self):
        text = read_text(project_path(self.root, Z_LEDGER))
        write_text(
            project_path(self.root, Z_LEDGER),
            text.replace("| 摘录号 |", "| 摘录好 |", 1),
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"TABLE_INVALID"})
        self.assertEqual(Z_LEDGER, payload["errors"][0]["file"])


class OrganizationLedgerTest(ValidateTestBase):
    """2026-11-30 探测 F1/F3：O 组织架构入控制面，P/O 引用参与校验。"""

    def test_missing_organization_ledger_is_file_missing(self):
        os.remove(project_path(self.root, O_LEDGER))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"FILE_MISSING"})
        self.assertEqual(O_LEDGER, payload["errors"][0]["file"])

    def test_broken_organization_header_is_table_invalid(self):
        text = read_text(project_path(self.root, O_LEDGER))
        write_text(
            project_path(self.root, O_LEDGER),
            text.replace("| O编号 | 名称 |", "| O编号 | 组织名 |", 1),
        )
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"TABLE_INVALID"})
        self.assertEqual(O_LEDGER, payload["errors"][0]["file"])

    def test_duplicate_organization_id_is_dup_id(self):
        append_row(self.root, O_LEDGER, o_row(oid="O001", name="甲团伙"))
        append_row(self.root, O_LEDGER, o_row(oid="O001", name="乙团伙"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"DUP_ID"})
        self.assertEqual(O_LEDGER, payload["errors"][0]["file"])

    def test_dangling_parent_organization_is_ref_missing(self):
        append_row(self.root, O_LEDGER, o_row(oid="O001", parent="O999"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"REF_MISSING"})
        self.assertIn("O999", payload["errors"][0]["message"])

    def test_dangling_related_person_is_ref_missing(self):
        append_row(self.root, O_LEDGER, o_row(oid="O001", people="P999"))
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"REF_MISSING"})
        self.assertIn("P999", payload["errors"][0]["message"])

    def test_valid_organization_references_are_clean(self):
        append_row(self.root, P_LEDGER, p_row(pid="P001", name="李四", status="待定"))
        append_row(
            self.root,
            O_LEDGER,
            o_row(oid="O001", name="甲平台", kind="平台", people="P001"),
        )
        self.run_clean()

    def test_person_reference_in_document_body_is_checked(self):
        append_row(self.root, "变更日志.md", "| 2026-11-27 | 核对 P999 | | | |")
        payload = self.run_with_errors()
        self.assert_only_codes(payload, {"REF_MISSING"})
        self.assertIn("P999", payload["errors"][0]["message"])

    def test_person_reference_in_inline_code_is_example_not_reference(self):
        # 模板里的 `P001-姓名/` 是目录示例，不是引用；行内代码不参与 P/O 引用校验。
        append_row(
            self.root,
            "变更日志.md",
            "| 2026-11-27 | 示例 `P999-姓名/`、`O999-团伙/` | | | |",
        )
        self.run_clean()


if __name__ == "__main__":
    unittest.main()
