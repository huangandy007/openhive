"""汇编页 / 查询页 / 会话结晶页（T014 + T016，FR-018～FR-021、FR-031、FR-035 /
contracts/skill-cli.md §7）。

断言对象是 CLI 契约行为，不是实现细节：

- ``--kind synthesis``：``confirm_sources`` 必须为 ``true``，否则
  ``sources_not_confirmed`` 退出 1 零写入；``format`` 闭集
  ``report|compare|timeline|annual|writing-reference``，非法 ⇒ ``usage_error`` 退出 2；
- ``--kind query``：必填 ``question`` / ``title`` / ``sources`` /
  ``sections{问题,回答,出处}``；``confidence`` 缺省 ``INFERRED``、可给闭集值；
- 两者的 ``sources`` 每项必须是项目内真实文件或 ``wiki/sources/<stem>.md``，
  任一不存在 ⇒ ``source_not_found`` 退出 1 零写入；frontmatter ``sources``
  严格等于输入列表且保持顺序；
- 输出名：synthesis ``<slug>-<format>.md``；query ``<slug>-<YYYY-MM-DD>.md``；
  slug / 保留名 / 大小写碰撞复用 create_page 既有实现；
- 页面必备二级标题逐字；缺小节 ⇒ ``analysis_invalid`` 零写入；
- 汇编 / 查询页不写台账、不改 index，但成功时必须与页面同一次 journal 追加
  ``log.md``；失败路径 log 一字不动；
- synthesis 的 ``sources`` 不得为空（``sources_empty`` 退出 1）；query 允许
  ``sources: []``（出处由调用方写「无」）；
- synthesis 的 ``## 来源集`` 由脚本按已校验 ``sources`` 确定性渲染：每项一行
  ``- <原样 source>``（保持顺序），调用方给的「来源集」文本空行后追加；
- 五种 ``format`` 属 FR-032；
- ``--kind session``：``confirm_summary`` 必须为布尔 ``true``，否则
  ``summary_not_confirmed`` 退出 1 零写入；``sources`` 空数组/缺键 ⇒
  ``sources_not_confirmed`` 退出 1 零写入（优先于来源存在性校验），类型非法 ⇒
  ``usage_error`` 退出 2；来源校验与 synthesis 同一函数，且**只接受显式传入**——
  不得扫描会话历史、不得自动补来源；
- session 输出 ``wiki/synthesis/sessions/<slug>-<YYYY-MM-DD>.md``，正文五节逐字，
  frontmatter ``type: session`` / ``derived: true`` / ``confidence: INFERRED`` /
  ``sources`` 严格等于输入；成功与页面同一次 journal 追加 ``log.md``。
"""

import contextlib
import hashlib
import io
import json
import os
import re
import tempfile
import unittest
from unittest import mock

from scripts import create_page
from scripts.lib import constants, frontmatter, index, journal, tsv

SYNTH_HEADINGS = ("来源集", "正文", "待核实")
QUERY_HEADINGS = ("问题", "回答", "出处")
SESSION_HEADINGS = ("背景", "核心洞见", "关键决策与原因", "出处", "后续")
SESSION_DIR = "wiki/synthesis/sessions"
FORMATS = ("report", "compare", "timeline", "annual", "writing-reference")

DOC_PATH = "raw/documents/方案计划/2026/反诈通知.md"
DOC_CONTENT = "反诈宣传原文\n".encode("utf-8")
DOC_SHA = hashlib.sha256(DOC_CONTENT).hexdigest()
SOURCE_STEM = "2026-03-12-反诈方案"
SOURCE_PAGE = "wiki/sources/%s.md" % SOURCE_STEM
# 会话历史 / 转录文件：未列入 sources 时不得被自动吸收（结晶只认显式来源）。
TRANSCRIPT_PATH = "raw/notes/本次会话记录.md"
TRANSCRIPT_MARKER = "会话原文标记：不该自动进入结晶页"

SCHEMA_TEXT = (
    "# 知识库配置\n\n```json\n"
    + json.dumps(
        {"kb_schema_version": 1, "limits": dict(constants.SCHEMA_LIMITS)},
        ensure_ascii=False,
    )
    + "\n```\n"
)


