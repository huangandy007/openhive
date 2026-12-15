"""专案侧冲突存储记录模型与纯规则测试（feat 026，T002）。

覆盖 FR-002 / FR-034 / FR-035 / FR-036 / FR-037 / FR-038 / FR-039 / FR-040：
规范化（NFKC、去首尾空白、折叠空白、路径统一 ``/``）、确定性 key / ``cf-`` id /
``sha256:`` 指纹、project 与 operator 解析、读取校验与损坏判定（缺失/未知字段、
非法枚举、重复 id、id 重算不符、状态与裁决不一致）、``project_mismatch`` 拒绝。

期望的 id / key / 指纹用规范文字独立算出金标准（不是从实现回读），
规范见 ``docs/superpowers/specs/026-knowledge-conflict/data-model.md`` §5 与
``contracts/conflict-json.md``。只依赖 Python 标准库。
"""

import ast
import builtins
import contextlib
import copy
import datetime
import hashlib
import importlib
import io
import json
import os
import re
import tempfile
import unicodedata
import unittest
from unittest import mock

from scripts.lib import conflict_store, tables


PROJECT = "case-2026-001"
KEY = "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三(P001)不涉案"
NEW_QUOTE = "张三（P001）不涉案"
OLD_QUOTE = "P001 状态=嫌疑人（2026-12-01 研判）"
OLD_PATH = "台账/人员台账.md"
OLD_LOCATION = "P001"
NEW_PATH = "研判/02-综合研判/05-人员研判报告.md"


def golden_id(project, conflict_type, key):
    payload = "%s|%s|%s" % (project, conflict_type, key)
    return "cf-" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def gold_normalize(text):
    value = unicodedata.normalize("NFKC", text).strip()
    return re.sub(r"\s+", " ", value)


def golden_fingerprint(new_quote, old_quote, old_path, old_location):
    payload = "\n".join(
        [
            gold_normalize(new_quote),
            gold_normalize(old_quote),
            gold_normalize(old_path.replace("\\", "/"))
            + "#"
            + gold_normalize(old_location),
        ]
    )
    return "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()


def valid_record(
    project=PROJECT,
    conflict_type="结论矛盾",
    key=KEY,
    status="待处理",
    resolution=None,
    **overrides
):
    record = {
        "id": golden_id(project, conflict_type, key),
        "key": key,
        "status": status,
        "type": conflict_type,
        "confidence": "须处理",
        "new_side": {
            "path": NEW_PATH,
            "location": "结论",
            "quote": NEW_QUOTE,
        },
        "old_side": {
            "path": OLD_PATH,
            "location": OLD_LOCATION,
            "quote": OLD_QUOTE,
        },
        "evidence": ["Z-017", "M-023"],
        "discovered_at": "2026-12-15T10:30:00+08:00",
        "operation": {
            "kind": "person_report",
            "label": "人员研判报告生成确认",
            "session_id": None,
        },
        "fingerprint": golden_fingerprint(
            NEW_QUOTE, OLD_QUOTE, OLD_PATH, OLD_LOCATION
        ),
        "resolution": resolution,
    }
    record.update(overrides)
    return record


def valid_data(project=PROJECT, records=None):
    if records is None:
        records = [valid_record(project=project)]
    return {"version": 1, "project": project, "records": records}


def resolved_record(project=PROJECT, status="待核实", choice="暂存待核实", key=KEY):
    return valid_record(
        project=project,
        key=key,
        status=status,
        resolution={
            "choice": choice,
            "date": "2026-12-15",
            "operator": "张警官",
            "note": "",
        },
    )


class ConflictStoreTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = self._tmp.name

    def conflicts_path(self, root=None):
        return os.path.join(
            os.path.realpath(root or self.root), ".conflicts.json"
        )

    def write_json(self, data, path=None):
        path = path or self.conflicts_path()
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
        return path

    def write_bytes(self, raw, path=None):
        path = path or self.conflicts_path()
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def assert_corrupted(self, fragment=None):
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(self.root)
        error = ctx.exception
        self.assertEqual(error.code, "conflicts_corrupted")
        self.assertIn(".conflicts.json", error.message)
        self.assertTrue(
            "修复" in error.message or "备份" in error.message,
            "损坏消息须提示修复/备份：%r" % (error.message,),
        )
        if fragment is not None:
            self.assertIn(fragment, error.message)
        return error


class DefinitionAndNormalizationTest(ConflictStoreTestCase):
    def test_fr002_load_definition_reads_thin_copy(self):
        definition = conflict_store.load_definition()
        self.assertIsInstance(definition, dict)
        self.assertEqual(definition["storage"]["version"], 1)
        self.assertEqual(definition["storage"]["file"], ".conflicts.json")
        # 校验函数接受显式 definition 入参（与默认薄副本同口径）
        self.write_json(valid_data())
        loaded = conflict_store.read_conflict_file(
            self.root, definition=definition
        )
        self.assertTrue(loaded.exists)

    def test_fr035_normalize_nfkc_trim_and_collapse_whitespace(self):
        self.assertEqual(conflict_store.normalize("  张三\u3000\u3000不涉案 \t"), "张三 不涉案")
        self.assertEqual(conflict_store.normalize("ＡＢＣ１２３"), "ABC123")
        self.assertEqual(conflict_store.normalize("P001  状态=\n嫌疑人"), "P001 状态= 嫌疑人")
        self.assertEqual(conflict_store.normalize(""), "")

    def test_fr035_normalize_path_unifies_separators(self):
        self.assertEqual(
            conflict_store.normalize_path("台账\\人员台账.md"), "台账/人员台账.md"
        )
        self.assertEqual(
            conflict_store.normalize_path(" 台账／人员台账.md "), "台账/人员台账.md"
        )

    def test_fr035_normalize_rejects_non_string(self):
        with self.assertRaises(TypeError):
            conflict_store.normalize(None)
        with self.assertRaises(TypeError):
            conflict_store.normalize_path(123)


class KeyIdFingerprintTest(ConflictStoreTestCase):
    def test_fr036_make_key_golden_format_normalizes_only_quotes(self):
        anchor = {"kind": "person", "id": "P001"}
        old_side = {
            "path": "台账\\人员台账.md",
            "location": "  P001  ",
            "quote": "  P001\u3000 状态=嫌疑人  ",
        }
        new_side = {
            "path": NEW_PATH,
            "location": "结论",
            "quote": "张三（P001）\t不涉案\n",
        }
        self.assertEqual(
            conflict_store.make_key(anchor, "状态", old_side, new_side),
            "person:P001|状态|台账\\人员台账.md#  P001  |P001 状态=嫌疑人|张三(P001) 不涉案",
        )

    def test_fr036_make_key_keeps_raw_fields_distinct(self):
        anchor = {"kind": "person", "id": "P001"}
        old_side = {
            "path": "台账/人员台账.md",
            "location": "P001",
            "quote": "P001 状态=嫌疑人",
        }
        new_side = {
            "path": NEW_PATH,
            "location": "结论",
            "quote": "张三(P001) 不涉案",
        }
        base = conflict_store.make_key(anchor, "状态", old_side, new_side)
        # 位置空白不同 ⇒ key 不同（不 strip / 不折叠）
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, location="P001 "),
                new_side,
            ),
        )
        # 位置全角字符不同 ⇒ key 不同（不 NFKC）
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, location="P００１"),
                new_side,
            ),
        )
        # 路径空白/全角不同 ⇒ key 不同（不规范化路径）
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, path="台账/ 人员台账.md"),
                new_side,
            ),
        )
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, path="台账／人员台账.md"),
                new_side,
            ),
        )
        # anchor / attribute 原样拼接
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                {"kind": " person", "id": "P001"}, "状态", old_side, new_side
            ),
        )
        self.assertNotEqual(
            base,
            conflict_store.make_key(anchor, " 状态", old_side, new_side),
        )
        # 仅 quote 的空白折叠与 NFKC 会让两次输入落到同一 key
        self.assertEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, quote=" P001  状态=嫌疑人 "),
                dict(new_side, quote="  张三（P001）　不涉案  "),
            ),
        )

    def test_fr036_make_key_rejects_non_dict_anchor(self):
        old_side = {"path": "台账/人员台账.md", "location": "P001", "quote": "旧"}
        new_side = {"path": NEW_PATH, "location": "结论", "quote": "新"}
        with self.assertRaises(TypeError):
            conflict_store.make_key("person:P001", "状态", old_side, new_side)
        with self.assertRaises(TypeError):
            conflict_store.make_key(["person", "P001"], "状态", old_side, new_side)

    def test_fr036_make_key_changes_with_anchor_attribute_or_side(self):
        anchor = {"kind": "person", "id": "P001"}
        old_side = {"path": OLD_PATH, "location": "P001", "quote": "旧"}
        new_side = {"path": NEW_PATH, "location": "结论", "quote": "新"}
        base = conflict_store.make_key(anchor, "状态", old_side, new_side)
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                {"kind": "person", "id": "P002"}, "状态", old_side, new_side
            ),
        )
        self.assertNotEqual(
            base, conflict_store.make_key(anchor, "身份", old_side, new_side)
        )
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                {"path": OLD_PATH, "location": "P001", "quote": "旧2"},
                new_side,
            ),
        )
        self.assertEqual(
            base, conflict_store.make_key(anchor, "状态", old_side, new_side)
        )

    def test_fr036_make_conflict_id_golden_and_deterministic(self):
        expected = golden_id(PROJECT, "结论矛盾", KEY)
        actual = conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY)
        self.assertEqual(actual, expected)
        self.assertEqual(actual, conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY))
        self.assertRegex(actual, r"^cf-[0-9a-f]{16}$")
        self.assertNotEqual(actual, conflict_store.make_conflict_id("other", "结论矛盾", KEY))
        self.assertNotEqual(actual, conflict_store.make_conflict_id(PROJECT, "硬冲突", KEY))
        self.assertNotEqual(actual, conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY + "x"))

    def test_fr039_make_fingerprint_golden_and_deterministic(self):
        new_side = {
            "path": NEW_PATH,
            "location": "结论",
            "quote": "  张三（P001）\u3000不涉案 ",
        }
        old_side = {
            "path": "台账\\人员台账.md",
            "location": " P001 ",
            "quote": "P001   状态=嫌疑人",
        }
        expected = golden_fingerprint(
            "张三(P001) 不涉案",
            "P001 状态=嫌疑人",
            "台账/人员台账.md",
            "P001",
        )
        actual = conflict_store.make_fingerprint(new_side, old_side)
        self.assertEqual(actual, expected)
        self.assertEqual(actual, conflict_store.make_fingerprint(new_side, old_side))
        self.assertRegex(actual, r"^sha256:[0-9a-f]{64}$")
        self.assertNotEqual(
            actual,
            conflict_store.make_fingerprint(
                new_side, dict(old_side, location="P002")
            ),
        )
        # 新侧出处不参与指纹：同一候选换新文件路径仍命中同一指纹
        moved_new = dict(new_side, path="研判/其他.md", location="其他")
        self.assertEqual(actual, conflict_store.make_fingerprint(moved_new, old_side))


class ProjectOperatorTest(ConflictStoreTestCase):
    def test_fr036_resolve_project_defaults_to_root_basename(self):
        expected = os.path.basename(os.path.realpath(self.root))
        self.assertEqual(conflict_store.resolve_project(self.root), expected)
        self.assertEqual(
            conflict_store.resolve_project(self.root, requested_project="case-2026-001"),
            "case-2026-001",
        )
        self.assertEqual(
            conflict_store.resolve_project(self.root, requested_project="   "),
            expected,
        )

    def test_fr036_resolve_project_existing_wins_and_mismatch_rejected(self):
        self.assertEqual(
            conflict_store.resolve_project(
                self.root,
                existing_project="case-2026-001",
                requested_project="case-2026-001",
            ),
            "case-2026-001",
        )
        self.assertEqual(
            conflict_store.resolve_project(
                self.root, existing_project="case-2026-001"
            ),
            "case-2026-001",
        )
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.resolve_project(
                self.root,
                existing_project="case-2026-001",
                requested_project="other-case",
            )
        self.assertEqual(ctx.exception.code, "project_mismatch")
        self.assertIn("case-2026-001", ctx.exception.message)
        self.assertIn("other-case", ctx.exception.message)

    def test_fr040_resolve_operator_priority_and_defaults(self):
        self.assertEqual(
            conflict_store.resolve_operator(
                explicit="张警官",
                env={"OPENHIVE_OPERATOR": "环境操作人"},
                system_user="系统用户",
            ),
            "张警官",
        )
        self.assertEqual(
            conflict_store.resolve_operator(
                explicit="   ",
                env={"OPENHIVE_OPERATOR": "环境操作人"},
                system_user="系统用户",
            ),
            "环境操作人",
        )
        self.assertEqual(
            conflict_store.resolve_operator(
                env={"OPENHIVE_OPERATOR": "  "}, system_user="系统用户"
            ),
            "系统用户",
        )
        self.assertEqual(
            conflict_store.resolve_operator(env={}, system_user=""),
            "unknown",
        )

    def test_fr040_resolve_operator_falls_back_to_getpass_then_username_env(self):
        with mock.patch.object(
            conflict_store.getpass, "getuser", return_value="张警官"
        ):
            self.assertEqual(conflict_store.resolve_operator(env={}), "张警官")
        with mock.patch.object(
            conflict_store.getpass, "getuser", side_effect=KeyError("no user")
        ):
            self.assertEqual(
                conflict_store.resolve_operator(env={"USERNAME": "winuser"}),
                "winuser",
            )
            self.assertEqual(conflict_store.resolve_operator(env={}), "unknown")

    def test_fr036_resolve_project_invalid_root_and_non_string_project(self):
        missing = os.path.join(self.root, "no-such-root")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.resolve_project(missing)
        self.assertEqual(ctx.exception.code, "invalid_root")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.resolve_project(self.root, requested_project=123)
        self.assertEqual(ctx.exception.code, "invalid_project")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(self.root, project=123)
        self.assertEqual(ctx.exception.code, "invalid_project")

    def test_fr036_resolve_project_accepts_bytes_root(self):
        expected = os.path.basename(os.path.realpath(self.root))
        self.assertEqual(
            conflict_store.resolve_project(os.fsencode(self.root)), expected
        )


class ReadConflictFileTest(ConflictStoreTestCase):
    def test_fr034_read_missing_file_returns_virtual_empty_without_creating(self):
        path = self.conflicts_path()
        self.assertFalse(os.path.exists(path))
        result = conflict_store.read_conflict_file(self.root)
        self.assertFalse(result.exists)
        self.assertEqual(result.version, 1)
        self.assertEqual(result.records, [])
        self.assertEqual(result.project, os.path.basename(os.path.realpath(self.root)))
        self.assertEqual(result.path, path)
        self.assertFalse(os.path.exists(path))
        self.assertEqual(conflict_store.read_conflict_file(self.root).to_dict()["records"], [])
        self.assertFalse(
            os.path.exists(path),
            "读取缺失文件不得创建 .conflicts.json",
        )

    def test_fr034_read_missing_file_uses_requested_project(self):
        result = conflict_store.read_conflict_file(self.root, project="case-2026-001")
        self.assertFalse(result.exists)
        self.assertEqual(result.project, "case-2026-001")

    def test_fr035_read_accepts_bytes_root(self):
        data = valid_data()
        self.write_json(data)
        result = conflict_store.read_conflict_file(os.fsencode(self.root))
        self.assertTrue(result.exists)
        self.assertEqual(result.project, PROJECT)
        self.assertEqual(result.records, data["records"])
        empty_root = os.path.join(self.root, "empty-sub")
        os.mkdir(empty_root)
        missing = conflict_store.read_conflict_file(os.fsencode(empty_root))
        self.assertFalse(missing.exists)
        self.assertEqual(missing.project, "empty-sub")

    def test_fr035_read_accepts_empty_evidence(self):
        record = valid_record(evidence=[])
        self.write_json(valid_data(records=[record]))
        result = conflict_store.read_conflict_file(self.root)
        self.assertEqual(result.records[0]["evidence"], [])

    def test_fr038_read_unreadable_file_is_corrupted(self):
        os.mkdir(self.conflicts_path())
        error = self.assert_corrupted()
        self.assertEqual(error.code, "conflicts_corrupted")

    def test_fr035_read_valid_file_returns_conflict_file(self):
        data = valid_data()
        self.write_json(data)
        result = conflict_store.read_conflict_file(self.root)
        self.assertTrue(result.exists)
        self.assertEqual(result.version, 1)
        self.assertEqual(result.project, PROJECT)
        self.assertEqual(result.records, data["records"])
        self.assertEqual(result.path, self.conflicts_path())
        self.assertEqual(result.to_dict()["records"], data["records"])

    def test_fr034_read_valid_empty_records(self):
        self.write_json({"version": 1, "project": PROJECT, "records": []})
        result = conflict_store.read_conflict_file(self.root)
        self.assertTrue(result.exists)
        self.assertEqual(result.records, [])

    def test_fr037_read_all_legal_status_resolution_combinations(self):
        records = [
            valid_record(key=KEY + "|1"),
            resolved_record(key=KEY + "|2", status="待核实", choice="暂存待核实"),
            resolved_record(key=KEY + "|3", status="已处理", choice="以新为准"),
            resolved_record(key=KEY + "|4", status="已处理", choice="以旧为准"),
            resolved_record(key=KEY + "|5", status="已处理", choice="非冲突"),
        ]
        self.write_json(valid_data(records=records))
        result = conflict_store.read_conflict_file(self.root)
        self.assertEqual(len(result.records), 5)
        self.assertEqual(
            [record["status"] for record in result.records],
            ["待处理", "待核实", "已处理", "已处理", "已处理"],
        )

    def test_fr035_validate_record_accepts_valid_and_rejects_invalid(self):
        record = valid_record()
        conflict_store.validate_record(record, PROJECT)
        broken = copy.deepcopy(record)
        broken["status"] = "不存在的状态"
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.validate_record(broken, PROJECT)
        self.assertEqual(ctx.exception.code, "conflicts_corrupted")
        self.assertIn("status", ctx.exception.message)

    def test_fr038_read_invalid_root_rejected(self):
        missing = os.path.join(self.root, "does-not-exist")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(missing)
        self.assertEqual(ctx.exception.code, "invalid_root")

    def test_fr036_read_project_mismatch_rejected_zero_write(self):
        path = self.write_json(valid_data())
        with open(path, "rb") as handle:
            before = handle.read()
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(self.root, project="other-case")
        error = ctx.exception
        self.assertEqual(error.code, "project_mismatch")
        self.assertIn("case-2026-001", error.message)
        self.assertIn("other-case", error.message)
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), before)
        # 同 project 与未传 --project 均可正常读
        self.assertTrue(
            conflict_store.read_conflict_file(self.root, project=PROJECT).exists
        )
        self.assertEqual(conflict_store.read_conflict_file(self.root).project, PROJECT)


class CorruptedDetectionTest(ConflictStoreTestCase):
    def test_fr038_rejects_zero_bytes_and_invalid_json(self):
        for label, raw in (
            ("zero", b""),
            ("bad-json", b"{not json"),
            ("bom", b"\xef\xbb\xbf" + json.dumps(valid_data()).encode("utf-8")),
            ("bad-utf8", b"\xff\xfe\x00"),
        ):
            with self.subTest(case=label):
                self.write_bytes(raw)
                self.assert_corrupted()

    def test_fr038_rejects_top_level_shape_and_fields(self):
        cases = [
            ("array", "array"),
            ("null", "null"),
            ("string", "string"),
        ]
        for label, kind in cases:
            with self.subTest(case=label):
                raw = {"array": [], "null": None, "string": "x"}[kind]
                self.write_json(raw)
                self.assert_corrupted()
        for key in ("version", "project", "records"):
            with self.subTest(missing=key):
                data = valid_data()
                del data[key]
                self.write_json(data)
                self.assert_corrupted(key)
        with self.subTest(extra="bogus"):
            data = valid_data()
            data["bogus"] = 1
            self.write_json(data)
            self.assert_corrupted("bogus")
        with self.subTest(records="not-list"):
            self.write_json({"version": 1, "project": PROJECT, "records": {}})
            self.assert_corrupted("records")

    def test_fr038_rejects_unsupported_version(self):
        for bad in (2, 0, "1", True, 1.0, None):
            with self.subTest(version=bad):
                data = valid_data()
                data["version"] = bad
                self.write_json(data)
                self.assert_corrupted("version")

    def test_fr038_rejects_invalid_project(self):
        for bad in ("", "   ", 123, None):
            with self.subTest(project=bad):
                self.write_json({"version": 1, "project": bad, "records": []})
                self.assert_corrupted("project")

    def test_fr038_rejects_missing_and_unknown_record_fields(self):
        for field in conflict_store.load_definition()["storage"]["record_fields"]:
            with self.subTest(missing=field):
                record = valid_record()
                del record[field]
                self.write_json(valid_data(records=[record]))
                self.assert_corrupted(field)
        with self.subTest(extra="bogus"):
            record = valid_record()
            record["bogus"] = "x"
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("bogus")
        with self.subTest(record="not-dict"):
            self.write_json(valid_data(records=["not-a-record"]))
            self.assert_corrupted()

    def test_fr037_rejects_invalid_enums(self):
        with self.subTest(field="status"):
            record = valid_record(status="未知状态")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("status")
        with self.subTest(field="type"):
            record = valid_record(conflict_type="未知类型")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("type")
        with self.subTest(field="confidence"):
            record = valid_record(confidence="高")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("confidence")
        with self.subTest(field="resolution.choice"):
            record = resolved_record(status="已处理", choice="未知选项")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("choice")

    def test_fr036_rejects_duplicate_id(self):
        record = valid_record()
        self.write_json(valid_data(records=[copy.deepcopy(record), copy.deepcopy(record)]))
        self.assert_corrupted("id")

    def test_fr036_rejects_bad_or_mismatched_id(self):
        with self.subTest(case="format"):
            record = valid_record(id="cf-NOTHEX")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")
        with self.subTest(case="uppercase"):
            record = valid_record(id=golden_id(PROJECT, "结论矛盾", KEY).upper())
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")
        with self.subTest(case="trailing-newline"):
            record = valid_record(id=golden_id(PROJECT, "结论矛盾", KEY) + "\n")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")
        with self.subTest(case="mismatch-key"):
            record = valid_record()
            record["id"] = golden_id(PROJECT, "结论矛盾", KEY + "other")
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")
        with self.subTest(case="mismatch-type"):
            record = valid_record()
            record["id"] = golden_id(PROJECT, "硬冲突", KEY)
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")
        with self.subTest(case="mismatch-project"):
            record = valid_record()
            record["id"] = golden_id("other-project", "结论矛盾", KEY)
            self.write_json(valid_data(records=[record]))
            self.assert_corrupted("id")

    def test_fr037_rejects_status_resolution_inconsistency(self):
        cases = [
            ("pending-with-resolution", valid_record(resolution={"choice": "以新为准", "date": "2026-12-15", "operator": "张警官", "note": ""})),
            ("pending-with-hold-resolution", resolved_record(status="待处理", choice="暂存待核实")),
            ("unverified-null", valid_record(status="待核实", resolution=None)),
            ("unverified-other-choice", resolved_record(status="待核实", choice="非冲突")),
            ("resolved-null", valid_record(status="已处理", resolution=None)),
            ("resolved-hold", resolved_record(status="已处理", choice="暂存待核实")),
        ]
        for label, record in cases:
            with self.subTest(case=label):
                self.write_json(valid_data(records=[record]))
                self.assert_corrupted("status")

    def test_fr035_rejects_invalid_sides(self):
        valid_new = valid_record()["new_side"]
        valid_old = valid_record()["old_side"]
        for field in ("path", "location", "quote"):
            with self.subTest(missing_side_field=field):
                new_side = dict(valid_new)
                del new_side[field]
                self.write_json(valid_data(records=[valid_record(new_side=new_side)]))
                self.assert_corrupted("new_side")
                old_side = dict(valid_old)
                del old_side[field]
                self.write_json(valid_data(records=[valid_record(old_side=old_side)]))
                self.assert_corrupted("old_side")
        with self.subTest(extra_side_field="bogus"):
            self.write_json(
                valid_data(records=[valid_record(new_side=dict(valid_new, bogus="x"))])
            )
            self.assert_corrupted("bogus")
        for label, bad_path in (
            ("absolute", "/etc/passwd.md"),
            ("parent", "台账/../x.md"),
            ("leading-parent", "../x.md"),
            ("drive", "C:/x.md"),
            ("backslash", "台账\\人员台账.md"),
            ("whitespace", "  "),
            ("empty", ""),
        ):
            with self.subTest(path=label):
                self.write_json(
                    valid_data(records=[valid_record(old_side=dict(valid_old, path=bad_path))])
                )
                self.assert_corrupted("old_side")
        for field in ("location", "quote"):
            with self.subTest(empty=field):
                self.write_json(
                    valid_data(
                        records=[valid_record(new_side=dict(valid_new, **{field: "  "}))]
                    )
                )
                self.assert_corrupted("new_side")
        with self.subTest(side="not-dict"):
            self.write_json(valid_data(records=[valid_record(old_side="x")]))
            self.assert_corrupted("old_side")

    def test_fr035_accepts_dot_and_empty_segments_in_side_path(self):
        valid_old = valid_record()["old_side"]
        for path in (
            "./台账/人员台账.md",
            "台账//人员台账.md",
            "台账/./人员台账.md",
            "a/",
        ):
            with self.subTest(path=path):
                record = valid_record(
                    old_side=dict(valid_old, path=path)
                )
                self.write_json(valid_data(records=[record]))
                result = conflict_store.read_conflict_file(self.root)
                self.assertTrue(result.exists)
                self.assertEqual(result.records[0]["old_side"]["path"], path)

    def test_fr035_rejects_invalid_evidence(self):
        for label, evidence in (
            ("not-list", "Z-017"),
            ("non-string-item", ["Z-017", 17]),
            ("empty-item", ["Z-017", "  "]),
        ):
            with self.subTest(case=label):
                self.write_json(
                    valid_data(records=[valid_record(evidence=evidence)])
                )
                self.assert_corrupted("evidence")

    def test_fr035_rejects_invalid_times(self):
        for label, value in (
            ("naive", "2026-12-15T10:30:00"),
            ("date-only", "2026-12-15"),
            ("garbage", "not-a-time"),
            ("number", 123),
        ):
            with self.subTest(discovered_at=label):
                self.write_json(
                    valid_data(records=[valid_record(discovered_at=value)])
                )
                self.assert_corrupted("discovered_at")
        with self.subTest(discovered_at="zulu-ok"):
            record = valid_record(discovered_at="2026-12-15T02:30:00Z")
            self.write_json(valid_data(records=[record]))
            self.assertTrue(conflict_store.read_conflict_file(self.root).exists)
        for label, value in (
            ("bad-format", "2026/12/15"),
            ("impossible", "2026-02-30"),
            ("datetime", "2026-12-15T10:30:00+08:00"),
            ("trailing-newline", "2026-12-15\n"),
        ):
            with self.subTest(resolution_date=label):
                record = resolved_record(status="已处理", choice="以新为准")
                record["resolution"]["date"] = value
                self.write_json(valid_data(records=[record]))
                self.assert_corrupted("date")

    def test_fr035_rejects_invalid_operation(self):
        base = valid_record()["operation"]
        with self.subTest(case="not-dict"):
            self.write_json(valid_data(records=[valid_record(operation="x")]))
            self.assert_corrupted("operation")
        for field in ("kind", "label", "session_id"):
            with self.subTest(missing=field):
                op = dict(base)
                del op[field]
                self.write_json(valid_data(records=[valid_record(operation=op)]))
                self.assert_corrupted("operation")
        with self.subTest(unknown_kind="register_docs"):
            self.write_json(
                valid_data(records=[valid_record(operation=dict(base, kind="register_docs"))])
            )
            self.assert_corrupted("operation")
        with self.subTest(unknown_field="bogus"):
            self.write_json(
                valid_data(records=[valid_record(operation=dict(base, bogus="x"))])
            )
            self.assert_corrupted("operation")
        with self.subTest(empty_label=" "):
            self.write_json(
                valid_data(records=[valid_record(operation=dict(base, label=" "))])
            )
            self.assert_corrupted("operation")
        with self.subTest(session_id=123):
            self.write_json(
                valid_data(records=[valid_record(operation=dict(base, session_id=123))])
            )
            self.assert_corrupted("operation")
        with self.subTest(session_id="string-ok"):
            self.write_json(
                valid_data(records=[valid_record(operation=dict(base, session_id="ses-1"))])
            )
            self.assertTrue(conflict_store.read_conflict_file(self.root).exists)

    def test_fr035_rejects_invalid_resolution(self):
        base = resolved_record(status="已处理", choice="以新为准")["resolution"]
        with self.subTest(case="not-dict"):
            self.write_json(
                valid_data(records=[valid_record(status="已处理", resolution="x")])
            )
            self.assert_corrupted("resolution")
        for field in ("choice", "date", "operator", "note"):
            with self.subTest(missing=field):
                resolution = dict(base)
                del resolution[field]
                self.write_json(
                    valid_data(records=[valid_record(status="已处理", resolution=resolution)])
                )
                self.assert_corrupted("resolution")
        with self.subTest(extra="bogus"):
            self.write_json(
                valid_data(
                    records=[valid_record(status="已处理", resolution=dict(base, bogus="x"))]
                )
            )
            self.assert_corrupted("resolution")
        for label, resolution in (
            ("empty-operator", dict(base, operator="  ")),
            ("note-non-string", dict(base, note=12)),
            ("choice-non-string", dict(base, choice=1)),
            ("date-non-string", dict(base, date=20261215)),
        ):
            with self.subTest(case=label):
                self.write_json(
                    valid_data(records=[valid_record(status="已处理", resolution=resolution)])
                )
                self.assert_corrupted("resolution")

    def test_fr039_rejects_malformed_fingerprint(self):
        for label, value in (
            ("missing-prefix", "0" * 64),
            ("short", "sha256:" + "0" * 63),
            ("long", "sha256:" + "0" * 65),
            ("uppercase", "sha256:" + "A" * 64),
            ("non-hex", "sha256:" + "g" * 64),
            ("trailing-newline", "sha256:" + "0" * 64 + "\n"),
            ("non-string", 123),
        ):
            with self.subTest(case=label):
                self.write_json(
                    valid_data(records=[valid_record(fingerprint=value)])
                )
                self.assert_corrupted("fingerprint")


