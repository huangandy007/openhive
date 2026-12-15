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
import re
import tempfile
import unittest
import unittest.mock

from scripts import create_page, lint_kb, validate_step1
from scripts.lib import constants, frontmatter, index, journal, tsv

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


# ---------------------------------------------------------------------------
# T011 · create_page.py 摘要页与主题/实体原子提交（FR-018～FR-021，contracts
# skill-cli.md §7 / data-model §7.2–7.4、§7.8 / ledger-and-files §6.1–6.6）
# ---------------------------------------------------------------------------

SOURCE_HEADINGS = (
    "基本信息",
    "核心观点",
    "关键概念",
    "关联",
    "原文摘录",
    "不同说法",
    "待核实",
)
TOPIC_HEADINGS = ("核心观点", "来源", "关键概念", "不同说法", "待解问题")
ENTITY_HEADINGS = ("简介", "关键信息", "详情", "不同说法")

SCHEMA_TEXT_T011 = (
    "# 知识库配置\n\n```json\n"
    + json.dumps({"kb_schema_version": 1, "limits": {}, "units": []}, ensure_ascii=False)
    + "\n```\n"
)


def _compile_row(path, title="测试文档", date="2026-03-12"):
    return {
        "标题": title,
        "类型": "方案",
        "来源": "上级下发",
        "日期": date,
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
        "登记时间": "2026-03-12T09:00:00+08:00",
        "更新时间": "2026-03-12T09:00:00+08:00",
    }


def _sections(headings, marker="内容"):
    return {heading: "%s-%s" % (heading, marker) for heading in headings}


def _source_payload(path, sha, title="反诈宣传工作方案", **extra):
    payload = {
        "title": title,
        "source_path": path,
        "source_sha256": sha,
        "confidence": "EXTRACTED",
        "sections": _sections(SOURCE_HEADINGS),
    }
    payload.update(extra)
    return payload


def _h2(text):
    return re.findall(r"^## (.+)$", text, re.MULTILINE)