def _row(path, title="反诈通知"):
    return {
        "标题": title,
        "类型": "方案",
        "来源": "上级下发",
        "日期": "2026-03-12",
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


def _sections(headings):
    return {heading: "内容-%s" % heading for heading in headings}


def _synthesis_payload(**extra):
    payload = {
        "title": "反诈工作汇编",
        "format": "report",
        "confirm_sources": True,
        "sources": [DOC_PATH, SOURCE_STEM],
        "sections": _sections(SYNTH_HEADINGS),
    }
    payload.update(extra)
    return payload


def _query_payload(**extra):
    payload = {
        "question": "库里关于反诈宣传有哪些材料？",
        "title": "反诈宣传查询",
        "sources": [DOC_PATH],
        "sections": _sections(QUERY_HEADINGS),
    }
    payload.update(extra)
    return payload


def _session_payload(**extra):
    payload = {
        "title": "一次会话结晶",
        "confirm_summary": True,
        "sources": [DOC_PATH],
        "sections": _sections(SESSION_HEADINGS),
    }
    payload.update(extra)
    return payload


def _h2(text):
    return re.findall(r"^## (.+)$", text, re.MULTILINE)


class DerivedPageTestBase(unittest.TestCase):
    def setUp(self):
        self._root_tmp = tempfile.TemporaryDirectory(prefix="pwk-derived-")
        self.root = self._root_tmp.name
        self.addCleanup(self._root_tmp.cleanup)
        self._input_tmp = tempfile.TemporaryDirectory(prefix="pwk-derived-input-")
        self.addCleanup(self._input_tmp.cleanup)
        self.write(".kb-schema.md", SCHEMA_TEXT.encode("utf-8"))
        self.write(DOC_PATH, DOC_CONTENT)
        self.write(SOURCE_PAGE, b"---\ntype: source\ntitle: x\n---\n\n## \xe6\xad\xa3\xe6\x96\x87\n")
        self.write(
            constants.LEDGER_NAME,
            tsv.render_rows([_row(DOC_PATH)]),
        )
        self.write(
            constants.INDEX_NAME,
            index.render_index(
                [_row(DOC_PATH)], generated_at="2026-03-12T09:00:00+08:00"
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

    def assert_code(self, result, code, exit_code):
        actual, envelope, _stderr = result
        self.assertEqual(exit_code, actual, envelope)
        self.assertFalse(envelope["ok"])
        self.assertEqual(code, envelope["code"])

    def base_files(self):
        """只含台账与 index；派生页允许追加 log。"""
        return {
            name: hashlib.sha256(self.read(name)).hexdigest()
            for name in (constants.LEDGER_NAME, constants.INDEX_NAME)
        }

    def log_text(self):
        return self.read_text(constants.LOG_NAME)

    def log_sha(self):
        return hashlib.sha256(self.read(constants.LOG_NAME)).hexdigest()

    def assert_success_side_effects(self, before_base, before_log_text, path):
        self.assertEqual(
            before_base, self.base_files(), "汇编/查询页不得写台账或 index"
        )
        after_log_text = self.log_text()
        self.assertNotEqual(
            before_log_text, after_log_text, "成功创建派生页必须追加 log"
        )
        self.assertTrue(
            after_log_text.startswith(before_log_text),
            "旧 log 内容必须保留为新 log 的前缀（data-model §9 只追加）",
        )
        self.assertRegex(
            self.read_text(constants.LOG_NAME),
            r"## \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 compile "
            + re.escape(path)
            + r"\n",
        )
        self.assertFalse(self.exists(journal.JOURNAL_NAME), "不得留下 journal")


class SynthesisPageTest(DerivedPageTestBase):
    def test_fr_031_confirm_sources_missing_or_false_is_rejected_without_writes(self):
        for index, value in enumerate((None, False, 1, "true")):
            with self.subTest(confirm=value):
                payload = _synthesis_payload(title="确认用例-%d" % index)
                if value is None:
                    del payload["confirm_sources"]
                else:
                    payload["confirm_sources"] = value
                before = self.snapshot()
                result = self.run_page(payload, "--kind", "synthesis")
                self.assert_code(result, "sources_not_confirmed", 1)
                self.assertEqual(before, self.snapshot(), "未确认来源必须零写入")
                self.assertFalse(self.exists(journal.JOURNAL_NAME))
                self.assertFalse(
                    self.exists(
                        "wiki/synthesis/确认用例-%d-report.md" % index
                    ),
                    "未确认来源不得生成页面",
                )

    def test_missing_source_path_or_stem_is_source_not_found(self):
        for missing in ("raw/documents/不存在.md", "不存在页-stem"):
            with self.subTest(source=missing):
                before = self.snapshot()
                result = self.run_page(
                    _synthesis_payload(sources=[missing]), "--kind", "synthesis"
                )
                self.assert_code(result, "source_not_found", 1)
                self.assertIn(
                    "source_not_found",
                    [item["code"] for item in result[1]["errors"]],
                )
                self.assertEqual(before, self.snapshot(), "来源不存在必须零写入")

    def test_source_outside_root_is_rejected(self):
        before = self.snapshot()
        result = self.run_page(
            _synthesis_payload(sources=["../escape.md"]), "--kind", "synthesis"
        )
        self.assert_code(result, "path_outside_root", 1)
        self.assertEqual(before, self.snapshot())

    def test_report_page_frontmatter_and_body(self):
        before_base = self.base_files()
        before_log = self.log_text()
        code, envelope, _ = self.run_page(
            _synthesis_payload(), "--kind", "synthesis"
        )
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("created", envelope["data"]["status"])
        self.assertEqual("synthesis", envelope["data"]["kind"])
        self.assertEqual("committed", envelope["data"]["journal"])
        path = envelope["data"]["path"]
        self.assertEqual("wiki/synthesis/反诈工作汇编-report.md", path)

        front, body = frontmatter.parse(self.read_text(path))
        self.assertEqual("synthesis", front["type"])
        self.assertEqual("反诈工作汇编", front["title"])
        self.assertEqual(
            index.now_timestamp()[:10], front["created"]
        )
        self.assertEqual(front["created"], front["updated"])
        self.assertEqual("INFERRED", front["confidence"])
        self.assertEqual([DOC_PATH, SOURCE_STEM], front["sources"])
        self.assertTrue(front["derived"])
        self.assertEqual("report", front["format"])
        self.assertEqual(list(SYNTH_HEADINGS), _h2(body))

        self.assert_success_side_effects(before_base, before_log, path)

    def test_fr_032_all_five_formats_are_accepted(self):
        """FR-032：report / compare / timeline / annual / writing-reference。"""
        for value in FORMATS:
            with self.subTest(format=value):
                code, envelope, _ = self.run_page(
                    _synthesis_payload(format=value), "--kind", "synthesis"
                )
                self.assertEqual(0, code, envelope)
                self.assertTrue(
                    envelope["data"]["path"].endswith("-%s.md" % value),
                    envelope["data"]["path"],
                )
                front, _body = frontmatter.parse(
                    self.read_text(envelope["data"]["path"])
                )
                self.assertEqual(value, front["format"])

    def test_invalid_or_missing_format_is_usage_error_zero_writes(self):
        cases = [None, "", "Report", "video", 5]
        for value in cases:
            with self.subTest(format=value):
                payload = _synthesis_payload()
                if value is None:
                    del payload["format"]
                else:
                    payload["format"] = value
                before = self.snapshot()
                result = self.run_page(payload, "--kind", "synthesis")
                self.assert_code(result, "usage_error", 2)
                self.assertEqual(before, self.snapshot())
                self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_sources_are_exactly_the_input_list_in_order(self):
        code, envelope, _ = self.run_page(
            _synthesis_payload(sources=[SOURCE_STEM, DOC_PATH]),
            "--kind",
            "synthesis",
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(
            self.read_text(envelope["data"]["path"])
        )
        self.assertEqual([SOURCE_STEM, DOC_PATH], front["sources"])

    def test_project_relative_root_file_is_a_valid_source(self):
        code, envelope, _ = self.run_page(
            _synthesis_payload(sources=[constants.LEDGER_NAME]),
            "--kind",
            "synthesis",
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(
            self.read_text(envelope["data"]["path"])
        )
        self.assertEqual([constants.LEDGER_NAME], front["sources"])

    def test_source_set_section_is_auto_rendered_from_sources(self):
        """R2：来源集为空也必须逐行渲染已校验 sources，顺序与 frontmatter 一致。"""
        payload = _synthesis_payload(sources=[DOC_PATH, SOURCE_STEM])
        payload["sections"]["来源集"] = ""
        code, envelope, _ = self.run_page(payload, "--kind", "synthesis")
        self.assertEqual(0, code, envelope)
        front, body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual([DOC_PATH, SOURCE_STEM], front["sources"])
        self.assertIn(
            "## 来源集\n\n- %s\n- %s\n" % (DOC_PATH, SOURCE_STEM), body
        )
        self.assertLess(
            body.index("- %s" % DOC_PATH), body.index("- %s" % SOURCE_STEM)
        )

    def test_source_set_section_appends_caller_text_after_auto_lines(self):
        """R2：调用方给的来源集文本在自动行之后空行追加，漏写来源也自动补全。"""
        payload = _synthesis_payload(sources=[DOC_PATH, SOURCE_STEM])
        payload["sections"]["来源集"] = "调用方补充：只提到 %s" % SOURCE_STEM
        code, envelope, _ = self.run_page(payload, "--kind", "synthesis")
        self.assertEqual(0, code, envelope)
        _front, body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertIn(
            "- %s\n- %s\n\n调用方补充：只提到 %s"
            % (DOC_PATH, SOURCE_STEM, SOURCE_STEM),
            body,
        )

    def test_empty_or_missing_sources_is_sources_empty(self):
        """R3：synthesis 的 sources 必须非空；空数组 / 缺键 ⇒ sources_empty。"""
        cases = [([]), None]
        for value in cases:
            with self.subTest(sources=value):
                payload = _synthesis_payload()
                if value is None:
                    del payload["sources"]
                else:
                    payload["sources"] = value
                before = self.snapshot()
                result = self.run_page(payload, "--kind", "synthesis")
                self.assert_code(result, "sources_empty", 1)
                codes = [item["code"] for item in result[1]["errors"]]
                self.assertIn("sources_empty", codes)
                self.assertNotIn("invalid_list", codes)
                self.assertEqual(before, self.snapshot())

    def test_synthesis_confidence_input_is_ignored(self):
        """R3/M5：synthesis 的 confidence 固定 INFERRED，输入值不采用。"""
        code, envelope, _ = self.run_page(
            _synthesis_payload(confidence="UNVERIFIED"), "--kind", "synthesis"
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual("INFERRED", front["confidence"])

    # ---- M5 边界负例 ---------------------------------------------

    def test_missing_title_is_analysis_invalid(self):
        for kind in ("synthesis", "query"):
            with self.subTest(kind=kind):
                payload = (
                    _synthesis_payload() if kind == "synthesis" else _query_payload()
                )
                del payload["title"]
                before = self.snapshot()
                result = self.run_page(payload, "--kind", kind)
                self.assert_code(result, "analysis_invalid", 1)
                self.assertIn(
                    "title_missing", [item["code"] for item in result[1]["errors"]]
                )
                self.assertEqual(before, self.snapshot())

    def test_sources_non_list_is_invalid_list(self):
        for kind in ("synthesis", "query"):
            with self.subTest(kind=kind):
                payload = (
                    _synthesis_payload(sources="not-a-list")
                    if kind == "synthesis"
                    else _query_payload(sources={"path": DOC_PATH})
                )
                before = self.snapshot()
                result = self.run_page(payload, "--kind", kind)
                self.assert_code(result, "analysis_invalid", 1)
                self.assertIn(
                    "invalid_list", [item["code"] for item in result[1]["errors"]]
                )
                self.assertEqual(before, self.snapshot())

    def test_source_url_is_source_invalid(self):
        for kind in ("synthesis", "query"):
            with self.subTest(kind=kind):
                payload = (
                    _synthesis_payload(sources=["https://example.com/a.md"])
                    if kind == "synthesis"
                    else _query_payload(sources=["https://example.com/a.md"])
                )
                before = self.snapshot()
                result = self.run_page(payload, "--kind", kind)
                self.assert_code(result, "source_invalid", 1)
                self.assertEqual(before, self.snapshot())

    def test_non_string_source_is_rejected(self):
        for kind in ("synthesis", "query"):
            with self.subTest(kind=kind):
                payload = (
                    _synthesis_payload(sources=[123])
                    if kind == "synthesis"
                    else _query_payload(sources=[123])
                )
                before = self.snapshot()
                result = self.run_page(payload, "--kind", kind)
                self.assert_code(result, "source_not_found", 1)
                self.assertEqual(before, self.snapshot())

    def test_missing_or_unknown_section_is_analysis_invalid_zero_writes(self):
        payload = _synthesis_payload()
        del payload["sections"]["待核实"]
        payload["sections"]["多余小节"] = "不该有"
        before = self.snapshot()
        result = self.run_page(payload, "--kind", "synthesis")
        self.assert_code(result, "analysis_invalid", 1)
        codes = {(item.get("code"), item.get("section")) for item in result[1]["errors"]}
        self.assertIn(("section_missing", "待核实"), codes)
        self.assertIn(("section_unknown", "多余小节"), codes)
        self.assertEqual(before, self.snapshot())

    def test_page_exists_is_not_overwritten_and_update_blocks_does_not_merge(self):
        code, envelope, _ = self.run_page(
            _synthesis_payload(), "--kind", "synthesis"
        )
        self.assertEqual(0, code, envelope)
        path = envelope["data"]["path"]
        before = self.snapshot()
        for extra in ((), ("--update-blocks",)):
            with self.subTest(extra=extra):
                result = self.run_page(
                    _synthesis_payload(sections=_sections(SYNTH_HEADINGS)),
                    "--kind",
                    "synthesis",
                    *extra
                )
                self.assert_code(result, "page_exists", 1)
                self.assertEqual(path, result[1]["data"]["path"])
                self.assertEqual(before, self.snapshot(), "page_exists 必须零写入")

    def test_reserved_title_is_neutralized_in_filename(self):
        code, envelope, _ = self.run_page(
            _synthesis_payload(title="CON"), "--kind", "synthesis"
        )
        self.assertEqual(0, code, envelope)
        self.assertEqual(
            "wiki/synthesis/slug-CON-report.md", envelope["data"]["path"]
        )

    def test_slug_sanitizes_forbidden_characters(self):
        code, envelope, _ = self.run_page(
            _synthesis_payload(title="反诈/工作:汇编*2026"), "--kind", "synthesis"
        )
        self.assertEqual(0, code, envelope)
        self.assertEqual(
            "wiki/synthesis/反诈工作汇编2026-report.md", envelope["data"]["path"]
        )


class QueryPageTest(DerivedPageTestBase):
    def test_query_page_frontmatter_and_body(self):
        before_base = self.base_files()
        before_log = self.log_text()
        code, envelope, _ = self.run_page(_query_payload(), "--kind", "query")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("query", envelope["data"]["kind"])
        path = envelope["data"]["path"]
        self.assertEqual(
            "wiki/queries/反诈宣传查询-%s.md" % index.now_timestamp()[:10], path
        )

        front, body = frontmatter.parse(self.read_text(path))
        self.assertEqual("query", front["type"])
        self.assertEqual("反诈宣传查询", front["title"])
        self.assertEqual("INFERRED", front["confidence"])
        self.assertEqual("库里关于反诈宣传有哪些材料？", front["question"])
        self.assertEqual([DOC_PATH], front["sources"])
        self.assertTrue(front["derived"])
        today = index.now_timestamp()[:10]
        self.assertEqual(today, front["created"])
        self.assertEqual(today, front["updated"])
        self.assertEqual(list(QUERY_HEADINGS), _h2(body))

        self.assert_success_side_effects(before_base, before_log, path)

    def test_query_sources_support_stem_and_keep_order(self):
        code, envelope, _ = self.run_page(
            _query_payload(sources=[SOURCE_STEM, DOC_PATH]), "--kind", "query"
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual([SOURCE_STEM, DOC_PATH], front["sources"])

    def test_query_allows_empty_sources(self):
        """R3：查询允许无来源（FR-024），出处由调用方写「无」。"""
        payload = _query_payload(sources=[])
        payload["sections"]["出处"] = "无"
        code, envelope, _ = self.run_page(payload, "--kind", "query")
        self.assertEqual(0, code, envelope)
        front, body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual([], front["sources"])
        self.assertIn("## 出处\n\n无", body)

    def test_query_defaults_confidence_and_accepts_closed_set_value(self):
        code, envelope, _ = self.run_page(_query_payload(), "--kind", "query")
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual("INFERRED", front["confidence"])

        code, envelope, _ = self.run_page(
            _query_payload(title="查询二", confidence="AMBIGUOUS"),
            "--kind",
            "query",
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual("AMBIGUOUS", front["confidence"])

    def test_query_unknown_confidence_is_rejected(self):
        before = self.snapshot()
        result = self.run_page(
            _query_payload(confidence="PROBABLE"), "--kind", "query"
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn(
            "unknown_confidence", [item["code"] for item in result[1]["errors"]]
        )
        self.assertEqual(before, self.snapshot())

    def test_query_requires_question(self):
        payload = _query_payload()
        del payload["question"]
        before = self.snapshot()
        result = self.run_page(payload, "--kind", "query")
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("question_missing", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_query_multiline_question_is_rejected(self):
        before = self.snapshot()
        result = self.run_page(
            _query_payload(question="第一行\n第二行"), "--kind", "query"
        )
        self.assert_code(result, "analysis_invalid", 1)
        self.assertIn("question_invalid", [item["code"] for item in result[1]["errors"]])
        self.assertEqual(before, self.snapshot())

    def test_query_missing_source_is_source_not_found(self):
        for missing in ("raw/documents/不存在.md", "不存在页-stem"):
            with self.subTest(source=missing):
                before = self.snapshot()
                result = self.run_page(
                    _query_payload(sources=[missing]), "--kind", "query"
                )
                self.assert_code(result, "source_not_found", 1)
                self.assertEqual(before, self.snapshot())

    def test_query_missing_or_unknown_section_is_analysis_invalid(self):
        payload = _query_payload()
        del payload["sections"]["出处"]
        payload["sections"]["额外"] = "x"
        before = self.snapshot()
        result = self.run_page(payload, "--kind", "query")
        self.assert_code(result, "analysis_invalid", 1)
        codes = {(item.get("code"), item.get("section")) for item in result[1]["errors"]}
        self.assertIn(("section_missing", "出处"), codes)
        self.assertIn(("section_unknown", "额外"), codes)
        self.assertEqual(before, self.snapshot())

    def test_query_page_exists_and_update_blocks_is_not_merged(self):
        code, envelope, _ = self.run_page(_query_payload(), "--kind", "query")
        self.assertEqual(0, code, envelope)
        before = self.snapshot()
        for extra in ((), ("--update-blocks",)):
            with self.subTest(extra=extra):
                result = self.run_page(_query_payload(), "--kind", "query", *extra)
                self.assert_code(result, "page_exists", 1)
                self.assertEqual(before, self.snapshot())


class SessionPageTest(DerivedPageTestBase):
    """T016 / FR-035：会话结晶只接受显式来源，且保存前必须确认摘要。"""

    def setUp(self):
        super().setUp()
        # 会话转录文件存在于库内，但未列入 sources —— 不得被自动吸收。
        self.write(TRANSCRIPT_PATH, (TRANSCRIPT_MARKER + "\n").encode("utf-8"))

    def test_missing_or_empty_sources_is_sources_not_confirmed(self):
        for index, value in enumerate(([], None)):
            with self.subTest(sources=value):
                payload = _session_payload(title="空来源结晶-%d" % index)
                if value is None:
                    del payload["sources"]
                else:
                    payload["sources"] = value
                before = self.snapshot()
                result = self.run_page(payload, "--kind", "session")
                self.assert_code(result, "sources_not_confirmed", 1)
                self.assertIn("显式", result[1]["message"])
                self.assertEqual(before, self.snapshot(), "来源未确认必须零写入")
                self.assertFalse(self.exists(journal.JOURNAL_NAME))
                if os.path.isdir(self.abspath(SESSION_DIR)):
                    self.assertEqual(
                        [],
                        [
                            name
                            for name in os.listdir(self.abspath(SESSION_DIR))
                            if name.startswith("空来源结晶")
                        ],
                        "来源未确认不得生成页面",
                    )

    def test_sources_non_list_is_usage_error(self):
        for value in ("not-a-list", {"path": DOC_PATH}, 5):
            with self.subTest(sources=value):
                before = self.snapshot()
                result = self.run_page(
                    _session_payload(sources=value), "--kind", "session"
                )
                self.assert_code(result, "usage_error", 2)
                self.assertEqual(before, self.snapshot())
                self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_confirm_summary_missing_or_false_is_rejected_without_writes(self):
        for index, value in enumerate((None, False, 1, "true")):
            with self.subTest(confirm=value):
                payload = _session_payload(title="确认用例-%d" % index)
                if value is None:
                    del payload["confirm_summary"]
                else:
                    payload["confirm_summary"] = value
                before = self.snapshot()
                result = self.run_page(payload, "--kind", "session")
                self.assert_code(result, "summary_not_confirmed", 1)
                self.assertEqual(before, self.snapshot(), "未确认摘要必须零写入")
                self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_missing_source_path_or_stem_is_source_not_found(self):
        for missing in ("raw/documents/不存在.md", "不存在页-stem"):
            with self.subTest(source=missing):
                before = self.snapshot()
                result = self.run_page(
                    _session_payload(sources=[missing]), "--kind", "session"
                )
                self.assert_code(result, "source_not_found", 1)
                self.assertEqual(before, self.snapshot(), "来源不存在必须零写入")

    def test_session_page_frontmatter_body_and_naming(self):
        before_base = self.base_files()
        before_log = self.log_text()
        code, envelope, _ = self.run_page(_session_payload(), "--kind", "session")
        self.assertEqual(0, code, envelope)
        self.assertTrue(envelope["ok"])
        self.assertEqual("created", envelope["data"]["status"])
        self.assertEqual("session", envelope["data"]["kind"])
        self.assertEqual("committed", envelope["data"]["journal"])
        today = index.now_timestamp()[:10]
        path = envelope["data"]["path"]
        self.assertEqual("%s/一次会话结晶-%s.md" % (SESSION_DIR, today), path)

        front, body = frontmatter.parse(self.read_text(path))
        self.assertEqual("session", front["type"])
        self.assertEqual("一次会话结晶", front["title"])
        self.assertEqual(today, front["created"])
        self.assertEqual(front["created"], front["updated"])
        # confidence 固定 INFERRED；另有用例验证输入值被忽略，避免只靠默认值通过。
        self.assertEqual("INFERRED", front["confidence"])
        self.assertEqual([DOC_PATH], front["sources"])
        self.assertTrue(front["derived"])
        self.assertNotIn("format", front)
        self.assertEqual(list(SESSION_HEADINGS), _h2(body))
        for heading in SESSION_HEADINGS:
            self.assertIn("## %s\n\n内容-%s" % (heading, heading), body)

        self.assert_success_side_effects(before_base, before_log, path)

    def test_session_confidence_input_is_ignored(self):
        code, envelope, _ = self.run_page(
            _session_payload(confidence="UNVERIFIED"), "--kind", "session"
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual("INFERRED", front["confidence"])

    def test_fr_035_sources_are_exactly_and_only_the_explicit_input(self):
        """库内有会话转录文件，但未列入 sources ⇒ 不进入页面；空 sources 亦不报成功。"""
        code, envelope, _ = self.run_page(
            _session_payload(sources=[DOC_PATH]), "--kind", "session"
        )
        self.assertEqual(0, code, envelope)
        path = envelope["data"]["path"]
        front, body = frontmatter.parse(self.read_text(path))
        self.assertEqual([DOC_PATH], front["sources"])
        self.assertNotIn(TRANSCRIPT_PATH, body)
        self.assertNotIn(TRANSCRIPT_MARKER, body)

        # 同样存在转录文件，但 sources 为空 ⇒ 拒绝，绝不回退去扫描会话历史。
        before = self.snapshot()
        result = self.run_page(
            _session_payload(title="无显式来源", sources=[]), "--kind", "session"
        )
        self.assert_code(result, "sources_not_confirmed", 1)
        self.assertEqual(before, self.snapshot())

    def test_session_sources_keep_order_and_support_stem(self):
        code, envelope, _ = self.run_page(
            _session_payload(sources=[SOURCE_STEM, DOC_PATH]), "--kind", "session"
        )
        self.assertEqual(0, code, envelope)
        front, _body = frontmatter.parse(self.read_text(envelope["data"]["path"]))
        self.assertEqual([SOURCE_STEM, DOC_PATH], front["sources"])

    def test_missing_or_unknown_section_is_analysis_invalid_zero_writes(self):
        payload = _session_payload()
        del payload["sections"]["后续"]
        payload["sections"]["多余小节"] = "不该有"
        before = self.snapshot()
        result = self.run_page(payload, "--kind", "session")
        self.assert_code(result, "analysis_invalid", 1)
        codes = {(item.get("code"), item.get("section")) for item in result[1]["errors"]}
        self.assertIn(("section_missing", "后续"), codes)
        self.assertIn(("section_unknown", "多余小节"), codes)
        self.assertEqual(before, self.snapshot())

    def test_confirm_summary_is_checked_before_sources_shape(self):
        """缺确认优先于来源校验：confirm 缺失 + sources 非数组 ⇒ summary_not_confirmed。"""
        payload = _session_payload()
        del payload["confirm_summary"]
        payload["sources"] = "not-a-list"
        before = self.snapshot()
        result = self.run_page(payload, "--kind", "session")
        self.assert_code(result, "summary_not_confirmed", 1)
        self.assertEqual(before, self.snapshot(), "缺确认必须零写入")

    def test_success_uses_a_single_journal_commit_for_page_and_log(self):
        """原子性：页面与 log 必须在**同一次** journal 提交；拆成两次 commit 即红。"""
        calls = []
        original_commit = create_page._commit

        def recording_commit(root, entries):
            calls.append((root, entries))
            return original_commit(root, entries)

        with mock.patch.object(create_page, "_commit", recording_commit):
            code, envelope, _ = self.run_page(_session_payload(), "--kind", "session")
        self.assertEqual(0, code, envelope)
        path = envelope["data"]["path"]
        self.assertEqual(1, len(calls), "页面与 log 必须恰好一次 journal 提交")
        committed = [entry["path"] for entry in calls[0][1]]
        self.assertEqual(2, len(committed), committed)
        self.assertEqual({path, constants.LOG_NAME}, set(committed))
        self.assertTrue(self.exists(path))
        self.assertTrue(self.exists(constants.LOG_NAME))
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_log_entry_failure_leaves_no_page_and_no_journal(self):
        """log 条目构造失败 ⇒ 页面也不得落盘（同一 journal 的原子性）。"""
        page_relative = "%s/一次会话结晶-%s.md" % (
            SESSION_DIR,
            index.now_timestamp()[:10],
        )
        original_write_entry = create_page.journal.write_entry

        def flaky_write_entry(root, relative, data):
            if relative == constants.LOG_NAME:
                raise RuntimeError("模拟 log 条目构造失败")
            return original_write_entry(root, relative, data)

        before = self.snapshot()
        with mock.patch.object(
            create_page.journal, "write_entry", side_effect=flaky_write_entry
        ):
            code, envelope, _ = self.run_page(_session_payload(), "--kind", "session")
        self.assertEqual(2, code)
        self.assertEqual("internal_error", envelope["code"])
        self.assertEqual(
            before, self.snapshot(), "log 失败不得留下页面、log 变更或 journal"
        )
        self.assertFalse(self.exists(page_relative))
        self.assertFalse(self.exists(journal.JOURNAL_NAME))

    def test_page_exists_is_not_overwritten(self):
        code, envelope, _ = self.run_page(_session_payload(), "--kind", "session")
        self.assertEqual(0, code, envelope)
        path = envelope["data"]["path"]
        before = self.snapshot()
        result = self.run_page(_session_payload(), "--kind", "session")
        self.assert_code(result, "page_exists", 1)
        self.assertEqual(path, result[1]["data"]["path"])
        self.assertEqual(before, self.snapshot(), "page_exists 必须零写入")

    def test_reserved_title_is_neutralized_in_filename(self):
        code, envelope, _ = self.run_page(
            _session_payload(title="CON"), "--kind", "session"
        )
        self.assertEqual(0, code, envelope)
        self.assertEqual(
            "%s/slug-CON-%s.md" % (SESSION_DIR, index.now_timestamp()[:10]),
            envelope["data"]["path"],
        )


class UnsupportedKindTest(DerivedPageTestBase):
    def test_unknown_kind_is_usage_error(self):
        result = self.run_page(_synthesis_payload(), "--kind", "nope")
        self.assert_code(result, "usage_error", 2)


if __name__ == "__main__":
    unittest.main()