CHANGELOG = "变更日志.md"
LOG_ROW = "| 2026-12-15 | 冲突 cf-0123456789abcdef 裁决：以新为准（双方：本次「张三（P001）不涉案」 / 已有「P001 状态=嫌疑人」） | .conflicts.json；研判/02-综合研判/05-人员研判报告.md | 张警官 | 依据 Z-017；备注 |"
OLD_LOG_TEXT = (
    "# 变更日志\r\n\r\n"
    "| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |\r\n"
    "|---|---|---|---|---|\r\n"
    "| 2026-12-01 | 旧记录 | 旧.md | 张警官 | 旧备注 |\r\n"
)


class AtomicWriteCommitTest(ConflictStoreTestCase):
    """T003：原子写、日志成对提交/回滚、dry-run 零写、损坏拒绝覆盖。"""

    def changelog_path(self, root=None):
        return os.path.join(os.path.realpath(root or self.root), CHANGELOG)

    def read_bytes(self, path):
        with open(path, "rb") as handle:
            return handle.read()

    def temp_entries(self):
        return [
            name
            for name in os.listdir(os.path.realpath(self.root))
            if name.endswith(".tmp")
        ]

    def log_rows(self, text):
        return tables.require_table(text, conflict_store.CHANGELOG_HEADER).rows

    def test_fr038_render_conflict_json_canonical_utf8_no_bom(self):
        data = valid_data()
        text = conflict_store.render_conflict_json(data)
        self.assertIsInstance(text, str)
        self.assertFalse(text.startswith("﻿"))
        self.assertTrue(text.endswith("\n"))
        self.assertEqual(json.loads(text), data)
        self.assertIn("结论矛盾", text)
        self.assertNotIn("\\u7ed3", text)
        # 非法新内容不渲染
        broken = valid_data(records=[valid_record(status="未知状态")])
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.render_conflict_json(broken)
        self.assertEqual(ctx.exception.code, "conflicts_corrupted")

    def test_fr038_write_conflict_file_creates_then_replaces_atomically(self):
        data = valid_data()
        path = self.conflicts_path()
        result = conflict_store.write_conflict_file(
            self.root, data, project=PROJECT
        )
        self.assertEqual(
            result["conflicts_path"], path
        )
        self.assertTrue(result["file_created"])
        self.assertTrue(result["written"])
        self.assertFalse(result["dry_run"])
        self.assertIsNone(result["changelog_path"])
        raw = self.read_bytes(path)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
        self.assertEqual(raw.decode("utf-8"), result["conflicts_text"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records, data["records"]
        )
        self.assertEqual([], self.temp_entries())

        updated = valid_data(records=[resolved_record(status="已处理", choice="以新为准")])
        second = conflict_store.write_conflict_file(self.root, updated)
        self.assertFalse(second["file_created"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records,
            updated["records"],
        )
        self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_dry_run_zero_write(self):
        data = valid_data()
        path = self.conflicts_path()
        result = conflict_store.write_conflict_file(
            self.root, data, project=PROJECT, dry_run=True
        )
        self.assertTrue(result["dry_run"])
        self.assertIs(result["file_created"], False)
        self.assertFalse(result["written"])
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(os.path.realpath(self.root)))
        self.assertIn("结论矛盾", result["conflicts_text"])

        old_bytes = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        self.write_bytes(old_bytes)
        changed = valid_data(records=[resolved_record(status="已处理", choice="以新为准")])
        result = conflict_store.write_conflict_file(self.root, changed, dry_run=True)
        self.assertTrue(os.path.exists(self.conflicts_path()))
        self.assertEqual(self.read_bytes(path), old_bytes)
        self.assertEqual([], self.temp_entries())
        self.assertFalse(result["file_created"])

    def test_fr038_write_conflict_file_rejects_corrupted_existing_zero_write(self):
        path = self.conflicts_path()
        for label, raw in (
            ("zero", b""),
            ("bad-json", b"{not json"),
            ("bad-enum", json.dumps(
                valid_data(records=[valid_record(status="未知状态")]),
                ensure_ascii=False,
            ).encode("utf-8")),
        ):
            with self.subTest(case=label):
                self.write_bytes(raw, path)
                for dry_run in (False, True):
                    with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                        conflict_store.write_conflict_file(
                            self.root, valid_data(), dry_run=dry_run
                        )
                    error = ctx.exception
                    self.assertEqual(error.code, "conflicts_corrupted")
                    self.assertIn(".conflicts.json", error.message)
                    self.assertIn("修复", error.message)
                    self.assertEqual(self.read_bytes(path), raw)
                self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_rejects_invalid_data_and_project_mismatch(self):
        path = self.conflicts_path()
        with self.subTest(case="invalid-new-data"):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.write_conflict_file(
                    self.root,
                    valid_data(records=[valid_record(status="未知状态")]),
                )
            self.assertEqual(ctx.exception.code, "conflicts_corrupted")
            self.assertFalse(os.path.exists(path))
        with self.subTest(case="project-mismatch"):
            old = valid_data()
            self.write_json(old)
            before = self.read_bytes(path)
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.write_conflict_file(
                    self.root, valid_data(project="other-case")
                )
            self.assertEqual(ctx.exception.code, "project_mismatch")
            self.assertEqual(self.read_bytes(path), before)
            self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_first_create_project_must_match_root(self):
        root_basename = os.path.basename(os.path.realpath(self.root))
        path = self.conflicts_path()
        mismatched = valid_data(project=root_basename + "-other")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.write_conflict_file(self.root, mismatched)
        self.assertEqual(ctx.exception.code, "project_mismatch")
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(os.path.realpath(self.root)))

        matched = valid_data(project=root_basename)
        result = conflict_store.write_conflict_file(self.root, matched)
        self.assertTrue(result["file_created"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).project, root_basename
        )

    def test_fr038_write_conflict_file_replace_failure_keeps_old_bytes(self):
        old = valid_data()
        path = self.write_bytes(
            json.dumps(old, ensure_ascii=False, indent=2).encode("utf-8")
        )
        before = self.read_bytes(path)

        def fail_replace(source, target):
            raise OSError("注入故障：替换失败")

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=fail_replace
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.write_conflict_file(
                    self.root,
                    valid_data(records=[resolved_record(status="已处理", choice="以新为准")]),
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertEqual(self.read_bytes(path), before)
        self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_replace_failure_does_not_create_file(self):
        path = self.conflicts_path()

        def fail_replace(source, target):
            raise OSError("注入故障：替换失败")

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=fail_replace
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.write_conflict_file(
                    self.root, valid_data(), project=PROJECT
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(os.path.realpath(self.root)))

    def test_fr040_build_changelog_text_creates_and_appends(self):
        self.assertEqual(
            conflict_store.CHANGELOG_HEADER,
            ("日期", "变更内容", "影响文件", "操作人", "备注"),
        )
        # 缺失日志：按模板创建表头后追加
        created = conflict_store.build_changelog_text(None, LOG_ROW)
        self.assertIn("| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |", created)
        rows = self.log_rows(created)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["日期"], "2026-12-15")
        self.assertIn("cf-0123456789abcdef", rows[0]["变更内容"])
        self.assertIn("以新为准", rows[0]["变更内容"])
        self.assertIn(".conflicts.json", rows[0]["影响文件"])
        self.assertEqual(rows[0]["操作人"], "张警官")
        self.assertEqual(rows[0]["备注"], "依据 Z-017；备注")

        # 已有日志：追加在表尾，历史行逐字不变
        appended = conflict_store.build_changelog_text(
            OLD_LOG_TEXT,
            ("2026-12-15", "冲突新增", ".conflicts.json", "张警官", "备注2"),
        )
        self.assertTrue(appended.startswith(OLD_LOG_TEXT))
        rows = self.log_rows(appended)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["变更内容"], "旧记录")
        self.assertEqual(rows[1]["变更内容"], "冲突新增")

        # 行形状非法是调用方用法错误（ValueError），不是契约错误码
        for bad in ("| 2026-12-15 | 少列 |", "| a | b |\n| c | d |", ("只有", "四", "列", "了")):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    conflict_store.build_changelog_text(OLD_LOG_TEXT, bad)
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.build_changelog_text(
                None,
                ("a", "b", "c", "d", "e"),
                template_text="# 无表格\n",
            )
        self.assertEqual(ctx.exception.code, "commit_failed")

    def test_fr041_build_changelog_text_rejects_all_line_separators(self):
        separators = (
            "\n", "\r", "\r\n", "\v", "\f",
            "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029",
        )
        for sep in separators:
            with self.subTest(sep=repr(sep), form="string-row"):
                row = "| 2026-12-15 | 冲突%s新增 | .conflicts.json | 张警官 | 备注 |" % sep
                with self.assertRaises(ValueError):
                    conflict_store.build_changelog_text(OLD_LOG_TEXT, row)
            with self.subTest(sep=repr(sep), form="tuple-cell"):
                row = (
                    "2026-12-15",
                    "冲突%s新增" % sep,
                    ".conflicts.json",
                    "张警官",
                    "备注",
                )
                with self.assertRaises(ValueError):
                    conflict_store.build_changelog_text(OLD_LOG_TEXT, row)

    def test_fr040_commit_conflict_with_log_writes_both_files_atomically(self):
        old_data = valid_data()
        self.write_json(old_data)
        old_log_bytes = OLD_LOG_TEXT.encode("utf-8")
        log_path = self.write_bytes(old_log_bytes, self.changelog_path())
        new_data = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )

        result = conflict_store.commit_conflict_with_log(
            self.root, new_data, LOG_ROW
        )

        self.assertTrue(result["written"])
        self.assertFalse(result["dry_run"])
        self.assertFalse(result["file_created"])
        self.assertEqual(result["changelog_path"], log_path)
        self.assertEqual(self.read_bytes(self.conflicts_path()), result["conflicts_text"].encode("utf-8"))
        new_log_bytes = self.read_bytes(log_path)
        self.assertTrue(new_log_bytes.startswith(old_log_bytes))
        self.assertEqual(new_log_bytes, result["changelog_text"].encode("utf-8"))
        rows = self.log_rows(new_log_bytes.decode("utf-8"))
        self.assertEqual([row["变更内容"] for row in rows[:1]], ["旧记录"])
        self.assertEqual(len(rows), 2)
        self.assertIn("cf-0123456789abcdef", rows[1]["变更内容"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records,
            new_data["records"],
        )
        self.assertEqual([], self.temp_entries())
        self.assertEqual(
            sorted(os.listdir(os.path.realpath(self.root))),
            sorted([".conflicts.json", CHANGELOG]),
        )

    def test_fr040_commit_conflict_with_log_creates_missing_log_and_preserves_bom(self):
        new_data = valid_data(records=[resolved_record(status="已处理", choice="以新为准")])
        log_path = self.changelog_path()
        self.assertFalse(os.path.exists(log_path))
        conflict_store.commit_conflict_with_log(
            self.root, new_data, LOG_ROW, project=PROJECT
        )
        raw = self.read_bytes(log_path)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
        rows = self.log_rows(raw.decode("utf-8"))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["操作人"], "张警官")

        # 已有 BOM + CRLF 的日志：旧字节前缀与原 BOM 保留，只追加一行
        self.write_json(new_data)
        bom_log = b"\xef\xbb\xbf" + OLD_LOG_TEXT.encode("utf-8")
        self.write_bytes(bom_log, log_path)
        second = valid_data(
            records=[
                resolved_record(status="已处理", choice="以新为准"),
                resolved_record(key=KEY + "|2", status="已处理", choice="以旧为准"),
            ]
        )
        row2 = "| 2026-12-15 | 冲突第二条 | .conflicts.json；研判/x.md | 张警官 | 备注 |"
        conflict_store.commit_conflict_with_log(self.root, second, row2)
        after = self.read_bytes(log_path)
        self.assertTrue(after.startswith(bom_log))
        self.assertTrue(after.startswith(b"\xef\xbb\xbf"))
        self.assertFalse(after[3:].startswith(b"\xef\xbb\xbf"))
        self.assertEqual(len(self.log_rows(after.decode("utf-8-sig"))), 2)
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_conflict_with_log_dry_run_zero_change(self):
        PATH_JSON = self.conflicts_path()
        data = valid_data()
        new_data = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        # 两个文件都不存在
        result = conflict_store.commit_conflict_with_log(
            self.root, new_data, LOG_ROW, project=PROJECT, dry_run=True
        )
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["written"])
        self.assertIs(result["file_created"], False)
        self.assertFalse(os.path.exists(PATH_JSON))
        self.assertFalse(os.path.exists(self.changelog_path()))
        self.assertEqual([], os.listdir(os.path.realpath(self.root)))
        self.assertIn("cf-0123456789abcdef", result["changelog_text"])
        self.assertIn("变更内容", result["changelog_text"])

        # 两个文件都存在
        old_json_bytes = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        self.write_bytes(old_json_bytes, PATH_JSON)
        old_log_bytes = OLD_LOG_TEXT.encode("utf-8")
        self.write_bytes(old_log_bytes, self.changelog_path())
        result = conflict_store.commit_conflict_with_log(
            self.root, new_data, LOG_ROW, dry_run=True
        )
        self.assertFalse(result["file_created"])
        self.assertEqual(self.read_bytes(PATH_JSON), old_json_bytes)
        self.assertEqual(self.read_bytes(self.changelog_path()), old_log_bytes)
        self.assertEqual([], self.temp_entries())
        self.assertIn("冲突 cf-0123456789abcdef", result["changelog_text"])

    def test_fr041_commit_conflict_with_log_corrupted_json_rejected_zero_write(self):
        bad = b"{broken"
        self.write_bytes(bad)
        old_log = OLD_LOG_TEXT.encode("utf-8")
        log_path = self.changelog_path()
        # 日志缺失时也不得创建
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.commit_conflict_with_log(
                self.root, valid_data(), LOG_ROW
            )
        self.assertEqual(ctx.exception.code, "conflicts_corrupted")
        self.assertEqual(self.read_bytes(self.conflicts_path()), bad)
        self.assertFalse(os.path.exists(log_path))
        self.assertEqual([], self.temp_entries())
        # 已有日志时零改动
        self.write_bytes(old_log, log_path)
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.commit_conflict_with_log(
                self.root, valid_data(), LOG_ROW, dry_run=True
            )
        self.assertEqual(ctx.exception.code, "conflicts_corrupted")
        self.assertEqual(self.read_bytes(self.conflicts_path()), bad)
        self.assertEqual(self.read_bytes(log_path), old_log)

    def test_fr041_commit_conflict_with_log_second_replace_failure_rolls_back_both(self):
        old_data = valid_data()
        old_json_bytes = json.dumps(old_data, ensure_ascii=False, indent=2).encode("utf-8")
        json_path = self.write_bytes(old_json_bytes)
        old_log_bytes = OLD_LOG_TEXT.encode("utf-8")
        log_path = self.write_bytes(old_log_bytes, self.changelog_path())
        new_data = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        real_replace = os.replace
        calls = []

        def flaky_replace(source, target):
            calls.append(target)
            if len(calls) == 2:
                raise OSError("注入故障：第二个文件替换失败")
            return real_replace(source, target)

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=flaky_replace
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.commit_conflict_with_log(
                    self.root, new_data, LOG_ROW
                )
        error = ctx.exception
        self.assertEqual(error.code, "commit_failed")
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.read_bytes(json_path), old_json_bytes)
        self.assertEqual(self.read_bytes(log_path), old_log_bytes)
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_conflict_with_log_failure_removes_created_files(self):
        json_path = self.conflicts_path()
        log_path = self.changelog_path()
        new_data = valid_data()
        real_replace = os.replace
        calls = []

        def flaky_replace(source, target):
            calls.append(target)
            if len(calls) == 2:
                raise OSError("注入故障：第二个文件替换失败")
            return real_replace(source, target)

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=flaky_replace
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.commit_conflict_with_log(
                    self.root, new_data, LOG_ROW, project=PROJECT
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertFalse(os.path.exists(json_path))
        self.assertFalse(os.path.exists(log_path))
        self.assertEqual([], os.listdir(os.path.realpath(self.root)))

    def test_fr041_commit_conflict_with_log_staging_failure_changes_nothing(self):
        old_data = valid_data()
        old_json_bytes = json.dumps(old_data, ensure_ascii=False, indent=2).encode("utf-8")
        json_path = self.write_bytes(old_json_bytes)
        old_log_bytes = OLD_LOG_TEXT.encode("utf-8")
        log_path = self.write_bytes(old_log_bytes, self.changelog_path())
        new_data = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        real_mkstemp = tempfile.mkstemp
        calls = []

        def flaky_mkstemp(*args, **kwargs):
            calls.append(kwargs)
            if len(calls) == 2:
                raise OSError("注入故障：第二个临时文件创建失败")
            return real_mkstemp(*args, **kwargs)

        with mock.patch.object(
            conflict_store.tempfile, "mkstemp", side_effect=flaky_mkstemp
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.commit_conflict_with_log(
                    self.root, new_data, LOG_ROW
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertEqual(self.read_bytes(json_path), old_json_bytes)
        self.assertEqual(self.read_bytes(log_path), old_log_bytes)
        self.assertEqual([], self.temp_entries())
        # 临时文件按目标名命名（沿用 fsops 模式）
        prefixes = [entry.get("prefix") for entry in calls]
        self.assertEqual(
            prefixes, [".conflicts.json.", ".变更日志.md."]
        )
        self.assertEqual({entry.get("suffix") for entry in calls}, {".tmp"})
        self.assertEqual({entry.get("dir") for entry in calls}, {os.path.realpath(self.root)})

    def test_fr040_commit_conflict_with_log_malformed_changelog_is_commit_failed(self):
        old_data = valid_data()
        old_json_bytes = json.dumps(old_data, ensure_ascii=False, indent=2).encode("utf-8")
        json_path = self.write_bytes(old_json_bytes)
        bad_log = "# 变更日志\n\n没有表格。\n".encode("utf-8")
        log_path = self.write_bytes(bad_log, self.changelog_path())
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.commit_conflict_with_log(
                self.root,
                valid_data(records=[resolved_record(status="已处理", choice="以新为准")]),
                LOG_ROW,
            )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertEqual(self.read_bytes(json_path), old_json_bytes)
        self.assertEqual(self.read_bytes(log_path), bad_log)
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_conflict_with_log_rejects_bad_row_without_write(self):
        old_data = valid_data()
        old_json_bytes = json.dumps(old_data, ensure_ascii=False, indent=2).encode("utf-8")
        json_path = self.write_bytes(old_json_bytes)
        old_log_bytes = OLD_LOG_TEXT.encode("utf-8")
        log_path = self.write_bytes(old_log_bytes, self.changelog_path())
        bad_rows = (
            "| 列不够 |",
            "| 2026-12-15 | 冲突\u2028新增 | .conflicts.json | 张警官 | 备注 |",
            ("2026-12-15", "冲突\u2029新增", ".conflicts.json", "张警官", "备注"),
        )
        for bad_row in bad_rows:
            with self.subTest(bad_row=bad_row):
                with self.assertRaises(ValueError):
                    conflict_store.commit_conflict_with_log(
                        self.root,
                        valid_data(records=[resolved_record(status="已处理", choice="以新为准")]),
                        bad_row,
                    )
                self.assertEqual(self.read_bytes(json_path), old_json_bytes)
                self.assertEqual(self.read_bytes(log_path), old_log_bytes)
                self.assertEqual([], self.temp_entries())


class ConflictsCliCandidatesTest(unittest.TestCase):
    """feat 026，T004：``conflicts.py check`` 无 judgments 的候选抽取模式。

    覆盖：零 LLM/纯规则实体锚点匹配、权威序（结构化台账 > 已定稿结论文档 >
    材料原文只读）、硬属性机械差异直接定级、语义候选、空/坏输入错误信封与
    退出码、重跑确定性、``--dry-run``/候选期零写入。
    """

    P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
    A_LEDGER = "研判/00-研判索引.md"
    Z_LEDGER = "摘录/00-材料摘录台账.md"
    P_HEADER = ("P编号", "姓名", "别名", "身份", "角色/层级", "单位/组织", "状态", "关联L/E", "对象页", "备注")
    A_HEADER = ("A编号", "日期", "主题/问题", "输入E/F/A", "推理摘要", "结论（事实说明什么）", "新线索L", "置信度", "状态", "产出/下一步", "复核人")
    Z_HEADER = ("摘录号", "M编号", "材料类型", "时间", "主体", "要点（事实）", "原文定位", "可作证据", "状态")
    P_ROW = "| P001 | 张三 | 三哥 | 嫌疑人 | 主犯 | 某公司 | 在逃 | E001 | 02-人员档案/P001-张三.md | 身份证号 110101199001011234（未实名核验） |"
    NEW_PATH = "专案协同/07-抓捕筹备/05-人员研判报告.md"
    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    DATA_KEYS = {"mode", "dry_run", "project", "operation", "compared_count", "candidates"}
    CANDIDATE_KEYS = {"candidate_id", "anchor", "attribute", "mode", "new_side", "old_side", "evidence", "hard"}
    FIXED_PREFIX = "本次未完成冲突比对"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "case-2026-001")
        os.makedirs(self.root)
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [self.P_ROW])

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- helpers ----------

    def _module(self):
        from scripts import conflicts

        return conflicts

    def write_text(self, rel_path, text):
        path = os.path.join(self.root, rel_path)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def write_ledger(self, rel_path, header, rows):
        lines = ["| " + " | ".join(header) + " |", "|" + "|".join(["---"] * len(header)) + "|"]
        lines.extend(rows)
        return self.write_text(rel_path, "\n".join(lines) + "\n")

    def write_json_input(self, payload, name="input.json"):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def item(
        self,
        anchor_kind="person",
        anchor_id="P001",
        attribute="身份",
        quote="张三（P001）身份为群众",
        path=None,
        location="结论",
        facts=None,
        evidence=None,
    ):
        return {
            "anchor": {"kind": anchor_kind, "id": anchor_id},
            "attribute": attribute,
            "side": {"path": path or self.NEW_PATH, "location": location, "quote": quote},
            "facts": {} if facts is None else facts,
            "evidence": ["Z-017", "M-023"] if evidence is None else evidence,
        }

    def run_cli(self, argv):
        conflicts = self._module()
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        payload = json.loads(raw)
        return code, payload, raw, err.getvalue()

    def run_check(self, items, operation="person_report", extra=None, input_path=None):
        payload = {"items": items}
        path = input_path or self.write_json_input(payload)
        argv = ["check", "--root", self.root, "--operation", operation, "--input", path]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, self.root).replace("\\", "/")
                with io.open(full, "rb") as handle:
                    result[rel] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def conflicts_path(self):
        return os.path.join(self.root, ".conflicts.json")

    def assert_envelope(self, payload):
        self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
        self.assertIsInstance(payload["ok"], bool)
        self.assertIsInstance(payload["code"], str)
        self.assertIsInstance(payload["message"], str)
        self.assertIsInstance(payload["data"], dict)
        self.assertIsInstance(payload["warnings"], list)
        self.assertIsInstance(payload["errors"], list)

    def assert_failure(self, code, payload, raw, expected_exit, expected_code):
        self.assertEqual(code, expected_exit)
        self.assert_envelope(payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], expected_code)
        self.assertTrue(payload["message"].startswith(self.FIXED_PREFIX), payload["message"])
        self.assertEqual({}, payload["data"])
        self.assertTrue(raw.lstrip().startswith("{"))

    # ---------- candidates / extraction / grading ----------

    def test_fr015_empty_items_returns_candidates_and_zero_write(self):
        before = self.snapshot()
        code, payload, raw, _ = self.run_check([])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["code"], "ok")
        self.assertEqual(payload["message"], "")
        self.assertEqual(set(payload["data"].keys()), self.DATA_KEYS)
        self.assertEqual(
            payload["data"],
            {
                "mode": "candidates",
                "dry_run": False,
                "project": "case-2026-001",
                "operation": "person_report",
                "compared_count": 0,
                "candidates": [],
            },
        )
        self.assertEqual([], payload["warnings"])
        self.assertEqual([], payload["errors"])
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())
        self.assertIn('"mode": "candidates"', raw)
        self.assertNotIn("file_created", payload["data"])

    def test_fr016_person_hard_conflict_direct_grading_and_utf8_output(self):
        item = self.item(
            anchor_kind="person",
            anchor_id="P001",
            attribute="身份",
            quote="张三（P001）身份为群众",
            facts={"身份": "群众"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        data = payload["data"]
        self.assertEqual(data["mode"], "candidates")
        self.assertEqual(data["compared_count"], 1)
        self.assertEqual(len(data["candidates"]), 1)
        candidate = data["candidates"][0]
        self.assertEqual(set(candidate.keys()), self.CANDIDATE_KEYS)
        self.assertRegex(candidate["candidate_id"], r"^cp-[0-9a-f]{16}$")
        self.assertEqual(candidate["anchor"], {"kind": "person", "id": "P001"})
        self.assertEqual(candidate["attribute"], "身份")
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["new_side"], item["side"])
        self.assertEqual(
            candidate["old_side"],
            {
                "path": self.P_LEDGER,
                "location": "P001",
                "quote": self.P_ROW,
            },
        )
        self.assertEqual(candidate["evidence"], ["Z-017", "M-023"])
        self.assertEqual(set(candidate["hard"].keys()), {"type", "confidence", "reason"})
        self.assertEqual(candidate["hard"]["type"], "硬冲突")
        self.assertEqual(candidate["hard"]["confidence"], "须处理")
        self.assertIn("身份", candidate["hard"]["reason"])
        self.assertIn("群众", candidate["hard"]["reason"])
        self.assertIn("嫌疑人", candidate["hard"]["reason"])
        self.assertIn("硬冲突", raw)
        self.assertNotIn("\\u786c", raw)
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr016_status_mechanical_mismatch_is_hard(self):
        item = self.item(attribute="状态", quote="张三已到案", facts={"状态": "已到案"})
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0)
        candidate = payload["data"]["candidates"][0]
        self.assertEqual(candidate["attribute"], "状态")
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["hard"]["type"], "硬冲突")
        self.assertIn("在逃", candidate["hard"]["reason"])
        self.assertIn("已到案", candidate["hard"]["reason"])

    def test_fr014_conclusion_like_status_is_semantic_candidate(self):
        # 契约示例：attribute=状态、facts.状态=不涉案 表达的是结论，不是受控结构化状态值。
        item = self.item(
            attribute="状态",
            quote="张三（P001）不涉案",
            facts={"状态": "不涉案"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["attribute"], "状态")
        self.assertEqual(candidate["mode"], "semantic")
        self.assertIsNone(candidate["hard"])
        self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
        self.assertEqual(candidate["old_side"]["location"], "P001")
        self.assertIsNone(candidate["hard"])

    def test_fr015_same_anchor_multiple_attributes_and_semantic(self):
        items = [
            self.item(attribute="结论", quote="张三（P001）不涉案", facts={}),
            self.item(attribute="文句", quote="张三称案发时不在现场", facts={}),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        data = payload["data"]
        self.assertEqual(data["compared_count"], 2)
        self.assertEqual(len(data["candidates"]), 2)
        self.assertEqual([c["attribute"] for c in data["candidates"]], ["结论", "文句"])
        for candidate in data["candidates"]:
            self.assertEqual(candidate["mode"], "semantic")
            self.assertIsNone(candidate["hard"])
            self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
            self.assertEqual(candidate["old_side"]["quote"], self.P_ROW)
            self.assertTrue(candidate["new_side"]["quote"])
            self.assertTrue(candidate["new_side"]["path"])
            self.assertTrue(candidate["new_side"]["location"])
        self.assertNotEqual(
            data["candidates"][0]["candidate_id"], data["candidates"][1]["candidate_id"]
        )

    def test_fr016_facts_non_item_attribute_grades_hard_without_false_positive(self):
        # facts 中非当前 attribute 的非空硬属性也必须参与机械比对。
        item = self.item(
            attribute="结论",
            quote="张三（P001）涉案",
            facts={"身份": "群众"},
        )
        code, payload, _, _ = self.run_check([item])
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        hard = [candidate for candidate in candidates if candidate["mode"] == "hard"]
        self.assertEqual(len(hard), 1)
        candidate = hard[0]
        self.assertEqual(candidate["attribute"], "身份")
        self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
        self.assertEqual(candidate["old_side"]["location"], "P001")
        self.assertEqual(candidate["old_side"]["quote"], self.P_ROW)
        self.assertEqual(candidate["hard"]["type"], "硬冲突")
        self.assertEqual(candidate["hard"]["confidence"], "须处理")
        for needle in ("身份", "群众", "嫌疑人"):
            self.assertIn(needle, candidate["hard"]["reason"])
        self.assertEqual(
            [c["attribute"] for c in candidates if c["mode"] == "semantic"], ["结论"]
        )

        # 无误报：facts 值与旧侧一致时，不产出身份硬冲突。
        matching_main = self.item(
            attribute="身份",
            quote="张三（P001）身份为嫌疑人",
            facts={"身份": "嫌疑人"},
        )
        code, payload, _, _ = self.run_check([matching_main])
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["candidates"], [])

        matching_other = self.item(
            attribute="结论",
            quote="张三（P001）身份为嫌疑人",
            facts={"身份": "嫌疑人", "状态": None, "金额": ""},
        )
        code, payload, _, _ = self.run_check([matching_other])
        self.assertEqual(code, 0)
        self.assertEqual(
            [c for c in payload["data"]["candidates"] if c["mode"] == "hard"], []
        )
        self.assertEqual(
            [c["attribute"] for c in payload["data"]["candidates"]],
            ["结论"],
        )

    def test_fr016_facts_multiple_hard_fields_sorted_stably(self):
        item = self.item(
            attribute="结论",
            quote="张三（P001）不涉案",
            facts={
                "身份": "群众",
                "状态": "已到案",
                "身份证号": None,
                "金额": "",
            },
        )
        code1, payload1, raw1, _ = self.run_check([item])
        code2, payload2, raw2, _ = self.run_check([item])
        self.assertEqual((code1, code2), (0, 0))
        self.assertEqual(raw1, raw2)
        candidates = payload1["data"]["candidates"]
        hard = [candidate for candidate in candidates if candidate["mode"] == "hard"]
        self.assertEqual(
            [candidate["attribute"] for candidate in hard],
            sorted(["身份", "状态"]),
        )
        for candidate in hard:
            self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
            self.assertEqual(candidate["old_side"]["location"], "P001")
            self.assertEqual(candidate["old_side"]["quote"], self.P_ROW)
        self.assertEqual(
            [c["attribute"] for c in candidates if c["mode"] == "semantic"], ["结论"]
        )

    def test_fr015_matches_name_and_idcard_entity_tokens_and_ignores_unmatched(self):
        items = [
            self.item(anchor_kind="姓名", anchor_id="张三", attribute="身份", facts={"身份": "群众"}),
            self.item(
                anchor_kind="身份证",
                anchor_id="110101199001011234",
                attribute="身份",
                facts={"身份": "群众"},
            ),
            self.item(anchor_kind="person", anchor_id="P999", attribute="身份", facts={"身份": "群众"}),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        data = payload["data"]
        self.assertEqual(data["compared_count"], 3)
        self.assertEqual(len(data["candidates"]), 2)
        for candidate in data["candidates"]:
            self.assertEqual(candidate["mode"], "hard")
            self.assertEqual(candidate["old_side"]["location"], "P001")
            self.assertEqual(candidate["old_side"]["quote"], self.P_ROW)

    def test_fr015_entity_token_boundaries_reject_longer_ids_and_names(self):
        p0010_row = "| P0010 | 张三丰 |  | 群众 |  | 某公司 | 正常 |  |  |  |"
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [p0010_row])
        doc_rel = "研判/02-综合研判/A010-长姓名.md"
        doc_line = "张三丰（P0010）不涉案。"
        self.write_text(
            doc_rel,
            "---\nstatus: 已证实\n---\n# 长姓名\n\n%s\n" % doc_line,
        )
        items = [
            self.item(
                anchor_kind="person",
                anchor_id="P001",
                attribute="结论",
                quote="张三（P001）涉案",
                facts={},
            ),
            self.item(
                anchor_kind="姓名",
                anchor_id="张三",
                attribute="结论",
                quote="张三涉案",
                facts={},
            ),
            self.item(
                anchor_kind="person",
                anchor_id="P0010",
                attribute="身份",
                quote="张三丰（P0010）身份为嫌疑人",
                facts={"身份": "嫌疑人"},
            ),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        data = payload["data"]
        self.assertEqual(data["compared_count"], 3)
        self.assertEqual(len(data["candidates"]), 1)
        candidate = data["candidates"][0]
        self.assertEqual(candidate["anchor"], {"kind": "person", "id": "P0010"})
        self.assertEqual(candidate["attribute"], "身份")
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
        self.assertEqual(candidate["old_side"]["location"], "P0010")
        self.assertEqual(candidate["old_side"]["quote"], p0010_row)

    def test_fr015_entity_token_boundaries_allow_exact_text_match(self):
        p0010_row = "| P0010 | 张三丰 |  | 群众 |  | 某公司 | 正常 |  |  |  |"
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [p0010_row])
        doc_rel = "研判/02-综合研判/A009-合法匹配.md"
        doc_line = "张三（P001）不涉案。"
        self.write_text(
            doc_rel,
            "---\nstatus: 已证实\n---\n# 合法匹配\n\n%s\n" % doc_line,
        )
        items = [
            self.item(
                anchor_kind="person",
                anchor_id="P001",
                attribute="结论",
                quote="张三（P001）涉案",
                facts={},
            ),
            self.item(
                anchor_kind="姓名",
                anchor_id="张三",
                attribute="结论",
                quote="张三涉案",
                facts={},
            ),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 2)
        for candidate in candidates:
            self.assertEqual(candidate["mode"], "semantic")
            self.assertEqual(candidate["old_side"]["path"], doc_rel)
            self.assertEqual(candidate["old_side"]["quote"], doc_line)
            self.assertTrue(candidate["old_side"]["location"].startswith("第"))

    def test_fr015_cjk_prose_mentions_match_doc_old_side(self):
        p0010_row = "| P0010 | 张三丰 |  | 群众 |  | 某公司 | 正常 |  |  |  |"
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [p0010_row])
        doc_rel = "研判/02-综合研判/A020-口述.md"
        item = self.item(
            anchor_kind="姓名",
            anchor_id="张三",
            attribute="结论",
            quote="张三涉案",
            facts={},
        )
        for line in (
            "经询问张三，其称仅负责取款。",
            "张三系该案证人。",
            "张三供述其未参与。",
            "张三，男，某公司员工。",
            "张三（P001）不涉案。",
        ):
            with self.subTest(line=line):
                self.write_text(
                    doc_rel,
                    "---\nstatus: 已证实\n---\n# 口述\n\n%s\n" % line,
                )
                code, payload, raw, _ = self.run_check([item])
                self.assertEqual(code, 0, raw)
                candidates = payload["data"]["candidates"]
                self.assertEqual(len(candidates), 1, payload)
                candidate = candidates[0]
                self.assertEqual(candidate["mode"], "semantic")
                self.assertEqual(candidate["old_side"]["path"], doc_rel)
                self.assertEqual(candidate["old_side"]["quote"], line)

    def test_fr015_registered_longer_name_blocks_prose_mention(self):
        p0010_row = "| P0010 | 张三丰 |  | 群众 |  | 某公司 | 正常 |  |  |  |"
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [p0010_row])
        doc_rel = "研判/02-综合研判/A021-长姓名.md"
        doc_line = "经询问张三丰，其称仅负责取款。"
        self.write_text(
            doc_rel,
            "---\nstatus: 已证实\n---\n# 长姓名\n\n%s\n" % doc_line,
        )
        item = self.item(
            anchor_kind="姓名",
            anchor_id="张三",
            attribute="结论",
            quote="张三涉案",
            facts={},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

    def test_fr007_authority_order_and_read_only_material(self):
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [self.P_ROW])
        finalized_rel = "研判/02-综合研判/A002-身份冒用.md"
        finalized_line = "李四（P002）不涉案，系错误身份认定。"
        self.write_text(
            finalized_rel,
            "---\nstatus: 已证实\n---\n# 身份冒用研判\n\n%s\n" % finalized_line,
        )
        draft_rel = "研判/02-综合研判/A003-草稿.md"
        self.write_text(
            draft_rel,
            "---\nstatus: 草稿\n---\n# 草稿\n\n赵六（P004）不涉案。\n",
        )
        self.write_text("材料/99-其他/笔录.txt", "王五（P003）不涉案。\n")
        items = [
            self.item(anchor_id="P001", attribute="身份", facts={"身份": "群众"}),
            self.item(anchor_id="P002", attribute="结论", quote="李四（P002）涉案", facts={}),
            self.item(anchor_id="P003", attribute="结论", quote="王五（P003）涉案", facts={}),
            self.item(anchor_id="P004", attribute="结论", quote="赵六（P004）涉案", facts={}),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        data = payload["data"]
        self.assertEqual(data["compared_count"], 4)
        self.assertEqual(len(data["candidates"]), 2)
        first, second = data["candidates"]
        self.assertEqual(first["anchor"]["id"], "P001")
        self.assertEqual(first["old_side"]["path"], self.P_LEDGER)
        self.assertEqual(first["old_side"]["quote"], self.P_ROW)
        self.assertEqual(second["anchor"]["id"], "P002")
        self.assertEqual(second["old_side"]["path"], finalized_rel)
        self.assertTrue(second["old_side"]["location"].startswith("第"))
        self.assertEqual(second["old_side"]["quote"], finalized_line)
        self.assertEqual(second["mode"], "semantic")

    def test_fr007_structured_ledger_beats_finalized_doc_without_attribute_column(self):
        self.write_text(
            "研判/02-综合研判/A005-人员结论.md",
            "---\nstatus: 已证实\n---\n# 人员结论\n\n张三（P001）不涉案。\n",
        )
        item = self.item(anchor_id="P001", attribute="结论", quote="张三（P001）涉案", facts={})
        code, payload, _, _ = self.run_check([item])
        self.assertEqual(code, 0)
        candidate = payload["data"]["candidates"][0]
        self.assertEqual(candidate["mode"], "semantic")
        self.assertEqual(candidate["old_side"]["path"], self.P_LEDGER)
        self.assertEqual(candidate["old_side"]["location"], "P001")
        self.assertEqual(candidate["old_side"]["quote"], self.P_ROW)

    def test_fr007_structured_research_ledger_beats_finalized_document(self):
        a_row = "| A001 | 2026-12-01 | 张三身份核查 | E001 | 核对户籍 | 张三（P001）系犯罪嫌疑人 |  | 高 | 已证实 | 继续侦查 | 李警官 |"
        self.write_ledger(self.A_LEDGER, self.A_HEADER, [a_row])
        self.write_text(
            "研判/02-综合研判/A001-身份核查.md",
            "---\nstatus: 已证实\n---\n# 身份核查\n\n张三（P001）不涉案。\n",
        )
        item = self.item(anchor_id="P001", attribute="结论", quote="张三（P001）不涉案", facts={})
        code, payload, _, _ = self.run_check([item])
        self.assertEqual(code, 0)
        candidate = payload["data"]["candidates"][0]
        self.assertEqual(candidate["mode"], "semantic")
        self.assertEqual(candidate["old_side"]["path"], self.A_LEDGER)
        self.assertEqual(candidate["old_side"]["location"], "A001")
        self.assertEqual(candidate["old_side"]["quote"], a_row)

    def test_fr007_finalized_doc_frontmatter_draft_with_a_index_finalized(self):
        a_rows = [
            "| A006 | 2026-12-02 | 主题复核 | E001 | 核对材料 | 相关对象待进一步核实 |  | 高 | 已证实 | 继续侦查 | 李警官 |",
            "| A007 | 2026-12-02 | 在研主题 | E001 | 核对材料 | 在研结论 |  | 中 | 分析中 | 继续侦查 | 李警官 |",
        ]
        self.write_ledger(self.A_LEDGER, self.A_HEADER, a_rows)
        finalized_rel = "研判/02-综合研判/A006-主报告.md"
        finalized_line = "李四（P002）不涉案。"
        self.write_text(
            finalized_rel,
            "---\nstatus: 草稿\n---\n# 主报告\n\n%s\n" % finalized_line,
        )
        in_progress_rel = "研判/02-综合研判/A007-在研报告.md"
        self.write_text(
            in_progress_rel,
            "---\nstatus: 草稿\n---\n# 在研报告\n\n王五（P003）不涉案。\n",
        )
        items = [
            self.item(anchor_id="P002", attribute="结论", quote="李四（P002）涉案", facts={}),
            self.item(anchor_id="P003", attribute="结论", quote="王五（P003）涉案", facts={}),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["anchor"]["id"], "P002")
        self.assertEqual(candidate["mode"], "semantic")
        self.assertEqual(candidate["old_side"]["path"], finalized_rel)
        self.assertEqual(candidate["old_side"]["quote"], finalized_line)
        self.assertTrue(candidate["old_side"]["location"].startswith("第"))

    def test_fr007_unfinalized_main_report_and_object_docs_not_authority(self):
        main_rel = "专案协同/07-抓捕筹备/05-人员研判报告.md"
        object_rel = "专案协同/07-抓捕筹备/04-对象资料/P004-赵六.md"
        topic_draft_rel = "研判/01-专题研判/A008-专题草稿.md"
        main_line = "王五（P003）不涉案。"
        object_line = "赵六（P004）不涉案。"
        self.write_text(main_rel, "# 人员研判报告\n\n%s\n" % main_line)
        self.write_text(
            object_rel,
            "---\nstatus: 草稿\n---\n# 对象资料\n\n%s\n" % object_line,
        )
        self.write_text(
            topic_draft_rel,
            "---\nstatus: 草稿\n---\n# 专题草稿\n\n孙八（P005）不涉案。\n",
        )
        items = [
            self.item(
                anchor_id="P003",
                attribute="结论",
                quote="王五（P003）涉案",
                path="研判/02-综合研判/本次拟写报告.md",
                facts={},
            ),
            self.item(
                anchor_id="P004",
                attribute="结论",
                quote="赵六（P004）涉案",
                path="研判/02-综合研判/本次拟写报告.md",
                facts={},
            ),
            self.item(
                anchor_id="P005",
                attribute="结论",
                quote="孙八（P005）涉案",
                path="研判/02-综合研判/本次拟写报告.md",
                facts={},
            ),
        ]
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["candidates"], [])

        # 同一门槛下，标为已定稿的主报告 / 对象资料仍可作为权威旧侧。
        self.write_text(
            main_rel,
            "---\nstatus: 已证实\n---\n# 人员研判报告\n\n%s\n" % main_line,
        )
        self.write_text(
            object_rel,
            "---\nstatus: 已证实\n---\n# 对象资料\n\n%s\n" % object_line,
        )
        code, payload, _, _ = self.run_check(items)
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 2)
        self.assertEqual(candidates[0]["anchor"]["id"], "P003")
        self.assertEqual(candidates[0]["old_side"]["path"], main_rel)
        self.assertEqual(candidates[0]["old_side"]["quote"], main_line)
        self.assertEqual(candidates[1]["anchor"]["id"], "P004")
        self.assertEqual(candidates[1]["old_side"]["path"], object_rel)
        self.assertEqual(candidates[1]["old_side"]["quote"], object_line)

    # ---------- usage / validation / error envelope ----------

    def test_fr005_all_case_operations_accepted_and_unknown_operation_rejected(self):
        for operation in ("oral_entry", "z_d", "person_report", "closeout_plan", "stage_board"):
            with self.subTest(operation=operation):
                code, payload, _, _ = self.run_check([], operation=operation)
                self.assertEqual(code, 0)
                self.assertTrue(payload["ok"])
                self.assertEqual(payload["data"]["operation"], operation)
        code, payload, raw, _ = self.run_check([], operation="register_docs")
        self.assert_failure(code, payload, raw, 2, "unknown_operation")
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr049_bad_json_and_missing_input_exit_2_envelope(self):
        bad_path = os.path.join(self.tmp.name, "bad.json")
        with io.open(bad_path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        code, payload, raw, _ = self.run_cli(
            ["check", "--root", self.root, "--operation", "person_report", "--input", bad_path]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_json")
        missing = os.path.join(self.tmp.name, "missing.json")
        code, payload, raw, _ = self.run_cli(
            ["check", "--root", self.root, "--operation", "person_report", "--input", missing]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_json")
        self.assertIn(self.FIXED_PREFIX, raw)
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr015_invalid_input_shape_exit_1_zero_write(self):
        base = self.item()
        cases = [
            [],
            {},
            {"items": "not-list"},
            {"items": [dict(base, anchor=None)]},
            {"items": [dict(base, anchor={"kind": "person", "id": ""})]},
            {"items": [dict(base, anchor={"kind": "", "id": "P001"})]},
            {"items": [dict(base, attribute="")]},
            {"items": [dict(base, side={"path": self.NEW_PATH, "location": "x", "quote": ""})]},
            {"items": [dict(base, side={"path": "../escape.md", "location": "x", "quote": "q"})]},
            {"items": [dict(base, side={"path": "/abs.md", "location": "x", "quote": "q"})]},
            {"items": [dict(base, side={"path": "a\\b.md", "location": "x", "quote": "q"})]},
            {"items": [dict(base, evidence="Z-017")]},
            {"items": [dict(base, evidence=[""])]},
            {"items": [dict(base, facts=[])]},
            {"items": [dict(base, facts={"状态": 1})]},
        ]
        before = self.snapshot()
        for index, payload_in in enumerate(cases):
            with self.subTest(payload_in=payload_in):
                path = self.write_json_input(payload_in, name="invalid-%d.json" % index)
                code, payload, raw, _ = self.run_cli(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "person_report",
                        "--input",
                        path,
                    ]
                )
                self.assert_failure(code, payload, raw, 1, "invalid_input")
                self.assertFalse(os.path.exists(self.conflicts_path()))
                self.assertEqual(before, self.snapshot())

    def test_fr038_root_invalid_corrupted_file_and_project_rules(self):
        missing_root = os.path.join(self.tmp.name, "missing-root")
        input_path = self.write_json_input({"items": []})
        code, payload, raw, _ = self.run_cli(
            ["check", "--root", missing_root, "--operation", "person_report", "--input", input_path]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_root")

        file_root = os.path.join(self.tmp.name, "root-file")
        with io.open(file_root, "w", encoding="utf-8") as handle:
            handle.write("x")
        code, payload, raw, _ = self.run_cli(
            ["check", "--root", file_root, "--operation", "person_report", "--input", input_path]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_root")

        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            handle.write("{")
        corrupt_before = self.snapshot()
        code, payload, raw, _ = self.run_check([])
        self.assert_failure(code, payload, raw, 1, "conflicts_corrupted")
        self.assertEqual(corrupt_before, self.snapshot())

        os.remove(self.conflicts_path())
        data = {
            "version": 1,
            "project": "existing-case",
            "records": [],
        }
        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False)
        existing_before = self.snapshot()
        code, payload, _, _ = self.run_check([])
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["project"], "existing-case")
        code, payload, raw, _ = self.run_check(
            [],
            extra=["--project", "case-2026-001"],
        )
        self.assert_failure(code, payload, raw, 1, "project_mismatch")
        self.assertEqual(existing_before, self.snapshot())

        os.remove(self.conflicts_path())
        code, payload, _, _ = self.run_check([], extra=["--project", "custom-project"])
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["project"], "custom-project")
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr015_stdin_input_supported(self):
        payload_in = {"items": [self.item(attribute="身份", facts={"身份": "群众"})]}
        conflicts = self._module()
        out = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(json.dumps(payload_in, ensure_ascii=False))):
            with contextlib.redirect_stdout(out):
                code = conflicts.main(
                    ["check", "--root", self.root, "--operation", "person_report", "--input", "-"]
                )
        payload = json.loads(out.getvalue())
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["compared_count"], 1)
        self.assertEqual(payload["data"]["candidates"][0]["mode"], "hard")

    def test_fr015_help_outputs_json_envelope(self):
        for argv in (["--help"], ["check", "--help"]):
            with self.subTest(argv=argv):
                code, payload, raw, err = self.run_cli(argv)
                self.assertEqual(code, 0)
                self.assert_envelope(payload)
                self.assertTrue(payload["ok"])
                self.assertEqual(payload["code"], "ok")
                self.assertEqual(payload["warnings"], [])
                self.assertEqual(payload["errors"], [])
                self.assertIn("help", payload["data"])
                self.assertIn("check", payload["data"]["help"])
                self.assertEqual(err, "")
                self.assertTrue(raw.lstrip().startswith("{"))
                self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr015_stdout_buffer_writes_utf8_json_envelope(self):
        class BinaryOnlyStdout(object):
            def __init__(self):
                self.buffer = io.BytesIO()

            def write(self, text):
                raise AssertionError("有 buffer 时 JSON 必须直接写 UTF-8 bytes")

            def flush(self):
                pass

        conflicts = self._module()
        input_path = self.write_json_input(
            {
                "items": [
                    self.item(
                        attribute="身份",
                        quote="张三（P001）身份为群众",
                        facts={"身份": "群众"},
                    )
                ]
            }
        )
        stream = BinaryOnlyStdout()
        with mock.patch("sys.stdout", stream):
            code = conflicts.main(
                [
                    "check",
                    "--root",
                    self.root,
                    "--operation",
                    "person_report",
                    "--input",
                    input_path,
                ]
            )
        self.assertEqual(code, 0)
        raw_bytes = stream.buffer.getvalue()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"))
        text = raw_bytes.decode("utf-8")
        payload = json.loads(text)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        candidate = payload["data"]["candidates"][0]
        self.assertEqual(candidate["attribute"], "身份")
        self.assertEqual(candidate["mode"], "hard")
        self.assertIn("硬冲突", text)
        self.assertNotIn("\\u786c", text)

    def test_fr015_check_loads_definition_once_per_command(self):
        conflicts = self._module()
        items = [
            self.item(
                attribute="身份",
                quote="张三（P001）身份为群众",
                facts={"身份": "群众"},
            ),
            self.item(attribute="结论", quote="张三（P001）不涉案", facts={}),
        ]
        input_path = self.write_json_input({"items": items})
        original = conflict_store.load_definition
        calls = []

        def wrapped(*args, **kwargs):
            calls.append((args, kwargs))
            return original(*args, **kwargs)

        with mock.patch.object(
            conflict_store, "load_definition", side_effect=wrapped
        ):
            code, payload, _, _ = self.run_cli(
                [
                    "check",
                    "--root",
                    self.root,
                    "--operation",
                    "person_report",
                    "--input",
                    input_path,
                ]
            )
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(conflicts.__name__, "scripts.conflicts")

    # ---------- determinism / dry-run ----------

    def test_fr038_rerun_determinism_and_dry_run_zero_write(self):
        a_row = "| A001 | 2026-12-01 | 张三身份核查 | E001 | 核对户籍 | 张三（P001）系犯罪嫌疑人 |  | 高 | 已证实 | 继续侦查 | 李警官 |"
        self.write_ledger(self.A_LEDGER, self.A_HEADER, [a_row])
        self.write_text(
            "研判/02-综合研判/A001-身份核查.md",
            "---\nstatus: 已证实\n---\n# 身份核查\n\n张三（P001）不涉案。\n",
        )
        existing = {
            "version": 1,
            "project": "case-2026-001",
            "records": [],
        }
        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            json.dump(existing, handle, ensure_ascii=False, indent=2)
        with io.open(self.conflicts_path(), "rb") as handle:
            original_conflict_bytes = handle.read()
        items = [
            self.item(attribute="身份", quote="张三（P001）身份为群众", facts={"身份": "群众"}),
            self.item(attribute="结论", quote="张三（P001）不涉案", facts={}),
        ]
        before = self.snapshot()
        code1, payload1, raw1, _ = self.run_check(items, extra=["--dry-run", "--json"])
        code2, payload2, raw2, _ = self.run_check(items, extra=["--dry-run", "--json"])
        code3, payload3, raw3, _ = self.run_check(items)
        self.assertEqual((code1, code2, code3), (0, 0, 0))
        self.assertTrue(payload1["data"]["dry_run"])
        self.assertTrue(payload2["data"]["dry_run"])
        self.assertFalse(payload3["data"]["dry_run"])
        self.assertEqual(raw1, raw2)
        self.assertNotEqual(raw1, raw3)
        strip = lambda data: {k: v for k, v in data.items() if k != "dry_run"}
        self.assertEqual(strip(payload1["data"]), strip(payload2["data"]))
        self.assertEqual(strip(payload1["data"]), strip(payload3["data"]))
        self.assertEqual(payload1["data"]["compared_count"], 2)
        self.assertEqual(len(payload1["data"]["candidates"]), 2)
        self.assertRegex(payload1["data"]["candidates"][0]["candidate_id"], r"^cp-[0-9a-f]{16}$")
        self.assertNotIn("file_created", payload1["data"])
        self.assertEqual(before, self.snapshot())
        self.assertTrue(os.path.exists(self.conflicts_path()))
        with io.open(self.conflicts_path(), "rb") as handle:
            self.assertEqual(handle.read(), original_conflict_bytes)

    def test_fr028_candidate_prompt_is_advisory_exit_zero_does_not_block_flow(self):
        item = self.item(attribute="状态", quote="张三（P001）状态为群众")
        before = self.snapshot()
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["mode"], "candidates")
        self.assertGreaterEqual(len(payload["data"]["candidates"]), 1)
        self.assertEqual(before, self.snapshot(), "提示阶段不写盘也不阻塞原流程")


