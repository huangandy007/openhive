"""专案侧冲突存储记录模型与纯规则测试（feat 026，T002）。

覆盖 FR-002 / FR-034 / FR-035 / FR-036 / FR-037 / FR-038 / FR-039 / FR-040：
规范化（NFKC、去首尾空白、折叠空白、路径统一 ``/``）、确定性 key / ``cf-`` id /
``sha256:`` 指纹、project 与 operator 解析、读取校验与损坏判定（缺失/未知字段、
非法枚举、重复 id、id 重算不符、状态与裁决不一致）、``project_mismatch`` 拒绝。

期望的 id / key / 指纹用规范文字独立算出金标准（不是从实现回读），
规范见 ``docs/superpowers/specs/026-knowledge-conflict/data-model.md`` §5 与
``contracts/conflict-json.md``。只依赖 Python 标准库。
"""

import copy
import hashlib
import json
import os
import re
import tempfile
import unicodedata
import unittest
from unittest import mock

from scripts.lib import conflict_store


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


if __name__ == "__main__":
    unittest.main()
