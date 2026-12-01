"""``closeout.py plan`` 的机械层行为测试（T013 / contracts/closeout-cli.md §2/§6）。

每条用例只钉一条结构行为：四字段缺失 / 处置非法 / 去向不存在 / 无同名 A 专题 /
去向重复 / 材料类被归档 / 材料目标越界各自的错误码，``plan`` 零写入，
无 ``--decisions`` 的草稿模式，Windows 分隔符归一化，以及 manifest 与
人可读清单的固定形状。

项目树自建 ``tempfile`` 最小夹具，不依赖 ``init_case``；基准日经 ``run(..., today=)``
注入，不读真实时钟。
"""

import datetime
import hashlib
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest import mock

from scripts import closeout, digest, validate_case
from scripts.tests.validate_fixtures import call_init

BASE = datetime.date(2026, 11, 29)
BASE_TEXT = "2026-11-29"
SESSION = "2026-11-29-张三资金分析"
SESSION_REL = "00-工作区/" + SESSION
TOPIC_FOLDER = "研判/01-专题研判/A001-张三资金去向"
TOPIC_FILE = TOPIC_FOLDER + ".md"
OTHER_TOPIC_FOLDER = "研判/01-专题研判/A002-别的专题"
MATERIAL_DIR = "材料/00-待归档"

DRAFT = "留草稿"
ARCHIVE = "归档"
DELETE = "删除"

TOPIC = {"id": "A001", "theme": "张三资金去向", "folder": TOPIC_FOLDER}
SUMMARY = {
    "did": "追了 3 层资金",
    "got": "A001 结论（置信度中）",
    "missing": ["3 月 5 日另 18 万去向未追"],
    "decisions": ["是否就李四调一次话单"],
    "next": "先核李四身份",
}
_OMIT = object()


def project_path(root, relative):
    return os.path.join(root, *relative.split("/"))


def write_text(path, text):
    parent = os.path.dirname(path)
    if parent and not os.path.isdir(parent):
        os.makedirs(parent)
    with io.open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def tree_snapshot(root):
    """项目根下全部路径的指纹，用于零写入断言（目录也计入，空目录增删可见）。"""
    rows = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in dirnames:
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            rows[rel + "/"] = "<dir>"
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as handle:
                rows[rel] = hashlib.sha256(handle.read()).hexdigest()
    return rows


def item(source, target=None, become=None, disposal=DRAFT):
    return {
        "source": source,
        "target": target,
        "become": become,
        "disposal": disposal,
    }


class CloseoutTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self._tmp.name, "case")
        os.mkdir(self.root)
        write_text(project_path(self.root, SESSION_REL + "/思路.md"), "思路\n")
        write_text(project_path(self.root, SESSION_REL + "/第一轮分析.md"), "分析\n")
        write_text(project_path(self.root, SESSION_REL + "/李四账户截图/流水.png"), "png\n")
        write_text(project_path(self.root, SESSION_REL + "/旧流水.xlsx"), "xlsx\n")
        write_text(project_path(self.root, TOPIC_FILE), "# A001 张三资金去向\n")
        os.makedirs(project_path(self.root, TOPIC_FOLDER), exist_ok=True)
        os.makedirs(project_path(self.root, OTHER_TOPIC_FOLDER), exist_ok=True)
        os.makedirs(project_path(self.root, MATERIAL_DIR), exist_ok=True)

    def tearDown(self):
        self._tmp.cleanup()

    def decisions(self, items, topic=_OMIT, summary=_OMIT, ledger=_OMIT, name="decisions.json"):
        payload = {"items": items}
        if topic is not _OMIT:
            payload["topic"] = topic
        if summary is not _OMIT:
            payload["summary"] = summary
        if ledger is not _OMIT:
            payload["ledger"] = ledger
        path = os.path.join(self._tmp.name, name)
        write_text(path, json.dumps(payload, ensure_ascii=False))
        return path

    def call_plan(self, decisions=None, session=SESSION):
        args = SimpleNamespace(
            command="plan",
            root=self.root,
            session=session,
            decisions=decisions,
            date=BASE_TEXT,
            json=True,
        )
        return closeout.run(args, today=BASE)

    @staticmethod
    def codes(payload):
        return {finding["code"] for finding in payload["errors"]}

    def assert_plan_error(self, decisions, code):
        status, payload = self.call_plan(decisions)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(False, payload["ok"])
        self.assertIn(code, self.codes(payload), msg=payload["errors"])
        self.assertIsNone(payload["manifest"])
        self.assertEqual("", payload["checklist_markdown"])
        return payload