class ConflictsCliJudgedTest(unittest.TestCase):
    """feat 026，T005：``conflicts.py check --judgments`` 判定期。

    覆盖 FR-008 / FR-014 / FR-016 / FR-017 / FR-018 / FR-019 / FR-020 /
    FR-021 / FR-023 / FR-031 / FR-035 / FR-036 / FR-038 / FR-049：
    固定结构校验与丢弃告警、双方同候选匹配、置信三档映射、硬/语义合并、
    会话确认清单、无冲突/失败回执、指纹抑制、待核实闭环、幂等、持久化、
    ``--dry-run`` 与不判真伪/不改写结论。
    """

    P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
    A_LEDGER = "研判/00-研判索引.md"
    P_HEADER = (
        "P编号",
        "姓名",
        "别名",
        "身份",
        "角色/层级",
        "单位/组织",
        "状态",
        "关联L/E",
        "对象页",
        "备注",
    )
    P_ROW = "| P001 | 张三 | 三哥 | 嫌疑人 | 主犯 | 某公司 | 在逃 | E001 | 02-人员档案/P001-张三.md | 身份证号 110101199001011234（未实名核验） |"
    P002_ROW = "| P002 | 李四 |  | 证人 |  | 某公司 | 在逃 | E002 | 02-人员档案/P002-李四.md | 无 |"
    NEW_PATH = "专案协同/07-抓捕筹备/05-人员研判报告.md"
    NEW_QUOTE = "张三（P001）不涉案"
    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    JUDGED_DATA_KEYS = {
        "mode",
        "dry_run",
        "project",
        "operation",
        "compared_count",
        "file_created",
        "new_ids",
        "existing_pending",
        "suppressed",
        "conflicts",
        "session_block",
        "receipt",
    }
    RECORD_KEYS = {
        "id",
        "key",
        "status",
        "type",
        "confidence",
        "new_side",
        "old_side",
        "evidence",
        "discovered_at",
        "operation",
        "fingerprint",
        "resolution",
    }
    FIXED_PREFIX = "本次未完成冲突比对"
    FIXED_RECEIPT_PREFIX = "已比对：与专案台账无冲突（比对 "
    CHOICE_LINE = "- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "case-2026-001")
        os.makedirs(self.root)
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [self.P_ROW])
        self._input_counter = 0
        self._judgments_counter = 0

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- helpers ----------

    def _module(self):
        from scripts import conflicts

        return conflicts

    def write_text(self, rel_path, text):
        path = os.path.join(self.root, *rel_path.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def write_ledger(self, rel_path, header, rows):
        lines = [
            "| " + " | ".join(header) + " |",
            "|" + "|".join(["---"] * len(header)) + "|",
        ]
        lines.extend(rows)
        return self.write_text(rel_path, "\n".join(lines) + "\n")

    def write_json_input(self, payload, name):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def write_raw_file(self, name, text):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def item(
        self,
        anchor_kind="person",
        anchor_id="P001",
        attribute="结论",
        quote=None,
        path=None,
        location="结论",
        facts=None,
        evidence=None,
    ):
        return {
            "anchor": {"kind": anchor_kind, "id": anchor_id},
            "attribute": attribute,
            "side": {
                "path": path or self.NEW_PATH,
                "location": location,
                "quote": quote if quote is not None else self.NEW_QUOTE,
            },
            "facts": {} if facts is None else facts,
            "evidence": ["Z-017", "M-023"] if evidence is None else evidence,
        }

    def judgment(
        self,
        ctype="结论矛盾",
        new_quote=None,
        old_quote="嫌疑人",
        new_source=None,
        old_source=None,
        confidence="高",
    ):
        return {
            "类型": ctype,
            "双方引用原文": {
                "本次": new_quote if new_quote is not None else self.NEW_QUOTE,
                "已有": old_quote,
            },
            "双方出处": {
                "本次": new_source
                if new_source is not None
                else (self.NEW_PATH + "#结论"),
                "已有": old_source
                if old_source is not None
                else (self.P_LEDGER + "#P001"),
            },
            "置信度": confidence,
        }

    def run_cli(self, argv):
        conflicts = self._module()
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        payload = json.loads(raw)
        return code, payload, raw, err.getvalue()

    def run_candidates(self, items, operation="person_report", extra=None):
        self._input_counter += 1
        in_path = self.write_json_input(
            {"items": items}, name="input-%d.json" % self._input_counter
        )
        argv = ["check", "--root", self.root, "--operation", operation, "--input", in_path]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def run_judged(
        self,
        items,
        judgments,
        operation="person_report",
        extra=None,
        input_path=None,
        judgments_path=None,
    ):
        if input_path is None:
            self._input_counter += 1
            input_path = self.write_json_input(
                {"items": items}, name="input-%d.json" % self._input_counter
            )
        if judgments_path is None:
            self._judgments_counter += 1
            judgments_path = self.write_json_input(
                {"judgments": judgments},
                name="judgments-%d.json" % self._judgments_counter,
            )
        argv = [
            "check",
            "--root",
            self.root,
            "--operation",
            operation,
            "--input",
            input_path,
            "--judgments",
            judgments_path,
        ]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, self.root).replace("\\", "/")
                with io.open(full, "rb") as handle:
                    result[rel] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def conflicts_path(self):
        return os.path.join(self.root, ".conflicts.json")

    def read_conflicts(self):
        with io.open(self.conflicts_path(), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def mutate_record(self, record_id, status, resolution):
        data = self.read_conflicts()
        for record in data["records"]:
            if record["id"] == record_id:
                record["status"] = status
                record["resolution"] = resolution
                break
        else:
            raise AssertionError("record not found: %s" % record_id)
        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")

    def resolution(self, choice):
        return {
            "choice": choice,
            "date": "2026-12-15",
            "operator": "张警官",
            "note": "",
        }

    def assert_envelope(self, payload):
        self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
        self.assertIsInstance(payload["ok"], bool)
        self.assertIsInstance(payload["code"], str)
        self.assertIsInstance(payload["message"], str)
        self.assertIsInstance(payload["data"], dict)
        self.assertIsInstance(payload["warnings"], list)
        self.assertIsInstance(payload["errors"], list)

    def assert_failure(self, code, payload, raw, expected_exit, expected_code):
        self.assertEqual(code, expected_exit)
        self.assert_envelope(payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], expected_code)
        self.assertTrue(
            payload["message"].startswith(self.FIXED_PREFIX), payload["message"]
        )
        self.assertEqual({}, payload["data"])
        self.assertTrue(raw.lstrip().startswith("{"))

    def assert_judged_data(self, payload, compared_count):
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["code"], "ok")
        self.assertEqual(payload["message"], "")
        data = payload["data"]
        self.assertEqual(set(data.keys()), self.JUDGED_DATA_KEYS)
        self.assertEqual(data["mode"], "judged")
        self.assertEqual(data["project"], "case-2026-001")
        self.assertEqual(data["compared_count"], compared_count)
        return data

    def assert_warning(self, warning, index, rule):
        self.assertIsInstance(warning, str)
        self.assertTrue(
            warning.startswith("judgments[%d]" % index), warning
        )
        self.assertIn(rule, warning)

    def golden_key(self, attribute, old_path, old_location, old_quote, new_quote):
        return "person:P001|%s|%s#%s|%s|%s" % (
            attribute,
            old_path,
            old_location,
            gold_normalize(old_quote),
            gold_normalize(new_quote),
        )

    # ---------- positive judged flow ----------

    def test_fr017_judged_semantic_conflict_persists_record_and_block(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment(
            ctype="结论矛盾",
            new_quote=self.NEW_QUOTE,
            old_quote="嫌疑人",
            confidence="高",
        )
        before = self.snapshot()
        code, payload, raw, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertEqual([], payload["warnings"])
        self.assertEqual([], payload["errors"])
        data = self.assert_judged_data(payload, 1)
        self.assertFalse(data["dry_run"])
        self.assertTrue(data["file_created"])
        self.assertEqual(data["operation"], "person_report")
        self.assertEqual(data["existing_pending"], [])
        self.assertEqual(data["suppressed"], [])
        self.assertIsNone(data["receipt"])
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(set(record.keys()), self.RECORD_KEYS)
        self.assertEqual(record["id"], data["new_ids"][0])
        self.assertRegex(record["id"], r"^cf-[0-9a-f]{16}$")
        expected_key = self.golden_key(
            "结论", self.P_LEDGER, "P001", self.P_ROW, self.NEW_QUOTE
        )
        self.assertEqual(record["key"], expected_key)
        self.assertEqual(
            record["id"], golden_id("case-2026-001", "结论矛盾", expected_key)
        )
        self.assertEqual(record["status"], "待处理")
        self.assertEqual(record["type"], "结论矛盾")
        self.assertEqual(record["confidence"], "须处理")
        self.assertEqual(record["new_side"], item["side"])
        self.assertEqual(
            record["old_side"],
            {"path": self.P_LEDGER, "location": "P001", "quote": self.P_ROW},
        )
        self.assertEqual(record["evidence"], ["Z-017", "M-023"])
        self.assertRegex(
            record["discovered_at"],
            r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$",
        )
        self.assertEqual(
            record["operation"],
            {
                "kind": "person_report",
                "label": "人员研判报告生成确认",
                "session_id": None,
            },
        )
        self.assertEqual(
            record["fingerprint"],
            golden_fingerprint(self.NEW_QUOTE, self.P_ROW, self.P_LEDGER, "P001"),
        )
        self.assertIsNone(record["resolution"])

        # session_block 含编号 / 类型 / 置信 / 本次 / 已有 / 依据 / 四选项
        block = data["session_block"]
        self.assertIsInstance(block, str)
        self.assertIn("### 冲突 1 · 结论矛盾 · 须处理", block)
        self.assertIn(record["id"], block)
        self.assertIn("- 本次：", block)
        self.assertIn(self.NEW_PATH + "#结论", block)
        self.assertIn(self.NEW_QUOTE, block)
        self.assertIn("- 已有：", block)
        self.assertIn(self.P_LEDGER + "#P001", block)
        self.assertIn(self.P_ROW, block)
        self.assertIn("- 依据：Z-017、M-023", block)
        self.assertIn(self.CHOICE_LINE, block)

        # 持久化：只新增 .conflicts.json，台账与输入零改动
        after = self.snapshot()
        added = set(after) - set(before)
        self.assertEqual(added, {".conflicts.json"})
        for rel_path in before:
            self.assertEqual(before[rel_path], after[rel_path], rel_path)
        stored = self.read_conflicts()
        self.assertEqual(
            stored,
            {
                "version": 1,
                "project": "case-2026-001",
                "records": [record],
            },
        )
        self.assertIn("结论矛盾", raw)
        self.assertNotIn("\\u7ed3", raw)

    def test_fr018_quote_matching_collapses_whitespace_and_keeps_candidate_quote(
        self,
    ):
        raw_quote = "张三（P001）  不涉案"
        item = self.item(quote=raw_quote)
        judgment = self.judgment(
            new_quote="  张三（P001） 不涉案  ", old_quote="  嫌疑人 "
        )
        code, payload, _, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual([], payload["warnings"])
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        # 记录必须用候选原文，不得改写为 AI 引文或折叠后文本
        self.assertEqual(record["new_side"]["quote"], raw_quote)
        self.assertEqual(record["old_side"]["quote"], self.P_ROW)

    def test_fr017_ai_substring_quotes_do_not_rewrite_candidate_quotes(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment(
            new_quote="不涉案", old_quote="嫌疑人", confidence="高"
        )
        ledger_path = os.path.join(self.root, *self.P_LEDGER.split("/"))
        with io.open(ledger_path, "rb") as handle:
            ledger_before = handle.read()
        before = self.snapshot()
        code, payload, raw, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(set(record.keys()), self.RECORD_KEYS)
        self.assertEqual(record["new_side"]["quote"], self.NEW_QUOTE)
        self.assertEqual(record["old_side"]["quote"], self.P_ROW)
        # 不生成真伪结论、不改写结论、不动原台账
        for forbidden in ("truth", "verdict", "winner", "哪边为真"):
            self.assertNotIn(forbidden, raw)
        with io.open(ledger_path, "rb") as handle:
            self.assertEqual(handle.read(), ledger_before)
        after = self.snapshot()
        self.assertEqual(set(after) - set(before), {".conflicts.json"})
        for rel_path in before:
            self.assertEqual(before[rel_path], after[rel_path], rel_path)
        self.assertIn("张三（P001）不涉案", data["session_block"])
        self.assertIn("嫌疑人", data["session_block"])

    def test_fr035_all_case_operations_labels_and_session_id(self):
        labels = {
            "oral_entry": "口述入账确认",
            "z_d": "材料摘录与文书登记确认",
            "person_report": "人员研判报告生成确认",
            "closeout_plan": "收口清单确认",
            "stage_board": "阶段看板核对确认",
        }
        item = self.item()
        judgment = self.judgment()
        for operation, label in labels.items():
            with self.subTest(operation=operation):
                if os.path.exists(self.conflicts_path()):
                    os.remove(self.conflicts_path())
                code, payload, _, _ = self.run_judged(
                    [item],
                    [judgment],
                    operation=operation,
                    input_path=None,
                    extra=["--session-id", "sess-123"],
                )
                self.assertEqual(code, 0)
                data = self.assert_judged_data(payload, 1)
                self.assertEqual(data["operation"], operation)
                record = data["conflicts"][0]
                self.assertEqual(
                    record["operation"],
                    {
                        "kind": operation,
                        "label": label,
                        "session_id": "sess-123",
                    },
                )

    def test_fr016_hard_and_semantic_merge_with_judgments(self):
        hard_item = self.item(
            attribute="身份",
            quote="张三（P001）身份为群众",
            facts={"身份": "群众"},
            location="结论",
        )
        semantic_item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment()
        code, payload, _, _ = self.run_judged(
            [hard_item, semantic_item], [judgment]
        )
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertEqual([], payload["warnings"])
        data = self.assert_judged_data(payload, 2)
        self.assertEqual(len(data["conflicts"]), 2)
        self.assertEqual(len(data["new_ids"]), 2)
        ids = [record["id"] for record in data["conflicts"]]
        self.assertEqual(ids, sorted(ids))
        self.assertEqual(data["new_ids"], ids)
        by_type = {record["type"]: record for record in data["conflicts"]}
        self.assertEqual(set(by_type), {"硬冲突", "结论矛盾"})
        hard = by_type["硬冲突"]
        self.assertEqual(hard["confidence"], "须处理")
        self.assertEqual(hard["status"], "待处理")
        self.assertEqual(hard["new_side"], hard_item["side"])
        self.assertEqual(
            hard["key"],
            self.golden_key(
                "身份",
                self.P_LEDGER,
                "P001",
                self.P_ROW,
                hard_item["side"]["quote"],
            ),
        )
        self.assertEqual(
            hard["id"], golden_id("case-2026-001", "硬冲突", hard["key"])
        )
        semantic = by_type["结论矛盾"]
        self.assertEqual(semantic["confidence"], "须处理")
        self.assertEqual(semantic["new_side"], semantic_item["side"])
        self.assertIsNone(data["receipt"])
        block = data["session_block"]
        self.assertIn("### 冲突 1 · ", block)
        self.assertIn("### 冲突 2 · ", block)
        self.assertEqual(block.count(self.CHOICE_LINE), 2)
        stored = self.read_conflicts()
        self.assertEqual(len(stored["records"]), 2)
        self.assertEqual(
            sorted(record["id"] for record in stored["records"]),
            data["new_ids"],
        )

    def test_fr016_hard_candidates_need_no_judgment(self):
        hard_item = self.item(
            attribute="身份",
            quote="张三（P001）身份为群众",
            facts={"身份": "群众"},
        )
        code, payload, _, _ = self.run_judged([hard_item], [])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual([], payload["warnings"])
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["type"], "硬冲突")
        self.assertEqual(record["confidence"], "须处理")
        self.assertEqual(record["status"], "待处理")
        self.assertIsNone(data["receipt"])
        # AI 判定类型=硬冲突 不合法
        code, payload, _, _ = self.run_judged(
            [hard_item],
            [
                {
                    "类型": "硬冲突",
                    "双方引用原文": {
                        "本次": "张三（P001）身份为群众",
                        "已有": "嫌疑人",
                    },
                    "双方出处": {
                        "本次": self.NEW_PATH + "#结论",
                        "已有": self.P_LEDGER + "#P001",
                    },
                    "置信度": "高",
                }
            ],
        )
        self.assertEqual(code, 0)
        # 已有硬冲突记录仍在，且判定被丢弃告警
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(len(payload["warnings"]), 1)
        self.assert_warning(payload["warnings"][0], 0, "unknown_type")
        self.assertEqual(len(data["conflicts"]), 1)
        self.assertEqual(data["new_ids"], [])

    def test_fr017_stored_pending_and_history_states_merged(self):
        first_item = self.item(quote=self.NEW_QUOTE)
        first_judgment = self.judgment()
        code, payload, _, _ = self.run_judged([first_item], [first_judgment])
        self.assertEqual(code, 0)
        first_id = payload["data"]["new_ids"][0]

        second_quote = "张三（P001）有新情况"
        second_item = self.item(quote=second_quote)
        second_judgment = self.judgment(new_quote=second_quote, confidence="中")
        code, payload, _, _ = self.run_judged(
            [first_item, second_item], [first_judgment, second_judgment]
        )
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 2)
        self.assertFalse(data["file_created"])
        self.assertEqual(len(data["new_ids"]), 1)
        new_id = data["new_ids"][0]
        self.assertNotEqual(new_id, first_id)
        self.assertEqual(
            sorted(record["id"] for record in data["conflicts"]),
            sorted([first_id, new_id]),
        )
        self.assertEqual(data["existing_pending"], [])
        stored = self.read_conflicts()
        self.assertEqual(
            sorted(record["id"] for record in stored["records"]),
            sorted([first_id, new_id]),
        )
        by_id = {record["id"]: record for record in data["conflicts"]}
        self.assertEqual(by_id[first_id]["confidence"], "须处理")
        self.assertEqual(by_id[new_id]["confidence"], "建议复核")
        self.assertIsNone(data["receipt"])

    # ---------- judgment validation / rejection ----------

    D_LEDGER = "文书/00-文书登记表.md"
    D_HEADER = (
        "D编号",
        "文档",
        "路径",
        "来源记录",
        "模板",
        "状态",
        "源版本（指纹）",
        "复核人",
        "复核时间",
    )

    def test_fr006_malformed_d_ledger_fails_closed_exit_1_zero_write(self):
        valid_row = (
            "| D001 | 讯问笔录 | 文书/D001-讯问笔录.md | Z001 | 讯问笔录 "
            "| 已签发 | sha256:issued | 张警官 | 2026-12-01 |"
        )
        renamed_header = list(self.D_HEADER)
        renamed_header[0] = "文书编号"
        malformed_cases = {
            "header_renamed": "\n".join(
                [
                    "| " + " | ".join(renamed_header) + " |",
                    "|" + "|".join(["---"] * len(renamed_header)) + "|",
                    valid_row,
                ]
            )
            + "\n",
            "header_missing": "# 文书登记表\n\n文书台账暂未建表。\n",
            "table_corrupted": "\n".join(
                [
                    "| " + " | ".join(self.D_HEADER) + " |",
                    "| 不是分隔行 |",
                    valid_row,
                ]
            )
            + "\n",
        }
        item = self.item()
        judgment = self.judgment()
        for name, text in malformed_cases.items():
            with self.subTest(case=name):
                self.write_text(self.D_LEDGER, text)
                before = self.snapshot()
                code, payload, raw, _ = self.run_judged([item], [judgment])
                self.assert_failure(code, payload, raw, 1, "invalid_input")
                self.assertFalse(
                    os.path.exists(self.conflicts_path()),
                    "D 表不可解析时不得写 .conflicts.json",
                )
                self.assertEqual(before, self.snapshot())

    def test_fr006_existing_dedicated_ledger_missing_expected_table_fails_closed(self):
        basic_rows = (
            "# 案件信息\n\n"
            "| 项目 | 内容 |\n"
            "|---|---|\n"
            "| 案件名称 | 测试案件 |\n"
        )
        renamed_z_header = list(self._module().validate_case.Z_HEADER)
        renamed_z_header[0] = "编号"
        malformed_cases = {
            "a_ledger_prose_only": (
                self.A_LEDGER,
                "# 研判索引\n\n暂无结构化台账。\n",
            ),
            "case_info_missing_stage_table": (self._module().validate_case.CASE_INFO, basic_rows),
            "z_ledger_header_renamed": (
                self._module().validate_case.Z_LEDGER,
                "| " + " | ".join(renamed_z_header) + " |\n"
                + "|" + "|".join(["---"] * len(renamed_z_header)) + "|\n",
            ),
        }
        item = self.item()
        judgment = self.judgment()
        for name, (rel_path, text) in malformed_cases.items():
            with self.subTest(case=name):
                self.write_text(rel_path, text)
                before = self.snapshot()
                code, payload, raw, _ = self.run_judged([item], [judgment])
                self.assert_failure(code, payload, raw, 1, "invalid_input")
                self.assertFalse(os.path.exists(self.conflicts_path()))
                self.assertEqual(before, self.snapshot())
                os.remove(os.path.join(self.root, *rel_path.split("/")))

    def test_fr006_minimal_workspace_without_optional_ledgers_succeeds(self):
        code, payload, _, _ = self.run_judged([self.item()], [self.judgment()])
        self.assertEqual(code, 0)
        self.assert_judged_data(payload, 1)
        self.assertEqual(len(payload["data"]["conflicts"]), 1)

    def test_fr018_missing_keys_quotes_sources_dropped_with_warnings(self):
        item = self.item()
        base = self.judgment()
        variants = [
            {
                key: value
                for key, value in base.items()
                if key != "类型"
            },
            dict(base, 额外字段="x"),
            dict(base, 双方引用原文={"本次": self.NEW_QUOTE}),
            dict(base, 双方引用原文={"本次": self.NEW_QUOTE, "已有": ""}),
            dict(
                base,
                双方引用原文={
                    "本次": self.NEW_QUOTE,
                    "已有": "嫌疑人",
                    "其它": "x",
                },
            ),
            dict(base, 双方引用原文="not-object"),
            dict(base, 双方出处={"本次": self.NEW_PATH + "#结论"}),
            dict(
                base,
                双方出处={
                    "本次": self.NEW_PATH + "#结论",
                    "已有": "   ",
                },
            ),
            dict(
                base,
                双方出处={
                    "本次": self.NEW_PATH + "#结论",
                    "已有": self.P_LEDGER + "#P001",
                    "其它": "x",
                },
            ),
            dict(base, 类型=["结论矛盾"]),
        ]
        expected_rules = [
            "missing_any_key",
            "missing_any_key",
            "missing_any_side_quote",
            "missing_any_side_quote",
            "missing_any_side_quote",
            "missing_any_side_quote",
            "missing_any_side_source",
            "missing_any_side_source",
            "missing_any_side_source",
            "unknown_type",
        ]
        before = self.snapshot()
        code, payload, _, _ = self.run_judged([item], variants)
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        warnings = payload["warnings"]
        self.assertEqual(len(warnings), len(expected_rules))
        for index, rule in enumerate(expected_rules):
            with self.subTest(index=index, rule=rule):
                self.assert_warning(warnings[index], index, rule)
        data = self.assert_judged_data(payload, len([item]))
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(data["existing_pending"], [])
        self.assertEqual(data["suppressed"], [])
        self.assertEqual(data["session_block"], "")
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 1 个对象）"
        )
        stored = self.read_conflicts()
        self.assertEqual(
            stored,
            {"version": 1, "project": "case-2026-001", "records": []},
        )
        after = self.snapshot()
        self.assertEqual(set(after) - set(before), {".conflicts.json"})

    def test_fr018_quote_not_substring_and_source_mismatch_dropped(self):
        item = self.item()
        base = self.judgment()
        judgments = [
            dict(
                base,
                双方引用原文={"本次": "李四不涉案", "已有": "嫌疑人"},
            ),
            dict(
                base,
                双方引用原文={"本次": self.NEW_QUOTE, "已有": "在逃人员"},
            ),
            dict(
                base,
                双方出处={
                    "本次": "别的文件.md#结论",
                    "已有": self.P_LEDGER + "#P001",
                },
            ),
            dict(
                base,
                双方出处={
                    "本次": self.NEW_PATH + "#结论",
                    "已有": self.P_LEDGER + "#P002",
                },
            ),
        ]
        code, payload, _, _ = self.run_judged([item], judgments)
        self.assertEqual(code, 0)
        warnings = payload["warnings"]
        self.assertEqual(len(warnings), 4)
        self.assert_warning(warnings[0], 0, "quote_not_substring_of_candidate")
        self.assert_warning(warnings[1], 1, "quote_not_substring_of_candidate")
        self.assert_warning(warnings[2], 2, "source_mismatch_with_candidate")
        self.assert_warning(warnings[3], 3, "source_mismatch_with_candidate")
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 1 个对象）"
        )

    def test_fr018_both_sides_must_belong_to_same_candidate(self):
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [self.P_ROW, self.P002_ROW])
        item1 = self.item(
            anchor_id="P001", attribute="结论", quote="张三（P001）不涉案"
        )
        item2 = self.item(
            anchor_id="P002", attribute="结论", quote="李四（P002）不在现场"
        )
        code, payload, _, _ = self.run_candidates([item1, item2])
        self.assertEqual(code, 0)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 2)
        old_sources = {
            candidate["old_side"]["path"] + "#" + candidate["old_side"]["location"]
            for candidate in candidates
        }
        self.assertEqual(
            old_sources,
            {self.P_LEDGER + "#P001", self.P_LEDGER + "#P002"},
        )

        cross_source = self.judgment(
            new_quote="张三（P001）不涉案",
            old_quote="证人",
            new_source=self.NEW_PATH + "#结论",
            old_source=self.P_LEDGER + "#P002",
        )
        cross_quote = self.judgment(
            new_quote="张三（P001）不涉案",
            old_quote="在逃",
            new_source=self.NEW_PATH + "#结论",
            old_source=self.P_LEDGER + "#P002",
        )
        code, payload, _, _ = self.run_judged(
            [item1, item2], [cross_source, cross_quote]
        )
        self.assertEqual(code, 0)
        warnings = payload["warnings"]
        self.assertEqual(len(warnings), 2)
        self.assert_warning(warnings[0], 0, "quote_not_substring_of_candidate")
        self.assert_warning(warnings[1], 1, "source_mismatch_with_candidate")
        data = self.assert_judged_data(payload, 2)
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 2 个对象）"
        )

    def test_fr014_unknown_type_and_confidence_dropped(self):
        item = self.item()
        base = self.judgment()
        judgments = [
            dict(base, 类型="硬冲突"),
            dict(base, 类型="乱判"),
            dict(base, 类型=1),
            dict(base, 置信度="很高"),
            dict(base, 置信度=1),
            dict(base, 置信度=""),
        ]
        code, payload, _, _ = self.run_judged([item], judgments)
        self.assertEqual(code, 0)
        warnings = payload["warnings"]
        self.assertEqual(len(warnings), 6)
        self.assert_warning(warnings[0], 0, "unknown_type")
        self.assert_warning(warnings[1], 1, "unknown_type")
        self.assert_warning(warnings[2], 2, "unknown_type")
        self.assert_warning(warnings[3], 3, "unknown_confidence")
        self.assert_warning(warnings[4], 4, "unknown_confidence")
        self.assert_warning(warnings[5], 5, "unknown_confidence")
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])

    def test_fr018_mixed_invalid_and_valid_judgments_continue(self):
        item1 = self.item(quote="张三（P001）不涉案")
        item2 = self.item(attribute="文句", quote="张三称案发时不在现场")
        bad = self.judgment(new_quote="不存在的结论")
        good = self.judgment(
            new_quote="张三称案发时不在现场",
            old_quote="嫌疑人",
            confidence="中",
        )
        code, payload, _, _ = self.run_judged([item1, item2], [bad, good])
        self.assertEqual(code, 0)
        warnings = payload["warnings"]
        self.assertEqual(len(warnings), 1)
        self.assert_warning(warnings[0], 0, "quote_not_substring_of_candidate")
        data = self.assert_judged_data(payload, 2)
        self.assertEqual(len(data["conflicts"]), 1)
        self.assertEqual(len(data["new_ids"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["type"], "结论矛盾")
        self.assertEqual(record["confidence"], "建议复核")
        self.assertEqual(record["new_side"]["quote"], "张三称案发时不在现场")

    def test_fr018_judgments_from_stdin_supported(self):
        item = self.item()
        judgment = self.judgment()
        input_path = self.write_json_input({"items": [item]}, name="stdin-in.json")
        conflicts = self._module()
        out = io.StringIO()
        with mock.patch(
            "sys.stdin",
            io.StringIO(json.dumps({"judgments": [judgment]}, ensure_ascii=False)),
        ):
            with contextlib.redirect_stdout(out):
                code = conflicts.main(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "person_report",
                        "--input",
                        input_path,
                        "--judgments",
                        "-",
                    ]
                )
        payload = json.loads(out.getvalue())
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(len(data["conflicts"]), 1)

    # ---------- confidence mapping ----------

    def test_fr019_semantic_confidence_maps_to_three_tiers(self):
        cases = [
            ("结论矛盾", "高", "须处理"),
            ("结论矛盾", "中", "建议复核"),
            ("结论矛盾", "低", "建议复核"),
            ("新旧替代", "高", "须处理"),
            ("新旧替代", "中", "建议复核"),
            ("新旧替代", "低", "建议复核"),
            ("重复", "高", "重复"),
            ("重复", "中", "重复"),
            ("重复", "低", "重复"),
        ]
        item = self.item()
        for ctype, raw_confidence, expected_confidence in cases:
            with self.subTest(ctype=ctype, confidence=raw_confidence):
                if os.path.exists(self.conflicts_path()):
                    os.remove(self.conflicts_path())
                judgment = self.judgment(
                    ctype=ctype, confidence=raw_confidence
                )
                code, payload, _, _ = self.run_judged([item], [judgment])
                self.assertEqual(code, 0)
                self.assertEqual([], payload["warnings"])
                data = self.assert_judged_data(payload, 1)
                self.assertEqual(len(data["conflicts"]), 1)
                record = data["conflicts"][0]
                self.assertEqual(record["type"], ctype)
                self.assertEqual(record["confidence"], expected_confidence)
                self.assertEqual(record["status"], "待处理")
                expected_key = self.golden_key(
                    "结论", self.P_LEDGER, "P001", self.P_ROW, self.NEW_QUOTE
                )
                self.assertEqual(
                    record["id"], golden_id("case-2026-001", ctype, expected_key)
                )

    # ---------- matching determinism / one judgment one record ----------

    def test_fr017_one_judgment_matches_first_candidate_only(self):
        items = [
            self.item(attribute="结论", quote=self.NEW_QUOTE),
            self.item(attribute="文句", quote=self.NEW_QUOTE),
        ]
        judgment = self.judgment()
        code, payload, _, _ = self.run_judged(items, [judgment])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 2)
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["key"].split("|")[1], "结论")
        self.assertEqual(record["confidence"], "须处理")

    def test_fr017_multiple_judgments_same_candidate_first_wins(self):
        item = self.item()
        first = self.judgment(ctype="重复", confidence="高")
        second = self.judgment(ctype="结论矛盾", confidence="高")
        code, payload, _, _ = self.run_judged([item], [first, second])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual([], payload["warnings"])
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["type"], "重复")
        self.assertEqual(record["confidence"], "重复")

    # ---------- fingerprint suppression / pending closure / idempotency ----

    def test_fr020_non_conflict_fingerprint_suppresses_repeat_prompt(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment()
        code, candidates_payload, _, _ = self.run_candidates([item])
        self.assertEqual(code, 0)
        candidate_id = candidates_payload["data"]["candidates"][0][
            "candidate_id"
        ]
        code, payload, _, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        record_id = payload["data"]["new_ids"][0]
        self.mutate_record(record_id, "已处理", self.resolution("非冲突"))
        before = self.snapshot()

        code, payload, _, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertEqual([], payload["warnings"])
        data = self.assert_judged_data(payload, 1)
        self.assertFalse(data["file_created"])
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(data["existing_pending"], [])
        self.assertEqual(data["session_block"], "")
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 1 个对象）"
        )
        self.assertEqual(
            data["suppressed"],
            [{"candidate_id": candidate_id, "conflict_id": record_id}],
        )
        self.assertEqual(before, self.snapshot())

        # 指纹跨新侧文件路径仍命中抑制
        moved_path = "研判/02-综合研判/05-人员研判报告-副本.md"
        moved_item = self.item(quote=self.NEW_QUOTE, path=moved_path)
        moved_judgment = self.judgment(
            new_source=moved_path + "#结论"
        )
        code, moved_candidates, _, _ = self.run_candidates([moved_item])
        self.assertEqual(code, 0)
        moved_candidate_id = moved_candidates["data"]["candidates"][0][
            "candidate_id"
        ]
        self.assertNotEqual(moved_candidate_id, candidate_id)
        code, payload, _, _ = self.run_judged([moved_item], [moved_judgment])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(
            data["suppressed"],
            [{"candidate_id": moved_candidate_id, "conflict_id": record_id}],
        )
        self.assertEqual(before, self.snapshot())

    def test_fr020_non_conflict_suppresses_hard_candidate(self):
        item = self.item(
            attribute="身份",
            quote="张三（P001）身份为群众",
            facts={"身份": "群众"},
        )
        code, payload, _, _ = self.run_judged([item], [])
        self.assertEqual(code, 0)
        record_id = payload["data"]["new_ids"][0]
        code, candidates_payload, _, _ = self.run_candidates([item])
        candidate_id = candidates_payload["data"]["candidates"][0][
            "candidate_id"
        ]
        self.mutate_record(record_id, "已处理", self.resolution("非冲突"))

        code, payload, _, _ = self.run_judged([item], [])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(
            data["suppressed"],
            [{"candidate_id": candidate_id, "conflict_id": record_id}],
        )
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 1 个对象）"
        )

    def test_fr031_pending_verification_closure_existing_pending(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment()
        code, payload, _, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        record_id = payload["data"]["new_ids"][0]
        self.mutate_record(record_id, "待核实", self.resolution("暂存待核实"))
        mutated_record = self.read_conflicts()["records"][0]
        before = self.snapshot()

        code, payload, _, _ = self.run_judged(
            [item], [judgment], operation="closeout_plan"
        )
        self.assertEqual(code, 0)
        self.assertEqual([], payload["warnings"])
        data = self.assert_judged_data(payload, 1)
        self.assertEqual(data["operation"], "closeout_plan")
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(data["existing_pending"], [record_id])
        self.assertEqual(data["suppressed"], [])
        self.assertEqual(data["conflicts"], [mutated_record])
        self.assertIsNone(data["receipt"])
        self.assertIn(record_id, data["session_block"])
        self.assertIn("待核实", json.dumps(mutated_record, ensure_ascii=False))
        # 不改记录、不改文件、不把旧操作名覆盖成 closeout_plan
        self.assertEqual(before, self.snapshot())
        stored = self.read_conflicts()
        self.assertEqual(stored["records"], [mutated_record])
        self.assertEqual(stored["records"][0]["operation"]["kind"], "person_report")
        self.assertEqual(stored["records"][0]["status"], "待核实")

    def test_fr036_idempotent_rerun_and_resolved_states(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment()
        code1, payload1, raw1, _ = self.run_judged([item], [judgment])
        self.assertEqual(code1, 0)
        data1 = self.assert_judged_data(payload1, 1)
        record_id = data1["new_ids"][0]
        record = data1["conflicts"][0]
        with io.open(self.conflicts_path(), "rb") as handle:
            bytes_after_first = handle.read()

        code2, payload2, raw2, _ = self.run_judged([item], [judgment])
        self.assertEqual(code2, 0)
        data2 = self.assert_judged_data(payload2, 1)
        self.assertEqual(data2["new_ids"], [])
        self.assertEqual(data2["existing_pending"], [])
        self.assertEqual(data2["suppressed"], [])
        self.assertEqual(data2["conflicts"], [record])
        self.assertFalse(data2["file_created"])
        self.assertIsNone(data2["receipt"])
        with io.open(self.conflicts_path(), "rb") as handle:
            self.assertEqual(handle.read(), bytes_after_first)
        self.assertEqual(len(self.read_conflicts()["records"]), 1)

        # 已处理②/①：不再提示、不回退、不改状态
        for choice in ("以新为准", "以旧为准"):
            with self.subTest(choice=choice):
                self.mutate_record(record_id, "已处理", self.resolution(choice))
                before = self.snapshot()
                code, payload, _, _ = self.run_judged([item], [judgment])
                self.assertEqual(code, 0)
                self.assertEqual([], payload["warnings"])
                data = self.assert_judged_data(payload, 1)
                self.assertEqual(data["conflicts"], [])
                self.assertEqual(data["new_ids"], [])
                self.assertEqual(data["existing_pending"], [])
                self.assertEqual(data["suppressed"], [])
                self.assertEqual(data["session_block"], "")
                self.assertEqual(
                    data["receipt"],
                    "已比对：与专案台账无冲突（比对 1 个对象）",
                )
                self.assertEqual(before, self.snapshot())
                stored = self.read_conflicts()
                self.assertEqual(stored["records"][0]["status"], "已处理")
                self.assertEqual(
                    stored["records"][0]["resolution"]["choice"], choice
                )

    # ---------- receipts / dry-run / failure ----------

    def test_fr008_no_conflict_receipt_exact_and_canonical_empty_file(self):
        items = [
            self.item(quote=self.NEW_QUOTE),
            self.item(attribute="文句", quote="张三称案发时不在现场"),
        ]
        code, payload, raw, _ = self.run_judged(items, [])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertEqual([], payload["warnings"])
        data = self.assert_judged_data(payload, 2)
        self.assertTrue(data["file_created"])
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(data["existing_pending"], [])
        self.assertEqual(data["suppressed"], [])
        self.assertEqual(data["session_block"], "")
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 2 个对象）"
        )
        stored = self.read_conflicts()
        self.assertEqual(
            stored,
            {"version": 1, "project": "case-2026-001", "records": []},
        )
        with io.open(self.conflicts_path(), "rb") as handle:
            raw_bytes = handle.read()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"))
        self.assertTrue(raw_bytes.strip())

        # 空 items：0 个对象回执
        os.remove(self.conflicts_path())
        code, payload, _, _ = self.run_judged([], [])
        self.assertEqual(code, 0)
        data = self.assert_judged_data(payload, 0)
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 0 个对象）"
        )
        self.assertTrue(data["file_created"])

    def test_fr038_dry_run_computes_same_result_and_zero_write(self):
        item = self.item()
        judgment = self.judgment()
        before = self.snapshot()
        code, dry_payload, _, _ = self.run_judged(
            [item], [judgment], extra=["--dry-run"]
        )
        self.assertEqual(code, 0)
        dry_data = self.assert_judged_data(dry_payload, 1)
        self.assertTrue(dry_data["dry_run"])
        self.assertFalse(dry_data["file_created"])
        self.assertEqual(len(dry_data["conflicts"]), 1)
        self.assertEqual(len(dry_data["new_ids"]), 1)
        self.assertIsNone(dry_data["receipt"])
        self.assertTrue(dry_data["session_block"])
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())

        code, real_payload, _, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0)
        real_data = self.assert_judged_data(real_payload, 1)
        self.assertFalse(real_data["dry_run"])
        self.assertTrue(real_data["file_created"])
        strip = lambda data: {
            key: value
            for key, value in data.items()
            if key not in ("dry_run", "file_created")
        }
        self.assertEqual(strip(dry_data), strip(real_data))
        with io.open(self.conflicts_path(), "rb") as handle:
            created_bytes = handle.read()

        # 已有文件 + dry-run：计算幂等结果但零写盘
        code, dry2_payload, _, _ = self.run_judged(
            [item], [judgment], extra=["--dry-run"]
        )
        self.assertEqual(code, 0)
        dry2_data = self.assert_judged_data(dry2_payload, 1)
        self.assertTrue(dry2_data["dry_run"])
        self.assertFalse(dry2_data["file_created"])
        self.assertEqual(dry2_data["new_ids"], [])
        self.assertEqual(len(dry2_data["conflicts"]), 1)
        with io.open(self.conflicts_path(), "rb") as handle:
            self.assertEqual(handle.read(), created_bytes)

    def test_fr049_judgment_input_errors_failure_prefix_zero_write(self):
        item = self.item()
        input_path = self.write_json_input({"items": [item]}, name="bad-in.json")
        before = self.snapshot()

        missing = os.path.join(self.tmp.name, "missing-judgments.json")
        code, payload, raw, _ = self.run_cli(
            [
                "check",
                "--root",
                self.root,
                "--operation",
                "person_report",
                "--input",
                input_path,
                "--judgments",
                missing,
            ]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_json")

        bad_json = self.write_raw_file("bad-judgments.json", "{not json")
        code, payload, raw, _ = self.run_cli(
            [
                "check",
                "--root",
                self.root,
                "--operation",
                "person_report",
                "--input",
                input_path,
                "--judgments",
                bad_json,
            ]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_json")

        shapes = [
            [],
            {},
            {"judgments": {}},
            {"judgments": "x"},
            {"judgments": [], "extra": 1},
        ]
        for index, shape in enumerate(shapes):
            with self.subTest(shape=shape):
                shape_path = self.write_json_input(
                    shape, name="bad-shape-%d.json" % index
                )
                code, payload, raw, _ = self.run_cli(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "person_report",
                        "--input",
                        input_path,
                        "--judgments",
                        shape_path,
                    ]
                )
                self.assert_failure(code, payload, raw, 2, "invalid_input")

        missing_root = os.path.join(self.tmp.name, "no-root")
        good_path = self.write_json_input(
            {"judgments": [self.judgment()]}, name="good-judgments.json"
        )
        code, payload, raw, _ = self.run_cli(
            [
                "check",
                "--root",
                missing_root,
                "--operation",
                "person_report",
                "--input",
                input_path,
                "--judgments",
                good_path,
            ]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_root")

        self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr049_corrupted_project_mismatch_and_commit_failed(self):
        item = self.item()
        judgment = self.judgment()
        judgments_path = self.write_json_input(
            {"judgments": [judgment]}, name="fail-judgments.json"
        )

        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            handle.write("{")
        before = self.snapshot()
        code, payload, raw, _ = self.run_judged(
            [item], [judgment], judgments_path=judgments_path
        )
        self.assert_failure(code, payload, raw, 1, "conflicts_corrupted")
        self.assertEqual(before, self.snapshot())

        os.remove(self.conflicts_path())
        with io.open(self.conflicts_path(), "w", encoding="utf-8") as handle:
            json.dump(
                {"version": 1, "project": "existing-case", "records": []},
                handle,
                ensure_ascii=False,
            )
        before = self.snapshot()
        code, payload, raw, _ = self.run_judged(
            [item],
            [judgment],
            extra=["--project", "case-2026-001"],
            judgments_path=judgments_path,
        )
        self.assert_failure(code, payload, raw, 1, "project_mismatch")
        self.assertEqual(before, self.snapshot())
        os.remove(self.conflicts_path())

        # 提交失败 -> 退出 4，message 固定前缀，且不留下新文件
        conflicts = self._module()
        failure = conflict_store.ConflictStoreError("commit_failed", "写盘失败")
        with mock.patch.object(
            conflicts.conflict_store,
            "write_conflict_file",
            side_effect=failure,
        ) as mocked:
            code, payload, raw, _ = self.run_judged(
                [item], [judgment], judgments_path=judgments_path
            )
        self.assertEqual(mocked.call_count, 1)
        self.assert_failure(code, payload, raw, 4, "commit_failed")
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr023_session_conflict_prompt_contains_all_required_elements(self):
        item = self.item(quote=self.NEW_QUOTE)
        judgment = self.judgment(
            ctype="结论矛盾",
            new_quote=self.NEW_QUOTE,
            old_quote="嫌疑人",
            confidence="高",
        )
        code, payload, raw, _ = self.run_judged([item], [judgment])
        self.assertEqual(code, 0, raw)
        data = self.assert_judged_data(payload, 1)
        record = data["conflicts"][0]
        block = data["session_block"]
        self.assertIn("### 冲突 1 · 结论矛盾 · 须处理", block)
        self.assertIn(record["id"], block)
        self.assertIn("- 本次：", block)
        self.assertIn(self.NEW_PATH + "#结论", block)
        self.assertIn(self.NEW_QUOTE, block)
        self.assertIn("- 已有：", block)
        self.assertIn(self.P_LEDGER + "#P001", block)
        self.assertIn(self.P_ROW, block)
        self.assertIn("- 依据：Z-017、M-023", block)
        self.assertIn(
            "- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）",
            block,
        )


class ConflictsCliResolveTest(unittest.TestCase):
    """feat 026，T006：``conflicts.py resolve`` 四选项状态机、批量与幂等。

    覆盖 FR-009 / FR-020 / FR-029 / FR-030 / FR-031 / FR-032 / FR-033 /
    FR-035 / FR-036 / FR-037 / FR-038 / FR-039 / FR-040 / FR-041：
    四选项状态迁移、待核实再次③幂等、已处理改选拒绝、``--all-pending``
    仅允许①/逐条留痕/整体拒绝、同选择幂等不写日志、批量逐条日志、
    损坏与缺失拒绝、提交失败成对回滚退出 4、dry-run 零写、无默认选中、
    ``--note/--date/--operator/--page`` 与调用方动作/页面边界。
    """

    P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
    P_HEADER = (
        "P编号",
        "姓名",
        "别名",
        "身份",
        "角色/层级",
        "单位/组织",
        "状态",
        "关联L/E",
        "对象页",
        "备注",
    )
    P_ROW = "| P001 | 张三 | 三哥 | 嫌疑人 | 主犯 | 某公司 | 在逃 | E001 | 02-人员档案/P001-张三.md | 身份证号 110101199001011234（未实名核验） |"
    CHECK_NEW_PATH = "研判/02-综合研判/05-人员研判报告.md"
    NEW_QUOTE = "张三（P001）不涉案"
    LOG_NAME = "变更日志.md"
    OLD_LOG = (
        "# 变更日志\n\n"
        "| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |\n"
        "|---|---|---|---|---|\n"
        "| 2026-12-01 | 旧记录 | 旧.md | 张警官 | 旧备注 |\n"
    )
    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    DATA_KEYS = {
        "dry_run",
        "changed",
        "choice",
        "date",
        "operator",
        "resolved",
        "unchanged",
        "log_appended",
        "would_log",
        "page_updated",
    }
    FIXED_PREFIX = "本次未完成冲突比对"
    CHOICES = ("以新为准", "以旧为准", "暂存待核实", "非冲突")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "case-2026-001")
        os.makedirs(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- helpers ----------

    def conflicts_path(self):
        return os.path.join(self.root, ".conflicts.json")

    def log_path(self):
        return os.path.join(self.root, self.LOG_NAME)

    def pending_record(self, key=KEY, **overrides):
        return valid_record(
            project=PROJECT,
            key=key,
            status="待处理",
            resolution=None,
            **overrides
        )

    def held_record(
        self,
        key=KEY,
        date="2026-12-15",
        operator="张警官",
        note="",
        **overrides
    ):
        return valid_record(
            project=PROJECT,
            key=key,
            status="待核实",
            resolution={
                "choice": "暂存待核实",
                "date": date,
                "operator": operator,
                "note": note,
            },
            **overrides
        )

    def done_record(
        self,
        key=KEY,
        choice="以新为准",
        date="2026-12-15",
        operator="张警官",
        note="",
        **overrides
    ):
        return valid_record(
            project=PROJECT,
            key=key,
            status="已处理",
            resolution={
                "choice": choice,
                "date": date,
                "operator": operator,
                "note": note,
            },
            **overrides
        )

    def write_data(self, data):
        with io.open(self.conflicts_path(), "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        return self.conflicts_path()

    def write_bytes(self, rel_path, raw):
        path = os.path.join(self.root, *rel_path.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def write_text(self, rel_path, text):
        return self.write_bytes(rel_path, text.encode("utf-8"))

    def write_json_input(self, payload, name):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def read_json(self):
        with io.open(self.conflicts_path(), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def read_bytes(self, path):
        with open(path, "rb") as handle:
            return handle.read()

    def log_rows(self, raw=None):
        if raw is None:
            raw = self.read_bytes(self.log_path())
        text = raw.decode("utf-8-sig")
        return tables.require_table(text, conflict_store.CHANGELOG_HEADER).rows

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, self.root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[rel] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def run_cli(self, argv):
        from scripts import conflicts

        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        payload = json.loads(raw)
        return code, payload, raw, err.getvalue()

    def run_resolve(self, *args):
        return self.run_cli(["resolve", "--root", self.root] + list(args))

    def assert_envelope(self, payload):
        self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
        self.assertIsInstance(payload["ok"], bool)
        self.assertIsInstance(payload["code"], str)
        self.assertIsInstance(payload["message"], str)
        self.assertIsInstance(payload["data"], dict)
        self.assertIsInstance(payload["warnings"], list)
        self.assertIsInstance(payload["errors"], list)

    def assert_success(self, code, payload, raw):
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"], raw)
        self.assertEqual(payload["code"], "ok")
        self.assertEqual(payload["message"], "")
        self.assertEqual(payload["warnings"], [])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(set(payload["data"].keys()), self.DATA_KEYS)
        return payload["data"]

    def assert_failure(self, code, payload, raw, expected_exit, expected_code):
        self.assertEqual(code, expected_exit, raw)
        self.assert_envelope(payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], expected_code)
        self.assertTrue(
            payload["message"].startswith(self.FIXED_PREFIX), payload["message"]
        )
        self.assertEqual({}, payload["data"])
        self.assertTrue(raw.lstrip().startswith("{"))

    def record_by_id(self, record_id, data=None):
        data = data or self.read_json()
        for record in data["records"]:
            if record["id"] == record_id:
                return record
        raise AssertionError("record not found: %s" % record_id)

    # ---------- FR-029 / FR-030 / FR-032 / FR-037：四选项与状态迁移 ----------

    def test_fr029_fr033_choice_new_wins_transitions_and_logs(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
            "--note",
            "以新证据为准",
            "--json",
        )
        data = self.assert_success(code, payload, raw)
        self.assertFalse(data["dry_run"])
        self.assertTrue(data["changed"])
        self.assertEqual(data["choice"], "以新为准")
        self.assertEqual(data["date"], "2026-12-15")
        self.assertEqual(data["operator"], "张警官")
        self.assertEqual(
            data["resolved"],
            [{"id": record["id"], "status": "已处理", "changed": True}],
        )
        self.assertEqual(data["unchanged"], [])
        self.assertTrue(data["log_appended"])
        self.assertIsNone(data["page_updated"])

        stored = self.read_json()
        self.assertEqual(stored["version"], 1)
        self.assertEqual(stored["project"], PROJECT)
        self.assertEqual(len(stored["records"]), 1)
        updated = stored["records"][0]
        self.assertEqual(updated["status"], "已处理")
        self.assertEqual(
            updated["resolution"],
            {
                "choice": "以新为准",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "以新证据为准",
            },
        )
        for field in (
            "id",
            "key",
            "type",
            "confidence",
            "new_side",
            "old_side",
            "evidence",
            "discovered_at",
            "operation",
            "fingerprint",
        ):
            self.assertEqual(updated[field], record[field], field)

        self.assertEqual(
            sorted(os.listdir(self.root)),
            sorted([".conflicts.json", self.LOG_NAME]),
        )
        rows = self.log_rows()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["日期"], "2026-12-15")
        self.assertEqual(row["操作人"], "张警官")
        self.assertIn(record["id"], row["变更内容"])
        self.assertIn("以新为准", row["变更内容"])
        self.assertIn(NEW_QUOTE, row["变更内容"])
        self.assertIn(OLD_QUOTE, row["变更内容"])
        self.assertIn(".conflicts.json", row["影响文件"])
        self.assertIn(NEW_PATH, row["影响文件"])
        self.assertIn("依据", row["备注"])
        self.assertIn("Z-017", row["备注"])
        self.assertIn("M-023", row["备注"])
        self.assertIn("以新证据为准", row["备注"])

    def test_fr030_choice_old_wins_records_only_caller_marks_artifact(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        new_marker = self.write_bytes(NEW_PATH, b"new artifact bytes\n")
        old_marker = self.write_bytes(OLD_PATH, b"old ledger bytes\n")
        new_before = self.read_bytes(new_marker)
        old_before = self.read_bytes(old_marker)
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以旧为准",
            "--date",
            "2026-12-15",
            "--operator",
            "审核人",
            "--note",
            "保留新产出，与已有知识不一致，待澄清",
        )
        data = self.assert_success(code, payload, raw)
        self.assertEqual(
            data["resolved"],
            [{"id": record["id"], "status": "已处理", "changed": True}],
        )
        stored = self.record_by_id(record["id"])
        self.assertEqual(
            stored["resolution"],
            {
                "choice": "以旧为准",
                "date": "2026-12-15",
                "operator": "审核人",
                "note": "保留新产出，与已有知识不一致，待澄清",
            },
        )
        # 脚本只记裁决/日志；②的「保留新产出并标待澄清」由调用方原写入路径落盘
        self.assertEqual(self.read_bytes(new_marker), new_before)
        self.assertEqual(self.read_bytes(old_marker), old_before)
        rows = self.log_rows()
        self.assertEqual(len(rows), 1)
        self.assertIn("以旧为准", rows[0]["变更内容"])
        self.assertIn("待澄清", rows[0]["备注"])

    def test_fr031_hold_sets_unverified_and_rehold_is_idempotent(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "暂存待核实",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
            "--note",
            "先留着",
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["changed"])
        self.assertTrue(data["log_appended"])
        self.assertEqual(
            data["resolved"],
            [{"id": record["id"], "status": "待核实", "changed": True}],
        )
        stored = self.record_by_id(record["id"])
        self.assertEqual(stored["status"], "待核实")
        self.assertEqual(
            stored["resolution"],
            {
                "choice": "暂存待核实",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "先留着",
            },
        )
        self.assertEqual(
            sorted(os.listdir(self.root)),
            sorted([".conflicts.json", self.LOG_NAME]),
        )
        self.assertEqual(len(self.log_rows()), 1)
        before = self.snapshot()

        # 待核实再次③：幂等，不改记录、不写日志、不造草稿
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "暂存待核实",
            "--date",
            "2026-12-16",
            "--operator",
            "别人",
            "--note",
            "再次暂存",
        )
        data = self.assert_success(code, payload, raw)
        self.assertFalse(data["changed"])
        self.assertEqual(data["resolved"], [])
        self.assertEqual(data["unchanged"], [record["id"]])
        self.assertFalse(data["log_appended"])
        self.assertEqual(data["date"], "2026-12-16")
        self.assertEqual(before, self.snapshot())
        stored = self.record_by_id(record["id"])
        self.assertEqual(stored["resolution"]["date"], "2026-12-15")
        self.assertEqual(stored["resolution"]["note"], "先留着")
        self.assertEqual(len(self.log_rows()), 1)

    def test_fr029_fr030_fr032_verified_accepts_choices_then_locks(self):
        for choice in ("以新为准", "以旧为准", "非冲突"):
            with self.subTest(choice=choice):
                if os.path.exists(self.log_path()):
                    os.remove(self.log_path())
                record = self.held_record(key=KEY + "|held-" + choice)
                self.write_data(valid_data(records=[record]))
                code, payload, raw, _ = self.run_resolve(
                    "--id",
                    record["id"],
                    "--choice",
                    choice,
                    "--date",
                    "2026-12-15",
                    "--operator",
                    "张警官",
                )
                data = self.assert_success(code, payload, raw)
                self.assertEqual(
                    data["resolved"],
                    [{"id": record["id"], "status": "已处理", "changed": True}],
                )
                stored = self.record_by_id(record["id"])
                self.assertEqual(stored["status"], "已处理")
                self.assertEqual(stored["resolution"]["choice"], choice)
                self.assertEqual(len(self.log_rows()), 1)

                before = self.snapshot()
                other = "以旧为准" if choice != "以旧为准" else "非冲突"
                code, payload, raw, _ = self.run_resolve(
                    "--id", record["id"], "--choice", other
                )
                self.assert_failure(
                    code, payload, raw, 1, "conflict_already_resolved"
                )
                self.assertEqual(before, self.snapshot())
                self.assertEqual(len(self.log_rows()), 1)

    def test_fr037_four_choices_status_mapping_and_fingerprint_preserved(self):
        records = [
            self.pending_record(key=KEY + "|map-" + choice)
            for choice in self.CHOICES
        ]
        self.write_data(valid_data(records=records))
        expected_status = {
            "以新为准": "已处理",
            "以旧为准": "已处理",
            "暂存待核实": "待核实",
            "非冲突": "已处理",
        }
        for record in records:
            choice = [c for c in self.CHOICES if record["key"].endswith(c)][0]
            status = expected_status[choice]
            code, payload, raw, _ = self.run_resolve(
                "--id",
                record["id"],
                "--choice",
                choice,
                "--date",
                "2026-12-15",
                "--operator",
                "张警官",
            )
            data = self.assert_success(code, payload, raw)
            self.assertEqual(
                data["resolved"],
                [{"id": record["id"], "status": status, "changed": True}],
            )
            stored = self.record_by_id(record["id"])
            self.assertEqual(stored["status"], status)
            self.assertEqual(stored["resolution"]["choice"], choice)
            # ④ 保留同一条记录与指纹，供后续抑制审计
            self.assertEqual(stored["fingerprint"], record["fingerprint"])
            self.assertEqual(
                stored["fingerprint"],
                golden_fingerprint(
                    NEW_QUOTE, OLD_QUOTE, OLD_PATH, OLD_LOCATION
                ),
            )
        rows = self.log_rows()
        self.assertEqual(len(rows), 4)
        for record in records:
            matching = [row for row in rows if record["id"] in row["变更内容"]]
            self.assertEqual(len(matching), 1, record["id"])

    # ---------- FR-009 / FR-036：幂等与批量 ----------

    def test_fr009_fr036_same_choice_after_done_is_idempotent_no_log(self):
        record = self.done_record(note="首次裁决", date="2026-12-15")
        self.write_data(valid_data(records=[record]))
        self.write_text(self.LOG_NAME, self.OLD_LOG)
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-20",
            "--operator",
            "别人",
            "--note",
            "改备注",
        )
        data = self.assert_success(code, payload, raw)
        self.assertFalse(data["changed"])
        self.assertEqual(data["resolved"], [])
        self.assertEqual(data["unchanged"], [record["id"]])
        self.assertFalse(data["log_appended"])
        self.assertIsNone(data["page_updated"])
        self.assertEqual(before, self.snapshot())
        stored = self.record_by_id(record["id"])
        self.assertEqual(stored["resolution"]["note"], "首次裁决")
        self.assertEqual(stored["resolution"]["date"], "2026-12-15")
        self.assertEqual(len(self.log_rows()), 1)

    def test_fr009_all_pending_rejects_non_new_choices(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        before = self.snapshot()
        for choice in ("以旧为准", "暂存待核实", "非冲突"):
            with self.subTest(choice=choice):
                code, payload, raw, _ = self.run_resolve(
                    "--all-pending", "--choice", choice
                )
                self.assert_failure(
                    code, payload, raw, 1, "batch_choice_not_allowed"
                )
                self.assertEqual(before, self.snapshot())
                self.assertFalse(os.path.exists(self.log_path()))

    def test_fr009_all_pending_resolves_unresolved_each_logged(self):
        pending_a = self.pending_record(key=KEY + "|batch-a")
        held_b = self.held_record(key=KEY + "|batch-b")
        done_c = self.done_record(key=KEY + "|batch-c", choice="以旧为准")
        pending_d = self.pending_record(key=KEY + "|batch-d")
        records = [pending_a, held_b, done_c, pending_d]
        self.write_data(valid_data(records=records))
        self.write_text(self.LOG_NAME, self.OLD_LOG)
        targets = sorted(
            [pending_a, held_b, pending_d], key=lambda record: record["id"]
        )
        code, payload, raw, _ = self.run_resolve(
            "--all-pending",
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "批量人",
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["changed"])
        self.assertTrue(data["log_appended"])
        self.assertEqual(
            data["resolved"],
            [
                {"id": record["id"], "status": "已处理", "changed": True}
                for record in targets
            ],
        )
        self.assertEqual(data["unchanged"], [])
        stored = self.read_json()
        for record in targets:
            updated = self.record_by_id(record["id"], stored)
            self.assertEqual(updated["status"], "已处理")
            self.assertEqual(updated["resolution"]["choice"], "以新为准")
            self.assertEqual(updated["resolution"]["operator"], "批量人")
        untouched = self.record_by_id(done_c["id"], stored)
        self.assertEqual(untouched["resolution"]["choice"], "以旧为准")
        self.assertEqual(untouched["resolution"]["operator"], "张警官")

        rows = self.log_rows()
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["变更内容"], "旧记录")
        for index, record in enumerate(targets, 1):
            self.assertIn(record["id"], rows[index]["变更内容"])
            self.assertIn("以新为准", rows[index]["变更内容"])
            self.assertEqual(rows[index]["操作人"], "批量人")
            self.assertEqual(rows[index]["日期"], "2026-12-15")
        self.assertTrue(all(".conflicts.json" in row["影响文件"] for row in rows[1:]))

        # 再次全部选①：已无未决记录，changed=false，不追加日志
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--all-pending", "--choice", "以新为准", "--operator", "批量人"
        )
        data = self.assert_success(code, payload, raw)
        self.assertFalse(data["changed"])
        self.assertEqual(data["resolved"], [])
        self.assertEqual(data["unchanged"], [])
        self.assertFalse(data["log_appended"])
        self.assertEqual(before, self.snapshot())
        self.assertEqual(len(self.log_rows()), 4)

    def test_fr009_batch_ids_order_deduped_single_log_row_each(self):
        first = self.pending_record(key=KEY + "|ord-1")
        second = self.pending_record(key=KEY + "|ord-2")
        self.write_data(valid_data(records=[first, second]))
        code, payload, raw, _ = self.run_resolve(
            "--id",
            second["id"],
            "--id",
            first["id"],
            "--id",
            second["id"],
            "--choice",
            "以旧为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        data = self.assert_success(code, payload, raw)
        self.assertEqual(
            data["resolved"],
            [
                {"id": second["id"], "status": "已处理", "changed": True},
                {"id": first["id"], "status": "已处理", "changed": True},
            ],
        )
        self.assertEqual(data["unchanged"], [])
        rows = self.log_rows()
        self.assertEqual(len(rows), 2)
        self.assertIn(second["id"], rows[0]["变更内容"])
        self.assertIn(first["id"], rows[1]["变更内容"])
        self.assertNotIn(first["id"], rows[0]["变更内容"])
        self.assertNotIn(second["id"], rows[1]["变更内容"])

    def test_fr009_mixed_batch_changed_and_unchanged(self):
        pending = self.pending_record(key=KEY + "|mix-p")
        done = self.done_record(key=KEY + "|mix-d", choice="以新为准", note="原备注")
        self.write_data(valid_data(records=[pending, done]))
        code, payload, raw, _ = self.run_resolve(
            "--id",
            pending["id"],
            "--id",
            done["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["changed"])
        self.assertTrue(data["log_appended"])
        self.assertEqual(
            data["resolved"],
            [{"id": pending["id"], "status": "已处理", "changed": True}],
        )
        self.assertEqual(data["unchanged"], [done["id"]])
        rows = self.log_rows()
        self.assertEqual(len(rows), 1)
        self.assertIn(pending["id"], rows[0]["变更内容"])
        self.assertNotIn(done["id"], rows[0]["变更内容"])
        unchanged = self.record_by_id(done["id"])
        self.assertEqual(unchanged["resolution"]["note"], "原备注")

    def test_fr009_batch_any_invalid_rejects_whole_batch_zero_write(self):
        pending = self.pending_record(key=KEY + "|reject-p")
        handled = self.done_record(key=KEY + "|reject-h", choice="以旧为准")
        self.write_data(valid_data(records=[pending, handled]))
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id",
            pending["id"],
            "--id",
            "cf-0000000000000000",
            "--choice",
            "以新为准",
        )
        self.assert_failure(code, payload, raw, 1, "conflict_not_found")
        self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.log_path()))

        code, payload, raw, _ = self.run_resolve(
            "--id",
            pending["id"],
            "--id",
            handled["id"],
            "--choice",
            "以新为准",
        )
        self.assert_failure(code, payload, raw, 1, "conflict_already_resolved")
        self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.log_path()))
        self.assertEqual(self.record_by_id(pending["id"])["status"], "待处理")

    # ---------- FR-038 / FR-041：损坏、提交失败、dry-run、用法 ----------

    def test_fr038_missing_and_corrupted_file_rejected_zero_write(self):
        code, payload, raw, _ = self.run_resolve(
            "--id", "cf-0123456789abcdef", "--choice", "以新为准"
        )
        self.assert_failure(code, payload, raw, 1, "conflicts_not_found")
        self.assertEqual([], os.listdir(self.root))
        code, payload, raw, _ = self.run_resolve(
            "--id", "cf-0123456789abcdef", "--choice", "以新为准", "--dry-run"
        )
        self.assert_failure(code, payload, raw, 1, "conflicts_not_found")
        self.assertEqual([], os.listdir(self.root))

        bad = b"{broken"
        self.write_bytes(".conflicts.json", bad)
        before = self.snapshot()
        for extra in ([], ["--dry-run"]):
            with self.subTest(extra=extra):
                code, payload, raw, _ = self.run_resolve(
                    "--id",
                    "cf-0123456789abcdef",
                    "--choice",
                    "以新为准",
                    *extra
                )
                self.assert_failure(code, payload, raw, 1, "conflicts_corrupted")
                self.assertEqual(before, self.snapshot())
                self.assertEqual(self.read_bytes(self.conflicts_path()), bad)
                self.assertFalse(os.path.exists(self.log_path()))

    def test_fr036_fr038_project_mismatch_and_invalid_root(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--project",
            "other-case",
        )
        self.assert_failure(code, payload, raw, 1, "project_mismatch")
        self.assertEqual(before, self.snapshot())

        missing_root = os.path.join(self.tmp.name, "missing-root")
        code, payload, raw, _ = self.run_cli(
            [
                "resolve",
                "--root",
                missing_root,
                "--id",
                record["id"],
                "--choice",
                "以新为准",
            ]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_root")

        file_root = os.path.join(self.tmp.name, "file-root")
        with open(file_root, "wb") as handle:
            handle.write(b"not a dir")
        code, payload, raw, _ = self.run_cli(
            [
                "resolve",
                "--root",
                file_root,
                "--id",
                record["id"],
                "--choice",
                "以新为准",
            ]
        )
        self.assert_failure(code, payload, raw, 2, "invalid_root")

    def test_fr038_dry_run_zero_write_and_preview(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        before_without_log = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "预演人",
            "--note",
            "预演",
            "--dry-run",
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["dry_run"])
        self.assertTrue(data["changed"])
        self.assertEqual(data["date"], "2026-12-15")
        self.assertEqual(data["operator"], "预演人")
        self.assertEqual(
            data["resolved"],
            [{"id": record["id"], "status": "已处理", "changed": True}],
        )
        self.assertEqual(data["unchanged"], [])
        self.assertFalse(data["log_appended"])
        self.assertTrue(data["would_log"])
        self.assertIsNone(data["page_updated"])
        self.assertEqual(before_without_log, self.snapshot())
        self.assertFalse(os.path.exists(self.log_path()))
        self.assertEqual(self.record_by_id(record["id"])["status"], "待处理")

        # 已有日志时 dry-run 同样零改写
        self.write_text(self.LOG_NAME, self.OLD_LOG)
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id", record["id"], "--choice", "以新为准", "--dry-run"
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["changed"])
        self.assertEqual(before, self.snapshot())
        self.assertEqual(len(self.log_rows()), 1)

        # 已处理同选择 dry-run：changed=false 且不写
        actual_code, _, _, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        self.assertEqual(actual_code, 0)
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id", record["id"], "--choice", "以新为准", "--dry-run"
        )
        data = self.assert_success(code, payload, raw)
        self.assertTrue(data["dry_run"])
        self.assertFalse(data["changed"])
        self.assertEqual(data["unchanged"], [record["id"]])
        self.assertFalse(data["log_appended"])
        self.assertFalse(data["would_log"])
        self.assertEqual(before, self.snapshot())

    def test_fr041_commit_failure_rolls_back_pair_and_exits_4(self):
        first = self.pending_record(key=KEY + "|fail-1")
        second = self.pending_record(key=KEY + "|fail-2")
        self.write_data(valid_data(records=[first, second]))
        self.write_text(self.LOG_NAME, self.OLD_LOG)
        before = self.snapshot()
        calls = []
        real_replace = os.replace

        def flaky_replace(source, target):
            calls.append(target)
            if len(calls) == 2:
                raise OSError("注入故障：第二个文件替换失败")
            return real_replace(source, target)

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=flaky_replace
        ):
            code, payload, raw, _ = self.run_resolve(
                "--all-pending",
                "--choice",
                "以新为准",
                "--date",
                "2026-12-15",
                "--operator",
                "张警官",
            )
        self.assert_failure(code, payload, raw, 4, "commit_failed")
        self.assertEqual(len(calls), 2)
        self.assertEqual(before, self.snapshot())
        temp_files = [
            name for name in os.listdir(self.root) if name.endswith(".tmp")
        ]
        self.assertEqual([], temp_files)

    def test_fr041_malformed_changelog_is_commit_failed_exit_4(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        self.write_text(self.LOG_NAME, "# 变更日志\n\n没有表格。\n")
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        self.assert_failure(code, payload, raw, 4, "commit_failed")
        self.assertEqual(before, self.snapshot())

    def test_fr009_usage_errors_invalid_choice_date_and_page(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        before = self.snapshot()

        missing_choice = ["--id", record["id"]]
        missing_selector = ["--choice", "以新为准"]
        both_selectors = [
            "--id",
            record["id"],
            "--all-pending",
            "--choice",
            "以新为准",
        ]
        empty_id = ["--id", "   ", "--choice", "以新为准"]
        bad_date = [
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-13-40",
        ]
        bad_date_format = [
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026/12/15",
        ]
        unknown_option = [
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--unknown-flag",
        ]
        for argv in (
            missing_choice,
            missing_selector,
            both_selectors,
            empty_id,
            bad_date,
            bad_date_format,
            unknown_option,
        ):
            with self.subTest(argv=argv):
                code, payload, raw, _ = self.run_resolve(*argv)
                self.assert_failure(code, payload, raw, 2, "invalid_arguments")
                self.assertEqual(before, self.snapshot())

        # 非法 choice → 业务拒绝 1（零写），绝不默认选中
        for choice in ("①", "以新为准 ", "", "unknown"):
            with self.subTest(choice=choice):
                code, payload, raw, _ = self.run_resolve(
                    "--id", record["id"], "--choice", choice
                )
                self.assert_failure(code, payload, raw, 1, "invalid_choice")
                self.assertEqual(before, self.snapshot())

        # case-staff 不做 wiki 页面更新：--page 一律拒绝（页面动作边界）
        for page in ("wiki/entities/张三.md", "任意.md", ""):
            with self.subTest(page=page):
                code, payload, raw, _ = self.run_resolve(
                    "--id",
                    record["id"],
                    "--choice",
                    "以新为准",
                    "--page",
                    page,
                )
                self.assert_failure(code, payload, raw, 1, "page_invalid")
                self.assertEqual(before, self.snapshot())

    def test_fr036_resolve_help_is_json_envelope(self):
        code, payload, raw, _ = self.run_cli(["resolve", "--help"])
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["code"], "ok")
        self.assertIn("help", payload["data"])
        help_text = payload["data"]["help"]
        for flag in ("--root", "--id", "--all-pending", "--choice", "--note", "--date", "--operator", "--page", "--dry-run"):
            self.assertIn(flag, help_text)

    # ---------- FR-035 / FR-040 / FR-033：日期、操作人、日志格式与边界 ----------

    def test_fr035_fr040_default_date_and_operator_priority(self):
        first = self.pending_record(key=KEY + "|date-1")
        second = self.pending_record(key=KEY + "|date-2")
        self.write_data(valid_data(records=[first, second]))
        today = datetime.date.today().isoformat()
        with mock.patch.dict(
            os.environ, {"OPENHIVE_OPERATOR": "环境操作人"}, clear=False
        ):
            code, payload, raw, _ = self.run_resolve(
                "--id", first["id"], "--choice", "以旧为准"
            )
        data = self.assert_success(code, payload, raw)
        self.assertEqual(data["date"], today)
        self.assertEqual(data["operator"], "环境操作人")
        stored = self.record_by_id(first["id"])
        self.assertEqual(stored["resolution"]["date"], today)
        self.assertEqual(stored["resolution"]["operator"], "环境操作人")

        with mock.patch.dict(
            os.environ, {"OPENHIVE_OPERATOR": "环境操作人"}, clear=False
        ):
            code, payload, raw, _ = self.run_resolve(
                "--id",
                second["id"],
                "--choice",
                "以旧为准",
                "--date",
                "2026-12-15",
                "--operator",
                "显式操作人",
            )
        data = self.assert_success(code, payload, raw)
        self.assertEqual(data["operator"], "显式操作人")
        self.assertEqual(data["date"], "2026-12-15")
        stored = self.record_by_id(second["id"])
        self.assertEqual(stored["resolution"]["operator"], "显式操作人")
        self.assertEqual(stored["resolution"]["date"], "2026-12-15")
        rows = self.log_rows()
        self.assertEqual(rows[0]["操作人"], "环境操作人")
        self.assertEqual(rows[0]["日期"], today)
        self.assertEqual(rows[1]["操作人"], "显式操作人")
        self.assertEqual(rows[1]["日期"], "2026-12-15")

    def test_fr040_log_preserves_existing_bom_crlf_and_history(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        old_log = (
            b"\xef\xbb\xbf"
            + (
                "# 变更日志\r\n\r\n"
                "| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |\r\n"
                "|---|---|---|---|---|\r\n"
                "| 2026-12-01 | 旧记录 | 旧.md | 张警官 | 旧备注 |\r\n"
            ).encode("utf-8")
        )
        self.write_bytes(self.LOG_NAME, old_log)
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "非冲突",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        self.assert_success(code, payload, raw)
        after = self.read_bytes(self.log_path())
        self.assertTrue(after.startswith(old_log))
        rows = self.log_rows(after)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["变更内容"], "旧记录")
        self.assertIn(record["id"], rows[1]["变更内容"])
        self.assertIn("非冲突", rows[1]["变更内容"])

    def test_fr033_fr040_log_cell_sanitizes_but_record_keeps_note(self):
        record = self.pending_record(
            key=KEY + "|pipe",
            new_side={
                "path": NEW_PATH,
                "location": "结论",
                "quote": "张三|不涉案",
            },
        )
        second = self.pending_record(key=KEY + "|line")
        self.write_data(valid_data(records=[record, second]))
        note = "含|竖线\n换行且\u2028分隔"
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
            "--note",
            note,
        )
        self.assert_success(code, payload, raw)
        stored = self.record_by_id(record["id"])
        self.assertEqual(stored["resolution"]["note"], note)
        self.assertEqual(stored["new_side"]["quote"], "张三|不涉案")
        rows = self.log_rows()
        self.assertEqual(len(rows), 1)
        log_text = self.read_bytes(self.log_path()).decode("utf-8-sig")
        date_lines = [
            line for line in log_text.splitlines() if "2026-12-15" in line
        ]
        self.assertEqual(len(date_lines), 1)
        self.assertIn("含｜竖线", date_lines[0])
        self.assertIn("换行且", date_lines[0])
        self.assertNotIn(" ", log_text)
        self.assertIn("张三｜不涉案", rows[0]["变更内容"])
        self.assertIn("含｜竖线", rows[0]["备注"])
        self.assertIn("换行且", rows[0]["备注"])

        code, payload, raw, _ = self.run_resolve(
            "--id",
            second["id"],
            "--choice",
            "以新为准",
            "--date",
            "2026-12-16",
            "--operator",
            "张警官",
        )
        self.assert_success(code, payload, raw)
        self.assertEqual(len(self.log_rows()), 2)

    def test_fr029_fr030_fr031_fr032_actions_left_to_caller_and_page_boundary(self):
        new_marker = self.write_bytes(NEW_PATH, b"new output bytes\n")
        old_rel = "wiki/entities/张三.md"
        old_marker = self.write_bytes(old_rel, b"wiki page bytes\n")
        new_before = self.read_bytes(new_marker)
        old_before = self.read_bytes(old_marker)
        for index, choice in enumerate(self.CHOICES):
            with self.subTest(choice=choice):
                if os.path.exists(self.log_path()):
                    os.remove(self.log_path())
                record = self.pending_record(
                    key="person:P001|结论|%s#结论|旧|新-%d" % (old_rel, index),
                    old_side={
                        "path": old_rel,
                        "location": "结论",
                        "quote": OLD_QUOTE,
                    },
                )
                self.write_data(valid_data(records=[record]))
                before_files = set(self.snapshot().keys())
                code, payload, raw, _ = self.run_resolve(
                    "--id",
                    record["id"],
                    "--choice",
                    choice,
                    "--date",
                    "2026-12-15",
                    "--operator",
                    "张警官",
                )
                data = self.assert_success(code, payload, raw)
                self.assertIsNone(data["page_updated"])
                after_files = set(self.snapshot().keys())
                self.assertEqual(
                    after_files - before_files, {self.LOG_NAME}
                )
                self.assertEqual(self.read_bytes(new_marker), new_before)
                self.assertEqual(self.read_bytes(old_marker), old_before)

    # ---------- FR-020 / FR-032：④ 非冲突指纹抑制闭环 ----------

    def test_fr020_fr032_non_conflict_fingerprint_suppresses_rerun_check(self):
        self.write_text(
            self.P_LEDGER,
            "\n".join(
                [
                    "| " + " | ".join(self.P_HEADER) + " |",
                    "|" + "|".join(["---"] * len(self.P_HEADER)) + "|",
                    self.P_ROW,
                ]
            )
            + "\n",
        )
        item = {
            "anchor": {"kind": "person", "id": "P001"},
            "attribute": "结论",
            "side": {
                "path": self.CHECK_NEW_PATH,
                "location": "结论",
                "quote": self.NEW_QUOTE,
            },
            "facts": {},
            "evidence": ["Z-017", "M-023"],
        }
        judgment = {
            "类型": "结论矛盾",
            "双方引用原文": {"本次": self.NEW_QUOTE, "已有": "嫌疑人"},
            "双方出处": {
                "本次": self.CHECK_NEW_PATH + "#结论",
                "已有": self.P_LEDGER + "#P001",
            },
            "置信度": "高",
        }
        input_path = self.write_json_input({"items": [item]}, "resolve-item.json")
        judgments_path = self.write_json_input(
            {"judgments": [judgment]}, "resolve-judgment.json"
        )
        check_argv = [
            "check",
            "--root",
            self.root,
            "--operation",
            "person_report",
            "--input",
            input_path,
        ]
        code, payload, raw, _ = self.run_cli(check_argv)
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["mode"], "semantic")

        code, payload, raw, _ = self.run_cli(
            check_argv + ["--judgments", judgments_path]
        )
        self.assertEqual(code, 0, raw)
        self.assertEqual(len(payload["data"]["conflicts"]), 1)
        conflict = payload["data"]["conflicts"][0]
        conflict_id = conflict["id"]
        self.assertEqual(
            conflict["fingerprint"],
            golden_fingerprint(
                self.NEW_QUOTE, conflict["old_side"]["quote"],
                conflict["old_side"]["path"], conflict["old_side"]["location"],
            ),
        )

        code, payload, raw, _ = self.run_resolve(
            "--id",
            conflict_id,
            "--choice",
            "非冲突",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        self.assert_success(code, payload, raw)
        stored = self.record_by_id(conflict_id)
        self.assertEqual(stored["status"], "已处理")
        self.assertEqual(stored["resolution"]["choice"], "非冲突")
        self.assertEqual(stored["fingerprint"], conflict["fingerprint"])

        code, payload, raw, _ = self.run_cli(
            check_argv + ["--judgments", judgments_path]
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual(data["new_ids"], [])
        self.assertEqual(data["conflicts"], [])
        self.assertEqual(
            data["suppressed"],
            [{"candidate_id": candidate["candidate_id"], "conflict_id": conflict_id}],
        )
        self.assertEqual(
            data["receipt"], "已比对：与专案台账无冲突（比对 1 个对象）"
        )

    def test_fr021_only_judges_contradiction_never_truth_or_auto_modifies_documents(self):
        record = self.pending_record()
        self.write_data(valid_data(records=[record]))
        new_path = os.path.join(self.root, *self.CHECK_NEW_PATH.split("/"))
        old_path = os.path.join(self.root, *self.P_LEDGER.split("/"))
        self.write_text(self.CHECK_NEW_PATH, "# 新报告\n结论：张三不涉案\n")
        self.write_text(self.P_LEDGER, "# 人员台账\nP001 状态=嫌疑人\n")
        new_before = self.read_bytes(new_path)
        old_before = self.read_bytes(old_path)

        # 没有用户明确选择时拒绝，不替用户判定哪边为真
        code, payload, raw, _ = self.run_resolve("--id", record["id"])
        self.assertEqual(code, 2, raw)
        self.assertEqual(payload["code"], "invalid_arguments")
        self.assertEqual(self.read_bytes(new_path), new_before)
        self.assertEqual(self.read_bytes(old_path), old_before)

        # 暂存待核实：只改冲突台账状态，不改双方结论文档
        code, payload, raw, _ = self.run_resolve(
            "--id",
            record["id"],
            "--choice",
            "暂存待核实",
            "--date",
            "2026-12-15",
            "--operator",
            "张警官",
        )
        self.assert_success(code, payload, raw)
        stored = self.record_by_id(record["id"])
        self.assertEqual(stored["status"], "待核实")
        self.assertIsNone(stored.get("truth"))
        self.assertEqual(self.read_bytes(new_path), new_before)
        self.assertEqual(self.read_bytes(old_path), old_before)


class ConflictsNodeIntegrationTest(unittest.TestCase):
    """feat 026，T007：专案 A 线五个确认节点接入文档与固定夹具。

    覆盖 FR-005 / FR-006 / FR-007 / FR-008 / FR-009 / FR-017 / FR-018 /
    FR-022 / FR-029 / FR-030 / FR-031 / FR-032 / FR-049：
    五节点 operation 合法值与文档步骤、清单结构与 AI 固定结构、无冲突与失败
    固定回执、已签发 / 已发放只读不改原件、② 待澄清不落定论、③ / ④ 动作
    落点、批量「全部选①（以新为准）」且无默认选项。文档断言先切出对应小节，
    按必要整句或字面量比对（``#006-22`` / ``#005-18``），不用空泛子串。
    """

    SKILL_DIR = os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    )
    P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
    Z_LEDGER = "摘录/00-材料摘录台账.md"
    D_LEDGER = "文书/00-文书登记表.md"
    A_LEDGER = "研判/00-研判索引.md"
    CASE_INFO = "案件信息.md"
    REPORT_NEW_PATH = "研判/02-综合研判/05-人员研判报告.md"
    CHANGELOG = "变更日志.md"
    ISSUED_DOC = "文书/D001-讯问笔录-张三-2026-12-01.md"
    RELEASED_DOC = "文书/2026-12-01-询问笔录-张三-发放版.md"

    P_HEADER = (
        "P编号", "姓名", "别名", "身份", "角色/层级", "单位/组织",
        "状态", "关联L/E", "对象页", "备注",
    )
    P_ROW = (
        "| P001 | 张三 | 三哥 | 嫌疑人 | 主犯 | 某公司 | 在逃 | E001 "
        "| 02-人员档案/P001-张三.md | 身份证号 110101199001011234（未实名核验） |"
    )
    P002_ROW = (
        "| P002 | 李四 |  | 嫌疑人 | 从犯 | 某公司 | 在逃 | E002 "
        "| 02-人员档案/P002-李四.md | 无 |"
    )
    Z_HEADER = (
        "摘录号", "M编号", "材料类型", "时间", "主体",
        "要点（事实）", "原文定位", "可作证据", "状态",
    )
    Z_ROW = (
        "| Z001 | M001 | 言词 | 2026-12-01 | 张三（P001） | "
        "张三称只负责取款 | 第2页第3行 | 待评估 | 已核对 |"
    )
    D_HEADER = (
        "D编号", "文档", "路径", "来源记录", "模板", "状态",
        "源版本（指纹）", "复核人", "复核时间",
    )
    D_ISSUED_ROW = (
        "| D001 | 讯问笔录 | 文书/D001-讯问笔录-张三-2026-12-01.md | Z001 "
        "| 讯问笔录 | 已签发 | sha256:issued | 张警官 | 2026-12-01 |"
    )
    D_RELEASED_ROW = (
        "| D002 | 询问笔录 | 文书/D002-询问笔录-李四-2026-12-01.md | Z001 "
        "| 询问笔录 | 已发放 | sha256:released | 张警官 | 2026-12-01 |"
    )
    A_HEADER = (
        "A编号", "日期", "主题/问题", "输入E/F/A", "推理摘要",
        "结论（事实说明什么）", "新线索L", "置信度", "状态",
        "产出/下一步", "复核人",
    )
    A_ROW = (
        "| A001 | 2026-12-01 | 资金流向 | E001 | 资金流向研判 "
        "| 资金最终归集至王五控制的账户 |  | 高 | 已证实 |  | 张警官 |"
    )
    CASE_INFO_TEXT = (
        "# 案件信息\n\n"
        "## 基本信息\n\n"
        "| 项目 | 内容 |\n"
        "|---|---|\n"
        "| 案件名称 | 测试案件 |\n\n"
        "## 阶段看板\n\n"
        "| 阶段 | 状态 | 开始日期 | 法定期限或节点 | 负责人 | 下一步 | 阻塞或风险 | 完成标志 |\n"
        "|---|---|---|---|---|---|---|---|\n"
        "| 分析研判 | 已完成 | 2026-12-01 |  | 张警官 |  |  |  |\n"
        "| 调查取证 | 进行中 | 2026-12-02 |  | 张警官 |  |  |  |\n"
        "| 沟通对接 | 未开始 |  |  | 张警官 |  |  |  |\n"
        "| 落地侦查 | 未开始 |  |  | 张警官 |  |  |  |\n"
        "| 收网抓捕 | 未开始 |  |  | 张警官 |  |  |  |\n"
        "| 询问讯问 | 未开始 |  |  | 张警官 |  |  |  |\n"
        "| 报捕起诉 | 未开始 |  |  | 张警官 |  |  |  |\n"
    )

    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    RECORD_KEYS = {
        "id", "key", "status", "type", "confidence", "new_side",
        "old_side", "evidence", "discovered_at", "operation",
        "fingerprint", "resolution",
    }
    FIXED_FAILURE = "本次未完成冲突比对"
    FIXED_NO_CONFLICT = "已比对：与专案台账无冲突（比对 N 个对象）"
    CHOICE_LINE = (
        "- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）"
    )
    INPUT_EXAMPLE = (
        '{"items": [{"anchor": {"kind": "person", "id": "P001"}, '
        '"attribute": "状态", "side": {"path": "项目相对路径", '
        '"location": "定位", "quote": "本次拟写原文"}, '
        '"facts": {"身份": null, "状态": null, "身份证号": null, '
        '"金额": null, "时间": null, "文号": null}, '
        '"evidence": ["Z-017", "M-023"]}]}'
    )
    JUDGMENT_EXAMPLE = (
        '{"judgments": [{"类型": "结论矛盾", '
        '"双方引用原文": {"本次": "本次原文片段", "已有": "已有原文片段"}, '
        '"双方出处": {"本次": "path#location", "已有": "path#location"}, '
        '"置信度": "高"}]}'
    )
    CONFLICT_APPEND = "冲突清单追加在本次确认清单/回执末尾，可当场回复选择"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "case-2026-001")
        os.makedirs(self.root)
        self.write_ledger(self.P_LEDGER, self.P_HEADER, [self.P_ROW, self.P002_ROW])
        self.write_ledger(self.Z_LEDGER, self.Z_HEADER, [self.Z_ROW])
        self.write_ledger(
            self.D_LEDGER,
            self.D_HEADER,
            [self.D_ISSUED_ROW, self.D_RELEASED_ROW],
        )
        self.write_ledger(self.A_LEDGER, self.A_HEADER, [self.A_ROW])
        self.write_text(self.CASE_INFO, self.CASE_INFO_TEXT)
        self.write_bytes(
            self.ISSUED_DOC,
            b"\xef\xbb\xbf# \xe8\xae\xaf\xe9\x97\xae\xe7\xac\x94\xe5\xbd\x95\r\n\r\n"
            b"\xe5\xbc\xa0\xe4\xb8\x89\xef\xbc\x88P001\xef\xbc\x89\xe7\xa7\xb0\xe5\x8f\xaa"
            b"\xe8\xb4\x9f\xe8\xb4\xa3\xe5\x8f\x96\xe6\xac\xbe\xe3\x80\x82\r\n",
        )
        self.write_bytes(
            self.RELEASED_DOC,
            b"# \xe5\x8f\x91\xe6\x94\xbe\xe7\x89\x88\r\n\r\n\xe6\x97\xa0\xe6\x94\xb9\xe5\x8a\xa8\xe3\x80\x82\r\n",
        )
        self.write_text(
            self.REPORT_NEW_PATH,
            "# 人员研判报告\n\n张三（P001）不涉案\n",
        )
        self._input_counter = 0
        self._judgment_counter = 0
        self.skill = self._read_doc("SKILL.md")
        self.workflow = self._read_doc("references/内勤工作流.md")
        self.person_report = self._read_doc("references/人员研判报告.md")
        self.shared = self._section(self.workflow, "入口与固定顺序")
        self.oral = self._section(self.workflow, "口述入账")
        self.zd = self._section(self.workflow, "材料摘录（Z）与文书登记（D）")
        self.closeout = self._section(self.workflow, "收口：一次分析结束")
        self.stage_sub = self._subsection(
            self.closeout, "阶段看板核对（收口后，只提示不改）"
        )
        self.person_flow = self._section(self.person_report, "生成流程")
        self.skill_entry_two = self._section(self.skill, "入口二：记录今日动态")
        self.skill_entry_three = self._section(self.skill, "入口三：收口")
        self.skill_entry_four = self._section(self.skill, "入口四：人员研判报告")

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- helpers ----------

    def _read_doc(self, relative):
        path = os.path.join(self.SKILL_DIR, *relative.split("/"))
        with io.open(path, "r", encoding="utf-8") as handle:
            return handle.read()

    @staticmethod
    def _section(text, heading):
        marker = "## " + heading
        start = text.index(marker)
        rest = text[start + len(marker):]
        end = rest.find("\n## ")
        return rest if end == -1 else rest[:end]

    @staticmethod
    def _subsection(text, heading):
        marker = "### " + heading
        start = text.index(marker)
        rest = text[start + len(marker):]
        ends = [index for index in (rest.find("\n### "), rest.find("\n## ")) if index != -1]
        end = min(ends) if ends else -1
        return rest if end == -1 else rest[:end]

    @staticmethod
    def _between(text, start_marker, end_marker):
        start = text.index(start_marker)
        end = text.index(end_marker, start)
        return text[start:end]

    def write_bytes(self, rel_path, raw):
        path = os.path.join(self.root, *rel_path.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def write_text(self, rel_path, text):
        return self.write_bytes(rel_path, text.encode("utf-8"))

    def write_ledger(self, rel_path, header, rows):
        lines = [
            "| " + " | ".join(header) + " |",
            "|" + "|".join(["---"] * len(header)) + "|",
        ]
        lines.extend(rows)
        return self.write_text(rel_path, "\n".join(lines) + "\n")

    def read_bytes(self, rel_path):
        with open(os.path.join(self.root, *rel_path.split("/")), "rb") as handle:
            return handle.read()

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, self.root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[rel] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def write_json(self, payload, name):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def run_cli(self, argv):
        from scripts import conflicts

        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        payload = json.loads(raw)
        return code, payload, raw, err.getvalue()

    def check_candidates(self, items, operation, extra=None):
        self._input_counter += 1
        input_path = self.write_json(
            {"items": items}, "input-%d.json" % self._input_counter
        )
        argv = [
            "check", "--root", self.root, "--operation", operation,
            "--input", input_path, "--json",
        ]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def check_judged(self, items, judgments, operation, extra=None):
        self._input_counter += 1
        input_path = self.write_json(
            {"items": items}, "input-%d.json" % self._input_counter
        )
        self._judgment_counter += 1
        judgments_path = self.write_json(
            {"judgments": judgments},
            "judgments-%d.json" % self._judgment_counter,
        )
        argv = [
            "check", "--root", self.root, "--operation", operation,
            "--input", input_path, "--judgments", judgments_path, "--json",
        ]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def make_item(
        self,
        anchor_kind="person",
        anchor_id="P001",
        attribute="结论",
        quote="张三（P001）不涉案",
        path=None,
        location="结论",
        facts=None,
        evidence=None,
    ):
        return {
            "anchor": {"kind": anchor_kind, "id": anchor_id},
            "attribute": attribute,
            "side": {
                "path": path or self.REPORT_NEW_PATH,
                "location": location,
                "quote": quote,
            },
            "facts": {} if facts is None else facts,
            "evidence": ["Z-017", "M-023"] if evidence is None else evidence,
        }

    def make_judgment(
        self,
        ctype="结论矛盾",
        new_quote="张三（P001）不涉案",
        old_quote="在逃",
        new_source=None,
        old_source=None,
        confidence="高",
    ):
        return {
            "类型": ctype,
            "双方引用原文": {"本次": new_quote, "已有": old_quote},
            "双方出处": {
                "本次": new_source
                if new_source is not None
                else (self.REPORT_NEW_PATH + "#结论"),
                "已有": old_source
                if old_source is not None
                else (self.P_LEDGER + "#P001"),
            },
            "置信度": confidence,
        }

    def read_conflicts(self):
        path = os.path.join(self.root, ".conflicts.json")
        with io.open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)

    def read_changelog_rows(self):
        path = os.path.join(self.root, self.CHANGELOG)
        with io.open(path, "r", encoding="utf-8-sig") as handle:
            text = handle.read()
        return tables.require_table(text, conflict_store.CHANGELOG_HEADER).rows

    def record_by_id(self, conflict_id):
        for record in self.read_conflicts()["records"]:
            if record["id"] == conflict_id:
                return record
        raise AssertionError("record not found: %s" % conflict_id)

    def node_cases(self):
        oral_item = self.make_item(
            attribute="状态",
            quote="口述入账：张三（P001）状态待定",
            path="专案协同/04-线索流转/00-线索台账.md",
            location="L003",
            facts={"状态": "待定"},
            evidence=["Z-001"],
        )
        zd_item = self.make_item(
            anchor_kind="摘要",
            anchor_id="Z001",
            attribute="文句",
            quote="讯问笔录：张三称只负责取款，不参与策划",
            path=self.Z_LEDGER,
            location="Z002",
            evidence=["Z-001", "M-001"],
        )
        person_item = self.make_item()
        closeout_item = self.make_item(
            anchor_kind="专题",
            anchor_id="A001",
            quote="收口专题：资金最终归集至王五控制的账户",
            path="研判/01-专题研判/A001-资金流向.md",
            location="结论",
            evidence=["E001"],
        )
        stage_item = self.make_item(
            anchor_kind="stage",
            anchor_id="收网抓捕",
            attribute="状态",
            quote="阶段看板：收网抓捕进行中",
            path=self.CASE_INFO,
            location="阶段看板-收网抓捕",
            facts={"状态": "进行中"},
            evidence=["A001"],
        )
        return {
            "oral_entry": (oral_item, "hard", self.P_LEDGER),
            "z_d": (zd_item, "semantic", self.Z_LEDGER),
            "person_report": (person_item, "semantic", self.P_LEDGER),
            "closeout_plan": (closeout_item, "semantic", self.A_LEDGER),
            "stage_board": (stage_item, "hard", self.CASE_INFO),
        }

    # ---------- FR-005 五节点触发与文档步骤 ----------

    def test_fr005_five_nodes_document_steps_and_fixture_operation_check(self):
        """FR-005 射程（修复轮诚实口径）：
        前半段断言 SKILL/references 文档在既有小节写清五个确认节点调用步骤；
        后半段以固定夹具按 operation 调用 ``conflicts.py check`` 验证 CLI 行为。
        节点脚本本身不调用 conflicts.py（设计为文档驱动，会话 AI 按 SKILL 执行）；
        真实 LLM/会话驱动五个节点的端到端冒烟未自动化，列入 quickstart 缺口表。
        """
        commands = {
            "oral_entry": (
                "python scripts/conflicts.py check --root <项目根> "
                "--operation oral_entry --input <本次拟写.json> --json"
            ),
            "z_d": (
                "python scripts/conflicts.py check --root <项目根> "
                "--operation z_d --input <本次拟写.json> --json"
            ),
            "person_report": (
                "python scripts/conflicts.py check --root <项目根> "
                "--operation person_report --input <本次拟写.json> --json"
            ),
            "closeout_plan": (
                "python scripts/conflicts.py check --root <项目根> "
                "--operation closeout_plan --input <本次拟写.json> --json"
            ),
            "stage_board": (
                "python scripts/conflicts.py check --root <项目根> "
                "--operation stage_board --input <本次拟写.json> --json"
            ),
        }
        for operation, command in commands.items():
            with self.subTest(node=operation):
                self.assertIn(command, self.skill)
                self.assertIn("--operation %s" % operation, self.shared)
        self.assertIn("--operation <oral_entry|z_d|person_report|closeout_plan|stage_board>", self.shared)
        self.assertIn(commands["oral_entry"], self.skill_entry_two)
        self.assertIn(commands["z_d"], self.skill_entry_two)
        self.assertIn(commands["person_report"], self.skill_entry_four)
        self.assertIn(commands["closeout_plan"], self.skill_entry_three)
        self.assertIn(commands["stage_board"], self.skill_entry_three)

        self.assertIn(commands["oral_entry"], self.oral)
        self.assertIn(self.CONFLICT_APPEND, self.oral)
        self.assertIn(commands["z_d"], self.zd)
        self.assertIn("口供 / 讯问笔录冲突一律经材料摘录 Z 进入比对", self.zd)
        self.assertIn("不新增「笔录整理」确认节点", self.zd)
        self.assertIn(commands["closeout_plan"], self.closeout)
        self.assertIn("`plan` 输出清单后、人确认前", self.closeout)
        self.assertIn("不修改 `closeout.py` 行为", self.closeout)
        self.assertIn(commands["stage_board"], self.stage_sub)
        self.assertIn("形成阶段核对建议后、交人确认前", self.stage_sub)
        self.assertNotIn("对照前按", self.stage_sub)
        self.assertIn("只提示不改阶段状态", self.stage_sub)
        self.assertIn(commands["person_report"], self.person_flow)
        self.assertIn("`check` 无阻断后、`render` 之前", self.person_flow)
        self.assertIn(
            "固定顺序：先 `check`（零写入）→ 需要时 `migrate` → 再 `check` "
            "→ 冲突比对 → 无阻断后 `render`。",
            self.person_flow,
        )
        self.assertLess(
            self.person_flow.index(commands["person_report"]),
            self.person_flow.index(
                "python scripts/person_report.py render --root <项目根> --date YYYY-MM-DD"
            ),
        )

        step4_start = self.skill_entry_two.index("4. 任何写入台账前")
        step5_start = self.skill_entry_two.index("5. 材料要摘成条目")
        step6_start = self.skill_entry_two.index("6. 分析中发现")
        step4 = self.skill_entry_two[step4_start:step5_start]
        step5 = self.skill_entry_two[step5_start:step6_start]
        self.assertIn(commands["oral_entry"], step4)
        self.assertNotIn(commands["oral_entry"], step5)
        self.assertNotIn("--operation oral_entry", step5)
        self.assertIn(commands["z_d"], step5)
        self.assertNotIn("--operation z_d", step4)
        self.assertIn(self.CONFLICT_APPEND, step4)
        self.assertIn(self.CONFLICT_APPEND, step5)

        before = self.snapshot()
        for operation, (item, expected_mode, expected_old_path) in self.node_cases().items():
            with self.subTest(fixture_operation=operation):
                code, payload, raw, _ = self.check_candidates([item], operation)
                self.assertEqual(0, code, raw)
                self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
                self.assertTrue(payload["ok"], raw)
                data = payload["data"]
                self.assertEqual("candidates", data["mode"])
                self.assertEqual(operation, data["operation"])
                self.assertEqual(1, data["compared_count"])
                self.assertEqual(1, len(data["candidates"]), raw)
                candidate = data["candidates"][0]
                self.assertEqual(expected_mode, candidate["mode"])
                self.assertEqual(expected_old_path, candidate["old_side"]["path"])
        self.assertEqual(before, self.snapshot(), "候选期 check 不得写盘")

    # ---------- FR-017 / FR-022 清单结构与 AI 固定结构 ----------

    def test_fr017_fr022_conflict_list_structure_ai_structure_and_options(self):
        self.assertIn(self.INPUT_EXAMPLE, self.shared)
        self.assertIn(self.JUDGMENT_EXAMPLE, self.shared)
        self.assertIn(
            "枚举提示：`类型` 只能取 `结论矛盾` / `新旧替代` / `重复` 之一；"
            "`置信度` 只能取 `高` / `中` / `低` 之一。",
            self.shared,
        )
        self.assertNotIn('"结论矛盾|新旧替代|重复"', self.shared)
        self.assertNotIn('"高|中|低"', self.shared)
        self.assertIn(
            '只有 `mode:"semantic"` 候选需要 AI 按固定结构判定；'
            '`mode:"hard"` 候选由脚本直接定级，不需要也不应造 `类型="硬冲突"` 判定',
            self.shared,
        )
        self.assertIn(
            "仅有硬冲突或零候选时，仍须以 `--judgments <判断结果.json>`"
            '（可为 `{"judgments": []}`）进入判定期，才能落盘或取得固定无冲突回执',
            self.shared,
        )
        self.assertIn(
            "`--judgments` 是独立 JSON 文件，与同一 `--input` 配合，不是写进 `items`",
            self.shared,
        )
        self.assertIn(
            "AI 只判断两侧原文属结论矛盾 / 新旧替代 / 重复，"
            "不决定哪边为真、不认定事实真伪、不改写结论或双方引文",
            self.shared,
        )
        self.assertIn('`mode:"semantic"`', self.shared)
        self.assertIn('`mode:"hard"`', self.shared)
        self.assertIn(self.CHOICE_LINE, self.shared)
        self.assertIn("任何选项都不设默认选中", self.shared)
        self.assertIn("全部选①（以新为准）", self.shared)
        self.assertIn(
            "--all-pending --choice 以新为准",
            self.shared,
        )
        self.assertIn(
            "python scripts/conflicts.py resolve --root <项目根> --id <冲突编号> "
            "--choice <以新为准|以旧为准|暂存待核实|非冲突> "
            "[--note <备注>] [--date YYYY-MM-DD] --json",
            self.shared,
        )
        self.assertIn(
            "python scripts/conflicts.py resolve --root <项目根> --all-pending "
            "--choice 以新为准 [--note <备注>] [--date YYYY-MM-DD] --json",
            self.shared,
        )
        self.assertIn(
            "① 以新为准：按原路径更新本次产出；已签发 / 已发放的旧原件字节不变，"
            "只在 `变更日志.md` 追加留痕",
            self.shared,
        )
        self.assertIn("批量仅允许选①", self.shared)
        self.assertIn("全部选①（以新为准）", self.person_flow)

        self.assertIn(self.CONFLICT_APPEND, self.shared)
        closeout_plan_step = self._between(
            self.closeout, "1. **出清单", "2. **人确认"
        )
        skill_closeout_plan = self._between(
            self.skill_entry_three, "2. 收口前先做", "3. 再 `apply`"
        )
        skill_stage = self.skill_entry_three[
            self.skill_entry_three.index("8. 收口完成后"):
        ]
        skill_person_step = self._between(
            self.skill_entry_four, "3. `check` 无阻断后", "3. 产物固定"
        )
        for label, text in (
            ("口述入账", self.oral),
            ("Z/D", self.zd),
            ("收口清单", closeout_plan_step),
            ("阶段看板", self.stage_sub),
            ("人员研判", self.person_flow),
            ("SKILL 收口", skill_closeout_plan),
            ("SKILL 阶段看板", skill_stage),
            ("SKILL 人员研判", skill_person_step),
        ):
            with self.subTest(append_section=label):
                self.assertIn(self.CONFLICT_APPEND, text)

        item = self.make_item()
        judgment = self.make_judgment(
            new_quote="张三（P001）不涉案",
            old_quote="在逃",
            old_source=self.P_LEDGER + "#P001",
        )
        code, payload, raw, _ = self.check_judged([item], [judgment], "person_report")
        self.assertEqual(0, code, raw)
        self.assertEqual([], payload["warnings"])
        data = payload["data"]
        self.assertEqual("judged", data["mode"])
        self.assertEqual("person_report", data["operation"])
        self.assertEqual(1, data["compared_count"])
        self.assertIsNone(data["receipt"])
        self.assertEqual(1, len(data["conflicts"]))
        record = data["conflicts"][0]
        self.assertEqual(self.RECORD_KEYS, set(record.keys()))
        self.assertEqual("待处理", record["status"])
        self.assertEqual("结论矛盾", record["type"])
        self.assertEqual("须处理", record["confidence"])
        self.assertEqual("person_report", record["operation"]["kind"])
        self.assertEqual("人员研判报告生成确认", record["operation"]["label"])
        self.assertEqual(item["side"]["quote"], record["new_side"]["quote"])
        self.assertIn("在逃", record["old_side"]["quote"])
        session = data["session_block"]
        self.assertIn("### 冲突 1 · 结论矛盾 · 须处理", session)
        self.assertIn(
            "- 本次：%s：%s#%s「%s」"
            % (
                record["id"],
                item["side"]["path"],
                item["side"]["location"],
                record["new_side"]["quote"],
            ),
            session,
        )
        self.assertIn(
            "- 已有：%s#%s「%s」"
            % (
                record["old_side"]["path"],
                record["old_side"]["location"],
                record["old_side"]["quote"],
            ),
            session,
        )
        self.assertIn("- 依据：Z-017、M-023", session)
        self.assertIn(self.CHOICE_LINE, session)

    # ---------- FR-008 / FR-049 无冲突与失败固定回执 ----------

    def test_fr008_fr049_fixed_receipts_for_no_conflict_and_script_failure(self):
        for label, text in (
            ("SKILL.md", self.skill),
            ("内勤工作流.md", self.workflow),
            ("人员研判报告.md", self.person_report),
        ):
            with self.subTest(doc=label):
                self.assertIn(self.FIXED_NO_CONFLICT, text)
                self.assertIn(self.FIXED_FAILURE, text)
        self.assertIn("继续原流程、不阻塞，也不宣称无冲突", self.shared)

        item = self.make_item(
            anchor_kind="person",
            anchor_id="P999",
            quote="查无此人",
        )
        code, payload, raw, _ = self.check_judged([item], [], "person_report")
        self.assertEqual(0, code, raw)
        data = payload["data"]
        self.assertEqual([], data["conflicts"])
        self.assertEqual("", data["session_block"])
        self.assertEqual([], data["new_ids"])
        self.assertEqual("已比对：与专案台账无冲突（比对 1 个对象）", data["receipt"])
        self.assertEqual([], self.read_conflicts()["records"])

        before = self.snapshot()
        bad_path = os.path.join(self.tmp.name, "bad-input.json")
        with io.open(bad_path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        code, payload, raw, _ = self.run_cli(
            [
                "check", "--root", self.root, "--operation", "oral_entry",
                "--input", bad_path, "--json",
            ]
        )
        self.assertEqual(2, code, raw)
        self.assertFalse(payload["ok"])
        self.assertEqual("invalid_json", payload["code"])
        self.assertTrue(payload["message"].startswith(self.FIXED_FAILURE))
        self.assertEqual({}, payload["data"])
        self.assertEqual(before, self.snapshot(), "失败路径不得写盘")

    # ---------- FR-029 / FR-038 已签发 / 已发放旧原件只读 ----------

    def test_fr029_fr038_issued_distributed_read_only_bytes_unchanged(self):
        self.assertIn("D 表只读识别", self.zd)
        self.assertIn(
            "`状态` 为 `已签发` / `已发放` 的行及既有 `*-发放版.md` 作为只读旧侧",
            self.zd,
        )
        self.assertIn("都不改原件字节", self.zd)
        self.assertIn(
            "`check` / `resolve` 不修改台账、既有文档、已签发 / 已发放文书及 `*-发放版.md` 原文",
            self.shared,
        )

        d_before = self.read_bytes(self.D_LEDGER)
        issued_before = self.read_bytes(self.ISSUED_DOC)
        released_before = self.read_bytes(self.RELEASED_DOC)
        item = self.make_item(
            anchor_kind="文书",
            anchor_id="D001",
            attribute="状态",
            quote="收到回执：D001 状态已发放",
            path=self.Z_LEDGER,
            location="Z002",
            facts={"状态": "已发放"},
            evidence=["Z-001"],
        )
        code, payload, raw, _ = self.check_judged([item], [], "z_d")
        self.assertEqual(0, code, raw)
        data = payload["data"]
        self.assertEqual(1, len(data["conflicts"]), raw)
        conflict = data["conflicts"][0]
        self.assertEqual("硬冲突", conflict["type"])
        self.assertEqual("z_d", conflict["operation"]["kind"])
        self.assertEqual(self.D_LEDGER, conflict["old_side"]["path"])
        self.assertIn("已签发", conflict["old_side"]["quote"])
        self.assertIsNone(data["receipt"])
        conflict_id = conflict["id"]

        code, payload, raw, _ = self.run_cli(
            [
                "resolve", "--root", self.root, "--id", conflict_id,
                "--choice", "以新为准", "--note", "仅标注不覆盖原件",
                "--date", "2026-12-15", "--operator", "张警官", "--json",
            ]
        )
        self.assertEqual(0, code, raw)
        self.assertTrue(payload["data"]["changed"])
        self.assertTrue(payload["data"]["log_appended"])
        self.assertIsNone(payload["data"]["page_updated"])
        self.assertEqual(d_before, self.read_bytes(self.D_LEDGER))
        self.assertEqual(issued_before, self.read_bytes(self.ISSUED_DOC))
        self.assertEqual(released_before, self.read_bytes(self.RELEASED_DOC))
        stored = self.record_by_id(conflict_id)
        self.assertEqual("已处理", stored["status"])
        self.assertEqual("以新为准", stored["resolution"]["choice"])
        rows = self.read_changelog_rows()
        self.assertEqual(1, len(rows), rows)
        self.assertIn(conflict_id, rows[0]["变更内容"])
        self.assertIn("以新为准", rows[0]["变更内容"])
        self.assertIn(".conflicts.json", rows[0]["影响文件"])
        self.assertIn(self.Z_LEDGER, rows[0]["影响文件"])

    # ---------- FR-030 选项② 待澄清不落定论 ----------

    def test_fr030_choice_old_wins_marks_inconsistent_not_final(self):
        self.assertIn(
            "② 以旧为准：保留新产出并标记「与已有知识不一致，待澄清」，"
            "不删除新产出、新结论不落定论",
            self.shared,
        )
        self.assertIn("与已有知识不一致，待澄清", self.person_flow)
        self.assertIn("不落定论", self.person_flow)

        item = self.make_item()
        judgment = self.make_judgment(
            new_quote="张三（P001）不涉案",
            old_quote="在逃",
            old_source=self.P_LEDGER + "#P001",
        )
        code, payload, raw, _ = self.check_judged([item], [judgment], "person_report")
        self.assertEqual(0, code, raw)
        conflict_id = payload["data"]["conflicts"][0]["id"]
        report_before = self.read_bytes(self.REPORT_NEW_PATH)
        ledger_before = self.read_bytes(self.P_LEDGER)
        before_files = set(self.snapshot())

        code, payload, raw, _ = self.run_cli(
            [
                "resolve", "--root", self.root, "--id", conflict_id,
                "--choice", "以旧为准", "--note", "标记与已有知识不一致，待澄清",
                "--date", "2026-12-15", "--operator", "张警官", "--json",
            ]
        )
        self.assertEqual(0, code, raw)
        data = payload["data"]
        self.assertTrue(data["changed"])
        self.assertEqual("以旧为准", data["choice"])
        self.assertEqual(report_before, self.read_bytes(self.REPORT_NEW_PATH))
        self.assertEqual(ledger_before, self.read_bytes(self.P_LEDGER))
        stored = self.record_by_id(conflict_id)
        self.assertEqual("已处理", stored["status"])
        self.assertEqual("以旧为准", stored["resolution"]["choice"])
        self.assertEqual("张三（P001）不涉案", stored["new_side"]["quote"])
        after_files = set(self.snapshot())
        self.assertEqual(
            {self.CHANGELOG},
            after_files - before_files,
        )
        rows = self.read_changelog_rows()
        self.assertEqual(1, len(rows), rows)
        self.assertIn(conflict_id, rows[0]["变更内容"])
        self.assertIn("以旧为准", rows[0]["变更内容"])
        self.assertIn("待澄清", rows[0]["备注"])

    # ---------- FR-009 批量全部选① 且无默认选项 ----------

    def test_fr009_batch_all_first_entry_logs_each_and_no_default(self):
        self.assertIn("全部选①（以新为准）", self.shared)
        self.assertIn("--all-pending --choice 以新为准", self.shared)
        self.assertIn("批量仅允许选①", self.shared)
        self.assertIn("任何选项都不设默认选中", self.shared)
        self.assertIn("全部选①（以新为准）", self.person_flow)

        items = [
            self.make_item(anchor_id="P001", quote="张三（P001）不涉案"),
            self.make_item(anchor_id="P002", quote="李四（P002）不涉案"),
        ]
        judgments = [
            self.make_judgment(
                new_quote="张三（P001）不涉案",
                old_quote="在逃",
                old_source=self.P_LEDGER + "#P001",
            ),
            self.make_judgment(
                new_quote="李四（P002）不涉案",
                old_quote="在逃",
                old_source=self.P_LEDGER + "#P002",
            ),
        ]
        code, payload, raw, _ = self.check_judged(items, judgments, "oral_entry")
        self.assertEqual(0, code, raw)
        conflict_ids = sorted(record["id"] for record in payload["data"]["conflicts"])
        self.assertEqual(2, len(conflict_ids), payload["data"])

        # 缺 --choice 时不得替用户选默认选项。
        before = self.snapshot()
        code, payload, raw, _ = self.run_cli(
            ["resolve", "--root", self.root, "--id", conflict_ids[0], "--json"]
        )
        self.assertEqual(2, code, raw)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["message"].startswith(self.FIXED_FAILURE))
        self.assertEqual(before, self.snapshot())

        code, payload, raw, _ = self.run_cli(
            [
                "resolve", "--root", self.root, "--all-pending",
                "--choice", "以新为准", "--date", "2026-12-15",
                "--operator", "张警官", "--note", "全部选①（以新为准）", "--json",
            ]
        )
        self.assertEqual(0, code, raw)
        data = payload["data"]
        self.assertTrue(data["changed"])
        self.assertEqual("以新为准", data["choice"])
        self.assertEqual(2, len(data["resolved"]), data)
        self.assertEqual([], data["unchanged"])
        self.assertTrue(data["log_appended"])
        for conflict_id in conflict_ids:
            stored = self.record_by_id(conflict_id)
            self.assertEqual("已处理", stored["status"])
            self.assertEqual("以新为准", stored["resolution"]["choice"])
        rows = self.read_changelog_rows()
        self.assertEqual(2, len(rows), rows)
        joined = "\n".join(row["变更内容"] for row in rows)
        for conflict_id in conflict_ids:
            self.assertIn(conflict_id, joined)
        self.assertEqual(2, joined.count("以新为准"))

    # ---------- FR-031 / FR-032 ③ 只待核实、④ 只留指纹 ----------

    def test_fr031_fr032_hold_and_non_conflict_actions(self):
        self.assertIn(
            "③ 暂存待核实：只记状态=待核实，不改任何结论、不新增线索或任务草稿",
            self.shared,
        )
        self.assertIn("④ 非冲突（记误报）：只留记录指纹审计", self.shared)
        self.assertIn("不写入任何结论", self.shared)
        self.assertIn("后续同候选按指纹抑制不再提示", self.shared)

        items = [
            self.make_item(anchor_id="P001", quote="张三（P001）不涉案"),
            self.make_item(anchor_id="P002", quote="李四（P002）不涉案"),
        ]
        judgments = [
            self.make_judgment(
                new_quote="张三（P001）不涉案",
                old_quote="在逃",
                old_source=self.P_LEDGER + "#P001",
            ),
            self.make_judgment(
                new_quote="李四（P002）不涉案",
                old_quote="在逃",
                old_source=self.P_LEDGER + "#P002",
            ),
        ]
        code, payload, raw, _ = self.check_candidates(items, "closeout_plan")
        self.assertEqual(0, code, raw)
        candidate_ids_by_quote = {
            candidate["new_side"]["quote"]: candidate["candidate_id"]
            for candidate in payload["data"]["candidates"]
        }
        self.assertEqual(2, len(candidate_ids_by_quote), payload["data"])
        self.assertEqual(2, len(set(candidate_ids_by_quote.values())))
        for candidate_id in candidate_ids_by_quote.values():
            self.assertRegex(candidate_id, r"^cp-[0-9a-f]{16}$")

        before = set(self.snapshot())
        code, payload, raw, _ = self.check_judged(items, judgments, "closeout_plan")
        self.assertEqual(0, code, raw)
        conflicts = payload["data"]["conflicts"]
        conflict_ids = sorted(record["id"] for record in conflicts)
        self.assertEqual(2, len(conflict_ids), payload["data"])
        held_id, waived_id = conflict_ids
        waived_quote = next(
            record["new_side"]["quote"]
            for record in conflicts
            if record["id"] == waived_id
        )
        waived_candidate_id = candidate_ids_by_quote[waived_quote]

        code, payload, raw, _ = self.run_cli(
            [
                "resolve", "--root", self.root, "--id", held_id,
                "--choice", "暂存待核实", "--date", "2026-12-15",
                "--operator", "张警官", "--json",
            ]
        )
        self.assertEqual(0, code, raw)
        self.assertEqual("暂存待核实", payload["data"]["choice"])
        self.assertEqual("待核实", self.record_by_id(held_id)["status"])

        code, payload, raw, _ = self.run_cli(
            [
                "resolve", "--root", self.root, "--id", waived_id,
                "--choice", "非冲突", "--date", "2026-12-15",
                "--operator", "张警官", "--json",
            ]
        )
        self.assertEqual(0, code, raw)
        self.assertEqual("非冲突", payload["data"]["choice"])
        waived = self.record_by_id(waived_id)
        self.assertEqual("已处理", waived["status"])
        self.assertEqual("非冲突", waived["resolution"]["choice"])

        after = set(self.snapshot())
        self.assertEqual({".conflicts.json", self.CHANGELOG}, after - before)
        self.assertFalse(
            os.path.exists(
                os.path.join(
                    self.root, "专案协同", "03-任务盯办", "00-任务台账.md"
                )
            ),
            "选项③不得新增任务草稿",
        )
        self.assertFalse(
            os.path.exists(
                os.path.join(
                    self.root, "专案协同", "04-线索流转", "00-线索台账.md"
                )
            ),
            "选项③不得新增线索草稿",
        )

        code, payload, raw, _ = self.check_judged(items, judgments, "closeout_plan")
        self.assertEqual(0, code, raw)
        data = payload["data"]
        self.assertEqual([held_id], data["existing_pending"])
        self.assertEqual([held_id], [record["id"] for record in data["conflicts"]])
        self.assertEqual(1, len(data["suppressed"]), data)
        suppressed = data["suppressed"][0]
        self.assertEqual(waived_id, suppressed["conflict_id"])
        self.assertRegex(suppressed["candidate_id"], r"^cp-[0-9a-f]{16}$")
        self.assertEqual(waived_candidate_id, suppressed["candidate_id"])
        self.assertEqual([], data["new_ids"])
        self.assertIsNone(data["receipt"])

    # ---------- FR-007 权威序与 case 不写 --page ----------

    def test_fr007_authority_order_and_case_has_no_page_flag(self):
        self.assertIn(
            "旧侧遵循权威序「结构化台账 > 已定稿结论文档 > 材料原文"
            "（只读，仅作依据引用，不当作待推翻的结论）」",
            self.shared,
        )
        self.assertIn("`check` / `resolve` 不修改台账、既有文档", self.shared)
        for label, text in (
            ("SKILL.md", self.skill),
            ("内勤工作流.md", self.workflow),
            ("人员研判报告.md", self.person_report),
        ):
            with self.subTest(doc=label):
                self.assertNotIn("--page", text, "case 侧不得写 --page")


