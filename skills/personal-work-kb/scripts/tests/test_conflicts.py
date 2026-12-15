"""知识库侧冲突存储基础测试（feat 026，T009）。

覆盖 FR-002 / FR-034 / FR-035 / FR-036 / FR-037 / FR-038 / FR-039 / FR-040 /
FR-041：薄副本定义读取、规范化（NFKC、去首尾空白、折叠空白、路径统一 ``/``）、
确定性 key / ``cf-`` id / ``sha256:`` 指纹、project 与 operator 解析、读取校验与
损坏判定、``journal.recover`` + 单事务 ``journal.commit``、失败逆序回滚、
``--dry-run`` 零写、损坏拒绝覆盖与 ``log.md`` 追加格式。

期望的 id / 指纹用规范文字独立算出金标准（不是从实现回读），规范见
``docs/superpowers/specs/026-knowledge-conflict/data-model.md`` §5 与
``contracts/conflict-json.md``；与专案侧使用同一组夹具字符串，确保两 skill 口径
一致。只依赖 Python 标准库。
"""

import builtins
import contextlib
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

from scripts import init_kb, lint_kb
from scripts.lib import conflict_store, constants, journal

PROJECT = "case-2026-001"
KEY = "person:P001|状态|台账/人员台账.md#P001|P001 状态=嫌疑人|张三(P001)不涉案"
NEW_QUOTE = "张三（P001）不涉案"
OLD_QUOTE = "P001 状态=嫌疑人（2026-12-01 研判）"
OLD_PATH = "台账/人员台账.md"
OLD_LOCATION = "P001"
NEW_PATH = "研判/02-综合研判/05-人员研判报告.md"
PAGE_PATH = "wiki/entities/张三.md"
LOG_NAME = "log.md"
CONFLICTS_NAME = ".conflicts.json"
JOURNAL_NAME = ".kb-journal.json"
GOLDEN_ID = "cf-72c232826b1d2037"
GOLDEN_FINGERPRINT = (
    "sha256:29c346e6f189d429a55ec9df2d202fd6461ccb49d017937dd0ce6b66a128ddb4"
)
GOLDEN_FINGERPRINT_NORMALIZED = (
    "sha256:dea830e932a43e2dac2045efb5696cdbbdd9588fa6738b98198809e47171d1fb"
)


def golden_id(project, conflict_type, key):
    payload = "%s|%s|%s" % (project, conflict_type, key)
    return "cf-" + __import__("hashlib").sha256(
        payload.encode("utf-8")
    ).hexdigest()[:16]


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
    return "sha256:" + __import__("hashlib").sha256(
        payload.encode("utf-8")
    ).hexdigest()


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
            "kind": "register_docs",
            "label": "登记文档确认",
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


def resolved_record(
    project=PROJECT,
    status="已处理",
    choice="以新为准",
    key=KEY,
    conflict_type="结论矛盾",
    **overrides
):
    return valid_record(
        project=project,
        conflict_type=conflict_type,
        key=key,
        status=status,
        resolution={
            "choice": choice,
            "date": "2026-12-15",
            "operator": "张警官",
            "note": "依据 Z-017",
        },
        **overrides
    )


class ConflictStoreTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-")
        self.addCleanup(self._tmp.cleanup)
        self.root = os.path.realpath(self._tmp.name)

    def conflicts_path(self, root=None):
        return os.path.join(os.path.realpath(root or self.root), CONFLICTS_NAME)

    def journal_path(self):
        return os.path.join(self.root, JOURNAL_NAME)

    def rel_path(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def ensure_parent(self, path):
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        return path

    def write_bytes(self, raw, path=None):
        path = path or self.conflicts_path()
        self.ensure_parent(path)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def write_rel(self, relative, data):
        return self.write_bytes(data, self.rel_path(relative))

    def write_json(self, data, path=None):
        raw = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode(
            "utf-8"
        )
        return self.write_bytes(raw, path)

    def read_bytes(self, path):
        with open(path, "rb") as handle:
            return handle.read()

    def read_rel(self, relative):
        return self.read_bytes(self.rel_path(relative))

    def temp_entries(self):
        found = []
        for base, _dirs, names in os.walk(self.root):
            for name in names:
                if name.endswith(".tmp"):
                    found.append(os.path.relpath(os.path.join(base, name), self.root))
        return found

    def assert_no_journal(self):
        self.assertFalse(
            os.path.exists(self.journal_path()), "journal 应在提交/回滚后删除"
        )

    def assert_corrupted(self, fragment=None):
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(self.root)
        error = ctx.exception
        self.assertEqual(error.code, "conflicts_corrupted")
        self.assertIn(CONFLICTS_NAME, error.message)
        self.assertIn("修复", error.message)
        self.assertIn("备份", error.message)
        if fragment is not None:
            self.assertIn(fragment, error.message)
        return error

    def assert_corrupted_data(self, data, fragment=None):
        self.write_json(data)
        return self.assert_corrupted(fragment)


class DefinitionAndNormalizationTest(ConflictStoreTestCase):
    def test_fr002_load_definition_reads_thin_copy(self):
        definition = conflict_store.load_definition()
        self.assertIsInstance(definition, dict)
        self.assertEqual(definition["storage"]["version"], 1)
        self.assertEqual(definition["storage"]["file"], constants.CONFLICTS_NAME)
        self.assertEqual(
            definition["operations"]["kb"], ["register_docs", "create_page"]
        )
        self.assertTrue(
            conflict_store.definition_path().endswith("conflict_definition.json")
        )
        self.write_json(valid_data())
        loaded = conflict_store.read_conflict_file(
            self.root, definition=definition
        )
        self.assertTrue(loaded.exists)

    def test_fr035_normalize_nfkc_trim_and_collapse_whitespace(self):
        self.assertEqual(
            conflict_store.normalize("  张三\u3000\u3000不涉案 \t"), "张三 不涉案"
        )
        self.assertEqual(conflict_store.normalize("ＡＢＣ１２３"), "ABC123")
        self.assertEqual(
            conflict_store.normalize("P001  状态=\n嫌疑人"), "P001 状态= 嫌疑人"
        )
        self.assertEqual(conflict_store.normalize(""), "")

    def test_fr035_normalize_path_unifies_separators(self):
        self.assertEqual(
            conflict_store.normalize_path("台账\\人员台账.md"), "台账/人员台账.md"
        )
        self.assertEqual(
            conflict_store.normalize_path(" 台账／人员台账.md "),
            "台账/人员台账.md",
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
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, location="P001 "),
                new_side,
            ),
        )
        self.assertNotEqual(
            base,
            conflict_store.make_key(
                anchor,
                "状态",
                dict(old_side, location="P００１"),
                new_side,
            ),
        )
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

    def test_fr036_make_conflict_id_golden_matches_case_standard(self):
        expected = golden_id(PROJECT, "结论矛盾", KEY)
        self.assertEqual(expected, GOLDEN_ID)
        actual = conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY)
        self.assertEqual(actual, expected)
        self.assertEqual(
            actual, conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY)
        )
        self.assertRegex(actual, r"^cf-[0-9a-f]{16}$")
        self.assertNotEqual(
            actual, conflict_store.make_conflict_id("other", "结论矛盾", KEY)
        )
        self.assertNotEqual(
            actual, conflict_store.make_conflict_id(PROJECT, "硬冲突", KEY)
        )
        self.assertNotEqual(
            actual, conflict_store.make_conflict_id(PROJECT, "结论矛盾", KEY + "x")
        )

    def test_fr039_make_fingerprint_golden_matches_case_standard(self):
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
        # 专案同一句夹具（normalize 后）的独立金标准。
        expected = golden_fingerprint(
            "张三(P001) 不涉案",
            "P001 状态=嫌疑人",
            "台账/人员台账.md",
            "P001",
        )
        self.assertEqual(GOLDEN_FINGERPRINT_NORMALIZED, expected)
        self.assertEqual(
            GOLDEN_FINGERPRINT,
            golden_fingerprint(NEW_QUOTE, OLD_QUOTE, OLD_PATH, OLD_LOCATION),
        )
        self.assertEqual(valid_record()["fingerprint"], GOLDEN_FINGERPRINT)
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
        moved_new = dict(new_side, path="研判/其他.md", location="其他")
        self.assertEqual(
            actual, conflict_store.make_fingerprint(moved_new, old_side)
        )


class ProjectOperatorTest(ConflictStoreTestCase):
    def test_fr036_resolve_project_defaults_to_root_basename(self):
        expected = os.path.basename(os.path.realpath(self.root))
        self.assertEqual(conflict_store.resolve_project(self.root), expected)
        self.assertEqual(
            conflict_store.resolve_project(
                self.root, requested_project="case-2026-001"
            ),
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

    def test_fr036_kb_project_normalization_matches_init_kb(self):
        weird_root = os.path.join(self.root, "ＡＢＣ　１２３  测试")
        os.makedirs(weird_root)
        raw = init_kb.build_file_bytes(
            constants.CONFLICTS_NAME,
            "2026-12-15T10:30:00+08:00",
            {},
            root=weird_root,
        )
        project = json.loads(raw.decode("utf-8"))["project"]
        self.assertEqual("ABC 123 测试", project)
        self.assertEqual(project, conflict_store.resolve_project(weird_root))
        for sample in ("  张三\u3000\u3000状态 ", "ＡＢＣ１２３", "a   b\nc"):
            self.assertEqual(
                init_kb._normalize_project(sample),
                conflict_store.normalize(sample),
                "init_kb 与 conflict_store 的 project 规范化必须同口径",
            )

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
            conflict_store.resolve_operator(env={}, system_user=""), "unknown"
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
        self.assertEqual(
            result.project, os.path.basename(os.path.realpath(self.root))
        )
        self.assertEqual(result.path, path)
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(self.root))

    def test_fr034_read_missing_file_uses_requested_project(self):
        result = conflict_store.read_conflict_file(
            self.root, project="case-2026-001"
        )
        self.assertFalse(result.exists)
        self.assertEqual(result.project, "case-2026-001")

    def test_fr035_read_valid_file_returns_conflict_file(self):
        data = valid_data()
        path = self.write_json(data)
        loaded = conflict_store.read_conflict_file(self.root)
        self.assertTrue(loaded.exists)
        self.assertEqual(loaded.project, PROJECT)
        self.assertEqual(loaded.records, data["records"])
        self.assertEqual(loaded.path, path)
        self.assertEqual(loaded.to_dict(), data)

    def test_fr034_read_valid_empty_records(self):
        data = valid_data(records=[])
        self.write_json(data)
        loaded = conflict_store.read_conflict_file(self.root)
        self.assertTrue(loaded.exists)
        self.assertEqual([], loaded.records)

    def test_fr035_read_accepts_empty_evidence(self):
        self.write_json(valid_data(records=[valid_record(evidence=[])]))
        loaded = conflict_store.read_conflict_file(self.root)
        self.assertEqual([], loaded.records[0]["evidence"])

    def test_fr037_read_all_legal_status_resolution_combinations(self):
        cases = (
            ("待处理", None),
            (
                "待核实",
                {"choice": "暂存待核实", "date": "2026-12-15", "operator": "张警官", "note": ""},
            ),
            (
                "已处理",
                {"choice": "以新为准", "date": "2026-12-15", "operator": "张警官", "note": ""},
            ),
            (
                "已处理",
                {"choice": "以旧为准", "date": "2026-12-15", "operator": "张警官", "note": ""},
            ),
            (
                "已处理",
                {"choice": "非冲突", "date": "2026-12-15", "operator": "张警官", "note": ""},
            ),
        )
        records = []
        for index, (status, resolution) in enumerate(cases):
            records.append(
                valid_record(
                    key=KEY + "|case%d" % index,
                    status=status,
                    resolution=resolution,
                )
            )
        self.write_json(valid_data(records=records))
        loaded = conflict_store.read_conflict_file(self.root)
        self.assertEqual([record["status"] for record in records], [record["status"] for record in loaded.records])

    def test_fr038_read_unreadable_file_is_corrupted(self):
        os.mkdir(self.conflicts_path())
        self.assert_corrupted("读取失败")

    def test_fr038_read_invalid_root_rejected(self):
        missing = os.path.join(self.root, "no-such-root")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(missing)
        self.assertEqual(ctx.exception.code, "invalid_root")

    def test_fr036_read_project_mismatch_rejected_zero_write(self):
        data = valid_data()
        path = self.write_json(data)
        before = self.read_bytes(path)
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.read_conflict_file(self.root, project="other-case")
        self.assertEqual(ctx.exception.code, "project_mismatch")
        self.assertEqual(before, self.read_bytes(path))
        self.assertIn("other-case", ctx.exception.message)


class CorruptedDetectionTest(ConflictStoreTestCase):
    def test_fr038_rejects_zero_bytes_and_invalid_json(self):
        for label, raw in (
            ("zero", b""),
            ("bad-json", b"{not json"),
            ("bad-utf8", b"\xff\xfe\x00"),
        ):
            with self.subTest(case=label):
                self.write_bytes(raw)
                self.assert_corrupted()

    def test_fr038_rejects_top_level_shape_and_fields(self):
        for label, payload in (
            ("array", []),
            ("null", None),
            ("missing-version", {"project": PROJECT, "records": []}),
            ("missing-project", {"version": 1, "records": []}),
            ("missing-records", {"version": 1, "project": PROJECT}),
            (
                "unknown-field",
                {"version": 1, "project": PROJECT, "records": [], "extra": 1},
            ),
            ("version-2", {"version": 2, "project": PROJECT, "records": []}),
            ("version-bool", {"version": True, "project": PROJECT, "records": []}),
            ("project-empty", {"version": 1, "project": "  ", "records": []}),
            ("project-type", {"version": 1, "project": 123, "records": []}),
            ("records-type", {"version": 1, "project": PROJECT, "records": {}}),
        ):
            with self.subTest(case=label):
                self.assert_corrupted_data(payload)

    def test_fr038_rejects_missing_and_unknown_record_fields(self):
        missing = valid_data()
        del missing["records"][0]["key"]
        self.assert_corrupted_data(missing, "key")
        extra = valid_data()
        extra["records"][0]["unknown"] = 1
        self.assert_corrupted_data(extra, "unknown")
        self.assert_corrupted_data(valid_data(records=["not-an-object"]))

    def test_fr037_rejects_invalid_enums(self):
        for field, value in (
            ("status", "未知状态"),
            ("type", "未知类型"),
            ("confidence", "未知置信"),
        ):
            with self.subTest(field=field):
                self.assert_corrupted_data(
                    valid_data(records=[valid_record(**{field: value})])
                )
        bad_resolution = resolved_record(
            status="已处理", choice="未知选项"
        )
        self.assert_corrupted_data(
            valid_data(records=[bad_resolution]), "resolution.choice"
        )

    def test_fr036_rejects_duplicate_id(self):
        record = valid_record()
        self.assert_corrupted_data(valid_data(records=[record, dict(record)]), "重复 id")

    def test_fr036_rejects_bad_or_mismatched_id(self):
        for bad_id in ("cf-ABC", "cf-123", "xx-72c232826b1d2037", "CF-72c232826b1d2037"):
            with self.subTest(bad_id=bad_id):
                self.assert_corrupted_data(
                    valid_data(records=[valid_record(id=bad_id)])
                )
        mismatch = valid_record()
        mismatch["id"] = conflict_store.make_conflict_id(
            "other", "结论矛盾", KEY
        )
        self.assert_corrupted_data(valid_data(records=[mismatch]), "id")

    def test_fr037_rejects_status_resolution_inconsistency(self):
        resolution = {
            "choice": "以新为准",
            "date": "2026-12-15",
            "operator": "张警官",
            "note": "",
        }
        cases = (
            ("pending-with-resolution", "待处理", resolution),
            ("pending-hold", "待处理", dict(resolution, choice="暂存待核实")),
            ("verified-without", "待核实", None),
            ("verified-with-new", "待核实", resolution),
            ("done-without", "已处理", None),
            ("done-with-hold", "已处理", dict(resolution, choice="暂存待核实")),
        )
        for label, status, value in cases:
            with self.subTest(case=label):
                self.assert_corrupted_data(
                    valid_data(
                        records=[
                            valid_record(status=status, resolution=value)
                        ]
                    )
                )

    def test_fr035_rejects_invalid_sides(self):
        base = valid_record()
        side_cases = (
            ("not-object", "new_side", "text"),
            (
                "missing-field",
                "new_side",
                {"path": NEW_PATH, "location": "结论"},
            ),
            (
                "unknown-field",
                "new_side",
                dict(base["new_side"], extra="x"),
            ),
            (
                "empty-path",
                "new_side",
                dict(base["new_side"], path="  "),
            ),
            (
                "backslash-path",
                "new_side",
                dict(base["new_side"], path="研判\\报告.md"),
            ),
            (
                "absolute-path",
                "new_side",
                dict(base["new_side"], path="/etc/passwd"),
            ),
            (
                "drive-path",
                "new_side",
                dict(base["new_side"], path="C:/秘密.md"),
            ),
            (
                "parent-path",
                "old_side",
                dict(base["old_side"], path="台账/../秘密.md"),
            ),
            (
                "empty-location",
                "old_side",
                dict(base["old_side"], location=" "),
            ),
            (
                "empty-quote",
                "new_side",
                dict(base["new_side"], quote=""),
            ),
        )
        for label, field, value in side_cases:
            with self.subTest(case=label):
                record = valid_record(**{field: value})
                self.assert_corrupted_data(valid_data(records=[record]))

    def test_fr035_accepts_dot_and_empty_segments_in_side_path(self):
        record = valid_record()
        record["new_side"]["path"] = "./研判//报告.md"
        # path 变了，key 里是 old_side.path（未变），id 仍匹配。
        self.write_json(valid_data(records=[record]))
        loaded = conflict_store.read_conflict_file(self.root)
        self.assertEqual("./研判//报告.md", loaded.records[0]["new_side"]["path"])

    def test_fr035_rejects_invalid_evidence(self):
        for bad in ("Z-017", ["Z-017", 1], ["Z-017", "  "], [""]):
            with self.subTest(evidence=bad):
                self.assert_corrupted_data(
                    valid_data(records=[valid_record(evidence=bad)])
                )

    def test_fr035_rejects_invalid_times(self):
        for bad in ("", "2026-12-15 10:30:00", "2026-12-15T10:30:00", "bad"):
            with self.subTest(discovered_at=bad):
                self.assert_corrupted_data(
                    valid_data(
                        records=[valid_record(discovered_at=bad)]
                    )
                )
        for bad_date in ("2026-12-15T00:00:00", "2026/12/15", "2026-02-30"):
            with self.subTest(date=bad_date):
                record = resolved_record()
                record["resolution"]["date"] = bad_date
                self.assert_corrupted_data(valid_data(records=[record]))

    def test_fr035_rejects_invalid_operation(self):
        base = valid_record()["operation"]
        for label, operation in (
            ("missing", {"kind": "register_docs", "label": "登记"}),
            ("unknown", dict(base, extra="x")),
            ("case-kind", dict(base, kind="person_report")),
            ("type-kind", dict(base, kind=1)),
            ("empty-label", dict(base, label=" ")),
            ("bad-session", dict(base, session_id=12)),
        ):
            with self.subTest(case=label):
                self.assert_corrupted_data(
                    valid_data(
                        records=[valid_record(operation=operation)]
                    )
                )

    def test_fr035_accepts_both_kb_operations_and_session_id(self):
        for index, kind in enumerate(("register_docs", "create_page")):
            with self.subTest(kind=kind):
                record = valid_record(
                    key=KEY + "|op%d" % index,
                    operation={
                        "kind": kind,
                        "label": "知识库操作",
                        "session_id": "ses-1",
                    },
                )
                self.write_json(valid_data(records=[record]))
                loaded = conflict_store.read_conflict_file(self.root)
                self.assertEqual(
                    kind, loaded.records[0]["operation"]["kind"]
                )

    def test_fr035_rejects_invalid_resolution(self):
        base = resolved_record()["resolution"]
        for label, resolution in (
            ("missing", {"choice": "以新为准", "date": "2026-12-15", "operator": "张"}),
            ("unknown", dict(base, extra="x")),
            ("bad-choice", dict(base, choice="乱选")),
            ("bad-date", dict(base, date="2026-12-15T00:00:00")),
            ("empty-operator", dict(base, operator=" ")),
            ("bad-note", dict(base, note=1)),
        ):
            with self.subTest(case=label):
                self.assert_corrupted_data(
                    valid_data(
                        records=[
                            valid_record(
                                status="已处理", resolution=resolution
                            )
                        ]
                    )
                )

    def test_fr039_rejects_malformed_fingerprint(self):
        for bad in (
            "29c346e6f189d429a55ec9df2d202fd6461ccb49d017937dd0ce6b66a128ddb4",
            "sha256:ABC",
            "sha256:" + "A" * 64,
            "md5:" + "a" * 64,
            "sha256:" + "a" * 63,
        ):
            with self.subTest(fingerprint=bad):
                self.assert_corrupted_data(
                    valid_data(records=[valid_record(fingerprint=bad)])
                )


class LogHelperTest(ConflictStoreTestCase):
    def test_fr040_append_log_section_creates_and_appends(self):
        text = conflict_store.append_log_section(
            None,
            "2026-12-15",
            ["冲突 cf-1：以新为准", "依据：Z-017"],
            title="conflict resolve",
        )
        self.assertEqual(
            "# 操作日志\n\n## 2026-12-15 conflict resolve\n"
            "- 冲突 cf-1：以新为准\n- 依据：Z-017\n",
            text,
        )
        existing = "# 自定义日志\n\n## 旧\n- 保留"
        appended = conflict_store.append_log_section(
            existing, "2026-12-15", ["新一行"], title="conflict resolve"
        )
        self.assertTrue(appended.startswith(existing + "\n"))
        self.assertIn("\n## 2026-12-15 conflict resolve\n- 新一行\n", appended)

    def test_fr040_append_log_section_rejects_bad_input(self):
        for date, lines, title in (
            ("", ["x"], "t"),
            ("2026-12-15", "x", "t"),
            ("2026-12-15", ["a\nb"], "t"),
            ("2026-12-15", ["a\u2028b"], "t"),
            ("2026-12-15", ["a\u2029b"], "t"),
            ("2026-12-15\u2029", ["x"], "t"),
            ("2026-12-15", [" "], "t"),
            ("2026-12-15", [1], "t"),
            ("2026-12-15\n", ["x"], "t"),
            ("2026-12-15", ["x"], "t\n"),
        ):
            with self.subTest(date=date, lines=lines, title=title):
                with self.assertRaises(ValueError):
                    conflict_store.append_log_section(
                        "# 操作日志\n", date, lines, title=title
                    )


