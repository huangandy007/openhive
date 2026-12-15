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

import contextlib
import io
import json
import os
import re
import tempfile
import unicodedata
import unittest
from unittest import mock

from scripts import init_kb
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

    覆盖 FR-010/011/014/015/016/018/019/034/049：两节点触发、KB 旧侧权威序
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

    def test_fr010_register_docs_semantic_candidate_raw_beats_wiki_zero_write(self):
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

    def test_fr010_create_page_semantic_candidate_matches_wiki_page_via_alias(self):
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
        self.assertFalse(conflicts._mentions("张三丰（P001）曾被列为嫌疑人。", "张三"))
        self.assertFalse(conflicts._mentions("张三丰", "张三"))
        self.assertFalse(conflicts._mentions("张（P001）曾被列为嫌疑人。", "张"))
        self.assertFalse(conflicts._mentions("张三（P001）曾被列为嫌疑人。", ""))

    def test_fr010_identifier_mention_requires_ascii_boundary(self):
        conflicts = self._module()
        self.assertTrue(conflicts._mentions("P001 曾被列为嫌疑人。", "P001"))
        self.assertTrue(conflicts._mentions("张三（P001）曾被列为嫌疑人。", "P001"))
        self.assertFalse(conflicts._mentions("P0010 曾被列为嫌疑人。", "P001"))
        self.assertFalse(conflicts._mentions("AP001 曾被列为嫌疑人。", "P001"))

    def test_fr010_cli_entity_boundaries_reject_wrong_anchor_old_side(self):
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


if __name__ == "__main__":
    unittest.main()