_T018_SKILL_DIR = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
_T018_SCRIPTS_DIR = os.path.join(_T018_SKILL_DIR, "scripts")
_T018_BANNED_IMPORT_ROOTS = frozenset(
    {
        # 网络
        "socket",
        "urllib",
        "urllib2",
        "urllib3",
        "http",
        "httpx",
        "requests",
        "aiohttp",
        "ftplib",
        "smtplib",
        "telnetlib",
        "websocket",
        "websockets",
        "paramiko",
        "client",
        # 模型 / LLM
        "openai",
        "anthropic",
        "transformers",
        "torch",
        "tensorflow",
        "litellm",
        "langchain",
        "ollama",
        "cohere",
        "mistralai",
        "vertexai",
        "huggingface_hub",
        "sentence_transformers",
        "vllm",
        "llama_cpp",
        "groq",
        # 外部命令
        "subprocess",
        "pty",
    }
)
_T018_BANNED_OS_ATTRS = frozenset(
    {
        "system",
        "popen",
        "startfile",
        "posix_spawn",
        "posix_spawnp",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
    }
)
_T018_RUNTIME_BANNED_ROOTS = _T018_BANNED_IMPORT_ROOTS
_T018_EXPECTED_CLOSURE = frozenset(
    {
        "scripts/conflicts.py",
        "scripts/init_case.py",
        "scripts/lib/__init__.py",
        "scripts/lib/blocks.py",
        "scripts/lib/conflict_store.py",
        "scripts/lib/constants.py",
        "scripts/lib/fingerprint.py",
        "scripts/lib/tables.py",
        "scripts/sync_docs.py",
        "scripts/validate_case.py",
    }
)


