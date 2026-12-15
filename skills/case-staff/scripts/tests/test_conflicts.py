"""专案侧冲突存储记录模型与纯规则测试（feat 026，T002）。

覆盖 FR-002 / FR-034 / FR-035 / FR-036 / FR-037 / FR-038 / FR-039 / FR-040：
规范化（NFKC、去首尾空白、折叠空白、路径统一 ``/``）、确定性 key / ``cf-`` id /
``sha256:`` 指纹、project 与 operator 解析、读取校验与损坏判定（缺失/未知字段、
非法枚举、重复 id、id 重算不符、状态与裁决不一致）、``project_mismatch`` 拒绝。

期望的 id / key / 指纹用规范文字独立算出金标准（不是从实现回读），
规范见 ``docs/superpowers/specs/026-knowledge-conflict/data-model.md`` §5 与
``contracts/conflict-json.md``。只依赖 Python 标准库。
"""

import contextlib
import copy
import hashlib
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


if __name__ == "__main__":
    unittest.main()