class WriteConflictFileTest(ConflictStoreTestCase):
    def test_fr038_render_conflict_json_canonical_utf8_no_bom(self):
        data = valid_data()
        text = conflict_store.render_conflict_json(data)
        self.assertIsInstance(text, str)
        self.assertFalse(text.startswith("\ufeff"))
        self.assertTrue(text.endswith("\n"))
        self.assertEqual(json.loads(text), data)
        self.assertIn("结论矛盾", text)
        self.assertNotIn("\\u7ed3", text)
        broken = valid_data(records=[valid_record(status="未知状态")])
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.render_conflict_json(broken)
        self.assertEqual(ctx.exception.code, "conflicts_corrupted")

    def test_fr034_canonical_empty_file_matches_init_kb_bytes(self):
        project = os.path.basename(self.root)
        result = conflict_store.write_conflict_file(
            self.root, {"version": 1, "project": project, "records": []}
        )
        self.assertTrue(result["file_created"])
        raw = self.read_bytes(self.conflicts_path())
        expected = init_kb.build_file_bytes(
            constants.CONFLICTS_NAME,
            "2026-12-15T10:40:00+08:00",
            {},
            root=self.root,
        )
        self.assertEqual(expected, raw)
        self.assert_no_journal()

    def test_fr038_write_conflict_file_creates_then_replaces_through_journal(self):
        data = valid_data()
        path = self.conflicts_path()
        result = conflict_store.write_conflict_file(
            self.root, data, project=PROJECT
        )
        self.assertEqual(result["conflicts_path"], path)
        self.assertTrue(result["file_created"])
        self.assertTrue(result["written"])
        self.assertFalse(result["dry_run"])
        self.assertIsNone(result["log_path"])
        self.assertIsNone(result["log_text"])
        self.assertEqual([], result["pages"])
        raw = self.read_bytes(path)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
        self.assertEqual(raw.decode("utf-8"), result["conflicts_text"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records, data["records"]
        )
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

        updated = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        second = conflict_store.write_conflict_file(self.root, updated)
        self.assertFalse(second["file_created"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records,
            updated["records"],
        )
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_dry_run_zero_write_and_no_file_created(self):
        data = valid_data()
        path = self.conflicts_path()
        result = conflict_store.write_conflict_file(
            self.root, data, project=PROJECT, dry_run=True
        )
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["written"])
        self.assertIs(result["file_created"], False)
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(self.root))
        self.assertIn("结论矛盾", result["conflicts_text"])

        old_bytes = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        self.write_bytes(old_bytes)
        changed = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        before_mtime = os.stat(path).st_mtime_ns
        result = conflict_store.write_conflict_file(
            self.root, changed, dry_run=True
        )
        self.assertTrue(result["dry_run"])
        self.assertIs(result["file_created"], False)
        self.assertEqual(self.read_bytes(path), old_bytes)
        self.assertEqual(before_mtime, os.stat(path).st_mtime_ns)
        self.assertEqual([], self.temp_entries())
        self.assert_no_journal()

    def test_fr038_write_conflict_file_rejects_corrupted_existing_zero_write(self):
        path = self.conflicts_path()
        for label, raw in (
            ("zero", b""),
            ("bad-json", b"{not json"),
            (
                "bad-enum",
                json.dumps(
                    valid_data(
                        records=[valid_record(status="未知状态")]
                    ),
                    ensure_ascii=False,
                ).encode("utf-8"),
            ),
        ):
            with self.subTest(case=label):
                self.write_bytes(raw, path)
                for dry_run in (False, True):
                    with self.assertRaises(
                        conflict_store.ConflictStoreError
                    ) as ctx:
                        conflict_store.write_conflict_file(
                            self.root, valid_data(), dry_run=dry_run
                        )
                    error = ctx.exception
                    self.assertEqual(error.code, "conflicts_corrupted")
                    self.assertIn(CONFLICTS_NAME, error.message)
                    self.assertIn("修复", error.message)
                    self.assertIn("备份", error.message)
                    self.assertEqual(self.read_bytes(path), raw)
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr038_write_conflict_file_rejects_invalid_data_and_project_mismatch(self):
        path = self.conflicts_path()
        with self.subTest(case="invalid-new-data"):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.write_conflict_file(
                    self.root,
                    valid_data(
                        records=[valid_record(status="未知状态")]
                    ),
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
            self.assert_no_journal()

    def test_fr038_write_conflict_file_first_create_project_must_match_root(self):
        root_basename = os.path.basename(os.path.realpath(self.root))
        path = self.conflicts_path()
        mismatched = valid_data(project=root_basename + "-other")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.write_conflict_file(self.root, mismatched)
        self.assertEqual(ctx.exception.code, "project_mismatch")
        self.assertFalse(os.path.exists(path))
        self.assertEqual([], os.listdir(self.root))

        matched = valid_data(project=root_basename)
        result = conflict_store.write_conflict_file(self.root, matched)
        self.assertTrue(result["file_created"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).project, root_basename
        )


class JournalTransactionTest(ConflictStoreTestCase):
    def _old_fixture_bytes(self):
        old_data = valid_data()
        old_json = json.dumps(
            old_data, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        old_log = b"# \xe6\x93\x8d\xe4\xbd\x9c\xe6\x97\xa5\xe5\xbf\x97\n\n## old\n- keep\n"
        old_page = "# 张三\n\n## 待核实\n- old\n".encode("utf-8")
        self.write_bytes(old_json, self.conflicts_path())
        self.write_rel(LOG_NAME, old_log)
        self.write_rel(PAGE_PATH, old_page)
        return old_data, old_json, old_log, old_page

    def _flaky_apply(self, fail_on):
        calls = {"count": 0}
        real = journal._apply_entry

        def flaky(root, entry):
            calls["count"] += 1
            if calls["count"] == fail_on:
                raise RuntimeError("injected failure")
            return real(root, entry)

        return mock.patch.object(journal, "_apply_entry", side_effect=flaky)

    def test_fr041_commit_conflict_update_writes_json_log_page_in_one_journal_commit(self):
        old_data, old_json, old_log, old_page = self._old_fixture_bytes()
        new_data = valid_data(
            records=[resolved_record(status="已处理", choice="以新为准")]
        )
        result = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            log_date="2026-12-15",
            log_lines=[
                "冲突 %s：结论矛盾 → 以新为准" % new_data["records"][0]["id"],
                "双方：本次 张三不涉案 / 已有 P001 状态=嫌疑人",
                "依据：Z-017、M-023",
                "操作人：张警官",
                "备注：依据 Z-017",
            ],
            page_updates=[
                (
                    PAGE_PATH,
                    lambda text: text
                    + "\n## 不同说法\n- 已被取代（冲突 %s，2026-12-15）\n"
                    % new_data["records"][0]["id"],
                )
            ],
        )
        self.assertFalse(result["dry_run"])
        self.assertTrue(result["written"])
        self.assertFalse(result["file_created"])
        self.assertEqual(self.conflicts_path(), result["conflicts_path"])
        self.assertEqual(self.rel_path(LOG_NAME), result["log_path"])
        self.assertIn("## 2026-12-15 conflict resolve", result["log_text"])
        self.assertIn("冲突 %s" % new_data["records"][0]["id"], result["log_text"])
        self.assertEqual(1, len(result["pages"]))
        self.assertEqual(PAGE_PATH, result["pages"][0]["path"])
        self.assertIn("已被取代", result["pages"][0]["text"])

        # 三处内容都写盘且保持历史。
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records,
            new_data["records"],
        )
        log_text = self.read_rel(LOG_NAME).decode("utf-8")
        self.assertTrue(log_text.startswith(old_log.decode("utf-8")))
        self.assertIn("## 2026-12-15 conflict resolve", log_text)
        self.assertIn("- 依据：Z-017、M-023", log_text)
        page_text = self.read_rel(PAGE_PATH).decode("utf-8")
        self.assertTrue(page_text.startswith(old_page.decode("utf-8")))
        self.assertIn("已被取代", page_text)
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_uses_single_journal_commit_for_all_entries(self):
        self._old_fixture_bytes()
        new_data = valid_data(records=[resolved_record()])
        with mock.patch.object(
            journal, "commit", wraps=journal.commit
        ) as spy:
            conflict_store.commit_conflict_with_log(
                self.root,
                new_data,
                log_date="2026-12-15",
                log_lines=["一行日志"],
                page_updates=[(PAGE_PATH, lambda text: text + "\n## 不同说法\n")],
            )
        self.assertEqual(1, spy.call_count)
        args = spy.call_args[0]
        self.assertEqual(
            [CONFLICTS_NAME, LOG_NAME, PAGE_PATH],
            [entry["path"] for entry in args[2]],
        )

    def test_fr041_commit_failure_rolls_back_json_log_page_to_old_bytes(self):
        for fail_on in (2, 3):
            with self.subTest(fail_on=fail_on):
                for path in (
                    self.conflicts_path(),
                    self.rel_path(LOG_NAME),
                    self.rel_path(PAGE_PATH),
                    self.journal_path(),
                ):
                    if os.path.exists(path):
                        os.unlink(path)
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                new_data = valid_data(records=[resolved_record()])
                with self._flaky_apply(fail_on):
                    with self.assertRaises(
                        conflict_store.ConflictStoreError
                    ) as ctx:
                        conflict_store.commit_conflict_with_log(
                            self.root,
                            new_data,
                            log_date="2026-12-15",
                            log_lines=["一行日志"],
                            page_updates=[
                                (
                                    PAGE_PATH,
                                    lambda text: text + "\n## 不同说法\n",
                                )
                            ],
                        )
                self.assertEqual(ctx.exception.code, "commit_failed")
                self.assertIn("injected failure", ctx.exception.message)
                self.assertEqual(old_json, self.read_bytes(self.conflicts_path()))
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr041_commit_failure_removes_newly_created_json(self):
        self.write_rel(LOG_NAME, b"# log\n")
        self.write_rel(PAGE_PATH, b"# page\n")
        new_data = valid_data(records=[resolved_record()])

        def flaky(root, entry):
            raise RuntimeError("injected first failure")

        with mock.patch.object(
            journal, "_apply_entry", side_effect=flaky
        ):
            with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
                conflict_store.commit_conflict_with_log(
                    self.root,
                    new_data,
                    project=PROJECT,
                    log_date="2026-12-15",
                    log_lines=["一行日志"],
                    page_updates=[(PAGE_PATH, lambda text: text + "x")],
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(b"# log\n", self.read_rel(LOG_NAME))
        self.assertEqual(b"# page\n", self.read_rel(PAGE_PATH))
        self.assert_no_journal()

    def test_fr041_commit_conflict_update_dry_run_zero_write(self):
        old_data, old_json, old_log, old_page = self._old_fixture_bytes()
        new_data = valid_data(records=[resolved_record()])
        result = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            log_date="2026-12-15",
            log_lines=["预览日志"],
            page_updates=[(PAGE_PATH, lambda text: text + "\n## 不同说法\n")],
            dry_run=True,
        )
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["written"])
        self.assertIs(result["file_created"], False)
        self.assertIn("## 2026-12-15 conflict resolve", result["log_text"])
        self.assertIn("预览日志", result["log_text"])
        self.assertIn("## 不同说法", result["pages"][0]["text"])
        self.assertEqual(old_json, self.read_bytes(self.conflicts_path()))
        self.assertEqual(old_log, self.read_rel(LOG_NAME))
        self.assertEqual(old_page, self.read_rel(PAGE_PATH))
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_dry_run_first_create_is_zero_write_no_file_created(self):
        new_data = valid_data()
        result = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            project=PROJECT,
            log_date="2026-12-15",
            log_lines=["预览日志"],
            page_updates=[("wiki/entities/新页.md", "# 新页\n")],
            dry_run=True,
        )
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["written"])
        self.assertIs(result["file_created"], False)
        self.assertEqual([], os.listdir(self.root))
        self.assert_no_journal()
        self.assertIn("预览日志", result["log_text"])
        self.assertEqual(1, len(result["pages"]))
        self.assertEqual("# 新页\n", result["pages"][0]["text"])

    def test_fr038_commit_dry_run_does_not_touch_stale_journal(self):
        _old_data, _old_json, old_log, _old_page = self._old_fixture_bytes()
        entry = journal.write_entry(
            self.root, LOG_NAME, b"# would-be-change\n"
        )
        journal.prepare(self.root, "conflict", [entry])
        journal_before = self.read_bytes(self.journal_path())
        new_data = valid_data(records=[resolved_record()])
        result = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            log_date="2026-12-15",
            log_lines=["预览"],
            dry_run=True,
        )
        self.assertTrue(result["dry_run"])
        self.assertTrue(os.path.exists(self.journal_path()))
        self.assertEqual(journal_before, self.read_bytes(self.journal_path()))
        self.assertEqual(old_log, self.read_rel(LOG_NAME))
        self.assertIn("预览", result["log_text"])

    def test_fr038_commit_recovers_stale_journal_before_reading(self):
        old_json = conflict_store.render_conflict_json(valid_data()).encode(
            "utf-8"
        )
        self.write_bytes(old_json, self.conflicts_path())
        broken = b"{broken-json"
        entry = journal.write_entry(
            self.root, CONFLICTS_NAME, broken
        )
        journal.prepare(self.root, "conflict", [entry])
        # 模拟崩溃前 journal 已应用到盘上的中间状态：.conflicts.json 变成坏 JSON。
        self.write_bytes(broken, self.conflicts_path())

        new_data = valid_data(records=[resolved_record()])
        result = conflict_store.write_conflict_file(self.root, new_data)
        self.assertTrue(result["written"])
        self.assertEqual(
            conflict_store.read_conflict_file(self.root).records,
            new_data["records"],
        )
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr038_commit_recover_failure_propagates_and_zero_write(self):
        raw = b"{not-json"
        self.write_bytes(raw, self.journal_path())
        before = os.listdir(self.root)
        with self.assertRaises(journal.JournalError) as ctx:
            conflict_store.write_conflict_file(
                self.root, valid_data(), project=PROJECT
            )
        self.assertEqual(ctx.exception.code, "journal_unrecoverable")
        self.assertEqual(raw, self.read_bytes(self.journal_path()))
        self.assertEqual(before, os.listdir(self.root))
        self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr038_commit_corrupted_existing_rejects_zero_write(self):
        raw = b"{corrupt"
        self.write_bytes(raw, self.conflicts_path())
        old_log = b"# log\n"
        old_page = b"# page\n"
        self.write_rel(LOG_NAME, old_log)
        self.write_rel(PAGE_PATH, old_page)
        new_data = valid_data(records=[resolved_record()])
        for dry_run in (False, True):
            with self.subTest(dry_run=dry_run):
                with self.assertRaises(
                    conflict_store.ConflictStoreError
                ) as ctx:
                    conflict_store.commit_conflict_with_log(
                        self.root,
                        new_data,
                        log_date="2026-12-15",
                        log_lines=["一行"],
                        page_updates=[
                            (PAGE_PATH, lambda text: text + "x")
                        ],
                        dry_run=dry_run,
                    )
                self.assertEqual(ctx.exception.code, "conflicts_corrupted")
                self.assertEqual(raw, self.read_bytes(self.conflicts_path()))
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()

    def test_fr041_commit_usage_errors_leave_zero_write(self):
        _old_data, old_json, old_log, old_page = self._old_fixture_bytes()
        new_data = valid_data(records=[resolved_record()])
        cases = (
            (
                "absolute-page",
                {"page_updates": [(self.rel_path("wiki/x.md"), "x")]},
                "page_invalid",
            ),
            (
                "parent-page",
                {"page_updates": [("wiki/../secret.md", "x")]},
                "page_invalid",
            ),
            (
                "backslash-page",
                {"page_updates": [("wiki\\x.md", "x")]},
                "page_invalid",
            ),
            (
                "duplicate-page",
                {
                    "log": "一行日志",
                    "page_updates": [(LOG_NAME, "x")],
                },
                "page_invalid",
            ),
            (
                "overwrite-conflicts",
                {"page_updates": [(CONFLICTS_NAME, "x")]},
                "page_invalid",
            ),
            (
                "bad-page-transform",
                {"page_updates": [(PAGE_PATH, lambda text: 123)]},
                "usage",
            ),
            (
                "page-updates-not-list",
                {"page_updates": {"path": PAGE_PATH}},
                "usage",
            ),
            (
                "non-string-page",
                {"page_updates": [(123, "x")]},
                "usage",
            ),
            (
                "bad-log-transform",
                {"log": 123},
                "usage",
            ),
            (
                "bad-log-lines",
                {"log_lines": "not-list"},
                "usage",
            ),
            (
                "bad-op",
                {"op": "  "},
                "usage",
            ),
        )
        for label, kwargs, expected in cases:
            with self.subTest(case=label):
                self._old_fixture_bytes()
                data = dict(new_data)

                def call():
                    if label == "bad-log-lines":
                        return conflict_store.commit_conflict_with_log(
                            self.root,
                            data,
                            log_date="2026-12-15",
                            **kwargs
                        )
                    return conflict_store.commit_conflict_update(
                        self.root, data, **kwargs
                    )

                if expected == "page_invalid":
                    with self.assertRaises(
                        conflict_store.ConflictStoreError
                    ) as ctx:
                        call()
                    self.assertEqual(ctx.exception.code, "page_invalid")
                else:
                    with self.assertRaises((ValueError, TypeError)):
                        call()
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()

    def test_fr041_page_path_reserved_aliases_rejected_page_invalid_zero_write(self):
        self._old_fixture_bytes()
        alias_log = self.rel_path("wiki/alias-log.md")
        alias_conflicts = self.rel_path("wiki/alias-conflicts.md")
        os.symlink(self.rel_path(LOG_NAME), alias_log)
        os.symlink(self.conflicts_path(), alias_conflicts)
        self.addCleanup(
            lambda: os.unlink(alias_log) if os.path.lexists(alias_log) else None
        )
        self.addCleanup(
            lambda: os.unlink(alias_conflicts)
            if os.path.lexists(alias_conflicts)
            else None
        )
        cases = (
            "./log.md",
            "./.conflicts.json",
            ".Conflicts.json",
            "Log.md",
            "wiki/alias-log.md",
            "wiki/alias-conflicts.md",
            "wiki/../log.md",
        )
        new_data = valid_data(records=[resolved_record()])
        for bad in cases:
            with self.subTest(path=bad):
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                with self.assertRaises(
                    conflict_store.ConflictStoreError
                ) as ctx:
                    conflict_store.commit_conflict_with_log(
                        self.root,
                        new_data,
                        log_date="2026-12-15",
                        log_lines=["一行日志"],
                        page_updates=[(bad, "x")],
                    )
                self.assertEqual(ctx.exception.code, "page_invalid")
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr041_page_path_root_empty_or_directory_rejected_zero_write(self):
        self._old_fixture_bytes()
        os.makedirs(self.rel_path("wiki/entities/subdir"), exist_ok=True)
        dir_alias = self.rel_path("wiki/dir-alias")
        os.symlink(self.rel_path("wiki/entities"), dir_alias)
        self.addCleanup(
            lambda: os.unlink(dir_alias)
            if os.path.lexists(dir_alias)
            else None
        )
        cases = (
            "",
            "   ",
            ".",
            "./",
            "wiki",
            "wiki/entities",
            "wiki/entities/subdir",
            "wiki/entities/",
            "wiki/dir-alias",
        )
        new_data = valid_data(records=[resolved_record()])
        for bad in cases:
            with self.subTest(path=bad):
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                with self.assertRaises(
                    conflict_store.ConflictStoreError
                ) as ctx:
                    conflict_store.commit_conflict_with_log(
                        self.root,
                        new_data,
                        log_date="2026-12-15",
                        log_lines=["一行日志"],
                        page_updates=[(bad, "x")],
                    )
                self.assertEqual(ctx.exception.code, "page_invalid")
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr041_page_paths_normalized_from_resolved_target(self):
        self._old_fixture_bytes()
        alias = self.rel_path("wiki/page-alias.md")
        os.symlink(self.rel_path(PAGE_PATH), alias)
        self.addCleanup(
            lambda: os.unlink(alias) if os.path.lexists(alias) else None
        )
        new_data = valid_data(records=[resolved_record()])
        for input_path in ("./" + PAGE_PATH, "wiki/page-alias.md"):
            with self.subTest(input_path=input_path):
                _old_data, _old_json, _old_log, old_page = (
                    self._old_fixture_bytes()
                )
                result = conflict_store.commit_conflict_with_log(
                    self.root,
                    new_data,
                    log_date="2026-12-15",
                    log_lines=["一行日志"],
                    page_updates=[
                        (
                            input_path,
                            lambda text: text + "\n## 不同说法\n",
                        )
                    ],
                )
                self.assertEqual(1, len(result["pages"]))
                self.assertEqual(PAGE_PATH, result["pages"][0]["path"])
                self.assertEqual(
                    self.rel_path(PAGE_PATH),
                    result["pages"][0]["path_abs"],
                )
                page_text = self.read_rel(PAGE_PATH).decode("utf-8")
                self.assertTrue(
                    page_text.startswith(old_page.decode("utf-8"))
                )
                self.assertIn("## 不同说法", page_text)
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr041_page_updates_duplicate_resolved_targets_rejected_zero_write(self):
        self._old_fixture_bytes()
        alias = self.rel_path("wiki/page-alias.md")
        os.symlink(self.rel_path(PAGE_PATH), alias)
        self.addCleanup(
            lambda: os.unlink(alias) if os.path.lexists(alias) else None
        )
        new_data = valid_data(records=[resolved_record()])
        cases = (
            (PAGE_PATH, "./" + PAGE_PATH),
            (PAGE_PATH, "wiki/page-alias.md"),
        )
        for first, second in cases:
            with self.subTest(first=first, second=second):
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                with self.assertRaises(
                    conflict_store.ConflictStoreError
                ) as ctx:
                    conflict_store.commit_conflict_with_log(
                        self.root,
                        new_data,
                        log_date="2026-12-15",
                        log_lines=["一行日志"],
                        page_updates=[(first, "a"), (second, "b")],
                    )
                self.assertEqual(ctx.exception.code, "page_invalid")
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr038_recover_journal_oserror_wrapped_commit_failed_zero_write(self):
        os.mkdir(self.journal_path())
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.recover_journal(self.root)
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertIn("提交失败", ctx.exception.message)
        self.assertTrue(os.path.isdir(self.journal_path()))
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual([JOURNAL_NAME], os.listdir(self.root))

    def test_fr041_commit_journal_directory_oserror_wrapped_zero_write(self):
        _old_data, old_json, old_log, old_page = self._old_fixture_bytes()
        os.mkdir(self.journal_path())
        new_data = valid_data(records=[resolved_record()])
        preview = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            log_date="2026-12-15",
            log_lines=["预览日志"],
            page_updates=[(PAGE_PATH, lambda text: text + "x")],
            dry_run=True,
        )
        self.assertTrue(preview["dry_run"])
        self.assertIs(preview["file_created"], False)
        self.assertEqual(old_json, self.read_bytes(self.conflicts_path()))
        self.assertEqual(old_log, self.read_rel(LOG_NAME))
        self.assertEqual(old_page, self.read_rel(PAGE_PATH))
        self.assertTrue(os.path.isdir(self.journal_path()))
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.commit_conflict_with_log(
                self.root,
                new_data,
                log_date="2026-12-15",
                log_lines=["一行日志"],
                page_updates=[(PAGE_PATH, lambda text: text + "x")],
            )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertIn("提交失败", ctx.exception.message)
        self.assertEqual(old_json, self.read_bytes(self.conflicts_path()))
        self.assertEqual(old_log, self.read_rel(LOG_NAME))
        self.assertEqual(old_page, self.read_rel(PAGE_PATH))
        self.assertTrue(os.path.isdir(self.journal_path()))
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_journal_oserror_wrapped_commit_failed_zero_write(self):
        real_write_entry = journal.write_entry
        for stage in ("recover", "write_entry", "commit"):
            with self.subTest(stage=stage):
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                new_data = valid_data(records=[resolved_record()])
                if stage == "recover":
                    patcher = mock.patch.object(
                        journal,
                        "recover",
                        side_effect=OSError("injected recover OSError"),
                    )
                elif stage == "write_entry":
                    calls = {"count": 0}

                    def flaky_write_entry(root, relative, data):
                        calls["count"] += 1
                        if calls["count"] == 2:
                            raise OSError(
                                "injected write_entry OSError"
                            )
                        return real_write_entry(root, relative, data)

                    patcher = mock.patch.object(
                        journal,
                        "write_entry",
                        side_effect=flaky_write_entry,
                    )
                else:
                    patcher = mock.patch.object(
                        journal,
                        "commit",
                        side_effect=OSError("injected commit OSError"),
                    )
                with patcher:
                    with self.assertRaises(
                        conflict_store.ConflictStoreError
                    ) as ctx:
                        conflict_store.commit_conflict_with_log(
                            self.root,
                            new_data,
                            log_date="2026-12-15",
                            log_lines=["一行日志"],
                            page_updates=[
                                (PAGE_PATH, lambda text: text + "x")
                            ],
                        )
                self.assertEqual(ctx.exception.code, "commit_failed")
                self.assertIn(
                    "injected %s OSError" % stage,
                    ctx.exception.message,
                )
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()
                self.assertEqual([], self.temp_entries())

    def test_fr041_commit_journal_error_boundary_not_wrapped(self):
        new_data = valid_data(records=[resolved_record()])
        for stage in ("recover", "commit"):
            with self.subTest(stage=stage):
                _old_data, old_json, old_log, old_page = (
                    self._old_fixture_bytes()
                )
                error = journal.JournalError(
                    "journal_unrecoverable",
                    "injected %s journal error" % stage,
                )
                with mock.patch.object(journal, stage, side_effect=error):
                    with self.assertRaises(journal.JournalError) as ctx:
                        conflict_store.commit_conflict_with_log(
                            self.root,
                            new_data,
                            log_date="2026-12-15",
                            log_lines=["一行日志"],
                            page_updates=[
                                (PAGE_PATH, lambda text: text + "x")
                            ],
                        )
                self.assertEqual(
                    ctx.exception.code, "journal_unrecoverable"
                )
                self.assertIn("injected %s journal error" % stage, ctx.exception.message)
                self.assertEqual(
                    old_json, self.read_bytes(self.conflicts_path())
                )
                self.assertEqual(old_log, self.read_rel(LOG_NAME))
                self.assertEqual(old_page, self.read_rel(PAGE_PATH))
                self.assert_no_journal()

    def test_fr041_commit_preserves_bom_on_log_and_page(self):
        self._old_fixture_bytes()
        bom = b"\xef\xbb\xbf"
        old_log_text = "# 操作日志\n\n## old\n- keep\n"
        old_page_text = "# 张三\n\n## 待核实\n- old\n"
        self.write_rel(LOG_NAME, bom + old_log_text.encode("utf-8"))
        self.write_rel(PAGE_PATH, bom + old_page_text.encode("utf-8"))
        new_data = valid_data(records=[resolved_record()])
        result = conflict_store.commit_conflict_with_log(
            self.root,
            new_data,
            log_date="2026-12-15",
            log_lines=["一行日志"],
            page_updates=[
                (
                    PAGE_PATH,
                    lambda text: text + "\n## 不同说法\n- new\n",
                )
            ],
        )
        raw_log = self.read_rel(LOG_NAME)
        raw_page = self.read_rel(PAGE_PATH)
        self.assertEqual(bom, raw_log[:3])
        self.assertFalse(raw_log[3:].startswith(bom))
        log_text = raw_log[3:].decode("utf-8")
        self.assertTrue(log_text.startswith(old_log_text))
        self.assertIn("## 2026-12-15 conflict resolve", log_text)
        self.assertIn("- 一行日志", log_text)
        self.assertEqual(result["log_text"], log_text)
        self.assertFalse(result["log_text"].startswith("\ufeff"))
        self.assertEqual(bom, raw_page[:3])
        self.assertFalse(raw_page[3:].startswith(bom))
        page_text = raw_page[3:].decode("utf-8")
        self.assertEqual(
            old_page_text + "\n## 不同说法\n- new\n", page_text
        )
        self.assertEqual(result["pages"][0]["text"], page_text)
        self.assertFalse(
            result["pages"][0]["text"].startswith("\ufeff")
        )
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr041_commit_failure_deletes_earlier_created_entries_in_reverse(self):
        old_json = conflict_store.render_conflict_json(valid_data()).encode(
            "utf-8"
        )
        self.write_bytes(old_json, self.conflicts_path())
        page1 = "wiki/entities/新页.md"
        page2 = "wiki/entities/旧页.md"
        old_page2 = b"# old page2\n"
        self.write_rel(page2, old_page2)
        new_data = valid_data(records=[resolved_record()])
        with self._flaky_apply(4):
            with self.assertRaises(
                conflict_store.ConflictStoreError
            ) as ctx:
                conflict_store.commit_conflict_with_log(
                    self.root,
                    new_data,
                    log_date="2026-12-15",
                    log_lines=["一行日志"],
                    page_updates=[
                        (page1, "# new page1\n"),
                        (page2, lambda text: text + "changed\n"),
                    ],
                )
        self.assertEqual(ctx.exception.code, "commit_failed")
        self.assertIn("injected failure", ctx.exception.message)
        self.assertEqual(old_json, self.read_bytes(self.conflicts_path()))
        self.assertFalse(os.path.exists(self.rel_path(LOG_NAME)))
        self.assertFalse(os.path.exists(self.rel_path(page1)))
        self.assertEqual(old_page2, self.read_rel(page2))
        self.assert_no_journal()
        self.assertEqual([], self.temp_entries())

    def test_fr038_commit_invalid_root_raises_invalid_root(self):
        missing = os.path.join(self.root, "missing-root")
        with self.assertRaises(conflict_store.ConflictStoreError) as ctx:
            conflict_store.write_conflict_file(
                missing, valid_data(), project=PROJECT
            )
        self.assertEqual(ctx.exception.code, "invalid_root")