def _t018_import_roots_from_source(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                roots.add(node.module.split(".")[0])
    return roots


def _t018_banned_import_hits(source, filename="<synthetic>"):
    return sorted(
        _t018_import_roots_from_source(source, filename)
        & _T018_BANNED_IMPORT_ROOTS
    )


def _t018_external_command_hits(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    hits = set()
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "os"
            and node.attr in _T018_BANNED_OS_ATTRS
        ):
            hits.add("os." + node.attr)
        elif (
            isinstance(node, ast.ImportFrom)
            and node.level == 0
            and node.module == "os"
        ):
            for alias in node.names:
                if alias.name in _T018_BANNED_OS_ATTRS:
                    hits.add("os." + alias.name)
    return sorted(hits)


def _t018_dynamic_import_hits(source, filename="<synthetic>"):
    tree = ast.parse(source, filename=filename)
    importlib_names = {"importlib"}
    builtins_names = {"builtins"}
    import_module_names = set()
    builtin_import_names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "importlib" or alias.name.startswith("importlib."):
                    importlib_names.add(alias.asname or "importlib")
                elif alias.name == "builtins":
                    builtins_names.add(alias.asname or "builtins")
        elif (
            isinstance(node, ast.ImportFrom)
            and node.level == 0
            and node.module in ("importlib", "builtins")
        ):
            for alias in node.names:
                if node.module == "importlib" and alias.name == "import_module":
                    import_module_names.add(alias.asname or "import_module")
                elif node.module == "builtins" and alias.name == "__import__":
                    builtin_import_names.add(alias.asname or "__import__")
    hits = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Name):
            if func.id == "__import__":
                hits.add("__import__")
            elif func.id in import_module_names:
                hits.add("importlib.import_module")
            elif func.id in builtin_import_names:
                hits.add("builtins.__import__")
        elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if (
                func.attr == "import_module"
                and func.value.id in importlib_names
            ):
                hits.add("importlib.import_module")
            elif (
                func.attr == "__import__"
                and func.value.id in builtins_names
            ):
                hits.add("builtins.__import__")
    return sorted(hits)