class PlanValidationTest(CloseoutTestBase):
    def test_unreadable_decisions_json_is_rejected(self):
        # 评审 Minor⑧：DECISIONS_INVALID 原来没有任何用例。
        for content in ["{不是 JSON", "[]"]:
            with self.subTest(content=content):
                path = os.path.join(self._tmp.name, "bad-decisions.json")
                write_text(path, content)
                payload = self.assert_plan_error(path, "DECISIONS_INVALID")
                self.assertEqual([], payload["warnings"])

    def test_item_missing_field(self):
        decisions = self.decisions(
            [{"source": SESSION_REL + "/思路.md", "target": None, "disposal": DRAFT}],
            topic=TOPIC,
            summary=SUMMARY,
        )
        payload = self.assert_plan_error(decisions, "ITEM_FIELDS_MISSING")
        self.assertIn("become", payload["errors"][0]["message"])

    def test_disposal_invalid(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal="搬运")],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "DISPOSAL_INVALID")

    def test_target_missing(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target="研判/01-专题研判/不存在的目录",
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TARGET_MISSING")

    def test_no_topic_target_when_topic_is_null(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=None,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "NO_TOPIC_TARGET")

    def test_no_topic_target_when_same_name_a_file_is_missing(self):
        os.remove(project_path(self.root, TOPIC_FILE))
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "NO_TOPIC_TARGET")

    def test_no_topic_target_when_target_belongs_to_another_topic(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=OTHER_TOPIC_FOLDER,
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "NO_TOPIC_TARGET")

    def test_target_duplicate(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-同名.md",
                    disposal=ARCHIVE,
                ),
                item(
                    SESSION_REL + "/思路.md",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-同名.md",
                    disposal=ARCHIVE,
                ),
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TARGET_DUPLICATE")

    def test_material_suspect_archived_is_error(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/旧流水.xlsx",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-旧流水.xlsx",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "MATERIAL_SUSPECT")

    def test_material_suspect_draft_is_warning_only(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/旧流水.xlsx", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(True, payload["ok"])
        for warning in payload["warnings"]:
            self.assertIsInstance(warning, str)
        self.assertTrue(
            any(w.startswith("MATERIAL_SUSPECT：") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertEqual([], payload["errors"])

    def test_material_target_forbidden(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=MATERIAL_DIR,
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "MATERIAL_TARGET_FORBIDDEN")

    def test_summary_missing_when_decisions_provided(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic=TOPIC,
        )
        self.assert_plan_error(decisions, "SUMMARY_MISSING")

    def test_source_path_outside(self):
        decisions = self.decisions(
            [item("../outside.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "PATH_OUTSIDE")

    def test_target_path_outside(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target="../outside",
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "PATH_OUTSIDE")

    def test_source_outside_session(self):
        write_text(project_path(self.root, "00-工作区/别的会话/文件.md"), "x\n")
        decisions = self.decisions(
            [item("00-工作区/别的会话/文件.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "PATH_OUTSIDE")

    def test_source_invalid_shapes(self):
        cases = (
            ("", DRAFT),
            (".", DELETE),
            ("材料", DELETE),
            ("00-工作区", DELETE),
            (SESSION_REL, DRAFT),
            (SESSION_REL + "/", DRAFT),
        )
        for source, disposal in cases:
            with self.subTest(source=source):
                decisions = self.decisions(
                    [item(source, disposal=disposal)],
                    topic=TOPIC,
                    summary=SUMMARY,
                )
                self.assert_plan_error(decisions, "SOURCE_INVALID")

    def test_session_missing(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions, session="不存在的会话")
        self.assertEqual(2, status)
        self.assertIn("SESSION_MISSING", self.codes(payload))

    def test_archive_file_requires_become(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "ITEM_SHAPE_INVALID")

    def test_become_path_traversal(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="../../evil.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "BECOME_INVALID")

    def test_become_merged_record_form_is_allowed(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="并入 A001 修订记录",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)

    def test_archive_become_must_follow_topic_product_naming(self):
        # F1：plan 若放行 `分析稿.md`，apply 第六步的 validate 会报 NAME_ILLEGAL——
        # 名字不合规必须在零写入的 plan 阶段就拦下（命名规则与校验器同一实现）。
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="分析稿.md",
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        payload = self.assert_plan_error(decisions, "NAME_ILLEGAL")
        self.assertIn("YYYY-MM-DD", payload["errors"][0]["message"])

    def test_archive_directory_file_names_are_checked(self):
        # 目录归档逐个并入去向目录；`流水.png` 落在专题文件夹根目录同样不合规。
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/李四账户截图",
                    target=TOPIC_FOLDER,
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        payload = self.assert_plan_error(decisions, "NAME_ILLEGAL")
        self.assertIn("流水.png", payload["errors"][0]["file"])

    def test_source_duplicate(self):
        decisions = self.decisions(
            [
                item(SESSION_REL + "/思路.md", disposal=DRAFT),
                item(SESSION_REL + "/思路.md", disposal=DRAFT),
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "SOURCE_DUPLICATE")

    def test_topic_invalid_folder_missing(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic={"id": "A001", "theme": "x", "folder": "研判/01-专题研判/A001-不存在"},
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TOPIC_INVALID")

    def test_topic_invalid_not_under_topic_directories(self):
        os.makedirs(
            project_path(self.root, MATERIAL_DIR + "/A001-越界"), exist_ok=True
        )
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic={"id": "A001", "theme": "x", "folder": MATERIAL_DIR + "/A001-越界"},
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TOPIC_INVALID")

    def test_topic_invalid_id_prefix_mismatch(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic={"id": "A001", "theme": "x", "folder": OTHER_TOPIC_FOLDER},
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TOPIC_INVALID")

    def test_draft_item_with_target_is_shape_invalid(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", target=TOPIC_FOLDER, disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "ITEM_SHAPE_INVALID")

    def test_delete_item_with_become_is_shape_invalid(self):
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/思路.md",
                    become="2026-11-29-思路.md",
                    disposal=DELETE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "ITEM_SHAPE_INVALID")

    def test_material_suspect_deleted_is_error(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/旧流水.xlsx", disposal=DELETE)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "MATERIAL_SUSPECT")

    def archive_directory_decision(self, relative, target=TOPIC_FOLDER, become=None):
        return self.decisions(
            [item(relative, target=target, become=become, disposal=ARCHIVE)],
            topic=TOPIC,
            summary=SUMMARY,
        )

    def test_directory_archive_with_nested_subdirectory_is_shape_invalid(self):
        os.makedirs(project_path(self.root, SESSION_REL + "/嵌套/sub"), exist_ok=True)
        write_text(
            project_path(self.root, SESSION_REL + "/嵌套/sub/1.png"), "1\n"
        )
        payload = self.assert_plan_error(
            self.archive_directory_decision(SESSION_REL + "/嵌套"),
            "ITEM_SHAPE_INVALID",
        )
        self.assertTrue(
            any(
                "只支持单层文件" in finding["message"]
                and "sub" in finding["message"]
                for finding in payload["errors"]
            ),
            msg=payload["errors"],
        )

    def test_empty_directory_archive_is_shape_invalid(self):
        os.makedirs(project_path(self.root, SESSION_REL + "/空目录"), exist_ok=True)
        payload = self.assert_plan_error(
            self.archive_directory_decision(SESSION_REL + "/空目录"),
            "ITEM_SHAPE_INVALID",
        )
        self.assertTrue(
            any("目录为空" in finding["message"] for finding in payload["errors"]),
            msg=payload["errors"],
        )

    def test_directory_archive_with_become_is_shape_invalid(self):
        payload = self.assert_plan_error(
            self.archive_directory_decision(
                SESSION_REL + "/李四账户截图", become="2026-11-29-截图"
            ),
            "ITEM_SHAPE_INVALID",
        )
        self.assertTrue(
            any("目录归档不能指定成为" in finding["message"] for finding in payload["errors"]),
            msg=payload["errors"],
        )

    def test_directory_archive_with_material_file_is_material_suspect(self):
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/明细.xlsx"), "x\n"
        )
        payload = self.assert_plan_error(
            self.archive_directory_decision(SESSION_REL + "/李四账户截图"),
            "MATERIAL_SUSPECT",
        )
        self.assertTrue(
            any(
                "明细.xlsx" in finding["message"]
                and "目录不能整体归档" in finding["message"]
                for finding in payload["errors"]
            ),
            msg=payload["errors"],
        )

    def test_directory_delete_with_nested_material_file_is_material_suspect(self):
        write_text(
            project_path(self.root, SESSION_REL + "/嵌套/sub/明细.xlsx"), "x\n"
        )
        decisions = self.decisions(
            [item(SESSION_REL + "/嵌套", disposal=DELETE)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        payload = self.assert_plan_error(decisions, "MATERIAL_SUSPECT")
        self.assertTrue(
            any("目录不能整体删除" in finding["message"] for finding in payload["errors"]),
            msg=payload["errors"],
        )

    def test_directory_delete_with_material_file_is_material_suspect(self):
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/明细.xlsx"), "x\n"
        )
        decisions = self.decisions(
            [item(SESSION_REL + "/李四账户截图", disposal=DELETE)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        payload = self.assert_plan_error(decisions, "MATERIAL_SUSPECT")
        self.assertTrue(
            any("目录不能整体删除" in finding["message"] for finding in payload["errors"]),
            msg=payload["errors"],
        )

    def test_source_absolute_path_outside(self):
        absolute = project_path(self.root, SESSION_REL + "/思路.md")
        decisions = self.decisions(
            [item(absolute, disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "PATH_OUTSIDE")

    @unittest.skipUnless(os.name == "nt", "盘符相对路径仅 Windows 语义")
    def test_source_drive_relative_path_outside(self):
        decisions = self.decisions(
            [item("C:outside.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "PATH_OUTSIDE")


class PlanOutputTest(CloseoutTestBase):
    def _full_decisions(self):
        return self.decisions(
            [
                item(
                    SESSION_REL + "/第一轮分析.md",
                    target=TOPIC_FOLDER,
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                ),
                item(
                    SESSION_REL + "/李四账户截图",
                    target=TOPIC_FOLDER + "/图表",
                    become=None,
                    disposal=ARCHIVE,
                ),
                item(SESSION_REL + "/旧流水.xlsx", disposal=DRAFT),
                item(SESSION_REL + "/思路.md", disposal=DELETE),
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )

    def test_checklist_offers_create_topic_option_without_topic(self):
        # FR-027 / R2-1：无同名 A 专题时，清单必须给出「先立 A」选项。
        decisions = self.decisions(
            [
                item(SESSION_REL + "/思路.md", disposal=DRAFT),
                item(SESSION_REL + "/第一轮分析.md", disposal=DRAFT),
            ],
            topic=None,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertIn("先立 A", payload["checklist_markdown"])
        self.assertTrue(
            any(w.startswith("NO_TOPIC_OPTIONS：") for w in payload["warnings"]),
            msg=payload["warnings"],
        )

    def test_checklist_offers_create_topic_option_when_same_name_a_missing(self):
        os.remove(project_path(self.root, TOPIC_FILE))
        decisions = self.decisions(
            [item(SESSION_REL + "/第一轮分析.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertIn("先立 A", payload["checklist_markdown"])

    def test_checklist_omits_create_topic_option_when_topic_ready(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertNotIn("先立 A", payload["checklist_markdown"])
        self.assertFalse(
            any(w.startswith("NO_TOPIC_OPTIONS：") for w in payload["warnings"]),
            msg=payload["warnings"],
        )

    def test_manifest_shape(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        status, payload = self.call_plan(self._full_decisions())
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(True, payload["ok"])
        self.assertEqual([], payload["errors"])
        manifest = payload["manifest"]
        # data-model §6.1/§6.2：字段集合固定，summary 与 ledger 是契约的一部分。
        self.assertEqual(
            {
                "version",
                "date",
                "session",
                "topic",
                "summary",
                "items",
                "confirm_delete",
                "ledger",
                "snapshot",
            },
            set(manifest),
        )
        self.assertEqual(1, manifest["version"])
        self.assertEqual(BASE_TEXT, manifest["date"])
        self.assertEqual(SESSION, manifest["session"])
        self.assertEqual(TOPIC, manifest["topic"])
        self.assertEqual(SUMMARY, manifest["summary"])
        self.assertEqual([], manifest["ledger"])
        self.assertEqual([], manifest["confirm_delete"])
        self.assertEqual(4, len(manifest["items"]))
        self.assertEqual(
            [
                SESSION_REL + "/第一轮分析.md",
                SESSION_REL + "/李四账户截图",
                SESSION_REL + "/旧流水.xlsx",
                SESSION_REL + "/思路.md",
            ],
            [entry["source"] for entry in manifest["items"]],
        )
        self.assertEqual(
            [ARCHIVE, ARCHIVE, DRAFT, DELETE],
            [entry["disposal"] for entry in manifest["items"]],
        )
        self.assertIsNone(manifest["items"][1]["become"])
        self.assertIsNone(manifest["items"][2]["target"])
        self.assertIsNone(manifest["items"][2]["become"])

    def test_snapshot_hashes_file_and_directory(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        status, payload = self.call_plan(self._full_decisions())
        self.assertEqual(0, status, msg=payload)
        snapshot = payload["manifest"]["snapshot"]
        self.assertEqual(
            [
                SESSION_REL + "/思路.md",
                SESSION_REL + "/旧流水.xlsx",
                SESSION_REL + "/李四账户截图",
                SESSION_REL + "/第一轮分析.md",
            ],
            [entry["path"] for entry in snapshot],
        )
        by_path = {entry["path"]: entry for entry in snapshot}
        expected = hashlib.sha256("分析\n".encode("utf-8")).hexdigest()
        self.assertEqual(
            expected, by_path[SESSION_REL + "/第一轮分析.md"]["sha256"]
        )
        for entry in snapshot:
            self.assertRegex(entry["sha256"], r"^[0-9a-f]{64}$")
        # 文件条目没有 files；目录条目的 files 是目录内文件相对路径 + sha256。
        self.assertNotIn("files", by_path[SESSION_REL + "/第一轮分析.md"])
        self.assertEqual(
            [
                {
                    "path": "流水.png",
                    "sha256": hashlib.sha256("png\n".encode("utf-8")).hexdigest(),
                }
            ],
            by_path[SESSION_REL + "/李四账户截图"]["files"],
        )

    def test_directory_archive_snapshot_lists_sorted_files(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/2026-11-29-流水.png"),
            "png2\n",
        )
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/李四账户截图",
                    target=TOPIC_FOLDER + "/图表",
                    become=None,
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        entry = payload["manifest"]["snapshot"][0]
        self.assertEqual(entry["path"], SESSION_REL + "/李四账户截图")
        self.assertEqual(
            [
                "2026-11-29-流水.png",
                "流水.png",
            ],
            [item_entry["path"] for item_entry in entry["files"]],
        )
        self.assertEqual(
            [
                hashlib.sha256("png2\n".encode("utf-8")).hexdigest(),
                hashlib.sha256("png\n".encode("utf-8")).hexdigest(),
            ],
            [item_entry["sha256"] for item_entry in entry["files"]],
        )
        self.assertRegex(entry["sha256"], r"^[0-9a-f]{64}$")

    def test_checklist_markdown(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        status, payload = self.call_plan(self._full_decisions())
        self.assertEqual(0, status, msg=payload)
        markdown = payload["checklist_markdown"]
        self.assertIn("| 文件 | 去向 | 成为 | 处置 |", markdown)
        self.assertIn("处理 4 项（归档 2 / 留草稿 1 / 删除 1）", markdown)
        self.assertIn("删除需单独确认", markdown)
        self.assertIn("疑似原始材料", markdown)

    def test_plan_is_zero_write(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        before = tree_snapshot(self.root)
        status, payload = self.call_plan(self._full_decisions())
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(before, tree_snapshot(self.root))

    def test_directory_archive_with_null_become_is_ok(self):
        # 目录内文件名须合专题产物命名（F1 在 plan 阶段按校验器同一规则预检）。
        write_text(
            project_path(self.root, SESSION_REL + "/归档稿/2026-11-29-附件.md"), "附件\n"
        )
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/归档稿",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertIsNone(payload["manifest"]["items"][0]["become"])

    def test_draft_mode_without_decisions(self):
        before = tree_snapshot(self.root)
        status, payload = self.call_plan(None)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(True, payload["ok"])
        self.assertIsNone(payload["manifest"]["topic"])
        self.assertEqual(
            [
                SESSION_REL + "/思路.md",
                SESSION_REL + "/旧流水.xlsx",
                SESSION_REL + "/李四账户截图/流水.png",
                SESSION_REL + "/第一轮分析.md",
            ],
            [entry["source"] for entry in payload["manifest"]["items"]],
        )
        for entry in payload["manifest"]["items"]:
            self.assertEqual(DRAFT, entry["disposal"])
            self.assertIsNone(entry["target"])
            self.assertIsNone(entry["become"])
        for warning in payload["warnings"]:
            self.assertIsInstance(warning, str)
        self.assertTrue(
            any(w.startswith("SUMMARY_MISSING：") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertTrue(
            any(w.startswith("MATERIAL_SUSPECT：") for w in payload["warnings"]),
            msg=payload["warnings"],
        )
        self.assertEqual(before, tree_snapshot(self.root))

    def test_windows_separators_are_normalized(self):
        decisions = self.decisions(
            [
                item(
                    "00-工作区\\" + SESSION + "\\第一轮分析.md",
                    target=TOPIC_FOLDER.replace("/", "\\"),
                    become="2026-11-29-第一轮分析.md",
                    disposal=ARCHIVE,
                )
            ],
            topic={"id": "A001", "theme": "张三资金去向", "folder": TOPIC_FOLDER.replace("/", "\\")},
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        entry = payload["manifest"]["items"][0]
        self.assertEqual(SESSION_REL + "/第一轮分析.md", entry["source"])
        self.assertEqual(TOPIC_FOLDER, entry["target"])
        self.assertEqual(TOPIC_FOLDER, payload["manifest"]["topic"]["folder"])
        self.assertEqual(
            SESSION_REL + "/第一轮分析.md",
            payload["manifest"]["snapshot"][0]["path"],
        )

    def test_target_duplicate_null_become_different_basenames_is_ok(self):
        write_text(
            project_path(self.root, SESSION_REL + "/截图A/2026-11-29-流水.md"), "a\n"
        )
        write_text(
            project_path(self.root, SESSION_REL + "/截图B/2026-11-29-流水2.md"), "b\n"
        )
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/截图A",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                ),
                item(
                    SESSION_REL + "/截图B",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                ),
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)

    def test_target_duplicate_null_become_same_basename(self):
        write_text(
            project_path(self.root, SESSION_REL + "/甲/图表/2026-11-29-流水.md"), "a\n"
        )
        write_text(
            project_path(self.root, SESSION_REL + "/乙/图表/2026-11-29-流水.md"), "b\n"
        )
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/甲/图表",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                ),
                item(
                    SESSION_REL + "/乙/图表",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                ),
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        self.assert_plan_error(decisions, "TARGET_DUPLICATE")

    def test_directory_hash_is_stable_and_order_independent(self):
        # 目录归档只支持单层文件；哈希仍须与 walk 顺序无关。
        write_text(
            project_path(self.root, SESSION_REL + "/截图集/2026-11-29-1.md"), "1\n"
        )
        write_text(
            project_path(self.root, SESSION_REL + "/截图集/2026-11-29-2.md"), "2\n"
        )
        decisions = self.decisions(
            [
                item(
                    SESSION_REL + "/截图集",
                    target=TOPIC_FOLDER,
                    become=None,
                    disposal=ARCHIVE,
                )
            ],
            topic=TOPIC,
            summary=SUMMARY,
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        first = payload["manifest"]["snapshot"][0]["sha256"]

        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(first, payload["manifest"]["snapshot"][0]["sha256"])

        real_walk = os.walk

        def reversed_walk(top, *args, **kwargs):
            entries = list(real_walk(top, *args, **kwargs))
            entries.reverse()
            return iter(
                [
                    (dirpath, list(reversed(dirnames)), list(reversed(filenames)))
                    for dirpath, dirnames, filenames in entries
                ]
            )

        with mock.patch.object(closeout.os, "walk", side_effect=reversed_walk):
            status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(first, payload["manifest"]["snapshot"][0]["sha256"])

    def test_cli_plan_json(self):
        decisions = self.decisions(
            [item(SESSION_REL + "/思路.md", disposal=DRAFT)],
            topic=TOPIC,
            summary=SUMMARY,
        )
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = closeout.main(
                [
                    "plan",
                    "--root",
                    self.root,
                    "--session",
                    SESSION,
                    "--decisions",
                    decisions,
                    "--date",
                    BASE_TEXT,
                    "--json",
                ]
            )
        self.assertEqual(0, status, msg=err.getvalue())
        payload = json.loads(out.getvalue())
        self.assertEqual(True, payload["ok"])
        self.assertEqual(SESSION, payload["manifest"]["session"])


LEDGER_FILES = {
    "A": validate_case.A_LEDGER,
    "L": validate_case.L_LEDGER,
    "E": validate_case.E_LEDGER,
    "T": validate_case.T_LEDGER,
}
LEDGER_HEADERS = {
    "A": validate_case.A_HEADER,
    "L": validate_case.L_HEADER,
    "E": validate_case.E_HEADER,
    "T": validate_case.T_HEADER,
}
STEP_NAMES = ["归位", "编号", "台账草稿", "A 速览与修订", "当日动态", "索引刷新与校验"]

DAILY_REL = "专案协同/01-每日动态/" + BASE_TEXT + "-每日动态.md"


class StepNamesTest(CloseoutTestBase):
    def test_step_names_follow_spec_fr031(self):
        # FR-031 的六个动作名是规范用词；done / pending / failed.step 直接给人看，
        # 不能与 spec 各叫一套（动作 5 写当日动态、动作 6 刷索引再校验）。
        self.assertEqual(
            (
                "归位",
                "编号",
                "台账草稿",
                "A 速览与修订",
                "当日动态",
                "索引刷新与校验",
            ),
            tuple(closeout.STEP_NAMES),
        )

INJECTION = "第一段\n- 会话文件夹：伪造会话\n## 收口 · 伪造标题"

TRACE_CONTENT = (
    "| 溯源项 | 内容 |\n"
    "|---|---|\n"
    "| 问题 / 假设 | 张三资金去向 |\n"
    "| 输入及用途 | 银行流水 |\n"
    "| 推理链 | 三层转账 |\n"
    "| 替代假设与排除理由 | 无 |\n"
    "| 结论 | 已确认结论一 |\n"
    "| 新线索 | 李四 |\n"
    "| 置信度 | 中 |\n"
    "| 反证 / 矛盾 | 无 |\n"
    "| 修订记录 | |\n"
)
A_FILE_TEXT = (
    "---\nid: A001\ntype: 研判\nstatus: 新发现\nsource:\n"
    "created_by: ai\nupdated: 2026-11-29\n---\n\n"
    "# A001-张三资金去向\n\n"
    "## 溯源块\n\n"
    "<!-- AUTO:BEGIN 研判溯源 -->\n"
    + TRACE_CONTENT
    + "<!-- AUTO:END 研判溯源 -->\n\n"
    "## 正文\n\n正文原文，不得改动。\n\n"
    "## 复核意见\n\n（复核人、复核时间与意见。）\n"
)


def ledger_row(header, id_column, id_value, **cells):
    return [
        id_value if column == id_column else cells.get(column, "")
        for column in header
    ]


def ledger_spec(key):
    for prefix, rel, header, id_column in validate_case.LEDGER_SPECS:
        if prefix == key:
            return rel, header, id_column
    raise AssertionError("未知台账：%s" % key)


class ApplyTestBase(CloseoutTestBase):
    """apply 用例共用：四本空台账 + 从 ``plan`` 真清单推进。"""

    def setUp(self):
        super().setUp()
        for key in ("A", "L", "E", "T"):
            self.write_ledger(key)

    def write_ledger(self, key, rows=()):
        rel, header, _id_column = ledger_spec(key)
        lines = [
            "| " + " | ".join(header) + " |",
            "|" + "|".join(["---"] * len(header)) + "|",
        ]
        for row in rows:
            lines.append("| " + " | ".join(row) + " |")
        write_text(project_path(self.root, rel), "\n".join(lines) + "\n")
        return rel

    def read_ledger_rows(self, key):
        rel, header, _id_column = ledger_spec(key)
        with io.open(project_path(self.root, rel), "r", encoding="utf-8", newline="") as handle:
            text = handle.read()
        return closeout.tables.require_table(text, header).rows

    def archive_item(self):
        return item(
            SESSION_REL + "/第一轮分析.md",
            target=TOPIC_FOLDER,
            become="2026-11-29-第一轮分析.md",
            disposal=ARCHIVE,
        )

    def draft_item(self):
        return item(SESSION_REL + "/旧流水.xlsx", disposal=DRAFT)

    def delete_item(self):
        return item(SESSION_REL + "/思路.md", disposal=DELETE)

    def make_manifest(self, items=None, ledger=_OMIT):
        if items is None:
            items = [self.archive_item()]
        path = self.decisions(items, topic=TOPIC, summary=SUMMARY, ledger=ledger)
        status, payload = self.call_plan(path)
        self.assertEqual(0, status, msg=payload)
        return payload["manifest"]

    def call_apply(self, manifest, steps=None, confirm=True, confirm_delete=None):
        args = SimpleNamespace(
            command="apply",
            root=self.root,
            manifest=os.path.join(self._tmp.name, "manifest.json"),
            confirm=confirm,
            confirm_delete=list(confirm_delete or []),
            date=BASE_TEXT,
            json=True,
        )
        return closeout.apply(self.root, manifest, args, steps=steps)

    @staticmethod
    def recorder(calls, name):
        def step(state):
            calls.append(name)
            return name

        return (name, step)

    @staticmethod
    def failing(name, code):
        def step(state):
            raise closeout.StepFailure(code, "注入失败")

        return (name, step)


class ApplyOrderTest(ApplyTestBase):
    def test_actions_run_in_order(self):
        calls = []
        manifest = self.make_manifest()
        steps = [
            self.recorder(calls, "归位"),
            self.recorder(calls, "编号"),
            self.recorder(calls, "台账草稿"),
        ]
        status, payload = self.call_apply(manifest, steps=steps)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(["归位", "编号", "台账草稿"], calls)
        self.assertEqual(True, payload["ok"])
        self.assertIsNone(payload["failed"])
        self.assertEqual(STEP_NAMES[3:], payload["pending"])

    def test_failure_stops_following_steps(self):
        calls = []
        manifest = self.make_manifest()
        steps = [
            self.recorder(calls, "归位"),
            self.failing("编号", "BOOM"),
            self.recorder(calls, "台账草稿"),
        ]
        status, payload = self.call_apply(manifest, steps=steps)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(["归位"], calls)
        self.assertEqual(False, payload["ok"])
        self.assertEqual("编号", payload["failed"]["step"])
        self.assertEqual("BOOM", payload["failed"]["code"])
        # 契约 §3.3：pending 含失败步本身，且取注入 steps 自身的名称。
        self.assertEqual(["编号", "台账草稿"], payload["pending"])
        self.assertEqual(["归位"], payload["done"])

    def test_failure_pending_uses_injected_step_names(self):
        calls = []
        manifest = self.make_manifest(items=[self.draft_item()])
        steps = [
            self.recorder(calls, "甲"),
            self.failing("乙", "BOOM"),
            self.recorder(calls, "丙"),
            self.recorder(calls, "丁"),
        ]
        status, payload = self.call_apply(manifest, steps=steps)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(["甲"], calls)
        self.assertEqual("乙", payload["failed"]["step"])
        self.assertEqual(["乙", "丙", "丁"], payload["pending"])

    def test_all_six_steps_reported_done(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case, "run", return_value=(0, {"ok": True})
        ):
            status, payload = self.call_apply(manifest)
        self.assertEqual(0, status, msg=payload)
        self.assertIsNone(payload["failed"])
        self.assertEqual(6, len(payload["done"]), msg=payload["done"])
        self.assertTrue(payload["done"][0].startswith("归位（"))
        self.assertTrue(payload["done"][1].startswith("编号（"))
        self.assertTrue(payload["done"][2].startswith("台账草稿（"))
        self.assertTrue(payload["done"][3].startswith("A 速览与修订（"))
        self.assertTrue(payload["done"][4].startswith("当日动态（"))
        self.assertEqual("索引刷新与校验（通过）", payload["done"][5])
        self.assertEqual([], payload["pending"])


class ApplyRelocationTest(ApplyTestBase):
    def test_archive_and_delete_side_effects(self):
        manifest = self.make_manifest(
            items=[self.archive_item(), self.delete_item(), self.draft_item()]
        )
        status, payload = self.call_apply(
            manifest,
            steps=closeout.STEPS[:3],
            confirm_delete=[SESSION_REL + "/思路.md"],
        )
        self.assertEqual(0, status, msg=payload)
        target = project_path(self.root, TOPIC_FOLDER + "/2026-11-29-第一轮分析.md")
        self.assertEqual(True, os.path.isfile(target))
        self.assertEqual(False, os.path.exists(project_path(self.root, SESSION_REL + "/第一轮分析.md")))
        self.assertEqual(False, os.path.exists(project_path(self.root, SESSION_REL + "/思路.md")))
        self.assertEqual(True, os.path.exists(project_path(self.root, SESSION_REL + "/旧流水.xlsx")))
        self.assertTrue(payload["done"][0].startswith("归位（2 项）"), msg=payload["done"])

    def test_target_exists_not_overwritten(self):
        target = project_path(self.root, TOPIC_FOLDER + "/2026-11-29-第一轮分析.md")
        write_text(target, "已有内容\n")
        manifest = self.make_manifest()
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("TARGET_EXISTS", payload["failed"]["code"])
        with io.open(target, "r", encoding="utf-8") as handle:
            self.assertEqual("已有内容\n", handle.read())
        self.assertEqual(
            True, os.path.exists(project_path(self.root, SESSION_REL + "/第一轮分析.md"))
        )

    def test_merge_into_revision_record_is_not_relocated(self):
        merged = self.archive_item()
        merged["become"] = "并入 A001 修订记录"
        manifest = self.make_manifest(items=[merged])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case, "run", return_value=(0, {"ok": True})
        ):
            status, payload = self.call_apply(manifest)
        self.assertEqual(0, status, msg=payload)
        self.assertTrue(payload["done"][0].startswith("归位（0 项）"), msg=payload["done"])
        self.assertEqual(True, os.path.exists(source))
        self.assertEqual(
            False,
            os.path.exists(
                os.path.join(
                    project_path(self.root, TOPIC_FOLDER), "并入 A001 修订记录"
                )
            ),
        )

    def test_material_target_forbidden(self):
        manifest = self.make_manifest()
        manifest["items"][0]["target"] = MATERIAL_DIR
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertIn("MATERIAL_TARGET_FORBIDDEN", self.codes(payload))
        self.assertEqual(before, tree_snapshot(self.root))

    def directory_archive_item(self, relative=SESSION_REL + "/李四账户截图"):
        return item(
            relative,
            target=TOPIC_FOLDER + "/图表",
            become=None,
            disposal=ARCHIVE,
        )

    def test_directory_archive_expands_into_target(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/2026-11-29-流水.png"),
            "png2\n",
        )
        manifest = self.make_manifest(items=[self.directory_archive_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)
        self.assertTrue(payload["done"][0].startswith("归位（1 项）"), msg=payload["done"])
        chart = TOPIC_FOLDER + "/图表"
        self.assertEqual(
            True, os.path.isfile(project_path(self.root, chart + "/2026-11-29-流水.png"))
        )
        self.assertEqual(True, os.path.isfile(project_path(self.root, chart + "/流水.png")))
        # 不落成非法五级目录。
        self.assertEqual(
            False,
            os.path.exists(project_path(self.root, chart + "/李四账户截图")),
        )
        self.assertEqual(
            False,
            os.path.exists(project_path(self.root, SESSION_REL + "/李四账户截图")),
        )

    def test_second_apply_with_directory_is_idempotent(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        manifest = self.make_manifest(
            items=[self.directory_archive_item()],
            ledger=[{"ledger": "E", "fields": {"证据名称": "转账截图"}}],
        )
        status, first = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=first)
        rows = self.read_ledger_rows("E")
        self.assertEqual(1, len(rows))

        status, second = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=second)
        self.assertIsNone(second["failed"])
        self.assertTrue(second["done"][0].startswith("归位（1 项）"), msg=second["done"])
        self.assertEqual("台账草稿（0 行）", second["done"][2])
        self.assertEqual(rows, self.read_ledger_rows("E"))

    def test_directory_archive_target_conflict_moves_nothing(self):
        chart = project_path(self.root, TOPIC_FOLDER + "/图表")
        os.makedirs(chart, exist_ok=True)
        write_text(os.path.join(chart, "流水.png"), "已有\n")
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/2026-11-29-流水.png"),
            "png2\n",
        )
        manifest = self.make_manifest(items=[self.directory_archive_item()])
        source_dir = project_path(self.root, SESSION_REL + "/李四账户截图")
        before_source = tree_snapshot(source_dir)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("TARGET_EXISTS", payload["failed"]["code"])
        # 一件都不搬：源目录原封不动，未冲突的那件也没进 target。
        self.assertEqual(before_source, tree_snapshot(source_dir))
        self.assertEqual(
            False, os.path.exists(os.path.join(chart, "2026-11-29-流水.png"))
        )
        with io.open(os.path.join(chart, "流水.png"), "r", encoding="utf-8") as handle:
            self.assertEqual("已有\n", handle.read())

    def test_directory_delete_without_material_is_executed(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        relative = SESSION_REL + "/李四账户截图"
        manifest = self.make_manifest(items=[item(relative, disposal=DELETE)])
        status, payload = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=[relative]
        )
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(False, os.path.exists(project_path(self.root, relative)))

    def relocate_missing_directory(self, manifest):
        """删掉目录 source（模拟已展开归档），返回其条目。"""
        entry = manifest["items"][0]
        source_dir = project_path(self.root, SESSION_REL + "/李四账户截图")
        os.remove(os.path.join(source_dir, "流水.png"))
        os.rmdir(source_dir)
        return entry

    def test_relocate_missing_directory_without_target_is_source_missing(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        manifest = self.make_manifest(items=[self.directory_archive_item()])
        entry = self.relocate_missing_directory(manifest)
        os.rmdir(project_path(self.root, TOPIC_FOLDER + "/图表"))
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {})
        self.assertEqual("SOURCE_MISSING", ctx.exception.code)

    def test_relocate_missing_directory_without_snapshot_evidence_is_target_exists(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        manifest = self.make_manifest(items=[self.directory_archive_item()])
        entry = self.relocate_missing_directory(manifest)
        # target 目录在，但快照没有任何 files 证据 ⇒ 不能视为已完成。
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {})
        self.assertEqual("TARGET_EXISTS", ctx.exception.code)
        # 快照有 files 但 target 文件哈希不符 ⇒ 同样报 TARGET_EXISTS。
        write_text(
            project_path(self.root, TOPIC_FOLDER + "/图表/流水.png"), "别的\n"
        )
        recorded = {
            "path": entry["source"],
            "sha256": "a" * 64,
            "files": [{"path": "流水.png", "sha256": "b" * 64}],
        }
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {entry["source"]: recorded})
        self.assertEqual("TARGET_EXISTS", ctx.exception.code)

    def test_relocate_missing_directory_with_empty_files_is_target_exists(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        manifest = self.make_manifest(items=[self.directory_archive_item()])
        entry = self.relocate_missing_directory(manifest)
        recorded = {
            "path": entry["source"],
            "sha256": "a" * 64,
            "files": [],
        }
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {entry["source"]: recorded})
        self.assertEqual("TARGET_EXISTS", ctx.exception.code)

    def test_directory_delete_with_nested_image_tree_is_executed(self):
        relative = SESSION_REL + "/嵌套"
        write_text(project_path(self.root, relative + "/sub/图.png"), "png\n")
        manifest = self.make_manifest(items=[item(relative, disposal=DELETE)])
        status, payload = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=[relative]
        )
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(False, os.path.exists(project_path(self.root, relative)))


class ApplySourceGuardTest(ApplyTestBase):
    def test_apply_rejects_dot_source_delete(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        manifest["items"][0]["source"] = "."
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=["."]
        )
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("SOURCE_INVALID", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))
        self.assertEqual(True, os.path.isdir(self.root))

    def test_apply_rejects_material_root_source(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        manifest["items"][0]["source"] = "材料"
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=["材料"]
        )
        self.assertEqual(2, status, msg=payload)
        self.assertIn("SOURCE_INVALID", self.codes(payload))
        self.assertEqual(before, tree_snapshot(self.root))
        self.assertEqual(True, os.path.isdir(project_path(self.root, MATERIAL_DIR)))

    def test_relocate_realpath_root_is_rejected(self):
        manifest = self.make_manifest()
        entry = manifest["items"][0]
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        root_real = os.path.realpath(self.root)
        with mock.patch.object(
            closeout.os.path, "realpath", side_effect=lambda path: root_real
        ):
            with self.assertRaises(closeout.StepFailure) as ctx:
                closeout._relocate_item(self.root, entry, {})
        self.assertEqual("SOURCE_INVALID", ctx.exception.code)
        self.assertEqual(True, os.path.exists(source))

    def test_relocate_real_symlink_to_root_is_rejected(self):
        # 上一条用 mock 证明判据走 realpath；这一条用真链接证明场景可达（Minor⑥）。
        manifest = self.make_manifest()
        entry = manifest["items"][0]
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        os.remove(source)
        try:
            os.symlink(self.root, source, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest("本机无法创建符号链接：%s: %s" % (type(exc).__name__, exc))
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {})
        self.assertEqual("SOURCE_INVALID", ctx.exception.code)
        self.assertEqual(True, os.path.islink(source))


class RelocateFailureCodeTest(ApplyTestBase):
    """动作 1 的 MOVE_FAILED / DELETE_FAILED 失败码（评审 Minor⑧）。"""

    def test_archive_move_error_is_move_failed(self):
        manifest = self.make_manifest()
        entry = manifest["items"][0]
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        with mock.patch.object(closeout.os, "replace", side_effect=OSError("目标被锁")):
            with self.assertRaises(closeout.StepFailure) as ctx:
                closeout._relocate_item(self.root, entry, {})
        self.assertEqual("MOVE_FAILED", ctx.exception.code)
        self.assertEqual(True, os.path.exists(source))

    def test_delete_error_is_delete_failed(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        entry = manifest["items"][0]
        source = project_path(self.root, SESSION_REL + "/思路.md")
        with mock.patch.object(closeout.os, "remove", side_effect=OSError("目标被锁")):
            with self.assertRaises(closeout.StepFailure) as ctx:
                closeout._relocate_item(self.root, entry, {})
        self.assertEqual("DELETE_FAILED", ctx.exception.code)
        self.assertEqual(True, os.path.exists(source))


class CloseoutDailyFailureTest(ApplyTestBase):
    """动作 5 的 DAILY_FILE_INVALID / DAILY_TEMPLATE_MISSING（评审 Minor⑧）。"""

    def _state(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        return {"root": self.root, "manifest": manifest}

    def _daily_path(self):
        return project_path(
            self.root,
            closeout.DAILY_DIR + "/" + BASE_TEXT + "-每日动态.md",
        )

    def test_unreadable_daily_file_is_daily_file_invalid(self):
        state = self._state()
        path = self._daily_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(b"\xff\xfe\x00")
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._step_closeout(state)
        self.assertEqual("DAILY_FILE_INVALID", ctx.exception.code)
        self.assertIn("无法读取每日动态", ctx.exception.message)

    def test_missing_daily_template_is_reported(self):
        state = self._state()
        with mock.patch.object(
            closeout, "SKILL_ROOT", os.path.join(self.root, "不存在的技能目录")
        ):
            with self.assertRaises(closeout.StepFailure) as ctx:
                closeout._step_closeout(state)
        self.assertEqual("DAILY_TEMPLATE_MISSING", ctx.exception.code)

    def test_daily_write_error_is_daily_file_invalid(self):
        state = self._state()
        with mock.patch.object(
            closeout.fsops, "atomic_write", side_effect=OSError("磁盘已满")
        ):
            with self.assertRaises(closeout.StepFailure) as ctx:
                closeout._step_closeout(state)
        self.assertEqual("DAILY_FILE_INVALID", ctx.exception.code)
        self.assertIn("写入失败", ctx.exception.message)


class ApplySafetyTest(ApplyTestBase):
    def test_target_traversal_rejected_zero_write(self):
        manifest = self.make_manifest()
        manifest["items"][0]["target"] = "../x"
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertIn("PATH_OUTSIDE", self.codes(payload))
        self.assertEqual(before, tree_snapshot(self.root))

    def test_become_traversal_rejected_zero_write(self):
        manifest = self.make_manifest()
        manifest["items"][0]["become"] = "sub/x.md"
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertIn("BECOME_INVALID", self.codes(payload))
        self.assertEqual(before, tree_snapshot(self.root))

    def test_name_illegal_rejected_at_recheck_zero_write(self):
        # 手工改过 manifest 的「成为」也必须在结构复检（零写入）拦下，而非走到第六步。
        manifest = self.make_manifest()
        manifest["items"][0]["become"] = "分析稿.md"
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("清单复检", payload["failed"]["step"])
        self.assertEqual("NAME_ILLEGAL", payload["failed"]["code"])
        self.assertEqual([], payload["done"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_broken_ledger_header_stops_before_ledger_draft(self):
        manifest = self.make_manifest(
            items=[self.archive_item()],
            ledger=[{"ledger": "A", "fields": {"主题/问题": "李四资金流向"}}],
        )
        rel, _header, _id_column = ledger_spec("A")
        broken = "| 坏表头 |\n|---|\n"
        write_text(project_path(self.root, rel), broken)
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("编号", payload["failed"]["step"])
        self.assertEqual("LEDGER_ROW_INVALID", payload["failed"]["code"])
        self.assertEqual(STEP_NAMES[1:], payload["pending"])
        with io.open(project_path(self.root, rel), "r", encoding="utf-8", newline="") as handle:
            self.assertEqual(broken, handle.read())


class ApplyPrecheckTest(ApplyTestBase):
    def test_not_confirmed_zero_write(self):
        manifest = self.make_manifest()
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3], confirm=False)
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("NOT_CONFIRMED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_manifest_version_mismatch_zero_write(self):
        manifest = self.make_manifest()
        manifest["version"] = 2
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("MANIFEST_VERSION", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_delete_not_confirmed_zero_write(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm=True, confirm_delete=[]
        )
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("DELETE_NOT_CONFIRMED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_confirm_delete_from_manifest_union_is_accepted(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        manifest["confirm_delete"] = [SESSION_REL + "/思路.md"]
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(
            False, os.path.exists(project_path(self.root, SESSION_REL + "/思路.md"))
        )


class LedgerPlanTest(ApplyTestBase):
    def ledger_decision(self, key, **fields):
        return {"ledger": key, "fields": fields}

    def test_plan_carries_resolved_ledger_rows(self):
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision("A", 日期=BASE_TEXT, **{"主题/问题": "李四资金去向"}),
                self.ledger_decision("L", 线索内容="李四有第二账户"),
            ],
        )
        rows = manifest["ledger"]
        self.assertEqual(["A", "L"], [row["ledger"] for row in rows])
        self.assertEqual("新发现", rows[0]["fields"]["状态"])
        self.assertEqual("待核查", rows[1]["fields"]["状态"])

    def test_plan_allows_explicit_draft_status(self):
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision("A", 状态="分析中", **{"主题/问题": "x"}),
                self.ledger_decision("E", 状态="草稿", 证据名称="转账截图"),
                self.ledger_decision("T", 状态="待办", 任务="核李四身份"),
            ],
        )
        self.assertEqual(
            ["分析中", "草稿", "待办"],
            [row["fields"]["状态"] for row in manifest["ledger"]],
        )

    def test_plan_accepts_people_ledger_draft(self):
        # 2026-11-30 用户裁定：涉案/关系人一律先入 P 草稿；身份与角色只引原文。
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision(
                    "P",
                    姓名="李四",
                    身份="涉案人员（待定）",
                    **{
                        "角色/层级": "平台财务（原话）",
                        "关联L/E": "L001",
                        "备注": "身份证 430000000000000000；未实名核验",
                    }
                )
            ],
        )
        rows = manifest["ledger"]
        self.assertEqual(["P"], [row["ledger"] for row in rows])
        self.assertEqual("待定", rows[0]["fields"]["状态"])
        self.assertEqual("李四", rows[0]["fields"]["姓名"])
        self.assertEqual("平台财务（原话）", rows[0]["fields"]["角色/层级"])

    def test_plan_accepts_org_ledger_draft(self):
        # 2026-11-30 探测 F1：O 组织架构也是控制面主数据，收口可写；O 无「状态」列。
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision(
                    "O", 名称="甲平台", 类型="平台", 备注="原文称「甲平台」"
                )
            ],
        )
        rows = manifest["ledger"]
        self.assertEqual(["O"], [row["ledger"] for row in rows])
        self.assertEqual("甲平台", rows[0]["fields"]["名称"])
        self.assertNotIn("状态", rows[0]["fields"])

    def test_plan_accepts_verification_ledger_draft(self):
        # 2026-11-30 探测 F4：核实结果（V）也是本次会话产物，收口可追加；V 无「状态」列，
        # 受控的是「结果」（证实/证伪/部分证实）。
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision(
                    "V",
                    **{
                        "日期": "2026-10-01",
                        "对应L": "L001",
                        "核实内容": "李四另有一张银行卡",
                        "结果": "部分证实",
                        "依据E": "E001",
                    }
                )
            ],
        )
        rows = manifest["ledger"]
        self.assertEqual(["V"], [row["ledger"] for row in rows])
        self.assertEqual("部分证实", rows[0]["fields"]["结果"])
        self.assertNotIn("状态", rows[0]["fields"])

    def test_plan_rejects_verification_result_outside_controlled_values(self):
        # 「已证实」不是印证结果受控取值（证实/证伪/部分证实），plan 阶段就拒收。
        decisions = self.decisions(
            [self.draft_item()],
            topic=TOPIC,
            summary=SUMMARY,
            ledger=[
                self.ledger_decision(
                    "V",
                    **{
                        "日期": "2026-10-01",
                        "对应L": "L001",
                        "核实内容": "李四另有一张银行卡",
                        "结果": "已证实",
                        "依据E": "E001",
                    }
                )
            ],
        )
        payload = self.assert_plan_error(decisions, "LEDGER_ROW_INVALID")
        self.assertIn("结果", payload["errors"][0]["message"])

    def test_plan_rejects_verification_without_evidence_ref(self):
        # 印证行必须同时挂 L 与 E（与校验器同一条前提）；缺了就不许写入。
        decisions = self.decisions(
            [self.draft_item()],
            topic=TOPIC,
            summary=SUMMARY,
            ledger=[
                self.ledger_decision(
                    "V",
                    **{
                        "日期": "2026-10-01",
                        "对应L": "L001",
                        "核实内容": "李四另有一张银行卡",
                        "结果": "部分证实",
                    }
                )
            ],
        )
        payload = self.assert_plan_error(decisions, "LEDGER_ROW_INVALID")
        self.assertIn("依据E", payload["errors"][0]["message"])

    def test_plan_rejects_duplicate_person_with_partial_fields(self):
        # 规则要求「只补缺字段」，但工具只能整行幂等：同名不同字段必须拒绝，不许新建重复行。
        rel, header, id_column = ledger_spec("P")
        self.write_ledger(
            "P",
            [
                ledger_row(
                    header,
                    id_column,
                    "P001",
                    姓名="李四",
                    身份="涉案人员（待定）",
                    **{"角色/层级": "平台财务", "状态": "待定"}
                )
            ],
        )
        decisions = self.decisions(
            [self.draft_item()],
            topic=TOPIC,
            summary=SUMMARY,
            ledger=[self.ledger_decision("P", 姓名="李四", 状态="待定")],
        )
        payload = self.assert_plan_error(decisions, "LEDGER_ROW_DUPLICATE")
        self.assertIn("P001", payload["errors"][0]["message"])

    def test_plan_allows_same_name_with_different_unit(self):
        # 同名不同人：两边都填了单位且不同 ⇒ 允许另建一行。
        rel, header, id_column = ledger_spec("P")
        self.write_ledger(
            "P",
            [
                ledger_row(
                    header,
                    id_column,
                    "P001",
                    姓名="李四",
                    身份="涉案人员（待定）",
                    **{"单位/组织": "甲公司"},
                    状态="待定",
                )
            ],
        )
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[
                self.ledger_decision(
                    "P",
                    姓名="李四",
                    身份="涉案人员（待定）",
                    **{"单位/组织": "乙公司"},
                    状态="待定"
                )
            ],
        )
        self.assertEqual("乙公司", manifest["ledger"][0]["fields"]["单位/组织"])

    def test_plan_draft_mode_has_empty_ledger(self):
        status, payload = self.call_plan(None)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual([], payload["manifest"]["ledger"])

    def test_plan_rejects_uncontrolled_status(self):
        for key, status_text in (
            ("A", "已证实"),
            ("L", "核查中"),
            ("E", "已确认"),
            ("T", "已完成"),
            # 到案/在逃是办案人的事实认定，AI 只能入「待定」草稿。
            ("P", "在逃"),
        ):
            with self.subTest(key=key):
                decisions = self.decisions(
                    [self.draft_item()],
                    topic=TOPIC,
                    summary=SUMMARY,
                    ledger=[self.ledger_decision(key, 状态=status_text)],
                )
                self.assert_plan_error(decisions, "LEDGER_ROW_INVALID")

    def test_plan_rejects_invalid_ledger_entry(self):
        cases = [
            {"ledger": "M", "fields": {}},
            {"ledger": "A", "fields": {"不存在的列": "x"}},
            {"ledger": "A", "fields": {"A编号": "A009"}},
            {"ledger": "A", "fields": []},
            {"ledger": "Z", "fields": {}},
        ]
        for entry in cases:
            with self.subTest(entry=entry):
                decisions = self.decisions(
                    [self.draft_item()], topic=TOPIC, summary=SUMMARY, ledger=[entry]
                )
                self.assert_plan_error(decisions, "LEDGER_ROW_INVALID")


class LedgerApplyTest(ApplyTestBase):
    def ledger_decision(self, key, **fields):
        return {"ledger": key, "fields": fields}

    def test_apply_appends_rows_with_continuous_ids(self):
        rel_a, header_a, id_a = ledger_spec("A")
        self.write_ledger(
            "A", [ledger_row(header_a, id_a, "A001", 日期=BASE_TEXT, **{"主题/问题": "旧主题", "状态": "新发现"})]
        )
        manifest = self.make_manifest(
            items=[self.archive_item()],
            ledger=[
                self.ledger_decision("A", 日期=BASE_TEXT, **{"主题/问题": "李四资金流向"}),
                self.ledger_decision("A", 日期=BASE_TEXT, **{"主题/问题": "王五账户"}),
                self.ledger_decision("L", 线索内容="李四有第二账户"),
            ],
        )
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)

        rows_a = self.read_ledger_rows("A")
        self.assertEqual(["A001", "A002", "A003"], [row[id_a] for row in rows_a])
        self.assertEqual(["新发现", "新发现", "新发现"], [row["状态"] for row in rows_a])
        self.assertEqual(
            ["旧主题", "李四资金流向", "王五账户"],
            [row["主题/问题"] for row in rows_a],
        )
        rows_l = self.read_ledger_rows("L")
        self.assertEqual(["L001"], [row["L编号"] for row in rows_l])
        self.assertEqual(["待核查"], [row["状态"] for row in rows_l])

    def test_second_apply_is_idempotent(self):
        manifest = self.make_manifest(
            items=[self.archive_item(), self.delete_item()],
            ledger=[self.ledger_decision("E", 证据名称="转账截图")],
        )
        confirm_delete = [SESSION_REL + "/思路.md"]
        status, first = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=confirm_delete
        )
        self.assertEqual(0, status, msg=first)
        rows = self.read_ledger_rows("E")
        self.assertEqual(1, len(rows))

        status, second = self.call_apply(
            manifest, steps=closeout.STEPS[:3], confirm_delete=confirm_delete
        )
        self.assertEqual(0, status, msg=second)
        self.assertEqual(1, len(self.read_ledger_rows("E")))
        self.assertEqual(rows, self.read_ledger_rows("E"))
        self.assertTrue(second["done"][0].startswith("归位（2 项）"), msg=second["done"])
        self.assertEqual("台账草稿（0 行）", second["done"][2])

    def test_apply_appends_people_ledger_draft_rows(self):
        self.write_ledger("P")
        manifest = self.make_manifest(
            items=[self.archive_item()],
            ledger=[
                self.ledger_decision("P", 姓名="李四", 身份="涉案人员（待定）"),
                self.ledger_decision(
                    "P",
                    姓名="王五",
                    身份="涉案人员（待定）",
                    **{"角色/层级": "资金通道"},
                ),
            ],
        )
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)

        rows = self.read_ledger_rows("P")
        self.assertEqual(["P001", "P002"], [row["P编号"] for row in rows])
        self.assertEqual(["李四", "王五"], [row["姓名"] for row in rows])
        self.assertEqual(["待定", "待定"], [row["状态"] for row in rows])

        # 同一 manifest 重跑不重复建行（同一人只占一行）。
        status, second = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=second)
        self.assertEqual(rows, self.read_ledger_rows("P"))
        self.assertEqual("台账草稿（0 行）", second["done"][2])

    def test_apply_appends_org_ledger_row(self):
        self.write_ledger("O")
        manifest = self.make_manifest(
            items=[self.archive_item()],
            ledger=[self.ledger_decision("O", 名称="甲平台", 类型="平台")],
        )
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)

        rows = self.read_ledger_rows("O")
        self.assertEqual(1, len(rows))
        self.assertEqual("O001", rows[0]["O编号"])
        self.assertEqual("甲平台", rows[0]["名称"])

    def test_apply_appends_verification_ledger_row(self):
        self.write_ledger("V")
        manifest = self.make_manifest(
            items=[self.archive_item()],
            ledger=[
                self.ledger_decision(
                    "V",
                    **{
                        "日期": "2026-10-01",
                        "对应L": "L001",
                        "核实内容": "李四另有一张银行卡",
                        "结果": "部分证实",
                        "依据E": "E001",
                    }
                )
            ],
        )
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(0, status, msg=payload)

        rows = self.read_ledger_rows("V")
        self.assertEqual(1, len(rows))
        self.assertEqual("V001", rows[0]["V编号"])
        self.assertEqual("部分证实", rows[0]["结果"])

    def test_apply_recheck_rejects_duplicate_person_without_writing(self):
        # plan 之后台账被别人补了同一人：apply 复检必须零写入拒跑，不新建 P002。
        manifest = self.make_manifest(
            items=[self.draft_item()],
            ledger=[self.ledger_decision("P", 姓名="李四", 状态="待定")],
        )
        rel, header, id_column = ledger_spec("P")
        self.write_ledger(
            "P",
            [
                ledger_row(
                    header,
                    id_column,
                    "P001",
                    姓名="李四",
                    身份="涉案人员（待定）",
                    **{"角色/层级": "平台财务", "状态": "待定"}
                )
            ],
        )
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:3])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("清单复检", payload["failed"]["step"])
        self.assertEqual("LEDGER_ROW_DUPLICATE", payload["failed"]["code"])
        self.assertEqual(["P001"], [row["P编号"] for row in self.read_ledger_rows("P")])


class ApplyRevisionRecordTest(ApplyTestBase):
    """动作 4：只往 A 文件「研判溯源」块的「修订记录」追加，其余一字不动。"""

    def setUp(self):
        super().setUp()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)

    def read_topic_file(self):
        with io.open(
            project_path(self.root, TOPIC_FILE), "r", encoding="utf-8", newline=""
        ) as handle:
            return handle.read()

    def clone_manifest(self, manifest, **summary):
        clone = json.loads(json.dumps(manifest, ensure_ascii=False))
        clone["summary"] = summary
        return clone

    def test_appends_revision_and_changes_only_that_cell(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("A 速览与修订（修订记录 +1）", payload["done"][3])
        self.assertEqual(STEP_NAMES[4:], payload["pending"])

        text = self.read_topic_file()
        self.assertIn("| 修订记录 | 2026-11-29 追了 3 层资金 |", text)
        self.assertNotIn("## 速览", text)

        before = A_FILE_TEXT.splitlines()
        after = text.splitlines()
        self.assertEqual(len(before), len(after))
        changed = [
            index for index, (old, new) in enumerate(zip(before, after)) if old != new
        ]
        self.assertEqual(1, len(changed), msg=changed)
        self.assertEqual("| 修订记录 | |", before[changed[0]])
        self.assertEqual(
            "| 修订记录 | 2026-11-29 追了 3 层资金 |", after[changed[0]]
        )

    def test_second_apply_is_idempotent_and_multiple_entries_join_with_br(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        status, first = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=first)

        status, second = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=second)
        self.assertEqual("A 速览与修订（已完成）", second["done"][3])
        text = self.read_topic_file()
        self.assertEqual(1, text.count("2026-11-29 追了 3 层资金"))

        other = self.clone_manifest(manifest, did="第二轮核账", got="x")
        status, third = self.call_apply(other, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=third)
        self.assertEqual("A 速览与修订（修订记录 +1）", third["done"][3])
        text = self.read_topic_file()
        self.assertIn(
            "| 修订记录 | 2026-11-29 追了 3 层资金<br>2026-11-29 第二轮核账 |", text
        )

    def test_summary_falls_back_to_got_then_marker_and_sanitizes(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(
            self.clone_manifest(manifest, got="结论可用"), steps=closeout.STEPS[:4]
        )
        self.assertEqual(0, status, msg=payload)
        self.assertIn("| 修订记录 | 2026-11-29 结论可用 |", self.read_topic_file())

        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        status, payload = self.call_apply(
            self.clone_manifest(manifest, did="第一行\n第二行|列"),
            steps=closeout.STEPS[:4],
        )
        self.assertEqual(0, status, msg=payload)
        self.assertIn(
            "| 修订记录 | 2026-11-29 第一行 第二行／列 |", self.read_topic_file()
        )

        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        status, payload = self.call_apply(
            self.clone_manifest(manifest), steps=closeout.STEPS[:4]
        )
        self.assertEqual(0, status, msg=payload)
        self.assertIn(
            "| 修订记录 | 2026-11-29 SUMMARY_MISSING |", self.read_topic_file()
        )

    def test_summary_br_is_sanitized_so_one_revision_never_forges_many(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["summary"] = {"did": "第一段<br>第二段", "got": "x"}
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        text = self.read_topic_file()
        self.assertIn("| 修订记录 | 2026-11-29 第一段 第二段 |", text)
        self.assertEqual(0, text.count("<br>"))
        # 只数修订条目本身（frontmatter 的 updated 也含日期，不能整文计数）。
        self.assertEqual(1, text.count("2026-11-29 第一段 第二段"))

        status, second = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=second)
        self.assertEqual("A 速览与修订（已完成）", second["done"][3])
        text = self.read_topic_file()
        self.assertEqual(0, text.count("<br>"))
        self.assertEqual(1, text.count("2026-11-29 第一段 第二段"))

    def test_revision_idempotency_compares_whole_entries_not_substrings(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        longer = self.clone_manifest(manifest, did="追查资金")
        shorter = self.clone_manifest(manifest, did="追查")

        status, payload = self.call_apply(longer, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        status, payload = self.call_apply(shorter, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("A 速览与修订（修订记录 +1）", payload["done"][3])
        self.assertIn(
            "| 修订记录 | 2026-11-29 追查资金<br>2026-11-29 追查 |",
            self.read_topic_file(),
        )

        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        status, payload = self.call_apply(shorter, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        status, payload = self.call_apply(longer, steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("A 速览与修订（修订记录 +1）", payload["done"][3])
        self.assertIn(
            "| 修订记录 | 2026-11-29 追查<br>2026-11-29 追查资金 |",
            self.read_topic_file(),
        )

    def test_skips_without_topic(self):
        decisions = self.decisions(
            [self.draft_item()], topic=None, summary=SUMMARY
        )
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        before = self.read_topic_file()
        status, payload = self.call_apply(payload["manifest"], steps=closeout.STEPS[:4])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("A 速览与修订（跳过：无专题）", payload["done"][3])
        self.assertEqual(before, self.read_topic_file())

    def test_missing_a_file_fails_and_stops_before_closeout_sheet(self):
        os.remove(project_path(self.root, TOPIC_FILE))
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("A 速览与修订", payload["failed"]["step"])
        self.assertEqual("A_FILE_MISSING", payload["failed"]["code"])
        # 注入的 steps 只有前 5 个：pending 含失败步及其后各步。
        self.assertEqual(STEP_NAMES[3:5], payload["pending"])
        self.assertEqual(False, os.path.exists(project_path(self.root, DAILY_REL)))

    def test_invalid_a_file_without_trace_block(self):
        write_text(project_path(self.root, TOPIC_FILE), "# 没有溯源块\n")
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:4])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("A 速览与修订", payload["failed"]["step"])
        self.assertEqual("A_FILE_INVALID", payload["failed"]["code"])


class ApplyCloseoutSheetTest(ApplyTestBase):
    """动作 5：追加 `## 收口` 到当日每日动态，两行机器字段可解析、幂等。"""

    def setUp(self):
        super().setUp()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)

    def read_daily(self):
        with io.open(
            project_path(self.root, DAILY_REL), "r", encoding="utf-8", newline=""
        ) as handle:
            return handle.read()

    def test_closeout_block_has_five_questions_and_machine_lines(self):
        write_text(project_path(self.root, SESSION_REL + "/笔记.md"), "笔记\n")
        manifest = self.make_manifest(
            items=[
                self.archive_item(),
                self.draft_item(),
                item(SESSION_REL + "/笔记.md", disposal=DRAFT),
                self.delete_item(),
            ]
        )
        status, payload = self.call_apply(
            manifest,
            steps=closeout.STEPS[:5],
            confirm_delete=[SESSION_REL + "/思路.md"],
        )
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("当日动态（已追加）", payload["done"][4])
        self.assertEqual(["索引刷新与校验"], payload["pending"])

        text = self.read_daily()
        self.assertIn("## 收口 · 2026-11-29 张三资金去向", text)
        self.assertRegex(text, r"(?m)^- 会话文件夹：2026-11-29-张三资金分析$")
        self.assertRegex(text, r"(?m)^- 留草稿：2 条（旧流水\.xlsx、笔记\.md）$")
        self.assertIn("- 处理：归档 1 / 留草稿 2 / 删除 1", text)
        for heading in (
            "### 做了什么",
            "### 得到什么",
            "### 还缺什么",
            "### 要你拍板",
            "### 明天从哪接",
        ):
            self.assertIn(heading, text)
        self.assertIn("追了 3 层资金", text)
        self.assertIn("A001 结论（置信度中）", text)
        self.assertIn("- 3 月 5 日另 18 万去向未追", text)
        self.assertIn("- 是否就李四调一次话单", text)
        self.assertIn("先核李四身份", text)

    def test_hand_edited_path_form_session_counts_as_same(self):
        # 「已收口」判据必须与 digest 同一条：会话名取 basename。
        # 否则人把「会话文件夹」手写成带路径形式时，digest 说已收口，
        # closeout 却再追加一个块（#002-06：同一前提只写一处）。
        write_text(
            project_path(self.root, DAILY_REL),
            "# 每日动态\n\n## 收口 · 2026-11-29 手工\n\n"
            "- 会话文件夹：00-工作区/" + SESSION + "\n"
            "- 留草稿：0 条（）\n",
        )
        manifest = self.make_manifest(items=[])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("当日动态（已完成）", payload["done"][4])
        self.assertEqual(1, self.read_daily().count("- 会话文件夹："))

    def test_zero_drafts_and_empty_lists_render_none(self):
        manifest = self.make_manifest(items=[self.archive_item()])
        manifest["summary"] = {
            "did": "做了",
            "got": "得到",
            "missing": [],
            "decisions": [],
            "next": "接着",
        }
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        text = self.read_daily()
        self.assertIn("- 留草稿：0 条（）", text)
        self.assertIn("- 处理：归档 1 / 留草稿 0 / 删除 0", text)
        self.assertIn("### 还缺什么\n- 无", text)
        self.assertIn("### 要你拍板\n- 无", text)

    def test_creates_daily_file_from_template_when_missing(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        text = self.read_daily()
        self.assertTrue(text.startswith("---\nid: 2026-11-29-每日动态\n"), msg=text[:80])
        self.assertNotIn("{{日期}}", text)
        self.assertIn("## 今日工作", text)
        self.assertIn("## 收口 · 2026-11-29 张三资金去向", text)

    def test_appends_to_existing_daily_file(self):
        write_text(project_path(self.root, DAILY_REL), "旧内容\n")
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        text = self.read_daily()
        self.assertTrue(text.startswith("旧内容\n"), msg=text[:40])
        self.assertEqual(1, text.count("旧内容"))
        self.assertEqual(1, text.count("## 收口"))

    def test_second_apply_does_not_duplicate_block(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        status, first = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=first)
        status, second = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=second)
        self.assertEqual("当日动态（已完成）", second["done"][4])
        text = self.read_daily()
        self.assertEqual(1, text.count("## 收口"))
        self.assertEqual(1, text.count("- 会话文件夹：2026-11-29-张三资金分析"))

    def test_duplicate_detection_ignores_lines_outside_closeout_block(self):
        write_text(
            project_path(self.root, DAILY_REL),
            "## 今日工作\n\n- 会话文件夹：2026-11-29-张三资金分析\n",
        )
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("当日动态（已追加）", payload["done"][4])
        self.assertEqual(1, self.read_daily().count("## 收口"))

    def test_same_day_other_session_appends_second_block(self):
        write_text(
            project_path(self.root, DAILY_REL),
            "## 收口 · 2026-11-29 别的专题\n\n- 会话文件夹：别的会话\n",
        )
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("当日动态（已追加）", payload["done"][4])
        self.assertEqual(2, self.read_daily().count("## 收口"))

    def injected_manifest(self, field):
        manifest = self.make_manifest(items=[self.draft_item()])
        if field == "theme":
            manifest["topic"]["theme"] = INJECTION
        elif field in ("missing", "decisions"):
            manifest["summary"][field] = [INJECTION]
        else:
            manifest["summary"][field] = INJECTION
        return manifest

    def test_summary_fields_cannot_forge_machine_lines_or_headings(self):
        for field in ("did", "got", "next", "missing", "decisions", "theme"):
            with self.subTest(field=field):
                daily = project_path(self.root, DAILY_REL)
                if os.path.exists(daily):
                    os.remove(daily)
                manifest = self.injected_manifest(field)
                status, first = self.call_apply(manifest, steps=closeout.STEPS[:5])
                self.assertEqual(0, status, msg=first)
                status, second = self.call_apply(manifest, steps=closeout.STEPS[:5])
                self.assertEqual(0, status, msg=second)
                text = self.read_daily()
                self.assertEqual(
                    1,
                    len(
                        [
                            line
                            for line in text.splitlines()
                            if line.startswith("- 会话文件夹：")
                        ]
                    ),
                    msg=text,
                )
                # 只数行首标题；净化后的正文里可能残留子串。
                self.assertEqual(
                    1,
                    len(
                        [
                            line
                            for line in text.splitlines()
                            if line.startswith("## 收口")
                        ]
                    ),
                    msg=text,
                )
                self.assertEqual(
                    5,
                    len([line for line in text.splitlines() if line.startswith("### ")]),
                    msg=text,
                )

    def test_title_falls_back_to_session_without_topic(self):
        decisions = self.decisions([self.draft_item()], topic=None, summary=SUMMARY)
        status, payload = self.call_plan(decisions)
        self.assertEqual(0, status, msg=payload)
        status, payload = self.call_apply(payload["manifest"], steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        self.assertIn(
            "## 收口 · 2026-11-29 2026-11-29-张三资金分析", self.read_daily()
        )

    def test_null_summary_fails_closeout_sheet(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["summary"] = None
        # apply 前置复检会先以 SUMMARY_MISSING 拦下；动作 5 自身也必须 fail-closed。
        state = {"root": self.root, "manifest": manifest, "args": None}
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._step_closeout(state)
        self.assertEqual("SUMMARY_MISSING", ctx.exception.code)
        self.assertEqual(False, os.path.exists(project_path(self.root, DAILY_REL)))

        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("SUMMARY_MISSING", payload["failed"]["code"])
        self.assertEqual(False, os.path.exists(project_path(self.root, DAILY_REL)))


class ApplyCloseoutRenderGuardTest(ApplyTestBase):
    """M2 / M5：收口单的 session、date 单行化；``## 收口后补充`` 不算收口块。"""

    def setUp(self):
        super().setUp()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)

    def read_daily(self):
        with io.open(
            project_path(self.root, DAILY_REL), "r", encoding="utf-8", newline=""
        ) as handle:
            return handle.read()

    def test_session_injection_cannot_forge_machine_lines_or_headings(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["session"] = "真会话\n- 会话文件夹：伪造\n## 收口 · 伪造"
        state = {"root": self.root, "manifest": manifest, "args": None}
        closeout._step_closeout(state)
        text = self.read_daily()
        self.assertEqual(
            1,
            len(
                [
                    line
                    for line in text.splitlines()
                    if line.startswith("- 会话文件夹：")
                ]
            ),
            msg=text,
        )
        self.assertEqual(
            1,
            len([line for line in text.splitlines() if line.startswith("## 收口")]),
            msg=text,
        )

    def test_render_sanitizes_date_and_session(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["date"] = "2026-11-29\n伪造"
        manifest["session"] = "会话\n- 会话文件夹：伪造\n## 收口 · 伪造标题"
        text = closeout._render_closeout(manifest)
        lines = text.splitlines()
        self.assertEqual(
            1, len([line for line in lines if line.startswith("## 收口")]), msg=text
        )
        self.assertEqual(
            1,
            len([line for line in lines if line.startswith("- 会话文件夹：")]),
            msg=text,
        )

    def test_unicode_line_separators_are_sanitized(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["session"] = (
            "真会话 - 会话文件夹：伪造\u000b## 收口 · 伪造\u0085尾部"
        )
        manifest["date"] = "2026-11-29 伪造"
        text = closeout._render_closeout(manifest)
        lines = text.splitlines()
        self.assertEqual(
            1,
            len([line for line in lines if line.startswith("- 会话文件夹：")]),
            msg=text,
        )
        self.assertEqual(
            1, len([line for line in lines if line.startswith("## 收口")]), msg=text
        )

    def test_closeout_suffix_heading_is_not_a_closeout_block(self):
        text = "## 收口后补充\n\n- 会话文件夹：%s\n" % SESSION
        self.assertEqual(False, closeout._closeout_block_has_session(text, SESSION))
        write_text(project_path(self.root, DAILY_REL), text)
        manifest = self.make_manifest(items=[self.draft_item()])
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:5])
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("当日动态（已追加）", payload["done"][4])
        self.assertEqual(
            1,
            len(
                [
                    line
                    for line in self.read_daily().splitlines()
                    if line.startswith("## 收口 · ")
                ]
            ),
        )


class ApplySnapshotTest(ApplyTestBase):
    """T016 前置检查：manifest.snapshot 与当前磁盘逐 source 比对（裁定 1/2/3）。"""

    def test_changed_file_is_workspace_changed_zero_write(self):
        manifest = self.make_manifest()
        write_text(
            project_path(self.root, SESSION_REL + "/第一轮分析.md"), "分析被改了\n"
        )
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest)
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual("前置检查", payload["failed"]["step"])
        self.assertEqual([], payload["done"])
        self.assertEqual(STEP_NAMES, payload["pending"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_changed_directory_is_workspace_changed(self):
        manifest = self.make_manifest(
            items=[item(SESSION_REL + "/李四账户截图", disposal=DRAFT)]
        )
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/新文件.png"), "new\n"
        )
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_missing_draft_source_is_workspace_changed(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        os.remove(project_path(self.root, SESSION_REL + "/旧流水.xlsx"))
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_missing_archive_source_without_target_is_workspace_changed(self):
        manifest = self.make_manifest()
        os.remove(project_path(self.root, SESSION_REL + "/第一轮分析.md"))
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_missing_archive_source_with_matching_target_is_accepted(self):
        manifest = self.make_manifest()
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        target = project_path(self.root, TOPIC_FOLDER + "/2026-11-29-第一轮分析.md")
        os.replace(source, target)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(0, status, msg=payload)
        self.assertTrue(payload["done"][0].startswith("归位（1 项）"), msg=payload["done"])
        self.assertEqual(True, os.path.isfile(target))

    def test_missing_delete_source_is_accepted(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        os.remove(project_path(self.root, SESSION_REL + "/思路.md"))
        status, payload = self.call_apply(
            manifest,
            steps=closeout.STEPS[:1],
            confirm_delete=[SESSION_REL + "/思路.md"],
        )
        self.assertEqual(0, status, msg=payload)

    def test_missing_merged_archive_source_is_workspace_changed(self):
        merged = self.archive_item()
        merged["become"] = "并入 A001 修订记录"
        manifest = self.make_manifest(items=[merged])
        os.remove(project_path(self.root, SESSION_REL + "/第一轮分析.md"))
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])

    def test_structure_error_reported_before_snapshot_change(self):
        manifest = self.make_manifest()
        manifest["items"][0]["target"] = "../x"
        write_text(
            project_path(self.root, SESSION_REL + "/第一轮分析.md"), "分析被改了\n"
        )
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertIn("PATH_OUTSIDE", self.codes(payload))
        self.assertEqual("清单复检", payload["failed"]["step"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_manifest_without_snapshot_is_workspace_changed(self):
        manifest = self.make_manifest()
        del manifest["snapshot"]
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_snapshot_entry_without_hash_is_workspace_changed(self):
        manifest = self.make_manifest()
        manifest["snapshot"] = [
            {"path": manifest["snapshot"][0]["path"], "sha256": 1}
        ]
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])

    def test_snapshot_paths_with_windows_separators_are_normalized(self):
        manifest = self.make_manifest()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        for entry in manifest["snapshot"]:
            entry["path"] = entry["path"].replace("/", "\\")
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case, "run", return_value=(0, {"ok": True})
        ):
            status, first = self.call_apply(manifest)
        self.assertEqual(0, status, msg=first)
        # 同口径必须贯穿动作 1 的幂等判据：二次 apply 不得报 TARGET_EXISTS。
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case, "run", return_value=(0, {"ok": True})
        ):
            status, second = self.call_apply(manifest)
        self.assertEqual(0, status, msg=second)
        self.assertIsNone(second["failed"])
        self.assertEqual(
            ["A 速览与修订（已完成）", "当日动态（已完成）", "索引刷新与校验（通过）"],
            second["done"][3:],
        )

    def test_mixed_structure_error_wins_over_changed_hash(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        manifest = self.make_manifest(
            items=[
                self.archive_item(),
                item(
                    SESSION_REL + "/李四账户截图",
                    target=TOPIC_FOLDER + "/图表",
                    become=None,
                    disposal=ARCHIVE,
                ),
            ]
        )
        manifest["items"][1]["target"] = "../x"
        write_text(
            project_path(self.root, SESSION_REL + "/第一轮分析.md"), "分析被改了\n"
        )
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("清单复检", payload["failed"]["step"])
        self.assertEqual("PATH_OUTSIDE", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def directory_manifest(self):
        os.makedirs(project_path(self.root, TOPIC_FOLDER + "/图表"), exist_ok=True)
        return self.make_manifest(
            items=[
                item(
                    SESSION_REL + "/李四账户截图",
                    target=TOPIC_FOLDER + "/图表",
                    become=None,
                    disposal=ARCHIVE,
                )
            ]
        )

    def test_changed_directory_file_is_workspace_changed(self):
        manifest = self.directory_manifest()
        write_text(
            project_path(self.root, SESSION_REL + "/李四账户截图/流水.png"), "改了\n"
        )
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_missing_directory_source_with_changed_target_is_workspace_changed(self):
        manifest = self.directory_manifest()
        source_dir = project_path(self.root, SESSION_REL + "/李四账户截图")
        target_dir = project_path(self.root, TOPIC_FOLDER + "/图表")
        # 模拟目录已按新行为展开归档，但目标内容与快照不符。
        os.replace(
            os.path.join(source_dir, "流水.png"), os.path.join(target_dir, "流水.png")
        )
        os.rmdir(source_dir)
        write_text(os.path.join(target_dir, "流水.png"), "被改了\n")
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))

    def test_directory_snapshot_with_broken_files_is_workspace_changed(self):
        manifest = self.directory_manifest()
        cases = (
            "x",
            [{"path": "流水.png"}],
            [{"path": "", "sha256": "a" * 64}],
            [{"path": "../越界.png", "sha256": "a" * 64}],
            [{"path": 1, "sha256": "a" * 64}],
            ["流水.png"],
        )
        for files in cases:
            with self.subTest(files=files):
                clone = json.loads(json.dumps(manifest, ensure_ascii=False))
                clone["snapshot"][0]["files"] = files
                before = tree_snapshot(self.root)
                status, payload = self.call_apply(clone, steps=closeout.STEPS[:1])
                self.assertEqual(1, status, msg=payload)
                self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
                self.assertEqual(before, tree_snapshot(self.root))

    def test_directory_snapshot_with_backslash_file_path_is_workspace_changed(self):
        manifest = self.directory_manifest()
        for path in ("..\\x", "a\\..\\..\\x"):
            with self.subTest(path=path):
                clone = json.loads(json.dumps(manifest, ensure_ascii=False))
                clone["snapshot"][0]["files"] = [{"path": path, "sha256": "a" * 64}]
                before = tree_snapshot(self.root)
                status, payload = self.call_apply(clone, steps=closeout.STEPS[:1])
                self.assertEqual(1, status, msg=payload)
                self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
                self.assertEqual(before, tree_snapshot(self.root))

    def test_directory_snapshot_with_empty_files_is_workspace_changed(self):
        manifest = self.directory_manifest()
        source_dir = project_path(self.root, SESSION_REL + "/李四账户截图")
        target_dir = project_path(self.root, TOPIC_FOLDER + "/图表")
        # 模拟目录已展开归档，但快照 files 为空 ⇒ 无法确认已处理。
        os.replace(
            os.path.join(source_dir, "流水.png"), os.path.join(target_dir, "流水.png")
        )
        os.rmdir(source_dir)
        manifest["snapshot"][0]["files"] = []
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest, steps=closeout.STEPS[:1])
        self.assertEqual(1, status, msg=payload)
        self.assertEqual("WORKSPACE_CHANGED", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))


class ApplyIndexStepTest(ApplyTestBase):
    """动作 6：digest.run → validate_case.run（裁定 4/6）。"""

    def test_action_six_calls_digest_then_validate_with_manifest_date(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        calls = []

        def fake_digest(args):
            calls.append(("digest", args.root, args.date, getattr(args, "strict", "无")))
            return 0, {"ok": True}

        def fake_validate(args):
            calls.append(("validate", args.root, args.date, args.strict))
            return 0, {"ok": True, "errors": [], "warnings": [], "counts": {}}

        with mock.patch.object(
            closeout.digest, "run", side_effect=fake_digest
        ), mock.patch.object(closeout.validate_case, "run", side_effect=fake_validate):
            status, payload = self.call_apply(manifest)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual(["digest", "validate"], [call[0] for call in calls])
        self.assertEqual((self.root, BASE_TEXT, False), calls[0][1:])
        self.assertEqual((self.root, BASE_TEXT, False), calls[1][1:])
        self.assertEqual("索引刷新与校验（通过）", payload["done"][5])
        self.assertEqual([], payload["pending"])

    def test_validate_warning_exit_one_is_accepted(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case,
            "run",
            return_value=(1, {"ok": True, "errors": [], "warnings": [{}], "counts": {}}),
        ):
            status, payload = self.call_apply(manifest)
        self.assertEqual(0, status, msg=payload)
        self.assertEqual("索引刷新与校验（通过）", payload["done"][5])

    def test_digest_failure_stops_with_index_failed(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        called = []

        def fake_digest(args):
            called.append("digest")
            return 2, {
                "ok": False,
                "errors": [
                    {
                        "code": "FILE_MISSING",
                        "file": "专案协同/00-协同台账.md",
                        "line": 0,
                        "message": "缺少看板数据源",
                    }
                ],
            }

        def fake_validate(args):
            called.append("validate")
            return 0, {"ok": True}

        with mock.patch.object(
            closeout.digest, "run", side_effect=fake_digest
        ), mock.patch.object(closeout.validate_case, "run", side_effect=fake_validate):
            status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(["digest"], called)
        self.assertEqual("索引刷新与校验", payload["failed"]["step"])
        self.assertEqual("INDEX_FAILED", payload["failed"]["code"])
        self.assertIn("FILE_MISSING", payload["failed"]["message"])
        self.assertEqual(5, len(payload["done"]))
        self.assertEqual(["索引刷新与校验"], payload["pending"])

    def test_validate_error_stops_with_validate_failed(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        with mock.patch.object(
            closeout.digest, "run", return_value=(0, {"ok": True})
        ), mock.patch.object(
            closeout.validate_case,
            "run",
            return_value=(
                2,
                {
                    "ok": False,
                    "errors": [
                        {
                            "code": "LEDGER_HEADER",
                            "file": "专案协同/04-线索流转/00-线索台账.md",
                            "line": 1,
                            "message": "表头不合法",
                        }
                    ],
                    "warnings": [],
                    "counts": {},
                },
            ),
        ):
            status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("VALIDATE_FAILED", payload["failed"]["code"])
        self.assertEqual("索引刷新与校验", payload["failed"]["step"])
        self.assertEqual(5, len(payload["done"]))
        self.assertEqual(["索引刷新与校验"], payload["pending"])


class ApplyIndexRealTest(ApplyTestBase):
    """动作 6 真调用：全项目夹具下索引重生、mtime 更新与二次 apply 幂等。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self._tmp.name, "case")
        os.mkdir(self.root)
        code, payload, stderr = call_init(self.root)
        self.assertEqual(0, code, msg=stderr)
        self.assertTrue(payload["ok"])
        write_text(project_path(self.root, SESSION_REL + "/第一轮分析.md"), "分析\n")
        write_text(project_path(self.root, SESSION_REL + "/思路.md"), "思路\n")
        write_text(project_path(self.root, SESSION_REL + "/草稿.md"), "草稿\n")
        os.makedirs(project_path(self.root, TOPIC_FOLDER))
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)

    def test_real_validation_failure_in_step_six_is_reported(self):
        # F5：动作 6 的两个子调用走真实现。A001 文件在、A 台账没有对应行，
        # 校验器真报 REF_MISSING ⇒ apply 以 VALIDATE_FAILED 停在第六步，前五步保留。
        manifest = self.make_manifest(
            items=[item(SESSION_REL + "/草稿.md", disposal=DRAFT)], ledger=[]
        )
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual("索引刷新与校验", payload["failed"]["step"])
        self.assertEqual("VALIDATE_FAILED", payload["failed"]["code"])
        self.assertEqual(5, len(payload["done"]))
        self.assertEqual(["索引刷新与校验"], payload["pending"])
        # 失败信息来自真校验器（非 mock）：索引已重生，校验报 A001 无台账行。
        self.assertTrue(os.path.exists(project_path(self.root, digest.INDEX)))
        self.assertIn("REF_MISSING", payload["failed"]["message"])
        self.assertIn("A001", payload["failed"]["message"])

    def test_regenerates_index_and_second_apply_is_idempotent(self):
        manifest = self.make_manifest(
            items=[
                self.archive_item(),
                self.delete_item(),
                item(SESSION_REL + "/草稿.md", disposal=DRAFT),
            ],
            ledger=[
                {"ledger": "A", "fields": {"日期": BASE_TEXT, "主题/问题": "李四资金流向"}}
            ],
        )
        confirm_delete = [SESSION_REL + "/思路.md"]
        index_path = project_path(self.root, digest.INDEX)
        stale = 1_600_000_000
        os.utime(index_path, (stale, stale))
        before_ns = os.stat(index_path).st_mtime_ns

        status, first = self.call_apply(manifest, confirm_delete=confirm_delete)
        self.assertEqual(0, status, msg=first)
        self.assertEqual("索引刷新与校验（通过）", first["done"][5])
        self.assertEqual([], first["pending"])
        self.assertGreater(os.stat(index_path).st_mtime_ns, before_ns)
        rows_a = self.read_ledger_rows("A")
        self.assertEqual(1, len(rows_a))

        os.utime(index_path, (stale, stale))
        second_before_ns = os.stat(index_path).st_mtime_ns
        status, second = self.call_apply(manifest, confirm_delete=confirm_delete)
        self.assertEqual(0, status, msg=second)
        self.assertEqual("索引刷新与校验（通过）", second["done"][5])
        self.assertGreater(os.stat(index_path).st_mtime_ns, second_before_ns)
        self.assertEqual(rows_a, self.read_ledger_rows("A"))
        with io.open(
            project_path(self.root, DAILY_REL), "r", encoding="utf-8", newline=""
        ) as handle:
            daily = handle.read()
        self.assertEqual(1, daily.count("## 收口 · "))
        with io.open(
            project_path(self.root, TOPIC_FILE), "r", encoding="utf-8", newline=""
        ) as handle:
            topic_text = handle.read()
        self.assertEqual(1, topic_text.count("2026-11-29 追了 3 层资金"))


class ApplyCliTest(ApplyTestBase):
    def test_emit_plain_text_success_lists_done_and_pending(self):
        # 评审 Minor⑧：apply 成功的人读输出原来没有用例（只有 JSON 路径）。
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            closeout.emit(
                {"ok": True, "done": ["归位（1 项）", "编号"], "pending": ["台账草稿"]},
                False,
            )
        self.assertEqual("- 归位（1 项）\n- 编号\n- 待执行：台账草稿\n", out.getvalue())
        self.assertEqual("", err.getvalue())

    def test_run_unknown_command_is_rejected(self):
        # argparse 的 required 子命令拦住了 CLI 未知子命令；这条只钉程序化入口 run()。
        args = SimpleNamespace(
            command="bogus", root=self.root, date=BASE_TEXT, json=True
        )
        status, payload = closeout.run(args)
        self.assertEqual(2, status)
        self.assertEqual(
            ["COMMAND_UNSUPPORTED"], [item["code"] for item in payload["errors"]]
        )
        self.assertEqual("", payload["checklist_markdown"])

    def test_cli_apply_invalid_date_uses_apply_payload(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest_path = os.path.join(self._tmp.name, "manifest.json")
        write_text(manifest_path, json.dumps(manifest, ensure_ascii=False))
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = closeout.main(
                [
                    "apply",
                    "--root",
                    self.root,
                    "--manifest",
                    manifest_path,
                    "--confirm",
                    "--date",
                    "2026-13-01",
                ]
            )
        self.assertEqual(2, status)
        self.assertIn("DATE_INVALID", err.getvalue())
        self.assertIn("收口执行失败：前置检查", err.getvalue())
        self.assertNotIn("归档清单生成失败", err.getvalue())

    def test_cli_apply_json_reports_index_failure(self):
        manifest = self.make_manifest(items=[self.delete_item()])
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        manifest_path = os.path.join(self._tmp.name, "manifest.json")
        write_text(manifest_path, json.dumps(manifest, ensure_ascii=False))
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = closeout.main(
                [
                    "apply",
                    "--root",
                    self.root,
                    "--manifest",
                    manifest_path,
                    "--confirm",
                    "--confirm-delete",
                    SESSION_REL + "/思路.md",
                    "--date",
                    BASE_TEXT,
                    "--json",
                ]
            )
        self.assertEqual(2, status, msg=err.getvalue())
        payload = json.loads(out.getvalue())
        self.assertEqual("INDEX_FAILED", payload["failed"]["code"])
        self.assertEqual("索引刷新与校验", payload["failed"]["step"])
        self.assertTrue(payload["done"][0].startswith("归位（1 项）"), msg=payload["done"])
        self.assertEqual(
            False, os.path.exists(project_path(self.root, SESSION_REL + "/思路.md"))
        )


class ManifestDateGuardTest(ApplyTestBase):
    """C1：manifest date 必须是规范化的 ``YYYY-MM-DD``，坏值在结构复检即拒、零写入。"""

    def setUp(self):
        super().setUp()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)

    def assert_recheck_rejected(self, manifest, label):
        before_root = tree_snapshot(self.root)
        before_parent = tree_snapshot(self._tmp.name)
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(False, payload["ok"])
        self.assertEqual([], payload["done"], msg=payload)
        self.assertEqual("清单复检", payload["failed"]["step"], msg=payload)
        self.assertEqual("MANIFEST_INVALID", payload["failed"]["code"], msg=payload)
        self.assertEqual(before_root, tree_snapshot(self.root), msg=label)
        self.assertEqual(before_parent, tree_snapshot(self._tmp.name), msg=label)
        self.assertEqual(
            False,
            os.path.exists(os.path.join(self._tmp.name, "pwn-每日动态.md")),
            msg=label,
        )

    def test_bad_manifest_dates_are_rejected_before_any_write(self):
        for bad in (
            "../../../pwn",
            "C:/x",
            "2026-13-01",
            "2026-1-1",
            "2026-11-29\n伪造",
        ):
            with self.subTest(date=bad):
                manifest = self.make_manifest(items=[self.draft_item()])
                manifest["date"] = bad
                self.assert_recheck_rejected(manifest, bad)

    def test_missing_manifest_date_is_rejected(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        del manifest["date"]
        self.assert_recheck_rejected(manifest, "missing")

    def test_non_string_manifest_date_is_rejected(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["date"] = 20261129
        self.assert_recheck_rejected(manifest, "int")

    def test_step_closeout_rejects_invalid_date_defensively(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["date"] = "../../../pwn"
        state = {"root": self.root, "manifest": manifest, "args": None}
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._step_closeout(state)
        self.assertEqual("MANIFEST_INVALID", ctx.exception.code)
        self.assertEqual(
            False, os.path.exists(os.path.join(self._tmp.name, "pwn-每日动态.md"))
        )


class SessionSegmentGuardTest(ApplyTestBase):
    """M3：session 只能是 ``00-工作区/`` 下一级单段目录名（拒 ``a/b``、``.``、``..``）。"""

    def test_plan_rejects_multi_segment_session(self):
        os.makedirs(project_path(self.root, "00-工作区/a/b"))
        status, payload = self.call_plan(decisions=None, session="a/b")
        self.assertEqual(2, status, msg=payload)
        self.assertIn("SESSION_MISSING", self.codes(payload))

    def test_plan_rejects_dot_and_dotdot_sessions(self):
        for name in (".", ".."):
            with self.subTest(session=name):
                status, payload = self.call_plan(decisions=None, session=name)
                self.assertEqual(2, status, msg=payload)
                self.assertIn("SESSION_MISSING", self.codes(payload))

    def test_apply_recheck_rejects_multi_segment_session(self):
        os.makedirs(project_path(self.root, "00-工作区/a/b"))
        manifest = self.make_manifest(items=[self.draft_item()])
        manifest["session"] = "a/b"
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual([], payload["done"])
        self.assertIn("MANIFEST_INVALID", self.codes(payload))
        self.assertEqual(before, tree_snapshot(self.root))

    def test_apply_recheck_rejects_dot_and_dotdot_sessions(self):
        for name in (".", ".."):
            with self.subTest(session=name):
                manifest = self.make_manifest(items=[self.draft_item()])
                manifest["session"] = name
                before = tree_snapshot(self.root)
                status, payload = self.call_apply(manifest)
                self.assertEqual(2, status, msg=payload)
                self.assertEqual([], payload["done"])
                self.assertIn("MANIFEST_INVALID", self.codes(payload))
                self.assertEqual(before, tree_snapshot(self.root))


class InternalErrorGuardTest(ApplyTestBase):
    """M4：非 StepFailure 异常保留已完成列表并走收口失败格式（不吞 BaseException）。"""

    def test_non_step_failure_keeps_done_and_pending(self):
        manifest = self.make_manifest(items=[self.draft_item()])
        calls = []

        def boom(state):
            raise ValueError("注入内部错误")

        steps = [
            self.recorder(calls, "归位"),
            ("编号", boom),
            self.recorder(calls, "台账草稿"),
            self.recorder(calls, "A 速览与修订"),
        ]
        status, payload = self.call_apply(manifest, steps=steps)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual(["归位"], payload["done"])
        self.assertEqual(["编号", "台账草稿", "A 速览与修订"], payload["pending"])
        self.assertEqual("编号", payload["failed"]["step"])
        self.assertEqual("INTERNAL_ERROR", payload["failed"]["code"])
        self.assertIn("ValueError", payload["failed"]["message"])
        self.assertEqual(["归位"], calls)

    def test_main_apply_fallback_uses_closeout_failure_payload(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(
            closeout, "run", side_effect=ValueError("注入内部错误")
        ), redirect_stdout(out), redirect_stderr(err):
            status = closeout.main(
                [
                    "apply",
                    "--root",
                    self.root,
                    "--manifest",
                    "x.json",
                    "--confirm",
                    "--json",
                ]
            )
        self.assertEqual(2, status)
        payload = json.loads(out.getvalue())
        self.assertEqual(False, payload["ok"])
        self.assertEqual([], payload["done"])
        self.assertEqual(STEP_NAMES, payload["pending"])
        self.assertEqual("INTERNAL_ERROR", payload["failed"]["code"])
        self.assertNotIn("归档清单生成失败", err.getvalue())

    def test_main_plan_fallback_keeps_plan_format(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(
            closeout, "run", side_effect=ValueError("注入内部错误")
        ), redirect_stdout(out), redirect_stderr(err):
            status = closeout.main(["plan", "--root", self.root, "--session", SESSION])
        self.assertEqual(2, status)
        self.assertIn("归档清单生成失败", err.getvalue())


def _make_symlink(testcase, target, link, target_is_directory=True):
    try:
        os.symlink(target, link, target_is_directory=target_is_directory)
    except (OSError, NotImplementedError) as exc:  # 权限 / 文件系统不支持
        testcase.skipTest("本机不能创建符号链接：%s" % exc)


class SymlinkOutsideGuardTest(ApplyTestBase):
    """I1：apply/plan 预检与动作 1/4 逐写守卫（链接解析后不得越出项目根）。"""

    def setUp(self):
        super().setUp()
        write_text(project_path(self.root, TOPIC_FILE), A_FILE_TEXT)
        self.outside = os.path.join(self._tmp.name, "outside")
        os.mkdir(self.outside)

    def test_plan_rejects_symlink_outside(self):
        _make_symlink(self, self.outside, project_path(self.root, TOPIC_FOLDER + "/图表"))
        status, payload = self.call_plan(decisions=None)
        self.assertEqual(2, status, msg=payload)
        self.assertIn("SYMLINK_OUTSIDE", self.codes(payload))
        self.assertIsNone(payload["manifest"])

    def test_apply_precheck_rejects_symlink_outside_zero_write(self):
        manifest = self.make_manifest()
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        _make_symlink(self, self.outside, project_path(self.root, TOPIC_FOLDER + "/图表"))
        before = tree_snapshot(self.root)
        status, payload = self.call_apply(manifest)
        self.assertEqual(2, status, msg=payload)
        self.assertEqual([], payload["done"])
        self.assertEqual("清单复检", payload["failed"]["step"])
        self.assertEqual("SYMLINK_OUTSIDE", payload["failed"]["code"])
        self.assertEqual(before, tree_snapshot(self.root))
        self.assertEqual([], os.listdir(self.outside))
        self.assertTrue(os.path.exists(source))

    def test_relocate_item_rejects_target_link_outside_root(self):
        manifest = self.make_manifest()
        entry = dict(manifest["items"][0])
        entry["target"] = TOPIC_FOLDER + "/图表"
        _make_symlink(self, self.outside, project_path(self.root, TOPIC_FOLDER + "/图表"))
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {})
        self.assertEqual("PATH_OUTSIDE", ctx.exception.code)
        self.assertTrue(os.path.exists(source))
        self.assertEqual([], os.listdir(self.outside))

    def test_relocate_item_rejects_target_link_into_materials(self):
        manifest = self.make_manifest()
        entry = dict(manifest["items"][0])
        entry["target"] = TOPIC_FOLDER + "/图表"
        material = project_path(self.root, MATERIAL_DIR)
        _make_symlink(self, material, project_path(self.root, TOPIC_FOLDER + "/图表"))
        source = project_path(self.root, SESSION_REL + "/第一轮分析.md")
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._relocate_item(self.root, entry, {})
        self.assertEqual("MATERIAL_TARGET_FORBIDDEN", ctx.exception.code)
        self.assertTrue(os.path.exists(source))
        self.assertEqual([], os.listdir(material))

    def test_step_revision_rejects_a_file_link_outside_root(self):
        manifest = self.make_manifest()
        outside_file = os.path.join(self.outside, "A001.md")
        write_text(outside_file, A_FILE_TEXT)
        a_path = project_path(self.root, TOPIC_FILE)
        os.remove(a_path)
        _make_symlink(self, outside_file, a_path, target_is_directory=False)
        state = {"root": self.root, "manifest": manifest, "args": None}
        with self.assertRaises(closeout.StepFailure) as ctx:
            closeout._step_revision(state)
        self.assertEqual("PATH_OUTSIDE", ctx.exception.code)
        with io.open(outside_file, "r", encoding="utf-8", newline="") as handle:
            self.assertEqual(A_FILE_TEXT, handle.read())


if __name__ == "__main__":
    unittest.main()
