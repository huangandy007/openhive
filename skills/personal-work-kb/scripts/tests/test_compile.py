"""``validate_step1.py`` 分析结果校验（T010，FR-018 / FR-019 / FR-020，contracts/skill-cli.md §6）。

断言对象是 CLI 契约行为，不是实现细节：

- 顶层与每条 claim/topic/entity/connection 的 ``confidence`` 必须是闭集；
- ``EXTRACTED`` / ``INFERRED`` 的条目必须有非空字符串 ``evidence``，
  否则 ``analysis_invalid``（退出 1）且 ``errors[]`` 带 ``evidence_missing``；
- ``AMBIGUOUS`` / ``UNVERIFIED`` 可无证据（「缺置信度回退」路径）；
- ``query`` 模式必须有非空 ``question`` 与非空 ``sources``；
- ``sources[].path`` 必须是台账内的项目相对路径（或 ``台账.tsv``），
  给了 ``sha256`` 就必须与真实文件哈希一致；
- 未知字段允许（前向兼容），未知 ``confidence`` 拒绝；
- 只读：运行前后知识库文件哈希不变；
- 坏 JSON / 缺 ``--input`` 与 ``--stdin`` 二选一 ⇒ ``usage_error`` 退出 2。
"""

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
import unittest.mock

from scripts import validate_step1
from scripts.lib import constants, tsv

DOC_PATH = "raw/documents/测试.md"
DOC_CONTENT = b"hello world\n"
DOC_SHA = hashlib.sha256(DOC_CONTENT).hexdigest()
JOURNAL_NAME = ".kb-journal.json"

SCHEMA_TEXT = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}}, ensure_ascii=False)
    + "\n```\n"
)


def _ledger_row(path):
    return {
        "标题": "测试文档",
        "类型": "其他",
        "来源": "收集",
        "日期": "2026-01-01",
        "文号": "",
        "发文机关": "",
        "业务条线/警种": "",
        "密级": "未标注",
        "状态": "归档",
        "存放位置": "raw",
        "原文路径": path,
        "正文路径": "",
        "摘要页": "",
        "消化状态": "已登记",
        "登记时间": "",
        "更新时间": "",
    }


def _valid_payload():
    return {
        "mode": "compile",
        "confidence": "EXTRACTED",
        "sources": [{"path": DOC_PATH, "sha256": DOC_SHA}],
        "claims": [
            {"text": "要点", "confidence": "EXTRACTED", "evidence": "原文摘录"}
        ],
    }