def _t018_norm_path(path):
    return os.path.normpath(os.path.abspath(path))


def _t018_within(root, path):
    root_norm = os.path.normcase(_t018_norm_path(root))
    path_norm = os.path.normcase(_t018_norm_path(path))
    try:
        return os.path.commonpath([root_norm, path_norm]) == root_norm
    except ValueError:
        return False


def _t018_defined_exports(init_path):
    if not os.path.isfile(init_path):
        return set()
    try:
        with open(init_path, "r", encoding="utf-8") as handle:
            tree = ast.parse(handle.read(), filename=init_path)
    except (OSError, SyntaxError):
        return set()
    names = set()

    def add_target(target):
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                add_target(elt)

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                add_target(target)
        elif isinstance(node, ast.AnnAssign):
            add_target(node.target)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    names.add(alias.asname or alias.name)
    return names


def _t018_resolve_in_base(scripts_dir, base_dir, parts):
    base_dir = _t018_norm_path(base_dir)
    if not os.path.isdir(base_dir) or not _t018_within(scripts_dir, base_dir):
        return False, None, set()
    paths = set()
    base_init = os.path.join(base_dir, "__init__.py")
    if os.path.isfile(base_init):
        paths.add(base_init)
    if not parts:
        return True, base_dir, paths
    current = base_dir
    for index, part in enumerate(parts):
        if not isinstance(part, str) or not part or part in (".", ".."):
            return False, None, set()
        target = os.path.normpath(os.path.join(current, part))
        last = index == len(parts) - 1
        if not last:
            if not os.path.isdir(target):
                return False, None, set()
            target_init = os.path.join(target, "__init__.py")
            if os.path.isfile(target_init):
                paths.add(target_init)
            current = target
            continue
        module_file = target + ".py"
        package_init = os.path.join(target, "__init__.py")
        if os.path.isfile(module_file):
            paths.add(module_file)
            return True, None, paths
        if os.path.isfile(package_init):
            paths.add(package_init)
            return True, target, paths
        if os.path.isdir(target):
            return True, target, paths
        return False, None, set()
    return False, None, set()