class KbConflictsCliTest(unittest.TestCase):
    """feat 026，T010：KB ``conflicts.py check`` 候选 / 判定期。

    覆盖 FR-010/011/014/015/016/018/019/034/049：两 operation 固定夹具（register_docs/create_page 文档入口）、KB 旧侧权威序
    （raw > wiki，工作区草稿排除）、硬属性机械比对、判定校验丢弃并告警、
    候选/判定期持久化幂等/抑制/待核实闭环、无冲突精确回执、dry-run 零写、
    固定失败前缀与退出码。
    """

    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    CANDIDATE_DATA_KEYS = {
        "mode",
        "dry_run",
        "project",
        "operation",
        "compared_count",
        "candidates",
    }
    CANDIDATE_KEYS = {
        "candidate_id",
        "anchor",
        "attribute",
        "mode",
        "new_side",
        "old_side",
        "evidence",
        "hard",
    }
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
    FIXED_PREFIX = "本次未完成冲突比对"
    RAW_PATH = "raw/documents/上级文件/反诈通知.md"
    WIKI_PATH = "wiki/entities/张三.md"
    NEW_PATH = "研判/新报告.md"
    RAW_OLD_QUOTE = "张三（P001）曾被列为嫌疑人。"
    NEW_QUOTE = "张三不涉案"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-cli-")
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(os.path.realpath(self.tmp.name), PROJECT)
        os.makedirs(self.root)
        self.write_text(
            ".kb-schema.md",
            "# 知识库结构\n\n```json\n"
            '{"kb_schema_version": 1, "limits": {}}\n'
            "```\n\n## 别名表\n\n"
            "| 别名 | 规范名 |\n| --- | --- |\n"
            "| 三哥 | 张三 |\n",
        )
        self.write_ledger([])

    # ---------- helpers ----------

    def _module(self):
        from scripts import conflicts

        return conflicts

    def rel(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write_text(self, relative, text):
        path = self.rel(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def write_bytes(self, relative, raw):
        path = self.rel(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def write_ledger(self, rows):
        defaults = {
            "标题": "",
            "类型": "上级文件",
            "来源": "上级下发",
            "日期": "2026-12-01",
            "文号": "",
            "发文机关": "某局",
            "业务条线/警种": "",
            "密级": "内部",
            "状态": "归档",
            "存放位置": "raw",
            "原文路径": "",
            "正文路径": "",
            "摘要页": "",
            "消化状态": "已登记",
            "登记时间": "2026-12-01T10:00:00+08:00",
            "更新时间": "2026-12-01T10:00:00+08:00",
        }
        lines = ["\t".join(constants.LEDGER_COLUMNS)]
        for row in rows:
            merged = dict(defaults)
            merged.update(row)
            lines.append(
                "\t".join(merged[column] for column in constants.LEDGER_COLUMNS)
            )
        return self.write_text("台账.tsv", "\n".join(lines) + "\n")

    def write_json_file(self, payload, name):
        path = os.path.join(self.tmp.name, name)
        with io.open(path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def write_conflict_file(self, records, project=PROJECT):
        data = {"version": 1, "project": project, "records": records}
        conflict_store.write_conflict_file(
            self.root, data, project=project
        )
        return data

    def conflicts_path(self):
        return self.rel(CONFLICTS_NAME)

    def read_conflicts(self):
        with io.open(self.conflicts_path(), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def read_bytes(self, path):
        with open(path, "rb") as handle:
            return handle.read()

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                relative = os.path.relpath(full, self.root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[relative] = handle.read()
        return result

    def seed_semantic_fixture(self):
        self.write_text(
            self.RAW_PATH,
            "# 反诈宣传通知\n"
            "公通〔2026〕1号\n"
            + self.RAW_OLD_QUOTE
            + "\n",
        )
        self.write_ledger(
            [
                {
                    "标题": "张三（P001）反诈宣传通知",
                    "文号": "公通〔2026〕1号",
                    "原文路径": self.RAW_PATH,
                    "摘要页": "wiki/sources/反诈通知.md",
                }
            ]
        )
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "aliases: [三哥]\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "## 简介\n"
            + self.NEW_QUOTE
            + "\n",
        )

    def item(
        self,
        anchor_kind="person",
        anchor_id="张三",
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
                "quote": self.NEW_QUOTE if quote is None else quote,
            },
            "facts": {} if facts is None else facts,
            "evidence": ["E-1", "E-2"] if evidence is None else evidence,
        }

    def judgment(
        self,
        candidate,
        ctype="结论矛盾",
        confidence="高",
        new_quote=None,
        old_quote=None,
        new_source=None,
        old_source=None,
    ):
        new_side = candidate["new_side"]
        old_side = candidate["old_side"]
        return {
            "类型": ctype,
            "双方引用原文": {
                "本次": new_side["quote"] if new_quote is None else new_quote,
                "已有": old_side["quote"] if old_quote is None else old_quote,
            },
            "双方出处": {
                "本次": (
                    "%s#%s" % (new_side["path"], new_side["location"])
                    if new_source is None
                    else new_source
                ),
                "已有": (
                    "%s#%s" % (old_side["path"], old_side["location"])
                    if old_source is None
                    else old_source
                ),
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
        return code, json.loads(raw), raw, err.getvalue()

    def run_check(self, items, operation="register_docs", extra=None):
        input_path = self.write_json_file({"items": items}, "input.json")
        argv = [
            "check",
            "--root",
            self.root,
            "--operation",
            operation,
            "--input",
            input_path,
        ]
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def run_judged(
        self,
        items,
        judgments,
        operation="register_docs",
        extra=None,
        judgments_name="judgments.json",
    ):
        input_path = self.write_json_file({"items": items}, "input.json")
        judgments_path = self.write_json_file(
            {"judgments": judgments}, judgments_name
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

    def candidate_for(self, item, operation="register_docs"):
        code, payload, raw, _ = self.run_check([item], operation=operation)
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertTrue(candidates, payload)
        return candidates[0]

    def candidate_record(
        self,
        candidate,
        ctype="结论矛盾",
        confidence="须处理",
        status="待处理",
        resolution=None,
        operation_kind="register_docs",
    ):
        key = conflict_store.make_key(
            candidate["anchor"],
            candidate["attribute"],
            candidate["old_side"],
            candidate["new_side"],
        )
        return {
            "id": conflict_store.make_conflict_id(PROJECT, ctype, key),
            "key": key,
            "status": status,
            "type": ctype,
            "confidence": confidence,
            "new_side": dict(candidate["new_side"]),
            "old_side": dict(candidate["old_side"]),
            "evidence": list(candidate["evidence"]),
            "discovered_at": "2026-12-15T10:30:00+08:00",
            "operation": {
                "kind": operation_kind,
                "label": "登记文档确认",
                "session_id": None,
            },
            "fingerprint": conflict_store.make_fingerprint(
                candidate["new_side"], candidate["old_side"]
            ),
            "resolution": resolution,
        }

    def assert_envelope(self, payload):
        self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
        self.assertIsInstance(payload["ok"], bool)
        self.assertIsInstance(payload["code"], str)
        self.assertIsInstance(payload["message"], str)
        self.assertIsInstance(payload["data"], dict)
        self.assertIsInstance(payload["warnings"], list)
        self.assertIsInstance(payload["errors"], list)

    def assert_failure(self, code, payload, expected_exit, expected_code):
        self.assert_envelope(payload)
        self.assertEqual(code, expected_exit)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], expected_code)
        self.assertTrue(
            payload["message"].startswith(self.FIXED_PREFIX),
            payload["message"],
        )
        self.assertEqual({}, payload["data"])

    # ---------- 候选期：节点触发 / 权威序 / 零写 ----------

    def test_fr010_register_docs_operation_fixture_semantic_candidate_raw_beats_wiki_zero_write(self):
        """operation=register_docs 固定夹具直接调用 conflicts.py check；
        不运行 register_docs.py（该脚本未改、不内嵌冲突调用），真实会话按文档执行属人工冒烟缺口。
        """
        self.seed_semantic_fixture()
        before = self.snapshot()
        code, payload, raw, _ = self.run_check([self.item()])
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["code"], "ok")
        self.assertEqual(payload["message"], "")
        data = payload["data"]
        self.assertEqual(set(data.keys()), self.CANDIDATE_DATA_KEYS)
        self.assertEqual(data["mode"], "candidates")
        self.assertFalse(data["dry_run"])
        self.assertEqual(data["project"], PROJECT)
        self.assertEqual(data["operation"], "register_docs")
        self.assertEqual(data["compared_count"], 1)
        self.assertEqual(len(data["candidates"]), 1)
        candidate = data["candidates"][0]
        self.assertEqual(set(candidate.keys()), self.CANDIDATE_KEYS)
        self.assertRegex(candidate["candidate_id"], r"^cp-[0-9a-f]{16}$")
        self.assertEqual(candidate["anchor"], {"kind": "person", "id": "张三"})
        self.assertEqual(candidate["attribute"], "结论")
        self.assertEqual(candidate["mode"], "semantic")
        self.assertIsNone(candidate["hard"])
        self.assertEqual(candidate["new_side"], self.item()["side"])
        # raw > wiki：wiki 同句会与本次一致从而无候选；必须命中的是 raw 原文。
        self.assertEqual(candidate["old_side"]["path"], self.RAW_PATH)
        self.assertEqual(candidate["old_side"]["location"], "第3行")
        self.assertEqual(candidate["old_side"]["quote"], self.RAW_OLD_QUOTE)
        self.assertEqual(candidate["evidence"], ["E-1", "E-2"])
        self.assertNotIn("\\u5f20", raw)
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())
        self.assertEqual([], payload["warnings"])

    def test_fr010_create_page_operation_fixture_semantic_candidate_matches_wiki_page_via_alias(self):
        """operation=create_page 固定夹具直接调用 conflicts.py check；
        不运行 create_page.py（既有 sections 输入机制未改），真实会话按文档执行属人工冒烟缺口。
        """
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "## 简介\n"
            "张三，曾任某公司员工。\n",
        )
        item = self.item(
            anchor_kind="alias",
            anchor_id="三哥",
            quote="张三不涉案",
        )
        before = self.snapshot()
        code, payload, raw, _ = self.run_check(
            [item], operation="create_page"
        )
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        data = payload["data"]
        self.assertEqual(data["operation"], "create_page")
        self.assertEqual(data["compared_count"], 1)
        self.assertEqual(len(data["candidates"]), 1)
        candidate = data["candidates"][0]
        self.assertEqual(candidate["mode"], "semantic")
        self.assertEqual(candidate["old_side"]["path"], self.WIKI_PATH)
        self.assertEqual(candidate["old_side"]["location"], "第11行")
        self.assertEqual(candidate["old_side"]["quote"], "张三，曾任某公司员工。")
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())

    def test_fr011_workspace_draft_and_deleted_rows_never_old_side(self):
        draft_path = "raw/documents/张三（P001）草稿.md"
        self.write_text(draft_path, self.RAW_OLD_QUOTE + "\n")
        self.write_text("raw/documents/张三（P001）删除.md", self.RAW_OLD_QUOTE + "\n")
        self.write_ledger(
            [
                {
                    "标题": "张三（P001）草稿",
                    "状态": "草稿",
                    "存放位置": "工作区",
                    "原文路径": draft_path,
                },
                {
                    "标题": "张三（P001）已删除",
                    "状态": "已删除",
                    "存放位置": "raw",
                    "原文路径": "raw/documents/张三（P001）删除.md",
                },
            ]
        )
        before = self.snapshot()
        code, payload, raw, _ = self.run_check([self.item()])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])
        self.assertEqual([], payload["warnings"])
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())

    def test_fr011_ledger_live_row_fallback_old_side_when_raw_missing(self):
        self.write_ledger(
            [
                {
                    "标题": "无原文通知",
                    "文号": "公通〔2026〕3号",
                    "原文路径": "raw/missing.md",
                    "摘要页": "",
                }
            ]
        )
        item = self.item(
            anchor_kind="文号",
            anchor_id="公通〔2026〕3号",
            attribute="文号",
            quote="文号应为公通〔2026〕4号",
            facts={"文号": "公通〔2026〕4号"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual(len(data["candidates"]), 1)
        candidate = data["candidates"][0]
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["old_side"]["path"], "台账.tsv")
        self.assertEqual(candidate["old_side"]["location"], "raw/missing.md")
        self.assertIn("无原文通知", candidate["old_side"]["quote"])
        self.assertIn("公通〔2026〕3号", candidate["old_side"]["quote"])
        self.assertEqual(candidate["hard"]["type"], "硬冲突")
        self.assertEqual(candidate["hard"]["confidence"], "须处理")
        self.assertIn("公通〔2026〕4号", candidate["hard"]["reason"])
        self.assertIn("公通〔2026〕3号", candidate["hard"]["reason"])

    def test_fr014_hard_conflict_reads_raw_original_and_mechanical_equal_suppresses(self):
        self.write_text(
            self.RAW_PATH,
            "# 反诈宣传通知\n"
            "公通〔2026〕1号\n"
            "关于公通〔2026〕1号的补充说明\n",
        )
        self.write_ledger(
            [
                {
                    "标题": "反诈宣传通知",
                    "文号": "公通〔2026〕1号",
                    "原文路径": self.RAW_PATH,
                    "摘要页": "",
                }
            ]
        )
        hard_item = self.item(
            anchor_kind="文号",
            anchor_id="公通〔2026〕1号",
            attribute="文号",
            quote="本次文号为公通〔2026〕2号",
            facts={"文号": "公通〔2026〕2号"},
        )
        code, payload, raw, _ = self.run_check([hard_item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["attribute"], "文号")
        self.assertEqual(candidate["old_side"]["path"], self.RAW_PATH)
        self.assertEqual(candidate["old_side"]["quote"], "公通〔2026〕1号")
        self.assertEqual(candidate["old_side"]["location"], "第2行")
        self.assertEqual(set(candidate["hard"].keys()), {"type", "confidence", "reason"})
        self.assertEqual(candidate["hard"]["type"], "硬冲突")
        self.assertEqual(candidate["hard"]["confidence"], "须处理")
        self.assertIn("公通〔2026〕1号", candidate["hard"]["reason"])

        equal_item = self.item(
            anchor_kind="文号",
            anchor_id="公通〔2026〕1号",
            attribute="文号",
            quote="本次文号为公通〔2026〕1号",
            facts={"文号": "公通〔2026〕1号"},
        )
        code, payload, raw, _ = self.run_check([equal_item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

    def test_fr014_status_conclusion_is_semantic_not_mechanical(self):
        self.seed_semantic_fixture()
        item = self.item(
            attribute="状态",
            quote="张三（P001）不涉案",
            facts={"状态": "不涉案"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["mode"], "semantic")
        self.assertIsNone(candidates[0]["hard"])

    def test_fr010_entity_mention_boundaries_reject_longer_names(self):
        conflicts = self._module()
        self.assertTrue(conflicts._mentions("张三（P001）曾被列为嫌疑人。", "张三"))
        self.assertFalse(
            conflicts._mentions(
                "张三丰（P001）曾被列为嫌疑人。", "张三", known_tokens=("张三丰",)
            )
        )
        self.assertFalse(
            conflicts._mentions("张三丰", "张三", known_tokens=("张三丰",))
        )
        self.assertFalse(conflicts._mentions("张（P001）曾被列为嫌疑人。", "张"))
        self.assertFalse(conflicts._mentions("张三（P001）曾被列为嫌疑人。", ""))

    def test_fr010_entity_mention_allows_cjk_prose_adjacency(self):
        conflicts = self._module()
        for text in (
            "经询问张三，其称仅负责取款。",
            "张三系该案证人。",
            "张三供述其未参与。",
            "张三不涉案。",
        ):
            with self.subTest(text=text):
                self.assertTrue(conflicts._mentions(text, "张三"))
        # 已登记更长姓名仍不匹配；ASCII 边界规则不变。
        self.assertFalse(
            conflicts._mentions(
                "经询问张三丰，其称仅负责取款。",
                "张三",
                known_tokens=("张三丰",),
            )
        )
        self.assertFalse(conflicts._mentions("P0010 曾被列为嫌疑人。", "P001"))

    def test_fr010_identifier_mention_requires_ascii_boundary(self):
        conflicts = self._module()
        self.assertTrue(conflicts._mentions("P001 曾被列为嫌疑人。", "P001"))
        self.assertTrue(conflicts._mentions("张三（P001）曾被列为嫌疑人。", "P001"))
        self.assertFalse(conflicts._mentions("P0010 曾被列为嫌疑人。", "P001"))
        self.assertFalse(conflicts._mentions("AP001 曾被列为嫌疑人。", "P001"))

    def test_fr010_prose_mentions_match_raw_old_side(self):
        self.write_ledger(
            [
                {
                    "标题": "张三（P001）反诈宣传通知",
                    "原文路径": self.RAW_PATH,
                }
            ]
        )
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n",
        )
        item = self.item(attribute="结论", quote="张三不涉案")
        for line in (
            "经询问张三，其称仅负责取款。",
            "张三系该案证人。",
            "张三供述其未参与。",
            "张三，男，某公司员工。",
            "张三（P001）曾被列为嫌疑人。",
        ):
            with self.subTest(line=line):
                self.write_text(self.RAW_PATH, "# 反诈宣传通知\n" + line + "\n")
                code, payload, raw, _ = self.run_check([item])
                self.assertEqual(code, 0, raw)
                candidates = payload["data"]["candidates"]
                self.assertEqual(len(candidates), 1, payload)
                candidate = candidates[0]
                self.assertEqual(candidate["mode"], "semantic")
                self.assertEqual(candidate["old_side"]["path"], self.RAW_PATH)
                self.assertEqual(candidate["old_side"]["quote"], line)

    def test_fr010_registered_longer_name_blocks_prose_mention(self):
        self.write_text(
            "wiki/entities/张三丰.md",
            "---\n"
            "type: entity\n"
            "title: 张三丰\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三丰\n",
        )
        raw_path = "raw/documents/长姓名.md"
        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        self.write_text(raw_path, "经询问张三丰，其称仅负责取款。\n")
        item = self.item(attribute="结论", quote="张三不涉案")
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

    def test_fr010_cli_entity_boundaries_reject_wrong_anchor_old_side(self):
        self.write_text(
            "wiki/entities/张三丰.md",
            "---\n"
            "type: entity\n"
            "title: 张三丰\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三丰\n",
        )
        raw_path = "raw/documents/边界.md"
        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        self.write_text(raw_path, "张三丰（P001）曾被列为嫌疑人。\n")
        item = self.item(attribute="结论", quote="张三不涉案")
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

        self.write_ledger([{"标题": "P001档案", "原文路径": raw_path}])
        self.write_text(raw_path, "P0010 曾被列为嫌疑人。\n")
        item = self.item(
            anchor_kind="person", anchor_id="P001", attribute="结论",
            quote="P001 不涉案",
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

        self.write_text(raw_path, "P001（张三）曾被列为嫌疑人。\n")
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        self.assertEqual(
            candidates[0]["old_side"]["quote"], "P001（张三）曾被列为嫌疑人。"
        )

        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        self.write_text(raw_path, "张三（P001）\n")
        item = self.item(attribute="结论", quote="张三不涉案")
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["old_side"]["quote"], "张三（P001）")

    def test_fr010_raw_unrelated_amount_lines_not_anchor_old_side(self):
        raw_path = "raw/documents/金额.md"
        anchor_line = "张三（P001）曾被列为嫌疑人。"
        self.write_text(
            raw_path,
            "金额：9999元\n" + anchor_line + "\n金额：8888元\n",
        )
        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        item = self.item(
            attribute="金额",
            quote="张三（P001）涉及金额5000元",
            facts={"金额": "5000元"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1, payload)
        for candidate in candidates:
            self.assertNotEqual(candidate["mode"], "hard")
            self.assertNotIn("9999", candidate["old_side"]["quote"])
            self.assertNotIn("8888", candidate["old_side"]["quote"])
        self.assertEqual(candidates[0]["old_side"]["quote"], anchor_line)

    def test_fr010_raw_title_only_with_unrelated_attribute_line_no_candidate(self):
        raw_path = "raw/documents/标题金额.md"
        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        item = self.item(
            attribute="金额",
            quote="张三金额为5000元",
            facts={"金额": "5000元"},
        )
        for content in (
            "# 张三\n\n李四金额：9999元\n",
            "张三\n\n李四金额：9999元\n",
        ):
            with self.subTest(content=content):
                self.write_text(raw_path, content)
                code, payload, raw, _ = self.run_check([item])
                self.assertEqual(code, 0, raw)
                self.assertEqual([], payload["data"]["candidates"])

    def test_fr010_raw_heading_or_bare_anchor_associates_following_attribute(self):
        raw_path = "raw/documents/上下文金额.md"
        self.write_ledger([{"标题": "张三", "原文路径": raw_path}])
        item = self.item(
            attribute="金额",
            quote="张三金额为6000元",
            facts={"金额": "6000元"},
        )
        for content in ("# 张三\n金额：5000元\n", "张三\n金额：5000元\n"):
            with self.subTest(content=content):
                self.write_text(raw_path, content)
                code, payload, raw, _ = self.run_check([item])
                self.assertEqual(code, 0, raw)
                candidates = payload["data"]["candidates"]
                self.assertEqual(len(candidates), 1, payload)
                candidate = candidates[0]
                self.assertEqual(candidate["mode"], "hard")
                self.assertEqual(candidate["old_side"]["path"], raw_path)
                self.assertEqual(candidate["old_side"]["location"], "第2行")
                self.assertEqual(candidate["old_side"]["quote"], "金额：5000元")

    def test_fr010_wiki_heading_only_is_not_old_side_candidate(self):
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n",
        )
        code, payload, raw, _ = self.run_check([self.item()])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"])

    def test_fr010_wiki_unrelated_attribute_line_not_anchor_old_side(self):
        item = self.item(
            attribute="金额",
            quote="张三金额为5000元",
            facts={"金额": "5000元"},
        )
        anchor_line = "张三（P001）曾被列为嫌疑人。"
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "金额：9999元\n" + anchor_line + "\n金额：8888元\n",
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1, payload)
        for candidate in candidates:
            self.assertNotEqual(candidate["mode"], "hard")
            self.assertNotIn("9999", candidate["old_side"]["quote"])
            self.assertNotIn("8888", candidate["old_side"]["quote"])
        self.assertEqual(candidates[0]["old_side"]["quote"], anchor_line)

    def test_fr010_wiki_heading_only_with_markers_or_comments_no_candidate(self):
        bodies = (
            "# 张三\n"
            "<!-- AUTO:BEGIN source:张三 -->\n"
            "<!-- 张三（P001） -->\n"
            "<!-- AUTO:END source:张三 -->\n",
            "# 张三\n<!-- 张三（P001） -->\n",
        )
        for body in bodies:
            with self.subTest(body=body):
                self.write_text(
                    self.WIKI_PATH,
                    "---\n"
                    "type: entity\n"
                    "title: 张三\n"
                    "entity_type: 人\n"
                    "created: 2026-12-01\n"
                    "updated: 2026-12-01\n"
                    "tags: []\n"
                    "---\n"
                    + body,
                )
                code, payload, raw, _ = self.run_check([self.item()])
                self.assertEqual(code, 0, raw)
                self.assertEqual([], payload["data"]["candidates"], payload)

    def test_fr010_wiki_heading_blank_line_stops_attribute_context(self):
        item = self.item(
            attribute="金额",
            quote="张三金额为5000元",
            facts={"金额": "5000元"},
        )
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "\n"
            "金额：9999元\n",
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        self.assertEqual([], payload["data"]["candidates"], payload)

    def test_fr010_wiki_marker_and_comment_not_old_side_quote(self):
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "<!-- AUTO:BEGIN source:张三 -->\n"
            "<!-- 张三（P001） -->\n"
            "张三，曾任某公司员工。\n"
            "<!-- AUTO:END source:张三 -->\n",
        )
        code, payload, raw, _ = self.run_check([self.item()])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1, payload)
        old_side = candidates[0]["old_side"]
        self.assertEqual(old_side["path"], self.WIKI_PATH)
        self.assertEqual(old_side["location"], "第12行")
        self.assertEqual(old_side["quote"], "张三，曾任某公司员工。")
        self.assertNotIn("AUTO:", old_side["quote"])
        self.assertFalse(old_side["quote"].lstrip().startswith("<!--"))

    def test_fr010_wiki_heading_context_associates_attribute_line(self):
        self.write_text(
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "金额：5000元\n",
        )
        item = self.item(
            attribute="金额",
            quote="张三金额为6000元",
            facts={"金额": "6000元"},
        )
        code, payload, raw, _ = self.run_check([item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 1, payload)
        candidate = candidates[0]
        self.assertEqual(candidate["mode"], "hard")
        self.assertEqual(candidate["old_side"]["path"], self.WIKI_PATH)
        self.assertEqual(candidate["old_side"]["location"], "第10行")
        self.assertEqual(candidate["old_side"]["quote"], "金额：5000元")

    def test_fr015_stdin_input_and_candidate_dry_run_zero_write(self):
        self.seed_semantic_fixture()
        before = self.snapshot()
        payload = {"items": [self.item()]}
        raw_input = io.StringIO(json.dumps(payload, ensure_ascii=False))
        conflicts = self._module()
        out = io.StringIO()
        with mock.patch("sys.stdin", raw_input), contextlib.redirect_stdout(out):
            code = conflicts.main(
                [
                    "check",
                    "--root",
                    self.root,
                    "--operation",
                    "register_docs",
                    "--input",
                    "-",
                    "--dry-run",
                ]
            )
        envelope = json.loads(out.getvalue())
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertTrue(envelope["data"]["dry_run"])
        self.assertEqual(len(envelope["data"]["candidates"]), 1)
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertEqual(before, self.snapshot())

    def test_fr038_candidates_check_does_not_recover_residual_journal_zero_write(self):
        old_raw = conflict_store.render_conflict_json(
            valid_data(project=PROJECT, records=[])
        ).encode("utf-8")
        new_raw = conflict_store.render_conflict_json(
            valid_data(project="case-stale", records=[])
        ).encode("utf-8")
        self.write_bytes(CONFLICTS_NAME, old_raw)
        entry = journal.write_entry(self.root, CONFLICTS_NAME, new_raw)
        journal.prepare(self.root, "conflict", [entry])
        # 模拟「journal 已写盘到一半」的崩溃中间态：盘上 JSON 可读，但内容是新值。
        self.write_bytes(CONFLICTS_NAME, new_raw)
        journal_before = self.read_bytes(self.rel(JOURNAL_NAME))

        code, payload, raw, _ = self.run_check([])

        self.assertEqual(code, 0, raw)
        self.assertEqual(payload["data"]["mode"], "candidates")
        # 候选模式零写：不恢复 journal、不改 JSON、不删 journal。
        self.assertEqual(payload["data"]["project"], "case-stale")
        self.assertEqual(journal_before, self.read_bytes(self.rel(JOURNAL_NAME)))
        self.assertEqual(new_raw, self.read_bytes(self.conflicts_path()))

    def test_fr038_judged_check_recovers_residual_journal_before_reading(self):
        old_raw = conflict_store.render_conflict_json(
            valid_data(project=PROJECT, records=[])
        ).encode("utf-8")
        new_raw = conflict_store.render_conflict_json(
            valid_data(project="case-stale", records=[])
        ).encode("utf-8")
        self.write_bytes(CONFLICTS_NAME, old_raw)
        entry = journal.write_entry(self.root, CONFLICTS_NAME, new_raw)
        journal.prepare(self.root, "conflict", [entry])
        # 模拟「journal 已写盘到一半」的崩溃中间态：盘上 JSON 可读，但内容是新值。
        self.write_bytes(CONFLICTS_NAME, new_raw)

        code, payload, raw, _ = self.run_judged([], [])

        self.assertEqual(code, 0, raw)
        self.assertEqual(payload["data"]["mode"], "judged")
        self.assertEqual(payload["data"]["project"], PROJECT)
        self.assertFalse(os.path.exists(self.rel(JOURNAL_NAME)))
        self.assertEqual(old_raw, self.read_bytes(self.conflicts_path()))

    def test_fr038_check_dry_run_does_not_recover_residual_journal(self):
        old_raw = conflict_store.render_conflict_json(
            valid_data(project=PROJECT, records=[])
        ).encode("utf-8")
        new_raw = conflict_store.render_conflict_json(
            valid_data(project="case-stale", records=[])
        ).encode("utf-8")
        self.write_bytes(CONFLICTS_NAME, old_raw)
        entry = journal.write_entry(self.root, CONFLICTS_NAME, new_raw)
        journal.prepare(self.root, "conflict", [entry])
        self.write_bytes(CONFLICTS_NAME, new_raw)
        journal_before = self.read_bytes(self.rel(JOURNAL_NAME))

        code, payload, raw, _ = self.run_check([], extra=["--dry-run"])

        self.assertEqual(code, 0, raw)
        self.assertTrue(payload["data"]["dry_run"])
        self.assertEqual(payload["data"]["project"], "case-stale")
        self.assertEqual(journal_before, self.read_bytes(self.rel(JOURNAL_NAME)))
        self.assertEqual(new_raw, self.read_bytes(self.conflicts_path()))

    # ---------- 判定期：硬冲突 / 判定校验 / 持久化 ----------

    def test_fr016_hard_conflict_becomes_record_without_ai_judgment(self):
        self.seed_semantic_fixture()
        self.write_text(
            self.RAW_PATH,
            "# 反诈宣传通知\n公通〔2026〕1号\n",
        )
        item = self.item(
            anchor_kind="文号",
            anchor_id="公通〔2026〕1号",
            attribute="文号",
            quote="本次文号为公通〔2026〕2号",
            facts={"文号": "公通〔2026〕2号"},
        )
        code, payload, raw, _ = self.run_judged(
            [item], [], extra=["--session-id", "sess-hard"]
        )
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        data = payload["data"]
        self.assertEqual(set(data.keys()), self.JUDGED_DATA_KEYS)
        self.assertEqual(data["mode"], "judged")
        self.assertFalse(data["dry_run"])
        self.assertEqual(data["project"], PROJECT)
        self.assertEqual(data["operation"], "register_docs")
        self.assertEqual(data["compared_count"], 1)
        self.assertTrue(data["file_created"])
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(data["existing_pending"], [])
        self.assertEqual(data["suppressed"], [])
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["id"], data["new_ids"][0])
        self.assertRegex(record["id"], r"^cf-[0-9a-f]{16}$")
        self.assertEqual(record["status"], "待处理")
        self.assertEqual(record["type"], "硬冲突")
        self.assertEqual(record["confidence"], "须处理")
        self.assertIsNone(record["resolution"])
        self.assertEqual(record["new_side"], item["side"])
        self.assertEqual(record["old_side"]["path"], self.RAW_PATH)
        self.assertEqual(record["old_side"]["location"], "第2行")
        self.assertEqual(record["old_side"]["quote"], "公通〔2026〕1号")
        self.assertEqual(record["evidence"], ["E-1", "E-2"])
        self.assertEqual(record["operation"]["kind"], "register_docs")
        self.assertTrue(record["operation"]["label"].strip())
        self.assertEqual(record["operation"]["session_id"], "sess-hard")
        self.assertRegex(record["fingerprint"], r"^sha256:[0-9a-f]{64}$")
        self.assertIsNone(data["receipt"])
        self.assertIn("### 冲突 1 · 硬冲突 · 须处理", data["session_block"])
        self.assertIn(
            "- 本次：%s：%s#%s「%s」"
            % (
                record["id"],
                record["new_side"]["path"],
                record["new_side"]["location"],
                record["new_side"]["quote"],
            ),
            data["session_block"],
        )
        self.assertIn(
            "- 已有：%s#%s「%s」"
            % (
                record["old_side"]["path"],
                record["old_side"]["location"],
                record["old_side"]["quote"],
            ),
            data["session_block"],
        )
        self.assertIn("- 依据：E-1、E-2", data["session_block"])
        self.assertIn(
            "- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）",
            data["session_block"],
        )
        self.assertEqual([record], self.read_conflicts()["records"])
        self.assertFalse(os.path.exists(os.path.join(self.root, JOURNAL_NAME)))

    def test_fr015_judgment_validation_drops_invalid_entries_with_warnings(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item())
        valid = self.judgment(
            candidate, new_quote="不涉案", old_quote="曾被列为嫌疑人"
        )
        bad_missing_key = dict(valid)
        bad_missing_key.pop("置信度")
        bad_missing_quote = json.loads(json.dumps(valid, ensure_ascii=False))
        bad_missing_quote["双方引用原文"]["已有"] = "   "
        bad_missing_source = json.loads(json.dumps(valid, ensure_ascii=False))
        bad_missing_source["双方出处"]["本次"] = ""
        bad_unknown_type = json.loads(json.dumps(valid, ensure_ascii=False))
        bad_unknown_type["类型"] = "硬冲突"
        bad_unknown_confidence = json.loads(
            json.dumps(valid, ensure_ascii=False)
        )
        bad_unknown_confidence["置信度"] = "很高"
        bad_quote = json.loads(json.dumps(valid, ensure_ascii=False))
        bad_quote["双方引用原文"] = {
            "本次": "完全不存在的引文",
            "已有": "也完全不存在",
        }
        bad_source = json.loads(json.dumps(valid, ensure_ascii=False))
        bad_source["双方出处"]["已有"] = "raw/wrong.md#第1行"
        judgments = [
            valid,
            bad_missing_key,
            bad_missing_quote,
            bad_missing_source,
            bad_unknown_type,
            bad_unknown_confidence,
            bad_quote,
            bad_source,
            "not-an-object",
        ]
        code, payload, raw, _ = self.run_judged(
            [self.item()], judgments
        )
        self.assertEqual(code, 0, raw)
        self.assert_envelope(payload)
        data = payload["data"]
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["type"], "结论矛盾")
        self.assertEqual(record["confidence"], "须处理")
        self.assertEqual(record["new_side"], candidate["new_side"])
        self.assertEqual(record["old_side"], candidate["old_side"])
        self.assertEqual(len(payload["warnings"]), 8)
        expected_rules = {
            1: "missing_any_key",
            2: "missing_any_side_quote",
            3: "missing_any_side_source",
            4: "unknown_type",
            5: "unknown_confidence",
            6: "quote_not_substring_of_candidate",
            7: "source_mismatch_with_candidate",
            8: "missing_any_key",
        }
        for index, rule in expected_rules.items():
            matching = [
                warning
                for warning in payload["warnings"]
                if "judgments[%d]" % index in warning
            ]
            self.assertEqual(
                len(matching), 1, (index, payload["warnings"])
            )
            self.assertIn(rule, matching[0])
        self.assertEqual(1, len(self.read_conflicts()["records"]))

    def test_fr016_confidence_mapping_first_judgment_wins(self):
        self.seed_semantic_fixture()
        items = [
            self.item(quote="张三（P001）不涉案"),
            self.item(quote="张三（P001）称不在现场", attribute="文句"),
            self.item(quote="张三（P001）已到案"),
        ]
        code, payload, raw, _ = self.run_check(items)
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 3)
        by_quote = {c["new_side"]["quote"]: c for c in candidates}
        judgments = [
            self.judgment(
                by_quote["张三（P001）不涉案"], ctype="重复", confidence="高"
            ),
            self.judgment(
                by_quote["张三（P001）称不在现场"],
                ctype="结论矛盾",
                confidence="中",
            ),
            self.judgment(
                by_quote["张三（P001）已到案"],
                ctype="新旧替代",
                confidence="低",
            ),
            # 同一候选第二条合法判定：按 candidates 顺序取第一条，应被忽略
            self.judgment(
                by_quote["张三（P001）不涉案"],
                ctype="结论矛盾",
                confidence="高",
            ),
        ]
        code, payload, raw, _ = self.run_judged(items, judgments)
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual(len(data["new_ids"]), 3)
        self.assertEqual(len(data["conflicts"]), 3)
        records = {r["new_side"]["quote"]: r for r in data["conflicts"]}
        self.assertEqual(records["张三（P001）不涉案"]["type"], "重复")
        self.assertEqual(records["张三（P001）不涉案"]["confidence"], "重复")
        self.assertEqual(
            records["张三（P001）称不在现场"]["type"], "结论矛盾"
        )
        self.assertEqual(
            records["张三（P001）称不在现场"]["confidence"], "建议复核"
        )
        self.assertEqual(records["张三（P001）已到案"]["type"], "新旧替代")
        self.assertEqual(
            records["张三（P001）已到案"]["confidence"], "建议复核"
        )
        self.assertEqual([], payload["warnings"])

    def test_fr016_one_judgment_generates_at_most_one_record(self):
        self.seed_semantic_fixture()
        short_item = self.item(quote="张三不涉案")
        long_item = self.item(quote="张三不涉案（补充）")
        code, payload, raw, _ = self.run_check([short_item, long_item])
        self.assertEqual(code, 0, raw)
        candidates = payload["data"]["candidates"]
        self.assertEqual(len(candidates), 2)
        # 同一条判定（较短引文是两条候选本次引文的子串、双方出处相同）同时
        # 命中两条候选时，也最多只生成一条记录。
        judgment = self.judgment(
            candidates[0],
            new_quote="张三不涉案",
            old_quote="曾被列为嫌疑人",
        )
        code, payload, raw, _ = self.run_judged(
            [short_item, long_item], [judgment]
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        self.assertEqual(data["conflicts"][0]["new_side"]["quote"], "张三不涉案")

    def test_fr014_judged_dry_run_zero_write_but_computes_result(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item())
        snapshot = self.snapshot()
        code, payload, raw, _ = self.run_judged(
            [self.item()],
            [self.judgment(candidate)],
            extra=["--dry-run"],
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertTrue(data["dry_run"])
        self.assertFalse(data["file_created"])
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        self.assertIsNone(data["receipt"])
        self.assertTrue(data["session_block"].startswith("### 冲突 1"))
        self.assertFalse(os.path.exists(self.conflicts_path()))
        self.assertFalse(os.path.exists(os.path.join(self.root, JOURNAL_NAME)))
        self.assertEqual(snapshot, self.snapshot())

    def test_fr018_create_page_judged_persists_and_is_idempotent(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(
            self.item(), operation="create_page"
        )
        judgment = self.judgment(candidate)
        code, payload, raw, _ = self.run_judged(
            [self.item()],
            [judgment],
            operation="create_page",
            extra=["--session-id", "sess-1"],
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertTrue(data["file_created"])
        self.assertEqual(len(data["new_ids"]), 1)
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertEqual(record["operation"]["kind"], "create_page")
        self.assertTrue(record["operation"]["label"].strip())
        self.assertEqual(record["operation"]["session_id"], "sess-1")
        self.assertIsNone(data["receipt"])
        first_bytes = self.read_bytes(self.conflicts_path())

        code, payload, raw, _ = self.run_judged(
            [self.item()],
            [judgment],
            operation="create_page",
            extra=["--session-id", "sess-1"],
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertFalse(data["file_created"])
        self.assertEqual([], data["new_ids"])
        self.assertEqual([], data["existing_pending"])
        self.assertEqual([], data["suppressed"])
        self.assertEqual(len(data["conflicts"]), 1)
        self.assertEqual(data["conflicts"][0], record)
        self.assertIn("### 冲突 1 · 结论矛盾 · 须处理", data["session_block"])
        self.assertIsNone(data["receipt"])
        self.assertEqual(first_bytes, self.read_bytes(self.conflicts_path()))
        self.assertFalse(os.path.exists(os.path.join(self.root, JOURNAL_NAME)))

    def test_fr018_existing_pending_is_closed_loop_without_rewrite(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item())
        record = self.candidate_record(
            candidate,
            status="待核实",
            resolution={
                "choice": "暂存待核实",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "",
            },
        )
        self.write_conflict_file([record])
        before = self.read_bytes(self.conflicts_path())
        code, payload, raw, _ = self.run_judged(
            [self.item()], [self.judgment(candidate)]
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertFalse(data["file_created"])
        self.assertEqual([], data["new_ids"])
        self.assertEqual([record["id"]], data["existing_pending"])
        self.assertEqual([], data["suppressed"])
        self.assertEqual([record], data["conflicts"])
        self.assertIsNone(data["receipt"])
        self.assertIn("暂存待核实", data["session_block"])
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))
        self.assertFalse(os.path.exists(os.path.join(self.root, JOURNAL_NAME)))

    def test_fr019_non_conflict_fingerprint_suppresses_and_resolved_is_hidden(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item())
        judgment = self.judgment(candidate)
        suppressed_record = self.candidate_record(
            candidate,
            status="已处理",
            resolution={
                "choice": "非冲突",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "",
            },
        )
        self.write_conflict_file([suppressed_record])
        before = self.read_bytes(self.conflicts_path())
        code, payload, raw, _ = self.run_judged(
            [self.item()], [judgment]
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertFalse(data["file_created"])
        self.assertEqual([], data["new_ids"])
        self.assertEqual([], data["conflicts"])
        self.assertEqual(
            [
                {
                    "candidate_id": candidate["candidate_id"],
                    "conflict_id": suppressed_record["id"],
                }
            ],
            data["suppressed"],
        )
        self.assertEqual("", data["session_block"])
        self.assertEqual(
            "已比对：与知识库无冲突（比对 1 个对象）", data["receipt"]
        )
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))

        resolved_record = self.candidate_record(
            candidate,
            status="已处理",
            resolution={
                "choice": "以新为准",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "采纳新结论",
            },
        )
        self.write_conflict_file([resolved_record])
        before = self.read_bytes(self.conflicts_path())
        code, payload, raw, _ = self.run_judged(
            [self.item()], [judgment]
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual([], data["new_ids"])
        self.assertEqual([], data["existing_pending"])
        self.assertEqual([], data["suppressed"])
        self.assertEqual([], data["conflicts"])
        self.assertEqual(
            "已比对：与知识库无冲突（比对 1 个对象）", data["receipt"]
        )
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))

    def test_fr010_no_conflict_receipt_creates_canonical_empty_file(self):
        item = self.item(
            anchor_id="完全不存在的人", quote="某结论", facts={}
        )
        code, payload, raw, _ = self.run_judged([item], [])
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertTrue(data["file_created"])
        self.assertEqual([], data["new_ids"])
        self.assertEqual([], data["existing_pending"])
        self.assertEqual([], data["suppressed"])
        self.assertEqual([], data["conflicts"])
        self.assertEqual("", data["session_block"])
        self.assertEqual(
            "已比对：与知识库无冲突（比对 1 个对象）", data["receipt"]
        )
        expected = conflict_store.render_conflict_json(
            {"version": 1, "project": PROJECT, "records": []}
        ).encode("utf-8")
        self.assertEqual(expected, self.read_bytes(self.conflicts_path()))

        before = self.read_bytes(self.conflicts_path())
        code, payload, raw, _ = self.run_judged([], [])
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertFalse(data["file_created"])
        self.assertEqual(0, data["compared_count"])
        self.assertEqual(
            "已比对：与知识库无冲突（比对 0 个对象）", data["receipt"]
        )
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))

    # ---------- 错误信封、退出码与固定失败短语 ----------

    def test_fr034_unknown_operation_and_invalid_root_exit_2(self):
        code, payload, _, _ = self.run_check(
            [self.item()], operation="oral_entry"
        )
        self.assert_failure(code, payload, 2, "unknown_operation")
        self.assertFalse(os.path.exists(self.conflicts_path()))

        input_path = self.write_json_file(
            {"items": [self.item()]}, "input.json"
        )
        missing_root = os.path.join(self.tmp.name, "missing-root")
        code, payload, _, _ = self.run_cli(
            [
                "check",
                "--root",
                missing_root,
                "--operation",
                "register_docs",
                "--input",
                input_path,
            ]
        )
        self.assert_failure(code, payload, 2, "invalid_root")

    def test_fr034_invalid_json_input_items_and_arguments(self):
        bad_json_path = os.path.join(self.tmp.name, "bad.json")
        with io.open(bad_json_path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        code, payload, _, _ = self.run_cli(
            [
                "check",
                "--root",
                self.root,
                "--operation",
                "register_docs",
                "--input",
                bad_json_path,
            ]
        )
        self.assert_failure(code, payload, 2, "invalid_json")

        bad_items = [
            self.item(path="../escape.md"),
            self.item(anchor_id=""),
            self.item(facts={"文号": 123}),
            self.item(evidence="not-a-list"),
        ]
        for item in bad_items:
            with self.subTest(item=item):
                code, payload, _, _ = self.run_check([item])
                self.assert_failure(code, payload, 1, "invalid_input")
                self.assertFalse(os.path.exists(self.conflicts_path()))

        code, payload, _, _ = self.run_cli(["check", "--root", self.root])
        self.assert_failure(code, payload, 2, "invalid_arguments")

        code, payload, _, _ = self.run_cli(["resolve", "--root", self.root])
        self.assert_failure(code, payload, 2, "invalid_arguments")

    def test_fr034_help_is_json_envelope(self):
        for argv in (["--help"], ["check", "--help"]):
            with self.subTest(argv=argv):
                code, payload, raw, _ = self.run_cli(argv)
                self.assertEqual(code, 0)
                self.assert_envelope(payload)
                self.assertTrue(payload["ok"])
                self.assertEqual(payload["code"], "ok")
                self.assertEqual(payload["message"], "")
                self.assertIn("usage", payload["data"]["help"])
                self.assertIn("check", payload["data"]["help"])
                self.assertTrue(raw.lstrip().startswith("{"))

    def test_fr034_corrupted_file_and_project_mismatch_exit_1_zero_write(self):
        self.write_bytes(CONFLICTS_NAME, b"{not-json")
        before = self.read_bytes(self.conflicts_path())
        code, payload, _, _ = self.run_check([self.item()])
        self.assert_failure(code, payload, 1, "conflicts_corrupted")
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))

        os.remove(self.conflicts_path())
        self.write_conflict_file([], project="other-project")
        before = self.read_bytes(self.conflicts_path())
        code, payload, _, _ = self.run_check(
            [self.item()], extra=["--project", PROJECT]
        )
        self.assert_failure(code, payload, 1, "project_mismatch")
        self.assertEqual(before, self.read_bytes(self.conflicts_path()))

    def test_fr034_judgments_document_shape_errors_exit_2_zero_write(self):
        input_path = self.write_json_file(
            {"items": [self.item()]}, "input.json"
        )
        cases = []
        malformed_path = os.path.join(self.tmp.name, "bad-judgments.json")
        with io.open(malformed_path, "w", encoding="utf-8") as handle:
            handle.write("{bad")
        cases.append(("malformed", malformed_path, "invalid_json"))
        cases.append(
            (
                "missing",
                os.path.join(self.tmp.name, "missing-judgments.json"),
                "invalid_json",
            )
        )
        for name, payload in (
            ("top-list", []),
            ("extra-key", {"judgments": [], "other": 1}),
            ("not-list", {"judgments": {}}),
        ):
            cases.append(
                (
                    name,
                    self.write_json_file(payload, "judgments-%s.json" % name),
                    "invalid_input",
                )
            )
        for name, judgments_path, expected_code in cases:
            with self.subTest(name=name):
                code, payload, _, _ = self.run_cli(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "register_docs",
                        "--input",
                        input_path,
                        "--judgments",
                        judgments_path,
                    ]
                )
                self.assert_failure(code, payload, 2, expected_code)
                self.assertFalse(os.path.exists(self.conflicts_path()))

    def test_fr034_commit_failure_and_journal_error_exit_4_zero_write(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item())
        judgment = self.judgment(candidate)
        before = self.snapshot()
        conflicts = self._module()
        errors = [
            conflict_store.ConflictStoreError(
                "commit_failed", "注入提交失败"
            ),
            journal.JournalError(
                "journal_unrecoverable", "journal 回滚不完整"
            ),
            journal.JournalError("journal_too_large", "journal 超限"),
        ]
        for injected in errors:
            with self.subTest(code=getattr(injected, "code", None)):
                with mock.patch.object(
                    conflicts.conflict_store,
                    "write_conflict_file",
                    side_effect=injected,
                ):
                    code, payload, _, _ = self.run_judged(
                        [self.item()], [judgment]
                    )
                self.assert_failure(code, payload, 4, "commit_failed")
                self.assertFalse(os.path.exists(self.conflicts_path()))
                self.assertFalse(
                    os.path.exists(os.path.join(self.root, JOURNAL_NAME))
                )
                self.assertEqual(before, self.snapshot())

    def test_fr012_kb_conflict_prompt_and_decision_write_json_and_log(self):
        self.seed_semantic_fixture()
        candidate = self.candidate_for(self.item(), operation="register_docs")
        judgment = self.judgment(candidate)
        code, payload, raw, _ = self.run_judged(
            [self.item()],
            [judgment],
            operation="register_docs",
            extra=["--session-id", "sess-1"],
        )
        self.assertEqual(code, 0, raw)
        data = payload["data"]
        self.assertEqual(len(data["conflicts"]), 1)
        record = data["conflicts"][0]
        self.assertIn(record["id"], data["session_block"])
        self.assertIn(
            "- 请选择：① 以新为准  ② 以旧为准  ③ 暂存待核实  ④ 非冲突（记误报）",
            data["session_block"],
        )

        code, payload, raw, _ = self.run_cli(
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
        self.assertEqual(code, 0, raw)
        self.assertTrue(payload["ok"])
        updated = self.read_conflicts()["records"][0]
        self.assertEqual(updated["status"], "已处理")
        self.assertEqual(updated["resolution"]["choice"], "以新为准")
        with io.open(self.rel(LOG_NAME), encoding="utf-8") as handle:
            log_text = handle.read()
        self.assertIn(record["id"], log_text)
        self.assertIn("以新为准", log_text)


class KbConflictsResolveCliTest(unittest.TestCase):
    """feat 026，T011：KB ``conflicts.py resolve`` 四选项与「不同说法」。

    覆盖 FR-029～033、FR-041～044：① 同事务更新 json/log/wiki 页并写
    不同说法、②/③ 不定论、④ 指纹审计、幂等与批量限制、dry-run 零写、
    页面非法（含 NUL）与提交失败回滚。
    """

    ENVELOPE_KEYS = {"ok", "code", "message", "data", "warnings", "errors"}
    RESOLVE_DATA_KEYS = {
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
    NEW_PATH = "研判/02-综合研判/05-人员研判报告.md"
    PAGE_PATH = PAGE_PATH
    OLD_QUOTE = "P001 状态=嫌疑人（2026-12-01 研判）"
    NEW_QUOTE = "张三（P001）不涉案"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-resolve-")
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(os.path.realpath(self.tmp.name), PROJECT)
        os.makedirs(self.root)

    # ---------- helpers ----------

    def _module(self):
        from scripts import conflicts

        return conflicts

    def rel(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write_text(self, relative, text):
        path = self.rel(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def write_bytes(self, relative, raw):
        path = self.rel(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

    def write_page(self, text, relative=None):
        return self.write_text(relative or self.PAGE_PATH, text)

    def default_page(
        self,
        *,
        body=None,
        newline="\n",
        bom=False,
        include_section=True,
    ):
        if body is None:
            body = (
                "---\n"
                "type: entity\n"
                "title: 张三\n"
                "created: 2026-12-01\n"
                "updated: 2026-12-01\n"
                "---\n"
                "# 张三\n"
                "## 简介\n"
                "张三，P001。\n"
                "## 关键信息\n"
                "- 状态：嫌疑人\n"
            )
            if include_section:
                body += "## 不同说法\n- 既有说法：待保留\n"
        if newline != "\n":
            body = body.replace("\n", newline)
        raw = body.encode("utf-8")
        if bom:
            raw = b"\xef\xbb\xbf" + raw
        self.write_bytes(self.PAGE_PATH, raw)
        return raw

    def make_record(
        self,
        *,
        status="待处理",
        resolution=None,
        old_path=None,
        old_quote=None,
        old_location="P001",
        new_quote=None,
        evidence=None,
        conflict_type="结论矛盾",
        anchor=None,
        **overrides
    ):
        old_path = self.PAGE_PATH if old_path is None else old_path
        old_quote = self.OLD_QUOTE if old_quote is None else old_quote
        new_quote = self.NEW_QUOTE if new_quote is None else new_quote
        evidence = ["Z-017", "M-023"] if evidence is None else evidence
        anchor = {"kind": "person", "id": "张三"} if anchor is None else anchor
        new_side = {
            "path": self.NEW_PATH,
            "location": "结论",
            "quote": new_quote,
        }
        old_side = {
            "path": old_path,
            "location": old_location,
            "quote": old_quote,
        }
        key = conflict_store.make_key(anchor, "结论", old_side, new_side)
        record = {
            "id": conflict_store.make_conflict_id(
                PROJECT, conflict_type, key
            ),
            "key": key,
            "status": status,
            "type": conflict_type,
            "confidence": "须处理",
            "new_side": new_side,
            "old_side": old_side,
            "evidence": list(evidence),
            "discovered_at": "2026-12-15T10:30:00+08:00",
            "operation": {
                "kind": "register_docs",
                "label": "登记文档确认",
                "session_id": None,
            },
            "fingerprint": conflict_store.make_fingerprint(
                new_side, old_side
            ),
            "resolution": resolution,
        }
        record.update(overrides)
        return record

    def resolution(self, choice, date="2026-12-15", operator="张警官", note=""):
        return {
            "choice": choice,
            "date": date,
            "operator": operator,
            "note": note,
        }

    def write_conflict_file(self, records, project=PROJECT):
        data = {"version": 1, "project": project, "records": records}
        conflict_store.write_conflict_file(
            self.root, data, project=project
        )
        return data

    def conflicts_path(self):
        return self.rel(CONFLICTS_NAME)

    def read_conflicts(self):
        with io.open(self.conflicts_path(), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def read_bytes(self, relative):
        with open(self.rel(relative), "rb") as handle:
            return handle.read()

    def read_text(self, relative):
        return self.read_bytes(relative).decode("utf-8-sig")

    def snapshot(self):
        result = {}
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                relative = os.path.relpath(full, self.root).replace("\\", "/")
                with open(full, "rb") as handle:
                    result[relative] = handle.read()
        return result

    def run_cli(self, argv):
        conflicts = self._module()
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = conflicts.main(argv)
        raw = out.getvalue()
        return code, json.loads(raw), raw, err.getvalue()

    def run_resolve(
        self,
        record_ids=None,
        choice=None,
        all_pending=False,
        note=None,
        date=None,
        operator=None,
        page=None,
        dry_run=False,
        project=None,
        extra=None,
    ):
        argv = ["resolve", "--root", self.root]
        for record_id in record_ids or []:
            argv.extend(["--id", record_id])
        if all_pending:
            argv.append("--all-pending")
        if choice is not None:
            argv.extend(["--choice", choice])
        if note is not None:
            argv.extend(["--note", note])
        if date is not None:
            argv.extend(["--date", date])
        if operator is not None:
            argv.extend(["--operator", operator])
        if page is not None:
            argv.extend(["--page", page])
        if dry_run:
            argv.append("--dry-run")
        if project is not None:
            argv.extend(["--project", project])
        if extra:
            argv.extend(extra)
        return self.run_cli(argv)

    def assert_envelope(self, payload):
        self.assertEqual(set(payload.keys()), self.ENVELOPE_KEYS)
        self.assertIsInstance(payload["ok"], bool)
        self.assertIsInstance(payload["code"], str)
        self.assertIsInstance(payload["message"], str)
        self.assertIsInstance(payload["data"], dict)
        self.assertIsInstance(payload["warnings"], list)
        self.assertIsInstance(payload["errors"], list)

    def assert_failure(self, code, payload, expected_exit, expected_code):
        self.assert_envelope(payload)
        self.assertEqual(code, expected_exit)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], expected_code)
        self.assertTrue(
            payload["message"].startswith(self.FIXED_PREFIX), payload["message"]
        )
        self.assertEqual({}, payload["data"])

    def assert_resolved_data(
        self,
        payload,
        *,
        dry_run=False,
        changed=True,
        choice="以新为准",
        date="2026-12-15",
        operator="张警官",
        resolved=None,
        unchanged=None,
        log_appended=None,
        would_log=None,
        page_updated=None,
    ):
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["code"], "ok")
        self.assertEqual(payload["message"], "")
        self.assertEqual(payload["warnings"], [])
        self.assertEqual(payload["errors"], [])
        data = payload["data"]
        self.assertEqual(set(data.keys()), self.RESOLVE_DATA_KEYS)
        self.assertIs(data["dry_run"], dry_run)
        self.assertIs(data["changed"], changed)
        self.assertEqual(data["choice"], choice)
        self.assertEqual(data["date"], date)
        self.assertEqual(data["operator"], operator)
        self.assertEqual(data["resolved"], resolved or [])
        self.assertEqual(data["unchanged"], unchanged or [])
        expected_would_log = changed if would_log is None else would_log
        expected_log_appended = (
            (changed and not dry_run) if log_appended is None else log_appended
        )
        self.assertIs(data["log_appended"], expected_log_appended)
        self.assertIs(data["would_log"], expected_would_log)
        self.assertEqual(data["page_updated"], page_updated)
        return data

    def assert_no_journal(self):
        self.assertFalse(os.path.exists(self.rel(JOURNAL_NAME)))

    # ---------- ① 以新为准：同事务 / 页面更新 ----------

    def test_fr029_new_choice_updates_json_log_and_page_in_one_journal(self):
        record = self.make_record()
        self.write_conflict_file([record])
        old_page = self.default_page()
        old_log = b"# \xe6\x93\x8d\xe4\xbd\x9c\xe6\x97\xa5\xe5\xbf\x97\n\n## 2026-12-01 register_docs\n- \xe5\x8e\x86\xe5\x8f\xb2\n"
        self.write_bytes(LOG_NAME, old_log)
        conflicts = self._module()
        with mock.patch.object(
            journal, "commit", wraps=journal.commit
        ) as spy:
            code, payload, raw, _ = self.run_resolve(
                [record["id"]],
                "以新为准",
                note="依据 Z-017 排除",
                date="2026-12-15",
                operator="张警官",
            )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[{"id": record["id"], "status": "已处理", "changed": True}],
            page_updated=self.PAGE_PATH,
        )
        self.assertEqual(1, spy.call_count)
        entries = spy.call_args[0][2]
        self.assertEqual(
            [CONFLICTS_NAME, LOG_NAME, self.PAGE_PATH],
            [entry["path"] for entry in entries],
        )

        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["status"], "已处理")
        self.assertEqual(
            stored["resolution"],
            {
                "choice": "以新为准",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "依据 Z-017 排除",
            },
        )

        log_bytes = self.read_bytes(LOG_NAME)
        self.assertTrue(log_bytes.startswith(old_log))
        log_text = log_bytes.decode("utf-8")
        self.assertIn("## 2026-12-15 conflict resolve", log_text)
        self.assertIn(record["id"], log_text)
        self.assertIn("以新为准", log_text)
        self.assertIn(self.NEW_QUOTE, log_text)
        self.assertIn(self.OLD_QUOTE, log_text)
        self.assertIn("Z-017", log_text)
        self.assertIn("M-023", log_text)
        self.assertIn("张警官", log_text)
        self.assertIn("依据 Z-017 排除", log_text)

        page_text = self.read_text(self.PAGE_PATH)
        self.assertTrue(page_text.startswith(old_page.decode("utf-8")))
        self.assertIn("## 不同说法", page_text)
        self.assertIn("既有说法：待保留", page_text)
        self.assertIn(self.OLD_QUOTE, page_text)
        self.assertIn("%s#%s" % (self.PAGE_PATH, "P001"), page_text)
        self.assertIn("依据 Z-017 排除", page_text)
        self.assertIn("Z-017", page_text)
        self.assertIn("M-023", page_text)
        self.assertIn(record["id"], page_text)
        self.assertIn("已被取代（冲突 %s，2026-12-15）" % record["id"], page_text)
        self.assert_no_journal()
        self.assertEqual([], [
            name for name in os.listdir(self.root)
            if name.startswith(".") and "conflict" in name and name != CONFLICTS_NAME
        ])

    def test_fr029_page_section_inserted_before_pending_or_open_questions(self):
        for heading in ("## 待核实", "## 待解问题"):
            with self.subTest(heading=heading):
                if os.path.exists(self.conflicts_path()):
                    os.unlink(self.conflicts_path())
                if os.path.exists(self.rel(LOG_NAME)):
                    os.unlink(self.rel(LOG_NAME))
                record = self.make_record(
                    old_location="P001",
                    old_quote=self.OLD_QUOTE,
                )
                self.write_conflict_file([record])
                body = (
                    "---\n"
                    "type: entity\n"
                    "title: 张三\n"
                    "---\n"
                    "# 张三\n"
                    "## 简介\n"
                    "张三，P001。\n"
                    + heading
                    + "\n（待核内容保留）\n"
                )
                self.write_page(body)
                before = self.read_text(self.PAGE_PATH)
                code, payload, raw, _ = self.run_resolve(
                    [record["id"]],
                    "以新为准",
                    date="2026-12-15",
                    operator="张警官",
                )
                self.assertEqual(code, 0, raw)
                self.assert_resolved_data(
                    payload,
                    resolved=[
                        {"id": record["id"], "status": "已处理", "changed": True}
                    ],
                    page_updated=self.PAGE_PATH,
                )
                page_text = self.read_text(self.PAGE_PATH)
                self.assertIn("## 不同说法", page_text)
                self.assertLess(
                    page_text.index("## 不同说法"), page_text.index(heading)
                )
                self.assertIn(heading + "\n（待核内容保留）\n", page_text)
                prefix = before.split(heading)[0]
                self.assertTrue(page_text.startswith(prefix))
                self.assertIn("已被取代（冲突 %s，2026-12-15）" % record["id"], page_text)

    def test_fr029_page_section_appended_at_end_when_no_anchor_section(self):
        record = self.make_record()
        self.write_conflict_file([record])
        self.default_page(
            body="---\ntype: entity\ntitle: 张三\n---\n# 张三\n## 简介\n旧内容\n",
            include_section=False,
        )
        old = self.read_text(self.PAGE_PATH)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        page_text = self.read_text(self.PAGE_PATH)
        self.assertTrue(page_text.startswith(old))
        self.assertIn("## 不同说法", page_text)
        self.assertLess(page_text.index("## 简介"), page_text.index("## 不同说法"))
        self.assertIn("已被取代（冲突 %s，2026-12-15）" % record["id"], page_text)

    def test_fr029_explicit_page_overrides_default_and_normalizes_path(self):
        record = self.make_record(old_path="raw/原始材料.md", old_location="第3行")
        self.write_conflict_file([record])
        self.write_text("raw/原始材料.md", "原始材料，不可改\n")
        explicit = "wiki/entities/指定页.md"
        self.write_page(
            "---\ntype: entity\ntitle: 指定页\n---\n## 简介\n旧\n",
            relative=explicit,
        )
        raw_before = self.read_bytes("raw/原始材料.md")
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
            page="./" + explicit,
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=explicit,
        )
        self.assertEqual(raw_before, self.read_bytes("raw/原始材料.md"))
        self.assertIn("## 不同说法", self.read_text(explicit))
        self.assertFalse(os.path.exists(self.rel(self.PAGE_PATH)))

    def test_fr029_raw_old_side_or_missing_wiki_page_no_error_no_update(self):
        cases = [
            ("raw-old", "raw/原始材料.md", True),
            ("missing-wiki", "wiki/entities/不存在.md", False),
            ("non-wiki", "台账/人员台账.md", False),
        ]
        for name, old_path, create in cases:
            with self.subTest(name=name):
                if os.path.exists(self.conflicts_path()):
                    os.unlink(self.conflicts_path())
                if os.path.exists(self.rel(LOG_NAME)):
                    os.unlink(self.rel(LOG_NAME))
                record = self.make_record(old_path=old_path)
                self.write_conflict_file([record])
                raw_before = None
                if create:
                    self.write_text(old_path, "原始内容\n")
                    raw_before = self.read_bytes(old_path)
                code, payload, raw, _ = self.run_resolve(
                    [record["id"]],
                    "以新为准",
                    date="2026-12-15",
                    operator="张警官",
                )
                self.assertEqual(code, 0, raw)
                self.assert_resolved_data(
                    payload,
                    resolved=[
                        {
                            "id": record["id"],
                            "status": "已处理",
                            "changed": True,
                        }
                    ],
                    page_updated=None,
                )
                if raw_before is not None:
                    self.assertEqual(raw_before, self.read_bytes(old_path))
                if name in ("missing-wiki", "non-wiki"):
                    self.assertFalse(os.path.exists(self.rel(old_path)))

    def test_fr029_page_entry_sanitizes_multiline_note_and_quote(self):
        record = self.make_record(
            old_path=self.PAGE_PATH,
            old_quote="旧说法第一行\n## 伪造标题\n旧说法第三行",
        )
        self.write_conflict_file([record])
        self.default_page(include_section=False)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            note="备注第一行\n## 伪造标题二\r\n备注第二行",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        page_text = self.read_text(self.PAGE_PATH)
        self.assertEqual(1, page_text.count("\n## 不同说法"))
        self.assertNotIn("\n## 伪造标题", page_text)
        for fragment in (
            "旧说法第一行",
            "旧说法第三行",
            "备注第一行",
            "备注第二行",
            "已被取代（冲突 %s，2026-12-15）" % record["id"],
        ):
            self.assertIn(fragment, page_text)

    def test_fr029_page_uses_default_reason_and_preserves_managed_blocks(self):
        record = self.make_record(
            old_location="第2行", old_quote="旧结论 A"
        )
        self.write_conflict_file([record])
        body = (
            "---\n"
            "type: topic\n"
            "title: 反诈\n"
            "---\n"
            "## 来源\n"
            "<!-- AUTO:BEGIN source:a.md -->\n"
            "- 来源：[[sources/a.md]]\n"
            "## 块内伪标题\n"
            "<!-- AUTO:END source:a.md -->\n"
            "## 关键概念\n"
            "概念。\n"
            "## 待解问题\n"
            "待解问题。\n"
        )
        self.write_page(body)
        old_text = self.read_text(self.PAGE_PATH)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        page_text = self.read_text(self.PAGE_PATH)
        # 托管块哨兵与块内文字原样保留，且插入点不在块内。
        self.assertIn(
            "<!-- AUTO:BEGIN source:a.md -->\n"
            "- 来源：[[sources/a.md]]\n"
            "## 块内伪标题\n"
            "<!-- AUTO:END source:a.md -->\n",
            page_text,
        )
        from scripts.lib import blocks

        parsed = blocks.parse_blocks(page_text)
        self.assertEqual(["source:a.md"], [block.name for block in parsed])
        self.assertIn("为什么改了：以新为准", page_text)
        self.assertNotIn("依据 Z-017 排除", page_text)
        self.assertIn("已被取代（冲突 %s，2026-12-15）" % record["id"], page_text)
        self.assertLess(
            page_text.index("## 不同说法"), page_text.index("## 待解问题")
        )
        self.assertIn("## 待解问题\n待解问题。\n", page_text)
        prefix = old_text.split("## 待解问题")[0]
        self.assertTrue(page_text.startswith(prefix))

    def test_fr029_existing_conflict_entry_not_duplicated(self):
        record = self.make_record()
        self.write_conflict_file([record])
        body = (
            "---\ntype: entity\ntitle: 张三\n---\n"
            "## 不同说法\n"
            "- 已被取代（冲突 %s，2026-12-15）\n" % record["id"]
        )
        self.default_page(body=body)
        page_before = self.read_bytes(self.PAGE_PATH)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        self.assertEqual(page_before, self.read_bytes(self.PAGE_PATH))
        self.assertEqual(
            1, self.read_text(self.PAGE_PATH).count("已被取代")
        )
        self.assertEqual(self.read_conflicts()["records"][0]["status"], "已处理")
        self.assertTrue(os.path.exists(self.rel(LOG_NAME)))

    def test_fr029_batch_all_pending_appends_each_conflict_once_to_same_page(self):
        first = self.make_record(
            old_location="P001", old_quote="旧结论一"
        )
        second = self.make_record(
            old_location="P002", old_quote="旧结论二"
        )
        done = self.make_record(
            status="已处理",
            resolution=self.resolution("以旧为准"),
            old_location="P003",
            old_quote="旧结论三",
        )
        self.write_conflict_file([first, second, done])
        self.default_page(
            body="---\ntype: entity\ntitle: 张三\n---\n## 简介\n旧\n"
        )
        code, payload, raw, _ = self.run_resolve(
            all_pending=True,
            choice="以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        expected_ids = sorted([first["id"], second["id"]])
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record_id, "status": "已处理", "changed": True}
                for record_id in expected_ids
            ],
            unchanged=[],
            page_updated=self.PAGE_PATH,
        )
        records = {record["id"]: record for record in self.read_conflicts()["records"]}
        for record in (first, second):
            self.assertEqual(records[record["id"]]["status"], "已处理")
            self.assertEqual(
                records[record["id"]]["resolution"]["choice"], "以新为准"
            )
        self.assertEqual(records[done["id"]], done)
        page_text = self.read_text(self.PAGE_PATH)
        for record in (first, second):
            self.assertEqual(
                1,
                page_text.count("已被取代（冲突 %s，" % record["id"]),
            )
        log_text = self.read_text(LOG_NAME)
        for record in (first, second):
            self.assertIn(record["id"], log_text)
        self.assertNotIn(done["id"], log_text)

    def test_fr029_page_update_ignores_frontmatter_heading_comment(self):
        record = self.make_record(old_path=self.PAGE_PATH)
        self.write_conflict_file([record])
        page = (
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "## 待核实\n"
            "---\n"
            "# 张三\n"
            "## 简介\n"
            "正文\n"
        )
        self.write_page(page)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        updated_text = self.read_text(self.PAGE_PATH)
        self.assertTrue(
            updated_text.startswith(
                "---\ntype: entity\ntitle: 张三\n## 待核实\n---\n"
                "# 张三\n## 简介\n正文\n"
            )
        )
        self.assertLess(
            updated_text.index("正文"), updated_text.index("## 不同说法")
        )
        self.assertIn(
            "已被取代（冲突 %s，2026-12-15）" % record["id"], updated_text
        )

    def test_fr029_page_update_preserves_bom_crlf_and_frontmatter(self):
        record = self.make_record()
        self.write_conflict_file([record])
        old_raw = self.default_page(newline="\r\n", bom=True)
        old_text = old_raw.decode("utf-8-sig")
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        updated_raw = self.read_bytes(self.PAGE_PATH)
        self.assertTrue(updated_raw.startswith(b"\xef\xbb\xbf"))
        updated_text = updated_raw.decode("utf-8-sig")
        self.assertTrue(updated_text.startswith(old_text))
        self.assertNotIn("\n", updated_text.replace("\r\n", ""))
        self.assertIn("## 不同说法", updated_text)
        self.assertIn("已被取代（冲突 %s，2026-12-15）" % record["id"], updated_text)

    # ---------- ② 以旧为准 / ③ 暂存待核实：不定论 ----------

    def test_fr030_old_choice_updates_record_log_but_not_page_or_outputs(self):
        record = self.make_record()
        self.write_conflict_file([record])
        old_page = self.default_page()
        self.write_text(self.NEW_PATH, "新产物，保留\n")
        new_before = self.read_bytes(self.NEW_PATH)
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以旧为准",
            note="待澄清",
            date="2026-12-15",
            operator="张警官",
            page=self.PAGE_PATH,
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            choice="以旧为准",
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["status"], "已处理")
        self.assertEqual(stored["resolution"]["choice"], "以旧为准")
        self.assertEqual(old_page, self.read_bytes(self.PAGE_PATH))
        self.assertEqual(new_before, self.read_bytes(self.NEW_PATH))
        self.assertNotIn("## 不同说法", self.read_text(self.PAGE_PATH).split("## 简介")[1].split("## 关键信息")[0])
        self.assertTrue(os.path.exists(self.rel(LOG_NAME)))
        self.assertIn("以旧为准", self.read_text(LOG_NAME))
        self.assertIn(record["id"], self.read_text(LOG_NAME))

    def test_fr031_hold_choice_sets_waiting_and_repeat_is_idempotent(self):
        record = self.make_record()
        self.write_conflict_file([record])
        old_page = self.default_page()
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "暂存待核实",
            note="待补证",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            choice="暂存待核实",
            resolved=[
                {"id": record["id"], "status": "待核实", "changed": True}
            ],
            page_updated=None,
        )
        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["status"], "待核实")
        self.assertEqual(
            stored["resolution"],
            {
                "choice": "暂存待核实",
                "date": "2026-12-15",
                "operator": "张警官",
                "note": "待补证",
            },
        )
        self.assertEqual(old_page, self.read_bytes(self.PAGE_PATH))
        self.assertIn("暂存待核实", self.read_text(LOG_NAME))
        self.assertIn("待核实", self.read_text(LOG_NAME))

        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "暂存待核实",
            note="不应重复写",
            date="2026-12-16",
            operator="李警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            choice="暂存待核实",
            changed=False,
            date="2026-12-16",
            operator="李警官",
            resolved=[],
            unchanged=[record["id"]],
            log_appended=False,
            page_updated=None,
        )
        self.assertEqual(before, self.snapshot())
        self.assert_no_journal()

    def test_fr031_held_choice_can_later_be_resolved_new_and_update_page(self):
        record = self.make_record(
            status="待核实",
            resolution=self.resolution("暂存待核实", note="待补证"),
        )
        self.write_conflict_file([record])
        old_page = self.default_page(
            body="---\ntype: entity\ntitle: 张三\n---\n## 简介\n旧\n"
        )
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            note="新证据 Z-099",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=self.PAGE_PATH,
        )
        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["status"], "已处理")
        self.assertEqual(stored["resolution"]["choice"], "以新为准")
        self.assertEqual(stored["resolution"]["note"], "新证据 Z-099")
        page_text = self.read_text(self.PAGE_PATH)
        self.assertTrue(page_text.startswith(old_page.decode("utf-8")))
        self.assertIn("## 不同说法", page_text)
        self.assertIn("新证据 Z-099", page_text)

    def test_fr032_non_conflict_records_fingerprint_audit_without_touching_page(self):
        record = self.make_record()
        fingerprint = record["fingerprint"]
        self.write_conflict_file([record])
        old_page = self.default_page()
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "非冲突",
            note="误报",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            choice="非冲突",
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["status"], "已处理")
        self.assertEqual(stored["resolution"]["choice"], "非冲突")
        self.assertEqual(stored["fingerprint"], fingerprint)
        self.assertEqual(old_page, self.read_bytes(self.PAGE_PATH))
        log_text = self.read_text(LOG_NAME)
        self.assertIn("非冲突", log_text)
        self.assertIn(record["id"], log_text)
        self.assertEqual(1, len(self.read_conflicts()["records"]))

    # ---------- 幂等 / 批量 / 参数校验 ----------

    def test_fr033_same_choice_idempotent_and_different_choice_rejected(self):
        resolved = self.make_record(
            status="已处理",
            resolution=self.resolution("以新为准", note="已裁决"),
        )
        self.write_conflict_file([resolved])
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            [resolved["id"]],
            "以新为准",
            date="2026-12-16",
            operator="李警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            changed=False,
            date="2026-12-16",
            operator="李警官",
            resolved=[],
            unchanged=[resolved["id"]],
            log_appended=False,
            page_updated=None,
        )
        self.assertEqual(before, self.snapshot())
        self.assert_no_journal()

        code, payload, _, _ = self.run_resolve(
            [resolved["id"]],
            "以旧为准",
            date="2026-12-16",
            operator="李警官",
        )
        self.assert_failure(code, payload, 1, "conflict_already_resolved")
        self.assertEqual(before, self.snapshot())
        self.assert_no_journal()

    def test_fr033_batch_rejects_whole_batch_before_any_write(self):
        pending = self.make_record(
            old_location="P001", old_quote="旧结论一"
        )
        done = self.make_record(
            status="已处理",
            resolution=self.resolution("以旧为准"),
            old_location="P002",
            old_quote="旧结论二",
        )
        self.write_conflict_file([pending, done])
        self.write_page("---\ntype: entity\ntitle: 张三\n---\n## 简介\n旧\n")
        before = self.snapshot()
        code, payload, _, _ = self.run_resolve(
            [pending["id"], done["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assert_failure(code, payload, 1, "conflict_already_resolved")
        self.assertEqual(before, self.snapshot())

        code, payload, _, _ = self.run_resolve(
            [pending["id"], "cf-0000000000000000"],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assert_failure(code, payload, 1, "conflict_not_found")
        self.assertEqual(before, self.snapshot())

    def test_fr033_duplicate_ids_deduplicated_and_unchanged_mixed_batch(self):
        pending = self.make_record(
            old_location="P001", old_quote="旧结论一"
        )
        waiting = self.make_record(
            status="待核实",
            resolution=self.resolution("暂存待核实"),
            old_location="P002",
            old_quote="旧结论二",
        )
        self.write_conflict_file([pending, waiting])
        self.write_page("---\ntype: entity\ntitle: 张三\n---\n## 简介\n旧\n")
        code, payload, raw, _ = self.run_resolve(
            [pending["id"], pending["id"], waiting["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {
                    "id": pending["id"],
                    "status": "已处理",
                    "changed": True,
                },
                {
                    "id": waiting["id"],
                    "status": "已处理",
                    "changed": True,
                },
            ],
            page_updated=self.PAGE_PATH,
        )
        log_text = self.read_text(LOG_NAME)
        self.assertEqual(1, log_text.count(pending["id"]))
        self.assertEqual(1, log_text.count(waiting["id"]))

    def test_fr033_batch_choice_and_empty_pending_rules(self):
        pending = self.make_record()
        self.write_conflict_file([pending])
        before = self.snapshot()
        for choice in ("以旧为准", "暂存待核实", "非冲突"):
            with self.subTest(choice=choice):
                code, payload, _, _ = self.run_resolve(
                    all_pending=True,
                    choice=choice,
                    date="2026-12-15",
                    operator="张警官",
                )
                self.assert_failure(
                    code, payload, 1, "batch_choice_not_allowed"
                )
                self.assertEqual(before, self.snapshot())

        done = self.make_record(
            status="已处理",
            resolution=self.resolution("以新为准"),
        )
        self.write_conflict_file([done])
        before_done = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            all_pending=True,
            choice="以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            changed=False,
            resolved=[],
            unchanged=[],
            log_appended=False,
            page_updated=None,
        )
        self.assertEqual(before_done, self.snapshot())

    def test_fr034_argument_errors_exit_2_zero_write(self):
        record = self.make_record()
        self.write_conflict_file([record])
        before = self.snapshot()
        cases = [
            ("no-selector", [], "invalid_arguments"),
            ("both-selectors", [record["id"]], "invalid_arguments"),
            ("blank-id", ["   "], "invalid_arguments"),
            ("bad-date", [record["id"]], "invalid_arguments"),
        ]
        for name, ids, expected_code in cases:
            with self.subTest(name=name):
                extra = []
                kwargs = {}
                if name == "both-selectors":
                    kwargs["all_pending"] = True
                if name == "bad-date":
                    kwargs["date"] = "2026-13-40"
                code, payload, _, _ = self.run_resolve(
                    ids,
                    "以新为准",
                    date=kwargs.get("date", "2026-12-15"),
                    operator="张警官",
                    extra=extra,
                    **{
                        key: value
                        for key, value in kwargs.items()
                        if key != "date"
                    }
                )
                self.assert_failure(code, payload, 2, expected_code)
                self.assertEqual(before, self.snapshot())

        code, payload, _, _ = self.run_cli(
            ["resolve", "--root", self.root, "--id", record["id"]]
        )
        self.assert_failure(code, payload, 2, "invalid_arguments")
        self.assertEqual(before, self.snapshot())

    def test_fr034_business_validation_errors_exit_1_zero_write(self):
        record = self.make_record()
        self.write_conflict_file([record])
        before = self.snapshot()
        code, payload, _, _ = self.run_resolve(
            [record["id"]], "未知选项", date="2026-12-15", operator="张警官"
        )
        self.assert_failure(code, payload, 1, "invalid_choice")
        self.assertEqual(before, self.snapshot())

        code, payload, _, _ = self.run_resolve(
            ["cf-0000000000000000"],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assert_failure(code, payload, 1, "conflict_not_found")
        self.assertEqual(before, self.snapshot())

        code, payload, _, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
            project="other-project",
        )
        self.assert_failure(code, payload, 1, "project_mismatch")
        self.assertEqual(before, self.snapshot())

        missing_root = os.path.join(self.tmp.name, "missing-root")
        code, payload, _, _ = self.run_cli(
            [
                "resolve",
                "--root",
                missing_root,
                "--id",
                record["id"],
                "--choice",
                "以新为准",
                "--operator",
                "张警官",
                "--date",
                "2026-12-15",
            ]
        )
        self.assert_failure(code, payload, 2, "invalid_root")

    def test_fr034_missing_and_corrupted_conflict_file_zero_write(self):
        missing_root = self.root
        record_id = "cf-0000000000000000"
        before = self.snapshot()
        for dry_run in (False, True):
            with self.subTest(dry_run=dry_run):
                code, payload, _, _ = self.run_resolve(
                    [record_id],
                    "以新为准",
                    date="2026-12-15",
                    operator="张警官",
                    dry_run=dry_run,
                )
                self.assert_failure(code, payload, 1, "conflicts_not_found")
                self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.rel(LOG_NAME)))
        self.assertFalse(os.path.exists(self.rel(self.PAGE_PATH)))

        self.write_bytes(CONFLICTS_NAME, b"{not-json")
        before_corrupt = self.snapshot()
        code, payload, _, _ = self.run_resolve(
            [record_id], "以新为准", date="2026-12-15", operator="张警官"
        )
        self.assert_failure(code, payload, 1, "conflicts_corrupted")
        self.assertEqual(before_corrupt, self.snapshot())

    def test_fr034_explicit_page_invalid_maps_to_page_invalid_exit_1_zero_write(self):
        record = self.make_record(old_path="台账/人员台账.md")
        self.write_conflict_file([record])
        self.write_page("---\ntitle: 张三\n---\n## 简介\n旧\n")
        self.write_text("skills/其他.md", "非 wiki 页\n")
        self.write_text("wiki/entities/张三.txt", "非 md\n")
        self.write_text("raw/越界.md", "raw\n")
        os.makedirs(self.rel("wiki/entities/目录.md"), exist_ok=True)
        invalid_pages = [
            "skills/其他.md",
            "wiki/entities/不存在.md",
            "wiki/entities",
            "wiki/entities/张三.txt",
            "wiki/entities/目录.md",
            "wiki/../raw/越界.md",
            "wiki\\entities\\张三.md",
            "/wiki/entities/张三.md",
            "wiki/entities/张\x00三.md",
        ]
        for page in invalid_pages:
            with self.subTest(page=page):
                before = self.snapshot()
                code, payload, _, _ = self.run_resolve(
                    [record["id"]],
                    "以新为准",
                    date="2026-12-15",
                    operator="张警官",
                    page=page,
                )
                self.assert_failure(code, payload, 1, "page_invalid")
                self.assertEqual(before, self.snapshot())
        self.assert_no_journal()

    def test_fr034_explicit_page_value_error_and_nul_map_page_invalid_zero_write(self):
        record = self.make_record(old_path="台账/人员台账.md")
        self.write_conflict_file([record])
        self.write_page("---\ntitle: 张三\n---\n## 简介\n旧\n")
        conflicts = self._module()
        original_resolve_within = conflicts.fsops.resolve_within

        def fail_on_page_root(root, path):
            if path == self.PAGE_PATH:
                raise ValueError("embedded null byte")
            return original_resolve_within(root, path)

        with mock.patch.object(
            conflicts.fsops,
            "resolve_within",
            side_effect=fail_on_page_root,
        ):
            before = self.snapshot()
            code, payload, _, _ = self.run_resolve(
                [record["id"]],
                "以新为准",
                date="2026-12-15",
                operator="张警官",
                page=self.PAGE_PATH,
            )
            self.assert_failure(code, payload, 1, "page_invalid")
            self.assertEqual(before, self.snapshot())

        def reject_nul_path(root, path):
            if "\x00" in path:
                raise AssertionError("NUL 应在解析前拒绝")
            return original_resolve_within(root, path)

        with mock.patch.object(
            conflicts.fsops,
            "resolve_within",
            side_effect=reject_nul_path,
        ):
            before = self.snapshot()
            code, payload, _, _ = self.run_resolve(
                [record["id"]],
                "以新为准",
                date="2026-12-15",
                operator="张警官",
                page="wiki/entities/张\x00三.md",
            )
            self.assert_failure(code, payload, 1, "page_invalid")
            self.assertEqual(before, self.snapshot())
        self.assert_no_journal()

    def test_fr034_invalid_managed_block_on_page_rejected_zero_write(self):
        record = self.make_record(old_path="台账/人员台账.md")
        self.write_conflict_file([record])
        self.write_page(
            "---\ntitle: 张三\n---\n"
            "## 来源\n"
            "<!-- AUTO:BEGIN source:a.md -->\n"
            "- 来源\n"
        )
        before = self.snapshot()
        code, payload, _, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
            page=self.PAGE_PATH,
        )
        self.assert_failure(code, payload, 1, "page_invalid")
        self.assertEqual(before, self.snapshot())

    # ---------- dry-run / 日志 / 默认值 / 回滚 ----------

    def test_fr034_dry_run_computes_outputs_and_zero_write(self):
        record = self.make_record()
        self.write_conflict_file([record])
        self.default_page()
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            note="预演",
            date="2026-12-15",
            operator="张警官",
            dry_run=True,
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            dry_run=True,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            log_appended=False,
            would_log=True,
            page_updated=self.PAGE_PATH,
        )
        self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.rel(LOG_NAME)))
        self.assert_no_journal()

    def test_fr034_log_created_with_header_and_control_chars_sanitized(self):
        record = self.make_record(
            old_path="raw/原始材料.md",
            old_location="第2行",
            old_quote="旧结论\n第二行",
            evidence=["Z-017", "M-023"],
        )
        self.write_conflict_file([record])
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            note="备注第一行\n## 伪造标题\r\n备注第二行",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        log_text = self.read_text(LOG_NAME)
        self.assertTrue(log_text.startswith("# 操作日志\n"))
        self.assertEqual(1, log_text.count("## 2026-12-15 conflict resolve"))
        self.assertEqual(0, log_text.count("\n## 伪造标题"))
        self.assertIn("备注第一行", log_text)
        self.assertIn("备注第二行", log_text)
        self.assertIn(record["id"], log_text)
        self.assertIn("以新为准", log_text)
        self.assertIn("张警官", log_text)
        self.assertIn("Z-017", log_text)

    def test_fr034_default_date_operator_and_empty_note(self):
        record = self.make_record(old_path="raw/原始材料.md")
        self.write_conflict_file([record])
        import datetime

        expected_date = datetime.date.today().isoformat()
        with mock.patch.dict(
            os.environ, {"OPENHIVE_OPERATOR": "李警官"}, clear=False
        ):
            code, payload, raw, _ = self.run_resolve(
                [record["id"]], "以新为准"
            )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            date=expected_date,
            operator="李警官",
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        stored = self.read_conflicts()["records"][0]
        self.assertEqual(stored["resolution"]["date"], expected_date)
        self.assertEqual(stored["resolution"]["operator"], "李警官")
        self.assertEqual(stored["resolution"]["note"], "")

    def test_fr034_commit_failure_rolls_back_json_log_page_and_exits_4(self):
        record = self.make_record()
        self.write_conflict_file([record])
        old_page = self.default_page().decode("utf-8")
        old_log = b"# \xe6\x93\x8d\xe4\xbd\x9c\xe6\x97\xa5\xe5\xbf\x97\n"
        self.write_bytes(LOG_NAME, old_log)
        old_json = self.read_bytes(CONFLICTS_NAME)

        for fail_on in (2, 3):
            with self.subTest(fail_on=fail_on):
                calls = []

                def flaky_apply(root, entry):
                    calls.append(entry["path"])
                    if len(calls) == fail_on:
                        raise RuntimeError("injected resolve failure")
                    return real_apply(root, entry)

                real_apply = journal._apply_entry
                with mock.patch.object(
                    journal, "_apply_entry", side_effect=flaky_apply
                ):
                    code, payload, _, _ = self.run_resolve(
                        [record["id"]],
                        "以新为准",
                        note="提交失败",
                        date="2026-12-15",
                        operator="张警官",
                    )
                self.assert_failure(code, payload, 4, "commit_failed")
                self.assertIn("injected resolve failure", payload["message"])
                self.assertEqual(old_json, self.read_bytes(CONFLICTS_NAME))
                self.assertEqual(old_log, self.read_bytes(LOG_NAME))
                self.assertEqual(old_page, self.read_text(self.PAGE_PATH))
                self.assert_no_journal()

    def test_fr034_journal_error_mapping_exit_4_zero_write(self):
        record = self.make_record()
        self.write_conflict_file([record])
        self.write_page("---\ntitle: 张三\n---\n## 简介\n旧\n")
        before = self.snapshot()
        conflicts = self._module()
        for error in (
            journal.JournalError("journal_unrecoverable", "回滚失败"),
            journal.JournalError("journal_too_large", "journal 超限"),
        ):
            with self.subTest(code=error.code):
                with mock.patch.object(
                    conflict_store,
                    "commit_conflict_with_log",
                    side_effect=error,
                ):
                    code, payload, _, _ = self.run_resolve(
                        [record["id"]],
                        "以新为准",
                        date="2026-12-15",
                        operator="张警官",
                        page=self.PAGE_PATH,
                    )
                self.assert_failure(code, payload, 4, "commit_failed")
                self.assertEqual(before, self.snapshot())
                self.assert_no_journal()

    def test_fr034_resolve_recovers_prepared_journal_before_reading_broken_json(self):
        record = self.make_record()
        self.write_conflict_file([record])
        broken = b"{broken-json"
        entry = journal.write_entry(self.root, CONFLICTS_NAME, broken)
        journal.prepare(self.root, "conflict resolve", [entry])
        # 模拟崩溃前 journal 已应用到盘上的中间态：.conflicts.json 变成坏 JSON。
        self.write_bytes(CONFLICTS_NAME, broken)
        self.assertTrue(os.path.exists(self.rel(JOURNAL_NAME)))
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            note="恢复后裁决",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        records = self.read_conflicts()["records"]
        self.assertEqual(records[0]["status"], "已处理")
        self.assertEqual(records[0]["resolution"]["note"], "恢复后裁决")
        log_text = self.read_text(LOG_NAME)
        self.assertIn(record["id"], log_text)
        self.assertIn("恢复后裁决", log_text)
        self.assert_no_journal()

    def test_fr034_resolve_recovers_half_applied_journal_and_completes_log_transaction(self):
        record = self.make_record()
        resolved_record = self.make_record(
            status="已处理",
            resolution=self.resolution("以新为准"),
        )
        self.write_conflict_file([record])
        resolved_json = conflict_store.render_conflict_json(
            {
                "version": 1,
                "project": PROJECT,
                "records": [resolved_record],
            }
        ).encode("utf-8")
        json_entry = journal.write_entry(
            self.root, CONFLICTS_NAME, resolved_json
        )
        log_entry = journal.write_entry(self.root, LOG_NAME, b"# half\n")
        journal.prepare(
            self.root, "conflict resolve", [json_entry, log_entry]
        )
        # 模拟 prepared 事务已应用 json 写、尚未应用 log 写后进程中断。
        self.write_bytes(CONFLICTS_NAME, resolved_json)
        self.assertFalse(os.path.exists(self.rel(LOG_NAME)))
        self.assertTrue(os.path.exists(self.rel(JOURNAL_NAME)))
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        records = self.read_conflicts()["records"]
        self.assertEqual(records[0]["status"], "已处理")
        log_text = self.read_text(LOG_NAME)
        self.assertEqual(
            1, log_text.count("## 2026-12-15 conflict resolve")
        )
        self.assertIn(record["id"], log_text)
        self.assertIn("以新为准", log_text)
        self.assertNotIn("# half", log_text)
        self.assert_no_journal()

    def test_fr034_resolve_dry_run_does_not_touch_residual_journal(self):
        record = self.make_record()
        resolved_record = self.make_record(
            status="已处理",
            resolution=self.resolution("以新为准"),
        )
        self.write_conflict_file([record])
        resolved_json = conflict_store.render_conflict_json(
            {
                "version": 1,
                "project": PROJECT,
                "records": [resolved_record],
            }
        ).encode("utf-8")
        json_entry = journal.write_entry(
            self.root, CONFLICTS_NAME, resolved_json
        )
        log_entry = journal.write_entry(self.root, LOG_NAME, b"# half\n")
        journal.prepare(
            self.root, "conflict resolve", [json_entry, log_entry]
        )
        journal_before = self.read_bytes(JOURNAL_NAME)
        before = self.snapshot()
        code, payload, raw, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
            dry_run=True,
        )
        self.assertEqual(code, 0, raw)
        self.assert_resolved_data(
            payload,
            dry_run=True,
            resolved=[
                {"id": record["id"], "status": "已处理", "changed": True}
            ],
            page_updated=None,
        )
        self.assertTrue(os.path.exists(self.rel(JOURNAL_NAME)))
        self.assertEqual(journal_before, self.read_bytes(JOURNAL_NAME))
        self.assertEqual(before, self.snapshot())

    def test_fr034_resolve_recover_journal_errors_map_commit_failed_exit_4(self):
        record = self.make_record()
        self.write_conflict_file([record])
        before = self.snapshot()
        for error in (
            journal.JournalError("journal_unrecoverable", "回滚失败"),
            OSError("注入恢复失败"),
        ):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(
                    conflict_store,
                    "recover_journal",
                    side_effect=error,
                ):
                    code, payload, _, _ = self.run_resolve(
                        [record["id"]],
                        "以新为准",
                        date="2026-12-15",
                        operator="张警官",
                    )
                self.assert_failure(code, payload, 4, "commit_failed")
                self.assertEqual(before, self.snapshot())
                self.assert_no_journal()

    def test_fr034_resolve_malformed_residual_journal_before_read_maps_commit_failed_exit_4(self):
        record = self.make_record(
            status="已处理",
            resolution=self.resolution("以新为准"),
        )
        self.write_conflict_file([record])
        self.write_bytes(JOURNAL_NAME, b"{not-json")
        before = self.snapshot()
        code, payload, _, _ = self.run_resolve(
            [record["id"]],
            "以新为准",
            date="2026-12-15",
            operator="张警官",
        )
        self.assert_failure(code, payload, 4, "commit_failed")
        self.assertEqual(before, self.snapshot())
        self.assertFalse(os.path.exists(self.rel(LOG_NAME)))

    def test_fr034_resolve_help_is_json_envelope(self):
        code, payload, raw, _ = self.run_cli(["resolve", "--help"])
        self.assertEqual(code, 0)
        self.assert_envelope(payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["code"], "ok")
        self.assertIn("usage", payload["data"]["help"])
        self.assertIn("resolve", payload["data"]["help"])
        for option in ("--all-pending", "--choice", "--page", "--dry-run"):
            self.assertIn(option, payload["data"]["help"])
        self.assertTrue(raw.lstrip().startswith("{"))