class ValidateStep1Test(unittest.TestCase):
    def setUp(self):
        self._root_tmp = tempfile.TemporaryDirectory(prefix="pwk-validate-")
        self.root = self._root_tmp.name
        self.addCleanup(self._root_tmp.cleanup)
        self._input_tmp = tempfile.TemporaryDirectory(prefix="pwk-validate-input-")
        self.addCleanup(self._input_tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))
        self.write(constants.LEDGER_NAME, tsv.render_rows([_ledger_row(DOC_PATH)]))
        self.write(DOC_PATH, DOC_CONTENT)

    # ---- 测试辅助 -------------------------------------------------

    def abspath(self, relative):
        return os.path.join(self.root, *relative.split("/"))

    def write(self, relative, data):
        path = self.abspath(relative)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)

    def read(self, relative):
        with open(self.abspath(relative), "rb") as handle:
            return handle.read()

    def sha(self, relative):
        return hashlib.sha256(self.read(relative)).hexdigest()

    def snapshot(self):
        """返回 ``{项目相对路径: sha256}``，用于只读断言。"""
        result = {}
        for base, _dirnames, filenames in os.walk(self.root):
            for name in filenames:
                path = os.path.join(base, name)
                relative = os.path.relpath(path, self.root).replace(os.sep, "/")
                with open(path, "rb") as handle:
                    result[relative] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def write_input(self, payload, raw=None):
        descriptor, path = tempfile.mkstemp(
            prefix="input-", suffix=".json", dir=self._input_tmp.name
        )
        with os.fdopen(descriptor, "wb") as handle:
            if raw is not None:
                handle.write(raw)
            else:
                handle.write(
                    json.dumps(payload, ensure_ascii=False).encode("utf-8")
                )
        return path

    def run_cli(self, argv):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = validate_step1.main(argv)
        text = stdout.getvalue()
        envelope = json.loads(text) if text.strip() else None
        return code, envelope, stderr.getvalue()

    def run_payload(self, payload, raw=None):
        return self.run_cli(
            ["--root", self.root, "--input", self.write_input(payload, raw)]
        )

    def assert_invalid(self, result, expected_code):
        code, envelope, _stderr = result
        self.assertEqual(1, code, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual("analysis_invalid", envelope["code"])
        codes = [item["code"] for item in envelope["errors"]]
        self.assertIn(expected_code, codes)
        self.assertTrue(envelope["errors"])

    # ---- 顶层与条目 confidence 闭集 -------------------------------

    def test_missing_top_level_confidence_is_analysis_invalid(self):
        payload = _valid_payload()
        del payload["confidence"]
        self.assert_invalid(self.run_payload(payload),"confidence_missing")

    def test_missing_claim_confidence_is_analysis_invalid(self):
        payload = _valid_payload()
        payload["claims"] = [{"text": "没有置信度", "evidence": "原文"}]
        self.assert_invalid(self.run_payload(payload),"confidence_missing")

    def test_unknown_top_level_confidence_is_rejected(self):
        payload = _valid_payload()
        payload["confidence"] = "PROBABLE"
        self.assert_invalid(self.run_payload(payload),"unknown_confidence")

    def test_unknown_item_confidence_is_rejected(self):
        payload = _valid_payload()
        payload["claims"] = [
            {"text": "猜测", "confidence": "PROBABLE", "evidence": "原文"}
        ]
        self.assert_invalid(self.run_payload(payload),"unknown_confidence")

    def test_invalid_mode_is_analysis_invalid(self):
        payload = _valid_payload()
        payload["mode"] = "browse"
        self.assert_invalid(self.run_payload(payload),"mode_invalid")

    # ---- evidence 规则 -------------------------------------------

    def test_extracted_claim_without_evidence_is_rejected(self):
        payload = _valid_payload()
        payload["claims"] = [{"text": "事实", "confidence": "EXTRACTED"}]
        self.assert_invalid(self.run_payload(payload),"evidence_missing")

    def test_inferred_topic_with_blank_evidence_is_rejected(self):
        payload = _valid_payload()
        payload["topics"] = [
            {"name": "反诈", "confidence": "INFERRED", "evidence": "   "}
        ]
        self.assert_invalid(self.run_payload(payload),"evidence_missing")

    def test_ambiguous_and_unverified_items_pass_without_evidence(self):
        payload = _valid_payload()
        payload["confidence"] = "UNVERIFIED"
        payload["claims"] = [{"text": "存疑", "confidence": "AMBIGUOUS"}]
        payload["topics"] = [{"name": "反诈", "confidence": "UNVERIFIED"}]
        payload["entities"] = [{"name": "市局", "type": "单位", "confidence": "AMBIGUOUS"}]
        payload["connections"] = [
            {"from": "反诈", "to": "两卡", "relation": "关联", "confidence": "UNVERIFIED"}
        ]
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("ok", envelope["code"])
        self.assertEqual([], envelope["errors"])

    def test_downgraded_to_unverified_passes(self):
        payload = _valid_payload()
        payload["confidence"] = "UNVERIFIED"
        payload["claims"] = [
            {"text": "无法确证", "confidence": "UNVERIFIED", "evidence": ""}
        ]
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual([], envelope["errors"])

    # ---- sources 与 sha256 ---------------------------------------

    def test_source_path_not_in_ledger_is_invalid(self):
        payload = _valid_payload()
        payload["sources"] = [{"path": "raw/documents/未登记.md"}]
        self.assert_invalid(self.run_payload(payload),"source_not_found")

    def test_source_path_outside_root_is_invalid(self):
        payload = _valid_payload()
        payload["sources"] = [{"path": "../escape.md"}]
        self.assert_invalid(self.run_payload(payload),"path_outside_root")

    def test_source_sha_mismatch_is_invalid(self):
        payload = _valid_payload()
        payload["sources"] = [{"path": DOC_PATH, "sha256": "0" * 64}]
        self.assert_invalid(self.run_payload(payload),"source_sha_mismatch")

    def test_ledger_tsv_is_an_allowed_source(self):
        payload = _valid_payload()
        payload["sources"] = [
            {"path": constants.LEDGER_NAME, "sha256": self.sha(constants.LEDGER_NAME)}
        ]
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])

    # ---- query 模式 ----------------------------------------------

    def test_query_requires_question(self):
        payload = _valid_payload()
        payload["mode"] = "query"
        self.assert_invalid(self.run_payload(payload),"question_missing")

    def test_query_requires_non_empty_sources(self):
        payload = _valid_payload()
        payload["mode"] = "query"
        payload["question"] = "有哪些反诈文件？"
        payload["sources"] = []
        self.assert_invalid(self.run_payload(payload),"sources_empty")

    # ---- 前向兼容与只读 ------------------------------------------

    def test_unknown_fields_are_allowed(self):
        payload = _valid_payload()
        payload["extra"] = {"any": 1}
        payload["claims"][0]["note"] = "未知字段"
        payload["sources"][0]["pages"] = [1, 2]
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])

    def test_success_data_shape_and_counts(self):
        payload = _valid_payload()
        payload["topics"] = [
            {"name": "反诈", "confidence": "UNVERIFIED"},
            {"name": "两卡", "confidence": "UNVERIFIED"},
        ]
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        data = envelope["data"]
        self.assertEqual("compile", data["mode"])
        self.assertEqual(1, data["checked"]["claims"])
        self.assertEqual(2, data["checked"]["topics"])
        self.assertEqual(0, data["checked"]["entities"])
        self.assertEqual(0, data["checked"]["connections"])
        self.assertEqual([], data["errors"])
        self.assertEqual([], data["warnings"])
        self.assertEqual([], envelope["errors"])

    def test_read_only_hash_invariant(self):
        before = self.snapshot()
        code, envelope, _ = self.run_payload(_valid_payload())
        self.assertEqual(0, code, envelope)
        bad = _valid_payload()
        bad["claims"] = [{"text": "缺证据", "confidence": "EXTRACTED"}]
        code, envelope, _ = self.run_payload(bad)
        self.assertEqual(1, code, envelope)
        self.assertEqual(before, self.snapshot(), "只读脚本不得改动任何文件")
        self.assertFalse(
            os.path.exists(self.abspath(JOURNAL_NAME)), "不得留下 journal"
        )

    def test_startup_recovers_applied_journal(self):
        payload = {
            "version": 1,
            "state": "applied",
            "op": "compile",
            "created_at": "2026-12-06T16:02:00+08:00",
            "entries": [],
        }
        self.write(
            JOURNAL_NAME, json.dumps(payload, ensure_ascii=False).encode("utf-8")
        )
        code, envelope, _ = self.run_payload(_valid_payload())
        self.assertEqual(0, code, envelope)
        self.assertFalse(os.path.exists(self.abspath(JOURNAL_NAME)))

    # ---- 类型与边界 ----------------------------------------------

    def test_top_level_non_object_is_analysis_invalid(self):
        for raw in (b"[]", b'"just-a-string"'):
            with self.subTest(raw=raw):
                self.assert_invalid(
                    self.run_payload(None, raw=raw), "input_invalid"
                )

    def test_list_field_wrong_container_is_invalid(self):
        for value in ("not-a-list", {"text": "x"}):
            with self.subTest(value=value):
                payload = _valid_payload()
                payload["claims"] = value
                self.assert_invalid(self.run_payload(payload), "invalid_list")

    def test_list_item_must_be_object(self):
        payload = _valid_payload()
        payload["claims"] = ["not-an-object"]
        self.assert_invalid(self.run_payload(payload), "invalid_item")

    def test_boolean_and_integer_confidence_are_unknown(self):
        for value in (True, 1):
            with self.subTest(value=value):
                payload = _valid_payload()
                payload["claims"] = [
                    {"text": "x", "confidence": value, "evidence": "原文"}
                ]
                self.assert_invalid(
                    self.run_payload(payload), "unknown_confidence"
                )

    def test_null_evidence_is_missing(self):
        payload = _valid_payload()
        payload["claims"] = [
            {"text": "x", "confidence": "EXTRACTED", "evidence": None}
        ]
        self.assert_invalid(self.run_payload(payload), "evidence_missing")

    def test_missing_mode_is_mode_missing(self):
        payload = _valid_payload()
        del payload["mode"]
        self.assert_invalid(self.run_payload(payload), "mode_missing")

    def test_non_string_mode_is_mode_invalid_not_missing(self):
        payload = _valid_payload()
        payload["mode"] = 123
        result = self.run_payload(payload)
        self.assert_invalid(result, "mode_invalid")
        _code, envelope, _stderr = result
        codes = [item["code"] for item in envelope["errors"]]
        self.assertNotIn("mode_missing", codes)
        mode_error = next(
            item for item in envelope["errors"] if item["code"] == "mode_invalid"
        )
        self.assertNotIn("缺少", mode_error["message"])

    def test_explicit_null_lists_are_invalid(self):
        for name in (
            "claims",
            "topics",
            "entities",
            "connections",
            "contradictions",
            "sources",
        ):
            with self.subTest(field=name):
                payload = _valid_payload()
                payload[name] = None
                self.assert_invalid(self.run_payload(payload), "invalid_list")

    def test_empty_lists_are_allowed(self):
        payload = _valid_payload()
        for name in (
            "claims",
            "topics",
            "entities",
            "connections",
            "contradictions",
            "sources",
        ):
            payload[name] = []
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])

    def test_query_with_non_empty_sources_passes(self):
        payload = _valid_payload()
        payload["mode"] = "query"
        payload["question"] = "有哪些反诈文件？"
        code, envelope, _ = self.run_payload(payload)
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])

    def test_sha256_format_invalid_is_rejected(self):
        for value in (123, "0" * 63, "g" * 64):
            with self.subTest(value=value):
                payload = _valid_payload()
                payload["sources"] = [{"path": DOC_PATH, "sha256": value}]
                result = self.run_payload(payload)
                self.assert_invalid(result, "source_sha_invalid")
                _code, envelope, _stderr = result
                codes = [item["code"] for item in envelope["errors"]]
                self.assertNotIn("source_sha_mismatch", codes)

    def test_bad_ledger_header_is_ledger_invalid_exit_2(self):
        self.write(constants.LEDGER_NAME, "标题\t类型\n".encode("utf-8"))
        code, envelope, _ = self.run_payload(_valid_payload())
        self.assertEqual(2, code, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual("ledger_invalid", envelope["code"])

    def test_ledger_row_with_missing_file_and_sha_is_source_not_found(self):
        ghost = "raw/documents/幽灵.md"
        self.write(
            constants.LEDGER_NAME,
            tsv.render_rows([_ledger_row(DOC_PATH), _ledger_row(ghost)]),
        )
        payload = _valid_payload()
        payload["sources"] = [{"path": ghost, "sha256": "0" * 64}]
        self.assert_invalid(self.run_payload(payload), "source_not_found")

    def test_deeply_nested_json_is_usage_error(self):
        raw = (
            b'{"mode":"compile","confidence":"EXTRACTED","claims":'
            + b"[" * 3000
            + b"]" * 3000
            + b"}"
        )
        code, envelope, _ = self.run_payload(None, raw=raw)
        self.assertEqual(2, code, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual("usage_error", envelope["code"])

    def test_stdin_success_path(self):
        text = json.dumps(_valid_payload(), ensure_ascii=False)
        with unittest.mock.patch("sys.stdin", io.StringIO(text)):
            code, envelope, _ = self.run_cli(["--root", self.root, "--stdin"])
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("compile", envelope["data"]["mode"])

    # ---- 用法错误 ------------------------------------------------

    def test_malformed_json_is_usage_error(self):
        code, envelope, _ = self.run_payload(None, raw=b"{not-json")
        self.assertEqual(2, code, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual("usage_error", envelope["code"])

    def test_input_and_stdin_are_mutually_exclusive(self):
        path = self.write_input(_valid_payload())
        code, envelope, _ = self.run_cli(
            ["--root", self.root, "--input", path, "--stdin"]
        )
        self.assertEqual(2, code, envelope)
        self.assertEqual("usage_error", envelope["code"])

    def test_one_of_input_or_stdin_is_required(self):
        code, envelope, _ = self.run_cli(["--root", self.root])
        self.assertEqual(2, code, envelope)
        self.assertEqual("usage_error", envelope["code"])

    def test_missing_input_file_is_usage_error(self):
        missing = os.path.join(self._input_tmp.name, "does-not-exist.json")
        code, envelope, _ = self.run_cli(
            ["--root", self.root, "--input", missing]
        )
        self.assertEqual(2, code, envelope)
        self.assertEqual("usage_error", envelope["code"])

    def test_schema_missing_exits_2(self):
        os.unlink(self.abspath(".kb-schema.md"))
        code, envelope, _ = self.run_payload(_valid_payload())
        self.assertEqual(2, code, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual("schema_missing", envelope["code"])


if __name__ == "__main__":
    unittest.main()