def _t018_resolve_absolute(scripts_dir, parts):
    if not parts:
        return False, None, set(), True
    if parts[0] == "scripts":
        if len(parts) == 1:
            paths = set()
            init = os.path.join(scripts_dir, "__init__.py")
            if os.path.isfile(init):
                paths.add(init)
            if os.path.isdir(scripts_dir):
                return True, scripts_dir, paths, True
            return False, None, set(), True
        resolved, module_dir, paths = _t018_resolve_in_base(
            scripts_dir, scripts_dir, parts[1:]
        )
        return resolved, module_dir, paths, True
    if parts[0] == "lib":
        base = os.path.join(scripts_dir, "lib")
        rest = [] if len(parts) == 1 else parts[1:]
        resolved, module_dir, paths = _t018_resolve_in_base(
            scripts_dir, base, rest
        )
        return resolved, module_dir, paths, True
    bases = (scripts_dir, os.path.join(scripts_dir, "lib"))
    for base in bases:
        resolved, module_dir, paths = _t018_resolve_in_base(
            scripts_dir, base, parts
        )
        if resolved:
            return True, module_dir, paths, True
    root = parts[0]
    local_looking = any(
        os.path.exists(os.path.join(base, root))
        or os.path.isfile(os.path.join(base, root) + ".py")
        or os.path.isdir(os.path.join(base, root))
        for base in bases
    )
    return False, None, set(), local_looking