class KbConflictDocsTemplatesQueryTest(unittest.TestCase):
    """feat 026，T012：KB 文档步骤、模板「不同说法」与查询验证夹具。

    覆盖 FR-010～FR-013、FR-029～FR-033、FR-042～FR-044、FR-049：节点文档
    只在既有标题内补步骤、source/topic 模板补「不同说法」且 create_page 既有
    sections 输入可写入、查询与写作补回答纪律；真实运行 catalog_query 命中
    摘要/主题页并读出旧说法/原因/依据，②/③不写成定论。
    """

    PROJECT = "case-2026-001"
    SKILL_DIR = os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    )
    REFERENCES_DIR = os.path.join(SKILL_DIR, "references")
    SOURCE_TITLE = "人员研判摘要"
    RAW_PATH = "raw/documents/研判/人员研判.md"
    SOURCE_PAGE = "wiki/sources/2026-12-15-人员研判摘要.md"
    TOPIC_PAGE = "wiki/topics/张三.md"
    OLD_QUOTE = "P001 张三曾被列为嫌疑人（2026-12-01 研判）"
    NEW_QUOTE = "张三（P001）不涉案"
    REASON = "经复核不在场证明成立，排除嫌疑"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-t012-")
        self.addCleanup(self.tmp.cleanup)
        self._root_counter = 0

    # ---------- helpers ----------

    def _skill_text(self, relative):
        with io.open(
            os.path.join(self.SKILL_DIR, *relative.split("/")),
            "r",
            encoding="utf-8",
        ) as handle:
            return handle.read()

    def _prose_headings(self, text):
        headings = []
        in_fence = False
        for line in text.splitlines():
            if line.startswith("```"):
                in_fence = not in_fence
                continue
            if not in_fence and re.match(r"^#{1,6} .+$", line):
                headings.append(line)
        return headings

    def _h2(self, text):
        return re.findall(r"^## (.+)$", text, re.MULTILINE)

    def _new_root(self):
        self._root_counter += 1
        root = os.path.join(
            os.path.realpath(self.tmp.name),
            "root-%d" % self._root_counter,
            self.PROJECT,
        )
        os.makedirs(root)
        self._write(
            root,
            ".kb-schema.md",
            "# 知识库配置\n\n```json\n"
            '{"kb_schema_version": 1, "limits": {}}\n'
            "```\n\n## 别名表\n\n| 别名 | 规范名 |\n|---|---|\n",
        )
        self._write(root, self.RAW_PATH, "研判原文：张三曾被列为嫌疑人。\n")
        return root

    def _write(self, root, relative, text):
        path = os.path.join(root, *relative.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def _write_raw(self, root):
        content = "研判原文：张三曾被列为嫌疑人。\n".encode("utf-8")
        path = os.path.join(root, *self.RAW_PATH.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(content)
        return hashlib.sha256(content).hexdigest()

    def _write_ledger(self, root, rows):
        defaults = {
            "标题": self.SOURCE_TITLE,
            "类型": "方案",
            "来源": "上级下发",
            "日期": "2026-12-15",
            "文号": "",
            "发文机关": "",
            "业务条线/警种": "",
            "密级": "未标注",
            "状态": "归档",
            "存放位置": "raw",
            "原文路径": self.RAW_PATH,
            "正文路径": "",
            "摘要页": "",
            "消化状态": "已登记",
            "登记时间": "2026-12-15T09:00:00+08:00",
            "更新时间": "2026-12-15T09:00:00+08:00",
        }
        lines = ["\t".join(constants.LEDGER_COLUMNS)]
        for row in rows:
            merged = dict(defaults)
            merged.update(row)
            lines.append(
                "\t".join(str(merged[column]) for column in constants.LEDGER_COLUMNS)
            )
        self._write(root, "台账.tsv", "\n".join(lines) + "\n")

    def _run_module(self, module_name, argv):
        import importlib

        module = importlib.import_module(module_name)
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = module.main(argv)
        raw = out.getvalue()
        return code, (json.loads(raw) if raw.strip() else None), raw

    def _source_sections(self, different="（尚无不同说法）"):
        return {
            "基本信息": "日期：2026-12-15",
            "核心观点": "- " + self.OLD_QUOTE,
            "关键概念": "- 张三",
            "关联": "无",
            "原文摘录": "> " + self.OLD_QUOTE,
            "不同说法": different,
            "待核实": "无",
        }

    def _create_source_page(self, root, different="（尚无不同说法）"):
        sha = self._write_raw(root)
        self._write_ledger(root, [{}])
        payload = {
            "title": self.SOURCE_TITLE,
            "source_path": self.RAW_PATH,
            "source_sha256": sha,
            "confidence": "EXTRACTED",
            "sections": self._source_sections(different),
        }
        input_path = os.path.join(root, "source-page.json")
        with io.open(input_path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        code, envelope, raw = self._run_module(
            "scripts.create_page",
            ["--root", root, "--kind", "source", "--input", input_path],
        )
        self.assertEqual(0, code, raw)
        self.assertTrue(envelope["ok"], envelope)
        return envelope["data"]["path"]

    def _make_record(self, page_path, *, operation_kind="create_page", old_quote=None):
        old_side = {
            "path": page_path,
            "location": "核心观点",
            "quote": self.OLD_QUOTE if old_quote is None else old_quote,
        }
        new_side = {
            "path": "研判/结论.md",
            "location": "结论",
            "quote": self.NEW_QUOTE,
        }
        anchor = {"kind": "person", "id": "P001"}
        key = conflict_store.make_key(anchor, "结论", old_side, new_side)
        return {
            "id": conflict_store.make_conflict_id(self.PROJECT, "结论矛盾", key),
            "key": key,
            "status": "待处理",
            "type": "结论矛盾",
            "confidence": "须处理",
            "new_side": new_side,
            "old_side": old_side,
            "evidence": ["Z-017", "M-023"],
            "discovered_at": "2026-12-15T10:30:00+08:00",
            "operation": {
                "kind": operation_kind,
                "label": "编译确认",
                "session_id": None,
            },
            "fingerprint": conflict_store.make_fingerprint(new_side, old_side),
            "resolution": None,
        }

    def _write_conflict_file(self, root, records):
        data = {"version": 1, "project": self.PROJECT, "records": records}
        conflict_store.write_conflict_file(root, data, project=self.PROJECT)

    def _query(self, root, keyword):
        return self._run_module(
            "scripts.catalog_query",
            ["--root", root, "--keyword", keyword],
        )

    def _read(self, root, relative):
        with io.open(
            os.path.join(root, *relative.split("/")), "r", encoding="utf-8"
        ) as handle:
            return handle.read()

    def _section_body(self, text, heading):
        heading_line = "## " + heading
        self.assertIn(heading_line, text)
        body = []
        for line in text.split(heading_line, 1)[1].splitlines()[1:]:
            if line.startswith("## "):
                break
            body.append(line)
        return "\n".join(body)

    # ---------- 文档 / 模板约束 ----------

    def test_fr010_kb_docs_add_conflict_steps_without_new_headings_or_references(self):
        self.assertEqual(
            {
                "体检.md",
                "发布与回滚.md",
                "存资料.md",
                "安全与边界.md",
                "建库.md",
                "归档与删除.md",
                "整理.md",
                "查询与写作.md",
                "汇编与结晶.md",
                "目录与台账.md",
            },
            set(os.listdir(self.REFERENCES_DIR)),
        )

        skill_text = self._skill_text("SKILL.md")
        self.assertEqual(
            [
                "# 个人业务知识库",
                "## 何时使用",
                "## 技能目录与脚本调用",
                "## 按需加载的规则文件",
                "## 硬边界",
            ],
            self._prose_headings(skill_text),
        )
        use_section = skill_text.split("## 何时使用", 1)[1].split("## ", 1)[0]
        self.assertTrue(
            any(
                "存资料" in line
                and "conflicts.py" in line
                and "register_docs" in line
                for line in use_section.splitlines()
            ),
            use_section,
        )
        self.assertTrue(
            any(
                "整理" in line
                and "conflicts.py" in line
                and "create_page" in line
                for line in use_section.splitlines()
            ),
            use_section,
        )

        store_text = self._skill_text("references/存资料.md")
        self.assertEqual(
            [
                "# 存资料",
                "## 批量登记",
                "## 去重规则（FR-013）",
                "## 元数据（不编造）",
                "## 缓存",
                "## 抽正文的 `--max-chars` 注意事项",
            ],
            self._prose_headings(store_text),
        )
        for token in (
            "scripts/conflicts.py check",
            "--operation register_docs",
            "--judgments",
            "resolve",
            "以新为准",
            "以旧为准",
            "暂存待核实",
            "非冲突",
            "已比对：与知识库无冲突（比对 N 个对象）",
            "本次未完成冲突比对",
        ):
            with self.subTest(file="存资料.md", token=token):
                self.assertIn(token, store_text)

        compile_text = self._skill_text("references/整理.md")
        self.assertEqual(
            [
                "# 整理",
                "## 1. 前置",
                "### 分析结果 JSON（`validate_step1.py` 的输入，不是 `source-page.json`）",
                "## 2. 建摘要页",
                "## 3. 命名",
                "## 4. 主题页 / 实体页的合并",
                "## 5. 常见退出码",
                "## 6. 自检",
            ],
            self._prose_headings(compile_text),
        )
        for token in (
            "scripts/conflicts.py check",
            "--operation create_page",
            "--judgments",
            "resolve",
            "不同说法",
            "sections",
            "以新为准",
            "以旧为准",
            "暂存待核实",
            "待核实",
            "待解问题",
            "不写入定论性",
            "已比对：与知识库无冲突（比对 N 个对象）",
            "本次未完成冲突比对",
            "基本信息 / 核心观点 / 关键概念 / 关联 / 原文摘录 / 不同说法 / 待核实",
        ):
            with self.subTest(file="整理.md", token=token):
                self.assertIn(token, compile_text)
        for name, text in (("存资料.md", store_text), ("整理.md", compile_text)):
            for token in (
                "零候选",
                "仅有硬冲突",
                '{"judgments": []}',
                "进入判定期",
            ):
                with self.subTest(file=name, judged_token=token):
                    self.assertIn(token, text)
            with self.subTest(file=name, order="receipt_after_judged"):
                self.assertGreater(
                    text.index("已比对：与知识库无冲突（比对 N 个对象）"),
                    text.index("进入判定期"),
                )
        compile_check_step = compile_text.split("1. 新侧取", 1)[1].split(
            "\n2. ", 1
        )[0]
        self.assertNotIn("已比对：与知识库无冲突", compile_check_step)
        self.assertTrue(
            any(
                "`topic` 必填" in line and "不同说法" in line
                for line in compile_text.splitlines()
            ),
            compile_text,
        )

        query_text = self._skill_text("references/查询与写作.md")
        self.assertEqual(
            [
                "# 查询与写作",
                "## 1. 一次查询",
                "## 2. 过滤条件",
                "## 3. 别名",
                "## 4. 排序、截断与确定性",
                "## 5. 四种模式",
                "## 6. 回答纪律（FR-022～FR-026）",
            ],
            self._prose_headings(query_text),
        )
        discipline = query_text.split("## 6. 回答纪律", 1)[1]
        for token in (
            "不同说法",
            "之前的说法",
            "为什么改了",
            "依据编号",
            "已被取代",
            "待核实",
            "不得写成定论",
        ):
            with self.subTest(file="查询与写作.md", token=token):
                self.assertIn(token, discipline)

    def test_fr042_source_and_topic_templates_add_different_statements_section(self):
        source_text = self._skill_text("assets/source-page.template.md")
        topic_text = self._skill_text("assets/topic-page.template.md")
        self.assertEqual(
            [
                "基本信息",
                "核心观点",
                "关键概念",
                "关联",
                "原文摘录",
                "不同说法",
                "待核实",
            ],
            self._h2(source_text),
        )
        self.assertEqual(
            ["核心观点", "来源", "关键概念", "不同说法", "待解问题"],
            self._h2(topic_text),
        )
        for name, text in (
            ("source-page.template.md", source_text),
            ("topic-page.template.md", topic_text),
        ):
            with self.subTest(template=name):
                self.assertIn("## 不同说法", text)
                section = text.split("## 不同说法", 1)[1]
                for token in ("之前的说法", "为什么改了", "依据", "已被取代"):
                    self.assertIn(token, section)

    def test_fr042_create_page_sections_can_write_different_statements(self):
        root = self._new_root()
        different = (
            "- 之前的说法：「张三曾被列为嫌疑人」\n"
            "- 为什么改了：经复核不在场证明成立\n"
            "- 依据：M-023\n"
            "- 已被取代（冲突 cf-demo，2026-12-15）"
        )
        source_path = self._create_source_page(root, different)
        self.assertEqual(self.SOURCE_PAGE, source_path)
        source_page = self._read(root, source_path)
        self.assertIn("## 不同说法", source_page)
        self.assertIn("为什么改了：经复核不在场证明成立", source_page)
        self.assertIn("依据：M-023", source_page)
        self.assertEqual(
            [
                "基本信息",
                "核心观点",
                "关键概念",
                "关联",
                "原文摘录",
                "不同说法",
                "待核实",
            ],
            self._h2(source_page),
        )

        topic_payload = {
            "title": "张三",
            "confidence": "EXTRACTED",
            "sources": [],
            "sections": {
                "核心观点": "多份材料对张三是否涉案存在前后变化。",
                "来源": "",
                "关键概念": "- 张三",
                "不同说法": different,
                "待解问题": "无",
            },
        }
        topic_input = os.path.join(root, "topic.json")
        with io.open(topic_input, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(topic_payload, handle, ensure_ascii=False)
        code, envelope, raw = self._run_module(
            "scripts.create_page",
            ["--root", root, "--kind", "topic", "--input", topic_input],
        )
        self.assertEqual(0, code, raw)
        self.assertTrue(envelope["ok"], envelope)
        self.assertEqual(self.TOPIC_PAGE, envelope["data"]["path"])
        topic_page = self._read(root, self.TOPIC_PAGE)
        self.assertIn("## 不同说法", topic_page)
        self.assertIn("为什么改了：经复核不在场证明成立", topic_page)
        self.assertEqual(
            ["核心观点", "来源", "关键概念", "不同说法", "待解问题"],
            self._h2(topic_page),
        )

    # ---------- 查询夹具 ----------

    def test_fr044_catalog_query_hits_summary_page_evolution_after_resolve_new(self):
        root = self._new_root()
        page_path = self._create_source_page(root)
        record = self._make_record(page_path)
        self._write_conflict_file(root, [record])

        code, resolved, raw = self._run_module(
            "scripts.conflicts",
            [
                "resolve",
                "--root",
                root,
                "--id",
                record["id"],
                "--choice",
                "以新为准",
                "--note",
                self.REASON,
                "--date",
                "2026-12-15",
                "--operator",
                "张警官",
            ],
        )
        self.assertEqual(0, code, raw)
        self.assertTrue(resolved["ok"], resolved)
        self.assertEqual(page_path, resolved["data"]["page_updated"])

        code, queried, raw = self._query(root, "张三")
        self.assertEqual(0, code, raw)
        self.assertTrue(queried["ok"], queried)
        self.assertEqual(1, queried["data"]["total"], queried)
        match = queried["data"]["matches"][0]
        self.assertEqual(page_path, match["digest_page"])
        self.assertIn("摘要页", match["matched_in"])
        self.assertIn("嫌疑人", match["excerpt"])

        page_text = self._read(root, page_path)
        different = self._section_body(page_text, "不同说法")
        for token in (
            "之前的说法",
            self.OLD_QUOTE,
            "为什么改了",
            self.REASON,
            "依据",
            "Z-017",
            "M-023",
            record["id"],
            "已被取代",
        ):
            with self.subTest(page="summary", token=token):
                self.assertIn(token, different)

    def test_fr044_catalog_query_hits_topic_page_different_statements(self):
        root = self._new_root()
        different = (
            "- 之前的说法：「张三曾被列为嫌疑人」\n"
            "- 为什么改了：经复核不在场证明成立，排除嫌疑\n"
            "- 依据：M-023\n"
            "- 已被取代（冲突 cf-demo，2026-12-15）"
        )
        topic_payload = {
            "title": "张三",
            "confidence": "EXTRACTED",
            "sources": [],
            "sections": {
                "核心观点": "多份材料对张三是否涉案存在前后变化。",
                "来源": "",
                "关键概念": "- 张三",
                "不同说法": different,
                "待解问题": "无",
            },
        }
        topic_input = os.path.join(root, "topic.json")
        with io.open(topic_input, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(topic_payload, handle, ensure_ascii=False)
        self._write_ledger(root, [])
        code, envelope, raw = self._run_module(
            "scripts.create_page",
            ["--root", root, "--kind", "topic", "--input", topic_input],
        )
        self.assertEqual(0, code, raw)
        self.assertTrue(envelope["ok"], envelope)
        topic_path = envelope["data"]["path"]
        self.assertEqual(self.TOPIC_PAGE, topic_path)
        self._write_ledger(
            root,
            [{"标题": "专题汇编", "摘要页": topic_path, "日期": "2026-12-15"}],
        )

        code, queried, raw = self._query(root, "张三")
        self.assertEqual(0, code, raw)
        self.assertTrue(queried["ok"], queried)
        self.assertEqual(1, queried["data"]["total"], queried)
        match = queried["data"]["matches"][0]
        self.assertEqual(topic_path, match["digest_page"])
        self.assertIn("摘要页", match["matched_in"])
        self.assertIn("张三", match["excerpt"])

        topic_text = self._read(root, topic_path)
        different = self._section_body(topic_text, "不同说法")
        for token in (
            "之前的说法",
            "张三曾被列为嫌疑人",
            "为什么改了",
            "经复核不在场证明成立，排除嫌疑",
            "依据",
            "M-023",
            "已被取代",
        ):
            with self.subTest(page="topic", token=token):
                self.assertIn(token, different)

    def test_fr043_old_and_hold_choices_do_not_write_conclusions_or_query_match(self):
        for choice, expected_status in (
            ("以旧为准", "已处理"),
            ("暂存待核实", "待核实"),
        ):
            with self.subTest(choice=choice):
                root = self._new_root()
                page_path = "wiki/sources/2026-12-15-人员研判摘要.md"
                page = (
                    "---\n"
                    "type: source\n"
                    'title: "人员研判摘要"\n'
                    "created: 2026-12-15\n"
                    "updated: 2026-12-15\n"
                    "confidence: EXTRACTED\n"
                    "sources: []\n"
                    "---\n"
                    "# 人员研判摘要\n\n"
                    "## 核心观点\n"
                    "- " + self.OLD_QUOTE + "\n\n"
                    "## 待核实\n"
                    "无\n"
                )
                self._write(root, page_path, page)
                self._write_ledger(root, [{"摘要页": page_path, "日期": "2026-12-15"}])
                record = self._make_record(page_path)
                self._write_conflict_file(root, [record])
                before = page.encode("utf-8")

                code, resolved, raw = self._run_module(
                    "scripts.conflicts",
                    [
                        "resolve",
                        "--root",
                        root,
                        "--id",
                        record["id"],
                        "--choice",
                        choice,
                        "--note",
                        "待澄清",
                        "--date",
                        "2026-12-15",
                        "--operator",
                        "张警官",
                    ],
                )
                self.assertEqual(0, code, raw)
                self.assertTrue(resolved["ok"], resolved)
                self.assertIsNone(resolved["data"]["page_updated"])
                with open(os.path.join(root, *page_path.split("/")), "rb") as handle:
                    self.assertEqual(before, handle.read())
                with io.open(
                    os.path.join(root, ".conflicts.json"), "r", encoding="utf-8"
                ) as handle:
                    stored = json.load(handle)["records"][0]
                self.assertEqual(expected_status, stored["status"])
                self.assertEqual(choice, stored["resolution"]["choice"])

                page_text = self._read(root, page_path)
                self.assertNotIn("不同说法", page_text)
                self.assertNotIn(self.NEW_QUOTE, page_text)
                self.assertNotIn("已被取代", page_text)

                code, queried_old, raw = self._query(root, "张三")
                self.assertEqual(0, code, raw)
                self.assertEqual(1, queried_old["data"]["total"], queried_old)
                old_match = queried_old["data"]["matches"][0]
                self.assertEqual(page_path, old_match["digest_page"])
                self.assertIn("嫌疑人", old_match["excerpt"])

                code, queried_new, raw = self._query(root, "不涉案")
                self.assertEqual(0, code, raw)
                self.assertEqual(0, queried_new["data"]["total"], queried_new)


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
_T018_RUNTIME_BANNED_ROOTS = _T018_BANNED_IMPORT_ROOTS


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


class T018OfflineDeterminismTest(unittest.TestCase):
    """feat 026，T018：KB 断网条件下候选生成与硬冲突确定性复现。"""

    RAW_PATH = "raw/documents/上级文件/反诈通知.md"
    WIKI_PATH = "wiki/entities/张三.md"
    NEW_PATH = "研判/新报告.md"
    RAW_OLD_QUOTE = "张三（P001）曾被列为嫌疑人。"
    HARD_QUOTE = "本次文号为公通〔2026〕2号"
    FIXED_TIME = "2026-12-15T10:30:00+08:00"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-t018-")
        self.addCleanup(self.tmp.cleanup)

    def _root(self, *parts):
        return os.path.join(os.path.realpath(self.tmp.name), *parts, PROJECT)

    def _write(self, root, relative, text):
        path = os.path.join(root, *relative.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with io.open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return path

    def _write_ledger(self, root, row):
        defaults = {
            "标题": "反诈宣传通知",
            "类型": "上级文件",
            "来源": "上级下发",
            "日期": "2026-12-01",
            "文号": "",
            "发文机关": "某局",
            "业务条线/警种": "",
            "密级": "内部",
            "状态": "归档",
            "存放位置": "raw",
            "原文路径": "",
            "正文路径": "",
            "摘要页": "",
            "消化状态": "已登记",
            "登记时间": "2026-12-01T10:00:00+08:00",
            "更新时间": "2026-12-01T10:00:00+08:00",
        }
        merged = dict(defaults)
        merged.update(row)
        lines = [
            "\t".join(constants.LEDGER_COLUMNS),
            "\t".join(merged[column] for column in constants.LEDGER_COLUMNS),
        ]
        return self._write(root, "台账.tsv", "\n".join(lines) + "\n")

    def _write_fixture(self, root):
        os.makedirs(root, exist_ok=True)
        self._write(
            root,
            ".kb-schema.md",
            "# 知识库结构\n\n```json\n"
            '{"kb_schema_version": 1, "limits": {}}\n'
            "```\n\n## 别名表\n\n"
            "| 别名 | 规范名 |\n| --- | --- |\n"
            "| 三哥 | 张三 |\n",
        )
        self._write(
            root,
            self.RAW_PATH,
            "# 反诈宣传通知\n"
            "公通〔2026〕1号\n"
            + self.RAW_OLD_QUOTE
            + "\n",
        )
        self._write_ledger(
            root,
            {
                "标题": "张三（P001）反诈宣传通知",
                "文号": "公通〔2026〕1号",
                "原文路径": self.RAW_PATH,
                "摘要页": "wiki/sources/反诈通知.md",
            },
        )
        self._write(
            root,
            self.WIKI_PATH,
            "---\n"
            "type: entity\n"
            "title: 张三\n"
            "entity_type: 人\n"
            "aliases: [三哥]\n"
            "created: 2026-12-01\n"
            "updated: 2026-12-01\n"
            "tags: []\n"
            "---\n"
            "# 张三\n"
            "## 简介\n"
            "张三不涉案\n",
        )

    def _semantic_item(self):
        return {
            "anchor": {"kind": "person", "id": "张三"},
            "attribute": "结论",
            "side": {
                "path": self.NEW_PATH,
                "location": "结论",
                "quote": "张三不涉案",
            },
            "facts": {},
            "evidence": ["E-1", "E-2"],
        }

    def _hard_item(self):
        return {
            "anchor": {"kind": "文号", "id": "公通〔2026〕1号"},
            "attribute": "文号",
            "side": {
                "path": self.NEW_PATH,
                "location": "结论",
                "quote": self.HARD_QUOTE,
            },
            "facts": {"文号": "公通〔2026〕2号"},
            "evidence": ["E-1", "E-2"],
        }

    def _write_json(self, name, payload):
        path = os.path.join(os.path.realpath(self.tmp.name), name)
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

    def test_fr050_t018_offline_guard_blocks_import(self):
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

    def test_fr015_fr050_t018_candidates_offline_deterministic_two_runs_zero_write(self):
        root = self._root("cand")
        self._write_fixture(root)
        input_path = self._write_json(
            "kb-cand-input.json",
            {"items": [self._hard_item(), self._semantic_item()]},
        )
        argv = [
            "check",
            "--root",
            root,
            "--operation",
            "register_docs",
            "--input",
            input_path,
        ]
        before = self._snapshot(root)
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
        self.assertFalse(data["dry_run"])
        self.assertEqual(PROJECT, data["project"])
        self.assertEqual("register_docs", data["operation"])
        self.assertEqual(2, data["compared_count"])
        candidates = data["candidates"]
        self.assertEqual(2, len(candidates))
        by_mode = {}
        for candidate in candidates:
            self.assertRegex(candidate["candidate_id"], r"^cp-[0-9a-f]{16}$")
            self.assertNotIn(candidate["mode"], by_mode)
            by_mode[candidate["mode"]] = candidate
        self.assertEqual({"hard", "semantic"}, set(by_mode.keys()))
        hard = by_mode["hard"]
        self.assertEqual("硬冲突", hard["hard"]["type"])
        self.assertEqual("须处理", hard["hard"]["confidence"])
        self.assertIn("公通〔2026〕1号", hard["hard"]["reason"])
        self.assertEqual(self.RAW_PATH, hard["old_side"]["path"])
        self.assertEqual("第2行", hard["old_side"]["location"])
        self.assertEqual("公通〔2026〕1号", hard["old_side"]["quote"])
        semantic = by_mode["semantic"]
        self.assertIsNone(semantic["hard"])
        first_ids = [
            candidate["candidate_id"]
            for candidate in candidates
            if candidate["mode"] == "hard"
        ] + [
            candidate["candidate_id"]
            for candidate in candidates
            if candidate["mode"] == "semantic"
        ]
        second_ids = [
            candidate["candidate_id"]
            for candidate in second[1]["data"]["candidates"]
            if candidate["mode"] == "hard"
        ] + [
            candidate["candidate_id"]
            for candidate in second[1]["data"]["candidates"]
            if candidate["mode"] == "semantic"
        ]
        self.assertEqual(first_ids, second_ids)
        self.assertEqual(before, self._snapshot(root))
        self.assertFalse(
            os.path.exists(os.path.join(root, CONFLICTS_NAME))
        )

    def test_fr016_fr036_fr050_t018_hard_conflict_judged_offline_deterministic_two_roots(self):
        root_a = self._root("a")
        root_b = self._root("b")
        self._write_fixture(root_a)
        self._write_fixture(root_b)
        input_path = self._write_json(
            "kb-hard-input.json", {"items": [self._hard_item()]}
        )
        judgments_path = self._write_json(
            "kb-hard-judgments.json", {"judgments": []}
        )

        def run(root):
            return self._run_cli(
                [
                    "check",
                    "--root",
                    root,
                    "--operation",
                    "register_docs",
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
        self.assertFalse(data["dry_run"])
        self.assertEqual(PROJECT, data["project"])
        self.assertEqual(1, data["compared_count"])
        self.assertTrue(data["file_created"])
        self.assertEqual(1, len(data["new_ids"]))
        self.assertEqual(1, len(data["conflicts"]))
        record = data["conflicts"][0]
        expected_key = "文号:公通〔2026〕1号|文号|%s#第2行|%s|%s" % (
            self.RAW_PATH,
            "公通〔2026〕1号",
            gold_normalize(self.HARD_QUOTE),
        )
        self.assertEqual(expected_key, record["key"])
        self.assertEqual(
            golden_id(PROJECT, "硬冲突", expected_key), record["id"]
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
            self.assertTrue(
                os.path.exists(os.path.join(root, CONFLICTS_NAME))
            )
            self.assertFalse(
                os.path.exists(os.path.join(root, JOURNAL_NAME))
            )
            for _base, _dirs, names in os.walk(root):
                self.assertEqual(
                    [], [name for name in names if name.endswith(".tmp")]
                )


class T018FaultInjectionTest(unittest.TestCase):
    """feat 026，T018：KB 脚本失败 / 损坏 JSON / 提交失败故障注入。"""

    FIXED_PREFIX = "本次未完成冲突比对"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-t018f-")
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(os.path.realpath(self.tmp.name), PROJECT)
        os.makedirs(self.root)

    def _conflicts_path(self):
        return os.path.join(self.root, CONFLICTS_NAME)

    def _write_bytes(self, relative_or_abs, raw):
        path = relative_or_abs
        if not os.path.isabs(path):
            path = os.path.join(self.root, *path.split("/"))
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(raw)
        return path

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
        path = os.path.join(os.path.realpath(self.tmp.name), "input.json")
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
        record = valid_record()
        for label, raw_bytes in corrupt_cases.items():
            with self.subTest(case=label):
                self._write_bytes(CONFLICTS_NAME, raw_bytes)
                before = self._snapshot()
                code, payload, raw, _ = self._run_cli(
                    [
                        "check",
                        "--root",
                        self.root,
                        "--operation",
                        "register_docs",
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
                        record["id"],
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
        with mock.patch(
            "scripts.conflicts.conflict_store.load_definition",
            side_effect=RuntimeError("check 注入异常"),
        ):
            code, payload, raw, _ = self._run_cli(
                [
                    "check",
                    "--root",
                    self.root,
                    "--operation",
                    "register_docs",
                    "--input",
                    input_path,
                ]
            )
        self._assert_failure(code, payload, raw, 2, "internal_error")
        self.assertIn("RuntimeError", payload["message"])
        self.assertEqual(before, self._snapshot())

        conflict_store.write_conflict_file(
            self.root, valid_data(), project=PROJECT
        )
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
                    valid_record()["id"],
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

    def test_fr041_t018_commit_failure_rolls_back_journal_and_exits_4(self):
        conflict_store.write_conflict_file(
            self.root, valid_data(), project=PROJECT
        )
        self._write_bytes("log.md", "# 操作日志\n".encode("utf-8"))
        before = self._snapshot()
        calls = []
        real_apply = journal._apply_entry

        def flaky_apply(root, entry):
            calls.append(entry.get("kind"))
            if len(calls) == 2:
                raise RuntimeError("注入故障：第二个条目应用失败")
            return real_apply(root, entry)

        with mock.patch.object(journal, "_apply_entry", side_effect=flaky_apply):
            code, payload, raw, _ = self._run_cli(
                [
                    "resolve",
                    "--root",
                    self.root,
                    "--id",
                    valid_record()["id"],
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
        self.assertFalse(
            os.path.exists(os.path.join(self.root, JOURNAL_NAME))
        )
        leftovers = []
        for _base, _dirs, names in os.walk(self.root):
            leftovers.extend(name for name in names if name.endswith(".tmp"))
        self.assertEqual([], leftovers)


class Fr013LintDoesNotBlockOnPendingConflictsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pwk-conflict-lint-")
        self.addCleanup(self._tmp.cleanup)
        self.root = os.path.realpath(self._tmp.name)

    def _run(self, module, argv):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = module.main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_fr013_lint_ignores_pending_conflicts_file_and_never_blocks(self):
        code, _out, _err = self._run(
            init_kb, ["--root", self.root, "--project-type", "private"]
        )
        self.assertEqual(code, 0)
        project = os.path.basename(self.root)
        conflict_store.write_conflict_file(
            self.root, valid_data(project=project), project=project
        )
        conflicts_path = os.path.join(self.root, CONFLICTS_NAME)
        with open(conflicts_path, "rb") as handle:
            before = handle.read()
        self.assertGreater(len(before), 0)

        code, out, _err = self._run(
            lint_kb, ["--root", self.root, "--format", "json"]
        )
        payload = json.loads(out)
        self.assertEqual(code, 0, out)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["findings"], [])
        with open(conflicts_path, "rb") as handle:
            self.assertEqual(handle.read(), before)
        self.assertFalse(
            os.path.exists(os.path.join(self.root, JOURNAL_NAME))
        )


if __name__ == "__main__":
    unittest.main()