class CompilePageTestBase(unittest.TestCase):
    DOC_PATH = "raw/documents/方案计划/2026/通知.md"
    DOC_CONTENT = "反诈宣传原文\n".encode("utf-8")
    DOC_SHA = hashlib.sha256(DOC_CONTENT).hexdigest()

    def setUp(self):
        self._root_tmp = tempfile.TemporaryDirectory(prefix="pwk-compile-")
        self.root = self._root_tmp.name
        self.addCleanup(self._root_tmp.cleanup)
        self._input_tmp = tempfile.TemporaryDirectory(prefix="pwk-compile-input-")
        self.addCleanup(self._input_tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT_T011.encode("utf-8"))
        self.write(self.DOC_PATH, self.DOC_CONTENT)
        self.write(
            constants.LEDGER_NAME,
            tsv.render_rows([_compile_row(self.DOC_PATH)]),
        )
        self.write(
            constants.INDEX_NAME,
            index.render_index(
                [_compile_row(self.DOC_PATH)],
                generated_at="2026-03-12T09:00:00+08:00",
            ).encode("utf-8"),
        )
        self.write(constants.LOG_NAME, "# 操作日志\n".encode("utf-8"))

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

    def read_text(self, relative):
        return self.read(relative).decode("utf-8")

    def exists(self, relative):
        return os.path.exists(self.abspath(relative))

    def snapshot(self):
        result = {}
        for base, _dirnames, filenames in os.walk(self.root):
            for name in filenames:
                path = os.path.join(base, name)
                relative = os.path.relpath(path, self.root).replace(os.sep, "/")
                with open(path, "rb") as handle:
                    result[relative] = hashlib.sha256(handle.read()).hexdigest()
        return result

    def write_input(self, payload):
        descriptor, path = tempfile.mkstemp(
            prefix="input-", suffix=".json", dir=self._input_tmp.name
        )
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
        return path

    def run_cli(self, argv):
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = create_page.main(argv)
        text = stdout.getvalue()
        envelope = json.loads(text) if text.strip() else None
        return code, envelope, stderr.getvalue()

    def run_page(self, payload, *extra):
        return self.run_cli(
            ["--root", self.root, "--input", self.write_input(payload)]
            + list(extra)
        )

    def run_source(self, payload=None, **kwargs):
        payload = payload or _source_payload(self.DOC_PATH, self.DOC_SHA)
        payload.update(kwargs)
        return self.run_page(payload, "--kind", "source")

    def ledger_row(self, path=None):
        return tsv.read_ledger(self.root)["by_path"][path or self.DOC_PATH]

    def assert_code(self, result, code, exit_code):
        actual, envelope, _stderr = result
        self.assertEqual(exit_code, actual, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual(code, envelope["code"])


class SourcePageTest(CompilePageTestBase):
    def test_fr018_source_page_has_seven_sections_and_source_sha256(self):
        """FR-018：摘要页含七个必需小节与来源路径/哈希/置信度。"""
        code, envelope, _ = self.run_source()
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("created", envelope["data"]["status"])
        self.assertEqual("source", envelope["data"]["kind"])
        self.assertEqual("committed", envelope["data"]["journal"])

        path = envelope["data"]["path"]
        self.assertRegex(path, r"^wiki/sources/2026-03-12-.+\.md$")
        text = self.read_text(path)
        front, body = frontmatter.parse(text)
        self.assertEqual("source", front["type"])
        self.assertEqual("反诈宣传工作方案", front["title"])
        self.assertEqual(self.DOC_PATH, front["source_path"])
        self.assertEqual(self.DOC_SHA, front["source_sha256"])
        self.assertEqual("EXTRACTED", front["confidence"])
        self.assertEqual(["台账.tsv"], front["sources"])
        self.assertEqual([], front["tags"])
        self.assertEqual(list(SOURCE_HEADINGS), _h2(body))
        self.assertIn("基本信息-内容", body)
        self.assertIn("不同说法-内容", body)
        self.assertIn("待核实-内容", body)
        self.assertNotIn("（登记后由脚本填入", text)

    def test_source_compile_emits_classification_reminders(self):
        """编译前按台账密级提醒：三级 ⇒ marked；未标注 ⇒ unmarked；均不阻断。"""
        cases = (
            ("绝密", "classification_marked"),
            ("机密", "classification_marked"),
            ("秘密", "classification_marked"),
            ("未标注", "classification_unmarked"),
        )
        for level, expected in cases:
            with self.subTest(level=level):
                row = _compile_row(self.DOC_PATH, title="密级提醒%s" % level)
                row["密级"] = level
                self.write(
                    constants.LEDGER_NAME, tsv.render_rows([row])
                )
                self.write(
                    constants.INDEX_NAME,
                    index.render_index(
                        [row], generated_at="2026-03-12T09:00:00+08:00"
                    ).encode("utf-8"),
                )
                code, envelope, _stderr = self.run_source(
                    title="密级提醒%s" % level
                )
                self.assertEqual(0, code, envelope)
                reminders = envelope["data"].get("reminders", [])
                self.assertEqual(1, len(reminders), reminders)
                self.assertEqual(expected, reminders[0]["code"])
                self.assertEqual(self.DOC_PATH, reminders[0]["path"])
                if expected == "classification_marked":
                    self.assertEqual(
                        "该文件标注为 %s 级，请确认是否允许进入知识库" % level,
                        reminders[0]["message"],
                    )

    def test_source_path_in_recycle_bin_is_source_not_found(self):
        """原文路径在回收站前缀下 ⇒ 不算 live 台账行，拒绝编译。"""
        recycled = "raw/_回收站/20261206/通知.md"
        self.write(recycled, self.DOC_CONTENT)
        row = _compile_row(recycled, title="回收站旧文件")
        row["状态"] = "归档"
        row["存放位置"] = "回收站"
        self.write(constants.LEDGER_NAME, tsv.render_rows([row]))
        result = self.run_source(_source_payload(recycled, self.DOC_SHA))
        self.assert_code(result, "source_not_found", 1)

    def test_fr018_doc_no_date_and_tags_are_rendered_when_present(self):
        """FR-018：可选 doc_no/date/tags 有值就落 frontmatter。"""
        result = self.run_source(
            doc_no="X公通〔2026〕12号", date="2026-03-12", tags=["反诈", "宣传"]
        )
        code, envelope, _ = result
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual("X公通〔2026〕12号", front["doc_no"])
        self.assertEqual("2026-03-12", front["date"])
        self.assertEqual(["反诈", "宣传"], front["tags"])

    def test_fr021_page_ledger_index_log_are_consistent(self):
        """FR-021：页面/台账/index/log 同一次提交且四方一致。"""
        code, envelope, _ = self.run_source(
            topics=[
                {
                    "title": "反诈",
                    "confidence": "INFERRED",
                    "block": ["要点一", "要点二"],
                }
            ]
        )
        self.assertEqual(0, code, envelope)
        page = envelope["data"]["path"]
        stem = os.path.splitext(os.path.basename(page))[0]

        self.assertTrue(self.exists(page))
        row = self.ledger_row()
        self.assertEqual("已编译", row["消化状态"])
        self.assertEqual(page, row["摘要页"])
        self.assertEqual(page, "wiki/sources/%s.md" % stem)

        index_text = self.read_text(constants.INDEX_NAME)
        self.assertIn("| 已编译 | 1 |", index_text)

        log_text = self.read_text(constants.LOG_NAME)
        self.assertRegex(
            log_text,
            r"## \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 compile "
            + re.escape(page),
        )
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_fr018_missing_or_unknown_section_is_analysis_invalid(self):
        """FR-018：缺小节/多小节都拒绝，errors[] 逐小节给出。"""
        payload = _source_payload(self.DOC_PATH, self.DOC_SHA)
        del payload["sections"]["待核实"]
        payload["sections"]["多余小节"] = "不该有"
        code, envelope, _ = self.run_page(payload, "--kind", "source")
        self.assertEqual(1, code, envelope)
        self.assertEqual("analysis_invalid", envelope["code"])
        codes = {(item.get("code"), item.get("section")) for item in envelope["errors"]}
        self.assertIn(("section_missing", "待核实"), codes)
        self.assertIn(("section_unknown", "多余小节"), codes)

    def test_fr019_unknown_confidence_is_rejected(self):
        result = self.run_source(confidence="PROBABLE")
        self.assert_code(result, "analysis_invalid", 1)
        codes = [item["code"] for item in result[1]["errors"]]
        self.assertIn("unknown_confidence", codes)

    def test_fr021_source_path_must_be_a_live_ledger_row(self):
        ghost = "raw/documents/未登记.md"
        self.write(ghost, b"x")
        result = self.run_source(
            _source_payload(ghost, hashlib.sha256(b"x").hexdigest())
        )
        self.assert_code(result, "source_not_found", 1)

    def test_fr021_path_outside_root_is_rejected(self):
        payload = _source_payload("../escape.md", "0" * 64)
        result = self.run_page(payload, "--kind", "source")
        self.assert_code(result, "path_outside_root", 1)

    def test_fr021_source_stale_on_sha_mismatch_or_missing_file(self):
        """FR-021/编译前置：sha 格式坏 ⇒ source_sha_invalid；不等/文件没了 ⇒ source_stale。"""
        result = self.run_source(_source_payload(self.DOC_PATH, "0" * 64))
        self.assert_code(result, "source_stale", 1)

        for bad in (123, "0" * 63, "g" * 64):
            with self.subTest(sha=bad):
                result = self.run_source(_source_payload(self.DOC_PATH, bad))
                self.assert_code(result, "source_sha_invalid", 1)

        os.unlink(self.abspath(self.DOC_PATH))
        result = self.run_source()
        self.assert_code(result, "source_stale", 1)

    def test_fr021_source_page_exists_without_overwrite(self):
        """FR-021：目标摘要页已存在 ⇒ page_exists，零写入。"""
        code, envelope, _ = self.run_source()
        self.assertEqual(0, code, envelope)
        before = self.snapshot()
        result = self.run_source()
        self.assert_code(result, "page_exists", 1)
        self.assertEqual(before, self.snapshot(), "page_exists 必须零写入")

    def test_fr018_unsupported_kind_is_usage_error(self):
        # T014 打开了 synthesis / query，T016 打开了 session；未知 kind 仍应拒绝。
        for kind in ("nope", "crystallize"):
            with self.subTest(kind=kind):
                payload = _source_payload(self.DOC_PATH, self.DOC_SHA)
                result = self.run_page(payload, "--kind", kind)
                self.assert_code(result, "usage_error", 2)

    def test_fr018_slug_sanitizes_forbidden_characters(self):
        code, envelope, _ = self.run_source(title="反诈/宣传:方案*2026")
        self.assertEqual(0, code, envelope)
        self.assertEqual(
            "wiki/sources/2026-03-12-反诈宣传方案2026.md", envelope["data"]["path"]
        )


class LowConfidenceCompileTest(CompilePageTestBase):
    """FR-033 / data-model §4.2：低置信度编译后台账落 ``需复核``。"""

    def _lint_findings(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(io.StringIO()):
            lint_kb.main(["--root", self.root])
        return json.loads(stdout.getvalue())["data"]["findings"]

    def test_fr_033_low_confidence_compile_sets_needs_review(self):
        for confidence in ("UNVERIFIED", "AMBIGUOUS"):
            with self.subTest(confidence=confidence):
                code, envelope, _stderr = self.run_source(
                    _source_payload(
                        self.DOC_PATH,
                        self.DOC_SHA,
                        title="低置信-%s" % confidence,
                    ),
                    confidence=confidence,
                )
                self.assertEqual(0, code, envelope)
                page = envelope["data"]["path"]
                self.assertTrue(self.exists(page), "页面必须生成")
                row = self.ledger_row()
                self.assertEqual("需复核", row["消化状态"])
                self.assertEqual(page, row["摘要页"])
                unprocessed = [
                    item
                    for item in self._lint_findings()
                    if item["code"] == "UNPROCESSED"
                ]
                self.assertTrue(unprocessed, "lint 必须报 UNPROCESSED")
                self.assertIn(
                    self.DOC_PATH,
                    json.dumps(unprocessed, ensure_ascii=False),
                )

    def test_fr_033_normal_confidence_compile_sets_compiled(self):
        for confidence in ("INFERRED", "EXTRACTED"):
            with self.subTest(confidence=confidence):
                code, envelope, _stderr = self.run_source(
                    _source_payload(
                        self.DOC_PATH,
                        self.DOC_SHA,
                        title="正常置信-%s" % confidence,
                    ),
                    confidence=confidence,
                )
                self.assertEqual(0, code, envelope)
                self.assertEqual("已编译", self.ledger_row()["消化状态"])
                unprocessed = [
                    item
                    for item in self._lint_findings()
                    if item["code"] == "UNPROCESSED"
                ]
                self.assertFalse(unprocessed, "正常置信度不应报 UNPROCESSED")


class TopicEntityMergeTest(CompilePageTestBase):
    def test_fr020_topics_and_entities_created_with_auto_blocks(self):
        """FR-020：source 编译同时创建 topic/entity 页并写入 AUTO 块。"""
        code, envelope, _ = self.run_source(
            topics=[
                {
                    "title": "反诈",
                    "confidence": "INFERRED",
                    "block": ["要点一", "要点二"],
                    "sections": {"核心观点": "主题核心"},
                }
            ],
            entities=[
                {
                    "title": "市局",
                    "entity_type": "单位",
                    "confidence": "EXTRACTED",
                    "block": "实体要点",
                    "aliases": ["市公安局"],
                }
            ],
        )
        self.assertEqual(0, code, envelope)
        stem = os.path.splitext(os.path.basename(envelope["data"]["path"]))[0]

        topic_path = "wiki/topics/反诈.md"
        self.assertTrue(self.exists(topic_path))
        topic_text = self.read_text(topic_path)
        topic_front, topic_body = frontmatter.parse(topic_text)
        self.assertEqual("topic", topic_front["type"])
        self.assertEqual("反诈", topic_front["topic"])
        self.assertEqual(["sources/%s" % stem], topic_front["sources"])
        self.assertEqual(list(TOPIC_HEADINGS), _h2(topic_body))
        self.assertIn("主题核心", topic_body)
        self.assertIn("<!-- AUTO:BEGIN source:%s -->" % stem, topic_body)
        self.assertIn("- 来源：[[sources/%s]]" % stem, topic_body)
        self.assertIn("- 要点：\n  - 要点一\n  - 要点二", topic_body)

        entity_path = "wiki/entities/市局.md"
        self.assertTrue(self.exists(entity_path))
        entity_front, entity_body = frontmatter.parse(self.read_text(entity_path))
        self.assertEqual("entity", entity_front["type"])
        self.assertEqual("单位", entity_front["entity_type"])
        self.assertEqual(["市公安局"], entity_front["aliases"])
        self.assertEqual(["sources/%s" % stem], entity_front["sources"])
        self.assertEqual(list(ENTITY_HEADINGS), _h2(entity_body))
        self.assertIn("<!-- AUTO:BEGIN source:%s -->" % stem, entity_body)

    def test_fr020_existing_topic_is_merged_without_touching_outside_text(self):
        """FR-020/§6.5：已存在 topic 只替换 AUTO 块与 frontmatter sources。"""
        code, first, _ = self.run_source(
            topics=[
                {
                    "title": "反诈",
                    "confidence": "INFERRED",
                    "block": ["要点一"],
                }
            ]
        )
        self.assertEqual(0, code, first)
        stem_one = os.path.splitext(os.path.basename(first["data"]["path"]))[0]
        topic_path = "wiki/topics/反诈.md"
        outside = "\n人工补充：这段不属于托管块。\n"
        with open(self.abspath(topic_path), "ab") as handle:
            handle.write(outside.encode("utf-8"))

        second_path = "raw/documents/方案计划/2026/第二份.md"
        second_content = "第二份原文\n".encode("utf-8")
        second_sha = hashlib.sha256(second_content).hexdigest()
        self.write(second_path, second_content)
        ledger_rows = tsv.read_ledger(self.root)["rows"] + [
            _compile_row(second_path, title="第二份材料", date="2026-04-01")
        ]
        self.write(constants.LEDGER_NAME, tsv.render_rows(ledger_rows))

        code, second, _ = self.run_page(
            _source_payload(
                second_path,
                second_sha,
                title="第二份材料",
                topics=[
                    {
                        "title": "反诈",
                        "confidence": "INFERRED",
                        "block": ["新要点"],
                    }
                ],
            ),
            "--kind",
            "source",
        )
        self.assertEqual(0, code, second)
        stem_two = os.path.splitext(os.path.basename(second["data"]["path"]))[0]

        text = self.read_text(topic_path)
        self.assertIn("人工补充：这段不属于托管块。", text)
        self.assertIn("<!-- AUTO:BEGIN source:%s -->" % stem_one, text)
        self.assertIn("<!-- AUTO:BEGIN source:%s -->" % stem_two, text)
        self.assertIn("  - 新要点", text)
        self.assertIn("  - 要点一", text)  # 另一来源的托管块必须原样保留
        self.assertEqual(1, text.count("AUTO:BEGIN source:%s" % stem_one))
        self.assertEqual(1, text.count("AUTO:BEGIN source:%s" % stem_two))
        front, _body = frontmatter.parse(text)
        self.assertEqual(
            ["sources/%s" % stem_one, "sources/%s" % stem_two],
            front["sources"],
        )
        self.assertFalse(self.exists("wiki/topics/反诈-2.md"))

    def test_fr020_topic_kind_page_exists_unless_update_blocks(self):
        """§7：--kind topic 目标存在时无 --update-blocks ⇒ page_exists 零写入。"""
        code, source, _ = self.run_source()
        self.assertEqual(0, code, source)
        stem = os.path.splitext(os.path.basename(source["data"]["path"]))[0]

        base = {
            "title": "反诈",
            "confidence": "EXTRACTED",
            "sources": ["sources/%s" % stem],
            "sections": _sections(TOPIC_HEADINGS),
        }
        code, created, _ = self.run_page(base, "--kind", "topic")
        self.assertEqual(0, code, created)
        self.assertEqual("created", created["data"]["status"])
        self.assertEqual("wiki/topics/反诈.md", created["data"]["path"])

        with open(self.abspath("wiki/topics/反诈.md"), "ab") as handle:
            handle.write(b"\noutside text\n")
        before = self.snapshot()
        result = self.run_page(base, "--kind", "topic")
        self.assert_code(result, "page_exists", 1)
        self.assertEqual(before, self.snapshot(), "page_exists 必须零写入")

        update = dict(base)
        update["block"] = ["合并要点"]
        code, merged, _ = self.run_page(update, "--kind", "topic", "--update-blocks")
        self.assertEqual(0, code, merged)
        self.assertEqual("updated", merged["data"]["status"])
        text = self.read_text("wiki/topics/反诈.md")
        self.assertIn("outside text", text)
        self.assertIn("  - 合并要点", text)

        again = dict(update)
        again["block"] = ["再改要点"]
        code, merged, _ = self.run_page(again, "--kind", "topic", "--update-blocks")
        self.assertEqual(0, code, merged)
        text = self.read_text("wiki/topics/反诈.md")
        self.assertEqual(1, text.count("AUTO:BEGIN source:%s" % stem))
        self.assertIn("  - 再改要点", text)
        self.assertNotIn("  - 合并要点", text)
        self.assertIn("outside text", text)

    def test_fr020_topic_sources_prefix_does_not_fall_back_to_root_file(self):
        """topic/entity 的 ``sources/<x>`` 只映射 wiki 页面，不回退根级真实文件。"""
        self.write("sources/foo", b"root-level\n")
        before = self.snapshot()
        result = self.run_page(
            {
                "title": "反诈",
                "confidence": "EXTRACTED",
                "sources": ["sources/foo"],
                "sections": _sections(TOPIC_HEADINGS),
            },
            "--kind",
            "topic",
        )
        self.assert_code(result, "source_not_found", 1)
        self.assertEqual(before, self.snapshot(), "来源不存在必须零写入")

    def test_fr020_entity_kind_creates_page_with_required_shape(self):
        code, source, _ = self.run_source()
        self.assertEqual(0, code, source)
        stem = os.path.splitext(os.path.basename(source["data"]["path"]))[0]
        code, envelope, _ = self.run_page(
            {
                "title": "市局",
                "entity_type": "单位",
                "confidence": "EXTRACTED",
                "aliases": [],
                "sources": ["sources/%s" % stem],
                "sections": _sections(ENTITY_HEADINGS),
            },
            "--kind",
            "entity",
        )
        self.assertEqual(0, code, envelope)
        self.assertEqual("wiki/entities/市局.md", envelope["data"]["path"])
        front, body = frontmatter.parse(self.read_text("wiki/entities/市局.md"))
        self.assertEqual("entity", front["type"])
        self.assertEqual([], front["aliases"])
        self.assertEqual(["sources/%s" % stem], front["sources"])
        self.assertEqual(list(ENTITY_HEADINGS), _h2(body))


class AtomicCommitTest(CompilePageTestBase):
    def test_fr021_failure_at_second_write_leaves_no_half_state(self):
        """FR-021：第 2 个写入点注入失败 ⇒ 页面/台账/index/log 全部回滚。"""
        before = self.snapshot()
        real = journal._apply_entry
        calls = {"count": 0}

        def flaky(root, entry):
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("injected failure")
            return real(root, entry)

        with unittest.mock.patch.object(journal, "_apply_entry", side_effect=flaky):
            code, envelope, _ = self.run_source()
        self.assertEqual(4, code, envelope)
        self.assertEqual("commit_failed", envelope["code"])
        self.assertEqual(before, self.snapshot(), "注入失败后必须零半状态")
        self.assertFalse(self.exists(journal.JOURNAL_NAME))
        self.assertEqual("已登记", self.ledger_row()["消化状态"])


class FrontmatterParserTest(unittest.TestCase):
    def test_fr021_frontmatter_round_trip_documented_subset(self):
        """§6.1：冒号标题加引号、内联/块数组、布尔值可往返。"""
        values = {
            "type": "source",
            "title": "含冒号: 的标题",
            "created": "2026-12-06",
            "derived": True,
            "sources": ["台账.tsv", "raw/documents/a.docx"],
            "tags": ["反诈", "宣传"],
            "aliases": [],
            "note": '带"引号"与\\反斜杠',
        }
        text = frontmatter.render(values)
        self.assertIn('title: "含冒号: 的标题"', text)
        parsed, body = frontmatter.parse(text + "\n正文\n")
        self.assertEqual(values, parsed)
        self.assertEqual("\n正文\n", body)

    def test_fr021_frontmatter_parses_inline_and_block_lists(self):
        sample = (
            "---\n"
            "tags: [反诈, 宣传]\n"
            "sources:\n"
            "  - 台账.tsv\n"
            "  - raw/documents/a.docx\n"
            "aliases: []\n"
            "---\n"
            "\n"
            "## 正文\n"
        )
        parsed, body = frontmatter.parse(sample)
        self.assertEqual(["反诈", "宣传"], parsed["tags"])
        self.assertEqual(["台账.tsv", "raw/documents/a.docx"], parsed["sources"])
        self.assertEqual([], parsed["aliases"])
        self.assertEqual("\n## 正文\n", body)

    def test_fr021_frontmatter_rejects_invalid_keys_and_unclosed_block(self):
        from scripts.lib.frontmatter import FrontmatterError

        with self.assertRaises(FrontmatterError):
            frontmatter.parse("---\nBad-Key: x\n---\n")
        with self.assertRaises(FrontmatterError):
            frontmatter.parse("---\ntitle: x\n")


class ReservedNameTest(CompilePageTestBase):
    """Important 1：Windows 保留名不得变成文件名（否则写盘/回滚双失败）。"""

    def test_slugify_neutralizes_windows_reserved_names(self):
        names = ["CON", "con", "PrN", "NUL", "AUX", "CON.md", "con.txt"]
        names += ["COM%d" % number for number in range(1, 10)]
        names += ["LPT%d" % number for number in range(1, 10)]
        for title in names:
            with self.subTest(title=title):
                stem = create_page.slugify(title)
                self.assertTrue(stem)
                base = stem.split(".")[0].upper()
                self.assertNotIn(base, create_page.RESERVED_NAMES)

    def test_reserved_topic_name_can_be_created_then_updated(self):
        payload = {
            "title": "CON",
            "confidence": "EXTRACTED",
            "sources": [],
            "sections": _sections(TOPIC_HEADINGS),
        }
        code, created, _ = self.run_page(payload, "--kind", "topic")
        self.assertEqual(0, code, created)
        self.assertEqual("wiki/topics/slug-CON.md", created["data"]["path"])
        self.assertTrue(self.exists("wiki/topics/slug-CON.md"))
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

        code, updated, _ = self.run_page(
            payload, "--kind", "topic", "--update-blocks"
        )
        self.assertEqual(0, code, updated)
        self.assertEqual("updated", updated["data"]["status"])
        self.assertFalse(self.exists(journal.JOURNAL_NAME))


class InputBoundaryTest(CompilePageTestBase):
    """Important 2 / Minor 3、4、5、6、7、9：输入边界与已有页畸形。"""

    def _page_payload(self, kind, title, **extra):
        headings = TOPIC_HEADINGS if kind == "topic" else ENTITY_HEADINGS
        payload = {
            "title": title,
            "confidence": "EXTRACTED",
            "sources": [],
            "sections": _sections(headings),
        }
        if kind == "entity":
            payload["entity_type"] = "单位"
        payload.update(extra)
        return payload

    def _add_second_source(self, path, sha_content=b"second\n"):
        content = sha_content
        self.write(path, content)
        sha = hashlib.sha256(content).hexdigest()
        rows = tsv.read_ledger(self.root)["rows"] + [
            _compile_row(path, title="第二份", date="2026-04-01")
        ]
        self.write(constants.LEDGER_NAME, tsv.render_rows(rows))
        return sha

    # ---- Important 2：单行字段 -----------------------------------------

    def test_multiline_title_is_analysis_invalid(self):
        before = self.snapshot()
        result = self.run_source(title="标题\n第二行")
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("title_invalid", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_multiline_tag_is_analysis_invalid(self):
        before = self.snapshot()
        result = self.run_source(tags=["a\nb"])
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("tags_invalid", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_alias_with_cr_is_analysis_invalid(self):
        before = self.snapshot()
        result = self.run_page(
            self._page_payload("entity", "市局", aliases=["市局\r别名"]),
            "--kind",
            "entity",
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("alias_invalid", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_multiline_source_path_is_analysis_invalid(self):
        before = self.snapshot()
        result = self.run_source(
            _source_payload(self.DOC_PATH + "\n第二行", self.DOC_SHA)
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn(
            "source_path_invalid", [item["code"] for item in result[1]["errors"]]
        )
        self.assertEqual(before, self.snapshot())

    # ---- Minor 3：已有页 sources 非数组 --------------------------------

    def test_existing_topic_with_non_list_sources_is_page_invalid(self):
        topic = "wiki/topics/反诈.md"
        self.write(
            topic,
            (
                "---\ntype: topic\ntitle: 反诈\nconfidence: INFERRED\n"
                "sources: 台账.tsv\n---\n\n## 核心观点\n\n## 来源\n\n"
                "## 关键概念\n\n## 待解问题\n"
            ).encode("utf-8"),
        )
        before = self.snapshot()
        result = self.run_source(
            topics=[{"title": "反诈", "confidence": "INFERRED", "block": ["x"]}]
        )
        self.assert_code(result, "page_invalid", 1)
        self.assertEqual(before, self.snapshot())
        self.assertIn("sources: 台账.tsv", self.read_text(topic))

    # ---- Minor 4：页面链接 symlink/junction 逃逸 -------------------------

    def test_symlink_escape_in_page_sources_is_rejected(self):
        outside = tempfile.TemporaryDirectory(prefix="pwk-outside-")
        self.addCleanup(outside.cleanup)
        link = self.abspath("wiki/sources/escape")
        os.makedirs(os.path.dirname(link), exist_ok=True)
        try:
            os.symlink(outside.name, link, target_is_directory=True)
        except (OSError, NotImplementedError) as error:
            self.skipTest("本机无法创建目录符号链接，跳过逃逸用例：%s" % error)
        target = os.path.join(outside.name, "page.md")
        with open(target, "wb") as handle:
            handle.write(b"outside\n")
        before = self.snapshot()
        result = self.run_page(
            self._page_payload(
                "entity", "市局", sources=["sources/escape/page"]
            ),
            "--kind",
            "entity",
        )
        self.assert_code(result, "path_outside_root", 1)
        self.assertEqual(before, self.snapshot())

    # ---- Minor 5：CRLF 已有页 ------------------------------------------

    def test_crlf_existing_topic_is_merged(self):
        code, first, _ = self.run_source(
            topics=[{"title": "反诈", "confidence": "INFERRED", "block": ["要点一"]}]
        )
        self.assertEqual(0, code, first)
        topic = "wiki/topics/反诈.md"
        self.write(topic, self.read_text(topic).replace("\n", "\r\n").encode("utf-8"))

        second_path = "raw/documents/方案计划/2026/第二份.md"
        sha = self._add_second_source(second_path)
        code, second, _ = self.run_page(
            _source_payload(
                second_path,
                sha,
                title="第二份",
                topics=[
                    {
                        "title": "反诈",
                        "confidence": "INFERRED",
                        "block": ["CRLF 要点"],
                    }
                ],
            ),
            "--kind",
            "source",
        )
        self.assertEqual(0, code, second)
        text = self.read_text(topic)
        self.assertNotIn("\r", text)
        self.assertIn("CRLF 要点", text)
        self.assertIn("要点一", text)
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_crlf_topic_kind_update_blocks_merges(self):
        """直接 --kind topic --update-blocks 也要能读 CRLF 已有页。"""
        code, source, _ = self.run_source(
            topics=[{"title": "反诈", "confidence": "INFERRED", "block": ["要点一"]}]
        )
        self.assertEqual(0, code, source)
        stem = os.path.splitext(os.path.basename(source["data"]["path"]))[0]
        topic = "wiki/topics/反诈.md"
        text = self.read_text(topic) + "\n人工补一句。\n"
        self.write(topic, text.replace("\n", "\r\n").encode("utf-8"))

        payload = self._page_payload(
            "topic",
            "反诈",
            sources=["sources/%s" % stem],
            block=["直接合并"],
        )
        code, merged, _ = self.run_page(
            payload, "--kind", "topic", "--update-blocks"
        )
        self.assertEqual(0, code, merged)
        self.assertEqual("updated", merged["data"]["status"])
        text = self.read_text(topic)
        self.assertNotIn("\r", text)
        self.assertIn("直接合并", text)
        self.assertIn("人工补一句。", text)
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

    # ---- Minor 6：slug 相撞 --------------------------------------------

    def test_slug_collision_between_different_titles_is_analysis_invalid(self):
        before = self.snapshot()
        result = self.run_source(
            topics=[
                {"title": "反诈/宣传", "confidence": "INFERRED", "block": ["一"]},
                {"title": "反诈宣传", "confidence": "INFERRED", "block": ["二"]},
            ]
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("slug_collision", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def _assert_case_collision(self, first, second):
        before = self.snapshot()
        result = self.run_source(
            topics=[
                {"title": first, "confidence": "INFERRED", "block": ["一"]},
                {"title": second, "confidence": "INFERRED", "block": ["二"]},
            ]
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("slug_collision", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_slug_collision_is_case_insensitive(self):
        """NTFS 大小写不敏感：ABC/abc 必须按同一页处理并拒绝。"""
        self._assert_case_collision("ABC", "abc")

    def test_reserved_slug_collision_is_case_insensitive(self):
        """保留名同样按大小写不敏感判重：CON/con。"""
        self._assert_case_collision("CON", "con")

    def test_slug_is_truncated_to_24_characters(self):
        code, envelope, _ = self.run_page(
            self._page_payload("topic", "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十"),
            "--kind",
            "topic",
        )
        self.assertEqual(0, code, envelope)
        name = os.path.basename(envelope["data"]["path"])
        self.assertEqual(24, len(name[: -len(".md")]))

    # ---- Minor 7：block 非法 -------------------------------------------

    def test_block_with_auto_markers_is_rejected(self):
        for block in ("<!-- AUTO:BEGIN source:x -->", ["ok", "<!-- AUTO:END source:x -->"]):
            with self.subTest(block=block):
                before = self.snapshot()
                result = self.run_source(
                    topics=[
                        {
                            "title": "反诈",
                            "confidence": "INFERRED",
                            "block": block,
                        }
                    ]
                )
                self.assert_code(result, "analysis_invalid", 1)
                self.assertIn(
                    "block_invalid", [item["code"] for item in result[1]["errors"]]
                )
                self.assertEqual(before, self.snapshot())

    def test_block_wrong_type_is_rejected(self):
        for block in ({"a": 1}, 123, [1, 2]):
            with self.subTest(block=block):
                result = self.run_source(
                    topics=[
                        {
                            "title": "反诈",
                            "confidence": "INFERRED",
                            "block": block,
                        }
                    ]
                )
                self.assert_code(result, "analysis_invalid", 1)
                self.assertIn(
                    "block_invalid", [item["code"] for item in result[1]["errors"]]
                )

    # ---- Minor 9：已有页畸形 / 日期回退 / no-op 合并 --------------------

    def test_malformed_existing_topic_frontmatter_is_page_invalid(self):
        topic = "wiki/topics/坏键.md"
        self.write(topic, "---\nBad-Key: x\n---\n".encode("utf-8"))
        before = self.snapshot()
        result = self.run_source(
            topics=[{"title": "坏键", "confidence": "INFERRED", "block": ["x"]}]
        )
        self.assert_code(result, "page_invalid", 1)
        self.assertEqual(before, self.snapshot())

    def test_malformed_existing_topic_auto_block_is_page_invalid(self):
        topic = "wiki/topics/坏块.md"
        self.write(
            topic,
            (
                "---\ntype: topic\ntitle: 坏块\nconfidence: INFERRED\n"
                "sources: []\n---\n\n<!-- AUTO:BEGIN broken -->\n- x\n"
            ).encode("utf-8"),
        )
        before = self.snapshot()
        result = self.run_source(
            topics=[{"title": "坏块", "confidence": "INFERRED", "block": ["x"]}]
        )
        self.assert_code(result, "page_invalid", 1)
        self.assertEqual(before, self.snapshot())

    def test_source_date_falls_back_to_registration_then_today(self):
        rows = [_compile_row(self.DOC_PATH, date="")]
        rows[0]["登记时间"] = "2001-02-03T09:00:00+08:00"
        self.write(constants.LEDGER_NAME, tsv.render_rows(rows))
        code, envelope, _ = self.run_source()
        self.assertEqual(0, code, envelope)
        self.assertTrue(
            envelope["data"]["path"].startswith("wiki/sources/2001-02-03-"),
            envelope,
        )

        rows = tsv.read_ledger(self.root)["rows"]
        rows[0]["日期"] = ""
        rows[0]["登记时间"] = ""
        self.write(constants.LEDGER_NAME, tsv.render_rows(rows))
        today = index.now_timestamp()[:10]
        code, envelope, _ = self.run_source()
        self.assertEqual(0, code, envelope)
        self.assertTrue(
            envelope["data"]["path"].startswith("wiki/sources/%s-" % today),
            envelope,
        )

    def test_source_date_prefers_ledger_date_over_registration(self):
        rows = [_compile_row(self.DOC_PATH, date="2026-03-12")]
        rows[0]["登记时间"] = "2026-09-09T09:00:00+08:00"
        self.write(constants.LEDGER_NAME, tsv.render_rows(rows))
        code, envelope, _ = self.run_source()
        self.assertEqual(0, code, envelope)
        self.assertTrue(
            envelope["data"]["path"].startswith("wiki/sources/2026-03-12-"),
            envelope,
        )

    def test_update_blocks_with_empty_sources_is_noop_commit(self):
        payload = self._page_payload("topic", "反诈")
        code, created, _ = self.run_page(payload, "--kind", "topic")
        self.assertEqual(0, code, created)
        topic = "wiki/topics/反诈.md"
        before_text = self.read_text(topic)

        code, updated, _ = self.run_page(
            payload, "--kind", "topic", "--update-blocks"
        )
        self.assertEqual(0, code, updated)
        self.assertEqual("updated", updated["data"]["status"])
        self.assertEqual(before_text, self.read_text(topic))
        self.assertGreaterEqual(
            self.read_text(constants.LOG_NAME).count("compile %s" % topic), 2
        )
        self.assertFalse(self.exists(journal.JOURNAL_NAME))


if __name__ == "__main__":
    unittest.main()