def _t018_resolve_relative(scripts_dir, current_file, level, module):
    base = os.path.dirname(_t018_norm_path(current_file))
    for _ in range(level - 1):
        base = os.path.dirname(base)
    if not os.path.isdir(base) or not _t018_within(scripts_dir, base):
        return False, None, set()
    parts = module.split(".") if module else []
    return _t018_resolve_in_base(scripts_dir, base, parts)


def _t018_import_label(node):
    if isinstance(node, ast.Import):
        return "import " + ", ".join(alias.name for alias in node.names)
    dots = "." * node.level
    module = node.module or ""
    names = ", ".join(
        alias.name + (" as " + alias.asname if alias.asname else "")
        for alias in node.names
    )
    return "from %s%s import %s" % (dots, module, names)


def _t018_resolve_source_imports(
    scripts_dir, source, filename, display_path=None
):
    scripts_dir = _t018_norm_path(scripts_dir)
    tree = ast.parse(source, filename=filename)
    display = display_path or filename
    found = set()
    unresolved = []

    def add_paths(paths):
        for path in paths:
            if os.path.isfile(path) and _t018_within(scripts_dir, path):
                found.add(_t018_norm_path(path))

    def check_alias(alias, module_dir, label):
        if alias.name == "*" or module_dir is None:
            return
        resolved, _, paths = _t018_resolve_in_base(
            scripts_dir, module_dir, [alias.name]
        )
        if resolved:
            add_paths(paths)
            return
        exports = _t018_defined_exports(os.path.join(module_dir, "__init__.py"))
        if alias.name in exports:
            return
        unresolved.append(
            "%s: %s (alias %s)" % (display, label, alias.name)
        )

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            label = _t018_import_label(node)
            for alias in node.names:
                parts = alias.name.split(".")
                resolved, _, paths, local_looking = _t018_resolve_absolute(
                    scripts_dir, parts
                )
                if resolved:
                    add_paths(paths)
                elif local_looking:
                    unresolved.append("%s: %s" % (display, label))
        elif isinstance(node, ast.ImportFrom):
            label = _t018_import_label(node)
            if node.level > 0:
                resolved, module_dir, paths = _t018_resolve_relative(
                    scripts_dir, filename, node.level, node.module
                )
                if not resolved:
                    unresolved.append("%s: %s" % (display, label))
                    continue
                add_paths(paths)
                for alias in node.names:
                    check_alias(alias, module_dir, label)
                continue
            parts = node.module.split(".") if node.module else []
            if not parts:
                unresolved.append("%s: %s" % (display, label))
                continue
            resolved, module_dir, paths, local_looking = _t018_resolve_absolute(
                scripts_dir, parts
            )
            if not resolved:
                if local_looking or parts[0] in ("scripts", "lib"):
                    unresolved.append("%s: %s" % (display, label))
                continue
            add_paths(paths)
            for alias in node.names:
                check_alias(alias, module_dir, label)
    return found, sorted(unresolved)


def _t018_scan_conflict_closure(scripts_dir, seeds):
    scripts_dir = _t018_norm_path(scripts_dir)
    validated = []
    for seed in seeds:
        seed_path = _t018_norm_path(seed)
        if not os.path.isfile(seed_path):
            raise AssertionError("冲突扫描种子不存在或不是文件：%s" % seed_path)
        if not _t018_within(scripts_dir, seed_path):
            raise AssertionError("冲突扫描种子不在脚本目录内：%s" % seed_path)
        validated.append(seed_path)
    seen = set()
    stack = list(validated)
    unresolved = []
    while stack:
        path = _t018_norm_path(stack.pop())
        if path in seen:
            continue
        seen.add(path)
        with open(path, "r", encoding="utf-8") as handle:
            source = handle.read()
        display = os.path.relpath(
            path, os.path.dirname(scripts_dir)
        ).replace(os.sep, "/")
        found, entries = _t018_resolve_source_imports(
            scripts_dir, source, path, display_path=display
        )
        unresolved.extend(entries)
        for target in found:
            if target not in seen:
                stack.append(target)
    return sorted(seen), sorted(unresolved)


def _t018_conflict_module_sources():
    seeds = [
        os.path.join(_T018_SCRIPTS_DIR, "conflicts.py"),
        os.path.join(_T018_SCRIPTS_DIR, "lib", "conflict_store.py"),
    ]
    return _t018_scan_conflict_closure(_T018_SCRIPTS_DIR, seeds)


@contextlib.contextmanager
def _t018_offline_import_guard():
    real_import = builtins.__import__
    real_import_module = importlib.import_module

    def blocked(name):
        root = name.split(".")[0] if isinstance(name, str) else ""
        return root in _T018_RUNTIME_BANNED_ROOTS

    def guarded(name, *args, **kwargs):
        if blocked(name):
            raise AssertionError("offline guard blocked import: %s" % name)
        return real_import(name, *args, **kwargs)

    def guarded_import_module(name, package=None):
        if blocked(name):
            raise AssertionError(
                "offline guard blocked importlib.import_module: %s" % name
            )
        return real_import_module(name, package)

    with mock.patch.object(builtins, "__import__", side_effect=guarded):
        with mock.patch.object(
            importlib, "import_module", side_effect=guarded_import_module
        ):
            yield


class T018ZeroLlmStaticGuardTest(unittest.TestCase):
    """feat 026，T018：冲突脚本零 LLM / 零网络 / 无外部命令静态扫描。"""

    def test_fr050_t018_conflict_modules_have_no_banned_imports_or_external_calls(self):
        sources, unresolved = _t018_conflict_module_sources()
        self.assertEqual(
            [], unresolved, "存在无法解析的本地/相对导入：%r" % unresolved
        )
        self.assertGreaterEqual(len(sources), 2, "扫描分母不足，门禁会空转")
        relative_paths = {
            os.path.relpath(path, _T018_SKILL_DIR).replace(os.sep, "/")
            for path in sources
        }
        self.assertEqual(
            set(_T018_EXPECTED_CLOSURE),
            relative_paths,
            "冲突闭包文件集合变化：缺少 %r，多出 %r"
            % (
                sorted(set(_T018_EXPECTED_CLOSURE) - relative_paths),
                sorted(relative_paths - set(_T018_EXPECTED_CLOSURE)),
            ),
        )
        import_offenders = {}
        call_offenders = {}
        dynamic_offenders = {}
        scanned = 0
        for path in sources:
            with open(path, "r", encoding="utf-8") as handle:
                source = handle.read()
            self.assertTrue(source.strip(), "扫描到空源文件：%s" % path)
            scanned += 1
            relative = os.path.relpath(path, _T018_SKILL_DIR).replace(os.sep, "/")
            hits = _t018_banned_import_hits(source, filename=path)
            if hits:
                import_offenders[relative] = hits
            command_hits = _t018_external_command_hits(source, filename=path)
            if command_hits:
                call_offenders[relative] = command_hits
            dynamic_hits = _t018_dynamic_import_hits(source, filename=path)
            if dynamic_hits:
                dynamic_offenders[relative] = dynamic_hits
        self.assertEqual(len(sources), scanned)
        self.assertEqual({}, import_offenders)
        self.assertEqual({}, call_offenders)
        self.assertEqual({}, dynamic_offenders)

    def test_fr050_t018_closure_requires_existing_seed_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            os.makedirs(scripts_dir)
            with self.assertRaises(AssertionError) as ctx:
                _t018_scan_conflict_closure(
                    scripts_dir, [os.path.join(scripts_dir, "conflicts.py")]
                )
            self.assertIn("种子", str(ctx.exception))
            with self.assertRaises(AssertionError) as ctx:
                _t018_scan_conflict_closure(scripts_dir, [scripts_dir])
            self.assertIn("种子", str(ctx.exception))

    def test_fr050_t018_closure_resolves_relative_packages_and_init_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            lib_dir = os.path.join(scripts_dir, "lib")
            pkg_dir = os.path.join(lib_dir, "pkg")
            os.makedirs(pkg_dir)

            def write(path, text):
                with io.open(path, "w", encoding="utf-8") as handle:
                    handle.write(text)

            write(os.path.join(lib_dir, "__init__.py"), '"""lib"""\n')
            write(os.path.join(lib_dir, "sibling.py"), "import json\n")
            write(
                os.path.join(pkg_dir, "__init__.py"),
                '"""pkg"""\nthing = 1\nfrom . import sibling\n',
            )
            write(os.path.join(pkg_dir, "sub.py"), "import os\n")
            consumer = os.path.join(lib_dir, "consumer.py")
            write(
                consumer,
                (
                    '"""from . import missing_docstring"""\n'
                    "# from . import missing_comment\n"
                    "import scripts.lib.pkg.sub\n"
                    "from scripts.lib import sibling\n"
                    "from lib import sibling as sibling_alias\n"
                    "from . import sibling\n"
                    "from .pkg import thing\n"
                    "from .pkg import sub\n"
                ),
            )
            sources, unresolved = _t018_scan_conflict_closure(
                scripts_dir, [consumer]
            )
            relative_paths = {
                os.path.relpath(path, os.path.dirname(scripts_dir)).replace(
                    os.sep, "/"
                )
                for path in sources
            }
            self.assertEqual(
                {
                    "scripts/lib/__init__.py",
                    "scripts/lib/consumer.py",
                    "scripts/lib/pkg/__init__.py",
                    "scripts/lib/pkg/sub.py",
                    "scripts/lib/sibling.py",
                },
                relative_paths,
            )
            self.assertEqual([], unresolved)

    def test_fr050_t018_closure_fails_closed_on_missing_local_and_relative_imports(self):
        with tempfile.TemporaryDirectory() as tmp:
            scripts_dir = os.path.join(tmp, "scripts")
            lib_dir = os.path.join(scripts_dir, "lib")
            os.makedirs(lib_dir)
            with io.open(
                os.path.join(lib_dir, "__init__.py"), "w", encoding="utf-8"
            ) as handle:
                handle.write('"""lib"""\n')
            consumer = os.path.join(lib_dir, "consumer.py")
            with io.open(consumer, "w", encoding="utf-8") as handle:
                handle.write(
                    (
                        "# from . import ghost_comment\n"
                        'DOC = "from . import ghost_string"\n'
                        "from . import missing_sibling\n"
                        "from .missing_rel import thing\n"
                        "from scripts.lib import missing_abs\n"
                        "import scripts.lib.missing_deep\n"
                        "from lib import missing_bare\n"
                    )
                )
            _, unresolved = _t018_scan_conflict_closure(scripts_dir, [consumer])
            self.assertEqual(
                5, len(unresolved), "unresolved=%r" % unresolved
            )
            joined = "\n".join(unresolved)
            for expected in (
                "from . import missing_sibling",
                "from .missing_rel import thing",
                "from scripts.lib import missing_abs",
                "import scripts.lib.missing_deep",
                "from lib import missing_bare",
            ):
                self.assertIn(expected, joined)
            self.assertNotIn("ghost_comment", joined)
            self.assertNotIn("ghost_string", joined)

    def test_fr050_t018_scanner_catches_planted_banned_imports_and_ignores_text(self):
        clean = (
            "# import socket\n"
            'NOTE = "import openai; urllib.request; subprocess.run"\n'
            '"""from http import client"""\n'
            "import json\n"
        )
        self.assertEqual([], _t018_banned_import_hits(clean))
        self.assertEqual([], _t018_external_command_hits(clean))

        banned = (
            '"""import socket 只是文档字符串"""\n'
            "# import anthropic 只是注释\n"
            "import ast\n"
            "import socket\n"
            "import urllib.request\n"
            "import urllib3\n"
            "from http import client\n"
            "from httpx import Client\n"
            "from websockets import connect\n"
            "import pty\n"
            "import subprocess\n"
            "import openai\n"
            "from anthropic import Anthropic\n"
            "import transformers\n"
            "import huggingface_hub\n"
            "import os\n"
            "from os import popen\n"
            'os.system("echo planted")\n'
        )
        self.assertEqual(
            [
                "anthropic",
                "http",
                "httpx",
                "huggingface_hub",
                "openai",
                "pty",
                "socket",
                "subprocess",
                "transformers",
                "urllib",
                "urllib3",
                "websockets",
            ],
            _t018_banned_import_hits(banned),
        )
        self.assertEqual(
            ["os.popen", "os.system"],
            _t018_external_command_hits(banned),
        )

    def test_fr050_t018_scanner_catches_dynamic_import_calls_and_os_exec(self):
        clean = (
            "# importlib.import_module('socket')\n"
            'DOC = "__import__(\'openai\'); os.startfile(\'x\')"\n'
            "import importlib\n"
            "import builtins\n"
            "import os\n"
        )
        self.assertEqual([], _t018_dynamic_import_hits(clean))
        self.assertEqual([], _t018_external_command_hits(clean))

        banned = (
            "import importlib\n"
            "import importlib as il\n"
            "import builtins\n"
            "from importlib import import_module as load_module\n"
            "from builtins import __import__ as builtin_import\n"
            "import os\n"
            "from os import startfile\n"
            'importlib.import_module("json")\n'
            'il.import_module("openai")\n'
            'load_module("socket")\n'
            '__import__("requests")\n'
            'builtins.__import__("urllib3")\n'
            'builtin_import("http")\n'
            'os.startfile("x")\n'
            'os.posix_spawn("x", [], {})\n'
            'os.spawnv(0, "x", [])\n'
            '"""importlib.import_module("socket")"""\n'
            "# os.startfile('x')\n"
        )
        self.assertEqual(
            [
                "__import__",
                "builtins.__import__",
                "importlib.import_module",
            ],
            _t018_dynamic_import_hits(banned),
        )
        self.assertEqual(
            ["os.posix_spawn", "os.spawnv", "os.startfile"],
            _t018_external_command_hits(banned),
        )

    def test_fr050_t018_offline_guard_blocks_banned_import(self):
        for root in ("socket", "openai", "urllib3", "subprocess"):
            self.assertIn(root, _T018_RUNTIME_BANNED_ROOTS)
        with _t018_offline_import_guard():
            self.assertIsNotNone(importlib.import_module("json"))
            with self.assertRaises(AssertionError) as ctx:
                builtins.__import__("socket")
            self.assertIn("socket", str(ctx.exception))
            with self.assertRaises(AssertionError) as ctx:
                importlib.import_module("openai")
            self.assertIn("openai", str(ctx.exception))
            with self.assertRaises(AssertionError) as ctx:
                importlib.import_module("urllib3")
            self.assertIn("urllib3", str(ctx.exception))
        self.assertIsNotNone(importlib.import_module("json"))


class T018OfflineDeterminismTest(unittest.TestCase):
    """feat 026，T018：断网条件下候选生成与硬冲突确定性复现。"""

    P_LEDGER = "专案协同/06-人员与组织/00-人员台账.md"
    P_HEADER = (
        "P编号",
        "姓名",
        "别名",
        "身份",
        "角色/层级",
        "单位/组织",
        "状态",
        "关联L/E",
        "对象页",
        "备注",
    )
    P_ROW = (
        "| P001 | 张三 | 三哥 | 嫌疑人 | 主犯 | 某公司 | 在逃 | E001 "
        "| 02-人员档案/P001-张三.md | 身份证号 110101199001011234（未实名核验） |"
    )
    NEW_PATH = "专案协同/07-抓捕筹备/05-人员研判报告.md"
    HARD_QUOTE = "张三（P001）身份为群众"
    SEMANTIC_QUOTE = "张三（P001）不涉案"
    FIXED_TIME = "2026-12-15T10:30:00+08:00"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "case-2026-001")

    def _write_fixture(self, root):
        os.makedirs(root, exist_ok=True)
        ledger_path = os.path.join(root, self.P_LEDGER)
        os.makedirs(os.path.dirname(ledger_path), exist_ok=True)
        lines = [
            "| " + " | ".join(self.P_HEADER) + " |",
            "|" + "|".join(["---"] * len(self.P_HEADER)) + "|",
            self.P_ROW,
        ]
        with io.open(ledger_path, "w", encoding="utf-8", newline="") as handle:
            handle.write("\n".join(lines) + "\n")

    def _item(self, attribute, quote, facts):
        return {
            "anchor": {"kind": "person", "id": "P001"},
            "attribute": attribute,
            "side": {
                "path": self.NEW_PATH,
                "location": "结论",
                "quote": quote,
            },
            "facts": facts,
            "evidence": ["Z-017", "M-023"],
        }

    def _hard_item(self):
        return self._item("身份", self.HARD_QUOTE, {"身份": "群众"})

    def _semantic_item(self):
        return self._item("结论", self.SEMANTIC_QUOTE, {})

    def _write_json(self, path, payload):
        with io.open(path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def _snapshot(self, root):
        result = {}
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                relative = os.path.relpath(full, root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[relative] = handle.read()
        return result

    def _run_cli(self, argv):
        from scripts import conflicts

        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        return code, json.loads(raw), raw

    def test_fr015_fr050_t018_candidates_offline_deterministic_two_runs_zero_write(self):
        self._write_fixture(self.root)
        input_path = self._write_json(
            os.path.join(self.tmp.name, "cand-input.json"),
            {"items": [self._hard_item(), self._semantic_item()]},
        )
        argv = [
            "check",
            "--root",
            self.root,
            "--operation",
            "person_report",
            "--input",
            input_path,
        ]
        before = self._snapshot(self.root)
        with _t018_offline_import_guard():
            first = self._run_cli(argv)
            second = self._run_cli(argv)
        self.assertEqual(0, first[0], first[2])
        self.assertEqual(0, second[0], second[2])
        self.assertEqual(first[2], second[2], "候选输出两次不一致")
        payload = first[1]
        self.assertTrue(payload["ok"])
        self.assertEqual("ok", payload["code"])
        data = payload["data"]
        self.assertEqual("candidates", data["mode"])
        self.assertEqual("case-2026-001", data["project"])
        self.assertEqual("person_report", data["operation"])
        self.assertEqual(2, data["compared_count"])
        candidates = data["candidates"]
        self.assertEqual(2, len(candidates))
        modes = [candidate["mode"] for candidate in candidates]
        self.assertEqual(["hard", "semantic"], modes)
        for candidate in candidates:
            self.assertRegex(candidate["candidate_id"], r"^cp-[0-9a-f]{16}$")
        self.assertEqual(
            candidates[0]["candidate_id"], second[1]["data"]["candidates"][0]["candidate_id"]
        )
        self.assertEqual(
            candidates[1]["candidate_id"], second[1]["data"]["candidates"][1]["candidate_id"]
        )
        hard = candidates[0]
        self.assertEqual("硬冲突", hard["hard"]["type"])
        self.assertEqual("须处理", hard["hard"]["confidence"])
        self.assertIn("群众", hard["hard"]["reason"])
        semantic = candidates[1]
        self.assertIsNone(semantic["hard"])
        self.assertEqual(self.P_LEDGER, semantic["old_side"]["path"])
        self.assertEqual(before, self._snapshot(self.root))
        self.assertFalse(os.path.exists(os.path.join(self.root, ".conflicts.json")))

    def test_fr016_fr036_fr050_t018_hard_conflict_judged_offline_deterministic_two_roots(self):
        root_a = os.path.join(self.tmp.name, "a", "case-2026-001")
        root_b = os.path.join(self.tmp.name, "b", "case-2026-001")
        self._write_fixture(root_a)
        self._write_fixture(root_b)
        input_path = self._write_json(
            os.path.join(self.tmp.name, "hard-input.json"),
            {"items": [self._hard_item()]},
        )
        judgments_path = self._write_json(
            os.path.join(self.tmp.name, "hard-judgments.json"),
            {"judgments": []},
        )

        def run(root):
            return self._run_cli(
                [
                    "check",
                    "--root",
                    root,
                    "--operation",
                    "person_report",
                    "--input",
                    input_path,
                    "--judgments",
                    judgments_path,
                ]
            )

        with _t018_offline_import_guard():
            from scripts import conflicts

            with mock.patch.object(
                conflicts, "_now_iso", return_value=self.FIXED_TIME
            ):
                first = run(root_a)
                second = run(root_b)
        self.assertEqual(0, first[0], first[2])
        self.assertEqual(0, second[0], second[2])
        self.assertEqual(first[2], second[2], "硬冲突判定期输出两次不一致")
        payload = first[1]
        self.assertTrue(payload["ok"])
        data = payload["data"]
        self.assertEqual("judged", data["mode"])
        self.assertEqual("case-2026-001", data["project"])
        self.assertEqual(1, data["compared_count"])
        self.assertEqual(1, len(data["new_ids"]))
        self.assertEqual(1, len(data["conflicts"]))
        record = data["conflicts"][0]
        expected_key = "person:P001|身份|%s#P001|%s|%s" % (
            self.P_LEDGER,
            gold_normalize(self.P_ROW),
            gold_normalize(self.HARD_QUOTE),
        )
        self.assertEqual(expected_key, record["key"])
        self.assertEqual(
            golden_id("case-2026-001", "硬冲突", expected_key),
            record["id"],
        )
        self.assertEqual(data["new_ids"], [record["id"]])
        self.assertEqual("硬冲突", record["type"])
        self.assertEqual("须处理", record["confidence"])
        self.assertEqual("待处理", record["status"])
        self.assertEqual(self.FIXED_TIME, record["discovered_at"])
        self.assertEqual(
            self._snapshot(root_a), self._snapshot(root_b)
        )
        for root in (root_a, root_b):
            for _base, _dirs, names in os.walk(root):
                self.assertEqual(
                    [], [name for name in names if name.endswith(".tmp")]
                )


class T018FaultInjectionTest(unittest.TestCase):
    """feat 026，T018：脚本失败 / 损坏 JSON / 提交失败故障注入。"""

    LOG_NAME = "变更日志.md"
    OLD_LOG = (
        "# 变更日志\n\n"
        "| 日期 | 变更内容 | 影响文件 | 操作人 | 备注 |\n"
        "|---|---|---|---|---|\n"
        "| 2026-12-01 | 旧记录 | 旧.md | 张警官 | 旧备注 |\n"
    )
    FIXED_PREFIX = "本次未完成冲突比对"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "case-2026-001")
        os.makedirs(self.root)

    def _conflicts_path(self):
        return os.path.join(self.root, ".conflicts.json")

    def _write_bytes(self, path, raw):
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def _write_data(self, data):
        raw = (
            json.dumps(data, ensure_ascii=False, indent=2) + "\n"
        ).encode("utf-8")
        return self._write_bytes(self._conflicts_path(), raw)

    def _snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                relative = os.path.relpath(full, self.root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[relative] = handle.read()
        return result

    def _run_cli(self, argv):
        from scripts import conflicts

        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        return code, json.loads(raw), raw, err.getvalue()

    def _input_path(self):
        path = os.path.join(self.tmp.name, "input.json")
        with io.open(path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump({"items": []}, handle, ensure_ascii=False)
        return path

    def _assert_failure(self, code, payload, raw, expected_exit, expected_code):
        self.assertEqual(expected_exit, code, raw)
        self.assertEqual(
            {"ok", "code", "message", "data", "warnings", "errors"},
            set(payload.keys()),
        )
        self.assertFalse(payload["ok"])
        self.assertEqual(expected_code, payload["code"])
        self.assertTrue(
            payload["message"].startswith(self.FIXED_PREFIX), payload["message"]
        )
        self.assertEqual({}, payload["data"])
        self.assertEqual([], payload["warnings"])
        self.assertEqual([], payload["errors"])
        self.assertNotIn("Traceback", payload["message"])

    def test_fr038_t018_corrupt_json_structure_and_version_exit_1_zero_write(self):
        corrupt_cases = {
            "invalid_json": b"{broken",
            "wrong_structure": json.dumps(
                {"version": 1, "project": PROJECT, "records": "not-a-list"},
                ensure_ascii=False,
            ).encode("utf-8"),
            "wrong_version": json.dumps(
                {"version": 2, "project": PROJECT, "records": []},
                ensure_ascii=False,
            ).encode("utf-8"),
        }
        input_path = self._input_path()
        record_id = valid_record()["id"]
        for label, raw_bytes in corrupt_cases.items():
            with self.subTest(case=label):
                self._write_bytes(self._conflicts_path(), raw_bytes)
                before = self._snapshot()
                code, payload, raw, _ = self._run_cli(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "person_report",
                        "--input",
                        input_path,
                    ]
                )
                self._assert_failure(
                    code, payload, raw, 1, "conflicts_corrupted"
                )
                self.assertEqual(before, self._snapshot())
                with open(self._conflicts_path(), "rb") as handle:
                    self.assertEqual(raw_bytes, handle.read())
                code, payload, raw, _ = self._run_cli(
                    [
                        "resolve",
                        "--root",
                        self.root,
                        "--id",
                        record_id,
                        "--choice",
                        "以新为准",
                        "--date",
                        "2026-12-15",
                        "--operator",
                        "张警官",
                    ]
                )
                self._assert_failure(
                    code, payload, raw, 1, "conflicts_corrupted"
                )
                self.assertEqual(before, self._snapshot())
                with open(self._conflicts_path(), "rb") as handle:
                    self.assertEqual(raw_bytes, handle.read())

    def test_fr049_t018_script_exception_during_check_and_resolve_exit_2(self):
        input_path = self._input_path()
        before = self._snapshot()
        with mock.patch.object(
            conflict_store,
            "load_definition",
            side_effect=RuntimeError("check 注入异常"),
        ):
            code, payload, raw, _ = self._run_cli(
                [
                    "check",
                    "--root",
                    self.root,
                    "--operation",
                    "person_report",
                    "--input",
                    input_path,
                ]
            )
        self._assert_failure(code, payload, raw, 2, "internal_error")
        self.assertIn("RuntimeError", payload["message"])
        self.assertEqual(before, self._snapshot())

        record = valid_record()
        self._write_data(valid_data(records=[record]))
        before = self._snapshot()
        with mock.patch(
            "scripts.conflicts._plan_resolve",
            side_effect=RuntimeError("resolve 注入异常"),
        ):
            code, payload, raw, _ = self._run_cli(
                [
                    "resolve",
                    "--root",
                    self.root,
                    "--id",
                    record["id"],
                    "--choice",
                    "以新为准",
                    "--date",
                    "2026-12-15",
                    "--operator",
                    "张警官",
                ]
            )
        self._assert_failure(code, payload, raw, 2, "internal_error")
        self.assertIn("RuntimeError", payload["message"])
        self.assertEqual(before, self._snapshot())

    def test_fr041_t018_commit_failure_rolls_back_pair_and_exits_4(self):
        record = valid_record()
        self._write_data(valid_data(records=[record]))
        self._write_bytes(
            os.path.join(self.root, self.LOG_NAME),
            self.OLD_LOG.encode("utf-8"),
        )
        before = self._snapshot()
        calls = []
        real_replace = os.replace

        def flaky_replace(source, target):
            calls.append(target)
            if len(calls) == 2:
                raise OSError("注入故障：第二个文件替换失败")
            return real_replace(source, target)

        with mock.patch.object(
            conflict_store.os, "replace", side_effect=flaky_replace
        ):
            code, payload, raw, _ = self._run_cli(
                [
                    "resolve",
                    "--root",
                    self.root,
                    "--id",
                    record["id"],
                    "--choice",
                    "以新为准",
                    "--date",
                    "2026-12-15",
                    "--operator",
                    "张警官",
                ]
            )
        self._assert_failure(code, payload, raw, 4, "commit_failed")
        self.assertEqual(2, len(calls))
        self.assertEqual(before, self._snapshot())
        leftovers = []
        for _base, _dirs, names in os.walk(self.root):
            leftovers.extend(name for name in names if name.endswith(".tmp"))
        self.assertEqual([], leftovers)


if __name__ == "__main__":
    unittest.main()
